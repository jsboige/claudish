/**
 * Countable trace of proxy-key refusals (the 401 of proxy-auth.ts), and of the
 * exempt-lane counterpart: an Anthropic request that PRESENTED a proxy
 * credential which did not match.
 *
 * Until now the 401 "invalid proxy authentication" left nothing behind: no
 * capture (the route never runs), no log line. A seat failing to authenticate
 * was invisible from the hub — the only evidence lived on the client, and an
 * "auth trouble" report from a machine could not be checked against the hub
 * at the reported minute (27/11, po-2026).
 *
 * One marker line per bucket per interval, through logStderr (the hub runs
 * with debug off, where log() is file-only — #212 lesson):
 *
 *   [ProxyAuth] refused 401 bucket=<b> n=<cumulative> used=<header> present=<headers> model=<id>
 *   [ProxyAuth] exempt key mismatch bucket=<b> n=<cumulative> used=<header> present=<headers> model=<id>
 *
 * - bucket: same rule as the #439 rotation tracker (`proxyKeyAuthBucket`) —
 *   the machine header, else the User-Agent product token, else `unknown`.
 * - used: which header the middleware read the credential from, with the
 *   middleware's own precedence (x-proxy-key > x-api-key > authorization);
 *   `none` when no credential was sent at all.
 * - present: every credential-carrying header on the request, by NAME.
 * - model: the requested id when it is a short inert token, else `other`.
 *
 * The `exempt key mismatch` line exists for the 04/12 shape: a seat whose
 * client still sends the PREVIOUS cluster key after a rotation. The native
 * lane admits such a request (the exemption is #412's), the keyless mark is
 * set, and the request is refused later at resolution — leaving, before this
 * line, no trace at the door that a WRONG key was presented rather than none.
 * It fires only when `x-proxy-key` or `x-api-key` was sent: a bare
 * `authorization` is the client's own Anthropic login, which the exemption
 * exists to pass through (#412), and counting it would flag every OAuth seat.
 *
 * Never key material: no value, no prefix, no length, no fingerprint — a
 * refusal log must not become a key oracle for whoever reads `docker logs`.
 * State is in-memory and bounded (MAX_BUCKETS per family); a restart resets
 * the counts. The bound has a known cost: an unauthenticated client can mint
 * MAX_BUCKETS machine names, after which every NEW bucket (a real seat
 * included) counts under `overflow` until the process restarts. The line still
 * says `bucket=overflow`, so a reader knows the attribution was lost, not
 * wrong.
 */

import { proxyKeyAuthBucket } from "../../handlers/shared/proxy-key-rotation.js";
import { logStderr } from "../../logger.js";

/** At most one marker per bucket per minute — enough to date a report, not an echo. */
export const REFUSAL_MARKER_INTERVAL_MS = 60 * 1000;

/** A hostile client could mint machine headers; the map must stay bounded. */
const MAX_BUCKETS = 256;
const OVERFLOW_BUCKET = "overflow";

/** Model ids reach a log line: keep them inert (provider@model, [1m], paths). */
const MODEL_SAFE = /^[A-Za-z0-9._:@/\[\]-]{1,80}$/;

interface RefusalBucket {
  count: number;
  lastMarkerAt: number;
}

const buckets = new Map<string, RefusalBucket>();
const exemptBuckets = new Map<string, RefusalBucket>();

export interface RefusalHeaders {
  "x-proxy-key"?: string;
  "x-api-key"?: string;
  authorization?: string;
  "x-claudish-machine"?: string;
  "user-agent"?: string;
}

function usedHeader(h: RefusalHeaders): string {
  // Mirrors `provided = proxyKeyHeader || apiKeyHeader || bearerToken`.
  if (h["x-proxy-key"]) return "x-proxy-key";
  if (h["x-api-key"]) return "x-api-key";
  if (h.authorization)
    return h.authorization.startsWith("Bearer ") ? "authorization-bearer" : "authorization";
  return "none";
}

function presentHeaders(h: RefusalHeaders): string {
  const names = (["x-proxy-key", "x-api-key", "authorization"] as const).filter((n) => !!h[n]);
  return names.length > 0 ? names.join("+") : "none";
}

function safeModel(model: unknown): string {
  if (typeof model !== "string" || model.length === 0) return "none";
  return MODEL_SAFE.test(model) ? model : "other";
}

/**
 * Count one event in `map` and say whether a marker is due for its bucket.
 * Returns the bucket and its entry when due, null when rate-limited.
 */
function bump(
  map: Map<string, RefusalBucket>,
  headers: RefusalHeaders,
  now: number
): { bucket: string; entry: RefusalBucket } | null {
  let bucket = proxyKeyAuthBucket({
    "x-claudish-machine": headers["x-claudish-machine"],
    "user-agent": headers["user-agent"],
  });
  if (!map.has(bucket) && map.size >= MAX_BUCKETS) bucket = OVERFLOW_BUCKET;
  const entry = map.get(bucket) ?? { count: 0, lastMarkerAt: Number.NEGATIVE_INFINITY };
  entry.count += 1;
  map.set(bucket, entry);
  if (now - entry.lastMarkerAt < REFUSAL_MARKER_INTERVAL_MS) return null;
  entry.lastMarkerAt = now;
  return { bucket, entry };
}

/**
 * Count one refusal and, when one is due for this bucket, log the marker
 * through logStderr. Returns the marker line it logged, else null. Never throws.
 */
export function noteProxyAuthRefusal(
  headers: RefusalHeaders,
  model: unknown,
  now: number = Date.now()
): string | null {
  try {
    const due = bump(buckets, headers, now);
    if (!due) return null;
    const line =
      `[ProxyAuth] refused 401 bucket=${due.bucket} n=${due.entry.count}` +
      ` used=${usedHeader(headers)} present=${presentHeaders(headers)} model=${safeModel(model)}`;
    logStderr(line);
    return line;
  } catch {
    return null;
  }
}

/**
 * The exempt lane's counterpart: an Anthropic request that presented a proxy
 * credential (`x-proxy-key` / `x-api-key`) which did not match. Journal only —
 * it changes no decision. Returns the marker line, else null. Never throws.
 *
 * A bare `authorization` never produces one: that is the client's own login,
 * which the exemption is for (#412). This is the 04/12 stale-key signature.
 */
export function noteExemptKeyMismatch(
  headers: RefusalHeaders,
  model: unknown,
  now: number = Date.now()
): string | null {
  try {
    const used = usedHeader(headers);
    if (used !== "x-proxy-key" && used !== "x-api-key") return null;
    const due = bump(exemptBuckets, headers, now);
    if (!due) return null;
    const line =
      `[ProxyAuth] exempt key mismatch bucket=${due.bucket} n=${due.entry.count}` +
      ` used=${used} present=${presentHeaders(headers)} model=${safeModel(model)}`;
    logStderr(line);
    return line;
  } catch {
    return null;
  }
}

/** Cumulative refusals per bucket since process start (tests; a future /health field). */
export function proxyAuthRefusalCounts(): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [bucket, entry] of buckets) out[bucket] = entry.count;
  return out;
}

/** Cumulative exempt-lane mismatches per bucket (tests). */
export function proxyAuthExemptMismatchCounts(): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [bucket, entry] of exemptBuckets) out[bucket] = entry.count;
  return out;
}

/** Test-only: module state is process-wide. */
export function _resetProxyAuthRefusalsForTest(): void {
  buckets.clear();
  exemptBuckets.clear();
}
