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
 * #1996 follow-ups — the pins that review asked for:
 *
 *   S1  sequential: preference on the 2nd, probe, the 1st and the 2nd both
 *       fail, the 3rd serves → the preference moves to the 3rd;
 *   N1  a refused write does not re-anchor the period;
 *   N2  `busyAdvanced` is read before the first-candidate exception.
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
import { wrapAnthropicError } from "./shared/anthropic-error.js";
import { STEP_SKIP_HEADER, encodeStepSkipHeader, readStepSkip } from "./shared/step-skip.js";
import type { ModelHandler } from "./types.js";

const PAYLOAD = { model: "local-model" };

function okResponse(text: string): Response {
  return new Response(JSON.stringify({ type: "message", content: [{ type: "text", text }] }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

/** A retryable failure on this route (main's isRetryableError: 529 → advance). */
function overloaded(): Response {
  return new Response(
    JSON.stringify({ type: "error", error: { type: "overloaded_error", message: "overloaded" } }),
    { status: 529, headers: { "Content-Type": "application/json" } }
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
    const first = candidate(() => (firstUp ? okResponse("from-first") : overloaded()));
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
    const first = candidate(() => overloaded());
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
    const first = candidate(() => overloaded());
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
    const first = candidate(() => (firstUp ? okResponse("from-first") : overloaded()));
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
    const first = candidate(() => overloaded());
    const second = candidate(() => (glmDown ? overloaded() : okResponse("from-second")));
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
      const first = candidate(() => overloaded());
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
      return local === "up" ? okResponse("from-first") : overloaded();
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
      return local === "up" ? okResponse("from-first") : overloaded();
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
    const first = candidate(() => (localUp ? okResponse("from-first") : overloaded()));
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
    const first = candidate(() => (localUp ? okResponse("from-first") : overloaded()));
    const second = holdable(() => (glmUp ? okResponse("from-second") : overloaded()));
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
    const first = holdable(() => (localUp ? okResponse("from-first") : overloaded()));
    const second = candidate(() => (glmUp ? okResponse("from-second") : overloaded()));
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

describe("#1996 follow-ups — the pins the review asked for", () => {
  test("S1 (sequential): preference on the 2nd, probe, the 1st AND the 2nd fail, the 3rd serves → the preference moves to the 3rd", async () => {
    const T0 = 1_000_000;
    let now = T0;
    let glmUp = true;
    const first = candidate(() => overloaded());
    const second = candidate(() => (glmUp ? okResponse("from-second") : overloaded()));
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
    const first = candidate(() => overloaded());
    const second = holdable(() => (glmUp ? okResponse("from-second") : overloaded()));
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
    const first = candidate(() => (localUp ? okResponse("from-first") : overloaded()));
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
