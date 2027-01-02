/**
 * `operatorThinkingFor` — which requests an operator's thinking switch applies
 * to (#641 D4, `CLAUDISH_QWEN_THINKING` at step 5w).
 *
 * Keyed on the catalog's vendor field for the model, never on a model name;
 * the host is the vendor's own only when the route profile says so.
 */

import { describe, expect, test } from "bun:test";
import type { ResolvedConnection } from "./connection-resolver.js";
import { type OperatorThinking, operatorThinkingFor } from "./operator-thinking.js";

const POLICY = "CLAUDISH_QWEN_THINKING";
const env = (value?: string): Record<string, string | undefined> =>
  value === undefined ? {} : { [POLICY]: value };

type Connection = Pick<ResolvedConnection, "vendor" | "profile">;
function connection(
  vendor: string | undefined,
  native: string[] | undefined,
  kind = "subscription"
) {
  return { vendor, profile: { kind, nativeModelProviders: native, apis: {} } } as Connection;
}

/** The Token Plan's route profile: an Alibaba host, the catalog names Qwen as native. */
const TOKEN_PLAN = connection("qwen", ["qwen"]);
/** A gateway that serves a Qwen model on its own API. */
const GATEWAY = connection("qwen", [], "gateway");

describe("who reads the switch", () => {
  test("no connection (a local model): nothing — the Qwen dialect is live there and reads it itself", () => {
    for (const value of ["disabled", "budget:4096"]) {
      expect(operatorThinkingFor(undefined, 32000, env(value)), value).toBeUndefined();
    }
  });

  test("a model of another vendor on Alibaba's own host has no switch", () => {
    // The Token Plan serves GLM and DeepSeek over the same URL.
    const glm = connection("z-ai", ["qwen", "z-ai"]);
    for (const value of ["disabled", "budget:4096"]) {
      expect(operatorThinkingFor(glm, 32000, env(value)), value).toBeUndefined();
    }
  });

  test("the catalog's `alibaba` vendor is not Qwen either", () => {
    expect(
      operatorThinkingFor(connection("alibaba", ["alibaba"]), 32000, env("disabled"))
    ).toBeUndefined();
  });

  test("a connection with no vendor at all (a custom endpoint) is not touched", () => {
    expect(
      operatorThinkingFor(connection(undefined, undefined, "custom"), 32000, env("disabled"))
    ).toBeUndefined();
  });
});

describe("the value, on the vendor's own host", () => {
  test("unset and empty mean off", () => {
    const expected: OperatorThinking = {
      vendor: "qwen",
      switchName: "CLAUDISH_QWEN_THINKING",
      label: "disabled",
      why: undefined,
      unrecognized: null,
      unrecognizedMeans: "disabled",
      vendorOwn: true,
      kind: "off",
    };
    expect(operatorThinkingFor(TOKEN_PLAN, 32000, env())).toEqual(expected);
    expect(operatorThinkingFor(TOKEN_PLAN, 32000, env(""))).toEqual(expected);
  });

  test("passthrough builds nothing: the wire reads the request as before", () => {
    for (const value of ["passthrough", "client", "default"]) {
      expect(operatorThinkingFor(TOKEN_PLAN, 32000, env(value)), value).toBeUndefined();
    }
  });

  test("a budget the output limit can hold is the budget", () => {
    // DashScope wants the limit strictly greater than the budget.
    expect(operatorThinkingFor(TOKEN_PLAN, 4098, env("budget:4096"))).toMatchObject({
      kind: "budget",
      budget: 4096,
      label: "budget:4096",
      vendorOwn: true,
    });
    // No limit named: unconstrained.
    expect(operatorThinkingFor(TOKEN_PLAN, undefined, env("budget:4096"))).toMatchObject({
      kind: "budget",
      budget: 4096,
    });
  });

  test("a budget with no room is off for that request, and says why", () => {
    for (const limit of [4097, 4096, 512]) {
      expect(operatorThinkingFor(TOKEN_PLAN, limit, env("budget:4096")), String(limit)).toEqual({
        vendor: "qwen",
        switchName: "CLAUDISH_QWEN_THINKING",
        label: "budget:4096",
        why: `max_tokens ${limit} leaves no room for budget 4096`,
        unrecognized: null,
        unrecognizedMeans: "disabled",
        vendorOwn: true,
        kind: "off",
      });
    }
  });

  test("an unrecognized value is off, and is reported as written", () => {
    expect(operatorThinkingFor(TOKEN_PLAN, 32000, env("budget:4096.5"))).toEqual({
      vendor: "qwen",
      switchName: "CLAUDISH_QWEN_THINKING",
      label: "budget:4096.5 (unrecognized)",
      why: undefined,
      unrecognized: "budget:4096.5",
      unrecognizedMeans: "disabled",
      vendorOwn: true,
      kind: "off",
    });
  });

  test("read on every call: one connection, the switch flipped in between", () => {
    const shape = (value: string | undefined) => {
      const op = operatorThinkingFor(TOKEN_PLAN, 32000, env(value));
      return op === undefined
        ? "passthrough"
        : op.kind === "off"
          ? "off"
          : op.kind === "budget"
            ? `budget ${op.budget}`
            : op.kind;
    };
    expect(shape("budget:4096")).toBe("budget 4096");
    expect(shape("disabled")).toBe("off");
    expect(shape("passthrough")).toBe("passthrough");
    expect(shape(undefined)).toBe("off");
  });
});

describe("whose host it is", () => {
  test("a gateway serving a Qwen model is not the vendor's own API", () => {
    expect(operatorThinkingFor(GATEWAY, 32000, env("disabled"))).toMatchObject({
      kind: "off",
      vendorOwn: false,
      vendor: "qwen",
    });
  });

  test("a profile that names no native vendor is not anyone's own host", () => {
    const none = connection("qwen", undefined, "direct");
    expect(operatorThinkingFor(none, 32000, env("disabled"))).toMatchObject({
      vendorOwn: false,
    });
  });
});
