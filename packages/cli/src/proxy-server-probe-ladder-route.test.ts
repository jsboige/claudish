/**
 * #1984, second review — the probe's resume through the REAL proxy server.
 *
 * The review measured the defect at this layer: a real `createProxyServer`,
 * two custom endpoints on `node:http` stubs, the first candidate refusing once
 * and then stopped, the period shortened to 1 s — and the probe's request
 * answered 200 only after 225.1 s (`stream:false`) / 225.2 s (`stream:true`,
 * no header and no byte before that). The pins of the fix live one layer down
 * (`fallback-handler-probe-ladder.test.ts`: a Hono route stands in for the
 * proxy). This file is the same measure at the review's own layer, and it is
 * the figure's instrument: one command prints it.
 *
 * It also pins what the layer below cannot: the mark is keyed by the Hono
 * `Context`, so it holds only while the real route hands `FallbackHandler` and
 * `ComposedHandler` the SAME object. A route that wrapped or re-created the
 * Context between the two would leave every pin below green and the ladder
 * holding the probe again.
 *
 *   E1  `stream:false` — the probe's request is served in under a second;
 *   E2  `stream:true`  — its first byte arrives in under a second.
 *
 * Same harness contract as the route files of this directory: the REAL proxy
 * in-process on an ephemeral port, a config fixture in a temp dir (the real
 * `~/.claudish/config.json` is never read), the stubs on real `node:http`
 * servers (no `Bun.serve`, #604), the client → proxy leg real.
 */

import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { type Server, createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getConfigFileOverride, setConfigFileOverride } from "./config-override.js";
import { resetFailoverForTests } from "./fork/failover.js";
import { createProxyServer } from "./proxy-server.js";
import { closeAllEpisodes, episodeCount } from "./recovery/coordinator.js";
import { resetRecoveryFlagOverrides, setRecoveryFlagOverrides } from "./recovery/settings.js";
import {
  capturedLines,
  startLogCapture,
  stopLogCapture,
} from "./recovery/test-helpers/capture-log.js";
import type { ProxyServer } from "./types.js";

/** A bare name — the plain route (`FallbackHandler`), not a budget cascade. */
const MODEL = "e2e-local";
/** The period, shortened as the review shortened it: the probe comes at once. */
const PERIOD_MS = 1_000;
/** What lane-b serves; the answer the probe's request must carry. */
const SERVED = "SERVED-B";

const priorOverride = getConfigFileOverride();
const realFetch = globalThis.fetch;
let scratchDir: string | null = null;
let proxy: ProxyServer | null = null;
let savedEnv: Record<string, string | undefined> = {};

/**
 * A provisioned machine must behave like a bare CI runner: no provider key, no
 * relay, no failover, no capture dir. The last three are the period, the busy
 * switch and the ladder's deadline — the pins own them for their duration.
 */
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
  "CLAUDISH_CAPTURE_DIR",
  "CLAUDISH_ROUTE_PRIMARY_RETRY_MS",
  "CLAUDISH_FAILOVER_STEP_SKIP",
  "API_TIMEOUT_MS",
];

interface Stub {
  name: string;
  server: Server;
  port: number;
  /** Serving calls only — a catalog read is not one. */
  posts: number;
  /** Every request this stub took, `METHOD /path` — what the pin prints. */
  calls: string[];
  mode: "refuse" | "serve";
}

/** One complete OpenAI-wire turn, as a local engine answers a streaming call. */
function sseBody(): string {
  const chunk = (delta: object, finish: string | null = null) =>
    `data: ${JSON.stringify({
      id: "chatcmpl-e2e",
      object: "chat.completion.chunk",
      created: 1,
      model: MODEL,
      choices: [{ index: 0, delta, finish_reason: finish }],
    })}\n\n`;
  return (
    chunk({ role: "assistant", content: "" }) +
    chunk({ content: SERVED }) +
    chunk({}, "stop") +
    "data: [DONE]\n\n"
  );
}

function startStub(name: string): Promise<Stub> {
  const stub: Stub = {
    name,
    server: null as unknown as Server,
    port: 0,
    posts: 0,
    calls: [],
    mode: "serve",
  };
  stub.server = createServer((req, res) => {
    stub.calls.push(`${req.method} ${req.url}`);
    if (req.method === "GET") {
      // The endpoint's catalog — not a serving call.
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ object: "list", data: [{ id: MODEL, object: "model" }] }));
      return;
    }
    stub.posts += 1;
    req.resume();
    // `connection: close` on purpose: no pooled socket to this host outlives
    // the stub, so the probe's attempt meets a REFUSED port and nothing else.
    //
    // 402, as in the review's harness, and not a 429: a 429 is transiently
    // retried inside `ComposedHandler` (three POSTs measured for one request),
    // which would make "asked once" a statement about that retry. A 402
    // answers once and the chain moves on.
    if (stub.mode === "refuse") {
      res.writeHead(402, { "content-type": "application/json", connection: "close" });
      res.end(
        JSON.stringify({
          error: {
            message: "insufficient quota",
            type: "insufficient_quota",
            code: "insufficient_quota",
          },
        })
      );
      return;
    }
    res.writeHead(200, { "content-type": "text/event-stream", connection: "close" });
    res.end(sseBody());
  });
  return new Promise((resolve) => {
    stub.server.listen(0, "127.0.0.1", () => {
      stub.port = (stub.server.address() as { port: number }).port;
      resolve(stub);
    });
  });
}

/** The server stops listening AND drops every connection it still holds. */
function stopStub(stub: Stub): Promise<void> {
  return new Promise((resolve) => {
    stub.server.closeAllConnections();
    stub.server.close(() => resolve());
  });
}

async function spin(a: Stub, b: Stub): Promise<ProxyServer> {
  scratchDir = mkdtempSync(join(tmpdir(), "claudish-probe-ladder-"));
  writeFileSync(
    join(scratchDir, "config.json"),
    JSON.stringify({
      customEndpoints: {
        "lane-a": {
          kind: "simple",
          url: `http://127.0.0.1:${a.port}/v1`,
          format: "openai",
          apiKey: "test-key",
          models: [MODEL],
        },
        "lane-b": {
          kind: "simple",
          url: `http://127.0.0.1:${b.port}/v1`,
          format: "openai",
          apiKey: "test-key",
          models: [MODEL],
        },
      },
      routing: { [MODEL]: ["lane-a", "lane-b"] },
    }),
    "utf-8"
  );
  setConfigFileOverride(join(scratchDir, "config.json"));
  return createProxyServer(0, undefined, undefined, false, undefined, undefined, {
    callerAuth: "network",
    quiet: true,
  });
}

async function ask(
  stream: boolean,
  signal?: AbortSignal
): Promise<{
  status: number;
  text: string;
  headersMs: number;
  totalMs: number;
}> {
  const started = performance.now();
  const res = await realFetch(`http://127.0.0.1:${proxy?.port}/v1/messages`, {
    method: "POST",
    headers: { "Content-Type": "application/json", connection: "close" },
    ...(signal ? { signal } : {}),
    body: JSON.stringify({
      model: MODEL,
      stream,
      max_tokens: 32,
      messages: [{ role: "user", content: "say hi" }],
    }),
  });
  const headersMs = performance.now() - started;
  const text = await res.text();
  return { status: res.status, text, headersMs, totalMs: performance.now() - started };
}

beforeEach(() => {
  savedEnv = {};
  for (const k of SANDBOX_ENV_KEYS) {
    savedEnv[k] = process.env[k];
    delete process.env[k];
  }
  process.env.CLAUDISH_ROUTE_PRIMARY_RETRY_MS = String(PERIOD_MS);
  setRecoveryFlagOverrides({ recovery: true });
  startLogCapture();
});

afterEach(async () => {
  if (proxy) {
    await proxy.shutdown();
    proxy = null;
  }
  setConfigFileOverride(priorOverride);
  if (scratchDir) {
    try {
      rmSync(scratchDir, { recursive: true, force: true });
    } catch {}
  }
  scratchDir = null;
  stopLogCapture();
  closeAllEpisodes();
  resetRecoveryFlagOverrides();
  resetFailoverForTests();
  for (const k of SANDBOX_ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
});

for (const stream of [false, true]) {
  const label = stream
    ? "E2: stream:true — the probe's first BYTE arrives in under a second"
    : "E1: stream:false — the probe's request is served in under a second";
  test(`${label}`, async () => {
    const a = await startStub("lane-a");
    const b = await startStub("lane-b");
    try {
      proxy = await spin(a, b);

      // T0 — the detour. The first candidate (a local engine out of credit)
      // refuses; the second serves and is preferred for one period.
      a.mode = "refuse";
      const first = await ask(stream);
      expect(first.status).toBe(200);
      expect(first.text).toContain(SERVED);
      expect([a.posts, b.posts], JSON.stringify({ a: a.calls, b: b.calls })).toEqual([1, 1]);

      // The local engine is stopped, and the period runs out.
      await stopStub(a);
      await new Promise((r) => setTimeout(r, PERIOD_MS + 300));

      // T0+P — the probe. Raced rather than awaited: the defect's signature is
      // a HOLD (225 s on the real clock), which a bare `await` would report as
      // a timed-out test rather than as this assertion. A probe still holding
      // is released before the assertion fails — a client gone releases the
      // ladder at once, where the proxy's own shutdown would wait it out.
      const ac = new AbortController();
      let stopRace: () => void = () => {};
      const pending = ask(stream, ac.signal).catch(() => null);
      const outcome = await Promise.race([
        pending.then(() => "answered" as const),
        new Promise<"still-holding">((r) => {
          const timer = setTimeout(() => r("still-holding"), 3_000);
          stopRace = () => clearTimeout(timer);
        }),
      ]);
      stopRace();
      if (outcome === "still-holding") {
        ac.abort(new DOMException("still holding after 3000ms", "AbortError"));
        await pending;
      }

      // THE PIN: THE TIME IS REAL. The first candidate is a REFUSED port and
      // the ladder is on — and the answer is the preferred candidate's, at once.
      const probe = await pending;
      expect(outcome).toBe("answered");
      if (!probe) throw new Error("unreachable: answered means a response");
      // The figure the review asked to see again, printed so that one command
      // replays it: this file is its instrument.
      console.log(
        `[measure] #1984 probe through the real proxy server, stream:${stream} — ` +
          `headers after ${probe.headersMs.toFixed(0)} ms, whole answer after ${probe.totalMs.toFixed(0)} ms ` +
          "(real clock; first candidate = a stopped node:http server, ladder on, default delays)"
      );
      expect(outcome).toBe("answered");
      expect(probe.headersMs).toBeLessThan(1_000);
      expect(probe.status).toBe(200);
      expect(probe.text).toContain(SERVED);
      expect(b.posts).toBe(2);

      // The route really asked the first candidate and judged it: the resume's
      // own line, once, with the tag the doc's grep counts.
      const lines = await capturedLines();
      const resumed = lines.filter((l) => l.includes("cannot be reached — resuming at"));
      expect(resumed.length).toBe(1);
      expect(resumed[0]).toContain("(#1984)");
      // Nothing was held: the attempt was let through by the fifth gate, once,
      // and no episode was ever opened.
      const skips = lines.filter((l) => l.includes("skipped ("));
      expect(skips.length).toBe(1);
      expect(skips[0]).toContain("skipped (elected-alternative)");
      expect(lines.some((l) => l.includes("opened for"))).toBe(false);
      expect(episodeCount()).toBe(0);
    } finally {
      await stopStub(a).catch(() => {});
      await stopStub(b).catch(() => {});
    }
  }, 30_000);
}
