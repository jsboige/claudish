/**
 * #1673 — how long an idle client connection stays open.
 *
 * The server used to inherit the runtime's default: 5 s announced
 * (`Keep-Alive: timeout=5`), closed one second later. Measured on the hub
 * 31/12: an idle connection is closed 5.99 s after its last answer, on every
 * path tried.
 *
 * That is shorter than what sits in front of the hub. A front (IIS/ARR here)
 * keeps its own pool of connections to the hub and reuses them. When it picks
 * one at the very moment the server closes it, the request leaves on a dead
 * connection: the front reads end-of-stream where it wanted an answer and
 * writes a 502 itself. The hub never sees that request, so its own log is
 * clean. WinHTTP — the library behind ARR — names this case 12152, the code
 * IIS logged for four 502 seen by myia-po-2027; reproduced outside IIS with a stub
 * that closes a reused connection. On the live hub, 7 of 100 connections
 * reused 5.97–6.01 s after their last answer got no answer at all.
 *
 * THE RULE: the server keeps an idle connection LONGER than any client that
 * pools connections to it, so the client is always the one that closes, and
 * nobody reuses a connection that the other end is closing.
 *
 * It costs an idle socket, never a slot: the stop closes idle connections at
 * once (`closeIdleConnections`, proxy-server.ts), so a longer value does not
 * delay a restart (#630).
 *
 * One env name, `CLAUDISH_KEEPALIVE_TIMEOUT_MS`, read once at server start.
 * `5000` restores the previous behaviour. "" (compose's unset), garbage and
 * out-of-range values all mean the default — `0` included, because for Node it
 * means "never close", which nobody should reach by a typo.
 */

/** Above the 110 s after which WinHTTP drops an idle pooled connection (measured 31/12). */
export const DEFAULT_KEEPALIVE_TIMEOUT_MS = 130_000;
const MIN_KEEPALIVE_TIMEOUT_MS = 1_000;
const MAX_KEEPALIVE_TIMEOUT_MS = 3_600_000;

export function keepAliveTimeoutMs(
  raw: string | undefined = process.env.CLAUDISH_KEEPALIVE_TIMEOUT_MS
): number {
  const n = Number(raw);
  if (!raw || !Number.isFinite(n)) return DEFAULT_KEEPALIVE_TIMEOUT_MS;
  if (n < MIN_KEEPALIVE_TIMEOUT_MS || n > MAX_KEEPALIVE_TIMEOUT_MS)
    return DEFAULT_KEEPALIVE_TIMEOUT_MS;
  return Math.floor(n);
}

/** Set it on the server `serve()` returned; a no-op on a server without the field. */
export function applyKeepAliveTimeout(server: unknown): void {
  const s = server as { keepAliveTimeout?: number };
  if (typeof s.keepAliveTimeout === "number") s.keepAliveTimeout = keepAliveTimeoutMs();
}
