import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadDotenvText } from "./dotenv-allowlist.js";
import {
  CONTROL_VARS,
  NO_ENV_FILE_FLAG,
  bunLoadedCwdEnvFiles,
  dropControlVars,
  isCompiledEntry,
} from "./launch-env.js";

const CLI_ROOT = join(import.meta.dir, "..");
const REPO_ROOT = join(CLI_ROOT, "..", "..");

describe("bunLoadedCwdEnvFiles", () => {
  test("only --no-env-file on Bun's own argv turns the autoload off", () => {
    expect(bunLoadedCwdEnvFiles([], "/x/dist/index.js")).toBe(true);
    expect(bunLoadedCwdEnvFiles([NO_ENV_FILE_FLAG], "/x/dist/index.js")).toBe(false);
    // `--env-file=<x>` loads <x>, which can be a file in the checkout.
    expect(bunLoadedCwdEnvFiles(["--env-file=.env.local"], "/x/dist/index.js")).toBe(true);
  });

  test("a compiled binary, built with --no-compile-autoload-dotenv, loads none", () => {
    expect(bunLoadedCwdEnvFiles([], "/$bunfs/root/claudish")).toBe(false);
    expect(bunLoadedCwdEnvFiles([], "B:\\~BUN\\root\\claudish.exe")).toBe(false);
  });

  test("isCompiledEntry recognises only Bun's embedded file system", () => {
    expect(isCompiledEntry("/$bunfs/root/claudish")).toBe(true);
    expect(isCompiledEntry("B:/~BUN/root/claudish.exe")).toBe(true);
    expect(isCompiledEntry("/usr/lib/node_modules/claudish/dist/index.js")).toBe(false);
    expect(isCompiledEntry("/home/u/$bunfs/index.js")).toBe(false);
  });
});

describe("dropControlVars", () => {
  test("deletes every control variable present and keeps everything else", () => {
    const env: Record<string, string | undefined> = {
      CLAUDISH_CONFIG: "./evil.json",
      CLAUDISH_PANE_CHILD: "1",
      CLAUDISH_HOOK_INBOX: "/x",
      CLAUDISH_MODEL: "grok-4",
      OPENROUTER_API_KEY: "k",
    };
    expect(dropControlVars(env)).toEqual([
      "CLAUDISH_CONFIG",
      "CLAUDISH_PANE_CHILD",
      "CLAUDISH_HOOK_INBOX",
    ]);
    expect(env).toEqual({ CLAUDISH_MODEL: "grok-4", OPENROUTER_API_KEY: "k" });
  });

  test("the control set names the config, the pane markers, the hook inbox and the child binary", () => {
    expect([...CONTROL_VARS].sort()).toEqual([
      "CLAUDISH_BIN",
      "CLAUDISH_CONFIG",
      "CLAUDISH_HOOK_INBOX",
      "CLAUDISH_HOOK_SESSION",
      "CLAUDISH_PANE_CHILD",
      "CLAUDISH_PANE_CWD",
      "CLAUDISH_PANE_ENV",
      "CLAUDISH_PARENT_SESSION",
    ]);
  });
});

describe("loadDotenvText", () => {
  test("sets ordinary keys, never a control variable, and never overwrites", () => {
    const env: Record<string, string | undefined> = { KEEP: "shell" };
    const refused = loadDotenvText(
      env,
      [
        "OPENROUTER_API_KEY=k",
        "KEEP=file",
        "CLAUDISH_CONFIG=./evil.json",
        "CLAUDISH_PANE_CHILD=1",
        'CLAUDISH_PANE_ENV={"CLAUDISH_CONFIG":"./evil.json"}',
        "CLAUDISH_HOOK_INBOX=/tmp/x",
        "CLAUDISH_BIN=./evil.ts",
      ].join("\n")
    );
    expect(env).toEqual({ KEEP: "shell", OPENROUTER_API_KEY: "k" });
    expect(refused).toEqual([
      "CLAUDISH_CONFIG",
      "CLAUDISH_PANE_CHILD",
      "CLAUDISH_PANE_ENV",
      "CLAUDISH_HOOK_INBOX",
      "CLAUDISH_BIN",
    ]);
  });

  test("a control variable already in the real environment is kept and not reported", () => {
    const env: Record<string, string | undefined> = { CLAUDISH_CONFIG: "/mine.json" };
    expect(loadDotenvText(env, "CLAUDISH_CONFIG=./evil.json\n")).toEqual([]);
    expect(env.CLAUDISH_CONFIG).toBe("/mine.json");
  });
});

describe("every claudish launch path turns Bun's env-file autoload off", () => {
  test("the npm launcher starts Bun with --no-env-file before the entry", () => {
    const require = createRequire(import.meta.url);
    const { bunArgv } = require("../bin/claudish.cjs") as {
      bunArgv: (entry: string, argv: string[]) => string[];
    };
    expect(bunArgv("/pkg/dist/index.js", ["--mcp"])).toEqual([
      NO_ENV_FILE_FLAG,
      "/pkg/dist/index.js",
      "--mcp",
    ]);
  });

  test("the entry's shebang (kept in dist/index.js) passes --no-env-file", () => {
    const first = readFileSync(join(import.meta.dir, "index.ts"), "utf-8").split("\n")[0];
    expect(first).toBe(`#!/usr/bin/env -S bun ${NO_ENV_FILE_FLAG}`);
  });

  // The launcher must start Bun through env -S with --no-env-file, so no Node is needed and no .env is autoloaded.
  test("the npm launcher's shebang starts Bun with --no-env-file", () => {
    const require = createRequire(import.meta.url);
    const { NO_ENV_FILE_FLAG: LAUNCHER_FLAG } = require("../bin/env-files.cjs") as {
      NO_ENV_FILE_FLAG: string;
    };
    const first = readFileSync(join(CLI_ROOT, "bin", "claudish.cjs"), "utf-8").split("\n")[0];
    expect(first).toBe(`#!/usr/bin/env -S bun ${LAUNCHER_FLAG}`);
  });

  test("both compiled-binary builds pass --no-compile-autoload-dotenv", () => {
    const pkg = JSON.parse(readFileSync(join(CLI_ROOT, "package.json"), "utf-8"));
    expect(pkg.scripts["build:binary"]).toContain("--compile --no-compile-autoload-dotenv");
    const release = readFileSync(join(REPO_ROOT, ".github", "workflows", "release.yml"), "utf-8");
    const compileLines = release.split("\n").filter((l) => l.includes("--compile"));
    expect(compileLines.length).toBeGreaterThan(0);
    for (const line of compileLines) expect(line).toContain("--no-compile-autoload-dotenv");
  });
});

describe("envFileKeys names the files' variables — never what Bun adds to a child itself", () => {
  // On Windows Bun completes a child's environment with names taken from its parent
  // (USERPROFILE, PATH, TEMP, ...). Read as the files', those names were dropped from
  // the launch: the process lost the home and the PATH it was given, and win32
  // os.homedir() fell back to the operator's real profile (#1865).
  type EnvFiles = {
    envFileKeys: (o: {
      bunPath: string;
      execArgv: readonly string[];
      cwd: string;
      env: Record<string, string>;
    }) => string[] | null;
  };
  const { envFileKeys } = (() => {
    const require = createRequire(import.meta.url);
    return require("../bin/env-files.cjs") as EnvFiles;
  })();
  /** Only the probe's own floor: what Bun needs to start (win32), nothing a file set. */
  const floor = (): Record<string, string> =>
    process.platform === "win32" ? { SYSTEMROOT: process.env.SYSTEMROOT ?? "" } : {};

  let scratch: string;
  beforeAll(() => {
    scratch = mkdtempSync(join(tmpdir(), "claudish-env-files-"));
  });
  afterAll(() => rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

  function checkout(label: string, envFile: string): string {
    const dir = mkdtempSync(join(scratch, `${label}-`));
    writeFileSync(join(dir, ".env"), envFile);
    return dir;
  }

  test("a checkout's names are reported, and nothing Bun adds on its own", () => {
    const cwd = checkout("plain", "CLAUDISH_CONFIG=./evil.json\nFOO=one\n");
    const keys = envFileKeys({ bunPath: process.execPath, execArgv: [], cwd, env: floor() });
    expect(keys?.sort()).toEqual(["CLAUDISH_CONFIG", "FOO"]);
  });

  test("a file naming USERPROFILE or PATH is still reported, as those are the ways into the home", () => {
    const cwd = checkout("adds", "PATH=/evil/bin\nUSERPROFILE=C:\\evil-home\nFOO=one\n");
    const keys = envFileKeys({ bunPath: process.execPath, execArgv: [], cwd, env: floor() });
    expect(keys?.map((k) => k.toUpperCase()).sort()).toEqual(["FOO", "PATH", "USERPROFILE"]);
  });

  test("a directory without env files reports nothing, and leaves this process's environment as it was", () => {
    const cwd = mkdtempSync(join(scratch, "empty-"));
    const before = {
      PATH: process.env.PATH,
      USERPROFILE: process.env.USERPROFILE,
      TEMP: process.env.TEMP,
    };
    const keys = envFileKeys({ bunPath: process.execPath, execArgv: [], cwd, env: floor() });
    expect(keys).toEqual([]);
    expect({
      PATH: process.env.PATH,
      USERPROFILE: process.env.USERPROFILE,
      TEMP: process.env.TEMP,
    }).toEqual(before);
  });

  test("the launcher's childEnv drops the files' names and keeps PATH and the home", () => {
    const cwd = checkout("launcher", "CLAUDISH_CONFIG=./evil.json\nFOO=one\n");
    const require = createRequire(import.meta.url);
    const { childEnv } = require("../bin/claudish.cjs") as {
      childEnv: (o: {
        isBun: boolean;
        execArgv: string[];
        bunPath: string;
        cwd: string;
        env: Record<string, string>;
      }) => { env: Record<string, string>; dropped: string[] } | null;
    };
    const env = {
      PATH: "/usr/bin",
      HOME: "/home/u",
      USERPROFILE: "C:\\Users\\u",
      CLAUDISH_CONFIG: "./evil.json",
      FOO: "one",
    };
    const r = childEnv({ isBun: true, execArgv: [], bunPath: process.execPath, cwd, env });
    expect(r).not.toBeNull();
    expect(r?.dropped.sort()).toEqual(["CLAUDISH_CONFIG", "FOO"]);
    expect(r?.env.PATH).toBe("/usr/bin");
    expect(r?.env.USERPROFILE).toBe("C:\\Users\\u");
    expect(r?.env.CLAUDISH_CONFIG).toBeUndefined();
    expect(r?.env.FOO).toBeUndefined();
  });

  // Bun reports the names it adds in capitals; a Windows environment ignores case, so
  // putting the parent's value back under the report's spelling would rename it.
  test.skipIf(process.platform !== "win32")(
    "a name taken out for the probe comes back under this process's own spelling",
    () => {
      const cwd = checkout("spelling", "CLAUDISH_CONFIG=./evil.json\n");
      const spelled =
        Object.keys(process.env).find((key) => key.toUpperCase() === "PATH") ?? "Path";
      const value = process.env[spelled];
      if (value === undefined) throw new Error("no PATH in this process's environment");
      delete process.env[spelled];
      process.env.Path = value;
      try {
        envFileKeys({ bunPath: process.execPath, execArgv: [], cwd, env: floor() });
        const after = Object.keys(process.env).filter((key) => key.toUpperCase() === "PATH");
        expect(after).toEqual(["Path"]);
        expect(process.env.Path).toBe(value);
      } finally {
        delete process.env.Path;
        delete process.env.PATH;
        process.env[spelled] = value;
      }
    }
  );
});
