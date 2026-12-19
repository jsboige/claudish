/**
 * #1636 — a liveness probe does not wait in the concurrency FIFO.
 *
 * The measured incident: a probe (`x-claudish-probe: 1`, #1239) WAITS IN THE
 * QUEUE like any request, in front of a capped transport
 * (`providerConcurrency["glm-coding"] = 6`). #1239 made the probe skip the
 * hub's overload PATIENCE, but not the queue in front of that cap — and the
 * liveness-probe.ts doc said so explicitly ("Not touched: a
 * concurrency-capped transport's queue wait — a probe queues there like any
 * request").
 *
 * So when the GLM queue was long, every probe that resolved to the glm
 * nominal died of its OWN timeout IN THE QUEUE, while the hub process was
 * healthy (event loop max 14 ms, `[::1]/health` 7 ms): the relay deep probe
 * (`glm-5.3`, 30 s) oscillated for hours on two seats — hub log 01:51Z →
 * 03:41Z, ~45 probe requests from one seat alone — against a queue whose
 * median wait had reached 5 min (#1635).
 *
 * The rule pinned here: a probe does not WAIT for a slot. On a free slot it
 * takes it as today (one tiny upstream call); on a full one it is answered AT
 * ONCE, with NO upstream call, by a 529 marked `x-claudish-upstream-error: 1`
 * — the marker the relay's deep probe already reads as liveness (#1535) and
 * the watchdog reads as "alive, upstream busy". Nothing is billed; who pays
 * does not change. Only the probe header gets this path: a NORMAL request
 * keeps its place in the FIFO.
 *
 * The harness is the one of liveness-probe-route.test.ts (the REAL routes
 * in-process, the proxy→endpoint leg intercepted, the client→proxy leg on the
 * real network), plus a `maxConcurrency` cap on the fake endpoints — one per
 * WIRE, because two transports hold a limiter (`openai.ts`,
 * `anthropic-compat.ts`) and each threads the probe flag on its own.
 *
 * How the cap is held: the slot is held for the response BODY (#1487), so
 * "full" means a request whose upstream answer has STARTED and not ended.
 * `holdTheSlot()` answers the holder with an SSE body that ends only on
 * `release()`; the holder's own response arrives then, and the slot goes back
 * to the limiter, which hands it to the next waiter.
 *
 * Mutation proof — each red below: let the probe queue anyway (limiter, or a
 * transport that drops the flag); drop the marker; let a normal request take
 * the bypass.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { resetFailoverForTests, setRoleNominalResolver } from "./fork/failover.js";
import { PROBE_HEADER, PROBE_MARKER } from "./handlers/shared/liveness-probe.js";
import { UPSTREAM_ERROR_HEADER, UPSTREAM_ERROR_MARKER } from "./handlers/shared/upstream-error-marker.js";
import { createProxyServer } from "./proxy-server.js";
import { sandboxedHomePath } from "./test-support/sandboxed-home-path.js";
import type { ProxyServer } from "./types.js";

// ---- harness -----------------------------------------------------------------

// #1702/#1719 — NO fixed port is claimed here. The proxy binds an ephemeral
// port (0) and its URL is taken from the running server (`ProxyServer.port`,
// which `createProxyServer` resolves from `server.address()`). The upstream
// below is a fetch stub, never a socket.
let PROXY_PORT = 0;
const UPSTREAM_BASE = "http://127.0.0.1:39997"; // never dialed: fetch intercepted

const CONFIG_DIR = join(homedir(), ".claudish");
const REAL_CONFIG_PATH = sandboxedHomePath(join(CONFIG_DIR, "config.json"));
let configBackup: string | null = null;
let configExisted = false;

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
  "CLAUDISH_FAILOVER_HAIKU",
  "CLAUDISH_FAILOVER_AUTO",
  "CLAUDISH_FAILOVER_ARM_AFTER",
  "CLAUDISH_FAILOVER_OVERLOAD_WALK",
  "CLAUDISH_PROXY_KEY",
  "CLAUDISH_PROXY_KEY_PREVIOUS",
  "CLAUDISH_CAPTURE_DIR",
  "CLAUDISH_RELAY_UPSTREAM",
  // The queue must be ON for a cap to build a limiter at all, and the
  // operator's nominal bound must not shorten the wait a queued request takes.
  "CLAUDISH_LOCAL_QUEUE_ENABLED",
  "CLAUDISH_NOMINAL_QUEUE_WAIT_MS",
  // #1808 (b) — same reason: the operator's overflow bound must not either.
  "CLAUDISH_FAILOVER_NOMINAL_OVERFLOW_MS",
  "CLAUDISH_CONCURRENCY_HOLD",
];
const savedEnv: Record<string, string | undefined> = {};

let activeProxy: ProxyServer | null = null;
const realFetch = globalThis.fetch;
/** What `fetch` takes, read off its own signature. */
type FetchInput = Parameters<typeof fetch>[0];
type FetchInit = Parameters<typeof fetch>[1];

/** Role nominals → the fake endpoints: `sonnet` rides the OpenAI wire, `haiku` the Anthropic one. */
const SONNET_NOMINAL = "nom-ep@fake-nom";
const HAIKU_NOMINAL = "nom-ep-an@fake-nom-an";
/** The cap, per endpoint: ONE slot, so a single holder fills it. */
const CAP = 1;

type Wire = "openai" | "anthropic";

const calls: Record<string, number> = {};
/** What each fake endpoint answers for its next call (`wire` → factory). */
let answers: Record<Wire, () => Response>;
let logLines: string[] = [];
const realConsoleLog = console.log.bind(console.log);
const realStderrWrite = process.stderr.write.bind(process.stderr);

// ---- fake upstream answers ---------------------------------------------------

const openaiChunk = (delta: Record<string, unknown>, finish_reason: string | null = null) =>
  `data: ${JSON.stringify({
    id: "chatcmpl-lp-queue",
    object: "chat.completion.chunk",
    created: 1,
    model: "fake-nom",
    choices: [{ index: 0, delta, finish_reason }],
  })}\n\n`;

/** An OpenAI-wire answer in two parts: the head (the turn has begun) and the tail (it ends). */
const OPENAI_SSE = {
  head: openaiChunk({ role: "assistant", content: "" }) + openaiChunk({ content: "Hello." }),
  tail: `${openaiChunk({}, "stop")}data: [DONE]\n\n`,
};

const anthropicEvent = (type: string, data: Record<string, unknown>) =>
  `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;

/** An Anthropic-wire answer in the same two parts. */
const ANTHROPIC_SSE = {
  head:
    anthropicEvent("message_start", {
      message: {
        id: "msg_lp_queue",
        type: "message",
        role: "assistant",
        model: "fake-nom-an",
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 1 },
      },
    }) +
    anthropicEvent("content_block_start", { index: 0, content_block: { type: "text", text: "" } }) +
    anthropicEvent("content_block_delta", { index: 0, delta: { type: "text_delta", text: "Hello." } }),
  tail:
    anthropicEvent("content_block_stop", { index: 0 }) +
    anthropicEvent("message_delta", {
      delta: { stop_reason: "end_turn", stop_sequence: null },
      usage: { output_tokens: 3 },
    }) +
    anthropicEvent("message_stop", {}),
};

const SSE_HEAD = { openai: OPENAI_SSE.head, anthropic: ANTHROPIC_SSE.head };
const SSE_TAIL = { openai: OPENAI_SSE.tail, anthropic: ANTHROPIC_SSE.tail };

/**
 * An SSE answer over the given wire. Complete at once, or — with `held` —
 * begun at once and ended only by `held.release()`. The bytes of a released
 * answer are exactly those of the complete one.
 */
function sseAnswer(wire: Wire): { response: Response; release: () => void } {
  const encoder = new TextEncoder();
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  let released = false;
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c;
      c.enqueue(encoder.encode(SSE_HEAD[wire]));
    },
  });
  return {
    response: new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } }),
    release: () => {
      if (released) return;
      released = true;
      controller.enqueue(encoder.encode(SSE_TAIL[wire]));
      controller.close();
    },
  };
}

/** A complete, healthy answer (one `release()` right away). */
function healthyAnswer(wire: Wire): Response {
  const { response, release } = sseAnswer(wire);
  release();
  return response;
}

/**
 * A probe's own deadline. The relay deep probe carries 30 s (relay.ts); it is
 * shrunk here so a probe that QUEUES behind the held slot is aborted in
 * seconds — which is the incident: it died of that deadline IN the queue.
 */
const PROBE_DEADLINE_MS = 3_000;
/** The holder's safety deadline: a teardown that lost its holder must not hang the process. */
const HOLDER_DEADLINE_MS = 30_000;

beforeEach(() => {
  calls.openai = 0;
  calls.anthropic = 0;
  answers = { openai: () => healthyAnswer("openai"), anthropic: () => healthyAnswer("anthropic") };
  logLines = [];
  configExisted = existsSync(REAL_CONFIG_PATH);
  configBackup = configExisted ? readFileSync(REAL_CONFIG_PATH, "utf-8") : null;
  mkdirSync(CONFIG_DIR, { recursive: true });
  writeFileSync(
    REAL_CONFIG_PATH,
    JSON.stringify({
      customEndpoints: {
        "nom-ep": {
          kind: "simple",
          url: `${UPSTREAM_BASE}/nm/v1`,
          format: "openai",
          apiKey: "test-key",
          maxConcurrency: CAP,
        },
        "nom-ep-an": {
          kind: "simple",
          url: `${UPSTREAM_BASE}/nma`,
          format: "anthropic",
          apiKey: "test-key",
          maxConcurrency: CAP,
        },
      },
    }),
    "utf-8"
  );
  for (const k of SANDBOX_ENV_KEYS) {
    savedEnv[k] = process.env[k];
    delete process.env[k];
  }
  console.log = (...a: unknown[]) => void logLines.push(a.join(" "));
  process.stderr.write = ((chunk: string | Uint8Array) => {
    logLines.push(String(chunk));
    return realStderrWrite(chunk);
  }) as typeof process.stderr.write;
  // Intercept only the proxy→endpoint leg; the client→proxy leg (the leg under
  // test) keeps the real fetch. The real model catalog host is answered
  // locally too (a refused warm is a value): this file stays hermetic.
  globalThis.fetch = (async (input: FetchInput, init?: FetchInit) => {
    // string | Request (.url) | URL (.href — never .url)
    const url =
      input instanceof URL ? input.href : typeof input === "string" ? input : String(input.url);
    if (url.startsWith(`${UPSTREAM_BASE}/nm/`)) {
      calls.openai++;
      return answers.openai();
    }
    if (url.startsWith(`${UPSTREAM_BASE}/nma`)) {
      calls.anthropic++;
      return answers.anthropic();
    }
    if (url.includes("us-central1-claudish-6da10.cloudfunctions.net")) {
      return new Response("no catalog in this test", { status: 503 });
    }
    return realFetch(input, init);
  }) as typeof fetch;
});

afterEach(async () => {
  console.log = realConsoleLog;
  process.stderr.write = realStderrWrite;
  globalThis.fetch = realFetch;
  // A hold a failing test never ended keeps its slot — and its request in
  // flight. End every one BEFORE the shutdown, so a red test fails on its
  // own assertion and not on a teardown that waited for a stream.
  for (const release of openHolds.splice(0)) release();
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
  resetFailoverForTests();
  setRoleNominalResolver(() => undefined);
});

async function spin(): Promise<void> {
  const proxy = await createProxyServer(
    0,
    undefined,
    undefined,
    false,
    undefined,
    { sonnet: SONNET_NOMINAL, haiku: HAIKU_NOMINAL },
    { quiet: true }
  );
  activeProxy = proxy;
  PROXY_PORT = proxy.port;
  resetFailoverForTests({});
  setRoleNominalResolver((r) => (r === "sonnet" ? SONNET_NOMINAL : r === "haiku" ? HAIKU_NOMINAL : undefined));
}

/** The role a wire is reached through. */
const ROLE_MODEL: Record<Wire, string> = { openai: "claude-sonnet-5", anthropic: "claude-haiku-5" };

async function ask(
  probe: boolean,
  opts: { wire?: Wire; stream?: boolean; signal?: AbortSignal } = {}
): Promise<Response> {
  const wire = opts.wire ?? "openai";
  return realFetch(`http://127.0.0.1:${PROXY_PORT}/v1/messages`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      connection: "close",
      ...(probe ? { [PROBE_HEADER]: PROBE_MARKER } : {}),
    },
    body: JSON.stringify({
      model: ROLE_MODEL[wire],
      stream: opts.stream ?? false,
      max_tokens: 64,
      messages: [{ role: "user", content: "say hi" }],
    }),
    ...(opts.signal ? { signal: opts.signal } : {}),
  });
}

/** A probe with its own deadline, as every real probe has. */
const probeAsk = (opts: { wire?: Wire; stream?: boolean } = {}) =>
  ask(true, { ...opts, signal: AbortSignal.timeout(PROBE_DEADLINE_MS) });

async function waitFor(predicate: () => boolean, what: string, boundMs = 10_000): Promise<void> {
  const startedAt = Date.now();
  while (!predicate()) {
    if (Date.now() - startedAt > boundMs) throw new Error(`waitFor: ${what} did not happen within ${boundMs}ms`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

/** Every hold still open in this test, so the teardown can end them before the shutdown. */
const openHolds: Array<() => void> = [];

/**
 * Fill the cap of `wire`: send a NORMAL request whose upstream answer has
 * begun and does not end. Its slot is held for the body (#1487), so the next
 * request meets a FULL cap. Resolves once the holder's upstream call was MADE
 * — the transport calls the provider only under a slot.
 *
 * `release()` ends the answer: the holder completes and the slot goes back.
 * Safe to call twice.
 */
async function holdTheSlot(wire: Wire): Promise<{ release: () => void; holder: Promise<Response> }> {
  let held: { response: Response; release: () => void } | null = null;
  answers[wire] = () => {
    if (held) return healthyAnswer(wire); // a later request on this wire: a complete answer
    held = sseAnswer(wire);
    return held.response;
  };
  const before = calls[wire];
  const holder = ask(false, { wire, signal: AbortSignal.timeout(HOLDER_DEADLINE_MS) });
  // The caller reads this promise; swallow the rejection HERE too, so a holder
  // that fails before the test gets to it never surfaces as unhandled.
  holder.catch(() => {});
  await waitFor(() => calls[wire] === before + 1, `the holder's upstream call on the ${wire} wire`);
  const mine = held!;
  const release = mine.release;
  openHolds.push(release);
  return { release, holder };
}

/** End a hold and read the holder's own answer. */
async function finishHold(held: { release: () => void; holder: Promise<Response> }): Promise<Response> {
  held.release();
  return held.holder;
}

/** Drain a response so nothing is left in flight. */
async function drain(res: Response | null): Promise<void> {
  if (!res) return;
  await res.text().catch(() => "");
}

describe("#1636 — a liveness probe does not wait in the concurrency FIFO", () => {
  test("RED PIN: probe + a FULL cap → marked 529 at once, ZERO upstream calls, the queue untouched", async () => {
    await spin();
    const held = await holdTheSlot("openai");
    let probe: Response | null = null;
    let queuedAfter: Response | null = null;
    try {
      // The cap is full. The probe — the relay deep probe's own shape,
      // `stream: true` (relay.ts) — must be answered AT ONCE, before its
      // deadline: in the incident it died of that deadline IN the queue.
      const startedAt = Date.now();
      probe = await probeAsk({ stream: true });
      const elapsed = Date.now() - startedAt;

      expect(probe.status).toBe(529);
      expect(elapsed).toBeLessThan(PROBE_DEADLINE_MS);
      // The #1213 marker: the hub SPOKE, its provider lane is full. The relay's
      // deep probe reads it as liveness (#1535).
      expect(probe.headers.get(UPSTREAM_ERROR_HEADER)).toBe(UPSTREAM_ERROR_MARKER);
      expect(probe.headers.get("retry-after")).toBe("5");
      // No upstream call for the probe: nothing is billed, nothing reached the
      // provider — only the holder's call was ever made.
      expect(calls.openai).toBe(1);
      // The refusal says so, countably, and names a queue it never entered.
      const refusal = logLines.find((l) => l.includes("[ProbeNoSlot]")) ?? "";
      expect(refusal).toContain("a liveness probe does not wait for a slot (#1636)");
      expect(refusal).toContain("queued=0");
      // It is NOT a step skip: nothing was served and nothing failed.
      expect(probe.headers.get("x-claudish-step-skip")).toBeNull();
      const body = await probe.text();
      expect(body).toContain("overloaded_error");
      expect(body).toContain("no concurrency slot for a liveness probe");

      // The queue is untouched, and that is measurable: a probe refused the
      // OLD way would have left its waiter in the FIFO, and a freed slot would
      // wake that corpse — the request queued behind it would never be served
      // (the leak #431's `abandonWait` exists for). So: queue one now.
      let settled = false;
      const queuedRequest = ask(false);
      const markSettled = () => {
        settled = true;
      };
      queuedRequest.then(markSettled, markSettled);
      await new Promise((r) => setTimeout(r, 300));
      expect(settled).toBe(false); // it waits: the cap is still full
      expect(calls.openai).toBe(1); // and made no upstream call

      held.release();
      const served = await queuedRequest;
      queuedAfter = served;
      expect(served.status).toBe(200);
      expect(calls.openai).toBe(2); // the holder's, then THIS request's — no third
      await drain(served);
      queuedAfter = null;
      const holderRes = await finishHold(held);
      expect(holderRes.status).toBe(200);
      await drain(holderRes);
    } finally {
      held.release();
      await drain(probe);
      await drain(queuedAfter);
    }
  }, 30_000);

  test("RED PIN (non-streaming probe, the shape a watchdog sends): same refusal on the stream:false leg", async () => {
    await spin();
    const held = await holdTheSlot("openai");
    let probe: Response | null = null;
    try {
      probe = await probeAsk({ stream: false });

      expect(probe.status).toBe(529);
      expect(probe.headers.get(UPSTREAM_ERROR_HEADER)).toBe(UPSTREAM_ERROR_MARKER);
      expect(calls.openai).toBe(1);
      const body = await probe.text();
      expect(body).toContain("overloaded_error");
      expect(logLines.join("\n")).toContain("[ProbeNoSlot]");
      const holderRes = await finishHold(held);
      expect(holderRes.status).toBe(200);
      await drain(holderRes);
    } finally {
      held.release();
      await drain(probe);
    }
  }, 30_000);

  test("CONTROL: probe + a FREE slot → served as today, ONE upstream call", async () => {
    await spin();
    const res = await probeAsk();

    expect(res.status).toBe(200);
    expect(calls.openai).toBe(1);
    expect(res.headers.get(UPSTREAM_ERROR_HEADER)).toBeNull();
    expect(logLines.join("\n")).not.toContain("[ProbeNoSlot]");
    const body = await res.text();
    expect(body).toContain("Hello.");
  }, 30_000);

  test("CONTROL: a NORMAL request + a FULL cap → still QUEUED, not refused", async () => {
    await spin();
    const held = await holdTheSlot("openai");
    let pending: Response | null = null;
    try {
      let settled = false;
      const startedAt = Date.now();
      const request = ask(false);
      const markSettled = () => {
        settled = true;
      };
      request.then(markSettled, markSettled);
      // It is not refused at once: it waits, and reaches the provider only
      // once a slot frees. (No bound is asserted on HOW LONG it waits — only
      // that it did not end while the cap was full.)
      await new Promise((r) => setTimeout(r, 300));
      expect(settled).toBe(false);
      expect(calls.openai).toBe(1);
      expect(logLines.join("\n")).not.toContain("[ProbeNoSlot]");

      held.release();
      pending = await request;
      expect(Date.now() - startedAt).toBeGreaterThanOrEqual(300);
      expect(pending.status).toBe(200);
      expect(calls.openai).toBe(2);
      expect(pending.headers.get(UPSTREAM_ERROR_HEADER)).toBeNull();
      const text = await pending.text();
      expect(text).toContain("Hello.");
      const holderRes = await finishHold(held);
      expect(holderRes.status).toBe(200);
      await drain(holderRes);
    } finally {
      held.release();
      await drain(pending);
    }
  }, 30_000);

  test("RED PIN (the OTHER transport): a probe on a capped ANTHROPIC-wire endpoint is refused at once too", async () => {
    await spin();
    const held = await holdTheSlot("anthropic");
    let probe: Response | null = null;
    try {
      const startedAt = Date.now();
      probe = await probeAsk({ wire: "anthropic", stream: true });
      const elapsed = Date.now() - startedAt;

      expect(probe.status).toBe(529);
      expect(elapsed).toBeLessThan(PROBE_DEADLINE_MS);
      expect(probe.headers.get(UPSTREAM_ERROR_HEADER)).toBe(UPSTREAM_ERROR_MARKER);
      expect(calls.anthropic).toBe(1);
      expect(calls.openai).toBe(0); // the OTHER cap is untouched by this wire
      expect(logLines.join("\n")).toContain("a liveness probe does not wait for a slot (#1636)");
      const holderRes = await finishHold(held);
      expect(holderRes.status).toBe(200);
      await drain(holderRes);
    } finally {
      held.release();
      await drain(probe);
    }
  }, 30_000);

  test("CONTROL: a probe + a FREE slot on the ANTHROPIC wire → served as today, ONE upstream call", async () => {
    await spin();
    const res = await probeAsk({ wire: "anthropic" });

    expect(res.status).toBe(200);
    expect(calls.anthropic).toBe(1);
    expect(res.headers.get(UPSTREAM_ERROR_HEADER)).toBeNull();
    expect(logLines.join("\n")).not.toContain("[ProbeNoSlot]");
    const body = await res.text();
    expect(body).toContain("Hello.");
  }, 30_000);
});
