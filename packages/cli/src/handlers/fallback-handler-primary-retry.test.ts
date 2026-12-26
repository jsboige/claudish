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
 *          request is served by the FIRST candidate, which is preferred again;
 *   pin 2  before the period the preference holds and the first is not
 *          called (the period is anchored when the preference is taken, never
 *          renewed by later successes on the preferred candidate);
 *   pin 3  the first fails again at the retry → served by the second in the
 *          same turn, and the period restarts;
 *   pin 4  `0` keeps today's behaviour;
 *   pin 5  the preference MOVES to a third candidate → the period restarts
 *          at the move.
 *
 * The return to the first candidate is a PROBE, taken by ONE request per
 * period (the stored preference stays, the period restarts at the take):
 *
 *   X1  with #1973 — preference on the second, period expired, the FIRST is
 *       full → the second serves, the preference stays on the second and the
 *       next request waits a full period, counted from the probe;
 *   X2  a request arriving while the probe is in flight starts at the
 *       preferred candidate — it is not a second probe.
 *
 * #1989 — the preference is a compare-and-set. A request writes it only
 * while it still holds the preference it found on arrival, unless the FIRST
 * candidate served it (always the latest news about the candidate the route
 * wants). A request already in flight when the probe is won carries older
 * news; its success must not undo the return for one more period:
 *
 *   X3  a request that started on the preferred candidate just before the
 *       probe and succeeds on it after the probe was won;
 *   X4  a request that started there too, failed there after the probe was
 *       won and was served by a third candidate;
 *   X5  the probe's win still wins: the first candidate serving puts the
 *       preference back on the first even when, while the probe was in
 *       flight, another request had moved it to a third candidate.
 *
 * The clock is injected (`FallbackHandler` `{ now }` option) — no real sleep.
 *
 * #1984 review — a first candidate that CANNOT BE REACHED does not fail the
 * probe's request. This base's chain never advances past claudish's own verdict
 * that a host cannot be reached (`hop-decision.ts`: a network fault must not
 * walk a subscription user onto metered billing). Before the fix the probe's
 * request ended on that verdict: once per period a client received a terminal
 * 400 (or the 503 hold) while the preferred candidate was serving. The request
 * now resumes at the preferred candidate — already elected, so no provider is
 * engaged that the period had not engaged — and writes nothing:
 *
 *   C1  the probe's request is served by the preferred candidate, every period
 *       (both arms of the verdict: the 400 and the 503 hold);
 *   C2  it resumes at the PREFERRED candidate, not at the one after the first;
 *   C3  it writes nothing: the preference stays and the period, restarted at
 *       the take, is not re-anchored at the resumed success;
 *   C4  a resumed probe walks on when the preferred candidate fails, and that
 *       move IS written (it still held the preference it found);
 *   C5  the verdict is never folded into a combined answer, and one request
 *       asks the first candidate once;
 *   C6  a request that is NOT the probe gets the verdict as before;
 *   C7  the preferred candidate answering the verdict too ends the request on
 *       that verdict: the resumed probe does not advance either (both arms);
 *   C8  the next hop a resumed probe announces is the one it really asks next.
 *
 * Every candidate here answers that verdict AT ONCE. A real one does not: it
 * enters the tier-1 recovery ladder first. The pins of THAT meeting — a
 * candidate that holds, the mark that lets the probe through it and the
 * request that is no probe and is still held — are in
 * `fallback-handler-probe-ladder.test.ts` (L1–L6, G1–G5).
 *
 * #1996 follow-ups — the pins that review asked for:
 *
 *   S1  sequential: preference on the 2nd, probe, the 1st and the 2nd both
 *       fail, the 3rd serves → the preference moves to the 3rd;
 *   N1  a refused write does not re-anchor the period;
 *   N2  `busyAdvanced` is read before the first-candidate exception.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Hono } from "hono";
import {
  FallbackHandler,
  ROUTE_PRIMARY_RETRY_DEFAULT_MS,
  _resetCredentialRejectionNotices,
  readRoutePrimaryRetryMs,
} from "./fallback-handler.js";
import { wrapAnthropicError } from "./shared/anthropic-error.js";
import {
  CONNECTION_FAULT_HEADER,
  RECOVERY_MARKER_HEADER,
  RECOVERY_MARKER_VALUE,
  connectionFaultHeaders,
  recoveryHoldHeaders,
} from "./shared/recovery-marker.js";
import { STEP_SKIP_HEADER, encodeStepSkipHeader, readStepSkip } from "./shared/step-skip.js";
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

/**
 * The exact 529 `ComposedHandler.buildBusySkipResponse` answers when a
 * NON-LAST candidate's bounded concurrency wait expires (#1973): the skip
 * header carries the queue's own `wait=<n>ms` token, the only shape the route
 * advances on.
 */
function busyExpiry(label: string): Response {
  const response = new Response(
    JSON.stringify(
      wrapAnthropicError(
        529,
        `${label} busy — no concurrency slot within the bounded wait (50ms)`,
        "overloaded_error"
      )
    ),
    { status: 529, headers: { "Content-Type": "application/json" } }
  );
  response.headers.set("Retry-After", "2");
  response.headers.set(STEP_SKIP_HEADER, encodeStepSkipHeader("busy", `wait=50ms label=${label}`));
  return response;
}

/**
 * claudish's own verdict that a host cannot be reached, in the two shapes
 * `ComposedHandler` answers it (`recovery-marker.ts`): the 400 every headless
 * run gets, and the 503 hold a surface gets. The REAL markers — the chain
 * reads those, never the status or the wording.
 */
function unreachable(arm: "400" | "503"): Response {
  const message = "Could not connect to the local engine at 127.0.0.1:11434 (ECONNREFUSED)";
  if (arm === "503") {
    return new Response(JSON.stringify(wrapAnthropicError(503, message, "overloaded_error")), {
      status: 503,
      headers: recoveryHoldHeaders(),
    });
  }
  return new Response(JSON.stringify(wrapAnthropicError(400, message, "connection_error")), {
    status: 400,
    headers: { "Content-Type": "application/json", ...connectionFaultHeaders() },
  });
}

/** A candidate that rejects its key, answered without the verdict header (as F3's does). */
function refusedKey(): Response {
  return new Response(JSON.stringify({ error: { message: "invalid api key" } }), {
    status: 401,
    headers: { "Content-Type": "application/json" },
  });
}

interface Candidate {
  handler: ModelHandler;
  calls: number;
}

function candidate(answer: () => Response | Promise<Response>): Candidate {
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

/** Resolves after `ms` — bounds every wait for a held call to reach its candidate. */
function afterMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * A candidate whose NEXT call can be held (#1989): `arm()` and the held call
 * signals `entered`; it answers `answer()` once `open()` is called. Assembles
 * a race between two requests without a sleep.
 */
function holdable(answer: () => Response | Promise<Response>): Candidate & {
  arm: () => Promise<void>;
  open: () => void;
} {
  let armed = false;
  let entered: (() => void) | undefined;
  let release: (() => void) | undefined;
  const c = candidate(async () => {
    if (armed) {
      armed = false;
      entered?.();
      await new Promise<void>((resolve) => {
        release = resolve;
      });
    }
    return answer();
  });
  return Object.assign(c, {
    arm: () => {
      armed = true;
      return new Promise<void>((resolve) => {
        entered = resolve;
      });
    },
    open: () => {
      release?.();
    },
  });
}

/**
 * `FallbackHandler` over two candidates (a third when `third` is given) and an
 * injected clock, behind one Hono route.
 */
function bench(first: Candidate, second: Candidate, now: () => number, third?: Candidate) {
  const fh = new FallbackHandler(
    [
      { name: "local", handler: first.handler },
      { name: "glm", handler: second.handler },
      ...(third ? [{ name: "deepseek", handler: third.handler }] : []),
    ],
    { now }
  );
  const app = new Hono();
  app.post("/x", (c) => fh.handle(c, PAYLOAD));
  return app;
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

/**
 * Every stderr line while it is installed — the credential announcements too,
 * which the first time around are written WITHOUT the `[Fallback]` tag.
 */
function stderrLines(): { lines: string[]; restore: () => void } {
  const lines: string[] = [];
  const realWrite = process.stderr.write.bind(process.stderr);
  const spy = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
    const text = typeof chunk === "string" ? chunk : String(chunk);
    for (const line of text.split("\n")) if (line.trim()) lines.push(line);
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

/**
 * Names these pins own for the duration of a test. `CLAUDISH_FAILOVER_STEP_SKIP`
 * is cleared too: X1 needs the #431 switch ON, whatever the seat's shell carries.
 */
const MANAGED_ENV = ["CLAUDISH_ROUTE_PRIMARY_RETRY_MS", "CLAUDISH_FAILOVER_STEP_SKIP"];
let savedEnv: Record<string, string | undefined> = {};

beforeEach(() => {
  savedEnv = {};
  for (const name of MANAGED_ENV) {
    savedEnv[name] = process.env[name];
    Reflect.deleteProperty(process.env, name);
  }
});

afterEach(() => {
  for (const name of MANAGED_ENV) {
    if (savedEnv[name] === undefined) Reflect.deleteProperty(process.env, name);
    else process.env[name] = savedEnv[name];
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

    // A probe that the first candidate WINS puts the preference back on it:
    // the next request starts there too, with no period to wait for.
    const r3 = await app.request("/x", { method: "POST" });
    expect(await r3.text()).toContain("from-first");
    expect(first.calls).toBe(3);
    expect(second.calls).toBe(1);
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

  test("pin 5: when the preference MOVES to another candidate, the period restarts at the move", async () => {
    const T0 = 1_000_000;
    const HALF = ROUTE_PRIMARY_RETRY_DEFAULT_MS / 2;
    let now = T0;
    let glmDown = false;
    const first = candidate(() => retryableFailure());
    const second = candidate(() => (glmDown ? retryableFailure() : okResponse("from-second")));
    const third = candidate(() => okResponse("from-third"));
    const app = bench(first, second, () => now, third);

    // T0: local fails, glm serves and is preferred for one period (to T0+P).
    const r1 = await app.request("/x", { method: "POST" });
    expect(await r1.text()).toContain("from-second");
    expect(first.calls).toBe(1);

    // T0+P/2: glm fails too, deepseek serves. The preference MOVED to deepseek
    // and is taken afresh: its period runs to T0+3P/2.
    glmDown = true;
    now = T0 + HALF;
    const r2 = await app.request("/x", { method: "POST" });
    expect(await r2.text()).toContain("from-third");
    expect(first.calls).toBe(1); // this request started at glm, the preference
    expect(second.calls).toBe(2);

    // THE PIN: T0+P — the FIRST preference's period is over, the moved one's
    // is not: local is not probed yet.
    now = T0 + ROUTE_PRIMARY_RETRY_DEFAULT_MS;
    const r3 = await app.request("/x", { method: "POST" });
    expect(await r3.text()).toContain("from-third");
    expect(first.calls).toBe(1);
    expect(second.calls).toBe(2);

    // T0+3P/2: the moved preference's period ends — local is probed.
    now = T0 + 3 * HALF;
    const r4 = await app.request("/x", { method: "POST" });
    expect(await r4.text()).toContain("from-third");
    expect(first.calls).toBe(2);
    expect(second.calls).toBe(3);
    expect(third.calls).toBe(3);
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

  test("X1: preference on the second, period expired, the FIRST is full (#1973) → the second serves, the preference stays and the next request waits a full period", async () => {
    const T0 = 1_000_000;
    const BUSY_WAIT = 7_000; // what the bounded wait on a full first candidate costs
    let now = T0;
    let local: "down" | "full" | "up" = "down";
    const first = candidate(() => {
      if (local === "full") {
        now += BUSY_WAIT;
        return busyExpiry("local");
      }
      return local === "up" ? okResponse("from-first") : retryableFailure();
    });
    const second = candidate(() => okResponse("from-second"));
    const app = bench(first, second, () => now);

    // T0: the first candidate fails once, the second serves and is preferred
    // for one period.
    const r1 = await app.request("/x", { method: "POST" });
    expect(await r1.text()).toContain("from-second");
    expect(first.calls).toBe(1);
    expect(second.calls).toBe(1);

    // T0+P: the period has expired and this request takes the probe. The first
    // candidate is FULL: its bounded wait expires, the route advances (#1973)
    // and the second candidate serves.
    local = "full";
    now += ROUTE_PRIMARY_RETRY_DEFAULT_MS;
    const r2 = await app.request("/x", { method: "POST" });
    expect(r2.status).toBe(200);
    expect(await r2.text()).toContain("from-second");
    expect(readStepSkip(r2)).toBeNull(); // the busy answer never reaches the client
    expect(first.calls).toBe(2);
    expect(second.calls).toBe(2);

    // THE PIN (a) — the preference STAYED on the second candidate: a busy
    // advance moves nothing. The very next request goes straight there.
    const r3 = await app.request("/x", { method: "POST" });
    expect(await r3.text()).toContain("from-second");
    expect(first.calls).toBe(2);
    expect(second.calls).toBe(3);

    // THE PIN (b) — the next request WAITS A FULL PERIOD, counted from the
    // probe that was taken (T0+P), not from the second candidate's success
    // that followed it (T0+P+BUSY_WAIT): one millisecond short of T0+2P the
    // first candidate is still not called...
    now = T0 + 2 * ROUTE_PRIMARY_RETRY_DEFAULT_MS - 1;
    const r4 = await app.request("/x", { method: "POST" });
    expect(await r4.text()).toContain("from-second");
    expect(first.calls).toBe(2);
    expect(second.calls).toBe(4);

    // ...and at T0+2P the first candidate is probed once more. It serves: the
    // preference is back on the first, for good.
    local = "up";
    now += 1;
    const r5 = await app.request("/x", { method: "POST" });
    expect(await r5.text()).toContain("from-first");
    expect(first.calls).toBe(3);
    expect(second.calls).toBe(4);
    const r6 = await app.request("/x", { method: "POST" });
    expect(await r6.text()).toContain("from-first");
    expect(first.calls).toBe(4);
    expect(second.calls).toBe(4);
  }, 10_000);

  test("X2: ONE request per period takes the probe — a request arriving while it is in flight starts at the preferred candidate", async () => {
    let now = 1_000_000;
    let local: "down" | "hold" | "up" = "down";
    let held = 0;
    let release: (() => void) | undefined;
    let reached: (() => void) | undefined;
    const first = candidate(async () => {
      if (local === "hold" && held === 0) {
        held += 1;
        reached?.();
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        return okResponse("from-first");
      }
      return local === "up" ? okResponse("from-first") : retryableFailure();
    });
    const second = candidate(() => okResponse("from-second"));
    const app = bench(first, second, () => now);

    // T0: the first candidate fails once, the second serves and is preferred.
    const r1 = await app.request("/x", { method: "POST" });
    expect(await r1.text()).toContain("from-second");
    expect(first.calls).toBe(1);

    // T0+P: request A takes the probe, and the first candidate holds it.
    local = "hold";
    now += ROUTE_PRIMARY_RETRY_DEFAULT_MS;
    const arrived = new Promise<void>((resolve) => {
      reached = resolve;
    });
    const reqA = app.request("/x", { method: "POST" });
    try {
      await Promise.race([arrived, new Promise((r) => setTimeout(r, 2_000))]);
      expect(held).toBe(1);

      // Request B arrives while A is still waiting on the first candidate.
      // THE PIN: one probe per period — B is NOT a second probe. The second
      // candidate serves it; the first candidate is called exactly once.
      const rB = await app.request("/x", { method: "POST" });
      expect(await rB.text()).toContain("from-second");
      expect(first.calls).toBe(2);
      expect(second.calls).toBe(2);
    } finally {
      local = "up";
      release?.();
    }

    // The first candidate answers A: the preference is back on the first.
    const rA = await reqA;
    expect(await rA.text()).toContain("from-first");
    const rC = await app.request("/x", { method: "POST" });
    expect(await rC.text()).toContain("from-first");
    expect(first.calls).toBe(3);
    expect(second.calls).toBe(2);
  }, 10_000);

  test("X3: a request that started on the preferred candidate before the probe and succeeds after the probe was won does not undo the return", async () => {
    let now = 1_000_000;
    let localUp = false;
    const first = candidate(() => (localUp ? okResponse("from-first") : retryableFailure()));
    const second = holdable(() => okResponse("from-second"));
    const app = bench(first, second, () => now);

    // T0: the first candidate fails once, the second serves and is preferred
    // for one period (to T0+P).
    const r1 = await app.request("/x", { method: "POST" });
    expect(await r1.text()).toContain("from-second");
    expect(first.calls).toBe(1);
    expect(second.calls).toBe(1);

    // T0+P-1: one millisecond before the period ends, request S starts on the
    // preferred second candidate — and is held there.
    const sEntered = second.arm();
    now += ROUTE_PRIMARY_RETRY_DEFAULT_MS - 1;
    const reqS = app.request("/x", { method: "POST" });
    try {
      await Promise.race([sEntered, afterMs(2_000)]);
      expect(first.calls).toBe(1); // S did not start at the first candidate
      expect(second.calls).toBe(2); // it reached the second

      // T0+P: the period has ended. Request P takes the probe and the first
      // candidate serves it: the preference is back on the first.
      localUp = true;
      now += 1;
      const rP = await app.request("/x", { method: "POST" });
      expect(await rP.text()).toContain("from-first");
      expect(first.calls).toBe(2);
    } finally {
      second.open();
    }

    // S is released and succeeds on the second candidate — the one it started at.
    const rS = await reqS;
    expect(await rS.text()).toContain("from-second");
    expect(second.calls).toBe(2);

    // THE PIN: S started before the probe and never left the second candidate,
    // so its success says nothing about the first. It must not put the
    // preference back on the detour: the next request is served by the first.
    const rNext = await app.request("/x", { method: "POST" });
    expect(await rNext.text()).toContain("from-first");
    expect(first.calls).toBe(3);
    expect(second.calls).toBe(2);
  }, 10_000);

  test("X4: nor does a request that started on the preferred candidate, failed there after the probe was won and was served by a third one", async () => {
    let now = 1_000_000;
    let localUp = false;
    let glmUp = true;
    const first = candidate(() => (localUp ? okResponse("from-first") : retryableFailure()));
    const second = holdable(() => (glmUp ? okResponse("from-second") : retryableFailure()));
    const third = candidate(() => okResponse("from-third"));
    const app = bench(first, second, () => now, third);

    // T0: the first candidate fails once, the second serves and is preferred
    // for one period (to T0+P).
    const r1 = await app.request("/x", { method: "POST" });
    expect(await r1.text()).toContain("from-second");
    expect(third.calls).toBe(0);

    // T0+P-1: request R starts on the preferred second candidate — and is
    // held there.
    const rEntered = second.arm();
    now += ROUTE_PRIMARY_RETRY_DEFAULT_MS - 1;
    const reqR = app.request("/x", { method: "POST" });
    try {
      await Promise.race([rEntered, afterMs(2_000)]);
      expect(first.calls).toBe(1); // R did not start at the first candidate
      expect(second.calls).toBe(2); // it reached the second

      // T0+P: request P takes the probe and the first candidate serves it:
      // the preference is back on the first.
      localUp = true;
      now += 1;
      const rP = await app.request("/x", { method: "POST" });
      expect(await rP.text()).toContain("from-first");
      expect(first.calls).toBe(2);
    } finally {
      // The second candidate fails R — after the probe was won.
      glmUp = false;
      second.open();
    }

    // R advances and the THIRD candidate serves it.
    const rR = await reqR;
    expect(await rR.text()).toContain("from-third");
    expect(third.calls).toBe(1);

    // THE PIN: R never tried the first candidate (it started at the second),
    // so its outcome says nothing about the first. The preference stays on
    // the first: the next request is served by it, not by the third.
    const rNext = await app.request("/x", { method: "POST" });
    expect(await rNext.text()).toContain("from-first");
    expect(first.calls).toBe(3);
    expect(third.calls).toBe(1);
  }, 10_000);

  test("X5: the probe's win wins over a concurrent advance — the first serving puts the preference back on the first", async () => {
    let now = 1_000_000;
    let localUp = false;
    let glmUp = true;
    const first = holdable(() => (localUp ? okResponse("from-first") : retryableFailure()));
    const second = candidate(() => (glmUp ? okResponse("from-second") : retryableFailure()));
    const third = candidate(() => okResponse("from-third"));
    const app = bench(first, second, () => now, third);

    // T0: the first candidate fails once, the second serves and is preferred
    // for one period (to T0+P).
    const r1 = await app.request("/x", { method: "POST" });
    expect(await r1.text()).toContain("from-second");

    // T0+P: the probe is taken — the first candidate holds it.
    const pEntered = first.arm();
    now += ROUTE_PRIMARY_RETRY_DEFAULT_MS;
    const reqP = app.request("/x", { method: "POST" });
    try {
      await Promise.race([pEntered, afterMs(2_000)]);
      expect(first.calls).toBe(2); // the probe reached the first candidate

      // While the probe is in flight, a second request arrives: the pref-
      // erence is still the second, which fails it; the third serves it and
      // moves the preference to the third.
      glmUp = false;
      const rQ = await app.request("/x", { method: "POST" });
      expect(await rQ.text()).toContain("from-third");
      expect(third.calls).toBe(1);
    } finally {
      localUp = true;
      first.open();
    }

    // The first candidate answers the probe: its win puts the preference back
    // on the first — the latest news about the candidate the route wants.
    const rP = await reqP;
    expect(await rP.text()).toContain("from-first");

    // THE PIN: the next request starts at the first, not at the third the
    // concurrent request moved the preference to.
    const rNext = await app.request("/x", { method: "POST" });
    expect(await rNext.text()).toContain("from-first");
    expect(first.calls).toBe(3);
    expect(third.calls).toBe(1);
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

describe("#1984 review — a first candidate that cannot be reached does not fail the probe's request", () => {
  for (const arm of ["400", "503"] as const) {
    test(`C1 (${arm}): the probe's request is served by the preferred candidate — every period, and the verdict never reaches the client`, async () => {
      const T0 = 1_000_000;
      const P = ROUTE_PRIMARY_RETRY_DEFAULT_MS;
      let now = T0;
      let engineStopped = false;
      const first = candidate(() => (engineStopped ? unreachable(arm) : retryableFailure()));
      const second = candidate(() => okResponse("from-second"));
      const app = bench(first, second, () => now);
      const spy = stderrSpy();
      try {
        // T0: the first candidate fails once, the second serves and is preferred.
        const r1 = await app.request("/x", { method: "POST" });
        expect(await r1.text()).toContain("from-second");

        // Then the first candidate cannot be reached at all — a local engine
        // that is stopped.
        engineStopped = true;

        // T0+P: the probe. THE PIN: 200 from the candidate that was serving.
        // Before the fix this request ended here, on the verdict.
        now = T0 + P;
        const rProbe1 = await app.request("/x", { method: "POST" });
        expect(rProbe1.status).toBe(200);
        expect(await rProbe1.text()).toContain("from-second");
        expect(rProbe1.headers.get(CONNECTION_FAULT_HEADER)).toBeNull();
        expect(rProbe1.headers.get(RECOVERY_MARKER_HEADER)).toBeNull();

        // Between two probes an ordinary request is served by the second
        // candidate; the first is not asked.
        now = T0 + P + 1_000;
        const rBetween = await app.request("/x", { method: "POST" });
        expect(await rBetween.text()).toContain("from-second");
        expect(first.calls).toBe(2);

        // T0+2P: the next probe — the same verdict, the same 200.
        now = T0 + 2 * P;
        const rProbe2 = await app.request("/x", { method: "POST" });
        expect(rProbe2.status).toBe(200);
        expect(await rProbe2.text()).toContain("from-second");

        // The first candidate is asked once per probe; every request is served.
        expect(first.calls).toBe(3);
        expect(second.calls).toBe(4);

        // One countable line per probe, naming both candidates, each ending
        // with the tag the doc's grep counts (`budget-failover.md`).
        const resumed = spy.lines.filter((l) => l.includes("cannot be reached"));
        expect(resumed.length).toBe(2);
        for (const line of resumed) {
          expect(line).toContain("local");
          expect(line).toContain("glm");
          expect(line).toContain("resuming at");
          expect(line).toContain("(#1984)");
          expect(line).not.toContain("(#1982)");
        }
      } finally {
        spy.restore();
      }
    }, 10_000);
  }

  test("C2: the request resumes at the PREFERRED candidate — never at the one after the first", async () => {
    const T0 = 1_000_000;
    let now = T0;
    let engineStopped = false;
    const first = candidate(() => (engineStopped ? unreachable("400") : retryableFailure()));
    // glm: spent when the detour was taken, and still spent.
    const second = candidate(() => retryableFailure());
    const third = candidate(() => okResponse("from-third"));
    const app = bench(first, second, () => now, third);

    // T0: local and glm both fail, deepseek serves and is preferred.
    const r1 = await app.request("/x", { method: "POST" });
    expect(await r1.text()).toContain("from-third");
    expect(second.calls).toBe(1);

    // T0+P: the probe. The first candidate cannot be reached.
    engineStopped = true;
    now = T0 + ROUTE_PRIMARY_RETRY_DEFAULT_MS;
    const rProbe = await app.request("/x", { method: "POST" });
    expect(rProbe.status).toBe(200);
    expect(await rProbe.text()).toContain("from-third");

    // THE PIN: deepseek — the preferred candidate — was asked next, directly.
    // A plain advance would have asked glm first.
    expect(first.calls).toBe(2);
    expect(second.calls).toBe(1);
    expect(third.calls).toBe(2);
  }, 10_000);

  test("C3: the resume writes nothing — the preference stays and the period is not re-anchored at the resumed success", async () => {
    const T0 = 1_000_000;
    const P = ROUTE_PRIMARY_RETRY_DEFAULT_MS;
    // What the unreachable first candidate costs the clock: its hold, then the verdict.
    const VERDICT_COST = 90_000;
    let now = T0;
    let engineStopped = false;
    const first = candidate(() => {
      if (!engineStopped) return retryableFailure();
      now += VERDICT_COST;
      return unreachable("400");
    });
    const second = candidate(() => okResponse("from-second"));
    const app = bench(first, second, () => now);

    // T0: the first candidate fails once, the second serves and is preferred.
    const r1 = await app.request("/x", { method: "POST" });
    expect(await r1.text()).toContain("from-second");

    // T0+P: the probe is taken. The verdict lands at T0+P+VERDICT_COST and
    // the second candidate serves the request right after it.
    engineStopped = true;
    now = T0 + P;
    const rProbe = await app.request("/x", { method: "POST" });
    expect(await rProbe.text()).toContain("from-second");
    expect(now).toBe(T0 + P + VERDICT_COST);

    // THE PIN (a) — the preference stayed on the second candidate.
    const rNext = await app.request("/x", { method: "POST" });
    expect(await rNext.text()).toContain("from-second");
    expect(first.calls).toBe(2);

    // THE PIN (b) — nothing re-anchored the period. It restarts at the TAKE
    // (T0+P), not at the success that followed the verdict
    // (T0+P+VERDICT_COST): one millisecond short of T0+2P the first candidate
    // is still not asked...
    now = T0 + 2 * P - 1;
    const rBefore = await app.request("/x", { method: "POST" });
    expect(await rBefore.text()).toContain("from-second");
    expect(first.calls).toBe(2);

    // ...and at T0+2P it is: the second probe.
    now += 1;
    const rProbe2 = await app.request("/x", { method: "POST" });
    expect(await rProbe2.text()).toContain("from-second");
    expect(first.calls).toBe(3);
  }, 10_000);

  test("C4: a resumed probe walks on when the preferred candidate fails — and that move IS written", async () => {
    const T0 = 1_000_000;
    const P = ROUTE_PRIMARY_RETRY_DEFAULT_MS;
    let now = T0;
    let engineStopped = false;
    let glmUp = true;
    const first = candidate(() => (engineStopped ? unreachable("400") : retryableFailure()));
    const second = candidate(() => (glmUp ? okResponse("from-second") : retryableFailure()));
    const third = candidate(() => okResponse("from-third"));
    const app = bench(first, second, () => now, third);

    // T0: local fails, glm serves and is preferred.
    const r1 = await app.request("/x", { method: "POST" });
    expect(await r1.text()).toContain("from-second");

    // T0+P: the probe. The first candidate cannot be reached, so the request
    // resumes at glm — which fails it. The third candidate serves.
    engineStopped = true;
    glmUp = false;
    now = T0 + P;
    const rProbe = await app.request("/x", { method: "POST" });
    expect(rProbe.status).toBe(200);
    expect(await rProbe.text()).toContain("from-third");
    expect(first.calls).toBe(2);
    expect(second.calls).toBe(2);
    expect(third.calls).toBe(1);

    // THE PIN: that is a move of the preference, and it is written — the
    // request still held the preference it found on arrival (#1989). The next
    // request is served by the third candidate, asked first.
    now = T0 + P + 1_000;
    const rNext = await app.request("/x", { method: "POST" });
    expect(await rNext.text()).toContain("from-third");
    expect(first.calls).toBe(2);
    expect(second.calls).toBe(2);
    expect(third.calls).toBe(2);

    // The next probe resumes at the candidate preferred NOW (the third); glm,
    // which sits before it, is not asked.
    now = T0 + 2 * P;
    const rProbe2 = await app.request("/x", { method: "POST" });
    expect(await rProbe2.text()).toContain("from-third");
    expect(first.calls).toBe(3);
    expect(second.calls).toBe(2);
    expect(third.calls).toBe(3);
  }, 10_000);

  test("C5: the verdict is never folded into a combined answer — a resumed probe that fails answers with the preferred candidate's own failure", async () => {
    let now = 1_000_000;
    let engineStopped = false;
    let secondUp = true;
    const first = candidate(() => (engineStopped ? unreachable("503") : retryableFailure()));
    const second = candidate(() => (secondUp ? okResponse("from-second") : refusedKey()));
    const app = bench(first, second, () => now);

    // T0: the first candidate fails once, the second serves and is preferred.
    const r1 = await app.request("/x", { method: "POST" });
    expect(await r1.text()).toContain("from-second");

    // The probe: the first candidate cannot be reached, the request resumes
    // at the second — which rejects its key.
    engineStopped = true;
    secondUp = false;
    now += ROUTE_PRIMARY_RETRY_DEFAULT_MS;
    const rProbe = await app.request("/x", { method: "POST" });

    // THE PIN: the client reads the second candidate's own answer — a chain of
    // one, exactly as if the request had started there. Not a combined "All 2
    // providers failed" carrying the verdict: folded, a marked 503 behind a
    // rejected key turns into a terminal 400 (`exhaustedChainStatus`). And
    // the first candidate was asked once by this request, not again at the end.
    expect(rProbe.status).toBe(401);
    expect(await rProbe.text()).toContain("invalid api key");
    expect(rProbe.headers.get(RECOVERY_MARKER_HEADER)).toBeNull();
    expect(first.calls).toBe(2);
    expect(second.calls).toBe(2);
  }, 10_000);

  for (const [arm, status, marker] of [
    ["400", 400, CONNECTION_FAULT_HEADER],
    ["503", 503, RECOVERY_MARKER_HEADER],
  ] as const) {
    test(`C6 (${arm}, control): a request that is NOT the probe gets the verdict as before — the chain does not advance`, async () => {
      let engineStopped = false;
      const first = candidate(() => (engineStopped ? unreachable(arm) : okResponse("from-first")));
      const second = candidate(() => okResponse("from-second"));
      const app = bench(first, second, () => 1_000_000);

      // No detour: the first candidate serves, so the preference is on it.
      const r1 = await app.request("/x", { method: "POST" });
      expect(await r1.text()).toContain("from-first");

      // The first candidate cannot be reached: its verdict is the answer,
      // verbatim, and the second candidate is never asked. The resume is the
      // probe's alone.
      engineStopped = true;
      const r2 = await app.request("/x", { method: "POST" });
      expect(r2.status).toBe(status);
      expect(r2.headers.get(marker)).toBe(RECOVERY_MARKER_VALUE);
      expect(first.calls).toBe(2);
      expect(second.calls).toBe(0);
    }, 10_000);
  }

  for (const [arm, status, marker] of [
    ["400", 400, CONNECTION_FAULT_HEADER],
    ["503", 503, RECOVERY_MARKER_HEADER],
  ] as const) {
    test(`C7 (${arm}): the preferred candidate answers the verdict too → that verdict is the answer; the resumed probe does not advance`, async () => {
      let now = 1_000_000;
      let engineStopped = false;
      let linkDown = false;
      const first = candidate(() => (engineStopped ? unreachable(arm) : retryableFailure()));
      const second = candidate(() => (linkDown ? unreachable(arm) : okResponse("from-second")));
      const third = candidate(() => okResponse("from-third"));
      const app = bench(first, second, () => now, third);

      // T0: the first candidate fails once, the second serves and is preferred.
      const r1 = await app.request("/x", { method: "POST" });
      expect(await r1.text()).toContain("from-second");

      // The probe: the first candidate cannot be reached, the request resumes
      // at the second — and the link is down for that one too.
      engineStopped = true;
      linkDown = true;
      now += ROUTE_PRIMARY_RETRY_DEFAULT_MS;
      const rProbe = await app.request("/x", { method: "POST" });

      // THE PIN: the chain-safety rule holds for the resumed probe as for any
      // request — a network fault never advances it. The client reads the
      // preferred candidate's own verdict, with its marker, and the third
      // candidate is not asked. The resume is the FIRST candidate's alone: a
      // verdict from any other candidate is not resumed past.
      expect(rProbe.status).toBe(status);
      expect(rProbe.headers.get(marker)).toBe(RECOVERY_MARKER_VALUE);
      expect(first.calls).toBe(2);
      expect(second.calls).toBe(2);
      expect(third.calls).toBe(0);
    }, 10_000);
  }

  test("C8: a resumed probe announces the next hop of ITS OWN order — here the preferred candidate is the last one", async () => {
    const T0 = 1_000_000;
    let now = T0;
    let engineStopped = false;
    let deepseekKey = false;
    const first = candidate(() => (engineStopped ? unreachable("400") : retryableFailure()));
    const second = candidate(() =>
      engineStopped ? okResponse("from-second") : retryableFailure()
    );
    const third = candidate(() => (deepseekKey ? refusedKey() : okResponse("from-third")));
    const app = bench(first, second, () => now, third);

    // T0: local and glm both fail, deepseek serves and is preferred.
    const r1 = await app.request("/x", { method: "POST" });
    expect(await r1.text()).toContain("from-third");

    // The probe: local cannot be reached, the request resumes at deepseek —
    // which rejects its key. The walk goes on to the one candidate left, glm.
    engineStopped = true;
    deepseekKey = true;
    now = T0 + ROUTE_PRIMARY_RETRY_DEFAULT_MS;
    // The first announcement of a rejection goes to stderr; a repeated one
    // does not — so this test owns the "first" for its key.
    _resetCredentialRejectionNotices();
    const spy = stderrLines();
    let rProbe: Response;
    try {
      rProbe = await app.request("/x", { method: "POST" });
    } finally {
      spy.restore();
    }
    expect(rProbe.status).toBe(200);
    expect(await rProbe.text()).toContain("from-second");
    expect(first.calls).toBe(2);
    expect(second.calls).toBe(2);
    expect(third.calls).toBe(2);

    // THE PIN: the announcement names the hop the request really takes next.
    // The resumed order is local, deepseek, glm: after deepseek comes glm.
    // (Read as "the candidate after this one, around" it named local — the
    // candidate this request had just judged unreachable.)
    const notices = spy.lines.filter((l) => l.includes("rejected its credential"));
    expect(notices.length).toBe(1);
    expect(notices[0]).toContain("deepseek rejected its credential");
    expect(notices[0]).toContain("moving to glm");
    expect(notices[0]).not.toContain("moving to local");
  }, 10_000);
});

describe("#1996 follow-ups — the pins the review asked for", () => {
  test("S1 (sequential): preference on the 2nd, probe, the 1st AND the 2nd fail, the 3rd serves → the preference moves to the 3rd", async () => {
    const T0 = 1_000_000;
    let now = T0;
    let glmUp = true;
    const first = candidate(() => retryableFailure());
    const second = candidate(() => (glmUp ? okResponse("from-second") : retryableFailure()));
    const third = candidate(() => okResponse("from-third"));
    const app = bench(first, second, () => now, third);

    // T0: local fails, glm serves and is preferred.
    const r1 = await app.request("/x", { method: "POST" });
    expect(await r1.text()).toContain("from-second");

    // T0+P: the probe. The first candidate fails again — a failure the chain
    // advances on — and so does the second; the third serves.
    glmUp = false;
    now = T0 + ROUTE_PRIMARY_RETRY_DEFAULT_MS;
    const rProbe = await app.request("/x", { method: "POST" });
    expect(await rProbe.text()).toContain("from-third");
    expect(first.calls).toBe(2);
    expect(second.calls).toBe(2);
    expect(third.calls).toBe(1);

    // THE PIN: the preference MOVED to the third candidate. The probe's
    // request STARTED at the first (`startIndex` 0) but FOUND the preference
    // on the second (`prefAtStart` 1), which is still the stored one — so the
    // compare-and-set is written. The next request is served by the third
    // candidate, asked first. With `startIndex` in that condition the write
    // is refused, and that request starts at glm again.
    now = T0 + ROUTE_PRIMARY_RETRY_DEFAULT_MS + 1_000;
    const rNext = await app.request("/x", { method: "POST" });
    expect(await rNext.text()).toContain("from-third");
    expect(first.calls).toBe(2);
    expect(second.calls).toBe(2);
    expect(third.calls).toBe(2);
  }, 10_000);

  test("N1: a refused write does not re-anchor the period", async () => {
    const T0 = 1_000_000;
    const P = ROUTE_PRIMARY_RETRY_DEFAULT_MS;
    let now = T0;
    let glmUp = true;
    const first = candidate(() => retryableFailure());
    const second = holdable(() => (glmUp ? okResponse("from-second") : retryableFailure()));
    const third = candidate(() => okResponse("from-third"));
    const app = bench(first, second, () => now, third);

    // T0: the first candidate fails once, the second serves and is preferred.
    const r1 = await app.request("/x", { method: "POST" });
    expect(await r1.text()).toContain("from-second");

    // T0+100: request R starts on the preferred second candidate — and is
    // held there.
    const rEntered = second.arm();
    now = T0 + 100;
    const reqR = app.request("/x", { method: "POST" });
    try {
      await Promise.race([rEntered, afterMs(2_000)]);
      expect(first.calls).toBe(1); // R did not start at the first candidate
      expect(second.calls).toBe(2); // it reached the second

      // T0+200: the second candidate fails request Q; the third serves Q and
      // the preference MOVES to the third. Its period runs to T0+200+P.
      glmUp = false;
      now = T0 + 200;
      const rQ = await app.request("/x", { method: "POST" });
      expect(await rQ.text()).toContain("from-third");
      expect(third.calls).toBe(1);
    } finally {
      // The second candidate fails R too — after the move.
      second.open();
    }

    // T0+300: R advances and the third candidate serves it. R found the
    // preference on the second; the stored one is the third: a REFUSED write.
    now = T0 + 300;
    const rR = await reqR;
    expect(await rR.text()).toContain("from-third");

    // THE PIN: refused means NOTHING written — the period is not re-anchored
    // at R's success either. One millisecond short of T0+200+P the first
    // candidate is still not asked...
    now = T0 + 200 + P - 1;
    const rBefore = await app.request("/x", { method: "POST" });
    expect(await rBefore.text()).toContain("from-third");
    expect(first.calls).toBe(1);

    // ...and at T0+200+P it is: the period counted from the MOVE is over.
    // (Re-anchored at T0+300, it would end 100 ms later and this request
    // would start at the third candidate.)
    now += 1;
    const rProbe = await app.request("/x", { method: "POST" });
    expect(await rProbe.text()).toContain("from-third");
    expect(first.calls).toBe(2); // local, glm, deepseek: the probe's whole walk
    expect(second.calls).toBe(4); // r1, R (held), Q, the probe
    expect(third.calls).toBe(4); // Q, R, the request before the probe, the probe
  }, 10_000);

  test("N2: `busyAdvanced` is read before the first-candidate exception — a FIRST candidate that serves after a busy advance does not take the preference back", async () => {
    const T0 = 1_000_000;
    const P = ROUTE_PRIMARY_RETRY_DEFAULT_MS;
    let now = T0;
    let localUp = false;
    let glmFull = false;
    const first = candidate(() => (localUp ? okResponse("from-first") : retryableFailure()));
    const second = candidate(() => (glmFull ? busyExpiry("glm") : okResponse("from-second")));
    const app = bench(first, second, () => now);

    // T0: local fails, glm serves and is preferred.
    const r1 = await app.request("/x", { method: "POST" });
    expect(await r1.text()).toContain("from-second");

    // Local is back and glm is full. A request starts at glm (the
    // preference), its bounded wait expires there (#1973), and the walk
    // reaches the FIRST candidate — the request's last attempt — which serves.
    localUp = true;
    glmFull = true;
    const rBusy = await app.request("/x", { method: "POST" });
    expect(rBusy.status).toBe(200);
    expect(await rBusy.text()).toContain("from-first");
    expect(readStepSkip(rBusy)).toBeNull();
    expect(first.calls).toBe(2);
    expect(second.calls).toBe(2);

    // THE PIN: that success did not put the preference back on the first
    // candidate. `!busyAdvanced` is read first and the exception for the
    // first candidate (`idx === 0`) second — pinned as it is. The next request
    // starts at glm again; the probe returns the route to the first candidate
    // when the period ends. (With `!busyAdvanced` moved inside the second
    // disjunct, the next request starts at the first.)
    glmFull = false;
    const rNext = await app.request("/x", { method: "POST" });
    expect(await rNext.text()).toContain("from-second");
    expect(first.calls).toBe(2);
    expect(second.calls).toBe(3);

    // The period, anchored at T0, ends: the probe asks the first candidate.
    now = T0 + P;
    const rProbe = await app.request("/x", { method: "POST" });
    expect(await rProbe.text()).toContain("from-first");
    expect(first.calls).toBe(3);
    expect(second.calls).toBe(3);
  }, 10_000);
});
