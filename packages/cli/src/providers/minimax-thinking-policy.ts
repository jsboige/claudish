/**
 * `CLAUDISH_MINIMAX_THINKING` — the operator's thinking switch on MiniMax,
 * ported from `main` (#641 D4, 02/01).
 *
 * Unlike Qwen, MiniMax's default is `passthrough`: M3 does not reason without
 * a `thinking` request, so an unset value leaves the wire's own decision. The
 * switch makes the depth a policy rather than an accident:
 *
 *   passthrough (default) — nothing is decided by the operator
 *   disabled              — reasoning off, whatever the client asked for
 *   forced[:<n>]          — reasoning on for a client that did not ask; a
 *                           client that asked (enabled OR adaptive) keeps its
 *                           own setting
 *   effort:<level>        — M3.1-Flash's documented thinking-depth knob
 *                           (`output_config.effort`: low | medium | high |
 *                           xhigh | max). Flash defaults to MAX when the
 *                           field is absent, the dominant output-token driver
 *                           on the Flash lane (measured 2026-10-19 on `main`).
 *                           Ignored with a log line for other models.
 *   default:<level>       — the same knob, only when the client sent NO
 *                           effort of its own (#669).
 *
 * `client` and `default` mean `passthrough`; `off`, `false` mean `disabled`;
 * `enabled`, `on`, `true` mean `forced`. An unrecognized value means
 * `passthrough` and is returned for the caller to log — `main`'s fallback.
 * `forced:0` is unrecognized: a budget of zero is not a budget.
 *
 * Read on EVERY request rather than cached: the fleet flips this during a
 * budget crunch, and a cached value would need a restart of a proxy that is,
 * at that exact moment, the thing keeping everyone working.
 *
 * The parser only. Two readers share it, because on this base a MiniMax model
 * is served on two kinds of path, and each needs its own spelling:
 *
 * - step 5w (`ComposedHandler` → `applyOperatorThinking` in `wire-request.ts`)
 *   for every catalog connection: the wire has the last word on the `thinking`
 *   object there, so the operator's off is the wire's own published off switch
 *   and the effort is tried as a borrowed field on the vendor's own host;
 * - `MiniMaxModelDialect` for what the wire does not own: the emit filter and
 *   the inbound exemption of the #295/#324 chain (read on the response), and
 *   the whole request of a composition that has no known wire.
 */

/** M3.1-Flash thinking-depth levels (Anthropic-compat doc, `output_config.effort`). */
export const MINIMAX_EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const;
export type MiniMaxEffortLevel = (typeof MINIMAX_EFFORT_LEVELS)[number];

export type MiniMaxThinkingPolicy =
  | { kind: "passthrough" }
  | { kind: "disabled" }
  /** `budget` is null for a bare `forced`; `main`'s default there is 16000. */
  | { kind: "forced"; budget: number | null }
  | { kind: "effort"; level: MiniMaxEffortLevel }
  | { kind: "default-effort"; level: MiniMaxEffortLevel };

export interface MiniMaxThinkingRead {
  policy: MiniMaxThinkingPolicy;
  /** The value as written, when it is one nobody recognises; the caller logs it. */
  unrecognized: string | null;
}

const PASSTHROUGH: MiniMaxThinkingRead = { policy: { kind: "passthrough" }, unrecognized: null };

export function readMiniMaxThinkingPolicy(
  env: Record<string, string | undefined> = process.env
): MiniMaxThinkingRead {
  const raw = (env.CLAUDISH_MINIMAX_THINKING || "").trim().toLowerCase();
  if (!raw || raw === "passthrough" || raw === "client" || raw === "default") return PASSTHROUGH;
  if (raw === "disabled" || raw === "off" || raw === "false") {
    return { policy: { kind: "disabled" }, unrecognized: null };
  }
  const levels = MINIMAX_EFFORT_LEVELS.join("|");
  let match = raw.match(new RegExp(`^effort:(${levels})$`));
  if (match) {
    return {
      policy: { kind: "effort", level: match[1] as MiniMaxEffortLevel },
      unrecognized: null,
    };
  }
  match = raw.match(new RegExp(`^default:(${levels})$`));
  if (match) {
    return {
      policy: { kind: "default-effort", level: match[1] as MiniMaxEffortLevel },
      unrecognized: null,
    };
  }
  match = raw.match(/^forced:(\d+)$/);
  if (match) {
    const budget = Number.parseInt(match[1], 10);
    if (Number.isFinite(budget) && budget > 0) {
      return { policy: { kind: "forced", budget }, unrecognized: null };
    }
  } else if (raw === "forced" || raw === "enabled" || raw === "on" || raw === "true") {
    return { policy: { kind: "forced", budget: null }, unrecognized: null };
  }
  return { policy: { kind: "passthrough" }, unrecognized: raw };
}

/** The policy as a log line names it. */
export function minimaxThinkingLabel(policy: MiniMaxThinkingPolicy): string {
  switch (policy.kind) {
    case "forced":
      return policy.budget === null ? "forced" : `forced:${policy.budget}`;
    case "effort":
      return `effort:${policy.level}`;
    case "default-effort":
      return `default:${policy.level}`;
    default:
      return policy.kind;
  }
}

/**
 * The models the effort knob is documented for. MiniMax's M3.1-Flash reads
 * `output_config.effort`; M3 does not document the field, so sending it there
 * is noise at best. Same test as `main` (`/m3\.1/i` on the model id).
 */
export function minimaxTakesEffortKnob(model: string | undefined): boolean {
  return /m3\.1/i.test(String(model ?? ""));
}
