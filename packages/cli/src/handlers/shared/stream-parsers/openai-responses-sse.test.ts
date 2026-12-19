/**
 * Instrumentation regression tests for the OpenAI Responses SSE parser.
 * The responses lane was operationally invisible (0 completion markers) — these
 * guard the [resp] / EOF-WITHOUT-COMPLETION / INCOMPLETE markers that make
 * gpt-5.6-sol completions measurable on the hub.
 */

import { describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { createResponsesStreamHandler, parseContextOverflow } from "./openai-responses-sse.js";
import { collectAnthropicSseToMessage } from "../collect-sse-message.js";
import { __resetCaptureDirMemo } from "../response-capture.js";

const SSE_HEADERS: Record<string, string> = {
  "Content-Type": "text/event-stream",
  "Cache-Control": "no-cache",
  Connection: "keep-alive",
};

function sseChunks(events: Array<Record<string, unknown>>): string {
  return events
    .map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`)
    .join("");
}

function mockContext() {
  const headers = new Headers();
  const json = () => null;
  const c: any = { header: (k: string, v: string) => headers.set(k, v), json, headers, req: {} };
  return c;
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
    // Give the pump's microtasks a tick to flush their writes.
    await Bun.sleep(50);
  } finally {
    process.stdout.write = originalWrite;
    console.log = originalLog;
  }
  return lines;
}

/**
 * Run with response capture pointed at a throwaway dir, then restore. Capture is
 * OFF by default in this suite (CLAUDISH_CAPTURE_DIR unset -> createResponseCapture
 * returns NOOP), so every capture assertion has to opt in explicitly — which is
 * also the honest shape of the contract: the [resp] marker only exists when a
 * capture dir is configured, exactly like the anthropic/openai/native lanes.
 */
async function withCapture<T>(run: (dir: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "claudish-resp-cap-"));
  const prev = process.env.CLAUDISH_CAPTURE_DIR;
  process.env.CLAUDISH_CAPTURE_DIR = dir;
  __resetCaptureDirMemo();
  try {
    return await run(dir);
  } finally {
    if (prev === undefined) delete process.env.CLAUDISH_CAPTURE_DIR;
    else process.env.CLAUDISH_CAPTURE_DIR = prev;
    __resetCaptureDirMemo();
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The single resp-*.sse this run wrote, once the fire-and-forget write lands. */
async function readCaptureFile(dir: string): Promise<{ name: string; body: string }> {
  for (let i = 0; i < 40; i++) {
    const name = readdirSync(dir).find((f) => f.endsWith(".sse"));
    if (name) return { name, body: readFileSync(join(dir, name), "utf8") };
    await Bun.sleep(25);
  }
  throw new Error(`no resp-*.sse written in ${dir} (contents: ${readdirSync(dir).join(", ")})`);
}

async function runStream(events: Array<Record<string, unknown>>) {
  const { lines, output } = await runStreamCollect(events);
  return { lines, output };
}

async function runStreamCollect(events: Array<Record<string, unknown>>) {
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(sseChunks(events)));
      controller.close();
    },
  });
  const response = new Response(stream, { headers: new Headers(SSE_HEADERS) });
  let output = "";
  const lines = await captureStdout(() => {
    const result = createResponsesStreamHandler(mockContext(), response, {
      modelName: "gpt-5.6-sol",
    }) as Response;
    // Drive the pump: the parser's ReadableStream start() only runs when the
    // returned body is consumed. Drain it fully (the client would too).
    return result.body?.pipeTo(
      new WritableStream({
        write(chunk: Uint8Array) {
          output += new TextDecoder().decode(chunk, { stream: true });
        },
      })
    );
  });
  return { lines, output };
}

describe("openai-responses-sse instrumentation", () => {
  test("response.completed writes a resp capture, and the marker carries usage", async () => {
    await withCapture(async (dir) => {
      const { lines } = await runStream([
        { type: "response.output_text.delta", delta: "ok" },
        {
          type: "response.completed",
          response: { usage: { input_tokens: 12, output_tokens: 5 } },
        },
      ]);

      const respLine = lines.find((l) => l.startsWith("  [resp] responses"));
      expect(respLine).toBeDefined();
      expect(respLine).toContain("model=gpt-5.6-sol");
      expect(respLine).toContain("closed=true stop=end_turn");

      // The whole point of #90: this lane used to emit a marker and write NO
      // file, so the corpus had no row for it at all.
      const { name, body } = await readCaptureFile(dir);
      expect(name).toMatch(/^resp-\d+-r\d+-.+-responses-gpt-5\.6-sol\.sse$/);
      expect(body).toContain("parser=responses");
      expect(body).toContain('"input_tokens":12');
      // The tap mirrors the bytes the parser actually SENT — the translated
      // Anthropic stream the client sees. (The upstream `response.completed` is
      // consumed by the parser and never tapped; asserting on it was the wrong
      // mental model, caught by running the test.)
      expect(body).toContain("event: content_block_delta");
      expect(body).toContain('"text":"ok"');
      expect(body).toContain("event: message_stop");

      // No premature-termination warning on a clean completed stream.
      expect(lines.some((l) => l.includes("EOF-WITHOUT-COMPLETION"))).toBe(false);
    });
  });

  test("with capture off the lane emits no [resp] marker at all (documented dependency)", async () => {
    const { lines } = await runStream([
      { type: "response.output_text.delta", delta: "ok" },
      { type: "response.completed", response: { usage: { input_tokens: 1, output_tokens: 1 } } },
    ]);
    // Same contract as the other three lanes: the marker IS the capture's.
    expect(lines.some((l) => l.startsWith("  [resp] "))).toBe(false);
  });

  test("early EOF without completion logs EOF-WITHOUT-COMPLETION (previously silent)", async () => {
    const { lines } = await runStream([
      { type: "response.output_text.delta", delta: "partial" },
    ]);
    const warnLine = lines.find((l) => l.includes("EOF-WITHOUT-COMPLETION"));
    expect(warnLine).toBeDefined();
    expect(warnLine).toContain("model=gpt-5.6-sol");
    expect(warnLine).toContain("text=true");
  });

  test("response.incomplete logs INCOMPLETE with the reason", async () => {
    const { lines } = await runStream([
      { type: "response.incomplete", reason: "max_output_tokens" },
    ]);
    expect(lines.some((l) => l.includes("INCOMPLETE model=gpt-5.6-sol"))).toBe(true);
    expect(lines.some((l) => l.includes("reason=max_output_tokens"))).toBe(true);
  });

  test("an in-stream API error is logged with its code", async () => {
    const { lines } = await runStream([
      { type: "error", error: { code: "server_error", message: "boom" } },
    ]);
    expect(
      lines.some((l) => l.includes("API error model=gpt-5.6-sol") && l.includes("code=server_error"))
    ).toBe(true);
  });

  test("parallel tool calls after text get sequential block indices (no gap, no duplicate stop)", async () => {
    // Regression 2026-08-27: the old index arithmetic (blockIndex +
    // functionCalls.size + (hasTextContent?1:0)) emitted 0,1,3 for text+2
    // parallel tools — skipping index 2 — and stopped the text block twice.
    // This is the dominant turn shape of the gpt-5.6-sol agentic lane.
    const { output } = await runStreamCollect([
      { type: "response.output_text.delta", delta: "Checking both." },
      {
        type: "response.output_item.added",
        item: { type: "function_call", id: "fc_1", call_id: "fc_1", name: "read_file", arguments: "" },
      },
      { type: "response.function_call_arguments.delta", call_id: "fc_1", delta: '{"p":"a"}' },
      {
        type: "response.output_item.added",
        item: { type: "function_call", id: "fc_2", call_id: "fc_2", name: "read_file", arguments: "" },
      },
      { type: "response.function_call_arguments.delta", call_id: "fc_2", delta: '{"p":"b"}' },
      { type: "response.output_item.done", item: { type: "function_call", call_id: "fc_1", id: "fc_1" } },
      { type: "response.output_item.done", item: { type: "function_call", call_id: "fc_2", id: "fc_2" } },
      { type: "response.completed", response: { usage: { input_tokens: 10, output_tokens: 4 } } },
    ]);
    const starts = [...output.matchAll(/event: content_block_start\ndata: ([^\n]*)/g)].map((m) => {
      const d = JSON.parse(m[1]);
      return `${d.index}:${d.content_block.type}`;
    });
    expect(starts).toEqual(["0:text", "1:tool_use", "2:tool_use"]);
    const stops = [...output.matchAll(/event: content_block_stop\ndata: ([^\n]*)/g)].map((m) => JSON.parse(m[1]).index);
    expect(stops).toEqual([0, 1, 2]); // exactly one stop per block, in order
  });
});

describe("context overflow must not report usage 0+0", () => {
  // Regression 2026-08-28: on an error event no `response.completed` ever
  // arrives, so the parser emitted `usage: {input_tokens: 0, output_tokens: 0}`
  // with stop_reason end_turn. A zero tells Claude Code the conversation is
  // EMPTY — its context gauge resets, auto-compact never fires, the session
  // stays in overflow and every later turn fails identically, which the user
  // experiences as "the agent ignores my messages" on the gpt-5.6-sol lane.
  const REAL_MSG =
    "This model's maximum context length is 272000 tokens. However, your messages resulted in 285000 tokens.";

  function firstMessageDelta(output: string) {
    const re = new RegExp("event: message_delta\ndata: ([^\n]*)");
    const m = output.match(re);
    return m ? JSON.parse(m[1]) : null;
  }

  test("parseContextOverflow extracts used and limit from the real backend wording", () => {
    expect(parseContextOverflow(REAL_MSG, "context_length_exceeded")).toEqual({
      used: 285000,
      limit: 272000,
    });
  });

  test("the limit is used as a lower bound when the used count is absent", () => {
    const r = parseContextOverflow("Input exceeds the context window of 272000 tokens.", "");
    expect(r?.used).toBe(272000);
  });

  test("a non-overflow error is left untouched", () => {
    expect(parseContextOverflow("boom", "server_error")).toBeUndefined();
    expect(parseContextOverflow("rate limited", "rate_limit_exceeded")).toBeUndefined();
  });

  test("the emitted message_delta carries the real input tokens, not 0", async () => {
    const { output, lines } = await runStreamCollect([
      { type: "error", error: { code: "context_length_exceeded", message: REAL_MSG } },
    ]);
    const delta = firstMessageDelta(output);
    expect(delta.usage.input_tokens).toBe(285000);
    expect(lines.some((l) => l.includes("CONTEXT-OVERFLOW") && l.includes("used=285000"))).toBe(
      true
    );
    // A body-stated count is not synthetic — aggregators may keep it.
    expect(lines.some((l) => l.includes("reported=285000") && l.includes("synthetic=false"))).toBe(
      true
    );
  });

  test("a generic error still reports zero usage (behavior unchanged)", async () => {
    const { output } = await runStreamCollect([
      { type: "error", error: { code: "server_error", message: "boom" } },
    ]);
    expect(firstMessageDelta(output).usage.input_tokens).toBe(0);
  });

  // Regression 2026-09-11: the two wordings above both STATE numbers. OpenAI's real
  // count-free wording names neither, so extraction yields nothing — and the
  // truthiness guard on the assignment left the report at its 0 initializer,
  // reintroducing the wedge this block exists to prevent. Measured in production:
  // reqN=2258 at 21:28:57Z and reqN=2541 at 21:35:36Z, same session, same wording,
  // with the client re-sending the error text as conversation content.
  const COUNT_FREE_MSG =
    "Your input exceeds the context window of this model. Please adjust your input and try again.";

  test("the count-free wording matches, yet extracts neither used nor limit", () => {
    const r = parseContextOverflow(COUNT_FREE_MSG, "context_length_exceeded");
    expect(r).toBeDefined();
    expect(r?.used).toBeUndefined();
    expect(r?.limit).toBeUndefined();
  });

  test("a count-free overflow is reported at the floor, not 0", async () => {
    const { output, lines } = await runStreamCollect([
      { type: "error", error: { code: "context_length_exceeded", message: COUNT_FREE_MSG } },
    ]);
    expect(firstMessageDelta(output).usage.input_tokens).toBeGreaterThanOrEqual(280_000);
    expect(lines.some((l) => l.includes("CONTEXT-OVERFLOW") && l.includes("used=?"))).toBe(true);
    // The floor produced this count, not the body — it must be greppable as synthetic
    // so #41/#89 aggregators can exclude it.
    expect(lines.some((l) => l.includes("synthetic=true"))).toBe(true);
  });
});

describe("transparent retry on early server_error (2026-09-02 Sol crashes)", () => {
  // OpenAI server_error arrives 1-54s AFTER the first event — outside the peek
  // window — and each surfaced one killed the agent turn, forcing a manual
  // relaunch with a full ~100-190k-token context re-upload. When the error
  // arrives while ZERO content blocks have been emitted, the retry is
  // invisible to the client and safe.

  function sseResponse(events: Array<Record<string, unknown>>): Response {
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(sseChunks(events)));
        controller.close();
      },
    });
    return new Response(stream, { headers: new Headers(SSE_HEADERS) });
  }

  function failingResponse(events: Array<Record<string, unknown>>, error: Error): Response {
    const stream = new ReadableStream({
      start(controller) {
        if (events.length > 0) {
          controller.enqueue(new TextEncoder().encode(sseChunks(events)));
        }
        setTimeout(() => controller.error(error), 1);
      },
    });
    return new Response(stream, { headers: new Headers(SSE_HEADERS) });
  }

  function socketCloseError(): Error {
    const cause = Object.assign(
      new Error(
        "The socket connection was closed unexpectedly. For more information, pass verbose: true in the second argument to fetch()"
      ),
      { code: "UND_ERR_SOCKET" }
    );
    return Object.assign(new TypeError("fetch failed"), { cause });
  }

  async function runResponseWithRetry(
    response: Response,
    retryUpstream: () => Promise<Response | null>,
    retryBackoffMs: readonly number[] = [1, 1]
  ) {
    let output = "";
    const lines = await captureStdout(() => {
      const result = createResponsesStreamHandler(mockContext(), response, {
        modelName: "gpt-5.6-sol",
        retryUpstream,
        retryBackoffMs,
      }) as Response;
      return result.body?.pipeTo(
        new WritableStream({
          write(chunk: Uint8Array) {
            output += new TextDecoder().decode(chunk, { stream: true });
          },
        })
      );
    });
    return { lines, output };
  }

  async function runWithRetry(
    events: Array<Record<string, unknown>>,
    retryUpstream: () => Promise<Response | null>,
    retryBackoffMs: readonly number[] = [1, 1]
  ) {
    return runResponseWithRetry(sseResponse(events), retryUpstream, retryBackoffMs);
  }

  test("server_error with zero blocks emitted is retried transparently", async () => {
    let calls = 0;
    const { lines, output } = await runWithRetry(
      [{ type: "error", error: { code: "server_error", message: "boom once" } }],
      async () => {
        calls++;
        return sseResponse([
          { type: "response.output_text.delta", delta: "recovered" },
          { type: "response.completed", response: { usage: { input_tokens: 9, output_tokens: 3 } } },
        ]);
      }
    );
    expect(calls).toBe(1);
    expect(lines.some((l) => l.includes("transparent retry 1/2"))).toBe(true);
    // The client saw the RETRIED stream, not the error.
    expect(output).toContain("recovered");
    expect(output).not.toContain("[API Error:");
    expect(output).toContain("event: message_stop");
  });

  test("server_is_overloaded after response.created but before content is retried transparently", async () => {
    let calls = 0;
    const { lines, output } = await runWithRetry(
      [
        { type: "response.created", response: { id: "resp_overloaded" } },
        {
          type: "error",
          code: "server_is_overloaded",
          message: "Our servers are currently overloaded. Please try again later.",
        },
      ],
      async () => {
        calls++;
        return sseResponse([
          { type: "response.output_text.delta", delta: "recovered from overload" },
          { type: "response.completed", response: { usage: { input_tokens: 9, output_tokens: 4 } } },
        ]);
      }
    );
    expect(calls).toBe(1);
    expect(lines.some((l) => l.includes("server_is_overloaded before any client-visible block"))).toBe(true);
    expect(output).toContain("recovered from overload");
    expect(output).not.toContain("[API Error:");
    expect(output).toContain("event: message_stop");
  });

  test("persistent server_is_overloaded uses the six-attempt patient budget", async () => {
    let calls = 0;
    const overload = {
      type: "error",
      code: "server_is_overloaded",
      message: "Our servers are currently overloaded. Please try again later.",
    };
    const { lines, output } = await runWithRetry(
      [{ type: "response.created", response: { id: "resp_overloaded" } }, overload],
      async () => {
        calls++;
        return sseResponse([{ type: "response.created", response: { id: `resp_retry_${calls}` } }, overload]);
      },
      [1, 1, 1, 1, 1, 1]
    );
    expect(calls).toBe(6);
    expect(lines.some((l) => l.includes("transparent retry 6/6"))).toBe(true);
    expect(output).toContain("[API Error: server_is_overloaded");
    expect(output).toContain("event: message_stop");
  });

  test("server_error AFTER client-visible content is never retried (would duplicate)", async () => {
    let calls = 0;
    const { output } = await runWithRetry(
      [
        { type: "response.output_text.delta", delta: "partial answer" },
        { type: "error", error: { code: "server_error", message: "mid-stream boom" } },
      ],
      async () => {
        calls++;
        return sseResponse([{ type: "response.completed", response: { usage: { input_tokens: 1, output_tokens: 1 } } }]);
      }
    );
    expect(calls).toBe(0);
    expect(output).toContain("[API Error: server_error mid-stream boom]");
  });

  test("retries are bounded at 2, then the error is surfaced", async () => {
    let calls = 0;
    const { lines, output } = await runWithRetry(
      [{ type: "error", error: { code: "server_error", message: "persistent boom" } }],
      async () => {
        calls++;
        // First retry: another server_error stream. Second: fetch failure (null).
        if (calls === 1) return sseResponse([{ type: "error", error: { code: "server_error", message: "again" } }]);
        return null;
      }
    );
    expect(calls).toBe(2);
    expect(lines.some((l) => l.includes("transparent retry 2/2"))).toBe(true);
    expect(output).toContain("[API Error: server_error again]");
  });

  test("socket close before content is retried transparently through a nested cause", async () => {
    let calls = 0;
    const { lines, output } = await runResponseWithRetry(
      failingResponse([], socketCloseError()),
      async () => {
        calls++;
        return sseResponse([
          { type: "response.output_text.delta", delta: "recovered after socket close" },
          { type: "response.completed", response: { usage: { input_tokens: 8, output_tokens: 4 } } },
        ]);
      }
    );

    expect(calls).toBe(1);
    expect(lines.some((line) => line.includes("socket close before any client-visible block"))).toBe(true);
    expect(output).toContain("recovered after socket close");
    expect(output).not.toContain("[Stream error:");
    expect(output).not.toContain("verbose: true");
    expect(output.match(/event: message_stop/g)?.length).toBe(1);
  });

  test("ECONNRESET before content uses the fast retry budget", async () => {
    let calls = 0;
    const resetError = Object.assign(new Error("read failed"), { code: "ECONNRESET" });
    const { lines, output } = await runResponseWithRetry(
      failingResponse([], resetError),
      async () => {
        calls++;
        return sseResponse([
          { type: "response.output_text.delta", delta: "reset recovered" },
          { type: "response.completed", response: { usage: { input_tokens: 4, output_tokens: 2 } } },
        ]);
      }
    );

    expect(calls).toBe(1);
    expect(lines.some((line) => line.includes("transparent retry 1/2"))).toBe(true);
    expect(output).toContain("reset recovered");
  });

  test("persistent pre-content socket closes exhaust two retries then terminate cleanly", async () => {
    let calls = 0;
    const { lines, output } = await runResponseWithRetry(
      failingResponse([], socketCloseError()),
      async () => {
        calls++;
        return failingResponse([], socketCloseError());
      }
    );

    expect(calls).toBe(2);
    expect(lines.some((line) => line.includes("transparent retry 2/2"))).toBe(true);
    expect(output).toContain("connection to the model provider was interrupted");
    expect(output).not.toContain("[Stream error:");
    expect(output).not.toContain("socket connection was closed unexpectedly");
    expect(output).not.toContain("verbose: true");
    expect(output.match(/event: message_stop/g)?.length).toBe(1);
  });

  test("a failed replacement fetch terminates without an unbounded retry", async () => {
    let calls = 0;
    const { output } = await runResponseWithRetry(
      failingResponse([], socketCloseError()),
      async () => {
        calls++;
        return null;
      }
    );

    expect(calls).toBe(1);
    expect(output).toContain("connection to the model provider was interrupted");
    expect(output).toContain('"stop_reason":"end_turn"');
    expect(output).toContain("event: message_stop");
  });

  test("socket close after partial text preserves content and never retries", async () => {
    let calls = 0;
    const { output } = await runResponseWithRetry(
      failingResponse(
        [{ type: "response.output_text.delta", delta: "partial answer" }],
        socketCloseError()
      ),
      async () => {
        calls++;
        return sseResponse([]);
      }
    );

    expect(calls).toBe(0);
    expect(output).toContain("partial answer");
    expect(output).toContain("connection to the model provider was interrupted");
    expect(output).not.toContain("[Stream error:");
    expect(output).not.toContain("verbose: true");
    const stops = [...output.matchAll(/event: content_block_stop\ndata: ([^\n]*)/g)].map((match) =>
      JSON.parse(match[1]).index
    );
    expect(stops).toEqual([0, 1]);
    expect(output.match(/event: message_stop/g)?.length).toBe(1);
  });

  test("socket close during a tool call closes its aliased block exactly once", async () => {
    let calls = 0;
    const { output } = await runResponseWithRetry(
      failingResponse(
        [
          {
            type: "response.output_item.added",
            item: {
              type: "function_call",
              id: "item_1",
              call_id: "fc_1",
              name: "read_file",
              arguments: "",
            },
          },
          {
            type: "response.function_call_arguments.delta",
            item_id: "item_1",
            delta: '{"path":"partial',
          },
        ],
        socketCloseError()
      ),
      async () => {
        calls++;
        return sseResponse([]);
      }
    );

    expect(calls).toBe(0);
    const stops = [...output.matchAll(/event: content_block_stop\ndata: ([^\n]*)/g)].map((match) =>
      JSON.parse(match[1]).index
    );
    expect(stops).toEqual([0, 1]);
    expect(output).toContain('"stop_reason":"end_turn"');
    expect(output).not.toContain('"stop_reason":"tool_use"');
    expect(output.match(/event: message_stop/g)?.length).toBe(1);
  });

  test("deterministic codes (context overflow) never retry", async () => {
    let calls = 0;
    const { output } = await runWithRetry(
      [{ type: "error", error: { code: "context_length_exceeded", message: "too big" } }],
      async () => {
        calls++;
        return sseResponse([]);
      }
    );
    expect(calls).toBe(0);
    expect(output).toContain("[API Error: context_length_exceeded too big]");
  });

  test("invalid_prompt moderation flag is retried transparently (2026-09-10 Sol flag)", async () => {
    let calls = 0;
    const { lines, output } = await runWithRetry(
      [
        {
          type: "error",
          error: {
            code: "invalid_prompt",
            message:
              "Invalid prompt: your prompt was flagged as potentially violating our usage policy. Please try again with a different prompt: https://platform.openai.com/docs/guides/reasoning#advice-on-prompting",
          },
        },
      ],
      async () => {
        calls++;
        return sseResponse([
          { type: "response.output_text.delta", delta: "recovered from moderation flag" },
          { type: "response.completed", response: { usage: { input_tokens: 9, output_tokens: 4 } } },
        ]);
      }
    );
    expect(calls).toBe(1);
    expect(
      lines.some((l) => l.includes("invalid_prompt") && l.includes("transparent retry 1/2"))
    ).toBe(true);
    expect(output).toContain("recovered from moderation flag");
    expect(output).not.toContain("[API Error:");
    expect(output).toContain("event: message_stop");
  });

  test("persistent invalid_prompt surfaces after the two fast retries", async () => {
    let calls = 0;
    const flag = {
      type: "error",
      error: {
        code: "invalid_prompt",
        message: "Invalid prompt: your prompt was flagged as potentially violating our usage policy.",
      },
    };
    const { lines, output } = await runWithRetry([flag], async () => {
      calls++;
      return sseResponse([flag]);
    });
    expect(calls).toBe(2);
    expect(lines.some((l) => l.includes("transparent retry 2/2"))).toBe(true);
    expect(output).toContain("[API Error: invalid_prompt");
    expect(output).toContain("event: message_stop");
  });
});

describe("#90 — the Sol/Codex lane closes its capture on every exit path", () => {
  // The marker is now emitted by the capture, at CLOSE. That is the one position
  // that also fires on a stream that HANGS, where the old completion-only marker
  // never did — which is why traffic-live.ps1's "NOT closed = HANG SUSPECTS"
  // count finally covers this lane.

  function sseResponse(events: Array<Record<string, unknown>>): Response {
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(sseChunks(events)));
        controller.close();
      },
    });
    return new Response(stream, { headers: new Headers(SSE_HEADERS) });
  }

  function failingResponse(events: Array<Record<string, unknown>>, error: Error): Response {
    const stream = new ReadableStream({
      start(controller) {
        if (events.length > 0) {
          controller.enqueue(new TextEncoder().encode(sseChunks(events)));
        }
        setTimeout(() => controller.error(error), 1);
      },
    });
    return new Response(stream, { headers: new Headers(SSE_HEADERS) });
  }

  function socketCloseError(): Error {
    const cause = Object.assign(new Error("The socket connection was closed unexpectedly."), {
      code: "UND_ERR_SOCKET",
    });
    return Object.assign(new TypeError("fetch failed"), { cause });
  }

  async function runResponse(response: Response, retryUpstream?: () => Promise<Response | null>) {
    let output = "";
    const lines = await captureStdout(() => {
      const result = createResponsesStreamHandler(mockContext(), response, {
        modelName: "gpt-5.6-sol",
        ...(retryUpstream ? { retryUpstream, retryBackoffMs: [1, 1] as const } : {}),
      }) as Response;
      return result.body?.pipeTo(
        new WritableStream({
          write(chunk: Uint8Array) {
            output += new TextDecoder().decode(chunk, { stream: true });
          },
        })
      );
    });
    return { lines, output };
  }

  /** Replay a Responses-wire fixture from test-fixtures/sse-responses/ verbatim. */
  function fixtureResponse(name: string): Response {
    const body = readFileSync(
      join(__dirname, "..", "..", "..", "test-fixtures", "sse-responses", name)
    );
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(body));
        controller.close();
      },
    });
    return new Response(stream, { headers: new Headers(SSE_HEADERS) });
  }

  // AC of #90: "a regression test replays a captured Responses stream fixture and
  // asserts the capture is written and its token counts match the fixture."
  //
  // No REAL captured fixture can exist for this lane — the lane is what never
  // wrote a capture — so this seeds one, following the SEED-* convention of the
  // other parsers' fixtures. Once the lane is live on the hub, a capture from the
  // corpus can replace it and turn this into a true replay.
  test("replaying the SEED Responses fixture writes a capture whose tokens match", async () => {
    await withCapture(async (dir) => {
      const { lines, output } = await runResponse(
        fixtureResponse("SEED-responses-text-only.sse")
      );

      // The replay really flowed through the parser to the client...
      expect(output).toContain("Bonjour depuis la lane Sol.");
      expect(lines.some((l) => l.startsWith("  [resp] responses"))).toBe(true);

      // ...and the corpus row carries the fixture's own counts. These two fields
      // are exactly what traffic-consumption.py's usage_of() reads out of the
      // SSE body (the coherent-triple reader since #600/#603) to attribute the
      // Sol lane, so a Sol request stops being dropped from the per-lane
      // rollup.
      const { name, body } = await readCaptureFile(dir);
      expect(name).toMatch(/^resp-\d+-r\d+-.+-responses-gpt-5\.6-sol\.sse$/);
      expect(body).toContain('"input_tokens":1234');
      expect(body).toContain('"output_tokens":567');
      expect(body).toContain("event: message_stop");
    });
  });

  test("an interrupted stream closes its capture with stop=interrupted", async () => {
    await withCapture(async (dir) => {
      // Text already visible -> no retry is safe -> the interrupt is terminal.
      const { lines } = await runResponse(
        failingResponse(
          [{ type: "response.output_text.delta", delta: "partial" }],
          socketCloseError()
        )
      );
      const respLine = lines.find((l) => l.startsWith("  [resp] responses"));
      expect(respLine).toBeDefined();
      expect(respLine).toContain("closed=true stop=interrupted");

      const { body } = await readCaptureFile(dir);
      expect(body).toContain('"path":"interrupted"');
      // The partial text the client actually received is IN the capture — that
      // is what makes an offline replay of a killed turn possible.
      expect(body).toContain("partial");
    });
  });

  test("a deterministic API error closes its capture with path=api-error", async () => {
    await withCapture(async (dir) => {
      const { lines } = await runResponse(
        sseResponse([
          { type: "error", error: { code: "server_error", message: "boom, not retryable here" } },
        ])
      );
      const respLine = lines.find((l) => l.startsWith("  [resp] responses"));
      expect(respLine).toBeDefined();
      const { body } = await readCaptureFile(dir);
      expect(body).toContain('"path":"api-error"');
      expect(body).toContain('"error":"server_error"');
    });
  });

  test("a context overflow is ONE response, counted once by the capture", async () => {
    await withCapture(async (dir) => {
      const { lines } = await runResponse(
        sseResponse([
          {
            type: "error",
            error: {
              code: "context_length_exceeded",
              message: "Your input exceeds the context window of this model.",
            },
          },
        ])
      );
      // The relabelled diagnostic keeps the greppable field...
      expect(lines.some((l) => l.includes("[ResponsesSSE] CONTEXT-OVERFLOW"))).toBe(true);
      expect(lines.some((l) => l.includes("synthetic=true"))).toBe(true);
      // ...and must NOT inflate traffic-live.ps1's "$responses" count, which is
      // /\[resp\]/ — a second [resp] line here would double every overflow.
      expect(lines.some((l) => l.includes("[resp] responses CONTEXT-OVERFLOW"))).toBe(false);
      expect(lines.filter((l) => l.startsWith("  [resp] responses")).length).toBe(1);

      const { body } = await readCaptureFile(dir);
      expect(body).toContain('"synthetic":true');
      expect(body).toContain('"overflow"');
    });
  });

  test("a client cancel closes the capture with closed=false and clears the ping", async () => {
    await withCapture(async (dir) => {
      // Upstream never closes: the CLIENT is the one who walks away.
      const upstream = new ReadableStream({
        start(controller) {
          controller.enqueue(
            new TextEncoder().encode(
              sseChunks([{ type: "response.output_text.delta", delta: "partial" }])
            )
          );
        },
      });
      const response = new Response(upstream, { headers: new Headers(SSE_HEADERS) });
      const lines = await captureStdout(async () => {
        const result = createResponsesStreamHandler(mockContext(), response, {
          modelName: "gpt-5.6-sol",
        }) as Response;
        const reader = result.body!.getReader();
        await reader.read();
        await reader.cancel();
        await Bun.sleep(60);
      });
      const respLine = lines.find((l) => l.startsWith("  [resp] responses"));
      expect(respLine).toBeDefined();
      expect(respLine).toContain("closed=false stop=client-cancel");

      const { body } = await readCaptureFile(dir);
      expect(body).toContain('"path":"cancel"');
    });
  });
});

describe("#186 — three-counter usage shape on the Codex lane", () => {
  // Pre-#186, this parser emitted `usage: { input_tokens: netted, output_tokens,
  // cache_read_input_tokens }` on all six terminal sites and seeded
  // message_start with `{ input_tokens: 0, output_tokens: 0 }` — a reduced
  // input with ONE sibling, and a seed carrying NEITHER cache key. The
  // client's per-key usage merge falls back to the seed for any delta key not
  // strictly > 0, so the missing cache_creation key resolved to `undefined`,
  // and the raw three-way sum feeding the context meter and the
  // auto-compaction threshold turned NaN. These tests reproduce that chain
  // against the documented client functions, then pin the fixed shape on
  // every terminal path.

  // Claude Code's per-key usage merge, verbatim from the shipped bundle
  // (2.1.17 cli.js; identical in 2.1.273 — extraction recorded in #186): a
  // delta value overrides the seed ONLY when strictly > 0; an absent delta
  // key falls back to the seed's, and an absent seed key makes that
  // fallback `undefined`.
  function clientUsageMerge(seed: any, delta: any) {
    const pick = (k: string) => (delta[k] !== null && delta[k] > 0 ? delta[k] : seed[k]);
    return {
      input_tokens: pick("input_tokens"),
      cache_creation_input_tokens: pick("cache_creation_input_tokens"),
      cache_read_input_tokens: pick("cache_read_input_tokens"),
      output_tokens: delta.output_tokens ?? seed.output_tokens,
    };
  }
  // The raw, non-coalescing three-way sum (same bundle) that feeds the
  // context-occupancy percentage and the auto-compaction threshold.
  const clientContextSum = (u: any) =>
    u.input_tokens + u.cache_creation_input_tokens + u.cache_read_input_tokens;

  function usageAt(output: string, event: string, path?: string): any {
    const re = new RegExp(`event: ${event}\\ndata: ([^\\n]*)`);
    const m = output.match(re);
    if (!m) return null;
    const data = JSON.parse(m[1]);
    return path ? path.split(".").reduce((o: any, k: string) => o?.[k], data) : data.usage;
  }

  function fixtureBody(name: string): Uint8Array {
    return readFileSync(join(__dirname, "..", "..", "..", "test-fixtures", "sse-responses", name));
  }

  async function runBody(body: Uint8Array | string) {
    const source = new ReadableStream({
      start(controller) {
        controller.enqueue(typeof body === "string" ? new TextEncoder().encode(body) : body);
        controller.close();
      },
    });
    const response = new Response(source, { headers: new Headers(SSE_HEADERS) });
    return drainResponse(response);
  }

  async function drainResponse(response: Response) {
    let output = "";
    await captureStdout(() => {
      const result = createResponsesStreamHandler(mockContext(), response, {
        modelName: "gpt-5.6-sol",
      }) as Response;
      return result.body!.pipeTo(
        new WritableStream({
          write(chunk: Uint8Array) {
            output += new TextDecoder().decode(chunk, { stream: true });
          },
        })
      );
    });
    return output;
  }

  function failingResponse(events: Array<Record<string, unknown>>, error: Error): Response {
    const stream = new ReadableStream({
      start(controller) {
        if (events.length > 0) {
          controller.enqueue(new TextEncoder().encode(sseChunks(events)));
        }
        setTimeout(() => controller.error(error), 1);
      },
    });
    return new Response(stream, { headers: new Headers(SSE_HEADERS) });
  }

  test("AC1 — the pre-#186 shape makes the client's context sum NaN (reproduction)", () => {
    // The exact literals this parser emitted before #186, numbers from the
    // SEED fixture: a seed without cache keys, a delta without cache_creation.
    const oldSeed = { input_tokens: 0, output_tokens: 0 };
    const oldDelta = { input_tokens: 3453, output_tokens: 214, cache_read_input_tokens: 95312 };
    const merged = clientUsageMerge(oldSeed, oldDelta);
    expect(merged.cache_creation_input_tokens).toBeUndefined();
    expect(Number.isNaN(clientContextSum(merged))).toBe(true);
  });

  test("AC1 — the fixed shape survives the same merge: finite, exact sum", async () => {
    const output = await runBody(fixtureBody("SEED-responses-cached-tokens.sse"));
    const merged = clientUsageMerge(
      usageAt(output, "message_start", "message.usage"),
      usageAt(output, "message_delta")
    );
    expect(Number.isNaN(clientContextSum(merged))).toBe(false);
    expect(clientContextSum(merged)).toBe(98765);
  });

  test("normal completion: all four usage keys on the delta, three input keys summing to the prompt", async () => {
    const output = await runBody(fixtureBody("SEED-responses-cached-tokens.sse"));
    const usage = usageAt(output, "message_delta");
    expect(Object.keys(usage).sort()).toEqual([
      "cache_creation_input_tokens",
      "cache_read_input_tokens",
      "input_tokens",
      "output_tokens",
    ]);
    expect(usage.input_tokens).toBe(3453);
    expect(usage.cache_read_input_tokens).toBe(95312);
    expect(usage.cache_creation_input_tokens).toBe(0);
    expect(usage.input_tokens + usage.cache_read_input_tokens + usage.cache_creation_input_tokens).toBe(98765);
    expect(usage.output_tokens).toBe(214);
    expect(output).toContain("event: message_stop");
  });

  test("api-error termination: the four keys ship even at zero usage (never-hang intact)", async () => {
    // server_error with no retryUpstream armed: the error is surfaced, the
    // turn ends on message_delta + message_stop, and the usage carries all
    // four keys — at explicit 0s rather than absent ones.
    const output = await runBody(
      sseChunks([{ type: "error", error: { code: "server_error", message: "boom" } }])
    );
    const usage = usageAt(output, "message_delta");
    expect(Object.keys(usage).sort()).toEqual([
      "cache_creation_input_tokens",
      "cache_read_input_tokens",
      "input_tokens",
      "output_tokens",
    ]);
    expect(usage.input_tokens).toBe(0);
    expect(usage.cache_creation_input_tokens).toBe(0);
    expect(usage.cache_read_input_tokens).toBe(0);
    expect(output).toContain("[API Error: server_error boom]");
    expect(output).toContain("event: message_stop");
  });

  test("interrupted termination: the four keys ship with the accumulated counts (never-hang intact)", async () => {
    // Text is visible (no transparent retry), usage was already accumulated
    // by response.completed, then the socket dies: finishInterruptedStream
    // emits the SAME four-key shape from those accumulated locals.
    const cause = Object.assign(
      new Error("The socket connection was closed unexpectedly."),
      { code: "UND_ERR_SOCKET" }
    );
    const socketClose = Object.assign(new TypeError("fetch failed"), { cause });
    const output = await drainResponse(
      failingResponse(
        [
          { type: "response.output_text.delta", delta: "partial" },
          {
            type: "response.completed",
            response: {
              usage: { input_tokens: 100, input_tokens_details: { cached_tokens: 60 }, output_tokens: 50 },
            },
          },
        ],
        socketClose
      )
    );
    const usage = usageAt(output, "message_delta");
    expect(Object.keys(usage).sort()).toEqual([
      "cache_creation_input_tokens",
      "cache_read_input_tokens",
      "input_tokens",
      "output_tokens",
    ]);
    expect(usage.input_tokens).toBe(40);
    expect(usage.cache_read_input_tokens).toBe(60);
    expect(usage.cache_creation_input_tokens).toBe(0);
    expect(usage.input_tokens + usage.cache_read_input_tokens + usage.cache_creation_input_tokens).toBe(100);
    expect(output).toContain("connection to the model provider was interrupted");
    expect(output.match(/event: message_stop/g)?.length).toBe(1);
  });

  test("a fully-cached turn ships UNSPLIT — never input_tokens 0 beside a full cache_read", async () => {
    // #179's rule, held by the shared shaper: the clamp makes cached === total,
    // and a delta input_tokens of 0 would be DISCARDED by the client's merge,
    // leaving the seed beside a full-size cache_read — roughly double context.
    const sse = sseChunks([
      { type: "response.output_text.delta", delta: "ok" },
      {
        type: "response.completed",
        response: {
          usage: { input_tokens: 500, input_tokens_details: { cached_tokens: 500 }, output_tokens: 7 },
        },
      },
    ]);
    const output = await runBody(sse);
    const usage = usageAt(output, "message_delta");
    expect(usage.input_tokens).toBe(500);
    expect(usage.cache_read_input_tokens).toBe(0);
    expect(usage.cache_creation_input_tokens).toBe(0);
    expect(output).toContain("event: message_stop");
  });
});

// ─── #1039 — multi-call arguments must reach the client ──────────────────────
//
// Founder (12/11, po-2028): on the `cx@` (Responses API) route a response
// carrying THREE function calls reached the client with `input: {}` on every
// block and ZERO `input_json_delta` — while a single-call response streamed
// five deltas normally, and the parallel run still billed output_tokens=67.
// The model generated the arguments; the parser lost them.
//
// The wire shape the provider actually sends is NOT established: the hub logs
// event TYPES only on this lane (`[ResponsesSSE] Event: <type>` — unlike
// openai-sse's `[SSE:openai]`, this parser never logs raw payloads), and the
// seat's reproduction files hold the DOWNSTREAM Anthropic wire. What IS known
// is finite: the Responses vocabulary has exactly three carriers for a
// function call's arguments — `response.function_call_arguments.delta` (the
// normal streaming path), `response.function_call_arguments.done` (the
// complete string), and the `arguments` field on the item itself at
// `response.output_item.done` / in `response.completed`'s output array — and
// the identity fields in use are three: `call_id`, `item_id`/`item.id`, and
// `output_index`. Main handles only carrier 1, and only two identity keys,
// dropping everything else in silence. These pins cover the carriers; each
// red-on-main pin below fails on main for its own reason.

describe("#1039 — multi-call: every tool_use block reaches the client with complete input", () => {
  const CALLS = [
    { id: "fc_1", call_id: "call_1", name: "get_weather", args: '{"city":"Paris"}' },
    { id: "fc_2", call_id: "call_2", name: "get_time", args: '{"tz":"Europe/Paris"}' },
    { id: "fc_3", call_id: "call_3", name: "echo_text", args: '{"text":"bonjour"}' },
  ];

  type ToolBlock = { index: number; id: string; name: string; input: string; lastDeltaSeq: number; stopSeq: number };

  /** Rebuild what the CLIENT assembles: tool blocks, their partial_json, event order. */
  function toolBlocks(output: string): ToolBlock[] {
    const blocks = new Map<number, ToolBlock>();
    const re = /event: (content_block_start|content_block_delta|content_block_stop)\ndata: ([^\n]*)/g;
    let seq = 0;
    for (const m of output.matchAll(re)) {
      seq++;
      const d = JSON.parse(m[2]);
      if (m[1] === "content_block_start" && d.content_block?.type === "tool_use") {
        blocks.set(d.index, {
          index: d.index,
          id: d.content_block.id,
          name: d.content_block.name,
          input: "",
          lastDeltaSeq: -1,
          stopSeq: -1,
        });
      } else if (m[1] === "content_block_delta" && d.delta?.type === "input_json_delta") {
        const b = blocks.get(d.index);
        if (b) {
          b.input += d.delta.partial_json;
          b.lastDeltaSeq = seq;
        }
      } else if (m[1] === "content_block_stop") {
        const b = blocks.get(d.index);
        if (b) b.stopSeq = seq;
      }
    }
    return [...blocks.values()].sort((a, b) => a.index - b.index);
  }

  function addedEvents() {
    return CALLS.map((c, i) => ({
      type: "response.output_item.added",
      output_index: i,
      item: { type: "function_call", id: c.id, call_id: c.call_id, name: c.name, arguments: "" },
    }));
  }

  function doneEvents(withArguments: boolean) {
    return CALLS.map((c, i) => ({
      type: "response.output_item.done",
      output_index: i,
      item: {
        type: "function_call",
        id: c.id,
        call_id: c.call_id,
        name: c.name,
        ...(withArguments ? { arguments: c.args } : {}),
      },
    }));
  }

  function completedEvent(withOutput: boolean) {
    return {
      type: "response.completed",
      response: {
        usage: { input_tokens: 10, output_tokens: 67 },
        ...(withOutput
          ? {
              output: CALLS.map((c) => ({
                type: "function_call",
                id: c.id,
                call_id: c.call_id,
                name: c.name,
                arguments: c.args,
              })),
            }
          : {}),
      },
    };
  }

  test("(a) arguments carried ONLY by the done items reach their blocks", async () => {
    // Each pin isolates ONE carrier: the completed output array here carries no
    // arguments, so an implementation that only reads it cannot pass this one.
    const { output } = await runStreamCollect([
      ...addedEvents(),
      ...doneEvents(true),
      completedEvent(false),
    ]);
    const blocks = toolBlocks(output);
    expect(blocks.map((b) => b.input)).toEqual(CALLS.map((c) => c.args));
    // The delta must precede the stop: after content_block_stop a delta is
    // not legal on the Anthropic wire.
    expect(blocks.every((b) => b.lastDeltaSeq > 0 && b.lastDeltaSeq < b.stopSeq)).toBe(true);
  });

  test("(b) arguments carried ONLY by the completed output array reach their blocks (and close them)", async () => {
    // No output_item.done at all: main never closed these blocks either.
    const { output } = await runStreamCollect([...addedEvents(), completedEvent(true)]);
    const blocks = toolBlocks(output);
    expect(blocks.map((b) => b.input)).toEqual(CALLS.map((c) => c.args));
    expect(blocks.every((b) => b.stopSeq > b.lastDeltaSeq)).toBe(true);
  });

  test("(c) deltas keyed ONLY by output_index land on their block", async () => {
    // The delta event's documented fields are item_id + output_index; a
    // compatible backend that omits item_id leaves main nothing to match on
    // (`event.call_id || event.item_id` = undefined -> silent drop). The done
    // and completed items carry NO arguments here — the deltas are the only
    // carrier this pin exercises.
    const { output } = await runStreamCollect([
      ...addedEvents(),
      ...CALLS.flatMap((c, i) => [
        { type: "response.function_call_arguments.delta", output_index: i, delta: c.args.slice(0, 6) },
        { type: "response.function_call_arguments.delta", output_index: i, delta: c.args.slice(6) },
      ]),
      ...doneEvents(false),
      completedEvent(false),
    ]);
    const blocks = toolBlocks(output);
    expect(blocks.map((b) => b.input)).toEqual(CALLS.map((c) => c.args));
  });

  test("(d) function_call_arguments.done is a carrier of its own", async () => {
    const { output } = await runStreamCollect([
      ...addedEvents(),
      ...CALLS.map((c, i) => ({
        type: "response.function_call_arguments.done",
        item_id: c.id,
        output_index: i,
        arguments: c.args,
      })),
      ...doneEvents(false),
      completedEvent(false),
    ]);
    const blocks = toolBlocks(output);
    expect(blocks.map((b) => b.input)).toEqual(CALLS.map((c) => c.args));
  });

  test("(e) an argument delta with no registered call logs ARG-DELTA-UNMATCHED once per identity", async () => {
    const { lines, output } = await runStreamCollect([
      { type: "response.function_call_arguments.delta", item_id: "fc_ghost", output_index: 9, delta: '{"a"' },
      { type: "response.function_call_arguments.delta", item_id: "fc_ghost", output_index: 9, delta: ":1}" },
      completedEvent(false),
    ]);
    const hits = lines.filter((l) => l.includes("ARG-DELTA-UNMATCHED"));
    expect(hits.length).toBe(1);
    expect(hits[0]).toContain("id=fc_ghost");
    // A dropped delta must never stall the turn.
    expect(output).toContain("event: message_stop");
  });

  test("(f) the buffered stream:false path assembles the same complete inputs", async () => {
    // ComposedHandler feeds the parser's SSE through collectAnthropicSseToMessage
    // when the client sent stream:false — the exact function pinned here.
    const events = [...addedEvents(), ...doneEvents(true), completedEvent(false)];
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(sseChunks(events)));
        controller.close();
      },
    });
    const response = new Response(stream, { headers: new Headers(SSE_HEADERS) });
    const parserResponse = createResponsesStreamHandler(mockContext(), response, {
      modelName: "gpt-5.6-sol",
    }) as Response;
    const message = await collectAnthropicSseToMessage(parserResponse, "gpt-5.6-sol");
    const toolUses = message.content.filter((b: any) => b.type === "tool_use");
    expect(toolUses.map((b: any) => b.input)).toEqual(CALLS.map((c) => JSON.parse(c.args)));
    expect(message.stop_reason).toBe("tool_use");
  });

  test("(g) the per-spec multi-call fixture replays with complete inputs", async () => {
    // A per-spec stream (deltas keyed by item_id, the full string also on the
    // done items) ALREADY works on main — this fixture is the multi-call
    // companion the lane never had, and the proof that the real-provider
    // deviation is in the SHAPE, not in multi-call itself.
    const body = readFileSync(
      join(__dirname, "..", "..", "..", "test-fixtures", "sse-responses", "SEED-responses-multicall-parallel.sse")
    );
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(body));
        controller.close();
      },
    });
    const response = new Response(stream, { headers: new Headers(SSE_HEADERS) });
    let output = "";
    await captureStdout(() => {
      const result = createResponsesStreamHandler(mockContext(), response, {
        modelName: "gpt-5.6-sol",
      }) as Response;
      return result.body!.pipeTo(
        new WritableStream({
          write(chunk: Uint8Array) {
            output += new TextDecoder().decode(chunk, { stream: true });
          },
        })
      );
    });
    const blocks = toolBlocks(output);
    expect(blocks.map((b) => b.input)).toEqual([
      '{"city":"Paris"}',
      '{"tz":"Europe/Paris"}',
      '{"text":"bonjour"}',
    ]);
  });

  test("(h) arguments on the ADDED item never double-emit when a delta repeats them (review B1)", async () => {
    // The blocking defect of the 14/11 review: the added carrier emitted at
    // open time, and the first delta appended the same string — the client
    // assembled `{"city":"Paris"}{"city":"Paris"}` on the stream, and `[{}]`
    // through collectAnthropicSseToMessage (the collector's JSON.parse falls
    // back to {}). Both paths are pinned: a pin on the streaming path alone
    // misses the buffered one.
    const events = [
      ...CALLS.map((c, i) => ({
        type: "response.output_item.added",
        output_index: i,
        item: { type: "function_call", id: c.id, call_id: c.call_id, name: c.name, arguments: c.args },
      })),
      ...CALLS.map((c, i) => ({
        type: "response.function_call_arguments.delta",
        item_id: c.id,
        output_index: i,
        delta: c.args,
      })),
      ...doneEvents(false),
      completedEvent(false),
    ];
    const { output } = await runStreamCollect(events);
    const blocks = toolBlocks(output);
    expect(blocks.map((b) => b.input)).toEqual(CALLS.map((c) => c.args));

    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(sseChunks(events)));
        controller.close();
      },
    });
    const response = new Response(stream, { headers: new Headers(SSE_HEADERS) });
    const parserResponse = createResponsesStreamHandler(mockContext(), response, {
      modelName: "gpt-5.6-sol",
    }) as Response;
    const message = await collectAnthropicSseToMessage(parserResponse, "gpt-5.6-sol");
    const toolUses = message.content.filter((b: any) => b.type === "tool_use");
    expect(toolUses.map((b: any) => b.input)).toEqual(CALLS.map((c) => JSON.parse(c.args)));
  });

  test("(i) function_call_arguments.done after equal deltas does not re-emit (review B1)", async () => {
    // The deltas are client-visible; the done event carries the same complete
    // string. Correct behaviour — pinned before someone turns the done carrier
    // into a second emission: nothing re-emitted, the client keeps its stream.
    const { output } = await runStreamCollect([
      ...addedEvents(),
      ...CALLS.flatMap((c, i) => [
        { type: "response.function_call_arguments.delta", item_id: c.id, output_index: i, delta: c.args.slice(0, 6) },
        { type: "response.function_call_arguments.delta", item_id: c.id, output_index: i, delta: c.args.slice(6) },
        { type: "response.function_call_arguments.done", item_id: c.id, output_index: i, arguments: c.args },
      ]),
      ...doneEvents(false),
      completedEvent(false),
    ]);
    const blocks = toolBlocks(output);
    expect(blocks.map((b) => b.input)).toEqual(CALLS.map((c) => c.args));
  });

  // ─── #1039 closure — the INTERLEAVED documented shape ─────────────────────
  //
  // The coordinator's closure order (file 21a, 21/11): the natural hub trace
  // never arrived (both sources dead — stdout hub retention ~3 d, --debug
  // never armed in prod), so the fixture is built from the DOCUMENTED event
  // shape instead. Every pin above delivers each call's deltas CONTIGUOUSLY
  // (SEED included: fc_1,fc_1,fc_2,fc_2,fc_3,fc_3) — none exercises a stream
  // where two calls' argument deltas ALTERNATE (fc_1,fc_2,fc_1,fc_2,…). A
  // single-accumulator implementation (one "current arguments" buffer, or
  // routing every delta to the most recently added call) assembles
  // `{"city"{"tz"…}` per block on exactly that wire; contiguous deltas hide
  // the class entirely. Documented delta/done identity: item_id +
  // output_index, NO call_id field on the delta events.
  const TWO_CALLS = [
    { id: "fc_1", call_id: "call_1", name: "get_weather", args: '{"city":"Paris"}', fragments: ['{"city"', ':"', 'Paris"}'] },
    { id: "fc_2", call_id: "call_2", name: "get_time", args: '{"tz":"Europe/Paris"}', fragments: ['{"tz"', ':"Europe', '/Paris"}'] },
  ];

  function twoAddedEvents() {
    return TWO_CALLS.map((c, i) => ({
      type: "response.output_item.added",
      output_index: i,
      item: { type: "function_call", id: c.id, call_id: c.call_id, name: c.name, arguments: "" },
    }));
  }

  function interleavedDeltas() {
    // A1, B1, A2, B2, A3, B3 — alternating by construction.
    return TWO_CALLS[0].fragments.flatMap((_, k) =>
      TWO_CALLS.map((c, i) => ({
        type: "response.function_call_arguments.delta",
        item_id: c.id,
        output_index: i,
        delta: c.fragments[k],
      }))
    );
  }

  function twoDoneItems(withArguments: boolean) {
    return TWO_CALLS.map((c, i) => ({
      type: "response.output_item.done",
      output_index: i,
      item: {
        type: "function_call",
        id: c.id,
        call_id: c.call_id,
        name: c.name,
        ...(withArguments ? { arguments: c.args } : {}),
      },
    }));
  }

  test("(j) INTERLEAVED deltas keyed by item_id+output_index land whole on their own blocks (sole carrier)", async () => {
    const events = [
      ...twoAddedEvents(),
      ...interleavedDeltas(),
      ...twoDoneItems(false),
      {
        type: "response.completed",
        response: { usage: { input_tokens: 10, output_tokens: 67 } },
      },
    ];
    // The interleaving contract lives on the INPUT, asserted before the
    // parser runs: the delta events really alternate fc_1,fc_2,… — that is
    // what makes this fixture interleaved, and what a contiguous rewrite of
    // interleavedDeltas() would silently undo. The parser's OUTPUT order is
    // deliberately NOT pinned: today's #1043 behaviour interleaves two open
    // blocks on the Anthropic wire, and a later change that serializes them
    // (buffer B until A stops) would be legal, not a regression.
    const deltaItemIds = events
      .filter((e: any) => e.type === "response.function_call_arguments.delta")
      .map((e: any) => e.item_id);
    expect(deltaItemIds).toEqual(["fc_1", "fc_2", "fc_1", "fc_2", "fc_1", "fc_2"]);
    const { output } = await runStreamCollect(events);
    const blocks = toolBlocks(output);
    expect(blocks.map((b) => b.input)).toEqual(TWO_CALLS.map((c) => c.args));
    expect(blocks.every((b) => b.lastDeltaSeq > 0 && b.lastDeltaSeq < b.stopSeq)).toBe(true);
  });

  test("(k) the buffered stream:false path assembles the same interleaved inputs", async () => {
    const events = [
      ...twoAddedEvents(),
      ...interleavedDeltas(),
      ...twoDoneItems(false),
      { type: "response.completed", response: { usage: { input_tokens: 10, output_tokens: 67 } } },
    ];
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(sseChunks(events)));
        controller.close();
      },
    });
    const response = new Response(stream, { headers: new Headers(SSE_HEADERS) });
    const parserResponse = createResponsesStreamHandler(mockContext(), response, {
      modelName: "gpt-5.6-sol",
    }) as Response;
    const message = await collectAnthropicSseToMessage(parserResponse, "gpt-5.6-sol");
    const toolUses = message.content.filter((b: any) => b.type === "tool_use");
    expect(toolUses.map((b: any) => b.input)).toEqual(TWO_CALLS.map((c) => JSON.parse(c.args)));
    expect(message.stop_reason).toBe("tool_use");
  });

  test("(l) the per-spec interleaved fixture (all carriers at once) replays without re-emitting", async () => {
    // responses-multicall-interleaved.sse: interleaved deltas AND the full
    // strings on function_call_arguments.done, the done items and the
    // completed output array — the realistic per-spec stream. The guards must
    // hold UNDER interleaving: each input arrives exactly once (equality
    // catches doubling) and no ARG-DONE-MISMATCH fires on the equal strings.
    const body = readFileSync(
      join(__dirname, "..", "..", "..", "test-fixtures", "sse-responses", "responses-multicall-interleaved.sse")
    );
    // Same interleaving contract as (j), on the FILE's own delta lines — the
    // hand-built artifact is checked against a contiguous rewrite of itself,
    // independently of how the parser emits its output blocks.
    const sseDeltaItemIds = body
      .toString()
      .split("\n")
      .filter((l) => l.startsWith("data: "))
      .map((l) => JSON.parse(l.slice(6)))
      .filter((e: any) => e.type === "response.function_call_arguments.delta")
      .map((e: any) => e.item_id);
    expect(sseDeltaItemIds).toEqual(["fc_1", "fc_2", "fc_1", "fc_2", "fc_1", "fc_2"]);
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(body));
        controller.close();
      },
    });
    const response = new Response(stream, { headers: new Headers(SSE_HEADERS) });
    let output = "";
    const lines = await captureStdout(() => {
      const result = createResponsesStreamHandler(mockContext(), response, {
        modelName: "gpt-5.6-sol",
      }) as Response;
      return result.body!.pipeTo(
        new WritableStream({
          write(chunk: Uint8Array) {
            output += new TextDecoder().decode(chunk, { stream: true });
          },
        })
      );
    });
    const blocks = toolBlocks(output);
    expect(blocks.map((b) => b.input)).toEqual(TWO_CALLS.map((c) => c.args));
    expect(output.match(/event: message_stop/g)?.length).toBe(1);
    expect(lines.some((l) => l.includes("ARG-DONE-MISMATCH"))).toBe(false);
  });
});

describe("#1208 — the reasoning tally reads the RAW wire, exactly once per stream", () => {
  // A resp-*.sse capture holds this parser's OUTPUT, so it can never answer
  // "did the provider send encrypted reasoning?". These pins hold the tally that
  // can: measured on the upstream events, printed at close, invisible to the
  // client. They also hold the line OUT of traffic-live's /\[resp\]/ count.
  const REASONING_RE =
    /^ {2}\[ResponsesSSE\] REASONING model=(\S+) reqN=(\d+) items=(\d+) encrypted=(\d+) encChars=(\d+) summary=(\d+) replayed=(\d+)$/;

  const markers = (lines: string[]) => lines.filter((l) => l.includes("] REASONING "));
  function numericFields(lines: string[]) {
    const found = markers(lines);
    expect(found.length, `exactly one REASONING line, got: ${JSON.stringify(found)}`).toBe(1);
    const m = REASONING_RE.exec(found[0].trimEnd());
    expect(m, `line must match the contract: "${found[0]}"`).not.toBeNull();
    return {
      model: m![1],
      reqN: m![2],
      items: m![3],
      encrypted: m![4],
      encChars: m![5],
      summary: m![6],
      replayed: m![7],
    };
  }

  test("a reasoning item carrying encrypted_content is counted (length too) and reaches the client ONLY as the carried signature of an empty thinking block", async () => {
    const base = [
      { type: "response.output_text.delta", delta: "ok" },
      { type: "response.completed", response: { usage: { input_tokens: 3, output_tokens: 1 } } },
    ];
    const withReasoning = [
      {
        type: "response.output_item.done",
        item: { type: "reasoning", id: "rs_1", encrypted_content: "BLOB123" },
      },
      ...base,
    ];
    const a = await runStream(withReasoning);
    const b = await runStream(base);
    const f = numericFields(a.lines);
    expect([f.model, f.items, f.encrypted, f.encChars, f.summary, f.replayed]).toEqual([
      "gpt-5.6-sol",
      "1",
      "1",
      "7",
      "0",
      "0",
    ]);
    // The tally itself reads; the hand-over changes ONLY the thinking block:
    // the visible text (message ids differ, so compare the text frames) is
    // byte-identical with and without the reasoning item.
    const texts = (out: string) =>
      out
        .split("\n")
        .filter((l) => l.includes('"type":"text_delta"'))
        .join("\n");
    expect(texts(a.output)).toBe(texts(b.output));
    // never as text, never under the wire's own key
    expect(a.output).not.toContain("encrypted_content");
    expect(a.output).not.toMatch(/"type": ?"thinking_delta"/);
    // the blob rides the signature of ONE thinking block, under the namespace
    // the native path strips (#1221) — that is the round trip's carrier
    expect(a.output).toContain(
      `"delta":{"type":"signature_delta","signature":"claudish-carried:v1:BLOB123"}`
    );
    expect(a.output.match(/"content_block":{"type":"thinking","thinking":""}/g)).toEqual([
      '"content_block":{"type":"thinking","thinking":""}'
    ]);
  });

  test("a reasoning item WITHOUT the field counts as an item and zero encrypted", async () => {
    const { lines } = await runStream([
      { type: "response.output_item.done", item: { type: "reasoning", id: "rs_2", summary: [] } },
      { type: "response.output_text.delta", delta: "ok" },
      { type: "response.completed", response: { usage: { input_tokens: 1, output_tokens: 1 } } },
    ]);
    const f = numericFields(lines);
    expect([f.items, f.encrypted, f.encChars]).toEqual(["1", "0", "0"]);
  });

  test("an empty encrypted_content is not a field — encrypted stays 0", async () => {
    const { lines } = await runStream([
      {
        type: "response.output_item.done",
        item: { type: "reasoning", id: "rs_3", encrypted_content: "" },
      },
      { type: "response.completed", response: { usage: { input_tokens: 1, output_tokens: 1 } } },
    ]);
    const f = numericFields(lines);
    expect([f.items, f.encrypted]).toEqual(["1", "0"]);
  });

  test("the same item on output_item.done AND in response.output is counted once", async () => {
    const item = { type: "reasoning", id: "rs_4", encrypted_content: "XYZ" };
    const { lines } = await runStream([
      { type: "response.output_item.done", item },
      {
        type: "response.completed",
        response: { output: [item], usage: { input_tokens: 1, output_tokens: 1 } },
      },
    ]);
    const f = numericFields(lines);
    expect([f.items, f.encrypted, f.encChars]).toEqual(["1", "1", "3"]);
  });

  test("reasoning_summary deltas are counted, and the zero case still prints", async () => {
    const withSummary = await runStream([
      { type: "response.reasoning_summary_text.delta", delta: "a" },
      { type: "response.reasoning_summary_text.delta", delta: "b" },
      { type: "response.completed", response: { usage: { input_tokens: 1, output_tokens: 1 } } },
    ]);
    expect(numericFields(withSummary.lines).summary).toBe("2");
    const plain = await runStream([
      { type: "response.output_text.delta", delta: "ok" },
      { type: "response.completed", response: { usage: { input_tokens: 1, output_tokens: 1 } } },
    ]);
    const f = numericFields(plain.lines);
    expect([f.items, f.encrypted, f.encChars, f.summary, f.replayed]).toEqual([
      "0",
      "0",
      "0",
      "0",
      "0",
    ]);
  });

  test("one more close path: an API error still prints the tally, exactly once", async () => {
    const { lines } = await runStream([
      { type: "response.output_item.done", item: { type: "reasoning", id: "rs_5", encrypted_content: "Q" } },
      { type: "error", error: { code: "invalid_request_error", message: "nope" } },
    ]);
    const f = numericFields(lines);
    expect([f.items, f.encrypted]).toEqual(["1", "1"]);
  });

  test("the cancel path ALONE prints the tally (upstream silent for good)", async () => {
    // The client's cancel is the ONLY close here: the upstream goes silent for
    // good, so no api-error, EOF or normal close can print the line on the
    // cancel path's behalf. This is the production case the tally exists for —
    // a client walks away from a stalled stream and the count is still kept.
    const upstream = new ReadableStream({
      start(controller) {
        controller.enqueue(
          new TextEncoder().encode(
            sseChunks([
              {
                type: "response.output_item.done",
                item: { type: "reasoning", id: "rs_silent", encrypted_content: "Z" },
              },
              { type: "response.output_text.delta", delta: "partial" },
            ])
          )
        );
      },
    });
    const response = new Response(upstream, { headers: new Headers(SSE_HEADERS) });
    const lines = await captureStdout(async () => {
      const result = createResponsesStreamHandler(mockContext(), response, {
        modelName: "gpt-5.6-sol",
      }) as Response;
      const reader = result.body!.getReader();
      const decoder = new TextDecoder();
      // Read until the parser has relayed the text delta: the item is tallied
      // BEFORE the client cancels, whatever the microtask order.
      let seen = "";
      for (let i = 0; i < 20 && !seen.includes("partial"); i++) {
        const chunk = await reader.read();
        if (chunk.done) break;
        seen += decoder.decode(chunk.value, { stream: true });
      }
      expect(seen).toContain("partial");
      await reader.cancel();
      await Bun.sleep(80);
    });
    const f = numericFields(lines);
    expect([f.items, f.encrypted, f.encChars]).toEqual(["1", "1", "1"]);
  });

  test("a reasoning item carried ONLY by the terminal response.output is counted", async () => {
    // Some Responses backends describe their reasoning items in the completed
    // payload alone — no output_item.done ever announces them. An item without
    // an id is counted each time it is seen (nothing to dedupe on); a
    // non-reasoning item in the same array is not.
    const { lines, output } = await runStream([
      { type: "response.output_text.delta", delta: "ok" },
      {
        type: "response.completed",
        response: {
          output: [
            { type: "reasoning", id: "rs_term", encrypted_content: "TERMONLY" },
            { type: "reasoning" },
            { type: "web_search_call", id: "ws_1", status: "completed" },
          ],
          usage: { input_tokens: 1, output_tokens: 1 },
        },
      },
    ]);
    const f = numericFields(lines);
    expect([f.items, f.encrypted, f.encChars]).toEqual(["2", "1", "8"]);
    // (#1208 writer) a terminal-only item is handed over too — under the carried
    // namespace, never as text, never under the wire's own key
    expect(output).toContain('"signature":"claudish-carried:v1:TERMONLY"');
    expect(output).not.toContain("TERMONLY\\n");
    expect(output).not.toContain('"type":"text_delta","text":"TERMONLY"');
  });

  test("client cancel still prints the tally — ONCE, even when the dead upstream talks again", async () => {
    // Upstream never closes: the client walks away (same shape as the #90 pin).
    // A client abort does NOT cancel the upstream reader here, so the upstream
    // can still deliver an `error` event afterwards, and the api-error branch
    // calls the close hook a SECOND time. The tally must stay one line — this is
    // the path the once-guard exists for.
    let push: ((event: Record<string, unknown>) => void) | null = null;
    const upstream = new ReadableStream({
      start(controller) {
        push = (event) => controller.enqueue(new TextEncoder().encode(sseChunks([event])));
        controller.enqueue(
          new TextEncoder().encode(
            sseChunks([
              { type: "response.output_item.done", item: { type: "reasoning", id: "rs_6" } },
              { type: "response.output_text.delta", delta: "partial" },
            ])
          )
        );
      },
    });
    const response = new Response(upstream, { headers: new Headers(SSE_HEADERS) });
    const lines = await captureStdout(async () => {
      const result = createResponsesStreamHandler(mockContext(), response, {
        modelName: "gpt-5.6-sol",
      }) as Response;
      const reader = result.body!.getReader();
      await reader.read();
      await reader.cancel();
      await Bun.sleep(40);
      push!({ type: "error", error: { code: "invalid_request_error", message: "after cancel" } });
      await Bun.sleep(80);
    });
    const f = numericFields(lines);
    expect([f.items, f.encrypted]).toEqual(["1", "0"]);
  });

  test("a transparent retry restarts the tally — the numbers describe the attempt that served", async () => {
    // Upstream attempt 1 offers reasoning, then dies on a retryable error before
    // any client-visible block; attempt 2 serves without reasoning. The marker
    // must describe the stream the client got (zeros), not the dead attempt.
    const resp = (events: Array<Record<string, unknown>>) =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(sseChunks(events)));
            controller.close();
          },
        }),
        { headers: new Headers(SSE_HEADERS) }
      );
    const first = resp([
      {
        type: "response.output_item.done",
        item: { type: "reasoning", id: "rs_dead", encrypted_content: "DEAD" },
      },
      { type: "error", error: { code: "server_error", message: "boom once" } },
    ]);
    let calls = 0;
    const lines = await captureStdout(() => {
      const result = createResponsesStreamHandler(mockContext(), first, {
        modelName: "gpt-5.6-sol",
        retryUpstream: async () => {
          calls++;
          return resp([
            { type: "response.output_text.delta", delta: "recovered" },
            {
              type: "response.completed",
              response: { usage: { input_tokens: 9, output_tokens: 3 } },
            },
          ]);
        },
        retryBackoffMs: [1],
      }) as Response;
      return result.body?.pipeTo(new WritableStream({ write() {} }));
    });
    expect(calls).toBe(1);
    const f = numericFields(lines);
    expect([f.items, f.encrypted, f.encChars, f.summary, f.replayed]).toEqual([
      "0",
      "0",
      "0",
      "0",
      "0",
    ]);
  });
});

describe("#1819 — the reasoning summary leaves as a `thinking` block, never as answer text (site 2 of #1208)", () => {
  // Every upstream here is BUILT from the documented wire shape of the events
  // (`event: <type>` + `data: <json>`), with synthetic deltas. Nothing is read
  // from a capture: a resp-*.sse capture holds this parser's OUTPUT, so it
  // cannot say what the provider sent, and capture content never enters a pin.
  interface Frame {
    event: string;
    data: any;
  }
  const frames = (output: string): Frame[] =>
    output
      .split("\n\n")
      .map((part) => part.split("\n"))
      .filter(
        (part) =>
          part.length === 2 && part[0].startsWith("event: ") && part[1].startsWith("data: ")
      )
      .map((part) => ({
        event: part[0].slice("event: ".length),
        data: JSON.parse(part[1].slice("data: ".length)),
      }));

  interface BlockShape {
    index: number;
    type: string;
    deltas: string[];
    stops: number;
  }
  /** Every block the client was shown, in open order: type, delta types, how often it stopped. */
  function blockShapes(output: string): BlockShape[] {
    const blocks: BlockShape[] = [];
    const byIndex = new Map<number, BlockShape>();
    for (const f of frames(output)) {
      if (f.event === "content_block_start") {
        const block: BlockShape = {
          index: f.data.index,
          type: String(f.data.content_block?.type),
          deltas: [],
          stops: 0,
        };
        blocks.push(block);
        byIndex.set(f.data.index, block);
      } else if (f.event === "content_block_delta") {
        byIndex.get(f.data.index)?.deltas.push(String(f.data.delta?.type));
      } else if (f.event === "content_block_stop") {
        const block = byIndex.get(f.data.index);
        if (block) block.stops++;
      }
    }
    return blocks;
  }
  const shape = (b: BlockShape) => [b.index, b.type, b.deltas, b.stops];
  /** Position of the first frame `pick` accepts — to order two frames against each other. */
  const frameAt = (output: string, pick: (f: Frame) => boolean): number =>
    frames(output).findIndex(pick);
  const stopAt = (output: string, index: number) =>
    frameAt(output, (f) => f.event === "content_block_stop" && f.data.index === index);
  const startAt = (output: string, index: number) =>
    frameAt(output, (f) => f.event === "content_block_start" && f.data.index === index);

  const SUMMARY_1 = "summary-delta-one";
  const SUMMARY_2 = "summary-delta-two";
  const ANSWER = "answer-delta";
  const summary = (delta: string) => ({ type: "response.reasoning_summary_text.delta", delta });
  const answer = (delta: string) => ({ type: "response.output_text.delta", delta });
  const DONE = {
    type: "response.completed",
    response: { usage: { input_tokens: 7, output_tokens: 3 } },
  };

  test("summary then answer: ONE thinking block, then a SEPARATE text block — the answer never carries the summary", async () => {
    const { output, lines } = await runStream([
      summary(SUMMARY_1),
      summary(SUMMARY_2),
      answer(ANSWER),
      DONE,
    ]);
    expect(blockShapes(output).map(shape)).toEqual([
      [0, "thinking", ["thinking_delta", "thinking_delta"], 1],
      [1, "text", ["text_delta"], 1],
    ]);
    // one prose block at a time: the summary's block is stopped before the answer's opens
    expect(stopAt(output, 0)).toBeLessThan(startAt(output, 1));
    expect(stopAt(output, 0)).toBeGreaterThanOrEqual(0);
    expect(startAt(output, 1)).toBeGreaterThanOrEqual(0);
    // each delta carries its own event's payload, on the delta type of its block
    const payloads = (output: string, deltaType: string, field: string) =>
      frames(output)
        .filter((f) => f.data.delta?.type === deltaType)
        .map((f) => f.data.delta[field]);
    expect(payloads(output, "thinking_delta", "thinking")).toEqual([SUMMARY_1, SUMMARY_2]);
    expect(payloads(output, "text_delta", "text")).toEqual([ANSWER]);
    // #772: the client routes a frame by its event line and validates it by its
    // JSON type — the pair agrees on every frame of this lane too.
    for (const f of frames(output)) expect(f.data.type).toBe(f.event);
    // the block TYPE changed; the tally did not
    const reasoning = lines.find((l) => l.includes("] REASONING "));
    expect(String(reasoning).trimEnd()).toMatch(/summary=2 replayed=0$/);
  });

  test("`stream: false` — the collector hands the summary and the answer back as two blocks, not one text", async () => {
    const { output } = await runStream([
      summary(SUMMARY_1),
      summary(SUMMARY_2),
      answer(ANSWER),
      DONE,
    ]);
    const message = await collectAnthropicSseToMessage(
      new Response(output, { headers: new Headers(SSE_HEADERS) }),
      "gpt-5.6-sol"
    );
    expect(message.content).toEqual([
      { type: "thinking", thinking: SUMMARY_1 + SUMMARY_2 },
      { type: "text", text: ANSWER },
    ]);
  });

  test("a summary arriving AFTER the answer started never fuses into the answer's block", async () => {
    const { output } = await runStream([answer(ANSWER), summary(SUMMARY_1), DONE]);
    expect(blockShapes(output).map(shape)).toEqual([
      [0, "text", ["text_delta"], 1],
      [1, "thinking", ["thinking_delta"], 1],
    ]);
    // one prose block at a time: the answer's block is stopped before the summary's opens
    expect(stopAt(output, 0)).toBeGreaterThanOrEqual(0);
    expect(stopAt(output, 0)).toBeLessThan(startAt(output, 1));
  });

  test("summary then a tool call: the summary's block is stopped before the tool_use block opens; indices stay 0,1", async () => {
    const call = {
      type: "function_call",
      id: "fc_1",
      call_id: "call_1",
      name: "read_file",
      arguments: '{"path":"a.txt"}',
    };
    const { output } = await runStream([
      summary(SUMMARY_1),
      { type: "response.output_item.added", output_index: 1, item: { ...call, arguments: "" } },
      {
        type: "response.function_call_arguments.delta",
        item_id: "fc_1",
        output_index: 1,
        delta: call.arguments,
      },
      { type: "response.output_item.done", output_index: 1, item: call },
      DONE,
    ]);
    expect(blockShapes(output).map(shape)).toEqual([
      [0, "thinking", ["thinking_delta"], 1],
      [1, "tool_use", ["input_json_delta"], 1],
    ]);
    expect(stopAt(output, 0)).toBeGreaterThanOrEqual(0);
    expect(stopAt(output, 0)).toBeLessThan(startAt(output, 1));
  });

  test("a body that ends without a terminal event: the summary's block is stopped, once, before the terminal frames", async () => {
    const { output, lines } = await runStream([summary(SUMMARY_1)]);
    expect(blockShapes(output).map(shape)).toEqual([[0, "thinking", ["thinking_delta"], 1]]);
    const all = frames(output);
    expect(all.filter((f) => f.event === "message_stop")).toHaveLength(1);
    const stop = all.findIndex((f) => f.event === "content_block_stop");
    expect(stop).toBeGreaterThanOrEqual(0);
    expect(stop).toBeLessThan(all.findIndex((f) => f.event === "message_delta"));
    // The marker's `text=` keeps its meaning across the change of block type:
    // prose HAD reached the client before the body ended, and it says so.
    const eof = lines.find((l) => l.includes("EOF-WITHOUT-COMPLETION"));
    expect(String(eof)).toMatch(/text=true tools=false/);
  });

  test("an API error after a summary: the block is stopped once, then the labeled error follows as its own text block", async () => {
    const { output } = await runStream([
      summary(SUMMARY_1),
      { type: "error", error: { code: "invalid_request_error", message: "nope" } },
    ]);
    expect(blockShapes(output).map(shape)).toEqual([
      [0, "thinking", ["thinking_delta"], 1],
      [1, "text", ["text_delta"], 1],
    ]);
    expect(output).toContain("[API Error: invalid_request_error nope]");
  });

  const resp = (events: Array<Record<string, unknown>>) =>
    new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(sseChunks(events)));
          controller.close();
        },
      }),
      { headers: new Headers(SSE_HEADERS) }
    );
  /** One request whose upstream is `first`; a retry, if any, is answered by `answer("recovered")`. */
  async function runWithRetry(first: Array<Record<string, unknown>>): Promise<{
    calls: number;
    lines: string[];
    output: string;
  }> {
    const counter = { calls: 0 };
    let output = "";
    const lines = await captureStdout(() => {
      const result = createResponsesStreamHandler(mockContext(), resp(first), {
        modelName: "gpt-5.6-sol",
        retryUpstream: async () => {
          counter.calls++;
          return resp([answer("recovered"), DONE]);
        },
        retryBackoffMs: [1],
      }) as Response;
      return result.body!.pipeTo(
        new WritableStream({
          write(chunk: Uint8Array) {
            output += new TextDecoder().decode(chunk, { stream: true });
          },
        })
      );
    });
    return { calls: counter.calls, lines, output };
  }

  test("a retryable error after a summary is NOT retried — the summary is client-visible; the turn ends labeled, every block stopped", async () => {
    const death = { type: "error", error: { code: "server_error", message: "boom" } };
    // Control, so the zero below is a measured zero: the SAME death with no
    // summary before it is still retried transparently (the #1208 never-hang line).
    const control = await runWithRetry([death]);
    expect(control.calls).toBe(1);
    expect(control.lines.filter((l) => l.includes("transparent retry"))).toHaveLength(1);

    const afterSummary = await runWithRetry([summary(SUMMARY_1), death]);
    expect(afterSummary.calls).toBe(0);
    expect(afterSummary.lines.filter((l) => l.includes("transparent retry"))).toHaveLength(0);
    expect(blockShapes(afterSummary.output).map(shape)).toEqual([
      [0, "thinking", ["thinking_delta"], 1],
      [1, "text", ["text_delta"], 1],
    ]);
    expect(afterSummary.output).toContain("[API Error: server_error boom]");
    expect(frames(afterSummary.output).filter((f) => f.event === "message_stop")).toHaveLength(1);
  });

  test("a policy refusal after a summary is logged `surface`, not `retry` — the marker says what the stream did", async () => {
    const refusal = {
      type: "error",
      error: { code: "invalid_prompt", message: "The prompt was flagged by our safety systems." },
    };
    const refusals = (lines: string[]) => lines.filter((l) => l.includes("[PolicyRefusal]"));
    // control: with nothing client-visible, the refusal is retried and said so
    const control = await runWithRetry([refusal]);
    expect(control.calls).toBe(1);
    expect(refusals(control.lines)).toHaveLength(1);
    expect(refusals(control.lines)[0]).toContain("action=retry");

    const afterSummary = await runWithRetry([summary(SUMMARY_1), refusal]);
    expect(afterSummary.calls).toBe(0);
    expect(refusals(afterSummary.lines)).toHaveLength(1);
    expect(refusals(afterSummary.lines)[0]).toContain("action=surface");
    expect(refusals(afterSummary.lines)[0]).toContain("lane=responses");
  });
});
