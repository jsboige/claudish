/**
 * #641 (v15 port) — the idle-timeout budget and its use.
 *
 * Two pins, both about a value nobody re-checks at runtime:
 *
 *   - the budget stays ABOVE the front's own idle window (ARR over WinHTTP
 *     keeps an idle connection up to 110 s, PR #2166's body). Below it, the
 *     front reuses a connection the proxy has already closed, and the request
 *     is lost as a 502 the proxy never sees;
 *   - the server actually READS the constant — a constant nobody passes is
 *     not a budget, and the only cheap way to prove the wiring is to read
 *     the source (a timing fixture would need a 120 s wall clock).
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { IDLE_TIMEOUT_FLOOR_S, SERVER_IDLE_TIMEOUT_S } from "./idle-timeout.js";

const PROXY_SERVER = join(import.meta.dir, "..", "..", "proxy-server.ts");

describe("fork/server idle timeout (#641)", () => {
  test("the budget outlives the front's idle window", () => {
    expect(SERVER_IDLE_TIMEOUT_S).toBeGreaterThan(IDLE_TIMEOUT_FLOOR_S);
    // The front's window, spelled out: 110 s (PR #2166). The floor is the
    // window plus a margin — a budget at the floor itself would race it.
    expect(IDLE_TIMEOUT_FLOOR_S).toBeGreaterThan(110);
    expect(SERVER_IDLE_TIMEOUT_S).toBeGreaterThan(110);
  });

  test("the server passes the budget to its listener", () => {
    const source = readFileSync(PROXY_SERVER, "utf8");
    expect(source).toContain("idleTimeout: SERVER_IDLE_TIMEOUT_S");
    expect(source).toMatch(
      /import \{[^}]*SERVER_IDLE_TIMEOUT_S[^}]*\} from "\.\/fork\/server\/idle-timeout\.js"/
    );
  });
});
