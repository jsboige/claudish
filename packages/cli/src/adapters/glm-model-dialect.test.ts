/**
 * GLMModelDialect — #1232/#1253 pins, on v14's own dialect.
 *
 * The file does not exist on `replatform/v14`: the re-platform moved the
 * reasoning emission into the CATALOG-driven base (`applyNativeReasoning`,
 * `resolveEffortLevel` — adapters/base-api-format.ts), and the dialect became
 * a thin vendor layer on top of it. `main` still carries the older dialect
 * (a `prepareRequest` override with a `PrepareRequestContext`, plus the
 * `CLAUDISH_GLM_THINKING` policy and the `clientRequestedThinking` predicate).
 *
 * This file is therefore the ADD/ADD half of the #641 R1 resolution: the
 * pins are re-written against v14's dialect, in v14's idiom — the wire format
 * is a CONSTRUCTOR argument here (not a third `prepareRequest` argument), and
 * the reasoning knob is resolved by the catalog, not by a policy env.
 *
 * What was dropped, and what came back (measured on v14, not guessed):
 *   - `CLAUDISH_GLM_THINKING` — v14's dialect has no such policy: the env
 *     name is inert here. Its two pins are therefore not portable. What IS
 *     ported (#641 D4, 01/01) is the RULE behind them: a client's explicit
 *     `thinking:{type:'disabled'}` beats an explicit effort
 *     (`GLMModelDialect.resolveEffortLevel`), pinned in the last block below.
 *     The environment variable is not.
 *   - "the client's explicit disabled reaches the wire as {type:'disabled'}"
 *     — was a real v14 gap against main's #245 fix: `resolveEffortLevel` read
 *     `output_config.effort` and `thinking.budget_tokens`, NOT
 *     `thinking.type`, so a client asking `thinking:{type:'disabled'}` on the
 *     OpenAI wire got NO `thinking` field at all (GLM then reasons by default),
 *     and with an effort beside it the effort won. One rule closes both.
 */

import { afterEach, describe, expect, it } from "bun:test";
import { GLMModelDialect } from "./glm-model-dialect.js";

const ORIGINAL_EFFORT = process.env.CLAUDISH_GLM54_EFFORT;

afterEach(() => {
  if (ORIGINAL_EFFORT === undefined) delete process.env.CLAUDISH_GLM54_EFFORT;
  else process.env.CLAUDISH_GLM54_EFFORT = ORIGINAL_EFFORT;
});

/** v14's constructor takes the wire format (main passes it per call). */
function openaiDialect(modelId: string): GLMModelDialect {
  return new GLMModelDialect(modelId, "openai-sse");
}

describe("GLM 5.4 effort pin (CLAUDISH_GLM54_EFFORT, sent verbatim)", () => {
  // Probe 28/11: "high" is 5.4's default tier, so medium must reach the wire
  // as "medium" — the earlier medium → "high" mapping reduced nothing.
  it("sends medium as medium on the OpenAI wire, never high", () => {
    process.env.CLAUDISH_GLM54_EFFORT = "medium";
    const payload: any = { reasoning_effort: "max" };
    openaiDialect("glm-5.4").prepareRequest(payload, { thinking: { type: "adaptive" } });
    expect(payload.reasoning_effort).toBe("medium");
    expect(payload.thinking).toEqual({ type: "enabled" });
  });

  it("passes each documented level through verbatim, case-insensitively", () => {
    for (const level of ["max", "high", "medium", "low"]) {
      process.env.CLAUDISH_GLM54_EFFORT = ` ${level.toUpperCase()} `;
      const payload: any = { reasoning_effort: "max" };
      openaiDialect("glm-5.4").prepareRequest(payload, {});
      expect(payload.reasoning_effort).toBe(level);
    }
  });

  it("an unrecognized or off value pins nothing (the converter's value stays)", () => {
    for (const value of ["bogus-level", "off", "none", ""]) {
      process.env.CLAUDISH_GLM54_EFFORT = value;
      const payload: any = { reasoning_effort: "max" };
      openaiDialect("glm-5.4").prepareRequest(payload, {});
      expect(payload.reasoning_effort).toBe("max");
    }
  });

  it("leaves defaults, other models and the Anthropic wire unchanged", () => {
    delete process.env.CLAUDISH_GLM54_EFFORT;
    const normal: any = {};
    openaiDialect("glm-5.4").prepareRequest(normal, {});
    expect(normal.reasoning_effort).toBeUndefined();

    process.env.CLAUDISH_GLM54_EFFORT = "medium";
    const other: any = {};
    openaiDialect("glm-5.3").prepareRequest(other, {});
    expect(other.reasoning_effort).toBeUndefined();

    const anthropic: any = {};
    new GLMModelDialect("glm-5.4", "anthropic-sse").prepareRequest(anthropic, {});
    expect(anthropic.reasoning_effort).toBeUndefined();
  });

  // The pin is the OPERATOR's tier: it must never land on a request whose
  // client explicitly asked for thinking OFF. Since #641 D4 the off-switch
  // itself is applied on that ask (last block of this file); here the pin is
  // what is asserted.
  it("does not override a client's explicit disabled ask", () => {
    process.env.CLAUDISH_GLM54_EFFORT = "medium";
    const payload: any = { reasoning_effort: "max" };
    openaiDialect("glm-5.4").prepareRequest(payload, { thinking: { type: "disabled" } });
    expect(payload.reasoning_effort).not.toBe("medium");
  });
});

describe("GLM thinking on the OpenAI wire (v14's catalog-driven path)", () => {
  it("no thinking controls sent → no field on the wire (GLM thinks by default)", () => {
    const payload: any = {};
    openaiDialect("glm-5.3").prepareRequest(payload, {});
    expect(payload.thinking).toBeUndefined();
  });

  it("an ingress enabled block → binary {type:'enabled'} (budget dropped — GLM has no budget knob)", () => {
    const payload: any = {};
    openaiDialect("glm-5.3").prepareRequest(payload, {
      thinking: { type: "enabled", budget_tokens: 8000 },
    });
    expect(payload.thinking).toEqual({ type: "enabled" });
  });
});

/**
 * A dialect whose catalog answer is the stub. The base lookups read the real
 * `~/.claudish` catalog, cold in a test: a plain dialect then knows nothing
 * about the model, `mandatory` included. `undefined` = no catalog entry.
 */
class CatalogGLM extends GLMModelDialect {
  constructor(
    modelId: string,
    private readonly stub: any,
    wireFormat?: "openai-sse" | "anthropic-sse"
  ) {
    super(modelId, wireFormat);
  }

  protected override lookupReasoningCapability(): any {
    return this.stub;
  }

  protected override lookupReasoningStatus(): "known" | "unknown" | undefined {
    return this.stub ? "known" : undefined;
  }
}

const OPTIONAL_TOGGLE = { supported: true, control: "toggle", mandatory: false };
const MANDATORY_LADDER = {
  supported: true,
  control: "effort",
  mandatory: true,
  efforts: ["max", "high", "low"],
  defaultEffort: "max",
};
const GLM_5_2 = {
  supported: true,
  control: "effort",
  mandatory: false,
  efforts: ["max", "high"],
  defaultEffort: "max",
};

/** The client's ask in the house shape the OpenAI ingress maps it onto (#435). */
const OFF_ASK = { thinking: { type: "disabled" } };
/** The same ask with an effort beside it: the case the effort used to win. */
const OFF_ASK_WITH_EFFORT = { ...OFF_ASK, output_config: { effort: "xhigh" } };

describe("an explicit disabled beats an explicit effort (#641 D4 — the rule ported of CLAUDISH_GLM_THINKING)", () => {
  it("with an effort: the off-switch reaches the wire, and the depth knob goes with it", () => {
    const payload: any = { reasoning_effort: "xhigh" };
    new CatalogGLM("glm-5.4", OPTIONAL_TOGGLE, "openai-sse").prepareRequest(
      payload,
      OFF_ASK_WITH_EFFORT
    );
    expect(payload.thinking).toEqual({ type: "disabled" });
    expect(payload.reasoning_effort).toBeUndefined();
  });

  it("with no effort at all: the off-switch reaches the wire (it was no field, GLM reasoning)", () => {
    const payload: any = {};
    new CatalogGLM("glm-5.4", OPTIONAL_TOGGLE, "openai-sse").prepareRequest(payload, OFF_ASK);
    expect(payload.thinking).toEqual({ type: "disabled" });
  });

  it("without the ask, the effort decides exactly as before", () => {
    const payload: any = {};
    new CatalogGLM("glm-5.4", OPTIONAL_TOGGLE, "openai-sse").prepareRequest(payload, {
      output_config: { effort: "high" },
    });
    expect(payload.thinking).toEqual({ type: "enabled" });
  });

  it("only `disabled` is the ask: an enabled or adaptive block leaves the effort to decide", () => {
    for (const type of ["enabled", "adaptive"]) {
      const payload: any = {};
      new CatalogGLM("glm-5.4", OPTIONAL_TOGGLE, "openai-sse").prepareRequest(payload, {
        thinking: { type },
        output_config: { effort: "high" },
      });
      expect(payload.thinking, type).toEqual({ type: "enabled" });
    }
  });

  it("a model the catalog marks mandatory never receives the off-switch: its lowest rung instead", () => {
    // Z.AI answers a disabled on glm-5.3 with `400 code 1210`.
    for (const originalRequest of [OFF_ASK_WITH_EFFORT, OFF_ASK]) {
      const payload: any = { reasoning_effort: "xhigh" };
      new CatalogGLM("glm-5.3", MANDATORY_LADDER, "openai-sse").prepareRequest(
        payload,
        originalRequest
      );
      expect(payload.thinking, JSON.stringify(originalRequest)).toEqual({ type: "enabled" });
      expect(payload.reasoning_effort, JSON.stringify(originalRequest)).toBe("low");
    }
  });

  it("a model that rejects `thinking` altogether (glm-4-plus) still gets no field", () => {
    const payload: any = { thinking: { type: "disabled" } };
    new CatalogGLM("glm-4-plus", undefined, "openai-sse").prepareRequest(
      payload,
      OFF_ASK_WITH_EFFORT
    );
    expect(payload.thinking).toBeUndefined();
  });

  it("the GLM 5.4 effort pin does not land on the ask either", () => {
    process.env.CLAUDISH_GLM54_EFFORT = "medium";
    const payload: any = { reasoning_effort: "xhigh" };
    new CatalogGLM("glm-5.4", OPTIONAL_TOGGLE, "openai-sse").prepareRequest(
      payload,
      OFF_ASK_WITH_EFFORT
    );
    expect(payload.thinking).toEqual({ type: "disabled" });
    expect(payload.reasoning_effort).toBeUndefined();
  });

  it("--effort keeps precedence over the client's ask, as over any request signal", () => {
    const dialect = new CatalogGLM("glm-5.4", OPTIONAL_TOGGLE, "openai-sse");
    dialect.setEffortOverride("high");
    const payload: any = {};
    dialect.prepareRequest(payload, OFF_ASK);
    expect(payload.thinking).toEqual({ type: "enabled" });
  });

  it("the Anthropic wire (zai@, qtoken@glm-5.2): disabled, and no level written beside it", () => {
    // The Messages format copies the client's `thinking` into the payload as it
    // came, and drops `output_config`; so the effort here lives in the request
    // alone, where it used to win: the block below came back `enabled`, with a
    // level written beside it.
    const payload: any = { thinking: { type: "disabled" } };
    new CatalogGLM("glm-5.2", GLM_5_2, "anthropic-sse").prepareRequest(
      payload,
      OFF_ASK_WITH_EFFORT
    );
    expect(payload.thinking).toEqual({ type: "disabled" });
    expect(payload.output_config).toBeUndefined();
  });

  it("the Anthropic wire, mandatory: enabled at its lowest rung, never disabled", () => {
    for (const originalRequest of [OFF_ASK_WITH_EFFORT, OFF_ASK]) {
      const payload: any = {};
      new CatalogGLM("glm-5.3", MANDATORY_LADDER, "anthropic-sse").prepareRequest(
        payload,
        originalRequest
      );
      expect(payload.thinking).toEqual({ type: "enabled" });
      expect(payload.output_config?.effort).toBe("low");
    }
  });

  it("the Anthropic wire with no catalog answer invents nothing", () => {
    // The base's "truthful unknown": no reasoning parameter is emitted.
    const payload: any = {};
    new CatalogGLM("glm-9", undefined, "anthropic-sse").prepareRequest(payload, OFF_ASK);
    expect(payload.thinking).toBeUndefined();
  });
});
