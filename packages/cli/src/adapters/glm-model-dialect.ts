/**
 * GLMModelDialect — Layer 2 dialect for Zhipu AI GLM models.
 *
 * Handles GLM-specific quirks:
 * - Context window sizes per model variant (sourced from model-catalog.ts)
 * - Reasoning knob driven by the catalog: `control: "toggle"` → the
 *   `thinking:{type}` switch, `control: "effort"` (GLM-5.2 only, today) → the
 *   switch plus a clamped `reasoning_effort`. Pre-4.5 SKUs (glm-4, glm-4-plus,
 *   chatglm-*) reject `thinking` entirely → strip.
 * - A client's explicit `thinking: {type: "disabled"}` beats an explicit effort
 *   (`resolveEffortLevel`, #641 D4) — the rule ported of `main`'s
 *   `CLAUDISH_GLM_THINKING`, whose environment variable is NOT ported.
 * - Vision support detection (sourced from model-catalog.ts)
 */

import { log } from "../logger.js";
import {
  type AdapterResult,
  BaseAPIFormat,
  type EffortLevel,
  matchesModelFamily,
} from "./base-api-format.js";
import { type ReasoningCapability, lookupModel } from "./model-catalog.js";

// CLAUDISH_GLM54_EFFORT pins the `reasoning_effort` GLM 5.4 receives on the
// OpenAI wire, VERBATIM. Re-read per request, like the policy above.
//
// Probe of record (2026-11-28, gc@ Coding Plan, glm-5.4, stream:false, the
// response's usage.completion_tokens_details.reasoning_tokens, n=4-7 per cell):
//   no field / "max" / "high"  → same distribution (easy ~400-600, hard ~1 700-6 100)
//   "medium"                   → easy ~100-320, hard ~1 000-1 550 (one call at 6 064:
//                                a tier, not a cap)
//   "low"                      → easy ~25-50,   hard ~600-2 200
//   {"type":"disabled"}        → same as "low" (5.4 converts disabled to low)
//   "bogus-level"              → same as no field (the endpoint validates nothing)
// So "high" is the default tier on 5.4, and the earlier medium → "high"
// mapping (a doc reading) reduced nothing. Unset / "off" = no pin.
const GLM54_EFFORTS = new Set(["max", "high", "medium", "low"]);
function readGlm54Effort(): string | null {
  const raw = (process.env.CLAUDISH_GLM54_EFFORT || "").trim().toLowerCase();
  if (!raw || raw === "off" || raw === "none" || raw === "passthrough") return null;
  if (GLM54_EFFORTS.has(raw)) return raw;
  log(`[GLMModelDialect] Unrecognized CLAUDISH_GLM54_EFFORT='${raw}', no effort pin`);
  return null;
}

export class GLMModelDialect extends BaseAPIFormat {
  processTextContent(textContent: string, _accumulatedText: string): AdapterResult {
    return {
      cleanedText: textContent,
      extractedToolCalls: [],
      wasTransformed: false,
    };
  }

  /**
   * An explicit `thinking: {type: "disabled"}` beats an explicit effort (#641
   * D4, 01/01). This is what is ported of `main`'s `CLAUDISH_GLM_THINKING`:
   * the RULE, not the environment variable — this base resolves GLM from the
   * client's ask and the catalog, and reads no policy env.
   *
   * The base reads `output_config.effort` and `thinking.budget_tokens`, never
   * `thinking.type`. So a client asking GLM not to reason was overridden
   * whenever it also sent an effort, and with no effort got NO `thinking`
   * field at all — which on the OpenAI wire means GLM reasons by default
   * (measured 2026-08-20 against the Coding Plan: 37 output tokens with no
   * field, 3 with `disabled`; `docs/reference/budget-failover.md`). Both cases
   * are the client's ask lost.
   *
   * Here the ask reads as effort `none`, and every rule that already governs
   * `none` governs it: the off-switch where the model has one, the lowest rung
   * of a ladder where it does not, and never a `disabled` on a model the
   * catalog marks `mandatory` (Z.AI answers that with `400 code 1210`). One
   * override serves both wires, since the base's Anthropic-wire rule and this
   * dialect's native one both start from `resolveEffortLevel`.
   *
   * `--effort` keeps precedence, as in the base: a pinned level is the
   * operator's, and it wins over anything the request carries.
   */
  protected override resolveEffortLevel(originalRequest: any): EffortLevel | undefined {
    if (!this.pinnedEffort && originalRequest?.thinking?.type === "disabled") return "none";
    return super.resolveEffortLevel(originalRequest);
  }

  /**
   * GLM's OWN (Zhipu OpenAI-compatible) reasoning knob. This IS the path taken
   * by `glm@` AND by `gc@` (GLM Coding Plan): both map to glmProfile, i.e.
   * OpenAIProviderTransport + OpenAIAPIFormat — `gc@` just points at
   * /api/coding/paas/v4/chat/completions. Easy to get wrong, because `gc@` and
   * `zai@` both serve Z.AI GLM models; they differ in the WIRE, not the vendor.
   *
   * Not called on the Anthropic wire, which is `zai@` (z-ai →
   * anthropicCompatProfile, /api/anthropic/v1/messages) and `qtoken@glm-5.2` (Qwen
   * Plan, also anthropicCompatProfile, serves GLM alongside Qwen). There
   * BaseAPIFormat.applyAnthropicWireReasoning() takes over.
   *
   * ## Why this is catalog-driven and not a name test
   *
   * The switch's measured behaviour on this wire (main's probe of record):
   *   thinking absent            → 200, out 37, reasoning 131 chars (thinks by default)
   *   {"type":"enabled"}         → 200, out 41, reasoning 148 chars
   *   {"type":"disabled"}        → 200, out  3, reasoning   0 chars — the switch works
   *   enabled + budget_tokens    → 200, tolerated and ignored on GLM 5.3
   *                                (this does not test GLM 5.4 reasoning_effort)
   *
   * This used to gate the toggle on `/glm-4\.[56]/`, which was correct when
   * GLM-4.6 was the newest GLM and silently wrong from GLM-4.7 onward: every
   * later model failed the test, so its `thinking` object was STRIPPED and no
   * knob was sent at all. Measured on `gc@glm-5.2` before the fix — every one
   * of none/minimal/low/high/max produced an empty payload, which means the
   * user could not turn thinking off and could not ask for less of it; the
   * model simply ran at its own default (Max for 5.2).
   *
   * The catalog knows which models reason and how (`control: "toggle"` vs
   * `"effort"`), so ask it. GLM-5.2 is currently the only GLM with a
   * `reasoning_effort` parameter — that is a fact about the model, and it
   * belongs in the catalog, not in a regex here.
   */
  protected override applyNativeReasoning(request: any, originalRequest: any): any {
    const effort = this.resolveEffortLevel(originalRequest);
    const reasoning = this.lookupReasoningCapability();

    // GLM 5.4 effort pin (see readGlm54Effort): OpenAI wire and glm-5.4 only;
    // other models and the Anthropic wire are untouched. The pin is the
    // operator's explicit tier, VERBATIM — it replaces the level the client
    // asked for, and it is applied BEFORE the catalog's own clamp (the catalog
    // may not publish 5.4's ladder at all). A client that explicitly asked
    // for "disabled" is not overridden: that ask falls through to the path
    // below, which deletes the depth knob with the off-switch.
    const effortPin = this.modelId.toLowerCase() === "glm-5.4" ? readGlm54Effort() : null;
    const clientDisabled = originalRequest?.thinking?.type === "disabled";
    if (effortPin && !clientDisabled) {
      request.thinking = { type: "enabled" };
      request.reasoning_effort = effortPin;
      log(
        `[GLMModelDialect] GLM 5.4 effort pin ${effortPin} -> reasoning_effort for ${this.modelId} (CLAUDISH_GLM54_EFFORT)`
      );
      return request;
    }

    if (effort && this.acceptsThinkingToggle(reasoning)) {
      // `meansReasoningOff`, not `effort === "none" || effort === "minimal"`.
      // The catalog publishes `mandatory: true` for glm-5.3 and glm-5.3-flash,
      // and Z.AI answers a `disabled` on those with `400 code 1210 "This model
      // always engages in thinking and cannot be disabled"`. v10.0.1 stopped the
      // PROBE asking for it; this is the same fault on the request path every
      // `glm@` and `glm-coding@` turn takes.
      if (this.meansReasoningOff(effort, reasoning)) {
        request.thinking = { type: "disabled" };
        // Never leave a depth knob contradicting the off-switch.
        if (request.reasoning_effort !== undefined) delete request.reasoning_effort;
        log(`[GLMModelDialect] effort ${effort} -> thinking.type: disabled for ${this.modelId}`);
        return request;
      }

      request.thinking = { type: "enabled" };

      // A gradation knob only where the catalog says the model has one. GLM
      // takes OpenAI's `reasoning_effort` spelling on this wire, clamped into
      // the advertised set — the endpoint ACCEPTS all seven canonical levels
      // regardless, so an unclamped level would be silently misread.
      if (reasoning?.control === "effort" && reasoning.efforts?.length) {
        const level = this.clampToAdvertisedEffort(effort, reasoning);
        if (level) request.reasoning_effort = level;
        log(
          `[GLMModelDialect] effort ${effort} -> thinking: enabled, reasoning_effort: ${level ?? "(none advertised)"} for ${this.modelId} (advertised: ${reasoning.efforts.join("/")})`
        );
        return request;
      }

      log(`[GLMModelDialect] effort ${effort} -> thinking.type: enabled for ${this.modelId}`);
      return request;
    }

    // No effort signal, or a model that rejects `thinking` outright (glm-4,
    // glm-4-plus, chatglm-*): strip any raw thinking object.
    if (request.thinking) {
      log(`[GLMModelDialect] Stripping thinking object (not supported by ${this.modelId})`);
      delete request.thinking;
    }

    return request;
  }

  /**
   * Whether this model accepts the `thinking:{type}` toggle.
   *
   * The catalog is the authority. `lookupModelReasoning` returns undefined on a
   * COLD CACHE as well as for a genuinely unknown model, and its contract says
   * callers must then keep their existing behaviour — so the version rule below
   * is the fallback, never the primary.
   */
  private acceptsThinkingToggle(reasoning: ReasoningCapability | undefined): boolean {
    if (reasoning) return reasoning.supported !== false;
    return this.looksLikeThinkingCapableGlm();
  }

  /**
   * Cold-cache fallback: GLM-4.5 and newer accept the `thinking` toggle; the
   * pre-4.5 SKUs (glm-4, glm-4-plus, glm-4v, chatglm-*) reject it.
   *
   * Deliberately a RULE about version ordering rather than a list of ids, so a
   * GLM released tomorrow is handled correctly instead of silently falling into
   * the legacy branch — which is exactly how the old `/glm-4\.[56]/` test broke
   * on GLM-4.7.
   *
   * A vendor prefix is stripped first (`zhipu/glm-4.6`, `openrouter` style), so
   * this stays as wide as the unanchored regex it replaces.
   */
  private looksLikeThinkingCapableGlm(): boolean {
    const bare = this.modelId.toLowerCase().split("/").pop() ?? "";
    const match = /^glm-(\d+)(?:\.(\d+))?/.exec(bare);
    if (!match) return false;
    const major = Number(match[1]);
    const minor = match[2] === undefined ? 0 : Number(match[2]);
    return major > 4 || (major === 4 && minor >= 5);
  }

  shouldHandle(modelId: string): boolean {
    return (
      matchesModelFamily(modelId, "glm-") ||
      matchesModelFamily(modelId, "chatglm-") ||
      modelId.toLowerCase().includes("zhipu/")
    );
  }

  getName(): string {
    return "GLMModelDialect";
  }

  override getContextWindow(): number {
    return lookupModel(this.modelId)?.contextWindow ?? 0;
  }

  override supportsVision(): boolean {
    return lookupModel(this.modelId)?.supportsVision ?? false;
  }
}

// Backward-compatible alias
/** @deprecated Use GLMModelDialect */
export { GLMModelDialect as GLMAdapter };
