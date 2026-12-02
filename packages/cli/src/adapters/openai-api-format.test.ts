/**
 * OpenAIAPIFormat — outbound-body thinking contract (#399 exoneration).
 *
 * `main` holds this contract in a file of the same name (#438): for a
 * thinking-less request on a model the catalog does not know as a reasoning
 * model, the outbound body carries NO thinking-shaped field of any spelling.
 * That file was not carried onto `replatform/v14`; these pins re-write it in
 * v14's idiom (the wire format is a constructor argument, there is no
 * `PrepareRequestContext`) — the ADD/ADD half of a #641 R3c port.
 *
 * Why it matters: #399 measured frognano-4b reasoning from the first token
 * via the hub while the same prompt direct never thinks. The suspected locus
 * was "a field of the hub's outbound body flips the model's thinking
 * template" — exonerated: the body is neutral. If a future change starts
 * emitting thinking controls for every model, these pins fire.
 */
import { describe, expect, test } from "bun:test";
import { OpenAIAPIFormat } from "./openai-api-format.js";

/** The exact inbound body of capture req-1-11725 (07/10 19:39:33Z) — minimal. */
const R11725 = {
  model: "frognano-4b",
  max_tokens: 16,
  messages: [{ role: "user", content: [{ type: "text", text: "Reponds exactement: ok" }] }],
};

const THINKING_FIELDS = [
  "enable_thinking",
  "reasoning_effort",
  "thinking",
  "thinking_budget",
  "chat_template_kwargs",
];

function builtPayload(modelId: string, claudeRequest: any): any {
  const adapter = new OpenAIAPIFormat(modelId, "openai-sse");
  const messages = [{ role: "user", content: "Reponds exactement: ok" }];
  const payload = adapter.buildPayload(claudeRequest, messages, []);
  adapter.prepareRequest(payload, claudeRequest);
  return payload;
}

describe("OpenAIAPIFormat — #399: no thinking field leaves for a model the catalog does not mark as reasoning", () => {
  test("the r11725 body builds to neutral fields only", () => {
    const payload = builtPayload("frognano-4b", R11725);
    for (const field of THINKING_FIELDS) {
      expect(`${field}: ${field in payload}`).toBe(`${field}: false`);
    }
    expect(payload.model).toBe("frognano-4b");
    expect(payload.max_tokens).toBe(16);
  });

  test("an inbound `thinking` block does not become a thinking control", () => {
    const payload = builtPayload("frognano-4b", {
      ...R11725,
      thinking: { type: "enabled", budget_tokens: 2048 },
    });
    for (const field of THINKING_FIELDS) {
      expect(`${field}: ${field in payload}`).toBe(`${field}: false`);
    }
  });

  test("an explicit `output_config.effort` does not become a thinking control either", () => {
    const payload = builtPayload("frognano-4b", { ...R11725, output_config: { effort: "high" } });
    for (const field of THINKING_FIELDS) {
      expect(`${field}: ${field in payload}`).toBe(`${field}: false`);
    }
  });

  test("the catalogue's neutral-field list is the one measured (model, messages, max_tokens, temperature, stream)", () => {
    const keys = Object.keys(builtPayload("frognano-4b", R11725)).sort();
    for (const expected of ["max_tokens", "messages", "model", "temperature"]) {
      expect(`${expected}: ${keys.includes(expected)}`).toBe(`${expected}: true`);
    }
  });
});
