/**
 * #1963 (A) — an upstream hop answered 401 about the credential THIS PROXY
 * presented. Never the client's.
 *
 * Measured 23/12 21:30Z on ai-01: the seat's stored OpenRouter key is present
 * (so the hop is credentialed — #1405's "no credentialed provider" never fires)
 * and refused by its issuer. The hop's `HTTP 401 {"error":{"message":"User
 * not found."}}` reached the caller as the seat's own status, on a model the
 * seat was never meant to serve, while the hub was unreachable. The caller
 * read it as a verdict on ITS key.
 *
 * What was missing is a TYPED fact on the response: "this 401 is a hop's
 * answer about the proxy's credential". A status alone cannot carry it — the
 * seat's own 401s are local by construction (#412's keyless refusal is a fact
 * about the CALLER's request and must stay terminal). So the ONE site that
 * relays an upstream status into an Anthropic envelope (composed-handler.ts)
 * marks its own Response:
 *
 *   `x-claudish-upstream-auth: refused`
 *
 * Why a header and not a side channel keyed on the Response: the envelope is
 * rebuilt between the handler and the route (`withBudgetRelease`, #1142 — the
 * served-model channel needed an explicit transfer there), and a header rides
 * every rebuild that copies headers, which is all of them. Our own Response
 * object, so a provider's headers can never carry a value in — the same
 * guarantee as #1213's marker. The exact value is load-bearing: a relay
 * honours `x-claudish-upstream-error` on the exact `1` only, and this marker
 * keeps the same discipline (`forged`/`true`/`Refused` read as absent).
 *
 * The header is on the wire on EVERY seat, by design: on the hub it is the one
 * thing a caller can read off a dead stored key ("the refused credential was
 * the proxy's"). The CONVERSION to a 503 is the relay seat's alone (the route).
 *
 * The hop's NAME stays in-process (WeakMap on the Context): a custom endpoint's
 * provider name is a raw config key, and an HTTP header value must be a
 * ByteString — a non-Latin-1 name would THROW at the error site, which the
 * never-hang rule forbids. The route puts it in the 503's message and journal.
 *
 * Leaf module — no env var. Imports only its sibling's closed vocabulary, so
 * the 503's "because …" is the sentence #1405 already uses.
 */
import { type RelayLocalMode, relayLocalWhy } from "./relay-local-answer.js";

export const UPSTREAM_AUTH_REFUSAL_HEADER = "x-claudish-upstream-auth";
export const UPSTREAM_AUTH_REFUSAL_MARKER = "refused";

// Per-request state on the Context (the `step-skip.ts` seam): the hop that
// refused, for the route that builds the answer. One entry per request — a
// later attempt's refusal replaces an earlier one's, and since every marked
// response is written together with its hop, the last entry always describes
// the marked response the cascade hands back.
const refusalHops = new WeakMap<object, string>();

/**
 * Written at the upstream-envelope site, on the Response that site built:
 * marks the 401 and remembers which hop answered it. Best-effort — a lost
 * mark degrades to today's answer (the hop's 401, unlabelled), never a crash.
 */
export function markUpstreamAuthRefusal(c: object, res: Response, hop: string): void {
  try {
    res.headers.set(UPSTREAM_AUTH_REFUSAL_HEADER, UPSTREAM_AUTH_REFUSAL_MARKER);
    refusalHops.set(c, hop);
  } catch {
    /* best-effort */
  }
}

/**
 * True when `res` is exactly the marked shape: OUR marker on the TERMINAL
 * envelope a hop's 401 leaves as. Both conjuncts are load-bearing — the
 * status keeps out any other answer that happens to carry the header, the
 * exact value keeps a foreign one inert.
 *
 * `replatform/v15` — main keeps the hop's 401 status and marks a 401 here;
 * this base remaps a terminal 401 to a 400 `invalid_request_error` envelope
 * before it leaves ComposedHandler (`isTerminalError` → `terminalOut`), so the
 * marker rides that 400 and the status conjunct names 400. The converted wire
 * (503 + retry-after) and the marker's value are main's.
 */
export function isUpstreamAuthRefusal(res: Response): boolean {
  return (
    res.status === 400 &&
    res.headers.get(UPSTREAM_AUTH_REFUSAL_HEADER) === UPSTREAM_AUTH_REFUSAL_MARKER
  );
}

/** The hop that answered 401 for this request, as the seat names it (its ledger `provider`). */
export function upstreamAuthRefusalHop(c: object): string | undefined {
  try {
    return refusalHops.get(c);
  } catch {
    return undefined;
  }
}

/**
 * Copy the marker across a rebuild that does not carry it natively — the
 * #229 carry pattern (`carryUpstreamErrorMarker`'s sibling, same site: the
 * OpenAI ingress's error translation). `from` is always a response our own
 * pipeline built. No marker on `from` → `to` returned untouched. Never throws.
 */
export function carryUpstreamAuthRefusal(from: Response, to: Response): Response {
  try {
    if (!isUpstreamAuthRefusal(from) || isUpstreamAuthRefusal(to)) return to;
    const headers = new Headers(to.headers);
    headers.set(UPSTREAM_AUTH_REFUSAL_HEADER, UPSTREAM_AUTH_REFUSAL_MARKER);
    return new Response(to.body, {
      status: to.status,
      statusText: to.statusText,
      headers,
    });
  } catch {
    return to;
  }
}

/**
 * The 503's message. Names the model, WHY this seat answered locally and WHICH
 * local hop refused — and deliberately NOT the hop's own sentence: that prose
 * is the confusion itself ("User not found." reads as the caller's key), it
 * may speak budget vocabulary a relayed answer must never carry, and its
 * durable record already exists (upstream-errors.log, the usage ledger).
 * `hop` absent names no hop rather than inventing one.
 */
export function relayLocalAuthRefusalMessage(
  model: string,
  mode: RelayLocalMode,
  hop: string | undefined
): string {
  return `Relay seat answered "${model}" locally because ${relayLocalWhy(mode)}, and its local hop ${hop ?? "an upstream hop"} refused this seat's own credential (HTTP 401). Retry shortly and the hub will serve it.`;
}
