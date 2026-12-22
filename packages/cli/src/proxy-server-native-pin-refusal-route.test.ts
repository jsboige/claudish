/**
 * #1854 route pins — an auto-adopted version Anthropic does not know costs the
 * request one round trip, never its turn.
 *
 * The pin is adopted by the real watch (second source stubbed), then a request
 * crosses the real route with `api.anthropic.com` answering 404
 * `not_found_error` for the adopted id.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { resetFailoverForTests } from "./fork/failover.js";
import {
  setNativePinOverridesForTests,
  startNativePinAutoWatch,
} from "./providers/native-pin-auto.js";
import { createProxyServer } from "./proxy-server.js";
import type { ProxyServer } from "./types.js";

const CLEARED_ENV = [
  "ANTHROPIC_API_KEY",
  "CLAUDE_API_KEY",
  "CLAUDISH_NO_ANTHROPIC",
  "CLAUDISH_NATIVE_MODEL_PIN",
  "CLAUDISH_NATIVE_PIN_AUTO",
  "CLAUDISH_PROXY_KEY",
  "CLAUDISH_PROXY_KEY_PREVIOUS",
  "CLAUDISH_CAPTURE_DIR",
];
const savedEnv: Record<string, string | undefined> = {};
const realFetch = globalThis.fetch;
let proxy: ProxyServer | null = null;
let port = 0;
/** The models `api.anthropic.com` was asked for, in order. */
let asked: string[] = [];
let unknown: Set<string> = new Set();

beforeEach(async () => {
  for (const k of CLEARED_ENV) {
    savedEnv[k] = process.env[k];
    delete process.env[k];
  }
  asked = [];
  unknown = new Set(["claude-opus-5-6"]);
  globalThis.fetch = (async (input: any, init: any) => {
    const url = new URL(typeof input === "string" ? input : String(input?.url ?? input));
    if (url.host !== "api.anthropic.com") return new Response("{}", { status: 404 });
    const model = String(JSON.parse(String(init?.body)).model);
    asked.push(model);
    if (unknown.has(model)) {
      return Response.json(
        { type: "error", error: { type: "not_found_error", message: `model: ${model}` } },
        { status: 404 }
      );
    }
    return Response.json({
      id: "msg_1",
      type: "message",
      role: "assistant",
      model,
      content: [{ type: "text", text: "served" }],
      stop_reason: "end_turn",
      usage: { input_tokens: 3, output_tokens: 1 },
    });
  }) as typeof fetch;
  resetFailoverForTests({});
  proxy = await createProxyServer(
    0,
    undefined,
    undefined,
    false,
    undefined,
    { opus: "claude-opus-5-5" },
    { quiet: true }
  );
  port = Number(new URL(proxy.url).port);
});

afterEach(async () => {
  await proxy?.shutdown();
  proxy = null;
  globalThis.fetch = realFetch;
  setNativePinOverridesForTests(null);
  for (const k of CLEARED_ENV) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
});

async function adopt(id: string): Promise<void> {
  process.env.CLAUDISH_NATIVE_PIN_AUTO = "on";
  const stop = startNativePinAutoWatch(
    { opus: "claude-opus-5-5" },
    {
      notify: () => {},
      firstDelayMs: 1,
      intervalMs: 60_000,
      resolver: { ensureReady: async () => {}, refreshCatalog: async () => ({}) },
      openRouterIds: async () => [id],
    }
  );
  await new Promise((r) => setTimeout(r, 40));
  stop();
}

async function ask(model: string): Promise<{ status: number; body: any; served: string | null }> {
  const res = await realFetch(`http://127.0.0.1:${port}/v1/messages`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "anthropic-version": "2023-06-01",
      authorization: "Bearer sk-ant-oat01-test",
      connection: "close",
    },
    body: JSON.stringify({
      model,
      max_tokens: 16,
      stream: false,
      messages: [{ role: "user", content: "hi" }],
    }),
  });
  return {
    status: res.status,
    body: await res.json(),
    served: res.headers.get("x-claudish-served-model"),
  };
}

describe("native pin refused by Anthropic (#1854)", () => {
  test("P1: the same request is served by the version the adoption replaced, and the next one goes straight there", async () => {
    await adopt("claude-opus-5-6");
    const first = await ask("claude-opus");
    expect(first.status).toBe(200);
    expect(first.body.model).toBe("claude-opus-5-5");
    expect(first.served).toBe("claude-opus-5-5");
    expect(asked).toEqual(["claude-opus-5-6", "claude-opus-5-5"]);

    asked = [];
    expect((await ask("claude-opus")).status).toBe(200);
    expect(asked).toEqual(["claude-opus-5-5"]);
  });

  test("P2: an adopted version Anthropic serves is asked once", async () => {
    unknown = new Set();
    await adopt("claude-opus-5-6");
    expect((await ask("claude-opus")).body.model).toBe("claude-opus-5-6");
    expect(asked).toEqual(["claude-opus-5-6"]);
  });

  test("P3: a configured version that 404s reaches the client as Anthropic wrote it, one call", async () => {
    unknown = new Set(["claude-opus-5-5"]);
    const res = await ask("claude-opus");
    expect(res.status).toBe(404);
    expect(res.body.error).toEqual({ type: "not_found_error", message: "model: claude-opus-5-5" });
    expect(asked).toEqual(["claude-opus-5-5"]);
  });

  test("P4: when the replaced version is refused too, the client gets that answer — one resend, no loop", async () => {
    unknown = new Set(["claude-opus-5-6", "claude-opus-5-5"]);
    await adopt("claude-opus-5-6");
    expect((await ask("claude-opus")).status).toBe(404);
    expect(asked).toEqual(["claude-opus-5-6", "claude-opus-5-5"]);
  });
});
