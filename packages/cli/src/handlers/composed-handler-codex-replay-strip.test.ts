/**
 * #2144 — a refusal of a body that replays encrypted reasoning, through the
 * REAL handler, the REAL parser and the REAL adapter, against a stub upstream
 * that refuses while a `reasoning` item is present.
 *
 * The measured class (hub, 27/12 → 30/12): five sessions of the Codex lane
 * were answered `invalid_prompt` on every shot, up to 32 h, and #65's
 * identical-body retry cannot succeed — it sends the body that was just
 * refused. Replayed without its `reasoning` items the same five bodies were
 * served, five out of five.
 *
 * What is pinned here — the issue's "Done when":
 *   1. a refused body with replayed items is served on its SECOND attempt,
 *      and that attempt carries none of them;
 *   2. the next request of that session carries none, from the first attempt;
 *   3. a body without replayed items keeps today's behaviour (#65: two
 *      identical retries, then the labeled terminal turn).
 *
 * Plus what the fix must NOT do: re-issue twice, re-issue after the client
 * holds a visible block, remember a session whose re-issue was refused, or
 * touch anything when its kill switch is off.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { CodexAPIFormat, countReplayedReasoningItems } from "../adapters/codex-api-format.js";
import type { ProviderTransport } from "../providers/transport/types.js";
import { installStubFetch } from "../test-support/stub-fetch.js";
import { ComposedHandler } from "./composed-handler.js";
import { resetCodexReplaySuspendForTests } from "./shared/codex-replay-strip.js";
import { setPolicyRetryBackoffForTests } from "./shared/stream-parsers/policy-refusal.js";
import { CARRIED_SIGNATURE_PREFIX } from "./shared/thinking-signature.js";

const MODEL = "gpt-6.1-terra";
const SWITCH = "CLAUDISH_CODEX_REPLAY_STRIP";
const BLOB = "gAAAAABofQc9c3VwZXJTeYNyZXQtYmxvYg";
const CARRIED = CARRIED_SIGNATURE_PREFIX + BLOB;
const USAGE = { input_tokens: 12, output_tokens: 6 };

/** The message OpenAI answers a flagged prompt with (the #155 fleet wording). */
const REFUSAL_MESSAGE =
  "Invalid prompt: your prompt was flagged as potentially violating our usage policy. Please try again with a different prompt: https://platform.openai.com/docs/guides/reasoning#advice-on-prompting";

const TOOL = {
  name: "read_file",
  description: "Read one file",
  input_schema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
};

const SESSION_A = "beb0d91f-0aaa-4bbb-8ccc-ddddeeeeffff";
const SESSION_B = "3395ebf6-1111-4222-8333-444444444444";
const SESSION_C = "c7fe46e8-2222-4333-8444-555555555555";

const metadata = (sessionId: string) => ({
  user_id: JSON.stringify({
    device_id: "device-1",
    account_uuid: "account-1",
    session_id: sessionId,
  }),
});

/** The client's history of a tool loop, with the turn's thinking block echoed back. */
const REPLAYING_HISTORY = [
  { role: "user", content: [{ type: "text", text: "read a.txt" }] },
  {
    role: "assistant",
    content: [
      { type: "thinking", thinking: "reading the file", signature: CARRIED },
      { type: "tool_use", id: "call_1", name: "read_file", input: { path: "a.txt" } },
    ],
  },
  {
    role: "user",
    content: [{ type: "tool_result", tool_use_id: "call_1", content: "contents of a.txt" }],
  },
];

/** The same loop WITHOUT a carried signature: nothing to replay. */
const PLAIN_HISTORY = [
  { role: "user", content: [{ type: "text", text: "read a.txt" }] },
  {
    role: "assistant",
    content: [{ type: "tool_use", id: "call_1", name: "read_file", input: { path: "a.txt" } }],
  },
  {
    role: "user",
    content: [{ type: "tool_result", tool_use_id: "call_1", content: "contents of a.txt" }],
  },
];

// ─── harness ────────────────────────────────────────────────────────────────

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

/** The refusal as a plain HTTP 4xx body — the class the hub measured. */
function refusalResponse(): Response {
  return new Response(
    JSON.stringify({ error: { code: "invalid_prompt", message: REFUSAL_MESSAGE } }),
    {
      status: 400,
      headers: { "content-type": "application/json" },
    }
  );
}

/** The refusal as an SSE error frame — the same class, arriving in the stream. */
const REFUSAL_FRAME = { type: "error", code: "invalid_prompt", message: REFUSAL_MESSAGE };

const SERVED_TURN = [
  { type: "response.created", response: { id: "resp_1" } },
  { type: "response.output_text.delta", delta: "served-text" },
  { type: "response.completed", response: { usage: USAGE } },
];

async function captureStdout(run: () => Promise<void> | void): Promise<string[]> {
  const lines: string[] = [];
  const originalWrite = process.stdout.write;
  const originalLog = console.log;
  process.stdout.write = ((chunk: any) => {
    lines.push(String(chunk));
    return true;
  }) as any;
  console.log = (...args: unknown[]) => {
    lines.push(`${args.join(" ")}\n`);
  };
  try {
    await run();
    await Bun.sleep(200); // the first forceConsole write buffers longer than a fast call
  } finally {
    process.stdout.write = originalWrite;
    console.log = originalLog;
  }
  return lines;
}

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

interface Seen {
  /** every body the handler handed to fetch, in order */
  bodies: Array<Record<string, any>>;
  /** what the client got */
  output: string;
  status: number;
  lines: string[];
}

async function send(
  upstream: (body: Record<string, any>, call: number) => Response,
  messages: unknown[],
  opts: {
    sessionId?: string;
    /** `metadata.user_id` as sent, when the test is about its SHAPE. */
    userId?: unknown;
    stream?: boolean;
    env?: Record<string, string>;
  } = {}
): Promise<Seen> {
  const bodies: Array<Record<string, any>> = [];
  let output = "";
  let status = 0;
  const restore = installStubFetch(async (req) => {
    const body = JSON.parse(await req.text()) as Record<string, any>;
    bodies.push(body);
    return upstream(body, bodies.length);
  });
  try {
    return await withEnv(opts.env ?? {}, async () => {
      const lines = await captureStdout(async () => {
        const adapter = new CodexAPIFormat(MODEL);
        const handler = new ComposedHandler(makeTransport(), MODEL, MODEL, 8491, {
          adapter,
        } as never);
        const payload: Record<string, unknown> = {
          model: MODEL,
          max_tokens: 1024,
          stream: opts.stream !== false,
          tools: [TOOL],
          messages,
        };
        if (opts.sessionId) (payload as any).metadata = metadata(opts.sessionId);
        if ("userId" in opts) (payload as any).metadata = { user_id: opts.userId };
        const app = new Hono();
        app.post("/v1/messages", (ctx) => handler.handle(ctx, payload as never));
        const res = await app.request("/v1/messages", {
          method: "POST",
          body: JSON.stringify(payload),
          headers: { "content-type": "application/json" },
        });
        status = res.status;
        output = await res.text();
      });
      return { bodies, output, status, lines };
    });
  } finally {
    restore();
  }
}

/** The upstream of the measured class: refuses while a `reasoning` item is present. */
const refusesWhileReplay = (body: Record<string, any>): Response =>
  countReplayedReasoningItems(body) > 0 ? refusalResponse() : sseResponse(SERVED_TURN);

/** The same class, arriving in the stream. */
const refusesInStreamWhileReplay = (body: Record<string, any>): Response =>
  countReplayedReasoningItems(body) > 0
    ? sseResponse([{ type: "response.created", response: { id: "resp_1" } }, REFUSAL_FRAME])
    : sseResponse(SERVED_TURN);

const stripLines = (lines: string[]): string[] =>
  lines.filter((l) => l.includes("[CodexReplayStrip]"));
const refusalMarkers = (lines: string[], action: "retry" | "surface"): string[] =>
  lines.filter((l) => l.includes("[PolicyRefusal]") && l.includes(`action=${action}`));

const frames = (output: string): string[] =>
  [...output.matchAll(/^event: (\w+)$/gm)].map((m) => m[1]);

beforeEach(() => {
  setPolicyRetryBackoffForTests([1, 1]);
  resetCodexReplaySuspendForTests();
});
afterEach(() => {
  setPolicyRetryBackoffForTests(null);
  resetCodexReplaySuspendForTests();
});

// ─── 1. the pre-stream class (the one the hub measured) ─────────────────────

describe("#2144 — a pre-stream refusal of a body that replays reasoning", () => {
  test("served on its second attempt, without the replayed items — and the session is remembered", async () => {
    const seen = await send(refusesWhileReplay, REPLAYING_HISTORY, { sessionId: SESSION_A });

    // TWO calls: the refused one and the stripped re-issue. #65 would have
    // sent the SAME body three times.
    expect(seen.bodies).toHaveLength(2);
    expect(countReplayedReasoningItems(seen.bodies[0])).toBe(1);
    expect(countReplayedReasoningItems(seen.bodies[1])).toBe(0);

    // the re-issue is the first body minus its reasoning items, nothing else
    const first = seen.bodies[0];
    const second = seen.bodies[1];
    expect(second).toEqual({
      ...first,
      input: (first.input as any[]).filter((i) => i.type !== "reasoning"),
    });

    // the client is served, and never sees the refusal
    expect(seen.status).toBe(200);
    const events = frames(seen.output);
    expect(events[0]).toBe("message_start");
    expect(events[events.length - 1]).toBe("message_stop");
    expect(seen.output).toContain("served-text");
    expect(seen.output).not.toContain("Upstream policy refusal");

    // the counting markers: one retry, no surface
    expect(refusalMarkers(seen.lines, "retry")).toHaveLength(1);
    expect(refusalMarkers(seen.lines, "retry")[0]).toContain("attempt=1");
    expect(refusalMarkers(seen.lines, "surface")).toHaveLength(0);

    // the countable line of #2144
    const strip = stripLines(seen.lines);
    expect(strip).toHaveLength(1);
    expect(strip[0]).toContain(
      `[CodexReplayStrip] session=beb0d91f dropped=1 served=1 where=prestream model=${MODEL} provider=probe`
    );

    // the marker of the attempt that SERVED says what it carried
    const reasoning = seen.lines.filter((l) => l.includes("[ResponsesSSE] REASONING"));
    expect(reasoning).toHaveLength(1);
    expect(reasoning[0]).toContain("replayed=0");

    // ── the next request of the SAME session: none, from the first attempt
    const next = await send(refusesWhileReplay, REPLAYING_HISTORY, { sessionId: SESSION_A });
    expect(next.bodies).toHaveLength(1); // no refusal, no re-issue
    expect(countReplayedReasoningItems(next.bodies[0])).toBe(0);
    expect(next.output).toContain("served-text");
    const memory = stripLines(next.lines);
    expect(memory).toHaveLength(1);
    expect(memory[0]).toContain("session=beb0d91f dropped=1 served=- where=memory");
  });

  test("another session is not affected by that memory: it pays its own one refusal", async () => {
    const other = await send(refusesWhileReplay, REPLAYING_HISTORY, { sessionId: SESSION_B });
    expect(other.bodies).toHaveLength(2);
    expect(countReplayedReasoningItems(other.bodies[0])).toBe(1);
    expect(countReplayedReasoningItems(other.bodies[1])).toBe(0);
    expect(stripLines(other.lines)[0]).toContain("session=3395ebf6");
  });

  test("a `user_id` sent as an OBJECT is served, named and remembered like the string form", async () => {
    const userId = { session_id: SESSION_B };
    const seen = await send(refusesWhileReplay, REPLAYING_HISTORY, { userId });
    expect(seen.status).toBe(200);
    expect(seen.output).toContain("served-text");
    expect(stripLines(seen.lines)[0]).toContain("session=3395ebf6 dropped=1 served=1");

    const next = await send(refusesWhileReplay, REPLAYING_HISTORY, { userId });
    expect(next.bodies).toHaveLength(1);
    expect(stripLines(next.lines)[0]).toContain("session=3395ebf6 dropped=1 served=- where=memory");
  });

  test.each([
    ["a number", 7],
    ["an object without a session", { device_id: "d" }],
    ["null", null],
  ])("a `user_id` that names no session (%s) never fails the request", async (_label, userId) => {
    const seen = await send(refusesWhileReplay, REPLAYING_HISTORY, { userId });
    expect(seen.status).toBe(200);
    expect(seen.output).toContain("served-text");
    expect(stripLines(seen.lines)[0]).toContain("session=- dropped=1 served=1");
  });

  test("NEGATIVE — a body without replayed items keeps today's behaviour: two identical retries, then the labeled turn", async () => {
    const seen = await send(() => refusalResponse(), PLAIN_HISTORY, { sessionId: SESSION_C });
    expect(seen.bodies).toHaveLength(3); // 1 + the two identical retries of #65
    expect(seen.bodies[1]).toEqual(seen.bodies[0]);
    expect(seen.bodies[2]).toEqual(seen.bodies[0]);
    expect(countReplayedReasoningItems(seen.bodies[0])).toBe(0);
    expect(seen.status).toBe(200);
    expect(seen.output).toContain("Upstream policy refusal");
    expect(seen.output).toContain("invalid_prompt");
    expect(refusalMarkers(seen.lines, "retry")).toHaveLength(2);
    const surfaced = refusalMarkers(seen.lines, "surface");
    expect(surfaced).toHaveLength(1);
    expect(surfaced[0]).toContain("attempt=3");
    expect(stripLines(seen.lines)).toHaveLength(0); // nothing was stripped
  });

  test("a re-issue refused again: one re-issue, then the labeled turn — and the session is NOT remembered", async () => {
    const seen = await send(() => refusalResponse(), REPLAYING_HISTORY, { sessionId: SESSION_C });
    expect(seen.bodies).toHaveLength(2); // the refused one + the stripped re-issue
    expect(countReplayedReasoningItems(seen.bodies[1])).toBe(0);
    expect(seen.output).toContain("Upstream policy refusal");
    expect(refusalMarkers(seen.lines, "retry")).toHaveLength(1);
    const surfaced = refusalMarkers(seen.lines, "surface");
    expect(surfaced).toHaveLength(1);
    expect(surfaced[0]).toContain("attempt=2");
    const strip = stripLines(seen.lines);
    expect(strip).toHaveLength(1);
    expect(strip[0]).toContain("served=0 where=prestream");

    // not remembered: the next request of that session replays again
    const next = await send(() => refusalResponse(), REPLAYING_HISTORY, { sessionId: SESSION_C });
    expect(countReplayedReasoningItems(next.bodies[0])).toBe(1);
  });

  test("a foreign non-ok on the re-issue is not surfaced as a refusal", async () => {
    const seen = await send(
      (body) =>
        countReplayedReasoningItems(body) > 0
          ? refusalResponse()
          : new Response(
              JSON.stringify({ error: { code: "1308", message: "Insufficient balance." } }),
              {
                status: 429,
                headers: { "content-type": "application/json" },
              }
            ),
      REPLAYING_HISTORY,
      { sessionId: SESSION_C }
    );
    expect(seen.bodies).toHaveLength(2);
    expect(seen.status).not.toBe(200);
    expect(seen.output).not.toContain("Upstream policy refusal");
    expect(refusalMarkers(seen.lines, "surface")).toHaveLength(0);
  });

  test("the kill switch off: #65 whole — the identical body, three times", async () => {
    const seen = await send(refusesWhileReplay, REPLAYING_HISTORY, {
      sessionId: SESSION_C,
      env: { [SWITCH]: "0" },
    });
    expect(seen.bodies).toHaveLength(3);
    expect(countReplayedReasoningItems(seen.bodies[0])).toBe(1);
    expect(countReplayedReasoningItems(seen.bodies[1])).toBe(1);
    expect(countReplayedReasoningItems(seen.bodies[2])).toBe(1);
    expect(seen.output).toContain("Upstream policy refusal");
    expect(stripLines(seen.lines)).toHaveLength(0);
  });

  test("stream:false — one JSON message, served", async () => {
    const seen = await send(refusesWhileReplay, REPLAYING_HISTORY, {
      sessionId: SESSION_C,
      stream: false,
    });
    expect(seen.bodies).toHaveLength(2);
    expect(seen.status).toBe(200);
    const message = JSON.parse(seen.output);
    expect(message.stop_reason).toBe("end_turn");
    expect(message.content[0].text).toContain("served-text");
  });
});

// ─── 2. the same class, arriving in the stream ─────────────────────────────

describe("#2144 — an in-stream refusal of a body that replays reasoning", () => {
  test("one re-issue without the replayed items, served; the session is remembered", async () => {
    const seen = await send(refusesInStreamWhileReplay, REPLAYING_HISTORY, {
      sessionId: SESSION_A,
    });
    expect(seen.bodies).toHaveLength(2);
    expect(countReplayedReasoningItems(seen.bodies[1])).toBe(0);
    expect(seen.output).toContain("served-text");
    expect(seen.output).not.toContain("[API Error: invalid_prompt");
    const events = frames(seen.output);
    expect(events[events.length - 1]).toBe("message_stop");
    const strip = stripLines(seen.lines);
    expect(strip).toHaveLength(1);
    expect(strip[0]).toContain(
      `[CodexReplayStrip] session=beb0d91f dropped=1 served=1 where=instream model=${MODEL} provider=probe`
    );

    // the next request of that session carries none, from the first attempt
    const next = await send(refusesInStreamWhileReplay, REPLAYING_HISTORY, {
      sessionId: SESSION_A,
    });
    expect(next.bodies).toHaveLength(1);
    expect(countReplayedReasoningItems(next.bodies[0])).toBe(0);
    expect(stripLines(next.lines)[0]).toContain("where=memory");
  });

  test("a re-issue refused again in the stream: nothing else is re-issued, and the session is not remembered", async () => {
    const refuses = () =>
      sseResponse([{ type: "response.created", response: { id: "resp_1" } }, REFUSAL_FRAME]);
    const seen = await send(refuses, REPLAYING_HISTORY, { sessionId: SESSION_C });
    // the refused one + the stripped re-issue: no identical retry follows
    expect(seen.bodies).toHaveLength(2);
    expect(countReplayedReasoningItems(seen.bodies[1])).toBe(0);
    expect(seen.output).toContain("[API Error: invalid_prompt");
    const strip = stripLines(seen.lines);
    expect(strip).toHaveLength(1);
    expect(strip[0]).toContain("served=0 where=instream");
    expect(refusalMarkers(seen.lines, "retry")).toHaveLength(1);
    expect(refusalMarkers(seen.lines, "surface")).toHaveLength(1);

    // not remembered: the next request of that session replays again
    const next = await send(refuses, REPLAYING_HISTORY, { sessionId: SESSION_C });
    expect(countReplayedReasoningItems(next.bodies[0])).toBe(1);
    expect(stripLines(next.lines).some((l) => l.includes("where=memory"))).toBe(false);
  });

  // A stripped re-issue whose stream closes before the backend accepted or
  // refused it says nothing about the replay: `served=1` there would count an
  // answer nobody got, and remember the session on no evidence.
  const noVerdict: Array<[string, () => Response]> = [
    ["ends", () => sseResponse([{ type: "response.created", response: { id: "resp_1" } }])],
    [
      "errors on something else",
      () =>
        sseResponse([
          { type: "response.created", response: { id: "resp_1" } },
          { type: "error", code: "context_length_exceeded", message: "Input is too long." },
        ]),
    ],
    [
      "is cut",
      () => {
        let sent = false;
        const stream = new ReadableStream({
          pull(controller) {
            if (sent) return controller.error(new Error("socket died"));
            sent = true;
            controller.enqueue(
              new TextEncoder().encode(
                sseBody([{ type: "response.created", response: { id: "resp_1" } }])
              )
            );
          },
        });
        return new Response(stream, {
          headers: new Headers({ "content-type": "text/event-stream" }),
        });
      },
    ],
  ];
  for (const [how, reissued] of noVerdict) {
    test(`a re-issue whose stream ${how} before any verdict counts as served=-, and the session is not remembered`, async () => {
      const upstream = (body: Record<string, any>): Response =>
        countReplayedReasoningItems(body) > 0 ? refusesInStreamWhileReplay(body) : reissued();
      const seen = await send(upstream, REPLAYING_HISTORY, { sessionId: SESSION_C });
      expect(countReplayedReasoningItems(seen.bodies[1])).toBe(0);
      const events = frames(seen.output);
      expect(events[events.length - 1]).toBe("message_stop");
      const strip = stripLines(seen.lines);
      expect(strip).toHaveLength(1);
      expect(strip[0]).toContain("served=- where=instream");

      const next = await send(refusesInStreamWhileReplay, REPLAYING_HISTORY, {
        sessionId: SESSION_C,
      });
      expect(countReplayedReasoningItems(next.bodies[0])).toBe(1);
    });
  }

  test("nothing is re-issued once the client holds a visible block", async () => {
    const seen = await send(
      () =>
        sseResponse([
          { type: "response.created", response: { id: "resp_1" } },
          { type: "response.output_text.delta", delta: "partial-text" },
          REFUSAL_FRAME,
        ]),
      REPLAYING_HISTORY,
      { sessionId: SESSION_B }
    );
    expect(seen.bodies).toHaveLength(1); // no re-issue at all
    expect(seen.output).toContain("partial-text");
    expect(seen.output).toContain("[API Error: invalid_prompt");
    expect(stripLines(seen.lines)).toHaveLength(0);
    const events = frames(seen.output);
    expect(events[events.length - 1]).toBe("message_stop");
  });
});
