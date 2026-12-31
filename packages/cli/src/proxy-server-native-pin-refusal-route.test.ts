/**
 * #1854 route pins — an auto-adopted version Anthropic does not know costs the
 * request one round trip, never its turn.
 *
 * The pin is adopted by the real watch (second source stubbed), then a request
 * crosses the real route with `api.anthropic.com` answering 404
 * `not_found_error` for the adopted id.
 *
 * v15 adaptation (row 3, Epic #641): the harness is the one this base's own
 * native-pin route file uses — the REAL proxy on an ephemeral port, only the
 * outbound anthropic.com leg answered by a stubbed fetch that CAPTURES the
 * upstream body; `apiBillingOptIn` (the standalone proxy's contract here) and
 * the native credential authority's memo (`credentials.invalidate`) are the
 * two seams that differ from main's version of this file.
 *
 * Mutation table — every row was RUN against these files (throwaway copies,
 * cp-restore; never git checkout):
 *  - remove the resend in the cascade loop ⇒ P1 AND P4 red (P1's client would
 *    get the 404 of the adopted id; P4's second call never happens), P2/P3
 *    green;
 *  - repair a CONFIGURED id that 404s (the module's `_replacedBy` guard) ⇒ P3
 *    red (the client would get a second, unrequested call);
 *  - remove the pin restore on a failed attempt ⇒ NOTHING RED HERE: the
 *    restore sits after the resend and no cascade step follows it in this
 *    file, so the mutation SURVIVES in this harness. It is the base's own
 *    #218 line, not this port's — stated, not hidden.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { credentials } from "./auth/credentials/authority.js";
import { resetFailoverForTests } from "./fork/failover.js";
import {
  setNativePinOverridesForTests,
  startNativePinAutoWatch,
} from "./providers/native-pin-auto.js";
import { createProxyServer } from "./proxy-server.js";
import type { ProxyServer } from "./types.js";

const realFetch = globalThis.fetch.bind(globalThis);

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
  "ANTHROPIC_AUTH_TOKEN",
  "CLAUDISH_NO_ANTHROPIC",
  "CLAUDISH_NATIVE_MODEL_PIN",
  "CLAUDISH_NATIVE_PIN_AUTO",
  "CLAUDISH_PROXY_KEY",
  "CLAUDISH_PROXY_KEY_PREVIOUS",
  "CLAUDISH_CAPTURE_DIR",
];
const savedEnv: Record<string, string | undefined> = {};

let proxy: ProxyServer | null = null;
let port = 0;
/** The models `api.anthropic.com` was asked for, in order. */
let asked: string[] = [];
let unknown: Set<string> = new Set();

beforeEach(async () => {
  for (const k of SANDBOX_ENV_KEYS) {
    savedEnv[k] = process.env[k];
    delete process.env[k];
  }
  asked = [];
  unknown = new Set(["claude-opus-5-6"]);
  // #1370 — the native credential authority is a singleton shared by every
  // file of the group's ONE process, and the provider memoizes its resolution
  // per INSTANCE. Invalidated at the START too, for a FOUND key a predecessor
  // left behind. An EMPTY memo no longer shadows this file's own key (#2135:
  // an absence covers the vaults only) — measured 2026-12-31, the ordered
  // pair [proxy-server-routing-error, this file] green without the call
  // (43/0).
  credentials.invalidate("native-anthropic");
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
    {
      opus: "claude-opus-5-5",
    },
    {
      callerAuth: "network",
      quiet: true,
      // The standalone proxy's contract (fork/server/standalone-proxy.ts): without
      // the opt-in, upstream v15 signs a native Claude name this modelMap chose
      // `login-only`, and a keyless request is refused 401 before ANTHROPIC_API_KEY
      // can sign it.
      apiBillingOptIn: true,
    }
  );
  port = Number(new URL(proxy.url).port);
});

afterEach(async () => {
  await proxy?.shutdown();
  proxy = null;
  globalThis.fetch = realFetch;
  setNativePinOverridesForTests(null);
  for (const k of SANDBOX_ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  credentials.invalidate("native-anthropic");
});

/** The watch adopts `id` for the opus family, from the second source only. */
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
    process.env.ANTHROPIC_API_KEY = "test-native-key";
    await adopt("claude-opus-5-6");
    const first = await ask("claude-opus");
    expect(first.status).toBe(200);
    expect(first.body.model).toBe("claude-opus-5-5");
    expect(first.served).toBe("claude-opus-5-5");
    expect(asked).toEqual(["claude-opus-5-6", "claude-opus-5-5"]);

    asked = [];
    expect((await ask("claude-opus")).status).toBe(200);
    expect(asked).toEqual(["claude-opus-5-5"]);
  }, 30_000);

  test("P2: an adopted version Anthropic serves is asked once", async () => {
    process.env.ANTHROPIC_API_KEY = "test-native-key";
    unknown = new Set();
    await adopt("claude-opus-5-6");
    expect((await ask("claude-opus")).body.model).toBe("claude-opus-5-6");
    expect(asked).toEqual(["claude-opus-5-6"]);
  }, 30_000);

  test("P3: a configured version that 404s reaches the client as Anthropic wrote it, one call", async () => {
    process.env.ANTHROPIC_API_KEY = "test-native-key";
    unknown = new Set(["claude-opus-5-5"]);
    const res = await ask("claude-opus");
    expect(res.status).toBe(404);
    expect(res.body.error).toEqual({ type: "not_found_error", message: "model: claude-opus-5-5" });
    expect(asked).toEqual(["claude-opus-5-5"]);
  }, 30_000);

  test("P4: when the replaced version is refused too, the client gets that answer — one resend, no loop", async () => {
    process.env.ANTHROPIC_API_KEY = "test-native-key";
    unknown = new Set(["claude-opus-5-6", "claude-opus-5-5"]);
    await adopt("claude-opus-5-6");
    expect((await ask("claude-opus")).status).toBe(404);
    expect(asked).toEqual(["claude-opus-5-6", "claude-opus-5-5"]);
  }, 30_000);
});
