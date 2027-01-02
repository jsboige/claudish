/**
 * #2144 (v15 port) — the session memory, the kill switch, the `session8` reader
 * and the countable line of the replay strip (`codex-replay-strip.ts`).
 *
 * What the module must NOT do is pinned as much as what it does: remember a
 * request that names no session, grow without bound, forget the newest before
 * the oldest, or let a log line fail a request.
 */

import { afterEach, describe, expect, spyOn, test } from "bun:test";
import * as logger from "../../logger.js";
import {
  codexReplayStripEnabled,
  isCodexReplaySuspended,
  logCodexReplayStrip,
  resetCodexReplaySuspendForTests,
  session8Of,
  suspendCodexReplay,
} from "./codex-replay-strip.js";

const SWITCH = "CLAUDISH_CODEX_REPLAY_STRIP";
const SESSION = "beb0d91f-0aaa-4bbb-8ccc-ddddeeeeffff";

describe("#2144 — the kill switch, read per call", () => {
  test("unset, empty or any other value: on", () => {
    expect(codexReplayStripEnabled({})).toBe(true);
    expect(codexReplayStripEnabled({ [SWITCH]: "" })).toBe(true);
    expect(codexReplayStripEnabled({ [SWITCH]: "1" })).toBe(true);
    expect(codexReplayStripEnabled({ [SWITCH]: "no" })).toBe(true);
  });

  test("`0`, `false`, `off`: off — the whole of #2144 returns to #65", () => {
    for (const value of ["0", "false", "off"]) {
      expect(codexReplayStripEnabled({ [SWITCH]: value })).toBe(false);
    }
  });

  test("read per call: a flip between two requests is obeyed by the second", () => {
    const saved = process.env[SWITCH];
    try {
      delete process.env[SWITCH];
      const first = codexReplayStripEnabled();
      process.env[SWITCH] = "0";
      const second = codexReplayStripEnabled();
      expect([first, second]).toEqual([true, false]);
    } finally {
      if (saved === undefined) delete process.env[SWITCH];
      else process.env[SWITCH] = saved;
    }
  });
});

describe("#2144 — the session memory", () => {
  afterEach(() => resetCodexReplaySuspendForTests());

  test("nothing is remembered until a session is, and a missing key never is", () => {
    expect(isCodexReplaySuspended("session-a")).toBe(false);
    suspendCodexReplay(null);
    suspendCodexReplay(undefined);
    suspendCodexReplay("");
    for (const key of ["session-a", null, undefined, ""]) {
      expect(isCodexReplaySuspended(key)).toBe(false);
    }
  });

  test("a remembered session stays remembered for the life of the process", () => {
    suspendCodexReplay("session-a");
    expect(isCodexReplaySuspended("session-a")).toBe(true);
    suspendCodexReplay("session-b");
    expect(isCodexReplaySuspended("session-a")).toBe(true);
    expect(isCodexReplaySuspended("session-b")).toBe(true);
    expect(isCodexReplaySuspended("session-c")).toBe(false);
  });

  test("bounded: past 256 sessions the oldest leaves, and the newest stays", () => {
    for (let n = 0; n < 256; n++) suspendCodexReplay(`session-${n}`);
    expect(isCodexReplaySuspended("session-0")).toBe(true);
    expect(isCodexReplaySuspended("session-255")).toBe(true);

    suspendCodexReplay("session-256");
    expect(isCodexReplaySuspended("session-0")).toBe(false); // the oldest left
    expect(isCodexReplaySuspended("session-1")).toBe(true);
    expect(isCodexReplaySuspended("session-255")).toBe(true);
    expect(isCodexReplaySuspended("session-256")).toBe(true);
  });

  test("a session asked for again is the most recent one, not the oldest", () => {
    for (let n = 0; n < 256; n++) suspendCodexReplay(`session-${n}`);
    suspendCodexReplay("session-0"); // asked for again: refreshed, like the cache it sits beside
    suspendCodexReplay("session-256");
    expect(isCodexReplaySuspended("session-0")).toBe(true);
    expect(isCodexReplaySuspended("session-1")).toBe(false); // it is the oldest now
  });

  test("the test seam drops every session", () => {
    suspendCodexReplay("session-a");
    resetCodexReplaySuspendForTests();
    expect(isCodexReplaySuspended("session-a")).toBe(false);
  });
});

describe("#2144 — session8Of: the id the hub's tables count a session by", () => {
  const UID = JSON.stringify({
    device_id: "device-1",
    account_uuid: "account-1",
    session_id: SESSION,
  });

  test.each([
    [
      "a JSON string `user_id` (what Claude Code sends)",
      { metadata: { user_id: UID } },
      "beb0d91f",
    ],
    [
      "an OBJECT `user_id`",
      { metadata: { user_id: { session_id: "3395EBF6-1111-4222-8333-444444444444" } } },
      "3395ebf6",
    ],
  ])("%s → the first 8 hex digits", (_label, request, expected) => {
    expect(session8Of(request)).toBe(expected);
  });

  test.each([
    ["no request", null],
    ["undefined", undefined],
    ["no metadata", { messages: [] }],
    ["empty metadata", { metadata: {} }],
    ["no session_id in the JSON", { metadata: { user_id: '{"device_id":"d"}' } }],
    // The key is what names a session: a bare id is the memory's key (see
    // `extractSessionKey`), not an id the hub's tables count by.
    ["a bare session id, without the key", { metadata: { user_id: SESSION } }],
    ["a session_id that is not 8 hex digits", { metadata: { user_id: '{"session_id":"z"}' } }],
    ["a `user_id` that is a number", { metadata: { user_id: 7 } }],
    ["a `user_id` that is null", { metadata: { user_id: null } }],
    ["not an object", "request"],
  ])("%s → null, and never throws", (_label, request) => {
    expect(session8Of(request)).toBeNull();
  });

  test("a `user_id` that cannot be serialized (a cycle) → null, never a throw", () => {
    const cyclic: Record<string, unknown> = { session_id: SESSION };
    cyclic.self = cyclic;
    expect(session8Of({ metadata: { user_id: cyclic } })).toBeNull();
  });
});

describe("#2144 — the countable line", () => {
  test("one line per call, forced to the console: session, dropped, served, where, model, provider", () => {
    const calls: Array<[string, unknown]> = [];
    const logSpy = spyOn(logger, "log").mockImplementation((message: string, force?: boolean) => {
      calls.push([message, force]);
    });
    try {
      logCodexReplayStrip({
        session: "beb0d91f",
        dropped: 3,
        served: 1,
        where: "prestream",
        model: "gpt-6.1-sol",
        provider: "openai-codex",
      });
      logCodexReplayStrip({
        session: null,
        dropped: 3,
        served: null,
        where: "memory",
        model: "gpt-6.1-sol",
        provider: "openai-codex",
      });
    } finally {
      logSpy.mockRestore();
    }
    expect(calls).toEqual([
      [
        "[CodexReplayStrip] session=beb0d91f dropped=3 served=1 where=prestream model=gpt-6.1-sol provider=openai-codex",
        true,
      ],
      [
        "[CodexReplayStrip] session=- dropped=3 served=- where=memory model=gpt-6.1-sol provider=openai-codex",
        true,
      ],
    ]);
  });

  test("a logger that throws fails nothing: the line returns, and the next call logs again", () => {
    const boom = spyOn(logger, "log").mockImplementation(() => {
      throw new Error("logger down");
    });
    const fields = {
      session: null,
      dropped: 1,
      served: 0 as const,
      where: "instream" as const,
      model: "m",
      provider: "p",
    };
    try {
      expect(() => logCodexReplayStrip(fields)).not.toThrow();
    } finally {
      boom.mockRestore();
    }
    const lines: string[] = [];
    const fine = spyOn(logger, "log").mockImplementation((message: string) => {
      lines.push(message);
    });
    try {
      logCodexReplayStrip(fields);
    } finally {
      fine.mockRestore();
    }
    expect(lines).toEqual([
      "[CodexReplayStrip] session=- dropped=1 served=0 where=instream model=m provider=p",
    ]);
  });
});
