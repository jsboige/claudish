import { expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Fork extension (#641 R4 b): the proxy writes its traffic markers to stdout on
 * every request — `[claudish] [Request] …` and the indented `[system]`,
 * `[msg:N]`, `[ttft]`, `[resp]` lines (a pinned consumer contract read by the
 * traffic instruments). Upstream's child stdout holds only the contract result
 * line; that line is what this helper asserts, so the markers are removed
 * before the comparison and nothing else is.
 */
const TRAFFIC_MARKER = /^(?:\[claudish\] \[Request\] |\s+\[(?:system|msg:\d+|ttft|resp|capture)\])/;
function withoutTrafficMarkers(stdout: string): string {
  return stdout
    .split("\n")
    .filter((line) => !TRAFFIC_MARKER.test(line))
    .join("\n");
}

// `new URL(...).pathname` keeps a leading `/` on a win32 drive path (`/D:/…`),
// which Bun.spawn cannot resolve: drop it.
function childPath(path: string): string {
  return /^\/[A-Za-z]:[\\/]/.test(path) ? path.slice(1) : path;
}

// Import runtime modules only inside the child, after its HOME has been isolated.
export async function runRoutingContractChild(path: string, scenario: string): Promise<void> {
  const home = mkdtempSync(join(tmpdir(), "routing-contract-"));
  let child: Bun.Subprocess<"ignore", "pipe", "pipe"> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    child = Bun.spawn([process.execPath, "--no-env-file", childPath(path)], {
      cwd: home,
      env: {
        HOME: home,
        // win32: homedir() reads USERPROFILE, not HOME.
        USERPROFILE: home,
        PATH: process.env.PATH ?? "",
        TMPDIR: tmpdir(),
        ZDOTDIR: home,
        XDG_CONFIG_HOME: home,
        CLAUDE_CONFIG_DIR: join(home, "claude"),
        CLAUDISH_DISABLE_KEYCHAIN: "1",
        CLAUDISH_DISABLE_OP: "1",
        CLAUDISH_DISABLE_CATALOG_WARM: "1",
        CLAUDISH_DISABLE_BUNDLED_LIST: "0",
        CLAUDISH_DYNAMIC_CATALOG_DIR: join(home, "dynamic-models-catalog"),
        CLAUDISH_DYNAMIC_CATALOG_KEY: join(home, "dynamic-models-catalog.key"),
        SCENARIO: scenario,
      },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const stdout = new Response(child.stdout).text().then(withoutTrafficMarkers);
    const stderr = new Response(child.stderr).text();
    timer = setTimeout(() => child?.kill(), 15_000);
    const [exitCode, output, errors] = await Promise.all([child.exited, stdout, stderr]);
    expect({ exitCode, output, errors: exitCode === 0 ? "" : errors }).toEqual({
      exitCode: 0,
      output: JSON.stringify({ scenario, result: "passed" }) + "\n",
      errors: "",
    });
  } finally {
    clearTimeout(timer);
    if (child?.exitCode === null) child.kill();
    await child?.exited;
    rmSync(home, { recursive: true, force: true });
  }
}
