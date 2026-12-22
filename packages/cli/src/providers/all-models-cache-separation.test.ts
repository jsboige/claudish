import { describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { ALL_MODELS_CACHE_PATH } from "./all-models-cache.js";
import { mcpModelsListPath } from "./mcp-models-list.js";

const sourceRoot = resolve(import.meta.dir, "..");
const mcpServerPath = resolve(sourceRoot, "mcp-server.ts");

function sourceFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      // A dot folder holds no production source, and two sibling suites keep theirs
      // INSIDE this tree, removed after each test (`.muse-reporting-` next to
      // muse-reporting.test.ts, `.preflight-reporting-` at the src root). A folder
      // listed here and gone by the read is the ENOENT of #1890.
      if (entry.name.startsWith(".")) continue;
      if (entry.name !== "node_modules" && entry.name !== "dist") files.push(...sourceFiles(path));
    } else if (entry.isFile() && !entry.name.endsWith(".test.ts")) {
      files.push(path);
    }
  }
  return files;
}

// `all-models.json` retired by the v3 catalog; `openrouter-models.json` retired
// by the #1054 merge resolution — this base's MCP list now goes through main's
// #1028/#1046 mcp-models-list.ts (mcp-models-list.json, per-call path,
// never-hang degradation), the newer evolution of the SAME separation this suite
// pins. Two list files would be a fork, not a union.
const retiredLiteral = /["'](?:all-models|openrouter-models)\.json["']/;
const pathConstruction = /\b(?:join|resolve)\s*\(|=/;

/** `file:line` of every retired cache path writer under `root`, as `read` sees each file. */
function retiredCachePathWriters(root: string, read: (file: string) => string): string[] {
  const offenders: string[] = [];
  for (const file of sourceFiles(root)) {
    const lines = read(file).split("\n");
    for (const [index, line] of lines.entries()) {
      if (retiredLiteral.test(line) && pathConstruction.test(line)) {
        offenders.push(`${relative(root, file)}:${index + 1}`);
      }
    }
  }
  return offenders;
}

describe("catalog cache file separation", () => {
  // Mutation targets: all-models-cache.ts:102 and mcp-models-list.ts:43-48
  // (mcpModelsListPath). Restoring either writer to a retired filename makes
  // these path/source guards fail.
  test("the cloud models catalog uses its v3-specific cache file", () => {
    expect(
      ALL_MODELS_CACHE_PATH.endsWith(`${sep}.claudish${sep}cloud-models-catalog-v3.json`)
    ).toBe(true);
  });

  test("production source does not assign or join the retired cache filenames", () => {
    const read: string[] = [];
    const offenders = retiredCachePathWriters(sourceRoot, (file) => {
      read.push(file);
      return readFileSync(file, "utf-8");
    });

    // Scope: the scan still reaches the two files a retired filename is written to.
    expect(read).toContain(resolve(sourceRoot, "providers", "all-models-cache.ts"));
    expect(read).toContain(resolve(sourceRoot, "providers", "mcp-models-list.ts"));
    expect(offenders, `retired cache path writers:\n${offenders.join("\n")}`).toEqual([]);
  });

  test("a dot folder under the scanned root is not walked, so nothing inside it is read", () => {
    // #1890: planted where the failing scan met one — providers/meta-muse, the
    // folder muse-reporting.test.ts keeps its `.muse-reporting-` scratch in. The
    // scan runs with a reader that records every path it is asked for. Remove the
    // `startsWith(".")` skip in sourceFiles() and both assertions on `dot` fail.
    const host = join(sourceRoot, "providers", "meta-muse");
    const dot = mkdtempSync(join(host, ".1890-pin-"));
    try {
      // A plain-named subfolder: the skip prunes the whole subtree, not the one
      // dot-named entry. The line is an offender for the guard above if ever read.
      const plain = join(dot, "plain");
      mkdirSync(plain);
      writeFileSync(join(plain, "planted.txt"), 'const cache = join(home, "all-models.json");\n');

      const read: string[] = [];
      const offenders = retiredCachePathWriters(sourceRoot, (file) => {
        read.push(file);
        return readFileSync(file, "utf-8");
      });

      // Premise: the folder that holds the dot folder is still walked.
      const hostsOwnFiles = read.filter((file) => {
        const rest = relative(host, file);
        return rest !== "" && !rest.startsWith("..") && !rest.includes(sep);
      });
      expect(hostsOwnFiles.length).toBeGreaterThan(0);

      expect(read.filter((file) => file.startsWith(dot + sep))).toEqual([]);
      expect(offenders).toEqual([]);
    } finally {
      rmSync(dot, { recursive: true, force: true });
    }
    expect(existsSync(dot), "the pin left its folder in the source tree").toBe(false);
  });

  test("the MCP OpenRouter list uses its own cache file without importing the server", () => {
    // Mechanism (written down, #1054 CR B3b): main's loadMcpModelsList, in the
    // dedicated mcp-models-list.ts module — its own file, read per call, never
    // the shared catalog cache, and no cache-path constant inside the server
    // source. v14's OPENROUTER_MODELS_CACHE_PATH / openrouter-models.json
    // variant is retired by that choice.
    expect(mcpModelsListPath().endsWith(`${sep}.claudish${sep}mcp-models-list.json`)).toBe(true);
    const source = readFileSync(mcpServerPath, "utf-8");
    expect(source).toMatch(
      /import\s*\{[^}]*loadMcpModelsList[^}]*\}\s*from\s*["'][^"']*mcp-models-list\.js["']/
    );
    expect(source).not.toMatch(/openrouter-models\.json/);
  });
});
