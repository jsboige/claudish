/**
 * #1263 — the container healthcheck must answer LIVENESS.
 *
 * THE INCIDENT THIS PINS
 * ----------------------
 * 2026-11-29 03:27:54Z (ai-01's seat): `/health` answered **503
 * `{"status":"stalled"}`** (a stream in flight with no progress for
 * `CLAUDISH_STALL_THRESHOLD_MS`), the compose healthcheck
 * `wget -qO- …/health` failed on that status, the container went `unhealthy`,
 * and a host-side autoheal container restarted it **without a drain**: 6
 * streams cut. The stall verdict is about the WORK; the healthcheck must be
 * about the PROCESS.
 *
 * WHAT IS PINNED HERE
 * -------------------
 *   1. a 503 whose body says `"status":"stalled"` is ALIVE (the AC's case);
 *   2. nothing answering is DEAD;
 *   3. a body that is not the proxy's health document is DEAD;
 *   4. a timeout is DEAD;
 *   5. the compose healthcheck and the Dockerfile HEALTHCHECK both point at
 *      this probe — and the check that says so KILLS the mutant that reverts
 *      them to `wget -qO-`;
 *   6. the command the compose file runs REALLY exits non-zero when nothing
 *      answers (the contract, executed, not only parsed);
 *   7. the probe reads NO env name at all — a CLAUDISH_* knob that compose
 *      never injects can never be turned (#310; the first CI run proved it).
 *
 * The HTTP semantics come from `installStubFetch` — never `Bun.serve` (#604:
 * once a node:http server has lived in the bun test process, every
 * `Bun.serve` created afterwards is unreachable).
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import { hangUntilAborted, installStubFetch } from "../../test-support/stub-fetch";
import {
  DEFAULT_HEALTH_URL,
  classifyHealthBody,
  probeLiveness,
  resolveHealthUrl,
} from "./healthcheck-liveness";

const REPO_ROOT = resolve(import.meta.dir, "..", "..", "..", "..", "..");
const COMPOSE_FILE = join(REPO_ROOT, "docker-compose.yml");
const DOCKERFILE = join(REPO_ROOT, "Dockerfile");
const PROBE_REL = "packages/cli/src/fork/server/healthcheck-liveness.ts";
const PROBE_ABS = join(
  REPO_ROOT,
  "packages",
  "cli",
  "src",
  "fork",
  "server",
  "healthcheck-liveness.ts"
);

/** The body the proxy answers with while a stream is stalled (#1263, measured). */
const STALLED_BODY = JSON.stringify({
  status: "stalled",
  activeStreams: 6,
  pendingRequests: 0,
  revision: "15752de3d5aead4bc86e1ade7ea201839cb0b65e",
});

/**
 * The compliance rule, kept as a FUNCTION so the mutant can be run through
 * it: a detector that can only be applied to the real files cannot prove it
 * would have killed the mutant.
 */
function healthcheckCompliance(test: string[] | null): { ok: boolean; reasons: string[] } {
  const reasons: string[] = [];
  if (!test || test.length === 0) {
    return { ok: false, reasons: ["no healthcheck test found"] };
  }
  const rendered = test.join(" ");
  if (test.some((t) => t.includes("wget") || t.includes("curl"))) {
    reasons.push(
      `the healthcheck uses a status-code-only client (${rendered}): it fails on a 503 "stalled" answer, which is a verdict about the work, not about the process`
    );
  }
  if (!test.some((t) => t.includes("healthcheck-liveness"))) {
    reasons.push(`the healthcheck does not run the liveness probe (${rendered})`);
  }
  return { ok: reasons.length === 0, reasons };
}

/** Extract the `healthcheck.test` argv array from a compose file text. */
function extractHealthcheckTest(text: string): string[] | null {
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    if (!/^\s*healthcheck:\s*$/.test(lines[i])) continue;
    // The `test:` line may sit under any number of comment lines; a KEY at
    // ≤4 spaces of indent ends the block (service keys are at 2, the
    // healthcheck keys at 4, their content at 6).
    for (let j = i + 1; j < Math.min(i + 40, lines.length); j++) {
      const m = lines[j].match(/^\s*test:\s*\[(.*)\]\s*$/);
      if (m) {
        return m[1]
          .split(",")
          .map((s) => s.trim().replace(/^["']|["']$/g, ""))
          .filter((s) => s !== "");
      }
      if (/^\s{1,4}\S/.test(lines[j])) break; // next key: no test line
    }
  }
  return null;
}

/** The HEALTHCHECK command of a Dockerfile, as one string. */
function extractDockerfileHealthcheck(text: string): string | null {
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    if (!/^\s*HEALTHCHECK\b/.test(lines[i])) continue;
    const parts = [lines[i]];
    while (parts.join(" ").trimEnd().endsWith("\\") && i + 1 < lines.length) {
      parts.push(lines[++i]);
    }
    return parts.join(" ").replace(/\\\r?\n/g, " ");
  }
  return null;
}

async function findFreePort(): Promise<number> {
  return await new Promise<number>((resolvePort, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr !== null ? addr.port : 0;
      server.close(() => resolvePort(port));
    });
  });
}

describe("#1263 the healthcheck answers liveness, not serving", () => {
  test("a 503 whose body says stalled is ALIVE (the AC's case)", async () => {
    const restore = installStubFetch(
      () =>
        new Response(STALLED_BODY, { status: 503, headers: { "content-type": "application/json" } })
    );
    try {
      expect(await probeLiveness({ url: "http://127.0.0.1:3000/health" })).toBe("alive");
    } finally {
      restore();
    }
  });

  test("a 200 with the same body is alive too — the verdict inside never decides", async () => {
    const restore = installStubFetch(() => new Response(STALLED_BODY, { status: 200 }));
    try {
      expect(await probeLiveness({ url: "http://127.0.0.1:3000/health" })).toBe("alive");
    } finally {
      restore();
    }
  });

  test("nothing answering is DEAD (connection refused)", async () => {
    const restore = installStubFetch(() => {
      throw new Error("connect ECONNREFUSED 127.0.0.1:3000");
    });
    try {
      expect(await probeLiveness({ url: "http://127.0.0.1:3000/health" })).toBe("dead");
    } finally {
      restore();
    }
  });

  test("a body that is not the proxy's health document is DEAD", async () => {
    const restore = installStubFetch(
      () => new Response("<html>not the proxy</html>", { status: 200 })
    );
    try {
      expect(await probeLiveness({ url: "http://127.0.0.1:3000/health" })).toBe("dead");
    } finally {
      restore();
    }
  });

  test("no answer within the deadline is DEAD", async () => {
    const restore = installStubFetch((req) => hangUntilAborted(req));
    try {
      expect(await probeLiveness({ url: "http://127.0.0.1:3000/health", timeoutMs: 60 })).toBe(
        "dead"
      );
    } finally {
      restore();
    }
  });

  test("classifyHealthBody pins the body shapes", () => {
    expect(classifyHealthBody(STALLED_BODY)).toBe("alive");
    expect(classifyHealthBody('{"status":"stalled"}')).toBe("alive");
    expect(classifyHealthBody("{}")).toBe("alive");
    expect(classifyHealthBody("")).toBe("dead");
    expect(classifyHealthBody("   ")).toBe("dead");
    expect(classifyHealthBody("[]")).toBe("dead");
    expect(classifyHealthBody("null")).toBe("dead");
    expect(classifyHealthBody("not json")).toBe("dead");
  });

  test("the URL comes from argv, else the default", () => {
    expect(resolveHealthUrl(["bun", "x.ts", "http://127.0.0.1:9999/health"])).toBe(
      "http://127.0.0.1:9999/health"
    );
    expect(resolveHealthUrl(["bun", "x.ts"])).toBe(DEFAULT_HEALTH_URL);
  });

  test("NO env knob: the probe reads no env name at all (#310 — a CLAUDISH_* name compose never injects can never be turned)", () => {
    // Caught by the compose env coverage pin on PR #1267's first CI run: the
    // probe read CLAUDISH_HEALTHCHECK_URL, which docker-compose.yml does not
    // inject — so it never reaches a container and the knob was inert. The
    // guard is the absence itself: if a future need appears, the name goes to
    // compose's environment: (or EXEMPT with a reason) in the same change.
    const source = readFileSync(PROBE_ABS, "utf-8");
    expect(source).not.toMatch(/process\.env\./);
  });
});

describe("#1263 the compose healthcheck and the Dockerfile point at the probe", () => {
  const composeText = readFileSync(COMPOSE_FILE, "utf-8");
  const dockerfileText = readFileSync(DOCKERFILE, "utf-8");

  test("the compose healthcheck test is the liveness probe", () => {
    const test = extractHealthcheckTest(composeText);
    expect(test).not.toBeNull();
    const verdict = healthcheckCompliance(test);
    expect(verdict.reasons).toEqual([]);
    expect(verdict.ok).toBe(true);
    expect(test).toContain(PROBE_REL);
  });

  test("the Dockerfile HEALTHCHECK is the liveness probe", () => {
    const cmd = extractDockerfileHealthcheck(dockerfileText);
    expect(cmd).not.toBeNull();
    expect(cmd).toContain(PROBE_REL);
    expect(cmd).not.toContain("wget");
  });

  test("MUTANT (revert to wget -qO-): the check kills it", () => {
    // The reverted form, verbatim from the pre-#1263 compose file.
    const mutant = composeText.replace(
      /test:\s*\["CMD",\s*"bun",\s*"run",\s*"[^"]*healthcheck-liveness[^"]*"\][^\n]*/,
      'test: ["CMD", "wget", "-qO-", "http://0.0.0.0:3000/health"]'
    );
    expect(mutant).not.toBe(composeText); // the mutation actually applied
    const verdict = healthcheckCompliance(extractHealthcheckTest(mutant));
    expect(verdict.ok).toBe(false);
    expect(verdict.reasons.join(" ")).toContain("wget");
  });

  test("MUTANT (a bare status-code call): the check kills it too", () => {
    expect(healthcheckCompliance(["CMD", "curl", "-f", "http://0.0.0.0:3000/health"]).ok).toBe(
      false
    );
    expect(healthcheckCompliance(["CMD", "bun", "run", PROBE_REL]).ok).toBe(true);
    expect(healthcheckCompliance(null).ok).toBe(false);
  });

  test("the command the compose file runs exits non-zero when nothing answers", async () => {
    const port = await findFreePort();
    const url = `http://127.0.0.1:${port}/health`;
    const proc = Bun.spawnSync(["bun", "run", PROBE_ABS, url], { cwd: REPO_ROOT });
    expect(proc.exitCode).toBe(1);
    expect(new TextDecoder().decode(proc.stdout)).toContain("dead");
  });
});
