/**
 * #2144 — the stripped body, the session memory and the countable line.
 *
 * On the Codex lane the proxy replays each turn's encrypted reasoning (#1208);
 * since 29/12 OpenAI sometimes answers that replay with `invalid_prompt`, and
 * never stops: five sessions were refused on every shot, up to 32 h. Replayed
 * without those items the same five bodies were served, five out of five.
 *
 * These pin the three pure pieces of the fix — what leaves the body, which
 * sessions are remembered and for how long, and the line the hub counts by.
 * The route through a real `ComposedHandler` is pinned in
 * `handlers/composed-handler-codex-replay-strip.test.ts`.
 */

import { afterEach, describe, expect, test } from "bun:test";
import {
  countReplayedReasoningItems,
  stripReplayedReasoningItems,
} from "../../adapters/codex-api-format.js";
import {
  codexReplayStripEnabled,
  isCodexReplaySuspended,
  logCodexReplayStrip,
  resetCodexReplaySuspendForTests,
  suspendCodexReplay,
} from "./codex-replay-strip.js";

const SWITCH = "CLAUDISH_CODEX_REPLAY_STRIP";

const savedSwitch = process.env[SWITCH];
afterEach(() => {
  resetCodexReplaySuspendForTests();
  if (savedSwitch === undefined) delete process.env[SWITCH];
  else process.env[SWITCH] = savedSwitch;
});

async function captureStdout(run: () => void): Promise<string[]> {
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
    run();
    await Bun.sleep(200); // the first forceConsole write buffers longer than a fast call
  } finally {
    process.stdout.write = originalWrite;
    console.log = originalLog;
  }
  return lines;
}

const reasoning = (blob: string) => ({ type: "reasoning", summary: [], encrypted_content: blob });
const USER = {
  type: "message",
  role: "user",
  content: [{ type: "input_text", text: "read a.txt" }],
};
const ASSISTANT = {
  type: "message",
  role: "assistant",
  content: [{ type: "output_text", text: "" }],
};
const CALL = {
  type: "function_call",
  call_id: "call_1",
  name: "read_file",
  arguments: '{"path":"a.txt"}',
  status: "completed",
};
const OUTPUT = { type: "function_call_output", call_id: "call_1", output: "contents of a.txt" };

function payload(): Record<string, unknown> {
  return {
    model: "gpt-6.1-terra",
    store: false,
    include: ["reasoning.encrypted_content"],
    input: [USER, reasoning("blob-a"), CALL, OUTPUT, reasoning("blob-b"), ASSISTANT],
  };
}

describe("#2144 — stripReplayedReasoningItems", () => {
  test("removes every `reasoning` item that carries an encrypted_content, and nothing else, in order", () => {
    const { payload: stripped, removed } = stripReplayedReasoningItems(payload());
    expect(removed).toBe(2);
    expect((stripped as any).input).toEqual([USER, CALL, OUTPUT, ASSISTANT]);
    // `removed` is exactly what the REASONING marker's `replayed=` counts
    expect(removed).toBe(countReplayedReasoningItems(payload()));
    expect(countReplayedReasoningItems(stripped)).toBe(0);
  });

  test("the caller's payload is never mutated, and every other field rides along", () => {
    const original = payload();
    const snapshot = JSON.stringify(original);
    const { payload: stripped } = stripReplayedReasoningItems(original);
    expect(JSON.stringify(original)).toBe(snapshot);
    expect(stripped).not.toBe(original);
    expect(stripped).toMatchObject({ model: "gpt-6.1-terra", store: false });
    expect((stripped as any).include).toEqual(["reasoning.encrypted_content"]);
    // the items kept are the same objects: only the array is new
    expect((stripped as any).input[1]).toBe(CALL);
  });

  test("a `reasoning` item WITHOUT an encrypted_content is not replay material and stays", () => {
    const own = { type: "reasoning", id: "rs_1", summary: [{ type: "summary_text", text: "t" }] };
    const withOwn = { input: [USER, own, CALL] };
    const { payload: stripped, removed } = stripReplayedReasoningItems(withOwn);
    expect(removed).toBe(0);
    expect(stripped).toBe(withOwn);
  });

  test("an empty `encrypted_content` is not a blob: stays, counts for nothing", () => {
    const body = { input: [USER, reasoning(""), CALL] };
    const { payload: stripped, removed } = stripReplayedReasoningItems(body);
    expect(removed).toBe(0);
    expect(stripped).toBe(body);
    expect(countReplayedReasoningItems(body)).toBe(0);
  });

  test("NEGATIVE: a body with nothing to strip comes back as the SAME object", () => {
    const body = { input: [USER, CALL, OUTPUT] };
    const { payload: stripped, removed } = stripReplayedReasoningItems(body);
    expect(removed).toBe(0);
    expect(stripped).toBe(body);
  });

  test("NEGATIVE: not a Responses payload (Chat Completions, null, a bare value) — untouched", () => {
    const chat = { model: "m", messages: [{ role: "user", content: "hi" }] };
    for (const body of [chat, null, undefined, "x", 7, { input: "not-an-array" }, {}]) {
      const { payload: stripped, removed } = stripReplayedReasoningItems(body);
      expect(removed).toBe(0);
      expect(stripped).toBe(body);
      expect(countReplayedReasoningItems(body)).toBe(0);
    }
  });
});

describe("#2144 — the session memory", () => {
  test("nothing is remembered until a session is, and a missing key never is", () => {
    expect(isCodexReplaySuspended("s1")).toBe(false);
    suspendCodexReplay(null);
    suspendCodexReplay(undefined);
    suspendCodexReplay("");
    expect(isCodexReplaySuspended(null)).toBe(false);
    expect(isCodexReplaySuspended(undefined)).toBe(false);
    expect(isCodexReplaySuspended("")).toBe(false);
  });

  test("a remembered session stays remembered for the life of the process", () => {
    suspendCodexReplay("s1");
    expect(isCodexReplaySuspended("s1")).toBe(true);
    expect(isCodexReplaySuspended("s2")).toBe(false);
  });

  test("bounded: past 256 sessions the oldest leaves, and the newest stays", () => {
    for (let i = 0; i < 256; i++) suspendCodexReplay(`s${i}`);
    expect(isCodexReplaySuspended("s0")).toBe(true);
    suspendCodexReplay("s256");
    expect(isCodexReplaySuspended("s0"), "the oldest entry leaves first").toBe(false);
    expect(isCodexReplaySuspended("s1")).toBe(true);
    expect(isCodexReplaySuspended("s256")).toBe(true);
  });

  test("a session asked for again is the most recent one, not the oldest", () => {
    for (let i = 0; i < 256; i++) suspendCodexReplay(`s${i}`);
    suspendCodexReplay("s0"); // its stripped re-issue was served again
    suspendCodexReplay("s256");
    expect(isCodexReplaySuspended("s0")).toBe(true);
    expect(isCodexReplaySuspended("s1"), "s1 is now the oldest").toBe(false);
  });

  test("the test seam drops every session", () => {
    suspendCodexReplay("s1");
    resetCodexReplaySuspendForTests();
    expect(isCodexReplaySuspended("s1")).toBe(false);
  });
});

describe("#2144 — the kill switch, read per call", () => {
  test("unset, empty or any other value: on", () => {
    expect(codexReplayStripEnabled({})).toBe(true);
    expect(codexReplayStripEnabled({ [SWITCH]: "" })).toBe(true);
    expect(codexReplayStripEnabled({ [SWITCH]: "1" })).toBe(true);
  });

  test("`0`, `false`, `off`: off — the whole of #2144 returns to #65", () => {
    for (const value of ["0", "false", "off"]) {
      expect(codexReplayStripEnabled({ [SWITCH]: value }), value).toBe(false);
    }
  });
});

describe("#2144 — the countable line", () => {
  test("one line per call: session, dropped, served, where, model, provider", async () => {
    const lines = await captureStdout(() => {
      logCodexReplayStrip({
        session: "beb0d91f",
        dropped: 25,
        served: 1,
        where: "prestream",
        model: "gpt-6.1-terra",
        provider: "cx",
      });
      logCodexReplayStrip({
        session: "beb0d91f",
        dropped: 25,
        served: 0,
        where: "instream",
        model: "gpt-6.1-terra",
        provider: "cx",
      });
      logCodexReplayStrip({
        session: null,
        dropped: 3,
        served: null,
        where: "memory",
        model: "gpt-6.1-terra",
        provider: "cx",
      });
    });
    const strip = lines.filter((l) => l.includes("[CodexReplayStrip]"));
    expect(strip).toHaveLength(3);
    expect(strip[0]).toContain(
      "[CodexReplayStrip] session=beb0d91f dropped=25 served=1 where=prestream model=gpt-6.1-terra provider=cx"
    );
    expect(strip[1]).toContain(
      "[CodexReplayStrip] session=beb0d91f dropped=25 served=0 where=instream model=gpt-6.1-terra provider=cx"
    );
    // without a session id, and before its request left: `-`, never a guess
    expect(strip[2]).toContain(
      "[CodexReplayStrip] session=- dropped=3 served=- where=memory model=gpt-6.1-terra provider=cx"
    );
  });
});
