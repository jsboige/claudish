/**
 * QwenModelDialect — Layer 2 dialect for Qwen (Alibaba) models.
 *
 * Handles Qwen-specific quirks:
 * - Strips special tokens from output
 * - Maps Claude Code's effort onto DashScope's OpenAI-compatible reasoning
 *   knob (`enable_thinking` + `thinking_budget`).
 * - Applies the operator's `CLAUDISH_QWEN_THINKING` on both wires.
 *
 * Qwen is reachable over TWO wires — DashScope's OpenAI-compatible API and Qwen
 * Plan's Anthropic-compatible endpoint (/apps/anthropic/v1/messages) — and they
 * do not share a reasoning knob. The Anthropic half is a property of the WIRE,
 * not of the Qwen family: the catalog-driven rule every dialect inherits lives
 * in BaseAPIFormat.applyAnthropicWireReasoning(). This dialect overrides that
 * hook for the operator policy only, and hands `passthrough` back to the base.
 * (Alibaba Token Plan serves glm-5.2 and deepseek-v4-* over the same endpoint, so a
 * Qwen-only implementation left those two emitting knobs that endpoint ignores.)
 *
 * `applyNativeReasoning` is not called at all on the Anthropic wire, so nothing
 * here needs to branch on `wireFormat`: the policy is read by each of the two
 * hooks, and each writes its own wire's spelling.
 *
 * WHERE THIS DIALECT RUNS on this base (#641 D4): a LOCAL Qwen model only
 * (`LocalModelAdapter` → `resolveModelDialect`, the name-picked factory). No
 * catalog connection is built with it (`ComposedHandler` picks a dialect a
 * profile names, or MiniMax's for that vendor, else the default), and step 5w
 * strips whatever a dialect emitted for reasoning anyway. A Qwen model on a
 * catalog connection reads the same switch at the wire:
 * `providers/operator-thinking.ts`.
 */

import { log } from "../logger.js";
import {
  type QwenForcedPolicy,
  qwenBudgetFits,
  qwenThinkingLabel,
  readQwenThinkingPolicy,
} from "../providers/qwen-thinking-policy.js";
import {
  type AdapterResult,
  BaseAPIFormat,
  MIN_THINKING_BUDGET,
  clampThinkingBudget,
  matchesModelFamily,
  outputCeilingOf,
} from "./base-api-format.js";

export {
  type QwenForcedPolicy,
  type QwenThinkingPolicy,
  readQwenThinkingPolicy,
} from "../providers/qwen-thinking-policy.js";

type ForcedPolicy = QwenForcedPolicy;

/**
 * The forced policy's decision for ONE request, before a wire spells it.
 *
 *   off    — reasoning off;
 *   capped — reasoning on, at no more than the operator's budget;
 *   least  — the operator asked for off on a model the catalog marks
 *            `mandatory`, which rejects the off-switch: the least thinking the
 *            wire can express is sent instead (the base's own rule for `none`).
 *
 * The budget form is all-or-nothing, as on `main` (`qwenBudgetFits`): a policy
 * fixed at 4096 would otherwise 400 every small request — title and classifier
 * utility calls, or a failover substitute receiving a compact request — and such
 * a request has no room for meaningful reasoning anyway.
 */
function forcedPolicyOutcome(
  policy: ForcedPolicy,
  mandatory: boolean,
  ceiling: number | undefined
): { kind: "off" } | { kind: "capped"; budget: number } | { kind: "least" } {
  if (policy.kind === "disabled") return mandatory ? { kind: "least" } : { kind: "off" };
  if (!qwenBudgetFits(policy.budget, ceiling)) {
    return mandatory ? { kind: "least" } : { kind: "off" };
  }
  return { kind: "capped", budget: policy.budget };
}

// Qwen special tokens that should be stripped from output
const QWEN_SPECIAL_TOKENS = [
  "<|im_start|>",
  "<|im_end|>",
  "<|endoftext|>",
  "<|end|>",
  "assistant\n", // Role marker that sometimes leaks
];

export class QwenModelDialect extends BaseAPIFormat {
  processTextContent(textContent: string, _accumulatedText: string): AdapterResult {
    // Strip Qwen special tokens that may leak through
    // This can happen when the model gets confused and outputs its chat template
    let cleanedText = textContent;
    for (const token of QWEN_SPECIAL_TOKENS) {
      cleanedText = cleanedText.replaceAll(token, "");
    }

    // Also handle partial tokens at chunk boundaries
    // e.g., "<|im_" at the end of one chunk and "start|>" at the beginning of next
    cleanedText = cleanedText.replace(/<\|[a-z_]*$/i, ""); // Partial at end
    cleanedText = cleanedText.replace(/^[a-z_]*\|>/i, ""); // Partial at start

    const wasTransformed = cleanedText !== textContent;
    if (wasTransformed && cleanedText.length === 0) {
      // Entire chunk was special tokens, skip it
      return {
        cleanedText: "",
        extractedToolCalls: [],
        wasTransformed: true,
      };
    }

    return {
      cleanedText,
      extractedToolCalls: [],
      wasTransformed,
    };
  }

  /** One line for a value nobody recognises: the operator sees the typo, not its cost. */
  private noteUnrecognized(unrecognized: string | null): void {
    if (unrecognized !== null) {
      log(
        `[QwenModelDialect] Unrecognized CLAUDISH_QWEN_THINKING='${unrecognized}', using 'disabled'`
      );
    }
  }

  /**
   * DashScope OpenAI-compatible wire: `enable_thinking` + `thinking_budget`.
   *
   * `CLAUDISH_QWEN_THINKING=disabled` and `budget:<n>` force the policy here;
   * `passthrough` (and only `passthrough`) is the effort-driven path below.
   *
   * This effort-driven path is deliberately left byte-identical, including the
   * `delete request.thinking` cleanup — on this wire a raw Anthropic `thinking`
   * object is meaningless and would double-send. It is also deliberately NOT
   * catalog-driven: DashScope accepts this pair for the whole Qwen family, it is
   * in production use today, and re-deriving it from catalog metadata would be
   * a behaviour change with no defect behind it.
   */
  protected override applyNativeReasoning(request: any, originalRequest: any): any {
    const read = readQwenThinkingPolicy();
    if (read.policy.kind !== "passthrough") {
      return this.forcePolicyOnOpenAiWire(request, originalRequest, read.policy, read.unrecognized);
    }

    const effort = this.resolveEffortLevel(originalRequest);
    if (!effort) return request;

    // Same rule as every other wire (BaseAPIFormat.meansReasoningOff): `minimal`
    // is the lowest rung where the catalog advertises one, and a model marked
    // `mandatory` is never sent `enable_thinking: false`. DashScope serves GLM
    // alongside Qwen on this wire, so the mandatory case is reachable here too.
    if (this.meansReasoningOff(effort, this.lookupReasoningCapability())) {
      request.enable_thinking = false;
      log(`[QwenModelDialect] effort ${effort} -> enable_thinking: false for ${this.modelId}`);
    } else {
      request.enable_thinking = true;
      const requested = this.effortToThinkingTokenBudget(effort);

      // DashScope validates the budget against the output ceiling in the SAME
      // request and rejects the pair outright:
      //
      //   400 [invalid_parameter_error] max_completion_tokens [32000] must be
      //       greater than thinking_budget [38912]
      //
      // The ladder's `xhigh` rung is 38912 while Claude Code's `max_tokens` is
      // routinely 32000 (and 4096 by default), so the two collide without any
      // user being able to reach either number. Clamping here rather than
      // lowering the ladder keeps the requested depth wherever the ceiling
      // affords it.
      const ceiling = outputCeilingOf(originalRequest, request);
      const budget = clampThinkingBudget(requested, ceiling);

      if (budget === "no-room") {
        // No legal budget fits and still leaves room to answer. Reasoning stays
        // ON — the effort asked for it — with the depth left to the model,
        // which is the only remaining payload this endpoint accepts.
        delete request.thinking_budget;
        log(
          `[QwenModelDialect] effort ${effort} -> enable_thinking: true, no thinking_budget (${requested} does not fit under ceiling ${ceiling}) for ${this.modelId}`
        );
      } else {
        if (budget !== undefined) {
          request.thinking_budget = budget;
        }
        log(
          `[QwenModelDialect] effort ${effort} -> enable_thinking: true, thinking_budget: ${budget ?? "(model max)"}${
            budget !== undefined && budget !== requested
              ? ` (clamped from ${requested} under ceiling ${ceiling})`
              : ""
          } for ${this.modelId}`
        );
      }
    }

    // Cleanup: remove raw thinking object so it doesn't double-send.
    if (originalRequest.thinking) delete request.thinking;

    // …and remove `reasoning_effort` for the same reason, one knob over.
    //
    // DashScope does not merely ignore the pair, it REJECTS it:
    //
    //   400 [invalid_parameter_error] 'reasoning_effort' and 'thinking_budget'
    //       cannot be set simultaneously
    //
    // Reported 2026-08-19 through Zen Go, which fronts Qwen and passes the
    // upstream verdict back verbatim. `reasoning_effort` is OpenAI's spelling of
    // the same intent this method has just expressed in DashScope's spelling, so
    // leaving it is a contradiction on the wire regardless of who set it — and it
    // costs the whole turn, not just the reasoning depth.
    //
    // GLMModelDialect already does this ("never leave a depth knob contradicting
    // the off-switch"); Qwen cleaned up `thinking` but not this one. Unconditional
    // rather than gated on `originalRequest`, because the field can arrive from
    // the OpenAI-shaped base format as well as from the caller.
    if (request.reasoning_effort !== undefined) delete request.reasoning_effort;

    return request;
  }

  /**
   * The forced policy on the OpenAI-compatible wire: `enable_thinking` +
   * `thinking_budget`, nothing else. The client's effort is not consulted — the
   * operator's switch is a cost decision, and it wins.
   */
  private forcePolicyOnOpenAiWire(
    request: any,
    originalRequest: any,
    policy: ForcedPolicy,
    unrecognized: string | null
  ): any {
    this.noteUnrecognized(unrecognized);
    const ceiling = outputCeilingOf(originalRequest, request);
    const outcome = forcedPolicyOutcome(
      policy,
      this.lookupReasoningCapability()?.mandatory === true,
      ceiling
    );
    const label = qwenThinkingLabel(policy, unrecognized);

    request.enable_thinking = outcome.kind !== "off";
    if (outcome.kind === "capped") {
      request.thinking_budget = outcome.budget;
    } else if (outcome.kind === "least") {
      // The least this wire can express: the floor, where the ceiling affords it.
      const floor = clampThinkingBudget(MIN_THINKING_BUDGET, ceiling);
      if (floor === undefined || floor === "no-room") delete request.thinking_budget;
      else request.thinking_budget = floor;
    } else {
      delete request.thinking_budget;
    }

    // A raw Anthropic `thinking` object is meaningless on this wire, and
    // `reasoning_effort` next to `thinking_budget` is the pair DashScope rejects.
    if (request.thinking !== undefined) delete request.thinking;
    if (request.reasoning_effort !== undefined) delete request.reasoning_effort;

    log(
      `[QwenModelDialect] CLAUDISH_QWEN_THINKING=${label} -> enable_thinking: ${request.enable_thinking}${
        request.thinking_budget !== undefined ? `, thinking_budget: ${request.thinking_budget}` : ""
      } for ${this.modelId}${
        outcome.kind === "least"
          ? " (the catalog marks this model mandatory: it is never sent the off-switch)"
          : policy.kind === "budget" && outcome.kind === "off"
            ? ` (max_tokens ${ceiling} leaves no room for budget ${policy.budget})`
            : ""
      }`
    );
    return request;
  }

  /**
   * Anthropic Messages wire (Alibaba's Token Plan, `qtoken@`): the same policy
   * in this wire's spelling — the native `thinking` object.
   *
   * Measured against the Token Plan on 2026-08-11 (`main`; the record is
   * `docs/reference/budget-failover.md` §`CLAUDISH_QWEN_THINKING`): the
   * OpenAI-side `enable_thinking: false` is silently ignored there (67 in /
   * 48 out, still emitting a thinking block), while `thinking:
   * {type: "disabled"}` works (31 in / 1 out on the same prompt). The two forms
   * are not interchangeable, which is why the forced forms are written here too
   * and not left to the native hook's spelling.
   *
   * `passthrough` is the base's catalog-driven rule, unchanged.
   */
  protected override applyAnthropicWireReasoning(request: any, originalRequest: any): any {
    const read = readQwenThinkingPolicy();
    if (read.policy.kind === "passthrough") {
      return super.applyAnthropicWireReasoning(request, originalRequest);
    }
    this.noteUnrecognized(read.unrecognized);
    const outcome = forcedPolicyOutcome(
      read.policy,
      this.lookupReasoningCapability()?.mandatory === true,
      outputCeilingOf(originalRequest, request)
    );

    if (outcome.kind === "off") request.thinking = { type: "disabled" };
    else if (outcome.kind === "capped") {
      request.thinking = { type: "enabled", budget_tokens: outcome.budget };
    } else {
      request.thinking = { type: "enabled" };
    }
    // A level beside the switch is a second spelling of the same depth.
    this.stripAnthropicEffortField(request);

    log(
      `[QwenModelDialect] CLAUDISH_QWEN_THINKING=${qwenThinkingLabel(read.policy, read.unrecognized)} -> thinking: ${JSON.stringify(request.thinking)} for ${this.modelId} (anthropic wire)`
    );
    return request;
  }

  shouldHandle(modelId: string): boolean {
    return matchesModelFamily(modelId, "qwen") || matchesModelFamily(modelId, "alibaba");
  }

  getName(): string {
    return "QwenModelDialect";
  }
}

// Backward-compatible alias
/** @deprecated Use QwenModelDialect */
export { QwenModelDialect as QwenAdapter };
