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
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { FallbackHandler } from "./fallback-handler.js";
import type { ModelHandler } from "./types.js";
import { wrapAnthropicError } from "./shared/anthropic-error.js";
import {
  STEP_SKIP_HEADER,
  encodeStepSkipHeader,
  readStepSkip,
} from "./shared/step-skip.js";
import { ConcurrencyLimiter, StepBusyError } from "./shared/concurrency-limiter.js";
import { cascadeStepBusyWaitMs } from "./shared/step-skip.js";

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
  delete process.env.CLAUDISH_FAILOVER_STEP_SKIP;
  // A short bound so a full candidate yields in tens of milliseconds, not seconds.
  process.env.CLAUDISH_FAILOVER_STEP_BUSY_WAIT_MS = "50";
});

afterEach(() => {
  if (prevCapture === undefined) Reflect.deleteProperty(process.env, "CLAUDISH_CAPTURE_DIR");
  else process.env.CLAUDISH_CAPTURE_DIR = prevCapture;
  if (prevStepSkip === undefined) Reflect.deleteProperty(process.env, "CLAUDISH_FAILOVER_STEP_SKIP");
  else process.env.CLAUDISH_FAILOVER_STEP_SKIP = prevStepSkip;
  if (prevBusyWait === undefined) Reflect.deleteProperty(process.env, "CLAUDISH_FAILOVER_STEP_BUSY_WAIT_MS");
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

function stderrSpy(): { lines: string[]; restore: () => void } {
  const lines: string[] = [];
  const realWrite = process.stderr.write.bind(process.stderr);
  const spy = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
    const text = typeof chunk === "string" ? chunk : String(chunk);
    for (const line of text.split("\n")) if (line.includes("[Fallback]")) lines.push(line);
    return (realWrite as (...a: unknown[]) => boolean)(chunk, ...rest);
  }) as typeof process.stderr.write;
  process.stderr.write = spy;
  return { lines, restore: () => { process.stderr.write = realWrite; } };
}

describe("#1973 — the plain route bounds a non-last candidate's busy wait", () => {
  test("P1: first full, second free → the second serves, no busy answer and no skip header reach the client", async () => {
    let held = 0;
    const first = limitedCandidate({ label: "local", serveText: "from-local", onHold: () => { held += 1; } });
    let secondCalls = 0;
    const second: ModelHandler = {
      handle: async () => { secondCalls += 1; return okResponse("from-glm"); },
      shutdown: async () => {},
    };
    const fh = new FallbackHandler([
      { name: "local", handler: first.handler },
      { name: "glm", handler: second },
    ]);
    const app = new Hono();
    app.post("/x", (c) => fh.handle(c, PAYLOAD));

    // Call 1 takes the local engine's only slot and holds it.
    const holdPromise = app.request("/x", { method: "POST" });
    await new Promise((r) => setTimeout(r, 60));
    expect(held).toBe(1);
    // Free the holder at 300 ms — long past the 50 ms bound. WITHOUT the
    // change, call 2 waits for THIS release (unbounded FIFO), then the local
    // engine serves: the assertions below fail (wrong server, too slow).
    // WITH the change, call 2 advances at the bound, well before the release.
    setTimeout(() => first.release(), 300);

    // Call 2 finds the local engine full: bounded wait, then the successor.
    const t0 = Date.now();
    const r2 = await app.request("/x", { method: "POST" });
    const waited = Date.now() - t0;
    expect(r2.status).toBe(200);
    expect(await r2.text()).toContain("from-glm");
    expect(secondCalls).toBe(1);
    expect(waited).toBeLessThan(300); // the 50 ms bound, never the holder's 300 ms lease
    // THE WIRE PIN: the client never sees the busy answer nor its header.
    expect(r2.headers.get(STEP_SKIP_HEADER)).toBeNull();
    expect(readStepSkip(r2)).toBeNull();

    await holdPromise;
  }, 10_000);

  test("P2: a slot frees BEFORE the bound → the FIRST candidate serves (the bound is a ceiling, never a demotion)", async () => {
    let held = 0;
    const first = limitedCandidate({ label: "local", serveText: "from-local", onHold: () => { held += 1; } });
    let secondCalls = 0;
    const second: ModelHandler = {
      handle: async () => { secondCalls += 1; return okResponse("from-glm"); },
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
    const first = limitedCandidate({ label: "local", serveText: "from-local", onHold: () => { firstHeld += 1; } });
    const last = limitedCandidate({ label: "glm", serveText: "from-glm", onHold: () => { lastHeld += 1; } });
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
    const base = limitedCandidate({ label: "local", serveText: "from-local", onHold: () => { held += 1; } });
    const localCounter: ModelHandler = {
      handle: async (c: any, p: any) => { localCalls += 1; return base.handler.handle(c, p); },
      shutdown: async () => {},
    };
    let glmCalls = 0;
    const glm: ModelHandler = {
      handle: async () => { glmCalls += 1; return okResponse("from-glm"); },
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
    const first = limitedCandidate({ label: "local", serveText: "from-local", onHold: () => { held += 1; } });
    let secondCalls = 0;
    const second: ModelHandler = {
      handle: async () => { secondCalls += 1; return okResponse("from-glm"); },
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
    try {
      let held = 0;
      const first = limitedCandidate({ label: "local", serveText: "from-local", onHold: () => { held += 1; } });
      const second: ModelHandler = { handle: async () => okResponse("from-glm"), shutdown: async () => {} };
      const fh = new FallbackHandler([
        { name: "local", handler: first.handler },
        { name: "glm", handler: second },
      ]);
      const app = new Hono();
      app.post("/x", (c) => fh.handle(c, PAYLOAD));

      const holdPromise = app.request("/x", { method: "POST" });
      await new Promise((r) => setTimeout(r, 60));
      expect(held).toBe(1);
      // Same anti-deadlock release as P1: WITHOUT the advance, call 2 waits
      // for the holder and the local engine serves (no busy advance line →
      // red). WITH the advance, the line is emitted at the bound.
      setTimeout(() => first.release(), 300);
      const r2 = await app.request("/x", { method: "POST" });
      expect(r2.status).toBe(200);

      const advances = spy.lines.filter((l) => l.includes("busy") && l.includes("local") && l.includes("advanc"));
      expect(advances.length).toBe(1);
      expect(advances[0]).toContain("wait="); // the waited time, from the skip detail
      await holdPromise;
    } finally {
      spy.restore();
    }
  }, 10_000);
});
