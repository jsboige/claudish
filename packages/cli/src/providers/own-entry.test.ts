/**
 * #1544 on `replatform/v14` — a provider map read with a KEY THE USER WROTE
 * answers only its OWN properties.
 *
 * `main` got this helper with #1544; v14 kept the bracket reads, and v14's own
 * trees have more sites than main's (three shortcut reads in `routing-rules.ts`
 * including `fallbackProviderFor`, two `API_KEY_MAP` reads in the credential
 * probe, and `getShortcuts()[raw]` in the quota command). A plain object owns
 * neither `constructor` nor `__proto__`, but it INHERITS both: a bracket read
 * answers the `Object` function for the first and `Object.prototype` for the
 * second, where the rest of the code expects a string.
 *
 * Two pins here:
 *   1. behaviour — `ownEntry` refuses the inherited keys, and `parseModelSpec`
 *      hands back the raw name it was given, never a function or a prototype;
 *   2. structure — no production source under this directory bracket-reads one
 *      of the maps named below. A new bracket read fails here, not in a 500.
 *
 * What this file cannot pin: the routing answer downstream of the parse. A
 * prototype name reaches the "unknown provider" refusal through
 * `isKnownProviderName`, which is v14's own gate rather than main's guard.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { parseModelSpec } from "./model-parser.js";
import { ownEntry } from "./own-entry.js";

const INHERITED_KEYS = ["constructor", "__proto__", "toString", "hasOwnProperty", "valueOf"];

describe("ownEntry (#1544) — the record's OWN entry only", () => {
  test("an own property reads back, value and type intact", () => {
    expect(ownEntry({ cx: "codex" }, "cx")).toBe("codex");
  });

  test("a missing key is undefined, never a throw", () => {
    expect(ownEntry({ cx: "codex" }, "nope")).toBeUndefined();
  });

  for (const key of INHERITED_KEYS) {
    test(`the inherited '${key}' is not an entry`, () => {
      expect(ownEntry({ cx: "codex" }, key)).toBeUndefined();
    });
  }
});

describe("parseModelSpec — the provider half stays a string", () => {
  for (const key of INHERITED_KEYS) {
    test(`'${key}@model' parses to the raw provider name, not an inherited value`, () => {
      const parsed = parseModelSpec(`${key}@some-model`);
      // The parser lowercases the provider half before it resolves it.
      expect(typeof parsed.provider).toBe("string");
      expect(parsed.provider).toBe(key.toLowerCase());
    });
  }
});

describe("structure — no production source bracket-reads these maps", () => {
  const ROOT = join(import.meta.dir, "..");
  const BRACKET_READ = /(?:PROVIDER_SHORTCUTS|API_KEY_MAP|FRIENDLY_NAMES|getShortcuts\(\))\s*\[/;

  function sources(dir: string): string[] {
    const out: string[] = [];
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        out.push(...sources(path));
      } else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) {
        out.push(path);
      }
    }
    return out;
  }

  test("the walk sees a production tree (a broken scan cannot pass)", () => {
    expect(sources(ROOT).length).toBeGreaterThan(100);
  }, 30000);

  test("no bracket read of PROVIDER_SHORTCUTS, API_KEY_MAP, FRIENDLY_NAMES or getShortcuts()", () => {
    const offenders: string[] = [];
    for (const path of sources(ROOT)) {
      for (const [index, line] of readFileSync(path, "utf-8").split("\n").entries()) {
        if (BRACKET_READ.test(line)) offenders.push(`${path}:${index + 1}: ${line.trim()}`);
      }
    }
    expect(offenders).toEqual([]);
  }, 30000);
});
