/**
 * #1667 (grain 1) — the header sets the Codex usage watcher is tested on.
 *
 * CODEX_USAGE_WEEKLY_IN_PRIMARY is a wire recording. The four others are NOT. The seat that wrote the watcher holds no Codex
 * credential, so no response of the real backend could be captured there. The
 * NAMES and value SHAPES are the ones the quota adapter parses
 * (auth/quota/sources/codex.ts, over the slot table
 * auth/quota/codex-window-slots.ts — the reference #1667 cites); the VALUES are the ones
 * the issue measured on the hub on 11–12/12: the weekly bucket at 0 % from the
 * evening until its reset (~12/12 03:55Z), the purchased credits 22 486 →
 * 16 806 between 19:37Z and 02:13Z.
 *
 * They keep the shape of 11–12/12, without `window-minutes`: a response that
 * does not say its window lengths is still read the old way.
 */

/**
 * Recorded on the hub, 2026-12-21T23:08:45Z: every `x-codex-*` header of the
 * response except its turn state. The weekly bucket is in `primary`;
 * `secondary` is an empty window, with an empty reset.
 */
export const CODEX_USAGE_WEEKLY_IN_PRIMARY: Record<string, string> = {
  "x-codex-active-limit": "premium",
  "x-codex-plan-type": "pro",
  "x-codex-primary-used-percent": "12",
  "x-codex-primary-window-minutes": "10080",
  "x-codex-primary-reset-at": "1798478785", // 2026-12-28T17:26:25Z
  "x-codex-primary-reset-after-seconds": "584262",
  "x-codex-primary-over-secondary-limit-percent": "0",
  "x-codex-secondary-used-percent": "0",
  "x-codex-secondary-window-minutes": "0",
  "x-codex-secondary-reset-at": "",
  "x-codex-secondary-reset-after-seconds": "0",
  "x-codex-credits-has-credits": "True",
  "x-codex-credits-unlimited": "False",
  "x-codex-credits-balance": "14325.6830177500",
};

/** The evening of 11/12 → 12/12 03:55Z: the weekly bucket spent, credits paying. */
export const CODEX_USAGE_EXHAUSTED: Record<string, string> = {
  "x-codex-plan-type": "plus",
  "x-codex-primary-used-percent": "3",
  "x-codex-primary-reset-at": "1797041580", // 2026-12-12T02:13:00Z
  "x-codex-secondary-used-percent": "100",
  "x-codex-secondary-reset-at": "1797047700", // 2026-12-12T03:55:00Z
  "x-codex-credits-has-credits": "True",
  "x-codex-credits-balance": "16806",
};

/** After the weekly reset: the bucket refilled, the credits where they stopped. */
export const CODEX_USAGE_RESTORED: Record<string, string> = {
  "x-codex-plan-type": "plus",
  "x-codex-primary-used-percent": "40",
  "x-codex-primary-reset-at": "1797063000",
  "x-codex-secondary-used-percent": "12",
  "x-codex-secondary-reset-at": "1797652500", // 2026-12-19T03:55:00Z
  "x-codex-credits-has-credits": "True",
  "x-codex-credits-balance": "16806",
};

/** A response that is not a Codex usage answer at all. */
export const CODEX_USAGE_MISSING: Record<string, string> = {
  "content-type": "text/event-stream",
  "x-request-id": "req_5f2c",
};

/** The names are there, the values are not numbers. */
export const CODEX_USAGE_GARBAGE: Record<string, string> = {
  "x-codex-secondary-used-percent": "eighty",
  "x-codex-secondary-reset-at": "next tuesday",
  "x-codex-credits-has-credits": "maybe",
  "x-codex-credits-balance": "16 806 credits",
};
