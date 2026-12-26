/**
 * FallbackHandler — tries multiple providers in priority order.
 *
 * When the primary provider fails with a retryable error (auth, not found),
 * it falls through to the next provider in the chain.
 *
 * Used for auto-routed models (no explicit provider@ prefix) where multiple
 * providers might serve the same model. Priority order:
 *   LiteLLM → Subscription (Zen) → Native API → OpenRouter
 */

import type { Context } from "hono";
import { log, logStderr } from "../logger.js";
import { getShortestPrefix } from "../providers/provider-definitions.js";
import { redactForClient } from "../redact.js";
import { ComposedHandler, getRecoveryHint } from "./composed-handler.js";
import { extractUpstreamStatus } from "./shared/anthropic-error.js";
import { authVerdict } from "./shared/auth-failure.js";
import { abortedResponse, callAborted } from "./shared/call-context.js";
import { isClientGoneResponse } from "./shared/client-gone.js";
import {
  clearElectedAlternative,
  markElectedAlternative,
} from "./shared/elected-alternative.js";
import { decideHopFailure } from "./shared/hop-decision.js";
import { hasQuotaExhaustionWording } from "./shared/quota-exhaustion.js";
import { isClaudishConnectionVerdict } from "./shared/recovery-marker.js";
import { isSubscriptionProvider } from "./shared/remote-provider-types.js";
import {
  cascadeStepBusyWaitMs,
  markCascadeStepAttempt,
  readStepBusyWaitMs,
  readStepSkip,
  stepSkipDisabled,
} from "./shared/step-skip.js";
import type { ModelHandler } from "./types.js";

// Moved to `hop-decision.ts`, which the probe shares; re-exported for the
// existing importers and tests.
export {
  isProvider,
  isRejectedCredentialAnswer,
  isRetryableError,
} from "./shared/hop-decision.js";

export interface FallbackCandidate {
  /** Human-readable provider name for logging */
  name: string;
  /**
   * The claudish provider uid (`kimi-coding`), when the caller knows it. `name`
   * is a DISPLAY name, so a billing question asked of it answers for nobody:
   * `isSubscriptionProvider("Kimi Coding")` is false.
   */
  provider?: string;
  /** The handler to try */
  handler: ModelHandler;
}

export interface FallbackHandlerOptions {
  /** Clock for the #1982 primary-retry period (tests inject; production = Date.now). */
  now?: () => number;
}

export class FallbackHandler implements ModelHandler {
  private candidates: FallbackCandidate[];
  /** Index of the last provider that successfully handled a request. */
  private lastSuccessIndex = 0;
  /** Clock reading when that preference was last taken (#1982 expiry anchor). */
  private lastSuccessAt = 0;
  private readonly now: () => number;

  constructor(candidates: FallbackCandidate[], opts: FallbackHandlerOptions = {}) {
    this.candidates = candidates;
    this.now = opts.now ?? Date.now;
  }

  // INVARIANT: Each candidate handler (ComposedHandler) must NOT mutate the Hono
  // Context `c` (e.g., c.header()) before returning a non-ok Response. Currently
  // ComposedHandler only calls c.header() in the success path (after response.ok),
  // so passing the same `c` to multiple handlers is safe. If ComposedHandler ever
  // changes to set headers before checking response.ok, this would need revisiting.
  async handle(c: Context, payload: any): Promise<Response> {
    const errors: Array<{ provider: string; status: number; message: string }> = [];
    // #1989 — the preference this request found on arrival. The success block
    // below writes the preference only while that is still the stored one.
    const prefAtStart = this.lastSuccessIndex;
    const startIndex = this.resolveStartIndex();
    // #1984 — THE PROBE (#1982): this request found the preference on another
    // candidate and the period over, so it starts at the first one.
    const probing = startIndex === 0 && prefAtStart !== 0;
    // The candidates this request asks, in order: the chain from `startIndex`,
    // around once. A probe that resumes (below) has its order replaced.
    let order = walkOrder(startIndex, this.candidates.length);
    // The candidate a probe resumed at, when it did. Its success writes nothing.
    let resumedAt: number | undefined;
    // The first candidate whose credential was rejected. The chain moves past
    // it like any retryable failure; this is kept because its message (log in
    // again, renew the key) is the one a user can act on, so an exhausted chain
    // still shows it.
    let firstRejection: { name: string; response: Response; body: string } | undefined;
    // #1973 — the plain route (local engine → GLM → DeepSeek) bounds a
    // NON-LAST candidate's concurrency wait exactly like a #431 cascade step:
    // the request-scoped budget below arms the bounded wait inside
    // ComposedHandler, whose bounded-busy 529 carries the `busy` skip header.
    // Without the budget the candidate waits in an unbounded FIFO (the turn
    // hangs); with it a full candidate yields at the bound and the route
    // tries the next. The LAST candidate keeps today's unbounded FIFO.
    //
    // NOTE: `markStepSkipEligible` is deliberately NOT set here (#1979
    // review). Its single reader is the z.ai 1302 patience gate: armed on the
    // plain route, a provider's rate limit would skip its patience and come
    // back as a busy skip — advancing on a 1302 the way the queue's own expiry
    // does. The grain is about an endpoint at its own maxConcurrency; the
    // provider's refusal keeps its own path.
    const skipOn = !stepSkipDisabled();
    const busyWaitMs = skipOn ? readStepBusyWaitMs() : 0;
    // Preserve whatever an outer caller (the cascade loop) marked on this
    // context so the finally below restores it rather than clobbering it —
    // and so the LAST attempt keeps that outer bound (a bare-name cascade step
    // still waits its 2 s bound there, not an unbounded FIFO).
    const outerBudget = cascadeStepBusyWaitMs(c as unknown as object);
    // #1973 pin 4: once the route has advanced PAST a busy candidate, the
    // candidate that ends up serving did so on an overflow minute — it must
    // NOT become the sticky preference. Crediting it would silently leave the
    // local engine for good, which is exactly the bug this lot exists to kill.
    let busyAdvanced = false;
    // Candidates this request passed because their bounded wait expired — named
    // in the combined error so a diagnosis does not read "All 1 providers
    // failed" with no trace of the one that was merely full.
    const busySkipped: string[] = [];
    // #1984 — candidates the probe judged UNREACHABLE and resumed past. Named
    // in a combined answer for the same reason: the verdict is not pushed to
    // `errors` (see the resume), so a probe that resumes and then fails would
    // read "All 1 providers failed" with no trace of the first at all.
    const unreachablePassed: string[] = [];

    try {
      for (let attempt = 0; attempt < this.candidates.length; attempt++) {
        const idx = order[attempt];
        const { name, handler, provider } = this.candidates[idx];
        const isLast = attempt === this.candidates.length - 1;
        // #1984 — THE PROBE's attempt on the FIRST candidate, named once: the
        // mark just below and the resume further down must read the same
        // attempt.
        const probingFirst = probing && idx === 0;
        // An internal call whose deadline passed (call-context.ts) never reaches
        // another hop. Never true for a request from Claude Code.
        if (callAborted(c)) return abortedResponse();

        // Arm the bounded wait ONLY on a non-last attempt. `0` (the kill
        // switch, or CLAUDISH_FAILOVER_STEP_BUSY_WAIT_MS=0) is "no bound" — the
        // unbounded FIFO. On the LAST attempt restore the outer caller's bound
        // (`outerBudget ?? 0`) rather than clearing it: this route may itself
        // be a non-last cascade step, whose 2 s bound must not vanish here.
        if (!isLast && busyWaitMs > 0) {
          markCascadeStepAttempt(c as unknown as object, busyWaitMs);
        } else {
          markCascadeStepAttempt(c as unknown as object, outerBudget ?? 0);
        }

        // #1984 — the probe's attempt on the first candidate has an ELECTED
        // ALTERNATIVE: the preferred candidate, serving every other request of
        // the period, at which this request resumes the moment the first one
        // answers "cannot be reached" (below). ComposedHandler reads the mark
        // and answers that verdict at once instead of holding the attempt in
        // the tier-1 ladder (225 s at the default — `elected-alternative.ts`).
        // Re-read every iteration, and this one attempt's alone: the resumed
        // candidate, and every one after it, keep their own ladder.
        if (probingFirst) markElectedAlternative(c as unknown as object);
        else clearElectedAlternative(c as unknown as object);

        try {
          // If previous attempts failed, signal the winning handler to include fallback metadata
          // in its own stats event. This avoids a duplicate stats event with incomplete data.
          if (errors.length > 0 && handler instanceof ComposedHandler) {
            try {
              handler.setFallbackMeta(
                this.candidates.map((c) => c.name),
                errors.length
              );
            } catch {
              // Stats must never crash claudish
            }
          }

          const response = await handler.handle(c, payload);
          // The caller stopped waiting while this hop ran: its answer goes back
          // as it is, before any retry decision or stderr line.
          if (callAborted(c)) return response;

          // #1209 (2/2): the client left — the marked answer is a NON-state. No
          // candidate "served", so none is credited and no retry is spent on a
          // client that will never read it.
          if (isClientGoneResponse(response)) return response;

          // #1973 — the bounded busy wait expired on a NON-LAST candidate.
          // This is NOT a failure and NOT a success: nothing was served, so
          // the candidate is not credited (lastSuccessIndex stays put — the
          // pin that keeps the route on the local engine) and nothing is
          // pushed to `errors`. Advance past it; the 529 and its skip header
          // never reach the client.
          //
          // ONLY the queue's own expiry qualifies: a `busy` skip whose detail
          // carries the `wait=<n>ms` token `buildBusySkipResponse` writes. A
          // provider's concurrency refusal (z.ai 1302) and the #654
          // endpoint-budget synth also wear `busy` but carry no such token —
          // they keep today's path.
          if (!isLast && skipOn) {
            const skip = readStepSkip(response);
            const waited = skip?.reason === "busy" ? queueExpiryWaitText(skip.detail) : null;
            if (waited !== null) {
              logStderr(
                `[Fallback] ${name} busy (wait=${waited}) — advancing to the next candidate (#1973)`
              );
              busyAdvanced = true;
              busySkipped.push(name);
              continue;
            }
          }

          // Success — cache the working provider index and return immediately.
          // #1973 pin 4: NOT when we got here by advancing past a busy
          // candidate — the sticky preference stays on the local engine, so
          // the next request tries it first again.
          if (response.ok) {
            // #1989 — the preference is a compare-and-set. A request that was
            // already in flight when another one moved the preference (a probe
            // putting it back on the first) carries older news: without this
            // condition its success lands after that move and undoes it for
            // one more period. So a success writes the preference only while
            // the request still holds the preference it found on arrival.
            // ONE exception — the FIRST candidate served: that is the latest
            // news about the candidate the route wants, whoever asks next.
            // #1984 — nor by a probe RESUMED at the preferred candidate (see
            // the resume below): it is there only because the first candidate
            // cannot be reached, which is no news. The preference stays and the
            // period, restarted at the take, is not re-anchored.
            if (
              !busyAdvanced &&
              idx !== resumedAt &&
              (idx === 0 || prefAtStart === this.lastSuccessIndex)
            ) {
              // #1982 — the period is anchored when the preference is TAKEN (or
              // moves to another candidate), never renewed by every later success
              // on the already-preferred candidate: under steady traffic that
              // would extend it forever and the route would never return to its
              // first candidate.
              if (idx !== 0 && startIndex !== idx) this.lastSuccessAt = this.now();
              this.lastSuccessIndex = idx;
            }
            if (errors.length > 0) {
              logStderr(`[Fallback] ${name} succeeded after ${errors.length} failed attempt(s)`);
              // Update status bar to show the actual provider used
              if (handler instanceof ComposedHandler) {
                handler.getTokenTracker()?.setProviderDisplayName(name);
              }
            }
            return response;
          }

          // #1984 — the probe met claudish's own verdict that the FIRST candidate
          // cannot be reached (`isClaudishConnectionVerdict`: the 503 hold or
          // the 400 `connection_error`). That verdict never advances a chain — a
          // network fault must not walk a subscription user onto metered billing
          // (`recovery-marker.ts`) — so `decideHopFailure` stops every request
          // there, and stopped this one too: once per period a client received
          // a terminal answer while the preferred candidate was serving.
          //
          // The probe has its answer — the first candidate is still down — and
          // the request resumes at the PREFERRED candidate. It was already
          // elected: every other request of the period starts there, so no
          // provider is engaged that the period had not engaged already. From
          // there the walk is the usual one, minus the first candidate, which
          // this request has just judged. Nothing is pushed to `errors`: the
          // verdict is not folded into a combined answer
          // (`exhaustedChainStatus`); it is said once, here.
          //
          // It arrives at once: the attempt carried the elected-alternative
          // mark (the loop head), so the tier-1 ladder let it through.
          if (probingFirst && isClaudishConnectionVerdict(response.headers)) {
            const preferredName = this.candidates[prefAtStart]?.name ?? `#${prefAtStart}`;
            // One countable line per probe resumed; the tag is what is grepped
            // for (`docs/reference/budget-failover.md`).
            logStderr(
              `[Fallback] ${name} cannot be reached — resuming at ${preferredName}, ` +
                "the preference stays (#1984)"
            );
            unreachablePassed.push(name);
            order = [
              idx,
              ...walkOrder(prefAtStart, this.candidates.length).filter((i) => i !== idx),
            ];
            resumedAt = prefAtStart;
            continue;
          }

          // Clone before reading body so we can still return the original if needed.
          // Read BEFORE the decision, also for a recovery hold, a stream failure and
          // a credential verdict: all three are claudish's own small JSON bodies,
          // and each is still returned verbatim below.
          const errorBody = await response.clone().text();

          // ONE decision, shared with the probe (`hop-decision.ts`, which carries
          // the reasons for its order). Each reason maps onto exactly the branch
          // this handler has always taken for it.
          const decision = decideHopFailure({
            kind: "response",
            status: response.status,
            headers: response.headers,
            body: errorBody,
            name,
          });

          switch (decision.reason) {
            // ── THE RECOVERY MARKER ─────────────────────────────────────────────
            //
            // A recovery-exhaustion 503 is OUR status, not an upstream one. It says
            // "claudish held this request for its whole deadline, could not reach
            // the host, and a surface is painting that fact" — so it must leave
            // this handler UNTOUCHED, for two separate reasons:
            //
            //   1. It is not a reason to advance the chain. During a network outage
            //      the next candidate is unreachable for the same reason, so the
            //      chain would burn every candidate — and per the standing CLAUDE.md
            //      invariant, advancing off a SUBSCRIPTION_PROVIDERS candidate onto
            //      a metered one quotes the user a real per-token price for a fault
            //      that had nothing to do with any provider.
            //   2. It must not be FOLDED into a combined error either. Below,
            //      `formatCombinedError` emits `exhaustedChainStatus(errors)`, which
            //      returns 503 only if EVERY accumulated error is transient — so one
            //      earlier auth/404 failure would turn our 503 into a terminal 400,
            //      Claude Code would never re-POST, and tier 2 would never begin.
            //
            // Returning it verbatim answers both at once.
            case "recovery-hold":
              logStderr(
                `[Fallback] ${name} is unreachable and claudish is still retrying it — ` +
                  "holding the chain here rather than switching providers mid-outage."
              );
              return response;

            // ── THE STREAM-FAILURE MARKER, SAME REASONS ─────────────────────────
            //
            // A non-streamed turn whose stream ended on an SSE `error` (the provider
            // answered 200, then the stream failed) is answered by the JSON collector
            // with an error response. In streaming mode the same failure never comes
            // back through here as an error, so neither may this one: it is not the
            // provider's verdict on the request. Neither advanced past nor folded.
            case "stream-failure":
              return response;

            // A CREDENTIAL VERDICT leaves this handler untouched too, for the
            // recovery hold's second reason: folded into `formatCombinedError`, a
            // transient 503 behind an earlier candidate's 404 became a terminal 400,
            // so Claude Code stopped instead of retrying the same hop, and the
            // verdict header was dropped. A terminal verdict keeps its exact message
            // and `upstream_status` the same way (`auth-failure.ts`).
            case "credential-hold":
              if (errors.length > 0) {
                const verdict = authVerdict(response.headers);
                logStderr(
                  `[Fallback] ${name}: credential ${verdict === "terminal" ? "rejected" : "temporarily unavailable"} — stopping the chain here.`
                );
              }
              return response;

            // A TERMINAL verdict (an expired, wrong or revoked key or login) moves
            // to the next hop on every tier, metered included (project owner,
            // 2026-10-21 for subscriptions, 2026-11-12 for metered native APIs and
            // gateways): a dead key must not block the chain, and a metered key
            // the user configured is consent to be billed by it. The move is
            // announced, once per provider and status.
            case "credential-rejected": {
              errors.push({ provider: name, status: response.status, message: errorBody });
              if (!firstRejection) firstRejection = { name, response, body: errorBody };
              if (!isLast) {
                const next = this.candidates[order[attempt + 1]];
                announceCredentialRejection({ name, provider }, response.status, errorBody, next);
              }
              continue;
            }

            // Non-retryable error (rate limit, server error, bad format) — stop trying
            case "non-retryable":
              if (errors.length > 0) {
                // We had previous fallback attempts; show combined error
                errors.push({ provider: name, status: response.status, message: errorBody });
                return this.formatCombinedError(
                  c,
                  errors,
                  payload.model,
                  firstRejection,
                  busySkipped
                );
              }
              // First and only attempt — return original response as-is
              return response;
          }

          // Retryable (auth/not-found) — log and try next provider
          errors.push({ provider: name, status: response.status, message: errorBody });
          if (!isLast) {
            // A spent allowance or balance is said out loud with BOTH hops'
            // billing: the user did not choose the move (claudish assembled the
            // chain), and a move from a subscription onto a metered hop changes
            // their cost model. Each side's billing is read from its provider, so
            // a metered hop is never called a subscription and a subscription is
            // never called per-token. Wording, not status — same reason as the
            // retryability check: by here a terminal 429 has been remapped to 400,
            // so a status-gated test would advance SILENTLY and lose the notice.
            if (hasQuotaExhaustionWording(errorBody)) {
              const next = this.candidates[order[attempt + 1]];
              announceSpentAllowance({ name, provider }, response.status, errorBody, next);
            } else {
              logStderr(
                `[Fallback] ${name} failed (HTTP ${response.status}), trying next provider...`
              );
            }
          }
        } catch (err: any) {
          if (callAborted(c)) return abortedResponse();
          // A thrown hop advances (`decideHopFailure({kind: "thrown"})`), as it
          // always has; the probe judges a thrown hop by the same rule.
          if (decideHopFailure({ kind: "thrown" }).action === "advance") {
            errors.push({
              provider: name,
              status: 0,
              message: redactForClient(String(err?.message)),
            });
            if (!isLast) {
              logStderr(`[Fallback] ${name} error: ${err.message}, trying next provider...`);
            }
          }
        }
      }
    } finally {
      // Restore the outer caller's budget (or clear ours): a request-scoped
      // budget left behind would bound a later NOMINAL/LAST attempt with this
      // route's step value — exactly the leak the cascade loop's own finally
      // exists to prevent.
      markCascadeStepAttempt(c as unknown as object, outerBudget ?? 0);
      // #1984 — and take our mark off. A probe that is WON, or a request that
      // returns from inside the marked attempt, leaves the loop with the mark
      // still set; a later handler sharing this Context must not inherit an
      // elected alternative of ours. No other route sets this mark.
      clearElectedAlternative(c as unknown as object);
    }

    // The rejected credential was the only failure (a chain whose other hops
    // were never reached): answered as a chain of one would be, with its own
    // message, status and verdict.
    if (firstRejection && errors.length === 1) return firstRejection.response;

    // All providers failed. A probe that resumed past an unreachable first
    // candidate names it here: the verdict stays out of `errors`, where it
    // would be read as a failure of the chain (`exhaustedChainStatus`).
    return this.formatCombinedError(
      c,
      errors,
      payload.model,
      firstRejection,
      busySkipped,
      unreachablePassed
    );
  }

  /**
   * #1982 — which candidate this request starts at.
   *
   * A preference for a candidate other than the first is a detour taken after
   * a failure, not a new route: it expires `CLAUDISH_ROUTE_PRIMARY_RETRY_MS`
   * after it was taken, and the request that finds it expired starts at the
   * FIRST candidate again. When that one fails with a failure the chain
   * advances on, `handle()` advances as usual and the successor's success
   * takes a fresh preference for one more period. ONE failure does not advance
   * on this base: claudish's own verdict that the first candidate cannot be
   * reached (`isClaudishConnectionVerdict`). The probe request then resumes at
   * the preferred candidate and writes nothing (`handle()`, #1984).
   * `0` keeps today's behaviour: the preference never expires.
   *
   * That return is a PROBE, taken by ONE request per period. The stored
   * preference is left where it is and the period restarts here, so a request
   * arriving while the probe is in flight starts at the preferred candidate
   * instead of paying, with every other request, a first candidate that is
   * full or hangs. What the probe's own outcome moves is its WIN: the first
   * candidate serving puts the preference back on the first. A probe the first
   * candidate does not win writes nothing ITSELF: a full first candidate
   * (#1973) and an unreachable one (#1984) leave the preference where it is.
   * What may move it after that is the rest of the walk, exactly as for any
   * request — a first candidate that failed, or the preferred one an
   * unreachable probe resumed at, hands the preference to whichever candidate
   * then serves (C4). Other requests keep moving the preference while a probe
   * is in flight, and the win still wins over them (#1989 — see the success
   * block).
   */
  private resolveStartIndex(): number {
    const preferred = this.lastSuccessIndex;
    if (preferred === 0) return 0;
    const retryMs = readRoutePrimaryRetryMs();
    if (retryMs <= 0 || this.now() - this.lastSuccessAt < retryMs) return preferred;
    const preferredName = this.candidates[preferred]?.name ?? `#${preferred}`;
    const primaryName = this.candidates[0]?.name ?? "#0";
    logStderr(
      `[Fallback] returning to ${primaryName} first — preference for ${preferredName} expired after ${retryMs}ms (#1982)`
    );
    this.lastSuccessAt = this.now();
    return 0;
  }

  /**
   * The combined answer of an exhausted chain. When a subscription's
   * credential was rejected on the way, its message leads: the later hops'
   * failures (a missing key, a model they do not carry) are not what the user
   * can fix, and the per-attempt list clips each message at 200 characters,
   * which cut the `claudish login …` line off.
   *
   * `busySkipped` and `unreachablePassed` are NAMED, never counted: neither is
   * a failure of the chain, and neither may enter `errors` — the status is
   * read off that array (`exhaustedChainStatus`).
   */
  private formatCombinedError(
    c: Context,
    errors: Array<{ provider: string; status: number; message: string }>,
    modelName?: string,
    firstRejection?: { name: string; body: string },
    busySkipped: string[] = [],
    unreachablePassed: string[] = []
  ): Response {
    const summary = errors
      .map(
        (e) =>
          `  ${e.provider}: HTTP ${e.status || "ERR"} — ${truncate(parseErrorMessage(redactForClient(e.message)), 150)}`
      )
      .join("\n");

    const rejection = firstRejection
      ? ` First, ${firstRejection.name} rejected its credential: ${parseErrorMessage(redactForClient(firstRejection.body))}`
      : "";
    const busyNote =
      busySkipped.length > 0
        ? ` (skipped busy: ${busySkipped.join(", ")} — no concurrency slot within the bound, #1973)`
        : "";
    const unreachableNote =
      unreachablePassed.length > 0
        ? ` (unreachable: ${unreachablePassed.join(", ")} — cannot be reached; the route resumed past it, #1984)`
        : "";

    logStderr(
      `[Fallback] All ${errors.length} provider(s) failed for ${modelName || "model"}:\n${summary}` +
        (rejection ? `\n ${rejection.trim()}` : "") +
        (busySkipped.length > 0 ? `\n ${busyNote}` : "") +
        (unreachablePassed.length > 0 ? `\n ${unreachableNote}` : "")
    );

    return c.json(
      {
        error: {
          type: "all_providers_failed",
          message: `All ${errors.length} providers failed for model '${modelName || "unknown"}'${rejection ? `.${rejection}` : ""}${
            busySkipped.length > 0 ? ` (skipped busy: ${busySkipped.join(", ")})` : ""
          }${unreachableNote}`,
          attempts: errors.map((e) => ({
            provider: e.provider,
            status: e.status,
            error: truncate(parseErrorMessage(redactForClient(e.message)), 200),
          })),
        },
      },
      exhaustedChainStatus(errors) as any
    );
  }

  async shutdown(): Promise<void> {
    for (const { handler } of this.candidates) {
      if (typeof handler.shutdown === "function") {
        await handler.shutdown();
      }
    }
  }
}

/** `<provider uid>|<upstream status>` of every rejection already announced on stderr. */
const announcedRejections = new Set<string>();

/** Test seam: forget which credential rejections were announced. */
export function _resetCredentialRejectionNotices(): void {
  announcedRejections.clear();
}

/** The billing words for a hop the chain moves to; a hop of unknown billing reads metered. */
function hopBillingWords(provider: string | undefined): string {
  return provider && isSubscriptionProvider(provider)
    ? "subscription"
    : "metered, billed per token";
}

/**
 * Say that a subscription's credential was rejected and which hop the chain
 * moves to, and how that hop bills. The user did not choose the move (claudish
 * assembled the chain), and the next hop may bill per token, so it is said on
 * stderr, once per provider and upstream status per process; every occurrence
 * is written to the log. The provider message has already been redacted for
 * the client by `ComposedHandler`; it is redacted again here, and `logStderr`
 * redacts the request's signing values.
 */
export function announceCredentialRejection(
  rejected: { name: string; provider?: string },
  status: number,
  errorBody: string,
  next: { name: string; provider?: string }
): void {
  const upstreamStatus = (status === 400 ? extractUpstreamStatus(errorBody) : undefined) ?? status;
  const providerMessage = truncate(
    parseProviderMessage(redactForClient(errorBody)).replace(/\s+/g, " ").trim(),
    300
  );
  const hint = getRecoveryHint(
    upstreamStatus,
    errorBody,
    rejected.name,
    undefined,
    rejected.provider
  );
  const line =
    `${rejected.name} rejected its credential (${upstreamStatus}: ${providerMessage}) — ` +
    `moving to ${next.name} (${hopBillingWords(next.provider)}). ${hint}`;
  const key = `${rejected.provider ?? rejected.name}|${upstreamStatus}`;
  if (announcedRejections.has(key)) {
    log(`[Fallback] ${line}`);
    return;
  }
  announcedRejections.add(key);
  logStderr(line);
}

/**
 * Say that a hop's allowance or balance is spent and which hop the chain moves
 * to, naming how EACH side bills. The failing hop is a subscription (a spent
 * plan window) or metered (a prepaid balance, a key's quota); the next hop's
 * billing is read from its own provider. The hint names the failing provider's
 * own shortcut, so pinning it stops the chain there instead of switching.
 */
export function announceSpentAllowance(
  spent: { name: string; provider?: string },
  status: number,
  errorBody: string,
  next: { name: string; provider?: string }
): void {
  const upstreamStatus = (status === 400 ? extractUpstreamStatus(errorBody) : undefined) ?? status;
  const providerMessage = truncate(
    parseProviderMessage(redactForClient(errorBody)).replace(/\s+/g, " ").trim(),
    200
  );
  const shortcut = spent.provider ? getShortestPrefix(spent.provider) : "";
  const pin = shortcut
    ? ` Name the provider (${shortcut}@…) to stop here instead of switching.`
    : "";
  const spentBilling =
    spent.provider && isSubscriptionProvider(spent.provider) ? "subscription" : "metered";
  logStderr(
    `[Fallback] ${spent.name} (${spentBilling}) has no allowance or balance left ` +
      `(${upstreamStatus}: ${providerMessage}) — moving to ${next.name} (${hopBillingWords(next.provider)}).${pin}`
  );
}

/**
 * The status an EXHAUSTED chain reports — terminal 400, or transient 503.
 *
 * This used to be a flat 502, which reads to Claude Code as a retryable transport
 * fault: it shows "API error · Retrying · attempt N/10" and the turn ends with NO
 * visible text. A chain of ONE never took this path at all — the single candidate's
 * response is returned as-is, so a 400 reached the client and Claude Code rendered
 * the reason inline (`API Error: 400 Error from provider (Console Go): …`, captured
 * verbatim in a real session's output.log). Measured side by side against a stub
 * replaying that 400: single candidate → HTTP 400 with the message; two candidates
 * → HTTP 502 with no usable text.
 *
 * That gap did not matter much while chains were built only for interactive
 * bare-name routing. Pinned chains hand it to every spawned child, so the WORST
 * case of a `team` run would have become "the model reported nothing" instead of
 * "the model reported why". Reporting a reason is the whole value of the failure.
 *
 * The split follows the same doctrine as the stream-head sniffer: terminal faults
 * are 400 so the reason surfaces inline, and only genuinely transient ones get a
 * retryable status, because retrying is the actual remedy there. Every candidate
 * being rate-limited or overloaded IS transient — Claude Code's retry loop is
 * correct for it — while an exhausted chain of capability/auth/model errors is not
 * going to fix itself, and burying it behind ten silent retries is what the
 * 400-not-5xx rule exists to prevent.
 *
 * ── The remap has to be undone HERE too (#148) ──────────────────────────────
 *
 * The transient test reads `e.status`, and by the time a candidate's error lands
 * in this array `composed-handler` may already have rewritten that status to 400.
 * So the question "was every candidate transient?" was being asked of a number
 * that no longer says. `hasQuotaExhaustionWording` covered the common case by
 * accident — a spent plan says so in words that survive the remap — but a bare
 * `Too Many Requests`, or an upstream 503 remapped for some other reason, came out
 * as a terminal 400 and Claude Code rendered a dead end where a retry was the
 * actual remedy.
 *
 * This became reachable BECAUSE of the sibling fix in `isRetryableError`. Before
 * it, a remapped 429 with no quota wording stopped the chain at the first
 * candidate, so a full chain of them never reached this function at all. Making
 * the chain advance is what surfaced the second half of the same defect.
 *
 * Scoped to 429, 502, 503 and 504 deliberately: exactly the set treated as
 * transient for un-remapped statuses, so the rule stays independent of whether a
 * remap happened rather than gaining a new one. A remapped 401/403/402 stays terminal
 * and still surfaces inline, which is the whole point of the 400 doctrine.
 *
 * ── A RECOVERY 503 CAN NEVER REACH THIS FUNCTION, BY CONSTRUCTION ────────────
 *
 * This was the sharper half of the marker-header finding, and it is worth
 * stating where the trap is rather than where the fix is. If claudish's tier-1
 * exhaustion 503 were pushed into `errors`, one EARLIER candidate failing with
 * auth/404 would make `errors.every(isTransient)` false and this function would
 * answer a terminal **400** — Claude Code would render the reason inline and
 * never re-POST, so tier 2 would never begin and the feature would fail exactly
 * in the case it was built for (an auto-routed chain during an outage).
 *
 * Nothing here is fixed to prevent that, because the upstream guard already
 * makes it unreachable: `handle()` returns a marked response VERBATIM before
 * any `errors.push`, and the only other push is the `catch`, which takes a
 * thrown error rather than a Response. Widening `isTransient` to look for the
 * marker would therefore be dead code that reads like a live guarantee. What
 * pins it instead is a test that drives the real shape — candidate 1 failing
 * with a retryable auth error, candidate 2 answering the marked 503 — and
 * asserts the client receives 503 with the marker intact, never a combined 400.
 */
export function exhaustedChainStatus(
  errors: Array<{ provider: string; status: number; message: string }>
): number {
  if (errors.length === 0) return 400;
  // 502 and 504 joined 429/503 when `isRetryableError` began advancing on them:
  // a chain in which every hop was unavailable must still end retryable, as the
  // single 502 that used to be returned as-is did.
  const TRANSIENT = new Set([429, 502, 503, 504]);
  const isTransient = (e: { status: number; message: string }): boolean => {
    if (TRANSIENT.has(e.status)) return true;
    if (hasQuotaExhaustionWording(e.message)) return true;
    const upstream = e.status === 400 ? extractUpstreamStatus(e.message) : undefined;
    return upstream !== undefined && TRANSIENT.has(upstream);
  };
  return errors.every(isTransient) ? 503 : 400;
}

/**
 * The upstream's own words from a claudish error body (`provider_message`,
 * which carries no hint, provider name or status), else its message.
 */
function parseProviderMessage(body: string): string {
  try {
    const parsed = JSON.parse(body);
    if (typeof parsed?.error?.provider_message === "string" && parsed.error.provider_message) {
      return parsed.error.provider_message;
    }
  } catch {
    // Not JSON — fall through
  }
  return parseErrorMessage(body);
}

/** Extract a human-readable message from a JSON error body */
function parseErrorMessage(body: string): string {
  try {
    const parsed = JSON.parse(body);
    if (typeof parsed.error === "string") return parsed.error;
    if (typeof parsed.error?.message === "string") return parsed.error.message;
    if (typeof parsed.message === "string") return parsed.message;
  } catch {
    // Not JSON — return raw
  }
  return body;
}

/**
 * #1973 — the queue's OWN expiry, never a provider's refusal.
 *
 * Only the bounded concurrency wait expiring writes `wait=<n>ms` into the
 * `busy` skip detail (`ComposedHandler.buildBusySkipResponse`). A z.ai 1302
 * concurrency refusal (#679) and the #654 endpoint-budget synth also wear
 * `busy` but carry no such token (`code=1302`, `est=…`), and acting on those
 * would turn a provider's rate limit into a silent busy advance — the
 * regression the #1979 review measured. Returns the waited text (`"2000ms"`)
 * or null.
 */
function queueExpiryWaitText(detail: string | undefined): string | null {
  const match = detail ? /\bwait=(\d+)ms\b/.exec(detail) : null;
  return match ? `${match[1]}ms` : null;
}

/**
 * The order a request asks the candidates in: from `start` to the end of the
 * chain, then around from the first — each candidate once (#1984).
 */
function walkOrder(start: number, count: number): number[] {
  const order: number[] = [];
  for (let attempt = 0; attempt < count; attempt++) order.push((start + attempt) % count);
  return order;
}

export const ROUTE_PRIMARY_RETRY_DEFAULT_MS = 600_000;

/**
 * `CLAUDISH_ROUTE_PRIMARY_RETRY_MS` — how long a plain route's preference for
 * a candidate other than the first survives (#1982). Read per request.
 * Unset, empty (compose injects the name as `""`) or anything that is not all
 * digits → the 600000 ms default. `0` = today's behaviour: the preference
 * never expires. STRICT integer parse (`readStepBusyWaitMs` lesson: `"600s"`
 * is not 600 seconds).
 */
export function readRoutePrimaryRetryMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = (env.CLAUDISH_ROUTE_PRIMARY_RETRY_MS || "").trim();
  if (!/^\d+$/.test(raw)) return ROUTE_PRIMARY_RETRY_DEFAULT_MS;
  return Number.parseInt(raw, 10);
}

function truncate(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max)}...` : s;
}
