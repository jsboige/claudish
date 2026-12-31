/**
 * #1128 — route-level pins that the served-model header reaches the CLIENT,
 * with the exact string the capture records for the same request.
 *
 * Mirrors the proxy-server-openai-notice.test.ts harness (#229): the REAL
 * route in-process (createProxyServer on a loopback port), the proxy→endpoint
 * leg intercepted (fake upstream), the client→proxy leg on the real network —
 * the leg under test. The upstream fake serves two custom endpoints: a 402
 * wall (walk step 0) and a healthy SSE endpoint (the concrete under test).
 *
 * Pins, by AC:
 * - AC1+AC2: header present on /v1/messages AND /v1/chat/completions,
 *   streaming and JSON, value byte-equal to the capture's `model=` line on
 *   the same request — the bare id (`fake-flash`), NOT the provider-prefixed
 *   route target (`sm-ep@fake-flash`).
 * - AC1+AC2 on the NATIVE lane (review N1-N3): intercepted api.anthropic.com,
 *   Anthropic-shaped dummy credential, a `claude-opus-5` request whose #218 pin
 *   maps opus→`claude-opus-5-5` — so the header must name the POST-PIN id (≠
 *   requested) and be byte-equal to the native capture's `model=` line
 *   (`parser=native`, the same `target` string createResponseCapture records).
 * - AC4: under an armed cascade the value is the FINAL step's concrete (the
 *   402 first step never reaches the client); an unroutable request (terminal
 *   400) carries NO header — omitted, never guessed.
 * - AC5: every value asserted by exact equality with a routing-table id —
 *   nothing credential-shaped can satisfy these assertions.
 * - AC6: unchanged SSE bytes end-to-end (content + [DONE] / message_stop).
 *   The native pins assert the same on the passthrough lane (byte tap).
 *
 * Mutation proof: delete the markServedModel call sites, the route
 * withServedModelHeader wraps, the carry calls, or the native setServedModel
 * marks — each red below (the C1 transport-fallback omission guard is pinned
 * in served-model-header.test.ts).
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getConfigFileOverride, setConfigFileOverride } from "./config-override.js";
import { resetFailoverForTests } from "./fork/failover.js";
import { SERVED_MODEL_HEADER } from "./handlers/shared/served-model-header.js";
import { createProxyServer } from "./proxy-server.js";
import type { ProxyServer } from "./types.js";

// ---- harness -----------------------------------------------------------------

// Distinct range from proxy-server-routing-error.test.ts (19700+) and
// proxy-server-openai-notice.test.ts (19851/19951).
const PROXY_PORT = 19861;
const WALL_BASE = "http://127.0.0.1:19961"; // never dialed: fetch intercepted
const SERVE_BASE = "http://127.0.0.1:19962"; // never dialed: fetch intercepted

// v14 adaptation (#641 R1): this base steers the config file through the
// process seam `setConfigFileOverride` (config-override.ts) — the one
// `--config` sets — and its rule is that a test never writes the real
// ~/.claudish/config.json (scripts/guard-real-config.ts enforces it). Main's
// harness overwrote that file and restored it in afterEach; a killed run
// skipped the restore. The fixture now lives in a temp dir; the real file is
// never read or written here.
const priorOverride = getConfigFileOverride();
let scratchDir: string | null = null;

// Same hermeticism contract as proxy-server-openai-notice.test.ts: a
// provisioned machine must behave like a bare CI runner. CLAUDISH_CAPTURE_DIR
// is deleted here and set per-test (the AC2 pin needs it ON).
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
  // #1142 pins — the endpoint budget knob for the serving endpoint (`sm-ep`
  // normalizes to SM_EP); a host setting must not leak a lease into the
  // other pins, and the pins' own knob must not leak back to the host.
  "CLAUDISH_ENDPOINT_TOKEN_BUDGET_SM_EP",
  // #218 pin knobs — a host setting must not disable or re-point the pin the
  // native pins below measure (kill switch off / auto-adoption).
  "CLAUDISH_NATIVE_MODEL_PIN",
  "CLAUDISH_NATIVE_PIN_AUTO",
];
const savedEnv: Record<string, string | undefined> = {};

let activeProxy: ProxyServer | null = null;
const realFetch = globalThis.fetch;

/** The healthy endpoint's model — the bare id the parsers/capture record. */
const CONCRETE = "fake-flash";
const STEP_WALL = "sm-a@fake-a";
const STEP_SERVE = `sm-ep@${CONCRETE}`;

// ---- native lane (review N1-N3) ------------------------------------------------
// The #218 pin the native pins exercise: request `claude-opus-5`, modelMap maps
// the opus role onto `claude-opus-5-5` — a claude-* target, so the lane stays
// native AND resolveNativeModelPin rewrites payload.model (deterministic case
// of native-pin-auto.test.ts:198; map target ≠ requested, no auto-adoption).
const NATIVE_REQUESTED = "claude-opus-5";
const NATIVE_PINNED = "claude-opus-5-5";
// A literal non-secret dummy (native-handler-sse-capture.test.ts): it only has
// to satisfy the Anthropic-shape predicate so the #296 refusal does not fire.
const NATIVE_DUMMY_KEY = "sk-ant-stub-not-a-real-credential";

/** Which shape the api.anthropic.com stub answers for the next native request
 * (the interceptor cannot see the client's stream flag once the body may be
 * compressed — #909 — so the test sets the mode explicitly). */
let nativeStubMode: "sse" | "json" = "sse";
let nativeCalls = 0;

/** A complete Anthropic SSE turn — the bytes the passthrough relays verbatim. */
function nativeUpstreamSSE(): string {
  return (
    'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_native_stub","type":"message","role":"assistant","model":' +
    JSON.stringify(NATIVE_PINNED) +
    ',"content":[],"stop_reason":null,"usage":{"input_tokens":11,"output_tokens":1}}}\n\n' +
    'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n' +
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Native passthrough says hi."}}\n\n' +
    'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n' +
    'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"output_tokens":6}}\n\n' +
    'event: message_stop\ndata: {"type":"message_stop"}\n\n'
  );
}

function nativeUpstreamJSON(): Response {
  return new Response(
    JSON.stringify({
      id: "msg_native_stub",
      type: "message",
      role: "assistant",
      model: NATIVE_PINNED,
      content: [{ type: "text", text: "Native JSON says hi." }],
      stop_reason: "end_turn",
      stop_sequence: null,
      usage: { input_tokens: 11, output_tokens: 7 },
    }),
    {
      status: 200,
      headers: { "content-type": "application/json", "anthropic-version": "2023-06-01" },
    }
  );
}

function fakeUpstreamSSE(): Response {
  // The proxy always drives the upstream in streaming mode, so the fake only
  // needs the OpenAI SSE shape (custom endpoint, format openai).
  const chunk = (delta: any, finish_reason: string | null = null) =>
    `data: ${JSON.stringify({
      id: "chatcmpl-fake",
      object: "chat.completion.chunk",
      created: 1,
      model: CONCRETE,
      choices: [{ index: 0, delta, finish_reason }],
    })}\n\n`;
  const sse =
    chunk({ role: "assistant", content: "" }) +
    chunk({ content: "Hello from the concrete." }) +
    chunk({}, "stop") +
    "data: [DONE]\n\n";
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(sse));
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

function fakeUpstreamQuotaWall(): Response {
  return new Response(
    JSON.stringify({ error: { type: "insufficient_quota", message: "quota exhausted" } }),
    { status: 402, headers: { "content-type": "application/json" } }
  );
}

beforeEach(() => {
  scratchDir = mkdtempSync(join(tmpdir(), "claudish-served-model-"));
  writeFileSync(
    join(scratchDir, "config.json"),
    JSON.stringify({
      customEndpoints: {
        "sm-a": { kind: "simple", url: `${WALL_BASE}/v1`, format: "openai", apiKey: "test-key" },
        "sm-ep": { kind: "simple", url: `${SERVE_BASE}/v1`, format: "openai", apiKey: "test-key" },
      },
    }),
    "utf-8"
  );
  setConfigFileOverride(join(scratchDir!, "config.json"));
  for (const k of SANDBOX_ENV_KEYS) {
    savedEnv[k] = process.env[k];
    delete process.env[k];
  }
  nativeStubMode = "sse";
  nativeCalls = 0;
  // Intercept only the proxy→endpoint leg; the client→proxy leg (the leg under
  // test) keeps the real fetch.
  globalThis.fetch = (async (input: any, init: any) => {
    const url = typeof input === "string" ? input : String(input?.url ?? "");
    // The native lane's origin is hardcoded (native-handler.ts) — the only way
    // in is the fetch stub, same as native-handler-sse-capture.test.ts.
    if (url.startsWith("https://api.anthropic.com")) {
      nativeCalls++;
      if (nativeStubMode === "json") return nativeUpstreamJSON();
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(nativeUpstreamSSE()));
          controller.close();
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { "content-type": "text/event-stream", "anthropic-version": "2023-06-01" },
      });
    }
    if (url.startsWith(WALL_BASE)) return fakeUpstreamQuotaWall();
    if (url.startsWith(SERVE_BASE)) return fakeUpstreamSSE();
    return realFetch(input, init);
  }) as typeof fetch;
});

afterEach(async () => {
  globalThis.fetch = realFetch;
  if (activeProxy) {
    await activeProxy.shutdown();
    activeProxy = null;
  }
  // Process state: restored here, or every later reader in this process would
  // read the fixture instead of its own config.
  setConfigFileOverride(priorOverride);
  if (scratchDir) {
    try {
      rmSync(scratchDir, { recursive: true, force: true });
    } catch {}
  }
  scratchDir = null;
  for (const k of SANDBOX_ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  resetFailoverForTests();
});

async function spin(
  failoverEnv?: Record<string, string>,
  modelMap?: Record<string, string>
): Promise<void> {
  activeProxy = await createProxyServer(
    PROXY_PORT,
    undefined,
    undefined,
    false,
    undefined,
    modelMap,
    {
      callerAuth: "network",
      quiet: true,
      // The standalone proxy's contract (fork/server/standalone-proxy.ts). Without
      // the opt-in, upstream v15 signs a native Claude name this modelMap chose
      // `login-only`, and a keyless request is refused 401 before ANTHROPIC_API_KEY
      // can sign it.
      apiBillingOptIn: true,
    }
  );
  resetFailoverForTests(failoverEnv);
}

async function askMessages(
  model: string,
  stream: boolean,
  extraHeaders: Record<string, string> = {}
): Promise<Response> {
  return realFetch(`http://127.0.0.1:${PROXY_PORT}/v1/messages`, {
    method: "POST",
    headers: { "Content-Type": "application/json", connection: "close", ...extraHeaders },
    body: JSON.stringify({
      model,
      stream,
      max_tokens: 100,
      messages: [{ role: "user", content: "say hi" }],
    }),
  });
}

async function askOpenAI(model: string, stream: boolean): Promise<Response> {
  return realFetch(`http://127.0.0.1:${PROXY_PORT}/v1/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json", connection: "close" },
    body: JSON.stringify({
      model,
      stream,
      messages: [{ role: "user", content: "say hi" }],
    }),
  });
}

/** Read the capture's `model=` value for the response side of a request. */
function captureModels(dir: string): string[] {
  return readdirSync(dir)
    .filter((f) => f.startsWith("resp-"))
    .map((f) => readFileSync(join(dir, f), "utf-8"))
    .flatMap((content) =>
      // Header line shape: `# parser=openai-sse model=<id> reqN=… pid=…` — the
      // model is a single token; reqN/pid are trailing metadata, not the value.
      [...content.matchAll(/^# parser=\S+ model=(\S+)/gm)].map((m) => m[1])
    );
}

/**
 * The capture's header line — the first thing `done()` writes. A `resp-` file
 * is readable only once this line has landed (see `waitForRespFiles`).
 */
const RESP_HEADER_LANDED = /^# parser=\S+ model=\S+/m;

/** True once the capture file holds its header line; a file still being written reads false. */
function respFileLanded(dir: string, file: string): boolean {
  try {
    return RESP_HEADER_LANDED.test(readFileSync(join(dir, file), "utf-8"));
  } catch {
    return false;
  }
}

/**
 * Bounded poll for the capture's `resp-` files. `done()` schedules a
 * FIRE-AND-FORGET `writeFile` (response-capture.ts "Fire-and-forget" note),
 * so the file lands at a later tick than the response the test already
 * holds — under CI load that tick can trail the read (run 45155677831 on
 * #1178: `models.length` 0, then the teardown `rmSync` raced the write into
 * `[resp] capture write error: ENOENT`). Poll with a deadline, never a
 * fixed sleep: the green path resolves on the first pass. Shared by the
 * composed and native AC2 pins and by the teardown drain below.
 *
 * The predicate is the CONTENT, not the listing: `writeFile` creates the
 * file (O_CREAT|O_TRUNC) before the content lands, so a `resp-` file can be
 * listed while still empty — and `captureModels` reads the content. Waiting
 * for existence alone reproduced the CI signature (`Expected: > 0`,
 * `Received: 0`) under a write delayed past its open (PR #1179 review).
 */
async function waitForRespFiles(dir: string, timeoutMs = 3000): Promise<string[]> {
  const deadline = Date.now() + timeoutMs;
  let files: string[] = [];
  while (Date.now() < deadline) {
    try {
      files = readdirSync(dir).filter((f) => f.startsWith("resp-"));
    } catch {
      files = [];
    }
    if (files.length > 0 && files.every((f) => respFileLanded(dir, f))) return files;
    await new Promise((r) => setTimeout(r, 25));
  }
  return files;
}

/**
 * Teardown drain: never `rmSync` a capture dir while a fire-and-forget
 * write may still be in flight — the ENOENT half of the #1178 CI race.
 * Bounded by the same deadline; a no-op once the files have landed.
 */
async function drainCaptureDir(dir: string): Promise<void> {
  await waitForRespFiles(dir, 3000);
}

// ---- the pins -----------------------------------------------------------------

describe("#1128 — x-claudish-served-model on the wire", () => {
  test("/v1/messages streaming: header = the bare concrete, SSE bytes unchanged", async () => {
    await spin();
    const res = await askMessages(STEP_SERVE, true);

    expect(res.status).toBe(200);
    // AC2: the bare id the parser was constructed with (and the capture
    // records) — NOT the provider-prefixed route target.
    expect(res.headers.get(SERVED_MODEL_HEADER)).toBe(CONCRETE);

    const text = await res.text();
    expect(text).toContain("Hello from the concrete.");
    expect(text).toContain("message_stop");
  }, 30_000);

  test("/v1/messages non-streaming: header = the bare concrete, single JSON message", async () => {
    await spin();
    const res = await askMessages(STEP_SERVE, false);

    expect(res.status).toBe(200);
    expect(res.headers.get(SERVED_MODEL_HEADER)).toBe(CONCRETE);
    const body: any = await res.json();
    expect(body.content?.[0]?.text).toBe("Hello from the concrete.");
  }, 30_000);

  test("AC2: header is byte-equal to the capture's model= line on the SAME request", async () => {
    const capDir = mkdtempSync(join(tmpdir(), "claudish-sm-"));
    process.env.CLAUDISH_CAPTURE_DIR = capDir;
    try {
      await spin();
      const res = await askMessages(STEP_SERVE, false);
      expect(res.status).toBe(200);
      const header = res.headers.get(SERVED_MODEL_HEADER);
      const body: any = await res.json(); // consumes the collected message → capture finalized
      expect(body.content?.[0]?.text).toBe("Hello from the concrete.");

      expect(header).toBeTruthy();
      // The capture write is fire-and-forget: poll for it (bounded), the
      // same contract the native AC2 twin below already pins.
      const files = await waitForRespFiles(capDir);
      expect(files.length).toBeGreaterThan(0);
      const models = captureModels(capDir);
      expect(models.length).toBeGreaterThan(0);
      // Every response capture for this request names the same string the
      // header carries — byte-equal, no normalization.
      for (const m of models) expect(m).toBe(header!);
      expect(models).toContain(CONCRETE);
    } finally {
      delete process.env.CLAUDISH_CAPTURE_DIR;
      await drainCaptureDir(capDir);
      try {
        rmSync(capDir, { recursive: true, force: true });
      } catch {}
    }
  }, 30_000);

  test("/v1/chat/completions streaming: the header survives the translation rebuild", async () => {
    await spin();
    const res = await askOpenAI(STEP_SERVE, true);

    expect(res.status).toBe(200);
    expect(res.headers.get(SERVED_MODEL_HEADER)).toBe(CONCRETE);
    const text = await res.text();
    expect(text).toContain("Hello from the concrete.");
    expect(text).toContain("[DONE]");
  }, 30_000);

  test("/v1/chat/completions non-streaming: the header survives the translation rebuild", async () => {
    await spin();
    const res = await askOpenAI(STEP_SERVE, false);

    expect(res.status).toBe(200);
    expect(res.headers.get(SERVED_MODEL_HEADER)).toBe(CONCRETE);
    const body: any = await res.json();
    expect(body.choices[0].message.content).toBe("Hello from the concrete.");
  }, 30_000);

  test("AC4 — armed cascade: the value is the FINAL step's concrete, not the walled first step", async () => {
    await spin({
      CLAUDISH_FAILOVER_SONNET: `${STEP_WALL}>${STEP_SERVE}`,
      CLAUDISH_FAILOVER_ACTIVE: "sonnet",
    });
    const res = await askMessages("claude-sonnet-5", false);

    expect(res.status).toBe(200);
    // The 402 first step never reaches the client; the concrete that produced
    // the response is step 1's — and only that.
    expect(res.headers.get(SERVED_MODEL_HEADER)).toBe(CONCRETE);
    const body: any = await res.json();
    // Block 0 is the onset notice (inContent on /v1/messages); the model's own
    // answer rides the later blocks — assert it is there, notice and all.
    expect(JSON.stringify(body.content)).toContain("Hello from the concrete.");
  }, 30_000);

  test("#1142 — budget-leased NOMINAL attempt: the header survives withBudgetRelease", async () => {
    // The #654 lease makes handleWithCascade wrap the handler's Response
    // (withBudgetRelease rebuilds it — fresh object identity) at the
    // nominal-attempt site BEFORE the route applies the side-channel lookup.
    // Before #1142 the WeakMap entry died with the inner object and this
    // header was omitted on every budget-leased endpoint.
    process.env.CLAUDISH_ENDPOINT_TOKEN_BUDGET_SM_EP = "1000000";
    try {
      await spin();
      const res = await askMessages(STEP_SERVE, true);

      expect(res.status).toBe(200);
      expect(res.headers.get(SERVED_MODEL_HEADER)).toBe(CONCRETE);
      const text = await res.text();
      expect(text).toContain("message_stop");
    } finally {
      delete process.env.CLAUDISH_ENDPOINT_TOKEN_BUDGET_SM_EP;
    }
  }, 30_000);

  test("#1142 — budget-leased WALK step: the header survives withBudgetRelease", async () => {
    // Same seam, walk site: the cascade's serving step takes the lease and
    // the walk's return path wraps at the same withBudgetRelease call — the
    // concrete of the step that ACTUALLY served must still reach the client.
    process.env.CLAUDISH_ENDPOINT_TOKEN_BUDGET_SM_EP = "1000000";
    try {
      await spin({
        CLAUDISH_FAILOVER_SONNET: `${STEP_WALL}>${STEP_SERVE}`,
        CLAUDISH_FAILOVER_ACTIVE: "sonnet",
      });
      const res = await askMessages("claude-sonnet-5", false);

      expect(res.status).toBe(200);
      expect(res.headers.get(SERVED_MODEL_HEADER)).toBe(CONCRETE);
      const body: any = await res.json();
      expect(JSON.stringify(body.content)).toContain("Hello from the concrete.");
    } finally {
      delete process.env.CLAUDISH_ENDPOINT_TOKEN_BUDGET_SM_EP;
    }
  }, 30_000);

  // v14 adaptation (#641 R1): on this base an unknown BARE name is refused by
  // the data-driven route itself (`providers/routing-rules.ts` — "NO CATALOG
  // MEANS LOCAL ONLY": with no catalog and no user rule the name cannot be
  // routed), with a labelled 400, BEFORE the native lane is consulted. Main's
  // base answers 403 here (the #296 native refusal). The pin's subject is the
  // same either way: a refusal that served NO model carries no served-model
  // header — omitted, never guessed.
  test("AC4 — a refusal that served no model: NO header (omitted, never guessed)", async () => {
    await spin();
    const res = await askMessages("no-such-model-anywhere", false);

    expect(res.status).toBe(400); // this base's own routing refusal
    expect(res.headers.get(SERVED_MODEL_HEADER)).toBeNull();
  }, 30_000);
});

describe("#1128 — native lane: the POST-PIN concrete (review N1-N3)", () => {
  // The #218 pin needs the role map IN the server (a createProxyServer arg,
  // never config.json): request `claude-opus-5`, modelMap opus→`claude-opus-5-5`.
  const NATIVE_SPIN = () => spin(undefined, { opus: NATIVE_PINNED });

  test("streaming: header = the post-pin id (≠ the requested one), passthrough bytes intact", async () => {
    await NATIVE_SPIN();
    const res = await askMessages(NATIVE_REQUESTED, true, { "x-api-key": NATIVE_DUMMY_KEY });

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    // One upstream call, at the hardcoded origin — and the header names the
    // version that ANSWERED (post-#218-pin), not the one asked for.
    expect(nativeCalls).toBe(1);
    expect(res.headers.get(SERVED_MODEL_HEADER)).toBe(NATIVE_PINNED);
    expect(NATIVE_PINNED).not.toBe(NATIVE_REQUESTED); // the pin is real, not vacuous

    const text = await res.text();
    expect(text).toContain("Native passthrough says hi.");
    expect(text).toContain("message_stop");
  }, 30_000);

  test("non-streaming: header = the post-pin id on the JSON shape too", async () => {
    nativeStubMode = "json";
    await NATIVE_SPIN();
    const res = await askMessages(NATIVE_REQUESTED, false, { "x-api-key": NATIVE_DUMMY_KEY });

    expect(res.status).toBe(200);
    expect(res.headers.get(SERVED_MODEL_HEADER)).toBe(NATIVE_PINNED);
    const body: any = await res.json();
    expect(body.content?.[0]?.text).toBe("Native JSON says hi.");
  }, 30_000);

  test("AC2 native: header byte-equal to the native capture's model= line on the SAME request", async () => {
    const capDir = mkdtempSync(join(tmpdir(), "claudish-sm-native-"));
    process.env.CLAUDISH_CAPTURE_DIR = capDir;
    try {
      await NATIVE_SPIN();
      const res = await askMessages(NATIVE_REQUESTED, true, { "x-api-key": NATIVE_DUMMY_KEY });
      expect(res.status).toBe(200);
      const header = res.headers.get(SERVED_MODEL_HEADER);
      const text = await res.text(); // drain the passthrough → the capture finalizes
      expect(text).toContain("message_stop");

      expect(header).toBe(NATIVE_PINNED);
      // The capture finalizes asynchronously once the pump drains; poll for it
      // (bounded), same contract as native-handler-sse-capture.test.ts —
      // factored into waitForRespFiles, shared with the composed AC2 twin.
      const files = await waitForRespFiles(capDir);
      expect(files.length).toBeGreaterThan(0);
      // Every native capture names the same string the header carries — and it
      // is the capture's OWN label (`-native-<model>.sse`) that proves it is
      // the pinned id, the same `target` createResponseCapture records.
      const models = captureModels(capDir);
      expect(models.length).toBeGreaterThan(0);
      for (const m of models) expect(m).toBe(header!);
      expect(files[0]).toContain(`-native-${NATIVE_PINNED}.sse`);
    } finally {
      delete process.env.CLAUDISH_CAPTURE_DIR;
      await drainCaptureDir(capDir);
      try {
        rmSync(capDir, { recursive: true, force: true });
      } catch {}
    }
  }, 30_000);
});
