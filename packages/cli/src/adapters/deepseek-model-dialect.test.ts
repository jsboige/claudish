/**
 * DeepSeekModelDialect — an explicit client thinking off-switch (#612), on
 * v14's dialect.
 *
 * `main` fixes this inside a `CLAUDISH_DEEPSEEK_THINKING` policy block that
 * v14 does not have: v14 reads the effort from the catalog
 * (`resolveEffortLevel`: `output_config.effort` and `thinking.budget_tokens`
 * — NOT `thinking.type`). So a client that sends `thinking: {type:
 * "disabled"}` and nothing else gives v14 "no effort signal", and the
 * dialect strips the thinking object: DeepSeek then reasons by default and
 * a small `max_tokens` comes back as an empty completion (measured on the
 * hub 2026-10-22, deepseek-v4-flash via the OpenAI ingress with
 * `enable_thinking:false`).
 *
 * These pins are the ADD/ADD half of the #641 R3c port, in v14's idiom.
 */
import { describe, expect, it } from "bun:test";
import { DeepSeekModelDialect } from "./deepseek-model-dialect.js";

const V4 = "deepseek-v4-flash";
const openai = (modelId: string) => new DeepSeekModelDialect(modelId, "openai-sse");

describe("DeepSeekModelDialect — explicit client off-switch (#612)", () => {
  it("V4: a client-disabled request reaches the wire as thinking.type=disabled", () => {
    const payload: any = { max_tokens: 256, thinking: { type: "disabled" } };
    openai(V4).prepareRequest(payload, { thinking: { type: "disabled" } });
    expect(payload.thinking).toEqual({ type: "disabled" });
    expect(payload.reasoning_effort).toBeUndefined();
  });

  it("V4: a client-disabled request carries no depth knob that would contradict the off-switch", () => {
    const payload: any = {
      max_tokens: 256,
      thinking: { type: "disabled" },
      reasoning_effort: "low",
    };
    openai(V4).prepareRequest(payload, { thinking: { type: "disabled" } });
    expect(payload.reasoning_effort).toBeUndefined();
  });

  it("V4: without any off-switch the thinking object is still stripped (unchanged)", () => {
    const payload: any = { max_tokens: 256, thinking: { type: "enabled", budget_tokens: 1 } };
    openai(V4).prepareRequest(payload, {});
    expect(payload.thinking).toBeUndefined();
  });

  it("V4: an explicit effort still wins and sets reasoning_effort", () => {
    const payload: any = { max_tokens: 256 };
    openai(V4).prepareRequest(payload, { output_config: { effort: "high" } });
    expect(payload.reasoning_effort).toBe("high");
  });

  it("legacy DeepSeek (V3.x): no knob — the off-switch is not fabricated", () => {
    const payload: any = { max_tokens: 256, thinking: { type: "disabled" } };
    openai("deepseek-v3.2").prepareRequest(payload, { thinking: { type: "disabled" } });
    expect(payload.thinking).toBeUndefined();
  });
});
