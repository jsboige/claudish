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
 */

/** The front's idle window (110 s) plus the margin a probe needs to win. */
export const IDLE_TIMEOUT_FLOOR_S = 120;

/** The idle budget the server is given, in seconds. */
export const SERVER_IDLE_TIMEOUT_S = 255;
