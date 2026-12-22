/**
 * #1876 (AC 1) — the header sets the Anthropic usage watcher is tested on.
 *
 * ANTHROPIC_USAGE_RECORDED is a wire recording. One `POST /v1/messages` to
 * api.anthropic.com answered 200 on ai-01 at 2026-12-22T19:37:23Z; a loopback
 * relay between the `claude` client (2.1.283, with its own credential) and
 * the API kept the `anthropic-ratelimit-unified-*` response headers. The
 * relay forwards the client's credential unchanged and records response
 * headers only: no credential value, organization id or account id is in any
 * file of this change. A second recording of the same seat at 19:46:05Z
 * differed only in `7d-utilization` (0.37 → 0.38): the reset and the claim
 * are stable, the gauge moves.
 *
 * What the wire carried — ten names:
 *   recorded here (6)          : `7d-reset`, `7d-status`, `7d-utilization`,
 *                                `representative-claim`, `reset`, `status`
 *   seen, deliberately not kept (3): `fallback-percentage`, `overage-status`,
 *                                `overage-disabled-reason` — the watcher does
 *                                not read them, and the last one's value
 *                                states a property of the organization
 *   dropped at capture (1)     : `usage-scopes` (failed the
 *                                names-and-numbers-only filter; never written)
 *
 * What the response establishes, and what it leaves open:
 *   - `reset` is epoch SECONDS (1798160400 = 2026-12-25T01:00:00Z), `status`
 *     a word, `representative-claim` a window name (`seven_day` here);
 *   - `7d-utilization` is the FRACTION of the window used: the client's own
 *     schema, verbatim in its 2.1.283 bundle — "utilization is the fraction
 *     of the window used (usually 0-1 ...; values above 1 occur when usage
 *     legitimately runs past a window's cap ...)". 0.37 is 37 %;
 *   - the response describes the 7 d window ONLY: no `5h-*` header was on it.
 *     Why is not established here (the same client text: "Windows absent from
 *     the account state are absent here"). A window absent from a response is
 *     therefore a real case, not a corner: the watcher keeps that window's
 *     previous reading, it never writes 0.
 *
 * How the CLIENT reads these headers (measured on the 2.1.283 bundle, the
 * one that produced the recording): its window table is
 * `[["five_hour","5h"],["seven_day","7d"],["seven_day_overage_included","7d_oi"],
 * ["overage","overage"]]`, and per window it reads exactly three fields —
 * `-utilization`, `-reset`, `-surpassed-threshold` — plus the top-level
 * `status`, `reset`, `representative-claim`, and the `overage-*` family.
 * A `<window>-status` header is NOT one of them: the per-window status word
 * is extra information on the wire (recorded: `7d-status`), not a name the
 * client reads. On this seat the 2.1.353 bundle carries `5h-reset`, `7d-reset`,
 * `status`, `reset` and `representative-claim` as full names; `5h-utilization`
 * and `7d-utilization` do not appear there as contiguous bytes (a compiled
 * bundle — how it builds them was not read).
 *
 * NOT recorded: any refusal, and any response carrying a 5 h window. A real
 * 429 takes a real plan driven to its limit, which was not done to a real
 * plan. The refusal sets below are synthetic and every pin built on them says
 * so. To replace them: record one 429 through the same relay on a seat whose
 * own plan is refusing, and paste the headers here.
 */

/**
 * The 2026-12-22T19:37:23Z response: the seven day window at 37 %, reset
 * 2026-12-25T01:00:00Z, the five hour window absent.
 */
export const ANTHROPIC_USAGE_RECORDED: Record<string, string> = {
  "anthropic-ratelimit-unified-7d-reset": "1798160400",
  "anthropic-ratelimit-unified-7d-status": "allowed",
  "anthropic-ratelimit-unified-7d-utilization": "0.37",
  "anthropic-ratelimit-unified-representative-claim": "seven_day",
  "anthropic-ratelimit-unified-reset": "1798160400",
  "anthropic-ratelimit-unified-status": "allowed",
};

/**
 * SYNTHETIC. The recorded response plus a five hour window half used, reset
 * 2026-12-22T23:40:00Z (1797982800). Names: the client's (`5h-reset`,
 * `5h-utilization`); values invented.
 */
export const ANTHROPIC_USAGE_BOTH_WINDOWS_SYNTHETIC: Record<string, string> = {
  ...ANTHROPIC_USAGE_RECORDED,
  "anthropic-ratelimit-unified-5h-reset": "1797982800",
  "anthropic-ratelimit-unified-5h-utilization": "0.5",
};

/**
 * SYNTHETIC refusal, shaped as the issue reads the 22/12 05:52→08:57Z episode:
 * the five hour window refuses while the week is not spent. No real 429 has
 * been recorded; that a refusal carries these fields is an assumption.
 */
export const ANTHROPIC_USAGE_REFUSAL_5H_SYNTHETIC: Record<string, string> = {
  "anthropic-ratelimit-unified-5h-reset": "1797926400",
  "anthropic-ratelimit-unified-5h-utilization": "1",
  "anthropic-ratelimit-unified-representative-claim": "five_hour",
  "anthropic-ratelimit-unified-reset": "1797926400",
  "anthropic-ratelimit-unified-status": "rejected",
  "anthropic-ratelimit-unified-7d-utilization": "0.37",
  "anthropic-ratelimit-unified-7d-reset": "1798160400",
};

/**
 * SYNTHETIC refusal whose claim is a window this watcher publishes no gauge
 * for (`seven_day_opus` and `seven_day_sonnet` are values of `rateLimitType`
 * in the client's schema; they are not in its window table): the line names
 * it verbatim rather than guessing.
 */
export const ANTHROPIC_USAGE_REFUSAL_OTHER_CLAIM_SYNTHETIC: Record<string, string> = {
  "anthropic-ratelimit-unified-representative-claim": "seven_day_opus",
  "anthropic-ratelimit-unified-reset": "1798160400",
  "anthropic-ratelimit-unified-status": "rejected",
};
