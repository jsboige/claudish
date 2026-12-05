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

import { afterEach, describe, expect, test } from "bun:test";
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
    {
      quiet: true,
    }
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
