/**
 * #445 — byte budgets for the harness files an agent loads on every turn.
 *
 * Input tokens are re-read from cache on every turn, so a file that is always
 * loaded is paid (size × turns). On PAYG lanes (DeepSeek) that input dominates
 * the bill. Slimming passes do not hold on their own: `CLAUDE.md` went
 * 27 KB → 116 KB → 82 KB → 94 KB between 23/08 and 11/10 because every PR
 * appends its gotcha to the file that is always loaded. A budget nobody checks
 * is a wish; this test is the check.
 *
 * Rule of the budget: the always-loaded file holds DECISIONS (what an agent
 * must know before acting). Measurements, incident narratives and history go
 * to a non-loaded reference file, with a one-line pointer left behind.
 *
 * Adding a row: the path is repo-relative, the budget is in BYTES (UTF-8 —
 * accented French costs more than its character count), `detail` names
 * where overflow goes, because that is what the failure message tells the
 * author to do, and `loaded` says when the file is paid for. A file that
 * loads on demand (a path-scoped rule) is still budgeted: it is paid on
 * every turn of the sessions that open a matching file.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
  CLAUDE_MD_BUDGET_BYTES,
  claudeMdBudgetMessage,
  measureBudgetedBytes,
  withinClaudeMdBudget,
} from "./claude-md-budget";

const REPO_ROOT = resolve(import.meta.dir, "..", "..", "..", "..");

interface Budget {
  path: string;
  maxBytes: number;
  /** When the file is paid for — the failure message must say it right. */
  loaded: string;
  detail: string;
}

const BUDGETS: Budget[] = [
  {
    // Read once per coordinator cycle and kept in context for every turn of it.
    // 52 746 B before #445 (A3); the verbatim original lives in reference.md.
    path: ".claude/skills/claudish-coordinate/SKILL.md",
    maxBytes: 16 * 1024,
    loaded: "on every turn of a coordinator cycle",
    detail: ".claude/skills/claudish-coordinate/reference.md (section of the same name)",
  },
  {
    // Injected into every /worker cycle on the four worker seats. 13 975 B
    // before #445 (A4); the verbatim original lives in reference.md.
    // 6.5 KiB: raised from 6 KiB by the #445 lead after the CR #447 corrections
    // (total kind→tag partition) did not fit in 6144 B — see c.6123115622.
    path: ".claude/skills/worker/SKILL.md",
    maxBytes: 6.5 * 1024,
    loaded: "on every turn of a /worker cycle",
    detail: ".claude/skills/worker/reference.md (section of the same name)",
  },
  {
    // Loaded on every turn of a /handover cycle (the closing task and the
    // resuming one) on the lane seats and on the maintainer's machine.
    // 4 323 B at creation; the narrative lives in docs/reference/handover.md.
    path: ".claude/skills/handover/SKILL.md",
    maxBytes: 4.5 * 1024,
    loaded: "on every turn of a /handover cycle",
    detail: "docs/reference/handover.md (section of the same name)",
  },
  {
    // Loaded on every turn by every agent working in this repo — the decision
    // layer itself. 94 365 B before #445 (A1), 36 648 B before #1317; each moved
    // narrative lives in a docs/reference/<theme>.md file named by the pointer
    // table at its top, and four code-only sections in the path-scoped rule below.
    path: "CLAUDE.md",
    maxBytes: CLAUDE_MD_BUDGET_BYTES,
    loaded: "on every turn",
    detail: "docs/reference/<theme>.md (see the pointer table at the top of CLAUDE.md)",
  },
  {
    // #1317: the four sections CLAUDE.md delegates, moved verbatim (5 937 B of
    // it). Loaded on demand, by path: only a session that reads or edits a file
    // under packages/cli/src pays for it. 8 KiB leaves it room to grow without
    // letting it become a second always-loaded file by accident.
    path: ".claude/rules/proxy-internals.md",
    maxBytes: 8 * 1024,
    loaded: "on demand, when a file under packages/cli/src is read or edited",
    detail: "docs/reference/<theme>.md (see the pointer table at the top of CLAUDE.md)",
  },
];

/** The failure text for every budgeted file but CLAUDE.md, which owns its own. */
function overBudgetMessage(b: Budget, size: number): string {
  return (
    `${b.path} is ${size} B, over its ${b.maxBytes} B budget (+${size - b.maxBytes}). ` +
    `It is loaded ${b.loaded}: move the measurements / incident narrative / history into ` +
    `${b.detail} and leave a one-line pointer. Raising the budget is a #445 decision, not a fix.`
  );
}

describe("harness byte budgets (#445)", () => {
  test("positive control: every budgeted file exists and is non-empty", () => {
    // A renamed or deleted file would otherwise pass the size check vacuously.
    for (const b of BUDGETS) {
      const full = join(REPO_ROOT, b.path);
      expect(existsSync(full), `${b.path} is budgeted but does not exist — update BUDGETS`).toBe(
        true
      );
      expect(statSync(full).size).toBeGreaterThan(0);
    }
  });

  for (const b of BUDGETS) {
    test(`${b.path} ≤ ${b.maxBytes} bytes`, () => {
      // Measured as committed (LF), not as checked out: under core.autocrlf=true a
      // Windows working copy carries one extra byte per line, which would make the
      // verdict depend on the machine running the suite.
      const raw = readFileSync(join(REPO_ROOT, b.path), "utf-8");
      const size = Buffer.byteLength(raw.replace(/\r\n/g, "\n"), "utf-8");
      expect(
        size,
        b.path === "CLAUDE.md"
          ? claudeMdBudgetMessage(size, b.maxBytes)
          : overBudgetMessage(b, size)
      ).toBeLessThanOrEqual(b.maxBytes);
    });

    test(`${b.path}: every reference pointer resolves`, () => {
      // A slimmed file is only lossless while the place it points to exists.
      // Skills point at a sibling reference.md; CLAUDE.md points at
      // docs/reference/<theme>.md files relative to the repo root.
      const full = join(REPO_ROOT, b.path);
      const text = readFileSync(full, "utf-8");
      // The sibling-reference.md guard is the A3 skill structure; scoping it to
      // SKILL.md avoids a false positive on CLAUDE.md, whose "reference.md"
      // substring only ever occurs inside "settings-reference.md".
      if (b.path.includes("SKILL.md") && text.includes("reference.md")) {
        expect(
          existsSync(join(dirname(full), "reference.md")),
          `${b.path} points to reference.md, which is missing`
        ).toBe(true);
      }
      // CR #449 (non-blocking): CLAUDE.md also points at docs/settings-reference.md,
      // docs/three-layer-architecture.md and docs/deployment/*.md — match any
      // docs/ path, the existence check is the same and the cost is nil.
      const refs = text.match(/docs\/[A-Za-z0-9/._-]+\.md/g) ?? [];
      for (const r of refs) {
        expect(existsSync(join(REPO_ROOT, r)), `${b.path} points to ${r}, which is missing`).toBe(
          true
        );
      }
      // #1317: a delegated rule is a pointer too — named, it must exist.
      const ruleRefs = text.match(/\.claude\/rules\/[A-Za-z0-9._-]+\.md/g) ?? [];
      for (const r of ruleRefs) {
        expect(existsSync(join(REPO_ROOT, r)), `${b.path} points to ${r}, which is missing`).toBe(
          true
        );
      }
    });
  }
});

describe("CLAUDE.md budget boundary (#445 A2)", () => {
  // A budget nobody checks is a wish; a budget nobody can trip is decoration.
  // These pins make the gate falsifiable: raise CLAUDE_MD_BUDGET_BYTES by one
  // byte and the first test below goes red.

  test("the budget is 32 768 B", () => {
    expect(CLAUDE_MD_BUDGET_BYTES).toBe(32 * 1024);
  });

  test("one byte over the budget is refused, exactly at the budget is accepted", () => {
    expect(withinClaudeMdBudget(CLAUDE_MD_BUDGET_BYTES)).toBe(true);
    expect(withinClaudeMdBudget(CLAUDE_MD_BUDGET_BYTES + 1)).toBe(false);
  });

  test("the size measured is line-ending independent", () => {
    // core.autocrlf=true would otherwise make the verdict depend on the seat.
    const LF = String.fromCharCode(10);
    const CR = String.fromCharCode(13);
    const lf = `a${LF}b${LF}`;
    const crlf = `a${CR}${LF}b${CR}${LF}`;
    expect(measureBudgetedBytes(crlf)).toBe(measureBudgetedBytes(lf));
  });

  test("the failure message says where the detail goes", () => {
    const msg = claudeMdBudgetMessage(CLAUDE_MD_BUDGET_BYTES + 1);
    expect(msg).toContain("docs/reference/<theme>.md");
    expect(msg).toContain("one-line pointer");
  });
});

describe("the path-scoped rule CLAUDE.md delegates to (#1317)", () => {
  const RULE_REL = ".claude/rules/proxy-internals.md";
  const DELEGATED = [
    "## Adapter Pipeline (v5.14.0+)",
    "## Web Search Interception (v7.1+)",
    "## OpenAI-Compatible Ingress (v7.2+)",
    "## Channel Mode (MCP, v6.4.0+)",
  ];
  const read = (rel: string) => readFileSync(join(REPO_ROOT, rel), "utf-8").replace(/\r\n/g, "\n");

  test("the rule is budgeted, so its own growth has a gate", () => {
    // Remove its row from BUDGETS and the size and pointer checks pass vacuously.
    expect(BUDGETS.map((b) => b.path)).toContain(RULE_REL);
  });

  test("the rule keeps a `paths:` frontmatter naming packages/cli/src", () => {
    // By Claude Code's documentation a rule without a parsable `paths:` block
    // is loaded on every turn like CLAUDE.md: the saving is void and no size
    // goes red. This pins the SHAPE of the block as text. The client's
    // behaviour is not tested here: on one seat (po-2024, 02/12) a rule created
    // mid-session was delivered at the first matching access AFTER a context
    // compaction, not on the 8 matching edits that came before it.
    const text = read(RULE_REL);
    expect(text.startsWith("---\npaths:\n")).toBe(true);
    const end = text.indexOf("\n---\n", 4);
    expect(end, "the frontmatter is closed").toBeGreaterThan(0);
    const patterns = text
      .slice(4, end)
      .split("\n")
      .filter((line) => line.trim().startsWith("- "))
      .map((line) => line.trim().slice(2).replace(/^"|"$/g, ""));
    expect(patterns).toContain("**/packages/cli/src/**");
    // One glob, any depth (review c.7341827116): the coordinator reviews on a
    // merged-tree worktree under `.tmp/<cycle>/<name>/`, and agent worktrees
    // sit under `.claude/worktrees/<id>/`. The two globs this replaces left
    // the `.tmp/` ones out. Bun's glob is a proxy here, not the client's
    // matcher: the client's loading is still not tested (see above).
    const globs = patterns.map((p) => new Bun.Glob(p));
    const covered = (path: string) => globs.some((g) => g.match(path));
    for (const path of [
      "packages/cli/src/proxy-server.ts",
      ".claude/worktrees/agent-x/packages/cli/src/proxy-server.ts",
      ".tmp/c0950/rv1356m/packages/cli/src/proxy-server.ts",
    ])
      expect(covered(path), path).toBe(true);
    expect(covered("docs/reference/relay-internals.md")).toBe(false);
  });

  test("each delegated section lives in the rule once and no longer in CLAUDE.md", () => {
    const rule = read(RULE_REL);
    const claude = read("CLAUDE.md");
    for (const heading of DELEGATED) {
      expect(rule.split(heading).length - 1, `${heading} in the rule`).toBe(1);
      expect(claude.includes(heading), `${heading} is back in CLAUDE.md`).toBe(false);
    }
  });

  test("CLAUDE.md names the rule", () => {
    // The pointer test above is vacuous on a file that points at nothing.
    expect(read("CLAUDE.md").includes(RULE_REL)).toBe(true);
  });

  test("the rule's over-budget message says it is loaded on demand", () => {
    // "Loaded on every turn" would send the author to slim a file that only
    // sessions under packages/cli/src pay for: the message names the real cost.
    const row = BUDGETS.find((b) => b.path === RULE_REL);
    if (!row) throw new Error("the rule has no budget row");
    const msg = overBudgetMessage(row, 9 * 1024);
    expect(msg).toContain(`${RULE_REL} is 9216 B, over its 8192 B budget (+1024)`);
    expect(msg).toContain(
      "It is loaded on demand, when a file under packages/cli/src is read or edited"
    );
  });
});
