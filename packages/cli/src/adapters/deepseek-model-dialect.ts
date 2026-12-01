/**
 * DeepSeekModelDialect — Layer 2 dialect for DeepSeek models.
 *
 * Handles DeepSeek-specific quirks:
 * - V4 models (deepseek-v4-*, plus deepseek-chat/deepseek-reasoner as V4
 *   aliases) accept `reasoning_effort` (high|max only) + a `thinking` toggle.
 *   DeepSeek only honors high/max — low/medium remap UP to high; xhigh→max.
 * - Legacy (R1 / V3.x) models the catalog gives no control reason by model
 *   name → strip.
 * - A client's explicit off-switch and the operator's cost switch
 *   `CLAUDISH_DEEPSEEK_THINKING` (#612) — see `applyNativeReasoning` and
 *   `resolveEffortLevel`. Both reach a model the catalog gives a switch to:
 *   a depth ladder (V4) or a bare toggle (V3.2).
 */

import { log } from "../logger.js";
import {
  type AdapterResult,
  BaseAPIFormat,
  type EffortLevel,
  matchesModelFamily,
} from "./base-api-format.js";
import type { ReasoningCapability } from "./model-catalog.js";

type DeepSeekThinkingPolicy = { kind: "passthrough" } | { kind: "disabled" };

/** The slice of an outbound request body this dialect writes to. */
type DeepSeekPayload = {
  thinking?: { type: string };
  reasoning_effort?: string;
};

// Read CLAUDISH_DEEPSEEK_THINKING on every call rather than caching it (same
// rationale as Qwen and GLM): the fleet flips this during a budget crunch, and
// a cached value would need a restart of the proxy that is, at that exact
// moment, the thing keeping everyone working.
function readDeepSeekThinkingPolicy(): DeepSeekThinkingPolicy {
  const raw = (process.env.CLAUDISH_DEEPSEEK_THINKING || "").trim().toLowerCase();
  if (raw === "disabled" || raw === "off" || raw === "false") return { kind: "disabled" };
  if (!raw || raw === "passthrough" || raw === "client" || raw === "default") {
    return { kind: "passthrough" };
  }
  log(
    `[DeepSeekModelDialect] Unrecognized CLAUDISH_DEEPSEEK_THINKING='${raw}', using 'passthrough'`
  );
  return { kind: "passthrough" };
}

/** `true` when the client sent its own off-switch: `thinking: {type:"disabled"}`. */
function clientAskedThinkingOff(originalRequest: unknown): boolean {
  const thinking = (originalRequest as { thinking?: { type?: string } } | undefined)?.thinking;
  return thinking?.type === "disabled";
}

/** WHO switched the thinking off: the client, the operator's policy, or a mapped effort. */
function offSwitchLogLine(modelId: string, effort: EffortLevel, originalRequest: unknown): string {
  if (clientAskedThinkingOff(originalRequest)) {
    return "[DeepSeekModelDialect] thinking disabled (client asked)";
  }
  if (readDeepSeekThinkingPolicy().kind === "disabled") {
    return "[DeepSeekModelDialect] thinking disabled (CLAUDISH_DEEPSEEK_THINKING=disabled)";
  }
  return `[DeepSeekModelDialect] effort ${effort} -> thinking.type: disabled for ${modelId}`;
}

export class DeepSeekModelDialect extends BaseAPIFormat {
  processTextContent(textContent: string, _accumulatedText: string): AdapterResult {
    return {
      cleanedText: textContent,
      extractedToolCalls: [],
      wasTransformed: false,
    };
  }

  /**
   * The request's effort signal, with DeepSeek's two off-switches read FIRST.
   * This is the ONE method both wires read — the native hook below and the
   * base's catalog-driven Anthropic-wire rule — so one precedence serves both.
   *
   *  1. The client's own `thinking: {type:"disabled"}` (#612). The base reads
   *     `output_config.effort` and `thinking.budget_tokens`, never
   *     `thinking.type` — so a client that sent only the off-switch gave "no
   *     effort signal", the thinking object was stripped on this dialect's own
   *     wire, DeepSeek reasoned by default and a small `max_tokens` came back
   *     as an empty completion (hub 2026-10-22, deepseek-v4-flash,
   *     `enable_thinking:false` through the OpenAI ingress). With `main`'s
   *     precedence (7df1bd918, after #602) it WINS over an effort carried by
   *     the same request.
   *  2. `CLAUDISH_DEEPSEEK_THINKING` — the operator's cost switch, ported from
   *     `main` (9b7b56a2, the policy #612 builds on). `docker-compose.yml` passes
   *     the variable into the container on this branch too, but nothing under
   *     `packages/cli/src` read it: an operator setting `disabled` got no effect.
   *
   *     - passthrough (default; unset and empty mean the same) — the request's
   *       own signals decide.
   *     - disabled — off on every request, over the client's ask and over an
   *       explicit effort. DeepSeek reasons by default and PAYG bills on output
   *       tokens (measured on `main`, 2026-09-01, on deepseek-v4-flash-vision-exp:
   *       `thinking:{type:"disabled"}` took a realistic tool-calling turn from
   *       213 to 92 output tokens, with an identical tool call).
   *
   * Both are expressed as the canonical "off" effort level rather than written
   * straight onto the payload, so each wire's existing code decides what "off"
   * means there and keeps its catalog guards: a `mandatory` model is never sent
   * the off-switch. On the Anthropic wire the base gates on catalog status;
   * on this dialect's own wire the switch goes only where the catalog names a
   * control this dialect can turn off (`effort`, `toggle`), or to the
   * cold-cache name fallback (see `acceptsOffSwitch`).
   */
  protected override resolveEffortLevel(originalRequest: unknown): EffortLevel | undefined {
    if (clientAskedThinkingOff(originalRequest)) return "none";
    if (readDeepSeekThinkingPolicy().kind === "disabled") return "none";
    return super.resolveEffortLevel(originalRequest);
  }

  /**
   * DeepSeek's OWN API reasoning knob — map Claude Code's effort to DeepSeek's
   * V4 controls, or strip on legacy models (which reason by model name only).
   *
   * Not called on the Anthropic wire. Measured 2026-08-02 against Alibaba's
   * Alibaba Token Plan endpoint (which serves deepseek-v4-*): a top-level
   * `reasoning_effort` is accepted with ANY value, including `"banana"` → 200,
   * i.e. it is not read at all there. BaseAPIFormat.applyAnthropicWireReasoning()
   * emits `output_config.effort` instead, clamped to the catalog's advertised
   * `["max","high"]` — which is the same remap this method hardcodes, but taken
   * from data.
   */
  protected override applyNativeReasoning(request: any, originalRequest: any): any {
    // #612: the off-switch — the client's or the operator's — is already part
    // of the effort signal here (see `resolveEffortLevel`), so it WINS over an
    // effort carried by the same request, with `main`'s precedence (7df1bd918).
    const effort = this.resolveEffortLevel(originalRequest);
    const reasoning = this.lookupReasoningCapability();

    // Same rule as every other wire: `minimal` is the lowest rung where one
    // exists, and a model the catalog marks `mandatory` is never sent an
    // off-switch. See BaseAPIFormat.meansReasoningOff.
    if (effort && this.meansReasoningOff(effort, reasoning) && this.acceptsOffSwitch()) {
      return this.applyOffSwitch(request, effort, originalRequest);
    }

    if (effort && this.acceptsReasoningControls()) {
      return this.applyEffort(request, effort, reasoning);
    }

    if (effort === "none" || effort === "minimal") {
      // Record why the requested off-switch or minimum was not emitted.
      // log() is silent without debug logging; this is not an operator warning.
      log(
        `[DeepSeekModelDialect] effort "${effort}" asked for ${this.modelId} — ` +
          `${this.noOffSwitchReason(reasoning)} — no thinking parameter sent`
      );
    }

    // A legacy model (R1 / V3.x the catalog gave no control), or no effort
    // signal: strip any raw thinking object. The API rejected it on the
    // generation this rule was written for (reasoning is model-name driven).
    if (request.thinking) {
      log(`[DeepSeekModelDialect] Stripping thinking object (not supported by ${this.modelId})`);
      delete request.thinking;
    }

    return request;
  }

  /** Send the off-switch, and drop any depth knob that would contradict it. */
  private applyOffSwitch(
    request: DeepSeekPayload,
    effort: EffortLevel,
    originalRequest: unknown
  ): DeepSeekPayload {
    request.thinking = { type: "disabled" };
    // Never leave a depth knob contradicting the off-switch — the same rule
    // GLM's dialect already applies. `OpenAIAPIFormat` runs first and had
    // already set `reasoning_effort` (minimal clamps to "low" against the
    // catalog's ladder), so the pair went out together and OpenCode Zen
    // answered `400 "thinking.type='disabled' conflicts with a non-'none'
    // reasoning_effort"` for deepseek-v4.1-flash (measured 2026-09-19; the
    // same request with effort "low" returns 200).
    if (request.reasoning_effort !== undefined) delete request.reasoning_effort;
    log(offSwitchLogLine(this.modelId, effort, originalRequest));
    return request;
  }

  /** Send the depth knob, clamped to the ladder the catalog advertises. */
  private applyEffort(
    request: DeepSeekPayload,
    effort: EffortLevel,
    reasoning: ReasoningCapability | undefined
  ): DeepSeekPayload {
    // CATALOG FIRST — the advertised ladder is data, not a guess. For
    // deepseek-v4 the catalog advertises ["max","high"], which is exactly
    // the remap below; taking it from the catalog means a future model that
    // advertises more rungs gets them without a code change.
    const clamped =
      reasoning?.control === "effort" && reasoning.efforts?.length
        ? this.clampToAdvertisedEffort(effort, reasoning)
        : undefined;
    // Fallback ladder: DeepSeek honors only high|max — low/medium remap up
    // to high; xhigh→max.
    const value = clamped ?? (effort === "xhigh" || effort === "max" ? "max" : "high");
    request.reasoning_effort = value;
    log(
      `[DeepSeekModelDialect] effort ${effort} -> reasoning_effort: ${value} for ${this.modelId}`
    );
    return request;
  }

  /**
   * Whether this model HAS a thinking switch an off-switch could turn.
   *
   * Wider than {@link acceptsReasoningControls} on purpose. That gate answers
   * "does this model take a depth level", so it rejects a model whose only
   * control is a toggle — and riding it, the off-switch never reached
   * `deepseek-v3.2` (catalog row read 2026-12-01: `control: "toggle"`).
   *
   * Two controls, and only two. For each, "off" is `thinking: {type: "disabled"}`:
   *
   *  - `effort` — the V4 family: a depth ladder and a bare toggle (probed
   *    2026-09-01, see `resolveEffortLevel`).
   *  - `toggle` — the switch and nothing else. This one rests on the catalog
   *    row alone: it was not probed against a live endpoint from this branch.
   *    `main` sends the switch to that model unconditionally.
   *
   * Nothing else. `adaptive`, `budget` and `none` are not sent: no DeepSeek row
   * carried them when this was written (disk cache, generation 2026-10-24: 10
   * `effort`, 1 `toggle`, 4 `"unknown"`, 13 rows with no `reasoning` object),
   * and where their off position sits has not been read.
   *
   * The last line of defence needs no code: the on-disk `"unknown"` is outside
   * the declared `ReasoningControl` union, so it fails these comparisons too.
   *
   * `main` sends the off-switch to every DeepSeek model. v14 sends it where the
   * catalog names a control it can turn, and nowhere else — a guessed knob is
   * not a safe default.
   */
  private acceptsOffSwitch(): boolean {
    const reasoning = this.lookupReasoningCapability();
    if (reasoning) {
      const control = reasoning.control;
      return reasoning.supported === true && (control === "effort" || control === "toggle");
    }
    // No catalog row: the name rule stands in, exactly as for a depth level.
    return this.acceptsReasoningControls();
  }

  /** Why an asked-for "off" reached neither the switch nor a depth level. */
  private noOffSwitchReason(reasoning: ReasoningCapability | undefined): string {
    if (reasoning?.mandatory) return "the catalog says this model always reasons";
    if (reasoning?.supported === true && reasoning.control) {
      return `the catalog lists a '${reasoning.control}' control, whose off position this dialect has not read`;
    }
    return "no thinking control is known for it";
  }

  /**
   * Whether this DeepSeek model accepts explicit reasoning controls.
   *
   * A RULE (v4 or newer), not a pinned version. The previous gate tested
   * `includes("v4")`, which silently drops the user's effort setting the day
   * DeepSeek ships v5 — the same failure that hid grok-4.6's uncontrolled
   * reasoning, where an id postdating a hardcoded gate produced no error, no
   * log, and no symptom other than the model behaving differently than asked.
   *
   * Order matters: the catalog decides when it has an opinion, because it is
   * hosted and updates without a claudish release. The name rule below is the
   * cold-cache fallback.
   *
   * Legacy R1 / V3.x get no depth level — they reason by model name. Neither
   * does a V3.2 row whose only control is a toggle; its switch is
   * {@link acceptsOffSwitch}'s to answer.
   */
  private acceptsReasoningControls(): boolean {
    const reasoning = this.lookupReasoningCapability();
    if (reasoning) return reasoning.supported === true && reasoning.control === "effort";

    const model = this.modelId.toLowerCase();
    // deepseek-chat / deepseek-reasoner are the moving aliases; they currently
    // point at V4-Flash (non-thinking / thinking).
    if (model.includes("deepseek-chat") || model.includes("deepseek-reasoner")) return true;
    // Any explicit version >= 4, so v5/v6/... work on arrival.
    const version = /(?:^|[^a-z0-9])v(\d+)/.exec(model);
    return version ? Number(version[1]) >= 4 : false;
  }

  shouldHandle(modelId: string): boolean {
    return matchesModelFamily(modelId, "deepseek");
  }

  getName(): string {
    return "DeepSeekModelDialect";
  }
}

// Backward-compatible alias
/** @deprecated Use DeepSeekModelDialect */
export { DeepSeekModelDialect as DeepSeekAdapter };
