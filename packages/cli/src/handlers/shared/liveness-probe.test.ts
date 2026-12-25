/**
 * #1239 leaf, `replatform/v15` port (with #1505 → #1535): the probe marker and
 * its predicate.
 *
 * The predicate is the hub's ONLY reading of `x-claudish-probe` on this base,
 * and it decides who forgoes the LAST-step cap's wait (C7 of
 * `proxy-server-last-step-cap-route.test.ts` pins that consequence through the
 * real cascade loop). What this file pins is the predicate's own contract, the
 * same narrowness the #1213 marker has (`upstream-error-marker.test.ts`): the
 * exact value, and nothing else.
 *
 * Mutation proof (bun 1.4.2, win32; 3 mutants, 3 killed):
 *  - `=== PROBE_MARKER` widened to a truthiness check (`!= null`) => the
 *    empty-header and the foreign-value rows go red;
 *  - the comparison made whitespace-tolerant (`?.trim() === PROBE_MARKER`) => the
 *    foreign-value row goes red, on its `" 1"` and `"1 "` spellings;
 *  - the header name read with a trailing blank (`PROBE_HEADER + " "`) => every
 *    "is a probe" row goes red.
 * Measured NOT a mutant: lower-casing the VALUE changes nothing here (6 pass /
 * 0 fail under it) — a digit marker has no case, so `"ONE"` is a foreign VALUE,
 * killed by the first two, never by a case comparison.
 */
import { describe, expect, it } from "bun:test";
import type { Context } from "hono";
import { PROBE_HEADER, PROBE_MARKER, isLivenessProbe } from "./liveness-probe.js";

/** The smallest `Context` the predicate can read: one inbound header map. */
function ctxWith(headers: Record<string, string>): Context {
  const lower = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  return { req: { header: (name: string) => lower.get(name.toLowerCase()) } } as unknown as Context;
}

describe("#1239 — the probe marker", () => {
  it("is the exact wire spelling main's watchdog and relay send", () => {
    expect(PROBE_HEADER).toBe("x-claudish-probe");
    expect(PROBE_MARKER).toBe("1");
  });
});

describe("#1239 — isLivenessProbe: the exact value, and nothing else", () => {
  it("is a probe only when the header carries the exact marker", () => {
    expect(isLivenessProbe(ctxWith({ "x-claudish-probe": "1" }))).toBe(true);
  });

  it("reads the header name case-insensitively, as HTTP requires", () => {
    expect(isLivenessProbe(ctxWith({ "X-Claudish-Probe": "1" }))).toBe(true);
  });

  it("is not a probe when the header is absent", () => {
    expect(isLivenessProbe(ctxWith({}))).toBe(false);
    // Compose injects a listed name as at least "" (#310): empty is not a probe.
    expect(isLivenessProbe(ctxWith({ "x-claudish-probe": "" }))).toBe(false);
  });

  it("leaves a foreign value inert — never a second accepted spelling", () => {
    for (const v of ["0", "true", "yes", "2", " 1", "1 ", "ONE"]) {
      expect(isLivenessProbe(ctxWith({ "x-claudish-probe": v }))).toBe(false);
    }
  });

  it("does not read a look-alike header", () => {
    expect(isLivenessProbe(ctxWith({ "x-claudish-probes": "1" }))).toBe(false);
    expect(isLivenessProbe(ctxWith({ "x-claudish-probe-id": "1" }))).toBe(false);
    // Another proxy-own header carrying the marker value is not a name.
    expect(isLivenessProbe(ctxWith({ "x-claudish-upstream-error": "1" }))).toBe(false);
  });
});
