/**
 * #630 — `shutdown()` must not wait for a client that cannot receive anything.
 *
 * `server.close()` drops the listening socket immediately, then waits for every
 * connection to END. A half-written request — the shape an agent killed
 * mid-turn leaves behind — never completes, so it is invisible to the stream
 * tracker, yet it holds `close()` open until the kernel or the client gives up.
 * Measured 2026-10-24 on hub po-2025: `shutdown()` resolved at 3046 ms, exactly
 * when the client destroyed its own socket, and a throwaway container carrying
 * one such request took 21 401 ms to stop against 482 ms with no client. With
 * `stop_grace_period: 120s` that is up to two minutes of hub downtime per
 * recreate.
 *
 * THE RULE THIS FILE PINS: shutdown waits only for CONSUMABLE work — a request
 * whose body has fully arrived (`req.complete`) and whose response is not yet
 * written (`!res.writableEnded`). Everything else (headers without a body, an
 * idle keep-alive) earns nothing. Mutant check (run by hand, 2026-10-24):
 * hardcoding the `req.complete` gate to `true` makes the first pin red again —
 * the half-written socket earns the full grace back.
 *
 * The slow upstream of the last pin is synthesized with `installStubFetch`
 * (#593) plus a delay — a real socket here would be a Bun.serve, and every
 * Bun.serve created after a node:http server in the same `bun test` process is
 * unreachable (see test-support/stub-fetch.ts for the measurement).
 */

import { afterAll, beforeAll, describe, test, expect } from "bun:test";
import net from "node:net";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { createProxyServer } from "./proxy-server.js";
import { clearRuntimeRegistry } from "./providers/runtime-providers.js";
import { installStubFetch } from "./test-support/stub-fetch.js";
import { declaredPortClaims } from "./test-support/port-claims.js";
import { sandboxedHomePath } from "./test-support/sandboxed-home-path.js";

const PORT_BASE = 19860;
const PORT_SPAN = 120;

// #791 — a random draw inside [PORT_BASE, PORT_BASE+SPAN) overlaps the FIXED
// ports sibling route suites claim (19863 cascade-revisit, 19871
// native-passthrough-strip, 19881 hop-gate, …): CI run 42224660315 caught
// `nextPort()` landing on 19863 after a sibling's listener lingered. The fix is
// not another hand-kept list (those drifted — see port-allocation.test.ts) but
// the same file-scan that pin enforces: every port another test file declares
// is skipped, and so is anything actually bound at draw time.
// Which ports those are is the scan's answer, never this comment's: the three
// it used to name (19863 cascade-revisit, 19871 native-passthrough-strip,
// 19881 hop-gate) are declared nowhere — 19871 went with #1760, 19881 with
// #1779, 19863 with #1781; the window still held four UPSTREAM_PORT claims on
// 2026-12-18, so the skip-set is no less load-bearing.
const SIBLING_PORT_CLAIMS = declaredPortClaims("proxy-server-shutdown-socket.test.ts");

/** True when nothing on this host currently binds the port (IPv4 wildcard). */
function isPortBindable(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = net.createServer();
    probe.once("error", () => resolve(false));
    probe.listen(port, "0.0.0.0", () => {
      probe.close(() => resolve(true));
    });
  });
}

async function nextPort(): Promise<number> {
  for (let attempt = 0; attempt < 32; attempt++) {
    const port = PORT_BASE + Math.floor(Math.random() * PORT_SPAN);
    if (SIBLING_PORT_CLAIMS.has(port)) continue;
    if (!(await isPortBindable(port))) continue;
    return port;
  }
  throw new Error(`#791: no free port found in ${32} draws across [${PORT_BASE}, ${PORT_BASE + PORT_SPAN})`);
}

// #791 — this suite used to overwrite the REAL ~/.claudish/config.json with a
// minimal object (restore in `finally`) for the ~1.5 s the slow-upstream test
// runs, so any deferred async work reading the config inside that window saw
// an amputated object (no modelMap, no providers, one extra `slow-ep`
// endpoint). It now points the process at a scratch file via
// CLAUDISH_CONFIG_PATH and pins that the real file is byte-identical from
// beforeAll to afterAll — red the moment any path writes it again.
const REAL_CONFIG_PATH = sandboxedHomePath(join(homedir(), ".claudish", "config.json"));
const SCRATCH_DIR = mkdtempSync(join(tmpdir(), "claudish-791-shutdown-"));
const SCRATCH_CONFIG_PATH = join(SCRATCH_DIR, "config.json");

/**
 * #1025 — a post-shutdown probe answered: say WHO answered.
 *
 * `instanceId` is one value per PROCESS, so in a full-suite run (the CI shape
 * where this pin failed once) it cannot tell two servers apart. `uptimeSec` is
 * computed per server and is the only discriminator reachable from inside a
 * test file: the server under test had `uptimeBefore` seconds at `uptimeReadAt`,
 * so its own clock would read `uptimeBefore + elapsed` now; anything outside a
 * ±1.5 s band (rounding to whole seconds, plus scheduling jitter) belongs to a
 * different listener.
 */
async function probeAfterShutdown(
  port: number,
  uptimeBefore: number | null,
  uptimeReadAt: number
): Promise<{ refused: boolean; diagnosis: string }> {
  let diagnosis = "the probe failed before any answer could be attributed";
  try {
    const res = await fetch(`http://127.0.0.1:${port}/health`, {
      signal: AbortSignal.timeout(1500),
      // CR 15/11 — no keep-alive socket left in bun's pool by the probe itself.
      headers: { connection: "close" },
    });
    let answererUptime: number | null = null;
    let bodyText = "";
    try {
      bodyText = await res.text();
      const parsed = JSON.parse(bodyText) as { uptimeSec?: number };
      if (typeof parsed.uptimeSec === "number") answererUptime = parsed.uptimeSec;
    } catch {
      // Non-JSON body — not a claudish /health; still an answerer to name below.
    }
    if (answererUptime !== null && uptimeBefore !== null) {
      // This server's uptime NOW, had it survived: its own measured clock,
      // advanced by the wall time since that reading.
      const expectedOwnUptime = uptimeBefore + (Date.now() - uptimeReadAt) / 1000;
      // uptimeSec is rounded to whole seconds; ±1.5 s absorbs that rounding
      // plus scheduling jitter. Two servers born within ~1.5 s of each other
      // fall inside the band — this probe cannot attribute them, and the
      // message says exactly that instead of guessing.
      const sameAge = Math.abs(answererUptime - expectedOwnUptime) <= 1.5;
      // In-band is NOT an attribution (CR 15/11: Mutation B0 — a second server
      // born right after the stop answered in-band and was named "the server
      // under test"). Say what the probe knows: same age, two possible owners.
      diagnosis = sameAge
        ? `same age as the server under test (uptimeSec=${answererUptime}, own clock would read ≈${expectedOwnUptime.toFixed(1)}s, ±1.5 s) — either its listener survived shutdown(), or another listener was born within 1.5 s of it; this probe cannot tell those apart`
        : `ANOTHER claudish listener answers /health (uptimeSec=${answererUptime}, this server's clock would read ≈${expectedOwnUptime.toFixed(1)}s) — not the server under test`;
    } else if (answererUptime !== null) {
      diagnosis = `a claudish listener answers /health (uptimeSec=${answererUptime}), but this server's own uptime was not read before the stop — who answered is NOT attributable by this probe`;
    } else {
      const excerpt = bodyText.slice(0, 80).replace(/\s+/g, " ");
      diagnosis = `a non-claudish listener answers on :${port} (no uptimeSec in the /health body: "${excerpt}") — not the server under test`;
    }
  } catch {
    return { refused: true, diagnosis };
  }
  return { refused: false, diagnosis };
}

/** A request whose body never arrives: headers promise 500 bytes, 11 are sent. */
function openHalfWrittenRequest(port: number): { socket: net.Socket; closed: () => boolean } {
  let closed = false;
  const socket = net.connect(port, "127.0.0.1", () => {
    socket.write('POST /v1/messages HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 500\r\n\r\n{"model":');
  });
  socket.on("close", () => {
    closed = true;
  });
  socket.on("error", () => {});
  return { socket, closed: () => closed };
}

describe("#630 shutdown waits only for consumable work", () => {
  // Per the CR: the bound is observable with a LONG grace — 5 s — so a return
  // well under 1 s can only come from the gate refusing to count the socket,
  // never from the grace having elapsed.
  const GRACE_MS = 5000;

  let realConfigBefore: string | null = null;
  let previousConfigPath: string | undefined;
  beforeAll(() => {
    realConfigBefore = existsSync(REAL_CONFIG_PATH) ? readFileSync(REAL_CONFIG_PATH, "utf-8") : null;
    // CR 6673025851: restore the PRIOR env, not delete — a suite running under
    // an outer CLAUDISH_CONFIG_PATH (a wrapper harness, a -p invocation) must
    // find it intact after us.
    previousConfigPath = process.env.CLAUDISH_CONFIG_PATH;
    process.env.CLAUDISH_CONFIG_PATH = SCRATCH_CONFIG_PATH;
  });
  afterAll(() => {
    if (previousConfigPath === undefined) delete process.env.CLAUDISH_CONFIG_PATH;
    else process.env.CLAUDISH_CONFIG_PATH = previousConfigPath;
    // #791 pin: nothing this suite does may touch the real config.
    const after = existsSync(REAL_CONFIG_PATH) ? readFileSync(REAL_CONFIG_PATH, "utf-8") : null;
    expect(after).toBe(realConfigBefore);
    // #791 registry channel: createProxyServer registered `slow-ep` from the
    // scratch config into the process-global runtime-provider map; without
    // this clear the entry outlives the suite and a later suite's proxy can
    // still resolve it (the second leak candidate of #791).
    clearRuntimeRegistry();
    rmSync(SCRATCH_DIR, { recursive: true, force: true });
  });

  function withGrace<T>(fn: () => Promise<T>): Promise<T> {
    const previous = process.env.CLAUDISH_SHUTDOWN_GRACE_MS;
    process.env.CLAUDISH_SHUTDOWN_GRACE_MS = String(GRACE_MS);
    return fn().finally(() => {
      if (previous === undefined) delete process.env.CLAUDISH_SHUTDOWN_GRACE_MS;
      else process.env.CLAUDISH_SHUTDOWN_GRACE_MS = previous;
    });
  }

  test("a half-written request earns nothing: shutdown() returns at the settle, not the grace", async () => {
    const port = await nextPort();
    const proxy = await createProxyServer(port, undefined, undefined, false, undefined, undefined, { quiet: true });

    const half = openHalfWrittenRequest(port);
    // Let the connection land and the parser sit on the missing body.
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(half.closed()).toBe(false);

    const startedAt = Date.now();
    await withGrace(() => proxy.shutdown());
    const elapsed = Date.now() - startedAt;

    // The client is STILL holding its socket — a fast return can only come
    // from the gate, never from waiting for it. Under the pre-fix path (or the
    // `req.complete → true` mutant) this is red: the socket earns the grace.
    expect(half.closed()).toBe(false);
    expect(elapsed).toBeLessThan(1000);

    half.socket.destroy();
  }, 15_000);

  test("a complete request whose response is in progress IS waited for, up to the grace", async () => {
    // The /compact shape: `stream:false`, body fully received, upstream slow.
    // The endpoint URL is never dialed for real — the stub answers it.
    const port = await nextPort();
    const UPSTREAM_DELAY_MS = 1500;
    const realFetch = globalThis.fetch;

    const savedProxyKey = process.env.CLAUDISH_PROXY_KEY;
    const savedPreviousKey = process.env.CLAUDISH_PROXY_KEY_PREVIOUS;
    delete process.env.CLAUDISH_PROXY_KEY;
    delete process.env.CLAUDISH_PROXY_KEY_PREVIOUS;
    // #791: the scratch file CLAUDISH_CONFIG_PATH points at — not the real one.
    writeFileSync(
      SCRATCH_CONFIG_PATH,
      JSON.stringify({
        customEndpoints: {
          "slow-ep": { kind: "simple", url: "http://127.0.0.1:1/slow/v1", format: "openai", apiKey: "test-key" },
        },
      }),
      "utf-8"
    );

    const restoreFetch = installStubFetch((req) => {
      if (!req.url.startsWith("http://127.0.0.1:1/")) return realFetch(req);
      // SSE shape, as the walk-route tests answer: a `stream:false` client
      // still gets an SSE upstream (the proxy collects it into one message),
      // so a JSON body here would parse as zero events and answer "empty".
      const chunk = (delta: Record<string, unknown>, finish_reason: string | null = null) =>
        `data: ${JSON.stringify({
          id: "chatcmpl-slow",
          object: "chat.completion.chunk",
          created: 1,
          model: "fake-slow",
          choices: [{ index: 0, delta, finish_reason }],
        })}\n\n`;
      const sse =
        chunk({ role: "assistant", content: "" }) +
        chunk({ content: "slow answer" }) +
        chunk({}, "stop") +
        "data: [DONE]\n\n";
      return new Promise<Response>((resolve) => {
        setTimeout(
          () =>
            resolve(
              new Response(new TextEncoder().encode(sse), {
                status: 200,
                headers: { "content-type": "text/event-stream" },
              })
            ),
          UPSTREAM_DELAY_MS
        );
      });
    });

    try {
      const proxy = await createProxyServer(port, undefined, undefined, false, undefined, { sonnet: "slow-ep@fake-slow" }, { quiet: true });

      const client = realFetch(`http://127.0.0.1:${port}/v1/messages`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "anthropic-version": "2023-06-01" },
        body: JSON.stringify({
          model: "claude-sonnet-5",
          max_tokens: 64,
          stream: false,
          messages: [{ role: "user", content: "say hi" }],
        }),
      });

      // Let headers AND body land — `request` fires on headers alone, but
      // `req.complete` needs the body. The response is now pending upstream.
      await new Promise((resolve) => setTimeout(resolve, 200));

      const startedAt = Date.now();
      await withGrace(() => proxy.shutdown());
      const elapsed = Date.now() - startedAt;

      const resp = await client;
      expect(resp.status).toBe(200);
      const body = await resp.text();
      expect(body).toContain("slow answer");
      // The wait lasted for the RESPONSE, not for the settle bound: shutdown
      // held the stop while consumable work existed, then returned at the
      // finish — well under the grace, far above the 250 ms settle.
      expect(elapsed).toBeGreaterThanOrEqual(UPSTREAM_DELAY_MS - 400);
      expect(elapsed).toBeLessThan(GRACE_MS);
    } finally {
      restoreFetch();
      if (savedProxyKey === undefined) delete process.env.CLAUDISH_PROXY_KEY;
      else process.env.CLAUDISH_PROXY_KEY = savedProxyKey;
      if (savedPreviousKey === undefined) delete process.env.CLAUDISH_PROXY_KEY_PREVIOUS;
      else process.env.CLAUDISH_PROXY_KEY_PREVIOUS = savedPreviousKey;
    }
  }, 20_000);

  test("the listening socket is really closed — fast must not mean 'forgot to stop'", async () => {
    const port = await nextPort();
    const proxy = await createProxyServer(port, undefined, undefined, false, undefined, undefined, { quiet: true });

    const half = openHalfWrittenRequest(port);
    await new Promise((resolve) => setTimeout(resolve, 200));

    // #1025 — diagnosis reference: this server's OWN uptime, read from its own
    // /health BEFORE the stop. `instanceId` is one value per PROCESS, so in a
    // full-suite run (the CI shape where this pin failed once) it cannot tell
    // two servers apart; `uptimeSec` is computed per server and is the only
    // discriminator reachable from inside a test file. Diagnostic only — a
    // failure of this pre-probe must not change what the pin asserts.
    let uptimeBefore: number | null = null;
    let uptimeReadAt = 0;
    try {
      const res = await fetch(`http://127.0.0.1:${port}/health`, {
        signal: AbortSignal.timeout(1500),
        // CR 15/11 — the pre-probe must not leave a pooled socket behind.
        headers: { connection: "close" },
      });
      uptimeBefore = ((await res.json()) as { uptimeSec?: number }).uptimeSec ?? null;
      uptimeReadAt = Date.now();
    } catch {
      // Leave the reference unread; the post-stop message says it could not attribute.
    }

    await withGrace(() => proxy.shutdown());

    // A refused connection after shutdown proves close() ran; a listener left
    // behind would keep answering and would also keep the port busy for the
    // replacement container.
    //
    // #1025 — when the probe DOES answer, the failure must say WHO answered.
    // CI printed a bare `Expected: true, Received: false` once (full suite,
    // one process): a claudish server answered /health after shutdown(), and
    // the reader could not tell a lingering server-under-test from a sibling
    // suite's listener that had grabbed the port (#791 family).
    const { refused, diagnosis } = await probeAfterShutdown(port, uptimeBefore, uptimeReadAt);
    expect(refused, `something answered on :${port} after shutdown() — ${diagnosis}`).toBe(true);

    half.socket.destroy();
  }, 15_000);

  test("a second shutdown() call is harmless", async () => {
    const port = await nextPort();
    const proxy = await createProxyServer(port, undefined, undefined, false, undefined, undefined, { quiet: true });

    await proxy.shutdown();
    // The drain's wrapper and the signal path can both land here; a throw would
    // surface as OUTCOME exception on a deploy that actually succeeded.
    await proxy.shutdown();
    expect(true).toBe(true);
  }, 15_000);

  test("#791 a draw landing on a sibling suite's claimed port is redrawn (skip-set)", async () => {
    // The draw window overlaps FIXED sibling claims (the upstream ports other
    // route suites bind — the note above `SIBLING_PORT_CLAIMS` says why this
    // comment does not list them) — the collision CI run 42224660315 caught.
    // Mutant: delete the `SIBLING_PORT_CLAIMS.has(port)` continue and this pin
    // is red — the first (forced) draw would be returned as-is.
    const claimedInSpan = [...SIBLING_PORT_CLAIMS]
      .filter((p) => p >= PORT_BASE && p < PORT_BASE + PORT_SPAN)
      .sort((a, b) => a - b);
    expect(claimedInSpan.length).toBeGreaterThan(0); // guards a vacuous pin

    const target = claimedInSpan[0]!;
    const targetFraction = (target - PORT_BASE) / PORT_SPAN;
    // Second draw: a deterministic fraction whose port is unclaimed (0.5 →
    // 19920 today; walk a few candidates so the pin survives new claims).
    const free = [0.5, 0.75, 0.25, 0.9]
      .map((f) => PORT_BASE + Math.floor(f * PORT_SPAN))
      .find((p) => !SIBLING_PORT_CLAIMS.has(p))!;
    const freeFraction = (free - PORT_BASE) / PORT_SPAN;

    const realRandom = Math.random;
    let draws = 0;
    Math.random = () => (draws++ === 0 ? targetFraction : freeFraction);
    try {
      const port = await nextPort();
      expect(port).not.toBe(target);
      expect(port).toBe(free);
      expect(draws).toBe(2); // exactly one rejection, then the clean draw
    } finally {
      Math.random = realRandom;
    }
  }, 10_000);

  test("#791 a draw landing on a port already bound on this host is redrawn (bind probe)", async () => {
    // The skip-set cannot know a port a LINGERING listener (a sibling suite's
    // unreleased server, the collision shape CI actually hit) still holds —
    // only the bind probe can. Mutant: delete the isPortBindable continue and
    // this pin is red.
    const candidates = Array.from({ length: PORT_SPAN }, (_, i) => PORT_BASE + i).filter(
      (p) => !SIBLING_PORT_CLAIMS.has(p)
    );
    expect(candidates.length).toBeGreaterThan(2); // room for the held port AND the escape draw

    let holder: net.Server | null = null;
    let held: number | null = null;
    for (const p of candidates) {
      const s = net.createServer();
      const ok = await new Promise<boolean>((resolve) => {
        s.once("error", () => resolve(false));
        s.listen(p, "0.0.0.0", () => resolve(true));
      });
      if (ok) {
        holder = s;
        held = p;
        break;
      }
    }
    expect(held).not.toBeNull();

    try {
      const heldFraction = (held! - PORT_BASE) / PORT_SPAN;
      const escape = candidates.find((p) => p !== held)!;
      const escapeFraction = (escape - PORT_BASE) / PORT_SPAN;
      const realRandom = Math.random;
      let draws = 0;
      Math.random = () => (draws++ === 0 ? heldFraction : escapeFraction);
      try {
        const port = await nextPort();
        expect(port).not.toBe(held);
        expect(port).toBe(escape);
      } finally {
        Math.random = realRandom;
      }
    } finally {
      holder?.close();
    }
  }, 10_000);
});
