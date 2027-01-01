/**
 * #641 (v15 port) — the server's idle-timeout budget.
 *
 * The front (IIS/ARR, over WinHTTP) keeps an idle connection up to 110 s;
 * when it picks one at the instant the proxy closes it, the request gets no
 * answer and the front writes a 502 the proxy never sees (PR #2166's body,
 * measured on the fleet: the hub closed its idle connections after 6 020 ms,
 * the sidecar after 6 000 ms — both announced `Keep-Alive: timeout=5`).
 *
 * v15 serves with `Bun.serve`, whose `idleTimeout` is in SECONDS. The value
 * below must stay strictly above the front's own window, so the floor is a
 * named constant and `idle-timeout.test.ts` pins both the value and the fact
 * that the server actually reads it (a constant nobody passes is not a
 * budget).
 *
 * #2170 — THE BUDGET COVERS AN IDLE CONNECTION, NOT A REQUEST IN FLIGHT.
 * Bun applies the same number to a request being served. Measured 01/01/2027
 * with `idleTimeout: 10` and an answer due at 15 s, on bun 1.4.5 (the fleet
 * image) and 1.3.13 — the same result on both, within 80 ms — WITHOUT the
 * lift:
 *
 *   the handler has returned a stream, and no byte goes    CUT at 12.0 s
 *   out for the budget: its first byte late, or a later one
 *   the request body is not complete yet                    CUT at 12.0 s
 *   the handler returns a complete answer after the budget   delivered
 *
 * The first line is what happens to a stream that thinks for minutes: the
 * connection is closed, the answer is lost, and the client sees a dropped
 * connection instead of the labelled turn our own deadlines produce (first
 * useful event 300 s, relay header 360 s, buffered forward 900 s — #1209).
 * The issue's own bench puts it at 11.6 s on 1.4.5 and 12.0 s on 1.4.0 and
 * 1.3.14. `main` serves through a Node HTTP server and has no such limit.
 *
 * So the two inference routes have the budget lifted while their STREAM is on
 * the wire (`serveWithIdleLift`), and put back once the answer is over. The
 * lift starts only once the handler has returned a stream, never before: the
 * third line of the table must stay a cut. A request body that never
 * completes is bounded by the budget, as on `main` (300 s there, a `408`:
 * the review of PR #2177, 01/01). Lifted before the handler runs, the budget
 * was off during the upload too, and a body that never completed was never
 * closed — that review measured it still open at 45 s with a 10 s budget. Its
 * request stayed in `pendingRequests`, so a drain never saw a true zero.
 *
 * The second half is not optional: the `0` outlives the request on the
 * connection (the issue's bench on 1.4.5: same connection, answer at 30.0 s,
 * still open 30 s later with a budget of 10 s), so a connection left at `0`
 * is never closed by the server — only by the client or by the front. With
 * both, a connection is closed 255.8 s after its last answer at this budget
 * (bun 1.4.5; 256.2 s on 1.3.13): above the front's 110 s, so no race with it.
 */

/** The front's idle window (110 s) plus the margin a probe needs to win. */
export const IDLE_TIMEOUT_FLOOR_S = 120;

/** The idle budget the server is given, in seconds. */
export const SERVER_IDLE_TIMEOUT_S = 255;

/**
 * The inference routes whose answer may legitimately send no byte for longer
 * than the budget: a stream may think for minutes before its first useful
 * event, or in the middle of one. `/v1/messages/count_tokens` is absent on
 * purpose: its call to the engine is bounded well under the budget (#674).
 */
const LIFTED_ROUTES: ReadonlySet<string> = new Set(["/v1/messages", "/v1/chat/completions"]);

/** The slice of `Bun.Server` the lift and the restore use. */
export interface IdleTimeoutServer {
  timeout(request: Request, seconds: number): void;
}

/** True for a request that gets the idle budget lifted. Never throws. */
export function isIdleLiftedRequest(req: Request): boolean {
  if (req.method !== "POST") return false;
  try {
    return LIFTED_ROUTES.has(new URL(req.url).pathname);
  } catch {
    // An unparsable URL is the router's business, never a ground to lift.
    return false;
  }
}

/**
 * Set the idle budget of one request's connection. Never throws: an older
 * Bun without `timeout()`, a unix socket and a connection already gone all
 * land here, and none of them may turn a served request into an error.
 */
function setIdleBudget(server: IdleTimeoutServer | undefined, req: Request, seconds: number): void {
  try {
    server?.timeout(req, seconds);
  } catch {
    // The budget stays what it was; our own deadlines still bound the answer.
  }
}

/**
 * The same answer, with the budget put back once its body is over.
 *
 * The body is re-streamed chunk by chunk, on demand: nothing is buffered that
 * the caller did not ask for, a chunk is never duplicated or dropped, and a
 * cancel still reaches the original stream (that is how a client leaving stops
 * the upstream). The restore runs exactly once, on the last of close, error or
 * cancel. Headers travel as they are — `x-claudish-served-model` included.
 *
 * A source that breaks ENDS the answer, it does not error it: no
 * `controller.error(` in a production source (CLAUDE.md §Never-Hang, pinned by
 * `prod-no-controller-error.test.ts`) — an errored controller kills the
 * client-visible response mid-flight. The failure itself is the source's to
 * report; this wrapper only makes sure the budget does not stay at `0`.
 */
function restoreWhenDone(response: Response, restore: () => void): Response {
  const reader = response.body!.getReader();
  let settled = false;
  const once = () => {
    if (!settled) {
      settled = true;
      restore();
    }
  };
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      let value: Uint8Array | undefined;
      let done = false;
      try {
        ({ value, done } = await reader.read());
      } catch {
        // The source broke: end the answer here, with what was already sent.
        once();
        try {
          controller.close();
        } catch {
          // Cancelled meanwhile: the client is gone.
        }
        return;
      }
      if (done) {
        once();
        try {
          controller.close();
        } catch {
          // Cancelled meanwhile: the client is gone, the restore already ran.
        }
        return;
      }
      try {
        controller.enqueue(value);
      } catch (error) {
        // Nobody is reading any more: release the upstream instead of
        // leaving it write into a closed stream.
        once();
        await reader.cancel(error).catch(() => undefined);
      }
    },
    cancel(reason) {
      once();
      return reader.cancel(reason).catch(() => undefined);
    },
  });
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

/**
 * Serve one request under the server's idle budget, lifted where an answer
 * may outlast it.
 *
 * `serve` is called exactly once, in every case. A request that is not
 * lifted is returned untouched — the same promise `serve` returned, so the
 * serving path of every other route is the one it had.
 *
 * The lift starts when `serve` has answered with a body, and not before. Bun
 * calls `fetch` as soon as the headers are in, so lifting there would also
 * cover the upload: a request body that never completes would keep its
 * connection for ever. While the body travels the budget stays on, and the
 * server closes the request at it — a bound a drain can count on
 * (`pendingRequests` returns to zero). A complete request is not at risk
 * while the handler works: the runtime does not cut a response that has not
 * started. So only a stream is lifted, and only once it is the handler's
 * answer; it gets `budgetS` back when that answer is over. A handler that
 * throws, and an answer without a body, touch no budget at all: there is
 * nothing of theirs to restore.
 */
export function serveWithIdleLift(
  req: Request,
  server: IdleTimeoutServer | undefined,
  budgetS: number,
  serve: () => Response | Promise<Response>
): Response | Promise<Response> {
  if (!isIdleLiftedRequest(req)) return serve();
  return Promise.resolve()
    .then(serve)
    .then((response) => {
      if (!(response instanceof Response) || !response.body) return response;
      setIdleBudget(server, req, 0);
      return restoreWhenDone(response, () => setIdleBudget(server, req, budgetS));
    });
}
