/**
 * An operator's thinking switch on a MODEL VENDOR, read at step 5w (#641 D4).
 *
 * On this base the wire decides every reasoning field of a catalog connection,
 * after every adapter and dialect, and no Qwen dialect is in that composition
 * (`ComposedHandler` builds `QwenModelDialect` for no catalog connection; the
 * name-picked factory serves a local model only). So a switch that has to reach
 * Qwen traffic — `CLAUDISH_QWEN_THINKING`, which the fleet carries at
 * `budget:4096` — is read HERE, where the request is shaped, and it stands in
 * for the request's own ask:
 *
 *   disabled (the default: unset, empty, or a value nobody recognises)
 *          the request asks for reasoning off;
 *   budget:<n>
 *          the request asks for reasoning on, capped at <n> tokens — off for
 *          the one request whose output limit cannot hold the cap;
 *   passthrough
 *          nothing is built, and the wire reads the request as before.
 *
 * `CLAUDISH_MINIMAX_THINKING` is read at the same step for the same reason
 * (02/01): the MiniMax dialect IS in a catalog connection of vendor `minimax`
 * (`ComposedHandler`), but step 5w strips the `thinking` object it writes and
 * puts the wire's own decision there — so an operator's off that stops in the
 * dialect never reaches the upstream. What the wire publishes is used as it
 * stands (MiniMax's on/off toggle is a published field), and what it leaves
 * unpublished (the effort knob) is tried as a borrowed field:
 *
 *   disabled      the request asks for reasoning off. Where the catalog
 *                 publishes no `disable` for the model (M3.1-Flash, whose
 *                 floor is that data here, #585), the wire answers as for any
 *                 off it cannot write: on, at the least published effort;
 *   forced[:<n>]  the request asks for reasoning on. The wire writes its own
 *                 on switch for every MiniMax request already, so nothing is
 *                 added, and the budget has no field on this API (said);
 *   effort:<l>    the request asks for that depth — on the wire's published
 *                 ladder where it has one (Flash: `/output_config.effort` on
 *                 the Messages API), else as a borrowed field on the vendor's
 *                 own host, else not sent (said);
 *   default:<l>   the same, only when the request carries no effort of its own.
 *
 * Keyed on the catalog's vendor field for the model (data), never on a model
 * name: Qwen is what the catalog says it is, wherever it is served. A model of
 * another vendor on Alibaba's own host (the Token Plan serves GLM and DeepSeek
 * too) has no switch and is not touched.
 *
 * The wire spells the decision (`applyOperatorThinking` in `wire-request.ts`):
 * through what the connection publishes, everywhere; through the vendor's own
 * switch, tried as a borrowed field, only on the vendor's own host.
 */

import type { ResolvedConnection } from "./connection-resolver.js";
import {
  type MiniMaxEffortLevel,
  type MiniMaxThinkingPolicy,
  minimaxTakesEffortKnob,
  minimaxThinkingLabel,
  readMiniMaxThinkingPolicy,
} from "./minimax-thinking-policy.js";
import {
  type QwenForcedPolicy,
  qwenBudgetFits,
  qwenThinkingLabel,
  readQwenThinkingPolicy,
} from "./qwen-thinking-policy.js";

/** The catalog vendors that have an operator switch. */
export type OperatorThinkingVendor = "qwen" | "minimax";

interface OperatorThinkingBase {
  vendor: OperatorThinkingVendor;
  /** The environment variable the operator wrote. */
  switchName: string;
  /** How a log line names the value the operator wrote. */
  label: string;
  /** Why the request's decision differs from that value (a budget with no room). */
  why?: string;
  /** The value as written when nobody recognises it. */
  unrecognized: string | null;
  /** What an unrecognized value means for this vendor. */
  unrecognizedMeans: "disabled" | "passthrough";
  /**
   * The host speaks the vendor's own API — the route profile names the vendor
   * in `nativeModelProviders` (DashScope direct, the Token Plan, the Coding
   * Plan) — so a switch the catalog leaves unpublished for this model is TRIED
   * there as a borrowed field. A gateway's API is not the vendor's: nothing is
   * tried there, and the wire's own answer stands.
   */
  vendorOwn: boolean;
}

export type OperatorThinking =
  | (OperatorThinkingBase & { kind: "off" })
  | (OperatorThinkingBase & { kind: "budget"; budget: number })
  /**
   * Reasoning on, with no number to write: the wire's own on switch is the
   * spelling (MiniMax `forced`). The value still matters on the RESPONSE —
   * `MiniMaxModelDialect` opens its thinking filter under it.
   */
  | (OperatorThinkingBase & { kind: "on" })
  /** A depth, spelled where the API has the knob (MiniMax `effort`/`default`). */
  | (OperatorThinkingBase & { kind: "effort"; level: MiniMaxEffortLevel })
  /**
   * Nothing is decided for the request, and something must still be said: an
   * unrecognized value, or an off this model cannot take.
   */
  | (OperatorThinkingBase & { kind: "none" });

/**
 * A Qwen switch, as the wire spells it: an off, or a budget. The reader
 * (`operatorThinkingFor`) produces nothing else for that vendor — `none` says
 * an unrecognized value, `on` and `effort` are MiniMax's.
 */
export type QwenOperatorThinking = Extract<OperatorThinking, { kind: "off" | "budget" }>;

/**
 * The operator switch for `connection` on this request, or undefined when none
 * applies: a model of a vendor without a switch, no connection (a local model —
 * the dialect is live there and reads the switch itself), or `passthrough`.
 *
 * `outputLimit` is the request's own output limit when it names one; undefined
 * is unconstrained. `clientEffort` is the effort the request itself carries
 * (undefined: none) — `default:<level>` only fills an absent one.
 */
export function operatorThinkingFor(
  connection:
    | (Pick<ResolvedConnection, "vendor" | "profile"> &
        Partial<Pick<ResolvedConnection, "modelId" | "externalModelId">>)
    | undefined,
  outputLimit: number | undefined,
  env: Record<string, string | undefined> = process.env,
  clientEffort?: string
): OperatorThinking | undefined {
  if (connection?.vendor === "minimax") {
    return minimaxOperatorThinking(connection, env, clientEffort);
  }
  if (connection?.vendor !== "qwen") return undefined;
  const read = readQwenThinkingPolicy(env);
  if (read.policy.kind === "passthrough") return undefined;

  const policy: QwenForcedPolicy = read.policy;
  const base: OperatorThinkingBase = {
    vendor: "qwen",
    switchName: "CLAUDISH_QWEN_THINKING",
    label: qwenThinkingLabel(policy, read.unrecognized),
    unrecognized: read.unrecognized,
    unrecognizedMeans: "disabled",
    vendorOwn: (connection.profile.nativeModelProviders ?? []).includes("qwen"),
  };
  if (policy.kind === "disabled") return { ...base, kind: "off" };
  if (!qwenBudgetFits(policy.budget, outputLimit)) {
    return {
      ...base,
      kind: "off",
      why: `max_tokens ${outputLimit} leaves no room for budget ${policy.budget}`,
    };
  }
  return { ...base, kind: "budget", budget: policy.budget };
}

function minimaxOperatorThinking(
  connection: Pick<ResolvedConnection, "profile"> &
    Partial<Pick<ResolvedConnection, "modelId" | "externalModelId">>,
  env: Record<string, string | undefined>,
  clientEffort: string | undefined
): OperatorThinking | undefined {
  const read = readMiniMaxThinkingPolicy(env);
  const policy: MiniMaxThinkingPolicy = read.policy;
  const base: OperatorThinkingBase = {
    vendor: "minimax",
    switchName: "CLAUDISH_MINIMAX_THINKING",
    label: minimaxThinkingLabel(policy),
    unrecognized: read.unrecognized,
    unrecognizedMeans: "passthrough",
    vendorOwn: (connection.profile.nativeModelProviders ?? []).includes("minimax"),
  };
  // The model constraint, read on either id the catalog publishes (#585).
  const flash =
    minimaxTakesEffortKnob(connection.modelId) ||
    minimaxTakesEffortKnob(connection.externalModelId);

  // An unrecognized value is `passthrough` on `main` and here; it is still said.
  if (policy.kind === "passthrough") {
    return read.unrecognized === null ? undefined : { ...base, kind: "none" };
  }

  // `off` for every model, with no model name read here: M3.1-Flash's floor
  // (#585 — it answers 400/2013 to a `disabled`, `adaptive` is its minimum) is
  // DATA on this base. The catalog publishes no `disable` for Flash and
  // `adaptive` as its enable (generation of 2026-11-30), so the wire answers
  // the operator's off the way it answers any off it cannot write: on, at the
  // least published effort. Where the catalog publishes a `disable` (M3), the
  // wire writes it.
  if (policy.kind === "disabled") return { ...base, kind: "off" };

  if (policy.kind === "forced") {
    // The budget is kept in the label only: the MiniMax API documents no
    // budget field (`main` sends `budget_tokens` as an undocumented field).
    return { ...base, kind: "on" };
  }

  // The client's own effort is kept, byte-identical (#669).
  if (policy.kind === "default-effort" && clientEffort !== undefined) {
    return { ...base, kind: "none", why: "the request carries its own effort: kept" };
  }
  // The depth knob is documented for M3.1-Flash only (`main`'s rule). Where
  // the catalog publishes a ladder for another MiniMax model, the wire writes
  // that ladder for any request already, the switch included.
  if (!flash) {
    return {
      ...base,
      kind: "none",
      why: "the depth knob is documented for M3.1-Flash only: ignored for this model",
    };
  }
  return { ...base, kind: "effort", level: policy.level };
}
