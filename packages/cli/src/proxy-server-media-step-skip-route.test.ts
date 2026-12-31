/**
 * #1998 route pins (K27–K30) — a walk that skipped a step on the request's
 * IMAGES touches no dwell pin.
 *
 * Measured on the hub 25/12 (issue #1998): a haiku session pinned at step 0
 * (`vllm-myia@swift-1.5-27b`, image cap 0) sent ONE request carrying an image.
 * The #431 yield deleted that pin and the walk re-pinned the session at step 2
 * (`gpt-6-luna`) exactly as it does for a context skip — and, a skip writing
 * no failure mark, that pin had no exit: #619's recovery stamp predates
 * `pinnedAt` (#625), so the sliding renewal held 968 requests on the paid
 * step for 9 h 48, until the pinned step died of an unrelated non-quota error.
 *
 * The image count is a property of the REQUEST, not of the session. A walk
 * that skipped a step on it writes NO pin where it landed, and keeps the pin
 * that sat on the skipped step exactly as it was: the session's next
 * image-free request resolves that step again. The cost, stated: an
 * image-carrying request pays one refused round-trip on the skipped step (the
 * engine counts images before any token arithmetic; no learned media cap
 * exists).
 *
 * v15 port: main's `proxy-server-step-skip-route.test.ts` does not exist on
 * this base — the file (and its K1–K26) belongs to the #431/#575 route pins
 * the base never carried. This file carries the #1998 block under its own
 * main-pinned names (K27–K30), on the same hermetic harness contract as
 * proxy-server-dwell-pin-route.test.ts (a real proxy, a fetch stub, the
 * sandboxed home's config.json backed up and restored).
 *
 * Mutation proofs (one per guard — remove the guard, exactly its pins go red;
 * the seam's own are in failover.test.ts §#1998; each run against both files:
 * control 92 pass / 0 fail, every mutant killed):
 *  - k1: drop the `mediaSkips?.has(pin.stepIndex)` branch in
 *    resolveFailoverTargetForSession ⇒ 5 red: K27, K28, and the seam's
 *    "pinned at the skipped step", "mixed" and "a pin a WALL wrote".
 *  - k2: drop the no-write return ⇒ 9 red: K27, K28, K30 (a pin on the
 *    successor is written again — the measured defect) and the seam's all but
 *    the non-media control.
 *  - k3: drop the `mediaSkips.add(stepIndex)` at the skip site ⇒ today's
 *    behaviour line for line: 3 red, K27, K28, K30 (the seam stays green — the
 *    loop then never marks a skip media).
 *  - k4 (v15 shape): drop `mediaSkips` from the loop's resolution ⇒ 3 red,
 *    K27, K28, K30. (Main has a second resolution — the handler swap — that
 *    this base does not have: the loop resolves once per attempt here.)
 *  - k5: widen the guard to every skip class (inside
 *    resolveFailoverTargetForSession: `skipSteps` in place of `mediaSkips` in
 *    the three guard spots) ⇒ 3 red: the seam's non-media control, its "mixed,
 *    pinned on the step that refused the context", and a #1826 pin (a context
 *    skip stops re-pinning). k5b — widening ONLY at the loop's call site
 *    (pass `skippedSteps` as the seventh argument) ⇒ the context control red.
 *    (K29 pinned the busy class here until #2080 gave it its own hold: the
 *    mutation b3 below, drop `holdBusyStep` at the skip site ⇒ K29 red.)
 *  - k6: `mediaSkips.clear()` dropped at the #681 ROLE-JUMP ⇒ K30 red.
 *  - k7 (seam level): the per-request WeakSet dropped ⇒ the seam's marker pin
 *    red (a second resolution of the same walk repeats the line; on this base
 *    the loop resolves once per attempt, so the seam is where k7 shows).
 *  - b3 (#2080): drop the `holdBusyStep(role, sessionKey, stepIndex)` call at
 *    the skip site ⇒ K29 red (the busy skip pins the successor again and the
 *    session never comes back to the freed step).
 *
 * v15 port of #2080: main's K29 (the same title, rewritten) is ported here —
 * a busy skip now leaves the step for `CLAUDISH_FAILOVER_BUSY_HOLD_MS` and
 * pins nothing at the successor. Main's file also carries K1–K26, which this
 * base never had; the harness below is the one this file already owns.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { getSessionDwellPinForTests, resetFailoverForTests } from "./fork/failover.js";
import { resetOverflowCapsForTests } from "./handlers/shared/context-overflow.js";
import { createProxyServer } from "./proxy-server.js";
import type { ProxyServer } from "./types.js";

// Distinct range from the other in-process route tests (20115 main step-skip,
// 20125 dwell-pin, 19700+/198xx older ones). 20135/20235 were
// proxy-server-neverhang-wire.test.ts's (review 26/12, port-allocation).
const PROXY_PORT = 20145;
const UPSTREAM_PORT = 20255;
const UPSTREAM_BASE = `http://127.0.0.1:${UPSTREAM_PORT}`;

const CONFIG_DIR = join(homedir(), ".claudish");
const REAL_CONFIG_PATH = join(CONFIG_DIR, "config.json");
let configBackup: string | null = null;
let configExisted = false;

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
  // The failover knobs this suite drives — stripped so a host setting cannot leak.
  "CLAUDISH_FAILOVER_RECOVERY_GRACE_MS",
  "CLAUDISH_FAILOVER_SESSION_DWELL_MS",
  "CLAUDISH_FAILOVER_STEP_BUSY_WAIT_MS",
];
const savedEnv: Record<string, string | undefined> = {};

let activeProxy: ProxyServer | null = null;
const realFetch = globalThis.fetch;
let calls: Record<string, number> = {};
let markerLog: string[] = [];
const realStderrWrite = process.stderr.write.bind(process.stderr);
const realConsoleLog = console.log.bind(console);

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
  const body =
    chunk({ role: "assistant", content: text }, null) +
    chunk({}, "stop") +
    `data: {"id":"chatcmpl-test","object":"chat.completion.chunk","created":1,"model":${JSON.stringify(model)}, "choices":[{"index":0,"delta":{},"finish_reason":"stop","usage":{"prompt_tokens":10,"completion_tokens":2,"total_tokens":12}}]}\n\n` +
    "data: [DONE]\n\n";
  return new Response(body, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

/** The vLLM refusal (verbatim family) — the vehicle for an #431 context skip. */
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

/** #575 — the engine's per-prompt image cap, verbatim from
 * `test-fixtures/upstream-errors/vllm-image-cap-400.json` (10 hits, 12–20/10). */
function vllmImageCap400(): Response {
  return new Response(
    JSON.stringify({
      error: {
        message: "At most 4 image(s) may be provided in one prompt. (parameter=image)",
        type: "BadRequestError",
        param: "image",
        code: 400,
      },
    }),
    { status: 400, headers: { "content-type": "application/json" } }
  );
}

/** Mistral-style quota 402 — arms the role the way the other route tests do. */
function quotaWall402(): Response {
  return new Response(
    JSON.stringify({ detail: "Check your subscription on https://example.invalid/subscription" }),
    { status: 402, headers: { "content-type": "application/json" } }
  );
}

const TWO_STEP = "s0-ep@fake-s0>s1-ep@fake-s1";
const SONNET_NOMINAL = "nom-ep@fake-nom";

function cascadeEnv(steps: string): Record<string, string> {
  return {
    CLAUDISH_FAILOVER_SONNET: steps,
    CLAUDISH_FAILOVER_AUTO: "1",
    CLAUDISH_FAILOVER_ARM_AFTER: "1",
  };
}

let upstreamAnswer: Record<string, () => Response | Promise<Response>> = {};

function resetCascade(env?: Record<string, string>): void {
  resetFailoverForTests(env ?? cascadeEnv(TWO_STEP));
}

async function postMessage(
  opts: {
    model?: string;
    session?: string;
    content?: string;
    contentBlocks?: unknown[];
    stream?: boolean;
  } = {}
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
      messages: [{ role: "user", content: opts.contentBlocks ?? opts.content ?? "say hi" }],
    }),
  });
}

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
  upstreamAnswer = {};
  resetOverflowCapsForTests();
  configExisted = existsSync(REAL_CONFIG_PATH);
  configBackup = configExisted ? readFileSync(REAL_CONFIG_PATH, "utf-8") : null;
  mkdirSync(CONFIG_DIR, { recursive: true });
  const ep = (name: string, extra: Record<string, unknown> = {}) => ({
    kind: "simple",
    url: `${UPSTREAM_BASE}/${name}/v1`,
    format: "openai",
    apiKey: "test-key",
    ...extra,
  });
  writeFileSync(
    REAL_CONFIG_PATH,
    JSON.stringify({
      customEndpoints: {
        "nom-ep": ep("nm"),
        "s0-ep": ep("s0"),
        "s1-ep": ep("s1"),
        "s2-ep": ep("s2"),
        // K29: the busy endpoints — their own names so the limiter is built
        // with maxConcurrency from the first use.
        "b0-ep": ep("b0", { maxConcurrency: 1 }),
        "b1-ep": ep("b1"),
        // K30: the origin (haiku) walk a #681 ROLE-JUMP starts from.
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
    if (url.startsWith("https://api.anthropic.com/")) {
      calls.native = (calls.native ?? 0) + 1;
      return new Response(
        JSON.stringify({
          type: "error",
          error: { type: "rate_limit_error", message: "account usage limit" },
        }),
        { status: 429, headers: { "content-type": "application/json" } }
      );
    }
    if (!url.startsWith(UPSTREAM_BASE)) return realFetch(input, init);
    const tag = url
      .slice(UPSTREAM_BASE.length + 1)
      .split("/")[0]
      .slice(0, 2);
    calls[tag] = (calls[tag] ?? 0) + 1;
    const answer = upstreamAnswer[tag];
    if (answer) return answer();
    return okSse(`ok-from-${tag}`, `fake-${tag}`);
  }) as typeof fetch;
  const hook = (text: string) => {
    for (const line of text.split("\n")) {
      if (line.includes("[Failover]")) markerLog.push(line);
    }
  };
  (process.stderr as any).write = ((chunk: any, ...rest: any[]) => {
    hook(typeof chunk === "string" ? chunk : String(chunk));
    return realStderrWrite(chunk, ...rest);
  }) as any;
  console.log = ((...args: any[]) => {
    hook(args.map((a) => (typeof a === "string" ? a : String(a))).join(" "));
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
  activeProxy = await createProxyServer(
    PROXY_PORT,
    undefined,
    undefined,
    false,
    undefined,
    { sonnet: SONNET_NOMINAL },
    { callerAuth: "network", quiet: true }
  );
}

describe("#1998 — a media step-skip touches no dwell pin", () => {
  const images = (n: number) =>
    Array.from({ length: n }, () => ({
      type: "image",
      source: { type: "base64", media_type: "image/png", data: "A".repeat(1024) },
    }));
  const noPinMarkers = (role: string) =>
    markerLog.filter(
      (l) =>
        l.includes(`DWELL ${role} `) &&
        l.includes("media skip wrote no pin") &&
        l.includes("(#1998)")
    ).length;

  test("K27: one image request skips step 0 — the SAME session's image-free requests are served by step 0 again, each inside the dwell", async () => {
    await spin();
    resetCascade();
    upstreamAnswer.nm = () => quotaWall402();
    let s0Mode: "ok" | "cap" = "ok";
    upstreamAnswer.s0 = () =>
      s0Mode === "ok" ? okSse("ok-from-s0", "fake-s0") : vllmImageCap400();

    // Until the image: every request of the session is served by step 0, which
    // holds its ordinary dwell pin.
    const r0 = await postMessage({ session: "sess-1998" });
    expect(r0.status).toBe(200);
    expect(await responseText(r0)).toContain("ok-from-s0");
    const pinBefore = getSessionDwellPinForTests("sonnet", "sess-1998");
    expect(pinBefore?.stepIndex).toBe(0);

    // THE IMAGE: step 0 refuses on the media count and the successor serves
    // this request — under the session's OWN pin, untouched.
    s0Mode = "cap";
    const r1 = await postMessage({
      session: "sess-1998",
      contentBlocks: [...images(5), { type: "text", text: "what do these show?" }],
    });
    expect(r1.status).toBe(200);
    expect(await responseText(r1)).toContain("ok-from-s1");
    expect(calls.s0).toBe(2); // the refused round-trip, the stated cost
    expect(calls.s1).toBe(1);
    expect(markerLog.some((l) => l.includes("[Failover] SKIP sonnet[0] reason=media"))).toBe(true);
    const pinAfterImage = getSessionDwellPinForTests("sonnet", "sess-1998");
    expect(pinAfterImage?.stepIndex).toBe(0); // RED under k1 (null), k2/k3/k4 (step 1)
    expect(pinAfterImage?.pinnedAt).toBe(pinBefore!.pinnedAt); // the same pin — none written afresh
    expect(
      markerLog.filter((l) => l.includes("DWELL sonnet") && l.includes("pinned to step")).length
    ).toBe(1); // step 0's, once
    expect(markerLog.some((l) => l.includes("DWELL sonnet") && l.includes("yielded"))).toBe(false);
    expect(noPinMarkers("sonnet")).toBe(1);
    expect(markerLog.some((l) => l.includes("; pin kept on step 0 (#1998)"))).toBe(true);

    // The measured 968: image-free requests, each arriving inside the dwell
    // window of the one before. Before #1998 every one rode s1.
    s0Mode = "ok";
    for (let i = 0; i < 5; i++) {
      const r = await postMessage({ session: "sess-1998" });
      expect(r.status).toBe(200);
      expect(await responseText(r)).toContain("ok-from-s0"); // RED under k2/k3/k4: ok-from-s1
    }
    expect(calls.s0).toBe(2 + 5);
    expect(calls.s1).toBe(1); // the paid successor served the image request, nothing else
    // One pin for the whole sequence: step 0's, never re-written.
    const pinEnd = getSessionDwellPinForTests("sonnet", "sess-1998");
    expect(pinEnd?.stepIndex).toBe(0);
    expect(pinEnd?.pinnedAt).toBe(pinBefore!.pinnedAt);
  }, 30_000);

  test("K28: a session that keeps sending images pays ONE refused round-trip per request and never pins the successor (the stated cost)", async () => {
    await spin();
    resetCascade();
    upstreamAnswer.nm = () => quotaWall402();
    upstreamAnswer.s0 = () => vllmImageCap400();
    for (let i = 0; i < 2; i++) {
      const r = await postMessage({
        session: "sess-1998-b",
        contentBlocks: [...images(5), { type: "text", text: "what do these show?" }],
      });
      expect(await responseText(r)).toContain("ok-from-s1");
      // Step 0's ordinary pinch (written by the request's own first resolution,
      // before any skip): the walk skips it, the pin keeps its place.
      expect(getSessionDwellPinForTests("sonnet", "sess-1998-b")?.stepIndex).toBe(0); // RED under k2/k3/k4: step 1
    }
    expect(calls.s0).toBe(2); // one refusal per request, never a token of work
    expect(calls.s1).toBe(2);
    expect(noPinMarkers("sonnet")).toBe(2); // once per request, two requests
    expect(
      markerLog.filter((l) => l.includes("DWELL sonnet") && l.includes("pinned to step 1")).length
    ).toBe(0);
  }, 30_000);

  test("K29 (#2080): a BUSY skip pins nothing — the session leaves the step for the hold without re-paying the wait, then comes back", async () => {
    await spin();
    resetCascade({
      ...cascadeEnv("b0-ep@fake-b0>b1-ep@fake-b1"),
      CLAUDISH_FAILOVER_BUSY_HOLD_MS: "1500",
    });
    process.env.CLAUDISH_FAILOVER_STEP_BUSY_WAIT_MS = "100";
    upstreamAnswer.nm = () => quotaWall402();
    // Call #0 holds b0's single slot until released; later calls answer ok.
    let holderResolve: ((r: Response) => void) | undefined;
    let b0Call = 0;
    upstreamAnswer.b0 = () =>
      b0Call++ === 0
        ? new Promise<Response>((resolve) => {
            holderResolve = resolve;
          })
        : Promise.resolve(okSse("ok-from-b0", "fake-b0"));

    const r1p = postMessage({ session: "sess-hold-1998", content: "hold the slot" });
    await new Promise((r) => setTimeout(r, 400));
    expect(calls.b0).toBe(1);

    const r2 = await postMessage({ session: "sess-busy-1998" });
    expect(await responseText(r2)).toContain("ok-from-b1");
    expect(
      markerLog.filter((l) => l.includes("[Failover] SKIP sonnet[0] reason=busy")).length
    ).toBe(1);
    // The successor holds no pin: the session's own one stayed on step 0.
    expect(getSessionDwellPinForTests("sonnet", "sess-busy-1998")?.stepIndex).toBe(0); // RED under b1/b3: 1
    expect(
      markerLog.filter((l) => l.includes("busy hold — step 0") && l.includes("(#2080)")).length
    ).toBe(1);
    expect(noPinMarkers("sonnet")).toBe(0);

    // The slot is STILL held: the same session's next request is served by the
    // successor at once — no second bounded wait on b0, no second skip line.
    const r3 = await postMessage({ session: "sess-busy-1998" });
    expect(await responseText(r3)).toContain("ok-from-b1");
    expect(
      markerLog.filter((l) => l.includes("[Failover] SKIP sonnet[0] reason=busy")).length
    ).toBe(1); // RED without the hold: 2
    expect(calls.b1).toBe(2);

    // The slot is free again; the hold lapses; the session is back on step 0.
    holderResolve?.(okSse("ok-from-b0", "fake-b0"));
    await responseText(await r1p);
    await new Promise((r) => setTimeout(r, 1600));
    const r4 = await postMessage({ session: "sess-busy-1998" });
    expect(await responseText(r4)).toContain("ok-from-b0"); // RED under b1/b3: ok-from-b1
    expect(calls.b1).toBe(2);
  }, 30_000);

  test("K30: a #681 ROLE-JUMP clears the origin role's media indexes — the sonnet pin at a colliding index holds and renews", async () => {
    await spin();
    // Both roles armed from the start: attempt 0 IS step 0 on each role's walk.
    // The haiku walk keeps a third step behind the context-refusing one: a skip
    // is acted on only for a NON-LAST step (the jump's own precondition).
    resetFailoverForTests({
      CLAUDISH_FAILOVER_HAIKU: "h0-ep@fake-h0>h1-ep@fake-h1>h2-ep@fake-h2",
      CLAUDISH_FAILOVER_SONNET: "s0-ep@fake-s0>s1-ep@fake-s1>s2-ep@fake-s2",
      CLAUDISH_FAILOVER_ACTIVE: "haiku,sonnet",
      // v15 port: the jump's nominal is the modelMap's sonnet entry (passed to
      // spin) — there is no setRoleNominalResolver in the jump predicate here.
    });

    // 1. A healthy sonnet turn pins this session on sonnet[0].
    const r1 = await postMessage({ session: "sess-k30" });
    expect(r1.status).toBe(200);
    expect(await responseText(r1)).toContain("ok-from-s0");
    const pinBefore = getSessionDwellPinForTests("sonnet", "sess-k30");
    expect(pinBefore?.stepIndex).toBe(0);

    // Let the clock move: the sliding-dwell renewal is only observable after it.
    await new Promise((r) => setTimeout(r, 20));

    // 2. Same session, haiku walk, an image request: haiku[0] refuses the
    //    images (media index 0), haiku[1] context-overflows → ROLE-JUMP into
    //    the sonnet cascade, where this session's pin sits at index 0 — the
    //    same index. Sonnet refused nothing here.
    upstreamAnswer.h0 = () => vllmImageCap400();
    upstreamAnswer.h1 = () => vllmContextOverflow400();
    const r2 = await postMessage({
      model: "claude-haiku-5",
      session: "sess-k30",
      contentBlocks: [...images(5), { type: "text", text: "what do these show?" }],
    });
    expect(r2.status).toBe(200);
    expect(await responseText(r2)).toContain("ok-from-s0"); // the pinned sonnet step served

    // Both skips of the haiku walk happened, then the jump — never haiku's last step.
    expect(calls.h0).toBe(1);
    expect(calls.h1).toBe(1);
    expect(calls.h2 ?? 0).toBe(0);
    expect(calls.s0).toBe(2);
    expect(calls.hn ?? 0).toBe(0); // armed: no nominal detour on either role
    expect(markerLog.some((l) => l.includes("[Failover] SKIP haiku[0] reason=media"))).toBe(true);
    expect(markerLog.some((l) => l.includes("ROLE-JUMP sonnet") && l.includes("#681"))).toBe(true);
    expect(noPinMarkers("haiku")).toBeGreaterThanOrEqual(1); // the haiku walk's own line is real

    // The media index is haiku's: the sonnet phase must not inherit it. The
    // state first (the sliding dwell), then the marker: each signal alone goes
    // red without the clear (k6) — sonnet's pinned step would be "kept" without
    // its renewal, under a line for a role that refused nothing.
    const pinAfter = getSessionDwellPinForTests("sonnet", "sess-k30");
    expect(pinAfter?.stepIndex).toBe(0);
    expect(pinAfter!.until).toBeGreaterThan(pinBefore!.until);
    expect(noPinMarkers("sonnet")).toBe(0);
  }, 30_000);
});
