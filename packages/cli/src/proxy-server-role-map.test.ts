import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { getActiveFailovers, getSessionDwellPinForTests, resetFailoverForTests } from "./fork/failover.js";
import {
  createProxyServer,
  isNativeTarget,
  isScopedPinTarget,
  noAnthropicDecision,
  resolveNativeModelPin,
  resolveRoleMappedModel,
  roleOfRequest,
} from "./proxy-server.js";
import type { RoleModelMap } from "./proxy-server.js";
import { sandboxedHomePath } from "./test-support/sandboxed-home-path.js";
import type { ProxyServer } from "./types.js";

const modelMap = {
  opus: "claude-opus-5",
  sonnet: "glm@glm-5.3",
  haiku: "mmc@MiniMax-M3",
  fable: "cx@gpt-6-astra",
};

describe("resolveRoleMappedModel", () => {
  test("maps every Fable version to the configured role target", () => {
    expect(resolveRoleMappedModel("claude-fable-5", modelMap)).toBe("cx@gpt-6-astra");
    expect(resolveRoleMappedModel("claude-fable-5-1", modelMap)).toBe("cx@gpt-6-astra");
    expect(resolveRoleMappedModel("claude-fable-6", modelMap)).toBe("cx@gpt-6-astra");
  });

  test("preserves existing role mappings", () => {
    expect(resolveRoleMappedModel("claude-opus-5", modelMap)).toBe("claude-opus-5");
    expect(resolveRoleMappedModel("claude-sonnet-5", modelMap)).toBe("glm@glm-5.3");
    expect(resolveRoleMappedModel("claude-haiku-4-5", modelMap)).toBe("mmc@MiniMax-M3");
  });

  test("does not map unrelated models", () => {
    expect(resolveRoleMappedModel("gpt-6-astra", modelMap)).toBeUndefined();
    expect(resolveRoleMappedModel("claude-fable-5-1", { ...modelMap, fable: undefined })).toBeUndefined();
  });
});

// The native lane historically ignored the version half of a role mapping: NativeHandler
// forwards payload.model verbatim, so `opus: "claude-opus-4-8"` classified the lane and
// pinned nothing (measured on the hub 2026-09-22: 6 487 native responses served as
// claude-opus-5 over 48 h while the map read claude-opus-4-8).
describe("resolveNativeModelPin", () => {
  const pinMap = { ...modelMap, opus: "claude-opus-5-5" };

  test("pins a native role request to the configured Anthropic version", () => {
    expect(resolveNativeModelPin("claude-opus-5", pinMap)).toBe("claude-opus-5-5");
    expect(resolveNativeModelPin("claude-opus-4-8", pinMap)).toBe("claude-opus-5-5");
    expect(resolveNativeModelPin("CLAUDE-OPUS-5", pinMap)).toBe("claude-opus-5-5");
  });

  test("never rewrites a no-op", () => {
    expect(resolveNativeModelPin("claude-opus-5-5", pinMap)).toBeUndefined();
  });

  test("leaves the budget lane alone — a provider target never reaches NativeHandler", () => {
    // sonnet/haiku/fable map to vendor@model: pinning those into the body would put a
    // provider spec on the Anthropic wire.
    expect(resolveNativeModelPin("claude-sonnet-5", pinMap)).toBeUndefined();
    expect(resolveNativeModelPin("claude-haiku-4-5", pinMap)).toBeUndefined();
    expect(resolveNativeModelPin("claude-fable-5-1", pinMap)).toBeUndefined();
  });

  // Bare and native are not the same predicate. `glm-5.3` is bare, and is kept off
  // the native lane today only by resolving to a remote handler — if it ever stopped
  // resolving, `isNative` would call it native and a bare-only guard would put it on
  // the Anthropic wire, which is strictly worse than the passthrough it replaced.
  test("only pins Anthropic ids — a bare budget target is never a native pin", () => {
    expect(resolveNativeModelPin("claude-opus-5", { opus: "glm-5.3" })).toBeUndefined();
    expect(resolveNativeModelPin("claude-opus-5", { opus: "MiniMax-M3" })).toBeUndefined();
    expect(resolveNativeModelPin("claude-opus-5", { opus: "gpt-6-astra" })).toBeUndefined();
  });

  test("leaves an explicitly provider-routed request alone despite the role keyword", () => {
    expect(resolveNativeModelPin("zai@claude-opus-5", pinMap)).toBeUndefined();
    expect(resolveNativeModelPin("anthropic/claude-opus-5", pinMap)).toBeUndefined();
  });

  test("no mapping, no pin", () => {
    expect(resolveNativeModelPin("claude-opus-5", undefined)).toBeUndefined();
    expect(resolveNativeModelPin("gpt-6-astra", pinMap)).toBeUndefined();
    expect(resolveNativeModelPin("claude-opus-5", { ...pinMap, opus: undefined })).toBeUndefined();
  });

  test("kill switch restores the pre-pin passthrough", () => {
    expect(resolveNativeModelPin("claude-opus-5", pinMap, { CLAUDISH_NATIVE_MODEL_PIN: "0" })).toBeUndefined();
    // Only an explicit "0" disarms: unset and any other value keep the pin armed, so a
    // stray empty string cannot silently un-pin the fleet.
    expect(resolveNativeModelPin("claude-opus-5", pinMap, {})).toBe("claude-opus-5-5");
    expect(resolveNativeModelPin("claude-opus-5", pinMap, { CLAUDISH_NATIVE_MODEL_PIN: "1" })).toBe("claude-opus-5-5");
    expect(resolveNativeModelPin("claude-opus-5", pinMap, { CLAUDISH_NATIVE_MODEL_PIN: "" })).toBe("claude-opus-5-5");
  });
});

// The relay deep probe asks the hub for a haiku-shaped model; what the hub does with
// it decides whether "hub healthy" means anything. #613's precondition: the probe
// measures the hub ON ITS HAIKU LANE only while `modelMap.haiku` is non-native.
// Remove that mapping on the hub and the probe silently reports the sonnet lane's
// health instead — that is not a bug to fix here, it is the trap this pin keeps lit.
describe("hub target for a role-shaped probe (#613 precondition)", () => {
  const PROBE_MODEL = "claude-haiku-4-5-20251001"; // fork/server/relay.ts DEFAULT_PROBE_MODEL

  // Composition of the two decisions the hub applies, in the order
  // `getHandlerForRequest` applies them: role mapping, then — only if the result
  // is still native — the CLAUDISH_NO_ANTHROPIC guard.
  function hubServeTarget(map: RoleModelMap | undefined): string {
    const mapped = resolveRoleMappedModel(PROBE_MODEL, map) ?? PROBE_MODEL;
    // A provider target (`@`) or vendor path (`/`) never reaches the guard.
    if (!isNativeTarget(mapped)) return mapped;
    const decision = noAnthropicDecision(map, { depth: 0 });
    if (decision.kind === "refuse") return "<refused>";
    return decision.kind === "reroute" ? decision.to : mapped;
  }

  test("a non-native haiku mapping is what the probe actually measures", () => {
    expect(hubServeTarget({ sonnet: "glm-5.3", haiku: "mmc@MiniMax-M3" })).toBe("mmc@MiniMax-M3");
  });

  test("an UNSET haiku mapping measures the sonnet lane, not haiku", () => {
    expect(hubServeTarget({ sonnet: "glm-5.3" })).toBe("glm-5.3");
  });

  test("a native haiku mapping is the same trap by another route", () => {
    expect(hubServeTarget({ sonnet: "glm-5.3", haiku: PROBE_MODEL })).toBe("glm-5.3");
  });

  test("nothing to reroute to and no budget mapping: refuse, never leak", () => {
    expect(hubServeTarget({ haiku: PROBE_MODEL })).toBe("<refused>");
    expect(hubServeTarget(undefined)).toBe("<refused>");
  });

  test("the guard fails closed below depth 0", () => {
    expect(noAnthropicDecision({ sonnet: "glm-5.3" }, { depth: 1 })).toEqual({ kind: "refuse" });
  });
});

// ─── #1427 — the two pure predicates, at unit level ─────────────────────────
//
// The route pins (P1..P11) drive the whole proxy; these two functions are the
// DECISION, and a mutation that made either of them constant would have to be
// caught here to be caught at all (the route pins go red on a cut of the
// THREAD, not on a cut of the predicate). ~6 lines, no server, no port.
describe("the scoped pin's two predicates (#1427)", () => {
  const PIN = "pn-ep@claude-haiku-5-5";

  test("U1: a pin is the model's OWN spelling — another model is not it", () => {
    expect(isScopedPinTarget(PIN, PIN)).toBe(true);
    expect(isScopedPinTarget(PIN, "cy-ep@claude-haiku-5-5")).toBe(false);
    expect(isScopedPinTarget("claude-haiku-4-5", PIN)).toBe(false);
  });

  test("U2: without a pin, no model is a pin", () => {
    expect(isScopedPinTarget(PIN, undefined)).toBe(false);
    expect(isScopedPinTarget(PIN, null)).toBe(false);
  });

  test("U3: a pinned request has NO role; every other request keeps its role", () => {
    expect(roleOfRequest(PIN, PIN)).toBeNull();
    expect(roleOfRequest("claude-haiku-4-5", PIN)).toBe("haiku");
    expect(roleOfRequest("claude-haiku-4-5", undefined)).toBe("haiku");
  });
});

// ─── #1427 — a scoped inbound key's explicit pin, through the real routes ─────
//
// Measured on the hub (po-2025, 04/12): the scoped key `coursia-anthropic`
// (allowlist `anthropic-payg-coursia@claude-haiku-5-5`, the endpoint that
// carries the dedicated Anthropic PAYG key) answered HTTP 200 with
// `model=MiniMax-M3.1-Flash`. Two layers did it — the operator's role mapping
// (`modelMap[role]`, which decides the LANE) and the role's config-arm (which
// decides the DIVERSION) — and both are decisions about a ROLE. For a scoped
// key the operator's decision is the ALLOWLIST, and it names the MODEL.
//
// The harness is the machine-arm route harness
// (proxy-server-machine-arm-route.test.ts): three custom endpoints — the
// pin's (`pn`), the role lane's (`rl`), the cascade step's (`st`) — a stubbed
// upstream, and a real proxy on a real port. `pn-ep@claude-haiku-5-5` carries
// the `haiku` keyword on purpose: that is what used to send it to the role
// lane.
//
// Mutation proofs — MEASURED, one cut per thread of the pin (each cut was
// applied, the file was run, the file was restored from memory):
//   the middleware stops marking the request      ⇒ P1, P2, P6, P7, P8, P9, P10
//   the pin predicate always says no              ⇒ P1, P2, P6, P7, P8, P9, P10
//   the pin-target predicate always says no       ⇒ P1, P2, P6, P7, P8, P9, P10, U1, U3
//   the role derivation ignores the pin           ⇒ P2, P6, P7, P8, P11, U3
//   the nominal resolution ignores the pin        ⇒ P1, P2, P6, P7, P9, P10, P11
//   the pin's refusal is no longer surfaced early ⇒ P11 (alone — review of #1429)
//   the cascade loop's re-resolution loses the pin ⇒ P1, P2, P6, P7, P9, P10
//   /v1/messages' entry resolution loses the pin  ⇒ P6
//   /v1/messages' notices key reads a role        ⇒ P2
//   the OpenAI ingress' entry resolution loses it ⇒ P7
//   the OpenAI ingress' notices key reads a role   ⇒ P7
//   count_tokens loses the pin                    ⇒ P8
//   the admission census weighs the role lane     ⇒ P9
//   the endpoint token budget, role lane's endpoint ⇒ P10
// SURVIVES (no route pin goes red): the route-level BUCKET (`requestBucketOf`) —
// a role-less request never reads its bucket, so the line is consistency
// (it is the one site that would otherwise read a role the request does not
// have), not a guard the pins watch. U1..U3 are the unit pins on the two
// predicates (above): a predicate made constant is caught there.

// #1702/#1719 — NO fixed port is claimed here. The proxy binds an ephemeral
// port (0) and its URL is read from the running server (`ProxyServer.port`,
// which `createProxyServer` resolves from `server.address()`).
let PROXY_PORT = 0;
const UPSTREAM_PORT = 20041;
const UPSTREAM_BASE = `http://127.0.0.1:${UPSTREAM_PORT}`;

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
  "CLAUDISH_FAILOVER_HAIKU",
  "CLAUDISH_FAILOVER_HAIKU_LABEL",
  "CLAUDISH_FAILOVER_HAIKU_DIRECTION",
  "CLAUDISH_FAILOVER_HAIKU_NOTE",
  "CLAUDISH_FAILOVER_ROLE_MODELS",
  "CLAUDISH_FAILOVER_AUTO",
  "CLAUDISH_FAILOVER_ARM_AFTER",
  "CLAUDISH_PROXY_KEY",
  "CLAUDISH_PROXY_KEY_PREVIOUS",
  "CLAUDISH_CAPTURE_DIR",
  "CLAUDISH_ENDPOINT_TOKEN_BUDGET_RL_EP",
];
const savedEnv: Record<string, string | undefined> = {};

let activeProxy: ProxyServer | null = null;
const realFetch = globalThis.fetch;
let calls: Record<string, number> = {};

/** The operator's allowlist names THIS exact id. */
const PINNED_ID = "pn-ep@claude-haiku-5-5";
/** P9's own pair of endpoints — see the census pin below. */
const CENSUS_PINNED_ID = "cy-ep@claude-haiku-5-5";
const FLEET_KEY = "fleet-key";
const SCOPED_KEY = "scoped-secret";
/** The role lane the keyword used to select. */
const ROLE_MODEL_MAP: RoleModelMap = { haiku: "rl-ep@fake-role" };
/** The role's config-arm: the whole haiku role is diverted to its step. */
const ARM_ENV = {
  CLAUDISH_FAILOVER_HAIKU: "st-ep@fake-step",
  CLAUDISH_FAILOVER_HAIKU_LABEL: "Small local model",
  CLAUDISH_FAILOVER_HAIKU_DIRECTION: "degraded",
  CLAUDISH_FAILOVER_HAIKU_NOTE: "Much smaller than the nominal.",
  CLAUDISH_FAILOVER_ACTIVE: "haiku",
} as Record<string, string>;
/**
 * A cascade rule WITHOUT the config-arm (P11's control): the nominal is tried,
 * so a wall on it is the cascade's to walk. Auto-arm on, and armed on the FIRST
 * qualifying refusal — the default of 2 would surface that first one untouched.
 */
const WALL_ENV = {
  CLAUDISH_FAILOVER_HAIKU: "st-ep@fake-step",
  CLAUDISH_FAILOVER_HAIKU_LABEL: "Small local model",
  CLAUDISH_FAILOVER_HAIKU_DIRECTION: "degraded",
  CLAUDISH_FAILOVER_HAIKU_NOTE: "Much smaller than the nominal.",
  CLAUDISH_FAILOVER_AUTO: "1",
  CLAUDISH_FAILOVER_ARM_AFTER: "1",
} as Record<string, string>;
/** While set, every stubbed upstream answers a QUOTA wall (429 naming a plan limit). */
let wallUpstream = false;

function healthySSE(): Response {
  const chunk = (delta: any, finish_reason: string | null = null) =>
    `data: ${JSON.stringify({
      id: "chatcmpl-fake",
      object: "chat.completion.chunk",
      created: 1,
      model: "fake-c",
      choices: [{ index: 0, delta, finish_reason }],
    })}\n\n`;
  // Joined, not concatenated: the reference harness's `chunk(…) + chunk(…)` is
  // the one error-level biome diagnostic this file carried (useTemplate).
  const sse = [
    chunk({ role: "assistant", content: "" }),
    chunk({ content: "Hello." }),
    chunk({}, "stop"),
    "data: [DONE]\n\n",
  ].join("");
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

async function postMessage(
  opts: { key?: string; model?: string; session?: string; path?: string; content?: string } = {}
): Promise<Response> {
  return realFetch(`http://127.0.0.1:${PROXY_PORT}${opts.path ?? "/v1/messages"}`, {
    method: "POST",
    headers: {
      connection: "close",
      "Content-Type": "application/json",
      "anthropic-version": "2023-06-01",
      ...(opts.key ? { "x-api-key": opts.key } : {}),
    },
    body: JSON.stringify({
      model: opts.model ?? "claude-haiku-4-5",
      max_tokens: 64,
      stream: false,
      messages: [{ role: "user", content: opts.content ?? "say hi" }],
      ...(opts.session ? { metadata: { user_id: opts.session } } : {}),
    }),
  });
}

/** The OpenAI-compatible ingress — the same routes behind a translated wire. */
async function postChat(
  opts: { key?: string; model?: string; session?: string } = {}
): Promise<Response> {
  return realFetch(`http://127.0.0.1:${PROXY_PORT}/v1/chat/completions`, {
    method: "POST",
    headers: {
      connection: "close",
      "Content-Type": "application/json",
      ...(opts.key ? { "x-api-key": opts.key } : {}),
    },
    body: JSON.stringify({
      model: opts.model ?? "claude-haiku-4-5",
      max_tokens: 64,
      stream: false,
      messages: [{ role: "user", content: "say hi" }],
      // The OpenAI spelling of the session key (`user` → metadata.user_id).
      ...(opts.session ? { user: opts.session } : {}),
    }),
  });
}

/** What `logStderr` wrote while `fn` ran — the hub's countable markers (#212). */
async function captureStderr<T>(fn: () => Promise<T>): Promise<{ result: T; stderr: string }> {
  const realWrite = process.stderr.write.bind(process.stderr);
  let out = "";
  process.stderr.write = ((chunk: string | Uint8Array) => {
    out += `${chunk}`;
    return true;
  }) as typeof process.stderr.write;
  try {
    return { result: await fn(), stderr: out };
  } finally {
    process.stderr.write = realWrite;
  }
}

const messageText = (msg: any): string =>
  (msg?.content ?? []).map((b: any) => (b?.type === "text" ? b.text : "")).join("\n");

function writeConfig(config: Record<string, unknown>): void {
  mkdirSync(CONFIG_DIR, { recursive: true });
  writeFileSync(REAL_CONFIG_PATH, JSON.stringify(config), "utf-8");
}

function endpoint(name: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    kind: "simple",
    url: `${UPSTREAM_BASE}/${name}/v1`,
    format: "openai",
    apiKey: "test-key",
    ...extra,
  };
}

beforeEach(() => {
  calls = { pn: 0, rl: 0, st: 0, cy: 0, cx: 0 };
  wallUpstream = false;
  configExisted = existsSync(REAL_CONFIG_PATH);
  configBackup = configExisted ? readFileSync(REAL_CONFIG_PATH, "utf-8") : null;
  writeConfig({
    customEndpoints: { "pn-ep": endpoint("pn"), "rl-ep": endpoint("rl"), "st-ep": endpoint("st") },
    // The operator's decision about the model this consumer may reach.
    inboundKeys: { coursia: { key: SCOPED_KEY, allowModels: [PINNED_ID] } },
  });
  for (const k of SANDBOX_ENV_KEYS) {
    savedEnv[k] = process.env[k];
    delete process.env[k];
  }
  // A proxy key must exist, or the auth middleware is not registered at all
  // (fork/index.ts) and the scoped key never gets a chance to be read.
  process.env.CLAUDISH_PROXY_KEY = FLEET_KEY;
  globalThis.fetch = (async (input: any, init: any) => {
    const url = typeof input === "string" ? input : String(input?.url ?? "");
    if (!url.startsWith(UPSTREAM_BASE)) return realFetch(input, init);
    const which = url.slice(UPSTREAM_BASE.length + 1, UPSTREAM_BASE.length + 3);
    calls[which] = (calls[which] ?? 0) + 1;
    if (wallUpstream) {
      return new Response(
        JSON.stringify({
          error: {
            message: "Usage limit reached for this plan — the weekly quota is exhausted",
            type: "insufficient_quota",
          },
        }),
        { status: 429, headers: { "content-type": "application/json" } }
      );
    }
    return healthySSE();
  }) as typeof fetch;
});

afterEach(async () => {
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
  resetFailoverForTests();
});

async function spin(
  failoverEnv?: Record<string, string>,
  roleMap: RoleModelMap = ROLE_MODEL_MAP
): Promise<void> {
  activeProxy = await createProxyServer(
    0,
    undefined,
    undefined,
    false,
    undefined,
    roleMap,
    { quiet: true }
  );
  PROXY_PORT = activeProxy!.port;
  // No env ⇒ no cascade rule at all (the role mapping alone is in play).
  resetFailoverForTests(failoverEnv ?? {});
}

describe("a scoped inbound key's allowlisted explicit pin (#1427)", () => {
  test("P1: the pin reaches ITS endpoint — the role mapping does not rewrite it", async () => {
    await spin();
    const r = await postMessage({ key: SCOPED_KEY, model: PINNED_ID });
    expect(r.status).toBe(200);
    expect(calls.pn).toBe(1);
    expect(calls.rl).toBe(0);
    expect(calls.st).toBe(0);
  });

  test("P2: the role's config-arm does not divert the pin", async () => {
    await spin(ARM_ENV);
    const r = await postMessage({ key: SCOPED_KEY, model: PINNED_ID });
    expect(r.status).toBe(200);
    expect(calls.pn).toBe(1);
    expect(calls.st).toBe(0);
    // No failover notice either: nothing was substituted.
    expect(messageText(await r.json())).not.toContain("[claudish]");
  });

  test("P3: WITHOUT a scoped key, a bare role name is still mapped to modelMap[role] — the fleet is unchanged", async () => {
    await spin();
    const r = await postMessage({ key: FLEET_KEY, model: "claude-haiku-4-5" });
    expect(r.status).toBe(200);
    expect(calls.rl).toBe(1);
    expect(calls.pn).toBe(0);
  });

  test("P4: WITHOUT a scoped key, the role's config-arm still diverts (the arm is really armed — P2 is not vacuous)", async () => {
    await spin(ARM_ENV);
    const r = await postMessage({ key: FLEET_KEY, model: "claude-haiku-4-5" });
    expect(r.status).toBe(200);
    expect(calls.st).toBe(1);
    expect(calls.rl).toBe(0);
    expect(messageText(await r.json())).toContain("Small local model");
  });

  test("P5: the same scoped key + a model the allowlist does NOT name is still a labelled 403", async () => {
    await spin();
    const r = await postMessage({ key: SCOPED_KEY, model: "claude-haiku-4-5" });
    expect(r.status).toBe(403);
    const body = (await r.json()) as any;
    expect(body?.error?.type).toBe("permission_error");
    expect(body?.error?.message ?? "").toContain("coursia");
    expect(calls.pn).toBe(0);
    expect(calls.rl).toBe(0);
    expect(calls.st).toBe(0);
  });

  // ── One pin per site the pin is threaded through ──────────────────────────
  // Each of these turns red when the thread is cut AT THAT SITE (the
  // mutations were run; the measured table is in the PR body):
  //   P6 = the route's entry resolution + the role derivation
  //   P7 = the OpenAI-compatible ingress
  //   P8 = count_tokens
  //   P9 = the admission census (#565)
  //   P10 = the endpoint in-flight token budget (#654)

  test("P6: the pin writes NO fleet state — the per-session dwell pin stays absent", async () => {
    await spin(ARM_ENV);
    const r = await postMessage({ key: SCOPED_KEY, model: PINNED_ID, session: "sess-p6" });
    expect(r.status).toBe(200);
    expect(calls.pn).toBe(1);
    expect(calls.st).toBe(0);
    expect(getSessionDwellPinForTests("haiku", "sess-p6")).toBeNull();
    // Control: the same arm DOES pin a fleet request's session, so the
    // assertion above is not vacuous.
    const fleet = await postMessage({
      key: FLEET_KEY,
      model: "claude-haiku-4-5",
      session: "sess-p6-fleet",
    });
    expect(fleet.status).toBe(200);
    expect(calls.st).toBe(1);
    expect(getSessionDwellPinForTests("haiku", "sess-p6-fleet")).not.toBeNull();
  });

  test("P7: the OpenAI-compatible ingress honours the pin too", async () => {
    await spin(ARM_ENV);
    const r = await postChat({ key: SCOPED_KEY, model: PINNED_ID, session: "sess-p7" });
    expect(r.status).toBe(200);
    expect(calls.pn).toBe(1);
    expect(calls.st).toBe(0);
    // The notice rides the header on this ingress (#229) — nothing was
    // substituted, so no notice.
    expect(r.headers.get("x-claudish-failover-notice")).toBeNull();
    // The entry resolution writes no dwell pin either (a pin has no role).
    expect(getSessionDwellPinForTests("haiku", "sess-p7")).toBeNull();
    // Control: the same ingress, on the fleet key, IS diverted and pins its
    // session — the two assertions above are not vacuous.
    const fleet = await postChat({
      key: FLEET_KEY,
      model: "claude-haiku-4-5",
      session: "sess-p7-fleet",
    });
    expect(fleet.status).toBe(200);
    expect(calls.st).toBe(1);
    expect(getSessionDwellPinForTests("haiku", "sess-p7-fleet")).not.toBeNull();
  });

  test("P8: count_tokens honours the pin — no dwell pin, and the count is local", async () => {
    await spin(ARM_ENV);
    const counted = await postMessage({
      key: SCOPED_KEY,
      model: PINNED_ID,
      session: "sess-p8",
      path: "/v1/messages/count_tokens",
    });
    expect(counted.status).toBe(200);
    expect(typeof ((await counted.json()) as any).input_tokens).toBe("number");
    expect(getSessionDwellPinForTests("haiku", "sess-p8")).toBeNull();
    expect(calls.pn).toBe(0); // counting pays no upstream on this lane
    // Control: the fleet key's count IS diverted and DOES pin its session.
    const fleetCounted = await postMessage({
      key: FLEET_KEY,
      model: "claude-haiku-4-5",
      session: "sess-p8-fleet",
      path: "/v1/messages/count_tokens",
    });
    expect(fleetCounted.status).toBe(200);
    expect(getSessionDwellPinForTests("haiku", "sess-p8-fleet")).not.toBeNull();
  });

  test("P9: the admission census weighs the model the pin NAMED, not the role lane's", async () => {
    // The pinned endpoint declares a 200k window, the role lane declares 2k;
    // the request is ~15k tokens — admitted on the pinned lane, refused on the
    // role lane's window.
    writeConfig({
      customEndpoints: {
        "cy-ep": endpoint("cy", { contextLimit: 200000 }),
        "cx-ep": endpoint("cx", { contextLimit: 2000 }),
      },
      inboundKeys: { coursia: { key: SCOPED_KEY, allowModels: [CENSUS_PINNED_ID] } },
    });
    await spin(undefined, { haiku: "cx-ep@small-window" });
    const r = await postMessage({
      key: SCOPED_KEY,
      model: CENSUS_PINNED_ID,
      content: "x".repeat(60000),
    });
    expect(r.status).toBe(200);
    expect(calls.cy).toBe(1);
    expect(calls.cx).toBe(0);
    expect(messageText(await r.json())).toContain("Hello.");
  });

  test("P10: the endpoint in-flight token budget is booked on the pinned model's endpoint", async () => {
    // A 1-token budget on the ROLE lane's endpoint: a request resolved on that
    // lane is over budget (and says so on stderr); a request resolved on the
    // pinned model's own endpoint is not.
    await spin();
    process.env.CLAUDISH_ENDPOINT_TOKEN_BUDGET_RL_EP = "1";
    const pinned = await captureStderr(async () =>
      postMessage({ key: SCOPED_KEY, model: PINNED_ID })
    );
    expect(pinned.result.status).toBe(200);
    expect(calls.pn).toBe(1);
    expect(pinned.stderr).not.toContain("over budget");
    // Control: the fleet request resolves on the role lane and IS over budget.
    const fleet = await captureStderr(async () =>
      postMessage({ key: FLEET_KEY, model: "claude-haiku-4-5" })
    );
    expect(fleet.result.status).toBe(200);
    expect(calls.rl).toBe(1);
    expect(fleet.stderr).toContain("over budget");
  });

  // ── The half of the decision a later edit could break silently ────────────
  // "Served by the model it names, or fails there." The case that matters is a
  // pinned endpoint that answers a WALL: the refusal must reach the client, and
  // none of the fleet's failover state may be written off it. The code is right
  // today because a pin has no role (`if (!role) return response;`); this pin
  // is what keeps it right.

  test("P11: a pin whose model answers a WALL surfaces that refusal — no cascade step, no arm, no wall", async () => {
    // The role HAS a cascade rule here (so "no step was called" means
    // something) and no config-arm: the nominal is the one that walls.
    await spin(WALL_ENV);
    wallUpstream = true;
    const pinned = await captureStderr(async () =>
      postMessage({ key: SCOPED_KEY, model: PINNED_ID, session: "sess-p11" })
    );
    expect(pinned.result.status).toBe(429);
    expect(calls.pn).toBe(1);
    expect(calls.rl).toBe(0);
    expect(calls.st).toBe(0); // no cascade step was called
    expect(getActiveFailovers()).toEqual([]); // no arm
    expect(getSessionDwellPinForTests("haiku", "sess-p11")).toBeNull();
    expect(pinned.stderr).not.toContain("[Failover] ARMED");
    expect(pinned.stderr).not.toContain("walled");
    // Control: the SAME wall, on a request that HAS a role — the cascade is
    // walked (the step is called) and the arm is written. The readings above
    // are not vacuous.
    calls = { pn: 0, rl: 0, st: 0, cy: 0, cx: 0 };
    const fleet = await captureStderr(async () =>
      postMessage({ key: FLEET_KEY, model: "claude-haiku-4-5", session: "sess-p11-fleet" })
    );
    expect(calls.rl).toBe(1);
    expect(calls.st).toBe(1);
    expect(getActiveFailovers().length).toBe(1);
    expect(fleet.stderr).toContain("[Failover] ARMED");
  });
});

// ─── #1444 option 3: the bare-role-id reading is named at startup, where modelMap lives ───
//
// The feature's only observable effect is one stderr line per scoped allowlist
// that holds a bare id carrying a role keyword. The pure builder is pinned in
// inbound-keys.test.ts; THESE pins watch the real emission site
// (`createProxyServer`, right after `resolveInboundKeys`) — the one place that
// holds both the entries and `modelMap`, which decides the reading:
//   mapped   → the request takes the role lane; the line names its target;
//   unmapped → the bare id is served as named by NativeHandler (#296).
// Coordinator review 08/12: the first cut said "served by modelMap[role]" in
// both cases, which named the opposite reading on a node that maps no such
// role (this seat's own profile maps no `fable`).
describe("a bare role id in a scoped allowlist is named at startup (#1444 option 3)", () => {
  const readingLines = (stderr: string): string[] =>
    stderr.split(String.fromCharCode(10)).filter((l) => l.includes("allowlists bare role id"));

  test("S1: MAPPED role — the line names the role mapping and the target this node serves", async () => {
    writeConfig({
      inboundKeys: { rsm: { key: SCOPED_KEY, allowModels: ["claude-haiku-4-5-20251001"] } },
    });
    const { stderr } = await captureStderr(() => spin());

    const lines = readingLines(stderr);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("key 'rsm'");
    expect(lines[0]).toContain("bare role id 'claude-haiku-4-5-20251001'");
    expect(lines[0]).toContain("served by modelMap[haiku] (rl-ep@fake-role)");
  });

  test("S2: UNMAPPED role — the line states the native reading, not a mapping that does not exist", async () => {
    writeConfig({
      inboundKeys: { rsm: { key: SCOPED_KEY, allowModels: ["claude-fable-5-2"] } },
    });
    // ROLE_MODEL_MAP maps haiku only: `fable` is unset on this node.
    const { stderr } = await captureStderr(() => spin());

    const lines = readingLines(stderr);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("modelMap[fable] is unset on this node");
    expect(lines[0]).toContain("served as named");
    expect(lines[0]).toContain("native lane");
    expect(lines[0]).not.toContain("served by modelMap[fable]");
  });

  test("S3: no bare role id anywhere — the startup is silent about it (the inert path stays inert)", async () => {
    writeConfig({
      inboundKeys: { rsm: { key: SCOPED_KEY, allowModels: ["or@claude-haiku-5-5"] } },
    });
    const { stderr } = await captureStderr(() => spin());

    expect(readingLines(stderr)).toEqual([]);
  });
});
