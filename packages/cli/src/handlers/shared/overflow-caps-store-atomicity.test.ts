/**
 * #1368 — crash-time atomicity pin for the overflow caps store.
 *
 * The store replaces its file with temp-write + rename so that a crash
 * mid-write cannot leave a truncated store (a truncated store restores
 * nothing, and worse: a HALF-written cap is a refused request).
 * `overflow-caps-store.test.ts` asserts the COMPLETED write's artifacts
 * (destination present, no `.tmp` residue) — a direct `writeFileSync(path)`
 * satisfies those assertions too, and #1357's mutation pass left exactly that
 * direct-write mutant alive across all 21 tests.
 *
 * This file pins the ORDER instead: the destination is never written
 * directly, and an interruption between the temporary write and the rename
 * leaves the PREVIOUS store whole and readable.
 *
 * ## How the interruption is produced, and what it does not prove
 *
 * `mock.module("node:fs")` makes `renameSync` throw — the store's own
 * `writeFileSync` to `<path>.tmp` really runs, then the rename fails, exactly
 * the crash window the atomic write exists for. This is a SIMULATION of the
 * interruption, not a process kill: what a real crash leaves on disk is
 * `{path: previous, path.tmp: written}`, and the ATOMICITY of the final
 * replace is the platform's own guarantee (POSIX `rename(2)`; NTFS
 * `MoveFileEx` on the same volume — the store lives on a container bind,
 * same volume as its temp file; SMB/network shares give a weaker guarantee
 * and are out of scope). User space cannot re-prove the kernel's rename
 * atomicity; it CAN prove no code path writes the destination before the
 * rename — which is what a direct-write regression breaks.
 *
 * `mock.module("node:fs")` is PROCESS-wide in Bun — measured on 1.4.2: with this
 * file in the same `bun test` run, `overflow-caps-store.test.ts` drops from
 * 21 pass / 0 fail to 16 / 5, every rename throwing. `mock.restore()` does NOT
 * undo a `mock.module` (probed: a later file still sees the throwing rename);
 * re-mocking the pristine module does. So the undo lives in a `finally` that
 * re-mocks `pristineFs` BEFORE this test returns — no reliance on per-file
 * module registries, and nothing left for a neighbouring file to inherit.
 * The store is imported DYNAMICALLY, after the mock, so its `renameSync`
 * binding is the throwing one.
 */

import { expect, mock, test } from "bun:test";
import * as realFs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Load-time copy: the real functions, captured before any mock exists.
const pristineFs = { ...realFs };

test("an interruption between the temp write and the rename leaves the previous store whole", async () => {
  const dir = realFs.mkdtempSync(join(tmpdir(), "claudish-caps-atomic-"));
  const path = join(dir, "overflow-caps.json");
  const previous = { version: 1, caps: { "p::old": { cap: 100, at: "t0" } } };
  realFs.writeFileSync(path, JSON.stringify(previous, null, 2), "utf-8");

  // The crash window: the temp file is written for real, the rename throws.
  // The mock RECORDS what the temp file held at the rename, so the test proves
  // the failure landed between the two steps — not earlier, on the temp write.
  let tempSeenAtRename: string | null = null;
  let interruptedWriteReturned: boolean | null = null;
  try {
    mock.module("node:fs", () => ({
      ...pristineFs,
      renameSync: (from: string) => {
        tempSeenAtRename = pristineFs.readFileSync(from, "utf-8");
        throw new Error("simulated crash between the temp write and the rename");
      },
    }));
    const store = await import("./overflow-caps-store.js");
    const next = new Map([["p::new", { cap: 200, at: "t1" }]]);
    // A lost write degrades to the in-memory behaviour — never a throw.
    interruptedWriteReturned = store.writeOverflowCapsFile(path, next);
  } finally {
    // PROCESS-wide undo, before this test returns: see the header.
    mock.restore();
    mock.module("node:fs", () => pristineFs);
  }
  expect(interruptedWriteReturned).toBe(false);

  // The interruption really was AT the rename: the complete NEW payload had
  // already been written to the temp file at that instant.
  expect(tempSeenAtRename).not.toBeNull();
  expect(JSON.parse(tempSeenAtRename!).caps["p::new"]).toEqual({ cap: 200, at: "t1" });

  // The destination still holds the PREVIOUS value, whole: the new cap never
  // became visible, and nothing was truncated. A direct write to the
  // destination would already have replaced it at this point.
  const onDisk = JSON.parse(realFs.readFileSync(path, "utf-8"));
  expect(onDisk.caps["p::old"]).toEqual({ cap: 100, at: "t0" });
  expect(onDisk.caps["p::new"]).toBeUndefined();
  // …and the interrupted write left no residue behind it.
  expect(realFs.existsSync(`${path}.tmp`)).toBe(false);

  realFs.rmSync(dir, { recursive: true, force: true });
});
