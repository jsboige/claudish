/**
 * #548 — route-level pin: a malformed body is a terminal 400 on all three
 * JSON ingresses: /v1/messages, /v1/messages/count_tokens and
 * /v1/chat/completions.
 *
 * Before: readRequestBody() / c.req.json() threw a SyntaxError inside each
 * route's try, the catches mapped only RoutingError to 400, and everything
 * else became a retryable 500 (logged as a server error, counted by relays
 * as `hub HTTP 500`). ai-01's review of #550 reproduced the 500 on BOTH other
 * routes — the original PR body's "already answers 400" claim was untested.
 *
 * Mutation proof: drop the parse/shape guard at the top of any one route =>
 * that route's empty / non-JSON / non-object cases go red (500), while its
 * valid-body case stays green (the guard must not touch a well-formed
 * request). No upstream is ever reached on the 400 paths (fetch counter 0).
 *
 * #1422 adds a second, independent guard to /v1/messages only: a VALID JSON
 * body without a usable `model`. Measured 2026-12-04 (`if (false)` in place of
 * the guard, run with fork/server/relay-keyless-forward.test.ts): the five
 * #1422 cases go red on a 500 (TypeError inside the cascade), the #548 cases
 * stay green, the well-formed case still flows (upstreamCalls 1) — 23 pass /
 * 6 fail across the two files. The placement half of the contract (guard above
 * the relay branch) is F5's job, in the only harness that can see a forward.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createProxyServer } from "./proxy-server.js";
import { isQuotaExhaustion, resetFailoverForTests } from "./fork/failover.js";
import type { ProxyServer } from "./types.js";

// #1702/#1719 — NO fixed port is claimed here. The proxy binds an ephemeral
// port (0) and its URL is taken from the running server (`ProxyServer.port`,
// which `createProxyServer` resolves from `server.address()`).
let PROXY_PORT = 0;

const SANDBOX_ENV_KEYS = [
  "ZAI_API_KEY", "ZAI_CODING_API_KEY", "GLM_API_KEY", "ZHIPU_API_KEY",
  "GLM_CODING_API_KEY", "MOONSHOT_API_KEY", "KIMI_API_KEY", "KIMI_CODING_API_KEY",
  "OPENAI_API_KEY", "OPENAI_CODEX_API_KEY", "GEMINI_API_KEY", "OPENROUTER_API_KEY",
  "MINIMAX_API_KEY", "MINIMAX_CODING_API_KEY", "LITELLM_API_KEY", "POE_API_KEY",
  "DEEPSEEK_API_KEY", "CLAUDE_API_KEY", "ANTHROPIC_API_KEY",
  "CLAUDISH_NO_ANTHROPIC", "CLAUDISH_FAILOVER_ACTIVE",
  "CLAUDISH_PROXY_KEY", "CLAUDISH_PROXY_KEY_PREVIOUS",
  "CLAUDISH_CAPTURE_DIR",
];
const savedEnv: Record<string, string | undefined> = {};

let activeProxy: ProxyServer | null = null;
const realFetch = globalThis.fetch;
let upstreamCalls = 0;

const HEADERS: Record<string, string> = {
  "Content-Type": "application/json",
  authorization: "Bearer sk-ant-oat01-fake-client-oauth-malformed-body-test",
  "anthropic-version": "2023-06-01",
};

async function postTo(path: string, body: string): Promise<Response> {
  return realFetch(`http://127.0.0.1:${PROXY_PORT}${path}`, {
    method: "POST",
    headers: { ...HEADERS, "connection": "close" },
    body,
  });
}

async function post(body: string): Promise<Response> {
  return postTo("/v1/messages", body);
}

beforeEach(async () => {
  for (const k of SANDBOX_ENV_KEYS) {
    savedEnv[k] = process.env[k];
    delete process.env[k];
  }
  upstreamCalls = 0;
  globalThis.fetch = (async (input: any, init: any) => {
    const url = typeof input === "string" ? input : String(input?.url ?? "");
    if (url.startsWith("https://api.anthropic.com/")) {
      upstreamCalls++;
      return new Response(
        JSON.stringify({
          id: "msg_malformed_fixture",
          type: "message",
          role: "assistant",
          content: [{ type: "text", text: "ok" }],
          model: "claude-sonnet-5",
          stop_reason: "end_turn",
          stop_sequence: null,
          usage: { input_tokens: 4, output_tokens: 2 },
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }
    return realFetch(input, init);
  }) as typeof fetch;
  const ephemeralProxy = await createProxyServer(0, undefined, undefined, false, undefined, undefined, {
    quiet: true,
  });
  activeProxy = ephemeralProxy;
  PROXY_PORT = ephemeralProxy.port;
});

afterEach(async () => {
  globalThis.fetch = realFetch;
  if (activeProxy) {
    await activeProxy.shutdown();
    activeProxy = null;
  }
  for (const k of SANDBOX_ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  resetFailoverForTests();
});

describe("#548 — malformed /v1/messages body is a terminal 400", () => {
  for (const [label, raw] of [
    ["empty body", ""],
    ["non-JSON body", "not json {"],
    ["JSON array", "[1,2,3]"],
    ["JSON null", "null"],
    ["JSON string", '"hello"'],
  ] as const) {
    test(`${label} -> 400 invalid_request_error, no upstream call`, async () => {
      const res = await post(raw);
      expect(res.status).toBe(400);
      const json = (await res.json()) as any;
      expect(json.type).toBe("error");
      expect(json.error.type).toBe("invalid_request_error");
      expect(upstreamCalls).toBe(0);
    });
  }

  test("a well-formed body still flows (the guard does not touch valid requests)", async () => {
    const res = await post(
      JSON.stringify({ model: "claude-sonnet-5", max_tokens: 8, messages: [{ role: "user", content: "ok" }] })
    );
    expect(res.status).toBe(200);
    expect(upstreamCalls).toBe(1);
  });
});

describe("#1422 — a valid JSON body without a usable model is a terminal 400, never a crash", () => {
  // Before: the body reached the cascade, `requestedModel.toLowerCase()` threw
  // a TypeError, and the handler's catch turned it into a 500 — measured on
  // po-2026 04/12 07:50:06Z with the literal body `{}` (the natural minimal
  // shape of an auth probe). Two of those 500s flip a NOMINAL sidecar to
  // AUTONOMOUS. The guard must answer below, before any handler resolution and
  // any upstream call — `upstreamCalls === 0` is that pin.
  for (const [label, raw] of [
    ["no model at all (the auth-probe body `{}`)", "{}"],
    [
      "the reproducer shape (messages + max_tokens, no model)",
      JSON.stringify({ messages: [{ role: "user", content: "x" }], max_tokens: 8 }),
    ],
    ["model null", JSON.stringify({ model: null, max_tokens: 8, messages: [{ role: "user", content: "x" }] })],
    ["model not a string", JSON.stringify({ model: 123, max_tokens: 8, messages: [{ role: "user", content: "x" }] })],
    ["model empty string", JSON.stringify({ model: "", max_tokens: 8, messages: [{ role: "user", content: "x" }] })],
  ] as const) {
    test(`${label} -> 400 invalid_request_error, no upstream call`, async () => {
      const res = await post(raw);
      expect(res.status).toBe(400);
      const json = (await res.json()) as any;
      expect(json.type).toBe("error");
      expect(json.error.type).toBe("invalid_request_error");
      // Same wording as count_tokens: distinguishes this guard from the
      // body-shape one (an equivalent mutant: without it, `{}` would fall
      // through and crash again, but a wrong-type model must not read as a
      // body-shape failure either).
      expect(json.error.message).toBe("missing required field: model");
      expect(upstreamCalls).toBe(0);
    });
  }

  test("the wording can never arm the quota classifier", () => {
    // The doctrine the guard is worded against: isQuotaExhaustion keys on the
    // status and on quota vocabulary in the body. "model" shares nothing with
    // it, and 400 is not a wall — pinned rather than promised.
    expect(isQuotaExhaustion(400, "missing required field: model")).toBe(false);
  });
});

describe("#548 — malformed /v1/messages/count_tokens body is a terminal 400", () => {
  for (const [label, raw] of [
    ["empty body", ""],
    ["non-JSON body", "not json {"],
    ["JSON array", "[1,2,3]"],
    ["JSON null", "null"],
    ["JSON string", '"hello"'],
  ] as const) {
    test(`${label} -> 400 invalid_request_error, no upstream call`, async () => {
      const res = await postTo("/v1/messages/count_tokens", raw);
      expect(res.status).toBe(400);
      const json = (await res.json()) as any;
      expect(json.type).toBe("error");
      expect(json.error.type).toBe("invalid_request_error");
      // Distinguishes the body guard from the route's later missing-model 400
      // (an equivalent-mutant escape without this pin: array/null/string would
      // still answer 400, just with the wrong reason).
      expect(json.error.message).toMatch(/^Invalid request body/);
      expect(upstreamCalls).toBe(0);
    });
  }

  test("a well-formed body still flows (the guard does not touch valid requests)", async () => {
    const res = await postTo(
      "/v1/messages/count_tokens",
      JSON.stringify({ model: "claude-sonnet-5", messages: [{ role: "user", content: "ok" }] })
    );
    expect(res.status).toBe(200);
    expect(upstreamCalls).toBe(1);
  });
});

describe("#548 — malformed /v1/chat/completions body is a terminal 400", () => {
  for (const [label, raw] of [
    ["empty body", ""],
    ["non-JSON body", "not json {"],
    ["JSON array", "[1,2,3]"],
    ["JSON null", "null"],
    ["JSON string", '"hello"'],
  ] as const) {
    test(`${label} -> 400 OpenAI invalid_request_error, no upstream call`, async () => {
      const res = await postTo("/v1/chat/completions", raw);
      expect(res.status).toBe(400);
      const json = (await res.json()) as any;
      expect(json.error.type).toBe("invalid_request_error");
      // Same equivalent-mutant pin as count_tokens: without the body guard the
      // array/null/string shapes fall through to the missing-model 400.
      expect(json.error.message).toMatch(/^Invalid request body/);
      expect(upstreamCalls).toBe(0);
    });
  }

  test("a well-formed body still flows (the guard does not touch valid requests)", async () => {
    const res = await postTo(
      "/v1/chat/completions",
      JSON.stringify({ model: "claude-sonnet-5", max_tokens: 8, messages: [{ role: "user", content: "ok" }] })
    );
    expect(res.status).toBe(200);
    expect(upstreamCalls).toBe(1);
  });
});
