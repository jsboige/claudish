/**
 * #1839 — a request that carries `x-claudish-no-failover: 1` is served by its
 * nominal or refused, never substituted.
 *
 * Measured on the hub 2026-12-21: of ten calls a strict client made on
 * `gc@glm-5.4`, nine were answered by a cascade step — the first by the one-shot
 * overload walk after a plain 1302, the rest by the wall's diversion once the
 * plan answered its five-hour wall. The client refuses a substituted answer on
 * principle, so it discarded all nine: about 354k output tokens produced for
 * nothing, each after minutes of waiting. For such a client a refusal in a
 * second is worth more than an answer it cannot keep.
 *
 * The header is the client's renunciation, for ONE request, of every model
 * substitution the budget failover performs — nothing else:
 *  - the one-shot overload walk (#299-B / #781): the nominal's own refusal is
 *    returned as it answered;
 *  - the walk hold (#2075): a held step is a substitution too, so an opted-out
 *    request never reads the hold (main's #2085 guard, carried by this port);
 *  - a wall- or config-armed diversion (`resolveFailoverTarget`): the nominal
 *    is called; when its bucket is WALLED the request is refused on the spot by
 *    `noFailoverRefusalResponse` — no upstream call, no cascade step;
 *  - no state is written for it: no arm, no step mark, no dwell pin, no notice
 *    record — a request that will not ride the cascade does not shape it (the
 *    #412 keyless contract).
 * What it does NOT renounce: the transport's own retry ladder and the nominal's
 * overload patience (the request waits for ITS model as any request does), the
 * `FallbackHandler` provider swap, the `CLAUDISH_NO_ANTHROPIC` backstop and the
 * native vision fallback. Those are separate concerns (#1839: out of scope).
 *
 * Who may send it: whoever passes the auth gate. It forgoes a spend on the
 * sender's own behalf and changes nothing for any other request, so it carries
 * no privilege of its own.
 *
 * Deliberately a leaf module with NO env var (the #1213 / admission-freeze
 * rule): every CLAUDE/CLAUDISH_* name the code reads must also reach the
 * containers. This is not one. A relay copies the inbound request headers to
 * the hub (`forwardToUpstream`, relay.ts), so the header crossing a sidecar
 * needs no relay change, and a process that has never heard of it ignores it.
 *
 * It never reaches a provider. On this base the native lane forwards an
 * ALLOWLIST of the headers Claude Code itself sends and excludes every
 * `x-claudish-*` name on top of it (`requestHeadersToForward`,
 * anthropic-forward.ts), and a composed lane builds its outbound headers from
 * the provider's own `getHeaders()` plus the two attribution headers
 * (`clientAttributionHeaders`) and sweeps the prefix before the call
 * (`stripProxyOwnHeaders`, #282). Pinned in proxy-server-no-failover-route.test.ts
 * and native-passthrough-strip.test.ts.
 */
import type { Context } from "hono";
import { wrapAnthropicError } from "./anthropic-error.js";

export const NO_FAILOVER_HEADER = "x-claudish-no-failover";
export const NO_FAILOVER_MARKER = "1";

/**
 * True when the request opted out of model substitution, by the exact value.
 * Absent, empty or another spelling is not an opt-out: a foreign value stays
 * inert, the way it does for the #1239 probe header and the #1213 marker.
 */
export function isNoFailoverRequest(c: Context): boolean {
  return (c.req.header(NO_FAILOVER_HEADER) ?? "").trim() === NO_FAILOVER_MARKER;
}

/** The refusal's status. Never 402: `isQuotaExhaustion` arms on that status
 * alone, whatever the body says. */
export const NO_FAILOVER_REFUSAL_STATUS = 429;

/** Response header of a locally refused request — `wall`: the nominal's bucket
 * is walled and the request was answered without calling any model. A refusal
 * the NOMINAL itself answered carries none: that response is its own, untouched. */
export const NO_FAILOVER_REFUSAL_HEADER = "x-claudish-no-failover-refusal";

/**
 * The labeled body of a local refusal. It states the fact and renounces the
 * substitution; it is never an instruction ("notices state facts").
 *
 * Wording is load-bearing: `isQuotaExhaustion(429, body)` must stay false, or
 * a reader of the client ladder would take the proxy's own refusal for a wall
 * of the plan and act on it. So the sentence names neither a quota, a credit, a
 * balance, a week, a usage or plan limit, nor exhaustion — and it carries no
 * bucket or plan NAME, only the model the client itself asked for. Pinned in
 * proxy-server-no-failover-route.test.ts against the real classifier.
 */
export function noFailoverRefusalText(model: string): string {
  return (
    `[No-failover refusal] This request carries ${NO_FAILOVER_HEADER}: ${NO_FAILOVER_MARKER}, so no other model ` +
    `may answer it. Its own model (${model}) is walled right now, and the request is refused here: ` +
    "no model was called and no cascade step was tried (#1839)."
  );
}

/** The local refusal: the proxy's error envelope, a labeled body, no upstream
 * call behind it. Never throws. */
export function noFailoverRefusalResponse(model: string): Response {
  return new Response(
    JSON.stringify(
      wrapAnthropicError(
        NO_FAILOVER_REFUSAL_STATUS,
        noFailoverRefusalText(model),
        "rate_limit_error"
      )
    ),
    {
      status: NO_FAILOVER_REFUSAL_STATUS,
      headers: {
        "Content-Type": "application/json",
        [NO_FAILOVER_REFUSAL_HEADER]: "wall",
      },
    }
  );
}
