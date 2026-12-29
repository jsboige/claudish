/**
 * The capture reads what `logger.log()` actually wrote, through the real
 * logger and its real 100 ms buffered flush.
 *
 * Two properties are pinned here, and both were FALSE before:
 *
 * 1. **THE MARKER IS AWAITED, not a delay.** The logger flushes its buffer
 *    every 100 ms, asynchronously, so the old fixed 250 ms wait was a RACE:
 *    under load (the CI job runs three slices concurrently on four vCPUs) the
 *    flush had not landed when the wait elapsed — the file still held only its
 *    header, the marker was absent, and the helper returned that header AS the
 *    capture. An empty capture is worse than a failed one: every assertion on
 *    it passes VACUOUSLY (`expect(lines.some(...)).toBe(false)` is true for no
 *    lines at all, a counted assertion sees 0). That is how
 *    `fallback-handler-probe-ladder.test.ts:346` failed with a green behaviour
 *    around it — the request had resumed, the episode had not opened, and the
 *    "skipped (elected-alternative)" line was simply not in the file yet.
 *    Here the marker is written back LATE, after the delay the old helper
 *    waited: the old implementation misses it, this one waits for it.
 *
 * 2. **AN ABSENT MARKER FAILS, with a message that says so, in bounded
 *    time** — never a hang, never a silent empty capture that no assertion
 *    can see through.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { getLogFilePath, log } from "../../logger.js";
import { capturedLines, startLogCapture, stopLogCapture } from "./capture-log.js";

/** The prefix `startLogCapture` stamps; the UUID that follows is not ours to know. */
const MARKER_PREFIX = "[CaptureMarker]";

afterEach(() => {
  stopLogCapture();
});

/** The capture's file, narrowed: the logger has no debug path without a capture. */
function captureFile(): string {
  const path = getLogFilePath();
  if (!path) throw new Error("no capture file: the logger has no debug path");
  return path;
}

/** Wait until the marker has been flushed into the file, and return its line. */
async function waitForMarkerLine(path: string): Promise<string> {
  const deadline = Date.now() + 5_000;
  for (;;) {
    let content = "";
    try {
      content = readFileSync(path, "utf-8");
    } catch {
      // The file is written by the logger's first flush; it may not exist yet.
    }
    const line = content.split("\n").find((l) => l.includes(MARKER_PREFIX));
    if (line) return line;
    if (Date.now() > deadline) throw new Error("the capture marker never reached the log file");
    await new Promise((r) => setTimeout(r, 25));
  }
}

describe("capture-log — the read waits for the marker, and a missing marker fails", () => {
  test("the capture returns the lines pushed after the marker, not the file's header", async () => {
    startLogCapture();
    try {
      log("[Recovery] a line pushed after the marker");
      const lines = await capturedLines();
      expect(lines.join("\n")).toContain("a line pushed after the marker");
      // The header is BEFORE the marker: a capture that carries it is a read
      // that never found its marker.
      expect(lines.join("\n")).not.toContain("Claudish Debug Log");
    } finally {
      stopLogCapture();
    }
  });

  test("a marker that lands AFTER the old fixed delay is still found", async () => {
    startLogCapture();
    const path = captureFile();
    try {
      // The marker HAS landed (the flush ran) ...
      const markerLine = await waitForMarkerLine(path);
      // ... and is taken out of the file, so only a READ THAT WAITS can find it.
      writeFileSync(path, "Claudish Debug Log - rewritten\n", "utf-8");
      // It comes back late — after the 250 ms the old helper waited.
      setTimeout(() => {
        appendFileSync(path, `${markerLine}\n[Recovery] the late line\n`, "utf-8");
      }, 300);

      const lines = await capturedLines();
      expect(lines.join("\n")).toContain("the late line");
      // What is before the marker is not the capture.
      expect(lines.join("\n")).not.toContain("rewritten");
    } finally {
      stopLogCapture();
    }
  });

  test("an absent marker fails with a clear message — and it does not hang", async () => {
    startLogCapture();
    const path = captureFile();
    try {
      await waitForMarkerLine(path);
      // The marker is gone for good: the logger's buffer is empty, so no flush
      // will bring it back.
      writeFileSync(path, "Claudish Debug Log - rewritten\n", "utf-8");

      const started = Date.now();
      let error: unknown;
      try {
        await capturedLines();
      } catch (thrown) {
        error = thrown;
      }
      const elapsed = Date.now() - started;

      expect(error).toBeInstanceOf(Error);
      const message = (error as Error).message;
      expect(message).toContain("marker");
      expect(message).toContain(path);
      // It waited for the flush window instead of failing at once ...
      expect(elapsed).toBeGreaterThan(1_000);
      // ... and it is bounded: it fails, it does not hang.
      expect(elapsed).toBeLessThan(15_000);
    } finally {
      stopLogCapture();
    }
  });

  test("a read without a capture says so instead of returning nothing", async () => {
    stopLogCapture();
    let error: unknown;
    try {
      await capturedLines();
    } catch (thrown) {
      error = thrown;
    }
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain("startLogCapture");
  });
});
