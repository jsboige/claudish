/**
 * #2144 (v15 port of main's #2151 and #2155) — the turn driver's half.
 *
 * A policy refusal (`invalid_prompt`) arriving INSIDE the 200 of a body that
 * replays cached reasoning is refused again on an identical re-send, so the
 * driver replaces such a leg — ONCE, and only while nothing client-visible
 * exists — by a re-issue of the primary body without the replayed items
 * (`responses-turn.ts`). What is pinned here, at the driver:
 *   1. one re-issue, carrying none of the replayed items; served → the session
 *      is remembered (`served=1 where=instream`);
 *   2. the verdict is the BACKEND's: `response.created` says nothing — a
 *      re-issue whose stream closes before a verdict is `served=-`, and
 *      nothing is remembered; a foreign error is no verdict either;
 *   3. refused again — in the stream, or by an HTTP 4xx read from the leg's
 *      own status and body — is `served=0`, then the lane's in-band API error;
 *   4. what must NOT happen: a second re-issue, one after a visible block, one
 *      of a body with nothing to strip, one of a code-mode continuation, one
 *      for an error that is no policy refusal; and a stalled re-issue is
 *      retried with the STRIPPED body (the one guard not driven from here is
 *      the client-gone race between a leg's end and its re-issue — the leg
 *      reports `cancelled` first, and `aborted` on the re-issue is pinned);
 *   5. the #1208 tally: the numbers describe the legs the client holds.
 *
 * The handler-level file (`composed-handler-codex-replay-strip.test.ts`) runs
 * the same class through the real handler; this one drives the turn alone.
 */

import { describe, expect, spyOn, test } from "bun:test";
import { readFileSync } from "node:fs";
import type { Context } from "hono";
import { countReplayedReasoningItems } from "../../../../adapters/codex-api-format.js";
import type { CodeModeTurnHooks, ResponsesItem } from "../../../../code-mode/types.js";
import { formatInBandApiError } from "../../../../in-band-api-error.js";
import * as logger from "../../../../logger.js";
import type { LegResponse } from "../../responses-leg-issuer.js";
import { createResponsesStreamHandler } from "../openai-responses-sse.js";
import type { ResponsesReplayStrip } from "./responses-turn.js";
import type { StallClock } from "./stall-guard.js";

const MODEL = "capture-model";
const PROVIDER = "openai-codex";
const SESSION8 = "beb0d91f";

/** The message OpenAI answers a flagged prompt with (#155's fleet wording). */
const REFUSAL_MESSAGE =
  "Invalid prompt: your prompt was flagged as potentially violating our usage policy.";

/** The refusal as an SSE error frame, in the shape of the captured error event. */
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

/** An error the policy classifier does not match: no verdict, never a refusal. */
const FOREIGN_FRAME = {
  type: "error",
  error: {
    type: "invalid_request_error",
    code: "context_length_exceeded",
    message: "Your input exceeds the context window of this model.",
    param: "input",
  },
  sequence_number: 2,
};

const USAGE = { input_tokens: 12, output_tokens: 6, total_tokens: 18 };

const created = (id = "resp_1") => [
  { type: "response.created", response: { id } },
  { type: "response.in_progress", response: { id } },
];

const reasoningItem = (id: string, enc: string) => ({
  type: "reasoning",
  id,
  summary: [],
  encrypted_content: enc,
});
const reasoningAdded = (id: string, enc: string, output_index = 0) => ({
  type: "response.output_item.added",
  output_index,
  item: reasoningItem(id, enc),
});
const reasoningDone = (id: string, enc: string, output_index = 0) => ({
  type: "response.output_item.done",
  output_index,
  item: reasoningItem(id, enc),
});

/**
 * A served leg: one reasoning item the backend gave (seen three times on the
 * wire — added, done, and again in the terminal `output`), then the answer.
 */
function servedEvents(withSummary = false): unknown[] {
  return [
    ...created("resp_served"),
    reasoningAdded("rs_served", "enc-served"),
    reasoningDone("rs_served", "enc-served"),
    ...(withSummary
      ? [
          {
            type: "response.reasoning_summary_text.delta",
            item_id: "rs_served",
            output_index: 0,
            summary_index: 0,
            delta: "considering",
          },
        ]
      : []),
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
    {
      type: "response.completed",
      response: {
        id: "resp_served",
        usage: USAGE,
        output: [
          reasoningItem("rs_served", "enc-served"),
          { type: "message", id: "msg_served", role: "assistant", content: [] },
        ],
      },
    },
  ];
}

const sse = (events: unknown[]): Response => {
  const body = events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("");
  return new Response(body, { headers: { "content-type": "text/event-stream" } });
};

/** The refused body: a 200 whose stream opens, then refuses. */
const refusedResponse = () => sse([...created("resp_refused"), REFUSAL_FRAME]);
const servedResponse = (withSummary = false) => sse(servedEvents(withSummary));

const decode = (s: string): any[] =>
  s
    .split("\n")
    .filter((l) => l.startsWith("data: ") && l !== "data: [DONE]")
    .map((l) => JSON.parse(l.slice(6)));
const types = (events: any[], type: string) => events.filter((e) => e.type === type);

// ─── the bodies ──────────────────────────────────────────────────────────────

const pastCall = (suffix: string) => [
  reasoningItem(`rs_${suffix}`, `enc-${suffix}`),
  {
    type: "function_call",
    call_id: `call_${suffix}`,
    name: "read_file",
    arguments: "{}",
  },
  { type: "function_call_output", call_id: `call_${suffix}`, output: "ok" },
];

/** The primary body: three past calls, each preceded by the reasoning item the converter replayed for it. */
const primaryBody = (): { model: string; input: unknown[] } => ({
  model: MODEL,
  input: [
    { type: "message", role: "user", content: [{ type: "input_text", text: "read a.txt" }] },
    ...pastCall("a"),
    ...pastCall("b"),
    ...pastCall("c"),
  ],
});
const PRIMARY = primaryBody();

// ─── the harness ─────────────────────────────────────────────────────────────

interface Seen {
  /** every body the driver handed to the leg issuer */
  issued: unknown[];
  output: string;
  events: any[];
  /** the `[CodexReplayStrip]` lines */
  strip: string[];
  /** the `[PolicyRefusal]` lines */
  refusals: string[];
  /** the stdout markers of this turn */
  markers: string[];
  /** how many times the session was told the re-issue was served */
  served: number;
  apiErrors: Array<[string, string]>;
}

/** No stall guard: a leg that never ends is not what these tests are about. */
const idleClock = (): StallClock => ({
  now: () => 0,
  setTimeout: (fn) => fn,
  clearTimeout: () => {},
});

/** A stall clock the test advances by hand (the neighbour file's `fakeClock`). */
function fakeClock() {
  let now = 0;
  let id = 0;
  const timers = new Map<number, { at: number; fn: () => void }>();
  const clock: StallClock & { advance(ms: number): void } = {
    now: () => now,
    setTimeout(fn, ms) {
      const key = ++id;
      timers.set(key, { at: now + ms, fn });
      return key;
    },
    clearTimeout(key) {
      timers.delete(key as number);
    },
    advance(ms) {
      const end = now + ms;
      for (;;) {
        const next = [...timers]
          .filter(([, v]) => v.at <= end)
          .sort((a, b) => a[1].at - b[1].at)[0];
        if (!next) break;
        now = next[1].at;
        timers.delete(next[0]);
        next[1].fn();
      }
      now = end;
    },
  };
  return clock;
}

const flush = async (): Promise<void> => {
  for (let i = 0; i < 100; i++) await Promise.resolve();
};

async function drive(
  first: Response,
  opts: {
    /** `null`: a body that replays nothing — no `replayStrip` at all. */
    replayStrip?: ResponsesReplayStrip | null;
    replayedReasoning?: number;
    /** default: answers the served leg */
    issueLeg?: (body: unknown, signal: AbortSignal) => Promise<LegResponse>;
    primaryBody?: () => unknown;
    codeMode?: CodeModeTurnHooks;
    /** A clock the test advances; with `stall`, the stall guard is armed. */
    stallClock?: StallClock & { advance(ms: number): void };
    stall?: { thresholdMs: number; finalThresholdMs: number };
    maxLegRetries?: number;
    /** Runs once the stream is flushed and before its text is awaited (to advance a clock). */
    settle?: () => Promise<void>;
  } = {}
): Promise<Seen> {
  const issued: unknown[] = [];
  const lines: string[] = [];
  const stdout: string[] = [];
  let served = 0;
  const apiErrors: Array<[string, string]> = [];
  const logSpy = spyOn(logger, "log").mockImplementation((message: string) => {
    lines.push(message);
  });
  const writeSpy = spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
    stdout.push(String(chunk));
    return true;
  });
  const replayStrip: ResponsesReplayStrip | undefined =
    opts.replayStrip === null
      ? undefined
      : (opts.replayStrip ?? {
          session: SESSION8,
          provider: PROVIDER,
          onServed: () => {
            served++;
          },
        });
  let output = "";
  try {
    const stream = createResponsesStreamHandler({} as Context, first, {
      modelName: MODEL,
      replayedReasoning: opts.replayedReasoning ?? countReplayedReasoningItems(PRIMARY),
      replayStrip,
      codeMode: opts.codeMode,
      onApiError: (code, message) => {
        apiErrors.push([code, message]);
      },
      retry: {
        ...(opts.stall ? { stall: opts.stall, firstHeadersAt: 0 } : {}),
        ...(opts.maxLegRetries === undefined ? {} : { maxLegRetries: opts.maxLegRetries }),
        stallClock: opts.stallClock ?? idleClock(),
        primaryBody: opts.primaryBody ?? primaryBody,
        issueLeg: async (body, signal) => {
          // As the real issuer: `undefined` is the primary request's bytes.
          issued.push(body === undefined ? (opts.primaryBody ?? primaryBody)() : body);
          if (opts.issueLeg) return opts.issueLeg(body, signal);
          return { kind: "ok", response: servedResponse(), headersAt: 0 };
        },
      },
    });
    if (opts.settle) {
      await flush();
      await opts.settle();
      await flush();
    }
    output = await stream.text();
  } finally {
    writeSpy.mockRestore();
    logSpy.mockRestore();
  }
  return {
    issued,
    output,
    events: decode(output),
    strip: lines.filter((l) => l.includes("[CodexReplayStrip]")),
    refusals: lines.filter((l) => l.includes("[PolicyRefusal]")),
    markers: stdout.filter((l) => l.includes("[ResponsesSSE] REASONING")),
    served,
    apiErrors,
  };
}

const IN_BAND_REFUSAL = formatInBandApiError("invalid_prompt", REFUSAL_MESSAGE);

/** The text the client reads: every text delta of the message, joined. */
const textOf = (events: any[]): string =>
  events
    .filter((e) => e.type === "content_block_delta" && e.delta?.type === "text_delta")
    .map((e) => e.delta.text as string)
    .join("");

const stopReason = (events: any[]): string | undefined =>
  types(events, "message_delta").at(-1)?.delta?.stop_reason;

/**
 * What the client holds when the refusal was NOT recovered: the lane's
 * in-band API error as text, `end_turn`, no SSE `error`, no memory, and ONE
 * failure signalled to the caller — never the refused leg's own ending on top
 * of the one the re-issue's verdict already wrote.
 * `beside`: the text the client already held when the refusal arrived
 * (`null`: some text preceded it; its content is not this test's subject).
 */
function expectInBandRefusal(seen: Seen, beside?: string | null): void {
  const text = textOf(seen.events);
  if (beside === null) expect(text).toContain(IN_BAND_REFUSAL);
  else expect(text).toBe(`${beside ?? ""}${IN_BAND_REFUSAL}`);
  expect(types(seen.events, "error")).toEqual([]);
  expect(stopReason(seen.events)).toBe("end_turn");
  expect(types(seen.events, "message_stop")).toHaveLength(1);
  expect(seen.served).toBe(0);
  expect(seen.apiErrors).toEqual([["invalid_prompt", REFUSAL_MESSAGE]]);
}

/**
 * What the client holds when the re-issue was issued and ended the turn
 * WITHOUT a verdict, on a failure that is not the refusal: the leg's error
 * alone (or nothing, for a client already gone). The refused leg's own
 * ending never follows — no in-band refusal text, no failure signalled.
 */
function expectNoVerdictEnding(seen: Seen, legError: string | null): void {
  expect(seen.strip).toEqual([STRIP_LINE("-")]);
  expect(seen.served).toBe(0);
  expect(seen.apiErrors).toEqual([]);
  expect(textOf(seen.events)).toBe("");
  const errors = types(seen.events, "error");
  if (legError === null) {
    expect(errors).toEqual([]);
    expect(types(seen.events, "message_stop")).toEqual([]);
  } else {
    expect(errors).toHaveLength(1);
    expect(errors[0].error.message).toContain(legError);
  }
}

const STRIP_LINE = (served: string, where = "instream") =>
  `[CodexReplayStrip] session=${SESSION8} dropped=3 served=${served} where=${where} model=${MODEL} provider=${PROVIDER}`;

// ─── 1. the re-issue ─────────────────────────────────────────────────────────

describe("#2144 — an in-stream policy refusal of a body that replays reasoning", () => {
  test("ONE re-issue without the replayed items, served; the session is remembered", async () => {
    const seen = await drive(refusedResponse());

    // the re-issue is the primary body minus its reasoning items, nothing else
    expect(seen.issued).toHaveLength(1);
    expect(seen.issued[0]).toEqual({
      model: MODEL,
      input: PRIMARY.input.filter((item) => (item as { type: string }).type !== "reasoning"),
    });
    expect(countReplayedReasoningItems(seen.issued[0])).toBe(0);

    // the countable line, and the memory
    expect(seen.strip).toEqual([STRIP_LINE("1")]);
    expect(seen.served).toBe(1);

    // the ledger of refusals: one retry, never a surface
    expect(seen.refusals.filter((l) => l.includes("action=retry"))).toHaveLength(1);
    expect(seen.refusals.filter((l) => l.includes("action=surface"))).toHaveLength(0);

    // one message, served
    expect(types(seen.events, "message_start")).toHaveLength(1);
    expect(types(seen.events, "message_stop")).toHaveLength(1);
    expect(types(seen.events, "error")).toEqual([]);
    expect(seen.output).toContain("served-text");
    expect(seen.output).not.toContain("API Error");
    expect(seen.apiErrors).toEqual([]);

    // the #1208 marker: what the backend gave (once per item, though the wire
    // showed it three times), and what the body that served sent back — none.
    expect(seen.markers).toHaveLength(1);
    expect(seen.markers[0]).toMatch(
      /^ {2}\[ResponsesSSE\] REASONING model=capture-model reqN=\d+ items=1 encrypted=1 encChars=10 summary=0 replayed=0\n$/
    );
  });

  test("the marker counts the summary deltas the backend gave", async () => {
    const seen = await drive(servedResponse(true), { replayStrip: null, replayedReasoning: 0 });
    expect(seen.markers[0]).toMatch(/items=1 encrypted=1 encChars=10 summary=1 replayed=0\n$/);
    expect(seen.issued).toEqual([]);
  });

  test("a second refusal after the re-issue is never re-issued again", async () => {
    const seen = await drive(refusedResponse(), {
      issueLeg: async () => ({ kind: "ok", response: refusedResponse(), headersAt: 0 }),
    });
    expect(seen.issued).toHaveLength(1);
    expect(seen.strip).toEqual([STRIP_LINE("0")]);
    expectInBandRefusal(seen);
    expect(seen.apiErrors).toEqual([["invalid_prompt", REFUSAL_MESSAGE]]);
  });
});

// ─── 2. the verdict is the backend's ─────────────────────────────────────────

describe("#2144 — the verdict on a re-issue is the backend's", () => {
  test("`response.created` alone is no verdict: a stream that closes on its lifecycle events is `served=-`, and nothing is remembered", async () => {
    const seen = await drive(refusedResponse(), {
      issueLeg: async () => ({ kind: "ok", response: sse(created("resp_closed")), headersAt: 0 }),
    });
    expect(seen.issued).toHaveLength(1);
    expect(seen.strip).toEqual([STRIP_LINE("-")]);
    expect(seen.served).toBe(0);
    // the turn ends on what the client holds: an empty answer
    expect(types(seen.events, "message_stop")).toHaveLength(1);
    expect(seen.output).not.toContain("API Error");
  });

  test("a foreign error on the re-issue is no verdict either", async () => {
    const seen = await drive(refusedResponse(), {
      issueLeg: async () => ({
        kind: "ok",
        response: sse([...created("resp_foreign"), FOREIGN_FRAME]),
        headersAt: 0,
      }),
    });
    expect(seen.issued).toHaveLength(1);
    expect(seen.strip).toEqual([STRIP_LINE("-")]);
    expect(seen.served).toBe(0);
    // … and the turn ends ONCE, on the re-issued leg's own error
    expect(textOf(seen.events)).not.toContain("invalid_prompt");
    expect(seen.apiErrors).toEqual([["context_length_exceeded", FOREIGN_FRAME.error.message]]);
  });
});

// ─── 3. refused again ────────────────────────────────────────────────────────

describe("#2144 — a re-issue that is refused again", () => {
  test("by an HTTP 4xx: read from the leg's own status and body — `served=0`, the lane's in-band error", async () => {
    const body = JSON.stringify({ error: { code: "invalid_prompt", message: REFUSAL_MESSAGE } });
    const seen = await drive(refusedResponse(), {
      issueLeg: async () => ({
        kind: "error",
        message: `HTTP 400 on retry leg 2: ${body}`,
        status: 400,
        body,
      }),
    });
    expect(seen.issued).toHaveLength(1);
    expect(seen.strip).toEqual([STRIP_LINE("0")]);
    expectInBandRefusal(seen);
  });

  test("by a foreign non-ok (a quota wall): not a refusal — `served=-`, the leg's error as an SSE `error`", async () => {
    const body = JSON.stringify({ error: { code: "rate_limit_exceeded", message: "slow down" } });
    const seen = await drive(refusedResponse(), {
      issueLeg: async () => ({
        kind: "error",
        message: `HTTP 429 on retry leg 2: ${body}`,
        status: 429,
        body,
      }),
    });
    expectNoVerdictEnding(seen, "HTTP 429 on retry leg 2");
  });

  test("by the transport failing on the way (no status): `served=-`, the leg's error", async () => {
    const seen = await drive(refusedResponse(), {
      issueLeg: async () => ({
        kind: "error",
        message: "retry leg 2 could not reach Codex: ECONNRESET",
      }),
    });
    expectNoVerdictEnding(seen, "could not reach Codex");
  });

  test("by the client leaving (`aborted`): `served=-`, and no ending for a client that is gone", async () => {
    const seen = await drive(refusedResponse(), { issueLeg: async () => ({ kind: "aborted" }) });
    expect(seen.issued).toHaveLength(1);
    expectNoVerdictEnding(seen, null);
  });

  test("by an issuer that throws: the turn fails as any callback failure does — and the re-issue's line is still written", async () => {
    const seen = await drive(refusedResponse(), {
      issueLeg: async () => {
        throw new Error("issuer exploded");
      },
    });
    expect(seen.strip).toEqual([STRIP_LINE("-")]);
    expect(types(seen.events, "error")).toHaveLength(1);
    expect(types(seen.events, "error")[0].error.message).toContain("issuer exploded");
    expect(seen.served).toBe(0);
  });
});

// ─── 4. what must NOT be re-issued ───────────────────────────────────────────

describe("#2144 — what is never re-issued", () => {
  test("nothing once the client holds a visible block", async () => {
    const seen = await drive(
      sse([
        ...created("resp_partial"),
        {
          type: "response.output_text.delta",
          item_id: "msg_1",
          output_index: 0,
          content_index: 0,
          delta: "partial-text",
        },
        REFUSAL_FRAME,
      ])
    );
    expect(seen.issued).toEqual([]);
    expect(seen.strip).toEqual([]);
    expect(seen.output).toContain("partial-text");
    expectInBandRefusal(seen, "partial-text");
  });

  test("a foreign in-stream API error is no refusal: nothing is re-issued, and the leg's own error ends the turn", async () => {
    const seen = await drive(sse([...created("resp_foreign"), FOREIGN_FRAME]));
    // A quota wall or a context overflow says nothing about the body's replay:
    // re-issuing it without the replay would hide the real failure.
    expect(seen.issued).toEqual([]);
    expect(seen.strip).toEqual([]);
    expect(types(seen.events, "error")).toEqual([]);
    // the lane's own in-band text for that code (an overflow gets its actionable wording)
    expect(textOf(seen.events)).toContain("[API Error: context_length_exceeded ");
    expect(textOf(seen.events)).not.toContain("invalid_prompt");
    expect(stopReason(seen.events)).toBe("end_turn");
    expect(seen.apiErrors).toEqual([["context_length_exceeded", FOREIGN_FRAME.error.message]]);
    expect(seen.markers[0]).toMatch(/replayed=3\n$/);
  });

  test("a body with nothing to strip keeps today's handling", async () => {
    const bare = {
      model: MODEL,
      input: PRIMARY.input.filter((item) => (item as { type: string }).type !== "reasoning"),
    };
    const seen = await drive(refusedResponse(), { primaryBody: () => bare });
    expect(countReplayedReasoningItems(bare)).toBe(0);
    expect(seen.issued).toEqual([]);
    expect(seen.strip).toEqual([]);
    expectInBandRefusal(seen);
  });

  test("a body that replays nothing (no `replayStrip`) keeps today's handling", async () => {
    const seen = await drive(refusedResponse(), { replayStrip: null, replayedReasoning: 0 });
    expect(seen.issued).toEqual([]);
    expect(seen.strip).toEqual([]);
    expectInBandRefusal(seen);
    expect(seen.markers[0]).toMatch(/items=0 encrypted=0 encChars=0 summary=0 replayed=0\n$/);
  });

  test("a code-mode continuation: its body is not the converter's", async () => {
    const turn1 = readFileSync(
      new URL("../../../../test-fixtures/sse-responses/codex-exec-turn1.sse", import.meta.url),
      "utf8"
    );
    const roundtrip = JSON.parse(
      readFileSync(
        new URL(
          "../../../../test-fixtures/code-mode/roundtrip-parts.request.json",
          import.meta.url
        ),
        "utf8"
      )
    );
    const appendItems: ResponsesItem[] = structuredClone(roundtrip.body.input.slice(-2));
    const codeMode: CodeModeTurnHooks = {
      onExecCall: () => ({ kind: "continue", appendItems: structuredClone(appendItems) }),
      onTurnEnd: () => {},
      onTurnAbandoned: () => {},
    };
    const seen = await drive(new Response(turn1), {
      codeMode,
      // The continuation is refused in the stream, as the primary body would be.
      issueLeg: async () => ({ kind: "ok", response: refusedResponse(), headersAt: 0 }),
    });
    // ONE issued leg — the continuation: the primary body, the exec call's
    // preceding items and its output appended — and it was not replaced,
    // though it still carries the three replayed items
    expect(seen.issued).toHaveLength(1);
    const continuation = seen.issued[0] as { input: unknown[] };
    expect(continuation.input.slice(0, PRIMARY.input.length)).toEqual(PRIMARY.input);
    expect(continuation.input.length).toBeGreaterThan(PRIMARY.input.length);
    expect(countReplayedReasoningItems(continuation)).toBe(3);
    expect(seen.strip).toEqual([]);
    expectInBandRefusal(seen, null);
  });

  test("a code-mode continuation whose first leg showed nothing: its body is not the converter's", async () => {
    // The exec call is HELD (never a block), so the client holds nothing yet:
    // the continuation is refused with no visible block before it.
    const roundtrip = JSON.parse(
      readFileSync(
        new URL(
          "../../../../test-fixtures/code-mode/roundtrip-parts.request.json",
          import.meta.url
        ),
        "utf8"
      )
    );
    const appendItems: ResponsesItem[] = structuredClone(roundtrip.body.input.slice(-2));
    const codeMode: CodeModeTurnHooks = {
      onExecCall: () => ({ kind: "continue", appendItems: structuredClone(appendItems) }),
      onTurnEnd: () => {},
      onTurnAbandoned: () => {},
    };
    const execItem = {
      type: "custom_tool_call",
      id: "exec_1",
      name: "exec",
      call_id: "call_exec",
      input: "ls -la",
    };
    const execOnly = sse([
      ...created("resp_exec"),
      { type: "response.output_item.added", output_index: 0, item: execItem },
      {
        type: "response.custom_tool_call_input.delta",
        item_id: "exec_1",
        output_index: 0,
        delta: "ls -la",
      },
      { type: "response.output_item.done", output_index: 0, item: execItem },
      {
        type: "response.completed",
        response: { id: "resp_exec", usage: USAGE, output: [execItem] },
      },
    ]);
    const seen = await drive(execOnly, {
      codeMode,
      issueLeg: async () => ({ kind: "ok", response: refusedResponse(), headersAt: 0 }),
    });
    // ONE issued leg — the continuation — and it was NOT replaced: the
    // continuation's body is not the converter's, though it still carries the
    // three replayed items.
    expect(seen.issued).toHaveLength(1);
    expect(seen.strip).toEqual([]);
    expect(countReplayedReasoningItems(seen.issued[0])).toBe(3);
    expectInBandRefusal(seen, null);
  });

  test("a re-issue that stalls is retried with the STRIPPED body — the replay never comes back", async () => {
    const clock = fakeClock();
    const stalling = new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          // The re-issue opens… and never says another word.
          controller.enqueue(
            new TextEncoder().encode(`data: ${JSON.stringify(created("resp_stall")[0])}\n\n`)
          );
        },
      }),
      { headers: { "content-type": "text/event-stream" } }
    );
    let legs = 0;
    const seen = await drive(refusedResponse(), {
      stallClock: clock,
      stall: { thresholdMs: 1_000, finalThresholdMs: 5_000 },
      issueLeg: async () => {
        legs++;
        return legs === 1
          ? { kind: "ok", response: stalling, headersAt: 0 }
          : { kind: "ok", response: servedResponse(), headersAt: 0 };
      },
      settle: async () => {
        clock.advance(1_000);
      },
    });
    // the stripped re-issue, then its retry: the SAME body, twice
    expect(seen.issued).toHaveLength(2);
    expect(countReplayedReasoningItems(seen.issued[0])).toBe(0);
    expect(seen.issued[1]).toEqual(seen.issued[0]);
    // ONE line, and the verdict is the retried leg's
    expect(seen.strip).toEqual([STRIP_LINE("1")]);
    expect(seen.served).toBe(1);
    expect(seen.output).toContain("served-text");
    expect(types(seen.events, "message_stop")).toHaveLength(1);
    expect(seen.markers).toHaveLength(1);
    expect(seen.markers[0]).toMatch(/replayed=0\n$/);
  });

  test("a re-issue whose retry stalls too: ONE line, no verdict (`served=-`), and the stall's own ending", async () => {
    const clock = fakeClock();
    const stalling = () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              new TextEncoder().encode(`data: ${JSON.stringify(created("resp_stall")[0])}\n\n`)
            );
          },
        }),
        { headers: { "content-type": "text/event-stream" } }
      );
    const seen = await drive(refusedResponse(), {
      stallClock: clock,
      stall: { thresholdMs: 1_000, finalThresholdMs: 5_000 },
      maxLegRetries: 1,
      issueLeg: async () => ({ kind: "ok", response: stalling(), headersAt: 0 }),
      settle: async () => {
        clock.advance(1_000);
        await flush();
        clock.advance(5_000);
      },
    });
    expect(seen.issued).toHaveLength(2);
    expect(seen.issued[1]).toEqual(seen.issued[0]);
    expect(seen.strip).toEqual([STRIP_LINE("-")]);
    expect(seen.served).toBe(0);
    expect(textOf(seen.events)).toBe("");
    expect(types(seen.events, "error")).toHaveLength(1);
    expect(seen.apiErrors).toEqual([]);
    expect(seen.markers).toHaveLength(1);
    expect(seen.markers[0]).toMatch(/replayed=0\n$/);
  });
});

// ─── 5. the #1208 tally ──────────────────────────────────────────────────────

describe("#1208 — the reasoning tally describes the legs the client holds", () => {
  test("a body that was not re-issued: the marker carries what it replayed", async () => {
    const seen = await drive(refusedResponse(), { replayStrip: null });
    expect(seen.markers[0]).toMatch(/replayed=3\n$/);
  });

  test("the refused leg's reasoning goes with it", async () => {
    const seen = await drive(
      sse([...created("resp_refused"), reasoningAdded("rs_refused", "enc-refused"), REFUSAL_FRAME])
    );
    expect(seen.served).toBe(1);
    // the refused leg's item (9 chars) is not counted beside the served leg's
    expect(seen.markers[0]).toMatch(/items=1 encrypted=1 encChars=10 summary=0 replayed=0\n$/);
  });

  test("a retried leg's reasoning goes with it too", async () => {
    // The real degenerate wrapper (V0-21), preceded by a reasoning item.
    const base = new URL("../../../../test-fixtures/sse-responses/", import.meta.url);
    const wrapper = decode(
      readFileSync(new URL("codex-parallel-degenerate-stall.sse", base), "utf8")
    ).filter((e) => !["response.created", "response.in_progress", "keepalive"].includes(e.type));
    for (const e of wrapper) if ("output_index" in e) e.output_index = 1;
    const seen = await drive(
      sse([
        ...created("resp_degenerate"),
        reasoningAdded("rs_first", "enc-first"),
        reasoningDone("rs_first", "enc-first"),
        ...wrapper,
      ]),
      { replayStrip: null }
    );
    expect(seen.issued).toHaveLength(1); // the retry
    expect(seen.output).toContain("served-text");
    expect(seen.markers[0]).toMatch(/items=1 encrypted=1 encChars=10 summary=0 replayed=3\n$/);
  });
});
