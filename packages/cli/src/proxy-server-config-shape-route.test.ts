/**
 * #1695 — ROUTE-level pins of the configShape field and the ONE startup line.
 *
 * Harness contract: same as proxy-server-usage-ledger-route.test.ts — an
 * in-process proxy on an EPHEMERAL port (#1702/#1719 recipe: `createProxyServer(0, …)`,
 * the URL read back from `ProxyServer.port`; this suite claims NO fixed port),
 * and a SCRATCH config named through `CLAUDISH_CONFIG_PATH` (#791) under the
 * OS temp dir. This file resolves no path under the home, so it never backs
 * up, rewrites or removes `~/.claudish/config.json` (#1696).
 *
 * What only this layer can see:
 *  - `/health` carries `configShape` with the counts of the config the
 *    process actually loaded (the empty-config incident shape AND a populated
 *    fixture);
 *  - the startup line is emitted EXACTLY on the zero-provider start and NOT
 *    on a populated one (the `log(line, true)` → console wiring);
 *  - the published field carries numbers only — no key name, no value, from
 *    either fixture (the route-level half of the mutation pins).
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProxyServer } from "./proxy-server.js";
import type { ProxyServer } from "./types.js";

// #1696: the suite names its own config file through CLAUDISH_CONFIG_PATH
// (#791) — a scratch file under the OS temp dir, never a path under the home.
const SCRATCH_CONFIG_PATH = join(tmpdir(), `claudish-config-shape-route-${process.pid}.json`);

const savedConfigPath = process.env.CLAUDISH_CONFIG_PATH;

let activeProxy: ProxyServer | null = null;
let logged: string[] = [];
let realConsoleLog: typeof console.log;

/** Spin the proxy against the current scratch config; capture console.log. */
async function spin(): Promise<void> {
  logged = [];
  realConsoleLog = console.log;
  console.log = (...args: unknown[]) => {
    logged.push(args.map((a) => String(a)).join(" "));
  };
  activeProxy = await createProxyServer(0, undefined, undefined, false, undefined, undefined, {
    quiet: true,
  });
}

async function healthBody(): Promise<Record<string, unknown>> {
  const res = await fetch(`http://127.0.0.1:${activeProxy!.port}/health`);
  expect(res.status).toBe(200);
  return (await res.json()) as Record<string, unknown>;
}

beforeEach(() => {
  process.env.CLAUDISH_CONFIG_PATH = SCRATCH_CONFIG_PATH;
});

afterEach(async () => {
  console.log = realConsoleLog;
  if (activeProxy) {
    await activeProxy.shutdown();
    activeProxy = null;
  }
  // #1696: the scratch config goes only once the proxy is down — no
  // per-request loadConfig() can read a missing file. The outer
  // CLAUDISH_CONFIG_PATH comes back exactly as it was.
  rmSync(SCRATCH_CONFIG_PATH, { force: true });
  if (savedConfigPath === undefined) delete process.env.CLAUDISH_CONFIG_PATH;
  else process.env.CLAUDISH_CONFIG_PATH = savedConfigPath;
});

describe("#1695 — the empty-config shape on /health and the one line", () => {
  test("an empty config publishes zeros and writes the startup line", async () => {
    writeFileSync(SCRATCH_CONFIG_PATH, JSON.stringify({}), "utf-8");
    await spin();

    const body = await healthBody();
    expect(body.configShape).toEqual({ apiKeys: 0, customEndpoints: 0, routingRules: 0 });

    // The wiring pin: log(line, true) reached the console — once, naming the
    // fact. Other startup chatter (if any) is filtered by the marker.
    const shapeLines = logged.filter((l) => l.includes("configShape"));
    expect(shapeLines).toHaveLength(1);
    expect(shapeLines[0]).toContain("apiKeys=0");
    expect(shapeLines[0]).toContain("customEndpoints=0");
    expect(shapeLines[0]).toContain("#1695");
  }, 30_000);
});

describe("#1695 — the populated shape on /health, and silence on a normal start", () => {
  test("a populated config publishes its counts and writes no line", async () => {
    writeFileSync(
      SCRATCH_CONFIG_PATH,
      JSON.stringify({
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
      }),
      "utf-8"
    );
    await spin();

    const body = await healthBody();
    expect(body.configShape).toEqual({ apiKeys: 2, customEndpoints: 1, routingRules: 2 });

    const shapeLines = logged.filter((l) => l.includes("configShape"));
    expect(shapeLines).toHaveLength(0);
  }, 30_000);

  test("the published field carries numbers only — no key name, no value", async () => {
    writeFileSync(
      SCRATCH_CONFIG_PATH,
      JSON.stringify({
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
      }),
      "utf-8"
    );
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