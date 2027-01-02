/**
 * `CLAUDISH_MINIMAX_THINKING` — the decisions it produces on a catalog
 * connection of vendor `minimax` (#641 D4).
 *
 * Read at step 5w, because on this base the wire owns every reasoning field of
 * a catalog connection: the MiniMax dialect IS composed for such a
 * connection, but step 5w strips the `thinking` object it writes and puts the
 * wire's own decision there. So an operator's off that stopped in the dialect
 * never reached the upstream (measured: the base sends the same body under
 * every value of the switch).
 *
 * What the wire publishes is written by the wire. What the catalog leaves
 * unpublished — the depth knob — is tried as a borrowed field, and only on the
 * vendor's own host (the route profile naming `minimax` in
 * `nativeModelProviders`).
 */

import { describe, expect, test } from "bun:test";
import type { ResolvedConnection } from "./connection-resolver.js";
import { type OperatorThinking, operatorThinkingFor } from "./operator-thinking.js";

type Connection = Pick<ResolvedConnection, "vendor" | "profile"> &
  Partial<Pick<ResolvedConnection, "modelId" | "externalModelId">>;

const env = (value?: string): Record<string, string | undefined> =>
  value === undefined ? {} : { CLAUDISH_MINIMAX_THINKING: value };

function connection(
  modelId: string,
  native: string[] | undefined,
  kind = "subscription"
): Connection {
  return {
    vendor: "minimax",
    modelId,
    externalModelId: modelId,
    profile: { kind, nativeModelProviders: native, apis: {} },
  } as Connection;
}

/** The Coding Plan: MiniMax's own host, M3.1-Flash served. */
const FLASH = connection("MiniMax-M3.1-Flash", ["minimax"]);
/** The Coding Plan, M3: MiniMax's own host, a model that accepts an off. */
const M3 = connection("MiniMax-M3", ["minimax"]);
/** A gateway serving MiniMax on its own API: not the vendor's own host. */
const GATEWAY = connection("MiniMax-M3.1-Flash", [], "gateway");

describe("the decision each value produces", () => {
  test("passthrough decides nothing at all", () => {
    for (const value of ["passthrough", "client", "default", undefined]) {
      expect(operatorThinkingFor(FLASH, 32000, env(value)), String(value)).toBeUndefined();
    }
  });

  test("`disabled` is an off, whatever the model", () => {
    expect(operatorThinkingFor(M3, 32000, env("disabled"))).toMatchObject({
      vendor: "minimax",
      switchName: "CLAUDISH_MINIMAX_THINKING",
      kind: "off",
      label: "disabled",
      unrecognized: null,
    });
    // M3.1-Flash cannot think less than `adaptive` (#585): the catalog
    // publishes no `disable` for it, so the WIRE answers the off it cannot
    // write. The decision here is still the off — the model constraint is
    // data, not a name read here.
    expect(operatorThinkingFor(FLASH, 32000, env("disabled"))).toMatchObject({
      kind: "off",
      vendor: "minimax",
    });
  });

  test("`forced` is an on, with no number to write", () => {
    expect(operatorThinkingFor(FLASH, 32000, env("forced"))).toMatchObject({
      kind: "on",
      label: "forced",
    });
    expect(operatorThinkingFor(FLASH, 32000, env("forced:8000"))).toMatchObject({
      kind: "on",
      label: "forced:8000",
    });
  });

  test("the depth knob is asked for the level", () => {
    expect(operatorThinkingFor(FLASH, 32000, env("effort:medium"))).toMatchObject({
      kind: "effort",
      level: "medium",
      label: "effort:medium",
    });
  });

  test("`default:` keeps the request's own effort", () => {
    // The request carries `low`: the operator's `default` does not overwrite it.
    expect(operatorThinkingFor(FLASH, 32000, env("default:high"), "low")).toMatchObject({
      kind: "none",
      why: "the request carries its own effort: kept",
    });
    // No effort in the request: the operator's level is asked for.
    expect(operatorThinkingFor(FLASH, 32000, env("default:high"))).toMatchObject({
      kind: "effort",
      level: "high",
    });
  });

  test("the depth knob is M3.1-Flash only: another model ignores it, and says so", () => {
    expect(operatorThinkingFor(M3, 32000, env("effort:medium"))).toMatchObject({
      kind: "none",
      why: "the depth knob is documented for M3.1-Flash only: ignored for this model",
    });
  });

  test("an unrecognized value is said, and decides nothing", () => {
    const decision = operatorThinkingFor(FLASH, 32000, env("bogus"));
    expect(decision).toMatchObject({
      kind: "none",
      unrecognized: "bogus",
      unrecognizedMeans: "passthrough",
    });
  });
});

describe("whose host it is", () => {
  test("the vendor's own host says so", () => {
    expect(operatorThinkingFor(FLASH, 32000, env("disabled"))).toMatchObject({
      vendorOwn: true,
    });
    expect(operatorThinkingFor(GATEWAY, 32000, env("disabled"))).toMatchObject({
      vendorOwn: false,
    });
  });
});

describe("a model of another vendor", () => {
  test("is not touched: each switch is read for its own vendor only", () => {
    const qwen = {
      vendor: "qwen",
      profile: { kind: "subscription", nativeModelProviders: ["qwen"], apis: {} },
    } as Connection;
    // A Qwen connection does not read the MiniMax switch (Qwen's own is off).
    expect(
      operatorThinkingFor(qwen, 32000, {
        CLAUDISH_MINIMAX_THINKING: "disabled",
        CLAUDISH_QWEN_THINKING: "passthrough",
      })
    ).toBeUndefined();
    // A MiniMax connection does not read the Qwen switch.
    expect(
      operatorThinkingFor(FLASH, 32000, { CLAUDISH_QWEN_THINKING: "disabled" })
    ).toBeUndefined();
  });
});

describe("the shape of the decision", () => {
  test("every decision names the switch it came from", () => {
    const decisions: (OperatorThinking | undefined)[] = [
      operatorThinkingFor(FLASH, 32000, env("disabled")),
      operatorThinkingFor(FLASH, 32000, env("forced")),
      operatorThinkingFor(FLASH, 32000, env("effort:medium")),
      operatorThinkingFor(FLASH, 32000, env("bogus")),
    ];
    for (const decision of decisions) {
      expect(decision?.switchName, String(decision?.label)).toBe("CLAUDISH_MINIMAX_THINKING");
      expect(decision?.vendor, String(decision?.label)).toBe("minimax");
    }
  });
});
