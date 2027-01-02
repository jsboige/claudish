/**
 * MiniMaxModelDialect — Layer 2 dialect for MiniMax models.
 *
 * Handles MiniMax-specific quirks:
 * - Context window: all models are 204,800 tokens
 * - Temperature: must be in (0.0, 1.0] — clamps 0 → 0.01, >1 → 1.0
 * - Thinking: native support via standard `thinking` param (no conversion needed);
 *   the operator's switch `CLAUDISH_MINIMAX_THINKING` (#641 D4) for what the
 *   wire does not own — the thinking filter of the response, and the whole
 *   request of a composition that has no known wire
 * - Vision: not supported — supportsVision() returns false so ComposedHandler strips images
 */

import { clientRequestedThinking } from "../handlers/shared/client-thinking.js";
import { isHex64Signature } from "../handlers/shared/thinking-signature.js";
import { log } from "../logger.js";
import {
  minimaxTakesEffortKnob,
  readMiniMaxThinkingPolicy,
} from "../providers/minimax-thinking-policy.js";
import { type AdapterResult, BaseAPIFormat, matchesModelFamily } from "./base-api-format.js";
import { lookupModel } from "./model-catalog.js";

/** MiniMax API requires temperature in (0.0, 1.0]. Sourced from MiniMax's published API docs, not per-model. */
const TEMPERATURE_RANGE = { min: 0.01, max: 1.0 } as const;

export class MiniMaxModelDialect extends BaseAPIFormat {
  /**
   * Set by `ComposedHandler` when a KNOWN catalog wire shapes this request:
   * step 5w then strips the `thinking` object and writes the wire's own
   * decision after this dialect ran, so the operator's switch is read THERE
   * (`operatorThinkingFor`) and the request half below stays silent — one
   * reader per path. The response half (`shouldFilterThinking`) is read here
   * on every path.
   */
  private wireShaped = false;

  /** See {@link wireShaped}. */
  public markWireShaped(): void {
    this.wireShaped = true;
  }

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
      // The level is the depth for a model that reads the knob: M3.1-Flash
      // takes it on `output_config.effort` and thinks at `max` without it.
      // The effort mapping consumed the field into the toggle above, which
      // is the whole answer for every other MiniMax model.
      if (effort !== "none" && minimaxTakesEffortKnob(this.modelId)) {
        request.output_config = { ...(request.output_config ?? {}), effort };
        log(
          `[MiniMaxModelDialect] effort ${effort} kept on output_config.effort for ${this.modelId}`
        );
      }
    }

    return request;
  }

  protected override applyNativeReasoning(request: any, originalRequest: any): any {
    return this.applyMiniMaxThinking(request, originalRequest);
  }

  protected override applyAnthropicWireReasoning(request: any, originalRequest: any): any {
    this.applyMiniMaxThinking(request, originalRequest);
    this.applyThinkingPolicy(request, originalRequest);
    return this.applyFlashThinkingFloor(request);
  }

  /**
   * The operator's switch on the request (`CLAUDISH_MINIMAX_THINKING`,
   * ported from `main`, #641 D4). It runs AFTER the effort mapping — it
   * stands in for what the client asked — and BEFORE the Flash floor, which
   * is a constraint of the model and outranks any policy.
   *
   * Anthropic wire only, as on `main`: on an OpenAI-shaped routing the
   * `thinking` object is not the switch the endpoint reads.
   *
   * Reach on this base: all of it on a composition that has no known wire (the
   * Anthropic-compatible profile on a name the catalog does not publish, a
   * local model). On a known-wire connection it stays silent
   * (`markWireShaped`): step 5w reads the same parser and spells the decision.
   *
   * The enable value is `adaptive`, this base's MiniMax vocabulary
   * (`applyMiniMaxThinking`), where `main` sends `enabled` beside an
   * undocumented `budget_tokens`: the budget of `forced:<n>` has no field
   * here and is not sent.
   */
  private applyThinkingPolicy(request: any, originalRequest: any): any {
    if (this.wireShaped) return request;
    const { policy } = readMiniMaxThinkingPolicy();

    if (policy.kind === "effort" || policy.kind === "default-effort") {
      // `output_config.effort` is the documented M3.1-Flash thinking-depth
      // knob (low..max, max when omitted). Flash-only per the doc.
      if (!minimaxTakesEffortKnob(this.modelId)) {
        log(
          `[MiniMaxModelDialect] effort policy ignored for ${this.modelId} — output_config.effort is M3.1-Flash only`
        );
        return request;
      }
      // `default:<level>` only fills an absent effort: a client-sent value is
      // kept byte-identical. `effort:` overwrites — that difference is the
      // point of having two forms (#669). The client's level is read where
      // this base reads it, on the ORIGINAL request: by the time this runs the
      // effort mapping above may have expressed it another way on `request`.
      const clientEffort = (originalRequest?.output_config as { effort?: unknown } | undefined)
        ?.effort;
      if (policy.kind === "default-effort" && clientEffort !== undefined) {
        log(
          `[MiniMaxModelDialect] client effort kept (${String(clientEffort)}) — default-effort only fills an absent effort (model ${this.modelId})`
        );
        return request;
      }
      const prior = (request.output_config ?? {}) as Record<string, unknown>;
      request.output_config = { ...prior, effort: policy.level };
      log(
        `[MiniMaxModelDialect] thinking depth effort=${policy.level} (output_config.effort, model ${this.modelId})`
      );
      return request;
    }

    if (policy.kind === "disabled") {
      request.thinking = { type: "disabled" };
      log("[MiniMaxModelDialect] thinking disabled (CLAUDISH_MINIMAX_THINKING=disabled)");
    } else if (policy.kind === "forced") {
      // `adaptive` is a request too — an `=== "enabled"` test overwrote it (#237).
      if (clientRequestedThinking(originalRequest?.thinking)) {
        log("[MiniMaxModelDialect] client already requested thinking — leaving it untouched");
      } else {
        request.thinking = { type: "adaptive" };
        log(
          `[MiniMaxModelDialect] thinking forced (client=${originalRequest?.thinking?.type ?? "absent"}), adaptive`
        );
      }
    }

    return request;
  }

  /**
   * M3.1-Flash cannot think less than adaptive (#585): a `thinking.type:
   * "disabled"` that reaches the wire is a 400/2013 ("requires adaptive
   * thinking; thinking.type='disabled' … is not allowed"). Measured live
   * 2026-10-21: WebFetch one-shots (msgs=1, haiku role) send disabled and
   * took the 400 straight back.
   *
   * A MODEL constraint, not a preference: it runs after the effort mapping
   * and after the operator's switch, so `effort: none` on Flash lands on the
   * same floor as a client-disabled or an operator `disabled`.
   * `adaptive` is the minimum the model accepts; dropping the field would
   * reset Flash to its max-when-omitted default. M3 keeps `disabled` — it
   * accepts the off switch. Anthropic wire only: on the OpenAI wire
   * `thinking` is not the switch the endpoint reads.
   */
  private applyFlashThinkingFloor(request: any): any {
    if (minimaxTakesEffortKnob(this.modelId) && request?.thinking?.type === "disabled") {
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
   * Unconditional on the wire, unlike the base rule (which keys on the composed
   * `wireFormat`): every direct MiniMax provider (`mm@`, `mmc@`, `zen@`/`zgo@`)
   * is Anthropic-compatible, so the answer is true whether or not a caller
   * supplied the composition hint. Harmless on an aggregator route
   * (`or@minimax/…`, `ll@`), which is OpenAI-wire — this is only ever read by
   * createAnthropicPassthroughStream.
   *
   * #295/#324 — EXCEPT under the three policies that make the model think for
   * a client that did not ask (`CLAUDISH_MINIMAX_THINKING` = `forced`,
   * `effort:<level>`, `default:<level>`; `main`'s rule). M3 only (re)starts
   * thinking on a tool-continuation turn when the preceding assistant turn
   * carries its preserved thinking block, so filtering there strips every
   * block from every forced response and the chain mutes on every
   * continuation. Flash always thinks, hence the same for the two effort
   * forms. The leak this filter exists for (every other policy, unrequested
   * thinking) is unchanged.
   *
   * Read on every call, never cached: the fleet flips the switch mid-flight.
   * This half is live on every path where the dialect is composed, a known
   * wire included — the parser reads it on the RESPONSE, which the wire does
   * not shape.
   */
  override shouldFilterThinking(): boolean {
    const kind = readMiniMaxThinkingPolicy().policy.kind;
    return kind !== "forced" && kind !== "effort" && kind !== "default-effort";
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
   * two filters of the #295 chain were meant to open together. Since the port
   * of `CLAUDISH_MINIMAX_THINKING` (#641 D4, 02/01) that answer follows the
   * policy, so this line yields exactly main's behaviour: open under
   * `forced`, `effort:<level>` and `default:<level>`, shut under every other
   * value, with the policy read in one place only.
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
