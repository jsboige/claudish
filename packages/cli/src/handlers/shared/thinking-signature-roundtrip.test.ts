/**
 * #1208 — the round trip of an encrypted reasoning item on the Codex lane.
 *
 * The lane asks the backend for its reasoning (`store: false` +
 * `include: ["reasoning.encrypted_content"]`) and, before this fix, threw the
 * answer away: the parser never emitted a `thinking` block, and the request
 * builder never wrote a `reasoning` input item. A tool loop therefore started
 * every turn from the visible text and the tool results alone.
 *
 * The round trip has three legs, each pinned here:
 *
 *   1. WRITER  (`openai-responses-sse.ts`) — on the terminal event of a
 *      `reasoning` item, the blob rides the `signature` of a thinking block
 *      handed to the client, under the namespace grain 1 (#1221) reserved for
 *      it: `claudish-carried:v1:<blob>`.
 *   2. THE CLIENT'S OWN HISTORY — nothing to implement: Claude Code echoes a
 *      thinking block back untouched. That echo is a REPORTED property of the
 *      client, measured only on the hub after deployment (PR body); every pin
 *      here feeds the history by hand.
 *   3. READER (`convertMessagesToResponsesAPI`) — a carried signature becomes
 *      one `reasoning` input item carrying `encrypted_content`, placed BEFORE
 *      the items of its own assistant turn (a reasoning item must be followed
 *      by the item it preceded).
 *
 * The first describe runs the WHOLE loop through a real `ComposedHandler` with
 * the real parser and the real collector, against a stub upstream: the
 * assertion is taken on the JSON body the handler hands to fetch for turn N+1.
 * On `dd33f6c0` that body holds no `reasoning` item at all — that is the red
 * this file was written against. No provider is called, no token is spent.
 *
 * One deviation from the issue's proposed shape, and why: it says to EMIT the
 * block on the reasoning item's terminal event. That event precedes the turn's
 * text and tool items, and this parser's transparent retry is legal only while
 * zero content blocks were emitted (`retryBeforeVisibleContent`). A block
 * emitted there would close the retry window for every "reasoning done, then
 * server_error" failure — the 2026-09-02 class that killed agent turns. The
 * blob is READ there, and handed to the client only when the stream can no
 * longer be retried. The never-hang describe below holds that line.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { Hono } from "hono";
import type { ProviderTransport } from "../../providers/transport/types.js";
import { CodexAPIFormat } from "../../adapters/codex-api-format.js";
import { ComposedHandler } from "../composed-handler.js";
import { installStubFetch } from "../../test-support/stub-fetch.js";
import { collectAnthropicSseToMessage } from "./collect-sse-message.js";
import { createResponsesStreamHandler } from "./stream-parsers/openai-responses-sse.js";
import { CARRIED_SIGNATURE_PREFIX } from "./thinking-signature.js";

const MODEL = "gpt-6-luna";
/** The kill switch of both legs, read per call. */
const SWITCH = "CLAUDISH_CODEX_REASONING_REPLAY";
/** The length of the blob the 2026-08-28 probe recorded: 1 572 characters. */
const BLOB = "gAAAAABofQc9c3VwZXJTeYNyZXQtYmxvYg";
const BLOB_2 = "gAAAAABofQc9c3VwZXJTeYNyZXQtYmxvYw";
const CARRIED = CARRIED_SIGNATURE_PREFIX + BLOB;
/** MiniMax signs its own thinking with a 64-hex digest (`7caa0d3c…`). */
const MINIMAX_OWN =
  "7caa0d3cc2a449ac1cc68507504693f566245c7b5db3558f6041585e15a848f8";

const REASONING = { type: "reasoning", id: "rs_1", summary: [], encrypted_content: BLOB };
const REASONING_2 = { type: "reasoning", id: "rs_2", summary: [], encrypted_content: BLOB_2 };
const CALL = {
  type: "function_call",
  id: "fc_1",
  call_id: "call_1",
  name: "read_file",
  arguments: '{"path":"a.txt"}',
  status: "completed",
};
const USAGE = { input_tokens: 12, output_tokens: 6 };

const REASONING_DONE = { type: "response.output_item.done", output_index: 0, item: REASONING };
const COMPLETED = {
  type: "response.completed",
  response: { id: "resp_1", output: [REASONING, CALL], usage: USAGE },
};
const TEXT_DELTA = { type: "response.output_text.delta", delta: "ok" };

/** A recorded-shaped turn: the reasoning item's terminal event, then one tool call. */
function toolTurn(): Record<string, unknown>[] {
  return [
    { type: "response.created", response: { id: "resp_1" } },
    REASONING_DONE,
    { type: "response.output_item.added", output_index: 1, item: { ...CALL, arguments: "" } },
    {
      type: "response.function_call_arguments.delta",
      item_id: "fc_1",
      output_index: 1,
      delta: '{"path":"a.txt"}',
    },
    { type: "response.output_item.done", output_index: 1, item: CALL },
    COMPLETED,
  ];
}

// ─── harness ────────────────────────────────────────────────────────────────

const savedSwitch = process.env[SWITCH];
afterEach(() => {
  if (savedSwitch === undefined) delete process.env[SWITCH];
  else process.env[SWITCH] = savedSwitch;
});

async function withEnv<T>(env: Record<string, string>, run: () => Promise<T>): Promise<T> {
  const saved: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(env)) {
    saved[k] = process.env[k];
    process.env[k] = v;
  }
  try {
    return await run();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

async function captureStdout(run: () => Promise<void> | void): Promise<string[]> {
  const lines: string[] = [];
  const originalWrite = process.stdout.write;
  const originalLog = console.log;
  process.stdout.write = ((chunk: any) => {
    lines.push(String(chunk));
    return true;
  }) as any;
  console.log = (...args: unknown[]) => {
    lines.push(args.join(" ") + "\n");
  };
  try {
    await run();
    await Bun.sleep(50);
  } finally {
    process.stdout.write = originalWrite;
    console.log = originalLog;
  }
  return lines;
}

function sseBody(events: Array<Record<string, unknown>>): string {
  return events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("");
}

function sseResponse(events: Array<Record<string, unknown>>): Response {
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(sseBody(events)));
      controller.close();
    },
  });
  return new Response(stream, { headers: new Headers({ "content-type": "text/event-stream" }) });
}

/** A stream that dies on the socket AFTER the given events were delivered. */
function dyingResponse(events: Array<Record<string, unknown>>): Response {
  const cause = Object.assign(new Error("The socket connection was closed unexpectedly."), {
    code: "UND_ERR_SOCKET",
  });
  const stream = new ReadableStream({
    start(controller) {
      if (events.length > 0) {
        controller.enqueue(new TextEncoder().encode(sseBody(events)));
      }
      setTimeout(() => controller.error(Object.assign(new TypeError("fetch failed"), { cause })), 1);
    },
  });
  return new Response(stream, { headers: new Headers({ "content-type": "text/event-stream" }) });
}

function mockContext() {
  const headers = new Headers();
  const c: any = {
    header: (k: string, v: string) => headers.set(k, v),
    json: () => null,
    headers,
    req: {},
  };
  return c;
}

/** Drive ONE upstream stream through the real parser and drain what the client gets. */
async function runParser(response: Response, opts: Record<string, unknown> = {}) {
  let output = "";
  const lines = await captureStdout(() => {
    const result = createResponsesStreamHandler(mockContext(), response, {
      modelName: MODEL,
      ...opts,
    }) as Response;
    return result.body?.pipeTo(
      new WritableStream({
        write(chunk: Uint8Array) {
          output += new TextDecoder().decode(chunk, { stream: true });
        },
      })
    );
  });
  return { output, lines };
}

interface Frame {
  event: string;
  data: Record<string, any>;
}

/** Split a client stream into frames; throws on a frame that is not two clean lines. */
function frames(output: string): Frame[] {
  return output
    .split("\n\n")
    .filter((block) => block.trim().length > 0)
    .map((block) => {
      const parts = block.split("\n").filter((l) => l.length > 0);
      expect(parts, `one event line + one data line, got: ${JSON.stringify(parts)}`).toHaveLength(2);
      return {
        event: parts[0].replace(/^event: /, ""),
        data: JSON.parse(parts[1].replace(/^data: /, "")),
      };
    });
}

/** The thinking blocks the REAL collector assembles from a client stream. */
async function collectedThinking(output: string): Promise<Array<Record<string, any>>> {
  const message = await collectAnthropicSseToMessage(
    new Response(output, { headers: new Headers({ "content-type": "text/event-stream" }) }),
    MODEL
  );
  return message.content.filter((b) => b.type === "thinking");
}

const carriedSignatures = (output: string): string[] =>
  frames(output)
    .filter((f) => f.data.type === "content_block_delta" && f.data.delta?.type === "signature_delta")
    .map((f) => f.data.delta.signature as string);

// ─── the handler-level harness (the body the handler hands to fetch) ───────

const TOOL = {
  name: "read_file",
  description: "Read one file",
  input_schema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
};

function makeTransport(): ProviderTransport {
  return {
    name: "probe",
    displayName: "Probe Codex",
    streamFormat: "openai-responses-sse",
    overrideStreamFormat: () => "openai-responses-sse" as ProviderTransport["streamFormat"],
    getEndpoint: () => "http://upstream.test/v1/responses",
    getHeaders: () => ({}),
  } as unknown as ProviderTransport;
}

interface Sent {
  /** the JSON body the handler handed to fetch */
  body: Record<string, unknown>;
  /** the client stream, fully drained */
  output: string;
  lines: string[];
}

/** One request through a real ComposedHandler + the real parser; the stub upstream
 *  answers `upstream`. Returns what was written upstream and what the client got. */
async function send(
  messages: unknown[],
  upstream: Array<Record<string, unknown>>,
  env: Record<string, string> = {}
): Promise<Sent> {
  let body: Record<string, unknown> | null = null;
  let output = "";
  const restore = installStubFetch(async (req) => {
    body = JSON.parse(await req.text()) as Record<string, unknown>;
    return sseResponse(upstream);
  });
  try {
    return await withEnv(env, async () => {
      const lines = await captureStdout(async () => {
        const adapter = new CodexAPIFormat(MODEL);
        const handler = new ComposedHandler(makeTransport(), MODEL, MODEL, 8472, {
          adapter,
        } as never);
        const payload = {
          model: MODEL,
          max_tokens: 1024,
          stream: true,
          tools: [TOOL],
          messages,
        };
        const app = new Hono();
        app.post("/v1/messages", (ctx) => handler.handle(ctx, payload as never));
        const res = await app.request("/v1/messages", {
          method: "POST",
          body: JSON.stringify(payload),
          headers: { "content-type": "application/json" },
        });
        output = await res.text();
      });
      if (!body) throw new Error("the handler never called fetch: nothing was measured");
      return { body, output, lines };
    });
  } finally {
    restore();
  }
}

type Item = Record<string, any>;
const inputItems = (body: Record<string, unknown>): Item[] => body.input as Item[];
const reasoningItems = (body: Record<string, unknown>): Item[] =>
  inputItems(body).filter((i) => i.type === "reasoning");

/** `user` · `assistant(tool_use)` · `user(tool_result)` — the second request of a tool loop. */
function loopAfter(assistantContent: unknown[], toolUseId: string): unknown[] {
  return [
    { role: "user", content: [{ type: "text", text: "read a.txt" }] },
    { role: "assistant", content: assistantContent },
    {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: toolUseId, content: "contents of a.txt" }],
    },
  ];
}

// ─── 1. the round trip ─────────────────────────────────────────────────────

describe("#1208 — the round trip, through the real handler both ways", () => {
  test("the request of turn N+1 carries turn N's encrypted reasoning as a `reasoning` item, right before that turn's function call", async () => {
    // turn N: the client's history after the stub upstream answered a tool turn
    const first = await send([{ role: "user", content: "read a.txt" }], toolTurn());
    const assistant = await collectAnthropicSseToMessage(
      new Response(first.output, { headers: new Headers({ "content-type": "text/event-stream" }) }),
      MODEL
    );
    const toolUse = assistant.content.find((b) => b.type === "tool_use");
    expect(toolUse, "turn N must end in a tool call for the loop to continue").toBeDefined();

    // turn N+1: the client echoes turn N's content back, plus the tool result
    const second = await send(loopAfter(assistant.content, toolUse!.id), [
      TEXT_DELTA,
      { type: "response.completed", response: { usage: USAGE } },
    ]);
    const items = inputItems(second.body);

    // THE assertion: the blob the backend gave on turn N is on the wire of turn N+1
    const replayed = reasoningItems(second.body);
    expect(replayed, `input items: ${JSON.stringify(items)}`).toHaveLength(1);
    expect(replayed[0].encrypted_content).toBe(BLOB);
    expect(replayed[0].summary).toEqual([]);
    // stateless: the item carries no server-side identity (same rule as every other item)
    expect(replayed[0]).not.toHaveProperty("id");
    // decoded: the namespace marker is the proxy's, it never leaves for the backend
    expect(JSON.stringify(second.body)).not.toContain(CARRIED_SIGNATURE_PREFIX);

    // order: the reasoning item is immediately followed by the function call of ITS turn
    const reasoningAt = items.indexOf(replayed[0]);
    expect(items[reasoningAt + 1].type).toBe("function_call");
    // the call is named by the tool_use id the client echoed (the lane's existing rule)
    expect(items[reasoningAt + 1].call_id).toBe(toolUse!.id);
    expect(items[reasoningAt + 2]).toEqual({
      type: "function_call_output",
      call_id: items[reasoningAt + 1].call_id,
      output: "contents of a.txt",
    });
    expect(items[0].type).toBe("message");
    expect(items).toHaveLength(4);

    // the request fields that ask for the reasoning are unchanged
    expect(second.body.store).toBe(false);
    expect(second.body.include).toEqual(["reasoning.encrypted_content"]);
  });

  test("an id-less wire: the same blob on output_item.done AND in response.output is carried ONCE, so it replays ONCE", async () => {
    // Every other pin states an id (`rs_1`), and `tallyReasoningItem` returns on a
    // repeated id long before the by-value set is consulted. A wire that states NO
    // id never touches that set: `carriedSeen` alone stands between one blob and
    // two carried blocks — and so between one turn and two identical `reasoning`
    // items on the next request. Without this pin, deleting that guard left every
    // test green (cross-review W1, myia-po-2023:claudish, 10/12).
    const idless = { type: "reasoning", summary: [], encrypted_content: BLOB };
    const turn: Record<string, unknown>[] = [
      { type: "response.created", response: { id: "resp_n" } },
      { type: "response.output_item.done", output_index: 0, item: idless },
      { type: "response.output_item.added", output_index: 1, item: { ...CALL, arguments: "" } },
      {
        type: "response.function_call_arguments.delta",
        item_id: "fc_1",
        output_index: 1,
        delta: CALL.arguments,
      },
      { type: "response.output_item.done", output_index: 1, item: CALL },
      { type: "response.completed", response: { output: [idless, CALL], usage: USAGE } },
    ];
    const first = await send([{ role: "user", content: "read a.txt" }], turn);

    // the writer: the blob left once, as one empty thinking block
    expect(carriedSignatures(first.output)).toEqual([CARRIED]);

    // the reader: handed over once, it is replayed once
    const assistant = await collectAnthropicSseToMessage(
      new Response(first.output, { headers: new Headers({ "content-type": "text/event-stream" }) }),
      MODEL
    );
    const toolUse = assistant.content.find((b) => b.type === "tool_use");
    expect(toolUse, "turn N must end in a tool call for the loop to continue").toBeDefined();
    const second = await send(loopAfter(assistant.content, toolUse!.id), [
      TEXT_DELTA,
      { type: "response.completed", response: { usage: USAGE } },
    ]);
    const replayed = reasoningItems(second.body);
    expect(replayed, `input items: ${JSON.stringify(inputItems(second.body))}`).toHaveLength(1);
    expect(replayed[0].encrypted_content).toBe(BLOB);
  });

  test("a turn with NO encrypted reasoning on turn N replays nothing (byte-for-byte the old request)", async () => {
    const plain = [
      { type: "response.created", response: { id: "resp_p" } },
      { type: "response.output_item.added", output_index: 0, item: { ...CALL, arguments: "" } },
      { type: "response.function_call_arguments.delta", item_id: "fc_1", output_index: 0, delta: CALL.arguments },
      { type: "response.output_item.done", output_index: 0, item: CALL },
      { type: "response.completed", response: { usage: USAGE } },
    ];
    const first = await send([{ role: "user", content: "read a.txt" }], plain);
    const assistant = await collectAnthropicSseToMessage(
      new Response(first.output, { headers: new Headers({ "content-type": "text/event-stream" }) }),
      MODEL
    );
    // no reasoning item upstream → no thinking block handed to the client
    expect(assistant.content.map((b: { type: string }) => b.type)).toEqual(["tool_use"]);
    const second = await send(loopAfter(assistant.content, "toolu_call_1"), [
      TEXT_DELTA,
      { type: "response.completed", response: { usage: USAGE } },
    ]);
    expect(reasoningItems(second.body)).toEqual([]);
    expect(inputItems(second.body).map((i) => i.type)).toEqual([
      "message",
      "function_call",
      "function_call_output",
    ]);
  });

  test("AC-W3 — the replay never touches the client's store", async () => {
    // The store is the client's: a later request of the same conversation reads
    // the same object. A lane may rewrite the body IT sends, never the history
    // it was handed (same property the composed legs hold in the wires pins).
    const first = await send([{ role: "user", content: "read a.txt" }], toolTurn());
    const assistant = await collectAnthropicSseToMessage(
      new Response(first.output, { headers: new Headers({ "content-type": "text/event-stream" }) }),
      MODEL
    );
    const store = { messages: loopAfter(assistant.content, "toolu_call_1") };
    const before = JSON.parse(JSON.stringify(store.messages));
    const second = await send(store.messages, [
      TEXT_DELTA,
      { type: "response.completed", response: { usage: USAGE } },
    ]);
    expect(reasoningItems(second.body)).toHaveLength(1);
    expect(store.messages).toEqual(before);
  });

  test("#1819 — a summary that reached the client as a `thinking` block never comes back as the assistant's answer text", async () => {
    // Site 2 of the round trip: the backend's reasoning summary. Until #1819 the
    // writer streamed it as ANSWER text, so the client's own history carried it
    // back as the assistant's words and the reader sent it to the backend as the
    // turn's visible message. Built from the wire shape, synthetic delta.
    const SUMMARY = "summary-delta-one";
    const first = await send([{ role: "user", content: "read a.txt" }], [
      { type: "response.created", response: { id: "resp_s" } },
      { type: "response.reasoning_summary_text.delta", delta: SUMMARY },
      REASONING_DONE,
      { type: "response.output_item.added", output_index: 1, item: { ...CALL, arguments: "" } },
      {
        type: "response.function_call_arguments.delta",
        item_id: "fc_1",
        output_index: 1,
        delta: CALL.arguments,
      },
      { type: "response.output_item.done", output_index: 1, item: CALL },
      COMPLETED,
    ]);
    const assistant = await collectAnthropicSseToMessage(
      new Response(first.output, { headers: new Headers({ "content-type": "text/event-stream" }) }),
      MODEL
    );
    // what the client holds: the summary as thinking (unsigned — nothing carried),
    // the tool call, then the carried block
    expect(assistant.content.map((b: { type: string }) => b.type)).toEqual(["thinking", "tool_use", "thinking"]);
    expect(assistant.content[0].thinking).toBe(SUMMARY);
    expect(assistant.content[0]).not.toHaveProperty("signature");
    const toolUse = assistant.content.find((b) => b.type === "tool_use");
    expect(toolUse, "turn N must end in a tool call for the loop to continue").toBeDefined();

    // turn N+1: the client echoes all three blocks back
    const second = await send(loopAfter(assistant.content, toolUse!.id), [
      TEXT_DELTA,
      { type: "response.completed", response: { usage: USAGE } },
    ]);
    const items = inputItems(second.body);
    // the user's message, the replayed reasoning, the call, its output — and NO
    // assistant message: the summary was never the turn's words
    expect(items.map((i) => i.type)).toEqual(["message", "reasoning", "function_call", "function_call_output"]);
    expect(items[0].role).toBe("user");
    expect(JSON.stringify(second.body)).not.toContain(SUMMARY);
    // the reasoning item still replays the blob ALONE: the summary is not sent
    // back to the backend inside it (that replay is a separate, unmeasured decision)
    expect(reasoningItems(second.body)).toEqual([{ type: "reasoning", summary: [], encrypted_content: BLOB }]);
  });
});

// ─── 2. the writer ─────────────────────────────────────────────────────────

describe("#1208 writer — the parser hands the blob to the client under the carried namespace", () => {
  test("the blob leaves in the signature of an EMPTY thinking block, after the turn's own blocks", async () => {
    const { output } = await runParser(
      sseResponse([
        { type: "response.output_text.delta", delta: "the answer" },
        REASONING_DONE,
        { type: "response.output_text.delta", delta: " continues" },
        { type: "response.completed", response: { output: [REASONING], usage: USAGE } },
      ])
    );
    const thinking = await collectedThinking(output);
    expect(thinking).toEqual([{ type: "thinking", thinking: "", signature: CARRIED }]);
    // never as text, never under the wire's own key
    expect(output).not.toContain("encrypted_content");
    expect(
      frames(output)
        .filter((f) => f.data.delta?.type === "text_delta")
        .map((f) => f.data.delta.text)
        .join("")
    ).toBe("the answer continues");

    // the three frames of the block, in the Anthropic streaming shape
    const fs = frames(output);
    const start = fs.findIndex((f) => f.data.type === "content_block_start" && f.data.content_block?.type === "thinking");
    expect(start).toBeGreaterThan(0); // the text block (index 0) comes first
    expect(fs[start]).toEqual({
      event: "content_block_start",
      data: {
        type: "content_block_start",
        index: 1,
        content_block: { type: "thinking", thinking: "" },
      },
    });
    expect(fs[start + 1]).toEqual({
      event: "content_block_delta",
      data: {
        type: "content_block_delta",
        index: 1,
        delta: { type: "signature_delta", signature: CARRIED },
      },
    });
    expect(fs[start + 2]).toEqual({
      event: "content_block_stop",
      data: { type: "content_block_stop", index: 1 },
    });
    expect(fs[start + 3]).toBe(fs.find((f) => f.data.type === "message_delta")!);
  });

  test("block indices stay sequential 0..n, and every frame's event line agrees with its type", async () => {
    const { output } = await runParser(sseResponse(toolTurn()));
    const fs = frames(output);
    const started = fs
      .filter((f) => f.data.type === "content_block_start")
      .map((f) => f.data.index as number);
    expect(started).toEqual([...started.keys()]);
    for (const f of fs) expect(f.data.type, `frame ${f.event}`).toBe(f.event);
    const stopped = fs.filter((f) => f.data.type === "content_block_stop").map((f) => f.data.index);
    expect([...stopped].sort((a, b) => a - b)).toEqual(started);
  });

  test("the same item on output_item.done AND in response.output yields ONE carried block", async () => {
    const { output } = await runParser(sseResponse(toolTurn()));
    expect(carriedSignatures(output)).toEqual([CARRIED]);
  });

  test("two reasoning items yield two carried blocks, in output order", async () => {
    const { output } = await runParser(
      sseResponse([
        REASONING_DONE,
        { type: "response.output_item.done", output_index: 1, item: REASONING_2 },
        { type: "response.completed", response: { output: [REASONING, REASONING_2], usage: USAGE } },
      ])
    );
    expect(carriedSignatures(output)).toEqual([CARRIED, CARRIED_SIGNATURE_PREFIX + BLOB_2]);
  });

  test("an item WITHOUT encrypted_content, or with an empty one, yields no block", async () => {
    const a = await runParser(
      sseResponse([
        { type: "response.output_item.done", item: { type: "reasoning", id: "rs_x", summary: [] } },
        { type: "response.completed", response: { usage: USAGE } },
      ])
    );
    const b = await runParser(
      sseResponse([
        { type: "response.output_item.done", item: { type: "reasoning", id: "rs_y", encrypted_content: "" } },
        { type: "response.completed", response: { usage: USAGE } },
      ])
    );
    for (const { output } of [a, b]) {
      expect(carriedSignatures(output)).toEqual([]);
      expect(await collectedThinking(output)).toEqual([]);
    }
  });

  test("carried ONLY by the terminal response.output: still handed over", async () => {
    const { output } = await runParser(sseResponse([COMPLETED]));
    expect(carriedSignatures(output)).toEqual([CARRIED]);
  });

  test("response.incomplete hands over what the turn produced", async () => {
    const { output } = await runParser(
      sseResponse([
        REASONING_DONE,
        { type: "response.incomplete", reason: "max_output_tokens", response: { incomplete_details: { reason: "max_output_tokens" } } },
      ])
    );
    expect(carriedSignatures(output)).toEqual([CARRIED]);
  });

  test("an interrupted stream hands over nothing", async () => {
    const { output } = await runParser(dyingResponse([REASONING_DONE, TEXT_DELTA]));
    expect(output).toContain("interrupted");
    expect(carriedSignatures(output)).toEqual([]);
  });

  test("an API error hands over nothing", async () => {
    const { output } = await runParser(
      sseResponse([
        REASONING_DONE,
        { type: "error", error: { code: "context_length_exceeded", message: "maximum context length is 10" } },
      ])
    );
    expect(output).toContain("[API Error: context_length_exceeded");
    expect(carriedSignatures(output)).toEqual([]);
  });

  test("the kill switch: CLAUDISH_CODEX_REASONING_REPLAY=0 keeps the blob out of the client stream", async () => {
    const off = await withEnv({ [SWITCH]: "0" }, () => runParser(sseResponse(toolTurn())));
    expect(carriedSignatures(off.output)).toEqual([]);
    expect(off.output).not.toContain(CARRIED_SIGNATURE_PREFIX);
    // the tally is an instrument, it does not follow the switch
    expect(off.lines.some((l) => l.includes("] REASONING "))).toBe(true);
    // unset and empty mean ON (compose injects "")
    const unset = await runParser(sseResponse(toolTurn()));
    const empty = await withEnv({ [SWITCH]: "" }, () => runParser(sseResponse(toolTurn())));
    expect(carriedSignatures(unset.output)).toEqual([CARRIED]);
    expect(carriedSignatures(empty.output)).toEqual([CARRIED]);
  });
});

// ─── 3. never-hang: the retry window ───────────────────────────────────────

describe("#1208 — never-hang: the carried block does not close the transparent-retry window", () => {
  // OpenAI's server_error arrives AFTER the first events (1-54 s, measured
  // 2026-09-02), i.e. after the reasoning item's terminal event. The retry is
  // legal only while the client saw no content block. A writer that emitted the
  // carried block on that event would turn every such failure into a dead agent
  // turn — and would leave the dead attempt's blob in the client's history.
  /** A first attempt that fails on `first`, replaced by `second` when retried. */
  async function runWithRetry(
    first: Array<Record<string, unknown>>,
    second: Array<Record<string, unknown>>
  ) {
    let calls = 0;
    let output = "";
    const lines = await captureStdout(() => {
      const result = createResponsesStreamHandler(mockContext(), sseResponse(first), {
        modelName: MODEL,
        retryUpstream: async () => {
          calls++;
          return sseResponse(second);
        },
        retryBackoffMs: [1, 1],
      }) as Response;
      return result.body?.pipeTo(
        new WritableStream({
          write(chunk: Uint8Array) {
            output += new TextDecoder().decode(chunk, { stream: true });
          },
        })
      );
    });
    return { output, lines, calls };
  }

  test("server_error AFTER a reasoning item's done event is still retried transparently", async () => {
    const { output, lines, calls } = await runWithRetry(
      [
        { type: "response.created", response: { id: "resp_dead" } },
        REASONING_DONE,
        { type: "error", error: { code: "server_error", message: "boom once" } },
      ],
      [TEXT_DELTA, { type: "response.completed", response: { usage: USAGE } }]
    );
    expect(calls, "the retry must be attempted").toBe(1);
    expect(lines.some((l) => l.includes("server_error before any client-visible block"))).toBe(true);
    expect(output).toContain("ok");
    expect(output).not.toContain("[API Error:");
    expect(output).toContain("event: message_stop");
    // the dead attempt's blob is replay material for a response that never existed
    expect(carriedSignatures(output)).toEqual([]);
  });

  test("the retried attempt's own reasoning is the ONLY one handed over", async () => {
    const { output, lines } = await runWithRetry(
      [REASONING_DONE, { type: "error", error: { code: "server_error", message: "boom once" } }],
      [
        { type: "response.output_item.done", output_index: 0, item: REASONING_2 },
        TEXT_DELTA,
        { type: "response.completed", response: { output: [REASONING_2], usage: USAGE } },
      ]
    );
    expect(lines.some((l) => l.includes("transparent retry 1/2"))).toBe(true);
    expect(carriedSignatures(output)).toEqual([CARRIED_SIGNATURE_PREFIX + BLOB_2]);
    // …and the tally describes the attempt that served
    expect(lines.some((l) => l.includes("] REASONING ") && l.includes("items=1") && l.includes("encChars=" + String(BLOB_2.length)))).toBe(true);
  });

  test("a stream that ends without response.completed hands the blob over once", async () => {
    const { output, lines } = await runParser(sseResponse([REASONING_DONE, TEXT_DELTA]));
    expect(lines.some((l) => l.includes("EOF-WITHOUT-COMPLETION"))).toBe(true);
    expect(carriedSignatures(output)).toEqual([CARRIED]);
  });
});

// ─── 4. the reader ─────────────────────────────────────────────────────────

/** What the Codex adapter writes for `input`, through the two calls ComposedHandler makes. */
function outbound(anthropicMessages: unknown[], env: Record<string, string> = {}): Item[] {
  const saved: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(env)) {
    saved[k] = process.env[k];
    process.env[k] = v;
  }
  try {
    const adapter = new CodexAPIFormat(MODEL);
    const claudeRequest = { messages: anthropicMessages };
    const converted = adapter.convertMessages(claudeRequest);
    const payload = adapter.buildPayload(claudeRequest, converted, []);
    return payload.input as Item[];
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

const USER = { role: "user", content: "read a.txt" };
const RESULT = {
  role: "user",
  content: [{ type: "tool_result", tool_use_id: "toolu_call_1", content: "contents of a.txt" }],
};
const carriedBlock = (thinking = "", signature: string = CARRIED) => ({ type: "thinking", thinking, signature });
const toolUse = { type: "tool_use", id: "toolu_call_1", name: "read_file", input: { path: "a.txt" } };
const turn = (...content: unknown[]) => ({ role: "assistant", content });

describe("#1208 reader — convertMessagesToResponsesAPI replays a carried signature", () => {
  test("one `reasoning` item carrying the blob, before the items of its own turn", () => {
    const items = outbound([USER, turn(carriedBlock(), toolUse), RESULT]);
    expect(items).toEqual([
      { type: "message", role: "user", content: [{ type: "input_text", text: "read a.txt" }] },
      { type: "reasoning", summary: [], encrypted_content: BLOB },
      {
        type: "function_call",
        call_id: "toolu_call_1",
        name: "read_file",
        arguments: '{"path":"a.txt"}',
        status: "completed",
      },
      { type: "function_call_output", call_id: "toolu_call_1", output: "contents of a.txt" },
    ]);
  });

  test("a turn with text AND a tool call: the item precedes both, in the output's own order", () => {
    const items = outbound([USER, turn(carriedBlock(), { type: "text", text: "let me look" }, toolUse), RESULT]);
    expect(items.map((i) => i.type)).toEqual(["message", "reasoning", "message", "function_call", "function_call_output"]);
    expect(items[2].content).toEqual([{ type: "output_text", text: "let me look" }]);
  });

  test("two carried blocks → two items, in order; each turn's items precede its own", () => {
    const secondCarried = carriedBlock("", CARRIED_SIGNATURE_PREFIX + BLOB_2);
    const items = outbound([
      USER,
      turn(carriedBlock(), toolUse),
      RESULT,
      turn(secondCarried, { type: "text", text: "done" }),
      { role: "user", content: "thanks" },
      turn({ type: "text", text: "you are welcome" }),
    ]);
    expect(items.filter((i) => i.type === "reasoning").map((i) => i.encrypted_content)).toEqual([BLOB, BLOB_2]);
    expect(items.map((i) => i.type)).toEqual([
      "message",
      "reasoning",
      "function_call",
      "function_call_output",
      "reasoning",
      "message",
      "message",
      "message",
    ]);
    expect(items[5].content).toEqual([{ type: "output_text", text: "done" }]);
  });

  test("only a CARRIED signature is replayed — a MiniMax digest, a genuine one or none never are", () => {
    for (const signature of [MINIMAX_OWN, "EqQBCgIYAhIM1g8Ocp0OFABiL (a genuine base64 signature)", ""]) {
      const items = outbound([USER, turn(carriedBlock("some reasoning", signature), toolUse), RESULT]);
      expect(items.filter((i) => i.type === "reasoning"), `signature ${signature}`).toEqual([]);
    }
    // no signature at all
    const none = outbound(
      [USER, turn({ type: "thinking", thinking: "some reasoning" }, toolUse), RESULT],
      {}
    );
    expect(none.filter((i) => i.type === "reasoning")).toEqual([]);
  });

  test("a carried marker with an EMPTY blob is not replay material", () => {
    const items = outbound([USER, turn(carriedBlock("some reasoning", CARRIED_SIGNATURE_PREFIX), toolUse), RESULT]);
    expect(items.filter((i) => i.type === "reasoning")).toEqual([]);
  });

  test("a thinking block on a USER message is never replayed", () => {
    const items = outbound([
      { role: "user", content: [carriedBlock(), { type: "text", text: "hello" }] },
      turn({ type: "text", text: "hi" }),
    ]);
    expect(items.filter((i) => i.type === "reasoning")).toEqual([]);
  });

  test("a turn that produces no item replays nothing — never an orphan reasoning item", () => {
    // A reasoning item must be followed by the item it preceded. Here the
    // assistant turn holds a carried block and NOTHING else the Responses wire
    // can carry after it (no text, no tool call): the turn produces no item, so
    // the block is an orphan and is dropped — the turn's reasoning is lost, but
    // the wire stays legal. (The two user messages around it then merge, the
    // converter's own rule: an assistant turn that carries nothing is not a
    // turn.)
    const items = outbound([USER, turn(carriedBlock()), { role: "user", content: "go on" }]);
    expect(items.filter((i) => i.type === "reasoning")).toEqual([]);
    expect(items.map((i) => i.type)).toEqual(["message"]);
    // the two user messages around the empty turn merge, the converter's own rule
    expect(items[0].content).toEqual([{ type: "input_text", text: "read a.txt\n\ngo on" }]);
  });

  test("plaintext reasoning_content is not turned into a reasoning item", () => {
    // DeepSeek-style `reasoning_content` is another lane's contract; untouched here.
    const adapter = new CodexAPIFormat(MODEL);
    const payload = adapter.buildPayload(
      { messages: [] },
      [
        { role: "user", content: "hi" },
        { role: "assistant", content: null, reasoning_content: "I should call a tool", tool_calls: [
          { id: "toolu_call_1", type: "function", function: { name: "read_file", arguments: "{}" } },
        ] },
        { role: "tool", tool_call_id: "toolu_call_1", content: "ok" },
      ],
      []
    );
    expect((payload.input as Item[]).filter((i) => i.type === "reasoning")).toEqual([]);
  });

  test("the kill switch: CLAUDISH_CODEX_REASONING_REPLAY=0 replays nothing; unset and empty mean ON", () => {
    const off = outbound([USER, turn(carriedBlock(), toolUse), RESULT], { [SWITCH]: "0" });
    expect(off.filter((i) => i.type === "reasoning")).toEqual([]);
    const empty = outbound([USER, turn(carriedBlock(), toolUse), RESULT], { [SWITCH]: "" });
    expect(empty.filter((i) => i.type === "reasoning")).toHaveLength(1);
    const zero = outbound([USER, turn(carriedBlock(), toolUse), RESULT], { [SWITCH]: " 0 " });
    expect(zero.filter((i) => i.type === "reasoning")).toEqual([]);
  });

  test("nothing enumerable: the converted chat message serializes without a trace of the signature", () => {
    // The same converter feeds the OpenAI chat wire: whatever carries the blob to
    // the Codex adapter must be invisible to JSON on every other wire.
    const adapter = new CodexAPIFormat(MODEL);
    const converted = adapter.convertMessages({ messages: [USER, turn(carriedBlock(), toolUse), RESULT] });
    expect(JSON.stringify(converted)).not.toContain(CARRIED_SIGNATURE_PREFIX);
    expect(JSON.stringify(converted)).not.toContain(BLOB);
    expect(JSON.stringify(converted)).not.toContain("signature");
    for (const m of converted) for (const key of Object.keys(m)) expect(key.startsWith("_")).toBe(false);
  });

  test("chat messages that did not come from a converted history replay nothing", () => {
    // Backward compatibility for every caller that builds `messages` by hand.
    const adapter = new CodexAPIFormat(MODEL);
    const payload = adapter.buildPayload(
      { messages: [] },
      [
        { role: "user", content: "hi" },
        { role: "assistant", content: null, tool_calls: [
          { id: "toolu_call_1", type: "function", function: { name: "read_file", arguments: "{}" } },
        ] },
        { role: "tool", tool_call_id: "toolu_call_1", content: "ok" },
      ],
      []
    );
    expect((payload.input as Item[]).map((i) => i.type)).toEqual(["message", "function_call", "function_call_output"]);
  });
});
