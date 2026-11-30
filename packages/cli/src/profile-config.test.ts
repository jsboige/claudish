/**
 * #1246 on v14 — a profile PRESENT in config.json but written without the
 * `models` key (a demo config carried `modelMap` instead) made the mapping
 * read `undefined`. The one production caller, `startNativePinAutoWatch`,
 * read `configured[family]` on it 30 s after the boot: unhandled rejection,
 * and the standalone proxy went down after it had already answered /health.
 *
 * ADD/ADD half of the #641 R1 resolution — `main`'s `profile-config.test.ts`
 * never existed on this branch. Differences from main's pin, measured on this
 * base (not assumed):
 *   - main pins `getModelMapping(name)`. This base has no such export: the
 *     reader the watch uses is `getRunModelMapping(profileName?)`, and BOTH
 *     of its profile readers carry the `?? {}` guard — so both are pinned.
 *   - main steers the config file with `CLAUDISH_CONFIG_PATH` (#791). This
 *     base has no such variable — nothing under src reads it. Its override is
 *     the process seam `setConfigFileOverride(path)` (config-override.ts),
 *     the one `--config` / `CLAUDISH_CONFIG` sets at launch.
 *   - main's two other describes (`mergeLoadedConfig` #410, `configFilePath`
 *     #791) pin functions this base does not export: not portable, not
 *     brought.
 */

import { describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setConfigFileOverride } from "./config-override.js";
import { getRunModelMapping } from "./profile-config.js";

/** A config whose only profile carries no `models` key: the reported crash. */
function writeBareProfileConfig(): string {
  const dir = mkdtempSync(join(tmpdir(), "claudish-1246-"));
  const file = join(dir, "config.json");
  writeFileSync(
    file,
    JSON.stringify({
      version: "1.0.0",
      defaultProfile: "bare",
      profiles: {
        bare: {
          name: "bare",
          createdAt: "2026-11-28T06:29:00.000Z",
          updatedAt: "2026-11-28T06:29:00.000Z",
        },
      },
    })
  );
  return dir;
}

describe("getRunModelMapping (#1246)", () => {
  it("a profile present without `models` yields an empty mapping, never undefined", () => {
    const dir = writeBareProfileConfig();
    try {
      setConfigFileOverride(join(dir, "config.json"));
      const mapping = getRunModelMapping("bare");
      expect(mapping.models).not.toBeUndefined();
      expect(mapping.models).toEqual({});
    } finally {
      // The override is process state: cleared here, or every later reader in
      // this process would read this file instead of its own.
      setConfigFileOverride(null);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("the default-profile reader is guarded the same way", () => {
    const dir = writeBareProfileConfig();
    try {
      setConfigFileOverride(join(dir, "config.json"));
      const mapping = getRunModelMapping();
      expect(mapping.models).not.toBeUndefined();
      expect(mapping.models).toEqual({});
    } finally {
      setConfigFileOverride(null);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
