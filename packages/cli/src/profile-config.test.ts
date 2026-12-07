import { afterAll, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
  type ClaudishProfileConfig,
  configExists,
  configFilePath,
  getConfigPath,
  getModelMapping,
  loadConfig,
  loadLocalConfig,
  mergeLoadedConfig,
} from "./profile-config.js";
import { profileFailureReason } from "./profile-shape.js";

// #410 — loadConfig() is a hand-rolled field-by-field copy; a field present in
// the interface but missing from the copy list is silently dropped from every
// running proxy. That is exactly how `inboundKeys` shipped dead: #402 wired the
// resolver and the middleware, the loader dropped the field, and the scoped-key
// unit tests built configs directly — bypassing this merge — so nothing caught
// it. These pins hold the copy list itself.
describe("mergeLoadedConfig (#410)", () => {
  it("preserves inboundKeys — the field loadConfig used to drop silently", () => {
    const inboundKeys = {
      "external-vllm": {
        key: "${EXTERNAL_VLLM_KEY}",
        allowModels: ["frognano-4b", "mini"],
        maxConcurrency: 2,
      },
    };
    const merged = mergeLoadedConfig({ inboundKeys });
    expect(merged.inboundKeys).toEqual(inboundKeys);
  });

  it("absent inboundKeys stays absent (no placeholder object)", () => {
    expect(mergeLoadedConfig({}).inboundKeys).toBeUndefined();
  });

  it("preserves the other fields the proxy reads (routing, customEndpoints, apiKeys, proxyKey)", () => {
    const merged = mergeLoadedConfig({
      routing: { mini: ["frognano@mini"] },
      customEndpoints: { frognano: { models: ["frognano-4b"] } },
      apiKeys: { EXTERNAL_VLLM_KEY: "value" },
      proxyKey: "pk",
      proxyKeyPrevious: "old-pk",
      providerConcurrency: { "glm-coding": 4 },
    });
    expect(merged.routing).toEqual({ mini: ["frognano@mini"] });
    expect(merged.customEndpoints).toEqual({ frognano: { models: ["frognano-4b"] } });
    expect(merged.apiKeys).toEqual({ EXTERNAL_VLLM_KEY: "value" });
    expect(merged.proxyKey).toBe("pk");
    expect(merged.proxyKeyPrevious).toBe("old-pk");
    expect(merged.providerConcurrency).toEqual({ "glm-coding": 4 });
  });
});

// #791 — CLAUDISH_CONFIG_PATH moves the resolved config path for the whole
// process. Read per call (never latched at import), so a test can set it in
// beforeAll; unset, the value is the historical ~/.claudish/config.json.
describe("configFilePath override (#791)", () => {
  it("unset resolves to ~/.claudish/config.json", () => {
    const prev = process.env.CLAUDISH_CONFIG_PATH;
    delete process.env.CLAUDISH_CONFIG_PATH;
    try {
      expect(configFilePath()).toBe(join(homedir(), ".claudish", "config.json"));
    } finally {
      if (prev !== undefined) process.env.CLAUDISH_CONFIG_PATH = prev;
    }
  });

  it("set overrides every reader (getConfigPath and configExists follow it)", () => {
    const prev = process.env.CLAUDISH_CONFIG_PATH;
    process.env.CLAUDISH_CONFIG_PATH = join(tmpdir(), "no-such-claudish-791", "config.json");
    try {
      expect(configFilePath()).toBe(process.env.CLAUDISH_CONFIG_PATH);
      expect(getConfigPath()).toBe(process.env.CLAUDISH_CONFIG_PATH);
      expect(configExists()).toBe(false); // the override is followed, not ignored
    } finally {
      if (prev === undefined) delete process.env.CLAUDISH_CONFIG_PATH;
      else process.env.CLAUDISH_CONFIG_PATH = prev;
    }
  });
});

// #1246 — a profile PRESENT in config.json but written without the `models`
// key (a demo config carried `modelMap` instead) made `getModelMapping` return
// `undefined`. Its one production caller, `startNativePinAutoWatch`, read
// `configured[family]` on it 30 s after the boot: unhandled rejection, and
// the standalone proxy went down after it had already answered /health.
describe("getModelMapping (#1246)", () => {
  it("a profile present without `models` yields an empty mapping, never undefined", () => {
    const prev = process.env.CLAUDISH_CONFIG_PATH;
    const dir = mkdtempSync(join(tmpdir(), "claudish-1246-"));
    process.env.CLAUDISH_CONFIG_PATH = join(dir, "config.json");
    try {
      writeFileSync(
        process.env.CLAUDISH_CONFIG_PATH,
        JSON.stringify({
          version: "1.0.0",
          defaultProfile: "bare",
          profiles: {
            // The exact shape of the reported crash: no `models` key at all.
            bare: {
              name: "bare",
              createdAt: "2026-11-28T06:29:00.000Z",
              updatedAt: "2026-11-28T06:29:00.000Z",
            },
          },
        })
      );
      const mapping = getModelMapping("bare");
      expect(mapping).not.toBeUndefined();
      expect(mapping).toEqual({});
    } finally {
      if (prev === undefined) delete process.env.CLAUDISH_CONFIG_PATH;
      else process.env.CLAUDISH_CONFIG_PATH = prev;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// #1525 — the config loader reads the same file as the stored-key reader, just
// after it, at every start. Its warning used to print the parser's own message:
// on a value pasted without its quotes, Bun quotes the whole token — the key,
// in the journal, once per loadConfig() call. The reason is now the closed
// vocabulary of profile-shape.ts, built from the file's shape.
describe("loadConfig / loadLocalConfig warning (#1525)", () => {
  // Letters and digits only: the token a runtime quotes in full.
  const PLANTED = "skPLANTEDunquoted5f1e9cVALUE";
  const FRAGMENTS = [PLANTED, PLANTED.slice(0, 8), PLANTED.slice(-8)];
  const GLOBAL = "Warning: Failed to load config, using defaults: ";
  const LOCAL = "Warning: Failed to load local config: ";
  /** Every sandbox this block made; each removed by name at the end of the block. */
  const sandboxes: string[] = [];
  afterAll(() => {
    for (const dir of sandboxes) rmSync(dir, { recursive: true, force: true });
  });

  /** What console.error printed while `fn` ran. */
  function errorLines(fn: () => unknown): string[] {
    const lines: string[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => {
      lines.push(args.map(String).join(" "));
    };
    try {
      fn();
    } finally {
      console.error = original;
    }
    return lines;
  }

  /** A sandbox dir with a profile in it; `asDirectory` puts a directory where the file should be. */
  function sandbox(content: string | null, asDirectory = false): { dir: string; path: string } {
    const dir = mkdtempSync(join(tmpdir(), "claudish-1525-"));
    sandboxes.push(dir);
    const path = join(dir, "config.json");
    if (asDirectory) mkdirSync(path);
    else if (content !== null) writeFileSync(path, content, "utf-8");
    return { dir, path };
  }

  function loadAgainst(path: string): { config: unknown; lines: string[] } {
    const prev = process.env.CLAUDISH_CONFIG_PATH;
    process.env.CLAUDISH_CONFIG_PATH = path;
    let config: unknown;
    try {
      const lines = errorLines(() => {
        config = loadConfig();
      });
      return { config, lines };
    } finally {
      // biome-ignore lint/performance/noDelete: the variable must return to UNSET — any value would be read as a path
      if (prev === undefined) delete process.env.CLAUDISH_CONFIG_PATH;
      else process.env.CLAUDISH_CONFIG_PATH = prev;
    }
  }

  it("K1525p — an UNQUOTED value: one closed reason, the defaults, and no fragment of the value", () => {
    const { path } = sandbox(
      `{\n  "apiKeys": { "DEEPSEEK_API_KEY": ${PLANTED} },\n  "defaultProfile": "plant"\n}\n`
    );
    const { config, lines } = loadAgainst(path);
    expect(lines).toEqual([`${GLOBAL}invalid JSON`]);
    for (const fragment of FRAGMENTS) expect(lines.join("\n")).not.toContain(fragment);
    // The fallback is the old one: the defaults, whole.
    expect((config as ClaudishProfileConfig).apiKeys).toBeUndefined();
    expect((config as ClaudishProfileConfig).defaultProfile).toBe("default");
  });

  it("K1525p — the issue's own fixture, a comment: the same reason", () => {
    const { path } = sandbox(
      `{\n  // added while adding a key ${PLANTED}\n  "apiKeys": { "DEEPSEEK_API_KEY": "${PLANTED}" }\n}\n`
    );
    const { lines } = loadAgainst(path);
    expect(lines).toEqual([`${GLOBAL}invalid JSON`]);
    for (const fragment of FRAGMENTS) expect(lines.join("\n")).not.toContain(fragment);
  });

  it("K1525p — a JSON null: the throw is a TypeError, and its message is not printed either", () => {
    const { lines } = loadAgainst(sandbox("null").path);
    expect(lines).toEqual([`${GLOBAL}not a JSON object`]);
  });

  it("K1525p — a file that cannot be read at all names the errno code, never the path", () => {
    const { dir, path } = sandbox(null, true);
    const { lines } = loadAgainst(path);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(
      /^Warning: Failed to load config, using defaults: cannot read file( \([A-Z0-9_]{1,32}\))?$/
    );
    expect(lines[0]).not.toContain(dir);
  });

  it("K1525p — a readable profile prints nothing and keeps its keys", () => {
    const { path } = sandbox(JSON.stringify({ apiKeys: { DEEPSEEK_API_KEY: PLANTED } }));
    const { config, lines } = loadAgainst(path);
    expect(lines).toEqual([]);
    expect((config as ClaudishProfileConfig).apiKeys).toEqual({ DEEPSEEK_API_KEY: PLANTED });
  });

  it("K1525p — the LOCAL loader (a .claudish.json in the working directory) follows the same rule", () => {
    const { dir } = sandbox(null);
    writeFileSync(
      join(dir, ".claudish.json"),
      `{\n  "profiles": { "plant": {} },\n  "routing": { "x": ${PLANTED} }\n}\n`,
      "utf-8"
    );
    const cwd = process.cwd();
    process.chdir(dir);
    let config: unknown;
    try {
      const lines = errorLines(() => {
        config = loadLocalConfig();
      });
      expect(lines).toEqual([`${LOCAL}invalid JSON`]);
      for (const fragment of FRAGMENTS) expect(lines.join("\n")).not.toContain(fragment);
      expect(config).toBeNull();
    } finally {
      process.chdir(cwd);
    }
  });

  it("K1525r — profileFailureReason is pure: one branch per case, and an error's message is never read", () => {
    // The read itself failed: an errno code, or nothing.
    expect(profileFailureReason(undefined, { code: "EACCES" })).toBe("cannot read file (EACCES)");
    expect(
      profileFailureReason(undefined, new Error(`EACCES: permission denied, open '/x/${PLANTED}'`))
    ).toBe("cannot read file");
    expect(profileFailureReason(undefined, { code: PLANTED })).toBe("cannot read file"); // not a code
    // A parse failure: the text's shape.
    expect(profileFailureReason(`{"K": ${PLANTED}}`, new SyntaxError(PLANTED))).toBe(
      "invalid JSON"
    );
    expect(profileFailureReason("{", new SyntaxError(PLANTED))).toBe(
      "invalid JSON (the text does not end with '}')"
    );
    expect(profileFailureReason("", new SyntaxError(PLANTED))).toBe("empty file");
    // The text parses: the throw came from using something that is not a table.
    expect(profileFailureReason("null", new TypeError(PLANTED))).toBe("not a JSON object");
  });
});
