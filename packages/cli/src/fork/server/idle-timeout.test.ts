/**
 * #641 (v15 port) — the idle-timeout budget and its use. #2170 — the lift.
 *
 * Three layers of pins, because the subject is a timer the RUNTIME keeps:
 *
 *   1. THE VALUE (#641) — the budget stays above the front's own idle window
 *      (ARR over WinHTTP keeps an idle connection up to 110 s, PR #2166's
 *      body), and the server actually reads the constant: a constant nobody
 *      passes is not a budget.
 *   2. THE LIFT, ON A FAKE SERVER (#2170) — the budget is taken off a request
 *      on an inference route once its handler has ANSWERED with a body, never
 *      before, and put back exactly once that answer is over, on every way an
 *      answer can end. Every other route gets the promise it always got.
 *   3. THE LIFT, ON THE REAL RUNTIME — `Bun.serve` in a child process
 *      (`test-support/idle-timeout-listener.ts`), a raw socket as the client.
 *
 * WHAT THE RUNTIME DOES, MEASURED 01/01/2027 (bun 1.4.5, the fleet image, and
 * 1.3.13; budget 10 s — the same result on both, within 80 ms). WITHOUT the
 * lift:
 *
 *   request             answer                          what happens
 *   ------------------  ------------------------------  --------------------------
 *   complete            the handler returns a stream     CUT at 12.0 s — its first
 *                       whose first byte is late          byte never arrives
 *   complete            a chunk, then 15 s of silence   CUT at 12.0 s — the second
 *                                                         chunk never arrives
 *   complete            a complete answer produced      DELIVERED — while the
 *                       after 15 s                       handler's promise is
 *                                                         pending, the timer does
 *                                                         not bite
 *   the body of the     anything                        CUT at 12.0 s — the receive
 *   request never arrives                               side, before any answer
 *
 * With the lift, the first three lines are delivered. The last one STAYS a
 * cut, on purpose: the lift starts only once the handler has returned its
 * answer, so the budget still bounds an upload. Bun calls `fetch` as soon as
 * the headers are in; lifted there, the budget would be off while the body
 * travels too, and a body that never completed would never be closed — the
 * review of PR #2177 measured one still open at 45 s with this budget. Its
 * request then stays in `pendingRequests`, and a drain waits for a true zero.
 * `main` bounds the same upload at 300 s (a `408`); this branch at the budget.
 *
 *   lift without the restore, then idle                 NEVER closed by the server
 *   lift and restore, then idle                         closed 9.4 s to 12 s after
 *                                                       the answer: the budget back.
 *                                                       At the production budget:
 *                                                       255.8 s (bun 1.4.5) and
 *                                                       256.2 s (1.3.13), against
 *                                                       the front's 110 s
 *
 * The first two cuts are the defect, and each has a pin below that is RED
 * without the lift. The third is the bound a drain counts on, and its pin is
 * RED with a lift that starts before the handler runs (the first head of PR
 * #2177). The delivered line is issue #2170's own acceptance shape — the
 * path a `stream:false` answer takes — and it is kept as a CHARACTERISATION:
 * green with and without the lift, because the runtime does not cut a
 * response that has not started.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { createConnection } from "node:net";
import { join } from "node:path";
import {
  IDLE_TIMEOUT_FLOOR_S,
  type IdleTimeoutServer,
  SERVER_IDLE_TIMEOUT_S,
  isIdleLiftedRequest,
  serveWithIdleLift,
} from "./idle-timeout.js";

const PROXY_SERVER = join(import.meta.dir, "..", "..", "proxy-server.ts");
const LISTENER = join(import.meta.dir, "..", "..", "test-support", "idle-timeout-listener.ts");

describe("fork/server idle timeout (#641)", () => {
  test("the budget outlives the front's idle window", () => {
    expect(SERVER_IDLE_TIMEOUT_S).toBeGreaterThan(IDLE_TIMEOUT_FLOOR_S);
    // The front's window, spelled out: 110 s (PR #2166). The floor is the
    // window plus a margin — a budget at the floor itself would race it.
    expect(IDLE_TIMEOUT_FLOOR_S).toBeGreaterThan(110);
    expect(SERVER_IDLE_TIMEOUT_S).toBeGreaterThan(110);
  });

  test("the server passes the budget to its listener", () => {
    const source = readFileSync(PROXY_SERVER, "utf8");
    expect(source).toContain("idleTimeout: SERVER_IDLE_TIMEOUT_S");
    expect(source).toMatch(
      /import \{[^}]*SERVER_IDLE_TIMEOUT_S[^}]*\} from "\.\/fork\/server\/idle-timeout\.js"/
    );
  });
});

/** A server that records every budget it is told, in order. */
function recordingServer(options: { throws?: boolean } = {}) {
  const budgets: number[] = [];
  const marks: string[] = [];
  const server: IdleTimeoutServer = {
    timeout(_req, seconds) {
      if (options.throws) throw new Error("timeout() is not supported on this server");
      budgets.push(seconds);
      marks.push(`timeout(${seconds})`);
    },
  };
  return { server, budgets, marks, mark: (what: string) => marks.push(what) };
}

const encode = (text: string) => new TextEncoder().encode(text);
const post = (path: string) => new Request(`http://proxy.test${path}`, { method: "POST" });

describe("#2170 which requests get the lift", () => {
  test("the two inference routes, POSTed", () => {
    expect(isIdleLiftedRequest(post("/v1/messages"))).toBe(true);
    expect(isIdleLiftedRequest(post("/v1/chat/completions"))).toBe(true);
  });

  test("nothing else: count_tokens is bounded under the budget, /health answers at once", () => {
    expect(isIdleLiftedRequest(post("/v1/messages/count_tokens"))).toBe(false);
    expect(isIdleLiftedRequest(post("/health"))).toBe(false);
    expect(isIdleLiftedRequest(new Request("http://proxy.test/v1/messages"))).toBe(false);
  });

  test("an address that cannot be parsed is the router's business", () => {
    // `/a%` is NOT one: the URL parser keeps it. The branch needs an address
    // the parser really refuses.
    const odd = { method: "POST", url: "http://[::1" } as Request;
    expect(() => new URL(odd.url)).toThrow();
    expect(isIdleLiftedRequest(odd)).toBe(false);
  });

  test("the proxy serves every request through the lift, with the pinned budget", () => {
    const source = readFileSync(PROXY_SERVER, "utf8");
    expect(source).toContain(
      "serveWithIdleLift(req, srv, SERVER_IDLE_TIMEOUT_S, () => app.fetch(req, srv))"
    );
  });
});

describe("#2170 the lift, on a recording server", () => {
  test("the budget is taken off only once the handler has answered with a body, and put back when the answer is over", async () => {
    const { server, marks } = recordingServer();
    const response = await serveWithIdleLift(post("/v1/messages"), server, 255, () => {
      marks.push("served");
      return new Response("done");
    });
    // Nothing before the handler answers: while a request body travels the
    // budget stays on, or an upload that never completes is never closed.
    expect(marks).toEqual(["served", "timeout(0)"]);
    expect(await response.text()).toBe("done");
    expect(marks).toEqual(["served", "timeout(0)", "timeout(255)"]);
  });

  test("while the handler is still working — a request body still uploading — no budget is touched", async () => {
    const { server, budgets, mark } = recordingServer();
    let release: () => void = () => undefined;
    const pending = serveWithIdleLift(post("/v1/messages"), server, 255, () => {
      mark("served");
      return new Promise<Response>((resolve) => {
        release = () => resolve(new Response("done"));
      });
    });
    // Past the microtask that calls the handler; its answer is still awaited.
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
    expect(budgets).toEqual([]);
    release();
    expect(await (await pending).text()).toBe("done");
    expect(budgets).toEqual([0, 255]);
  });

  test("a request that is not lifted gets the very promise it always got, and no budget is touched", async () => {
    const { server, budgets } = recordingServer();
    for (const req of [
      post("/health"),
      post("/v1/messages/count_tokens"),
      new Request("http://proxy.test/v1/messages"),
    ]) {
      const served = Promise.resolve(new Response("ok"));
      expect(serveWithIdleLift(req, server, 255, () => served)).toBe(served);
      expect(await served.then((r) => r.text())).toBe("ok");
    }
    expect(budgets).toEqual([]);
  });

  test("the chunks travel one by one, none duplicated or dropped, and the headers travel as they are", async () => {
    const { server, budgets } = recordingServer();
    const chunks = ["data: a\n\n", "data: b\n\n", "data: c\n\n"];
    let pulled = 0;
    const source = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (pulled < chunks.length) controller.enqueue(encode(chunks[pulled++]));
        else controller.close();
      },
    });
    const response = await serveWithIdleLift(
      post("/v1/messages"),
      server,
      255,
      () =>
        new Response(source, {
          status: 201,
          statusText: "Created",
          headers: { "content-type": "text/event-stream", "x-claudish-served-model": "glm-5.3" },
        })
    );
    // #1128: a rebuilt response carries the served-model header across.
    expect(response.status).toBe(201);
    expect(response.statusText).toBe("Created");
    expect(response.headers.get("content-type")).toBe("text/event-stream");
    expect(response.headers.get("x-claudish-served-model")).toBe("glm-5.3");
    expect(await response.text()).toBe(chunks.join(""));
    expect(budgets).toEqual([0, 255]);
  });

  test("a cancel reaches the original stream — that is how a client leaving stops the upstream", async () => {
    const { server, budgets } = recordingServer();
    let cancelled = 0;
    const source = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encode("data: a\n\n"));
      },
      cancel() {
        cancelled++;
      },
    });
    const response = await serveWithIdleLift(
      post("/v1/messages"),
      server,
      255,
      () => new Response(source)
    );
    const reader = response.body!.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toBe("data: a\n\n");
    await reader.cancel("the client is gone");
    expect(cancelled).toBe(1);
    expect(budgets).toEqual([0, 255]);
  });

  test("the budget is put back ONCE when the client leaves while a chunk is still awaited", async () => {
    const { server, budgets } = recordingServer();
    // A source whose first chunk never comes until it is cancelled: the read
    // under way and the cancel then end together.
    const source = new ReadableStream<Uint8Array>({
      pull() {
        return new Promise<void>(() => undefined);
      },
    });
    const response = await serveWithIdleLift(
      post("/v1/messages"),
      server,
      255,
      () => new Response(source)
    );
    const reader = response.body!.getReader();
    const underWay = reader.read();
    await reader.cancel("the client is gone");
    await underWay;
    expect(budgets).toEqual([0, 255]);
  });

  test("a stream that breaks ENDS the answer — never an errored controller — and puts the budget back exactly once", async () => {
    const { server, budgets } = recordingServer();
    // One chunk delivered, then the source breaks on the next read.
    let pulls = 0;
    const source = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (pulls++ === 0) controller.enqueue(encode("data: a\n\n"));
        else controller.error(new Error("the upstream died"));
      },
    });
    const response = await serveWithIdleLift(
      post("/v1/messages"),
      server,
      255,
      () => new Response(source)
    );
    // What was sent before the break is delivered, then the body ends.
    expect(await response.text()).toBe("data: a\n\n");
    expect(budgets).toEqual([0, 255]);
  });

  test("a handler that throws touches no budget, and its error is not swallowed", async () => {
    const { server, budgets } = recordingServer();
    await expect(
      serveWithIdleLift(post("/v1/messages"), server, 255, () => {
        throw new Error("the handler failed");
      })
    ).rejects.toThrow("the handler failed");
    // Nothing was lifted, so there is nothing to put back — and no `0` left on
    // the connection, which the server would then never close.
    expect(budgets).toEqual([]);
  });

  test("an answer without a body is returned as the same object, and no budget is touched", async () => {
    const { server, budgets } = recordingServer();
    const noBody = new Response(null, { status: 204 });
    expect(await serveWithIdleLift(post("/v1/messages"), server, 255, () => noBody)).toBe(noBody);
    expect(budgets).toEqual([]);
  });

  test("a server whose timeout() throws never turns a served request into an error", async () => {
    const { server } = recordingServer({ throws: true });
    const response = await serveWithIdleLift(
      post("/v1/messages"),
      server,
      255,
      () => new Response("done")
    );
    expect(await response.text()).toBe("done");
  });

  test("no server at all (the signature a caller may not have one): still served", async () => {
    const response = await serveWithIdleLift(
      post("/v1/messages"),
      undefined,
      255,
      () => new Response("done")
    );
    expect(await response.text()).toBe("done");
  });
});

// ---------------------------------------------------------------------------
// The real runtime. With a budget of 10 s the cut lands at 12.0 s (measured;
// #2170's body speaks of a 4 s timer tick), so every answer below is due at
// 15 s — past it, where a lifted request must still be answered. The two
// upload lines are the exception: an upload is bounded by the budget, so one
// is cut at it and the other completes inside it.
// ---------------------------------------------------------------------------

const BUDGET_S = 10;
const PAST_THE_TICK_MS = (BUDGET_S + 5) * 1000;
/** By when the server must have closed an upload that does not complete: twice the budget, 8 s past the measured cut. */
const CUT_BY_MS = BUDGET_S * 2 * 1000;
/** When the body of an upload that never completes is due: long after any cut. */
const BODY_NEVER_MS = BUDGET_S * 4 * 1000;
const BUFFERED_MARKER = '"ok":true';
const STREAM_MARKER = "data: two";
const LATE_FIRST_MARKER = "data: late";
const REQUEST_HEAD =
  "POST /v1/messages HTTP/1.1\r\nHost: 127.0.0.1\r\ncontent-type: application/json\r\ncontent-length: 2\r\n\r\n";
const REQUEST_BODY = "{}";

type Shape = "buffered" | "stream" | "latefirst" | "body";

async function startListener(
  answerDelayMs: number,
  shape: Shape
): Promise<{ port: number; stop: () => void }> {
  // `env` is spelled out, never inherited (scripts/spawn-env.test.ts): a child
  // spawned with no `env` option is handed the ORIGINAL environment, the test
  // preload's deletions undone. The listener needs nothing beyond what this
  // process has.
  const proc = Bun.spawn(["bun", "run", LISTENER, String(BUDGET_S), String(answerDelayMs), shape], {
    env: { ...process.env },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  const stop = () => {
    try {
      proc.stdin?.end();
    } catch {
      // Already closed.
    }
    try {
      proc.kill();
    } catch {
      // Already gone.
    }
  };
  let deadline: ReturnType<typeof setTimeout> | undefined;
  const ready = await new Promise<string>((resolve, reject) => {
    deadline = setTimeout(() => {
      stop();
      reject(new Error("the listener did not print READY within 20 s"));
    }, 20_000);
    (async () => {
      const reader = proc.stdout.getReader();
      const decoder = new TextDecoder();
      let text = "";
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        text += decoder.decode(value);
        if (text.includes("\n")) break;
      }
      clearTimeout(deadline);
      resolve(text);
    })().catch((error) => {
      clearTimeout(deadline);
      reject(error instanceof Error ? error : new Error(String(error)));
    });
  });
  const port = /^READY (\d+)\s*$/m.exec(ready)?.[1];
  if (!port) {
    stop();
    throw new Error(`the listener did not say which port it listens on: ${JSON.stringify(ready)}`);
  }
  return { port: Number(port), stop };
}

interface Reading {
  /** Everything the socket received. */
  text: string;
  /** ms after the connect, when the response head (status line and headers) had arrived; null if none did. */
  headAtMs: number | null;
  /** How many answers carrying the marker arrived. */
  answers: number;
  /** ms after the connect, when the LAST answer arrived; null if none did. */
  lastAnswerAtMs: number | null;
  /** ms after the connect, when the server closed the connection; null if it had not. */
  closedAtMs: number | null;
}

/**
 * `count` requests on ONE keep-alive connection, the next sent `gapMs` after
 * the previous answer. Resolves once they are all answered and `eofWaitMs`
 * has passed or the server closed the connection. Rejects when the server
 * closes the connection before the last answer: that is the cut #2170 names.
 *
 * `bodyMode` shapes the request body:
 *   - `now`  — the body goes out with the headers (a complete request);
 *   - `late` — the headers go out at once, the body `bodyDelayMs` later: a
 *     request still uploading.
 *
 * `expectServerClose` is for a request the server MUST cut (an upload that
 * does not complete): the server's close is then the answer, and the reading
 * resolves on it, with `answers` and `closedAtMs` for the caller to judge.
 */
function keepAliveRead(
  port: number,
  options: {
    marker: string;
    count: number;
    gapMs: number;
    deadlineMs: number;
    eofWaitMs: number;
    bodyMode?: "now" | "late";
    bodyDelayMs?: number;
    expectServerClose?: boolean;
  }
): Promise<Reading> {
  const {
    marker,
    count,
    gapMs,
    deadlineMs,
    eofWaitMs,
    bodyMode = "now",
    bodyDelayMs = 0,
    expectServerClose = false,
  } = options;
  return new Promise((resolve, reject) => {
    const t0 = Date.now();
    const socket = createConnection({ host: "127.0.0.1", port });
    let text = "";
    let headAtMs: number | null = null;
    let answers = 0;
    let lastAnswerAtMs: number | null = null;
    let closedAtMs: number | null = null;
    let settled = false;
    let eofTimer: ReturnType<typeof setTimeout> | undefined;
    let bodyTimer: ReturnType<typeof setTimeout> | undefined;
    // Armed first, so that it is a `const`; `finish` below is what disarms it.
    const deadline = setTimeout(
      () =>
        finish(
          new Error(
            expectServerClose
              ? `the server did not close the connection within ${deadlineMs} ms (an upload it should have cut); received ${JSON.stringify(text.slice(0, 300))}`
              : `no ${marker} within ${deadlineMs} ms; received ${JSON.stringify(text.slice(0, 300))}`
          )
        ),
      deadlineMs
    );
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      clearTimeout(eofTimer);
      clearTimeout(bodyTimer);
      socket.destroy();
      if (error) reject(error);
      else resolve({ text, headAtMs, answers, lastAnswerAtMs, closedAtMs });
    };
    const send = () => {
      if (settled) return;
      socket.write(REQUEST_HEAD);
      if (bodyMode === "late")
        bodyTimer = setTimeout(() => !settled && socket.write(REQUEST_BODY), bodyDelayMs);
      else socket.write(REQUEST_BODY);
    };
    const onGone = () => {
      closedAtMs ??= Date.now() - t0;
      finish(
        answers >= count || expectServerClose
          ? undefined
          : new Error(
              `the server closed the connection at ${closedAtMs} ms, after ${answers} of ${count} answers; received ${JSON.stringify(text.slice(0, 300))}`
            )
      );
    };
    socket.on("connect", send);
    socket.on("data", (chunk) => {
      text += chunk.toString("latin1");
      if (headAtMs === null && text.includes("\r\n\r\n")) headAtMs = Date.now() - t0;
      const seen = text.split(marker).length - 1;
      if (seen <= answers) return;
      answers = seen;
      lastAnswerAtMs = Date.now() - t0;
      if (answers >= count) {
        // The answers are in: from here only the server's close can end this.
        clearTimeout(deadline);
        if (eofWaitMs > 0) eofTimer = setTimeout(() => finish(), eofWaitMs);
        else finish();
        return;
      }
      setTimeout(send, gapMs);
    });
    socket.on("end", onGone);
    socket.on("close", onGone);
    socket.on("error", onGone);
  });
}

describe("#2170 the lift on the real runtime (Bun.serve in a child process, budget 10 s)", () => {
  test.concurrent(
    "a stream that falls silent past the budget still delivers its last chunk",
    async () => {
      const listener = await startListener(PAST_THE_TICK_MS, "stream");
      try {
        const reading = await keepAliveRead(listener.port, {
          marker: STREAM_MARKER,
          count: 1,
          gapMs: 0,
          deadlineMs: PAST_THE_TICK_MS + 10_000,
          eofWaitMs: 0,
        });
        expect(reading.text).toContain("data: one");
        expect(reading.answers).toBe(1);
        // It really was silent for longer than the budget.
        expect(reading.lastAnswerAtMs).toBeGreaterThanOrEqual(PAST_THE_TICK_MS);
      } finally {
        listener.stop();
      }
    },
    PAST_THE_TICK_MS + 45_000
  );

  test.concurrent(
    "a stream whose first byte is due past the budget still delivers it (the shape the issue's bench cut)",
    async () => {
      const listener = await startListener(PAST_THE_TICK_MS, "latefirst");
      try {
        const reading = await keepAliveRead(listener.port, {
          marker: LATE_FIRST_MARKER,
          count: 1,
          gapMs: 0,
          deadlineMs: PAST_THE_TICK_MS + 10_000,
          eofWaitMs: 0,
        });
        // Nothing had gone out before it: the first byte on the wire is the
        // answer's, past the budget.
        expect(reading.headAtMs).toBeGreaterThanOrEqual(PAST_THE_TICK_MS);
        expect(reading.answers).toBe(1);
      } finally {
        listener.stop();
      }
    },
    PAST_THE_TICK_MS + 45_000
  );

  test.concurrent(
    "a request whose body never completes is closed by the server at the budget — the lift does not cover an upload",
    async () => {
      const listener = await startListener(0, "body");
      try {
        const reading = await keepAliveRead(listener.port, {
          marker: BUFFERED_MARKER,
          count: 1,
          gapMs: 0,
          deadlineMs: CUT_BY_MS,
          eofWaitMs: 0,
          bodyMode: "late",
          bodyDelayMs: BODY_NEVER_MS,
          expectServerClose: true,
        });
        // No answer exists to deliver: the handler is still waiting for a body
        // that is not coming.
        expect(reading.answers).toBe(0);
        // Not before the budget, and well before the body is due. Measured at
        // 12.0 s on bun 1.4.5 and 1.3.13 (a 10 s budget, and a timer tick of up
        // to 4 s). With a lift that starts before the handler runs — the first
        // head of PR #2177 — the connection was still open at 45 s.
        expect(reading.closedAtMs).toBeGreaterThanOrEqual(BUDGET_S * 1000);
        expect(reading.closedAtMs).toBeLessThan(CUT_BY_MS);
      } finally {
        listener.stop();
      }
    },
    BODY_NEVER_MS + 30_000
  );

  test.concurrent(
    "a request whose body arrives late, but inside the budget, is answered once it is in",
    async () => {
      const listener = await startListener(0, "body");
      // Half the budget: the upload is slow, not stuck.
      const bodyDelayMs = (BUDGET_S / 2) * 1000;
      try {
        const reading = await keepAliveRead(listener.port, {
          marker: BUFFERED_MARKER,
          count: 1,
          gapMs: 0,
          deadlineMs: PAST_THE_TICK_MS + 10_000,
          eofWaitMs: 0,
          bodyMode: "late",
          bodyDelayMs,
        });
        expect(reading.headAtMs).toBeGreaterThanOrEqual(bodyDelayMs);
        expect(reading.answers).toBe(1);
        expect(reading.text).toContain('"body":"{}"');
      } finally {
        listener.stop();
      }
    },
    PAST_THE_TICK_MS + 45_000
  );

  test.concurrent(
    "a complete request whose buffered answer is produced past the budget is delivered whole — a characterisation: the runtime does not cut a response that has not started",
    async () => {
      const listener = await startListener(PAST_THE_TICK_MS, "buffered");
      try {
        const reading = await keepAliveRead(listener.port, {
          marker: BUFFERED_MARKER,
          count: 1,
          gapMs: 0,
          deadlineMs: PAST_THE_TICK_MS + 10_000,
          eofWaitMs: 0,
        });
        // The path a `stream:false` answer takes, and issue #2170's acceptance
        // shape. This one is green WITHOUT the lift too (measured 01/01/2027 on
        // bun 1.4.5 and 1.3.13): it is kept so that the path stays delivered.
        expect(reading.headAtMs).toBeGreaterThanOrEqual(PAST_THE_TICK_MS);
        expect(reading.answers).toBe(1);
        expect(reading.text).toContain('"type":"message"');
      } finally {
        listener.stop();
      }
    },
    PAST_THE_TICK_MS + 45_000
  );

  test.concurrent(
    "the budget is back once the answer is over: the connection is reused, then closed by the server",
    async () => {
      const listener = await startListener(300, "buffered");
      // Measured: 9.4 s to 12 s after the answer. The bound leaves 10 s more
      // to a loaded runner.
      const eofWaitMs = (BUDGET_S + 12) * 1000;
      try {
        const reading = await keepAliveRead(listener.port, {
          marker: BUFFERED_MARKER,
          count: 2,
          gapMs: 2000,
          deadlineMs: 10_000,
          eofWaitMs,
        });
        // A connection that carried a lifted request is still a connection.
        expect(reading.answers).toBe(2);
        // And it is not left at `0`: with no restore the server never closes it.
        expect(reading.closedAtMs).not.toBeNull();
        const idleLifeMs = reading.closedAtMs! - reading.lastAnswerAtMs!;
        // Measured at this budget: 9.4 s to 12 s after the answer; at the
        // production budget of 255 s: 255.8 s (bun 1.4.5), 256.2 s (1.3.13).
        // Never so soon that the front could pick a connection about to
        // close (#2166).
        expect(idleLifeMs).toBeGreaterThan((BUDGET_S - 2) * 1000);
        expect(idleLifeMs).toBeLessThan(eofWaitMs);
      } finally {
        listener.stop();
      }
    },
    PAST_THE_TICK_MS + 45_000
  );
});
