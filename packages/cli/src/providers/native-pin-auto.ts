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
 */

import { getResolver } from "./model-catalog-resolver.js";
import { getMemCatalogEntries } from "./catalog-resolvers/openrouter.js";
import type { SlimModelEntry } from "./all-models-cache.js";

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
  if (entry.aggregators?.some((a) => a.provider === "anthropic" && normalizeAnthropicModelId(a.externalId) === normalizedId)) {
    return true;
  }
  // Older disk caches predate `aggregators[]`; their v3 ingest still wrote
  // the direct-api source row.
  return normalizeAnthropicModelId(entry.sources["anthropic-api"]?.externalId ?? "") === normalizedId;
}

// ---------------------------------------------------------------------------
// Pin-override seam — read by resolveNativeModelPin on every request.
// ---------------------------------------------------------------------------

const _pinOverrides: Partial<Record<NativeFamily, string>> = {};

/** @internal test seam */
export function setNativePinOverridesForTests(o: Partial<Record<NativeFamily, string>> | null): void {
  for (const f of FAMILIES) delete _pinOverrides[f];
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

// ---------------------------------------------------------------------------
// Watch — periodic catalog check, notify by default, adopt on explicit opt-in.
// ---------------------------------------------------------------------------

export interface NativePinUpdate {
  family: NativeFamily;
  configured: string;
  newest: string;
  /** Which source carried the winning id. Default: the hosted slim catalog. */
  source?: "hosted" | "openrouter";
}

/**
 * #1854 — ids whose adoption rests on OpenRouter's public list alone, per family.
 *
 * The hosted catalog corroborates an id with a `provider:"anthropic"` aggregator
 * row; OpenRouter's public list carries no such row, so an id seen only there
 * may be one Anthropic refuses. Ids adopted that way are remembered here so the
 * native handler can roll the family back to its configured pin on the first
 * Anthropic `404 not_found_error` naming the id (and never re-adopt it).
 */
const _openRouterAdopted: Partial<Record<NativeFamily, string>> = {};
/** Ids Anthropic refused (404 on the adopted id): never re-adopted. */
const _refusedIds = new Set<string>();

/** @internal test seam */
export function resetOpenRouterAdoptionForTests(): void {
  for (const f of FAMILIES) delete _openRouterAdopted[f];
  _refusedIds.clear();
}

export const OPENROUTER_PUBLIC_MODELS_URL = "https://openrouter.ai/api/v1/models";

/**
 * Read OpenRouter's PUBLIC model list (no key) and return the raw ids
 * (`anthropic/claude-opus-5.6`, …). Bounded by `timeoutMs`, quiet on every
 * failure: a null answer keeps the configured pin, exactly like an unreachable
 * hosted catalog. This is the only new outbound call of #1854 — the watch
 * invokes it only while `CLAUDISH_NATIVE_PIN_AUTO` is set.
 */
export async function fetchOpenRouterPublicClaudeIds(timeoutMs: number): Promise<string[] | null> {
  try {
    const response = await fetch(OPENROUTER_PUBLIC_MODELS_URL, {
      signal: AbortSignal.timeout(timeoutMs),
      headers: { Accept: "application/json" },
    });
    if (!response.ok) return null;
    const payload = (await response.json()) as { data?: unknown };
    const data = payload?.data;
    if (!Array.isArray(data)) return null;
    return data.map((e) => String((e as { id?: unknown })?.id ?? "")).filter((s) => s.length > 0);
  } catch {
    return null;
  }
}

/**
 * Newest numeric `claude-<family>-…` id in OpenRouter's raw id list. Same
 * exclusions as the hosted selector: `-latest`, `:batch`, `:beta`, `-fast` and
 * preview suffixes never parse an all-numeric version; a non-Anthropic vendor
 * prefix is dropped by `normalizeAnthropicModelId`.
 */
export function findNewestOpenRouterFamilyMember(rawIds: string[] | null, family: NativeFamily): string | null {
  if (!rawIds) return null;
  let newest: string | null = null;
  for (const raw of rawIds) {
    const id = normalizeAnthropicModelId(raw);
    if (!id || familyOfClaudeId(id) !== family) continue;
    if (!versionSegments(id)) continue;
    if (newest === null || compareClaudeFamilyVersions(id, newest) > 0) newest = id;
  }
  return newest;
}

/**
 * #1854 / user decision 13/11 — an uncorroborated (OpenRouter-only) id may be
 * adopted only as a MINOR increment within the configured id's family AND major
 * version: `claude-opus-5-5` → `claude-opus-5-6`, never `claude-opus-5-5` →
 * `claude-opus-6-0`. The hosted (corroborated) path is unaffected.
 */
export function isSameMajorMinorUpgrade(configured: string, candidate: string): boolean {
  const a = versionSegments(configured);
  const b = versionSegments(candidate);
  if (!a || !b) return false;
  if (familyOfClaudeId(configured) !== familyOfClaudeId(candidate)) return false;
  return a[0] === b[0];
}

/**
 * Called by the native handler on an upstream refusal. Rolls the family back to
 * its configured pin when Anthropic answers 404 for an id adopted from
 * OpenRouter alone; the id is remembered as refused and is never adopted again.
 * Any other status, or an id the hosted catalog corroborated, leaves the pin
 * alone. Returns true when an override was dropped. Never throws.
 */
export function noteAnthropicModelNotFound(status: number, modelId: string, notify?: (line: string) => void): boolean {
  try {
    if (status !== 404 || !modelId) return false;
    const family = familyOfClaudeId(modelId);
    if (!family || _openRouterAdopted[family] !== modelId) return false;
    delete _openRouterAdopted[family];
    if (_pinOverrides[family] === modelId) delete _pinOverrides[family];
    _refusedIds.add(modelId);
    notify?.(
      `[NativePin] anthropic 404 on adopted '${modelId}': reverted ${family} to the configured pin; '${modelId}' will not be adopted again`
    );
    return true;
  } catch {
    return false;
  }
}

/**
 * Merge the hosted (corroborated) decision with OpenRouter's public list. The
 * hosted winner always stands; OpenRouter can only add a NEWER id, same family
 * and major version, and only while the gate is on (notify-only would announce
 * an id Anthropic may refuse without being able to roll it back).
 */
export function pickNativePinUpdatesWithOpenRouter(
  configured: Partial<Record<NativeFamily, string | undefined>> | undefined,
  hostedUpdates: NativePinUpdate[],
  rawIds: string[] | null,
  auto: boolean
): NativePinUpdate[] {
  const updates: NativePinUpdate[] = hostedUpdates.map((u) => ({ ...u, source: "hosted" }));
  if (!auto || !configured || !rawIds) return updates;
  for (const family of FAMILIES) {
    const raw = configured[family];
    if (!raw) continue;
    const normalized = normalizeAnthropicModelId(raw);
    if (!normalized || familyOfClaudeId(normalized) !== family) continue;
    const orNewest = findNewestOpenRouterFamilyMember(rawIds, family);
    if (!orNewest) continue;
    if (_refusedIds.has(orNewest)) continue;
    const hosted = updates.find((u) => u.family === family);
    if (hosted) {
      if (compareClaudeFamilyVersions(orNewest, hosted.newest) > 0 && isSameMajorMinorUpgrade(normalized, orNewest)) {
        hosted.newest = orNewest;
        hosted.source = "openrouter";
      }
      continue;
    }
    if (
      compareClaudeFamilyVersions(orNewest, normalized) > 0 &&
      isSameMajorMinorUpgrade(normalized, orNewest) &&
      _pinOverrides[family] !== orNewest
    ) {
      updates.push({ family, configured: normalized, newest: orNewest, source: "openrouter" });
    }
  }
  return updates;
}

/**
 * Pure decision: which configured native pins does the catalog know a newer
 * member for. Only families whose configured value is itself a `claude-<family>-`
 * id participate — a `modelMap.sonnet` pointing at a budget model is not this
 * mechanism's business, and is left untouched.
 */
export function pickNativePinUpdates(
  configured: Partial<Record<NativeFamily, string | undefined>> | undefined,
  entries: SlimModelEntry[] | null
): NativePinUpdate[] {
  // #1246 — an absent mapping is an empty decision, never a throw: this is the
  // exact read that killed the standalone proxy (`configured[family]` on
  // `undefined`, for a profile written without `models`).
  if (!configured || !entries) return [];
  const updates: NativePinUpdate[] = [];
  for (const family of FAMILIES) {
    const raw = configured[family];
    if (!raw) continue;
    const normalized = normalizeAnthropicModelId(raw);
    if (!normalized || familyOfClaudeId(normalized) !== family) continue;
    const newest = findNewestAnthropicFamilyMember(entries, family);
    if (!newest) continue; // no match keeps the configured value
    if (compareClaudeFamilyVersions(newest, normalized) > 0) {
      updates.push({ family, configured: normalized, newest });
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
  /** Test seam: catalog resolver to poll. Default: the registered openrouter one. */
  resolver?: { ensureReady(timeoutMs: number): Promise<void>; refreshCatalog(timeoutMs: number): Promise<unknown> };
  /**
   * #1854 — the watch's own read of OpenRouter's public list, injected so a
   * test file never depends on the network. Production callers leave it unset
   * and the real (bounded, quiet) fetcher runs. Present-but-null simulates an
   * unreachable source without any call.
   */
  openRouterIds?: string[] | null;
}

/**
 * Start the periodic native-pin check. First tick waits for the startup
 * catalog warm (no double fetch — `ensureReady` rides the in-flight promise),
 * later ticks refresh the shared catalog cache and evaluate against it.
 * Returns a stop function.
 */
export function startNativePinAutoWatch(
  configured: Partial<Record<NativeFamily, string | undefined>> | undefined,
  opts: NativePinAutoWatchOptions = {}
): () => void {
  const notify = opts.notify ?? ((line: string) => process.stderr.write(line + "\n"));
  const intervalMs =
    opts.intervalMs ??
    (Number(process.env.CLAUDISH_NATIVE_PIN_AUTO_INTERVAL_MS) > 0
      ? Number(process.env.CLAUDISH_NATIVE_PIN_AUTO_INTERVAL_MS)
      : 6 * 60 * 60 * 1000);

  // Dedup: notify once per (family, newest) — not once per tick.
  const lastNotified: Partial<Record<NativeFamily, string>> = {};

  const check = async (first: boolean): Promise<void> => {
    const resolver = opts.resolver ?? getResolver("openrouter");
    if (!resolver) return;
    try {
      if (first) await resolver.ensureReady(10_000);
      else await resolver.refreshCatalog(8_000);
    } catch {
      return; // catalog unreachable — keep configured, stay quiet
    }
    const auto = process.env.CLAUDISH_NATIVE_PIN_AUTO === "on"; // re-read per check
    const gated = process.env.CLAUDISH_NATIVE_PIN_AUTO; // any non-empty value arms the mechanism
    let updates: NativePinUpdate[];
    try {
      updates = pickNativePinUpdates(configured, getMemCatalogEntries());
      // #1854 — a second source: OpenRouter's public list (no key). Bounded and
      // quiet on failure. NO request at all while the gate is unset.
      if (gated) {
        const rawIds = opts.openRouterIds !== undefined ? opts.openRouterIds : await fetchOpenRouterPublicClaudeIds(8_000);
        updates = pickNativePinUpdatesWithOpenRouter(configured, updates, rawIds, auto);
      }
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
        if (_pinOverrides[u.family] !== u.newest) {
          _pinOverrides[u.family] = u.newest;
          if (u.source === "openrouter") _openRouterAdopted[u.family] = u.newest;
          else delete _openRouterAdopted[u.family];
          notify(
            `[NativePin] adopted newer anthropic ${u.family}: '${u.configured}' → '${u.newest}' (CLAUDISH_NATIVE_PIN_AUTO=on${u.source === "openrouter" ? ", source=openrouter" : ""})`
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
