import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { credentials } from "./auth/credentials/authority.js";
import { resetFailoverForTests } from "./fork/failover.js";
import { createProxyServer } from "./proxy-server.js";
import { sandboxedHomePath } from "./test-support/sandboxed-home-path.js";
import type { ProxyServer } from "./types.js";

const configDir = join(homedir(), ".claudish");
const configPath = sandboxedHomePath(join(configDir, "config.json"));
const billing = "x-anthropic-billing-header: cc_version=2.1.353.6d5; cc_entrypoint=claude-vscode;";
const opener =
  "You are Claude Code, Anthropic's official CLI for Claude, running within the Claude Agent SDK.";
const rewritten =
  "You are an AI coding agent working in a command-line agent harness. If asked who you are, name your actual model and the company that made it.";
const harness =
  "You are an interactive agent.\n\n# Harness\n - Text you output is shown to the user.";
const clientSystem = [
  { type: "text", text: billing },
  { type: "text", text: opener, cache_control: { type: "ephemeral", ttl: "1h" } },
  { type: "text", text: harness, cache_control: { type: "ephemeral", ttl: "1h" } },
];
let backup: string | null = null;
let savedEnv: Record<string, string | undefined> = {};
let proxy: ProxyServer | null = null;
let upstream: Record<string, unknown>[] = [];
const realFetch = globalThis.fetch;

function sse(frames: [string | null, unknown][]): Response {
  return new Response(
    frames
      .map(
        ([event, data]) =>
          `${event ? `event: ${event}\n` : ""}data: ${typeof data === "string" ? data : JSON.stringify(data)}\n\n`
      )
      .join(""),
    { status: 200, headers: { "content-type": "text/event-stream" } }
  );
}
function answer(url: string): Response {
  if (url.endsWith("/responses"))
    return sse([
      [null, { type: "response.created", response: { id: "resp_fake" } }],
      [
        null,
        {
          type: "response.output_text.delta",
          item_id: "m",
          output_index: 0,
          content_index: 0,
          delta: "ok",
        },
      ],
      [
        null,
        {
          type: "response.completed",
          response: { id: "resp_fake", usage: { input_tokens: 5, output_tokens: 2 } },
        },
      ],
    ]);
  if (url.endsWith("/messages"))
    return sse([
      [
        "message_start",
        {
          type: "message_start",
          message: {
            id: "msg_fake",
            type: "message",
            role: "assistant",
            content: [],
            model: "fake",
            usage: { input_tokens: 5, output_tokens: 0 },
          },
        },
      ],
      [
        "content_block_start",
        { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      ],
      [
        "content_block_delta",
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
      ],
      ["content_block_stop", { type: "content_block_stop", index: 0 }],
      [
        "message_delta",
        { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } },
      ],
      ["message_stop", { type: "message_stop" }],
    ]);
  if (url.endsWith("/chat/completions")) {
    const chunk = (delta: unknown, finish_reason: string | null) => ({
      id: "c",
      object: "chat.completion.chunk",
      created: 1,
      model: "fake",
      choices: [{ index: 0, delta, finish_reason }],
    });
    return sse([
      [null, chunk({ role: "assistant", content: "ok" }, null)],
      [null, chunk({}, "stop")],
      [null, "[DONE]"],
    ]);
  }
  throw new Error(`unexpected upstream call ${url}`);
}
function readBody(init?: RequestInit): Record<string, unknown> {
  const raw = init?.body;
  if (typeof raw === "string") return JSON.parse(raw);
  if (!(raw instanceof Uint8Array)) throw new Error("unreadable upstream body");
  const gzipped = new Headers(init?.headers).get("content-encoding") === "gzip";
  return JSON.parse(new TextDecoder().decode(gzipped ? Bun.gunzipSync(new Uint8Array(raw)) : raw));
}
async function served(
  model: string,
  system: unknown,
  headers: Record<string, string> = {}
): Promise<unknown> {
  const response = await realFetch(`http://127.0.0.1:${proxy?.port}/v1/messages`, {
    method: "POST",
    headers: {
      connection: "close",
      "content-type": "application/json",
      "anthropic-version": "2023-06-01",
      ...headers,
    },
    body: JSON.stringify({
      model,
      max_tokens: 64,
      stream: true,
      system,
      messages: [{ role: "user", content: "say hi" }],
    }),
  });
  await response.text();
  expect(response.status).toBe(200);
  expect(upstream.length).toBe(1);
  const body = upstream[0];
  if ("instructions" in body) return body.instructions;
  if ("system" in body) return body.system;
  const messages = body.messages as { role: string; content: unknown }[];
  const systems = messages.filter((m) => m.role === "system");
  expect(systems.length).toBeLessThanOrEqual(1);
  return systems[0]?.content;
}
beforeEach(async () => {
  upstream = [];
  savedEnv = {};
  const keys = new Set([
    "OPENAI_CODEX_API_KEY",
    "OPENAI_CODEX_BASE_URL",
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_AUTH_TOKEN",
    ...Object.keys(process.env).filter((k) => k.startsWith("CLAUDISH_")),
  ]);
  for (const key of keys) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  process.env.OPENAI_CODEX_API_KEY = "test-key";
  backup = existsSync(configPath) ? readFileSync(configPath, "utf-8") : null;
  mkdirSync(configDir, { recursive: true });
  writeFileSync(
    configPath,
    JSON.stringify({
      customEndpoints: {
        "oa-ep": {
          kind: "simple",
          url: "http://127.0.0.1:19981/oa/v1",
          format: "openai",
          apiKey: "test-key",
        },
        "an-ep": {
          kind: "complex",
          displayName: "Anthropic-shaped",
          transport: "anthropic",
          baseUrl: "http://127.0.0.1:19981/an",
          apiPath: "/v1/messages",
          streamFormat: "anthropic-sse",
          apiKey: "test-key",
        },
      },
    }),
    "utf-8"
  );
  globalThis.fetch = (async (
    input: Parameters<typeof fetch>[0],
    init?: Parameters<typeof fetch>[1]
  ) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const response = answer(url);
    upstream.push(readBody(init));
    return response;
  }) as typeof fetch;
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
});
afterEach(async () => {
  globalThis.fetch = realFetch;
  process.env.CLAUDISH_SHUTDOWN_GRACE_MS = "100";
  await proxy?.shutdown();
  proxy = null;
  delete process.env.CLAUDISH_SHUTDOWN_GRACE_MS;
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  if (backup === null) rmSync(configPath, { force: true });
  else writeFileSync(configPath, backup, "utf-8");
  // #1370, for a second provider: row S3 sets OPENAI_CODEX_API_KEY, and the
  // credential authority MEMOIZES the key — the memo survives the env scrub
  // and the next file's Codex row then looks credentialed (the wire's 400
  // where it expects the local 503). Released HERE, where the key is
  // introduced.
  credentials.invalidate("openai-codex");
});
describe("#2010: system text on each upstream wire", () => {
  test("S1 OpenAI-shaped", async () => {
    expect(await served("oa-ep@fake-model", clientSystem)).toBe(`${rewritten}\n\n${harness}`);
  }, 30_000);
  test("S2 Anthropic-shaped", async () => {
    expect(await served("an-ep@fake-model", clientSystem)).toBe(`${rewritten}\n\n${harness}`);
  }, 30_000);
  test("S3 Codex instructions", async () => {
    expect(await served("cx@gpt-6.1-terra", clientSystem)).toBe(`${rewritten}\n\n${harness}`);
  }, 30_000);
  test("S4 native Anthropic unchanged", async () => {
    expect(
      await served("claude-opus-5-6", clientSystem, {
        authorization: `Bearer sk-ant-oat01-${"x".repeat(90)}`,
      })
    ).toEqual(clientSystem);
  }, 30_000);
  test("S5 client empty text dropped, unknown shape retained", async () => {
    const odd = { type: "note", value: 1 };
    expect(
      await served("oa-ep@fake-model", [
        { type: "text", text: "" },
        { type: "text", text: "Kept." },
        odd,
      ])
    ).toBe(`Kept.\n\n${JSON.stringify(odd)}`);
  }, 30_000);
});
