import { describe, test, expect, beforeEach } from "bun:test";
import { OpenAIProviderTransport, resetTokenizerMemoForTests } from "./openai.js";
import type { RemoteProvider } from "../../handlers/shared/remote-provider-types.js";
import { isClientGoneError, StepBusyError } from "../../handlers/shared/concurrency-limiter.js";
import { settleWithin } from "../../test-support/settle-within.js";

const mockProvider = {
  name: "opencode-zen",
  baseUrl: "https://opencode.ai/zen",
  apiPath: "/v1/chat/completions",
} as RemoteProvider;

/**
 * #1487 — a capped transport holds its slot until the response BODY ends, not
 * until its headers arrive. A consumer that never reads the body therefore
 * keeps the slot (the limiter's own pins hold that half of the contract). Every
 * real consumer reads or cancels what it is served; the capped pins below do
 * the same, so none of them leaves a lease dangling across a test.
 */
const drained = async (p: Promise<Response>): Promise<Response> => {
  const r = await p;
  await r.text();
  return r;
};

describe("OpenAIProviderTransport 429 retry (#66)", () => {
  test("retries on 429 with exponential backoff", async () => {
    const transport = new OpenAIProviderTransport(mockProvider, "minimax-m2.5-free", "test-key");
    let callCount = 0;

    const response = await transport.enqueueRequest(() => {
      callCount++;
      if (callCount <= 2) {
        return Promise.resolve(new Response('{"error":"rate limited"}', { status: 429 }));
      }
      return Promise.resolve(new Response('{"ok":true}', { status: 200 }));
    });

    expect(response.status).toBe(200);
    expect(callCount).toBe(3); // 2 retries + 1 success
  }, 15000); // 2s + 4s backoff

  test("respects Retry-After header", async () => {
    const transport = new OpenAIProviderTransport(mockProvider, "minimax-m2.5-free", "test-key");
    let callCount = 0;
    const startTime = Date.now();

    const response = await transport.enqueueRequest(() => {
      callCount++;
      if (callCount === 1) {
        return Promise.resolve(
          new Response('{"error":"rate limited"}', {
            status: 429,
            headers: { "Retry-After": "1" },
          })
        );
      }
      return Promise.resolve(new Response('{"ok":true}', { status: 200 }));
    });

    const elapsed = Date.now() - startTime;
    expect(response.status).toBe(200);
    expect(callCount).toBe(2);
    expect(elapsed).toBeGreaterThanOrEqual(900); // ~1s Retry-After
  }, 10000);

  test("returns 429 response after max retries exhausted", async () => {
    const transport = new OpenAIProviderTransport(mockProvider, "minimax-m2.5-free", "test-key");
    let callCount = 0;

    const response = await transport.enqueueRequest(() => {
      callCount++;
      return Promise.resolve(new Response('{"error":"rate limited"}', { status: 429 }));
    });

    expect(response.status).toBe(429);
    expect(callCount).toBe(6); // 1 initial + 5 retries
  }, 120000);

  test("does not retry non-429 errors", async () => {
    const transport = new OpenAIProviderTransport(mockProvider, "minimax-m2.5-free", "test-key");
    let callCount = 0;

    const response = await transport.enqueueRequest(() => {
      callCount++;
      return Promise.resolve(new Response('{"error":"bad request"}', { status: 400 }));
    });

    expect(response.status).toBe(400);
    expect(callCount).toBe(1); // No retry
  });
});

describe("OpenAIProviderTransport 429 backoff releases the concurrency slot", () => {
  // The cap exists to bound requests IN FLIGHT to a backend. A backoff sleep has
  // nothing in flight, so a slot held across one is capacity the backend could be
  // serving with. With cap=6 on the GLM lane, six throttled requests held every
  // slot for the full ladder (~62.5s) while the backend sat idle — one burst 429
  // amplified into fleet-wide `Connection lost mid-response` (2026-08-24).
  test("a request in 429 backoff does not block another request to the same provider", async () => {
    const transport = new OpenAIProviderTransport(mockProvider, "glm-5.2", "test-key", 1);
    const order: string[] = [];

    let aCalls = 0;
    // #1487 — each consumer reads its body: the slot is held until the body
    // ends, so a pin that never read it would park the only slot for good.
    const a = drained(
      transport.enqueueRequest(() => {
        aCalls++;
        // Retry-After: 1 → a 1s backoff, long enough for B to overtake.
        if (aCalls === 1) {
          return Promise.resolve(
            new Response('{"error":"rate limited"}', {
              status: 429,
              headers: { "Retry-After": "1" },
            })
          );
        }
        return Promise.resolve(new Response('{"ok":true}', { status: 200 }));
      })
    ).then(() => order.push("A"));

    // Let A receive its 429 and enter the backoff before B asks for the slot.
    await new Promise((r) => setTimeout(r, 100));

    const b = drained(
      transport.enqueueRequest(() => Promise.resolve(new Response('{"ok":true}', { status: 200 })))
    ).then(() => order.push("B"));

    await Promise.all([a, b]);

    // Before the fix the whole retry unit was one gated item: A held the only
    // slot for its entire ladder and B could not start until A had finished.
    expect(order).toEqual(["B", "A"]);
    expect(aCalls).toBe(2);
  }, 15000);

  test("still caps concurrent fetches at maxConcurrency", async () => {
    const transport = new OpenAIProviderTransport(mockProvider, "glm-5.2", "test-key", 2);
    let inFlight = 0;
    let peak = 0;

    const fire = () =>
      drained(
        transport.enqueueRequest(async () => {
          inFlight++;
          peak = Math.max(peak, inFlight);
          await new Promise((r) => setTimeout(r, 30));
          inFlight--;
          return new Response('{"ok":true}', { status: 200 });
        })
      );

    await Promise.all([fire(), fire(), fire(), fire(), fire()]);

    expect(peak).toBe(2); // gating still applies — only the sleep was moved out
  });

  test("patience is unchanged: exhausted retries still return the last 429", async () => {
    const transport = new OpenAIProviderTransport(mockProvider, "glm-5.2", "test-key", 1);
    let callCount = 0;

    const response = await transport.enqueueRequest(() => {
      callCount++;
      return Promise.resolve(
        new Response('{"error":"rate limited"}', {
          status: 429,
          headers: { "Retry-After": "0" },
        })
      );
    });

    expect(response.status).toBe(429);
    expect(callCount).toBe(6); // 5 retries + the initial attempt, as before
  }, 15000);
});

describe("OpenAIProviderTransport busy bound applies to the first admission only (#431 CR S1)", () => {
  test("a 429-retry admission is unbounded — the bound never rides the ladder", async () => {
    const transport = new OpenAIProviderTransport(mockProvider, "glm-5.2", "test-key", 1);

    let bCalls = 0;
    const b = transport
      .enqueueRequest(
        () => {
          bCalls++;
          if (bCalls === 1) {
            // While B backs off (Retry-After: 0), A takes the only slot and
            // holds it ~400 ms — B's RETRY admission finds the limiter full.
            // #1487 — A reads its body as it arrives: the lease it hands back is
            // the one its 400 ms fetch held, not a body left open.
            void drained(
              transport.enqueueRequest(
                () =>
                  new Promise<Response>((resolve) => {
                    setTimeout(() => resolve(new Response('{"ok":true}', { status: 200 })), 400);
                  })
              )
            ).then(() => {});
            return Promise.resolve(
              new Response('{"error":"rate limited"}', {
                status: 429,
                headers: { "Retry-After": "0" },
              })
            );
          }
          return Promise.resolve(new Response('{"ok":true}', { status: 200 }));
        },
        { busyWaitMs: 100 }
      )
      .then((r) => r.status);

    // Pre-fix, the retry's gate call re-applied the 100 ms bound and rejected
    // with StepBusyError — a skip-shaped failure for a request the backend had
    // already 429'd. Post-fix the retry admits unbounded and waits out A's
    // lease (the pre-#431 behavior of every unbounded caller).
    // #1487: `settleWithin`, not `expect(b).resolves` — under a mutant that
    // parks B for good (a discarded 429 keeping its slot) this line goes red by
    // name instead of suspending the file.
    expect(await settleWithin(b, 12000)).toEqual({ status: "fulfilled", value: 200 });
  }, 15000);

  // The other half of CR S1: the FIRST admission is bounded. #1487 replaced
  // `limiter.run(fn, budget)` with `acquire(budget)` and a release the response
  // body carries; this pins that the bound survived the rewrite. The mutant:
  // the budget not handed to `acquire` ⇒ the waiter waits unbounded ⇒ it is
  // still pending when the assertion's own budget runs out.
  test("the first admission keeps its bound: an expired busy wait rejects with StepBusyError", async () => {
    const transport = new OpenAIProviderTransport(mockProvider, "glm-5.2", "test-key", 1);
    let upstream!: ReadableStreamDefaultController<Uint8Array>;
    // The holder's body stays open and unread: under #1487 that alone keeps the
    // only slot taken while the waiter's budget runs out.
    const holder = await transport.enqueueRequest(
      async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(c) {
              upstream = c;
            },
          }),
          { status: 200 }
        )
    );
    try {
      const waiter = transport.enqueueRequest(
        async () => new Response('{"ok":true}', { status: 200 }),
        { busyWaitMs: 50 }
      );
      expect(await settleWithin(waiter, 2000)).toEqual({
        status: "rejected",
        reason: expect.any(StepBusyError),
      });
    } finally {
      upstream.close();
      await holder.text(); // the holder's slot goes back on its last read
    }
  }, 5000);
});

// #1635 — the hub served corpses: a waiter whose client left kept its FIFO
// place, and when its turn came the transport called the provider anyway
// (`stop=client-cancel` under 1 s after a 20-min wait). The wiring that kills
// it: ComposedHandler hands the transport the client's signal, and the
// transport hands it to the limiter's WAIT. A queued client-gone waiter must
// make ZERO upstream fetches.
describe("OpenAIProviderTransport client-gone waiters (#1635)", () => {
  test("a queued request whose client aborts makes ZERO upstream fetches", async () => {
    const transport = new OpenAIProviderTransport(mockProvider, "glm-5.2", "test-key", 1);
    let upstream!: ReadableStreamDefaultController<Uint8Array>;
    // The holder's open, unread body keeps the only slot taken (#1487).
    const holder = await transport.enqueueRequest(
      async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(c) {
              upstream = c;
            },
          }),
          { status: 200 }
        )
    );
    try {
      const controller = new AbortController();
      let waiterFetches = 0;
      const waiter = transport.enqueueRequest(
        async () => {
          waiterFetches++;
          return new Response('{"ok":true}', { status: 200 });
        },
        { signal: controller.signal }
      );
      // The waiter is queued behind the holder, its client then leaves.
      await new Promise((r) => setTimeout(r, 10));
      controller.abort();
      const outcome = await settleWithin(waiter, 2000);
      expect(outcome.status).toBe("rejected");
      // #1635: the splice keeps the honest AbortError. openai.ts re-labels
      // every OTHER AbortError as OpenAITimeoutError (and logs "timed out
      // after 30s"); a client-gone waiter must not inherit that, or each
      // departure writes a false timeout into the log the incident was
      // diagnosed from. This assertion pins that bypass too.
      expect((outcome as { status: "rejected"; reason: Error }).reason.name).toBe("AbortError");
      expect(waiterFetches).toBe(0); // ZERO upstream calls for the departed client
    } finally {
      upstream.close();
      await holder.text();
    }
    // The slot did not leak: the next request is served normally.
    const next = await transport.enqueueRequest(() =>
      Promise.resolve(new Response('{"ok":true}', { status: 200 }))
    );
    expect(next.status).toBe(200);
  }, 8000);

  // The review of PR #1638 (mutant O2): handing `acquire` the signal on the
  // FIRST admission only stayed green on every pin above, while the gate below
  // promises "a client that left during a 429 backoff must not be served by
  // the retry either". This holds it: a departure BETWEEN two admissions.
  test("the client signal applies at EVERY admission: a client that leaves during a 429 backoff gets no retry", async () => {
    const transport = new OpenAIProviderTransport(mockProvider, "glm-5.2", "test-key", 1);
    const controller = new AbortController();
    let bFetches = 0;
    const b = transport.enqueueRequest(
      () => {
        bFetches++;
        if (bFetches === 1) {
          // While this request backs off, A takes the only slot and holds it
          // 1.5 s — the lease outlasts the whole backoff, so the RETRY
          // admission is certain to find the limiter full (the #431 CR S1
          // stage). #1487 — A reads its body as it arrives: its lease ends with
          // its fetch and nothing is left dangling.
          void drained(
            transport.enqueueRequest(
              () =>
                new Promise<Response>((resolve) => {
                  setTimeout(() => resolve(new Response('{"ok":true}', { status: 200 })), 1500);
                })
            )
          ).then(() => {});
          // The client leaves AFTER the first attempt was admitted and BEFORE
          // the retry asks for its slot.
          controller.abort();
          return Promise.resolve(
            new Response('{"error":"rate limited"}', {
              status: 429,
              headers: { "Retry-After": "0" },
            })
          );
        }
        return Promise.resolve(new Response('{"ok":true}', { status: 200 }));
      },
      { signal: controller.signal }
    );

    // Pre-fix under the mutant: the retry admitted without the signal, waited
    // out A's lease and was SERVED to a client that had left.
    // `settleWithin`, never a bare await: the red is this line, by name.
    const outcome = await settleWithin(b, 6000);
    expect(outcome.status).toBe("rejected");
    expect(
      isClientGoneError((outcome as { status: "rejected"; reason: unknown }).reason)
    ).toBe(true);
    expect(bFetches).toBe(1); // the retry was never issued
  }, 10000);

  // Review of PR #1638, second gap: the pin above keeps the cap FULL at the
  // retry (A holds the slot past the whole backoff), so it only exercises the
  // refusal inside the limiter's capacity branch. The ladder sleeps OUTSIDE
  // the slot; with nobody else queued the retry finds it FREE — and there the
  // departure was not seen: the retry was admitted and fetched upstream.
  test("a client that leaves during a 429 backoff gets no retry on a FREE slot either", async () => {
    const transport = new OpenAIProviderTransport(mockProvider, "glm-5.2", "test-key", 1);
    const limiter = Reflect.get(transport, "limiter") as { activeCount: number } | undefined;
    const controller = new AbortController();
    let bFetches = 0;
    let firstAnswered!: () => void;
    const first = new Promise<void>((r) => {
      firstAnswered = r;
    });
    const b = transport.enqueueRequest(
      () => {
        bFetches++;
        if (bFetches === 1) {
          firstAnswered();
          // A burst, no quota/plan wording: the ladder sleeps, then retries.
          return Promise.resolve(
            new Response('{"error":"rate limited"}', {
              status: 429,
              headers: { "Retry-After": "0.5" },
            })
          );
        }
        return Promise.resolve(new Response('{"ok":true}', { status: 200 }));
      },
      { signal: controller.signal }
    );
    await first;
    // The discarded 429 gives its slot back BEFORE the sleep (#1487): the
    // retry is certain to find the limiter free — the premise of this pin.
    const deadline = Date.now() + 2000;
    while (limiter?.activeCount !== 0) {
      if (Date.now() > deadline) throw new Error("the discarded 429 kept its slot");
      await new Promise((r) => setTimeout(r, 5));
    }
    controller.abort(); // the client leaves DURING the backoff sleep
    // Pre-fix: the retry was admitted on the free slot and SERVED to a client
    // that had left — a second upstream call for nobody.
    const outcome = await settleWithin(b, 4000);
    expect(outcome.status).toBe("rejected");
    const reason = (outcome as { status: "rejected"; reason: unknown }).reason;
    expect(isClientGoneError(reason)).toBe(true);
    expect(bFetches).toBe(1); // the retry was never issued
  }, 10000);
});

describe("OpenAIProviderTransport 429 quota-wall short-circuit", () => {
  const WALL = '{"error":{"message":"You have exceeded your plan limit for this period"}}';
  const BURST = '{"error":{"message":"rate limited, slow down"}}';

  test("a quota wall skips the ladder instead of sleeping ~62s against it", async () => {
    const transport = new OpenAIProviderTransport(mockProvider, "glm-5.2", "test-key");
    let callCount = 0;
    const startTime = Date.now();

    const response = await transport.enqueueRequest(() => {
      callCount++;
      return Promise.resolve(new Response(WALL, { status: 429 }));
    });

    expect(response.status).toBe(429);
    expect(callCount).toBe(1); // no retry at all
    expect(Date.now() - startTime).toBeLessThan(1000); // no 2s first rung
  }, 10000);

  test("the short-circuited response still has a readable body (clone, not consume)", async () => {
    const transport = new OpenAIProviderTransport(mockProvider, "glm-5.2", "test-key");
    const response = await transport.enqueueRequest(() =>
      Promise.resolve(new Response(WALL, { status: 429 }))
    );
    // FallbackHandler / isQuotaExhaustion upstream still need this body.
    expect(await response.text()).toBe(WALL);
  }, 10000);

  test("a BURST still walks the ladder — the property that keeps this safe", async () => {
    const transport = new OpenAIProviderTransport(mockProvider, "glm-5.2", "test-key");
    let callCount = 0;
    const startTime = Date.now();

    const response = await transport.enqueueRequest(() => {
      callCount++;
      if (callCount === 1) return Promise.resolve(new Response(BURST, { status: 429 }));
      return Promise.resolve(new Response('{"ok":true}', { status: 200 }));
    });

    expect(response.status).toBe(200);
    expect(callCount).toBe(2); // it retried
    expect(Date.now() - startTime).toBeGreaterThanOrEqual(1900); // it slept the 2s rung
  }, 15000);

  test("a body that never ARRIVES also degrades to the ladder — it must not hang", async () => {
    // Regression, 2026-08-25. The short-circuit reads the 429 body; the ladder
    // never touched it before. Nothing else bounds that read on this path:
    // OpenAIProviderTransport implements no getRequestInit, so its fetch carries
    // no AbortSignal (only local.ts and vertex-oauth.ts attach one). Against a
    // Response over a never-closing stream, clone().text() awaited forever and
    // enqueueRequest never returned — a hung turn for whatever agent made the
    // request. The read now has its own 2s deadline and falls through here.
    const transport = new OpenAIProviderTransport(mockProvider, "glm-5.2", "test-key");
    let callCount = 0;
    const startTime = Date.now();

    const response = await transport.enqueueRequest(() => {
      callCount++;
      if (callCount === 1) {
        const neverEnds = new ReadableStream({ start() { /* no enqueue, no close */ } });
        return Promise.resolve(new Response(neverEnds, { status: 429 }));
      }
      return Promise.resolve(new Response('{"ok":true}', { status: 200 }));
    });

    expect(response.status).toBe(200);
    expect(callCount).toBe(2); // it retried instead of waiting on the body
    expect(Date.now() - startTime).toBeLessThan(10000); // bounded, not forever
  }, 20000);

  test("an unreadable body degrades to the ladder, never to a wrong short-circuit", async () => {
    const transport = new OpenAIProviderTransport(mockProvider, "glm-5.2", "test-key");
    let callCount = 0;

    const response = await transport.enqueueRequest(() => {
      callCount++;
      if (callCount === 1) {
        // Body already consumed → clone().text() throws inside isQuotaWall.
        const r = new Response(WALL, { status: 429 });
        void r.text();
        return Promise.resolve(r);
      }
      return Promise.resolve(new Response('{"ok":true}', { status: 200 }));
    });

    expect(response.status).toBe(200);
    expect(callCount).toBe(2); // fell through to the retry, as before
  }, 15000);
});

// A burst that never clears walks the WHOLE ladder and then returns the last 429.
// That exit had no log line of any kind: the per-retry lines are debug-level and
// never reach stdout, so ~62s of sleeping left no trace anywhere. Diagnosing one
// cost a timing-correlation study across 28.5h of traffic (2026-08-25).
//
// `Retry-After: 0.01` collapses each rung to 10ms, so the full ladder runs in
// milliseconds instead of 62s — otherwise this path is untestable in a suite.
describe("OpenAIProviderTransport 429 ladder exhaustion", () => {
  test("walks every rung, then returns the last 429 rather than throwing", async () => {
    const transport = new OpenAIProviderTransport(mockProvider, "glm-5.2", "test-key");
    let callCount = 0;

    const response = await transport.enqueueRequest(() => {
      callCount++;
      return Promise.resolve(
        // No quota/plan wording: a burst, so the short-circuit must NOT fire and
        // the ladder must run in full.
        new Response('{"error":"rate limit: 10 requests per minute"}', {
          status: 429,
          headers: { "Retry-After": "0.01" },
        })
      );
    });

    expect(callCount).toBe(6); // maxRetries=5 → 6 attempts
    expect(response.status).toBe(429); // the last response, not an exception
  }, 15000);

  // The exhaustion line sits just before `return response`, which is ALSO the
  // success path — so it needs a status guard, and that guard needs a test.
  // (The first version of this fix put the line after the loop instead, where
  // it was dead code and never fired at all; the test above caught that.)
  test("a request that succeeds after a retry logs no exhaustion line", async () => {
    const transport = new OpenAIProviderTransport(mockProvider, "glm-5.2", "test-key");
    const lines: string[] = [];
    const realLog = console.log;
    console.log = (...a: unknown[]) => void lines.push(a.join(" "));
    try {
      let callCount = 0;
      const response = await transport.enqueueRequest(() => {
        callCount++;
        if (callCount === 1) {
          return Promise.resolve(
            new Response('{"error":"rate limit: 10 requests per minute"}', {
              status: 429,
              headers: { "Retry-After": "0.01" },
            })
          );
        }
        return Promise.resolve(new Response('{"ok":true}', { status: 200 }));
      });
      expect(response.status).toBe(200);
      expect(callCount).toBe(2);
    } finally {
      console.log = realLog;
    }
    expect(lines.filter((l) => l.includes("ladder exhausted"))).toEqual([]);
  }, 15000);
});

// #1239 — a liveness probe (`x-claudish-probe: 1`) forgoes the ladder: the
// first 429 goes back AT ONCE and the handler answers it. The ladder is a wait
// for a busy provider like the handler's overload patience (2+4+8+16+30 s
// here, 150 s under `Retry-After: 30`), and a probe's caller — every seat's
// watchdog, 90 s — carries a shorter bound of its own: two probes dying inside
// those waits restarted a healthy sidecar (myia-po-2026, 2026-12-06 00:21Z).
// #1636 — the SAME argument now covers the concurrency-slot wait, the third
// wait a probe used to pay (and the only UNBOUNDED one): a probe that finds
// every slot in flight is refused at once with ProbeBusyError — no fetch, no
// queue place — while a normal request keeps its place.
describe("OpenAIProviderTransport 429 ladder — skipped for a liveness probe (#1239)", () => {
  const burst = (headers: Record<string, string> = {}) =>
    Promise.resolve(
      // No quota/plan wording: the shape that walks the full ladder.
      new Response('{"error":"rate limit: 10 requests per minute"}', { status: 429, headers })
    );

  test("the first 429 goes back AT ONCE: one call, no sleep, no ladder line — no timing hook", async () => {
    const transport = new OpenAIProviderTransport(mockProvider, "glm-5.2", "test-key");
    const lines: string[] = [];
    const realLog = console.log;
    console.log = (...a: unknown[]) => void lines.push(a.join(" "));
    try {
      let callCount = 0;
      const startedAt = Date.now();
      // No Retry-After: the PRODUCTION spread, 2 s on the first rung.
      const response = await transport.enqueueRequest(
        () => {
          callCount++;
          return burst();
        },
        { livenessProbe: true }
      );

      expect(callCount).toBe(1); // a ladder not skipped would pay 6
      expect(response.status).toBe(429); // the provider's own answer, intact
      expect(await response.text()).toContain("rate limit"); // body still readable
      expect(Date.now() - startedAt).toBeLessThan(1500); // one rung alone is 2000
    } finally {
      console.log = realLog;
    }
    expect(lines.filter((l) => l.includes("ladder exhausted") || l.includes("429 rate limited"))).toEqual([]);
  }, 15000);

  test("control: the same 429 WITHOUT the flag still walks the ladder", async () => {
    const transport = new OpenAIProviderTransport(mockProvider, "glm-5.2", "test-key");
    let callCount = 0;
    const response = await transport.enqueueRequest(
      () => {
        callCount++;
        return burst({ "Retry-After": "0.01" });
      },
      {}
    );
    expect(callCount).toBe(6);
    expect(response.status).toBe(429);
  }, 15000);

  test("#1636 — the flag now ALSO skips the concurrency-slot wait: a saturated cap refuses a probe AT ONCE, never queues it", async () => {
    const transport = new OpenAIProviderTransport(mockProvider, "glm-5.2", "test-key", 1);
    const { ProbeBusyError } = await import("../../handlers/shared/concurrency-limiter.js");

    // A holds the only slot ~400 ms.
    const holder = transport.enqueueRequest(
      () =>
        new Promise<Response>((resolve) => {
          setTimeout(() => resolve(new Response('{"ok":true}', { status: 200 })), 400);
        })
    );
    await new Promise((r) => setTimeout(r, 20));

    // The probe: refused at once — no fetch, no queue place. Since #1636 the
    // flag forgoes EVERY wait, so even a busyWaitMs that would have bounded the
    // old slot wait changes nothing: the answer is immediate.
    const startedAt = Date.now();
    let probeCalls = 0;
    await expect(
      transport.enqueueRequest(
        () => {
          probeCalls++;
          return burst();
        },
        { livenessProbe: true, busyWaitMs: 5000 }
      )
    ).rejects.toBeInstanceOf(ProbeBusyError);
    expect(probeCalls).toBe(0); // zero upstream calls
    expect(Date.now() - startedAt).toBeLessThan(1000); // no wait at all — not the 5 s bound
    await (await holder).text(); // drain the holder's body: the slot goes back

    // Control: a request WITHOUT the flag still waits its turn in the same
    // FIFO — no bypass for anyone else.
    const holder2 = transport.enqueueRequest(
      () =>
        new Promise<Response>((resolve) => {
          setTimeout(() => resolve(new Response('{"ok":true}', { status: 200 })), 300);
        })
    );
    await new Promise((r) => setTimeout(r, 20));
    let normalServed = false;
    const normal = transport
      .enqueueRequest(() => Promise.resolve(new Response('{"ok":true}', { status: 200 })))
      .then((r) => {
        normalServed = true;
        return r;
      });
    await new Promise((r) => setTimeout(r, 100));
    expect(normalServed).toBe(false); // still queued behind the full cap
    await (await holder2).text();
    const normalRes = await normal;
    expect(normalServed).toBe(true);
    await normalRes.text();
  }, 15000);

  test("#1636 — a probe that finds a FREE slot is served as today: one call, one slot", async () => {
    const transport = new OpenAIProviderTransport(mockProvider, "glm-5.2", "test-key", 1);
    let calls = 0;
    const res = await transport.enqueueRequest(
      () => {
        calls++;
        return Promise.resolve(new Response('{"ok":true}', { status: 200 }));
      },
      { livenessProbe: true }
    );
    expect(calls).toBe(1);
    expect(res.status).toBe(200);
    await res.text();
  }, 15000);
});

describe("OpenAIProviderTransport.countPromptTokens (#674)", () => {
  // Measured 25/10 on the shipping vLLM, from inside the hub container:
  // POST {root}/tokenize → 200 {count, max_model_len}; `{model, messages}` is
  // the only usable shape (12 tokens for `hello world` against 2 for a raw
  // prompt — the chat template is applied server-side), and /v1/tokenize is a
  // 404. Those three facts are what these pins hold.
  // Derived from the file's own mockProvider (same RemoteProvider shape, same
  // typing convention) so this pin adds no typecheck error of its own.
  const vllm = {
    ...mockProvider,
    name: "vllm-myia",
    baseUrl: "https://engine.test/v1",
    apiPath: "/chat/completions",
  };

  beforeEach(() => resetTokenizerMemoForTests());

  function stub(impl: (url: string, init: any) => Promise<Response>) {
    const original = globalThis.fetch;
    const seen: Array<{ url: string; init: any }> = [];
    (globalThis as any).fetch = (async (input: any, init?: any) => {
      const url = typeof input === "string" ? input : input?.url ?? String(input);
      seen.push({ url, init });
      return impl(url, init);
    }) as typeof fetch;
    return {
      seen,
      restore: () => {
        (globalThis as any).fetch = original;
      },
    };
  }

  test("posts {model, messages} to the ROOT /tokenize — never /v1/tokenize", async () => {
    const s = stub(async () =>
      new Response(JSON.stringify({ count: 12, max_model_len: 262_144 }), { status: 200 })
    );
    try {
      const transport = new OpenAIProviderTransport(vllm, "swift-1.5-27b", "k");
      const result = await transport.countPromptTokens([{ role: "user", content: "hello world" }]);

      expect(s.seen.length).toBe(1);
      expect(s.seen[0].url).toBe("https://engine.test/tokenize"); // /v1 stripped, root path
      expect(JSON.parse(s.seen[0].init.body)).toEqual({
        model: "swift-1.5-27b",
        messages: [{ role: "user", content: "hello world" }],
      });
      expect(s.seen[0].init.signal).toBeTruthy(); // bounded: a black-holed endpoint must not hold the turn
      expect(result).toEqual({ exact: 12, maxModelLen: 262_144 });
    } finally {
      s.restore();
    }
  });

  // #1346: the chat template renders tool schemas into the prompt (105 Claude
  // Code tools = 48 815 tokens measured 01/12), so the count must carry them.
  test("tools ride the probe body when present; an empty array is left out", async () => {
    const s = stub(async () =>
      new Response(JSON.stringify({ count: 48_826, max_model_len: 262_144 }), { status: 200 })
    );
    try {
      const transport = new OpenAIProviderTransport(vllm, "swift-1.5-27b", "k");
      const messages = [{ role: "user", content: "x" }];
      const tools = [
        { type: "function", function: { name: "Read", description: "", parameters: { type: "object" } } },
      ];
      const result = await transport.countPromptTokens(messages, tools);
      await transport.countPromptTokens(messages, []);

      expect(s.seen.length).toBe(2);
      expect(JSON.parse(s.seen[0].init.body)).toEqual({ model: "swift-1.5-27b", messages, tools });
      expect(JSON.parse(s.seen[1].init.body)).toEqual({ model: "swift-1.5-27b", messages });
      expect(result).toEqual({ exact: 48_826, maxModelLen: 262_144 });
    } finally {
      s.restore();
    }
  });

  test("a 404 turns the endpoint off for the PROCESS: the second call fetches nothing", async () => {
    const s = stub(async () => new Response("not found", { status: 404 }));
    try {
      const first = new OpenAIProviderTransport(vllm, "swift-1.5-27b", "k");
      expect(await first.countPromptTokens([{ role: "user", content: "hi" }])).toBeNull();
      // A DIFFERENT transport instance — the proxy rebuilds them, so the memo
      // has to be process-wide or the 404 is paid again on every recreate.
      const second = new OpenAIProviderTransport(vllm, "swift-1.5-27b", "k");
      expect(await second.countPromptTokens([{ role: "user", content: "hi" }])).toBeNull();

      expect(s.seen.length).toBe(1);
    } finally {
      s.restore();
    }
  });

  test("never throws: a rejected fetch resolves to null", async () => {
    const s = stub(async () => {
      throw new DOMException("aborted", "AbortError");
    });
    try {
      const transport = new OpenAIProviderTransport(vllm, "swift-1.5-27b", "k");
      expect(await transport.countPromptTokens([{ role: "user", content: "hi" }])).toBeNull();
    } finally {
      s.restore();
    }
  });

  test("an unreadable count is null, never a guess — and an absent max_model_len is fine", async () => {
    const s = stub(async () => new Response(JSON.stringify({ count: "many" }), { status: 200 }));
    try {
      const transport = new OpenAIProviderTransport(vllm, "swift-1.5-27b", "k");
      expect(await transport.countPromptTokens([{ role: "user", content: "hi" }])).toBeNull();
    } finally {
      s.restore();
    }

    const ok = stub(async () => new Response(JSON.stringify({ count: 7 }), { status: 200 }));
    try {
      resetTokenizerMemoForTests();
      const transport = new OpenAIProviderTransport(vllm, "swift-1.5-27b", "k");
      expect(await transport.countPromptTokens([{ role: "user", content: "hi" }])).toEqual({
        exact: 7,
        maxModelLen: undefined,
      });
    } finally {
      ok.restore();
    }
  });

  test("empty or non-array messages fetch nothing at all", async () => {
    const s = stub(async () => new Response(JSON.stringify({ count: 1 }), { status: 200 }));
    try {
      const transport = new OpenAIProviderTransport(vllm, "swift-1.5-27b", "k");
      expect(await transport.countPromptTokens([])).toBeNull();
      expect(await transport.countPromptTokens(null as any)).toBeNull();
      expect(s.seen.length).toBe(0);
    } finally {
      s.restore();
    }
  });
});

// ── #1487: maxConcurrency holds its slot to the response BODY ───────────────
//
// `fetch` settles when the headers arrive. The gate used to give the slot back
// at that moment and the SSE body was streamed outside it, so on a backend
// that answers headers on admission (vLLM's OpenAI server does) a cap of N
// bounded admissions per header round-trip, not concurrent generations.
// The same pins stand in anthropic-compat.test.ts — a drift between the two
// transports must not hide behind the other's green test.
describe("OpenAIProviderTransport holds the concurrency slot for the response body (#1487)", () => {
  // The pin the issue asks for. The mutant it exists for: the slot released at
  // the task's settle (the pre-#1487 `finally`) ⇒ the second request starts
  // while the first stream is open ⇒ this goes red.
  test("PIN — cap 1: a second streaming request does not start while the first stream is open", async () => {
    const transport = new OpenAIProviderTransport(mockProvider, "glm-5.2", "test-key", 1);
    let upstream!: ReadableStreamDefaultController<Uint8Array>;
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        upstream = c;
      },
    });
    const encoder = new TextEncoder();
    let calls = 0;
    let secondStarted = false;

    const first = await transport.enqueueRequest(async () => {
      calls++;
      return new Response(stream, { status: 200 });
    });
    expect(calls).toBe(1); // the first request's HEADERS are in hand
    const reader = first.body!.getReader();
    upstream.enqueue(encoder.encode("data: first frame\n\n"));
    expect((await reader.read()).done).toBe(false); // its body is flowing — and far from over

    const second = transport.enqueueRequest(async () => {
      secondStarted = true;
      calls++;
      return new Response('{"ok":true}', { status: 200 });
    });
    await new Promise((r) => setTimeout(r, 50));
    expect(secondStarted).toBe(false); // ← the pin
    expect(calls).toBe(1);

    upstream.enqueue(encoder.encode("data: [DONE]\n\n"));
    upstream.close();
    while (!(await reader.read()).done) {
      // drain to the last read — the release
    }
    const r2 = await second;
    expect(secondStarted).toBe(true);
    expect(calls).toBe(2);
    expect(r2.status).toBe(200);
    expect(await r2.text()).toBe('{"ok":true}');
  }, 5000);

  // "The cap gates the fetch, NOT the backoff sleep" (2026-08-24) survives the
  // hold: a 429 the ladder is about to retry is discarded UNREAD, and a body
  // that never arrives cannot be waited out — its slot goes back by name.
  // The mutant: no release on the discard ⇒ the only slot stays taken ⇒ the
  // second request never starts and this times out.
  test("a 429 the ladder discards gives its slot back before the backoff — even when its body never arrives", async () => {
    const transport = new OpenAIProviderTransport(mockProvider, "glm-5.2", "test-key", 1);
    let calls = 0;
    let secondStartedAt: number | null = null;
    const t0 = Date.now();

    const first = transport.enqueueRequest(() => {
      calls++;
      if (calls === 1) {
        const neverEnds = new ReadableStream({
          start() {
            /* no enqueue, no close */
          },
        });
        return Promise.resolve(
          new Response(neverEnds, { status: 429, headers: { "Retry-After": "0" } })
        );
      }
      return Promise.resolve(new Response('{"ok":true}', { status: 200 }));
    });
    // Queued behind the first while it holds the slot; ahead of its retry.
    const second = transport.enqueueRequest(() => {
      calls++;
      secondStartedAt = Date.now() - t0;
      return Promise.resolve(new Response('{"ok":true}', { status: 200 }));
    });

    const r2 = await second;
    expect(await r2.text()).toBe('{"ok":true}');
    const r1 = await first;
    expect(r1.status).toBe(200);
    expect(calls).toBe(3); // the 429, the overtaking request, the retry
    // The 2s wall-check deadline on the never-arriving body, then the slot was
    // free at once — nowhere near the 30-minute hold ceiling.
    expect(secondStartedAt).toBeGreaterThanOrEqual(1900);
    expect(secondStartedAt).toBeLessThan(10_000);
  }, 20000);

  // #1519 — releasing the slot is not closing the answer. The body of a 429 the
  // ladder discards must be CANCELLED: otherwise the provider's socket stays
  // open until the provider ends an answer nobody will ever read. The test
  // never closes this stream itself — no `upstream.close()`, no `cancel()` —
  // because the transport is the caller under test. Mutant: remove the
  // `response.body?.cancel()` on the discard ⇒ `cancelled` stays false.
  test("a 429 the ladder discards has its BODY cancelled — the upstream stream is closed, not abandoned", async () => {
    const transport = new OpenAIProviderTransport(mockProvider, "glm-5.2", "test-key", 1);
    let cancelled = false;
    let calls = 0;

    const first = transport.enqueueRequest(() => {
      calls++;
      if (calls === 1) {
        const neverEnds = new ReadableStream({
          start() {
            /* no enqueue, no close — this body never ends on its own */
          },
          cancel() {
            cancelled = true;
          },
        });
        return Promise.resolve(
          new Response(neverEnds, { status: 429, headers: { "Retry-After": "0" } })
        );
      }
      return Promise.resolve(new Response('{"ok":true}', { status: 200 }));
    });

    const r1 = await first;
    expect(r1.status).toBe(200);
    expect(calls).toBe(2);
    expect(cancelled).toBe(true);
  }, 20000);

  // The pre-#1487 `run()` released in its `finally`, so a fetch that rejected
  // after taking its slot never kept it; the gate now releases by hand on that
  // path. The mutant: no release on the throw ⇒ the only slot stays taken ⇒
  // the next request never starts and this times out.
  test("a fetch that throws gives its slot back — the next request does not queue behind it", async () => {
    const transport = new OpenAIProviderTransport(mockProvider, "glm-5.2", "test-key", 1);
    let calls = 0;
    const failed = transport.enqueueRequest(async () => {
      calls++;
      throw new Error("connection reset");
    });
    expect(await settleWithin(failed, 2000)).toEqual({
      status: "rejected",
      reason: new Error("connection reset"),
    });
    expect(calls).toBe(1);

    const next = await transport.enqueueRequest(async () => {
      calls++;
      return new Response('{"ok":true}', { status: 200 });
    });
    expect(calls).toBe(2);
    expect(await next.text()).toBe('{"ok":true}');
  }, 5000);

  test("#1487 (2): a declared cap the gate disables is announced NOT applied, and is not in force", async () => {
    const lines: string[] = [];
    const realLog = console.log;
    const prev = process.env.CLAUDISH_LOCAL_QUEUE_ENABLED;
    process.env.CLAUDISH_LOCAL_QUEUE_ENABLED = "0";
    console.log = (...a: unknown[]) => void lines.push(a.join(" "));
    try {
      const transport = new OpenAIProviderTransport(mockProvider, "glm-5.2", "test-key", 1);
      expect(lines.some((l) => /\] Concurrency: 1 declared, NOT applied/.test(l))).toBe(true);
      expect(lines.some((l) => l.includes("CLAUDISH_LOCAL_QUEUE_ENABLED=0"))).toBe(true);

      // No limiter was built: two open streams at once under a declared cap of 1.
      const open = () =>
        new ReadableStream<Uint8Array>({
          start() {
            /* open, never closed here */
          },
        });
      const a = await transport.enqueueRequest(async () => new Response(open(), { status: 200 }));
      const b = await transport.enqueueRequest(async () => new Response(open(), { status: 200 }));
      expect(a.status).toBe(200);
      expect(b.status).toBe(200);
      void a.body?.cancel().catch(() => {});
      void b.body?.cancel().catch(() => {});
    } finally {
      console.log = realLog;
      if (prev === undefined) Reflect.deleteProperty(process.env, "CLAUDISH_LOCAL_QUEUE_ENABLED");
      else process.env.CLAUDISH_LOCAL_QUEUE_ENABLED = prev;
    }
  });

  test("#1487 (2): with the gate open the same cap IS in force", async () => {
    const transport = new OpenAIProviderTransport(mockProvider, "glm-5.2", "test-key", 1);
    let upstream!: ReadableStreamDefaultController<Uint8Array>;
    const first = await transport.enqueueRequest(
      async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(c) {
              upstream = c;
            },
          }),
          { status: 200 }
        )
    );
    const reader = first.body!.getReader();
    let secondStarted = false;
    const second = transport.enqueueRequest(async () => {
      secondStarted = true;
      return new Response('{"ok":true}', { status: 200 });
    });
    await new Promise((r) => setTimeout(r, 50));
    expect(secondStarted).toBe(false);
    upstream.close();
    while (!(await reader.read()).done) {
      // drain
    }
    expect((await second).status).toBe(200);
  }, 5000);

  // The escape hatch: an explicit `0` restores the pre-#1487 release at the
  // headers — the second request starts while the first body is still open.
  test("CLAUDISH_CONCURRENCY_HOLD=0 gives the slot back at the headers", async () => {
    const prev = process.env.CLAUDISH_CONCURRENCY_HOLD;
    process.env.CLAUDISH_CONCURRENCY_HOLD = "0";
    try {
      const transport = new OpenAIProviderTransport(mockProvider, "glm-5.2", "test-key", 1);
      const first = await transport.enqueueRequest(
        async () =>
          new Response(
            new ReadableStream<Uint8Array>({
              start() {
                /* open, never closed here */
              },
            }),
            { status: 200 }
          )
      );
      let secondStarted = false;
      const second = transport.enqueueRequest(async () => {
        secondStarted = true;
        return new Response('{"ok":true}', { status: 200 });
      });
      await new Promise((r) => setTimeout(r, 50));
      expect(secondStarted).toBe(true); // the first body is open and unread
      expect((await second).status).toBe(200);
      // The stream is still the upstream's: closing it is this test's cleanup.
      await first.body!.cancel();
    } finally {
      if (prev === undefined) Reflect.deleteProperty(process.env, "CLAUDISH_CONCURRENCY_HOLD");
      else process.env.CLAUDISH_CONCURRENCY_HOLD = prev;
    }
  }, 5000);
});

/**
 * #1568 — `gateRequest` is the concurrency gate ALONE.
 *
 * A mid-turn re-issue needs the slot and must not re-enter this transport's
 * 429 ladder: the handler runs a patient spread of its own, and two ladders
 * compound into an unbounded wait. These two pins hold both halves — no
 * ladder, same lease.
 */
describe("OpenAIProviderTransport gateRequest (#1568)", () => {
  test("does not climb the 429 ladder — one fetch, the 429 returned as-is", async () => {
    const transport = new OpenAIProviderTransport(mockProvider, "minimax-m2.5-free", "test-key");
    let callCount = 0;

    const response = await transport.gateRequest!(() => {
      callCount++;
      return Promise.resolve(new Response('{"error":"rate limited"}', { status: 429 }));
    });

    expect(response.status).toBe(429);
    // enqueueRequest would have climbed its 5-rung ladder here.
    expect(callCount).toBe(1);
  });

  test("takes the same body lease: a cap of 1 serialises two gate admissions", async () => {
    const transport = new OpenAIProviderTransport(mockProvider, "glm-5.2", "test-key", 1);
    const first = await transport.gateRequest!(
      async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start() {
              /* open, never closed here: the slot must stay held */
            },
          }),
          { status: 200 }
        )
    );
    let secondStarted = false;
    const second = transport.gateRequest!(async () => {
      secondStarted = true;
      return new Response('{"ok":true}', { status: 200 });
    });
    await new Promise((r) => setTimeout(r, 50));
    expect(secondStarted).toBe(false); // the first body is open and unread

    await first.body!.cancel(); // the consumer walked away: the slot frees
    expect((await drained(second)).status).toBe(200);
  }, 5000);
});
