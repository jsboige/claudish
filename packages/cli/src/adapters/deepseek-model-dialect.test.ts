/**
 * DeepSeekModelDialect — the off-switch and the operator policy (#612), on
 * v14's dialect.
 *
 * Two off-switches are under pin, both with `main`'s precedence (7df1bd918):
 *
 *  - A client's explicit `thinking: {type:"disabled"}` counts, and WINS over
 *    an effort carried by the same request. v14 reads the effort through
 *    `resolveEffortLevel` (`output_config.effort` and `thinking.budget_tokens`
 *    — NOT `thinking.type`), so before the port a client that sent only the
 *    off-switch gave "no effort signal": on the dialect's own wire the thinking
 *    object was stripped, DeepSeek reasoned by default and a small `max_tokens`
 *    came back as an empty completion (hub 2026-10-22, deepseek-v4-flash via
 *    the OpenAI ingress with `enable_thinking:false`).
 *  - `CLAUDISH_DEEPSEEK_THINKING` (main 9b7b56a2): `passthrough` by default,
 *    `disabled` = off on every request, re-read on every request.
 *
 * Both are resolved in ONE place (`resolveEffortLevel`), which both wires read,
 * so the precedence is pinned on both. Where the switch is then SENT is each
 * wire's own rule: never to a `mandatory` model, and on the dialect's own wire
 * only where the catalog names a control this dialect can turn off — a depth
 * ladder (V4, probed) or a bare toggle (V3.2, on the catalog row's word). Never
 * a control the catalog says it did not learn, nor one this dialect has not
 * read (`adaptive`, `budget`).
 *
 * The catalog answers are STUBBED. The base lookups read the real `~/.claudish`
 * catalog, so a plain dialect reads whatever that machine last fetched — it
 * passes on a developer's machine and proves nothing on a fresh runner. The
 * dialect's-wire pins run twice, once per catalog state.
 *
 * `capability` is a REQUIRED argument on purpose: with a default value, passing
 * `undefined` (the cold state) silently selects the default, and the "cold"
 * pins then run warm without anyone noticing.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { StreamFormat } from "../providers/transport/types.js";
import { DeepSeekModelDialect } from "./deepseek-model-dialect.js";
import type { ReasoningCapability } from "./model-catalog.js";

type Capability = ReasoningCapability | undefined;

const V4 = "deepseek-v4-flash";
const V32 = "deepseek-v3.2";

/** Catalog rows as po-2027 carried them, read 2026-12-01 from the disk cache. */
const V4_EFFORT: ReasoningCapability = {
  supported: true,
  mandatory: false,
  control: "effort",
  efforts: ["xhigh", "high", "none"],
  defaultEffort: "high",
};

/** `deepseek-v3.2`: a switch, and no depth ladder. */
const TOGGLE: ReasoningCapability = { supported: true, mandatory: false, control: "toggle" };

/** A model the catalog says cannot be switched off. */
const MANDATORY: ReasoningCapability = {
  supported: true,
  control: "effort",
  mandatory: true,
  efforts: ["max", "high"],
};

/**
 * What the catalog says about the V3.x rows that carry a control at all
 * (deepseek-v3.2-exp, deepseek-v3.1-terminus, deepseek-chat-v3.1): reasoning,
 * control never learned. The on-disk value `"unknown"` is outside the declared
 * `ReasoningControl` union, hence the cast.
 */
const NO_KNOWN_CONTROL = {
  supported: true,
  mandatory: false,
  control: "unknown",
} as unknown as ReasoningCapability;

/** No catalog at all: the dialect's name rule decides. */
const COLD: Capability = undefined;

const CATALOG_STATES: ReadonlyArray<readonly [string, Capability]> = [
  ["warm catalog", V4_EFFORT],
  ["cold cache", COLD],
];

class StubbedDeepSeek extends DeepSeekModelDialect {
  constructor(
    modelId: string,
    private readonly capability: Capability,
    wire: StreamFormat = "openai-sse"
  ) {
    super(modelId, wire);
  }

  protected override lookupReasoningCapability(): ReasoningCapability | undefined {
    return this.capability;
  }

  protected override lookupReasoningStatus(): "known" | "unknown" | undefined {
    return this.capability ? "known" : "unknown";
  }
}

function prepareOn(
  wire: StreamFormat,
  payload: any,
  originalRequest: any,
  capability: Capability,
  modelId: string = V4
): any {
  new StubbedDeepSeek(modelId, capability, wire).prepareRequest(payload, originalRequest);
  return payload;
}

/** The dialect's own wire (OpenAI-compatible), the one DeepSeek models are served on. */
function prepare(
  payload: any,
  originalRequest: any,
  capability: Capability,
  modelId: string = V4
): any {
  return prepareOn("openai-sse", payload, originalRequest, capability, modelId);
}

/** The Anthropic wire: the base's catalog-driven rule, reading the same effort signal. */
function prepareOnAnthropicWire(
  payload: any,
  originalRequest: any,
  capability: Capability,
  modelId: string = V4
): any {
  return prepareOn("anthropic-sse", payload, originalRequest, capability, modelId);
}

const ORIGINAL_POLICY = process.env.CLAUDISH_DEEPSEEK_THINKING;

/** Set the policy for one test; `undefined` unsets it. */
function setPolicy(value: string | undefined): void {
  if (value === undefined) delete process.env.CLAUDISH_DEEPSEEK_THINKING;
  else process.env.CLAUDISH_DEEPSEEK_THINKING = value;
}

beforeEach(() => setPolicy(undefined));
afterEach(() => setPolicy(ORIGINAL_POLICY));

describe("DeepSeekModelDialect — explicit client off-switch, main's precedence (#612)", () => {
  for (const [label, capability] of CATALOG_STATES) {
    it(`V4 (${label}): a client-disabled request reaches the wire as thinking.type=disabled`, () => {
      const payload = prepare({ max_tokens: 256 }, { thinking: { type: "disabled" } }, capability);
      expect(payload.thinking).toEqual({ type: "disabled" });
      expect(payload.reasoning_effort).toBeUndefined();
    });

    it(`V4 (${label}): effort + disabled in the same request — the off-switch wins`, () => {
      const payload = prepare(
        { max_tokens: 256 },
        { thinking: { type: "disabled" }, output_config: { effort: "high" } },
        capability
      );
      expect(payload.thinking).toEqual({ type: "disabled" });
      expect(payload.reasoning_effort).toBeUndefined();
    });

    it(`V4 (${label}): the budget spelling of an effort does not outrank the off-switch either`, () => {
      const payload = prepare(
        { max_tokens: 256 },
        { thinking: { type: "disabled", budget_tokens: 8000 } },
        capability
      );
      expect(payload.thinking).toEqual({ type: "disabled" });
      expect(payload.reasoning_effort).toBeUndefined();
    });

    it(`V4 (${label}): a depth knob already on the payload is dropped beside the off-switch`, () => {
      const payload = prepare(
        { max_tokens: 256, reasoning_effort: "low" },
        { thinking: { type: "disabled" } },
        capability
      );
      expect(payload.thinking).toEqual({ type: "disabled" });
      expect(payload.reasoning_effort).toBeUndefined();
    });

    it(`V4 (${label}): without any off-switch the client's thinking object is not forwarded`, () => {
      const payload = prepare(
        { max_tokens: 256, thinking: { type: "enabled" } },
        { thinking: { type: "enabled" } },
        capability
      );
      expect(payload.thinking).toBeUndefined();
      expect(payload.reasoning_effort).toBeUndefined();
    });

    it(`V4 (${label}): an explicit effort alone still sets reasoning_effort`, () => {
      const payload = prepare(
        { max_tokens: 256 },
        { output_config: { effort: "high" } },
        capability
      );
      expect(payload.reasoning_effort).toBe("high");
      expect(payload.thinking).toBeUndefined();
    });
  }

  it("a model whose control the catalog did not learn: no knob, the off-switch is not fabricated", () => {
    const original = { thinking: { type: "disabled" } };
    const payload = { max_tokens: 256, thinking: { type: "disabled" } };
    // Warm catalog: the V3.x rows advertise reasoning with a control listed "unknown".
    const warm = prepare({ ...payload }, original, NO_KNOWN_CONTROL, "deepseek-v3.1-terminus");
    expect(warm.thinking).toBeUndefined();
    expect(warm.reasoning_effort).toBeUndefined();
    // Cold cache: the name rule says v3 < 4.
    const cold = prepare({ ...payload }, original, COLD, "deepseek-v3.1");
    expect(cold.thinking).toBeUndefined();
    expect(cold.reasoning_effort).toBeUndefined();
  });

  it("a model the catalog marks mandatory is not switched off by the client either", () => {
    const payload = prepare({ max_tokens: 256 }, { thinking: { type: "disabled" } }, MANDATORY);
    expect(payload.thinking).toBeUndefined();
    expect(payload.reasoning_effort).toBe("high");
  });
});

describe("DeepSeekModelDialect — the same precedence on the Anthropic wire", () => {
  // The base's rule reads `resolveEffortLevel` too, so the client's off-switch
  // counts there as well. With a cold catalog that rule emits nothing.
  it("a client-disabled request is turned off", () => {
    const payload = prepareOnAnthropicWire(
      { max_tokens: 256 },
      { thinking: { type: "disabled" } },
      V4_EFFORT
    );
    expect(payload.thinking).toEqual({ type: "disabled" });
  });

  it("effort + disabled in the same request — the off-switch wins here too", () => {
    const payload = prepareOnAnthropicWire(
      { max_tokens: 256 },
      { thinking: { type: "disabled" }, output_config: { effort: "high" } },
      V4_EFFORT
    );
    expect(payload.thinking).toEqual({ type: "disabled" });
    expect(payload.output_config).toBeUndefined();
  });

  it("the budget spelling of an effort does not outrank the off-switch either", () => {
    const payload = prepareOnAnthropicWire(
      { max_tokens: 256 },
      { thinking: { type: "disabled", budget_tokens: 8000 } },
      V4_EFFORT
    );
    expect(payload.thinking).toEqual({ type: "disabled" });
    expect(payload.output_config).toBeUndefined();
  });

  it("control: the same effort WITHOUT an off-switch turns the model on", () => {
    const payload = prepareOnAnthropicWire(
      { max_tokens: 256 },
      { output_config: { effort: "high" } },
      V4_EFFORT
    );
    expect(payload.thinking).toEqual({ type: "enabled" });
    expect(payload.output_config).toEqual({ effort: "high" });
  });
});

describe("DeepSeekModelDialect — CLAUDISH_DEEPSEEK_THINKING (main 9b7b56a2)", () => {
  it("unset or empty is passthrough: nothing is added to a request that asks nothing", () => {
    for (const value of [undefined, ""]) {
      setPolicy(value);
      const payload = prepare({ max_tokens: 256 }, {}, V4_EFFORT);
      expect(payload.thinking).toBeUndefined();
      expect(payload.reasoning_effort).toBeUndefined();
    }
  });

  it("disabled: off on every request, with no client ask at all", () => {
    setPolicy("disabled");
    const payload = prepare({ max_tokens: 256 }, {}, V4_EFFORT);
    expect(payload.thinking).toEqual({ type: "disabled" });
    expect(payload.reasoning_effort).toBeUndefined();
  });

  it("disabled: wins over a client that asked to think", () => {
    setPolicy("disabled");
    const payload = prepare(
      { max_tokens: 256 },
      { thinking: { type: "enabled", budget_tokens: 8000 } },
      V4_EFFORT
    );
    expect(payload.thinking).toEqual({ type: "disabled" });
    expect(payload.reasoning_effort).toBeUndefined();
  });

  it("disabled: wins over an explicit effort and drops the depth knob", () => {
    setPolicy("disabled");
    const payload = prepare(
      { max_tokens: 256, reasoning_effort: "high" },
      { output_config: { effort: "high" } },
      V4_EFFORT
    );
    expect(payload.thinking).toEqual({ type: "disabled" });
    expect(payload.reasoning_effort).toBeUndefined();
  });

  it("accepts the documented aliases, and falls back to passthrough on anything else", () => {
    for (const value of ["off", "false", "DISABLED", " disabled "]) {
      setPolicy(value);
      expect(prepare({ max_tokens: 256 }, {}, V4_EFFORT).thinking).toEqual({ type: "disabled" });
    }
    for (const value of ["passthrough", "client", "default", "yes-please"]) {
      setPolicy(value);
      expect(prepare({ max_tokens: 256 }, {}, V4_EFFORT).thinking).toBeUndefined();
    }
  });

  it("never emits enable_thinking or thinking_budget — DeepSeek ignores Qwen's spelling", () => {
    for (const value of ["disabled", "passthrough"]) {
      setPolicy(value);
      const payload = prepare(
        { max_tokens: 256 },
        { thinking: { type: "enabled", budget_tokens: 8000 } },
        V4_EFFORT
      );
      expect(payload.enable_thinking).toBeUndefined();
      expect(payload.thinking_budget).toBeUndefined();
    }
  });

  it("is re-read on every request, never cached", () => {
    const dialect = new StubbedDeepSeek(V4, V4_EFFORT);
    setPolicy("disabled");
    const first: any = {};
    dialect.prepareRequest(first, {});
    expect(first.thinking).toEqual({ type: "disabled" });

    setPolicy("passthrough");
    const second: any = {};
    dialect.prepareRequest(second, {});
    expect(second.thinking).toBeUndefined();
  });

  it("rides the Anthropic wire too — the base's rule reads the same effort signal", () => {
    setPolicy("disabled");
    const payload = prepareOnAnthropicWire({ max_tokens: 256 }, {}, V4_EFFORT);
    expect(payload.thinking).toEqual({ type: "disabled" });
  });

  it("Anthropic wire, cold catalog: the base's rule emits nothing, so the policy stays silent", () => {
    setPolicy("disabled");
    const payload = prepareOnAnthropicWire({ max_tokens: 256 }, {}, COLD);
    expect(payload.thinking).toBeUndefined();
  });

  it("cold cache: the name rule answers for the switch, as it does for a depth level", () => {
    setPolicy("disabled");
    expect(prepare({ max_tokens: 256 }, {}, COLD).thinking).toEqual({ type: "disabled" });
    // And it does not reach a name the rule calls legacy.
    const legacy = prepare({ max_tokens: 256 }, {}, COLD, "deepseek-v3.1");
    expect(legacy.thinking).toBeUndefined();
  });

  it("a model the catalog marks mandatory is never sent the off-switch: lowest rung instead", () => {
    // `main` sends `disabled` to every DeepSeek model. A mandatory model
    // rejects it (400 "always engages in thinking", measured on Z.AI for
    // glm-5.3), so v14 keeps its catalog rule for the policy as well.
    setPolicy("disabled");
    const payload = prepare({ max_tokens: 256 }, {}, MANDATORY);
    expect(payload.thinking).toBeUndefined();
    expect(payload.reasoning_effort).toBe("high");
  });

  it("a model with no thinking control: nothing is fabricated under the policy either", () => {
    setPolicy("disabled");
    for (const capability of [NO_KNOWN_CONTROL, COLD]) {
      const payload = prepare(
        { max_tokens: 256, thinking: { type: "disabled" } },
        {},
        capability,
        "deepseek-v3.1"
      );
      expect(payload.thinking).toBeUndefined();
      expect(payload.reasoning_effort).toBeUndefined();
    }
  });
});

describe("DeepSeekModelDialect — a control this dialect has not read", () => {
  // `adaptive`, `budget` and `none` are in the catalog's vocabulary. No
  // DeepSeek row carried any of them when this was written (disk cache,
  // generation 2026-10-24: 10 `effort`, 1 `toggle`, 4 "unknown", 13 rows with
  // no `reasoning` object), and where "off" sits for them on DeepSeek's own
  // wire has not been read. So nothing is sent — `main` would send the switch.
  for (const control of ["adaptive", "budget", "none"] as const) {
    it(`${control}: no off-switch is invented for the client`, () => {
      const capability: ReasoningCapability = { supported: true, mandatory: false, control };
      const payload = prepare(
        { max_tokens: 256, thinking: { type: "enabled" } },
        { thinking: { type: "disabled" } },
        capability
      );
      expect(payload.thinking).toBeUndefined();
      expect(payload.reasoning_effort).toBeUndefined();
    });

    it(`${control}: nor for the operator`, () => {
      setPolicy("disabled");
      const capability: ReasoningCapability = { supported: true, mandatory: false, control };
      const payload = prepare({ max_tokens: 256 }, {}, capability);
      expect(payload.thinking).toBeUndefined();
      expect(payload.reasoning_effort).toBeUndefined();
    });
  }

  it("a model the catalog says cannot reason gets no switch — there is nothing to turn off", () => {
    const capability: ReasoningCapability = {
      supported: false,
      mandatory: false,
      control: "toggle",
    };
    const payload = prepare({ max_tokens: 256 }, { thinking: { type: "disabled" } }, capability);
    expect(payload.thinking).toBeUndefined();
    expect(payload.reasoning_effort).toBeUndefined();
  });
});

describe("DeepSeekModelDialect — a model whose only control is a toggle", () => {
  // Catalog row read 2026-12-01: deepseek-v3.2 → control "toggle". The gate that
  // maps a depth level rejects it, and riding that gate the off-switch never
  // reached the model — although the switch is exactly what it has.
  it("gets the client's off-switch: the switch exists, it is just not a depth ladder", () => {
    const payload = prepare(
      { max_tokens: 256, thinking: { type: "enabled" } },
      { thinking: { type: "disabled" } },
      TOGGLE,
      V32
    );
    expect(payload.thinking).toEqual({ type: "disabled" });
    expect(payload.reasoning_effort).toBeUndefined();
  });

  it("gets the operator's off-switch too", () => {
    setPolicy("disabled");
    const payload = prepare({ max_tokens: 256 }, {}, TOGGLE, V32);
    expect(payload.thinking).toEqual({ type: "disabled" });
    expect(payload.reasoning_effort).toBeUndefined();
  });

  it("never gets a depth knob: an effort is not a level this model has", () => {
    const payload = prepare(
      { max_tokens: 256 },
      { output_config: { effort: "high" } },
      TOGGLE,
      V32
    );
    expect(payload.reasoning_effort).toBeUndefined();
    expect(payload.thinking).toBeUndefined();
  });
});
