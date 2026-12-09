/**
 * #1566 (grain 1) — the `[ttft] sync` flag, decided in ComposedHandler and
 * carried by the three stream parsers through the shared builder.
 *
 * The defect (issue #1566, class 2): a `stream:false` answer served by the
 * LOCAL pipeline is parsed by the same three parsers as a streamed one, so its
 * `[ttft]` line was byte-identical to a relayed stream's. On a NOMINAL sidecar
 * row, where `[ttft]` is the only per-request volume line, a fall-through that
 * buffered a whole answer read as one more forward (measured 08/12 on ai-01:
 * six sync requests of one client met the 360 s header deadline and were
 * served locally — four left a `[ttft] openai` line indistinguishable from a
 * relayed stream, two were 429 `1302` refusals).
 *
 * The contract pinned here, lane by lane, through the real
 * `ComposedHandler.handle()` with the upstream stubbed (`stub-fetch.ts` —
 * never `Bun.serve`, #604):
 *
 *   stream:false, or no `stream` field → ONE [ttft] line ending ` sync`, JSON body
 *   stream:true                        → ONE [ttft] line, no flag,      SSE body
 *
 * Each lane × mode is its own test, so a parser that drops the option, one that
 * always sets it, and a handler that passes the wrong value each fail a
 * different test (the PR's mutant bench).
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import type { Context } from "hono";
import type { ProviderTransport } from "../providers/transport/types.js";
import { installStubFetch } from "../test-support/stub-fetch.js";
import { ComposedHandler } from "./composed-handler.js";
import { convertOpenAIRequestToAnthropic } from "./shared/format/openai-request-to-anthropic.js";
import { __resetCaptureDirMemo } from "./shared/response-capture.js";

type Lane = "openai-sse" | "anthropic-sse" | "openai-responses-sse";
const LANES: Lane[] = ["openai-sse", "anthropic-sse", "openai-responses-sse"];

const MODEL = "test-model";
const ANSWER = "hello from a buffered answer";

// ── The consumer's reading of the line (same contract as the producer pin) ──
const TAIL = ` model=${MODEL} reqN=\\d+ headers=-?\\d+ms firstEvent=\\d+ms total=-?\\d+ms`;
/** A buffered answer's line: the flag, then the end of the line. */
const SYNC_RE = new RegExp(`^  \\[ttft\\] (openai|anthropic|responses)${TAIL} sync\\n$`);
/** A streamed answer's line: the pre-#1566 shape, nothing after `ms`. */
const STREAMED_RE = new RegExp(`^  \\[ttft\\] (openai|anthropic|responses)${TAIL}\\n$`);

const sse = (event: Record<string, unknown>) =>
  `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;

/** One minimal healthy upstream body per lane wire. */
const UPSTREAM: Record<Lane, string> = {
  "openai-sse": `${[
    { choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }] },
    { choices: [{ index: 0, delta: { content: ANSWER }, finish_reason: null }] },
    { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
  ]
    .map(
      (c) =>
        `data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 1, model: MODEL, ...c })}\n\n`
    )
    .join("")}data: [DONE]\n\n`,
  "anthropic-sse": [
    {
      type: "message_start",
      message: {
        id: "msg_1",
        type: "message",
        role: "assistant",
        model: MODEL,
        content: [],
        stop_reason: null,
        usage: { input_tokens: 11, output_tokens: 1 },
      },
    },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: ANSWER } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 5 } },
    { type: "message_stop" },
  ]
    .map(sse)
    .join(""),
  "openai-responses-sse": [
    { type: "response.output_text.delta", delta: ANSWER },
    { type: "response.completed", response: { usage: { input_tokens: 11, output_tokens: 5 } } },
  ]
    .map(sse)
    .join(""),
};

function makeTransport(lane: Lane): ProviderTransport {
  return {
    name: "test-provider",
    displayName: "Test Provider",
    streamFormat: lane,
    // resolveStreamFormat() priority: transport override ?? model adapter ??
    // provider — a bare streamFormat field does NOT select the lane (#102).
    overrideStreamFormat: () => lane as never,
    getEndpoint: () => "http://upstream.test/v1/chat/completions",
    getHeaders: () => ({}),
  } as unknown as ProviderTransport;
}

// Capture isolation: a successful answer writes req-*/resp-* captures wherever
// CLAUDISH_CAPTURE_DIR points — under a seat's ambient ops-shell env that is the
// REAL capture dir. Every test here gets a throwaway directory.
let capDir: string;
let prevCapture: string | undefined;

beforeEach(() => {
  capDir = join(tmpdir(), `claudish-ttft-sync-${process.pid}-${Date.now()}`);
  prevCapture = process.env.CLAUDISH_CAPTURE_DIR;
  process.env.CLAUDISH_CAPTURE_DIR = capDir;
  __resetCaptureDirMemo();
});

afterEach(() => {
  if (prevCapture === undefined) Reflect.deleteProperty(process.env, "CLAUDISH_CAPTURE_DIR");
  else process.env.CLAUDISH_CAPTURE_DIR = prevCapture;
  __resetCaptureDirMemo();
  try {
    rmSync(capDir, { recursive: true, force: true });
  } catch {}
});

interface Served {
  status: number;
  contentType: string;
  body: string;
  /** Everything the process wrote to stdout that carries the `[ttft]` tag. */
  ttft: string[];
}

/**
 * Drive ONE request through the real handler on `lane`. `stream` undefined =
 * the client sent no `stream` field at all.
 */
async function serve(lane: Lane, stream: boolean | undefined): Promise<Served> {
  const payload: Record<string, unknown> = {
    model: MODEL,
    max_tokens: 64,
    messages: [{ role: "user", content: "hello" }],
  };
  if (stream !== undefined) payload.stream = stream;

  const written: string[] = [];
  const realWrite = process.stdout.write;
  process.stdout.write = ((chunk: unknown) => {
    written.push(String(chunk));
    return true;
  }) as typeof realWrite;
  const restoreFetch = installStubFetch(
    () =>
      new Response(UPSTREAM[lane], {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      })
  );
  try {
    const handler = new ComposedHandler(makeTransport(lane), MODEL, MODEL, 8471, {});
    const app = new Hono();
    app.post("/v1/messages", (c: Context) => handler.handle(c, payload));
    const res = await app.request("/v1/messages", {
      method: "POST",
      body: JSON.stringify(payload),
      headers: { "content-type": "application/json" },
    });
    // Drain the body in BOTH modes: a streamed answer's [ttft] is written when
    // the stream is read, exactly as a client would read it.
    const body = await res.text();
    return {
      status: res.status,
      contentType: res.headers.get("content-type") ?? "",
      body,
      ttft: written.filter((l) => l.includes("[ttft]")),
    };
  } finally {
    restoreFetch();
    process.stdout.write = realWrite;
  }
}

describe("#1566 — a buffered (stream:false) answer flags its [ttft] line `sync`", () => {
  for (const lane of LANES) {
    test(`${lane}: stream:false → ONE [ttft] line ending \`sync\`, one JSON message`, async () => {
      const out = await serve(lane, false);
      // The answer is a real one, not a degraded empty message.
      expect(out.status).toBe(200);
      expect(out.contentType).toContain("application/json");
      const message = JSON.parse(out.body);
      expect(message.type).toBe("message");
      expect(JSON.stringify(message.content)).toContain(ANSWER);

      expect(out.ttft).toHaveLength(1);
      expect(out.ttft[0], out.ttft[0]).toMatch(SYNC_RE);
    });

    test(`${lane}: stream:true → ONE [ttft] line with NO flag, an SSE body`, async () => {
      const out = await serve(lane, true);
      expect(out.status).toBe(200);
      expect(out.contentType).toContain("text/event-stream");
      expect(out.body).toContain("event: message_start");
      expect(out.body).toContain(ANSWER);
      expect(out.body).toContain("event: message_stop");

      expect(out.ttft).toHaveLength(1);
      expect(out.ttft[0], out.ttft[0]).toMatch(STREAMED_RE);
    });
  }

  test("no `stream` field at all is sync too (`body.stream === true` ⇒ streaming, anything else ⇒ sync)", async () => {
    const out = await serve("openai-sse", undefined);
    expect(out.contentType).toContain("application/json");
    expect(out.ttft).toHaveLength(1);
    expect(out.ttft[0]).toMatch(SYNC_RE);
  });

  test("the two lines differ by the flag ALONE — same lane, same request", async () => {
    const streamed = await serve("anthropic-sse", true);
    const buffered = await serve("anthropic-sse", false);
    const strip = (line: string) =>
      line
        .replace(/ sync\n$/, "\n")
        .replace(/reqN=\d+/, "reqN=N")
        .replace(/=-?\d+ms/g, "=Xms");
    expect(strip(streamed.ttft[0])).toBe(strip(buffered.ttft[0]));
  });
});

describe("#1566 — the OpenAI ingress inherits the flag", () => {
  test("convertOpenAIRequestToAnthropic keeps `stream` strict: only true streams", () => {
    // `/v1/chat/completions` is converted and then runs through the SAME
    // ComposedHandler.handle(), so the flag follows the converted `stream`
    // field with no code of its own. A loose conversion (`stream: false` kept
    // as a truthy string, say) would flag a streamed OpenAI client `sync`.
    const base = { model: MODEL, messages: [{ role: "user", content: "hi" }] };
    expect(convertOpenAIRequestToAnthropic({ ...base, stream: true }).stream).toBe(true);
    expect(convertOpenAIRequestToAnthropic({ ...base, stream: false }).stream).not.toBe(true);
    expect(convertOpenAIRequestToAnthropic(base).stream).not.toBe(true);
  });
});
