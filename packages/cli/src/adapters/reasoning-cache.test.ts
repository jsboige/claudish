/**
 * Reasoning-item passback for the OpenAI Responses API.
 *
 * OpenAI: "Pass back all reasoning items from function calls (along with function
 * outputs) to maintain the model's reasoning continuity." Claudish requested
 * encrypted reasoning (include: ["reasoning.encrypted_content"]) but dropped it,
 * so the model re-derived its plan every turn — burning the output budget whose
 * exhaustion truncates tool calls (incomplete_details.reason=max_output_tokens).
 *
 * Measured on gpt-5.6-sol/codex across a tool boundary (high effort, 2 runs each):
 *   with reasoning replayed: reasoning_tokens 97 / 39
 *   without:                 reasoning_tokens 458 / 347
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  CodexAPIFormat,
  codexReasoningReplayEnabled,
  countReplayedReasoningItems,
  stripReplayedReasoningItems,
} from "./codex-api-format.js";
import {
  clearReasoningCache,
  reasoningCacheSize,
  reasoningForCall,
  rememberReasoningForCall,
} from "./reasoning-cache.js";

// Real shape captured from chatgpt.com/backend-api/codex/responses (gpt-5.6-sol):
// a reasoning item carries encrypted_content and, far more often than not, an
// EMPTY summary — which is why the payload cannot ride in a thinking block.
const REAL_REASONING = {
  type: "reasoning" as const,
  content: [],
  encrypted_content: "gAAAAABqV6bekEfj3MKRoPhPCyr2cBbcj1XqZ_t2lr_tJRs8UVZ20S60sCi9DOnes",
  summary: [],
};

afterEach(() => clearReasoningCache());

describe("reasoning-cache", () => {
  test("stores and returns items for a call id", () => {
    rememberReasoningForCall("toolu_call_1", [REAL_REASONING]);
    expect(reasoningForCall("toolu_call_1")).toEqual([REAL_REASONING]);
  });

  test("a miss returns undefined (degrades to re-reasoning, never throws)", () => {
    expect(reasoningForCall("toolu_never_seen")).toBeUndefined();
  });

  test("ignores empty item lists and blank ids", () => {
    rememberReasoningForCall("toolu_call_1", []);
    rememberReasoningForCall("", [REAL_REASONING]);
    expect(reasoningCacheSize()).toBe(0);
  });

  test("evicts oldest beyond the cap so a long session stays bounded", () => {
    for (let i = 0; i < 520; i++) {
      rememberReasoningForCall(`toolu_call_${i}`, [REAL_REASONING]);
    }
    expect(reasoningCacheSize()).toBe(500);
    expect(reasoningForCall("toolu_call_0")).toBeUndefined(); // evicted
    expect(reasoningForCall("toolu_call_519")).toBeDefined(); // kept
  });
});

describe("CodexAPIFormat replays cached reasoning before its function_call", () => {
  const claudeRequest = {
    model: "gpt-5.6-sol",
    messages: [
      { role: "user", content: [{ type: "text", text: "read the file" }] },
      {
        role: "assistant",
        content: [
          {
            type: "tool_use",
            id: "toolu_call_abc",
            name: "read_file",
            input: { path: "/tmp/a.ts" },
          },
        ],
      },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "toolu_call_abc",
            content: "export const answer = 42;",
          },
        ],
      },
    ],
  };

  async function buildInput() {
    const { convertMessagesToOpenAI } = await import(
      "../handlers/shared/format/openai-messages.js"
    );
    const messages = convertMessagesToOpenAI(claudeRequest, "gpt-5.6-sol");
    const payload = new CodexAPIFormat("gpt-5.6-sol").buildPayload(claudeRequest, messages, []);
    return payload.input as any[];
  }

  test("reasoning item is emitted immediately before the function_call it produced", async () => {
    rememberReasoningForCall("toolu_call_abc", [REAL_REASONING]);
    const input = await buildInput();

    const types = input.map((i) => i.type);
    const reasoningIdx = types.indexOf("reasoning");
    const callIdx = types.indexOf("function_call");
    expect(reasoningIdx).toBeGreaterThanOrEqual(0);
    expect(reasoningIdx).toBe(callIdx - 1); // directly before, per OpenAI's ordering

    expect(input[reasoningIdx].encrypted_content).toBe(REAL_REASONING.encrypted_content);
    // The Responses API accepts a replayed reasoning item without its id
    // (verified live), which is what buildPayload's id-strip leaves us with.
    expect(input[reasoningIdx].id).toBeUndefined();
  });

  test("without a cached item the payload is unchanged (no stray reasoning)", async () => {
    const input = await buildInput();
    expect(input.some((i) => i.type === "reasoning")).toBe(false);
    expect(input.some((i) => i.type === "function_call")).toBe(true);
  });

  test("reasoning is not attached to an unrelated call", async () => {
    rememberReasoningForCall("toolu_call_SOMETHING_ELSE", [REAL_REASONING]);
    const input = await buildInput();
    expect(input.some((i) => i.type === "reasoning")).toBe(false);
  });
});

// ── #2144 (v15 port): the replay switch, and the counter and stripper the
// refusal recovery is built on. On this base the strip is applied to the BUILT
// body (steps 5–5w of ComposedHandler.handle shape it after the build), so
// these pin that filtering the body is the converter not replaying.
describe("#2144 — the built body without the replay is the body built with the replay off", () => {
  /** Three past calls of one session, each with its own cached reasoning. */
  const LOOP: Record<string, string> = {
    toolu_loop_a: "enc-a",
    toolu_loop_b: "enc-b",
    toolu_loop_c: "enc-c",
  };
  const loopRequest = {
    model: "gpt-5.6-sol",
    messages: [
      { role: "user", content: [{ type: "text", text: "loop over three files" }] },
      ...Object.keys(LOOP).flatMap((id) => [
        {
          role: "assistant",
          content: [{ type: "tool_use", id, name: "read_file", input: { path: `${id}.ts` } }],
        },
        {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: id, content: `export const ${id} = 1;` }],
        },
      ]),
    ],
  };

  async function buildLoopInput(): Promise<any[]> {
    const { convertMessagesToOpenAI } = await import(
      "../handlers/shared/format/openai-messages.js"
    );
    const messages = convertMessagesToOpenAI(loopRequest, "gpt-5.6-sol");
    const payload = new CodexAPIFormat("gpt-5.6-sol").buildPayload(loopRequest, messages, []);
    return payload.input as any[];
  }

  /** The single-call conversation of the block above, built the same way. */
  const ONE_CALL_REQUEST = {
    model: "gpt-5.6-sol",
    messages: [
      { role: "user", content: [{ type: "text", text: "read the file" }] },
      {
        role: "assistant",
        content: [
          {
            type: "tool_use",
            id: "toolu_call_abc",
            name: "read_file",
            input: { path: "/tmp/a.ts" },
          },
        ],
      },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "toolu_call_abc",
            content: "export const answer = 42;",
          },
        ],
      },
    ],
  };
  async function buildInputOfOneCall(): Promise<any[]> {
    const { convertMessagesToOpenAI } = await import(
      "../handlers/shared/format/openai-messages.js"
    );
    const messages = convertMessagesToOpenAI(ONE_CALL_REQUEST, "gpt-5.6-sol");
    const payload = new CodexAPIFormat("gpt-5.6-sol").buildPayload(ONE_CALL_REQUEST, messages, []);
    return payload.input as any[];
  }

  /** Run `fn` with the replay switch at `value` (undefined = unset), then restore it. */
  async function withReplaySwitch<T>(value: string | undefined, fn: () => Promise<T>): Promise<T> {
    const before = process.env.CLAUDISH_CODEX_REASONING_REPLAY;
    if (value === undefined) delete process.env.CLAUDISH_CODEX_REASONING_REPLAY;
    else process.env.CLAUDISH_CODEX_REASONING_REPLAY = value;
    try {
      return await fn();
    } finally {
      if (before === undefined) delete process.env.CLAUDISH_CODEX_REASONING_REPLAY;
      else process.env.CLAUDISH_CODEX_REASONING_REPLAY = before;
    }
  }

  test("a long tool loop carries one reasoning item per past call, each immediately before its call", async () => {
    for (const [id, enc] of Object.entries(LOOP)) {
      rememberReasoningForCall(id, [{ ...REAL_REASONING, encrypted_content: enc }]);
    }
    const input = await buildLoopInput();
    const types = input.map((i) => i.type);
    // message, then per call: reasoning, function_call, function_call_output
    expect(types).toEqual([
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
    const calls = input.filter((i) => i.type === "function_call").map((i) => i.call_id);
    const reasonings = input.filter((i) => i.type === "reasoning");
    expect(reasonings).toHaveLength(3);
    for (const [k, id] of Object.keys(LOOP).entries()) {
      // The k-th reasoning item is the one cached for the k-th call.
      expect(reasonings[k].encrypted_content).toBe(LOOP[id]);
      expect(calls[k]).toBe(id);
    }
    expect(countReplayedReasoningItems({ input })).toBe(3);
  });

  test("the body built with the replay off equals the body built with it on, stripped", async () => {
    for (const [id, enc] of Object.entries(LOOP)) {
      rememberReasoningForCall(id, [{ ...REAL_REASONING, encrypted_content: enc }]);
    }
    const withReplay = await withReplaySwitch(undefined, buildLoopInput);
    expect(countReplayedReasoningItems({ input: withReplay })).toBe(3);

    for (const off of ["0", "false", "off"]) {
      const without = await withReplaySwitch(off, buildLoopInput);
      expect(without.some((i) => i.type === "reasoning")).toBe(false);
      // THE pin: steps 5–5w of the handler cannot be re-run for a re-issue, so
      // the strip filters the built body. For an encrypted cached item that
      // leaves exactly what the converter emits when it does not replay.
      const stripped = stripReplayedReasoningItems({ input: withReplay });
      expect(without).toEqual((stripped.payload as { input: unknown[] }).input);
      // … and nothing else about the body moved.
      expect(stripped.removed).toBe(3);
      expect(withReplay.filter((i) => i.type !== "reasoning")).toEqual(without);
    }
  });

  test("the switch is read per build, never cached", async () => {
    rememberReasoningForCall("toolu_loop_a", [REAL_REASONING]);
    const on = await withReplaySwitch(undefined, buildLoopInput);
    expect(on.filter((i) => i.type === "reasoning")).toHaveLength(1);
    const off = await withReplaySwitch("0", buildLoopInput);
    expect(off.filter((i) => i.type === "reasoning")).toHaveLength(0);
    // Back on, in the same process, with no new converter instance.
    const again = await withReplaySwitch("1", buildLoopInput);
    expect(again.filter((i) => i.type === "reasoning")).toHaveLength(1);
  });

  test("CLAUDISH_CODEX_REASONING_REPLAY: 0, false and off (any case, padded) turn the replay off; anything else leaves it on", () => {
    const read = (value: string | undefined) =>
      codexReasoningReplayEnabled(
        value === undefined ? {} : { CLAUDISH_CODEX_REASONING_REPLAY: value }
      );
    for (const value of ["0", "false", "off", "OFF", " False ", "\t0\n"]) {
      expect(read(value)).toBe(false);
    }
    for (const value of [undefined, "", "1", "on", "true", "no"]) {
      expect(read(value)).toBe(true);
    }
  });

  test("counter and stripper are ONE predicate: what one counts is the other's removal", () => {
    const encrypted = { type: "reasoning", encrypted_content: "enc-a", summary: [] };
    const emptyEncrypted = { type: "reasoning", encrypted_content: "", summary: [] };
    const plaintext = {
      type: "reasoning",
      content: [{ type: "reasoning_text", text: "thinking…" }],
      summary: [],
    };
    const call = { type: "function_call", call_id: "call_1", name: "read_file", arguments: "{}" };
    const output = { type: "function_call_output", call_id: "call_1", output: "42" };
    const message = {
      type: "message",
      role: "user",
      content: [{ type: "input_text", text: "hi" }],
    };
    const payload = {
      model: "gpt-5.6-sol",
      input: [message, encrypted, call, output, emptyEncrypted, plaintext],
      store: false,
      include: ["reasoning.encrypted_content"],
    };
    const counted = countReplayedReasoningItems(payload);
    const stripped = stripReplayedReasoningItems(payload);
    expect(counted).toBe(1);
    expect(stripped.removed).toBe(counted);
    // Only the encrypted item leaves: a plaintext one is kept — DeepSeek and
    // DashScope refuse a tool-call continuation that does not pass it back —
    // and so is an empty `encrypted_content`, which carries nothing to refuse.
    expect((stripped.payload as any).input).toEqual([
      message,
      call,
      output,
      emptyEncrypted,
      plaintext,
    ]);
    expect((stripped.payload as any).store).toBe(false);
    expect((stripped.payload as any).include).toEqual(["reasoning.encrypted_content"]);
    // The caller's payload is never mutated: it is the body its first attempt
    // sent and what its error paths still describe.
    expect(payload.input).toEqual([message, encrypted, call, output, emptyEncrypted, plaintext]);
    expect(stripped.payload).not.toBe(payload);
  });

  test("a plaintext cached item is neither counted nor stripped", async () => {
    const PLAIN = {
      type: "reasoning" as const,
      content: [{ type: "reasoning_text", text: "the file is at /tmp/a.ts" }],
    };
    rememberReasoningForCall("toolu_call_abc", [PLAIN]);
    const input = await buildInputOfOneCall();
    expect(input.filter((i) => i.type === "reasoning")).toEqual([PLAIN]);
    expect(countReplayedReasoningItems({ input })).toBe(0);
    expect(stripReplayedReasoningItems({ input })).toEqual({ payload: { input }, removed: 0 });
  });

  test("at 0 the SAME payload comes back; a body without an input array is inert", () => {
    const payload = { model: "m", input: [{ type: "message", role: "user", content: [] }] };
    expect(stripReplayedReasoningItems(payload)).toEqual({ payload, removed: 0 });
    expect(stripReplayedReasoningItems(payload).payload).toBe(payload);
    for (const odd of [null, undefined, "text", 42, {}, { input: "x" }, { input: null }]) {
      expect(countReplayedReasoningItems(odd)).toBe(0);
      const stripped = stripReplayedReasoningItems(odd);
      expect(stripped.removed).toBe(0);
      expect(stripped.payload).toBe(odd);
    }
  });
});
