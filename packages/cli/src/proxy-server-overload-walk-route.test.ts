/**
 * #299-B — the one-shot overload walk, ported to `replatform/v14`.
 *
 * The defect it removes: a transient 529 (or a 429/503 whose body names an
 * overload, or the proxy's own 400 `connection_error` synthesis) on the
 * NOMINAL is a PROVIDER saying "unreachable / overloaded" — not the role's
 * plan being walled. Measured 2026-10-02 on the hub: 30 % of MiniMax attempts
 * failed so, and the client retried a dozen times against the same overloaded
 * provider before dropping the turn. The walk tries the FIRST SERVABLE
 * cascade step ONCE, for this request only, and writes NO failure state — no
 * arm, no step mark, no bucket wall, no dwell pin — so the moment the overload
 * lifts the next request re-probes the nominal instead of riding a cascade the
 * role was never exiled to.
 *
 * Harness: same contract as proxy-server-serving-note-route.test.ts — the REAL
 * proxy runs on an ephemeral port, the fake endpoints register through the
 * proxy's own entry point (no config file is written), and the outbound legs
 * are answered by a stubbed fetch. The instrument is the per-endpoint CALL
 * COUNT plus the state predicates: "the walk wrote nothing" is measured by
 * REQUEST 2 still trying (nominal, then the SAME first servable step) rather
 * than by the absence of a log line.
 *
 * v14 shape: no `forceTarget` seam exists on this base — `getHandlerForRequest`
 * is single-arg and the loop swaps the step in itself, so the walk serves its
 * concrete through the same construction path a step attempt uses.
 *
 * The #261 closure plane (review of #2008): a step the operator closed with a
 * future config `_RESET` is closed in the step's `resetAt`, and that plane is
 * read ONLY through `stepTtlBinds(role, fail, step)` — the step is an optional
 * param, so dropping it compiles and the closure goes inert. The walk reads
 * it at two places: its own loop in `resolveTransientStep` (W13, main's
 * title; W42 reads it through the notice), and the armed resolver's loop,
 * reached through a `role:` step (W13b). Measured on `2f229d68a` before these
 * two pins: the second read's closure plane could be removed with 0 of 178
 * tests red.
 */

import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import net from "node:net";
import {
  armFailover,
  earliestWalledReprobeAt,
  isBucketWalled,
  isFailoverActive,
  markStepFailed,
  providerBucketOf,
  resetFailoverForTests,
  resetStepSuccess,
  resolveTransientStep,
  setRoleNominalBucketResolver,
  setRoleNominalResolver,
} from "./fork/failover.js";
import {
  isConnectionWalkClass,
  isOverloadWalkClass,
  isTransientOverload,
  patientRungsWithin,
  setPatientBackoffTimingsForTests,
} from "./handlers/composed-handler.js";
import {
  clearEndpointTokenBudgets,
  estimateBudgetTokens,
} from "./handlers/shared/endpoint-token-budget.js";
import type { ClaudishProfileConfig } from "./profile-config.js";
import { ensureEndpointsRegistered } from "./providers/endpoint-registration.js";
import { createProxyServer } from "./proxy-server.js";
import type { ProxyServer } from "./types.js";

const realFetch = globalThis.fetch.bind(globalThis);
const realConsoleLog = console.log.bind(console);
const realStderrWrite = (process.stderr as any).write.bind(process.stderr);

/** #769 pins read the marker lines; the call counts alone cannot tell a SKIP
 *  from a step that was never resolved. #1209 (2/2) adds `[ClientGone]`: the
 *  marked answer's own line is the countable proof that the terminal answer
 *  came from the handler's cancellation site and not from a provider. */
const CAPTURED_MARKERS = [
  "[Failover]",
  "[EndpointBudget]",
  "[MediaCap]",
  "[ClientGone]",
  // #1477 — the 1302 patience's lines (`patient retry n/N`, `bounded patience
  // exhausted — deadline …`): the request-scoped marks carry the fact to the
  // walk site, the log lines are the countable proof of what the handler did.
  "[Overload]",
];
let failoverLog: string[] = [];

let calls: Record<string, number> = {};
/** Per-endpoint HTTP status override. Absent ⇒ 200 healthy SSE. */
let endpointStatus: Record<string, number> = {};
/** #1477 pins: per-endpoint answer SEQUENCE (same keys as `endpointStatus`,
 *  e.g. 1302) — each call shifts the next key into `endpointStatus` for that
 *  endpoint (200 clears the override). Exhausted ⇒ `endpointStatus` stands. */
let statusSequence: Record<string, number[]> = {};
/** Per-endpoint artificial latency, for the walk-budget pin. */
let endpointDelayMs: Record<string, number> = {};
/** W33 (#628): when set to a bucket, the next `tr` hit walls it BEFORE
 *  answering — a concurrent request changing the delegation owner mid-attempt. */
let wallOnTrHit: string | null = null;
/** #1209 (2/2) W23: when set to an endpoint name, that endpoint benches sonnet
 *  step 0 BEFORE answering — the state the walk's own success path clears via
 *  `resetStepSuccess`. A DEPARTED answer must leave it benched; a LIVE one must
 *  clear it. */
let benchOnHit: string | null = null;
/** #654 B3/B4/B5: the FIRST call to this endpoint is HELD until the test
 *  resolves it — the holder's lease stays in flight while another request is
 *  evaluated against the same Σ. */
let holdFirstHit: string | null = null;
let heldResolve: ((r: Response) => void) | null = null;
/** #654 B pins: per-endpoint SSE text — the client-visible proof of WHO
 *  served (absent ⇒ the shared greeting). */
let endpointText: Record<string, string> = {};
/** #654 B1-B5: answer 402s in the PLAIN `{detail}` shape (role-failover's
 * `quotaWall`) instead of `errorBodyFor(402)`. The OpenAI-shaped body makes
 * the handler re-envelope the wall as a 400 `invalid_request_error` — the
 * structured `insufficient_quota` type never survives to the loop, and the
 * arm never fires. The plain shape surfaces as a raw 402, which
 * `isQuotaExhaustion` takes on STATUS alone. */
let plainWall402 = false;
/** #575 (row 7a): when set to an endpoint name, that endpoint answers the
 *  engine's verbatim per-prompt image-cap 400 (fixture body) instead of
 *  `errorBodyFor` — the handler-side `media` skip emitter classifies it. */
let mediaCapOn: string | null = null;
/** #681→walk pin (W46): when set to an endpoint name, that endpoint answers the
 *  structured size refusal `isContextOverflowError` classifies — the ONE shape
 *  that opens the #431 context-skip and its sonnet re-route. */
let contextOverflowOn: string | null = null;

/** #1209 (2/2) W22/W23: per-endpoint HOLD until the test releases it — the
 *  upstream is "still generating" while the client leaves. The release resolves
 *  the pending fetch with the endpoint's CURRENT status answer. Kept separate
 *  from #654's `holdFirstHit`, which parks the request and never answers it. */
let endpointHang: Record<string, boolean> = {};
const hangReleases = new Map<string, () => void>();
/** #1515: the raw upstream request body, per endpoint — the #747 (b)
 *  request-side serving note is read off it (which attempt carried one, and
 *  how many). */
let upstreamBody: Record<string, string[]> = {};
/** The prefix of every serving note/banner (`failover.ts`). */
const SERVING_NOTE_PREFIX = "[claudish] You are serving this session as";
const noteCount = (raw: string): number => raw.split(SERVING_NOTE_PREFIX).length - 1;
/** The block-0 text of a streamed `/v1/messages` answer — where a banner rides. */
function bannerOf(sse: string): string {
  let out = "";
  for (const line of sse.split("\n")) {
    if (!line.startsWith("data: ")) continue;
    let ev: any;
    try {
      ev = JSON.parse(line.slice(6));
    } catch {
      continue;
    }
    if (ev?.type === "content_block_delta" && ev.index === 0 && ev.delta?.type === "text_delta")
      out += ev.delta.text;
  }
  return out;
}
/** #575 — the engine's per-prompt image cap, verbatim from
 * `test-fixtures/upstream-errors/vllm-image-cap-400.json` (10 hits, 12–20/10). */
function vllmImageCap400(): Response {
  return new Response(
    JSON.stringify({
      error: {
        message: "At most 4 image(s) may be provided in one prompt. (parameter=image)",
        type: "BadRequestError",
        param: "image",
        code: 400,
      },
    }),
    { status: 400, headers: { "content-type": "application/json" } }
  );
}

/** The z.ai request-concurrency refusal on the wire (#679/#781): HTTP 429,
 *  `error.code 1302` in the body. ComposedHandler classifies the BODY and the
 *  re-enveloped response reaches the cascade carrying the busy;code=1302
 *  annotation — the walk opens through isConcurrencyRefusalWalk, exactly the
 *  hub-measured shape of #1124. Stub key: endpointStatus[ep] = 1302. */
function concurrencyRefusal429(): Response {
  return new Response(
    JSON.stringify({ error: { code: "1302", message: "Rate limit reached for requests" } }),
    { status: 429, headers: { "content-type": "application/json", "retry-after": "1" } }
  );
}

/** #1883 — Kimi Coding's 5-hour wall, verbatim: HTTP 403, a window, no date.
 *  Stub key: endpointStatus[ep] = 4035. */
function kimiFiveHour403(): Response {
  return new Response(
    JSON.stringify({
      error: {
        type: "invalid_request_error",
        message:
          "You've reached your 5-hour usage limit. Your quota will reset when the current 5-hour window ends. To continue now, purchase extra usage or upgrade your plan",
      },
    }),
    { status: 403, headers: { "content-type": "application/json" } }
  );
}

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
  // #1477 — the 1302 patience's two knobs (read per request).
  "CLAUDISH_FAILOVER_1302_PATIENCE",
  "CLAUDISH_FAILOVER_1302_PATIENCE_MS",
  "CLAUDISH_FAILOVER_1302_WALK",
];
/** Plus a FULL CLAUDISH_FAILOVER_* wipe: this seat's interactive shells carry
 *  the real cascade env, and the switches under test must start absent. */
let sandboxedFailoverKeys: string[] = [];
let savedFailoverEnv: Record<string, string | undefined> = {};
const savedEnv: Record<string, string | undefined> = {};

let activeProxy: ProxyServer | null = null;

function healthySSE(text = "Hello from the cascade."): Response {
  const chunk = (delta: any, finish_reason: string | null = null) =>
    `data: ${JSON.stringify({
      id: "chatcmpl-fake",
      object: "chat.completion.chunk",
      created: 1,
      model: "fake-c",
      choices: [{ index: 0, delta, finish_reason }],
    })}\n\n`;
  const sse =
    chunk({ role: "assistant", content: "" }) +
    chunk({ content: text }) +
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

/** The error shapes the walk answers to (and the ones it must NOT). */
function errorBodyFor(status: number): string {
  if (status === 529)
    return JSON.stringify({ error: { type: "overloaded_error", message: "overloaded" } });
  if (status === 503)
    return JSON.stringify({ error: { type: "overloaded_error", message: "service unavailable" } });
  if (status === 400)
    return JSON.stringify({
      type: "error",
      error: { type: "connection_error", message: "connect ECONNREFUSED" },
    });
  if (status === 429)
    return JSON.stringify({
      error: { type: "rate_limit_error", message: "Too many requests — slow down" },
    });
  // W31 (#598): a plan wall — STATE the resolver owns, never a transport event.
  if (status === 402)
    return JSON.stringify({
      error: { type: "insufficient_quota", message: "You exceeded your current quota" },
    });
  return JSON.stringify({ error: { type: "internal_error", message: "boom" } });
}

/** The #681 size refusal `isContextOverflowError` classifies: structured code
 *  first (same fixture as `proxy-server-role-failover-route.test.ts`). */
function contextLengthExceeded(): Response {
  return new Response(
    JSON.stringify({
      error: {
        message: "This model's maximum context length is 8192 tokens.",
        type: "invalid_request_error",
        code: "context_length_exceeded",
      },
    }),
    { status: 400, headers: { "content-type": "application/json" } }
  );
}

const SONNET_NOMINAL = "nm-ep@fake-nm";
/** W46 only: the opus lane's mapped nominal — never called (opus is ARMED, so
 *  the request starts on its cascade); it only gives the role a non-native
 *  bucket so the keyless request is not the native exclusion. */
const OPUS_NOMINAL = "op-ep@fake-op";
const bucketOfNominal = () => providerBucketOf(SONNET_NOMINAL);

/** sonnet: nominal nm → two steps s0, s1. NOT armed by default — the walk is
 *  precisely the path that serves a substitute without arming the role. */
const CASCADE_ENV = {
  CLAUDISH_FAILOVER_SONNET: "s0-ep@fake-s0>s1-ep@fake-s1",
  CLAUDISH_FAILOVER_SONNET_LABEL: "S0 Fake",
  CLAUDISH_FAILOVER_SONNET_DIRECTION: "degraded",
  CLAUDISH_FAILOVER_AUTO: "1",
  CLAUDISH_FAILOVER_ARM_AFTER: "1",
} as Record<string, string>;

/** Re-init the module with the cascade env and re-inject the nominal resolver
 *  (resetFailoverForTests clears it; the proxy injected its own at startup). */
function armCascade(): void {
  resetFailoverForTests({ ...CASCADE_ENV });
  setRoleNominalResolver((r) => (r === "sonnet" ? SONNET_NOMINAL : undefined));
}

/** #769: re-init with an ARBITRARY cascade env (the unroutable pins need the
 *  steps to name a provider with no credential in the sandbox). */
function resetWalk(env: Record<string, string>): void {
  resetFailoverForTests({ CLAUDISH_FAILOVER_AUTO: "1", CLAUDISH_FAILOVER_ARM_AFTER: "1", ...env });
  setRoleNominalResolver((r) => (r === "sonnet" ? SONNET_NOMINAL : undefined));
}

async function postMessage(
  opts: {
    model?: string;
    headers?: Record<string, string>;
    /** #654: rides `metadata.user_id` — the budget signature keys on it. */
    session?: string;
    content?: string;
    /** #575: an explicit content-blocks array (image blocks for the cap pins). */
    contentBlocks?: unknown[];
    /** #1209 (2/2): the CLIENT's own abort — a departing caller. The fetch
     *  rejects; the pin reads what the route booked on the marked answer. */
    signal?: AbortSignal;
  } = {}
): Promise<Response> {
  return realFetch(`${activeProxy!.url}/v1/messages`, {
    method: "POST",
    signal: opts.signal,
    headers: {
      "Content-Type": "application/json",
      "anthropic-version": "2023-06-01",
      ...(opts.headers ?? {}),
    },
    body: JSON.stringify({
      model: opts.model ?? "claude-sonnet-5",
      max_tokens: 64,
      stream: false,
      ...(opts.session ? { metadata: { user_id: opts.session } } : {}),
      messages: [
        {
          role: "user",
          content: opts.contentBlocks ?? opts.content ?? "say hi",
        },
      ],
    }),
  });
}

/** #1515: the OpenAI-compatible ingress — the notice rides the response
 *  header there (#229), never the content. v15 harness: the ephemeral port
 *  comes off `activeProxy.url`. */
async function postChat(model: string, stream = false): Promise<Response> {
  return realFetch(`${activeProxy!.url}/v1/chat/completions`, {
    method: "POST",
    headers: { connection: "close", "Content-Type": "application/json" },
    body: JSON.stringify({
      model,
      max_tokens: 64,
      stream,
      messages: [{ role: "user", content: "say hi" }],
    }),
  });
}

/** #1515: a STREAMING `/v1/messages` turn of a named session — the banner
 *  (block 0) path, which needs a session key to dedup per step. */
async function postMessageStream(model: string, sessionId: string): Promise<Response> {
  return realFetch(`${activeProxy!.url}/v1/messages`, {
    method: "POST",
    headers: {
      connection: "close",
      "Content-Type": "application/json",
      "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify({
      model,
      max_tokens: 64,
      stream: true,
      metadata: { user_id: JSON.stringify({ session_id: sessionId }) },
      messages: [{ role: "user", content: "say hi" }],
    }),
  });
}

/** Register the fake providers through the SAME entry point the proxy uses,
 *  with an explicit config: no file is written, so a crashed run cannot leave
 *  a machine's real `~/.claudish/config.json` overwritten. */
function registerFakeEndpoints(): void {
  const ep = (name: string) => ({
    kind: "simple",
    url: `http://fake.invalid/${name}/v1`,
    format: "openai",
    apiKey: "test-key",
  });
  ensureEndpointsRegistered({
    config: {
      version: "1.0.0",
      defaultProfile: "default",
      profiles: {},
      customEndpoints: {
        "nm-ep": ep("nm"),
        "s0-ep": ep("s0"),
        "s1-ep": ep("s1"),
        "t2-ep": ep("t2"),
        "tr-ep": ep("tr"),
        "op-ep": ep("op"),
        "q0-ep": ep("q0"),
        "q1-ep": ep("q1"),
      },
    } as unknown as ClaudishProfileConfig,
    force: true,
  });
}

beforeEach(() => {
  calls = { nm: 0, s0: 0, s1: 0, t2: 0, tr: 0, native: 0 };
  endpointStatus = { nm: 529, native: 529 };
  statusSequence = {};
  endpointDelayMs = {};
  wallOnTrHit = null;
  benchOnHit = null;
  holdFirstHit = null;
  heldResolve = null;
  endpointText = {};
  plainWall402 = false;
  mediaCapOn = null;
  contextOverflowOn = null;
  endpointHang = {};
  hangReleases.clear();
  upstreamBody = {};
  // #654: the endpoint-budget family is per-endpoint-named, so it cannot sit
  // in SANDBOX_ENV_KEYS — sweep the whole family AND the module's global lease
  // registry; a leaked holder lease would phantom-Σ every later pin.
  for (const k of Object.keys(process.env)) {
    if (k.startsWith("CLAUDISH_ENDPOINT_")) delete process.env[k];
  }
  clearEndpointTokenBudgets();
  failoverLog = [];
  (process.stderr as any).write = ((chunk: any, ...rest: any[]) => {
    const text = typeof chunk === "string" ? chunk : String(chunk);
    for (const line of text.split("\n")) {
      if (CAPTURED_MARKERS.some((marker) => line.includes(marker))) failoverLog.push(line);
    }
    return realStderrWrite(chunk, ...rest);
  }) as any;
  console.log = ((...args: any[]) => {
    const text = args.map((a) => (typeof a === "string" ? a : String(a))).join(" ");
    for (const line of text.split("\n")) {
      if (CAPTURED_MARKERS.some((marker) => line.includes(marker))) failoverLog.push(line);
    }
    // Re-emit so a failing run still shows the proxy's operator markers.
    realConsoleLog(...args);
  }) as any;
  registerFakeEndpoints();
  for (const k of SANDBOX_ENV_KEYS) {
    savedEnv[k] = process.env[k];
    delete process.env[k];
  }
  sandboxedFailoverKeys = Object.keys(process.env).filter((k) =>
    k.startsWith("CLAUDISH_FAILOVER_")
  );
  savedFailoverEnv = {};
  for (const k of sandboxedFailoverKeys) {
    savedFailoverEnv[k] = process.env[k];
    delete process.env[k];
  }
  // #2004: the request-side serving note is OPT-IN. W40-W44 pin what the
  // walk's substitute reads on the request side, so the file turns it on
  // explicitly; W45 keeps the "0" spelling, and the DEFAULT (off) is pinned in
  // proxy-server-serving-note-route.test.ts.
  process.env.CLAUDISH_FAILOVER_REQUEST_NOTE = "1";
  globalThis.fetch = (async (input: any, init?: any) => {
    // Request / URL instances reach here too (the native lane builds a
    // Request); reading only `input.url` would silently fall through to the
    // catch-all 200 and make a native 529 look like a healthy answer.
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : String(input?.url ?? "");
    let which: string;
    if (url.startsWith("http://fake.invalid/")) {
      which = url.slice("http://fake.invalid/".length, "http://fake.invalid/".length + 2);
    } else if (url.includes("api.anthropic.com")) {
      which = "native";
    } else {
      // Background warmers (pricing / catalog / recommended) and anything else.
      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
    }
    calls[which] = (calls[which] ?? 0) + 1;
    // #1477 pins: a scripted answer SEQUENCE for this endpoint (e.g. nm: 1302
    // then 200) — shifted into `endpointStatus` before the status is read.
    const seq = statusSequence[which];
    if (seq && seq.length > 0) {
      const next = seq.shift()!;
      if (next === 200) delete endpointStatus[which];
      else endpointStatus[which] = next;
    }
    if (!upstreamBody[which]) upstreamBody[which] = [];
    const bodies = upstreamBody[which];
    bodies.push(typeof init?.body === "string" ? init.body : String(init?.body ?? ""));
    // W33 (#628 review): a CONCURRENT request walls the target's nominal
    // bucket while this attempt is in flight, then the attempt serves 200 —
    // the state change the delegation-owner resolution must not observe.
    if (which === "tr" && wallOnTrHit) {
      armFailover(
        "opus",
        "W33: a concurrent request walled opus's nominal DURING the attempt",
        wallOnTrHit
      );
      wallOnTrHit = null;
    }
    if (which === benchOnHit) {
      // W23 (#1209): the step is benched while its OWN attempt is in flight, so
      // the answer's bookkeeping is what decides whether it stays benched.
      benchOnHit = null;
      markStepFailed("sonnet", 0, "W23: step 0 benched during its attempt");
    }
    const delay = endpointDelayMs[which] ?? 0;
    if (delay > 0) await new Promise((r) => setTimeout(r, delay));
    // #654 B3/B4/B5: hold the FIRST call to `holdFirstHit` — the holder's
    // lease must stay in flight while a second request is evaluated.
    if (holdFirstHit && which === holdFirstHit) {
      holdFirstHit = null;
      return new Promise<Response>((resolve) => {
        heldResolve = resolve;
      });
    }
    if (endpointHang[which]) {
      // #1209 (2/2): "still generating, no headers yet" until the test releases
      // it — the only shape where a client departure lands MID-answer. The
      // wait must honour the request's own signal: a real fetch rejects on
      // abort, and a promise that never settles would park the handler (and
      // the afterEach's shutdown) for good. The signal arrives on `init` from
      // the transport, or on the Request the native lane builds.
      const signal: AbortSignal | undefined =
        init?.signal ?? (input instanceof Request ? input.signal : undefined);
      await new Promise<void>((resolve, reject) => {
        const onAbort = () => {
          hangReleases.delete(which);
          const err = new Error("The operation was aborted.");
          err.name = "AbortError";
          reject(err);
        };
        if (!signal) {
          hangReleases.set(which, resolve);
          return;
        }
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
        hangReleases.set(which, () => {
          signal.removeEventListener("abort", onAbort);
          resolve();
        });
      });
      const hungStatus = endpointStatus[which] ?? 200;
      return hungStatus === 200
        ? healthySSE(endpointText[which])
        : new Response(errorBodyFor(hungStatus), {
            status: hungStatus,
            headers: { "content-type": "application/json" },
          });
    }
    const status = endpointStatus[which] ?? 200;
    // #575: the image-cap body beats the status map — the emitter classifies
    // THIS body, and errorBodyFor(400) is a different 400 entirely.
    if (mediaCapOn === which) return vllmImageCap400();
    // #681→walk (W46): the structured size refusal beats the status map too —
    // errorBodyFor(400) is the connection_error shape, never a context skip.
    if (contextOverflowOn === which) return contextLengthExceeded();
    if (status === 402 && plainWall402) {
      return new Response(
        JSON.stringify({
          detail: "Check your subscription on https://example.invalid/subscription",
        }),
        { status: 402, headers: { "content-type": "application/json" } }
      );
    }
    if (status === 200) return healthySSE(endpointText[which]);
    // #781: `1302` is a stub-only key — the refusal is an HTTP 429 whose body
    // carries the 1302 code, never an HTTP status of its own.
    if (status === 1302) return concurrencyRefusal429();
    if (status === 4035) return kimiFiveHour403();
    return new Response(errorBodyFor(status), {
      status,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
});

afterEach(async () => {
  globalThis.fetch = realFetch;
  (process.stderr as any).write = realStderrWrite;
  console.log = realConsoleLog;
  if (activeProxy) {
    await activeProxy.shutdown();
    activeProxy = null;
  }
  for (const k of SANDBOX_ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  for (const k of sandboxedFailoverKeys) {
    const v = savedFailoverEnv[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  // A test that SETS a CLAUDISH_FAILOVER_* knob the sandbox never captured —
  // W3's OVERLOAD_WALK=0, W4/W22's WALK_BUDGET_MS — would otherwise outlive the
  // file and rewrite the walk behaviour of whatever file runs next: beforeEach
  // only knows the keys that existed when it captured them. Same family sweep
  // as the CLAUDISH_ENDPOINT_ loop below, and for the same reason.
  for (const k of Object.keys(process.env)) {
    if (k.startsWith("CLAUDISH_FAILOVER_") && !(k in savedFailoverEnv)) delete process.env[k];
  }
  // #654: same family sweep as beforeEach — a pin that crashed mid-flight
  // must not leave its knobs (or leases) to the file's later tests.
  for (const k of Object.keys(process.env)) {
    if (k.startsWith("CLAUDISH_ENDPOINT_")) delete process.env[k];
  }
  clearEndpointTokenBudgets();
  resetFailoverForTests();
});

/** Default spin: sonnet → the fake custom endpoint. The modelMap mirrors the
 *  hub wiring: the ROLE keyword picks the lane, so "claude-sonnet-5" resolves
 *  to the custom-endpoint nominal — without it the route hands the bare
 *  claude-* name to NativeHandler. W7 passes an EMPTY map plus a stub sk-ant
 *  key so the nominal IS native (the walk's own exclusion). */
async function spin(
  map: Record<string, string> | null = { sonnet: SONNET_NOMINAL },
  apiKey?: string
): Promise<void> {
  activeProxy = await createProxyServer(0, undefined, undefined, false, apiKey, map ?? {}, {
    callerAuth: "network",
    quiet: true,
  });
}

// ─── module pins ─────────────────────────────────────────────────────────────

describe("#299-B — isOverloadWalkClass pins every clause the walk answers to", () => {
  test("529 and 503 are overload", () => {
    expect(isOverloadWalkClass(529, "")).toBe(true);
    expect(isOverloadWalkClass(529, '{"error":{"type":"overloaded_error"}}')).toBe(true);
    expect(isOverloadWalkClass(503, "")).toBe(true);
    expect(isOverloadWalkClass(503, "service unavailable")).toBe(true);
  });

  test("429 counts only when the body names an overload (never a plain burst)", () => {
    expect(isOverloadWalkClass(429, "The server cluster is overloaded")).toBe(true);
    expect(isOverloadWalkClass(429, "try again later")).toBe(true);
    expect(isOverloadWalkClass(429, "concurrency limit reached")).toBe(true);
    expect(isOverloadWalkClass(429, "Too many requests — slow down")).toBe(false);
    expect(isOverloadWalkClass(429, "")).toBe(false);
  });

  test("400 counts only for the proxy's own connection_error synthesis", () => {
    expect(isOverloadWalkClass(400, '{"type":"error","error":{"type":"connection_error"}}')).toBe(
      true
    );
    expect(isConnectionWalkClass(400, '{"type":"error","error":{"type":"connection_error"}}')).toBe(
      true
    );
    expect(
      isOverloadWalkClass(400, '{"type":"error","error":{"type":"invalid_request_error"}}')
    ).toBe(false);
    expect(isOverloadWalkClass(400, "")).toBe(false);
  });

  test("502/504 are NOT the walk's class (nothing names an overload)", () => {
    expect(isOverloadWalkClass(502, "")).toBe(false);
    expect(isOverloadWalkClass(504, "")).toBe(false);
    expect(isOverloadWalkClass(500, "internal error")).toBe(false);
    expect(isTransientOverload(500, "internal error")).toBe(false);
  });
});

describe("#299-B — resolveTransientStep is read-only resolution, no last-step fallback", () => {
  test("picks the first servable step and returns its concrete", async () => {
    armCascade();
    const walk = await resolveTransientStep("sonnet");
    expect(walk?.stepIndex).toBe(0);
    expect(walk?.concrete).toBe("s0-ep@fake-s0");
  });

  test("a step in per-step backoff is skipped — the walk never re-pays a known-dead target", async () => {
    armCascade();
    markStepFailed("sonnet", 0, "HTTP 500 (test)");
    const walk = await resolveTransientStep("sonnet");
    expect(walk?.stepIndex).toBe(1);
    // …and the mark it read is the ONLY state: resolution wrote nothing new.
    const again = await resolveTransientStep("sonnet");
    expect(again?.stepIndex).toBe(1);
  });

  test("a WALLED provider bucket is skipped, and so is the NOMINAL's own bucket", async () => {
    armCascade();
    armFailover("sonnet", "test: s0 bucket walled", providerBucketOf("s0-ep@fake-s0"));
    expect(isBucketWalled(providerBucketOf("s0-ep@fake-s0"))).toBe(true);
    expect((await resolveTransientStep("sonnet"))?.stepIndex).toBe(1);
    resetFailoverForTests({ ...CASCADE_ENV });
    setRoleNominalResolver((r) => (r === "sonnet" ? SONNET_NOMINAL : undefined));
    const walk = await resolveTransientStep("sonnet", {
      nominalBucket: providerBucketOf("s0-ep@fake-s0"),
    });
    expect(walk?.stepIndex).toBe(1); // same bucket as the 529 that just refused
  });

  test("a role-step whose delegation cannot resolve is SKIPPED, never routed as a model id", async () => {
    resetFailoverForTests({ CLAUDISH_FAILOVER_SONNET: "role:haiku" });
    const walk = await resolveTransientStep("sonnet");
    expect(walk).toBeNull(); // no last-step fallback: surface the original overload
  });

  test("every step unservable ⇒ null, never the last step anyway", async () => {
    armCascade();
    markStepFailed("sonnet", 0, "HTTP 500 (test)");
    markStepFailed("sonnet", 1, "HTTP 500 (test)");
    expect(await resolveTransientStep("sonnet")).toBeNull();
  });
});

// ─── route pins ──────────────────────────────────────────────────────────────

describe("#299-B — a nominal overload walks the cascade ONCE, writing zero failure state", () => {
  // #1209 (2/2) — the marked answer is a NON-STATE, at the two `ok` consumers
  // the cascade owns. Main pins these as W22/W23 in its own walk suite; they
  // were never on this base, so the rule gets its own cases here rather than
  // renumbering W3..W21 (the issue's ledger names those ids).
  //
  // W22 shape: the NOMINAL is the recovery probe (a wall whose TTL expired),
  // the client leaves while it generates, and the handler answers the marked
  // 200. `response.ok` used to book a VERIFIED NOMINAL RECOVERY on an answer no
  // provider produced — the wall lifts, the dwell pins release, a dead nominal
  // comes back. The pin has a WITNESS: a live probe on the state the departed
  // one left must still recover.
  test("W22 (#1209): the marked nominal answer books NO recovery — the live probe on the same state still recovers", async () => {
    await spin();
    armCascade();
    // A wall whose TTL is short enough to expire inside the pin. v14's
    // armFailover takes no resetAt argument (main's #875 does) and reads no
    // role-level `_RESET` for a wall: the only clock lever on this base is
    // `Date.now`, restored in the finally below. The arm SEEDS
    // `servedUnderWall` itself, so the recovery breadcrumb is in place without
    // a request having been served under the wall.
    const realNow = Date.now;
    let clock = 1_700_000_000_000;
    Date.now = () => clock;
    try {
      expect(armFailover("sonnet", "W22: a wall that lifts by itself", bucketOfNominal())).toBe(
        true
      );
      expect(isBucketWalled(bucketOfNominal())).toBe(true);
      clock += 11 * 60 * 1000; // past the first TTL rung (10 min): the probe may run
      expect(isBucketWalled(bucketOfNominal())).toBe(false);

      // (1) the DEPARTED recovery probe: the nominal generates, the client
      // leaves at 150 ms, the attempt is cancelled, the marked 200 is answered.
      endpointHang.nm = true;
      const ac = new AbortController();
      setTimeout(() => ac.abort(), 150);
      try {
        await postMessage({ signal: ac.signal });
      } catch {
        // expected — the client-side fetch rejects on abort
      }
      await new Promise((r) => setTimeout(r, 400));
      expect(calls.nm).toBe(1); // the probe reached the nominal (the wall was down)
      expect(failoverLog.some((l) => l.includes("[ClientGone]"))).toBe(true); // the marked answer was produced
      expect(calls.s0).toBe(0); // nothing re-issued, nothing walked
      expect(failoverLog.some((l) => l.includes("RECOVERED sonnet"))).toBe(false); // ← the contract
      expect(failoverLog.some((l) => l.includes("WALK sonnet"))).toBe(false);

      // (2) the LIVE probe, on the state (1) left untouched. Without this side,
      // (1) would also pass on a route that never recovers anything.
      hangReleases.get("nm")?.();
      endpointHang.nm = false;
      endpointStatus.nm = 200;
      const live = await postMessage();
      expect(live.status).toBe(200);
      expect(calls.nm).toBe(2);
      expect(failoverLog.some((l) => l.includes("RECOVERED sonnet"))).toBe(true); // ← the witness
    } finally {
      Date.now = realNow;
    }
  }, 30_000);

  // #1209 (2/2) — the SAME non-state rule one level deeper: the marked answer
  // may be a WALK STEP's, not the nominal's. The step's success block credits
  // `resetStepSuccess(walkRole, target.stepIndex)` on the very response the
  // guard now intercepts, so the pin benches step 0 DURING its own attempt —
  // the state that block owns. A DEPARTED answer must leave it benched (the
  // next resolution moves past it); a LIVE answer must clear it.
  test("W23 (#1209): a marked WALK-step answer books NO step success — the bench it would clear stays", async () => {
    await spin();
    armCascade();
    benchOnHit = "s0";
    // The walk's ONLY servable target is still generating when the client
    // leaves: before the guard its marked 200 was credited as served.
    endpointHang.s0 = true;
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 150);
    try {
      await postMessage({ signal: ac.signal });
    } catch {
      // expected — the client-side fetch rejects on abort
    }
    await new Promise((r) => setTimeout(r, 400));
    expect(calls.nm).toBe(1); // the nominal's 529 arrived before the departure
    expect(calls.s0).toBe(1); // the walk DID fire — this pin is about its bookkeeping
    expect(calls.s1).toBe(0);
    expect(failoverLog.some((l) => l.includes("[ClientGone]"))).toBe(true);
    // ← the contract: the bench survived, so resolution moves PAST step 0
    expect((await resolveTransientStep("sonnet"))?.stepIndex).toBe(1);
    expect(isFailoverActive("sonnet")).toBe(false); // a walk writes no plan state

    // The LIVE witness on the same state: a live step-0 answer IS credited.
    // Without it this pin would pass on a route that never resets anything.
    resetStepSuccess("sonnet", 0);
    endpointHang.s0 = false;
    benchOnHit = "s0";
    const r2 = await postMessage();
    expect(r2.status).toBe(200);
    expect(calls.nm).toBe(2);
    expect(calls.s0).toBe(2); // served the live request
    expect(calls.s1).toBe(0);
    expect((await resolveTransientStep("sonnet"))?.stepIndex).toBe(0); // the live credit cleared it
    expect(isFailoverActive("sonnet")).toBe(false);
  }, 30_000);

  test("W24 (#1209): a stream:false client that has LEFT is owed no walk — zero steps called, one skip line", async () => {
    await spin();
    armCascade();
    // A raw socket is the only client that can actually close. The nominal is
    // held (no headers yet) while the client leaves, then answers its 529: the
    // cascade's walk decision is therefore taken AFTER the departure, on a
    // walk-class status. The gate is `syncClientAbortSignal(c, body)?.aborted`
    // — and the WALK skip line is the countable proof it ran.
    const port = activeProxy!.port;
    // One-shot override: hold the nominal until this test releases it.
    let releaseNominal!: () => void;
    const nominalHeld = new Promise<void>((r) => {
      releaseNominal = r;
    });
    const fileStub = globalThis.fetch;
    let arrived = false;
    globalThis.fetch = (async (input: any, init?: any) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : String(input?.url ?? "");
      if (url === "http://fake.invalid/nm/v1/chat/completions" && !arrived) {
        arrived = true;
        calls.nm += 1;
        await nominalHeld;
        return new Response(errorBodyFor(529), {
          status: 529,
          headers: { "content-type": "application/json" },
        });
      }
      return fileStub(input, init);
    }) as typeof fetch;
    try {
      const payload = JSON.stringify({
        model: "claude-sonnet-5",
        max_tokens: 16,
        stream: false,
        messages: [{ role: "user", content: "hi" }],
      });
      const sock = net.connect(port, "127.0.0.1");
      await new Promise<void>((resolve, reject) => {
        sock.once("connect", () => resolve());
        sock.once("error", reject);
      });
      sock.write(
        [
          "POST /v1/messages HTTP/1.1",
          `Host: 127.0.0.1:${port}`,
          "Content-Type: application/json",
          `Content-Length: ${Buffer.byteLength(payload)}`,
          "Connection: close",
          "",
          "",
        ].join("\r\n") + payload
      );
      // The upstream call is in flight and has produced no headers: the shape
      // where this runtime DOES abort the request signal on a client close.
      const deadline = Date.now() + 5000;
      while (!arrived && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
      expect(arrived).toBe(true);
      await new Promise<void>((r) => setTimeout(r, 150));
      sock.destroy();
      // Let the server observe the close BEFORE the nominal answers.
      await new Promise<void>((r) => setTimeout(r, 300));
      releaseNominal();
      await new Promise<void>((r) => setTimeout(r, 600));
      expect(calls.s0).toBe(0); // THE PIN: no paid walk for a client that is gone
      expect(calls.s1).toBe(0);
      expect(calls.nm).toBe(1);
      expect(isFailoverActive("sonnet")).toBe(false);
      const skipLines = failoverLog.filter((l) =>
        l.includes("[Failover] WALK sonnet skipped — stream:false client gone")
      );
      expect(skipLines.length).toBe(1);
    } finally {
      globalThis.fetch = fileStub;
    }
  }, 30_000);

  test("W25 (#1239): a liveness probe is owed no walk — zero steps called, one skip line", async () => {
    await spin();
    armCascade();
    expect(isFailoverActive("sonnet")).toBe(false);

    // The probe names itself (`x-claudish-probe: 1`). The nominal answers its
    // 529 — the walk's class — and the walk is paid recovery work for a
    // CLIENT's turn: a liveness probe gets none of it. Same rule as the
    // departure above (W24), same countable line, zero state written.
    const r = await postMessage({ headers: { "x-claudish-probe": "1" } });
    expect(r.status).not.toBe(200);
    expect(calls.nm).toBe(1);
    expect(calls.s0).toBe(0); // THE PIN: no paid walk for a probe
    expect(calls.s1).toBe(0);
    expect(isFailoverActive("sonnet")).toBe(false);
    const skipLines = failoverLog.filter((l) =>
      l.includes("[Failover] WALK sonnet skipped — liveness probe")
    );
    expect(skipLines.length).toBe(1);
    expect(skipLines[0]).toContain("(#1239)");
  }, 30_000);

  test("W1: nominal 529 → step 0 serves; no arm, no bucket wall", async () => {
    await spin();
    armCascade();
    expect(isFailoverActive("sonnet")).toBe(false);

    const r1 = await postMessage();
    expect(r1.status).toBe(200);
    expect(calls.nm).toBe(1);
    expect(calls.s0).toBe(1);
    expect(calls.s1).toBe(0);
    // A SERVED walk writes success bookkeeping, never failure state.
    expect(isFailoverActive("sonnet")).toBe(false);
    expect(isBucketWalled(providerBucketOf("s0-ep@fake-s0"))).toBe(false);
  }, 30_000);

  test("W2: the walk writes NO step mark — request 2 tries the nominal again, then the SAME step 0", async () => {
    await spin();
    armCascade();
    expect((await postMessage()).status).toBe(200);
    const r2 = await postMessage();
    expect(r2.status).toBe(200);
    // The nominal is re-probed (no arm, no dwell pin)…
    expect(calls.nm).toBe(2);
    // …and step 0 is still the FIRST servable step (a mark would have sent the
    // second walk to s1).
    expect(calls.s0).toBe(2);
    expect(calls.s1).toBe(0);
  }, 30_000);

  test("W3: kill switch CLAUDISH_FAILOVER_OVERLOAD_WALK=0 → the 529 surfaces, no walk", async () => {
    await spin();
    process.env.CLAUDISH_FAILOVER_OVERLOAD_WALK = "0"; // read per request off process.env
    armCascade();

    const r1 = await postMessage();
    expect(r1.status).not.toBe(200);
    expect(calls.nm).toBe(1);
    expect(calls.s0).toBe(0);
    expect(calls.s1).toBe(0);
  }, 30_000);

  test("W4: nominal 529 arriving PAST the walk budget → skip, original surfaces", async () => {
    await spin();
    process.env.CLAUDISH_FAILOVER_WALK_BUDGET_MS = "50";
    endpointDelayMs.nm = 120;
    armCascade();

    const r1 = await postMessage();
    expect(r1.status).not.toBe(200);
    expect(calls.s0).toBe(0);
  }, 30_000);

  test("W5: the walk step ALSO fails → the client gets the ORIGINAL overload, and nothing is marked", async () => {
    await spin();
    endpointStatus.s0 = 529;
    armCascade();

    const r1 = await postMessage();
    expect(r1.status).toBe(529); // the nominal's own shape, not the step's
    expect(calls.s0).toBe(1);
    // No mark on step 0: the next request walks there again rather than to s1.
    expect((await postMessage()).status).toBe(529);
    expect(calls.s0).toBe(2);
    expect(calls.s1).toBe(0);
    expect(isFailoverActive("sonnet")).toBe(false);
  }, 30_000);

  test("W6: a NON-overload nominal failure (500) does not walk — the user's own model failing surfaces", async () => {
    await spin();
    endpointStatus.nm = 500;
    armCascade();

    const r1 = await postMessage();
    expect(r1.status).not.toBe(200);
    expect(calls.s0).toBe(0);
    expect(calls.s1).toBe(0);
  }, 30_000);

  test("W7: a NATIVE-lane 529 does NOT walk — the client's own credential, never a silent substitution", async () => {
    await spin({}, "sk-ant-test-walk");
    resetFailoverForTests({ ...CASCADE_ENV });
    setRoleNominalResolver((r) => (r === "sonnet" ? SONNET_NOMINAL : undefined));

    const r1 = await postMessage({ headers: { "x-api-key": "sk-ant-test-walk" } });
    expect(r1.status).not.toBe(200);
    expect(calls.native).toBe(1); // the nominal WAS reached and refused
    expect(calls.s0).toBe(0); // the walk is excluded on the native lane
    expect(calls.s1).toBe(0);
  }, 30_000);

  test("W8: HTTP 400 connection_error on the nominal walks (#298 A clause)", async () => {
    await spin();
    endpointStatus.nm = 400;
    armCascade();

    const r1 = await postMessage();
    expect(r1.status).toBe(200);
    expect(calls.nm).toBe(1);
    expect(calls.s0).toBe(1);
  }, 30_000);

  test("W9: a 429 BURST (no overload wording) neither walks nor arms", async () => {
    await spin();
    endpointStatus.nm = 429; // body: "Too many requests — slow down"
    armCascade();

    const r1 = await postMessage();
    expect(r1.status).not.toBe(200);
    expect(calls.s0).toBe(0);
    expect(isFailoverActive("sonnet")).toBe(false);
  }, 30_000);

  // Review of #326 point 2 — the #261 rebase hazard: resolveTransientStep
  // called isStepTtlFailed(fails?.[i]) WITHOUT the step. The param is
  // optional so it compiles, and the #261 closure plane lives in the step's
  // resetAt, not in the failure record — a HEALTHY step closed by a future
  // config _RESET therefore read servable here while the armed resolver
  // would never select it. No rebase conflict could ever surface this; only
  // the pin can.
  //
  // Ported under main's exact title (#1911; review of #2008). This line's
  // spelling: `resetWalk` carries the cascade env itself.
  test("W13: step 0 CLOSED by a future _RESET (healthy, never failed) → the walk serves step 1 (#261 rebase)", async () => {
    await spin();
    resetWalk({ ...CASCADE_ENV, CLAUDISH_FAILOVER_SONNET_RESET: "2097-01-01T00:00:00Z" });
    const r1 = await postMessage();
    expect(r1.status).toBe(200);
    expect(await r1.text()).toContain("Hello from the cascade.");
    expect(calls.nm).toBe(1);
    expect(calls.s0).toBe(0); // closed by _RESET — never selected, failure-free or not
    expect(calls.s1).toBe(1);
    expect(isFailoverActive("sonnet")).toBe(false); // a closure is not a wall
    // The #261 startup attestation fired — proves the env date parsed (an
    // unparseable one would warn and fall back to open, and s0 would be 1).
    expect(failoverLog.some((l) => l.includes("[Failover] CLOSED sonnet[0]"))).toBe(true);
    expect(
      failoverLog.some((l) => l.includes("[Failover] WALK sonnet one-shot") && l.includes("step 1"))
    ).toBe(true);
  }, 30_000);

  // Review of #2008 — the walk's SECOND read of the closure plane. W13 covers
  // `resolveTransientStep`'s own loop; a `role:` step reaches the armed
  // resolver's loop through `resolveConcreteTarget` → `resolveRoleStep` →
  // `resolveSkippingFailed`. A step the operator closed in the TARGET cascade
  // must not become the walk's landing. Measured on `2f229d68a` without this
  // pin: removing only that read's closure plane left 0 of 178 tests red, and
  // W42 cannot see it — its steps are plain models, the delegation is never
  // entered. Cascade: sonnet = `role:opus`; opus = q0 (CLOSED by a future
  // `_RESET`) → q1. The walk lands on q1.
  test("W13b: the walk's role-step skips a step CLOSED by a future _RESET in the TARGET cascade — the delegation reads the same closure plane (#261)", async () => {
    await spin();
    resetWalk({
      CLAUDISH_FAILOVER_SONNET: "role:opus",
      CLAUDISH_FAILOVER_OPUS: "q0-ep@fake-q0>q1-ep@fake-q1",
      CLAUDISH_FAILOVER_OPUS_RESET: "2097-01-01T00:00:00Z>",
    });
    const r1 = await postMessage();
    expect(r1.status).toBe(200);
    expect(await r1.text()).toContain("Hello from the cascade.");
    expect(calls.nm).toBe(1);
    expect(calls.q0 ?? 0).toBe(0); // closed in the target cascade — never the landing
    expect(calls.q1).toBe(1);
    expect(isFailoverActive("opus")).toBe(false); // a closure arms nothing
    expect(failoverLog.some((l) => l.includes("[Failover] CLOSED opus[0]"))).toBe(true);
    expect(
      failoverLog.some(
        (l) => l.includes("[Failover] WALK sonnet one-shot") && l.includes("q1-ep@fake-q1")
      )
    ).toBe(true);
  }, 30_000);
});

// ─── #769 — an unroutable step skips FORWARD, never a terminal routing 400 ────
//
// A step naming `provider@model` whose provider has no credential on THIS host
// throws a RoutingError at handler CONSTRUCTION — before any upstream call.
// That is an IMPASSE, not an attempt failure: the step is healthy, the host
// just cannot route it. `kimi` is the vehicle because KIMI_API_KEY is in
// SANDBOX_ENV_KEYS, so the throw is guaranteed and hermetic.
describe("#769 — an unroutable cascade step advances instead of failing the turn", () => {
  // Site A — the ARMED loop (not the walk) hitting an unroutable step. The
  // skip rides the SAME request-scoped `skippedSteps` set the #431 family
  // uses: no failure mark, no wall, no arm, no pin.
  test("U1: an ARMED cascade whose step 0 is unroutable → step 1 serves, no mark", async () => {
    await spin();
    resetWalk({ CLAUDISH_FAILOVER_SONNET: "kimi@fake-kimi>s1-ep@fake-s1" });
    // Arm the NOMINAL's bucket so the loop resolves the cascade from attempt 0.
    expect(
      armFailover(
        "sonnet",
        "test: nominal walled, cascade engaged",
        providerBucketOf(SONNET_NOMINAL)
      )
    ).toBe(true);

    const r1 = await postMessage({ model: "claude-sonnet-5" });
    expect(r1.status).toBe(200);
    expect(await r1.text()).toContain("Hello from the cascade.");
    expect(calls.nm).toBe(0); // walled nominal — never probed
    expect(calls.s0 ?? 0).toBe(0); // unroutable — construction threw before any call
    expect(calls.s1).toBe(1); // the skip landed on the next step
    // The skip marker names the step, the reason and the concrete (countable).
    expect(
      failoverLog.some(
        (l) =>
          l.includes("[Failover] SKIP sonnet[0]") &&
          l.includes("reason=unroutable") &&
          l.includes("kimi@fake-kimi")
      )
    ).toBe(true);
    // No step marked failed: the last-step marker must NOT appear.
    expect(failoverLog.some((l) => l.includes("STEP-UNROUTABLE sonnet"))).toBe(false);
  }, 30_000);

  // AC 6 — the LAST step unroutable cannot skip: the cascade refuses in the
  // labelled overload form (529 + `x-claudish-step-skip: unroutable`), NOT with
  // a client-shaped routing 400. The gap is host-local, not the caller's fault.
  test("U2: LAST step unroutable → labelled 529 refusal, never a routing 400", async () => {
    await spin();
    resetWalk({ CLAUDISH_FAILOVER_SONNET: "s0-ep@fake-s0>kimi@fake-kimi" });
    expect(
      armFailover(
        "sonnet",
        "test: nominal walled, cascade engaged",
        providerBucketOf(SONNET_NOMINAL)
      )
    ).toBe(true);
    // Step 0 benched through the plane the ARMED resolver reads, so the
    // resolver hands back the LAST (unroutable) one.
    markStepFailed("sonnet", 0, "test: step 0 benched", undefined, { concrete: "s0-ep@fake-s0" });

    const r1 = await postMessage({ model: "claude-sonnet-5" });
    expect(r1.status).toBe(529); // the labelled refusal, retryable
    expect(r1.headers.get("x-claudish-step-skip")).toContain("unroutable");
    const parsed = JSON.parse(await r1.text());
    expect(parsed.error.type).toBe("overloaded_error");
    expect(parsed.error.message).toContain("has no routable step on this host");
    expect(parsed.error.message).toContain("kimi@fake-kimi");
    // The env-var hint of the underlying RoutingError reaches the operator.
    expect(parsed.error.message).toContain("KIMI_API_KEY");
    expect(calls.s0).toBe(0);
    expect(failoverLog.some((l) => l.includes("[Failover] STEP-UNROUTABLE sonnet[1]"))).toBe(true);
  }, 30_000);

  // Site B — the WALK's own construction. Before #769 the catch swallowed this
  // throw as a classless failure and the ORIGINAL 529 surfaced: a host-local
  // routing gap cost the request the whole cascade.
  test("W14: the walk target UNROUTABLE (no credential) → the walk advances and serves", async () => {
    await spin();
    resetWalk({ CLAUDISH_FAILOVER_SONNET: "kimi@fake-kimi>s1-ep@fake-s1" });
    // NOT armed: the walk is the path that serves a substitute without arming.
    const r1 = await postMessage({ model: "claude-sonnet-5" });
    expect(r1.status).toBe(200);
    expect(await r1.text()).toContain("Hello from the cascade.");
    expect(calls.nm).toBe(1); // the overloaded nominal, paid once
    expect(calls.s1).toBe(1); // the unroutable step 0 was skipped, step 1 served
    expect(
      failoverLog.some(
        (l) => l.includes("[Failover] WALK-SKIP sonnet") && l.includes("reason=unroutable")
      )
    ).toBe(true);
  }, 30_000);

  // The advance is bounded to ONE hop: a second unroutable target surfaces the
  // ORIGINAL overload (retryable 529), never a routing 400 and never an
  // unbounded scan of the cascade.
  test("W14b: BOTH walk targets unroutable → the ORIGINAL 529, no 400, no state", async () => {
    await spin();
    resetWalk({ CLAUDISH_FAILOVER_SONNET: "kimi@fake-kimi>kimi@fake-kimi2" });
    const r1 = await postMessage({ model: "claude-sonnet-5" });
    expect(r1.status).toBe(529); // the nominal's own overload, retryable
    const body = await r1.text();
    expect(body).toContain("overloaded");
    expect(body).not.toContain("could not be routed"); // no routing refusal smuggled in
    expect(calls.nm).toBe(1);
    expect(calls.s1).toBe(0); // nothing callable on either target
    expect(isFailoverActive("sonnet")).toBe(false);
  }, 30_000);

  // Review R1, ported from main's #789 (pin U3 there): an unroutable concrete
  // is never PAID, and the walk's exclusion set is built only from what a
  // request paid — so without recording the dead concrete BEFORE walking, the
  // walk re-offers the SAME dead delegation concrete (with `attempt--`) until
  // the candidate bound is hit, and the delegation's own routable steps are
  // never tried. RED when the `paidConcretes.add(concrete)` is dropped
  // (verified by mutation on this port 03/11 — the guard survived with U3 absent).
  test("U3: an unroutable DELEGATION nominal does not loop the walk — the target's own step serves (R1, #769)", async () => {
    // opus's failover-side nominal is UNROUTABLE (no kimi credential in the
    // sandbox — the resolver, not the modelMap, is what the delegation reads);
    // opus's cascade step (t2) is healthy.
    await spin();
    resetWalk({
      CLAUDISH_FAILOVER_SONNET: "role:opus>s1-ep@fake-s1",
      CLAUDISH_FAILOVER_OPUS: "t2-ep@fake-t2",
    });
    setRoleNominalResolver((r) =>
      r === "sonnet" ? SONNET_NOMINAL : r === "opus" ? "kimi@fake-kimi" : undefined
    );
    // Wall the SONNET nominal's bucket so the cascade serves from attempt 0.
    expect(
      armFailover(
        "sonnet",
        "test: nominal walled, cascade engaged",
        providerBucketOf(SONNET_NOMINAL)
      )
    ).toBe(true);

    const r1 = await postMessage({ model: "claude-sonnet-5" });
    expect(r1.status).toBe(200);
    expect(await r1.text()).toContain("Hello from the cascade.");
    expect(calls.t2 ?? 0).toBe(1); // the delegation advanced to the TARGET's step
    expect(calls.s1 ?? 0).toBe(0); // sonnet's step 1 never paid — t2 served first
    // The dead nominal is offered to the walk ZERO times (the pre-fix loop
    // logged `trying kimi@fake-kimi (opus nominal)` twice before skipping).
    expect(failoverLog.some((l) => l.includes("trying kimi@fake-kimi"))).toBe(false);
    expect(
      failoverLog.some(
        (l) =>
          l.includes("[Failover] DELEGATION-WALK sonnet[0]") &&
          l.includes("trying t2-ep@fake-t2 (opus step 0)")
      )
    ).toBe(true);
  }, 30_000);
});

// ─── #598 — a walk step that dies CONNECTION-class advances ONCE ─────────────
//
// The measured driver (2026-10-22 on main): the nominal's egress died and walk
// step 0 sat on the same dead host, so 194/194 sonnet walks re-picked step 0
// and step 1 was never tried. A transport failure writes NO state by design
// (#299 B), so `firstServable` keeps finding that same dead step servable — the
// advance is the only way out, and it must stay strictly narrower than "any
// failure": a 529/429/503 answers about CAPACITY the resolver owns.
describe("#598 — a walk step that dies connection-class advances once", () => {
  test("V1: walk step 0 dies connection-class → step 1 serves, and NOTHING is written", async () => {
    await spin();
    armCascade();
    endpointStatus.s0 = 400; // the proxy's own connection_error synthesis
    endpointStatus.s1 = 200;

    const r1 = await postMessage({ model: "claude-sonnet-5" });
    expect(r1.status).toBe(200);
    expect(await r1.text()).toContain("Hello from the cascade.");
    expect(calls.nm).toBe(1); // the overloaded nominal, paid once
    expect(calls.s0).toBe(1); // the dead step, paid once — not re-picked in turn
    expect(calls.s1).toBe(1); // the advance's single extra attempt
    expect(
      failoverLog.some(
        (l) =>
          l.includes("[Failover] WALK-ADVANCE sonnet") &&
          l.includes("connection-class") &&
          l.includes("s1-ep@fake-s1")
      )
    ).toBe(true);

    // The discriminator that needs no marker: request 2 RE-PICKS step 0. A
    // written mark would send it straight to step 1 — and a transport failure
    // says nothing about the step's plan, so there must be no mark.
    const r2 = await postMessage({ model: "claude-sonnet-5" });
    expect(r2.status).toBe(200);
    expect(calls.s0).toBe(2);
    expect(calls.s1).toBe(2);
  }, 30_000);

  test("V2: BOTH walk targets connection-class → the ORIGINAL 529, no routing 400, no state", async () => {
    await spin();
    armCascade();
    endpointStatus.s0 = 400;
    endpointStatus.s1 = 400;

    const r1 = await postMessage({ model: "claude-sonnet-5" });
    expect(r1.status).toBe(529); // the nominal's own overload, retryable
    const body = await r1.text();
    expect(body).toContain("overloaded");
    expect(body).not.toContain("could not be routed"); // no routing refusal smuggled in
    expect(calls.s0).toBe(1);
    expect(calls.s1).toBe(1); // one advance, never a scan
    expect(isFailoverActive("sonnet")).toBe(false);
  }, 30_000);

  test("V3: a walk step that dies CAPACITY-class (503) does NOT advance", async () => {
    await spin();
    armCascade();
    endpointStatus.s0 = 503; // overloaded_error wording — #299 B's own class
    endpointStatus.s1 = 200;

    const r1 = await postMessage({ model: "claude-sonnet-5" });
    expect(r1.status).toBe(529); // the original overload stands
    expect(calls.s0).toBe(1);
    expect(calls.s1).toBe(0); // stepping over capacity would re-buy what #299 B rejected
    expect(failoverLog.some((l) => l.includes("[Failover] WALK-ADVANCE sonnet"))).toBe(false);
    expect(isFailoverActive("sonnet")).toBe(false);
  }, 30_000);

  test("V4: the walk budget gates the ADVANCE — a paid attempt that would overrun is not bought", async () => {
    await spin();
    armCascade();
    process.env.CLAUDISH_FAILOVER_WALK_BUDGET_MS = "50";
    endpointStatus.s0 = 400;
    endpointStatus.s1 = 200;
    endpointDelayMs.s0 = 150; // the first attempt itself eats the budget

    const r1 = await postMessage({ model: "claude-sonnet-5" });
    expect(r1.status).toBe(529); // the original overload, not a second overrun
    expect(calls.s0).toBe(1);
    expect(calls.s1).toBe(0);
    expect(
      failoverLog.some(
        (l) => l.includes("[Failover] WALK-ADVANCE sonnet skipped") && l.includes("budget")
      )
    ).toBe(true);
  }, 30_000);

  // W31 (#628): the advance is CONNECTION-class only. A plan wall is STATE the
  // resolver owns — stepping over it would re-buy exactly what #299 B rejected.
  // Distinct from V3's 503 on purpose: capacity (503/529/429) and plan wall
  // (402) are different refusals, and the source trunk pins the 402.
  test("W31: a walk step that dies QUOTA (402 plan wall) does NOT advance", async () => {
    await spin();
    armCascade();
    // v14 adaptation (#641 R1): the PLAIN 402 shape — same reason as W35. With
    // the OpenAI-shaped body this base re-envelopes the wall as a terminal
    // 400, so the pin would measure "a 400 does not advance" instead of "a
    // plan wall does not advance".
    plainWall402 = true;
    endpointStatus.s0 = 402; // quota-shaped body: insufficient_quota
    endpointStatus.s1 = 200;

    const r1 = await postMessage({ model: "claude-sonnet-5" });
    expect(r1.status).toBe(529); // the original overload, never the step's wall
    expect(calls.nm).toBe(1);
    expect(calls.s0).toBe(1);
    expect(calls.s1).toBe(0);
    expect(isFailoverActive("sonnet")).toBe(false);
    expect(isBucketWalled(providerBucketOf(SONNET_NOMINAL))).toBe(false);
  }, 30_000);

  // W33 (#628 review, ported from main's W33 — the #331 class): the delegation
  // owner is STATE-DEPENDENT — resolveRoleStep reads the target nominal's
  // bucket wall. Resolved AFTER the round-trip, a wall moved by another request
  // during the attempt credits an owner that never served, and the success
  // clears a step record this request never paid. Shape: sonnet[0] = role:opus,
  // opus's nominal = tr, opus[0] = t2 pre-benched; the walk serves tr and
  // answers 200 while a concurrent request walls tr's bucket mid-flight.
  test("W33 (#628): a concurrent wall mid-attempt must not re-point the owner credit", async () => {
    await spin({ sonnet: SONNET_NOMINAL, opus: "tr-ep@fake-tr" });
    resetWalk({
      CLAUDISH_FAILOVER_SONNET: "role:opus>s1-ep@fake-s1",
      CLAUDISH_FAILOVER_OPUS: "t2-ep@fake-t2",
    });
    setRoleNominalResolver((r) =>
      r === "sonnet" ? SONNET_NOMINAL : r === "opus" ? "tr-ep@fake-tr" : undefined
    );
    // One bucketter on both sides: the arm below and resolveRoleStep's own
    // `nominalBucket` lookup must name the SAME key, or the concurrent wall is
    // invisible to the delegation and this pin measures nothing (#628 measured
    // it green under the mutant until this line existed).
    setRoleNominalBucketResolver((nominal) => providerBucketOf(nominal));
    markStepFailed("opus", 0, "W33: opus's step 0 benched before the walk");
    expect(earliestWalledReprobeAt("opus")).toBeDefined(); // the record this pin defends

    const bucketOfTr = providerBucketOf("tr-ep@fake-tr");
    wallOnTrHit = bucketOfTr;

    const r1 = await postMessage({ model: "claude-sonnet-5" });
    expect(r1.status).toBe(200);
    expect(await r1.text()).toContain("Hello from the cascade.");
    expect(calls.nm).toBe(1);
    expect(calls.tr).toBe(1); // the walk served opus's NOMINAL — the attempt's own concrete
    expect(calls.s1).toBe(0);
    expect(calls.t2 ?? 0).toBe(0); // the target's step was never paid
    // THE PIN: no step record was cleared by a success that did not serve it.
    expect(earliestWalledReprobeAt("opus")).toBeDefined();
    // And a success credits the owner, it never disarms a bucket (TTL owns that).
    expect(isBucketWalled(bucketOfTr)).toBe(true);
  }, 30_000);
});

// ─── #1515 — the WALK substitutes the model, and says so ─────────────────────
//
// Port of main's c2c3a75bc (lot C of the #641 port). Measured on ai-01 (06/12,
// 19:22Z, AUTONOMOUS sidecar): a client asked `glm-5.3` and got `deepseek-flash`
// back with NO notice header and no banner. The serve was the #299 B walk, which
// by contract writes no arm — so the stream-notice gate (`isFailoverActive`)
// could never fire for it. Doctrine: every substitution is announced. The walk
// records the served step with a `walk` mark, which is the one licence honoured
// while nothing is armed.
//
// Review of #1522 (po-2025) — two blocking findings, both pinned here:
//  (1) the walk gets its OWN text. The armed banner's "… are also temporarily
//      exhausted" is a claim the walk cannot make: it opens on a 529, a 400
//      connection_error or a 1302, and steps over rungs it never called (a
//      benched rung, an unroutable one). Its notice states the measured facts
//      only — who served, its rank, the status the nominal attempt ended with,
//      "for this request only" — and no instruction.
//  (2) the walk's substitute gets the #747 (b) request-side note, scoped to
//      the attempt and restored when the attempt does not serve.
//
// Titles are MAIN's, exactly (#1911): a port ledger reads a pin by its exact
// title, and the `(#1515)` tag the first port gave these ten hid them from it —
// the pins were on the branch, counted absent. This file's own W38-W40 are the
// #781/#1227 pins above — its numbering predates the port — and keep their tag.
//
// This line's own spellings, marked where they stand: main's
// `resetWalk(extra)` is `resetWalk({ ...CASCADE_ENV, ...extra })` here, its
// bare reset is `armCascade()`, and there is no `CLAUDISH_FAILOVER_1302_PATIENCE`,
// so W44's 1302 walks at once. W38c, W42b and W46 are this line's additions;
// W44's status assertion is tightened to the exact wire status (main's accepts
// any digits).
describe("#1515 — a WALK-served turn is announced (header and banner), state unchanged", () => {
  /** What no walk notice may claim or say. */
  const BANNED = /exhaust|continue the work|keep working|Failover model active/i;
  const noticeText = (r: Response): string | null => {
    const raw = r.headers.get("x-claudish-failover-notice");
    return raw ? Buffer.from(raw, "base64").toString("utf-8") : null;
  };

  test("W38: OpenAI ingress, streamed — the walk-served response carries the notice header", async () => {
    await spin();
    armCascade();
    const r = await postChat("claude-sonnet-5", true);
    expect(r.status).toBe(200);
    await r.text(); // drain the SSE so the server can close
    expect(calls.nm).toBe(1);
    expect(calls.s0).toBe(1);
    const text = noticeText(r);
    expect(text).toBeTruthy();
    // Names the step that ACTUALLY served, not the nominal that refused.
    expect(text).toContain("s0-ep@fake-s0");
    expect(text).toContain("for this request only.");
    expect(text).toContain("(HTTP 529 on the nominal attempt).");
    expect(text).not.toMatch(BANNED);
    // The announcement changes nothing in the failover state (#299 B).
    expect(isFailoverActive("sonnet")).toBe(false);
    expect(isBucketWalled(bucketOfNominal())).toBe(false);
  }, 30_000);

  test("W38 control: the walk does NOT serve (step 500) → original 529, no notice header", async () => {
    await spin();
    armCascade();
    endpointStatus.s0 = 500;
    const r = await postChat("claude-sonnet-5", true);
    expect(r.status).toBe(529);
    await r.text();
    expect(r.headers.get("x-claudish-failover-notice")).toBeNull();
  }, 30_000);

  // This line's own addition (not on main). Main's control measures the OpenAI
  // ingress, whose error rebuild (the `!response.ok` arm of that route) carries
  // one header — the #1213 marker — and drops the rest: a notice header set on
  // a non-2xx answer dies there. On the default channel of THIS ingress the
  // banner is emitted only ahead of the first content block
  // (`prependNoticeToAnthropicStream`), which an error body never has. Both
  // stay clean whatever the record says, so main's control cannot tell
  // "nothing was recorded" from "nothing could be shown". This one asks for
  // the HEADER channel (#1875): the header is set on the response itself, so
  // a record written for a walk that did NOT serve — a substitute that never
  // answered — would reach the client here, and nowhere else.
  test("W38c: /v1/messages control, header channel — the walk does NOT serve (step 500) → original 529, no notice header", async () => {
    await spin();
    armCascade();
    endpointStatus.s0 = 500;
    const r = await realFetch(`${activeProxy!.url}/v1/messages`, {
      method: "POST",
      headers: {
        connection: "close",
        "Content-Type": "application/json",
        "anthropic-version": "2023-06-01",
        "x-claudish-notice": "header",
      },
      body: JSON.stringify({
        model: "claude-sonnet-5",
        max_tokens: 64,
        stream: true,
        metadata: { user_id: JSON.stringify({ session_id: "walk-unserved-sess" }) },
        messages: [{ role: "user", content: "say hi" }],
      }),
    });
    expect(r.status).toBe(529);
    await r.text();
    expect(r.headers.get("x-claudish-failover-notice")).toBeNull();
    expect(calls.s0).toBe(1); // paid once; its incident is not the client's answer
    expect(isFailoverActive("sonnet")).toBe(false);
  }, 30_000);

  test("W38b: the same turn NON-streamed (JSON) carries the header too — the walk's text, not the armed form", async () => {
    await spin();
    armCascade();
    const r = await postChat("claude-sonnet-5", false);
    expect(r.status).toBe(200);
    const body: any = await r.json();
    expect(body.choices?.[0]?.message?.content ?? "").toContain("Hello from the cascade.");
    const text = noticeText(r);
    expect(text).toBeTruthy();
    expect(text).toContain("s0-ep@fake-s0");
    expect(text).toContain("for this request only.");
    // The non-streamed builder's armed form ("the requests that follow it are
    // not being served by the nominal model") is false for a one-request walk.
    expect(text).not.toMatch(BANNED);
    expect(text).not.toContain("requests that follow it");
    expect(isFailoverActive("sonnet")).toBe(false);
  }, 30_000);

  test("W39: /v1/messages, streamed — the banner rides block 0, once per session and step", async () => {
    await spin();
    armCascade();
    const r1 = await postMessageStream("claude-sonnet-5", "walk-notice-sess");
    expect(r1.status).toBe(200);
    const sse1 = await r1.text();
    const banner = bannerOf(sse1);
    expect(banner).toContain("s0-ep@fake-s0");
    expect(banner).toContain("for this request only.");
    expect(banner).not.toMatch(BANNED);
    expect(calls.s0).toBe(1);
    // The NEXT turn of the same session walks again but does not repeat it.
    const r2 = await postMessageStream("claude-sonnet-5", "walk-notice-sess");
    expect(r2.status).toBe(200);
    const sse2 = await r2.text();
    expect(sse2).not.toContain("[claudish]");
    expect(calls.s0).toBe(2);
    expect(isFailoverActive("sonnet")).toBe(false);
  }, 30_000);

  // ── blocking finding 2 — the #747 (b) request-side note on a walk ──────────
  test("W40: the walk's substitute gets the request-side note — the banner's own text; the nominal attempt carries none", async () => {
    await spin();
    armCascade();
    const r = await postMessageStream("claude-sonnet-5", "walk-note-sess");
    const banner = bannerOf(await r.text());
    expect(banner).toContain("for this request only.");
    // The nominal attempt: no serving note (a nominal carries none).
    expect(upstreamBody.nm).toHaveLength(1);
    expect(noteCount(upstreamBody.nm[0])).toBe(0);
    // The walk attempt: exactly ONE, and it is the banner's text — the client
    // and the serving model read the same facts.
    expect(upstreamBody.s0).toHaveLength(1);
    expect(noteCount(upstreamBody.s0[0])).toBe(1);
    expect(upstreamBody.s0[0]).toContain(JSON.stringify(banner).slice(1, -1));
  }, 30_000);

  test("W41: CONNECTION class — nominal 400, step 0 dead: the advanced step carries ONE note (the failed attempt's was restored) and the banner states the 400", async () => {
    await spin();
    armCascade();
    endpointStatus.nm = 400;
    endpointStatus.s0 = 400;
    const r = await postMessageStream("claude-sonnet-5", "walk-conn-sess");
    const banner = bannerOf(await r.text());
    expect(calls.s1).toBe(1);
    expect(banner).toContain("s1-ep@fake-s1");
    expect(banner).toContain("the 2nd fallback of the `sonnet` cascade, for this request only.");
    // A connection error is not a plan event: the text says who did not serve
    // THIS request, and stops there.
    expect(banner).toContain(
      "The nominal Sonnet model did not serve this request (HTTP 400 on the nominal attempt). The 1st fallback did not serve this request either."
    );
    expect(banner).not.toMatch(BANNED);
    // Each attempt carried its own single note: the dead step's was restored
    // before the advance, so nothing stacks on the step that served.
    expect(upstreamBody.s0).toHaveLength(1);
    expect(noteCount(upstreamBody.s0[0])).toBe(1);
    expect(upstreamBody.s1).toHaveLength(1);
    expect(noteCount(upstreamBody.s1[0])).toBe(1);
    expect(upstreamBody.s1[0]).toContain("s1-ep@fake-s1");
    expect(upstreamBody.s1[0]).not.toContain("s0-ep@fake-s0");
    expect(upstreamBody.s1[0]).toContain(JSON.stringify(banner).slice(1, -1));
    expect(isFailoverActive("sonnet")).toBe(false);
  }, 30_000);

  // ── blocking finding 1 — the skip classes: a rung never called is not "exhausted" ──
  // Main's W42, its shape. The closure plane is on this line too (`stepTtlBinds`,
  // the #261 rebase): a healthy step closed by a future `_RESET` is skipped by
  // the walk exactly like a dead one. The port first replaced the closure with
  // a benched rung, believing the `_RESET` closure absent from this base — W42b
  // keeps that variant.
  test("W42: SKIP class — step 0 CLOSED by a future _RESET (healthy, never called, W13's shape): the notice does not call it exhausted", async () => {
    await spin();
    resetWalk({ ...CASCADE_ENV, CLAUDISH_FAILOVER_SONNET_RESET: "2097-01-01T00:00:00Z" });
    const r = await postMessageStream("claude-sonnet-5", "walk-skip-sess");
    const banner = bannerOf(await r.text());
    expect(calls.s0).toBe(0); // never called — all the walk knows about it
    expect(calls.s1).toBe(1);
    expect(banner).toContain("the 2nd fallback of the `sonnet` cascade, for this request only.");
    expect(banner).toContain(
      "(HTTP 529 on the nominal attempt). The 1st fallback did not serve this request either."
    );
    expect(banner).not.toMatch(BANNED);
    expect(upstreamBody.s1[0]).toContain(JSON.stringify(banner).slice(1, -1));
  }, 30_000);

  // This line's own addition (not on main): the same skip class reached through
  // per-step backoff — the rung is benched, healthy, never called.
  test("W42b: SKIP class — step 0 held in per-step backoff (healthy, never called): same notice, nothing called exhausted", async () => {
    await spin();
    armCascade();
    markStepFailed("sonnet", 0, "W42b: step 0 benched before the walk");
    const r = await postMessageStream("claude-sonnet-5", "walk-skip-backoff-sess");
    const banner = bannerOf(await r.text());
    expect(calls.s0 ?? 0).toBe(0);
    expect(calls.s1).toBe(1);
    expect(banner).toContain("the 2nd fallback of the `sonnet` cascade, for this request only.");
    expect(banner).toContain(
      "(HTTP 529 on the nominal attempt). The 1st fallback did not serve this request either."
    );
    expect(banner).not.toMatch(BANNED);
    expect(upstreamBody.s1[0]).toContain(JSON.stringify(banner).slice(1, -1));
  }, 30_000);

  test("W43: SKIP class — step 0 UNROUTABLE (zero calls, #769): the walk advances; the JSON header carries the walk text and the serving step one note", async () => {
    await spin();
    resetWalk({ CLAUDISH_FAILOVER_SONNET: "kimi@fake-kimi>s1-ep@fake-s1" });
    const r = await postChat("claude-sonnet-5", false);
    expect(r.status).toBe(200);
    await r.json();
    const text = noticeText(r);
    expect(text).toBeTruthy();
    expect(text).toContain("the 2nd fallback of the `sonnet` cascade, for this request only.");
    expect(text).not.toMatch(BANNED);
    expect(upstreamBody.s0).toBeUndefined(); // unroutable: construction threw, no call
    expect(upstreamBody.s1).toHaveLength(1);
    expect(noteCount(upstreamBody.s1[0])).toBe(1);
    expect(isFailoverActive("sonnet")).toBe(false);
  }, 30_000);

  test("W44: CONCURRENCY class — a 1302 on the nominal: the notice states the status the nominal attempt ended with", async () => {
    // #1477 — the patience is ported on v15 (#641). Both steps are servable
    // here, so the walk owns the refusal anyway; `_1302_PATIENCE=0` states
    // that as the control it is, exactly like main's W44.
    process.env.CLAUDISH_FAILOVER_1302_PATIENCE = "0";
    await spin();
    armCascade();
    endpointStatus.nm = 1302;
    const r = await postMessageStream("claude-sonnet-5", "walk-1302-sess");
    const banner = bannerOf(await r.text());
    expect(calls.s0).toBe(1);
    expect(banner).toContain("the 1st fallback of the `sonnet` cascade, for this request only.");
    // Tightened on this line (main's accepts any digits): `1302` is this file's
    // stub key — the refusal is an HTTP 429 whose body carries the code (#781)
    // — and the notice states the status the nominal attempt ENDED WITH: the
    // wire status.
    expect(banner).toContain("(HTTP 429 on the nominal attempt).");
    expect(banner).not.toMatch(BANNED);
    expect(upstreamBody.s0[0]).toContain(JSON.stringify(banner).slice(1, -1));
  }, 30_000);

  test("W45: kill switch CLAUDISH_FAILOVER_REQUEST_NOTE=0 — no note upstream, the client's banner is unchanged", async () => {
    process.env.CLAUDISH_FAILOVER_REQUEST_NOTE = "0";
    await spin();
    armCascade();
    const r = await postMessageStream("claude-sonnet-5", "walk-kill-sess");
    expect(bannerOf(await r.text())).toContain("for this request only.");
    expect(upstreamBody.s0).toHaveLength(1);
    expect(noteCount(upstreamBody.s0[0])).toBe(0);
  }, 30_000);

  // ── #681 → #299-B — a WALK on a request that already JUMPED roles ──────────
  // Review of the lot C port (po-2025, verdict on PR #1958): mutants V2 (the
  // served-step record filed under the WALK's role instead of the client's)
  // and V7 (no record at all once the request jumped) both survived the suite.
  // Every walk pin above measures a request that never crossed roles, where
  // `clientRole === walkRole` and `via` is undefined — so both mutations are
  // invisible there. This pin opens the walk on a request the #681 context
  // re-route has ALREADY moved from the opus cascade into the sonnet one:
  //   opus[0] (tr) answers the structured size refusal → ROLE-JUMP sonnet;
  //   sonnet is UNARMED, so the jump serves the sonnet NOMINAL (nm), which
  //   answers the overload → #299-B walk → sonnet step 0 (s0) serves.
  // The record must be filed under the CLIENT's role (`opus` — what
  // `servedStepForNotices(c, requestRole)` reads) with `via: "sonnet"`. Filed
  // under the walk's role instead, the notice falls through to the armed Opus
  // banner (the opus arm is how the jump was reachable); dropped on a jump,
  // the same fallback appears. Both are red on the assertions below.
  test("W46 (#1515/#681): a jumped request's walk is recorded under the CLIENT's role, and the notice names the cascade that served", async () => {
    await spin({ sonnet: SONNET_NOMINAL, opus: OPUS_NOMINAL });
    resetFailoverForTests({
      ...CASCADE_ENV,
      CLAUDISH_FAILOVER_OPUS: "tr-ep@fake-tr>t2-ep@fake-t2",
      CLAUDISH_FAILOVER_ACTIVE: "opus",
    });
    setRoleNominalResolver((r) =>
      r === "sonnet" ? SONNET_NOMINAL : r === "opus" ? OPUS_NOMINAL : undefined
    );
    // tr answers the size refusal; nm is 529 (the file's default) — the
    // overload the walk opens on; s0 is healthy and serves.
    contextOverflowOn = "tr";
    const r = await postMessageStream("claude-opus-5", "jump-walk-sess");
    expect(r.status).toBe(200);
    const banner = bannerOf(await r.text());

    // The route the pin walked: each paid exactly once, opus's own rung 1 never.
    expect(calls.tr).toBe(1); // size refusal → the jump
    expect(calls.nm).toBe(1); // the jump's sonnet nominal → overload
    expect(calls.s0).toBe(1); // the walk's first servable sonnet step
    expect(calls.t2 ?? 0).toBe(0); // never returned to the opus walk
    expect(calls.s1).toBe(0);
    expect(failoverLog.some((l) => l.includes("ROLE-JUMP sonnet") && l.includes("#681"))).toBe(
      true
    );
    expect(
      failoverLog.some(
        (l) => l.includes("[Failover] WALK sonnet one-shot") && l.includes("claude-opus-5")
      )
    ).toBe(true);

    // The notice: the client asked opus, the SONNET cascade served — `via`
    // names it, and the rank is the serving cascade's. The armed Opus form
    // ("for the Opus role") is what the V2/V7 fallback would print instead.
    expect(banner).toContain("s0-ep@fake-s0");
    expect(banner).toContain(
      "the 1st fallback of the `sonnet` cascade (context re-route #681), for this request only."
    );
    expect(banner).toContain(
      "The nominal Sonnet model did not serve this request (HTTP 529 on the nominal attempt)."
    );
    expect(banner).not.toContain("for the Opus role");
    expect(banner).not.toMatch(BANNED);
    // The walk's serving attempt carries the banner's own text as its #747 (b)
    // request-side note — one note, not stacked.
    expect(upstreamBody.s0).toHaveLength(1);
    expect(noteCount(upstreamBody.s0[0])).toBe(1);
    expect(upstreamBody.s0[0]).toContain(JSON.stringify(banner).slice(1, -1));
    // The #299-B no-state contract still holds across the jump.
    expect(isFailoverActive("sonnet")).toBe(false);
    expect(isBucketWalled(bucketOfNominal())).toBe(false);
  }, 30_000);
});

// ─── #654 — the in-flight token budget per endpoint ─────────────────────────
//
// v14 home: this file (the loop AND the walk integration live in the same
// harness here; the fork carries them in its step-skip route suite, which has
// no v14 counterpart). The budget rides the #431 skip wire (reason=busy): an
// over-budget step is never CALLED, never marked, never armed — the successor
// serves. The nominal refusal is an overload-class diversion feeding the
// #299-B one-shot walk. Unit pins (numbers, estimator, AC5 registry) live in
// endpoint-token-budget.test.ts; these route pins carry the integration:
// zero upstream calls on the budgeted endpoint, no bench after a budget skip,
// real in-flight Σ, the big-cap short-pass, the echo replacement and the
// nominal walk (B7 = the r1 walk-side gate).

// ─── #1124 — a walk step's own quota refusal is recorded on the STEP ─────
//
// Hub-measured 18-20/11: every 1302 opens the #299-B/#781 walk, rung 0
// (mistral) answers 402 budget-exhausted, but the walk writes NO state —
// nobody else records the fact either — so firstServable finds the dead
// rung "servable" forever. 3 441 useless round-trips, rung 1 never reached,
// the client eats the 429. The fix: a quota-class death of a WALK STEP
// benches that step (markStepFailed, per-step backoff, concrete-bound
// #331). Nothing on the nominal: no arm, no wall, no pin. W31 holds — no
// advance in THIS request; the NEXT one skips the benched rung.
describe("#1124 — the walk's rung-0 quota wall benches the rung, not the role", () => {
  test("W35: walk rung 0 answers a quota wall → rung marked (WALK-MARK), next request serves rung 1", async () => {
    await spin();
    armCascade();
    // #1477 — the second request finds only the LAST rung servable (s0 is
    // benched): with the patience on, the nominal would wait the ladder
    // instead of releasing the walk. `_1302_PATIENCE=0` keeps the #1124
    // subject, as main's W35 does.
    process.env.CLAUDISH_FAILOVER_1302_PATIENCE = "0";
    // v14 adaptation (#641 R1): the PLAIN 402 shape. On this base the
    // OpenAI-shaped quota body ("insufficient_quota" / "You exceeded your
    // current quota") is a TERMINAL refusal (anthropic-error.ts) and is
    // re-enveloped as a 400 `invalid_request_error` — the status never reaches
    // the walk, so the walk cannot classify the death as quota-class and the
    // WALK-MARK (this base's own `plainWall402` switch, already used by the
    // arm pins below) never fires. The plain shape surfaces as a raw 402,
    // which `isQuotaExhaustion` takes on STATUS alone: the pin then measures
    // #1124 itself (a quota-class walk-step death benches the rung).
    plainWall402 = true;
    endpointStatus.nm = 1302;
    endpointStatus.s0 = 402;
    const r1 = await postMessage({ model: "claude-sonnet-5" });
    expect(r1.status).toBe(429);
    expect(calls.nm).toBe(1);
    expect(calls.s0).toBe(1);
    expect(calls.s1).toBe(0); // W31 holds: no advance in the SAME request
    expect(
      failoverLog.some(
        (l) =>
          l.includes("[Failover] WALK-MARK sonnet step 0") &&
          l.includes("s0-ep@fake-s0") &&
          l.includes("quota-class 402")
      )
    ).toBe(true);
    // #1883 (negative side): a plain 402 names no window — the WALK-MARK site
    // passes the flag only for a body that does. W35b is the positive side.
    const w35Mark = failoverLog.find((l) => l.includes("[Failover] step sonnet[0]"));
    expect(w35Mark).toBeDefined();
    expect(w35Mark).not.toContain("short-window");
    expect(isFailoverActive("sonnet")).toBe(false);
    expect(isBucketWalled(providerBucketOf(SONNET_NOMINAL))).toBe(false);
    const r2 = await postMessage({ model: "claude-sonnet-5" });
    expect(r2.status).toBe(200);
    expect(await r2.text()).toContain("Hello from the cascade.");
    expect(calls.s0).toBe(1); // unchanged — the dead rung is never re-paid
    expect(calls.s1).toBe(1);
    expect(isFailoverActive("sonnet")).toBe(false);
    expect(isBucketWalled(providerBucketOf(SONNET_NOMINAL))).toBe(false);
  }, 30_000);

  test("W35b (#1883): a walk step refusing on its 5-hour window is WALK-MARKed on the first rung", async () => {
    await spin();
    armCascade();
    process.env.CLAUDISH_FAILOVER_1302_PATIENCE = "0"; // same control as W35 (#1477)
    endpointStatus.nm = 1302;
    endpointStatus.s0 = 4035;
    expect((await postMessage({ model: "claude-sonnet-5" })).status).toBe(429);
    expect(failoverLog.some((l) => l.includes("[Failover] WALK-MARK sonnet step 0"))).toBe(true);
    const marks = failoverLog.filter((l) => l.includes("[Failover] step sonnet[0]"));
    expect(marks.length).toBe(1);
    expect(marks[0]).toContain("ttl=10min short-window");
  }, 30_000);

  // CR blocking 1 (#1125 c.7034073287): the negative side of the quota/transport
  // distinction was unpinned — mutation M2 (guard widened to EVERY walk-step
  // failure) stayed 39/39 green, i.e. nothing would go red if an overloaded step
  // got benched for 10 min then 30 min... W36 pins the #299-B contract this PR
  // carves its single exception into: a TRANSPORT-class step death writes no
  // state, and the next request re-picks the same step.
  test("W36: walk step 0 dies TRANSPORT-class (529) → no WALK-MARK, no bench — the next request re-picks step 0", async () => {
    await spin();
    armCascade();
    endpointStatus.nm = 1302;
    endpointStatus.s0 = 529; // transport-class: the walk's own founding contract
    const r1 = await postMessage({ model: "claude-sonnet-5" });
    expect(r1.status).toBe(429); // the ORIGINAL overload surfaces (#299-B)
    expect(calls.s0).toBe(1);
    expect(calls.s1).toBe(0); // no advance — a 529 is not connection-class
    expect(failoverLog.some((l) => l.includes("WALK-MARK"))).toBe(false);
    expect(isFailoverActive("sonnet")).toBe(false); // no arm
    expect(isBucketWalled(providerBucketOf(SONNET_NOMINAL))).toBe(false); // no wall
    const r2 = await postMessage({ model: "claude-sonnet-5" });
    expect(r2.status).toBe(429); // still the surfaced overload
    expect(calls.s0).toBe(2); // THE PIN: the rung was NOT benched — re-picked
    expect(calls.s1).toBe(0);
    expect(failoverLog.some((l) => l.includes("WALK-MARK"))).toBe(false);
    expect(isFailoverActive("sonnet")).toBe(false);
    expect(isBucketWalled(providerBucketOf(SONNET_NOMINAL))).toBe(false);
  }, 30_000);

  // The stateless walk is one explicit 0 away (review not-blocking 1, #1125):
  // the mark writes failure state from a path designed stateless, so a
  // misclassification must be reversible without a redeploy. The switch is
  // read per request, container-injected (compose-env-coverage cross-checks
  // the compose line).
  test("W37: kill switch CLAUDISH_FAILOVER_WALK_MARK=0 — the quota wall surfaces stateless, rung re-picked", async () => {
    await spin();
    armCascade();
    process.env.CLAUDISH_FAILOVER_WALK_MARK = "0";
    try {
      // v14 adaptation (#641 R1): the PLAIN 402 shape — same reason as W35.
      // Without it the OpenAI-shaped quota body is re-enveloped as a terminal
      // 400 and the switch would be measured on a death the walk never
      // classified as quota-class: the pin would pass for the wrong reason.
      plainWall402 = true;
      endpointStatus.nm = 1302;
      endpointStatus.s0 = 402; // the exact W35 shape — quota-class
      const r1 = await postMessage({ model: "claude-sonnet-5" });
      expect(r1.status).toBe(429);
      expect(failoverLog.some((l) => l.includes("WALK-MARK"))).toBe(false);
      const r2 = await postMessage({ model: "claude-sonnet-5" });
      expect(r2.status).toBe(429);
      expect(calls.s0).toBe(2); // no bench under the switch — re-picked
    } finally {
      delete process.env.CLAUDISH_FAILOVER_WALK_MARK;
    }
  }, 30_000);
});

// ─── the same model, benched in one cascade and serving in another ───────────
//
// The unit pins (failover.test.ts, "noteConcreteServed") cover the record. These
// hold the two sites that report a served attempt, and the instant they report.
describe("#2064 — a model that answers another role reopens the sonnet step benched on it", () => {
  const S0 = "s0-ep@fake-s0";
  const realNow = Date.now;
  /** sonnet[0] refused three times; the last mark, 20 min ago, benches it 60 min. */
  function benchSonnetStep0(): void {
    try {
      for (const minutesAgo of [120, 90, 20]) {
        Date.now = () => realNow() - minutesAgo * 60_000;
        markStepFailed("sonnet", 0, "Token Plan usage limit reached (2056)", undefined, {
          concrete: S0,
          walkMark: true,
        });
      }
    } finally {
      Date.now = realNow;
    }
  }
  const reopened = () =>
    failoverLog.some((l) => l.includes("step sonnet[0] SERVED-ELSEWHERE") && l.includes(S0));

  test("SE0 (control): nobody else is served by the model → the walk goes to step 1", async () => {
    await spin();
    resetWalk(CASCADE_ENV);
    benchSonnetStep0();
    expect((await postMessage({ model: "claude-sonnet-5" })).status).toBe(200);
    expect(calls.s0).toBe(0);
    expect(calls.s1).toBe(1);
    expect(reopened()).toBe(false);
  }, 30_000);

  test("SE1: it serves as another role's NOMINAL → sonnet returns to step 0", async () => {
    await spin({ sonnet: SONNET_NOMINAL, haiku: S0 });
    resetWalk({ ...CASCADE_ENV, CLAUDISH_FAILOVER_HAIKU: "s1-ep@fake-s1" });
    benchSonnetStep0();
    expect((await postMessage({ model: "claude-haiku-5" })).status).toBe(200);
    expect(calls.s0).toBe(1);
    expect(reopened()).toBe(true);
    expect((await postMessage({ model: "claude-sonnet-5" })).status).toBe(200);
    expect(calls.s0).toBe(2);
    expect(calls.s1).toBe(0);
  }, 30_000);

  test("SE2: it serves on another role's WALK → sonnet returns to step 0", async () => {
    await spin({ sonnet: SONNET_NOMINAL, haiku: "op-ep@fake-op" });
    resetWalk({ ...CASCADE_ENV, CLAUDISH_FAILOVER_HAIKU: `${S0}>s1-ep@fake-s1` });
    benchSonnetStep0();
    endpointStatus.op = 529;
    expect((await postMessage({ model: "claude-haiku-5" })).status).toBe(200);
    expect(calls.s0).toBe(1);
    expect(reopened()).toBe(true);
    expect((await postMessage({ model: "claude-sonnet-5" })).status).toBe(200);
    expect(calls.s0).toBe(2);
    expect(calls.s1).toBe(0);
  }, 30_000);

  test.each([
    ["SE3 (nominal site)", { haiku: S0 }, "s1-ep@fake-s1"],
    ["SE4 (walk site)", { haiku: "op-ep@fake-op" }, `${S0}>s1-ep@fake-s1`],
  ])(
    "%s: an answer already in flight when the refusal lands reopens nothing",
    async (_n, haiku, cascade) => {
      await spin({ sonnet: SONNET_NOMINAL, ...haiku });
      resetWalk({ ...CASCADE_ENV, CLAUDISH_FAILOVER_HAIKU: cascade });
      endpointStatus.op = 529;
      endpointDelayMs.s0 = 600;
      const inFlight = postMessage({ model: "claude-haiku-5" });
      while (calls.s0 === 0) await new Promise((r) => setTimeout(r, 10));
      // Two rungs, so that a wrongly accepted answer would have a bench to shorten.
      for (const minutesAgo of [30, 0]) {
        Date.now = () => realNow() - minutesAgo * 60_000;
        try {
          markStepFailed("sonnet", 0, "Token Plan usage limit reached (2056)", undefined, {
            concrete: S0,
            walkMark: true,
          });
        } finally {
          Date.now = realNow;
        }
      }
      expect((await inFlight).status).toBe(200);
      expect(reopened()).toBe(false);
    },
    30_000
  );
});

// ─── #781 / #1227 — the NOMINAL side of the walk, in v14's harness ─────────
//
// #781 (c7b87835): a plain z.ai 1302 on the NOMINAL — a body that names
// neither an overload nor a quota — used to surface as the bare 429, and the
// client stopped the turn once its own retries ran out (17/11: 15 stopped
// turns on one machine in 2 h). The nominal now joins the one-shot walk.
//
// #1227 (6c5c5e5a): the bench the walk writes must OUTLIVE a nominal success.
// W35 sends its two requests back to back with the nominal refusing both
// times, so it never exercises `onNominalSuccess` between a WALK-MARK and the
// next walk — and the real defect lived exactly there: on the hub the nominal
// serves thousands of successes between two 1302 bursts, each one running
// `onNominalSuccess → resetAllStepFailures`, so the bench was gone before the
// next burst. W40 is the route-level statement of that: a success between two
// bursts does NOT resurrect the dead rung.
describe("#781 — a plain 1302 on the nominal walks once; its bench outlives a nominal success", () => {
  test("W38 (#781): the nominal's 1302 walks once to the first servable step — no state, the next request re-probes the nominal", async () => {
    await spin();
    armCascade();
    endpointStatus.nm = 1302;
    const r1 = await postMessage({ model: "claude-sonnet-5" });
    expect(r1.status).toBe(200);
    expect(await r1.text()).toContain("Hello from the cascade.");
    expect(calls.nm).toBe(1);
    expect(calls.s0).toBe(1);
    expect(calls.s1 ?? 0).toBe(0); // one-shot: the walk advances no further
    const walkLine = failoverLog.find((l) => l.includes("[Failover] WALK sonnet one-shot"));
    expect(walkLine).toBeDefined();
    expect(walkLine).toContain("HTTP 429");

    // No failure state written: the next request re-probes the NOMINAL — not
    // pinned to s0, not walled.
    delete endpointStatus.nm;
    const r2 = await postMessage({ model: "claude-sonnet-5" });
    expect(r2.status).toBe(200);
    expect(calls.nm).toBe(2);
    expect(calls.s0).toBe(1);
  }, 30_000);

  test("W39 (#781): kill switch CLAUDISH_FAILOVER_1302_WALK=0 — the nominal 1302 surfaces bare, as before #781", async () => {
    await spin();
    armCascade();
    process.env.CLAUDISH_FAILOVER_1302_WALK = "0";
    try {
      endpointStatus.nm = 1302;
      const r1 = await postMessage({ model: "claude-sonnet-5" });
      expect(r1.status).toBe(429); // the provider's own refusal, untouched
      // The busy annotation still rides it: the switch gates the WALK, not the
      // classifier that writes the header.
      expect(r1.headers.get("x-claudish-step-skip") ?? "").toContain("busy");
      expect(r1.headers.get("x-claudish-step-skip") ?? "").toContain("code=1302");
      expect(calls.s0 ?? 0).toBe(0); // no step was paid
      expect(failoverLog.some((l) => l.includes("[Failover] WALK"))).toBe(false);
    } finally {
      delete process.env.CLAUDISH_FAILOVER_1302_WALK;
    }
  }, 30_000);

  test("W40 (#1227): a WALK-MARK bench survives a nominal success — the next burst skips the dead rung", async () => {
    await spin();
    armCascade();
    // #1477 — burst 2 finds only the LAST rung servable (s0 benched): the
    // patience switch keeps the walk subject, as main's K1302i does.
    process.env.CLAUDISH_FAILOVER_1302_PATIENCE = "0";
    // v14 adaptation (#641 R1): the PLAIN 402 shape — same reason as W35 (the
    // OpenAI-shaped quota body is re-enveloped as a terminal 400 on this
    // base, so the walk never sees a quota-class death to bench).
    plainWall402 = true;
    endpointStatus.nm = 1302;
    endpointStatus.s0 = 402; // the rung's own plan wall

    // Burst 1: the walk pays s0 once, WALK-MARKs it, the original 429 surfaces.
    const r1 = await postMessage({ model: "claude-sonnet-5" });
    expect(r1.status).toBe(429);
    expect(calls.s0).toBe(1);
    expect(failoverLog.some((l) => l.includes("[Failover] WALK-MARK sonnet step 0"))).toBe(true);

    // The nominal serves again — the exact call that used to erase the bench.
    delete endpointStatus.nm;
    const r2 = await postMessage({ model: "claude-sonnet-5" });
    expect(r2.status).toBe(200);
    expect(calls.nm).toBe(2);
    expect(calls.s0).toBe(1); // a success never re-pays a step

    // Burst 2: the dead rung must be SKIPPED, not re-paid.
    endpointStatus.nm = 1302;
    const r3 = await postMessage({ model: "claude-sonnet-5" });
    expect(r3.status).toBe(200);
    expect(calls.s0).toBe(1); // RED before #1227: 2 — s0 re-paid, 429 to the client
    expect(calls.s1).toBe(1);
  }, 30_000);
});

describe("#654 — in-flight token budget per endpoint (busy-class skip)", () => {
  /** The knobs are per-endpoint-named (not in SANDBOX_ENV_KEYS): each pin
   * clears the family and the lease registry before AND after itself. */
  const clearBudget = () => {
    for (const k of Object.keys(process.env)) {
      if (k.startsWith("CLAUDISH_ENDPOINT_")) delete process.env[k];
    }
    clearEndpointTokenBudgets();
  };
  /** The client-visible text of a served step, per endpoint name. */
  const sayFrom = (which: "s0" | "s1"): string => `ok-from-${which}`;
  const setHealthy = (which: "nm" | "s0" | "s1"): void => {
    delete endpointStatus[which];
  };
  const releaseHeld = (): void => {
    heldResolve?.(healthySSE("ok-from-s0"));
    heldResolve = null;
  };
  async function responseText(r: Response): Promise<string> {
    const body: any = await r.json();
    return (body?.content ?? [])
      .filter((b: any) => b?.type === "text")
      .map((b: any) => b.text)
      .join("");
  }

  test("B1 (AC2): a step over Σ is NEVER called — the successor serves, no failure mark", async () => {
    clearBudget();
    try {
      await spin();
      armCascade();
      endpointStatus.nm = 402; // arm -> step 0 dispatch
      plainWall402 = true; // plain shape: the OpenAI-shaped wall re-envelopes to 400 and never arms // arm → step 0 dispatch
      // 10 tokens: any real body (~50 est) is over Σ on the FIRST attempt —
      // the refusal happens before any s0 socket exists.
      process.env.CLAUDISH_ENDPOINT_TOKEN_BUDGET_S0_EP = "10";
      endpointText.s0 = sayFrom("s0");
      endpointText.s1 = sayFrom("s1");

      const r = await postMessage({ session: "b1" });
      expect(r.status).toBe(200);
      expect(await responseText(r)).toContain(sayFrom("s1"));
      expect(calls.s0 ?? 0).toBe(0); // THE PIN: the engine never saw the request
      expect(calls.s1).toBe(1);
      expect(
        failoverLog.some(
          (l) =>
            l.includes("[Failover] SKIP sonnet[0] reason=busy") &&
            l.includes("sum=0/10") &&
            l.includes("endpoint token budget")
        )
      ).toBe(true);

      // No failure mark: with the budget removed (read per request), a fresh
      // session resolves step 0 again — a bench would TTL-freeze s0 for 10 min.
      delete process.env.CLAUDISH_ENDPOINT_TOKEN_BUDGET_S0_EP;
      const r2 = await postMessage({ session: "b1b" });
      expect(await responseText(r2)).toContain(sayFrom("s0"));
      expect(calls.s0).toBe(1);
    } finally {
      clearBudget();
    }
  }, 30_000);

  test("B2 (AC1): no budget env ⇒ zero drift — step 0 serves, no budget marker", async () => {
    clearBudget();
    try {
      await spin();
      armCascade();
      endpointStatus.nm = 402; // arm -> step 0 dispatch
      plainWall402 = true; // plain shape: the OpenAI-shaped wall re-envelopes to 400 and never arms

      const r = await postMessage({ session: "b2" });
      expect(r.status).toBe(200);
      expect((await r.json())?.content?.[0]?.text).toContain("Hello from the cascade.");
      expect(calls.s0).toBe(1);
      expect(calls.s1 ?? 0).toBe(0);
      expect(failoverLog.filter((l) => l.includes("[EndpointBudget]")).length).toBe(0);
      expect(failoverLog.filter((l) => l.includes("endpoint token budget")).length).toBe(0);
    } finally {
      clearBudget();
    }
  }, 30_000);

  test("B3 (AC2): Σ counts REAL in-flight leases — the holder trips the second request", async () => {
    clearBudget();
    try {
      await spin();
      armCascade();
      endpointStatus.nm = 402; // arm -> step 0 dispatch
      plainWall402 = true; // plain shape: the OpenAI-shaped wall re-envelopes to 400 and never arms
      // Budget = one estimate + slack: one request fits, two do not.
      const est = estimateBudgetTokens({
        model: "claude-sonnet-5",
        max_tokens: 64,
        stream: false,
        metadata: { user_id: "b3a" },
        messages: [{ role: "user", content: "hold the budget lease" }],
      });
      process.env.CLAUDISH_ENDPOINT_TOKEN_BUDGET_S0_EP = String(est + 10);
      endpointText.s1 = sayFrom("s1");
      holdFirstHit = "s0";

      const r1p = postMessage({ session: "b3a", content: "hold the budget lease" });
      await new Promise((r) => setTimeout(r, 400)); // r1 reaches s0, lease committed
      expect(calls.s0).toBe(1);

      // Different session ⇒ different signature ⇒ its own estimate: est+est >
      // est+10 ⇒ refused at step 0, s1 serves — while r1 still holds its lease.
      const r2 = await postMessage({ session: "b3b", content: "hold the budget lease" });
      expect(await responseText(r2)).toContain(sayFrom("s1"));
      expect(calls.s1).toBe(1);
      expect(calls.s0).toBe(1); // still only the holder

      releaseHeld();
      const r1 = await r1p;
      expect(r1.status).toBe(200);
      expect(await responseText(r1)).toContain(sayFrom("s0"));
    } finally {
      clearBudget();
    }
  }, 30_000);

  test("B4 (AC4): the big-concurrency cap refuses the SECOND big body, a short one still passes", async () => {
    clearBudget();
    try {
      await spin();
      armCascade();
      endpointStatus.nm = 402; // arm -> step 0 dispatch
      plainWall402 = true; // plain shape: the OpenAI-shaped wall re-envelopes to 400 and never arms
      process.env.CLAUDISH_ENDPOINT_BIG_LIMIT_S0_EP = "1";
      endpointText.s1 = sayFrom("s1");
      holdFirstHit = "s0";

      // Big #1 (est > 100K): admitted (bigInFlight 0 < 1), holds the lease.
      const big1 = "y".repeat(400_000);
      const r1p = postMessage({ session: "b4a", content: `read: ${big1}` });
      await new Promise((r) => setTimeout(r, 500));
      expect(calls.s0).toBe(1);

      // Big #2, different body: bigInFlight 1 ≥ 1 ⇒ refused reason=big ⇒ s1.
      const big2 = "z".repeat(400_100);
      const r2 = await postMessage({ session: "b4b", content: `read: ${big2}` });
      expect(await responseText(r2)).toContain(sayFrom("s1"));
      expect(
        failoverLog.some(
          (l) => l.includes("[Failover] SKIP sonnet[0] reason=busy") && l.includes("reason=big")
        )
      ).toBe(true);

      // THE AC4 PIN: a short request passes under the saturated big cap.
      const r3 = await postMessage({ session: "b4c", content: "short one please" });
      expect(await responseText(r3)).toContain("Hello from the cascade.");
      expect(calls.s0).toBe(2); // big#1 (holder) + short — big#2 never reached s0

      releaseHeld();
      await r1p;
    } finally {
      clearBudget();
    }
  }, 30_000);

  test("B5 (AC5): an identical resubmission REPLACES its predecessor — s0 takes it again", async () => {
    clearBudget();
    try {
      await spin();
      armCascade();
      endpointStatus.nm = 402; // arm -> step 0 dispatch
      plainWall402 = true; // plain shape: the OpenAI-shaped wall re-envelopes to 400 and never arms
      const est = estimateBudgetTokens({
        model: "claude-sonnet-5",
        max_tokens: 64,
        stream: false,
        metadata: { user_id: "b5" },
        messages: [{ role: "user", content: "echo me once" }],
      });
      process.env.CLAUDISH_ENDPOINT_TOKEN_BUDGET_S0_EP = String(est + 10);
      endpointText.s0 = sayFrom("s0");
      holdFirstHit = "s0";

      // Same session, same body: the second copy replaces the first's estimate
      // (Σ stays one est ≤ est+10) instead of refusing it to s1.
      const r1p = postMessage({ session: "b5", content: "echo me once" });
      await new Promise((r) => setTimeout(r, 400));
      expect(calls.s0).toBe(1);
      const r2 = await postMessage({ session: "b5", content: "echo me once" });
      expect(await responseText(r2)).toContain(sayFrom("s0"));
      expect(calls.s0).toBe(2); // THE PIN: s0 again — add-semantics would say s1
      expect(calls.s1 ?? 0).toBe(0);
      expect(
        failoverLog.some((l) => l.includes("[EndpointBudget]") && l.includes("resubmit=2"))
      ).toBe(true);

      releaseHeld();
      const r1 = await r1p;
      expect(r1.status).toBe(200);
    } finally {
      clearBudget();
    }
  }, 30_000);

  test("B6: the nominal's budget refusal is a walk — s0 serves, the client never sees the 529", async () => {
    clearBudget();
    try {
      await spin();
      // NO auto-arm: attempt 0 is the healthy nominal — until its budget says no.
      resetFailoverForTests({ CLAUDISH_FAILOVER_SONNET: "s0-ep@fake-s0>s1-ep@fake-s1" });
      setRoleNominalResolver((r) => (r === "sonnet" ? SONNET_NOMINAL : undefined));
      setHealthy("nm");
      process.env.CLAUDISH_ENDPOINT_TOKEN_BUDGET_NM_EP = "10";
      endpointText.s0 = sayFrom("s0");

      const r = await postMessage({ session: "b6" });
      expect(r.status).toBe(200); // the synthesized 529 never reaches the client
      expect(await responseText(r)).toContain(sayFrom("s0"));
      expect(calls.nm ?? 0).toBe(0); // the budgeted nominal is never called
      expect(calls.s0).toBe(1);
      expect(failoverLog.some((l) => l.includes("budget-skip nominal"))).toBe(true);
    } finally {
      clearBudget();
    }
  }, 30_000);

  test("B7 (#663 r1): a walk target at full Σ gets ZERO calls — the walk advances one hop, the successor serves", async () => {
    clearBudget();
    try {
      await spin();
      // B6 shape (the NOMINAL's own budget refusal triggers the #299-B walk)
      // with the walk's FIRST step budgeted too: s0-ep at Σ=10 refuses any
      // real body (~50 est) BEFORE its call. Before r1 the walk bypassed the
      // gate entirely — s0 was called with the very load the budget exists
      // to bound. The pin is the zero: admission refused, one hop forward.
      resetFailoverForTests({ CLAUDISH_FAILOVER_SONNET: "s0-ep@fake-s0>s1-ep@fake-s1" });
      setRoleNominalResolver((r) => (r === "sonnet" ? SONNET_NOMINAL : undefined));
      setHealthy("nm");
      process.env.CLAUDISH_ENDPOINT_TOKEN_BUDGET_NM_EP = "10";
      process.env.CLAUDISH_ENDPOINT_TOKEN_BUDGET_S0_EP = "10";
      endpointText.s0 = sayFrom("s0");
      endpointText.s1 = sayFrom("s1");

      const r = await postMessage({ session: "b7" });
      expect(r.status).toBe(200);
      expect(await responseText(r)).toContain(sayFrom("s1"));
      expect(calls.nm ?? 0).toBe(0); // the budgeted nominal never pays a round-trip
      expect(calls.s0 ?? 0).toBe(0); // THE PIN: the walk target was refused before its call
      expect(calls.s1).toBe(1);
      expect(
        failoverLog.some(
          (l) =>
            l.includes("[Failover] WALK-SKIP sonnet → s0-ep@fake-s0") &&
            l.includes("sum=0/10") &&
            l.includes("endpoint token budget")
        )
      ).toBe(true);

      // No state written by the refusal: the nominal's budget stays armed (it
      // is what triggers the walk), s0's lifts (read per request) — a fresh
      // session walks again and s0 serves. A bench or wall from the walk-skip
      // would TTL-freeze s0 for 10 min and the walk would land on s1.
      delete process.env.CLAUDISH_ENDPOINT_TOKEN_BUDGET_S0_EP;
      const r2 = await postMessage({ session: "b7b" });
      expect(await responseText(r2)).toContain(sayFrom("s0"));
      expect(calls.s0).toBe(1);
    } finally {
      clearBudget();
    }
  }, 30_000);
});

// ─── #575 (#431 row 7a) — the engine's per-prompt image cap is a skip, not a ───
// failure. The handler-side `media` emitter (composed-handler.ts) classifies the
// engine's verbatim 400, re-labels it exactly, and sets the skip header; the
// loop's wire path (proxy-server.ts readStepSkip) consumes it. Relocated from
// main's step-skip-route suite — this branch has no such suite, and the walk
// suite is where the cascade loop is pinned.
describe("#575 — the vLLM image cap skips forward (#431 row 7a)", () => {
  async function responseText(r: Response): Promise<string> {
    const body = (await r.json()) as { content?: Array<{ type?: string; text?: string }> };
    return (body?.content ?? [])
      .filter((b) => b?.type === "text")
      .map((b) => b.text)
      .join("");
  }
  /** Five screenshots: the cap counts BLOCKS, so the marker must report 5
   *  against the engine's stated 4 — the number the client can act on. */
  const fiveImages = () =>
    Array.from({ length: 5 }, () => ({
      type: "image",
      source: { type: "base64", media_type: "image/png", data: "A".repeat(1024) },
    }));

  test("K25: a non-last step refused on the image cap skips forward — no mark, no bench", async () => {
    await spin();
    armCascade();
    endpointStatus.nm = 402; // arm -> step 0 dispatch
    plainWall402 = true; // plain shape: the arm fires on the status alone
    mediaCapOn = "s0"; // step 0 answers the engine's image-cap 400
    endpointText.s1 = "ok-from-s1";

    const r1 = await postMessage({
      session: "k25",
      contentBlocks: [...fiveImages(), { type: "text", text: "what do these show?" }],
    });
    // The successor's answer, never the engine's 400 — a 400 here would end the
    // agent turn on a shape the next step serves perfectly.
    expect(r1.status).toBe(200);
    expect(await responseText(r1)).toContain("ok-from-s1");
    expect(calls.s0).toBe(1);
    expect(calls.s1).toBe(1);
    // The loop's skip marker (main's label since #641 R3c): reason and the
    // exact countable detail the emitter put on the wire.
    const skipLine = failoverLog.find((l) => l.includes("[Failover] SKIP sonnet[0]"));
    expect(skipLine).toBeDefined();
    expect(skipLine).toContain("reason=media");
    expect(skipLine).toContain("images=5");
    expect(skipLine).toContain("cap=4");
    expect(skipLine).toContain("param=image");
    expect(failoverLog.some((l) => l.includes("[MediaCap]"))).toBe(true);

    // No failure mark (#553's bench is exactly what this class must not arm):
    // a FRESH session's next request resolves step 0 again.
    mediaCapOn = null;
    endpointText.s0 = "ok-from-s0-again";
    const r2 = await postMessage({ session: "k25b" });
    expect(await responseText(r2)).toContain("ok-from-s0-again");
    expect(calls.s0).toBe(2);
  }, 30_000);

  test("K26: on the LAST step the 400 surfaces with the exact label and the skip header", async () => {
    await spin();
    // Single-step cascade — nothing to advance to.
    resetWalk({ CLAUDISH_FAILOVER_SONNET: "s0-ep@fake-s0" });
    endpointStatus.nm = 402; // arm -> step 0 dispatch
    plainWall402 = true;
    mediaCapOn = "s0";

    const r1 = await postMessage({
      session: "k26",
      contentBlocks: [...fiveImages(), { type: "text", text: "what do these show?" }],
    });
    expect(r1.status).toBe(400);
    // The marker rides the surface path too (harmless to a client that ignores
    // it, greppable for one that looks — same doctrine as the failover notice).
    expect(r1.headers.get("x-claudish-step-skip")).toContain("media");
    const body = (await r1.json()) as { error?: { message?: string } };
    const message = String(body?.error?.message ?? "");
    // The exact label replaced BOTH the engine's jargon and the generic
    // "Request format may be incompatible with provider" that sent the 20/10
    // diagnosis thread hunting a translation bug.
    expect(message).toContain("at most 4 image(s)");
    expect(message).toContain("carries 5");
    expect(message).not.toContain("Request format may be incompatible");
    // Single round-trip, no skip: there is no successor to advance to.
    expect(calls.s0).toBe(1);
    expect(failoverLog.some((l) => l.includes("[Failover] SKIP"))).toBe(false);
  }, 30_000);
});

// ─── #1477 — the 1302 patience on v15 (port of #1478/#1481/#1486/#1549/#1648)
//
// Main's K1477a-h / K1545a-j / K1646a-d, re-expressed on this base's wire.
// v15 KEEPS the upstream annotated 429 where main converts an exhausted
// patience to a 529 (composed-handler's "WHY 503 AND NOT 529"), so every pin
// that reads the SURFACED status expects 429 + `busy; code=1302`; the two
// facts main reads off the status travel in request-scoped marks here
// (`patienceRanOn1302`, `boundedPatienceExhaustedMs` — unit pins in
// handlers/shared/step-skip.test.ts). The patience is the 1302 class ONLY:
// this base walks an overload (#299-B) at once — K1545f pins that scope.
// Tests that count retries run a shrunk ladder through
// `setPatientBackoffTimingsForTests` (reset in finally), never the ~305 s
// production spread.
describe("#1477 — the 1302 patience: a nominal that does not own the walk waits", () => {
  /** Last rung only: s0 is the last step (`s0-ep@fake-s0`), so the walk has
   *  no NON-last target and the nominal is the one that waits (#1477). */
  const LAST_RUNG_ONLY = { CLAUDISH_FAILOVER_SONNET: "s0-ep@fake-s0" };
  const PATIENCE_BOUND = "CLAUDISH_FAILOVER_1302_PATIENCE_MS";

  test("K1477a: last rung only, nominal recovers during the patience — the walk is never paid", async () => {
    await spin();
    resetWalk(LAST_RUNG_ONLY);
    setPatientBackoffTimingsForTests({ maxRetries: 3, baseDelayMs: 5 });
    try {
      statusSequence.nm = [1302, 200]; // busy, then a slot frees on the retry
      const r = await postMessage({ session: "k1477a" });
      expect(r.status).toBe(200);
      expect(await r.text()).toContain("Hello from the cascade.");
      expect(calls.nm).toBe(2); // the nominal was retried, not replaced
      expect(calls.s0 ?? 0).toBe(0);
      expect(failoverLog.some((l) => l.includes("patient retry"))).toBe(true);
      expect(failoverLog.some((l) => l.includes("WALK sonnet"))).toBe(false);
    } finally {
      setPatientBackoffTimingsForTests(null);
    }
  }, 30_000);

  test("K1477b: last rung only, exhausted patience withholds the walk — annotated 429, s0 never paid", async () => {
    await spin();
    resetWalk(LAST_RUNG_ONLY);
    setPatientBackoffTimingsForTests({ maxRetries: 3, baseDelayMs: 5 });
    try {
      endpointStatus.nm = 1302;
      const r = await postMessage({ session: "k1477b" });
      expect(r.status).toBe(429); // the upstream refusal, kept on this base
      expect(r.headers.get("x-claudish-step-skip") ?? "").toContain("code=1302");
      expect(calls.nm).toBe(4); // 1 + the WHOLE ladder of 3
      expect(calls.s0 ?? 0).toBe(0); // the last rung stays withheld
      const withheld = failoverLog.find(
        (l) => l.includes("WALK sonnet withheld") && l.includes("#1477")
      );
      expect(withheld).toBeDefined();
      expect(withheld).toContain("HTTP 429");
      // #1483 — the clause follows the fact: the patience ran to exhaustion.
      expect(withheld).toContain("the nominal waited instead");
      expect(failoverLog.some((l) => l.includes("WALK sonnet one-shot"))).toBe(false);
    } finally {
      setPatientBackoffTimingsForTests(null);
    }
  }, 30_000);

  test("K1477c: no servable step — the nominal waits, its 429 surfaces annotated", async () => {
    await spin();
    resetWalk(LAST_RUNG_ONLY);
    markStepFailed("sonnet", 0, "k1477c wall");
    setPatientBackoffTimingsForTests({ maxRetries: 3, baseDelayMs: 5 });
    try {
      endpointStatus.nm = 1302;
      const r = await postMessage({ session: "k1477c" });
      expect(r.status).toBe(429);
      expect(r.headers.get("x-claudish-step-skip") ?? "").toContain("code=1302");
      expect(calls.nm).toBe(4); // the patience retried the nominal
      expect(calls.s0 ?? 0).toBe(0);
      expect(failoverLog.some((l) => l.includes("WALK sonnet one-shot"))).toBe(false);
    } finally {
      setPatientBackoffTimingsForTests(null);
    }
  }, 30_000);

  test("K1477d: CLAUDISH_FAILOVER_1302_PATIENCE=0 permits the last rung at once", async () => {
    await spin();
    resetWalk(LAST_RUNG_ONLY);
    process.env.CLAUDISH_FAILOVER_1302_PATIENCE = "0";
    endpointStatus.nm = 1302;
    const r = await postMessage({ session: "k1477d" });
    expect(r.status).toBe(200);
    expect(await r.text()).toContain("Hello from the cascade.");
    expect(calls.nm).toBe(1); // no patience: one call, no retry
    expect(calls.s0).toBe(1);
  }, 30_000);

  // #1481 review §4: the #781 kill switch alone no longer surfaces the bare
  // 429 when only the last rung is servable — the patience (default on) owns
  // that shape. Mutation: make hasNonLastWalkTarget answer true ⇒ the bare
  // 429 surfaces at once, red here.
  test("K1477e: CLAUDISH_FAILOVER_1302_WALK=0 with only the last rung servable — the nominal still waits", async () => {
    await spin();
    resetWalk(LAST_RUNG_ONLY);
    process.env.CLAUDISH_FAILOVER_1302_WALK = "0";
    setPatientBackoffTimingsForTests({ maxRetries: 3, baseDelayMs: 5 });
    try {
      endpointStatus.nm = 1302;
      const r = await postMessage({ session: "k1477e" });
      expect(r.status).toBe(429);
      expect(r.headers.get("x-claudish-step-skip") ?? "").toContain("code=1302");
      expect(calls.nm).toBe(4); // the patience retried the nominal
      expect(calls.s0 ?? 0).toBe(0); // never walked onto the last rung
    } finally {
      setPatientBackoffTimingsForTests(null);
    }
  }, 30_000);

  // Both switches at `0` is the pre-#781 shape: no walk, no patience — the
  // annotated 429 surfaces bare, the nominal called once.
  test("K1477g: both kill switches at 0 restore the bare annotated 429", async () => {
    await spin();
    resetWalk(LAST_RUNG_ONLY);
    process.env.CLAUDISH_FAILOVER_1302_WALK = "0";
    process.env.CLAUDISH_FAILOVER_1302_PATIENCE = "0";
    endpointStatus.nm = 1302;
    const r = await postMessage({ session: "k1477g" });
    expect(r.status).toBe(429);
    expect(r.headers.get("x-claudish-step-skip") ?? "").toContain("code=1302");
    expect(calls.nm).toBe(1); // no patience: one call, no retry
    expect(calls.s0 ?? 0).toBe(0); // no walk
    expect(failoverLog.some((l) => l.includes("WALK sonnet"))).toBe(false);
  }, 30_000);

  // #1481 review (measured on main at the real timings: an exhausted patience
  // >= 305 s is past the default 300 s walk budget, so the budget check is the
  // line a deploy actually prints). The budget is shrunk to 1 ms to put the
  // shrunk patience past it. Mutation: drop the concurrency note from the
  // budget line ⇒ red here.
  test("K1477f: past the walk budget, the skipped line names the 1302 and says the nominal waited", async () => {
    await spin();
    resetWalk(LAST_RUNG_ONLY);
    process.env.CLAUDISH_FAILOVER_WALK_BUDGET_MS = "1";
    setPatientBackoffTimingsForTests({ maxRetries: 3, baseDelayMs: 5 });
    try {
      endpointStatus.nm = 1302;
      const r = await postMessage({ session: "k1477f" });
      expect(r.status).toBe(429);
      expect(calls.nm).toBe(4); // the patience ran
      expect(calls.s0 ?? 0).toBe(0);
      const skipped = failoverLog.find((l) => l.includes("WALK sonnet skipped — budget"));
      expect(skipped).toBeDefined();
      expect(skipped).toContain("HTTP 429");
      expect(skipped).toContain("concurrency refusal (code 1302), the nominal waited (#1477)");
      expect(failoverLog.some((l) => l.includes("WALK sonnet withheld"))).toBe(false);
    } finally {
      delete process.env.CLAUDISH_FAILOVER_WALK_BUDGET_MS;
      setPatientBackoffTimingsForTests(null);
    }
  }, 30_000);

  // #1486 item 3: the budget note's other arm. With a non-last rung servable
  // the walk owns the refusal, so no patience runs; a 1 ms budget puts the
  // walk past it. The line names the 1302 and must NOT claim a wait that never
  // happened. Mutation: drop the patienceRanOn1302 branch (always "the nominal
  // waited") ⇒ red here.
  test("K1477h: past the walk budget, an annotated 429 drops the waited clause", async () => {
    await spin();
    armCascade(); // s0>s1: the walk owns the refusal — no patience runs
    process.env.CLAUDISH_FAILOVER_WALK_BUDGET_MS = "1";
    endpointStatus.nm = 1302;
    endpointDelayMs.nm = 10; // elapsed past the 1 ms budget is a fact of the run
    try {
      const r = await postMessage({ session: "k1477h" });
      expect(r.status).toBe(429);
      expect(calls.nm).toBe(1); // the walk owned it: no patience
      expect(calls.s0 ?? 0).toBe(0);
      expect(failoverLog.some((l) => l.includes("patient retry"))).toBe(false);
      const skipped = failoverLog.find((l) => l.includes("WALK sonnet skipped — budget"));
      expect(skipped).toBeDefined();
      expect(skipped).toContain("HTTP 429");
      expect(skipped).toContain("concurrency refusal (code 1302)");
      expect(skipped).not.toContain("the nominal waited");
      expect(failoverLog.some((l) => l.includes("WALK sonnet withheld"))).toBe(false);
    } finally {
      delete process.env.CLAUDISH_FAILOVER_WALK_BUDGET_MS;
    }
  }, 30_000);

  // ── #1545 — a BOUNDED #1477 patience releases the last rung ───────────────
  // `CLAUDISH_FAILOVER_1302_PATIENCE_MS` (read per request) caps the CUMULATIVE
  // backoff; when the bound removed a rung and the contention persisted the
  // request is marked and the walk site no longer withholds the last rung —
  // one paid attempt. Since #1646 the bound is ALSO a wall-clock deadline, so
  // the pins that count retries run a 50 ms base — nominal cumulative
  // 50/150/350 ms, a 250 ms bound keeps 2 retries with room for jitter and
  // elapsed time.

  test("K1545a: no bound (unset, empty, invalid, 0, negative) — the whole ladder, then withheld as before #1545", async () => {
    await spin();
    resetWalk(LAST_RUNG_ONLY);
    setPatientBackoffTimingsForTests({ maxRetries: 3, baseDelayMs: 5 });
    try {
      endpointStatus.nm = 1302;
      const forms: Array<string | undefined> = [undefined, "", "abc", "0", "-5"];
      let reference: string | undefined;
      for (const [i, form] of forms.entries()) {
        if (form === undefined) delete process.env[PATIENCE_BOUND];
        else process.env[PATIENCE_BOUND] = form;
        failoverLog = [];
        const nmBefore = calls.nm ?? 0;
        const r = await postMessage({ session: `k1545a-${i}` });
        expect(r.status).toBe(429);
        expect((calls.nm ?? 0) - nmBefore).toBe(4); // 1 + the WHOLE ladder of 3
        expect(calls.s0 ?? 0).toBe(0); // the last rung stays withheld
        const withheld = failoverLog.find((l) => l.includes("WALK sonnet withheld"));
        expect(withheld).toBeDefined();
        expect(withheld).toContain("the nominal waited instead");
        expect(failoverLog.some((l) => l.includes("bounded patience exhausted"))).toBe(false);
        // Same request, so the same line — byte for byte across the forms.
        if (reference === undefined) reference = withheld;
        else expect(withheld).toBe(reference);
      }
    } finally {
      delete process.env[PATIENCE_BOUND];
      setPatientBackoffTimingsForTests(null);
    }
  }, 30_000);

  // The pin #1545 names for its mutant: drop the bounded mark from the
  // withhold branch ⇒ withheld again (429, s0 never paid), red on calls.s0.
  test("K1545b: bound set, contention persists — the ladder stops at the bound, the last rung serves in ONE paid attempt", async () => {
    await spin();
    resetWalk(LAST_RUNG_ONLY);
    process.env[PATIENCE_BOUND] = "250";
    setPatientBackoffTimingsForTests({ maxRetries: 3, baseDelayMs: 50 });
    try {
      endpointStatus.nm = 1302;
      const r = await postMessage({ session: "k1545b" });
      expect(r.status).toBe(200);
      expect(await r.text()).toContain("Hello from the cascade.");
      expect(calls.nm).toBe(3); // 1 + 2 retries: 50 and 150 fit, 350 does not
      expect(calls.s0).toBe(1); // ONE paid attempt
      const exhausted = failoverLog.find((l) => l.includes("bounded patience exhausted —"));
      expect(exhausted).toBeDefined();
      expect(exhausted).toMatch(
        /bounded patience exhausted — (2\/3 retries fit within 250ms|deadline 250ms reached after 2\/3)/
      );
      expect(exhausted).toContain("HTTP 429");
      const line = failoverLog.find((l) => l.includes("[Failover] WALK sonnet one-shot"));
      expect(line).toBeDefined();
      expect(line).toContain("HTTP 429 on nominal");
      // the line a 155000 deploy counts
      expect(line).toContain("→ s0-ep@fake-s0 (step 0) (#1477 bounded patience 250ms exhausted)");
      expect(failoverLog.some((l) => l.includes("WALK sonnet withheld"))).toBe(false);

      // No failure state written (the walk's contract): a fresh session is
      // served by the nominal again, not pinned to s0.
      delete endpointStatus.nm;
      const r2 = await postMessage({ session: "k1545b-2" });
      expect(r2.status).toBe(200);
      expect(calls.nm).toBe(4);
      expect(calls.s0).toBe(1);
    } finally {
      delete process.env[PATIENCE_BOUND];
      setPatientBackoffTimingsForTests(null);
    }
  }, 30_000);

  test("K1545c: bound set, the nominal recovers INSIDE the bounded ladder — the nominal serves, no walk", async () => {
    await spin();
    resetWalk(LAST_RUNG_ONLY);
    process.env[PATIENCE_BOUND] = "250";
    setPatientBackoffTimingsForTests({ maxRetries: 3, baseDelayMs: 50 });
    try {
      statusSequence.nm = [1302, 1302, 200]; // recovers on the second retry
      const r = await postMessage({ session: "k1545c" });
      expect(r.status).toBe(200);
      expect(await r.text()).toContain("Hello from the cascade.");
      expect(calls.nm).toBe(3); // the last rung inside the bound
      expect(calls.s0 ?? 0).toBe(0);
      expect(failoverLog.some((l) => l.includes("WALK sonnet"))).toBe(false);
    } finally {
      delete process.env[PATIENCE_BOUND];
      setPatientBackoffTimingsForTests(null);
    }
  }, 30_000);

  // The mark releases the WITHHOLD — not the budget, and not the step
  // selection. Past the walk budget, or with no servable step, the client gets
  // the annotated 429 and the last rung is never paid.
  test("K1545d: bound set, the walk cannot run (past the budget / no servable step) — the annotated 429", async () => {
    await spin();
    resetWalk(LAST_RUNG_ONLY);
    process.env[PATIENCE_BOUND] = "250";
    setPatientBackoffTimingsForTests({ maxRetries: 3, baseDelayMs: 50 });
    try {
      // d1 — past the budget: the ladder was cut, the walk is still skipped.
      process.env.CLAUDISH_FAILOVER_WALK_BUDGET_MS = "1";
      endpointStatus.nm = 1302;
      let nmBefore = calls.nm ?? 0;
      const r1 = await postMessage({ session: "k1545d-1" });
      expect(r1.status).toBe(429);
      expect(r1.headers.get("x-claudish-step-skip") ?? "").toContain("code=1302");
      expect((calls.nm ?? 0) - nmBefore).toBe(3); // the bound cut the ladder
      expect(calls.s0 ?? 0).toBe(0);
      const skipped = failoverLog.find((l) => l.includes("WALK sonnet skipped — budget"));
      expect(skipped).toBeDefined();
      expect(skipped).toContain("HTTP 429");
      expect(skipped).toContain("concurrency refusal (code 1302), the nominal waited (#1477)");
      expect(failoverLog.some((l) => l.includes("WALK sonnet one-shot"))).toBe(false);

      // d2 — the budget back at its default, no servable step: same answer.
      delete process.env.CLAUDISH_FAILOVER_WALK_BUDGET_MS;
      failoverLog = [];
      resetWalk(LAST_RUNG_ONLY);
      markStepFailed("sonnet", 0, "k1545d wall");
      nmBefore = calls.nm ?? 0;
      const r2 = await postMessage({ session: "k1545d-2" });
      expect(r2.status).toBe(429);
      expect(r2.headers.get("x-claudish-step-skip") ?? "").toContain("code=1302");
      expect((calls.nm ?? 0) - nmBefore).toBe(3);
      expect(calls.s0 ?? 0).toBe(0);
      expect(failoverLog.some((l) => l.includes("WALK sonnet one-shot"))).toBe(false);
    } finally {
      delete process.env[PATIENCE_BOUND];
      delete process.env.CLAUDISH_FAILOVER_WALK_BUDGET_MS;
      setPatientBackoffTimingsForTests(null);
    }
  }, 30_000);

  // The patience kill switch outranks the bound: no ladder, so nothing to
  // bound — the #781 walk fires at once and its line carries no bound.
  test("K1545e: CLAUDISH_FAILOVER_1302_PATIENCE=0 outranks the bound — no patience runs at all", async () => {
    await spin();
    resetWalk(LAST_RUNG_ONLY);
    process.env[PATIENCE_BOUND] = "15";
    process.env.CLAUDISH_FAILOVER_1302_PATIENCE = "0";
    setPatientBackoffTimingsForTests({ maxRetries: 3, baseDelayMs: 5 });
    try {
      endpointStatus.nm = 1302;
      const r = await postMessage({ session: "k1545e" });
      expect(r.status).toBe(200);
      expect(calls.nm).toBe(1); // no patience: one call, no retry
      expect(calls.s0).toBe(1);
      const line = failoverLog.find((l) => l.includes("WALK sonnet one-shot"));
      expect(line).toBeDefined();
      expect(line).toContain("HTTP 429"); // the walk owned it: never converted
      expect(line).not.toContain("bounded patience");
    } finally {
      delete process.env[PATIENCE_BOUND];
      delete process.env.CLAUDISH_FAILOVER_1302_PATIENCE;
      setPatientBackoffTimingsForTests(null);
    }
  }, 30_000);

  // v15 scope (#1477 port): the patience is the 1302 class ALONE. A 503 on
  // the nominal is the #299-B overload walk's, taken at once — the bound
  // (which main applies to every patience) never enters: one nominal call,
  // no `[Overload]` line, no bounded suffix on the walk line.
  test("K1545f (v15 scope): a 503 on the nominal is outside the patience — walks at once, no bound applied", async () => {
    await spin();
    resetWalk(LAST_RUNG_ONLY);
    process.env[PATIENCE_BOUND] = "15";
    setPatientBackoffTimingsForTests({ maxRetries: 3, baseDelayMs: 5 });
    try {
      endpointStatus.nm = 503;
      const r = await postMessage({ session: "k1545f" });
      expect(r.status).toBe(200);
      expect(calls.nm).toBe(1); // the overload class is not the patience's
      expect(calls.s0).toBe(1);
      expect(failoverLog.some((l) => l.includes("[Overload]"))).toBe(false);
      const line = failoverLog.find((l) => l.includes("WALK sonnet one-shot"));
      expect(line).toBeDefined();
      expect(line).toContain("HTTP 503");
      expect(line).not.toContain("bounded patience");
    } finally {
      delete process.env[PATIENCE_BOUND];
      setPatientBackoffTimingsForTests(null);
    }
  }, 30_000);

  // The arithmetic at the PRODUCTION timings, paid nowhere. 155000 keeps 5
  // retries and the 5th is issued once 155 s have elapsed — inside the default
  // 300 s walk budget, so the walk runs.
  test("K1545g: the bound's arithmetic — 155000 keeps 5 retries, the last issued at 155 s, inside the default walk budget", () => {
    const production = { maxRetries: 6, baseDelayMs: 5000 };
    const cumulativeBefore = (rungs: number): number => {
      let total = 0;
      for (let i = 0; i < rungs; i++) total += Math.min(production.baseDelayMs * 2 ** i, 150000);
      return total;
    };
    expect([1, 2, 3, 4, 5, 6].map(cumulativeBefore)).toEqual([
      5000, 15000, 35000, 75000, 155000, 305000,
    ]);
    expect(patientRungsWithin(0, production)).toBe(6); // no bound: the whole ladder
    expect(patientRungsWithin(155000, production)).toBe(5);
    expect(cumulativeBefore(patientRungsWithin(155000, production))).toBe(155000);
    expect(cumulativeBefore(patientRungsWithin(155000, production))).toBeLessThan(300_000);
    // the cut is "exceeds", not "reaches": one millisecond less removes the 5th retry
    expect(patientRungsWithin(154999, production)).toBe(4);
    expect(patientRungsWithin(5000, production)).toBe(1); // exactly one rung fits
    expect(patientRungsWithin(4999, production)).toBe(0); // none fits
    // a bound the ladder never reaches removes nothing
    expect(patientRungsWithin(305000, production)).toBe(6);
    expect(patientRungsWithin(400000, production)).toBe(6);
  });

  // The same shape end to end, time-scaled 1/10: a 6-rung ladder on a 50 ms
  // base under a 2100 ms bound — 5 retries, the last at ~1.55 s — with the
  // walk budget left at its DEFAULT. The walk runs after the bounded patience
  // and the last rung serves.
  test("K1545h: a 6-rung ladder under a bound that removes its last rung — the walk runs at the DEFAULT budget and serves", async () => {
    await spin();
    resetWalk(LAST_RUNG_ONLY);
    delete process.env.CLAUDISH_FAILOVER_WALK_BUDGET_MS; // the default
    process.env[PATIENCE_BOUND] = "2100";
    setPatientBackoffTimingsForTests({ maxRetries: 6, baseDelayMs: 50 });
    try {
      endpointStatus.nm = 1302;
      const t0 = Date.now();
      const r = await postMessage({ session: "k1545h" });
      const waitedMs = Date.now() - t0;
      expect(r.status).toBe(200);
      expect(await r.text()).toContain("Hello from the cascade.");
      expect(calls.nm).toBe(6); // 1 + 5 retries: the sixth (cumulative 3150 ms) is past the bound
      expect(calls.s0).toBe(1);
      // nominal 1550 ms, plus at most 10 ms of jitter per rung (the test base's cap)
      expect(waitedMs).toBeGreaterThanOrEqual(1540);
      expect(waitedMs).toBeLessThan(5000);
      const line = failoverLog.find((l) => l.includes("WALK sonnet one-shot"));
      expect(line).toBeDefined();
      expect(line).toContain("(#1477 bounded patience 2100ms exhausted)");
      expect(failoverLog.some((l) => l.includes("WALK sonnet skipped"))).toBe(false);
    } finally {
      delete process.env[PATIENCE_BOUND];
      delete process.env.CLAUDISH_FAILOVER_WALK_BUDGET_MS;
      setPatientBackoffTimingsForTests(null);
    }
  }, 60_000);

  // A bound the whole ladder fits under removes nothing: not a bounded
  // exhaustion, so the last rung stays withheld.
  test("K1545i: a bound the whole ladder fits under is no bound — withheld as before, no release", async () => {
    await spin();
    resetWalk(LAST_RUNG_ONLY);
    process.env[PATIENCE_BOUND] = "700"; // full ladder plus jitter and elapsed time
    setPatientBackoffTimingsForTests({ maxRetries: 3, baseDelayMs: 50 });
    try {
      endpointStatus.nm = 1302;
      const r = await postMessage({ session: "k1545i" });
      expect(r.status).toBe(429);
      expect(calls.nm).toBe(4); // the WHOLE ladder of 3
      expect(calls.s0 ?? 0).toBe(0);
      const withheld = failoverLog.find((l) => l.includes("WALK sonnet withheld"));
      expect(withheld).toBeDefined();
      expect(withheld).toContain("the nominal waited instead");
      expect(failoverLog.some((l) => l.includes("bounded patience exhausted"))).toBe(false);
      expect(failoverLog.some((l) => l.includes("WALK sonnet one-shot"))).toBe(false);
    } finally {
      delete process.env[PATIENCE_BOUND];
      setPatientBackoffTimingsForTests(null);
    }
  }, 30_000);

  // The limit: a bound under the first rung removes the WHOLE ladder — no
  // retry is issued, the request is still marked bounded, the walk pays the
  // last rung at once.
  test("K1545j: a bound under the first rung removes the whole ladder — one nominal call, then the walk", async () => {
    await spin();
    resetWalk(LAST_RUNG_ONLY);
    process.env[PATIENCE_BOUND] = "1"; // the first retry would wait 5 ms
    setPatientBackoffTimingsForTests({ maxRetries: 3, baseDelayMs: 5 });
    try {
      endpointStatus.nm = 1302;
      const r = await postMessage({ session: "k1545j" });
      expect(r.status).toBe(200);
      expect(calls.nm).toBe(1); // no retry issued
      expect(calls.s0).toBe(1);
      const exhausted = failoverLog.find((l) => l.includes("bounded patience exhausted —"));
      expect(exhausted).toBeDefined();
      expect(exhausted).toContain("0/3 retries fit within 1ms");
      const line = failoverLog.find((l) => l.includes("WALK sonnet one-shot"));
      expect(line).toBeDefined();
      expect(line).toContain("HTTP 429 on nominal");
      expect(line).toContain("(#1477 bounded patience 1ms exhausted)");
    } finally {
      delete process.env[PATIENCE_BOUND];
      setPatientBackoffTimingsForTests(null);
    }
  }, 30_000);

  // ── #1646 — the bound is a WALL-CLOCK deadline from the attempt's start ────
  // Measured 11/12 on the hub: with 155000 the nominal pauses fit, but FIFO
  // admission and each retry's queue wait held the request ~340 s. Here the
  // upstream itself is slow (25 ms per answer, the queue wait's stand-in), so
  // the FIRST answer already lands past a 15 ms deadline — no rung is climbed
  // and the walk still serves the last rung in ONE paid attempt.

  test("K1646a: a slow nominal past the deadline climbs no rung — the walk serves the last rung in ONE paid attempt", async () => {
    await spin();
    resetWalk(LAST_RUNG_ONLY);
    process.env[PATIENCE_BOUND] = "15";
    setPatientBackoffTimingsForTests({ maxRetries: 3, baseDelayMs: 5 });
    try {
      endpointStatus.nm = 1302;
      endpointDelayMs.nm = 25;
      const r = await postMessage({ session: "k1646a" });
      expect(r.status).toBe(200);
      expect(calls.nm).toBe(1); // no retry: the deadline was already behind
      expect(calls.s0).toBe(1); // ONE paid attempt
      const exhausted = failoverLog.find((l) => l.includes("bounded patience exhausted —"));
      expect(exhausted).toBeDefined();
      expect(exhausted).toContain("deadline 15ms reached after 0/3 retries");
      expect(exhausted).toContain("(#1646)");
      const line = failoverLog.find((l) => l.includes("WALK sonnet one-shot"));
      expect(line).toBeDefined();
      expect(line).toContain("HTTP 429 on nominal");
      expect(line).toContain("(#1477 bounded patience 15ms exhausted)");
      expect(failoverLog.some((l) => l.includes("WALK sonnet withheld"))).toBe(false);
    } finally {
      delete process.env[PATIENCE_BOUND];
      setPatientBackoffTimingsForTests(null);
    }
  }, 30_000);

  test("K1646b: a pause crossing the deadline stops before the retry", async () => {
    await spin();
    resetWalk(LAST_RUNG_ONLY);
    process.env[PATIENCE_BOUND] = "300";
    setPatientBackoffTimingsForTests({ maxRetries: 3, baseDelayMs: 100 });
    try {
      endpointStatus.nm = 1302;
      endpointDelayMs.nm = 60;
      const t0 = Date.now();
      const r = await postMessage({ session: "k1646b" });
      const waitedMs = Date.now() - t0;
      expect(r.status).toBe(200);
      expect(calls.nm).toBe(2); // initial attempt and one retry, never the crossing rung
      expect(calls.s0).toBe(1);
      expect(waitedMs).toBeLessThan(450);
      expect(failoverLog.some((l) => l.includes("deadline 300ms reached after 1/3 retries"))).toBe(
        true
      );
      const line = failoverLog.find((l) => l.includes("WALK sonnet one-shot"));
      expect(line).toBeDefined();
      expect(line).toContain("(#1477 bounded patience 300ms exhausted)");
    } finally {
      delete process.env[PATIENCE_BOUND];
      setPatientBackoffTimingsForTests(null);
    }
  }, 30_000);

  test("K1646c: a slow nominal cuts even when the nominal allowance fits the full ladder", async () => {
    await spin();
    resetWalk(LAST_RUNG_ONLY);
    process.env[PATIENCE_BOUND] = "100";
    setPatientBackoffTimingsForTests({ maxRetries: 3, baseDelayMs: 5 });
    try {
      endpointStatus.nm = 1302;
      endpointDelayMs.nm = 150;
      const r = await postMessage({ session: "k1646c" });
      expect(r.status).toBe(200);
      expect(calls.nm).toBe(1);
      expect(calls.s0).toBe(1);
      expect(failoverLog.some((l) => l.includes("deadline 100ms reached after 0/3 retries"))).toBe(
        true
      );
    } finally {
      delete process.env[PATIENCE_BOUND];
      setPatientBackoffTimingsForTests(null);
    }
  }, 30_000);

  test("K1646d: a delayed timer is checked again before issuing the retry", async () => {
    await spin();
    resetWalk(LAST_RUNG_ONLY);
    process.env[PATIENCE_BOUND] = "500";
    setPatientBackoffTimingsForTests({ maxRetries: 3, baseDelayMs: 50 });
    const random = spyOn(Math, "random").mockReturnValue(0);
    const original = globalThis.setTimeout;
    const timer = spyOn(globalThis, "setTimeout").mockImplementation(((
      fn: (...args: any[]) => void,
      ms?: number,
      ...args: unknown[]
    ) => original(fn, ms === 50 ? 650 : ms, ...args)) as typeof setTimeout);
    try {
      endpointStatus.nm = 1302;
      const r = await postMessage({ session: "k1646d" });
      expect(r.status).toBe(200);
      expect(calls.nm).toBe(1);
      expect(calls.s0).toBe(1);
      expect(failoverLog.some((l) => l.includes("deadline 500ms reached after 0/3 retries"))).toBe(
        true
      );
    } finally {
      timer.mockRestore();
      random.mockRestore();
      delete process.env[PATIENCE_BOUND];
      setPatientBackoffTimingsForTests(null);
    }
  }, 30_000);

  // #1239 — a liveness probe does not wait: its caller carries a bound of
  // its own (~90 s watchdog) that the patience outlasts. One nominal call,
  // the annotated 429 at once, no retry line.
  test("K1239: a liveness probe under a nominal 1302 answers at once — no patience", async () => {
    await spin();
    resetWalk(LAST_RUNG_ONLY);
    setPatientBackoffTimingsForTests({ maxRetries: 3, baseDelayMs: 5 });
    try {
      endpointStatus.nm = 1302;
      const r = await postMessage({
        session: "k1239",
        headers: { "x-claudish-probe": "1" },
      });
      expect(r.status).toBe(429);
      expect(r.headers.get("x-claudish-step-skip") ?? "").toContain("code=1302");
      expect(calls.nm).toBe(1); // no retry: the probe was exempted
      expect(calls.s0 ?? 0).toBe(0);
      expect(failoverLog.some((l) => l.includes("patient retry"))).toBe(false);
    } finally {
      setPatientBackoffTimingsForTests(null);
    }
  }, 30_000);

  // #2056 review, M8 (28/12) — the ladder's OWN stop. The caller answers a
  // departed client correctly either way, so a ladder that ignores the
  // departure (`stopped()` answering false) changes nothing the client sees:
  // its re-issue is refused by `attempt()`'s own gate (#1209 2/2), and the
  // upstream is still called once. What the mutant loses is time — it keeps
  // sleeping the remaining rungs (up to ~305 s in production) for nobody. So
  // this pin reads WHEN the answer is produced: when the FIRST pause ends,
  // never after the 1200 ms and 2400 ms pauses the mutant still sleeps.
  // Real clocks on purpose (K1646b reads the same way). The 600 ms base
  // leaves the departure room to land: this runtime surfaces a client's
  // close ~200 ms after it happened (`fork/client-gone-detect.ts`).
  test("K1477i (#2056 M8): a stream:false client that leaves during the FIRST pause — the ladder stops there, one upstream call", async () => {
    await spin();
    resetWalk(LAST_RUNG_ONLY);
    setPatientBackoffTimingsForTests({ maxRetries: 3, baseDelayMs: 600 });
    try {
      endpointStatus.nm = 1302;
      const ac = new AbortController();
      const pending = postMessage({ session: "k1477i", signal: ac.signal }).catch(
        () => null // expected — the client-side fetch rejects on abort
      );
      const seen = (needle: string) => failoverLog.some((l) => l.includes(needle));
      const untilSeen = async (needle: string, budgetMs: number): Promise<boolean> => {
        const until = performance.now() + budgetMs;
        while (!seen(needle) && performance.now() < until) {
          await new Promise((r) => setTimeout(r, 5));
        }
        return seen(needle);
      };
      // The first pause begins the moment its line is logged.
      expect(await untilSeen("patient retry 1/3", 5000)).toBe(true);
      await new Promise((r) => setTimeout(r, 100)); // mid-pause
      const tAbort = performance.now();
      ac.abort("client gone");
      // The cancellation site's own line marks the moment the handler answered.
      const answered = await untilSeen("left during the 1302 patience", 8000);
      const answeredAfterMs = performance.now() - tAbort;
      await pending;
      expect(answered).toBe(true);
      // ← THE PIN: the rest of the 600 ms pause (at most 720 ms with jitter,
      // less the 100 ms already slept), with room for the timer. The mutant
      // answers only after 1200 + 2400 ms more — past 4 s.
      expect(answeredAfterMs).toBeLessThan(800);
      expect(calls.nm).toBe(1); // the upstream was called once
      // One pause announced — none of the re-issues a ladder logs while it
      // keeps climbing for a client that is gone.
      expect(failoverLog.filter((l) => l.includes("patient retry "))).toHaveLength(1);
      expect(seen("patient retry fetch failed")).toBe(false);
    } finally {
      setPatientBackoffTimingsForTests(null);
    }
  }, 30_000);
});
