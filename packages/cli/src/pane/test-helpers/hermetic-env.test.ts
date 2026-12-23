/**
 * The hermetic env and the fake-claude wrapper under win32 (#1882). Both branches are pinned on
 * every host by forcing `process.platform`, so a guard taken on every platform turns these red:
 *
 *  - win32 cannot start a `#!/bin/sh` script with no executable extension (`spawn` ENOENT, errno
 *    -4058): there the wrapper is a `.cmd` shim, the shape the launcher already starts through
 *    the shell (`claude-runner.ts`: a Windows CLAUDE_PATH ending in `.cmd` is spawned with
 *    `shell: true`), and the `@` keeps cmd from echoing the line onto the child's stdout;
 *  - win32 resolves `os.homedir()` from USERPROFILE before HOME, and a child spawned with an
 *    explicit env keeps its parent's USERPROFILE (#1865): the hermetic home is USERPROFILE too.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import {
  FAKE_CHILD,
  type PaneTestEnv,
  makePaneTestEnv,
  writeFakeClaudeWrapper,
} from "./hermetic-env.js";

const dirs: string[] = [];
const envs: PaneTestEnv[] = [];

afterEach(() => {
  for (const env of envs.splice(0)) env.cleanup();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tmpDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "hermetic-env-test-"));
  dirs.push(dir);
  return dir;
}

/** Run `fn` with `process.platform` reporting `platform`, then put the real one back. */
async function withPlatform<T>(platform: NodeJS.Platform, fn: () => T | Promise<T>): Promise<T> {
  const real = process.platform;
  Object.defineProperty(process, "platform", { value: platform, configurable: true });
  try {
    return await fn();
  } finally {
    Object.defineProperty(process, "platform", { value: real, configurable: true });
  }
}

async function waitForFile(path: string, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (existsSync(path)) return true;
    await Bun.sleep(50);
  }
  return existsSync(path);
}

describe("writeFakeClaudeWrapper", () => {
  test("on win32 is a .cmd shim that runs the fake child in claude mode and forwards its arguments", async () => {
    const dir = tmpDir();
    const wrapper = await withPlatform("win32", () => writeFakeClaudeWrapper(dir));
    expect(basename(wrapper)).toBe("fake-claude.cmd");
    const text = readFileSync(wrapper, "utf8");
    expect(text.endsWith("\r\n")).toBe(true);
    expect(text).not.toContain("#!");
    const head = `@"${process.execPath}" "${FAKE_CHILD}" --fake-as-claude `;
    // `@` silences cmd's echo of the line: without it the command text reaches the child's stdout.
    expect(text.startsWith(head)).toBe(true);
    expect(text.slice(head.length)).toBe("%*\r\n");
  });

  test("on POSIX is still the #!/bin/sh script", async () => {
    const dir = tmpDir();
    const wrapper = await withPlatform("linux", () => writeFakeClaudeWrapper(dir));
    expect(basename(wrapper)).toBe("fake-claude");
    const text = readFileSync(wrapper, "utf8");
    expect(text.startsWith("#!/bin/sh\nexec ")).toBe(true);
    expect(text).toContain(JSON.stringify(process.execPath));
    expect(text).toContain(JSON.stringify(FAKE_CHILD));
    expect(text.endsWith(' --fake-as-claude "$@"\n')).toBe(true);
    if (process.platform !== "win32") expect(statSync(wrapper).mode & 0o111).toBe(0o111);
  });

  test("the wrapper this host gets starts the fake child the way the launcher does", async () => {
    const dir = tmpDir();
    const settings = join(dir, "settings.json");
    writeFileSync(settings, '{"a":1}');
    const dump = join(dir, "claude-env.json");
    const wrapper = writeFakeClaudeWrapper(dir);
    // claude-runner.ts: needsShell = isWindows() && binary.endsWith(".cmd"); the binary is quoted.
    const needsShell = process.platform === "win32" && wrapper.endsWith(".cmd");
    const child = spawn(
      needsShell ? `"${wrapper}"` : wrapper,
      ["--session-id", "probe-1882", "--settings", settings],
      {
        env: {
          PATH: process.env.PATH ?? "",
          FAKE_CLAUDE_DUMP: dump,
          CONTRACT_FAKE_MAX_MS: "2000",
        },
        stdio: "ignore",
        shell: needsShell,
      }
    );
    const spawnErrors: string[] = [];
    child.on("error", (e) => spawnErrors.push(String(e)));
    try {
      expect({ started: await waitForFile(dump, 10000), spawnErrors }).toEqual({
        started: true,
        spawnErrors: [],
      });
    } finally {
      child.kill();
    }
    const parsed = JSON.parse(readFileSync(dump, "utf8")) as {
      argv: string[];
      settings: unknown;
    };
    expect(parsed.argv).toEqual(["--session-id", "probe-1882", "--settings", settings]);
    expect(parsed.settings).toEqual({ a: 1 });
  }, 20000);
});

describe("makePaneTestEnv", () => {
  test("on win32 sets USERPROFILE to the hermetic home", async () => {
    const env = await withPlatform("win32", () => makePaneTestEnv());
    envs.push(env);
    expect(env.env.HOME).toBe(env.home);
    expect(env.env.USERPROFILE).toBe(env.home);
  });

  test("on POSIX leaves USERPROFILE unset", async () => {
    const env = await withPlatform("linux", () => makePaneTestEnv());
    envs.push(env);
    expect("USERPROFILE" in env.env).toBe(false);
  });

  test("a child spawned with the hermetic env resolves homedir() to the hermetic home", async () => {
    const env = makePaneTestEnv();
    envs.push(env);
    const child = Bun.spawnSync(
      [process.execPath, "--no-env-file", "-e", 'console.log(require("node:os").homedir())'],
      { env: env.env }
    );
    expect(child.stdout.toString().trim()).toBe(env.home);
  });
});
