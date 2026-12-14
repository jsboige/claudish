/**
 * Pins the #1696 gate — `sandboxedHomePath`, the last gate before a test file
 * touches a path under the home.
 *
 * THE HOLE. The home sandbox is a `[test] preload` in `bunfig.toml`, and bun
 * reads that file from the CWD only. On ai-01 (12/12 21:03:17Z) a
 * `bun test <absolute path>` started from a scratch directory ran without it:
 * `proxy-server-client-gone.test.ts` backed the seat's real
 * `~/.claudish/config.json` up in memory, wrote `{}`, and a hook that timed out
 * never restored it. 37 files carried the same declaration.
 *
 * WHAT THIS FILE PROVES, each part by something that goes RED without it:
 *  - `homePathRefusal` (pure): one test per branch;
 *  - WIRING: every `const REAL_CONFIG_PATH = …` under packages/cli/src is
 *    wrapped in the gate — unwrap one, this goes red;
 *  - END TO END: a real `bun test` started outside the tree, against a fixture
 *    built like the route suites and against a real carrier file. With the
 *    gate the run is red before its first hook and the config is intact;
 *    without it (negative control) the same launch overwrites the config — so
 *    a gate that stops refusing turns this file red.
 *
 * ⚠ THIS FILE STARTS `bun test` FROM A SCRATCH DIRECTORY ON PURPOSE — the
 * launch #1696 is about. Every child is confined before it starts, whatever
 * the gate does: `HOME` and `USERPROFILE` are a throwaway home created here
 * under the OS temp dir, the sandbox variables the preload writes are removed
 * from the child's environment (it must look like a run that never loaded the
 * preload), and the fixture itself throws at module load unless `homedir()` is
 * the home this file named. The operator's real home is not reachable from a
 * child.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { pathToFileURL } from "node:url";
import {
  REFUSAL_MARK,
  homePathRefusal,
  isUnderHome,
  sandboxedHomePath,
} from "./sandboxed-home-path";

/** packages/cli/src */
const SRC = join(import.meta.dir, "..");
/** Repo root from this file: test-support -> src -> cli -> packages -> root. */
const REPO_ROOT = join(SRC, "..", "..", "..");
const GATE_URL = pathToFileURL(join(import.meta.dir, "sandboxed-home-path.ts")).href;
/** A real carrier of the gated declaration, for the end-to-end run. */
const CARRIER = join(SRC, "proxy-server-hop-gate.test.ts");

/** What the home's config holds before a child runs; a clobber makes it `{}`. */
const SENTINEL = `${JSON.stringify({ sentinel: "KEEP-1696" }, null, 2)}\n`;
const CHILD_TIMEOUT_MS = 60_000;
const WIRING_TIMEOUT_MS = 60_000;
/** Everything `test-preload.ts` writes about the sandbox. */
const SANDBOX_VARS = [
  "CLAUDISH_TEST_SANDBOX_PROOF",
  "CLAUDISH_TEST_HOME_SANDBOX",
  "CLAUDISH_TEST_REAL_HOME",
  "CLAUDISH_TEST_PRESET_HOME",
];

type Env = Record<string, string | undefined>;

interface ChildRun {
  status: number | null;
  error: unknown;
  raw: string;
}

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) {
    try {
      rmSync(d, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    } catch {}
  }
});

// ---- unit: the pure half -------------------------------------------------------

describe("homePathRefusal — what makes a home a proved sandbox (#1696)", () => {
  const HOME = sep === "\\" ? "C:\\throwaway-home" : "/throwaway-home";
  const CONFIG = join(HOME, ".claudish", "config.json");
  const proved = { path: CONFIG, home: HOME, proof: "env-home", declaredSandbox: HOME };

  test("a proved sandbox is not refused, under either marker", () => {
    expect(homePathRefusal(proved)).toBeNull();
    expect(homePathRefusal({ ...proved, proof: "preset-throwaway" })).toBeNull();
  });

  test("no marker: the #1696 launch, a run that never loaded the preload", () => {
    for (const proof of [undefined, ""]) {
      const refusal = homePathRefusal({ ...proved, proof });
      expect(refusal).toContain(REFUSAL_MARK);
      expect(refusal).toContain(CONFIG);
      expect(refusal).toContain("CLAUDISH_TEST_SANDBOX_PROOF");
      expect(refusal).toContain("#1696");
      // The refusal says where to start the run from instead.
      expect(refusal).toContain("repository root");
    }
  });

  test.each(["env", "preset", "1", "true", "ENV-HOME"])(
    "%s is not a marker the preload issues",
    (proof) => {
      const refusal = homePathRefusal({ ...proved, proof });
      expect(refusal).toContain(REFUSAL_MARK);
      expect(refusal).toContain("not a proof");
    }
  );

  test("an inherited marker is not a sandbox: the home it was issued for is another", () => {
    const elsewhere = sep === "\\" ? "C:\\Users\\operator" : "/home/operator";
    const refusal = homePathRefusal({
      path: join(elsewhere, ".claudish", "config.json"),
      home: elsewhere,
      proof: "env-home",
      declaredSandbox: HOME,
    });
    expect(refusal).toContain(REFUSAL_MARK);
    expect(refusal).toContain(elsewhere);
    expect(refusal).toContain(HOME);
    expect(refusal).toContain("inherited");
  });

  test("a marker with no sandbox declared — unset or empty — proves nothing", () => {
    for (const declaredSandbox of [undefined, ""]) {
      expect(homePathRefusal({ ...proved, declaredSandbox })).toContain(REFUSAL_MARK);
    }
  });

  test("a path outside the proved home is refused too", () => {
    const outside = sep === "\\" ? "D:\\elsewhere\\config.json" : "/elsewhere/config.json";
    const refusal = homePathRefusal({ ...proved, path: outside });
    expect(refusal).toContain(REFUSAL_MARK);
    expect(refusal).toContain("outside");
  });

  test("isUnderHome: below and equal are inside; a traversal, a prefix twin and another root are not", () => {
    expect(isUnderHome(CONFIG, HOME)).toBe(true);
    expect(isUnderHome(HOME, HOME)).toBe(true);
    expect(isUnderHome(join(HOME, "..", "elsewhere", "config.json"), HOME)).toBe(false);
    expect(isUnderHome(`${HOME}-twin${sep}config.json`, HOME)).toBe(false);
    expect(
      isUnderHome(sep === "\\" ? "D:\\elsewhere\\config.json" : "/elsewhere/config.json", HOME)
    ).toBe(false);
  });
});

describe("sandboxedHomePath — the gate in this process", () => {
  test("a run the preload sandboxed gets its path back, unchanged", () => {
    const config = join(homedir(), ".claudish", "config.json");
    expect(sandboxedHomePath(config)).toBe(config);
  });
});

// ---- wiring: every carrier goes through the gate --------------------------------

/** Every `.ts` under `dir`, minus the directories that are not sources. */
function sources(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "dist" || entry.name === "worktrees")
      continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) sources(full, out);
    else if (entry.name.endsWith(".ts")) out.push(full);
  }
  return out;
}

describe("#1696 wiring — no test file resolves REAL_CONFIG_PATH outside the gate", () => {
  test(
    "every declaration under packages/cli/src is `sandboxedHomePath(…)`, and there are many",
    () => {
      const offenders: string[] = [];
      let carriers = 0;
      for (const file of sources(SRC)) {
        const text = readFileSync(file, "utf-8");
        const shown = relative(SRC, file).split(sep).join("/");
        const gated = (text.match(/^\s*const REAL_CONFIG_PATH\s*=\s*sandboxedHomePath\(/gm) ?? [])
          .length;
        const all = (text.match(/^\s*const REAL_CONFIG_PATH\s*=/gm) ?? []).length;
        const reassignable = (text.match(/^\s*(?:let|var) REAL_CONFIG_PATH\b/gm) ?? []).length;
        if (all > 0) carriers += 1;
        for (let i = gated; i < all; i++) {
          offenders.push(`${shown}: declaration ${i + 1} is not wrapped in sandboxedHomePath(…)`);
        }
        for (let i = 0; i < reassignable; i++) {
          offenders.push(
            `${shown}: REAL_CONFIG_PATH is re-assignable — the gate runs once, at module load`
          );
        }
      }
      expect(offenders).toEqual([]);
      // Non-vacuity: 37 files carried the name when the gate was added (14/12).
      // Lower the floor deliberately, never to make a deletion pass.
      expect(carriers).toBeGreaterThanOrEqual(37);
      // The scan reads ~460 files: warm it takes ~70 ms, on a freshly checked-out
      // tree (cold cache, an antivirus first scan) it took 13 s — work, not a hang.
    },
    WIRING_TIMEOUT_MS
  );
});

// ---- end to end: a real `bun test` started outside the tree ---------------------

/** A throwaway home holding the sentinel config; removed after the test. */
function homeWithSentinel(prefix: string): { home: string; config: string } {
  const home = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(home);
  mkdirSync(join(home, ".claudish"), { recursive: true });
  const config = join(home, ".claudish", "config.json");
  writeFileSync(config, SENTINEL, "utf-8");
  return { home, config };
}

/** A directory that holds no bunfig.toml: `bun test` started here loads no preload. */
function scratchDir(): string {
  const d = mkdtempSync(join(tmpdir(), "claudish-1696-scratch-"));
  dirs.push(d);
  return d;
}

/**
 * The child's environment: nothing the preload writes about a sandbox
 * survives, and the home is the one this file made.
 */
function bareEnv(home: string): Env {
  const env: Env = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (!SANDBOX_VARS.includes(name)) env[name] = value;
  }
  env.HOME = home;
  env.USERPROFILE = home;
  env.CLAUDISH_FIXTURE_HOME = home;
  return env;
}

/**
 * A test file built like the route suites: the config path is resolved from
 * the home at module load and a hook overwrites that file. `gated` decides
 * whether the declaration asks the gate first. Confinement comes first and
 * does not depend on the gate: the file throws unless `homedir()` is the home
 * the parent named.
 */
function writeFixture(scratch: string, gated: boolean): string {
  const file = join(scratch, "clobber.test.ts");
  const lines = [
    'import { test } from "bun:test";',
    'import { mkdirSync, writeFileSync } from "node:fs";',
    'import { homedir } from "node:os";',
    'import { join } from "node:path";',
    ...(gated ? [`import { sandboxedHomePath } from ${JSON.stringify(GATE_URL)};`] : []),
    "",
    "const expected =",
    '  process.env.CLAUDISH_FIXTURE_EXPECT === "sandbox"',
    "    ? [process.env.CLAUDISH_TEST_HOME_SANDBOX, process.env.CLAUDISH_FIXTURE_HOME]",
    "    : [process.env.CLAUDISH_FIXTURE_HOME];",
    "if (expected.some((e) => e === undefined || homedir() !== e)) {",
    '  throw new Error("fixture confinement: homedir() is not the home the parent named");',
    "}",
    "",
    'const CONFIG_DIR = join(homedir(), ".claudish");',
    gated
      ? 'const REAL_CONFIG_PATH = sandboxedHomePath(join(CONFIG_DIR, "config.json"));'
      : 'const REAL_CONFIG_PATH = join(CONFIG_DIR, "config.json");',
    "",
    'test("the suite sandbox() writes {}", () => {',
    "  mkdirSync(CONFIG_DIR, { recursive: true });",
    '  writeFileSync(REAL_CONFIG_PATH, "{}", "utf-8");',
    "});",
    "",
  ];
  writeFileSync(file, lines.join("\n"), "utf-8");
  return file;
}

function runChild(args: string[], cwd: string, env: Env): ChildRun {
  const r = spawnSync(process.execPath, args, {
    cwd,
    env,
    encoding: "utf-8",
    timeout: CHILD_TIMEOUT_MS,
    maxBuffer: 16 * 1024 * 1024,
  });
  return { status: r.status, error: r.error, raw: `${r.stdout ?? ""}${r.stderr ?? ""}` };
}

describe("#1696 — a `bun test` started outside the tree", () => {
  test(
    "negative control: without the gate, that launch overwrites the config of the home it runs on",
    () => {
      const { home, config } = homeWithSentinel("claudish-1696-home-");
      const fixture = writeFixture(scratchDir(), false);
      const r = runChild(["test", fixture], dirname(fixture), bareEnv(home));
      expect(r.error).toBeUndefined();
      expect(r.raw).toContain("1 pass");
      expect(r.status).toBe(0);
      // If this ever stays SENTINEL the fixture stopped being potent (bun
      // changed where it loads bunfig from) and the gate test below is vacuous.
      expect(readFileSync(config, "utf-8")).toBe("{}");
    },
    CHILD_TIMEOUT_MS
  );

  test(
    "the gate: with it, the same launch is red before the first hook and the config is intact",
    () => {
      const { home, config } = homeWithSentinel("claudish-1696-home-");
      const fixture = writeFixture(scratchDir(), true);
      const r = runChild(["test", fixture], dirname(fixture), bareEnv(home));
      expect(r.error).toBeUndefined();
      expect(r.raw).toContain(REFUSAL_MARK);
      expect(r.raw).toContain("CLAUDISH_TEST_SANDBOX_PROOF");
      expect(r.raw).not.toContain("1 pass");
      expect(r.status).not.toBe(0);
      expect(readFileSync(config, "utf-8")).toBe(SENTINEL);
    },
    CHILD_TIMEOUT_MS
  );

  test(
    "a real carrier file refuses the same launch",
    () => {
      const { home, config } = homeWithSentinel("claudish-1696-home-");
      const r = runChild(["test", CARRIER], scratchDir(), bareEnv(home));
      expect(r.error).toBeUndefined();
      expect(r.raw).toContain(REFUSAL_MARK);
      expect(r.raw).toContain("proxy-server-hop-gate.test.ts");
      expect(r.status).not.toBe(0);
      expect(readFileSync(config, "utf-8")).toBe(SENTINEL);
    },
    CHILD_TIMEOUT_MS
  );

  test(
    "positive control: started from the repo root, the gated file runs — inside a sandbox",
    () => {
      // Preset mode gives the child a sandbox of its OWN on every platform
      // (bun >= 1.4 / POSIX only trusts a HOME set before boot): a throwaway
      // directory under tmpdir with the conventional basename is what
      // test-sandbox.ts accepts.
      const { home, config } = homeWithSentinel("claudish-test-home-1696-");
      const fixture = writeFixture(scratchDir(), true);
      const env = bareEnv(home);
      env.CLAUDISH_TEST_PRESET_HOME = "1";
      env.CLAUDISH_FIXTURE_EXPECT = "sandbox";
      const r = runChild(["--no-env-file", "test", fixture], REPO_ROOT, env);
      expect(r.error).toBeUndefined();
      expect(r.raw).toContain("1 pass");
      expect(r.raw).not.toContain(REFUSAL_MARK);
      expect(r.status).toBe(0);
      // The write went into the child's sandbox: the sentinel is gone —
      // overwritten, then swept with the sandbox's `.claudish` by the preload.
      const after = existsSync(config) ? readFileSync(config, "utf-8") : null;
      expect(after).not.toBe(SENTINEL);
    },
    CHILD_TIMEOUT_MS
  );
});
