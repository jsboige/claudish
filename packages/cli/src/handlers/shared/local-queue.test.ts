/**
 * #1567 — a local generation is NOT over at its headers.
 *
 * `LocalModelQueue` bounds concurrent generations to local models (GPU memory).
 * Before the fix, `executeRequest` resolved the caller's `Response` and freed
 * `activeRequests` in a `finally` that ran as soon as the upstream HEADERS
 * arrived — so with `CLAUDISH_LOCAL_MAX_PARALLEL=1` a second request was
 * dispatched while the first was still decoding tokens. The slot bounded
 * time-to-headers, not generation: the exact headers-vs-body class #1487
 * already closed for the other limiters.
 *
 * Each test below fails on the pre-fix source:
 *  - "holds the slot while the body is still open" — the pin (B dispatched early)
 *  - "holds the slot through an OOM retry body"      — same, via the retry path
 *  - "releases the slot when there is no body"        — the error path must not LEAK
 *  - "releases the slot when the caller cancels"      — a walked-away client frees it
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { LocalModelQueue } from "./local-queue.js";

const enc = new TextEncoder();

/**
 * A Response whose body stays OPEN until the test drives it — the shape of a
 * local generation that has sent its headers and is still producing tokens.
 */
function openBody(): {
  response: Response;
  push: (s: string) => void;
  end: () => void;
} {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c;
    },
  });
  return {
    response: new Response(stream, { status: 200 }),
    push: (s) => controller.enqueue(enc.encode(s)),
    end: () => controller.close(),
  };
}

/** Read a response body to its end, so the slot-holding wrapper releases. */
async function drain(response: Response): Promise<void> {
  const reader = response.body!.getReader();
  for (;;) {
    const { done } = await reader.read();
    if (done) return;
  }
}

/** Long enough to clear the queue's 100 ms inter-dispatch delay. */
const SETTLE_MS = 150;

describe("LocalModelQueue — the slot bounds the BODY, not the headers (#1567)", () => {
  const originalMax = process.env.CLAUDISH_LOCAL_MAX_PARALLEL;

  beforeEach(() => {
    process.env.CLAUDISH_LOCAL_MAX_PARALLEL = "1";
    LocalModelQueue.resetInstanceForTests();
  });

  afterEach(() => {
    LocalModelQueue.resetInstanceForTests();
    // Empty string is falsy, so the queue falls back to its default of 1 —
    // same effect as unsetting, without the `delete` biome forbids.
    process.env.CLAUDISH_LOCAL_MAX_PARALLEL = originalMax ?? "";
  });

  test("holds the slot while the response body is still open", async () => {
    const q = LocalModelQueue.getInstance();
    const a = openBody();

    const aResponse = await q.enqueue(async () => a.response, "test-a", 1);
    expect(aResponse.status).toBe(200);
    // A's headers are in, its body is still generating: the slot is held.
    expect(q.getStats().activeRequests).toBe(1);

    let bCalled = false;
    const bPromise = q.enqueue(async () => {
      bCalled = true;
      return new Response("b");
    }, "test-b");

    await Bun.sleep(SETTLE_MS);
    // THE pin: pre-fix, A's slot was freed at its headers and B ran here.
    expect(bCalled).toBe(false);
    expect(q.getStats().activeRequests).toBe(1);

    a.push("tok");
    a.end();
    await drain(aResponse);

    const b = await bPromise;
    expect(bCalled).toBe(true);
    await drain(b);
  });

  test("holds the slot through an OOM retry body", async () => {
    const q = LocalModelQueue.getInstance();
    const retry = openBody();
    let calls = 0;

    const responsePromise = q.enqueue(
      async () => {
        calls++;
        if (calls === 1) return new Response("CUDA out of memory", { status: 500 });
        return retry.response;
      },
      "test-oom",
      1
    );

    // Resolves once the retry's headers are in (the queue waits 2 s between tries).
    const response = await responsePromise;
    expect(calls).toBe(2);
    expect(response.status).toBe(200);
    expect(q.getStats().totalOOMErrors).toBe(1);

    let bCalled = false;
    const bPromise = q.enqueue(async () => {
      bCalled = true;
      return new Response("b");
    }, "test-b");

    await Bun.sleep(SETTLE_MS);
    // Pre-fix, the retry's slot was freed at its headers too.
    expect(bCalled).toBe(false);

    retry.push("tok");
    retry.end();
    await drain(response);

    await bPromise;
    expect(bCalled).toBe(true);
  });

  test("releases the slot when there is no body to wait for", async () => {
    const q = LocalModelQueue.getInstance();

    const failed = q.enqueue(
      async () => {
        throw new Error("connection refused");
      },
      "test-err",
      1
    );

    await expect(failed).rejects.toThrow("connection refused");
    // No body was ever handed out — the slot must be free, not leaked.
    expect(q.getStats().activeRequests).toBe(0);
    expect(q.getStats().totalErrors).toBe(1);

    let bCalled = false;
    const b = await q.enqueue(async () => {
      bCalled = true;
      return new Response("b");
    }, "test-b");
    expect(bCalled).toBe(true);
    await drain(b);
    expect(q.getStats().activeRequests).toBe(0);
  });

  test("releases the slot when the caller cancels the body", async () => {
    const q = LocalModelQueue.getInstance();
    const a = openBody();

    const aResponse = await q.enqueue(async () => a.response, "test-a", 1);

    let bCalled = false;
    const bPromise = q.enqueue(async () => {
      bCalled = true;
      return new Response("b");
    }, "test-b");

    await Bun.sleep(SETTLE_MS);
    expect(bCalled).toBe(false);

    // The client walked away mid-generation: the slot is released by the
    // wrapper's cancel path, and the next request moves.
    await aResponse.body!.cancel();

    const b = await bPromise;
    expect(bCalled).toBe(true);
    await drain(b);
    expect(q.getStats().activeRequests).toBe(0);
  });
});
