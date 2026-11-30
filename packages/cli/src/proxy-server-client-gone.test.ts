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
 *   - the boot capability probe pins — the probe module is removed (see the
 *     R1 PR body: nothing reads it here, and `CLAUDISH_CLIENT_GONE_PROBE` is
 *     a dead name in the merged compose file).
 */

import { describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { armFailover, resetFailoverForTests } from "./fork/failover.js";
import { FallbackHandler } from "./handlers/fallback-handler.js";
import { CLIENT_GONE_HEADER, isClientGoneResponse } from "./handlers/shared/client-gone.js";
import { applyFailoverNotices } from "./handlers/shared/failover-stream-notice.js";
import {
  preStreamPolicyRetry,
  setPolicyRetryBackoffForTests,
} from "./handlers/shared/stream-parsers/policy-refusal.js";
import type { ModelHandler } from "./handlers/types.js";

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
