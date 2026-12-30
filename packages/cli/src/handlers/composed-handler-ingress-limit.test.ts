import { expect, test } from "bun:test";
import { Hono } from "hono";
import { OpenAIAPIFormat } from "../adapters/openai-api-format.js";
import { declaredConnection, declaredWire } from "../providers/declared-wire.js";
import type { ProviderTransport } from "../providers/transport/types.js";
import { ComposedHandler } from "./composed-handler.js";
import { INGRESS_DEFAULT_LIMIT_CONTEXT_KEY } from "./shared/format/openai-request-to-anthropic.js";

test("the composed handler bounds only the ingress placeholder to its catalog ceiling", async () => {
  const endpoint = "http://127.0.0.1:19899/v1/chat/completions";
  const connection = declaredConnection(
    "test-ingress-limit",
    "fake",
    endpoint,
    declaredWire("chat-completions", undefined)
  );
  connection.maxOutputTokens = 8192;
  const transport: ProviderTransport = {
    name: "test-ingress-limit",
    displayName: "Ingress limit test",
    streamFormat: "openai-sse",
    getEndpoint: () => endpoint,
    getHeaders: async () => ({ "content-type": "application/json" }),
  };
  const handler = new ComposedHandler(transport, "fake", "fake", 0, {
    adapter: new OpenAIAPIFormat("fake"),
    connection,
  });
  const originalFetch = globalThis.fetch;
  const seen: any[] = [];
  try {
    globalThis.fetch = Object.assign(
      async (_input: any, init?: RequestInit) => {
        seen.push(JSON.parse(String(init?.body)));
        return new Response("captured", { status: 400 });
      },
      { preconnect: originalFetch.preconnect }
    ) as typeof fetch;
    const app = new Hono();
    app.post("/:kind", (c) => {
      if (c.req.param("kind") === "default")
        c.set(INGRESS_DEFAULT_LIMIT_CONTEXT_KEY as never, 16_384 as never);
      return handler.handle(c, {
        model: "fake",
        max_tokens: 16_384,
        messages: [{ role: "user", content: "hi" }],
      });
    });
    await (await app.request("/default", { method: "POST" })).text();
    await (await app.request("/explicit", { method: "POST" })).text();
    expect(seen).toHaveLength(2);
    expect(seen[0].max_tokens).toBe(8192);
    expect(seen[1].max_tokens).toBe(16_384);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
