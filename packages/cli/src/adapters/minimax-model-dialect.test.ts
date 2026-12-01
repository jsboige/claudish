/**
 * MiniMaxModelDialect — M3.1-Flash thinking floor (#585), on v14's dialect.
 *
 * Flash cannot think less than adaptive: `thinking.type:"disabled"` on its
 * Anthropic wire is a 400/2013. `main` guards this at the end of a
 * `prepareRequest` override that reads a `ctx.wireFormat`; v14 has no such
 * context — the wire format is a CONSTRUCTOR argument, and the effort is
 * resolved from the catalog (`resolveEffortLevel`), not from a policy env.
 * So the guard lives in the Anthropic-wire hook itself, and the pins are
 * re-written in v14's idiom (ADD/ADD half of a #641 R3 port).
 *
 * v14-specific shape pinned here: `effort: none` maps to `disabled` for
 * every MiniMax — on Flash that mapping alone produced the 400.
 */
import { describe, expect, it } from "bun:test";
import { MiniMaxModelDialect } from "./minimax-model-dialect.js";

const FLASH = "MiniMax-M3.1-Flash";
const anthropic = (modelId: string) => new MiniMaxModelDialect(modelId, "anthropic-sse");
const openai = (modelId: string) => new MiniMaxModelDialect(modelId, "openai-sse");

describe("MiniMaxModelDialect — M3.1-Flash thinking floor (400/2013)", () => {
  it("a client-disabled request on Flash is rewritten to adaptive", () => {
    const payload: any = { max_tokens: 32000, thinking: { type: "disabled" } };
    anthropic(FLASH).prepareRequest(payload, { thinking: { type: "disabled" } });
    expect(payload.thinking).toEqual({ type: "adaptive" });
  });

  it("effort none on Flash lands on the floor, not on the 400", () => {
    const payload: any = { max_tokens: 32000 };
    anthropic(FLASH).prepareRequest(payload, { output_config: { effort: "none" } });
    expect(payload.thinking).toEqual({ type: "adaptive" });
  });

  it("M3 (non-Flash) keeps disabled — it accepts the off switch", () => {
    const payload: any = { max_tokens: 32000, thinking: { type: "disabled" } };
    anthropic("MiniMax-M3").prepareRequest(payload, { thinking: { type: "disabled" } });
    expect(payload.thinking).toEqual({ type: "disabled" });
  });

  it("effort none on M3 stays disabled", () => {
    const payload: any = { max_tokens: 32000 };
    anthropic("MiniMax-M3").prepareRequest(payload, { output_config: { effort: "none" } });
    expect(payload.thinking).toEqual({ type: "disabled" });
  });

  it("inert on the OpenAI wire — `thinking` is not the switch that endpoint reads", () => {
    const payload: any = { max_tokens: 32000, thinking: { type: "disabled" } };
    openai(FLASH).prepareRequest(payload, { thinking: { type: "disabled" } });
    expect(payload.thinking).toEqual({ type: "disabled" });
  });

  it("client adaptive passes through untouched", () => {
    const adaptive: any = { max_tokens: 32000, thinking: { type: "adaptive" } };
    anthropic(FLASH).prepareRequest(adaptive, { thinking: { type: "adaptive" } });
    expect(adaptive.thinking).toEqual({ type: "adaptive" });
  });

  it("client enabled + budget becomes adaptive on Flash AND on M3 — that is v14's effort mapping, not the floor", () => {
    const onFlash: any = { max_tokens: 32000, thinking: { type: "enabled", budget_tokens: 4096 } };
    anthropic(FLASH).prepareRequest(onFlash, {
      thinking: { type: "enabled", budget_tokens: 4096 },
    });
    const onM3: any = { max_tokens: 32000, thinking: { type: "enabled", budget_tokens: 4096 } };
    anthropic("MiniMax-M3").prepareRequest(onM3, {
      thinking: { type: "enabled", budget_tokens: 4096 },
    });
    expect(onFlash.thinking).toEqual(onM3.thinking);
    expect(onFlash.thinking).toEqual({ type: "adaptive" });
  });

  it("a higher effort on Flash is already adaptive — the floor changes nothing", () => {
    const payload: any = { max_tokens: 32000 };
    anthropic(FLASH).prepareRequest(payload, { output_config: { effort: "high" } });
    expect(payload.thinking).toEqual({ type: "adaptive" });
  });
});
