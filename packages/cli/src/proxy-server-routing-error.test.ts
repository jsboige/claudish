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
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { createProxyServer } from "./proxy-server.js";
import { HOPS_HEADER } from "./fork/server/relay.js";
import { getInstanceId } from "./instance-id.js";
import { parseModelSpec } from "./providers/model-parser.js";
import { wrapAnthropicError } from "./handlers/shared/anthropic-error.js";
import { resetOpenRouterCatalogForTests } from "./providers/catalog-resolvers/openrouter.js";
import { getRuntimeProfiles, getRuntimeProviders } from "./providers/runtime-providers.js";
import { getActiveFailovers, isQuotaExhaustion } from "./fork/failover.js";
import { installStubFetch } from "./test-support/stub-fetch.js";
import { sandboxedHomePath } from "./test-support/sandboxed-home-path.js";
import type { ProxyServer } from "./types.js";

// ---- harness -----------------------------------------------------------------

// #1702/#1719 — no fixed port is claimed here: spin and spinRelay bind 0 and
// return the running server's port (`ProxyServer.port`, resolved by
// `createProxyServer` from `server.address()`).

let activeProxy: ProxyServer | null = null;

// profile-config resolves its path at module load as join(homedir(), ".claudish",
// "config.json") and reads per call — so determinism (no operator
// customEndpoints, no stored keys, no defaultProvider) requires sandboxing the
// REAL file and restoring it afterwards. Same strategy as upstream's
// explicit-spec-no-credential.test.ts.
const CONFIG_DIR = join(homedir(), ".claudish");
const REAL_CONFIG_PATH = sandboxedHomePath(join(CONFIG_DIR, "config.json"));
let configBackup: string | null = null;
let configExisted = false;

// Provider credential env vars — snapshotted+deleted for the duration so the
// missing-credential paths are deterministic on any machine (a dev box with
// every key set must behave like a bare CI runner).
const PROVIDER_ENV_KEYS = [
  "ZAI_API_KEY", "ZAI_CODING_API_KEY", "GLM_API_KEY", "ZHIPU_API_KEY",
  "GLM_CODING_API_KEY", "MOONSHOT_API_KEY", "KIMI_API_KEY", "KIMI_CODING_API_KEY",
  "OPENAI_API_KEY", "OPENAI_CODEX_API_KEY", "GEMINI_API_KEY", "OPENROUTER_API_KEY",
  "MINIMAX_API_KEY", "MINIMAX_CODING_API_KEY", "LITELLM_API_KEY", "POE_API_KEY",
  "DEEPSEEK_API_KEY", "CLAUDE_API_KEY", "ANTHROPIC_API_KEY",
  "CLAUDISH_NO_ANTHROPIC", "CLAUDISH_FAILOVER_ACTIVE",
  // Proxy AUTH, not a provider credential — and the reason every HTTP
  // assertion below was inert on any provisioned machine: `bun` auto-loads
  // the repo `.env` (bash does not), that file carries CLAUDISH_PROXY_KEY on
  // every deployed host, so `proxyKeys` came back non-empty
  // (proxy-server.ts:393-396) and the requests took a 401 "invalid proxy
  // authentication" BEFORE reaching guard 6b or any RoutingError mapping.
  // 4 of 12 red on ai-01, green on a machine with no such `.env` — which is
  // exactly the "dev box must behave like a bare CI runner" goal above.
  "CLAUDISH_PROXY_KEY", "CLAUDISH_PROXY_KEY_PREVIOUS",
  // #1405 — the relay-local refusal switch. Unset = the new 503 behaviour (a
  // bare relay seat sandbox needs the same determinism as the credential vars:
  // a host that exports "0" must not silently turn the new tests green).
  "CLAUDISH_RELAY_LOCAL_REFUSAL_503",
  // The default provider — the fallback hop appended to every bare-name chain.
  // A host that exports one (or an OPENROUTER_API_KEY, which promotes
  // openrouter) would FILL the empty chain the #1634-review pin needs to stay
  // empty, and the pin would measure the host instead of the code.
  "CLAUDISH_DEFAULT_PROVIDER",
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
    try { rmSync(REAL_CONFIG_PATH); } catch {}
  }
  configBackup = null;
  configExisted = false;
  for (const k of PROVIDER_ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
}

async function spin(): Promise<number> {
  activeProxy = await createProxyServer(0, undefined, undefined, false, undefined, undefined, {
    quiet: true,
  });
  return activeProxy!.port;
}

// #1405 — a RELAY seat. `alive: false` is the AUTONOMOUS shape the issue comment
// measured on po-2028: the forward branch is skipped entirely, so the request
// reaches the LOCAL pipeline with no egress at all (the file-level guard above
// would flag any attempt to reach `upstream`). A NOMINAL forward is exercised by
// relay.test.ts, not here.
async function spinRelay(alive: boolean): Promise<number> {
  activeProxy = await createProxyServer(0, undefined, undefined, false, undefined, undefined, {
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
  return activeProxy!.port;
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
  try { raw = await res.json(); } catch { raw = null; }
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
  try { raw = await res.json(); } catch { raw = null; }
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
  // #921 — the CI suite runs every file in ONE process, and the catalog's
  // warm slot is module-level single-flight state: without this reset, a warm
  // started by an earlier file (real network fetch, 8s abort budget) can
  // still be in flight here, and every ensureCatalogReady(5000) below races
  // that foreign promise instead of this file's own stub — the or@ test then
  // burns its whole 5s default budget on a fetch it never made.
  resetOpenRouterCatalogForTests();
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
  if (activeProxy) { await activeProxy.shutdown(); activeProxy = null; }
  if (restoreFetch) { restoreFetch(); restoreFetch = null; }
  const outside = egress.filter((u) => !CATALOG_URL.test(u));
  egress.length = 0;
  restore();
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
    expect(egress.filter((u) => !CATALOG_URL.test(u))).toEqual(["https://openrouter.ai/api/v1/models"]);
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
    const { status, raw } = await ask(port, "or@qwen/qwen3-coder-next", "/v1/messages/count_tokens");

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
    // .test.ts). #1422: so is a PARSEABLE body with no usable `model` — and this
    // test used to pin the 500 by posting `{}`, which WAS the crash (a model-less
    // body reached the cascade and `requestedModel.toLowerCase()` threw). The pin
    // now needs a body that passes admission and still throws OUTSIDE routing: a
    // non-array `tools` reaches `(body.tools || []).map(...)` in the handler, a
    // plain TypeError whose 500 mapping is deliberately unchanged (measured
    // 2026-12-04: 500 api_error, "TypeError: (body.tools || []).map is not a
    // function" — thrown before any credential check or upstream fetch).
    const port = await spin();
    const res = await fetch(`http://127.0.0.1:${port}/v1/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "claude-sonnet-5",
        max_tokens: 16,
        stream: false,
        tools: "not-an-array",
        messages: [{ role: "user", content: "hi" }],
      }),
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

  // #1634 moved the EXPLICIT known-provider variant from "terminal 400 even on
  // a relay seat" into this 503 class — its pins are in the #1634 block below.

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

// ---- #1634: the EXPLICIT known-provider variant joins the 503 class ---------
//
// #1405 kept the explicit `provider@model` miss terminal on purpose ("an
// operator named a provider this seat was asked to serve"). On this fleet the
// premise does not hold: `cx@…` is the documented way for a client seat to
// reach the codex-lane models (the terra / sol / luna agent definitions pin
// it) and every relay seat lacks that credential BY CONSTRUCTION — only the
// hub holds it. Measured 10/12 on myia-ai-01: a request served locally after
// the forward failed answered `cx@gpt-6.1-terra` with a terminal 400, and no
// Anthropic SDK retries a 400.
//
// The discriminator is TYPED (RoutingError.kind at the throw site), never a
// prose match — the forged-name pins below are the reason.
describe("#1634 relay seat: an EXPLICIT known-provider spec with no credential is a retryable 503", () => {
  // Two shapes of the ONE class, on purpose: `zai` has an API_KEY_MAP entry
  // (its 400 carries an env-var advice sentence), `deepseek` is known through
  // the builtin registry only (no advice — the `openai-codex` shape the
  // incident measured).
  const WITH_KEY_ENTRY = "zai@gm-4.6";
  const REGISTRY_ONLY = "deepseek@deepseek-chat";

  test("RED PIN: AUTONOMOUS relay seat → 503 + retry-after naming the spec and the mode, without the env-var advice", async () => {
    const port = await spinRelay(false);
    const { result, lines } = await withJournal(() => ask(port, WITH_KEY_ENTRY));
    const { status, raw, headers } = result;

    expect(status).toBe(503);
    expect(raw?.type).toBe("error");
    expect(raw?.error?.type).toBe("overloaded_error");
    // The VALUE, not its presence (#1421 review 04/12).
    expect(headers.get("retry-after")).toBe("30");
    expect(raw?.error?.message).toContain(WITH_KEY_ENTRY);
    expect(raw?.error?.message).toContain("AUTONOMOUS");
    // The router's own reason STAYS; its ADVICE does not: "Set ZAI_API_KEY
    // (env, config, or 1Password import)" is for the machine that owns the
    // credential, never a seat that was never meant to serve the model.
    expect(raw?.error?.message).toContain("its provider has no credential");
    expect(raw?.error?.message).toContain('No API key for provider "zai".');
    expect(raw?.error?.message).not.toContain("Set ZAI_API_KEY");
    expect(raw?.error?.message).not.toContain("1Password");
    expect(raw?.error?.message).not.toContain("claudish login");
    expect(relayRefusalLine(lines)).toContain(`for "${WITH_KEY_ENTRY}" (autonomous)`);
  });

  test("a provider known through the registry only (the openai-codex shape) earns the same 503", async () => {
    const port = await spinRelay(false);
    const { result, lines } = await withJournal(() => ask(port, REGISTRY_ONLY));
    const { status, raw, headers } = result;

    expect(status).toBe(503);
    expect(headers.get("retry-after")).toBe("30");
    expect(raw?.error?.type).toBe("overloaded_error");
    expect(raw?.error?.message).toContain(REGISTRY_ONLY);
    // No API_KEY_MAP entry → the 400 never carried an advice sentence; the
    // reason line is the two router sentences, whole.
    expect(raw?.error?.message).toContain(
      'No API key for provider "deepseek".'
    );
    expect(relayRefusalLine(lines)).toContain(`for "${REGISTRY_ONLY}" (autonomous)`);
  });

  // The incident's own spec. `openai-codex` has an OAuth-file fallback
  // (`~/.claudish/codex-oauth.json`): on a machine that holds it the spec
  // ROUTES, and this pin would describe that machine, not the code. Skipped
  // there, by name.
  test.skipIf(existsSync(join(CONFIG_DIR, "codex-oauth.json")))(
    "the incident's own spec, cx@gpt-6.1-terra, is refused 503 — not the terminal 400",
    async () => {
      const port = await spinRelay(false);
      const { status, raw, headers } = await ask(port, "cx@gpt-6.1-terra");

      expect(status).toBe(503);
      expect(headers.get("retry-after")).toBe("30");
      expect(raw?.error?.type).toBe("overloaded_error");
      expect(raw?.error?.message).toContain("cx@gpt-6.1-terra");
      expect(raw?.error?.message).not.toContain("unknown provider");
    }
  );

  test("a live relay whose forward fails: the explicit class is refused 503 labelled (forward-fell-through)", async () => {
    // The field shape of the incident — `[Relay] forward failed (…) → this
    // request served LOCALLY`. The relay is alive, the forward IS attempted
    // (127.0.0.1:9, #622's dead upstream), and the refusal must name that.
    const port = await spinRelay(true);
    const { result, lines } = await withJournal(() => ask(port, WITH_KEY_ENTRY));

    expect(result.status).toBe(503);
    expect(result.headers.get("retry-after")).toBe("30");
    expect(result.raw?.error?.message).toContain("the forward to the hub fell through");
    expect(lines.some((l) => l.includes("[Relay] forward connect failed"))).toBe(true);
    expect(relayRefusalLine(lines)).toContain(`for "${WITH_KEY_ENTRY}" (forward-fell-through)`);
  });

  test("a PLAIN seat (no relay) keeps the terminal 400 and its env-var advice", async () => {
    // The control that proves the relay is the variable: same sandbox, same
    // spec, no relay → the pre-#1634 answer, byte for byte in its advice.
    const port = await spin();
    const keyed = await ask(port, WITH_KEY_ENTRY);

    expect(keyed.status).toBe(400);
    expect(keyed.headers.get("retry-after")).toBeNull();
    expect(keyed.raw?.error?.type).toBe("invalid_request_error");
    expect(keyed.raw?.error?.message).toContain("Set ZAI_API_KEY (env, config, or 1Password import).");

    const registryOnly = await ask(port, REGISTRY_ONLY);
    expect(registryOnly.status).toBe(400);
    expect(registryOnly.headers.get("retry-after")).toBeNull();
    expect(registryOnly.raw?.error?.message).toBe(
      'Explicit model "deepseek@deepseek-chat" could not be routed — its provider has no credential. ' +
        'No API key for provider "deepseek".'
    );
  });

  test("the OpenAI ingress carries the same 503 + retry-after for the explicit class", async () => {
    const port = await spinRelay(false);
    const { status, raw, headers } = await askOpenAI(port, REGISTRY_ONLY);

    expect(status).toBe(503);
    expect(raw?.error?.type).toBe("overloaded_error");
    expect(raw?.error?.message).toContain(REGISTRY_ONLY);
    expect(headers.get("retry-after")).toBe("30");
  });

  test("the kill switch CLAUDISH_RELAY_LOCAL_REFUSAL_503=0 restores the 400 for the explicit class too", async () => {
    process.env.CLAUDISH_RELAY_LOCAL_REFUSAL_503 = "0";
    const port = await spinRelay(false);
    const { status, raw, headers } = await ask(port, WITH_KEY_ENTRY);

    expect(status).toBe(400);
    expect(headers.get("retry-after")).toBeNull();
    expect(raw?.error?.type).toBe("invalid_request_error");
    expect(raw?.error?.message).toContain("Set ZAI_API_KEY");
  });

  test("an UNKNOWN provider stays a terminal 400 on a relay seat — a typo is a wiring fact, no retry-after", async () => {
    const port = await spinRelay(false);
    const native = await ask(port, "no-such-provider-1634@gm-4.6");
    expect(native.status).toBe(400);
    expect(native.headers.get("retry-after")).toBeNull();
    expect(native.raw?.error?.message).toBe(
      'Explicit model "no-such-provider-1634@gm-4.6" could not be routed — unknown provider "no-such-provider-1634".'
    );

    const openai = await askOpenAI(port, "no-such-provider-1634@gm-4.6");
    expect(openai.status).toBe(400);
    expect(openai.headers.get("retry-after")).toBeNull();
  });

  test("a URL model (custom-url) keeps its terminal 400 on a relay seat", async () => {
    // `custom-url` is a URL model, not a provider name (#1534): it names an
    // endpoint, which no hub serves on this seat's behalf either.
    const port = await spinRelay(false);
    const { status, headers, raw } = await ask(port, "http://a@b");

    expect(status).toBe(400);
    expect(headers.get("retry-after")).toBeNull();
    expect(raw?.error?.message).toContain('No API key for provider "custom-url".');
  });

  test("a model NAME that carries the no-credential wording cannot buy the 503 — the class is typed, not prose-matched", async () => {
    // The message a prose match would read: `Explicit model "…@x" could not be
    // routed — its provider has no credential." could not be routed — unknown
    // provider …`. A substring match fires on the QUOTED half and refuses a
    // request no hub can serve; the kind says what the throw site decided.
    const port = await spinRelay(false);
    const forged = await ask(
      port,
      'no-such-provider-1634@x" could not be routed — its provider has no credential.'
    );

    expect(forged.status).toBe(400);
    expect(forged.headers.get("retry-after")).toBeNull();
    expect(forged.raw?.error?.message).toContain('unknown provider "no-such-provider-1634"');
  });

  test("a model NAME that carries the CHAIN wording cannot buy the 503 either (#1405's class stays its own)", async () => {
    const port = await spinRelay(false);
    const forged = await ask(
      port,
      'no-such-provider-1634@x No credentialed providers in chain for "y"'
    );

    expect(forged.status).toBe(400);
    expect(forged.headers.get("retry-after")).toBeNull();
    expect(forged.raw?.error?.message).toContain('unknown provider "no-such-provider-1634"');
  });

  test("count_tokens keeps the 400 on a relay seat for the explicit class (the #1405 boundary, unchanged)", async () => {
    const port = await spinRelay(false);
    const { status, headers } = await ask(port, REGISTRY_ONLY, "/v1/messages/count_tokens");

    expect(status).toBe(400);
    expect(headers.get("retry-after")).toBeNull();
  });

  test("the refusal starts no cascade walk, writes no failover state, and is never read as a quota wall", async () => {
    // A RoutingError is thrown BEFORE any handler exists; the cascade's catch
    // rethrows it on the nominal attempt (stepIndex < 0), so the 503 is built
    // downstream of the walk, which needs a handler that answered an overload.
    // The refusal line is PRESENT under the same instrument, so the absence
    // of every [Failover] marker below is a measurement, not a blind spot.
    const port = await spinRelay(false);
    const { result, lines } = await withJournal(() => ask(port, WITH_KEY_ENTRY));

    expect(result.status).toBe(503);
    expect(relayRefusalLine(lines)).toBeDefined();
    expect(lines.filter((l) => l.includes("[Failover]"))).toEqual([]);
    expect(lines.filter((l) => l.includes("[Nominal]"))).toEqual([]);
    expect(getActiveFailovers()).toEqual([]);
    // The wording must never match the classifier that arms a cascade — on
    // the one status on which it reads the body.
    const message = String(result.raw?.error?.message);
    expect(isQuotaExhaustion(429, message)).toBe(false);
    // Positive control — the predicate is not vacuous on this call shape.
    expect(isQuotaExhaustion(429, "Rate limited: weekly usage limit reached")).toBe(true);
  });
});

// ---- #1634 review 11/12: the OTHER chain-miss reasons stay terminal 400 -----
//
// `RoutingError` defaults to kind `chain-miss`, and the bare-model throw
// (proxy-server.ts:1669) carries ANY `plan.reason` from the router — not only
// the missing-credential one. The router has three (providers/routing-rules.ts:
// `No routing rule matched "<model>".` (:426), `No credentialed providers in
// chain for "<model>" …` (:448) and `No providers available for "<model>".`
// (:449)), and only the middle one is the class the 503 exists for.
//
// The empty chain is the operator's DELIBERATE no-route outcome: `routing["*"]
// = []` plus a present-empty `CLAUDISH_DEFAULT_PROVIDER` (env form only — a
// config `""` is dropped by a truthiness guard). Retrying it would be the loop
// #1534 closed for the unknown provider: nothing can serve it, and the same
// answer comes from the hub.
describe("#1634 review 11/12: an empty chain is the operator's no-route, not a retryable 503", () => {
  // The name carries a "/": a bare name WITHOUT one is classified
  // `native-anthropic` by the parser, and the native-lane credential guard
  // refuses it (403) BEFORE the router is consulted — the empty chain would
  // never be reached. A "/" name is classified `unknown`, so it reaches
  // route() and the empty chain is what answers.
  const EMPTY_CHAIN_MODEL = "empty-chain-model-1634/v1";

  test("RED PIN: a relay seat + an empty chain → terminal 400, no retry-after, no #1405 message", async () => {
    // The strict no-fallback shape: an empty catch-all AND a present-empty
    // default provider, so the chain stays empty (env form — the config `""`
    // is dropped by a truthiness guard and would fall back to openrouter).
    writeConfig({ routing: { "*": [] } });
    process.env.CLAUDISH_DEFAULT_PROVIDER = "";
    const port = await spinRelay(false);
    const { result, lines } = await withJournal(() => ask(port, EMPTY_CHAIN_MODEL));

    // The router's reason is the EMPTY CHAIN's, not the missing-credential one.
    expect(result.raw?.error?.message).toContain(`No routing rule matched "${EMPTY_CHAIN_MODEL}"`);
    expect(result.raw?.error?.message).not.toContain("No credentialed providers in chain for");
    // Terminal, exactly like the plain-seat no-route: no Anthropic SDK retries
    // a 400, and nothing can serve this request.
    expect(result.status).toBe(400);
    expect(result.raw?.type).toBe("error");
    // NOT the #1405 class: no retry-after, and none of its wording.
    expect(result.headers.get("retry-after")).toBeNull();
    expect(result.raw?.error?.message).not.toContain("answered");
    expect(result.raw?.error?.message).not.toContain("holds no credential");
    expect(result.raw?.error?.message).not.toContain("Retry shortly");
    // And no refusal line: the relay-local refusal never fired.
    expect(relayRefusalLine(lines)).toBeUndefined();
  });

  test("CONTROL: the same empty chain on a PLAIN seat (no relay) is also a terminal 400", async () => {
    writeConfig({ routing: { "*": [] } });
    process.env.CLAUDISH_DEFAULT_PROVIDER = "";
    const port = await spin();
    const { status, raw, headers } = await ask(port, EMPTY_CHAIN_MODEL);

    // The control that proves the relay is not the variable in the pin above:
    // same config, no relay → the same terminal 400.
    expect(status).toBe(400);
    expect(raw?.error?.message).toContain(`No routing rule matched "${EMPTY_CHAIN_MODEL}"`);
    expect(headers.get("retry-after")).toBeNull();
  });
});

// ---- fail-closed leak guard, behavioral (invariant from the S4-d dispatch) ----

describe("S4-d lot A: CLAUDISH_NO_ANTHROPIC stays fail-closed", () => {
  test("bare native name on a NO_ANTHROPIC host without budget reroute → clean 503 refusal, never api.anthropic.com", async () => {
    process.env.CLAUDISH_NO_ANTHROPIC = "1";
    const port = await spin();
    const { status, raw } = await ask(port, "claude-opus-5");

    expect(status).toBe(503);
    expect(raw?.error?.message).toContain("CLAUDISH_NO_ANTHROPIC");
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
    console.error = (...args: unknown[]) => { consoleErrors.push(args); };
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

// ---- #1534: an unknown or REVERSED provider@model is not a credential problem --
//
// §6b threw ONE RoutingError for two different causes. For a provider this
// proxy knows and whose key did not resolve, "its provider has no credential"
// is right. For a provider it has never heard of — most often a REVERSED
// spec, `model@endpoint` typed where `endpoint@model` was meant — the same
// text sent the operator hunting a credential that was in place (issue
// #1534, measured 2026-12-07 on the hub: correct order 200 in 2.7 s, reversed
// order the "no credential" 400 in 18 ms).
//
// The custom endpoint below is registered the way an operator declares one
// (config.customEndpoints, read once per createProxyServer) and removed
// afterwards by name: the runtime registry is module-level and CI runs the
// whole suite in ONE process (#921), so a leaked endpoint would answer
// "known" in a later file. By name, never clearRuntimeRegistry() — that would
// also drop what files running after this one have registered.
describe("#1534: §6b names an unknown provider instead of a missing credential", () => {
  const EP = "ep-mellum-1534";
  const EP_MODEL = "po2026-mellum-awq";
  const REVERSED = `${EP_MODEL}@${EP}`;
  const CORRECT = `${EP}@${EP_MODEL}`;

  function registerEndpoint(): void {
    writeConfig({
      customEndpoints: {
        [EP]: { kind: "simple", url: "http://127.0.0.1:9/v1", format: "openai", apiKey: "test-key" },
      },
    });
  }

  function unregisterEndpoint(): void {
    // The registry exposes a ReadonlyMap view of its own Map; removal has no
    // public helper, and this is the narrowest honest write.
    (getRuntimeProviders() as Map<string, unknown>).delete(EP);
    (getRuntimeProfiles() as Map<string, unknown>).delete(EP);
  }

  afterEach(() => { unregisterEndpoint(); });

  test("an unknown provider is named as unknown — never as a missing credential", async () => {
    const port = await spin();
    const { status, raw } = await ask(port, "no-such-provider-1534@gm-4.6");

    expect(status).toBe(400);
    expect(raw?.error?.type).toBe("invalid_request_error");
    expect(raw?.error?.message).toBe(
      'Explicit model "no-such-provider-1534@gm-4.6" could not be routed — unknown provider "no-such-provider-1534".'
    );
    // The regression this pins: the old text claimed a credential was missing
    // and pointed at an env var that has nothing to do with the request.
    expect(raw?.error?.message).not.toContain("no credential");
    expect(raw?.error?.message).not.toContain("No API key");
    // Nothing to suggest: the model half names no provider this proxy knows.
    expect(raw?.error?.message).not.toContain("did you mean");
    // Still the routing contract: never a fallthrough to the OpenRouter handler.
    expect(egress.filter((u) => !CATALOG_URL.test(u))).toEqual([]);
  });

  test("a REVERSED spec of a registered custom endpoint is told the order it meant", async () => {
    registerEndpoint();
    const port = await spin();
    const { status, raw } = await ask(port, REVERSED);

    expect(status).toBe(400);
    expect(raw?.error?.type).toBe("invalid_request_error");
    expect(raw?.error?.message).toContain(`unknown provider "${EP_MODEL}"`);
    expect(raw?.error?.message).toContain(`did you mean "${CORRECT}"?`);
    expect(raw?.error?.message).not.toContain("no credential");
    expect(egress.filter((u) => !CATALOG_URL.test(u))).toEqual([]);

    // CONTROL — the credential was in place all along: the correct order
    // resolves PAST the 6b guard. count_tokens is answered locally by a
    // non-native handler (an estimate, no upstream fetch), which is what makes
    // "it routed" observable without a provider socket.
    const control = await ask(port, CORRECT, "/v1/messages/count_tokens");
    expect(control.status).toBe(200);
    expect(typeof control.raw?.input_tokens).toBe("number");
    expect(egress.filter((u) => !CATALOG_URL.test(u))).toEqual([]);
  });

  test("a known provider without a key keeps the existing text, byte for byte — and earns no suggestion", async () => {
    const port = await spin();
    const { status, raw } = await ask(port, "zai@gm-4.6");

    expect(status).toBe(400);
    // The pre-#1534 wording, unchanged: provider known, key missing.
    expect(raw?.error?.message).toBe(
      'Explicit model "zai@gm-4.6" could not be routed — its provider has no credential. ' +
        'No API key for provider "zai". Set ZAI_API_KEY (env, config, or 1Password import).'
    );

    // The suggestion is built for an UNKNOWN provider only. Here the model
    // half names a known provider ("openai"), which is exactly the shape a
    // suggestion rule applied to every spec would get wrong.
    const twin = await ask(port, "zai@openai");
    expect(twin.status).toBe(400);
    expect(twin.raw?.error?.message).toBe(
      'Explicit model "zai@openai" could not be routed — its provider has no credential. ' +
        'No API key for provider "zai". Set ZAI_API_KEY (env, config, or 1Password import).'
    );
    expect(twin.raw?.error?.message).not.toContain("unknown provider");
    expect(twin.raw?.error?.message).not.toContain("did you mean");
  });

  test("a URL model is not a provider spec — the unknown-provider wording is not applied to it", async () => {
    // `http://…@…` parses to the pseudo-provider `custom-url` and, when the
    // URL resolves to no local handler, reaches the same guard. It is not a
    // provider NAME, so #1534 leaves its older wording alone. This pins the
    // SCOPE of the new branch: a provider spec, nothing else.
    const port = await spin();
    const { status, raw } = await ask(port, "http://a@b");

    expect(status).toBe(400);
    expect(raw?.error?.message).not.toContain("unknown provider");
    expect(raw?.error?.message).not.toContain("did you mean");
  });

  test("the new wording is never read as a quota wall", async () => {
    // The constraint, as the issue states it: the words must not match the
    // classifier that arms a cascade. Pinned on the classifier itself, with
    // the one status on which it reads the body — a 400 never reaches it.
    registerEndpoint();
    const port = await spin();
    const reversed = await ask(port, REVERSED);
    const unknown = await ask(port, "no-such-provider-1534@gm-4.6");

    expect(reversed.status).toBe(400);
    expect(unknown.status).toBe(400);
    expect(isQuotaExhaustion(429, String(reversed.raw?.error?.message))).toBe(false);
    expect(isQuotaExhaustion(429, String(unknown.raw?.error?.message))).toBe(false);
    // Positive control — the predicate is not vacuous on this call shape.
    expect(isQuotaExhaustion(429, "Rate limited: weekly usage limit reached")).toBe(true);
  });

  test("an unknown provider stays a terminal 400 on a relay seat answering locally, on both ingresses", async () => {
    // #1405 turns ONE routing class into a retryable 503 on a seat that
    // answers locally: the chain miss ("No credentialed providers in chain
    // for …"). A spec that can never route is not that class — a retry-after
    // would send the client back into a request no hub can serve either.
    registerEndpoint();
    const port = await spinRelay(false);
    const native = await ask(port, REVERSED);
    expect(native.status).toBe(400);
    expect(native.headers.get("retry-after")).toBeNull();
    expect(native.raw?.error?.message).toContain(`did you mean "${CORRECT}"?`);

    const openai = await askOpenAI(port, REVERSED);
    expect(openai.status).toBe(400);
    expect(openai.headers.get("retry-after")).toBeNull();
    expect(openai.raw?.error?.message).toContain(`did you mean "${CORRECT}"?`);
  });
});

// ---- #1544: a prototype-key provider is UNKNOWN — never a 500, never "known" --
//
// `PROVIDER_SHORTCUTS` and `API_KEY_MAP` are plain objects, and both were read
// with the request's own provider half: `PROVIDER_SHORTCUTS[providerPart] ||
// providerPart` (model-parser.ts) and §6b's `API_KEY_MAP[name] !== undefined`.
// A plain object owns no `constructor` and no `__proto__` — but it INHERITS
// both. For those two names (the only Object.prototype members that survive
// the parser's lowercasing) the bracket read answered an inherited member: the
// `Object` function, `Object.prototype`. parseModelSpec then returned a
// non-string `provider`, and the first `.toLowerCase()` on it threw — a
// retryable 500 where the request deserves #1534's terminal "unknown provider"
// 400. Had the name reached §6b as a string, `API_KEY_MAP["constructor"] !==
// undefined` would have counted it as a KNOWN provider and answered "no
// credential" for a provider that does not exist.
describe("#1544: a prototype-key provider half is an unknown provider — never a 500", () => {
  // The three names the issue pins. Only the first two are live hazards: the
  // parser lowercases the provider half, and `toString` becomes `tostring`, a
  // name no prototype owns. It stays as the issue's third pin — and as the
  // proof that the fix is not "lowercase harder".
  const PROTOTYPE_KEYS = ["constructor", "__proto__", "toString"] as const;

  // The contract, stated once: the exact #1534 text for an unknown provider.
  // Anything else is the regression — the 500 of a non-string provider, or the
  // "no credential" text §6b gives a KNOWN one.
  function expectUnknownProvider(
    result: { status: number; raw: any; headers: Headers },
    key: string
  ): void {
    expect(result.status).toBe(400);
    expect(result.headers.get("retry-after")).toBeNull();
    expect(result.raw?.error?.message).toBe(
      `Explicit model "${key}@x" could not be routed — unknown provider "${key.toLowerCase()}".`
    );
  }

  const INGRESSES = [
    { label: "/v1/messages", send: (port: number, model: string) => ask(port, model) },
    {
      label: "/v1/chat/completions",
      send: (port: number, model: string) => askOpenAI(port, model),
    },
  ] as const;

  for (const { label, send } of INGRESSES) {
    describe(`on ${label}`, () => {
      for (const key of PROTOTYPE_KEYS) {
        test(`"${key}@x" → the terminal 400 "unknown provider"`, async () => {
          const port = await spin();
          expectUnknownProvider(await send(port, `${key}@x`), key);
          // Never a fallthrough to the OpenRouter handler: no provider socket
          // is opened for a spec that names no provider.
          expect(egress.filter((u) => !CATALOG_URL.test(u))).toEqual([]);
        });
      }
    });
  }

  test("on a relay seat answering locally, both ingresses — terminal, no retry-after", async () => {
    // Same AUTONOMOUS shape as the #1534 pin above: the local pipeline, no
    // forward. Before the fix the seat answered its own clients the 500.
    const port = await spinRelay(false);
    for (const key of ["constructor", "__proto__"] as const) {
      expectUnknownProvider(await ask(port, `${key}@x`), key);
      expectUnknownProvider(await askOpenAI(port, `${key}@x`), key);
    }
  });

  test("CONTROL — a real shortcut is unchanged: it resolves to its provider and routes PAST §6b", async () => {
    // `g` → google, `oai` → openai, resolved by the very lookup #1544 changed.
    // With a credential in place each is a KNOWN provider: §6b lets the request
    // through to that provider's handler. count_tokens is answered locally (an
    // estimate, no upstream fetch) — "it routed" is observable without a
    // provider socket.
    const savedGemini = process.env.GEMINI_API_KEY;
    const savedOpenai = process.env.OPENAI_API_KEY;
    process.env.GEMINI_API_KEY = "test-key-1544";
    process.env.OPENAI_API_KEY = "test-key-1544";
    try {
      const port = await spin();
      for (const spec of ["g@gemini-2.0-flash", "oai@gpt-4o"]) {
        const routed = await ask(port, spec, "/v1/messages/count_tokens");
        expect(routed.status).toBe(200);
        expect(typeof routed.raw?.input_tokens).toBe("number");
      }

      // The same two shortcuts WITHOUT the credential (other model names: a
      // handler built above stays cached per spec): still a known provider — the
      // pre-#1544 text, naming the provider each shortcut resolved to and its
      // env var. "unknown provider" here would mean the lookup stopped resolving.
      // Removed, never assigned: `process.env.X = undefined` writes the STRING
      // "undefined" (a truthy credential), and biome's noDelete autofix would
      // have written exactly that.
      Reflect.deleteProperty(process.env, "GEMINI_API_KEY");
      Reflect.deleteProperty(process.env, "OPENAI_API_KEY");
      const google = await ask(port, "g@gemini-2.5-flash");
      expect(google.status).toBe(400);
      expect(google.raw?.error?.message).toBe(
        'Explicit model "g@gemini-2.5-flash" could not be routed — its provider has no credential. ' +
          'No API key for provider "google". Set GEMINI_API_KEY (env, config, or 1Password import).'
      );
      const openai = await ask(port, "oai@gpt-4.1");
      expect(openai.status).toBe(400);
      expect(openai.raw?.error?.message).toBe(
        'Explicit model "oai@gpt-4.1" could not be routed — its provider has no credential. ' +
          'No API key for provider "openai". Set OPENAI_API_KEY (env, config, or 1Password import).'
      );
      expect(egress.filter((u) => !CATALOG_URL.test(u))).toEqual([]);
    } finally {
      for (const [name, saved] of [
        ["GEMINI_API_KEY", savedGemini],
        ["OPENAI_API_KEY", savedOpenai],
      ] as const) {
        if (saved === undefined) Reflect.deleteProperty(process.env, name);
        else process.env[name] = saved;
      }
    }
  });

  test("the origin: parseModelSpec answers a STRING provider for every Object.prototype member", () => {
    for (const key of Object.getOwnPropertyNames(Object.prototype)) {
      const parsed = parseModelSpec(`${key}@x`);
      expect(typeof parsed.provider, key).toBe("string");
      // No shortcut matches, so the name comes back lowercased, as typed.
      expect(parsed.provider, key).toBe(key.toLowerCase());
      expect(parsed.isExplicitProvider, key).toBe(true);
    }
  });

  test("structural — no production source bracket-reads API_KEY_MAP or PROVIDER_SHORTCUTS", () => {
    // The issue's own acceptance grep, made permanent: every read of the two
    // maps goes through ownEntry() (providers/own-entry.ts). Detector controls
    // first, so the pin cannot pass by matching nothing. `?.[k]` is a bracket
    // read too (#1610): it answers the same inherited `constructor` and
    // `__proto__` as `X[k]`, so both forms have a positive control.
    const re = /\b(?:API_KEY_MAP|PROVIDER_SHORTCUTS)\s*(?:\?\.)?\s*\[/;
    expect(re.test("const keyInfo = API_KEY_MAP[name];")).toBe(true);
    expect(re.test("PROVIDER_SHORTCUTS[providerPart] || providerPart")).toBe(true);
    expect(re.test("const keyInfo = API_KEY_MAP?.[name];")).toBe(true);
    expect(re.test("PROVIDER_SHORTCUTS?.[providerPart] || providerPart")).toBe(true);
    // Whitespace is a CLASS, not a form (#641 R3). `X [k]` and a line-broken
    // `X\n[k]` are legal reads that the `\s*` in the detector is there to catch;
    // these two controls catch the loss of BOTH `\s*` (deleting either single
    // site still absorbs the space, so each of them stays green on its own).
    expect(re.test("const keyInfo = API_KEY_MAP [name];")).toBe(true);
    expect(re.test("PROVIDER_SHORTCUTS\n  [providerPart] || providerPart")).toBe(true);
    // `X ?. [k]` is the only control that catches the loss of EITHER single
    // `\s*` site: one space sits before `?.` and one after it, so removing
    // either site misses this string while every control above stays green.
    expect(re.test("const keyInfo = API_KEY_MAP ?. [name];")).toBe(true);
    expect(re.test("ownEntry(API_KEY_MAP, name) !== undefined")).toBe(false);

    const files = readdirSync(import.meta.dir, { recursive: true })
      .filter(
        (f): f is string =>
          typeof f === "string" &&
          f.endsWith(".ts") &&
          !f.endsWith(".test.ts") &&
          !f.endsWith(".d.ts") &&
          !/^(?:test-support|test-fixtures)[/\\]/.test(f)
      )
      .map((f) => join(import.meta.dir, f));
    // The walk saw the files the defect lived in — never an empty list.
    expect(files.map((f) => f.replace(/\\/g, "/"))).toEqual(
      expect.arrayContaining([
        join(import.meta.dir, "proxy-server.ts").replace(/\\/g, "/"),
        join(import.meta.dir, "providers", "model-parser.ts").replace(/\\/g, "/"),
      ])
    );
    const offenders = files.filter((f) => re.test(readFileSync(f, "utf-8")));
    expect(offenders).toEqual([]);
  });
});

// ---- structural pins (S4-d dispatch: absorb without breaking our invariants) --

describe("S4-d lot A: structural invariant pins on proxy-server.ts source", () => {
  const source = readFileSync(new URL("./proxy-server.ts", import.meta.url), "utf-8");

  test("relay branch stays BEFORE interceptWebTools / getHandlerForRequest / logRequest in /v1/messages", () => {
    const routeStart = source.indexOf('app.post("/v1/messages"');
    const routeEnd = source.indexOf('app.post("/v1/chat/completions"');
    expect(routeStart).toBeGreaterThan(-1);
    expect(routeEnd).toBeGreaterThan(routeStart);
    const route = source.slice(routeStart, routeEnd);

    const relayAt = route.indexOf("forwardToUpstream(");
    const interceptAt = route.indexOf("interceptWebTools(");
    const handlerAt = route.indexOf("getHandlerForRequest(");
    const logAt = route.indexOf("logRequest(");

    // A one-sided hunk from upstream would invert this order without breaking
    // the build; mode-aware capture and the leak policy depend on it.
    expect(relayAt).toBeGreaterThan(-1);
    expect(interceptAt).toBeGreaterThan(relayAt);
    expect(handlerAt).toBeGreaterThan(interceptAt);
    expect(logAt).toBeGreaterThan(handlerAt);
  });

  test("resolveFailoverTargetForSession remains the single resolution seam (handler swap + cascade loop)", () => {
    const count = (source.match(/resolveFailoverTargetForSession\(/g) ?? []).length;
    expect(count).toBeGreaterThanOrEqual(2);
  });

  test("the 6b fail-loud guard sits BEFORE the step-7 OpenRouter fall-through", () => {
    const guardAt = source.indexOf("Explicit model \"${target}\" could not be routed");
    const step7At = source.indexOf(
      "7. OpenRouter Handler (default for any model with \"/\" or explicit OpenRouter spec)"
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
