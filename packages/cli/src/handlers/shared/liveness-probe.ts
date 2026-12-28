/**
 * #1239 — a liveness probe names itself, and the hub does not make it wait.
 *
 * A request that carries `x-claudish-probe: 1` (the exact value) is a liveness
 * probe. A prober reads a wait as a death: the watchdog restarts its container
 * after two probes past their 90 s bound (#1239's incident), and a sidecar's
 * recovery gate stays shut while its own deep probe expires
 * (`deepProbe`, fork/server/relay.ts). So the hub forgoes a wait for that
 * request only — every other request, on the same step in the same minute,
 * keeps it in full.
 *
 * **What this base honours — the whole list, grown port by port (#1505, #1535,
 * #1477, #1636, #1500):**
 *  - the LAST-step throughput cap (`proxy-server.ts`, the cascade loop's cap
 *    gate): a probe reserves no slot, is never held, and never receives the
 *    cap's 529. Pinned by C7 of `proxy-server-last-step-cap-route.test.ts`.
 *  - the 1302 patience (`composed-handler.ts`, the #1477 port, #641): a probe
 *    under a plan-concurrency refusal (HTTP 429, code 1302) is answered at
 *    once — the ladder is not climbed for it.
 *  - the concurrency queue of a capped transport (#1636): a probe does not
 *    QUEUE for a slot. On a free slot it takes it like any request (one tiny
 *    upstream call); on a full cap it is answered at once, with NO upstream
 *    call, by a 529 marked `x-claudish-upstream-error: 1` —
 *    `ProbeNoSlotError` (concurrency-limiter.ts), answered in
 *    composed-handler.ts, `[ProbeNoSlot]` on the console. The queue is left
 *    untouched; a normal request keeps its place in it. Pinned by
 *    liveness-probe-queue-bypass-1636.test.ts.
 *  - the transport's own 429 ladder (#1239): the first 429 goes back AT ONCE
 *    for a probe (`enqueueRequest`'s `opts.livenessProbe`, openai.ts and
 *    anthropic-compat.ts) — the ladder is a wait for a busy provider, and the
 *    probe's caller carries a shorter bound of its own. The concurrency-slot
 *    wait is untouched by it. Pinned by the two transport test files.
 *  - the route's recovery walk (#299 B): a walk is paid recovery work for a
 *    client's turn, and a probe is none — same rule as the #1209 departure.
 *    One line, `[Failover] WALK <role> skipped — liveness probe (HTTP <status>
 *    on nominal <model>) (#1239)`; zero step calls, no state written. Pinned by
 *    W25 of `proxy-server-overload-walk-route.test.ts`.
 *
 * **Not on this base:** the OVERLOAD-class patience (this base walks an
 * overload at once, #299-B; its one patience, the 1302 one above, already reads
 * this predicate) and the in-stream temporizing (the 200 + SSE `event: error`
 * spread) that `main` exempts a probe from have no site here — the code that
 * would consult this predicate at those points is not ported, so there is
 * nothing to skip. They come back with their own ports; this leaf is what they
 * will import, unchanged.
 *
 * Who may send it: whoever passes the auth gate. The header forgoes a wait on
 * the sender's own behalf and changes nothing for any other request, so it
 * carries no privilege of its own.
 *
 * Deliberately a leaf module with NO env var (the #1213 / admission-freeze
 * rule): every CLAUDE/CLAUDISH_* name the code reads must also reach the
 * containers (#310). This is not one. A process that has never heard of the
 * header ignores it.
 *
 * It is the proxy's to read, never the provider's. The native lane strips every
 * `x-claudish-*` header before api.anthropic.com (`stripProxyOwnHeaders`, #282 —
 * the prefix covers this one by construction); pinned in
 * `native-passthrough-strip.test.ts`.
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
