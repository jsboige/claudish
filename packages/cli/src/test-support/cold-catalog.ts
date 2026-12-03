/**
 * Force a COLD cloud-models catalog for one test's window (review 2026-12-03, #1371).
 *
 * WHY: `ensureCatalogReady` (providers/catalog-client.ts:612) returns BEFORE
 * making any request when `isCatalogWarm()` is true, or when the v3 disk cache
 * at `ALL_MODELS_CACHE_PATH` carries entries. Both are PROCESS state. In the
 * `rest` shard every file shares one bun process, so a file that completed a
 * successful refresh — `refreshCatalog` sets `_memCache` on success whatever
 * `cachePath` was used — or that left a v3 cache in the sandbox home makes an
 * explicit target's step 2b skip its dial entirely. A test that counts that dial
 * then reads 0 on a shared runner and 1 on a fresh one: measured on run
 * 47001356757 (macOS 3/3, both hermeticity oracles `Received: 0`) against a
 * green isolated run on the same head.
 *
 * A test using this still asserts the precondition itself (`isCatalogWarm()` /
 * `readAllModelsCache()`) BEFORE counting: the helper removes the leak, the
 * assertion proves it was removed, and a future warmer inside the same file
 * cannot silently turn the counter oracle into a tautology.
 *
 * The window is restored exactly as found — disk bytes and both env overrides —
 * so a cache a LATER file legitimately reads is untouched.
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { ALL_MODELS_CACHE_PATH, _clearAllModelsCacheMemo } from "../providers/all-models-cache.js";
import { _resetCatalogClient } from "../providers/catalog-client.js";

/**
 * Make the catalog cold for the current test and return the restore function.
 *
 * Removes, and restores afterwards:
 * - the in-memory catalog (`_resetCatalogClient`) — a success with ANY
 *   `cachePath` populates it;
 * - the default-path v3 cache (`ALL_MODELS_CACHE_PATH`) — the disk half of
 *   `ensureCatalogReady`'s short-circuit, plus the mtime-keyed read memo;
 * - `CLAUDISH_CATALOG_URL` — a leaked override aims the dial at a host the
 *   calling file's stub does not answer, so the counter would stay at 0 for an
 *   unrelated reason;
 * - `CLAUDISH_DISABLE_CATALOG_WARM` — set to `1`, `refreshCatalog` returns
 *   `fetch_failed/disabled` WITHOUT dialling.
 */
export function forceColdCatalogWindow(): () => void {
  const diskCache = existsSync(ALL_MODELS_CACHE_PATH) ? readFileSync(ALL_MODELS_CACHE_PATH) : null;
  const catalogUrl = process.env.CLAUDISH_CATALOG_URL;
  const warmDisabled = process.env.CLAUDISH_DISABLE_CATALOG_WARM;

  _resetCatalogClient();
  if (diskCache) rmSync(ALL_MODELS_CACHE_PATH, { force: true });
  _clearAllModelsCacheMemo();
  delete process.env.CLAUDISH_CATALOG_URL;
  delete process.env.CLAUDISH_DISABLE_CATALOG_WARM;

  return () => {
    _resetCatalogClient();
    if (diskCache) {
      mkdirSync(dirname(ALL_MODELS_CACHE_PATH), { recursive: true });
      writeFileSync(ALL_MODELS_CACHE_PATH, diskCache);
    }
    if (catalogUrl === undefined) delete process.env.CLAUDISH_CATALOG_URL;
    else process.env.CLAUDISH_CATALOG_URL = catalogUrl;
    if (warmDisabled === undefined) delete process.env.CLAUDISH_DISABLE_CATALOG_WARM;
    else process.env.CLAUDISH_DISABLE_CATALOG_WARM = warmDisabled;
    _clearAllModelsCacheMemo();
  };
}
