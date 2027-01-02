/**
 * Step 5w under an operator's thinking switch (#641 D4,
 * `CLAUDISH_QWEN_THINKING`): `shapeRequestFromWire` spelling the decision that
 * `operatorThinkingFor` built.
 *
 * What the connection publishes is written by the wire, as for any request.
 * Only what the catalog leaves unpublished for the model is written by the
 * switch itself, only on the vendor's own host, and always as a BORROWED
 * pointer — the existing try-in-turn: a 400 that names it resends without it.
 *
 * The wires below copy shapes the catalog publishes for Qwen (generation of
 * 2026-12-02): the Token Plan's on/off toggle with no depth ladder, the
 * Responses API's depth ladder with the toggle left unknown, an OpenRouter
 * connection, and a Messages API connection that publishes nothing.
 */

import { describe, expect, test } from "bun:test";
import type { KnownWire, WireApi, WireReasoning } from "./connection-wire.js";
import type { OperatorThinking } from "./operator-thinking.js";
import {
  type WireChoices,
  effortNameForBudgetTokens,
  recoverBorrowedWireFields,
  shapeRequestFromWire,
} from "./wire-request.js";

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
    reasoning,
    speed: { status: "not_applicable" },
    evidence: [],
  };
}

const TOGGLE: WireReasoning = {
  status: "supported",
  // qwen3.7-plus and qwen3.8-max on the Token Plan.
  enable: [{ path: "/enable_thinking", value: true }],
  disable: [{ path: "/enable_thinking", value: false }],
  effort: { status: "unknown" },
  mode: { status: "unknown" },
};
/** qwen3.8-max on DashScope's Responses API: a ladder, no published toggle. */
const LADDER: WireReasoning = {
  status: "supported",
  enable: { status: "unknown" },
  disable: { status: "unknown" },
  effort: {
    path: "/reasoning/effort",
    values: { xhigh: "xhigh", medium: "medium", low: "low" },
    default: "xhigh",
  },
  mode: { status: "unknown" },
};
/** qwen3.7-plus on OpenRouter: its own on switch, no off switch, no ladder. */
const GATEWAY: WireReasoning = {
  status: "supported",
  enable: [{ path: "/reasoning/enabled", value: true }],
  disable: { status: "unknown" },
  effort: { status: "not_applicable" },
  mode: { status: "unknown" },
};
/** qwen3.8-max on OpenCode Go's Messages API: `adaptive` to turn on. */
const MESSAGES: WireReasoning = {
  status: "supported",
  enable: [{ path: "/thinking/type", value: "adaptive" }],
  disable: [{ path: "/thinking/type", value: "disabled" }],
  effort: { status: "unknown" },
  mode: { status: "unknown" },
};
/** Most Qwen connections: the catalog publishes no reasoning encoding. */
const NOTHING: WireReasoning = { status: "unknown" };

const base = {
  vendor: "qwen" as const,
  switchName: "CLAUDISH_QWEN_THINKING",
  unrecognized: null,
  unrecognizedMeans: "disabled" as const,
  why: undefined,
};
const own = { vendorOwn: true };
const away = { vendorOwn: false };
const off = (vendorOwn = own): OperatorThinking => ({
  ...base,
  ...vendorOwn,
  kind: "off",
  label: "disabled",
});
const budget = (n = 4096, vendorOwn = own): OperatorThinking => ({
  ...base,
  ...vendorOwn,
  kind: "budget",
  budget: n,
  label: `budget:${n}`,
});

function shape(
  w: KnownWire,
  operatorThinking: OperatorThinking | undefined,
  extra: WireChoices = {}
) {
  // What `ComposedHandler` hands the wire for this switch: the operator's
  // decision stands in for the request's own ask.
  const choices: WireChoices = {
    maxTokens: 32000,
    ...extra,
    ...(operatorThinking
      ? {
          operatorThinking,
          reasoningOff: operatorThinking.kind === "off",
          effort:
            operatorThinking.kind === "budget" && !operatorThinking.vendorOwn
              ? effortNameForBudgetTokens(operatorThinking.budget)
              : undefined,
        }
      : {}),
  };
  const body: Record<string, unknown> = { model: "m", messages: [] };
  return { body, ...shapeRequestFromWire(body, w, choices) };
}
const reasoningKeys = (body: Record<string, unknown>) =>
  Object.fromEntries(
    Object.entries(body).filter(([key]) => /think|reason|effort|budget/.test(key))
  );

describe("off", () => {
  test("a published toggle is the wire's own write: nothing borrowed", () => {
    const out = shape(wire("chat-completions", TOGGLE), off());
    expect(reasoningKeys(out.body)).toEqual({ enable_thinking: false });
    expect(out.borrowed).toEqual([]);
    expect(out.turnedOff).toBe(true);
    expect(out.notes).toContain("CLAUDISH_QWEN_THINKING=disabled: reasoning off");
  });

  test("nothing published, the vendor's own host: the vendor's switch is tried, borrowed", () => {
    for (const api of ["chat-completions", "responses"] as const) {
      const out = shape(wire(api, NOTHING), off());
      expect(reasoningKeys(out.body), api).toEqual({ enable_thinking: false });
      expect(out.borrowed, api).toEqual(["/enable_thinking"]);
      expect(out.notes.join("\n"), api).toContain(
        "CLAUDISH_QWEN_THINKING=disabled: enable_thinking: false (tried: not published by this connection's catalog wire)"
      );
    }
  });

  test("a ladder the wire cannot turn off: no least effort beside the tried switch", () => {
    // Without the switch the wire answers "cannot be turned off" with `low`.
    const plain = shape(wire("responses", LADDER), undefined, { reasoningOff: true });
    expect(reasoningKeys(plain.body)).toEqual({ reasoning: { effort: "low" } });

    const out = shape(wire("responses", LADDER), off());
    expect(reasoningKeys(out.body)).toEqual({ enable_thinking: false });
    expect(out.borrowed).toEqual(["/enable_thinking"]);
  });

  test("not the vendor's own host: nothing is tried, the wire's answer stands, and it says so", () => {
    const ladder = shape(wire("responses", LADDER), off(away));
    expect(reasoningKeys(ladder.body)).toEqual({ reasoning: { effort: "low" } });
    expect(ladder.borrowed).toEqual([]);

    const gateway = shape(wire("chat-completions", GATEWAY), off(away));
    expect(reasoningKeys(gateway.body)).toEqual({ reasoning: { enabled: true } });
    expect(gateway.borrowed).toEqual([]);
    expect(gateway.notes).toContain(
      "CLAUDISH_QWEN_THINKING=disabled: not the vendor's own API, so its switch is not tried; the wire's answer stands"
    );
  });

  test("the Messages API: the native object, borrowed only where nothing is published", () => {
    const tried = shape(wire("anthropic-messages", NOTHING), off());
    expect(tried.body.thinking).toEqual({ type: "disabled" });
    expect(tried.borrowed).toEqual(["/thinking"]);

    const published = shape(wire("anthropic-messages", MESSAGES), off());
    expect(published.body.thinking).toEqual({ type: "disabled" });
    expect(published.borrowed).toEqual([]);
  });

  test("an API with no spelling of the switch: the wire's answer stands", () => {
    const out = shape(wire("gemini", NOTHING), off());
    expect(reasoningKeys(out.body)).toEqual({});
    expect(out.borrowed).toEqual([]);
    expect(out.notes).toContain(
      "CLAUDISH_QWEN_THINKING=disabled: this API has no spelling of the switch; the wire's answer stands"
    );
  });

  test("tools that force the request off a reasoning API: the switch is not sent either", () => {
    const w = wire("chat-completions", NOTHING);
    w.toolsWithReasoning = "requires-responses";
    const out = shape(w, off(), { hasTools: true });
    expect(reasoningKeys(out.body)).toEqual({});
    expect(out.borrowed).toEqual([]);
    expect(out.notes.join("\n")).toContain("the switch is not sent");
  });
});

describe("budget", () => {
  test("a published toggle is the wire's on write; the number is the borrowed part", () => {
    const out = shape(wire("chat-completions", TOGGLE), budget());
    expect(reasoningKeys(out.body)).toEqual({ enable_thinking: true, thinking_budget: 4096 });
    expect(out.borrowed).toEqual(["/thinking_budget"]);
    expect(out.turnedOn).toBe(true);
    expect(out.notes).toContain(
      "CLAUDISH_QWEN_THINKING=budget:4096: reasoning on, thinking_budget 4096 (tried: not published by this connection's catalog wire)"
    );
  });

  test("no effort beside the number: a published default is not written", () => {
    // Without the switch the same wire answers a `medium` request with `medium`
    // (its ladder is low/medium/xhigh) and no request with its default, `xhigh`.
    const asked = shape(wire("responses", LADDER), undefined, { effort: "medium" });
    expect(reasoningKeys(asked.body)).toEqual({ reasoning: { effort: "medium" } });
    const plain = shape(wire("responses", LADDER), undefined);
    expect(reasoningKeys(plain.body)).toEqual({ reasoning: { effort: "xhigh" } });

    const out = shape(wire("responses", LADDER), budget());
    expect(reasoningKeys(out.body)).toEqual({ enable_thinking: true, thinking_budget: 4096 });
    expect(out.body.reasoning).toBeUndefined();
    expect(out.sentEffort).toBeUndefined();
    // Both parts are the vendor's, neither published for this model.
    expect(out.borrowed).toEqual(["/enable_thinking", "/thinking_budget"]);
    expect(out.notes.join("\n")).toContain("thinking_budget 4096 with enable_thinking: true");
  });

  test("the Messages API: the whole object when nothing is published, the number alone when the type is", () => {
    const tried = shape(wire("anthropic-messages", NOTHING), budget());
    expect(tried.body.thinking).toEqual({ type: "enabled", budget_tokens: 4096 });
    expect(tried.borrowed).toEqual(["/thinking"]);

    const published = shape(wire("anthropic-messages", MESSAGES), budget(2048));
    expect(published.body.thinking).toEqual({ type: "adaptive", budget_tokens: 2048 });
    expect(published.borrowed).toEqual(["/thinking/budget_tokens"]);
  });

  test("not the vendor's own host: the number is asked as an effort, nothing is tried", () => {
    const out = shape(wire("responses", LADDER), budget(4096, away));
    expect(reasoningKeys(out.body)).toEqual({ reasoning: { effort: "medium" } });
    expect(out.borrowed).toEqual([]);
    expect(out.notes).toContain(
      "CLAUDISH_QWEN_THINKING=budget:4096: not the vendor's own API, so its number is asked as effort medium"
    );
  });

  test("a budget with no room arrives as off, and the note carries the reason", () => {
    const out = shape(wire("chat-completions", TOGGLE), {
      ...base,
      ...own,
      kind: "off",
      label: "budget:4096",
      why: "max_tokens 4096 leaves no room for budget 4096",
    });
    expect(reasoningKeys(out.body)).toEqual({ enable_thinking: false });
    expect(out.notes).toContain(
      "CLAUDISH_QWEN_THINKING=budget:4096 (max_tokens 4096 leaves no room for budget 4096): reasoning off"
    );
  });
});

describe("the reader and the recovery", () => {
  test("an unrecognized value is said once, before the decision", () => {
    const out = shape(wire("chat-completions", TOGGLE), {
      ...base,
      ...own,
      kind: "off",
      label: "budget:4096.5 (unrecognized)",
      unrecognized: "budget:4096.5",
    });
    expect(out.notes[0]).toBe(
      "CLAUDISH_QWEN_THINKING='budget:4096.5' is not a recognized value: using 'disabled'"
    );
    expect(out.notes).toContain(
      "CLAUDISH_QWEN_THINKING=budget:4096.5 (unrecognized): reasoning off"
    );
    expect(out.notes.filter((note) => note.includes("not a recognized value"))).toHaveLength(1);
  });

  test("without the switch nothing of this is read: the wire follows the request", () => {
    const on = shape(wire("chat-completions", TOGGLE), undefined, { effort: "high" });
    expect(reasoningKeys(on.body)).toEqual({ enable_thinking: true });
    const askedOff = shape(wire("chat-completions", TOGGLE), undefined, { reasoningOff: true });
    expect(reasoningKeys(askedOff.body)).toEqual({ enable_thinking: false });
    const unknown = shape(wire("responses", NOTHING), undefined);
    expect(reasoningKeys(unknown.body)).toEqual({});
    expect(unknown.notes).toContain("reasoning unknown: no reasoning field sent");
  });

  test("a 400 naming a tried field resends without that field only", () => {
    const out = shape(wire("responses", LADDER), budget());
    const recovered = recoverBorrowedWireFields(
      out.body,
      out.borrowed,
      "Unsupported parameter: 'thinking_budget'"
    );
    expect(recovered?.payload).toMatchObject({ enable_thinking: true });
    expect(recovered?.payload).not.toHaveProperty("thinking_budget");
    expect(recovered?.note).toContain("thinking_budget");
    expect(recovered?.note).not.toContain("enable_thinking");
  });

  test("a legacy budget and an operator's budget read as the same effort", () => {
    const cases = [
      [0, "none"],
      [1, "low"],
      [3999, "low"],
      [4000, "medium"],
      [15999, "medium"],
      [16000, "high"],
      [31999, "high"],
      [32000, "xhigh"],
    ] as const;
    for (const [tokens, name] of cases) {
      expect(effortNameForBudgetTokens(tokens), String(tokens)).toBe(name);
    }
  });
});
