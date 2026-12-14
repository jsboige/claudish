/**
 * #1239 — route-level pins: a liveness probe is answered by the nominal's own
 * verdict, AT ONCE, on both ingresses — and it never walks the cascade.
 *
 * Mirrors the proxy-server-upstream-error-marker.test.ts and
 * proxy-server-overload-walk-route.test.ts harnesses: the REAL routes
 * in-process (createProxyServer on a loopback port), the proxy→endpoint leg
 * intercepted (fake custom endpoints), the client→proxy leg on the real
 * network. The fake stands for the measured incident: a busy provider
 * (myia-po-2026, 2026-12-06 00:14→00:21Z — the hub's overload patience answered
 * two watchdog probes only after ~305 s each while the local process was
 * healthy, and the 2/2 confirmation restarted a healthy sidecar, cutting eight
 * clients awaiting their first byte).
 *
 * The three waits a busy provider triggers, and what a probe does with each:
 * - the TRANSPORT's 429 ladder (2..30 s, here up to 150 s under Retry-After):
 *   skipped for the probe (pinned in providers/transport/openai.test.ts);
 * - the HANDLER's overload patience (~305 s): skipped, the 529 is answered at
 *   once (pinned in handlers/shared/liveness-probe.test.ts);
 * - the ROUTE's recovery walk (#299 B — paid work for a client's turn):
 *   skipped, the probe's verdict is the nominal's answer, already marked.
 *
 * Pins:
 * - probe → 529, MARKED `x-claudish-upstream-error: 1` (the #1213 marker, same
 *   fact: the provider answered busy — see the conversion site's comment),
 *   ONE upstream call, fast with the PRODUCTION spreads in place — streaming
 *   and JSON, /v1/messages and /v1/chat/completions alike.
 * - the walk: zero step calls for a probe, one countable skip line; the same
 *   busy provider without the header still walks and gets served (the control
 *   that proves the rule was walk-eligible, so the zero is the skip's doing).
 * - the probe header never reaches the provider (composed lane outbound
 *   headers).
 * - residual, named here so nobody reads this suite as covering it: a provider
 *   that neither answers nor refuses within the caller's bound is NOT covered
 *   — the 2/2 confirmation stays the guard for that class.
 *
 * Mutation proof — each red below: delete the route's probe skip; delete the
 * handler's bypass; widen the bypass to every request; drop the marker.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { resetFailoverForTests, setRoleNominalResolver } from "./fork/failover.js";
import { setPatientBackoffTimingsForTests } from "./handlers/composed-handler.js";
import {
  PROBE_HEADER,
  PROBE_MARKER,
} from "./handlers/shared/liveness-probe.js";
import {
  UPSTREAM_ERROR_HEADER,
  UPSTREAM_ERROR_MARKER,
} from "./handlers/shared/upstream-error-marker.js";
import { createProxyServer } from "./proxy-server.js";
import { sandboxedHomePath } from "./test-support/sandboxed-home-path.js";
import type { ProxyServer } from "./types.js";

// ---- harness -----------------------------------------------------------------

// #1702/#1719 — NO fixed port is claimed here. The proxy binds an ephemeral
// port (0) and its URL is taken from the running server (`ProxyServer.port`,
// which `createProxyServer` resolves from `server.address()`). The upstream
// below is a fetch stub, never a socket.
let PROXY_PORT = 0;
const UPSTREAM_BASE = "http://127.0.0.1:39996"; // never dialed: fetch intercepted

const CONFIG_DIR = join(homedir(), ".claudish");
const REAL_CONFIG_PATH = sandboxedHomePath(join(CONFIG_DIR, "config.json"));
let configBackup: string | null = null;
let configExisted = false;

// Same hermeticism contract as proxy-server-upstream-error-marker.test.ts: a
// provisioned machine must behave like a bare CI runner.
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
  "CLAUDISH_FAILOVER_SONNET",
  "CLAUDISH_FAILOVER_AUTO",
  "CLAUDISH_FAILOVER_ARM_AFTER",
  "CLAUDISH_FAILOVER_OVERLOAD_WALK",
  "CLAUDISH_FAILOVER_WALK_BUDGET_MS",
  "CLAUDISH_PROXY_KEY",
  "CLAUDISH_PROXY_KEY_PREVIOUS",
  "CLAUDISH_CAPTURE_DIR",
  "CLAUDISH_RELAY_UPSTREAM",
  "CLAUDISH_CONNECT_RETRY_LINK",
  "CLAUDISH_CONNECT_RETRY_LINK_MAX",
  "CLAUDISH_CONNECT_RETRY_LINK_DELAYS_MS",
  "CLAUDISH_CONNECT_RETRY_MAX",
  "CLAUDISH_CONNECT_RETRY_DELAYS_MS",
];
const savedEnv: Record<string, string | undefined> = {};

let activeProxy: ProxyServer | null = null;
const realFetch = globalThis.fetch;

const SONNET_NOMINAL = "nom-ep@fake-nom";
/** One step, not armed: the nominal's overload is exactly what the #299 B walk
 *  exists to recover — and what a probe must NOT pay for. */
const WALK_ENV = {
  CLAUDISH_FAILOVER_SONNET: "s0-ep@fake-s0",
  CLAUDISH_FAILOVER_AUTO: "1",
  CLAUDISH_FAILOVER_ARM_AFTER: "1",
} as Record<string, string>;

const calls: Record<string, number> = {};
/** Outbound header NAMES seen on the proxy→endpoint leg. */
const outboundNames: string[] = [];
/** The countable lines a seat greps for, off BOTH channels. */
let logLines: string[] = [];
const realConsoleLog = console.log.bind(console.log);
const realStderrWrite = process.stderr.write.bind(process.stderr);

/** The busy provider's answer: GLM Coding's real shape, a plain 429 whose body
 *  names the overload (isTransientOverload matches) and names no quota. NO
 *  Retry-After: the production transport ladder is 2 s on its first rung. */
function overload429(): Response {
  return new Response(
    JSON.stringify({
      error: { type: "rate_limit_error", message: "The server cluster is overloaded, try again later" },
    }),
    { status: 429, headers: { "content-type": "application/json" } }
  );
}

function overload503(): Response {
  return new Response(JSON.stringify({ error: { message: "The engine is currently overloaded" } }), {
    status: 503,
    headers: { "content-type": "application/json" },
  });
}

function healthySSE(): Response {
  const chunk = (delta: Record<string, unknown>, finish_reason: string | null = null) =>
    `data: ${JSON.stringify({
      id: "chatcmpl-lp-route",
      object: "chat.completion.chunk",
      created: 1,
      model: "fake-s0",
      choices: [{ index: 0, delta, finish_reason }],
    })}\n\n`;
  const sse =
    chunk({ role: "assistant", content: "" }) +
    chunk({ content: "Hello from the cascade." }) +
    chunk({}, "stop") +
    "data: [DONE]\n\n";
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

/** What the busy nominal answers for the next request. */
let nominalAnswer: () => Response = overload429;

beforeEach(() => {
  calls.nm = 0;
  calls.s0 = 0;
  outboundNames.length = 0;
  logLines = [];
  configExisted = existsSync(REAL_CONFIG_PATH);
  configBackup = configExisted ? readFileSync(REAL_CONFIG_PATH, "utf-8") : null;
  mkdirSync(CONFIG_DIR, { recursive: true });
  writeFileSync(
    REAL_CONFIG_PATH,
    JSON.stringify({
      customEndpoints: {
        "nom-ep": { kind: "simple", url: `${UPSTREAM_BASE}/nm/v1`, format: "openai", apiKey: "test-key" },
        "s0-ep": { kind: "simple", url: `${UPSTREAM_BASE}/s0/v1`, format: "openai", apiKey: "test-key" },
      },
    }),
    "utf-8"
  );
  for (const k of SANDBOX_ENV_KEYS) {
    savedEnv[k] = process.env[k];
    delete process.env[k];
  }
  nominalAnswer = overload429;
  console.log = (...a: unknown[]) => void logLines.push(a.join(" "));
  process.stderr.write = ((chunk: any) => {
    logLines.push(String(chunk));
    return realStderrWrite(chunk);
  }) as typeof process.stderr.write;
  // Intercept only the proxy→endpoint leg; the client→proxy leg (the leg under
  // test) keeps the real fetch.
  globalThis.fetch = (async (input: any, init: any) => {
    const url = typeof input === "string" ? input : String(input?.url ?? "");
    if (url.startsWith(`${UPSTREAM_BASE}/nm/`)) {
      calls.nm++;
      const headers = init?.headers;
      const names =
        headers && typeof headers.forEach === "function"
          ? Array.from((headers as Headers).keys())
          : Object.keys(headers ?? {});
      for (const n of names) outboundNames.push(String(n).toLowerCase());
      return nominalAnswer();
    }
    if (url.startsWith(`${UPSTREAM_BASE}/s0/`)) {
      calls.s0++;
      return healthySSE();
    }
    return realFetch(input, init);
  }) as typeof fetch;
});

afterEach(async () => {
  console.log = realConsoleLog;
  process.stderr.write = realStderrWrite;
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
  setPatientBackoffTimingsForTests(null); // never leak a shrunk spread
  resetFailoverForTests();
  setRoleNominalResolver(() => undefined);
});

async function spin(failoverEnv: Record<string, string> = WALK_ENV): Promise<void> {
  // The proxy owns the modelMap — sonnet resolves to the fake custom endpoint,
  // so the NOMINAL attempt reaches a real upstream (a bare claude-* with no
  // map would go to the NativeHandler and 403 on #296 shape A; measured on
  // this file's first run: 8 × 403).
  const proxy = await createProxyServer(
    0,
    undefined,
    undefined,
    false,
    undefined,
    { sonnet: SONNET_NOMINAL },
    {
      quiet: true,
    }
  );
  activeProxy = proxy;
  PROXY_PORT = proxy.port;
  resetFailoverForTests({ ...failoverEnv });
  setRoleNominalResolver((r) => (r === "sonnet" ? SONNET_NOMINAL : undefined));
}

async function askMessages(
  probe: boolean,
  stream = false,
  model = "claude-sonnet-5"
): Promise<Response> {
  return realFetch(`http://127.0.0.1:${PROXY_PORT}/v1/messages`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      connection: "close",
      ...(probe ? { [PROBE_HEADER]: PROBE_MARKER } : {}),
    },
    body: JSON.stringify({
      model,
      stream,
      max_tokens: 64,
      messages: [{ role: "user", content: "say hi" }],
    }),
  });
}

async function askOpenAI(probe: boolean, stream = false): Promise<Response> {
  return realFetch(`http://127.0.0.1:${PROXY_PORT}/v1/chat/completions`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      connection: "close",
      ...(probe ? { [PROBE_HEADER]: PROBE_MARKER } : {}),
    },
    body: JSON.stringify({
      model: "claude-sonnet-5",
      stream,
      messages: [{ role: "user", content: "say hi" }],
    }),
  });
}

// What the routes answer on the error branch.
type ErrorBody = { type?: string; error: { type?: string; message?: string } };

/**
 * The patience a probe skipped, had it run: the first rung of the transport
 * ladder alone is 2 s and the handler's spread ends past 300 s — both left at
 * their PRODUCTION values by every `probe` pin below. Ten seconds separates
 * "at once" from "the first rung paid" by a factor five, on a loaded seat too.
 */
const AT_ONCE_MS = 10_000;

// ---- the probe's own verdict --------------------------------------------------

describe("#1239 — a liveness probe gets the nominal's 529 at once, marked, on both ingresses", () => {
  test("/v1/messages JSON: 529 + marker, ONE upstream call, no walk — production spreads in place", async () => {
    await spin();
    const startedAt = Date.now();
    const res = await askMessages(true);

    expect(res.status).toBe(529);
    expect(res.headers.get(UPSTREAM_ERROR_HEADER)).toBe(UPSTREAM_ERROR_MARKER);
    expect(calls.nm).toBe(1); // neither the transport ladder nor the patience retried
    expect(calls.s0).toBe(0); // the walk is paid recovery work — a probe gets none
    expect(Date.now() - startedAt).toBeLessThan(AT_ONCE_MS);
    const body = (await res.json()) as ErrorBody;
    expect(body.type).toBe("error");
    expect(body.error.type).toBe("overloaded_error");
    // The countable lines: the handler's conversion and the route's walk skip.
    const all = logLines.join("\n");
    expect(all).toContain("(#1239)");
    expect(all).toContain("WALK sonnet skipped — liveness probe");
  }, 30_000);

  test("/v1/messages streaming: same answer — an error envelope, never a 200 SSE", async () => {
    await spin();
    const res = await askMessages(true, true);

    expect(res.status).toBe(529);
    expect(res.headers.get(UPSTREAM_ERROR_HEADER)).toBe(UPSTREAM_ERROR_MARKER);
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(calls.nm).toBe(1);
    await res.text();
  }, 30_000);

  test("/v1/chat/completions: the marker survives the OpenAI error translation", async () => {
    await spin();
    const res = await askOpenAI(true);

    expect(res.status).toBe(529);
    expect(res.headers.get(UPSTREAM_ERROR_HEADER)).toBe(UPSTREAM_ERROR_MARKER);
    expect(calls.nm).toBe(1);
    const body = (await res.json()) as ErrorBody;
    expect(body.error.type).toBeDefined(); // OpenAI error shape…
    expect(body.type).toBeUndefined(); // …not the Anthropic one
  }, 30_000);

  test("the probe header never reaches the provider", async () => {
    await spin();
    const res = await askMessages(true);
    await res.text();

    expect(calls.nm).toBeGreaterThan(0);
    expect(outboundNames).not.toContain("x-claudish-probe");
    // Positive control: this IS the outbound set of the proxy→endpoint leg.
    expect(outboundNames).toContain("authorization");
  }, 30_000);
});

// ---- the control: without the header, the same provider waits and walks ------

describe("#1239 — the same busy provider, without the header, keeps every wait", () => {
  test("503 + shrunk patience, NO cascade rule: the full patience retries, the 529 is UNMARKED", async () => {
    setPatientBackoffTimingsForTests({ maxRetries: 3, baseDelayMs: 1 });
    nominalAnswer = overload503;
    await spin({}); // no rule: nothing to walk, so the patience's own 529 surfaces
    const res = await askMessages(false);

    expect(res.status).toBe(529);
    expect(res.headers.has(UPSTREAM_ERROR_HEADER)).toBe(false);
    expect(calls.nm).toBe(4); // 1 + the 3 retries the hook allows
    await res.text();
  }, 30_000);

  test("the walk is still eligible for a real request: the step serves, zero skip line", async () => {
    setPatientBackoffTimingsForTests({ maxRetries: 1, baseDelayMs: 1 });
    nominalAnswer = overload503;
    await spin();
    const res = await askMessages(false);

    // The control the walk pin rides on: the rule a probe runs under IS
    // walk-eligible — so a probe's zero step calls pin the SKIP, not the setup.
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("Hello from the cascade.");
    expect(calls.s0).toBe(1);
    expect(logLines.join("\n")).not.toContain("WALK sonnet skipped — liveness probe");
    expect(logLines.join("\n")).toContain("[Failover] WALK sonnet one-shot");
  }, 30_000);
});

// ---- the walk skip itself ------------------------------------------------------

describe("#1239 — the walk is skipped for a probe, and says so countably", () => {
  test("503 + probe: the marked 529 surfaces, the step is NEVER called, one skip line", async () => {
    nominalAnswer = overload503;
    await spin();
    const startedAt = Date.now();
    const res = await askMessages(true);

    expect(res.status).toBe(529);
    expect(res.headers.get(UPSTREAM_ERROR_HEADER)).toBe(UPSTREAM_ERROR_MARKER);
    expect(calls.nm).toBe(1);
    expect(calls.s0).toBe(0); // paid recovery work: a probe is not a client turn
    expect(Date.now() - startedAt).toBeLessThan(AT_ONCE_MS);
    expect(logLines.join("\n")).toContain("WALK sonnet skipped — liveness probe");
  }, 30_000);

  test("the foreign value is not a probe: the walk serves the step exactly as before", async () => {
    setPatientBackoffTimingsForTests({ maxRetries: 1, baseDelayMs: 1 });
    nominalAnswer = overload503;
    await spin();
    const res = await realFetch(`http://127.0.0.1:${PROXY_PORT}/v1/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json", connection: "close", [PROBE_HEADER]: "true" },
      body: JSON.stringify({
        model: "claude-sonnet-5",
        stream: false,
        max_tokens: 64,
        messages: [{ role: "user", content: "say hi" }],
      }),
    });

    expect(res.status).toBe(200);
    expect(await res.text()).toContain("Hello from the cascade.");
    expect(calls.s0).toBe(1);
  }, 30_000);
});
