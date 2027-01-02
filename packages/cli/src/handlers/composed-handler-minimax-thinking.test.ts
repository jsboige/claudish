/**
 * #237 review — the MiniMax thinking filter, driven through ComposedHandler.
 *
 * ComposedHandler hands the anthropic-sse parser the MODEL dialect (whose
 * shouldFilterThinking() is true for MiniMax) plus `clientRequestedThinking`,
 * and the parser strips only what the client did not ask for. The parser-level
 * tests in format-translation.test.ts pass that flag directly, so they cannot
 * see how the handler COMPUTES it: an `=== "enabled"` predicate there made an
 * `adaptive` client lose the thinking blocks MiniMax produced for it (MiniMax
 * honors adaptive — live probe 2026-09-23). Non-vacuity: reverting the handler
 * line to `claudeRequest?.thinking?.type === "enabled"` turns the adaptive
 * test red.
 *
 * #2071 (v15): the dialect is composed EXPLICITLY in `run()`. v15 never picks
 * a dialect by model name — the catalog connection (`vendor: "minimax"`) and,
 * since #2059, the Anthropic-compatible profile supply it in production — and
 * only the leaf predicate (`client-thinking.ts`) had been carried over: nothing
 * read it. With no dialect in the composition nothing filtered, so the two
 * "receives its thinking blocks" rows were green while a real client lost its
 * reasoning. Composed with the MiniMax dialect on the unmodified tree they go
 * red (4 fail / 4 pass), which is the measurement #2071 asked for first.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { AnthropicAPIFormat } from "../adapters/anthropic-api-format.js";
import type { BaseAPIFormat } from "../adapters/base-api-format.js";
import { MiniMaxModelDialect } from "../adapters/minimax-model-dialect.js";
import type { ProviderTransport } from "../providers/transport/types.js";
import { ForcedMiniMaxDialect } from "../test-support/forced-minimax-dialect.js";
import { ComposedHandler } from "./composed-handler.js";

const MODEL = "MiniMax-M3";

function makeTransport(): ProviderTransport {
  return {
    name: "test-minimax",
    displayName: "Test MiniMax",
    streamFormat: "anthropic-sse",
    overrideStreamFormat: () => "anthropic-sse" as any,
    getEndpoint: () => "http://upstream.test/anthropic/v1/messages",
    getHeaders: () => ({}),
  } as unknown as ProviderTransport;
}

const sse = (event: string, data: unknown) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

/** What MiniMax streams when it reasons: a thinking block, then the answer.
 *  `withSignature` adds the signature_delta M3 emits after its thinking —
 *  the part the client needs to legally echo the block back (#295). */
function upstreamWithThinking(withSignature = false): Response {
  const signature = withSignature
    ? sse("content_block_delta", {
        type: "content_block_delta",
        index: 0,
        delta: { type: "signature_delta", signature: "sig-abc123" },
      })
    : "";
  const body =
    sse("message_start", {
      type: "message_start",
      message: {
        id: "msg_mm",
        type: "message",
        role: "assistant",
        model: MODEL,
        content: [],
        stop_reason: null,
        usage: { input_tokens: 5, output_tokens: 0 },
      },
    }) +
    sse("content_block_start", {
      type: "content_block_start",
      index: 0,
      content_block: { type: "thinking", thinking: "" },
    }) +
    sse("content_block_delta", {
      type: "content_block_delta",
      index: 0,
      delta: { type: "thinking_delta", thinking: "reasoning here" },
    }) +
    signature +
    sse("content_block_stop", { type: "content_block_stop", index: 0 }) +
    sse("content_block_start", {
      type: "content_block_start",
      index: 1,
      content_block: { type: "text", text: "" },
    }) +
    sse("content_block_delta", {
      type: "content_block_delta",
      index: 1,
      delta: { type: "text_delta", text: "It's 12:00." },
    }) +
    sse("content_block_stop", { type: "content_block_stop", index: 1 }) +
    sse("message_delta", {
      type: "message_delta",
      delta: { stop_reason: "end_turn" },
      usage: { output_tokens: 9 },
    }) +
    sse("message_stop", { type: "message_stop" });
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

async function run(thinking: unknown, withSignature = false): Promise<string> {
  const handler = new ComposedHandler(makeTransport(), MODEL, MODEL, 8472, {
    adapter: new AnthropicAPIFormat(MODEL),
    dialect: new MiniMaxModelDialect(MODEL, "anthropic-sse"),
  });
  const payload: any = {
    model: MODEL,
    max_tokens: 1024,
    stream: true,
    messages: [{ role: "user", content: "What time is it?" }],
  };
  if (thinking !== undefined) payload.thinking = thinking;
  const app = new Hono();
  app.post("/v1/messages", async (c: any) => handler.handle(c, payload));
  const original = (globalThis as any).fetch;
  (globalThis as any).fetch = async () => upstreamWithThinking(withSignature);
  try {
    const res = await app.request("/v1/messages", {
      method: "POST",
      body: JSON.stringify(payload),
      headers: { "content-type": "application/json" },
    });
    return await res.text();
  } finally {
    (globalThis as any).fetch = original;
  }
}

describe("MiniMax thinking filter through ComposedHandler (#237 review)", () => {
  const saved = process.env.CLAUDISH_MINIMAX_THINKING;
  afterEach(() => {
    if (saved === undefined) delete process.env.CLAUDISH_MINIMAX_THINKING;
    else process.env.CLAUDISH_MINIMAX_THINKING = saved;
  });

  test("adaptive client receives the thinking blocks it asked for", async () => {
    delete process.env.CLAUDISH_MINIMAX_THINKING;
    const body = await run({ type: "adaptive" });
    expect(body).toContain("thinking_delta");
    expect(body).toContain("It's 12:00.");
  });

  test("enabled client receives its thinking blocks", async () => {
    delete process.env.CLAUDISH_MINIMAX_THINKING;
    const body = await run({ type: "enabled", budget_tokens: 1024 });
    expect(body).toContain("thinking_delta");
    expect(body).toContain("It's 12:00.");
  });

  // #2071: un-skipped. It is the other side of the port — the dialect is
  // composed, the client said `disabled`, so the filter runs. Red when the
  // clause in anthropic-sse.ts stops consulting the dialect.
  test("disabled client gets the answer without the unrequested thinking", async () => {
    delete process.env.CLAUDISH_MINIMAX_THINKING;
    const body = await run({ type: "disabled" });
    expect(body).not.toContain("thinking_delta");
    expect(body).toContain("It's 12:00.");
    expect(body).toContain("message_stop");
  });
});

describe("forced policy passes thinking blocks through (#295 chain)", () => {
  const saved = process.env.CLAUDISH_MINIMAX_THINKING;
  afterEach(() => {
    if (saved === undefined) delete process.env.CLAUDISH_MINIMAX_THINKING;
    else process.env.CLAUDISH_MINIMAX_THINKING = saved;
  });

  // The chain, as bisected live in #295: M3 only (re)starts thinking on a
  // tool-continuation turn when the preceding assistant turn carries its
  // preserved thinking block (T4c). Under `forced` the proxy makes the model
  // think for a client that did not ask — so the response's thinking block
  // (and its signature, without which the client cannot legally echo it)
  // must REACH the client, or it can never hold, echo, and restart the chain.
  //
  // Ported on this base by #641 D4 (02/01): `shouldFilterThinking()` follows
  // the policy again, read from `CLAUDISH_MINIMAX_THINKING`. Both rows were
  // skipped while nothing read the switch — on the unmodified tree they are
  // red for the same reason as they were on v14: a silent client receives no
  // thinking block whatever the env line says.
  test("forced + client silent: the thinking block and signature reach the client", async () => {
    process.env.CLAUDISH_MINIMAX_THINKING = "forced";
    const body = await run(undefined, true);
    expect(body).toContain("thinking_delta");
    expect(body).toContain("signature_delta");
    expect(body).toContain("sig-abc123");
    expect(body).toContain("It's 12:00.");
    expect(body).toContain("message_stop");
  });

  test("forced:n budget variant behaves the same", async () => {
    process.env.CLAUDISH_MINIMAX_THINKING = "forced:8000";
    const body = await run(undefined);
    expect(body).toContain("thinking_delta");
    expect(body).toContain("message_stop");
  });

  // The two effort spellings open the same filter: M3.1-Flash always thinks,
  // and they target that model (`main`'s rule).
  test.each(["effort:medium", "default:high"])(
    "%s passes the thinking block too",
    async (value) => {
      process.env.CLAUDISH_MINIMAX_THINKING = value;
      const body = await run(undefined, true);
      expect(body).toContain("thinking_delta");
      expect(body).toContain("sig-abc123");
    }
  );

  // The values that do not make the model think keep the filter shut.
  test.each(["disabled", "passthrough", "bogus"])(
    "%s keeps the unrequested thinking stripped",
    async (value) => {
      process.env.CLAUDISH_MINIMAX_THINKING = value;
      const body = await run(undefined);
      expect(body).not.toContain("thinking_delta");
      expect(body).toContain("It's 12:00.");
    }
  );

  // The filter's original purpose stands for a client that did not ask:
  // the leak this filter exists for. #2071 un-skipped the row and dropped
  // "passthrough policy" from its name — there is no policy on v15; what is
  // measured is the dialect's filter against a silent client.
  test("silent client: unrequested thinking still stripped", async () => {
    delete process.env.CLAUDISH_MINIMAX_THINKING;
    const body = await run(undefined);
    expect(body).not.toContain("thinking_delta");
    expect(body).toContain("It's 12:00.");
    expect(body).toContain("message_stop");
  });
});

// #324 B1 — the SECOND filter of the #295 chain: the RETURN trip. #295 let a
// `forced` response carry its thinking block to the client; ComposedHandler's
// history strip (the preserveThinkingInHistory gate) then removed the block
// the client echoed back before it reached M3 — measured by the coordinator
// with a disposable probe: `FORWARDED assistant[1] block types: ["tool_use"]`.
// These tests run the two-turn route and inspect the UPSTREAM REQUEST BODY
// (what the stubbed fetch actually received), not the client-facing SSE.
//
// Signature shapes are the production ones: M3's implicit signature is the
// SHA-256 of the empty string (fixtures minimax-m3-anthropic-implicit-
// signature r10324/r10416); an Anthropic signature is a long opaque base64
// blob (the cascade-switch foreign block: an Opus session that fell to a
// MiniMax step carries those in its history).
const M3_SIG = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
const ANTHROPIC_BLOB =
  "Eo8BCpoKBgcKBWRvbGxhEgxPcmljZSB0b2tlbjKgAZf2hkh6gH0S2kJDZm9vYmFyYmF6cXV1eDNjdmJubWw4cHl0enIxOXF3dHFvcnN0dXYzeHl6MjBzdHJpbmdfZm9vYmFy";

function upstreamPlainText(): Response {
  const body =
    sse("message_start", {
      type: "message_start",
      message: {
        id: "msg_mm2",
        type: "message",
        role: "assistant",
        model: MODEL,
        content: [],
        stop_reason: null,
        usage: { input_tokens: 5, output_tokens: 0 },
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
      delta: { type: "text_delta", text: "Done." },
    }) +
    sse("content_block_stop", { type: "content_block_stop", index: 0 }) +
    sse("message_delta", {
      type: "message_delta",
      delta: { stop_reason: "end_turn" },
      usage: { output_tokens: 3 },
    }) +
    sse("message_stop", { type: "message_stop" });
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

/** Drive ONE payload through a fresh ComposedHandler with the M3-signature
 *  upstream (turn-1 shape) or a plain answer (turn-2 shape), capturing every
 *  upstream REQUEST body the stubbed fetch received.
 *
 *  The MiniMax dialect is composed EXPLICITLY (#1362). These are the inbound
 *  rows of the #324 B1 chain, and the history strip consults
 *  `preserveThinkingBlock()` on the dialect — which v14 never picks by model
 *  NAME (a catalog connection's `vendor: "minimax"` supplies it in production).
 *  Without it the composition carries `AnthropicAPIFormat` alone, the unsigned
 *  block below is foreign to everything in it, and the strip removes it.
 *
 *  The caller picks the dialect STATE (`MiniMaxModelDialect` = emit filter on,
 *  `ForcedMiniMaxDialect` = off, what main's `forced` produces), because the
 *  inbound exemption is gated on that filter. The emit-side harness (`run`) is
 *  left as it was: it measures the parser, not the strip. */
async function runCaptured(
  payload: any,
  upstream: () => Response,
  dialect: BaseAPIFormat,
  model: string = MODEL
): Promise<any[]> {
  const handler = new ComposedHandler(makeTransport(), model, model, 8472, {
    adapter: new AnthropicAPIFormat(model),
    dialect,
  });
  const upstreamBodies: any[] = [];
  const app = new Hono();
  app.post("/v1/messages", async (c: any) => handler.handle(c, payload));
  const original = (globalThis as any).fetch;
  (globalThis as any).fetch = async (_url: unknown, init?: { body?: any }) => {
    upstreamBodies.push(JSON.parse(init?.body));
    return upstream();
  };
  try {
    const res = await app.request("/v1/messages", {
      method: "POST",
      body: JSON.stringify(payload),
      headers: { "content-type": "application/json" },
    });
    await res.text();
  } finally {
    (globalThis as any).fetch = original;
  }
  return upstreamBodies;
}

/** All thinking blocks in the upstream request body, across assistant turns. */
function upstreamThinkingBlocks(upstreamBody: any): any[] {
  const blocks: any[] = [];
  for (const msg of upstreamBody?.messages ?? []) {
    if (msg.role === "assistant" && Array.isArray(msg.content)) {
      for (const block of msg.content) if (block.type === "thinking") blocks.push(block);
    }
  }
  return blocks;
}

describe("forced history round-trip: the echoed M3 block reaches the upstream (#324 B1)", () => {
  const saved = process.env.CLAUDISH_MINIMAX_THINKING;
  afterEach(() => {
    if (saved === undefined) delete process.env.CLAUDISH_MINIMAX_THINKING;
    else process.env.CLAUDISH_MINIMAX_THINKING = saved;
  });

  // The two-turn chain: turn 1 hands the block (and its signature) to the
  // client; turn 2 is what the client sends back once it holds the block —
  // assistant [thinking(M3 sig), tool_use] + the tool_result turn. The strip
  // used to remove the thinking block here, so M3 never saw its own block
  // and fell back to the mute T4a shape. The env line is main's setup and is
  // inert on v14; the state that matters is the composed dialect's emit filter.
  test("turn 2 upstream body carries the echoed M3 thinking block, signature included", async () => {
    process.env.CLAUDISH_MINIMAX_THINKING = "forced";
    const turn2: any = {
      model: MODEL,
      max_tokens: 32000,
      stream: true,
      messages: [
        { role: "user", content: "What time is it?" },
        {
          role: "assistant",
          content: [
            {
              type: "thinking",
              thinking: "the user asks the time; call the clock tool",
              signature: M3_SIG,
            },
            { type: "tool_use", id: "toolu_1", name: "clock", input: {} },
          ],
        },
        {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "12:00" }],
        },
      ],
    };
    const bodies = await runCaptured(
      turn2,
      upstreamPlainText,
      new ForcedMiniMaxDialect(MODEL, "anthropic-sse")
    );
    expect(bodies.length).toBe(1);
    const thinking = upstreamThinkingBlocks(bodies[0]);
    expect(thinking.length).toBe(1);
    expect(thinking[0].signature).toBe(M3_SIG);
    expect(thinking[0].thinking).toBe("the user asks the time; call the clock tool");
    // the sibling block survives structurally too
    const assistant = bodies[0].messages.find((m: any) => m.role === "assistant");
    expect(assistant.content.map((b: any) => b.type)).toEqual(["thinking", "tool_use"]);
  });

  // #295 also INJECTS the request-side thinking knob under the forced policy.
  // `main` sends `{type:"enabled", budget_tokens:16000}`; this base's MiniMax
  // vocabulary is `adaptive` and the API documents no budget field, so that is
  // what the dialect writes for a composition with no known wire (on a known
  // wire the wire's own on switch is the spelling: `wire-request.minimax-
  // operator-thinking.test.ts`).
  test("forced request-side injection: the upstream body asks for adaptive (#295)", async () => {
    process.env.CLAUDISH_MINIMAX_THINKING = "forced";
    const turn2: any = {
      model: MODEL,
      max_tokens: 32000,
      stream: true,
      messages: [
        { role: "user", content: "What time is it?" },
        {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "call the clock tool", signature: M3_SIG },
            { type: "tool_use", id: "toolu_1", name: "clock", input: {} },
          ],
        },
        {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "12:00" }],
        },
      ],
    };
    const bodies = await runCaptured(
      turn2,
      upstreamPlainText,
      new ForcedMiniMaxDialect(MODEL, "anthropic-sse")
    );
    expect(bodies[0].thinking).toEqual({ type: "adaptive" });
  });

  // The strip's raison d'être: a FOREIGN thinking block (Anthropic blob
  // signature, the cascade-switch shape — Opus session fell to a MiniMax
  // step) is still removed, while M3's own block in the same history
  // survives. Signature shape is the discriminant, not blanket preservation.
  //
  // Re-enabled on v14 by #1362 (the history strip is back), in the dialect
  // state where the exemption can open at all (emit filter off). Removing the
  // `isHex64Signature()` check from the dialect turns this row red: the Opus
  // blob survives.
  test("a foreign Anthropic-signed block in the same history is still stripped under forced", async () => {
    process.env.CLAUDISH_MINIMAX_THINKING = "forced";
    const history: any = {
      model: MODEL,
      max_tokens: 32000,
      stream: true,
      messages: [
        { role: "user", content: "Draft a plan" },
        {
          role: "assistant",
          content: [
            {
              type: "thinking",
              thinking: "opus reasoning that predates the switch",
              signature: ANTHROPIC_BLOB,
            },
            { type: "text", text: "Plan v1" },
          ],
        },
        { role: "user", content: "Refine it with the clock" },
        {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "call the clock tool", signature: M3_SIG },
            { type: "tool_use", id: "toolu_2", name: "clock", input: {} },
          ],
        },
        {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "toolu_2", content: "12:00" }],
        },
      ],
    };
    const bodies = await runCaptured(
      history,
      upstreamPlainText,
      new ForcedMiniMaxDialect(MODEL, "anthropic-sse")
    );
    const thinking = upstreamThinkingBlocks(bodies[0]);
    expect(thinking.length).toBe(1);
    expect(thinking[0].signature).toBe(M3_SIG);
    expect(JSON.stringify(bodies[0])).not.toContain("opus reasoning that predates the switch");
    expect(JSON.stringify(bodies[0])).not.toContain(ANTHROPIC_BLOB);
  });

  // Unsigned blocks are M2.5's own shape (m25 turns 2-3 carry no signature)
  // and Anthropic never emits unsigned thinking — preserve them.
  test("an unsigned MiniMax block (m25 turn-2/3 shape) also survives the strip", async () => {
    process.env.CLAUDISH_MINIMAX_THINKING = "forced";
    const history: any = {
      model: MODEL,
      max_tokens: 32000,
      stream: true,
      messages: [
        { role: "user", content: "What time is it?" },
        {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "unsigned m25 reasoning" },
            { type: "text", text: "It's 12:00." },
          ],
        },
        { role: "user", content: "thanks" },
      ],
    };
    const bodies = await runCaptured(
      history,
      upstreamPlainText,
      new ForcedMiniMaxDialect(MODEL, "anthropic-sse")
    );
    const thinking = upstreamThinkingBlocks(bodies[0]);
    expect(thinking.length).toBe(1);
    expect(thinking[0].thinking).toBe("unsigned m25 reasoning");
  });

  // Unforced policies keep today's behavior exactly: everything stripped.
  // Re-enabled on v14 by #1362 — this is now the DEFAULT state of the branch's
  // own dialect, which returns `shouldFilterThinking() === true` unconditionally,
  // so `preserveThinkingBlock` is shut for every block. (The env line is main's
  // setup and is read by nothing here.)
  test("passthrough policy: the echoed M3 block is still stripped (unchanged default)", async () => {
    delete process.env.CLAUDISH_MINIMAX_THINKING;
    const history: any = {
      model: MODEL,
      max_tokens: 32000,
      stream: true,
      messages: [
        { role: "user", content: "What time is it?" },
        {
          role: "assistant",
          content: [
            {
              type: "thinking",
              thinking: "the user asks the time; call the clock tool",
              signature: M3_SIG,
            },
            { type: "tool_use", id: "toolu_1", name: "clock", input: {} },
          ],
        },
        {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "12:00" }],
        },
      ],
    };
    const bodies = await runCaptured(
      history,
      upstreamPlainText,
      new MiniMaxModelDialect(MODEL, "anthropic-sse")
    );
    expect(upstreamThinkingBlocks(bodies[0]).length).toBe(0);
  });
});

// #641 D4 (02/01) — the REQUEST half of `CLAUDISH_MINIMAX_THINKING`, ported
// from `main`. It is live on a composition that has NO known catalog wire
// (the dialect is the only reader of the switch there). On a catalog
// connection the wire shapes the request (step 5w) and reads the same parser
// itself: `composed-handler-operator-thinking-minimax.test.ts` measures that
// path end to end, and the `wire-shaped` row below pins the hand-off.
//
// Measured on the upstream REQUEST body, with the dialect composed explicitly.
describe("the switch on the request, with no known wire (#641 D4)", () => {
  const saved = process.env.CLAUDISH_MINIMAX_THINKING;
  afterEach(() => {
    if (saved === undefined) delete process.env.CLAUDISH_MINIMAX_THINKING;
    else process.env.CLAUDISH_MINIMAX_THINKING = saved;
  });

  const FLASH = "MiniMax-M3.1-Flash";

  /** One silent-client request through a fresh handler; what reached the upstream. */
  async function sent(
    model: string,
    ask: Record<string, unknown> = {},
    dialect?: BaseAPIFormat
  ): Promise<Record<string, any>> {
    const payload: any = {
      model,
      max_tokens: 32000,
      stream: true,
      messages: [{ role: "user", content: "What time is it?" }],
      ...ask,
    };
    const bodies = await runCaptured(
      payload,
      upstreamPlainText,
      dialect ?? new MiniMaxModelDialect(model, "anthropic-sse"),
      model
    );
    expect(bodies.length).toBe(1);
    return bodies[0];
  }
  /** The reasoning fields of a body, nothing else. */
  const knobs = (body: Record<string, any>) => ({
    thinking: body.thinking,
    output_config: body.output_config,
  });

  test("disabled: reasoning off, whatever the client asked for", async () => {
    process.env.CLAUDISH_MINIMAX_THINKING = "disabled";
    expect(knobs(await sent(MODEL))).toEqual({
      thinking: { type: "disabled" },
      output_config: undefined,
    });
    expect(knobs(await sent(MODEL, { thinking: { type: "adaptive" } }))).toEqual({
      thinking: { type: "disabled" },
      output_config: undefined,
    });
  });

  test("forced: reasoning on for a client that did not ask; a client that asked keeps its request", async () => {
    process.env.CLAUDISH_MINIMAX_THINKING = "forced";
    expect(knobs(await sent(MODEL))).toEqual({
      thinking: { type: "adaptive" },
      output_config: undefined,
    });
    // A client that asked — `adaptive` is a request too, an `=== "enabled"`
    // test overwrote it (#237) — gets byte-identical what `passthrough` sends
    // for the same ask: the switch does not touch it.
    for (const ask of [
      { thinking: { type: "adaptive" } },
      { thinking: { type: "enabled", budget_tokens: 1024 } },
    ]) {
      process.env.CLAUDISH_MINIMAX_THINKING = "passthrough";
      const untouched = knobs(await sent(MODEL, ask));
      process.env.CLAUDISH_MINIMAX_THINKING = "forced";
      expect(knobs(await sent(MODEL, ask)), JSON.stringify(ask)).toEqual(untouched);
    }
    process.env.CLAUDISH_MINIMAX_THINKING = "forced:8000";
    expect(knobs(await sent(MODEL))).toEqual({
      thinking: { type: "adaptive" },
      output_config: undefined,
    });
  });

  test("effort: the depth knob, for the model it is documented for", async () => {
    process.env.CLAUDISH_MINIMAX_THINKING = "effort:medium";
    // M3 does not read `output_config.effort`: ignored.
    expect(knobs(await sent(MODEL))).toEqual({ thinking: undefined, output_config: undefined });
    expect(knobs(await sent(FLASH))).toEqual({
      thinking: undefined,
      output_config: { effort: "medium" },
    });
    // `effort:` overwrites a level the client sent — that is the difference
    // between the two forms (#669).
    expect(knobs(await sent(FLASH, { output_config: { effort: "low" } }))).toEqual({
      thinking: { type: "adaptive" },
      output_config: { effort: "medium" },
    });
  });

  test("default: fills an absent effort, keeps one the client sent (#669)", async () => {
    process.env.CLAUDISH_MINIMAX_THINKING = "default:high";
    expect(knobs(await sent(FLASH))).toEqual({
      thinking: undefined,
      output_config: { effort: "high" },
    });
    // The client sent `low`: `default:high` must not stand beside it. The
    // level reaches the upstream on the field Flash reads — the effort
    // mapping keeps it there for the model that takes the knob.
    const ask = { output_config: { effort: "low" } };
    process.env.CLAUDISH_MINIMAX_THINKING = "passthrough";
    const untouched = knobs(await sent(FLASH, ask));
    expect(untouched).toEqual({ thinking: { type: "adaptive" }, output_config: { effort: "low" } });
    process.env.CLAUDISH_MINIMAX_THINKING = "default:high";
    expect(knobs(await sent(FLASH, ask))).toEqual(untouched);
    // A model that does not read the knob gets the toggle alone.
    expect(knobs(await sent(MODEL, ask))).toEqual({
      thinking: { type: "adaptive" },
      output_config: undefined,
    });
  });

  test("M3.1-Flash cannot be turned off: the floor sends adaptive (#585)", async () => {
    process.env.CLAUDISH_MINIMAX_THINKING = "disabled";
    expect(knobs(await sent(FLASH))).toEqual({
      thinking: { type: "adaptive" },
      output_config: undefined,
    });
    // The client's own off lands on the same floor, under every policy.
    process.env.CLAUDISH_MINIMAX_THINKING = "passthrough";
    expect(knobs(await sent(FLASH, { thinking: { type: "disabled" } }))).toEqual({
      thinking: { type: "adaptive" },
      output_config: undefined,
    });
  });

  test("passthrough, and a value nobody recognises: the request is not touched", async () => {
    for (const value of ["passthrough", "bogus"]) {
      process.env.CLAUDISH_MINIMAX_THINKING = value;
      expect(knobs(await sent(MODEL)), value).toEqual({
        thinking: undefined,
        output_config: undefined,
      });
    }
  });

  test("a wire-shaped composition: the request half stays silent, the response half stays live", async () => {
    process.env.CLAUDISH_MINIMAX_THINKING = "disabled";
    const dialect = new MiniMaxModelDialect(MODEL, "anthropic-sse");
    dialect.markWireShaped();
    expect(knobs(await sent(MODEL, {}, dialect))).toEqual({
      thinking: undefined,
      output_config: undefined,
    });
    // The response filter still follows the switch: `disabled` keeps it shut.
    expect(dialect.shouldFilterThinking()).toBe(true);
    process.env.CLAUDISH_MINIMAX_THINKING = "forced";
    expect(dialect.shouldFilterThinking()).toBe(false);
  });
});
