/**
 * #1667 (grain 1) — route-level pin: /health carries `codexUsage`.
 *
 * The module's own contract is pinned in codex-usage-watch.test.ts, the
 * transport wiring in openai-codex.test.ts; THIS file holds the last link —
 * the reading an operator reads. The 11–12/12 incident was invisible
 * precisely because the numbers existed nowhere a lane looks; /health is
 * where the watchdog, the relay heartbeat and the fleet-rollout artifact
 * already read. A watcher that works but is not on /health is the incident
 * again.
 *
 * Drives the REAL proxy in-process (createProxyServer on a loopback port,
 * same harness contract as proxy-server-capture-bind-probe.test.ts). /health
 * is not gated and makes no upstream call, so no auth fixture and no stubbed
 * fetch — the file asserts only the JSON it gets. The reading is fed to the
 * watcher directly: a real `cx@` upstream round trip belongs to the hub
 * (AC3), not to a seat without a Codex credential.
 *
 * Mutation proof: delete the `codexUsage:` line in the /health handler ⇒ both
 * tests go red while every unit pin stays green — the wiring, not the
 * watcher, is what this file defends.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  type CodexUsageHealth,
  codexUsageAccountDigest,
  recordCodexUsage,
  resetCodexUsageWatchForTests,
} from "./providers/transport/codex-usage-watch.js";
import { createProxyServer } from "./proxy-server.js";
import { CODEX_USAGE_EXHAUSTED as EXHAUSTED } from "./test-support/codex-usage-fixtures.js";
import type { ProxyServer } from "./types.js";

// #1702/#1719 — NO fixed port is claimed here. The proxy binds an ephemeral
// port (0) and its URL is read from the running server (`ProxyServer.port`,
// which `createProxyServer` resolves from `server.address()`).
let PROXY_PORT = 0;

const ACCOUNT_ID = "acct_3f9a1c7e-5b2d-4068-9e11-70c2a6d4f810";

let activeProxy: ProxyServer | null = null;

beforeEach(() => {
  resetCodexUsageWatchForTests();
});

afterEach(async () => {
  if (activeProxy) {
    await activeProxy.shutdown();
    activeProxy = null;
  }
});

/** The one field this file is about; the rest of /health is not its concern. */
type Health = { codexUsage: CodexUsageHealth };

async function health(): Promise<Health> {
  const res = await fetch(`http://127.0.0.1:${PROXY_PORT}/health`);
  expect(res.status).toBe(200);
  return res.json() as Promise<Health>;
}

describe("#1667 /health carries codexUsage", () => {
  test("before any Codex response: an empty list — the field is there, so a build with it is told from one without", async () => {
    activeProxy = await createProxyServer(
      0,
      undefined,
      undefined,
      false,
      undefined,
      undefined,
      {
        quiet: true,
      }
    );
    PROXY_PORT = activeProxy!.port;
    const h = await health();
    expect(h.codexUsage).toEqual({ accounts: [] });
  });

  test("after a served response: the reading, numbers and booleans only — no account id anywhere", async () => {
    activeProxy = await createProxyServer(
      0,
      undefined,
      undefined,
      false,
      undefined,
      undefined,
      {
        quiet: true,
      }
    );
    PROXY_PORT = activeProxy!.port;
    const h0 = await health();
    expect(h0.codexUsage.accounts).toHaveLength(0);

    recordCodexUsage(new Headers(EXHAUSTED), codexUsageAccountDigest(ACCOUNT_ID, "oauth"));
    const h = await health();
    expect(h.codexUsage.accounts).toEqual([
      {
        slot: 1,
        weeklyUsedPercent: 100,
        weeklyResetAt: 1797047700,
        creditsBalance: 16806,
        creditsHasCredits: true,
        exhausted: true,
        observedAtMs: h.codexUsage.accounts[0].observedAtMs,
      },
    ]);
    expect(h.codexUsage.accounts[0].observedAtMs).toBeGreaterThan(0);
    // The field the incident asked for: numbers only, never a token, never an
    // account id.
    expect(JSON.stringify(h.codexUsage)).not.toContain("acct_");
    expect(JSON.stringify(h.codexUsage)).not.toContain("oauth");
  });
});
