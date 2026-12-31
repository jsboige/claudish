/**
 * #1828 route pins — a provider's content-moderation refusal skips a NON-LAST
 * cascade step forward for THIS request only: the successor serves, no failure
 * mark, and the session's dwell pin stays exactly where it was. The last step,
 * the nominal and every non-cascade path surface a labeled 200 turn instead of
 * the bare 4xx.
 *
 * Measured on the hub 2026-12-20: a non-last sonnet step answered HTTP 400 with
 * a body that is an SSE error frame (`code: DataInspectionFailed`). The frame
 * failed JSON.parse, was wrapped as a generic `api_error`, and the cascade loop
 * read that as a non-quota DEATH of a healthy step — benched for the whole
 * fleet after a few episodes, for one conversation's wording.
 *
 * Fixture discipline: the refusal is REBUILT from the code token and the
 * provider's one-line sentence (the two things issue #1828 quotes). No user
 * prompt rides this file.
 *
 * Mutation proofs (one per guard — remove the guard, exactly its pins go red;
 * each executed against this file on 2026-12-20, baseline 10/10 green):
 *  - m1: the loop's content skip-advance never fires ⇒ C1, C2, C3, C10 red
 *    (the labeled turn replaces a healthy successor's serve).
 *  - m2: the request-only set is never filled ⇒ C1, C2, C3 red (the pin
 *    follows #431's yield and moves to the successor).
 *  - m3: the labeled 200 reaches the success bookkeeping ⇒ C6 red (a booked
 *    nominal success voids the refusal run: 1/2 again, the arm never lands).
 *    NOT pinned at the route: the last step's own `resetStepSuccess` — a live
 *    failure record on a step the walk reaches only as its last resort leaves
 *    no outside trace (same unpinned seam as #431's K4).
 *  - m4: the handler does not intercept ⇒ C1–C7, C10 red (8 tests).
 *  - m8: the handler ignores CLAUDISH_FAILOVER_CONTENT_SKIP ⇒ C8, C9 red.
 *  - m9: a content skip gated by the #431 switch ⇒ C10 red.
 *  - m10: `content` dropped from STEP_SKIP_REASONS ⇒ C1, C2, C3, C6, C10 red
 *    (and the reader's own pin in step-skip.test.ts).
 *  - m14 (review R1): `requestOnlySkips.clear()` dropped at the #681 ROLE-JUMP
 *    ⇒ C11 red (the origin role's index 0 meets a sonnet pin at index 0: a
 *    "content refusal for this request only" line for a role never refused,
 *    and no sliding-dwell renewal).
 *  Resolver and classifier guards are listed where their pins live:
 *  fork/failover.test.ts (#1828 describe, m11/m12) and
 *  content-refusal.test.ts (m5–m7).
 *
 * v15 port of #1834. Same pins, same names; the whole mutation bench was
 * re-run on this base (2026-12-30T02:45Z, bun 1.3.14, this base's own lockfile
 * dependencies: five pin files — this
 * one, the walk-hold route, fork/failover, step-skip and content-refusal —
 * plus the media route suite where a mutant reaches it; control 344 pass /
 * 0 fail, POST-CONTROL 344 pass / 0 fail, every restore verified by SHA-256;
 * 20 mutants, 20 killed). The measured v15 red sets — C11 fires wherever a
 * walk's skip-advance or its request-only yield is part of the path:
 *  - m1 ⇒ C1, C2, C3, C6, C10, C11; m2 ⇒ C1, C2, C3, C11; m3 ⇒ C6;
 *    m9 ⇒ C10; m13′ ⇒ C1, C2, C3, C11; m14 ⇒ C11.
 *  - m4 ⇒ C1–C7, C10, C11 and H12/H13 (content) in the walk-hold file (11
 *    tests); m8 ⇒ C8, C9.
 *  - m10 ⇒ C1, C2, C3, C6, C10, C11, H12–H15 (content), and two unit pins
 *    (the wire round-trip, the producer's encoding).
 *  - m7 (the code list opened) ⇒ C11 and H12/H13 (media): a 400 whose body
 *    carries ANY identity token reads as moderation, the media envelope's
 *    included — plus seven classifier pins.
 *  - m11 ⇒ C1, C2, C3, C11 (and the seam's first pin); m12 ⇒ C1, C2, C3 (and
 *    the seam's first and third); m15 ⇒ the unwrap pin; m16 ⇒ the switch pin.
 *  - m19 (the refusal on #276's non-quota DEATH road — the pre-#1828 reading,
 *    at the resolver) ⇒ C1, C2, C3 and the seam's first and fourth; m20
 *    (#431's own yield dropped) ⇒ the seam's control pin and a #1998 pin. Both
 *    exist for the ledger (#1911): each of the four seam pins this port
 *    brings must go red under a mutation, and those two guard an ABSENCE.
 * The held path's own two guards (m17, m18) are listed in the walk-hold file.
 * What this base changes:
 *  - m13 has no object here. Main resolves a second time in the handler swap
 *    (`getHandlerForRequest`); this base resolves ONCE per attempt, in the
 *    loop — so the guard is the loop's own resolution call, and its mutant is
 *    m13′: `requestOnlySkips` dropped from that call ⇒ C1, C2, C3, C11 red.
 *  - The labeled turn is read BEFORE `response.ok`: on this base every other
 *    skip answer is a NON-OK response (the context recovery turn is a 400,
 *    the media cap a 400, the busy skip a 529) and the #431 skip block sits in
 *    the `!response.ok` branch; main's `context` turn is a 200 read inside it.
 *  - `sseDataPayload` anchors its guard to the first line on this base; a
 *    frame opening with an `id:` / `retry:` sibling is handled in
 *    `unwrapSseErrorFrame` (content-refusal.test.ts).
 * Same harness contract as proxy-server-walk-hold-route.test.ts (an ephemeral
 * port, a fetch stub, the sandboxed home's config.json backed up and
 * restored).
 *
 * #2119 review pins (C12–C14, added 2026-12-30/31 on the reviewer's ask "pin
 * the three guards"): C12 = the skipped step's serving note never rides the
 * successor's request (`CLAUDISH_FAILOVER_REQUEST_NOTE=1`); C13 = a client
 * that left before its content-refusal turn was answered gets the marked 200
 * and no `[ContentRefusal]` line; C14 = the reachable exhaustion shape (the
 * last step reached on the final iteration → labeled turn). Measured on this
 * base 2026-12-31T00:25:47Z (bun 1.3.14, control 14/14, POST-CONTROL 14/14,
 * every restore SHA-256 OK): p1 (`attempt + 1 < maxAttempts` → `true`) ⇒ NO
 * pin red — an equivalent mutant on this base (the clause is implied by
 * `stepIndex < rule.steps.length - 1`, proof at the C14 describe); p2 (the
 * content-skip note restore dropped) ⇒ C12 red only (the serving-note route
 * neighbour, 9 tests, stayed green); p3 (the client-gone guard of the
 * content-refusal branch dropped) ⇒ C13 red only. Main's same three mutants
 * are reported in the #2119 pull request.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { type Context, Hono } from "hono";
import {
  getSessionDwellPinForTests,
  isFailoverActive,
  markStepFailed,
  resetFailoverForTests,
  setRoleNominalResolver,
} from "./fork/failover.js";
import { ComposedHandler } from "./handlers/composed-handler.js";
import { resetOverflowCapsForTests } from "./handlers/shared/context-overflow.js";
import type { ProviderTransport } from "./providers/transport/types.js";
import { createProxyServer } from "./proxy-server.js";
import { sandboxedHomePath } from "./test-support/sandboxed-home-path.js";
import type { ProxyServer } from "./types.js";

// #1702 — NO fixed port is claimed here: the proxy binds an ephemeral port (0)
// and its URL is taken from the running server. The upstream is a fetch stub,
// never a socket.
let PROXY_PORT = 0;
const UPSTREAM_PORT = 20_000 + (process.pid % 20_000);
const UPSTREAM_BASE = `http://127.0.0.1:${UPSTREAM_PORT}`;

const CONFIG_DIR = join(homedir(), ".claudish");
const REAL_CONFIG_PATH = sandboxedHomePath(join(CONFIG_DIR, "config.json"));
let configBackup: string | null = null;
let configExisted = false;

// Same hermeticism contract as proxy-server-walk-hold-route.test.ts, plus the
// #1828 knob. (v15 port: the base's own list is the union — the failover knobs
// the dwell and the arm read are stripped too, so a host setting cannot leak
// into a pin assertion.)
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
  // #1828 — the content-refusal skip's own switch.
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
  // #2075 — the walk hold: OFF by default; a value leaking in from the host
  // shell would change what C6's walk answers.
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
  "CLAUDISH_CONTEXT_ADMISSION",
  // #83 — sandboxed: a sibling file that leaks the capability gate in-process
  // appends its query to this file's collected answers (C6/C7).
  "CLAUDISH_CAPABILITY_VOCAB",
  "CLAUDISH_CAPABILITY_QUERY_MAX_ASKS",
];
const savedEnv: Record<string, string | undefined> = {};

let activeProxy: ProxyServer | null = null;
const realFetch = globalThis.fetch;
let calls: Record<string, number> = {};
/** The request bodies each endpoint RECEIVED, per tag, in order (#2119 pin 2:
 *  what a successor's request carried). Parsed when the body is a JSON string. */
let upstreamBodies: Record<string, any[]> = {};
/** Countable markers — `[Failover]` (console.log AND stderr), `[ContentRefusal]`,
 *  `[PolicyRefusal]`, `[ClientGone]` (console.log). */
let markerLog: string[] = [];
const realStderrWrite = process.stderr.write.bind(process.stderr);
const realConsoleLog = console.log.bind(console);

const MARKERS = [
  "[Failover]",
  "[ContentRefusal]",
  "[PolicyRefusal]",
  "[ClientGone]",
  "[StepBusy]",
  "[MediaCap]",
  "[ContextGuard]",
];
function captureMarkers(text: string): void {
  for (const line of text.split("\n")) {
    if (MARKERS.some((m) => line.includes(m))) markerLog.push(line);
  }
}

const CODE = "DataInspectionFailed";
const NOTICE = `[Upstream content refusal — ${CODE}]`;
const SKIP_HEADER_VALUE = `content; code=${CODE}`;

/** The measured refusal, REBUILT from the code token and the provider's
 * sentence: HTTP 400, a body that is an SSE error frame — NOT JSON. */
function contentRefusal400(): Response {
  const payload = JSON.stringify({
    request_id: "4f1c9e6a-2b7d-4c3a-9e15-8d0f6a2b3c41",
    code: CODE,
    message: "Input text data may contain inappropriate content.",
  });
  return new Response(`event:error\ndata:${payload}`, {
    status: 400,
    headers: { "content-type": "text/event-stream" },
  });
}

/** #681 — the vLLM context-overflow 400 (the fixture of
 *  proxy-server-role-failover-route.test.ts): a non-JSON-safe sentence that
 *  counts prompt + max_tokens against --max-model-len and never trims. */
function vllmContextOverflow400(): Response {
  return new Response(
    JSON.stringify({
      object: "error",
      message:
        "This model's maximum context length is 262144 tokens. However, you requested 294816 tokens (294816 in the prompt and 0 in the completion), which exceeds the maximum context length.",
      type: "BadRequestError",
      param: null,
      code: 400,
    }),
    { status: 400, headers: { "content-type": "application/json" } }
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
  return new Response(body, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

/** Mistral-style quota 402 — arms/holds the role the way the other route
 * tests do (status alone, no reset). */
function quotaWall402(): Response {
  return new Response(
    JSON.stringify({ detail: "Check your subscription on https://example.invalid/subscription" }),
    { status: 402, headers: { "content-type": "application/json" } }
  );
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
const THREE_STEP = "s0-ep@fake-s0>s1-ep@fake-s1>s2-ep@fake-s2";

/** The sonnet nominal, as the proxy's own resolver would inject it. */
const SONNET_NOMINAL = "nom-ep@fake-nom";

/** Per-test upstream behaviors, keyed by endpoint tag. Default: healthy. */
let upstreamAnswer: Record<string, () => Response | Promise<Response>> = {};

function resetCascade(env?: Record<string, string>): void {
  resetFailoverForTests(env ?? cascadeEnv(TWO_STEP));
  const nominals: Record<string, string | undefined> = { sonnet: SONNET_NOMINAL };
  setRoleNominalResolver((r) => nominals[r]);
}

async function postMessage(
  opts: { model?: string; session?: string; content?: string; stream?: boolean } = {}
): Promise<Response> {
  return realFetch(`http://127.0.0.1:${PROXY_PORT}/v1/messages`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "anthropic-version": "2023-06-01",
      connection: "close",
    },
    body: JSON.stringify({
      model: opts.model ?? "claude-sonnet-5",
      max_tokens: 64,
      stream: opts.stream ?? false,
      ...(opts.session ? { metadata: { user_id: opts.session } } : {}),
      messages: [{ role: "user", content: opts.content ?? "say hi" }],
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

/** A streaming answer read ONCE: the raw SSE, the concatenated `text_delta`
 *  payloads (block 0 included), and the `event:` names in order. */
async function readSse(r: Response): Promise<{ raw: string; text: string; events: string[] }> {
  const raw = await r.text();
  let text = "";
  const events: string[] = [];
  for (const line of raw.split("\n")) {
    if (line.startsWith("event:")) events.push(line.slice("event:".length).trim());
    if (!line.startsWith("data:")) continue;
    const jsonStr = line.slice("data:".length).trim();
    if (!jsonStr || jsonStr === "[DONE]") continue;
    try {
      const ev = JSON.parse(jsonStr);
      if (ev?.type === "content_block_delta" && ev?.delta?.type === "text_delta")
        text += ev.delta.text ?? "";
    } catch {
      /* not json */
    }
  }
  return { raw, text, events };
}

beforeEach(() => {
  calls = {};
  upstreamBodies = {};
  markerLog = [];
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
        "s2-ep": ep("s2"),
        // C11 — the origin (haiku) walk a #681 ROLE-JUMP starts from.
        "h0-ep": ep("h0"),
        "h1-ep": ep("h1"),
        "h2-ep": ep("h2"),
        "hn-ep": ep("hn"),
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
      .slice(0, 4); // nm / s0 / s1 / s2 / h0 / h1 / h2 / hn
    calls[tag] = (calls[tag] ?? 0) + 1;
    if (!upstreamBodies[tag]) upstreamBodies[tag] = [];
    try {
      upstreamBodies[tag].push(
        typeof init?.body === "string" ? JSON.parse(init.body) : (init?.body ?? {})
      );
    } catch {
      upstreamBodies[tag].push({ unparsed: true });
    }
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

const refusalLines = () => markerLog.filter((l) => l.includes("[ContentRefusal]"));
const dwellLines = (needle: string) =>
  markerLog.filter((l) => l.includes("[Failover] DWELL") && l.includes(needle));
/** The failure-state markers a content refusal must never produce. */
const STATE_MARKERS = ["STEP-ADVANCE", "WALK-MARK", "[PolicyRefusal]", "RECOVERED"];

// ---- the pins -------------------------------------------------------------------

describe("#1828 — a content-moderation refusal skips a non-last step for THIS request only", () => {
  test("C1: pinned session — step 1 refuses, step 2 serves, NO mark, the pin stays on step 1", async () => {
    await spin();
    resetCascade(cascadeEnv(THREE_STEP));
    upstreamAnswer.nm = () => quotaWall402();
    // The walk starts at index 1 (0-based): step 0 is benched.
    markStepFailed("sonnet", 0, "c1: step 0 benched");

    // 1. A healthy turn pins the session on step 1.
    const r1 = await postMessage({ session: "sess-c1" });
    expect(r1.status).toBe(200);
    expect(await responseText(r1)).toContain("ok-from-s1");
    expect(getSessionDwellPinForTests("sonnet", "sess-c1")?.stepIndex).toBe(1);
    const pinBefore = getSessionDwellPinForTests("sonnet", "sess-c1");

    // 2. THE PIN: step 1 refuses THIS text — the successor serves: never the
    //    labeled turn, never a second s1 round-trip.
    upstreamAnswer.s1 = () => contentRefusal400();
    const r2 = await postMessage({ session: "sess-c1", content: "a wording the provider refuses" });
    expect(r2.status).toBe(200);
    const t2 = await responseText(r2);
    expect(t2).toContain("ok-from-s2");
    // CR B1 (#431): the notice names the step that SERVED the turn.
    expect(t2).toContain("served by **s2-ep@fake-s2**");
    expect(t2).not.toContain("served by **s1-ep@fake-s1**");
    // The provider's sentence never reaches the client; the labeled turn was discarded.
    expect(t2).not.toContain(NOTICE);
    expect(t2).not.toContain("inappropriate");
    expect(calls.s1).toBe(2); // the healthy turn + exactly ONE refused round-trip
    expect(calls.s2).toBe(1);
    expect(calls.nm).toBe(1); // armed once, then the bucket wall holds

    // AC4: the countable markers. The skip (forceConsole, #431 wire)…
    const skipLine = markerLog.find((l) => l.includes("[Failover] SKIP sonnet[1] reason=content"));
    expect(skipLine).toBeDefined();
    expect(skipLine).toContain(SKIP_HEADER_VALUE.replace("content; ", ""));
    expect(skipLine).toContain("(s1-ep@fake-s1)");
    expect(skipLine).toContain("no failure mark");
    // …and the refusal itself: ONE line, the code and where it was read.
    expect(refusalLines()).toHaveLength(1);
    expect(refusalLines()[0]).toContain("model=fake-s1");
    expect(refusalLines()[0]).toContain("provider=s1-ep");
    expect(refusalLines()[0]).toContain("code=DataInspectionFailed");
    expect(refusalLines()[0]).toContain("source=sse");
    expect(refusalLines()[0]).not.toContain("inappropriate");
    for (const m of STATE_MARKERS) {
      expect(markerLog.some((l) => l.includes(m))).toBe(false);
    }

    // The dwell pin: same step, same stamp — neither moved to the successor
    // nor deleted. (#431's yield is for a step that cannot take this SESSION.)
    const pinAfter = getSessionDwellPinForTests("sonnet", "sess-c1");
    expect(pinAfter?.stepIndex).toBe(pinBefore?.stepIndex);
    expect(pinAfter?.pinnedAt).toBe(pinBefore?.pinnedAt);
    expect(dwellLines("kept on step 1").length).toBeGreaterThanOrEqual(1);
    expect(dwellLines("kept on step 1")[0]).toContain(
      "content refusal for this request only (#1828)"
    );
    expect(dwellLines("yielded")).toEqual([]);
    expect(dwellLines("forfeited")).toEqual([]);

    // 3. No failure mark: the SAME session's next request resolves step 1 again…
    upstreamAnswer.s1 = () => okSse("ok-from-s1-again", "fake-s1");
    const r3 = await postMessage({ session: "sess-c1" });
    expect(await responseText(r3)).toContain("ok-from-s1-again");
    expect(calls.s1).toBe(3);
    expect(calls.s2).toBe(1); // the successor did not become this session's step
    // …and so does a FRESH session's (a markStepFailed would TTL-freeze it 10 min).
    const r4 = await postMessage({ session: "sess-c1-fresh" });
    expect(await responseText(r4)).toContain("ok-from-s1-again");
    expect(calls.s1).toBe(4);
    expect(calls.s2).toBe(1);
  }, 30_000);

  test("C2: the refusal never moves a session to the successor — the next request re-decides on the refused step", async () => {
    await spin();
    resetCascade(cascadeEnv(THREE_STEP));
    upstreamAnswer.nm = () => quotaWall402();
    markStepFailed("sonnet", 0, "c2: step 0 benched");
    upstreamAnswer.s1 = () => contentRefusal400();

    // The very first request is the refused one: the successor serves it.
    const r1 = await postMessage({ session: "sess-c2" });
    expect(await responseText(r1)).toContain("ok-from-s2");
    // The walk's FIRST resolution pinned this session on step 1 before the
    // attempt (ordinary dwell). The refusal does not move that pin to the
    // successor: a durable move to a (possibly PAYG) step is not earned by
    // the wording of one request.
    expect(getSessionDwellPinForTests("sonnet", "sess-c2")?.stepIndex).toBe(1);
    for (const m of STATE_MARKERS) {
      expect(markerLog.some((l) => l.includes(m))).toBe(false);
    }

    // Step 1 is healthy for another text: the walk starts there again (one
    // cheap 400 at most), not at the successor.
    upstreamAnswer.s1 = () => okSse("ok-from-s1", "fake-s1");
    const r2 = await postMessage({ session: "sess-c2" });
    expect(await responseText(r2)).toContain("ok-from-s1");
    expect(calls.s1).toBe(2);
    expect(calls.s2).toBe(1);
  }, 30_000);

  test("C3: STREAM channel — the successor's stream is the answer, one refused round-trip, the pin stays", async () => {
    await spin();
    resetCascade(cascadeEnv(THREE_STEP));
    upstreamAnswer.nm = () => quotaWall402();
    markStepFailed("sonnet", 0, "c3: step 0 benched");
    expect(await responseText(await postMessage({ session: "sess-c3" }))).toContain("ok-from-s1");
    const pinBefore = getSessionDwellPinForTests("sonnet", "sess-c3");

    // The successor streams too.
    upstreamAnswer.s1 = () => contentRefusal400();
    upstreamAnswer.s2 = () => okSse("ok-from-s2", "fake-s2");
    const r1 = await postMessage({
      session: "sess-c3",
      stream: true,
      content: "a wording the provider refuses",
    });
    const sse = await readSse(r1);
    expect(sse.events[0]).toBe("message_start");
    expect(sse.events[sse.events.length - 1]).toBe("message_stop");
    expect(sse.text).toContain("ok-from-s2");
    expect(sse.text).not.toContain(NOTICE);
    expect(sse.text).not.toContain("inappropriate");
    expect(calls.s1).toBe(2);
    expect(calls.s2).toBe(1);
    expect(markerLog.some((l) => l.includes("[Failover] SKIP sonnet[1] reason=content"))).toBe(
      true
    );
    expect(refusalLines()).toHaveLength(1);
    const pinAfter = getSessionDwellPinForTests("sonnet", "sess-c3");
    expect(pinAfter?.stepIndex).toBe(pinBefore?.stepIndex);
    expect(pinAfter?.pinnedAt).toBe(pinBefore?.pinnedAt);
  }, 30_000);

  test("C4: LAST step — the labeled turn IS the answer: HTTP 200, the code alone, ONE round-trip, no retry, no state", async () => {
    await spin();
    resetCascade(cascadeEnv(TWO_STEP));
    upstreamAnswer.nm = () => quotaWall402();
    markStepFailed("sonnet", 0, "c4: step 0 benched");
    // Arm with a healthy turn first: the role's state below is what the
    // nominal's 402 left, so any change is the refusal's.
    expect(await responseText(await postMessage({ session: "sess-c4-arm" }))).toContain(
      "ok-from-s1"
    );
    const armedBefore = isFailoverActive("sonnet");
    expect(armedBefore).toBe(true);

    upstreamAnswer.s1 = () => contentRefusal400();
    const r1 = await postMessage({ session: "sess-c4", content: "a wording the provider refuses" });
    expect(r1.status).toBe(200);
    // The wire header surfaces unchanged (a client that ignores it sees a turn).
    expect(r1.headers.get("x-claudish-step-skip")).toBe(SKIP_HEADER_VALUE);
    // Nothing served: the served-model header is never guessed.
    expect(r1.headers.get("x-claudish-served-model")).toBeNull();
    const body: any = await r1.json(); // read ONCE
    expect(body?.type).toBe("message");
    expect(body?.stop_reason).toBe("end_turn");
    const text = (body?.content ?? [])
      .filter((b: any) => b?.type === "text")
      .map((b: any) => b.text)
      .join("");
    expect(text).toContain(NOTICE);
    expect(text).not.toContain("inappropriate");
    expect(text).not.toContain("Input text");
    // Exactly ONE round-trip to the refusing step: moderation is deterministic
    // for the same text, an identical-body retry buys nothing.
    expect(calls.s1).toBe(2); // the arming turn + the refusal
    expect(calls.nm).toBe(1);
    expect(calls.s0 ?? 0).toBe(0);
    // No retry, no advance, no mark, no walk — and the refusal armed nothing.
    expect(refusalLines()).toHaveLength(1);
    for (const m of [...STATE_MARKERS, "[Failover] SKIP"]) {
      expect(markerLog.some((l) => l.includes(m))).toBe(false);
    }
    expect(isFailoverActive("sonnet")).toBe(armedBefore);
    // The walk's resolution pinned this session on the step BEFORE the attempt
    // (ordinary dwell); the refusal moved nothing.
    expect(getSessionDwellPinForTests("sonnet", "sess-c4")?.stepIndex).toBe(1);
  }, 30_000);

  test("C5: non-cascade path, STREAM — a complete turn: one text block, `end_turn`, exactly one `message_stop`, last", async () => {
    await spin();
    resetCascade(); // cascade configured, but the request names a concrete model
    const mark = markerLog.length; // ignore the resolver's own "[Failover] configured" line
    upstreamAnswer.s1 = () => contentRefusal400();
    const r1 = await postMessage({ model: "s1-ep@fake-s1", session: "sess-c5", stream: true });
    expect(r1.status).toBe(200);
    // (The `x-claudish-step-skip` header is the handler → cascade-loop wire,
    // read before any rebuild; on a STREAM the route's later rebuilds drop it
    // — measured here. It is diagnostic only outside the loop, so this pin
    // does not lean on it; C4/C6/C7 assert it on the JSON wire.)
    const sse = await readSse(r1);
    // One block, the whole turn, and the never-hang terminator last.
    expect(sse.events).toEqual([
      "message_start",
      "content_block_start",
      "content_block_delta",
      "content_block_stop",
      "message_delta",
      "message_stop",
    ]);
    expect(sse.text).toBe(NOTICE);
    expect(sse.raw).toContain('"stop_reason":"end_turn"');
    expect(sse.raw).not.toContain("inappropriate");
    expect(calls.s1).toBe(1); // one round-trip, no retry
    expect(markerLog.slice(mark).some((l) => l.includes("[Failover]"))).toBe(false);
    expect(refusalLines()).toHaveLength(1);
  }, 30_000);

  test("C6: NOMINAL — the labeled turn is the answer: no walk, no arm, one round-trip — and it is NOT booked as a nominal success", async () => {
    await spin();
    // ARM_AFTER 2: one qualifying refusal leaves the role in grace.
    resetCascade({ ...cascadeEnv(THREE_STEP), CLAUDISH_FAILOVER_ARM_AFTER: "2" });

    // 1. A qualifying refusal: 1/2 — not armed yet, the raw refusal surfaces.
    upstreamAnswer.nm = () => quotaWall402();
    const r1 = await postMessage({ session: "sess-c6" });
    expect(r1.status).toBe(402);
    expect(isFailoverActive("sonnet")).toBe(false);
    expect(markerLog.some((l) => l.includes("ARM-GRACE") && l.includes("1/2"))).toBe(true);

    // 2. The nominal refuses the text: the labeled turn — no arm, no walk.
    upstreamAnswer.nm = () => contentRefusal400();
    const r2 = await postMessage({ session: "sess-c6", content: "a wording the provider refuses" });
    expect(r2.status).toBe(200);
    expect(r2.headers.get("x-claudish-step-skip")).toBe(SKIP_HEADER_VALUE);
    expect(await responseText(r2)).toBe(NOTICE); // unarmed: nothing else rides the turn
    expect(calls.nm).toBe(2); // ONE round-trip: no retry
    expect(calls.s0 ?? 0).toBe(0);
    expect(calls.s1 ?? 0).toBe(0);
    expect(calls.s2 ?? 0).toBe(0);
    expect(isFailoverActive("sonnet")).toBe(false);
    expect(refusalLines()).toHaveLength(1);

    // 3. NOT a serve. A booked nominal success voids the consecutive-refusal
    //    run (onNominalSuccess): the second qualifying refusal must still
    //    complete 2/2 and arm.
    upstreamAnswer.nm = () => quotaWall402();
    const r3 = await postMessage({ session: "sess-c6" });
    expect(r3.status).toBe(200);
    expect(await responseText(r3)).toContain("ok-from-s0");
    expect(isFailoverActive("sonnet")).toBe(true);
    expect(markerLog.some((l) => l.includes("RECOVERED"))).toBe(false);
  }, 30_000);

  test("C7: non-cascade path, JSON — the labeled turn is the whole answer", async () => {
    await spin();
    resetCascade(); // cascade configured, but the request names a concrete model
    upstreamAnswer.s1 = () => contentRefusal400();
    const r1 = await postMessage({ model: "s1-ep@fake-s1", session: "sess-c7" });
    expect(r1.status).toBe(200);
    expect(r1.headers.get("x-claudish-step-skip")).toBe(SKIP_HEADER_VALUE);
    expect(r1.headers.get("x-claudish-served-model")).toBeNull();
    expect(await responseText(r1)).toBe(NOTICE);
    expect(calls.s1).toBe(1);
    expect(calls.nm ?? 0).toBe(0);
    expect(isFailoverActive("sonnet")).toBe(false);
    expect(refusalLines()).toHaveLength(1);
  }, 30_000);

  test("C8: kill switch CLAUDISH_FAILOVER_CONTENT_SKIP=0 — the pre-#1828 behavior returns: the step is MARKED and advanced past", async () => {
    await spin();
    resetCascade(cascadeEnv(THREE_STEP));
    process.env.CLAUDISH_FAILOVER_CONTENT_SKIP = "0";
    upstreamAnswer.nm = () => quotaWall402();
    markStepFailed("sonnet", 0, "c8: step 0 benched");
    upstreamAnswer.s1 = () => contentRefusal400();

    // The successor still serves the request (fail-forward)…
    const r1 = await postMessage({ session: "sess-c8" });
    expect(await responseText(r1)).toContain("ok-from-s2");
    // …but as a DEATH: the non-quota advance marker, and no #1828 marker.
    expect(
      markerLog.some((l) => l.includes("STEP-ADVANCE sonnet — HTTP 400 (non-quota) from step 1"))
    ).toBe(true);
    expect(markerLog.some((l) => l.includes("[Failover] SKIP"))).toBe(false);
    expect(refusalLines()).toEqual([]);
    // The step is benched fleet-wide: a fresh session no longer reaches it.
    const r2 = await postMessage({ session: "sess-c8-fresh" });
    expect(await responseText(r2)).toContain("ok-from-s2");
    expect(calls.s1).toBe(1);
  }, 30_000);

  test("C9: kill switch on the LAST step — today's bare 400 again (the turn-killing answer #1828 removes)", async () => {
    await spin();
    resetCascade(cascadeEnv(TWO_STEP));
    process.env.CLAUDISH_FAILOVER_CONTENT_SKIP = "0";
    upstreamAnswer.nm = () => quotaWall402();
    markStepFailed("sonnet", 0, "c9: step 0 benched");
    upstreamAnswer.s1 = () => contentRefusal400();

    const r1 = await postMessage({ session: "sess-c9" });
    expect(r1.status).toBe(400);
    expect(r1.headers.get("x-claudish-step-skip")).toBeNull();
    expect(await responseText(r1)).toBe(""); // an error envelope, not a turn
    expect(calls.s1).toBe(1);
    expect(refusalLines()).toEqual([]);
    expect(markerLog.some((l) => l.includes("STEP-ADVANCE"))).toBe(false); // the last step never advances
  }, 30_000);

  test("C10: CLAUDISH_FAILOVER_STEP_SKIP=0 does NOT gate a content skip — each switch is complete for its own class", async () => {
    await spin();
    resetCascade(cascadeEnv(THREE_STEP));
    process.env.CLAUDISH_FAILOVER_STEP_SKIP = "0";
    upstreamAnswer.nm = () => quotaWall402();
    markStepFailed("sonnet", 0, "c10: step 0 benched");
    upstreamAnswer.s1 = () => contentRefusal400();

    // #431 switched off, a healthy successor still serves: the refusal is not
    // handed back as a turn while a step could take the request.
    const r1 = await postMessage({ session: "sess-c10" });
    expect(await responseText(r1)).toContain("ok-from-s2");
    expect(markerLog.some((l) => l.includes("[Failover] SKIP sonnet[1] reason=content"))).toBe(
      true
    );
    for (const m of STATE_MARKERS) {
      expect(markerLog.some((l) => l.includes(m))).toBe(false);
    }
    expect(calls.s1).toBe(1);
  }, 30_000);

  test("C11 (review R1): a #681 ROLE-JUMP clears the origin role's request-only indexes — the sonnet pin at a colliding index is neither mislabeled nor left unrenewed", async () => {
    await spin();
    // Both roles armed from the start: attempt 0 IS step 0 on each role's walk.
    // The haiku walk keeps a third step behind the context-refusing one: a skip
    // is acted on only for a NON-LAST step (the jump's own precondition).
    const nominals: Record<string, string | undefined> = {
      sonnet: SONNET_NOMINAL,
      haiku: "hn-ep@fake-hn",
    };
    resetFailoverForTests({
      CLAUDISH_FAILOVER_HAIKU: "h0-ep@fake-h0>h1-ep@fake-h1>h2-ep@fake-h2",
      CLAUDISH_FAILOVER_SONNET: THREE_STEP,
      CLAUDISH_FAILOVER_ACTIVE: "haiku,sonnet",
    });
    setRoleNominalResolver((r) => nominals[r]);

    // 1. A healthy sonnet turn pins this session on sonnet[0] (bucket nom-ep).
    const r1 = await postMessage({ session: "sess-c11" });
    expect(r1.status).toBe(200);
    expect(await responseText(r1)).toContain("ok-from-s0");
    const pinBefore = getSessionDwellPinForTests("sonnet", "sess-c11");
    expect(pinBefore?.stepIndex).toBe(0);

    // Let the clock move: the sliding-dwell renewal is only observable after it.
    await new Promise((r) => setTimeout(r, 20));

    // 2. Same session, haiku walk: haiku[0] refuses the text (content skip →
    //    request-only index 0), haiku[1] context-overflows → ROLE-JUMP into the
    //    sonnet cascade, where this session's pin sits at index 0 — the same index.
    upstreamAnswer.h0 = () => contentRefusal400();
    upstreamAnswer.h1 = () => vllmContextOverflow400();
    const r2 = await postMessage({
      model: "claude-haiku-5",
      session: "sess-c11",
      content: "a wording the provider refuses",
    });
    expect(r2.status).toBe(200);
    expect(await responseText(r2)).toContain("ok-from-s0"); // the pinned sonnet step served

    // Both skips of the haiku walk happened, then the jump — never haiku's last step.
    expect(calls.h0).toBe(1);
    expect(calls.h1).toBe(1);
    expect(calls.h2 ?? 0).toBe(0);
    expect(calls.s0).toBe(2);
    expect(calls.hn ?? 0).toBe(0); // armed: no nominal detour on either role
    expect(markerLog.some((l) => l.includes("[Failover] SKIP haiku[0] reason=content"))).toBe(true);
    expect(markerLog.some((l) => l.includes("ROLE-JUMP sonnet") && l.includes("#681"))).toBe(true);

    // R1: the request-only yield is haiku's own (its pinned step 0 was refused) —
    // the sonnet phase must not inherit the index: sonnet never refused anything
    // here, so no sonnet "kept on step … content refusal for this request only"
    // line, and the pinned sonnet step is renewed as on any pinned turn.
    // The state first (the sliding dwell), then the marker: each signal alone
    // goes red without the clear (m14, measured both ways).
    const pinAfter = getSessionDwellPinForTests("sonnet", "sess-c11");
    expect(pinAfter?.stepIndex).toBe(0);
    expect(pinAfter!.until).toBeGreaterThan(pinBefore!.until);
    const refusalDwell = markerLog.filter(
      (l) => l.includes("[Failover] DWELL") && l.includes("content refusal for this request only")
    );
    expect(refusalDwell.length).toBeGreaterThanOrEqual(1); // the haiku yield is real
    expect(refusalDwell.every((l) => l.includes("[Failover] DWELL haiku "))).toBe(true);
  }, 30_000);
});

// ---- #2119 review pins (2026-12-30, jsboige) --------------------------------------
//
// The reviewer of the v15 port asked to pin the three guards the code already
// carries ("right by reading; nothing holds them yet"). Each pin below names
// the guard it holds and the mutant it must kill:
//  - C12 (#2119-2): `CLAUDISH_FAILOVER_REQUEST_NOTE=1` and a content skip — the
//    successor's request must not carry the skipped step's serving note
//    (`if (servingNote) body.system = systemBeforeNote` in the content-skip
//    advance, proxy-server.ts). The skip answers a 200 labeled turn, so the
//    attempt's own `!response.ok` restore never fired; without this line the
//    note stacks. Mutant: the restore dropped ⇒ C12 red.
//  - C13 (#2119-3): a client that left before the content-refusal turn was
//    answered gets no labeled turn and no `[ContentRefusal]` line
//    (`if (clientGone?.aborted) return this.answerClientGone(...)` in the
//    handler's content-refusal branch, composed-handler.ts). Mutant: the guard
//    dropped ⇒ C13 red.
//  - C14 (#2119-1): the reachable exhaustion shape — the nominal's 402 spends
//    the first slot, a non-last step's content skip spends the second, and the
//    last step is reached ON the final iteration: the labeled turn still is
//    the answer (HTTP 200, one refusal round-trip, no `SKIP sonnet[last]`).
//    The literal "exhausted one iteration before the last step" cannot occur
//    on this base: the `attempt + 1 < maxAttempts` clause is implied by
//    `stepIndex < rule.steps.length - 1` — a visit to the LAST step always
//    returns (never skips/marks/continues), so at most N-1 step slots are spent
//    before any non-last step's skip, and the nominal-class slots are bounded
//    by `1 + (machineNominal ? 1 : 0)`, the same terms `maxAttempts` adds.
//    Delegation hops and the grace retry refund their slot (`attempt--`), and a
//    ROLE-JUMP restarts the budget (`attempt = -1`) on the new rule. The
//    reviewer's mutant (`attempt + 1 < maxAttempts` → `true`) is therefore an
//    equivalent mutant on this base — measured, no pin goes red — and C14
//    pins the outcome the guard would protect in the closest reachable state.

const occurrences = (hay: string, needle: string): number => hay.split(needle).length - 1;
/** The last request body an endpoint received, as a flat string. */
const lastBodyText = (which: string): string => JSON.stringify(upstreamBodies[which]?.at(-1) ?? {});

const NOTE_PREFIX = "You are serving this session as";
const sleepMs = (ms: number) => new Promise((r) => setTimeout(r, ms));
function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timeout after ${ms} ms — ${what}`)), ms);
    p.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      }
    );
  });
}
async function waitFor(ok: () => boolean, ms: number, what: string): Promise<void> {
  const deadline = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > deadline) throw new Error(`timeout after ${ms} ms — ${what}`);
    await sleepMs(10);
  }
}

describe("#2119 — the three content-skip guards, pinned (review 2026-12-30)", () => {
  test("C12: REQUEST_NOTE=1 + content skip — the successor's request carries its OWN serving note only, never the skipped step's", async () => {
    await spin();
    resetCascade(cascadeEnv(THREE_STEP));
    process.env.CLAUDISH_FAILOVER_REQUEST_NOTE = "1";
    upstreamAnswer.nm = () => quotaWall402();
    markStepFailed("sonnet", 0, "c12: step 0 benched");
    upstreamAnswer.s1 = () => contentRefusal400();

    const r1 = await postMessage({
      session: "sess-c12",
      content: "a wording the provider refuses",
    });
    expect(r1.status).toBe(200);
    expect(await responseText(r1)).toContain("ok-from-s2");
    expect(calls.nm).toBe(1);
    expect(calls.s1).toBe(1);
    expect(calls.s2).toBe(1);
    expect(markerLog.some((l) => l.includes("[Failover] SKIP sonnet[1] reason=content"))).toBe(
      true
    );

    // The skipped step's own request DID carry its note — the positive control
    // that the opt-in is on and this pin is not vacuous.
    const s1Body = lastBodyText("s1");
    expect(occurrences(s1Body, NOTE_PREFIX)).toBe(1);
    expect(s1Body).toContain("as s1-ep@fake-s1 (`s1-ep@fake-s1`)");
    expect(s1Body).toContain("the 2nd fallback for the Sonnet role");

    // The successor's request: ONE note — its own. The skipped step's 200
    // labeled turn never ran the attempt's `!response.ok` restore, so this is
    // the content-skip advance's own `body.system = systemBeforeNote`.
    const s2Body = lastBodyText("s2");
    expect(occurrences(s2Body, NOTE_PREFIX)).toBe(1);
    expect(s2Body).toContain("as s2-ep@fake-s2 (`s2-ep@fake-s2`)");
    expect(s2Body).toContain("the 3rd fallback for the Sonnet role");
    expect(s2Body).not.toContain("the 2nd fallback for the Sonnet role");
  }, 30_000);

  test("C13: a client that left before the content-refusal turn was answered — the marked 200, no labeled turn, no [ContentRefusal] line", async () => {
    // Handler-level (the client-gone suite's shape): the refusal ARRIVES after
    // the client aborted — the response was already in hand when the departure
    // was observed. A fetch stub that honoured the abort signal would reject
    // instead and never reach the classifier, so this stub resolves the 400 on
    // a promise the test releases after the abort.
    const UPSTREAM = "http://upstream.test/v1/chat/completions";
    const ac = new AbortController();
    let upstreamCalls = 0;
    let release!: (r: Response) => void;
    const gate = new Promise<Response>((resolve) => {
      release = resolve;
    });
    const prior = globalThis.fetch;
    globalThis.fetch = (async (input: any) => {
      const url = typeof input === "string" ? input : String(input?.url ?? "");
      if (!url.startsWith(UPSTREAM)) {
        return new Response("{}", { status: 503, headers: { "content-type": "application/json" } });
      }
      upstreamCalls += 1;
      return gate;
    }) as typeof fetch;
    let pending: Promise<Response>;
    try {
      const transport = {
        name: "test-provider",
        displayName: "Test",
        streamFormat: "openai-sse",
        getEndpoint: () => UPSTREAM,
        getHeaders: () => ({}),
      } as unknown as ProviderTransport;
      const payload = {
        model: "test-model",
        max_tokens: 64,
        stream: false,
        messages: [{ role: "user", content: "hello" }],
      };
      const handler = new ComposedHandler(transport, "test-model", "test-model", 8462, {});
      const app = new Hono();
      app.post("/v1/messages", (c: Context) => handler.handle(c, payload));
      pending = Promise.resolve(
        app.request("/v1/messages", {
          method: "POST",
          body: JSON.stringify(payload),
          headers: { "content-type": "application/json" },
          signal: ac.signal,
        })
      );
      await waitFor(() => upstreamCalls >= 1, 5000, "the handler never reached the upstream");
      ac.abort("client gone");
      release(contentRefusal400());
      const res = await withTimeout(pending, 5000, "the handler never answered the aborted call");

      // The client-gone answer: the marked 200 turn, never the labeled one.
      expect(res.status).toBe(200);
      expect(res.headers.get("x-claudish-client-gone")).toBe("1");
      expect(res.headers.get("x-claudish-served-model")).toBeNull();
      expect(res.headers.get("x-claudish-step-skip")).toBeNull();
      const body: any = await res.json();
      expect(body?.type).toBe("message");
      expect(body?.content).toEqual([]);
      expect(body?.stop_reason).toBe("end_turn");
      expect(JSON.stringify(body)).not.toContain(NOTICE);
      // Nobody to answer: no refusal line, no labeled-turn marker, and the one
      // upstream round-trip is the only one issued.
      expect(refusalLines()).toEqual([]);
      expect(markerLog.some((l) => l.includes("[Failover] SKIP"))).toBe(false);
      expect(
        markerLog.some(
          (l) =>
            l.includes("[ClientGone]") &&
            l.includes("left before the content-refusal turn was answered")
        )
      ).toBe(true);
      expect(upstreamCalls).toBe(1);
    } finally {
      globalThis.fetch = prior;
    }
  }, 20_000);

  test("C14: the nominal's 402 spends the first slot, a non-last skip the second — the LAST step is reached on the final iteration and its refusal is the labeled turn", async () => {
    await spin();
    resetCascade(cascadeEnv(TWO_STEP));
    upstreamAnswer.nm = () => quotaWall402();
    upstreamAnswer.s0 = () => contentRefusal400();
    upstreamAnswer.s1 = () => contentRefusal400();

    const r1 = await postMessage({
      session: "sess-c14",
      content: "a wording the provider refuses",
    });
    expect(r1.status).toBe(200);
    expect(r1.headers.get("x-claudish-step-skip")).toBe(SKIP_HEADER_VALUE);
    expect(r1.headers.get("x-claudish-served-model")).toBeNull();
    const body: any = await r1.json();
    const text = (body?.content ?? [])
      .filter((b: any) => b?.type === "text")
      .map((b: any) => b.text)
      .join("");
    expect(text).toContain(NOTICE);
    expect(text).not.toContain("inappropriate");

    // Every slot accounted for: nominal (402 → arm), step 0 (skip), step 1
    // (last: the labeled turn). The last step was never skipped, never retried.
    expect(calls.nm).toBe(1);
    expect(calls.s0).toBe(1);
    expect(calls.s1).toBe(1);
    expect(markerLog.some((l) => l.includes("[Failover] SKIP sonnet[0] reason=content"))).toBe(
      true
    );
    expect(markerLog.some((l) => l.includes("[Failover] SKIP sonnet[1]"))).toBe(false);
    // One refusal line per refusing attempt: the skipped step's and the last
    // step's — the turn the client got is the second one's.
    expect(refusalLines()).toHaveLength(2);
    expect(refusalLines()[0]).toContain("model=fake-s0");
    expect(refusalLines()[1]).toContain("model=fake-s1");
    for (const m of STATE_MARKERS) {
      expect(markerLog.some((l) => l.includes(m))).toBe(false);
    }
  }, 30_000);
});
