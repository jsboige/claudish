/**
 * #1268 — the counter on the wire, not just in memory.
 *
 * The in-memory tests in `stream-registry.test.ts` drive the app through
 * `app.request()`, which hands the response to the test itself. A real client
 * that walks away before the handler returns its SSE response is the one shape
 * no in-memory test can produce: the adapter stops reading the body, and unless
 * someone cancels it, `activeStreams` — and the upstream stream — stay held
 * forever. On the po-2028 sidecar that shape accumulated 28+ phantom streams
 * for at most 2 live sockets.
 *
 * So these tests use a real `@hono/node-server` on an ephemeral port and a raw
 * `node:net` client that destroys its socket — the harness shape of
 * `proxy-server-client-gone.test.ts`. The reader is a lazy hand-rolled stream,
 * never `Bun.serve` (#593).
 *
 * The node server is started through `serveKeepingRealm`, NOT `serve` directly:
 * `serve()` swaps `globalThis.Response`/`Request` for its own classes, and on
 * this stack that makes every `Bun.serve` suite running LATER in the same bun
 * process unreachable ("Welcome to Bun! …"). Measured on `hermetic · macOS 3/3`
 * on 2026-11-30 — it took the #416 relay pin down with it, three files later.
 */

import { describe, expect, test } from "bun:test";
import net from "node:net";
import { Hono } from "hono";
import { serveKeepingRealm } from "../../test-support/node-server-realm.js";
import { createStreamTracker } from "./stream-registry";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Does THIS runtime deliver "the client left" into `c.req.raw.signal`?
 *
 * The whole file rests on it: `settleIfClientGone` cancels the upstream only
 * when that signal has already aborted, and the signal is read BEFORE the chain
 * because `@hono/node-server` builds it lazily. A runtime that never aborts it
 * makes the counter legitimately stay at 1 — the shape CI showed on
 * `hermetic · macOS 3/3` (2026-11-30, bun 1.4.0): `pendingRequests` returned to
 * 0 — the handler ran, the middleware's `finally` ran — while `activeStreams`
 * stayed at 1, i.e. the departure was never seen.
 *
 * So the four cases below are gated on a live measurement instead of on a
 * platform name: the probe reproduces the shape (handler pending, socket
 * destroyed, signal read first) and the failure is reported with its own
 * numbers. Skip is not a green: the in-memory cancellation stays pinned by
 * `stream-registry.test.ts` on every platform.
 */
async function departureReachesTheSignal(): Promise<{ delivered: boolean; detail: string }> {
  const app = new Hono();
  // A holder, not a `let`: TypeScript narrows an assigned-in-a-callback `let`
  // to `null` at the read site and the `.aborted` access stops compiling.
  const seen: { signal: AbortSignal | null } = { signal: null };
  app.get("/probe", async (c) => {
    seen.signal = c.req.raw.signal; // first, as production does
    await sleep(200); // still pending when the client leaves
    return new Response("data: probe\n\n", { headers: { "Content-Type": "text/event-stream" } });
  });
  const server = serveKeepingRealm({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" });
  try {
    await sleep(150);
    const port = (server.address() as { port: number }).port;
    const sock = net.connect(port, "127.0.0.1");
    await new Promise<void>((resolve, reject) => {
      sock.once("connect", () => resolve());
      sock.once("error", reject);
    });
    sock.on("error", () => {});
    sock.write("GET /probe HTTP/1.1\r\nHost: x\r\nConnection: keep-alive\r\n\r\n");
    await sleep(60);
    sock.destroy();
    for (let waited = 0; waited < 600; waited += 50) {
      if (seen.signal?.aborted) return { delivered: true, detail: "signal aborted after 60 ms" };
      await sleep(50);
    }
    return {
      delivered: false,
      detail:
        "the socket was destroyed while the handler was pending and the signal never aborted (600 ms observed)",
    };
  } finally {
    server.close();
  }
}

const departure = await departureReachesTheSignal();

/**
 * A stream that emits one chunk, then never resolves another `pull` — the
 * upstream that never ends. `onCancel` counts the one gesture that lets it go.
 */
function eternalAfterFirst(onCancel: () => void): ReadableStream<Uint8Array> {
  let i = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (i > 0) return new Promise<void>(() => {});
      controller.enqueue(new TextEncoder().encode("data: hello\n\n"));
      i++;
      return Promise.resolve();
    },
    cancel() {
      onCancel();
    },
  });
}

function harness() {
  const tracker = createStreamTracker();
  const upstream = { cancelled: 0 };
  const app = new Hono();
  app.use("*", tracker.middleware);
  app.get("/slow-sse", async () => {
    await sleep(150); // the client leaves while the handler is still pending
    return new Response(
      eternalAfterFirst(() => upstream.cancelled++),
      {
        headers: { "Content-Type": "text/event-stream" },
      }
    );
  });
  return { tracker, app, upstream };
}

/** GET then destroy, the exact production gesture (an Esc, a timeout). */
async function clientThatLeaves(port: number, afterMs: number): Promise<void> {
  const sock = net.connect(port, "127.0.0.1");
  await new Promise<void>((resolve, reject) => {
    sock.once("connect", () => resolve());
    sock.once("error", reject);
  });
  sock.write("GET /slow-sse HTTP/1.1\r\nHost: x\r\nConnection: keep-alive\r\n\r\n");
  await sleep(afterMs);
  sock.destroy();
}

// The suite name stays on ONE line on purpose: a name long enough to wrap moves
// the callback to its own line, the formatter then re-indents the whole body,
// and a main-owned file gets a whole-file diff at the next sync.
const SUITE = `#1268 — a client gone before the SSE response exists${
  departure.delivered ? "" : ` [runtime: ${departure.detail}]`
}`;

describe.skipIf(!departure.delivered)(SUITE, () => {
  test("the count returns to zero when the client destroys the socket mid-wait", async () => {
    const { tracker, app, upstream } = harness();
    const server = serveKeepingRealm({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" });
    await sleep(200);
    const port = (server.address() as { port: number }).port;

    await clientThatLeaves(port, 60);
    await sleep(300); // handler still pending: the wrap has not even run yet
    await sleep(500); // response now exists, its reader never read nor cancelled

    expect(tracker.getPendingRequests()).toBe(0);
    expect(tracker.getActiveStreams()).toBe(0);
    // ...and the upstream is let go, not left attached to a reader nobody pulls.
    expect(upstream.cancelled).toBe(1);
    server.close();
  });

  test("half-close (end) leaks the same way and is released too", async () => {
    const { tracker, app, upstream } = harness();
    const server = serveKeepingRealm({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" });
    await sleep(200);
    const port = (server.address() as { port: number }).port;

    const sock = net.connect(port, "127.0.0.1");
    await new Promise<void>((resolve, reject) => {
      sock.once("connect", () => resolve());
      sock.once("error", reject);
    });
    sock.write("GET /slow-sse HTTP/1.1\r\nHost: x\r\nConnection: keep-alive\r\n\r\n");
    await sleep(60);
    sock.end();
    await sleep(800);

    expect(tracker.getActiveStreams()).toBe(0);
    expect(upstream.cancelled).toBe(1);
    server.close();
  });

  test("a client leaving AFTER the response exists is released by the adapter itself", async () => {
    // The fix deliberately covers only the client gone before the response:
    // once the adapter is reading the body — here it waits on a late first
    // chunk — the adapter cancels it on its own. Pinned so that claim stays true.
    const tracker = createStreamTracker();
    const upstream = { cancelled: 0 };
    const app = new Hono();
    app.use("*", tracker.middleware);
    app.get("/late-first", () => {
      let i = 0;
      return new Response(
        new ReadableStream<Uint8Array>({
          async pull(controller) {
            if (i === 0) await sleep(600);
            if (i > 0) return new Promise<void>(() => {});
            controller.enqueue(new TextEncoder().encode("data: late\n\n"));
            i++;
          },
          cancel() {
            upstream.cancelled++;
          },
        }),
        { headers: { "Content-Type": "text/event-stream" } }
      );
    });
    const server = serveKeepingRealm({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" });
    await sleep(200);
    const port = (server.address() as { port: number }).port;

    const sock = net.connect(port, "127.0.0.1");
    await new Promise<void>((resolve, reject) => {
      sock.once("connect", () => resolve());
      sock.once("error", reject);
    });
    sock.on("error", () => {});
    sock.write("GET /late-first HTTP/1.1\r\nHost: x\r\nConnection: keep-alive\r\n\r\n");
    await sleep(200); // response returned at once; first chunk not yet produced
    sock.destroy();
    await sleep(1200);

    expect(tracker.getActiveStreams()).toBe(0);
    expect(upstream.cancelled).toBe(1);
    server.close();
  });

  test("a live stream is untouched: the count still rises and falls by itself", async () => {
    const { tracker, app } = harness();
    const server = serveKeepingRealm({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" });
    await sleep(200);
    const port = (server.address() as { port: number }).port;

    // A well-behaved client reads what it asked for, then goes away.
    const sock = net.connect(port, "127.0.0.1");
    await new Promise<void>((resolve, reject) => {
      sock.once("connect", () => resolve());
      sock.once("error", reject);
    });
    sock.write("GET /slow-sse HTTP/1.1\r\nHost: x\r\nConnection: keep-alive\r\n\r\n");
    const got: Buffer[] = [];
    sock.on("data", (d) => got.push(Buffer.from(d)));
    await sleep(700); // wait past the handler delay: first chunk received
    await sleep(300);
    expect(Buffer.concat(got).toString()).toContain("data: hello");
    expect(tracker.getActiveStreams()).toBe(1); // stream open and held
    sock.destroy(); // the client leaves after the first chunk
    await sleep(300);
    expect(tracker.getActiveStreams()).toBe(0);
    server.close();
  });
});
