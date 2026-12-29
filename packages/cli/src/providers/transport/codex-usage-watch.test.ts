/**
 * #1667 (grain 1) — the Codex weekly-bucket observer, on `replatform/v15`.
 *
 * Port of main's suite (PR #1685, carrying #1858's week-long rule), adapted to
 * this branch's own shapes:
 *   - the account key is a digest of the REQUEST's artifact (v15 has no
 *     transport-held credential: `codexUsageAccountDigest(auth)`), so the
 *     digest pins are the v15 ones — `oauth:<64 hex>`, `oauth`, `api-key`;
 *   - main's `codexUsageWindows` (the `claudish usage codex` rows) has NO
 *     counterpart here: this branch reads the vendor's usage endpoint
 *     (auth/accounts/usage/codex-wham.ts), naming each window by its duration.
 *     That test is therefore absent, not adapted.
 *
 * Pins, in the order of the issue's acceptance criteria:
 *   - the parser on four header sets: exhausted, restored, missing, garbage;
 *   - the transition detector, with the mutation proofs listed under
 *     "Mutation evidence" in the PR — each mutant below is one edit of the
 *     detector or of the state machine around it, and the test named beside
 *     it is what goes red;
 *   - the three rules of the module: no token or account id anywhere, a
 *     missing header changes nothing, never throws.
 *
 * The header sets live in test-support/codex-usage-fixtures.ts, with the limit
 * of what they prove: they are NOT a wire recording.
 */

import { beforeEach, describe, expect, spyOn, test } from "bun:test";
import { accountKeyFromAuth } from "../../code-mode/ids.js";
import {
  CODEX_USAGE_EXHAUSTED as EXHAUSTED,
  CODEX_USAGE_GARBAGE as GARBAGE,
  CODEX_USAGE_MISSING as MISSING,
  CODEX_USAGE_RESTORED as RESTORED,
  CODEX_USAGE_WEEKLY_IN_PRIMARY as WEEKLY_IN_PRIMARY,
} from "../../test-support/codex-usage-fixtures.js";
import {
  BALANCE_LINE_INTERVAL_MS,
  CODEX_USAGE_PREFIX,
  WEEKLY_EXHAUSTED_PERCENT,
  codexUsageAccountDigest,
  codexUsageAccountKeysForTests,
  codexUsageHealth,
  isWeeklyExhausted,
  parseCodexUsageHeaders,
  recordCodexUsage,
  resetCodexUsageWatchForTests,
  weeklyTransition,
} from "./codex-usage-watch.js";

// ---------------------------------------------------------------------------
// Harness — an injected clock and sink, so no test sleeps or spies
// ---------------------------------------------------------------------------

/** 2026-12-12T02:13:00Z — the last reading of #1667. */
const T0 = Date.UTC(2026, 11, 12, 2, 13, 0);
const ACCOUNT_ID = "acct_3f9a1c7e-5b2d-4068-9e11-70c2a6d4f810";
const ACCOUNT_B_ID = "acct_00000000-1111-2222-3333-444455556666";

/** The OAuth artifact a request signs with — the only place the id lives. */
const oauthArtifact = (accountId: string) => ({
  arm: "oauth",
  headers: { Authorization: "Bearer token", "chatgpt-account-id": accountId },
});

const ACCOUNT_A = codexUsageAccountDigest(oauthArtifact(ACCOUNT_ID));
const ACCOUNT_B = codexUsageAccountDigest(oauthArtifact(ACCOUNT_B_ID));

let clockMs = T0;
const lines: string[] = [];

const advance = (ms: number): void => {
  clockMs += ms;
};
const record = (set: Record<string, string>, account: string = ACCOUNT_A): void =>
  recordCodexUsage(new Headers(set), account);
/** The lines a `grep -E 'weekly-(exhausted|restored) '` counts. */
const transitionLines = (): string[] =>
  lines.filter((l) => /\] weekly-(exhausted|restored) /.test(l));
const balanceLines = (): string[] => lines.filter((l) => /\] credits-balance /.test(l));

beforeEach(() => {
  clockMs = T0;
  lines.length = 0;
  resetCodexUsageWatchForTests({ nowMs: () => clockMs, emit: (l) => lines.push(l) });
});

// ---------------------------------------------------------------------------
// Parser
// ---------------------------------------------------------------------------

describe("#1667 parser — four header sets", () => {
  test("exhausted: the weekly bucket at 100 %, its reset in epoch seconds, the credits", () => {
    expect(parseCodexUsageHeaders(new Headers(EXHAUSTED))).toEqual({
      weeklyUsedPercent: 100,
      weeklyResetAt: 1797047700,
      creditsBalance: 16806,
      creditsHasCredits: true,
    });
  });

  test("restored: the weekly bucket refilled, its reset a week out", () => {
    expect(parseCodexUsageHeaders(new Headers(RESTORED))).toEqual({
      weeklyUsedPercent: 12,
      weeklyResetAt: 1797652500,
      creditsBalance: 16806,
      creditsHasCredits: true,
    });
  });

  test("missing: nothing readable, so null — the caller changes nothing", () => {
    expect(parseCodexUsageHeaders(new Headers(MISSING))).toBeNull();
    expect(parseCodexUsageHeaders(new Headers())).toBeNull();
  });

  test("garbage: nothing readable, so null — and it does not throw", () => {
    expect(() => parseCodexUsageHeaders(new Headers(GARBAGE))).not.toThrow();
    expect(parseCodexUsageHeaders(new Headers(GARBAGE))).toBeNull();
  });

  test("garbage in one field leaves the others readable", () => {
    const reading = parseCodexUsageHeaders(
      new Headers({ ...EXHAUSTED, "x-codex-credits-balance": "16 806 credits" })
    );
    expect(reading).toEqual({
      weeklyUsedPercent: 100,
      weeklyResetAt: 1797047700,
      creditsBalance: null,
      creditsHasCredits: true,
    });
  });

  test("the 5 h bucket (primary) is read by nothing here — it is not the weekly one", () => {
    // Without a length, `primary` is the 5 h window. A parser that
    // read `x-codex-primary-used-percent` as the weekly bucket would announce
    // an exhaustion five times a week.
    const onlyPrimary = parseCodexUsageHeaders(
      new Headers({
        "x-codex-primary-used-percent": "100",
        "x-codex-primary-reset-at": "1797041580",
      })
    );
    expect(onlyPrimary).toBeNull();
  });

  test("a flag is read either way it is spelled; a negative, a hex or a padded value is not a number", () => {
    const reading = parseCodexUsageHeaders(
      new Headers({
        "x-codex-secondary-used-percent": " 99 ",
        "x-codex-credits-has-credits": "false",
        "x-codex-credits-balance": "-5",
      })
    );
    expect(reading).toEqual({
      weeklyUsedPercent: 99,
      weeklyResetAt: null,
      creditsBalance: null,
      creditsHasCredits: false,
    });
    expect(
      parseCodexUsageHeaders(new Headers({ "x-codex-secondary-used-percent": "0x64" }))
    ).toBeNull();
  });

  test("a reset of 0 and an empty value are not a reset time", () => {
    const zero = parseCodexUsageHeaders(
      new Headers({ "x-codex-secondary-reset-at": "0", "x-codex-credits-balance": "12" })
    );
    expect(zero?.weeklyResetAt).toBeNull();
    // Number("") is 0 — an empty header must not read as a 0 % bucket.
    expect(
      parseCodexUsageHeaders(new Headers({ "x-codex-secondary-used-percent": "" }))
    ).toBeNull();
  });

  test("a reader whose get() throws is a response without usage", () => {
    const broken = {
      get(): string | null {
        throw new Error("detached");
      },
    };
    expect(() => parseCodexUsageHeaders(broken)).not.toThrow();
    expect(parseCodexUsageHeaders(broken)).toBeNull();
  });
});

describe("the weekly bucket is the week-long window, whichever slot carries it", () => {
  test("recorded 21/12: the week is in primary, secondary is an empty window", () => {
    expect(parseCodexUsageHeaders(new Headers(WEEKLY_IN_PRIMARY))).toEqual({
      weeklyUsedPercent: 12,
      weeklyResetAt: 1798478785,
      creditsBalance: 14325.68301775,
      creditsHasCredits: true,
    });
  });

  test("an exhausted week in primary is announced", () => {
    record({ ...WEEKLY_IN_PRIMARY, "x-codex-primary-used-percent": "100" });
    expect(transitionLines()).toHaveLength(1);
    expect(transitionLines()[0]).toContain("weekly-exhausted slot=1 weekly=100%");
  });

  test("a 5 h primary with a week-long secondary reads secondary", () => {
    const reading = parseCodexUsageHeaders(
      new Headers({
        ...EXHAUSTED,
        "x-codex-primary-window-minutes": "300",
        "x-codex-secondary-window-minutes": "10080",
      })
    );
    expect(reading?.weeklyUsedPercent).toBe(100);
    expect(reading?.weeklyResetAt).toBe(1797047700);
  });

  test("no week-long window at all: nothing is concluded about the week, credits still read", () => {
    const reading = parseCodexUsageHeaders(
      new Headers({
        "x-codex-primary-used-percent": "100",
        "x-codex-primary-window-minutes": "300",
        "x-codex-secondary-used-percent": "0",
        "x-codex-secondary-window-minutes": "0",
        "x-codex-secondary-reset-at": "1797047700",
        "x-codex-credits-balance": "14000",
      })
    );
    expect(reading).toEqual({
      weeklyUsedPercent: null,
      weeklyResetAt: null,
      creditsBalance: 14000,
      creditsHasCredits: null,
    });
  });
});

// ---------------------------------------------------------------------------
// Transition detector
// ---------------------------------------------------------------------------

describe("#1667 transition detector", () => {
  test("the table: what each (previous, now) pair announces", () => {
    expect(weeklyTransition(null, true)).toBe("weekly-exhausted");
    expect(weeklyTransition(false, true)).toBe("weekly-exhausted");
    expect(weeklyTransition(true, true)).toBeNull();
    expect(weeklyTransition(true, false)).toBe("weekly-restored");
    expect(weeklyTransition(false, false)).toBeNull();
    // A first reading that is fine announced nothing and says nothing.
    expect(weeklyTransition(null, false)).toBeNull();
  });

  test("exhausted means 100 % used — the 0 % remaining of #1667 — not 101", () => {
    expect(WEEKLY_EXHAUSTED_PERCENT).toBe(100);
    expect(isWeeklyExhausted(99)).toBe(false);
    expect(isWeeklyExhausted(99.9)).toBe(false);
    expect(isWeeklyExhausted(100)).toBe(true);
    expect(isWeeklyExhausted(100.0)).toBe(true);
    expect(isWeeklyExhausted(140)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// State — the last value per account
// ---------------------------------------------------------------------------

describe("#1667 state — last value per account, exposed on /health", () => {
  test("nothing recorded: /health carries an empty list (the field is always there)", () => {
    expect(codexUsageHealth()).toEqual({ accounts: [] });
  });

  test("one reading: the account's numbers, slot 1", () => {
    record(EXHAUSTED);
    expect(codexUsageHealth()).toEqual({
      accounts: [
        {
          slot: 1,
          weeklyUsedPercent: 100,
          weeklyResetAt: 1797047700,
          creditsBalance: 16806,
          creditsHasCredits: true,
          exhausted: true,
          observedAtMs: T0,
        },
      ],
    });
  });

  test("a missing or garbage response changes nothing — not even the observation time", () => {
    record(EXHAUSTED);
    const before = codexUsageHealth();
    advance(60_000);
    record(MISSING);
    record(GARBAGE);
    expect(codexUsageHealth()).toEqual(before);
  });

  test("a field absent on a later response keeps its last value; the others move", () => {
    record(EXHAUSTED);
    advance(1000);
    record({
      "x-codex-secondary-used-percent": "100",
      "x-codex-credits-balance": "16000",
    });
    const [account] = codexUsageHealth().accounts;
    expect(account.weeklyUsedPercent).toBe(100);
    expect(account.creditsBalance).toBe(16000);
    // Not on this response: the last known values stand.
    expect(account.weeklyResetAt).toBe(1797047700);
    expect(account.creditsHasCredits).toBe(true);
    expect(account.observedAtMs).toBe(T0 + 1000);
  });

  test("two accounts: two entries, two independent buckets", () => {
    record(EXHAUSTED, ACCOUNT_A);
    record(RESTORED, ACCOUNT_B);
    const { accounts } = codexUsageHealth();
    expect(accounts.map((a) => a.slot)).toEqual([1, 2]);
    expect(accounts[0].exhausted).toBe(true);
    expect(accounts[1].exhausted).toBe(false);
    // The second account does not move the first one's reading.
    expect(accounts[0].weeklyUsedPercent).toBe(100);
    expect(accounts[1].weeklyUsedPercent).toBe(12);
  });

  test("a response with credits but no weekly reading is recorded, and `exhausted` stays unknown", () => {
    record({ "x-codex-credits-balance": "400" });
    expect(codexUsageHealth()).toEqual({
      accounts: [{ slot: 1, creditsBalance: 400, observedAtMs: T0 }],
    });
  });

  test("no account id, no digest and no token on /health", () => {
    record(EXHAUSTED, ACCOUNT_A);
    record(RESTORED, ACCOUNT_B);
    const json = JSON.stringify(codexUsageHealth());
    expect(json).not.toContain(ACCOUNT_ID);
    expect(json).not.toContain(ACCOUNT_A);
    expect(json).not.toContain("acct_");
    expect(json).not.toContain("oauth");
    expect(Object.keys(codexUsageHealth())).toEqual(["accounts"]);
  });

  test("the state holds a digest of the account id, never the id", () => {
    record(EXHAUSTED, ACCOUNT_A);
    const keys = codexUsageAccountKeysForTests();
    expect(keys).toHaveLength(1);
    expect(keys[0]).not.toContain(ACCOUNT_ID);
    expect(keys[0]).toMatch(/^oauth:[0-9a-f]{64}$/);
    // The same id is the same key; another id is another key.
    expect(codexUsageAccountDigest(oauthArtifact(ACCOUNT_ID))).toBe(ACCOUNT_A);
    expect(ACCOUNT_A).not.toBe(ACCOUNT_B);
    // The two credential paths without an account are told apart.
    expect(codexUsageAccountDigest(null)).toBe("api-key");
    expect(codexUsageAccountDigest({ arm: "api-key", headers: {} })).toBe("api-key");
    expect(codexUsageAccountDigest({ arm: "oauth", headers: {} })).toBe("oauth");
  });

  test("the digest is code-mode's OWN account key, not a second hash of the same id", () => {
    // v15 already derives the per-account key for the code-mode session
    // affinity (code-mode/ids.ts). The watcher reuses it: two hashes of one id
    // would drift, and the watcher's key would stop matching the account the
    // pool holds.
    const artifact = oauthArtifact(ACCOUNT_ID);
    expect(codexUsageAccountDigest(artifact)).toBe(`oauth:${accountKeyFromAuth(artifact)}`);
  });
});

// ---------------------------------------------------------------------------
// Console lines — countable by grep
// ---------------------------------------------------------------------------

describe("#1667 console lines — one per transition, the balance hourly while exhausted", () => {
  test("a first reading already exhausted is announced once, with the balance and the reset", () => {
    record(EXHAUSTED);
    expect(lines).toEqual([
      `${CODEX_USAGE_PREFIX} weekly-exhausted slot=1 weekly=100% reset=2026-12-12T03:55:00.000Z credits=16806`,
    ]);
    // Ten more served responses in the same minute: no second line.
    for (let i = 0; i < 10; i++) record(EXHAUSTED);
    expect(lines).toHaveLength(1);
  });

  test("while exhausted the balance comes once an hour — at the hour, not a minute before", () => {
    record(EXHAUSTED);
    advance(BALANCE_LINE_INTERVAL_MS - 60_000);
    record({ "x-codex-secondary-used-percent": "100", "x-codex-credits-balance": "16300" });
    expect(balanceLines()).toEqual([]);

    advance(60_000); // exactly one hour after the last line that carried the balance
    record({ "x-codex-secondary-used-percent": "100", "x-codex-credits-balance": "16246" });
    expect(balanceLines()).toEqual([
      `${CODEX_USAGE_PREFIX} credits-balance slot=1 weekly=100% reset=2026-12-12T03:55:00.000Z credits=16246`,
    ]);

    // The hour restarts from the balance line, not from the transition.
    advance(BALANCE_LINE_INTERVAL_MS - 1);
    record(EXHAUSTED);
    expect(balanceLines()).toHaveLength(1);
    advance(1);
    record(EXHAUSTED);
    expect(balanceLines()).toHaveLength(2);
  });

  test("no served response, no line: the hourly balance rides a response, it is not a timer", () => {
    record(EXHAUSTED);
    advance(5 * BALANCE_LINE_INTERVAL_MS);
    expect(lines).toHaveLength(1);
  });

  test("restored: one line, and the hourly balance stops", () => {
    record(EXHAUSTED);
    advance(2 * BALANCE_LINE_INTERVAL_MS);
    record(EXHAUSTED);
    expect(balanceLines()).toHaveLength(1);

    record(RESTORED);
    expect(transitionLines()).toEqual([
      `${CODEX_USAGE_PREFIX} weekly-exhausted slot=1 weekly=100% reset=2026-12-12T03:55:00.000Z credits=16806`,
      `${CODEX_USAGE_PREFIX} weekly-restored slot=1 weekly=12% reset=2026-12-19T03:55:00.000Z credits=16806`,
    ]);
    advance(3 * BALANCE_LINE_INTERVAL_MS);
    record(RESTORED);
    expect(lines).toHaveLength(3);
    expect(transitionLines()).toHaveLength(2);
  });

  test("exhausted again after a restore is announced again", () => {
    record(RESTORED);
    record(EXHAUSTED);
    record(RESTORED);
    record(EXHAUSTED);
    expect(transitionLines().map((l) => l.split(" ")[1])).toEqual([
      "weekly-exhausted",
      "weekly-restored",
      "weekly-exhausted",
    ]);
  });

  test("a first reading that is not exhausted says nothing", () => {
    record(RESTORED);
    for (let i = 0; i < 5; i++) record(RESTORED);
    expect(lines).toEqual([]);
  });

  test("a response without a weekly reading judges no transition — even after an exhaustion", () => {
    record(EXHAUSTED);
    record({ "x-codex-credits-balance": "1000" });
    record(MISSING);
    record(GARBAGE);
    expect(transitionLines()).toHaveLength(1);
    expect(codexUsageHealth().accounts[0].exhausted).toBe(true);
  });

  test("a transition grep counts transitions only: the balance line carries neither token", () => {
    record(EXHAUSTED);
    advance(BALANCE_LINE_INTERVAL_MS);
    record(EXHAUSTED);
    expect(lines).toHaveLength(2);
    expect(transitionLines()).toHaveLength(1);
    expect(balanceLines()).toHaveLength(1);
    expect(balanceLines()[0]).not.toMatch(/weekly-exhausted|weekly-restored/);
    // …and every line the module writes is one of the three.
    for (const line of lines) {
      expect(line).toMatch(
        /^\[CodexUsage\] (weekly-exhausted|weekly-restored|credits-balance) slot=\d+ /
      );
    }
  });

  test("per account: the slot tells the lines apart, the id never does", () => {
    record(EXHAUSTED, ACCOUNT_A);
    record(EXHAUSTED, ACCOUNT_B);
    expect(transitionLines().map((l) => l.match(/slot=\d+/)![0])).toEqual(["slot=1", "slot=2"]);
    expect(lines.join("\n")).not.toContain(ACCOUNT_ID);
    expect(lines.join("\n")).not.toContain(ACCOUNT_A);
    expect(lines.join("\n")).not.toContain("acct_");
  });

  test("a value the response did not carry is left out of the line, never guessed", () => {
    record({ "x-codex-secondary-used-percent": "100" });
    expect(lines).toEqual([`${CODEX_USAGE_PREFIX} weekly-exhausted slot=1 weekly=100%`]);
  });

  test("the default sink reaches the console — the stream `docker logs` reads", () => {
    resetCodexUsageWatchForTests(); // the production clock and sink
    const spy = spyOn(console, "log");
    try {
      recordCodexUsage(new Headers(EXHAUSTED), ACCOUNT_A);
      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy.mock.calls[0][0]).toContain("weekly-exhausted");
      expect(spy.mock.calls[0][0]).toContain("credits=16806");
    } finally {
      spy.mockRestore();
    }
  });
});
