/**
 * #1697 (grain A) — ROUTE-level pins of the usage ledger, through the real
 * `/v1/messages` route, the real `handleWithCascade` loop and the real
 * `logRequest` ingestion (same harness contract as
 * proxy-server-role-failover-route.test.ts: in-process proxy on a node:http
 * server, custom endpoints answered by a fetch stub) — with one deliberate
 * difference: the custom endpoints live in a SCRATCH config that the suite
 * names through `CLAUDISH_CONFIG_PATH` (#791, the lever of
 * proxy-server-shutdown-socket.test.ts). This file resolves no path under the
 * home, so it never backs up, rewrites or removes `~/.claudish/config.json`
 * (#1696): started outside the tree, where no home sandbox is loaded, it has
 * nothing of the operator's to touch.
 *
 * What only this layer can see:
 *  - pin 8: a cascade walk is TWO finished upstream attempts — two lines, one
 *    `req_n`, `attempt` 0 then 1, exactly ONE `final:true` (the attempt whose
 *    response the client received);
 *  - pin 3: `stream:false` still writes a line (the route's collector drains
 *    the parser, the end point fires inside the handler call);
 *  - pin 4: a non-ok upstream refusal is `status:"upstream_error"` with its
 *    `http`, never a bare local answer;
 *  - pin 7 (stream half): an unwritable ledger directory never stops the
 *    stream — the client still reads `message_stop`, the line is counted
 *    dropped;
 *  - the identity join through the real `logRequest`: headers + system block +
 *    metadata.user_id land on the line;
 *  - `/health` exposes `usageLedger`; the kill switch is live at this layer.
 *
 * NOT pinned here (measured limits, stated on the PR): a lane-budget refusal
 * and a malformed body answer BEFORE ingestion and write no line at all.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resetFailoverForTests, setRoleNominalResolver } from "./fork/failover.js";
import { __resetUsageLedger, __usageLedgerIdle, usageLedgerHealth } from "./fork/usage-ledger.js";
import { setRelayModeSnapshot } from "./handlers/shared/relay-mode-snapshot.js";
import { __resetCaptureDirMemo } from "./handlers/shared/response-capture.js";
import { createProxyServer } from "./proxy-server.js";
import type { ProxyServer } from "./types.js";

// #1719 (remnant): the proxy binds an EPHEMERAL port — `spin()` passes 0 and
// every URL reads the bound value back through `proxyPort()` (the #1702
// recipe); this file claims no fixed proxy port. UPSTREAM_PORT stays a fixed
// claim on purpose (the group-3 DEAD_HUB_PORT precedent, #1780): it is never
// bound at all — the fetch stub below intercepts its URLs — and a fixed value
// keeps the "no listener is involved" property legible; distinct from every
// other in-process route test (19700+, 19851, …, 1998x).
const UPSTREAM_PORT = 19998;
const UPSTREAM_BASE = `http://127.0.0.1:${UPSTREAM_PORT}`;

// #1696: the suite names its own config file through CLAUDISH_CONFIG_PATH
// (#791) — a scratch file under the OS temp dir, never a path under the home.
// The proxy re-reads it per `loadConfig()` call, so it stays in place until
// the proxy is shut down (afterEach).
const SCRATCH_CONFIG_PATH = join(tmpdir(), `claudish-ledger-route-config-${process.pid}.json`);

const LEDGER_DIR = join(tmpdir(), `claudish-ledger-route-${process.pid}`);
/** The pin-7 blocker: a FILE where the ledger directory should be. */
const BLOCKER = join(tmpdir(), `claudish-ledger-blocker-${process.pid}`);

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
  "CLAUDISH_FAILOVER_ACTIVE",
  "CLAUDISH_PROXY_KEY",
  "CLAUDISH_PROXY_KEY_PREVIOUS",
  "CLAUDISH_CAPTURE_DIR",
  "CLAUDISH_DEFAULT_PROVIDER",
  "CLAUDISH_RELAY_UPSTREAM",
  "CLAUDISH_USAGE_LEDGER",
  "CLAUDISH_USAGE_LEDGER_DIR",
  // #1696: neutralized like the rest, then set to SCRATCH_CONFIG_PATH below —
  // an outer CLAUDISH_CONFIG_PATH comes back by name, never assumed unset.
  "CLAUDISH_CONFIG_PATH",
];
const savedEnv: Record<string, string | undefined> = {};

let activeProxy: ProxyServer | null = null;

/** The port the proxy actually bound — spin() passes 0 (#1719/#1702 recipe). */
function proxyPort(): number {
  if (!activeProxy) throw new Error("proxy not spun");
  return activeProxy.port;
}
const realFetch = globalThis.fetch;
let calls: Record<string, number> = {};
/** Per-test upstream behaviours, keyed by the first two URL chars after the base. */
let upstreamAnswer: Record<string, () => Response> = {};
let wallEndpoints: Set<string> = new Set();

const SONNET_NOMINAL = "nom-ep@fake-nom";

function healthySSE(): Response {
  const chunk = (delta: any, finish_reason: string | null = null, usage?: any) =>
    `data: ${JSON.stringify({
      id: "chatcmpl-fake",
      object: "chat.completion.chunk",
      created: 1,
      model: "fake-c",
      choices: [{ index: 0, delta, finish_reason }],
      ...(usage ? { usage } : {}),
    })}\n\n`;
  const sse = `${
    chunk({ role: "assistant", content: "" }) +
    chunk({ content: "Hello from the cascade." }) +
    chunk({}, "stop", {
      prompt_tokens: 40,
      completion_tokens: 5,
      total_tokens: 45,
      prompt_tokens_details: { cached_tokens: 10 },
    })
  }data: [DONE]\n\n`;
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(sse));
        controller.close();
      },
    }),
    { status: 200, headers: { "content-type": "text/event-stream" } }
  );
}

function quotaWall(): Response {
  return new Response(
    JSON.stringify({ detail: "Check your subscription on https://example.invalid/subscription" }),
    { status: 402, headers: { "content-type": "application/json" } }
  );
}

const IDENTITY_HEADERS = {
  "x-claudish-machine": "seat-a",
  "x-claudish-workspace": "claudish",
};

const IDENTITY_BODY = {
  system: [
    {
      type: "text",
      text:
        "You are Claude Code.\n" +
        "x-anthropic-billing-header: cc_version=2.1.330.abc; cc_entrypoint=cli; cc_workload=main; cc_is_subagent=true\n" +
        "Primary working directory: D:\\Dev\\claudish",
    },
  ],
  metadata: {
    user_id: JSON.stringify({
      device_id: "deadbeef-0000-4000-8000-000000000000",
      account_uuid: "00000000-0000-0000-0000-000000000000",
      session_id: "0A1B2C3D-9988-7766-5544-33221100ffeeddcc",
    }),
  },
};

async function postMessage(
  model: string,
  opts: {
    stream?: boolean;
    body?: Record<string, unknown>;
    headers?: Record<string, string>;
  } = {}
): Promise<Response> {
  return realFetch(`http://127.0.0.1:${proxyPort()}/v1/messages`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "anthropic-version": "2023-06-01",
      connection: "close",
      ...(opts.headers ?? {}),
    },
    body: JSON.stringify({
      model,
      max_tokens: 64,
      stream: opts.stream === true,
      messages: [{ role: "user", content: "say hi" }],
      ...(opts.body ?? {}),
    }),
  });
}

function ledgerFiles(): string[] {
  try {
    return readdirSync(LEDGER_DIR)
      .filter((f) => f.startsWith("usage-"))
      .sort();
  } catch {
    return [];
  }
}

async function waitIdle(timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!__usageLedgerIdle() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5));
  expect(__usageLedgerIdle()).toBe(true);
}

function readLines(): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (const f of ledgerFiles()) {
    for (const raw of readFileSync(join(LEDGER_DIR, f), "utf8").split("\n")) {
      if (raw.length > 0) out.push(JSON.parse(raw) as Record<string, unknown>);
    }
  }
  return out;
}

/** Wait for exactly `n` lines (the route answered, the writer drains async). */
async function expectLines(n: number): Promise<Record<string, unknown>[]> {
  const deadline = Date.now() + 5000;
  while (readLines().length < n && Date.now() < deadline)
    await new Promise((r) => setTimeout(r, 10));
  await waitIdle();
  const lines = readLines();
  expect(lines).toHaveLength(n);
  return lines;
}

function resetDelegation(
  extra: Record<string, string> = {},
  nominals: Record<string, string | undefined> = { sonnet: SONNET_NOMINAL }
): void {
  resetFailoverForTests({
    CLAUDISH_FAILOVER_SONNET: "s0-ep@fake-s0",
    CLAUDISH_FAILOVER_AUTO: "1",
    CLAUDISH_FAILOVER_ARM_AFTER: "1",
    ...extra,
  });
  setRoleNominalResolver((r) => nominals[r]);
}

/** Failover armed for nothing and with no step to walk: a refusal surfaces as-is. */
function resetNoCascade(): void {
  resetFailoverForTests({ CLAUDISH_FAILOVER_AUTO: "1", CLAUDISH_FAILOVER_ARM_AFTER: "1" });
  setRoleNominalResolver((r) => (r === "sonnet" ? SONNET_NOMINAL : undefined));
}

async function spin(modelMap?: Record<string, string>): Promise<void> {
  activeProxy = await createProxyServer(
    0,
    undefined,
    undefined,
    false,
    undefined,
    modelMap,
    {
      quiet: true,
    }
  );
}

beforeEach(() => {
  __resetUsageLedger();
  __resetCaptureDirMemo();
  // The relay mailbox is process-wide: a NOMINAL value another test file left
  // behind would suppress every ledger line below (the enqueue gate). This file
  // runs on a HUB (no relay configured): neutral in, neutral out.
  setRelayModeSnapshot(null);
  calls = { nm: 0, s0: 0 };
  upstreamAnswer = {};
  wallEndpoints = new Set(["nm"]);
  rmSync(LEDGER_DIR, { recursive: true, force: true });

  const ep = (name: string) => ({
    kind: "simple",
    url: `${UPSTREAM_BASE}/${name}/v1`,
    format: "openai",
    apiKey: "test-key",
  });
  writeFileSync(
    SCRATCH_CONFIG_PATH,
    JSON.stringify({ customEndpoints: { "nom-ep": ep("nm"), "s0-ep": ep("s0") } }),
    "utf-8"
  );

  for (const k of SANDBOX_ENV_KEYS) {
    savedEnv[k] = process.env[k];
    delete process.env[k];
  }
  process.env.CLAUDISH_USAGE_LEDGER_DIR = LEDGER_DIR;
  process.env.CLAUDISH_CONFIG_PATH = SCRATCH_CONFIG_PATH;
  globalThis.fetch = (async (input: any, init: any) => {
    const url = typeof input === "string" ? input : String(input?.url ?? "");
    if (!url.startsWith(UPSTREAM_BASE)) return realFetch(input, init);
    const which = url.slice(UPSTREAM_BASE.length + 1, UPSTREAM_BASE.length + 3);
    calls[which] = (calls[which] ?? 0) + 1;
    const scripted = upstreamAnswer[which];
    if (scripted) return scripted();
    if (wallEndpoints.has(which)) return quotaWall();
    return healthySSE();
  }) as typeof fetch;
});

afterEach(async () => {
  globalThis.fetch = realFetch;
  if (activeProxy) {
    await activeProxy.shutdown();
    activeProxy = null;
  }
  // #1696: only now is the scratch config gone — the proxy is down, so no
  // per-request `loadConfig()` can read a missing file. The outer
  // CLAUDISH_CONFIG_PATH comes back with the SANDBOX_ENV_KEYS loop below.
  rmSync(SCRATCH_CONFIG_PATH, { force: true });
  for (const k of SANDBOX_ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  resetFailoverForTests();
  await waitIdle();
  __resetUsageLedger();
  setRelayModeSnapshot(null);
  rmSync(LEDGER_DIR, { recursive: true, force: true });
  rmSync(BLOCKER, { force: true });
});

// ---- pin 8 ------------------------------------------------------------------------

describe("#1697 pin 8 — a cascade walk is two finished attempts, one final line", () => {
  test("nominal 402 then step 0 serving: two lines, same req_n, attempt 0/1, exactly one final:true", async () => {
    await spin({ sonnet: "nom-ep@fake-nom" });
    resetDelegation();
    // nm walls (402) — the request-side nominal; s0 is healthy.

    const r = await postMessage("claude-sonnet-5", {
      body: IDENTITY_BODY,
      headers: IDENTITY_HEADERS,
    });
    expect(r.status).toBe(200);
    expect(calls.nm).toBe(1); // the nominal was PAID and refused…
    expect(calls.s0).toBe(1); // …then the walk served step 0

    const lines = await expectLines(2);
    const reqNs = new Set(lines.map((l) => l.req_n));
    expect(reqNs.size).toBe(1);
    const reqN = [...reqNs][0];
    expect(typeof reqN).toBe("number");

    expect(lines.map((l) => l.attempt)).toEqual([0, 1]);
    expect(lines.map((l) => l.final)).toEqual([false, true]);

    // Attempt 0 — the nominal's own refusal. The `provider`/`model_served`
    // pair is the one a SERVED line publishes for the same attempt (the
    // provider profile's name, the bare model the resp-* capture records) —
    // one convention across refused and served lines.
    expect(lines[0]).toMatchObject({
      status: "upstream_error",
      http: 402,
      parser: null,
      provider: "nom-ep",
      model_served: "fake-nom",
      role: "sonnet",
      step: 0,
      direction: null, // the nominal is no cascade step: no step direction
      model_req: "claude-sonnet-5",
      machine: "seat-a",
      workspace: "claudish",
      relay: "hub",
      in: null,
      cache_read: null,
      cache_create: null,
      out: null,
    });

    // Attempt 1 — the serving step, with the usage the client received.
    expect(lines[1]).toMatchObject({
      status: "ok",
      http: 200,
      parser: "openai",
      provider: "s0-ep",
      model_served: "fake-s0",
      role: "sonnet",
      step: 1,
      direction: "degraded", // a cascade step with no _DIRECTION set: the module's own word
      in: 30,
      cache_read: 10,
      cache_create: 0,
      out: 5,
    });
    expect(typeof lines[1].elapsed_ms).toBe("number");
  }, 30_000);
});

// ---- pin 3 ------------------------------------------------------------------------

describe("#1697 pin 3 — stream:false writes a line, identity joined at ingestion", () => {
  test("the route's collector drains the parser: one final line, every identity field", async () => {
    await spin({ sonnet: "nom-ep@fake-nom" });
    resetDelegation();
    wallEndpoints = new Set(); // nothing walls

    const r = await postMessage("claude-sonnet-5", {
      body: IDENTITY_BODY,
      headers: IDENTITY_HEADERS,
    });
    expect(r.status).toBe(200);
    const body = (await r.json()) as { type?: string; content?: unknown[] };
    expect(body.type).toBe("message");

    const lines = await expectLines(1);
    const line = lines[0];
    expect(line).toMatchObject({
      attempt: 0,
      final: true,
      status: "ok",
      http: 200,
      parser: "openai",
      model_req: "claude-sonnet-5",
      machine: "seat-a",
      workspace: "claudish",
      cwd_tail: "claudish",
      session8: "0a1b2c3d",
      device8: "deadbeef",
      entrypoint: "cli",
      workload: "main",
      subagent: true,
      lane: null,
      role: "sonnet",
      step: 0,
      relay: "hub",
      in: 30,
      cache_read: 10,
      cache_create: 0,
      out: 5,
    });
    expect(typeof line.ts).toBe("string");
    expect(typeof line.ts_req).toBe("string");
    expect(typeof line.instance).toBe("string");
    expect(typeof line.req_n).toBe("number");
  }, 30_000);
});

// ---- pin 4 ------------------------------------------------------------------------

describe("#1697 pin 4 — an upstream refusal is a line with its http, never a bare local answer", () => {
  test("a quota wall with no cascade to walk: one upstream_error line, http 402, final", async () => {
    await spin({ sonnet: "nom-ep@fake-nom" });
    // No cascade rule: the 402 arms the bucket and has nowhere to walk, so
    // the refusal itself is what the client receives.
    resetNoCascade();
    // (A 429 is not the vehicle here: the transport retries it with backoff
    // for tens of seconds — a different, slower pin, not a ledger question.)

    const r = await postMessage("claude-sonnet-5", {
      body: IDENTITY_BODY,
      headers: IDENTITY_HEADERS,
    });
    expect(r.status).not.toBe(200);
    expect(calls.nm).toBe(1); // refused once, nothing re-paid

    const lines = await expectLines(1);
    expect(lines[0]).toMatchObject({
      attempt: 0,
      final: true,
      status: "upstream_error",
      http: 402,
      parser: null,
      provider: "nom-ep",
      model_served: "fake-nom",
      model_req: "claude-sonnet-5",
      machine: "seat-a",
      role: "sonnet",
      step: 0,
      in: null,
      out: null,
    });
  }, 30_000);
});

// ---- the handed stream ------------------------------------------------------------

describe("#1697 — a handed stream writes its line at its own end point", () => {
  test("stream:true: one line, final, after the client drains the stream", async () => {
    await spin({ sonnet: "nom-ep@fake-nom" });
    resetDelegation();
    wallEndpoints = new Set();

    const r = await postMessage("claude-sonnet-5", {
      stream: true,
      body: IDENTITY_BODY,
      headers: IDENTITY_HEADERS,
    });
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type") ?? "").toContain("text/event-stream");
    const text = await r.text();
    expect(text).toContain("message_stop");

    const lines = await expectLines(1);
    expect(lines[0]).toMatchObject({
      attempt: 0,
      final: true,
      status: "ok",
      http: 200,
      parser: "openai",
      machine: "seat-a",
      in: 30,
      cache_read: 10,
      out: 5,
    });
  }, 30_000);
});

// ---- /health and the kill switch --------------------------------------------------

describe("#1697 — /health publishes the counters; the kill switch is live", () => {
  test("/health.usageLedger: enabled, written, dropped, lastError", async () => {
    await spin({ sonnet: "nom-ep@fake-nom" });
    resetDelegation();
    wallEndpoints = new Set();

    const before = await realFetch(`http://127.0.0.1:${proxyPort()}/health`);
    expect(before.status).toBe(200);
    const beforeBody = (await before.json()) as { usageLedger?: Record<string, unknown> };
    expect(beforeBody.usageLedger).toMatchObject({
      enabled: true,
      written: 0,
      dropped: 0,
      lastError: null,
    });

    const r = await postMessage("claude-sonnet-5", {
      body: IDENTITY_BODY,
      headers: IDENTITY_HEADERS,
    });
    expect(r.status).toBe(200);
    await expectLines(1);

    const after = await realFetch(`http://127.0.0.1:${proxyPort()}/health`);
    const afterBody = (await after.json()) as { usageLedger?: Record<string, unknown> };
    expect(afterBody.usageLedger).toMatchObject({
      enabled: true,
      written: 1,
      dropped: 0,
      lastError: null,
    });
    expect(usageLedgerHealth().written).toBe(1);
  }, 30_000);

  test("CLAUDISH_USAGE_LEDGER=0: nothing written, /health says disabled; unset again writes", async () => {
    await spin({ sonnet: "nom-ep@fake-nom" });
    resetDelegation();
    wallEndpoints = new Set();

    process.env.CLAUDISH_USAGE_LEDGER = "0";
    const off = await postMessage("claude-sonnet-5", {
      body: IDENTITY_BODY,
      headers: IDENTITY_HEADERS,
    });
    expect(off.status).toBe(200);
    await waitIdle();
    expect(ledgerFiles()).toEqual([]);
    const health = (await (await realFetch(`http://127.0.0.1:${proxyPort()}/health`)).json()) as {
      usageLedger?: Record<string, unknown>;
    };
    expect(health.usageLedger).toMatchObject({ enabled: false, written: 0 });

    process.env.CLAUDISH_USAGE_LEDGER = "";
    const on = await postMessage("claude-sonnet-5", {
      body: IDENTITY_BODY,
      headers: IDENTITY_HEADERS,
    });
    expect(on.status).toBe(200);
    const lines = await expectLines(1); // live re-read: no restart
    expect(lines[0].final).toBe(true);
  }, 30_000);
});

// ---- pin 7, stream half -----------------------------------------------------------

describe("#1697 pin 7 (stream half) — an unwritable ledger dir never stops the stream", () => {
  test("the client still reads message_stop; the line is counted dropped with its cause", async () => {
    // A FILE where the directory should be: mkdir under it fails.
    rmSync(BLOCKER, { force: true });
    writeFileSync(BLOCKER, "not a directory");
    process.env.CLAUDISH_USAGE_LEDGER_DIR = join(BLOCKER, "usage-ledger");

    await spin({ sonnet: "nom-ep@fake-nom" });
    resetDelegation();
    wallEndpoints = new Set();

    const r = await postMessage("claude-sonnet-5", {
      stream: true,
      body: IDENTITY_BODY,
      headers: IDENTITY_HEADERS,
    });
    expect(r.status).toBe(200);
    const text = await r.text();
    expect(text).toContain("message_stop"); // never-hang holds

    await waitIdle();
    const health = usageLedgerHealth();
    expect(health.written).toBe(0);
    expect(health.dropped).toBe(1);
    expect(health.lastError).toMatch(/^append: /);
  }, 30_000);
});

// ---- #1797: cwd_tail is read where Claude Code writes the preamble ------------------

/**
 * #1797 — a body SHAPED LIKE REAL Claude Code traffic, reduced from 1 240
 * request captures of po-2026 (18/12): `system` carries the billing line and
 * NO working-directory marker; `messages[0]` is a user message of context
 * blocks; the preamble is an INLINE `role: "system"` message — index 1 in a
 * fresh session, index 4 once the conversation was compacted (the first user
 * message is then a summary that can QUOTE an older preamble) — and a later
 * inline system message restates the environment when the directory changes.
 */
function harnessMessage(cwd: string, header = "# Environment info"): Record<string, unknown> {
  return {
    role: "system",
    // On the real wire the marker sits >= 5 000 chars into a >= 20 000-char message.
    content:
      `${"Harness context line.\n".repeat(900)}${header}\n` +
      `- Primary working directory: ${cwd}\n` +
      `- Is a git repository: true\n- Platform: win32\n${"Trailing harness line.\n".repeat(600)}`,
  };
}
const textBlock = (text: string) => ({ type: "text", text });
const userContext = (prompt: string) => [
  textBlock(
    "<system-reminder>\nAs you answer the user's questions, you can use the following context:\n</system-reminder>"
  ),
  ...Array.from({ length: 8 }, (_, i) => textBlock(`Context block ${i}.`)),
  textBlock(prompt),
];
function claudeCodeBody(messages: Record<string, unknown>[]): Record<string, unknown> {
  return {
    system: [
      {
        type: "text",
        text:
          "You are Claude Code, Anthropic's official CLI for Claude.\n" +
          "x-anthropic-billing-header: cc_version=2.1.330.abc; cc_entrypoint=claude-vscode; cc_workload=main",
      },
    ],
    messages,
    metadata: IDENTITY_BODY.metadata,
  };
}

describe("#1797 — cwd_tail is read where Claude Code writes the preamble", () => {
  test("a fresh session: the marker only in the inline system message -> basename, lowercased", async () => {
    await spin({ sonnet: "nom-ep@fake-nom" });
    resetDelegation();
    wallEndpoints = new Set();

    const r = await postMessage("claude-sonnet-5", {
      body: claudeCodeBody([
        { role: "user", content: userContext("Summarise the queue.") },
        harnessMessage("D:\\Dev\\CoursIA-2"),
      ]),
      headers: IDENTITY_HEADERS,
    });
    expect(r.status).toBe(200);

    const lines = await expectLines(1);
    expect(lines[0]).toMatchObject({
      final: true,
      status: "ok",
      machine: "seat-a",
      workspace: "claudish",
      cwd_tail: "coursia-2",
      session8: "0a1b2c3d",
      device8: "deadbeef",
      entrypoint: "claude-vscode",
      workload: "main",
      subagent: false,
    });
  }, 30_000);

  test("a compacted session: the summary quotes an older preamble in the first user message; the harness message at index 4 wins", async () => {
    await spin({ sonnet: "nom-ep@fake-nom" });
    resetDelegation();
    wallEndpoints = new Set();

    const summaryEcho = [
      ...Array.from({ length: 14 }, (_, i) => textBlock(`Context block ${i}.`)),
      textBlock(
        "This session is being continued from a previous conversation that ran out of context.\n" +
          "…\n- Primary working directory: D:\\Dev\\quoted-old-lane\n…"
      ),
    ];
    const r = await postMessage("claude-sonnet-5", {
      body: claudeCodeBody([
        { role: "user", content: summaryEcho },
        { role: "assistant", content: [textBlock("Understood.")] },
        { role: "user", content: [textBlock("Continue the triage.")] },
        { role: "assistant", content: [textBlock("Reading the queue.")] },
        harnessMessage("D:\\Dev\\ci-relance-32322"),
      ]),
      headers: IDENTITY_HEADERS,
    });
    expect(r.status).toBe(200);

    const lines = await expectLines(1);
    expect(lines[0].cwd_tail).toBe("ci-relance-32322");
  }, 30_000);

  test("a prose echo deeper in the conversation never wins; a later environment update does", async () => {
    await spin({ sonnet: "nom-ep@fake-nom" });
    resetDelegation();
    wallEndpoints = new Set();

    const echo = await postMessage("claude-sonnet-5", {
      body: claudeCodeBody([
        { role: "user", content: userContext("hello") },
        harnessMessage("D:\\Dev\\real-lane"),
        {
          role: "assistant",
          content: [
            textBlock("The preamble read `Primary working directory: D:\\Dev\\assistant-echo`."),
          ],
        },
        {
          role: "user",
          content: [textBlock("Compare with Primary working directory: D:\\Dev\\user-echo")],
        },
      ]),
      headers: IDENTITY_HEADERS,
    });
    expect(echo.status).toBe(200);
    const updated = await postMessage("claude-sonnet-5", {
      body: claudeCodeBody([
        { role: "user", content: userContext("hello") },
        harnessMessage("D:\\Dev\\real-lane"),
        { role: "assistant", content: [textBlock("ok")] },
        { role: "user", content: [textBlock("next")] },
        {
          role: "system",
          content:
            "# Environment information (updated during session):\n" +
            "- Primary working directory: D:\\Dev\\real-lane\\.claude\\worktrees\\wt-1797 (was D:\\Dev\\real-lane)\n" +
            "- Is a git repository: true",
        },
      ]),
      headers: IDENTITY_HEADERS,
    });
    expect(updated.status).toBe(200);

    const lines = await expectLines(2);
    expect(lines[0].cwd_tail).toBe("real-lane");
    expect(lines[1].cwd_tail).toBe("wt-1797");
  }, 30_000);

  test("`system` still decides first: a marker there beats a marker in the conversation", async () => {
    await spin({ sonnet: "nom-ep@fake-nom" });
    resetDelegation();
    wallEndpoints = new Set();

    const r = await postMessage("claude-sonnet-5", {
      body: {
        ...claudeCodeBody([
          { role: "user", content: userContext("hello") },
          harnessMessage("D:\\Dev\\from-message"),
        ]),
        system: [
          {
            type: "text",
            text:
              "You are Claude Code.\n" +
              "(x-anthropic-billing-header: cc_version=2.1.330.abc; cc_entrypoint=cli; cc_workload=main)\n" +
              "Primary working directory: D:\\Dev\\from-system",
          },
        ],
      },
      headers: IDENTITY_HEADERS,
    });
    expect(r.status).toBe(200);

    const lines = await expectLines(1);
    expect(lines[0].cwd_tail).toBe("from-system");
  }, 30_000);

  test("no marker anywhere (another client) -> cwd_tail stays null", async () => {
    await spin({ sonnet: "nom-ep@fake-nom" });
    resetDelegation();
    wallEndpoints = new Set();

    const r = await postMessage("claude-sonnet-5", {
      body: claudeCodeBody([{ role: "user", content: "say hi" }]),
      headers: IDENTITY_HEADERS,
    });
    expect(r.status).toBe(200);

    const lines = await expectLines(1);
    expect(lines[0].cwd_tail).toBeNull();
  }, 30_000);
});
