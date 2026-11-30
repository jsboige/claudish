/**
 * `@hono/node-server`'s `serve()` replaces `globalThis.Response` and
 * `globalThis.Request` with its own classes, synchronously, so it can build a
 * Request from a Node `IncomingMessage`. That is invisible on a stack whose
 * server IS `@hono/node-server` — and fatal on the v14 stack, where the proxy
 * listens through `Bun.serve`:
 *
 *   Bun refuses a Response that is not its own ("Expected a Response object,
 *   but received '_Response'") and answers the request with its default body:
 *   "Welcome to Bun! To get started, return a Response object."
 *
 * The damage outlives the file that caused it: `bun test` shares one process
 * across files, so EVERY `Bun.serve` suite that runs afterwards is unreachable.
 * Measured 2026-11-30 on the macOS `hermetic · macOS 3/3` job (the whole `rest`
 * group in one process, bun 1.4.0): the #1268 pin ran three files before the
 * #416 relay pin and the relay's sidecar answered "Welcome to Bun!", which
 * cascaded into F2-F4 failing to re-bind the stub hub (`Is port 19972 in use?`
 * after the first hook timed out). Thirteen `Bun.serve` suites sort after the
 * #1268 pin in that group.
 *
 * Restoring the two globals immediately after `serve()` returns is enough, and
 * it is safe in BOTH directions — measured, bun 1.4.0 win32: the node server
 * keeps serving its own requests, and a `Bun.serve` created afterwards is
 * reachable again. The swap is synchronous, so no awaiting is involved.
 */
import { serve } from "@hono/node-server";

/** `serve()`, with the two globals it swaps put back before returning. */
export function serveKeepingRealm(options: Parameters<typeof serve>[0]): ReturnType<typeof serve> {
  const savedResponse = globalThis.Response;
  const savedRequest = globalThis.Request;
  try {
    return serve(options);
  } finally {
    if (globalThis.Response !== savedResponse) globalThis.Response = savedResponse;
    if (globalThis.Request !== savedRequest) globalThis.Request = savedRequest;
  }
}
