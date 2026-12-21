/**
 * #679 — unit pins for `classifyConcurrencyRefusal`: the z.ai plan's
 * request-concurrency refusal (HTTP 429, `error.code 1302`) is a busy skip,
 * and NOTHING else is. The code is the contract because the wordings vary
 * (both measured shapes pinned here); the status gate keeps a same-code body
 * on another status (an in-stream 1302 arrives as HTTP 200 and is the
 * patient-backoff's business, not this predicate's) from ever matching.
 *
 * Route-level behavior (skip-advance, no bench, kill switch, last step) is
 * pinned in `proxy-server-step-skip-route.test.ts` — this file owns only the
 * predicate's boundary.
 */

import { describe, expect, test } from "bun:test";
import {
  classifyConcurrencyRefusal,
  isConcurrencyRefusalResponse,
  isConcurrencyRefusalWalk,
  isAnnotatedConcurrencyRefusal,
  encodeStepSkipHeader,
  readStepSkip,
  STEP_SKIP_HEADER,
  readNominalQueueWaitMs,
  markNominalQueueAttempt,
  nominalQueueWaitMs,
  readNominalOverflowMs,
  isNominalQueueExpiry,
  NOMINAL_QUEUE_SKIP_DETAIL,
} from "./step-skip.js";

const body = (error: unknown) => JSON.stringify(error);

describe("classifyConcurrencyRefusal (#679)", () => {
  test("both measured 429 wordings match, by code alone", () => {
    expect(
      classifyConcurrencyRefusal(
        429,
        body({ error: { code: "1302", message: "Rate limit reached for requests" } })
      )
    ).toBe(true);
    expect(
      classifyConcurrencyRefusal(
        429,
        body({
          error: {
            code: "1302",
            message: "Your account has reached its rate limit (concurrency/RPM). Please try again later.",
          },
        })
      )
    ).toBe(true);
  });

  test("the code as a NUMBER matches too — z.ai has shipped both encodings", () => {
    expect(classifyConcurrencyRefusal(429, body({ error: { code: 1302, message: "rate limit" } }))).toBe(true);
  });

  test("the 5-hour usage wall (1308) NEVER matches — it is isQuotaExhaustion's", () => {
    expect(
      classifyConcurrencyRefusal(
        429,
        body({ error: { code: "1308", message: "Usage limit reached for 5 hour" } })
      )
    ).toBe(false);
    expect(classifyConcurrencyRefusal(429, body({ error: { code: 1308, message: "x" } }))).toBe(false);
  });

  test("a 429 without the code — even rate-limit-shaped — does not match", () => {
    expect(classifyConcurrencyRefusal(429, body({ error: { message: "Too many requests" } }))).toBe(false);
    expect(classifyConcurrencyRefusal(429, body({ error: { code: "429", message: "rate limit" } }))).toBe(false);
    // Anthropic's account-cap wording — that is a quota wall, never a busy skip
    expect(
      classifyConcurrencyRefusal(
        429,
        body({ error: { message: "This request would exceed your account's rate limit." } })
      )
    ).toBe(false);
  });

  test("the status gate: a 1302 body on any other status does not match", () => {
    expect(classifyConcurrencyRefusal(200, body({ error: { code: "1302", message: "x" } }))).toBe(false);
    expect(classifyConcurrencyRefusal(503, body({ error: { code: "1302", message: "x" } }))).toBe(false);
  });

  test("unparseable or empty bodies never match — the code cannot be read, never guessed", () => {
    expect(classifyConcurrencyRefusal(429, "not json at all")).toBe(false);
    expect(classifyConcurrencyRefusal(429, "")).toBe(false);
    expect(classifyConcurrencyRefusal(429, body({ something: "else" }))).toBe(false);
  });
});

describe("isConcurrencyRefusalResponse (#679) — the body read is bounded", () => {
  // Regression pin: the first version awaited `clone().text()` with no deadline.
  // A 429 whose body never arrives (measured shape in openai.test.ts: "a body
  // that never ARRIVES also degrades to the ladder — it must not hang") then
  // blocked the transport forever instead of retrying. The read now carries its
  // own deadline, exactly like isQuotaWall's.
  test("a body that never arrives resolves to false instead of hanging", async () => {
    const never = new Response(
      new ReadableStream({
        start() {
          /* never enqueues, never closes */
        },
      }),
      { status: 429 }
    );
    const t0 = Date.now();
    expect(await isConcurrencyRefusalResponse(never)).toBe(false);
    expect(Date.now() - t0).toBeLessThan(1500);
  });

  test("a real 1302 body still short-circuits", async () => {
    const r = new Response(body({ error: { code: "1302", message: "Rate limit reached for requests" } }), {
      status: 429,
    });
    expect(await isConcurrencyRefusalResponse(r)).toBe(true);
  });
});

describe("isConcurrencyRefusalWalk (#781) — read from the #679 header, never the body", () => {
  // The body the cascade loop sees is the Anthropic envelope, which has lost
  // `error.code`; this is what that response looks like on the nominal.
  const enveloped = (status: number, skip?: string) =>
    new Response(
      body({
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

describe("readNominalQueueWaitMs (#1651) — strict, off unless a positive integer", () => {
  const read = (v?: string) =>
    readNominalQueueWaitMs(v === undefined ? {} : { CLAUDISH_NOMINAL_QUEUE_WAIT_MS: v });

  test("unset, empty (compose's injected `\"\"`) and 0 are off", () => {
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
  test("unset, empty (compose's injected `\"\"`), blanks and 0 are off", () => {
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
    expect(isNominalQueueExpiry(r(529, `busy; ${NOMINAL_QUEUE_SKIP_DETAIL}; wait=150ms`))).toBe(true);
  });

  // Mutation: drop the token check and keep `reason === "busy"` ⇒ these go red
  // (and the route's O11): a concurrency refusal's 529 and the #654 budget
  // synth wear the same reason.
  test("a busy 529 WITHOUT the token is not the queue's — 1302 annotation, plain bounded step, budget synth", () => {
    expect(isNominalQueueExpiry(r(529, "busy; code=1302"))).toBe(false);
    expect(isNominalQueueExpiry(r(529, "busy; wait=2000ms label=b0-ep@fake-b0"))).toBe(false);
    expect(isNominalQueueExpiry(r(529, "busy; est=10 sum=10/100 reason=budget"))).toBe(false);
    expect(isNominalQueueExpiry(r(529, "busy"))).toBe(false);
    expect(isNominalQueueExpiry(r(529, `busy; wait=150ms label=x; ${NOMINAL_QUEUE_SKIP_DETAIL}0`))).toBe(false);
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
