/**
 * Per-provider concurrency caps for BUILTIN providers — `providerConcurrency`
 * in `~/.claudish/config.json` (fork extension, #641 R3c: ported from main so
 * the hub's `glm-coding` cap survives the v14 landing).
 *
 * Parity with main, no more. Main's only reader is `glmProfile`, so the key is
 * read for `glm` and `glm-coding` alone. The hub config also carries a
 * `minimax-coding` entry; on main `anthropicCompatProfile` never reads the key,
 * so that entry is inert there and stays inert here — widening the read would
 * change the hub's MiniMax lane, a behaviour change that is the user's call,
 * not a port's.
 *
 * Why its own module: on this base a GLM transport is built at TWO sites —
 * `glmProfile.createHandler` (the profile serves what the catalog does NOT
 * route) and `transportFor` in `wire-handler.ts` (catalog-routed models, i.e.
 * the hub's live lane). `provider-profiles.ts` imports `wire-handler.ts`, so a
 * reader exported from the former and imported by the latter would close an
 * import cycle; both import this file instead, and one reader serves both —
 * a cap that reaches one site and not the other is the drift this seam exists
 * to make unwritable.
 *
 * The limiter itself is the transport's: `OpenAIProviderTransport` and
 * `AnthropicProviderTransport` build a `ConcurrencyLimiter` only when the value
 * is > 0 AND `LocalModelQueue.isEnabled()` (gate `CLAUDISH_LOCAL_QUEUE_ENABLED`,
 * open by default). Passing a cap never builds one on a gated-off process.
 */

import { loadConfig } from "../profile-config.js";

/** The only provider names main reads a cap for. */
const CAPPED_PROVIDERS: ReadonlySet<string> = new Set(["glm", "glm-coding"]);

/**
 * The configured in-flight cap for a BUILTIN provider, or `undefined` when
 * none applies. Only a finite number > 0 is a cap: absent, a string, 0, a
 * negative or a NaN all read as "no cap" — a malformed value must never reach
 * a limiter whose arithmetic it does not satisfy.
 */
export function providerConcurrencyCap(providerName: string): number | undefined {
  if (!CAPPED_PROVIDERS.has(providerName)) return undefined;
  let configured: unknown;
  try {
    configured = (loadConfig() as { providerConcurrency?: Record<string, unknown> })
      .providerConcurrency?.[providerName];
  } catch {
    return undefined; // an unreadable config builds no cap; loadConfig already warned
  }
  return typeof configured === "number" && Number.isFinite(configured) && configured > 0
    ? configured
    : undefined;
}
