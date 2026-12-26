/**
 * #1963 (C) — a stored key that its issuer REFUSES, said at startup instead of
 * sitting armed until an outage exercises it.
 *
 * Measured on ai-01, 23/12 21:30Z (#1963): a dead `OPENROUTER_API_KEY` had been
 * loaded by `loadStoredApiKeys()` (#1525) since startup — present, so the
 * credential filter kept OpenRouter in the `gpt-*` chain — and a 64.8 s
 * AUTONOMOUS episode turned 58 calls into the issuer's `401 "User not found."`.
 * The key was known-refused only because an operator probed it by hand the next
 * day. This is the probe that would have said it on the `[Keys]` line.
 *
 * Three rules, in the order they must never be broken:
 *   1. **OFF unless asked.** `CLAUDISH_STORED_KEY_PROBE` unset or empty = this
 *      module does nothing: no fetch, no env write, no line beyond the #1525
 *      one, `/health` unchanged. A startup probe that fired by default would
 *      put a network call in front of every seat's first answer.
 *   2. **Never hangs a start, never leaks a credential.** Bounded per key,
 *      run AFTER the server is listening, fire-and-forget. A line or a /health
 *      field names the VARIABLE (`OPENROUTER_API_KEY`) and the issuer's status
 *      — never the key, never a key fragment, never the issuer's message body
 *      (it can quote what was sent). The fingerprint an operator compares
 *      across seats is a 12-hex SHA-256 prefix, exactly the one the coordinator
 *      and ai-01 compared by hand on 24/12.
 *   3. **An observation, not an actuator.** No key is removed, no route is
 *      changed, no failover is armed: a refused key is a fact for the operator
 *      and the registry, and #1963 (A) already gives the caller a retryable
 *      answer while it stands.
 *
 * Only providers that publish a FREE read-only auth endpoint are probed (the
 * table below). A provider without one is not approximated by a paid call.
 */

import { createHash } from "node:crypto";
import { logStderr } from "../../logger.js";

/** Every line the probe writes starts with this; `grep -F '[KeyProbe]'` counts them. */
export const KEY_PROBE_PREFIX = "[KeyProbe]";

/**
 * One row per PROBEABLE stored variable. `url` is the provider's own read-only
 * auth endpoint; `auth` is how that endpoint expects the credential. Adding a
 * provider means adding a row here AND a test row — nothing else.
 */
export interface KeyProbeSpec {
  /** The variable's name — what a line and /health print. */
  name: string;
  /** The provider's read-only, free auth endpoint. */
  url: string;
  /** How the credential is presented. */
  auth: "bearer" | "x-api-key";
}

export const KEY_PROBE_SPECS: readonly KeyProbeSpec[] = [
  { name: "OPENROUTER_API_KEY", url: "https://openrouter.ai/api/v1/auth/key", auth: "bearer" },
];

/**
 * The outcome of one probe, in a closed vocabulary. `ok` and `refused` are
 * verdicts ON THE KEY; `inconclusive`, `unreachable` and `timeout` say that
 * there is none — none of the three may ever read as "the key is fine".
 */
export type KeyProbeVerdict = "ok" | "refused" | "inconclusive" | "unreachable" | "timeout";

export interface KeyProbeResult {
  /** The variable's name (never its value). */
  name: string;
  verdict: KeyProbeVerdict;
  /**
   * The issuer's HTTP status whenever one answered — `ok`, `refused` and
   * `inconclusive` all carry it (401 is the measured refusal). Absent only
   * when nobody answered: `unreachable` / `timeout`.
   */
  status?: number;
  /** First 12 hex of the SHA-256 of the probed key: the cross-seat comparison token. Never the key. */
  fingerprint: string;
  /** Wall-clock of the probe's end, epoch ms. */
  atMs: number;
}

/**
 * What an issuer's HTTP status says about the KEY — and what it does not.
 *
 *   - **2xx**: the endpoint read the credential and accepted it → `ok`.
 *   - **401 / 403**: `refused`. A 403 can come from an intermediary (a WAF, a
 *     geo block) rather than from the key: the status rides the line, so an
 *     operator reads it as "refused by something on the way" until confirmed.
 *   - **anything else** — a 400, a 404, a 429, a 5xx, a 3xx: the issuer (or
 *     something in front of it) answered, but not about the key →
 *     `inconclusive`, carrying the status.
 *
 * Review of #1978 (24/12): everything that was neither 401 nor 403 used to
 * read `ok`, so an issuer's 503 printed `<VAR>: ok HTTP 503` and `/health`
 * published `ok` — a probe built to stop a dead key from passing for a live
 * one vouched for a key it had not looked at.
 */
export function classifyIssuerStatus(status: number): KeyProbeVerdict {
  if (status === 401 || status === 403) return "refused";
  if (status >= 200 && status < 300) return "ok";
  return "inconclusive";
}

export function keyFingerprint(key: string): string {
  return createHash("sha256").update(key).digest("hex").slice(0, 12);
}

/** `CLAUDISH_STORED_KEY_PROBE` read per start: "1"/"true"/"yes" arms, everything else is off. */
export function storedKeyProbeEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return /^(1|true|yes)$/i.test(env.CLAUDISH_STORED_KEY_PROBE?.trim() ?? "");
}

/** The per-key bound, in ms. Default 5 000; `0` or garbage = the default (never unbounded). */
export function storedKeyProbeTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = (env.CLAUDISH_STORED_KEY_PROBE_TIMEOUT_MS ?? "").trim();
  if (raw === "") return 5_000;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 500 && n <= 30_000 ? n : 5_000;
}

/** The variables a start should probe: the known specs whose value is present and non-empty. */
export function storedKeyProbeTargets(env: NodeJS.ProcessEnv = process.env): KeyProbeSpec[] {
  return KEY_PROBE_SPECS.filter((s) => (env[s.name] ?? "").trim() !== "");
}

/** The one journal line of a result. Names, statuses, fingerprints — never a key, never a body. */
export function keyProbeLine(r: KeyProbeResult): string {
  const status = r.status === undefined ? "" : ` HTTP ${r.status}`;
  return `${KEY_PROBE_PREFIX} ${r.name}: ${r.verdict}${status} (key sha256:${r.fingerprint})`;
}

/**
 * Probe one stored key against its issuer. Never throws; the verdict is
 * "unreachable"/"timeout" when no issuer answered, so a dead network is not
 * read as a dead key, and "inconclusive" when an issuer answered without
 * saying anything about the key.
 */
export async function probeStoredKey(
  spec: KeyProbeSpec,
  key: string,
  timeoutMs: number,
  fetchImpl: typeof fetch = fetch
): Promise<KeyProbeResult> {
  const at = () => Date.now();
  const fingerprint = keyFingerprint(key);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  // A timer must not keep the process alive by itself: the probe is an
  // observation layered on a start, not a reason to stay up.
  (timer as { unref?: () => void }).unref?.();
  try {
    const headers: Record<string, string> =
      spec.auth === "bearer" ? { authorization: `Bearer ${key}` } : { "x-api-key": key };
    // `redirect: "manual"` (review 24/12): a followed redirect would carry the
    // credential to whichever origin answers — `Authorization` is dropped across
    // origins, `x-api-key` is not guaranteed to be. The 3xx comes back here
    // instead, and says nothing about the key: `inconclusive`.
    const res = await fetchImpl(spec.url, {
      method: "GET",
      headers,
      signal: controller.signal,
      redirect: "manual",
    });
    // The body is never read: an issuer's message can quote what was sent.
    try {
      await res.body?.cancel();
    } catch {
      /* a body that will not cancel is not a fact about the key */
    }
    const verdict = classifyIssuerStatus(res.status);
    return { name: spec.name, verdict, status: res.status, fingerprint, atMs: at() };
  } catch (err) {
    const aborted = controller.signal.aborted || (err as { name?: string })?.name === "AbortError";
    return {
      name: spec.name,
      verdict: aborted ? "timeout" : "unreachable",
      fingerprint,
      atMs: at(),
    };
  } finally {
    clearTimeout(timer);
  }
}

// ---- the process-wide snapshot /health reads ---------------------------------

/**
 * Where the armed probe stands — `keys: []` alone does not say (review 25/12):
 * `probing` (a pass is in flight — before the first call the /health field is
 * ABSENT, not `probing`), `done` (a pass
 * settled: `keys` holds its rows), `nothing-to-probe` (armed, but no probeable
 * stored key is present — `keys` stays empty FOR GOOD, it is not an in-flight
 * pass). Without the third value an operator read `keys: []` as "still
 * running" forever on a seat whose profile holds no probeable key.
 */
export type KeyProbePhase = "probing" | "done" | "nothing-to-probe";

let lastResults: KeyProbeResult[] = [];
let lastEnabled = false;
let lastPhase: KeyProbePhase = "probing";
let running = false;

/** Reset the snapshot (tests). */
export function __resetStoredKeyProbe(): void {
  lastResults = [];
  lastEnabled = false;
  lastPhase = "probing";
  running = false;
}

/**
 * The /health field. ABSENT when the probe was never armed on this process —
 * "not measured" must not read as "all keys fine". When armed: `phase` says
 * where the pass stands, and `keys` holds the last result per variable (empty
 * while `probing`, or for good when `nothing-to-probe`).
 */
export function storedKeyProbeHealth():
  | { storedKeyProbe: { enabled: boolean; phase: KeyProbePhase; keys: KeyProbeResult[] } }
  | Record<string, never> {
  if (!lastEnabled) return {};
  return { storedKeyProbe: { enabled: true, phase: lastPhase, keys: lastResults } };
}

/**
 * Run the probe once, in the background, over the stored keys that are present
 * and probeable. Returns immediately: the start never waits on an issuer. One
 * pass at a time (a second call while one is in flight is a no-op), and the
 * results land in the snapshot /health reads.
 */
export function startStoredKeyProbe(
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch
): void {
  lastEnabled = storedKeyProbeEnabled(env);
  if (!lastEnabled || running) return;
  const targets = storedKeyProbeTargets(env);
  if (targets.length === 0) {
    lastResults = [];
    lastPhase = "nothing-to-probe";
    return;
  }
  lastPhase = "probing";
  const timeoutMs = storedKeyProbeTimeoutMs(env);
  running = true;
  void (async () => {
    try {
      // Sequential on purpose: a start is the wrong moment to open a burst of
      // parallel egress, and the list is a handful of names at most.
      const results: KeyProbeResult[] = [];
      for (const spec of targets) {
        const key = env[spec.name] ?? "";
        const r = await probeStoredKey(spec, key, timeoutMs, fetchImpl);
        results.push(r);
        // One line per key; a REFUSAL is the line that must not be missed, and
        // an INCONCLUSIVE one must never be skimmed as "ok".
        const line = keyProbeLine(r);
        if (r.verdict === "refused") {
          logStderr(
            `${line} — the issuer refuses this stored key; it stays in the chain until removed (see #1963)`
          );
        } else if (r.verdict === "inconclusive") {
          logStderr(`${line} — no verdict on this key: the issuer answered, but not about it`);
        } else {
          logStderr(line);
        }
      }
      lastResults = results;
      lastPhase = "done";
    } catch {
      // The probe observes; it can never take a start down with it.
    } finally {
      running = false;
    }
  })();
}
