/**
 * `providerConcurrency` on v14 (#641 R3c) — the cap read from the config
 * LIMITS the transport, on both sites that build a GLM transport.
 *
 * Parity with main, deliberately narrow: main reads the key in `glmProfile`
 * only, so this base reads it for `glm` and `glm-coding` only, at the two
 * places those two names get a transport — the profile (`glmProfile`, for what
 * the catalog does not route) and `transportFor` in `wire-handler.ts` (for
 * what it does: the hub's live lane). The negative pins carry the other half:
 * a `minimax-coding` entry does NOT cap MiniMax, exactly as on main
 * (`anthropicCompatProfile` never read the key) — a widening here would change
 * the hub's MiniMax lane and is the user's call, not a port's.
 *
 * The cap is only observable through the transport, so every behaviour pin
 * drives `enqueueRequest` against a gated upstream and counts how many fetches
 * START: with a cap of 1 the second one cannot start while the first holds the
 * slot. The default hold is the #1487 body hold, so the slot outlives the
 * headers — the pin says so rather than assuming it.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setConfigFileOverride } from "../config-override.js";
import { ComposedHandler } from "../handlers/composed-handler.js";
import type { ModelHandler } from "../handlers/types.js";
import { loadConfig, saveConfig } from "../profile-config.js";
import { resolveConnection } from "./connection-resolver.js";
import { providerConcurrencyCap } from "./provider-concurrency.js";
import { getProviderByName, toRemoteProvider } from "./provider-definitions.js";
import { type ProfileContext, createHandlerForProvider, glmProfile } from "./provider-profiles.js";
import { buildKnownWireHandler, buildWireHandler } from "./wire-handler.js";
import { apiOnlyWire } from "./wire-try-in-turn.js";

// `fileURLToPath`, never `.pathname`: on win32 the pathname form is not a
// path that exists (measured), so the fixture would silently not be found and
// every catalog lookup would fall through to the profile path.
const catalogCachePath = fileURLToPath(
  new URL("../test-fixtures/catalog-v3/wire-g-20261012101007285-7770c36e.json", import.meta.url)
);

let dir: string;
let file: string;
let previousQueue: string | undefined;
let previousHold: string | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "claudish-provider-concurrency-"));
  file = join(dir, "config.json");
  setConfigFileOverride(file);
  // The limiter is built only while the local-queue gate is open and the slot
  // is held to the body; pin the default configuration the hub ships.
  previousQueue = process.env.CLAUDISH_LOCAL_QUEUE_ENABLED;
  previousHold = process.env.CLAUDISH_CONCURRENCY_HOLD;
  delete process.env.CLAUDISH_LOCAL_QUEUE_ENABLED;
  delete process.env.CLAUDISH_CONCURRENCY_HOLD;
  writeFileSync(file, JSON.stringify({ profiles: {} }));
});

afterEach(() => {
  if (previousQueue === undefined) delete process.env.CLAUDISH_LOCAL_QUEUE_ENABLED;
  else process.env.CLAUDISH_LOCAL_QUEUE_ENABLED = previousQueue;
  if (previousHold === undefined) delete process.env.CLAUDISH_CONCURRENCY_HOLD;
  else process.env.CLAUDISH_CONCURRENCY_HOLD = previousHold;
  setConfigFileOverride(null);
  rmSync(dir, { recursive: true, force: true });
});

function writeCaps(caps: Record<string, unknown>): void {
  writeFileSync(file, JSON.stringify({ profiles: {}, providerConcurrency: caps }));
}

function context(provider: string, modelName: string): ProfileContext {
  return {
    provider: toRemoteProvider(getProviderByName(provider)!),
    modelName,
    targetModel: `${provider}@${modelName}`,
    apiKey: "test-key",
    port: 0,
    sharedOpts: {},
    catalogCachePath,
  };
}

interface Enqueueing {
  enqueueRequest: (
    fn: () => Promise<Response>,
    opts?: { signal?: AbortSignal; busyWaitMs?: number }
  ) => Promise<Response>;
}

/** The transport a ComposedHandler keeps (private field, read at runtime). */
function transportOf(handler: ModelHandler): Enqueueing {
  const transport = (handler as unknown as { provider?: Enqueueing }).provider;
  if (!transport || typeof transport.enqueueRequest !== "function") {
    throw new Error("handler carries no transport");
  }
  return transport;
}

/**
 * An upstream whose responses arrive only when released, counting how many
 * fetches have STARTED. Two starts while one slot is capped is the failure.
 */
function gatedUpstream(): {
  fetch: () => Promise<Response>;
  calls: () => number;
  release: () => void;
} {
  const gates: Array<() => void> = [];
  let calls = 0;
  return {
    fetch: () => {
      calls += 1;
      return new Promise<Response>((resolve) => {
        gates.push(() => resolve(new Response("ok")));
      });
    },
    calls: () => calls,
    release: () => gates.shift()?.(),
  };
}

const settle = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The profile site's handler for a GLM name — a factory may answer null; here it must not. */
function fromProfile(name: string): ModelHandler {
  const handler = glmProfile.createHandler(context(name, "glm-5.3"));
  if (!handler) throw new Error(`glmProfile built nothing for ${name}`);
  return handler;
}

/** Cap 1 limits the transport: the second fetch waits for the first's slot. */
async function expectCapped(handler: ModelHandler): Promise<void> {
  const transport = transportOf(handler);
  const upstream = gatedUpstream();
  try {
    const first = transport.enqueueRequest(upstream.fetch);
    await settle(50);
    expect(upstream.calls()).toBe(1);

    const second = transport.enqueueRequest(upstream.fetch);
    await settle(50);
    // The cap: #2 is queued behind #1, not sent.
    expect(upstream.calls()).toBe(1);

    upstream.release(); // #1's headers
    const r1 = await first;
    await settle(50);
    // #1487 (default config): the slot is held to the END of the body.
    expect(upstream.calls()).toBe(1);

    await r1.body?.cancel(); // body done → the slot goes back
    await settle(50);
    expect(upstream.calls()).toBe(2);

    upstream.release();
    const r2 = await second;
    await r2.body?.cancel();
  } finally {
    await handler.shutdown();
  }
}

/** No cap: both requests are in flight at once. */
async function expectUncapped(handler: ModelHandler): Promise<void> {
  const transport = transportOf(handler);
  const upstream = gatedUpstream();
  try {
    const first = transport.enqueueRequest(upstream.fetch);
    const second = transport.enqueueRequest(upstream.fetch);
    await settle(50);
    expect(upstream.calls()).toBe(2);

    upstream.release();
    upstream.release();
    const [r1, r2] = await Promise.all([first, second]);
    await r1.body?.cancel();
    await r2.body?.cancel();
  } finally {
    await handler.shutdown();
  }
}

describe("providerConcurrency — the loader keeps the key (#641 R3c)", () => {
  test("loadConfig preserves providerConcurrency through saveConfig round trips", () => {
    writeCaps({ "glm-coding": 4 });

    for (let cycle = 0; cycle < 3; cycle++) saveConfig(loadConfig());

    expect(loadConfig().providerConcurrency).toEqual({ "glm-coding": 4 });
    // The allowlist trap: dropped in loadConfig, the key is gone from DISK at
    // the first global save — this read is what makes that unshippable.
    expect(JSON.parse(readFileSync(file, "utf8")).providerConcurrency).toEqual({ "glm-coding": 4 });
  });

  test("an absent block stays absent", () => {
    expect(loadConfig().providerConcurrency).toBeUndefined();
  });

  test("the reader applies to glm and glm-coding only, and to numbers > 0 only", () => {
    writeCaps({ glm: 2, "glm-coding": 1, "minimax-coding": 3, deepseek: "4" });

    expect(providerConcurrencyCap("glm")).toBe(2);
    expect(providerConcurrencyCap("glm-coding")).toBe(1);
    // Not widened: main's other Anthropic-compatible providers never read it.
    expect(providerConcurrencyCap("minimax-coding")).toBeUndefined();
    expect(providerConcurrencyCap("deepseek")).toBeUndefined();
    expect(providerConcurrencyCap("glm")).toBe(2); // stable across reads
  });

  test.each([0, -1])("a cap of %p is no cap", (value) => {
    writeCaps({ "glm-coding": value });
    expect(providerConcurrencyCap("glm-coding")).toBeUndefined();
  });

  test("a malformed value is no cap, never a limiter", () => {
    writeCaps({ "glm-coding": "4" });
    expect(providerConcurrencyCap("glm-coding")).toBeUndefined();
  });
});

describe("providerConcurrency — the profile site honours the cap (#641 R3c)", () => {
  test.each(["glm", "glm-coding"])("glmProfile caps %s from the config", async (name) => {
    writeCaps({ [name]: 1 });
    await expectCapped(fromProfile(name));
  });
});

describe("providerConcurrency — the wire site honours the cap (#641 R3c)", () => {
  test.each(["glm", "glm-coding"])("transportFor caps %s from the config", async (name) => {
    writeCaps({ [name]: 1 });
    const wired = await buildWireHandler(context(name, "glm-5.3"), name);
    if (wired.kind !== "handler") throw new Error(JSON.stringify(wired));
    expect(wired.handler).toBeInstanceOf(ComposedHandler);
    await expectCapped(wired.handler);
  });

  test("the handler the hub's live lane gets is the capped one", async () => {
    writeCaps({ "glm-coding": 1 });
    const handler = await createHandlerForProvider(context("glm-coding", "glm-5.3"));
    if (!handler) throw new Error("no handler");
    expect(handler).toBeInstanceOf(ComposedHandler);
    await expectCapped(handler);
  });

  test("a GLM name built on the anthropic-messages wire is capped too", async () => {
    // The cap belongs to the PROVIDER (main's `glmProfile` never looked at a
    // wire), so it must ride whichever transport the catalog names. The seam
    // `tryInTurn` uses for a wire nobody established, with the profile extended
    // to publish that wire: the registry does not publish GLM there today,
    // which is exactly why the branch needs its own pin.
    writeCaps({ "glm-coding": 1 });
    const ctx = context("glm-coding", "glm-5.3");
    const resolution = resolveConnection("glm-coding", "glm-5.3", catalogCachePath);
    if (!resolution.ok) throw new Error(resolution.reason);
    const wire = apiOnlyWire("anthropic-messages");
    const connection = {
      ...resolution.connection,
      wire,
      profile: {
        ...resolution.connection.profile,
        apis: {
          ...resolution.connection.profile.apis,
          "anthropic-messages": { baseUrl: "https://api.z.ai/api/anthropic" },
        },
      },
    };
    const handler = buildKnownWireHandler(ctx, "glm-coding", connection, wire);
    if (!handler) throw new Error("no handler on anthropic-messages");
    expect(handler).toBeInstanceOf(ComposedHandler);
    await expectCapped(handler);
  });
});

describe("providerConcurrency — the negatives that keep the read at parity (#641 R3c)", () => {
  test("no entry: the profile site is uncapped", async () => {
    await expectUncapped(fromProfile("glm-coding"));
  });

  test("no entry: the wire site is uncapped", async () => {
    const wired = await buildWireHandler(context("glm-coding", "glm-5.3"), "glm-coding");
    if (wired.kind !== "handler") throw new Error(JSON.stringify(wired));
    await expectUncapped(wired.handler);
  });

  test("a minimax-coding entry does not cap MiniMax", async () => {
    writeCaps({ "minimax-coding": 1 });
    const handler = await createHandlerForProvider(context("minimax-coding", "minimax-m3"));
    if (!handler) throw new Error("no handler");
    await expectUncapped(handler);
  });

  test("a GLM entry does not cap another provider", async () => {
    writeCaps({ "glm-coding": 1 });
    const wired = await buildWireHandler(context("deepseek", "deepseek-v4.1-flash"), "deepseek");
    if (wired.kind !== "handler") throw new Error(JSON.stringify(wired));
    await expectUncapped(wired.handler);
  });
});
