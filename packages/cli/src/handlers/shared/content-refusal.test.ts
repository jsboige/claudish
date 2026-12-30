/**
 * #1828 — unit pins for `classifyContentRefusal`: a provider's
 * content-moderation refusal (measured on the hub, 2026-12-20: HTTP 400, an
 * SSE error frame whose TOP-LEVEL `code` is `DataInspectionFailed`) is a
 * request-only skip, and NOTHING else is.
 *
 * Fixture discipline (DoD 1): every body below is REBUILT from the code token
 * and the provider's own one-line sentence — the two things issue #1828 quotes.
 * No user prompt is copied into this file and none is needed: the classifier
 * reads the CODE, never the text (module rule 3), and the tests that say so
 * would be voided by a fixture that carried a prompt.
 *
 * Route-level behavior (skip-advance, the dwell pin, last step / nominal, the
 * kill switch) is pinned in `proxy-server-content-skip-route.test.ts`; the
 * reader's boundary in `step-skip.test.ts`; the pin's in
 * `fork/failover.test.ts`. This file owns the predicate's boundary.
 */

import { describe, expect, test } from "bun:test";
import { isQuotaExhaustion } from "../../fork/failover.js";
import {
  CONTENT_REFUSAL_CODES,
  classifyContentRefusal,
  contentRefusalNotice,
  contentRefusalSkipDetail,
  contentSkipDisabled,
  logContentRefusal,
  unwrapSseErrorFrame,
} from "./content-refusal.js";
import { stepSkipDisabled } from "./step-skip.js";

const CODE = "DataInspectionFailed";
/** The provider's own sentence (issue #1828) — the thing that must NEVER be
 * echoed into a marker or a turn. */
const SENTENCE = "Input text data may contain inappropriate content.";
const REQUEST_ID = "4f1c9e6a-2b7d-4c3a-9e15-8d0f6a2b3c41";

/** The measured hub body, rebuilt from the code token and the sentence: an
 * SSE error frame — NOT JSON. */
const frame = (code: string = CODE, message: string = SENTENCE): string =>
  `event:error\ndata:${JSON.stringify({ request_id: REQUEST_ID, code, message })}`;

/** The proxy's own non-JSON fallback shape: the frame re-wrapped inside an
 * error envelope's `message`. `flatten` is the same envelope once its
 * newlines became spaces (anthropic-error's shape 2). */
const wrapped = (code: string = CODE, flatten = false): string => {
  const envelope = JSON.stringify({
    type: "error",
    error: { type: "api_error", message: frame(code) },
  });
  return flatten ? envelope.replace(/\\n/g, " ") : envelope;
};

// ── the neighbors — each is another instrument's, and must stay so ────────────
/** #679 — the z.ai plan REQUEST-concurrency refusal (1302): a busy skip. */
const ZAI_1302 = JSON.stringify({
  error: { code: "1302", message: "Rate limit reached for requests" },
});
/** The z.ai 5-hour USAGE wall (1308): isQuotaExhaustion's. */
const ZAI_1308 = JSON.stringify({
  error: {
    code: "1308",
    message: "Usage limit reached for 5 hour. Your limit will reset at 2026-10-25 20:04:03",
  },
});
/** Mistral-style 402 — the quota wall the route tests arm with. */
const QUOTA_402 = JSON.stringify({
  detail: "Check your subscription on https://example.invalid/subscription",
});
/** Anthropic's account-cap wording on a 429 — a quota wall. */
const QUOTA_429 = JSON.stringify({
  type: "error",
  error: {
    type: "insufficient_quota",
    message: "This request would exceed your account's rate limit.",
  },
});
/** #65 — the usage-policy refusal (`invalid_prompt`): its own road (a bounded
 * identical-body retry, then the labeled turn). */
const INVALID_PROMPT = JSON.stringify({
  error: {
    code: "invalid_prompt",
    message: "Your prompt was flagged as potentially violating our usage policy.",
  },
  type: "invalid_request_error",
});
/** vLLM's error shape — a NUMERIC `code` is a status echo, not an identity. */
const VLLM_400 = JSON.stringify({
  object: "error",
  message: SENTENCE,
  type: "BadRequestError",
  param: null,
  code: 400,
});

describe("classifyContentRefusal (#1828) — what matches", () => {
  test("the measured SSE-framed 400 matches, by its code (source: the frame)", () => {
    expect(classifyContentRefusal(400, frame())).toEqual({ code: CODE, source: "sse" });
    // A trailing blank line and CRLF are both legal SSE terminations.
    expect(classifyContentRefusal(400, `${frame()}\n\n`)).toEqual({ code: CODE, source: "sse" });
    expect(classifyContentRefusal(400, frame().replace("\n", "\r\n"))).toEqual({
      code: CODE,
      source: "sse",
    });
  });

  test("a JSON body speaks through its own token — top level, or under `error`", () => {
    expect(classifyContentRefusal(400, JSON.stringify({ code: CODE, message: SENTENCE }))).toEqual({
      code: CODE,
      source: "json",
    });
    expect(
      classifyContentRefusal(400, JSON.stringify({ error: { code: CODE, message: SENTENCE } }))
    ).toEqual({
      code: CODE,
      source: "json",
    });
    expect(
      classifyContentRefusal(400, JSON.stringify({ error: { type: CODE, message: SENTENCE } }))
    ).toEqual({
      code: CODE,
      source: "json",
    });
    expect(classifyContentRefusal(400, JSON.stringify({ type: CODE }))).toEqual({
      code: CODE,
      source: "json",
    });
  });

  test("the frame re-wrapped in an envelope's `message` still matches — the proxy's own non-JSON fallback shape", () => {
    expect(classifyContentRefusal(400, wrapped())).toEqual({ code: CODE, source: "sse" });
    expect(classifyContentRefusal(400, wrapped(CODE, true))).toEqual({ code: CODE, source: "sse" });
  });

  test("where NO structure speaks, the exact literal matches — plain, or JSON-escaped inside a string", () => {
    const prose = `upstream rejected the prompt: {"code":"${CODE}","message":"${SENTENCE}"} (request ${REQUEST_ID})`;
    expect(classifyContentRefusal(400, prose)).toEqual({ code: CODE, source: "literal" });
    const nested = JSON.stringify({ detail: JSON.stringify({ code: CODE, message: SENTENCE }) });
    expect(classifyContentRefusal(400, nested)).toEqual({ code: CODE, source: "literal" });
    // Whitespace around the colon is tolerated; nothing else is.
    expect(classifyContentRefusal(400, `upstream said {"code" :  "${CODE}"} and closed`)).toEqual({
      code: CODE,
      source: "literal",
    });
  });
});

describe("classifyContentRefusal (#1828) — what never matches", () => {
  test("the neighbors: a 1302, a 1308, a 402, a 429 quota wall and a #65 invalid_prompt", () => {
    // Even on the measured status: the CODE is the contract.
    expect(classifyContentRefusal(400, ZAI_1302)).toBeNull();
    expect(classifyContentRefusal(400, ZAI_1308)).toBeNull();
    expect(classifyContentRefusal(400, QUOTA_402)).toBeNull();
    expect(classifyContentRefusal(400, QUOTA_429)).toBeNull();
    expect(classifyContentRefusal(400, INVALID_PROMPT)).toBeNull();
    // On their own statuses too.
    expect(classifyContentRefusal(429, ZAI_1302)).toBeNull();
    expect(classifyContentRefusal(429, ZAI_1308)).toBeNull();
    expect(classifyContentRefusal(402, QUOTA_402)).toBeNull();
    expect(classifyContentRefusal(429, QUOTA_429)).toBeNull();
    // Control — they are still their own instrument's:
    expect(isQuotaExhaustion(402, QUOTA_402)).toBe(true);
    expect(isQuotaExhaustion(429, ZAI_1308)).toBe(true);
  });

  test("the status gate: the measured frame on ANY other status never matches, whatever it says", () => {
    // 402 is listed here (and QUOTA_402 without its code above): the gate is
    // 400-only — a 402 carrying the measured frame is a quota wall, never a refusal.
    for (const status of [200, 201, 401, 402, 403, 404, 422, 429, 500, 502, 503, 529]) {
      expect(classifyContentRefusal(status, frame())).toBeNull();
      expect(classifyContentRefusal(status, wrapped())).toBeNull();
    }
  });

  test("the message alone never matches — the sentence is not the identity", () => {
    expect(classifyContentRefusal(400, SENTENCE)).toBeNull();
    expect(classifyContentRefusal(400, JSON.stringify({ message: SENTENCE }))).toBeNull();
    expect(
      classifyContentRefusal(400, JSON.stringify({ error: { message: SENTENCE } }))
    ).toBeNull();
    // The sentence under another code is another refusal.
    expect(classifyContentRefusal(400, frame("ContentFilter", SENTENCE))).toBeNull();
    expect(classifyContentRefusal(400, frame("", SENTENCE))).toBeNull();
  });

  test("structure wins over wording: a body naming ANOTHER code is trusted, even where its text carries the literal", () => {
    const decoy = JSON.stringify({
      error: {
        code: "InvalidParameter",
        message: `nested ${JSON.stringify({ code: CODE, message: SENTENCE })}`,
      },
    });
    expect(classifyContentRefusal(400, decoy)).toBeNull();
    // …and an SSE frame is structure too: its code decides.
    expect(
      classifyContentRefusal(
        400,
        `event:error\ndata:{"code":"Other","detail":"{\\"code\\":\\"${CODE}\\"}"}`
      )
    ).toBeNull();
  });

  test("a NUMERIC `code` is a status echo, not an identity (vLLM's shape)", () => {
    expect(classifyContentRefusal(400, VLLM_400)).toBeNull();
    expect(
      classifyContentRefusal(400, JSON.stringify({ error: { code: 400, message: CODE } }))
    ).toBeNull();
  });

  test("the literal is exact: a bare token, a longer code, another key, another case", () => {
    expect(classifyContentRefusal(400, CODE)).toBeNull();
    expect(classifyContentRefusal(400, `{"code":"${CODE}Extra"}`)).toBeNull();
    expect(classifyContentRefusal(400, `{"error_code":"${CODE}"}`)).toBeNull();
    expect(classifyContentRefusal(400, `{"Code":"${CODE}"}`)).toBeNull();
  });

  test("the code list is closed on purpose — one measured code", () => {
    expect(CONTENT_REFUSAL_CODES).toEqual(["DataInspectionFailed"]);
    expect(classifyContentRefusal(400, JSON.stringify({ code: "ContentFilter" }))).toBeNull();
    expect(classifyContentRefusal(400, JSON.stringify({ code: "content_filter" }))).toBeNull();
    expect(
      classifyContentRefusal(400, JSON.stringify({ code: "sensitive_content_detected" }))
    ).toBeNull();
  });

  test("never throws on hostile or oversized input", () => {
    expect(classifyContentRefusal(400, "")).toBeNull();
    expect(classifyContentRefusal(400, "\u0000".repeat(4096))).toBeNull();
    expect(classifyContentRefusal(400, "x".repeat(500_000))).toBeNull();
    expect(classifyContentRefusal(400, '{"code":')).toBeNull();
    expect(classifyContentRefusal(Number.NaN, frame())).toBeNull();
    expect(classifyContentRefusal(400, `{"code":"${CODE}"}`.repeat(200_000))).toEqual({
      code: CODE,
      source: "literal",
    });
  });
});

describe("unwrapSseErrorFrame (#1828) — the unwrap keeps the provider `code`", () => {
  test("a single SSE error frame opens into its payload, every field intact", () => {
    expect(unwrapSseErrorFrame(frame())).toEqual({
      request_id: REQUEST_ID,
      code: CODE,
      message: SENTENCE,
    });
    expect(unwrapSseErrorFrame(`${frame()}\n\n`)?.code).toBe(CODE);
    expect(unwrapSseErrorFrame(frame().replace("\n", "\r\n"))?.code).toBe(CODE);
    // Flattened (newlines → spaces): the same frame to a re-parsing consumer.
    expect(unwrapSseErrorFrame(frame().replace("\n", " "))?.code).toBe(CODE);
    // An `id:` / `retry:` sibling is legal SSE and not part of the payload.
    expect(
      unwrapSseErrorFrame(`id: 7\nevent:error\n${`data:${JSON.stringify({ code: CODE })}`}`)?.code
    ).toBe(CODE);
    // v15 port: this base's `sseDataPayload` anchors its guard to the first
    // line (`event` / `data` only), so the sibling lines above are dropped
    // before it is consulted. Pinned in both line endings, and on the frame
    // an envelope flattens.
    expect(
      unwrapSseErrorFrame(
        `retry: 3000\r\nid: 7\r\nevent:error\r\n${`data:${JSON.stringify({ code: CODE })}`}`
      )?.code
    ).toBe(CODE);
    expect(unwrapSseErrorFrame("retry: 3000")).toBeNull(); // a sibling alone is no frame
    expect(unwrapSseErrorFrame(`id: 7\n\n${frame()}\n\n${frame("Other")}`)).toBeNull(); // still TWO
  });

  test("never a guess: no frame, a scalar, a list, broken JSON, or TWO frames", () => {
    expect(unwrapSseErrorFrame("")).toBeNull();
    expect(unwrapSseErrorFrame(SENTENCE)).toBeNull();
    expect(unwrapSseErrorFrame(`{"code":"${CODE}"}`)).toBeNull(); // JSON, not a frame
    expect(unwrapSseErrorFrame("event:error")).toBeNull();
    expect(unwrapSseErrorFrame("event:error\ndata:not json")).toBeNull();
    expect(unwrapSseErrorFrame('data:"a scalar"')).toBeNull();
    expect(unwrapSseErrorFrame("data:[1,2]")).toBeNull();
    // Two frames: which one speaks? Ambiguous — null.
    expect(unwrapSseErrorFrame(`${frame()}\n\n${frame("Other")}`)).toBeNull();
  });
});

describe("the marker and the labeled turn carry the CODE, never the message (#739 b)", () => {
  test("the labeled turn is the code alone, and no wall's wording", () => {
    const notice = contentRefusalNotice(CODE);
    expect(notice).toBe("[Upstream content refusal — DataInspectionFailed]");
    expect(notice).not.toContain("inappropriate");
    expect(notice).not.toContain("Input text");
    for (const status of [200, 400, 403, 429, 500, 503]) {
      expect(isQuotaExhaustion(status, notice)).toBe(false);
    }
    // The raw frame is no wall either — it must not arm anything on its own.
    for (const status of [400, 429]) {
      expect(isQuotaExhaustion(status, frame())).toBe(false);
    }
  });

  test("the countable marker: ONE forced-console line — lane, provider, code, source; no message", () => {
    const lines: string[] = [];
    const realConsoleLog = console.log;
    (console.log as any) = (...args: unknown[]) => {
      lines.push(args.map(String).join(" "));
    };
    try {
      logContentRefusal({
        model: "deepseek-v4.1-flash-1214",
        provider: "qwen-token-plan",
        code: CODE,
        source: "sse",
      });
    } finally {
      console.log = realConsoleLog;
    }
    const marked = lines.filter((l) => l.includes("[ContentRefusal]"));
    expect(marked).toHaveLength(1);
    expect(marked[0]).toContain("model=deepseek-v4.1-flash-1214");
    expect(marked[0]).toContain("provider=qwen-token-plan");
    expect(marked[0]).toContain("code=DataInspectionFailed");
    expect(marked[0]).toContain("source=sse");
    expect(marked[0]).toContain("(#1828)");
    expect(marked[0]).not.toContain("inappropriate");
    expect(marked[0]).not.toContain("Input text");
    expect(marked[0]).not.toBe(contentRefusalNotice(CODE)); // a marker, not the turn
  });

  test("the skip detail is the code — what the loop's SKIP marker prints", () => {
    expect(contentRefusalSkipDetail(CODE)).toBe("code=DataInspectionFailed");
  });
});

describe("contentSkipDisabled — CLAUDISH_FAILOVER_CONTENT_SKIP", () => {
  test("only an explicit 0 disarms (the house convention)", () => {
    expect(contentSkipDisabled({})).toBe(false);
    expect(contentSkipDisabled({ CLAUDISH_FAILOVER_CONTENT_SKIP: "" })).toBe(false);
    expect(contentSkipDisabled({ CLAUDISH_FAILOVER_CONTENT_SKIP: "1" })).toBe(false);
    expect(contentSkipDisabled({ CLAUDISH_FAILOVER_CONTENT_SKIP: "off" })).toBe(false);
    expect(contentSkipDisabled({ CLAUDISH_FAILOVER_CONTENT_SKIP: "0" })).toBe(true);
    expect(contentSkipDisabled({ CLAUDISH_FAILOVER_CONTENT_SKIP: " 0 " })).toBe(true);
  });

  test("independent of the #431 switch — each switch is complete for its own class", () => {
    expect(contentSkipDisabled({ CLAUDISH_FAILOVER_STEP_SKIP: "0" })).toBe(false);
    expect(stepSkipDisabled({ CLAUDISH_FAILOVER_CONTENT_SKIP: "0" })).toBe(false);
  });
});
