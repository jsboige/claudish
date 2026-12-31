/**
 * #1673 — the server must keep an idle connection longer than the front that
 * pools connections to it. The rule and its measurements: fork/server/keep-alive.ts.
 *
 * Read on the wire of the REAL server: a pin on the helper alone would stay
 * green if `createProxyServer` stopped calling it. The short value of the
 * second pin is what proves the setting is OBEYED, not merely announced.
 */

import { afterEach, describe, expect, test } from "bun:test";
import net from "node:net";
import { DEFAULT_KEEPALIVE_TIMEOUT_MS, keepAliveTimeoutMs } from "./fork/server/keep-alive.js";
import { createProxyServer } from "./proxy-server.js";

const ENV = "CLAUDISH_KEEPALIVE_TIMEOUT_MS";
const before = process.env[ENV];
let stop: (() => Promise<void>) | undefined;
let socket: net.Socket | undefined;

afterEach(async () => {
  socket?.destroy();
  await stop?.();
  socket = undefined;
  stop = undefined;
  if (before === undefined) delete process.env[ENV];
  else process.env[ENV] = before;
});

/** One GET /health on a kept connection; says when the SERVER closes it. */
async function openIdle(): Promise<{ head: string; closedAfterMs: Promise<number> }> {
  const proxy = await createProxyServer(0);
  stop = proxy.shutdown;
  const s = net.connect(proxy.port, "127.0.0.1");
  socket = s;
  let lastByte = 0;
  const closedAfterMs = new Promise<number>((resolve) =>
    s.on("close", () => resolve(Date.now() - lastByte))
  );
  const head = await new Promise<string>((resolve, reject) => {
    let seen = "";
    s.on("error", reject);
    s.on("data", (d) => {
      lastByte = Date.now();
      seen += d.toString("utf8");
      if (seen.includes("\r\n\r\n")) resolve(seen.split("\r\n\r\n")[0]);
    });
    s.write("GET /health HTTP/1.1\r\nHost: localhost\r\nConnection: keep-alive\r\n\r\n");
  });
  return { head, closedAfterMs };
}

/**
 * bun 1.3 accepts the field and ignores it (measured 31/12 on 1.3.14: no
 * `Keep-Alive` header, the connection still open at 4.5 s with a 1 s setting).
 * The image and CI run 1.4, where both wire pins hold.
 */
const RUNTIME_OBEYS = Bun.semver.satisfies(Bun.version, ">=1.4.0");

describe("#1673 — idle client connections outlive the front's pool", () => {
  test.skipIf(!RUNTIME_OBEYS)(
    "by default the server announces more than the 110 s WinHTTP keeps a connection",
    async () => {
      delete process.env[ENV];
      const { head } = await openIdle();
      const announced = Number(/keep-alive:\s*timeout=(\d+)/i.exec(head)?.[1]);
      expect(announced).toBeGreaterThan(110);
    }
  );

  test.skipIf(!RUNTIME_OBEYS)(
    "the configured value is the one the server closes on",
    async () => {
      process.env[ENV] = "1000";
      const { closedAfterMs } = await openIdle();
      const ms = await Promise.race([
        closedAfterMs,
        new Promise<number>((r) => setTimeout(() => r(-1), 4_500)),
      ]);
      // The runtime adds up to one second of its own; its 5 s default would read ~6 000.
      expect(ms).toBeGreaterThanOrEqual(900);
      expect(ms).toBeLessThan(3_500);
    },
    10_000
  );

  test("a long value does not delay the stop: idle connections are closed at once", async () => {
    delete process.env[ENV];
    const { closedAfterMs } = await openIdle();
    const t0 = Date.now();
    await stop?.();
    stop = undefined;
    await closedAfterMs;
    expect(Date.now() - t0).toBeLessThan(2_000);
  });

  test('unset, "", garbage and out-of-range values all mean the default', () => {
    for (const raw of [undefined, "", "abc", "0", "-5", "999", "3600001", "Infinity"]) {
      expect(keepAliveTimeoutMs(raw ?? "")).toBe(DEFAULT_KEEPALIVE_TIMEOUT_MS);
    }
    expect(keepAliveTimeoutMs("5000")).toBe(5_000);
  });
});
