/**
 * #1876 — Anthropic's own subscription gauges, read on every native response.
 *
 * The native passthrough keeps the body, the status and the content type; the
 * headers that carry the state of the subscription
 * (`anthropic-ratelimit-unified-*`) were dropped. Consequences measured on
 * 2026-12-22: the weekly percentage readable only from a console page; a
 * native refusal saying nothing about WHICH window refused (all native Opus
 * traffic refused 05:52→08:57Z, back three days before the weekly reset —
 * the header that settles it is `representative-claim`); a wall probed blind
 * although the refusal carries a reset.
 *
 * This module is an OBSERVER, like codex-usage-watch.ts (#1667): it reads
 * headers already on the wire, keeps the last reading per credential in
 * memory, writes one `[AnthropicUsage]` line when a window crosses 50 / 80 /
 * 95 % and one per native 429 naming the window. It decides nothing: no
 * route, no refusal, no skip, no mark, no TTL. The one thing it hands on is
 * the reset a native 429 announces (#1905): the native handler notes it on
 * the request, the cascade loop reads it, and `armFailover` alone decides
 * whether it shortens the wall (#875).
 *
 * Five rules, each pinned in anthropic-usage-watch.test.ts:
 *   - keyed by a DIGEST of the credential the native handler authenticates
 *     with; the credential, an org id, an account id never appear in a line,
 *     in /health or in the state;
 *   - a field ABSENT from a response keeps its previous value AND its own
 *     read time (the real recording carries the 7 d window and no 5 h one at
 *     all) — never a 0;
 *   - utilization is the FRACTION of the window used, as the client reads it
 *     (0.37 = 37 %); /health publishes that fraction, the log line the
 *     rounded percent;
 *   - a refusal is an HTTP 429, never the `status` word: a 200 may carry
 *     `status: rejected` when paid overage serves the overflow (the client
 *     calls it `isUsingOverage`) — that answer was not refused;
 *   - never throws, never touches the body — headers only, synchronous;
 *   - a slot is an ACCESS TOKEN, not a login: an entry nobody has read for
 *     over 12 h leaves the list, and its number is never reused (#1904 review).
 *
 * The state lives in the process that talks to api.anthropic.com: the HUB for
 * relayed native traffic, the sidecar while it is AUTONOMOUS. A NOMINAL relay
 * seat's /health carries an empty list — the reading an operator wants is the
 * one of the process that served.
 */

import { createHash } from "node:crypto";
import { log } from "../../logger.js";

/** Every line starts with this; `grep -F '[AnthropicUsage]'` counts them all. */
export const ANTHROPIC_USAGE_PREFIX = "[AnthropicUsage]";

/** The two subscription windows the issue asks for. */
export type AnthropicUsageWindow = "5h" | "7d";

/** The windows read and published, in /health order. */
export const ANTHROPIC_USAGE_WINDOWS: readonly AnthropicUsageWindow[] = ["5h", "7d"];

/** Crossing one of these used-percent values owes a line. */
export const ANTHROPIC_USAGE_THRESHOLDS = [50, 80, 95] as const;

/** The HTTP status that is a subscription refusal. */
export const NATIVE_REFUSAL_STATUS = 429;

const HEADER_PREFIX = "anthropic-ratelimit-unified-";
const HEADER = {
  status: `${HEADER_PREFIX}status`,
  reset: `${HEADER_PREFIX}reset`,
  representativeClaim: `${HEADER_PREFIX}representative-claim`,
} as const;

/** The smallest thing the parser needs — a `Headers`, or a plain stand-in. */
export interface HeaderReader {
  get(name: string): string | null;
}

/** One window of one response. A `null` field is "this response did not say". */
export interface AnthropicUsageWindowReading {
  /** Fraction of the window used, as the wire gives it (0.37 = 37 %). */
  utilization: number | null;
  /** Epoch SECONDS. */
  resetAt: number | null;
  /** The window's own status word, when the wire carries one (recorded: `7d-status`). */
  status: string | null;
}

/** What one response said. */
export interface AnthropicUsageReading {
  windows: Partial<Record<AnthropicUsageWindow, AnthropicUsageWindowReading>>;
  /** `anthropic-ratelimit-unified-status`, verbatim (recorded: `allowed`). */
  status: string | null;
  /** `anthropic-ratelimit-unified-reset`, epoch seconds. */
  resetAt: number | null;
  /** `anthropic-ratelimit-unified-representative-claim`, verbatim. */
  representativeClaim: string | null;
}

/** A bare non-negative decimal ("1", "0.37", "1798160400"). "" and anything else are not a number. */
function nonNegativeNumber(raw: string | null): number | null {
  if (raw === null) return null;
  const trimmed = raw.trim();
  return /^\d+(?:\.\d+)?$/.test(trimmed) ? Number(trimmed) : null;
}

function resetAtOf(raw: string | null): number | null {
  const value = nonNegativeNumber(raw);
  // 0 is "no reset time" (same reading as codex-usage-watch), not the epoch.
  return value !== null && value > 0 ? Math.round(value) : null;
}

/**
 * The top-level `status` and `representative-claim`, VERBATIM (trimmed): both
 * are what a refusal line names, including a claim this watcher has no gauge
 * for. An empty value is "not said". No word list: an unknown claim must be
 * printed, not dropped.
 */
function word(raw: string | null): string | null {
  const trimmed = raw?.trim();
  return trimmed ? trimmed : null;
}

/**
 * A window's status word. Its only use is to NAME the window a refusal is
 * about, so a value that is not a plain word is no status — it must not make
 * a window appear where the wire describes none.
 */
function statusWord(raw: string | null): string | null {
  const trimmed = word(raw);
  return trimmed && /^[a-z][a-z0-9_]*$/i.test(trimmed) ? trimmed : null;
}

/**
 * Read the usage headers of one native response.
 *
 * Returns null when nothing on the response was readable — the caller then
 * changes nothing. Per window, a window whose three fields are all absent is
 * absent from the reading (it is NOT a zero). A reader whose `get` throws is
 * a response without usage.
 */
export function parseAnthropicUsageHeaders(headers: HeaderReader): AnthropicUsageReading | null {
  const read = (name: string): string | null => {
    try {
      return headers.get(name);
    } catch {
      return null;
    }
  };
  const windows: Partial<Record<AnthropicUsageWindow, AnthropicUsageWindowReading>> = {};
  for (const window of ANTHROPIC_USAGE_WINDOWS) {
    const utilization = nonNegativeNumber(read(`${HEADER_PREFIX}${window}-utilization`));
    const resetAt = resetAtOf(read(`${HEADER_PREFIX}${window}-reset`));
    const status = statusWord(read(`${HEADER_PREFIX}${window}-status`));
    if (utilization === null && resetAt === null && status === null) continue;
    windows[window] = { utilization, resetAt, status };
  }
  const reading: AnthropicUsageReading = {
    windows,
    status: word(read(HEADER.status)),
    resetAt: resetAtOf(read(HEADER.reset)),
    representativeClaim: word(read(HEADER.representativeClaim)),
  };
  const nothingSaid =
    Object.keys(windows).length === 0 &&
    reading.status === null &&
    reading.resetAt === null &&
    reading.representativeClaim === null;
  return nothingSaid ? null : reading;
}

/** The fraction's rounded percent. Above 1 is real (usage past a cap) and never clamped. */
export function usedPercent(utilization: number): number {
  return Math.round(utilization * 100);
}

/** The highest threshold at or below `percent`; 0 below the first one. */
export function thresholdRung(percent: number): number {
  let rung = 0;
  for (const t of ANTHROPIC_USAGE_THRESHOLDS) if (percent >= t) rung = t;
  return rung;
}

/** Which window a refusal names: one of the two gauged, or null. */
export interface RefusingWindow {
  window: AnthropicUsageWindow | null;
  claim: string | null;
}

/**
 * Which window a refusal names.
 *
 * The representative claim is what Anthropic says is limiting. `five_hour`
 * is the 5 h window, `seven_day` the weekly one; any other claim
 * (`seven_day_opus`, `seven_day_sonnet`, `overage`, ...) is named VERBATIM —
 * this watcher publishes no gauge for it and does not guess one. Without a
 * claim, a per-window `rejected` status names that window. null when nothing
 * names one: the line then says `unknown` instead of inventing a culprit.
 */
export function refusingWindow(reading: AnthropicUsageReading): RefusingWindow {
  const claim = reading.representativeClaim;
  if (claim === "five_hour") return { window: "5h", claim };
  if (claim === "seven_day") return { window: "7d", claim };
  if (claim) return { window: null, claim };
  for (const window of ANTHROPIC_USAGE_WINDOWS) {
    if (reading.windows[window]?.status === "rejected") return { window, claim: null };
  }
  return { window: null, claim: null };
}

/** The name the lines give the refusing window: `5h`, `7d`, `claim:<verbatim>` or `unknown`. */
export function refusingWindowName(reading: AnthropicUsageReading | null): string {
  if (!reading) return "unknown";
  const { window, claim } = refusingWindow(reading);
  return window ?? (claim ? `claim:${claim}` : "unknown");
}

/**
 * The reset the refusal announces, for the window it names: the window's own
 * reset when the response carries one, else the top-level reset (which is
 * the representative claim's). null = the refusal says no reset.
 */
export function refusalResetAt(reading: AnthropicUsageReading | null): number | null {
  if (!reading) return null;
  const { window } = refusingWindow(reading);
  return (window ? reading.windows[window]?.resetAt : null) ?? reading.resetAt;
}

function iso(epochSeconds: number | null): string {
  return epochSeconds === null ? "unknown" : new Date(epochSeconds * 1000).toISOString();
}

/** The `[AnthropicUsage] refused` line. `slot` is null before any reading of the credential. */
export function refusalLine(slot: number | null, reading: AnthropicUsageReading | null): string {
  const window = reading ? refusingWindow(reading).window : null;
  const used = window ? reading?.windows[window]?.utilization : undefined;
  const usedNote = typeof used === "number" ? ` used=${usedPercent(used)}%` : "";
  return `${ANTHROPIC_USAGE_PREFIX} refused slot=${slot ?? "none"} window=${refusingWindowName(reading)} reset=${iso(refusalResetAt(reading))}${usedNote}`;
}

/** What a native 429 adds to its `upstream-errors.log` line. */
export interface NativeRefusalFields {
  rateLimitWindow: string;
  rateLimitResetAt: number | null;
}

const UNKNOWN_REFUSAL: NativeRefusalFields = { rateLimitWindow: "unknown", rateLimitResetAt: null };

/**
 * The fields a native refusal adds to the durable line — the two the 22/12
 * refusals lacked: which window, and when it resets. `{}` for any other
 * status (the line stays the five fields it always was). A 429 whose headers
 * name nothing says `unknown` — a reader tells it from a build without the
 * field. Never throws.
 */
export function nativeRefusalFields(
  httpStatus: number,
  response: HeaderReader
): NativeRefusalFields | Record<string, never> {
  if (httpStatus !== NATIVE_REFUSAL_STATUS) return {};
  try {
    const reading = parseAnthropicUsageHeaders(response);
    return {
      rateLimitWindow: refusingWindowName(reading),
      rateLimitResetAt: refusalResetAt(reading),
    };
  } catch {
    return UNKNOWN_REFUSAL;
  }
}

/**
 * #1905 — the reset a native 429 announces for the window that refused, as
 * the time the wall may lift at (`armFailover`'s `resetAt`, #875: shorten
 * only). The same reading as `rateLimitResetAt` on the durable line, so the
 * line and the wall never disagree. null for any other status, for a refusal
 * whose headers carry no reset, for a reader that throws: the caller then
 * arms on the ladder, exactly as before.
 */
export function nativeAnnouncedWallReset(httpStatus: number, response: HeaderReader): Date | null {
  if (httpStatus !== NATIVE_REFUSAL_STATUS) return null;
  try {
    const epochSeconds = refusalResetAt(parseAnthropicUsageHeaders(response));
    return epochSeconds === null ? null : new Date(epochSeconds * 1000);
  } catch {
    return null;
  }
}

/**
 * #1905 — the hand-off between the native handler, which sees the headers,
 * and the cascade loop, which arms the wall: a `WeakMap` on the request's own
 * `Request` object (the pattern of `servedStepRecords` in failover.ts).
 *
 * Nothing rides the response — no header, no body, no log line: the answer
 * to the client stays byte for byte the upstream's — and the entry dies with
 * the request. A refusal that announces no reset CLEARS an earlier note of
 * the same request (its pin may have been restored and the body resent):
 * every arm reads its own refusal. Never throws.
 */
const announcedWallResets = new WeakMap<object, Date>();

export function noteAnnouncedWallReset(
  request: object | null | undefined,
  httpStatus: number,
  response: HeaderReader
): void {
  if (request === null || request === undefined || typeof request !== "object") return;
  try {
    const resetAt = nativeAnnouncedWallReset(httpStatus, response);
    if (resetAt) announcedWallResets.set(request, resetAt);
    else announcedWallResets.delete(request);
  } catch {
    // fail-open: the wall arms on the ladder
  }
}

/** #1905 — the reset this request's native refusal announced; `undefined` when none did. */
export function announcedWallResetFor(request: object | null | undefined): Date | undefined {
  if (request === null || request === undefined || typeof request !== "object") return undefined;
  return announcedWallResets.get(request);
}

/**
 * #1905 (review P2) — drop the note of this request. The cascade loop calls it at the
 * top of EVERY attempt: a native refusal that never reaches `onNominalRefusal` (an
 * answer returned to the client as-is, a non-qualifying status) would otherwise leave
 * its reset behind for the next attempt — measured: `CLAUDISH_FAILOVER_OPUS=role:sonnet`
 * with a non-native sonnet nominal, where the endpoint's 402 inherited the native
 * 429's reset. Every arm reads its own refusal and only its own. Never throws.
 */
export function clearAnnouncedWallReset(request: object | null | undefined): void {
  if (request === null || request === undefined || typeof request !== "object") return;
  try {
    announcedWallResets.delete(request);
  } catch {
    // fail-open: the wall arms on the ladder
  }
}

interface WindowState {
  utilization: number | null;
  resetAt: number | null;
  status: string | null;
  /** null until this process has read a utilization for the window. */
  rung: number | null;
  utilizationReadAtMs: number | null;
  resetReadAtMs: number | null;
}

interface CredentialState {
  /**
   * 1-based, in first-seen order — the only per-credential label that ever
   * leaves. Never reused: a number that left the list stays gone.
   */
  slot: number;
  /** The newest of this entry's read times — what its age is measured from. */
  lastReadAtMs: number;
  windows: Partial<Record<AnthropicUsageWindow, WindowState>>;
  status: string | null;
  resetAt: number | null;
  representativeClaim: string | null;
  statusReadAtMs: number | null;
  resetAtReadAtMs: number | null;
  representativeClaimReadAtMs: number | null;
}

/** One window of the /health field — numbers only, a field omitted while unknown. */
export interface AnthropicUsageWindowHealth {
  /** Fraction of the window used (0.37 = 37 %). */
  utilization: number;
  /** Epoch SECONDS. */
  resetAt: number;
}

export interface AnthropicUsageCredentialHealth {
  slot: number;
  /** Present even while empty. */
  windows: Partial<Record<AnthropicUsageWindow, AnthropicUsageWindowHealth>>;
  /** `anthropic-ratelimit-unified-status`, verbatim. */
  status?: string;
  /** The limiting window's reset, epoch seconds. */
  resetAt?: number;
  /** What Anthropic says is limiting (`seven_day`, `five_hour`, ...), verbatim. */
  representativeClaim?: string;
  /**
   * When each published field was last READ (epoch ms). A field a later
   * answer did not carry keeps its value and its own time here — the age of
   * a gauge is readable without a second field.
   */
  readAtMs: {
    windows: Partial<Record<AnthropicUsageWindow, { utilization: number; resetAt: number }>>;
    status?: number;
    resetAt?: number;
    representativeClaim?: number;
  };
}

export interface AnthropicUsageHealth {
  credentials: AnthropicUsageCredentialHealth[];
}

/** Keyed by the DIGEST the caller passes — never by the credential itself. */
const credentials = new Map<string, CredentialState>();

/**
 * A slot is an ACCESS TOKEN, not a login: the key is the digest of the exact
 * header value, and a Claude OAuth access token is renewed several times a
 * day. So an entry nobody has read for longer than this leaves the list —
 * without it the list grows by one entry per machine per renewal until the
 * process restarts, and the old entries keep their last reading (#1904 review).
 */
export const ANTHROPIC_USAGE_SLOT_MAX_AGE_MS = 12 * 60 * 60 * 1000;

/** The next entry's number. Only grows while the process lives. */
let nextSlot = 1;

export interface AnthropicUsageWatchHooks {
  nowMs?: () => number;
  emit?: (line: string) => void;
}

let nowMs: () => number = () => Date.now();
/** The default sink: forced to the console, i.e. to `docker logs`. */
let emitLine: (line: string) => void = (line) => log(line, true);

/** Empty state and the default hooks (no argument), or a test's own clock and sink. */
export function resetAnthropicUsageWatchForTests(hooks?: AnthropicUsageWatchHooks | null): void {
  credentials.clear();
  nextSlot = 1;
  nowMs = hooks?.nowMs ?? (() => Date.now());
  emitLine = hooks?.emit ?? ((line) => log(line, true));
}

/** The state keys, for a test that pins "the credential is not among them". */
export function anthropicUsageCredentialKeysForTests(): string[] {
  return [...credentials.keys()];
}

/** One rule for the state and for /health: an entry is stale past its newest read by MORE than the limit. */
function isStale(state: CredentialState, atMs: number): boolean {
  return atMs - state.lastReadAtMs > ANTHROPIC_USAGE_SLOT_MAX_AGE_MS;
}

function emptyWindow(): WindowState {
  return {
    utilization: null,
    resetAt: null,
    status: null,
    rung: null,
    utilizationReadAtMs: null,
    resetReadAtMs: null,
  };
}

function stateFor(credentialDigest: string, atMs: number): CredentialState {
  let state = credentials.get(credentialDigest);
  if (!state) {
    state = {
      slot: nextSlot++,
      lastReadAtMs: atMs,
      windows: {},
      status: null,
      resetAt: null,
      representativeClaim: null,
      statusReadAtMs: null,
      resetAtReadAtMs: null,
      representativeClaimReadAtMs: null,
    };
    credentials.set(credentialDigest, state);
  }
  return state;
}

/** Per field: absent or unparsable keeps the last known value AND its read time. */
function applyTopLevel(state: CredentialState, reading: AnthropicUsageReading, atMs: number): void {
  if (reading.status !== null) {
    state.status = reading.status;
    state.statusReadAtMs = atMs;
  }
  if (reading.resetAt !== null) {
    state.resetAt = reading.resetAt;
    state.resetAtReadAtMs = atMs;
  }
  if (reading.representativeClaim !== null) {
    state.representativeClaim = reading.representativeClaim;
    state.representativeClaimReadAtMs = atMs;
  }
}

/**
 * Update one window from this response's reading and return the lines its
 * utilization owes.
 *
 * A window ABSENT from the response is not passed here: its previous reading
 * and read times stand. A reading with no utilization updates the reset and
 * the status only — the last utilization stands, with its own time.
 */
function windowLines(
  state: CredentialState,
  window: AnthropicUsageWindow,
  reading: AnthropicUsageWindowReading,
  atMs: number
): string[] {
  const w = state.windows[window] ?? emptyWindow();
  state.windows[window] = w;
  if (reading.resetAt !== null) {
    w.resetAt = reading.resetAt;
    w.resetReadAtMs = atMs;
  }
  if (reading.status !== null) w.status = reading.status;
  if (reading.utilization === null) return [];
  w.utilization = reading.utilization;
  w.utilizationReadAtMs = atMs;

  const percent = usedPercent(reading.utilization);
  const rung = thresholdRung(percent);
  // A first reading above a rung IS announced, per rung crossed: a process
  // restarted into a nearly spent window (every nightly watchdog restart)
  // must say so again. A first reading below 50 % says nothing. A drop
  // (the window reset) arms the ladder again and says nothing itself.
  const previous = w.rung;
  w.rung = rung;
  const crossed = ANTHROPIC_USAGE_THRESHOLDS.filter((t) => t > (previous ?? 0) && t <= rung);
  return crossed.map(
    (t) =>
      `${ANTHROPIC_USAGE_PREFIX} window=${window} slot=${state.slot} crossed=${t}% used=${percent}% reset=${iso(w.resetAt)}`
  );
}

/**
 * Record what one native response said, and write the lines it owes.
 *
 * `credentialDigest` identifies the credential by a digest (built by
 * `anthropicUsageCredentialDigest`); it is a map key and nothing else — never
 * written, never exposed. `httpStatus` is the answer's: a 429 owes the
 * `refused` line even when its headers say nothing. Never throws: an
 * observer must not break the response it observes.
 */
export function recordAnthropicUsage(
  response: HeaderReader,
  credentialDigest: string,
  httpStatus: number
): void {
  try {
    const reading = parseAnthropicUsageHeaders(response);
    // Nothing on the wire and not a refusal: nothing changes — no state, no line.
    if (reading === null && httpStatus !== NATIVE_REFUSAL_STATUS) return;

    const atMs = nowMs();
    // The entries nobody has read for over 12 h leave the state here (#1904
    // review); /health shows the state under the same rule.
    for (const [key, entry] of credentials) {
      if (isStale(entry, atMs)) credentials.delete(key);
    }
    const state = credentials.get(credentialDigest);
    if (reading === null) {
      // A refusal that says nothing: the line still names what little is known.
      emitLine(refusalLine(state?.slot ?? null, null));
      return;
    }

    const current = stateFor(credentialDigest, atMs);
    current.lastReadAtMs = atMs;
    applyTopLevel(current, reading, atMs);
    for (const window of ANTHROPIC_USAGE_WINDOWS) {
      const r = reading.windows[window];
      // absent from this response: the previous reading stands
      if (r) for (const line of windowLines(current, window, r, atMs)) emitLine(line);
    }
    if (httpStatus === NATIVE_REFUSAL_STATUS) emitLine(refusalLine(current.slot, reading));
  } catch {
    // Fail open. The response is served exactly as it would have been.
  }
}

/**
 * What the native handler calls after its fetch: one call, never throws, by
 * construction here and not by delegation. The key is a digest of the exact
 * credential value that left on the request. A request carrying none is
 * refused locally before the fetch (#296): should one reach it anyway, it is
 * not observed — no "anonymous" bucket is invented.
 */
export function observeAnthropicUsage(
  response: HeaderReader,
  requestHeaders: Record<string, string | undefined>,
  httpStatus: number
): void {
  try {
    const credential = requestHeaders.authorization ?? requestHeaders["x-api-key"];
    if (credential === undefined) return;
    recordAnthropicUsage(response, anthropicUsageCredentialDigest(credential), httpStatus);
  } catch {
    // Fail open.
  }
}

/**
 * The /health projection: one entry per credential READ in the last 12 h, in
 * first-seen order — numbers, status words and the claim; a field is omitted
 * while unknown (never guessed, never 0). A slot is an access token, renewed
 * several times a day: one machine can hold more than one entry — read the one
 * with the newest `readAtMs`.
 */
export function anthropicUsageHealth(): AnthropicUsageHealth {
  const out: AnthropicUsageCredentialHealth[] = [];
  const atMs = nowMs();
  for (const state of credentials.values()) {
    // The state's own rule: an entry nobody has read for over 12 h is not shown.
    if (isStale(state, atMs)) continue;
    const windows: AnthropicUsageCredentialHealth["windows"] = {};
    const readAtMs: AnthropicUsageCredentialHealth["readAtMs"] = { windows: {} };
    for (const window of ANTHROPIC_USAGE_WINDOWS) {
      const w = state.windows[window];
      if (!w || w.utilization === null || w.resetAt === null) continue;
      windows[window] = { utilization: w.utilization, resetAt: w.resetAt };
      readAtMs.windows[window] = {
        utilization: w.utilizationReadAtMs as number,
        resetAt: w.resetReadAtMs as number,
      };
    }
    out.push({
      slot: state.slot,
      windows,
      ...(state.status !== null && { status: state.status }),
      ...(state.resetAt !== null && { resetAt: state.resetAt }),
      ...(state.representativeClaim !== null && {
        representativeClaim: state.representativeClaim,
      }),
      readAtMs: {
        windows: readAtMs.windows,
        ...(state.statusReadAtMs !== null && { status: state.statusReadAtMs }),
        ...(state.resetAtReadAtMs !== null && { resetAt: state.resetAtReadAtMs }),
        ...(state.representativeClaimReadAtMs !== null && {
          representativeClaim: state.representativeClaimReadAtMs,
        }),
      },
    });
  }
  return { credentials: out };
}

/**
 * The key the native handler passes for the credential it authenticates with:
 * a truncated SHA-256 of the exact header value that leaves for
 * api.anthropic.com. The credential itself never enters the watcher's state.
 */
export function anthropicUsageCredentialDigest(credential: string): string {
  return createHash("sha256").update(credential).digest("hex").slice(0, 16);
}
