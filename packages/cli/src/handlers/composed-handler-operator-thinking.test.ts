/**
 * `CLAUDISH_QWEN_THINKING` reaches Qwen traffic on a catalog connection (#641
 * D4): end to end, through the handler the proxy builds, to the body it sends.
 *
 * Why the switch is read at step 5w and not in `QwenModelDialect`: on this base
 * a catalog connection is composed of a format and `DefaultAPIFormat` — the
 * dialect is built for no catalog connection, and 5w strips whatever any
 * adapter wrote for reasoning. Measured before this port, with the switch
 * already in the dialect: `qwen-token-plan@qwen3.7-plus` sent the same body
 * under `(unset)`, `disabled`, `budget:4096` and `passthrough`.
 *
 * The wires are the fixture catalog's (generation of 2026-10-12): the Token
 * Plan publishes Qwen's on/off toggle, DashScope's Responses API publishes a
 * depth ladder and leaves the toggle unknown.
 */

import { type Mock, afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { Hono } from "hono";
import * as logger from "../logger.js";
import { resolveConnection } from "../providers/connection-resolver.js";
import { getProviderByName, toRemoteProvider } from "../providers/provider-definitions.js";
import type { ProfileContext } from "../providers/provider-profiles.js";
import { buildKnownWireHandler } from "../providers/wire-handler.js";
import type { ModelHandler } from "./types.js";

const cachePath = Bun.fileURLToPath(
  new URL("../test-fixtures/catalog-v3/wire-g-20261012101007285-7770c36e.json", import.meta.url)
);
const realFetch = globalThis.fetch;
const POLICY = "CLAUDISH_QWEN_THINKING";
const ORIGINAL_POLICY = process.env[POLICY];

function setPolicy(value: string | undefined): void {
  if (value === undefined) delete process.env[POLICY];
  else process.env[POLICY] = value;
}

/** Every line the handler logs during one test. */
let logs: string[];
const handlers: ModelHandler[] = [];

/** The logger spy — restored in afterEach, or the next file inherits it. */
let logSpy: Mock<typeof logger.log>;

beforeEach(() => {
  setPolicy(undefined);
  logs = [];
  logSpy = spyOn(logger, "log").mockImplementation((message: string) => {
    logs.push(message);
  });
});

afterEach(async () => {
  // A spy left armed swallows the next file's log lines: the mark the next
  // file's capture marker looks for never reaches the log file.
  logSpy.mockRestore();
  globalThis.fetch = realFetch;
  setPolicy(ORIGINAL_POLICY);
  for (const handler of handlers.splice(0)) await handler.shutdown();
});

function context(
  provider: string,
  model: string,
  sharedOpts: ProfileContext["sharedOpts"] = {}
): ProfileContext {
  const def = getProviderByName(provider);
  return {
    provider: def
      ? toRemoteProvider(def)
      : { name: provider, baseUrl: "", apiPath: "", apiKeyEnvVar: "", prefixes: [] },
    modelName: model,
    targetModel: `${provider}@${model}`,
    apiKey: "sk-test-not-a-key",
    port: 0,
    catalogCachePath: cachePath,
    sharedOpts,
  };
}

function resolved(provider: string, model: string) {
  const r = resolveConnection(provider, model, cachePath);
  if (!r.ok || r.connection.wire.status !== "known") throw new Error("missing fixture");
  return { ...structuredClone(r.connection), wire: structuredClone(r.connection.wire) };
}

/** The reasoning-related keys of a body, nothing else. */
function sent(body: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(body).filter(([key]) =>
      /think|reason|effort|budget|max_(tokens|completion_tokens|output_tokens)/.test(key)
    )
  );
}

/**
 * One request through the handler the proxy builds for `provider@model`.
 * Returns what reached the upstream, one body per attempt.
 */
async function through(
  provider: string,
  model: string,
  ask: Record<string, unknown> = {},
  opts: { sharedOpts?: ProfileContext["sharedOpts"]; upstreamError?: string } = {}
): Promise<Record<string, unknown>[]> {
  const connection = resolved(provider, model);
  const handler = buildKnownWireHandler(
    context(provider, model, opts.sharedOpts),
    provider,
    connection,
    connection.wire
  )!;
  handlers.push(handler);
  const bodies: Record<string, unknown>[] = [];
  globalThis.fetch = (async (_url, init) => {
    bodies.push(JSON.parse(String(init?.body)));
    return opts.upstreamError
      ? new Response(JSON.stringify({ error: { message: opts.upstreamError } }), {
          status: 400,
          headers: { "content-type": "application/json" },
        })
      : new Response("data: [DONE]\n\n", {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
  }) as typeof fetch;
  const app = new Hono();
  app.post("/", (c) =>
    handler.handle(c, {
      model: "x",
      stream: true,
      max_tokens: 32000,
      messages: [{ role: "user", content: "hello" }],
      ...ask,
    })
  );
  await app.request("/", { method: "POST" });
  return bodies;
}

const TOKEN_PLAN = ["qwen-token-plan", "qwen3.7-plus"] as const;
const RESPONSES = ["qwen-payg", "qwen3.8-max"] as const;
/** The client asking for the most: an explicit effort and an enabled block. */
const eager = {
  output_config: { effort: "xhigh" },
  thinking: { type: "enabled", budget_tokens: 16000 },
};
const offBody = { max_completion_tokens: 32000, enable_thinking: false };
const cappedBody = { max_completion_tokens: 32000, enable_thinking: true, thinking_budget: 4096 };

test("a catalog connection holds no Qwen dialect: the wire is the only reader that reaches the upstream", async () => {
  const connection = resolved(...TOKEN_PLAN);
  const handler = buildKnownWireHandler(
    context(...TOKEN_PLAN),
    TOKEN_PLAN[0],
    connection,
    connection.wire
  )!;
  handlers.push(handler);
  expect(
    (handler as unknown as { resolvedDialect: { getName(): string } }).resolvedDialect.getName()
  ).toBe("DefaultAPIFormat");
  expect(connection.vendor).toBe("qwen");
});

test("passthrough is the wire as it was: the request's own ask, a budget ask uncapped", async () => {
  setPolicy("passthrough");
  const noAsk = await through(...TOKEN_PLAN);
  expect(noAsk.map(sent)).toEqual([{ max_completion_tokens: 32000, enable_thinking: true }]);
  const askedOff = await through(...TOKEN_PLAN, { thinking: { type: "disabled" } });
  expect(askedOff.map(sent)).toEqual([offBody]);
  const askedCapped = await through(...TOKEN_PLAN, eager);
  expect(askedCapped.map(sent)).toEqual([{ max_completion_tokens: 32000, enable_thinking: true }]);
  expect(logs.some((line) => line.includes("CLAUDISH_QWEN_THINKING"))).toBe(false);
});

test("unset means off, whatever the client asked for", async () => {
  for (const ask of [
    {},
    { output_config: { effort: "xhigh" } },
    eager,
    { thinking: { type: "disabled" } },
  ]) {
    expect((await through(...TOKEN_PLAN, ask)).map(sent), JSON.stringify(ask)).toEqual([offBody]);
  }
});

test("what compose injects on a seat that sets nothing, and the off spellings, are off too", async () => {
  for (const value of ["", "disabled", "off", "false", "DISABLED"]) {
    setPolicy(value);
    expect((await through(...TOKEN_PLAN, eager)).map(sent), value).toEqual([offBody]);
  }
});

test("the fleet's value, budget:4096: on, capped at 4096, the client's effort not consulted", async () => {
  setPolicy("budget:4096");
  for (const ask of [
    {},
    eager,
    { thinking: { type: "disabled" } },
    { output_config: { effort: "low" } },
  ]) {
    expect((await through(...TOKEN_PLAN, ask)).map(sent), JSON.stringify(ask)).toEqual([
      cappedBody,
    ]);
  }
});

test("a budget the output limit cannot hold is off for that request", async () => {
  setPolicy("budget:4096");
  const holds = await through(...TOKEN_PLAN);
  expect(holds.map(sent)).toEqual([cappedBody]);
  const small = await through(...TOKEN_PLAN, { max_tokens: 4096 });
  expect(small.map(sent)).toEqual([{ max_completion_tokens: 4096, enable_thinking: false }]);
  expect(logs.some((line) => line.includes("max_tokens 4096 leaves no room for budget 4096"))).toBe(
    true
  );
  // One above the budget: room.
  const fits = await through(...TOKEN_PLAN, { max_tokens: 4098 });
  expect(fits.map(sent)).toEqual([
    { max_completion_tokens: 4098, enable_thinking: true, thinking_budget: 4096 },
  ]);
});

test("the Responses API: a published depth ladder is not written beside the number", async () => {
  setPolicy("passthrough");
  expect((await through(...RESPONSES)).map(sent)).toEqual([
    { max_output_tokens: 32000, reasoning: { effort: "xhigh" } },
  ]);

  setPolicy("budget:4096");
  expect((await through(...RESPONSES)).map(sent)).toEqual([
    { max_output_tokens: 32000, enable_thinking: true, thinking_budget: 4096 },
  ]);

  setPolicy("disabled");
  expect((await through(...RESPONSES)).map(sent)).toEqual([
    { max_output_tokens: 32000, enable_thinking: false },
  ]);
});

test("a model of another vendor on Alibaba's own host is not touched", async () => {
  // The Token Plan serves GLM over the same URL.
  setPolicy("passthrough");
  const untouched = (await through("qwen-token-plan", "glm-5.3")).map(sent);
  expect(untouched[0]).toMatchObject({ thinking: { type: "enabled" } });

  for (const value of ["disabled", "budget:4096"]) {
    setPolicy(value);
    expect((await through("qwen-token-plan", "glm-5.3")).map(sent), value).toEqual(untouched);
  }
});

test("a gateway is not the vendor's own API: nothing is tried, and the log says so", async () => {
  setPolicy("passthrough");
  const asBefore = (await through("openrouter", "qwen3.7-plus")).map(sent);
  expect(asBefore[0]).toMatchObject({ reasoning: { enabled: true } });

  setPolicy("disabled");
  expect((await through("openrouter", "qwen3.7-plus")).map(sent)).toEqual(asBefore);
  expect(logs).toContainEqual(
    expect.stringContaining(
      "CLAUDISH_QWEN_THINKING=disabled: not the vendor's own API, so its switch is not tried"
    )
  );
});

test("one [Wire] line per request names the switch and what it did", async () => {
  setPolicy("budget:4096");
  await through(...TOKEN_PLAN);
  const lines = logs.filter((line) => line.includes("CLAUDISH_QWEN_THINKING"));
  expect(lines).toHaveLength(1);
  expect(lines[0]).toContain("qwen/qwencloud-token-plan · qwen3.7-plus");
  expect(lines[0]).toContain(
    "CLAUDISH_QWEN_THINKING=budget:4096: reasoning on, thinking_budget 4096"
  );
});

test("an unrecognized value is off, and is named as written", async () => {
  setPolicy("budget:4096.5");
  expect((await through(...TOKEN_PLAN, eager)).map(sent)).toEqual([offBody]);
  expect(logs).toContainEqual(
    expect.stringContaining("CLAUDISH_QWEN_THINKING='budget:4096.5' is not a recognized value")
  );
});

test("the switch is read on every request: one handler, three answers", async () => {
  const connection = resolved(...TOKEN_PLAN);
  const handler = buildKnownWireHandler(
    context(...TOKEN_PLAN),
    TOKEN_PLAN[0],
    connection,
    connection.wire
  )!;
  handlers.push(handler);
  const bodies: Record<string, unknown>[] = [];
  globalThis.fetch = (async (_url, init) => {
    bodies.push(JSON.parse(String(init?.body)));
    return new Response("data: [DONE]\n\n", {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    });
  }) as typeof fetch;
  const app = new Hono();
  app.post("/", (c) =>
    handler.handle(c, { model: "x", stream: true, max_tokens: 32000, messages: [] })
  );
  const ask = () => app.request("/", { method: "POST" });

  setPolicy("budget:4096");
  await ask();
  setPolicy("disabled");
  await ask();
  setPolicy(undefined);
  await ask();
  setPolicy("passthrough");
  await ask();
  expect(bodies.map(sent)).toEqual([
    { max_completion_tokens: 32000, enable_thinking: true, thinking_budget: 4096 },
    offBody,
    offBody,
    { max_completion_tokens: 32000, enable_thinking: true },
  ]);
});

test("--effort is not applied under the switch, and says so; passthrough keeps the pin", async () => {
  setPolicy("disabled");
  expect(
    (await through(...TOKEN_PLAN, {}, { sharedOpts: { effortOverride: "high" } })).map(sent)
  ).toEqual([offBody]);
  expect(logs).toContainEqual(
    expect.stringContaining(
      "CLAUDISH_QWEN_THINKING=disabled stands in for this request: --effort high is not applied"
    )
  );

  setPolicy("passthrough");
  expect(
    (await through(...TOKEN_PLAN, {}, { sharedOpts: { effortOverride: "none" } })).map(sent)
  ).toEqual([offBody]);
  expect(
    (await through(...TOKEN_PLAN, {}, { sharedOpts: { effortOverride: "high" } })).map(sent)
  ).toEqual([{ max_completion_tokens: 32000, enable_thinking: true }]);
});

test("--model-params stays the user's last word", async () => {
  setPolicy("disabled");
  const bodies = await through(
    ...TOKEN_PLAN,
    {},
    { sharedOpts: { modelParams: { enable_thinking: true } } }
  );
  expect(bodies.map(sent)).toEqual([{ max_completion_tokens: 32000, enable_thinking: true }]);
});

test("a field the vendor's host refuses is resent without it, the rest of the decision kept", async () => {
  setPolicy("budget:4096");
  const bodies = await through(
    ...RESPONSES,
    {},
    {
      upstreamError: "Unsupported parameter: 'thinking_budget'",
    }
  );
  expect(bodies).toHaveLength(2);
  expect(bodies.map(sent)).toEqual([
    { max_output_tokens: 32000, enable_thinking: true, thinking_budget: 4096 },
    { max_output_tokens: 32000, enable_thinking: true },
  ]);
});
