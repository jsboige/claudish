/**
 * #1647 — CHARACTERISATION of the end-to-end wait before the first byte.
 *
 * This file states a MEASURED FACT about today's code and pins it so the fact
 * cannot drift unnoticed. It writes NO production behaviour: every source file
 * it names is READ ONLY. A default is read from the source itself — its
 * exported constant, its exported reader, or (where the value is a literal
 * local to a function) the digits of its own text — so a default that changes
 * turns the pin that names it red. Nothing below is retyped from the source
 * except as an EXPECTED value on the left of a `toBe`.
 *
 * THE FACT (the coordinator's TASK `coord-sonnet-deadline-contract-20261211T0025Z`):
 * there is NO monotone end-to-end deadline between a client's request arriving
 * and its first useful byte. The wait is an uncoordinated SUM of per-attempt
 * ladders, each restarted by a fresh attempt, and the one cross-cutting number
 * (the walk budget) is a GATE: it refuses to START new work, it never
 * terminates an in-flight wait. The only monotone deadline in the path is the
 * relay's, and it covers the HEADER phase of a relayed turn.
 *
 * The source states the problem in its own words, in the walk branch of
 * `proxy-server.ts` (#348): a 429/503 overload has already climbed the
 * transport ladder and the patient backoff by the time it reaches the walk —
 * past the relay's header deadline, and leaving little of the client timeout.
 * P2 recomputes that arithmetic from the constants and holds the comment to it.
 *
 * WHAT THIS FILE IS NOT (so a reader never confuses it with #1635, which owns
 * the neighbouring territory):
 *
 *   - #1635 owns the FIFO WITHDRAWAL of a waiter whose client ABANDONED (a
 *     spliced waiter rejects with a marked AbortError and takes no slot). This
 *     file is about the wait of a client that is STILL THERE. #1635 removes a
 *     corpse from the queue; nothing here bounds the living client's own wait.
 *   - It does not design, propose or size a fix, and no neighbour route file is
 *     edited: their pins stay where they are.
 *   - It opens no socket and arms no long timer: every wait below is bounded by
 *     the test's own clock (`test-support/settle-within.ts`).
 *
 * The pins:
 *   P1  inventory        — every bound's default, read from the source.
 *   P2  the sum          — transport ladder + patience, recomputed from the
 *                          source's digits, against the relay deadline.
 *   P3  the patience     — bounded by LADDER HEIGHT (a constant), not by a
 *                          wall clock: unbounded by default.
 *   P4  the walk budget  — a GATE on a per-request clock; it arms no timer.
 *   P5  the relay        — one header deadline, drawn down, never re-armed.
 *   P6  the watchdog     — POST-HEADERS and PER-RESPONSE.
 *   P7  the FIFO         — the nominal's slot wait is unbounded by default.
 *   P8  the #1635 edge   — a departure is a SPLICE, not a deadline.
 *   P9  the two non-waits — a zero-wait refusal, a disarmed slot wait.
 */

import { afterAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  FORWARD_HEADERS_TIMEOUT_MS,
  FORWARD_HEADERS_TIMEOUT_SYNC_MS,
  MAX_FORWARD_HEADERS_TIMEOUT_MS,
  MIN_FORWARD_HEADERS_TIMEOUT_MS,
  effectiveForwardHeadersTimeoutMs,
  resolveForwardHeadersTimeoutMs,
} from "./fork/server/relay.js";
import {
  patientRungsWithin,
  setPatientBackoffTimingsForTests,
} from "./handlers/composed-handler.js";
import {
  ConcurrencyLimiter,
  StepBusyError,
  isClientGoneError,
} from "./handlers/shared/concurrency-limiter.js";
import {
  BIG_REQUEST_TOKENS,
  evaluateEndpointTokenBudget,
  readEndpointBudgetKnobs,
} from "./handlers/shared/endpoint-token-budget.js";
import { firstEventWatchdogWindowMs } from "./handlers/shared/first-event-watchdog.js";
import {
  LAST_CAP_WAIT_MAX_MS,
  LAST_CAP_WAIT_WARN_MS,
  lastCapDisarmed,
  parseLastStepCaps,
  readLastStepCap,
  resetLastStepRateCapForTests,
} from "./handlers/shared/last-step-rate-cap.js";
import {
  STEP_BUSY_WAIT_DEFAULT_MS,
  cascadeStepBusyWaitMs,
  concurrencyPatienceDisabled,
  nominalQueueWaitMs,
  read1302PatienceBoundMs,
  readNominalQueueWaitMs,
  readStepBusyWaitMs,
} from "./handlers/shared/step-skip.js";
import { WALK_BUDGET_DEFAULT_MS } from "./proxy-server.js";
import { settleWithin } from "./test-support/settle-within.js";

// ── Source text ──────────────────────────────────────────────────────────────
//
// The values that are literals local to a function, and the SHAPE of the code
// (where a clock is taken, what a gate compares), have no exported form. They
// are read from the source's own text, never restated here. Line endings are
// normalised so the pins read the same bytes in a CRLF and an LF checkout.

const sources = new Map<string, string>();
function source(rel: string): string {
  let text = sources.get(rel);
  if (text === undefined) {
    text = readFileSync(fileURLToPath(new URL(rel, import.meta.url)), "utf8").replace(
      /\r\n/g,
      "\n"
    );
    sources.set(rel, text);
  }
  return text;
}

/** How many times `needle` occurs — asserted as a count, so a red prints a number, not a file. */
function count(text: string, needle: string): number {
  return text.split(needle).length - 1;
}
/** The text from the first `from` to the first `upto` after it. */
function between(text: string, from: string, upto: string): string {
  const start = text.indexOf(from);
  const end = text.indexOf(upto, start);
  if (start < 0 || end < 0) throw new Error(`block not found: "${from}" … "${upto}"`);
  return text.slice(start, end);
}

// ── The ladders, read from the source ────────────────────────────────────────

/**
 * The transport's 429 ladder: `runWith429Retry` is declared once in each
 * transport, and inside it the retry count, the exponential delay and the cap
 * on a provider's own `Retry-After` are plain literals. Read from the digits
 * of that block. Each retry sleeps the `Retry-After` when it is numeric, and
 * the exponential delay otherwise.
 */
function transportLadder(rel: string): {
  maxRetries: number;
  baseMs: number;
  capMs: number;
  retryAfterCapMs: number;
  jitterMs: number;
} {
  const block = source(rel).slice(source(rel).indexOf("const runWith429Retry"));
  const retries = /const maxRetries = (\d+);/.exec(block);
  const delay = /delayMs = Math\.min\((\d+) \* Math\.pow\(2, attempt\), (\d+)\);/.exec(block);
  const retryAfter = /delayMs = Math\.min\(Number\(retryAfter\) \* 1000, (\d+)\);/.exec(block);
  const jitter = /const jitterMs = Math\.floor\(Math\.random\(\) \* (\d+)\);/.exec(block);
  if (!retries || !delay || !retryAfter) throw new Error(`transport ladder not found in ${rel}`);
  return {
    maxRetries: Number(retries[1]),
    baseMs: Number(delay[1]),
    capMs: Number(delay[2]),
    retryAfterCapMs: Number(retryAfter[1]),
    jitterMs: jitter ? Number(jitter[1]) : 0,
  };
}

/** The ladder's sleeps, one per retry, from its own digits. */
function sleeps(ladder: { maxRetries: number; baseMs: number; capMs: number }): number[] {
  return Array.from({ length: ladder.maxRetries }, (_, attempt) =>
    Math.min(ladder.baseMs * 2 ** attempt, ladder.capMs)
  );
}

type Timings = { maxRetries: number; baseDelayMs: number };

/**
 * The patience ladder's cumulative nominal sleep before the retry that follows
 * `rungs` rungs — read from the source through its own `patientRungsWithin`,
 * handed no timings: it then reads the module's own. A retry is issued when the
 * backoff accumulated before it does not exceed the bound, so the smallest
 * bound that admits `rungs` rungs IS that cumulative sleep. Binary search on a
 * monotone count; nothing of the ladder is retyped here.
 */
function cumulativeBefore(rungs: number, timings?: Timings): number {
  if (rungs <= 0) return 0;
  const height = patientRungsWithin(0, timings);
  if (rungs > height) throw new Error(`the ladder has ${height} rungs, not ${rungs}`);
  let lo = 1;
  let hi = 10_000_000;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (patientRungsWithin(mid, timings) >= rungs) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}

// Two readers take their knob from the real environment; these are saved and
// put back, so the pins leave the process as they found it.
const ENV_KEYS = ["CLAUDISH_RELAY_HEADER_TIMEOUT_MS", "CLAUDISH_FIRST_EVENT_TIMEOUT_MS"] as const;
const savedEnv = new Map<string, string | undefined>();
const savedBefore = (): void => {
  for (const key of ENV_KEYS) {
    savedEnv.set(key, process.env[key]);
    delete process.env[key];
  }
};
const restoredAfter = (): void => {
  for (const key of ENV_KEYS) {
    const value = savedEnv.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
};

const PRODUCTION_CUMULATIVE = [5000, 15000, 35000, 75000, 155000, 305000];

describe("#1647 — the end-to-end wait before the first byte: characterisation", () => {
  savedBefore();
  afterAll(() => {
    setPatientBackoffTimingsForTests(null);
    restoredAfter();
  });

  // ── P1 — the inventory ─────────────────────────────────────────────────────
  test("P1: the inventory — each bound's default, read from the source", () => {
    // The walk budget: a GATE on starting the walk (P4). 0 = off.
    expect(WALK_BUDGET_DEFAULT_MS).toBe(300_000);
    // The relay's header deadline: monotone across the header legs (P5).
    expect(FORWARD_HEADERS_TIMEOUT_MS).toBe(360_000);
    // The first-useful-event watchdog: POST-HEADERS (P6). Its constant is not
    // exported; its reader is, and with no knob set it answers the default.
    expect(firstEventWatchdogWindowMs()).toBe(300_000);
    // The #431 busy wait: a CASCADE STEP's slot wait (P7). 0 = off.
    expect(STEP_BUSY_WAIT_DEFAULT_MS).toBe(2_000);
    expect(readStepBusyWaitMs({})).toBe(2_000);

    // Defaults that are bounds OFF: each reads 0 — "no bound" — when unset,
    // empty, invalid or `0`. Never a silent wall.
    expect(read1302PatienceBoundMs({})).toBe(0);
    expect(read1302PatienceBoundMs({ CLAUDISH_FAILOVER_1302_PATIENCE_MS: "" })).toBe(0);
    expect(read1302PatienceBoundMs({ CLAUDISH_FAILOVER_1302_PATIENCE_MS: "0" })).toBe(0);
    expect(read1302PatienceBoundMs({ CLAUDISH_FAILOVER_1302_PATIENCE_MS: "155000" })).toBe(155_000);
    expect(concurrencyPatienceDisabled({})).toBe(false);
    expect(readNominalQueueWaitMs({})).toBe(0);
    expect(readNominalQueueWaitMs({ CLAUDISH_NOMINAL_QUEUE_WAIT_MS: "" })).toBe(0);
    expect(readNominalQueueWaitMs({ CLAUDISH_NOMINAL_QUEUE_WAIT_MS: "330s" })).toBe(0);
    expect(readNominalQueueWaitMs({ CLAUDISH_NOMINAL_QUEUE_WAIT_MS: "330000" })).toBe(330_000);

    // The patience ladder's height and base, through the module's own timings.
    expect(patientRungsWithin(0)).toBe(6);
    expect(cumulativeBefore(1)).toBe(5_000);

    // Both transports declare the same 429 ladder (the anthropic-compat one
    // adds jitter; the digits of the ladder itself are identical), and the
    // same cap on a provider's own `Retry-After`.
    const openai = transportLadder("./providers/transport/openai.ts");
    const compat = transportLadder("./providers/transport/anthropic-compat.ts");
    expect(openai).toEqual({
      maxRetries: 5,
      baseMs: 2000,
      capMs: 30_000,
      retryAfterCapMs: 30_000,
      jitterMs: 0,
    });
    expect(compat).toEqual({
      maxRetries: 5,
      baseMs: 2000,
      capMs: 30_000,
      retryAfterCapMs: 30_000,
      jitterMs: 1000,
    });

    // The figure the source calls the client's timeout is written twice, in
    // two modules that do not import each other: the relay's legal maximum and
    // the last-step cap's clamp.
    expect(MAX_FORWARD_HEADERS_TIMEOUT_MS).toBe(600_000);
    expect(LAST_CAP_WAIT_MAX_MS).toBe(600_000);
    expect(LAST_CAP_WAIT_WARN_MS).toBe(300_000);
  });

  // ── P2 — the sum is not coordinated ────────────────────────────────────────
  test("P2: the sum — transport ladder + patience is past the relay's header deadline", () => {
    // The transport ladder, from its own digits: 2, 4, 8, 16, 30 s.
    const openai = transportLadder("./providers/transport/openai.ts");
    const compat = transportLadder("./providers/transport/anthropic-compat.ts");
    const openaiSleeps = sleeps(openai);
    expect(openaiSleeps).toEqual([2000, 4000, 8000, 16000, 30000]);
    const transportTotal = openaiSleeps.reduce((a, b) => a + b, 0);
    expect(transportTotal).toBe(60_000);
    // The anthropic-compat transport sleeps the same, plus up to 1 s per retry.
    const compatJitterCeiling = compat.jitterMs * compat.maxRetries;
    expect(compatJitterCeiling).toBe(5_000);

    // The patience, through the source's own helper: 5, 15, 35, 75, 155, 305 s.
    const patience = Array.from({ length: patientRungsWithin(0) }, (_, i) =>
      cumulativeBefore(i + 1)
    );
    expect(patience).toEqual(PRODUCTION_CUMULATIVE);
    const patienceTotal = patience[patience.length - 1];
    // …plus up to 1 s of jitter per rung (the cap in the loop is 20 % of the
    // base). A ceiling: the draw is `floor(random · 1000)`, so 999 ms at most.
    const patienceJitterCeiling = 1000 * patience.length;

    // The sum on the EXPONENTIAL ladder — the one a provider that sends no
    // `Retry-After` gets: nominal, and at the ceiling of every jitter.
    const sum = transportTotal + patienceTotal;
    expect(sum).toBe(365_000);
    const sumCeiling = transportTotal + compatJitterCeiling + patienceTotal + patienceJitterCeiling;
    expect(sumCeiling).toBe(376_000);

    // The relation the source's comment asserts: the sum is PAST the relay's
    // header deadline — the relay gives up while the hub is still working.
    expect(sum).toBeGreaterThan(FORWARD_HEADERS_TIMEOUT_MS);
    expect(sum - FORWARD_HEADERS_TIMEOUT_MS).toBe(5_000);
    expect(sumCeiling - FORWARD_HEADERS_TIMEOUT_MS).toBe(16_000);

    // And what is left of the client timeout the source names (600 s): the
    // comment's "< 235 s" — exactly 235 s with no jitter, less once any lands.
    const clientTimeout = MAX_FORWARD_HEADERS_TIMEOUT_MS;
    expect(clientTimeout - sum).toBe(235_000);
    expect(clientTimeout - sumCeiling).toBe(224_000);

    // The same ladder on the provider's own clock. A retry's sleep has a SECOND
    // source: a numeric `Retry-After` replaces the exponential delay, under its
    // own cap — the header's branch is taken first, the exponential is the
    // `else`. At `Retry-After: 30` every retry sleeps the cap, the case the
    // handler's own note names, and the sum is further past the deadline still.
    // So 60 s is neither a floor nor a ceiling of the ladder: it is the
    // no-`Retry-After` figure.
    for (const rel of [
      "./providers/transport/openai.ts",
      "./providers/transport/anthropic-compat.ts",
    ]) {
      const block = between(source(rel), "const runWith429Retry", "sleptMs += ");
      const headerBranch = block.indexOf("if (retryAfter && !Number.isNaN(Number(retryAfter))) {");
      const elseKw = block.indexOf("} else {");
      const exponential = block.indexOf(
        `delayMs = Math.min(${openai.baseMs} * Math.pow(2, attempt), ${openai.capMs});`
      );
      expect(headerBranch).toBeGreaterThanOrEqual(0);
      expect(elseKw).toBeGreaterThan(headerBranch);
      expect(exponential).toBeGreaterThan(elseKw);
      expect(count(block, 'response.headers.get("Retry-After")')).toBe(1);
    }
    const retryAfterLadder = openai.maxRetries * openai.retryAfterCapMs;
    expect(retryAfterLadder).toBe(150_000);
    const note = between(
      source("./handlers/composed-handler.ts"),
      "the third wait a busy provider triggers",
      "livenessProbe: isLivenessProbe(c)"
    );
    expect(
      count(
        note,
        `(up to ${transportTotal / 1000} s, ${retryAfterLadder / 1000} s under \`Retry-After: 30\`)`
      )
    ).toBe(1);
    const sumOnRetryAfter = retryAfterLadder + patienceTotal;
    const sumOnRetryAfterCeiling =
      retryAfterLadder + compatJitterCeiling + patienceTotal + patienceJitterCeiling;
    expect(sumOnRetryAfter).toBe(455_000);
    expect(sumOnRetryAfterCeiling).toBe(466_000);
    expect(sumOnRetryAfter - FORWARD_HEADERS_TIMEOUT_MS).toBe(95_000);
    expect(clientTimeout - sumOnRetryAfterCeiling).toBe(134_000);

    // The two STACK, they do not nest: the patience re-issues through the slot
    // alone (`gatedFetch`), never through the transport's ladder again — so
    // the wait before the walk is one climb of the ladder plus the patience.
    const handler = source("./handlers/composed-handler.ts");
    expect(count(handler, "const gatedFetch = (): Promise<Response> =>")).toBe(1);
    expect(count(handler, "const recovered = await this.patientOverloadBackoff(gatedFetch,")).toBe(
      1
    );

    // The source's own #348 comment is held to the constants: each figure it
    // quotes is the one the constants above produce, so it cannot drift away.
    const comment = between(
      source("./proxy-server.ts"),
      "#348: the walk is a recovery attempt",
      "#1209 (2/2): the walk is paid work"
    );
    expect(count(comment, `transport ladder (~${transportTotal / 1000} s)`)).toBe(1);
    expect(count(comment, `patient backoff (~${patienceTotal / 1000} s)`)).toBe(1);
    expect(count(comment, `≈${sum / 1000} s`)).toBe(1);
    expect(count(comment, `past the relay's ${FORWARD_HEADERS_TIMEOUT_MS / 1000} s`)).toBe(1);
    // ("< 235 s of the 600 s client timeout" — the comment wraps between the
    // two words, so each half is held on its own line.)
    expect(count(comment, `leaving < ${(clientTimeout - sum) / 1000} s`)).toBe(1);
    expect(count(comment, `of the ${clientTimeout / 1000} s client`)).toBe(1);
    expect(count(comment, `(default ${WALK_BUDGET_DEFAULT_MS / 1000} s`)).toBe(1);
  });

  // ── P3 — the patience is bounded by LADDER HEIGHT, not by a wall clock ────
  test("P3: the patience has no ceiling of its own — only a bound gives it one", () => {
    // No bound → the whole ladder; a bound above the whole ladder removes nothing.
    const height = patientRungsWithin(0);
    expect(height).toBe(6);
    expect(patientRungsWithin(400_000)).toBe(height);

    // The cumulative sleeps, rung by rung — the vector the source's own ladder
    // walks, read through its helper.
    const rungs = Array.from({ length: height }, (_, i) => i + 1);
    expect(rungs.map((k) => cumulativeBefore(k))).toEqual(PRODUCTION_CUMULATIVE);

    // A bound cuts rungs; the cut is "exceeds", not "reaches".
    expect(patientRungsWithin(155_000)).toBe(5);
    expect(patientRungsWithin(154_999)).toBe(4);
    expect(patientRungsWithin(5_000)).toBe(1);
    expect(patientRungsWithin(4_999)).toBe(0);

    // THE CHARACTERISED PROPERTY: the patience's duration is a function of the
    // ladder's HEIGHT only. There is no second, independent ceiling — one rung
    // taller is one more capped rung of patience, and no bound is involved.
    // (The taller ladder is handed as an argument, on the base the source
    // declares: the module's own timings are untouched.)
    const base = cumulativeBefore(1);
    const lastRungSleep = cumulativeBefore(height) - cumulativeBefore(height - 1);
    expect(lastRungSleep).toBe(150_000);
    const taller: Timings = { maxRetries: height + 1, baseDelayMs: base };
    expect(patientRungsWithin(0, taller)).toBe(height + 1);
    expect(cumulativeBefore(height + 1, taller)).toBe(cumulativeBefore(height) + lastRungSleep);
    expect(cumulativeBefore(height + 1, taller)).toBe(455_000);

    // The bound is OFF by default, so the default patience is the whole ladder.
    expect(read1302PatienceBoundMs({})).toBe(0);
    expect(cumulativeBefore(patientRungsWithin(read1302PatienceBoundMs({})))).toBe(305_000);

    // Where a wall clock could stop the ladder, it is the BOUND's: the source
    // consults a deadline only when one was handed in (both cut sites are
    // guarded by `deadline &&`), and hands one in only when a bound was read.
    const handler = source("./handlers/composed-handler.ts");
    expect(count(handler, "if (deadline && performance.now() + backoffMs > deadline.atMs) {")).toBe(
      1
    );
    expect(count(handler, "if (deadline && performance.now() >= deadline.atMs) {")).toBe(1);
    // The deadline's origin is the ATTEMPT's start, and it exists only under a
    // positive bound — and the bound itself is read for a walk-eligible 1302
    // only: every other overload keeps the whole ladder.
    expect(count(handler, "? read1302PatienceBoundMs()")).toBe(1);
    expect(
      count(
        handler,
        "const rungsWithin = patienceBoundMs > 0 ? patientRungsWithin(patienceBoundMs) : ladderHeight;"
      )
    ).toBe(1);
    expect(
      count(handler, "? { atMs: startTime + patienceBoundMs, cut: false, issued: 0 } : undefined")
    ).toBe(1);

    // The test hook's reset restores the production values (the second copy of
    // the default): after any suite shrank the ladder, the source's own reset
    // gives back the same cumulative sleeps.
    setPatientBackoffTimingsForTests({ maxRetries: 2, baseDelayMs: 1 });
    expect(cumulativeBefore(1)).toBe(1);
    setPatientBackoffTimingsForTests(null);
    expect(rungs.map((k) => cumulativeBefore(k))).toEqual(PRODUCTION_CUMULATIVE);
  });

  // ── P4 — the walk budget is a GATE, not a deadline ─────────────────────────
  test("P4: the walk budget gates the START of work — it arms no timer and never ends a wait", () => {
    const ps = source("./proxy-server.ts");

    // One clock, taken ONCE per request: a `const` local to the per-request
    // `handleWithCascade`, assigned exactly once, read exactly twice.
    expect(count(ps, "cascadeStartedAtMs")).toBe(3);
    expect(count(ps, "const cascadeStartedAtMs = Date.now();")).toBe(1);
    expect(count(ps, "Date.now() - cascadeStartedAtMs")).toBe(2);
    expect(ps.indexOf("const handleWithCascade = async (")).toBeGreaterThanOrEqual(0);
    expect(ps.indexOf("const cascadeStartedAtMs = Date.now();")).toBeGreaterThan(
      ps.indexOf("const handleWithCascade = async (")
    );

    // Consulted at discrete points, as a comparison of an ELAPSED time — and it
    // arms nothing: no line that names the clock arms a timer or aborts.
    const linesNamingTheClock = ps
      .split("\n")
      .filter((line) => line.includes("cascadeStartedAtMs"));
    expect(linesNamingTheClock.length).toBe(3);
    expect(linesNamingTheClock.some((line) => /setTimeout|setInterval|\.abort\(/.test(line))).toBe(
      false
    );
    expect(count(ps, "if (walkBudgetMs > 0 && walkElapsedMs > walkBudgetMs) {")).toBe(1);
    expect(count(ps, "advanceElapsedMs > walkBudgetMs")).toBe(1);

    // The walk gate REFUSES TO START: from the gate to the first servable step
    // the walk has not begun, and the nominal's own answer is what goes back.
    const walkGate = between(
      ps,
      "if (walkBudgetMs > 0 && walkElapsedMs > walkBudgetMs) {",
      "// First SERVABLE step"
    );
    expect(count(walkGate, "return response;")).toBe(1);
    expect(count(walkGate, "handler.handle(")).toBe(0);

    // 0 = off: the gate is guarded by `> 0`, and the reader falls back to the
    // default on anything that is not a non-negative number.
    expect(count(ps, "walkBudgetMs > 0 &&")).toBe(2);
    expect(count(ps, "raw >= 0 ? raw : WALK_BUDGET_DEFAULT_MS")).toBe(1);

    // The arithmetic the gate is SIZED by: at the default timings an exhausted
    // nominal patience is already past the budget (305 s > 300 s), so the walk
    // is refused rather than started late; and the budget is half the client
    // timeout the source names.
    expect(PRODUCTION_CUMULATIVE[PRODUCTION_CUMULATIVE.length - 1]).toBeGreaterThan(
      WALK_BUDGET_DEFAULT_MS
    );
    expect(WALK_BUDGET_DEFAULT_MS * 2).toBe(MAX_FORWARD_HEADERS_TIMEOUT_MS);
  });

  // ── P5 — the relay's header deadline IS monotone ───────────────────────────
  test("P5: the relay's header deadline is monotone across the header legs, and covers headers only", () => {
    expect(FORWARD_HEADERS_TIMEOUT_MS).toBe(360_000);
    // The legal range of the override; `0` is not a legal "disable".
    expect(MIN_FORWARD_HEADERS_TIMEOUT_MS).toBe(5_000);
    expect(MAX_FORWARD_HEADERS_TIMEOUT_MS).toBe(600_000);
    expect(MIN_FORWARD_HEADERS_TIMEOUT_MS).toBeLessThan(FORWARD_HEADERS_TIMEOUT_MS);
    expect(FORWARD_HEADERS_TIMEOUT_MS).toBeLessThan(MAX_FORWARD_HEADERS_TIMEOUT_MS);

    // Out of range, empty or garbage → the DEFAULT, never the range's edge and
    // never 0. In range → the operator's value.
    expect(resolveForwardHeadersTimeoutMs()).toBe(FORWARD_HEADERS_TIMEOUT_MS);
    for (const raw of ["", "  ", "1000", "4999", "700000", "0", "-1", "nope"]) {
      process.env.CLAUDISH_RELAY_HEADER_TIMEOUT_MS = raw;
      expect(resolveForwardHeadersTimeoutMs()).toBe(FORWARD_HEADERS_TIMEOUT_MS);
    }
    process.env.CLAUDISH_RELAY_HEADER_TIMEOUT_MS = "5000";
    expect(resolveForwardHeadersTimeoutMs()).toBe(5_000);
    process.env.CLAUDISH_RELAY_HEADER_TIMEOUT_MS = "300000.9";
    expect(resolveForwardHeadersTimeoutMs()).toBe(300_000);
    process.env.CLAUDISH_RELAY_HEADER_TIMEOUT_MS = "600000";
    expect(resolveForwardHeadersTimeoutMs()).toBe(600_000);
    Reflect.deleteProperty(process.env, "CLAUDISH_RELAY_HEADER_TIMEOUT_MS");

    // #1209 — the buffered class has its own bound, and the knob never reaches
    // it: a buffered turn never reads the knob, not even at the knob's ceiling.
    expect(FORWARD_HEADERS_TIMEOUT_SYNC_MS).toBe(900_000);
    process.env.CLAUDISH_RELAY_HEADER_TIMEOUT_MS = "600000";
    expect(effectiveForwardHeadersTimeoutMs({ stream: true })).toBe(MAX_FORWARD_HEADERS_TIMEOUT_MS);
    expect(effectiveForwardHeadersTimeoutMs({ stream: false })).toBe(
      FORWARD_HEADERS_TIMEOUT_SYNC_MS
    );
    expect(effectiveForwardHeadersTimeoutMs({})).toBe(FORWARD_HEADERS_TIMEOUT_SYNC_MS);
    Reflect.deleteProperty(process.env, "CLAUDISH_RELAY_HEADER_TIMEOUT_MS");

    // The monotonicity itself, on the code's shape: ONE deadline, computed once
    // for the relayed turn, and every later header leg — the connect legs and
    // each re-forward — draws what remains of it. Never a fresh budget.
    const relay = source("./fork/server/relay.ts");
    expect(count(relay, "const headerDeadlineAt = Date.now() + headerTimeoutMs;")).toBe(1);
    expect(count(relay, "Math.max(0, headerDeadlineAt - Date.now())")).toBe(2);

    // #1209 — the ONE read is still the parameter default, and the CLASS picks
    // the budget there: a streamed turn reads the knob, a buffered one takes its
    // own constant. Neither is read inside a header leg.
    const oneRead = "headerTimeoutMs: number = effectiveForwardHeadersTimeoutMs(body)";
    expect(count(relay, oneRead)).toBe(1);
    expect(count(relay, ": resolveForwardHeadersTimeoutMs()")).toBe(1);
    expect(count(relay, "? FORWARD_HEADERS_TIMEOUT_SYNC_MS")).toBe(1);

    // …and the relay's phase is the HEADER phase: what follows the headers is
    // outside this deadline, by the source's own statement.
    expect(count(relay, "(the body is unbounded by design)")).toBe(1);
  });

  // ── P6 — the first-event watchdog is POST-HEADERS and PER-RESPONSE ─────────
  test("P6: the watchdog bounds the wait AFTER the headers — not before them", () => {
    expect(firstEventWatchdogWindowMs()).toBe(300_000);
    // Read per request from the environment; 0 or negative disables it.
    process.env.CLAUDISH_FIRST_EVENT_TIMEOUT_MS = "0";
    expect(firstEventWatchdogWindowMs()).toBe(0);
    process.env.CLAUDISH_FIRST_EVENT_TIMEOUT_MS = "12000";
    expect(firstEventWatchdogWindowMs()).toBe(12_000);
    process.env.CLAUDISH_FIRST_EVENT_TIMEOUT_MS = "nope";
    expect(firstEventWatchdogWindowMs()).toBe(300_000);
    Reflect.deleteProperty(process.env, "CLAUDISH_FIRST_EVENT_TIMEOUT_MS");

    // On the code's shape: the window is read INSIDE the wrapper, so each
    // wrapped response gets its own; and what it wraps is `response.body` — a
    // Response exists only once fetch has resolved, i.e. after the headers.
    const watchdog = source("./handlers/shared/first-event-watchdog.ts");
    const wrapper = watchdog.slice(
      watchdog.indexOf("export function withFirstUsefulEventWatchdog(")
    );
    expect(count(wrapper, "const windowMs = firstEventWatchdogWindowMs();")).toBe(1);
    expect(count(wrapper, "const upstream = response.body;")).toBe(1);
    expect(count(wrapper, "if (!upstream || windowMs <= 0) return response;")).toBe(1);
    expect(count(watchdog, "const DEFAULT_WINDOW_MS = 300_000;")).toBe(1);

    // The two clocks cover DIFFERENT phases and ignore each other: the relay's
    // deadline runs until the headers land, the watchdog starts there. Their
    // sum is past the client timeout — the bounds do not compose into one
    // deadline.
    const relayPhase = FORWARD_HEADERS_TIMEOUT_MS;
    const afterHeaders = firstEventWatchdogWindowMs();
    expect(relayPhase + afterHeaders).toBe(660_000);
    expect(relayPhase + afterHeaders).toBeGreaterThan(MAX_FORWARD_HEADERS_TIMEOUT_MS);
  });

  // ── P7 — the nominal's FIFO wait is UNBOUNDED ─────────────────────────────
  test("P7: the nominal's slot wait has no bound by default — #431 bounds the cascade steps only", async () => {
    // An unmarked context (the nominal, the walk, a non-cascade attempt) reads
    // undefined on both request-scoped budgets ⇒ no bound.
    expect(cascadeStepBusyWaitMs({})).toBeUndefined();
    expect(nominalQueueWaitMs({})).toBeUndefined();
    expect(readNominalQueueWaitMs({})).toBe(0);

    // The step's bound and its default.
    expect(readStepBusyWaitMs({})).toBe(2_000);
    expect(readStepBusyWaitMs({ CLAUDISH_FAILOVER_STEP_BUSY_WAIT_MS: "3000" })).toBe(3_000);
    expect(readStepBusyWaitMs({ CLAUDISH_FAILOVER_STEP_BUSY_WAIT_MS: "600000" })).toBe(60_000);
    expect(readStepBusyWaitMs({ CLAUDISH_FAILOVER_STEP_BUSY_WAIT_MS: "2s" })).toBe(2_000);
    expect(readStepBusyWaitMs({ CLAUDISH_FAILOVER_STEP_BUSY_WAIT_MS: "0" })).toBe(0);

    // On the code's shape, the whole way down: the handler hands the transport
    // the step's mark or the nominal's, which for an unmarked context is
    // `undefined`; the transport passes it to the admission; the limiter
    // treats `undefined` as unbounded and waits on the queue with no race.
    const handler = source("./handlers/composed-handler.ts");
    expect(count(handler, "busyWaitMs: cascadeStepBusyWaitMs(c) ?? nominalQueueWaitMs(c),")).toBe(
      1
    );
    const openai = source("./providers/transport/openai.ts");
    expect(count(openai, "const budget = firstAdmission ? opts?.busyWaitMs : undefined;")).toBe(1);
    // Anchored on the call's prefix, not on a whole line: #1662 threaded the
    // probe flag in as a fourth argument and left this predicate true with its
    // literal stale. What is pinned is the ONE admission that carries the
    // budget — an argument appended after the signal changes neither.
    expect(count(openai, "return this.admit(fn, budget, opts?.signal")).toBe(1);
    const limiterText = source("./handlers/shared/concurrency-limiter.ts");
    // The admission takes the budget FIRST and the signal second. Anchored on
    // the order of the parameter names, whitespace normalised — not on a whole
    // signature line: #1636 (#1662) added a third parameter and reformatted
    // the signature, and the single-line literal went stale on a predicate
    // that still held.
    const acquireAt = limiterText.indexOf("async acquire(");
    const signature = limiterText
      .slice(acquireAt, limiterText.indexOf("{", acquireAt))
      .replace(/\s+/g, " ");
    expect(signature).toContain("async acquire( waitBudgetMs?: number, signal?: AbortSignal");
    expect(
      count(limiterText, "const bounded = waitBudgetMs !== undefined && waitBudgetMs > 0;")
    ).toBe(1);
    expect(
      count(
        between(limiterText, "const bounded = waitBudgetMs", "this.active++;"),
        "await waiter.promise;"
      )
    ).toBe(1);

    // And in behaviour, with no hang: a cap of 1, its slot held. A waiter with
    // no budget is STILL QUEUED after 40 ms — nothing bounds it — and takes the
    // slot the moment the holder frees it. A waiter WITH a budget is released
    // by that budget, with the step's error.
    const limiter = new ConcurrencyLimiter(1, "p7-pin");
    const hold = await limiter.acquire();
    const waiter = limiter.acquire();
    try {
      expect(await settleWithin(waiter, 40)).toEqual({ status: "pending", afterMs: 40 });
      const stepped = await settleWithin(limiter.acquire(20), 2000);
      expect(stepped.status).toBe("rejected");
      expect(stepped.status === "rejected" && stepped.reason).toBeInstanceOf(StepBusyError);
    } finally {
      hold(); // whatever the assertions above found, the waiter is never left queued
    }
    const granted = await settleWithin(waiter, 2000);
    expect(granted.status).toBe("fulfilled");
    if (granted.status === "fulfilled" && typeof granted.value === "function") granted.value();
  });

  // ── P8 — the #1635 boundary: a departure is a SPLICE, not a deadline ─────
  test("P8: the departure removes a waiter; it does not bound the living client's wait", async () => {
    // The marker is the limiter's own, never the error's NAME: an AbortError
    // from elsewhere is not recognised.
    expect(isClientGoneError(new DOMException("The operation was aborted.", "AbortError"))).toBe(
      false
    );
    expect(isClientGoneError(new Error("The operation was aborted."))).toBe(false);
    expect(isClientGoneError(null)).toBe(false);

    // A client that is already gone is not admitted at all — refused at once,
    // on a free slot as much as behind a full one — and takes no slot: the
    // limiter still admits exactly one afterwards.
    const limiter = new ConcurrencyLimiter(1, "p8-pin");
    const hold = await limiter.acquire();
    // The slot is released by the settle's own `finally`, whatever it found.
    const departed = await settleWithin(
      limiter.acquire(undefined, AbortSignal.abort()),
      2000
    ).finally(hold);
    expect(departed.status).toBe("rejected");
    expect(departed.status === "rejected" && isClientGoneError(departed.reason)).toBe(true);
    const living = await settleWithin(limiter.acquire(), 2000);
    expect(living.status).toBe("fulfilled");
    if (living.status === "fulfilled" && typeof living.value === "function") living.value();

    // The contract that makes it a departure and not a deadline: the budget is
    // OPTIONAL — a caller that gives none waits on the queue itself.
    const limiterText = source("./handlers/shared/concurrency-limiter.ts");
    expect(count(limiterText, "if (signal?.aborted) throw clientGoneError();")).toBe(1);
    expect(count(limiterText, "await waiter.promise;")).toBe(1);
  });

  // ── P9 — the two "waits" that are not waits ───────────────────────────────
  test("P9: the two admission waits that are not waits", () => {
    // The endpoint token budget is INERT by default: no knobs, no decision
    // object, so no refusal and no wait. Armed, it is a decision returned on
    // the spot — a refusal BEFORE the upstream call, with nothing to wait for.
    const endpoint = "pin-1647-endpoint";
    expect(readEndpointBudgetKnobs(endpoint, {})).toBeNull();
    expect(evaluateEndpointTokenBudget(endpoint, { prompt: "x".repeat(1000) }, {}, {})).toBeNull();
    const armed = { CLAUDISH_ENDPOINT_TOKEN_BUDGET_PIN_1647_ENDPOINT: "10" };
    expect(readEndpointBudgetKnobs(endpoint, armed)).toEqual({
      sumBudget: 10,
      bigLimit: undefined,
    });
    const over = evaluateEndpointTokenBudget(endpoint, { prompt: "x".repeat(1000) }, {}, armed);
    expect(over !== null).toBe(true);
    expect(over?.refused).toBe(true);
    expect(over?.reason).toBe("sum");
    expect(BIG_REQUEST_TOKENS).toBe(100_000);

    // The last-step rate cap holds a slot only when an operator arms it.
    resetLastStepRateCapForTests();
    expect(lastCapDisarmed({})).toBe(false);
    expect(lastCapDisarmed({ CLAUDISH_FAILOVER_LAST_CAP: "off" })).toBe(true);
    const lookup = {
      roles: ["sonnet"],
      stepsOf: (): Array<{ target: string }> => [
        { target: "kc@k3" },
        { target: "mmc@MiniMax-M3.1-Flash" },
      ],
    };
    expect(parseLastStepCaps("", lookup)).toEqual({
      caps: new Map(),
      warnings: [],
      disarmed: false,
    });
    expect(readLastStepCap("sonnet", "mmc@MiniMax-M3.1-Flash", 1, 2, {})).toBeNull();
    // Armed, its wait bound is clamped to the client timeout, with a warning.
    const parsed = parseLastStepCaps("sonnet:mmc@MiniMax-M3.1-Flash:10:999999", lookup);
    expect(parsed.caps.get("sonnet")?.maxWaitMs).toBe(LAST_CAP_WAIT_MAX_MS);
    expect(parsed.warnings.length).toBeGreaterThan(0);
  });
});
