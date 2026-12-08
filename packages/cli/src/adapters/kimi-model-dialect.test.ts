/**
 * KimiModelDialect — the k3.1-pro disabled-thinking guard (#1551).
 *
 * K3.1 Pro answers HTTP 400 to `thinking.type:"disabled"` ("does not support
 * disabled thinking mode. Please enable thinking and try again"). On the hub
 * that is step 1 of the sonnet cascade, so every walk lost its rung: 33
 * refusals between 2026-12-02T23:26Z and 2026-12-07T20:17Z. The value comes
 * from the CLIENT (an OpenAI-SDK caller sends `enable_thinking:false`, the
 * ingress maps it to `{type:"disabled"}`); the anthropic-compatible Kimi wire
 * used to forward it verbatim.
 *
 * The rewrite is `enabled` + a legal budget (Kimi's own wording asks for it),
 * clamped like the ingress does, and it is PER MODEL — every other Kimi id
 * keeps whatever the client sent.
 */

import { describe, expect, it } from "bun:test";
import { DialectManager } from "./dialect-manager.js";
import { KimiModelDialect } from "./kimi-model-dialect.js";

const ANTHROPIC = { wireFormat: "anthropic-sse" as const };
const OPENAI = { wireFormat: "openai-sse" as const };

const k31 = () => new KimiModelDialect("k3.1-pro");

describe("KimiModelDialect — k3.1-pro disabled guard (#1551)", () => {
  it("a client-disabled request leaves with enabled and the house budget", () => {
    const payload: any = { max_tokens: 7200, thinking: { type: "disabled" } };
    k31().prepareRequest(payload, { thinking: { type: "disabled" } }, ANTHROPIC);
    expect(payload.thinking).toEqual({ type: "enabled", budget_tokens: 2048 });
  });

  it("the budget is clamped under max_tokens, not past it", () => {
    const payload: any = { max_tokens: 1500, thinking: { type: "disabled" } };
    k31().prepareRequest(payload, { thinking: { type: "disabled" } }, ANTHROPIC);
    expect(payload.thinking).toEqual({ type: "enabled", budget_tokens: 1499 });
  });

  it("no legal budget fits: the field is DROPPED — never left as disabled", () => {
    const payload: any = { max_tokens: 1000, thinking: { type: "disabled" } };
    k31().prepareRequest(payload, { thinking: { type: "disabled" } }, ANTHROPIC);
    // The transport serializes with JSON.stringify: an absent key is the wire proof.
    expect(JSON.parse(JSON.stringify(payload))).not.toHaveProperty("thinking");
  });

  it("another Kimi id keeps the client's disabled — per-model, not the family", () => {
    for (const id of ["kimi-k2-0905-preview", "kimi-for-coding"]) {
      const payload: any = { max_tokens: 7200, thinking: { type: "disabled" } };
      new KimiModelDialect(id).prepareRequest(payload, payload, ANTHROPIC);
      expect(payload.thinking).toEqual({ type: "disabled" });
    }
  });

  it("inert on the OpenAI wire — `thinking` is not the switch that endpoint reads", () => {
    const payload: any = { max_tokens: 7200, thinking: { type: "disabled" } };
    k31().prepareRequest(payload, payload, OPENAI);
    expect(payload.thinking).toEqual({ type: "disabled" });
  });

  it("adaptive and enabled pass through untouched", () => {
    const adaptive: any = { max_tokens: 7200, thinking: { type: "adaptive" } };
    k31().prepareRequest(adaptive, adaptive, ANTHROPIC);
    expect(adaptive.thinking).toEqual({ type: "adaptive" });
    const enabled: any = { max_tokens: 7200, thinking: { type: "enabled", budget_tokens: 4096 } };
    k31().prepareRequest(enabled, enabled, ANTHROPIC);
    expect(enabled.thinking).toEqual({ type: "enabled", budget_tokens: 4096 });
  });

  it("no ctx — inert (same scope guard as the MiniMax Flash rewrite)", () => {
    const payload: any = { max_tokens: 7200, thinking: { type: "disabled" } };
    k31().prepareRequest(payload, payload);
    expect(payload.thinking).toEqual({ type: "disabled" });
  });
});

describe("DialectManager — Kimi resolution", () => {
  it("k3.1-pro resolves to KimiModelDialect, and the rewrite runs through it", () => {
    const adapter = new DialectManager("k3.1-pro").getAdapter();
    expect(adapter.getName()).toBe("KimiModelDialect");
    const payload: any = { max_tokens: 7200, thinking: { type: "disabled" } };
    adapter.prepareRequest(payload, payload, ANTHROPIC);
    expect(payload.thinking).toEqual({ type: "enabled", budget_tokens: 2048 });
  });

  it("the Kimi family resolves to it too (the quirk lives in one place)", () => {
    for (const id of ["kimi-for-coding", "kimi-k2-0905-preview"]) {
      expect(new DialectManager(id).getAdapter().getName()).toBe("KimiModelDialect");
    }
  });

  it("no neighbouring dialect is stolen: MiniMax and GLM keep theirs", () => {
    expect(new DialectManager("MiniMax-M3.1-Flash").getAdapter().getName()).toBe(
      "MiniMaxModelDialect"
    );
    expect(new DialectManager("glm-5").getAdapter().getName()).toBe("GLMModelDialect");
  });
});
