/**
 * #1872 — the engine's OWN depth knob, carried from the OpenAI ingress.
 *
 * A client that writes `chat_template_kwargs.reasoning_effort` names the
 * engine's own knob (vLLM and its kin), not OpenAI's budget knob: the
 * converter folds only the top-level `reasoning_effort` into the house
 * `thinking` budget (#435). Before this port the nested field was dropped at
 * the edge and the engine applied its own default — measured 22/12 on `main`:
 * 296 output tokens through the hub against 117 for the same ask direct.
 *
 * These pins drive ComposedHandler end-to-end (Hono + stubbed fetch, the
 * harness shape of composed-handler-thinking-off.test.ts) and assert on the
 * OUTBOUND wire body the transport actually sent.
 *
 * The LANE is the point: a custom endpoint on the OpenAI wire takes the
 * client's field; a built-in provider speaks the same wire and takes nothing.
 * The wire is judged separately (a custom endpoint may declare
 * `streamFormat: "anthropic-sse"`), and the strict-schema skip is #1993's
 * and #783's.
 */
import { describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { BaseAPIFormat } from "../adapters/base-api-format.js";
import type { ProviderTransport } from "../providers/transport/types.js";
import { ComposedHandler } from "./composed-handler.js";
import { CLIENT_CHAT_TEMPLATE_REASONING_EFFORT_CONTEXT_KEY } from "./shared/format/openai-request-to-anthropic.js";

const MODEL = "swift-1.5-27b";

function makeTransport(wire: "openai-sse" | "anthropic-sse" = "openai-sse"): ProviderTransport {
  return {
    name: "test-vllm",
    displayName: "Test vLLM",
    streamFormat: wire,
    overrideStreamFormat: () => wire as any,
    getEndpoint: () => "http://upstream.test/v1/chat/completions",
    getHeaders: () => ({}),
  } as unknown as ProviderTransport;
}

/** An endpoint that already put its own depth on the wire (the declared wire's mapping). */
class EncodesItsOwnDepth extends BaseAPIFormat {
  constructor(
    model: string,
    private readonly value: string
  ) {
    super(model);
  }
  override prepareRequest(request: any): any {
    request.chat_template_kwargs = { reasoning_effort: this.value };
    return request;
  }
  processTextContent(textContent: string): any {
    return { cleanedText: textContent, extractedToolCalls: [], wasTransformed: false };
  }
  shouldHandle(): boolean {
    return true;
  }
  getName(): string {
    return "EncodesItsOwnDepth";
  }
}

function openaiUpstream(): Response {
  const chunk = (delta: unknown, finish: string | null) =>
    `data: ${JSON.stringify({
      id: "chatcmpl-test",
      object: "chat.completion.chunk",
      created: 1,
      model: MODEL,
      choices: [{ index: 0, delta, finish_reason: finish }],
    })}\n\n`;
  const body = `${chunk({ role: "assistant", content: "ok" }, null)}${chunk({}, "stop")}data: [DONE]\n\n`;
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

interface RunOpts {
  wire?: "openai-sse" | "anthropic-sse";
  adapter?: BaseAPIFormat;
  /** The LANE marker: a custom endpoint on an OpenAI-wire transport. */
  customOpenaiEndpoint?: boolean;
  omitReasoningContent?: boolean;
  /** What the ingress put in the Context; undefined = the native lane. */
  carried?: string;
}

async function run(opts?: RunOpts): Promise<any> {
  let wireBody: any;
  const handler = new ComposedHandler(makeTransport(opts?.wire), MODEL, MODEL, 8473, {
    ...(opts?.adapter ? { adapter: opts.adapter } : {}),
    ...(opts?.customOpenaiEndpoint ? { customOpenaiEndpoint: true } : {}),
    ...(opts?.omitReasoningContent ? { omitReasoningContent: true } : {}),
  });
  const app = new Hono();
  app.post("/v1/messages", async (c: any) => {
    if (opts?.carried !== undefined) {
      c.set(CLIENT_CHAT_TEMPLATE_REASONING_EFFORT_CONTEXT_KEY, opts.carried);
    }
    return handler.handle(c, {
      model: MODEL,
      max_tokens: 1024,
      stream: true,
      messages: [{ role: "user", content: "hello" }],
    });
  });
  const original = (globalThis as any).fetch;
  (globalThis as any).fetch = async (...args: any[]) => {
    const [a, b] = args;
    let raw: unknown;
    if (typeof Request !== "undefined" && a instanceof Request) raw = await a.clone().text();
    else raw = b?.body ?? a?.body;
    try {
      wireBody = typeof raw === "string" ? JSON.parse(raw) : raw;
    } catch {
      wireBody = raw;
    }
    return openaiUpstream();
  };
  try {
    await app.request("/v1/messages", {
      method: "POST",
      body: JSON.stringify({ model: MODEL }),
      headers: { "content-type": "application/json" },
    });
    return wireBody;
  } finally {
    (globalThis as any).fetch = original;
  }
}

describe("ComposedHandler — #1872 the client's own depth knob on the OpenAI wire", () => {
  test("U1: the carried value reaches the wire verbatim", async () => {
    const wire = await run({ customOpenaiEndpoint: true, carried: "low" });
    expect(wire.chat_template_kwargs).toEqual({ reasoning_effort: "low" });
  });

  test("U2: every known level is carried as spelled, never rewritten", async () => {
    for (const level of ["minimal", "low", "medium", "high", "xhigh", "max"]) {
      const wire = await run({ customOpenaiEndpoint: true, carried: level });
      expect(wire.chat_template_kwargs).toEqual({ reasoning_effort: level });
    }
  });

  test("U3: a lane that is not a custom endpoint writes nothing (the built-in stop condition)", async () => {
    const wire = await run({ carried: "low" });
    expect(wire.chat_template_kwargs).toBeUndefined();
  });

  test("U4: a custom endpoint on another wire writes nothing (the wire conjunct)", async () => {
    const wire = await run({
      customOpenaiEndpoint: true,
      carried: "low",
      wire: "anthropic-sse",
    });
    expect(wire.chat_template_kwargs).toBeUndefined();
  });

  test("U5: a strict-schema backend is never handed a new field (the skip)", async () => {
    const wire = await run({
      customOpenaiEndpoint: true,
      carried: "low",
      omitReasoningContent: true,
    });
    expect(wire.chat_template_kwargs).toBeUndefined();
  });

  test("U6: a depth already on the wire is kept — the endpoint's own declaration wins", async () => {
    const wire = await run({
      customOpenaiEndpoint: true,
      carried: "low",
      adapter: new EncodesItsOwnDepth(MODEL, "xhigh"),
    });
    expect(wire.chat_template_kwargs).toEqual({ reasoning_effort: "xhigh" });
  });

  test("U7: the native lane carries no key and writes nothing (its bytes are today's)", async () => {
    const wire = await run({ customOpenaiEndpoint: true });
    expect(wire.chat_template_kwargs).toBeUndefined();
  });

  test("U8: the knob is not a budget — no thinking block, no new top-level key", async () => {
    const wire = await run({ customOpenaiEndpoint: true, carried: "low" });
    expect(wire.thinking).toBeUndefined();
    expect(wire.reasoning_effort).toBeUndefined();
    expect(wire.enable_thinking).toBeUndefined();
    expect(Object.keys(wire).sort()).toEqual([
      "chat_template_kwargs",
      "max_tokens",
      "messages",
      "model",
      "stream",
    ]);
  });
});
