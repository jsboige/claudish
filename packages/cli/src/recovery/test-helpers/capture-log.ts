/**
 * Read what `logger.log()` actually wrote, through the real logger.
 *
 * `log()` is a no-op unless a log path is configured, so a `[Recovery]` line is
 * invisible to a plain assertion. The alternative — `mock.module("../logger")` —
 * is forbidden here: Bun's module registry bleeds a module mock into sibling
 * test FILES, which has broken this suite's e2e files before. So the capture
 * goes through the logger's own debug-log path instead of replacing it.
 *
 * `noLogs: true` is deliberate: it suppresses the ALWAYS-ON log, which lives in
 * `~/.claudish/logs`. A test must not write to the user's real home. The debug
 * log lands in `<cwd>/logs`, which is gitignored, and is deleted on stop.
 *
 * ─── WHY THERE IS A MARKER, WHICH LOOKS LIKE OVER-ENGINEERING AND IS NOT ───
 *
 * `logger.log()` is ASYNCHRONOUSLY BUFFERED. It pushes onto a module-level
 * `logBuffer` and a 100 ms interval writes that buffer to whatever
 * `logFilePath` holds **at flush time** — not at push time:
 *
 *     function flushLogBuffer() {
 *       if (!logFilePath || logBuffer.length === 0) return;   // ← early return
 *       appendFile(logFilePath, logBuffer.join(""), …);       //   KEEPS the buffer
 *     }
 *
 * So lines pushed while capture file A was installed, but not yet flushed when
 * `stopLogCapture()` set `logFilePath` to null, are NOT discarded: they sit in
 * the buffer and are appended to capture file B the moment the next test
 * installs one. A whole test file's trailing log lines can therefore surface
 * inside the NEXT file's capture — which is exactly what happened: the C-17
 * "exactly one episode id" assertion passed alone and saw two ids when
 * `composed-handler-recovery.test.ts` ran before it in the same process.
 *
 * That is a property of the production logger, not a bug this helper
 * introduced, and it is not worth changing the logger for. The fix here is to
 * stamp a unique marker through the SAME buffer at capture start and read only
 * what follows it: the buffer is FIFO, so anything stale was pushed earlier and
 * lands ahead of the marker.
 *
 * ─── WHY THE READ WAITS FOR THE MARKER, AND NOT FOR A DELAY ───────────────
 *
 * The first version of this helper waited a fixed 250 ms and then read the
 * file. That is a RACE, not a wait: the logger's buffer is flushed every
 * 100 ms, asynchronously, so under load (the CI job runs three slices
 * concurrently on four vCPUs) the flush had not landed when the 250 ms
 * elapsed — the file still held only its header, the marker was ABSENT, and
 * the helper returned that header as if it were the capture.
 *
 * An empty capture is worse than a failed one: every assertion on it passes
 * vacuously. `expect(lines.some(l => l.includes("opened for"))).toBe(false)`
 * is TRUE for no lines at all, and a counted assertion sees 0 — which is how
 * `fallback-handler-probe-ladder.test.ts:346` failed with a green behaviour
 * around it (the request had resumed, the episode had not opened, and the
 * "skipped (elected-alternative)" line was simply not in the file yet).
 *
 * So the read now waits for the MARKER, bounded, and then for the file to
 * stop changing — and a marker that never lands is an ERROR with a message
 * that says so, never an empty capture that no assertion can see through.
 */

import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { getLogFilePath, initLogger, log } from "../../logger.js";

/** The logger's own flush interval (`logger.ts`, `FLUSH_INTERVAL_MS`). */
const FLUSH_INTERVAL_MS = 100;
/** How long a capture waits for its marker to reach the file. */
const MARKER_WAIT_MS = 3_000;
/** How long the file must stop changing before the capture is read. */
const SETTLE_MS = FLUSH_INTERVAL_MS + 50;
/** How often the file is read while the capture waits. */
const POLL_MS = 25;

let capturePath: string | null = null;
let marker = "";

export function startLogCapture(): void {
  initLogger(true, "debug", true);
  capturePath = getLogFilePath();
  marker = `[CaptureMarker] ${randomUUID()}`;
  // Through `log()`, so it enters the same FIFO buffer the stale lines are in.
  log(marker);
}

/**
 * Everything written since `startLogCapture`.
 *
 * Waits for the capture's marker (bounded), then for the file to settle, and
 * returns what follows the marker. A marker that never lands is an error with
 * a message that names the file and the bound — not an empty capture.
 */
export async function capturedLines(): Promise<string[]> {
  if (!capturePath) {
    throw new Error(
      "[capture-log] capturedLines() was called without a capture: call startLogCapture() first"
    );
  }
  const path = capturePath;
  const deadline = Date.now() + MARKER_WAIT_MS;
  let lastContent: string | null = null;
  let stableSince = 0;
  for (;;) {
    const all = existsSync(path) ? readFileSync(path, "utf-8").split("\n").filter(Boolean) : [];
    const at = all.findLastIndex((l) => l.includes(marker));
    if (at >= 0) {
      const content = all.join("\n");
      if (content === lastContent) {
        if (Date.now() - stableSince >= SETTLE_MS) return all.slice(at + 1);
      } else {
        lastContent = content;
        stableSince = Date.now();
      }
      // The file is still growing: read what is there rather than wait for a
      // silence that a busy logger may never grant.
      if (Date.now() > deadline) return all.slice(at + 1);
    } else if (Date.now() > deadline) {
      throw new Error(
        `[capture-log] the capture marker never reached the log file within ${MARKER_WAIT_MS} ms ` +
          `(file ${path}, ${existsSync(path) ? `${all.length} line(s) read` : "file missing"}, ` +
          `marker ${marker}). The logger flushes its buffer every ${FLUSH_INTERVAL_MS} ms; ` +
          "a capture read without its marker would make every line assertion pass vacuously."
      );
    }
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
}

/** Lines carrying `[Recovery]`, with the ISO timestamp prefix left intact. */
export async function capturedRecoveryLines(): Promise<string[]> {
  return (await capturedLines()).filter((l) => l.includes("[Recovery]"));
}

export function stopLogCapture(): void {
  const path = capturePath;
  capturePath = null;
  marker = "";
  initLogger(false, "info", true);
  if (path) {
    try {
      rmSync(path, { force: true });
    } catch {
      // A pending async append can hold it briefly; the directory is gitignored.
    }
  }
}
