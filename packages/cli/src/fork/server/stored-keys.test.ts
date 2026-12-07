/**
 * #1525 — a stored profile that cannot be read is SAID, not swallowed.
 *
 * `loadStoredApiKeys()` copies `~/.claudish/config.json`'s `apiKeys` and
 * `endpoints` into the environment when the CLI and the container proxy start.
 * It caught everything and said nothing, so one hand-edit too many took every
 * stored key with it while the proxy stayed healthy and its cascades armed.
 *
 * The unit half runs the reader against sandbox profiles — a fresh
 * environment object and a temp file per case, never the seat's own profile.
 * The structural half pins the wiring from the source: importing
 * standalone-proxy.ts or index.ts starts a real proxy or the real CLI, and the
 * defect lived in TWO copies of the function, so "no copy left" is part of the
 * contract. The end-to-end half runs the CLI's `telemetry status` (an early,
 * read-only exit) against a sandbox profile: silent when it reads, one stderr
 * line when it does not.
 *
 * Every planted value in this file is a fake; the sweep at the end asserts
 * that none of them ever reached a log line.
 *
 * Two halves were added by the cross-seat review. The loader half: the config
 * loader reads the same file just after the reader, at every start, and its
 * warning printed the parser's own message — K1525o runs the REAL proxy entry
 * under Bun against an UNQUOTED value (the token a runtime quotes in full) and
 * reads everything the start printed. The name half: a name is printed only in
 * a variable's shape (K1525n), and every environment name the sources read has
 * it (K1525q).
 */

import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { jsonShapeFailure } from "../../profile-shape.js";
import { type StoredKeysReport, loadStoredApiKeys } from "./stored-keys.js";

const PLANT = {
  DEEPSEEK: "sk-plant-deepseek-5f1e9cVALUE",
  ZAI: "sk-plant-zai-7a3b0dVALUE",
  ZAI2: "sk-plant-zai2-c4d8e1VALUE",
  OLLAMA: "http://plant-endpoint.invalid:11434",
  // Letters and digits only, no dash: the token a runtime quotes IN FULL.
  UNQUOTED: "skPLANTEDunquoted5f1e9cVALUE",
};
const PLANT_VALUES = Object.values(PLANT);

const dirs: string[] = [];
/** A fresh temp dir per case; removed by name at the end of the file. */
function sandboxDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "claudish-stored-keys-"));
  dirs.push(dir);
  return dir;
}
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const everyLine: string[] = [];

interface Run {
  report: StoredKeysReport;
  lines: { line: string; warn: boolean }[];
  env: Record<string, string | undefined>;
}

/** `content` null = no profile file at all. `explicitPath` false = the path must come from the environment. */
function run(
  content: string | null,
  env: Record<string, string | undefined> = {},
  explicitPath = true
): Run {
  const dir = sandboxDir();
  const configPath = join(dir, "config.json");
  if (content !== null) writeFileSync(configPath, content, "utf-8");
  const lines: Run["lines"] = [];
  const target: Record<string, string | undefined> = { ...env };
  const report = loadStoredApiKeys({
    env: target,
    configPath: explicitPath ? configPath : undefined,
    log: (line, warn) => {
      lines.push({ line, warn });
      everyLine.push(line);
    },
  });
  return { report, lines, env: target };
}

const written = (env: Record<string, string | undefined>) =>
  Object.entries(env).filter(([, v]) => v !== undefined);

/** The proxy entry's own readiness line: seeing it beats sleeping, and a start that dies is not waited for. */
const PROXY_READY = "Standalone proxy running";
/** An unusual port: the pin needs the entry to reach its readiness line, nothing else. */
const PROXY_PORT = "39197";
/** What a start needs from the seat's environment — and nothing else: no key, no relay upstream. */
const START_ENV = [
  "PATH",
  "SYSTEMROOT",
  "WINDIR",
  "COMSPEC",
  "PATHEXT",
  "TEMP",
  "TMP",
  "TMPDIR",
  "HOME",
  "USERPROFILE",
  "APPDATA",
  "LOCALAPPDATA",
  "PROGRAMFILES",
  "USERNAME",
  "LANG",
];

interface Started {
  out: string;
  err: string;
  /** The entry reached its readiness line before it was stopped. */
  ready: boolean;
  /** The lines, on either stream, that carry `needle`. */
  of: (needle: string) => string[];
}

/**
 * The REAL container proxy entry, started under Bun against a sandbox profile
 * and stopped at its readiness line: everything it printed until then.
 */
async function runProxyEntry(profile: string): Promise<Started> {
  const dir = sandboxDir(); // cwd too: the entry runs dotenv, and no .env of the seat must be read
  const configPath = join(dir, "config.json");
  writeFileSync(configPath, profile, "utf-8");
  const env: Record<string, string> = { CLAUDISH_CONFIG_PATH: configPath, NO_COLOR: "1" };
  for (const name of START_ENV) {
    const value =
      process.env[name] ?? process.env[name.toUpperCase()] ?? process.env[name.toLowerCase()];
    if (value !== undefined) env[name] = value;
  }
  const proc = Bun.spawn(
    [
      process.execPath,
      "--no-env-file",
      "run",
      join(import.meta.dir, "standalone-proxy.ts"),
      "--port",
      PROXY_PORT,
      "--host",
      "127.0.0.1",
    ],
    { cwd: dir, env, stdout: "pipe", stderr: "pipe" }
  );
  const text = { out: "", err: "" };
  const pump = async (stream: ReadableStream<Uint8Array>, key: "out" | "err"): Promise<void> => {
    const decoder = new TextDecoder();
    for await (const chunk of stream) text[key] += decoder.decode(chunk);
  };
  const pumped = Promise.all([pump(proc.stdout, "out"), pump(proc.stderr, "err")]);
  let ready = false;
  for (const deadline = Date.now() + 30_000; Date.now() < deadline; await Bun.sleep(25)) {
    if (text.out.includes(PROXY_READY)) {
      ready = true;
      break;
    }
    if (proc.exitCode !== null) break; // it died on its own: nothing more will be printed
  }
  proc.kill();
  await proc.exited;
  await pumped;
  return {
    ...text,
    ready,
    of: (needle) =>
      [...text.out.split(/\r?\n/), ...text.err.split(/\r?\n/)].filter((l) => l.includes(needle)),
  };
}

/** Every production TypeScript file under `dir` — tests and test-support excluded. */
function productionSources(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== "test-support" && entry.name !== "node_modules") {
        files.push(...productionSources(path));
      }
    } else if (path.endsWith(".ts") && !path.endsWith(".test.ts")) {
      files.push(path);
    }
  }
  return files;
}

describe("#1525 — a stored profile that cannot be read is said, not swallowed", () => {
  test("K1525a — the issue's case: a profile with a hand-added comment starts with zero key and ONE warning line", () => {
    const profile = [
      "{",
      "  // added 07/12 while adding a key",
      `  "apiKeys": { "DEEPSEEK_API_KEY": "${PLANT.DEEPSEEK}", "ZAI_API_KEY": "${PLANT.ZAI}" }`,
      "}",
      "",
    ].join("\n");
    const { report, lines, env } = run(profile);
    // The start is not stopped: the reader returns, and the fallback is the old one.
    expect(written(env)).toEqual([]);
    expect(report.unreadable).toBe("invalid JSON");
    expect(report.keys).toEqual([]);
    expect(lines).toEqual([
      { line: "[Keys] profile unreadable (invalid JSON) — 0 stored key loaded", warn: true },
    ]);
    // Names and counts only — and here not even a name: the file could not be read.
    expect(lines[0].line).not.toContain("DEEPSEEK_API_KEY");
    expect(lines[0].line).not.toContain("apiKeys");
  });

  test("K1525b — a valid profile loads its keys and endpoints, and the line carries names, never a value", () => {
    const profile = JSON.stringify({
      apiKeys: {
        DEEPSEEK_API_KEY: PLANT.DEEPSEEK,
        ZAI_API_KEY: PLANT.ZAI,
        ZAI_API_KEY2: PLANT.ZAI2,
      },
      endpoints: { OLLAMA_HOST: PLANT.OLLAMA },
    });
    const { report, lines, env } = run(profile);
    expect(env.DEEPSEEK_API_KEY).toBe(PLANT.DEEPSEEK);
    expect(env.ZAI_API_KEY).toBe(PLANT.ZAI);
    expect(env.ZAI_API_KEY2).toBe(PLANT.ZAI2);
    expect(env.OLLAMA_HOST).toBe(PLANT.OLLAMA);
    expect(report.keys).toEqual(["DEEPSEEK_API_KEY", "ZAI_API_KEY", "ZAI_API_KEY2"]);
    expect(report.endpoints).toEqual(["OLLAMA_HOST"]);
    expect(lines).toHaveLength(1);
    expect(lines[0].warn).toBe(false);
    // The issue's line, names in profile order, the endpoints clause after it.
    expect(lines[0].line).toBe(
      "[Keys] loaded 3 stored key(s): DEEPSEEK_API_KEY, ZAI_API_KEY, ZAI_API_KEY2 · 1 endpoint(s): OLLAMA_HOST"
    );
    for (const value of PLANT_VALUES) expect(lines[0].line).not.toContain(value);
  });

  test("K1525c — an already-set variable wins and is said; a non-string value is not written and is said", () => {
    const profile = JSON.stringify({
      apiKeys: { ZAI_API_KEY: PLANT.ZAI, DEEPSEEK_API_KEY: 12345, KIMI_API_KEY: PLANT.DEEPSEEK },
    });
    const { report, lines, env } = run(profile, { ZAI_API_KEY: "from-the-environment" });
    expect(env.ZAI_API_KEY).toBe("from-the-environment");
    expect(env.KIMI_API_KEY).toBe(PLANT.DEEPSEEK);
    expect(env.DEEPSEEK_API_KEY).toBeUndefined();
    expect(report.keys).toEqual(["KIMI_API_KEY"]);
    expect(report.notLoaded).toEqual([
      { name: "ZAI_API_KEY", reason: "already set in the environment" },
      { name: "DEEPSEEK_API_KEY", reason: "not a string" },
    ]);
    expect(lines).toHaveLength(1);
    // Something stored did not make it: a warning, on the same single line.
    expect(lines[0].warn).toBe(true);
    expect(lines[0].line).toBe(
      "[Keys] loaded 1 stored key(s): KIMI_API_KEY — not loaded: ZAI_API_KEY (already set in the environment), DEEPSEEK_API_KEY (not a string)"
    );
  });

  test("K1525d — no profile file: nothing loaded, nothing printed (as before the fix)", () => {
    const { report, lines, env } = run(null);
    expect(written(env)).toEqual([]);
    expect(report).toEqual({
      keys: [],
      endpoints: [],
      notLoaded: [],
      empty: [],
      malformed: [],
      hidden: 0,
    });
    expect(lines).toEqual([]);
  });

  test("K1525e — the reason is a closed vocabulary: each unreadable shape, and no fragment of the file in the line", () => {
    const UNREADABLE = "[Keys] profile unreadable (";
    const cases: Array<[string, string | null, string]> = [
      ["an empty file", "", "empty file"],
      ["a whitespace-only file", "  \n\t\r\n", "empty file"],
      ["a trailing comma", '{ "apiKeys": { "K": "x" }, }', "invalid JSON"],
      [
        "a truncated write",
        `{"apiKeys": {"DEEPSEEK_API_KEY": "${PLANT.DEEPSEEK}`,
        `invalid JSON (the text does not end with '}')`,
      ],
      [
        "text after the object",
        `{"apiKeys": {}}\n// note ${PLANT.ZAI}`,
        `invalid JSON (the text does not end with '}')`,
      ],
      [
        "a comment before the object",
        `// note\n{"apiKeys": {"DEEPSEEK_API_KEY": "${PLANT.DEEPSEEK}"}}`,
        "not a JSON object",
      ],
      [
        "a byte-order mark",
        `\uFEFF{"apiKeys": {"DEEPSEEK_API_KEY": "${PLANT.DEEPSEEK}"}}`,
        "invalid JSON (byte-order mark)",
      ],
      ["a JSON array", `[{"DEEPSEEK_API_KEY": "${PLANT.DEEPSEEK}"}]`, "not a JSON object"],
      ["a JSON null", "null", "not a JSON object"],
      ["a JSON string", `"${PLANT.DEEPSEEK}"`, "not a JSON object"],
    ];
    for (const [what, content, reason] of cases) {
      const { report, lines, env } = run(content, { UNRELATED: "kept" });
      expect(written(env)).toEqual([["UNRELATED", "kept"]]); // zero key, whatever was there untouched
      expect(report.unreadable, what).toBe(reason);
      expect(lines).toHaveLength(1);
      expect(lines[0].warn).toBe(true);
      expect(lines[0].line.startsWith(UNREADABLE), what).toBe(true);
      expect(lines[0].line, what).toBe(`${UNREADABLE}${reason}) — 0 stored key loaded`);
      for (const value of PLANT_VALUES) expect(lines[0].line).not.toContain(value);
      expect(lines[0].line).not.toContain("DEEPSEEK_API_KEY");
      // The reason itself is fixed text: no quote, no backslash, no brace beyond the one it names.
      expect(reason).toMatch(/^(empty file|not a JSON object|invalid JSON( \(.+\))?)$/);
    }
  });

  test("K1525f — jsonShapeFailure is pure: one branch per shape, decided without the parser", () => {
    expect(jsonShapeFailure("")).toBe("empty file");
    expect(jsonShapeFailure("\n \t")).toBe("empty file");
    expect(jsonShapeFailure("\uFEFF")).toBe("invalid JSON (byte-order mark)"); // the mark outranks "empty"
    expect(jsonShapeFailure("[]")).toBe("not a JSON object");
    expect(jsonShapeFailure(" 3 ")).toBe("not a JSON object");
    // What the reason claims is measured on the text: its last character, nothing more.
    expect(jsonShapeFailure("{")).toBe("invalid JSON (the text does not end with '}')");
    expect(jsonShapeFailure('{"a": "x"')).toBe("invalid JSON (the text does not end with '}')");
    expect(jsonShapeFailure('{"a":1}\n// tail')).toBe(
      "invalid JSON (the text does not end with '}')"
    );
    // A text cut right AFTER a brace ends with one: it falls in the unnamed class, by design.
    expect(jsonShapeFailure('{"apiKeys": {"K": "x"}')).toBe("invalid JSON");
    expect(jsonShapeFailure("{ }")).toBe("invalid JSON");
    expect(jsonShapeFailure('{ "a": 1, }')).toBe("invalid JSON");
    // A valid text is not this function's business — it is only asked after a parse failure.
    expect(jsonShapeFailure('{"apiKeys":{}}')).toBe("invalid JSON");
  });

  test("K1525g — a file that cannot be read at all (a directory in its place) names the errno code and nothing else", () => {
    const dir = sandboxDir();
    const victim = join(dir, "config.json");
    mkdirSync(victim); // existsSync says yes; the read refuses
    mkdirSync(join(victim, PLANT.DEEPSEEK)); // a name that must never reach the line
    const lines: Run["lines"] = [];
    const env: Record<string, string | undefined> = {};
    const report = loadStoredApiKeys({
      env,
      configPath: victim,
      log: (line, warn) => {
        lines.push({ line, warn });
        everyLine.push(line);
      },
    });
    expect(written(env)).toEqual([]);
    expect(lines).toHaveLength(1);
    expect(lines[0].warn).toBe(true);
    // EISDIR where the runtime says so; never the path, never a child's name.
    expect(lines[0].line).toMatch(
      /^\[Keys\] profile unreadable \(cannot read file( \([A-Z0-9_]{1,32}\))?\) — 0 stored key loaded$/
    );
    expect(report.unreadable).toMatch(/^cannot read file( \([A-Z0-9_]{1,32}\))?$/);
    for (const value of PLANT_VALUES) expect(lines[0].line).not.toContain(value);
    expect(lines[0].line).not.toContain(dir);
  });

  test("K1525h — a section that is not an object is skipped whole; the other section still loads", () => {
    // Before: Object.entries() on a string walks its characters — env "0", "1", "2"… each holding one.
    const profile = JSON.stringify({
      apiKeys: PLANT.DEEPSEEK,
      endpoints: { OLLAMA_HOST: PLANT.OLLAMA },
    });
    const { report, lines, env } = run(profile);
    expect(written(env)).toEqual([["OLLAMA_HOST", PLANT.OLLAMA]]);
    expect(report.keys).toEqual([]);
    expect(report.endpoints).toEqual(["OLLAMA_HOST"]);
    expect(report.malformed).toEqual(["apiKeys"]);
    expect(lines).toHaveLength(1);
    expect(lines[0].warn).toBe(true);
    expect(lines[0].line).toBe(
      "[Keys] loaded 0 stored key(s) · 1 endpoint(s): OLLAMA_HOST — apiKeys is not an object, section skipped"
    );
    for (const value of PLANT_VALUES) expect(lines[0].line).not.toContain(value);

    const asArray = JSON.stringify({ apiKeys: [PLANT.DEEPSEEK], endpoints: [] });
    const second = run(asArray);
    expect(written(second.env)).toEqual([]);
    expect(second.lines[0].line).toBe(
      "[Keys] loaded 0 stored key(s) — apiKeys, endpoints is not an object, section skipped"
    );
    for (const value of PLANT_VALUES) expect(second.lines[0].line).not.toContain(value);
  });

  test("K1525i — an empty stored value is written, as before, and marked", () => {
    const profile = JSON.stringify({
      apiKeys: { KIMI_API_KEY: "", DEEPSEEK_API_KEY: PLANT.DEEPSEEK },
    });
    const { report, lines, env } = run(profile);
    expect(env.KIMI_API_KEY).toBe("");
    expect(env.DEEPSEEK_API_KEY).toBe(PLANT.DEEPSEEK);
    expect(report.empty).toEqual(["KIMI_API_KEY"]);
    expect(lines[0].warn).toBe(false); // written is written — the mark is the signal
    expect(lines[0].line).toBe(
      "[Keys] loaded 2 stored key(s): KIMI_API_KEY, DEEPSEEK_API_KEY — empty value: KIMI_API_KEY"
    );
  });

  test("K1525j — CLAUDISH_CONFIG_PATH is read from the environment the keys go to; an empty value means no file", () => {
    const dir = sandboxDir();
    const configPath = join(dir, "profile.json");
    writeFileSync(
      configPath,
      JSON.stringify({ apiKeys: { DEEPSEEK_API_KEY: PLANT.DEEPSEEK } }),
      "utf-8"
    );
    const byEnv = run(null, { CLAUDISH_CONFIG_PATH: configPath }, false);
    expect(byEnv.env.DEEPSEEK_API_KEY).toBe(PLANT.DEEPSEEK);
    expect(byEnv.lines[0].line).toBe("[Keys] loaded 1 stored key(s): DEEPSEEK_API_KEY");

    // `??`, as before: "" is a set variable, and names no file.
    const empty = run(null, { CLAUDISH_CONFIG_PATH: "" }, false);
    expect(written(empty.env)).toEqual([["CLAUDISH_CONFIG_PATH", ""]]);
    expect(empty.lines).toEqual([]);

    // An explicit path outranks the environment's.
    const explicit = run(JSON.stringify({ apiKeys: { KIMI_API_KEY: PLANT.DEEPSEEK } }), {
      CLAUDISH_CONFIG_PATH: configPath,
    });
    expect(explicit.env.KIMI_API_KEY).toBe(PLANT.DEEPSEEK);
    expect(explicit.env.DEEPSEEK_API_KEY).toBeUndefined();
  });

  test("K1525k — structural: one reader, two call sites, no copy left behind", () => {
    const server = readFileSync(join(import.meta.dir, "standalone-proxy.ts"), "utf8");
    const cli = readFileSync(join(import.meta.dir, "..", "..", "index.ts"), "utf8");
    const reader = readFileSync(join(import.meta.dir, "stored-keys.ts"), "utf8");

    // The container proxy takes the default policy: a line either way.
    expect(server).toContain(`import { loadStoredApiKeys } from "./stored-keys.js";`);
    expect(server).toMatch(/^loadStoredApiKeys\(\);\s*$/m);
    // The CLI passes its own: silent unless something is wrong.
    expect(cli).toContain(`import { loadStoredApiKeys } from "./fork/server/stored-keys.js";`);
    expect(cli).toMatch(
      /loadStoredApiKeys\(\{\s*log:\s*\(line, warn\) => void \(warn && console\.error\(line\)\)\s*\}\);/
    );
    // Neither site keeps a copy of the function — the defect lived in two.
    for (const source of [server, cli]) {
      expect(source).not.toMatch(/function loadStoredApiKeys/);
      expect(source).not.toMatch(/Silently ignore/);
    }
    // One parse, in the reader, behind the line that says so.
    expect(reader.match(/JSON\.parse\(/g)).toHaveLength(1);
    expect(reader).not.toMatch(/catch \{\s*\}/); // no empty catch: each names its reason

    // The config loader reads the same file just after the reader: its two
    // warnings carry the same closed reason, and never an error's message.
    const loader = readFileSync(join(import.meta.dir, "..", "..", "profile-config.ts"), "utf8");
    expect(loader.match(/profileFailureReason\(content, error\)/g)).toHaveLength(2);
    expect(loader).not.toMatch(/\$\{(error|err|e)\}/);
  });

  test("K1525l — CLI end to end: silent on a readable profile, one stderr line on an unreadable one", () => {
    const runCli = (profile: string | null) => {
      const dir = sandboxDir(); // cwd too: no .env of the seat is read by dotenv
      const configPath = join(dir, "config.json");
      if (profile !== null) writeFileSync(configPath, profile, "utf-8");
      // #175 — process.execPath, not a bare "bun": npm-shim installs have no bun.exe to resolve.
      const proc = Bun.spawnSync(
        [
          process.execPath,
          "run",
          join(import.meta.dir, "..", "..", "index.ts"),
          "telemetry",
          "status",
        ],
        {
          cwd: dir,
          env: {
            ...process.env,
            CLAUDISH_CONFIG_PATH: configPath,
            CLAUDISH_TELEMETRY: "0",
            CLAUDISH_STATS: "0",
          },
          stdout: "pipe",
          stderr: "pipe",
        }
      );
      return {
        stdout: proc.stdout.toString(),
        stderr: proc.stderr.toString(),
        exitCode: proc.exitCode ?? -1,
      };
    };

    const readable = runCli(JSON.stringify({ apiKeys: { DEEPSEEK_API_KEY: PLANT.DEEPSEEK } }));
    expect(readable.exitCode).toBe(0);
    expect(readable.stdout).not.toContain("[Keys]");
    expect(readable.stderr).not.toContain("[Keys]"); // a line on every invocation would be noise

    const unreadable = runCli(
      `{\n  // a comment ${PLANT.ZAI}\n  "apiKeys": { "DEEPSEEK_API_KEY": "${PLANT.DEEPSEEK}" }\n}`
    );
    expect(unreadable.stdout).not.toContain("[Keys]");
    const keyLines = unreadable.stderr.split(/\r?\n/).filter((l) => l.includes("[Keys]"));
    expect(keyLines).toEqual(["[Keys] profile unreadable (invalid JSON) — 0 stored key loaded"]);
    for (const value of PLANT_VALUES) expect(unreadable.stderr).not.toContain(value);
  });

  test("K1525n — a name is printed only in a variable's shape; the others are written as before and counted", () => {
    // A value pasted in a key's place would ride the name. Each shape here is one a real token has.
    const RIDES = {
      DASH: "sk-plant-rideshename-5f1e9cVALUE",
      // Letters, digits, underscore: it PASSES the grammar the review suggested.
      UNDERSCORE: "ghp_plantRidesTheName5f1e9cVALUE",
      // Lower case: a variable on some seats, not one of the names the sources read.
      LOWER: "deepseek_api_key",
      DOT: "plant.name",
    };
    const rides = Object.values(RIDES);
    const profile = JSON.stringify({
      apiKeys: {
        DEEPSEEK_API_KEY: PLANT.DEEPSEEK,
        [RIDES.DASH]: PLANT.ZAI,
        [RIDES.UNDERSCORE]: PLANT.ZAI2,
        ZAI_API_KEY: 12345,
      },
      endpoints: { [RIDES.LOWER]: PLANT.OLLAMA, OLLAMA_HOST: PLANT.OLLAMA },
    });
    const { report, lines, env } = run(profile);
    // Written like any other entry: the rule is about the line, not the copy.
    expect(env[RIDES.DASH]).toBe(PLANT.ZAI);
    expect(env[RIDES.UNDERSCORE]).toBe(PLANT.ZAI2);
    expect(env[RIDES.LOWER]).toBe(PLANT.OLLAMA);
    expect(env.OLLAMA_HOST).toBe(PLANT.OLLAMA);
    expect(env.ZAI_API_KEY).toBeUndefined();
    // The report stays complete; only the line filters.
    expect(report.keys).toEqual(["DEEPSEEK_API_KEY", RIDES.DASH, RIDES.UNDERSCORE]);
    expect(report.endpoints).toEqual([RIDES.LOWER, "OLLAMA_HOST"]);
    expect(report.hidden).toBe(3);
    expect(lines).toHaveLength(1);
    expect(lines[0].warn).toBe(true); // an entry that cannot be named is worth a look
    expect(lines[0].line).toBe(
      "[Keys] loaded 3 stored key(s): DEEPSEEK_API_KEY · 2 endpoint(s): OLLAMA_HOST — not loaded: ZAI_API_KEY (not a string) — 3 entries with a non-variable name, not shown"
    );
    for (const value of [...rides, ...PLANT_VALUES]) expect(lines[0].line).not.toContain(value);

    // Singular; and the count stays true when nothing printed is left after a clause.
    const single = run(JSON.stringify({ apiKeys: { [RIDES.DASH]: PLANT.DEEPSEEK } }));
    expect(single.report.hidden).toBe(1);
    // Nothing else is wrong in this profile: the hidden name alone makes the warning.
    expect(single.lines[0].warn).toBe(true);
    expect(single.lines[0].line).toBe(
      "[Keys] loaded 1 stored key(s) — 1 entry with a non-variable name, not shown"
    );

    // Every clause a name can ride: an empty value, a value not written.
    const clauses = run(
      JSON.stringify({ apiKeys: { [RIDES.UNDERSCORE]: "", [RIDES.DOT]: 12345, KIMI_API_KEY: "" } })
    );
    expect(clauses.report.hidden).toBe(2);
    expect(clauses.lines[0].line).toBe(
      "[Keys] loaded 2 stored key(s): KIMI_API_KEY — empty value: KIMI_API_KEY — 2 entries with a non-variable name, not shown"
    );
    for (const value of rides) expect(clauses.lines[0].line).not.toContain(value);

    // What the rule is NOT: a secret detector. Upper case and digits is a variable's shape, and is printed.
    expect(run(JSON.stringify({ apiKeys: { AKIAPLANT000000000000: "x" } })).lines[0].line).toBe(
      "[Keys] loaded 1 stored key(s): AKIAPLANT000000000000"
    );
  });

  test("K1525o — whole startup path under Bun: the real proxy entry, an UNQUOTED value, nothing of it printed", async () => {
    // The token a runtime quotes IN FULL: a key pasted without its quotes is
    // the likeliest malformed profile, and the config loader's warning used to
    // print the parser's message about it.
    const planted = PLANT.UNQUOTED;
    const started = await runProxyEntry(`{\n  "apiKeys": { "DEEPSEEK_API_KEY": ${planted} }\n}\n`);

    // The fallbacks hold on the real entry: an unreadable profile never stops a start.
    expect(started.ready).toBe(true);
    expect(started.of("[Keys]")).toEqual([
      "[Keys] profile unreadable (invalid JSON) — 0 stored key loaded",
    ]);
    // One warning per loadConfig() call, and every one of them the closed reason.
    const warnings = started.of("Warning: Failed to load config");
    expect(warnings.length).toBeGreaterThan(0);
    for (const warning of warnings) {
      expect(warning).toBe("Warning: Failed to load config, using defaults: invalid JSON");
    }
    // The whole of what the start printed, both streams: no substring of the value.
    for (const fragment of [planted, planted.slice(0, 8), planted.slice(-8)]) {
      expect(started.out).not.toContain(fragment);
      expect(started.err).not.toContain(fragment);
    }
  });

  test("K1525q — structural: every environment name the sources read has the shape the line prints", () => {
    const sources = productionSources(join(import.meta.dir, "..", ".."));
    expect(sources.length).toBeGreaterThan(100);

    const names = new Set<string>();
    for (const file of sources) {
      for (const m of readFileSync(file, "utf8").matchAll(
        /\b(?:process\.env|env)\.([A-Za-z_][A-Za-z0-9_]*)/g
      )) {
        names.add(m[1]!);
      }
    }
    // So the filter hides no name the code reads. COMSPEC is Windows' own
    // variable, read lower-case on a case-insensitive environment.
    expect([...names].filter((name) => !/^[A-Z_][A-Z0-9_]*$/.test(name))).toEqual(["comspec"]);
  });

  test("K1525m — sweep: no line ever carried a stored value", () => {
    // The sweep produces lines of its own: what it saw must not depend on how
    // far another pin got before it went red. So it goes red on CONTENT only.
    for (const content of [
      `{\n  // a comment ${PLANT.ZAI}\n  "apiKeys": { "DEEPSEEK_API_KEY": "${PLANT.DEEPSEEK}" }\n}`,
      `{"apiKeys": {"DEEPSEEK_API_KEY": "${PLANT.DEEPSEEK}`,
      `{"apiKeys": {"K": ${PLANT.UNQUOTED}}}`, // the token a runtime quotes in full
      `{"apiKeys": {"K": ${PLANT.DEEPSEEK}}}`,
      `// ${PLANT.ZAI}\n{"apiKeys": {}}`,
      `"${PLANT.ZAI2}"`,
      JSON.stringify({ apiKeys: PLANT.DEEPSEEK, endpoints: { OLLAMA_HOST: PLANT.OLLAMA } }),
      JSON.stringify({
        apiKeys: {
          DEEPSEEK_API_KEY: PLANT.DEEPSEEK,
          ZAI_API_KEY: 7,
          KIMI_API_KEY: "",
          "sk-plant-rideshename-5f1e9cVALUE": PLANT.ZAI,
        },
        endpoints: { OLLAMA_HOST: PLANT.OLLAMA },
      }),
    ]) {
      run(content);
    }
    expect(everyLine.length).toBeGreaterThan(0); // a sweep over nothing certifies nothing
    for (const line of everyLine) {
      for (const value of PLANT_VALUES) expect(line).not.toContain(value);
      expect(line).not.toMatch(/sk-plant-/);
    }
  });
});
