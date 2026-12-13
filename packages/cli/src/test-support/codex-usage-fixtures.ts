/**
 * #1667 (grain 1) — the four header sets the Codex usage watcher is tested on.
 *
 * NOT a wire recording. The seat that wrote the watcher holds no Codex
 * credential, so no response of the real backend could be captured there. The
 * NAMES and value SHAPES are the ones `claudish quota codex` parses
 * (auth/quota-command.ts — the reference #1667 cites); the VALUES are the ones
 * the issue measured on the hub on 11–12/12: the weekly bucket at 0 % from the
 * evening until its reset (~12/12 03:55Z), the purchased credits 22 486 →
 * 16 806 between 19:37Z and 02:13Z.
 *
 * A capture from the hub (`curl -sD - -o /dev/null … /backend-api/codex/responses`)
 * replaces these the day one exists; until then this comment is the limit of
 * what any test built on them proves.
 */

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
