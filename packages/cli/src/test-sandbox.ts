/**
 * Preset-mode sandbox guard — the pure half of `test-preload.ts`.
 *
 * In preset mode the launcher hands us the sandbox via `HOME` before bun boots
 * (bun >= 1.4 / POSIX freezes `os.homedir()`), so nothing at runtime tells an
 * isolated sandbox apart from the operator's real home by value: `homedir()`
 * IS the preset, and `os.userInfo().homedir` follows `$HOME` too (libuv checks
 * HOME before getpwuid — measured on the CI runner: preset HOME and userInfo()
 * were the same path). B1 of the #574 review asked for a guard that can
 * actually fire; the evidence that survives is the LOCATION of the sandbox.
 *
 * So preset mode proceeds only if the sandbox is a throwaway directory
 * (under tmpdir or RUNNER_TEMP) AND either runs on GitHub Actions or carries
 * the conventional `claudish-test-home[-*]` basename. An inherited
 * `CLAUDISH_TEST_PRESET_HOME=1` on a seat points at the real home, which fails
 * the first condition — the #242 class (afterAll rmSync'ing `~/.claudish`)
 * cannot happen through preset mode.
 *
 * Kept in its own module so the branches can be pinned by unit tests: importing
 * the preload itself runs its side effects.
 */
import { basename, resolve, sep } from "node:path";

export const SANDBOX_BASENAME = "claudish-test-home";

export interface PresetCheck {
  /** The launcher-provided home — what `homedir()` resolves to in preset mode. */
  sandbox: string;
  /** `os.tmpdir()` — a sandbox below it is throwaway by construction. */
  tmpDir: string;
  /** GitHub Actions' per-job temp dir, when running on a runner. */
  runnerTemp?: string;
  /** `process.env.GITHUB_ACTIONS === "true"`. */
  githubActions: boolean;
}

/**
 * Returns a refusal message when preset mode cannot prove its sandbox is
 * throwaway, or null when it may proceed.
 */
export function presetRefusal(c: PresetCheck): string | null {
  const sandbox = resolve(c.sandbox);
  const under = (base: string) =>
    sandbox === resolve(base) || sandbox.startsWith(resolve(base) + sep);
  const throwaway = under(c.tmpDir) || (c.runnerTemp ? under(c.runnerTemp) : false);
  if (!throwaway) {
    return (
      `preset mode refused — ${sandbox} is neither under ${resolve(c.tmpDir)} nor under RUNNER_TEMP; ` +
      "a preset HOME must be a throwaway directory (the real ~/.claudish is what we protect)"
    );
  }
  const base = basename(sandbox);
  if (!c.githubActions && base !== SANDBOX_BASENAME && !base.startsWith(SANDBOX_BASENAME + "-")) {
    return (
      `preset mode refused — ${sandbox} does not look like a test sandbox ` +
      `(basename must be ${SANDBOX_BASENAME}[-*] outside CI); refusing to run against a real home`
    );
  }
  return null;
}

/**
 * Non-preset mode: the roots a parent test's throwaway home may live under.
 * `tmpdir()` always; on POSIX the fixed roots the upstream R4-0 preload also
 * trusts (`scripts/test-preload.ts`, `isTemporaryHome`). On Windows only
 * `tmpdir()` — `/tmp` would resolve onto the current drive's root.
 */
export function throwawayRoots(tmpDir: string, platform: string = process.platform): string[] {
  return platform === "win32"
    ? [tmpDir]
    : [tmpDir, "/tmp", "/private/tmp", "/var/folders", "/private/var/folders"];
}

export interface AdoptionCheck {
  /** The home inherited at preload time (`homedir()` before any sandboxing). */
  home: string;
  /** `throwawayRoots(tmpdir())`. */
  tempRoots: string[];
  /** `CLAUDISH_GUARD_RUN_HOME` — the home shared by every process of a `test:safe` run. */
  guardRunHome?: string;
  /** `realpathSync` when available; identity by default (pure tests). */
  canonical?: (path: string) => string;
}

/**
 * #641 R4 (b) — may the non-preset preload KEEP the inherited home instead of
 * minting its own? True only for a parent test's throwaway home.
 *
 * Upstream v15's preload (`scripts/test-preload.ts`, MTL-372 R4-0) runs first
 * (bunfig `[test] preload` order) and keeps an inherited `HOME` that is already
 * under a temporary directory: a parent test spawned this `bun test` with its
 * own throwaway home and expects it back (`scripts/test-preload-home.test.ts`).
 * The fork's preload used to mint a second home and point HOME at it, so every
 * R4-0 pin saw the fork's minted directory, not the parent's.
 *
 * Adopting is safe under the conditions the preset guard already trusts, plus
 * two exclusions:
 *  - the home must be under a temporary root (canonicalized, so a symlink
 *    cannot smuggle a real home in);
 *  - `CLAUDISH_GUARD_RUN_HOME` is shared by every process of a `test:safe` run
 *    and is always replaced (upstream does the same);
 *  - a `claudish-test-home[-*]` basename is a preload sandbox — ours, upstream's
 *    or another run's — that its owner removes and that a nested run must not
 *    share, so it is never adopted: a fresh one is minted.
 *
 * An adopted home is OWNED BY THE PARENT: this run removes nothing in it.
 */
export function adoptInheritedHome(c: AdoptionCheck): boolean {
  const canonical = c.canonical ?? ((p: string) => p);
  const home = resolve(c.home);
  const resolvedHome = canonical(home);
  const isUnder = (path: string, base: string) => {
    const b = canonical(resolve(base));
    return path === b || path.startsWith(b.endsWith(sep) ? b : b + sep);
  };
  if (!c.tempRoots.some((root) => isUnder(resolvedHome, root))) return false;
  if (c.guardRunHome) {
    if (home === resolve(c.guardRunHome) || resolvedHome === canonical(resolve(c.guardRunHome))) {
      return false;
    }
  }
  const name = basename(home);
  if (name === SANDBOX_BASENAME || name.startsWith(SANDBOX_BASENAME + "-")) return false;
  return true;
}
