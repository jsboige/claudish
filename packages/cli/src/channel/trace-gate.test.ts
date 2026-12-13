/**
 * #567 — pin the CLAUDISH_CHANNEL_TRACE gate: OFF writes nothing.
 *
 * `docs/reference/channel-mode.md` promises "Off by default, zero production
 * overhead". Nothing pinned it: no test covered the trace mechanism at all,
 * so a regression that always-on'd the trace (or wrote the file mirror while
 * the flag was unset) would pass every CI run while adding prod I/O and
 * persisting session content on every fleet seat.
 *
 * The dangerous shape is not "no env at all" (nothing tells the code where to
 * write) — it is `CLAUDISH_CHANNEL_TRACE_FILE` set while `CLAUDISH_CHANNEL_TRACE`
 * is absent: a leftover path in an operator's shell must stay a dead letter.
 *
 * Two cases, same spawn harness as channel-wire-format.test.ts:
 *   1. OFF pin  — TRACE absent, TRACE_FILE pointed at a fresh tmpdir path;
 *                 after a full fake session the file must NOT exist.
 *   2. ON control — same spawn with TRACE=1: the file must exist and hold
 *                 `[channel-trace]` records. Proves case 1 is a real gate,
 *                 not a harness blind spot (mutation discipline: remove the
 *                 `traceEnabled()` guards in diagnostics.ts -> case 1 fails).
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { type ChildProcess, spawn } from "node:child_process";

// #175 — spawn the CURRENT runtime, never a bare "bun" (npm shim has no .exe
// for CreateProcess). Same trick as channel-wire-format.test.ts.
const BUN = process.execPath;
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
// The env handed to the server — the path under `PATH`, whatever this seat
// spells it (#1684, signature 2). The server spawns the shim by bare name.
import { childEnv } from "./test-helpers/child-env";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const SERVER_ENTRY = join(__dirname, "../index.ts");
const FAKE_CLAUDISH_TS = join(__dirname, "test-helpers", "fake-claudish.ts");

let shimDir: string;
const ORIGINAL_PATH = process.env.PATH ?? "";

beforeAll(() => {
  shimDir = mkdtempSync(join(tmpdir(), "claudish-shim-trace-"));
  if (process.platform === "win32") {
    // win32: spawn(shell:false) resolves .cmd only; re-exec the same bun.
    writeFileSync(
      join(shimDir, "claudish.cmd"),
      `@echo off\r\n"${BUN}" run "${FAKE_CLAUDISH_TS}" %*\r\n`
    );
  } else {
    const shimPath = join(shimDir, "claudish");
    writeFileSync(shimPath, `#!/bin/sh\nexec bun run "${FAKE_CLAUDISH_TS}" "$@"\n`, {
      mode: 0o755,
    });
  }
  process.env.PATH = `${shimDir}${delimiter}${ORIGINAL_PATH}`;
});

afterAll(() => {
  process.env.PATH = ORIGINAL_PATH;
  if (shimDir) {
    try {
      rmSync(shimDir, { recursive: true, force: true });
    } catch {}
  }
});

/**
 * Spawn the MCP server, run one create_session -> terminal, and return what
 * came back: the server's stderr, whether a terminal frame was seen, and
 * every event of the session. `trace` absent means the variable is DELETED,
 * not "0" — absence is the production shape.
 */
async function runFakeSession(opts: {
  traceFile: string;
  trace: boolean;
}): Promise<{ stderr: string; terminalSeen: boolean; events: string[] }> {
  const env: Record<string, string | undefined> = {
    ...childEnv(process.env),
    CLAUDISH_MCP_TOOLS: "all",
    CLAUDISH_CHANNEL_TRACE_FILE: opts.traceFile,
  };
  if (opts.trace) {
    env.CLAUDISH_CHANNEL_TRACE = "1";
  } else {
    // Absent is the production shape — undefined drops the key from spawn's
    // env (and keeps biome's noDelete happy; `delete` was flagged in review).
    env.CLAUDISH_CHANNEL_TRACE = undefined;
  }

  const proc: ChildProcess = spawn(BUN, ["run", SERVER_ENTRY, "--mcp"], {
    stdio: ["pipe", "pipe", "pipe"],
    env,
  });

  let stderr = "";
  proc.stderr!.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf-8");
  });

  let terminalSeen = false;
  const events: string[] = [];
  proc.stdout!.on("data", (chunk: Buffer) => {
    for (const line of chunk.toString("utf-8").split("\n")) {
      if (!line.trim()) continue;
      try {
        const msg = JSON.parse(line);
        const evt = msg?.params?.meta?.event;
        if (typeof evt === "string") events.push(evt);
        if (evt === "completed" || evt === "failed" || evt === "cancelled") {
          terminalSeen = true;
        }
      } catch {
        // not JSON, ignore
      }
    }
  });

  const send = (rpc: object) => proc.stdin!.write(`${JSON.stringify(rpc)}\n`);
  send({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2024-11-05",
      clientInfo: { name: "trace-gate-test", version: "1.0.0" },
      capabilities: { experimental: { "claude/channel": {} } },
    },
  });
  await new Promise((r) => setTimeout(r, 300));
  send({ jsonrpc: "2.0", method: "notifications/initialized" });
  await new Promise((r) => setTimeout(r, 100));
  send({
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: {
      name: "create_session",
      arguments: {
        model: "fake-model",
        prompt: "ignored",
        timeout_seconds: 10,
        claudish_flags: ["--lines", "2"],
      },
    },
  });

  // Wait for the terminal event or a bounded timeout, same as wire-format.
  const deadline = Date.now() + 15_000;
  while (!terminalSeen && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 100));
  }
  await new Promise((r) => setTimeout(r, 200));

  proc.kill("SIGTERM");
  // If the child already exited (broken server entry), the exit event has
  // fired and a fresh listener never settles — the file would hang until an
  // external timeout. Only await a process that is still alive. (Same class
  // as channel-wire-format.test.ts:195-197, pre-existing on main — that
  // sibling is out of scope here, tracked for a follow-up.)
  if (proc.exitCode === null) {
    await new Promise<void>((r) => proc.on("exit", () => r()));
  }
  return { stderr, terminalSeen, events };
}

/**
 * The session RAN — and, when it did not, why, journalled next to the red
 * (bun ignores a custom message on `expect`). A terminal frame is no proof:
 * a spawn error is a `failed` frame at 0 s, the only event of its session
 * (#1684).
 */
function assertRan(c: { events: string[]; stderr: string }): void {
  if (!c.events.includes("running")) {
    console.log(
      `[trace-gate] the fake session never ran — events=${JSON.stringify(c.events)} · server stderr: ${JSON.stringify(c.stderr.trim().slice(-300))}`
    );
  }
  expect(c.events).toContain("running");
}

describe("#567 trace gate", () => {
  test("OFF: a pointed TRACE_FILE stays a dead letter when CLAUDISH_CHANNEL_TRACE is absent", async () => {
    const dir = mkdtempSync(join(tmpdir(), "claudish-trace-off-"));
    const traceFile = join(dir, "trace.log");
    try {
      const { stderr, terminalSeen, events } = await runFakeSession({ traceFile, trace: false });
      // The session ran — asserted in BOTH cases so the OFF pin can only
      // be green after a real session, never because the harness was dead
      // (review blocking item 1: vacuity probe used to stay green here).
      // `terminalSeen` alone did not carry that: a spawn error is a terminal
      // frame too. Measured 2026-12-13 on a seat whose path variable is
      // spelled `Path` — `failed` at 0 s, both pins green, no session.
      expect(terminalSeen).toBe(true);
      assertRan({ events, stderr });
      // The trace file is the only thing that must not have happened.
      expect(existsSync(traceFile)).toBe(false);
      // And no trace records leaked to stderr either.
      expect(stderr).not.toContain("[channel-trace]");
    } finally {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {}
    }
  }, 30_000);

  test("ON control: with CLAUDISH_CHANNEL_TRACE=1 the same spawn writes [channel-trace] records", async () => {
    const dir = mkdtempSync(join(tmpdir(), "claudish-trace-on-"));
    const traceFile = join(dir, "trace.log");
    try {
      const { stderr, terminalSeen, events } = await runFakeSession({ traceFile, trace: true });
      expect(terminalSeen).toBe(true);
      assertRan({ events, stderr });
      expect(existsSync(traceFile)).toBe(true);
      const content = readFileSync(traceFile, "utf-8");
      // Session-scoped record, not the 30-char startup banner — the banner
      // alone satisfies the old assertions with no session at all.
      expect(content).toContain("fired sid=");
      expect(content.length).toBeGreaterThan(20);
    } finally {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {}
    }
  }, 30_000);
});
