// Port note (#641 R3c, v14). Port to `replatform/v14`, plus the one export the
// first three tests need (#1361). Kept: the 3 `resolveRoleMappedTarget` tests and
// the 7 `resolveNativeModelPin` tests (names verbatim from main, green on v14 by
// execution). Deferred: 5, replaced below by a COVERAGE DEFERRED note with its
// measured reason.
// Tracker: #1361.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  getActiveFailovers,
  getSessionDwellPinForTests,
  resetFailoverForTests,
  setRoleNominalResolver,
} from "./fork/failover.js";
import {
  createProxyServer,
  isScopedPinTarget,
  resolveNativeModelPin,
  resolveRoleMappedTarget,
  roleOfRequest,
} from "./proxy-server.js";
import { sandboxedHomePath } from "./test-support/sandboxed-home-path.js";
import type { ProxyServer } from "./types.js";

const modelMap = {
  opus: "claude-opus-5",
  sonnet: "glm@glm-5.3",
  haiku: "mmc@MiniMax-M3",
  fable: "cx@gpt-6-astra",
};

// Ported (#1361). Main names the function `resolveRoleMappedModel`; v14 carries
// the same body as `resolveRoleMappedTarget`, exported in proxy-server.ts for this
// file. The name is the only difference left between the two files' first block.
describe("resolveRoleMappedTarget", () => {
  test("maps every Fable version to the configured role target", () => {
    expect(resolveRoleMappedTarget("claude-fable-5", modelMap)).toBe("cx@gpt-6-astra");
    expect(resolveRoleMappedTarget("claude-fable-5-1", modelMap)).toBe("cx@gpt-6-astra");
    expect(resolveRoleMappedTarget("claude-fable-6", modelMap)).toBe("cx@gpt-6-astra");
  });

  test("preserves existing role mappings", () => {
    expect(resolveRoleMappedTarget("claude-opus-5", modelMap)).toBe("claude-opus-5");
    expect(resolveRoleMappedTarget("claude-sonnet-5", modelMap)).toBe("glm@glm-5.3");
    expect(resolveRoleMappedTarget("claude-haiku-4-5", modelMap)).toBe("mmc@MiniMax-M3");
  });

  test("does not map unrelated models", () => {
    expect(resolveRoleMappedTarget("gpt-6-astra", modelMap)).toBeUndefined();
    expect(
      resolveRoleMappedTarget("claude-fable-5-1", { ...modelMap, fable: undefined })
    ).toBeUndefined();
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
    expect(
      resolveNativeModelPin("claude-opus-5", pinMap, { CLAUDISH_NATIVE_MODEL_PIN: "0" })
    ).toBeUndefined();
    // Only an explicit "0" disarms: unset and any other value keep the pin armed, so a
    // stray empty string cannot silently un-pin the fleet.
    expect(resolveNativeModelPin("claude-opus-5", pinMap, {})).toBe("claude-opus-5-5");
    expect(resolveNativeModelPin("claude-opus-5", pinMap, { CLAUDISH_NATIVE_MODEL_PIN: "1" })).toBe(
      "claude-opus-5-5"
    );
    expect(resolveNativeModelPin("claude-opus-5", pinMap, { CLAUDISH_NATIVE_MODEL_PIN: "" })).toBe(
      "claude-opus-5-5"
    );
  });
});

// COVERAGE DEFERRED (#641 R3c, v14). Main's file ends with one more block, "hub
// target for a role-shaped probe (#613 precondition)" — 5 tests. It composes the
// role mapping (ported above) with `noAnthropicDecision`, the CLAUDISH_NO_ANTHROPIC
// reroute decision. v14 has no such decision to pin: the name is not exported from
// proxy-server.ts, and the comment above `isNativeTarget` says why ("this branch
// has no CLAUDISH_NO_ANTHROPIC reroute to extract it from yet"). A pin of an
// absent guard cannot be written here; it returns with the grain, or is dropped
// with it (Q56 b, #1259).
// Tracker: #1361.

// ─── #1427 — the two pure predicates, at unit level ─────────────────────────
//
// The route pins (P1..P12) drive the whole proxy; these two functions are the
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
// Port of main's #1429 pins to `replatform/v15`. Measured on the hub
// (po-2025, 04/12): the scoped key `coursia-anthropic` (allowlist
// `anthropic-payg-coursia@claude-haiku-5-5`, the endpoint that carries the
// dedicated Anthropic PAYG key) answered HTTP 200 with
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
// PORT NOTE (main → v15) — what this base carries differently:
//   - the resolution happens at the CASCADE LOOP on this base (main's
//     `getHandlerForRequest` is multi-arg and maps there), so the pin is
//     carried by the loop's attempt options (`concrete`, main's forceTarget
//     seam) instead of a `scopedPin` parameter — the same four rewrites the
//     allowlist's decision forbids are skipped;
//   - the machine nominal (#1490) exists on this base and is a FOURTH rewrite
//     the pin must refuse: P12 is this port's own pin for that site;
//   - `count_tokens` resolves no cascade on this base (it resolves once, with
//     no loop), so upstream's P8 control ("the fleet key's count IS diverted
//     and pins its session") has no counterpart here — P8 keeps the pin half;
//   - the failover env is sandboxed by PREFIX here (`CLAUDISH_FAILOVER_*`),
//     not by the fixed list main uses: a seat-level value cannot leak in.

const UPSTREAM_PORT = 20041;
const UPSTREAM_BASE = `http://127.0.0.1:${UPSTREAM_PORT}`;

const CONFIG_DIR = join(homedir(), ".claudish");
// #1696: the home is a sandbox under the test preload — the path is declared
// through the gate, never written under the real home.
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
  "CLAUDISH_PROXY_KEY",
  "CLAUDISH_PROXY_KEY_PREVIOUS",
  "CLAUDISH_CAPTURE_DIR",
  // #1490's machine nominal, #565's admission census and #654's endpoint
  // budget: a seat-level value of any of the three would decide a pin.
  "CLAUDISH_MACHINE_NOMINAL",
  "CLAUDISH_CONTEXT_ADMISSION",
  "CLAUDISH_ENDPOINT_TOKEN_BUDGET_RL_EP",
];
const savedEnv: Record<string, string | undefined> = {};
let sandboxedFailoverKeys: string[] = [];
let savedFailoverEnv: Record<string, string | undefined> = {};

let activeProxy: ProxyServer | null = null;
const realFetch = globalThis.fetch;
/** One counter per stubbed upstream: `pn`/`rl`/`st`/`mn` (custom endpoints),
 *  `cy`/`cx` (the census pair) and `anthropic` (the native lane). */
let calls: Record<string, number> = {};

/** The operator's allowlist names THIS exact id. */
const PINNED_ID = "pn-ep@claude-haiku-5-5";
/** P9's own pair of endpoints — see the census pin below. */
const CENSUS_PINNED_ID = "cy-ep@claude-haiku-5-5";
const FLEET_KEY = "fleet-key";
const SCOPED_KEY = "scoped-secret";
/** The role lane the keyword used to select. */
const ROLE_MODEL_MAP: Record<string, string> = { haiku: "rl-ep@fake-role" };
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
/** #1490 — the machine's own nominal for the haiku role (P12). */
const MACHINE_NOMINAL_ENV = {
  CLAUDISH_MACHINE_NOMINAL: "haiku@m-cal=mn-ep@fake-nom",
} as Record<string, string>;
/** While set, every stubbed upstream answers a QUOTA wall (429 naming a plan limit). */
let wallUpstream = false;

function healthySSE(): Response {
  const chunk = (delta: { role?: string; content?: string }, finish_reason: string | null = null) =>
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
  opts: {
    key?: string;
    model?: string;
    session?: string;
    path?: string;
    content?: string;
    machine?: string;
  } = {}
): Promise<Response> {
  return realFetch(`${activeProxy!.url}${opts.path ?? "/v1/messages"}`, {
    method: "POST",
    headers: {
      connection: "close",
      "Content-Type": "application/json",
      "anthropic-version": "2023-06-01",
      ...(opts.key ? { "x-api-key": opts.key } : {}),
      ...(opts.machine ? { "X-Claudish-Machine": opts.machine } : {}),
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
  return realFetch(`${activeProxy!.url}/v1/chat/completions`, {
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

/** What `log(..., forceConsole)` wrote while `fn` ran — the hub's countable
 *  markers travel on STDOUT (logger.ts: `console.log`), not stderr. */
async function captureStdout<T>(fn: () => Promise<T>): Promise<{ result: T; stdout: string }> {
  const realLog = console.log;
  let out = "";
  console.log = ((...args: unknown[]) => {
    out += `${args.map((a) => (typeof a === "string" ? a : String(a))).join(" ")}\n`;
    return undefined;
  }) as typeof console.log;
  try {
    return { result: await fn(), stdout: out };
  } finally {
    console.log = realLog;
  }
}

/** The text of an Anthropic message, blocks of any type read by their own kind. */
/** The text of an Anthropic message, blocks of any type read by their own kind. */
const messageText = (msg: { content?: { type?: string; text?: string }[] }): string =>
  (msg?.content ?? []).map((b) => (b?.type === "text" ? (b.text ?? "") : "")).join("\n");

/** The JSON shapes these pins read — only the fields an assertion names. */
type ErrorBody = {
  error?: { type?: string; message?: string; upstream_status?: number };
};
type CountBody = { input_tokens?: number };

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
  calls = { pn: 0, rl: 0, st: 0, cy: 0, cx: 0, mn: 0, anthropic: 0 };
  wallUpstream = false;
  configExisted = existsSync(REAL_CONFIG_PATH);
  configBackup = configExisted ? readFileSync(REAL_CONFIG_PATH, "utf-8") : null;
  writeConfig({
    customEndpoints: {
      "pn-ep": endpoint("pn"),
      "rl-ep": endpoint("rl"),
      "st-ep": endpoint("st"),
      "mn-ep": endpoint("mn"),
    },
    // The operator's decision about the model this consumer may reach.
    inboundKeys: { coursia: { key: SCOPED_KEY, allowModels: [PINNED_ID] } },
  });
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
  // A proxy key must exist, or the auth middleware is not registered at all
  // (fork/index.ts) and the scoped key never gets a chance to be read.
  process.env.CLAUDISH_PROXY_KEY = FLEET_KEY;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    // A Request reaches the stub too (the native lane builds one): its URL is
    // read off the object, not off a string.
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : String((input as Request).url ?? "");
    if (url.startsWith("https://api.anthropic.com")) {
      // The NATIVE lane, answered here so no test ever reaches the real API.
      // The counting route forwards to it (P8's control): the upstream's own
      // count, distinguishable from the local estimate the custom endpoint
      // answers with.
      calls.anthropic = (calls.anthropic ?? 0) + 1;
      if (url.endsWith("/count_tokens")) {
        return new Response(JSON.stringify({ input_tokens: 42 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return healthySSE();
    }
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
  for (const k of sandboxedFailoverKeys) {
    const v = savedFailoverEnv[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  resetFailoverForTests();
});

async function spin(
  failoverEnv?: Record<string, string>,
  roleMap: Record<string, string> = ROLE_MODEL_MAP,
  /** The process's STORED Anthropic key (the 5th positional argument) — only
   *  P8's control needs one: its count is forwarded on the native lane. */
  anthropicKey?: string,
  /** #282 — a native lane reached THROUGH the launch's own mapping is signed
   *  `login-only` (the Claude subscription) unless the launch opted into API
   *  billing; P8's control needs the latter to forward its count. */
  apiBillingOptIn?: boolean
): Promise<void> {
  // #2153 — the scoped inbound key (#1427) is the fork's proxy-key middleware,
  // carried by the fleet-facing `network` server; the default `caller-token`
  // mode keeps upstream's contract (no such middleware).
  activeProxy = await createProxyServer(0, undefined, undefined, false, anthropicKey, roleMap, {
    callerAuth: "network",
    quiet: true,
    apiBillingOptIn,
  });
  // No env ⇒ no cascade rule at all (the role mapping alone is in play).
  // `resetFailoverForTests` clears the nominal resolver the proxy injected at
  // startup — it is re-injected here, or the control requests would resolve a
  // role with no nominal (the v15 idiom, same as the keyless route harness).
  resetFailoverForTests(failoverEnv ?? {});
  setRoleNominalResolver((r) => roleMap[r]);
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
    const body = (await r.json()) as ErrorBody;
    expect(body.error?.type).toBe("permission_error");
    expect(body.error?.message ?? "").toContain("coursia");
    expect(calls.pn).toBe(0);
    expect(calls.rl).toBe(0);
    expect(calls.st).toBe(0);
  });

  test("P13: a scoped key whose allowlist names a BARE id is not pinning it — the role lane still serves", async () => {
    // The pin is the `provider@model` spelling ONLY: a bare id names no
    // provider to pin, and the legacy `prefix/model` form parses to a
    // chain-eligible bare name. The predicate is unit-pinned in
    // inbound-keys.test.ts; this pin holds the MIDDLEWARE to it — the mark is
    // placed when the predicate says so, not for every scoped key. Cutting
    // the predicate at its call site turns every scoped key into a pin and
    // sends this request to the bare id itself (the native lane, which
    // refuses the scoped key).
    writeConfig({
      customEndpoints: { "pn-ep": endpoint("pn"), "rl-ep": endpoint("rl") },
      inboundKeys: { coursia: { key: SCOPED_KEY, allowModels: ["claude-haiku-4-5"] } },
    });
    await spin();
    const r = await postMessage({ key: SCOPED_KEY, model: "claude-haiku-4-5" });
    expect(r.status).toBe(200);
    expect(calls.rl).toBe(1); // the role lane — the fleet's mapping, as without the key
    expect(calls.pn).toBe(0);
    expect(calls.anthropic).toBe(0);
  });

  // ── One pin per site the pin is threaded through ──────────────────────────
  // Each of these turns red when the thread is cut AT THAT SITE (the
  // mutations were run on main; the measured table is in the PR body):
  //   P6 = the route's entry resolution + the role derivation
  //   P7 = the OpenAI-compatible ingress
  //   P8 = count_tokens
  //   P9 = the admission census (#565)
  //   P10 = the endpoint in-flight token budget (#654)
  //   P12 = the machine nominal (#1490) — this base's own site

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

  test("P8: count_tokens counts against the model the pin NAMED — never the role lane's", async () => {
    // The role lane is NATIVE here (a fleet's haiku role mapped to a claude-*):
    // the counting route runs no cascade on this base, so the only thing that
    // can send a pinned request elsewhere is the RESOLUTION — and the
    // resolution is what the pin closes. With the pin's `concrete` seam the
    // count is the pin's own, answered locally; without it, the counting
    // route resolves the ROLE lane and forwards it to Anthropic. The process
    // holds a (fake) stored Anthropic key so the CONTROL's forward is a real
    // one — the pin itself never needs it.
    await spin(ARM_ENV, { haiku: "claude-haiku-4-5" }, "sk-ant-test", true);
    const counted = await postMessage({
      key: SCOPED_KEY,
      model: PINNED_ID,
      session: "sess-p8",
      path: "/v1/messages/count_tokens",
    });
    expect(counted.status).toBe(200);
    expect(typeof ((await counted.json()) as CountBody).input_tokens).toBe("number");
    expect(calls.anthropic).toBe(0); // the pin's count is LOCAL — no native forward
    expect(calls.pn).toBe(0); // counting pays no upstream on this lane
    expect(getSessionDwellPinForTests("haiku", "sess-p8")).toBeNull();
    // Control: the fleet key's count IS the role lane's, and it is FORWARDED —
    // the upstream's own count (42), which the local estimate never returns.
    const fleetCounted = await postMessage({
      key: FLEET_KEY,
      model: "claude-haiku-4-5",
      session: "sess-p8-fleet",
      path: "/v1/messages/count_tokens",
    });
    expect(fleetCounted.status).toBe(200);
    expect(((await fleetCounted.json()) as CountBody).input_tokens).toBe(42);
    expect(calls.anthropic).toBe(1);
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

  // ── This base's own site: the machine nominal (#1490) ─────────────────────
  // A machine's own nominal for the role (`CLAUDISH_MACHINE_NOMINAL`) is a
  // FOURTH rewrite of the request's target, and the third on this base after
  // the role mapping, the `--model` default and the cascade. A pin must refuse
  // it too: the allowlist named the model, so the machine's override does not
  // get to replace it.
  test("P12: the machine's own nominal does not replace the pin", async () => {
    // NO role mapping here: the machine's override is the ONLY rewrite in
    // play, so this pin measures that one and not the role mapping (P1's
    // subject). On this base the override is applied by the handler
    // resolution itself — the `concrete` seam is what keeps it off a pin.
    await spin(MACHINE_NOMINAL_ENV, {});
    // Control: the override IS armed — a fleet request from that machine is
    // served by the machine's nominal, not the role lane.
    const fleet = await postMessage({
      key: FLEET_KEY,
      model: "claude-haiku-4-5",
      machine: "m-cal",
    });
    expect(fleet.status).toBe(200);
    expect(calls.mn).toBe(1);
    expect(calls.rl).toBe(0);
    expect(calls.pn).toBe(0);
    // The pin, same machine: it reaches its own endpoint.
    const pinned = await postMessage({
      key: SCOPED_KEY,
      model: PINNED_ID,
      machine: "m-cal",
    });
    expect(pinned.status).toBe(200);
    expect(calls.pn).toBe(1);
    expect(calls.mn).toBe(1); // unchanged by the pinned request
  });

  // ── The marker's own truth (#1916) ────────────────────────────────────────
  // The `[Nominal] SKIP machine nominal …` line is a COUNTABLE marker on the
  // hub, and it says the request had no Anthropic credential and that the
  // FLEET nominal serves. Neither is true of a pinned request: the PIN
  // serves, whatever the machine's override is. The line is suppressed for a
  // pin (not reworded — a new marker shape would be a countable the hub's
  // instruments do not know).
  test("P14: a pinned request is never counted as a #1916 machine-nominal skip", async () => {
    // The machine's override is ANTHROPIC here and the scoped key carries no
    // Anthropic credential: that is exactly the shape the #1916 marker
    // describes — and the shape in which a pin would have been miscounted.
    await spin({ CLAUDISH_MACHINE_NOMINAL: "haiku@m-cal=claude-haiku-5-5" });
    // Control: the marker IS emitted for a fleet request in this shape (the
    // override cannot be taken, the fleet nominal serves) — so the absence
    // below is not vacuous.
    const fleet = await captureStdout(async () =>
      postMessage({ key: FLEET_KEY, model: "claude-haiku-4-5", machine: "m-cal" })
    );
    expect(fleet.stdout).toContain("#1916");
    const pinned = await captureStdout(async () =>
      postMessage({ key: SCOPED_KEY, model: PINNED_ID, machine: "m-cal" })
    );
    expect(pinned.result.status).toBe(200);
    expect(pinned.stdout).not.toContain("#1916");
    expect(calls.pn).toBe(1);
  });

  // ── The half of the decision a later edit could break silently ────────────
  // "Served by the model it names, or fails there." The case that matters is a
  // pinned endpoint that answers a WALL: the refusal must reach the client, and
  // none of the fleet's failover state may be written off it. The code is right
  // today because a pin has no role; this pin is what keeps it right.

  test("P11: a pin whose model answers a WALL surfaces that refusal — no cascade step, no arm, no wall", async () => {
    // The role HAS a cascade rule here (so "no step was called" means
    // something) and no config-arm: the nominal is the one that walls.
    await spin(WALL_ENV);
    wallUpstream = true;
    const pinned = await captureStderr(async () =>
      postMessage({ key: SCOPED_KEY, model: PINNED_ID, session: "sess-p11" })
    );
    // The refusal SURFACES — that is what this pin holds. The SHAPE differs
    // from main by the base's own error mapping (measured here, 28/12): a
    // request with NO role gets the provider's refusal as the handler answers
    // it — 400 `invalid_request_error` carrying `upstream_status: 429` and the
    // provider's message — where main answers 429. The control below takes
    // another path and answers 429: a walled LAST step is the cascade's own
    // answer (#409). Neither status is this port's doing; both are read, not
    // chosen.
    expect(pinned.result.status).toBe(400);
    const body = (await pinned.result.json()) as ErrorBody;
    expect(body.error?.upstream_status).toBe(429);
    expect(body.error?.message ?? "").toContain("weekly quota is exhausted");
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
    calls = { pn: 0, rl: 0, st: 0, cy: 0, cx: 0, mn: 0, anthropic: 0 };
    const fleet = await captureStderr(async () =>
      postMessage({ key: FLEET_KEY, model: "claude-haiku-4-5", session: "sess-p11-fleet" })
    );
    expect(fleet.result.status).toBe(429); // the walled last step's own answer (#409)
    expect(calls.rl).toBe(1);
    expect(calls.st).toBe(1);
    expect(getActiveFailovers().length).toBe(1);
    expect(fleet.stderr).toContain("[Failover] ARMED");
  });
});
