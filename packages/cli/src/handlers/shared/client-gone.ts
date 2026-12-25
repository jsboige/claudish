/**
 * #1209 (2/2) — the mark a departed `stream:false` client's answer carries, and
 * the ONE predicate that recognises it.
 *
 * ComposedHandler answers a client that closed its connection with a marked 200
 * (`x-claudish-client-gone: 1`, empty content): the route always answers, and
 * the departure is never answered with a 5xx a cascade would walk — for a
 * client that is gone.
 *
 * But `ok` is read as SUCCESS by every consumer downstream, and none of it
 * happened — no provider answered. Left alone, the marked answer would:
 * - book a VERIFIED recovery in the cascade (`onNominalSuccess`: lift a bucket
 *   wall, void the refusal run and its TTL escalation, release every dwell pin
 *   on the role, announce `[Failover] RECOVERED`) or clear a step's backoff
 *   (`resetStepSuccess`) — bringing a dead rung back on an answer nobody served;
 * - condense a one-time recovery notice (`applyFailoverNotices`) onto a session
 *   whose substitute model never changed;
 * - credit a FallbackHandler candidate that "served" (`lastSuccessIndex`).
 *
 * A cancelled attempt is a NON-STATE: neither success nor failure. Every
 * `response.ok` consumer on its path says so explicitly, through this predicate
 * — a header test, so a rebuilt Response that copies its headers (the #229
 * pattern) keeps the mark.
 *
 * The mark is set by exactly one producer (ComposedHandler's `answerClientGone`,
 * through the one builder below) and read by position: a provider can never
 * emit it, the response headers of an upstream answer are not copied wholesale
 * onto the client's (#296 class).
 */

export const CLIENT_GONE_HEADER = "x-claudish-client-gone";

export function isClientGoneResponse(response: Response): boolean {
  return response.headers.get(CLIENT_GONE_HEADER) === "1";
}

/**
 * The marked answer itself — ONE builder, two sites that must agree on its
 * shape: ComposedHandler's departed-client paths (#1209 2/2) and the cascade
 * loop's #1505 wait (a client that leaves while its last-step slot is
 * reserved). `x-claudish-served-model` is deliberately ABSENT: an answer
 * nobody received served no one (#1128). **The two sites pass different
 * values under the same name**: ComposedHandler passes `bareModelName` — the
 * resolved concrete it was about to call — while the #1505 wait passes
 * `requestedModel`, the id the client itself sent (its concrete is only
 * resolved at the attempt). Nothing downstream reads `model` from this answer,
 * so one shape survives both; the marked answer is a NON-state for every `ok`
 * consumer either way.
 */
export function buildClientGoneResponse(model: string): Response {
  return new Response(
    JSON.stringify({
      id: `msg_client_gone_${Date.now().toString(36)}`,
      type: "message",
      role: "assistant",
      model,
      content: [],
      stop_reason: "end_turn",
      stop_sequence: null,
      usage: { input_tokens: 0, output_tokens: 0 },
    }),
    {
      status: 200,
      headers: {
        "Content-Type": "application/json",
        "anthropic-version": "2023-06-01",
        [CLIENT_GONE_HEADER]: "1",
      },
    }
  );
}
