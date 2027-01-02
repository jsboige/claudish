/**
 * #1209 (2/2) — the client-gone seam, on v14.
 *
 * `main`'s `proxy-server-client-gone.test.ts` (49 KB) was never on this branch.
 * The #641 R1 sync brought only the READ half: `handlers/shared/client-gone.ts`
 * (the mark and its one predicate) plus the two guards that read it —
 * `FallbackHandler` (a candidate that "served" a client who is gone must not be
 * credited) and `applyFailoverNotices` (a recovery notice must not be spent on
 * an answer nobody received). Those guards were inert until a producer existed.
 *
 * #641 R3a (this file's second half) PORTS THE PRODUCER:
 *   - `syncClientAbortSignal` / `combineAbortSignals` in ComposedHandler — the
 *     client's own signal rides every fetch of a NON-streaming request;
 *   - `answerClientGone` — ONE builder for the marked 200 turn, used at every
 *     site where the client can leave: before headers (whatever NAME the abort
 *     arrives under), in the connect-retry ladder (the old 499 becomes the
 *     marked turn), the policy-refusal retry, the parameter-recovery retry, the
 *     401 re-auth retry, and the `stream:false` condensation mid-answer;
 *   - the route's own guards: the cascade's `response.ok` bookkeeping, the
 *     walk's served credit, the refusal to WALK for a departed client, and the
 *     capability condensation's question budget. The first three are pinned in
 *     `proxy-server-overload-walk-route.test.ts` (W22/W23/W24), where the walk
 *     harness already lives.
 *
 * Not ported, because this base has no such site: main's patient overload
 * backoff, its in-stream rate-limit temporizing, and the #1505 last-step cap.
 *
 * The scoping is a decision, so it has its own pin: streaming requests are NOT
 * bound to the client signal (the relay passthrough and the never-hang contract
 * own that path; #1209 scopes this fix to the sync path).
 *
 * #641 R3a: the boot capability probe is BACK on this base. The R1 sync had
 * dropped `fork/client-gone-detect.ts` ("nothing reads it here"); it is ported
 * from main with the Bun.serve adapter, wired into `createProxyServer` (the boot call, and
 * the `/health` field `clientGoneDetect`), and its pins are the sync-path cases
 * of main's file. The main-side runtime matrix was measured on a different
 * adapter: on this seat's bun 1.3.13, Bun.serve reports "detected". The probe
 * measures the adapter actually used here, not the version in isolation.
 *
 * Harness shape copied from the sibling route suites: the real proxy in-process
 * via `createProxyServer()` (port 0 → ephemeral, returned as `proxy.port`), a
 * raw `net.Socket` as the client, and `installStubFetch` for the upstream —
 * never `Bun.serve` (#604: a Bun.serve created after any node:http server in
 * the same `bun test` process is unreachable).
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { type Context, Hono } from "hono";
import { resetCapabilityVocabForTests } from "./fork/capability-vocabulary.js";
import {
  getClientGoneDetection,
  probeClientGoneDetection,
  setClientGoneDetectionForTests,
  startClientGoneDetectionProbe,
  verdictOf,
} from "./fork/client-gone-detect.js";
import type { ClientGoneDetection } from "./fork/client-gone-detect.js";
import { armFailover, resetFailoverForTests } from "./fork/failover.js";
import {
  ComposedHandler,
  combineAbortSignals,
  syncClientAbortSignal,
} from "./handlers/composed-handler.js";
import { FallbackHandler, _resetCredentialRejectionNotices } from "./handlers/fallback-handler.js";
import { CLIENT_GONE_HEADER, isClientGoneResponse } from "./handlers/shared/client-gone.js";
import { applyFailoverNotices } from "./handlers/shared/failover-stream-notice.js";
import {
  preStreamPolicyRetry,
  setPolicyRetryBackoffForTests,
} from "./handlers/shared/stream-parsers/policy-refusal.js";
import type { ModelHandler } from "./handlers/types.js";
import type { ProviderTransport } from "./providers/transport/types.js";
import { createProxyServer } from "./proxy-server.js";
import { hangUntilAborted, installStubFetch } from "./test-support/stub-fetch.js";
import type { ProxyServer } from "./types.js";

// ---- harness (route-level cases) --------------------------------------------
//
// Same hermeticism contract as the sibling route suites: the real
// `~/.claudish/config.json` is backed up and replaced with `{}` for the run and
// restored afterwards (byte-for-byte), every credential/relay/capture knob is
// cleared, and the capture dir is a throwaway. A crashed run leaves nothing
// behind that a later request could read as this machine's own config.

const CONFIG_DIR = join(homedir(), ".claudish");
const REAL_CONFIG_PATH = join(CONFIG_DIR, "config.json");
let configBackup: string | null = null;
let configExisted = false;

const SANDBOXED_KEYS = [
  "OPENAI_API_KEY",
  "OPENAI_CODEX_API_KEY",
  "OPENROUTER_API_KEY",
  "ZAI_API_KEY",
  "GEMINI_API_KEY",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "DEEPSEEK_API_KEY",
  "MINIMAX_API_KEY",
  "LITELLM_API_KEY",
  "CLAUDISH_PROXY_KEY",
  "CLAUDISH_PROXY_KEY_PREVIOUS",
  "CLAUDISH_RELAY_UPSTREAM",
  "CLAUDISH_NO_ANTHROPIC",
  "CLAUDISH_FAILOVER_ACTIVE",
  "CLAUDISH_CAPTURE_DIR",
  // The cloud-models warm paginates while it has a nextCursor; a stub that
  // answers every page 503 keeps `ensureCatalogReady(5000)` pending past this
  // pin's 5 s bound, so the request never reaches its upstream. These pins
  // measure the client-gone seam, not the warm-up: the documented kill switch
  // (independent of `skipBackgroundWarmers`, which would also skip the
  // `/health` capability probe this suite is required to read) + a seeded
  // in-memory catalog below.
  "CLAUDISH_DISABLE_CATALOG_WARM",
  // #83 knobs: a host that has the vocabulary ON must not leak it into a
  // test's condensation rail (the pin below sets its own values).
  "CLAUDISH_CAPABILITY_VOCAB",
  "CLAUDISH_CAPABILITY_QUERY_MAX_ASKS",
];
const savedEnv: Record<string, string | undefined> = {};

let proxy: ProxyServer | null = null;
let restoreFetch: (() => void) | null = null;
let restoreConsoleLog: (() => void) | null = null;
let capDir = "";

const nativeFetch = globalThis.fetch;
const isLoopback = (url: string) => /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:|\/)/.test(url);

/** The custom endpoint the route-level cases call. A catalog provider cannot be
 *  used here: `openai@gpt-4o` is WIRE-routed, and with no cloud catalog on a
 *  sandboxed HOME the route refuses it with a 400 before any upstream call
 *  (`wire-handler.ts` — measured: the handler answered 400, zero fetch). A
 *  custom endpoint is resolved from config alone, so the pin measures the
 *  client-gone seam and nothing else. */
const CG_ENDPOINT = "cg-ep";
const CG_MODEL = `${CG_ENDPOINT}@test-model`;
const CG_UPSTREAM = "http://upstream.test/cg/v1/chat/completions";

function sandbox(): void {
  configExisted = existsSync(REAL_CONFIG_PATH);
  configBackup = configExisted ? readFileSync(REAL_CONFIG_PATH, "utf-8") : null;
  mkdirSync(CONFIG_DIR, { recursive: true });
  writeFileSync(
    REAL_CONFIG_PATH,
    JSON.stringify({
      version: "1.0.0",
      defaultProfile: "default",
      profiles: {},
      customEndpoints: {
        [CG_ENDPOINT]: {
          kind: "simple",
          url: "http://upstream.test/cg/v1",
          format: "openai",
          apiKey: "test-key",
        },
      },
    }),
    "utf-8"
  );
  for (const k of SANDBOXED_KEYS) {
    savedEnv[k] = process.env[k];
    delete process.env[k];
  }
  process.env.OPENAI_API_KEY = "sk-test-client-gone";
  process.env.CLAUDISH_DISABLE_CATALOG_WARM = "1";
  capDir = join(tmpdir(), `claudish-client-gone-${process.pid}-${Date.now()}`);
  process.env.CLAUDISH_CAPTURE_DIR = capDir;
}

function restore(): void {
  if (configBackup !== null) {
    writeFileSync(REAL_CONFIG_PATH, configBackup, "utf-8");
  } else if (!configExisted && existsSync(REAL_CONFIG_PATH)) {
    try {
      rmSync(REAL_CONFIG_PATH);
    } catch {}
  }
  configBackup = null;
  configExisted = false;
  for (const k of SANDBOXED_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  try {
    rmSync(capDir, { recursive: true, force: true });
  } catch {}
}

beforeEach(() => {
  sandbox();
});

afterEach(async () => {
  // The restore must not depend on the shutdown succeeding: a `finally` keeps
  // the fetch stub from leaking into whatever file runs next in this process.
  try {
    if (proxy) await proxy.shutdown();
  } finally {
    proxy = null;
    if (restoreFetch) {
      restoreFetch();
      restoreFetch = null;
    }
  }
  if (restoreConsoleLog) {
    restoreConsoleLog();
    restoreConsoleLog = null;
  }
  // Module-global test hooks: never let one test's timings leak into the next.
  setPolicyRetryBackoffForTests(null);
  resetCapabilityVocabForTests();
  setClientGoneDetectionForTests("pending");
  restore();
});

function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timeout after ${ms} ms — ${what}`)), ms);
    p.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      }
    );
  });
}

/** A promise the test resolves by hand, at a chosen moment of the handler's run. */
function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

/** One raw HTTP/1.1 POST over a real socket — the only way to close a client. */
async function openPost(port: number, body: Record<string, unknown>): Promise<net.Socket> {
  const sock = net.connect(port, "127.0.0.1");
  await new Promise<void>((resolve, reject) => {
    sock.once("connect", () => resolve());
    sock.once("error", reject);
  });
  const payload = JSON.stringify(body);
  const head = [
    "POST /v1/messages HTTP/1.1",
    `Host: 127.0.0.1:${port}`,
    "Content-Type: application/json",
    `Content-Length: ${Buffer.byteLength(payload)}`,
    "Connection: keep-alive",
    "",
    "",
  ].join("\r\n");
  sock.write(`${head}${payload}`);
  return sock;
}

/** Captures what `log(…, true)` prints (console.log) until `restore` runs. */
function captureConsoleLog(): { lines: string[]; restore: () => void } {
  const lines: string[] = [];
  const real = console.log;
  console.log = (...args: unknown[]) => {
    lines.push(args.map(String).join(" "));
  };
  return {
    lines,
    restore: () => {
      console.log = real;
    },
  };
}

// ---- the seams (scoping is a decision, so it is pinned by name) --------------

describe("#1209 (2/2) — the client-gone seam", () => {
  test("syncClientAbortSignal: bound for stream:false, undefined for stream:true", () => {
    const ac = new AbortController();
    const c = { req: { raw: { signal: ac.signal } } } as unknown as Context;
    expect(syncClientAbortSignal(c, { stream: false })).toBe(ac.signal);
    expect(syncClientAbortSignal(c, {})).toBe(ac.signal);
    expect(syncClientAbortSignal(c, undefined)).toBe(ac.signal);
    expect(syncClientAbortSignal(c, { stream: true })).toBeUndefined();
    // No request to read a signal from (non-HTTP callers): nothing to bind.
    expect(syncClientAbortSignal({} as unknown as Context, { stream: false })).toBeUndefined();
  });

  test("combineAbortSignals: a lone signal is returned as is; either input aborts the pair", () => {
    const a = new AbortController();
    const b = new AbortController();
    expect(combineAbortSignals(undefined, undefined)).toBeUndefined();
    expect(combineAbortSignals(a.signal, undefined)).toBe(a.signal);
    expect(combineAbortSignals(undefined, b.signal)).toBe(b.signal);
    const both = combineAbortSignals(a.signal, b.signal)!;
    expect(both.aborted).toBe(false);
    b.abort("client gone");
    expect(both.aborted).toBe(true);
    expect(both.reason).toBe("client gone");
    // and the other direction, on a fresh pair
    const c2 = new AbortController();
    const d2 = new AbortController();
    const both2 = combineAbortSignals(c2.signal, d2.signal)!;
    c2.abort("call deadline");
    expect(both2.aborted).toBe(true);
    expect(both2.reason).toBe("call deadline");
  });

  test("combineAbortSignals: an input aborted BEFORE the call is not silently dropped", () => {
    const a = new AbortController();
    const b = new AbortController();
    a.abort("already gone");
    // An already-aborted input would never fire its "abort" listener again —
    // the pair must resolve to it directly, not to a signal that never aborts.
    const combined = combineAbortSignals(a.signal, b.signal)!;
    expect(combined.aborted).toBe(true);
    expect(combined.reason).toBe("already gone");
    const b2 = new AbortController();
    b2.abort("other side already gone");
    expect(combineAbortSignals(new AbortController().signal, b2.signal)!.aborted).toBe(true);
  });

  test("preStreamPolicyRetry: shouldStop is consulted BEFORE the attempt is counted", async () => {
    setPolicyRetryBackoffForTests([1, 1]);
    // Witness first (a zero is only a verdict next to a positive): with no stop
    // condition the same call DOES issue its retry.
    let witnessCalls = 0;
    const witness = await preStreamPolicyRetry(
      () => {
        witnessCalls += 1;
        return Promise.resolve(new Response("{}", { status: 200 }));
      },
      { lane: "openai", model: "test-model" }
    );
    expect(witnessCalls).toBe(1);
    expect(witness.response?.status).toBe(200);

    // A departure must issue nothing AND leave the `action=retry` ledger (#41/
    // #60) untouched — counting the attempt before the check would make six
    // departed clients look like a policy-refusal storm.
    let calls = 0;
    const stopped = await preStreamPolicyRetry(
      () => {
        calls += 1;
        return Promise.resolve(new Response("{}", { status: 400 }));
      },
      { lane: "openai", model: "test-model", shouldStop: () => true }
    );
    expect(calls).toBe(0);
    expect(stopped.attempts).toBe(0);
    expect(stopped.response).toBeNull();
  });
});

// ---- the handler's terminal answer (#641 R3a: the producer) -----------------
//
// Each test below is one place the client can leave on THIS base. The upstream
// fetch must be cancelled at that moment, and nothing downstream may re-issue
// for a client that is gone — the re-issue sites (the connect ladder, the
// policy-refusal retry, the parameter-recovery retry, the 401 re-auth) would
// otherwise each pay the body again, or end in a non-ok a cascade would walk
// onto a paid step. The connect-ladder case lives in
// composed-handler-recovery.test.ts (C-9, against a REAL refused port).

/** One OpenAI chat-completion SSE frame. */
function oaiChunk(delta: Record<string, unknown>, finish: string | null = null): string {
  return `data: ${JSON.stringify({
    id: "x",
    object: "chat.completion.chunk",
    created: 1,
    model: "test-model",
    choices: [{ index: 0, delta, finish_reason: finish }],
  })}\n\n`;
}

/** A complete, ordinary answer — what a live client is owed at the end of a ladder. */
function okSse(): Response {
  const body = `${oaiChunk({ role: "assistant" })}${oaiChunk({ content: "ok" }, "stop")}data: [DONE]\n\n`;
  return new Response(body, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

/** The refusal class of #155: a plain 4xx carrying `invalid_prompt`. */
const POLICY_REFUSAL_BODY = JSON.stringify({
  error: {
    code: "invalid_prompt",
    message: "Invalid prompt: your prompt was flagged as potentially violating our usage policy.",
  },
});

function abortError(): Error {
  const err = new Error("The operation was aborted.");
  err.name = "AbortError";
  return err;
}

/** The three facts every client-gone answer shares. */
function expectClientGone(res: Response): void {
  expect(res.status).toBe(200);
  expect(res.headers.get(CLIENT_GONE_HEADER)).toBe("1");
  // Omitted on purpose (#1128): an answer nobody received served no one.
  expect(res.headers.get("x-claudish-served-model")).toBeNull();
}

describe("#1209 (2/2) — the terminal answer to a client that left (#641 R3a)", () => {
  const encoder = new TextEncoder();
  const UPSTREAM = "http://upstream.test/v1/chat/completions";
  type MessageBody = { type: string; content: unknown[]; stop_reason: string };

  /** Runs one handled request over a Hono app; the fetch is the caller's. */
  async function drive(
    fetchImpl: (req: Request) => Response | Promise<Response>,
    opts: {
      signal?: AbortSignal;
      requestInit?: Record<string, unknown>;
      streamFormat?: "openai-sse" | "anthropic-sse";
      stream?: boolean;
      forceRefreshAuth?: () => void | Promise<void>;
    } = {}
  ): Promise<Response> {
    const restoreStub = installStubFetch((req) => {
      // A pin counts its OWN upstream only (#1076): CI runs the whole suite in
      // one process, and work left behind by an earlier file may still fetch.
      if (!req.url.startsWith(UPSTREAM)) {
        return new Response("{}", { status: 503, headers: { "content-type": "application/json" } });
      }
      return fetchImpl(req);
    });
    try {
      // Transport shape copied from policy-refusal-prestream.test.ts: a bare
      // `streamFormat` field does not select the anthropic lane (#102) — the
      // override does.
      const transport = {
        name: "test-provider",
        displayName: "Test",
        streamFormat: "openai-sse",
        ...(opts.streamFormat ? { overrideStreamFormat: () => opts.streamFormat } : {}),
        ...(opts.forceRefreshAuth ? { forceRefreshAuth: opts.forceRefreshAuth } : {}),
        getEndpoint: () => UPSTREAM,
        getHeaders: () => ({}),
        ...(opts.requestInit ? { getRequestInit: () => opts.requestInit } : {}),
      } as unknown as ProviderTransport;
      const payload = {
        model: "test-model",
        max_tokens: 64,
        stream: opts.stream ?? false,
        messages: [{ role: "user", content: "hello" }],
      };
      const handler = new ComposedHandler(transport, "test-model", "test-model", 8462, {});
      const app = new Hono();
      app.post("/v1/messages", (c: Context) => handler.handle(c, payload));
      return await app.request("/v1/messages", {
        method: "POST",
        body: JSON.stringify(payload),
        headers: { "content-type": "application/json" },
        ...(opts.signal ? { signal: opts.signal } : {}),
      });
    } finally {
      restoreStub();
    }
  }

  test("a content refusal arriving after the client leaves is not logged or answered as a refusal", async () => {
    const ac = new AbortController();
    const reached = deferred();
    let release!: (response: Response) => void;
    const gate = new Promise<Response>((resolve) => {
      release = resolve;
    });
    const previousFetch = globalThis.fetch;
    const previousLog = console.log;
    const lines: string[] = [];
    let calls = 0;
    console.log = (...args: unknown[]) => {
      lines.push(args.map(String).join(" "));
    };
    globalThis.fetch = (async () => {
      calls++;
      reached.resolve();
      return gate;
    }) as unknown as typeof fetch;
    try {
      const transport = {
        name: "test-provider",
        displayName: "Test",
        streamFormat: "openai-sse",
        getEndpoint: () => UPSTREAM,
        getHeaders: () => ({}),
      } as unknown as ProviderTransport;
      const payload = {
        model: "test-model",
        max_tokens: 64,
        stream: false,
        messages: [{ role: "user", content: "hello" }],
      };
      const handler = new ComposedHandler(transport, "test-model", "test-model", 8462, {});
      const app = new Hono();
      app.post("/v1/messages", (c: Context) => handler.handle(c, payload));
      const pending = Promise.resolve(
        app.request("/v1/messages", {
          method: "POST",
          body: JSON.stringify(payload),
          headers: { "content-type": "application/json" },
          signal: ac.signal,
        })
      );
      await withTimeout(reached.promise, 5000, "upstream not reached");
      ac.abort("client gone");
      release(
        new Response(JSON.stringify({ code: "DataInspectionFailed", message: "Content refused" }), {
          status: 400,
          headers: { "content-type": "application/json" },
        })
      );
      const res = await withTimeout(pending, 5000, "handler did not answer");
      expectClientGone(res);
      const body = await res.text();
      expect(body).not.toContain("Upstream content refusal");
      expect(lines.some((line) => line.includes("[ContentRefusal]"))).toBe(false);
      expect(calls).toBe(1);
    } finally {
      globalThis.fetch = previousFetch;
      console.log = previousLog;
    }
  }, 20000);

  test("a client that aborts before headers gets a well-formed 200, marked, never a 500", async () => {
    const ac = new AbortController();
    let upstreamSignal: AbortSignal | undefined;
    const reached = deferred();
    const pending = drive(
      (req) => {
        upstreamSignal = req.signal;
        reached.resolve();
        // "thinking, no headers yet" — the measured shape of the incident.
        return hangUntilAborted(req);
      },
      { signal: ac.signal }
    );
    await withTimeout(reached.promise, 5000, "the handler never reached the upstream");
    expect(upstreamSignal).toBeDefined();
    expect(upstreamSignal!.aborted).toBe(false);
    ac.abort("client gone");

    const res = await withTimeout(pending, 5000, "the handler never answered the aborted call");
    expect(upstreamSignal!.aborted).toBe(true); // the upstream fetch WAS cancelled
    expectClientGone(res);
    const body = (await res.json()) as MessageBody;
    expect(body.type).toBe("message");
    expect(body.content).toEqual([]);
    expect(body.stop_reason).toBe("end_turn");
  }, 20000);

  test("a client that leaves is answered whatever NAME the abort arrives under", async () => {
    // The gate is the SIGNAL, never the error class: transports re-label an
    // abort on their way out (main's OpenAIProviderTransport turns every
    // AbortError into OpenAITimeoutError), so an error-name test would miss the
    // very case this fixes. Here the rejection comes from the UPSTREAM side,
    // with the request's own signal doing the firing — the shape the stub can
    // produce without a transport.
    const ac = new AbortController();
    let calls = 0;
    const pending = drive(
      (req) =>
        new Promise<Response>((_resolve, reject) => {
          calls += 1;
          req.signal.addEventListener("abort", () => reject(abortError()), { once: true });
        }),
      { signal: ac.signal }
    );
    await waitFor(() => calls >= 1, 5000, "the handler never reached the upstream");
    ac.abort("client gone");

    const res = await withTimeout(pending, 5000, "the handler never answered the aborted call");
    expectClientGone(res);
  }, 20000);

  test("a transport's own signal is preserved, not replaced", async () => {
    // LocalProviderTransport hands a 10-minute AbortSignal.timeout(): dropping
    // it would trade a client-abort fix for an unbounded upstream.
    const providerAbort = new AbortController();
    let observed: AbortSignal | undefined;
    const reached = deferred();
    const pending = drive(
      (req) => {
        observed = req.signal;
        reached.resolve();
        // A plain 4xx: no patience, no retry — the handler answers at once.
        return new Response("{}", { status: 404 });
      },
      { requestInit: { signal: providerAbort.signal } }
    );
    await withTimeout(reached.promise, 5000, "the handler never reached the upstream");
    expect(observed).toBeDefined();
    expect(observed).not.toBe(providerAbort.signal); // combined…
    expect(observed!.aborted).toBe(false);
    providerAbort.abort("transport timeout");
    expect(observed!.aborted).toBe(true); // …and still carrying the transport's
    await withTimeout(pending, 5000, "the handler never answered");
  }, 20000);

  test("a client that leaves MID-GENERATION cancels the upstream and gets no partial turn", async () => {
    // Headers arrived long ago and the meter is running: this is where the
    // incident's ≈90 K completion tokens were spent (generations finishing
    // 12–359 s after the client's budget had expired).
    const ac = new AbortController();
    let upstreamSignal: AbortSignal | undefined;
    const pending = drive(
      (req) => {
        upstreamSignal = req.signal;
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              encoder.encode(oaiChunk({ role: "assistant" }) + oaiChunk({ content: "partial" }))
            );
            // What a real fetch does to a body when its signal fires.
            req.signal.addEventListener("abort", () => controller.error(abortError()), {
              once: true,
            });
          },
        });
        return new Response(body, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      },
      { signal: ac.signal }
    );
    await waitFor(() => upstreamSignal !== undefined, 5000, "the upstream never started answering");
    await sleepMs(50); // the parser has consumed the first tokens
    expect(upstreamSignal!.aborted).toBe(false);
    ac.abort("client gone");

    const res = await withTimeout(pending, 5000, "the handler never answered the aborted call");
    expect(upstreamSignal!.aborted).toBe(true); // the generation was cut, not left to finish
    expectClientGone(res);
    const body = (await res.json()) as MessageBody;
    expect(body.content).toEqual([]); // not the parser's "[Upstream stream error …]" turn
  }, 20000);

  test("a client that leaves during the POLICY-REFUSAL RETRY gets no retry and no labeled refusal", async () => {
    setPolicyRetryBackoffForTests([400, 400]);
    const ac = new AbortController();
    let calls = 0;
    const pending = drive(
      () => {
        calls += 1;
        return new Response(POLICY_REFUSAL_BODY, {
          status: 400,
          headers: { "content-type": "application/json" },
        });
      },
      { signal: ac.signal }
    );
    await waitFor(() => calls >= 1, 5000, "the handler never reached the upstream");
    await sleepMs(100); // inside the first retry backoff (400 ms)
    ac.abort("client gone");

    const res = await withTimeout(
      pending,
      3000,
      "the handler kept retrying for a client that is gone"
    );
    expect(calls).toBe(1); // no identical-body re-issue
    expectClientGone(res);
    expect(await res.text()).not.toContain("policy refusal");
  }, 20000);

  test("a client that leaves during the 401 re-auth retry is not an authentication failure", async () => {
    const ac = new AbortController();
    let calls = 0;
    const refreshStarted = deferred();
    const releaseRefresh = deferred();
    const pending = drive(
      () => {
        calls += 1;
        return new Response("unauthorized", { status: 401 });
      },
      {
        signal: ac.signal,
        // A token refresh takes seconds in production: hold it open.
        forceRefreshAuth: () => {
          refreshStarted.resolve();
          return releaseRefresh.promise;
        },
      }
    );
    await withTimeout(refreshStarted.promise, 5000, "the auth refresh never started");
    ac.abort("client gone"); // the client's budget expires while the token refreshes
    releaseRefresh.resolve();

    const res = await withTimeout(pending, 3000, "the handler never answered the aborted call");
    expectClientGone(res); // neither the 401 envelope nor a reported auth failure
  }, 20000);

  test("NEGATIVE: a streaming client's signal is NOT the upstream's — relay and never-hang own that path", async () => {
    const ac = new AbortController();
    let upstreamSignal: AbortSignal | undefined;
    let finishBody!: () => void;
    const pending = drive(
      (req) => {
        upstreamSignal = req.signal;
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode(oaiChunk({ role: "assistant" })));
            finishBody = () => {
              try {
                controller.enqueue(encoder.encode(`${oaiChunk({}, "stop")}data: [DONE]\n\n`));
                controller.close();
              } catch {
                // already closed
              }
            };
          },
        });
        return new Response(body, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      },
      { signal: ac.signal, stream: true }
    );
    const res = await withTimeout(pending, 5000, "the streaming response never opened");
    expect(res.headers.get(CLIENT_GONE_HEADER)).toBeNull();
    expect(upstreamSignal).toBeDefined();
    expect(upstreamSignal).not.toBe(ac.signal); // never the client's own

    ac.abort("client gone");
    await sleepMs(100);
    expect(upstreamSignal!.aborted).toBe(false); // this fix leaves that path alone

    finishBody();
    await res.text().catch(() => {}); // drain: the pump finalizes and clears its ping
  }, 20000);

  test("WITNESS: a client that STAYS is served the ordinary turn, unmarked", async () => {
    // Every zero above is only a verdict next to a positive: same harness, same
    // stub, the client simply does not leave — the answer is the upstream's.
    const res = await withTimeout(
      drive(() => okSse()),
      5000,
      "the handler never answered a live client"
    );
    expect(res.status).toBe(200);
    expect(res.headers.get(CLIENT_GONE_HEADER)).toBeNull();
    const body = (await res.json()) as MessageBody;
    expect(JSON.stringify(body.content)).toContain("ok");
  }, 20000);
});

// ---- the route: a real socket closes while the upstream is thinking ----------

describe("#1209 (2/2) — a stream:false client that hangs up (#641 R3a end to end)", () => {
  test("cancels the upstream fetch, issues no retry, and leaves the proxy healthy", async () => {
    const arrivals: Request[] = [];
    let aborts = 0;
    const reached = deferred();
    // Every terminator of the handler prints through console.log (forceConsole),
    // so the answer's own line tells WHERE it came from — the afterEach restores
    // it if an assertion throws first.
    const printed = captureConsoleLog();
    restoreConsoleLog = printed.restore;

    restoreFetch = installStubFetch((req) => {
      if (isLoopback(req.url)) return nativeFetch(req);
      // Only THIS pin's own upstream counts (#1076): the boot warmers are
      // answered, never counted — and never allowed to page forever.
      if (req.url !== CG_UPSTREAM) {
        return new Response("{}", {
          status: 503,
          headers: { "content-type": "application/json" },
        });
      }
      arrivals.push(req);
      req.signal.addEventListener(
        "abort",
        () => {
          aborts += 1;
        },
        { once: true }
      );
      reached.resolve();
      // "thinking, no headers yet" — the measured shape of the incident.
      return hangUntilAborted(req);
    });

    proxy = await createProxyServer(0, undefined, undefined, false, undefined, undefined, {
      callerAuth: "network",
      quiet: true,
    });
    const port = proxy.port;

    const sock = await openPost(port, {
      model: CG_MODEL,
      max_tokens: 16,
      stream: false,
      messages: [{ role: "user", content: "hi" }],
    });

    await withTimeout(reached.promise, 5000, "the proxy never reached the upstream");
    expect(arrivals.length).toBe(1);
    expect(arrivals[0].signal.aborted).toBe(false);

    // The client's own budget expires: it closes its socket. The server sees
    // the departure with the response unwritten and aborts the request.
    sock.destroy();

    await waitFor(
      () => aborts >= 1,
      5000,
      "the upstream fetch was never cancelled after the client closed its socket"
    );

    // Settle window: the connect-retry ladder (and every other re-issue) must
    // NOT run for a client that is gone — re-paying the body is the waste.
    await sleepMs(400);
    expect(arrivals.length).toBe(1);
    expect(aborts).toBe(1);

    // ONE operational line for ONE departure, naming the site that answered.
    const gone = printed.lines.filter((line) => line.includes("[ClientGone]"));
    expect(gone.length).toBe(1);
    expect(gone[0]).toContain("before headers");
    expect(gone[0]).not.toContain("connect-retry ladder");

    const health = await fetch(`http://127.0.0.1:${port}/health`);
    expect(health.status).toBe(200);
    // #1209 2/2 — the runtime capability is published, not assumed. On THIS
    // base the probe measures Bun.serve (the adapter the proxy serves on); this
    // seat's bun 1.3.13 reports "detected" (see the boot-probe pins below). A
    // runtime that loses the property must fail here rather than pass inert.
    const settleUntil = Date.now() + 4000;
    let verdict = ((await health.json()) as { clientGoneDetect?: string }).clientGoneDetect;
    while (verdict !== "detected" && Date.now() < settleUntil) {
      await sleepMs(100);
      const again = await fetch(`http://127.0.0.1:${port}/health`);
      verdict = ((await again.json()) as { clientGoneDetect?: string }).clientGoneDetect;
    }
    expect(verdict).toBe("detected");
  }, 20000);

  // The condensation rail (#83) is the LAST `response.ok` consumer on the
  // answer's path, and it writes state BEFORE it appends anything
  // (`state.asks++`, then the query). With the vocabulary ON, a marked answer
  // used to spend one of the session's few questions on a client that had
  // left — and the live request on that session found the cap reached.
  // Route level, because the rail is a closure inside the route.
  test("the marked answer spends none of the session's capability-question budget — the live request still gets it", async () => {
    process.env.CLAUDISH_CAPABILITY_VOCAB = "1";
    process.env.CLAUDISH_CAPABILITY_QUERY_MAX_ASKS = "1"; // ONE ask per session
    resetCapabilityVocabForTests();
    const session = { metadata: { user_id: "cg-capability-pin" } };
    const printed = captureConsoleLog();
    restoreConsoleLog = printed.restore;
    const reached = deferred();
    let upstreamCalls = 0;
    restoreFetch = installStubFetch((req) => {
      if (isLoopback(req.url)) return nativeFetch(req);
      if (req.url !== CG_UPSTREAM) {
        return new Response("{}", {
          status: 503,
          headers: { "content-type": "application/json" },
        });
      }
      upstreamCalls += 1;
      if (upstreamCalls === 1) {
        reached.resolve();
        return hangUntilAborted(req); // "thinking" until the client leaves
      }
      return okSse(); // the live request is owed an ordinary answer
    });
    const liveBody = {
      model: CG_MODEL,
      max_tokens: 16,
      stream: false,
      messages: [{ role: "user", content: "hi" }],
      ...session,
    };
    proxy = await createProxyServer(0, undefined, undefined, false, undefined, undefined, {
      callerAuth: "network",
      quiet: true,
    });
    const port = proxy.port;

    // (1) the DEPARTED request: its marked answer walks the whole route.
    const sock = await openPost(port, liveBody);
    await withTimeout(reached.promise, 5000, "the proxy never reached the upstream");
    sock.destroy();
    await waitFor(
      () => printed.lines.some((line) => line.includes("[ClientGone]")),
      5000,
      "no marked answer was produced"
    );
    await sleepMs(100); // the route's own tail is microtask work — let it land

    // (2) the LIVE request on the same session: the ask is still unspent.
    const live = await nativeFetch(`http://127.0.0.1:${port}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(liveBody),
    });
    expect(live.status).toBe(200);
    const text = await live.text();
    expect(text).toContain('"text":"ok'); // the upstream really served
    expect(text).toContain("[claudish] Capability query"); // ← the contract

    // (3) and the cap is REAL: a second live request on the same session gets
    // nothing, so exactly ONE ask was spent — by the live answer above. Without
    // this side, (2) would also pass if the cap were simply not wired.
    const again = await nativeFetch(`http://127.0.0.1:${port}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(liveBody),
    });
    expect(again.status).toBe(200);
    expect(await again.text()).not.toContain("[claudish] Capability query");
  }, 20000);
});

// ---- the no-state rule -------------------------------------------------------
//
// A cancelled attempt is a NON-STATE: neither success nor failure. Every
// `response.ok` consumer on its path says so explicitly, through one
// predicate — a header test, so a rebuilt Response that copies its headers
// (the #229 pattern) keeps the mark.
//
// The three consequences this base carries: (a) the cascade's recovery notice
// must not be spent on a substitute nobody saw, (b) a FallbackHandler
// candidate that "served" a client who is gone must not be credited, and
// (c) the marked answer itself must not trigger anything at all.

describe("#1209 no-state rule", () => {
  const marked = () =>
    new Response(JSON.stringify({ type: "message", content: [] }), {
      status: 200,
      headers: { "content-type": "application/json", [CLIENT_GONE_HEADER]: "1" },
    });

  test("isClientGoneResponse reads the mark, nothing else, and survives a header-copying rebuild", () => {
    expect(isClientGoneResponse(marked())).toBe(true);
    expect(isClientGoneResponse(new Response("{}", { status: 200 }))).toBe(false);
    expect(
      isClientGoneResponse(
        new Response("{}", { status: 200, headers: { [CLIENT_GONE_HEADER]: "0" } })
      )
    ).toBe(false);
    // The #229 rebuild shape (withBudgetRelease, the notice wrap, the
    // condensation) copies existing headers — a header test is why the rule
    // holds across those identities; an identity/WeakMap test would not.
    const inner = marked();
    const rebuilt = new Response(inner.body, { status: inner.status, headers: inner.headers });
    expect(isClientGoneResponse(rebuilt)).toBe(true);
  });

  test("applyFailoverNotices returns the marked answer untouched — the recovery budget stays unspent", async () => {
    // A rule is required for an arm to mean anything (armFailover: "no rule →
    // false") — one step, lexical only: nothing here reaches a provider.
    resetFailoverForTests({
      CLAUDISH_FAILOVER_AUTO: "1",
      CLAUDISH_FAILOVER_SONNET: "s0-ep@fake-s0",
    });
    try {
      expect(armFailover("sonnet", "no-state pin: a wall", "b-x")).toBe(true);
      const served = {
        role: "sonnet",
        step: { target: "s0-ep@fake-s0", label: "s0-ep@fake-s0", direction: "degraded" },
        stepIndex: 0,
      } as const;
      // The diverged serve under the wall DOES carry a notice (the witness:
      // the notice machinery is reachable in this exact state).
      const live = await applyFailoverNotices(
        new Response(JSON.stringify({ type: "message", content: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
        "sonnet",
        "sess-no-state",
        false,
        { inContent: false },
        "b-x",
        served
      );
      expect(live.headers.get("x-claudish-failover-notice")).toBeTruthy();

      // The marked answer must consume NOTHING — same object back, no header.
      const inner = marked();
      const out = await applyFailoverNotices(
        inner,
        "sonnet",
        "sess-no-state",
        false,
        { inContent: false },
        "b-x",
        served
      );
      expect(out).toBe(inner); // identity: no rebuild, no side effect
      expect(out.headers.get("x-claudish-failover-notice")).toBeNull();
    } finally {
      resetFailoverForTests({});
    }
  });

  test("FallbackHandler neither credits a candidate nor logs a success for the marked answer", async () => {
    const counts = [0, 0];
    const stderrLines: string[] = [];
    const realWrite = process.stderr.write.bind(process.stderr);
    // The spy is typed as what it replaces — and its own liveness is asserted
    // below (it must see c0's rejection notice), so "no false success line" is
    // a measured zero, not a blind one.
    const spy = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
      const text = typeof chunk === "string" ? chunk : String(chunk);
      for (const line of text.split("\n"))
        if (line.includes("[Fallback]") || line.includes("rejected its credential"))
          stderrLines.push(line);
      return (realWrite as (...a: unknown[]) => boolean)(chunk, ...rest);
    }) as typeof process.stderr.write;
    process.stderr.write = spy;
    try {
      // v15.4.0 classifies a 401 credential rejection as `credential-rejected`
      // on every hop (`hop-decision.ts`) and announces it once per
      // `<name>|<status>` on stderr; reset so this case reads its own notice.
      _resetCredentialRejectionNotices();
      // c0 answers a rejected credential (401), c1 the marked answer — the
      // shape a departed client produces after the first candidate's ladder
      // bailed.
      const c0: ModelHandler = {
        handle: async () => {
          counts[0] += 1;
          return new Response(JSON.stringify({ error: "auth" }), { status: 401 });
        },
        shutdown: async () => {},
      };
      const c1: ModelHandler = {
        handle: async () => {
          counts[1] += 1;
          return marked();
        },
        shutdown: async () => {},
      };
      const fh = new FallbackHandler([
        { name: "c0", handler: c0 },
        { name: "c1", handler: c1 },
      ]);
      const app = new Hono();
      app.post("/x", (c) => fh.handle(c, { model: "m" }));
      const r1 = await app.request("/x", { method: "POST" });
      expect(r1.status).toBe(200);
      expect(isClientGoneResponse(r1)).toBe(true);
      expect(counts).toEqual([1, 1]);
      // Without the guard c1 would be credited (lastSuccessIndex = 1) and the
      // false line "[Fallback] c1 succeeded after 1 failed attempt(s)" printed.
      // The spy sees stderr: on the refreshed tree the 401 leaves as the
      // credential-rejection notice (v14 printed `[Fallback] c0 failed (HTTP 401)`).
      expect(stderrLines.some((l) => l.includes("c0 rejected its credential (401:"))).toBe(true);
      expect(stderrLines.some((l) => l.includes("succeeded after"))).toBe(false); // ← the contract

      // Witness: the rotation still starts at c0 — with c1 credited, c1 would
      // serve first and c0 would never run a second time.
      const c0ok: ModelHandler = {
        handle: async () => {
          counts[0] += 1;
          return new Response(JSON.stringify({ type: "message", content: [] }), { status: 200 });
        },
        shutdown: async () => {},
      };
      const fh2 = new FallbackHandler([
        { name: "c0", handler: c0ok },
        { name: "c1", handler: c1 },
      ]);
      const app2 = new Hono();
      app2.post("/x", (c) => fh2.handle(c, { model: "m" }));
      const r2 = await app2.request("/x", { method: "POST" });
      expect(r2.status).toBe(200);
      expect(isClientGoneResponse(r2)).toBe(false);
      expect(counts).toEqual([2, 1]);
    } finally {
      process.stderr.write = realWrite;
    }
  });
});

// ---- #641 R3a: the boot capability probe (#1209 2/2) -----------------------
// The cases are main's, with two tightened here: the kill switch counts the
// probe it must not launch, and every case that touches shared state (the
// published verdict, console.log, the global Request/Response) restores it in
// a `finally`. The `/health` case is written to hold on EITHER runtime,
// because "the field is published" and "this runtime detects" are two facts.

const sleepMs = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * Captures what `log(…, true)` prints (console.log) for the run, and puts the
 * real console.log back however the run ends: a capture left in place by a
 * failed test swallows every later test's output.
 */
async function withConsoleLogCaptured<T>(run: (lines: string[]) => Promise<T>): Promise<T> {
  const lines: string[] = [];
  const real = console.log;
  console.log = (...args: unknown[]) => {
    lines.push(args.map(String).join(" "));
  };
  try {
    return await run(lines);
  } finally {
    console.log = real;
  }
}

/** The boot lines of one run — the fleet-verification grep's pattern. */
const bootLines = (lines: string[]) => lines.filter((line) => line.includes("[ClientGone]"));

/**
 * Runs the boot entry on a FORCED verdict and hands back what it published and
 * what it printed. The published verdict is left "pending" — what a fresh
 * process shows before its own probe — however the run ends.
 */
async function bootOn(
  probe: () => Promise<ClientGoneDetection>
): Promise<{ verdict: ClientGoneDetection; lines: string[] }> {
  return withConsoleLogCaptured(async (lines) => {
    setClientGoneDetectionForTests("pending");
    try {
      startClientGoneDetectionProbe({ ...process.env, CLAUDISH_CLIENT_GONE_PROBE: "" }, probe);
      await waitFor(
        () => getClientGoneDetection() !== "pending",
        8000,
        "the boot probe never settled"
      );
      return { verdict: getClientGoneDetection(), lines: bootLines(lines) };
    } finally {
      setClientGoneDetectionForTests("pending");
    }
  });
}

async function waitFor(ok: () => boolean, ms: number, what: string): Promise<void> {
  const deadline = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > deadline) throw new Error(`timeout after ${ms} ms — ${what}`);
    await sleepMs(10);
  }
}

describe("#1209 (2/2) — the boot capability probe (#641 R3a)", () => {
  test("the boot capability probe measures THIS runtime (bun >= 1.4 ⇒ detected)", async () => {
    // Not a test of our code: a runtime pin. The cancellation exists only
    // where the request signal arms pre-write; a suite running on a runtime
    // that lost the property must fail here rather than pass while inert.
    const verdict = await probeClientGoneDetection(2000);
    expect(verdict).toBe("detected");
  }, 20000);

  test("the probe's classification: a round trip that REACHED the handler is read by its own flag, never by absence", () => {
    // Both live branches cannot be produced on one runtime, so the mapping is
    // pinned directly. "undetected" is only ever a MEASURED no — a round trip
    // that never reached the handler is an instrument error and must not be
    // published as "this runtime cannot see departures".
    expect(verdictOf({ detected: true, arrived: true })).toBe("detected");
    expect(verdictOf({ detected: false, arrived: true })).toBe("undetected");
    expect(verdictOf({ detected: false, arrived: false })).toBe("error:no-arrival");
    expect(verdictOf({ detected: true, arrived: false })).toBe("error:no-arrival");
  });

  test("the kill switch publishes `disabled` and launches no probe", () => {
    let launched = 0;
    try {
      startClientGoneDetectionProbe(
        { ...process.env, CLAUDISH_CLIENT_GONE_PROBE: "0" },
        async () => {
          launched += 1;
          return "detected";
        }
      );
      // Synchronous by construction: the disabled branch returns before any
      // socket exists. The count reads "launched no probe" directly.
      expect(getClientGoneDetection()).toBe("disabled");
      expect(launched).toBe(0);
    } finally {
      setClientGoneDetectionForTests("pending");
    }
  });

  test("a round trip given NO time to observe the departure is published `undetected` — the probe end to end, a measured no", async () => {
    // timeoutMs 0: the handler's own timer reports "not seen" before the client
    // ever leaves (50 ms later). This is the ONLY way to produce the verdict on
    // a runtime that does detect — so the branch is pinned here rather than
    // trusted.
    expect(await probeClientGoneDetection(0)).toBe("undetected");
  }, 20000);

  test("a runtime that detects says nothing at boot — the boot line is reserved for a missing capability", async () => {
    // The fleet's verification is one grep per container: a line on every boot
    // of a healthy runtime would bury the one that matters. This one runs the
    // REAL probe; it holds only where the runtime detects.
    const real = await bootOn(probeClientGoneDetection);
    expect(real.verdict).toBe("detected");
    expect(real.lines).toHaveLength(0);
  }, 20000);

  test("`/health` publishes `clientGoneDetect`: the verdict the boot probe measured, on this runtime", async () => {
    // Holds on a runtime that answers "undetected" and on one that answers
    // "detected". What it pins is the PUBLICATION: the field is there, it
    // settles off "pending", and it says what the probe measured.
    let proxy: ProxyServer | undefined;
    try {
      setClientGoneDetectionForTests("pending");
      const measured = await probeClientGoneDetection(2000);
      setClientGoneDetectionForTests("pending");
      proxy = await createProxyServer(0, undefined, undefined, false, undefined, undefined, {
        callerAuth: "network",
        quiet: true,
      });
      let field: string | undefined;
      const settleUntil = Date.now() + 8000;
      while (field !== "detected" && field !== "undetected" && Date.now() < settleUntil) {
        const res = await fetch(`http://127.0.0.1:${proxy.port}/health`);
        field = ((await res.json()) as { clientGoneDetect?: string }).clientGoneDetect;
        if (field !== "detected" && field !== "undetected") await sleepMs(100);
      }
      expect(["detected", "undetected"]).toContain(field!);
      expect(field).toBe(measured);
    } finally {
      setClientGoneDetectionForTests("pending");
      await proxy?.shutdown();
    }
  }, 30000);

  test("the probe listens through Bun.serve, never @hono/node-server (#641 R3a)", async () => {
    // Main's probe uses @hono/node-server, whose serve() swaps the global
    // Request/Response: on the v14 stack the proxy then answers "Welcome to
    // Bun!" to everything (measured, bun 1.3.13 win32). The probe must measure
    // the adapter the proxy serves on, and touch no globals doing it.
    const src = await Bun.file(new URL("./fork/client-gone-detect.ts", import.meta.url)).text();
    expect(src).not.toContain('from "@hono/node-server"'); // the import, not the comments
    // Spelled in two pieces: the serve-hostname pin scans every source for
    // the call text, and this assertion string is not a call.
    expect(src).toContain(`${"Bun."}serve({`);
    const realResponse = globalThis.Response;
    const realRequest = globalThis.Request;
    let swapped: boolean;
    try {
      await probeClientGoneDetection(200);
    } finally {
      // Put them back even when the probe throws: were an adapter to swap them,
      // every later test in the file would answer for it.
      swapped = globalThis.Response !== realResponse || globalThis.Request !== realRequest;
      globalThis.Response = realResponse;
      globalThis.Request = realRequest;
    }
    expect(swapped).toBe(false);
  }, 20000);

  // The boot LINE, on every verdict (#641 R3a follow-up). Of the mutants the
  // coordinator ran on #1335, one stayed green: the line never printed. Only
  // its ABSENCE was pinned above — and a detecting runtime cannot show the
  // other side. So the three branches are forced through `bootOn`.

  test("the boot line is printed for `undetected`, naming the runtime and the inert cancellation", async () => {
    const boot = await bootOn(async () => "undetected");
    expect(boot.verdict).toBe("undetected");
    expect(boot.lines).toHaveLength(1);
    expect(boot.lines[0]).toContain("[ClientGone] runtime capability undetected");
    expect(boot.lines[0]).toContain("bun < 1.4");
    expect(boot.lines[0]).toContain("bun >= 1.4");
    expect(boot.lines[0]).toContain("INERT");
  }, 20000);

  test("the boot line is printed for an unmeasured verdict, and says it is unmeasured", async () => {
    const boot = await bootOn(async () => "error:listen");
    expect(boot.verdict).toBe("error:listen");
    expect(boot.lines).toHaveLength(1);
    expect(boot.lines[0]).toContain("[ClientGone] runtime capability error:listen");
    expect(boot.lines[0]).toContain("unmeasured");
  }, 20000);

  test("the boot line is not printed for `detected`, wherever that verdict comes from", async () => {
    const boot = await bootOn(async () => "detected");
    expect(boot.verdict).toBe("detected");
    expect(boot.lines).toHaveLength(0);
  }, 20000);
});
