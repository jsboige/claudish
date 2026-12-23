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
 */

import { afterEach, describe, expect, test } from "bun:test";
import {
  DEFAULT_REASONING_TRIM_MODELS,
  MIN_REQUESTS_BETWEEN_CUTS,
  REASONING_TRIM_ENV,
  REASONING_TRIM_MODELS_ENV,
  type ReasoningTrimConfig,
  type ReasoningTrimRequest,
  anthropicHumanBoundary,
  parseReasoningTrim,
  readReasoningTrimConfig,
  readReasoningTrimPatterns,
  reasoningTrimAppliesTo,
  reasoningTrimLine,
  reasoningTrimNever,
  reasoningTrimPatterns,
  resetOldReasoningTrimForTests,
  trimOldReasoning,
} from "./old-reasoning-trim.js";

const savedGate = process.env[REASONING_TRIM_ENV];
const savedList = process.env[REASONING_TRIM_MODELS_ENV];

afterEach(() => {
  if (savedGate === undefined) delete process.env[REASONING_TRIM_ENV];
  else process.env[REASONING_TRIM_ENV] = savedGate;
  if (savedList === undefined) delete process.env[REASONING_TRIM_MODELS_ENV];
  else process.env[REASONING_TRIM_MODELS_ENV] = savedList;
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

describe("#1877 — the state: keyed by session, deaf to other conversations under the same id", () => {
  test("T1: a shorter conversation under the same id (a sub-agent, #317) is left untouched and changes nothing", () => {
    const parent = history(20);
    trimOldReasoning(parent, request(parent));
    const parentBody = JSON.stringify(parent);

    const subAgent = history(5);
    const outcome = trimOldReasoning(subAgent, request(subAgent));
    expect(outcome.trimmed).toBe(0);
    expect(reasoning(subAgent).every((r) => r?.length === 40)).toBe(true);

    // The parent's next request finds its cut where it was: no byte before the new turn moves.
    parent.push({ role: "user", content: "next" });
    const next = trimOldReasoning(parent, request(parent));
    expect(next.stepped).toBe(false);
    expect(JSON.stringify(parent.slice(0, 40))).toBe(parentBody);
    // 20 assistants, keep 2: the cut was 18 and it still is.
    expect(reasoning(parent).slice(0, 18)).toEqual(Array.from({ length: 18 }, () => ""));
    expect(
      reasoning(parent)
        .slice(18, 20)
        .every((r) => r?.length === 40)
    ).toBe(true);
  });

  test("T2: another session has its own cut point", () => {
    const a = history(10);
    const b = history(4);
    trimOldReasoning(a, request(a));
    const outcome = trimOldReasoning(b, request(b, { sessionKey: "session-b" }));
    expect(outcome.stepped).toBe(true);
    expect(outcome.cutBefore).toBe(2);
    expect(reasoning(a)[2]).toBe("");
    expect(reasoning(b)[2]).toBe(thought(2).reasoning_content);
  });

  test("T3: a compacted conversation loses the cut once it is under the share again", () => {
    const before = history(40);
    trimOldReasoning(before, request(before));
    // The client compacts: far fewer messages, far fewer tokens.
    const compacted = history(3);
    expect(trimOldReasoning(compacted, request(compacted, { estimate: 1 })).trimmed).toBe(0);
    // It grows back past the old message count while still under the share:
    // the old cut is not this conversation's any more.
    const regrown = history(45);
    trimOldReasoning(regrown, request(regrown, { estimate: BELOW }));
    expect(reasoning(regrown).every((r) => r?.length === 40)).toBe(true);
    // Crossing the share is then a FIRST cut: immediate, at its own point.
    regrown.push({ role: "user", content: "next" });
    const outcome = trimOldReasoning(regrown, request(regrown));
    expect(outcome).toMatchObject({ stepped: true, cutBefore: 43, trimmed: 43 });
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
