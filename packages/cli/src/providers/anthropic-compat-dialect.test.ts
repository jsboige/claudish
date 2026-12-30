/**
 * What the Anthropic-compatible profile SENDS for the two vendors that publish a
 * model constraint on that wire — the pins the #2059 review asked for.
 *
 * Review (myia-po-2025:claudish, 2026-12-28): "the guard is correct but no real
 * v15 request reaches it". `KimiModelDialect`'s k3.1-pro floor (#1551) lived in
 * two places, and neither sent it: a catalog connection of vendor `moonshotai`
 * installed the dialect, but step 5w then stripped `/thinking` and wrote the
 * wire's own decision; and the profile — the one composition that forwards the
 * client's `thinking` as it came — composed `DefaultAPIFormat`, so
 * `thinking.type:"disabled"` left as sent. MiniMax had the same hole one door
 * down: M3.1-Flash answers 400/2013 to that value (#585).
 *
 * Every assertion is on the OUTGOING BODY the handler hands to fetch (stubbed,
 * #604: no socket), never on a dialect called by hand — a hand-built pair is
 * what passed while the request still failed.
 *
 * Rows, and where each request is built:
 *
 *   profile (`anthropicCompatProfile`, no catalog connection; reached from the
 *   request path only when the registry has no route profile for the route):
 *     kimi-coding@k3.1-pro               disabled → enabled + budget
 *     kimi@k3.1-pro                      disabled → enabled + budget
 *     minimax-coding@MiniMax-M3.1-Flash  disabled → adaptive
 *     minimax@MiniMax-M3.1-Flash         disabled → adaptive
 *     kimi-coding@kimi-k2-0905-preview   disabled stays (per model, not family)
 *     minimax-coding@MiniMax-M3          disabled stays (M3 accepts the switch)
 *     z-ai@glm-5                         no dialect on this profile
 *     the way back: a dialect on this wire filters thinking blocks out
 *   request path (`createHandlerForProvider`), on the catalog fixture:
 *     a registry with no profile for the route → the profile → the floor holds
 *     an unpublished model → tried on the route's APIs → no `thinking`, no
 *     `max_tokens` (the API-only wire names neither)
 *     a published connection, Anthropic leg → the wire decides, the floor
 *     never reaches the upstream (why `ComposedHandler` keeps no Kimi arm)
 */

import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Hono } from "hono";
import { credentials } from "../auth/credentials/authority.js";
import type { ModelHandler } from "../handlers/types.js";
import { installStubFetch } from "../test-support/stub-fetch.js";
import { resolveConnection } from "./connection-resolver.js";
import type { KnownWire } from "./connection-wire.js";
import { getProviderByName, toRemoteProvider } from "./provider-definitions.js";
// Namespace on purpose: the file must LOAD on a tree without the helper, so
// the wire rows fail on their own assertion there (the red proof), not on a
// missing export.
import * as profiles from "./provider-profiles.js";
import { buildKnownWireHandler } from "./wire-handler.js";
import { TryInTurnHandler, _clearTryInTurnMemory, apiOnlyWire } from "./wire-try-in-turn.js";

type ProfileContext = Parameters<typeof profiles.createHandlerForProvider>[0];

const WIRE_FIXTURE = fileURLToPath(
  new URL("../test-fixtures/catalog-v3/wire-g-20261012101007285-7770c36e.json", import.meta.url)
);

/** An upstream answer on the Anthropic wire: one text block, after a thinking block when asked. */
function anthropicTail(withThinking = false): string {
  const frame = (event: string, data: unknown) =>
    `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  let index = 0;
  let blocks = "";
  if (withThinking) {
    blocks +=
      frame("content_block_start", {
        type: "content_block_start",
        index,
        content_block: { type: "thinking", thinking: "" },
      }) +
      frame("content_block_delta", {
        type: "content_block_delta",
        index,
        delta: { type: "thinking_delta", thinking: "let me think" },
      }) +
      frame("content_block_stop", { type: "content_block_stop", index });
    index += 1;
  }
  blocks +=
    frame("content_block_start", {
      type: "content_block_start",
      index,
      content_block: { type: "text", text: "" },
    }) +
    frame("content_block_delta", {
      type: "content_block_delta",
      index,
      delta: { type: "text_delta", text: "ok" },
    }) +
    frame("content_block_stop", { type: "content_block_stop", index });
  return (
    frame("message_start", {
      type: "message_start",
      message: {
        id: "msg_probe",
        type: "message",
        role: "assistant",
        model: "probe",
        content: [],
        stop_reason: null,
        usage: { input_tokens: 1, output_tokens: 0 },
      },
    }) +
    blocks +
    frame("message_delta", {
      type: "message_delta",
      delta: { stop_reason: "end_turn" },
      usage: { output_tokens: 1 },
    }) +
    frame("message_stop", { type: "message_stop" })
  );
}

/** The content blocks a client receives, in order — the `type` of every `content_block_start`. */
function blocksShownTo(stream: string): string[] {
  const types: string[] = [];
  for (const frameEvent of stream.split("\n\n")) {
    const data = frameEvent
      .split("\n")
      .find((line) => line.startsWith("data: "))
      ?.slice(6);
    if (!data) continue;
    const event = JSON.parse(data) as { type?: string; content_block?: { type?: string } };
    if (event.type === "content_block_start") types.push(String(event.content_block?.type));
  }
  return types;
}

interface Sent {
  /** Every URL the handler called. */
  urls: string[];
  /** Every JSON body the handler handed to fetch. */
  bodies: Record<string, unknown>[];
  /** What the client read: the response body, decoded. */
  stream: string;
}

/** Runs ONE request through `handler` and returns what it wrote to fetch and what the client read. */
async function send(
  handler: ModelHandler,
  request: Record<string, unknown>,
  upstream = anthropicTail()
): Promise<Sent> {
  const sent: Sent = { urls: [], bodies: [], stream: "" };
  const restore = installStubFetch(async (req) => {
    sent.urls.push(req.url);
    sent.bodies.push(JSON.parse(await req.text()) as Record<string, unknown>);
    return new Response(upstream, {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    });
  });
  // `kc@` signs from its own credential — the Kimi login, else this key — and
  // stops with 400 when it has neither. The sandboxed home holds no login, so
  // the key is what lets a `kimi-coding` row reach the stub.
  const savedKey = process.env.KIMI_CODING_API_KEY;
  process.env.KIMI_CODING_API_KEY = "coding-plan-fixture";
  // The credential memoizes its answer for the life of the process, an ABSENCE
  // included (`""` in `ApiKeyCredentialProvider`), and answers from that memo
  // before the environment is read again. A file that resolved `kimi-coding`
  // while this key was absent — the proxy server's readiness sweep does —
  // therefore leaves an empty memo behind for every file after it in the same
  // `bun test` process, and the key set here never reaches the wire. Forget
  // the memo on the way in, and on the way out so this fixture key outlives
  // no `send()`.
  credentials.invalidate("kimi-coding");
  try {
    const app = new Hono();
    app.post("/v1/messages", (ctx) => handler.handle(ctx, request as never));
    const res = await app.request("/v1/messages", {
      method: "POST",
      body: JSON.stringify(request),
      headers: { "content-type": "application/json" },
    });
    const answer = await res.text();
    if (sent.bodies.length === 0) {
      throw new Error(
        `the handler never called fetch (status ${res.status}): nothing was measured — ${answer.slice(0, 400)}`
      );
    }
    sent.stream = answer;
    return sent;
  } finally {
    restore();
    if (savedKey === undefined) delete process.env.KIMI_CODING_API_KEY;
    else process.env.KIMI_CODING_API_KEY = savedKey;
    credentials.invalidate("kimi-coding");
  }
}

function context(provider: string, modelName: string, catalogCachePath?: string): ProfileContext {
  return {
    provider: toRemoteProvider(getProviderByName(provider)!),
    modelName,
    targetModel: `${provider}@${modelName}`,
    apiKey: "test-key",
    port: 0,
    sharedOpts: {},
    ...(catalogCachePath ? { catalogCachePath } : {}),
  };
}

/** A Claude Code turn: the client's own `thinking`, one user message. */
function turn(thinking?: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  return {
    model: "probe",
    max_tokens: 7200,
    stream: true,
    ...(thinking ? { thinking } : {}),
    messages: [{ role: "user", content: "say ok" }],
    ...extra,
  };
}

const DISABLED = { type: "disabled" };

/** The profile's own handler for `provider@model` — the composition under test. */
async function profileHandler(provider: string, model: string): Promise<ModelHandler> {
  const handler = await profiles.anthropicCompatProfile.createHandler(context(provider, model));
  if (!handler) throw new Error(`anthropicCompatProfile built no handler for ${provider}@${model}`);
  return handler;
}

async function sendThroughProfile(
  provider: string,
  model: string,
  request: Record<string, unknown>,
  upstream = anthropicTail()
): Promise<Record<string, unknown>> {
  const handler = await profileHandler(provider, model);
  try {
    const sent = await send(handler, request, upstream);
    expect(sent.bodies).toHaveLength(1);
    return sent.bodies[0]!;
  } finally {
    await handler.shutdown();
  }
}

/** Runs ONE request through the profile and returns what the CLIENT read. */
async function readThroughProfile(
  provider: string,
  model: string,
  request: Record<string, unknown>,
  upstream = anthropicTail()
): Promise<string> {
  const handler = await profileHandler(provider, model);
  try {
    const sent = await send(handler, request, upstream);
    expect(sent.bodies).toHaveLength(1);
    return sent.stream;
  } finally {
    await handler.shutdown();
  }
}

/**
 * A copy of the wire fixture under a scratch directory, with `edit` applied.
 * The cache reader memoizes per path, so each copy is read on its own.
 */
function fixtureCopy(edit: (catalog: Record<string, any>) => void): {
  path: string;
  remove: () => void;
} {
  const dir = mkdtempSync(join(tmpdir(), "claudish-anthropic-compat-"));
  const path = join(dir, "wire.json");
  const catalog = JSON.parse(readFileSync(WIRE_FIXTURE, "utf-8")) as Record<string, any>;
  edit(catalog);
  writeFileSync(path, JSON.stringify(catalog));
  return { path, remove: () => rmSync(dir, { recursive: true, force: true }) };
}

describe("anthropicCompatDialect — by provider name, never by model name", () => {
  const dialectOf = (provider: string, model: string) =>
    (
      profiles as unknown as {
        anthropicCompatDialect?: (
          provider: string,
          model: string,
          wire?: "anthropic-sse"
        ) => { getName(): string } | undefined;
      }
    )
      .anthropicCompatDialect?.(provider, model, "anthropic-sse")
      ?.getName();

  test.each([
    ["minimax", "MiniMax-M3.1-Flash", "MiniMaxModelDialect"],
    ["minimax-coding", "MiniMax-M3", "MiniMaxModelDialect"],
    ["kimi", "k3.1-pro", "KimiModelDialect"],
    ["kimi-coding", "k3.1-pro", "KimiModelDialect"],
  ])("%s names the dialect of %s", (provider, model, expected) => {
    expect(dialectOf(provider, model)).toBe(expected);
  });

  test.each([
    // A model id `main`'s name factory would have matched: the PROVIDER
    // decides, so a host that is not the vendor's own gets the base rule.
    ["z-ai", "MiniMax-M3.1-Flash"],
    ["z-ai", "glm-5"],
    ["qwen-coding", "qwen3.7-plus"],
    ["qwen-token-plan", "kimi-k2-0905-preview"],
    ["qwen-payg", "MiniMax-M3"],
    ["anthropic", "claude-opus-5"],
  ])("%s names none for %s", (provider, model) => {
    expect(dialectOf(provider, model)).toBeUndefined();
  });
});

describe("the profile's wire — the floor holds where the client's `thinking` is sent as it came", () => {
  // Each row: provider, model, what must be on the wire for a client-disabled turn.
  const FLOORED: Array<[string, string, Record<string, unknown>]> = [
    ["kimi-coding", "k3.1-pro", { type: "enabled", budget_tokens: 2048 }],
    ["kimi", "k3.1-pro", { type: "enabled", budget_tokens: 2048 }],
    ["minimax-coding", "MiniMax-M3.1-Flash", { type: "adaptive" }],
    ["minimax", "MiniMax-M3.1-Flash", { type: "adaptive" }],
  ];

  test.each(FLOORED)(
    "%s@%s: a client-disabled turn leaves as %o",
    async (provider, model, sent) => {
      const body = await sendThroughProfile(provider, model, turn(DISABLED));
      expect(body.thinking).toEqual(sent);
    }
  );

  test.each([
    // Per model, not the family: only k3.1-pro was measured refusing.
    ["kimi-coding", "kimi-k2-0905-preview"],
    // M3 accepts the off switch (minimax-model-dialect.ts, applyFlashThinkingFloor).
    ["minimax-coding", "MiniMax-M3"],
    // No dialect on this profile for Z.AI: the base rule alone.
    ["z-ai", "glm-5"],
  ])("%s@%s: the client's disabled stays on the wire", async (provider, model) => {
    const body = await sendThroughProfile(provider, model, turn(DISABLED));
    expect(body.thinking).toEqual(DISABLED);
  });

  test("kimi-coding@k3.1-pro: the budget is clamped under the client's max_tokens", async () => {
    const body = await sendThroughProfile(
      "kimi-coding",
      "k3.1-pro",
      turn(DISABLED, { max_tokens: 1500 })
    );
    expect(body.thinking).toEqual({ type: "enabled", budget_tokens: 1499 });
  });

  test("kimi-coding@k3.1-pro: a client that already enabled thinking is not rewritten", async () => {
    const enabled = { type: "enabled", budget_tokens: 4096 };
    const body = await sendThroughProfile("kimi-coding", "k3.1-pro", turn(enabled));
    expect(body.thinking).toEqual(enabled);
  });

  // Stated consequences of the MiniMax dialect on this path — what `main` sent
  // there, and what the catalog path's vendor arm sends today.
  test("minimax@MiniMax-M3: the API's temperature range is enforced (0 → 0.01)", async () => {
    const body = await sendThroughProfile(
      "minimax",
      "MiniMax-M3",
      turn(DISABLED, { temperature: 0 })
    );
    expect(body.temperature).toBe(0.01);
  });

  test("minimax@MiniMax-M3: an effort level is MiniMax's own switch (high → adaptive)", async () => {
    const body = await sendThroughProfile(
      "minimax",
      "MiniMax-M3",
      turn(undefined, { output_config: { effort: "high" } })
    );
    expect(body.thinking).toEqual({ type: "adaptive" });
  });

  test("minimax@<a model the catalog does not know>: no image is sent (the dialect's default)", async () => {
    const request = turn(DISABLED);
    (request.messages[0] as Record<string, unknown>).content = [
      { type: "text", text: "what is this?" },
      { type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } },
    ];
    const body = await sendThroughProfile("minimax", "MiniMax-zz-unknown-probe", request);
    const blocks = (body.messages as Array<{ content: Array<{ type: string }> }>)[0]!.content;
    expect(blocks.map((block) => block.type)).not.toContain("image");
    expect(blocks.map((block) => block.type)).toContain("text");
  });
});

describe("the profile's response — a dialect on this wire filters thinking blocks out", () => {
  // The second effect of naming a dialect, on the way BACK. The stream parser
  // asks the dialect `shouldFilterThinking()`, whose base rule is the wire
  // itself (`anthropic-sse` → true): a thinking block the upstream sends is
  // not shown to the client, and the remaining blocks are re-numbered. Without
  // a dialect the Layer 1 converter answers, and it answers false.
  //
  // #2071, the second half of #239: the filter is the dialect's answer AND
  // the client not having asked. The first table used to send `enabled` and
  // assert `["text"]` for these two ids — pinning, as expected behaviour, the
  // loss of the very reasoning the client had requested.
  test.each([
    ["kimi-coding", "k3.1-pro"],
    ["minimax-coding", "MiniMax-M3.1-Flash"],
  ])("%s@%s: a client that did not ask gets no thinking block", async (provider, model) => {
    const stream = await readThroughProfile(provider, model, turn(), anthropicTail(true));
    expect(blocksShownTo(stream)).toEqual(["text"]);
  });

  test.each([
    // The dialect filters on this wire, but the client asked: the block is its
    // answer and is delivered.
    ["kimi-coding", "k3.1-pro"],
    ["minimax-coding", "MiniMax-M3.1-Flash"],
    // No dialect on this profile for these: the block is forwarded as it came.
    ["z-ai", "glm-5"],
    ["qwen-coding", "qwen3.7-plus"],
  ])("%s@%s: a client that asked for thinking receives the block", async (provider, model) => {
    const stream = await readThroughProfile(
      provider,
      model,
      turn({ type: "enabled", budget_tokens: 2048 }),
      anthropicTail(true)
    );
    expect(blocksShownTo(stream)).toEqual(["thinking", "text"]);
  });
});

describe("the request path — where it reaches that profile, and what it sends elsewhere", () => {
  function clearMemory() {
    _clearTryInTurnMemory();
  }

  test("a registry with no profile for the route: the request path builds the profile, and the floor holds", async () => {
    // The one condition on which `buildWireHandler` answers `not-wire-routed`
    // for a catalog provider: the connection is dropped at read (its route
    // profile is gone), no route profile is left to try, so the provider's own
    // profile serves. There the client's `thinking` is forwarded as it came.
    const copy = fixtureCopy((catalog) => {
      delete catalog.routeRegistry.registry.routes.moonshotai.profiles["kimi-code-subscription"];
    });
    clearMemory();
    try {
      const handler = await profiles.createHandlerForProvider(
        context("kimi-coding", "k3.1-pro", copy.path)
      );
      if (!handler) throw new Error("no handler");
      try {
        expect(handler).not.toBeInstanceOf(TryInTurnHandler);
        const sent = await send(handler, turn(DISABLED));
        expect(sent.bodies).toHaveLength(1);
        expect(sent.bodies[0]!.thinking).toEqual({ type: "enabled", budget_tokens: 2048 });
      } finally {
        await handler.shutdown();
      }
    } finally {
      clearMemory();
      copy.remove();
    }
  });

  test("an unpublished k3.1-pro: tried on the route's APIs, and no `thinking` field leaves", async () => {
    // What a real request does instead of the profile when the catalog does
    // not publish the model on the provider: each API in turn, on a wire that
    // establishes the API and nothing else. Reasoning is nobody's decision
    // there, so step 5w sends none — `disabled` included. Nor is the output
    // limit: the API-only wire names no limit field, so the client's
    // `max_tokens` is stripped and nothing is written back.
    clearMemory();
    const handler = await profiles.createHandlerForProvider(
      context("kimi-coding", "k3.1-pro", WIRE_FIXTURE)
    );
    if (!handler) throw new Error("no handler");
    try {
      expect(handler).toBeInstanceOf(TryInTurnHandler);
      const sent = await send(handler, turn(DISABLED));
      expect(sent.urls[0]).toMatch(/\/messages$/);
      expect(sent.bodies[0]).not.toHaveProperty("thinking");
      expect(sent.bodies[0]).not.toHaveProperty("max_tokens");
    } finally {
      await handler.shutdown();
      clearMemory();
    }
  });

  test("a published connection on its Anthropic leg: the floor never reaches the upstream", async () => {
    // `ComposedHandler` keeps no Kimi vendor arm for this reason. Step 5w
    // strips `/thinking` on every catalog connection — a known wire, or the
    // API-only wire a tried connection gets — then writes the wire's own
    // decision. A dialect's rewrite, whatever it was, is not what is sent.
    const resolution = resolveConnection("kimi-coding", "k3", WIRE_FIXTURE);
    if (!resolution.ok) throw new Error(resolution.reason);
    expect(resolution.connection.vendor).toBe("moonshotai");
    const wire = apiOnlyWire("anthropic-messages");
    const connection = {
      ...resolution.connection,
      wire,
      profile: {
        ...resolution.connection.profile,
        apis: {
          ...resolution.connection.profile.apis,
          "anthropic-messages": { baseUrl: "https://api.kimi.ai/coding/v1" },
        },
      },
    };
    const handler = buildKnownWireHandler(
      context("kimi-coding", "k3.1-pro", WIRE_FIXTURE),
      "kimi-coding",
      connection,
      wire
    );
    if (!handler) throw new Error("no handler on anthropic-messages");
    try {
      const sent = await send(handler, turn(DISABLED));
      expect(sent.bodies).toHaveLength(1);
      expect(sent.bodies[0]).not.toHaveProperty("thinking");
    } finally {
      await handler.shutdown();
    }
  });

  test("a published connection whose wire publishes the off switch: the wire's value is sent", async () => {
    // The wire has the last word on a catalog connection, over any model
    // floor. No Kimi connection publishes that switch today; if one does and
    // k3.1-pro refuses it, the correction belongs to the wire's data.
    const resolution = resolveConnection("kimi-coding", "k3", WIRE_FIXTURE);
    if (!resolution.ok) throw new Error(resolution.reason);
    const wire: KnownWire = {
      status: "known",
      api: "anthropic-messages",
      tokenParam: "max_tokens",
      toolsWithReasoning: "ok",
      reasoning: {
        status: "supported",
        enable: { status: "not_applicable" },
        disable: [{ path: "/thinking/type", value: "disabled" }],
        effort: { status: "not_applicable" },
        mode: { status: "not_applicable" },
      },
      speed: { status: "not_applicable" },
      evidence: [],
    };
    const connection = {
      ...resolution.connection,
      wire,
      profile: {
        ...resolution.connection.profile,
        apis: {
          ...resolution.connection.profile.apis,
          "anthropic-messages": { baseUrl: "https://api.kimi.ai/coding/v1" },
        },
      },
    };
    const handler = buildKnownWireHandler(
      context("kimi-coding", "k3.1-pro", WIRE_FIXTURE),
      "kimi-coding",
      connection,
      wire
    );
    if (!handler) throw new Error("no handler on anthropic-messages");
    try {
      const sent = await send(handler, turn(DISABLED));
      expect(sent.bodies).toHaveLength(1);
      expect(sent.bodies[0]!.thinking).toEqual(DISABLED);
    } finally {
      await handler.shutdown();
    }
  });
});

describe("the fixture key — this file's own credential hygiene", () => {
  test("a send() leaves no memo of the fixture key behind", async () => {
    await sendThroughProfile("kimi-coding", "k3.1-pro", turn(DISABLED));
    // Read AFTER the request, with the environment restored: a credential that
    // still held the fixture would sign with it. A fresh read signs with the
    // real key or not at all, so the pin holds in every environment.
    const auth = await credentials.getRequestAuth("kimi-coding", { model: "probe" });
    expect(auth.headers.Authorization).not.toBe("Bearer coding-plan-fixture");
  });
});
