/**
 * #1982 — a plain route's preference for a candidate other than the first
 * expires after `CLAUDISH_ROUTE_PRIMARY_RETRY_MS` (default 600000 ms, `0` =
 * today's permanent preference).
 *
 * `FallbackHandler.lastSuccessIndex` moves to whichever candidate served last
 * and nothing brought it back: after ONE failure of the first candidate every
 * later request started at the second, until that one failed too or the
 * process restarted. The preference is now a detour with a lifetime:
 *
 *   pin 1  first fails once, clock advanced past the period → the next
 *          request is served by the FIRST candidate;
 *   pin 2  before the period the preference holds and the first is not
 *          called (the period is anchored when the preference is taken, never
 *          renewed by later successes on the preferred candidate);
 *   pin 3  the first fails again at the retry → served by the second in the
 *          same turn, and the period restarts;
 *   pin 4  `0` keeps today's behaviour.
 *
 * The clock is injected (`FallbackHandler` `{ now }` option) — no real sleep.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Hono } from "hono";
import {
  FallbackHandler,
  ROUTE_PRIMARY_RETRY_DEFAULT_MS,
  readRoutePrimaryRetryMs,
} from "./fallback-handler.js";
import type { ModelHandler } from "./types.js";

const PAYLOAD = { model: "local-model" };

function okResponse(text: string): Response {
  return new Response(JSON.stringify({ type: "message", content: [{ type: "text", text }] }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

/** A retryable failure on this route (v15 hop-decision: 429 → advance; 529 is not retryable there). */
function retryableFailure(): Response {
  return new Response(
    JSON.stringify({ type: "error", error: { type: "rate_limit_error", message: "rate limited" } }),
    { status: 429, headers: { "Content-Type": "application/json" } }
  );
}

interface Candidate {
  handler: ModelHandler;
  calls: number;
}

function candidate(answer: () => Response): Candidate {
  const c: Candidate = {
    calls: 0,
    handler: {
      handle: async () => {
        c.calls += 1;
        return answer();
      },
      shutdown: async () => {},
    },
  };
  return c;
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

let prevRetry: string | undefined;

beforeEach(() => {
  prevRetry = process.env.CLAUDISH_ROUTE_PRIMARY_RETRY_MS;
  Reflect.deleteProperty(process.env, "CLAUDISH_ROUTE_PRIMARY_RETRY_MS");
});

afterEach(() => {
  if (prevRetry === undefined) {
    Reflect.deleteProperty(process.env, "CLAUDISH_ROUTE_PRIMARY_RETRY_MS");
  } else {
    process.env.CLAUDISH_ROUTE_PRIMARY_RETRY_MS = prevRetry;
  }
});

describe("#1982 — a plain route's preference for its second candidate expires", () => {
  test("pin 1: first fails once, clock advanced past the period → the next request is served by the first", async () => {
    let now = 1_000_000;
    let firstUp = false;
    const first = candidate(() => (firstUp ? okResponse("from-first") : retryableFailure()));
    const second = candidate(() => okResponse("from-second"));
    const fh = new FallbackHandler(
      [
        { name: "local", handler: first.handler },
        { name: "glm", handler: second.handler },
      ],
      { now: () => now }
    );
    const app = new Hono();
    app.post("/x", (c) => fh.handle(c, PAYLOAD));

    // Request 1: the first candidate fails, the second serves and is preferred.
    const r1 = await app.request("/x", { method: "POST" });
    expect(r1.status).toBe(200);
    expect(await r1.text()).toContain("from-second");
    expect(first.calls).toBe(1);
    expect(second.calls).toBe(1);

    // Past the period the route returns to its first candidate.
    firstUp = true;
    now += ROUTE_PRIMARY_RETRY_DEFAULT_MS;
    const r2 = await app.request("/x", { method: "POST" });
    expect(r2.status).toBe(200);
    expect(await r2.text()).toContain("from-first");
    expect(first.calls).toBe(2); // the first candidate was tried again
    expect(second.calls).toBe(1); // and its answer was not needed
  }, 10_000);

  test("pin 2: before the period the preference holds and the first is not called — even under steady traffic", async () => {
    let now = 1_000_000;
    const first = candidate(() => retryableFailure());
    const second = candidate(() => okResponse("from-second"));
    const fh = new FallbackHandler(
      [
        { name: "local", handler: first.handler },
        { name: "glm", handler: second.handler },
      ],
      { now: () => now }
    );
    const app = new Hono();
    app.post("/x", (c) => fh.handle(c, PAYLOAD));

    const r1 = await app.request("/x", { method: "POST" });
    expect(await r1.text()).toContain("from-second");
    expect(first.calls).toBe(1);
    expect(second.calls).toBe(1);

    // A request just before the period: the preference holds.
    now += ROUTE_PRIMARY_RETRY_DEFAULT_MS - 1;
    const r2 = await app.request("/x", { method: "POST" });
    expect(await r2.text()).toContain("from-second");
    expect(first.calls).toBe(1); // the first candidate was NOT called
    expect(second.calls).toBe(2);

    // THE PIN: that success renewed nothing — the period still ends at
    // t0 + 600000, so one more millisecond returns the route to the first.
    now += 1;
    const r3 = await app.request("/x", { method: "POST" });
    expect(await r3.text()).toContain("from-second"); // first fails again
    expect(first.calls).toBe(2); // the first candidate WAS tried now
    expect(second.calls).toBe(3);
  }, 10_000);

  test("pin 3: the first fails again at the retry → served by the second in the same turn, and the period restarts", async () => {
    let now = 1_000_000;
    // The first candidate is down throughout.
    const first = candidate(() => retryableFailure());
    const second = candidate(() => okResponse("from-second"));
    const fh = new FallbackHandler(
      [
        { name: "local", handler: first.handler },
        { name: "glm", handler: second.handler },
      ],
      { now: () => now }
    );
    const app = new Hono();
    app.post("/x", (c) => fh.handle(c, PAYLOAD));

    const r1 = await app.request("/x", { method: "POST" });
    expect(await r1.text()).toContain("from-second");
    expect(first.calls).toBe(1);
    expect(second.calls).toBe(1);

    // The retry: the first is tried, fails again, and the second serves in the
    // SAME turn.
    now += ROUTE_PRIMARY_RETRY_DEFAULT_MS;
    const r2 = await app.request("/x", { method: "POST" });
    expect(r2.status).toBe(200);
    expect(await r2.text()).toContain("from-second");
    expect(first.calls).toBe(2);
    expect(second.calls).toBe(2);

    // The period restarted at that retry: one millisecond short of it, the
    // preference holds and the first is not called again...
    now += ROUTE_PRIMARY_RETRY_DEFAULT_MS - 1;
    const r3 = await app.request("/x", { method: "POST" });
    expect(await r3.text()).toContain("from-second");
    expect(first.calls).toBe(2);
    expect(second.calls).toBe(3);

    // ...and one millisecond later the first is tried once more.
    now += 1;
    const r4 = await app.request("/x", { method: "POST" });
    expect(await r4.text()).toContain("from-second");
    expect(first.calls).toBe(3);
    expect(second.calls).toBe(4);
  }, 10_000);

  test("pin 4: CLAUDISH_ROUTE_PRIMARY_RETRY_MS=0 keeps today's behaviour — the preference never expires", async () => {
    process.env.CLAUDISH_ROUTE_PRIMARY_RETRY_MS = "0";
    let now = 1_000_000;
    let firstUp = false;
    const first = candidate(() => (firstUp ? okResponse("from-first") : retryableFailure()));
    const second = candidate(() => okResponse("from-second"));
    const fh = new FallbackHandler(
      [
        { name: "local", handler: first.handler },
        { name: "glm", handler: second.handler },
      ],
      { now: () => now }
    );
    const app = new Hono();
    app.post("/x", (c) => fh.handle(c, PAYLOAD));

    const r1 = await app.request("/x", { method: "POST" });
    expect(await r1.text()).toContain("from-second");
    expect(first.calls).toBe(1);

    // Even a day later the route stays on the second candidate.
    firstUp = true;
    now += 86_400_000;
    const r2 = await app.request("/x", { method: "POST" });
    expect(await r2.text()).toContain("from-second");
    expect(first.calls).toBe(1); // the first is not called
    expect(second.calls).toBe(2);
  }, 10_000);

  test("one console line when the route returns to its first candidate, naming both", async () => {
    const spy = stderrSpy();
    try {
      process.env.CLAUDISH_ROUTE_PRIMARY_RETRY_MS = "1000";
      let now = 1_000_000;
      const first = candidate(() => retryableFailure());
      const second = candidate(() => okResponse("from-second"));
      const fh = new FallbackHandler(
        [
          { name: "local", handler: first.handler },
          { name: "glm", handler: second.handler },
        ],
        { now: () => now }
      );
      const app = new Hono();
      app.post("/x", (c) => fh.handle(c, PAYLOAD));

      // Request 1: local fails, glm serves and is preferred.
      await app.request("/x", { method: "POST" });
      expect(first.calls).toBe(1);

      // The period lapses: the next request returns to local first.
      now += 1000;
      await app.request("/x", { method: "POST" });
      const lines = spy.lines.filter((l) => l.includes("returning to local first"));
      expect(lines.length).toBe(1);
      expect(lines[0]).toContain("local");
      expect(lines[0]).toContain("glm");
    } finally {
      spy.restore();
    }
  }, 10_000);

  test('readRoutePrimaryRetryMs: unset, empty (compose injects ""), garbage → 600000; digits → that value', () => {
    expect(readRoutePrimaryRetryMs({} as NodeJS.ProcessEnv)).toBe(600_000);
    expect(
      readRoutePrimaryRetryMs({ CLAUDISH_ROUTE_PRIMARY_RETRY_MS: "" } as NodeJS.ProcessEnv)
    ).toBe(600_000);
    expect(
      readRoutePrimaryRetryMs({ CLAUDISH_ROUTE_PRIMARY_RETRY_MS: "600s" } as NodeJS.ProcessEnv)
    ).toBe(600_000);
    expect(
      readRoutePrimaryRetryMs({ CLAUDISH_ROUTE_PRIMARY_RETRY_MS: " 45000 " } as NodeJS.ProcessEnv)
    ).toBe(45_000);
    expect(
      readRoutePrimaryRetryMs({ CLAUDISH_ROUTE_PRIMARY_RETRY_MS: "0" } as NodeJS.ProcessEnv)
    ).toBe(0);
  });
});
