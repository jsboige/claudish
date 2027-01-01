/**
 * #2170 — a REAL `Bun.serve` listener with a short idle budget, for the tests
 * that need Bun's own timer (`fork/server/idle-timeout.test.ts`).
 *
 * WHY A CHILD PROCESS, AND NOT `Bun.serve` IN THE TEST FILE
 * ---------------------------------------------------------
 * #604: once a `node:http` server has lived in the `bun test` process, every
 * `Bun.serve` created afterwards is unreachable — and the full suite shares
 * one process across files. A stubbed fetch is the usual answer, but a stub
 * cannot show a timer the RUNTIME keeps. So the listener lives in its own
 * process, started by the test, and the test talks to it with a raw socket.
 *
 * THE FOUR SHAPES, AND WHY THEY ARE NOT THE SAME
 * ----------------------------------------------
 * Measured 01/01/2027 on bun 1.4.5 (the fleet image) and 1.3.13, budget 10 s,
 * WITHOUT the lift — the same result on both, within 80 ms:
 *
 *   - `buffered` — the handler waits, then returns a complete answer:
 *     DELIVERED. On a complete request, the timer does not bite while the
 *     handler's promise is pending; an incomplete request is cut whatever
 *     the handler does (shape `body`).
 *   - `stream` — the handler returns at once a stream that sends a chunk, then
 *     stays silent: CUT at 12.0 s, the second chunk never arrives. This is
 *     the defect #2170 is about, and the shape a reasoning model that thinks
 *     for minutes produces.
 *   - `latefirst` — the handler returns at once a stream whose FIRST byte
 *     comes after 15 s: CUT at 12.0 s. The issue's own bench measures this
 *     shape ("no byte before the end", closed at 11.6 s on 1.4.5 — #2170's
 *     body).
 *   - `body` — the handler waits for the request body, which the client sends
 *     late: CUT at 12.0 s. The receive side, cut before the answer exists.
 *     This line is the same WITH the lift, on purpose: the lift starts only
 *     once the handler has returned a stream, so an upload stays bounded by
 *     the budget and a drain can count on `pendingRequests` reaching zero.
 *
 * The listener serves them ALL, through the production wrapper
 * `serveWithIdleLift` — the same call the proxy's `fetch(req, srv)` makes —
 * with the budget the test chose instead of the 255 s one. So the first three
 * shapes are answered past the budget, and the last is still cut at it.
 *
 *   bun run idle-timeout-listener.ts <budgetSeconds> <answerDelayMs> <shape>
 *   shape: buffered | stream | latefirst | body
 *
 * Prints `READY <port>` on stdout once it listens. It exits when its parent
 * goes away (the stdin pipe closes), so a test that dies leaves no listener.
 */
import { serveWithIdleLift } from "../fork/server/idle-timeout.js";

const budgetS = Number(process.argv[2]);
const answerDelayMs = Number(process.argv[3]);
const shape = process.argv[4] ?? "buffered";
// Below about 5 s even an active stream is cut (#2170's own first bench, in
// its body: a 4 s timer tick): the measurement would be noise.
if (!(budgetS >= 5) || !Number.isFinite(answerDelayMs) || answerDelayMs < 0) {
  console.error(
    "usage: bun run idle-timeout-listener.ts <budgetSeconds (5 or more)> <answerDelayMs> <buffered|stream|latefirst|body>"
  );
  process.exit(2);
}
if (!["buffered", "stream", "latefirst", "body"].includes(shape)) {
  console.error(`unknown shape: ${shape}`);
  process.exit(2);
}

const server = Bun.serve({
  fetch(req, srv) {
    return serveWithIdleLift(req, srv, budgetS, async () => {
      if (shape === "buffered") {
        await Bun.sleep(answerDelayMs);
        return new Response(JSON.stringify({ type: "message", ok: true }), {
          headers: { "content-type": "application/json" },
        });
      }
      if (shape === "body") {
        // The answer cannot be produced before the request body is in. The
        // handler is still working here, so no budget has been lifted: a body
        // that completes inside the budget is answered, one that does not is
        // closed by the server.
        const body = await req.text();
        await Bun.sleep(answerDelayMs);
        return new Response(JSON.stringify({ type: "message", ok: true, body }), {
          headers: { "content-type": "application/json" },
        });
      }
      if (shape === "latefirst") {
        // The handler returns at once; the stream's first byte comes after
        // the delay. Nothing is on the wire until then: the shape the runtime
        // cuts without the lift.
        const encoder = new TextEncoder();
        const body = new ReadableStream<Uint8Array>({
          async start(controller) {
            await Bun.sleep(answerDelayMs);
            controller.enqueue(encoder.encode("data: late\n\n"));
            controller.close();
          },
        });
        return new Response(body, { headers: { "content-type": "text/event-stream" } });
      }
      const encoder = new TextEncoder();
      const body = new ReadableStream<Uint8Array>({
        async start(controller) {
          controller.enqueue(encoder.encode("data: one\n\n"));
          await Bun.sleep(answerDelayMs);
          controller.enqueue(encoder.encode("data: two\n\n"));
          controller.close();
        },
      });
      return new Response(body, { headers: { "content-type": "text/event-stream" } });
    });
  },
  idleTimeout: budgetS,
  hostname: "127.0.0.1",
  port: 0,
});

console.log(`READY ${server.port}`);

process.stdin.resume();
process.stdin.on("end", () => process.exit(0));
process.stdin.on("error", () => process.exit(0));
