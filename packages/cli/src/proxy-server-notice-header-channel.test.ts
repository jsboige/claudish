/**
 * #1875 — route-level pin: a programmatic client on `/v1/messages` asks for
 * the header channel with `x-claudish-notice: header`.
 *
 * Measured 2026-12-22 on the hub: roo-state-manager calls `/v1/messages` for
 * its dashboard condensation, a failover walk fired, and the in-content notice
 * was stored in the shared `workspace-claudish` dashboard summary. The route no
 * longer separates the consumer classes: the notice channel is the route's
 * DEFAULT, and this header opts a `/v1/messages` request into the header
 * channel — `x-claudish-failover-notice` response header (base64 UTF-8), the
 * content left EXACTLY the model's own, streamed or not.
 *
 * Harness contract copied from proxy-server-openai-notice.test.ts: the REAL
 * route in-process (createProxyServer on an ephemeral loopback port), the
 * failover cascade ARMED on a fake custom endpoint, the proxy→endpoint fetch
 * intercepted (never Bun.serve, #604), the client→proxy leg on the real
 * network. The reference body is a DIRECT request to the same endpoint (no
 * role → no substitution, no notice) — the armed response must equal it byte
 * for byte.
 *
 * Mutation proof (AC8): drop the second argument in `noticePolicyForIngress`
 * (the policy ignores the header) and the first test goes red — content gains
 * the in-content banner and the notice header disappears.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { resetFailoverForTests } from "./fork/failover.js";
import { stripProxyOwnHeaders } from "./handlers/native-handler.js";
import { NOTICE_HEADER, noticeFromHeaderValue } from "./handlers/shared/failover-stream-notice.js";
import { createProxyServer } from "./proxy-server.js";
import { sandboxedHomePath } from "./test-support/sandboxed-home-path.js";
import type { ProxyServer } from "./types.js";

// ---- harness -----------------------------------------------------------------

let PROXY_PORT = 0;
const UPSTREAM_PORT = 19952;
const UPSTREAM_BASE = `http://127.0.0.1:${UPSTREAM_PORT}`;

const CONFIG_DIR = join(homedir(), ".claudish");
const REAL_CONFIG_PATH = sandboxedHomePath(join(CONFIG_DIR, "config.json"));
let configBackup: string | null = null;
let configExisted = false;

// Same hermeticism contract as proxy-server-openai-notice.test.ts.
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
  // #2004: the streaming-with-header pin opts the request-side note in; the
  // sandbox restores it (in one process a bare assignment would leak it).
  "CLAUDISH_FAILOVER_REQUEST_NOTE",
];
const savedEnv: Record<string, string | undefined> = {};

let activeProxy: ProxyServer | null = null;
const realFetch = globalThis.fetch;

/** The failover step: a custom endpoint served by the intercepted fetch. */
const STEP_MODEL = "notice-ep@fake-flash";
const ROLE_MODEL = "claude-sonnet-5";

interface UpstreamCall {
  url: string;
  headerNames: string[];
  body: string;
}
let upstreamCalls: UpstreamCall[] = [];

function headerEntries(h: any): [string, string][] {
  if (!h) return [];
  if (typeof h.entries === "function") {
    return [...h.entries()].map(([k, v]: [any, any]) => [String(k), String(v)]);
  }
  if (Array.isArray(h)) return h.map(([k, v]: [any, any]) => [String(k), String(v)]);
  return Object.entries(h).map(([k, v]) => [String(k), String(v)]);
}

function fakeUpstreamSSE(): Response {
  const chunk = (delta: any, finish_reason: string | null = null) =>
    `data: ${JSON.stringify({
      id: "chatcmpl-fake",
      object: "chat.completion.chunk",
      created: 1,
      model: "fake-flash",
      choices: [{ index: 0, delta, finish_reason }],
    })}\n\n`;
  const sse = `${chunk({ role: "assistant", content: "" })}${chunk({ content: "Hello from the substitute." })}${chunk({}, "stop")}data: [DONE]\n\n`;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(sse));
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

beforeEach(() => {
  configExisted = existsSync(REAL_CONFIG_PATH);
  configBackup = configExisted ? readFileSync(REAL_CONFIG_PATH, "utf-8") : null;
  mkdirSync(CONFIG_DIR, { recursive: true });
  writeFileSync(
    REAL_CONFIG_PATH,
    JSON.stringify({
      customEndpoints: {
        "notice-ep": {
          kind: "simple",
          url: `${UPSTREAM_BASE}/v1`,
          format: "openai",
          apiKey: "test-key",
        },
      },
    }),
    "utf-8"
  );
  for (const k of SANDBOX_ENV_KEYS) {
    savedEnv[k] = process.env[k];
    delete process.env[k];
  }
  upstreamCalls = [];
  // Intercept only the proxy→endpoint leg; the client→proxy leg keeps the real fetch.
  globalThis.fetch = (async (input: any, init: any) => {
    const url = typeof input === "string" ? input : String(input?.url ?? "");
    if (url.startsWith(UPSTREAM_BASE)) {
      const entries = headerEntries(init?.headers);
      upstreamCalls.push({
        url,
        headerNames: entries.map(([k]) => k.toLowerCase()),
        body: typeof init?.body === "string" ? init.body : "",
      });
      return fakeUpstreamSSE();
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
  resetFailoverForTests();
});

/** Spin the proxy, then arm the cascade on the fake provider. */
async function spinArmed(): Promise<void> {
  activeProxy = await createProxyServer(0, undefined, undefined, false, undefined, undefined, {
    quiet: true,
  });
  PROXY_PORT = activeProxy!.port;
  resetFailoverForTests({
    CLAUDISH_FAILOVER_SONNET: STEP_MODEL,
    CLAUDISH_FAILOVER_ACTIVE: "sonnet",
  });
}

/**
 * The ONLY bytes that differ between two identical responses are the generated
 * message id (`msg_<epoch-ms>_<random>`). Normalising it lets the comparison
 * stay byte-for-byte on everything else — frames, indices, model, usage.
 */
function normalizeMessageId(s: string): string {
  return s.replace(/msg_\d+_[a-z0-9]+/g, "msg_<id>");
}

async function askMessages(
  stream: boolean,
  opts: {
    model?: string;
    notice?: string;
    user?: string;
  } = {}
): Promise<Response> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    connection: "close",
  };
  if (opts.notice !== undefined) headers["x-claudish-notice"] = opts.notice;
  return realFetch(`http://127.0.0.1:${PROXY_PORT}/v1/messages`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      model: opts.model ?? ROLE_MODEL,
      max_tokens: 32,
      stream,
      ...(opts.user ? { metadata: { user_id: opts.user } } : {}),
      messages: [{ role: "user", content: "say hi" }],
    }),
  });
}

// ---- the pins -------------------------------------------------------------------

describe("#1875 — /v1/messages honours `x-claudish-notice: header`", () => {
  test("streaming with the header: content is the model's own, byte for byte; the notice decodes from the header", async () => {
    await spinArmed();
    // #2004: the request-side note is OPT-IN — this pin reads it upstream.
    process.env.CLAUDISH_FAILOVER_REQUEST_NOTE = "1";

    // Reference: the same endpoint asked DIRECTLY — roleFromModelName resolves
    // null on `notice-ep@fake-flash`, so no substitution and no notice.
    const refRes = await askMessages(true, { model: STEP_MODEL, user: "sess-hdr-ref-stream" });
    expect(refRes.status).toBe(200);
    expect(refRes.headers.get(NOTICE_HEADER)).toBeNull();
    const refText = await refRes.text();

    const res = await askMessages(true, { notice: "header", user: "sess-hdr-stream-1" });
    expect(res.status).toBe(200);
    const header = res.headers.get(NOTICE_HEADER);
    expect(header).toBeTruthy();
    expect(noticeFromHeaderValue(header!)).toContain("[claudish]");

    const text = await res.text();
    expect(text).not.toContain("[claudish]");
    expect(text).toContain("Hello from the substitute.");
    // byte for byte the model's own answer (message id aside, the one volatile byte)
    expect(normalizeMessageId(text)).toBe(normalizeMessageId(refText));

    // AC4 — the composed lane never forwards the header to the provider.
    expect(upstreamCalls.length).toBe(2);
    for (const call of upstreamCalls) {
      expect(call.headerNames).not.toContain("x-claudish-notice");
    }
    // AC6 — the request-side note (#747) went to the serving model, not to the client.
    const armedCall = upstreamCalls[1];
    expect(armedCall.body).toContain("[claudish] You are serving this session as");
    expect(upstreamCalls[0].body).not.toContain("[claudish]"); // control: the nominal carries none
  }, 30_000);

  test("stream: false with the header: the JSON message is the model's own, byte for byte; the notice decodes from the header", async () => {
    await spinArmed();

    const refRes = await askMessages(false, { model: STEP_MODEL, user: "sess-hdr-ref-json" });
    expect(refRes.status).toBe(200);
    expect(refRes.headers.get(NOTICE_HEADER)).toBeNull();
    const refText = await refRes.text();

    const res = await askMessages(false, { notice: "header", user: "sess-hdr-json-1" });
    expect(res.status).toBe(200);
    const header = res.headers.get(NOTICE_HEADER);
    expect(header).toBeTruthy();
    expect(noticeFromHeaderValue(header!)).toContain("[claudish]");

    const text = await res.text();
    expect(text).not.toContain("[claudish]");
    expect(normalizeMessageId(text)).toBe(normalizeMessageId(refText));
    const body: any = JSON.parse(text);
    expect(body.content).toEqual([{ type: "text", text: "Hello from the substitute." }]);
  }, 30_000);

  test("without the header: unchanged — the in-content notice stays (streaming block 0 and JSON), no notice header", async () => {
    await spinArmed();

    const streamRes = await askMessages(true, { user: "sess-content-stream-1" });
    expect(streamRes.status).toBe(200);
    expect(streamRes.headers.get(NOTICE_HEADER)).toBeNull();
    const streamText = await streamRes.text();
    expect(streamText).toContain("[claudish]");
    expect(streamText).toContain("Hello from the substitute.");

    const jsonRes = await askMessages(false, { user: "sess-content-json-1" });
    expect(jsonRes.status).toBe(200);
    expect(jsonRes.headers.get(NOTICE_HEADER)).toBeNull();
    const jsonText = await jsonRes.text();
    expect(jsonText).toContain("[claudish]");
    expect(JSON.stringify((JSON.parse(jsonText) as any).content)).toContain("[claudish]");
  }, 30_000);

  test("inert values (`1`, empty): treated as absent — in-content notice, no notice header", async () => {
    await spinArmed();

    for (const [i, value] of ["1", ""].entries()) {
      const res = await askMessages(true, { notice: value, user: `sess-inert-${i}` });
      expect(res.status).toBe(200);
      expect(res.headers.get(NOTICE_HEADER)).toBeNull();
      const text = await res.text();
      expect(text).toContain("[claudish]");
      expect(text).toContain("Hello from the substitute.");
    }
  }, 30_000);

  test("AC4 (native lane): stripProxyOwnHeaders removes x-claudish-notice and keeps the client's headers", () => {
    const headers: Record<string, string> = {
      authorization: "Bearer sk-ant-oat01-fake",
      "anthropic-version": "2023-06-01",
      "x-claudish-machine": "myia-po-2024",
      "x-claudish-notice": "header",
    };
    stripProxyOwnHeaders(headers);
    expect(headers["x-claudish-notice"]).toBeUndefined();
    expect(headers["x-claudish-machine"]).toBeUndefined();
    expect(headers.authorization).toBe("Bearer sk-ant-oat01-fake");
    expect(headers["anthropic-version"]).toBe("2023-06-01");
  });
});
