/**
 * GLMModelDialect — #1232/#1253 pins, on v14's own dialect.
 *
 * The file does not exist on `replatform/v14`: the re-platform moved the
 * reasoning emission into the CATALOG-driven base (`applyNativeReasoning`,
 * `resolveEffortLevel` — adapters/base-api-format.ts), and the dialect became
 * a thin vendor layer on top of it. `main` still carries the older dialect
 * (a `prepareRequest` override with a `PrepareRequestContext`, plus the
 * `CLAUDISH_GLM_THINKING` policy and the `clientRequestedThinking` predicate).
 *
 * This file is therefore the ADD/ADD half of the #641 R1 resolution: the
 * pins are re-written against v14's dialect, in v14's idiom — the wire format
 * is a CONSTRUCTOR argument here (not a third `prepareRequest` argument), and
 * the reasoning knob is resolved by the catalog, not by a policy env.
 *
 * What was dropped, and why (measured on v14, not guessed):
 *   - `CLAUDISH_GLM_THINKING` — v14's dialect has no such policy: the env
 *     name is inert here. Its two pins are therefore not portable.
 *   - "the client's explicit disabled reaches the wire as
 *     {type:'disabled'}" — v14's `resolveEffortLevel` reads
 *     `output_config.effort` and `thinking.budget_tokens`, NOT
 *     `thinking.type`. A client asking `thinking:{type:'disabled'}` on the
 *     OpenAI wire therefore gets NO `thinking` field at all (GLM then reasons
 *     by default). That is a real v14 gap against main's #245 fix, reported
 *     on the #641 R1 PR — it is NOT pinned here as a virtue.
 */

import { afterEach, describe, expect, it } from "bun:test";
import { GLMModelDialect } from "./glm-model-dialect.js";

const ORIGINAL_EFFORT = process.env.CLAUDISH_GLM54_EFFORT;

afterEach(() => {
  if (ORIGINAL_EFFORT === undefined) delete process.env.CLAUDISH_GLM54_EFFORT;
  else process.env.CLAUDISH_GLM54_EFFORT = ORIGINAL_EFFORT;
});

/** v14's constructor takes the wire format (main passes it per call). */
function openaiDialect(modelId: string): GLMModelDialect {
  return new GLMModelDialect(modelId, "openai-sse");
}

describe("GLM 5.4 effort pin (CLAUDISH_GLM54_EFFORT, sent verbatim)", () => {
  // Probe 28/11: "high" is 5.4's default tier, so medium must reach the wire
  // as "medium" — the earlier medium → "high" mapping reduced nothing.
  it("sends medium as medium on the OpenAI wire, never high", () => {
    process.env.CLAUDISH_GLM54_EFFORT = "medium";
    const payload: any = { reasoning_effort: "max" };
    openaiDialect("glm-5.4").prepareRequest(payload, { thinking: { type: "adaptive" } });
    expect(payload.reasoning_effort).toBe("medium");
    expect(payload.thinking).toEqual({ type: "enabled" });
  });

  it("passes each documented level through verbatim, case-insensitively", () => {
    for (const level of ["max", "high", "medium", "low"]) {
      process.env.CLAUDISH_GLM54_EFFORT = ` ${level.toUpperCase()} `;
      const payload: any = { reasoning_effort: "max" };
      openaiDialect("glm-5.4").prepareRequest(payload, {});
      expect(payload.reasoning_effort).toBe(level);
    }
  });

  it("an unrecognized or off value pins nothing (the converter's value stays)", () => {
    for (const value of ["bogus-level", "off", "none", ""]) {
      process.env.CLAUDISH_GLM54_EFFORT = value;
      const payload: any = { reasoning_effort: "max" };
      openaiDialect("glm-5.4").prepareRequest(payload, {});
      expect(payload.reasoning_effort).toBe("max");
    }
  });

  it("leaves defaults, other models and the Anthropic wire unchanged", () => {
    delete process.env.CLAUDISH_GLM54_EFFORT;
    const normal: any = {};
    openaiDialect("glm-5.4").prepareRequest(normal, {});
    expect(normal.reasoning_effort).toBeUndefined();

    process.env.CLAUDISH_GLM54_EFFORT = "medium";
    const other: any = {};
    openaiDialect("glm-5.3").prepareRequest(other, {});
    expect(other.reasoning_effort).toBeUndefined();

    const anthropic: any = {};
    new GLMModelDialect("glm-5.4", "anthropic-sse").prepareRequest(anthropic, {});
    expect(anthropic.reasoning_effort).toBeUndefined();
  });

  // The pin is the OPERATOR's tier: it must never land on a request whose
  // client explicitly asked for thinking OFF. On v14 the client's own value
  // survives instead (the off-switch itself is not applied here — the gap
  // documented in the file header), so the pin is what this asserts.
  it("does not override a client's explicit disabled ask", () => {
    process.env.CLAUDISH_GLM54_EFFORT = "medium";
    const payload: any = { reasoning_effort: "max" };
    openaiDialect("glm-5.4").prepareRequest(payload, { thinking: { type: "disabled" } });
    expect(payload.reasoning_effort).not.toBe("medium");
  });
});

describe("GLM thinking on the OpenAI wire (v14's catalog-driven path)", () => {
  it("no thinking controls sent → no field on the wire (GLM thinks by default)", () => {
    const payload: any = {};
    openaiDialect("glm-5.3").prepareRequest(payload, {});
    expect(payload.thinking).toBeUndefined();
  });

  it("an ingress enabled block → binary {type:'enabled'} (budget dropped — GLM has no budget knob)", () => {
    const payload: any = {};
    openaiDialect("glm-5.3").prepareRequest(payload, {
      thinking: { type: "enabled", budget_tokens: 8000 },
    });
    expect(payload.thinking).toEqual({ type: "enabled" });
  });
});
