/**
 * #291 — route-level pin: /health carries the capture bind-write verdict.
 *
 * The unit pins (capture-bind-probe.test.ts) hold the probe's own contract;
 * THIS file holds the wiring — the 29/10 incident was invisible precisely
 * because the signal existed nowhere an operator looks, and /health is where
 * the watchdog and the relay heartbeat already read. A probe that works but
 * is not on /health is the incident again.
 *
 * Drives the REAL proxy in-process (createProxyServer on a loopback port,
 * same harness contract as proxy-server-routing-error.test.ts). /health is
 * not gated and makes no upstream call, so no auth fixture and no stubbed
 * fetch — the file asserts only the JSON it gets.
 *
 * Mutation proof: delete the `captureBindWrite:` line in the /health handler
 * ⇒ both tests go red while every unit pin stays green (the probe itself is
 * fine; the wiring is what this file defends).
 *
 * #1370 — the rest-shard leak (run 47009844015, 2nd attempt: this file's
 * dead-bind test red on `unknown:probing`, green on the 1st attempt of the
 * same commit). Under TTL 0 the LAST /health of each test kicks one more
 * probe nobody awaits; its late completion used to overwrite the NEXT test's
 * cache and clear the flag that test's probe owned. Two pins here:
 *   - "a probe left in flight by an earlier /health cannot clobber the next
 *     one": the exact CI interleaving, ordered by the fs seam;
 *   - hygiene: one gated write is held open past the test body — the
 *     afterEach must DRAIN it (its `expect(refreshing === false)` right after
 *     the drain is the tripwire: delete the `await captureBindProbeSettleForTests()`
 *     line and that test goes red).
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { unlink as realUnlink, writeFile as realWriteFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CAPTURE_PROBE_TTL_ENV,
  captureBindProbeRefreshingForTests,
  captureBindProbeSettleForTests,
  resetCaptureBindProbeForTests,
  setCaptureBindProbeFsForTests,
} from "./handlers/shared/capture-bind-probe.js";
import { createProxyServer } from "./proxy-server.js";
import type { ProxyServer } from "./types.js";
import { REVISION, VERSION } from "./version.js";

// One allocation per file; the scan in test-support/port-allocation.test.ts
// is the authority on what is already claimed.
const PROXY_PORT = 20151;

const KEYS = ["CLAUDISH_CAPTURE_DIR", CAPTURE_PROBE_TTL_ENV] as const;
const saved: Record<string, string | undefined> = {};
let activeProxy: ProxyServer | null = null;
const scratch: string[] = [];

beforeEach(() => {
  resetCaptureBindProbeForTests();
  for (const k of KEYS) {
    saved[k] = process.env[k];
    delete process.env[k];
  }
  // Immediacy for the route: each /health GET must probe the dir it sees NOW.
  process.env[CAPTURE_PROBE_TTL_ENV] = "0";
});

afterEach(async () => {
  if (activeProxy) {
    await activeProxy.shutdown();
    activeProxy = null;
  }
  // #1370 — drain BEFORE the scratch dirs go: under TTL 0 the last /health of
  // every test kicks one more write nobody awaits. Left running, it outlived
  // its test and landed in the NEXT one (run 47009844015). The hygiene pin
  // holds such a write open on purpose; the `expect` right after the drain is
  // its tripwire — delete the drain line and that pin fails here, while the
  // write is still in flight.
  await captureBindProbeSettleForTests();
  expect(captureBindProbeRefreshingForTests()).toBe(false);
  setCaptureBindProbeFsForTests(); // never leak a gated fs into the next test
  for (const p of scratch.splice(0)) rmSync(p, { recursive: true, force: true });
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k]!;
  }
});

/** A hand-released promise — the slow bind a loaded runner gives for free. */
function gate(): { promise: Promise<void>; release: () => void } {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

/** Resolves once the unlink it stamps has run (the refresh publishes next). */
function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function startProxy(): Promise<void> {
  activeProxy = await createProxyServer(
    PROXY_PORT,
    undefined,
    undefined,
    false,
    undefined,
    undefined,
    { callerAuth: "network", quiet: true }
  );
}

async function health(): Promise<any> {
  const res = await fetch(`http://127.0.0.1:${PROXY_PORT}/health`);
  expect(res.status).toBe(200);
  return res.json();
}

describe("#291 /health carries captureBindWrite", () => {
  // CR #1057 — async model: a COLD cache answers "unknown:probing" on the
  // first /health (never a guessed verdict, never a sync write on the path),
  // and the REAL verdict lands one probe later.
  test('capture on, writable bind: cold ⇒ unknown:probing, real "ok" one probe later', async () => {
    const dir = mkdtempSync(join(tmpdir(), "route-291-"));
    scratch.push(dir);
    process.env.CLAUDISH_CAPTURE_DIR = dir;
    activeProxy = await createProxyServer(
      PROXY_PORT,
      undefined,
      undefined,
      false,
      undefined,
      undefined,
      { callerAuth: "network", quiet: true }
    );
    const first = await health();
    expect(first.captureBindWrite).toBe("unknown:probing");
    await captureBindProbeSettleForTests();
    const second = await health();
    expect(second.captureBindWrite).toBe("ok");
  });

  test('capture on, dead bind ⇒ "error:<code>" — and /health still 200', async () => {
    // A FILE where the dir should be: deterministic ENOTDIR/ENOENT on every
    // platform, no ACL games. The point is not the code — it is that the
    // endpoint SURFACES the refusal instead of no-op'ing silently. Same
    // one-probe cadence as above.
    const blocker = join(tmpdir(), `route-291-blocker-${process.pid}`);
    writeFileSync(blocker, "not a dir");
    scratch.push(blocker);
    process.env.CLAUDISH_CAPTURE_DIR = blocker;
    activeProxy = await createProxyServer(
      PROXY_PORT,
      undefined,
      undefined,
      false,
      undefined,
      undefined,
      { callerAuth: "network", quiet: true }
    );
    const first = await health();
    expect(first.captureBindWrite).toBe("unknown:probing");
    await captureBindProbeSettleForTests();
    const second = await health();
    expect(second.captureBindWrite).toMatch(/^error:[A-Z]+/);
  });

  // #1370 — the CI interleaving, ordered by the fs seam instead of left to a
  // loaded runner: an earlier /health leaves a write in flight (as the first
  // test's LAST one does under TTL 0), the next test's beforeEach resets, its
  // own probe starts, and the RETIRED write lands last. Before the fix that
  // completion republished its own dir and cleared the next probe's flag, so
  // the settle returned early and the second /health read unknown:probing.
  test("#1370: a probe left in flight by an earlier /health cannot clobber the next one", async () => {
    const dirA = mkdtempSync(join(tmpdir(), "route-291-1370-a-"));
    scratch.push(dirA);
    const blocker = join(tmpdir(), `route-291-1370-blocker-${process.pid}`);
    writeFileSync(blocker, "not a dir");
    scratch.push(blocker);
    const gateA = gate();
    const gateB = gate();
    const r0Landed = deferred();
    setCaptureBindProbeFsForTests({
      writeFile: (async (file: any, data: any) => {
        if (String(file).startsWith(dirA)) {
          await gateA.promise;
          await sleep(15); // dirA's is the slow write: it lands LAST
        } else {
          await gateB.promise;
        }
        await realWriteFile(file, data);
      }) as typeof realWriteFile,
      unlink: (async (file: any) => {
        try {
          await realUnlink(file);
        } finally {
          if (String(file).startsWith(dirA)) r0Landed.resolve();
        }
      }) as typeof realUnlink,
    });
    process.env.CLAUDISH_CAPTURE_DIR = dirA;
    await startProxy();
    // The earlier test's trailing /health: one write in flight, never awaited.
    expect((await health()).captureBindWrite).toBe("unknown:probing");
    // The next test's beforeEach — the reset cannot cancel the write on disk.
    resetCaptureBindProbeForTests();
    process.env.CLAUDISH_CAPTURE_DIR = blocker;
    // Its FIRST /health starts its own probe (the dead bind).
    expect((await health()).captureBindWrite).toBe("unknown:probing");
    // Both land, the retired one last.
    gateA.release();
    gateB.release();
    await r0Landed.promise;
    await sleep(0); // one macrotask: the retired refresh's publish (if any) has run
    await captureBindProbeSettleForTests();
    const second = await health();
    expect(second.captureBindWrite).toMatch(/^error:[A-Z]+/);
  });

  // #1370 hygiene — under TTL 0 the last /health of a test kicks a write
  // nobody awaits. The seam holds this one open until a timer, so it IS still
  // in flight when the test body ends (deterministic: no event-loop turn can
  // run between the awaited /health and the sync assertion). The afterEach
  // must drain it — its `expect(refreshing === false)` after the drain is
  // what goes red when that line is deleted.
  test("#1370 hygiene: a trailing probe is drained at test end — none outlives its test", async () => {
    const dir = mkdtempSync(join(tmpdir(), "route-291-1370-drain-"));
    scratch.push(dir);
    const slowBind = gate();
    setTimeout(slowBind.release, 500);
    setCaptureBindProbeFsForTests({
      writeFile: (async (file: any, data: any) => {
        await slowBind.promise;
        await realWriteFile(file, data);
      }) as typeof realWriteFile,
    });
    process.env.CLAUDISH_CAPTURE_DIR = dir;
    await startProxy();
    expect((await health()).captureBindWrite).toBe("unknown:probing");
    expect(captureBindProbeRefreshingForTests()).toBe(true);
  });
});

// #1140 — /health names the running build. The fleet-rollout verification
// rule demands an artifact read from the LIVE path; before this field, a
// verification could say WHAT it probed (status, gauges) but not WHICH code
// answered — an artifact about intent, not about the fleet. The pin compares
// the field against the very constant the release bumps (version.ts is
// generated in lockstep with packages/cli/package.json), so a stale deploy
// (container still on the previous image) reads as a version mismatch, not
// as a passing probe.
//
// Mutation proof: delete the `version: VERSION,` line in the /health handler
// ⇒ this test goes red (the wiring, not the constant, is what breaks —
// version.ts has its own generate-script contract).
describe("#1140 /health carries the running build version", () => {
  test("version field === VERSION from version.ts (additive, nothing gates on it)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "route-1140-"));
    scratch.push(dir);
    process.env.CLAUDISH_CAPTURE_DIR = dir;
    activeProxy = await createProxyServer(
      PROXY_PORT,
      undefined,
      undefined,
      false,
      undefined,
      undefined,
      { callerAuth: "network", quiet: true }
    );
    const h = await health();
    expect(h.version).toBe(VERSION);
    // #1140 r2 — VERSION cannot name a build on this fork (no release bumps),
    // so /health also carries the image's git revision, baked at BUILD time by
    // generate-version.ts from the Dockerfile's CLAUDISH_REVISION arg. In this
    // unit run the arg is absent ⇒ the generator's documented fallback.
    expect(h.revision).toBe(REVISION);
    expect(typeof h.revision).toBe("string");
    expect(h.revision.length).toBeGreaterThan(0);
  });
});
