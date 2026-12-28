// REGRESSION: mm@MiniMax-M2.5 HTTP 401 — Fixed in /fix session dev-fix-20260306-023717-beb53cef
//
// Root cause: AnthropicCompatProvider.getHeaders() always sends "x-api-key" but
// MiniMax's /anthropic/v1/messages endpoint requires "Authorization: Bearer <key>".
// Fix: RemoteProvider.authScheme: "bearer" | "x-api-key" selects the correct auth header.
//
// REGRESSION: kimi-k2.5 turn 2 fails with "unsupported content type: tool_reference"
//
// Root cause: AnthropicAPIFormat.convertMessages() passed tool_reference blocks
// as-is. tool_reference is a Claude Code-internal type for deferred tool loading (ToolSearch)
// and is not part of the Anthropic public API spec — Kimi rejects it with HTTP 400.
// Fix: stripUnsupportedContentTypes() filters tool_reference from tool_result content arrays.

import { describe, expect, it } from "bun:test";
import { AnthropicAPIFormat } from "../../adapters/anthropic-api-format.js";
import { isClientGoneError } from "../../handlers/shared/concurrency-limiter.js";
import type { RemoteProvider } from "../../handlers/shared/remote-provider-types.js";
import { settleWithin } from "../../test-support/settle-within.js";
import { AnthropicProviderTransport } from "./anthropic-compat.js";

const TEST_API_KEY = "test-key-abc123";

/**
 * #1487 — a capped transport holds its slot until the response BODY ends, not
 * until its headers arrive; a consumer that never reads the body keeps the
 * slot. Every real consumer reads or cancels what it is served.
 */
const drained = async (p: Promise<Response>): Promise<Response> => {
  const r = await p;
  await r.text();
  return r;
};

describe("AnthropicProviderTransport.getHeaders()", () => {
  it("returns Authorization: Bearer header when authScheme is 'bearer'", async () => {
    const provider: RemoteProvider = {
      name: "minimax",
      baseUrl: "https://api.minimax.io",
      apiPath: "/anthropic/v1/messages",
      apiKeyEnvVar: "MINIMAX_API_KEY",
      prefixes: ["mm@", "mmax@"],
      authScheme: "bearer",
    };

    const transport = new AnthropicProviderTransport(provider, TEST_API_KEY);
    const headers = await transport.getHeaders();

    expect(headers.Authorization).toBe(`Bearer ${TEST_API_KEY}`);
    expect(headers["x-api-key"]).toBeUndefined();
    expect(headers["anthropic-version"]).toBe("2023-06-01");
  });

  it("returns x-api-key header when authScheme is 'x-api-key'", async () => {
    const provider: RemoteProvider = {
      name: "kimi",
      baseUrl: "https://api.moonshot.cn",
      apiPath: "/anthropic/v1/messages",
      apiKeyEnvVar: "KIMI_API_KEY",
      prefixes: ["kimi@", "moon@"],
      authScheme: "x-api-key",
    };

    const transport = new AnthropicProviderTransport(provider, TEST_API_KEY);
    const headers = await transport.getHeaders();

    expect(headers["x-api-key"]).toBe(TEST_API_KEY);
    expect(headers.Authorization).toBeUndefined();
    expect(headers["anthropic-version"]).toBe("2023-06-01");
  });

  it("defaults to x-api-key when authScheme is undefined", async () => {
    const provider: RemoteProvider = {
      name: "zai",
      baseUrl: "https://api.z.ai",
      apiPath: "/anthropic/v1/messages",
      apiKeyEnvVar: "ZAI_API_KEY",
      prefixes: ["zai@"],
      // authScheme intentionally omitted — legacy / default behavior
    };

    const transport = new AnthropicProviderTransport(provider, TEST_API_KEY);
    const headers = await transport.getHeaders();

    expect(headers["x-api-key"]).toBe(TEST_API_KEY);
    expect(headers.Authorization).toBeUndefined();
    expect(headers["anthropic-version"]).toBe("2023-06-01");
  });

  it('omits auth keys for authScheme "none" while preserving provider headers', async () => {
    const provider: RemoteProvider = {
      name: "keyless-anthropic",
      baseUrl: "https://gateway.example.com",
      apiPath: "/v1/messages",
      apiKeyEnvVar: "CUSTOM_KEYLESS_ANTHROPIC_KEY",
      prefixes: ["keyless-anthropic@"],
      authScheme: "none",
      headers: { "X-Team": "platform" },
    };

    // A non-empty sentinel proves the explicit scheme wins over the key value.
    const headers = await new AnthropicProviderTransport(provider, "must-not-leak").getHeaders();

    expect(headers["X-Team"]).toBe("platform");
    expect(headers["anthropic-version"]).toBe("2023-06-01");
    expect("Authorization" in headers).toBe(false);
    expect("x-api-key" in headers).toBe(false);
  });
});

// #679/#684 (port-map row 7b): this ladder carries the same 1302 exit as the
// openai one. No route in `proxy-server-role-failover-route.test.ts` reaches
// this transport (its fake endpoints declare `format: "openai"`), so the exit
// is pinned here or nowhere.
describe("AnthropicProviderTransport 429 ladder — plan-concurrency refusal", () => {
  const provider: RemoteProvider = {
    name: "zai",
    baseUrl: "https://api.z.ai",
    apiPath: "/anthropic/v1/messages",
    apiKeyEnvVar: "ZAI_API_KEY",
    prefixes: ["gc@", "zai@"],
    authScheme: "x-api-key",
  };

  it("does not retry a 1302 refusal, and still retries an ordinary 429", async () => {
    const transport = new AnthropicProviderTransport(provider, TEST_API_KEY);
    const busy = JSON.stringify({
      error: { code: "1302", message: "Request concurrency limit exceeded" },
    });

    let busyCalls = 0;
    const busyResponse = await transport.enqueueRequest(() => {
      busyCalls++;
      return Promise.resolve(new Response(busy, { status: 429 }));
    });
    expect(busyResponse.status).toBe(429);
    expect(busyCalls).toBe(1);

    let throttleCalls = 0;
    const recovered = await transport.enqueueRequest(() => {
      throttleCalls++;
      if (throttleCalls === 1) {
        return Promise.resolve(
          new Response('{"error":"rate limited"}', {
            status: 429,
            headers: { "Retry-After": "0" },
          })
        );
      }
      return Promise.resolve(new Response('{"ok":true}', { status: 200 }));
    });
    expect(recovered.status).toBe(200);
    expect(throttleCalls).toBe(2); // the ladder itself is untouched
  }, 15_000);
});

describe("AnthropicAPIFormat — tool_reference stripping", () => {
  const adapter = new AnthropicAPIFormat("kimi-k2.5", "kimi");

  it("strips tool_reference blocks from tool_result content", () => {
    const request = {
      messages: [
        {
          role: "assistant",
          content: [{ type: "tool_use", id: "ts_0", name: "ToolSearch", input: {} }],
        },
        {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "ts_0",
              content: [
                { type: "tool_reference", tool_name: "Read" },
                { type: "tool_reference", tool_name: "Edit" },
              ],
            },
          ],
        },
      ],
    };

    const messages = adapter.convertMessages(request);
    const toolResult = messages[1].content[0];
    expect(toolResult.type).toBe("tool_result");
    // tool_reference blocks stripped, replaced with a non-empty placeholder.
    // Kimi Coding rejects empty text blocks with HTTP 400 `text content is empty`
    // (main's measured reason — the sync keeps main's code, so main's shape).
    expect(toolResult.content).toEqual([
      { type: "text", text: "[unsupported tool references omitted]" },
    ]);
  });

  it("preserves non-tool_reference content inside tool_result", () => {
    const request = {
      messages: [
        {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "ts_1",
              content: [
                { type: "text", text: "result text" },
                { type: "tool_reference", tool_name: "Glob" },
              ],
            },
          ],
        },
      ],
    };

    const messages = adapter.convertMessages(request);
    const toolResult = messages[0].content[0];
    expect(toolResult.content).toEqual([{ type: "text", text: "result text" }]);
  });

  it("passes through messages with no tool_reference unchanged", () => {
    const request = {
      messages: [
        { role: "user", content: [{ type: "text", text: "hello" }] },
        { role: "assistant", content: [{ type: "text", text: "world" }] },
      ],
    };

    const messages = adapter.convertMessages(request);
    expect(messages).toEqual(request.messages);
  });

  it("handles messages with string content unchanged", () => {
    const request = {
      messages: [{ role: "user", content: "plain string" }],
    };

    const messages = adapter.convertMessages(request);
    expect(messages[0].content).toBe("plain string");
  });
});

// ── #1487: maxConcurrency holds its slot to the response BODY ───────────────
//
// Same copy of the gate as OpenAIProviderTransport — same pins, so a drift
// between the two files cannot hide behind the other's green test. `fetch`
// settles when the headers arrive; the gate used to give the slot back at that
// moment and the SSE body was streamed outside it, so on a backend that answers
// headers on admission a cap of N bounded admissions per header round-trip,
// not concurrent generations.
describe("AnthropicProviderTransport holds the concurrency slot for the response body (#1487)", () => {
  const provider = {
    name: "glm",
    baseUrl: "https://api.z.ai",
    apiPath: "/api/anthropic/v1/messages",
  } as RemoteProvider;

  // The pin the issue asks for. The mutant it exists for: the slot released at
  // the task's settle (the pre-#1487 `finally`) ⇒ the second request starts
  // while the first stream is open ⇒ this goes red.
  it("PIN — cap 1: a second streaming request does not start while the first stream is open", async () => {
    const transport = new AnthropicProviderTransport(provider, TEST_API_KEY, 1);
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
    upstream.enqueue(encoder.encode("event: message_start\ndata: {}\n\n"));
    expect((await reader.read()).done).toBe(false); // its body is flowing — and far from over

    const second = transport.enqueueRequest(async () => {
      secondStarted = true;
      calls++;
      return new Response('{"ok":true}', { status: 200 });
    });
    await new Promise((r) => setTimeout(r, 50));
    expect(secondStarted).toBe(false); // ← the pin
    expect(calls).toBe(1);

    upstream.enqueue(encoder.encode("event: message_stop\ndata: {}\n\n"));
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
  it("a 429 the ladder discards releases its slot before the backoff", async () => {
    const transport = new AnthropicProviderTransport(provider, TEST_API_KEY, 1);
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
  it("a 429 whose body never arrives: the ladder does not wait on the read — it retries and the slot comes back", async () => {
    const transport = new AnthropicProviderTransport(provider, TEST_API_KEY, 1);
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

  // #1519 — same pin as the OpenAI transport's: the discarded 429's body is
  // cancelled, so the provider's socket is freed instead of staying open until
  // the provider ends an answer nobody will read. The test never closes this
  // stream itself (`upstream.close()` / `cancel()` absent) — the transport is
  // the caller under test. Mutant: remove the cancel on the discard ⇒ red here.
  it("a 429 the ladder discards has its BODY cancelled — the upstream stream is closed, not abandoned", async () => {
    const transport = new AnthropicProviderTransport(provider, TEST_API_KEY, 1);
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

  // Same pin as OpenAIProviderTransport's: a fetch that rejected after taking
  // its slot must not keep it — the pre-#1487 `run()` released in its `finally`.
  // The mutant: no release on the throw ⇒ the only slot stays taken ⇒ the next
  // request never starts and this times out.
  it("a fetch that throws gives its slot back — the next request does not queue behind it", async () => {
    const transport = new AnthropicProviderTransport(provider, TEST_API_KEY, 1);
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

  it("#1487 (2): a declared cap the gate disables is announced NOT applied, and is not in force", async () => {
    const lines: string[] = [];
    const realLog = console.log;
    const prev = process.env.CLAUDISH_LOCAL_QUEUE_ENABLED;
    process.env.CLAUDISH_LOCAL_QUEUE_ENABLED = "0";
    console.log = (...a: unknown[]) => void lines.push(a.join(" "));
    try {
      const transport = new AnthropicProviderTransport(provider, TEST_API_KEY, 1);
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

  it("#1487 (2): with the gate open the same cap IS in force", async () => {
    const transport = new AnthropicProviderTransport(provider, TEST_API_KEY, 1);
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
  it("CLAUDISH_CONCURRENCY_HOLD=0 gives the slot back at the headers", async () => {
    const prev = process.env.CLAUDISH_CONCURRENCY_HOLD;
    process.env.CLAUDISH_CONCURRENCY_HOLD = "0";
    try {
      const transport = new AnthropicProviderTransport(provider, TEST_API_KEY, 1);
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

// #1635 — same wiring pin as OpenAIProviderTransport's: the anthropic-compat
// transports (Z.AI, MiniMax, Kimi) share the cluster key and throttle in
// synchronized bursts, so a corpse waiter here costs the whole lane. A queued
// client-gone waiter must make ZERO upstream fetches.
//
// PORT NOTE (main → v15) — the client's signal rides `opts.admissionSignal`
// here: `opts.signal` is this attempt's own signal on this branch and it
// governs the FETCH and the ladder's backoff sleep (#1209 keeps the streaming
// fetch free of a client signal; the measured dead population was 45
// `stream:true` requests and 0 `stream:false`).
describe("AnthropicProviderTransport client-gone waiters (#1635)", () => {
  const provider: RemoteProvider = {
    name: "zai-coding",
    baseUrl: "https://api.z.ai",
    apiPath: "/v1/messages",
    apiKeyEnvVar: "ZAI_API_KEY",
    prefixes: ["zai@"],
    authScheme: "bearer",
  };

  it("a queued request whose client aborts makes ZERO upstream fetches", async () => {
    const transport = new AnthropicProviderTransport(provider, TEST_API_KEY, 1);
    let upstream!: ReadableStreamDefaultController<Uint8Array>;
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
      await new Promise((r) => setTimeout(r, 10));
      controller.abort();
      const outcome = await settleWithin(waiter, 2000);
      expect(outcome.status).toBe("rejected");
      expect((outcome as { status: "rejected"; reason: Error }).reason.name).toBe("AbortError");
      expect(waiterFetches).toBe(0); // ZERO upstream calls for the departed client
    } finally {
      upstream.close();
      await holder.text();
    }
    const next = await transport.enqueueRequest(() =>
      Promise.resolve(new Response('{"ok":true}', { status: 200 }))
    );
    expect(next.status).toBe(200);
  }, 8000);

  // Same pin as OpenAIProviderTransport's (the review's mutant A2): a copy of
  // the gate that passes the signal on the FIRST admission only stayed green,
  // while the gate promises a client that left during a 429 backoff is not
  // served by the retry. The holder's lease outlasts the whole sleep: the
  // retry admission is certain to find the limiter full.
  it("the client signal applies at EVERY admission: a client that leaves during a 429 backoff gets no retry", async () => {
    const transport = new AnthropicProviderTransport(provider, TEST_API_KEY, 1);
    const controller = new AbortController();
    let bFetches = 0;
    const b = transport.enqueueRequest(
      () => {
        bFetches++;
        if (bFetches === 1) {
          // #1487 — A reads its body as it arrives: its lease ends with its
          // fetch and nothing is left dangling.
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

    // `settleWithin`, never a bare await: under the mutant the retry waits out
    // the holder's lease and is SERVED to a client that had left — red here,
    // by name.
    const outcome = await settleWithin(b, 6000);
    expect(outcome.status).toBe("rejected");
    expect(isClientGoneError((outcome as { status: "rejected"; reason: unknown }).reason)).toBe(
      true
    );
    expect(bFetches).toBe(1); // the retry was never issued
  }, 10000);

  // Review of PR #1638: the pin above keeps the cap FULL at the retry, so it
  // exercises the refusal inside the limiter's capacity branch alone. This
  // ladder sleeps OUTSIDE the slot too; with nobody else queued the retry
  // finds it FREE — and there the departure was not seen: the retry was
  // admitted and fetched upstream.
  it("a client that leaves during a 429 backoff gets no retry on a FREE slot either", async () => {
    const transport = new AnthropicProviderTransport(provider, TEST_API_KEY, 1);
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
    const outcome = await settleWithin(b, 6000);
    expect(outcome.status).toBe("rejected");
    const reason = (outcome as { status: "rejected"; reason: unknown }).reason;
    expect(isClientGoneError(reason)).toBe(true);
    expect(bFetches).toBe(1); // the retry was never issued
  }, 10000);
});

// #1239 — a liveness probe (`x-claudish-probe: 1`) forgoes the 429 ladder, as
// the OpenAI transport does: the first 429 goes back AT ONCE. The probe's
// caller — every seat's watchdog, 90 s — carries a shorter bound than the
// ladder's, and a probe that waits there dies inside the wait while the local
// process is healthy.
describe("AnthropicProviderTransport 429 ladder — skipped for a liveness probe (#1239)", () => {
  const provider: RemoteProvider = {
    name: "zai",
    baseUrl: "https://api.z.ai",
    apiPath: "/anthropic/v1/messages",
    apiKeyEnvVar: "ZAI_API_KEY",
    prefixes: ["gc@", "zai@"],
    authScheme: "x-api-key",
  };

  // A burst, no quota/plan wording: the shape that walks the full ladder.
  const burst = () => Promise.resolve(new Response('{"error":"rate limited"}', { status: 429 }));

  it("the first 429 goes back AT ONCE: one call, no sleep", async () => {
    const transport = new AnthropicProviderTransport(provider, TEST_API_KEY);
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
    expect(await response.text()).toContain("rate limited");
    expect(Date.now() - startedAt).toBeLessThan(400); // the first rung alone sleeps 500 ms
  }, 15_000);

  it("CONTROL: the same 429 WITHOUT the flag still walks the ladder", async () => {
    const transport = new AnthropicProviderTransport(provider, TEST_API_KEY);
    let callCount = 0;

    const response = await transport.enqueueRequest(() => {
      callCount++;
      return burst();
    }, {});

    expect(callCount).toBe(3); // 1 + 2 retries (bounded budget)
    expect(response.status).toBe(429);
  }, 15_000);
});
