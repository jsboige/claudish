/**
 * #1872 — the client's `chat_template_kwargs.reasoning_effort` reaches a
 * CUSTOM openai-sse endpoint, verbatim; every other serving lane does not get
 * it.
 *
 * The value is the ENGINE's own depth knob (vLLM and its kin), not OpenAI's
 * budget knob: the converter folds only the top-level `reasoning_effort` into
 * the house `thinking` budget (#435), so the nested field used to be dropped at
 * the edge. Measured 22/12 on `main`: 296 output tokens through the hub against
 * 117 for the same ask direct — the engine applied its own default because the
 * field never arrived.
 *
 * Route-level like proxy-server-openai-ingress-response-format.test.ts: the
 * REAL routes on a loopback port, endpoints registered through the real
 * loader, the OUTBOUND body read at the intercepted proxy→upstream leg.
 *
 * The last describe block is the CONTEXT, not the port: on this branch a
 * custom endpoint DECLARES its wire, and the declaration carries the depth
 * mapping (#667) and the off-switch (#783) — those two are main's
 * option-shaped seams, and this base expresses them in the endpoint's config.
 * Measured on the base: D2 and D3 are GREEN there (the declaration alone
 * carries an off-switch, and a thinking-off ask as a depth), while D1 is RED —
 * the declared effort path has nothing to write, because the field never
 * arrives. That is the port's own gap, in its clearest form.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { resetFailoverForTests } from "./fork/failover.js";
import { createRelayState } from "./fork/server/relay.js";
import { convertOpenAIRequestToAnthropic } from "./handlers/shared/format/openai-request-to-anthropic.js";
import { createProxyServer } from "./proxy-server.js";
import type { ProxyServer } from "./types.js";

const ENGINE_BASE = "http://127.0.0.1:14995"; // fake engine (prefix-intercepted, never bound)
const HUB_BASE = "http://127.0.0.1:14996"; // fake hub (prefix-intercepted, never bound)
/** A built-in provider on the OpenAI wire that needs no cloud catalog. */
const BUILTIN_BASE = `${ENGINE_BASE}/ol`;
const NATIVE_MESSAGES_URL = "https://api.anthropic.com/v1/messages";
/** A Claude Code login-shaped Bearer: v15 signs a subscription request with nothing else. */
const NATIVE_AUTH = { authorization: "Bearer sk-ant-oat01-fake-client-oauth-1872" };

const CONFIG_DIR = join(homedir(), ".claudish");
const REAL_CONFIG_PATH = join(CONFIG_DIR, "config.json");
let configBackup: string | null = null;
let configExisted = false;

// Same hermeticism contract as proxy-server-openai-ingress-response-format.test.ts.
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
  "OLLAMA_BASE_URL",
  "OLLAMA_HOST",
];
const savedEnv: Record<string, string | undefined> = {};

let activeProxy: ProxyServer | null = null;
let proxyPort = 0;
const realFetch = globalThis.fetch;
const realConsoleLog = console.log.bind(console);
let consoleLines: string[] = [];

interface Hit {
  url: string;
  body: Record<string, any>;
  raw: string;
}
let hits: Hit[] = [];
/** Per-test override, keyed by a URL fragment. */
let answers: Record<string, () => Response> = {};

const chunk = (delta: unknown, finish: string | null) =>
  `data: ${JSON.stringify({ id: "chatcmpl-e", object: "chat.completion.chunk", created: 1, model: "fake", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;

const sseResponse = (text: string) =>
  new Response(text, { status: 200, headers: { "content-type": "text/event-stream" } });

const openaiAnswer = () =>
  sseResponse(
    `${chunk({ role: "assistant", content: "SERVED" }, null)}${chunk({}, "stop")}data: [DONE]\n\n`
  );

function anthropicAnswer(): Response {
  const frame = (event: string, data: unknown) =>
    `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  return sseResponse(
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
      frame("message_stop", { type: "message_stop" })
  );
}

/** Anthropic's answer to a request that did not ask for a stream. */
const anthropicJsonAnswer = () =>
  new Response(
    JSON.stringify({
      id: "msg_e",
      type: "message",
      role: "assistant",
      model: "fake",
      content: [{ type: "text", text: "SERVED" }],
      stop_reason: "end_turn",
      stop_sequence: null,
      usage: { input_tokens: 1, output_tokens: 6 },
    }),
    { status: 200, headers: { "content-type": "application/json" } }
  );

/** The relay may gzip what it forwards; read either form. */
function bodyText(body: unknown): string {
  if (typeof body === "string") return body;
  const bytes = Buffer.from(body as Uint8Array);
  return (bytes[0] === 0x1f && bytes[1] === 0x8b ? gunzipSync(bytes) : bytes).toString("utf-8");
}

beforeEach(() => {
  configExisted = existsSync(REAL_CONFIG_PATH);
  configBackup = configExisted ? readFileSync(REAL_CONFIG_PATH, "utf-8") : null;
  mkdirSync(CONFIG_DIR, { recursive: true });
  hits = [];
  answers = {};
  consoleLines = [];
  for (const k of SANDBOX_ENV_KEYS) {
    savedEnv[k] = process.env[k];
    delete process.env[k];
  }
  globalThis.fetch = (async (input: any, init?: RequestInit) => {
    const url = typeof input === "string" ? input : String(input?.url ?? input?.href ?? "");
    const intercepted =
      url.startsWith(ENGINE_BASE) ||
      url.startsWith(HUB_BASE) ||
      url.startsWith("https://api.openai.com/") ||
      // the native lane: intercepted here, never the network
      url.startsWith("https://api.anthropic.com/");
    if (!intercepted) return realFetch(input, init);
    const raw = bodyText(init?.body ?? "");
    let body: Record<string, any> = {};
    try {
      body = JSON.parse(raw);
    } catch {
      // kept verbatim in `raw`
    }
    hits.push({ url, body, raw });
    const override = Object.entries(answers).find(([fragment]) => url.includes(fragment));
    if (override) return override[1]();
    return url.includes("/v1/messages") ? anthropicAnswer() : openaiAnswer();
  }) as typeof fetch;
  console.log = ((...args: any[]) => {
    consoleLines.push(args.map(String).join(" "));
    realConsoleLog(...args);
  }) as typeof console.log;
});

afterEach(async () => {
  console.log = realConsoleLog;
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
  resetFailoverForTests();
});

const simple = (path: string, format: "openai" | "anthropic", wire?: unknown) => ({
  kind: "simple",
  url: `${ENGINE_BASE}/${path}/v1`,
  format,
  apiKey: "test-key",
  ...(wire ? { wire } : {}),
});

async function spin(
  customEndpoints: Record<string, unknown>,
  extra: { modelMap?: Record<string, string>; relayUpstream?: string } = {}
): Promise<void> {
  writeFileSync(REAL_CONFIG_PATH, JSON.stringify({ customEndpoints }), "utf-8");
  activeProxy = await createProxyServer(0, undefined, undefined, false, undefined, extra.modelMap, {
    callerAuth: "network",
    quiet: true,
    ...(extra.relayUpstream ? { relay: createRelayState({ upstream: extra.relayUpstream }) } : {}),
  });
  proxyPort = activeProxy.port;
}

const spinEngine = () => spin({ "rf-vllm": simple("oa", "openai") });
const MODEL = "rf-vllm@swift-1.5-27b";

const send = (body: Record<string, unknown>, headers: Record<string, string> = {}) =>
  realFetch(`http://127.0.0.1:${proxyPort}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", connection: "close", ...headers },
    body: JSON.stringify({
      model: MODEL,
      stream: true,
      messages: [{ role: "user", content: "how deep?" }],
      ...body,
    }),
  });

async function post(
  body: Record<string, unknown>,
  headers: Record<string, string> = {}
): Promise<Response> {
  const res = await send(body, headers);
  const text = await res.text();
  expect(res.status).toBe(200);
  expect(text).toContain("SERVED");
  return res;
}

/** One request, one upstream call: its body. */
async function wireFor(
  body: Record<string, unknown>,
  headers: Record<string, string> = {}
): Promise<Hit> {
  hits = [];
  await post(body, headers);
  expect(hits.length).toBe(1);
  return hits[0];
}

const effortLines = () => consoleLines.filter((l) => l.includes("[Effort]"));

describe("#1872 — the client's own depth knob reaches a custom endpoint", () => {
  test("R1: the nested level is written on the wire, verbatim", async () => {
    await spinEngine();
    for (const level of ["minimal", "low", "medium", "high", "xhigh", "max"]) {
      const { body } = await wireFor({ chat_template_kwargs: { reasoning_effort: level } });
      expect(body.chat_template_kwargs).toEqual({ reasoning_effort: level });
    }
  }, 30_000);

  test("R2: streamed and not streamed", async () => {
    await spinEngine();
    for (const stream of [true, false]) {
      const { body } = await wireFor({
        stream,
        chat_template_kwargs: { reasoning_effort: "low" },
      });
      expect(body.chat_template_kwargs).toEqual({ reasoning_effort: "low" });
    }
  }, 30_000);

  test("R3: an unknown level is dropped, the request is still served, one line says so", async () => {
    await spinEngine();
    const refused = ["banana", "HIGH", "", 42, true, null, { level: "low" }];
    for (const bad of refused) {
      consoleLines = [];
      const { body } = await wireFor({
        chat_template_kwargs: { reasoning_effort: bad },
      });
      expect(body.chat_template_kwargs).toBeUndefined();
      expect(effortLines().length).toBe(1);
      expect(effortLines()[0]).toContain("chat_template_kwargs.reasoning_effort dropped");
      // #1999 on this base: the line names the JS type of the value, never its content.
      expect(effortLines()[0]).toContain(`(got ${typeof bad})`);
    }
  }, 30_000);

  test("R4: the converted (Anthropic) body keeps today's shape: it carries nothing of the field", () => {
    const converted = convertOpenAIRequestToAnthropic({
      model: MODEL,
      messages: [{ role: "user", content: "how deep?" }],
      chat_template_kwargs: { reasoning_effort: "low" },
    } as any);
    expect(JSON.stringify(converted)).not.toContain("reasoning_effort");
    expect(JSON.stringify(converted)).not.toContain("chat_template_kwargs");
  });

  test("R5: absent: nothing written, nothing logged", async () => {
    await spinEngine();
    for (const body of [{}, { chat_template_kwargs: {} }, { chat_template_kwargs: { other: 1 } }]) {
      const hit = await wireFor(body);
      expect(hit.raw).not.toContain("chat_template_kwargs");
    }
    expect(effortLines()).toEqual([]);
  }, 30_000);

  test("R6: a sibling key of the client's own is left to the endpoint's declaration", async () => {
    // The depth is carried; the OFF-switch is the endpoint's declaration on this
    // branch (see the last describe block). Only the depth travels here.
    await spinEngine();
    const { body } = await wireFor({
      chat_template_kwargs: { reasoning_effort: "low", enable_thinking: false },
    });
    expect(body.chat_template_kwargs).toEqual({ reasoning_effort: "low" });
  }, 30_000);
});

describe("#1872 — every other serving lane: not sent", () => {
  test("R7: an anthropic-wire custom endpoint receives nothing of it", async () => {
    await spin({ "rf-anth": simple("an", "anthropic") });
    const { raw } = await wireFor({
      model: "rf-anth@swift-1.5-27b",
      chat_template_kwargs: { reasoning_effort: "low" },
    });
    expect(raw).not.toContain("reasoning_effort");
    expect(raw).not.toContain("chat_template_kwargs");
  }, 30_000);

  test("R8: a custom openai transport whose declared wire is Anthropic receives nothing", async () => {
    answers["/agg/"] = anthropicAnswer;
    await spin({
      "rf-agg": {
        kind: "complex",
        displayName: "agg-anthropic",
        transport: "openai",
        baseUrl: `${ENGINE_BASE}/agg/v1`,
        apiKey: "test-key",
        streamFormat: "anthropic-sse",
      },
    });
    const { raw } = await wireFor({
      model: "rf-agg@some-model",
      chat_template_kwargs: { reasoning_effort: "low" },
    });
    expect(raw).not.toContain("reasoning_effort");
    expect(raw).not.toContain("chat_template_kwargs");
  }, 30_000);

  test("R9: a BUILT-IN openai-sse provider is not a custom endpoint: same bytes as without the field", async () => {
    // A local provider: on this branch a catalog provider (`oai@`) is routed by
    // the cloud catalog, which a sandboxed home does not carry.
    process.env.OLLAMA_BASE_URL = BUILTIN_BASE;
    answers["/ol/api/"] = () =>
      new Response(JSON.stringify({ models: [{ name: "llama3.2" }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    await spin({});
    const chatHit = async (body: Record<string, unknown>) => {
      hits = [];
      await post({ model: "ollama@llama3.2", ...body });
      const chat = hits.filter((h) => h.url.includes("/chat/completions"));
      expect(chat.length).toBe(1);
      return chat[0];
    };
    const without = await chatHit({});
    const withField = await chatHit({ chat_template_kwargs: { reasoning_effort: "low" } });
    expect(withField.url).toStartWith(BUILTIN_BASE);
    expect(withField.raw).toBe(without.raw);
  }, 30_000);

  test("R10: the native Anthropic lane receives nothing of it", async () => {
    await spin({});
    answers["api.anthropic.com"] = () =>
      hits[hits.length - 1].body.stream === true ? anthropicAnswer() : anthropicJsonAnswer();
    for (const stream of [true, false]) {
      const { url, raw } = await wireFor(
        { model: "claude-sonnet-5", stream, chat_template_kwargs: { reasoning_effort: "low" } },
        NATIVE_AUTH
      );
      expect(url).toBe(NATIVE_MESSAGES_URL);
      expect(raw).not.toContain("reasoning_effort");
      expect(raw).not.toContain("chat_template_kwargs");
    }
  }, 30_000);
});

describe("#1872 — the CONTEXT: what the endpoint's DECLARED wire already carries", () => {
  // On this branch a custom endpoint declares its wire, and step 5w shapes the
  // request from that declaration. The depth mapping (#667) and the off-switch
  // (#783) are therefore expressible in the endpoint's config — these pins are
  // green on the base too, and they are here so a reader sees what the port
  // does NOT carry (main's option-shaped seams) and why.
  const declaredEffort = {
    reasoning: { effort: { path: "/chat_template_kwargs/reasoning_effort" } },
  };
  const declaredOffSwitch = {
    reasoning: { disable: [{ path: "/chat_template_kwargs/enable_thinking", value: false }] },
  };
  const declaredOffDepth = {
    reasoning: { disable: [{ path: "/chat_template_kwargs/reasoning_effort", value: "low" }] },
  };

  test("D1: the declared effort path carries the client's depth (#667's mapping, by declaration)", async () => {
    await spin({ "rf-eff": simple("oa", "openai", declaredEffort) });
    const { body } = await wireFor({
      model: "rf-eff@swift-1.5-27b",
      chat_template_kwargs: { reasoning_effort: "low" },
    });
    expect(body.chat_template_kwargs).toEqual({ reasoning_effort: "low" });
  }, 30_000);

  test("D2: the declared off-switch carries a thinking-off ask (#783, by declaration)", async () => {
    await spin({ "rf-off": simple("oa", "openai", declaredOffSwitch) });
    const { body } = await wireFor({
      model: "rf-off@swift-1.5-27b",
      enable_thinking: false,
    });
    expect(body.chat_template_kwargs).toEqual({ enable_thinking: false });
  }, 30_000);

  test("D3: a thinking-off ask may be a DEPTH — the endpoint names the level (by declaration)", async () => {
    await spin({ "rf-depth": simple("oa", "openai", declaredOffDepth) });
    const { body } = await wireFor({
      model: "rf-depth@swift-1.5-27b",
      enable_thinking: false,
    });
    expect(body.chat_template_kwargs).toEqual({ reasoning_effort: "low" });
  }, 30_000);
});
