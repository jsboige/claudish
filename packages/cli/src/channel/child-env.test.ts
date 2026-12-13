/**
 * #1684, signature 2 — the channel files prepend a shim dir to the path and
 * hand `process.env` to the server they spawn. On a win32 seat whose variable
 * is spelled `Path`, Bun 1.3.14 then fails to resolve the `.cmd` shim by bare
 * name (`uv_spawn 'claudish'` ENOENT); on a seat spelled `PATH` it is served.
 *
 * The contract pinned here: whatever the spelling coming in, a child receives
 * ONE path variable, spelled `PATH`, carrying the same value — and every other
 * key, untouched.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { childEnv } from "./test-helpers/child-env";

/** Every key of an env that names the path, whatever its spelling. */
const pathKeys = (env: NodeJS.ProcessEnv): string[] =>
  Object.keys(env).filter((key) => key.toUpperCase() === "PATH");

describe("childEnv — the path reaches the child under `PATH`", () => {
  test.each(["Path", "PATH", "path"])(
    "win32: a variable spelled `%s` comes out as the single key `PATH`",
    (spelling) => {
      const out = childEnv({ [spelling]: "shim;rest", HOME: "h", EMPTY: "" }, "win32");
      expect(pathKeys(out)).toEqual(["PATH"]);
      expect(out).toEqual({ HOME: "h", EMPTY: "", PATH: "shim;rest" });
    }
  );

  test("win32: an env that carries no path variable gets none", () => {
    expect(childEnv({ HOME: "h" }, "win32")).toEqual({ HOME: "h" });
  });

  test("win32: an emptied path stays empty — a test that empties it still empties it", () => {
    expect(childEnv({ Path: "", HOME: "h" }, "win32")).toEqual({ HOME: "h", PATH: "" });
  });

  test("win32: a `undefined` value is kept, not stringified — `spawn` drops that key", () => {
    const out = childEnv({ Path: "a", GONE: undefined }, "win32");
    expect(Object.keys(out).sort()).toEqual(["GONE", "PATH"]);
    expect(out.GONE).toBeUndefined();
    expect(Object.prototype.hasOwnProperty.call(out, "GONE")).toBe(true);
  });

  test("win32: two spellings built by hand — the first one wins", () => {
    expect(childEnv({ Path: "first", PATH: "second" }, "win32")).toEqual({ PATH: "first" });
    expect(childEnv({ PATH: "first", Path: "second" }, "win32")).toEqual({ PATH: "first" });
  });

  test.each(["linux", "darwin"] as const)(
    "%s: keys are case-sensitive — the env is copied key for key",
    (platform) => {
      const env = { Path: "a", PATH: "b", GONE: undefined };
      const out = childEnv(env, platform);
      expect(out).not.toBe(env);
      expect(out).toEqual(env);
      expect(Object.keys(out)).toEqual(["Path", "PATH", "GONE"]);
    }
  );

  test("the env given is never touched", () => {
    const env = { Path: "a", HOME: "h" };
    const out = childEnv(env, "win32");
    expect(out).not.toBe(env);
    expect(env).toEqual({ Path: "a", HOME: "h" });
  });
});

const win32Only = describe.skipIf(process.platform !== "win32");

/**
 * The effect, on a real win32 seat: a `.cmd` reached by bare name through a
 * variable spelled `Path` is served once the env went through `childEnv`. The
 * `PATH` row is the control — it is served either way. Neither row depends on
 * how the seat spells its own variable: each one builds the env it hands over.
 */
win32Only("childEnv — a `.cmd` shim is reached by bare name", () => {
  const NAME = "claudish-child-env-probe";
  let shimDir: string;
  const inherited = process.env.PATH ?? "";

  beforeAll(() => {
    shimDir = mkdtempSync(join(tmpdir(), "claudish-child-env-"));
    writeFileSync(join(shimDir, `${NAME}.cmd`), "@echo off\r\necho SERVED\r\n");
  });

  afterAll(() => {
    try {
      rmSync(shimDir, { recursive: true, force: true });
    } catch {}
  });

  test.each(["Path", "PATH"])("through a variable spelled `%s`", (spelling) => {
    // The seat's own environment with its path variable taken out, then put
    // back under ONE spelling — this file does not assign `process.env`.
    const env: NodeJS.ProcessEnv = {};
    for (const key of Object.keys(process.env)) {
      if (key.toUpperCase() !== "PATH") env[key] = process.env[key];
    }
    env[spelling] = `${shimDir}${delimiter}${inherited}`;

    const r = spawnSync(NAME, [], {
      shell: false,
      env: childEnv(env, "win32"),
      encoding: "utf-8",
      timeout: 20_000,
    });
    expect({
      error: r.error ? `${(r.error as NodeJS.ErrnoException).code ?? ""} ${r.error.message}` : null,
      status: r.status,
      stdout: String(r.stdout ?? "").trim(),
    }).toEqual({ error: null, status: 0, stdout: "SERVED" });
  });
});
