/**
 * #1667 (grain 1, v15 port) — route-level pin: `/health` carries
 * `codexUsage`, and a served `cx@` request fills it.
 *
 * The module's own contract is pinned in providers/transport/codex-usage-watch.test.ts,
 * the transport in openai-codex-usage-watch.test.ts, the handler's call sites
 * in handlers/composed-handler-codex-usage-watch.test.ts; THIS file holds the
 * last link — the reading an operator reads. The 11–12/12 incident was
 * invisible precisely because the numbers existed nowhere a lane looks; /health
 * is where the watchdog, the relay heartbeat and the fleet-rollout artifact
 * already read. A watcher that works but is not on /health is the incident
 * again.
 *
 * Drives the REAL proxy in-process (createProxyServer on an ephemeral port,
 * same harness contract as proxy-server-codex-tool-strict-route.test.ts). Every
 * upstream is a fetch stub — nothing reaches a network, credential or not.
 *
 * Mutation proof: delete the `codexUsage:` line in the /health handler ⇒ the
 * first test goes red while every unit pin stays green — the wiring, not the
 * watcher, is what this file defends.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { credentials } from "./auth/credentials/authority.js";
import type { RequestAuth, RequestAuthContext } from "./auth/credentials/types.js";
import { resetFailoverForTests } from "./fork/failover.js";
import {
  codexUsageAccountDigest,
  codexUsageAccountKeysForTests,
  resetCodexUsageWatchForTests,
} from "./providers/transport/codex-usage-watch.js";
import { createProxyServer } from "./proxy-server.js";
import { CODEX_USAGE_EXHAUSTED as EXHAUSTED } from "./test-support/codex-usage-fixtures.js";
import { sandboxedHomePath } from "./test-support/sandboxed-home-path.js";
import { installStubFetch } from "./test-support/stub-fetch.js";
import type { ProxyServer } from "./types.js";

// #1702/#1719 — NO fixed port is claimed here. The proxy binds an ephemeral
// port (0) and its URL is read from the running server (`ProxyServer.port`).
const configDir = join(homedir(), ".claudish");
const configPath = sandboxedHomePath(join(configDir, "config.json"));
const model = "cx@gpt-6.1-terra";
const CODEX_URL = "https://api.openai.com/v1/responses";
const OAUTH_URL = "https://codex-oauth.invalid/responses";
const ACCOUNT_ID = "acct_3f9a1c7e-5b2d-4068-9e11-70c2a6d4f810";

let backup: string | null = null;
let savedEnv: Record<string, string | undefined> = {};
let proxy: ProxyServer | null = null;
let restoreFetch: (() => void) | null = null;
let upstream: Record<string, unknown>[] = [];
const realFetch = globalThis.fetch;
const originalGetRequestAuth = credentials.getRequestAuth;

/** The Responses answer the Codex wire expects, with the usage headers on it. */
function responsesSSE(headers: Record<string, string> = EXHAUSTED): Response {
  const frame = (data: unknown) => `data: ${JSON.stringify(data)}\n\n`;
  return new Response(
    [
      frame({ type: "response.created", response: { id: "resp_fake" } }),
      frame({
        type: "response.output_text.delta",
        item_id: "m",
        output_index: 0,
        content_index: 0,
        delta: "ok",
      }),
      frame({
        type: "response.completed",
        response: { id: "resp_fake", usage: { input_tokens: 5, output_tokens: 2 } },
      }),
    ].join(""),
    { status: 200, headers: { "content-type": "text/event-stream", ...headers } }
  );
}

async function post(body: Record<string, unknown>): Promise<Response> {
  return realFetch(`http://127.0.0.1:${proxy?.port}/v1/messages`, {
    method: "POST",
    headers: {
      connection: "close",
      "content-type": "application/json",
      "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify(body),
  });
}

const messagesBody = (stream: boolean) => ({
  model,
  max_tokens: 64,
  stream,
  messages: [{ role: "user", content: "say hi" }],
});

/** The one field this file is about; the rest of /health is not its concern. */
type Health = { codexUsage: { accounts: Array<Record<string, unknown>> } };

async function health(): Promise<Health> {
  const res = await realFetch(`http://127.0.0.1:${proxy?.port}/health`);
  expect(res.status).toBe(200);
  return (await res.json()) as Health;
}

beforeEach(() => {
  resetCodexUsageWatchForTests();
  upstream = [];
  savedEnv = {};
  const keys = new Set([
    "OPENAI_CODEX_API_KEY",
    "OPENAI_CODEX_BASE_URL",
    ...Object.keys(process.env).filter((k) => k.startsWith("CLAUDISH_")),
  ]);
  for (const key of keys) {
    savedEnv[key] = process.env[key];
    // The sandbox starts from UNSET — "" would be read as a value.
    delete process.env[key];
  }
  process.env.OPENAI_CODEX_API_KEY = "test-key"; // the API-key wire: api.openai.com, stubbed
  backup = existsSync(configPath) ? readFileSync(configPath, "utf-8") : null;
  mkdirSync(configDir, { recursive: true });
  writeFileSync(configPath, JSON.stringify({ customEndpoints: {} }), "utf-8");
  restoreFetch = installStubFetch(async (req) => {
    // The test NEVER touches a real host; anything but these two endpoints is a
    // hermeticity failure, never a real call. A body may leave gzipped (#909):
    // read either form.
    const bytes = new Uint8Array(await req.arrayBuffer());
    const raw = (
      bytes[0] === 0x1f && bytes[1] === 0x8b ? gunzipSync(bytes) : Buffer.from(bytes)
    ).toString("utf-8");
    if (req.url === CODEX_URL || req.url === OAUTH_URL) {
      upstream.push(JSON.parse(raw));
      return responsesSSE();
    }
    throw new Error(`hermetic stub: unexpected call ${req.url}`);
  });
});

afterEach(async () => {
  restoreFetch?.();
  restoreFetch = null;
  globalThis.fetch = realFetch;
  credentials.getRequestAuth = originalGetRequestAuth;
  process.env.CLAUDISH_SHUTDOWN_GRACE_MS = "100";
  await proxy?.shutdown();
  proxy = null;
  // A variable that was UNSET returns to UNSET.
  delete process.env.CLAUDISH_SHUTDOWN_GRACE_MS;
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) {
      delete process.env[key];
    } else process.env[key] = value;
  }
  if (backup === null) rmSync(configPath, { force: true });
  else writeFileSync(configPath, backup, "utf-8");
});

describe("#1667 /health carries codexUsage", () => {
  test("before any Codex response: an empty list — the field is there, so a build with it is told from one without", async () => {
    proxy = await createProxyServer(
      0,
      undefined,
      undefined,
      false,
      undefined,
      {},
      { callerAuth: "network", quiet: true }
    );
    resetFailoverForTests({});
    const h = await health();
    expect(h.codexUsage).toEqual({ accounts: [] });
  }, 30_000);

  test("after a served `cx@` request: the reading, numbers and booleans only — no account id anywhere", async () => {
    proxy = await createProxyServer(
      0,
      undefined,
      undefined,
      false,
      undefined,
      {},
      { callerAuth: "network", quiet: true }
    );
    resetFailoverForTests({});
    const response = await post(messagesBody(true));
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("ok");
    expect(upstream).toHaveLength(1);

    const h = await health();
    expect(h.codexUsage.accounts).toHaveLength(1);
    expect(h.codexUsage.accounts[0]).toMatchObject({
      slot: 1,
      weeklyUsedPercent: 100,
      weeklyResetAt: 1797047700,
      creditsBalance: 16806,
      creditsHasCredits: true,
      exhausted: true,
    });
    expect(h.codexUsage.accounts[0].observedAtMs).toBeGreaterThan(0);
    // The field the incident asked for: numbers only, never a token, never an
    // account id.
    const json = JSON.stringify(h.codexUsage);
    expect(json).not.toContain("acct_");
    expect(json).not.toContain("test-key");
    expect(json).not.toContain("oauth");
  }, 30_000);

  test("an unstreamed request reads the same headers (`/compact` is the real caller)", async () => {
    proxy = await createProxyServer(
      0,
      undefined,
      undefined,
      false,
      undefined,
      {},
      { callerAuth: "network", quiet: true }
    );
    resetFailoverForTests({});
    const response = await post(messagesBody(false));
    expect(response.status).toBe(200);
    const h = await health();
    expect(h.codexUsage.accounts).toHaveLength(1);
    expect(h.codexUsage.accounts[0]).toMatchObject({ weeklyUsedPercent: 100 });
  }, 30_000);

  test("an OAuth request is filed under the digest of the account it signed with", async () => {
    const artifact: RequestAuth = {
      arm: "oauth",
      endpoint: OAUTH_URL,
      headers: { Authorization: "Bearer subscription-token", "chatgpt-account-id": ACCOUNT_ID },
    };
    credentials.getRequestAuth = async (name: string, ctx: RequestAuthContext) => {
      if (name === "openai-codex") return artifact;
      return originalGetRequestAuth.call(credentials, name, ctx);
    };
    proxy = await createProxyServer(
      0,
      undefined,
      undefined,
      false,
      undefined,
      {},
      { callerAuth: "network", quiet: true }
    );
    resetFailoverForTests({});
    const response = await post(messagesBody(true));
    expect(response.status).toBe(200);
    expect(upstream).toHaveLength(1);

    expect(codexUsageAccountKeysForTests()).toEqual([
      codexUsageAccountDigest({ arm: "oauth", headers: { "chatgpt-account-id": ACCOUNT_ID } }),
    ]);
    const h = await health();
    expect(h.codexUsage.accounts).toHaveLength(1);
    expect(h.codexUsage.accounts[0]).toMatchObject({ weeklyUsedPercent: 100 });
    const json = JSON.stringify(h.codexUsage);
    expect(json).not.toContain("acct_");
    expect(json).not.toContain("subscription-token");
    expect(json).not.toContain("oauth");
  }, 30_000);
});
