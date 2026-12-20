/**
 * Test-run home sandbox — loaded by bunfig.toml `[test] preload` BEFORE any
 * test file (and so before any module that captures `homedir()` at load time,
 * e.g. profile-config's config path).
 *
 * WHY: on this fleet `~/.claudish` is production state. Sidecar containers
 * bind-mount it as their config dir, native sidecars read it at start, and the
 * agents that run this suite run ON those machines. Several tests overwrite
 * `~/.claudish/config.json` and restore an in-memory copy in afterEach; that
 * copy cannot survive the process dying mid-test or a second test process on
 * the same machine. Both happened on 2026-09-23: one production config was
 * replaced by a test fixture (a live credential that existed only in that file
 * was lost), another by `{}` (#242).
 *
 * Sandboxing the whole run is the only fix that covers every writer: 28 source
 * files resolve paths from homedir(), and every proxy a test starts also
 * writes tokens-<port>.json there.
 *
 * Two homedir() regimes, one guard (first Linux run: CI workflow #570, run
 * 39545462714 — 149 load deaths, zero tests executed):
 *
 * - Bun re-reads USERPROFILE on Windows on every call (HOME is ignored there)
 *   and HOME on POSIX *when HOME is set before boot*. Setting both here at
 *   runtime is enough on the seats this suite historically ran on (win32,
 *   Bun 1.3.x — measured before writing this).
 * - On Bun ≥ 1.4 / POSIX, a runtime `process.env.HOME` assignment no longer
 *   moves `os.homedir()` (it resolves through the passwd database / a
 *   boot-time snapshot), and the builtin namespace is frozen — patching
 *   `os.homedir` throws `Attempted to assign to readonly property` (measured,
 *   probe 21/10). The sandbox then has to come from the LAUNCHER: run bun
 *   with `HOME=<isolated dir>` already set and `CLAUDISH_TEST_PRESET_HOME=1`.
 *
 * Preset mode has to PROVE its claim (review B1 on #574): `homedir()` is the
 * preset HOME, so comparing it to itself proves nothing, and an inherited
 * `CLAUDISH_TEST_PRESET_HOME=1` on a seat would otherwise run the whole suite —
 * and afterAll's rmSync — against the operator's real ~/.claudish. The passwd
 * entry is no escape hatch: `os.userInfo().homedir` follows `$HOME` too (libuv
 * checks HOME before getpwuid — measured on the CI runner, where the preset
 * HOME and userInfo() were the same path). What survives is the LOCATION: the
 * preset sandbox must be throwaway (tmpdir or RUNNER_TEMP) and carry the
 * `claudish-test-home` basename, or run under GitHub Actions. Both conditions
 * live in `test-sandbox.ts`, where unit tests pin them.
 *
 * A third case, in non-preset mode (#641 R4 b): a PARENT test's throwaway home.
 * Upstream v15's preload (`scripts/test-preload.ts`, R4-0) runs first and keeps
 * an inherited HOME that is under a temporary directory; its pins expect that
 * home back from a child `bun test`. The preload adopts it instead of minting a
 * second one — under its own conditions, pinned the same way
 * (`adoptInheritedHome`, `test-sandbox.ts`): under a temp root, not a preload
 * sandbox, not the shared guard run home.
 *
 * If neither regime holds the guard below throws, and the run stops before a
 * single test can touch the real home.
 */
import { afterAll } from "bun:test";
import { mkdtempSync, readdirSync, realpathSync, rmSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { adoptInheritedHome, presetRefusal, throwawayRoots } from "./test-sandbox";
import { armCaptureHermeticity } from "./test-support/capture-hermeticity";
import {
  armCatalogNetworkGuard,
  catalogGuardBlockedCount,
} from "./test-support/catalog-network-guard";
import { armRepoEnvFileNeutralizer } from "./test-support/env-file-neutralizer";

const SANDBOX_PREFIX = "claudish-test-home-";

// What homedir() resolves to right now: the launcher's preset on bun >= 1.4 /
// POSIX (frozen at boot), the real home otherwise.
const envHome = homedir();
const preset = process.env.CLAUDISH_TEST_PRESET_HOME === "1";
// #641 R4 (b): upstream v15's preload (`scripts/test-preload.ts`, R4-0) runs
// before this one and KEEPS an inherited HOME that is under a temporary
// directory — a parent test spawned this `bun test` with its own throwaway home
// and expects it back (`scripts/test-preload-home.test.ts`). When that is the
// home we see and it is that parent's own throwaway (not a preload sandbox, not
// the shared guard run home), ADOPT it: minting a second home here broke every
// R4-0 pin. Predicate and its unit pins: `test-sandbox.ts` / `.test.ts`.
const inheritedThrowaway =
  !preset &&
  adoptInheritedHome({
    home: envHome,
    tempRoots: throwawayRoots(tmpdir()),
    guardRunHome: process.env.CLAUDISH_GUARD_RUN_HOME,
    canonical: (path) => {
      try {
        return realpathSync(path);
      } catch {
        return path;
      }
    },
  });
const sandbox =
  preset || inheritedThrowaway ? envHome : mkdtempSync(join(tmpdir(), SANDBOX_PREFIX));
// In non-preset mode homedir() was re-read at runtime, so envHome IS the real
// home. In preset mode it is unknown — the guard below is what proves the
// sandbox is throwaway, and this value is only a best-effort record. An adopted
// (parent-throwaway) home is the same: known only by its location.
const realHome = envHome;

process.env.USERPROFILE = sandbox;
process.env.HOME = sandbox;
// For tests that must assert they never touch the operator's home.
process.env.CLAUDISH_TEST_REAL_HOME = realHome;
process.env.CLAUDISH_TEST_HOME_SANDBOX = sandbox;

// Which evidence let this run proceed. A test pinning the guard reads it, so a
// future bundle can never pass the pin by silently weakening the proof:
// - "env-home": the runtime HOME/USERPROFILE assignment moved homedir() (seats);
// - "preset-throwaway": the launcher pre-set HOME and the sandbox proved itself
//   throwaway by location (CI, and any seat that opts in the same way);
// - "parent-throwaway": a parent test chose the home and the preload adopted it
//   (throwaway by location too — ``adoptInheritedHome`` above).
process.env.CLAUDISH_TEST_SANDBOX_PROOF = preset
  ? "preset-throwaway"
  : inheritedThrowaway
    ? "parent-throwaway"
    : "env-home";

if (preset) {
  const refusal = presetRefusal({
    sandbox,
    tmpDir: tmpdir(),
    runnerTemp: process.env.RUNNER_TEMP,
    githubActions: process.env.GITHUB_ACTIONS === "true",
  });
  if (refusal) throw new Error(`test preload: ${refusal}`);
}
if (homedir() !== sandbox) {
  throw new Error(
    `test preload: homedir() still resolves to ${homedir()} after sandboxing to ${sandbox} — ` +
      "refusing to run tests that would write the real ~/.claudish"
  );
}

// A killed run never reaches its afterAll, so its sandbox stays behind (with
// whatever the tests wrote, and Bun's own cache files, which follow HOME).
// Sweep earlier runs' leftovers here — one older than a day cannot belong to a
// run still in flight.
const STALE_MS = 24 * 60 * 60 * 1000;
for (const name of readdirSync(tmpdir())) {
  if (!name.startsWith(SANDBOX_PREFIX)) continue;
  const dir = join(tmpdir(), name);
  try {
    if (Date.now() - statSync(dir).mtimeMs > STALE_MS) {
      rmSync(dir, { recursive: true, force: true });
    }
  } catch {}
}

// Repo `.env` neutralizer (#1101) — BEFORE the capture guard, on purpose: the
// guard arms on whatever ambient CLAUDISH_CAPTURE_DIR remains, i.e. on a
// deliberate operator export (the #936 case, a real host dir), while the
// container-absolute values the seat `.env` carries (/captures) are gone
// before anything can mistake them for an environment to protect. Mechanism:
// test-support/env-file-neutralizer.ts.
armRepoEnvFileNeutralizer();

// Catalog network guard (#1133 upstream, 2026-11-21): every proxy a test
// spins fires a background catalog warm, and the route files that don't stub
// their fetch were sending it to the REAL models-index endpoint — the live
// catalog (1 056 entries measured, glm-5 @ 204800 included) then leaked into
// the process-global memory catalog and reddened model-catalog Group 1's
// cold-start case on order/timing luck (main 844710aec, docs-only flip).
// The guard refuses the real remote host in-process; local overrides and
// per-file fetch stubs pass through untouched. Mechanism + pins:
// test-support/catalog-network-guard.ts / .test.ts.
armCatalogNetworkGuard();

// Capture hermeticity (2026-11-08, three test files wrote into a seat's REAL
// capture dir under an ambient CLAUDISH_CAPTURE_DIR): swap the ambient dir for
// a per-run tmp sandbox BEFORE any test, and fail the run at the end if a
// resp-<this pid>-*.sse still landed in the original dir. Mechanism and the
// pid-attribution argument live in test-support/capture-hermeticity.ts.
armCaptureHermeticity();

// afterAll in a preload runs once, after the last test file. process "exit"
// and "beforeExit" hooks do not fire under `bun test` (measured, Bun 1.3.13).
// In preset mode the sandbox IS the launcher-provided HOME (a whole runner
// dir on CI) — never rmtree a HOME; clean only the .claudish state inside it.
afterAll(() => {
  // Catalog-guard leak report (review non-blocking, #1135): a blocked count
  // above zero means some test file TRIED to reach the real models-index host
  // this run — the guard stopped it, but the file is worth finding. Printed
  // only when non-zero, so a healthy run stays silent.
  try {
    const blocked = catalogGuardBlockedCount();
    if (blocked > 0) {
      console.warn(
        `[test preload] catalog network guard refused ${blocked} fetch(es) to the real models-index host this run — a test file is not hermetic (test-support/catalog-network-guard.ts)`
      );
    }
  } catch {}
  try {
    if (preset) {
      rmSync(join(sandbox, ".claudish"), {
        recursive: true,
        force: true,
        maxRetries: 3,
        retryDelay: 100,
      });
    } else if (!inheritedThrowaway) {
      // An adopted (parent-throwaway) home is the parent's to remove: this run
      // removes nothing inside it.
      rmSync(sandbox, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    }
  } catch {}
});
