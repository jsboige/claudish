import { describe, expect, test } from "bun:test";
import { StepBusyError, isClientGoneError } from "../../handlers/shared/concurrency-limiter.js";
import type { RemoteProvider } from "../../handlers/shared/remote-provider-types.js";
import { settleWithin } from "../../test-support/settle-within.js";
import { OpenAIProviderTransport } from "./openai.js";

const mockProvider: RemoteProvider = {
  name: "opencode-zen",
  baseUrl: "https://opencode.ai/zen",
  apiPath: "/v1/chat/completions",
  apiKeyEnvVar: "OPENCODE_API_KEY",
  prefixes: ["zen@"],
};

/**
 * #1487 — a capped transport holds its slot until the response BODY ends, not
 * until its headers arrive. A consumer that never reads the body therefore
 * keeps the slot. Every real consumer reads or cancels what it is served; the
 * capped pins below do the same, so none of them leaves a lease dangling
 * across a test.
 */
const drained = async (p: Promise<Response>): Promise<Response> => {
  const r = await p;
  await r.text();
  return r;
};

describe("OpenAIProviderTransport.getHeaders()", () => {
  test('authScheme "none" omits auth keys while preserving provider headers', async () => {
    const provider: RemoteProvider = {
      name: "keyless-openai",
      baseUrl: "https://gateway.example.com/v1",
      apiPath: "/chat/completions",
      apiKeyEnvVar: "CUSTOM_KEYLESS_OPENAI_KEY",
      prefixes: ["keyless-openai@"],
      authScheme: "none",
      headers: { "X-Team": "platform" },
    };

    // A non-empty sentinel makes the scheme, rather than an accidentally empty
    // key, responsible for suppressing both standard auth headers.
    const transport = new OpenAIProviderTransport(provider, "test-model", "must-not-leak");
    const headers = await transport.getHeaders();

    expect(headers["X-Team"]).toBe("platform");
    expect("Authorization" in headers).toBe(false);
    expect("x-api-key" in headers).toBe(false);
  });

  test('authScheme "x-api-key" still emits the declared key', async () => {
    const provider: RemoteProvider = {
      name: "x-api-key-openai",
      baseUrl: "https://gateway.example.com/v1",
      apiPath: "/chat/completions",
      apiKeyEnvVar: "CUSTOM_X_API_KEY_OPENAI_KEY",
      prefixes: ["x-api-key-openai@"],
      authScheme: "x-api-key",
    };

    const headers = await new OpenAIProviderTransport(
      provider,
      "test-model",
      "declared-x-api-key"
    ).getHeaders();

    expect(headers["x-api-key"]).toBe("declared-x-api-key");
    expect("Authorization" in headers).toBe(false);
  });
});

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
    expect(callCount).toBe(3); // 1 initial + 2 retries (bounded budget)
  }, 10000);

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

  test("skips retry on terminal 429 (billing/balance)", async () => {
    const transport = new OpenAIProviderTransport(mockProvider, "minimax-m2.5-free", "test-key");
    let callCount = 0;
    const startTime = Date.now();

    // GLM-style insufficient-balance error
    const body = JSON.stringify({
      error: {
        code: "1113",
        message: "Insufficient balance or no resource package. Please recharge.",
      },
    });
    const response = await transport.enqueueRequest(() => {
      callCount++;
      return Promise.resolve(new Response(body, { status: 429 }));
    });

    const elapsed = Date.now() - startTime;
    expect(response.status).toBe(429);
    expect(callCount).toBe(1); // No retry
    expect(elapsed).toBeLessThan(500); // No backoff sleep
  });

  // #679/#684 (port-map row 7b): the plan's REQUEST-concurrency slot frees on
  // its own, so no wait inside this ladder can outlast it. The code is the
  // contract — the wording has two measured spellings.
  test("does not retry a 1302 plan-concurrency refusal — the cascade's skip is the only action", async () => {
    const transport = new OpenAIProviderTransport(mockProvider, "glm-5.2", "test-key");
    let callCount = 0;
    const body = JSON.stringify({
      error: {
        code: "1302",
        message: "Request concurrency limit exceeded",
        type: "rate_limit_error",
      },
    });
    const response = await transport.enqueueRequest(() => {
      callCount++;
      return Promise.resolve(new Response(body, { status: 429 }));
    });

    expect(response.status).toBe(429);
    expect(callCount).toBe(1); // No retry
  });
});

describe("isTerminal429", () => {
  test("detects insufficient balance variants", async () => {
    const { isTerminal429 } = await import("./openai.js");
    expect(isTerminal429('{"error":"Insufficient balance"}')).toBe(true);
    expect(isTerminal429('{"error":"insufficient_balance"}')).toBe(true);
    expect(isTerminal429('{"error":"insufficient_quota"}')).toBe(true);
    expect(isTerminal429('{"error":"You exceeded your current quota"}')).toBe(true);
    expect(isTerminal429('{"code":"1113"}')).toBe(true);
    expect(isTerminal429('{"code":1113}')).toBe(true);
  });

  test("retries unknown 429 bodies", async () => {
    const { isTerminal429 } = await import("./openai.js");
    expect(isTerminal429('{"error":"rate limit exceeded"}')).toBe(false);
    expect(isTerminal429('{"error":"too many requests"}')).toBe(false);
    expect(isTerminal429("")).toBe(false);
  });

  test("matches the real OpenAI insufficient_quota body (composed-handler remaps it to a visible 400)", async () => {
    const { isTerminal429 } = await import("./openai.js");
    // Exact shape OpenAI returns on a billing/quota failure. composed-handler
    // remaps this 429 → 400 invalid_request_error so Claude Code surfaces the
    // message instead of silently retrying.
    const realBody = JSON.stringify({
      error: {
        message: "You exceeded your current quota, please check your plan and billing details.",
        type: "insufficient_quota",
        code: "insufficient_quota",
      },
    });
    expect(isTerminal429(realBody)).toBe(true);
    // A genuine transient rate-limit must still be retried (not remapped).
    const transient = JSON.stringify({
      error: { message: "Rate limit reached for requests", code: "rate_limit_exceeded" },
    });
    expect(isTerminal429(transient)).toBe(false);
  });
});

test.each(["codex-mini-latest", "gpt-5-codex", "plain-model"])(
  "transport uses baseUrl + apiPath and declares Chat Completions for %s",
  (model) => {
    const transport = new OpenAIProviderTransport(mockProvider, model, "test-key");
    expect(transport.getEndpoint()).toBe(mockProvider.baseUrl + mockProvider.apiPath);
    expect(transport.streamFormat).toBe("openai-sse");
    const custom = new OpenAIProviderTransport(
      { ...mockProvider, baseUrl: "https://fixture.invalid/custom", apiPath: "/endpoint" },
      model,
      "test-key"
    );
    expect(custom.getEndpoint()).toBe("https://fixture.invalid/custom/endpoint");
  }
);

/**
 * #641 / #431 AC3 — the declared cap is what bounds a cascade step's wait.
 *
 * Three sides, because each one alone can be green for the wrong reason: a
 * capped transport rejects a bounded admission once its single slot is held
 * (the limiter exists AND the first-admission gate reads the budget); an
 * uncapped transport resolves the same call (absence means unbounded, AC4);
 * and the bound is charged on the FIRST admission only, so a 429 retry is never
 * charged a second time.
 */
describe("#641 — a declared cap bounds a step's first admission only", () => {
  const ok = () => Promise.resolve(new Response("{}", { status: 200 }));

  test("cap 1 + busyWaitMs: the second admission rejects with StepBusyError", async () => {
    const transport = new OpenAIProviderTransport(mockProvider, "glm-5.2", "test-key", 1);
    let release!: (response: Response) => void;
    const first = transport.enqueueRequest(
      () =>
        new Promise<Response>((resolve) => {
          release = resolve;
        })
    );
    await new Promise((r) => setTimeout(r, 20)); // let the first admission take the slot

    await expect(transport.enqueueRequest(ok, { busyWaitMs: 50 })).rejects.toBeInstanceOf(
      StepBusyError
    );

    release(new Response("{}", { status: 200 }));
    await first;
  }, 15000);

  test("no cap declared: the same call resolves — behaviour unchanged (AC4)", async () => {
    const transport = new OpenAIProviderTransport(mockProvider, "glm-5.2", "test-key");
    const response = await transport.enqueueRequest(ok, { busyWaitMs: 50 });
    expect(response.status).toBe(200);
  }, 15000);

  test("a 429-retry admission is unbounded — the bound never rides the ladder", async () => {
    const transport = new OpenAIProviderTransport(mockProvider, "glm-5.2", "test-key", 1);
    let calls = 0;
    const b = transport
      .enqueueRequest(
        () => {
          calls++;
          if (calls === 1) {
            // While B backs off (Retry-After: 0), A takes the only slot and
            // holds it ~400 ms — B's RETRY admission finds the limiter full.
            // #1487: A must CONSUME its body to give the slot back — an unread
            // body now holds it, which is the whole point of the hold.
            void transport
              .enqueueRequest(
                () =>
                  new Promise<Response>((resolve) => {
                    setTimeout(() => resolve(new Response("{}", { status: 200 })), 400);
                  })
              )
              .then((r) => r.text());
            return Promise.resolve(
              new Response('{"error":"rate limited"}', {
                status: 429,
                headers: { "Retry-After": "0" },
              })
            );
          }
          return ok();
        },
        { busyWaitMs: 100 }
      )
      .then((r) => r.status);

    // Pre-fix (main's CR S1): the retry's gate re-applied the 100 ms bound and
    // rejected with StepBusyError — a skip-shaped failure for a request the
    // backend had ALREADY answered 429 on. Post-fix the retry admits unbounded
    // and waits out A's lease.
    await expect(b).resolves.toBe(200);
  }, 15000);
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

  // "The cap gates the fetch, NOT the backoff sleep" survives the hold: a 429
  // the ladder is about to retry is discarded, and its slot is not held across
  // the backoff. On v14 the 429 sniff above reads a CLONE to completion, which
  // drains the source and frees the slot as well; `releaseHeldSlot` is kept for
  // parity with main, where that sniff is bounded (#679) and a body that never
  // arrives must not wait out the hold ceiling. The pin asserts the observable
  // contract: the queued request starts BEFORE the retry's backoff elapses.
  test("a 429 the ladder discards releases its slot before the backoff", async () => {
    const transport = new OpenAIProviderTransport(mockProvider, "glm-5.2", "test-key", 1);
    let calls = 0;
    let secondStartedAt: number | null = null;
    const t0 = Date.now();

    const first = transport.enqueueRequest(() => {
      calls++;
      if (calls === 1) {
        return Promise.resolve(
          new Response("rate limited", { status: 429, headers: { "Retry-After": "1" } })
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
    expect(await r1.text()).toBe('{"ok":true}'); // drain the held body: the release
    expect(calls).toBe(3); // the 429, the overtaking request, the retry
    expect(secondStartedAt).toBeLessThan(900); // started during the 1 s backoff
  }, 20000);

  // #1510 — the ladder's body read is BOUNDED. The sniffed response is the
  // HELD one (#1487): an unbounded `clone().text()` on a body that never
  // completes parks the endpoint's slot until the hold ceiling (30 min), and
  // the request itself never returns. The mutant: the read back to
  // `.clone().text()` ⇒ the ladder never returns ⇒ `settleWithin` reports
  // "pending" and this pin goes red BY NAME, not as a hung file.
  test("a 429 whose body never arrives: the ladder does not wait on the read — it retries and the slot comes back", async () => {
    const transport = new OpenAIProviderTransport(mockProvider, "glm-5.2", "test-key", 1);
    let calls = 0;
    const never = new ReadableStream<Uint8Array>({
      start() {
        /* no enqueue, no close — the body never ends on its own */
      },
    });
    const first = transport.enqueueRequest(async () => {
      calls++;
      if (calls === 1) return new Response(never, { status: 429 });
      return new Response('{"ok":true}', { status: 200 });
    });
    // The read is bounded at 2 s; the ladder then reads that body as an
    // unreadable one and retries.
    const settled = await settleWithin(first, 10000);
    expect(settled.status).toBe("fulfilled");
    if (settled.status !== "fulfilled")
      throw new Error("the ladder waited on a body that never arrives");
    expect((settled.value as Response).status).toBe(200);
    expect(calls).toBe(2); // the 429 and its retry
    // #1519 — nothing to close here: the transport cancelled the discarded body
    // itself, which left that stream closed (closing it again throws
    // "Controller is already closed", measured). The next pin asserts the
    // cancellation by name.
  }, 20000);

  // #1519 — releasing the slot is not closing the answer. The body of a 429 the
  // ladder discards must be CANCELLED: otherwise the provider's socket stays
  // open until the provider ends an answer nobody will ever read. The test never
  // closes this stream itself — no `upstream.close()`, no `cancel()` — because
  // the transport is the caller under test. Mutant: remove the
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

    const settled = await settleWithin(first, 10000);
    expect(settled.status).toBe("fulfilled");
    if (settled.status !== "fulfilled") throw new Error("the ladder never returned");
    expect((settled.value as Response).status).toBe(200);
    expect(calls).toBe(2);
    expect(cancelled).toBe(true);
  }, 20000);

  // Same pin as AnthropicProviderTransport's: a fetch that rejected after
  // taking its slot must not keep it — the pre-#1487 `run()` released in its
  // `finally`. The mutant: no release on the throw ⇒ the only slot stays taken
  // ⇒ the next request never starts and this times out.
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

    const next = transport.enqueueRequest(async () => {
      calls++;
      return new Response('{"ok":true}', { status: 200 });
    });
    // `settleWithin`, not `await next`: a mutant that drops the release on the
    // throw must fail this line BY NAME instead of suspending the whole file.
    const settled = await settleWithin(next, 2000);
    expect(settled.status).toBe("fulfilled");
    if (settled.status !== "fulfilled") throw new Error("the slot was never released");
    expect(calls).toBe(2);
    expect(await (settled.value as Response).text()).toBe('{"ok":true}');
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

// #1635 — the hub served corpses: a waiter whose client left kept its FIFO
// place, and when its turn came the transport called the provider anyway
// (`stop=client-cancel` under 1 s after a 20-min wait). The wiring that kills
// it: ComposedHandler hands the transport the client's signal, and the
// transport hands it to the limiter's WAIT. A queued client-gone waiter must
// make ZERO upstream fetches.
//
// PORT NOTE (main → v15) — on this branch the client's signal rides
// `opts.admissionSignal`, NOT `opts.signal`: `opts.signal` is this attempt's
// own signal (the deadline clamp, the internal call's deadline and, for a
// non-streaming request, the client's departure) and it governs the FETCH and
// the ladder's backoff sleep. #1209 deliberately keeps the STREAMING fetch
// free of a client signal, and the measured dead population (hub po-2025,
// 10/12 04:10Z-04:50Z, glm-5.4) was 45 dead requests — every one
// `stream:true`, 0 `stream:false`. The admission therefore needs its own
// option, at the client's scope, bound for a streaming request too.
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
        { admissionSignal: controller.signal }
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
      { admissionSignal: controller.signal }
    );

    // Pre-fix under the mutant: the retry admitted without the signal, waited
    // out A's lease and was SERVED to a client that had left.
    // `settleWithin`, never a bare await: the red is this line, by name.
    const outcome = await settleWithin(b, 6000);
    expect(outcome.status).toBe("rejected");
    expect(isClientGoneError((outcome as { status: "rejected"; reason: unknown }).reason)).toBe(
      true
    );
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
      { admissionSignal: controller.signal }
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

// #1239 — a liveness probe (`x-claudish-probe: 1`) forgoes the 429 ladder: the
// first 429 goes back AT ONCE. The ladder is a wait for a busy provider, and
// the probe's caller — every seat's watchdog, 90 s — carries a shorter bound
// of its own: a probe that waits there dies inside the wait while the local
// process is healthy. On this base the ladder is short (2 retries, 500 ms then
// 1 s), so what is forgone here is ~1.5 s of sleep — the RULE is what travels,
// and the rule is: skip the ladder, never the concurrency-slot wait (which
// #1636 already handles: a probe never queues at all).
describe("OpenAIProviderTransport 429 ladder — skipped for a liveness probe (#1239)", () => {
  // A burst, no quota/plan wording: the shape that walks the full ladder.
  const burst = () => Promise.resolve(new Response('{"error":"rate limited"}', { status: 429 }));

  test("the first 429 goes back AT ONCE: one call, no sleep", async () => {
    const transport = new OpenAIProviderTransport(mockProvider, "glm-5.2", "test-key");
    let callCount = 0;
    const startedAt = Date.now();

    const response = await transport.enqueueRequest(
      () => {
        callCount++;
        return burst();
      },
      { livenessProbe: true }
    );

    expect(callCount).toBe(1); // a ladder not skipped would pay 3 (1 + 2 retries)
    expect(response.status).toBe(429); // the provider's own answer, intact
    expect(await response.text()).toContain("rate limited"); // body still readable
    expect(Date.now() - startedAt).toBeLessThan(400); // the first rung alone sleeps 500 ms
  }, 15_000);

  test("CONTROL: the same 429 WITHOUT the flag still walks the ladder", async () => {
    const transport = new OpenAIProviderTransport(mockProvider, "glm-5.2", "test-key");
    let callCount = 0;

    const response = await transport.enqueueRequest(() => {
      callCount++;
      return burst();
    }, {});

    expect(callCount).toBe(3); // 1 + 2 retries (bounded budget)
    expect(response.status).toBe(429);
  }, 15_000);
});
