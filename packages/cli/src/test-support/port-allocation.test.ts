import { describe, expect, test } from "bun:test";
import { declaredPortRows } from "./port-claims.js";

/**
 * In-process route suites bind REAL loopback ports, so two files declaring the
 * same port are a latent flake: `bun test` runs files sequentially, which hides
 * it, but any two concurrent processes (CI shards, a second `bun test` on the
 * same machine, a developer running one suite on each side) fail with
 * `EADDRINUSE` in BOTH — measured 03/11 on port 19921.
 *
 * The convention this pin enforces is one allocation per FILE, not per run:
 * pick the next free value, never reuse one another suite already claims. The
 * scan below is the source of truth — the hand-kept "reserved elsewhere" lists
 * that used to live in individual suites drifted and missed two live collisions,
 * so they now point here instead of enumerating.
 *
 * A declaration is `const <NAME containing PORT> = <4-5 digits>` (PROXY_PORT,
 * UPSTREAM_PORT, PORT_BASE, BOOT_PORT, …). Comments are ignored by the regex,
 * which matters because several suites document their neighbours in prose.
 */

const SELF = "test-support/port-allocation.test.ts";

function declaredPorts() {
  // Shared scan (#791): the same module feeds the random-port skip-set, so the
  // convention and its enforcement cannot drift apart again.
  return declaredPortRows(SELF).map(({ file, name, port }) => ({ file, name, port }));
}

describe("port allocation across in-process test suites", () => {
  const rows = declaredPorts();

  test("the scan actually sees the suites it protects (guards a silent no-op)", () => {
    // If the path or the regex ever stops matching, the duplicate check below
    // would pass vacuously — that is the failure mode worth pinning.
    // #1719 (AC4): the floors follow the inventory down, deliberately. Groups 1-3
    // removed 33 fixed declarations (12 + 6 + 15), so the scan reads 24 rows /
    // 22 files where it read 57 / 33: the row floor went 25 → 20 with group 2.
    // A PR that crosses a floor lowers it in the same commit; none is deleted.
    expect(rows.length).toBeGreaterThan(20);
    expect(new Set(rows.map((r) => r.file)).size).toBeGreaterThan(15);
  });

  test("no port is claimed by two different test files", () => {
    const byPort = new Map<number, ReturnType<typeof declaredPorts>>();
    for (const row of rows) {
      const owners = byPort.get(row.port) ?? [];
      owners.push(row);
      byPort.set(row.port, owners);
    }

    const collisions: string[] = [];
    for (const [port, owners] of [...byPort.entries()].sort((a, b) => a[0] - b[0])) {
      const files = [...new Set(owners.map((o) => o.file))];
      if (files.length < 2) continue;
      const detail = owners.map((o) => `${o.file} (${o.name})`).join(", ");
      collisions.push(`port ${port}: ${detail}`);
    }

    expect(collisions.join("\n")).toBe("");
  });
});
