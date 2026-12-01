/**
 * GLMModelDialect — Layer 2 dialect for Zhipu AI GLM models.
 *
 * Handles GLM-specific quirks:
 * - Context window sizes per model variant (sourced from model-catalog.ts)
 * - Thinking control via CLAUDISH_GLM_THINKING (see prepareRequest)
 * - Vision support detection (sourced from model-catalog.ts)
 */

import { BaseAPIFormat, AdapterResult, matchesModelFamily } from "./base-api-format.js";
import { clientRequestedThinking } from "../handlers/shared/client-thinking.js";
import { log } from "../logger.js";
import { lookupModel } from "./model-catalog.js";
import type { PrepareRequestContext } from "./model-dialect.js";

type GlmThinkingPolicy = { kind: "passthrough" } | { kind: "disabled" };

// Read CLAUDISH_GLM_THINKING on every call rather than caching it (same
// rationale as QwenModelDialect): the fleet flips this during a budget
// crunch, and a cached value would need a restart of the proxy that is, at
// that exact moment, the thing keeping everyone working.
function readGlmThinkingPolicy(): GlmThinkingPolicy {
  const raw = (process.env.CLAUDISH_GLM_THINKING || "").trim().toLowerCase();
  if (raw === "disabled" || raw === "off" || raw === "false") return { kind: "disabled" };
  if (!raw || raw === "passthrough" || raw === "client" || raw === "default")
    return { kind: "passthrough" };
  log(`[GLMModelDialect] Unrecognized CLAUDISH_GLM_THINKING='${raw}', using 'passthrough'`);
  return { kind: "passthrough" };
}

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
//
// Re-probe 2026-12-01 (same wire, n=3 per cell, median reasoning_tokens):
//   high: easy 494, hard 3 116 · unset: easy 413, hard 1 554 · low: easy 49, hard 1 771
// high and unset still overlap (hard spreads 1 365-5 606 in both). z.ai's Coding
// Plan page (docs.z.ai/devpack/latest-model, §Switch Effort) documents a 3-level
// table — low | high | max, default max, medium → high — that this wire does not
// follow: medium measures BELOW high, and high does not measure below unset.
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
   * Thinking control, per wire.
   *
   * OpenAI wire (gc@ GLM Coding Plan — all fleet GLM traffic) — probed
   * 2026-08-20 against api.z.ai/api/coding/paas/v4/chat/completions on
   * glm-5.3, prompt "Reponds exactement: ok", max_tokens 500:
   *
   *   thinking absent            → 200, out 37, reasoning 131 chars (thinks by default)
   *   {"type":"enabled"}         → 200, out 41, reasoning 148 chars
   *   {"type":"disabled"}        → 200, out  3, reasoning   0 chars — the switch works
   *   enabled + budget_tokens    → 200, tolerated and ignored on GLM 5.3
   *                                (this does not test GLM 5.4 reasoning_effort)
   *
   * The historical unconditional strip ("GLM doesn't support thinking params")
   * was a GLM-4.x-era artifact: it couldn't disable thinking in a crunch, and
   * it threw away the client's explicit ask. GLM thinking by default means
   * `passthrough` (the default) preserves today's effective behavior — the
   * policy's value is the `disabled` lever: 37→3 output tokens on a trivial
   * prompt when the Coding Plan's 5h window is burning.
   *
   *   passthrough (default) — forward the client's ask in the documented shape
   *                           (budget dropped: inert upstream); no ask, no field
   *   disabled              — force {"type":"disabled"} on every request
   *
   * Anthropic wire (zai@ direct): thinking behavior there is unprobed, so
   * passthrough keeps the historical strip rather than forwarding an
   * unverified field; only an explicit `disabled` policy sets anything.
   */
  override prepareRequest(request: any, originalRequest: any, ctx?: PrepareRequestContext): any {
    const policy = readGlmThinkingPolicy();

    if (ctx?.wireFormat === "anthropic-sse") {
      if (policy.kind === "disabled") {
        request.thinking = { type: "disabled" };
        log("[GLMModelDialect] anthropic wire: thinking disabled (CLAUDISH_GLM_THINKING=disabled)");
        return request;
      }
      if (originalRequest.thinking) {
        delete request.thinking;
      }
      return request;
    }

    // GLM 5.4 effort pin (see readGlm54Effort): OpenAI wire and glm-5.4 only;
    // other models and the Anthropic wire are untouched. An explicit disabled
    // policy, or the client's explicit disabled, still wins below.
    const effortPin = this.modelId.toLowerCase() === "glm-5.4" ? readGlm54Effort() : null;
    if (effortPin) {
      if (policy.kind === "disabled" || originalRequest.thinking?.type === "disabled") {
        delete request.reasoning_effort;
      } else {
        request.reasoning_effort = effortPin;
      }
    }

    // OpenAI wire
    delete request.thinking; // scrub any anthropic-shaped field, whatever set it
    if (policy.kind === "disabled") {
      request.thinking = { type: "disabled" };
      log("[GLMModelDialect] openai wire: thinking disabled (CLAUDISH_GLM_THINKING=disabled)");
      return request;
    }
    // #245: a truthy `thinking` inverted the client's ask — `{"type":"disabled"}`
    // reached GLM as `{"type":"enabled"}`. The shared predicate (#237/#239)
    // counts enabled/adaptive as an ask and disabled as the opposite ask.
    if (clientRequestedThinking(originalRequest.thinking)) {
      request.thinking = { type: "enabled" };
      log("[GLMModelDialect] openai wire: thinking enabled (client asked)");
    } else if ((originalRequest.thinking as { type?: string } | undefined)?.type === "disabled") {
      // Explicit disabled, not merely absent: sending no field would leave GLM
      // thinking by default (probe 2026-08-20: 37→3 out tokens with the field),
      // which is the defect again in another shape.
      request.thinking = { type: "disabled" };
      log("[GLMModelDialect] openai wire: thinking disabled (client asked)");
    }
    return request;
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
