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
import { logStderr } from "../logger.js";
import { ComposedHandler } from "./composed-handler.js";
import { wrapAnthropicError } from "./shared/anthropic-error.js";
import { isClientGoneResponse } from "./shared/client-gone.js";
import {
  cascadeStepBusyWaitMs,
  markCascadeStepAttempt,
  readStepBusyWaitMs,
  readStepSkip,
  stepSkipDisabled,
} from "./shared/step-skip.js";
import type { ModelHandler } from "./types.js";

export interface FallbackCandidate {
  /** Human-readable provider name for logging */
  name: string;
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
    // #1973 — the plain route (local engine → GLM → DeepSeek) bounds a
    // NON-LAST candidate's concurrency wait exactly like a #431 cascade step:
    // the request-scoped budget below arms the bounded wait inside
    // ComposedHandler, whose bounded-busy 529 carries the `busy` skip header.
    // Without the budget the candidate waits in an unbounded FIFO (the turn
    // hangs); with it a full candidate yields at the bound and the route
    // tries the next. The LAST candidate keeps today's unbounded FIFO.
    //
    // NOTE: `markStepSkipEligible` is deliberately NOT set here (#1979
    // review). Its single reader is the z.ai 1302 patience gate
    // (composed-handler.ts l.1870): armed on the plain route, a provider's
    // rate limit would skip its ~5 min patience and come back as a busy skip —
    // advancing on a 1302 the way the queue's own expiry does. The grain is
    // about an endpoint at its own maxConcurrency; the provider's refusal
    // keeps its own path.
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

    try {
      for (let attempt = 0; attempt < this.candidates.length; attempt++) {
        const idx = (startIndex + attempt) % this.candidates.length;
        const { name, handler } = this.candidates[idx];
        const isLast = attempt === this.candidates.length - 1;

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
          // they keep today's path (the 1302 keeps its patient backoff).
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
          // candidate — the sticky preference stays where it was, so the route
          // does not leave the local engine for good on an overflow minute.
          if (response.ok) {
            // #1989 — the preference is a compare-and-set. A request that was
            // already in flight when another one moved the preference (a probe
            // putting it back on the first) carries older news: without this
            // condition its success lands after that move and undoes it for
            // one more period. So a success writes the preference only while
            // the request still holds the preference it found on arrival.
            // ONE exception — the FIRST candidate served: that is the latest
            // news about the candidate the route wants, whoever asks next.
            if (!busyAdvanced && (idx === 0 || prefAtStart === this.lastSuccessIndex)) {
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

          // Clone before reading body so we can still return the original if needed
          const errorBody = await response.clone().text();

          // Non-retryable error (rate limit, server error, bad format) — stop trying
          if (!isRetryableError(response.status, errorBody)) {
            if (errors.length > 0) {
              // We had previous fallback attempts; show combined error
              errors.push({ provider: name, status: response.status, message: errorBody });
              return this.formatCombinedError(c, errors, payload.model);
            }
            // First and only attempt — return original response as-is
            return response;
          }

          // Retryable (auth/not-found) — log and try next provider
          errors.push({ provider: name, status: response.status, message: errorBody });
          if (!isLast) {
            logStderr(
              `[Fallback] ${name} failed (HTTP ${response.status}), trying next provider...`
            );
          }
        } catch (err: any) {
          errors.push({ provider: name, status: 0, message: err.message });
          if (!isLast) {
            logStderr(`[Fallback] ${name} error: ${err.message}, trying next provider...`);
          }
        }
      }
    } finally {
      // Restore the outer caller's budget (or clear ours): a request-scoped
      // budget left behind would bound a later NOMINAL/LAST attempt with this
      // route's step value — exactly the leak the cascade loop's own finally
      // exists to prevent.
      markCascadeStepAttempt(c as unknown as object, outerBudget ?? 0);
    }

    // All providers failed
    return this.formatCombinedError(c, errors, payload.model, busySkipped);
  }

  /**
   * #1982 — which candidate this request starts at.
   *
   * A preference for a candidate other than the first is a detour taken after
   * a failure, not a new route: it expires `CLAUDISH_ROUTE_PRIMARY_RETRY_MS`
   * after it was taken, and the request that finds it expired starts at the
   * FIRST candidate again. If that one fails, `handle()` advances as usual and
   * the successor's success takes a fresh preference for one more period.
   * `0` keeps today's behaviour: the preference never expires.
   *
   * That return is a PROBE, taken by ONE request per period. The stored
   * preference is left where it is and the period restarts here, so a request
   * arriving while the probe is in flight starts at the preferred candidate
   * instead of paying, with every other request, a first candidate that is
   * full or hangs. What the probe's own outcome moves is its WIN: the first
   * candidate serving puts it back on the first. A probe the first candidate
   * does not win leaves the preference where it is by that outcome — a busy
   * first candidate (#1973) leaves it for the restarted period, and a first
   * candidate that failed leaves the rest of the walk to move it, like any
   * request's. A request already in flight when the probe is won does not
   * move it back (#1989 — see the success block).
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

  private formatCombinedError(
    c: Context,
    errors: Array<{ provider: string; status: number; message: string }>,
    modelName?: string,
    busySkipped: string[] = []
  ): Response {
    const summary = errors
      .map(
        (e) =>
          `  ${e.provider}: HTTP ${e.status || "ERR"} — ${truncate(parseErrorMessage(e.message), 150)}`
      )
      .join("\n");

    logStderr(
      `[Fallback] All ${errors.length} provider(s) failed for ${modelName || "model"}:\n${summary}${
        busySkipped.length > 0
          ? `\n  (skipped busy: ${busySkipped.join(", ")} — no concurrency slot within the bound, #1973)`
          : ""
      }`
    );

    // Every candidate was unreachable: that is the user's network (or DNS/VPN),
    // not a provider fault, and it is the case where the message matters MOST.
    // A 502 would be retried by Claude Code as overloaded_error and bury the one
    // actionable sentence behind the retry banner, so re-surface the first
    // host's connection error as a 400 connection_error — same status and type
    // the single-candidate path already returns verbatim.
    const allConnectionErrors = errors.every((e) =>
      e.message.toLowerCase().includes('"connection_error"')
    );
    if (allConnectionErrors) {
      const firstMessage = parseErrorMessage(errors[0].message);
      const message =
        errors.length === 1
          ? firstMessage
          : `Cannot reach any of the ${errors.length} provider hosts for model '${modelName || "unknown"}'. ${firstMessage}`;
      return c.json(wrapAnthropicError(400, message, "connection_error"), 400 as any);
    }

    return c.json(
      {
        error: {
          type: "all_providers_failed",
          message: `All ${errors.length} providers failed for model '${modelName || "unknown"}'${
            busySkipped.length > 0 ? ` (skipped busy: ${busySkipped.join(", ")})` : ""
          }`,
          attempts: errors.map((e) => ({
            provider: e.provider,
            status: e.status,
            error: truncate(parseErrorMessage(e.message), 200),
          })),
        },
      },
      502 as any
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

/**
 * #1973 — the queue's OWN expiry, never a provider's refusal.
 *
 * Only the bounded concurrency wait expiring writes `wait=<n>ms` into the
 * `busy` skip detail (`ComposedHandler.buildBusySkipResponse`). A z.ai 1302
 * concurrency refusal (#679) and the #654 endpoint-budget synth also wear
 * `busy` but carry no such token (`code=1302`, `est=…`), and acting on those
 * would turn a provider's rate limit into a silent advance — the regression
 * the #1979 review measured. Returns the waited text (`"2000ms"`) or null.
 */
function queueExpiryWaitText(detail: string | undefined): string | null {
  const match = detail ? /\bwait=(\d+)ms\b/.exec(detail) : null;
  return match ? `${match[1]}ms` : null;
}

/**
 * Determine if an HTTP error is retryable (should try next provider).
 * Auth errors, billing errors, rate limits, and model-not-found errors
 * warrant trying a different provider. True server errors (500 without
 * billing context) do NOT — they'd likely fail on any provider.
 */
function isRetryableError(status: number, errorBody: string): boolean {
  // Auth errors — different provider might have valid credentials
  if (status === 401 || status === 403) return true;

  // Payment required — billing/credit issue specific to this provider
  if (status === 402) return true;

  // Not found — model doesn't exist on this provider
  if (status === 404) return true;

  // Rate limited — per-provider limit, a different provider may have capacity
  // 529 overloaded — provider-wide overload, the next provider may not be hit.
  // Both are retryable → advance to the next candidate (no-op in single-candidate
  // no-fallback mode, where this handler isn't constructed at all).
  if (status === 429 || status === 529) return true;

  const lower = errorBody.toLowerCase();

  // Unprocessable (422) — some providers (OpenRouter) use this for model unavailability
  if (status === 422) {
    if (
      lower.includes("not available") ||
      lower.includes("model not found") ||
      lower.includes("not supported")
    ) {
      return true;
    }
  }

  // A connection failure is retryable ACROSS providers: this handler's
  // candidates are different providers by construction, hence different hosts,
  // and a DNS failure or a refused port on one says nothing about the
  // reachability of another. ComposedHandler surfaces these as a 400 carrying
  // the `connection_error` type (never as a throw, which used to reach the
  // catch below); without this the chain would stop on exactly the class of
  // failure a fallback chain exists for. When the last candidate fails too,
  // formatCombinedError re-surfaces it as a 400 connection_error rather than a
  // 502 that Claude Code would retry as overloaded_error.
  if (lower.includes('"connection_error"')) return true;

  // Bad request — only retryable if it's a model-not-found variant
  if (status === 400) {
    if (
      lower.includes("model not found") ||
      lower.includes("not registered") ||
      lower.includes("does not exist") ||
      lower.includes("unknown model") ||
      lower.includes("unsupported model") ||
      lower.includes("no healthy deployment")
    ) {
      return true;
    }
  }

  // Server errors (500) — only retryable if it's a billing/credit issue
  // (some providers misuse 500 for account-level problems)
  if (status === 500) {
    if (
      lower.includes("insufficient balance") ||
      lower.includes("insufficient credit") ||
      lower.includes("quota exceeded") ||
      lower.includes("billing")
    ) {
      return true;
    }
  }

  return false;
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

function truncate(s: string, max: number): string {
  return s.length > max ? s.slice(0, max) + "..." : s;
}
