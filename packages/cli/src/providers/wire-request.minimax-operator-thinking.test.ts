/**
 * Step 5w under `CLAUDISH_MINIMAX_THINKING` (#641 D4): `shapeRequestFromWire`
 * spelling the decision `operatorThinkingFor` built, on MiniMax's own wires.
 *
 * The wires below copy the shapes the catalog publishes for MiniMax
 * (generation of 2026-11-30, read from the seat's catalog cache):
 *
 * - M3.1-Flash on the Coding Plan (Messages API): `adaptive` as its enable, NO
 *   `disable` (`not_applicable` — the model cannot think less than adaptive,
 *   #585), and a depth ladder on `/output_config/effort` (low..max, `max` when
 *   omitted);
 * - M3.1-Flash on MiniMax's own API (Chat Completions): the same enable, no
 *   `disable`, and the ladder on `/reasoning_effort`;
 * - M3 on the Coding Plan (Messages API): `enabled` + `budget_tokens` as its
 *   enable, `disabled` as its `disable`, no ladder.
 *
 * What the connection publishes is written by the wire; what the catalog
 * leaves unpublished is tried as a borrowed field, and only on the vendor's own
 * host.
 */

import { describe, expect, test } from "bun:test";
import type { KnownWire, WireApi, WireReasoning } from "./connection-wire.js";
import type { OperatorThinking } from "./operator-thinking.js";
import { type WireChoices, shapeRequestFromWire } from "./wire-request.js";

function wire(api: WireApi, reasoning: WireReasoning): KnownWire {
  return {
    status: "known",
    api,
    tokenParam:
      api === "responses"
        ? "max_output_tokens"
        : api === "gemini"
          ? { status: "unknown" }
          : "max_tokens",
    toolsWithReasoning: { status: "unknown" },
    // A copy: a row below narrows its ladder, and the shapes are shared.
    reasoning: structuredClone(reasoning),
    speed: { status: "not_applicable" },
    evidence: [],
  };
}

const LADDER_VALUES = { max: "max", xhigh: "xhigh", high: "high", medium: "medium", low: "low" };

/** M3.1-Flash on the Coding Plan: `adaptive` on, no off, a depth ladder. */
const FLASH_MESSAGES: WireReasoning = {
  status: "supported",
  enable: [{ path: "/thinking/type", value: "adaptive" }],
  disable: { status: "not_applicable" },
  effort: { path: "/output_config/effort", values: LADDER_VALUES, default: "max" },
  mode: { status: "not_applicable" },
};

/** M3.1-Flash on MiniMax's own API: same, the ladder on `/reasoning_effort`. */
const FLASH_CHAT: WireReasoning = {
  status: "supported",
  enable: [{ path: "/thinking/type", value: "adaptive" }],
  disable: { status: "not_applicable" },
  effort: { path: "/reasoning_effort", values: LADDER_VALUES, default: "max" },
  mode: { status: "not_applicable" },
};

/** M3 on the Coding Plan: `enabled` + a budget on, `disabled` off. */
const M3_MESSAGES: WireReasoning = {
  status: "supported",
  enable: [
    { path: "/thinking/type", value: "enabled" },
    { path: "/thinking/budget_tokens", value: 1024 },
  ],
  disable: [{ path: "/thinking/type", value: "disabled" }],
  effort: { status: "unknown" },
  mode: { status: "not_applicable" },
};

const base = {
  vendor: "minimax" as const,
  switchName: "CLAUDISH_MINIMAX_THINKING",
  unrecognized: null,
  why: undefined,
  unrecognizedMeans: "passthrough" as const,
};
const own = { vendorOwn: true };
const away = { vendorOwn: false };

const off = (vendorOwn = own): OperatorThinking => ({
  ...base,
  ...vendorOwn,
  kind: "off",
  label: "disabled",
});
const on = (vendorOwn = own): OperatorThinking => ({
  ...base,
  ...vendorOwn,
  kind: "on",
  label: "forced",
});
const effort = (level: string, vendorOwn = own): OperatorThinking => ({
  ...base,
  ...vendorOwn,
  kind: "effort",
  level: level as "low" | "medium" | "high" | "xhigh" | "max",
  label: `effort:${level}`,
});

function shape(
  w: KnownWire,
  operatorThinking: OperatorThinking | undefined,
  extra: WireChoices = {}
) {
  const choices: WireChoices = {
    maxTokens: 32000,
    ...extra,
    ...(operatorThinking
      ? {
          operatorThinking,
          reasoningOff: operatorThinking.kind === "off",
          effort: operatorThinking.kind === "effort" ? operatorThinking.level : undefined,
        }
      : {}),
  };
  const body: Record<string, unknown> = { model: "m", messages: [] };
  return { body, ...shapeRequestFromWire(body, w, choices) };
}

/** The same wire with its depth ladder unpublished for the model. */
function withoutLadder(w: KnownWire): KnownWire {
  if (w.reasoning.status === "supported") w.reasoning.effort = { status: "unknown" };
  return w;
}

const reasoningKeys = (body: Record<string, unknown>) =>
  Object.fromEntries(
    Object.entries(body).filter(([key]) => /think|reason|effort|budget|output_config/.test(key))
  );

describe("an off the model cannot take", () => {
  test("Flash: the wire's own answer — on, at the least published effort", () => {
    const out = shape(wire("anthropic-messages", FLASH_MESSAGES), off());
    expect(reasoningKeys(out.body)).toEqual({
      thinking: { type: "adaptive" },
      output_config: { effort: "low" },
    });
    expect(out.turnedOff).not.toBe(true);
    expect(out.turnedOn).toBe(true);
    expect(out.borrowed).toEqual([]);
    expect(out.notes.join("\n")).toContain(
      "reasoning cannot be turned off on this connection (disable not_applicable)"
    );
    expect(out.notes.join("\n")).toContain(
      "CLAUDISH_MINIMAX_THINKING=disabled: the catalog publishes no off for this model: the wire's answer stands, nothing is tried"
    );
  });

  test("M3, which takes an off: the published disable, written by the wire", () => {
    const out = shape(wire("anthropic-messages", M3_MESSAGES), off());
    expect(reasoningKeys(out.body)).toEqual({ thinking: { type: "disabled" } });
    expect(out.turnedOff).toBe(true);
    expect(out.borrowed).toEqual([]);
    expect(out.notes).toContain("CLAUDISH_MINIMAX_THINKING=disabled: reasoning off");
  });
});

describe("a depth", () => {
  test("it goes through the wire's published ladder", () => {
    const out = shape(wire("anthropic-messages", FLASH_MESSAGES), effort("medium"));
    expect(reasoningKeys(out.body)).toEqual({
      thinking: { type: "adaptive" },
      output_config: { effort: "medium" },
    });
    expect(out.sentEffort).toBe("medium");
    expect(out.borrowed).toEqual([]);
    expect(out.notes.join("\n")).toContain(
      "CLAUDISH_MINIMAX_THINKING=effort:medium: effort medium, by the wire's published ladder"
    );
  });

  test("the ladder of the Chat Completions API, on the same model", () => {
    const out = shape(wire("chat-completions", FLASH_CHAT), effort("high"));
    expect(reasoningKeys(out.body)).toEqual({
      thinking: { type: "adaptive" },
      reasoning_effort: "high",
    });
    expect(out.sentEffort).toBe("high");
  });

  test("no ladder published: the vendor's own knob is tried, borrowed", () => {
    const out = shape(withoutLadder(wire("anthropic-messages", FLASH_MESSAGES)), effort("medium"));
    expect(reasoningKeys(out.body)).toEqual({
      thinking: { type: "adaptive" },
      output_config: { effort: "medium" },
    });
    expect(out.borrowed).toEqual(["/output_config/effort"]);
    expect(out.notes.join("\n")).toContain(
      "CLAUDISH_MINIMAX_THINKING=effort:medium: output_config.effort medium (tried: not published by this connection's catalog wire)"
    );
  });

  test("not the vendor's own host: the knob is not tried, the wire's answer stands", () => {
    const out = shape(
      withoutLadder(wire("anthropic-messages", FLASH_MESSAGES)),
      effort("medium", away)
    );
    expect(out.borrowed).toEqual([]);
    expect(out.notes.join("\n")).toContain(
      "CLAUDISH_MINIMAX_THINKING=effort:medium: not the vendor's own API, so the depth knob is not tried; the wire's answer stands"
    );
  });
});

describe("an on", () => {
  test("the wire's own switch is the whole spelling", () => {
    const out = shape(wire("anthropic-messages", FLASH_MESSAGES), on());
    expect(reasoningKeys(out.body)).toEqual({
      thinking: { type: "adaptive" },
      output_config: { effort: "max" },
    });
    expect(out.turnedOn).toBe(true);
    expect(out.notes.join("\n")).toContain(
      "CLAUDISH_MINIMAX_THINKING=forced: reasoning on, by the wire's own switch"
    );
  });
});

describe("without the switch", () => {
  test("the wire follows the request", () => {
    const out = shape(wire("anthropic-messages", FLASH_MESSAGES), undefined);
    expect(reasoningKeys(out.body)).toEqual({
      thinking: { type: "adaptive" },
      output_config: { effort: "max" },
    });
    expect(out.borrowed).toEqual([]);
  });
});
