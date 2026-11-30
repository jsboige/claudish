/**
 * #431 on `replatform/v14` — the WIRE CONTRACT, pinned at module level.
 *
 * The base's producers: the loop's own `context` classification and, since the
 * #684 port (row 7b), the `busy` emitter in `ComposedHandler` — both pinned
 * end-to-end by the route suite (`proxy-server-role-failover-route.test.ts`,
 * arms S1-S7). What only THIS file can pin is the module's own surface: the
 * reader, and the concurrency-refusal classifier both the handler emitter and
 * the transport 429 ladders consume.
 *
 * The two traps this file exists for are the module's own comments: a reason
 * accepted by the union but missing from the reader's list (silent no-op), and
 * a header whose detail section is parsed into the reason.
 */

import { describe, expect, test } from "bun:test";
import {
  CONCURRENCY_REFUSAL_SKIP_DETAIL,
  STEP_SKIP_HEADER,
  classifyConcurrencyRefusal,
  encodeStepSkipHeader,
  isConcurrencyRefusalWalk,
  readStepSkip,
  stepSkipDisabled,
} from "./step-skip.js";

const withHeader = (value: string) =>
  new Response(null, { status: 400, headers: { [STEP_SKIP_HEADER]: value } });

describe("#431 wire contract", () => {
  test("every reason in the union round-trips, with and without detail", () => {
    for (const reason of ["context", "busy", "media", "unroutable"] as const) {
      expect(readStepSkip(withHeader(encodeStepSkipHeader(reason)))).toEqual({ reason });
      expect(readStepSkip(withHeader(encodeStepSkipHeader(reason, "cap=1000")))).toEqual({
        reason,
        detail: "cap=1000",
      });
    }
  });

  test("the header name is the one the loop reads — spelled once, here", () => {
    expect(STEP_SKIP_HEADER).toBe("x-claudish-step-skip");
  });

  test("an absent header reads as null — the overwhelming majority of responses", () => {
    expect(readStepSkip(new Response(null, { status: 200 }))).toBeNull();
  });

  test("an UNKNOWN reason reads as null: the loop never acts on a value it cannot read", () => {
    // The failure mode the single reason list exists to prevent — a future
    // producer inventing a reason must extend the union AND the reader.
    expect(readStepSkip(withHeader("throttled; cap=1000"))).toBeNull();
  });

  test("a malformed detail is dropped, never folded into the reason", () => {
    expect(readStepSkip(withHeader("busy ; "))).toEqual({ reason: "busy", detail: undefined });
  });

  test("the kill switch is an explicit `0` and nothing else", () => {
    expect(stepSkipDisabled({})).toBe(false);
    expect(stepSkipDisabled({ CLAUDISH_FAILOVER_STEP_SKIP: "" })).toBe(false);
    expect(stepSkipDisabled({ CLAUDISH_FAILOVER_STEP_SKIP: "1" })).toBe(false);
    expect(stepSkipDisabled({ CLAUDISH_FAILOVER_STEP_SKIP: "0" })).toBe(true);
    expect(stepSkipDisabled({ CLAUDISH_FAILOVER_STEP_SKIP: " 0 " })).toBe(true);
  });
});

describe("#679/#684 — the concurrency-refusal classifier (row 7b)", () => {
  // z.ai's measured shape: HTTP 429, the CODE is the contract (two wordings,
  // string and numeric). Every pin here is a discriminator against a real
  // neighbour signal, not a synthetic negative.
  const body = (code: unknown, message: string) =>
    JSON.stringify({ error: { code, message, type: "rate_limit_error" } });

  test("429 + code 1302 classifies, in both measured spellings", () => {
    expect(
      classifyConcurrencyRefusal(429, body("1302", "Request concurrency limit exceeded"))
    ).toBe(true);
    expect(classifyConcurrencyRefusal(429, body(1302, "concurrency limit reached"))).toBe(true);
  });

  test("the 1308 USAGE wall never matches — a real quota signal, not a busy slot", () => {
    // The discriminator that justifies the classifier's existence: same
    // provider, same status, one code apart, opposite handling (1308 marks
    // the step; 1302 skips it).
    expect(
      classifyConcurrencyRefusal(
        429,
        body("1308", "Usage limit reached, resets at 2026-11-05T00:00:00Z")
      )
    ).toBe(false);
    expect(classifyConcurrencyRefusal(429, body(1308, "usage limit"))).toBe(false);
  });

  test("a 429 without the code — ordinary rate limit or Anthropic account cap — is not a refusal", () => {
    expect(classifyConcurrencyRefusal(429, body(undefined, "Rate limit exceeded"))).toBe(false);
    expect(
      classifyConcurrencyRefusal(
        429,
        JSON.stringify({
          error: {
            type: "rate_limit_error",
            message: "Number of requests has exceeded your per-account rate limit",
          },
        })
      )
    ).toBe(false);
  });

  test("the status gate: a 1302-shaped body under any other status is not a refusal", () => {
    expect(classifyConcurrencyRefusal(200, body("1302", "concurrency"))).toBe(false);
    expect(classifyConcurrencyRefusal(503, body(1302, "concurrency"))).toBe(false);
  });

  test("unparseable and empty bodies read as no", () => {
    expect(classifyConcurrencyRefusal(429, "<html>throttled</html>")).toBe(false);
    expect(classifyConcurrencyRefusal(429, "")).toBe(false);
  });

  test("the skip detail is stable — the loop's marker greps it", () => {
    expect(CONCURRENCY_REFUSAL_SKIP_DETAIL).toBe("code=1302");
  });

  test("the emitter's header round-trips through the reader the loop uses", () => {
    expect(
      readStepSkip(withHeader(encodeStepSkipHeader("busy", CONCURRENCY_REFUSAL_SKIP_DETAIL)))
    ).toEqual({ reason: "busy", detail: "code=1302" });
  });
});

describe("isConcurrencyRefusalWalk (#781) — read from the #679 header, never the body", () => {
  // The body the cascade loop sees is the Anthropic envelope, which has lost
  // `error.code`; this is what that response looks like on the nominal.
  // (Merge note, #641 R1: main's module-level `body(error)` helper is not this
  // file's — v14's `body` is scoped to the classifier describe and takes
  // `(code, message)` — so the envelope is serialized here.)
  const enveloped = (status: number, skip?: string) =>
    new Response(
      JSON.stringify({
        type: "error",
        error: { type: "rate_limit_error", message: "Rate limit reached for requests" },
      }),
      { status, headers: skip ? { [STEP_SKIP_HEADER]: skip } : {} }
    );

  test("429 + `busy; code=1302` walks", () => {
    expect(isConcurrencyRefusalWalk(enveloped(429, "busy; code=1302"), {})).toBe(true);
  });

  test("the same wording WITHOUT the annotation does not walk — the code is the contract", () => {
    expect(isConcurrencyRefusalWalk(enveloped(429), {})).toBe(false);
  });

  test("a busy skip that is not a 1302 (limiter wait, endpoint budget) does not walk on this predicate", () => {
    expect(isConcurrencyRefusalWalk(enveloped(429, "busy; wait=2000"), {})).toBe(false);
    expect(isConcurrencyRefusalWalk(enveloped(429, "busy"), {})).toBe(false);
    expect(isConcurrencyRefusalWalk(enveloped(429, "busy; code=13020"), {})).toBe(false);
  });

  test("another skip reason carrying the same detail does not walk", () => {
    expect(isConcurrencyRefusalWalk(enveloped(429, "context; code=1302"), {})).toBe(false);
  });

  test("status gate: only the bare 429 — the 529 variant is already walk-class elsewhere", () => {
    expect(isConcurrencyRefusalWalk(enveloped(529, "busy; code=1302"), {})).toBe(false);
    expect(isConcurrencyRefusalWalk(enveloped(200, "busy; code=1302"), {})).toBe(false);
  });

  test("kill switch: only an explicit 0 disarms", () => {
    const r = () => enveloped(429, "busy; code=1302");
    expect(isConcurrencyRefusalWalk(r(), { CLAUDISH_FAILOVER_1302_WALK: "0" })).toBe(false);
    expect(isConcurrencyRefusalWalk(r(), { CLAUDISH_FAILOVER_1302_WALK: " 0 " })).toBe(false);
    expect(isConcurrencyRefusalWalk(r(), { CLAUDISH_FAILOVER_1302_WALK: "" })).toBe(true);
    expect(isConcurrencyRefusalWalk(r(), { CLAUDISH_FAILOVER_1302_WALK: "1" })).toBe(true);
  });
});
