/**
 * MiniMaxModelDialect — Layer 2 dialect for MiniMax models.
 *
 * Handles MiniMax-specific quirks:
 * - Context window: all models are 204,800 tokens
 * - Temperature: must be in (0.0, 1.0] — clamps 0 → 0.01, >1 → 1.0
 * - Thinking: native support via standard `thinking` param (no conversion needed)
 * - Vision: not supported — supportsVision() returns false so ComposedHandler strips images
 */

import { isHex64Signature } from "../handlers/shared/thinking-signature.js";
import { log } from "../logger.js";
import { type AdapterResult, BaseAPIFormat, matchesModelFamily } from "./base-api-format.js";
import { lookupModel } from "./model-catalog.js";

/** MiniMax API requires temperature in (0.0, 1.0]. Sourced from MiniMax's published API docs, not per-model. */
const TEMPERATURE_RANGE = { min: 0.01, max: 1.0 } as const;

export class MiniMaxModelDialect extends BaseAPIFormat {
  processTextContent(textContent: string, _accumulatedText: string): AdapterResult {
    // MiniMax interleaved thinking is handled by the model
    return {
      cleanedText: textContent,
      extractedToolCalls: [],
      wasTransformed: false,
    };
  }

  /**
   * Clamp temperature to MiniMax's accepted range. Wire-agnostic.
   */
  protected override prepareRequestCommon(request: any, _originalRequest: any): any {
    if (request.temperature !== undefined) {
      if (request.temperature < TEMPERATURE_RANGE.min) {
        log(
          `[MiniMaxModelDialect] Clamping temperature ${request.temperature} → ${TEMPERATURE_RANGE.min} (MiniMax requires >= ${TEMPERATURE_RANGE.min})`
        );
        request.temperature = TEMPERATURE_RANGE.min;
      } else if (request.temperature > TEMPERATURE_RANGE.max) {
        log(
          `[MiniMaxModelDialect] Clamping temperature ${request.temperature} → ${TEMPERATURE_RANGE.max} (MiniMax requires <= ${TEMPERATURE_RANGE.max})`
        );
        request.temperature = TEMPERATURE_RANGE.max;
      }
    }

    return request;
  }

  /**
   * MiniMax's `thinking` toggle. Every DIRECT MiniMax provider is
   * Anthropic-compatible (`mm@`, `mmc@`, and the minimax branch of
   * `zen@`/`zgo@`), so this is wired into BOTH reasoning hooks — the
   * Anthropic-wire one, which it OVERRIDES, and the native one, which still
   * runs for a composition that supplied no wire hint and for aggregator
   * routes (`or@minimax/…`, `ll@`) that reach MiniMax over the OpenAI wire.
   *
   * The override exists because MiniMax's enable value is `adaptive`, NOT the
   * Anthropic `enabled` the catalog-driven base rule emits, and because MiniMax
   * disables at `none` only — `minimal` still reasons. Neither fact is
   * expressible in the catalog's `reasoning` vocabulary (MiniMax is recorded as
   * `control: "toggle"`), so the generic rule would send it a value its API does
   * not define. The raw <think> round-trip in history is NOT touched here —
   * only the request knob.
   */
  private applyMiniMaxThinking(request: any, originalRequest: any): any {
    const effort = this.resolveEffortLevel(originalRequest);
    if (effort) {
      const type = effort === "none" ? "disabled" : "adaptive";
      request.thinking = { type };
      log(`[MiniMaxModelDialect] effort ${effort} -> thinking.type: ${type} for ${this.modelId}`);
    }

    return request;
  }

  protected override applyNativeReasoning(request: any, originalRequest: any): any {
    return this.applyMiniMaxThinking(request, originalRequest);
  }

  protected override applyAnthropicWireReasoning(request: any, originalRequest: any): any {
    this.applyMiniMaxThinking(request, originalRequest);
    return this.applyFlashThinkingFloor(request);
  }

  /**
   * M3.1-Flash cannot think less than adaptive (#585): a `thinking.type:
   * "disabled"` that reaches the wire is a 400/2013 ("requires adaptive
   * thinking; thinking.type='disabled' … is not allowed"). Measured live
   * 2026-10-21: WebFetch one-shots (msgs=1, haiku role) send disabled and
   * took the 400 straight back.
   *
   * A MODEL constraint, not a preference: it runs after the effort mapping,
   * so `effort: none` on Flash lands on the same floor as a client-disabled.
   * `adaptive` is the minimum the model accepts; dropping the field would
   * reset Flash to its max-when-omitted default. M3 keeps `disabled` — it
   * accepts the off switch. Anthropic wire only: on the OpenAI wire
   * `thinking` is not the switch the endpoint reads.
   */
  private applyFlashThinkingFloor(request: any): any {
    if (/m3\.1/i.test(String(this.modelId ?? "")) && request?.thinking?.type === "disabled") {
      request.thinking = { type: "adaptive" };
      log(
        `[MiniMaxModelDialect] M3.1-Flash rejects thinking.type=disabled (400/2013) — sending adaptive instead (model ${this.modelId})`
      );
    }

    return request;
  }

  /**
   * Context window sourced from the model catalog.
   * Defaults to 204,800 (MiniMax standard context) if not in catalog.
   */
  override getContextWindow(): number {
    return lookupModel(this.modelId)?.contextWindow ?? 0;
  }

  /**
   * MiniMax's Anthropic API does not support image or document content blocks.
   * Returning false causes ComposedHandler to strip/proxy image content.
   * Sourced from model catalog; defaults to false for unrecognized MiniMax models.
   */
  override supportsVision(): boolean {
    return lookupModel(this.modelId)?.supportsVision ?? false;
  }

  /**
   * MiniMax's Anthropic-compatible endpoint returns thinking blocks that leak
   * to the user when passed through. Filter them from the SSE stream.
   *
   * Unconditional, unlike the base rule (which keys on the composed
   * `wireFormat`): every direct MiniMax provider (`mm@`, `mmc@`, `zen@`/`zgo@`)
   * is Anthropic-compatible, so the answer is true whether or not a caller
   * supplied the composition hint. Harmless on an aggregator route
   * (`or@minimax/…`, `ll@`), which is OpenAI-wire — this is only ever read by
   * createAnthropicPassthroughStream.
   */
  override shouldFilterThinking(): boolean {
    return true;
  }

  /**
   * #324 B1 — the inbound half of the MiniMax thinking chain.
   *
   * ComposedHandler strips history `thinking` blocks on every composed wire
   * (#1362). M3 only restarts thinking on a tool-continuation turn when the
   * preceding assistant turn carries its preserved block (#295 T4a/T4c), so
   * stripping MiniMax's OWN block makes the model fall back to the mute T4a
   * shape on every continuation. The discriminant is the shape MiniMax signs
   * with, from the production fixtures, never a guess: a 64-hex SHA-256 digest
   * (M3's implicit signature is literally the digest of the empty string), or
   * no signature at all (M2.5 turns 2-3). An Anthropic signature is a long
   * opaque base64 blob and matches neither, so a foreign block carried in by a
   * session that switched provider stays stripped.
   *
   * GATED ON THE DIALECT'S OWN ANSWER (coordinator review, #1362): the
   * exemption opens only when `shouldFilterThinking()` above is FALSE — the
   * two filters of the #295 chain were meant to open together. On v15 that
   * answer is unconditionally true, so this override returns false for every
   * block: the same as main's `passthrough` default, where the exemption opens
   * under `forced`/`effort`/`default-effort` only. When main's policy-aware
   * gate lands (#295/#324) the same line yields exactly main's behaviour, with
   * the policy read in one place only.
   *
   * NOT THE CLIENT'S REQUEST (#2071). Since the second half of #239 the EMIT
   * filter is `shouldFilterThinking() && the client did not ask`
   * (`anthropic-sse.ts`), so a client that sent `enabled` or `adaptive` DOES
   * receive the block; this gate does not follow it. The block that client
   * echoes back is still stripped here, exactly as on main under `passthrough`
   * — pinned on the upstream request body by "passthrough policy: the echoed
   * M3 block is still stripped". Per #324 B1 (measured on main) an M3 turn
   * that loses its own block cannot restart thinking on a tool continuation.
   * Opening the exemption for a client that asked is a decision of its own,
   * with a measurement of its own; it is not taken by #2071.
   *
   * Never the carried marker: `claudish-carried:v1:…` is neither unsigned nor
   * 64-hex lowercase, so a carried block is always stripped here.
   */
  override preserveThinkingBlock(block: unknown): boolean {
    if (this.shouldFilterThinking()) return false;
    const sig = (block as { signature?: unknown } | null)?.signature;
    if (typeof sig !== "string" || sig === "") return true; // M2.5 unsigned shape
    return isHex64Signature(sig);
  }

  shouldHandle(modelId: string): boolean {
    return matchesModelFamily(modelId, "minimax");
  }

  getName(): string {
    return "MiniMaxModelDialect";
  }
}

// Backward-compatible alias
/** @deprecated Use MiniMaxModelDialect */
export { MiniMaxModelDialect as MiniMaxAdapter };
