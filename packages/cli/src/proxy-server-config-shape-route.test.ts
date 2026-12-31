/**
 * #1695 — route-level pins of the configShape field and the ONE startup line.
 * (v15 port of #1787.)
 *
 * Harness contract: the REAL proxy in-process on an EPHEMERAL port
 * (`createProxyServer(0, …)`, the URL read back from `ProxyServer.port`; this
 * suite claims NO fixed port), and a SCRATCH config named through this base's
 * config-file override (`setConfigFileOverride` — the authority behind
 * `--config <file>` / `CLAUDISH_CONFIG`) under the OS temp dir. Main names its
 * scratch file through `CLAUDISH_CONFIG_PATH` (#791), which is not on this
 * base. The override is this base's equivalent, and here it is the stronger
 * form: while it stands NO config reader touches `~/.claudish` (`loadConfig()`
 * skips even the directory creation), so this file never backs up, rewrites or
 * removes `~/.claudish/config.json`. Same per-test-state discipline as
 * proxy-server-context-admission-route.test.ts (K30): the override is cleared
 * in `afterEach`, a leaked one would feed the next test another file.
 *
 * What only this layer can see:
 *  - `/health` carries `configShape` with the counts of the config the
 *    process actually loaded (the empty-config incident shape AND a populated
 *    fixture);
 *  - the startup line is emitted EXACTLY on the zero-provider start and NOT
 *    on a populated one, through `logStderr` → stderr, and NEVER on stdout
 *    (this base's probe-proxy contract parses a spawned proxy's stdout);
 *  - the published field carries numbers only — no key name, no value, from
 *    either fixture (the route-level half of the mutation pins);
 *  - the field is a STARTUP snapshot: a config edited while the process runs
 *    does not reach it (the counts come from the one boot read, never a
 *    second `loadConfig()` on the health path).
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setConfigFileOverride } from "./config-override.js";
import { createProxyServer } from "./proxy-server.js";
import type { ProxyServer } from "./types.js";

let scratchDir = "";
let SCRATCH_CONFIG_PATH = "";

// Same hermeticism contract as proxy-server-anthropic-usage-route.test.ts: a
// provider key inherited from the seat must not give the boot a live upstream.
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
/** The stderr lines the startup wrote (`logStderr` writes through `process.stderr.write`). */
let stderrLines: string[] = [];
/** The stdout lines the startup wrote — the probe-proxy contract's channel. */
let stdoutLines: string[] = [];
let realConsoleLog: typeof console.log;
let realStderrWrite: typeof process.stderr.write;
/** True while the capture is installed — a second spin in one test must not capture the capture. */
let capturing = false;

/** The populated fixture: every name and value is one a leak would show. */
const POPULATED_CONFIG = {
  apiKeys: { ROUTE_KEY_A: "sk-route-a", ROUTE_KEY_B: "sk-route-b" },
  customEndpoints: {
    "route-ep": {
      kind: "simple",
      url: "https://example.invalid/v1",
      format: "openai",
      apiKey: "test-key",
    },
  },
  routing: { "*": ["route-ep"], "glm-*": ["route-ep"] },
};

const EMPTY_SHAPE = { apiKeys: 0, customEndpoints: 0, routingRules: 0 };
const POPULATED_SHAPE = { apiKeys: 2, customEndpoints: 1, routingRules: 2 };

beforeEach(() => {
  scratchDir = mkdtempSync(join(tmpdir(), "claudish-config-shape-route-"));
  SCRATCH_CONFIG_PATH = join(scratchDir, "config.json");
  for (const k of SANDBOX_ENV_KEYS) {
    savedEnv[k] = process.env[k];
    delete process.env[k];
  }
});

afterEach(async () => {
  if (capturing) {
    console.log = realConsoleLog;
    process.stderr.write = realStderrWrite;
    capturing = false;
  }
  if (activeProxy) {
    await activeProxy.shutdown();
    activeProxy = null;
  }
  // The proxy is down: no per-request loadConfig() can read a missing file.
  setConfigFileOverride(null);
  for (const k of SANDBOX_ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  rmSync(scratchDir, { recursive: true, force: true });
});

/** Spin the proxy against the config the override names; capture both streams. */
async function spin(): Promise<void> {
  stderrLines = [];
  stdoutLines = [];
  if (!capturing) {
    realConsoleLog = console.log;
    realStderrWrite = process.stderr.write.bind(process.stderr);
    console.log = (...args: unknown[]) => {
      stdoutLines.push(args.map((a) => String(a)).join(" "));
    };
    // `logStderr` writes through `process.stderr.write` (not `console.error`,
    // which Bun sends straight to fd 2) — so this patch is what sees the line.
    process.stderr.write = ((chunk: unknown) => {
      stderrLines.push(typeof chunk === "string" ? chunk : String(chunk));
      return true;
    }) as typeof process.stderr.write;
    capturing = true;
  }
  activeProxy = await createProxyServer(0, undefined, undefined, false, undefined, undefined, {
    callerAuth: "network",
    quiet: true,
  });
}

async function healthBody(): Promise<Record<string, unknown>> {
  const res = await fetch(`http://127.0.0.1:${activeProxy!.port}/health`);
  expect(res.status).toBe(200);
  return (await res.json()) as Record<string, unknown>;
}

/** The startup lines that carry the shape — on STDERR, this base's channel. */
function shapeLines(): string[] {
  return stderrLines.filter((l) => l.includes("configShape"));
}

/** The same marker on STDOUT — it must stay empty: a spawned proxy's stdout
 *  is a JSON contract on this base (`test-helpers/routing-contract-child.ts`). */
function shapeLinesOnStdout(): string[] {
  return stdoutLines.filter((l) => l.includes("configShape"));
}

describe("#1695 — the empty-config shape on /health and the one line", () => {
  test("an empty config publishes zeros and writes the startup line", async () => {
    writeFileSync(SCRATCH_CONFIG_PATH, JSON.stringify({}), "utf-8");
    setConfigFileOverride(SCRATCH_CONFIG_PATH);
    await spin();

    const body = await healthBody();
    expect(body.configShape).toEqual(EMPTY_SHAPE);

    // The wiring pin: `logStderr(line)` reached stderr — once, naming the
    // fact. Other startup chatter (if any) is filtered by the marker.
    const lines = shapeLines();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("apiKeys=0");
    expect(lines[0]).toContain("customEndpoints=0");
    expect(lines[0]).toContain("#1695");

    // The CHANNEL is the point on this base: the line is on stderr, and
    // stdout stays clean — main's `log(line, true)` lands here and fails
    // every routed-hop pin of the probe-proxy contract.
    expect(shapeLinesOnStdout()).toHaveLength(0);
  }, 30_000);
});

describe("#1695 — the populated shape on /health, and silence on a normal start", () => {
  test("a populated config publishes its counts and writes no line", async () => {
    writeFileSync(SCRATCH_CONFIG_PATH, JSON.stringify(POPULATED_CONFIG), "utf-8");
    setConfigFileOverride(SCRATCH_CONFIG_PATH);
    await spin();

    const body = await healthBody();
    expect(body.configShape).toEqual(POPULATED_SHAPE);

    expect(shapeLines()).toHaveLength(0);
  }, 30_000);

  test("the published field carries numbers only — no key name, no value", async () => {
    writeFileSync(SCRATCH_CONFIG_PATH, JSON.stringify(POPULATED_CONFIG), "utf-8");
    setConfigFileOverride(SCRATCH_CONFIG_PATH);
    await spin();

    const body = await healthBody();
    const shape = body.configShape as Record<string, unknown>;
    expect(shape).toBeDefined();
    for (const value of Object.values(shape)) {
      expect(typeof value).toBe("number");
    }
    const json = JSON.stringify(shape);
    expect(json).not.toContain("ROUTE_KEY_A");
    expect(json).not.toContain("ROUTE_KEY_B");
    expect(json).not.toContain("sk-route-a");
    expect(json).not.toContain("sk-route-b");
    expect(json).not.toContain("route-ep");
    expect(json).not.toContain("test-key");
  }, 30_000);
});

describe("#1695 — the field is a startup snapshot", () => {
  test("a config written after the boot does not reach /health", async () => {
    writeFileSync(SCRATCH_CONFIG_PATH, JSON.stringify({}), "utf-8");
    setConfigFileOverride(SCRATCH_CONFIG_PATH);
    await spin();
    expect((await healthBody()).configShape).toEqual(EMPTY_SHAPE);
    expect(shapeLines()).toHaveLength(1); // the zero-provider start wrote its line

    // The edit lands on disk while the process runs. A health path that
    // re-read the config (a `loadConfig()` per request) would answer the new
    // counts here — and a disk read on a fleet-polled route with it.
    writeFileSync(SCRATCH_CONFIG_PATH, JSON.stringify(POPULATED_CONFIG), "utf-8");
    expect((await healthBody()).configShape).toEqual(EMPTY_SHAPE);

    // The edit reaches the field at the NEXT start, which counts it — and
    // that start, holding a credentialed provider, writes no line.
    await activeProxy!.shutdown();
    activeProxy = null;
    await spin();
    expect((await healthBody()).configShape).toEqual(POPULATED_SHAPE);
    expect(shapeLines()).toHaveLength(0);
  }, 30_000);
});
