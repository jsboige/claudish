/**
 * #1855 route pins — `anthropic@<id>` is served by the native lane with exactly
 * `<id>`, never by the role's mapping, machine nominal or cascade.
 *
 * Measured on the hub 2026-12-21: `anthropic@claude-sonnet-5-6` answered 200 by
 * `gpt-6.1-terra`, `native-anthropic@claude-haiku-5-5` by `MiniMax-M3.1-Flash`.
 *
 * Every role that could steal the request is wired here: `modelMap` sends
 * sonnet and haiku to a custom endpoint, a cascade is config-armed on sonnet,
 * and one machine has its own sonnet nominal. The upstream is a fetch stub.
 *
 * Mutation proofs (each guard removed alone, 2026-12-21, file restored after):
 *   roleOfRequest keeps the role               ⇒ R1, R4, U2
 *   resolveNominalTarget maps the id           ⇒ R9
 *   getHandlerForRequest's early return is cut ⇒ R5, R6
 *   the CLAUDISH_NO_ANTHROPIC refusal is cut   ⇒ R6
 *   the wire id is not rewritten               ⇒ R1, R3, U2
 *   a custom endpoint `anthropic` is ignored   ⇒ R8
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { getActiveFailovers, getSessionDwellPinForTests, resetFailoverForTests } from "./fork/failover.js";
import { clearRuntimeRegistry } from "./providers/runtime-providers.js";
import { createProxyServer, explicitNativeModel, resolveNativeModelPin, roleOfRequest } from "./proxy-server.js";
import { sandboxedHomePath } from "./test-support/sandboxed-home-path.js";
import type { ProxyServer } from "./types.js";

const UPSTREAM_BASE = `http://127.0.0.1:${20_000 + (process.pid % 20_000)}`;
const CONFIG_DIR = join(homedir(), ".claudish");
const REAL_CONFIG_PATH = sandboxedHomePath(join(CONFIG_DIR, "config.json"));
const MACHINE = "myia-test";
const SESSION = "explicit-native-session";

const CLEARED_ENV = [
  "ANTHROPIC_API_KEY",
  "CLAUDE_API_KEY",
  "OPENROUTER_API_KEY",
  "CLAUDISH_NO_ANTHROPIC",
  "CLAUDISH_NATIVE_MODEL_PIN",
  "CLAUDISH_PROXY_KEY",
  "CLAUDISH_PROXY_KEY_PREVIOUS",
  "CLAUDISH_CAPTURE_DIR",
  "CLAUDISH_CAPABILITY_VOCAB",
];
const savedEnv: Record<string, string | undefined> = {};

const realFetch = globalThis.fetch;
let configBackup: string | null = null;
let proxy: ProxyServer | null = null;
let port = 0;
/** One entry per upstream call: the lane it reached and the model it carried. */
let calls: { lane: string; path: string; model: string }[] = [];
let nativeAnswer: () => Response = okNative;

function okNative(): Response {
  return Response.json({
    id: "msg_1",
    type: "message",
    role: "assistant",
    model: "stub",
    content: [{ type: "text", text: "native" }],
    stop_reason: "end_turn",
    usage: { input_tokens: 3, output_tokens: 1 },
    input_tokens: 3,
  });
}

function okOpenAi(): Response {
  const body = [
    `data: {"id":"c","object":"chat.completion.chunk","model":"m","choices":[{"index":0,"delta":{"role":"assistant","content":"budget"},"finish_reason":null}]}\n\n`,
    `data: {"id":"c","object":"chat.completion.chunk","model":"m","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":3,"completion_tokens":1,"total_tokens":4}}\n\n`,
    "data: [DONE]\n\n",
  ].join("");
  return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

async function start(extraConfig: Record<string, unknown> = {}): Promise<void> {
  const ep = (name: string) => ({ kind: "simple", url: `${UPSTREAM_BASE}/${name}/v1`, format: "openai", apiKey: "k" });
  writeFileSync(
    REAL_CONFIG_PATH,
    JSON.stringify({
      customEndpoints: { "nom-ep": ep("nominal"), "step-ep": ep("step"), "own-ep": ep("own") },
      ...extraConfig,
    }),
    "utf-8"
  );
  proxy = await createProxyServer(
    0,
    undefined,
    undefined,
    false,
    undefined,
    { opus: "claude-opus-5-6", sonnet: "nom-ep@budget-sonnet", haiku: "nom-ep@budget-haiku" },
    { quiet: true }
  );
  port = Number(new URL(proxy.url).port);
  // createProxyServer reads the process env; the cascade is armed afterwards.
  resetFailoverForTests({
    CLAUDISH_FAILOVER_SONNET: "step-ep@fake-step",
    CLAUDISH_FAILOVER_ACTIVE: "sonnet",
    CLAUDISH_FAILOVER_AUTO: "1",
    CLAUDISH_FAILOVER_ARM_AFTER: "1",
    CLAUDISH_MACHINE_NOMINAL: `sonnet@${MACHINE}=own-ep@own-sonnet`,
  });
}

function post(path: string, model: string, headers: Record<string, string> = {}, content = "hi"): Promise<Response> {
  return realFetch(`http://127.0.0.1:${port}${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "anthropic-version": "2023-06-01",
      authorization: "Bearer sk-ant-oat01-test",
      connection: "close",
      ...headers,
    },
    body: JSON.stringify({
      model,
      max_tokens: 16,
      stream: false,
      metadata: { user_id: SESSION },
      messages: [{ role: "user", content }],
    }),
  });
}

beforeEach(() => {
  calls = [];
  nativeAnswer = okNative;
  mkdirSync(CONFIG_DIR, { recursive: true });
  configBackup = existsSync(REAL_CONFIG_PATH) ? readFileSync(REAL_CONFIG_PATH, "utf-8") : null;
  for (const k of CLEARED_ENV) {
    savedEnv[k] = process.env[k];
    delete process.env[k];
  }
  globalThis.fetch = (async (input: any, init: any) => {
    const url = new URL(typeof input === "string" ? input : String(input?.url ?? input));
    const model = () => {
      try {
        return String(JSON.parse(String(init?.body)).model);
      } catch {
        return "<unreadable>";
      }
    };
    if (url.host === "api.anthropic.com") {
      calls.push({ lane: "native", path: url.pathname, model: model() });
      return nativeAnswer();
    }
    if (url.href.startsWith(UPSTREAM_BASE)) {
      if (!url.pathname.endsWith("/chat/completions")) return new Response("{}", { status: 404 });
      calls.push({ lane: url.pathname.split("/")[1], path: url.pathname, model: model() });
      return okOpenAi();
    }
    return new Response("{}", { status: 404 });
  }) as typeof fetch;
});

afterEach(async () => {
  await proxy?.shutdown();
  proxy = null;
  globalThis.fetch = realFetch;
  for (const k of CLEARED_ENV) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  if (configBackup === null) rmSync(REAL_CONFIG_PATH, { force: true });
  else writeFileSync(REAL_CONFIG_PATH, configBackup, "utf-8");
  resetFailoverForTests({});
  clearRuntimeRegistry(); // R8 registers an endpoint named `anthropic`
});

describe("explicitNativeModel (#1855)", () => {
  test("U1: only the `anthropic@` spelling names the native lane", () => {
    expect(explicitNativeModel("anthropic@claude-sonnet-5-6")).toBe("claude-sonnet-5-6");
    expect(explicitNativeModel("Anthropic@claude-haiku-5-5")).toBe("claude-haiku-5-5");
    for (const other of [
      "claude-sonnet-5-6",
      "anthropic/claude-sonnet-5-6",
      "or@anthropic/claude-sonnet-5-6",
      "anthropic-payg-coursia@claude-haiku-5-5",
      "anthropic@",
    ]) {
      expect(explicitNativeModel(other)).toBeUndefined();
    }
  });

  test("U2: no role, and the bare id on the wire even with the version pin switched off", () => {
    expect(roleOfRequest("anthropic@claude-sonnet-5-6")).toBeNull();
    expect(roleOfRequest("claude-sonnet-5-6")).toBe("sonnet");
    const map = { opus: "claude-opus-5-6" };
    // Never the profile's version: the client named another one.
    expect(resolveNativeModelPin("anthropic@claude-opus-5-5", map, {})).toBe("claude-opus-5-5");
    expect(resolveNativeModelPin("anthropic@claude-opus-5-5", map, { CLAUDISH_NATIVE_MODEL_PIN: "0" })).toBe(
      "claude-opus-5-5"
    );
  });
});

describe("an anthropic@<id> request through the routes (#1855)", () => {
  test("R1: /v1/messages reaches Anthropic with the bare id, past the mapping and the armed cascade", async () => {
    await start();
    for (const id of ["claude-sonnet-5-6", "claude-haiku-5-5"]) {
      const r = await post("/v1/messages", `anthropic@${id}`);
      expect(r.status).toBe(200);
      expect(r.headers.get("x-claudish-served-model")).toBe(id);
    }
    expect(calls).toEqual([
      { lane: "native", path: "/v1/messages", model: "claude-sonnet-5-6" },
      { lane: "native", path: "/v1/messages", model: "claude-haiku-5-5" },
    ]);
    expect(getSessionDwellPinForTests("sonnet", SESSION)).toBeNull();
  });

  test("R2: a machine with its own sonnet nominal does not take it either", async () => {
    await start();
    const r = await post("/v1/messages", "anthropic@claude-sonnet-5-6", { "x-claudish-machine": MACHINE });
    expect(r.status).toBe(200);
    expect(calls.map((c) => c.lane)).toEqual(["native"]);
  });

  test("R3: /v1/chat/completions and count_tokens follow the same rule", async () => {
    await start();
    const chat = await post("/v1/chat/completions", "anthropic@claude-sonnet-5-6");
    expect(chat.status).toBe(200);
    const count = await post("/v1/messages/count_tokens", "anthropic@claude-sonnet-5-6");
    expect(count.status).toBe(200);
    expect(calls).toEqual([
      { lane: "native", path: "/v1/messages", model: "claude-sonnet-5-6" },
      { lane: "native", path: "/v1/messages/count_tokens", model: "claude-sonnet-5-6" },
    ]);
  });

  test("R4: a native usage wall surfaces, with no substitute and no failover state", async () => {
    await start();
    resetFailoverForTests({
      CLAUDISH_FAILOVER_SONNET: "step-ep@fake-step",
      CLAUDISH_FAILOVER_AUTO: "1",
      CLAUDISH_FAILOVER_ARM_AFTER: "1",
    });
    nativeAnswer = () =>
      Response.json(
        { type: "error", error: { type: "rate_limit_error", message: "You have reached your weekly usage limit" } },
        { status: 429 }
      );
    const r = await post("/v1/messages", "anthropic@claude-sonnet-5-6");
    expect(r.status).toBe(429);
    expect(new Set(calls.map((c) => c.lane))).toEqual(new Set(["native"]));
    expect(getActiveFailovers()).toEqual([]);
  });

  test("R5: a catch-all routing entry does not capture the spelling", async () => {
    await start({ routing: { "claude-*": ["nom-ep@budget-sonnet"], "*": ["nom-ep@budget-sonnet"] } });
    const r = await post("/v1/messages", "anthropic@claude-sonnet-5-6");
    expect(r.status).toBe(200);
    expect(calls.map((c) => c.lane)).toEqual(["native"]);
  });

  test("R6: CLAUDISH_NO_ANTHROPIC refuses it — never a reroute to the budget sonnet", async () => {
    await start();
    process.env.CLAUDISH_NO_ANTHROPIC = "1";
    const r = await post("/v1/messages", "anthropic@claude-sonnet-5-6");
    expect(r.status).toBe(503);
    expect(calls).toEqual([]);
  });

  test("R9: the role lane's declared window does not refuse a request bound for the native lane (#565)", async () => {
    // Every candidate of the role's path declares a window, or the census stands down.
    const small = { kind: "simple", url: `${UPSTREAM_BASE}/nominal/v1`, format: "openai", apiKey: "k", contextLimit: 100 };
    await start({ customEndpoints: { "nom-ep": small, "step-ep": small, "own-ep": small } });
    const long = "word ".repeat(4_000);
    const r = await post("/v1/messages", "anthropic@claude-haiku-5-5", {}, long);
    expect(r.status).toBe(200);
    expect(calls.map((c) => c.lane)).toEqual(["native"]);
    // Control: the same body on the role name is refused locally, no upstream call.
    await post("/v1/messages", "claude-haiku-5-5", {}, long);
    expect(calls).toHaveLength(1);
  });

  test("R7 (control): the bare role name keeps its role — the armed step serves it", async () => {
    await start();
    const r = await post("/v1/messages", "claude-sonnet-5-6");
    expect(r.status).toBe(200);
    expect(calls.map((c) => c.lane)).toEqual(["step"]);
    const h = await post("/v1/messages", "claude-haiku-5-5");
    expect(h.status).toBe(200);
    expect(calls.map((c) => c.lane)).toEqual(["step", "nominal"]);
  });

  test("R8: an operator's own endpoint named `anthropic` is not hijacked", async () => {
    await start({
      customEndpoints: {
        anthropic: { kind: "simple", url: `${UPSTREAM_BASE}/custom/v1`, format: "openai", apiKey: "k" },
      },
    });
    const r = await post("/v1/messages", "anthropic@some-model");
    expect(r.status).toBe(200);
    expect(calls.map((c) => c.lane)).toEqual(["custom"]);
  });
});
