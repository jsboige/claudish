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
  NOMINAL_QUEUE_SKIP_DETAIL,
  STEP_SKIP_HEADER,
  boundedPatienceExhaustedMs,
  classifyConcurrencyRefusal,
  concurrencyPatienceDisabled,
  encodeStepSkipHeader,
  hasNonLastWalkTarget,
  isAnnotatedConcurrencyRefusal,
  isCascadeWalkEligible,
  isConcurrencyRefusalWalk,
  isNominalQueueExpiry,
  isStepSkipEligible,
  mark1302PatienceRan,
  markBoundedPatienceExhausted,
  markCascadeWalkEligible,
  markNominalQueueAttempt,
  markStepSkipEligible,
  nominalQueueWaitMs,
  patienceRanOn1302,
  read1302PatienceBoundMs,
  readNominalOverflowMs,
  readNominalQueueWaitMs,
  readStepSkip,
  stepSkipDisabled,
} from "./step-skip.js";

const withHeader = (value: string) =>
  new Response(null, { status: 400, headers: { [STEP_SKIP_HEADER]: value } });

describe("#431 wire contract", () => {
  test("every reason in the union round-trips, with and without detail", () => {
    // `content` (#1828 port): produced by ComposedHandler's content-refusal
    // turn, on HTTP 200.
    for (const reason of ["context", "busy", "media", "unroutable", "content"] as const) {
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

// ─── #1477 (v15 port) — the 1302 patience's module surface ───────────────────
//
// What only this file can pin: the knobs' strictness, the request-scoped
// marks (WeakMap/WeakSet — a fresh object per case), and the lazy walk probe
// `hasNonLastWalkTarget` (a throw reads "no target", never escapes).

describe("#1477 — concurrencyPatienceDisabled: only an explicit 0 disarms", () => {
  test("unset, empty and anything else leave the patience on", () => {
    expect(concurrencyPatienceDisabled({})).toBe(false);
    expect(concurrencyPatienceDisabled({ CLAUDISH_FAILOVER_1302_PATIENCE: "" })).toBe(false);
    expect(concurrencyPatienceDisabled({ CLAUDISH_FAILOVER_1302_PATIENCE: "1" })).toBe(false);
    expect(concurrencyPatienceDisabled({ CLAUDISH_FAILOVER_1302_PATIENCE: "false" })).toBe(false);
  });
  test("an explicit 0 (surrounding blanks trimmed) disarms it", () => {
    expect(concurrencyPatienceDisabled({ CLAUDISH_FAILOVER_1302_PATIENCE: "0" })).toBe(true);
    expect(concurrencyPatienceDisabled({ CLAUDISH_FAILOVER_1302_PATIENCE: " 0 " })).toBe(true);
  });
});

describe("#1545 — read1302PatienceBoundMs: off unless a positive number", () => {
  test("unset, empty, 0, invalid and negative are off (0 = no bound)", () => {
    expect(read1302PatienceBoundMs({})).toBe(0);
    expect(read1302PatienceBoundMs({ CLAUDISH_FAILOVER_1302_PATIENCE_MS: "" })).toBe(0);
    expect(read1302PatienceBoundMs({ CLAUDISH_FAILOVER_1302_PATIENCE_MS: "0" })).toBe(0);
    expect(read1302PatienceBoundMs({ CLAUDISH_FAILOVER_1302_PATIENCE_MS: "-5" })).toBe(0);
    expect(read1302PatienceBoundMs({ CLAUDISH_FAILOVER_1302_PATIENCE_MS: "abc" })).toBe(0);
  });
  test("a positive number is the bound, blanks trimmed", () => {
    expect(read1302PatienceBoundMs({ CLAUDISH_FAILOVER_1302_PATIENCE_MS: "155000" })).toBe(155000);
    expect(read1302PatienceBoundMs({ CLAUDISH_FAILOVER_1302_PATIENCE_MS: " 250 " })).toBe(250);
  });
});

describe("#1477 — isAnnotatedConcurrencyRefusal: the busy wire's 1302 token", () => {
  const resp = (status: number, skip?: string) =>
    new Response(null, { status, headers: skip ? { [STEP_SKIP_HEADER]: skip } : {} });
  test("429 and 529 carrying `busy; code=1302` are the annotated refusal", () => {
    expect(isAnnotatedConcurrencyRefusal(resp(429, "busy; code=1302"))).toBe(true);
    expect(isAnnotatedConcurrencyRefusal(resp(529, "busy; code=1302"))).toBe(true);
  });
  test("another reason, another detail, no header or another status never match", () => {
    expect(isAnnotatedConcurrencyRefusal(resp(429, "busy; wait=2000"))).toBe(false);
    expect(isAnnotatedConcurrencyRefusal(resp(429, "busy"))).toBe(false);
    expect(isAnnotatedConcurrencyRefusal(resp(429, "context; code=1302"))).toBe(false);
    expect(isAnnotatedConcurrencyRefusal(resp(429))).toBe(false);
    expect(isAnnotatedConcurrencyRefusal(resp(200, "busy; code=1302"))).toBe(false);
    expect(isAnnotatedConcurrencyRefusal(resp(503, "busy; code=1302"))).toBe(false);
  });
});

describe("#1477 — the walk-eligibility mark and its lazy probe", () => {
  test("unmarked: not eligible, no non-last target", async () => {
    const c = {};
    expect(isCascadeWalkEligible(c)).toBe(false);
    expect(await hasNonLastWalkTarget(c)).toBe(false);
  });
  test("marked with a probe: the probe's answer is the answer, awaited per call", async () => {
    const c = {};
    let answer = true;
    let calls = 0;
    markCascadeWalkEligible(c, true, async () => {
      calls++;
      return answer;
    });
    expect(isCascadeWalkEligible(c)).toBe(true);
    expect(await hasNonLastWalkTarget(c)).toBe(true);
    answer = false;
    expect(await hasNonLastWalkTarget(c)).toBe(false);
    expect(calls).toBe(2);
  });
  test("a throwing probe reads false — it never escapes the walk site", async () => {
    const c = {};
    markCascadeWalkEligible(c, true, async () => {
      throw new Error("resolver down");
    });
    expect(await hasNonLastWalkTarget(c)).toBe(false);
  });
  test("on=false clears the mark; a default mark has no non-last target", async () => {
    const c = {};
    markCascadeWalkEligible(c, true, async () => true);
    markCascadeWalkEligible(c, false);
    expect(isCascadeWalkEligible(c)).toBe(false);
    const d = {};
    markCascadeWalkEligible(d, true);
    expect(isCascadeWalkEligible(d)).toBe(true);
    expect(await hasNonLastWalkTarget(d)).toBe(false);
  });
});

describe("#1477/#1545 — the request-scoped marks the v15 carrier reads", () => {
  test("bounded patience: 0 until set, the bound per context, never shared", () => {
    const a = {};
    const b = {};
    expect(boundedPatienceExhaustedMs(a)).toBe(0);
    markBoundedPatienceExhausted(a, 250);
    expect(boundedPatienceExhaustedMs(a)).toBe(250);
    expect(boundedPatienceExhaustedMs(b)).toBe(0);
  });
  test("patience ran: false until set, per context", () => {
    const a = {};
    const b = {};
    expect(patienceRanOn1302(a)).toBe(false);
    mark1302PatienceRan(a);
    expect(patienceRanOn1302(a)).toBe(true);
    expect(patienceRanOn1302(b)).toBe(false);
  });
  test("step-skip eligibility and the busy-wait mark are per context", () => {
    const a = {};
    const b = {};
    expect(isStepSkipEligible(a)).toBe(false);
    markStepSkipEligible(a, true);
    expect(isStepSkipEligible(a)).toBe(true);
    expect(isStepSkipEligible(b)).toBe(false);
    markStepSkipEligible(a, false);
    expect(isStepSkipEligible(a)).toBe(false);
  });
});

describe("readNominalQueueWaitMs (#1651) — strict, off unless a positive integer", () => {
  const read = (v?: string) =>
    readNominalQueueWaitMs(v === undefined ? {} : { CLAUDISH_NOMINAL_QUEUE_WAIT_MS: v });

  test('unset, empty (compose\'s injected `""`) and 0 are off', () => {
    expect(read()).toBe(0);
    expect(read("")).toBe(0);
    expect(read("   ")).toBe(0);
    expect(read("0")).toBe(0);
  });

  test("a plain integer is the bound, in ms, with surrounding blanks trimmed — no clamp", () => {
    expect(read("330000")).toBe(330_000);
    expect(read(" 150 ")).toBe(150);
    expect(read("900000")).toBe(900_000);
  });

  // Mutation: replace the /^\d+$/ test by Number.parseInt ⇒ "330s" reads as
  // 330 ms and "5e3" as 5 — red here.
  test("a unit suffix, a sign, a decimal or an exponent is off, never a guess", () => {
    expect(read("330s")).toBe(0);
    expect(read("5m")).toBe(0);
    expect(read("-1")).toBe(0);
    expect(read("1.5")).toBe(0);
    expect(read("5e3")).toBe(0);
  });
});

describe("readNominalOverflowMs (#1808 b) — strict, OFF by default", () => {
  const read = (v?: string) =>
    readNominalOverflowMs(v === undefined ? {} : { CLAUDISH_FAILOVER_NOMINAL_OVERFLOW_MS: v });

  // THE DEFAULT: nothing set, compose's injected "", or an explicit 0.
  test('unset, empty (compose\'s injected `""`), blanks and 0 are off', () => {
    expect(read()).toBe(0);
    expect(read("")).toBe(0);
    expect(read("   ")).toBe(0);
    expect(read("0")).toBe(0);
    expect(read("00")).toBe(0);
  });

  test("a plain integer is the bound, in ms, with surrounding blanks trimmed", () => {
    expect(read("30000")).toBe(30_000);
    expect(read(" 150 ")).toBe(150);
    expect(read("1")).toBe(1);
  });

  // Mutation: replace the /^\d+$/ test by Number.parseInt ⇒ "30s" reads as
  // 30 ms and "5e3" as 5 — red here (the readStepBusyWaitMs lesson).
  test("a unit suffix, a sign, a decimal or an exponent is off, never a guess", () => {
    expect(read("30s")).toBe(0);
    expect(read("2m")).toBe(0);
    expect(read("-1")).toBe(0);
    expect(read("1.5")).toBe(0);
    expect(read("5e3")).toBe(0);
    expect(read("30 000")).toBe(0);
  });
});

describe("nominal queue mark (#1651) — request-scoped, 0 clears", () => {
  test("set, read, cleared by 0, never shared between contexts", () => {
    const a = {};
    const b = {};
    expect(nominalQueueWaitMs(a)).toBeUndefined();
    markNominalQueueAttempt(a, 150);
    expect(nominalQueueWaitMs(a)).toBe(150);
    expect(nominalQueueWaitMs(b)).toBeUndefined();
    markNominalQueueAttempt(a, 0);
    expect(nominalQueueWaitMs(a)).toBeUndefined();
  });
});

describe("isNominalQueueExpiry (#1808 b, review R1) — the queue's OWN 529, by its token", () => {
  const r = (status: number, skip?: string) =>
    new Response("{}", { status, headers: skip ? { [STEP_SKIP_HEADER]: skip } : {} });
  const token = `busy; wait=150ms label=gc@glm-5.4; ${NOMINAL_QUEUE_SKIP_DETAIL}`;

  test("529 + busy + the nominal token is the queue's own answer", () => {
    expect(isNominalQueueExpiry(r(529, token))).toBe(true);
    // Token order inside the detail is free (the header is a token list).
    expect(isNominalQueueExpiry(r(529, `busy; ${NOMINAL_QUEUE_SKIP_DETAIL}; wait=150ms`))).toBe(
      true
    );
  });

  // Mutation: drop the token check and keep `reason === "busy"` ⇒ these go red
  // (and the route's O11): a concurrency refusal's 529 and the #654 budget
  // synth wear the same reason.
  test("a busy 529 WITHOUT the token is not the queue's — 1302 annotation, plain bounded step, budget synth", () => {
    expect(isNominalQueueExpiry(r(529, "busy; code=1302"))).toBe(false);
    expect(isNominalQueueExpiry(r(529, "busy; wait=2000ms label=b0-ep@fake-b0"))).toBe(false);
    expect(isNominalQueueExpiry(r(529, "busy; est=10 sum=10/100 reason=budget"))).toBe(false);
    expect(isNominalQueueExpiry(r(529, "busy"))).toBe(false);
    expect(
      isNominalQueueExpiry(r(529, `busy; wait=150ms label=x; ${NOMINAL_QUEUE_SKIP_DETAIL}0`))
    ).toBe(false);
  });

  test("status gate: the token on another status (or no header at all) never matches", () => {
    expect(isNominalQueueExpiry(r(429, token))).toBe(false);
    expect(isNominalQueueExpiry(r(503, token))).toBe(false);
    expect(isNominalQueueExpiry(r(200, token))).toBe(false);
    expect(isNominalQueueExpiry(r(529))).toBe(false);
  });

  test("another reason carrying the token does not match", () => {
    expect(isNominalQueueExpiry(r(529, `context; ${NOMINAL_QUEUE_SKIP_DETAIL}`))).toBe(false);
    expect(isNominalQueueExpiry(r(529, `media; ${NOMINAL_QUEUE_SKIP_DETAIL}`))).toBe(false);
  });
});

describe("readStepSkip (#1828) — the `content` reason on the wire", () => {
  const r = (status: number, skip?: string) =>
    new Response("{}", { status, headers: skip ? { [STEP_SKIP_HEADER]: skip } : {} });
  const DETAIL = "code=DataInspectionFailed";

  // Mutation: drop "content" from STEP_SKIP_REASONS ⇒ this goes red — the
  // header the reader drops is the silent no-op that list exists against.
  test("the producer's encoding reads back: reason + `code=` detail", () => {
    expect(readStepSkip(r(200, encodeStepSkipHeader("content", DETAIL)))).toEqual({
      reason: "content",
      detail: DETAIL,
    });
    // A producer without detail still reads.
    expect(readStepSkip(r(200, "content"))).toEqual({ reason: "content", detail: undefined });
  });

  test("the `busy`-only predicates never take a content skip — not even one wearing a 1302-looking detail", () => {
    const s = r(200, `content; ${DETAIL}`);
    expect(isConcurrencyRefusalWalk(s)).toBe(false);
    expect(isNominalQueueExpiry(s)).toBe(false);
    expect(isAnnotatedConcurrencyRefusal(s)).toBe(false);
    // Their own statuses do not make the reason theirs.
    for (const status of [429, 529]) {
      const t = r(status, "content; code=1302");
      expect(isConcurrencyRefusalWalk(t)).toBe(false);
      expect(isNominalQueueExpiry(t)).toBe(false);
      expect(isAnnotatedConcurrencyRefusal(t)).toBe(false);
    }
  });

  test("the existing reasons still read — the new one widened nothing", () => {
    expect(readStepSkip(r(200, "context; est=280123; cap=262144"))).toEqual({
      reason: "context",
      detail: "est=280123; cap=262144",
    });
    expect(readStepSkip(r(529, "busy; wait=2000ms label=x"))).toEqual({
      reason: "busy",
      detail: "wait=2000ms label=x",
    });
    expect(readStepSkip(r(400, "media"))).toEqual({ reason: "media", detail: undefined });
    expect(readStepSkip(r(529, "contents; code=1302"))).toBeNull(); // a typo is not a reason
  });
});
