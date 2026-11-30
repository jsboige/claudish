/**
 * #641 R1 — the first-useful-event watchdog (#108) WIRING pin.
 *
 * Why this file exists. The watchdog is a PAIR: a PRODUCER (the wrap
 * `withFirstUsefulEventWatchdog(response, …)` applied to the upstream stream)
 * and a CONSUMER (the parser reading `firstEventExpiryMs(response)` to learn
 * that the window expired). The module that implements both was always on
 * `replatform/v14`; the WRAPPING was not.
 *
 * Measured 2026-11-30 on this base (`git grep` counts of the call in
 * `packages/cli/src`):
 *   - merge base `686691c8`  : 2  (wrapped)
 *   - `origin/main`          : 2  (wrapped)
 *   - `origin/replatform/v14`: 0  (NOT wrapped) — and 0 in every v14
 *     first-parent commit back to 2026-10-26, so it was never carried there;
 *   - the four main-forward syncs (`85163995`, `febc9f90`, `88499b3b`,
 *     `12c46ae3` = PR #1104) each resolved `composed-handler.ts` as OURS,
 *     which dropped the wrap silently — never as a feature decision, never
 *     in a conflict table (PR #1104's published body tabulates 4 files and
 *     never mentions it).
 *
 * The result was a tree whose PARSER half had landed (main's #1098 hunk in
 * `anthropic-sse.ts` reads `firstEventExpiryMs(response)`) while nothing
 * produced the value — a consumer with no producer — and a client-facing
 * regression: an upstream admitted with 200 and then mute (pings only) hung
 * instead of being confined, which is exactly the 14/09 deepseek-flash
 * incident the watchdog exists for.
 *
 * Why the audit did not catch it: `docs/reference/v14-never-hang-audit.md`
 * certifies the MODULE ("first-event-watchdog.ts emits terminal on timeout")
 * — never the CALL. A module that can confine, on a base where nothing calls
 * it, is a false green. Hence TWO pins here:
 *
 *   A. STRUCTURAL — the producer call site exists in
 *      `handlers/composed-handler.ts` (code, not prose) AND the consumer call
 *      site exists in `handlers/shared/stream-parsers/anthropic-sse.ts`.
 *      Deleting either turns this red in milliseconds, with a message that
 *      names the missing half.
 *   B. BEHAVIOURAL — end to end through `ComposedHandler.handle()`: an
 *      upstream that answers 200 and then emits ONLY ping frames, with a
 *      short watchdog window, must produce a TERMINATED client turn wearing
 *      the confinement label. Without the wrap this test hangs (bounded here
 *      by an explicit race, so it fails crisply instead of timing out).
 *
 * Positive controls on the detector itself: a synthetic file that carries the
 * call is flagged, a synthetic file that only MENTIONS it (in a comment) is
 * not — so a blind detector cannot certify a broken scan.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Hono } from "hono";
import { AnthropicAPIFormat } from "../adapters/anthropic-api-format.js";
import type { ProviderTransport } from "../providers/transport/types.js";
import { ComposedHandler } from "./composed-handler.js";

const SRC_ROOT = join(import.meta.dir);
const HANDLER_FILE = join(SRC_ROOT, "composed-handler.ts");
const PARSER_FILE = join(SRC_ROOT, "shared", "stream-parsers", "anthropic-sse.ts");

/**
 * Comments and string-literal contents blanked (same length, so line numbers
 * stay meaningful). A mention in prose is not a call site — only code is.
 * Same state machine as `prod-no-controller-error.test.ts`.
 */
function stripCommentsAndStrings(src: string): string {
  const out: string[] = [];
  type State = "code" | "line" | "block" | "squote" | "dquote" | "tpl";
  let state: State = "code";
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    const next = src[i + 1] ?? "";
    if (state === "code") {
      if (ch === "/" && next === "/") {
        state = "line";
        out.push("  ");
        i++;
        continue;
      }
      if (ch === "/" && next === "*") {
        state = "block";
        out.push("  ");
        i++;
        continue;
      }
      if (ch === "'") {
        state = "squote";
        out.push(" ");
        continue;
      }
      if (ch === '"') {
        state = "dquote";
        out.push(" ");
        continue;
      }
      if (ch === "`") {
        state = "tpl";
        out.push(" ");
        continue;
      }
      out.push(ch);
      continue;
    }
    if (state === "line") {
      if (ch === "\n") {
        state = "code";
        out.push("\n");
      } else out.push(" ");
      continue;
    }
    if (state === "block") {
      if (ch === "*" && next === "/") {
        state = "code";
        out.push("  ");
        i++;
      } else out.push(ch === "\n" ? "\n" : " ");
      continue;
    }
    if (ch === "\\") {
      out.push("  ");
      i++;
      continue;
    }
    if (
      (state === "squote" && ch === "'") ||
      (state === "dquote" && ch === '"') ||
      (state === "tpl" && ch === "`")
    ) {
      state = "code";
      out.push(" ");
      continue;
    }
    out.push(ch === "\n" ? "\n" : " ");
  }
  return out.join("");
}

/** Line numbers of the call sites of `name` in a source file. */
function findCallSites(file: string, name: string): number[] {
  const stripped = stripCommentsAndStrings(readFileSync(file, "utf-8"));
  const hits: number[] = [];
  stripped.split("\n").forEach((line, idx) => {
    if (new RegExp(`${name}\\s*\\(`).test(line)) hits.push(idx + 1);
  });
  return hits;
}

/** Same detector, over an in-memory source (for the positive controls). */
function findCallSitesIn(src: string, name: string): number[] {
  const stripped = stripCommentsAndStrings(src);
  const hits: number[] = [];
  stripped.split("\n").forEach((line, idx) => {
    if (new RegExp(`${name}\\s*\\(`).test(line)) hits.push(idx + 1);
  });
  return hits;
}

describe("#641 R1 — first-event watchdog: the wiring (A), structurally", () => {
  test("positive control: the detector sees a real call and ignores a mention", () => {
    const withCall = [
      "// withFirstUsefulEventWatchdog(response, label) in a comment is not a hit",
      'const s = "withFirstUsefulEventWatchdog( in a string is not a hit either";',
      "const wrapped = withFirstUsefulEventWatchdog(response, label);",
    ].join("\n");
    expect(findCallSitesIn(withCall, "withFirstUsefulEventWatchdog")).toEqual([3]);
  });

  test("the PRODUCER call site exists in composed-handler.ts", () => {
    const hits = findCallSites(HANDLER_FILE, "withFirstUsefulEventWatchdog");
    expect(
      hits.length > 0
        ? `wrapped at line(s) ${hits.join(", ")}`
        : "composed-handler.ts never CALLS withFirstUsefulEventWatchdog — the " +
            "#108 confinement is not wired on this base (measured 2026-11-30: " +
            "origin/replatform/v14 carried 0 call sites across its whole " +
            "first-parent lineage, and each main-forward sync resolved this " +
            "file as OURS, dropping it silently)"
    ).toContain("wrapped at line(s)");
  });

  test("the CONSUMER call site exists in the anthropic-sse parser", () => {
    const hits = findCallSites(PARSER_FILE, "firstEventExpiryMs");
    expect(
      hits.length > 0
        ? `read at line(s) ${hits.join(", ")}`
        : "anthropic-sse.ts never READS firstEventExpiryMs — the parser half " +
            "of the watchdog pair is missing"
    ).toContain("read at line(s)");
  });
});

// ---------------------------------------------------------------------------
// B. Behavioural pin — end to end through ComposedHandler.handle().
// ---------------------------------------------------------------------------

const MODEL = "MiniMax-M3";

function makeTransport(): ProviderTransport {
  return {
    name: "test-watchdog",
    displayName: "Test Watchdog",
    streamFormat: "anthropic-sse",
    overrideStreamFormat: () => "anthropic-sse" as any,
    getEndpoint: () => "http://upstream.test/anthropic/v1/messages",
    getHeaders: () => ({}),
  } as unknown as ProviderTransport;
}

/** An upstream admitted with 200 that then says NOTHING useful: ping frames
 *  only, and it never closes. This is the shape the watchdog exists for
 *  (the 14/09 deepseek-flash scheduler outage). */
function upstreamPingsOnly(): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const enc = new TextEncoder();
      controller.enqueue(enc.encode(`event: ping\ndata: ${JSON.stringify({ type: "ping" })}\n\n`));
      // Never closed: the stream stays open until the watchdog cancels it.
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

async function runPingsOnly(): Promise<string> {
  const handler = new ComposedHandler(makeTransport(), MODEL, MODEL, 8472, {
    adapter: new AnthropicAPIFormat(MODEL),
  });
  const payload: any = {
    model: MODEL,
    max_tokens: 1024,
    stream: true,
    messages: [{ role: "user", content: "hello" }],
  };
  const app = new Hono();
  app.post("/v1/messages", async (c: any) => handler.handle(c, payload));
  const original = (globalThis as any).fetch;
  (globalThis as any).fetch = async () => upstreamPingsOnly();
  try {
    const res = await app.request("/v1/messages", {
      method: "POST",
      body: JSON.stringify(payload),
      headers: { "content-type": "application/json" },
    });
    return await res.text();
  } finally {
    (globalThis as any).fetch = original;
  }
}

describe("#641 R1 — first-event watchdog: the wiring (B), behaviourally", () => {
  const saved = process.env.CLAUDISH_FIRST_EVENT_TIMEOUT_MS;
  afterEach(() => {
    if (saved === undefined) delete process.env.CLAUDISH_FIRST_EVENT_TIMEOUT_MS;
    else process.env.CLAUDISH_FIRST_EVENT_TIMEOUT_MS = saved;
  });

  test("a mute-but-200 upstream is confined and the client turn TERMINATES", async () => {
    // A short window so the test does not wait the production 300s default.
    process.env.CLAUDISH_FIRST_EVENT_TIMEOUT_MS = "300";

    // Without the wrap the upstream is never cancelled and the client turn
    // never ends: bound the wait so the failure is a crisp assertion, not a
    // suite timeout with no diagnosis.
    const body = await Promise.race([
      runPingsOnly(),
      new Promise<string>((resolve) =>
        setTimeout(
          () =>
            resolve(
              "__NEVER_TERMINATED__ the client turn did not end — the watchdog " +
                "never cancelled the mute upstream (the #108 confinement is " +
                "not wired on this base)"
            ),
          8000
        )
      ),
    ]);

    expect(body).not.toContain("__NEVER_TERMINATED__");
    // The confinement label: the upstream was cancelled after the window, and
    // the parser finalizes the abandoned stream with a readable reason.
    expect(body).toContain("Upstream confined");
    expect(body).toContain("no first useful event within");
    // Never-hang: the turn ends with a terminal event, not a truncated body.
    expect(body).toContain("message_stop");
  }, 20000);
});
