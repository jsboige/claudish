/**
 * #1876 — the Anthropic usage watcher: parser, thresholds, refusal naming.
 *
 * The parser's first fixture is the REAL recording (AC 1): the response of
 * 2026-12-22T19:37:23Z, which carries the 7 d window and no 5 h one. Everything
 * built on a synthetic set says so in the test's name — in particular no real
 * 429 has been recorded, so "a refusal names its window" is pinned against the
 * client's claim semantics, not against a captured refusal.
 *
 * Mutations this file must kill (the pass is run on the branch):
 *   - read `7d-utilization` into the 5 h field (AC 7) => the AC 7 block;
 *   - absent window written as 0 (AC 3) => the recording tests;
 *   - per-field keep dropped (AC 3) => "unreadable keeps the previous value";
 *   - a kept field re-stamped with the new time (AC 3) => the read-time tests;
 *   - threshold ladder off by one (AC 4) => the crossing tests;
 *   - `refusingWindow` mapping removed (AC 4) => the refusal tests;
 *   - refusal keyed on the `status` word instead of the HTTP status => the
 *     "200 with status rejected is not a refusal" test;
 *   - digest removed / credential used as the key (AC 2) => the digest tests;
 *   - try/catch removed (AC 5) => the throwing-reader and throwing-sink tests.
 */

import { beforeEach, describe, expect, test } from "bun:test";
import {
  ANTHROPIC_USAGE_BOTH_WINDOWS_SYNTHETIC,
  ANTHROPIC_USAGE_RECORDED,
  ANTHROPIC_USAGE_REFUSAL_5H_SYNTHETIC,
  ANTHROPIC_USAGE_REFUSAL_OTHER_CLAIM_SYNTHETIC,
} from "../../test-support/anthropic-usage-fixtures.js";
import {
  ANTHROPIC_USAGE_PREFIX,
  type AnthropicUsageCredentialHealth,
  anthropicUsageCredentialDigest,
  anthropicUsageCredentialKeysForTests,
  anthropicUsageHealth,
  nativeRefusalFields,
  observeAnthropicUsage,
  parseAnthropicUsageHeaders,
  recordAnthropicUsage,
  refusalResetAt,
  refusingWindow,
  resetAnthropicUsageWatchForTests,
  thresholdRung,
  usedPercent,
} from "./anthropic-usage-watch.js";

const DIGEST = "test-credential-digest";
const OK = 200;
const REFUSED = 429;

/** A reader from a plain map, like the wire gives it. */
function reader(headers: Record<string, string>): { get(name: string): string | null } {
  return { get: (name) => headers[name] ?? null };
}

/** The watcher with a captured sink and a clock the test moves. */
function captured(startMs = 1_000_000) {
  const lines: string[] = [];
  const clock = { now: startMs };
  resetAnthropicUsageWatchForTests({ emit: (l) => lines.push(l), nowMs: () => clock.now });
  return { lines, clock };
}

function first(): AnthropicUsageCredentialHealth {
  const credentials = anthropicUsageHealth().credentials;
  expect(credentials).toHaveLength(1);
  return credentials[0];
}

beforeEach(() => {
  resetAnthropicUsageWatchForTests();
});

describe("#1876 AC 1 — the parser on the real recording", () => {
  test("the recorded response: 7 d window, status, claim, reset — and NO 5 h window", () => {
    const r = parseAnthropicUsageHeaders(reader(ANTHROPIC_USAGE_RECORDED));
    expect(r).not.toBeNull();
    expect(r!.windows["7d"]).toEqual({ utilization: 0.37, resetAt: 1798160400, status: "allowed" });
    expect(r!.windows["5h"]).toBeUndefined(); // absent is not 0
    expect(r!.status).toBe("allowed");
    expect(r!.resetAt).toBe(1798160400);
    expect(r!.representativeClaim).toBe("seven_day");
  });

  test("the recording's epochs date real instants; the synthetic sets keep their stated ones", () => {
    // The recording's weekly reset.
    expect(new Date(1798160400 * 1000).toISOString()).toBe("2026-12-25T01:00:00.000Z");
    // The synthetic refusal's: inside the 22/12 05:52 -> 08:57Z episode.
    expect(new Date(1797926400 * 1000).toISOString()).toBe("2026-12-22T08:00:00.000Z");
    // The synthetic 5 h window's: under five hours after the recording.
    expect(new Date(1797982800 * 1000).toISOString()).toBe("2026-12-22T23:40:00.000Z");
    expect(ANTHROPIC_USAGE_REFUSAL_5H_SYNTHETIC["anthropic-ratelimit-unified-reset"]).toBe(
      "1797926400"
    );
    expect(ANTHROPIC_USAGE_BOTH_WINDOWS_SYNTHETIC["anthropic-ratelimit-unified-5h-reset"]).toBe(
      "1797982800"
    );
  });

  test("an empty header set says nothing — the caller changes nothing", () => {
    expect(parseAnthropicUsageHeaders(reader({}))).toBeNull();
    expect(parseAnthropicUsageHeaders(reader({ "content-type": "text/event-stream" }))).toBeNull();
  });

  test("a reader that throws is a response without usage (AC 5)", () => {
    const throwing = {
      get: () => {
        throw new Error("boom");
      },
    };
    expect(parseAnthropicUsageHeaders(throwing)).toBeNull();
  });

  test("an unparsable number is not a 0; a 0 reset is 'no reset', not the epoch", () => {
    const r = parseAnthropicUsageHeaders(
      reader({
        // Unparsable values on BOTH fields: the wire describes no 7 d window
        // at all, so the window is absent — not a window full of zeros.
        "anthropic-ratelimit-unified-7d-utilization": "",
        "anthropic-ratelimit-unified-7d-reset": "0",
        "anthropic-ratelimit-unified-5h-utilization": "not-a-number",
        "anthropic-ratelimit-unified-5h-reset": "1797982800",
        "anthropic-ratelimit-unified-reset": "-5",
      })
    );
    expect(r!.windows["7d"]).toBeUndefined();
    expect(r!.windows["5h"]).toEqual({ utilization: null, resetAt: 1797982800, status: null });
    expect(r!.resetAt).toBeNull();
  });

  test("a window that says only an unparsable utilization still exists, with a null value", () => {
    const r = parseAnthropicUsageHeaders(
      reader({
        "anthropic-ratelimit-unified-7d-utilization": "",
        "anthropic-ratelimit-unified-7d-reset": "1798160400",
        "anthropic-ratelimit-unified-7d-status": "allowed",
      })
    );
    expect(r!.windows["7d"]).toEqual({ utilization: null, resetAt: 1798160400, status: "allowed" });
  });

  test("a per-window status that is not a word does not make a window appear", () => {
    const onlyThat = parseAnthropicUsageHeaders(
      reader({ "anthropic-ratelimit-unified-5h-status": '{"rejected":true}' })
    );
    // That single header is nothing readable at all: the whole reading is null.
    expect(onlyThat).toBeNull();
    const withAnother = parseAnthropicUsageHeaders(
      reader({
        "anthropic-ratelimit-unified-5h-status": '{"rejected":true}',
        "anthropic-ratelimit-unified-7d-reset": "1798160400",
      })
    );
    expect(withAnother!.windows["5h"]).toBeUndefined();
  });
});

describe("#1876 AC 7 — the two windows cannot be swapped", () => {
  test("SYNTHETIC both-window set: each window reads its OWN utilization and reset", () => {
    const r = parseAnthropicUsageHeaders(reader(ANTHROPIC_USAGE_BOTH_WINDOWS_SYNTHETIC));
    expect(r!.windows["5h"]).toEqual({ utilization: 0.5, resetAt: 1797982800, status: null });
    expect(r!.windows["7d"]).toEqual({ utilization: 0.37, resetAt: 1798160400, status: "allowed" });
    // Reading the 7 d value into the 5 h field would give 0.37 here.
    expect(r!.windows["5h"]!.utilization).toBe(0.5);
    expect(r!.windows["5h"]!.utilization).not.toBe(r!.windows["7d"]!.utilization);
  });

  test("/health carries each window under its own name, fractions unchanged", () => {
    captured();
    recordAnthropicUsage(reader(ANTHROPIC_USAGE_BOTH_WINDOWS_SYNTHETIC), DIGEST, OK);
    const c = first();
    expect(c.windows["5h"]).toEqual({ utilization: 0.5, resetAt: 1797982800 });
    expect(c.windows["7d"]).toEqual({ utilization: 0.37, resetAt: 1798160400 });
    expect(c.representativeClaim).toBe("seven_day");
  });
});

describe("#1876 AC 3 — a missing or unreadable header never publishes 0", () => {
  test("the recorded response alone: the 5 h window is absent from /health, not 0", () => {
    captured();
    recordAnthropicUsage(reader(ANTHROPIC_USAGE_RECORDED), DIGEST, OK);
    const c = first();
    expect(c.windows).toEqual({ "7d": { utilization: 0.37, resetAt: 1798160400 } });
    // The invariant literally: no zero is published for a window the wire
    // never described. (The 7 d reset legitimately ends in 400, so no
    // substring check can carry this pin.)
    expect(c.windows["5h"]).toBeUndefined();
    expect(c.readAtMs.windows["5h"]).toBeUndefined();
    for (const w of Object.values(c.windows)) {
      expect(w.utilization).toBeGreaterThan(0);
      expect(w.resetAt).toBeGreaterThan(0);
    }
    expect(Object.values(c.windows)).toHaveLength(1);
  });

  test("a response without the 5 h window keeps the previous 5 h reading AND its read time", () => {
    const { clock } = captured(1_000_000);
    recordAnthropicUsage(reader(ANTHROPIC_USAGE_BOTH_WINDOWS_SYNTHETIC), DIGEST, OK);
    const before = first();
    clock.now = 2_000_000;
    recordAnthropicUsage(reader(ANTHROPIC_USAGE_RECORDED), DIGEST, OK); // 7 d only
    const after = first();
    expect(after.windows["5h"]).toEqual(before.windows["5h"]);
    expect(after.windows["5h"]!.utilization).toBe(0.5); // not 0
    expect(after.windows["7d"]!.utilization).toBe(0.37);
    // The kept gauge keeps ITS time; the 7 d one was read again.
    expect(after.readAtMs.windows["5h"]).toEqual({ utilization: 1_000_000, resetAt: 1_000_000 });
    expect(after.readAtMs.windows["7d"]).toEqual({ utilization: 2_000_000, resetAt: 2_000_000 });
  });

  test("an unparsable utilization keeps the previous value and its time; the reset still updates", () => {
    const { clock } = captured(1_000_000);
    recordAnthropicUsage(reader(ANTHROPIC_USAGE_BOTH_WINDOWS_SYNTHETIC), DIGEST, OK);
    clock.now = 3_000_000;
    recordAnthropicUsage(
      reader({
        "anthropic-ratelimit-unified-5h-utilization": "garbage",
        "anthropic-ratelimit-unified-5h-reset": "1798000000",
      }),
      DIGEST,
      OK
    );
    const c = first();
    expect(c.windows["5h"]).toEqual({ utilization: 0.5, resetAt: 1798000000 });
    expect(c.readAtMs.windows["5h"]).toEqual({ utilization: 1_000_000, resetAt: 3_000_000 });
    // The 7 d window was absent from that response: untouched, not dropped.
    expect(c.windows["7d"]).toEqual({ utilization: 0.37, resetAt: 1798160400 });
  });

  test("a first response with only a status creates the credential but no invented window", () => {
    captured(5_000_000);
    recordAnthropicUsage(reader({ "anthropic-ratelimit-unified-status": "allowed" }), DIGEST, OK);
    const c = first();
    expect(c.windows).toEqual({});
    expect(c.status).toBe("allowed");
    expect(c.readAtMs).toEqual({ windows: {}, status: 5_000_000 });
    expect(c).not.toHaveProperty("resetAt");
    expect(c).not.toHaveProperty("representativeClaim");
  });

  test("a window read for its reset only is not published before its utilization is", () => {
    captured();
    recordAnthropicUsage(
      reader({ "anthropic-ratelimit-unified-5h-reset": "1797982800" }),
      DIGEST,
      OK
    );
    expect(first().windows).toEqual({});
  });

  test("a window read for its utilization only is not published before its reset is", () => {
    captured();
    recordAnthropicUsage(
      reader({ "anthropic-ratelimit-unified-5h-utilization": "0.5" }),
      DIGEST,
      OK
    );
    expect(first().windows).toEqual({});
    expect(first().readAtMs.windows).toEqual({});
  });

  test("a response with a utilization but no reset keeps the previous reset AND its time", () => {
    const { clock } = captured(1_000_000);
    recordAnthropicUsage(reader(ANTHROPIC_USAGE_BOTH_WINDOWS_SYNTHETIC), DIGEST, OK);
    clock.now = 4_000_000;
    recordAnthropicUsage(
      reader({ "anthropic-ratelimit-unified-5h-utilization": "0.55" }),
      DIGEST,
      OK
    );
    const c = first();
    expect(c.windows["5h"]).toEqual({ utilization: 0.55, resetAt: 1797982800 });
    expect(c.readAtMs.windows["5h"]).toEqual({ utilization: 4_000_000, resetAt: 1_000_000 });
  });

  test("a response without the top-level status keeps the previous status AND its time", () => {
    const { clock } = captured(1_000_000);
    recordAnthropicUsage(reader(ANTHROPIC_USAGE_RECORDED), DIGEST, OK); // status: allowed
    clock.now = 5_000_000;
    recordAnthropicUsage(
      reader({ "anthropic-ratelimit-unified-5h-utilization": "0.1" }),
      DIGEST,
      OK
    );
    const c = first();
    expect(c.status).toBe("allowed");
    expect(c.readAtMs.status).toBe(1_000_000);
  });

  test("a status read again is stamped with the new read time", () => {
    const { clock } = captured(1_000_000);
    recordAnthropicUsage(reader(ANTHROPIC_USAGE_RECORDED), DIGEST, OK);
    expect(first().readAtMs.status).toBe(1_000_000);
    clock.now = 6_000_000;
    recordAnthropicUsage(reader(ANTHROPIC_USAGE_RECORDED), DIGEST, OK);
    expect(first().readAtMs.status).toBe(6_000_000);
  });

  test("an empty response changes nothing at all — not even a read time", () => {
    const { clock } = captured(1_000_000);
    recordAnthropicUsage(reader(ANTHROPIC_USAGE_RECORDED), DIGEST, OK);
    const before = first();
    clock.now = 9_999_999;
    recordAnthropicUsage(reader({}), DIGEST, OK);
    expect(anthropicUsageHealth().credentials[0]).toEqual(before);
  });
});

describe("#1876 AC 4 — one line per threshold crossing, one per refusal", () => {
  test("crossing 50, 80, 95 in one jump writes three lines, in order", () => {
    const { lines } = captured();
    recordAnthropicUsage(
      reader({ "anthropic-ratelimit-unified-5h-utilization": "0.97" }),
      DIGEST,
      OK
    );
    expect(lines).toEqual([
      `${ANTHROPIC_USAGE_PREFIX} window=5h slot=1 crossed=50% used=97% reset=unknown`,
      `${ANTHROPIC_USAGE_PREFIX} window=5h slot=1 crossed=80% used=97% reset=unknown`,
      `${ANTHROPIC_USAGE_PREFIX} window=5h slot=1 crossed=95% used=97% reset=unknown`,
    ]);
  });

  test("a quiet first reading writes nothing; a move inside a rung writes nothing; the next rung writes one", () => {
    const { lines } = captured();
    recordAnthropicUsage(
      reader({ "anthropic-ratelimit-unified-7d-utilization": "0.37" }),
      DIGEST,
      OK
    );
    recordAnthropicUsage(
      reader({ "anthropic-ratelimit-unified-7d-utilization": "0.49" }),
      DIGEST,
      OK
    );
    expect(lines).toEqual([]);
    recordAnthropicUsage(
      reader({ "anthropic-ratelimit-unified-7d-utilization": "0.51" }),
      DIGEST,
      OK
    );
    expect(lines).toEqual([
      `${ANTHROPIC_USAGE_PREFIX} window=7d slot=1 crossed=50% used=51% reset=unknown`,
    ]);
  });

  test("the edges are inclusive: 0.50, 0.80, 0.95 each owe their line", () => {
    const { lines } = captured();
    for (const value of ["0.5", "0.8", "0.95"]) {
      recordAnthropicUsage(
        reader({ "anthropic-ratelimit-unified-7d-utilization": value }),
        DIGEST,
        OK
      );
    }
    expect(lines.map((l) => l.match(/crossed=\d+%/)![0])).toEqual([
      "crossed=50%",
      "crossed=80%",
      "crossed=95%",
    ]);
  });

  test("a window that resets rearms the ladder: the drop is silent, the next crossing is announced", () => {
    const { lines } = captured();
    recordAnthropicUsage(
      reader({ "anthropic-ratelimit-unified-5h-utilization": "0.97" }),
      DIGEST,
      OK
    );
    expect(lines).toHaveLength(3);
    recordAnthropicUsage(
      reader({ "anthropic-ratelimit-unified-5h-utilization": "0.02" }),
      DIGEST,
      OK
    );
    expect(lines).toHaveLength(3);
    recordAnthropicUsage(
      reader({ "anthropic-ratelimit-unified-5h-utilization": "0.6" }),
      DIGEST,
      OK
    );
    expect(lines).toHaveLength(4);
    expect(lines[3]).toContain("crossed=50%");
  });

  test("the rung ladder itself, and the percent conversion", () => {
    expect([49, 50, 79, 80, 94, 95, 100, 137].map(thresholdRung)).toEqual([
      0, 50, 50, 80, 80, 95, 95, 95,
    ]);
    expect(usedPercent(0.37)).toBe(37);
    expect(usedPercent(1)).toBe(100);
    expect(usedPercent(1.37)).toBe(137); // never clamped
  });

  test("the percent is rounded to the nearest integer, never truncated", () => {
    expect(usedPercent(0.375)).toBe(38); // 37.5 -> 38, not 37
    expect(usedPercent(0.999)).toBe(100); // 99.9 -> 100, not 99
    const { lines } = captured();
    recordAnthropicUsage(
      reader({ "anthropic-ratelimit-unified-5h-utilization": "0.999" }),
      DIGEST,
      OK
    );
    expect(lines.map((l) => l.match(/used=\d+%/)![0])).toEqual([
      "used=100%",
      "used=100%",
      "used=100%",
    ]);
  });

  test("a 429 names the window its claim names, with the announced reset (SYNTHETIC refusal)", () => {
    const { lines } = captured();
    recordAnthropicUsage(reader(ANTHROPIC_USAGE_REFUSAL_5H_SYNTHETIC), DIGEST, REFUSED);
    const refusals = lines.filter((l) => l.includes(" refused "));
    expect(refusals).toEqual([
      `${ANTHROPIC_USAGE_PREFIX} refused slot=1 window=5h reset=2026-12-22T08:00:00.000Z used=100%`,
    ]);
    // The threshold ladder still fired for the 5 h window's own reading.
    expect(lines.filter((l) => l.includes("crossed="))).toHaveLength(3);
  });

  test("a 429 whose claim is a window without a gauge is named verbatim (SYNTHETIC refusal)", () => {
    const { lines } = captured();
    recordAnthropicUsage(reader(ANTHROPIC_USAGE_REFUSAL_OTHER_CLAIM_SYNTHETIC), DIGEST, REFUSED);
    expect(lines).toEqual([
      `${ANTHROPIC_USAGE_PREFIX} refused slot=1 window=claim:seven_day_opus reset=2026-12-25T01:00:00.000Z`,
    ]);
  });

  test("a 429 whose claim is seven_day names the 7 d window, with the 7 d reset", () => {
    const headers = {
      "anthropic-ratelimit-unified-representative-claim": "seven_day",
      "anthropic-ratelimit-unified-status": "rejected",
      "anthropic-ratelimit-unified-reset": "1798160400",
      "anthropic-ratelimit-unified-7d-utilization": "1",
      "anthropic-ratelimit-unified-7d-reset": "1798160400",
    };
    const reading = parseAnthropicUsageHeaders(reader(headers))!;
    expect(refusingWindow(reading)).toEqual({ window: "7d", claim: "seven_day" });
    const { lines } = captured();
    recordAnthropicUsage(reader(headers), DIGEST, REFUSED);
    const refusals = lines.filter((l) => l.includes(" refused "));
    expect(refusals).toEqual([
      `${ANTHROPIC_USAGE_PREFIX} refused slot=1 window=7d reset=2026-12-25T01:00:00.000Z used=100%`,
    ]);
  });

  test("a 429 without any claim names nothing: window=unknown, never a guess", () => {
    const { lines } = captured();
    recordAnthropicUsage(
      reader({ "anthropic-ratelimit-unified-status": "rejected" }),
      DIGEST,
      REFUSED
    );
    expect(lines).toEqual([
      `${ANTHROPIC_USAGE_PREFIX} refused slot=1 window=unknown reset=unknown`,
    ]);
  });

  test("a 429 that says nothing at all still owes its line — and creates no state", () => {
    const { lines } = captured();
    recordAnthropicUsage(reader({}), DIGEST, REFUSED);
    expect(lines).toEqual([
      `${ANTHROPIC_USAGE_PREFIX} refused slot=none window=unknown reset=unknown`,
    ]);
    expect(anthropicUsageHealth()).toEqual({ credentials: [] });
  });

  test("a refusal line is owed on EVERY 429 — no dedup across the blind probes of a wall", () => {
    const { lines } = captured();
    for (let i = 0; i < 5; i++) {
      recordAnthropicUsage(reader(ANTHROPIC_USAGE_REFUSAL_5H_SYNTHETIC), DIGEST, REFUSED);
    }
    expect(lines.filter((l) => l.includes(" refused "))).toHaveLength(5);
  });

  test("a 200 whose status word is `rejected` is NOT a refusal: paid overage served it", () => {
    const { lines } = captured();
    recordAnthropicUsage(
      reader({
        "anthropic-ratelimit-unified-status": "rejected",
        "anthropic-ratelimit-unified-overage-status": "allowed",
        "anthropic-ratelimit-unified-representative-claim": "seven_day",
        "anthropic-ratelimit-unified-reset": "1798160400",
      }),
      DIGEST,
      OK
    );
    expect(lines).toEqual([]);
    expect(first().status).toBe("rejected"); // the last status is still published, verbatim
  });

  test("the refusal naming rules on their own: claim first, per-window status next", () => {
    const fiveHour = parseAnthropicUsageHeaders(reader(ANTHROPIC_USAGE_REFUSAL_5H_SYNTHETIC))!;
    expect(refusingWindow(fiveHour)).toEqual({ window: "5h", claim: "five_hour" });
    expect(refusalResetAt(fiveHour)).toBe(1797926400);
    // No claim: a per-window `rejected` status names that window.
    const byStatus = parseAnthropicUsageHeaders(
      reader({
        "anthropic-ratelimit-unified-7d-status": "rejected",
        "anthropic-ratelimit-unified-7d-reset": "1798160400",
        "anthropic-ratelimit-unified-status": "rejected",
      })
    )!;
    expect(refusingWindow(byStatus)).toEqual({ window: "7d", claim: null });
    expect(refusalResetAt(byStatus)).toBe(1798160400);
  });
});

describe("#1876 — the two functions the native handler calls", () => {
  test("observeAnthropicUsage keys the gauges by a digest of the credential that left", () => {
    captured();
    const credential = "Bearer sk-ant-oat01-fake-credential-for-the-handler-pin";
    observeAnthropicUsage(
      reader(ANTHROPIC_USAGE_RECORDED),
      { authorization: credential, "x-api-key": undefined },
      OK
    );
    expect(anthropicUsageCredentialKeysForTests()).toEqual([
      anthropicUsageCredentialDigest(credential),
    ]);
    expect(first().windows["7d"]!.utilization).toBe(0.37);
  });

  test("the same credential on another header shape is another bucket; another login another one", () => {
    captured();
    const token = "sk-ant-api03-fake-credential-for-the-handler-pin";
    observeAnthropicUsage(
      reader(ANTHROPIC_USAGE_RECORDED),
      { authorization: `Bearer ${token}` },
      OK
    );
    observeAnthropicUsage(reader(ANTHROPIC_USAGE_RECORDED), { "x-api-key": token }, OK);
    observeAnthropicUsage(
      reader(ANTHROPIC_USAGE_RECORDED),
      { authorization: "Bearer sk-ant-oat01-fake-another-login" },
      OK
    );
    expect(anthropicUsageHealth().credentials.map((c) => c.slot)).toEqual([1, 2, 3]);
  });

  test("a request without a credential is not observed: no anonymous bucket", () => {
    const { lines } = captured();
    observeAnthropicUsage(reader(ANTHROPIC_USAGE_RECORDED), {}, REFUSED);
    observeAnthropicUsage(
      reader(ANTHROPIC_USAGE_RECORDED),
      { authorization: undefined, "x-api-key": undefined },
      OK
    );
    expect(anthropicUsageHealth()).toEqual({ credentials: [] });
    expect(lines).toEqual([]);
  });

  test("observeAnthropicUsage never throws, whatever its reader does (AC 5)", () => {
    captured();
    recordAnthropicUsage(reader(ANTHROPIC_USAGE_RECORDED), DIGEST, OK);
    const before = anthropicUsageHealth();
    const throwing = {
      get: () => {
        throw new Error("boom");
      },
    };
    expect(() => observeAnthropicUsage(throwing, { authorization: "Bearer x" }, OK)).not.toThrow();
    expect(() =>
      // A reader that throws is "nothing on the wire": a 429 still owes its line.
      observeAnthropicUsage(throwing, { authorization: "Bearer x" }, REFUSED)
    ).not.toThrow();
    expect(anthropicUsageHealth()).toEqual(before);
  });

  test("a credential that is not a string is not observed either — never throws", () => {
    captured();
    expect(() =>
      observeAnthropicUsage(
        reader(ANTHROPIC_USAGE_RECORDED),
        { authorization: 42 as unknown as string },
        OK
      )
    ).not.toThrow();
    expect(anthropicUsageHealth()).toEqual({ credentials: [] });
  });

  test("nativeRefusalFields on a reader that returns a non-string: unknown, never a throw", () => {
    const nonString = { get: () => 42 as unknown as string };
    expect(nativeRefusalFields(REFUSED, nonString)).toEqual({
      rateLimitWindow: "unknown",
      rateLimitResetAt: null,
    });
  });

  test("nativeRefusalFields: only a 429 adds the two fields, named as the lines name them", () => {
    expect(nativeRefusalFields(OK, reader(ANTHROPIC_USAGE_REFUSAL_5H_SYNTHETIC))).toEqual({});
    expect(nativeRefusalFields(402, reader(ANTHROPIC_USAGE_REFUSAL_5H_SYNTHETIC))).toEqual({});
    expect(nativeRefusalFields(529, reader({}))).toEqual({});
    expect(nativeRefusalFields(REFUSED, reader(ANTHROPIC_USAGE_REFUSAL_5H_SYNTHETIC))).toEqual({
      rateLimitWindow: "5h",
      rateLimitResetAt: 1797926400,
    });
    expect(
      nativeRefusalFields(REFUSED, reader(ANTHROPIC_USAGE_REFUSAL_OTHER_CLAIM_SYNTHETIC))
    ).toEqual({ rateLimitWindow: "claim:seven_day_opus", rateLimitResetAt: 1798160400 });
    expect(nativeRefusalFields(REFUSED, reader({}))).toEqual({
      rateLimitWindow: "unknown",
      rateLimitResetAt: null,
    });
  });
});

describe("#1876 AC 2 — per credential, keyed by a digest; no secret anywhere", () => {
  test("two credentials get two slots, in first-seen order, with their own gauges", () => {
    captured();
    recordAnthropicUsage(reader(ANTHROPIC_USAGE_BOTH_WINDOWS_SYNTHETIC), "digest-A", OK);
    recordAnthropicUsage(reader(ANTHROPIC_USAGE_RECORDED), "digest-B", OK);
    const h = anthropicUsageHealth();
    expect(h.credentials.map((c) => c.slot)).toEqual([1, 2]);
    expect(h.credentials[0].windows["5h"]!.utilization).toBe(0.5);
    expect(h.credentials[1].windows["5h"]).toBeUndefined();
    expect(h.credentials[1].windows["7d"]!.utilization).toBe(0.37);
  });

  test("the digest is a 16-hex-keyed, stable, and different per credential", () => {
    const fake = "sk-ant-oat01-fake-credential-for-the-digest-pin";
    const d = anthropicUsageCredentialDigest(fake);
    expect(d).toMatch(/^[0-9a-f]{16}$/);
    expect(d).toBe(anthropicUsageCredentialDigest(fake));
    expect(d).not.toBe(anthropicUsageCredentialDigest(`${fake}-other`));
    expect(d).not.toContain("sk-ant");
    expect(d.length).toBeLessThan(fake.length);
  });

  test("no line, no /health field and no state key holds the credential", () => {
    const fake = "sk-ant-oat01-fake-credential-for-the-digest-pin";
    const { lines } = captured();
    observeAnthropicUsage(
      reader(ANTHROPIC_USAGE_REFUSAL_5H_SYNTHETIC),
      { authorization: `Bearer ${fake}` },
      REFUSED
    );
    const d = anthropicUsageCredentialDigest(`Bearer ${fake}`);
    expect(anthropicUsageCredentialKeysForTests()).toEqual([d]);
    expect(lines.length).toBeGreaterThan(0);
    for (const l of lines) {
      expect(l).not.toContain(fake);
      expect(l).not.toContain("sk-ant");
    }
    const serialized = JSON.stringify(anthropicUsageHealth());
    expect(serialized).not.toContain(fake);
    expect(serialized).not.toContain("sk-ant");
    expect(serialized).not.toContain("Bearer");
  });
});

describe("#1876 AC 5 — the observer never fails a request", () => {
  test("a reader that throws inside recordAnthropicUsage changes nothing and throws nothing", () => {
    const { lines } = captured();
    recordAnthropicUsage(reader(ANTHROPIC_USAGE_RECORDED), DIGEST, OK);
    const before = anthropicUsageHealth();
    const throwing = {
      get: () => {
        throw new Error("boom");
      },
    };
    expect(() => recordAnthropicUsage(throwing, DIGEST, OK)).not.toThrow();
    expect(anthropicUsageHealth()).toEqual(before);
    expect(lines).toEqual([]);
  });

  test("a sink that throws does not propagate", () => {
    resetAnthropicUsageWatchForTests({
      emit: () => {
        throw new Error("sink down");
      },
    });
    expect(() =>
      recordAnthropicUsage(
        reader({ "anthropic-ratelimit-unified-5h-utilization": "0.97" }),
        DIGEST,
        OK
      )
    ).not.toThrow();
    expect(() =>
      recordAnthropicUsage(reader(ANTHROPIC_USAGE_REFUSAL_5H_SYNTHETIC), DIGEST, REFUSED)
    ).not.toThrow();
  });
});
