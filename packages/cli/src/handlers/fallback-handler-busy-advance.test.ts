/**
 * #1973 — the plain route (FallbackHandler) bounds a NON-LAST candidate's
 * concurrency wait and advances on the queue's own `busy` answer, WITHOUT
 * moving `lastSuccessIndex`.
 *
 * Today the route is the local engine first (OLLAMA / LM Studio), then GLM,
 * then DeepSeek. A request that finds the engine full waits in an UNBOUNDED
 * FIFO: the first-event watchdog never sees it, and the turn hangs. The #431
 * machinery already bounds a CASCADE STEP's wait (`markCascadeStepAttempt`,
 * `buildBusySkipResponse`, the `x-claudish-step-skip: busy` wire); this lot
 * extends exactly that bound to the plain route, and nothing else:
 *
 *   P1  first candidate full, second free → the SECOND serves, and the client
 *       never sees a `busy` answer nor the step-skip header;
 *   P2  a slot frees BEFORE the bound → the FIRST candidate serves (the bound
 *       is a ceiling, never a demotion);
 *   P3  EVERY candidate full → the LAST keeps today's unbounded FIFO — no
 *       bound, no error, no advance;
 *   P4  a busy advance leaves `lastSuccessIndex` on the FIRST candidate — the
 *       pin that matters most: the index is sticky, and moving it on a busy
 *       minute would silently leave the local engine for good.
 *
 * Plus the kill switch: `CLAUDISH_FAILOVER_STEP_SKIP=0` (the #431 switch,
 * read per request) restores the unbounded FIFO on every candidate.
 *
 * Stub transports only — never `Bun.serve` (#604): each candidate is a
 * ModelHandler whose `handle` waits on a real `ConcurrencyLimiter`, then
 * answers the very 529 `ComposedHandler.buildBusySkipResponse` answers when
 * the bounded wait expires (`StepBusyError` → 529 + skip header). The last
 * candidate of P3 waits on a bare promise with NO limiter involvement, which
 * is what an unbounded wait is: nothing ever tells it to stop.
 *
 * The #1979 review pins (R1/R2/P5, bottom of this file) instead drive the
 * REAL `ComposedHandler` over `installStubFetch` (#604): a provider's 1302
 * refusal must keep its patient backoff (not become a busy advance), and the
 * LAST attempt must keep the outer cascade step's bound.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import type { ProviderTransport } from "../providers/transport/types.js";
import { installStubFetch } from "../test-support/stub-fetch.js";
import { ComposedHandler } from "./composed-handler.js";
import { FallbackHandler } from "./fallback-handler.js";
import { wrapAnthropicError } from "./shared/anthropic-error.js";
import { ConcurrencyLimiter, StepBusyError } from "./shared/concurrency-limiter.js";
import {
  STEP_SKIP_HEADER,
  cascadeStepBusyWaitMs,
  encodeStepSkipHeader,
  markCascadeStepAttempt,
  readStepSkip,
} from "./shared/step-skip.js";
import type { ModelHandler } from "./types.js";

// Capture isolation (same lesson as composed-handler-error.test.ts): a seat's
// ambient ops-shell env points CLAUDISH_CAPTURE_DIR at the REAL capture dir —
// never let a test write there.
let capDir: string;
let prevCapture: string | undefined;
let prevStepSkip: string | undefined;
let prevBusyWait: string | undefined;

beforeEach(() => {
  capDir = mkdtempSync(join(tmpdir(), "claudish-fhba-"));
  prevCapture = process.env.CLAUDISH_CAPTURE_DIR;
  process.env.CLAUDISH_CAPTURE_DIR = capDir;
  prevStepSkip = process.env.CLAUDISH_FAILOVER_STEP_SKIP;
  prevBusyWait = process.env.CLAUDISH_FAILOVER_STEP_BUSY_WAIT_MS;
  Reflect.deleteProperty(process.env, "CLAUDISH_FAILOVER_STEP_SKIP");
  // A short bound so a full candidate yields in tens of milliseconds, not seconds.
  process.env.CLAUDISH_FAILOVER_STEP_BUSY_WAIT_MS = "50";
});

afterEach(() => {
  if (prevCapture === undefined) Reflect.deleteProperty(process.env, "CLAUDISH_CAPTURE_DIR");
  else process.env.CLAUDISH_CAPTURE_DIR = prevCapture;
  if (prevStepSkip === undefined)
    Reflect.deleteProperty(process.env, "CLAUDISH_FAILOVER_STEP_SKIP");
  else process.env.CLAUDISH_FAILOVER_STEP_SKIP = prevStepSkip;
  if (prevBusyWait === undefined)
    Reflect.deleteProperty(process.env, "CLAUDISH_FAILOVER_STEP_BUSY_WAIT_MS");
  else process.env.CLAUDISH_FAILOVER_STEP_BUSY_WAIT_MS = prevBusyWait;
  try {
    rmSync(capDir, { recursive: true, force: true });
  } catch {
    // best-effort scratch cleanup
  }
});

const PAYLOAD = { model: "local-model" };

function okResponse(text: string): Response {
  return new Response(JSON.stringify({ type: "message", content: [{ type: "text", text }] }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

/** The exact 529 `ComposedHandler.buildBusySkipResponse` answers on a StepBusyError. */
function busySkipResponse(label: string, waitedMs: number): Response {
  const response = new Response(
    JSON.stringify(
      wrapAnthropicError(
        529,
        `${label} busy — no concurrency slot within the bounded wait (${waitedMs}ms)`,
        "overloaded_error"
      )
    ),
    { status: 529, headers: { "Content-Type": "application/json" } }
  );
  response.headers.set("Retry-After", "2");
  response.headers.set(
    STEP_SKIP_HEADER,
    encodeStepSkipHeader("busy", `wait=${waitedMs}ms label=${label}`)
  );
  return response;
}

/**
 * A candidate that behaves like ComposedHandler on a saturated endpoint: the
 * FIRST call holds the limiter's only slot until released; later calls wait
 * for a slot bounded by the request-scoped budget (or unbounded when the
 * budget is 0/absent), then answer ok — and a budget expiry answers the very
 * 529 a real ComposedHandler would.
 */
function limitedCandidate(opts: {
  label: string;
  serveText: string;
  onHold: () => void;
}): { handler: ModelHandler; release: () => void } {
  const limiter = new ConcurrencyLimiter(1, opts.label);
  let releaseHold: (() => void) | undefined;
  let call = 0;
  const handler: ModelHandler = {
    handle: async (c: any) => {
      const n = call++;
      // The bound the route marked on THIS attempt, exactly as the transport reads it.
      const budget = cascadeStepBusyWaitMs(c as object);
      if (n === 0) {
        opts.onHold();
        await limiter.run(async () => {
          await new Promise<void>((resolve) => {
            releaseHold = resolve;
          });
          return okResponse(opts.serveText);
        }, 0);
        return okResponse(opts.serveText);
      }
      try {
        return await limiter.run(async () => okResponse(opts.serveText), budget);
      } catch (err) {
        if (err instanceof StepBusyError) return busySkipResponse(err.label, err.waitedMs);
        throw err;
      }
    },
    shutdown: async () => {},
  };
  return { handler, release: () => releaseHold?.() };
}

/**
 * Rejects after `ms` with a message naming `what` — the guard a wait that must
 * not reach the test timeout races against. The timer is unref'd: a guard the
 * request has beaten must not hold the process open.
 */
function within(ms: number, what: string): Promise<never> {
  return new Promise((_, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`${what} was not answered within ${ms}ms`)),
      ms
    );
    (timer as { unref?: () => void }).unref?.();
  });
}

function stderrSpy(): { lines: string[]; restore: () => void } {
  const lines: string[] = [];
  const realWrite = process.stderr.write.bind(process.stderr);
  const spy = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
    const text = typeof chunk === "string" ? chunk : String(chunk);
    for (const line of text.split("\n")) if (line.includes("[Fallback]")) lines.push(line);
    return (realWrite as (...a: unknown[]) => boolean)(chunk, ...rest);
  }) as typeof process.stderr.write;
  process.stderr.write = spy;
  return {
    lines,
    restore: () => {
      process.stderr.write = realWrite;
    },
  };
}

describe("#1973 — the plain route bounds a non-last candidate's busy wait", () => {
  test("P1: first full, second free → the second serves, no busy answer and no skip header reach the client", async () => {
    let held = 0;
    const first = limitedCandidate({
      label: "local",
      serveText: "from-local",
      onHold: () => {
        held += 1;
      },
    });
    let secondCalls = 0;
    const second: ModelHandler = {
      handle: async () => {
        secondCalls += 1;
        return okResponse("from-glm");
      },
      shutdown: async () => {},
    };
    const fh = new FallbackHandler([
      { name: "local", handler: first.handler },
      { name: "glm", handler: second },
    ]);
    const app = new Hono();
    app.post("/x", (c) => fh.handle(c, PAYLOAD));

    // Call 1 takes the local engine's only slot and holds it — until this
    // test releases it, in its `finally`. NOT by a release timer: one would be
    // registered BEFORE the bounded wait's own 50 ms timer, and the test would
    // then rest on a stalled loop running two expired timers in deadline order.
    const holdPromise = app.request("/x", { method: "POST" });
    try {
      await new Promise((r) => setTimeout(r, 60));
      expect(held).toBe(1);

      // Call 2 finds the local engine full: bounded wait, then the successor.
      // WITHOUT the advance it waits for the holder, which is not released
      // while the test runs: the guard answers in its place (a clean red,
      // never a hang to the test timeout).
      const r2 = await Promise.race([
        app.request("/x", { method: "POST" }),
        within(3_000, "call 2"),
      ]);
      expect(r2.status).toBe(200);
      expect(await r2.text()).toContain("from-glm");
      expect(secondCalls).toBe(1);
      // THE WIRE PIN: the client never sees the busy answer nor its header.
      expect(r2.headers.get(STEP_SKIP_HEADER)).toBeNull();
      expect(readStepSkip(r2)).toBeNull();
    } finally {
      first.release();
      await holdPromise;
    }
  }, 10_000);

  test("P2: a slot frees BEFORE the bound → the FIRST candidate serves (the bound is a ceiling, never a demotion)", async () => {
    let held = 0;
    const first = limitedCandidate({
      label: "local",
      serveText: "from-local",
      onHold: () => {
        held += 1;
      },
    });
    let secondCalls = 0;
    const second: ModelHandler = {
      handle: async () => {
        secondCalls += 1;
        return okResponse("from-glm");
      },
      shutdown: async () => {},
    };
    const fh = new FallbackHandler([
      { name: "local", handler: first.handler },
      { name: "glm", handler: second },
    ]);
    const app = new Hono();
    app.post("/x", (c) => fh.handle(c, PAYLOAD));

    const holdPromise = app.request("/x", { method: "POST" });
    await new Promise((r) => setTimeout(r, 60));
    expect(held).toBe(1);
    // Free the slot after 10 ms — well inside the 50 ms bound.
    setTimeout(() => first.release(), 10);

    const r2 = await app.request("/x", { method: "POST" });
    expect(r2.status).toBe(200);
    expect(await r2.text()).toContain("from-local");
    expect(secondCalls).toBe(0);
    await holdPromise;
  }, 10_000);

  test("P3: EVERY candidate full → the LAST keeps today's unbounded FIFO — no bound, no error", async () => {
    let firstHeld = 0;
    let lastHeld = 0;
    // BOTH candidates are real limited candidates, each saturated by its own
    // holder. The last candidate's slot frees at 150 ms — well AFTER the 50 ms
    // bound a NON-LAST candidate expires on. The last candidate must WAIT OUT
    // that 150 ms (unbounded FIFO) and serve; if the route bounded the LAST
    // candidate it would answer a 529 at the 50 ms bound instead.
    const first = limitedCandidate({
      label: "local",
      serveText: "from-local",
      onHold: () => {
        firstHeld += 1;
      },
    });
    const last = limitedCandidate({
      label: "glm",
      serveText: "from-glm",
      onHold: () => {
        lastHeld += 1;
      },
    });
    const fh = new FallbackHandler([
      { name: "local", handler: first.handler },
      { name: "glm", handler: last.handler },
    ]);
    const app = new Hono();
    app.post("/x", (c) => fh.handle(c, PAYLOAD));

    // Two holders saturate both endpoints.
    const firstHold = app.request("/x", { method: "POST" }); // takes local's slot
    await new Promise((r) => setTimeout(r, 60));
    expect(firstHeld).toBe(1);
    // The second request advances past the full local engine and reaches the
    // last candidate — which takes the last slot and holds it (its first call).
    // A third request then finds EVERY candidate full.
    const secondReq = app.request("/x", { method: "POST" });
    await new Promise((r) => setTimeout(r, 120)); // local bound (50) + reach last
    // Free the local holder only at the very end; free the LAST holder at 150
    // ms past now so the third request waits out a >50ms spell on the last.
    setTimeout(() => last.release(), 150);

    const t0 = Date.now();
    const r3 = await app.request("/x", { method: "POST" });
    const waited = Date.now() - t0;
    expect(r3.status).toBe(200);
    expect(await r3.text()).toContain("from-glm");
    // THE PIN: the last candidate was NOT bounded — r3 waited out the 150 ms
    // spell on the last slot (no 529 at the 50 ms bound).
    expect(waited).toBeGreaterThanOrEqual(100);
    expect(lastHeld).toBe(1); // the last endpoint was saturated by exactly its holder

    first.release();
    await Promise.all([firstHold, secondReq]);
  }, 10_000);

  test("P4: a busy advance leaves lastSuccessIndex on the FIRST candidate — the next request tries the local engine first", async () => {
    let held = 0;
    let localCalls = 0;
    const base = limitedCandidate({
      label: "local",
      serveText: "from-local",
      onHold: () => {
        held += 1;
      },
    });
    const localCounter: ModelHandler = {
      handle: async (c: any, p: any) => {
        localCalls += 1;
        return base.handler.handle(c, p);
      },
      shutdown: async () => {},
    };
    let glmCalls = 0;
    const glm: ModelHandler = {
      handle: async () => {
        glmCalls += 1;
        return okResponse("from-glm");
      },
      shutdown: async () => {},
    };
    const fh = new FallbackHandler([
      { name: "local", handler: localCounter },
      { name: "glm", handler: glm },
    ]);
    const app = new Hono();
    app.post("/x", (c) => fh.handle(c, PAYLOAD));

    const holdPromise = app.request("/x", { method: "POST" });
    await new Promise((r) => setTimeout(r, 60));
    expect(held).toBe(1);
    // The holder keeps the local engine full through BOTH the busy minute and
    // the verification request, and is released only at the very end. This is
    // what makes the pin discriminating: a holder released earlier would, on
    // completion, re-credit the local engine (lastSuccessIndex=0) and MASK a
    // wrongful GLM credit — the failure mode this lot's review caught.

    // Busy minute: local full, GLM serves. lastSuccessIndex must NOT move.
    const r2 = await app.request("/x", { method: "POST" });
    expect(await r2.text()).toContain("from-glm");
    expect(localCalls).toBe(2); // the held call + the busy-advanced call
    expect(glmCalls).toBe(1);

    // THE PIN: with the local engine STILL full, the next request must try it
    // FIRST again (a second busy advance), not jump straight to GLM. If the
    // busy advance had credited GLM, lastSuccessIndex would point at GLM and
    // this request would go straight there — localCalls stays 2, no second
    // advance, and the assertions below fail.
    const r3 = await app.request("/x", { method: "POST" });
    expect(await r3.text()).toContain("from-glm"); // local still full → advances again
    expect(localCalls).toBe(3); // the local engine WAS tried first again
    expect(glmCalls).toBe(2); // GLM served both overflow requests

    base.release();
    await holdPromise;
  }, 10_000);

  test("kill switch: CLAUDISH_FAILOVER_STEP_SKIP=0 restores the unbounded FIFO on every candidate", async () => {
    process.env.CLAUDISH_FAILOVER_STEP_SKIP = "0";
    let held = 0;
    const first = limitedCandidate({
      label: "local",
      serveText: "from-local",
      onHold: () => {
        held += 1;
      },
    });
    let secondCalls = 0;
    const second: ModelHandler = {
      handle: async () => {
        secondCalls += 1;
        return okResponse("from-glm");
      },
      shutdown: async () => {},
    };
    const fh = new FallbackHandler([
      { name: "local", handler: first.handler },
      { name: "glm", handler: second },
    ]);
    const app = new Hono();
    app.post("/x", (c) => fh.handle(c, PAYLOAD));

    const holdPromise = app.request("/x", { method: "POST" });
    await new Promise((r) => setTimeout(r, 60));
    expect(held).toBe(1);
    // Free the slot after 120 ms — past the 50 ms bound a live skip would use.
    setTimeout(() => first.release(), 120);

    const r2 = await app.request("/x", { method: "POST" });
    expect(r2.status).toBe(200);
    // With the switch off there is no busy advance: the first candidate WAITS
    // and serves, the successor is never tried.
    expect(await r2.text()).toContain("from-local");
    expect(secondCalls).toBe(0);
    await holdPromise;
  }, 10_000);

  test("one countable console line per advance, naming the endpoint and the waited time", async () => {
    const spy = stderrSpy();
    let held = 0;
    const first = limitedCandidate({
      label: "local",
      serveText: "from-local",
      onHold: () => {
        held += 1;
      },
    });
    const second: ModelHandler = {
      handle: async () => okResponse("from-glm"),
      shutdown: async () => {},
    };
    const fh = new FallbackHandler([
      { name: "local", handler: first.handler },
      { name: "glm", handler: second },
    ]);
    const app = new Hono();
    app.post("/x", (c) => fh.handle(c, PAYLOAD));

    // Call 1 takes the local engine's only slot and holds it — until the
    // `finally` releases it.
    //
    // This test used to free the holder with a 300 ms timer, as P1 did, and
    // was reported unstable on another seat (2 reds in ~30 passes, bun 1.4.x;
    // not reproduced here in 40). A release timer is registered BEFORE the
    // bounded wait's own 50 ms timer: the test rested on a stalled loop
    // running two expired timers in deadline order, and a loop stalled past
    // both deadlines that ran the release first freed the slot to call 2 —
    // no busy answer, no advance line. The holder is now released by the test
    // itself, so no order of timers can change the outcome.
    const holdPromise = app.request("/x", { method: "POST" });
    try {
      await new Promise((r) => setTimeout(r, 60));
      expect(held).toBe(1);
      // Call 2 finds the local engine full and advances at the bound: the
      // line is emitted there. WITHOUT the advance call 2 waits for the
      // holder, which is not released while the test runs: the guard answers
      // in its place (a clean red).
      const r2 = await Promise.race([
        app.request("/x", { method: "POST" }),
        within(3_000, "call 2"),
      ]);
      expect(r2.status).toBe(200);

      const advances = spy.lines.filter(
        (l) => l.includes("busy") && l.includes("local") && l.includes("advanc")
      );
      expect(advances.length).toBe(1);
      expect(advances[0]).toContain("wait="); // the waited time, from the skip detail
    } finally {
      first.release();
      await holdPromise;
      spy.restore();
    }
  }, 10_000);

  test("P6: a `busy` skip WITHOUT a wait= token (the #654 endpoint-budget shape) keeps today's path — surfaced as-is, successor never called", async () => {
    let firstCalls = 0;
    // The #654 budget synth: HTTP 529 + `x-claudish-step-skip: busy; est=… sum=… big=…`, NO wait=.
    const budgetBusy: ModelHandler = {
      handle: async () => {
        firstCalls += 1;
        const r = new Response(
          JSON.stringify(
            wrapAnthropicError(
              529,
              "vllm busy — in-flight token budget exceeded (est=900 sum=1800 big=1/1)",
              "overloaded_error"
            )
          ),
          { status: 529, headers: { "Content-Type": "application/json", "Retry-After": "2" } }
        );
        r.headers.set(STEP_SKIP_HEADER, encodeStepSkipHeader("busy", "est=900 sum=1800 big=1/1"));
        return r;
      },
      shutdown: async () => {},
    };
    let secondCalls = 0;
    const second: ModelHandler = {
      handle: async () => {
        secondCalls += 1;
        return okResponse("from-glm");
      },
      shutdown: async () => {},
    };
    const fh = new FallbackHandler([
      { name: "local", handler: budgetBusy },
      { name: "glm", handler: second },
    ]);
    const app = new Hono();
    app.post("/x", (c) => fh.handle(c, PAYLOAD));

    const r1 = await app.request("/x", { method: "POST" });
    // Today's path on this base: a 529 that is NOT a queue expiry is not
    // retryable at the chain level — the response is returned as-is and the
    // successor is never called.
    expect(r1.status).toBe(529);
    expect(firstCalls).toBe(1);
    expect(secondCalls).toBe(0);

    // THE PIN: a predicate widened to any `reason === "busy"` would treat it as
    // a busy advance and serve from the successor (secondCalls 1, status 200).
    const r2 = await app.request("/x", { method: "POST" });
    expect(r2.status).toBe(529);
    expect(firstCalls).toBe(2);
    expect(secondCalls).toBe(0);
  }, 10_000);
});

// ── #1979 review pins: a provider's own refusal keeps its path ────────────────
//
// The review measured on main that arming the #679 step-eligibility mark on the
// plain route made a z.ai 1302 concurrency refusal skip ComposedHandler's ~5 min
// patient backoff and come back as a `busy` skip — so the route advanced on the
// provider's rate limit. These pins drive the REAL ComposedHandler over a stub
// fetch: the first candidate answers HTTP 429 `error.code 1302` once, then 200.
//
// This base has no patient backoff (#1112): a 1302 is answered with its upstream
// 429 wearing `busy; code=1302` and walks today's retryable path. The pin is the
// same either way — the 1302 is NOT a queue expiry, so the successor's success
// stays credited exactly as before this lot.

const FIRST_URL = "http://plain-first.test/v1/chat/completions";
const SECOND_URL = "http://plain-second.test/v1/chat/completions";

function fakeOpenAiTransport(url: string, name: string): ProviderTransport {
  return {
    name,
    displayName: name,
    streamFormat: "openai-sse",
    getEndpoint: () => url,
    getHeaders: async () => ({}),
  } as unknown as ProviderTransport;
}

function realComposed(url: string, name: string): ComposedHandler {
  return new ComposedHandler(fakeOpenAiTransport(url, name), "test-model", "test-model", 8464, {});
}

/** The z.ai plan's request-concurrency refusal (#679): HTTP 429, error.code 1302. */
function refusal1302(): Response {
  return new Response(
    JSON.stringify({ error: { code: 1302, message: "Rate limit reached for requests" } }),
    { status: 429, headers: { "content-type": "application/json" } }
  );
}

/** A 200 openai-sse answer the buffered (stream:false) collector turns into a message. */
function okStream(text: string): Response {
  return new Response(
    `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\ndata: [DONE]\n\n`,
    { status: 200, headers: { "content-type": "text/event-stream" } }
  );
}

describe("#1979 review pins — a provider's 1302 refusal keeps its own path (real ComposedHandler)", () => {
  let restoreFetch: (() => void) | null = null;

  afterEach(() => {
    restoreFetch?.();
    restoreFetch = null;
  });

  /** The review's bench: the first candidate answers 1302 once, then 200. */
  function bench(): { app: Hono; calls: () => { first: number; second: number } } {
    let firstCalls = 0;
    let secondCalls = 0;
    restoreFetch = installStubFetch((req) => {
      if (req.url.startsWith(FIRST_URL)) {
        firstCalls += 1;
        return firstCalls === 1 ? refusal1302() : okStream("from-first");
      }
      if (req.url.startsWith(SECOND_URL)) {
        secondCalls += 1;
        return okStream("from-second");
      }
      return new Response("{}", { status: 500 });
    });
    const fh = new FallbackHandler([
      { name: "glm", handler: realComposed(FIRST_URL, "glm") },
      { name: "openrouter", handler: realComposed(SECOND_URL, "openrouter") },
    ]);
    const app = new Hono();
    app.post("/x", (c) => fh.handle(c, PAYLOAD));
    return { app, calls: () => ({ first: firstCalls, second: secondCalls }) };
  }

  test("R1: a 1302 once on the first candidate keeps today's retryable path — never a queue expiry, and the successor is credited", async () => {
    const { app, calls } = bench();
    const r1 = await app.request("/x", { method: "POST" });
    expect(r1.status).toBe(200);
    expect(await r1.text()).toContain("from-second"); // the 429 walk, as before this lot
    expect(calls().first).toBe(1); // one upstream call: this base has no 1302 backoff
    expect(calls().second).toBe(1);
    // THE PIN: the successor's success IS credited (today's path). A busy
    // predicate widened to any `reason === "busy"` would have set busyAdvanced,
    // kept lastSuccessIndex on the first candidate, and called it again here.
    const r2 = await app.request("/x", { method: "POST" });
    expect(await r2.text()).toContain("from-second");
    expect(calls().first).toBe(1);
    expect(calls().second).toBe(2);
  }, 10_000);

  test("P5: the LAST attempt keeps the OUTER caller's bound (a bare-name cascade step) — never cleared to 0", async () => {
    const budgets: number[] = [];
    const record = (answer: () => Response): ModelHandler => ({
      handle: async (c: any) => {
        budgets.push(cascadeStepBusyWaitMs(c as object) ?? -1);
        return answer();
      },
      shutdown: async () => {},
    });
    const fh = new FallbackHandler([
      {
        name: "first",
        handler: record(
          () =>
            new Response(
              JSON.stringify(wrapAnthropicError(503, "unavailable", "overloaded_error")),
              { status: 503, headers: { "Content-Type": "application/json" } }
            )
        ),
      },
      { name: "last", handler: record(() => okResponse("from-last")) },
    ]);
    const OUTER = 1234;
    const app = new Hono();
    app.post("/x", (c) => {
      markCascadeStepAttempt(c as unknown as object, OUTER);
      return fh.handle(c, PAYLOAD);
    });
    const r = await app.request("/x", { method: "POST" });
    expect(r.status).toBe(200);
    // first attempt: this route's own non-last bound (50 ms from the env);
    // last attempt: the OUTER cascade step's bound, not 0.
    expect(budgets[0]).toBe(50);
    expect(budgets[1]).toBe(OUTER);
  }, 10_000);
});

// ── #1980 review follow-up: the `finally` restores the OUTER caller's bound ──
//
// P5 reads the bound DURING the last attempt. These read it AFTER the route
// returned: a cascade step that calls this route marks its own bound on the
// request, and must find it intact whatever happened inside —
//
//   F1  a non-last candidate serves (the common case);
//   F2  a non-last candidate throws;
//   F3  every candidate fails (the after-loop path).

describe("#1973 follow-up — the route leaves an OUTER caller's bound in place", () => {
  const OUTER = 1234;

  function bench(candidates: ModelHandler[]) {
    const fh = new FallbackHandler(candidates.map((handler, i) => ({ name: `c${i}`, handler })));
    const seen: { after?: number } = {};
    const app = new Hono();
    app.post("/x", async (c) => {
      markCascadeStepAttempt(c as unknown as object, OUTER);
      const r = await fh.handle(c, PAYLOAD);
      seen.after = cascadeStepBusyWaitMs(c as object);
      return r;
    });
    // Not named `after`: biome reads a call named `after(` as a teardown hook.
    return { app, outerBound: () => seen.after };
  }

  const serving = (text: string): ModelHandler => ({
    handle: async () => okResponse(text),
    shutdown: async () => {},
  });
  const refused = (): Response =>
    new Response(JSON.stringify({ error: { message: "invalid api key" } }), {
      status: 401,
      headers: { "Content-Type": "application/json" },
    });

  test("F1: a NON-LAST candidate that SERVES under an outer bound leaves it in place", async () => {
    const { app, outerBound } = bench([serving("from-first"), serving("from-last")]);
    const r = await app.request("/x", { method: "POST" });
    expect(await r.text()).toContain("from-first");
    expect(outerBound()).toBe(OUTER); // neither the route's own bound nor a cleared 0
  }, 10_000);

  test("F2: a NON-LAST candidate that THROWS under an outer bound leaves it in place", async () => {
    const throwing: ModelHandler = {
      handle: async () => {
        throw new Error("boom");
      },
      shutdown: async () => {},
    };
    const { app, outerBound } = bench([throwing, serving("from-last")]);
    const r = await app.request("/x", { method: "POST" });
    expect(await r.text()).toContain("from-last");
    expect(outerBound()).toBe(OUTER);
  }, 10_000);

  test("F3: every candidate fails → the outer bound is still in place", async () => {
    const { app, outerBound } = bench([
      { handle: async () => refused(), shutdown: async () => {} },
      { handle: async () => refused(), shutdown: async () => {} },
    ]);
    const r = await app.request("/x", { method: "POST" });
    // Not main's 502: this base's `exhaustedChainStatus` answers 503 when every
    // hop is transient, 400 otherwise — and this base advances past a rejected
    // credential like any retryable failure, so two 401s reach it as a
    // non-transient pair. The pin is the bound restored on the after-loop path,
    // never the status word.
    expect(r.status).toBe(400);
    expect(outerBound()).toBe(OUTER);
  }, 10_000);
});
