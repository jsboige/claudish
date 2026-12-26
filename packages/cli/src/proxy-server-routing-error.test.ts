/**
 * S4-d lot A (absorbed upstream bbb448f6 + 218c3586, proxy-server.ts side):
 * routing failures are TERMINAL 400s, and no route rejection can reach a
 * console.
 *
 * The doctrine being pinned: `defaultProvider`/last-resort fallback applies to
 * BARE names only. An explicit provider@model spec whose credential is missing
 * must fail loudly with an actionable hint — never silently fall through to the
 * OpenRouter handler (step 7), which catalog-resolves the bare model name to
 * some unrelated model while Claude Code loops on "API error · Retrying ·
 * attempt N/10" against a retryable 500.
 *
 * Plus the structural pins the S4-d dispatch requires of the implementation PR:
 * relay-before-intercept ordering, resolveFailoverTargetForSession as the single
 * resolution seam, and the fail-closed CLAUDISH_NO_ANTHROPIC guard. The
 * stepFailures-survives-TTL invariant is pinned behaviorally in
 * fork/failover.test.ts (per-step backoff outlives the role-arm TTL).
 *
 * Black-box tests drive the real proxy in-process via createProxyServer() on a
 * loopback port (upstream's harness shape). No network call happens on the
 * fail-loud paths — resolution fails before any upstream fetch.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { credentials } from "./auth/credentials/authority.js";
import { HOPS_HEADER } from "./fork/server/relay.js";
import { wrapAnthropicError } from "./handlers/shared/anthropic-error.js";
import { getInstanceId } from "./instance-id.js";
import { _resetCatalogClient } from "./providers/catalog-client.js";
import { parseModelSpec } from "./providers/model-parser.js";
import { createProxyServer } from "./proxy-server.js";
import { assertRangeFree } from "./test-support/port-claims.js";
import { installStubFetch } from "./test-support/stub-fetch.js";
import type { ProxyServer } from "./types.js";

// ---- harness -----------------------------------------------------------------

// #1370: was 19700 on the first port, which IS explicit-spec-no-credential's
// base — and the %200 draw walked over every sibling in 19851..19993. The base
// alone cannot express a range; the guard below fails the load if it happens
// again. Ranges and point claims must not share a band: 21600..21799 is the
// first of three range allocations kept clear of every point claim (20301..)
// and of both branches' declared ports, measured 03/12.
const PORT_BASE = 21600;
const PORT_SPAN = 200;
let portCounter = 0;
const nextPort = () => PORT_BASE + (portCounter++ % PORT_SPAN);
assertRangeFree("proxy-server-routing-error.test.ts", PORT_BASE, PORT_SPAN);

let activeProxy: ProxyServer | null = null;

// profile-config resolves its path at module load as join(homedir(), ".claudish",
// "config.json") and reads per call — so determinism (no operator
// customEndpoints, no stored keys, no defaultProvider) requires sandboxing the
// REAL file and restoring it afterwards. Same strategy as upstream's
// explicit-spec-no-credential.test.ts.
const CONFIG_DIR = join(homedir(), ".claudish");
const REAL_CONFIG_PATH = join(CONFIG_DIR, "config.json");
let configBackup: string | null = null;
let configExisted = false;

// Provider credential env vars — snapshotted+deleted for the duration so the
// missing-credential paths are deterministic on any machine (a dev box with
// every key set must behave like a bare CI runner).
const PROVIDER_ENV_KEYS = [
  "ZAI_API_KEY",
  "ZAI_CODING_API_KEY",
  "GLM_API_KEY",
  "ZHIPU_API_KEY",
  "GLM_CODING_API_KEY",
  "MOONSHOT_API_KEY",
  "KIMI_API_KEY",
  "KIMI_CODING_API_KEY",
  "OPENAI_API_KEY",
  "OPENAI_CODEX_API_KEY",
  "GEMINI_API_KEY",
  "OPENROUTER_API_KEY",
  "MINIMAX_API_KEY",
  "MINIMAX_CODING_API_KEY",
  "LITELLM_API_KEY",
  "POE_API_KEY",
  "DEEPSEEK_API_KEY",
  "CLAUDE_API_KEY",
  "ANTHROPIC_API_KEY",
  "CLAUDISH_NO_ANTHROPIC",
  "CLAUDISH_FAILOVER_ACTIVE",
  // Proxy AUTH, not a provider credential — and the reason every HTTP
  // assertion below was inert on any provisioned machine: `bun` auto-loads
  // the repo `.env` (bash does not), that file carries CLAUDISH_PROXY_KEY on
  // every deployed host, so `proxyKeys` came back non-empty
  // (proxy-server.ts:393-396) and the requests took a 401 "invalid proxy
  // authentication" BEFORE reaching guard 6b or any RoutingError mapping.
  // 4 of 12 red on ai-01, green on a machine with no such `.env` — which is
  // exactly the "dev box must behave like a bare CI runner" goal above.
  "CLAUDISH_PROXY_KEY",
  "CLAUDISH_PROXY_KEY_PREVIOUS",
  // #1405 — the relay-local refusal switch. Unset = the new 503 behaviour (a
  // bare relay seat sandbox needs the same determinism as the credential vars:
  // a host that exports "0" must not silently turn the new tests green).
  "CLAUDISH_RELAY_LOCAL_REFUSAL_503",
];
const savedEnv: Record<string, string | undefined> = {};

function sandbox(): void {
  configExisted = existsSync(REAL_CONFIG_PATH);
  configBackup = configExisted ? readFileSync(REAL_CONFIG_PATH, "utf-8") : null;
  mkdirSync(CONFIG_DIR, { recursive: true });
  writeFileSync(REAL_CONFIG_PATH, JSON.stringify({}), "utf-8");
  for (const k of PROVIDER_ENV_KEYS) {
    savedEnv[k] = process.env[k];
    delete process.env[k];
  }
}

function writeConfig(config: Record<string, unknown>): void {
  writeFileSync(REAL_CONFIG_PATH, JSON.stringify(config), "utf-8");
}

function restore(): void {
  if (configBackup !== null) {
    writeFileSync(REAL_CONFIG_PATH, configBackup, "utf-8");
  } else if (!configExisted && existsSync(REAL_CONFIG_PATH)) {
    try {
      rmSync(REAL_CONFIG_PATH);
    } catch {}
  }
  configBackup = null;
  configExisted = false;
  for (const k of PROVIDER_ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
}

async function spin(): Promise<number> {
  const port = nextPort();
  activeProxy = await createProxyServer(port, undefined, undefined, false, undefined, undefined, {
    quiet: true,
  });
  return port;
}

// #1405 — a RELAY seat. `alive: false` is the AUTONOMOUS shape the issue comment
// measured on po-2028: the forward branch is skipped entirely, so the request
// reaches the LOCAL pipeline with no egress at all (the file-level guard above
// would flag any attempt to reach `upstream`). A NOMINAL forward is exercised by
// relay.test.ts, not here.
async function spinRelay(alive: boolean): Promise<number> {
  const port = nextPort();
  activeProxy = await createProxyServer(port, undefined, undefined, false, undefined, undefined, {
    quiet: true,
    relay: {
      upstream: "http://127.0.0.1:9",
      compress: false,
      alive,
      consecutiveFail: alive ? 0 : 2,
      consecutiveOk: alive ? 1 : 0,
      lastFlipAt: Date.now(),
      headerWaiters: new Set(),
      selfLoop: false,
    },
  });
  return port;
}

async function ask(
  port: number,
  model: string,
  route = "/v1/messages",
  extraHeaders: Record<string, string> = {}
): Promise<{ status: number; raw: any; headers: Headers }> {
  const res = await fetch(`http://127.0.0.1:${port}${route}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...extraHeaders },
    body: JSON.stringify({
      model,
      max_tokens: 16,
      stream: false,
      messages: [{ role: "user", content: "hi" }],
    }),
  });
  let raw: any;
  try {
    raw = await res.json();
  } catch {
    raw = null;
  }
  return { status: res.status, raw, headers: res.headers };
}

// OpenAI ingress shape for #1405 test D — same pipeline, translated wire.
async function askOpenAI(
  port: number,
  model: string
): Promise<{ status: number; raw: any; headers: Headers }> {
  const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model,
      max_tokens: 16,
      stream: false,
      messages: [{ role: "user", content: "hi" }],
    }),
  });
  let raw: any;
  try {
    raw = await res.json();
  } catch {
    raw = null;
  }
  return { status: res.status, raw, headers: res.headers };
}

// #1421 review 04/12 — the [Route] relay local refusal line goes through
// logStderr, and the neighbouring [Relay] markers through log(msg, true), which
// is console.log. Capture both for the duration of one request so the label in
// the line is asserted, not assumed — and so "no forward was attempted" can be
// an ABSENCE next to a PRESENCE captured by the same instrument.
async function withJournal<T>(fn: () => Promise<T>): Promise<{ result: T; lines: string[] }> {
  const lines: string[] = [];
  const realWrite = process.stderr.write;
  const realLog = console.log;
  const realError = console.error;
  process.stderr.write = ((chunk: unknown) => {
    lines.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;
  console.log = (...args: unknown[]) => {
    lines.push(args.map(String).join(" "));
  };
  console.error = (...args: unknown[]) => {
    lines.push(args.map(String).join(" "));
  };
  try {
    return { result: await fn(), lines };
  } finally {
    process.stderr.write = realWrite;
    console.log = realLog;
    console.error = realError;
  }
}

function relayRefusalLine(lines: string[]): string | undefined {
  return lines.find((l) => l.includes("[Route] relay local refusal"));
}

// #593/#622 — no test in this file may depend on an outbound socket. Every
// assertion below is about HTTP *semantics* the proxy decides locally; a real
// provider catalog or model endpoint is only a source of flake (ECONNRESET, or
// a stall when the endpoint is unreachable). Measured 2026-10-24 on po-2024:
// EVERY test in this file reached
// https://us-central1-claudish-6da10.cloudfunctions.net/queryModels (the shared
// catalog warm started by createProxyServer), and the explicit-OpenRouter test
// additionally waited on `?catalog=slim&limit=1000` — the 5s timeout, and the
// reason it passed or failed by network weather rather than by code.
// Localhost stays live: the proxy under test IS a socket. Anything else is
// recorded and refused, so a future egress attempt fails the test that made it
// instead of degrading it into a coin flip.
const CATALOG_URL = /^https:\/\/us-central1-claudish-6da10\.cloudfunctions\.net\//;
const egress: string[] = [];
const nativeFetch = globalThis.fetch;
let restoreFetch: (() => void) | null = null;

beforeEach(() => {
  sandbox();
  // #1370 — `sandbox()` scrubs the ENV only; the native credential authority
  // is a process-wide singleton with a MEMO, and a key an earlier file
  // memoized survives the scrub (measured 2026-12-04, win32 `rest` order:
  // proxy-server-native-pin-route.test.ts, eight files earlier, sets a key
  // after boot and never drops the memo — no file in between invalidates).
  // The fail-closed row below then inherits that KEY with no credential
  // anywhere in this file: not the 403, and the request leaves for
  // api.anthropic.com. Dropped at the START too — the premise "no Anthropic
  // credential" is re-established per row, never inherited.
  credentials.invalidate("native-anthropic");
  // #921 — the CI suite runs every file in ONE process, and the catalog's
  // warm slot is module-level single-flight state: without this reset, a warm
  // started by an earlier file (real network fetch, 8s abort budget) can
  // still be in flight here, and every ensureCatalogReady(5000) below races
  // that foreign promise instead of this file's own stub — the or@ test then
  // burns its whole 5s default budget on a fetch it never made.
  _resetCatalogClient();
  egress.length = 0;
  restoreFetch = installStubFetch((req) => {
    if (/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:|\/)/.test(req.url)) {
      return nativeFetch(req);
    }
    egress.push(req.url);
    return new Response("{}", { status: 503, headers: { "content-type": "application/json" } });
  });
});
afterEach(async () => {
  if (activeProxy) {
    await activeProxy.shutdown();
    activeProxy = null;
  }
  if (restoreFetch) {
    restoreFetch();
    restoreFetch = null;
  }
  const outside = egress.filter((u) => !CATALOG_URL.test(u));
  egress.length = 0;
  restore();
  // #1370 — and RELEASED at the end: this file's own rows resolve with no
  // key, and the authority memoizes that as a stable EMPTY answer. Left
  // behind, it made a later file's key unusable (B3's 403, shape=A — #1389).
  // Released before the egress verdict on purpose: a red row must not leak
  // the memo to the next file either.
  credentials.invalidate("native-anthropic");
  // Named, not silent: a regression that routes a test to a real provider
  // endpoint has to say which URL it tried.
  if (outside.length > 0) {
    throw new Error(`#622 — a test in this file left the process: ${outside.join(", ")}`);
  }
});

// ---- #622: the egress guard is an instrument, and instruments get a control --

describe("#622 egress guard", () => {
  test("CONTROL: an external fetch is answered locally and lands in the record the afterEach reads", async () => {
    const res = await fetch("https://openrouter.ai/api/v1/models");

    // Answered by the guard, not by the network.
    expect(res.status).toBe(503);
    expect(egress).toEqual(["https://openrouter.ai/api/v1/models"]);
    // The exact predicate the afterEach throws on — proven to fire, not assumed.
    expect(egress.filter((u) => !CATALOG_URL.test(u))).toEqual([
      "https://openrouter.ai/api/v1/models",
    ]);
    // This control IS the one legitimate attempt; clear it so the afterEach does
    // not fail the file on its own instrument check.
    egress.length = 0;
  });
});

// ---- bbb448f6: explicit spec without credential fails loud, terminal 400 ------

describe("S4-d lot A: RoutingError → terminal 400 (bbb448f6)", () => {
  test("explicit spec with missing credential → 400 invalid_request_error naming the env var, not 500", async () => {
    const port = await spin();
    const { status, raw } = await ask(port, "zai@gm-4.6");

    expect(status).toBe(400);
    expect(raw?.type).toBe("error");
    expect(raw?.error?.type).toBe("invalid_request_error");
    expect(raw?.error?.message).toContain("could not be routed");
    expect(raw?.error?.message).toContain("ZAI_API_KEY");
    // The regression this pins: the pre-absorption behavior fell through to the
    // OpenRouter handler (step 7) — an eventual retryable-looking failure with
    // the real cause (no zai credential) never mentioned.
    expect(status).not.toBe(500);
  });

  test("count_tokens maps the same RoutingError to 400 (second catch site)", async () => {
    const port = await spin();
    const { status, raw } = await ask(port, "zai@gm-4.6", "/v1/messages/count_tokens");

    expect(status).toBe(400);
    expect(raw?.error?.type).toBe("invalid_request_error");
    expect(raw?.error?.message).toContain("ZAI_API_KEY");
  });

  test("explicit OpenRouter spec (or@ / openrouter@) still falls through to the OR handler — no RoutingError", async () => {
    const port = await spin();
    // The ANSWER is local: a non-native handler computes the estimate itself
    // (proxy-server.ts:2360) and never fetches upstream. That is what proves
    // resolution succeeded past the 6b guard. What used to ride along was the
    // catalog: resolution warms `?catalog=slim&limit=1000`, and a slow or
    // refused answer from that endpoint stalled this test past its 5s budget —
    // the flake, not a routing defect. The file-level egress guard now settles
    // that call with a local 503, so the only thing this test can fail on is
    // the proxy's own behaviour.
    const { status, raw } = await ask(
      port,
      "or@qwen/qwen3-coder-next",
      "/v1/messages/count_tokens"
    );

    expect(status).toBe(200);
    expect(typeof raw?.input_tokens).toBe("number");
    // PIN: the only egress this test attempted was the shared catalog warm —
    // never openrouter.ai, never a provider socket.
    expect(egress.filter((u) => !CATALOG_URL.test(u))).toEqual([]);
    expect(egress.some((u) => u.includes("openrouter.ai"))).toBe(false);
  });

  test("bare name with no credentialed route → [Route] failure is a terminal 400, not a retryable 500", async () => {
    // A bare unrecognized name classifies native-anthropic and skips 2c unless
    // the user explicitly routed it (roo-extensions #3401) — so the no-route
    // throw is reachable through a user routing override whose provider has no
    // credential in this sandboxed env.
    writeConfig({
      routing: { "totally-unknown-model-xyz-9f3a": ["google@gemini-2.0-flash"] },
    });
    const port = await spin();
    const { status, raw } = await ask(port, "totally-unknown-model-xyz-9f3a");

    expect(status).toBe(400);
    expect(raw?.error?.type).toBe("invalid_request_error");
    expect(raw?.error?.message).toContain("[Route]");
  });

  test("non-routing errors keep their 500 (handler error on a parseable body)", async () => {
    // #548: an unparseable body is now a terminal 400 (proxy-server-malformed-body
    // .test.ts). `{}` parses but fails inside the handler — a genuine non-routing
    // error, whose 500 mapping is deliberately unchanged.
    const port = await spin();
    const res = await fetch(`http://127.0.0.1:${port}/v1/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    const raw: any = await res.json();

    expect(res.status).toBe(500);
    expect(raw?.error?.type).toBe("api_error");
  });
});

// ---- #1405: a relay seat refuses a hub-only model with 503, not a 400 --------
//
// On a relay seat whose forward fell through or whose relay is AUTONOMOUS, the
// LOCAL pipeline answers with no credential for a hub-only model — BY DESIGN.
// The terminal 400 (bbb448f6) tells the caller its request is invalid and no
// Anthropic SDK retries it; the seat should answer 503 + retry-after so the
// client retries against the hub that can serve. The control that proves the
// relay is the variable is the "bare name with no credentialed route" test
// above: same config, no relay → still a terminal 400.
describe("#1405 relay seat: a missing-credential routing failure is a retryable 503", () => {
  const BARE = "totally-unknown-model-xyz-9f3a";
  const relayOnlyRouting = { routing: { [BARE]: ["google@gemini-2.0-flash"] } };

  test("RED PIN: AUTONOMOUS relay seat → 503 overloaded_error + retry-after naming the model and the mode", async () => {
    writeConfig(relayOnlyRouting);
    const port = await spinRelay(false);
    const { result, lines } = await withJournal(() => ask(port, BARE));
    const { status, raw, headers } = result;

    expect(status).toBe(503);
    expect(raw?.type).toBe("error");
    expect(raw?.error?.type).toBe("overloaded_error");
    // The VALUE, not its presence: retry-after: 0 would invite an immediate
    // retry loop on exactly the seats this protects, and "0" is truthy (#1421
    // review 04/12).
    expect(headers.get("retry-after")).toBe("30");
    // Names the model AND why this seat answered locally (AUTONOMOUS), and the
    // router's own reason is kept for an operator reading the body.
    expect(raw?.error?.message).toContain(BARE);
    expect(raw?.error?.message).toContain("AUTONOMOUS");
    expect(raw?.error?.message).toContain("No credentialed providers in chain for");
    // The router's trailing HINT is dropped: "Run: claudish login codex" / "Set:
    // export GOOGLE_API_KEY" is the wrong advice on a seat that was never meant
    // to serve the model (#1421 review 04/12).
    expect(raw?.error?.message).not.toContain("No credentials found for");
    expect(raw?.error?.message).not.toContain("claudish login");
    // The journal line names the same mode, so an operator grepping the sidecar
    // reads the same reason the client got.
    expect(relayRefusalLine(lines)).toContain(`for "${BARE}" (autonomous)`);
  });

  test("an EXPLICIT provider@model with a missing credential stays a terminal 400 even on a relay seat", async () => {
    // The #1405 class is the chain miss, not the explicit-provider miss: there
    // an operator named a provider this seat was asked to serve, which is a
    // wiring fact the actionable 400 should surface.
    const port = await spinRelay(false);
    const { status, raw } = await ask(port, "zai@gm-4.6");

    expect(status).toBe(400);
    expect(raw?.error?.type).toBe("invalid_request_error");
    expect(raw?.error?.message).toContain("could not be routed");
  });

  test("the kill switch CLAUDISH_RELAY_LOCAL_REFUSAL_503=0 restores the pre-#1405 terminal 400", async () => {
    process.env.CLAUDISH_RELAY_LOCAL_REFUSAL_503 = "0";
    writeConfig(relayOnlyRouting);
    const port = await spinRelay(false);
    const { status, raw } = await ask(port, BARE);

    expect(status).toBe(400);
    expect(raw?.error?.type).toBe("invalid_request_error");
  });

  test("the OpenAI ingress carries the same 503 + retry-after, translated to its error shape", async () => {
    writeConfig(relayOnlyRouting);
    const port = await spinRelay(false);
    const { status, raw, headers } = await askOpenAI(port, BARE);

    expect(status).toBe(503);
    expect(raw?.error?.type).toBe("overloaded_error");
    expect(raw?.error?.message).toContain(BARE);
    expect(headers.get("retry-after")).toBe("30");
  });

  test("a live relay whose forward fails falls through to a 503 labelled (forward-fell-through), and the log line says so", async () => {
    // Pins the branch AND the log line (both unasserted before this test): a
    // relay that is alive attempts the forward, the attempt fails (#622 allows
    // 127.0.0.1:9 as the dead upstream), the request falls through to the local
    // pipeline, and the refusal must name THAT reason — not AUTONOMOUS, which
    // would describe a relay that never tried.
    writeConfig(relayOnlyRouting);
    const port = await spinRelay(true);
    const { result, lines } = await withJournal(() => ask(port, BARE));

    expect(result.status).toBe(503);
    expect(result.headers.get("retry-after")).toBe("30");
    // The forward WAS attempted: its failure marker is on the journal. This is
    // also the control for the loop-back test's absence — same instrument.
    expect(lines.some((l) => l.includes("[Relay] forward connect failed"))).toBe(true);
    expect(relayRefusalLine(lines)).toContain(`for "${BARE}" (forward-fell-through)`);
  });

  test("a request that loops back through this seat's own relay gets a 503 labelled (loop-back), and no forward is attempted", async () => {
    // #279: a node finding its own id in x-claudish-hops serves locally instead
    // of forwarding. Before this test that path was reported as
    // (forward-fell-through), which describes a forward that was tried and
    // failed. Here the relay is alive, so a forward WOULD be attempted, and the
    // only thing stopping it is the loop detection.
    writeConfig(relayOnlyRouting);
    const port = await spinRelay(true);
    const { result, lines } = await withJournal(() =>
      ask(port, BARE, "/v1/messages", { [HOPS_HEADER]: getInstanceId() })
    );

    expect(result.status).toBe(503);
    expect(result.headers.get("retry-after")).toBe("30");
    expect(relayRefusalLine(lines)).toContain(`for "${BARE}" (loop-back)`);
    // Two assertions, one instrument. The loop-back branch's own marker is
    // PRESENT (the capture sees this logger), so the forward's markers being
    // absent means the forward never ran — not that the journal was not read.
    expect(lines.some((l) => l.includes("request returned via x-claudish-hops"))).toBe(true);
    expect(lines.some((l) => l.includes("[Relay] forward connect failed"))).toBe(false);
    expect(lines.some((l) => l.includes("[Relay] forward failed"))).toBe(false);
  });
});

// ---- fail-closed leak guard, behavioral (invariant from the S4-d dispatch) ----

// v14 (#641 R3c): this branch does not read CLAUDISH_NO_ANTHROPIC yet — the
// reroute it gates lands with the leak-policy grain (#636, tracked on #641).
// Until then the native credential guard is what keeps a native request this
// host cannot serve from reaching api.anthropic.com, and this pin reads THAT.
// When the reroute lands, main's form returns: a 503 naming the variable.
describe("S4-d lot A: a native request this host cannot serve stays fail-closed", () => {
  test("bare native name with NO_ANTHROPIC set and no Anthropic credential → clean 403 refusal, never api.anthropic.com", async () => {
    process.env.CLAUDISH_NO_ANTHROPIC = "1";
    const port = await spin();
    const { status, raw } = await ask(port, "claude-opus-5");

    expect(status).toBe(403);
    expect(raw?.error?.message).toContain("no Anthropic credential to send");
    // The variable alone refuses nothing on this branch — stated, so the pin
    // fails loudly the day the reroute lands and is rewritten on purpose.
    expect(raw?.error?.message).not.toContain("CLAUDISH_NO_ANTHROPIC");
  });
});

// ---- #1370: the OTHER direction of the memoized native credential -------------

// #1389 pinned the EMPTY memo (an earlier file's keyless resolution makes a
// later file's key unusable — shape=A, a false 403). This is its mirror,
// measured 2026-12-04 on the win32 `rest` order: an earlier file sets a key
// after boot and never drops the memo, and eight files later (none of them
// invalidates) the fail-closed row above inherits that KEY with no credential
// anywhere in this file — not the 403, and the request leaves for
// api.anthropic.com. The row below pins BOTH halves of the mirror: the
// inherited state and its effect on this file's own request.
describe("#1370 — the state an earlier file leaves behind: a memoized KEY native credential", () => {
  test("a key an earlier file memoized reaches this file's native request until the memo is dropped", async () => {
    // Hermetic by construction, whatever ran before: the ARM needs only the
    // env key (no op:// sniff, no config read), and the release below reads
    // the memo, not the world.
    const savedFlag = process.env.CLAUDISH_DISABLE_OP;
    try {
      // ARM — exactly what proxy-server-native-pin-route.test.ts leaves behind.
      process.env.ANTHROPIC_API_KEY = "test-native-key";
      const ctx = { model: "claude-opus-5" };
      // v15.4.0 stamps the credential arm on every RequestAuth (`arm: "api-key"`).
      expect(await credentials.getRequestAuth("native-anthropic", ctx)).toEqual({
        arm: "api-key",
        headers: { "x-api-key": "test-native-key" },
      });
      delete process.env.ANTHROPIC_API_KEY;
      // THE STATE — no key in the env, and the authority still signs.
      expect(await credentials.getRequestAuth("native-anthropic", ctx)).toEqual({
        arm: "api-key",
        headers: { "x-api-key": "test-native-key" },
      });

      // THE EFFECT on this file's own fail-closed request: not the 403. The
      // stub answers the egress locally and records it — that attempt is the
      // row's subject, not a leak to report.
      process.env.CLAUDISH_NO_ANTHROPIC = "1";
      process.env.CLAUDISH_DISABLE_OP = "1";
      const inheritedPort = await spin();
      const inherited = await ask(inheritedPort, "claude-opus-5");
      if (activeProxy) {
        await activeProxy.shutdown();
        activeProxy = null;
      }
      expect(inherited.status).not.toBe(403);
      expect(
        egress.filter((u) => u.startsWith("https://api.anthropic.com/")).length
      ).toBeGreaterThan(0);
      egress.length = 0;

      // THE RELEASE — what the beforeEach applies before every row.
      credentials.invalidate("native-anthropic");
      const releasedPort = await spin();
      const released = await ask(releasedPort, "claude-opus-5");
      expect(released.status).toBe(403);
      expect(released.raw?.error?.message).toContain("no Anthropic credential to send");
      expect(egress.filter((u) => u.startsWith("https://api.anthropic.com/"))).toEqual([]);
    } finally {
      if (savedFlag === undefined) delete process.env.CLAUDISH_DISABLE_OP;
      else process.env.CLAUDISH_DISABLE_OP = savedFlag;
    }
  });
});

// ---- 218c3586: app.onError backstop -------------------------------------------

describe("S4-d lot A: unhandled-error backstop (218c3586)", () => {
  test("a route rejection reaches neither a console nor a text/plain body — it gets a single-line Anthropic JSON 500", async () => {
    // Standalone Hono app with the onError body kept identical to
    // createProxyServer's (upstream's harness): app.request exercises Hono's
    // real unhandled-route rejection path without binding a port.
    const app = new Hono();
    app.onError((err, c) => {
      return c.json(wrapAnthropicError(500, `Proxy error: ${err?.message ?? String(err)}`), 500);
    });
    app.get("/unhandled", () => {
      throw new Error("first line\n\tsecond line\u0007");
    });

    const consoleErrors: unknown[][] = [];
    const realConsoleError = console.error;
    console.error = (...args: unknown[]) => {
      consoleErrors.push(args);
    };
    try {
      const response = await app.request("http://claudish.test/unhandled");
      const raw = await response.text();
      const body = JSON.parse(raw);

      expect(response.status).toBe(500);
      expect(response.headers.get("content-type")).toContain("application/json");
      expect(body.type).toBe("error");
      expect(body.error.type).toBe("api_error");
      // c.json serializes: control bytes stay escaped inside the JSON string,
      // so the WIRE stays single-line even before the anthropic-error lane
      // absorbs sanitizeErrorMessage (218c3586's other half).
      expect(raw).not.toMatch(/[\r\n]/);
      expect(raw).not.toBe("Internal Server Error");
      expect(consoleErrors).toEqual([]);
    } finally {
      console.error = realConsoleError;
    }
  });
});

// ---- a9112dce ruling pin (S4-d lot A review, 2026-09-21) ----------------------

describe("S4-d lot A: a9112dce explicitness transition — ACCEPTED (option b), pinned", () => {
  // The original S4-d classification rejected a9112dce with a grep proof
  // ("no NATIVE_MODEL_PATTERNS entry auto-detects openrouter" — 0 hits in
  // model-parser.ts). The instrument was blind, not the file: the patterns are
  // DERIVED from BUILTIN_PROVIDERS (provider-definitions.ts, "Replaces
  // NATIVE_MODEL_PATTERNS in model-parser.ts"), which carries
  // /^openrouter\//i. Executed:
  //   openrouter/qwen/qwen3-coder -> {provider:"openrouter", explicit:FALSE}
  // 2b rewrites that form to openrouter@<resolvedId>, 2c then sees explicit and
  // skips the provider-fallback chain. The ruling: ACCEPT the transition (the
  // name names the aggregator — it routes directly), documented at 2b. This pin
  // records the DECISION so the next grain cannot re-derive it from the refuted
  // proof. A grep is a hypothesis; a derived constant invalidates the searched
  // file — positive control required.
  test("parseModelSpec: openrouter/ is the ONE form that flips explicit at 2b — accepted, not a bug", () => {
    expect(parseModelSpec("openrouter/qwen/qwen3-coder").isExplicitProvider).toBe(false);
    expect(parseModelSpec("openrouter/qwen/qwen3-coder").provider).toBe("openrouter");
    // Already explicit before AND after 2b — no transition:
    expect(parseModelSpec("or/qwen/qwen3-coder").isExplicitProvider).toBe(true);
    expect(parseModelSpec("openrouter@qwen/qwen3-coder").isExplicitProvider).toBe(true);
    // Bare vendor/model forms parse to their OWN provider → stay chain-eligible:
    expect(parseModelSpec("qwen/qwen3-coder").provider).toBe("qwen");
    expect(parseModelSpec("qwen/qwen3-coder").isExplicitProvider).toBe(false);
  });
});

// ---- #65 composition pin (dispatch: pin by test, not by comment) --------------

describe("S4-d lot A: RoutingError is PRE-STREAM — composes with the #65 mid-stream policy lane without interaction", () => {
  test("the RoutingError 400 is a plain JSON response, never an SSE stream", async () => {
    const port = await spin();
    const res = await fetch(`http://127.0.0.1:${port}/v1/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "zai@gm-4.6",
        max_tokens: 16,
        stream: true, // even when the client asked to stream
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    const raw: any = await res.json();

    // RoutingError fires at handler CONSTRUCTION (before any stream exists),
    // which is what makes it a lane distinct from the #65 policy-refusal retry
    // (mid-stream predicate !sawMessageStart && highestSeenIndex === -1 &&
    // !lastBlockOpen in anthropic-sse.ts). Asserting content-type JSON — not
    // text/event-stream — is the pin that the two lanes cannot meet.
    expect(res.status).toBe(400);
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(raw?.error?.type).toBe("invalid_request_error");
    // And never the #65 surfacing marker:
    expect(JSON.stringify(raw)).not.toContain("[Upstream policy refusal");
  });
});

// ---- structural pins (S4-d dispatch: absorb without breaking our invariants) --

describe("S4-d lot A: structural invariant pins on proxy-server.ts source", () => {
  const source = readFileSync(new URL("./proxy-server.ts", import.meta.url), "utf-8");

  // v14 (#641 R3c), same invariant in this base's shape: the route calls no
  // `interceptWebTools` (no such call exists in proxy-server.ts here — web
  // tools are dispositioned in the stream parsers), and it no longer constructs
  // the handler itself. Everything after the relay branch goes through
  // `handleWithCascade`, which resolves, constructs and logs.
  test("relay branch stays BEFORE the cascade walker (which constructs the handler and logs) in /v1/messages", () => {
    const routeStart = source.indexOf('app.post("/v1/messages"');
    const routeEnd = source.indexOf('app.post("/v1/chat/completions"');
    expect(routeStart).toBeGreaterThan(-1);
    expect(routeEnd).toBeGreaterThan(routeStart);
    const route = source.slice(routeStart, routeEnd);

    const relayAt = route.indexOf("forwardToUpstream(");
    const walkerCallAt = route.indexOf("handleWithCascade(");
    // A one-sided hunk from upstream would invert this order without breaking
    // the build; mode-aware capture and the leak policy depend on it.
    expect(relayAt).toBeGreaterThan(-1);
    expect(walkerCallAt).toBeGreaterThan(relayAt);

    // The walker is where the handler is constructed and the request logged.
    // It is defined above the routes; `logRequest(` has ONE call site in this
    // file, so "between the walker's start and the route" is exact.
    const walkerStart = source.indexOf("const handleWithCascade = async (");
    expect(walkerStart).toBeGreaterThan(-1);
    const walkerToRoute = source.slice(walkerStart, routeStart);
    expect(walkerToRoute).toContain("getHandlerForRequest(");
    expect(walkerToRoute).toContain("logRequest(");
  });

  // v14 (#641 R3c): ONE call site, not main's two. The cascade wiring on this
  // base is "deliberately narrower than main's loop" (#641 G8, proxy-server.ts):
  // handler resolution takes a model alone and never swaps, so the handler-swap
  // half of the seam does not exist here. The cascade walker is the seam's only
  // caller — still a single resolution seam.
  test("resolveFailoverTargetForSession remains the single resolution seam (cascade loop)", () => {
    const count = (source.match(/resolveFailoverTargetForSession\(/g) ?? []).length;
    expect(count).toBe(1);
    const seamAt = source.indexOf("resolveFailoverTargetForSession(");
    expect(seamAt).toBeGreaterThan(source.indexOf("const handleWithCascade = async ("));
    expect(seamAt).toBeLessThan(source.indexOf("logRequest("));
    // and nothing resolves a step beside the seam
    expect(source).not.toMatch(/\bresolveFailoverTarget\(/);
  });

  test("the 6b fail-loud guard sits BEFORE the step-7 OpenRouter fall-through", () => {
    const guardAt = source.indexOf('Explicit model "${target}" could not be routed');
    const step7At = source.indexOf(
      '7. OpenRouter Handler (default for any model with "/" or explicit OpenRouter spec)'
    );
    expect(guardAt).toBeGreaterThan(-1);
    expect(step7At).toBeGreaterThan(guardAt);
  });

  // Review addition (ai-01, 2026-09-21). The onError backstop returned 500 for
  // EVERY error, RoutingError included. Not a live defect — all three routes
  // that can raise one map it first — but it is where a FUTURE route lands, and
  // a 500 there hands back the retryable status this change exists to remove.
  // Structural rather than behavioural on purpose: making a RoutingError escape
  // to onError requires a route that does not exist yet, so a behavioural test
  // would have to invent one and would then pin the invention, not the backstop.
  //
  // v14 (#641 R3c): the mapping was absent on this branch — the backstop
  // answered 500 for every error — and is restored in main's form.
  test("the onError backstop keeps a RoutingError terminal (400, not a retryable 500)", () => {
    const onErrorAt = source.indexOf("app.onError((err, c) =>");
    expect(onErrorAt).toBeGreaterThan(-1);
    // Scope to the handler body, so a mapping elsewhere in the file cannot
    // satisfy this by accident — the whole point is WHERE the check sits.
    const body = source.slice(onErrorAt, onErrorAt + 1200);
    expect(body).toContain("err instanceof RoutingError");
    const mapAt = body.indexOf("err instanceof RoutingError");
    const fallbackAt = body.indexOf("wrapAnthropicError(500");
    expect(fallbackAt).toBeGreaterThan(mapAt); // the 400 must be reached first
  });

  // Added 2026-09-22 (po-2025, hub-bearer cycle). The /v1/messages catch and the
  // /count_tokens catch both returned 500 through log(), which writes to the
  // debug FILE only and is a no-op unless --debug — and the hub container runs
  // with debug off. So the hub could serve a 500 while its own `docker logs`
  // showed nothing at all, which is precisely the shape the fleet reported as
  // `hub HTTP 500` with no obtainable cause (relay.ts maps any `status >= 500`
  // to markFail → AUTONOMOUS hysteresis). Measured on the hub 2026-09-22
  // 03:18:02Z: 18 requests across 6 machines and 4 models reached no upstream
  // (no `[ttft]` for any of them) and the hub logged no line — while the
  // instrument that WOULD have carried one was demonstrably live (773
  // `[claudish]` lines in the same 20-minute window, all through logStderr).
  // Structural pin: a future refactor must not silence this again.
  test("a 500 on a forwarded route emits a countable stderr marker, not a silent log()", () => {
    const markers = source.match(/\[Proxy\] ERROR 500/g) ?? [];
    // Positive control: the pattern must actually match, or "not silent" would
    // be vacuous. Two sites: /v1/messages and /count_tokens.
    expect(markers.length).toBeGreaterThanOrEqual(2);
    expect(source).toContain("logStderr(`[Proxy] ERROR 500");
    // and never the silent form: `log(` here would be invisible without --debug
    expect(source).not.toContain("log(`[Proxy] ERROR 500");
  });
});
