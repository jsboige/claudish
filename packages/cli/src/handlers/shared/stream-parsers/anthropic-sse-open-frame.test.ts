/**
 * What the proxy writes of its own never lands INSIDE the upstream's frame.
 *
 * An SSE event ends at its blank line, not at its `data:` line. A tail or a
 * keepalive written right after a forwarded `data:` line, before that blank
 * line, belongs to the same event: a client joins the two payloads with a
 * newline and hands the result to JSON.parse, which throws. Substring checks
 * cannot see it (both payloads are there, in order), so these rows decode the
 * output the way a client does: event by event.
 *
 * Two ways in, both measured on `main` before the fix:
 *  - the OpenAI wire's in-stream error (#1578 B): the error chunk, then `[DONE]`;
 *  - an upstream that stops between a data line and its separator, either wire.
 */
import { describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { createAnthropicPassthroughStream } from "./anthropic-sse.js";

type Framing = "anthropic" | "openai";
type Step = string | { waitMs: number };

interface SseEvent {
  names: string[];
  data: string;
}

/** Decode like a client: events split on the blank line, `data:` lines joined. */
function decode(text: string): SseEvent[] {
  return text
    .split("\n\n")
    .map((block) => {
      const lines = block.split("\n");
      return {
        names: lines.filter((l) => l.startsWith("event:")).map((l) => l.slice(6).trim()),
        data: lines
          .filter((l) => l.startsWith("data:"))
          .map((l) => l.slice(5).trim())
          .join("\n"),
      };
    })
    .filter((e) => e.data !== "");
}

async function relayText(
  framing: Framing,
  steps: readonly Step[],
  end: "close" | "error"
): Promise<string> {
  const encoder = new TextEncoder();
  let i = 0;
  const body = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        while (i < steps.length) {
          const step = steps[i++];
          if (typeof step === "string") {
            controller.enqueue(encoder.encode(step));
            return;
          }
          await new Promise((resolve) => setTimeout(resolve, step.waitMs));
        }
        if (end === "error") controller.error(new Error("socket died"));
        else controller.close();
      },
    },
    { highWaterMark: 0 }
  );
  const app = new Hono();
  app.get("/", (c) =>
    createAnthropicPassthroughStream(
      c,
      new Response(body, { headers: { "content-type": "text/event-stream" } }),
      { modelName: "open-frame-model", framing, capture: false }
    )
  );
  return (await app.request("/")).text();
}

const relay = async (framing: Framing, steps: readonly Step[], end: "close" | "error") =>
  decode(await relayText(framing, steps, end));

/** Every event decodes alone: one name at most, one JSON document (or `[DONE]`). */
function expectDecodable(events: SseEvent[]): void {
  for (const event of events) {
    expect(event.names.length).toBeLessThanOrEqual(1);
    if (event.data !== "[DONE]") expect(() => JSON.parse(event.data)).not.toThrow();
  }
}

const START =
  'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","content":[],"usage":{"input_tokens":1,"output_tokens":1}}}\n\n' +
  'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n';
/** One data line, its separator NOT sent. */
const DELTA =
  'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"LAST-WORDS"}}\n';
const REST =
  'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n' +
  'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":2}}\n\n' +
  'event: message_stop\ndata: {"type":"message_stop"}\n\n';
/** One OpenAI chunk, its separator NOT sent. */
const CHUNK = 'data: {"id":"c1","choices":[{"index":0,"delta":{"content":"LAST-WORDS"}}]}\n';

describe("the proxy's own frames never join the upstream's open frame", () => {
  test("OpenAI wire: an in-stream error chunk is an event of its own, then [DONE]", async () => {
    const events = await relay(
      "openai",
      [`${CHUNK}\n`, 'data: {"error":{"type":"server_error","message":"BOOM"}}\n\n'],
      "close"
    );
    expectDecodable(events);
    expect(events).toHaveLength(3);
    expect(JSON.parse(events[1].data).error.message).toBe("BOOM");
    expect(events[2].data).toBe("[DONE]");
  });

  for (const end of ["close", "error"] as const) {
    test(`OpenAI wire: upstream stops before the separator (${end}) — last chunk, then [DONE]`, async () => {
      const events = await relay("openai", [CHUNK], end);
      expectDecodable(events);
      expect(events.map((e) => e.data)).toEqual([CHUNK.slice(6).trim(), "[DONE]"]);
    });

    test(`Anthropic wire: upstream stops before the separator (${end}) — the tail stays readable`, async () => {
      const events = await relay("anthropic", [START, DELTA], end);
      expectDecodable(events);
      const types = events.map((e) => JSON.parse(e.data).type).filter((t) => t !== "ping");
      expect(types).toEqual([
        "message_start",
        "content_block_start",
        "content_block_delta",
        "content_block_stop",
        "message_delta",
        "message_stop",
      ]);
    });
  }

  for (const [framing, head, tail] of [
    ["anthropic", START + DELTA, `\n${REST}`],
    ["openai", CHUNK, "\ndata: [DONE]\n\n"],
  ] as const) {
    test(`${framing} wire: a keepalive fired before the separator closes the frame first`, async () => {
      // The idle ping fires once more than 1 s passed without upstream bytes.
      const text = await relayText(framing, [head, { waitMs: 2_300 }, tail], "close");
      const events = decode(text);
      expectDecodable(events);
      expect(events.filter((e) => e.data.includes("LAST-WORDS"))).toHaveLength(1);
      // The idle ping did fire, after the held line: the row measured something.
      const ping = framing === "openai" ? ": ping" : "event: ping";
      expect(text.lastIndexOf(ping)).toBeGreaterThan(text.indexOf("LAST-WORDS"));
      if (framing === "openai") expect(text).toContain("\n\n: ping");
    }, 10_000);
  }

  test("a whole stream gains no byte: the separator is never doubled", async () => {
    const upstream = `${START}${DELTA}\n${REST}`;
    expect(await relayText("anthropic", [upstream], "close")).toBe(
      `event: ping\ndata: {"type":"ping"}\n\n${upstream}`
    );
  });

  /**
   * v15 addition, beyond #2183: the HELD `event:` header is written by the
   * proxy too, and it starts an event. When the upstream sent a data line
   * without its separator, that header would otherwise land inside the open
   * event — and the client would read two events as one, with two headers and
   * two payloads.
   */
  test("Anthropic wire: the next event's header does not land inside the open frame", async () => {
    const events = await relay(
      "anthropic",
      [
        START,
        DELTA,
        'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
      ],
      "close"
    );
    expectDecodable(events);
    for (const event of events) expect(event.names).toHaveLength(1);
    const types = events.map((e) => JSON.parse(e.data).type).filter((t) => t !== "ping");
    expect(types).toEqual([
      "message_start",
      "content_block_start",
      "content_block_delta",
      "content_block_stop",
      "message_delta",
      "message_stop",
    ]);
  });

  test("a frame the upstream closed itself is not closed again before the tail", async () => {
    expect(await relayText("anthropic", [START, `${DELTA}\n`], "close")).not.toContain("\n\n\n");
    expect(await relayText("openai", [`${CHUNK}\n`], "close")).toBe(
      `: ping\n\n${CHUNK}\ndata: [DONE]\n\n`
    );
  });
});
