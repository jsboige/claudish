/**
 * #1963 — a RELAY seat that answers LOCALLY names it, in the answer itself.
 *
 * Measured 23/12 21:30Z on ai-01 (64.8 s AUTONOMOUS episode, `forward-connect`):
 * a caller's bare `gpt-6-luna` was answered by the seat's LOCAL pipeline, and
 * the only trace that the hub was never reached was the seat's own
 * `[Relay] forward failed … served LOCALLY` journal line. A caller cannot read
 * that line: it saw the hop's `HTTP 401` and concluded its own key was at
 * fault, 58 times in a row.
 *
 * This module is the single source of three facts every such answer shares:
 *
 *   - `relayLocalMode` / `relayLocalWhy` — WHY this seat answered locally, a
 *     closed vocabulary of three. #1405's own sentences, moved here unchanged:
 *     the #1405 refusal, the #1963 503 and the wire label below all read the
 *     same table, so two labels of one answer cannot drift apart.
 *   - `RELAY_LOCAL_HEADER` — the label: `x-claudish-relay-local: <mode>` rides
 *     the ERROR answers (status >= 400) of the LOCAL SERVING PIPELINE. An
 *     answer returned before any routing decision (bad-JSON 400, drain freeze,
 *     lane stop) names no skipped route and stays unlabelled. On this base
 *     (`replatform/v15`) no guard above the relay branch labels a missing-model
 *     400: that answer is built by the route's own error path, which sits after
 *     the relay branch and reads the mark — it names a route only when a
 *     loop-back or a dead relay skipped the forward.
 *   - `markRelayLocalAnswer(c, mode)` / `relayLocalAnswerMode(c) /
 *     `isRelayLocalAnswer` — per request: did it enter the local serving
 *     pipeline (i.e. no forward answered it), and WHY, as decided at routing.
 *
 * A healthy answer (status < 400) is deliberately NOT labelled. The label is a
 * rebuilt Response, and on this route a healthy answer is a live SSE stream —
 * the very path that runs while the hub is down, where a rebuild defect would
 * leave the seat unable to serve at all (the never-hang constraint). An error
 * answer is a JSON body: rebuilding it costs nothing. A healthy local answer's
 * trace is the seat's journal line: main's per-attempt ledger (#1697) and its
 * `relay` field are not on this base, and upstream's own ledger
 * (`native-ledger.ts`) says nothing about the relay.
 *
 * Leaf module — no env var, no import: the handlers layer must not reach the
 * fork server (the three-layer architecture), so the relay state arrives as a
 * structural `{ alive }`.
 */

/** Why a relay seat answered locally — the same three #1405 names, on the wire and in prose. */
export type RelayLocalMode = "loop-back" | "forward-fell-through" | "autonomous";

export const RELAY_LOCAL_HEADER = "x-claudish-relay-local";

/**
 * The mode of a local answer. `alive` is the relay's liveness AT ROUTING TIME
 * (read once by the route, before its relay branch), NOT the liveness when the
 * answer happens to be built — the reviewer of 24/12 (PR #1977) measured the
 * drift: a request routed while AUTONOMOUS whose local serve outlasts the hub's
 * recovery would be labelled `forward-fell-through`, i.e. a forward that never
 * happened, which is the very misreading #1963 exists to close.
 * #279's loop-back serves locally with NO forward attempt — its own name, or an
 * operator reads a forward that never happened (review 04/12). `loopedBack`
 * wins over `alive`: the relay being alive is exactly what a loop-back
 * request's own hop list overrode.
 */
export function relayLocalMode(
  relay: { alive: boolean } | undefined,
  loopedBack: boolean
): RelayLocalMode {
  if (loopedBack) return "loop-back";
  return relay?.alive ? "forward-fell-through" : "autonomous";
}

/** The sentence half of the same fact: "… because <why>". */
export function relayLocalWhy(mode: RelayLocalMode): string {
  switch (mode) {
    case "loop-back":
      return "the request looped back through this seat's own relay";
    case "forward-fell-through":
      return "the forward to the hub fell through";
    case "autonomous":
      return "the relay is AUTONOMOUS and its upstream looks unreachable";
  }
}

// Per-request state on the Context — the `step-skip.ts` seam (WeakMap on the
// Context): cleared by construction when the request's Context is collected.
const localAnswers = new WeakMap<object, RelayLocalMode>();

/**
 * The request enters the local serving pipeline: no forward answered it (the
 * relay is AUTONOMOUS, the forward fell through, or the request looped back).
 * Called once per ingress, right after the relay branch — BEFORE every return
 * the local pipeline can produce, so an answer that never reaches the cascade
 * (the web-tool interception, a budget admission) is labelled like one that
 * does. `mode` is the mode AT ROUTING TIME: the route read `relay.alive` once,
 * before deciding whether to forward, and hands the decision here — nothing
 * downstream reads the relay state again, so a hub recovery mid-serve cannot
 * relabel the request (review 24/12). Best-effort: a lost mark degrades to an
 * unlabelled answer, never a crash. Re-marking the same context is a no-op:
 * the FIRST decision stands (a re-mark mid-cascade would be the same late read).
 */
export function markRelayLocalAnswer(c: object, mode: RelayLocalMode): void {
  try {
    if (!localAnswers.has(c)) localAnswers.set(c, mode);
  } catch {
    /* best-effort */
  }
}

/**
 * The mode the request was routed locally with, or null when no forward was
 * ever skipped (a plain seat, or a NOMINAL forward that answered): no label.
 * The answer's label and the (A) conversion BOTH read this one value, so they
 * cannot name different routes for one answer.
 */
export function relayLocalAnswerMode(c: object): RelayLocalMode | null {
  try {
    return localAnswers.get(c) ?? null;
  } catch {
    return null;
  }
}

/** Did this request enter the local serving pipeline of a relay seat? */
export function isRelayLocalAnswer(c: object): boolean {
  return relayLocalAnswerMode(c) !== null;
}

/**
 * Put the label on an error answer. Returns `res` ITSELF — no rebuild — when
 * there is nothing to say: no mode (a plain seat, the hub's shape) or a status
 * below 400. Otherwise a new Response carrying the same status, status line
 * and headers plus the label; the body stream is handed over, not read. Never
 * throws: a label must never cost the answer.
 */
export function labelRelayLocalError(
  res: Response,
  mode: RelayLocalMode | null | undefined
): Response {
  if (!mode || res.status < 400) return res;
  try {
    const headers = new Headers(res.headers);
    headers.set(RELAY_LOCAL_HEADER, mode);
    return new Response(res.body, {
      status: res.status,
      statusText: res.statusText,
      headers,
    });
  } catch {
    return res;
  }
}
