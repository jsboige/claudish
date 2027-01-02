/**
 * #2144 (v15 port of main's #2151 and #2155) — a refusal of a body that
 * replays cached reasoning, through the REAL handler, the REAL turn driver and
 * the REAL adapter, against a stub upstream that refuses while a `reasoning`
 * item carrying an `encrypted_content` is present.
 *
 * On this base the replay is the converter's CACHE read
 * (`adapters/reasoning-cache.ts`): each past tool call's reasoning items are
 * put back in `input`, right before the call they produced. A backend that
 * refuses that body (`invalid_prompt`) cannot be satisfied by #65's
 * identical-body retry — it sends the body that was just refused (hub, 27/12 →
 * 30/12: five sessions refused on every shot, up to 32 h; the same five served
 * five out of five without the replay).
 *
 * What is pinned here:
 *   1. a refused body that replays is served on its SECOND attempt, and that
 *      attempt carries none of the replayed items;
 *   2. the next request of that session carries none, from the first attempt;
 *   3. a body without replayed items keeps today's behaviour (#65: two
 *      identical retries, then the labeled terminal turn);
 *   4. a code-mode body is never touched — its reasoning items come from the
 *      turn records, not from the converter's cache.
 *
 * Plus what the fix must NOT do: re-issue twice, re-issue after the client
 * holds a visible block, remember a session whose re-issue was refused, or
 * touch anything when its kill switch is off.
 */

import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Hono } from "hono";
import {
  CodexAPIFormat,
  countReplayedReasoningItems,
  stripReplayedReasoningItems,
} from "../adapters/codex-api-format.js";
import { clearReasoningCache, rememberReasoningForCall } from "../adapters/reasoning-cache.js";
import * as codeModeRequest from "../code-mode/request.js";
import * as logger from "../logger.js";
import { clearCodexModelsMemo } from "../providers/codex-models-discovery.js";
import { resolveConnection } from "../providers/connection-resolver.js";
import type { ProviderTransport } from "../providers/transport/types.js";
import { installStubFetch } from "../test-support/stub-fetch.js";
import { ComposedHandler, _resetFastIgnoredNotices } from "./composed-handler.js";
import {
  isCodexReplaySuspended,
  resetCodexReplaySuspendForTests,
} from "./shared/codex-replay-strip.js";
import { setPolicyRetryBackoffForTests } from "./shared/stream-parsers/policy-refusal.js";

const MODEL = "gpt-6.1-sol";
const SWITCH = "CLAUDISH_CODEX_REPLAY_STRIP";
const REPLAY_SWITCH = "CLAUDISH_CODEX_REASONING_REPLAY";
const ENDPOINT = "https://chatgpt.com/backend-api/codex/responses";
// `fileURLToPath`, not `.pathname`: on win32 the pathname is `/D:/…`, a path
// nothing can open, and the resolver then answers `no-catalog`.
const cachePath = fileURLToPath(
  new URL("../test-fixtures/catalog-v3/wire-g-20261012101007285-7770c36e.json", import.meta.url)
);
const modelsBody = JSON.parse(
  readFileSync(
    new URL("../test-fixtures/code-mode/codex-models-response.json", import.meta.url),
    "utf8"
  )
);

/** The message OpenAI answers a flagged prompt with (#155's fleet wording). */
const REFUSAL_MESSAGE =
  "Invalid prompt: your prompt was flagged as potentially violating our usage policy.";

/** The refusal as a plain HTTP 4xx body — the class the hub measured. */
function refusalResponse(): Response {
  return new Response(
    JSON.stringify({ error: { code: "invalid_prompt", message: REFUSAL_MESSAGE } }),
    { status: 400, headers: { "content-type": "application/json" } }
  );
}

/**
 * The refusal as an SSE error frame: the shape of the captured error event
 * (`openai-responses-sse.test.ts`'s REAL_CONTEXT_LENGTH_ERROR), with the
 * refusal's code and message in it.
 */
const REFUSAL_FRAME = {
  type: "error",
  error: {
    type: "invalid_request_error",
    code: "invalid_prompt",
    message: REFUSAL_MESSAGE,
    param: "input",
  },
  sequence_number: 2,
};

const USAGE = { input_tokens: 12, output_tokens: 6, total_tokens: 18 };

/**
 * A served turn, in the shapes of the captured Responses streams
 * (`codex-zero-delta-multicall.sse`): a reasoning item the backend gave, then
 * the answer.
 */
const SERVED_TURN = [
  { type: "response.created", response: { id: "resp_served" } },
  { type: "response.in_progress", response: { id: "resp_served" } },
  {
    type: "response.output_item.added",
    output_index: 0,
    item: { type: "reasoning", id: "rs_served", summary: [], encrypted_content: "enc-served" },
  },
  {
    type: "response.output_item.done",
    output_index: 0,
    item: { type: "reasoning", id: "rs_served", summary: [], encrypted_content: "enc-served" },
  },
  {
    type: "response.output_item.added",
    output_index: 1,
    item: { type: "message", id: "msg_served", role: "assistant", content: [] },
  },
  {
    type: "response.output_text.delta",
    item_id: "msg_served",
    output_index: 1,
    content_index: 0,
    delta: "served-text",
  },
  {
    type: "response.output_item.done",
    output_index: 1,
    item: {
      type: "message",
      id: "msg_served",
      role: "assistant",
      content: [{ type: "output_text", text: "served-text" }],
    },
  },
  { type: "response.completed", response: { id: "resp_served", usage: USAGE } },
];

function sseResponse(events: unknown[]): Response {
  const body = events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("");
  return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

const TOOL = {
  name: "read_file",
  description: "Read one file",
  input_schema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
};

/** The three past calls of one tool loop, as the client echoes them back. */
const CALL_IDS = ["toolu_loop_a", "toolu_loop_b", "toolu_loop_c"];
const ENCRYPTED = ["enc-a", "enc-b", "enc-c"];

/** The client's history of a three-call tool loop (the Anthropic wire). */
function loopHistory(prefix: string): unknown[] {
  return [
    { role: "user", content: [{ type: "text", text: "read a.txt, b.txt and c.txt" }] },
    ...CALL_IDS.flatMap((id, n) => [
      {
        role: "assistant",
        content: [
          {
            type: "tool_use",
            id: `${id}_${prefix}`,
            name: "read_file",
            input: { path: `${"abc"[n]}.txt` },
          },
        ],
      },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: `${id}_${prefix}`,
            content: `contents of ${"abc"[n]}.txt`,
          },
        ],
      },
    ]),
  ];
}

/** The cache the converter reads: one encrypted reasoning item per past call. */
function primeCache(prefix: string): void {
  CALL_IDS.forEach((id, n) => {
    rememberReasoningForCall(`${id}_${prefix}`, [
      {
        type: "reasoning",
        content: [],
        encrypted_content: ENCRYPTED[n],
        summary: [],
      },
    ]);
  });
}

const SESSION_A = "beb0d91f-0aaa-4bbb-8ccc-ddddeeeeffff";
const SESSION_B = "3395ebf6-1111-4222-8333-444444444444";

const metadata = (sessionId: string) => ({
  user_id: JSON.stringify({
    device_id: "device-1",
    account_uuid: "account-1",
    session_id: sessionId,
  }),
});

// ─── harness ──────────────────────────────────────────────────────────────────

interface Body {
  input?: Array<{ type?: string; [field: string]: unknown }>;
  [field: string]: unknown;
}

interface Seen {
  /** every body the handler handed to fetch, in order */
  bodies: Body[];
  /** what the client got */
  output: string;
  status: number;
  /** the `[CodexReplayStrip]` lines */
  strip: string[];
  /** the `[PolicyRefusal]` lines */
  refusals: string[];
  /** the stdout markers of this request */
  stdout: string[];
  /** how many times the transport's admission gate was asked */
  admissions: number;
}

let accessToken = "";
const realFetch = globalThis.fetch;

beforeEach(() => {
  accessToken = `tok_${crypto.randomUUID().replaceAll("-", "").slice(0, 22)}`;
  clearCodexModelsMemo();
  clearReasoningCache();
  resetCodexReplaySuspendForTests();
  _resetFastIgnoredNotices();
  // The policy retry waits before each attempt; a pin does not wait. Two
  // entries: the two retries of production, so a negative shows three calls.
  setPolicyRetryBackoffForTests([1, 1]);
});

afterEach(() => {
  globalThis.fetch = realFetch;
  clearCodexModelsMemo();
  clearReasoningCache();
  resetCodexReplaySuspendForTests();
  setPolicyRetryBackoffForTests(null);
});

function connection() {
  const r = resolveConnection("openai-codex", MODEL, cachePath);
  if (!r.ok) throw new Error(`the catalog fixture resolves no connection: ${JSON.stringify(r)}`);
  return structuredClone(r.connection);
}

/** A Codex transport with the admission gate the real one has (#1568). */
function transport(): { provider: ProviderTransport; admissions: () => number } {
  let admissions = 0;
  const provider = {
    name: "openai-codex",
    displayName: "Codex",
    streamFormat: "openai-responses-sse",
    getEndpoint: () => ENDPOINT,
    getHeaders: async (_req: unknown, binding: { auth?: { headers?: unknown } } | undefined) => ({
      ...((binding?.auth?.headers ?? {}) as Record<string, string>),
    }),
    refreshAuth: async () => ({
      auth: {
        arm: "oauth",
        endpoint: ENDPOINT,
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "chatgpt-account-id": "account-strip",
        },
      },
    }),
    enqueueRequest: async (fn: () => Promise<Response>) => {
      admissions++;
      return fn();
    },
  } as unknown as ProviderTransport;
  return { provider, admissions: () => admissions };
}

function withEnv<T>(env: Record<string, string>, run: () => Promise<T>): Promise<T> {
  const saved: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(env)) {
    saved[k] = process.env[k];
    process.env[k] = v;
  }
  return run().finally(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
}

/**
 * One request through the real handler, against the stub upstream. The
 * upstream answers per body, so a test can refuse exactly the bodies that
 * replay.
 */
async function send(
  upstream: (body: Body, call: number) => Response,
  opts: {
    messages?: unknown[];
    userId?: unknown;
    sessionId?: string;
    stream?: boolean;
    env?: Record<string, string>;
    /** prime the converter's cache with the loop's reasoning items */
    replay?: boolean;
  } = {}
): Promise<Seen> {
  const bodies: Body[] = [];
  const lines: string[] = [];
  const stdout: string[] = [];
  if (opts.replay) primeCache("loop");
  const restoreFetch = installStubFetch(async (req) => {
    if (req.url.includes("/codex/models")) return Response.json(modelsBody);
    const body = JSON.parse(await req.text()) as Body;
    bodies.push(body);
    return upstream(body, bodies.length);
  });
  const logSpy = spyOn(logger, "log").mockImplementation((message: string) => {
    lines.push(message);
  });
  const writeSpy = spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
    stdout.push(String(chunk));
    return true;
  });
  const { provider, admissions } = transport();
  const handler = new ComposedHandler(provider, `openai-codex@${MODEL}`, MODEL, 0, {
    adapter: new CodexAPIFormat(MODEL),
    tokenStrategy: "delta-aware",
    codeMode: "off",
    connection: connection(),
  });
  let output = "";
  let status = 0;
  try {
    await withEnv(opts.env ?? {}, async () => {
      const payload: Record<string, unknown> = {
        model: MODEL,
        max_tokens: 1024,
        stream: opts.stream !== false,
        tools: [TOOL],
        messages: opts.messages ?? loopHistory("loop"),
      };
      if (opts.userId !== undefined) payload.metadata = { user_id: opts.userId };
      else if (opts.sessionId) payload.metadata = metadata(opts.sessionId);
      const app = new Hono();
      app.post("/", (c) => handler.handle(c, payload as never));
      const res = await app.request("/", {
        method: "POST",
        body: JSON.stringify(payload),
        headers: { "content-type": "application/json" },
      });
      status = res.status;
      output = await res.text();
    });
  } finally {
    writeSpy.mockRestore();
    logSpy.mockRestore();
    restoreFetch();
    await handler.shutdown();
  }
  return {
    bodies,
    output,
    status,
    stdout,
    admissions: admissions(),
    strip: lines.filter((l) => l.includes("[CodexReplayStrip]")),
    refusals: lines.filter((l) => l.includes("[PolicyRefusal]")),
  };
}

/** The upstream of the measured class: refuses while a replayed item is present. */
const refusesWhileReplay = (body: Body): Response =>
  countReplayedReasoningItems(body) > 0 ? refusalResponse() : sseResponse(SERVED_TURN);

/** The same class, arriving in the stream. */
const refusesInStreamWhileReplay = (body: Body): Response =>
  countReplayedReasoningItems(body) > 0
    ? sseResponse([{ type: "response.created", response: { id: "resp_refused" } }, REFUSAL_FRAME])
    : sseResponse(SERVED_TURN);

const frames = (output: string): string[] =>
  [...output.matchAll(/^event: (\w+)$/gm)].map((m) => m[1]);

const reasoningMarkers = (seen: Seen): string[] =>
  seen.stdout.filter((l) => l.includes("[ResponsesSSE] REASONING"));

// ─── 1. the pre-stream class (the one the hub measured) ──────────────────────

describe("#2144 — a pre-stream refusal of a body that replays reasoning", () => {
  test("served on its second attempt, without the replayed items — and the session is remembered", async () => {
    const seen = await send(refusesWhileReplay, { sessionId: SESSION_A, replay: true });

    // TWO calls: the refused one and the stripped re-issue. #65 would have
    // sent the SAME body three times.
    expect(seen.bodies).toHaveLength(2);
    expect(countReplayedReasoningItems(seen.bodies[0])).toBe(3);
    expect(countReplayedReasoningItems(seen.bodies[1])).toBe(0);

    // the re-issue is the first body minus its reasoning items, nothing else
    const first = seen.bodies[0];
    const second = seen.bodies[1];
    expect(second).toEqual(stripReplayedReasoningItems(first).payload as Body);

    // … ONE reasoning item per past call, right before the call it produced
    // (the long tool loop: three calls the client echoes back)
    const typesOf = (body: Body): string[] => (body.input ?? []).map((item) => String(item.type));
    expect(typesOf(first)).toEqual([
      "message",
      "reasoning",
      "function_call",
      "function_call_output",
      "reasoning",
      "function_call",
      "function_call_output",
      "reasoning",
      "function_call",
      "function_call_output",
    ]);
    // … and the re-issue carries NONE of them, with every call still there
    expect(typesOf(second)).toEqual([
      "message",
      "function_call",
      "function_call_output",
      "function_call",
      "function_call_output",
      "function_call",
      "function_call_output",
    ]);

    // the client is served, and never sees the refusal
    expect(seen.status).toBe(200);
    const events = frames(seen.output);
    expect(events[0]).toBe("message_start");
    expect(events[events.length - 1]).toBe("message_stop");
    expect(seen.output).toContain("served-text");
    expect(seen.output).not.toContain("Upstream policy refusal");

    // the counting markers: one retry, no surface
    expect(seen.refusals.filter((l) => l.includes("action=retry"))).toHaveLength(1);
    expect(seen.refusals.filter((l) => l.includes("action=retry"))[0]).toContain("attempt=1");
    expect(seen.refusals.filter((l) => l.includes("action=surface"))).toHaveLength(0);

    // the countable line of #2144
    expect(seen.strip).toHaveLength(1);
    expect(seen.strip[0]).toContain(
      `[CodexReplayStrip] session=beb0d91f dropped=3 served=1 where=prestream model=${MODEL} provider=openai-codex`
    );

    // the marker of the attempt that SERVED says what it carried
    const markers = reasoningMarkers(seen);
    expect(markers).toHaveLength(1);
    expect(markers[0]).toContain("replayed=0");

    // the re-issue went through the transport's admission gate (#1568)
    expect(seen.admissions).toBe(2);

    // ── the next request of the SAME session: none, from the first attempt
    const next = await send(refusesWhileReplay, { sessionId: SESSION_A, replay: true });
    expect(next.bodies).toHaveLength(1); // no refusal, no re-issue
    expect(countReplayedReasoningItems(next.bodies[0])).toBe(0);
    expect(next.output).toContain("served-text");
    expect(next.strip).toHaveLength(1);
    expect(next.strip[0]).toContain("session=beb0d91f dropped=3 served=- where=memory");
    expect(next.refusals).toHaveLength(0);
  });

  test("another session is not affected by that memory: it pays its own one refusal", async () => {
    const other = await send(refusesWhileReplay, { sessionId: SESSION_B, replay: true });
    expect(other.bodies).toHaveLength(2);
    expect(countReplayedReasoningItems(other.bodies[0])).toBe(3);
    expect(countReplayedReasoningItems(other.bodies[1])).toBe(0);
    expect(other.strip[0]).toContain("session=3395ebf6");
  });

  test("a `user_id` sent as an OBJECT is served, named and remembered like the string form", async () => {
    const userId = { session_id: SESSION_B };
    const seen = await send(refusesWhileReplay, { userId, replay: true });
    expect(seen.status).toBe(200);
    expect(seen.output).toContain("served-text");
    expect(seen.strip[0]).toContain("session=3395ebf6 dropped=3 served=1");

    const next = await send(refusesWhileReplay, { userId, replay: true });
    expect(next.bodies).toHaveLength(1);
    expect(next.strip[0]).toContain("session=3395ebf6 dropped=3 served=- where=memory");
  });

  test.each([
    ["a number", 7],
    ["an object without a session", { device_id: "d" }],
    ["null", null],
  ])("a `user_id` that names no session (%s) never fails the request", async (_label, userId) => {
    const seen = await send(refusesWhileReplay, { userId, replay: true });
    expect(seen.status).toBe(200);
    expect(seen.output).toContain("served-text");
    expect(seen.strip[0]).toContain("session=- dropped=3 served=1");

    // and it is never remembered: it pays its own refusal again
    const next = await send(refusesWhileReplay, { userId, replay: true });
    expect(next.bodies).toHaveLength(2);
  });

  test("NEGATIVE — a body without replayed items keeps today's behaviour: two identical retries, then the labeled turn", async () => {
    const seen = await send(() => refusalResponse(), { sessionId: SESSION_A });
    expect(seen.bodies).toHaveLength(3); // 1 + the two identical retries of #65
    expect(seen.bodies[1]).toEqual(seen.bodies[0]);
    expect(seen.bodies[2]).toEqual(seen.bodies[0]);
    expect(countReplayedReasoningItems(seen.bodies[0])).toBe(0);
    expect(seen.status).toBe(200);
    expect(seen.output).toContain("Upstream policy refusal");
    expect(seen.output).toContain("invalid_prompt");
    expect(seen.refusals.filter((l) => l.includes("action=retry"))).toHaveLength(2);
    const surfaced = seen.refusals.filter((l) => l.includes("action=surface"));
    expect(surfaced).toHaveLength(1);
    expect(surfaced[0]).toContain("attempt=3");
    expect(seen.strip).toHaveLength(0); // nothing was stripped
  });

  test("a re-issue refused again: one re-issue, then the labeled turn — and the session is NOT remembered", async () => {
    const seen = await send(() => refusalResponse(), { sessionId: SESSION_A, replay: true });
    expect(seen.bodies).toHaveLength(2); // the refused one + the stripped re-issue
    expect(countReplayedReasoningItems(seen.bodies[1])).toBe(0);
    expect(seen.output).toContain("Upstream policy refusal");
    expect(seen.refusals.filter((l) => l.includes("action=retry"))).toHaveLength(1);
    const surfaced = seen.refusals.filter((l) => l.includes("action=surface"));
    expect(surfaced).toHaveLength(1);
    expect(surfaced[0]).toContain("attempt=2");
    expect(seen.strip).toHaveLength(1);
    expect(seen.strip[0]).toContain("served=0 where=prestream");

    // not remembered: the next request of that session replays again
    const next = await send(() => refusalResponse(), { sessionId: SESSION_A, replay: true });
    expect(countReplayedReasoningItems(next.bodies[0])).toBe(3);
    expect(isCodexReplaySuspended(SESSION_A)).toBe(false);
  });

  test("a foreign non-ok on the re-issue is not surfaced as a refusal", async () => {
    const seen = await send(
      (body) =>
        countReplayedReasoningItems(body) > 0
          ? refusalResponse()
          : new Response(
              JSON.stringify({ error: { code: "model_not_found", message: "No such model" } }),
              { status: 404, headers: { "content-type": "application/json" } }
            ),
      { sessionId: SESSION_A, replay: true }
    );
    expect(seen.bodies).toHaveLength(2);
    expect(seen.status).not.toBe(200);
    expect(seen.output).not.toContain("Upstream policy refusal");
    expect(seen.refusals.filter((l) => l.includes("action=surface"))).toHaveLength(0);
    expect(seen.strip[0]).toContain("served=0 where=prestream");
  });

  test("the kill switch off: #65 whole — the identical body, three times, for a remembered session too", async () => {
    // A session the switch remembers from before it was turned off.
    await send(refusesWhileReplay, { sessionId: SESSION_A, replay: true });
    expect(isCodexReplaySuspended(SESSION_A)).toBe(true);

    const seen = await send(refusesWhileReplay, {
      sessionId: SESSION_A,
      replay: true,
      env: { [SWITCH]: "0" },
    });
    // Off means off: the memory is not read either — the body replays again
    expect(isCodexReplaySuspended(SESSION_A)).toBe(true); // the memory outlives the switch
    expect(seen.bodies).toHaveLength(3);
    for (const body of seen.bodies) expect(countReplayedReasoningItems(body)).toBe(3);
    expect(seen.output).toContain("Upstream policy refusal");
    expect(seen.strip).toHaveLength(0);
  });

  test("the replay switch off: the body carries no replayed item, and nothing is stripped", async () => {
    const seen = await send(refusesWhileReplay, {
      sessionId: SESSION_A,
      replay: true,
      env: { [REPLAY_SWITCH]: "0" },
    });
    expect(seen.bodies).toHaveLength(1);
    expect(countReplayedReasoningItems(seen.bodies[0])).toBe(0);
    expect(seen.output).toContain("served-text");
    expect(seen.strip).toHaveLength(0);
    expect(reasoningMarkers(seen)[0]).toContain("replayed=0");
  });

  test("stream:false — one JSON message, served", async () => {
    const seen = await send(refusesWhileReplay, {
      sessionId: SESSION_A,
      replay: true,
      stream: false,
    });
    expect(seen.bodies).toHaveLength(2);
    expect(seen.status).toBe(200);
    const message = JSON.parse(seen.output);
    expect(message.stop_reason).toBe("end_turn");
    expect(message.content[0].text).toContain("served-text");
  });
});

// ─── 2. the same class, arriving in the stream ───────────────────────────────

describe("#2144 — an in-stream refusal of a body that replays reasoning", () => {
  test("one re-issue without the replayed items, served; the session is remembered", async () => {
    const seen = await send(refusesInStreamWhileReplay, { sessionId: SESSION_A, replay: true });
    expect(seen.bodies).toHaveLength(2);
    expect(countReplayedReasoningItems(seen.bodies[0])).toBe(3);
    expect(countReplayedReasoningItems(seen.bodies[1])).toBe(0);
    expect(seen.bodies[1]).toEqual(stripReplayedReasoningItems(seen.bodies[0]).payload as Body);
    expect(seen.output).toContain("served-text");
    expect(seen.output).not.toContain("[API Error: invalid_prompt");
    const events = frames(seen.output);
    expect(events[events.length - 1]).toBe("message_stop");
    expect(seen.strip).toHaveLength(1);
    expect(seen.strip[0]).toContain(
      `[CodexReplayStrip] session=beb0d91f dropped=3 served=1 where=instream model=${MODEL} provider=openai-codex`
    );

    // the next request of that session carries none, from the first attempt
    const next = await send(refusesInStreamWhileReplay, { sessionId: SESSION_A, replay: true });
    expect(next.bodies).toHaveLength(1);
    expect(countReplayedReasoningItems(next.bodies[0])).toBe(0);
    expect(next.strip[0]).toContain("where=memory");
  });

  test("a re-issue refused again in the stream: nothing else is re-issued, and the session is not remembered", async () => {
    const refuses = () =>
      sseResponse([{ type: "response.created", response: { id: "resp_refused" } }, REFUSAL_FRAME]);
    const seen = await send(refuses, { sessionId: SESSION_A, replay: true });
    // the refused one + the stripped re-issue: no identical retry follows
    expect(seen.bodies).toHaveLength(2);
    expect(countReplayedReasoningItems(seen.bodies[1])).toBe(0);
    expect(seen.output).toContain("[API Error: invalid_prompt");
    expect(seen.strip).toHaveLength(1);
    expect(seen.strip[0]).toContain("served=0 where=instream");
    expect(seen.refusals.filter((l) => l.includes("action=retry"))).toHaveLength(1);

    // not remembered: the next request of that session replays again
    const next = await send(refuses, { sessionId: SESSION_A, replay: true });
    expect(countReplayedReasoningItems(next.bodies[0])).toBe(3);
    expect(next.strip.some((l) => l.includes("where=memory"))).toBe(false);
  });

  test("nothing is re-issued once the client holds a visible block", async () => {
    const seen = await send(
      () =>
        sseResponse([
          { type: "response.created", response: { id: "resp_partial" } },
          {
            type: "response.output_text.delta",
            item_id: "msg_1",
            output_index: 0,
            delta: "partial-text",
          },
          REFUSAL_FRAME,
        ]),
      { sessionId: SESSION_A, replay: true }
    );
    expect(seen.bodies).toHaveLength(1); // no re-issue at all
    expect(seen.output).toContain("partial-text");
    expect(seen.output).toContain("[API Error: invalid_prompt");
    expect(seen.strip).toHaveLength(0);
    const events = frames(seen.output);
    expect(events[events.length - 1]).toBe("message_stop");
  });
});

// ─── 3. the scope: a code-mode body is never touched ─────────────────────────

describe("#2144 — a code-mode body is never stripped", () => {
  /**
   * A code-mode body is built from the turn records, not from the converter's
   * cache — and the turn records DO carry reasoning items with their
   * `encrypted_content` (`code-mode/input-builder.ts`). The strip must leave
   * them alone: they are the script's own reasoning, not a replay.
   *
   * The real preparation REPLACES `input` with the records' (`request.ts`:
   * `payload.input = ctx.input`), so the three items the converter replayed
   * are not in this body; the one below is.
   */
  function codeModeBody(): void {
    spyOn(codeModeRequest, "prepareCodeModeRequest").mockImplementation(async (input) => {
      const payload = structuredClone(input.payload) as { input?: unknown[] };
      payload.input = [
        {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "run the stored script" }],
        },
        {
          type: "reasoning",
          id: "rs_turn_record",
          content: [],
          encrypted_content: "enc-turn-record",
          summary: [],
        },
        { type: "function_call", call_id: "call_turn_1", name: "exec", arguments: "{}" },
        { type: "function_call_output", call_id: "call_turn_1", output: "ok" },
      ];
      return {
        decision: { on: true, shape: "classic", reason: "forced" },
        request: { payload, shape: "classic", headers: [] },
        prePayload: input.payload,
      } as never;
    });
  }

  test("a refused code-mode body keeps today's handling: the identical body, then the labeled turn", async () => {
    codeModeBody();
    const seen = await send(() => refusalResponse(), { sessionId: SESSION_A, replay: true });
    // the body DOES match the strip's predicate — and is left alone
    expect(countReplayedReasoningItems(seen.bodies[0])).toBe(1);
    expect(seen.bodies[0].input?.[1]).toMatchObject({ encrypted_content: "enc-turn-record" });
    expect(seen.bodies).toHaveLength(3); // #65 whole: the identical body, three times
    expect(seen.bodies[1]).toEqual(seen.bodies[0]);
    expect(seen.bodies[2]).toEqual(seen.bodies[0]);
    expect(seen.strip).toHaveLength(0);
    expect(seen.output).toContain("Upstream policy refusal");
    // No turn opened, so no turn marker: the #1208 line is the turn's
  });

  test("an in-stream refusal of a code-mode body is not re-issued", async () => {
    codeModeBody();
    const seen = await send(
      () =>
        sseResponse([
          { type: "response.created", response: { id: "resp_refused" } },
          REFUSAL_FRAME,
        ]),
      { sessionId: SESSION_A, replay: true }
    );
    expect(seen.bodies).toHaveLength(1);
    expect(countReplayedReasoningItems(seen.bodies[0])).toBe(1);
    expect(seen.output).toContain("[API Error: invalid_prompt");
    expect(seen.strip).toHaveLength(0);
    // and the marker counts no replay for a code-mode body
    expect(reasoningMarkers(seen)).toHaveLength(1);
    expect(reasoningMarkers(seen)[0]).toContain("replayed=0");
  });
});
