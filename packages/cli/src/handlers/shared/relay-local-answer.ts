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
 *     every ERROR answer (status >= 400) a relay seat rendered locally.
 *   - `markRelayLocalAnswer` / `isRelayLocalAnswer` — per request: did it enter
 *     the local serving pipeline (i.e. no forward answered it)?
 *
 * A healthy answer (status < 400) is deliberately NOT labelled. The label is a
 * rebuilt Response, and on this route a healthy answer is a live SSE stream —
 * the very path that runs while the hub is down, where a rebuild defect would
 * leave the seat unable to serve at all (the never-hang constraint). An error
 * answer is a JSON body: rebuilding it costs nothing. A healthy local answer's
 * trace stays the ledger's `relay` field and the seat's journal line.
 *
 * Leaf module — no env var, no import: the handlers layer must not reach the
 * fork server (the three-layer architecture), so the relay state arrives as a
 * structural `{ alive }`.
 */

/** Why a relay seat answered locally — the same three #1405 names, on the wire and in prose. */
export type RelayLocalMode = "loop-back" | "forward-fell-through" | "autonomous";

export const RELAY_LOCAL_HEADER = "x-claudish-relay-local";

/**
 * The mode of a local answer, from the relay state at the moment the answer is
 * built. #279's loop-back serves locally with NO forward attempt — its own
 * name, or an operator reads a forward that never happened (review 04/12).
 * `loopedBack` wins over `alive`: the relay being alive is exactly what a
 * loop-back request's own hop list overrode.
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
const localAnswers = new WeakSet<object>();

/**
 * The request enters the local serving pipeline: no forward answered it (the
 * relay is AUTONOMOUS, the forward fell through, or the request looped back).
 * Called once per ingress, right after the relay branch — BEFORE every return
 * the local pipeline can produce, so an answer that never reaches the cascade
 * (the web-tool interception, a budget admission) is labelled like one that
 * does. Best-effort: a lost mark degrades to an unlabelled answer, never a
 * crash.
 */
export function markRelayLocalAnswer(c: object): void {
  try {
    localAnswers.add(c);
  } catch {
    /* best-effort */
  }
}

/** Did this request enter the local serving pipeline of a relay seat? */
export function isRelayLocalAnswer(c: object): boolean {
  try {
    return localAnswers.has(c);
  } catch {
    return false;
  }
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
