/**
 * `CLAUDISH_MINIMAX_THINKING` reaches MiniMax traffic on a catalog connection
 * (#641 D4): end to end, through the handler the proxy builds, to the body it
 * sends.
 *
 * Why the switch is read at step 5w for the request: on this base a catalog
 * connection of vendor `minimax` DOES hold `MiniMaxModelDialect`, but step 5w
 * strips the `thinking` object it wrote and puts the wire's own decision
 * there. Measured on the unmodified tree: the same body under every value of
 * the switch. So the operator's off is the wire's own published off switch,
 * the operator's on is the wire's own on switch, and the depth goes through
 * the wire's published ladder where it has one.
 *
 * The wires are the catalog's. M3 comes from the fixture (generation of
 * 2026-10-12): the Coding Plan serves it on the Messages API (`enabled` + a
 * budget on, `disabled` off), MiniMax's own API on Chat Completions
 * (`adaptive`/`disabled`). M3.1-Flash was not in that generation: the entry is
 * added here with the shapes the catalog publishes for it (generation of
 * 2026-11-30) — `adaptive` on, NO `disable` (`not_applicable`: it cannot think
 * less than adaptive, #585), and a depth ladder.
 */

import {
  type Mock,
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  spyOn,
  test,
} from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import * as logger from "../logger.js";
import { resolveConnection } from "../providers/connection-resolver.js";
import { getProviderByName, toRemoteProvider } from "../providers/provider-definitions.js";
import type { ProfileContext } from "../providers/provider-profiles.js";
import { buildKnownWireHandler } from "../providers/wire-handler.js";
import type { ModelHandler } from "./types.js";

const FIXTURE = new URL(
  "../test-fixtures/catalog-v3/wire-g-20261012101007285-7770c36e.json",
  import.meta.url
);
const cachePath = Bun.fileURLToPath(FIXTURE);

/**
 * The fixture plus an M3.1-Flash entry, on the wires the catalog publishes for
 * that model. Written once: the catalog reader takes a file.
 */
const flashDir = mkdtempSync(join(tmpdir(), "claudish-minimax-flash-"));
const flashCatalogPath = join(flashDir, "wire-with-flash.json");
{
  type Aggregator = {
    sourceProviderId: string;
    externalModelId: string;
    route?: { routeId: string; routeProfileId: string };
    wire: any;
  };
  const catalog = JSON.parse(readFileSync(FIXTURE, "utf8"));
  const m3 = catalog.entries.find((entry: { modelId: string }) => entry.modelId === "minimax-m3");
  const LADDER = { max: "max", xhigh: "xhigh", high: "high", medium: "medium", low: "low" };
  const pick = (sourceProviderId: string): Aggregator =>
    structuredClone(
      m3.aggregators.find((agg: Aggregator) => agg.sourceProviderId === sourceProviderId)
    );
  const messages = pick("minimax-token-plan");
  const chat = pick("minimax");
  const gateway = pick("openrouter");
  for (const agg of [messages, chat, gateway]) agg.externalModelId = "MiniMax-M3.1-Flash";
  gateway.externalModelId = "minimax/minimax-m3.1-flash";
  gateway.route = { routeId: "openrouter", routeProfileId: "gateway" };
  messages.wire.reasoning = {
    status: "supported",
    enable: [{ path: "/thinking/type", value: "adaptive" }],
    disable: { status: "not_applicable" },
    effort: { path: "/output_config/effort", values: LADDER, default: "max" },
    mode: { status: "not_applicable" },
  };
  chat.wire.reasoning = {
    status: "supported",
    enable: [{ path: "/thinking/type", value: "adaptive" }],
    disable: { status: "not_applicable" },
    effort: { path: "/reasoning_effort", values: LADDER, default: "max" },
    mode: { status: "not_applicable" },
  };
  // OpenRouter's own encoding of the same model, same generation.
  gateway.wire = {
    status: "known",
    api: "chat-completions",
    tokenParam: "max_tokens",
    toolsWithReasoning: { status: "unknown" },
    reasoning: {
      status: "supported",
      enable: [{ path: "/reasoning/enabled", value: true }],
      disable: { status: "not_applicable" },
      effort: { path: "/reasoning/effort", values: LADDER, default: "max" },
      mode: { status: "not_applicable" },
    },
    speed: { status: "unknown" },
    evidence: [],
  };
  catalog.entries.push({
    ...structuredClone(m3),
    modelId: "minimax-m3.1-flash",
    displayName: "MiniMax-M3.1-Flash",
    aliases: ["minimax/minimax-m3.1-flash", "MiniMax-M3.1-Flash", "MiniMaxAI/MiniMax-M3.1-Flash"],
    aggregators: [messages, chat, gateway],
  });
  writeFileSync(flashCatalogPath, JSON.stringify(catalog));
}
afterAll(() => {
  rmSync(flashDir, { recursive: true, force: true });
});

const POLICY = "CLAUDISH_MINIMAX_THINKING";
const ORIGINAL_POLICY = process.env[POLICY];
const realFetch = globalThis.fetch;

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

function resolved(provider: string, model: string, path = cachePath) {
  const r = resolveConnection(provider, model, path);
  if (!r.ok || r.connection.wire.status !== "known") throw new Error("missing fixture");
  return { ...structuredClone(r.connection), wire: structuredClone(r.connection.wire) };
}

/** The reasoning-related keys of a body, nothing else. */
function sent(body: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(body).filter(([key]) =>
      /think|reason|effort|budget|max_(tokens|completion_tokens|output_tokens)|output_config/.test(
        key
      )
    )
  );
}

type Through = (
  provider: string,
  model: string,
  ask?: Record<string, unknown>,
  opts?: {
    path?: string;
    sharedOpts?: ProfileContext["sharedOpts"];
    upstreamError?: string;
  }
) => Promise<Record<string, unknown>[]>;

/**
 * One request through the handler the proxy builds for `provider@model`.
 * Returns what reached the upstream, one body per attempt.
 */
const through: Through = async (provider, model, ask = {}, opts = {}) => {
  const connection = resolved(provider, model, opts.path ?? cachePath);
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
};

const CODING = ["minimax-coding", "MiniMax-M3"] as const;
const DIRECT = ["minimax", "MiniMax-M3"] as const;
const FLASH = ["minimax-coding", "MiniMax-M3.1-Flash"] as const;

/** A client that asked for thinking, eagerly. */
const eager = { thinking: { type: "enabled", budget_tokens: 8000 } };
const askedOff = { thinking: { type: "disabled" } };

const CODING_ON = { max_tokens: 32000, thinking: { type: "enabled", budget_tokens: 1024 } };
const CODING_OFF = { max_tokens: 32000, thinking: { type: "disabled" } };
const DIRECT_ON = { max_completion_tokens: 32000, thinking: { type: "adaptive" } };
const DIRECT_OFF = { max_completion_tokens: 32000, thinking: { type: "disabled" } };

const switchLines = () => logs.filter((line) => line.includes(POLICY));
const flash = (ask: Record<string, unknown> = {}) =>
  through(...FLASH, ask, { path: flashCatalogPath });

test("the compositions measured: MiniMax's own host, both APIs", () => {
  const coding = resolved(...CODING);
  expect(coding.vendor).toBe("minimax");
  expect(coding.profile.nativeModelProviders).toEqual(["minimax"]);
  expect(coding.wire.api).toBe("anthropic-messages");
  const direct = resolved(...DIRECT);
  expect(direct.wire.api).toBe("chat-completions");
  expect(resolved(...FLASH, flashCatalogPath).wire.api).toBe("anthropic-messages");
});

test("passthrough is the wire as it was: the request's own ask", async () => {
  setPolicy("passthrough");
  expect((await through(...CODING)).map(sent)).toEqual([CODING_ON]);
  expect((await through(...CODING, askedOff)).map(sent)).toEqual([CODING_OFF]);
  expect((await through(...DIRECT)).map(sent)).toEqual([DIRECT_ON]);
  expect((await through(...DIRECT, askedOff)).map(sent)).toEqual([DIRECT_OFF]);
  expect(switchLines()).toEqual([]);
});

test("unset and empty are passthrough too — MiniMax's default is not Qwen's off", async () => {
  setPolicy(undefined);
  expect((await through(...CODING)).map(sent)).toEqual([CODING_ON]);
  setPolicy("");
  expect((await through(...CODING)).map(sent)).toEqual([CODING_ON]);
  expect(switchLines()).toEqual([]);
});

test("disabled is off, whatever the client asked for, on both APIs", async () => {
  for (const value of ["disabled", "off", "false", "DISABLED"]) {
    setPolicy(value);
    for (const ask of [{}, eager, askedOff]) {
      expect((await through(...CODING, ask)).map(sent), `${value} ${JSON.stringify(ask)}`).toEqual([
        CODING_OFF,
      ]);
      expect((await through(...DIRECT, ask)).map(sent), `${value} ${JSON.stringify(ask)}`).toEqual([
        DIRECT_OFF,
      ]);
    }
  }
  expect(switchLines()).toContainEqual(
    expect.stringContaining(`${POLICY}=disabled: reasoning off`)
  );
});

test("forced is the wire's own on switch, for a client that did not ask", async () => {
  for (const value of ["forced", "forced:8000", "enabled", "on", "true"]) {
    setPolicy(value);
    for (const ask of [{}, askedOff]) {
      expect((await through(...CODING, ask)).map(sent), `${value} ${JSON.stringify(ask)}`).toEqual([
        CODING_ON,
      ]);
    }
  }
  expect(switchLines()).toContainEqual(
    expect.stringContaining(`${POLICY}=forced: reasoning on, by the wire's own switch`)
  );
});

test("a depth is for M3.1-Flash: M3 is not touched, and the log says why", async () => {
  for (const value of ["effort:medium", "default:high"]) {
    setPolicy(value);
    expect((await through(...CODING)).map(sent), value).toEqual([CODING_ON]);
    expect((await through(...CODING, askedOff)).map(sent), value).toEqual([CODING_OFF]);
  }
  expect(switchLines()).toContainEqual(
    expect.stringContaining(
      `${POLICY}=effort:medium (the depth knob is documented for M3.1-Flash only: ignored for this model): nothing is written for this request`
    )
  );
});

test("an unrecognized value is passthrough, and is named as written", async () => {
  for (const value of ["bogus", "forced:0", "effort:extreme"]) {
    setPolicy(value);
    expect((await through(...CODING, askedOff)).map(sent), value).toEqual([CODING_OFF]);
    expect(switchLines()).toContainEqual(
      expect.stringContaining(`${POLICY}='${value}' is not a recognized value: using 'passthrough'`)
    );
  }
});

test("the switch is read on every request: one handler, three answers", async () => {
  const connection = resolved(...CODING);
  const handler = buildKnownWireHandler(
    context(...CODING),
    CODING[0],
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

  setPolicy("disabled");
  await ask();
  setPolicy("forced");
  await ask();
  setPolicy(undefined);
  await ask();
  setPolicy("passthrough");
  await ask();
  expect(bodies.map(sent)).toEqual([CODING_OFF, CODING_ON, CODING_ON, CODING_ON]);
});

test("--effort is not applied under an off, and says so; passthrough keeps the pin", async () => {
  setPolicy("disabled");
  expect(
    (await through(...CODING, {}, { sharedOpts: { effortOverride: "high" } })).map(sent)
  ).toEqual([CODING_OFF]);
  expect(switchLines()).toContainEqual(
    expect.stringContaining(
      `${POLICY}=disabled stands in for this request: --effort high is not applied`
    )
  );
  setPolicy("passthrough");
  expect(
    (await through(...CODING, {}, { sharedOpts: { effortOverride: "none" } })).map(sent)
  ).toEqual([CODING_OFF]);
});

test("--model-params stays the user's last word", async () => {
  setPolicy("disabled");
  const bodies = await through(
    ...CODING,
    {},
    { sharedOpts: { modelParams: { thinking: { type: "enabled", budget_tokens: 1024 } } } }
  );
  expect(bodies.map(sent)).toEqual([CODING_ON]);
});

describe("M3.1-Flash on the Coding Plan: no off, a depth ladder", () => {
  const ON_MAX = {
    max_tokens: 32000,
    thinking: { type: "adaptive" },
    output_config: { effort: "max" },
  };
  const LOW = {
    max_tokens: 32000,
    thinking: { type: "adaptive" },
    output_config: { effort: "low" },
  };
  const MEDIUM = {
    max_tokens: 32000,
    thinking: { type: "adaptive" },
    output_config: { effort: "medium" },
  };

  test("the fleet's value on the fleet's step: effort:medium, whatever the client asked for", async () => {
    setPolicy("effort:medium");
    for (const ask of [{}, askedOff, { output_config: { effort: "low" } }]) {
      expect((await flash(ask)).map(sent), JSON.stringify(ask)).toEqual([MEDIUM]);
    }
    expect(switchLines()).toContainEqual(
      expect.stringContaining(
        `${POLICY}=effort:medium: effort medium, by the wire's published ladder`
      )
    );
  });

  test("default:high fills an absent effort; one the client sent is kept", async () => {
    setPolicy("default:high");
    expect((await flash()).map(sent)).toEqual([{ ...ON_MAX, output_config: { effort: "high" } }]);
    expect((await flash({ output_config: { effort: "low" } })).map(sent)).toEqual([LOW]);
  });

  test("forced: the wire's own on switch, at the ladder's default", async () => {
    setPolicy("forced");
    for (const ask of [{}, askedOff]) {
      expect((await flash(ask)).map(sent), JSON.stringify(ask)).toEqual([ON_MAX]);
    }
    expect(switchLines()).toContainEqual(
      expect.stringContaining(`${POLICY}=forced: reasoning on, by the wire's own switch`)
    );
  });

  test("disabled: the model cannot be turned off — on, at the least effort, and the log says it", async () => {
    setPolicy("disabled");
    for (const ask of [{}, askedOff, eager]) {
      expect((await flash(ask)).map(sent), JSON.stringify(ask)).toEqual([LOW]);
    }
    expect(logs).toContainEqual(
      expect.stringContaining(
        "reasoning cannot be turned off on this connection (disable not_applicable)"
      )
    );
    expect(switchLines()).toContainEqual(
      expect.stringContaining(
        `${POLICY}=disabled: the catalog publishes no off for this model: the wire's answer stands, nothing is tried`
      )
    );
  });

  test("passthrough: the request's own ask — a client's off lands on the same answer", async () => {
    setPolicy(undefined);
    expect((await flash()).map(sent)).toEqual([ON_MAX]);
    expect((await flash(askedOff)).map(sent)).toEqual([LOW]);
    expect(switchLines()).toEqual([]);
  });

  test("one reader per path: on a known wire the dialect's request half stays silent", async () => {
    setPolicy("disabled");
    await through(...CODING);
    expect(logs.filter((line) => line.includes("[MiniMaxModelDialect]"))).toEqual([]);
    expect(switchLines().length).toBeGreaterThan(0);
  });

  test("a gateway is not the vendor's own API: nothing is tried, the wire's answer stands", async () => {
    const GATEWAY = ["openrouter", "minimax/minimax-m3.1-flash"] as const;
    const on = () => through(...GATEWAY, {}, { path: flashCatalogPath });
    const ON = { max_tokens: 32000, reasoning: { enabled: true, effort: "max" } };
    const LEAST = { max_tokens: 32000, reasoning: { enabled: true, effort: "low" } };

    setPolicy(undefined);
    expect((await on()).map(sent)).toEqual([ON]);

    // The off it cannot write: the wire's own answer, nothing tried.
    setPolicy("disabled");
    expect((await on()).map(sent)).toEqual([LEAST]);
    expect(switchLines()).toContainEqual(
      expect.stringContaining(
        `${POLICY}=disabled: the catalog publishes no off for this model: the wire's answer stands, nothing is tried`
      )
    );

    // The depth: on the gateway's own published ladder, and only there.
    setPolicy("effort:medium");
    expect((await on()).map(sent)).toEqual([
      { max_tokens: 32000, reasoning: { enabled: true, effort: "medium" } },
    ]);
  });
});
