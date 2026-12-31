/**
 * #1905 — route-level pins: the reset a native 429 announces in its headers
 * reaches the bucket wall, through the real proxy.
 *
 * Same harness contract as proxy-server-anthropic-usage-route.test.ts: the
 * REAL proxy in-process (createProxyServer on an ephemeral port), the proxy →
 * api.anthropic.com leg intercepted by a fetch stub, the client → proxy leg
 * real, the cascade's step a custom endpoint the same stub answers. No
 * Bun.serve (#604). The refusal's header sets are SYNTHETIC, built from the
 * #1876 synthetic refusal with the resets moved relative to the clock: no
 * real 429 has been recorded.
 *
 * Pins, by the hand-off's edges:
 *   - R1: a nominal refusal whose headers announce a reset 4 min ahead walls
 *     that bucket until reset + 30 s (not the 10-min rung) and says so;
 *   - R2–R4: no headers, a reset past the rung, a reset already past → the
 *     ladder, as before;
 *   - R5: the DELEGATED nominal's refusal walls its own bucket the same way;
 *   - R6: a 402 carrying the same headers arms on the ladder too — the
 *     hand-off is a 429's;
 *   - C1–C2: the client's answer is byte-for-byte what it was without the
 *     headers, refused verbatim or armed.
 * "Body first" and the status gate live in anthropic-usage-watch.test.ts and
 * failover.test.ts.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { isBucketWalled, resetFailoverForTests, setRoleNominalResolver } from "./fork/failover.js";
import { resetAnthropicUsageWatchForTests } from "./providers/transport/anthropic-usage-watch.js";
import { createProxyServer } from "./proxy-server.js";
import { ANTHROPIC_USAGE_REFUSAL_5H_SYNTHETIC } from "./test-support/anthropic-usage-fixtures.js";
import type { ProxyServer } from "./types.js";

let PROXY_PORT = 0;
const UPSTREAM_BASE = "http://127.0.0.1:20016";

const CONFIG_DIR = join(homedir(), ".claudish");
// Port note (v15): this branch has no `test-support/sandboxed-home-path.js`
// (#1696 is not ported yet) — the home is sandboxed by the suite's own preload
// (bunfig), so the plain path is already the sandboxed one.
const REAL_CONFIG_PATH = join(CONFIG_DIR, "config.json");
let configBackup: string | null = null;
let configExisted = false;

// Same hermeticism contract as native-passthrough-strip.test.ts, plus every
// failover knob: the cascade under test is the one this file configures.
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
];
const savedEnv: Record<string, string | undefined> = {};

let activeProxy: ProxyServer | null = null;
const realFetch = globalThis.fetch;

/** What the stub answers on the native leg. */
let nativeHeaders: Record<string, string> = {};
let nativeStatus = 429;
let calls: Record<string, number> = {};

/** Every `[Failover]` line: `log(..., true)` reaches console.log, `logStderr` stderr. */
let failoverLog: string[] = [];
type StderrWrite = typeof process.stderr.write;
type ConsoleLog = typeof console.log;
const realStderrWrite: StderrWrite = process.stderr.write.bind(process.stderr);
const realConsoleLog: ConsoleLog = console.log.bind(console);
/** Both are writable only through a typed view of their owner. */
const stderrWriter = process.stderr as unknown as { write: StderrWrite };
const consoleLogger = console as unknown as { log: ConsoleLog };

const REFUSAL_BODY = JSON.stringify({
  type: "error",
  error: {
    type: "rate_limit_error",
    message: "This request would exceed your account's rate limit. Please try again later.",
  },
});

/** The cascade's only step answers Mistral's silent subscription 402: it walls on status alone. */
function quotaWall(): Response {
  return new Response(
    JSON.stringify({ detail: "Check your subscription on https://example.invalid/s" }),
    {
      status: 402,
      headers: { "content-type": "application/json" },
    }
  );
}

/**
 * SYNTHETIC: the #1876 synthetic 5 h refusal, its resets moved to `epochSeconds`
 * (the 5 h window's and the account-level one — the claim is `five_hour`), the
 * 7 d window's to six days out.
 */
function refusalResettingAt(epochSeconds: number): Record<string, string> {
  return {
    ...ANTHROPIC_USAGE_REFUSAL_5H_SYNTHETIC,
    "anthropic-ratelimit-unified-5h-reset": String(epochSeconds),
    "anthropic-ratelimit-unified-reset": String(epochSeconds),
    "anthropic-ratelimit-unified-7d-reset": String(epochSeconds + 6 * 86_400),
  };
}

const sec = (n: number) => n * 1000;

/** A sonnet cascade of one step, auto-arm on the first qualifying refusal. */
const SONNET_CASCADE = {
  CLAUDISH_FAILOVER_SONNET: "s0-ep@fake-s0",
  CLAUDISH_FAILOVER_AUTO: "1",
  CLAUDISH_FAILOVER_ARM_AFTER: "1",
};

const INBOUND_HEADERS: Record<string, string> = {
  "Content-Type": "application/json",
  "anthropic-version": "2023-06-01",
  // sk-ant-oat-shaped: the #296 guard refuses a non-Anthropic-shaped Bearer.
  authorization: "Bearer sk-ant-oat01-fake-client-oauth-1905-route-test",
};

beforeEach(() => {
  calls = {};
  failoverLog = [];
  nativeHeaders = {};
  nativeStatus = 429;
  configExisted = existsSync(REAL_CONFIG_PATH);
  configBackup = configExisted ? readFileSync(REAL_CONFIG_PATH, "utf-8") : null;
  mkdirSync(CONFIG_DIR, { recursive: true });
  writeFileSync(
    REAL_CONFIG_PATH,
    JSON.stringify({
      customEndpoints: {
        "s0-ep": {
          kind: "simple",
          url: `${UPSTREAM_BASE}/s0/v1`,
          format: "openai",
          apiKey: "test-key",
        },
      },
    }),
    "utf-8"
  );
  for (const k of [
    ...SANDBOX_ENV_KEYS,
    ...Object.keys(process.env).filter((k) => k.startsWith("CLAUDISH_FAILOVER_")),
  ]) {
    if (!(k in savedEnv)) savedEnv[k] = process.env[k];
    delete process.env[k];
  }
  resetAnthropicUsageWatchForTests();
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.startsWith("https://api.anthropic.com/")) {
      calls.native = (calls.native ?? 0) + 1;
      return new Response(REFUSAL_BODY, {
        status: nativeStatus,
        headers: { "content-type": "application/json", ...nativeHeaders },
      });
    }
    if (url.startsWith(`${UPSTREAM_BASE}/s0/`)) {
      calls.s0 = (calls.s0 ?? 0) + 1;
      return quotaWall();
    }
    return realFetch(input as Parameters<typeof realFetch>[0], init);
  }) as typeof fetch;
  stderrWriter.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
    for (const line of String(chunk).split("\n")) {
      if (line.includes("[Failover]")) failoverLog.push(line);
    }
    return (realStderrWrite as (...a: unknown[]) => boolean)(chunk, ...rest);
  }) as StderrWrite;
  consoleLogger.log = ((...args: unknown[]) => {
    const text = args.map((a) => (typeof a === "string" ? a : String(a))).join(" ");
    for (const line of text.split("\n")) {
      if (line.includes("[Failover]")) failoverLog.push(line);
    }
  }) as ConsoleLog;
});

afterEach(async () => {
  stderrWriter.write = realStderrWrite;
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
  for (const k of Object.keys(savedEnv)) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
    delete savedEnv[k];
  }
  resetFailoverForTests();
  resetAnthropicUsageWatchForTests();
});

/** An EMPTY modelMap (not undefined — `map ?? default` would restore it): a bare `claude-*` reaches NativeHandler. */
async function spin(): Promise<void> {
  activeProxy = await createProxyServer(
    0,
    undefined,
    undefined,
    false,
    undefined,
    {},
    { callerAuth: "network", quiet: true }
  );
  PROXY_PORT = activeProxy!.port;
}

async function postNative(model: string): Promise<Response> {
  return realFetch(`http://127.0.0.1:${PROXY_PORT}/v1/messages`, {
    method: "POST",
    headers: { ...INBOUND_HEADERS, connection: "close" },
    body: JSON.stringify({ model, max_tokens: 8, messages: [{ role: "user", content: "ok" }] }),
  });
}

/** `isBucketWalled` read at `atMs`, on a clock the test moves for the call only. */
function walledAt(bucket: string, atMs: number): boolean {
  const realNow = Date.now;
  Date.now = () => atMs;
  try {
    return isBucketWalled(bucket);
  } finally {
    Date.now = realNow;
  }
}

/** The `[Failover] ARMED bucket <bucket>` lines of the run. */
const armedLines = (bucket: string) =>
  failoverLog.filter((l) => l.includes(`[Failover] ARMED bucket ${bucket} `));

const SONNET_BUCKET = "anthropic-native/claude-sonnet-5";
const liftsAt = (epochSeconds: number) =>
  `lifts at the announced reset ${new Date(epochSeconds * 1000).toISOString()} + 30s`;

describe("#1905 — a native 429's announced reset reaches the bucket wall", () => {
  test("R1: reset 4 min ahead on the first rung → the wall lifts at reset + 30 s, not at 10 min", async () => {
    await spin();
    resetFailoverForTests(SONNET_CASCADE);
    const t0 = Date.now();
    const resetEpoch = Math.floor(t0 / 1000) + 240;
    nativeHeaders = refusalResettingAt(resetEpoch);

    await (await postNative("claude-sonnet-5")).text();
    expect(calls.native).toBe(1); // the nominal WAS reached and refused
    expect(calls.s0).toBe(1); // the armed request went on to the cascade
    const armed = armedLines(SONNET_BUCKET);
    expect(armed).toHaveLength(1);
    expect(armed[0]).toContain(liftsAt(resetEpoch));
    expect(armed[0]).toContain("ladder step was 10min");
    expect(walledAt(SONNET_BUCKET, resetEpoch * 1000 + sec(29))).toBe(true);
    expect(walledAt(SONNET_BUCKET, resetEpoch * 1000 + sec(31))).toBe(false);
  }, 30_000);

  test("R2: the same refusal without the headers arms on the ladder, as before", async () => {
    await spin();
    resetFailoverForTests(SONNET_CASCADE);
    const t0 = Date.now();
    nativeHeaders = {};

    await (await postNative("claude-sonnet-5")).text();
    expect(armedLines(SONNET_BUCKET)).toHaveLength(1);
    expect(failoverLog.some((l) => l.includes("lifts at the announced reset"))).toBe(false);
    expect(walledAt(SONNET_BUCKET, t0 + sec(500))).toBe(true);
    expect(walledAt(SONNET_BUCKET, t0 + sec(660))).toBe(false);
  }, 30_000);

  test("R3: a reset further off than the rung is not used — the ladder's early probe is kept", async () => {
    await spin();
    resetFailoverForTests(SONNET_CASCADE);
    const t0 = Date.now();
    nativeHeaders = refusalResettingAt(Math.floor(t0 / 1000) + 7200);

    await (await postNative("claude-sonnet-5")).text();
    expect(armedLines(SONNET_BUCKET)).toHaveLength(1);
    expect(failoverLog.some((l) => l.includes("lifts at the announced reset"))).toBe(false);
    expect(walledAt(SONNET_BUCKET, t0 + sec(500))).toBe(true);
    expect(walledAt(SONNET_BUCKET, t0 + sec(660))).toBe(false);
  }, 30_000);

  test("R4: a reset already past is not used — no re-probe loop on a window that has not reopened", async () => {
    await spin();
    resetFailoverForTests(SONNET_CASCADE);
    const t0 = Date.now();
    nativeHeaders = refusalResettingAt(Math.floor(t0 / 1000) - 60);

    await (await postNative("claude-sonnet-5")).text();
    expect(armedLines(SONNET_BUCKET)).toHaveLength(1);
    expect(failoverLog.some((l) => l.includes("lifts at the announced reset"))).toBe(false);
    expect(walledAt(SONNET_BUCKET, t0 + sec(500))).toBe(true);
    expect(walledAt(SONNET_BUCKET, t0 + sec(660))).toBe(false);
  }, 30_000);

  test("R5: a DELEGATED nominal's refusal arms its own bucket on the announced reset too", async () => {
    await spin();
    resetFailoverForTests({
      CLAUDISH_FAILOVER_OPUS: "role:sonnet",
      // A rule for sonnet too: armFailover only walls a role that has a cascade.
      CLAUDISH_FAILOVER_SONNET: "s0-ep@fake-s0",
      CLAUDISH_FAILOVER_AUTO: "1",
      CLAUDISH_FAILOVER_ARM_AFTER: "1",
    });
    // The sonnet role's nominal is a native model, so the delegated step is
    // the native leg again.
    setRoleNominalResolver((r) => (r === "sonnet" ? "claude-sonnet-5" : undefined));
    const resetEpoch = Math.floor(Date.now() / 1000) + 240;
    nativeHeaders = refusalResettingAt(resetEpoch);

    await (await postNative("claude-opus-5")).text();
    expect(calls.native).toBe(2); // the opus nominal, then the delegated sonnet nominal
    const delegated = armedLines(SONNET_BUCKET);
    expect(delegated).toHaveLength(1);
    expect(delegated[0]).toContain(liftsAt(resetEpoch));
    expect(delegated[0]).toContain("(sonnet nominal)");
  }, 30_000);

  test("R5b: a delegated nominal that is NOT native walls on the ladder — it never inherits the native 429's reset", async () => {
    await spin();
    resetFailoverForTests({
      CLAUDISH_FAILOVER_OPUS: "role:sonnet",
      CLAUDISH_FAILOVER_SONNET: "s0-ep@fake-s0",
      CLAUDISH_FAILOVER_AUTO: "1",
      CLAUDISH_FAILOVER_ARM_AFTER: "1",
    });
    // R5's shape, except that the sonnet role's nominal is the ENDPOINT: the
    // native handler never sees the delegated refusal, so nothing rewrites the
    // note the opus refusal left on the request (review P2, the hub's own shape
    // today — opus → role:sonnet whose nominal is GLM).
    setRoleNominalResolver((r) => (r === "sonnet" ? "s0-ep@fake-s0" : undefined));
    const t0 = Date.now();
    nativeHeaders = refusalResettingAt(Math.floor(t0 / 1000) + 240);

    await (await postNative("claude-opus-5")).text();
    expect(calls.native).toBe(1); // the opus nominal only; the delegated nominal is the endpoint
    const delegated = failoverLog.filter(
      (l) => l.includes("[Failover] ARMED bucket ") && l.includes("(sonnet nominal)")
    );
    expect(delegated).toHaveLength(1);
    // The endpoint announced nothing: its wall is the ladder's first rung, 10 min —
    // not the 4 min the native refusal announced for another meter.
    expect(delegated[0]).not.toContain("announced reset");
    const sonnetBucket = delegated[0].match(/ARMED bucket (\S+) \(sonnet nominal\)/)?.[1];
    expect(sonnetBucket).toBeDefined();
    expect(walledAt(sonnetBucket!, t0 + sec(500))).toBe(true);
    expect(walledAt(sonnetBucket!, t0 + sec(660))).toBe(false);
  }, 30_000);

  test("R6: the hand-off is a 429's — a 402 with the same headers arms on the ladder", async () => {
    await spin();
    resetFailoverForTests(SONNET_CASCADE);
    const t0 = Date.now();
    nativeStatus = 402; // a quota wall on status alone
    nativeHeaders = refusalResettingAt(Math.floor(t0 / 1000) + 240);

    await (await postNative("claude-sonnet-5")).text();
    expect(calls.s0).toBe(1); // refused and armed, as a 402 always was
    expect(armedLines(SONNET_BUCKET)).toHaveLength(1);
    expect(failoverLog.some((l) => l.includes("lifts at the announced reset"))).toBe(false);
    expect(walledAt(SONNET_BUCKET, t0 + sec(500))).toBe(true);
    expect(walledAt(SONNET_BUCKET, t0 + sec(660))).toBe(false);
  }, 30_000);
});

describe("#1905 AC 1 — the answer to the client carries nothing of the hand-off", () => {
  type Answer = { status: number; body: string; headers: [string, string][] };

  /** Status, body and every header but the clock's, as the client received them. */
  async function asReceived(res: Response): Promise<Answer> {
    // Port note (v15): `Headers.entries()` is not in this branch's TS lib — the
    // same pairs come out of `forEach`.
    const pairs: [string, string][] = [];
    res.headers.forEach((value, name) => pairs.push([name, value]));
    const headers = pairs
      .filter(([name]) => name.toLowerCase() !== "date")
      .sort(([a], [b]) => a.localeCompare(b));
    return { status: res.status, body: await res.text(), headers };
  }

  /**
   * Port note (v15): this branch RELAYS the upstream's `anthropic-ratelimit-*`
   * headers to the client (its "Phase 0" native-header pass); main does not.
   * So the two answers cannot be equal byte for byte here. The pin stays the
   * one AC 1 makes: the hand-off adds NOTHING of its own — the only pairs the
   * second answer carries beyond the first belong to the family the branch
   * already relays, nothing else, and no new header name at all.
   */
  const pairsTheSecondAdds = (bare: Answer, withHeaders: Answer): [string, string][] =>
    withHeaders.headers.filter(
      ([name, value]) => !bare.headers.some(([n, v]) => n === name && v === value)
    );

  const expectOnlyTheRelayedFamily = (added: [string, string][]) => {
    for (const [name] of added) expect(name.toLowerCase()).toStartWith("anthropic-ratelimit-");
  };

  test("C1: a refusal relayed verbatim is the same answer with the headers and without", async () => {
    await spin();
    resetFailoverForTests({}); // no rule: the refusal is the client's answer, nothing is armed
    nativeHeaders = {};
    const bare = await asReceived(await postNative("claude-sonnet-5"));
    expect(bare).toMatchObject({ status: 429, body: REFUSAL_BODY });

    nativeHeaders = refusalResettingAt(Math.floor(Date.now() / 1000) + 240);
    const withHeaders = await asReceived(await postNative("claude-sonnet-5"));
    expect(withHeaders.status).toBe(bare.status);
    expect(withHeaders.body).toBe(bare.body); // the refusal, byte for byte
    expectOnlyTheRelayedFamily(pairsTheSecondAdds(bare, withHeaders));
  }, 30_000);

  test("C2: an ARMED request's answer is the same with the headers and without", async () => {
    await spin();
    resetFailoverForTests(SONNET_CASCADE);
    nativeHeaders = {};
    const bare = await asReceived(await postNative("claude-sonnet-5"));
    expect(calls.native).toBe(1);
    expect(calls.s0).toBe(1);

    resetFailoverForTests(SONNET_CASCADE);
    calls = {};
    nativeHeaders = refusalResettingAt(Math.floor(Date.now() / 1000) + 240);
    const withHeaders = await asReceived(await postNative("claude-sonnet-5"));
    expect(calls.native).toBe(1);
    expect(calls.s0).toBe(1);
    // Only the wall's lifetime differs between the two runs (C1's sibling, R1/R2).
    expect(armedLines(SONNET_BUCKET).some((l) => l.includes("lifts at the announced reset"))).toBe(
      true
    );
    expectOnlyTheRelayedFamily(pairsTheSecondAdds(bare, withHeaders));
    const barePairs = new Set(bare.headers.map(([n, v]) => `${n}: ${v}`));
    for (const [n, v] of withHeaders.headers) {
      if (!barePairs.has(`${n}: ${v}`)) {
        expect(n.toLowerCase()).toStartWith("anthropic-ratelimit-");
      }
    }
    expect(withHeaders.status).toBe(bare.status);
    expect(withHeaders.body).toBe(bare.body);
  }, 30_000);
});
