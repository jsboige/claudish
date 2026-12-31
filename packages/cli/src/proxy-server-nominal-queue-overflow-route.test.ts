/**
 * #1651 + #1808 (b) on `replatform/v15` — the role NOMINAL's bounded slot wait
 * (port of #1652), and the overflow that walks it into the cascade's NON-LAST
 * steps, OFF by default (port of #1817).
 *
 * v15 port: main's `proxy-server-step-skip-route.test.ts` does not exist on
 * this base — this file carries main's N1–N5 and O1–O11 under their exact
 * pinned names, plus O12 (this base's token discriminator), on the hermetic
 * harness contract of `proxy-server-media-step-skip-route.test.ts` (a real
 * proxy on a fixed port, a fetch stub answering per endpoint, the sandboxed
 * home's config.json backed up and restored). Two shapes are this base's own
 * and say so at the pin: an upstream 503 keeps its status (no 529 conversion —
 * composed-handler's "WHY 503 AND NOT 529"), and a nominal 1302 stays an
 * annotated 429 (the #1477 patience is the 1302's alone here) — so main's
 * O11, its "the 1302 converts to a busy 529" pin, passes here on the status
 * gate alone; O12 carries the token discriminator on this base (the #654
 * endpoint-budget synth: a real 529 + `busy` with no token). The arming sits
 * ahead of the #654 budget evaluation, so the armed flag is set on every
 * role-nominal attempt — the synth path included (that is what makes O12
 * bite; every other pin is unchanged by the position).
 *
 * One mutant per guard (main's list, each run against this file):
 *  - n1: drop the `?? nominalQueueWaitMs(c)` read in composed-handler ⇒ N1,
 *    N2, N4 red (the nominal waits unbounded, no 529).
 *  - n2: drop the relayed-upstream marker on the nominal 529 ⇒ N1 red.
 *  - n3: drop the `finally` clear around the nominal call ⇒ N4 red (the walk
 *    step inherits the nominal's bound: a second `[NominalQueue]`, a 529).
 *  - n4: drop the `role &&` term of the mark ⇒ N3 red (a role-less caller is
 *    bounded).
 *  - n5: drop the `stepIndex === -1` term of the mark ⇒ N5 red (the LAST
 *    step, which #431 leaves unbounded, is bounded by the nominal's value).
 *  - o1: arm the bound on an unset / `0` knob ⇒ O1 red.
 *  - o2: drop the non-last-servable probe ⇒ O3 red and O6 red.
 *  - o3: drop the at-expiry last-rung withhold ⇒ O4 red.
 *  - o4: drop the walk-switch term of the arming ⇒ O5 red.
 *  - o5: drop the `stepIndex === -1` term at BOTH sites ⇒ O7 red.
 *  - o6: arm the overflow value where both bounds are set (drop the min) ⇒ O8 red.
 *  - o7 (review R1): key both overflow branches on the armed flag alone — drop
 *    the `isNominalQueueExpiry` token ⇒ O9, O10, O11, O12 red.
 *  - o8 (review R1): weaken the token to `reason === "busy"` (529) ⇒ O12 red —
 *    the #654 budget synth's 529 is `busy` with no token (O11 stays green on
 *    this base: the status gate excludes its 1302's 429 first).
 *  - reader strictness: `handlers/shared/step-skip.test.ts` (#1651 / #1808).
 *  - Measured 28/12 on bun 1.4.0: 14 mutants, 14 killed (o2 read against the
 *    non-last probe on both O3 and O6).
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  getSessionDwellPinForTests,
  markStepFailed,
  resetFailoverForTests,
  setRoleNominalResolver,
} from "./fork/failover.js";
import { resetOverflowCapsForTests } from "./handlers/shared/context-overflow.js";
import { createProxyServer } from "./proxy-server.js";
import type { ProxyServer } from "./types.js";

// Distinct range from the other in-process route tests on this base (20125
// dwell-pin, 20135 neverhang, 20145 media step-skip, 20151 capture-bind,
// 20161 machine-nominal, 20301+ notice/rotation).
const PROXY_PORT = 20171;
const UPSTREAM_PORT = 20265;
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
  "ANTHROPIC_AUTH_TOKEN",
  "CLAUDISH_NO_ANTHROPIC",
  "CLAUDISH_FAILOVER_ACTIVE",
  "CLAUDISH_PROXY_KEY",
  "CLAUDISH_PROXY_KEY_PREVIOUS",
  "CLAUDISH_CAPTURE_DIR",
  "CLAUDISH_DEFAULT_PROVIDER",
  // #1651 / #1808 (b) — the two bounds under test: a host value must not leak.
  "CLAUDISH_NOMINAL_QUEUE_WAIT_MS",
  "CLAUDISH_FAILOVER_NOMINAL_OVERFLOW_MS",
  // O12 — the #654 endpoint token budget on the nominal: a host value would
  // refuse the nominal attempts of every other pin.
  "CLAUDISH_ENDPOINT_TOKEN_BUDGET_B0_EP",
  "CLAUDISH_ENDPOINT_BIG_LIMIT_B0_EP",
];
const savedEnv: Record<string, string | undefined> = {};
/** Plus a FULL CLAUDISH_FAILOVER_* wipe: this seat's interactive shells carry
 *  the real cascade env, and the switches under test must start absent. */
let sandboxedFailoverKeys: string[] = [];
let savedFailoverEnv: Record<string, string | undefined> = {};

let activeProxy: ProxyServer | null = null;
const realFetch = globalThis.fetch;
let calls: Record<string, number> = {};
let markerLog: string[] = [];
const realStderrWrite = process.stderr.write.bind(process.stderr);
const realConsoleLog = console.log.bind(console);

/** Every holder this file's `holdFirst` opened, released after each test even
 *  when an assert failed first: a slot left held would saturate the endpoint's
 *  limiter for the NEXT test and turn one red pin into five. */
let holders: Array<() => void> = [];
/** Every client call this file opened: afterEach settles them (bounded) before
 *  the proxy shuts down, so a failed assert never leaves an in-flight fetch
 *  to be reset by the shutdown as an unhandled rejection between tests. */
let inflight: Array<Promise<unknown>> = [];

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

/** Mistral-style quota 402 — arms the role the way the other route tests do. */
function quotaWall402(): Response {
  return new Response(
    JSON.stringify({ detail: "Check your subscription on https://example.invalid/subscription" }),
    { status: 402, headers: { "content-type": "application/json" } }
  );
}

/** The z.ai request-concurrency refusal on the wire (#679/#781): HTTP 429,
 *  `error.code 1302` in the body. This base keeps the upstream status (no
 *  529 conversion) and annotates it `busy; code=1302`. */
function zai1302(message = "Rate limit reached for requests"): Response {
  return new Response(JSON.stringify({ error: { code: "1302", message } }), {
    status: 429,
    headers: { "content-type": "application/json", "retry-after": "1" },
  });
}

/** #1808 (b) review R1 — an UPSTREAM overload, never our queue: HTTP 503
 *  `server_error`, a shape `isOverloadWalkClass` answers to on the nominal. */
function upstreamOverloaded503(): Response {
  return new Response(
    JSON.stringify({ error: { type: "server_error", message: "The server is overloaded" } }),
    { status: 503, headers: { "content-type": "application/json" } }
  );
}

const TWO_STEP = "s0-ep@fake-s0>s1-ep@fake-s1";
const NOMINAL = "b0-ep@fake-b0";

/** The sonnet nominal as the proxy's own resolver injects it from the map —
 *  distinct from every cascade step, the other route tests' convention. */
const SONNET_NOMINAL = "nom-ep@fake-nom";

/** The incident env: a 2-step sonnet cascade, armed from the start; the
 *  NOMINAL is still attempt 0 — a wall on it is what diverts to a step. */
function cascadeEnv(steps: string): Record<string, string> {
  return {
    CLAUDISH_FAILOVER_SONNET: steps,
    CLAUDISH_FAILOVER_AUTO: "1",
    CLAUDISH_FAILOVER_ARM_AFTER: "1",
  };
}

let upstreamAnswer: Record<string, () => Response | Promise<Response>> = {};

/** Re-init with a cascade env and re-inject the nominal resolver (the bare
 *  resetFailoverForTests clears it; the proxy injected its own at startup). */
function resetCascade(env?: Record<string, string>): void {
  resetFailoverForTests(env ?? cascadeEnv(TWO_STEP));
  const nominals: Record<string, string | undefined> = { sonnet: SONNET_NOMINAL };
  setRoleNominalResolver((r) => nominals[r]);
}

/** The #1651 block's shape: the sonnet cascade env exists but is NOT armed
 *  (no AUTO) — attempt 0 is the nominal. */
function nominalOn(nominal: string, steps: string): void {
  resetFailoverForTests({ CLAUDISH_FAILOVER_SONNET: steps });
  setRoleNominalResolver((r) => (r === "sonnet" ? nominal : undefined));
}

/** Call #0 of `tag` holds the single slot until released; later calls answer
 *  ok (a per-call holder would leave EVERY later fetch pending). */
function holdFirst(tag: string): () => void {
  let resolveHeld: ((r: Response) => void) | undefined;
  let n = 0;
  upstreamAnswer[tag] = () =>
    n++ === 0
      ? new Promise<Response>((resolve) => {
          resolveHeld = resolve;
        })
      : Promise.resolve(okSse(`ok-from-${tag}`, `fake-${tag}`));
  const release = () => {
    resolveHeld?.(okSse(`ok-from-${tag}`, `fake-${tag}`));
    resolveHeld = undefined;
  };
  holders.push(release);
  return release;
}

async function postMessage(
  opts: {
    model?: string;
    session?: string;
    content?: string;
    signal?: AbortSignal;
  } = {}
): Promise<Response> {
  const p = realFetch(`http://127.0.0.1:${PROXY_PORT}/v1/messages`, {
    method: "POST",
    signal: opts.signal,
    headers: {
      "Content-Type": "application/json",
      "anthropic-version": "2023-06-01",
      connection: "close",
    },
    body: JSON.stringify({
      model: opts.model ?? "claude-sonnet-5",
      max_tokens: 64,
      stream: false,
      ...(opts.session ? { metadata: { user_id: opts.session } } : {}),
      messages: [{ role: "user", content: opts.content ?? "say hi" }],
    }),
  });
  inflight.push(p);
  void p.catch(() => {});
  return p;
}

async function responseText(r: Response): Promise<string> {
  const body: any = await r.json();
  return (body?.content ?? [])
    .filter((b: any) => b?.type === "text")
    .map((b: any) => b.text)
    .join("");
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const queueLines = () => markerLog.filter((l) => l.includes("[NominalQueue]"));
const overflowLines = () => markerLog.filter((l) => l.includes("[Failover] OVERFLOW"));

/** await `p`, never past `ms` — resolves `"timeout"` instead. A pin whose
 *  bound was not armed would otherwise hang on the unbounded FIFO it asserts. */
async function within<T>(p: Promise<T>, ms: number): Promise<T | "timeout"> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const guard = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), ms);
  });
  try {
    return await Promise.race([p, guard]);
  } finally {
    clearTimeout(timer);
  }
}

beforeEach(() => {
  calls = {};
  markerLog = [];
  upstreamAnswer = {};
  holders = [];
  inflight = [];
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
        "b0-ep": ep("b0", { maxConcurrency: 1 }),
        "s0-ep": ep("s0"),
        "s1-ep": ep("s1"),
        // N4: a second single-slot endpoint, so the nominal and the walk step
        // can BOTH be saturated in one request.
        "q0-ep": ep("q0", { maxConcurrency: 1 }),
      },
    }),
    "utf-8"
  );
  for (const k of SANDBOX_ENV_KEYS) {
    savedEnv[k] = process.env[k];
    delete process.env[k];
  }
  sandboxedFailoverKeys = Object.keys(process.env).filter((k) =>
    k.startsWith("CLAUDISH_FAILOVER_")
  );
  savedFailoverEnv = {};
  for (const k of sandboxedFailoverKeys) {
    savedFailoverEnv[k] = process.env[k];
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
      if (
        line.includes("[Failover]") ||
        line.includes("[StepBusy]") ||
        line.includes("[NominalQueue]") || // #1651
        line.includes("[Overload]")
      ) {
        markerLog.push(line);
      }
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
  for (const release of holders.splice(0)) release();
  // A failed assert may have skipped the awaits: let the released calls land
  // (bounded) before the shutdown resets them as unhandled rejections.
  await Promise.race([Promise.allSettled(inflight.splice(0)), sleep(4000)]);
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
  for (const k of sandboxedFailoverKeys) {
    const v = savedFailoverEnv[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  // A CLAUDISH_FAILOVER_* knob a test SET that the sandbox never captured must
  // not outlive the file (the walk-route harness's own sweep, same reason).
  for (const k of Object.keys(process.env)) {
    if (k.startsWith("CLAUDISH_FAILOVER_") && !(k in savedFailoverEnv)) delete process.env[k];
  }
  resetFailoverForTests();
});

async function spin(map: Record<string, string> = { sonnet: SONNET_NOMINAL }): Promise<void> {
  activeProxy = await createProxyServer(PROXY_PORT, undefined, undefined, false, undefined, map, {
    callerAuth: "network",
    quiet: true,
  });
}

describe("#1651 — the role nominal's slot wait is bounded, the 529 is relayed", () => {
  // AC2 + AC3 (bound ABOVE the walk budget, the deploy shape: 330 s > 300 s).
  test("N1: bound above the walk budget → marked 529 after the bound, `skipped — budget`, no walk, no state", async () => {
    await spin({ sonnet: NOMINAL });
    nominalOn(NOMINAL, "s0-ep@fake-s0>s1-ep@fake-s1");
    process.env.CLAUDISH_NOMINAL_QUEUE_WAIT_MS = "150";
    process.env.CLAUDISH_FAILOVER_WALK_BUDGET_MS = "20";
    const release = holdFirst("b0");

    const r1p = postMessage({ session: "n1-hold", content: "hold the slot" });
    await sleep(400);
    expect(calls.b0).toBe(1);

    const t0 = Date.now();
    const r2 = await postMessage({ session: "n1-wait" });
    const waited = Date.now() - t0;
    expect(r2.status).toBe(529);
    // THE PIN: a relay passes this through (#1213) instead of replaying it on
    // the sidecar's own concurrency.
    expect(r2.headers.get("x-claudish-upstream-error")).toBe("1");
    expect(r2.headers.get("x-claudish-step-skip") ?? "").toContain("busy");
    expect(waited).toBeGreaterThanOrEqual(140);
    expect(waited).toBeLessThan(2000); // the bound, never the holder's lease
    const line = queueLines();
    expect(line.length).toBe(1);
    expect(line[0]).toContain("bound=150ms");
    expect(line[0]).toContain("(#1651)");
    expect(
      markerLog.some((l) => l.includes("WALK sonnet skipped — budget") && l.includes("HTTP 529"))
    ).toBe(true);
    expect(markerLog.some((l) => l.includes("WALK sonnet one-shot"))).toBe(false);
    expect(markerLog.some((l) => l.includes("[StepBusy]"))).toBe(false);
    expect(calls.s0 ?? 0).toBe(0);
    expect(calls.s1 ?? 0).toBe(0);

    // No markFail / wall / arm / step mark: once the slot frees, a fresh
    // session resolves the nominal again and is served by it.
    release();
    await r1p;
    const r3 = await postMessage({ session: "n1-after" });
    expect(r3.status).toBe(200);
    expect(await responseText(r3)).toContain("ok-from-b0");
    expect(calls.b0).toBe(2);
    expect(calls.s0 ?? 0).toBe(0);
  }, 30_000);

  // AC3, second half: a bound BELOW the walk budget walks — today's #299-B.
  test("N2: bound below the walk budget → the #299-B walk serves the turn from the first step", async () => {
    await spin({ sonnet: NOMINAL });
    nominalOn(NOMINAL, "s0-ep@fake-s0>s1-ep@fake-s1");
    process.env.CLAUDISH_NOMINAL_QUEUE_WAIT_MS = "150"; // walk budget: default 300 s
    const release = holdFirst("b0");

    const r1p = postMessage({ session: "n2-hold", content: "hold the slot" });
    await sleep(400);
    expect(calls.b0).toBe(1);

    const r2 = await postMessage({ session: "n2-wait" });
    expect(r2.status).toBe(200);
    expect(await responseText(r2)).toContain("ok-from-s0");
    expect(markerLog.some((l) => l.includes("[NominalQueue]") && l.includes("bound=150ms"))).toBe(
      true
    );
    expect(markerLog.some((l) => l.includes("WALK sonnet one-shot"))).toBe(true);
    expect(markerLog.some((l) => l.includes("WALK sonnet skipped"))).toBe(false);
    expect(calls.s0).toBe(1);
    release();
    await r1p;
  }, 30_000);

  // AC1: unset keeps the FIFO, and the bound is the ROLE nominal's only.
  test("N3: a role-less caller keeps the unbounded FIFO with the bound set; a role nominal with it unset too", async () => {
    await spin({ sonnet: NOMINAL });
    resetFailoverForTests({}); // no cascade — K9's shape
    setRoleNominalResolver(() => undefined);
    process.env.CLAUDISH_NOMINAL_QUEUE_WAIT_MS = "100";
    let release = holdFirst("b0");

    const r1p = postMessage({ model: "b0-ep@fake-b0", content: "hold" });
    await sleep(400);
    expect(calls.b0).toBe(1);
    let r2done = false;
    const r2p = postMessage({ model: "b0-ep@fake-b0", content: "waiter" }).then((r) => {
      r2done = true;
      return r;
    });
    await sleep(400);
    expect(r2done).toBe(false); // still queued: an explicit provider@model has no role
    release();
    expect((await r2p).status).toBe(200);
    await r1p;
    expect(markerLog.some((l) => l.includes("[NominalQueue]"))).toBe(false);

    // Same shape, ROLE nominal, knob unset ⇒ today's FIFO.
    delete process.env.CLAUDISH_NOMINAL_QUEUE_WAIT_MS;
    nominalOn(NOMINAL, "s0-ep@fake-s0>s1-ep@fake-s1");
    calls = {};
    release = holdFirst("b0");
    const r3p = postMessage({ session: "n3-hold", content: "hold" });
    await sleep(400);
    expect(calls.b0).toBe(1);
    let r4done = false;
    const r4p = postMessage({ session: "n3-wait" }).then((r) => {
      r4done = true;
      return r;
    });
    await sleep(400);
    expect(r4done).toBe(false);
    release();
    const r4 = await r4p;
    expect(r4.status).toBe(200);
    expect(await responseText(r4)).toContain("ok-from-b0");
    await r3p;
    expect(markerLog.some((l) => l.includes("[NominalQueue]"))).toBe(false);
    expect(calls.s0 ?? 0).toBe(0);
  }, 30_000);

  // The walk reuses the nominal's Context: the mark must not ride into it.
  test("N4: the walk step is not bounded by the nominal's mark — it waits for its own slot", async () => {
    await spin({ sonnet: "q0-ep@fake-q0" });
    nominalOn("q0-ep@fake-q0", "b0-ep@fake-b0>s1-ep@fake-s1");
    process.env.CLAUDISH_NOMINAL_QUEUE_WAIT_MS = "150"; // below the 300 s budget: it walks
    const releaseB0 = holdFirst("b0");
    const releaseQ0 = holdFirst("q0");

    // Saturate the walk step through a role-less caller (unbounded, no walk).
    const rb = postMessage({ model: "b0-ep@fake-b0", content: "hold b0" });
    // Saturate the nominal through a first sonnet turn.
    const rq = postMessage({ session: "n4-hold", content: "hold q0" });
    await sleep(400);
    expect(calls.b0).toBe(1);
    expect(calls.q0).toBe(1);

    let r2done = false;
    const r2p = postMessage({ session: "n4-wait" }).then((r) => {
      r2done = true;
      return r;
    });
    await sleep(900);
    // The nominal's bound expired once and the walk started; the step is
    // queued behind its holder, unbounded (#431 never marks a walk attempt).
    expect(markerLog.filter((l) => l.includes("[NominalQueue]")).length).toBe(1);
    expect(markerLog.some((l) => l.includes("WALK sonnet one-shot"))).toBe(true);
    expect(r2done).toBe(false);
    releaseB0();
    const r2 = await r2p;
    expect(r2.status).toBe(200);
    expect(await responseText(r2)).toContain("ok-from-b0");
    expect(markerLog.filter((l) => l.includes("[NominalQueue]")).length).toBe(1);
    releaseQ0();
    await rb;
    await rq;
  }, 30_000);

  // AC1: cascade steps keep their #431 budget — here the LAST step, which
  // #431 leaves unbounded, must not borrow the nominal's bound.
  test("N5: the last cascade step keeps its unbounded wait with the nominal bound set", async () => {
    await spin();
    resetCascade(cascadeEnv("b0-ep@fake-b0")); // armed, single step: b0 IS the last step
    process.env.CLAUDISH_NOMINAL_QUEUE_WAIT_MS = "100";
    upstreamAnswer.nm = () => quotaWall402();
    const release = holdFirst("b0");

    const r1p = postMessage({ session: "n5-hold", content: "hold the slot" });
    await sleep(400);
    expect(calls.b0).toBe(1);
    let r2done = false;
    const r2p = postMessage({ session: "n5-wait", content: "waiter" }).then((r) => {
      r2done = true;
      return r;
    });
    await sleep(400);
    expect(r2done).toBe(false); // still queued — no bounded 529 on a step
    expect(markerLog.some((l) => l.includes("[NominalQueue]"))).toBe(false);
    release();
    const r2 = await r2p;
    expect(r2.status).toBe(200);
    expect(await responseText(r2)).toContain("ok-from-b0");
    await r1p;
  }, 30_000);
});

describe("#1808 (b) — a bounded nominal slot wait overflows into the NON-LAST steps", () => {
  // THE DEFAULT — unset, then the explicit `0`: nothing differs from today.
  test("O1: off (unset, then `0`) — the nominal's FIFO wait is unbounded, no 529, no overflow", async () => {
    await spin({ sonnet: NOMINAL });
    nominalOn(NOMINAL, TWO_STEP);
    delete process.env.CLAUDISH_FAILOVER_NOMINAL_OVERFLOW_MS;
    let release = holdFirst("b0");

    const r1p = postMessage({ session: "o1-hold", content: "hold the slot" });
    await sleep(400);
    expect(calls.b0).toBe(1);

    let done = false;
    const r2p = postMessage({ session: "o1-wait" }).then((r) => {
      done = true;
      return r;
    });
    await sleep(500); // past any bound this block arms elsewhere
    expect(done).toBe(false); // still queued: today's unbounded FIFO
    release();
    const r2 = await r2p;
    expect(r2.status).toBe(200);
    expect(await responseText(r2)).toContain("ok-from-b0");
    await r1p;
    expect(queueLines()).toEqual([]);
    expect(overflowLines()).toEqual([]);
    expect(markerLog.some((l) => l.includes("WALK"))).toBe(false);
    expect(calls.s0 ?? 0).toBe(0);

    // The explicit `0` is off too, same shape.
    process.env.CLAUDISH_FAILOVER_NOMINAL_OVERFLOW_MS = "0";
    calls = {};
    release = holdFirst("b0");
    const r3p = postMessage({ session: "o1-hold-b", content: "hold the slot" });
    await sleep(400);
    expect(calls.b0).toBe(1);
    done = false;
    const r4p = postMessage({ session: "o1-wait-b" }).then((r) => {
      done = true;
      return r;
    });
    await sleep(500);
    expect(done).toBe(false);
    release();
    const r4 = await r4p;
    expect(r4.status).toBe(200);
    expect(await responseText(r4)).toContain("ok-from-b0");
    await r3p;
    expect(queueLines()).toEqual([]);
    expect(overflowLines()).toEqual([]);
    expect(calls.s0 ?? 0).toBe(0);
  }, 30_000);

  // THE FEATURE — the bound is paid, then the turn is served by step 0.
  test("O2: on, bound exceeded → served by step 0, one countable OVERFLOW line, no failure state", async () => {
    await spin({ sonnet: NOMINAL });
    nominalOn(NOMINAL, TWO_STEP);
    process.env.CLAUDISH_FAILOVER_NOMINAL_OVERFLOW_MS = "150";
    const release = holdFirst("b0");

    const r1p = postMessage({ session: "o2-hold", content: "hold the slot" });
    await sleep(400);
    expect(calls.b0).toBe(1);

    const t0 = Date.now();
    const r2 = await postMessage({ session: "o2-wait" });
    const waited = Date.now() - t0;
    expect(r2.status).toBe(200);
    expect(await responseText(r2)).toContain("ok-from-s0");
    expect(waited).toBeGreaterThanOrEqual(140);
    expect(waited).toBeLessThan(2000); // the bound, never the holder's lease
    // The handler's line: #1651's mark carried the OVERFLOW bound.
    expect(queueLines().length).toBe(1);
    expect(queueLines()[0]).toContain("bound=150ms");
    // THE PIN — the countable line of the overflow, naming the step.
    const lines = overflowLines();
    expect(lines.length).toBe(1);
    expect(lines[0]).toContain("[Failover] OVERFLOW sonnet");
    expect(lines[0]).toContain("within 150ms");
    expect(lines[0]).toContain("→ s0-ep@fake-s0 (step 0)");
    expect(lines[0]).toContain("no failure state (#1808)");
    // The two populations stay apart: no upstream of ours said "overloaded".
    expect(markerLog.some((l) => l.includes("WALK sonnet one-shot"))).toBe(false);
    expect(markerLog.some((l) => l.includes("STEP-ADVANCE") || l.includes("WALK-MARK"))).toBe(
      false
    );
    expect(calls.s0).toBe(1);
    expect(calls.s1 ?? 0).toBe(0); // never the last rung
    // No dwell pin (the reader answers null for "none"): an overflow writes
    // none, so the very next turn of the SAME session re-probes the nominal —
    // and is served by it once free.
    expect(getSessionDwellPinForTests("sonnet", "o2-wait")).toBeNull();
    release();
    await r1p;
    const r3 = await postMessage({ session: "o2-wait" });
    expect(r3.status).toBe(200);
    expect(await responseText(r3)).toContain("ok-from-b0");
    expect(calls.b0).toBe(2);
    expect(calls.s0).toBe(1);
    expect(calls.s1 ?? 0).toBe(0);
  }, 30_000);

  // NEVER THE LAST RUNG — decided before the wait is paid.
  test("O3: on, but only the LAST step is servable → the bound is not armed: the request waits as today", async () => {
    await spin({ sonnet: NOMINAL });
    nominalOn(NOMINAL, TWO_STEP);
    process.env.CLAUDISH_FAILOVER_NOMINAL_OVERFLOW_MS = "150";
    // The walk's own resolver skips a TTL-failed step: step 0 benched, only
    // step 1 (the PAYG last rung) is servable.
    markStepFailed("sonnet", 0, "o3: step 0 benched");
    const release = holdFirst("b0");

    const r1p = postMessage({ session: "o3-hold", content: "hold the slot" });
    await sleep(400);
    expect(calls.b0).toBe(1);

    let done = false;
    const r2p = postMessage({ session: "o3-wait" }).then((r) => {
      done = true;
      return r;
    });
    await sleep(500); // past the bound that was NOT armed
    expect(done).toBe(false); // still queued on the nominal — no bounded 529
    expect(queueLines()).toEqual([]);
    expect(overflowLines()).toEqual([]);
    release();
    const r2 = await r2p;
    expect(r2.status).toBe(200);
    expect(await responseText(r2)).toContain("ok-from-b0");
    await r1p;
    expect(calls.s1 ?? 0).toBe(0); // PAYG never called
    expect(calls.s0 ?? 0).toBe(0);
  }, 30_000);

  // NEVER THE LAST RUNG — re-decided at expiry (the race).
  test("O4: the race — step 0 stops being servable while the request waits → withheld at expiry; the 529 is the answer, PAYG never called", async () => {
    await spin({ sonnet: NOMINAL });
    nominalOn(NOMINAL, TWO_STEP);
    process.env.CLAUDISH_FAILOVER_NOMINAL_OVERFLOW_MS = "500";
    const release = holdFirst("b0");

    const r1p = postMessage({ session: "o4-hold", content: "hold the slot" });
    await sleep(400);
    expect(calls.b0).toBe(1);

    // Armed (step 0 servable at the probe), THEN step 0 is benched mid-wait.
    const r2p = postMessage({ session: "o4-wait" });
    await sleep(200);
    markStepFailed("sonnet", 0, "o4: step 0 benched while the request waited");
    const raced = await within(r2p, 8000);
    if (raced === "timeout") {
      release();
      await r1p;
      throw new Error(
        "O4: the request never answered — the bound was not armed (the probe ran after the mark?)"
      );
    }
    const r2 = raced;
    expect(r2.status).toBe(529);
    // The nominal's own marked answer: a relay passes it through (#1213).
    expect(r2.headers.get("x-claudish-upstream-error")).toBe("1");
    expect(r2.headers.get("x-claudish-step-skip") ?? "").toContain("busy");
    // Armed: the probe had seen step 0 servable.
    expect(queueLines().length).toBe(1);
    expect(queueLines()[0]).toContain("bound=500ms");
    const lines = overflowLines();
    expect(lines.length).toBe(1);
    expect(lines[0]).toContain("[Failover] OVERFLOW sonnet withheld");
    expect(lines[0]).toContain("only the last rung is servable");
    expect(markerLog.some((l) => l.includes("WALK sonnet one-shot"))).toBe(false);
    expect(calls.s0 ?? 0).toBe(0);
    expect(calls.s1 ?? 0).toBe(0);
    release();
    await r1p;
  }, 30_000);

  // NO OVERFLOW WITHOUT A WALK TO CATCH IT.
  test("O5: on, but the walk is switched off → not armed: the request waits as today", async () => {
    await spin({ sonnet: NOMINAL });
    nominalOn(NOMINAL, TWO_STEP);
    process.env.CLAUDISH_FAILOVER_NOMINAL_OVERFLOW_MS = "150";
    process.env.CLAUDISH_FAILOVER_OVERLOAD_WALK = "0";
    const release = holdFirst("b0");

    const r1p = postMessage({ session: "o5-hold", content: "hold the slot" });
    await sleep(400);
    expect(calls.b0).toBe(1);

    let done = false;
    const r2p = postMessage({ session: "o5-wait" }).then((r) => {
      done = true;
      return r;
    });
    await sleep(500);
    expect(done).toBe(false); // a bound no walk catches would cut this short
    expect(queueLines()).toEqual([]);
    expect(overflowLines()).toEqual([]);
    release();
    const r2 = await r2p;
    expect(r2.status).toBe(200);
    expect(await responseText(r2)).toContain("ok-from-b0");
    await r1p;
  }, 30_000);

  // A cascade of ONE step has no non-last rung to overflow to.
  test("O6: on, but the cascade's only step IS the last → not armed: the request waits as today", async () => {
    await spin({ sonnet: NOMINAL });
    nominalOn(NOMINAL, "s1-ep@fake-s1");
    process.env.CLAUDISH_FAILOVER_NOMINAL_OVERFLOW_MS = "150";
    const release = holdFirst("b0");

    const r1p = postMessage({ session: "o6-hold", content: "hold the slot" });
    await sleep(400);
    expect(calls.b0).toBe(1);

    let done = false;
    const r2p = postMessage({ session: "o6-wait" }).then((r) => {
      done = true;
      return r;
    });
    await sleep(500);
    expect(done).toBe(false);
    expect(queueLines()).toEqual([]);
    expect(overflowLines()).toEqual([]);
    release();
    const r2 = await r2p;
    expect(r2.status).toBe(200);
    expect(await responseText(r2)).toContain("ok-from-b0");
    await r1p;
    expect(calls.s1 ?? 0).toBe(0);
  }, 30_000);

  // THE BOUND IS THE NOMINAL'S ONLY — a cascade step keeps #431's own wait.
  test("O7: a cascade STEP is never bounded by the overflow — it keeps #431's wait (2 s), not the nominal's 150 ms", async () => {
    await spin();
    resetCascade(cascadeEnv("b0-ep@fake-b0>s1-ep@fake-s1")); // armed, two steps
    process.env.CLAUDISH_FAILOVER_NOMINAL_OVERFLOW_MS = "150";
    upstreamAnswer.nm = () => quotaWall402();
    const release = holdFirst("b0");

    const r1p = postMessage({ session: "o7-hold", content: "hold the slot" });
    await sleep(400);
    expect(calls.b0).toBe(1);

    const t0 = Date.now();
    const r2 = await postMessage({ session: "o7-wait", content: "waiter" });
    const waited = Date.now() - t0;
    // #431: a busy NON-LAST step skips forward after ITS bound (2 s default).
    expect(r2.status).toBe(200);
    expect(await responseText(r2)).toContain("ok-from-s1");
    expect(waited).toBeGreaterThanOrEqual(1500); // #431's 2 s, never the overflow's 150 ms
    // The step's own line, never the nominal's.
    expect(markerLog.some((l) => l.includes("[StepBusy]"))).toBe(true);
    expect(queueLines()).toEqual([]);
    expect(overflowLines()).toEqual([]);
    release();
    await r1p;
  }, 30_000);

  // BOTH BOUNDS SET — #1651's promise survives the overflow.
  test("O8: with #1651's bound also set, the TIGHTER of the two is armed", async () => {
    await spin({ sonnet: NOMINAL });
    nominalOn(NOMINAL, TWO_STEP);
    process.env.CLAUDISH_FAILOVER_NOMINAL_OVERFLOW_MS = "150";
    process.env.CLAUDISH_NOMINAL_QUEUE_WAIT_MS = "100";
    const release = holdFirst("b0");

    const r1p = postMessage({ session: "o8-hold", content: "hold the slot" });
    await sleep(400);
    expect(calls.b0).toBe(1);

    const r2 = await postMessage({ session: "o8-wait" });
    expect(r2.status).toBe(200);
    expect(await responseText(r2)).toContain("ok-from-s0");
    expect(queueLines().length).toBe(1);
    expect(queueLines()[0]).toContain("bound=100ms");
    const lines = overflowLines();
    expect(lines.length).toBe(1);
    expect(lines[0]).toContain("within 100ms");
    expect(calls.s0).toBe(1);
    expect(calls.s1 ?? 0).toBe(0);
    release();
    await r1p;
  }, 30_000);

  // REVIEW R1 (CR 7869104022) — THE KNOB BOUNDS OUR QUEUE, NEVER AN UPSTREAM'S
  // OVERLOAD. Pin 1: knob armed, slot FREE, nominal upstream 503 → the
  // ordinary #299-B walk: one `WALK sonnet one-shot` line, zero OVERFLOW
  // lines. Pre-fix this read `OVERFLOW … gave no concurrency slot within
  // 150ms` although no slot was ever waited for, and the WALK population lost
  // the request. v15 shape: the 503 keeps its status (no 529 conversion on
  // this base) and the overload walks at once (no patience to shorten).
  test("O9 (R1): knob armed, slot free, nominal upstream 503 → the ordinary WALK one-shot, zero OVERFLOW lines", async () => {
    await spin({ sonnet: NOMINAL });
    nominalOn(NOMINAL, TWO_STEP);
    process.env.CLAUDISH_FAILOVER_NOMINAL_OVERFLOW_MS = "150";
    upstreamAnswer.b0 = () => upstreamOverloaded503();
    const r = await postMessage({ session: "o9" });
    expect(r.status).toBe(200);
    expect(await responseText(r)).toContain("ok-from-s0");
    expect(calls.b0).toBeGreaterThanOrEqual(1); // called at once on a free slot
    expect(queueLines()).toEqual([]); // no bounded wait ever ran
    expect(overflowLines()).toEqual([]);
    const walk = markerLog.filter((l) => l.includes("WALK sonnet one-shot"));
    expect(walk.length).toBe(1);
    expect(walk[0]).toContain("HTTP 503"); // v15 keeps the upstream status
    expect(walk[0]).toContain("→ s0-ep@fake-s0 (step 0)");
    expect(calls.s0).toBe(1);
    expect(calls.s1 ?? 0).toBe(0); // never the last rung
  }, 30_000);

  // Pin 2: knob armed, the ONLY servable rung at walk time is the last one
  // (step 0 benched inside the nominal's upstream answer — AFTER the arming
  // probe had seen it servable), nominal upstream 503 → the last rung serves
  // (200), exactly as with the knob unset. Pre-fix the withheld branch fired
  // on the armed flag alone: 529, s1 never called.
  test("O10 (R1): knob armed, only the last rung servable at walk time, nominal upstream 503 → the last rung serves, as with the knob unset", async () => {
    await spin({ sonnet: NOMINAL });
    const benchOnNominal = () => {
      markStepFailed("sonnet", 0, "o10: step 0 benched inside the nominal's upstream answer");
      return upstreamOverloaded503();
    };
    // Control — the knob unset: the #299-B walk serves the last rung.
    nominalOn(NOMINAL, TWO_STEP);
    upstreamAnswer.b0 = benchOnNominal;
    const ctl = await postMessage({ session: "o10-control" });
    expect(ctl.status).toBe(200);
    expect(await responseText(ctl)).toContain("ok-from-s1");
    expect(calls.s0 ?? 0).toBe(0);
    expect(calls.s1).toBe(1);
    expect(overflowLines()).toEqual([]);

    // Knob armed: fresh role state (step 0 servable at the arming probe),
    // then the nominal's own upstream answer benches it.
    calls = {};
    markerLog = [];
    nominalOn(NOMINAL, TWO_STEP);
    process.env.CLAUDISH_FAILOVER_NOMINAL_OVERFLOW_MS = "150";
    upstreamAnswer.b0 = benchOnNominal;
    const r = await postMessage({ session: "o10-armed" });
    expect(r.status).toBe(200);
    expect(await responseText(r)).toContain("ok-from-s1");
    expect(calls.s0 ?? 0).toBe(0);
    expect(calls.s1).toBe(1);
    expect(overflowLines()).toEqual([]);
    const walk = markerLog.filter((l) => l.includes("WALK sonnet one-shot"));
    expect(walk.length).toBe(1);
    expect(walk[0]).toContain("→ s1-ep@fake-s1 (step 1)");
  }, 30_000);

  // REVIEW R1 — a nominal upstream 1302 is NOT our queue: on this base it
  // stays an annotated 429 (`busy; code=1302`) where main converts it to a
  // busy 529; either way the overflow branches never fire. The pin that
  // DISCRIMINATES the token on this base is O12 (the #654 budget synth, a
  // real 529 + busy without the token).
  test("O11 (R1): knob armed, nominal upstream 1302 → WALK one-shot, zero OVERFLOW lines (busy is shared)", async () => {
    await spin({ sonnet: NOMINAL });
    nominalOn(NOMINAL, TWO_STEP);
    process.env.CLAUDISH_FAILOVER_NOMINAL_OVERFLOW_MS = "150";
    upstreamAnswer.b0 = () =>
      zai1302("Your account has reached its rate limit (concurrency/RPM). Please try again later.");
    const r = await postMessage({ session: "o11" });
    expect(r.status).toBe(200);
    expect(await responseText(r)).toContain("ok-from-s0");
    expect(queueLines()).toEqual([]); // no bounded wait ever ran
    expect(overflowLines()).toEqual([]);
    const walk = markerLog.filter((l) => l.includes("WALK sonnet one-shot"));
    expect(walk.length).toBe(1);
    expect(walk[0]).toContain("→ s0-ep@fake-s0 (step 0)");
    expect(calls.b0).toBe(1);
    expect(calls.s0).toBe(1);
    expect(calls.s1 ?? 0).toBe(0);
  }, 30_000);

  // REVIEW R1 — THE TOKEN IS THE DISCRIMINATOR ON THIS BASE. The #654
  // endpoint token budget refuses the nominal attempt with a real 529 carrying
  // `x-claudish-step-skip: busy; …` and NO token (the same wire the #1651
  // queue answers) — the reason `busy` is shared. With the knob armed, the
  // response must still read as the ordinary budget diversion: the WALK
  // one-shot line, zero OVERFLOW lines. Pre-fix the weakened token
  // (`reason === "busy"`) logged OVERFLOW here.
  test("O12 (R1): knob armed, nominal answers the #654 budget synth 529 (busy, no token) → WALK one-shot, zero OVERFLOW lines", async () => {
    await spin({ sonnet: NOMINAL });
    nominalOn(NOMINAL, TWO_STEP);
    process.env.CLAUDISH_FAILOVER_NOMINAL_OVERFLOW_MS = "150";
    // Every request to b0-ep is over its 1-token in-flight budget: the
    // nominal attempt is refused BEFORE any upstream call (budget synth).
    process.env.CLAUDISH_ENDPOINT_TOKEN_BUDGET_B0_EP = "1";
    const r = await postMessage({ session: "o12" });
    expect(r.status).toBe(200);
    expect(await responseText(r)).toContain("ok-from-s0");
    expect(calls.b0 ?? 0).toBe(0); // the engine never saw the refused attempt
    expect(queueLines()).toEqual([]); // no bounded wait ever ran
    expect(overflowLines()).toEqual([]);
    expect(markerLog.some((l) => l.includes("budget-skip nominal"))).toBe(true);
    const walk = markerLog.filter((l) => l.includes("WALK sonnet one-shot"));
    expect(walk.length).toBe(1);
    expect(walk[0]).toContain("HTTP 529 on nominal");
    expect(walk[0]).toContain("→ s0-ep@fake-s0 (step 0)");
    expect(calls.s0).toBe(1);
    expect(calls.s1 ?? 0).toBe(0);
  }, 30_000);
});
