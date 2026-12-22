/**
 * #1876 — route-level pins: /health carries `anthropicUsage`, the native
 * handler feeds the watcher, a native 429 names its window on the durable
 * line, and the answer to the client is byte for byte what it was (AC 5).
 *
 * Same harness contract as native-passthrough-strip.test.ts: the REAL proxy
 * in-process (createProxyServer on an ephemeral port), the proxy→Anthropic leg
 * intercepted by a fetch stub, the client→proxy leg real. No Bun.serve (#604).
 * The upstream header sets are the recorded one (AC 1) and, for the refusal,
 * the SYNTHETIC 5 h set — no real 429 has been recorded, and the refusal test
 * says so.
 *
 * Mutation proof: delete the `recordAnthropicUsage` call in native-handler.ts
 * => every /health-after-a-response test goes red while the watcher's unit
 * pins stay green. Delete the `anthropicUsage:` line in the /health handler
 * => all of them go red. Remove the `rateLimitWindow` argument of
 * appendUpstreamError => the refusal test goes red.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { resetFailoverForTests } from "./fork/failover.js";
import {
  type AnthropicUsageHealth,
  resetAnthropicUsageWatchForTests,
} from "./providers/transport/anthropic-usage-watch.js";
import { createProxyServer } from "./proxy-server.js";
import {
  ANTHROPIC_USAGE_BOTH_WINDOWS_SYNTHETIC,
  ANTHROPIC_USAGE_RECORDED,
  ANTHROPIC_USAGE_REFUSAL_5H_SYNTHETIC,
} from "./test-support/anthropic-usage-fixtures.js";
import { sandboxedHomePath } from "./test-support/sandboxed-home-path.js";
import type { ProxyServer } from "./types.js";

let PROXY_PORT = 0;

const CONFIG_DIR = join(homedir(), ".claudish");
const REAL_CONFIG_PATH = sandboxedHomePath(join(CONFIG_DIR, "config.json"));
let configBackup: string | null = null;
let configExisted = false;

// Same hermeticism contract as native-passthrough-strip.test.ts.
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
];
const savedEnv: Record<string, string | undefined> = {};

let activeProxy: ProxyServer | null = null;
const realFetch = globalThis.fetch;

/** What the stub answers to the proxy→Anthropic leg. */
let upstreamStatus = 200;
let upstreamHeaders: Record<string, string> = {};
let upstreamBody = "";

/** The exact body bytes the client must receive back, unchanged. */
const ANSWER_BODY = JSON.stringify({
  id: "msg_1876",
  type: "message",
  role: "assistant",
  content: [{ type: "text", text: "ok" }],
  model: "claude-sonnet-5",
  stop_reason: "end_turn",
  stop_sequence: null,
  usage: { input_tokens: 4, output_tokens: 2 },
});
const REFUSAL_BODY = JSON.stringify({
  type: "error",
  error: {
    type: "rate_limit_error",
    message: "This request would exceed your account's rate limit. Please try again later.",
  },
});

/** A capture dir per refusal test, so the durable line is the one this test wrote. */
let captureDir: string | null = null;

beforeEach(() => {
  configExisted = existsSync(REAL_CONFIG_PATH);
  configBackup = configExisted ? readFileSync(REAL_CONFIG_PATH, "utf-8") : null;
  mkdirSync(CONFIG_DIR, { recursive: true });
  writeFileSync(REAL_CONFIG_PATH, JSON.stringify({}), "utf-8");
  for (const k of SANDBOX_ENV_KEYS) {
    savedEnv[k] = process.env[k];
    delete process.env[k];
  }
  resetAnthropicUsageWatchForTests();
  upstreamStatus = 200;
  upstreamHeaders = ANTHROPIC_USAGE_RECORDED;
  upstreamBody = ANSWER_BODY;
  captureDir = null;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.startsWith("https://api.anthropic.com/")) {
      return new Response(upstreamBody, {
        status: upstreamStatus,
        headers: { "content-type": "application/json", ...upstreamHeaders },
      });
    }
    return realFetch(input as Parameters<typeof realFetch>[0], init);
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
  if (captureDir) {
    try {
      rmSync(captureDir, { recursive: true, force: true });
    } catch {}
    captureDir = null;
  }
  resetFailoverForTests();
  resetAnthropicUsageWatchForTests();
});

const INBOUND_HEADERS: Record<string, string> = {
  "Content-Type": "application/json",
  // sk-ant-oat-shaped: the #296 guard refuses a non-Anthropic-shaped Bearer.
  authorization: "Bearer sk-ant-oat01-fake-client-oauth-1876-route-test",
  "anthropic-version": "2023-06-01",
};

async function spin(): Promise<void> {
  activeProxy = await createProxyServer(0, undefined, undefined, false, undefined, undefined, {
    quiet: true,
  });
  PROXY_PORT = activeProxy!.port;
}

type Health = { anthropicUsage: AnthropicUsageHealth };

async function health(): Promise<Health> {
  const res = await realFetch(`http://127.0.0.1:${PROXY_PORT}/health`);
  expect(res.status).toBe(200);
  return res.json() as Promise<Health>;
}

async function postNative(): Promise<Response> {
  return realFetch(`http://127.0.0.1:${PROXY_PORT}/v1/messages`, {
    method: "POST",
    headers: { ...INBOUND_HEADERS, connection: "close" },
    body: JSON.stringify({
      model: "claude-sonnet-5",
      max_tokens: 8,
      messages: [{ role: "user", content: "ok" }],
    }),
  });
}

describe("#1876 /health carries anthropicUsage", () => {
  test("before any native response: an empty list — the field is there, so a build with it is told from one without", async () => {
    await spin();
    const h = await health();
    expect(h.anthropicUsage).toEqual({ credentials: [] });
  });

  test("after the recorded response: the 7 d gauge, its reset, the claim — and no credential anywhere", async () => {
    await spin();
    const res = await postNative();
    expect(res.status).toBe(200);
    // AC 5: the answer to the client is byte for byte the upstream's.
    expect(await res.text()).toBe(ANSWER_BODY);

    const h = await health();
    expect(h.anthropicUsage.credentials).toHaveLength(1);
    const c = h.anthropicUsage.credentials[0];
    expect(c.slot).toBe(1);
    expect(c.windows).toEqual({ "7d": { utilization: 0.37, resetAt: 1798160400 } });
    expect(c.representativeClaim).toBe("seven_day");
    expect(c.status).toBe("allowed");
    expect(c.readAtMs.windows["7d"]!.utilization).toBeGreaterThan(0);
    const serialized = JSON.stringify(h.anthropicUsage);
    expect(serialized).not.toContain("sk-ant");
    expect(serialized).not.toContain("Bearer");
    expect(serialized).not.toContain("fake-client-oauth-1876-route-test");
  });

  test("two native answers, the second without a 5 h window: the previous 5 h reading stands (AC 3)", async () => {
    await spin();
    upstreamHeaders = ANTHROPIC_USAGE_BOTH_WINDOWS_SYNTHETIC;
    expect((await postNative()).status).toBe(200);
    upstreamHeaders = ANTHROPIC_USAGE_RECORDED;
    expect((await postNative()).status).toBe(200);
    const c = (await health()).anthropicUsage.credentials[0];
    expect(c.windows["5h"]!.utilization).toBe(0.5);
    expect(c.windows["7d"]!.utilization).toBe(0.37);
  });

  test("a native 429 names the refusing window and its reset on upstream-errors.log (SYNTHETIC headers), body unchanged", async () => {
    captureDir = mkdtempSync(join(tmpdir(), "claudish-1876-capture-"));
    process.env.CLAUDISH_CAPTURE_DIR = captureDir;
    await spin();
    upstreamStatus = 429;
    upstreamHeaders = ANTHROPIC_USAGE_REFUSAL_5H_SYNTHETIC;
    upstreamBody = REFUSAL_BODY;
    const res = await postNative();
    // The refusal is relayed verbatim, status included (#65 wiring).
    expect(res.status).toBe(429);
    expect(await res.text()).toBe(REFUSAL_BODY);

    const lines = readFileSync(join(captureDir, "upstream-errors.log"), "utf-8").trim().split("\n");
    expect(lines).toHaveLength(1);
    const entry = JSON.parse(lines[0]);
    expect(entry.status).toBe(429);
    expect(entry.rateLimitWindow).toBe("5h");
    expect(entry.rateLimitResetAt).toBe(1797926400);
    expect(new Date(entry.rateLimitResetAt * 1000).toISOString()).toBe("2026-12-22T08:00:00.000Z");
    // The refusal was observed too: its gauges are on /health.
    const c = (await health()).anthropicUsage.credentials[0];
    expect(c.status).toBe("rejected");
    expect(c.windows["5h"]!.utilization).toBe(1);
    expect(c.representativeClaim).toBe("five_hour");
  }, 30_000);

  test("a 200 whose status word is `rejected` writes no refusal line: paid overage served it", async () => {
    captureDir = mkdtempSync(join(tmpdir(), "claudish-1876-capture-"));
    process.env.CLAUDISH_CAPTURE_DIR = captureDir;
    await spin();
    upstreamStatus = 200;
    upstreamHeaders = {
      ...ANTHROPIC_USAGE_RECORDED,
      "anthropic-ratelimit-unified-status": "rejected",
      "anthropic-ratelimit-unified-overage-status": "allowed",
    };
    upstreamBody = ANSWER_BODY;
    const res = await postNative();
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(ANSWER_BODY);
    // No durable error line was written at all: the answer was served.
    expect(existsSync(join(captureDir, "upstream-errors.log"))).toBe(false);
    const c = (await health()).anthropicUsage.credentials[0];
    expect(c.status).toBe("rejected"); // the last status is still published, verbatim
    expect(c.windows["7d"]!.utilization).toBe(0.37);
  }, 30_000);

  test("a native 429 whose headers name no window says so on the durable line — never a guess, never an invented gauge", async () => {
    captureDir = mkdtempSync(join(tmpdir(), "claudish-1876-capture-"));
    process.env.CLAUDISH_CAPTURE_DIR = captureDir;
    await spin();
    upstreamStatus = 429;
    upstreamHeaders = {};
    upstreamBody = REFUSAL_BODY;
    const res = await postNative();
    expect(res.status).toBe(429);
    const lines = readFileSync(join(captureDir, "upstream-errors.log"), "utf-8").trim().split("\n");
    expect(lines).toHaveLength(1);
    const entry = JSON.parse(lines[0]);
    expect(entry.status).toBe(429);
    // `unknown` distinguishes a refusal that named nothing from a build that
    // does not carry the field; a window is never invented.
    expect(entry.rateLimitWindow).toBe("unknown");
    expect(entry.rateLimitResetAt).toBeNull();
    // Nothing readable on the wire: no credential appears on /health (AC 3).
    expect((await health()).anthropicUsage).toEqual({ credentials: [] });
  }, 30_000);
});
