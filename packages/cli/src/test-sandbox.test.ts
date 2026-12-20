/**
 * Pins the preset-mode sandbox guard (`test-sandbox.ts`). Each branch that can
 * let a real home through has a test here; the preload calls the same function,
 * so a mutation of a guard turns exactly its pin red.
 */
import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { adoptInheritedHome, presetRefusal, throwawayRoots } from "./test-sandbox";

const base = {
  sandbox: "/tmp/claudish-test-home-abc",
  tmpDir: "/tmp",
  githubActions: false,
};

describe("preset-mode sandbox guard", () => {
  test("accepts a throwaway sandbox with the conventional basename", () => {
    expect(presetRefusal(base)).toBeNull();
  });

  test("accepts a sandbox under RUNNER_TEMP", () => {
    expect(
      presetRefusal({
        ...base,
        sandbox: "/home/runner/work/_temp/claudish-test-home",
        runnerTemp: "/home/runner/work/_temp",
      })
    ).toBeNull();
  });

  test("under GitHub Actions, the basename rule is relaxed but throwaway is not", () => {
    // CI may pick its own temp dir name; it may not point at a non-throwaway path.
    expect(presetRefusal({ ...base, sandbox: "/tmp/home", githubActions: true })).toBeNull();
    expect(presetRefusal({ ...base, sandbox: "/mnt/ci/home", githubActions: true })).toContain(
      "neither under"
    );
  });

  test("refuses the real home (inherited preset on a seat)", () => {
    const msg = presetRefusal({ ...base, sandbox: "/home/runner" });
    expect(msg).toContain("neither under");
  });

  test("refuses a directory that is not throwaway, outside CI", () => {
    expect(presetRefusal({ ...base, sandbox: "/home/runner/claudish" })).toContain("neither under");
  });

  test("refuses a throwaway directory that is not a test sandbox", () => {
    // /tmp/home is throwaway but has no sandbox basename: a preset HOME may be
    // a real home that happens to live under /tmp.
    const msg = presetRefusal({ ...base, sandbox: "/tmp/home" });
    expect(msg).toContain("does not look like a test sandbox");
  });

  test("does not treat a sibling directory as under tmpdir", () => {
    expect(presetRefusal({ ...base, sandbox: "/tmpfoo/claudish-test-home" })).toContain(
      "neither under"
    );
  });

  test("resolves dot segments before comparing", () => {
    expect(presetRefusal({ ...base, sandbox: "/tmp/claudish-test-home-x/../home" })).toContain(
      "does not look like a test sandbox"
    );
  });

  test("refusal names the offending path", () => {
    expect(presetRefusal({ ...base, sandbox: "/home/runner" })).toContain(resolve("/home/runner"));
    expect(presetRefusal({ ...base, sandbox: "/mnt/elsewhere" })).toContain(
      resolve("/mnt/elsewhere")
    );
  });
});

describe("#641 R4 (b) — a parent test's throwaway home is adopted, nothing else is", () => {
  const roots = ["/tmp"];
  const adopt = (home: string, extra: Partial<Parameters<typeof adoptInheritedHome>[0]> = {}) =>
    adoptInheritedHome({ home, tempRoots: roots, ...extra });

  test("adopts a home under the temporary root with a parent-chosen basename", () => {
    expect(adopt("/tmp/r4-parent-home-abc123")).toBe(true);
  });

  test("refuses a home outside every temporary root (the operator's real home)", () => {
    expect(adopt("/home/runner")).toBe(false);
    expect(adopt("C:/Users/runner")).toBe(false);
  });

  test("does not treat a sibling directory as under the root", () => {
    expect(adopt("/tmpfoo/r4-parent-home-abc")).toBe(false);
  });

  test("resolves dot segments before comparing", () => {
    expect(adopt("/tmp/r4-parent-home-x/../../home/runner")).toBe(false);
  });

  test("never adopts a preload sandbox — another run owns and removes it", () => {
    expect(adopt("/tmp/claudish-test-home-abc123")).toBe(false);
    expect(adopt("/tmp/claudish-test-home")).toBe(false);
  });

  test("never adopts the run home shared by a whole test:safe run", () => {
    expect(
      adopt("/tmp/claudish-guard-home-1", { guardRunHome: "/tmp/claudish-guard-home-1" })
    ).toBe(false);
    // A different marker does not block a genuine parent home.
    expect(
      adopt("/tmp/preload-parent-home-1", { guardRunHome: "/tmp/claudish-guard-home-1" })
    ).toBe(true);
  });

  test("canonicalizes before judging: a symlink cannot smuggle a real home in", () => {
    // Keys are resolved paths: the predicate hands `canonical` resolved paths on
    // every platform (a POSIX literal is drive-relative on win32).
    const links: Record<string, string> = {
      [resolve("/var/folders/x/T/parent-home")]: resolve("/private/var/folders/x/T/parent-home"),
      [resolve("/var/folders")]: resolve("/private/var/folders"),
      [resolve("/tmp/escape")]: resolve("/home/runner"),
    };
    const canonical = (p: string) => links[p] ?? p;
    expect(
      adoptInheritedHome({
        home: "/var/folders/x/T/parent-home",
        tempRoots: throwawayRoots("/tmp", "darwin"),
        canonical,
      })
    ).toBe(true);
    expect(adopt("/tmp/escape", { canonical })).toBe(false);
  });

  test("Windows trusts tmpdir() only; POSIX adds the fixed roots upstream also trusts", () => {
    expect(throwawayRoots("/tmp", "win32")).toEqual(["/tmp"]);
    expect(throwawayRoots("/var/folders/T", "darwin")).toContain("/private/tmp");
    expect(throwawayRoots("/tmp", "linux")).toContain("/var/folders");
  });
});
