/**
 * #219 — auto-resolve the newest Anthropic model for the native pin.
 *
 * Fixtures replicate the live contract-v3 catalog shapes measured
 * 2026-09-25: `modelId` in dashes, OpenRouter dotted spellings and the
 * `~anthropic/claude-…-latest` / `:batch` decoys living in aliases and
 * aggregator rows, Fable as a separate family, release dates present.
 */

import { describe, expect, test, afterEach } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SlimModelEntry } from "./all-models-cache.js";
import type { NativeFamily } from "./native-pin-auto.js";
import {
  normalizeAnthropicModelId,
  compareClaudeFamilyVersions,
  findNewestAnthropicFamilyMember,
  pickNativePinUpdates,
  applyNativePinOverride,
  setNativePinOverridesForTests,
  startNativePinAutoWatch,
  findNewestOpenRouterFamilyMember,
  pickNativePinUpdatesWithOpenRouter,
  isSameMajorMinorUpgrade,
  noteAnthropicModelNotFound,
  resetOpenRouterAdoptionForTests,
} from "./native-pin-auto.js";
import { setMemCatalogForTests } from "./catalog-resolvers/openrouter.js";
import { getModelMapping } from "../profile-config.js";
import { resolveNativeModelPin } from "../proxy-server.js";

/** Live shape of the 2026-09-25 v3 catalog, Anthropic family. */
const LIVE_LIKE: SlimModelEntry[] = [
  {
    modelId: "claude-opus-5-5",
    aliases: ["anthropic/claude-opus-5.5", "anthropic/claude-opus-5.5:batch", "~anthropic/claude-opus-latest"],
    sources: {},
    releaseDate: "2026-09-22",
    aggregators: [
      { provider: "anthropic", externalId: "claude-opus-5-5", confidence: "scrape_verified" },
      { provider: "openrouter", externalId: "~anthropic/claude-opus-latest", confidence: "aggregator_reported" },
      { provider: "openrouter", externalId: "anthropic/claude-opus-5.5", confidence: "aggregator_reported" },
    ],
  },
  {
    modelId: "claude-opus-5",
    aliases: ["anthropic/claude-opus-5", "anthropic/claude-opus-5:batch"],
    sources: {},
    releaseDate: "2026-07-24",
    aggregators: [
      { provider: "anthropic", externalId: "claude-opus-5", confidence: "api_official" },
      { provider: "openrouter", externalId: "anthropic/claude-opus-5", confidence: "aggregator_reported" },
    ],
  },
  {
    modelId: "claude-fable-5-1",
    aliases: ["anthropic/claude-fable-5.1", "~anthropic/claude-fable-latest"],
    sources: {},
    releaseDate: "2026-09-01",
    aggregators: [
      { provider: "anthropic", externalId: "claude-fable-5-1", confidence: "scrape_verified" },
    ],
  },
  {
    modelId: "claude-sonnet-5",
    aliases: ["anthropic/claude-sonnet-5", "~anthropic/claude-sonnet-latest"],
    sources: {},
    aggregators: [
      { provider: "anthropic", externalId: "claude-sonnet-5", confidence: "api_official" },
    ],
  },
];

afterEach(() => {
  setNativePinOverridesForTests(null);
  setMemCatalogForTests(null);
  resetOpenRouterAdoptionForTests();
});

describe("normalizeAnthropicModelId (#219 dots/dashes mirror)", () => {
  test("OpenRouter dotted spelling becomes the Anthropic dashed id", () => {
    expect(normalizeAnthropicModelId("anthropic/claude-opus-5.5")).toBe("claude-opus-5-5");
    expect(normalizeAnthropicModelId("anthropic/claude-fable-5.1")).toBe("claude-fable-5-1");
  });

  test("dashed spellings pass through unchanged, bare or prefixed", () => {
    expect(normalizeAnthropicModelId("claude-opus-5-5")).toBe("claude-opus-5-5");
    expect(normalizeAnthropicModelId("anthropic/claude-opus-5-5")).toBe("claude-opus-5-5");
  });

  test("tilde alias prefix is stripped (exclusion is the selector's job)", () => {
    expect(normalizeAnthropicModelId("~anthropic/claude-opus-latest")).toBe("claude-opus-latest");
  });

  test("non-Claude and non-family ids are null — never touched", () => {
    expect(normalizeAnthropicModelId("gpt-4o")).toBeNull();
    expect(normalizeAnthropicModelId("glm-5.2")).toBeNull();
    // Generation-first legacy ids are outside the modern family nomenclature.
    expect(normalizeAnthropicModelId("anthropic/claude-3-opus-20240229")).toBeNull();
  });
});

describe("compareClaudeFamilyVersions (numeric, not lexicographic)", () => {
  test("4.10 > 4.8 — the lexicographic lie", () => {
    expect(compareClaudeFamilyVersions("claude-opus-4-10", "claude-opus-4-8")).toBeGreaterThan(0);
    expect(compareClaudeFamilyVersions("claude-opus-4-8", "claude-opus-4-10")).toBeLessThan(0);
  });

  test("more segments win on a shared prefix: 5-5 > 5", () => {
    expect(compareClaudeFamilyVersions("claude-opus-5-5", "claude-opus-5")).toBeGreaterThan(0);
  });

  test("major version dominates", () => {
    expect(compareClaudeFamilyVersions("claude-opus-5", "claude-opus-4-8")).toBeGreaterThan(0);
  });

  test("equal ids compare 0", () => {
    expect(compareClaudeFamilyVersions("claude-opus-5-5", "claude-opus-5-5")).toBe(0);
  });

  test("non-numeric versions compare 0 — the comparator never guesses", () => {
    expect(compareClaudeFamilyVersions("claude-opus-latest", "claude-opus-5")).toBe(0);
  });
});

describe("findNewestAnthropicFamilyMember (live decoys)", () => {
  test("opus resolves to the newest corroborated member", () => {
    expect(findNewestAnthropicFamilyMember(LIVE_LIKE, "opus")).toBe("claude-opus-5-5");
  });

  test("fable and sonnet are separate families — no cross-contamination", () => {
    expect(findNewestAnthropicFamilyMember(LIVE_LIKE, "fable")).toBe("claude-fable-5-1");
    expect(findNewestAnthropicFamilyMember(LIVE_LIKE, "sonnet")).toBe("claude-sonnet-5");
    expect(findNewestAnthropicFamilyMember(LIVE_LIKE, "haiku")).toBeNull();
  });

  test("an uncorroborated newer id is ignored — never guessed", () => {
    const withUncorroborated: SlimModelEntry[] = [
      ...LIVE_LIKE,
      {
        modelId: "claude-opus-6-0",
        aliases: [],
        sources: { "openrouter-api": { externalId: "anthropic/claude-opus-6.0" } },
        aggregators: [{ provider: "openrouter", externalId: "anthropic/claude-opus-6.0", confidence: "aggregator_reported" }],
      },
    ];
    expect(findNewestAnthropicFamilyMember(withUncorroborated, "opus")).toBe("claude-opus-5-5");
  });

  test("~…-latest and :batch decoys never resolve", () => {
    const decoys: SlimModelEntry[] = [
      {
        modelId: "claude-opus-latest",
        aliases: [],
        sources: {},
        aggregators: [{ provider: "anthropic", externalId: "claude-opus-latest", confidence: "scrape_verified" }],
      },
      {
        modelId: "anthropic/claude-opus-5.5:batch",
        aliases: [],
        sources: {},
        aggregators: [{ provider: "anthropic", externalId: "anthropic/claude-opus-5.5:batch", confidence: "scrape_verified" }],
      },
      ...LIVE_LIKE,
    ];
    expect(findNewestAnthropicFamilyMember(decoys, "opus")).toBe("claude-opus-5-5");
  });

  test("pre-aggregators disk cache: anthropic-api source row still corroborates", () => {
    const legacyCache: SlimModelEntry[] = [
      {
        modelId: "claude-opus-5-5",
        aliases: [],
        sources: { "anthropic-api": { externalId: "claude-opus-5-5" } },
      },
    ];
    expect(findNewestAnthropicFamilyMember(legacyCache, "opus")).toBe("claude-opus-5-5");
  });
});

describe("pickNativePinUpdates (pure decision)", () => {
  test("a configured older opus yields one update", () => {
    const updates = pickNativePinUpdates({ opus: "claude-opus-5" }, LIVE_LIKE);
    expect(updates).toEqual([{ family: "opus", configured: "claude-opus-5", newest: "claude-opus-5-5" }]);
  });

  test("the dotted configured spelling still compares correctly", () => {
    const updates = pickNativePinUpdates({ opus: "anthropic/claude-opus-5.5" }, LIVE_LIKE);
    expect(updates).toEqual([]);
  });

  test("up-to-date config yields nothing", () => {
    expect(pickNativePinUpdates({ opus: "claude-opus-5-5" }, LIVE_LIKE)).toEqual([]);
  });

  test("non-Claude role targets are not this mechanism's business", () => {
    expect(pickNativePinUpdates({ sonnet: "glm-5.2" }, LIVE_LIKE)).toEqual([]);
  });

  test("null catalog keeps the configured value — never un-pins", () => {
    expect(pickNativePinUpdates({ opus: "claude-opus-5" }, null)).toEqual([]);
  });

  test("#1246: an absent mapping is an empty decision, never a throw", () => {
    expect(pickNativePinUpdates(undefined, LIVE_LIKE)).toEqual([]);
  });
});

describe("resolveNativeModelPin + override (byte-identical when unset)", () => {
  test("without an override the pin is exactly #218's behaviour", () => {
    expect(resolveNativeModelPin("claude-opus-5", { opus: "claude-opus-5-5" })).toBe("claude-opus-5-5");
  });

  test("an adopted opus override re-points the opus pin", () => {
    setNativePinOverridesForTests({ opus: "claude-opus-6-0" });
    expect(resolveNativeModelPin("claude-opus-5", { opus: "claude-opus-5-5" })).toBe("claude-opus-6-0");
  });

  test("an opus override never re-points another family's pin", () => {
    setNativePinOverridesForTests({ opus: "claude-opus-6-0" });
    expect(resolveNativeModelPin("claude-fable-5", { fable: "claude-fable-5-1" })).toBe("claude-fable-5-1");
    expect(resolveNativeModelPin("claude-sonnet-5", { sonnet: "claude-sonnet-5" })).toBeUndefined();
  });

  test("#1017: a client already on the configured version still gets the adopted one", () => {
    // Fleet state 13/11: seats send claude-fable-5-1, hub pins claude-fable-5-1,
    // the watch adopted claude-fable-5-2. The no-op guard must see the override.
    setNativePinOverridesForTests({ fable: "claude-fable-5-2" });
    expect(resolveNativeModelPin("claude-fable-5-1", { fable: "claude-fable-5-1" })).toBe("claude-fable-5-2");
    expect(resolveNativeModelPin("claude-fable-5", { fable: "claude-fable-5-1" })).toBe("claude-fable-5-2");
  });

  test("#1017: a client asking for exactly the adopted id is not rewritten", () => {
    setNativePinOverridesForTests({ fable: "claude-fable-5-2" });
    expect(resolveNativeModelPin("claude-fable-5-2", { fable: "claude-fable-5-1" })).toBeUndefined();
  });

  test("#1017: without an override, configured == requested stays a no-op", () => {
    expect(resolveNativeModelPin("claude-fable-5-1", { fable: "claude-fable-5-1" })).toBeUndefined();
  });

  test("the #218 kill switch disarms the whole pin, override included", () => {
    setNativePinOverridesForTests({ opus: "claude-opus-6-0" });
    expect(resolveNativeModelPin("claude-opus-5", { opus: "claude-opus-5-5" }, { CLAUDISH_NATIVE_MODEL_PIN: "0" })).toBeUndefined();
  });
});

describe("startNativePinAutoWatch (gate + dedup)", () => {
  const stubResolver = {
    ensureReady: async () => {},
    refreshCatalog: async () => ({ kind: "refreshed", modelCount: 4 }),
  };

  test("default mode notifies once, adopts nothing", async () => {
    setMemCatalogForTests(LIVE_LIKE);
    delete process.env.CLAUDISH_NATIVE_PIN_AUTO;
    const lines: string[] = [];
    const stop = startNativePinAutoWatch(
      { opus: "claude-opus-5" },
      { notify: (l) => lines.push(l), intervalMs: 20, firstDelayMs: 5, resolver: stubResolver, openRouterIds: null }
    );
    await new Promise((r) => setTimeout(r, 120));
    stop();
    expect(lines.length).toBe(1); // deduped across ticks
    expect(lines[0]).toContain("newer anthropic opus available");
    expect(lines[0]).toContain("claude-opus-5-5");
    expect(lines[0]).toContain("notify-only");
    // Not adopted: no override was registered for any family.
    expect(applyNativePinOverride("claude-opus-5-5")).toBe("claude-opus-5-5");
  });

  test("CLAUDISH_NATIVE_PIN_AUTO=on adopts and the pin serves it", async () => {
    setMemCatalogForTests(LIVE_LIKE);
    process.env.CLAUDISH_NATIVE_PIN_AUTO = "on";
    const lines: string[] = [];
    const stop = startNativePinAutoWatch(
      { opus: "claude-opus-5" },
      { notify: (l) => lines.push(l), intervalMs: 20, firstDelayMs: 5, resolver: stubResolver, openRouterIds: null }
    );
    await new Promise((r) => setTimeout(r, 120));
    stop();
    expect(lines.length).toBe(1); // adoption announced once, not per tick
    expect(lines[0]).toContain("adopted newer anthropic opus");
    // The pin now serves the adopted id, not the configured one.
    expect(resolveNativeModelPin("claude-opus-4-8", { opus: "claude-opus-5" })).toBe("claude-opus-5-5");
    delete process.env.CLAUDISH_NATIVE_PIN_AUTO;
  });

  test("a failing catalog refresh keeps the configured pin, silently", async () => {
    setMemCatalogForTests(null); // cold cache: nothing to evaluate against
    const lines: string[] = [];
    const failing = {
      ensureReady: async () => {},
      refreshCatalog: async () => ({ kind: "fetch_failed", reason: "network" }),
    };
    const stop = startNativePinAutoWatch(
      { opus: "claude-opus-5" },
      { notify: (l) => lines.push(l), intervalMs: 20, firstDelayMs: 5, resolver: failing, openRouterIds: null }
    );
    await new Promise((r) => setTimeout(r, 80));
    stop();
    expect(lines).toEqual([]);
    expect(resolveNativeModelPin("claude-opus-5", { opus: "claude-opus-5-5" })).toBe("claude-opus-5-5");
  });
});

// #1246 — the standalone proxy died 30 s after boot: `check()` runs under
// `void check(...)`, so a throw in the pin evaluation is an unhandled
// rejection. Each guard below is pinned on its own, so removing one reddens
// exactly one test.
describe("startNativePinAutoWatch (#1246 — the watch never takes the process down)", () => {
  const stubResolver = {
    ensureReady: async () => {},
    refreshCatalog: async () => ({ kind: "refreshed", modelCount: 4 }),
  };

  // #1246 replayed. Kept BEFORE the fault-injection pin on purpose: an
  // unhandled rejection is reported by bun inside the window of the test that
  // is running at that moment, so a pin that provokes one would redden its
  // neighbour for the wrong reason.
  test("the reported crash replayed: a profile without `models` passes the first check untouched", async () => {
    const prev = process.env.CLAUDISH_CONFIG_PATH;
    const dir = mkdtempSync(join(tmpdir(), "claudish-1246-watch-"));
    process.env.CLAUDISH_CONFIG_PATH = join(dir, "config.json");
    const rejections: unknown[] = [];
    const onRejection = (reason: unknown) => rejections.push(reason);
    process.on("unhandledRejection", onRejection);
    try {
      writeFileSync(
        process.env.CLAUDISH_CONFIG_PATH,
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
      // What `standalone-proxy.ts` hands the watch, built the same way.
      const modelMap = getModelMapping("bare");
      setMemCatalogForTests(LIVE_LIKE);
      const lines: string[] = [];
      const stop = startNativePinAutoWatch(modelMap, {
        notify: (l) => lines.push(l),
        intervalMs: 20,
        firstDelayMs: 5, // the 30 s boot delay, shortened
        resolver: stubResolver,
        openRouterIds: null,
      });
      await new Promise((r) => setTimeout(r, 80));
      stop();
      // Only the rejections raised here: a neighbour pin's poison may be
      // reported by bun inside this window, and it must not redden this pin.
      const own = rejections.filter((r) => !(r instanceof Error && r.message.includes("[#1246-poison]")));
      expect(own).toEqual([]);
      expect(lines).toEqual([]); // nothing configured: nothing to announce, nothing failed
    } finally {
      process.off("unhandledRejection", onRejection);
      if (prev === undefined) delete process.env.CLAUDISH_CONFIG_PATH;
      else process.env.CLAUDISH_CONFIG_PATH = prev;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a throwing evaluation is announced and the watch keeps ticking — never an unhandled rejection", async () => {
    setMemCatalogForTests(LIVE_LIKE); // a readable catalog: the decision must be evaluated
    // Fault injection at the exact read that killed the proxy: `configured[family]`.
    const poisoned: Partial<Record<NativeFamily, string | undefined>> = {};
    Object.defineProperty(poisoned, "opus", {
      get() {
        // The marker keeps this rejection attributable to THIS test: bun
        // reports an unhandled rejection in a LATER test's window, so an
        // unmarked error would redden the next pin for the wrong reason.
        throw new TypeError(
          "[#1246-poison] undefined is not an object (evaluating 'configured[family]')"
        );
      },
      enumerable: true,
    });
    const rejections: unknown[] = [];
    const onRejection = (reason: unknown) => rejections.push(reason);
    process.on("unhandledRejection", onRejection);
    const lines: string[] = [];
    let checks = 0;
    const counting = {
      ensureReady: async () => {
        checks++;
      },
      refreshCatalog: async () => {
        checks++;
        return {};
      },
    };
    try {
      const stop = startNativePinAutoWatch(poisoned, {
        notify: (l) => lines.push(l),
        intervalMs: 20,
        firstDelayMs: 5,
        resolver: counting,
        openRouterIds: null,
      });
      await new Promise((r) => setTimeout(r, 120));
      stop();
    } finally {
      process.off("unhandledRejection", onRejection);
    }
    expect(rejections).toEqual([]);
    // First check AND the later ones: one line per check, so the service went on.
    expect(lines.length).toBeGreaterThanOrEqual(2);
    expect(lines.length).toBe(checks);
    for (const line of lines) {
      expect(line).toContain("[NativePin] check failed");
      expect(line).toContain("configured[family]");
    }
  });
});

// #1854 — 21/12 replayed: the hosted slim catalog still stopped at 5.5 while
// OpenRouter's public list already carried claude-opus-5.6 / claude-sonnet-5.6
// (`created` 18:22Z). One more source, same filters, and a 404 from Anthropic
// rolls the pin back to the configured id, which is then never re-adopted.
describe("native pin auto (#1854 — OpenRouter public list as a second source)", () => {
  const stubResolver = {
    ensureReady: async () => {},
    refreshCatalog: async () => ({ kind: "refreshed", modelCount: 4 }),
  };
  const DEC21_OPENROUTER = [
    "anthropic/claude-opus-5.5",
    "anthropic/claude-opus-5.6",
    "anthropic/claude-sonnet-5.6",
    "anthropic/claude-opus-latest",
    "anthropic/claude-opus-5.6:batch",
    "openai/gpt-5.2",
  ];

  test("the OpenRouter selector keeps the numeric filter: no -latest, no :batch, no other vendor", () => {
    expect(findNewestOpenRouterFamilyMember(DEC21_OPENROUTER, "opus")).toBe("claude-opus-5-6");
    expect(findNewestOpenRouterFamilyMember(DEC21_OPENROUTER, "sonnet")).toBe("claude-sonnet-5-6");
    expect(findNewestOpenRouterFamilyMember(["anthropic/claude-opus-latest"], "opus")).toBeNull();
    expect(findNewestOpenRouterFamilyMember(null, "opus")).toBeNull();
  });

  test("same-major guard: a minor increment only, never a major jump", () => {
    expect(isSameMajorMinorUpgrade("claude-opus-5-5", "claude-opus-5-6")).toBe(true);
    expect(isSameMajorMinorUpgrade("claude-opus-5-5", "claude-opus-6-0")).toBe(false);
    expect(isSameMajorMinorUpgrade("claude-opus-5-5", "claude-fable-5-6")).toBe(false);
  });

  test("the 21/12 case replayed: hosted catalog at 5.5, OpenRouter at 5.6 → the pin moves", async () => {
    setMemCatalogForTests(LIVE_LIKE); // hosted newest opus = claude-opus-5-5
    process.env.CLAUDISH_NATIVE_PIN_AUTO = "on";
    try {
      const lines: string[] = [];
      const stop = startNativePinAutoWatch(
        { opus: "claude-opus-5-5" },
        { notify: (l) => lines.push(l), intervalMs: 20, firstDelayMs: 5, resolver: stubResolver, openRouterIds: DEC21_OPENROUTER }
      );
      await new Promise((r) => setTimeout(r, 120));
      stop();
      expect(lines.length).toBe(1);
      expect(lines[0]).toContain("adopted newer anthropic opus");
      expect(lines[0]).toContain("claude-opus-5-6");
      expect(lines[0]).toContain("source=openrouter");
      expect(resolveNativeModelPin("claude-opus-5-5", { opus: "claude-opus-5-5" })).toBe("claude-opus-5-6");
    } finally {
      delete process.env.CLAUDISH_NATIVE_PIN_AUTO;
    }
  });

  test("a major jump seen only on OpenRouter is never adopted", async () => {
    setMemCatalogForTests(LIVE_LIKE);
    process.env.CLAUDISH_NATIVE_PIN_AUTO = "on";
    try {
      const lines: string[] = [];
      const stop = startNativePinAutoWatch(
        { opus: "claude-opus-5-5" },
        { notify: (l) => lines.push(l), intervalMs: 20, firstDelayMs: 5, resolver: stubResolver, openRouterIds: ["anthropic/claude-opus-6.0"] }
      );
      await new Promise((r) => setTimeout(r, 80));
      stop();
      expect(lines).toEqual([]);
      expect(resolveNativeModelPin("claude-opus-5-5", { opus: "claude-opus-5-5" })).toBeUndefined();
    } finally {
      delete process.env.CLAUDISH_NATIVE_PIN_AUTO;
    }
  });

  test("gate unset: NO new outbound request, and nothing is adopted", async () => {
    setMemCatalogForTests(LIVE_LIKE);
    // The counting resolver proves the watch ticked (hosted reads happened);
    // `openRouterIds: null` is the injected no-network second source.
    let checks = 0;
    const counting = {
      ensureReady: async () => {
        checks++;
      },
      refreshCatalog: async () => {
        checks++;
        return { kind: "refreshed", modelCount: 4 };
      },
    };
    delete process.env.CLAUDISH_NATIVE_PIN_AUTO;
    const lines: string[] = [];
    const stop = startNativePinAutoWatch(
      { opus: "claude-opus-5" },
      { notify: (l) => lines.push(l), intervalMs: 20, firstDelayMs: 5, resolver: counting, openRouterIds: null }
    );
    await new Promise((r) => setTimeout(r, 120));
    stop();
    expect(checks).toBeGreaterThanOrEqual(1);
    expect(lines.length).toBe(1);
    expect(lines[0]).toContain("notify-only");
    expect(applyNativePinOverride("claude-opus-5-5")).toBe("claude-opus-5-5");
  });

  test("Anthropic 404 on the adopted id: the pin goes back to the configured one and the id is never re-adopted", async () => {
    setMemCatalogForTests(LIVE_LIKE);
    process.env.CLAUDISH_NATIVE_PIN_AUTO = "on";
    try {
      const lines: string[] = [];
      const stop = startNativePinAutoWatch(
        { opus: "claude-opus-5-5" },
        { notify: (l) => lines.push(l), intervalMs: 20, firstDelayMs: 5, resolver: stubResolver, openRouterIds: DEC21_OPENROUTER }
      );
      await new Promise((r) => setTimeout(r, 60));
      expect(applyNativePinOverride("claude-opus-5-5")).toBe("claude-opus-5-6");

      // A 404 on ANOTHER id is not this mechanism's business.
      expect(noteAnthropicModelNotFound(404, "claude-opus-5-5")).toBe(false);
      // The adopted id is refused by Anthropic.
      const rollbacks: string[] = [];
      expect(noteAnthropicModelNotFound(404, "claude-opus-5-6", (l) => rollbacks.push(l))).toBe(true);
      expect(rollbacks[0]).toContain("reverted opus to the configured pin");
      expect(applyNativePinOverride("claude-opus-5-5")).toBe("claude-opus-5-5");

      // The next ticks see the same OpenRouter list: the refused id must not come back.
      await new Promise((r) => setTimeout(r, 80));
      stop();
      expect(applyNativePinOverride("claude-opus-5-5")).toBe("claude-opus-5-5");
    } finally {
      delete process.env.CLAUDISH_NATIVE_PIN_AUTO;
    }
  });

  test("an unreachable OpenRouter keeps the hosted decision, quietly", () => {
    const merged = pickNativePinUpdatesWithOpenRouter(
      { opus: "claude-opus-5" },
      [{ family: "opus", configured: "claude-opus-5", newest: "claude-opus-5-5" }],
      null,
      true
    );
    expect(merged).toEqual([{ family: "opus", configured: "claude-opus-5", newest: "claude-opus-5-5", source: "hosted" }]);
  });

  test("the hosted (corroborated) winner stands over an older OpenRouter id", () => {
    const merged = pickNativePinUpdatesWithOpenRouter(
      { opus: "claude-opus-5" },
      [{ family: "opus", configured: "claude-opus-5", newest: "claude-opus-5-5" }],
      ["anthropic/claude-opus-5.4"],
      true
    );
    expect(merged[0].newest).toBe("claude-opus-5-5");
    expect(merged[0].source).toBe("hosted");
  });
});
