/**
 * #219 — auto-resolve the newest Anthropic model for the native pin.
 *
 * Fixtures replicate the live contract-v3 catalog shapes measured
 * 2026-09-25: `modelId` in dashes, OpenRouter dotted spellings and the
 * `~anthropic/claude-…-latest` / `:batch` decoys living in aliases and
 * aggregator rows, Fable as a separate family, release dates present.
 *
 * v14 adaptation (row 3, Epic #641): this base's SlimModelEntry has no
 * `sources` field, so the pre-aggregators disk-cache case main covers
 * ("anthropic-api source row still corroborates") cannot be expressed here —
 * every v14 cache is v3 and carries `aggregators[]`. The aggregator row also
 * spells the vendor `sourceProviderId` and the wire id `externalModelId`
 * (main: `provider` / `externalId`), with `sourceCollectorId` and `routeStatus`
 * required. The catalog is seeded through `_setCatalogEntriesForTest`
 * (catalog-client), main's equivalent of `setMemCatalogForTests`.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setConfigFileOverride } from "../config-override.js";
import type { AggregatorEntry } from "../model-loader.js";
import { getRunModelMapping } from "../profile-config.js";
import { resolveNativeModelPin } from "../proxy-server.js";
import { hangUntilAborted, installStubFetch } from "../test-support/stub-fetch.js";
import type { SlimModelEntry } from "./all-models-cache.js";
import { _resetCatalogClient, _setCatalogEntriesForTest } from "./catalog-client.js";
import type { NativeFamily } from "./native-pin-auto.js";
import {
  applyNativePinOverride,
  compareClaudeFamilyVersions,
  fetchOpenRouterAnthropicIds,
  findNewestAnthropicFamilyMember,
  normalizeAnthropicModelId,
  pickNativePinUpdates,
  pinAfterModelRefusal,
  setNativePinOverridesForTests,
  startNativePinAutoWatch,
} from "./native-pin-auto.js";

/** A v14-shaped aggregator row (the two required structural fields included). */
function agg(
  sourceProviderId: string,
  externalModelId: string,
  confidence: AggregatorEntry["confidence"]
): AggregatorEntry {
  return {
    sourceCollectorId: "test",
    routeStatus: "mapped",
    sourceProviderId,
    externalModelId,
    confidence,
  };
}

/** Live shape of the 2026-09-25 v3 catalog, Anthropic family. */
const LIVE_LIKE: SlimModelEntry[] = [
  {
    modelId: "claude-opus-5-5",
    aliases: [
      "anthropic/claude-opus-5.5",
      "anthropic/claude-opus-5.5:batch",
      "~anthropic/claude-opus-latest",
    ],
    releaseDate: "2026-09-22",
    aggregators: [
      agg("anthropic", "claude-opus-5-5", "scrape_verified"),
      agg("openrouter", "~anthropic/claude-opus-latest", "aggregator_reported"),
      agg("openrouter", "anthropic/claude-opus-5.5", "aggregator_reported"),
    ],
  },
  {
    modelId: "claude-opus-5",
    aliases: ["anthropic/claude-opus-5", "anthropic/claude-opus-5:batch"],
    releaseDate: "2026-07-24",
    aggregators: [
      agg("anthropic", "claude-opus-5", "api_official"),
      agg("openrouter", "anthropic/claude-opus-5", "aggregator_reported"),
    ],
  },
  {
    modelId: "claude-fable-5-1",
    aliases: ["anthropic/claude-fable-5.1", "~anthropic/claude-fable-latest"],
    releaseDate: "2026-09-01",
    aggregators: [agg("anthropic", "claude-fable-5-1", "scrape_verified")],
  },
  {
    modelId: "claude-sonnet-5",
    aliases: ["anthropic/claude-sonnet-5", "~anthropic/claude-sonnet-latest"],
    aggregators: [agg("anthropic", "claude-sonnet-5", "api_official")],
  },
];

beforeEach(() => {
  _resetCatalogClient();
});

afterEach(() => {
  setNativePinOverridesForTests(null);
  _resetCatalogClient();
  delete process.env.CLAUDISH_NATIVE_PIN_AUTO;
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
        aggregators: [agg("openrouter", "anthropic/claude-opus-6.0", "aggregator_reported")],
      },
    ];
    expect(findNewestAnthropicFamilyMember(withUncorroborated, "opus")).toBe("claude-opus-5-5");
  });

  test("~…-latest and :batch decoys never resolve", () => {
    const decoys: SlimModelEntry[] = [
      {
        modelId: "claude-opus-latest",
        aliases: [],
        aggregators: [agg("anthropic", "claude-opus-latest", "scrape_verified")],
      },
      {
        modelId: "anthropic/claude-opus-5.5:batch",
        aliases: [],
        aggregators: [agg("anthropic", "anthropic/claude-opus-5.5:batch", "scrape_verified")],
      },
      ...LIVE_LIKE,
    ];
    expect(findNewestAnthropicFamilyMember(decoys, "opus")).toBe("claude-opus-5-5");
  });

  test("an anthropic row moved to optInConnections still corroborates", () => {
    // v14 splits opt-in connections out of `aggregators[]` when the catalog is
    // read into memory (`splitOptInConnections`); a direct-anthropic row living
    // there must not be invisible to the selector.
    const split: SlimModelEntry[] = [
      {
        modelId: "claude-opus-5-5",
        aliases: [],
        optInConnections: [agg("anthropic", "claude-opus-5-5", "scrape_verified")],
      },
    ];
    expect(findNewestAnthropicFamilyMember(split, "opus")).toBe("claude-opus-5-5");
  });
});

describe("pickNativePinUpdates (pure decision)", () => {
  test("a configured older opus yields one update", () => {
    const updates = pickNativePinUpdates({ opus: "claude-opus-5" }, LIVE_LIKE);
    expect(updates).toEqual([
      {
        family: "opus",
        configured: "claude-opus-5",
        newest: "claude-opus-5-5",
        source: "catalog",
      },
    ]);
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

describe("pin override seam (row 3 / #219)", () => {
  test("without an override the target passes through byte-identical", () => {
    expect(applyNativePinOverride("claude-opus-5-5")).toBe("claude-opus-5-5");
    expect(applyNativePinOverride("claude-sonnet-5")).toBe("claude-sonnet-5");
  });

  test("an adopted opus override re-points the opus family only", () => {
    setNativePinOverridesForTests({ opus: "claude-opus-6-0" });
    expect(applyNativePinOverride("claude-opus-5-5")).toBe("claude-opus-6-0");
    expect(applyNativePinOverride("claude-sonnet-5")).toBe("claude-sonnet-5");
    expect(applyNativePinOverride("glm-5.2")).toBe("glm-5.2");
  });

  test("the override seam is inert by default — the #218 pin is what serves", () => {
    setNativePinOverridesForTests(null);
    expect(applyNativePinOverride("claude-opus-5-5")).toBe("claude-opus-5-5");
  });

  test("an opus override never re-points another family's pin", () => {
    setNativePinOverridesForTests({ opus: "claude-opus-6-0" });
    expect(resolveNativeModelPin("claude-fable-5", { fable: "claude-fable-5-1" })).toBe(
      "claude-fable-5-1"
    );
    expect(resolveNativeModelPin("claude-sonnet-5", { sonnet: "claude-sonnet-5" })).toBeUndefined();
  });

  test("#1017: a client already on the configured version still gets the adopted one", () => {
    // Fleet state 13/11: seats send claude-fable-5-1, hub pins claude-fable-5-1,
    // the watch adopted claude-fable-5-2. The no-op guard must see the override.
    setNativePinOverridesForTests({ fable: "claude-fable-5-2" });
    expect(resolveNativeModelPin("claude-fable-5-1", { fable: "claude-fable-5-1" })).toBe(
      "claude-fable-5-2"
    );
    expect(resolveNativeModelPin("claude-fable-5", { fable: "claude-fable-5-1" })).toBe(
      "claude-fable-5-2"
    );
  });

  test("#1017: a client asking for exactly the adopted id is not rewritten", () => {
    setNativePinOverridesForTests({ fable: "claude-fable-5-2" });
    expect(
      resolveNativeModelPin("claude-fable-5-2", { fable: "claude-fable-5-1" })
    ).toBeUndefined();
  });

  test("#1017: without an override, configured == requested stays a no-op", () => {
    expect(
      resolveNativeModelPin("claude-fable-5-1", { fable: "claude-fable-5-1" })
    ).toBeUndefined();
  });

  test("the #218 kill switch disarms the whole pin, override included", () => {
    setNativePinOverridesForTests({ opus: "claude-opus-6-0" });
    expect(
      resolveNativeModelPin(
        "claude-opus-5",
        { opus: "claude-opus-5-5" },
        { CLAUDISH_NATIVE_MODEL_PIN: "0" }
      )
    ).toBeUndefined();
  });
});

describe("startNativePinAutoWatch (gate + dedup)", () => {
  const stubResolver = {
    ensureReady: async () => {},
    refreshCatalog: async () => ({ kind: "refreshed", modelCount: 4 }),
  };

  test("default mode notifies once, adopts nothing", async () => {
    _setCatalogEntriesForTest(LIVE_LIKE);
    delete process.env.CLAUDISH_NATIVE_PIN_AUTO;
    const lines: string[] = [];
    const stop = startNativePinAutoWatch(
      { opus: "claude-opus-5" },
      {
        notify: (l) => lines.push(l),
        intervalMs: 20,
        firstDelayMs: 5,
        resolver: stubResolver,
        openRouterIds: async () => [],
      }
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

  test("CLAUDISH_NATIVE_PIN_AUTO=on adopts and the override serves it", async () => {
    _setCatalogEntriesForTest(LIVE_LIKE);
    process.env.CLAUDISH_NATIVE_PIN_AUTO = "on";
    const lines: string[] = [];
    const stop = startNativePinAutoWatch(
      { opus: "claude-opus-5" },
      {
        notify: (l) => lines.push(l),
        intervalMs: 20,
        firstDelayMs: 5,
        resolver: stubResolver,
        openRouterIds: async () => [],
      }
    );
    await new Promise((r) => setTimeout(r, 120));
    stop();
    expect(lines.length).toBe(1); // adoption announced once, not per tick
    expect(lines[0]).toContain("adopted newer anthropic opus");
    // The override now re-points the opus family wherever the pin resolves.
    expect(applyNativePinOverride("claude-opus-5-5")).toBe("claude-opus-5-5");
    expect(applyNativePinOverride("claude-opus-5")).toBe("claude-opus-5-5");
  });

  test("a failing catalog refresh keeps the configured pin, silently", async () => {
    _setCatalogEntriesForTest(null); // cold cache: nothing to evaluate against
    const lines: string[] = [];
    const failing = {
      ensureReady: async () => {},
      refreshCatalog: async () => ({ kind: "fetch_failed", reason: "network" }),
    };
    const stop = startNativePinAutoWatch(
      { opus: "claude-opus-5" },
      {
        notify: (l) => lines.push(l),
        intervalMs: 20,
        firstDelayMs: 5,
        resolver: failing,
        openRouterIds: async () => [],
      }
    );
    await new Promise((r) => setTimeout(r, 80));
    stop();
    expect(lines).toEqual([]);
    expect(applyNativePinOverride("claude-opus-5-5")).toBe("claude-opus-5-5");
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
    const dir = mkdtempSync(join(tmpdir(), "claudish-1246-watch-"));
    const file = join(dir, "config.json");
    // v14 adaptation: this base has no `CLAUDISH_CONFIG_PATH` — nothing reads
    // it — so main's env steering would leave the readers on the REAL machine
    // file. The override is the process seam `--config` sets.
    setConfigFileOverride(file);
    const rejections: unknown[] = [];
    const onRejection = (reason: unknown) => rejections.push(reason);
    process.on("unhandledRejection", onRejection);
    try {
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
      // What `standalone-proxy.ts` hands the watch, built the same way.
      const modelMap = getRunModelMapping("bare").models;
      _setCatalogEntriesForTest(LIVE_LIKE);
      const lines: string[] = [];
      const stop = startNativePinAutoWatch(modelMap, {
        notify: (l) => lines.push(l),
        intervalMs: 20,
        firstDelayMs: 5, // the 30 s boot delay, shortened
        resolver: stubResolver,
      });
      await new Promise((r) => setTimeout(r, 80));
      stop();
      // Only the rejections raised here: a neighbour pin's poison may be
      // reported by bun inside this window, and it must not redden this pin.
      const own = rejections.filter(
        (r) => !(r instanceof Error && r.message.includes("[#1246-poison]"))
      );
      expect(own).toEqual([]);
      expect(lines).toEqual([]); // nothing configured: nothing to announce, nothing failed
    } finally {
      process.off("unhandledRejection", onRejection);
      // Process state: cleared here, or every later reader in this process
      // would read this file instead of its own.
      setConfigFileOverride(null);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a throwing evaluation is announced and the watch keeps ticking — never an unhandled rejection", async () => {
    _setCatalogEntriesForTest(LIVE_LIKE); // a readable catalog: the decision must be evaluated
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

// #1854 — measured 2026-12-21: at 22:36Z OpenRouter listed Opus 5.6 (created
// 21:19Z) while the hosted catalog still knew 5.5 as the newest Opus, so the
// hub, gate on, kept the fleet on 5.5 until the pin was moved by hand.
//
// v15 adaptation (row 3): the catalog is seeded through `_setCatalogEntriesForTest`
// (catalog-client) and the aggregator rows are this base's vocabulary
// (`sourceProviderId` / `externalModelId`), exactly like the rest of this file.
describe("second source and refusal (#1854)", () => {
  const stubResolver = {
    ensureReady: async () => {},
    refreshCatalog: async () => ({ kind: "refreshed", modelCount: 4 }),
  };
  /** The rows OpenRouter's list carried, decoys included. */
  const OPENROUTER_ROWS = [
    "anthropic/claude-opus-5.6",
    "anthropic/claude-opus-5.5",
    "anthropic/claude-opus-5.5:batch",
    "~anthropic/claude-opus-latest",
    "anthropic/claude-opus-9.9-preview",
    "anthropic/claude-opus-5-20261221",
    "someone/claude-opus-9.9",
    "anthropic/claude-mythos-5.2",
    "openai/gpt-6.2-sol",
  ].map((id) => ({ id }));
  const refusal = (id: string) =>
    Response.json(
      { type: "error", error: { type: "not_found_error", message: `model: ${id}` } },
      { status: 404 }
    );

  let restoreFetch: (() => void) | null = null;
  afterEach(() => {
    restoreFetch?.();
    restoreFetch = null;
    delete process.env.CLAUDISH_NATIVE_PIN_AUTO;
  });

  async function watch(
    configured: Partial<Record<NativeFamily, string>>,
    openRouterIds: (() => Promise<string[]>) | undefined,
    resolver: typeof stubResolver = stubResolver
  ): Promise<string[]> {
    const lines: string[] = [];
    const stop = startNativePinAutoWatch(configured, {
      notify: (l) => lines.push(l),
      intervalMs: 20,
      firstDelayMs: 5,
      resolver,
      openRouterIds,
    });
    await new Promise((r) => setTimeout(r, 100));
    stop();
    return lines;
  }

  test("the 21/12 release replayed: hosted catalog at 5.5, OpenRouter at 5.6 — the pin moves", async () => {
    _setCatalogEntriesForTest(LIVE_LIKE);
    process.env.CLAUDISH_NATIVE_PIN_AUTO = "on";
    const urls: string[] = [];
    restoreFetch = installStubFetch((req) => {
      urls.push(req.url);
      expect(req.headers.get("authorization")).toBeNull();
      return Response.json({ data: OPENROUTER_ROWS });
    });
    const lines = await watch({ opus: "claude-opus-5-5", sonnet: "glm-coding@glm-5.4" }, undefined);
    expect(urls[0]).toBe("https://openrouter.ai/api/v1/models");
    expect(lines).toEqual([
      "[NativePin] adopted newer anthropic opus: 'claude-opus-5-5' → 'claude-opus-5-6' (CLAUDISH_NATIVE_PIN_AUTO=on, source=openrouter)",
    ]);
    expect(resolveNativeModelPin("claude-opus", { opus: "claude-opus-5-5" })).toBe(
      "claude-opus-5-6"
    );
  });

  test("gate off: no outbound request, notify-only on what the hosted catalog knows", async () => {
    _setCatalogEntriesForTest(LIVE_LIKE);
    let fetches = 0;
    restoreFetch = installStubFetch(() => {
      fetches++;
      return Response.json({ data: OPENROUTER_ROWS });
    });
    const lines = await watch({ opus: "claude-opus-5" }, undefined);
    expect(fetches).toBe(0);
    expect(lines.length).toBe(1);
    expect(lines[0]).toContain("catalog='claude-opus-5-5'");
  });

  test("a hosted catalog that throws does not silence the second source", async () => {
    _setCatalogEntriesForTest(LIVE_LIKE);
    process.env.CLAUDISH_NATIVE_PIN_AUTO = "on";
    const down = async () => {
      throw new Error("offline");
    };
    const lines = await watch({ opus: "claude-opus-5-5" }, async () => ["claude-opus-5-6"], {
      ensureReady: down,
      refreshCatalog: down,
    });
    expect(lines.length).toBe(1);
    expect(applyNativePinOverride("claude-opus-5-5")).toBe("claude-opus-5-6");
  });

  test("a tick where OpenRouter is silent never takes the pin back down", async () => {
    _setCatalogEntriesForTest(LIVE_LIKE); // knows 5-5, newer than the configured 5
    process.env.CLAUDISH_NATIVE_PIN_AUTO = "on";
    let tick = 0;
    const lines = await watch({ opus: "claude-opus-5" }, async () =>
      tick++ === 0 ? ["claude-opus-5-6"] : []
    );
    expect(tick).toBeGreaterThan(1);
    expect(lines.length).toBe(1);
    expect(applyNativePinOverride("claude-opus-5")).toBe("claude-opus-5-6");
  });

  test("the reader keeps plain anthropic versions only, and every failure is an empty list", async () => {
    restoreFetch = installStubFetch(() => Response.json({ data: [...OPENROUTER_ROWS, {}, null] }));
    expect(await fetchOpenRouterAnthropicIds()).toEqual(["claude-opus-5-6", "claude-opus-5-5"]);
    restoreFetch();
    const failures: Array<(req: Request) => Response | Promise<Response>> = [
      () => Response.json({ data: OPENROUTER_ROWS }, { status: 503 }),
      () => new Response("<html>"),
      () => Response.json({ data: "x" }),
      () => Promise.reject(new Error("offline")),
      hangUntilAborted,
    ];
    for (const answer of failures) {
      restoreFetch = installStubFetch(answer);
      expect(await fetchOpenRouterAnthropicIds(30)).toEqual([]);
      restoreFetch();
    }
    restoreFetch = null;
  });

  test("a refused adoption returns the pin to the configured id, once, and is never adopted again", async () => {
    _setCatalogEntriesForTest(LIVE_LIKE);
    process.env.CLAUDISH_NATIVE_PIN_AUTO = "on";
    await watch({ opus: "claude-opus-5-5" }, async () => ["claude-opus-5-6"]);
    const map = { opus: "claude-opus-5-5" };
    expect(resolveNativeModelPin("claude-opus", map)).toBe("claude-opus-5-6");

    const lines: string[] = [];
    const refuse = () =>
      pinAfterModelRefusal("claude-opus", "claude-opus-5-6", refusal("claude-opus-5-6"), (l) =>
        lines.push(l)
      );
    expect(await refuse()).toBe("claude-opus-5-5");
    expect(await refuse()).toBe("claude-opus-5-5"); // a request already in flight
    expect(lines.length).toBe(1);
    expect(lines[0]).toContain("refused the adopted 'claude-opus-5-6'");
    expect(applyNativePinOverride("claude-opus-5-5")).toBe("claude-opus-5-5");

    // The list still carries it: neither source may bring it back.
    _setCatalogEntriesForTest([
      ...LIVE_LIKE,
      {
        modelId: "claude-opus-5-6",
        aliases: [],
        aggregators: [agg("anthropic", "claude-opus-5-6", "scrape_verified")],
      },
    ]);
    expect(await watch({ opus: "claude-opus-5-5" }, async () => ["claude-opus-5-6"])).toEqual([]);
    expect(applyNativePinOverride("claude-opus-5-5")).toBe("claude-opus-5-5");
    // A later release is adopted as usual.
    await watch({ opus: "claude-opus-5-5" }, async () => ["claude-opus-5-6", "claude-opus-5-7"]);
    expect(applyNativePinOverride("claude-opus-5-5")).toBe("claude-opus-5-7");
  });

  test("a refusal after two adoptions returns to the first one, not to the configured id", async () => {
    process.env.CLAUDISH_NATIVE_PIN_AUTO = "on";
    await watch({ opus: "claude-opus-5-5" }, async () => ["claude-opus-5-6"]);
    await watch({ opus: "claude-opus-5-5" }, async () => ["claude-opus-5-6", "claude-opus-5-7"]);
    expect(
      await pinAfterModelRefusal(
        "claude-opus",
        "claude-opus-5-7",
        refusal("claude-opus-5-7"),
        () => {}
      )
    ).toBe("claude-opus-5-6");
    expect(applyNativePinOverride("claude-opus-5-5")).toBe("claude-opus-5-6");
  });

  test("a late refusal of an older adoption does not move the newer pin", async () => {
    process.env.CLAUDISH_NATIVE_PIN_AUTO = "on";
    await watch({ opus: "claude-opus-5-5" }, async () => ["claude-opus-5-6"]);
    await watch({ opus: "claude-opus-5-5" }, async () => ["claude-opus-5-7"]);
    await pinAfterModelRefusal(
      "claude-opus",
      "claude-opus-5-6",
      refusal("claude-opus-5-6"),
      () => {}
    );
    expect(applyNativePinOverride("claude-opus-5-5")).toBe("claude-opus-5-7");
  });

  test("the hosted catalog is named when both sources know the same id", () => {
    const picked = pickNativePinUpdates({ opus: "claude-opus-5" }, LIVE_LIKE, [
      "claude-opus-5-5",
      "claude-sonnet-9",
    ]);
    expect(picked.map((u) => [u.family, u.newest, u.source])).toEqual([
      ["opus", "claude-opus-5-5", "catalog"],
    ]);
  });

  test("any other answer leaves the pin alone", async () => {
    process.env.CLAUDISH_NATIVE_PIN_AUTO = "on";
    await watch({ opus: "claude-opus-5-5" }, async () => ["claude-opus-5-6"]);
    const id = "claude-opus-5-6";
    const err = (status: number, type: string, message: string) =>
      Response.json({ type: "error", error: { type, message } }, { status });
    const cases: Array<[string, string, Response]> = [
      // A served answer is never read, whatever it says: its body is the client's stream.
      ["claude-opus", id, err(200, "not_found_error", `model: ${id}`)],
      ["claude-opus", id, err(429, "rate_limit_error", `model: ${id}`)],
      ["claude-opus", id, err(404, "invalid_request_error", `model: ${id}`)],
      ["claude-opus", id, err(404, "not_found_error", "file_123 not found")],
      ["claude-opus", id, new Response("<html>404</html>", { status: 404 })],
      ["claude-opus", id, Response.json(null, { status: 404 })],
      ["claude-opus", id, Response.json({}, { status: 404 })],
      // A configured pin that 404s is the operator's to fix.
      ["claude-opus", "claude-opus-5-5", refusal("claude-opus-5-5")],
      // An explicit provider spelling names an exact model.
      [`anthropic@${id}`, id, refusal(id)],
    ];
    const lines: string[] = [];
    for (const [requested, pinned, response] of cases) {
      expect(
        await pinAfterModelRefusal(requested, pinned, response, (l) => lines.push(l))
      ).toBeNull();
    }
    expect(lines).toEqual([]);
    expect(applyNativePinOverride("claude-opus-5-5")).toBe(id);
  });
});
