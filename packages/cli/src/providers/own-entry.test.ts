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
 * Three pins here:
 *   1. behaviour — `ownEntry` refuses the inherited keys, and `parseModelSpec`
 *      hands back the raw name it was given, never a function or a prototype;
 *   2. the proxy's own gate — `isKnownProviderName(parsed.provider)`, the call
 *      shape of the explicit-spec check in `proxy-server.ts`, refuses a
 *      prototype name instead of throwing on it. Measured before the port, on
 *      pristine v14: `constructor@model` parsed to the `Object` function and
 *      the gate threw `TypeError: name.toLowerCase is not a function`;
 *   3. structure — no production source under this directory bracket-reads one
 *      of the maps named below, in either form (`X[k]` or the optional-chained
 *      `X?.[k]`, which answers the same inherited keys), whatever whitespace
 *      sits around the brackets (#641 R3). A new bracket read fails here, not
 *      in a 500.
 *
 * What this file cannot pin: the HTTP status the proxy answers downstream of
 * that refusal. v14's gate is `isKnownProviderName`, not main's §6b guard,
 * which lives in `proxy-server.ts` and is not ported here.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { parseModelSpec } from "./model-parser.js";
import { ownEntry } from "./own-entry.js";
import { isKnownProviderName } from "./unknown-shortcut.js";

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

describe("the proxy gate's call shape — isKnownProviderName(parsed.provider)", () => {
  // The two inherited keys the parse can reach: the provider half is
  // lowercased before the lookup, so `toString` never finds `Object.prototype`.
  for (const key of ["constructor", "__proto__"]) {
    test(`'${key}@model' is refused as unknown, never thrown on`, () => {
      const parsed = parseModelSpec(`${key}@some-model`);
      expect(() => isKnownProviderName(parsed.provider)).not.toThrow();
      expect(isKnownProviderName(parsed.provider)).toBe(false);
    });
  }

  test("control — a real shortcut is known", () => {
    expect(isKnownProviderName(parseModelSpec("or@some-model").provider)).toBe(true);
  });
});

describe("structure — no production source bracket-reads these maps", () => {
  const ROOT = join(import.meta.dir, "..");
  const MAP_NAMES = ["PROVIDER_SHORTCUTS", "API_KEY_MAP", "FRIENDLY_NAMES", "getShortcuts()"];
  // `?.[k]` is a bracket read too: it answers the same inherited `constructor`
  // and `__proto__` as `X[k]`, so the scan must see both forms.
  const BRACKET_READ =
    /(?:PROVIDER_SHORTCUTS|API_KEY_MAP|FRIENDLY_NAMES|getShortcuts\(\))\s*(?:\?\.)?\s*\[/;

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

  describe("the scan's own regex — pinned per form and per whitespace class, per map", () => {
    for (const name of MAP_NAMES) {
      test(`'${name}[k]' is a bracket read`, () => {
        expect(BRACKET_READ.test(`${name}[key]`)).toBe(true);
      });
      test(`'${name}?.[k]' is a bracket read`, () => {
        expect(BRACKET_READ.test(`${name}?.[key]`)).toBe(true);
      });
      // Whitespace is a CLASS, not a form (#641 R3). `X [k]` and a line-broken
      // `X\n[k]` are legal reads that the detector's two `\s*` sites are there
      // to catch. Each of these two goes red only when BOTH sites are lost: a
      // single remaining `\s*` absorbs the space either way.
      test(`'${name} [k]' is a bracket read`, () => {
        expect(BRACKET_READ.test(`${name} [key]`)).toBe(true);
      });
      test(`'${name}\\n  [k]' is a bracket read`, () => {
        expect(BRACKET_READ.test(`${name}\n  [key]`)).toBe(true);
      });
      // `X ?. [k]` is the only control that catches the loss of EITHER single
      // `\s*` site: a space sits before `?.` and another after it, so removing
      // either site misses this string while the two controls above stay green.
      test(`'${name} ?. [k]' is a bracket read`, () => {
        expect(BRACKET_READ.test(`${name} ?. [key]`)).toBe(true);
      });
    }

    test("negative — ownEntry(X, k) is not a bracket read", () => {
      for (const name of MAP_NAMES) {
        expect(BRACKET_READ.test(`ownEntry(${name}, key)`)).toBe(false);
      }
    });

    test("negative — Object.keys(getShortcuts()) is not a bracket read", () => {
      expect(BRACKET_READ.test("Object.keys(getShortcuts())")).toBe(false);
    });
  });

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
