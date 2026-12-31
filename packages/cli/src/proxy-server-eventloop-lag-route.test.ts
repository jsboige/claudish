/**
 * #587/#615 — the event-loop lag probe, re-ported to `replatform/v14` (#641 R1).
 *
 * The replatform had dropped both instruments deliberately and said so in
 * `/health`: a #587 flip segment reading this hub printed
 * `eventLoopMax60sMs=none`. The relay consumer needs the field back, so the
 * probe is carried verbatim from main. These pins exist so the field cannot
 * disappear again without a red test: the module-level read windows, the three
 * `/health` fields, and the two properties the instrument is FOR — a real
 * synchronous block is recorded, and a windowed read RETIRES.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { setDiagOutput, setStderrQuiet } from "./logger.js";
import { createProxyServer, lagProbeWindows } from "./proxy-server.js";
import type { ProxyServer } from "./types.js";

const LAG_FIELDS = ["eventLoopMax60sMs", "eventLoopBlockedMs5m", "eventLoopMaxMs"] as const;

let activeProxy: ProxyServer | null = null;

async function startProxy(): Promise<ProxyServer> {
  activeProxy = await createProxyServer(
    0,
    undefined,
    undefined,
    false,
    "lag-pin-key",
    {},
    { callerAuth: "network", quiet: true }
  );
  return activeProxy;
}

async function health(proxy: ProxyServer): Promise<Record<string, number | string>> {
  const res = await fetch(`${proxy.url}/health`);
  // 503 `stalled` is a legal answer (liveness, not serving) — the fields are
  // what this file pins, whatever the verdict.
  expect([200, 503]).toContain(res.status);
  return (await res.json()) as Record<string, number | string>;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

afterEach(async () => {
  if (activeProxy) {
    await activeProxy.shutdown();
    activeProxy = null;
  }
});

describe("#587/#615 — the read windows are exported with main's defaults", () => {
  test("a test can shorten them before a server is built", () => {
    // The pin in proxy-server-step-skip-route.test.ts on main reads the same
    // object; the retirement below proves the read really happens at CALL TIME.
    expect(lagProbeWindows.maxMs).toBe(60_000);
    expect(lagProbeWindows.blockedMs).toBe(300_000);
  });
});

describe("#587/#615 — /health publishes the three lag fields", () => {
  test("each field is a finite number on a fresh process", async () => {
    const proxy = await startProxy();
    const body = await health(proxy);
    for (const key of LAG_FIELDS) {
      expect(typeof body[key]).toBe("number");
      expect(Number.isFinite(body[key] as number)).toBe(true);
    }
    // Fresh process: nothing has blocked yet beyond timer granularity.
    expect(body.eventLoopMaxMs as number).toBeLessThan(250);
  });
});

describe("#587/#615 — the instrument measures a real block and retires by window", () => {
  test("a ~350 ms synchronous block raises the windowed max, then retires", async () => {
    const proxy = await startProxy();
    const saved = { ...lagProbeWindows };
    try {
      await sleep(60); // let the probe take a few idle samples first
      const beforeMax = (await health(proxy)).eventLoopMax60sMs as number;

      // Block the loop. No timer callback can run while this spins; the next
      // tick records the whole lateness as ONE sample (that is the #615
      // redesign: one long block leaves one sample, which is why percentiles
      // were useless and a windowed max is not).
      const t0 = performance.now();
      while (performance.now() - t0 < 350) {
        // spin
      }
      await sleep(80); // let the 20 ms tick fire after the block

      const hot = await health(proxy);
      expect(hot.eventLoopMax60sMs as number).toBeGreaterThanOrEqual(200);
      expect(hot.eventLoopMaxMs as number).toBeGreaterThanOrEqual(200);
      expect(hot.eventLoopMax60sMs as number).toBeGreaterThanOrEqual(beforeMax);

      // Retirement: shrink the window below the sample's age. A cached value
      // would keep answering the old max — the read must walk the ring on
      // every call.
      lagProbeWindows.maxMs = 20;
      await sleep(60);
      const retired = await health(proxy);
      expect(retired.eventLoopMax60sMs as number).toBeLessThan(200);
      // The cumulative high-water mark does NOT retire (one 03:00 GC pause
      // can pin it forever — that split is the point of having both).
      expect(retired.eventLoopMaxMs as number).toBeGreaterThanOrEqual(200);
    } finally {
      Object.assign(lagProbeWindows, saved);
    }
  });
});

// CR #1456 point 3. The line is the instrument a flip segment joins on, so it
// is pinned on BOTH sides of its 250 ms threshold: a silent loss and a
// sub-threshold line are each a red test. `logStderr` writes to stderr only
// when no DiagOutput is attached and stderr is not quiet — two module-level
// flags another test file may have set (and `setStderrQuiet` has no getter),
// so the capture resets both to their defaults and says so.
function captureStderr(): { writes: string[]; restore: () => void } {
  const writes: string[] = [];
  const orig = process.stderr.write;
  (process.stderr.write as unknown) = ((s: unknown) => {
    writes.push(String(s));
    return true;
  }) as typeof process.stderr.write;
  return {
    writes,
    restore: () => {
      (process.stderr.write as unknown) = orig;
    },
  };
}

const blockFor = (ms: number) => {
  const t0 = performance.now();
  while (performance.now() - t0 < ms) {
    // spin
  }
};

const lagLines = (writes: string[]) => writes.filter((w) => w.includes("[EventLoop] lag="));

describe("#587/#615 — the [EventLoop] log line is pinned on both sides of 250 ms", () => {
  beforeEach(() => {
    setDiagOutput(null);
    setStderrQuiet(false);
  });

  test("one line for a ≥250 ms block, none for a sub-threshold one", async () => {
    const cap = captureStderr();
    try {
      await startProxy();
      await sleep(120); // a few idle ticks; nothing over 250 ms yet
      cap.writes.length = 0;

      blockFor(350);
      await sleep(80); // let the 20 ms tick observe the block
      const after = lagLines(cap.writes);
      expect(after).toHaveLength(1);
      // The value is the block itself: `[claudish] [EventLoop] lag=NNNms`.
      const value = Number(/lag=(\d+)ms/.exec(after[0])?.[1]);
      expect(Number.isFinite(value)).toBe(true);
      expect(value).toBeGreaterThanOrEqual(250);

      cap.writes.length = 0;
      blockFor(80);
      await sleep(80);
      expect(lagLines(cap.writes)).toHaveLength(0);
    } finally {
      cap.restore();
    }
  });

  test("a shut-down server's probe is dead — a block after shutdown logs nothing", async () => {
    const cap = captureStderr();
    try {
      const proxy = await startProxy();
      await sleep(60);
      await proxy.shutdown();
      activeProxy = null; // already shut down: afterEach must not repeat it
      cap.writes.length = 0;

      blockFor(350);
      await sleep(80);
      // v14 builds and tears down servers in-process. Without the
      // `clearInterval` in `shutdown`, every built server keeps a live timer
      // and this block prints one line per server ever built in this process.
      expect(lagLines(cap.writes)).toHaveLength(0);
    } finally {
      cap.restore();
    }
  });
});
