/**
 * #641 R3b — team failure details on v14 (#538 / #578).
 *
 * main carries `failureDetails()` (team-orchestrator.ts) and its pin file of
 * the same name. v14 has neither, by name: here `slotError()` builds a richer
 * `ModelError` on the pane path (model, command, reason, detail, screenSnippet,
 * answerSnippet, errorLogPath, workDir — the pane's final screen stands in for
 * main's `stderrSnippet`, since a pane child has no captured stderr). That
 * half is pinned where its harness lives (team-orchestrator.test.ts, D19).
 *
 * What v14 did NOT carry is #578: `buildTeamStatus` — the grid path, a second
 * ModelStatus producer — filed a FAILED pane with state and exit code only, so
 * the result card read `reason=unknown` and blamed an "orchestrator bug".
 *
 * The report opens with a JSON dump, so whole-report assertions are vacuous:
 * every pin here is scoped to the `failures:` block.
 */
import { describe, expect, it } from "bun:test";
import { formatTeamResult } from "./mcp-server.js";
import { type PaneResult, buildTeamStatus } from "./team-grid.js";
import type { ModelStatus, TeamManifest } from "./team-orchestrator.js";

const MANIFEST: TeamManifest = {
  created: "2026-11-30T00:00:00.000Z",
  models: {
    "11111111": { model: "fake-a", assignedAt: "2026-11-30T00:00:00.000Z" },
    "22222222": { model: "fake-b", assignedAt: "2026-11-30T00:00:00.000Z" },
  },
  shuffleOrder: ["11111111", "22222222"],
};
const STARTED = "2026-11-30T00:00:01.000Z";

function pane(
  over: Partial<PaneResult> & Pick<PaneResult, "pane" | "state" | "exitCode" | "dead">
): PaneResult {
  return over;
}

/** The `failures:` block of the card, up to the `actions:` line. */
function failuresBlock(card: string): string {
  const from = card.indexOf("failures:");
  if (from < 0) return "";
  const to = card.indexOf("actions:", from);
  return card.slice(from, to < 0 ? undefined : to);
}

function slot(over: Partial<ModelStatus>): ModelStatus {
  return {
    state: "FAILED",
    exitCode: 1,
    startedAt: STARTED,
    completedAt: STARTED,
    outputSize: 0,
    ...over,
  };
}

describe("#578 buildTeamStatus (grid path) carries the failure record", () => {
  it("gives a FAILED pane the five fields, and says the evidence was not captured", () => {
    const status = buildTeamStatus(MANIFEST, STARTED, [
      pane({ pane: 0, state: "failed", exitCode: 37, dead: true }),
    ]);
    const m = status.models["11111111"];
    expect(m.state).toBe("FAILED");
    expect(m.exitCode).toBe(37);
    expect(m.error).toBeDefined();
    expect(m.error?.model).toBe("fake-a");
    expect(m.error?.command).toBe("team run (grid, pane 0)");
    expect(m.error?.reason).toBe("child_exited");
    expect(m.error?.detail).toMatch(/not captured in grid mode/);
    // magmux gives no log path: an invented one would send a reader after a
    // file that does not exist.
    expect(m.error?.errorLogPath).toBe("");
    expect(m.error?.workDir).toBe("");
  });

  it("prefers the model magmux reports over the manifest's", () => {
    const status = buildTeamStatus(MANIFEST, STARTED, [
      pane({ pane: 0, state: "failed", exitCode: 1, dead: true, model: "fake-a@openrouter" }),
    ]);
    expect(status.models["11111111"].error?.model).toBe("fake-a@openrouter");
  });

  it("leaves a COMPLETED pane with no error record", () => {
    const status = buildTeamStatus(MANIFEST, STARTED, [
      pane({ pane: 0, state: "completed", exitCode: 0, dead: false, response: "ok" }),
    ]);
    expect(status.models["11111111"].state).toBe("COMPLETED");
    expect(status.models["11111111"].error).toBeUndefined();
  });

  it("leaves a pane magmux never reported as TIMEOUT with no invented error", () => {
    const status = buildTeamStatus(MANIFEST, STARTED, [
      pane({ pane: 0, state: "completed", exitCode: 0, dead: false }),
    ]);
    expect(status.models["22222222"].state).toBe("TIMEOUT");
    expect(status.models["22222222"].error).toBeUndefined();
  });
});

describe("#578 formatTeamResult renders the grid failure honestly", () => {
  it("renders reason and the not-captured line for a grid FAILED pane, and never blames a bug", () => {
    const status = buildTeamStatus(MANIFEST, STARTED, [
      pane({ pane: 0, state: "failed", exitCode: 37, dead: true }),
      pane({ pane: 1, state: "completed", exitCode: 0, dead: false, response: "ok" }),
    ]);
    const block = failuresBlock(formatTeamResult(status, "/tmp/session"));
    expect(block).toContain("11111111  FAILED  reason=child_exited");
    expect(block).toContain("what: not captured in grid mode");
    expect(block).toContain("evidence: NONE CAPTURED — no error log was written for this slot");
    expect(block).not.toContain("orchestrator bug");
    expect(block).not.toContain("reason=unknown");
  });

  it("still names an orchestrator bug when a failed slot carries no error record at all", () => {
    // That shape is the bug: a producer filed a non-COMPLETED slot without a record.
    const status = { startedAt: STARTED, models: { "11111111": slot({ error: undefined }) } };
    const block = failuresBlock(formatTeamResult(status, "/tmp/session"));
    expect(block).toContain("reason=unknown");
    expect(block).toContain("evidence: NONE CAPTURED — orchestrator bug, report via report_error");
  });

  it("prints the evidence path when one was written", () => {
    const status = {
      startedAt: STARTED,
      models: {
        "11111111": slot({
          error: {
            model: "fake-a",
            command: "claudish",
            reason: "blocked",
            detail: "Pick a fruit.",
            errorLogPath: "/tmp/session/errors/11111111.log",
            workDir: "/tmp/session",
          },
        }),
      },
    };
    const block = failuresBlock(formatTeamResult(status, "/tmp/session"));
    expect(block).toContain("question: Pick a fruit.");
    expect(block).toContain("evidence: /tmp/session/errors/11111111.log");
    expect(block).not.toContain("NONE CAPTURED");
  });

  it("renders no failure block when every slot completed", () => {
    const status = {
      startedAt: STARTED,
      models: { "11111111": slot({ state: "COMPLETED", exitCode: 0, outputSize: 12 }) },
    };
    expect(formatTeamResult(status, "/tmp/session")).not.toContain("failures:");
  });
});
