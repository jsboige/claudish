/**
 * KimiModelDialect — Layer 2 dialect for Kimi (Moonshot / Kimi Coding).
 *
 * One measured model constraint today, and nothing else:
 *
 * - `k3.1-pro` REJECTS a disabled thinking mode. Kimi Coding answers HTTP 400
 *   `{"error":{"type":"invalid_request_error","message":"K3.1 Pro does not
 *   support disabled thinking mode. Please enable thinking and try again, or
 *   choose another model."}}` to any request carrying `thinking.type:"disabled"`.
 *   Measured on the hub's `upstream-errors.log` (#1551): 33 refusals between
 *   2026-12-02T23:26Z and 2026-12-07T20:17Z — and because `kc@k3.1-pro` is
 *   step 1 of the sonnet cascade, every one of those walks lost its rung (a 400
 *   is not quota-class, so the step is neither marked nor walled). The disabled
 *   value comes from the CLIENT, not from a claudish default: an OpenAI-SDK
 *   caller sending `enable_thinking:false` on `/v1/chat/completions` is mapped
 *   to `{type:"disabled"}` by the ingress (`openai-request-to-anthropic.ts`),
 *   and the anthropic-compatible Kimi wire then forwards it verbatim.
 *
 * Same class as the MiniMax M3.1-Flash guard (`minimax-model-dialect.ts`), same
 * shape: a MODEL constraint applied after everything else, gated to the
 * anthropic wire, per model — never a blanket rule for every Kimi id.
 *
 * v15 idiom (port of main's #1561): there is no `ctx.wireFormat` on the request
 * — the wire is a CONSTRUCTOR argument and the Anthropic-wire hook is
 * `applyAnthropicWireReasoning`, which `prepareRequest` calls only when
 * `isAnthropicWire()`. The guard therefore lives at the END of that hook, after
 * the base's catalog-driven rule: on the OpenAI wire the hook does not run at
 * all, exactly like main's `ctx?.wireFormat === "anthropic-sse"` gate.
 *
 * Why `enabled` here and `adaptive` there: MiniMax's own message names adaptive
 * ("requires adaptive thinking"), so its guard sends that. Kimi's names the
 * other mode ("Please enable thinking and try again"), so the rewrite sends the
 * canonical `enabled` block with a legal budget. Whether this endpoint would
 * honour `adaptive` is UNMEASURED — no budget-spending probe was run for this
 * grain, and `enabled`+budget is the shape Claude Code already sends on every
 * other thinking lane. Budget: the ingress's own default for
 * `enable_thinking:true` without an effort level (2_048), clamped under
 * `max_tokens` with the same legality rule the ingress applies
 * (>= 1024, < max_tokens). When no legal budget fits, the field is DROPPED:
 * the provider's default thinking applies instead of a guaranteed 400.
 */

import { log } from "../logger.js";
import { type AdapterResult, BaseAPIFormat, matchesModelFamily } from "./base-api-format.js";

/** An enabled-thinking block needs room to think: the ingress floor (`openai-request-to-anthropic.ts`). */
const MIN_THINKING_BUDGET = 1024;

/** The ingress's default budget for `enable_thinking:true` with no effort level. */
const DEFAULT_ENABLED_BUDGET = 2048;

/** The measured refusal is K3.1 Pro's; other Kimi ids keep the client's value until one is measured. */
const REJECTS_DISABLED_THINKING = /k3\.1/i;

export class KimiModelDialect extends BaseAPIFormat {
  /** No text-shape quirk on this lane: pass the chunk through untouched. */
  processTextContent(textContent: string, _accumulatedText: string): AdapterResult {
    return {
      cleanedText: textContent,
      extractedToolCalls: [],
      wasTransformed: false,
    };
  }

  /**
   * Anthropic wire only (the hook runs there and nowhere else). The base's
   * catalog-driven reasoning rule runs first; this floor runs LAST, so no rule
   * upstream of it can leave `disabled` on the wire for `k3.1-pro`.
   */
  protected override applyAnthropicWireReasoning(request: any, originalRequest: any): any {
    const prepared = super.applyAnthropicWireReasoning(request, originalRequest) ?? request;
    return this.applyKimiEnabledThinkingFloor(prepared);
  }

  private applyKimiEnabledThinkingFloor(request: any): any {
    if (
      REJECTS_DISABLED_THINKING.test(String(this.modelId ?? "")) &&
      request?.thinking?.type === "disabled"
    ) {
      const maxTokens = typeof request.max_tokens === "number" ? request.max_tokens : undefined;
      const ceiling = maxTokens === undefined ? DEFAULT_ENABLED_BUDGET : maxTokens - 1;
      const budget = Math.min(DEFAULT_ENABLED_BUDGET, ceiling);
      if (budget >= MIN_THINKING_BUDGET) {
        request.thinking = { type: "enabled", budget_tokens: budget };
        log(
          `[KimiModelDialect] k3.1-pro rejects thinking.type=disabled (400, #1551) — sending enabled with budget ${budget} instead (model ${this.modelId})`
        );
      } else {
        // Drop, never leave disabled: the transport serializes with
        // JSON.stringify, which omits `undefined` — the field is absent on the
        // wire and the provider's own default thinking applies.
        request.thinking = undefined;
        log(
          `[KimiModelDialect] k3.1-pro rejects thinking.type=disabled (400, #1551) — max_tokens ${maxTokens} leaves no legal budget, dropping the field so the provider default applies (model ${this.modelId})`
        );
      }
    }

    return request;
  }

  shouldHandle(modelId: string): boolean {
    // The Kimi FAMILY (so the dialect is the one place this quirk lives), the
    // rewrite itself stays per model above. `k3.1-pro` carries no "kimi" in its
    // resolved id, hence the explicit k3 branch.
    return matchesModelFamily(modelId, "kimi") || /(^|[/@])k3([.-]|$)/i.test(modelId);
  }

  getName(): string {
    return "KimiModelDialect";
  }
}
