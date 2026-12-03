import { readFileSync, readdirSync } from "node:fs";
import { join, sep } from "node:path";

/**
 * Shared port-claim scan (#791) — the single authority on which loopback ports
 * are already claimed by sibling in-process test suites.
 *
 * `port-allocation.test.ts` enforces the one-allocation-per-file convention with
 * this scan (the hand-kept "reserved elsewhere" lists in individual suites
 * drifted and missed two live collisions — measured 03/11 on 19921). A suite
 * that draws ports RANDOMLY inside a span (#630 shutdown-socket,
 * `19860 + random*120`) overlaps those point claims without ever declaring them,
 * which the duplicate check cannot see: CI run 42224660315 caught exactly that
 * (`nextPort()` landed on 19863, claimed by proxy-server-cascade-revisit).
 *
 * So the same scan now also feeds the draw: `declaredPortClaims(excludeFile)`
 * returns every port declared by a `const <…PORT…> = <4-5 digits>` in OTHER test
 * files, and a random draw must skip them (plus anything currently bound).
 *
 * Kept in `test-support/` (not inside the pin file) precisely so runtime code
 * and the pin share ONE regex — two copies would drift the same way the
 * hand-lists did.
 */

const SRC_ROOT = join(import.meta.dir, "..");
const PORT_DECL = /^\s*(?:const|let)\s+([A-Za-z_]*[Pp][Oo][Rr][Tt][A-Za-z_]*)\s*=\s*(\d{4,5})\b/gm;

export interface PortDeclaration {
  file: string;
  name: string;
  port: number;
}

function collectTestFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules") continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) collectTestFiles(full, out);
    else if (entry.name.endsWith(".test.ts")) out.push(full);
  }
  return out;
}

/**
 * Every port-shaped const declaration in `*.test.ts` files (comments are
 * ignored by the regex — several suites document their neighbours in prose).
 * `excludeFile`, when given, is a relative path (forward slashes) whose OWN
 * declarations are skipped — a suite drawing from a span must not exclude its
 * own base port.
 */
export function declaredPortRows(excludeFile?: string): PortDeclaration[] {
  const rows: PortDeclaration[] = [];
  for (const file of collectTestFiles(SRC_ROOT)) {
    const rel = file
      .slice(SRC_ROOT.length + 1)
      .split(sep)
      .join("/");
    if (excludeFile !== undefined && rel === excludeFile) continue;
    const text = readFileSync(file, "utf8");
    for (const match of text.matchAll(PORT_DECL)) {
      rows.push({ file: rel, name: match[1]!, port: Number(match[2]!) });
    }
  }
  return rows;
}

/** Port-only view of {@link declaredPortRows} — what a random draw must skip. */
export function declaredPortClaims(excludeFile: string): Set<number> {
  return new Set(declaredPortRows(excludeFile).map((row) => row.port));
}

/**
 * Load-time guard (#1370) for a suite that DRAWS its ports from a range
 * (`PORT_BASE + counter % N`, `random * SPAN`) rather than binding one fixed
 * constant. The duplicate pin sees the range's BASE declaration, not what the
 * draw lands on: measured on the v14 base b1dd6531,
 * `proxy-server-routing-error.test.ts` drew 19700+ over 200 ports while
 * `handlers/explicit-spec-no-credential.test.ts` declared 19700 — and its own
 * drawn neighbours (19851, 19885, 19891, 19921/19922, 19927/19929/19931,
 * 19951/19963, 19971/19972, 19981/19982, 19985/19987/19991/19993) too. Both
 * files came through the main→v14 port (#641), which is how that shape entered:
 * the range and the point claims must be re-derived at the seam, not copied.
 *
 * Throws at module load, naming every offender, so a new overlap fails HERE in
 * a local run instead of inside the macOS-only `rest` shard. Empty range or
 * unparseable parameters throw too: a guard that cannot see its own range is
 * not a guard. Call ONCE per file, right after the range is declared.
 */
export function assertRangeFree(file: string, first: number, count: number, step = 1): void {
  if (!Number.isInteger(first) || !Number.isInteger(count) || count < 1 || step < 1) {
    throw new Error(`port-range guard: unusable range ${first}+${count} step ${step} in ${file}`);
  }
  const claimed = declaredPortClaims(file);
  const hits: number[] = [];
  for (let i = 0; i < count; i++) {
    const port = first + i * step;
    if (claimed.has(port)) hits.push(port);
  }
  if (hits.length > 0) {
    throw new Error(
      `#1370: ${file} draws ports ${first}..${first + (count - 1) * step} (step ${step}) ` +
        `claimed by another suite: ${hits.join(", ")}. Re-derive the range from ` +
        `test-support/port-allocation.test.ts's scan — do not copy a range across branches.`
    );
  }
}
