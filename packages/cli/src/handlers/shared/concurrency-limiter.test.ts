import { describe, test, expect } from "bun:test";
import {
  ConcurrencyLimiter,
  ProbeNoSlotError,
  StepBusyError,
  describeConcurrencyCap,
  holdSlotForResponseBody,
  isClientGoneError,
  releaseHeldSlot,
  setSlotHoldCeilingForTests,
  slotHoldDisabled,
} from "./concurrency-limiter.js";
import { settleWithin } from "../../test-support/settle-within.js";

/**
 * ConcurrencyLimiter — per-instance async semaphore for remote transports.
 *
 * Why these tests exist: the limiter replaced LocalModelQueue for the transport
 * maxConcurrency path (LocalModelQueue is a global singleton whose shared
 * maxParallel is mutated per-override — capping a second provider through it
 * would tangle caps). These tests pin the contract that matters for the proxy:
 * cap is respected, release is FIFO, extras queue without rejecting (never-hang).
 */
describe("ConcurrencyLimiter", () => {
  test("rejects construction with non-positive max", () => {
    expect(() => new ConcurrencyLimiter(0, "x")).toThrow();
    expect(() => new ConcurrencyLimiter(-1, "x")).toThrow();
  });

  test("runs tasks concurrently up to the cap", async () => {
    const limiter = new ConcurrencyLimiter(2, "test");
    let active = 0;
    let peak = 0;
    const track = async () => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 10));
      active--;
    };
    await Promise.all(Array.from({ length: 6 }, () => limiter.run(track)));
    expect(peak).toBe(2); // never exceeded the cap
    expect(limiter.activeCount).toBe(0);
    expect(limiter.queuedCount).toBe(0);
  });

  test("never exceeds cap=1 (strict serialization)", async () => {
    const limiter = new ConcurrencyLimiter(1, "serial");
    let active = 0;
    let peak = 0;
    const track = async () => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 5));
      active--;
    };
    await Promise.all(Array.from({ length: 5 }, () => limiter.run(track)));
    expect(peak).toBe(1);
  });

  test("queues extras in FIFO order and releases them as slots free", async () => {
    const limiter = new ConcurrencyLimiter(1, "fifo");
    const order: string[] = [];
    const task = (label: string) =>
      limiter.run(async () => {
        order.push(`start:${label}`);
        await new Promise((r) => setTimeout(r, 10));
        order.push(`end:${label}`);
      });

    const p = Promise.all([task("a"), task("b"), task("c")]);
    // Under cap=1, a must fully finish before b starts, b before c.
    await p;
    expect(order).toEqual([
      "start:a",
      "end:a",
      "start:b",
      "end:b",
      "start:c",
      "end:c",
    ]);
  });

  test("never rejects — even many tasks beyond cap all complete", async () => {
    const limiter = new ConcurrencyLimiter(2, "never-reject");
    let completed = 0;
    const task = async () => {
      await new Promise((r) => setTimeout(r, 2));
      completed++;
    };
    const results = await Promise.allSettled(
      Array.from({ length: 50 }, () => limiter.run(task))
    );
    expect(results.every((r) => r.status === "fulfilled")).toBe(true);
    expect(completed).toBe(50);
  });

  test("propagates task rejection and still releases the slot", async () => {
    const limiter = new ConcurrencyLimiter(1, "reject-prop");
    let secondRan = false;

    const first = limiter.run(async () => {
      throw new Error("boom");
    });
    // `settleWithin`, not `expect(first).rejects`: under a mutant that leaves
    // `first` pending this line goes red by name instead of suspending the run
    // (the helper's comment has the measurement).
    expect(await settleWithin(first, 1000)).toEqual({
      status: "rejected",
      reason: new Error("boom"),
    });

    // Slot must have been released despite the throw.
    await limiter.run(async () => {
      secondRan = true;
    });
    expect(secondRan).toBe(true);
    expect(limiter.activeCount).toBe(0);
  });

  // ── #431: bounded queue wait (busy skip) ──────────────────────────────────

  test("#431: a bounded wait that expires rejects with StepBusyError", async () => {
    const limiter = new ConcurrencyLimiter(1, "busy");
    let releaseHolder!: () => void;
    const holder = limiter.run(
      () => new Promise<void>((r) => { releaseHolder = r; })
    );
    await new Promise((r) => setTimeout(r, 5)); // holder has the slot

    const t0 = Date.now();
    const outcome = await settleWithin(
      limiter.run(async () => "never", 50),
      1000
    );
    expect(outcome).toEqual({ status: "rejected", reason: expect.any(StepBusyError) });
    expect(Date.now() - t0).toBeGreaterThanOrEqual(45); // it really waited
    releaseHolder();
    await holder;
  });

  test("#431: a busy timeout does NOT leak the slot — the next task still runs", async () => {
    const limiter = new ConcurrencyLimiter(1, "busy-leak");
    let releaseHolder!: () => void;
    const holder = limiter.run(
      () => new Promise<void>((r) => { releaseHolder = r; })
    );
    await new Promise((r) => setTimeout(r, 5));

    // The abandoned waiter's resolver must be GONE from the queue: a freed
    // slot that wakes it would decrement `active` for a waiter that never
    // increments — the slot disappears for every later task.
    const outcome = await settleWithin(
      limiter.run(async () => "x", 20),
      1000
    );
    expect(outcome).toEqual({ status: "rejected", reason: expect.any(StepBusyError) });
    releaseHolder();
    await holder;

    let ran = false;
    await limiter.run(async () => { ran = true; }, 20);
    expect(ran).toBe(true);
    expect(limiter.activeCount).toBe(0);
    expect(limiter.queuedCount).toBe(0);
  });

  test("#431: without a budget the FIFO wait stays unbounded (pre-#431 behavior)", async () => {
    const limiter = new ConcurrencyLimiter(1, "unbounded");
    let releaseHolder!: () => void;
    const holder = limiter.run(
      () => new Promise<void>((r) => { releaseHolder = r; })
    );
    await new Promise((r) => setTimeout(r, 5));

    let ran = false;
    const waiter = limiter.run(async () => { ran = true; }); // no budget arg
    await new Promise((r) => setTimeout(r, 40));
    expect(ran).toBe(false); // still waiting — no silent timeout
    releaseHolder();
    await holder;
    await waiter;
    expect(ran).toBe(true);
  });

  test("#431: budget 0 means no bound, not an instant timeout", async () => {
    const limiter = new ConcurrencyLimiter(1, "zero-off");
    let releaseHolder!: () => void;
    const holder = limiter.run(
      () => new Promise<void>((r) => { releaseHolder = r; })
    );
    await new Promise((r) => setTimeout(r, 5));

    let ran = false;
    const waiter = limiter.run(async () => { ran = true; }, 0);
    await new Promise((r) => setTimeout(r, 30));
    expect(ran).toBe(false);
    releaseHolder();
    await holder;
    await waiter;
    expect(ran).toBe(true);
  });

  test("#431 CR: a grant racing the timeout is RUN, not abandoned (no stranded waiters)", async () => {
    const limiter = new ConcurrencyLimiter(1, "race");
    let releaseHolder!: () => void;
    const holder = limiter.run(
      () => new Promise<void>((r) => { releaseHolder = r; })
    );
    await new Promise((r) => setTimeout(r, 5));

    // The race window — the timeout settling the race WHILE the release
    // already shifted our resolver out of the FIFO — lives INSIDE one
    // microtask drain: a separate release timer can never reach it (each
    // timer's microtasks drain fully before the next macrotask). So the
    // release rides the SAME drain as the limiter's timeout callback: wrap
    // setTimeout for exactly the limiter's timer, and queueMicrotask the
    // release right after its callback. Production hits the same shape when
    // the holder's task completes in the same event-loop turn as the budget
    // timer. Pre-fix, the continuation then found indexOf === -1 and STILL
    // threw StepBusyError — a GRANTED slot abandoned, nobody re-transmits
    // it, every later waiter strands while `active` undercounts by one.
    let ran = false;
    const realSetTimeout = globalThis.setTimeout;
    (globalThis as any).setTimeout = ((fn: any, ms?: number, ...rest: any[]) =>
      realSetTimeout((...args: any[]) => {
        fn(...args);
        queueMicrotask(() => releaseHolder());
      }, ms, ...rest)) as any;
    let waiter: Promise<void>;
    try {
      waiter = limiter.run(async () => { ran = true; }, 20);
    } finally {
      (globalThis as any).setTimeout = realSetTimeout;
    }

    await waiter; // never rejects under the fix — the granted slot runs the task
    expect(ran).toBe(true);
    await holder;
    expect(limiter.activeCount).toBe(0);
    expect(limiter.queuedCount).toBe(0);
  });
});

// ── #1635: a queued waiter whose client left leaves the FIFO ────────────────
//
// The hub's glm-5.4 queue metastasized on 10/12: a client that gave up kept
// its place, and when its turn came the hub called z.ai anyway — the corpse
// lines (`stop=client-cancel` under 1 s after a 20-min wait). Since #1497
// holds a slot to the end of the body, those corpses also carried a full
// body lease each, so every impatient client re-sent behind the dead copy of
// its own request. These pins hold the four ends: the splice, the rejection's
// shape, the counts, and the grant-race fall-through.
describe("ConcurrencyLimiter client-gone waiters (#1635)", () => {
  test("an aborted waiter is spliced out, rejects AbortError-shaped, and its task never runs", async () => {
    const limiter = new ConcurrencyLimiter(1, "client-gone");
    let releaseHolder!: () => void;
    const holder = limiter.run(
      () => new Promise<void>((r) => { releaseHolder = r; })
    );
    await new Promise((r) => setTimeout(r, 5));

    const controller = new AbortController();
    let waiterRan = false;
    const waiter = limiter.run(async () => { waiterRan = true; }, undefined, controller.signal);
    await new Promise((r) => setTimeout(r, 5));
    expect(limiter.queuedCount).toBe(1); // it WAS queued

    controller.abort(); // the client leaves while queued
    const outcome = await settleWithin(waiter, 1000);
    expect(outcome).toEqual({ status: "rejected", reason: expect.any(Error) });
    expect((outcome as { status: "rejected"; reason: Error }).reason.name).toBe("AbortError");
    expect(waiterRan).toBe(false);          // its task never ran
    expect(limiter.queuedCount).toBe(0);    // its resolver is gone from the FIFO

    // The freed slot still serves the NEXT waiter, and no slot leaked.
    releaseHolder();
    await holder;
    let nextRan = false;
    await limiter.run(async () => { nextRan = true; });
    expect(nextRan).toBe(true);
    expect(limiter.activeCount).toBe(0);
    expect(limiter.queuedCount).toBe(0);
  });

  test("an already-aborted signal never orders into the FIFO at all", async () => {
    const limiter = new ConcurrencyLimiter(1, "already-gone");
    let releaseHolder!: () => void;
    const holder = limiter.run(
      () => new Promise<void>((r) => { releaseHolder = r; })
    );
    await new Promise((r) => setTimeout(r, 5));

    const controller = new AbortController();
    controller.abort();
    const outcome = await settleWithin(
      limiter.run(async () => "never", undefined, controller.signal),
      1000
    );
    expect(outcome.status).toBe("rejected");
    expect((outcome as { status: "rejected"; reason: Error }).reason.name).toBe("AbortError");
    // No resolver was pushed: the queue never held this waiter.
    expect(limiter.queuedCount).toBe(0);
    releaseHolder();
    await holder;
    expect(limiter.activeCount).toBe(0);
  });

  // Review of PR #1638: the pin above holds the ONLY slot, so it proved the
  // check for the full-cap branch alone. The 429 ladder sleeps OUTSIDE the
  // slot, so its retry arrives on a FREE one — and there a client that had
  // already left was admitted: the task ran for nobody.
  test("an already-aborted signal is refused on a FREE slot too — the task never runs, nothing is counted", async () => {
    const limiter = new ConcurrencyLimiter(1, "already-gone-free");
    const controller = new AbortController();
    controller.abort();
    let ran = false;
    const outcome = await settleWithin(
      limiter.run(
        async () => {
          ran = true;
        },
        undefined,
        controller.signal
      ),
      1000
    );
    expect(outcome.status).toBe("rejected");
    const reason = (outcome as { status: "rejected"; reason: Error }).reason;
    expect(reason.name).toBe("AbortError");
    // The transports' and the handler's gate: a refusal, not a fetch abort.
    expect(isClientGoneError(reason)).toBe(true);
    expect(ran).toBe(false);
    expect(limiter.activeCount).toBe(0);
    expect(limiter.queuedCount).toBe(0);

    // Nothing leaked: the next caller finds the whole cap.
    expect(await limiter.run(async () => "served")).toBe("served");
    expect(limiter.activeCount).toBe(0);
  });

  test("acquire refuses an already-aborted signal on a free slot — no release to hand out", async () => {
    const limiter = new ConcurrencyLimiter(2, "already-gone-acquire");
    const controller = new AbortController();
    controller.abort();
    const outcome = await settleWithin(limiter.acquire(undefined, controller.signal), 1000);
    expect(outcome.status).toBe("rejected");
    expect(isClientGoneError((outcome as { status: "rejected"; reason: Error }).reason)).toBe(true);
    expect(limiter.activeCount).toBe(0);
  });

  // Control: the signal is read at ADMISSION, and not again — a client that
  // leaves after its slot was taken does not lose it (the body hold and the
  // fetch own that, #1487 / #1209).
  test("a signal that aborts AFTER admission does not disturb the running task", async () => {
    const limiter = new ConcurrencyLimiter(1, "leaves-after-admission");
    const controller = new AbortController();
    let finish!: (value: string) => void;
    const task = limiter.run(
      () =>
        new Promise<string>((r) => {
          finish = r;
        }),
      undefined,
      controller.signal
    );
    await new Promise((r) => setTimeout(r, 5));
    expect(limiter.activeCount).toBe(1);
    controller.abort();
    await new Promise((r) => setTimeout(r, 5));
    expect(limiter.activeCount).toBe(1); // held to the task's end
    finish("done");
    expect(await task).toBe("done");
    expect(limiter.activeCount).toBe(0);
  });

  test("a waiter without a signal keeps today's unbounded FIFO wait", async () => {
    const limiter = new ConcurrencyLimiter(1, "no-signal");
    let releaseHolder!: () => void;
    const holder = limiter.run(
      () => new Promise<void>((r) => { releaseHolder = r; })
    );
    await new Promise((r) => setTimeout(r, 5));

    let ran = false;
    const waiter = limiter.run(async () => { ran = true; }); // no signal — legacy caller
    await new Promise((r) => setTimeout(r, 30));
    expect(ran).toBe(false); // still queued, no silent timeout, no silent abort
    releaseHolder();
    await holder;
    await waiter;
    expect(ran).toBe(true);
  });

  test("#1635 CR: an abort racing the grant is RUN, not abandoned (no stranded waiters)", async () => {
    const limiter = new ConcurrencyLimiter(1, "abort-race");
    let releaseHolder!: () => void;
    const holder = limiter.run(
      () => new Promise<void>((r) => { releaseHolder = r; })
    );
    await new Promise((r) => setTimeout(r, 5));

    const controller = new AbortController();
    let ran = false;
    const waiter = limiter.run(async () => { ran = true; }, undefined, controller.signal);
    await new Promise((r) => setTimeout(r, 5));

    // The race window — the abort settling the outcome WHILE the release
    // already shifted our resolver out of the FIFO — lives inside one
    // microtask drain: `abort()` queues the await continuation, then the
    // SYNCHRONOUS release below runs before that continuation, shifting and
    // waking our resolver. Pre-fix thinking ("abort ⇒ always throw") would
    // abandon a GRANTED slot: nobody re-transmits it, every later waiter
    // strands while `active` undercounts by one. The fix falls through and
    // runs the task on the slot it holds — same CR-minor reasoning as the
    // #431 timeout race.
    controller.abort();
    releaseHolder();

    await waiter; // never rejects under the fix — the granted slot runs the task
    expect(ran).toBe(true);
    await holder;
    expect(limiter.activeCount).toBe(0);
    expect(limiter.queuedCount).toBe(0);
  });

  // PR #1638 review, nit L4 — `raceTheWait`'s `finally` removes the abort
  // listener, and nothing held it there. The race has THREE exits (the grant,
  // the budget, the client's abort) and the listener is registered on the
  // CLIENT's request signal, which outlives the wait: a served request's
  // signal lives on through its whole stream. A mutant that drops the
  // `removeEventListener` line leaves one closure per served waiter reachable
  // from a signal nobody will read again. The stub counts both calls; `trip`
  // fires whatever listener is still registered, so the abort leg is driven
  // through the stub too rather than through a real AbortController.
  function countingSignal(): {
    signal: AbortSignal;
    counts: () => { added: number; removed: number };
    trip: () => void;
  } {
    let added = 0;
    let removed = 0;
    let listener: (() => void) | undefined;
    const signal = {
      aborted: false,
      addEventListener(type: string, fn: () => void) {
        if (type !== "abort") throw new Error(`unexpected listener: ${type}`);
        added++;
        listener = fn;
      },
      removeEventListener(type: string, fn: () => void) {
        if (type !== "abort") throw new Error(`unexpected removal: ${type}`);
        removed++;
        if (listener === fn) listener = undefined;
      },
    };
    return {
      signal: signal as unknown as AbortSignal,
      counts: () => ({ added, removed }),
      trip: () => listener?.(),
    };
  }

  test("the abort listener is removed on EVERY exit of the race: grant, budget, abort", async () => {
    // 1. The GRANT — the exit every served waiter takes.
    {
      const limiter = new ConcurrencyLimiter(1, "listener-grant");
      const holder = await limiter.acquire(); // takes the only slot
      const client = countingSignal();
      const waiter = limiter.acquire(undefined, client.signal);
      await new Promise((r) => setTimeout(r, 5));
      expect(client.counts()).toEqual({ added: 1, removed: 0 }); // registered while it waits

      holder(); // the grant — the exit every served waiter takes
      const release = await waiter;
      expect(client.counts()).toEqual({ added: 1, removed: 1 }); // and gone once granted
      release();
      expect(limiter.activeCount).toBe(0);
    }

    // 2. The BUDGET — a waiter that times out leaves nothing on the signal.
    {
      const limiter = new ConcurrencyLimiter(1, "listener-budget");
      const holder = await limiter.acquire(); // the slot is taken, so the waiter races
      const client = countingSignal();
      const outcome = await settleWithin(limiter.acquire(15, client.signal), 1000);
      expect(outcome.status).toBe("rejected");
      expect((outcome as { status: "rejected"; reason: Error }).reason).toBeInstanceOf(StepBusyError);
      expect(client.counts()).toEqual({ added: 1, removed: 1 });
      expect(limiter.queuedCount).toBe(0);
      holder();
      expect(limiter.activeCount).toBe(0);
    }

    // 3. The ABORT — the splice; the listener it fired is removed as well.
    {
      const limiter = new ConcurrencyLimiter(1, "listener-abort");
      const holder = await limiter.acquire();
      const client = countingSignal();
      const waiter = limiter.acquire(undefined, client.signal);
      await new Promise((r) => setTimeout(r, 5));
      expect(client.counts()).toEqual({ added: 1, removed: 0 });

      client.trip();
      const outcome = await settleWithin(waiter, 1000);
      expect(outcome.status).toBe("rejected");
      expect((outcome as { status: "rejected"; reason: Error }).reason.name).toBe("AbortError");
      expect(client.counts()).toEqual({ added: 1, removed: 1 });
      expect(limiter.queuedCount).toBe(0);
      holder();
      expect(limiter.activeCount).toBe(0);
    }
  });
});

// ── #1487: the slot covers the response BODY, not the headers ───────────────
//
// `fetch` settles when the headers arrive. `limiter.run(fetch)` gave the slot
// back at that moment, and the SSE body was streamed outside it — on a backend
// that answers headers on admission, a cap of N bounded admissions per header
// round-trip, not the concurrent generations. These pins hold the three ends
// of a held body (last read, error, cancel), the single release, and the two
// abandonments this proxy actually performs on a held body: a non-ok probe
// that reads a CLONE and leaves the original, and a rate-limit peek that
// cancels both branches of a tee. A slot either abandonment left taken would
// park every later request to the endpoint in the unbounded FIFO.
describe("ConcurrencyLimiter.acquire (#1487)", () => {
  test("hands out an idempotent release: a double release frees no slot", async () => {
    const limiter = new ConcurrencyLimiter(1, "acquire");
    const first = await limiter.acquire();
    expect(limiter.activeCount).toBe(1);

    let secondGranted = false;
    const secondP = limiter.acquire().then((r) => {
      secondGranted = true;
      return r;
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(secondGranted).toBe(false); // the only slot is taken

    first();
    first(); // a second call — by a ceiling firing after a read, or a discard after an end
    const second = await secondP;
    expect(limiter.activeCount).toBe(1); // the SECOND holder's slot: `first` freed exactly one
    expect(limiter.queuedCount).toBe(0);
    second();
    expect(limiter.activeCount).toBe(0);
  });

  test("keeps #431's budget: an expired bounded wait rejects with StepBusyError", async () => {
    const limiter = new ConcurrencyLimiter(1, "acquire-busy");
    const release = await limiter.acquire();
    try {
      expect(await settleWithin(limiter.acquire(20), 1000)).toEqual({
        status: "rejected",
        reason: expect.any(StepBusyError),
      });
    } finally {
      release();
    }
    // The abandoned waiter is gone from the queue: the freed slot is the next task's.
    await limiter.run(async () => {}, 20);
    expect(limiter.activeCount).toBe(0);
  });
});

/**
 * #1636 — a liveness probe never QUEUES.
 *
 * The incident: the probe waited in the FIFO like any request, so on a long
 * queue it died of its OWN deadline while the hub was healthy — the signature
 * #1239 removed from the overload patience, left standing in the queue.
 *
 * These are the limiter's own pins (the end-to-end ones live in
 * `liveness-probe-queue-bypass.test.ts`): a probe on a FULL cap is refused at
 * once, with the queue left EXACTLY as it was — the count of waiters is the
 * measurement, so a probe that took a place (and left a corpse behind when the
 * slot was handed on) cannot pass. A NORMAL request keeps waiting, and a probe
 * on a FREE slot takes it as today.
 */
describe("ConcurrencyLimiter probe refusal (#1636)", () => {
  test("a probe on a FULL cap is refused at once, and the queue is left untouched", async () => {
    const limiter = new ConcurrencyLimiter(1, "probe");
    const release = await limiter.acquire();
    // Two normal waiters, in the FIFO: the queue a probe must not touch.
    const waiterA = limiter.acquire();
    const waiterB = limiter.acquire();
    await new Promise((r) => setTimeout(r, 10));
    expect(limiter.queuedCount).toBe(2);
    expect(limiter.activeCount).toBe(1);

    const probe = limiter.acquire(undefined, undefined, { livenessProbe: true });
    const settled = await settleWithin(probe, 500);
    expect(settled).toEqual({ status: "rejected", reason: expect.any(ProbeNoSlotError) });
    if (settled.status === "rejected") {
      // The refusal says how many were ALREADY waiting — the probe counted
      // them, it did not join them.
      expect((settled.reason as ProbeNoSlotError).queued).toBe(2);
    }
    // The queue is unchanged: two waiters, exactly as before the probe.
    expect(limiter.queuedCount).toBe(2);
    expect(limiter.activeCount).toBe(1);

    // The FIFO still hands the slots out in order — a corpse left by the probe
    // would have taken the first one and starved the second.
    release();
    const a = await waiterA;
    expect(limiter.queuedCount).toBe(1);
    a();
    const b = await waiterB;
    expect(limiter.queuedCount).toBe(0);
    b();
    expect(limiter.activeCount).toBe(0);
  });

  test("a NORMAL request on a full cap still WAITS in the FIFO", async () => {
    const limiter = new ConcurrencyLimiter(1, "normal");
    const release = await limiter.acquire();
    const waiter = limiter.acquire();
    await new Promise((r) => setTimeout(r, 10));

    expect(limiter.queuedCount).toBe(1);
    // Still waiting — not refused, not rejected.
    expect(await settleWithin(waiter, 50)).toEqual({ status: "pending", afterMs: 50 });

    release();
    const granted = await waiter;
    expect(limiter.activeCount).toBe(1);
    granted();
    expect(limiter.activeCount).toBe(0);
    expect(limiter.queuedCount).toBe(0);
  });

  test("a probe on a FREE slot takes it, as any request does", async () => {
    const limiter = new ConcurrencyLimiter(1, "free");
    const release = await limiter.acquire(undefined, undefined, { livenessProbe: true });
    expect(limiter.activeCount).toBe(1);
    expect(limiter.queuedCount).toBe(0);
    release();
    expect(limiter.activeCount).toBe(0);
  });
});

/** A body whose chunks, end and failure the test drives by hand. */
function openBody() {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c;
    },
  });
  const encoder = new TextEncoder();
  return {
    body,
    push: (text: string) => controller.enqueue(encoder.encode(text)),
    close: () => controller.close(),
    fail: (err: unknown) => controller.error(err),
  };
}

const decode = (chunk: Uint8Array | undefined) => new TextDecoder().decode(chunk);

describe("holdSlotForResponseBody (#1487)", () => {
  test("the slot stays taken through the last read, and frees on it", async () => {
    const limiter = new ConcurrencyLimiter(1, "body");
    const release = await limiter.acquire();
    const up = openBody();
    const held = holdSlotForResponseBody(new Response(up.body, { status: 200 }), release, "body");

    const reader = held.body!.getReader();
    up.push("first frame\n");
    expect(decode((await reader.read()).value)).toBe("first frame\n");
    // Headers arrived AND a chunk was read: the generation is still running.
    await new Promise((r) => setTimeout(r, 20));
    expect(limiter.activeCount).toBe(1);

    up.push("last frame\n");
    up.close();
    expect(decode((await reader.read()).value)).toBe("last frame\n");
    expect(limiter.activeCount).toBe(1); // one chunk short of the end
    expect((await reader.read()).done).toBe(true);
    expect(limiter.activeCount).toBe(0); // the last read
  });

  test("the held response is the upstream's: status, headers and bytes unchanged", async () => {
    const limiter = new ConcurrencyLimiter(1, "same");
    const release = await limiter.acquire();
    const up = openBody();
    const held = holdSlotForResponseBody(
      new Response(up.body, {
        status: 200,
        headers: { "content-type": "text/event-stream", "x-up": "1" },
      }),
      release,
      "same"
    );
    expect(held.status).toBe(200);
    expect(held.headers.get("content-type")).toBe("text/event-stream");
    expect(held.headers.get("x-up")).toBe("1");
    up.push("data: a\n\ndata: b\n\n");
    up.close();
    expect(await held.text()).toBe("data: a\n\ndata: b\n\n");
    expect(limiter.activeCount).toBe(0);
  });

  test("a read error releases the slot and reaches the consumer unchanged", async () => {
    const limiter = new ConcurrencyLimiter(1, "error");
    const release = await limiter.acquire();
    const up = openBody();
    const held = holdSlotForResponseBody(new Response(up.body), release, "error");
    const reader = held.body!.getReader();
    up.fail(new Error("socket died"));

    // A mutant that swallows the error leaves this read pending: the red is
    // then `status: "pending"`, by this test's name.
    expect(await settleWithin(reader.read(), 1000)).toEqual({
      status: "rejected",
      reason: new Error("socket died"),
    });
    expect(limiter.activeCount).toBe(0);
  });

  test("a cancel releases the slot and reaches the upstream body", async () => {
    const limiter = new ConcurrencyLimiter(1, "cancel");
    const release = await limiter.acquire();
    const cancelled: unknown[] = [];
    // One underlying source: `start` and `cancel` are its two callbacks. (The
    // constructor's SECOND argument is a queuing strategy — a `cancel` there is
    // never registered, which is how this pin first read a clean `[]`.)
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new Uint8Array([1]));
      },
      cancel(reason: unknown) {
        cancelled.push(reason ?? "no reason");
      },
    });
    const held = holdSlotForResponseBody(new Response(body), release, "cancel");
    await held.body!.getReader().cancel("client left");

    expect(limiter.activeCount).toBe(0);
    expect(cancelled).toEqual(["client left"]); // the upstream generation is stopped, not left running
  });

  test("releases exactly once: an ended body, then an explicit release, frees one slot", async () => {
    const limiter = new ConcurrencyLimiter(1, "once");
    let releaseCalls = 0;
    const release = await limiter.acquire();
    const up = openBody();
    const held = holdSlotForResponseBody(
      new Response(up.body),
      () => {
        releaseCalls++;
        release();
      },
      "once"
    );
    up.push("x");
    up.close();
    await held.text();
    expect(releaseCalls).toBe(1);
    releaseHeldSlot(held); // the ladder's discard, arriving after the fact
    expect(releaseCalls).toBe(1);
    expect(limiter.activeCount).toBe(0);
  });

  test("a response without a body releases its slot before it is returned", async () => {
    const limiter = new ConcurrencyLimiter(1, "no-body");
    const release = await limiter.acquire();
    const held = holdSlotForResponseBody(new Response(null, { status: 204 }), release, "no-body");
    expect(held.status).toBe(204);
    expect(limiter.activeCount).toBe(0);
  });

  test("an explicit release frees a discarded body nobody will read", async () => {
    const limiter = new ConcurrencyLimiter(1, "discard");
    const release = await limiter.acquire();
    const up = openBody();
    const held = holdSlotForResponseBody(
      new Response(up.body, { status: 429 }),
      release,
      "discard"
    );

    // The 429 ladder's case: a body that never arrives is never read.
    let waiterRan = false;
    const waiter = limiter.run(async () => {
      waiterRan = true;
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(waiterRan).toBe(false);

    releaseHeldSlot(held);
    await waiter;
    expect(waiterRan).toBe(true);
    expect(limiter.activeCount).toBe(0);
  });

  // The handler's non-ok probe reads `response.clone()` and may then replace
  // the response without reading the original (patient backoff, policy retry,
  // 401 re-auth). The clone is a tee: reading ONE branch to its end must drain
  // the held source — a tee that stalled behind the unread branch would leak
  // every non-ok response's slot to the ceiling.
  test("a clone read to its end releases the slot; the original stays readable", async () => {
    const limiter = new ConcurrencyLimiter(1, "clone");
    const release = await limiter.acquire();
    const up = openBody();
    up.push('{"error":"rate limited"}');
    up.close();
    const held = holdSlotForResponseBody(new Response(up.body, { status: 429 }), release, "clone");

    expect(await held.clone().text()).toBe('{"error":"rate limited"}');
    expect(limiter.activeCount).toBe(0);
    expect(await held.text()).toBe('{"error":"rate limited"}'); // the error path still has its body
  });

  // `peekStreamStart` tees's the body, sniffs one branch, and on a rate limit
  // cancels BOTH — the tee cancels its source only once every branch is gone.
  test("both branches of a tee cancelled release the slot; one does not", async () => {
    const limiter = new ConcurrencyLimiter(1, "tee");
    const release = await limiter.acquire();
    const up = openBody();
    up.push("event: error\n");
    const held = holdSlotForResponseBody(new Response(up.body), release, "tee");
    const [sniff, full] = held.body!.tee();

    // A tee hands the source its cancel only once EVERY branch is gone, so the
    // first branch's promise settles with the second's — awaiting it here would
    // wait on the very assertion the next line makes.
    const sniffCancelled = sniff.cancel();
    await new Promise((r) => setTimeout(r, 10));
    expect(limiter.activeCount).toBe(1); // the full-stream branch may still be handed downstream
    await full.cancel();
    await sniffCancelled;
    expect(limiter.activeCount).toBe(0);
  });

  test("the ceiling releases a slot nobody reads, and the body stays readable", async () => {
    const limiter = new ConcurrencyLimiter(1, "ceiling");
    const release = await limiter.acquire();
    setSlotHoldCeilingForTests(20);
    const lines: string[] = [];
    const realLog = console.log;
    console.log = (...a: unknown[]) => void lines.push(a.join(" "));
    try {
      const up = openBody();
      const held = holdSlotForResponseBody(new Response(up.body), release, "ceiling");
      await new Promise((r) => setTimeout(r, 60));
      expect(limiter.activeCount).toBe(0);
      const ceilingLines = lines.filter((l) => l.includes("[Concurrency] ceiling:"));
      expect(ceilingLines.some((l) => l.includes("(#1487)"))).toBe(true);

      up.push("still open\n");
      up.close();
      expect(await held.text()).toBe("still open\n"); // confined, not severed
    } finally {
      console.log = realLog;
      setSlotHoldCeilingForTests(null);
    }
  });

  // `main` (#1497) and `replatform/v14` (#1510) carry the same hold, but only
  // v14 unref'd the ceiling timer. Measured on bun 1.3.13: a ref'd timer is
  // what keeps a process alive (a bare script with one 3 s timer lived
  // 3 359 ms; the same timer unref'd, 155 ms). The ceiling is a safety net,
  // not work in flight: an abandoned body must hold a SLOT, never the process.
  test("the ceiling timer is unref'd: an abandoned body holds a slot, not the process", async () => {
    const limiter = new ConcurrencyLimiter(1, "unref");
    const release = await limiter.acquire();
    const CEILING_MS = 7_654_321; // distinctive: the only timer armed this long
    setSlotHoldCeilingForTests(CEILING_MS);
    // The handle is private to the wrapper, so read it where it is minted.
    const realSetTimeout = setTimeout;
    const minted: Array<{ hasRef?: () => boolean }> = [];
    globalThis.setTimeout = ((fn: () => void, ms?: number) => {
      const handle = realSetTimeout(fn, ms) as unknown as { hasRef?: () => boolean };
      if (ms === CEILING_MS) minted.push(handle);
      return handle;
    }) as unknown as typeof setTimeout;
    let held: Response | undefined;
    try {
      const up = openBody();
      held = holdSlotForResponseBody(new Response(up.body), release, "unref");
      expect(minted.length).toBe(1);
      // The probe is real, not vacuous: bun and node both answer hasRef().
      expect(typeof minted[0].hasRef).toBe("function");
      expect(minted[0].hasRef!()).toBe(false);
      expect(limiter.activeCount).toBe(1); // unref'd is NOT released: the slot is still held
    } finally {
      // Runs on the red path too: a ref'd timer must never outlive this test.
      await held?.body?.cancel().catch(() => {});
      globalThis.setTimeout = realSetTimeout;
      setSlotHoldCeilingForTests(null);
    }
    expect(limiter.activeCount).toBe(0);
  });
});

describe("describeConcurrencyCap (#1487 (2))", () => {
  test("says nothing when no cap is declared", () => {
    expect(describeConcurrencyCap(undefined, true, "GLM")).toBeNull();
    expect(describeConcurrencyCap(undefined, false, "GLM")).toBeNull();
  });

  test("announces the cap exactly as before when a limiter is built", () => {
    expect(describeConcurrencyCap(6, true, "GLM")).toEqual({
      line: "[GLM] Concurrency: 6",
      forceConsole: false,
    });
  });

  test("a declared cap the gate disables gets its own, forced line — never the applied one", () => {
    const banner = describeConcurrencyCap(6, false, "GLM");
    expect(banner?.forceConsole).toBe(true);
    expect(banner?.line).toContain("[GLM] Concurrency: 6 declared, NOT applied");
    expect(banner?.line).toContain("CLAUDISH_LOCAL_QUEUE_ENABLED=0");
    expect(banner?.line).not.toMatch(/\] Concurrency: 6$/); // the pre-#1487 line read as enforced
  });

  test("an explicit 0 stays 'unlimited' — a declared value, truthfully announced", () => {
    expect(describeConcurrencyCap(0, true, "GLM")).toEqual({
      line: "[GLM] Concurrency: unlimited",
      forceConsole: false,
    });
    expect(describeConcurrencyCap(0, false, "GLM")?.line).toBe("[GLM] Concurrency: unlimited");
  });
});

describe("slotHoldDisabled (#1487 kill switch)", () => {
  test("only an explicit 0 disarms the hold — unset, empty and any other value keep it", () => {
    expect(slotHoldDisabled({})).toBe(false);
    expect(slotHoldDisabled({ CLAUDISH_CONCURRENCY_HOLD: "" })).toBe(false);
    expect(slotHoldDisabled({ CLAUDISH_CONCURRENCY_HOLD: "1" })).toBe(false);
    expect(slotHoldDisabled({ CLAUDISH_CONCURRENCY_HOLD: "false" })).toBe(false);
    expect(slotHoldDisabled({ CLAUDISH_CONCURRENCY_HOLD: "0" })).toBe(true);
    expect(slotHoldDisabled({ CLAUDISH_CONCURRENCY_HOLD: " 0 " })).toBe(true);
  });
});
