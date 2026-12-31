/**
 * #1490 — per-machine role nominal (`CLAUDISH_MACHINE_NOMINAL`) — route-level pin.
 *
 * `CLAUDISH_MACHINE_NOMINAL=sonnet@<machine>=<target>` makes ONE machine's
 * requests for a role resolve to that target as the role's nominal — an
 * operator routing choice, not a failover arm. Three candidates, in order, for
 * that machine only:
 *   1. its own nominal — served UNANNOUNCED (it is not a substitution);
 *   2. the role's fleet nominal (`modelMap[role]`) when the override's bucket is
 *      walled — served ANNOUNCED (it is a substitution for this machine);
 *   3. the role's cascade, when both buckets are walled — as for every machine.
 * An explicit arm (`role@machine` or role-wide) still wins, every other machine
 * and every request without X-Claudish-Machine is untouched, and with the
 * variable unset or empty nothing changes.
 *
 * Drives the REAL /v1/messages and /v1/chat/completions routes in-process
 * (same harness contract as proxy-server-machine-arm-route.test.ts: the proxy
 * listens, the upstream is a fetch stub — never `Bun.serve`, #604).
 *
 * Buckets here are custom-endpoint names: the fleet sonnet nominal draws on
 * `nom-ep`, the override on `own-ep`, the cascade step on `s0-ep`.
 *
 * Mutation proof (each guard, one mutant):
 *   - `resolveNominalTarget` ignoring its `machine` argument ⇒ N1, N13 red
 *     (the fleet nominal is paid for the override machine);
 *   - `machineNominalPhaseOf` answering `cascade` on a walled override ⇒ N4/N4b
 *     red (s0 paid, the fleet nominal never is);
 *   - `machineNominalPhaseOf` skipping the arm test ⇒ N6 red (the fleet nominal
 *     answers an armed machine);
 *   - `machineNominalForRequest` dropping the alias-only pin exemption ⇒ N11
 *     red (the pin is rewritten to the override);
 *   - the loop's RoutingError branch not setting `machineNominalUnroutable` ⇒
 *     N10 red (the override is re-entered until the walk's bound, then the
 *     routing error surfaces);
 *   - the `[Nominal]` parse accepting a flawed piece ⇒ N8 red;
 *   - the success/refusal bookkeeping keyed on `bucket` instead of
 *     `attemptBucket` ⇒ N4d / N4c red;
 *   - `maxAttempts` not grown for an override machine ⇒ N4e red;
 *   - the 2a swap resolving a cascade step in the fleet phase ⇒ N4 red (the
 *     route's resolution pins the session the loop never pinned);
 *   - the `[Nominal] SKIP` line always carrying today's wording (#2140) ⇒ N15
 *     red (the opted-out request counts a substitution that did not happen);
 *     always carrying the opted-out wording ⇒ N10 red.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  armFailover,
  getMachineNominals,
  getSessionDwellPinForTests,
  resetFailoverForTests,
} from "./fork/failover.js";
import { createProxyServer } from "./proxy-server.js";
import { sandboxedHomePath } from "./test-support/sandboxed-home-path.js";
import type { ProxyServer } from "./types.js";

// #1702/#1719 — NO fixed port is claimed here. The proxy binds an ephemeral
// port (0) and its URL is read from the running server (`ProxyServer.port`,
// which `createProxyServer` resolves from `server.address()`).
let PROXY_PORT = 0;
const UPSTREAM_PORT = 20245;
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
  "ANTHROPIC_AUTH_TOKEN",
  "CLAUDISH_NO_ANTHROPIC",
  "CLAUDISH_FAILOVER_ACTIVE",
  "CLAUDISH_PROXY_KEY",
  "CLAUDISH_PROXY_KEY_PREVIOUS",
  "CLAUDISH_CAPTURE_DIR",
  "CLAUDISH_DEFAULT_PROVIDER",
  // Read per request off process.env on the paths below — a seat's value must
  // not switch a notice or a walk off under the test.
  "CLAUDISH_MACHINE_NOMINAL",
  "CLAUDISH_FAILOVER_REQUEST_NOTE",
  "CLAUDISH_FAILOVER_NOTICE_STRIP",
  "CLAUDISH_FAILOVER_OVERLOAD_WALK",
  "CLAUDISH_FAILOVER_STEP_SKIP",
];
const savedEnv: Record<string, string | undefined> = {};

let activeProxy: ProxyServer | null = null;
const realFetch = globalThis.fetch;
let calls: Record<string, number> = {};
/** Every upstream tag starts at 0 — an endpoint that was never called reads 0,
 * never `undefined` (a typo in a tag would otherwise fail as a count, not hide). */
const zeroCalls = (): void => {
  calls = { nm: 0, ow: 0, s0: 0, hn: 0, h0: 0, h1: 0, px: 0 };
};
/** Per-test scripted upstream answers, keyed by endpoint tag. */
let upstreamAnswer: Record<string, () => Response> = {};
/** Every upstream request body, in call order — the #747 request-side serving
 * note is observable only here (on the OpenAI-shaped wire it travels as the
 * `system` message, so the whole body is kept, never a derived field). */
let upstreamBodies: string[] = [];
/** Every line the failover module wrote to stderr this test ([Failover], [Nominal]). */
let logLines: string[] = [];
const realStderrWrite = process.stderr.write.bind(process.stderr);
const realConsoleLog = console.log.bind(console.log);

const FLEET_SONNET = "nom-ep@fake-nom";
const OVERRIDE = "own-ep@fake-own";
/** sonnet: one cascade step; auto-arm on so a refusal CAN wall a bucket. */
const BASE_ENV = {
  CLAUDISH_FAILOVER_SONNET: "s0-ep@fake-s0",
  CLAUDISH_FAILOVER_SONNET_LABEL: "Step zero",
  CLAUDISH_FAILOVER_AUTO: "1",
} as Record<string, string>;
/** sonnet@m-own = own-ep; haiku (nominal hn-ep, step h0-ep) is the #681 origin. */
const HAIKU_ENV = {
  CLAUDISH_FAILOVER_HAIKU: "h0-ep@fake-h0>h1-ep@fake-h1",
} as Record<string, string>;
const OWN_OVERRIDE = { CLAUDISH_MACHINE_NOMINAL: `sonnet@m-own=${OVERRIDE}` } as Record<
  string,
  string
>;

function healthySSE(text = "Hello."): Response {
  const chunk = (delta: any, finish_reason: string | null = null) =>
    `data: ${JSON.stringify({
      id: "chatcmpl-fake",
      object: "chat.completion.chunk",
      created: 1,
      model: "fake-c",
      choices: [{ index: 0, delta, finish_reason }],
    })}\n\n`;
  const sse = `${chunk({ role: "assistant", content: "" })}${chunk({ content: text })}${chunk(
    {},
    "stop"
  )}data: [DONE]\n\n`;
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

function quotaWall(): Response {
  return new Response(
    JSON.stringify({ detail: "Check your subscription on https://example.invalid/subscription" }),
    { status: 402, headers: { "content-type": "application/json" } }
  );
}

/** #681/#431 — the vLLM context-overflow 400, verbatim family (Swift v0.31). */
function vllmContextOverflow400(): Response {
  return new Response(
    JSON.stringify({
      object: "error",
      message:
        "This model's maximum context length is 262144 tokens. However, you requested 294816 tokens (294816 in the prompt and 0 in the completion), which exceeds the maximum context length.",
      type: "BadRequestError",
      param: null,
      code: 400,
    }),
    { status: 400, headers: { "content-type": "application/json" } }
  );
}

async function postMessage(
  machine?: string,
  opts: {
    session?: string;
    stream?: boolean;
    path?: string;
    model?: string;
    headers?: Record<string, string>;
  } = {}
): Promise<Response> {
  return realFetch(`http://127.0.0.1:${PROXY_PORT}${opts.path ?? "/v1/messages"}`, {
    method: "POST",
    headers: {
      connection: "close",
      "Content-Type": "application/json",
      "anthropic-version": "2023-06-01",
      ...(machine ? { "X-Claudish-Machine": machine } : {}),
      ...(opts.headers ?? {}),
    },
    body: JSON.stringify({
      model: opts.model ?? "claude-sonnet-5",
      max_tokens: 64,
      stream: opts.stream ?? false,
      messages: [{ role: "user", content: "say hi" }],
      ...(opts.session ? { metadata: { user_id: opts.session } } : {}),
    }),
  });
}

async function postChat(machine?: string): Promise<Response> {
  return realFetch(`http://127.0.0.1:${PROXY_PORT}/v1/chat/completions`, {
    method: "POST",
    headers: {
      connection: "close",
      "Content-Type": "application/json",
      ...(machine ? { "X-Claudish-Machine": machine } : {}),
    },
    body: JSON.stringify({
      model: "claude-sonnet-5",
      max_tokens: 64,
      stream: false,
      messages: [{ role: "user", content: "say hi" }],
    }),
  });
}

/** The assistant text of a collected (stream:false) response — a notice rides
 * its own text block, so a "no notice" assertion reads the whole text. */
async function responseText(r: Response): Promise<string> {
  const body = (await r.json()) as { content?: { type?: string; text?: string }[] };
  return (body?.content ?? [])
    .filter((b) => b?.type === "text")
    .map((b) => b.text ?? "")
    .join("\n");
}

const noticeHeader = (r: Response): string => {
  const raw = r.headers.get("x-claudish-failover-notice");
  return raw ? Buffer.from(raw, "base64").toString("utf8") : "";
};

const linesWith = (needle: string): string[] => logLines.filter((l) => l.includes(needle));

beforeEach(() => {
  zeroCalls();
  upstreamAnswer = {};
  upstreamBodies = [];
  logLines = [];
  configExisted = existsSync(REAL_CONFIG_PATH);
  configBackup = configExisted ? readFileSync(REAL_CONFIG_PATH, "utf-8") : null;
  mkdirSync(CONFIG_DIR, { recursive: true });
  const ep = (name: string) => ({
    kind: "simple",
    url: `${UPSTREAM_BASE}/${name}/v1`,
    format: "openai",
    apiKey: "test-key",
  });
  writeFileSync(
    REAL_CONFIG_PATH,
    JSON.stringify({
      customEndpoints: {
        "nom-ep": ep("nm"), // fleet sonnet nominal
        "own-ep": ep("ow"), // the machine nominal
        "s0-ep": ep("s0"), // sonnet cascade step
        "hn-ep": ep("hn"), // fleet haiku nominal
        "h0-ep": ep("h0"), // haiku cascade step 0 (#681 origin)
        "h1-ep": ep("h1"), // haiku cascade step 1
        "pin-ep": ep("px"), // the alias-only explicit pin (#1150b)
        // No `ghost-ep`: the unroutable override (N10) names it on purpose.
      },
    }),
    "utf-8"
  );
  for (const k of SANDBOX_ENV_KEYS) {
    savedEnv[k] = process.env[k];
    delete process.env[k];
  }
  globalThis.fetch = (async (input: any, init: any) => {
    const url = typeof input === "string" ? input : String(input?.url ?? "");
    if (!url.startsWith(UPSTREAM_BASE)) return realFetch(input, init);
    const which = url.slice(UPSTREAM_BASE.length + 1, UPSTREAM_BASE.length + 3);
    calls[which] = (calls[which] ?? 0) + 1;
    upstreamBodies.push(typeof init?.body === "string" ? init.body : "");
    const scripted = upstreamAnswer[which];
    if (scripted) return scripted();
    return healthySSE();
  }) as typeof fetch;
  (process.stderr as any).write = ((chunk: any, ...rest: any[]) => {
    const text = typeof chunk === "string" ? chunk : String(chunk);
    for (const line of text.split("\n")) {
      if (line.includes("[Failover]") || line.includes("[Nominal]")) logLines.push(line);
    }
    return realStderrWrite(chunk, ...rest);
  }) as any;
  // The SKIP / ROLE-JUMP / 2a-swap markers are forceConsole (log(…, true)).
  console.log = ((...args: unknown[]) => {
    for (const a of args) {
      const text = typeof a === "string" ? a : String(a);
      for (const line of text.split("\n")) {
        if (
          line.includes("[Failover]") ||
          line.includes("[Nominal]") ||
          line.includes("[Proxy] Failover")
        ) {
          logLines.push(line);
        }
      }
    }
    return realConsoleLog(...args);
  }) as typeof console.log;
});

afterEach(async () => {
  (process.stderr as any).write = realStderrWrite;
  console.log = realConsoleLog;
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

async function spin(extraEnv: Record<string, string> = {}, withHaiku = false): Promise<void> {
  const roleMap: Record<string, string> = {
    sonnet: FLEET_SONNET,
    ...(withHaiku ? { haiku: "hn-ep@fake-hn" } : {}),
  };
  // A test that re-spins (another env, same port) releases the previous proxy
  // first — two listeners on one port is an EADDRINUSE, not a second server.
  if (activeProxy) {
    await activeProxy.shutdown();
    activeProxy = null;
  }
  activeProxy = await createProxyServer(0, undefined, undefined, false, undefined, roleMap, {
    quiet: true,
  });
  PROXY_PORT = activeProxy!.port;
  resetFailoverForTests({ ...BASE_ENV, ...(withHaiku ? HAIKU_ENV : {}), ...extraEnv });
}

// ── the three candidates ──────────────────────────────────────────────────────

describe("#1490 — the override machine's sonnet: own nominal → fleet nominal → cascade", () => {
  test("N1: the override machine's sonnet is served by ITS nominal — no notice, the served-model header names it", async () => {
    await spin(OWN_OVERRIDE);
    const r = await postMessage("m-own");
    expect(r.status).toBe(200);
    expect(calls.ow).toBe(1);
    expect(calls.nm).toBe(0);
    expect(calls.s0).toBe(0);
    const text = await responseText(r);
    expect(text).toContain("Hello.");
    expect(text).not.toContain("[claudish]");
    // #1128: the concrete that served, as the capture records it.
    expect(r.headers.get("x-claudish-served-model")).toContain("fake-own");
    // #747: no request-side serving note either — nothing was substituted.
    expect(upstreamBodies.at(-1) ?? "").not.toContain("[claudish]");

    // Streaming: block 0 is the model's own, never a banner.
    const s = await postMessage("m-own", { session: "sess-n1", stream: true });
    expect(s.status).toBe(200);
    const sse = await s.text();
    expect(sse).not.toContain("[claudish]");
    expect(sse).toContain("Hello.");
    expect(s.headers.get("x-claudish-served-model")).toContain("fake-own");
    expect(calls.ow).toBe(2);
    expect(calls.nm).toBe(0);
    expect(getSessionDwellPinForTests("sonnet", "sess-n1")).toBeNull(); // a nominal is never pinned
  }, 30_000);

  test("N2: another machine's sonnet is unchanged — the fleet nominal, no notice", async () => {
    await spin(OWN_OVERRIDE);
    const r = await postMessage("m-other");
    expect(r.status).toBe(200);
    expect(calls.nm).toBe(1);
    expect(calls.ow).toBe(0);
    expect(await responseText(r)).not.toContain("[claudish]");
    expect(r.headers.get("x-claudish-served-model")).toContain("fake-nom");
  }, 30_000);

  test("N3: a request without X-Claudish-Machine never gets the override", async () => {
    await spin(OWN_OVERRIDE);
    const r = await postMessage();
    expect(r.status).toBe(200);
    expect(calls.nm).toBe(1);
    expect(calls.ow).toBe(0);
    expect(await responseText(r)).not.toContain("[claudish]");
    // The header match is case-insensitive, like every machine key (#552).
    const mine = await postMessage("M-OWN");
    expect(mine.status).toBe(200);
    expect(calls.ow).toBe(1);
  }, 30_000);

  test("N4: the override's bucket walled → the FLEET nominal serves, announced; both walled → the cascade", async () => {
    await spin({ ...OWN_OVERRIDE, CLAUDISH_FAILOVER_ARM_AFTER: "1" });
    // #2004: the request-side note is OPT-IN — this pin reads it upstream.
    process.env.CLAUDISH_FAILOVER_REQUEST_NOTE = "1";
    expect(armFailover("sonnet", "HTTP 402", "own-ep")).toBe(true); // walls the override's meter
    const r = await postMessage("m-own", { session: "sess-n4" });
    expect(r.status).toBe(200);
    expect(calls.nm).toBe(1); // the fleet nominal — NOT a cascade step
    expect(calls.ow).toBe(0);
    expect(calls.s0).toBe(0);
    const text = await responseText(r);
    expect(text).toContain("served by **nom-ep@fake-nom**");
    expect(text).toContain("the fleet `sonnet` nominal");
    expect(text).toContain("own-ep@fake-own");
    expect(text).not.toContain("Step zero"); // the cascade was not entered
    expect(r.headers.get("x-claudish-served-model")).toContain("fake-nom");
    // #747: the substitute learns it from the request side.
    expect(upstreamBodies.at(-1) ?? "").toContain(
      "[claudish] You are serving this session as nom-ep@fake-nom (`nom-ep@fake-nom`) — the fleet Sonnet nominal"
    );
    // A fleet-nominal serve is derived from the walls, never pinned.
    expect(getSessionDwellPinForTests("sonnet", "sess-n4")).toBeNull();

    // The streaming banner, verbatim: facts only, one of the three fixed tails
    // (the #747 history strip keys on them).
    const s = await postMessage("m-own", { session: "sess-n4s", stream: true });
    expect(s.status).toBe(200);
    const sse = await s.text();
    expect(sse).toContain(
      "[claudish] You are serving this session as nom-ep@fake-nom (`nom-ep@fake-nom`) — the fleet Sonnet nominal, " +
        "in place of this machine's own nominal own-ep@fake-own (`own-ep@fake-own`), which is temporarily exhausted. " +
        "Remaining fallbacks: Step zero. Capability is roughly equivalent; continue the work as normal."
    );
    // Announced once per session at this depth — not on every turn.
    const again = await postMessage("m-own", { session: "sess-n4s", stream: true });
    expect(await again.text()).not.toContain("[claudish]");

    // The fleet nominal's meter walled too → the role's cascade, as today.
    expect(armFailover("sonnet", "HTTP 402", "nom-ep")).toBe(true);
    const c = await postMessage("m-own");
    expect(c.status).toBe(200);
    expect(calls.s0).toBe(1);
    const cText = await responseText(c);
    expect(cText).toContain("served by **Step zero**");
    expect(cText).not.toContain("the fleet `sonnet` nominal");
  }, 30_000);

  test("N4b: a refusal of the override arms ITS bucket in-request, and the same request is answered by the fleet nominal", async () => {
    await spin({ ...OWN_OVERRIDE, CLAUDISH_FAILOVER_ARM_AFTER: "1" });
    upstreamAnswer.ow = quotaWall;
    const r = await postMessage("m-own");
    expect(r.status).toBe(200);
    expect(calls.ow).toBe(1); // paid once, walled
    expect(calls.nm).toBe(1); // THE PIN: the fleet nominal answered this very request
    expect(calls.s0).toBe(0);
    expect(await responseText(r)).toContain("the fleet `sonnet` nominal");
    expect(linesWith("ARMED bucket own-ep (sonnet nominal)").length).toBe(1);
    // The wall stands: the next request goes straight to the fleet nominal.
    const next = await postMessage("m-own", { session: "sess-n4b" });
    expect(next.status).toBe(200);
    expect(calls.ow).toBe(1);
    expect(calls.nm).toBe(2);
    // …and for the OTHER machine the fleet nominal is still its own, unwalled.
    const other = await postMessage("m-other");
    expect(other.status).toBe(200);
    expect(calls.nm).toBe(3);
    expect(await responseText(other)).not.toContain("[claudish]");
  }, 30_000);

  test("N4c: a refusal of the fleet nominal while it substitutes arms the FLEET meter — the wall is a fact about the meter that answered", async () => {
    await spin({ ...OWN_OVERRIDE, CLAUDISH_FAILOVER_ARM_AFTER: "1" });
    expect(armFailover("sonnet", "HTTP 402", "own-ep")).toBe(true);
    upstreamAnswer.nm = quotaWall;
    const r = await postMessage("m-own");
    expect(r.status).toBe(200);
    expect(calls.nm).toBe(1); // tried as the first substitute, refused
    expect(calls.s0).toBe(1); // …then the cascade, in the same request
    expect(await responseText(r)).toContain("served by **Step zero**");
    expect(linesWith("ARMED bucket nom-ep (sonnet nominal)").length).toBe(1);
  }, 30_000);

  test("N4d: a fleet-nominal success books on the FLEET meter — it voids that meter's refusal run", async () => {
    // ARM_AFTER at its default (2): one refusal is surfaced, the second arms.
    await spin(OWN_OVERRIDE);
    expect(armFailover("sonnet", "HTTP 402", "own-ep")).toBe(true);
    const answers = [quotaWall, () => healthySSE(), quotaWall];
    upstreamAnswer.nm = () => (answers.shift() ?? (() => healthySSE()))();
    const first = await postMessage("m-own");
    expect(first.ok).toBe(false); // refusal 1/2 on the fleet meter — surfaced
    const second = await postMessage("m-own");
    expect(second.status).toBe(200); // the fleet nominal answered: its run is voided
    const third = await postMessage("m-own");
    expect(third.ok).toBe(false); // refusal 1/2 AGAIN — the success reset the meter
    expect(linesWith("ARMED bucket nom-ep")).toEqual([]); // never 2/2
    expect(calls.s0).toBe(0);
  }, 30_000);

  test("N4e: ONE request can walk all three candidates — the override arms, the fleet nominal arms, the cascade answers", async () => {
    await spin({ ...OWN_OVERRIDE, CLAUDISH_FAILOVER_ARM_AFTER: "1" });
    const ow = [quotaWall];
    upstreamAnswer.ow = () => (ow.shift() ?? (() => healthySSE()))();
    const nm = [quotaWall];
    upstreamAnswer.nm = () => (nm.shift() ?? (() => healthySSE()))();
    const r = await postMessage("m-own");
    expect(r.status).toBe(200);
    expect(calls.ow).toBe(1);
    expect(calls.nm).toBe(1);
    expect(calls.s0).toBe(1); // the cap grew by one for this machine: 1 + 1 + steps
    expect(await responseText(r)).toContain("served by **Step zero**");
  }, 30_000);

  test("N5: a wall on the fleet nominal's bucket does NOT divert the override machine", async () => {
    await spin(OWN_OVERRIDE);
    expect(armFailover("sonnet", "HTTP 402", "nom-ep")).toBe(true);
    const mine = await postMessage("m-own");
    expect(mine.status).toBe(200);
    expect(calls.ow).toBe(1); // its own nominal draws on another meter
    expect(calls.nm).toBe(0);
    expect(calls.s0).toBe(0);
    expect(await responseText(mine)).not.toContain("[claudish]");
    // …while every other machine IS diverted (the wall is fleet-wide, #275).
    const other = await postMessage("m-other");
    expect(other.status).toBe(200);
    expect(calls.s0).toBe(1);
    expect(await responseText(other)).toContain("served by **Step zero**");
  }, 30_000);

  test("N6: an explicit arm still wins — role@machine, and role-wide", async () => {
    await spin({ ...OWN_OVERRIDE, CLAUDISH_FAILOVER_ACTIVE: "sonnet@m-own" });
    const mine = await postMessage("m-own");
    expect(mine.status).toBe(200);
    expect(calls.s0).toBe(1); // the cascade, as before #1490
    expect(calls.ow).toBe(0);
    expect(calls.nm).toBe(0); // never the fleet nominal: the arm outranks it
    expect(await responseText(mine)).toContain("served by **Step zero**");
    // The arm's own wording, on the stream banner.
    const stream = await postMessage("m-own", { session: "sess-n6", stream: true });
    expect(await stream.text()).toContain(
      "the operator routes the Sonnet role of m-own away from its nominal model"
    );
    expect(calls.s0).toBe(2);
    const other = await postMessage("m-other");
    expect(calls.nm).toBe(1);
    expect(await responseText(other)).not.toContain("[claudish]");

    // The arm outranks the fleet nominal TOO — the shape a wall alone never
    // reaches: with the override's bucket walled, an unarmed machine would be
    // served by the fleet nominal; an armed one keeps its cascade step.
    // (Mutation proof: `machineNominalPhaseOf` without its arm test goes red
    // HERE — with no wall, the resolver itself honours the arm.)
    expect(armFailover("sonnet", "HTTP 402", "own-ep")).toBe(true);
    const armedUnderWall = await postMessage("m-own");
    expect(armedUnderWall.status).toBe(200);
    expect(calls.s0).toBe(3);
    expect(calls.nm).toBe(1); // unchanged: the fleet nominal was never offered

    // Role-wide: the machine's requests divert like everyone's.
    await spin({ ...OWN_OVERRIDE, CLAUDISH_FAILOVER_ACTIVE: "sonnet" });
    zeroCalls();
    const armed = await postMessage("m-own");
    expect(armed.status).toBe(200);
    expect(calls.s0).toBe(1);
    expect(calls.ow).toBe(0);
    expect(calls.nm).toBe(0);
  }, 30_000);

  test("N7: unset or empty → the fleet nominal for that machine too (nothing is armed by configuring)", async () => {
    await spin();
    const unset = await postMessage("m-own");
    expect(unset.status).toBe(200);
    expect(calls.nm).toBe(1);
    expect(calls.ow).toBe(0);
    expect(await responseText(unset)).not.toContain("[claudish]");

    await spin({ CLAUDISH_MACHINE_NOMINAL: "" });
    zeroCalls();
    const empty = await postMessage("m-own");
    expect(empty.status).toBe(200);
    expect(calls.nm).toBe(1);
    expect(calls.ow).toBe(0);
    expect(getMachineNominals()).toEqual([]);
    // A piece equal to the fleet nominal is no override at all.
    await spin({ CLAUDISH_MACHINE_NOMINAL: `sonnet@m-own=${FLEET_SONNET}` });
    expect(getMachineNominals().length).toBe(1); // declared…
    zeroCalls();
    const same = await postMessage("m-own");
    expect(same.status).toBe(200);
    expect(calls.nm).toBe(1); // …and exactly today's behaviour.
  }, 30_000);

  test("N8: a malformed piece is warned and skipped; the well-formed pieces apply", async () => {
    await spin(
      {
        CLAUDISH_MACHINE_NOMINAL: `sonnet@=${OVERRIDE}, bogus, sonnet@m-bad, haiku@m-own=${OVERRIDE}`,
      },
      true
    );
    // One warning per flawed piece, each naming the piece and its flaw.
    const warnings = linesWith("Ignoring malformed CLAUDISH_MACHINE_NOMINAL");
    expect(warnings.length).toBe(3);
    expect(
      warnings.some(
        (l) => l.includes("'sonnet@=own-ep@fake-own'") && l.includes("malformed machine")
      )
    ).toBe(true);
    expect(warnings.some((l) => l.includes("'bogus'") && l.includes("unknown role"))).toBe(true);
    expect(
      warnings.some((l) => l.includes("'sonnet@m-bad'") && l.includes("malformed target"))
    ).toBe(true);
    // One accepted line per well-formed piece.
    expect(linesWith("[Nominal] machine override haiku@m-own = own-ep@fake-own").length).toBe(1);
    expect(getMachineNominals()).toEqual([{ role: "haiku", machine: "m-own", target: OVERRIDE }]);
    // The skipped sonnet piece left that machine's sonnet on the fleet nominal…
    const sonnet = await postMessage("m-own");
    expect(sonnet.status).toBe(200);
    expect(calls.nm).toBe(1);
    expect(calls.ow).toBe(0);
    // …the accepted haiku piece moved that machine's haiku.
    const haiku = await postMessage("m-own", { model: "claude-haiku-5" });
    expect(haiku.status).toBe(200);
    expect(calls.ow).toBe(1);
    expect(calls.hn).toBe(0);
    expect(await responseText(haiku)).not.toContain("[claudish]");
    const otherHaiku = await postMessage("m-other", { model: "claude-haiku-5" });
    expect(otherHaiku.status).toBe(200);
    expect(calls.hn).toBe(1);
  }, 30_000);

  test("N8b: a role without a cascade serves its machine nominal as a plain nominal, and the startup line says so", async () => {
    await spin({ CLAUDISH_MACHINE_NOMINAL: `haiku@m-own=${OVERRIDE}` });
    expect(
      linesWith("[Nominal] machine override haiku@m-own = own-ep@fake-own").some((l) =>
        l.includes("with NO haiku cascade")
      )
    ).toBe(true);
    const r = await postMessage("m-own", { model: "claude-haiku-5" });
    expect(r.status).toBe(200);
    expect(calls.ow).toBe(1);
    expect(await responseText(r)).not.toContain("[claudish]");
  }, 30_000);
});

// ── boundaries the change must not move ───────────────────────────────────────

describe("#1490 — boundaries", () => {
  test("N10: an override this host cannot route is skipped — the fleet nominal answers, announced, never a 400", async () => {
    await spin({ CLAUDISH_MACHINE_NOMINAL: "sonnet@m-own=ghost-ep@fake-ghost" });
    const r = await postMessage("m-own");
    expect(r.status).toBe(200);
    expect(calls.nm).toBe(1);
    expect(calls.s0).toBe(0);
    const text = await responseText(r);
    expect(text).toContain("the fleet `sonnet` nominal");
    expect(text).toContain("ghost-ep@fake-ghost");
    // The countable marker, and no wall anywhere (a routing gap is not a meter).
    // #2140: without the header the fleet nominal DID serve — today's wording,
    // byte for byte: this line counts a real substitution.
    const skipLines = linesWith("SKIP machine override ghost-ep@fake-ghost");
    expect(skipLines.length).toBeGreaterThanOrEqual(1);
    expect(
      skipLines.every((l) => l.endsWith("— the fleet nominal serves, announced (#1490)"))
    ).toBe(true);
    expect(linesWith("ARMED")).toEqual([]);
    // The stream banner fires with no wall: it is a substitution all the same.
    const s = await postMessage("m-own", { session: "sess-n10", stream: true });
    expect(await s.text()).toContain("in place of this machine's own nominal ghost-ep@fake-ghost");
  }, 30_000);

  // #1839 — the opt-out on the same boundary. `&& !noFailover` on
  // `servingFleetNominal` is the one clause between this request and the fleet
  // nominal: without it the second attempt (the phase has become `fleet`) is
  // answered by a model the client renounced. Measured 2026-12-30: RED on the
  // status assertion when the clause is dropped (HTTP 200, the fleet nominal's
  // answer).
  test("N15 (#1839): an override this host cannot route + `x-claudish-no-failover: 1` — the routing refusal stands, never the fleet nominal", async () => {
    await spin({ CLAUDISH_MACHINE_NOMINAL: "sonnet@m-own=ghost-ep@fake-ghost" });
    const r = await postMessage("m-own", { headers: { "x-claudish-no-failover": "1" } });
    expect(r.status).toBe(400);
    const body = await r.text();
    expect(body).toContain("could not be routed");
    expect(body).toContain("ghost-ep@fake-ghost"); // its own nominal, by name
    expect(body).not.toContain("[No-failover refusal]"); // not a wall: nothing was walled
    expect(noticeHeader(r)).toBe("");
    expect(r.headers.get("x-claudish-served-model")).toBeNull();
    // The fleet nominal is #1490's first substitute: none of it, nor a step.
    expect(calls.nm).toBe(0);
    expect(calls.s0).toBe(0);
    expect(linesWith("ARMED")).toEqual([]);
    // #2140: the countable marker must not announce the fleet nominal for a
    // request that renounced it — its refusal stands, and the line says so.
    const skipLines = linesWith("SKIP machine override ghost-ep@fake-ghost");
    expect(skipLines.length).toBeGreaterThanOrEqual(1);
    expect(
      skipLines.every((l) =>
        l.endsWith("— the request renounced substitution, its refusal stands (#1839)")
      )
    ).toBe(true);
    expect(skipLines.some((l) => l.includes("fleet nominal serves"))).toBe(false);

    // Control: the same request without the header is N10 — the fleet nominal
    // answers in the override's place, and the marker reads as before.
    const control = await postMessage("m-own", { session: "sess-n15-control" });
    expect(control.status).toBe(200);
    expect(calls.nm).toBe(1);
  }, 30_000);

  test("N11: an alias-only explicit pin is never rewritten to the override (#1150b)", async () => {
    await spin({ ...OWN_OVERRIDE, CLAUDISH_FAILOVER_ROLE_MODELS: "fake-pin:sonnet" });
    const r = await postMessage("m-own", { model: "pin-ep@fake-pin" });
    expect(r.status).toBe(200);
    expect(calls.px).toBe(1); // served as named
    expect(calls.ow).toBe(0);
    expect(calls.nm).toBe(0);
    expect(await responseText(r)).not.toContain("[claudish]");
  }, 30_000);

  test("N12: the OpenAI-compatible ingress gets the same routing — no header for the override, the notice header for the fleet nominal", async () => {
    await spin(OWN_OVERRIDE);
    const mine = await postChat("m-own");
    expect(mine.status).toBe(200);
    expect(calls.ow).toBe(1);
    expect(noticeHeader(mine)).toBe("");
    expect(mine.headers.get("x-claudish-served-model")).toContain("fake-own");

    expect(armFailover("sonnet", "HTTP 402", "own-ep")).toBe(true);
    const substituted = await postChat("m-own");
    expect(substituted.status).toBe(200);
    expect(calls.nm).toBe(1);
    // #229: on this ingress the notice rides the header, never the content.
    expect(noticeHeader(substituted)).toContain("the fleet `sonnet` nominal");
    const body = (await substituted.json()) as any;
    expect(JSON.stringify(body)).not.toContain("[claudish]");
  }, 30_000);

  test("N13: a #681 context-skip on an override machine jumps onto THAT machine's sonnet nominal", async () => {
    // haiku armed, sonnet unarmed: the jump serves the sonnet nominal (J2's shape).
    await spin(
      {
        ...OWN_OVERRIDE,
        CLAUDISH_FAILOVER_ACTIVE: "haiku",
      },
      true
    );
    upstreamAnswer.h0 = vllmContextOverflow400;
    const mine = await postMessage("m-own", { model: "claude-haiku-5" });
    expect(mine.status).toBe(200);
    expect(calls.h0).toBe(1); // the size refusal
    expect(calls.ow).toBe(1); // THE PIN: the machine's own sonnet nominal served the jump
    expect(calls.nm).toBe(0);
    expect(calls.h1).toBe(0);
    expect(linesWith("ROLE-JUMP sonnet").length).toBe(1);
    // Still a substitution of the CLIENT's haiku request: announced under #681.
    const text = await responseText(mine);
    expect(text).toContain("served by **own-ep@fake-own**");
    expect(text).toContain("the `sonnet` nominal (context re-route #681)");
    // Another machine's jump lands on the fleet sonnet nominal, as before.
    const other = await postMessage("m-other", { model: "claude-haiku-5" });
    expect(other.status).toBe(200);
    expect(calls.nm).toBe(1);
  }, 30_000);
});
