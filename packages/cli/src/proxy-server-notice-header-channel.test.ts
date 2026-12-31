/**
 * #1875 — route-level pin: a programmatic client on `/v1/messages` asks for
 * the header channel with `x-claudish-notice: header`.
 *
 * Port of main's f82261b5a to the v15 line (#641 lot B). Measured on the main
 * line's hub: roo-state-manager calls `/v1/messages` for its dashboard
 * condensation, a failover fired, and the in-content notice was stored in a
 * shared dashboard summary. The route no longer separates the consumer classes:
 * the notice channel is the route's DEFAULT, and this header opts a
 * `/v1/messages` request into the header channel — `x-claudish-failover-notice`
 * response header (base64 UTF-8), the content left EXACTLY the model's own,
 * streamed or not.
 *
 * Harness contract copied from proxy-server-openai-notice.test.ts (this line's):
 * the REAL route in-process (createProxyServer on a fixed loopback port), the
 * failover cascade ARMED on a fake custom endpoint, the proxy→endpoint fetch
 * intercepted through installStubFetch (never Bun.serve, #604), the
 * models-index host answered 503 by the same stub, the client→proxy leg on the
 * real network. The reference body is a DIRECT request to the same endpoint (no
 * role → no substitution, no notice) — the armed response must equal it byte
 * for byte.
 *
 * Mutation proof (AC8): drop the second argument in `noticePolicyForIngress`
 * at the `/v1/messages` call site (the policy ignores the header) and the
 * first two tests go red — content gains the in-content banner and the notice
 * header disappears. The other call site (`/v1/chat/completions`) carries the
 * same call; it is behaviour-preserving there today (the route's default
 * already IS the header channel), so no pin can tell it apart — stated, not
 * claimed.
 *
 * #1515 (lot C of the #641 port) flipped the one "not on this line" fact: a
 * WALK-served turn is announced on the header channel with NO session
 * (`walkNoticeTextForAnonymous`) — the walk record is the only licence there.
 * The armed cascade and a recovery stay silent for an anonymous streamed
 * request, pinned below as the negative control, next to the positive walk pin.
 *
 * #2004 (main's #2007, ported here by #2041): the request-side note is OPT-IN. The walk pin
 * opts in for the one thing it reads in the model's body (the walk's note);
 * its twin right after runs the same walk with the switch unset — the shape
 * production runs — and pins the header announcement there, with no note
 * reaching any upstream body.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { resetFailoverForTests, setRoleNominalResolver } from "./fork/failover.js";
import { NOTICE_HEADER, noticeFromHeaderValue } from "./handlers/shared/failover-stream-notice.js";
import { createProxyServer } from "./proxy-server.js";
import { installStubFetch } from "./test-support/stub-fetch.js";
import type { ProxyServer } from "./types.js";

// ---- harness -----------------------------------------------------------------

// #1370: one allocation per FILE — the next free pair after
// proxy-server-openai-notice.test.ts's. port-allocation.test.ts's scan is the
// authority on what is claimed, never a hand-kept neighbour list.
const PROXY_PORT = 20303;
const UPSTREAM_PORT = 20304;
const UPSTREAM_BASE = `http://127.0.0.1:${UPSTREAM_PORT}`;

// The real models-index host is answered by THIS file's stub: the request path
// asks it for an explicit target when no warm is in flight and no disk cache
// exists (the path traced in proxy-server-openai-notice.test.ts). Resolution
// falls through unchanged and no verdict below reads a warmed catalog.
const REAL_CATALOG_HOST = "us-central1-claudish-6da10.cloudfunctions.net";
const catalogUnavailable = () =>
  new Response("{}", { status: 503, headers: { "content-type": "application/json" } });

const CONFIG_DIR = join(homedir(), ".claudish");
const REAL_CONFIG_PATH = join(CONFIG_DIR, "config.json");
let configBackup: string | null = null;
let configExisted = false;

// Same hermeticism contract as proxy-server-openai-notice.test.ts: a provisioned
// machine must behave like a bare CI runner. CLAUDISH_PROXY_KEY would 401 every
// request before the route runs; provider keys would change resolution;
// CLAUDISH_CAPTURE_DIR (#175 class) would redirect capture writes mid-test.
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
  // #2004: the streaming-with-header pin opts the request-side note in; the
  // sandbox restores it (in one process a bare assignment would leak it).
  "CLAUDISH_FAILOVER_REQUEST_NOTE",
];
const savedEnv: Record<string, string | undefined> = {};

let activeProxy: ProxyServer | null = null;
let restoreFetch: (() => void) | null = null;
const realFetch = globalThis.fetch;

/** The failover step: a custom endpoint served by the intercepted fetch. */
const STEP_MODEL = "notice-ep@fake-flash";
const ROLE_MODEL = "claude-sonnet-5";
/** #1515: the walk's NOMINAL — a second custom endpoint whose every answer is
 *  HTTP 529 (the stub's overload branch), so the #299 B walk opens on it. */
const NOMINAL_MODEL = "nom-ep@fake-nom";
const NOMINAL_OVERLOAD_URL = `${UPSTREAM_BASE}/nom`;

/** What the proxy actually sent to the fake endpoint, in order. */
interface UpstreamCall {
  url: string;
  headerNames: string[];
  body: string;
}
let upstreamCalls: UpstreamCall[] = [];

function fakeUpstreamSSE(): Response {
  // The proxy always drives the upstream in streaming mode (every adapter's
  // buildPayload hardcodes stream:true), so the fake only needs the SSE shape.
  const chunk = (delta: unknown, finish_reason: string | null = null) =>
    `data: ${JSON.stringify({
      id: "chatcmpl-fake",
      object: "chat.completion.chunk",
      created: 1,
      model: "fake-flash",
      choices: [{ index: 0, delta, finish_reason }],
    })}\n\n`;
  const sse =
    chunk({ role: "assistant", content: "" }) +
    chunk({ content: "Hello from the substitute." }) +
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

beforeEach(() => {
  configExisted = existsSync(REAL_CONFIG_PATH);
  configBackup = configExisted ? readFileSync(REAL_CONFIG_PATH, "utf-8") : null;
  mkdirSync(CONFIG_DIR, { recursive: true });
  writeFileSync(
    REAL_CONFIG_PATH,
    JSON.stringify({
      customEndpoints: {
        "notice-ep": {
          kind: "simple",
          url: `${UPSTREAM_BASE}/v1`,
          format: "openai",
          apiKey: "test-key",
        },
        "nom-ep": {
          kind: "simple",
          url: `${NOMINAL_OVERLOAD_URL}/v1`,
          format: "openai",
          apiKey: "test-key",
        },
      },
    }),
    "utf-8"
  );
  for (const k of SANDBOX_ENV_KEYS) {
    savedEnv[k] = process.env[k];
    delete process.env[k];
  }
  upstreamCalls = [];
  // Intercept only the proxy→endpoint leg and the real models-index host; the
  // client→proxy leg (the leg under test) keeps the real fetch, with the
  // caller's own init so its abort signal survives the Request rebuild.
  restoreFetch = installStubFetch(async (req) => {
    if (req.url.startsWith(UPSTREAM_BASE)) {
      const body = await req.text().catch(() => "");
      const headerNames: string[] = [];
      req.headers.forEach((_value, name) => headerNames.push(name.toLowerCase()));
      upstreamCalls.push({ url: req.url, headerNames, body });
      // #1515: the walk's nominal refuses every attempt with an overload.
      if (req.url.startsWith(NOMINAL_OVERLOAD_URL)) {
        return new Response(
          JSON.stringify({ error: { type: "overloaded_error", message: "overloaded" } }),
          { status: 529, headers: { "content-type": "application/json" } }
        );
      }
      return fakeUpstreamSSE();
    }
    if (new URL(req.url).host === REAL_CATALOG_HOST) return catalogUnavailable();
    return realFetch(req, { signal: req.signal });
  });
});

afterEach(async () => {
  if (restoreFetch) {
    restoreFetch();
    restoreFetch = null;
  }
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
});

/** Spin the proxy, then arm the cascade on the fake provider. */
async function spinArmed(): Promise<void> {
  activeProxy = await createProxyServer(
    PROXY_PORT,
    undefined,
    undefined,
    false,
    undefined,
    undefined,
    { callerAuth: "network", quiet: true, skipBackgroundWarmers: true }
  );
  resetFailoverForTests({
    CLAUDISH_FAILOVER_SONNET: STEP_MODEL,
    CLAUDISH_FAILOVER_ACTIVE: "sonnet",
  });
}

/**
 * #1515: spin UNARMED with the sonnet role routed to a nominal that answers
 * 529 on every attempt (`nom-ep`), so the #299 B walk opens and the step
 * (`notice-ep`) serves the turn. The modelMap mirrors the hub wiring — the
 * ROLE keyword picks the lane (proxy-server-overload-walk-route.test.ts).
 *
 * Returns the restore of the CLAUDISH_FAILOVER_* family: this seat's shells
 * carry the real cascade env, and the walk's switches must start absent. The
 * caller restores in a `finally` — a key the walk sets would otherwise outlive
 * the test and reach the armed pins of this file.
 */
async function spinWalk(): Promise<() => void> {
  const saved: Record<string, string | undefined> = {};
  for (const key of Object.keys(process.env)) {
    if (!key.startsWith("CLAUDISH_FAILOVER_")) continue;
    saved[key] = process.env[key];
    delete process.env[key];
  }
  activeProxy = await createProxyServer(
    PROXY_PORT,
    undefined,
    undefined,
    false,
    undefined,
    { sonnet: NOMINAL_MODEL },
    { callerAuth: "network", quiet: true, skipBackgroundWarmers: true }
  );
  resetFailoverForTests({ CLAUDISH_FAILOVER_SONNET: STEP_MODEL });
  setRoleNominalResolver((role) => (role === "sonnet" ? NOMINAL_MODEL : undefined));
  return () => {
    for (const key of Object.keys(process.env)) {
      if (!key.startsWith("CLAUDISH_FAILOVER_")) continue;
      if (key in saved) process.env[key] = saved[key];
      else delete process.env[key];
    }
  };
}

/**
 * The ONLY bytes that differ between two identical responses are the generated
 * message id (`msg_<epoch-ms>_<random>`). Normalising it lets the comparison
 * stay byte-for-byte on everything else — frames, indices, model, usage.
 */
function normalizeMessageId(s: string): string {
  return s.replace(/msg_\d+_[a-z0-9]+/g, "msg_<id>");
}

async function askMessages(
  stream: boolean,
  opts: { model?: string; notice?: string; user?: string } = {}
): Promise<Response> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    connection: "close",
  };
  if (opts.notice !== undefined) headers["x-claudish-notice"] = opts.notice;
  return realFetch(`http://127.0.0.1:${PROXY_PORT}/v1/messages`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      model: opts.model ?? ROLE_MODEL,
      max_tokens: 32,
      stream,
      ...(opts.user ? { metadata: { user_id: opts.user } } : {}),
      messages: [{ role: "user", content: "say hi" }],
    }),
  });
}

// ---- the pins -------------------------------------------------------------------

describe("#1875 — /v1/messages honours `x-claudish-notice: header`", () => {
  test("streaming with the header: content is the model's own, byte for byte; the notice decodes from the header", async () => {
    await spinArmed();
    // #2004: the request-side note is OPT-IN — this pin reads it upstream.
    process.env.CLAUDISH_FAILOVER_REQUEST_NOTE = "1";

    // Reference: the same endpoint asked DIRECTLY — roleFromModelName resolves
    // null on `notice-ep@fake-flash`, so no substitution and no notice.
    const refRes = await askMessages(true, { model: STEP_MODEL, user: "sess-hdr-ref-stream" });
    expect(refRes.status).toBe(200);
    expect(refRes.headers.get(NOTICE_HEADER)).toBeNull();
    const refText = await refRes.text();

    const res = await askMessages(true, { notice: "header", user: "sess-hdr-stream-1" });
    expect(res.status).toBe(200);
    const header = res.headers.get(NOTICE_HEADER);
    expect(header).toBeTruthy();
    expect(noticeFromHeaderValue(header!)).toContain("[claudish]");

    const text = await res.text();
    expect(text).not.toContain("[claudish]");
    expect(text).toContain("Hello from the substitute.");
    // byte for byte the model's own answer (message id aside, the one volatile byte)
    expect(normalizeMessageId(text)).toBe(normalizeMessageId(refText));

    // AC4 — the composed lane never forwards the header to the provider.
    expect(upstreamCalls.length).toBe(2);
    for (const call of upstreamCalls) {
      expect(call.headerNames).not.toContain("x-claudish-notice");
    }
    // AC6 — the request-side note (#747) went to the serving model, not to the
    // client. It also tells the two upstream calls apart: the second is the
    // armed one, served by the step.
    const armedCall = upstreamCalls[1]!;
    expect(armedCall.body).toContain("[claudish] You are serving this session as");
    expect(upstreamCalls[0]!.body).not.toContain("[claudish]"); // control: the nominal carries none
  }, 30_000);

  test("stream: false with the header: the JSON message is the model's own, byte for byte; the notice decodes from the header", async () => {
    await spinArmed();

    const refRes = await askMessages(false, { model: STEP_MODEL, user: "sess-hdr-ref-json" });
    expect(refRes.status).toBe(200);
    expect(refRes.headers.get(NOTICE_HEADER)).toBeNull();
    const refText = await refRes.text();

    const res = await askMessages(false, { notice: "header", user: "sess-hdr-json-1" });
    expect(res.status).toBe(200);
    const header = res.headers.get(NOTICE_HEADER);
    expect(header).toBeTruthy();
    expect(noticeFromHeaderValue(header!)).toContain("[claudish]");

    const text = await res.text();
    expect(text).not.toContain("[claudish]");
    expect(normalizeMessageId(text)).toBe(normalizeMessageId(refText));
    const body = JSON.parse(text) as { content: Array<{ type: string; text: string }> };
    expect(body.content).toEqual([{ type: "text", text: "Hello from the substitute." }]);
  }, 30_000);

  test("without the header: unchanged — the in-content notice stays (streaming block 0 and JSON), no notice header", async () => {
    await spinArmed();

    const streamRes = await askMessages(true, { user: "sess-content-stream-1" });
    expect(streamRes.status).toBe(200);
    expect(streamRes.headers.get(NOTICE_HEADER)).toBeNull();
    const streamText = await streamRes.text();
    expect(streamText).toContain("[claudish]");
    expect(streamText).toContain("Hello from the substitute.");

    const jsonRes = await askMessages(false, { user: "sess-content-json-1" });
    expect(jsonRes.status).toBe(200);
    expect(jsonRes.headers.get(NOTICE_HEADER)).toBeNull();
    const jsonText = await jsonRes.text();
    expect(jsonText).toContain("[claudish]");
    const jsonBody = JSON.parse(jsonText) as { content: unknown };
    expect(JSON.stringify(jsonBody.content)).toContain("[claudish]");
  }, 30_000);

  test("inert values (`1`, empty): treated as absent — in-content notice, no notice header", async () => {
    await spinArmed();

    for (const [i, value] of ["1", ""].entries()) {
      const res = await askMessages(true, { notice: value, user: `sess-inert-${i}` });
      expect(res.status).toBe(200);
      expect(res.headers.get(NOTICE_HEADER)).toBeNull();
      const text = await res.text();
      expect(text).toContain("[claudish]");
      expect(text).toContain("Hello from the substitute.");
    }
  }, 30_000);

  test("no session, an ARMED cascade: STREAMED stays silent on the header channel (only a WALK is announced there, #1515 — next test); non-streaming still carries the header", async () => {
    await spinArmed();

    const refStream = await askMessages(true, { model: STEP_MODEL });
    expect(refStream.status).toBe(200);
    const refStreamText = await refStream.text();

    // Streamed, opted in, anonymous, ARMED: nothing keys a notice on this channel —
    // and the in-content banner keeps its own no-session skip, so the request
    // is not answered in content either. The licence a stream gate honours
    // without a session is a WALK record (#1515, next test); an ARMED record
    // never is.
    const streamRes = await askMessages(true, { notice: "header" });
    expect(streamRes.status).toBe(200);
    expect(streamRes.headers.get(NOTICE_HEADER)).toBeNull();
    const streamText = await streamRes.text();
    expect(streamText).not.toContain("[claudish]");
    expect(normalizeMessageId(streamText)).toBe(normalizeMessageId(refStreamText));

    // Not streamed: the collected-message notice needs no session key.
    const refJson = await askMessages(false, { model: STEP_MODEL });
    const refJsonText = await refJson.text();
    expect(refJson.headers.get(NOTICE_HEADER)).toBeNull();

    const jsonRes = await askMessages(false, { notice: "header" });
    expect(jsonRes.status).toBe(200);
    const header = jsonRes.headers.get(NOTICE_HEADER);
    expect(header).toBeTruthy();
    expect(noticeFromHeaderValue(header!)).toContain("[claudish]");
    const jsonText = await jsonRes.text();
    expect(jsonText).not.toContain("[claudish]");
    expect(normalizeMessageId(jsonText)).toBe(normalizeMessageId(refJsonText));
  }, 30_000);

  // ── #1515 (lot C of the #641 port): the walk IS the licence ──────────────────
  test("#1515 × #1875: anonymous, STREAMED, `x-claudish-notice: header` — a WALK-served turn is announced on the header; without the opt-in nothing is announced", async () => {
    const restoreFamily = await spinWalk();
    try {
      // #2004: the request-side note is OPT-IN — this pin reads the walk's
      // note in the step's upstream body, so it turns it on explicitly (the
      // sandbox restores the key after the test: SANDBOX_ENV_KEYS names it).
      process.env.CLAUDISH_FAILOVER_REQUEST_NOTE = "1";
      // Reference: the step asked DIRECTLY — no role, no walk, no notice.
      const refRes = await askMessages(true, { model: STEP_MODEL });
      expect(refRes.status).toBe(200);
      expect(refRes.headers.get(NOTICE_HEADER)).toBeNull();
      const refText = await refRes.text();

      // Streamed, opted in, anonymous, walk-served: the walk's own record is
      // the licence the stream gate honours — main's c2c3a75bc, on this line.
      const res = await askMessages(true, { notice: "header" });
      expect(res.status).toBe(200);
      const header = res.headers.get(NOTICE_HEADER);
      expect(header).toBeTruthy();
      const notice = noticeFromHeaderValue(header!);
      expect(notice).toContain(STEP_MODEL);
      expect(notice).toContain("for this request only.");
      expect(notice).toContain("(HTTP 529 on the nominal attempt).");
      // The armed form's sentence is false for a one-request walk.
      expect(notice).not.toContain("requests that follow it");
      const text = await res.text();
      expect(text).not.toContain("[claudish]");
      expect(normalizeMessageId(text)).toBe(normalizeMessageId(refText));

      // Without the opt-in the walk serves all the same and NOTHING is
      // announced: the in-content banner keeps its no-session skip — the
      // anonymous fallback lives on the header channel only.
      const plainRes = await askMessages(true, {});
      expect(plainRes.status).toBe(200);
      expect(plainRes.headers.get(NOTICE_HEADER)).toBeNull();
      const plainText = await plainRes.text();
      expect(plainText).not.toContain("[claudish]");
      expect(normalizeMessageId(plainText)).toBe(normalizeMessageId(refText));

      // Each role request paid the nominal's 529, then the step; the step's
      // request carried the #747 (b) note (the walk's own text), the nominal's
      // none, and the direct reference none.
      const overloadCalls = upstreamCalls.filter((call) =>
        call.url.startsWith(NOMINAL_OVERLOAD_URL)
      );
      expect(overloadCalls).toHaveLength(2);
      const stepCalls = upstreamCalls.filter((call) => !call.url.startsWith(NOMINAL_OVERLOAD_URL));
      expect(stepCalls).toHaveLength(3);
      expect(stepCalls[0]!.body).not.toContain("[claudish]");
      expect(stepCalls[1]!.body).toContain("for this request only.");
      expect(stepCalls[2]!.body).toContain("for this request only.");
      for (const call of overloadCalls) expect(call.body).not.toContain("[claudish]");
    } finally {
      restoreFamily();
    }
  }, 30_000);

  // ── the twin, request note at its DEFAULT (off): the shape production runs ────
  test("#1515 × #1875 (default): anonymous, STREAMED, header — the WALK is announced with CLAUDISH_FAILOVER_REQUEST_NOTE unset, and no request-side note reaches the step", async () => {
    const restoreFamily = await spinWalk();
    try {
      // #2004: the request-side note is OPT-IN; this is the shape production
      // runs. The walk's HEADER notice is not gated by that switch — only the
      // note the model receives is — so the announcement must not depend on it.
      expect(process.env.CLAUDISH_FAILOVER_REQUEST_NOTE).toBeUndefined();
      // Reference: the step asked DIRECTLY — no role, no walk, no notice.
      const refRes = await askMessages(true, { model: STEP_MODEL });
      expect(refRes.status).toBe(200);
      expect(refRes.headers.get(NOTICE_HEADER)).toBeNull();
      const refText = await refRes.text();

      const res = await askMessages(true, { notice: "header" });
      expect(res.status).toBe(200);
      const header = res.headers.get(NOTICE_HEADER);
      expect(header).toBeTruthy();
      const notice = noticeFromHeaderValue(header!);
      expect(notice).toContain(STEP_MODEL);
      expect(notice).toContain("for this request only.");
      expect(notice).toContain("(HTTP 529 on the nominal attempt).");
      expect(notice).not.toContain("requests that follow it");
      const text = await res.text();
      expect(text).not.toContain("[claudish]");
      expect(normalizeMessageId(text)).toBe(normalizeMessageId(refText));

      // Without the header, the anonymous streamed request is still silent
      // everywhere: no header, and the in-content banner keeps its no-session skip.
      const plainRes = await askMessages(true, {});
      expect(plainRes.status).toBe(200);
      expect(plainRes.headers.get(NOTICE_HEADER)).toBeNull();
      const plainText = await plainRes.text();
      expect(plainText).not.toContain("[claudish]");
      expect(normalizeMessageId(plainText)).toBe(normalizeMessageId(refText));

      // Each role request paid the nominal's 529, then the step; with the
      // switch unset the walk's note reaches NO upstream body — the default is
      // the silent one on the model's side, and the header is the only reader.
      const overloadCalls = upstreamCalls.filter((call) =>
        call.url.startsWith(NOMINAL_OVERLOAD_URL)
      );
      expect(overloadCalls).toHaveLength(2);
      const stepCalls = upstreamCalls.filter((call) => !call.url.startsWith(NOMINAL_OVERLOAD_URL));
      expect(stepCalls).toHaveLength(3);
      for (const call of [...overloadCalls, ...stepCalls]) {
        expect(call.body).not.toContain("[claudish]");
        expect(call.body).not.toContain("for this request only.");
      }
    } finally {
      restoreFamily();
    }
  }, 30_000);
});
