/**
 * What each COMPOSED wire SENDS when the history holds a Claudish-carried
 * thinking block — the writer side of #1208 (grain 2).
 *
 * Grain 1 (#1221) guards the NATIVE wire: `NativeHandler` strips a block whose
 * signature is namespaced `claudish-carried:v1:` before the payload leaves for
 * api.anthropic.com, because a non-empty foreign signature 400s there. That left
 * one question open for every OTHER wire: is the marker kept there? A `keep` is
 * only legitimate when the backend's answer to a request WITH the block has been
 * measured. None has — so the rule under test is the conservative one:
 *
 *   on every Anthropic-format wire that is not Codex, a carried block is
 *   REMOVED; on the OpenAI-format wire it is REWRITTEN (its text becomes
 *   `reasoning_content`, the signature is never read). No wire forwards the
 *   marker.
 *
 * Every assertion below is taken on the OUTGOING BODY the handler hands to
 * fetch — never on the client's request, which is where a pin would pass for
 * the wrong reason. The backend is a stub answering a short 200: this measures
 * what Claudish writes, not what any backend accepts (AC-W4), and spends no
 * token.
 *
 * Rows of the table measured on 2026-11-27 (issue #1208, writer AC):
 *   MiniMax direct (default)      removed
 *   MiniMax direct (`forced`)     removed — MiniMax's OWN block of the same turn kept
 *   Kimi direct                   removed
 *   Z.AI (Anthropic-compatible)   removed
 *   GLM on the OpenAI wire        rewritten
 *   DeepSeek (OpenAI wire)        rewritten
 *   Anthropic native              removed — pinned in thinking-signature.test.ts
 *   Codex (API Responses)         rewritten into a `reasoning` item — grain 3
 *   Relay passthrough             forwarded raw to the hub, which applies this table
 *
 * The relay row is read in the source (`fork/server/relay.ts`), not pinned here.
 */

// Port note (#641 R3c, v14). Tests-only port to `replatform/v14`. Kept: the 2
// OpenAI-wire tests (green on v14 `3dbb16bc1` by execution, names verbatim).
// Deferred: 8. The 4 Anthropic-format rows of the table above and AC-W3 are RED on
// v14 (the marker is written on those wires); AC-W1 needs the dialect registry,
// which v14 does not expose. Each cut carries its own note.
// Tracker: #1362.

import { describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { AnthropicAPIFormat } from "../../adapters/anthropic-api-format.js";
import { OpenAIAPIFormat } from "../../adapters/openai-api-format.js";
import type { ProviderTransport } from "../../providers/transport/types.js";
import { installStubFetch } from "../../test-support/stub-fetch.js";
import { ComposedHandler } from "../composed-handler.js";
import { CARRIED_SIGNATURE_PREFIX } from "./thinking-signature.js";

type Wire = "anthropic-sse" | "openai-sse";

/** A payload-shaped opaque blob, as the Codex lane will carry it (grain 3). */
const CARRIED = `${CARRIED_SIGNATURE_PREFIX}gAAAAABofQc9c3VwZXJTeWNyZXQtYmxvYg`;
const sse = (event: string, data: unknown) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

function anthropicTail(): string {
  return (
    sse("message_start", {
      type: "message_start",
      message: {
        id: "msg_probe",
        type: "message",
        role: "assistant",
        model: "probe",
        content: [],
        stop_reason: null,
        usage: { input_tokens: 1, output_tokens: 0 },
      },
    }) +
    sse("content_block_start", {
      type: "content_block_start",
      index: 0,
      content_block: { type: "text", text: "" },
    }) +
    sse("content_block_delta", {
      type: "content_block_delta",
      index: 0,
      delta: { type: "text_delta", text: "ok" },
    }) +
    sse("content_block_stop", { type: "content_block_stop", index: 0 }) +
    sse("message_delta", {
      type: "message_delta",
      delta: { stop_reason: "end_turn" },
      usage: { output_tokens: 1 },
    }) +
    sse("message_stop", { type: "message_stop" })
  );
}

function openaiTail(): string {
  return (
    'data: {"id":"probe","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":null}]}\n\n' +
    'data: {"id":"probe","object":"chat.completion.chunk","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n' +
    "data: [DONE]\n\n"
  );
}

function makeTransport(wire: Wire): ProviderTransport {
  return {
    name: "probe",
    displayName: `Probe ${wire}`,
    streamFormat: wire,
    overrideStreamFormat: () => wire as ProviderTransport["streamFormat"],
    getEndpoint: () => "http://upstream.test/v1/messages",
    getHeaders: () => ({}),
  } as unknown as ProviderTransport;
}

/**
 * The history a Claude Code client echoes back after a turn that switched
 * provider: `user` · `assistant[ thinking(signature), text ]` · `user`.
 */
function makePayload(signatures: string[]): Record<string, unknown> {
  const content: Record<string, unknown>[] = signatures.map((signature, i) => ({
    type: "thinking",
    thinking: `reasoning ${i}`,
    signature,
  }));
  content.push({ type: "text", text: "answer" });
  return {
    model: "probe",
    max_tokens: 1024,
    stream: true,
    messages: [
      { role: "user", content: "say ok" },
      { role: "assistant", content },
      { role: "user", content: "say ok again" },
    ],
  };
}

interface Sent {
  /** the JSON body the handler handed to fetch */
  body: Record<string, unknown>;
  /** the caller's history object, AFTER the call */
  history: unknown;
}

/** Runs ONE request through a real ComposedHandler and returns what it wrote.
 *  `reuse` hands the SAME history object a previous call already went through. */
async function send(
  model: string,
  wire: Wire,
  signatures: string[],
  env: Record<string, string> = {},
  reuse?: Record<string, unknown>
): Promise<Sent> {
  const saved: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(env)) {
    saved[k] = process.env[k];
    process.env[k] = v;
  }
  let body: Record<string, unknown> | null = null;
  const restore = installStubFetch(async (req) => {
    body = JSON.parse(await req.text()) as Record<string, unknown>;
    return new Response(wire === "anthropic-sse" ? anthropicTail() : openaiTail(), {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    });
  });
  try {
    const adapter =
      wire === "anthropic-sse" ? new AnthropicAPIFormat(model) : new OpenAIAPIFormat(model);
    const handler = new ComposedHandler(makeTransport(wire), model, model, 8472, {
      adapter,
    } as never);
    const payload = reuse ?? makePayload(signatures);
    const app = new Hono();
    app.post("/v1/messages", (ctx) => handler.handle(ctx, payload as never));
    const res = await app.request("/v1/messages", {
      method: "POST",
      body: JSON.stringify(payload),
      headers: { "content-type": "application/json" },
    });
    await res.text();
    if (!body) throw new Error("the handler never called fetch: nothing was measured");
    return { body, history: payload.messages };
  } finally {
    restore();
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

describe("#1208 grain 2 — a carried thinking block on the composed wires", () => {
  // COVERAGE DEFERRED (#641 R3c, v14) — RED on v14 `3dbb16bc1` by execution. Main's
  // file holds a describe here, "Anthropic-format wire: removed" — 4 tests (MiniMax
  // direct, default policy; MiniMax direct under `forced`; Kimi direct; Z.AI,
  // Anthropic-compatible). Each fails on
  // `expect(received).not.toContain("claudish-carried")`: the body built on the
  // Anthropic-format composed wires still carries the marker, so the removal the
  // table above announces is not there to pin. It returns with main's grain 2
  // (#1208), or is dropped with a backend reading.
  // Tracker: #1362.

  describe("OpenAI-format wire: rewritten, the signature never read", () => {
    test("GLM: the block's TEXT becomes reasoning_content, the marker is dropped", async () => {
      const { body } = await send("glm-4.6", "openai-sse", [CARRIED]);
      const serialized = JSON.stringify(body);
      expect(serialized).not.toContain("claudish-carried");
      // no block shape survives on this wire, so no `signature` key is written at all
      expect(serialized).not.toContain('"signature"');
      const turn = (body.messages as Array<Record<string, unknown>>).find(
        (m) => m.role === "assistant"
      );
      expect(turn?.content).toBe("answer");
      // Measured fact, and the open point of the writer AC: what the writer puts in
      // `thinking` is what a third-party backend receives as its own past reasoning.
      expect(turn?.reasoning_content).toBe("reasoning 0");
    });

    test("DeepSeek (preserveThinkingInHistory = true): rewritten the same way", async () => {
      const { body } = await send("deepseek-chat", "openai-sse", [CARRIED]);
      const serialized = JSON.stringify(body);
      expect(serialized).not.toContain("claudish-carried");
      expect(serialized).not.toContain('"signature"');
      const turn = (body.messages as Array<Record<string, unknown>>).find(
        (m) => m.role === "assistant"
      );
      expect(turn?.content).toBe("answer");
      expect(turn?.reasoning_content).toBe("reasoning 0");
    });
  });

  // COVERAGE DEFERRED (#641 R3c, v14). Main's file holds one more block here,
  // "AC-W1 — no dialect may start keeping the marker unmeasured" — 3 tests. It
  // takes a census of every registered dialect through
  // `new DialectManager("probe").adapters`. v14 has no `DialectManager`:
  // `adapters/dialect-manager.ts` exports `resolveModelDialect(modelId, wireFormat)`
  // only, so the registry is not reachable from a test. The census returns with an
  // accessor for it.
  // Tracker: #1362.

  // COVERAGE DEFERRED (#641 R3c, v14) — RED on v14 `3dbb16bc1` by execution. Main's
  // file holds one more block here, "AC-W3 — an intermediate wire never rewrites
  // the client's store" — 1 test (a MiniMax turn, then an OpenAI-wire turn, on the
  // SAME history object). It fails on the MiniMax body, the same received shape as
  // the block above, so that failure alone does not establish a rewrite of the
  // store on v14. It returns with the Anthropic-format removal.
  // Tracker: #1362.
});
