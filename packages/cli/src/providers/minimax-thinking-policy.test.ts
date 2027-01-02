/**
 * `CLAUDISH_MINIMAX_THINKING` — the reader (#641 D4, ported from `main`).
 *
 * One parser, two readers: the wire (step 5w) for every catalog connection, and
 * the MiniMax dialect for what the wire does not own (the response filter, and
 * the whole request of a composition with no known wire). This file pins the
 * PARSER: what each written value means, and what an unrecognized value means.
 *
 * `main`'s values, verbatim:
 *   passthrough (the default) · disabled · forced[:<n>] · effort:<level> ·
 *   default:<level>
 * with `off`/`false` for `disabled` and `enabled`/`on`/`true` for `forced`.
 * `client` and `default` (bare) mean passthrough; `forced:0` is not a budget,
 * so it is unrecognized.
 */

import { describe, expect, test } from "bun:test";
import {
  MINIMAX_EFFORT_LEVELS,
  minimaxTakesEffortKnob,
  minimaxThinkingLabel,
  readMiniMaxThinkingPolicy,
} from "./minimax-thinking-policy.js";

const env = (value?: string): Record<string, string | undefined> =>
  value === undefined ? {} : { CLAUDISH_MINIMAX_THINKING: value };

describe("the values main writes", () => {
  test("unset, empty and the passthrough spellings decide nothing", () => {
    for (const value of [undefined, "", "passthrough", "client", "default", "PASSTHROUGH", "  "]) {
      const read = readMiniMaxThinkingPolicy(env(value));
      expect(read.policy.kind, String(value)).toBe("passthrough");
      expect(read.unrecognized, String(value)).toBeNull();
    }
  });

  test("the off spellings are `disabled`", () => {
    for (const value of ["disabled", "off", "false", "DISABLED"]) {
      expect(readMiniMaxThinkingPolicy(env(value)).policy.kind, value).toBe("disabled");
    }
  });

  test("the on spellings are `forced`, with the number when one is written", () => {
    expect(readMiniMaxThinkingPolicy(env("forced")).policy).toEqual({
      kind: "forced",
      budget: null,
    });
    expect(readMiniMaxThinkingPolicy(env("forced:8000")).policy).toEqual({
      kind: "forced",
      budget: 8000,
    });
    for (const value of ["enabled", "on", "true"]) {
      expect(readMiniMaxThinkingPolicy(env(value)).policy.kind, value).toBe("forced");
    }
  });

  test("the depth knob is `effort`, and `default` only fills an absent one", () => {
    for (const level of MINIMAX_EFFORT_LEVELS) {
      expect(readMiniMaxThinkingPolicy(env(`effort:${level}`)).policy).toEqual({
        kind: "effort",
        level,
      });
      expect(readMiniMaxThinkingPolicy(env(`default:${level}`)).policy).toEqual({
        kind: "default-effort",
        level,
      });
    }
  });
});

describe("a value nobody recognises", () => {
  test("it means passthrough, and it comes back as written", () => {
    for (const value of ["bogus", "effort:extreme", "default:bogus", "forced:0", "forced:abc"]) {
      const read = readMiniMaxThinkingPolicy(env(value));
      expect(read.policy.kind, value).toBe("passthrough");
      expect(read.unrecognized, value).toBe(value);
    }
  });

  test("a budget of zero is not a budget", () => {
    expect(readMiniMaxThinkingPolicy(env("forced:0")).unrecognized).toBe("forced:0");
  });
});

describe("the label a log line names the value by", () => {
  test("it is the value as written", () => {
    expect(minimaxThinkingLabel({ kind: "passthrough" })).toBe("passthrough");
    expect(minimaxThinkingLabel({ kind: "disabled" })).toBe("disabled");
    expect(minimaxThinkingLabel({ kind: "forced", budget: null })).toBe("forced");
    expect(minimaxThinkingLabel({ kind: "forced", budget: 8000 })).toBe("forced:8000");
    expect(minimaxThinkingLabel({ kind: "effort", level: "medium" })).toBe("effort:medium");
    expect(minimaxThinkingLabel({ kind: "default-effort", level: "high" })).toBe("default:high");
  });
});

describe("the model the depth knob is documented for", () => {
  test("M3.1-Flash takes it; M3 does not", () => {
    expect(minimaxTakesEffortKnob("MiniMax-M3.1-Flash")).toBe(true);
    expect(minimaxTakesEffortKnob("minimax-m3.1-flash")).toBe(true);
    expect(minimaxTakesEffortKnob("MiniMax-M3")).toBe(false);
    expect(minimaxTakesEffortKnob(undefined)).toBe(false);
  });
});
