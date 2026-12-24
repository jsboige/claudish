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
    const startIndex = this.resolveStartIndex();

    for (let attempt = 0; attempt < this.candidates.length; attempt++) {
      const idx = (startIndex + attempt) % this.candidates.length;
      const { name, handler } = this.candidates[idx];
      const isLast = attempt === this.candidates.length - 1;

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

        // Success — cache the working provider index and return immediately
        if (response.ok) {
          // #1982 — the period is anchored when the preference is TAKEN (or
          // moves to another candidate), never renewed by every later success
          // on the already-preferred candidate: under steady traffic that
          // would extend it forever and the route would never return to its
          // first candidate.
          if (idx !== 0 && startIndex !== idx) this.lastSuccessAt = this.now();
          this.lastSuccessIndex = idx;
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
          logStderr(`[Fallback] ${name} failed (HTTP ${response.status}), trying next provider...`);
        }
      } catch (err: any) {
        errors.push({ provider: name, status: 0, message: err.message });
        if (!isLast) {
          logStderr(`[Fallback] ${name} error: ${err.message}, trying next provider...`);
        }
      }
    }

    // All providers failed
    return this.formatCombinedError(c, errors, payload.model);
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
    this.lastSuccessIndex = 0;
    return 0;
  }

  private formatCombinedError(
    c: Context,
    errors: Array<{ provider: string; status: number; message: string }>,
    modelName?: string
  ): Response {
    const summary = errors
      .map(
        (e) =>
          `  ${e.provider}: HTTP ${e.status || "ERR"} — ${truncate(parseErrorMessage(e.message), 150)}`
      )
      .join("\n");

    logStderr(
      `[Fallback] All ${errors.length} provider(s) failed for ${modelName || "model"}:\n${summary}`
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
          message: `All ${errors.length} providers failed for model '${modelName || "unknown"}'`,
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
