/**
 * #1877 — the old-reasoning trim's building blocks: the `<share>:<keep>`
 * gate, the list of served concretes and its never-list, the cut itself and
 * the steps that move it. The outbound wire (what the transport actually
 * sent, unset = byte-identical) is pinned end-to-end in
 * src/handlers/composed-handler-reasoning-trim.test.ts.
 *
 * Acceptance numbers are the issue's: AC2 (ten growing requests, at most one
 * change of the prefix), AC3 (the current tool loop is never touched), AC4
 * (never the native lane, DeepSeek, MiniMax, Kimi or Codex), AC5 (a present
 * field stays present and empty), AC7 (one line per cut).
 *
 * #1914 — the state key is the session id AND the conversation inside it (a
 * digest of the first user message), and a compaction by the client drops the
 * stored cut: both pinned below. Its own AC2, parent → sub-agent → parent
 * byte-identical, is pinned through the real converter in the wire file.
 */

import { afterEach, describe, expect, test } from "bun:test";
import {
  DEFAULT_REASONING_TRIM_MODELS,
  MIN_REQUESTS_BETWEEN_CUTS,
  REASONING_TRIM_ENV,
  REASONING_TRIM_MODELS_ENV,
  REASONING_TRIM_SESSIONS_ENV,
  type ReasoningTrimConfig,
  type ReasoningTrimRequest,
  anthropicConversationDigest,
  anthropicHumanBoundary,
  parseReasoningTrim,
  parseReasoningTrimSessions,
  readReasoningTrimConfig,
  readReasoningTrimPatterns,
  readReasoningTrimSessions,
  reasoningTrimAppliesTo,
  reasoningTrimLine,
  reasoningTrimNever,
  reasoningTrimPatterns,
  reasoningTrimSessionInScope,
  resetOldReasoningTrimForTests,
  trimOldReasoning,
} from "./old-reasoning-trim.js";

const savedGate = process.env[REASONING_TRIM_ENV];
const savedList = process.env[REASONING_TRIM_MODELS_ENV];
const savedScope = process.env[REASONING_TRIM_SESSIONS_ENV];

afterEach(() => {
  if (savedGate === undefined) delete process.env[REASONING_TRIM_ENV];
  else process.env[REASONING_TRIM_ENV] = savedGate;
  if (savedList === undefined) delete process.env[REASONING_TRIM_MODELS_ENV];
  else process.env[REASONING_TRIM_MODELS_ENV] = savedList;
  if (savedScope === undefined) delete process.env[REASONING_TRIM_SESSIONS_ENV];
  else process.env[REASONING_TRIM_SESSIONS_ENV] = savedScope;
  resetOldReasoningTrimForTests();
});

const CONFIG: ReasoningTrimConfig = { share: 0.7, keep: 2 };
const WINDOW = 1000;
const ABOVE = 700;
const BELOW = 699;

/** An assistant message as the OpenAI converter emits it for a thinking turn. */
function thought(i: number): any {
  return {
    role: "assistant",
    content: `answer ${i}`,
    reasoning_content: `reasoning ${i} `.padEnd(40, `r${i}`),
    tool_calls: [
      { id: `call_${i}`, type: "function", function: { name: "tool", arguments: "{}" } },
    ],
  };
}

/** `turns` completed human turns; the last human message closes the list. */
function history(turns: number): any[] {
  const messages: any[] = [];
  for (let i = 0; i < turns; i++) {
    messages.push({ role: "user", content: `question ${i}` });
    messages.push(thought(i));
  }
  return messages;
}

/**
 * The human boundary of the synthetic converted body: its last `user`
 * message is the current human turn, as `anthropicHumanBoundary` reads it on
 * the incoming Anthropic request.
 */
function boundary(messages: any[]): { boundaryBefore: number; assistantsAfterBoundary: number } {
  let edge = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === "user") {
      edge = i;
      break;
    }
  }
  let before = 0;
  let after = 0;
  for (let i = 0; i < messages.length; i++) {
    if (messages[i]?.role !== "assistant") continue;
    if (edge >= 0 && i < edge) before++;
    else after++;
  }
  return { boundaryBefore: before, assistantsAfterBoundary: after };
}

function request(messages: any[], over: Partial<ReasoningTrimRequest> = {}): ReasoningTrimRequest {
  return {
    config: CONFIG,
    sessionKey: "session-a",
    // #1914: one conversation under that id. Another one under the same id
    // passes its own value (`conversation`), as a sub-agent or a compaction does.
    conversation: "conversation-a",
    messageCount: messages.length,
    estimate: ABOVE,
    window: WINDOW,
    ...boundary(messages),
    ...over,
  };
}

const reasoning = (messages: any[]): (string | undefined)[] =>
  messages.filter((m) => m.role === "assistant").map((m) => m.reasoning_content);

describe("#1877 — the gate: <share>:<keep>, and nothing else is armed", () => {
  test("U1: the env names are the ones compose lists", () => {
    expect(REASONING_TRIM_ENV).toBe("CLAUDISH_OLD_REASONING_TRIM");
    expect(REASONING_TRIM_MODELS_ENV).toBe("CLAUDISH_OLD_REASONING_TRIM_MODELS");
    expect(REASONING_TRIM_SESSIONS_ENV).toBe("CLAUDISH_OLD_REASONING_TRIM_SESSIONS");
  });

  test("U2: unset, empty or blank is inert", () => {
    expect(parseReasoningTrim(undefined)).toBeNull();
    expect(parseReasoningTrim(null)).toBeNull();
    expect(parseReasoningTrim("")).toBeNull();
    expect(parseReasoningTrim("   \t ")).toBeNull();
  });

  test("U3: the issue's shape parses — share, keep, tolerating spaces and a leading dot", () => {
    expect(parseReasoningTrim("0.7:8")).toEqual({ share: 0.7, keep: 8 });
    expect(parseReasoningTrim(" 0.7:8 ")).toEqual({ share: 0.7, keep: 8 });
    expect(parseReasoningTrim(".7:8")).toEqual({ share: 0.7, keep: 8 });
    expect(parseReasoningTrim("0.70:12")).toEqual({ share: 0.7, keep: 12 });
    expect(parseReasoningTrim("0.15:1")).toEqual({ share: 0.15, keep: 1 });
  });

  test("U4: anything else is inert — a mistyped knob never becomes a live trim", () => {
    for (const bad of [
      "0.7",
      "8",
      "0.7:",
      ":8",
      "0:8", // would trim from the first request
      "1:8", // would never trim
      "1.5:8",
      "0.7:0", // would cut into the messages that must stay
      "0.7:-1",
      "0.7:1.5",
      "abc:8",
      "0,7:8",
      "0.7:8:2",
      "on",
      "true",
    ]) {
      expect(parseReasoningTrim(bad), bad).toBeNull();
    }
  });

  test("U5: read per request — a flip of the env is read at the next call, without a restart", () => {
    delete process.env[REASONING_TRIM_ENV];
    expect(readReasoningTrimConfig()).toBeNull();
    process.env[REASONING_TRIM_ENV] = "";
    expect(readReasoningTrimConfig()).toBeNull();
    process.env[REASONING_TRIM_ENV] = "0.7:8";
    expect(readReasoningTrimConfig()).toEqual({ share: 0.7, keep: 8 });
    process.env[REASONING_TRIM_ENV] = "0.5:4";
    expect(readReasoningTrimConfig()).toEqual({ share: 0.5, keep: 4 });
    process.env[REASONING_TRIM_ENV] = "nonsense";
    expect(readReasoningTrimConfig()).toBeNull();
    delete process.env[REASONING_TRIM_ENV];
    expect(readReasoningTrimConfig()).toBeNull();
  });

  test("U6: a mis-set value is announced without being echoed", () => {
    const seen: string[] = [];
    const original = process.stderr.write.bind(process.stderr);
    (process.stderr as any).write = (chunk: any) => {
      seen.push(String(chunk));
      return true;
    };
    try {
      process.env[REASONING_TRIM_ENV] = "hunter2:8";
      expect(readReasoningTrimConfig()).toBeNull();
      expect(readReasoningTrimConfig()).toBeNull();
    } finally {
      (process.stderr as any).write = original;
    }
    const lines = seen.filter((l) => l.includes("[ReasoningTrim]"));
    expect(lines.length).toBe(1); // once per value, not per request
    expect(lines[0]).toContain(REASONING_TRIM_ENV);
    expect(lines[0]).not.toContain("hunter2");
  });
});

describe("#1877 — the list: served concretes only, GLM and Qwen at first, a never-list above it (AC4)", () => {
  test("L1: unset, empty or blank is the issue's default list", () => {
    expect(DEFAULT_REASONING_TRIM_MODELS).toBe("glm*,qwen*");
    expect(reasoningTrimPatterns(undefined)).toEqual(["glm*", "qwen*"]);
    expect(reasoningTrimPatterns("")).toEqual(["glm*", "qwen*"]); // compose injects ""
    expect(reasoningTrimPatterns("   ")).toEqual(["glm*", "qwen*"]);
  });

  test("L2: an operator list replaces the default, in the #1751 grammar", () => {
    expect(reasoningTrimPatterns("vllm-myia@*, glm-4.7")).toEqual(["vllm-myia@*", "glm-4.7"]);
    delete process.env[REASONING_TRIM_MODELS_ENV];
    expect(readReasoningTrimPatterns()).toEqual(["glm*", "qwen*"]);
    process.env[REASONING_TRIM_MODELS_ENV] = "cx@gpt-6*";
    expect(readReasoningTrimPatterns()).toEqual(["cx@gpt-6*"]);
  });

  test("L3: GLM and Qwen concretes are listed — bare, routed, shortcut, custom endpoint", () => {
    const patterns = reasoningTrimPatterns(undefined);
    for (const target of [
      "glm-5.3-flash",
      "glm-5.3",
      "glm@glm-5.3-flash",
      "gc@glm-5.3",
      "qwen3.8-max",
      "qwen-token-plan@qwen3.8-max",
      "vllm-myia@qwen3.6-35b-a3b",
    ]) {
      expect(reasoningTrimAppliesTo(target, patterns), target).toBe(true);
    }
  });

  test("L4: nothing else is listed by default", () => {
    const patterns = reasoningTrimPatterns(undefined);
    for (const target of [
      "swift-1.5-27b",
      "deepseek-chat",
      "deepseek@deepseek-v4",
      "mmc@MiniMax-M3.1-Flash",
      "cx@gpt-6.1-terra",
      "claude-sonnet-5-5",
      "claude-sonnet[1m]",
      "kimi-k2.5",
      "voltron-1.4-mini",
      // The model half is case-sensitive, like the ids: an operator lists it explicitly.
      "vllm-myia@Qwen/Qwen3.5-9B",
      "zai@z-ai/glm-4.6",
    ]) {
      expect(reasoningTrimAppliesTo(target, patterns), target).toBe(false);
    }
    expect(reasoningTrimAppliesTo("", patterns)).toBe(false);
    expect(reasoningTrimAppliesTo(null, patterns)).toBe(false);
    expect(reasoningTrimAppliesTo(undefined, patterns)).toBe(false);
  });

  test("L5: the never-list wins over any pattern the operator writes", () => {
    for (const target of [
      "deepseek-chat",
      "deepseek@deepseek-v4",
      "or@deepseek/deepseek-r1",
      "MiniMax-M3.1-Flash",
      "mmc@MiniMax-M3.1-Flash",
      "kimi-k2.5",
      "kimi@kimi-k2.5",
      "moonshot-v1-8k",
      "cx@gpt-6.1-terra",
      "openai-codex@codex-mini",
      "claude-sonnet-5-5",
      "claude-opus[1m]",
    ]) {
      expect(reasoningTrimNever(target), target).toBe(true);
      expect(reasoningTrimAppliesTo(target, ["*"]), target).toBe(false);
    }
    // The never-list reads the model half only: a provider half is free to
    // carry any name (`glm-coding`, an endpoint named after a tool).
    expect(reasoningTrimNever("glm-coding@glm-5.3")).toBe(false);
    expect(reasoningTrimAppliesTo("deepseek@glm-5.3", ["deepseek@*"])).toBe(true);
  });
});

describe("#1877 — the cut: reasoning before the point, never the current loop, a present field stays present", () => {
  test("C1: the first cut takes every assistant message but the last <keep>", () => {
    const messages = history(10);
    const outcome = trimOldReasoning(messages, request(messages));
    // 10 assistants, keep 2 → cut point 8: assistants 0..7 are cut.
    expect(outcome).toEqual({
      removedChars: 8 * 40,
      trimmed: 8,
      stepped: true,
      cutBefore: 8,
      assistants: 10,
    });
    const kept = reasoning(messages);
    expect(kept.slice(0, 8)).toEqual(Array.from({ length: 8 }, () => ""));
    expect(kept.slice(8)).toEqual([thought(8).reasoning_content, thought(9).reasoning_content]);
    // Everything else on a cut message is untouched.
    expect(messages[1]).toEqual({ ...thought(0), reasoning_content: "" });
    expect(messages[0]).toEqual({ role: "user", content: "question 0" });
  });

  test("C2 (AC5): a message that carried the field keeps it, empty; one that did not is never given one", () => {
    const messages: any[] = [
      { role: "user", content: "q0" },
      { role: "assistant", content: "no reasoning here" },
      { role: "assistant", content: "answer", reasoning_content: "kept short" },
      thought(2),
      { role: "user", content: "now" },
    ];
    // keep 1 → assistants 0 and 1 are in cut range, the last is in the keep window.
    const outcome = trimOldReasoning(
      messages,
      request(messages, { config: { share: 0.7, keep: 1 } })
    );
    expect(outcome.trimmed).toBe(1);
    expect(outcome.removedChars).toBe("kept short".length);
    expect(messages[1]).not.toHaveProperty("reasoning_content");
    expect(messages[2].reasoning_content).toBe("");
    expect(messages[3].reasoning_content).toBe(thought(2).reasoning_content);
  });

  test("C3 (AC3): nothing after the last human message is cut, however long the tool loop", () => {
    const loop: any[] = [{ role: "user", content: "the current question" }];
    for (let i = 0; i < 6; i++) {
      loop.push(thought(100 + i));
      loop.push({ role: "tool", tool_call_id: `call_${100 + i}`, content: `result ${i}` });
    }
    const messages = [...history(8), ...loop];
    const outcome = trimOldReasoning(messages, request(messages));
    // 14 assistants, keep 2 → the keep window would reach ordinal 12, but
    // the human message stands before assistant 8: the cut point IS 8 (what
    // the wire carries), never a point inside the loop.
    expect(outcome.cutBefore).toBe(8);
    expect(outcome.trimmed).toBe(8);
    const kept = reasoning(messages);
    expect(kept.slice(8).every((r) => typeof r === "string" && r.length === 40)).toBe(true);
    // A tool result is not a human turn: it does not stop the cut.
    expect(
      messages.filter((m) => m.role === "tool").every((m) => m.content.startsWith("result"))
    ).toBe(true);
  });

  test("C4: no human message, no session id, no window — nothing is cut", () => {
    const noHuman = [
      thought(0),
      { role: "tool", tool_call_id: "call_0", content: "r" },
      thought(1),
    ];
    expect(trimOldReasoning(noHuman, request(noHuman)).trimmed).toBe(0);
    expect(reasoning(noHuman)[0]).toBe(thought(0).reasoning_content);

    const messages = history(10);
    expect(trimOldReasoning(messages, request(messages, { sessionKey: null })).trimmed).toBe(0);
    expect(trimOldReasoning(messages, request(messages, { sessionKey: "" })).trimmed).toBe(0);
    // #1914: the conversation half is required too — either half missing, nothing is trimmed.
    expect(trimOldReasoning(messages, request(messages, { conversation: null })).trimmed).toBe(0);
    expect(trimOldReasoning(messages, request(messages, { conversation: "" })).trimmed).toBe(0);
    for (const window of [0, -1, Number.NaN]) {
      expect(trimOldReasoning(messages, request(messages, { window })).trimmed).toBe(0);
    }
    expect(reasoning(messages).every((r) => typeof r === "string" && r.length === 40)).toBe(true);
  });

  test("C5: fewer assistants than <keep> means nothing to cut, even past the share", () => {
    const messages = history(2);
    const outcome = trimOldReasoning(messages, request(messages));
    expect(outcome).toEqual({
      removedChars: 0,
      trimmed: 0,
      stepped: false,
      cutBefore: 0,
      assistants: 2,
    });
  });

  test("C6: a request under the share is served whole", () => {
    const messages = history(10);
    const outcome = trimOldReasoning(messages, request(messages, { estimate: BELOW }));
    expect(outcome.trimmed).toBe(0);
    expect(outcome.stepped).toBe(false);
    expect(reasoning(messages)[0]).toBe(thought(0).reasoning_content);
  });
});

describe("#1877 — the boundary: read on the incoming Anthropic request", () => {
  test("B1: the last `user` message that carries no tool_result is the human turn", () => {
    const incoming = [
      { role: "user", content: "question" },
      ...Array.from({ length: 2 }, (_, i) => [
        {
          role: "assistant",
          content: [{ type: "tool_use", id: `t${i}`, name: "Bash", input: {} }],
        },
        {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: `t${i}`, content: "ok" }],
        },
      ]).flat(),
    ];
    expect(anthropicHumanBoundary(incoming)).toEqual({
      boundaryBefore: 0,
      assistantsAfterBoundary: 2,
    });
    // A later human turn moves the boundary past the two loop turns.
    incoming.push({ role: "user", content: "next" });
    expect(anthropicHumanBoundary(incoming)).toEqual({
      boundaryBefore: 2,
      assistantsAfterBoundary: 0,
    });
  });

  test("B2: a reminder beside a tool_result is not a human turn; a text-only user message is", () => {
    const incoming = [
      { role: "user", content: "question" },
      { role: "assistant", content: [{ type: "tool_use", id: "t0", name: "Bash", input: {} }] },
      {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "t0", content: "ok" },
          { type: "text", text: "<system-reminder>x</system-reminder>" },
        ],
      },
    ];
    expect(anthropicHumanBoundary(incoming)).toEqual({
      boundaryBefore: 0,
      assistantsAfterBoundary: 1,
    });
    const textTurn = [...incoming, { role: "user", content: [{ type: "text", text: "next" }] }];
    expect(anthropicHumanBoundary(textTurn)).toEqual({
      boundaryBefore: 1,
      assistantsAfterBoundary: 0,
    });
  });

  test("B3: no user message without tool_result → the whole request is a loop, nothing is cut", () => {
    expect(anthropicHumanBoundary(undefined)).toEqual({
      boundaryBefore: 0,
      assistantsAfterBoundary: 0,
    });
    const noHuman = [
      { role: "assistant", content: [{ type: "tool_use", id: "t0", name: "Bash", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t0", content: "ok" }] },
      { role: "assistant", content: [{ type: "text", text: "done" }] },
    ];
    expect(anthropicHumanBoundary(noHuman)).toEqual({
      boundaryBefore: 0,
      assistantsAfterBoundary: 2,
    });
    const converted = [
      thought(0),
      { role: "tool", tool_call_id: "call_0", content: "ok" },
      { role: "assistant", content: "done", reasoning_content: "r" },
    ];
    const outcome = trimOldReasoning(converted, {
      config: CONFIG,
      sessionKey: "s-loop",
      conversation: "conversation-loop",
      messageCount: 3,
      estimate: ABOVE,
      window: WINDOW,
      ...anthropicHumanBoundary(noHuman),
    });
    expect(outcome.trimmed).toBe(0);
    expect(reasoning(converted)[0]).toBe(thought(0).reasoning_content);
  });
});

describe("#1877 — the steps: the cut point stays put between them (AC2)", () => {
  /** One more human turn between two requests: the conversation is append-only. */
  function grow(messages: any[], i: number): void {
    messages.push({ role: "user", content: `question ${i}` });
    messages.push(thought(i));
  }

  test("S1 (AC2): ten growing requests past the share change the prefix once", () => {
    const messages = history(20);
    let previous = JSON.stringify(messages.map((m) => m.reasoning_content));
    let previousLength = messages.length;
    const changesAt: number[] = [];
    for (let i = 20; i < 30; i++) {
      grow(messages, i);
      trimOldReasoning(messages, request(messages));
      const now = JSON.stringify(messages.slice(0, previousLength).map((m) => m.reasoning_content));
      if (now !== previous) changesAt.push(i);
      previous = JSON.stringify(messages.map((m) => m.reasoning_content));
      previousLength = messages.length;
    }
    // The request that crosses the share cuts once; the nine after it add
    // messages and leave every byte before them alone.
    expect(changesAt).toEqual([20]);
    const kept = reasoning(messages);
    // The crossing request held 21 assistants, keep 2: the cut point is 19 and
    // the rest of the ten requests add messages without moving it.
    expect(kept.slice(0, 19)).toEqual(Array.from({ length: 19 }, () => ""));
    expect(kept.slice(19).every((r) => typeof r === "string" && r.length === 40)).toBe(true);
  });

  test("S2: the next step waits MIN_REQUESTS_BETWEEN_CUTS requests, then takes what left the keep window", () => {
    const messages = history(20);
    const changesAt: number[] = [];
    let previous = "";
    let previousLength = 0;
    for (let i = 20; i < 20 + MIN_REQUESTS_BETWEEN_CUTS + 2; i++) {
      grow(messages, i);
      const outcome = trimOldReasoning(messages, request(messages));
      expect(outcome.stepped).toBe(i === 20 || i === 20 + MIN_REQUESTS_BETWEEN_CUTS);
      const now = JSON.stringify(messages.slice(0, previousLength).map((m) => m.reasoning_content));
      if (now !== previous) changesAt.push(i);
      previous = JSON.stringify(messages.map((m) => m.reasoning_content));
      previousLength = messages.length;
    }
    expect(changesAt).toEqual([20, 20 + MIN_REQUESTS_BETWEEN_CUTS]);
    const kept = reasoning(messages);
    // 31 assistants at the second step (history 20 + 11 grown turns), keep 2:
    // step 1 cut 20 (22 − 2), step 2 cut the 9 that left the window in ten requests.
    expect(kept.slice(0, 29)).toEqual(Array.from({ length: 29 }, () => ""));
    expect(kept.slice(29).every((r) => typeof r === "string" && r.length === 40)).toBe(true);
  });

  test("S3: a step only moves forward — nothing new outside the window is no step", () => {
    const messages = history(10);
    const first = trimOldReasoning(messages, request(messages));
    expect(first.stepped).toBe(true);
    // The same conversation again (a retry): what stops a second step here is
    // not the dwell — nothing left the keep window.
    trimOldReasoning(messages, request(messages));
    const again = trimOldReasoning(messages, request(messages));
    expect(again.stepped).toBe(false);
    // The fixture array was already cut in place: the cut still stands, nothing is left to remove.
    expect(again).toMatchObject({ trimmed: 0, cutBefore: 8 });
  });

  test("S4: a step that would remove nothing is not taken, and its dwell is not consumed", () => {
    const messages = history(10);
    // Ords 0..7 (what keep 2 leaves outside the window) carry no reasoning.
    for (let i = 0; i < 8; i++) messages[1 + i * 2].reasoning_content = undefined;
    const first = trimOldReasoning(messages, request(messages));
    expect(first).toMatchObject({ stepped: false, trimmed: 0, cutBefore: 0 });
    // No state was stored: the next request owes no dwell, and once a
    // reasoning-bearing message enters the range the cut is taken at once.
    messages.push({ role: "user", content: "grow" }, thought(10));
    const grown = trimOldReasoning(messages, request(messages));
    expect(grown).toMatchObject({ stepped: true, cutBefore: 9, trimmed: 1 });
  });
});

describe("#1914 — the state: one cut point per conversation — the session id AND its first message", () => {
  /** One more human turn between two requests: the conversation is append-only. */
  function grow(messages: any[], i: number): void {
    messages.push({ role: "user", content: `question ${i}` });
    messages.push(thought(i));
  }

  const empties = (n: number): string[] => Array.from({ length: n }, () => "");
  const intact = (r: (string | undefined)[]): boolean =>
    r.every((x) => typeof x === "string" && x.length === 40);

  test("T1: a sub-agent under its parent's id is another conversation — its own cut, the parent's untouched", () => {
    const parent = history(20);
    trimOldReasoning(parent, request(parent));
    const parentBody = JSON.stringify(parent);

    // #317: the sub-agent sends the parent's session id. Its first user message
    // is its brief, so it is not the conversation that earned the parent's cut:
    // past the share it earns its own (5 assistants, keep 2).
    const subAgent = history(5);
    const outcome = trimOldReasoning(subAgent, request(subAgent, { conversation: "sub-agent" }));
    expect(outcome).toMatchObject({ stepped: true, cutBefore: 3, trimmed: 3 });
    expect(reasoning(subAgent).slice(0, 3)).toEqual(empties(3));
    expect(intact(reasoning(subAgent).slice(3))).toBe(true);

    // The parent's next request finds its cut where it was: no byte before the new turn moves.
    parent.push({ role: "user", content: "next" });
    const next = trimOldReasoning(parent, request(parent));
    expect(next).toMatchObject({ stepped: false, cutBefore: 18, trimmed: 0 });
    expect(JSON.stringify(parent.slice(0, 40))).toBe(parentBody);
    // 20 assistants, keep 2: the cut was 18 and it still is.
    expect(reasoning(parent).slice(0, 18)).toEqual(empties(18));
    expect(intact(reasoning(parent).slice(18, 20))).toBe(true);
  });

  test("T2: another session has its own cut point", () => {
    const a = history(10);
    // Long enough to read a's state if the session id were not half of the key.
    const b = history(12);
    trimOldReasoning(a, request(a));
    const outcome = trimOldReasoning(b, request(b, { sessionKey: "session-b" }));
    expect(outcome).toMatchObject({ stepped: true, cutBefore: 10 });
    expect(reasoning(a)[2]).toBe("");
    // b is cut at ITS point, 10 — not at a's 8: the message at ordinal 10 keeps its reasoning.
    expect(reasoning(b).slice(0, 10)).toEqual(empties(10));
    expect(reasoning(b)[10]).toBe(thought(10).reasoning_content);
  });

  test("T3: a compaction drops the stored cut — growing past the share again is a FIRST cut of the new conversation", () => {
    const before = history(40);
    trimOldReasoning(before, request(before)); // 38 cut, at 80 messages
    // The client compacts: far fewer messages, far fewer tokens.
    const compacted = history(3);
    expect(trimOldReasoning(compacted, request(compacted, { estimate: 1 })).trimmed).toBe(0);
    expect(intact(reasoning(compacted))).toBe(true);
    // It grows back PAST the share while still shorter than the old conversation
    // was at its cut (80 messages). The old point is not this conversation's,
    // and its length is no measure of this one: the new conversation is cut at
    // once, at its own point (12 assistants, keep 2).
    const regrown = history(12);
    const second = trimOldReasoning(regrown, request(regrown));
    expect(second).toMatchObject({ stepped: true, cutBefore: 10, trimmed: 10 });
    expect(reasoning(regrown).slice(0, 10)).toEqual(empties(10));
    expect(intact(reasoning(regrown).slice(10))).toBe(true);

    // The same compaction landing still PAST the share — nothing but the
    // message count then says the conversation was rewritten — drops the cut
    // too: the new conversation's cut is a FIRST one (12 assistants, keep 2).
    const older = history(40);
    trimOldReasoning(older, request(older, { sessionKey: "session-b" }));
    const stillPast = history(12);
    expect(
      trimOldReasoning(stillPast, request(stillPast, { sessionKey: "session-b" }))
    ).toMatchObject({ stepped: true, cutBefore: 10 });
  });

  test("T3b: the conversation that earned the cut, back under the share, loses that cut", () => {
    const before = history(40);
    trimOldReasoning(before, request(before));
    // Grown (90 messages) but under the share: served whole, and the stored
    // point is not held for a conversation that is no longer past the share.
    const regrown = history(45);
    expect(trimOldReasoning(regrown, request(regrown, { estimate: BELOW })).trimmed).toBe(0);
    expect(intact(reasoning(regrown))).toBe(true);
    // Crossing the share is then a FIRST cut: immediate, at its own point.
    regrown.push({ role: "user", content: "next" });
    const outcome = trimOldReasoning(regrown, request(regrown));
    expect(outcome).toMatchObject({ stepped: true, cutBefore: 43, trimmed: 43 });
  });

  test("T3c: a compaction that lands still PAST the share is one all the same — cut once, then left alone", () => {
    const before = history(40);
    trimOldReasoning(before, request(before)); // 38 cut, at 80 messages
    // Compacted, but not under the share: nothing but the message count says
    // that the conversation was rewritten.
    const compacted = history(12);
    const second = trimOldReasoning(compacted, request(compacted));
    expect(second).toMatchObject({ stepped: true, cutBefore: 10 });
    // It grows: its prefix does not move again before the dwell — neither the
    // old conversation's point (38) nor its dwell is this one's.
    let previous = JSON.stringify(compacted.map((m) => m.reasoning_content));
    for (let i = 12; i < 17; i++) {
      grow(compacted, i);
      trimOldReasoning(compacted, request(compacted));
      const now = JSON.stringify(compacted.slice(0, -2).map((m) => m.reasoning_content));
      expect(now, `request ${i}`).toBe(previous);
      previous = JSON.stringify(compacted.map((m) => m.reasoning_content));
    }
  });

  test("T6 (AC2): a sub-agent with MORE messages than the parent's cut never reads or writes that cut", () => {
    const parent = history(20);
    trimOldReasoning(parent, request(parent)); // 18 cut, at 40 messages
    const parentBody = JSON.stringify(parent);

    // Same session id as the parent, more messages than it had at its cut.
    const subAgent = history(30);
    const own = trimOldReasoning(subAgent, request(subAgent, { conversation: "sub-agent" }));
    expect(own).toMatchObject({ stepped: true, cutBefore: 28 });
    expect(reasoning(subAgent).slice(0, 28)).toEqual(empties(28));
    expect(intact(reasoning(subAgent).slice(28))).toBe(true);

    // The parent again: no byte before its new turn moved, and its cut is where it was.
    parent.push({ role: "user", content: "next" });
    const next = trimOldReasoning(parent, request(parent));
    expect(JSON.stringify(parent.slice(0, 40))).toBe(parentBody);
    expect(next).toMatchObject({ stepped: false, cutBefore: 18, trimmed: 0 });
    expect(intact(reasoning(parent).slice(18, 20))).toBe(true);
  });

  test("T7: a step of the sub-agent is not the parent's — each keeps its own point and its own dwell", () => {
    const parent = history(20);
    trimOldReasoning(parent, request(parent)); // parent: 18
    const subAgent = history(30);
    trimOldReasoning(subAgent, request(subAgent, { conversation: "sub-agent" })); // sub-agent: 28

    // The sub-agent runs ten requests ahead and takes a step of its own.
    let ahead = { stepped: false, cutBefore: 0 };
    for (let i = 30; i < 40; i++) {
      grow(subAgent, i);
      ahead = trimOldReasoning(subAgent, request(subAgent, { conversation: "sub-agent" }));
    }
    expect(ahead).toMatchObject({ stepped: true, cutBefore: 38 });
    expect(reasoning(subAgent).slice(0, 38)).toEqual(empties(38));

    // The parent's very next request still carries ITS point (18, not 28 or
    // 38) and owes the dwell of its own first cut: no step on its 2nd request.
    grow(parent, 20);
    const next = trimOldReasoning(parent, request(parent));
    expect(next).toMatchObject({ stepped: false, cutBefore: 18 });
    expect(intact(reasoning(parent).slice(18, 21))).toBe(true);
  });

  test("T4: the keep window holds against an older, larger cut point", () => {
    const before = history(40);
    trimOldReasoning(before, request(before, { config: { share: 0.7, keep: 2 } }));
    // Same id, at least as many messages as the cut conversation had (80),
    // but only 5 assistants: the last 2 stay.
    const five: any[] = [];
    for (let i = 0; i < 71; i++) five.push({ role: "user", content: `filler ${i}` });
    five.push(...history(5));
    const outcome = trimOldReasoning(five, request(five));
    expect(outcome.cutBefore).toBe(3);
    expect(reasoning(five).slice(0, 3)).toEqual(["", "", ""]);
    expect(
      reasoning(five)
        .slice(3)
        .every((r) => r?.length === 40)
    ).toBe(true);
  });

  test("T5: bounded — many sessions never throw, and the oldest only loses a step", () => {
    const first = history(10);
    trimOldReasoning(first, request(first));
    for (let s = 0; s < 300; s++) {
      const other = history(6);
      trimOldReasoning(other, request(other, { sessionKey: `session-${s}` }));
    }
    // The client sends its history again, reasoning included; only the cut
    // point was forgotten (evicted).
    const again = history(10);
    again.push({ role: "user", content: "next" });
    const outcome = trimOldReasoning(again, request(again));
    // Evicted or not, the body never regains a cut reasoning: the new cut is
    // the whole point again — a superset of the 8 the conversation had.
    expect(outcome.stepped).toBe(true);
    expect(outcome.cutBefore).toBeGreaterThanOrEqual(8);
    expect(reasoning(again).slice(0, 8)).toEqual(Array.from({ length: 8 }, () => ""));
  });
});

describe("#1914 — the conversation digest: the first user message, and nothing later", () => {
  const first = (content: unknown): any => ({ role: "user", content });

  test("D1: the same text is one conversation, sent as a string or in text blocks", () => {
    const asString = anthropicConversationDigest([first("hello"), thought(0)]);
    const asBlocks = anthropicConversationDigest([
      first([{ type: "text", text: "hello" }]),
      thought(0),
    ]);
    expect(asString).toMatch(/^[0-9a-f]{16}$/);
    expect(asBlocks).toBe(asString);
    // Two text blocks are read in their order: another message, another conversation.
    const two = anthropicConversationDigest([
      first([
        { type: "text", text: "hello" },
        { type: "text", text: "<system-reminder>context</system-reminder>" },
      ]),
    ]);
    expect(two).not.toBe(asString);
  });

  test("D2: the turns after the opening leave it unchanged; another opening is another conversation", () => {
    const opening = anthropicConversationDigest([{ role: "user", content: "fix the bug" }]);
    // Thirty turns appended: still the same conversation.
    const grown = [{ role: "user", content: "fix the bug" }, ...history(30)];
    expect(anthropicConversationDigest(grown)).toBe(opening);
    // A sub-agent's brief, a compaction's summary: each opens another conversation.
    expect(
      anthropicConversationDigest([{ role: "user", content: "a sub-agent's brief" }])
    ).not.toBe(opening);
    const compacted = [
      { role: "user", content: "This session is being continued from a previous conversation…" },
      ...history(3),
    ];
    expect(anthropicConversationDigest(compacted)).not.toBe(opening);
  });

  test("D3: an image or a tool result beside the text is not hashed — only that it is there", () => {
    const text = [{ type: "text", text: "look at this" }];
    const withImage = (pixels: string): any => ({
      role: "user",
      content: [
        { type: "image", source: { type: "base64", media_type: "image/png", data: pixels } },
        ...text,
      ],
    });
    const a = anthropicConversationDigest([withImage("A".repeat(100_000))]);
    const b = anthropicConversationDigest([withImage("B".repeat(100_000))]);
    // The bytes of an image are never read, so their size is never a cost.
    expect(a).toBe(b);
    // Its presence is: a message with an image is not the text alone.
    expect(a).not.toBe(anthropicConversationDigest([first(text)]));
    const tool = anthropicConversationDigest([
      first([{ type: "tool_result", tool_use_id: "t", content: "a result" }, ...text]),
    ]);
    expect(tool).not.toBe(anthropicConversationDigest([first(text)]));
    expect(tool).not.toBe(a);
  });

  test("D4: no user message, or not a message list → null; an odd shape never throws", () => {
    for (const incoming of [
      undefined,
      null,
      "x",
      7,
      {},
      { messages: [] },
      [],
      [{ role: "assistant", content: "hi" }],
      [{ role: "system", content: "x" }],
      [null, 3],
    ]) {
      expect(anthropicConversationDigest(incoming), String(incoming)).toBeNull();
    }
    // A user message without content, or with blocks of no known shape, is
    // still a conversation.
    expect(anthropicConversationDigest([{ role: "user" }, null])).toMatch(/^[0-9a-f]{16}$/);
    expect(
      anthropicConversationDigest([{ role: "user", content: [null, 3, { type: "image" }] }])
    ).toMatch(/^[0-9a-f]{16}$/);
  });
});

describe("#1877 — the line (AC7)", () => {
  test("G1: one line names the session, the tokens before and the characters removed", () => {
    const messages = history(10);
    const r = request(messages, { estimate: 912_345, window: 1_000_000 });
    const outcome = trimOldReasoning(messages, r);
    const line = reasoningTrimLine(r, "glm@glm-5.3-flash", outcome);
    expect(line.startsWith("[ReasoningTrim] ")).toBe(true);
    expect(line).toContain("session=session-a");
    expect(line).toContain("estTokensBefore=912345");
    expect(line).toContain("window=1000000");
    expect(line).toContain("removedChars=320");
    expect(line).toContain("messages=8");
    expect(line).toContain("model=glm@glm-5.3-flash");
    // No reasoning text, no request content in an operational line.
    expect(line).not.toContain("reasoning 0");
  });
});

describe("#1955 — the scope: which sessions the trim applies to", () => {
  test("S1: unset, empty or blank = no scope — the gate keeps its old, process-wide behavior", () => {
    // The empty string is what compose injects for an unset name (#310), so
    // "empty" must never mean "nobody".
    for (const raw of [undefined, null, "", "   ", " \t "]) {
      expect(parseReasoningTrimSessions(raw), JSON.stringify(raw)).toBeNull();
      expect(reasoningTrimSessionInScope("any-session", parseReasoningTrimSessions(raw))).toBe(
        true
      );
    }
  });

  test("S2: a list names exactly its ids — no glob, no substring, no case folding", () => {
    expect(parseReasoningTrimSessions("trial-a")).toEqual(["trial-a"]);
    expect(parseReasoningTrimSessions(" one , two ,three ")).toEqual(["one", "two", "three"]);
    const scope = parseReasoningTrimSessions("trial-a,trial-b");
    expect(reasoningTrimSessionInScope("trial-a", scope)).toBe(true);
    expect(reasoningTrimSessionInScope("trial-b", scope)).toBe(true);
    expect(reasoningTrimSessionInScope("student-b", scope)).toBe(false);
    expect(reasoningTrimSessionInScope("trial", scope)).toBe(false); // not a prefix
    expect(reasoningTrimSessionInScope("trial-a-longer", scope)).toBe(false); // not a glob
    expect(reasoningTrimSessionInScope("TRIAL-A", scope)).toBe(false); // ids are case-sensitive
    expect(reasoningTrimSessionInScope(" trial-a", scope)).toBe(false); // the id is not cleaned
  });

  test("S2b: an entry that is spaces only names nobody — an unattributed request stays untouched", () => {
    // "a,,b": an empty id is not an id; " , " is a list of nothing, so it
    // selects nothing — unlike the blank string, which is "no scope at all".
    const scope = parseReasoningTrimSessions("a, ,b");
    expect(scope).toEqual(["a", "b"]);
    expect(reasoningTrimSessionInScope("", scope)).toBe(false);
    expect(reasoningTrimSessionInScope(" ", scope)).toBe(false);
    expect(parseReasoningTrimSessions(" , ")).toEqual([]);
    expect(reasoningTrimSessionInScope("trial-a", parseReasoningTrimSessions(" , "))).toBe(false);
  });

  test("S2c: the comparison is the WHOLE id — a shared prefix never selects", () => {
    const scope = parseReasoningTrimSessions("abcdefgh-one");
    expect(reasoningTrimSessionInScope("abcdefgh-two", scope)).toBe(false);
    expect(reasoningTrimSessionInScope("abcdefgh", scope)).toBe(false);
    expect(reasoningTrimSessionInScope("abcdefgh-one", scope)).toBe(true);
    expect(reasoningTrimSessionInScope("abcdefgh-one-more", scope)).toBe(false);
  });

  test("S3: with a scope, a request without a session id is never trimmed", () => {
    const scope = parseReasoningTrimSessions("trial-a");
    expect(reasoningTrimSessionInScope(null, scope)).toBe(false);
    expect(reasoningTrimSessionInScope(undefined, scope)).toBe(false);
    expect(reasoningTrimSessionInScope("", scope)).toBe(false);
  });

  test("S4: read per request — a flip of the env is read at the next call, without a restart", () => {
    delete process.env[REASONING_TRIM_SESSIONS_ENV];
    expect(readReasoningTrimSessions()).toBeNull();
    process.env[REASONING_TRIM_SESSIONS_ENV] = "trial-a";
    expect(readReasoningTrimSessions()).toEqual(["trial-a"]);
    process.env[REASONING_TRIM_SESSIONS_ENV] = "trial-a, trial-b";
    expect(readReasoningTrimSessions()).toEqual(["trial-a", "trial-b"]);
    process.env[REASONING_TRIM_SESSIONS_ENV] = "";
    expect(readReasoningTrimSessions()).toBeNull();
    delete process.env[REASONING_TRIM_SESSIONS_ENV];
    expect(readReasoningTrimSessions()).toBeNull();
  });
});
