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

import { describe, it, test, expect } from "bun:test";
import { AnthropicCompatProvider, AnthropicProviderTransport } from "./anthropic-compat.js";
import { AnthropicAPIFormat } from "../../adapters/anthropic-api-format.js";
import type { RemoteProvider } from "../../handlers/shared/remote-provider-types.js";
import { isClientGoneError, StepBusyError } from "../../handlers/shared/concurrency-limiter.js";
import { settleWithin } from "../../test-support/settle-within.js";

const TEST_API_KEY = "test-key-abc123";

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

describe("AnthropicCompatProvider.getHeaders()", () => {
  it("returns Authorization: Bearer header when authScheme is 'bearer'", async () => {
    const provider: RemoteProvider = {
      name: "minimax",
      baseUrl: "https://api.minimaxi.com",
      apiPath: "/anthropic/v1/messages",
      apiKeyEnvVar: "MINIMAX_API_KEY",
      prefixes: ["mm@", "mmax@"],
      authScheme: "bearer",
    };

    const transport = new AnthropicCompatProvider(provider, TEST_API_KEY);
    const headers = await transport.getHeaders();

    expect(headers["Authorization"]).toBe(`Bearer ${TEST_API_KEY}`);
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

    const transport = new AnthropicCompatProvider(provider, TEST_API_KEY);
    const headers = await transport.getHeaders();

    expect(headers["x-api-key"]).toBe(TEST_API_KEY);
    expect(headers["Authorization"]).toBeUndefined();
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

    const transport = new AnthropicCompatProvider(provider, TEST_API_KEY);
    const headers = await transport.getHeaders();

    expect(headers["x-api-key"]).toBe(TEST_API_KEY);
    expect(headers["Authorization"]).toBeUndefined();
    expect(headers["anthropic-version"]).toBe("2023-06-01");
  });
});

describe("AnthropicProviderTransport.enqueueRequest 429 retry (+ jitter)", () => {
  const provider: RemoteProvider = {
    name: "zai",
    baseUrl: "https://api.z.ai",
    apiPath: "/anthropic/v1/messages",
    apiKeyEnvVar: "ZAI_API_KEY",
    prefixes: ["zai@"],
  };

  test("retries on HTTP 429 then returns the eventual success", async () => {
    const transport = new AnthropicProviderTransport(provider, "test-key");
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
  }, 15000); // 2s + 4s backoff (+ up to 2s jitter)

  test("does not retry non-429 responses", async () => {
    const transport = new AnthropicProviderTransport(provider, "test-key");
    let callCount = 0;

    const response = await transport.enqueueRequest(() => {
      callCount++;
      return Promise.resolve(new Response('{"error":"bad request"}', { status: 400 }));
    });

    expect(response.status).toBe(400);
    expect(callCount).toBe(1); // No retry
  });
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
    // Kimi Coding rejects empty text blocks with HTTP 400 `text content is empty`.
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

// The tool_reference strip above makes a deferred tool impossible to load on this
// wire. Kimi Coding honors `defer_loading` (probe 05/11: a deferred tool behind a
// placeholder result → the model re-issues ToolSearch 2/2; same tool undeferred →
// called directly 2/2), so the flag has to go with the blocks that would lift it.
describe("AnthropicAPIFormat — defer_loading dropped (tool_reference cannot load it here)", () => {
  const adapter = new AnthropicAPIFormat("k3", "kimi-coding");
  const request = {
    tools: [
      { name: "Bash", description: "run", input_schema: { type: "object" } },
      { name: "CronList", description: "list", input_schema: { type: "object" }, defer_loading: true },
      { name: "mcp__srv__tool", input_schema: { type: "object" }, defer_loading: false, cache_control: { type: "ephemeral" } },
    ],
  };

  it("drops defer_loading from every tool and keeps every other field", () => {
    const prev = process.env.CLAUDISH_ANTHROPIC_WIRE_UNDEFER;
    delete process.env.CLAUDISH_ANTHROPIC_WIRE_UNDEFER;
    try {
      const tools = adapter.convertTools(request);
      expect(tools).toEqual([
        { name: "Bash", description: "run", input_schema: { type: "object" } },
        { name: "CronList", description: "list", input_schema: { type: "object" } },
        { name: "mcp__srv__tool", input_schema: { type: "object" }, cache_control: { type: "ephemeral" } },
      ]);
      expect(tools.some((t: any) => "defer_loading" in t)).toBe(false);
      // The client's request is not mutated (it is logged/captured as received).
      expect(request.tools[1]).toHaveProperty("defer_loading", true);
    } finally {
      if (prev === undefined) delete process.env.CLAUDISH_ANTHROPIC_WIRE_UNDEFER;
      else process.env.CLAUDISH_ANTHROPIC_WIRE_UNDEFER = prev;
    }
  });

  it("an empty value (compose ${VAR:-}) behaves as unset", () => {
    const prev = process.env.CLAUDISH_ANTHROPIC_WIRE_UNDEFER;
    process.env.CLAUDISH_ANTHROPIC_WIRE_UNDEFER = "";
    try {
      expect(adapter.convertTools(request).some((t: any) => "defer_loading" in t)).toBe(false);
    } finally {
      if (prev === undefined) delete process.env.CLAUDISH_ANTHROPIC_WIRE_UNDEFER;
      else process.env.CLAUDISH_ANTHROPIC_WIRE_UNDEFER = prev;
    }
  });

  it("kill switch CLAUDISH_ANTHROPIC_WIRE_UNDEFER=0 passes the tools through untouched", () => {
    const prev = process.env.CLAUDISH_ANTHROPIC_WIRE_UNDEFER;
    process.env.CLAUDISH_ANTHROPIC_WIRE_UNDEFER = "0";
    try {
      expect(adapter.convertTools(request)).toBe(request.tools);
    } finally {
      if (prev === undefined) delete process.env.CLAUDISH_ANTHROPIC_WIRE_UNDEFER;
      else process.env.CLAUDISH_ANTHROPIC_WIRE_UNDEFER = prev;
    }
  });

  it("a request without tools still yields an empty list", () => {
    expect(adapter.convertTools({})).toEqual([]);
  });
});

describe("AnthropicProviderTransport 429 backoff releases the concurrency slot", () => {
  // Same defect and same fix as OpenAIProviderTransport. It bites harder here:
  // these providers (Z.AI, MiniMax, Kimi) share ONE key across the cluster, so
  // they throttle in synchronized bursts — exactly when holding a slot through
  // the backoff blocks the most traffic.
  const provider = {
    name: "glm",
    baseUrl: "https://api.z.ai",
    apiPath: "/api/anthropic/v1/messages",
  } as RemoteProvider;

  test("a request in 429 backoff does not block another request to the same provider", async () => {
    const transport = new AnthropicProviderTransport(provider, TEST_API_KEY, 1);
    const order: string[] = [];

    let aCalls = 0;
    // #1487 — each consumer reads its body: the slot is held until the body
    // ends, so a pin that never read it would park the only slot for good.
    const a = drained(
      transport.enqueueRequest(() => {
        aCalls++;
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

    await new Promise((r) => setTimeout(r, 100));

    const b = drained(
      transport.enqueueRequest(() => Promise.resolve(new Response('{"ok":true}', { status: 200 })))
    ).then(() => order.push("B"));

    await Promise.all([a, b]);

    expect(order).toEqual(["B", "A"]);
    expect(aCalls).toBe(2);
  }, 15000);

  test("still caps concurrent fetches at maxConcurrency", async () => {
    const transport = new AnthropicProviderTransport(provider, TEST_API_KEY, 2);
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

    expect(peak).toBe(2);
  });
});

describe("AnthropicProviderTransport busy bound applies to the first admission only (#431 CR S1)", () => {
  // Same copy of the gate as OpenAIProviderTransport — same pin, so a drift
  // between the two files cannot hide behind the other's green test.
  const provider = {
    name: "glm",
    baseUrl: "https://api.z.ai",
    apiPath: "/api/anthropic/v1/messages",
  } as RemoteProvider;

  test("a 429-retry admission is unbounded — the bound never rides the ladder", async () => {
    const transport = new AnthropicProviderTransport(provider, TEST_API_KEY, 1);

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
    // with StepBusyError. Post-fix the retry admits unbounded and waits out
    // A's lease.
    // #1487: `settleWithin`, not `expect(b).resolves` — under a mutant that
    // parks B for good (a discarded 429 keeping its slot) this line goes red by
    // name instead of suspending the file.
    expect(await settleWithin(b, 12000)).toEqual({ status: "fulfilled", value: 200 });
  }, 15000);

  // Same pin as OpenAIProviderTransport's — the other half of CR S1: the FIRST
  // admission is bounded, and #1487's rewrite of the gate kept the bound.
  // The mutant: the budget not handed to `acquire` ⇒ the waiter waits unbounded
  // ⇒ it is still pending when the assertion's own budget runs out.
  test("the first admission keeps its bound: an expired busy wait rejects with StepBusyError", async () => {
    const transport = new AnthropicProviderTransport(provider, TEST_API_KEY, 1);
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

// #1635 — same wiring pin as OpenAIProviderTransport's: the anthropic-compat
// transports (Z.AI, MiniMax, Kimi) share the cluster key and throttle in
// synchronized bursts, so a corpse waiter here costs the whole lane. A queued
// client-gone waiter must make ZERO upstream fetches.
describe("AnthropicProviderTransport client-gone waiters (#1635)", () => {
  const provider = {
    name: "zai-coding",
    baseUrl: "https://api.z.ai",
    apiPath: "/v1/messages",
    authScheme: "bearer",
  } as RemoteProvider;

  test("a queued request whose client aborts makes ZERO upstream fetches", async () => {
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
        { signal: controller.signal }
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
  // served by the retry. This ladder's backoff carries up to 1 s of jitter, so
  // the holder's lease outlasts the whole sleep: the retry admission is
  // certain to find the limiter full.
  test("the client signal applies at EVERY admission: a client that leaves during a 429 backoff gets no retry", async () => {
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
      { signal: controller.signal }
    );

    // `settleWithin`, never a bare await: under the mutant the retry waits out
    // A's lease and is SERVED to a client that had left — red here, by name.
    const outcome = await settleWithin(b, 6000);
    expect(outcome.status).toBe("rejected");
    expect(
      isClientGoneError((outcome as { status: "rejected"; reason: unknown }).reason)
    ).toBe(true);
    expect(bFetches).toBe(1); // the retry was never issued
  }, 10000);

  // Review of PR #1638: the pin above keeps the cap FULL at the retry, so it
  // exercises the refusal inside the limiter's capacity branch alone. This
  // ladder sleeps OUTSIDE the slot too; with nobody else queued the retry
  // finds it FREE — and there the departure was not seen: the retry was
  // admitted and fetched upstream.
  test("a client that leaves during a 429 backoff gets no retry on a FREE slot either", async () => {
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
    const outcome = await settleWithin(b, 6000);
    expect(outcome.status).toBe("rejected");
    const reason = (outcome as { status: "rejected"; reason: unknown }).reason;
    expect(isClientGoneError(reason)).toBe(true);
    expect(bFetches).toBe(1); // the retry was never issued
  }, 10000);
});

describe("AnthropicProviderTransport 429 quota-wall short-circuit", () => {
  const provider = {
    name: "minimax-coding",
    baseUrl: "https://api.minimaxi.com",
    apiPath: "/anthropic/v1/messages",
    authScheme: "bearer",
  } as RemoteProvider;
  // MiniMax counts down to its reset; the word that arms the predicate is "quota".
  const WALL = '{"error":{"message":"Your quota has been exhausted, resets in 3h"}}';
  const BURST = '{"error":{"message":"too many requests, retry shortly"}}';

  test("a quota wall skips the jittered ladder", async () => {
    const transport = new AnthropicProviderTransport(provider, TEST_API_KEY);
    let callCount = 0;
    const startTime = Date.now();

    const response = await transport.enqueueRequest(() => {
      callCount++;
      return Promise.resolve(new Response(WALL, { status: 429 }));
    });

    expect(response.status).toBe(429);
    expect(callCount).toBe(1);
    expect(Date.now() - startTime).toBeLessThan(1000);
    expect(await response.text()).toBe(WALL); // body preserved for the caller
  }, 10000);

  test("a BURST still walks the ladder — jitter path unaffected", async () => {
    const transport = new AnthropicProviderTransport(provider, TEST_API_KEY);
    let callCount = 0;
    const startTime = Date.now();

    const response = await transport.enqueueRequest(() => {
      callCount++;
      if (callCount === 1) return Promise.resolve(new Response(BURST, { status: 429 }));
      return Promise.resolve(new Response('{"ok":true}', { status: 200 }));
    });

    expect(response.status).toBe(200);
    expect(callCount).toBe(2);
    expect(Date.now() - startTime).toBeGreaterThanOrEqual(1900); // 2s rung + jitter
  }, 15000);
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
  test("PIN — cap 1: a second streaming request does not start while the first stream is open", async () => {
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
  // the ladder is about to retry is discarded UNREAD, and a body that never
  // arrives cannot be waited out — its slot goes back by name. The mutant: no
  // release on the discard ⇒ the only slot stays taken ⇒ the second request
  // never starts and this times out.
  test("a 429 the ladder discards gives its slot back before the backoff — even when its body never arrives", async () => {
    const transport = new AnthropicProviderTransport(provider, TEST_API_KEY, 1);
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

  // #1519 — same pin as the OpenAI transport's: the discarded 429's body is
  // cancelled, so the provider's socket is freed instead of staying open until
  // the provider ends an answer nobody will read. The test never closes this
  // stream itself (`upstream.close()` / `cancel()` absent) — the transport is
  // the caller under test. Mutant: remove the cancel on the discard ⇒ red here.
  test("a 429 the ladder discards has its BODY cancelled — the upstream stream is closed, not abandoned", async () => {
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

    const r1 = await first;
    expect(r1.status).toBe(200);
    expect(calls).toBe(2);
    expect(cancelled).toBe(true);
  }, 20000);

  // Same pin as OpenAIProviderTransport's: a fetch that rejected after taking
  // its slot must not keep it — the pre-#1487 `run()` released in its `finally`.
  // The mutant: no release on the throw ⇒ the only slot stays taken ⇒ the next
  // request never starts and this times out.
  test("a fetch that throws gives its slot back — the next request does not queue behind it", async () => {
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

  test("#1487 (2): with the gate open the same cap IS in force", async () => {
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
  test("CLAUDISH_CONCURRENCY_HOLD=0 gives the slot back at the headers", async () => {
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
