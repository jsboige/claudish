/**
 * QwenModelDialect — `CLAUDISH_QWEN_THINKING` on v15's dialect (#641 D4, 01/01).
 *
 * The switch is ported from `main`, where the fleet carries `budget:4096`.
 * Two facts make it a policy and not a default:
 *
 *   - Qwen reasons by default, so an unset `thinking` is not neutral — it is
 *     "think, at length" — and the Token Plan bills on OUTPUT. Unset therefore
 *     means `disabled`.
 *   - Qwen has TWO switches on TWO wires, and each endpoint ignores the other's
 *     form. Measured against the Token Plan on 2026-08-11 (`main`, `max_tokens:
 *     400`, prompt "Reponds exactement: ok"): no thinking field → 67 in / 43
 *     out with a thinking block; `enable_thinking: false` → 67 / 48, STILL
 *     thinking; `thinking: {type: "disabled"}` → 31 / 1. So the OpenAI-side
 *     form must never stand in for the native one.
 *
 * On this base the policy is read by each of the two reasoning hooks the
 * `prepareRequest` template already dispatches to; the dialect never reads
 * `wireFormat` itself. `passthrough` is what the dialect did before the port:
 * the effort-driven path, pinned here as unchanged.
 *
 * WHERE THIS DIALECT RUNS on this base: a LOCAL Qwen model only
 * (`LocalModelAdapter` → `resolveModelDialect`). No catalog connection is
 * built with it, so the pins below govern local models. A Qwen model on a
 * catalog connection reads the same switch at the wire (step 5w), pinned in
 * `providers/operator-thinking.test.ts`,
 * `providers/wire-request.operator-thinking.test.ts` and
 * `handlers/composed-handler-operator-thinking.test.ts`. The parser is one
 * module for both readers: `providers/qwen-thinking-policy.ts`.
 */

import { type Mock, afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import * as logger from "../logger.js";
import { EFFORT_LEVELS, type EffortLevel } from "./base-api-format.js";
import { QwenModelDialect, readQwenThinkingPolicy } from "./qwen-model-dialect.js";

const POLICY = "CLAUDISH_QWEN_THINKING";
const ORIGINAL_POLICY = process.env[POLICY];

function setPolicy(value: string | undefined): void {
  if (value === undefined) delete process.env[POLICY];
  else process.env[POLICY] = value;
}

/** Every line the dialect logs during one test. */
let logs: string[];

/** The logger spy — restored in afterEach, or the next file inherits it. */
let logSpy: Mock<typeof logger.log>;

beforeEach(() => {
  setPolicy(undefined);
  logs = [];
  logSpy = spyOn(logger, "log").mockImplementation((message: string) => {
    logs.push(message);
  });
});

afterEach(() => {
  // A spy left armed swallows the next file's log lines: the mark the next
  // file's capture marker looks for never reaches the log file.
  logSpy.mockRestore();
  setPolicy(ORIGINAL_POLICY);
});

type Wire = "openai-sse" | "anthropic-sse";

const MODEL = "qwen3.7-plus";

/** A model with an on/off switch and no depth control, not mandatory. */
const OPTIONAL_TOGGLE = { supported: true, control: "toggle", mandatory: false };
/** A model the catalog marks `mandatory`: it rejects the off-switch. */
const MANDATORY_LADDER = {
  supported: true,
  control: "effort",
  mandatory: true,
  efforts: ["max", "high", "low"],
  defaultEffort: "max",
};

/**
 * A dialect whose catalog answer is the stub. The base lookups read the real
 * `~/.claudish` catalog, which is cold in a test: a plain dialect then knows
 * nothing about the model (`mandatory` included).
 */
class CatalogQwen extends QwenModelDialect {
  constructor(
    modelId: string,
    private readonly stub: any,
    wire?: Wire
  ) {
    super(modelId, wire);
  }

  protected override lookupReasoningCapability() {
    return this.stub;
  }

  protected override lookupReasoningStatus(): "known" | "unknown" | undefined {
    return this.stub ? "known" : undefined;
  }
}

function prepare(request: any, originalRequest: any, opts: { wire?: Wire; stub?: any } = {}): any {
  const dialect = opts.stub
    ? new CatalogQwen(MODEL, opts.stub, opts.wire)
    : new QwenModelDialect(MODEL, opts.wire);
  return dialect.prepareRequest(request, originalRequest);
}

/** The client asking for the most: an explicit effort and an enabled block. */
const eagerClient = (): any => ({
  max_tokens: 32000,
  output_config: { effort: "xhigh" },
  thinking: { type: "enabled", budget_tokens: 8000 },
});

describe("the value of CLAUDISH_QWEN_THINKING", () => {
  test("unset and empty mean disabled: unset is not neutral for Qwen", () => {
    expect(readQwenThinkingPolicy({}).policy).toEqual({ kind: "disabled" });
    expect(readQwenThinkingPolicy({ [POLICY]: "" }).policy).toEqual({ kind: "disabled" });
    expect(readQwenThinkingPolicy({ [POLICY]: "   " }).policy).toEqual({ kind: "disabled" });
  });

  test("off and false are disabled, in any case, padded", () => {
    for (const value of ["disabled", "off", "false", " DISABLED ", "Off", "FALSE"]) {
      expect(readQwenThinkingPolicy({ [POLICY]: value })).toEqual({
        policy: { kind: "disabled" },
        unrecognized: null,
      });
    }
  });

  test("passthrough, client and default mean passthrough", () => {
    for (const value of ["passthrough", "client", "default", " Passthrough "]) {
      expect(readQwenThinkingPolicy({ [POLICY]: value })).toEqual({
        policy: { kind: "passthrough" },
        unrecognized: null,
      });
    }
  });

  test("budget:<n> with a whole positive number is a cap of n tokens", () => {
    expect(readQwenThinkingPolicy({ [POLICY]: "budget:4096" })).toEqual({
      policy: { kind: "budget", budget: 4096 },
      unrecognized: null,
    });
    expect(readQwenThinkingPolicy({ [POLICY]: "BUDGET:1024" }).policy).toEqual({
      kind: "budget",
      budget: 1024,
    });
  });

  test("an unrecognized value falls back to disabled and is reported as written", () => {
    for (const value of [
      "yes-please",
      "budget:0",
      "budget:-5",
      "budget:4096.5",
      "budget:abc",
      "budget: 4096",
      "enable",
    ]) {
      const read = readQwenThinkingPolicy({ [POLICY]: value });
      expect(read.policy, value).toEqual({ kind: "disabled" });
      expect(read.unrecognized, value).toBe(value.toLowerCase());
    }
  });
});

describe("the forced policy on the OpenAI-compatible wire", () => {
  test("unset: reasoning is off, whatever the client asked for", () => {
    const out = prepare(
      { messages: [], reasoning_effort: "high", thinking: { type: "enabled" } },
      eagerClient()
    );
    expect(out.enable_thinking).toBe(false);
    expect(out.thinking_budget).toBeUndefined();
    // The Anthropic-native object is meaningless on this wire.
    expect(out.thinking).toBeUndefined();
    // DashScope rejects the pair 'reasoning_effort' + 'thinking_budget'.
    expect(out.reasoning_effort).toBeUndefined();
  });

  test("what compose injects on a seat that sets nothing (an empty value) disables too", () => {
    setPolicy("");
    expect(prepare({}, { output_config: { effort: "high" } }).enable_thinking).toBe(false);
  });

  test("off, false and DISABLED disable, as disabled does", () => {
    for (const value of ["off", "false", "DISABLED"]) {
      setPolicy(value);
      expect(prepare({}, eagerClient()).enable_thinking, value).toBe(false);
    }
  });

  test("the fleet's value, budget:4096: on, capped at 4096, the client's effort not consulted", () => {
    setPolicy("budget:4096");
    const out = prepare({ reasoning_effort: "high", thinking: { type: "enabled" } }, eagerClient());
    expect(out.enable_thinking).toBe(true);
    // The effort ladder would have sent 38912 for xhigh.
    expect(out.thinking_budget).toBe(4096);
    expect(out.thinking).toBeUndefined();
    expect(out.reasoning_effort).toBeUndefined();
  });

  test("the cap must leave room above it: max_tokens 4098 fits, 4097 and below do not", () => {
    setPolicy("budget:4096");
    const fits = prepare({}, { ...eagerClient(), max_tokens: 4098 });
    expect(fits.enable_thinking).toBe(true);
    expect(fits.thinking_budget).toBe(4096);

    for (const maxTokens of [4097, 4096, 512]) {
      const out = prepare({ thinking_budget: 4096 }, { ...eagerClient(), max_tokens: maxTokens });
      expect(out.enable_thinking, String(maxTokens)).toBe(false);
      expect(out.thinking_budget, String(maxTokens)).toBeUndefined();
    }
  });

  test("no max_tokens at all: the budget is unconstrained", () => {
    setPolicy("budget:4096");
    const out = prepare({}, { output_config: { effort: "high" } });
    expect(out.enable_thinking).toBe(true);
    expect(out.thinking_budget).toBe(4096);
  });

  test("the ceiling counts under the other name the wire uses (max_completion_tokens)", () => {
    setPolicy("budget:4096");
    const out = prepare({ max_completion_tokens: 4096 }, {});
    expect(out.enable_thinking).toBe(false);
    expect(out.thinking_budget).toBeUndefined();
  });

  test("a budget that does not fit says why, once", () => {
    setPolicy("budget:4096");
    prepare({}, { max_tokens: 4096 });
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain("CLAUDISH_QWEN_THINKING=budget:4096");
    expect(logs[0]).toContain("max_tokens 4096 leaves no room for budget 4096");
  });

  test("an unrecognized value disables and is named in one line, as written", () => {
    setPolicy("budget:4096.5");
    const out = prepare({}, eagerClient());
    expect(out.enable_thinking).toBe(false);
    expect(logs).toHaveLength(2);
    expect(logs[0]).toBe(
      "[QwenModelDialect] Unrecognized CLAUDISH_QWEN_THINKING='budget:4096.5', using 'disabled'"
    );
    expect(logs[1]).toContain("CLAUDISH_QWEN_THINKING=budget:4096.5 (unrecognized)");
  });

  test("a value nobody needs to be told about logs no warning", () => {
    for (const value of [undefined, "", "disabled", "passthrough", "budget:4096"]) {
      logs = [];
      setPolicy(value);
      prepare({}, eagerClient());
      expect(
        logs.some((line) => line.includes("Unrecognized")),
        String(value)
      ).toBe(false);
    }
  });

  test("a model the catalog marks mandatory is never sent the off-switch: the floor instead", () => {
    const out = prepare({}, eagerClient(), { stub: MANDATORY_LADDER });
    expect(out.enable_thinking).toBe(true);
    expect(out.thinking_budget).toBe(1024);
    expect(logs[0]).toContain("mandatory");
  });

  test("a mandatory model whose ceiling cannot hold the floor: on, no budget", () => {
    // 1500 - 1024 (answer reserve) = 476, under the 1024 floor.
    const out = prepare({}, { ...eagerClient(), max_tokens: 1500 }, { stub: MANDATORY_LADDER });
    expect(out.enable_thinking).toBe(true);
    expect(out.thinking_budget).toBeUndefined();
  });

  test("a mandatory model under a budget that does not fit: on at the floor, never off", () => {
    setPolicy("budget:4096");
    const out = prepare({}, { max_tokens: 4096 }, { stub: MANDATORY_LADDER });
    expect(out.enable_thinking).toBe(true);
    expect(out.thinking_budget).toBe(1024);
  });

  test("never reasoning_effort on this wire, under every policy and every effort", () => {
    // DashScope hard-400s 'reasoning_effort' next to 'thinking_budget'. One
    // check per policy: the forced forms return before the cleanup the
    // effort-driven path shares, so a scrub placed there would cover
    // `passthrough` alone.
    for (const policy of [undefined, "disabled", "budget:1500", "passthrough"] as const) {
      setPolicy(policy);
      for (const effort of EFFORT_LEVELS) {
        const out = prepare({ reasoning_effort: "high" }, { output_config: { effort } });
        expect(out.reasoning_effort, `${policy} / ${effort}`).toBeUndefined();
      }
    }
  });
});

describe("passthrough is the effort-driven path, unchanged", () => {
  const at = (effort: EffortLevel): any => {
    setPolicy("passthrough");
    return prepare({ messages: [], reasoning_effort: "high" }, { output_config: { effort } });
  };

  test("high and medium: on, with the ladder's budget, reasoning_effort removed", () => {
    const cases = [
      { effort: "high", thinkingBudget: 24576 },
      { effort: "medium", thinkingBudget: 8192 },
    ] as const;

    for (const { effort, thinkingBudget } of cases) {
      const out = at(effort);
      expect(out.reasoning_effort).toBeUndefined();
      expect(out.enable_thinking).toBe(true);
      expect(out.thinking_budget).toBe(thinkingBudget);
      expect(typeof out.thinking_budget).toBe("number");
    }
  });

  test("minimal and none: off, no budget, reasoning_effort removed", () => {
    for (const effort of ["minimal", "none"] as const) {
      const out = at(effort);
      expect(out.reasoning_effort).toBeUndefined();
      expect(out.enable_thinking).toBe(false);
      expect(out.thinking_budget).toBeUndefined();
    }
  });

  test("a raw thinking object is still removed from the prepared request", () => {
    setPolicy("passthrough");
    const rawThinking = { budget_tokens: 4096, type: "enabled" };
    const out = prepare(
      { messages: [], thinking: rawThinking },
      { messages: [], output_config: { effort: "high" }, thinking: rawThinking }
    );
    expect(out.thinking).toBeUndefined();
    expect(out.enable_thinking).toBe(true);
    expect(out.thinking_budget).toBe(24576);
  });

  test("client and default are passthrough too", () => {
    for (const value of ["client", "default"]) {
      setPolicy(value);
      expect(prepare({}, { output_config: { effort: "high" } }).thinking_budget, value).toBe(24576);
    }
  });

  test("with no effort signal, the request is returned as it was", () => {
    setPolicy("passthrough");
    const request: any = { messages: [], temperature: 0.7 };
    expect(prepare(request, {})).toBe(request);
    expect(request).toEqual({ messages: [], temperature: 0.7 });
  });
});

describe("the policy is read on every call", () => {
  test("one dialect, three requests, the switch flipped in between", () => {
    const dialect = new QwenModelDialect(MODEL);
    const ask = { output_config: { effort: "high" } };
    const shape = () => {
      const out: any = dialect.prepareRequest({}, ask);
      return [out.enable_thinking, out.thinking_budget];
    };

    setPolicy("budget:4096");
    expect(shape()).toEqual([true, 4096]);
    setPolicy("disabled");
    expect(shape()).toEqual([false, undefined]);
    setPolicy("passthrough");
    expect(shape()).toEqual([true, 24576]);
    setPolicy(undefined);
    expect(shape()).toEqual([false, undefined]);
  });
});

describe("the forced policy on the Anthropic wire", () => {
  test("unset: the native object says disabled; the other wire's spelling is never emitted", () => {
    const out = prepare(
      // Left by an earlier layer, as main's own pin has it.
      { enable_thinking: true, thinking_budget: 8000, reasoning_effort: "high" },
      { output_config: { effort: "high" } },
      { wire: "anthropic-sse" }
    );
    expect(out.thinking).toEqual({ type: "disabled" });
    expect(out.enable_thinking).toBeUndefined();
    expect(out.thinking_budget).toBeUndefined();
    expect(out.reasoning_effort).toBeUndefined();
  });

  test("it wins over an explicit effort and an enabled block, and leaves no level beside it", () => {
    const out = prepare({ output_config: { effort: "high" } }, eagerClient(), {
      wire: "anthropic-sse",
    });
    expect(out.thinking).toEqual({ type: "disabled" });
    expect(out.output_config).toBeUndefined();
  });

  test("budget:<n>: enabled, capped at n, no level beside it", () => {
    setPolicy("budget:4096");
    const out = prepare({ output_config: { effort: "high" } }, eagerClient(), {
      wire: "anthropic-sse",
    });
    expect(out.thinking).toEqual({ type: "enabled", budget_tokens: 4096 });
    expect(out.output_config).toBeUndefined();
    expect(logs[0]).toContain("(anthropic wire)");
  });

  test("a budget that does not fit the ceiling: disabled", () => {
    setPolicy("budget:4096");
    const out = prepare({}, { max_tokens: 4096 }, { wire: "anthropic-sse" });
    expect(out.thinking).toEqual({ type: "disabled" });
  });

  test("a budget that fits: the cap, under a ceiling one above it", () => {
    setPolicy("budget:4096");
    const out = prepare({}, { max_tokens: 4098 }, { wire: "anthropic-sse" });
    expect(out.thinking).toEqual({ type: "enabled", budget_tokens: 4096 });
  });

  test("a model the catalog marks mandatory: enabled, never disabled", () => {
    const out = prepare({}, eagerClient(), { wire: "anthropic-sse", stub: MANDATORY_LADDER });
    expect(out.thinking).toEqual({ type: "enabled" });
    expect(out.thinking).not.toEqual({ type: "disabled" });
    expect(out.output_config).toBeUndefined();
  });

  test("passthrough hands the wire back to the catalog-driven rule", () => {
    setPolicy("passthrough");
    const high = { output_config: { effort: "high" } };
    // A toggle-only model: the on-switch, no depth.
    expect(prepare({}, high, { wire: "anthropic-sse", stub: OPTIONAL_TOGGLE }).thinking).toEqual({
      type: "enabled",
    });
    // An effort-controlled model: the level, clamped to what it advertises.
    expect(
      prepare(
        {},
        { output_config: { effort: "low" } },
        { wire: "anthropic-sse", stub: MANDATORY_LADDER }
      )
    ).toMatchObject({ thinking: { type: "enabled" }, output_config: { effort: "low" } });
    // The base's own off rule still answers for the client's effort.
    expect(
      prepare(
        {},
        { output_config: { effort: "none" } },
        { wire: "anthropic-sse", stub: OPTIONAL_TOGGLE }
      ).thinking
    ).toEqual({ type: "disabled" });
  });
});

describe("the name reaches a container (#310)", () => {
  test("docker-compose.yml injects CLAUDISH_QWEN_THINKING from the variable it names", () => {
    const compose = readFileSync(
      resolve(import.meta.dir, "..", "..", "..", "..", "docker-compose.yml"),
      "utf-8"
    );
    expect(compose).toContain("- CLAUDISH_QWEN_THINKING=${CLAUDISH_QWEN_THINKING:-}");
    // The rule is what is ported for GLM, not the variable: no dead compose line.
    expect(compose).not.toContain("- CLAUDISH_GLM_THINKING=");
  });
});
