/**
 * #1872 — the client's `chat_template_kwargs.reasoning_effort` is carried
 * end-to-end to a CUSTOM openai-sse endpoint, and "thinking off" ALSO writes
 * the depth knob on an endpoint that declares `reasoningEffortOff`.
 * A BUILT-IN provider that speaks the same wire receives nothing new (R17):
 * the lane gate is the custom endpoint's knob object, never the wire alone.
 *
 * Measured symptom (22/12, 04:00-04:40Z): the local `medium` engine's chat
 * template has no `enable_thinking` — it reads `reasoning_effort` (low to
 * xhigh; `none` answers 400). Direct to the engine, `reasoning_effort: low`
 * cost 117 output tokens (median of 5); through the hub the same ask cost 296,
 * because the ingress dropped the field and #783's `enable_thinking: false` is
 * a switch this engine ignores.
 *
 * Carriage: the value never touches the converted body — it rides the Hono
 * Context (set by the /v1/chat/completions route after conversion, read by
 * ComposedHandler's 5a-ter), so the body the native lane serializes and the
 * capture writes keep exactly today's keys and bytes. The write-back is
 * TOP-LEVEL under `chat_template_kwargs`, on a CUSTOM openai-sse endpoint ONLY:
 * never a budget, never another wire, never a built-in provider on the same
 * wire (R17). A native (/v1/messages) client carries nothing
 * new — no route sets the key there — and a native client that hand-writes a
 * look-alike `chat_template_kwargs` on a NON-OpenAI wire is served exactly as
 * today (R5).
 *
 * The harness is the route-level one of proxy-server-client-attribution.test.ts
 * (#682): the REAL `/v1/chat/completions` route on a loopback port, a custom
 * endpoint registered through the real loader, and the OUTBOUND body read at
 * the intercepted proxy→endpoint leg. A unit pin on the converter cannot see a
 * route that forgets to forward the field; a handler-only pin cannot see an
 * ingress that drops it.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { CLIENT_CHAT_TEMPLATE_REASONING_EFFORT_CONTEXT_KEY } from "./handlers/shared/format/openai-request-to-anthropic.js";
import { createProxyServer } from "./proxy-server.js";
import { sandboxedHomePath } from "./test-support/sandboxed-home-path.js";
import type { ProxyServer } from "./types.js";

const ENDPOINT = "effort-vllm";
const MODEL = `${ENDPOINT}@swift-1.5-27b`;
const NATIVE_ENDPOINT = "effort-anth";
const NATIVE_MODEL = `${NATIVE_ENDPOINT}@swift-1.5-27b`;
/** The BUILT-IN OpenAI profile (`oai@gpt-4o`): the same `openai-sse` wire, no knob object. */
const BUILTIN_MODEL = "oai@gpt-4o";
const BUILTIN_CHAT_COMPLETIONS_URL = "https://api.openai.com/v1/chat/completions";

let PROXY_PORT = 0;
const ENGINE_BASE = "http://127.0.0.1:14991";

const CONFIG_DIR = join(homedir(), ".claudish");
const REAL_CONFIG_PATH = sandboxedHomePath(join(CONFIG_DIR, "config.json"));
let configBackup: string | null = null;
let configExisted = false;

// Same hermeticism contract as proxy-server-client-attribution.test.ts (#682).
const SANDBOX_ENV_KEYS = [
  "ZAI_API_KEY",
  "ZAI_CODING_API_KEY",
  "GLM_API_KEY",
  "ZHIPU_API_KEY",
  "GLM_CODING_API_KEY",
  "MOONSHOT_API_KEY",
  "KIMI_API_KEY",
  "KIMI_CODING_API_KEY",
  "OPENAI_API_KEY",
  "OPENAI_CODEX_API_KEY",
  // The built-in OpenAI profile's documented base-URL override: unset, R17's
  // request goes to the profile's real host — the one this harness intercepts.
  "OPENAI_BASE_URL",
  "GEMINI_API_KEY",
  "OPENROUTER_API_KEY",
  "MINIMAX_API_KEY",
  "MINIMAX_CODING_API_KEY",
  "LITELLM_API_KEY",
  "POE_API_KEY",
  "DEEPSEEK_API_KEY",
  "CLAUDE_API_KEY",
  "ANTHROPIC_API_KEY",
  "CLAUDISH_NO_ANTHROPIC",
  "CLAUDISH_FAILOVER_ACTIVE",
  "CLAUDISH_PROXY_KEY",
  "CLAUDISH_PROXY_KEY_PREVIOUS",
  "CLAUDISH_CAPTURE_DIR",
  "CLAUDISH_RELAY_UPSTREAM",
];
const savedEnv: Record<string, string | undefined> = {};

let activeProxy: ProxyServer | null = null;
const realFetch = globalThis.fetch;

/** The engine-bound body, read at the intercepted proxy→engine leg. */
interface EngineBody {
  chat_template_kwargs?: Record<string, unknown>;
  enable_thinking?: boolean;
  [key: string]: unknown;
}

interface Hit {
  url: string;
  body: EngineBody;
  rawBody: string;
}
const hits: Hit[] = [];

/** One OpenAI-SSE upstream answer; enough for the route to finish the turn. */
function fakeEngineResponse(): Response {
  const chunk = (delta: unknown, finish: string | null) =>
    `data: ${JSON.stringify({ id: "chatcmpl-e", object: "chat.completion.chunk", created: 1, model: "fake", choices: [{ index: 0, delta, finish_reason: finish }] })}`;
  const sse = `${chunk({ role: "assistant", content: "SERVED" }, null)}\n\n${chunk({}, "stop")}\n\ndata: [DONE]\n\n`;
  return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
}

/** One Anthropic-SSE upstream answer, for the anthropic-wire endpoint (R5, R15). */
function fakeAnthropicResponse(): Response {
  const frame = (event: string, data: unknown) =>
    `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  const sse =
    frame("message_start", {
      type: "message_start",
      message: {
        id: "msg_e",
        type: "message",
        role: "assistant",
        model: "fake",
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 1 },
      },
    }) +
    frame("content_block_start", {
      type: "content_block_start",
      index: 0,
      content_block: { type: "text", text: "" },
    }) +
    frame("content_block_delta", {
      type: "content_block_delta",
      index: 0,
      delta: { type: "text_delta", text: "SERVED" },
    }) +
    frame("content_block_stop", { type: "content_block_stop", index: 0 }) +
    frame("message_delta", {
      type: "message_delta",
      delta: { stop_reason: "end_turn", stop_sequence: null },
      usage: { output_tokens: 6 },
    }) +
    frame("message_stop", { type: "message_stop" });
  return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
}

let armedOffLevel = false;
/**
 * R18: an endpoint built on the `openai` transport whose `streamFormat` says
 * the aggregator behind it answers on the Anthropic wire.
 */
let upstreamWire: "openai" | "anthropic" = "openai";

/** Is this fetch the proxy→upstream leg? R17 adds the built-in OpenAI profile's own host. */
function isUpstreamUrl(url: string): boolean {
  return url.startsWith(ENGINE_BASE) || url.startsWith("https://api.openai.com/");
}

/** The fake upstream's answer, on the wire the endpoint under test declares. */
function fakeUpstreamResponse(url: string): Response {
  if (url.includes("/v1/messages") || upstreamWire === "anthropic") return fakeAnthropicResponse();
  return fakeEngineResponse();
}

beforeEach(() => {
  configExisted = existsSync(REAL_CONFIG_PATH);
  configBackup = configExisted ? readFileSync(REAL_CONFIG_PATH, "utf-8") : null;
  mkdirSync(CONFIG_DIR, { recursive: true });
  hits.length = 0;
  upstreamWire = "openai";
  for (const k of SANDBOX_ENV_KEYS) {
    savedEnv[k] = process.env[k];
    delete process.env[k];
  }
  // Intercept the proxy→engine leg; client→proxy keeps the real fetch. R17
  // also intercepts the built-in OpenAI profile's own host, so no test in this
  // file can reach a network.
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url =
      typeof input === "string" ? input : String(input instanceof URL ? input.href : input.url);
    if (isUpstreamUrl(url)) {
      const rawBody = typeof init?.body === "string" ? init.body : String(init?.body ?? "");
      let body: EngineBody = {};
      try {
        body = JSON.parse(rawBody) as EngineBody;
      } catch {
        // A non-JSON body is kept verbatim in `rawBody`; `body` stays empty.
      }
      hits.push({ url, body, rawBody });
      return fakeUpstreamResponse(url);
    }
    return realFetch(input, init);
  }) as typeof fetch;
});

afterEach(async () => {
  globalThis.fetch = realFetch;
  if (activeProxy) {
    await activeProxy.shutdown();
    activeProxy = null;
  }
  if (configBackup !== null) {
    writeFileSync(REAL_CONFIG_PATH, configBackup, "utf-8");
  } else if (!configExisted && existsSync(REAL_CONFIG_PATH)) {
    try {
      rmSync(REAL_CONFIG_PATH);
    } catch {}
  }
  configBackup = null;
  configExisted = false;
  for (const k of SANDBOX_ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
});

/** HUB mode with ONE custom openai endpoint, `reasoningEffortOff` armed per test. */
async function spinHub(): Promise<void> {
  writeFileSync(
    REAL_CONFIG_PATH,
    JSON.stringify({
      customEndpoints: {
        [ENDPOINT]: {
          kind: "simple",
          url: `${ENGINE_BASE}/v1`,
          format: "openai",
          apiKey: "test-key",
          ...(armedOffLevel ? { reasoningEffortOff: "low" } : {}),
        },
      },
    }),
    "utf-8"
  );
  const proxy = await createProxyServer(0, undefined, undefined, false, undefined, undefined, {
    quiet: true,
  });
  activeProxy = proxy;
  PROXY_PORT = proxy.port;
}

async function postChatCompletions(body: Record<string, unknown>): Promise<Response> {
  return realFetch(`http://127.0.0.1:${PROXY_PORT}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", connection: "close" },
    body: JSON.stringify({
      model: MODEL,
      stream: true,
      messages: [{ role: "user", content: "say hi" }],
      ...body,
    }),
  });
}

/** Serve one OpenAI-ingress request and return the body the engine received. */
async function wireBodyFor(
  body: Record<string, unknown>
): Promise<{ wire: EngineBody; raw: string; status: number; url: string }> {
  const res = await postChatCompletions(body);
  await res.text();
  expect(res.status).toBe(200);
  // Exactly ONE new engine call per request: R2 and R3 serve several requests
  // inside a single test, so read the LAST hit and drain the buffer — a
  // whole-suite count here would read "2" for the second request of R2.
  expect(hits.length).toBeGreaterThan(0);
  const hit = hits[hits.length - 1];
  hits.length = 0;
  return { wire: hit.body, raw: hit.rawBody, status: res.status, url: hit.url };
}

describe("#1872 — the client's chat_template_kwargs.reasoning_effort reaches an openai-sse CUSTOM endpoint (route level)", () => {
  test("R1 predicate 1, no option: the client's value is carried UNCHANGED", async () => {
    armedOffLevel = false;
    await spinHub();
    const { wire } = await wireBodyFor({ chat_template_kwargs: { reasoning_effort: "low" } });
    expect(wire.chat_template_kwargs).toEqual({ reasoning_effort: "low" });
  }, 30_000);

  test("R2 every KNOWN level is verbatim — this is NOT the #667 mapping", async () => {
    armedOffLevel = false;
    await spinHub();
    for (const level of ["minimal", "low", "medium", "high", "xhigh", "max"]) {
      const { wire } = await wireBodyFor({ chat_template_kwargs: { reasoning_effort: level } });
      // #667 maps Claude Code's output_config.effort through a ladder
      // (high → xhigh, max → xhigh). A client that addressed the engine's OWN
      // knob by name gets it back untouched: `high` stays `high`, `max` stays
      // `max`, and `minimal` (unknown to the #667 ladder) is carried too.
      expect(wire.chat_template_kwargs?.reasoning_effort).toBe(level);
    }
  }, 30_000);

  test("R3 an unknown value is dropped with a debug log — served, no 400 from us, nothing on the wire", async () => {
    armedOffLevel = false;
    await spinHub();
    const { wire, status } = await wireBodyFor({
      chat_template_kwargs: { reasoning_effort: "ultra" },
    });
    expect(status).toBe(200);
    expect(wire.chat_template_kwargs).toBeUndefined();
    expect(wire.enable_thinking).toBeUndefined();
    const numeric = await wireBodyFor({ chat_template_kwargs: { reasoning_effort: 3 } });
    expect(numeric.status).toBe(200);
    expect(numeric.wire.chat_template_kwargs).toBeUndefined();
    // Case is part of the token: the accepted set is the union of this fork's
    // two effort tables, lowercase. `HIGH` is not a level the engine names, so
    // it is "unknown" — dropped and logged, never silently rewritten to `high`.
    const cased = await wireBodyFor({ chat_template_kwargs: { reasoning_effort: "HIGH" } });
    expect(cased.status).toBe(200);
    expect(cased.wire.chat_template_kwargs).toBeUndefined();
  }, 30_000);

  test("R4 no knob: no chat_template_kwargs, and nothing house-internal reaches the wire", async () => {
    armedOffLevel = false;
    await spinHub();
    const { wire, raw } = await wireBodyFor({});
    expect(wire.chat_template_kwargs).toBeUndefined();
    // The carriage is the Context, so no house-only key exists to leak — this
    // is the regression shape of the two earlier carriage designs (a string
    // key on the converted body would have been serialized by the native lane).
    expect(raw).not.toContain("__claudish");
    // No house key of this grain may reach the wire. Keep the key NAME in the
    // assertion too, imported from the module — a literal here would silently
    // stop matching the day the constant is renamed.
    expect(raw).not.toContain(CLIENT_CHAT_TEMPLATE_REASONING_EFFORT_CONTEXT_KEY);
    expect(raw).not.toContain("reasoning_effort");
  }, 30_000);

  test("R5 a native /v1/messages client on a NON-OpenAI wire is handed no new field — the stop condition", async () => {
    // The issue's stop condition: carrying the client's field must not change
    // what is sent to a provider other than an openai-sse custom endpoint. An
    // anthropic-wire custom endpoint takes NO effort option and no depth-knob
    // writer; a native client that hand-writes a look-alike field is served
    // exactly as today. The native lane also never sets the Context key.
    armedOffLevel = false;
    writeFileSync(
      REAL_CONFIG_PATH,
      JSON.stringify({
        customEndpoints: {
          [NATIVE_ENDPOINT]: {
            kind: "simple",
            url: `${ENGINE_BASE}/v1`,
            format: "anthropic",
            apiKey: "test-key",
          },
        },
      }),
      "utf-8"
    );
    const proxy = await createProxyServer(0, undefined, undefined, false, undefined, undefined, {
      quiet: true,
    });
    activeProxy = proxy;
    PROXY_PORT = proxy.port;
    const res = await realFetch(`http://127.0.0.1:${PROXY_PORT}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", connection: "close" },
      body: JSON.stringify({
        model: NATIVE_MODEL,
        stream: true,
        max_tokens: 64,
        messages: [{ role: "user", content: "say hi" }],
        chat_template_kwargs: { reasoning_effort: "low" },
      }),
    });
    await res.text();
    expect(res.status).toBe(200);
    expect(hits.length).toBe(1);
    expect(hits[0].body.chat_template_kwargs).toBeUndefined();
    expect(hits[0].rawBody).not.toContain("reasoning_effort");
  }, 30_000);
});

describe("#1872 — reasoningEffortOff armed: thinking off ALSO writes the depth knob; an explicit client value wins", () => {
  test("R6 predicate 2, top-level spelling: enable_thinking:false AND reasoning_effort:'low'", async () => {
    armedOffLevel = true;
    await spinHub();
    const { wire } = await wireBodyFor({ enable_thinking: false });
    expect(wire.chat_template_kwargs).toEqual({ enable_thinking: false, reasoning_effort: "low" });
  }, 30_000);

  test("R7 predicate 2, vLLM spelling: chat_template_kwargs.enable_thinking:false gets the same pair", async () => {
    armedOffLevel = true;
    await spinHub();
    const { wire } = await wireBodyFor({ chat_template_kwargs: { enable_thinking: false } });
    expect(wire.chat_template_kwargs).toEqual({ enable_thinking: false, reasoning_effort: "low" });
  }, 30_000);

  test("R8 an explicit client value WINS over the option's 'low' — mutation target", async () => {
    armedOffLevel = true;
    await spinHub();
    const { wire } = await wireBodyFor({
      enable_thinking: false,
      chat_template_kwargs: { reasoning_effort: "high" },
    });
    expect(wire.chat_template_kwargs).toEqual({ enable_thinking: false, reasoning_effort: "high" });
  }, 30_000);

  test("R9 without a thinking-off ask the option writes nothing on its own (#667 AC4 unchanged)", async () => {
    armedOffLevel = true;
    await spinHub();
    const { wire } = await wireBodyFor({});
    expect(wire.chat_template_kwargs).toBeUndefined();
  }, 30_000);

  test("R10 an explicit client value survives with the option armed and NO thinking ask", async () => {
    armedOffLevel = true;
    await spinHub();
    const { wire } = await wireBodyFor({ chat_template_kwargs: { reasoning_effort: "xhigh" } });
    expect(wire.chat_template_kwargs).toEqual({ reasoning_effort: "xhigh" });
  }, 30_000);
});

describe("#1872 — the option's off level is silent exactly where #783 is silent", () => {
  /** One COMPLEX openai endpoint — the only kind that can arm the two knobs these pins need. */
  async function spinComplex(opts: {
    model: string;
    displayName: string;
    streamFormat?: string;
    omitReasoningContent?: boolean;
  }): Promise<string> {
    writeFileSync(
      REAL_CONFIG_PATH,
      JSON.stringify({
        customEndpoints: {
          [ENDPOINT]: {
            kind: "complex",
            displayName: opts.displayName,
            transport: "openai",
            baseUrl: `${ENGINE_BASE}/v1`,
            apiKey: "test-key",
            streamFormat: opts.streamFormat,
            omitReasoningContent: opts.omitReasoningContent,
            reasoningEffortOff: "low",
          },
        },
      }),
      "utf-8"
    );
    const proxy = await createProxyServer(0, undefined, undefined, false, undefined, undefined, {
      quiet: true,
    });
    activeProxy = proxy;
    PROXY_PORT = proxy.port;
    return `${ENDPOINT}@${opts.model}`;
  }

  test("R13 omitReasoningContent: a strict-schema backend gets NEITHER new field", async () => {
    // The issue's skip: "skipped where #783 is already skipped
    // (omitReasoningContent, a dialect that encodes its own switch)". A
    // backend that answers 422 extra_forbidden must not be handed a second
    // unknown field just because an operator armed the off level.
    const model = await spinComplex({
      model: "some-model",
      displayName: "strict",
      omitReasoningContent: true,
    });
    const { wire, raw } = await wireBodyFor({ model, enable_thinking: false });
    expect(wire.chat_template_kwargs).toBeUndefined();
    expect(raw).not.toContain("reasoning_effort");
  }, 30_000);

  test("R15 STOP CONDITION: an OpenAI-ingress client's explicit value is NOT handed to a non-OpenAI wire", async () => {
    // The lane gate, not the Context key and not the wire alone: the ingress
    // sets the key for whatever model the request routes to, so the write-back
    // is confined to custom openai-sse endpoints. Keying on the key alone would
    // put a top-level `chat_template_kwargs` on an anthropic-sse body (this
    // pin); keying on the wire alone would leak it to a BUILT-IN openai-sse
    // provider (R17).
    writeFileSync(
      REAL_CONFIG_PATH,
      JSON.stringify({
        customEndpoints: {
          [NATIVE_ENDPOINT]: {
            kind: "simple",
            url: `${ENGINE_BASE}/v1`,
            format: "anthropic",
            apiKey: "test-key",
          },
        },
      }),
      "utf-8"
    );
    const proxy = await createProxyServer(0, undefined, undefined, false, undefined, undefined, {
      quiet: true,
    });
    activeProxy = proxy;
    PROXY_PORT = proxy.port;
    const { wire, raw, status } = await wireBodyFor({
      model: NATIVE_MODEL,
      chat_template_kwargs: { reasoning_effort: "low" },
    });
    expect(status).toBe(200);
    expect(wire.chat_template_kwargs).toBeUndefined();
    expect(raw).not.toContain("reasoning_effort");
    expect(raw).not.toContain("chat_template_kwargs");
  }, 30_000);

  test("R18 the WIRE conjunct: a knob-bearing endpoint on a NON-openai wire receives no chat_template_kwargs", async () => {
    // The lane gate alone does not hold this one. A complex endpoint on the
    // `openai` transport DOES take the knob object (the loader builds it there
    // whatever its declared wire), and `streamFormat: "anthropic-sse"` says
    // the aggregator behind it answers on the Anthropic wire. Only the wire
    // conjunct of 5a-ter's guard keeps the client's value off that body.
    // MUTATION: drop `this.resolveStreamFormat() === "openai-sse"` from the
    // guard and EXACTLY this pin goes red — R15 (simple anthropic endpoint,
    // no knob) and R16 (strict schema) are already held by the other two
    // conjuncts, so without this pin the wire conjunct would be unpinned.
    upstreamWire = "anthropic";
    const model = await spinComplex({
      model: "some-model",
      displayName: "agg-anthropic",
      streamFormat: "anthropic-sse",
    });
    const { wire, raw, status } = await wireBodyFor({
      model,
      chat_template_kwargs: { reasoning_effort: "low" },
    });
    // The control is the mutation, not the status line: under M6 the lane gate
    // PASSES (this handler has the knob), so the conjunct that was holding the
    // block closed here is the wire one — R18 is not R15 in another spelling.
    expect(status).toBe(200);
    expect(wire.chat_template_kwargs).toBeUndefined();
    expect(raw).not.toContain("reasoning_effort");
    expect(raw).not.toContain("chat_template_kwargs");
  }, 30_000);

  test("R16 omitReasoningContent: an explicit client value is not carried either — strict schema", async () => {
    const model = await spinComplex({
      model: "some-model",
      displayName: "strict",
      omitReasoningContent: true,
    });
    const { wire, raw } = await wireBodyFor({
      model,
      chat_template_kwargs: { reasoning_effort: "low" },
    });
    expect(wire.chat_template_kwargs).toBeUndefined();
    expect(raw).not.toContain("reasoning_effort");
  }, 30_000);

  test("R14 a dialect that encodes its own off-switch owns the ask: no second spelling beside it", async () => {
    // A Qwen model id selects the qwen dialect, which writes top-level
    // `enable_thinking`; the openai transport declares no streamFormat
    // override, so the parser still reads openai-sse — #783's `alreadyEncoded`
    // fires, and the off level must stay silent too (a second spelling next to
    // a working one is the 2026-08-19 `reasoning_effort`+`thinking_budget` 400).
    const model = await spinComplex({
      model: "qwen3-local",
      displayName: "qwen",
      streamFormat: "openai-sse",
    });
    const { wire, raw } = await wireBodyFor({ model, enable_thinking: false });
    expect(wire.enable_thinking).toBe(false);
    expect(wire.chat_template_kwargs).toBeUndefined();
    expect(raw).not.toContain("reasoning_effort");
  }, 30_000);
});

describe("#1872 — the lane gate: a built-in provider speaks the same wire and is NOT a custom endpoint", () => {
  test("R17 STOP CONDITION: a BUILT-IN openai-sse provider receives NO chat_template_kwargs — mutation target", async () => {
    // The 22/12 review measured the client's `reasoning_effort` reaching
    // ds@/or@/oai@/glm@/gc@ on the real route: the first 5a-ter gated on the
    // WIRE alone, which a built-in provider shares with the custom endpoint
    // this grain was written for. The lane gate is the knob object the
    // custom-endpoint loader creates; a built-in provider's handler has none.
    // MUTATION: drop `this.options.reasoningEffortKnob !== undefined` from
    // 5a-ter's guard and EXACTLY this pin goes red; R1–R16 and R18 stay green,
    // which is what tells a lane pin from another wire skip. (A cascade step
    // is not replayed here: the gate is judged on each handler's own options,
    // and no constructor outside the custom-endpoint loader passes the knob, so
    // a later built-in step meets the same absent knob — read in the code,
    // not measured by this pin.)
    process.env.OPENAI_API_KEY = "test-openai-key";
    writeFileSync(REAL_CONFIG_PATH, JSON.stringify({ customEndpoints: {} }), "utf-8");
    const proxy = await createProxyServer(0, undefined, undefined, false, undefined, undefined, {
      quiet: true,
    });
    activeProxy = proxy;
    PROXY_PORT = proxy.port;
    const withoutField = await wireBodyFor({ model: BUILTIN_MODEL });
    const withField = await wireBodyFor({
      model: BUILTIN_MODEL,
      chat_template_kwargs: { reasoning_effort: "low" },
    });
    // Control: both requests were SERVED by the built-in provider's own
    // endpoint — the real profile and host, intercepted — and the body was
    // read as JSON. An absence read on a refused request, an unreadable body
    // or another endpoint's hit proves nothing.
    expect(withoutField.url).toBe(BUILTIN_CHAT_COMPLETIONS_URL);
    expect(withField.url).toBe(BUILTIN_CHAT_COMPLETIONS_URL);
    expect(withField.status).toBe(200);
    expect(withoutField.wire.model).toBe("gpt-4o");
    expect(withField.wire.model).toBe("gpt-4o");
    expect(withField.wire.chat_template_kwargs).toBeUndefined();
    expect(withField.raw).not.toContain("chat_template_kwargs");
    // Today's bytes: the nested field changes nothing a built-in provider receives.
    expect(withField.raw).toBe(withoutField.raw);
  }, 30_000);
});

describe("#1872 — precedence against the ONE writer that runs before 5a-ter (#667, step 5a)", () => {
  /** Same endpoint with BOTH options armed: #667's mapping and the off level. */
  async function spinBothArmed(): Promise<void> {
    armedOffLevel = true;
    writeFileSync(
      REAL_CONFIG_PATH,
      JSON.stringify({
        customEndpoints: {
          [ENDPOINT]: {
            kind: "simple",
            url: `${ENGINE_BASE}/v1`,
            format: "openai",
            apiKey: "test-key",
            reasoningEffortOff: "low",
            effortTarget: "chat_template_kwargs.reasoning_effort",
          },
        },
      }),
      "utf-8"
    );
    const proxy = await createProxyServer(0, undefined, undefined, false, undefined, undefined, {
      quiet: true,
    });
    activeProxy = proxy;
    PROXY_PORT = proxy.port;
  }

  test("R11 OpenAI ingress: #667 never fires, so a client using BOTH knobs gets its depth knob verbatim", async () => {
    // #667 reads `output_config.effort` — a field the OpenAI ingress never
    // emits (the top-level `reasoning_effort` is the #435 BUDGET knob, a
    // different thing). So on this ingress the mapping and the carried value
    // cannot meet, and an endpoint that arms #667 for its native clients does
    // not distort what an OpenAI client asked by name.
    await spinBothArmed();
    const { wire } = await wireBodyFor({
      reasoning_effort: "low",
      chat_template_kwargs: { reasoning_effort: "high" },
    });
    expect(wire.chat_template_kwargs).toEqual({ reasoning_effort: "high" });
  }, 30_000);

  test("R12 native ingress: a #667 mapping already on the wire stands — the option's off level does not overwrite it", async () => {
    // The one place the two writers meet: a NATIVE client that asks thinking
    // off AND names an effort, on an endpoint with both options armed. #667
    // runs first (high → xhigh), #783 writes the switch, and 5a-ter finds a
    // value already on the wire and leaves it. Dropping that guard turns this
    // into `low`.
    await spinBothArmed();
    const res = await realFetch(`http://127.0.0.1:${PROXY_PORT}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", connection: "close" },
      body: JSON.stringify({
        model: MODEL,
        stream: true,
        max_tokens: 64,
        thinking: { type: "disabled" },
        output_config: { effort: "high" },
        messages: [{ role: "user", content: "say hi" }],
      }),
    });
    await res.text();
    expect(res.status).toBe(200);
    expect(hits.length).toBe(1);
    expect(hits[0].body.chat_template_kwargs).toEqual({
      enable_thinking: false,
      reasoning_effort: "xhigh",
    });
    expect(hits[0].rawBody).not.toContain(CLIENT_CHAT_TEMPLATE_REASONING_EFFORT_CONTEXT_KEY);
    hits.length = 0;
  }, 30_000);
});
