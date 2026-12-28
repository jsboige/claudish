/**
 * KimiModelDialect — the k3.1-pro disabled-thinking guard (#1551), on v14's dialect.
 *
 * K3.1 Pro answers HTTP 400 to `thinking.type:"disabled"` ("does not support
 * disabled thinking mode. Please enable thinking and try again"). On the hub
 * that is step 1 of the sonnet cascade, so every walk lost its rung: 33
 * refusals between 2026-12-02T23:26Z and 2026-12-07T20:17Z.
 *
 * `main` guards this at the end of a `prepareRequest` override that reads a
 * `ctx.wireFormat`; v14 has no such context — the wire format is a CONSTRUCTOR
 * argument, and the request hook is `applyAnthropicWireReasoning` (called only
 * on the Anthropic wire). So the guard lives at the end of that hook, on top of
 * `super` (the catalog-driven base), and the pins are re-written in v14's idiom
 * (ADD/ADD half of a #641 R3 port).
 *
 * v14-specific shape pinned here: `ComposedHandler` installs NO Kimi dialect —
 * neither by model name nor from the catalog's `moonshotai` vendor. On a catalog
 * connection step 5w strips `/thinking` and writes the wire's own decision after
 * any dialect ran, so a vendor arm there could not carry this guard. The one
 * composition that forwards the client's `thinking` as it came is the
 * Anthropic-compatible profile, which names this dialect by PROVIDER name
 * (`anthropicCompatDialect`). That wiring, and the wire pins, live in
 * `providers/anthropic-compat-dialect.test.ts`.
 */

import { describe, expect, it } from "bun:test";
import { ComposedHandler } from "../handlers/composed-handler.js";
import type { ProviderTransport } from "../providers/transport/types.js";
import { AnthropicAPIFormat } from "./anthropic-api-format.js";
import { resolveModelDialect } from "./dialect-manager.js";
import { KimiModelDialect } from "./kimi-model-dialect.js";

const anthropic = (modelId: string) => new KimiModelDialect(modelId, "anthropic-sse");
const openai = (modelId: string) => new KimiModelDialect(modelId, "openai-sse");

describe("KimiModelDialect — k3.1-pro disabled guard (#1551)", () => {
  it("a client-disabled request leaves with enabled and the house budget", () => {
    const payload: any = { max_tokens: 7200, thinking: { type: "disabled" } };
    anthropic("k3.1-pro").prepareRequest(payload, { thinking: { type: "disabled" } });
    expect(payload.thinking).toEqual({ type: "enabled", budget_tokens: 2048 });
  });

  it("the budget is clamped under max_tokens, not past it", () => {
    const payload: any = { max_tokens: 1500, thinking: { type: "disabled" } };
    anthropic("k3.1-pro").prepareRequest(payload, { thinking: { type: "disabled" } });
    expect(payload.thinking).toEqual({ type: "enabled", budget_tokens: 1499 });
  });

  it("no legal budget fits: the field is DROPPED — never left as disabled", () => {
    const payload: any = { max_tokens: 1000, thinking: { type: "disabled" } };
    anthropic("k3.1-pro").prepareRequest(payload, { thinking: { type: "disabled" } });
    // The transport serializes with JSON.stringify: an absent key is the wire proof.
    expect(JSON.parse(JSON.stringify(payload))).not.toHaveProperty("thinking");
  });

  it("another Kimi id keeps the client's disabled — per-model, not the family", () => {
    for (const id of ["kimi-k2-0905-preview", "kimi-for-coding"]) {
      const payload: any = { max_tokens: 7200, thinking: { type: "disabled" } };
      anthropic(id).prepareRequest(payload, payload);
      expect(payload.thinking).toEqual({ type: "disabled" });
    }
  });

  it("inert on the OpenAI wire — `thinking` is not the switch that endpoint reads", () => {
    const payload: any = { max_tokens: 7200, thinking: { type: "disabled" } };
    openai("k3.1-pro").prepareRequest(payload, payload);
    expect(payload.thinking).toEqual({ type: "disabled" });
  });

  it("adaptive and enabled pass through untouched", () => {
    const adaptive: any = { max_tokens: 7200, thinking: { type: "adaptive" } };
    anthropic("k3.1-pro").prepareRequest(adaptive, adaptive);
    expect(adaptive.thinking).toEqual({ type: "adaptive" });
    const enabled: any = { max_tokens: 7200, thinking: { type: "enabled", budget_tokens: 4096 } };
    anthropic("k3.1-pro").prepareRequest(enabled, enabled);
    expect(enabled.thinking).toEqual({ type: "enabled", budget_tokens: 4096 });
  });

  it("no wire format — inert (same scope guard as the MiniMax Flash rewrite)", () => {
    const payload: any = { max_tokens: 7200, thinking: { type: "disabled" } };
    new KimiModelDialect("k3.1-pro").prepareRequest(payload, payload);
    expect(payload.thinking).toEqual({ type: "disabled" });
  });
});

describe("DialectManager — Kimi resolution", () => {
  it("k3.1-pro resolves to KimiModelDialect, and the rewrite runs through it", () => {
    const adapter = resolveModelDialect("k3.1-pro", "anthropic-sse");
    expect(adapter.getName()).toBe("KimiModelDialect");
    const payload: any = { max_tokens: 7200, thinking: { type: "disabled" } };
    adapter.prepareRequest(payload, payload);
    expect(payload.thinking).toEqual({ type: "enabled", budget_tokens: 2048 });
  });

  it("the Kimi family resolves to it too (the quirk lives in one place)", () => {
    for (const id of ["kimi-for-coding", "kimi-k2-0905-preview"]) {
      expect(resolveModelDialect(id, "anthropic-sse").getName()).toBe("KimiModelDialect");
    }
  });

  it("no neighbouring dialect is stolen: MiniMax and GLM keep theirs", () => {
    expect(resolveModelDialect("MiniMax-M3.1-Flash", "anthropic-sse").getName()).toBe(
      "MiniMaxModelDialect"
    );
    expect(resolveModelDialect("glm-5", "anthropic-sse").getName()).toBe("GLMModelDialect");
  });
});

describe("ComposedHandler — no Kimi dialect from the catalog vendor (#1551, v14)", () => {
  const transport = {
    name: "test-kimi",
    displayName: "Test Kimi",
    streamFormat: "anthropic-sse",
    overrideStreamFormat: () => "anthropic-sse" as any,
    getEndpoint: () => "http://upstream.test/anthropic/v1/messages",
    getHeaders: () => ({}),
  } as unknown as ProviderTransport;

  it("vendor moonshotai installs NO Kimi dialect — step 5w owns the reasoning field there", () => {
    // A catalog connection always carries a wire into step 5w, which strips
    // `/thinking` and writes the wire's own decision AFTER any dialect ran: a
    // Kimi arm here would be inert for the guard it exists for (the wire pins
    // are in providers/anthropic-compat-dialect.test.ts). A k3.1-pro id alone
    // installs none either — the profile names the dialect, never the model.
    const handler = new ComposedHandler(transport, "k3.1-pro", "k3.1-pro", 8472, {
      adapter: new AnthropicAPIFormat("k3.1-pro"),
      connection: { vendor: "moonshotai" } as any,
    });
    expect((handler as any).resolvedDialect.getName()).toBe("DefaultAPIFormat");
  });

  it("an explicit dialect still wins — that is how the profile hands its own in", () => {
    const handler = new ComposedHandler(transport, "k3.1-pro", "k3.1-pro", 8472, {
      adapter: new AnthropicAPIFormat("k3.1-pro"),
      dialect: new KimiModelDialect("k3.1-pro", "anthropic-sse"),
    });
    const dialect = (handler as any).resolvedDialect;
    expect(dialect.getName()).toBe("KimiModelDialect");
    const payload: any = { max_tokens: 7200, thinking: { type: "disabled" } };
    dialect.prepareRequest(payload, payload);
    expect(payload.thinking).toEqual({ type: "enabled", budget_tokens: 2048 });
  });

  it("a handler without a connection keeps the default — the factory list does not decide here", () => {
    const handler = new ComposedHandler(transport, "k3.1-pro", "k3.1-pro", 8472, {
      adapter: new AnthropicAPIFormat("k3.1-pro"),
    });
    expect((handler as any).resolvedDialect.getName()).toBe("DefaultAPIFormat");
  });
});
