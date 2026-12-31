/**
 * #641 (G4a bullet 2a, structural pin) — no `controller.error(` anywhere in
 * production sources under packages/cli/src.
 *
 * The proxy sits inside an agentic loop: `controller.error()` on a
 * ReadableStream the client is reading KILLS the client-visible response
 * mid-flight — a hang by another name. The rule has lived in CLAUDE.md
 * ("Never-Hang Constraints") with no assertion holding it; a re-platform that
 * reintroduces one call would pass every functional test and wedge the fleet.
 *
 * What counts as production: every .ts under packages/cli/src EXCEPT test
 * files (`*.test.ts`), the test-support harness (which legitimately calls
 * `controller.error` — see stub-fetch.ts), checked-in fixtures and — since
 * the v15.4.0 refresh (#641 R4 b) — upstream's `test-helpers/` directories
 * (see TEST_HELPERS_REACHERS: skipped as harness, and guarded). Comments
 * and string literals are stripped by a small state machine BEFORE detection,
 * so a mention in prose or a log message is not a hit — only a call site in
 * code is.
 *
 * Positive control: the same detector runs over a synthetic file that carries
 * a real call — if the detector can go blind, this test fails loudly instead
 * of certifying a broken scan. Mutation proof (observed 2026-10-24, queue
 * 1230Z grain 3): injecting `controller.error(` into a production source made
 * exactly this suite red; byte-exact restore made it green again.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";

const SRC_ROOT = join(import.meta.dir);

/**
 * Upstream v15 scatters its test harness over `test-helpers/` directories
 * under src — 10 of them on v15.4.0, 66 files: fakes, child-process fixtures,
 * canned upstreams. Upstream's own biome.json files them with `*.test.ts`.
 * They are harness like `test-support/`: a stub upstream may `controller.error(`
 * its own response body (providers/test-helpers/routing-setup-child.ts — the
 * stub-fetch case), so the corpus walk skips them as it skips test-support.
 *
 * The guard test keeps that exclusion honest. A scanned file that names a
 * `test-helpers/` module is harness only if it is listed here with its
 * reason, and no other scanned file may import a listed one: a production
 * module reached through the exclusion reddens this pin instead of hiding
 * in it. Measured on v15.4.0 (#641 R4 b): 831 scanned files, two reachers.
 */
const TEST_HELPERS_REACHERS: Record<string, string> = {
  "hooks/blind/support.ts":
    "the blind tests' support module (imports pane/test-helpers/hermetic-env.ts and test-helpers/stub-upstream.ts); imported by the hooks/blind/*.blind.test.ts files only",
  "mcp-e2e/runner.ts":
    "the MCP end-to-end runner (`bun run test:mcp`, root package.json) spawns pane/test-helpers/fake-interactive-child.ts by path",
  "mcp-blackbox/visible-typing-standin.ts":
    "the visible-typing stand-in child (upstream 15.8.0: a narrow copy of the fake interactive child's transcript routines) — a harness fixture spawned by the mcp-blackbox tests, it imports pane/test-helpers/repl-wrap.js only",
};

/** A quoted path that names a test-helpers module — an import specifier or a
 * path handed to a child process. A backtick counts only when the literal
 * starts like a path, so a path quoted in prose is not a reach. */
const TEST_HELPERS_NAMED =
  /["'][^"'\n]*test-helpers\/[^"'\n]*["']|`(?:\.{1,2}\/|\/|packages\/)[^`\n]*test-helpers\//;

const RELATIVE_SPECIFIER = /\b(?:from|import|require)\s*\(?\s*["']([^"']+)["']/g;

/** The file a relative specifier names, extension dropped; null when it names
 * no file of the tree. */
function resolveSpecifier(from: string, spec: string): string | null {
  if (!spec.startsWith(".")) return null;
  const base = join(dirname(from), spec);
  const candidates = [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    `${base}/index.ts`,
    base.replace(/\.js$/, ".ts"),
  ];
  for (const candidate of candidates) {
    try {
      if (statSync(candidate).isFile()) return candidate.replace(/\.tsx?$/, "");
    } catch {
      // not a file of the tree — next candidate
    }
  }
  return null;
}

/**
 * #641 landing, étape 7 (coordinator GO 12/11): the ONLY surviving
 * `controller.error(` call sites — the two stream-head sniffers, whose
 * replayed stream feeds a PARSER, never the client directly; a rejection
 * there is the parser's own error handling running (the conversion), not a
 * killed client stream. Every other former site (seam-tap, seam-transform,
 * raw's replay and fallback, the advisor tee, the two lease wrappers) now
 * terminates with a synthetic labeled terminal + close, or release + close
 * (#663 r1) — pinned in seam-neverhang-pins.test.ts.
 *
 * Each entry names its conversion pin BY TEST NAME: the pin seeds a rejection
 * in the upstream body after the sniffer's clean verdict and asserts a
 * labeled error terminal on the client side, through the real consumer
 * chain — responses: responses-leg.ts `{kind:"stream-error"}` →
 * responses-turn.ts `sink.endWithError/endWithText`; devin:
 * devin-connect.ts `finalize("error")` (an SSE `error` frame). The liveness
 * test below refuses an entry whose pin is gone from that file. Line-pinned
 * on purpose: a NEW site (or a line shift from a legitimate edit)
 * re-reddens this pin instead of passing silently.
 */
const V14_SEAM_SITES = new Map<string, string>([
  [
    "handlers/shared/stream-head-sniffer.ts:222",
    "responses sniffer: a replayed rejection ends as a labeled error terminal through the Responses chain",
  ],
  [
    "handlers/shared/devin-stream-head-sniffer.ts:190",
    "devin sniffer: a replayed rejection ends as a labeled error frame through the Devin chain",
  ],
]);

/** Call sites are what kill streams — a mention inside a string or comment
 * is not. Returns the file content with comments and string-literal contents
 * blanked (same length, so line numbers stay meaningful in error output). */
function stripCommentsAndStrings(src: string): string {
  const out: string[] = [];
  type State = "code" | "line" | "block" | "squote" | "dquote" | "tpl";
  let state: State = "code";
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    const next = src[i + 1] ?? "";
    if (state === "code") {
      if (ch === "/" && next === "/") {
        state = "line";
        out.push("  ");
        i++;
        continue;
      }
      if (ch === "/" && next === "*") {
        state = "block";
        out.push("  ");
        i++;
        continue;
      }
      if (ch === "'") {
        state = "squote";
        out.push(" ");
        continue;
      }
      if (ch === '"') {
        state = "dquote";
        out.push(" ");
        continue;
      }
      if (ch === "`") {
        state = "tpl";
        out.push(" ");
        continue;
      }
      out.push(ch);
      continue;
    }
    if (state === "line") {
      if (ch === "\n") {
        state = "code";
        out.push("\n");
      } else out.push(" ");
      continue;
    }
    if (state === "block") {
      if (ch === "*" && next === "/") {
        state = "code";
        out.push("  ");
        i++;
      } else out.push(ch === "\n" ? "\n" : " ");
      continue;
    }
    // string states: contents blanked, escapes honored
    if (ch === "\\") {
      out.push("  ");
      i++;
      continue;
    }
    if (
      (state === "squote" && ch === "'") ||
      (state === "dquote" && ch === '"') ||
      (state === "tpl" && ch === "`")
    ) {
      state = "code";
      out.push(" ");
      continue;
    }
    out.push(ch === "\n" ? "\n" : " ");
  }
  return out.join("");
}

const CALL_SITE = /controller\.error\s*\(/;

function findCallSites(content: string): number[] {
  const stripped = stripCommentsAndStrings(content);
  const hits: number[] = [];
  stripped.split("\n").forEach((line, idx) => {
    if (CALL_SITE.test(line)) hits.push(idx + 1);
  });
  return hits;
}

/** Production .ts files: everything under src except tests, the test-support
 * harness, checked-in fixtures and the `test-helpers/` harness directories
 * (TEST_HELPERS_REACHERS guards that last one). Same corpus in
 * prod-message-start-seed.test.ts — keep the two lists equal. */
function collectProdFiles(): string[] {
  const skipDirs = new Set([
    "test-support",
    "test-fixtures",
    "test-helpers",
    "node_modules",
    "dist",
  ]);
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry);
      if (statSync(full).isDirectory()) {
        if (!skipDirs.has(entry)) walk(full);
        continue;
      }
      if (!entry.endsWith(".ts") && !entry.endsWith(".tsx")) continue;
      if (entry.endsWith(".test.ts") || entry.endsWith(".test.tsx")) continue;
      files.push(full);
    }
  };
  walk(SRC_ROOT);
  return files;
}

describe("#641 G4a-2a — no controller.error( in production sources", () => {
  test("positive control: the detector flags a file that really carries a call", () => {
    const fixture = [
      "// a comment mentioning controller.error( is not a hit",
      'const msg = "controller.error( in a string is not a hit either";',
      "function boom(controller: ReadableStreamDefaultController) {",
      "  controller.error(new Error('kill the stream'));",
      "}",
    ].join("\n");
    const hits = findCallSites(fixture);
    // Line 4 is the only real call site; if the detector ever goes blind on
    // it, this pin is lying about the corpus below.
    expect(hits).toEqual([4]);
  });

  test("the scan covers the production corpus and finds zero call sites", () => {
    const files = collectProdFiles();
    // Guard against a silently-empty corpus (a path change making the walk
    // find nothing would otherwise certify a vacuous green).
    expect(files.length).toBeGreaterThan(100);
    const offenders: string[] = [];
    for (const f of files) {
      const rel = relative(SRC_ROOT, f).split(sep).join("/");
      const hits = findCallSites(readFileSync(f, "utf-8"));
      for (const line of hits) {
        if (V14_SEAM_SITES.has(`${rel}:${line}`)) continue;
        offenders.push(`${f}:${line}`);
      }
    }
    expect(
      offenders.length === 0
        ? "no controller.error( call sites in production sources"
        : `controller.error( found at:\n  ${offenders.join("\n  ")}`
    ).toBe("no controller.error( call sites in production sources");
  });

  test("the test-helpers exclusion hides no production module", () => {
    const files = collectProdFiles();
    const rel = (f: string) => relative(SRC_ROOT, f).split(sep).join("/");
    const listed = new Map<string, string>(
      Object.keys(TEST_HELPERS_REACHERS).map((path) => [
        join(SRC_ROOT, path).replace(/\.tsx?$/, ""),
        path,
      ])
    );
    const seen = new Set<string>();
    const unlisted: string[] = [];
    const imported: string[] = [];
    for (const f of files) {
      const text = readFileSync(f, "utf-8");
      if (TEST_HELPERS_NAMED.test(text)) {
        if (rel(f) in TEST_HELPERS_REACHERS) seen.add(rel(f));
        else unlisted.push(rel(f));
      }
      RELATIVE_SPECIFIER.lastIndex = 0;
      for (let m = RELATIVE_SPECIFIER.exec(text); m; m = RELATIVE_SPECIFIER.exec(text)) {
        const target = resolveSpecifier(f, m[1]);
        if (!target || target === f.replace(/\.tsx?$/, "")) continue;
        const name = listed.get(target);
        if (name) imported.push(`${rel(f)} imports ${name}`);
      }
    }
    expect(
      unlisted.length === 0
        ? "only listed harness files name a test-helpers module"
        : `unlisted scanned files reach test-helpers/ — production code reached through the exclusion, or a harness runner to list with its reason:\n  ${unlisted.join("\n  ")}`
    ).toBe("only listed harness files name a test-helpers module");
    expect(
      imported.length === 0
        ? "no scanned file imports a listed harness file"
        : `listed harness files are imported by scanned code:\n  ${imported.join("\n  ")}`
    ).toBe("no scanned file imports a listed harness file");
    // A listed file that names nothing is stale: the entry would quietly
    // excuse the next production module dropped at that path.
    expect([...seen].sort()).toEqual(Object.keys(TEST_HELPERS_REACHERS).sort());
  });

  test("every surviving site names a conversion pin that exists", () => {
    // An allowlist entry without its pin is an unpinned rejection: the entry
    // would keep certifying a site nobody proves converted. The pin file is
    // read from disk, so deleting the test (not just failing it) reddens
    // here too.
    const pinFile = readFileSync(join(SRC_ROOT, "seam-neverhang-pins.test.ts"), "utf-8");
    for (const [site, pin] of V14_SEAM_SITES) {
      expect(
        pinFile.includes(pin),
        `${site} names pin "${pin}" — present in seam-neverhang-pins.test.ts?`
      ).toBe(true);
    }
  });
});
