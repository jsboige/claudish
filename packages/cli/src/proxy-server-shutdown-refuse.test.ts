/**
 * #2076 — a request received after the stop signal is refused (503), not served.
 *
 * Measured 28/12 on the hub (drained recreate, stop signal at 20:03:04Z, old
 * process gone at 20:03:35Z): `server.close()` drops the listener at the
 * signal, but the connections already open — the relays keep theirs — went on
 * carrying NEW requests for the whole 30-second grace. Of the 18 requests
 * received after the signal, 8 were served and 10 were cut mid-answer when the
 * process finally exited.
 *
 * THE RULE THIS FILE PINS, through a real proxy: from the first instruction of
 * `shutdown()`, a request on an inference route is answered with a plain 503 —
 * `Retry-After: 5`, `Connection: close`, a short labelled body — before any
 * capture, any routing and any provider call. A request already in flight
 * completes under the same bound as before.
 *
 * **v15 port.** Main's file for this issue drives the proxy over a RAW
 * `net.Socket` with its own HTTP/1.1 reader, because on main the proxy is
 * @hono/node-server and a keep-alive connection is the object under test. This
 * base serves with **Bun.serve** (#641 G2) and its own keep-alive pool, so the
 * raw-socket harness has no counterpart here: the port drives the same REAL
 * routes over `fetch`, the harness contract this base's other route suites use
 * (e.g. `proxy-server-drain-freeze.test.ts`, the closest cousin — an admission
 * gate that answers 503 before the route runs).
 *
 * The two differences this base forces, both stated rather than hidden:
 *
 *  - **The listener stays open for the whole grace.** Main's shutdown closes
 *    the listening socket at the signal (`server.close()`), so a late request
 *    can only ride a connection that was already open. This base waits for the
 *    stream registry to drain BEFORE it stops the server (#631), so the socket
 *    is still listening during the grace: **the gate — not a closed listener —
 *    is what refuses the late requests.** The test holds an in-flight stream
 *    so the grace is a real window, and sends the late request over a fresh
 *    connection.
 *  - **No `Connection: close` marking of a response in progress.** Main marks
 *    the responses whose headers have not left yet, because it holds the Node
 *    response objects in `inFlight`. Bun.serve exposes no per-response header
 *    state, so that half has no equivalent here: this base closes the
 *    connections itself at the end of the grace (`server.stop(true)`). Main's
 *    R3 (the pending response's `Connection: close`) is therefore NOT ported,
 *    and main's R6 (a request pipelined behind an in-flight response) is not
 *    ported either — it needs the raw-socket harness to observe.
 *
 * Mutation proof (each red where this file says):
 *   - the gate removed (the server never refuses): R1 and R2 go red on the
 *     status of the late answer (served, 200);
 *   - the refusal placed after the capture: R5 goes red — a third `req-*.json`;
 *   - the kill switch ignored: R7 goes red on the served answer;
 *   - the count line not written: R1 and R5 go red on their last assertion.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { resetFailoverForTests } from "./fork/failover.js";
import { SHUTDOWN_REFUSAL_LABEL } from "./fork/server/shutdown-refusal.js";
import { createProxyServer } from "./proxy-server.js";
import type { ProxyServer } from "./types.js";

// Distinct from every port this base already binds (19929 is the drain-freeze
// suite's; 19931/19927/19917 are taken too).
const PROXY_PORT = 19939;
const HOME = join(homedir(), ".claudish");

// Same hermeticism contract as proxy-server-drain-freeze.test.ts: a provider key
// in the environment would change resolution and CLAUDISH_PROXY_KEY would 401
// before the route runs.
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
  "CLAUDISH_RELAY_UPSTREAM",
];
const savedEnv: Record<string, string | undefined> = {};

const INBOUND_HEADERS: Record<string, string> = {
  "Content-Type": "application/json",
  authorization: "Bearer sk-ant-oat01-fake-client-oauth-shutdown-test",
  "anthropic-version": "2023-06-01",
};

const MESSAGES_BODY = JSON.stringify({
  model: "claude-sonnet-5",
  max_tokens: 8,
  stream: false,
  messages: [{ role: "user", content: "ok" }],
});
const STREAM_BODY = JSON.stringify({
  model: "claude-sonnet-5",
  max_tokens: 8,
  stream: true,
  messages: [{ role: "user", content: "keep the stream open" }],
});

const realFetch = globalThis.fetch;
let anthropicCalls = 0;
/** The controller of the open SSE stream the stub hands back (null = closed). */
let openStream: { close: () => void } | null = null;
/** The stderr lines written during a test (the count line is one of them). */
let stderrLines: string[] = [];
let activeProxy: ProxyServer | null = null;
let stopping: Promise<void> | null = null;
/** The shutdown's own failure, if any — never swallowed silently. */
let shutdownError: unknown = null;
const scratchDirs: string[] = [];

const realStderrWrite = process.stderr.write.bind(process.stderr);
function captureStderr(): void {
  stderrLines = [];
  process.stderr.write = (chunk: string | Uint8Array) => {
    stderrLines.push(String(chunk));
    return true;
  };
}
function restoreStderr(): void {
  process.stderr.write = realStderrWrite;
}

/** The upstream stub: a JSON answer, or an SSE stream that stays open. */
function stubAnswer(stream: boolean): Response {
  if (!stream) {
    return new Response(
      JSON.stringify({
        id: "msg_2076_fixture",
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
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(
        encoder.encode(
          'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_2076_stream","type":"message","role":"assistant","model":"claude-sonnet-5","content":[],"stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":4,"output_tokens":0}}}\n\n'
        )
      );
      openStream = {
        close: () => {
          try {
            controller.enqueue(
              encoder.encode('event: message_stop\ndata: {"type":"message_stop"}\n\n')
            );
            controller.close();
          } catch {
            // The consumer is gone.
          }
        },
      };
    },
  });
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

/** Wait for a predicate, on a bound — never a bare sleep. */
async function waitFor(pred: () => boolean, ms: number, what: string): Promise<void> {
  const deadline = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

async function spin(): Promise<ProxyServer> {
  activeProxy = await createProxyServer(
    PROXY_PORT,
    undefined,
    undefined,
    false,
    undefined,
    undefined,
    { callerAuth: "network", quiet: true }
  );
  return activeProxy;
}

/** Read a response body to its end, on a bound. */
async function readToEnd(reader: ReadableStreamDefaultReader<Uint8Array> | undefined): Promise<{
  done: boolean;
  text: string;
}> {
  if (!reader) return { done: true, text: "" };
  let text = "";
  const deadline = Date.now() + 5_000;
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) return { done: true, text };
    text += new TextDecoder().decode(chunk.value);
    if (Date.now() > deadline) return { done: false, text };
  }
}

/** Arm the gate without awaiting the shutdown: this base's shutdown waits for
 * the stream registry to drain, so an in-flight stream keeps the grace open. */
function beginShutdown(proxy: ProxyServer): void {
  stopping = proxy.shutdown().catch((e: unknown) => {
    shutdownError = e;
  });
}

beforeEach(() => {
  mkdirSync(HOME, { recursive: true });
  anthropicCalls = 0;
  openStream = null;
  stopping = null;
  shutdownError = null;
  captureStderr();
  for (const k of SANDBOX_ENV_KEYS) {
    savedEnv[k] = process.env[k];
    delete process.env[k];
  }
  globalThis.fetch = (async (input: any, init: any) => {
    const url = typeof input === "string" ? input : String(input?.url ?? "");
    if (url.startsWith("https://api.anthropic.com/")) {
      anthropicCalls++;
      const bodyText = typeof init?.body === "string" ? init.body : "";
      return stubAnswer(bodyText.includes('"stream":true'));
    }
    return realFetch(input, init);
  }) as typeof fetch;
});

afterEach(async () => {
  globalThis.fetch = realFetch;
  restoreStderr();
  openStream?.close();
  openStream = null;
  if (stopping) await stopping;
  if (activeProxy) {
    await activeProxy.shutdown().catch(() => undefined);
    activeProxy = null;
  }
  for (const k of SANDBOX_ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  for (const dir of scratchDirs) rmSync(dir, { recursive: true, force: true });
  scratchDirs.length = 0;
  resetFailoverForTests();
});

describe("#2076 — a request received after the stop signal is refused, not served", () => {
  test("R1: a request received during the grace is refused 503 — the provider is never called; the request in flight completes", async () => {
    const proxy = await spin();
    const base = `http://127.0.0.1:${PROXY_PORT}`;

    // The request in flight: a stream that stays open, so the grace is a real
    // window on this base (the shutdown waits for the stream registry).
    const inFlight = await realFetch(`${base}/v1/messages`, {
      method: "POST",
      headers: INBOUND_HEADERS,
      body: STREAM_BODY,
    });
    expect(inFlight.status).toBe(200);
    await waitFor(() => anthropicCalls === 1, 3_000, "the in-flight request's upstream call");
    const reader = inFlight.body?.getReader();

    // The stop signal. The gate arms on the FIRST instruction of shutdown().
    beginShutdown(proxy);
    await waitFor(() => anthropicCalls === 1, 1_000, "the upstream call count");

    // The late request: refused before any routing, before any provider call.
    const late = await realFetch(`${base}/v1/messages`, {
      method: "POST",
      headers: INBOUND_HEADERS,
      body: MESSAGES_BODY,
    });
    expect(late.status).toBe(503);
    expect(late.headers.get("retry-after")).toBe("5");
    expect(late.headers.get("connection")).toBe("close");
    expect(late.headers.get("x-claudish-upstream-error")).toBeNull();
    expect(late.headers.get("x-claudish-drain-freeze")).toBeNull();
    const body = await late.text();
    expect(body).toContain(SHUTDOWN_REFUSAL_LABEL);
    // The provider was NEVER called for the refused request.
    expect(anthropicCalls).toBe(1);

    // The request in flight completes under the same bound as before.
    const chunk = await reader?.read();
    expect(chunk?.done).toBe(false);
    openStream?.close();
    const rest = await readToEnd(reader);
    expect(rest.done).toBe(true);
  });

  test("R2: the three inference routes are refused alike, and the last line of the shutdown counts them", async () => {
    const proxy = await spin();
    const base = `http://127.0.0.1:${PROXY_PORT}`;

    const inFlight = await realFetch(`${base}/v1/messages`, {
      method: "POST",
      headers: INBOUND_HEADERS,
      body: STREAM_BODY,
    });
    await waitFor(() => anthropicCalls === 1, 3_000, "the in-flight request's upstream call");
    const reader = inFlight.body?.getReader();

    beginShutdown(proxy);

    const routes = [
      ["/v1/messages", MESSAGES_BODY],
      ["/v1/messages/count_tokens", MESSAGES_BODY],
      [
        "/v1/chat/completions",
        JSON.stringify({ model: "gpt-4o", messages: [{ role: "user", content: "ok" }] }),
      ],
    ] as const;
    for (const [path, payload] of routes) {
      const res = await realFetch(`${base}${path}`, {
        method: "POST",
        headers: INBOUND_HEADERS,
        body: payload,
      });
      expect(res.status).toBe(503);
      expect(await res.text()).toContain(SHUTDOWN_REFUSAL_LABEL);
    }
    expect(anthropicCalls).toBe(1); // none of the three reached a provider

    // The count line: the shutdown's last word, after the cut.
    openStream?.close();
    await reader?.read();
    await stopping;
    expect(shutdownError).toBeNull();
    const counted = stderrLines.filter((l) => l.includes("[Shutdown] refused-after-signal="));
    expect(counted).toHaveLength(1);
    expect(counted[0]).toContain("refused-after-signal=3");
  });

  test("R4: /health keeps answering during the grace — the gate refuses the inference routes only", async () => {
    const proxy = await spin();
    const base = `http://127.0.0.1:${PROXY_PORT}`;

    const inFlight = await realFetch(`${base}/v1/messages`, {
      method: "POST",
      headers: INBOUND_HEADERS,
      body: STREAM_BODY,
    });
    await waitFor(() => anthropicCalls === 1, 3_000, "the in-flight request's upstream call");
    const reader = inFlight.body?.getReader();

    beginShutdown(proxy);

    // /health answers — 200, or the #1263 `stalled` 503 while a stream is in
    // flight. Either way it ANSWERS: it is not refused.
    const health = await realFetch(`${base}/health`);
    expect(health.status === 200 || health.status === 503).toBe(true);
    const healthBody = await health.text();
    expect(healthBody).toContain("instanceId");

    openStream?.close();
    await reader?.read();
  });

  test("R5: before any capture — a refused request writes no capture file", async () => {
    const captureDir = mkdtempSync(join(tmpdir(), "claudish-2076-capture-"));
    scratchDirs.push(captureDir);
    process.env.CLAUDISH_CAPTURE_DIR = captureDir;
    const captures = () =>
      readdirSync(captureDir).filter((name) => /^req-\d+-/.test(name) && name.endsWith(".json"));

    const proxy = await spin();
    const base = `http://127.0.0.1:${PROXY_PORT}`;

    const served = await realFetch(`${base}/v1/messages`, {
      method: "POST",
      headers: INBOUND_HEADERS,
      body: MESSAGES_BODY,
    });
    expect(served.status).toBe(200);
    // Capture writes are fire-and-forget: wait for the served request's file.
    await waitFor(() => captures().length >= 1, 3_000, "the served request's capture");
    const before = captures().length;

    const inFlight = await realFetch(`${base}/v1/messages`, {
      method: "POST",
      headers: INBOUND_HEADERS,
      body: STREAM_BODY,
    });
    await waitFor(() => anthropicCalls === 2, 3_000, "the in-flight request's upstream call");
    const reader = inFlight.body?.getReader();

    beginShutdown(proxy);

    const late = await realFetch(`${base}/v1/messages`, {
      method: "POST",
      headers: INBOUND_HEADERS,
      body: MESSAGES_BODY,
    });
    expect(late.status).toBe(503);
    await late.text();

    // The refused request wrote NO capture: the count is the served ones only.
    await waitFor(() => captures().length >= before + 1, 3_000, "the in-flight request's capture");
    expect(captures().length).toBe(before + 1);
    // Capture writes are fire-and-forget: a capture written AFTER the refusal
    // (the refusal placed after the capture) must not slip through the check
    // above. Settle, then read the count again.
    await new Promise((r) => setTimeout(r, 600));
    expect(captures().length).toBe(before + 1);

    openStream?.close();
    await reader?.read();
  });

  test("R7: CLAUDISH_SHUTDOWN_REFUSE=0 restores today's behaviour — served, nothing refused, no count line", async () => {
    process.env.CLAUDISH_SHUTDOWN_REFUSE = "0";
    const proxy = await spin();
    const base = `http://127.0.0.1:${PROXY_PORT}`;

    const inFlight = await realFetch(`${base}/v1/messages`, {
      method: "POST",
      headers: INBOUND_HEADERS,
      body: STREAM_BODY,
    });
    await waitFor(() => anthropicCalls === 1, 3_000, "the in-flight request's upstream call");
    const reader = inFlight.body?.getReader();

    beginShutdown(proxy);

    // Served, not refused: the switch is off.
    const late = await realFetch(`${base}/v1/messages`, {
      method: "POST",
      headers: INBOUND_HEADERS,
      body: MESSAGES_BODY,
    });
    expect(late.status).toBe(200);
    expect(anthropicCalls).toBe(2);

    openStream?.close();
    await reader?.read();
    await stopping;
    expect(stderrLines.filter((l) => l.includes("[Shutdown] refused-after-signal="))).toHaveLength(
      0
    );
  });
});
