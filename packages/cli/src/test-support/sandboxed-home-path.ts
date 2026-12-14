/**
 * #1696 — the last gate before a test touches a file under the home.
 *
 * The run's home sandbox lives in `bunfig.toml` (`[test] preload`), and bun
 * loads that file from the CWD only. A `bun test` started elsewhere — a scratch
 * directory, a worktree subfolder, an absolute path handed from another
 * directory — runs with NO preload: `homedir()` is the operator's real home and
 * nothing refuses. On ai-01 (12/12 21:03:17Z) such a run replaced the seat's
 * real `~/.claudish/config.json` with `{}`: the route suites sandbox that file
 * by backing it up in memory and writing their own, and the proxy containers
 * bind-mount the directory.
 *
 * So a test file that resolves a path under the home asks this gate for it, at
 * module load:
 *
 *   const REAL_CONFIG_PATH = sandboxedHomePath(join(homedir(), ".claudish", "config.json"));
 *
 * The gate hands the path back when the process can PROVE its home is a
 * sandbox, and throws otherwise: the file goes red before its first hook, so
 * nothing under the home is read or written. Three facts make the proof, and
 * the first two are what `test-preload.ts` writes once it has sandboxed a run:
 *
 *   1. a proof marker is present (`env-home` | `preset-throwaway`);
 *   2. `homedir()` IS the home that marker was issued for
 *      (`CLAUDISH_TEST_HOME_SANDBOX`). A marker is an environment variable, so
 *      every child INHERITS it: in a child whose home was moved elsewhere the
 *      inherited marker proves nothing about that home.
 *   3. the path asked for lies inside that home.
 *
 * A child that inherits the marker AND the home passes (2): its home is the
 * parent's sandbox, a directory the preload made to be thrown away.
 *
 * The pure half is `homePathRefusal`; `sandboxed-home-path.test.ts` pins its
 * branches, checks that every `REAL_CONFIG_PATH` declaration goes through the
 * gate, and proves the gate against a real `bun test` started outside the tree.
 */
import { homedir } from "node:os";
import { isAbsolute, relative, resolve, sep } from "node:path";

/** The two markers `test-preload.ts` issues — which evidence let the run proceed. */
export const SANDBOX_PROOFS = ["env-home", "preset-throwaway"] as const;

/** Opens every refusal, so a red run can be told from any other load error. */
export const REFUSAL_MARK = "[sandboxed-home-path]";

export interface HomeSandboxEvidence {
  /** The path the test file is about to use. */
  path: string;
  /** What `homedir()` resolves to in this process. */
  home: string;
  /** `process.env.CLAUDISH_TEST_SANDBOX_PROOF`. */
  proof?: string;
  /** `process.env.CLAUDISH_TEST_HOME_SANDBOX`. */
  declaredSandbox?: string;
}

/** True when `path` is `home` itself or lies below it (both resolved). */
export function isUnderHome(path: string, home: string): boolean {
  const up = relative(resolve(home), resolve(path));
  return up === "" || (up !== ".." && !up.startsWith(`..${sep}`) && !isAbsolute(up));
}

/**
 * Returns the refusal when a test may not touch `e.path` under `e.home`, or
 * null when the home is a proved sandbox. Pure: the caller supplies what the
 * process looks like, so each branch can be pinned without a child process.
 */
export function homePathRefusal(e: HomeSandboxEvidence): string | null {
  const { path, home, proof, declaredSandbox } = e;
  if (proof === undefined || proof === "") {
    return [
      `${REFUSAL_MARK} refusing ${path}: this process has no home sandbox — CLAUDISH_TEST_SANDBOX_PROOF`,
      "is unset, so bun test was started from a directory whose bunfig.toml carries no [test] preload",
      "(a scratch directory, a worktree subfolder). Without the sandbox this file would read and",
      "overwrite the operator's REAL ~/.claudish (#1696). Start the run from the repository root or",
      "from packages/cli.",
    ].join(" ");
  }
  const issued = SANDBOX_PROOFS.join(" | ");
  if (!(SANDBOX_PROOFS as readonly string[]).includes(proof)) {
    return (
      `${REFUSAL_MARK} refusing ${path}: CLAUDISH_TEST_SANDBOX_PROOF=${JSON.stringify(proof)} is not a proof ` +
      `the test preload issues (${issued}) — the sandbox is not established.`
    );
  }
  if (
    declaredSandbox === undefined ||
    declaredSandbox === "" ||
    resolve(home) !== resolve(declaredSandbox)
  ) {
    const issuedFor = declaredSandbox ? resolve(declaredSandbox) : "no home at all";
    return (
      `${REFUSAL_MARK} refusing ${path}: the sandbox proof was issued for ${issuedFor}, but homedir() is ` +
      `${resolve(home)} — an inherited CLAUDISH_TEST_SANDBOX_PROOF is not a sandbox (#1696).`
    );
  }
  if (!isUnderHome(path, home)) {
    return `${REFUSAL_MARK} refusing ${path}: it lies outside the sandboxed home ${resolve(home)}.`;
  }
  return null;
}

/**
 * Module-load gate: returns `path` when this process's home is a proved
 * sandbox, throws the refusal otherwise.
 */
export function sandboxedHomePath(path: string): string {
  const refusal = homePathRefusal({
    path,
    home: homedir(),
    proof: process.env.CLAUDISH_TEST_SANDBOX_PROOF,
    declaredSandbox: process.env.CLAUDISH_TEST_HOME_SANDBOX,
  });
  if (refusal !== null) throw new Error(refusal);
  return path;
}
