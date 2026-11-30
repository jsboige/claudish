/**
 * Pins for the catalog network guard (armed by the test preload BEFORE any
 * test file — the state under test is therefore the run's own fetch chain).
 *
 * The upstream-cause reproduction (#1133 follow-up, measured 2026-11-21):
 * with the guard REMOVED from the preload, a test's warm does a REAL network
 * fetch (~6.4 s measured) and leaves the live catalog in process-global
 * memory — the leak that reddened main's Group 1 cold-start case at
 * 844710aec. The mutation proof therefore needs network; offline it stays
 * green vacuously (documented — CI, where the original red lived, has
 * network).
 *
 * v14 adaptation (#641 R1): main pins its OpenRouter resolver's warm
 * (`OpenRouterCatalogResolver.warmCache()` → a memory catalog). This base has
 * no resolver module; its warm is `refreshCatalog` (`providers/catalog-client.ts`),
 * so the third pin below is taken on THAT path: under the guard the refresh
 * fails closed on its FIRST page and writes nothing — not to memory, not to
 * disk. The other three pins are main's, unchanged: they read the guard alone.
 * `firebaseCatalogUrl()` (main's resolver) is gone with its module; the host
 * refused here is the one this base's own sources dial
 * (`FIREBASE_BASE_URL` in `model-loader.ts`, `DEFAULT_CATALOG_URL` in
 * `catalog-client.ts`).
 */
import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _resetCatalogClient, isCatalogWarm, refreshCatalog } from "../providers/catalog-client.js";
import { CATALOG_GUARD_MESSAGE, catalogGuardBlockedCount } from "./catalog-network-guard.js";

const REAL_CATALOG_URL =
  "https://us-central1-claudish-6da10.cloudfunctions.net/queryModels?status=active&catalog=slim&limit=1000";

describe("catalog network guard (#1133 upstream — the real-catalog leak class)", () => {
  test("a fetch to the REAL catalog endpoint is refused in-process, counted", async () => {
    const before = catalogGuardBlockedCount();
    let err: unknown = null;
    try {
      await fetch(REAL_CATALOG_URL);
    } catch (e) {
      err = e;
    }
    // The refusal is the guard's own marker — not a transport error, not a
    // status: the request never left the process.
    expect(String(err)).toContain(CATALOG_GUARD_MESSAGE);
    expect(catalogGuardBlockedCount()).toBe(before + 1);
  }, 10_000);

  // Review blocking 1 (#1135): a URL object has .href, never .url — the first
  // extraction missed it and the request passed through to the real fetch.
  test("a fetch called with a URL OBJECT is refused too (no input shape slips past)", async () => {
    const before = catalogGuardBlockedCount();
    let err: unknown = null;
    try {
      await fetch(new URL(REAL_CATALOG_URL));
    } catch (e) {
      err = e;
    }
    expect(String(err)).toContain(CATALOG_GUARD_MESSAGE);
    expect(catalogGuardBlockedCount()).toBe(before + 1);
  }, 10_000);

  test("a catalog refresh under the guard fails closed — memory stays cold, the disk cache is not written", async () => {
    const dir = mkdtempSync(join(tmpdir(), "claudish-catalog-guard-"));
    // Two seat knobs would make this pin pass for the wrong reason: the warm
    // switch returns `disabled` BEFORE any fetch (the real-config guard sets
    // it under `test:safe`), and a catalog-URL override would dial a host the
    // guard does not refuse. Both are cleared for the measurement only.
    const savedWarm = process.env.CLAUDISH_DISABLE_CATALOG_WARM;
    const savedUrl = process.env.CLAUDISH_CATALOG_URL;
    delete process.env.CLAUDISH_DISABLE_CATALOG_WARM;
    delete process.env.CLAUDISH_CATALOG_URL;
    const cachePath = join(dir, "all-models.json");
    try {
      _resetCatalogClient();
      const before = catalogGuardBlockedCount();
      const outcome = await refreshCatalog(3000, { cachePath });
      // The guard's refusal is a thrown TypeError: `fetchEnvelope` maps it to
      // the `network` a dead host gives — never a timeout, never a status.
      expect(outcome).toEqual({ kind: "fetch_failed", reason: "network" });
      expect(catalogGuardBlockedCount()).toBe(before + 1); // ONE page, then it stops
      expect(isCatalogWarm()).toBe(false); // memory: nothing was kept
      expect(existsSync(cachePath)).toBe(false); // disk: nothing was written
    } finally {
      _resetCatalogClient();
      if (savedWarm === undefined) delete process.env.CLAUDISH_DISABLE_CATALOG_WARM;
      else process.env.CLAUDISH_DISABLE_CATALOG_WARM = savedWarm;
      if (savedUrl === undefined) delete process.env.CLAUDISH_CATALOG_URL;
      else process.env.CLAUDISH_CATALOG_URL = savedUrl;
      rmSync(dir, { recursive: true, force: true });
    }
  }, 10_000);

  test("a LOCAL catalog override passes through (documented integration-test pattern)", async () => {
    const before = catalogGuardBlockedCount();
    let err: unknown = null;
    try {
      // Loopback, nothing listening: the failure must be the SOCKET's, not
      // the guard's — proving the wrapper delegated instead of matching.
      await fetch("http://127.0.0.1:9/queryModels");
    } catch (e) {
      err = e;
    }
    expect(String(err)).not.toContain(CATALOG_GUARD_MESSAGE);
    expect(catalogGuardBlockedCount()).toBe(before);
  }, 10_000);
});
