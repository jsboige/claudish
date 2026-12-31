/**
 * #1855 route pins on `replatform/v15` — `anthropic@<id>` is served by the
 * native lane with exactly `<id>`, never by the role's mapping, the machine
 * nominal, the `--model` fallback or the cascade.
 *
 * Port of main's `proxy-server-explicit-native-route.test.ts` (#1856,
 * b212578d4). Measured on the hub 21/12: `anthropic@claude-sonnet-5-6` was
 * answered 200 by `gpt-6.1-terra`, `native-anthropic@claude-haiku-5-5` by
 * `MiniMax-M3.1-Flash` — the role is read as a SUBSTRING of the requested id,
 * prefix included.
 *
 * Every lane that could take the request is wired here: `modelMap` sends sonnet
 * and haiku to a custom endpoint, a cascade is config-armed on sonnet, one
 * machine has its own sonnet nominal, and the PROCESS holds an Anthropic key.
 * The upstream is a fetch stub.
 *
 * What this base adds to main's harness, and why:
 *  - it carries a BUILTIN provider named `anthropic` (the Claude API, signed
 *    with the process's `ANTHROPIC_API_KEY`), so an `anthropic@<id>` the role
 *    mapping let through was served by THAT lane. The stub therefore records
 *    the CREDENTIAL each wire request carries: the client's own bearer proves
 *    the native passthrough, the process's key proves the builtin.
 *  - no config file is written: the fake endpoints register through the proxy's
 *    own entry point (the harness of proxy-server-overload-walk-route.test.ts).
 *
 * NOT ported — no counterpart on this base: main's R6 (`CLAUDISH_NO_ANTHROPIC`
 * does not exist here) and R8 (an endpoint named `anthropic` cannot register:
 *    the name is reserved, providers/shadowed-endpoint.ts — a spec written on
 *    it is refused BEFORE the #1855 return, which W1 pins by order).
 *
 * The exports the port reads are read through the namespace on purpose:
 * `explicitNativeModel` does not exist on the pristine base, and `roleOfRequest`
 * exists there with ANOTHER shape (#1427's scoped pin, merged on v15 while this
 * port was open) — the red must name each pin instead of dying with one load
 * error.
 *
 * Pristine base `23bf283d6` with this file: 4 pass (the four controls — R7, V8,
 * V10 and V11, which pin what the base already does) / 16 fail, exit 1.
 *
 * Mutation proofs (each guard removed alone from proxy-server.ts, the file
 * restored by copy after each and the clean run repeated: 20 pins, 20 mutants,
 * 19 killed — bench in the PR body):
 *  M1   roleOfRequest: the null role             → U2 R1 R2 R3 R4 R10 V5 V6 V7 V9
 *  M2   resolveNominalTarget: the early return   → R9
 *  M3a  the #1855 return, whole                  → R1 R2 R3 R4 R9 R10 V2 V3 V4 V5 V6 V7 V9 W1
 *  M3b  the #1855 return: the wire id only       → R1 R2 R3 R4 R9 R10 V2 V3 V4 V5 V7 V9 W1
 *  M4   step 2: the mapping skip                 → R1 R2 R3 R4 R9 R10 V3 V4 V5 V6 V7 V9
 *  M13  the marker refusal (marker served, dropped) → V6
 *  M14  the :N refusal (served `…:3`)            → V6
 *  M15  the refusal not recorded                 → V6
 *  M6a  role site 1/5 machineNominalForRequest   → R2 R10
 *  M6b  role site 2/5 requestBucketOf            → (none) — see below
 *  M6c  role site 3/5 handleWithCascade          → R1 R2 R3 R4 V5 V6 V7 V9
 *  M6d  role site 4/5 /v1/messages requestRole   → V7
 *  M6e  role site 5/5 /v1/chat/completions openaiRole → V7
 *  M7   step 2: the launch-chosen exemption      → V8 (control)
 *  M9a  explicitNativeModel: `a@` / `api@` admitted → U1 + every route pin
 *  M10  explicitNativeModel: case-sensitive      → U1
 *  M11  the #1855 return moved before the shadowed-name refusal → V6 W1
 *  M12  explicitNativeModel: `anthropic/` admitted → U1
 *  M16  roleOfSpelledRequest: the launch-listed exemption → V10 (control)
 *  M17  resolveNominalTarget: the launch-listed exemption → V11 (control)
 *  M6b is an EQUIVALENT mutant on this base and is kept as the invariant: its
 *  value reaches only role-gated consumers (`applyFailoverNotices` returns on
 *  a null role, `servedStepForNotices` matches on it, and the loop reads the
 *  bucket under `role`) — M6c is the reader that proves the role is gone.
 *
 * Boundaries (measured on the pristine base, not pinned):
 *  - a BARE Claude name keeps the base's native behaviour for a MARKER: the
 *    request goes to Anthropic with `+pro` still in the id (200 from the stub;
 *    what the real service answers to such an id was not measured). The #1855
 *    return refuses a marker AND a `:N` for `anthropic@<id>` (V6); the bare
 *    spelling is a follow-up candidate — its `:N` was NOT measured.
 *  - `a@<id>` / `api@<id>` (v15-only synonyms of the Claude API) keep the
 *    base's route: not named by #1855, a role mapping can still catch them.
 *
 * Follow-up of #2153 (31/12) — the refusal on a launch that signs `login-only`
 * (L1–L8, last block): #1855 keeps the launch's rule, and the MCP server's
 * proxies, the probe proxies, `serve` without the opt-in and a launch that runs
 * Claude on its login sign with a Claude login only. There an `anthropic@<id>`
 * request is refused without a login, and its 401 used to advise
 * `anthropic@<id>` — the spelling that launch refuses too. It now carries the
 * Claude API's own texts (`CLAUDE_API_SPEC_NO_LOGIN`,
 * `CLAUDE_API_SPEC_API_KEY_REQUEST`); the rule itself is unchanged (decision on
 * #2153: accepted divergence from upstream, whose two `still signs an explicit
 * anthropic@ spec with the API key` titles fail against this fork on purpose).
 *
 * Mutation proofs of that block (each applied alone to ONE production file,
 * anthropic-forward.ts or proxy-server.ts, the file restored by copy after each
 * and sha256-compared; unmutated 28 pass before and after: 12 mutants, 12
 * killed, bench in the PR body):
 *  A1   the explicit texts are never chosen  → L1 L2 L3 L4
 *  A2   the two explicit texts swapped         → L1 L2 L3 L4
 *  A3   the marked rule refuses a login too    → L5
 *  A4   the text advises anthropic@ again      → L8
 *  A5   the text advises --anthropic-api-billing → L8
 *  A6   the text reads as a spent allowance    → L8
 *  A7   the mark is never set on the rule      → L1 L2 L3 L4 L8
 *  P1   the route does not mark login-only     → L1 L2 L3 L4
 *  P2   the route marks every launch           → V5 V9 L7
 *  P3   the route marks every launch but login-only → V5 V9 L1 L2 L3 L4 L7
 *  P4   count_tokens ignores the route's signing → L4
 *  P5   a claude@<id> request is marked as well → L6
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import {
  getActiveFailovers,
  getSessionDwellPinForTests,
  isQuotaExhaustion,
  resetFailoverForTests,
  setRoleNominalResolver,
} from "./fork/failover.js";
import {
  API_SPEC_LOGIN_ONLY_SIGNING,
  CLAUDE_API_SPEC_API_KEY_REQUEST,
  CLAUDE_API_SPEC_NO_LOGIN,
  CLAUDE_SUBSCRIPTION_API_KEY_REQUEST,
  CLAUDE_SUBSCRIPTION_NO_LOGIN,
  LOGIN_ONLY_SIGNING,
  type NativeSigning,
} from "./handlers/shared/anthropic-forward.js";
import { isQuotaExhaustionError } from "./handlers/shared/quota-exhaustion.js";
import type { ClaudishProfileConfig } from "./profile-config.js";
import { ensureEndpointsRegistered } from "./providers/endpoint-registration.js";
import * as proxyServer from "./proxy-server.js";
import type { ProxyServer } from "./types.js";

const SOURCE = readFileSync(join(import.meta.dir, "proxy-server.ts"), "utf-8");

const MACHINE = "myia-test";
const SESSION = "explicit-native-session";
/** The client's own credential. Anthropic's shape (#296), a stub value. */
const CLIENT_KEY = "sk-ant-oat01-client-own";
/** A stub key in the PROCESS's environment, as the hub holds one. */
const PROCESS_KEY = "sk-ant-api03-process-stub";
/** The cluster key of a proxy-key launch (V5). A stub value. */
const CLUSTER_KEY = "cluster-key-stub-0000";
const MODEL_MAP = {
  opus: "claude-opus-5-6",
  sonnet: "nom-ep@budget-sonnet",
  haiku: "nom-ep@budget-haiku",
};
/** sonnet config-armed on one step; one machine's own sonnet nominal. */
const CASCADE_ENV = {
  CLAUDISH_FAILOVER_SONNET: "step-ep@fake-step",
  CLAUDISH_FAILOVER_ACTIVE: "sonnet",
  CLAUDISH_FAILOVER_AUTO: "1",
  CLAUDISH_FAILOVER_ARM_AFTER: "1",
  CLAUDISH_MACHINE_NOMINAL: `sonnet@${MACHINE}=own-ep@own-sonnet`,
};

/** The port's two exports; optional access keeps the pristine-base red per pin. */
const port = proxyServer as unknown as {
  explicitNativeModel?: (model: string) => string | undefined;
  roleOfRequest?: (model: string) => string | null;
};
const explicitNativeModel = (model: string): string | undefined =>
  port.explicitNativeModel?.(model);
const roleOfRequest = (model: string): string | null | undefined => port.roleOfRequest?.(model);

// ---- harness -----------------------------------------------------------------

const SANDBOX_ENV_KEYS = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "CLAUDE_API_KEY",
  "OPENROUTER_API_KEY",
  "OPENAI_API_KEY",
  "ZAI_API_KEY",
  "GLM_API_KEY",
  "KIMI_API_KEY",
  "MINIMAX_API_KEY",
];
/** Read per request on this base and able to change a native answer's model. */
const PER_REQUEST_KEYS = [
  "CLAUDISH_NATIVE_MODEL_PIN",
  "CLAUDISH_NATIVE_PIN_AUTO",
  "CLAUDISH_CAPABILITY_VOCAB",
  "CLAUDISH_PROXY_KEY",
  "CLAUDISH_PROXY_KEY_PREVIOUS",
  "CLAUDISH_CAPTURE_DIR",
  "CLAUDISH_DEFAULT_PROVIDER",
  "CLAUDE_TEST_UPSTREAM",
];
/** Plus a FULL CLAUDISH_FAILOVER_* wipe: this seat's interactive shells carry
 *  the real cascade env, and the switches under test must start absent. */
let sandboxedFailoverKeys: string[] = [];
let savedFailoverEnv: Record<string, string | undefined> = {};
const savedEnv: Record<string, string | undefined> = {};

const realFetch = globalThis.fetch.bind(globalThis);
let proxy: ProxyServer | null = null;
let proxyPort = 0;
/** One entry per upstream call: the lane it reached, the model it carried and
 *  the CREDENTIAL it carried (null = header absent). */
let calls: WireCall[] = [];
let nativeAnswer: (stream: boolean) => Response = okNative;
/** The map the live proxy was built with — re-injected after every failover reset. */
let liveMap: Record<string, string> = {};

interface WireCall {
  lane: string;
  path: string;
  model: string;
  authorization: string | null;
  xApiKey: string | null;
}

/** Anthropic's answer: a message, or the event stream it sends a streamed request. */
function okNative(stream = false): Response {
  if (stream) {
    const frame = (event: string, data: Record<string, unknown>) =>
      `event: ${event}\ndata: ${JSON.stringify({ type: event, ...data })}\n\n`;
    const body =
      frame("message_start", {
        message: {
          id: "msg_1",
          type: "message",
          role: "assistant",
          model: "stub",
          content: [],
          stop_reason: null,
          usage: { input_tokens: 3, output_tokens: 1 },
        },
      }) +
      frame("content_block_start", { index: 0, content_block: { type: "text", text: "" } }) +
      frame("content_block_delta", {
        index: 0,
        delta: { type: "text_delta", text: "native" },
      }) +
      frame("content_block_stop", { index: 0 }) +
      frame("message_delta", {
        delta: { stop_reason: "end_turn", stop_sequence: null },
        usage: { output_tokens: 1 },
      }) +
      frame("message_stop", {});
    return new Response(body, { headers: { "content-type": "text/event-stream" } });
  }
  return Response.json({
    id: "msg_1",
    type: "message",
    role: "assistant",
    model: "stub",
    content: [{ type: "text", text: "native" }],
    stop_reason: "end_turn",
    usage: { input_tokens: 3, output_tokens: 1 },
    input_tokens: 3,
  });
}

/** Anthropic's answer to a model id it does not serve. */
function notFoundNative(): Response {
  return Response.json(
    { type: "error", error: { type: "not_found_error", message: "model: not found" } },
    { status: 404 }
  );
}

function okOpenAi(stream: boolean): Response {
  if (!stream) {
    return Response.json({
      id: "c",
      object: "chat.completion",
      model: "m",
      choices: [
        { index: 0, message: { role: "assistant", content: "budget" }, finish_reason: "stop" },
      ],
      usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
    });
  }
  const body = [
    `data: {"id":"c","object":"chat.completion.chunk","model":"m","choices":[{"index":0,"delta":{"role":"assistant","content":"budget"},"finish_reason":null}]}\n\n`,
    `data: {"id":"c","object":"chat.completion.chunk","model":"m","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":3,"completion_tokens":1,"total_tokens":4}}\n\n`,
    "data: [DONE]\n\n",
  ].join("");
  return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

const ep = (name: string, extra: Record<string, unknown> = {}) => ({
  kind: "simple",
  url: `http://fake.invalid/${name}/v1`,
  format: "openai",
  apiKey: "test-key",
  ...extra,
});

const DEFAULT_ENDPOINTS = {
  "nom-ep": ep("nominal"),
  "step-ep": ep("step"),
  "own-ep": ep("own"),
};

/** Register the fake providers through the SAME entry point the proxy uses,
 *  with an explicit config: no file is written. */
function registerEndpoints(customEndpoints: Record<string, unknown>): void {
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

interface StartOptions {
  /** The launch's `modelMap`; `{}` = none. */
  map?: Record<string, string>;
  /** The launch's `--model`. */
  model?: string;
  endpoints?: Record<string, unknown>;
  /** The failover environment; `{}` = inert. */
  cascade?: Record<string, string>;
  /** The launch's /model lineup — a spec it lists is routed as sent. */
  lineup?: Array<{ model: string; label: string }>;
  /** Set in the process BEFORE the proxy is built. */
  env?: Record<string, string>;
  /** The launch's native signing; unset is the proxy's `inbound` rule. */
  signing?: NativeSigning;
}

async function start(opts: StartOptions = {}): Promise<void> {
  registerEndpoints(opts.endpoints ?? DEFAULT_ENDPOINTS);
  process.env.ANTHROPIC_API_KEY = PROCESS_KEY;
  for (const [k, v] of Object.entries(opts.env ?? {})) process.env[k] = v;
  liveMap = opts.map ?? MODEL_MAP;
  proxy = await proxyServer.createProxyServer(0, undefined, opts.model, false, undefined, liveMap, {
    callerAuth: "network",
    quiet: true,
    ...(opts.lineup ? { modelLineup: opts.lineup } : {}),
    ...(opts.signing ? { nativeSigning: opts.signing } : {}),
  });
  proxyPort = Number(new URL(proxy.url).port);
  // createProxyServer reads the process env; the cascade is armed afterwards.
  arm(opts.cascade ?? CASCADE_ENV);
}

/** Re-init the failover module and re-inject the nominal resolver
 *  (resetFailoverForTests clears it; the proxy injected its own at startup). */
function arm(env: Record<string, string>): void {
  resetFailoverForTests({ ...env });
  setRoleNominalResolver((role) => liveMap[role]);
}

function post(
  path: string,
  model: string,
  headers: Record<string, string> = {},
  content = "hi",
  /** false: the request carries no credential of its own. */
  ownCredential = true,
  stream = false
): Promise<Response> {
  return realFetch(`http://127.0.0.1:${proxyPort}${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "anthropic-version": "2023-06-01",
      ...(ownCredential ? { authorization: `Bearer ${CLIENT_KEY}` } : {}),
      connection: "close",
      ...headers,
    },
    body: JSON.stringify({
      model,
      max_tokens: 16,
      stream,
      metadata: { user_id: SESSION },
      messages: [{ role: "user", content }],
    }),
  });
}

beforeEach(() => {
  calls = [];
  nativeAnswer = okNative;
  for (const k of [...SANDBOX_ENV_KEYS, ...PER_REQUEST_KEYS]) {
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
  globalThis.fetch = (async (input: any, init?: any) => {
    const isRequest = input instanceof Request;
    const url = isRequest
      ? input.url
      : typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : String(input?.url ?? "");
    const headers = new Headers(isRequest ? input.headers : (init?.headers ?? undefined));
    let body: any = {};
    try {
      const raw: unknown = isRequest ? await input.clone().arrayBuffer() : init?.body;
      let text = "";
      if (typeof raw === "string") text = raw;
      else if (raw instanceof ArrayBuffer || Buffer.isBuffer(raw)) {
        // A body past the floor leaves gzipped (#909, request bodies only) —
        // the stub reads what Anthropic would.
        const bytes = Buffer.from(raw as ArrayBuffer);
        text = (headers.get("content-encoding") === "gzip" ? gunzipSync(bytes) : bytes).toString(
          "utf-8"
        );
      }
      body = text ? JSON.parse(text) : {};
    } catch {
      // an unreadable body is recorded as such
    }
    const u = new URL(url);
    const model = typeof body?.model === "string" ? body.model : "<unreadable>";
    const record = (lane: string): void => {
      calls.push({
        lane,
        path: u.pathname,
        model,
        authorization: headers.get("authorization"),
        xApiKey: headers.get("x-api-key"),
      });
    };
    if (u.hostname === "api.anthropic.com") {
      record("native");
      // Anthropic serves no id spelled `anthropic@…`: a spelled id on the wire
      // is its own refusal, never a 200 (one of this base's three measured
      // pre-port answers — see the header).
      if (model.includes("@")) return notFoundNative();
      return nativeAnswer(body?.stream === true);
    }
    if (url.startsWith("http://fake.invalid/")) {
      record(u.pathname.split("/")[1]);
      if (!u.pathname.endsWith("/chat/completions")) return new Response("{}", { status: 404 });
      return okOpenAi(body?.stream === true);
    }
    // Background warmers (pricing / catalog / recommended) and anything else.
    return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
});

afterEach(async () => {
  globalThis.fetch = realFetch;
  if (proxy) {
    await proxy.shutdown();
    proxy = null;
  }
  for (const k of [...SANDBOX_ENV_KEYS, ...PER_REQUEST_KEYS]) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  for (const k of sandboxedFailoverKeys) {
    const v = savedFailoverEnv[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  // A knob a test SET that the sandbox never captured must not outlive the file.
  for (const k of Object.keys(process.env)) {
    if (k.startsWith("CLAUDISH_FAILOVER_") && !(k in savedFailoverEnv)) delete process.env[k];
  }
  resetFailoverForTests();
});

/** The one wire request an `anthropic@<id>` must produce: the native lane,
 *  the bare id, signed by the CLIENT's own credential. */
const nativeCall = (path: string, model: string): WireCall => ({
  lane: "native",
  path,
  model,
  authorization: `Bearer ${CLIENT_KEY}`,
  xApiKey: null,
});

// ─── module pins ─────────────────────────────────────────────────────────────

describe("explicitNativeModel (#1855)", () => {
  test("U1: only the `anthropic@` spelling names the native lane", () => {
    expect(explicitNativeModel("anthropic@claude-sonnet-5-6")).toBe("claude-sonnet-5-6");
    expect(explicitNativeModel("Anthropic@claude-haiku-5-5")).toBe("claude-haiku-5-5");
    for (const other of [
      "claude-sonnet-5-6",
      "anthropic/claude-sonnet-5-6",
      "or@anthropic/claude-sonnet-5-6",
      "anthropic-payg-coursia@claude-haiku-5-5",
      "anthropic@",
      // This base's builtin Claude API keeps its own shortcuts (`a@`, `api@`):
      // #1855 names one spelling, `anthropic@`.
      "a@claude-haiku-5-5",
      "api@claude-sonnet-5-6",
    ]) {
      expect(explicitNativeModel(other)).toBeUndefined();
    }
  });

  test("U2: no role; on this base the wire id is never a version pin", () => {
    expect(roleOfRequest("anthropic@claude-sonnet-5-6")).toBeNull();
    expect(roleOfRequest("claude-sonnet-5-6")).toBe("sonnet");
    // main carries the id through `resolveNativeModelPin`, before its kill
    // switch. Here that function returns undefined for ANY `@` spec: the id
    // rides the `claude@<id>` seam (`RequestResolution.nativeModel`), which
    // the switch does not govern — V4 pins the route.
    const map = { opus: "claude-opus-5-6" };
    expect(proxyServer.resolveNativeModelPin("anthropic@claude-opus-5-5", map, {})).toBeUndefined();
    expect(
      proxyServer.resolveNativeModelPin("anthropic@claude-opus-5-5", map, {
        CLAUDISH_NATIVE_MODEL_PIN: "0",
      })
    ).toBeUndefined();
  });
});

// ─── route pins ──────────────────────────────────────────────────────────────

describe("an anthropic@<id> request through the routes (#1855)", () => {
  test("R1: /v1/messages reaches Anthropic with the bare id, past the mapping and the armed cascade", async () => {
    await start();
    for (const id of ["claude-sonnet-5-6", "claude-haiku-5-5"]) {
      const r = await post("/v1/messages", `anthropic@${id}`);
      expect(r.status).toBe(200);
      expect(r.headers.get("x-claudish-served-model")).toBe(id);
    }
    expect(calls).toEqual([
      nativeCall("/v1/messages", "claude-sonnet-5-6"),
      nativeCall("/v1/messages", "claude-haiku-5-5"),
    ]);
    expect(getSessionDwellPinForTests("sonnet", SESSION)).toBeNull();
  });

  test("R2: a machine with its own sonnet nominal does not take it either", async () => {
    await start();
    const r = await post("/v1/messages", "anthropic@claude-sonnet-5-6", {
      "x-claudish-machine": MACHINE,
    });
    expect(r.status).toBe(200);
    expect(calls).toEqual([nativeCall("/v1/messages", "claude-sonnet-5-6")]);
  });

  test("R3: /v1/chat/completions and count_tokens follow the same rule", async () => {
    await start();
    const chat = await post("/v1/chat/completions", "anthropic@claude-sonnet-5-6");
    expect(chat.status).toBe(200);
    const count = await post("/v1/messages/count_tokens", "anthropic@claude-sonnet-5-6");
    expect(count.status).toBe(200);
    expect(calls).toEqual([
      nativeCall("/v1/messages", "claude-sonnet-5-6"),
      nativeCall("/v1/messages/count_tokens", "claude-sonnet-5-6"),
    ]);
  });

  test("R4: a native usage wall surfaces, with no substitute and no failover state", async () => {
    await start();
    arm({
      CLAUDISH_FAILOVER_SONNET: "step-ep@fake-step",
      CLAUDISH_FAILOVER_AUTO: "1",
      CLAUDISH_FAILOVER_ARM_AFTER: "1",
    });
    nativeAnswer = () =>
      Response.json(
        {
          type: "error",
          error: { type: "rate_limit_error", message: "You have reached your weekly usage limit" },
        },
        { status: 429 }
      );
    const r = await post("/v1/messages", "anthropic@claude-sonnet-5-6");
    expect(r.status).toBe(429);
    expect(calls).toEqual([nativeCall("/v1/messages", "claude-sonnet-5-6")]);
    expect(getActiveFailovers()).toEqual([]);
  });

  test("R10: a config arm on the request's own machine (`sonnet@<machine>`) does not take it either", async () => {
    await start({
      cascade: { ...CASCADE_ENV, CLAUDISH_FAILOVER_ACTIVE: `sonnet@${MACHINE}` },
    });
    // With and without the machine header: the arm is keyed on the machine.
    const bare = await post("/v1/messages", "anthropic@claude-sonnet-5-6");
    expect(bare.status).toBe(200);
    const armed = await post("/v1/messages", "anthropic@claude-sonnet-5-6", {
      "x-claudish-machine": MACHINE,
    });
    expect(armed.status).toBe(200);
    expect(calls).toEqual([
      nativeCall("/v1/messages", "claude-sonnet-5-6"),
      nativeCall("/v1/messages", "claude-sonnet-5-6"),
    ]);
  });

  test("R7 (control): the bare role name keeps its role — the armed step serves it", async () => {
    await start();
    const r = await post("/v1/messages", "claude-sonnet-5-6");
    expect(r.status).toBe(200);
    expect(calls.map((c) => c.lane)).toEqual(["step"]);
    const h = await post("/v1/messages", "claude-haiku-5-5");
    expect(h.status).toBe(200);
    expect(calls.map((c) => c.lane)).toEqual(["step", "nominal"]);
  });

  test("R9: the role lane's declared window does not refuse a request bound for the native lane (#565)", async () => {
    // Every candidate of the role's path declares a window, or the census
    // stands down. Own endpoint names: a declared limit is registered per
    // name for the life of the process.
    const small = (name: string) => ep(name, { contextLimit: 100 });
    const map = { sonnet: "sm-nom-ep@budget-sonnet", haiku: "sm-nom-ep@budget-haiku" };
    await start({
      map,
      endpoints: { "sm-nom-ep": small("sm-nominal"), "sm-step-ep": small("sm-step") },
      cascade: {
        ...CASCADE_ENV,
        CLAUDISH_FAILOVER_SONNET: "sm-step-ep@fake-step",
        CLAUDISH_MACHINE_NOMINAL: `sonnet@${MACHINE}=sm-nom-ep@own-sonnet`,
      },
    });
    const long = "word ".repeat(4_000);
    const r = await post("/v1/messages", "anthropic@claude-haiku-5-5", {}, long);
    expect(r.status).toBe(200);
    expect(calls).toEqual([nativeCall("/v1/messages", "claude-haiku-5-5")]);
    // Control: the same body on the role name is refused locally, no upstream call.
    const control = await post("/v1/messages", "claude-haiku-5-5", {}, long);
    expect(control.status).toBe(200);
    expect(calls).toHaveLength(1);
  });
});

// ─── this base's own lanes ───────────────────────────────────────────────────

describe("the lanes this base adds (#1855 port)", () => {
  test("V2: an id with no role keyword is native as named — not the builtin Claude API on the process key", async () => {
    await start();
    const r = await post("/v1/messages", "anthropic@some-model");
    expect(r.status).toBe(200);
    expect(r.headers.get("x-claudish-served-model")).toBe("some-model");
    expect(calls).toEqual([nativeCall("/v1/messages", "some-model")]);
  });

  test("V3: the launch's --model does not take it", async () => {
    await start({ map: {}, model: "nom-ep@start-model" });
    const r = await post("/v1/messages", "anthropic@some-model");
    expect(r.status).toBe(200);
    expect(calls).toEqual([nativeCall("/v1/messages", "some-model")]);
  });

  test("V4: the version pin's kill switch changes nothing — the id is the wire form, not a pin", async () => {
    await start({ env: { CLAUDISH_NATIVE_MODEL_PIN: "0" } });
    const r = await post("/v1/messages", "anthropic@claude-opus-5-5");
    expect(r.status).toBe(200);
    expect(r.headers.get("x-claudish-served-model")).toBe("claude-opus-5-5");
    expect(calls).toEqual([nativeCall("/v1/messages", "claude-opus-5-5")]);
  });

  test("V5: under proxy-key auth the launch's own rule holds — the cluster key never reaches Anthropic, a keyless request is refused first", async () => {
    await start({ env: { CLAUDISH_PROXY_KEY: CLUSTER_KEY } });
    // A client of the cluster: authenticated by the cluster key, served on the
    // node's STORED key (the pass-through's #282 swap — the credential the
    // fleet's clients are served with, for a bare native id as for this one).
    const swapped = await post(
      "/v1/messages",
      "anthropic@claude-sonnet-5-6",
      { "x-proxy-key": CLUSTER_KEY },
      "hi",
      false
    );
    expect(swapped.status).toBe(200);
    expect(swapped.headers.get("x-claudish-served-model")).toBe("claude-sonnet-5-6");
    expect(calls).toEqual([
      {
        lane: "native",
        path: "/v1/messages",
        model: "claude-sonnet-5-6",
        authorization: null,
        xApiKey: PROCESS_KEY,
      },
    ]);
    // Keyless: the auth middleware enforces the cluster key as for any explicit
    // spec — the spelling is not admitted keyless onto the native lane.
    const keyless = await post("/v1/messages", "anthropic@claude-sonnet-5-6", {}, "hi", false);
    expect(keyless.status).toBe(401);
    expect(calls).toHaveLength(1);
    // A client that holds an Anthropic credential of its own: that one signs.
    const own = await post("/v1/messages", "anthropic@claude-sonnet-5-6", {
      "x-proxy-key": CLUSTER_KEY,
    });
    expect(own.status).toBe(200);
    expect(calls[1]).toEqual(nativeCall("/v1/messages", "claude-sonnet-5-6"));
  });

  test("V6: a `+mode` / `#speed` marker or a `:N` suffix is REFUSED with the reason — never dropped, nothing reaches an upstream", async () => {
    await start();
    // The native lane forwards the request as it is: a marker or a `:N` it
    // cannot honour is refused, exactly as `claude@<id>+pro` / `:N` is on this
    // base (the pristine base instead forwards a bare `claude-haiku-5-5+pro`
    // with the marker still in the id — measured; what the real service
    // answers to such an id was not measured).
    for (const [spec, needle] of [
      ["anthropic@claude-sonnet-5-6+pro", "speed and mode markers cannot apply"],
      ["anthropic@claude-haiku-5-5#fast", "speed and mode markers cannot apply"],
      ["anthropic@claude-haiku-5-5:3", "takes no :N concurrency suffix"],
    ] as const) {
      const r = await post("/v1/messages", spec);
      expect(r.status).toBe(400);
      const body = await r.text();
      expect(body).toContain("invalid_request_error");
      expect(body).toContain(`claudish: ${spec}: anthropic@ names the native lane`);
      expect(body).toContain(needle);
    }
    // An unknown marker keeps the split's own refusal.
    const bogus = await post("/v1/messages", "anthropic@claude-haiku-5-5+bogus");
    expect(bogus.status).toBe(400);
    const bogusText = await bogus.text();
    expect(bogusText).toContain("unknown mode");
    expect(bogusText).toContain("+bogus");
    expect(bogusText).toContain("(modes: +standard, +pro)");
    expect(calls).toEqual([]);
  });

  test("V9: a request that carries no credential of its own is signed by the launch's rule — here this process's key (`inbound`), as a bare native name is", async () => {
    await start();
    // No proxy key: the auth middleware is not registered, so a keyless request
    // is admitted. The `inbound` rule of a native request on this base: the
    // request's own credentials, else this process's key. Main refuses the
    // keyless shape (#296 shape A); this base's rule for a native request is
    // kept, not replaced.
    const r = await post("/v1/messages", "anthropic@claude-sonnet-5-6", {}, "hi", false);
    expect(r.status).toBe(200);
    expect(r.headers.get("x-claudish-served-model")).toBe("claude-sonnet-5-6");
    expect(calls).toEqual([
      {
        lane: "native",
        path: "/v1/messages",
        model: "claude-sonnet-5-6",
        authorization: null,
        xApiKey: PROCESS_KEY,
      },
    ]);
  });

  test("V7: no notice on either ingress — the spelling is not a role, so nothing is announced for it", async () => {
    await start();
    // The arm is really there: the state says the pair is armed…
    expect(getActiveFailovers().some((f) => f.role === "sonnet")).toBe(true);
    // …and the same launch announces the armed step to the bare role name, on
    // both ingresses. The absence measured next is an absence, not a missing
    // banner: `/v1/messages` appends the condensation notice to a non-streamed
    // message and a block-0 banner to a stream; `/v1/chat/completions` carries
    // it in a header (#229), never the content.
    const control = await post("/v1/messages", "claude-sonnet-5-6");
    expect(await control.text()).toContain("[claudish]");
    const controlStream = await post("/v1/messages", "claude-sonnet-5-6", {}, "hi", true, true);
    expect(await controlStream.text()).toContain("You are serving this session as");
    const controlChat = await post("/v1/chat/completions", "claude-sonnet-5-6");
    expect(controlChat.headers.get("x-claudish-failover-notice")).not.toBeNull();

    const r = await post("/v1/messages", "anthropic@claude-sonnet-5-6");
    expect(r.status).toBe(200);
    const text = await r.text();
    expect(text).toContain("native");
    expect(text).not.toContain("[claudish]");
    const streamed = await post(
      "/v1/messages",
      "anthropic@claude-sonnet-5-6",
      {},
      "hi",
      true,
      true
    );
    expect(streamed.status).toBe(200);
    expect(await streamed.text()).not.toContain("[claudish]");
    const chat = await post("/v1/chat/completions", "anthropic@claude-sonnet-5-6");
    expect(chat.status).toBe(200);
    expect(chat.headers.get("x-claudish-failover-notice")).toBeNull();
    expect(calls.length).toBeGreaterThan(0);
    // Every wire request of this test, the controls' excepted, is the client's
    // own credential on the native lane.
    expect(calls.slice(3)).toEqual([
      nativeCall("/v1/messages", "claude-sonnet-5-6"),
      nativeCall("/v1/messages", "claude-sonnet-5-6"),
      nativeCall("/v1/messages", "claude-sonnet-5-6"),
    ]);
  });

  test("V8 (control): a cascade step the OPERATOR spelled `anthropic@<id>` is a concrete — it keeps its route, never the client's credential", async () => {
    await start({
      cascade: { ...CASCADE_ENV, CLAUDISH_FAILOVER_SONNET: "anthropic@claude-haiku-5-5" },
    });
    const r = await post("/v1/messages", "claude-sonnet-5-6");
    // #1855 is the CLIENT's spelling. A step is the operator's decision about a
    // lane: on this base it names the builtin Claude API. This harness holds
    // no cloud catalog, so that lane answers its own refusal and nothing is
    // called; with a catalog the call is signed by the PROCESS's key. Either
    // way the step is never served on the client's own credential.
    expect(calls.filter((c) => c.authorization === `Bearer ${CLIENT_KEY}`)).toEqual([]);
    expect(r.headers.get("x-claudish-served-model")).not.toBe("claude-sonnet-5-6");
  });
});

// ─── a spelling the LAUNCH lists ─────────────────────────────────────────────

describe("a spelling the launch lists (#1855 port)", () => {
  const LISTED = "anthropic@claude-haiku-5-5";
  const lineup = [{ model: LISTED, label: "Claude API haiku" }];

  test("V10 (control): it keeps the base's role — the armed step still serves it", async () => {
    await start({
      map: { haiku: "nom-ep@budget-haiku" },
      cascade: {
        CLAUDISH_FAILOVER_HAIKU: "step-ep@fake-step",
        CLAUDISH_FAILOVER_ACTIVE: "haiku",
        CLAUDISH_FAILOVER_AUTO: "1",
        CLAUDISH_FAILOVER_ARM_AFTER: "1",
      },
      lineup,
    });
    // #1855 exempts a spelling the CLIENT brings on its own. A /model row the
    // launch lists is the launch's own decision: it keeps the base's route
    // (the builtin Claude API) and the base's role — the arm diverts the whole
    // role, this one included. Measured on the pristine base: the step serves
    // it. This harness holds no cloud catalog, so the builtin lane would
    // answer its own refusal — the step's call is the proof.
    const r = await post("/v1/messages", LISTED);
    expect(r.status).toBe(200);
    expect(calls.map((c) => c.lane)).toEqual(["step"]);
    expect(calls.filter((c) => c.authorization === `Bearer ${CLIENT_KEY}`)).toEqual([]);
  });

  test("V11 (control): it keeps the base's nominal — the role lane's declared window still refuses it (#565)", async () => {
    const small = (name: string) => ep(name, { contextLimit: 100 });
    await start({
      map: { haiku: "sm-nom-ep@budget-haiku" },
      endpoints: { "sm-nom-ep": small("sm-nominal"), "sm-step-ep": small("sm-step") },
      cascade: {
        CLAUDISH_FAILOVER_HAIKU: "sm-step-ep@fake-step",
        CLAUDISH_FAILOVER_ACTIVE: "haiku",
        CLAUDISH_FAILOVER_AUTO: "1",
        CLAUDISH_FAILOVER_ARM_AFTER: "1",
      },
      lineup,
    });
    // The nominal of a listed spelling stays the role's own lane (the base's
    // resolution), so the #565 census weighs its declared window and refuses
    // the request locally — no upstream call at all.
    const long = "word ".repeat(4_000);
    const r = await post("/v1/messages", LISTED, {}, long);
    expect(r.status).toBe(200);
    expect(await r.text()).toContain("exceeds every declared context window");
    expect(calls).toEqual([]);
  });
});

// ─── wiring ──────────────────────────────────────────────────────────────────

describe("wiring (#1855 port)", () => {
  test("W1: the #1855 return sits after the marker split and the shadowed-name refusal, before any routing", () => {
    const start = SOURCE.indexOf("const resolveHandlerForRequest = async (");
    const end = SOURCE.indexOf("// 3. Check for Poe Model", start);
    const body = SOURCE.slice(start, end);
    expect(start).toBeGreaterThan(0);
    const shadowedAt = body.indexOf("const shadowed = shadowedEndpointRefusal(");
    const markersAt = body.indexOf("const markers = splitWireMarkers(target);");
    // The return's own statement, so removing the return is red here too.
    const nativeAt = body.indexOf("out.nativeModel = explicitNativeModel(target) as string;");
    const routeAt = body.indexOf("const decision = proxyRouteDecision(target);");
    for (const [name, at] of [
      ["shadowedEndpointRefusal", shadowedAt],
      ["splitWireMarkers", markersAt],
      ["the #1855 return", nativeAt],
      ["proxyRouteDecision", routeAt],
    ] as const) {
      expect(at, name).toBeGreaterThan(0);
    }
    // An operator's endpoint named `anthropic` keeps its refusal (this base's
    // counterpart of main's R8); what the marker split takes off the spec is
    // read by the return (V6), so the return sits after it.
    expect(shadowedAt).toBeLessThan(markersAt);
    expect(markersAt).toBeLessThan(nativeAt);
    expect(nativeAt).toBeLessThan(routeAt);
  });
});

// ─── the refusal on a launch that signs login-only ───────────────────────────

describe("the refusal of an anthropic@<id> request on a launch that signs login-only", () => {
  // #1855 keeps the launch's rule for the request, and some launches sign with a
  // Claude login only: the MCP server's two proxies, the TUI's and `--probe`'s
  // probe proxies, `serve` without the API-billing opt-in, a launch that runs
  // Claude on its login. There the request is refused whenever it carries no
  // Claude login, and its 401 must not advise `anthropic@<id>` — the spelling
  // that launch refuses too (the bare name's text did). Built here in the fleet
  // auth mode like every proxy of this file: the signing rule reads no auth mode.
  const ID = "claude-sonnet-5-6";
  const SPEC = `anthropic@${ID}`;
  /** Anthropic's key shape, a stub: a login-only launch must never send it. */
  const CALLER_KEY = "sk-ant-api03-caller-stub";
  const LAUNCH_KEY = "sk-ant-api03-launch-stub";

  /** The message of the 401 `authentication_error` the request is answered with. */
  async function refusal(
    path: string,
    model: string,
    headers: Record<string, string> = {}
  ): Promise<string> {
    const r = await post(path, model, headers, "hi", false);
    expect(r.status).toBe(401);
    const body = (await r.json()) as { error: { type: string; message: string } };
    expect(body.error.type).toBe("authentication_error");
    return body.error.message;
  }

  test("L1: no login — 401 with the Claude API's own text, nothing upstream, the process's key never used", async () => {
    await start({ signing: LOGIN_ONLY_SIGNING });
    expect(await refusal("/v1/messages", SPEC)).toBe(CLAUDE_API_SPEC_NO_LOGIN);
    expect(calls).toEqual([]);
  });

  test("L2: an API key and no login — 401, the key is not used", async () => {
    await start({ signing: LOGIN_ONLY_SIGNING });
    expect(await refusal("/v1/messages", SPEC, { "x-api-key": CALLER_KEY })).toBe(
      CLAUDE_API_SPEC_API_KEY_REQUEST
    );
    expect(calls).toEqual([]);
  });

  test("L3: a bearer that is not a Claude login is no login", async () => {
    await start({ signing: LOGIN_ONLY_SIGNING });
    expect(
      await refusal("/v1/messages", SPEC, { authorization: "Bearer not-a-claude-login" })
    ).toBe(CLAUDE_API_SPEC_NO_LOGIN);
    expect(calls).toEqual([]);
  });

  test("L4: count_tokens answers the same on both credentials", async () => {
    await start({ signing: LOGIN_ONLY_SIGNING });
    const path = "/v1/messages/count_tokens";
    expect(await refusal(path, SPEC)).toBe(CLAUDE_API_SPEC_NO_LOGIN);
    expect(await refusal(path, SPEC, { "x-api-key": CALLER_KEY })).toBe(
      CLAUDE_API_SPEC_API_KEY_REQUEST
    );
    expect(calls).toEqual([]);
  });

  test("L5 (control): with a Claude login the request is served, on that login alone", async () => {
    await start({ signing: LOGIN_ONLY_SIGNING });
    const r = await post("/v1/messages", SPEC, { "x-api-key": CALLER_KEY });
    expect(r.status).toBe(200);
    expect(r.headers.get("x-claudish-served-model")).toBe(ID);
    expect(calls).toEqual([nativeCall("/v1/messages", ID)]);
  });

  test("L6 (control): a `claude@<id>` request on the same launch keeps the subscription's texts", async () => {
    // No mapping and no armed cascade: a `claude@<id>` request keeps its role,
    // and this harness's sonnet nominal (or armed step) would serve it instead
    // of letting the refusal show.
    await start({ map: {}, cascade: {}, signing: LOGIN_ONLY_SIGNING });
    const sub = `claude@${ID}`;
    expect(await refusal("/v1/messages", sub)).toBe(CLAUDE_SUBSCRIPTION_NO_LOGIN);
    expect(await refusal("/v1/messages", sub, { "x-api-key": CALLER_KEY })).toBe(
      CLAUDE_SUBSCRIPTION_API_KEY_REQUEST
    );
    expect(calls).toEqual([]);
  });

  test("L7 (control): on a launch that signs with its key the same keyless request is served on that key", async () => {
    await start({ signing: { kind: "launch-key", key: () => LAUNCH_KEY } });
    const r = await post("/v1/messages", SPEC, {}, "hi", false);
    expect(r.status).toBe(200);
    expect(calls).toEqual([
      {
        lane: "native",
        path: "/v1/messages",
        model: ID,
        authorization: null,
        xApiKey: LAUNCH_KEY,
      },
    ]);
  });

  test("L8: the Claude API texts advise no spelling or flag these launches refuse, and read as no spent allowance", () => {
    for (const text of [CLAUDE_API_SPEC_NO_LOGIN, CLAUDE_API_SPEC_API_KEY_REQUEST]) {
      // The bare names' advice, which loops on a login-only launch.
      expect(text).not.toContain("anthropic@<id> for the Claude API");
      expect(text).not.toContain("--anthropic-api-billing");
      // What they say instead: the request, the launch's rule, a launch that
      // serves the Claude API on a key.
      expect(text).toContain("Claude API request: anthropic@<id> names the Claude API");
      expect(text).toContain("Claude Code login only, never with an API key");
      expect(text).toMatch(
        /a launch that signs with your key, such as claudish --model anthropic@<id>\.$/
      );
      // Load-bearing wording: this answer is a 401, and one that reads as a
      // spent allowance would arm a cascade.
      expect(isQuotaExhaustionError(401, text)).toBe(false);
      expect(isQuotaExhaustion(401, text)).toBe(false);
    }
    // The two differ by the credential the request carried, as the bare names' do.
    expect(CLAUDE_API_SPEC_NO_LOGIN).toContain("this request carries no login");
    expect(CLAUDE_API_SPEC_API_KEY_REQUEST).toContain("(x-api-key) is not used here");
    // The marked rule is the launch's own, marked and nothing else.
    expect(API_SPEC_LOGIN_ONLY_SIGNING).toEqual({ kind: "login-only", explicitApiSpec: true });
  });
});
