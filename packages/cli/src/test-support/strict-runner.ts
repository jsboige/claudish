/**
 * Strict-mode test runner (#175 deliverable 4): runs the suite bounded, parses
 * the failing population BY NAME, and compares it against this machine's
 * systematic-fail baseline instead of against zero.
 *
 * Doctrine (dispatch 2026-09-29): a review needs to answer ONE question —
 * "did my change add a failing test that was not already failing?" A bare
 * `bun test` cannot answer it: the systematic population is machine-dependent
 * (PATH corruption from earlier files, mock.module leakage, live endpoints),
 * and the flaky tail (1-2 tests/run, a different one each time) is noise, not
 * regression. This runner makes the dependency loud:
 *
 *   - new fails that REPRODUCE on a confirmation re-run  → exit 1, names printed
 *   - baseline fails that vanished                      → noted (run --learn to refresh)
 *   - module-load deaths                                → named per file, counted like fails
 *   - ENV-GATE manifests                                → consolidated into one end-of-run
 *                                                          block, counted, with classes
 *
 * The baseline is per-machine by design (`.test-strict-baseline.json`, git
 * ignored): po-204 and ai-01 have different systematic populations and neither
 * is wrong. `--learn` captures it. The exit criterion is subset-vs-baseline,
 * never zero — classes 2/2b (stale contract, win32 defect) STAY red and stay
 * in the baseline; hiding them is what this gate must never do.
 *
 * What a verdict requires (review 2026-10-01, both defects measured): the
 * parsed entries must account for bun's own `fail` + `error` counters, and the
 * `Ran N tests across M files` line must be present (its absence means the
 * output was truncated — crash, or ENOBUFS past maxBuffer). Anything
 * unaccounted is NO VERDICT (exit 3), the same discipline as a wall-clock
 * kill: a green that cannot see a file dying at import is worse than no gate.
 *
 * The flaky tolerance is by REPRODUCTION, never by count: when fresh fails
 * exist, the suite is re-run once and only the names present in BOTH runs are
 * regressions. A deterministic new red cannot hide behind two slots — a fail
 * that reproduces is a regression whatever the count, one that does not is
 * noise.
 *
 * Usage:
 *   bun run packages/cli/src/test-support/strict-runner.ts            # compare
 *   bun run packages/cli/src/test-support/strict-runner.ts --learn    # capture
 *   bun run packages/cli/src/test-support/strict-runner.ts --wall-clock 900000  # raise the wall for this seat (#1663)
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BUDGET_FOOTER_MARKER } from "./env-gate";

export const BASELINE_PATH = ".test-strict-baseline.json";
const DEFAULT_TEST_TIMEOUT_MS = 15_000;

/**
 * The argv the strict run launches bun with. Exported so the hermeticity pin
 * (env-file-hermeticity.test.ts) drives the REAL argv instead of a copy: a pin
 * that restates the flags cannot notice one being removed (#1101).
 *
 * `--no-env-file` keeps the seat's gitignored repo-root `.env` out of the test
 * runtime. Bun autoloads it (measured, bun 1.4.2: a `.env` in cwd reaches
 * `process.env` and fails a probe test), and on a seat that file carries
 * container-absolute values (`CLAUDISH_CAPTURE_DIR=/captures`,
 * `CLAUDISH_OVERFLOW_CAPS_PATH=/var/cache/claudish/...`) that change what the
 * suite measures. CI and fresh worktrees have no `.env`, so this flag makes
 * the seat run measure the same population as CI (#1101).
 */
export function suiteSpawnArgs(
  testPath: string = "packages/cli/src",
  timeoutMs: number = DEFAULT_TEST_TIMEOUT_MS,
): string[] {
  return ["--no-env-file", "test", testPath, "--timeout", String(timeoutMs), "--isolate"];
}

export interface StrictBaseline {
  /** commit the baseline was captured on, for staleness checks */
  sha: string;
  capturedAt: string;
  /** failing entries, sorted: "file > describe > test" or "file: load error #N" */
  fails: string[];
}

export interface EnvGateSummaryEntry {
  classId: string;
  notExecuted: number;
  /**
   * True when the class is an opt-in BUDGET class (`kind: "budget"`, #385):
   * inactive by operator choice, so strict mode never fails it. Detected from
   * the printed manifest (the runner never sees the EnvGateClass) — the
   * consolidated footer must not claim a failure mode strict mode does not
   * have.
   */
  budget: boolean;
}

export interface SuiteRun {
  /** failing entries keyed "file > name" (+ load-error entries) */
  entries: string[];
  /** bun's own summary counters, when present in the output */
  fail: number;
  error: number;
  /** null when the "Ran N tests across M files" line is absent (truncated output) */
  ranLinePresent: boolean;
  envGates: EnvGateSummaryEntry[];
  raw: string;
}

export interface StrictVerdict {
  /** entries observed on the first run */
  observed: string[];
  /** baseline entries not observed (informational) */
  resolved: string[];
  /** fresh entries that REPRODUCED on the confirmation run — the regression signal */
  regressions: string[];
  /** fresh entries that did NOT reproduce (the flaky tail, by property not count) */
  flakyTail: string[];
  /** true when a confirmation re-run happened */
  confirmed: boolean;
  envGates: EnvGateSummaryEntry[];
  exitCode: number;
}

/** Strip the trailing duration bun appends: "(fail) name > case [12.34ms]" */
export function normalizeFailLine(line: string): string | null {
  const m = line.match(/^\((?:fail|error)\)\s*(.+?)\s*(?:\[[\d.]+m?s\])?\s*$/);
  return m ? m[1] : null;
}

/** Aggregate the per-file ENV-GATE manifests into one summary list. */
export function parseEnvGateManifests(raw: string): EnvGateSummaryEntry[] {
  const re = /\[ENV-GATE\] (\d+) test\(s\) NOT executed — class '([^']+)':/g;
  const hits: Array<{ index: number; classId: string; notExecuted: number }> = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(raw)) !== null) {
    hits.push({ index: m.index, classId: m[2], notExecuted: Number(m[1]) });
  }
  const byClass = new Map<string, EnvGateSummaryEntry>();
  // The class's block runs to the NEXT header — its reason, activation and
  // footer lines. The footer is the only place the budget kind is visible in
  // the printed output, so the slice is what has to carry the detection.
  hits.forEach((hit, i) => {
    const end = i + 1 < hits.length ? hits[i + 1].index : raw.length;
    const block = raw.slice(hit.index, end);
    const prev = byClass.get(hit.classId);
    byClass.set(hit.classId, {
      classId: hit.classId,
      notExecuted: (prev?.notExecuted ?? 0) + hit.notExecuted,
      budget: (prev?.budget ?? false) || block.includes(BUDGET_FOOTER_MARKER),
    });
  });
  return [...byClass.values()].sort((a, b) => b.notExecuted - a.notExecuted);
}

const FILE_HEADER_RE = /^(.+\.test\.[cm]?[jt]sx?):\s*$/;
const UNHANDLED_RE = /^# Unhandled error between tests/;

/** Last match of an anchored multiline regex, or null (see parseRunOutput). */
function lastSummaryMatch(raw: string, re: RegExp): string | null {
  const g = new RegExp(re.source, "gm");
  let m: RegExpExecArray | null = null;
  let last: RegExpExecArray | null = null;
  while ((m = g.exec(raw)) !== null) {
    last = m;
    if (m[0].length === 0) g.lastIndex += 1;
  }
  return last?.[1] ?? null;
}

/**
 * Parse a real `bun test` output into named failing entries.
 *
 * Two entry shapes exist and both must be counted:
 *  - named fails:   "(fail) describe > test [1.23ms]" — keyed on the file
 *    header that precedes the block, because two files can host the same
 *    describe path (review 2026-10-01: keying on the name alone collapses
 *    them and lets a new red hide behind a same-named baseline entry);
 *  - module-load deaths: a `# Unhandled error between tests` block under a
 *    file header emits NO (fail) line at all — the entry is synthesized as
 *    "<file>: load error #N" so it enters the baseline and the comparison
 *    by name instead of silently vanishing the whole file (the green-verdict
 *    defect the review measured: a broken import turns every test of the
 *    file into "resolved").
 */
export function parseRunOutput(raw: string): SuiteRun {
  const entries: string[] = [];
  let currentFile = "";
  let loadErrorsInFile = 0;
  for (const line of raw.split(/\r?\n/)) {
    const header = line.match(FILE_HEADER_RE);
    if (header) {
      currentFile = header[1].replace(/\\/g, "/");
      loadErrorsInFile = 0;
      continue;
    }
    if (UNHANDLED_RE.test(line)) {
      if (currentFile === "") continue; // stray block with no owning file — unkeyable
      loadErrorsInFile += 1;
      entries.push(`${currentFile}: load error #${loadErrorsInFile}`);
      continue;
    }
    const name = normalizeFailLine(line);
    if (name !== null) {
      entries.push(currentFile ? `${currentFile} > ${name}` : name);
    }
  }
  // Anchor the summary counters on the LAST match: nothing in the suite echoes
  // a child bun summary today, but a test that ever does would sit before the
  // real one, and the first-match read would count the child's (re-review 2,
  // non-blocking — the gate stays no-verdict either way, this is robustness).
  const fail = Number(lastSummaryMatch(raw, /^\s*(\d+) fail\b/m) ?? -1);
  const error = Number(lastSummaryMatch(raw, /^\s*(\d+) errors?\b/m) ?? 0);
  const ranLinePresent = /^Ran \d+ tests? across \d+ files?\./m.test(raw);
  return { entries, fail, error, ranLinePresent, envGates: parseEnvGateManifests(raw), raw };
}

/**
 * The completeness gate: parsed entries must account for bun's own counters.
 * bun 1.3.14 double-counts a module-load death (one `# Unhandled error`
 * block increments BOTH the `fail` and the `error` summary counters —
 * measured on a good+throws tree: "1 pass / 1 fail / 1 error" for exactly
 * one synthesized entry), so the invariant is `entries === max(fail, error)`:
 * N named fails + M load errors must cover the larger of the two counters.
 * A `fail` missing (-1), an absent `Ran` line (truncated output), or a
 * mismatch means the parser and bun disagree about what failed — no verdict
 * can be drawn (exit 3), exactly like a wall-clock kill. Trusting a parser
 * over the producer's own summary is how a truncated output turns into a
 * false green.
 */
export function runIsAccountable(run: SuiteRun): boolean {
  if (!run.ranLinePresent) return false;
  if (run.fail < 0) return false;
  return run.entries.length === Math.max(run.fail, run.error);
}

/**
 * The reproduction rule: a fresh entry that reproduces on the confirmation
 * run is a regression whatever the count; one that does not is noise. This is
 * the property the body names ("a different test each time") — a count-based
 * tolerance cannot tell a deterministic new red from noise and excused exactly
 * that in review.
 */
export function splitFreshByReproduction(fresh1: string[], fresh2: string[]): {
  regressions: string[];
  flakyTail: string[];
} {
  const set2 = new Set(fresh2);
  const regressions = fresh1.filter((n) => set2.has(n));
  const flakyTail = fresh1.filter((n) => !set2.has(n));
  return { regressions, flakyTail };
}

/**
 * Baseline diff, pure so its verdict logic is unit-testable.
 * (The confirmation re-run that qualifies `fresh` happens in main.)
 */
export function diffAgainstBaseline(
  observed: string[],
  baseline: StrictBaseline,
): { fresh: string[]; resolved: string[] } {
  const base = new Set(baseline.fails);
  const obs = new Set(observed);
  return {
    fresh: observed.filter((n) => !base.has(n)),
    resolved: baseline.fails.filter((n) => !obs.has(n)),
  };
}

export interface SuiteRunner {
  (): { raw: string; killed?: boolean; errorCode?: string };
  /**
   * The wall this runner bounds a run with, when it knows it (the real runner
   * does). A kill line may print a wall it was TOLD, never one it guesses.
   */
  wallClockMs?: number;
}

/**
 * The default wall. It is a constant of the repo; the suite's own duration is
 * a property of the seat (bun version, load) — measured 2026-12-11 on
 * myia-ai-01: 436–492 s, i.e. past this wall on every run, so every run was
 * killed and the organ returned no verdict for any branch (#1663). The wall
 * stays mandatory (bun's --timeout covers tests, not hooks); a seat past it
 * raises it for its own runs with `-- --wall-clock <ms>`.
 */
export const DEFAULT_WALL_CLOCK_MS = 420_000;

const WALL_CLOCK_FLAG = "--wall-clock";

/**
 * The largest wall that still means what it says (2^31 − 1 ms ≈ 24.8 days).
 * Measured on bun 1.3.13 (2026-12-12): a spawn timeout of 2 147 483 648 kills
 * the run AT ONCE (8 ms), anything above 2^32 leaves the run UNBOUNDED, and
 * 9e21 makes spawnSync throw ERR_OUT_OF_RANGE.
 */
export const MAX_WALL_CLOCK_MS = 2 ** 31 - 1;

/** The wall a runner applies: the one it was given, else the repo default. */
export function resolveWallClockMs(wallClockMs: number | undefined): number {
  return wallClockMs ?? DEFAULT_WALL_CLOCK_MS;
}

/**
 * `--wall-clock <ms>` (also `--wall-clock=<ms>`) — #1663. Three answers:
 * `{}` when the flag is absent, `{ wallClockMs }` when it is legal, and
 * `{ error }` when it is present but is not a legal wall. An illegal value is
 * never read as "keep the default": a wall silently ignored is the failure
 * this flag exists to end.
 */
export function parseWallClockArgv(argv: string[]): { wallClockMs?: number; error?: string } {
  const spacedAt = argv.indexOf(WALL_CLOCK_FLAG);
  const equalsAt = argv.findIndex((a) => a.startsWith(`${WALL_CLOCK_FLAG}=`));
  if (spacedAt < 0 && equalsAt < 0) return {};
  const raw = spacedAt >= 0 ? argv[spacedAt + 1] : argv[equalsAt].slice(WALL_CLOCK_FLAG.length + 1);
  if (raw === undefined || raw === "" || (spacedAt >= 0 && raw.startsWith("--"))) {
    return { error: `${WALL_CLOCK_FLAG} needs a value in milliseconds — e.g. ${WALL_CLOCK_FLAG} 900000` };
  }
  if (!/^\d+$/.test(raw)) {
    return {
      error: `${WALL_CLOCK_FLAG} takes a positive whole number of milliseconds, got "${raw}" — the wall itself is not optional (bun's --timeout covers tests, not hooks: an unbounded run looped >35 min on 2026-09-29)`,
    };
  }
  const ms = Number(raw);
  if (!Number.isSafeInteger(ms)) {
    return {
      error: `${WALL_CLOCK_FLAG} is above the largest exactly representable millisecond count (${Number.MAX_SAFE_INTEGER}) — a wall nobody can read is not a wall`,
    };
  }
  if (ms <= 0) {
    return {
      error: `${WALL_CLOCK_FLAG} must be above 0 — the wall stays mandatory (bun's --timeout covers tests, not hooks, so an unbounded run looped >35 min on 2026-09-29)`,
    };
  }
  if (ms > MAX_WALL_CLOCK_MS) {
    // Measured on bun 1.3.13 (2026-12-12): a spawn timeout above the 32-bit
    // signed range does not mean "very long" — 2147483648 kills the run at once
    // (8 ms) and anything above 2^32 leaves it UNBOUNDED (the one bound on a
    // hook, gone), while 9e21 makes spawnSync throw ERR_OUT_OF_RANGE. A wall
    // that silently means the opposite of what it says is refused.
    return {
      error: `${WALL_CLOCK_FLAG} must be at most ${MAX_WALL_CLOCK_MS} ms — above that a spawn timeout is not a longer wall (measured on bun 1.3.13, 2026-12-12: 2147483648 kills the run at once, above 2^32 the run is left unbounded)`,
    };
  }
  return { wallClockMs: ms };
}

/**
 * The real suite runner. Bounded by default: an unbounded suite cannot back a
 * review verdict (a single network-hanging test stalls it past any usable wall
 * clock — measured 2026-09-29: unbounded run looped >35 min, bounded finished
 * in 145 s). The wall-clock bound exists because bun's --timeout covers TESTS,
 * not hooks: a beforeAll stuck on a network call hangs the run with no per-test
 * timeout to save it. Killed ≠ verdict.
 *
 * Scope to src/: a compiled dist/ in the tree gets picked up by a bare
 * `bun test` and its compiled tests fail en masse on fixture/import
 * resolution they were never meant to survive (the documented
 * tool-choice-mapping/dist class — measured 2026-10-01: a fresh tsc emit
 * inflated the failing population from 9 to 52 without a single source
 * change). The dist is a build artifact, not a test population.
 *
 * `opts` exists for the tests: an injectable wall clock and test path are what
 * let the kill diagnosis be exercised on the REAL spawn path (re-review 2,
 * 2026-10-01: a fixture branch injecting `raw` cannot see a runner that drops
 * its own output on ETIMEDOUT).
 *
 * On a kill (ETIMEDOUT, ENOBUFS, any spawn error) the PARTIAL output is kept:
 * spawnSync's buffers hold everything read before the kill, and that tail is
 * the only diagnosis a hung hook will ever get — returning `raw: ""` there
 * (the regression this fixed) silently killed the diagnosis feature.
 */
export function realSuiteRunner(
  cwd: string,
  opts: { testPath?: string; wallClockMs?: number } = {},
): SuiteRunner {
  const wallClockMs = resolveWallClockMs(opts.wallClockMs);
  const runner: SuiteRunner = () => {
    const r = spawnSync(
      process.execPath,
      suiteSpawnArgs(opts.testPath ?? "packages/cli/src", DEFAULT_TEST_TIMEOUT_MS),
      { encoding: "utf-8", maxBuffer: 64 * 1024 * 1024, cwd, timeout: wallClockMs },
    );
    const raw = (r.stdout ?? "") + (r.stderr ?? "");
    if (r.error) return { raw, killed: true, errorCode: (r.error as NodeJS.ErrnoException).code ?? "?" };
    return { raw };
  };
  runner.wallClockMs = wallClockMs;
  return runner;
}

function currentSha(): string {
  const r = spawnSync("git", ["rev-parse", "--short", "HEAD"], { encoding: "utf-8" });
  return (r.stdout ?? "").trim() || "unknown";
}

function printVerdict(v: StrictVerdict, hadBaseline: boolean): void {
  const line = (s: string) => process.stdout.write(s + "\n");
  line("");
  line("── [STRICT] end-of-run manifest " + "─".repeat(20));
  if (v.envGates.length > 0) {
    const total = v.envGates.reduce((s, e) => s + e.notExecuted, 0);
    const budget = v.envGates.filter((e) => e.budget);
    const regular = v.envGates.filter((e) => !e.budget);
    line(`[STRICT] ${total} test(s) NOT executed, per environment class:`);
    for (const e of v.envGates) {
      line(`[STRICT]   · ${e.classId}: ${e.notExecuted}${e.budget ? " (opt-in budget — STRICT=1 never fails it)" : ""}`);
    }
    // The claim must match what strict mode ACTUALLY does (#385): a budget class
    // is exempt, so a blanket "fails them instead" is false the moment one is
    // listed — and it was, until this footer learned to read the kind off the
    // manifest. Three cases, so the honest sentence is never approximated.
    if (regular.length === 0) {
      line(
        `[STRICT]   (every class above is an opt-in budget class — each run costs real money, so a complete machine ` +
          `deliberately does NOT run them; CLAUDISH_TEST_ENV_STRICT=1 never fails them)`,
      );
    } else if (budget.length === 0) {
      line(`[STRICT]   (a complete machine runs them all; CLAUDISH_TEST_ENV_STRICT=1 fails them instead)`);
    } else {
      line(
        `[STRICT]   (a complete machine runs the ${regular.length} non-budget class(es); CLAUDISH_TEST_ENV_STRICT=1 ` +
          `fails those instead — the ${budget.length} opt-in budget class(es) are exempt by design)`,
      );
    }
  } else {
    line("[STRICT] 0 environment-gated tests — every class active on this machine");
  }
  line(`[STRICT] failing population observed: ${v.observed.length}`);
  for (const n of v.observed) line(`[STRICT]   · ${n}`);
  if (!hadBaseline) {
    line(`[STRICT] NO BASELINE (${BASELINE_PATH}) — capture one with --learn, then re-run to compare.`);
    return;
  }
  if (v.confirmed) {
    line(`[STRICT] fresh entries triggered a confirmation re-run:`);
    if (v.flakyTail.length > 0) {
      line(`[STRICT] flaky tail (did NOT reproduce — noise): ${v.flakyTail.length}`);
      for (const n of v.flakyTail) line(`[STRICT]   · ${n}`);
    } else {
      line(`[STRICT] flaky tail: 0 (every fresh entry reproduced)`);
    }
    if (v.regressions.length > 0) {
      line(`[STRICT] 🔴 NEW FAILING TESTS (reproduced on the confirmation run): ${v.regressions.length}`);
      for (const n of v.regressions) line(`[STRICT]   · ${n}`);
    } else {
      line(`[STRICT] ✅ no regression: every fresh entry failed to reproduce`);
    }
  } else {
    line(`[STRICT] ✅ no regression: observed ⊆ baseline`);
  }
  if (v.resolved.length > 0) {
    line(`[STRICT] baseline fails NOT observed this run (improvement? refresh with --learn): ${v.resolved.length}`);
    for (const n of v.resolved) line(`[STRICT]   · ${n}`);
  }
}

/** `420000` → `420 s`; a wall that is not a whole second keeps its milliseconds. */
function formatWall(wallClockMs: number): string {
  return wallClockMs % 1000 === 0 ? `${wallClockMs / 1000} s` : `${wallClockMs} ms`;
}

/**
 * A kill line says what a kill KNOWS (#1663). The wall being reached says the
 * suite did not FINISH inside it — nothing more: a seat whose whole suite runs
 * longer than the wall lands here on every run, green or not. It used to be
 * worded like a hang ("the hung file is the NEXT one", "re-run") on a seat
 * where re-running could only end the same way.
 */
function printKill(errorCode: string, raw: string, wallClockMs?: number): void {
  if (errorCode === "ETIMEDOUT") {
    const wall = wallClockMs === undefined ? "" : ` ${formatWall(wallClockMs)}`;
    process.stdout.write(
      `[STRICT] 🔴 RUN KILLED (wall clock${wall} reached) — no verdict can be drawn: the suite did not finish inside the wall.\n[STRICT]   This is not evidence of a hang. bun's --timeout covers tests, not hooks, so the wall stays mandatory; a seat whose whole suite runs longer than the wall ends here on EVERY run, and re-running unchanged ends here again.\n[STRICT]   Remedy: raise the wall above the suite's own duration for this seat — bun run test:strict -- --wall-clock <ms>. A run that dies again well after that duration is the one that deserves a hung-hook reading.\n`,
    );
  } else {
    process.stdout.write(
      `[STRICT] 🔴 RUN KILLED (${errorCode}) — no verdict can be drawn from a killed run; re-run (the flaky tail is exactly this class of event).\n`,
    );
  }
  // Diagnosis: bun's non-TTY reporter prints a file header only once that file
  // produces output, so a file stuck in a hook stays nameless — and so does a
  // slow, green, silent one. The tail below is what was read before the kill;
  // it names no suspect.
  const tail = raw
    .split(/\r?\n/)
    .filter((l) => l.trim() !== "" && !l.startsWith("[ENV-GATE]"))
    .slice(-15);
  if (tail.length > 0) {
    process.stdout.write(
      "[STRICT] last output before the kill (bun names no file until it produces output — this line does not say which file, if any, is slow or stuck):\n",
    );
    for (const l of tail) process.stdout.write(`[STRICT] | ${l.slice(0, 160)}\n`);
  }
}

/**
 * `cwd` is where the suite runs and where the baseline is read — the process
 * cwd unless a test drives the REAL spawn path on a fixture tree (#1663).
 */
export function main(
  argv: string[],
  runSuite?: SuiteRunner,
  cwd: string = process.cwd(),
): number {
  const wall = parseWallClockArgv(argv);
  if (wall.error) {
    process.stdout.write(`[STRICT] 🔴 ${wall.error}\n[STRICT]   nothing was run.\n`);
    return 2;
  }
  const suite = runSuite ?? realSuiteRunner(cwd, { wallClockMs: wall.wallClockMs });
  const learn = argv.includes("--learn");

  const run1 = suite();
  if (run1.killed) {
    printKill(run1.errorCode ?? "killed", run1.raw, suite.wallClockMs);
    return 3;
  }
  const parsed1 = parseRunOutput(run1.raw);
  if (!runIsAccountable(parsed1)) {
    process.stdout.write(
      `[STRICT] 🔴 NO VERDICT — parsed entries (${parsed1.entries.length}) do not account for bun's own ` +
        `counters (fail=${parsed1.fail}, error=${parsed1.error}, ran-line ${parsed1.ranLinePresent ? "present" : "ABSENT"}).\n` +
        `[STRICT]   A gap means the parser is blind to a failure shape (module-load death, truncated ` +
        `output past maxBuffer) — trusting it would print a false green. Fix the parser, re-run.\n`,
    );
    return 3;
  }
  const observed = [...new Set(parsed1.entries)].sort();

  if (learn) {
    const baseline: StrictBaseline = { sha: currentSha(), capturedAt: new Date().toISOString(), fails: observed };
    writeFileSync(join(cwd, BASELINE_PATH), JSON.stringify(baseline, null, 2) + "\n", "utf-8");
    process.stdout.write(`[STRICT] baseline captured: ${observed.length} fail(s) on ${baseline.sha} → ${BASELINE_PATH}\n`);
    return 0;
  }

  const bp = join(cwd, BASELINE_PATH);
  const hadBaseline = existsSync(bp);
  const baseline: StrictBaseline | null = hadBaseline
    ? (JSON.parse(readFileSync(bp, "utf-8") as string) as StrictBaseline)
    : null;

  const verdict: StrictVerdict = {
    observed,
    resolved: [],
    regressions: [],
    flakyTail: [],
    confirmed: false,
    envGates: parsed1.envGates,
    exitCode: 0,
  };

  if (baseline) {
    const { fresh, resolved } = diffAgainstBaseline(observed, baseline);
    verdict.resolved = resolved;
    if (fresh.length > 0) {
      // Reproduction, not count: one extra bounded run, and only the names
      // present in both runs are regressions.
      process.stdout.write(`[STRICT] ${fresh.length} fresh entr(ies) — running confirmation pass (reproduction rule)…\n`);
      const run2 = suite();
      if (run2.killed) {
        printKill(run2.errorCode ?? "killed", run2.raw, suite.wallClockMs);
        return 3;
      }
      const parsed2 = parseRunOutput(run2.raw);
      if (!runIsAccountable(parsed2)) {
        process.stdout.write(`[STRICT] 🔴 NO VERDICT — the confirmation pass is unaccountable (fail=${parsed2.fail}, error=${parsed2.error}, ran-line ${parsed2.ranLinePresent ? "present" : "ABSENT"}).\n`);
        return 3;
      }
      const fresh2 = [...new Set(parsed2.entries)].filter(
        (n) => !baseline.fails.includes(n),
      );
      const split = splitFreshByReproduction(fresh, fresh2);
      verdict.regressions = split.regressions;
      verdict.flakyTail = split.flakyTail;
      verdict.confirmed = true;
      verdict.exitCode = split.regressions.length > 0 ? 1 : 0;
    }
  }

  printVerdict(verdict, hadBaseline);
  return baseline ? verdict.exitCode : 2;
}

if (process.argv[1] && process.argv[1].endsWith("strict-runner.ts")) {
  process.exit(main(process.argv.slice(2)));
}
