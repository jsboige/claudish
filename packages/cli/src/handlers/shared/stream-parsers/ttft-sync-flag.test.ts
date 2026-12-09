/**
 * #1566 grain 1 — a buffered (sync) local answer says so on its `[ttft]` line.
 *
 * The issue's class 2: the ComposedHandler `stream:false` path drives the SAME
 * three stream parsers (the upstream is always streamed, then collected into
 * one JSON `message`), so a locally served sync answer emitted a `[ttft]` line
 * byte-identical to a relayed stream's. On a NOMINAL sidecar a header-deadline
 * fallthrough is served LOCALLY and then counted as relayed volume (#1566,
 * measured 08/12 on ai-01).
 *
 * The fix is ONE trailing ` sync` token on the line, threaded from the
 * handler's single `wantsStreaming` predicate through each parser's options
 * into the shared builder (`traffic-markers.ts`). Absent flag = the answer was
 * streamed — or the image predates #1566. Streamed lines stay byte-identical.
 *
 * The producer-format pins live in
 * fork/middleware/traffic-format-producer.test.ts (builder + fixtures +
 * consumer regexes); THIS file proves behaviour: the three parsers and the
 * handler actually carry the flag, and none of them invents a second form.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Context, Hono } from "hono";
import type { ProviderTransport } from "../../../providers/transport/types.js";
import { ComposedHandler } from "../../composed-handler.js";
import { __resetCaptureDirMemo } from "../response-capture.js";
import { createAnthropicPassthroughStream } from "./anthropic-sse.js";
import { createResponsesStreamHandler } from "./openai-responses-sse.js";
import { createStreamingResponseHandler } from "./openai-sse.js";

type HandleRequest = Parameters<ComposedHandler["handle"]>[1];
type TextProcessor = Parameters<typeof createStreamingResponseHandler>[2];

/** The pre-#1566 shape: no flag, anchored — any added token goes red here. */
const STREAMED_RE =
  /^ {2}\[ttft\] (openai|anthropic|responses) model=(\S+) reqN=(\d+) headers=(-?\d+)ms firstEvent=(\d+)ms total=(-?\d+)ms$/;
/** The sync shape: the same fields and ONE trailing token, at the END. */
const SYNC_RE =
  /^ {2}\[ttft\] (openai|anthropic|responses) model=(\S+) reqN=(\d+) headers=(-?\d+)ms firstEvent=(\d+)ms total=(-?\d+)ms sync$/;

const CAPTURE_DIR = join(tmpdir(), `claudish-ttft-sync-${process.pid}`);
let prevCapture: string | undefined;

beforeEach(() => {
  rmSync(CAPTURE_DIR, { recursive: true, force: true });
  // The capture dir is memoized after the first mkdir: without this reset the
  // previous test's deleted dir is reused and every write logs ENOENT.
  __resetCaptureDirMemo();
  prevCapture = process.env.CLAUDISH_CAPTURE_DIR;
  process.env.CLAUDISH_CAPTURE_DIR = CAPTURE_DIR;
});

afterEach(async () => {
  if (prevCapture === undefined) Reflect.deleteProperty(process.env, "CLAUDISH_CAPTURE_DIR");
  else process.env.CLAUDISH_CAPTURE_DIR = prevCapture;
  // Captures are fire-and-forget: let the write land before removing the dir.
  await new Promise((r) => setTimeout(r, 25));
  rmSync(CAPTURE_DIR, { recursive: true, force: true });
  __resetCaptureDirMemo();
});

/** Run `fn` with stdout intercepted; returns every line written meanwhile. */
async function captureStdout(fn: () => Promise<void>): Promise<string[]> {
  const written: string[] = [];
  const realWrite = process.stdout.write.bind(process.stdout);
  const fakeWrite = (chunk: string | Uint8Array): boolean => {
    written.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString());
    return true;
  };
  (process.stdout as unknown as { write: typeof fakeWrite }).write = fakeWrite;
  try {
    await fn();
  } finally {
    (process.stdout as unknown as { write: typeof realWrite }).write = realWrite;
  }
  return written.join("").split("\n");
}

function sseResponse(raw: string): Response {
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(raw));
      controller.close();
    },
  });
  return new Response(stream, { headers: { "Content-Type": "text/event-stream" } });
}

interface MockContext {
  req: Record<string, never>;
  json: (body: unknown, status?: number) => Response;
  body: (stream: ReadableStream, init?: ResponseInit) => Response;
}

function mockContext(): Context {
  const ctx: MockContext = {
    req: {},
    json: (body, status) =>
      new Response(JSON.stringify(body), {
        status: status ?? 200,
        headers: { "content-type": "application/json" },
      }),
    body: (stream, init) => new Response(stream, init),
  };
  return ctx as unknown as Context;
}

async function drain(response: Response): Promise<void> {
  await response.body!.pipeTo(new WritableStream({ write() {} }));
}

function ttftLines(lines: string[], label: string): string[] {
  return lines.filter((l) => l.includes(`[ttft] ${label} `));
}

const OPENAI_FRAMES = `data: ${JSON.stringify({
  id: "x",
  object: "chat.completion.chunk",
  choices: [{ index: 0, delta: { content: "hello" }, finish_reason: null }],
})}\n\ndata: [DONE]\n\n`;

const ANTHROPIC_FRAMES = [
  'event: message_start\ndata: {"type":"message_start","message":{"id":"m","type":"message","role":"assistant","content":[],"model":"glm-5.2","stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":1,"output_tokens":0}}}\n',
  'event: message_stop\ndata: {"type":"message_stop"}\n',
].join("\n");

const RESPONSES_FRAMES = [
  `data: ${JSON.stringify({ type: "response.created", response: { id: "r", model: "gpt-5.6-sol" } })}\n`,
  `data: ${JSON.stringify({
    type: "response.completed",
    response: {
      id: "r",
      model: "gpt-5.6-sol",
      status: "completed",
      output: [],
      usage: { input_tokens: 1, output_tokens: 1 },
    },
  })}\n`,
  "data: [DONE]\n",
].join("\n");

/** Drive one parser lane; returns its `[ttft]` lines. */
async function runParserLane(
  lane: "openai" | "anthropic" | "responses",
  clientSync?: boolean
): Promise<string[]> {
  const lines = await captureStdout(async () => {
    const ctx = mockContext();
    if (lane === "openai") {
      const res = createStreamingResponseHandler(
        ctx,
        sseResponse(OPENAI_FRAMES),
        {
          processTextContent: (t: string) => ({ cleanedText: t, wasTransformed: false }),
        } as unknown as TextProcessor,
        "glm-5.2",
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        clientSync
      );
      await drain(res);
    } else if (lane === "anthropic") {
      const res = createAnthropicPassthroughStream(ctx, sseResponse(ANTHROPIC_FRAMES), {
        modelName: "glm-5.2",
        clientSync,
      });
      await drain(res);
    } else {
      const res = createResponsesStreamHandler(ctx, sseResponse(RESPONSES_FRAMES), {
        modelName: "gpt-5.6-sol",
        clientSync,
      });
      await drain(res);
    }
  });
  return ttftLines(lines, lane);
}

describe("#1566 — each parser carries the sync flag through the shared builder", () => {
  for (const lane of ["openai", "anthropic", "responses"] as const) {
    test(`${lane}: clientSync=true appends the trailing token, once`, async () => {
      const lines = await runParserLane(lane, true);
      expect(lines.length).toBe(1);
      expect(SYNC_RE.test(lines[0]), lines[0]).toBe(true);
      // The token is LAST, and nothing before it moved.
      expect(lines[0].endsWith(" sync")).toBe(true);
    });

    test(`${lane}: absent/false leaves the pre-#1566 line untouched`, async () => {
      for (const flag of [undefined, false]) {
        const lines = await runParserLane(lane, flag);
        expect(lines.length).toBe(1);
        expect(STREAMED_RE.test(lines[0]), lines[0]).toBe(true);
        expect(lines[0]).not.toContain(" sync");
      }
    });
  }
});

describe("#1566 — the handler's ONE predicate decides the flag", () => {
  const OPENAI_SSE = `data: ${JSON.stringify({
    id: "x",
    object: "chat.completion.chunk",
    choices: [{ index: 0, delta: { content: "hi" }, finish_reason: "stop" }],
  })}\n\ndata: [DONE]\n\n`;

  function transport(): ProviderTransport {
    return {
      name: "ttft-sync-test",
      displayName: "Test",
      streamFormat: "openai-sse",
      getEndpoint: () => "http://upstream.test/v1/chat/completions",
      getHeaders: () => ({}),
    } as unknown as ProviderTransport;
  }

  /**
   * One request through ComposedHandler.handle, the way the route drives it.
   * `stream` mirrors the client body: true, false, or ABSENT (the issue's
   * measured client sent no `stream` field at all).
   */
  async function runHandle(
    stream: boolean | undefined
  ): Promise<{ marker: string; lines: string[] }> {
    const payload = {
      model: "glm-5.2",
      max_tokens: 64,
      ...(stream === undefined ? {} : { stream }),
      messages: [{ role: "user", content: "hi" }],
    };
    const fetchHolder = globalThis as unknown as { fetch: typeof fetch };
    const original = fetchHolder.fetch;
    fetchHolder.fetch = (async () =>
      new Response(OPENAI_SSE, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      })) as unknown as typeof fetch;
    try {
      const handler = new ComposedHandler(transport(), "glm-5.2", "glm-5.2", 8462, {});
      const app = new Hono();
      app.post("/v1/messages", async (c) => handler.handle(c, payload as unknown as HandleRequest));
      const lines = await captureStdout(async () => {
        const res = await app.request("/v1/messages", {
          method: "POST",
          body: JSON.stringify(payload),
          headers: { "content-type": "application/json" },
        });
        // Drain either shape: sync is buffered inside handle(), streaming is
        // parsed while the body is read.
        await res.text();
      });
      const markers = ttftLines(lines, "openai");
      expect(markers.length).toBe(1);
      return { marker: markers[0], lines };
    } finally {
      fetchHolder.fetch = original;
    }
  }

  test("stream:false → the buffered answer's marker says sync", async () => {
    const { marker } = await runHandle(false);
    expect(SYNC_RE.test(marker), marker).toBe(true);
  });

  test("stream ABSENT → sync too (the measured client sent no stream field)", async () => {
    const { marker } = await runHandle(undefined);
    expect(SYNC_RE.test(marker), marker).toBe(true);
  });

  test("stream:true → the marker is the streamed shape, no flag", async () => {
    const { marker } = await runHandle(true);
    expect(STREAMED_RE.test(marker), marker).toBe(true);
    expect(marker).not.toContain(" sync");
  });

  test("the buffering decision and the flag share ONE source expression", () => {
    // A second `wantsStreaming` predicate would let the marker and the actual
    // buffering drift apart silently — the review-level failure this pin names.
    const src = readFileSync(join(import.meta.dir, "../../composed-handler.ts"), "utf8");
    expect(src.match(/const wantsStreaming = payload\?\.stream === true;/g)?.length).toBe(1);
    // … and the flag is that predicate's negation, passed to handleStream.
    expect(src).toContain("!wantsStreaming");
  });
});
