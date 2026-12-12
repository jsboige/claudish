/**
 * #1239 — a liveness probe names itself, and the hub does not make it wait.
 *
 * Every seat's watchdog probes `/v1/messages` with a 90-second bound and
 * restarts its container after two consecutive timeouts. The hub's overload
 * patience answers a sustained provider overload only after six rungs (5 s to
 * 150 s, about 305 s with jitter — `patientOverloadBackoff`), deliberately, so
 * a real turn outlives a busy minute. The two bounds never met: measured on
 * myia-po-2026, 2026-12-06 00:14 → 00:21Z, two probes in a row expired inside
 * that patience while the local process was healthy, and the watchdog restarted
 * a healthy sidecar — eight clients awaiting their first byte were cut. Read
 * hub-side, the same probes got their headers after 311 281 / 310 870 /
 * 310 919 ms. po-2023's relay read the same shape the same night.
 *
 * A request that carries `x-claudish-probe: 1` is a probe: the pipeline answers
 * it with what the provider ALREADY said (the 529 overload answer) instead of
 * waiting for the provider to recover. The wait is forgone for that request
 * only — every other request on the same provider, in the same minute, keeps
 * the full patience. The 529 a probe receives is marked
 * `x-claudish-upstream-error: 1`: the conversion sites in composed-handler.ts
 * say why the #1213 marker is the right one, so the watchdog reads a single
 * fact — the pipeline spoke, its provider is busy — and never a hang.
 *
 * Every wait a busy provider triggers, in the order a request meets them:
 *  1. the transport's own 429 ladder (`enqueueRequest`'s `opts.livenessProbe`,
 *     2 + 4 + 8 + 16 + 30 s — up to 150 s under `Retry-After: 30`);
 *  2. the HTTP overload patience (`patientOverloadBackoff`, ~305 s);
 *  3. the in-stream temporizing (HTTP 200 + SSE `event: error`, same spread).
 * And the route's recovery walk (#299 B), which is paid work for a client's
 * turn: a probe gets none of it either (`handleWithCascade`, proxy-server.ts).
 * The transport's concurrency lane (`maxConcurrency`, opt-in) was the last wait
 * left — a probe queued in its FIFO like any request. Since #1636 it does not:
 * `tryAcquire` takes a free slot or nothing, and a full lane answers the probe
 * with a marked 529 at once, no provider call and no queue entry
 * (`ProbeBusyError` in both transports, composed-handler.ts).
 *
 * Who may send it: whoever passes the auth gate. The header forgoes a wait on
 * the sender's own behalf and changes nothing for any other request, so it
 * carries no privilege of its own.
 *
 * Deliberately a leaf module with NO env var (the #1213 / admission-freeze
 * rule): every CLAUDE/CLAUDISH_* name the code reads must also reach the
 * containers. This is not one. A relay copies the inbound request headers to
 * the hub (`forwardToUpstream`, relay.ts), so a probe crossing a sidecar needs
 * no relay change, and a process that has never heard of the header ignores it.
 *
 * It never reaches a provider. The native lane strips every `x-claudish-*`
 * header before api.anthropic.com (`stripProxyOwnHeaders`, #282 — the prefix
 * covers this one by construction), and a composed lane builds its outbound
 * headers from the provider's own `getHeaders()`, whose only input is the
 * request body. Pinned in liveness-probe.test.ts (the two handler sites),
 * native-passthrough-strip.test.ts, liveness-probe-route.test.ts (both
 * ingresses, the walk skip), providers/transport/openai.test.ts (the ladder),
 * handlers/shared/concurrency-limiter.test.ts (#1636's `tryAcquire`) and
 * fork/server/relay.test.ts (the marked 529 passes through, one line).
 */
import type { Context } from "hono";

export const PROBE_HEADER = "x-claudish-probe";
export const PROBE_MARKER = "1";

/**
 * True when the request named itself a liveness probe, by the exact value.
 * Absent, empty or another spelling is not a probe: a foreign value stays
 * inert, the way it does for the #1213 marker.
 */
export function isLivenessProbe(c: Context): boolean {
  return c.req.header(PROBE_HEADER) === PROBE_MARKER;
}
