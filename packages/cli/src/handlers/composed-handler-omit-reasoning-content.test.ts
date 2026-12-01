/**
 * `omitReasoningContent` on the REQUEST path — a strict-schema backend must
 * not receive `reasoning_content` (Mistral answers HTTP 422 `extra_forbidden`
 * on `body.messages[N].assistant.reasoning_content`, which fails every turn
 * of a real thinking-mode conversation).
 *
 * Why this pin is handler-level. The helper (`stripReasoningContent`) and the
 * config → loader plumbing each had their own pins, and with the call in
 * ComposedHandler disabled every one of them stayed green (measured by the
 * coordinator on the merged tree, 2026-12-01): none of them looks at what
 * leaves the process. The seam that matters sits between `convertMessages` and
 * the wire, so this suite drives ComposedHandler end-to-end (Hono + stubbed
 * fetch, same harness shape as composed-handler-thinking-off.test.ts) and
 * asserts on the OUTBOUND body the transport sent.
 *
 * The converter writes the field whenever an assistant turn carries a thinking
 * block — load-bearing for backends that require it (DeepSeek, Kimi K2.5) and
 * wrong for the ones that validate strictly. Only the option tells the two
 * apart.
 */
import { describe, expect, test } from "bun:test";
import { Hono } from "hono";
import type { ProviderTransport } from "../providers/transport/types.js";
import { ComposedHandler } from "./composed-handler.js";

const MODEL = "strict-schema-model";

const THINKING = "the user asked for the time, I should answer directly";
const ANSWER = "It is noon.";

function makeTransport(): ProviderTransport {
  return {
    name: "test-strict",
    displayName: "Test Strict Schema",
    streamFormat: "openai-sse",
    overrideStreamFormat: () => "openai-sse" as any,
    getEndpoint: () => "http://upstream.test/v1/chat/completions",
    getHeaders: () => ({}),
  } as unknown as ProviderTransport;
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

/** A thinking-mode conversation: the assistant turn in history carries a thinking block. */
function request(thinkingText: string = THINKING): any {
  return {
    model: MODEL,
    max_tokens: 1024,
    stream: true,
    messages: [
      { role: "user", content: "what time is it?" },
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: thinkingText, signature: "sig-1" },
          { type: "text", text: ANSWER },
        ],
      },
      { role: "user", content: "and tomorrow?" },
    ],
  };
}

/** `omitReasoningContent` omitted from the options unless `value` is a boolean. */
async function run(clientPayload: any, value?: boolean): Promise<any> {
  let wireBody: any;
  const handler = new ComposedHandler(makeTransport(), MODEL, MODEL, 8473, {
    ...(typeof value === "boolean" ? { omitReasoningContent: value } : {}),
  });
  const app = new Hono();
  app.post("/v1/messages", async (c: any) => handler.handle(c, clientPayload));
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
      body: JSON.stringify(clientPayload),
      headers: { "content-type": "application/json" },
    });
    return wireBody;
  } finally {
    (globalThis as any).fetch = original;
  }
}

/** The outbound assistant turns, as the transport sent them. */
function assistantTurns(wire: any): any[] {
  return (wire?.messages ?? []).filter((m: any) => m.role === "assistant");
}

function messagesCarryingReasoning(wire: any): any[] {
  return (wire?.messages ?? []).filter((m: any) => "reasoning_content" in m);
}

describe("ComposedHandler — omitReasoningContent on the request path", () => {
  test("absent (the default): the reasoning_content the converter wrote reaches the wire", async () => {
    const wire = await run(request());
    expect(assistantTurns(wire)).toHaveLength(1);
    expect(assistantTurns(wire)[0].reasoning_content).toBe(THINKING);
  });

  test("false: same as absent — the field is kept", async () => {
    const wire = await run(request(), false);
    expect(assistantTurns(wire)[0].reasoning_content).toBe(THINKING);
  });

  test("true: no outbound message carries reasoning_content, and the turn itself is intact", async () => {
    const wire = await run(request(), true);
    expect(assistantTurns(wire)).toHaveLength(1);
    expect(messagesCarryingReasoning(wire)).toHaveLength(0);
    expect(assistantTurns(wire)[0].content).toBe(ANSWER);
    // The control for the two assertions above: the same request, option off,
    // does carry the field on exactly one message.
    const control = await run(request());
    expect(messagesCarryingReasoning(control)).toHaveLength(1);
  });

  test("true: an EMPTY reasoning_content is dropped too — Kimi gets the field even with no thinking text", async () => {
    const wire = await run(request(""), true);
    expect(assistantTurns(wire)[0].content).toBe(ANSWER);
    expect(messagesCarryingReasoning(wire)).toHaveLength(0);
  });

  test("empty thinking text, option off: the empty field IS on the wire (control)", async () => {
    const wire = await run(request(""));
    expect(messagesCarryingReasoning(wire)).toHaveLength(1);
    expect(assistantTurns(wire)[0].reasoning_content).toBe("");
  });
});
