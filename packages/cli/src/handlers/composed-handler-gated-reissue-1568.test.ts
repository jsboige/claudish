/**
 * #1568 — a mid-turn RE-ISSUE takes the provider's concurrency slot.
 *
 * `ComposedHandler` acquires the provider's gate through
 * `provider.enqueueRequest(doFetch, …)` for the first attempt. The retry
 * paths (patient overload backoff, in-stream rate-limit temporizing, policy
 * refusal, post-death recovery) deliberately avoid `enqueueRequest` — its 429
 * ladder would compound with the handler's own patience into an unbounded
 * wait — and called the bare fetch closure instead, which took NO slot. After
 * #1487 made a slot live until the end of the body, a capped endpoint could
 * therefore carry more than its cap in concurrent generations through the
 * retry paths.
 *
 * These pins drive the two retry loops that matter most through a fake
 * transport whose gate is a strict cap-1 lease with the REAL
 * `holdSlotForResponseBody` on it, so the assertions are about the lease
 * itself, not about a call count:
 *
 *  - `acquires` counts admissions: the first attempt plus the retry is 2.
 *    Pre-fix it stayed at 1 — the retry went around the gate.
 *  - `blocked` turns true when an admission is attempted while a lease is
 *    still held: the cap was exceeded. It also guards the lease hand-over —
 *    a replaced body must have given its slot back before the retry asks for
 *    one. Measured on this class (2026-12-08): the abandoned bodies DO give it
 *    back on their own — `peekStreamStart` cancels its sniffed branch, which
 *    releases the hold, and every clone-read path (`clone().text()`) drains
 *    the source to its end. So the retry needs no explicit release call; the
 *    assertion pins the invariant, not a line of code.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Context } from "hono";
import type { ProviderTransport } from "../providers/transport/types.js";
import { ComposedHandler, setPatientBackoffTimingsForTests } from "./composed-handler.js";
import { holdSlotForResponseBody } from "./shared/concurrency-limiter.js";
import { setPolicyRetryBackoffForTests } from "./shared/stream-parsers/policy-refusal.js";

const realFetch = globalThis.fetch;

let capDir: string;
let prevCapture: string | undefined;

beforeEach(() => {
  capDir = join(tmpdir(), `claudish-1568-capture-${process.pid}-${Date.now()}`);
  prevCapture = process.env.CLAUDISH_CAPTURE_DIR;
  mkdirSync(capDir, { recursive: true });
  process.env.CLAUDISH_CAPTURE_DIR = capDir;
  setPatientBackoffTimingsForTests({ maxRetries: 1, baseDelayMs: 1 });
});

afterEach(() => {
  setPatientBackoffTimingsForTests(null);
  if (prevCapture === undefined) Reflect.deleteProperty(process.env, "CLAUDISH_CAPTURE_DIR");
  else process.env.CLAUDISH_CAPTURE_DIR = prevCapture;
  try {
    rmSync(capDir, { recursive: true, force: true });
  } catch {}
  globalThis.fetch = realFetch;
});

/** A cap-1 lease with the production body hold: exactly the transports' gate. */
class FakeGate {
  active = 0;
  peak = 0;
  acquires = 0;
  /** True when an admission was attempted while a lease was still held. */
  blocked = false;
  private waiters: Array<() => void> = [];

  async run(fn: () => Promise<Response>): Promise<Response> {
    this.acquires++;
    if (this.active >= 1) {
      // The real limiter would queue here; a test must not hang on the bug
      // it is looking for, so the fact is recorded and the lease is forced.
      this.blocked = true;
      await new Promise<void>((resolve) => this.waiters.push(resolve));
    }
    this.active++;
    this.peak = Math.max(this.peak, this.active);
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      this.active--;
      this.waiters.shift()?.();
    };
    let response: Response;
    try {
      response = await fn();
    } catch (err) {
      release();
      throw err;
    }
    return holdSlotForResponseBody(response, release, "fake-gate");
  }
}

function makeTransport(gate: FakeGate | null, streamFormat = "openai-sse"): ProviderTransport {
  const t: Record<string, unknown> = {
    name: "test-provider",
    displayName: "Test Provider",
    streamFormat,
    getEndpoint: () => "http://upstream.test/v1/chat/completions",
    getHeaders: async () => ({}),
    overrideStreamFormat: () => streamFormat,
  };
  if (gate) {
    t.enqueueRequest = (fn: () => Promise<Response>) => gate.run(fn);
    t.gateRequest = (fn: () => Promise<Response>) => gate.run(fn);
  }
  return t as unknown as ProviderTransport;
}

const PAYLOAD = {
  model: "test-model",
  max_tokens: 16,
  stream: true,
  messages: [{ role: "user", content: "hi" }],
};

function makeContext(): Context {
  return {
    req: { header: () => ({}) },
    header: () => {},
    json: (body: unknown, statusOrInit?: number | ResponseInit) =>
      new Response(JSON.stringify(body), {
        ...(typeof statusOrInit === "object" ? statusOrInit : {}),
        status: typeof statusOrInit === "number" ? statusOrInit : 200,
      }),
    body: (stream: ReadableStream, init?: ResponseInit) => new Response(stream, init),
  } as unknown as Context;
}

const SSE_HEAD = `data: ${JSON.stringify({
  id: "x",
  object: "chat.completion.chunk",
  created: 1,
  model: "test-model",
  choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }],
})}\n\n`;

const SSE_TEXT = `data: ${JSON.stringify({
  id: "x",
  object: "chat.completion.chunk",
  created: 1,
  model: "test-model",
  choices: [{ index: 0, delta: { content: "pong" }, finish_reason: null }],
})}\n\n`;

const SSE_STOP = `data: ${JSON.stringify({
  id: "x",
  object: "chat.completion.chunk",
  created: 1,
  model: "test-model",
  choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
})}\n\ndata: [DONE]\n\n`;

function healthySse(): Response {
  return new Response(SSE_HEAD + SSE_TEXT + SSE_STOP, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

/** Healthy anthropic-sse turn — the wire the in-stream temporize loop runs on. */
function healthyAnthropicSse(): Response {
  const ev = (event: string, data: unknown) =>
    `event: ${event}
data: ${JSON.stringify(data)}

`;
  const body =
    ev("message_start", {
      type: "message_start",
      message: {
        id: "m",
        type: "message",
        role: "assistant",
        model: "test-model",
        content: [],
        stop_reason: null,
        usage: { input_tokens: 5, output_tokens: 1 },
      },
    }) +
    ev("content_block_start", {
      type: "content_block_start",
      index: 0,
      content_block: { type: "text", text: "" },
    }) +
    ev("content_block_delta", {
      type: "content_block_delta",
      index: 0,
      delta: { type: "text_delta", text: "pong" },
    }) +
    ev("content_block_stop", { type: "content_block_stop", index: 0 }) +
    ev("message_delta", {
      type: "message_delta",
      delta: { stop_reason: "end_turn" },
      usage: { input_tokens: 5, output_tokens: 3 },
    }) +
    ev("message_stop", { type: "message_stop" });
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

/** Headers arrive, then the socket dies having delivered nothing (#170). */
function dyingSse(): Response {
  return new Response(
    new ReadableStream({
      start(controller) {
        controller.error(new Error("ECONNRESET (simulated upstream death)"));
      },
    }),
    { status: 200, headers: { "content-type": "text/event-stream" } }
  );
}

/** HTTP 400 naming the usage-policy class — the pre-stream refusal (#155). */
function policyRefusal(): Response {
  return new Response(
    JSON.stringify({
      error: { code: "invalid_prompt", message: "prompt flagged as violating usage policy" },
    }),
    { status: 400, headers: { "content-type": "application/json" } }
  );
}

/** HTTP 200 whose first bytes are a burst-limit error — the peek's rate-limit class. */
function rateLimitedSse(): Response {
  const err = `event: error\ndata: ${JSON.stringify({
    type: "error",
    error: { type: "rate_limit_error", message: "rate limit reached for requests" },
  })}\n\n`;
  return new Response(err, { status: 200, headers: { "content-type": "text/event-stream" } });
}

describe("a mid-turn re-issue takes the concurrency slot (#1568)", () => {
  test("the patient overload retry is admitted through the gate", async () => {
    const gate = new FakeGate();
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      // The transient-overload class (#1111): a 429 naming the overload.
      if (calls === 1) return new Response("overloaded", { status: 429 });
      return healthySse();
    }) as unknown as typeof fetch;

    const res = (await new ComposedHandler(
      makeTransport(gate),
      "test-model",
      "test-model",
      8464,
      {}
    ).handle(makeContext(), PAYLOAD)) as Response;
    const text = await res.text();

    expect(calls).toBe(2);
    // Pre-fix this was 1: the retry went around the gate through doFetch.
    expect(gate.acquires).toBe(2);
    // The abandoned 429 body is freed before the retry takes a lease.
    expect(gate.blocked).toBe(false);
    expect(gate.peak).toBe(1);
    expect(text).toContain("pong");
  });

  test("the in-stream rate-limit retry is admitted, and the replaced body's slot is freed", async () => {
    const gate = new FakeGate();
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      return calls === 1 ? rateLimitedSse() : healthyAnthropicSse();
    }) as unknown as typeof fetch;

    const res = (await new ComposedHandler(
      makeTransport(gate, "anthropic-sse"),
      "test-model",
      "test-model",
      8464,
      {}
    ).handle(makeContext(), PAYLOAD)) as Response;
    const text = await res.text();

    expect(calls).toBe(2);
    // Pre-fix this was 1: the retry went around the gate through doFetch.
    expect(gate.acquires).toBe(2);
    // The abandoned peeked body released its lease before the retry asked for
    // one (measured: the peek cancels its sniffed branch, which frees the hold).
    expect(gate.blocked).toBe(false);
    expect(gate.peak).toBe(1);
    expect(text).toContain("pong");
  });

  test("a transport with no gate keeps the bare re-issue (the fallback is inert)", async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      if (calls === 1) return new Response("overloaded", { status: 429 });
      return healthySse();
    }) as unknown as typeof fetch;

    const res = (await new ComposedHandler(
      makeTransport(null),
      "test-model",
      "test-model",
      8464,
      {}
    ).handle(makeContext(), PAYLOAD)) as Response;

    expect(calls).toBe(2);
    expect(await res.text()).toContain("pong");
  });
});

/**
 * The two sites the merged PR left unpinned (#1576). Same shape, same
 * assertions: a guard that survives its own removal is a guard nobody is
 * watching, and a later refactor could put either site back on the slot-less
 * closure without a single test turning red.
 */
describe("the two unpinned re-issue sites (#1576)", () => {
  afterEach(() => setPolicyRetryBackoffForTests(null));

  test("the policy-refusal retry is admitted through the gate", async () => {
    const gate = new FakeGate();
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      return calls === 1 ? policyRefusal() : healthySse();
    }) as unknown as typeof fetch;
    // The production spread is 1 s + 3 s; this pin is about the lease.
    setPolicyRetryBackoffForTests([1]);

    const res = (await new ComposedHandler(
      makeTransport(gate),
      "test-model",
      "test-model",
      8464,
      {}
    ).handle(makeContext(), PAYLOAD)) as Response;
    const text = await res.text();

    expect(calls).toBe(2);
    // Pre-#1575 this was 1: the retry went around the gate through doFetch.
    expect(gate.acquires).toBe(2);
    expect(gate.blocked).toBe(false);
    expect(gate.peak).toBe(1);
    expect(text).toContain("pong");
  });

  test("the post-death recovery is admitted through the gate, the dead slot already freed", async () => {
    const gate = new FakeGate();
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      return calls === 1 ? dyingSse() : healthyAnthropicSse();
    }) as unknown as typeof fetch;

    const res = (await new ComposedHandler(
      makeTransport(gate, "anthropic-sse"),
      "test-model",
      "test-model",
      8464,
      {}
    ).handle(makeContext(), PAYLOAD)) as Response;
    const text = await res.text();

    expect(calls).toBe(2);
    // Pre-#1575 this was 1: the replacement ran outside the gate.
    expect(gate.acquires).toBe(2);
    // The dead upstream's read error releases its lease; if it did not, the
    // replacement would block on the cap-1 gate and this would be true.
    expect(gate.blocked).toBe(false);
    expect(gate.peak).toBe(1);
    expect(text).toContain("pong");
  });
});
