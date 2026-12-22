/**
 * The `[ClientGone]` lines a REQUEST produced, out of a `console.log` capture.
 *
 * `console.log` is process-wide, and `createProxyServer` starts a background
 * probe (`fork/client-gone-detect.ts`) that prints its verdict about two
 * seconds later when the runtime lacks the capability (bun < 1.4). So the
 * verdict of a proxy booted by one test file lands inside the capture of the
 * next one, under the same `[ClientGone]` tag (#1654: a pin expecting one line
 * read five). It is a statement about the runtime, never about a request.
 *
 * Only that line is left out: any other `[ClientGone]` line still counts, so a
 * pin that expects none, or exactly one, keeps its full strength.
 */
import { CLIENT_GONE_PROBE_LINE } from "../fork/client-gone-detect.js";

export function clientGoneRequestLines(printed: readonly string[]): string[] {
  return printed.filter(
    (line) => line.includes("[ClientGone]") && !line.includes(CLIENT_GONE_PROBE_LINE)
  );
}
