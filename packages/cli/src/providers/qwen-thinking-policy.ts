/**
 * `CLAUDISH_QWEN_THINKING` — the operator's cost switch on Qwen, ported from
 * `main` (#641 D4, 01/01).
 *
 * Qwen reasons by default, so an unset `thinking` is not neutral — it is
 * "think, at length". On a trivial prompt the reasoning/answer ratio measured
 * ~15:1 against the Token Plan, which deducts credits on OUTPUT. The switch
 * makes that a policy rather than an accident:
 *
 *   disabled    (default) — reasoning off, whatever effort the client asked for
 *   passthrough           — what the client asked for
 *   budget:<n>            — reasoning on, at no more than <n> tokens
 *
 * Unset, an EMPTY value (what compose injects on a seat that sets nothing),
 * `off`, `false` and an unrecognized value (logged) all mean `disabled` — the
 * opposite fallback from GLM's on `main`, where a typo leaves GLM thinking:
 * for a budget failover target, the wrong way round is the expensive one.
 * `client` and `default` mean `passthrough`.
 *
 * Read on EVERY request rather than cached: the fleet flips this during a
 * budget crunch, and a cached value would need a restart of a proxy that is,
 * at that exact moment, the thing keeping everyone working.
 *
 * The parser only. Two readers share it, because on this base a Qwen model is
 * served on two kinds of path, and each needs its own spelling of the switch:
 *
 * - step 5w (`ComposedHandler` → `applyOperatorThinking` in `wire-request.ts`)
 *   for every catalog connection: the wire has the last word there and no
 *   dialect is in the composition (`QwenModelDialect` is never built for one);
 * - `QwenModelDialect.prepareRequest` for a local Qwen model (`LocalModelAdapter`),
 *   the one path with no wire to shape the request.
 */

/** A policy the operator forces on every request, whatever the client asked for. */
export type QwenForcedPolicy = { kind: "disabled" } | { kind: "budget"; budget: number };

export type QwenThinkingPolicy = QwenForcedPolicy | { kind: "passthrough" };

export interface QwenThinkingRead {
  policy: QwenThinkingPolicy;
  /** The value as written, when it is one nobody recognises; the caller logs it. */
  unrecognized: string | null;
}

export function readQwenThinkingPolicy(
  env: Record<string, string | undefined> = process.env
): QwenThinkingRead {
  const raw = (env.CLAUDISH_QWEN_THINKING || "").trim().toLowerCase();
  if (!raw || raw === "disabled" || raw === "off" || raw === "false") {
    return { policy: { kind: "disabled" }, unrecognized: null };
  }
  if (raw === "passthrough" || raw === "client" || raw === "default") {
    return { policy: { kind: "passthrough" }, unrecognized: null };
  }
  const match = raw.match(/^budget:(\d+)$/);
  if (match) {
    const budget = Number.parseInt(match[1], 10);
    if (Number.isFinite(budget) && budget > 0) {
      return { policy: { kind: "budget", budget }, unrecognized: null };
    }
  }
  return { policy: { kind: "disabled" }, unrecognized: raw };
}

/**
 * DashScope rejects an output limit that is not strictly greater than
 * `thinking_budget` ("max_completion_tokens [N] must be greater than
 * thinking_budget [B]"). A budget fixed at 4096 would therefore 400 every
 * small request — title and classifier utility calls, or a failover substitute
 * receiving a compact request — so when the configured budget does not fit,
 * thinking is dropped for that one request rather than the request failed.
 * A missing limit is unconstrained (the common, large-request case).
 */
export function qwenBudgetFits(budget: number, outputLimit: number | undefined): boolean {
  return outputLimit === undefined || outputLimit > budget + 1;
}

/** The policy as a log line names it. */
export function qwenThinkingLabel(policy: QwenForcedPolicy, unrecognized: string | null): string {
  if (unrecognized !== null) return `${unrecognized} (unrecognized)`;
  return policy.kind === "budget" ? `budget:${policy.budget}` : policy.kind;
}
