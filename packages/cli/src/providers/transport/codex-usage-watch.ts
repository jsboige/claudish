/**
 * #1667 (grain 1) — the Codex weekly bucket, read on every `cx@` response.
 * v15 port of main's module (#1685, carrying #1858's week-long rule).
 *
 * When the OpenAI WEEKLY subscription bucket is exhausted, the Codex backend
 * keeps answering 200 and bills the account's credits instead, as long as some
 * are left.
 * Every response already says so in its headers — the two windows the status
 * line scrapes (auth/quota/sources/codex.ts), and a credits balance nothing
 * read — but nothing kept the weekly one per account, and nothing said it out
 * loud. Measured on the hub 11–12/12: the weekly bucket at 0 % for the
 * evening, about 860 credits an hour leaving the balance, and nobody saw it
 * until the console was read by hand.
 *
 * This module is an OBSERVER. It reads headers that are already on the wire,
 * keeps the last reading per account in memory, and writes one console line
 * per state transition. It decides nothing: no route, no refusal, no skip, no
 * mark. What to do WHILE the bucket is exhausted is grain 2 of #1667 — the
 * user's call, no code before the answer.
 *
 * Three rules, each pinned in codex-usage-watch.test.ts:
 *   - never a token or an account id in a line or on /health — the state is
 *     keyed by a DIGEST of the account id, so the id is never even held;
 *   - a missing or unparsable header changes nothing, per field: the last
 *     known value of that field stands;
 *   - never throws, never touches the body — headers only, synchronous.
 *
 * Three differences from main, each deliberate (the port is a re-derivation):
 *   - the header names are the status line's own: `CODEX_WINDOW_SLOTS`
 *     (auth/quota/codex-window-slots.ts) is the one table that pairs a slot
 *     with its headers, so there is no second spelling to drift;
 *   - the account is THIS REQUEST's. An account pool rotates accounts between
 *     two requests of one transport, so the key is derived from the request's
 *     own artifact (`codexUsageAccountDigest`), never from a field of the
 *     shared transport — which would name a sibling's account;
 *   - no `codexUsageWindows`: on this branch `claudish usage codex` reads the
 *     vendor's usage endpoint (auth/accounts/usage/codex-wham.ts), with each
 *     window named by its duration.
 *
 * The state lives in the process that talks to Codex. A relay sidecar in
 * NOMINAL mode never does (the hub serves), so its /health carries an empty
 * list; the reading an operator wants is the HUB's.
 */

import { CODEX_WINDOW_SLOTS } from "../../auth/quota/codex-window-slots.js";
import { type AccountAuthLike, accountKeyFromAuth } from "../../code-mode/ids.js";
import { log } from "../../logger.js";

/** The weekly bucket reports exhausted at this used percent (0 % remaining). */
export const WEEKLY_EXHAUSTED_PERCENT = 100;

/** While the bucket is exhausted, the balance is written once per this interval. */
export const BALANCE_LINE_INTERVAL_MS = 60 * 60 * 1000;

/** Every line starts with this; `grep -F '[CodexUsage]'` counts them all. */
export const CODEX_USAGE_PREFIX = "[CodexUsage]";

/** One week, in the unit of `x-codex-*-window-minutes`. */
export const WEEK_MINUTES = 7 * 24 * 60;

/**
 * The two rate windows a response describes, in the order the table lists
 * them. Which one is the WEEKLY bucket is the backend's choice, not a fixed
 * place: `secondary` until December 2026, `primary` on the hub on 21/12
 * (`primary` at 10080 minutes, `secondary` empty at 0). `window-minutes` is
 * what names it.
 */
type CodexWindowSlot = (typeof CODEX_WINDOW_SLOTS)[number];

const PRIMARY: CodexWindowSlot = CODEX_WINDOW_SLOTS[0];
const SECONDARY: CodexWindowSlot = CODEX_WINDOW_SLOTS[1];

const CREDITS_BALANCE = "x-codex-credits-balance";
const CREDITS_HAS_CREDITS = "x-codex-credits-has-credits";

/** What one response said. A `null` field is "this response did not say". */
export interface CodexUsageReading {
  /** `x-codex-<slot>-used-percent` of the WEEKLY slot — see `weeklySlot`. */
  weeklyUsedPercent: number | null;
  /** `x-codex-<slot>-reset-at` of the same slot — epoch SECONDS, as the header gives it. */
  weeklyResetAt: number | null;
  /** `x-codex-credits-balance` — the credits left, granted or bought. */
  creditsBalance: number | null;
  /** `x-codex-credits-has-credits`. */
  creditsHasCredits: boolean | null;
}

/** The smallest thing the parser needs — a `Headers`, or a plain stand-in. */
export interface HeaderReader {
  get(name: string): string | null;
}

/** A bare non-negative decimal ("100", "16806", "0.5"). "" and anything else are not a number. */
function nonNegativeNumber(raw: string | null): number | null {
  if (raw === null) return null;
  const trimmed = raw.trim();
  return /^\d+(?:\.\d+)?$/.test(trimmed) ? Number(trimmed) : null;
}

function flag(raw: string | null): boolean | null {
  if (raw === null) return null;
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  return null;
}

/**
 * Which slot carries the weekly bucket on this response.
 *
 * The slot that says it is a week long wins. A `secondary` that does not say
 * its length is the weekly one, as it was before the backend sent lengths. A
 * `secondary` that says another length (0 = no such window) is not, and then
 * the response describes no weekly bucket: null, so nothing is concluded from
 * a 5 h window.
 */
function weeklySlot(read: (name: string) => string | null): CodexWindowSlot | null {
  const minutes = (slot: CodexWindowSlot): number | null => nonNegativeNumber(read(slot.minutes));
  if (minutes(PRIMARY) === WEEK_MINUTES) return PRIMARY;
  const secondary = minutes(SECONDARY);
  return secondary === null || secondary === WEEK_MINUTES ? SECONDARY : null;
}

/**
 * Read the usage headers of one response.
 *
 * Returns null when nothing on the response was readable — the caller then
 * changes nothing. A field that is absent or unparsable is null; the others
 * still read. A reader whose `get` throws is a response without usage.
 */
export function parseCodexUsageHeaders(headers: HeaderReader): CodexUsageReading | null {
  const read = (name: string): string | null => {
    try {
      return headers.get(name);
    } catch {
      return null;
    }
  };
  const slot = weeklySlot(read);
  const weekly = (field: "pct" | "reset"): number | null =>
    slot === null ? null : nonNegativeNumber(read(slot[field]));
  const resetAt = weekly("reset");
  const reading: CodexUsageReading = {
    weeklyUsedPercent: weekly("pct"),
    // 0 is the header's "no reset time", not the epoch.
    weeklyResetAt: resetAt !== null && resetAt > 0 ? resetAt : null,
    creditsBalance: nonNegativeNumber(read(CREDITS_BALANCE)),
    creditsHasCredits: flag(read(CREDITS_HAS_CREDITS)),
  };
  const nothingSaid =
    reading.weeklyUsedPercent === null &&
    reading.weeklyResetAt === null &&
    reading.creditsBalance === null &&
    reading.creditsHasCredits === null;
  return nothingSaid ? null : reading;
}

/** The bucket's verdict for one used-percent reading. */
export function isWeeklyExhausted(weeklyUsedPercent: number): boolean {
  return weeklyUsedPercent >= WEEKLY_EXHAUSTED_PERCENT;
}

export type CodexWeeklyTransition = "weekly-exhausted" | "weekly-restored" | null;

/**
 * The transition detector.
 *
 * `previous` is null until this process has read the weekly bucket once for
 * that account. A first reading that is already exhausted IS announced: the
 * bucket is spent right now, and a process that restarted into an exhausted
 * bucket (every nightly watchdog restart) must say so again — the state is
 * per process, like `reqN`. A first reading that is not exhausted announced
 * nothing and says nothing.
 */
export function weeklyTransition(
  previous: boolean | null,
  exhausted: boolean
): CodexWeeklyTransition {
  if (exhausted) return previous === true ? null : "weekly-exhausted";
  return previous === true ? "weekly-restored" : null;
}

interface AccountState {
  /** 1-based, in first-seen order — the only per-account label that ever leaves. */
  slot: number;
  weeklyUsedPercent: number | null;
  weeklyResetAt: number | null;
  creditsBalance: number | null;
  creditsHasCredits: boolean | null;
  /** null until the first weekly reading of this process. */
  exhausted: boolean | null;
  observedAtMs: number;
  /** When the last line carrying the balance was written. */
  lastBalanceLineAtMs: number | null;
}

/** One entry of the /health field — numbers, booleans and the slot ordinal, nothing else. */
export interface CodexUsageAccountHealth {
  slot: number;
  weeklyUsedPercent?: number;
  weeklyResetAt?: number;
  creditsBalance?: number;
  creditsHasCredits?: boolean;
  /** Omitted until this process has read the weekly bucket for the account. */
  exhausted?: boolean;
  observedAtMs: number;
}

export interface CodexUsageHealth {
  accounts: CodexUsageAccountHealth[];
}

/**
 * Keyed by the DIGEST the caller passes — never by the account id itself.
 * Insertion order is the slots' order, and /health's.
 */
const accounts = new Map<string, AccountState>();

export interface CodexUsageWatchHooks {
  nowMs?: () => number;
  emit?: (line: string) => void;
}

let nowMs: () => number = () => Date.now();
/** The default sink: forced to the console, i.e. to `docker logs`. */
let emitLine: (line: string) => void = (line) => log(line, true);

/** Empty state and the default hooks (no argument), or a test's own clock and sink. */
export function resetCodexUsageWatchForTests(hooks?: CodexUsageWatchHooks | null): void {
  accounts.clear();
  nowMs = hooks?.nowMs ?? (() => Date.now());
  emitLine = hooks?.emit ?? ((line) => log(line, true));
}

/** The state keys, for a test that pins "the account id is not among them". */
export function codexUsageAccountKeysForTests(): string[] {
  return [...accounts.keys()];
}

function describe(state: AccountState): string {
  const parts: string[] = [];
  if (state.weeklyUsedPercent !== null) parts.push(`weekly=${state.weeklyUsedPercent}%`);
  if (state.weeklyResetAt !== null)
    parts.push(`reset=${new Date(state.weeklyResetAt * 1000).toISOString()}`);
  if (state.creditsBalance !== null) parts.push(`credits=${state.creditsBalance}`);
  return parts.join(" ");
}

/**
 * Record what one served response said, and write the line a transition owes.
 *
 * `accountDigest` identifies the account by a digest (the transport builds it
 * from the request's own artifact — `codexUsageAccountDigest`); it is a map
 * key and nothing else — never written, never exposed.
 * Never throws: an observer must not break the response it observes.
 */
export function recordCodexUsage(headers: HeaderReader, accountDigest: string): void {
  try {
    const reading = parseCodexUsageHeaders(headers);
    // Nothing on the wire: nothing changes — not even the observation time.
    if (reading === null) return;

    let state = accounts.get(accountDigest);
    if (!state) {
      state = {
        slot: accounts.size + 1,
        weeklyUsedPercent: null,
        weeklyResetAt: null,
        creditsBalance: null,
        creditsHasCredits: null,
        exhausted: null,
        observedAtMs: 0,
        lastBalanceLineAtMs: null,
      };
      accounts.set(accountDigest, state);
    }

    // Per field: absent or unparsable keeps the last known value.
    if (reading.weeklyUsedPercent !== null) state.weeklyUsedPercent = reading.weeklyUsedPercent;
    if (reading.weeklyResetAt !== null) state.weeklyResetAt = reading.weeklyResetAt;
    if (reading.creditsBalance !== null) state.creditsBalance = reading.creditsBalance;
    if (reading.creditsHasCredits !== null) state.creditsHasCredits = reading.creditsHasCredits;
    const observedAtMs = nowMs();
    state.observedAtMs = observedAtMs;

    // No weekly reading on this response: nothing to judge a transition on.
    if (reading.weeklyUsedPercent === null) return;
    const exhausted = isWeeklyExhausted(reading.weeklyUsedPercent);
    const transition = weeklyTransition(state.exhausted, exhausted);
    state.exhausted = exhausted;

    if (transition === "weekly-exhausted") {
      // This line carries the balance, so the hourly one is owed an hour from now.
      state.lastBalanceLineAtMs = observedAtMs;
      emitLine(`${CODEX_USAGE_PREFIX} weekly-exhausted slot=${state.slot} ${describe(state)}`);
      return;
    }
    if (transition === "weekly-restored") {
      state.lastBalanceLineAtMs = null;
      emitLine(`${CODEX_USAGE_PREFIX} weekly-restored slot=${state.slot} ${describe(state)}`);
      return;
    }
    if (
      exhausted &&
      state.lastBalanceLineAtMs !== null &&
      observedAtMs - state.lastBalanceLineAtMs >= BALANCE_LINE_INTERVAL_MS
    ) {
      state.lastBalanceLineAtMs = observedAtMs;
      // Deliberately NOT spelled `weekly-exhausted`: a grep for a transition
      // token counts transitions only.
      emitLine(`${CODEX_USAGE_PREFIX} credits-balance slot=${state.slot} ${describe(state)}`);
    }
  } catch {
    // Fail open. The response is served exactly as it would have been.
  }
}

/**
 * The /health projection: one entry per account seen, in first-seen order —
 * numbers and booleans only, a field omitted while unknown (never guessed).
 */
export function codexUsageHealth(): CodexUsageHealth {
  const out: CodexUsageAccountHealth[] = [];
  for (const state of accounts.values()) {
    out.push({
      slot: state.slot,
      ...(state.weeklyUsedPercent !== null && { weeklyUsedPercent: state.weeklyUsedPercent }),
      ...(state.weeklyResetAt !== null && { weeklyResetAt: state.weeklyResetAt }),
      ...(state.creditsBalance !== null && { creditsBalance: state.creditsBalance }),
      ...(state.creditsHasCredits !== null && { creditsHasCredits: state.creditsHasCredits }),
      ...(state.exhausted !== null && { exhausted: state.exhausted }),
      observedAtMs: state.observedAtMs,
    });
  }
  return { accounts: out };
}

/**
 * The key the transport passes for an account: a digest, so the account id
 * never enters the watcher's state.
 *
 * v15: the argument is the artifact THIS request signed with — never the
 * transport's state, which an account pool's rotation would make name a
 * sibling's account. On the `oauth` arm the key is the one code-mode already
 * derives from the `chatgpt-account-id` the request sends
 * (`accountKeyFromAuth` — not a second hash of the same id); a login without
 * an account id gets its own bucket, and the API-key fallback (no account at
 * all) another.
 */
export function codexUsageAccountDigest(auth: AccountAuthLike | null | undefined): string {
  if (auth?.arm !== "oauth") return "api-key";
  const accountKey = accountKeyFromAuth(auth);
  return accountKey ? `oauth:${accountKey}` : "oauth";
}
