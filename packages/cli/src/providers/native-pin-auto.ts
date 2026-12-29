/**
 * #219 — auto-resolve the newest Anthropic model for the native pin.
 *
 * `modelMap.opus` pins the version served on the native lane (#218), but the
 * version is a hand-edited config value: Opus 5.5 shipped 2026-09-22 and the
 * table was updated the same day, by hand. The hub holds no Anthropic
 * credential (0 non-empty keys measured 2026-09-22), so it cannot ask
 * Anthropic's own `/v1/models` — but it already consumes the hosted slim
 * catalog (contract v3, #254), whose entries carry a corroborated
 * `aggregators[]` index with `provider:"anthropic"` rows and release dates.
 *
 * Two modes, one gate (`CLAUDISH_NATIVE_PIN_AUTO`, re-read every check so the
 * fleet can flip it without restarting the proxy that is keeping everyone
 * working):
 *
 *   unset/"off" (default) — detect + notify. A periodic catalog check logs a
 *   greppable line when the catalog knows a newer family member than the one
 *   `modelMap` names. Catches the release the day it lands, changes nothing.
 *   "on" — adopt: the resolved id becomes the pin for that family.
 *
 * A resolution failure (catalog unreachable, no match) keeps the configured
 * value — never un-pins, never guesses. Once adopted, an override survives a
 * later catalog failure on purpose: reverting to the older configured id would
 * be an un-pin.
 *
 * #1854 — the hosted catalog alone was blind on 2026-12-21: 77 min after
 * Opus 5.6 was public it still knew 5.5 as the newest, while OpenRouter's
 * public model list already carried 5.6. With the gate on, each check reads
 * both; with the gate off, nothing new leaves the process. The second source
 * has no direct-Anthropic row to corroborate it, so Anthropic's own answer is
 * the judge: a 404 `not_found_error` naming the adopted id takes the pin back
 * (`pinAfterModelRefusal`) and that id is not adopted again by this process.
 *
 * v14 adaptation (row 3, Epic #641): main reads the catalog through
 * `model-catalog-resolver.ts` / `catalog-resolvers/openrouter.ts`, which this
 * base does not carry; its own `catalog-client.ts` is the same job —
 * `ensureCatalogReady` rides the in-flight startup warm exactly like main's
 * `ensureReady(10_000)`, `refreshCatalog` has the same name and shape, and
 * `getCatalogEntries()` is main's `getMemCatalogEntries()`. Only those two
 * seams differ; the selection logic below is byte-faithful to main.
 */

import type { SlimModelEntry } from "./all-models-cache.js";
import { ensureCatalogReady, getCatalogEntries, refreshCatalog } from "./catalog-client.js";
import { allConnections } from "./content-use.js";

export type NativeFamily = "opus" | "sonnet" | "haiku" | "fable";

const FAMILIES: readonly NativeFamily[] = ["opus", "sonnet", "haiku", "fable"];

const FAMILY_RE = /^claude-(opus|sonnet|haiku|fable)-/;

/**
 * Turn any catalog-facing spelling of a Claude id into the Anthropic-API one.
 *
 * The OpenRouter catalog writes the version with DOTS
 * (`anthropic/claude-opus-5.5`); the Anthropic API wants DASHES
 * (`claude-opus-5-5`). A naive strip-the-vendor-prefix copy produces an id
 * Anthropic rejects — and since #218 that id would be pinned onto every
 * native request, i.e. a fleet-wide outage caused by the updater itself.
 * The dash spelling and a bare (unprefixed) id pass through unchanged.
 *
 * Returns null for anything that is not a `claude-<family>-…` id — callers
 * treat that as "do not touch".
 */
export function normalizeAnthropicModelId(raw: string): string | null {
  let id = raw.trim();
  if (id.startsWith("~")) id = id.slice(1);
  if (id.startsWith("anthropic/")) id = id.slice("anthropic/".length);
  const m = FAMILY_RE.exec(id);
  if (!m) return null;
  const version = id.slice(m[0].length).replace(/\./g, "-");
  return `${m[0]}${version}`;
}

/**
 * Numeric version comparator for `claude-<family>-X-Y` ids.
 *
 * Lexicographic comparison lies here: `4.10 > 4.8` as numbers but "4-10" <
 * "4-8" as strings. Segments compare numerically; when one version is a
 * strict prefix of the other, the longer one wins (5-5 > 5, the same way
 * 5.5 > 5). Returns 0 for ids whose version is not all-numeric — the
 * selector never feeds it those, but the comparator must not guess.
 */
export function compareClaudeFamilyVersions(a: string, b: string): number {
  const va = versionSegments(a);
  const vb = versionSegments(b);
  if (!va || !vb) return 0;
  const n = Math.max(va.length, vb.length);
  for (let i = 0; i < n; i++) {
    const sa = va[i] ?? 0;
    const sb = vb[i] ?? 0;
    if (sa !== sb) return sa - sb;
  }
  return va.length - vb.length;
}

function versionSegments(id: string): number[] | null {
  const m = FAMILY_RE.exec(id);
  if (!m) return null;
  const parts = id.slice(m[0].length).split("-");
  if (parts.length === 0 || parts.some((p) => !/^\d+$/.test(p))) return null;
  return parts.map(Number);
}

function familyOfClaudeId(id: string): NativeFamily | null {
  const m = FAMILY_RE.exec(id);
  return m ? (m[1] as NativeFamily) : null;
}

/**
 * Newest member of one Claude family in the catalog, corroborated by a
 * direct-Anthropic aggregator row.
 *
 * Excludes by construction the decoys measured in the live v3 catalog:
 * `~anthropic/claude-opus-latest` (an OpenRouter alias — Anthropic has no
 * floating `-latest`, dateless ids are pinned snapshots, and pinning that
 * alias would 404), `:batch` variants, and the other families (Fable is a
 * separate family in the same catalog). A numeric-only version pattern does
 * all of it: `-latest` and preview suffixes never parse, `:` never matches.
 */
export function findNewestAnthropicFamilyMember(
  entries: SlimModelEntry[],
  family: NativeFamily
): string | null {
  let newest: string | null = null;
  for (const entry of entries) {
    const id = normalizeAnthropicModelId(entry.modelId);
    if (!id || familyOfClaudeId(id) !== family) continue;
    if (!versionSegments(id)) continue; // -latest / preview / suffixed decoys
    if (!hasAnthropicCorroboration(entry, id)) continue;
    if (newest === null || compareClaudeFamilyVersions(id, newest) > 0) newest = id;
  }
  return newest;
}

function hasAnthropicCorroboration(entry: SlimModelEntry, normalizedId: string): boolean {
  // v14 differences from main, on this base's own vocabulary: its
  // SlimModelEntry carries no `sources` field (main's fallback for
  // pre-aggregators disk caches), and the corroborating row spells the vendor
  // `sourceProviderId` and the wire id `externalModelId` (main: `provider` /
  // `externalId`). The connections are read through `allConnections`
  // (content-use.ts), not by touching `aggregators[]` here: that reader merges
  // the opt-in connections the catalog split moved out (`splitOptInConnections`)
  // — so a corroborating anthropic row is never hidden by the split — and G1
  // (`content-use.test.ts`) gates every direct `aggregators[]` read behind an
  // architecture-reviewed allowlist. Consuming the canonical reader is the
  // review-free path, and it is also the only spelling.
  return allConnections(entry).some(
    (a) =>
      a.sourceProviderId === "anthropic" &&
      normalizeAnthropicModelId(a.externalModelId ?? "") === normalizedId
  );
}

// ---------------------------------------------------------------------------
// Pin-override seam — read by resolveNativeModelPin on every request.
// ---------------------------------------------------------------------------

const _pinOverrides: Partial<Record<NativeFamily, string>> = {};

/** Adopted id → the id it replaced (the configured one, or an earlier adoption). */
const _replacedBy = new Map<string, string>();

/** Adopted id Anthropic refused → the id now served in its place. */
const _refused = new Map<string, string>();

/** @internal test seam */
export function setNativePinOverridesForTests(
  o: Partial<Record<NativeFamily, string>> | null
): void {
  for (const f of FAMILIES) delete _pinOverrides[f];
  _replacedBy.clear();
  _refused.clear();
  if (o) Object.assign(_pinOverrides, o);
}

/**
 * Apply the adopted override to a resolved role target. Without an override
 * for that family (the default — gate unset, or catalog never resolved) the
 * target passes through byte-identical. An opus override never re-points a
 * fable or sonnet pin.
 */
export function applyNativePinOverride(roleTarget: string): string {
  const family = familyOfClaudeId(roleTarget);
  return family && _pinOverrides[family] ? _pinOverrides[family]! : roleTarget;
}

/**
 * #1854 — the id to resend when Anthropic answered that it does not know the
 * pinned one, or null when this answer is not ours to repair.
 *
 * Only an id this module ADOPTED qualifies: a configured pin that 404s is the
 * operator's to fix, and hiding it behind another version would hide the
 * mistake. `provider@id` spellings are never repaired either — the client named
 * a lane and an exact model (#1427, #1855). The body must be Anthropic's own
 * `not_found_error` AND name the id, so a 404 about anything else (a file, a
 * container, a wrong base URL) never moves a pin.
 *
 * The withdrawal is process-wide and lasts until a restart: one credential
 * without access to the new model is enough to trigger it, and the fleet then
 * stays on the older id — the safe direction.
 */
export async function pinAfterModelRefusal(
  requestedModel: string,
  pinnedModel: string,
  response: Response,
  notify: (line: string) => void = (line) => process.stderr.write(line + "\n")
): Promise<string | null> {
  if (response.status !== 404 || requestedModel.includes("@")) return null;
  // A request already in flight when the pin was withdrawn gets the same answer.
  const replacement = _refused.get(pinnedModel) ?? _replacedBy.get(pinnedModel);
  if (!replacement) return null;
  let error: { type?: unknown; message?: unknown } | undefined;
  try {
    error = ((await response.clone().json()) as { error?: typeof error }).error;
  } catch {
    return null; // not Anthropic's envelope
  }
  if (error?.type !== "not_found_error" || !String(error.message ?? "").includes(pinnedModel))
    return null;
  if (!_refused.has(pinnedModel)) {
    _refused.set(pinnedModel, replacement);
    const family = familyOfClaudeId(pinnedModel);
    if (family && _pinOverrides[family] === pinnedModel) {
      if (_replacedBy.has(replacement)) _pinOverrides[family] = replacement;
      else delete _pinOverrides[family];
    }
    notify(
      `[NativePin] anthropic refused the adopted '${pinnedModel}' (404 not_found_error): pin back to '${replacement}', not adopted again before a restart`
    );
  }
  return replacement;
}

// ---------------------------------------------------------------------------
// Watch — periodic catalog check, notify by default, adopt on explicit opt-in.
// ---------------------------------------------------------------------------

const OPENROUTER_MODELS_URL = "https://openrouter.ai/api/v1/models";
const OPENROUTER_TIMEOUT_MS = 8_000;

/**
 * #1854 — the plain `anthropic/claude-<family>-<version>` ids of OpenRouter's
 * public model list, in Anthropic spelling. No credential, no identity: the
 * same unauthenticated read `mcp-models-list.ts` makes. Every failure is an
 * empty list — a silent source must never cost the check its other one.
 *
 * Same version filter as the hosted catalog, plus one: a dated snapshot
 * (`claude-opus-5-20260901`) is dropped, because its date segment would rank
 * above every real version.
 */
export async function fetchOpenRouterAnthropicIds(
  timeoutMs = OPENROUTER_TIMEOUT_MS
): Promise<string[]> {
  try {
    const res = await fetch(OPENROUTER_MODELS_URL, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return [];
    const { data } = (await res.json()) as { data?: { id?: unknown }[] };
    const ids: string[] = [];
    for (const row of data ?? []) {
      if (typeof row?.id !== "string") continue;
      const id = normalizeAnthropicModelId(row.id);
      // Narrowed by an early exit, not by `id && ...`: that expression types
      // as `"" | number[] | null`, which `?.` cannot narrow to an array.
      if (!id) continue;
      const version = versionSegments(id);
      if (version?.every((n) => n < 1_000)) ids.push(id);
    }
    return ids;
  } catch {
    return [];
  }
}

export interface NativePinUpdate {
  family: NativeFamily;
  configured: string;
  newest: string;
  /** Which list knew `newest`; the hosted catalog wins a tie. */
  source: "catalog" | "openrouter";
}

/**
 * Pure decision: which configured native pins does the catalog know a newer
 * member for. Only families whose configured value is itself a `claude-<family>-`
 * id participate — a `modelMap.sonnet` pointing at a budget model is not this
 * mechanism's business, and is left untouched.
 */
export function pickNativePinUpdates(
  configured: Partial<Record<NativeFamily, string | undefined>> | undefined,
  entries: SlimModelEntry[] | null,
  openRouterIds: readonly string[] = []
): NativePinUpdate[] {
  // #1246 — an absent mapping is an empty decision, never a throw: this is the
  // exact read that killed the standalone proxy (`configured[family]` on
  // `undefined`, for a profile written without `models`).
  if (!configured) return [];
  const updates: NativePinUpdate[] = [];
  for (const family of FAMILIES) {
    const raw = configured[family];
    if (!raw) continue;
    const normalized = normalizeAnthropicModelId(raw);
    if (!normalized || familyOfClaudeId(normalized) !== family) continue;
    let newest = entries ? findNewestAnthropicFamilyMember(entries, family) : null;
    if (newest && _refused.has(newest)) newest = null;
    let source: NativePinUpdate["source"] = "catalog";
    for (const id of openRouterIds) {
      if (familyOfClaudeId(id) !== family || _refused.has(id)) continue;
      if (newest !== null && compareClaudeFamilyVersions(id, newest) <= 0) continue;
      newest = id;
      source = "openrouter";
    }
    if (!newest) continue; // no match keeps the configured value
    if (compareClaudeFamilyVersions(newest, normalized) > 0) {
      updates.push({ family, configured: normalized, newest, source });
    }
  }
  return updates;
}

export interface NativePinAutoWatchOptions {
  /** Sink for the countable marker lines. Default: process.stderr. */
  notify?: (line: string) => void;
  /** Check interval. Default 6h; `CLAUDISH_NATIVE_PIN_AUTO_INTERVAL_MS` overrides. */
  intervalMs?: number;
  /** Delay before the first check (waits for the startup warm). Default 30s. */
  firstDelayMs?: number;
  /** Test seam: catalog accessors to poll. Default: this base's catalog-client. */
  resolver?: {
    ensureReady(timeoutMs: number): Promise<void>;
    refreshCatalog(timeoutMs: number): Promise<unknown>;
  };
  /** Test seam: the second source, read only while the gate is on. */
  openRouterIds?: () => Promise<string[]>;
}

/** v14 adapter: the catalog-client accessors behind main's resolver shape. */
const defaultResolver = {
  ensureReady: (timeoutMs: number) => ensureCatalogReady(timeoutMs),
  refreshCatalog: (timeoutMs: number) => refreshCatalog(timeoutMs),
};

/**
 * Start the periodic native-pin check. First tick waits for the startup
 * catalog warm (no double fetch — `ensureCatalogReady` rides the in-flight
 * promise), later ticks refresh the shared catalog cache and evaluate against
 * it. Returns a stop function.
 */
export function startNativePinAutoWatch(
  configured: Partial<Record<NativeFamily, string | undefined>> | undefined,
  opts: NativePinAutoWatchOptions = {}
): () => void {
  const notify = opts.notify ?? ((line: string) => process.stderr.write(`${line}\n`));
  const intervalMs =
    opts.intervalMs ??
    (Number(process.env.CLAUDISH_NATIVE_PIN_AUTO_INTERVAL_MS) > 0
      ? Number(process.env.CLAUDISH_NATIVE_PIN_AUTO_INTERVAL_MS)
      : 6 * 60 * 60 * 1000);

  // Dedup: notify once per (family, newest) — not once per tick.
  const lastNotified: Partial<Record<NativeFamily, string>> = {};

  const check = async (first: boolean): Promise<void> => {
    const auto = process.env.CLAUDISH_NATIVE_PIN_AUTO === "on"; // re-read per check
    const resolver = opts.resolver ?? defaultResolver;
    let catalogRead = true;
    try {
      if (first) await resolver.ensureReady(10_000);
      else await resolver.refreshCatalog(8_000);
    } catch {
      catalogRead = false; // unreachable — stay quiet, the second source may still answer
    }
    // #1854 — the second source is read only while the gate is on: with the
    // gate off, nothing new leaves the process.
    const openRouterIds = auto
      ? await (opts.openRouterIds ?? fetchOpenRouterAnthropicIds)().catch(() => [])
      : [];
    let updates: NativePinUpdate[];
    try {
      updates = pickNativePinUpdates(
        configured,
        catalogRead ? getCatalogEntries() : null,
        openRouterIds
      );
    } catch (err) {
      // #1246 — this runs under `void check(...)`: a throw here is an unhandled
      // rejection, and the process goes with it, after it already answered
      // /health. The evaluation is announced and the next tick still runs.
      notify(
        `[NativePin] check failed, keeping the configured pins: ${err instanceof Error ? err.message : String(err)}`
      );
      return;
    }
    for (const u of updates) {
      if (auto) {
        // The configured value never changes, so the update re-detects every
        // tick — announce the adoption only when the override actually moves.
        // It moves UP only: a tick where the source that knew the newest id is
        // silent must not take the pin back to what the other one knows.
        const served = _pinOverrides[u.family] ?? u.configured;
        if (compareClaudeFamilyVersions(u.newest, served) > 0) {
          _replacedBy.set(u.newest, served);
          _pinOverrides[u.family] = u.newest;
          notify(
            `[NativePin] adopted newer anthropic ${u.family}: '${u.configured}' → '${u.newest}' (CLAUDISH_NATIVE_PIN_AUTO=on, source=${u.source})`
          );
          lastNotified[u.family] = u.newest;
        }
      } else if (lastNotified[u.family] !== u.newest) {
        notify(
          `[NativePin] newer anthropic ${u.family} available: configured='${u.configured}' catalog='${u.newest}' (notify-only — set CLAUDISH_NATIVE_PIN_AUTO=on to adopt)`
        );
        lastNotified[u.family] = u.newest;
      }
    }
  };

  const firstTimer = setTimeout(() => void check(true), opts.firstDelayMs ?? 30_000);
  firstTimer.unref?.();
  const interval = setInterval(() => void check(false), intervalMs);
  interval.unref?.();
  return () => {
    clearTimeout(firstTimer);
    clearInterval(interval);
  };
}
