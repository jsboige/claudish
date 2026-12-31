/**
 * #1839 route pins — a request carrying `x-claudish-no-failover: 1` is served
 * by its nominal or refused, never substituted.
 *
 * Measured on the hub 2026-12-21: of ten strict-judge calls on `gc@glm-5.4`,
 * nine were answered by a cascade step (the first by the one-shot overload
 * walk after a plain 1302, the rest by the wall's diversion once the plan
 * answered its five-hour wall) and the client discarded all nine (~354k output
 * tokens). The header is the client's per-request renunciation of every model
 * substitution: walk, wall- or config-armed diversion — nothing else (the
 * transport ladder, the nominal's own overload patience and the nominal's own
 * refusals are unchanged).
 *
 * Mutation proofs on main (one per guard — remove the guard, exactly its pins
 * go red; each executed against main's file, byte-exact save/restore with
 * SHA-256, on 2026-12-21 — baseline 13/13 green, every mutation killed):
 *  - m1: the opt-out check at the walk site removed ⇒ N1, N7, N8 red (the walk
 *    fires: s0 serves a 200 where pin (1) demands the nominal's 429).
 *  - m2: `!noFailover` dropped from the loop's resolution ⇒ N5 red (config-arm
 *    + header diverts to s0 instead of serving the nominal).
 *  - m3: the local wall refusal removed ⇒ N3, N6, N8, N12 red (the nominal is
 *    called through its wall / the fleet nominal stands in).
 *  - m4: the quota-path guard removed ⇒ N4 red (onNominalRefusal arms).
 *  - m5: the swap suppression dropped at the /v1/messages entry resolution
 *    ⇒ N3, N5, N6 red (a dwell pin is written for a refused request).
 *  - m6: the `if (noFailover) return true` probe short-circuit removed ⇒ N7
 *    red (the #1477 patience runs; the answer is a 529 after seconds).
 *  - m7a / m7b: the null-role notice suppression dropped at /v1/messages
 *    (resp. /v1/chat/completions) ⇒ N5 (resp. N8) red — an onset notice for a
 *    substitution that never happened.
 *  - m8: `|| noFailover` dropped from the loop's handler (the 2a swap) ⇒ N5
 *    red.
 *  - m9 / m10: the same suppression dropped at the /v1/chat/completions (resp.
 *    count_tokens) entry resolution ⇒ N8 (resp. N9) red — the pin is written.
 *  - m11: the reader accepts any non-empty value ⇒ N10 red.
 *
 * v15 port of #1842 (main `ecca54a5e`), plus the walk-hold guard main's #2085
 * (`8b77d2e16`) gave it afterwards. Same pins, same names. What this base
 * changes:
 *  - NO entry resolution: the two serving routes call the cascade loop
 *    directly, the loop resolves ONCE per attempt, and count_tokens resolves
 *    once with no cascade. Main's m5, m8, m9 and m10 have no object here (the
 *    loop's resolved-clause is the whole suppression, pinned by m2), and N9
 *    keeps this base's own truth: no count writes a dwell pin, header or not.
 *  - A TERMINAL upstream 429 reaches the loop as the composed handler's 400
 *    envelope (`isTerminalError` → `wrapAnthropicError(400, …, upstream_status)`,
 *    composed-handler.ts); main keeps the 429. N4a reads that envelope
 *    (`upstream_status: 429`, the upstream sentence) — quota-class through its
 *    wording, which is why the quota-path guard has the same work here.
 *  - The walk hold (#2075) exists here: an opted-out request never reads it
 *    (main's #2085 guard). Pinned where the hold lives — H11, in
 *    proxy-server-walk-hold-route.test.ts.
 * N15 is a pin this port adds: main's review called the `&& !noFailover` on
 * `servingFleetNominal` defensive ("equivalent", its m12 survived), but
 * `mnPhase === "fleet"` also arises when the #1490 override cannot be routed
 * on this host (machineNominalUnroutable) — the wall refusal has not returned
 * there, and only that clause keeps the fleet nominal from standing in.
 *
 * Bench this port ran (2026-12-30 16:06:46–16:08:55Z, worktree wt-1842-v15 at
 * base f712b2d5c, bun 1.3.14, pin files this file +
 * proxy-server-walk-hold-route.test.ts): CONTROL 36 pass / 0 fail, each
 * mutant an exact-once replacement (0 anchor errors), restore verified by
 * SHA-256 after every one (proxy-server.ts 0d5ef21f…, no-failover.ts
 * b511bcd3…), POST-CONTROL 36 pass / 0 fail. 15 run, 14 killed, m16 survives:
 *  - m1 (walk-site check) ⇒ N1, N7, N8, H11
 *  - m2 (`!noFailover` on the loop's resolution) ⇒ N5, N14
 *  - m3 (local wall refusal) ⇒ N3, N6, N8, N12
 *  - m4 (quota-path guard) ⇒ N4
 *  - m6 (probe short-circuit) ⇒ N7
 *  - m7a (null-role notice, /v1/messages) ⇒ N5
 *  - m7b (null-role notice, /v1/chat/completions) ⇒ N14
 *  - m11 (reader accepts any non-empty value) ⇒ N10
 *  - m12 (`!noFailover` on the walk-hold predicate) ⇒ H11
 *  - m13 (main's m12: `&& !noFailover` on servingFleetNominal) ⇒ N15
 *  - m15 (`armExempt` dropped) ⇒ N5, N14
 *  - m16 (`ownBucket = bucket`) ⇒ survives, as on main: equivalent unless a
 *    `role@machine` arm coexists with a #1490 override
 *  - h1 (main's m13: refusal status 402) ⇒ N3, N6, N8, N12, N13
 *  - h2 (main's m14: refusal wording names a quota word) ⇒ N3, N8, N12, N13
 *  - h3 (the wire name changed) ⇒ N3, N13, H11
 *
 * Same harness contract as proxy-server-content-skip-route.test.ts.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  getActiveFailovers,
  getSessionDwellPinForTests,
  isQuotaExhaustion,
  markStepFailed,
  resetFailoverForTests,
  setRoleNominalResolver,
} from "./fork/failover.js";
import { resetOverflowCapsForTests } from "./handlers/shared/context-overflow.js";
import { stripProxyOwnHeaders } from "./handlers/shared/native-credential-guard.js";
import {
  NO_FAILOVER_HEADER,
  NO_FAILOVER_REFUSAL_HEADER,
  NO_FAILOVER_REFUSAL_STATUS,
  noFailoverRefusalText,
} from "./handlers/shared/no-failover.js";
import { createProxyServer } from "./proxy-server.js";
import { sandboxedHomePath } from "./test-support/sandboxed-home-path.js";
import type { ProxyServer } from "./types.js";

// #1702 — NO fixed port is claimed: the proxy binds an ephemeral port (0)
// and its URL is taken from the running server. The upstream is a fetch stub,
// never a socket.
let PROXY_PORT = 0;
const UPSTREAM_PORT = 20_000 + (process.pid % 20_000);
const UPSTREAM_BASE = `http://127.0.0.1:${UPSTREAM_PORT}`;

const CONFIG_DIR = join(homedir(), ".claudish");
const REAL_CONFIG_PATH = sandboxedHomePath(join(CONFIG_DIR, "config.json"));
let configBackup: string | null = null;
let configExisted = false;

// Same hermeticism contract as proxy-server-content-skip-route.test.ts (v15
// port: the base's own list is the union), plus the #1490 knob N12 sets.
const SANDBOX_ENV_KEYS = [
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
  "CLAUDISH_PROXY_KEY",
  "CLAUDISH_PROXY_KEY_PREVIOUS",
  "CLAUDISH_CAPTURE_DIR",
  "CLAUDISH_RELAY_UPSTREAM",
  "CLAUDISH_CONNECT_RETRY_LINK",
  "CLAUDISH_CONNECT_RETRY_LINK_MAX",
  "CLAUDISH_CONNECT_RETRY_LINK_DELAYS_MS",
  "CLAUDISH_CONNECT_RETRY_MAX",
  "CLAUDISH_CONNECT_RETRY_DELAYS_MS",
  "CLAUDISH_FAILOVER_STEP_SKIP",
  "CLAUDISH_FAILOVER_STEP_BUSY_WAIT_MS",
  "CLAUDISH_FAILOVER_CONTENT_SKIP",
  "CLAUDISH_FAILOVER_SONNET",
  "CLAUDISH_FAILOVER_OPUS",
  "CLAUDISH_FAILOVER_HAIKU",
  "CLAUDISH_FAILOVER_FABLE",
  "CLAUDISH_FAILOVER_AUTO",
  "CLAUDISH_FAILOVER_ARM_AFTER",
  "CLAUDISH_FAILOVER_RECOVERY_GRACE_MS",
  "CLAUDISH_FAILOVER_SESSION_DWELL_MS",
  "CLAUDISH_FAILOVER_REQUEST_NOTE",
  "CLAUDISH_FAILOVER_NOTICE_STRIP",
  "CLAUDISH_FAILOVER_SERVED_REOPENS",
  // #2075 — the walk hold: an opted-out request never reads it (H11).
  "CLAUDISH_FAILOVER_WALK_HOLD_MS",
  "CLAUDISH_FAILOVER_WALK_HOLD_FRESH_MS",
  "CLAUDISH_FAILOVER_WALK_HOLD_LAST",
  "CLAUDISH_FAILOVER_1302_WALK",
  "CLAUDISH_FAILOVER_1302_PATIENCE",
  "CLAUDISH_FAILOVER_1302_PATIENCE_MS",
  "CLAUDISH_FAILOVER_OVERLOAD_WALK",
  "CLAUDISH_FAILOVER_WALK_BUDGET_MS",
  "CLAUDISH_NOMINAL_QUEUE_WAIT_MS",
  "CLAUDISH_FAILOVER_NOMINAL_OVERFLOW_MS",
  "CLAUDISH_MACHINE_NOMINAL",
  "CLAUDISH_CONTEXT_ADMISSION",
  // #83 — the capability query rides a non-streamed answer of a named session;
  // sandboxed so a sibling file that leaks the gate in-process cannot append a
  // block to this file's collected answers.
  "CLAUDISH_CAPABILITY_VOCAB",
  "CLAUDISH_CAPABILITY_QUERY_MAX_ASKS",
];
const savedEnv: Record<string, string | undefined> = {};

let activeProxy: ProxyServer | null = null;
const realFetch = globalThis.fetch;
let calls: Record<string, number> = {};
/** Every upstream request's header names (lowercased) — pin (4): the opt-out
 *  never leaves the proxy. */
let upstreamHeaderNames: string[][] = [];
/** Countable markers — `[Failover]` (console.log AND stderr), `[Overload]`,
 *  `[ConcurrencyRefusal]`, `[ProxyAuth]`. */
let markerLog: string[] = [];
const realStderrWrite = process.stderr.write.bind(process.stderr);
const realConsoleLog = console.log.bind(console);

const MARKERS = [
  "[Failover]",
  "[Nominal]",
  "[Overload]",
  "[ConcurrencyRefusal]",
  "[ProxyAuth]",
  "[PolicyRefusal]",
];
function captureMarkers(text: string): void {
  for (const line of text.split("\n")) {
    if (MARKERS.some((m) => line.includes(m))) markerLog.push(line);
  }
}

/** The z.ai plan request-concurrency refusal (#679 fixture, verbatim family):
 *  HTTP 429 with `error.code 1302`. The plain wording matches none of
 *  isTransientOverload's words — it is the walk's #781 class. */
function zai1302(message = "Rate limit reached for requests"): Response {
  return new Response(JSON.stringify({ error: { code: "1302", message } }), {
    status: 429,
    headers: { "content-type": "application/json" },
  });
}

/** Z.AI's five-hour usage wall, verbatim family (the second measured half of
 *  the 21/12 incident): a 429 whose wording IS quota-class. */
function usageWall429(): Response {
  return new Response(
    JSON.stringify({
      error: {
        message: "Usage limit reached for 5 hour. Your limit will reset at 2026-12-21 09:30:05",
      },
    }),
    { status: 429, headers: { "content-type": "application/json" } }
  );
}

/** Mistral-style quota 402 — arms the role through onNominalRefusal. */
function quotaWall402(): Response {
  return new Response(
    JSON.stringify({ detail: "Check your subscription on https://example.invalid/subscription" }),
    { status: 402, headers: { "content-type": "application/json" } }
  );
}

/** Minimal healthy openai-wire SSE answer carrying `text`. */
function okSse(text: string, model: string): Response {
  const chunk = (delta: any, finish: string | null) =>
    `data: ${JSON.stringify({
      id: "chatcmpl-test",
      object: "chat.completion.chunk",
      created: 1,
      model,
      choices: [{ index: 0, delta, finish_reason: finish }],
    })}\n\n`;
  const body = [
    chunk({ role: "assistant", content: text }, null),
    chunk({}, "stop"),
    `data: {"id":"chatcmpl-test","object":"chat.completion.chunk","created":1,"model":${JSON.stringify(model)}, "choices":[{"index":0,"delta":{},"finish_reason":"stop","usage":{"prompt_tokens":10,"completion_tokens":2,"total_tokens":12}}]}\n\n`,
    "data: [DONE]\n\n",
  ].join("");
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

/** AUTO arm from the first qualifying refusal — attempt 0 IS the nominal. */
function cascadeEnv(steps: string): Record<string, string> {
  return {
    CLAUDISH_FAILOVER_SONNET: steps,
    CLAUDISH_FAILOVER_AUTO: "1",
    CLAUDISH_FAILOVER_ARM_AFTER: "1",
  };
}
const TWO_STEP = "s0-ep@fake-s0>s1-ep@fake-s1";
const SONNET_NOMINAL = "nom-ep@fake-nom";

/** Per-test upstream behaviors, keyed by endpoint tag. Default: healthy. */
let upstreamAnswer: Record<string, () => Response | Promise<Response>> = {};

function resetCascade(env?: Record<string, string>): void {
  resetFailoverForTests(env ?? cascadeEnv(TWO_STEP));
  const nominals: Record<string, string | undefined> = { sonnet: SONNET_NOMINAL };
  setRoleNominalResolver((r) => nominals[r]);
}

async function postMessage(
  opts: {
    model?: string;
    session?: string;
    content?: string;
    stream?: boolean;
    /** true → `x-claudish-no-failover: 1`; a string → that exact value. */
    noFailover?: boolean | string;
    machine?: string;
  } = {}
): Promise<Response> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "anthropic-version": "2023-06-01",
    connection: "close",
  };
  if (opts.noFailover === true) headers[NO_FAILOVER_HEADER] = "1";
  else if (typeof opts.noFailover === "string") headers[NO_FAILOVER_HEADER] = opts.noFailover;
  if (opts.machine) headers["X-Claudish-Machine"] = opts.machine;
  return realFetch(`http://127.0.0.1:${PROXY_PORT}/v1/messages`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      model: opts.model ?? "claude-sonnet-5",
      max_tokens: 64,
      stream: opts.stream ?? false,
      ...(opts.session ? { metadata: { user_id: opts.session } } : {}),
      messages: [{ role: "user", content: opts.content ?? "say hi" }],
    }),
  });
}

async function postChat(
  opts: { noFailover?: boolean; machine?: string; session?: string } = {}
): Promise<Response> {
  const headers: Record<string, string> = {
    connection: "close",
    "Content-Type": "application/json",
  };
  if (opts.noFailover) headers[NO_FAILOVER_HEADER] = "1";
  if (opts.machine) headers["X-Claudish-Machine"] = opts.machine;
  return realFetch(`http://127.0.0.1:${PROXY_PORT}/v1/chat/completions`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      model: "claude-sonnet-5",
      max_tokens: 64,
      stream: false,
      ...(opts.session ? { user: opts.session } : {}), // → metadata.user_id (#91 session key)
      messages: [{ role: "user", content: "say hi" }],
    }),
  });
}

async function postCountTokens(
  opts: { noFailover?: boolean; session?: string } = {}
): Promise<Response> {
  const headers: Record<string, string> = {
    connection: "close",
    "Content-Type": "application/json",
    "anthropic-version": "2023-06-01",
  };
  if (opts.noFailover) headers[NO_FAILOVER_HEADER] = "1";
  return realFetch(`http://127.0.0.1:${PROXY_PORT}/v1/messages/count_tokens`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      model: "claude-sonnet-5",
      ...(opts.session ? { metadata: { user_id: opts.session } } : {}),
      messages: [{ role: "user", content: "say hi" }],
    }),
  });
}

/** Read the assistant text out of a non-streaming (collected) response. */
async function responseText(r: Response): Promise<string> {
  const body: any = await r.json();
  return (body?.content ?? [])
    .filter((b: any) => b?.type === "text")
    .map((b: any) => b.text)
    .join("");
}

beforeEach(() => {
  calls = {};
  markerLog = [];
  upstreamHeaderNames = [];
  upstreamAnswer = {};
  resetOverflowCapsForTests();
  configExisted = existsSync(REAL_CONFIG_PATH);
  configBackup = configExisted ? readFileSync(REAL_CONFIG_PATH, "utf-8") : null;
  mkdirSync(CONFIG_DIR, { recursive: true });
  const ep = (name: string) => ({
    kind: "simple",
    url: `${UPSTREAM_BASE}/${name}/v1`,
    format: "openai",
    apiKey: "test-key",
  });
  writeFileSync(
    REAL_CONFIG_PATH,
    JSON.stringify({
      customEndpoints: {
        "nom-ep": ep("nm"),
        "s0-ep": ep("s0"),
        "s1-ep": ep("s1"),
        "own-ep": ep("ow"), // the #1490 machine override (N12)
      },
    }),
    "utf-8"
  );
  for (const k of SANDBOX_ENV_KEYS) {
    savedEnv[k] = process.env[k];
    delete process.env[k];
  }
  globalThis.fetch = (async (input: any, init: any) => {
    const url = typeof input === "string" ? input : String(input?.url ?? "");
    if (!url.startsWith(UPSTREAM_BASE)) return realFetch(input, init);
    if (url.endsWith("/tokenize")) {
      calls.tokenize = (calls.tokenize ?? 0) + 1;
      return new Response("not found", { status: 404 });
    }
    if (url.endsWith("/v1/models")) {
      calls.models = (calls.models ?? 0) + 1;
      return new Response(JSON.stringify({ data: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    const tag = url
      .slice(UPSTREAM_BASE.length + 1)
      .split("/")[0]
      .slice(0, 4); // nm / s0 / s1 / ow
    calls[tag] = (calls[tag] ?? 0) + 1;
    // Pin (4): record what headers the upstream actually saw.
    const hdrs =
      init?.headers !== undefined
        ? new Headers(init.headers as any)
        : input && typeof input === "object" && "headers" in input
          ? new Headers((input as any).headers)
          : new Headers();
    // `forEach`, not the iterable: this base's tsconfig carries `DOM` without
    // `DOM.Iterable`, so `Headers.keys()` is not on the type (main has it).
    const names: string[] = [];
    hdrs.forEach((_value, name) => names.push(name.toLowerCase()));
    upstreamHeaderNames.push(names);
    const answer = upstreamAnswer[tag];
    if (answer) return answer();
    return okSse(`ok-from-${tag}`, `fake-${tag}`);
  }) as typeof fetch;
  (process.stderr as any).write = ((chunk: any, ...rest: any[]) => {
    captureMarkers(typeof chunk === "string" ? chunk : String(chunk));
    return realStderrWrite(chunk, ...rest);
  }) as any;
  console.log = ((...args: any[]) => {
    captureMarkers(args.map((a) => (typeof a === "string" ? a : String(a))).join(" "));
    realConsoleLog(...args);
  }) as any;
});

afterEach(async () => {
  (process.stderr as any).write = realStderrWrite;
  console.log = realConsoleLog;
  globalThis.fetch = realFetch;
  if (activeProxy) {
    await activeProxy.shutdown();
    activeProxy = null;
  }
  if (configBackup !== null) {
    writeFileSync(REAL_CONFIG_PATH, configBackup, "utf-8");
  } else if (!configExisted && existsSync(REAL_CONFIG_PATH)) {
    try {
      rmSync(REAL_CONFIG_PATH);
    } catch {}
  }
  configBackup = null;
  configExisted = false;
  for (const k of SANDBOX_ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  resetFailoverForTests();
});

async function spin(): Promise<void> {
  const proxy = await createProxyServer(
    0,
    undefined,
    undefined,
    false,
    undefined,
    { sonnet: SONNET_NOMINAL },
    { callerAuth: "network", quiet: true }
  );
  activeProxy = proxy;
  PROXY_PORT = proxy.port;
}

/** The walk's own decision line — pin (1) demands it ABSENT for an opted-out
 *  request. */
const walkOneShotLines = () =>
  markerLog.filter((l) => l.includes("WALK") && l.includes("one-shot"));
const walkSkipLines = () =>
  markerLog.filter((l) => l.includes("[Failover] WALK") && l.includes("no-failover request"));
/** Failure-state markers an opted-out request must never produce. */
const STATE_MARKERS = [
  "ARMED",
  "ARM-GRACE",
  "ARM-REFUSED",
  "STEP-ADVANCE",
  "WALK-MARK",
  "DISARMED",
  "RECOVERED",
];
const stateLines = () => markerLog.filter((l) => STATE_MARKERS.some((m) => l.includes(m)));
/** No upstream request ever saw the opt-out header. */
const noUpstreamSawTheHeader = () =>
  upstreamHeaderNames.every((names) => !names.includes(NO_FAILOVER_HEADER));

// ---- the pins -------------------------------------------------------------------

describe("#1839 — x-claudish-no-failover: 1 is served by its nominal or refused, never substituted", () => {
  // Pin (1) — the measured incident: nominal 1302 → walk would fire; with the
  // header the nominal's own 429 is the answer.
  test("N1: header + nominal 1302 → the 429 is returned, no step called, no WALK one-shot, no failure state", async () => {
    await spin();
    resetCascade({ CLAUDISH_FAILOVER_SONNET: TWO_STEP }); // no auto-arm: attempt 0 IS the nominal
    upstreamAnswer.nm = () => zai1302();

    const r = await postMessage({ session: "nf-n1", noFailover: true });
    expect(r.status).toBe(429);
    const body = await r.text();
    expect(body).toContain("Rate limit reached for requests"); // the nominal's own body, untouched
    expect(r.headers.get("x-claudish-step-skip") ?? "").toContain("code=1302"); // the #679 annotation rides
    expect(calls.nm).toBe(1);
    expect(calls.s0 ?? 0).toBe(0);
    expect(calls.s1 ?? 0).toBe(0);

    // The walk never fired: no decision line, and the skip line names the opt-out.
    expect(walkOneShotLines()).toEqual([]);
    expect(markerLog.some((l) => l.includes("[Failover] WALK sonnet one-shot"))).toBe(false);
    const skip = walkSkipLines();
    expect(skip).toHaveLength(1);
    expect(skip[0]).toContain("[Failover] WALK sonnet skipped — no-failover request");
    expect(skip[0]).toContain("HTTP 429 on nominal claude-sonnet-5");
    expect(skip[0]).toContain("(#1839)");

    // No failure state written: nothing armed, no pin, no mark.
    expect(getActiveFailovers()).toHaveLength(0);
    expect(getSessionDwellPinForTests("sonnet", "nf-n1")).toBeFalsy();
    expect(stateLines()).toEqual([]);
    expect(noUpstreamSawTheHeader()).toBe(true);
  }, 30_000);

  // Pin (3), walk half — header absent: unchanged (the K1302f shape).
  test("N2 (control, pin 3): header absent + nominal 1302 → the walk fires once, s0 serves, as today", async () => {
    await spin();
    resetCascade({ CLAUDISH_FAILOVER_SONNET: TWO_STEP });
    upstreamAnswer.nm = () => zai1302();

    const r = await postMessage({ session: "nf-n2" });
    expect(r.status).toBe(200);
    const text = await responseText(r);
    expect(text).toContain("ok-from-s0");
    expect(calls.nm).toBe(1);
    expect(calls.s0).toBe(1);
    expect(calls.s1 ?? 0).toBe(0);
    const walk = markerLog.find((l) => l.includes("[Failover] WALK sonnet one-shot"));
    expect(walk).toBeDefined();
    expect(walk).toContain("HTTP 429");
    expect(walkSkipLines()).toEqual([]);
    // The #1515 walk notice rides the content on this route (in-content
    // policy): the substitution IS announced when the header is absent.
    expect(text).toContain("for this request only");
    expect(text).toContain("s0-ep@fake-s0");
  }, 30_000);

  // Pin (2) — the walled bucket: refused locally, zero upstream call.
  test("N3: header + bucket wall → refused locally (labeled 429), nominal and steps uncalled, no state", async () => {
    await spin();
    resetCascade(cascadeEnv(TWO_STEP));
    upstreamAnswer.nm = () => quotaWall402();

    // Warm: the nominal's 402 arms the wall, s0 serves (the armed steady state).
    const r1 = await postMessage({ session: "nf-n3-warm" });
    expect(r1.status).toBe(200);
    expect(await responseText(r1)).toContain("ok-from-s0");
    const nmBefore = calls.nm;
    const s0Before = calls.s0;
    const stateBefore = JSON.stringify(getActiveFailovers());
    expect(stateBefore).not.toBe("[]"); // the wall IS armed for this test to mean anything
    markerLog = [];

    const r2 = await postMessage({ session: "nf-n3", noFailover: true });
    expect(r2.status).toBe(NO_FAILOVER_REFUSAL_STATUS);
    expect(r2.status).toBe(429);
    expect(r2.headers.get(NO_FAILOVER_REFUSAL_HEADER)).toBe("wall");
    const body = await r2.text();
    expect(body).toContain("[No-failover refusal]");
    expect(body).toContain("x-claudish-no-failover: 1");
    expect(body).toContain("claude-sonnet-5");
    expect(body).toContain("#1839");
    // The wording is load-bearing: the classifier never reads it as a quota wall
    // (and the status is 429, never 402 — which arms by status alone).
    expect(isQuotaExhaustion(429, body)).toBe(false);
    expect(r2.status).not.toBe(402);

    // Zero upstream call — neither the nominal nor any step was paid.
    expect(calls.nm).toBe(nmBefore);
    expect(calls.s0).toBe(s0Before);
    expect(calls.s1 ?? 0).toBe(0);
    // Nothing walked, nothing armed/marked, no pin, the wall state untouched.
    expect(walkOneShotLines()).toEqual([]);
    expect(stateLines()).toEqual([]);
    expect(JSON.stringify(getActiveFailovers())).toBe(stateBefore);
    expect(getSessionDwellPinForTests("sonnet", "nf-n3")).toBeFalsy();
    const line = markerLog.find((l) => l.includes("[Failover] NO-FAILOVER sonnet"));
    expect(line).toBeDefined();
    expect(line).toContain("walled; refused locally (HTTP 429), no upstream call (#1839)");
    expect(noUpstreamSawTheHeader()).toBe(true);
    // The served-model header is omitted on a refusal, never guessed.
    expect(r2.headers.get("x-claudish-served-model")).toBeNull();
    expect(r2.headers.get("x-claudish-failover-notice")).toBeNull();
  }, 30_000);

  // The quota-class refusal of the nominal itself: returned as written, no arm.
  test("N4: header + quota-class refusal on the nominal (5-hour usage wall; 402) → returned as-is, nothing armed", async () => {
    await spin();
    resetCascade(cascadeEnv(TWO_STEP));
    upstreamAnswer.nm = () => usageWall429();

    const r = await postMessage({ session: "nf-n4a", noFailover: true });
    // This base, not main: a TERMINAL upstream 429 (the wording names a usage
    // wall) is the composed handler's 400 envelope when it reaches the route —
    // `isTerminalError` → `wrapAnthropicError(400, …, upstream_status)`
    // (composed-handler.ts), so Claude Code surfaces the reason inline instead
    // of retrying. Main keeps the 429. The loop still reads the envelope as
    // quota-class, through its wording (`isQuotaExhaustion`'s 400 branch: "usage
    // limit") — which is exactly why the guard has work here: removed,
    // onNominalRefusal arms and s0 answers a 200 in the nominal's place.
    expect(r.status).toBe(400);
    const envelope: any = await r.json();
    expect(envelope?.error?.upstream_status).toBe(429);
    expect(JSON.stringify(envelope)).toContain("Usage limit reached for 5 hour");
    expect(calls.nm).toBe(1);
    expect(calls.s0 ?? 0).toBe(0);
    expect(getActiveFailovers()).toHaveLength(0);
    expect(stateLines()).toEqual([]);
    expect(getSessionDwellPinForTests("sonnet", "nf-n4a")).toBeFalsy();
    expect(
      markerLog.some(
        (l) =>
          l.includes("[Failover] NO-FAILOVER sonnet") &&
          l.includes("returned as-is, no arm, no mark (#1839)")
      )
    ).toBe(true);
    expect(markerLog.some((l) => l.includes("ARM-GRACE") || l.includes("ARMED"))).toBe(false);
    expect(walkOneShotLines()).toEqual([]);

    // The 402 variant: same contract (never arming, never re-mapped to a step).
    upstreamAnswer.nm = () => quotaWall402();
    const r2 = await postMessage({ session: "nf-n4b", noFailover: true });
    expect(r2.status).toBe(402);
    expect(calls.nm).toBe(2);
    expect(calls.s0 ?? 0).toBe(0);
    expect(getActiveFailovers()).toHaveLength(0);
    expect(stateLines()).toEqual([]);
  }, 30_000);

  // Config-armed diversion: the nominal answers (it is not measured down), no
  // notice is built, and the control (header absent) still diverts to s0.
  test("N5: header + config arm → the NOMINAL serves, no banner/notice, no pin; control without header diverts", async () => {
    await spin();
    resetCascade({ CLAUDISH_FAILOVER_SONNET: TWO_STEP, CLAUDISH_FAILOVER_ACTIVE: "sonnet" });

    const r1 = await postMessage({ session: "nf-n5-optedout", noFailover: true });
    expect(r1.status).toBe(200);
    expect(await responseText(r1)).toBe("ok-from-nm");
    expect(calls.nm).toBe(1);
    expect(calls.s0 ?? 0).toBe(0);
    // No onset banner for a substitution that never happened.
    expect(r1.headers.get("x-claudish-failover-notice")).toBeNull();
    expect(getSessionDwellPinForTests("sonnet", "nf-n5-optedout")).toBeFalsy();
    expect(stateLines()).toEqual([]);
    expect(noUpstreamSawTheHeader()).toBe(true);

    // Control: the arm IS active — a request without the header is diverted.
    const r2 = await postMessage({ session: "nf-n5-control" });
    expect(r2.status).toBe(200);
    expect(await responseText(r2)).toContain("ok-from-s0");
    expect(calls.nm).toBe(1);
    expect(calls.s0).toBe(1);
  }, 30_000);

  // A session already pinned on a step: the opted-out request is refused and
  // the pin is neither moved nor deleted; the session's next ordinary request
  // still rides its step.
  test("N6: header + wall on a pinned session → refused, the pin is untouched, the next request still rides the step", async () => {
    await spin();
    resetCascade(cascadeEnv(TWO_STEP));
    upstreamAnswer.nm = () => quotaWall402();

    const r1 = await postMessage({ session: "nf-n6" });
    expect(await responseText(r1)).toContain("ok-from-s0");
    const pinBefore = getSessionDwellPinForTests("sonnet", "nf-n6");
    expect(pinBefore?.stepIndex).toBe(0);
    const s0Before = calls.s0;

    const r2 = await postMessage({ session: "nf-n6", noFailover: true });
    expect(r2.status).toBe(429);
    expect(await r2.text()).toContain("[No-failover refusal]");
    expect(calls.s0).toBe(s0Before);
    const pinAfter = getSessionDwellPinForTests("sonnet", "nf-n6");
    expect(pinAfter?.stepIndex).toBe(pinBefore?.stepIndex);
    expect(pinAfter?.pinnedAt).toBe(pinBefore?.pinnedAt);
    expect(pinAfter?.until).toBe(pinBefore?.until);

    const r3 = await postMessage({ session: "nf-n6" });
    expect(await responseText(r3)).toContain("ok-from-s0");
    expect(calls.s0).toBe(s0Before + 1);
    expect(calls.s1 ?? 0).toBe(0);
  }, 30_000);

  // #1477 patience: with only the LAST rung servable the nominal would wait
  // ~305 s before an annotated 529. The opted-out request answers at once.
  test("N7: header + 1302 with only the last rung servable → the 429 at once, the #1477 patience never runs", async () => {
    await spin();
    resetCascade({ CLAUDISH_FAILOVER_SONNET: TWO_STEP });
    markStepFailed("sonnet", 0, "nf-n7: step 0 benched");
    upstreamAnswer.nm = () => zai1302();
    const t0 = Date.now();

    const r = await postMessage({ session: "nf-n7", noFailover: true });
    const elapsed = Date.now() - t0;
    expect(r.status).toBe(429);
    expect(await r.text()).toContain("Rate limit reached for requests");
    expect(calls.nm).toBe(1);
    expect(calls.s0 ?? 0).toBe(0);
    expect(calls.s1 ?? 0).toBe(0);
    expect(elapsed).toBeLessThan(4000); // the first patience rung alone is 5 s
    expect(markerLog.some((l) => l.includes("patient retry"))).toBe(false);
    expect(walkOneShotLines()).toEqual([]);
    expect(walkSkipLines()).toHaveLength(1);
    expect(stateLines()).toEqual([]);
  }, 30_000);

  // The measured ingress: /v1/chat/completions, strict judge client.
  test("N8: OpenAI ingress — 1302 and wall both answer the refusal, never a substitute, no notice header", async () => {
    await spin();
    resetCascade({ CLAUDISH_FAILOVER_SONNET: TWO_STEP });
    upstreamAnswer.nm = () => zai1302();

    // a) 1302: the nominal's own 429 in OpenAI error shape.
    const r1 = await postChat({ noFailover: true });
    expect(r1.status).toBe(429);
    const j1: any = await r1.json();
    expect(j1?.error?.message ?? "").toContain("Rate limit reached for requests");
    expect(calls.nm).toBe(1);
    expect(calls.s0 ?? 0).toBe(0);
    expect(walkOneShotLines()).toEqual([]);
    expect(r1.headers.get("x-claudish-failover-notice")).toBeNull();

    // b) Wall: armed by an ordinary request, then refused locally for the opt-out.
    resetCascade(cascadeEnv(TWO_STEP));
    upstreamAnswer.nm = () => quotaWall402();
    const warm = await postChat();
    expect(warm.status).toBe(200);
    expect(await warm.text()).toContain("ok-from-s0");
    const s0Before = calls.s0;
    const nmBefore = calls.nm;

    const r2 = await postChat({ noFailover: true });
    expect(r2.status).toBe(429);
    const j2: any = await r2.json();
    expect(j2?.error?.message ?? "").toContain("[No-failover refusal]");
    expect(j2?.error?.message ?? "").toContain("#1839");
    expect(j2?.error?.type).toBe("rate_limit_error");
    expect(isQuotaExhaustion(429, JSON.stringify(j2))).toBe(false);
    expect(calls.s0).toBe(s0Before);
    expect(calls.nm).toBe(nmBefore);
    expect(r2.headers.get("x-claudish-failover-notice")).toBeNull();

    // Control: without the header the same wall still diverts to s0, notice header set.
    const ctrl = await postChat();
    expect(ctrl.status).toBe(200);
    expect(calls.s0).toBe(s0Before + 1);
    expect(ctrl.headers.get("x-claudish-failover-notice")).not.toBeNull();

    // c) v15 port: this base has no chat entry resolution — the loop's
    // resolved-clause is the only reader of the failover state, and it is
    // never consulted for an opted-out request. For a NAMED session under the
    // wall the request is refused and no #91 dwell pin is written; the control
    // without the header resolves to the armed step and pins there.
    const pinRefused = await postChat({ noFailover: true, session: "nf-n8-pin" });
    expect(pinRefused.status).toBe(429);
    expect(await pinRefused.text()).toContain("[No-failover refusal]");
    expect(getSessionDwellPinForTests("sonnet", "nf-n8-pin")).toBeFalsy();
    // Control: the same named session without the header resolves to the armed
    // step and pins there.
    const pinCtrl = await postChat({ session: "nf-n8-ctrl" });
    expect(pinCtrl.status).toBe(200);
    expect(getSessionDwellPinForTests("sonnet", "nf-n8-ctrl")?.stepIndex).toBe(0);
  }, 30_000);

  // count_tokens has NO cascade on this base (v15 port): the route resolves
  // the request's own nominal once and runs no loop. Main's pin here — the
  // entry resolution's swap writing the #91 dwell pin — has no object; what
  // this base must keep true is that a count, opted out or not, writes no
  // dwell pin and pays no step, wall or no wall. A port that gives this route
  // a cascade must bring main's suppression with it: the control goes red the
  // day the pin appears.
  test("N9: count_tokens + header + wall → no dwell pin, no step paid (this base: no cascade on the route); the control is identical", async () => {
    await spin();
    resetCascade(cascadeEnv(TWO_STEP));
    upstreamAnswer.nm = () => quotaWall402();
    const r1 = await postMessage({ session: "nf-n9-warm" });
    expect(r1.status).toBe(200);
    expect(calls.s0).toBe(1);
    expect(getActiveFailovers()).toHaveLength(1); // the wall IS armed for this test to mean anything

    const r = await postCountTokens({ noFailover: true, session: "nf-n9-optedout" });
    expect(r.status).toBe(200);
    const body: any = await r.json();
    expect(typeof body?.input_tokens).toBe("number");
    expect(getSessionDwellPinForTests("sonnet", "nf-n9-optedout")).toBeFalsy();
    expect(calls.s0).toBe(1);
    expect(calls.nm).toBe(1); // a composed nominal estimates locally

    // Control: the same count without the header — same answer, same state.
    const ctrl = await postCountTokens({ session: "nf-n9-control" });
    expect(ctrl.status).toBe(200);
    expect(getSessionDwellPinForTests("sonnet", "nf-n9-control")).toBeFalsy();
    expect(calls.s0).toBe(1);
    expect(calls.nm).toBe(1);
  }, 30_000);

  // The header is read by exact value — a foreign value is inert.
  test("N10: a foreign value (0, yes, empty) is inert — the walk and the diversion run as today", async () => {
    await spin();
    for (const value of ["0", "yes", ""]) {
      resetCascade({ CLAUDISH_FAILOVER_SONNET: TWO_STEP });
      upstreamAnswer.nm = () => zai1302();
      const r = await postMessage({ session: `nf-n10-${value || "empty"}`, noFailover: value });
      expect(r.status).toBe(200);
      expect(await responseText(r)).toContain("ok-from-s0");
    }
  }, 30_000);

  // Pin (4) — the opt-out never reaches a provider: the unit half here, the
  // native route half in native-passthrough-strip.test.ts, the composed lanes
  // asserted across every test above (noUpstreamSawTheHeader). On this base
  // the sweep lives in handlers/shared/native-credential-guard.ts.
  test("N11 (pin 4): stripProxyOwnHeaders removes x-claudish-no-failover and keeps the client's headers", () => {
    const headers: Record<string, string> = {
      authorization: "Bearer sk-ant-oat01-fake",
      "anthropic-version": "2023-06-01",
      "x-proxy-key": "cluster-key",
      "x-claudish-machine": "myia-po-2026",
      "x-claudish-no-failover": "1",
    };
    stripProxyOwnHeaders(headers);
    expect(headers["x-claudish-no-failover"]).toBeUndefined();
    expect(headers["x-claudish-machine"]).toBeUndefined();
    expect(headers["x-proxy-key"]).toBeUndefined();
    expect(headers.authorization).toBe("Bearer sk-ant-oat01-fake");
    expect(headers["anthropic-version"]).toBe("2023-06-01");
  });

  // #1490 — the machine override is that request's nominal: walled, the opt-out
  // is refused on the spot — the fleet nominal is a substitution too.
  test("N12: #1490 override walled + header → refused locally; neither the fleet nominal nor a step is called", async () => {
    await spin();
    resetCascade({
      ...cascadeEnv(TWO_STEP),
      CLAUDISH_MACHINE_NOMINAL: "sonnet@m-own=own-ep@fake-own",
    });
    upstreamAnswer.ow = () => quotaWall402();

    // Warm from the override machine: the override's 402 walls its bucket, the
    // fleet nominal stands in (announced — #1490's own behaviour).
    const r1 = await postMessage({ session: "nf-n12-warm", machine: "m-own" });
    expect(r1.status).toBe(200);
    expect(await responseText(r1)).toContain("ok-from-nm");
    expect(calls.ow).toBe(1);
    expect(calls.nm).toBe(1);

    const r2 = await postMessage({ session: "nf-n12", machine: "m-own", noFailover: true });
    expect(r2.status).toBe(429);
    expect(r2.headers.get(NO_FAILOVER_REFUSAL_HEADER)).toBe("wall");
    const body = await r2.text();
    expect(body).toContain("[No-failover refusal]");
    expect(isQuotaExhaustion(429, body)).toBe(false);
    expect(calls.ow).toBe(1); // the walled override was not re-probed
    expect(calls.nm).toBe(1); // the fleet nominal did NOT stand in
    expect(calls.s0 ?? 0).toBe(0);
    expect(getSessionDwellPinForTests("sonnet", "nf-n12")).toBeFalsy();
    expect(noUpstreamSawTheHeader()).toBe(true);
  }, 30_000);

  // The helper's own pins — exact value, status never 402, wording never quota-class.
  test("N13: helper pins — exact marker, status never 402, refusal wording never matches isQuotaExhaustion", () => {
    expect(NO_FAILOVER_HEADER).toBe("x-claudish-no-failover");
    expect(NO_FAILOVER_REFUSAL_STATUS).toBe(429);
    expect(NO_FAILOVER_REFUSAL_STATUS).not.toBe(402);
    for (const model of [
      "claude-sonnet-5",
      "gc@glm-5.4",
      "claude-opus-4-5",
      "gemini-3-pro",
      "qwen-token-plan@deepseek-v4.1-flash-1214",
    ]) {
      const text = noFailoverRefusalText(model);
      const envelope = JSON.stringify({
        type: "error",
        error: { type: "rate_limit_error", message: text },
      });
      expect(isQuotaExhaustion(429, text)).toBe(false);
      expect(isQuotaExhaustion(429, envelope)).toBe(false);
      expect(isQuotaExhaustion(429, text.toLowerCase())).toBe(false);
      expect(text).toContain("[No-failover refusal]");
      expect(text).toContain(model);
    }
  });

  // N14 (ai-01 first-reader review, proposed): the /v1/chat/completions half
  // of the null-role notice suppression — m7b SURVIVES main's file without it
  // (N8 never arms a config and never checks the header of a named opted-out
  // session). Header + config arm on the chat route: the nominal serves, and
  // the answer carries NO notice header, named session included.
  test("N14 (review): /v1/chat/completions + header + config arm -> nominal serves, NO notice header (named session)", async () => {
    await spin();
    resetCascade({ CLAUDISH_FAILOVER_SONNET: TWO_STEP, CLAUDISH_FAILOVER_ACTIVE: "sonnet" });

    const r1 = await postChat({ noFailover: true, session: "nf-n14-optedout" });
    expect(r1.status).toBe(200);
    expect(await r1.text()).toContain("ok-from-nm");
    expect(calls.nm).toBe(1);
    expect(calls.s0 ?? 0).toBe(0);
    expect(r1.headers.get("x-claudish-failover-notice")).toBeNull();

    // Control: without the header the same session is diverted to s0 and the
    // header channel announces the substitution.
    const r2 = await postChat({ session: "nf-n14-optedout" });
    expect(r2.status).toBe(200);
    expect(await r2.text()).toContain("ok-from-s0");
    expect(r2.headers.get("x-claudish-failover-notice")).not.toBeNull();
  }, 30_000);

  // The other #1490 boundary under the opt-out (a pin this port adds — main's
  // bench had no mutant for the `&& !noFailover` on `servingFleetNominal`):
  // the machine's override exists but THIS host cannot route it (no such
  // endpoint). Without the header the base lets the fleet nominal answer in
  // its place, announced (machine-nominal N10) — a substitution, so an
  // opted-out request never takes it. Nothing else is called: the answer is
  // the routing failure of the request's OWN nominal, as the route answers any
  // unroutable model (measured on this base: HTTP 400, `invalid_request_error`).
  test("N15: #1490 override this host cannot route + header → no fleet substitute; the routing failure of its own nominal is the answer", async () => {
    await spin();
    resetCascade({
      ...cascadeEnv(TWO_STEP),
      CLAUDISH_MACHINE_NOMINAL: "sonnet@m-own=ghost-ep@fake-ghost",
    });

    const r = await postMessage({ session: "nf-n15", machine: "m-own", noFailover: true });
    expect(r.status).toBe(400);
    const body = await r.text();
    expect(body).toContain("could not be routed");
    expect(body).toContain("ghost-ep@fake-ghost"); // its own nominal, by name
    expect(body).not.toContain("[No-failover refusal]"); // not a wall: nothing was walled
    expect(r.headers.get("x-claudish-failover-notice")).toBeNull();
    expect(r.headers.get("x-claudish-served-model")).toBeNull();
    // The fleet nominal did NOT stand in, no step was tried, nothing was paid.
    expect(calls.nm ?? 0).toBe(0);
    expect(calls.s0 ?? 0).toBe(0);
    expect(calls.s1 ?? 0).toBe(0);
    expect(getActiveFailovers()).toHaveLength(0);
    expect(stateLines()).toEqual([]);
    expect(getSessionDwellPinForTests("sonnet", "nf-n15")).toBeFalsy();
    // #2140: the countable marker must not announce the fleet nominal for a
    // request that renounced it — its refusal stands, and the line says so.
    const skipLines = markerLog.filter((l) =>
      l.includes("SKIP machine override ghost-ep@fake-ghost")
    );
    expect(skipLines.length).toBeGreaterThanOrEqual(1);
    expect(
      skipLines.every((l) =>
        l.endsWith("— the request renounced substitution, its refusal stands (#1839)")
      )
    ).toBe(true);
    expect(skipLines.some((l) => l.includes("fleet nominal serves"))).toBe(false);

    // Control: the same request without the header is the base's N10 — the
    // fleet nominal answers in the override's place.
    const control = await postMessage({ session: "nf-n15-control", machine: "m-own" });
    expect(control.status).toBe(200);
    expect(await responseText(control)).toContain("ok-from-nm");
    expect(calls.nm).toBe(1);
  }, 30_000);
});
