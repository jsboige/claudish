/**
 * #1259 C — the notice for a request that the `CLAUDISH_NO_ANTHROPIC` backstop
 * rerouted to a budget model.
 *
 * WHAT. On a seat that forbids reaching api.anthropic.com, a native target the
 * local routing does not know is rerouted to the sonnet mapping and SERVED,
 * with a log line and nothing else. The client is told a model answered; it is
 * never told the model changed. That breaks the doctrine that every
 * substitution is announced — measured 28/11 on po-2028: 25 `nb-minimax`
 * requests answered by `glm-5.3`, 11 of them cut at `max_tokens` with 2–3
 * visible characters, and the harness filing content verdicts on answers no
 * requested model had produced.
 *
 * WHY IT IS NOT A FAILOVER NOTICE. The cascade's notices are keyed on a role,
 * a bucket and a served step — a wall, an armed cascade, a walk. This
 * substitution is none of those: no arm, no mark, no wall, no pin. It is
 * decided by the routing, on one request, for a model that is no rung of any
 * cascade; and the asked id often carries no role at all, so the notice
 * builders that key on a role never run for it.
 *
 * THE TEXT STATES FACTS ONLY (doctrine 2026-08-23): which model answered, in
 * place of what, and why — the seat routes nothing to Anthropic, so it answers
 * every request for that id the same way. It never says a plan is spent or a
 * failover is in progress — neither is true — and it says nothing about the
 * requested model anywhere else, which this seat cannot know.
 *
 * NOT DEDUPED, on purpose. The cascade's stream banner is one per session
 * because it is written for the MODEL to read from its own prior turn. This
 * notice labels an ANSWER for the client that reads it: an answer left
 * unlabelled is exactly the silent substitution measured above, so every
 * rerouted response carries it. Nothing accumulates in context — the history
 * strip below removes it from the next request.
 *
 * THE WORDS ARE LOAD-BEARING. `isQuotaExhaustion` matches a 429 body on
 * "quota", "credit", "balance", "weekly", "exhaust", and a 400/403/500 body on
 * "usage limit" and "upgrade your plan". The text carries none of them, so a
 * body that includes it is never read as a wall (pinned against the REAL
 * classifier — `native-substitute-notice.test.ts`).
 *
 * TWO CHANNELS, both keyed on the attempt that served:
 * - the HANDLER carries the substitution (`markNativeSubstitution` /
 *   `nativeSubstitutionOfHandler`): the backstop wraps the handler it returns,
 *   and the cascade loop — the one site that serves an attempt — reads it;
 * - the CONTEXT carries what actually served (`setNativeSubstitutionForNotices`
 *   / `nativeSubstitutionForNotices`): the loop writes it after the attempt
 *   answered, the routes read it to announce. A reroute whose attempt FAILED is
 *   never recorded, so a later cascade step that serves is not announced as a
 *   substitution that did not happen.
 *
 * THE HISTORY STRIP. On `/v1/messages` the notice rides the content, so it
 * enters the assistant turn. `stripServingNoticeSegments` removes it from the
 * history of the next request, like every serving banner (#747): a banner left
 * in history is an example the serving model imitates.
 *
 * This module is a LEAF (type imports only): `fork/failover.ts` imports the
 * strip, `handlers/shared/failover-stream-notice.ts` imports the record, and
 * neither may import the other through it.
 */

import type { ModelHandler } from "../types.js";

/** What the backstop substituted, as the notice names it. */
export interface NativeSubstitution {
  /** The id the CLIENT asked for — the native target that could not be served. */
  requested: string;
  /** The budget target that served the request instead. */
  served: string;
  /** The role whose nominal the substitute is — `modelMap.sonnet` for the
   *  backstop. Absent when the substitute is no role's nominal. */
  role?: string | null;
}

/** The opening of the notice — the strip's left anchor. */
export const NATIVE_SUBSTITUTION_NOTICE_HEAD = "[claudish] This request was served by ";

/** The close of the notice — the strip's right anchor. No apostrophe, no id:
 *  a model that re-types the notice (U+2019 for `'`, #747) still strips. */
export const NATIVE_SUBSTITUTION_NOTICE_TAIL =
  "This is a routing fact of this seat, not a budget failover: it says nothing about the requested model elsewhere.";

/** The notice. Facts only — no instruction, no claim about any plan. */
export function buildNativeSubstitutionNotice(sub: NativeSubstitution): string {
  const withWhat = sub.role
    ? `its ${sub.role} nominal (${sub.served})`
    : `a local substitute (${sub.served})`;
  return `${NATIVE_SUBSTITUTION_NOTICE_HEAD}${sub.served} instead of ${sub.requested}: this seat does not reach Anthropic models, so it answers requests for that id with ${withWhat}. ${NATIVE_SUBSTITUTION_NOTICE_TAIL}`;
}

// ─── the attempt's own record (the handler) ──────────────────────────────────

/** Substitution by HANDLER: one entry per reroute, so a handler the routing
 * caches for the substitute's own id is never read as a reroute. */
const substitutionsByHandler = new WeakMap<object, NativeSubstitution>();

/**
 * Tag the handler the backstop returns with the substitution it stands for.
 *
 * The tag is a Proxy, and TRANSPARENT on purpose: the capture's `handler=`
 * field (`handler.constructor.name`) and the `instanceof NativeHandler` tests
 * of the billing strip, the native pin and the keyless guard must read the
 * INNER handler exactly as they did before the tag existed. Every method is
 * bound to the inner object, so a class with private fields never sees the
 * Proxy as its receiver — every method but `constructor`: a bound class is
 * named "bound ClassName", which would have rewritten the capture's field
 * (measured by the unit pin, before the first commit).
 */
export function markNativeSubstitution(
  handler: ModelHandler,
  sub: NativeSubstitution
): ModelHandler {
  const tagged = new Proxy(handler, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target);
      if (prop === "constructor") return value;
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  substitutionsByHandler.set(tagged, sub);
  return tagged;
}

/** The substitution a handler was tagged with — undefined for every untagged handler. */
export function nativeSubstitutionOfHandler(handler: unknown): NativeSubstitution | undefined {
  if (typeof handler !== "object" || handler === null) return undefined;
  return substitutionsByHandler.get(handler);
}

// ─── what served (the Context) ───────────────────────────────────────────────

/** Keyed on the Hono Context (WeakMap — the entry dies with the request). */
const substitutionsByContext = new WeakMap<object, NativeSubstitution>();

/**
 * Write what the LATEST attempt of this request substituted. `undefined` clears:
 * the cascade loop calls it after every attempt it serves, so the entry always
 * describes the attempt whose response goes back — never an earlier one.
 */
export function setNativeSubstitutionForNotices(
  c: object,
  sub: NativeSubstitution | undefined
): void {
  try {
    if (sub) substitutionsByContext.set(c, sub);
    else substitutionsByContext.delete(c);
  } catch {
    /* best-effort: a lost entry degrades to the pre-#1259 silence, never a crash */
  }
}

/** Notice-side read: the substitution the attempt that answered this request made. */
export function nativeSubstitutionForNotices(c: object): NativeSubstitution | undefined {
  try {
    return substitutionsByContext.get(c);
  } catch {
    return undefined;
  }
}

// ─── the history strip (#747) ────────────────────────────────────────────────

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** The whole notice, from its opening to its close, whatever ids it names. */
const NATIVE_SUBSTITUTION_NOTICE_SEGMENT = new RegExp(
  `${escapeRegExp(NATIVE_SUBSTITUTION_NOTICE_HEAD)}[^\\n]*?${escapeRegExp(NATIVE_SUBSTITUTION_NOTICE_TAIL)}`,
  "g"
);

/**
 * Remove the notice from assistant text. Same contract as the cascade's
 * `stripServingNoticeSegments`: the segment goes, the model's own text around
 * it stays. Never throws.
 */
export function stripNativeSubstitutionNoticeSegments(text: string): string {
  try {
    return text.replace(NATIVE_SUBSTITUTION_NOTICE_SEGMENT, "");
  } catch {
    return text;
  }
}
