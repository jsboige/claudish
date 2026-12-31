/**
 * #565 — admission census through the REAL routes (v14 port, port-map row 1).
 *
 * Here the haiku role is config-armed role-wide, nominal `nm-ep` (declared
 * 262 144), cascade s0 (262 144) > s1 (262 144): a path where EVERY candidate
 * declares a window, so a ~300k-token request is doomed on all of them and the
 * census must refuse it at admission — zero upstream fetches, the refusal
 * answered as a RECOVERABLE turn (200 + factual text + the measured
 * `usage.input_tokens`) so the client's compaction gauge advances instead of
 * resending the identical body (the #79 `/compact` loop on main).
 *
 * WHAT THIS PINS THAT THE UNIT SUITE CANNOT: the WIRING. `context-admission.test.ts`
 * proves the DECISION given windows; this file proves the loop actually COLLECTS
 * them (nominal via resolveNominalTarget, steps via getFailoverRule, `role:`
 * delegation via modelMap), consults the registry the loader filled, and answers
 * on BOTH ingresses — `/v1/messages` and `/v1/chat/completions` funnel through
 * the same handleWithCascade, so the translated ingress is covered by
 * construction AND run for real (review 21/10 on main, non-blocking 3).
 *
 * Harness: the G6/G8 pattern — the REAL proxy on an ephemeral port, custom
 * endpoints registered through the proxy's own entry point (no config file
 * written, so a crashed run cannot overwrite a machine's real config), only the
 * outbound legs answered by a stubbed fetch. `[ContextAdmission]` markers are
 * captured off console.log (the census logs with forceConsole — operational
 * countable event, the same wire the fleet greps).
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setConfigFileOverride } from "./config-override.js";
import { resetFailoverForTests } from "./fork/failover.js";
import type { ClaudishProfileConfig } from "./profile-config.js";
import { ensureEndpointsRegistered } from "./providers/endpoint-registration.js";
import { clearRuntimeRegistry } from "./providers/runtime-providers.js";
import { createProxyServer } from "./proxy-server.js";
import type { ProxyServer } from "./types.js";

const realFetch = globalThis.fetch.bind(globalThis);
const realConsoleLog = console.log;

let calls: Record<string, number> = {};
let markerLog: string[] = [];
/** Endpoints refusing the prompt as too large (#681/#939: the size refusal
 *  that triggers the context-skip jump — census metadata says the window fits,
 *  the upstream says it does not). */
let overflowEndpoints = new Set<string>();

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
  "CLAUDISH_PROXY_KEY",
  "CLAUDISH_PROXY_KEY_PREVIOUS",
  "CLAUDISH_CAPTURE_DIR",
  "CLAUDISH_FAILOVER_HAIKU",
  "CLAUDISH_FAILOVER_HAIKU_LABEL",
  "CLAUDISH_FAILOVER_HAIKU_DIRECTION",
  "CLAUDISH_FAILOVER_HAIKU_NOTE",
  "CLAUDISH_FAILOVER_ACTIVE",
  "CLAUDISH_FAILOVER_AUTO",
  "CLAUDISH_FAILOVER_ARM_AFTER",
  "CLAUDISH_FAILOVER_SONNET",
  "CLAUDISH_CONTEXT_ADMISSION",
  "CLAUDISH_MACHINE_NOMINAL",
];
const savedEnv: Record<string, string | undefined> = {};

let activeProxy: ProxyServer | null = null;

function healthySSE(): Response {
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

const fakeEp = (name: string, extra: Record<string, unknown> = {}) => ({
  kind: "simple",
  url: `http://fake.invalid/${name}/v1`,
  format: "openai",
  apiKey: "test-key",
  ...extra,
});

/** The vLLM context-overflow 400 the #431/#681 family classifies as a size
 *  skip (same body shape as the failover-route file's #431 pins). */
function contextOverflow(): Response {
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

/** Every candidate on the armed path declares 262 144, except `bare-ep`
 *  (declares nothing — the stand-down candidate) and `small-ep` (32 768).
 *  The c*-ep set is #939's: a haiku path capped at 128k (ch 100k, c0 100k,
 *  cd 128k) one jump away from a sonnet path that fits (cs/cn 400k). */
function registerFakeEndpoints(): void {
  const customEndpoints: Record<string, ReturnType<typeof fakeEp>> = {
    "nm-ep": fakeEp("nm", { contextLimit: 262144 }),
    "s0-ep": fakeEp("s0", { contextLimit: 262144 }),
    "s1-ep": fakeEp("s1", { contextLimit: 262144 }),
    "small-ep": fakeEp("sm", { contextLimit: 32768 }),
    "bare-ep": fakeEp("bare"),
    "ch-ep": fakeEp("ch", { contextLimit: 100_000 }),
    "c0-ep": fakeEp("c0", { contextLimit: 100_000 }),
    "cd-ep": fakeEp("cd", { contextLimit: 128_000 }),
    "cs-ep": fakeEp("cs", { contextLimit: 400_000 }),
    "cn-ep": fakeEp("cn", { contextLimit: 400_000 }),
    // #1490 — this machine's OWN sonnet nominal: a wider window than the
    // fleet's sonnet path (400k), so the census that weighs it stands the
    // refusal down on a request the fleet's windows could not take.
    "own-ep": fakeEp("own", { contextLimit: 900_000 }),
  };
  ensureEndpointsRegistered({
    config: {
      version: "1.0.0",
      defaultProfile: "default",
      profiles: {},
      customEndpoints,
    } as unknown as ClaudishProfileConfig,
    force: true,
  });
}

/** haiku cascade s0 > s1, AUTO arm — the nominal serves attempt 0 and the
 *  cascade arms only after a qualifying refusal (main's K-series semantics:
 *  the census's zero-call claims are about the REFUSAL, not the arm). */
function cascadeEnv(extra: Record<string, string> = {}): Record<string, string> {
  return {
    CLAUDISH_FAILOVER_HAIKU: "s0-ep@fake-s0>s1-ep@fake-s1",
    CLAUDISH_FAILOVER_AUTO: "1",
    CLAUDISH_FAILOVER_ARM_AFTER: "1",
    ...extra,
  };
}

async function postMessage(
  opts: { content?: string; stream?: boolean; path?: string; model?: string; machine?: string } = {}
): Promise<Response> {
  return realFetch(`${activeProxy!.url}${opts.path ?? "/v1/messages"}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "anthropic-version": "2023-06-01",
      // #1490 — the seat this request comes from; the machine's own nominal
      // is only weighed when the request carries it.
      ...(opts.machine ? { "x-claudish-machine": opts.machine } : {}),
    },
    body: JSON.stringify({
      model: opts.model ?? "claude-haiku-4-5",
      max_tokens: 64,
      stream: opts.stream ?? false,
      messages: [{ role: "user", content: opts.content ?? "say hi" }],
    }),
  });
}

const messageText = (msg: any): string =>
  (msg?.content ?? []).map((b: any) => (b?.type === "text" ? b.text : "")).join("\n");

beforeEach(() => {
  calls = { nm: 0, s0: 0, s1: 0, sm: 0, bare: 0, ch: 0, c0: 0, cd: 0, cs: 0, cn: 0, own: 0 };
  markerLog = [];
  overflowEndpoints = new Set();
  registerFakeEndpoints();
  for (const k of SANDBOX_ENV_KEYS) {
    savedEnv[k] = process.env[k];
    delete process.env[k];
  }
  globalThis.fetch = (async (input: any) => {
    const url = typeof input === "string" ? input : String(input?.url ?? input?.href ?? "");
    if (!url.startsWith("http://fake.invalid/")) {
      // Background warmers (pricing / catalog / recommended) and anything else.
      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
    }
    // #651 (K30) — the boot derivation probe. Answered for every endpoint (the
    // stub cannot know which opted in); it counts under the SAME drv tag as the
    // endpoint's chat leg, so the K30 pin's `calls.drv === 1` means "exactly
    // one probe, zero chat round-trip" in one number — the mutation (boot call
    // removed) makes the pin fail on TWO counts: no probe AND a chat call.
    if (url.endsWith("/v1/models")) {
      const tag = url.slice("http://fake.invalid/".length).split("/")[0].slice(0, 4);
      calls[tag] = (calls[tag] ?? 0) + 1;
      return new Response(JSON.stringify({ data: [{ id: "fake-drv", max_model_len: 2000 }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    const which = url.slice("http://fake.invalid/".length).split("/")[0].slice(0, 4);
    calls[which] = (calls[which] ?? 0) + 1;
    if (overflowEndpoints.has(which)) return contextOverflow();
    return healthySSE();
  }) as typeof fetch;
  console.log = ((...args: any[]) => {
    const text = args.map((a) => (typeof a === "string" ? a : String(a))).join(" ");
    for (const line of text.split("\n")) {
      if (line.includes("[ContextAdmission]") || line.includes("[Failover]")) markerLog.push(line);
    }
    realConsoleLog(...args);
  }) as any;
});

afterEach(async () => {
  console.log = realConsoleLog;
  globalThis.fetch = realFetch;
  if (activeProxy) {
    await activeProxy.shutdown();
    activeProxy = null;
  }
  for (const k of SANDBOX_ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  resetFailoverForTests();
  clearRuntimeRegistry();
  // K30: the config override is per-test state too — a leaked one would feed the
  // next test a drv/nodrv file instead of the shape its own spin() registered.
  setConfigFileOverride(null);
});

/** Spin the real proxy, then arm the cascade for it (the module reads failover
 *  state per request, so re-initialising after startup is the honest shape). */
async function spin(
  modelMap: Record<string, string>,
  env: Record<string, string> = cascadeEnv()
): Promise<void> {
  // Cascades live in process.env: the proxy's own initFailover() reads them at
  // spin, so a SECOND role's rule (A6) is wired exactly like the fleet's.
  Object.assign(process.env, env);
  activeProxy = await createProxyServer(0, undefined, undefined, false, undefined, modelMap, {
    callerAuth: "network",
    quiet: true,
  });
  // The module reads failover state per request — re-initialising after
  // startup is the honest shape (and arms the same env for the serve).
  resetFailoverForTests(env);
}

describe("#565 — admission census through the real /v1/messages route", () => {
  test("A1: oversized prompt on a fully-declared path → labeled recovery turn, ZERO upstream calls", async () => {
    await spin({ haiku: "nm-ep@fake-nom" });
    const r = await postMessage({ content: "x".repeat(1_200_000) }); // est ≈ 300k
    expect(r.status).toBe(200);
    const msg = await r.json();
    const text = messageText(msg);
    expect(text).toContain("exceeds every declared context window");
    expect(text).toContain("262144"); // the numbers, not provider jargon
    // The recoverable turn: the gauge advances with the MEASURED size.
    expect(msg?.usage?.input_tokens).toBeGreaterThan(262_144);
    // The whole point: no round-trip on any candidate.
    expect(calls.nm).toBe(0);
    expect(calls.s0).toBe(0);
    expect(calls.s1).toBe(0);
    expect(markerLog.some((l) => l.includes("[ContextAdmission] REFUSE"))).toBe(true);
  }, 30_000);

  test("A1b (stream:true): the same refusal is a well-formed SSE turn ending in message_stop", async () => {
    await spin({ haiku: "nm-ep@fake-nom" });
    const r = await postMessage({ content: "x".repeat(1_200_000), stream: true });
    expect(r.status).toBe(200);
    const raw = await r.text();
    expect(raw).toContain("event: message_start");
    expect(raw).toContain("event: message_stop"); // never-hang invariant
    expect(raw).toContain("exceeds every declared context window");
    expect(calls.nm).toBe(0);
  }, 30_000);

  test("A1c (/v1/chat/completions): the translated ingress refuses at admission too — zero upstream calls, [DONE]-terminated", async () => {
    await spin({ haiku: "nm-ep@fake-nom" });
    // A concrete declared model with no role — the census weighs the nominal
    // alone on this path, which declares 262 144.
    const r = await realFetch(`${activeProxy!.url}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "nm-ep@fake-nom",
        stream: true,
        messages: [{ role: "user", content: "x".repeat(1_200_000) }], // est ≈ 300k
      }),
    });
    expect(r.status).toBe(200);
    const raw = await r.text();
    // A well-formed OpenAI SSE stream that TERMINATES — never a hung stream.
    expect(raw).toContain("data: ");
    expect(raw.trimEnd().endsWith("data: [DONE]")).toBe(true);
    expect(raw).toContain("exceeds every declared context window");
    expect(calls.nm).toBe(0);
  }, 30_000);

  test("A2 (hub 22/10): an UNDECLARED candidate on the path stands the census down — it serves", async () => {
    // The shape that blocked a CoursIA-2 session at ~270k tokens: the nominal
    // declares nothing while the steps all declare — refusing on the declared
    // subset would veto a candidate the census cannot see, `/compact` with it.
    await spin({ haiku: "bare-ep@fake-bare" }, cascadeEnv());
    const r = await postMessage({ content: "x".repeat(1_200_000) }); // est ≈ 300k
    expect(r.status).toBe(200);
    expect(await responseText(r)).not.toContain("exceeds every declared context window");
    expect(calls.bare).toBe(1); // the undeclared nominal got its chance
    expect(markerLog.some((l) => l.includes("[ContextAdmission] REFUSE"))).toBe(false);
  }, 30_000);

  test("A3: the LARGEST declared window decides — a servable prompt is not refused by a small step", async () => {
    // Path: nominal nm-ep (262 144) > small-ep (32 768) > s1-ep (262 144);
    // prompt est ≈ 100k — under the LARGEST, so the census stands down even
    // though small-ep alone is too small. The unit suite pins the arithmetic;
    // this pins that the wiring really collects EVERY step's window.
    await spin(
      { haiku: "nm-ep@fake-nom" },
      cascadeEnv({ CLAUDISH_FAILOVER_HAIKU: "small-ep@fake-sm>s1-ep@fake-s1" })
    );
    const r = await postMessage({ content: "x".repeat(400_000) }); // est ≈ 100k
    expect(r.status).toBe(200);
    expect(markerLog.some((l) => l.includes("[ContextAdmission] REFUSE"))).toBe(false);
    expect(calls.nm).toBe(1); // AUTO arm: the nominal serves attempt 0
  }, 30_000);

  test("A5: an UNDECLARED STEP stands the census down too — the mirror of A2 at the step position", async () => {
    // A2 proved the nominal's absence of a declaration protects the path;
    // this proves the census really walks the STEPS: nominal nm-ep declares
    // 262 144 and step 0 (bare-ep) declares nothing — the ~300k request is
    // over the nominal's window but the path is not doomed, so it serves.
    // A port that collected only the nominal would refuse here.
    await spin(
      { haiku: "nm-ep@fake-nom" },
      cascadeEnv({ CLAUDISH_FAILOVER_HAIKU: "bare-ep@fake-bare>s1-ep@fake-s1" })
    );
    const r = await postMessage({ content: "x".repeat(1_200_000) }); // est ≈ 300k
    expect(r.status).toBe(200);
    expect(markerLog.some((l) => l.includes("[ContextAdmission] REFUSE"))).toBe(false);
    expect(calls.nm).toBe(1); // AUTO arm: the declared nominal serves attempt 0
  }, 30_000);

  test("A6: a role:<r> step is weighed as r's WHOLE path — r's UNDECLARED nominal stands the census down", async () => {
    // CR ai-01 6680514571 — the 22/10 shape at the delegation position:
    // haiku's cascade delegates to sonnet (role:sonnet), sonnet's NOMINAL is
    // bare-ep (declares nothing — it may take the request) while every other
    // candidate declares 262 144. Request est ≈ 300k: over every DECLARED
    // window, but the path is not doomed, so it must SERVE. A port that weighs
    // only the delegated role's STEPS (deleting the modelMap collectWindow in
    // proxy-server.ts) refuses here — the mutation this pin exists to kill.
    await spin(
      { haiku: "nm-ep@fake-nom", sonnet: "bare-ep@fake-bare" },
      {
        ...cascadeEnv({ CLAUDISH_FAILOVER_HAIKU: "role:sonnet>s1-ep@fake-s1" }),
        CLAUDISH_FAILOVER_SONNET: "s0-ep@fake-s0",
      }
    );
    const r = await postMessage({ content: "x".repeat(1_200_000) }); // est ≈ 300k
    expect(r.status).toBe(200);
    expect(markerLog.some((l) => l.includes("[ContextAdmission] REFUSE"))).toBe(false);
    expect(calls.nm).toBe(1); // AUTO arm: the declared nominal serves attempt 0
  }, 30_000);

  test("A4: kill switch CLAUDISH_CONTEXT_ADMISSION=0 restores today's behaviour", async () => {
    // A1's fully-declared path, which the census would refuse. The kill switch
    // is read from process.env per request (re-read, like every CLAUDISH_*
    // knob), so the honest shape is the env var itself, not the failover env.
    await spin({ haiku: "nm-ep@fake-nom" });
    process.env.CLAUDISH_CONTEXT_ADMISSION = "0";
    const r = await postMessage({ content: "x".repeat(1_200_000) });
    expect(r.status).toBe(200);
    expect(calls.nm).toBe(1); // the nominal pays the round-trip the census would have saved
    expect(markerLog.some((l) => l.includes("[ContextAdmission] REFUSE"))).toBe(false);
  }, 30_000);
});

// ---------------------------------------------------------------------------
// #651 (v14 port of main's K30) — a window derived from the endpoint's OWN
// /v1/models catalog acts at admission, and the probe runs exactly once at boot.
//
// Main's K30 lives in proxy-server-step-skip-route.test.ts (a file the landing
// plan lists as a 13-loud modify/delete) and pins the handler-level derived
// short-circuit plus its #431 skip header. v14 has NO such short-circuit yet
// (`getDerivedContextLimit` has no consumer — that is the learned-caps row):
// the derived value acts through the #565 CENSUS, which reads the DECLARED
// registry entry the derivation overwrote (proxy-server.ts collectWindow).
// Same measurement, different seam — this file is where that seam is pinned.
//
// AC (ai-01 c.6790783245): an opt-in endpoint + an undeclared witness, exactly
// one /v1/models probe after createProxyServer; mutation — the
// deriveContextLimits(config) call in createProxyServer removed → RED,
// restored → GREEN. The census refusal rides the derived number, so removing
// the derivation un-refuses the oversized body and flips the whole pin.
// ---------------------------------------------------------------------------

describe("#651 (K30 v14) — a derived window acts at admission; one boot probe per opt-in endpoint", () => {
  /** Boot the real proxy against an override config file (never the machine's
   *  ~/.claudish/config.json) carrying one opt-in endpoint and one witness that
   *  declares nothing. loadConfig() is a real read inside createProxyServer —
   *  the only seam that makes the probe count honest. */
  async function spinWithDerivedConfig(): Promise<void> {
    const dir = mkdtempSync(join(tmpdir(), "claudish-k30-config-"));
    const file = join(dir, "config.json");
    writeFileSync(
      file,
      JSON.stringify({
        version: "1.0.0",
        defaultProfile: "default",
        profiles: {},
        customEndpoints: {
          "drv-ep": {
            kind: "simple",
            url: "http://fake.invalid/drv/v1",
            format: "openai",
            apiKey: "test-key",
            deriveContextLimit: true,
          },
          "nodrv-ep": {
            kind: "simple",
            url: "http://fake.invalid/ndr/v1",
            format: "openai",
            apiKey: "test-key",
          },
        },
      }),
      "utf-8"
    );
    setConfigFileOverride(file);
    // The stub's default branch counts the drv/ndr tags from the URL prefix,
    // exactly like nm/s0/s1 above — no extra plumbing for the chat legs.
    activeProxy = await createProxyServer(0, undefined, undefined, false, undefined, undefined, {
      callerAuth: "network",
      quiet: true,
    });
    // No cascade armed: a bare provider@model nominal IS its own census path.
    resetFailoverForTests({});
  }

  test("K30: one probe at boot; the derived window refuses the oversized body with zero chat round-trip; the witness serves", async () => {
    await spinWithDerivedConfig();

    // Exactly one endpoint opted in → exactly one /v1/models probe at startup.
    // Mutating the boot call away flips this to 0 — the ai-01 AC.
    expect(calls.drv).toBe(1);

    // est ≈ 10k tokens against the 2 000-token window the stub's catalog states
    // (answered by the local stub below): over the largest (only) declared
    // window by far more than the census margin → refuse at admission.
    const big = "x".repeat(40_000);
    const r = await postMessage({ model: "drv-ep@fake-drv", content: big });
    expect(r.status).toBe(200); // the recoverable turn, never a bare 400
    const text = await responseText(r);
    expect(text).toContain("exceeds every declared context window");
    expect(text).toContain("2000"); // the DERIVED number, not a config literal
    // The second probe count stays 1 — the refusal paid no new catalog call.
    expect(calls.drv).toBe(1);
    expect(markerLog.some((l) => l.includes("[ContextAdmission] REFUSE"))).toBe(true);

    // Witness: the same oversized body on the endpoint that declares nothing
    // falls open and reaches upstream — the derived window is a measurement on
    // one endpoint, never a policy on the route.
    const r2 = await postMessage({ model: "nodrv-ep@fake-ndr", content: big });
    expect(r2.status).toBe(200);
    expect(await responseText(r2)).not.toContain("exceeds every declared context window");
    expect(calls.ndr).toBeGreaterThanOrEqual(1);
    // The witness never opted in: still exactly ONE probe in the whole run.
    expect(calls.drv).toBe(1);
  }, 30_000);
});

async function responseText(r: Response): Promise<string> {
  const msg = await r.json();
  return messageText(msg);
}

// ---------------------------------------------------------------------------
// #939 — the admission census weighs the sonnet path when the #681 jump could
// fire (v14 port of main's C1/C2). Decision (a) on the issue: when
// sonnetJumpTarget() holds for this request (non-sonnet walk + sonnet rule
// with ≥1 step + mapped nominal — the SAME predicate the loop consults at its
// first context skip, one helper for both sites), the #565 census also weighs
// resolveNominalTarget(sonnetNominal) plus collectSteps("sonnet"). Only
// candidates are added, never removed, so with no jump target the census is
// exactly #565's conservative refusal. Mutation proofs: drop the
// sonnet-weighing block ⇒ C1 red (the request is refused at admission naming
// 128000 and never reaches the jump); drop the shared predicate's
// step/nominal conditions at the census site only ⇒ C2 stays green but C1's
// shape no longer matches the loop's (drift — the reason the predicate is one
// helper).
// ---------------------------------------------------------------------------

describe("#939 — census + jump: an all-declared origin path narrower than the sonnet path no longer refuses", () => {
  /** The issue's repro with numbers, on the DEDICATED c*-ep endpoints: the
   * haiku path is ALL-declared (ch 100k, c0 100k, cd 128k) and the request
   * is ~300k — doomed on every haiku candidate. The sonnet path (cn 400k,
   * cs 400k) fits it, one #681 jump away. Est ≈ 300k: above 128k, below
   * 400k — the exact bracket. The DECLARED windows are census metadata; the
   * size refusal comes from the upstream (scripted vLLM 400, J1's family). */
  const BIG = "x".repeat(1_200_000); // est ≈ 300k tokens
  const MAP: Record<string, string> = { sonnet: "cn-ep@fake-cn", haiku: "ch-ep@fake-ch" };
  const HAIKU_CASCADE = "c0-ep@fake-c0>cd-ep@fake-cd";

  test("C1: origin all-declared-and-smaller + jump target fits → ADMITTED, served by the jump", async () => {
    await spin(MAP, {
      CLAUDISH_FAILOVER_HAIKU: HAIKU_CASCADE,
      CLAUDISH_FAILOVER_SONNET: "cs-ep@fake-cs",
      CLAUDISH_FAILOVER_ACTIVE: "haiku,sonnet",
    });
    // The declared 100k on c0 is CENSUS metadata; the refusal itself comes
    // from the upstream (the vLLM 400, same family as J1) — a fresh prefix
    // carries no learned cap, so the #651 guard would not short-circuit it.
    overflowEndpoints = new Set(["c0"]);

    const r = await postMessage({ model: "claude-haiku-4-5", content: BIG });

    // THE PIN: admitted (the sonnet windows are weighed), then the #681 jump
    // serves it — the very path the pre-#939 census used to refuse naming
    // 128000 while a 400k window sat one jump away.
    expect(r.status).toBe(200);
    const text = await responseText(r);
    expect(text).not.toContain("exceeds every declared context window");
    expect(text).toContain("served by **cs-ep@fake-cs**"); // the jump target served
    expect(calls.c0).toBe(1); // paid exactly once, refused on size
    expect(calls.cs).toBe(1); // sonnet[0], the jump's first servable step — SERVES
    expect(calls.cd).toBe(0); // the narrower rungs are never paid
    expect(calls.ch).toBe(0); // armed: no nominal detour
    expect(calls.cn).toBe(0); // armed sonnet: the step, not the nominal
    expect(markerLog.some((l) => l.includes("ROLE-JUMP sonnet"))).toBe(true);
    expect(markerLog.some((l) => l.includes("[ContextAdmission] REFUSE"))).toBe(false);
  }, 30_000);

  test("C2: same shape, NO sonnet rule (jump disabled) → the census refuses AS TODAY", async () => {
    // The shared predicate is the gate: with no sonnet rule there is no jump
    // target, the census must weigh the haiku path alone, and the #565
    // conservative refusal stands — the number it names is the largest
    // declared window on the ORIGIN path (128000), zero upstream calls.
    await spin(MAP, {
      CLAUDISH_FAILOVER_HAIKU: HAIKU_CASCADE,
      CLAUDISH_FAILOVER_SONNET: "", // no sonnet rule: the jump cannot fire
      CLAUDISH_FAILOVER_ACTIVE: "haiku",
    });
    // MAP's sonnet nominal is still MAPPED — mapping alone must not weigh.

    const r = await postMessage({ model: "claude-haiku-4-5", content: BIG });

    expect(r.status).toBe(200); // the recoverable turn, never a bare 400 (#79)
    const text = await responseText(r);
    expect(text).toContain("exceeds every declared context window");
    expect(text).toContain("128000"); // the largest window on the origin path
    expect(calls.c0).toBe(0); // not one round-trip, on any candidate
    expect(calls.cd).toBe(0);
    expect(calls.ch).toBe(0);
    expect(calls.cs).toBe(0);
    expect(markerLog.some((l) => l.includes("[ContextAdmission] REFUSE"))).toBe(true);
    expect(markerLog.some((l) => l.includes("ROLE-JUMP sonnet"))).toBe(false);
  }, 30_000);
});

// ---------------------------------------------------------------------------
// #1490 × #939 — the admission census weighs the MACHINE's own nominal after
// the #681 jump.
//
// The seat declares its own sonnet nominal (`CLAUDISH_MACHINE_NOMINAL=
// sonnet@<machine>=own-ep@fake-own`, 900k) while the FLEET's sonnet path
// declares 400k. The request is ~500k: over every fleet window, under the
// machine's own. The jump target exists (a sonnet rule + a mapped nominal), so
// the census weighs the sonnet path — and on THIS seat it weighs that seat's
// own nominal too (#1490's `collectWindow(jumpMachineNominal)`).
//
// The pin is a difference, not a number: WITHOUT that weight the census
// refuses at 400k and the request never reaches the jump (zero upstream
// calls); WITH it the request is admitted, pays the haiku nominal once, is
// refused on size by the upstream, and the #681 jump serves it.
//
// Mutation proof: the `if (jumpMachineNominal) collectWindow(jumpMachineNominal)`
// line removed from proxy-server.ts ⇒ the census refuses ⇒ "REFUSE" in the log,
// no upstream call, no jump ⇒ this pin goes red.
// ---------------------------------------------------------------------------

describe("#1490 × #939 — the census weighs the machine's own nominal after the #681 jump", () => {
  const BIG = "x".repeat(2_000_000); // est ≈ 500k tokens: over 400k, under 900k
  const MAP: Record<string, string> = { sonnet: "cn-ep@fake-cn", haiku: "ch-ep@fake-ch" };
  const HAIKU_CASCADE = "c0-ep@fake-c0>cd-ep@fake-cd";
  const SEAT = "myia-po-2027";

  test("C3: on a seat with its own nominal, the jump's census admits what the fleet's windows could not take", async () => {
    await spin(MAP, {
      CLAUDISH_FAILOVER_HAIKU: HAIKU_CASCADE,
      CLAUDISH_FAILOVER_SONNET: "cs-ep@fake-cs",
      CLAUDISH_FAILOVER_ACTIVE: "haiku,sonnet",
      // The seat's own sonnet nominal — a wider window than the fleet's.
      CLAUDISH_MACHINE_NOMINAL: `sonnet@${SEAT}=own-ep@fake-own`,
    });
    // The declared windows are census metadata; the refusal comes from the
    // upstream (the vLLM 400) — same family as C1.
    overflowEndpoints = new Set(["c0"]);

    const r = await postMessage({ model: "claude-haiku-4-5", content: BIG, machine: SEAT });

    expect(r.status).toBe(200);
    const text = await responseText(r);
    // THE PIN: admitted — the machine's own nominal is in the census.
    expect(text).not.toContain("exceeds every declared context window");
    expect(markerLog.some((l) => l.includes("[ContextAdmission] REFUSE"))).toBe(false);
    // …and the jump really happened (the census weighing the sonnet path
    // is what let the request reach it).
    expect(markerLog.some((l) => l.includes("ROLE-JUMP sonnet"))).toBe(true);
    expect(calls.c0).toBe(1); // the haiku nominal paid exactly once, refused on size
    expect(calls.cs).toBe(1); // the jump's first servable step served it
    expect(calls.cd).toBe(0); // the narrower rungs are never paid
    expect(calls.own).toBe(0); // the seat's own nominal is a CENSUS window here
  }, 30_000);

  test("C3b: the same seat, WITHOUT its own nominal — the census refuses at the fleet's window", async () => {
    // The witness: same request, same seat, no override. The census weighs
    // the fleet's sonnet path only (400k) ⇒ 500k is over it ⇒ the refusal
    // comes back at admission and nothing is paid. This is what the pin above
    // would degenerate into if the machine's own nominal were not weighed.
    await spin(MAP, {
      CLAUDISH_FAILOVER_HAIKU: HAIKU_CASCADE,
      CLAUDISH_FAILOVER_SONNET: "cs-ep@fake-cs",
      CLAUDISH_FAILOVER_ACTIVE: "haiku,sonnet",
    });
    overflowEndpoints = new Set(["c0"]);

    const r = await postMessage({ model: "claude-haiku-4-5", content: BIG, machine: SEAT });

    expect(r.status).toBe(200);
    const text = await responseText(r);
    expect(text).toContain("exceeds every declared context window");
    expect(text).toContain("400000"); // the fleet's largest declared window
    expect(calls.c0).toBe(0); // not one round-trip, on any candidate
    expect(calls.cs).toBe(0);
    expect(calls.own).toBe(0);
    expect(markerLog.some((l) => l.includes("[ContextAdmission] REFUSE"))).toBe(true);
    expect(markerLog.some((l) => l.includes("ROLE-JUMP sonnet"))).toBe(false);
  }, 30_000);
});
