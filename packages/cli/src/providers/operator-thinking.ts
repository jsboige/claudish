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
  type QwenForcedPolicy,
  qwenBudgetFits,
  qwenThinkingLabel,
  readQwenThinkingPolicy,
} from "./qwen-thinking-policy.js";

/** The catalog vendors that have an operator switch. */
export type OperatorThinkingVendor = "qwen";

interface OperatorThinkingBase {
  vendor: OperatorThinkingVendor;
  /** How a log line names the value the operator wrote. */
  label: string;
  /** Why the request's decision differs from that value (a budget with no room). */
  why?: string;
  /** The value as written when nobody recognises it; it then means `off`. */
  unrecognized: string | null;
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
  | (OperatorThinkingBase & { kind: "budget"; budget: number });

/**
 * The operator switch for `connection` on this request, or undefined when none
 * applies: a model of a vendor without a switch, no connection (a local model —
 * the dialect is live there and reads the switch itself), or `passthrough`.
 *
 * `outputLimit` is the request's own output limit when it names one; undefined
 * is unconstrained.
 */
export function operatorThinkingFor(
  connection: Pick<ResolvedConnection, "vendor" | "profile"> | undefined,
  outputLimit: number | undefined,
  env: Record<string, string | undefined> = process.env
): OperatorThinking | undefined {
  if (connection?.vendor !== "qwen") return undefined;
  const read = readQwenThinkingPolicy(env);
  if (read.policy.kind === "passthrough") return undefined;

  const policy: QwenForcedPolicy = read.policy;
  const base: OperatorThinkingBase = {
    vendor: "qwen",
    label: qwenThinkingLabel(policy, read.unrecognized),
    unrecognized: read.unrecognized,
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
