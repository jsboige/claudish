/**
 * #1209 (2/2) — the client-gone seam, on v14.
 *
 * `main`'s `proxy-server-client-gone.test.ts` (49 KB) was never on this
 * branch, and most of it needs machinery this base does not have: the mark's
 * PRODUCER (ComposedHandler's answer to a client that closed its connection),
 * the patient's backoff ladder, and `syncClientAbortSignal` /
 * `combineAbortSignals` — all part of #1209/#1216, which the #641 R1 sync
 * does NOT port (see the R1 PR body: the #1216 answer shape and the boot
 * probe are named gaps).
 *
 * What the merge DID bring to this base is the READ half, and it is real code
 * here now: `handlers/shared/client-gone.ts` (the mark and its one predicate)
 * plus the two guards that read it — `FallbackHandler` (a candidate that
 * "served" a client who is gone must not be credited) and
 * `applyFailoverNotices` (a recovery notice must not be spent on an answer
 * nobody received). Those guards are inert until a producer exists, so this
 * file pins them at the unit level: the guard, the mark, and the two
 * consequences.
 *
 * Dropped from main's file, and why:
 *   - `syncClientAbortSignal` / `combineAbortSignals` pins — neither export
 *     exists on this base (they arrive with #1216).
 *   - the terminal-answer describe (the marked 200, the cancellation at each
 *     re-issue site) — it needs the producer and the patient ladder.
 *   - the terminal-answer describe stays dropped (producer + patient ladder).
 *
 * #641 R3a: the boot capability probe is BACK on this base. The R1 sync had
 * dropped `fork/client-gone-detect.ts` ("nothing reads it here"); it is ported
 * from main byte for byte, wired into `createProxyServer` (the boot call, and
 * the `/health` field `clientGoneDetect`), and its pins are the sync-path cases
 * of main's file. The main-side runtime matrix was measured on a different
 * adapter: on this seat's bun 1.3.13, Bun.serve reports "detected". The probe
 * measures the adapter actually used here, not the version in isolation.
 */

import { describe, expect, test } from "bun:test";
import { Hono } from "hono";
import {
  getClientGoneDetection,
  probeClientGoneDetection,
  setClientGoneDetectionForTests,
  startClientGoneDetectionProbe,
  verdictOf,
} from "./fork/client-gone-detect.js";
import type { ClientGoneDetection } from "./fork/client-gone-detect.js";
import { armFailover, resetFailoverForTests } from "./fork/failover.js";
import { FallbackHandler } from "./handlers/fallback-handler.js";
import { CLIENT_GONE_HEADER, isClientGoneResponse } from "./handlers/shared/client-gone.js";
import { applyFailoverNotices } from "./handlers/shared/failover-stream-notice.js";
import {
  preStreamPolicyRetry,
  setPolicyRetryBackoffForTests,
} from "./handlers/shared/stream-parsers/policy-refusal.js";
import type { ModelHandler } from "./handlers/types.js";
import { createProxyServer } from "./proxy-server.js";
import type { ProxyServer } from "./types.js";

// ---- the seams (scoping is a decision, so it is pinned by name) --------------

describe("#1209 (2/2) — the client-gone seam", () => {
  test("preStreamPolicyRetry: shouldStop is consulted BEFORE the attempt is counted", async () => {
    setPolicyRetryBackoffForTests([1, 1]);
    // Witness first (a zero is only a verdict next to a positive): with no stop
    // condition the same call DOES issue its retry.
    let witnessCalls = 0;
    const witness = await preStreamPolicyRetry(
      () => {
        witnessCalls += 1;
        return Promise.resolve(new Response("{}", { status: 200 }));
      },
      { lane: "openai", model: "test-model" }
    );
    expect(witnessCalls).toBe(1);
    expect(witness.response?.status).toBe(200);

    // A departure must issue nothing AND leave the `action=retry` ledger (#41/
    // #60) untouched — counting the attempt before the check would make six
    // departed clients look like a policy-refusal storm.
    let calls = 0;
    const stopped = await preStreamPolicyRetry(
      () => {
        calls += 1;
        return Promise.resolve(new Response("{}", { status: 400 }));
      },
      { lane: "openai", model: "test-model", shouldStop: () => true }
    );
    expect(calls).toBe(0);
    expect(stopped.attempts).toBe(0);
    expect(stopped.response).toBeNull();
  });
});

// ---- the no-state rule -------------------------------------------------------
//
// A cancelled attempt is a NON-STATE: neither success nor failure. Every
// `response.ok` consumer on its path says so explicitly, through one
// predicate — a header test, so a rebuilt Response that copies its headers
// (the #229 pattern) keeps the mark.
//
// The three consequences this base carries: (a) the cascade's recovery notice
// must not be spent on a substitute nobody saw, (b) a FallbackHandler
// candidate that "served" a client who is gone must not be credited, and
// (c) the marked answer itself must not trigger anything at all.

describe("#1209 no-state rule", () => {
  const marked = () =>
    new Response(JSON.stringify({ type: "message", content: [] }), {
      status: 200,
      headers: { "content-type": "application/json", [CLIENT_GONE_HEADER]: "1" },
    });

  test("isClientGoneResponse reads the mark, nothing else, and survives a header-copying rebuild", () => {
    expect(isClientGoneResponse(marked())).toBe(true);
    expect(isClientGoneResponse(new Response("{}", { status: 200 }))).toBe(false);
    expect(
      isClientGoneResponse(
        new Response("{}", { status: 200, headers: { [CLIENT_GONE_HEADER]: "0" } })
      )
    ).toBe(false);
    // The #229 rebuild shape (withBudgetRelease, the notice wrap, the
    // condensation) copies existing headers — a header test is why the rule
    // holds across those identities; an identity/WeakMap test would not.
    const inner = marked();
    const rebuilt = new Response(inner.body, { status: inner.status, headers: inner.headers });
    expect(isClientGoneResponse(rebuilt)).toBe(true);
  });

  test("applyFailoverNotices returns the marked answer untouched — the recovery budget stays unspent", async () => {
    // A rule is required for an arm to mean anything (armFailover: "no rule →
    // false") — one step, lexical only: nothing here reaches a provider.
    resetFailoverForTests({
      CLAUDISH_FAILOVER_AUTO: "1",
      CLAUDISH_FAILOVER_SONNET: "s0-ep@fake-s0",
    });
    try {
      expect(armFailover("sonnet", "no-state pin: a wall", "b-x")).toBe(true);
      const served = {
        role: "sonnet",
        step: { target: "s0-ep@fake-s0", label: "s0-ep@fake-s0", direction: "degraded" },
        stepIndex: 0,
      } as const;
      // The diverged serve under the wall DOES carry a notice (the witness:
      // the notice machinery is reachable in this exact state).
      const live = await applyFailoverNotices(
        new Response(JSON.stringify({ type: "message", content: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
        "sonnet",
        "sess-no-state",
        false,
        { inContent: false },
        "b-x",
        served
      );
      expect(live.headers.get("x-claudish-failover-notice")).toBeTruthy();

      // The marked answer must consume NOTHING — same object back, no header.
      const inner = marked();
      const out = await applyFailoverNotices(
        inner,
        "sonnet",
        "sess-no-state",
        false,
        { inContent: false },
        "b-x",
        served
      );
      expect(out).toBe(inner); // identity: no rebuild, no side effect
      expect(out.headers.get("x-claudish-failover-notice")).toBeNull();
    } finally {
      resetFailoverForTests({});
    }
  });

  test("FallbackHandler neither credits a candidate nor logs a success for the marked answer", async () => {
    const counts = [0, 0];
    const stderrLines: string[] = [];
    const realWrite = process.stderr.write.bind(process.stderr);
    // The spy is typed as what it replaces — and its own liveness is asserted
    // below (it must see c0's retry line), so "no false success line" is a
    // measured zero, not a blind one.
    const spy = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
      const text = typeof chunk === "string" ? chunk : String(chunk);
      for (const line of text.split("\n")) if (line.includes("[Fallback]")) stderrLines.push(line);
      return (realWrite as (...a: unknown[]) => boolean)(chunk, ...rest);
    }) as typeof process.stderr.write;
    process.stderr.write = spy;
    try {
      // c0 answers a retryable 401 (auth), c1 the marked answer — the shape a
      // departed client produces after the first candidate's ladder bailed.
      const c0: ModelHandler = {
        handle: async () => {
          counts[0] += 1;
          return new Response(JSON.stringify({ error: "auth" }), { status: 401 });
        },
        shutdown: async () => {},
      };
      const c1: ModelHandler = {
        handle: async () => {
          counts[1] += 1;
          return marked();
        },
        shutdown: async () => {},
      };
      const fh = new FallbackHandler([
        { name: "c0", handler: c0 },
        { name: "c1", handler: c1 },
      ]);
      const app = new Hono();
      app.post("/x", (c) => fh.handle(c, { model: "m" }));
      const r1 = await app.request("/x", { method: "POST" });
      expect(r1.status).toBe(200);
      expect(isClientGoneResponse(r1)).toBe(true);
      expect(counts).toEqual([1, 1]);
      // Without the guard c1 would be credited (lastSuccessIndex = 1) and the
      // false line "[Fallback] c1 succeeded after 1 failed attempt(s)" printed.
      expect(stderrLines.some((l) => l.includes("c0 failed (HTTP 401)"))).toBe(true); // the spy sees stderr
      expect(stderrLines.some((l) => l.includes("succeeded after"))).toBe(false); // ← the contract

      // Witness: the rotation still starts at c0 — with c1 credited, c1 would
      // serve first and c0 would never run a second time.
      const c0ok: ModelHandler = {
        handle: async () => {
          counts[0] += 1;
          return new Response(JSON.stringify({ type: "message", content: [] }), { status: 200 });
        },
        shutdown: async () => {},
      };
      const fh2 = new FallbackHandler([
        { name: "c0", handler: c0ok },
        { name: "c1", handler: c1 },
      ]);
      const app2 = new Hono();
      app2.post("/x", (c) => fh2.handle(c, { model: "m" }));
      const r2 = await app2.request("/x", { method: "POST" });
      expect(r2.status).toBe(200);
      expect(isClientGoneResponse(r2)).toBe(false);
      expect(counts).toEqual([2, 1]);
    } finally {
      process.stderr.write = realWrite;
    }
  });
});

// ---- #641 R3a: the boot capability probe (#1209 2/2) -----------------------
// The cases are main's, with two tightened here: the kill switch counts the
// probe it must not launch, and every case that touches shared state (the
// published verdict, console.log, the global Request/Response) restores it in
// a `finally`. The `/health` case is written to hold on EITHER runtime,
// because "the field is published" and "this runtime detects" are two facts.

const sleepMs = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * Captures what `log(…, true)` prints (console.log) for the run, and puts the
 * real console.log back however the run ends: a capture left in place by a
 * failed test swallows every later test's output.
 */
async function withConsoleLogCaptured<T>(run: (lines: string[]) => Promise<T>): Promise<T> {
  const lines: string[] = [];
  const real = console.log;
  console.log = (...args: unknown[]) => {
    lines.push(args.map(String).join(" "));
  };
  try {
    return await run(lines);
  } finally {
    console.log = real;
  }
}

/** The boot lines of one run — the fleet-verification grep's pattern. */
const bootLines = (lines: string[]) => lines.filter((line) => line.includes("[ClientGone]"));

/**
 * Runs the boot entry on a FORCED verdict and hands back what it published and
 * what it printed. The published verdict is left "pending" — what a fresh
 * process shows before its own probe — however the run ends.
 */
async function bootOn(
  probe: () => Promise<ClientGoneDetection>
): Promise<{ verdict: ClientGoneDetection; lines: string[] }> {
  return withConsoleLogCaptured(async (lines) => {
    setClientGoneDetectionForTests("pending");
    try {
      startClientGoneDetectionProbe({ ...process.env, CLAUDISH_CLIENT_GONE_PROBE: "" }, probe);
      await waitFor(
        () => getClientGoneDetection() !== "pending",
        8000,
        "the boot probe never settled"
      );
      return { verdict: getClientGoneDetection(), lines: bootLines(lines) };
    } finally {
      setClientGoneDetectionForTests("pending");
    }
  });
}

async function waitFor(ok: () => boolean, ms: number, what: string): Promise<void> {
  const deadline = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > deadline) throw new Error(`timeout after ${ms} ms — ${what}`);
    await sleepMs(10);
  }
}

describe("#1209 (2/2) — the boot capability probe (#641 R3a)", () => {
  test("the boot capability probe measures THIS runtime (bun >= 1.4 ⇒ detected)", async () => {
    // Not a test of our code: a runtime pin. The cancellation exists only
    // where the request signal arms pre-write; a suite running on a runtime
    // that lost the property must fail here rather than pass while inert.
    const verdict = await probeClientGoneDetection(2000);
    expect(verdict).toBe("detected");
  }, 20000);

  test("the probe's classification: a round trip that REACHED the handler is read by its own flag, never by absence", () => {
    // Both live branches cannot be produced on one runtime, so the mapping is
    // pinned directly. "undetected" is only ever a MEASURED no — a round trip
    // that never reached the handler is an instrument error and must not be
    // published as "this runtime cannot see departures".
    expect(verdictOf({ detected: true, arrived: true })).toBe("detected");
    expect(verdictOf({ detected: false, arrived: true })).toBe("undetected");
    expect(verdictOf({ detected: false, arrived: false })).toBe("error:no-arrival");
    expect(verdictOf({ detected: true, arrived: false })).toBe("error:no-arrival");
  });

  test("the kill switch publishes `disabled` and launches no probe", () => {
    let launched = 0;
    try {
      startClientGoneDetectionProbe(
        { ...process.env, CLAUDISH_CLIENT_GONE_PROBE: "0" },
        async () => {
          launched += 1;
          return "detected";
        }
      );
      // Synchronous by construction: the disabled branch returns before any
      // socket exists. The count reads "launched no probe" directly.
      expect(getClientGoneDetection()).toBe("disabled");
      expect(launched).toBe(0);
    } finally {
      setClientGoneDetectionForTests("pending");
    }
  });

  test("a round trip given NO time to observe the departure is published `undetected` — the probe end to end, a measured no", async () => {
    // timeoutMs 0: the handler's own timer reports "not seen" before the client
    // ever leaves (50 ms later). This is the ONLY way to produce the verdict on
    // a runtime that does detect — so the branch is pinned here rather than
    // trusted.
    expect(await probeClientGoneDetection(0)).toBe("undetected");
  }, 20000);

  test("a runtime that detects says nothing at boot — the boot line is reserved for a missing capability", async () => {
    // The fleet's verification is one grep per container: a line on every boot
    // of a healthy runtime would bury the one that matters. This one runs the
    // REAL probe; it holds only where the runtime detects.
    const real = await bootOn(probeClientGoneDetection);
    expect(real.verdict).toBe("detected");
    expect(real.lines).toHaveLength(0);
  }, 20000);

  test("`/health` publishes `clientGoneDetect`: the verdict the boot probe measured, on this runtime", async () => {
    // Holds on a runtime that answers "undetected" and on one that answers
    // "detected". What it pins is the PUBLICATION: the field is there, it
    // settles off "pending", and it says what the probe measured.
    let proxy: ProxyServer | undefined;
    try {
      setClientGoneDetectionForTests("pending");
      const measured = await probeClientGoneDetection(2000);
      setClientGoneDetectionForTests("pending");
      proxy = await createProxyServer(0, undefined, undefined, false, undefined, undefined, {
        quiet: true,
      });
      let field: string | undefined;
      const settleUntil = Date.now() + 8000;
      while (field !== "detected" && field !== "undetected" && Date.now() < settleUntil) {
        const res = await fetch(`http://127.0.0.1:${proxy.port}/health`);
        field = ((await res.json()) as { clientGoneDetect?: string }).clientGoneDetect;
        if (field !== "detected" && field !== "undetected") await sleepMs(100);
      }
      expect(["detected", "undetected"]).toContain(field!);
      expect(field).toBe(measured);
    } finally {
      setClientGoneDetectionForTests("pending");
      await proxy?.shutdown();
    }
  }, 30000);

  test("the probe listens through Bun.serve, never @hono/node-server (#641 R3a)", async () => {
    // Main's probe uses @hono/node-server, whose serve() swaps the global
    // Request/Response: on the v14 stack the proxy then answers "Welcome to
    // Bun!" to everything (measured, bun 1.3.13 win32). The probe must measure
    // the adapter the proxy serves on, and touch no globals doing it.
    const src = await Bun.file(new URL("./fork/client-gone-detect.ts", import.meta.url)).text();
    expect(src).not.toContain('from "@hono/node-server"'); // the import, not the comments
    expect(src).toContain("Bun.serve({");
    const realResponse = globalThis.Response;
    const realRequest = globalThis.Request;
    let swapped: boolean;
    try {
      await probeClientGoneDetection(200);
    } finally {
      // Put them back even when the probe throws: were an adapter to swap them,
      // every later test in the file would answer for it.
      swapped = globalThis.Response !== realResponse || globalThis.Request !== realRequest;
      globalThis.Response = realResponse;
      globalThis.Request = realRequest;
    }
    expect(swapped).toBe(false);
  }, 20000);

  // The boot LINE, on every verdict (#641 R3a follow-up). Of the mutants the
  // coordinator ran on #1335, one stayed green: the line never printed. Only
  // its ABSENCE was pinned above — and a detecting runtime cannot show the
  // other side. So the three branches are forced through `bootOn`.

  test("the boot line is printed for `undetected`, naming the runtime and the inert cancellation", async () => {
    const boot = await bootOn(async () => "undetected");
    expect(boot.verdict).toBe("undetected");
    expect(boot.lines).toHaveLength(1);
    expect(boot.lines[0]).toContain("[ClientGone] runtime capability undetected");
    expect(boot.lines[0]).toContain("bun < 1.4");
    expect(boot.lines[0]).toContain("bun >= 1.4");
    expect(boot.lines[0]).toContain("INERT");
  }, 20000);

  test("the boot line is printed for an unmeasured verdict, and says it is unmeasured", async () => {
    const boot = await bootOn(async () => "error:listen");
    expect(boot.verdict).toBe("error:listen");
    expect(boot.lines).toHaveLength(1);
    expect(boot.lines[0]).toContain("[ClientGone] runtime capability error:listen");
    expect(boot.lines[0]).toContain("unmeasured");
  }, 20000);

  test("the boot line is not printed for `detected`, wherever that verdict comes from", async () => {
    const boot = await bootOn(async () => "detected");
    expect(boot.verdict).toBe("detected");
    expect(boot.lines).toHaveLength(0);
  }, 20000);
});
