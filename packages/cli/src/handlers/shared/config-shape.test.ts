/**
 * #1695 — unit pins of configShape: the empty-config shape, the populated
 * shape, the "credentialed" predicate, and the mutation pins that keep the
 * two surfaces free of names and values. (v15 port of #1787; the v15-only pin
 * is the last one: a config whose read threw reads as the empty shape.)
 *
 * Mutation evidence (run by hand, recorded on the PR):
 *  - mutant "shape carries a name" (apiKeys → Object.keys(...) array) → the
 *    numbers-only pin below goes red;
 *  - mutant "line names a key" (the line interpolates an apiKeys key) → the
 *    no-name pin goes red;
 *  - mutant "any entry is a credential" (hasNoCredentialedProvider drops the
 *    non-empty-value check) → the empty-string-value pin goes red.
 */

import { describe, expect, test } from "bun:test";
import type { ClaudishProfileConfig } from "../../profile-config.js";
import {
  configShapeOf,
  configShapeStartupLine,
  hasNoCredentialedProvider,
} from "./config-shape.js";

/** The 13/12 incident shape: `{}` merged onto the defaults. */
const EMPTY = {} as ClaudishProfileConfig;

/** A distinctive fixture: every name and value is one a leak would show. */
const POPULATED = {
  apiKeys: {
    SECRET_PROVIDER_X: "sk-secret-value-xyz",
    OTHER_KEY: "sk-second-value-abc",
  },
  customEndpoints: {
    "my-endpoint": { kind: "simple", url: "https://example.invalid/v1" },
  },
  routing: {
    "*": ["my-endpoint"],
    "glm-*": ["OTHER_KEY"],
  },
} as unknown as ClaudishProfileConfig;

describe("#1695 — the empty shape", () => {
  test("an empty config gives zeros on all three counts", () => {
    expect(configShapeOf(EMPTY)).toEqual({
      apiKeys: 0,
      customEndpoints: 0,
      routingRules: 0,
    });
  });

  test("an empty config has no credentialed provider, and the line names it", () => {
    expect(hasNoCredentialedProvider(EMPTY)).toBe(true);
    const line = configShapeStartupLine(EMPTY);
    expect(line).not.toBeNull();
    expect(line!.startsWith("[Proxy] configShape:")).toBe(true);
    expect(line).toContain("apiKeys=0");
    expect(line).toContain("customEndpoints=0");
    expect(line).toContain("#1695");
    expect(line).toBe(
      "[Proxy] configShape: apiKeys=0 customEndpoints=0 — the loaded config holds no credentialed provider (#1695)"
    );
  });

  test("the line states the config fact only — it never predicts routing (R1)", () => {
    // Routing also reads provider env vars and CLI-passed keys the config-scoped
    // predicate cannot see: the line must not claim what routing will answer.
    const line = configShapeStartupLine(EMPTY);
    expect(line).not.toBeNull();
    expect(line).not.toMatch(/UNROUTABLE|routing/i);
  });
});

describe("#1695 — the populated shape", () => {
  test("counts entries, not values: two keys, one endpoint, two rules", () => {
    expect(configShapeOf(POPULATED)).toEqual({
      apiKeys: 2,
      customEndpoints: 1,
      routingRules: 2,
    });
  });

  test("a populated config writes no line", () => {
    expect(hasNoCredentialedProvider(POPULATED)).toBe(false);
    expect(configShapeStartupLine(POPULATED)).toBeNull();
  });

  test("routingRules counts KEYS, not the sum of the entries of a multi-entry rule", () => {
    // Kills the survivor « routingRules → Σ entries »: 1 rule with 2 entries
    // plus 1 rule with 1 entry is 2 rules, not 3.
    const cfg = {
      routing: { "*": ["a", "b"], "glm-*": ["c"] },
    } as unknown as ClaudishProfileConfig;
    expect(configShapeOf(cfg).routingRules).toBe(2);
  });
});

describe("#1695 — the credential predicate", () => {
  test("an entry with an empty value is an entry but not a credential", () => {
    const cfg = { apiKeys: { EMPTY_KEY: "" } } as unknown as ClaudishProfileConfig;
    expect(configShapeOf(cfg).apiKeys).toBe(1); // counted as written
    expect(hasNoCredentialedProvider(cfg)).toBe(true); // but not a credential
    const line = configShapeStartupLine(cfg);
    expect(line).not.toBeNull();
    // R2 — the line interpolates the same shape `/health` publishes: health
    // says apiKeys:1, the line says apiKeys=1 (never a hard-coded 0).
    expect(line).toContain(`apiKeys=${configShapeOf(cfg).apiKeys}`);
    expect(line).toContain("apiKeys=1");
    expect(line).not.toContain("apiKeys=0");
  });

  test("a whitespace-only value is not a credential either", () => {
    const cfg = { apiKeys: { BLANK_KEY: "   " } } as unknown as ClaudishProfileConfig;
    expect(hasNoCredentialedProvider(cfg)).toBe(true);
    expect(configShapeStartupLine(cfg)).toContain("apiKeys=1");
  });

  test("a non-string value (malformed entry) is not a credential", () => {
    const cfg = { apiKeys: { WEIRD: 42 as unknown as string } } as unknown as ClaudishProfileConfig;
    expect(hasNoCredentialedProvider(cfg)).toBe(true);
    expect(configShapeStartupLine(cfg)).toContain("apiKeys=1");
  });

  test("customEndpoints alone credential the config", () => {
    const cfg = {
      customEndpoints: { ep: { apiKey: "k" } },
    } as unknown as ClaudishProfileConfig;
    expect(hasNoCredentialedProvider(cfg)).toBe(false);
    expect(configShapeStartupLine(cfg)).toBeNull();
  });
});

describe("#1695 — mutation pins: names and values never leak", () => {
  test("every shape value is a number, and the JSON carries no string value", () => {
    const shape = configShapeOf(POPULATED);
    // A mutant that turns a count into a name (or a key list) fails here.
    for (const value of Object.values(shape)) {
      expect(typeof value).toBe("number");
    }
    // The JSON's quotes belong to the KEYS (apiKeys, …) — the pin is that no
    // VALUE-side string of the fixture can appear anywhere in it.
    const json = JSON.stringify(shape);
    for (const forbidden of [
      "SECRET_PROVIDER_X",
      "sk-secret-value-xyz",
      "OTHER_KEY",
      "sk-second-value-abc",
      "my-endpoint",
    ]) {
      expect(json.includes(forbidden)).toBe(false);
    }
  });

  test("the line carries no config key name and no value", () => {
    const line = configShapeStartupLine(EMPTY);
    expect(line).not.toBeNull();
    // The fixture's distinctive strings must not appear in ANY line the
    // module can produce — the empty-config line is the only one it has.
    for (const forbidden of [
      "SECRET_PROVIDER_X",
      "OTHER_KEY",
      "sk-secret-value-xyz",
      "sk-second-value-abc",
      "my-endpoint",
      "EMPTY_KEY",
      "BLANK_KEY",
    ]) {
      expect(line!.includes(forbidden)).toBe(false);
    }
  });

  test("the line of a NAMED credential-free entry carries no name", () => {
    // An `apiKeys` entry whose value is empty is credential-free, so the line
    // IS written for that config — and it must not name the entry. Without
    // this pin a "the line names the key" mutant survives on the empty config
    // (which has no key to name) and only shows on a named entry.
    const cfg = {
      apiKeys: { EMPTY_KEY: "", BLANK_KEY: "   " },
    } as unknown as ClaudishProfileConfig;
    const line = configShapeStartupLine(cfg);
    expect(line).not.toBeNull();
    expect(line).not.toContain("EMPTY_KEY");
    expect(line).not.toContain("BLANK_KEY");
    expect(line).toContain("apiKeys=2"); // the counts stay
  });
});

describe("#1695 — the v15 case: the config read threw", () => {
  test("an undefined snapshot (nothing loaded) is the empty shape on both surfaces", () => {
    // On this base the proxy's one config read sits in a try/catch that keeps
    // it booting on the builtin-only providers. `loadConfig()` already answers
    // its defaults for a missing, unreadable or invalid FILE, so `configSnapshot`
    // stays undefined only when the call ITSELF throws (the config directory
    // cannot be created) — and then for the whole process lifetime. Nothing
    // loaded holds no credentialed provider, and `/health` must say 0/0/0 —
    // never throw, never a `NaN`, never a missing field. Main's module (no
    // optional chaining) throws a TypeError on this input: the pin is what a
    // sync from main that dropped the `?.` would break.
    expect(configShapeOf(undefined)).toEqual({
      apiKeys: 0,
      customEndpoints: 0,
      routingRules: 0,
    });
    expect(hasNoCredentialedProvider(undefined)).toBe(true);
    const line = configShapeStartupLine(undefined);
    expect(line).toBe(
      "[Proxy] configShape: apiKeys=0 customEndpoints=0 — the loaded config holds no credentialed provider (#1695)"
    );
    expect(line).not.toMatch(/UNROUTABLE|routing/i);
  });

  test("the undefined case throws on no surface", () => {
    expect(() => configShapeOf(undefined)).not.toThrow();
    expect(() => hasNoCredentialedProvider(undefined)).not.toThrow();
    expect(() => configShapeStartupLine(undefined)).not.toThrow();
  });

  test("nothing loaded and the defaults a boot runs on share one shape", () => {
    // `loadConfig()` answers `{ ...DEFAULT_CONFIG }` for a missing file; that
    // object carries none of the three keys (a stand-in for the private
    // constant is enough). So the undefined snapshot and the defaults snapshot
    // must agree on both surfaces — an operator reading 0/0/0 cannot tell the
    // two starts apart, and must not be misled.
    const defaults: ClaudishProfileConfig = {
      version: "1.0.0",
      defaultProfile: "default",
      profiles: {},
    };
    expect(configShapeOf(undefined)).toEqual(configShapeOf(defaults));
    expect(configShapeStartupLine(undefined)).toBe(configShapeStartupLine(defaults));
  });
});
