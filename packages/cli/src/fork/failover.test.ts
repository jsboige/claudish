/**
 * Failover — the pins `main` added since the #641 merge base, on v14's module.
 *
 * `main`'s `fork/failover.test.ts` (≈3 900 lines) was never on this branch:
 * the re-platform split its coverage into per-topic files
 * (`failover-role-keyword.test.ts`, `failover-step-exclude.test.ts`). This
 * file is the ADD/ADD half of the #641 R1 resolution: it carries exactly the
 * three describes `main` added since the merge base (#1102), re-written
 * against v14's `fork/failover.ts`, which already implements all three.
 *
 *   #1238  `_NOTE` is positional, like `_RESET` (34941b09)
 *   #1150(b) config arms never divert an alias-only explicit pin (21ad114f)
 *   #1227  a WALK-MARK bench survives the nominal's recovery (6c5c5e5a)
 *
 * The port of four failover fixes of `main` (lot A of the #641 port: #1631,
 * #1826, #1836, #1883) adds four more describes below, named as on `main`.
 * #1631's `(c2)` above was the pre-#1631 pin ("dropped by the reset") and now
 * reads as `main`'s: the record is KEPT and the ladder climbs.
 *
 * Lot C of the same port (#641) adds the #1515 section (`main`'s c2c3a75bc):
 * its eleven tests are `main`'s by name, and its last three pin what this
 * line adds on top — the composition with #1840's header channel.
 *
 * Test names are `main`'s, so the next sync can diff the two files by name.
 * Nothing else of `main`'s file is brought: what it pins that v14 does not
 * have is listed in the R1 PR body.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  type FailoverStep,
  aliasOnlyExplicitPin,
  armFailover,
  buildFailoverNotice,
  buildWalkNoticeText,
  classifyNominalBucket,
  consumeStreamNotice,
  earliestWalledReprobeAt,
  ensureFailoverRulesLoaded,
  getFailoverRule,
  getSessionDwellPinForTests,
  initFailover,
  isAutoArmEnabled,
  isBucketWalled,
  isFailoverActive,
  isQuotaExhaustion,
  isRecovering,
  machineArmBucket,
  markStepFailed,
  namedStreamNoticeTextForHeader,
  namesShortWindow,
  nativeBucketFor,
  onNominalRefusal,
  onNominalSuccess,
  parseResetAtFromBody,
  recordServedStepForNotices,
  resetAllStepFailures,
  resetFailoverForTests,
  resetStepSuccess,
  resolveFailoverTarget,
  resolveFailoverTargetForSession,
  resolveTransientStep,
  roleFromModelName,
  servedStepForNotices,
  walkNoticeTextForAnonymous,
} from "./failover.js";

/** Every stderr chunk written while `body` runs. */
function captureStderr(body: () => void): string[] {
  const realWrite = process.stderr.write.bind(process.stderr);
  const writes: string[] = [];
  (process.stderr as unknown as { write: (c: unknown) => boolean }).write = (chunk: unknown) => {
    const s = String(chunk);
    writes.push(s);
    return realWrite(s);
  };
  try {
    body();
  } finally {
    (process.stderr as unknown as { write: typeof realWrite }).write = realWrite;
  }
  return writes;
}

// 3-step cascade: Opus → Qwen 3.8 → GLM-5.2 → DeepSeek PAYG.
const OPUS_CASCADE = {
  CLAUDISH_FAILOVER_OPUS: "qwen-token-plan@qwen3.8-max>gc@glm-5.2>deepseek@deepseek-payg",
  CLAUDISH_FAILOVER_OPUS_LABEL: "Qwen 3.8 Max>GLM-5.2>DeepSeek PAYG",
  CLAUDISH_FAILOVER_OPUS_DIRECTION: "degraded>degraded>improved",
} as NodeJS.ProcessEnv;

beforeEach(() => resetFailoverForTests());

// ── #1238 — `_NOTE` is positional ─────────────────────────────────────────────
//
// Like `_RESET`: an empty entry is a placeholder for a step without a note.
// Filtering holes (the old splitSteps read) shifted every later note one step
// up — `a>>c` showed step 2's note on step 1.
describe("_NOTE is positional — a hole keeps its step", () => {
  const THREE = {
    CLAUDISH_FAILOVER_HAIKU: "vllm-myia@swift-1.5-27b>mmc@MiniMax-M3.1-Flash>cx@gpt-6-luna",
  } as NodeJS.ProcessEnv;
  const notesOf = (note: string) => {
    initFailover({ ...THREE, CLAUDISH_FAILOVER_HAIKU_NOTE: note });
    return getFailoverRule("haiku")!.steps.map((s) => s.note);
  };

  it("a hole in the middle: `a>>c` puts c on step 2, nothing on step 1", () => {
    expect(notesOf("noteSwift>>noteLuna")).toEqual(["noteSwift", undefined, "noteLuna"]);
  });

  it("a leading hole: `>b` puts b on step 1, nothing on step 0", () => {
    expect(notesOf(">noteMiniMax")).toEqual([undefined, "noteMiniMax", undefined]);
  });

  it("a blank entry is a hole too (trimmed)", () => {
    expect(notesOf("a> >c")).toEqual(["a", undefined, "c"]);
  });

  it("hole-free values read exactly as before (the 28/11 hub values)", () => {
    expect(notesOf("only step 0")).toEqual(["only step 0", undefined, undefined]);
    expect(notesOf("a>b")).toEqual(["a", "b", undefined]);
    expect(notesOf(">")).toEqual([undefined, undefined, undefined]);
    expect(notesOf("a>")).toEqual(["a", undefined, undefined]);
    expect(notesOf("")).toEqual([undefined, undefined, undefined]);
  });

  it("extra entries past the last step are ignored", () => {
    expect(notesOf("a>b>c>d")).toEqual(["a", "b", "c"]);
  });
});

// #1150(b): arms never divert an alias-only explicit pin; walls still do.
// The measured incident (20/11): nb_coder pinning `mmc@MiniMax-M3.1-Flash`
// was diverted by `haiku@myia-po-2028` for 12/12 requests. Three zeros say no
// live traffic relies on the arm side; the wall side is what aliases are for.
describe("failover — #1150(b) explicit pins exempt from config arms, not walls", () => {
  const PIN_SETUP = {
    CLAUDISH_FAILOVER_HAIKU: "vllm-myia@qwen3.6-35b-a3b>role:sonnet",
    CLAUDISH_FAILOVER_HAIKU_LABEL: "Swift local>Sonnet role",
    CLAUDISH_FAILOVER_HAIKU_DIRECTION: "degraded>improved",
    CLAUDISH_FAILOVER_SONNET: "mistral@glm-5.3",
    CLAUDISH_FAILOVER_ROLE_MODELS: "minimax-m3:haiku",
  } as NodeJS.ProcessEnv;
  const PIN = "minimax-coding@MiniMax-M3.1-Flash"; // alias carries the role; no role keyword
  const BARE = "MiniMax-M3.1-Flash"; // same alias, no explicit provider

  it("aliasOnlyExplicitPin classifies exactly the pin shape — keyword ids and bare names are not pins", () => {
    // The shape test itself is state-free; the alias classification below needs
    // the aliases loaded (beforeEach wipes them).
    expect(aliasOnlyExplicitPin(PIN)).toBe(true);
    expect(aliasOnlyExplicitPin(BARE)).toBe(false); // no explicit provider
    expect(aliasOnlyExplicitPin("or@anthropic/claude-sonnet-2026")).toBe(false); // role keyword: current behavior, out of #1150 scope
    expect(aliasOnlyExplicitPin(null)).toBe(false);
    expect(aliasOnlyExplicitPin(undefined)).toBe(false);
    initFailover({ ...PIN_SETUP });
    expect(roleFromModelName(PIN)).toBe("haiku"); // the alias is what carries the role
  });

  it("AC1 — a machine-scoped arm never diverts the pin: no grant bucket, nominal resolves", () => {
    initFailover({ ...PIN_SETUP, CLAUDISH_FAILOVER_ACTIVE: "haiku@myia-po-2027" });
    // The route computes the request bucket as machineArmBucket ?? real bucket.
    expect(machineArmBucket("haiku", "myia-po-2027", PIN)).toBeUndefined(); // arm grant skipped for the pin
    const pinDecision = classifyNominalBucket(PIN, () => false); // explicit provider ⇒ the bucket variant
    const bucket =
      machineArmBucket("haiku", "myia-po-2027", PIN) ??
      ("bucket" in pinDecision ? pinDecision.bucket : undefined);
    expect(bucket).toBe("minimax-coding"); // the pin's real provider bucket — what walls read
    expect(resolveFailoverTarget("haiku", bucket, undefined, "myia-po-2027", PIN)).toEqual({
      step: null,
      stepIndex: -1,
    });
    // The machine-blind aggregate reading is unchanged (banner/health world):
    expect(
      resolveFailoverTarget("haiku", machineArmBucket("haiku", "myia-po-2027")).step?.target
    ).toBe("vllm-myia@qwen3.6-35b-a3b");
  });

  it("AC2 — a wall on the pin's own provider bucket still walks the cascade", () => {
    initFailover({
      ...PIN_SETUP,
      CLAUDISH_FAILOVER_AUTO: "1",
      CLAUDISH_FAILOVER_ACTIVE: "haiku@myia-po-2027",
    });
    armFailover("haiku", "HTTP 402", "minimax-coding");
    expect(isBucketWalled("minimax-coding")).toBe(true);
    const wallDecision = classifyNominalBucket(PIN, () => false); // explicit provider ⇒ the bucket variant
    const bucket =
      machineArmBucket("haiku", "myia-po-2027", PIN) ??
      ("bucket" in wallDecision ? wallDecision.bucket : undefined);
    expect(bucket).toBe("minimax-coding"); // without the machineArmBucket guard this reads machine:myia-po-2027 and the wall goes blind
    const resolved = resolveFailoverTarget("haiku", bucket, undefined, "myia-po-2027", PIN);
    expect(resolved.step?.target).toBe("vllm-myia@qwen3.6-35b-a3b");
  });

  it("AC3 — the bare alias name under the same arm is still diverted", () => {
    initFailover({ ...PIN_SETUP, CLAUDISH_FAILOVER_ACTIVE: "haiku@myia-po-2027" });
    expect(aliasOnlyExplicitPin(BARE)).toBe(false);
    expect(machineArmBucket("haiku", "myia-po-2027", BARE)).toBe("machine:myia-po-2027");
    expect(
      resolveFailoverTarget("haiku", "machine:myia-po-2027", undefined, "myia-po-2027", BARE).step
        ?.target
    ).toBe("vllm-myia@qwen3.6-35b-a3b");
  });

  it("AC4 — a role-wide arm exempts the pin too, while the aggregate reading stays diverted", () => {
    initFailover({ ...PIN_SETUP, CLAUDISH_FAILOVER_ACTIVE: "haiku" });
    expect(isFailoverActive("haiku")).toBe(true); // the banner still announces the arm
    expect(resolveFailoverTarget("haiku", "minimax-coding", undefined, undefined, PIN)).toEqual({
      step: null,
      stepIndex: -1,
    });
    expect(resolveFailoverTarget("haiku", undefined, undefined, undefined, PIN)).toEqual({
      step: null,
      stepIndex: -1,
    });
  });

  // Mutations (each executed, each observed red — 22/11):
  //  - neutralizing armExempt at resolveFailoverTarget turns AC4 red (the
  //    role-wide arm holds on ANY bucket, only the exemption stops it; AC1
  //    survives it thanks to the machineArmBucket guard alone — the machine
  //    arm never held a real provider bucket).
  //  - dropping the guard in machineArmBucket turns AC1 AND AC2 red — the pin
  //    keys on machine:myia-po-2027, the arm diverts it again, and the wall on
  //    minimax-coding goes blind (the request serves the walled nominal).
});

// ── #1515 — a WALK-served substitution is announced while nothing is armed ────
// Port of `main`'s c2c3a75bc (lot C of the #641 port). The #299 B walk serves a
// turn and writes no arm, so `consumeStreamNotice`'s `isFailoverActive` gate
// could never fire for it and the substitution reached the client silently
// (measured on ai-01, 06/12 19:22Z). The walk's record carries a `walk` mark —
// the ONE licence honoured while unarmed; every other unarmed record keeps the
// pre-#1515 silence.
//
// The text is the walk's own, not the armed cascade's (review of #1522,
// blocking finding 1): a walk opens on an overload-class answer — a 529, a
// 400 connection_error, a 1302 — and steps over rungs it never called (benched,
// walled, unroutable). So it cannot say that any plan is "temporarily
// exhausted", and it must not instruct (doctrine 2026-08-23: facts, never
// instructions).
//
// Two differences from `main`'s section, both of this line: `recordServedStepForNotices`
// takes SIX arguments here (`main`'s seventh, #1490's machine nominal, is not ported
// yet), and the last three tests pin the composition with #1840 (lot B) — the
// header channel of a NAMED session announces on every streamed response and
// writes no dedup mark; the walk follows that rule there and keeps the
// per-depth dedup on the in-content banner only.
describe("#1515 — the walk's own record is the licence the stream gate honours", () => {
  const STEP: FailoverStep = {
    target: "ds@deepseek-flash",
    label: "deepseek-flash",
    direction: "degraded",
  };
  const WALK_529 = { triggerStatus: 529 };
  /** What no walk notice may claim or say. */
  const BANNED = [/exhaust/i, /continue the work/i, /keep working/i, /Failover model active/i];

  beforeEach(() => {
    initFailover({
      CLAUDISH_FAILOVER_SONNET: "s0@x>s1@y",
      CLAUDISH_FAILOVER_AUTO: "1",
    } as NodeJS.ProcessEnv);
  });

  it("a walk record opens the gate while nothing is armed, and dedups per step", () => {
    const ctx = {};
    expect(isFailoverActive("sonnet")).toBe(false);
    recordServedStepForNotices(ctx, "sonnet", STEP, 0, undefined, undefined, { walk: WALK_529 });
    const rec = servedStepForNotices(ctx, "sonnet");
    expect(rec).toBeDefined();
    expect(rec!.walk).toEqual({ triggerStatus: 529 });
    const first = consumeStreamNotice("sonnet", "walk-sess", undefined, rec);
    expect(first).toContain("deepseek-flash");
    // One notice per session and step — the banner-storm objection.
    expect(consumeStreamNotice("sonnet", "walk-sess", undefined, rec)).toBeNull();
    // Depth-keyed like an armed cascade: a NEW step of the same session is told.
    recordServedStepForNotices(
      ctx,
      "sonnet",
      { ...STEP, target: "s1@y" },
      1,
      undefined,
      undefined,
      { walk: WALK_529 }
    );
    expect(
      consumeStreamNotice("sonnet", "walk-sess", undefined, servedStepForNotices(ctx, "sonnet"))
    ).toContain("2nd fallback");
  });

  it("the same record WITHOUT the walk mark keeps the pre-#1515 silence", () => {
    const ctx = {};
    recordServedStepForNotices(ctx, "sonnet", STEP, 0);
    const rec = servedStepForNotices(ctx, "sonnet");
    expect(rec).toBeDefined();
    expect(rec!.walk).toBeUndefined();
    expect(consumeStreamNotice("sonnet", "plain-sess", undefined, rec)).toBeNull();
  });

  it("an ANONYMOUS header-only consumer is told — by a walk record, and only by one", () => {
    // The OpenAI ingress's consumers send no metadata.user_id: the header
    // channel must not depend on a session (the measured incident's shape).
    const walkCtx = {};
    recordServedStepForNotices(walkCtx, "sonnet", STEP, 0, undefined, undefined, {
      walk: WALK_529,
    });
    expect(walkNoticeTextForAnonymous("sonnet", servedStepForNotices(walkCtx, "sonnet"))).toContain(
      "deepseek-flash"
    );
    // A plain record (no walk) — pre-#1515 silence, header included.
    const plainCtx = {};
    recordServedStepForNotices(plainCtx, "sonnet", STEP, 0);
    expect(
      walkNoticeTextForAnonymous("sonnet", servedStepForNotices(plainCtx, "sonnet"))
    ).toBeNull();
    // No record at all — nothing to say.
    expect(walkNoticeTextForAnonymous("sonnet", undefined)).toBeNull();
    // A record of ANOTHER role is not this request's substitution.
    expect(walkNoticeTextForAnonymous("opus", servedStepForNotices(walkCtx, "sonnet"))).toBeNull();
  });

  it("the walk text states the measured facts only — who served, its rank, the status, this request", () => {
    const text = buildWalkNoticeText("sonnet", STEP, 1, { triggerStatus: 400 });
    expect(text).toContain(
      "[claudish] You are serving this session as deepseek-flash (`ds@deepseek-flash`) — the 2nd fallback of the `sonnet` cascade, for this request only."
    );
    // The nominal's status is stated as the nominal ATTEMPT's outcome — the
    // proxy's 529 may be synthesized (a budget skip, an exhausted backoff), so
    // "the nominal answered 529" would already be more than was measured.
    expect(text).toContain(
      "The nominal Sonnet model did not serve this request (HTTP 400 on the nominal attempt). The 1st fallback did not serve this request either."
    );
    expect(text).toContain(
      "This substitution recorded no failure state; it says nothing about the availability of any model beyond this request."
    );
    expect(text).toContain(
      "Capability note: deepseek-flash is weaker than the nominal Sonnet model; the inherited context may reflect the nominal's stronger output."
    );
    for (const re of BANNED) expect(text).not.toMatch(re);
  });

  it("no rung ahead: the text names the nominal alone; two rungs ahead: both are named", () => {
    expect(buildWalkNoticeText("sonnet", STEP, 0, WALK_529)).not.toContain(
      "did not serve this request either"
    );
    expect(buildWalkNoticeText("sonnet", STEP, 2, WALK_529)).toContain(
      "The 1st and 2nd fallbacks did not serve this request either."
    );
    // Three ahead: a comma join with one final " and" (review nit #1522).
    expect(buildWalkNoticeText("sonnet", STEP, 3, WALK_529)).toContain(
      "The 1st, 2nd and 3rd fallbacks did not serve this request either."
    );
  });

  it("the equivalent and improved tails are facts — no instruction in any direction", () => {
    const improved = buildWalkNoticeText("sonnet", { ...STEP, direction: "improved" }, 0, WALK_529);
    expect(improved).toContain(
      "Capability note: deepseek-flash is stronger than the nominal Sonnet model."
    );
    const equivalent = buildWalkNoticeText(
      "sonnet",
      { ...STEP, direction: "lateral" },
      0,
      WALK_529
    );
    expect(equivalent).toContain("Capability is roughly equivalent to the nominal Sonnet model's.");
    for (const text of [improved, equivalent])
      for (const re of BANNED) expect(text).not.toMatch(re);
  });

  it("a #681 jumped walk names the cascade that served, under the client's role", () => {
    const text = buildWalkNoticeText("opus", STEP, 0, WALK_529, "sonnet");
    expect(text).toContain("the 1st fallback of the `sonnet` cascade (context re-route #681)");
    // The nominal that did not serve is the WALKED cascade's, not the client's.
    expect(text).toContain("The nominal Sonnet model did not serve this request");
    expect(text).toContain("weaker than the nominal Sonnet model");
  });

  it("the operator's step note rides after the tail", () => {
    const text = buildWalkNoticeText(
      "sonnet",
      { ...STEP, note: "Extended thinking is disabled on this target." },
      0,
      WALK_529
    );
    expect(text.endsWith("Extended thinking is disabled on this target.")).toBe(true);
  });

  it("every channel reads the same text — the non-streamed builder returns the walk text, never the armed form", () => {
    const ctx = {};
    recordServedStepForNotices(ctx, "sonnet", STEP, 0, undefined, undefined, { walk: WALK_529 });
    const rec = servedStepForNotices(ctx, "sonnet")!;
    const walkText = buildWalkNoticeText("sonnet", STEP, 0, WALK_529);
    expect(walkNoticeTextForAnonymous("sonnet", rec)).toBe(walkText);
    expect(consumeStreamNotice("sonnet", "walk-sess", undefined, rec)).toBe(walkText);
    // The condensation form describes an ARMED role ("the requests that follow
    // it are not being served by the nominal model") — false for a walk.
    const nonStreamed = buildFailoverNotice("sonnet", undefined, rec)!;
    expect(nonStreamed).toBe(walkText);
    expect(nonStreamed).not.toContain("requests that follow it");
    // No side effect on the recovery budget: the walk text is not a condensation.
    expect(buildFailoverNotice("sonnet", undefined, rec)).toBe(walkText);
  });

  it("a walk record outranks the recovery banner — and leaves the recovery's one-shot unspent", async () => {
    // A recovering role (nominal back) whose nominal answers an overload: the
    // walk serves THIS turn. "You are back on the nominal" would be false for
    // it, and taking the recovery one-shot here would spend it on a turn it
    // does not describe.
    const realNow = Date.now;
    let clock = 1_000_000;
    Date.now = () => clock;
    try {
      resetFailoverForTests({ ...OPUS_CASCADE, CLAUDISH_FAILOVER_AUTO: "1" });
      expect(armFailover("opus", "weekly wall")).toBe(true);
      clock += 11 * 60 * 1000;
      expect(isFailoverActive("opus")).toBe(false);
      onNominalSuccess("opus");
      expect(isRecovering("opus")).toBe(true);
      const served = await resolveTransientStep("opus");
      expect(served).not.toBeNull();
      const rec = {
        role: "opus" as const,
        step: served!.step,
        stepIndex: served!.stepIndex,
        walk: { triggerStatus: 529 },
      };
      const thisTurn = consumeStreamNotice("opus", "sess-recovering", undefined, rec)!;
      expect(thisTurn).toContain("for this request only");
      expect(thisTurn).not.toContain("back on the nominal");
      // The next turn, served by the nominal, still gets its recovery banner.
      expect(consumeStreamNotice("opus", "sess-recovering")).toContain("back on the nominal Opus");
    } finally {
      Date.now = realNow;
    }
  });

  it("#1522 — a walk at depth N does not consume the ARMED notice at depth N", () => {
    // Measured in the review of #1522: the nightly 1302 ladder walks to step 0;
    // the 5 h wall then arms that same step for the same session. With one shared
    // dedup space that session's only notice was the walk's "for this request
    // only", and the persistent substitution that followed was never announced.
    const ctx = {};
    recordServedStepForNotices(ctx, "sonnet", STEP, 0, undefined, undefined, { walk: WALK_529 });
    const walkText = consumeStreamNotice(
      "sonnet",
      "ladder-sess",
      undefined,
      servedStepForNotices(ctx, "sonnet")
    )!;
    expect(walkText).toContain("for this request only");

    expect(armFailover("sonnet", "HTTP 429 weekly limit")).toBe(true);
    recordServedStepForNotices(ctx, "sonnet", STEP, 0);
    const armed = consumeStreamNotice(
      "sonnet",
      "ladder-sess",
      undefined,
      servedStepForNotices(ctx, "sonnet")
    )!;
    expect(armed).toContain("temporarily exhausted");
    expect(armed).not.toContain("for this request only");
    // The armed notice keeps its OWN one-per-depth dedup.
    expect(
      consumeStreamNotice("sonnet", "ladder-sess", undefined, servedStepForNotices(ctx, "sonnet"))
    ).toBeNull();

    // The reverse order holds too: an armed depth does not swallow a walk.
    recordServedStepForNotices(ctx, "sonnet", { ...STEP, target: "s1@y" }, 1);
    expect(
      consumeStreamNotice("sonnet", "ladder-sess", undefined, servedStepForNotices(ctx, "sonnet"))
    ).toContain("temporarily exhausted");
    recordServedStepForNotices(
      ctx,
      "sonnet",
      { ...STEP, target: "s1@y" },
      1,
      undefined,
      undefined,
      { walk: WALK_529 }
    );
    expect(
      consumeStreamNotice("sonnet", "ladder-sess", undefined, servedStepForNotices(ctx, "sonnet"))
    ).toContain("for this request only");
  });

  // ── composition with #1840 (this line): the header channel of a NAMED session ──
  it("#1840 × #1515 — a NAMED session's header carries the walk notice on EVERY response, and writes no banner mark", () => {
    const ctx = {};
    recordServedStepForNotices(ctx, "sonnet", STEP, 0, undefined, undefined, { walk: WALK_529 });
    const rec = servedStepForNotices(ctx, "sonnet")!;
    const walkText = buildWalkNoticeText("sonnet", STEP, 0, WALK_529);
    // No dedup on the header channel — the #1840 rule, applied to a walk.
    expect(namedStreamNoticeTextForHeader("sonnet", "sess-hdr", undefined, rec)).toBe(walkText);
    expect(namedStreamNoticeTextForHeader("sonnet", "sess-hdr", undefined, rec)).toBe(walkText);
    // The header left the banner's dedup whole: the in-content banner still
    // fires once for that depth, and once only.
    expect(consumeStreamNotice("sonnet", "sess-hdr", undefined, rec)).toBe(walkText);
    expect(consumeStreamNotice("sonnet", "sess-hdr", undefined, rec)).toBeNull();
  });

  it("#1840 × #1515 — a walk record outranks the recovery note on the header channel too, one-shot unspent", async () => {
    const realNow = Date.now;
    let clock = 1_000_000;
    Date.now = () => clock;
    try {
      resetFailoverForTests({ ...OPUS_CASCADE, CLAUDISH_FAILOVER_AUTO: "1" });
      expect(armFailover("opus", "weekly wall")).toBe(true);
      clock += 11 * 60 * 1000;
      onNominalSuccess("opus");
      expect(isRecovering("opus")).toBe(true);
      const served = await resolveTransientStep("opus");
      const rec = {
        role: "opus" as const,
        step: served!.step,
        stepIndex: served!.stepIndex,
        walk: { triggerStatus: 529 },
      };
      const thisTurn = namedStreamNoticeTextForHeader("opus", "sess-rec-hdr", undefined, rec)!;
      expect(thisTurn).toContain("for this request only");
      expect(thisTurn).not.toContain("back on the nominal");
      // The next turn, served by the nominal, still gets its recovery note.
      expect(namedStreamNoticeTextForHeader("opus", "sess-rec-hdr")).toContain(
        "back on the nominal Opus"
      );
    } finally {
      Date.now = realNow;
    }
  });

  it("#1840 × #1515 — a NON-walk record changes nothing on the header channel: silent while nothing is armed", () => {
    const ctx = {};
    recordServedStepForNotices(ctx, "sonnet", STEP, 0);
    expect(
      namedStreamNoticeTextForHeader(
        "sonnet",
        "sess-plain",
        undefined,
        servedStepForNotices(ctx, "sonnet")
      )
    ).toBeNull();
    // A record of ANOTHER role is not this request's substitution.
    const walkCtx = {};
    recordServedStepForNotices(walkCtx, "sonnet", STEP, 0, undefined, undefined, {
      walk: WALK_529,
    });
    expect(
      namedStreamNoticeTextForHeader(
        "opus",
        "sess-other",
        undefined,
        servedStepForNotices(walkCtx, "sonnet")
      )
    ).toBeNull();
  });
});

// ── #1124 — a WALK-MARK bench outlives the nominal's recovery ──────────────────
//
// Hub, 27/11: WALK-MARK (#1125) benched Kimi and Qwen correctly, but
// `onNominalSuccess` ends with `resetAllStepFailures` whenever no bucket wall
// remains, and on a bursting-but-healthy nominal that is every few seconds. The
// step's OWN plan wall was erased before the next walk, so every new 1302 burst
// re-paid the dead round-trip: Kimi's refusals tracked GLM's 1302 volume hour
// by hour, and fell to 1-2 an hour only while the glm bucket was itself walled
// (07:35-10:10Z), i.e. exactly while the reset was withheld. A walk-placed
// bench describes another meter than the nominal's, so a nominal success is no
// evidence against it. Pins (a)-(d), coordinator file 27b.
describe("#1124 — a WALK-MARK bench survives the nominal's recovery", () => {
  const realNow = Date.now;
  let clock = 1_000_000;
  /** Exactly what the WALK-MARK site passes (proxy-server.ts). */
  const WALK_MARK = { concrete: "qwen-token-plan@qwen3.8-max", walkMark: true } as const;

  beforeEach(() => {
    clock = 1_000_000;
    Date.now = () => clock;
    initFailover({ ...OPUS_CASCADE, CLAUDISH_FAILOVER_ACTIVE: "opus" });
  });
  afterEach(() => {
    Date.now = realNow;
  });

  it("(a) a walk-marked step is still benched after onNominalSuccess — the walk skips it", async () => {
    markStepFailed("opus", 0, "walk step 0 quota wall (402)", undefined, WALK_MARK);
    expect((await resolveTransientStep("opus"))?.stepIndex).toBe(1); // benched

    // No bucket is walled: this is the call that used to erase the bench.
    onNominalSuccess("opus");

    // RED before the fix: 0 — the dead step was servable again.
    expect((await resolveTransientStep("opus"))?.stepIndex).toBe(1);
    expect((await resolveTransientStep("opus"))?.step?.target).toBe("gc@glm-5.2");
  });

  it("(b) an ARMED-episode mark is still cleared by the nominal's recovery — unchanged", async () => {
    markStepFailed("opus", 0, "armed cascade: step 0 walled"); // an ordinary mark, no flag

    onNominalSuccess("opus");

    // Green BEFORE and AFTER the fix: only the walk's own bench outlives the
    // recovery, and an armed episode's marks go when the nominal is back.
    expect((await resolveTransientStep("opus"))?.stepIndex).toBe(0);
  });

  it("(b2) a mixed role keeps exactly the walk's bench — the armed mark goes, the walk mark stays", async () => {
    markStepFailed("opus", 0, "walk step 0 quota wall (402)", undefined, WALK_MARK);
    markStepFailed("opus", 1, "armed cascade: step 1 walled"); // an ordinary mark

    onNominalSuccess("opus");

    // First servable from 0: 1 means step 0 STILL binds and step 1 is clear.
    // 0 = the walk mark was erased too (the defect); 2 = the armed mark was
    // kept as well (the over-correction).
    expect((await resolveTransientStep("opus"))?.stepIndex).toBe(1);
  });

  it("(c) once its TTL expires a walk-marked step is servable again — the bench is not a pin", async () => {
    markStepFailed("opus", 0, "walk step 0 quota wall (402)", undefined, WALK_MARK);
    onNominalSuccess("opus");
    expect((await resolveTransientStep("opus"))?.stepIndex).toBe(1); // still benched

    clock += 11 * 60_000; // past the first rung (10 min)

    expect((await resolveTransientStep("opus"))?.stepIndex).toBe(0); // probeable again
    onNominalSuccess("opus"); // since #1631 the expired record is KEPT, still non-binding
    expect((await resolveTransientStep("opus"))?.stepIndex).toBe(0);
  });

  it("(c2) a walk mark whose TTL lapsed is KEPT — a later wall climbs the ladder", async () => {
    // #1631: this pin used to read "expired: dropped like any other record",
    // and the drop was the DEFECT: the episode count went with the record, so
    // `markStepFailed` saw `prev.count === 0` and wrote `count: 1` again —
    // the ladder `[10m, 30m, 1h, 4h, 24h]` never climbed and the step stayed
    // on rung 1 all day (hub, 09/12 21:10Z → 10/12 00:10Z: 49 + 39 SAME
    // episodes on the two dead steps, one single climb).
    //
    // The record is now kept whatever its TTL. That changes the COUNT of the
    // next episode, not the PROBABILITY of the step: an expired record is
    // already non-binding, so the step stays probeable exactly as before.
    markStepFailed("opus", 0, "walk step 0 quota wall (402)", undefined, WALK_MARK);
    onNominalSuccess("opus"); // still binding: the bench is kept
    clock += 11 * 60_000; // the first rung lapses
    onNominalSuccess("opus"); // expired: KEPT, with its count

    // A later wall on the same step is the NEXT episode of the kept count —
    // the second rung (30 min), not a fresh first one (10 min). Servability
    // alone cannot see this (the readers adjudicate by TTL at read time); the
    // re-probe horizon can.
    markStepFailed("opus", 0, "walk step 0 walled again", undefined, WALK_MARK);
    expect(earliestWalledReprobeAt("opus")!.getTime() - Date.now()).toBe(30 * 60_000);
  });

  it("(d) the ARMED resolution skips the walk-marked step the same way — one record, both readers", () => {
    markStepFailed("opus", 0, "walk step 0 quota wall (402)", undefined, WALK_MARK);
    onNominalSuccess("opus");
    // RED before the fix: 0 — an armed cascade would have re-paid the step.
    expect(resolveFailoverTarget("opus").stepIndex).toBe(1);
  });

  it("an armed death of the same step rewrites the record WITHOUT the flag — the latest death decides", async () => {
    markStepFailed("opus", 0, "walk step 0 quota wall (402)", undefined, WALK_MARK);
    markStepFailed("opus", 0, "armed cascade: step 0 walled"); // the walk flag is not sticky
    onNominalSuccess("opus");
    // The bench is now an ordinary one: the nominal's recovery clears it.
    expect((await resolveTransientStep("opus"))?.stepIndex).toBe(0);
  });
});

// ── #1631 — a WALK-MARK bench climbs its ladder ────────────────────────────────
//
// The bench's TTL condition was the defect (#1631). `resetAllStepFailures` kept
// a walk-marked record only while its TTL still bound, so the next nominal
// success — seconds later on a busy hub — replaced an EXPIRED record with
// `{ count: 0 }`, and the EPISODE COUNT went with it. `markStepFailed` then
// saw `prev.count === 0` and wrote `count: 1`: the ladder
// `[10m, 30m, 1h, 4h, 24h]` never climbed, and every walk re-paid the dead
// round-trip on that step, all day.
//
// Measured on the hub, 09/12 21:10Z → 10/12 00:10Z: sonnet[0] (Mistral GLM)
// and sonnet[1] (Kimi) took 49 and 39 SAME episodes on the 10-min rung; the
// single climb to 30 min happened inside the z.ai 1308 wall, when the nominal
// had no success to erase the record.
//
// The pins below read the ladder through the RE-PROBE HORIZON
// (`earliestWalledReprobeAt`), because that is what an operator reads: the
// readers themselves adjudicate servability by TTL at read time, so
// servability alone cannot see the count.
//
// Since #1826 the horizon can no longer tell a record KEPT whole from one erased
// with its count kept (`erasedCount`): (1b) and (4) below read the record itself
// (#1913).
describe("#1631 — a WALK-MARK bench climbs its ladder", () => {
  const realNow = Date.now;
  let clock = 1_000_000;
  const WALK_MARK = { concrete: "qwen-token-plan@qwen3.8-max", walkMark: true } as const;

  /** The bench's re-probe horizon, in minutes. */
  function horizonMin(): number {
    return (earliestWalledReprobeAt("opus")!.getTime() - Date.now()) / 60_000;
  }

  beforeEach(() => {
    clock = 1_000_000;
    Date.now = () => clock;
    initFailover({ ...OPUS_CASCADE, CLAUDISH_FAILOVER_ACTIVE: "opus" });
  });
  afterEach(() => {
    Date.now = realNow;
  });

  it("(1) an elapsed bench + a nominal success + a failed re-probe → count=2, ttl=30min", () => {
    markStepFailed("opus", 0, "walk step 0 quota wall (402)", undefined, WALK_MARK);
    clock += 11 * 60_000; // the 10-min rung lapses
    onNominalSuccess("opus"); // the nominal recovers — the record SURVIVES it

    // The step is probeable again: an EXPIRED record was never binding, so
    // nothing is walled and the horizon is empty. That is unchanged by the
    // fix — keeping the record changes the COUNT, not the probability.
    expect(earliestWalledReprobeAt("opus")).toBeUndefined();

    markStepFailed("opus", 0, "walk step 0 walled again", undefined, WALK_MARK);

    // RED before the fix: 10 (a fresh count=1 episode) — the ladder never
    // climbed and the step stayed on rung 1 all day.
    expect(horizonMin()).toBe(30);
  });

  // The two pins below were added on the v15 port (measured, mutant bench): since
  // #1826 an expired walk-mark record that went through the erasure path comes
  // back as a `gapErased` marker carrying `erasedCount` — the count survives the
  // wipe, so (c2) and (1)-(3) stay green with the TTL condition restored. What
  // the erasure path still betrays is the record's identity: an erased record is
  // announced (#1836 line), a KEPT one is not — and the guard is on its own,
  // independent of #1826's switch.
  it("(1b) the kept record is KEPT WHOLE — an ELAPSED walk mark is not erased: no [Failover] reset line (#1836)", () => {
    markStepFailed("opus", 0, "walk step 0 quota wall (402)", undefined, WALK_MARK);
    clock += 11 * 60_000; // the 10-min rung lapses
    const writes = captureStderr(() => onNominalSuccess("opus"));
    expect(writes.filter((w) => w.includes("[Failover] reset")).length).toBe(0);
  });

  it("(4) the guard owes nothing to #1826's switch: with CLAUDISH_FAILOVER_GAP_STAMP=0 an elapsed bench still climbs", () => {
    process.env.CLAUDISH_FAILOVER_GAP_STAMP = "0";
    try {
      markStepFailed("opus", 0, "walk step 0 quota wall (402)", undefined, WALK_MARK);
      clock += 11 * 60_000;
      onNominalSuccess("opus"); // with the switch off an expired non-walk record is wiped plain
      markStepFailed("opus", 0, "walk step 0 walled again", undefined, WALK_MARK);
      expect(horizonMin()).toBe(30); // the kept count — the walk-mark guard is not a gap marker
    } finally {
      delete process.env.CLAUDISH_FAILOVER_GAP_STAMP;
    }
  });

  it("(2) the ladder climbs to its last rung (24h) after five episodes", () => {
    const LADDER = [10, 30, 60, 240, 1440]; // BACKOFF_MS in minutes

    for (let episode = 0; episode < LADDER.length; episode++) {
      markStepFailed("opus", 0, `walk step 0 episode ${episode + 1}`, undefined, WALK_MARK);
      expect(horizonMin()).toBe(LADDER[episode]);
      // The bench lapses, then the nominal recovers — the case that used to
      // erase the count. The step is probeable again, but its COUNT survives.
      clock += (LADDER[episode] + 1) * 60_000;
      onNominalSuccess("opus");
    }

    // A sixth episode stays on the last rung (the ladder does not grow).
    markStepFailed("opus", 0, "walk step 0 episode 6", undefined, WALK_MARK);
    expect(horizonMin()).toBe(1440);
  });

  it("(3) the step's OWN success clears the bench to zero", () => {
    markStepFailed("opus", 0, "walk step 0 quota wall (402)", undefined, WALK_MARK);
    clock += 11 * 60_000;
    onNominalSuccess("opus");
    markStepFailed("opus", 0, "walk step 0 walled again", undefined, WALK_MARK);
    expect(horizonMin()).toBe(30); // the count had climbed

    // The step itself answers: its own success is the evidence that clears it.
    resetStepSuccess("opus", 0);

    markStepFailed("opus", 0, "walk step 0 walled after its own success", undefined, WALK_MARK);
    expect(horizonMin()).toBe(10); // back to the FIRST rung
  });
});

// ── #1826 — a disarm-probe gap erases the evidence ─────────────────────────────
//
// `onNominalSuccess` ends with `resetAllStepFailures` whenever no bucket wall
// is live. Each time an auto-arm's TTL elapses there is a gap of a few seconds
// (`DISARMED … → probing nominals`) in which exactly that holds: any nominal
// success of the role — a SIBLING bucket's included — then wipes an ARMED
// episode's records while its steps are still dead. Wiped to `{ count: 0 }`,
// a record read as "never failed": `resetStepSuccess` returned on `count === 0`,
// the step's next successes never wrote the #619 stamp, and the sessions
// pinned deeper rode the PAYG tail until they went idle. Hub 20/12
// 04:07:50→04:07:55Z: 8 pins held ~1 h 25 after step 2 served again — 697 PAYG
// requests, 3 sessions (issue #1826).
//
// The scenario below rebuilds that shape. The pinned session's bucket is
// glm-coding; the gap success is Terra's. `armFailover` voids the bucket's
// nominal stamp, so after the re-arm only the STEP plane can bring the pin
// back — which is why the hub saw `yielded — nominal recovered` at 05:30Z
// (the real recovery) and never a `#619` line in between.
describe("#1826 — a record wiped inside a disarm-probe gap still stamps #619 and keeps its ladder count", () => {
  const ENV = {
    CLAUDISH_FAILOVER_SONNET: "vllm@swift-1.5-27b>ds@deepseek-v4-flash>ds@deepseek-payg",
    CLAUDISH_FAILOVER_SONNET_LABEL: "swift>Flash>PAYG",
    CLAUDISH_FAILOVER_AUTO: "1",
  } as NodeJS.ProcessEnv;
  const GAP_BUCKET = "glm-coding";
  const realNow = Date.now;
  let clock = 1_000_000;

  /** The bench's re-probe horizon, in minutes (`earliestWalledReprobeAt`) —
   * the readers adjudicate servability by TTL at read time, so servability
   * alone cannot see the count (the #1631 lesson). */
  function reprobeHorizonMin(): number | undefined {
    const at = earliestWalledReprobeAt("sonnet");
    return at === undefined ? undefined : Math.round((at.getTime() - Date.now()) / 60_000);
  }

  /** The hub's 04:07Z minute: armed episode → a session pinned to the PAYG tail
   * (steps 0 and 1 died) → the arm TTL elapses (DISARMED, probing nominals) → a
   * SIBLING bucket's nominal success inside the gap (`resetAllStepFailures`) →
   * the re-arm 2 s later → step 0's re-probe fails again → step 1's FIRST
   * success since the gap reset. Leaves the pin on step 2 and the grace running. */
  function disarmGap(): void {
    expect(armFailover("sonnet", "walled", GAP_BUCKET)).toBe(true); // armed — 10-min TTL
    expect(resolveFailoverTargetForSession("sonnet", "sess-GAP", GAP_BUCKET).stepIndex).toBe(0); // pinned to step 0
    markStepFailed("sonnet", 0, "step 0 walled"); // count 1, bench 10 min
    expect(resolveFailoverTargetForSession("sonnet", "sess-GAP", GAP_BUCKET).stepIndex).toBe(1); // advances, re-pins at 1
    markStepFailed("sonnet", 1, "step 1 walled"); // count 1, bench 10 min
    expect(resolveFailoverTargetForSession("sonnet", "sess-GAP", GAP_BUCKET).stepIndex).toBe(2); // the PAYG tail
    expect(getSessionDwellPinForTests("sonnet", "sess-GAP")?.stepIndex).toBe(2);
    // The session keeps talking across the arm TTL — each resolve renews the
    // pin. An idle pin would lapse on its own, which is not the defect: the
    // riders were the fleet's busiest sessions.
    for (let i = 0; i < 3; i++) {
      clock += 3 * 60 * 1000;
      expect(resolveFailoverTargetForSession("sonnet", "sess-GAP", GAP_BUCKET).stepIndex).toBe(2);
    }
    clock += 7 * 60 * 1000 + 1_000; // +10 min: the arm TTL elapses → the gap opens
    onNominalSuccess("sonnet", "terra"); // a SIBLING bucket's success, inside the gap → resetAllStepFailures
    expect(armFailover("sonnet", "still refused", GAP_BUCKET)).toBe(true); // re-armed
    markStepFailed("sonnet", 0, "step 0 still walled"); // step 0's re-probe fails again
    clock += 2_000;
    resetStepSuccess("sonnet", 1); // step 1 serves again — its FIRST success since the gap reset
  }

  beforeEach(() => {
    clock = 1_000_000;
    Date.now = () => clock;
    initFailover(ENV);
  });
  afterEach(() => {
    Date.now = realNow;
    delete process.env.CLAUDISH_FAILOVER_GAP_STAMP;
  });

  it("#1826: a mark erased inside a disarm gap still stamps the step's first success — the pin yields", () => {
    let back = { step: null, stepIndex: -99 } as ReturnType<typeof resolveFailoverTargetForSession>;
    const writes = captureStderr(() => {
      disarmGap();
      expect(resolveFailoverTargetForSession("sonnet", "sess-GAP", GAP_BUCKET).stepIndex).toBe(2); // inside the grace: held
      clock += 60_000;
      expect(resolveFailoverTargetForSession("sonnet", "sess-GAP", GAP_BUCKET).stepIndex).toBe(2);
      clock += 61_000; // the grace (2 min) has elapsed
      back = resolveFailoverTargetForSession("sonnet", "sess-GAP", GAP_BUCKET);
    });
    // The wipe itself is unchanged — both steps were probeable again at once —
    // and the ladder crossed the gap: step 0's re-probe is its SECOND episode.
    expect(
      writes.some((w) => w.includes("step sonnet[0] (swift) walled — count=2 ttl=30min"))
    ).toBe(true);
    expect(back.stepIndex).toBe(1); // RED before the fix: 2 — the stamp was never written
    expect(back.step?.target).toBe("ds@deepseek-v4-flash");
    expect(getSessionDwellPinForTests("sonnet", "sess-GAP")?.stepIndex).toBe(1); // re-pinned there
    const yields = writes.filter(
      (w) => w.includes("DWELL sonnet") && w.includes("yielded — step 1 (Flash) recovered")
    );
    expect(yields.length).toBe(1); // the #619 line the hub never logged
  });

  it("#1826: two marks separated by a gap reset climb the ladder — they do not restart at 1", () => {
    captureStderr(() => {
      markStepFailed("sonnet", 0, "dead"); // count 1, bench 10 min
      clock += 10 * 60 * 1000 + 1; // the bench elapsed
      markStepFailed("sonnet", 0, "dead again"); // count 2, bench 30 min — a new episode
      clock += 30 * 60 * 1000 + 1;
      resetAllStepFailures("sonnet"); // the gap
    });
    expect(reprobeHorizonMin()).toBeUndefined(); // wiped = probeable, exactly as before the fix
    const writes = captureStderr(() => markStepFailed("sonnet", 0, "dead at the re-arm probe"));
    expect(writes.some((w) => w.includes("step sonnet[0] (swift) walled — count=3"))).toBe(true); // RED before: count=1
    expect(reprobeHorizonMin()).toBe(60); // the third rung, not the first
    // The step's OWN success clears everything — the kept count included.
    captureStderr(() => resetStepSuccess("sonnet", 0));
    captureStderr(() => markStepFailed("sonnet", 0, "dead after its own success"));
    expect(reprobeHorizonMin()).toBe(10); // back to the FIRST rung
  });

  it("#1826 (#625 holds): a step that NEVER failed still never stamps — across a gap reset too", () => {
    const writes = captureStderr(() => {
      expect(armFailover("sonnet", "wall")).toBe(true);
      // Pins at step 1 because THIS request skipped step 0 (#431) — step 0 never failed.
      expect(
        resolveFailoverTargetForSession("sonnet", "sess-N", undefined, new Set([0])).stepIndex
      ).toBe(1);
      markStepFailed("sonnet", 2, "payg walled"); // another step's record, so the reset has something to erase
      resetAllStepFailures("sonnet"); // the gap
      // Review R-A3: the stamp must POST-DATE the pin, or `stamp <= pinnedAt`
      // alone would keep this test green with the #625 guard removed (mutant MP).
      clock += 60_000;
      resetStepSuccess("sonnet", 0); // step 0 serves — it never had a record, erased or not
    });
    expect(getSessionDwellPinForTests("sonnet", "sess-N")?.stepIndex).toBe(1);
    clock += 3 * 60 * 1000; // past the grace
    expect(resolveFailoverTargetForSession("sonnet", "sess-N").stepIndex).toBe(1); // held — nothing to yield to
    expect(writes.filter((w) => w.includes("yielded")).length).toBe(0);
  });

  it("#1826: kill switch CLAUDISH_FAILOVER_GAP_STAMP=0 restores the pre-fix behavior", () => {
    process.env.CLAUDISH_FAILOVER_GAP_STAMP = "0";
    try {
      const writes = captureStderr(() => {
        disarmGap();
        // Each resolve renews the pin — the session keeps talking, so only the
        // #619 branch (never an expired dwell) can move it.
        expect(resolveFailoverTargetForSession("sonnet", "sess-GAP", GAP_BUCKET).stepIndex).toBe(2); // inside the grace
        clock += 60_000;
        expect(resolveFailoverTargetForSession("sonnet", "sess-GAP", GAP_BUCKET).stepIndex).toBe(2);
        clock += 61_000; // the grace (2 min) has elapsed
        expect(resolveFailoverTargetForSession("sonnet", "sess-GAP", GAP_BUCKET).stepIndex).toBe(2); // still held — never yields
      });
      expect(
        writes.some((w) => w.includes("step sonnet[0] (swift) walled — count=1 ttl=10min"))
      ).toBe(true); // the ladder restarted
      expect(writes.filter((w) => w.includes("yielded — step")).length).toBe(0);
    } finally {
      delete process.env.CLAUDISH_FAILOVER_GAP_STAMP;
    }
  });

  // ── #1826 review pins (ai-01, comment 7892793335; requested by the merger's CR 7893258722) ──
  // Each one fails under its own mutant on the head it was proposed against.

  // R-A1 — kills MI. The erased record is left whole by a second reset.
  it("#1826 (review): two resets with NO mark and NO success between keep the count", () => {
    captureStderr(() => {
      markStepFailed("sonnet", 0, "dead"); // count 1
      clock += 10 * 60 * 1000 + 1;
      markStepFailed("sonnet", 0, "dead again"); // count 2
      resetAllStepFailures("sonnet"); // erasedCount 2
      clock += 5 * 60 * 1000;
      resetAllStepFailures("sonnet"); // left whole
    });
    expect(reprobeHorizonMin()).toBeUndefined(); // still non-binding
    const writes = captureStderr(() => markStepFailed("sonnet", 0, "re-probe after two resets"));
    expect(writes.filter((w) => w.includes("step sonnet[0] (swift) walled")).length).toBe(1);
    expect(writes.some((w) => w.includes("step sonnet[0] (swift) walled — count=3"))).toBe(true);
  });

  // R-A2 — kills MN. The SECOND step-0 line is the one that speaks.
  it("#1826 (review): with the switch OFF the ladder restarts at the re-arm probe", () => {
    process.env.CLAUDISH_FAILOVER_GAP_STAMP = "0";
    try {
      const writes = captureStderr(() => {
        disarmGap();
      });
      const step0 = writes.filter((w) => w.includes("step sonnet[0] (swift) walled"));
      expect(step0.length).toBe(2);
      expect(step0[1]).toContain("count=1 ttl=10min (step 0 still walled)");
    } finally {
      delete process.env.CLAUDISH_FAILOVER_GAP_STAMP;
    }
  });

  // ── #1836 — review note 6: the reset says so, once, with the role and the count.
  it("#1836: a reset that erases records logs ONE [Failover] line (role + count); a reset with nothing to erase logs none", () => {
    const none = captureStderr(() => resetAllStepFailures("sonnet")); // no record at all
    expect(none.filter((w) => w.includes("[Failover] reset")).length).toBe(0);
    captureStderr(() => {
      markStepFailed("sonnet", 0, "dead"); // count 1 → erased
      markStepFailed("sonnet", 1, "dead"); // count 1 → erased
    });
    const writes = captureStderr(() => resetAllStepFailures("sonnet"));
    const lines = writes.filter((w) => w.includes("[Failover] reset"));
    expect(lines.length).toBe(1); // exactly one, for TWO erased records
    expect(lines[0]).toContain("reset sonnet: erased 2 step records");
    // Nothing left to erase (both records are already `gapErased`, left
    // whole) → no line.
    const again = captureStderr(() => resetAllStepFailures("sonnet"));
    expect(again.filter((w) => w.includes("[Failover] reset")).length).toBe(0);
  });

  // #1836 (ai-01 first-reader review 7902601956, proposed): the count is
  // RECORDS erased — not episodes, and a walk-mark record is kept and never
  // counted; the switch-off wipe leaves no marker and says nothing; ONE record
  // is singular.
  it("#1836 (review): erased counts records, not episodes nor walk-marks; switch off says nothing; one record is singular", () => {
    captureStderr(() => {
      markStepFailed("sonnet", 0, "dead"); // count 1
      clock += 10 * 60 * 1000 + 1;
      markStepFailed("sonnet", 0, "dead again"); // count 2 — a second EPISODE, still ONE record
      markStepFailed("sonnet", 1, "dead"); // count 1 — a second record
      markStepFailed("sonnet", 2, "plan wall", undefined, { walkMark: true }); // kept, never counted
    });
    const writes = captureStderr(() => resetAllStepFailures("sonnet"));
    const lines = writes.filter((w) => w.includes("[Failover] reset"));
    expect(lines.length).toBe(1);
    expect(lines[0]).toContain(
      "[Failover] reset sonnet: erased 2 step records — gapErased marker left (count kept)"
    );
    // ONE record erased → the singular.
    const one = captureStderr(() => {
      markStepFailed("sonnet", 1, "dead");
      resetAllStepFailures("sonnet");
    });
    expect(one.filter((w) => w.includes("[Failover] reset")).map((w) => w.trim())).toEqual([
      "[claudish] [Failover] reset sonnet: erased 1 step record — gapErased marker left (count kept)",
    ]);
    // Switch OFF: no marker is left, so nothing is said.
    process.env.CLAUDISH_FAILOVER_GAP_STAMP = "0";
    try {
      const off = captureStderr(() => {
        markStepFailed("sonnet", 1, "dead");
        resetAllStepFailures("sonnet");
      });
      expect(off.filter((w) => w.includes("[Failover] reset")).length).toBe(0);
    } finally {
      delete process.env.CLAUDISH_FAILOVER_GAP_STAMP;
    }
  });
});

// ── #1883 — a wall that is a window of a few hours stays on the first rung ────
//
// Hub 2026-12-22: Kimi walled its 5-hour window at 06:03Z, the body named no
// date, the ladder went 10 → 30 → 60 → 240 min and closed the step until 11:44Z
// while a direct call answered 200 at 11:30Z. The overflow was served by PAYG.
describe("#1883 — a short rolling window never climbs the ladder", () => {
  const realNow = Date.now;
  let clock = 1_000_000;
  const SHORT = { shortWindow: true } as const;
  const KIMI_5H_WALL =
    '{"error":{"type":"invalid_request_error","message":"You\'ve reached your 5-hour usage limit. Your quota will reset when the current 5-hour window ends. To continue now, purchase extra usage or upgrade your plan: https://www.kimi.com/membership/subscription?tab=quota"}}';

  /** The bench's re-probe horizon, in minutes. */
  function horizonMin(): number {
    return (earliestWalledReprobeAt("opus")!.getTime() - Date.now()) / 60_000;
  }

  beforeEach(() => {
    clock = 1_000_000;
    Date.now = () => clock;
    initFailover({ ...OPUS_CASCADE, CLAUDISH_FAILOVER_ACTIVE: "opus" });
  });
  afterEach(() => {
    Date.now = realNow;
    delete process.env.CLAUDISH_FAILOVER_SHORT_WINDOW;
  });

  it("reads the two wordings the providers send, and only a window of a few hours", () => {
    expect(namesShortWindow(KIMI_5H_WALL)).toBe(true);
    expect(
      namesShortWindow(
        "Usage limit reached for 5 hour. Your limit will reset at 2026-12-22 20:38:24"
      )
    ).toBe(true);
    expect(namesShortWindow("You've reached your 12-hour usage limit.")).toBe(true);
    // Longer meters keep the exponential ladder.
    expect(namesShortWindow("You've reached your 24-hour usage limit.")).toBe(false);
    expect(namesShortWindow("You've reached your 0-hour usage limit.")).toBe(false);
    expect(namesShortWindow("You've reached your weekly (7-day) usage limit.")).toBe(false);
    expect(
      namesShortWindow(
        "Your token-plan 1-month quota has been exhausted. The quota will reset at 01-11 16:00:00 UTC."
      )
    ).toBe(false);
    // An hour count in prose is not a window.
    expect(namesShortWindow("Too many requests, try again in 2 hours.")).toBe(false);
    expect(namesShortWindow("")).toBe(false);
  });

  it("the kill switch is read on every call", () => {
    process.env.CLAUDISH_FAILOVER_SHORT_WINDOW = "0";
    expect(namesShortWindow(KIMI_5H_WALL)).toBe(false);
    process.env.CLAUDISH_FAILOVER_SHORT_WINDOW = "";
    expect(namesShortWindow(KIMI_5H_WALL)).toBe(true);
  });

  it("every refused re-probe of the same window benches 10 min (was 10, 30, 60, 240)", () => {
    for (let probe = 0; probe < 6; probe++) {
      markStepFailed("opus", 0, `5-hour window, probe ${probe + 1}`, undefined, SHORT);
      expect(horizonMin()).toBe(10);
      expect(resolveFailoverTarget("opus").stepIndex).toBe(1);
      clock += 10 * 60_000;
      expect(resolveFailoverTarget("opus").stepIndex).toBe(0); // probeable again
    }
  });

  it("control: the same six refusals without the flag climb the ladder", () => {
    for (const rung of [10, 30, 60, 240, 1440, 1440]) {
      markStepFailed("opus", 0, "silent wall");
      expect(horizonMin()).toBe(rung);
      clock += rung * 60_000;
    }
  });

  it("thirty refused probes of one window leave the NEXT unrelated failure on rung 2, not on the 24 h cap", () => {
    for (let probe = 0; probe < 30; probe++) {
      markStepFailed("opus", 0, "5-hour window", undefined, SHORT);
      clock += 10 * 60_000;
    }
    markStepFailed("opus", 0, "HTTP 502", undefined, { nonQuota: true });
    expect(horizonMin()).toBe(30);
  });

  it("a count climbed by another class is kept, and still bounded to 10 min by the flag", () => {
    markStepFailed("opus", 0, "silent wall");
    clock += 10 * 60_000;
    markStepFailed("opus", 0, "silent wall");
    clock += 30 * 60_000;
    markStepFailed("opus", 0, "5-hour window", undefined, SHORT);
    expect(horizonMin()).toBe(10);
    clock += 10 * 60_000;
    markStepFailed("opus", 0, "silent wall"); // count 2 was kept → rung 3
    expect(horizonMin()).toBe(60);
  });

  it("a reset the body names still holds the step until that instant", () => {
    markStepFailed("opus", 0, "GLM window", new Date(clock + 3 * 3600_000), SHORT);
    expect(horizonMin()).toBe(180);
    clock += 2 * 3600_000;
    expect(resolveFailoverTarget("opus").stepIndex).toBe(1); // held, 10 min long gone
    clock += 3600_000;
    expect(resolveFailoverTarget("opus").stepIndex).toBe(0);
  });

  it("a NON-quota death never takes the flag, whatever its body says", () => {
    markStepFailed("opus", 0, "HTTP 500", undefined, { nonQuota: true, shortWindow: true });
    clock += 10 * 60_000;
    markStepFailed("opus", 0, "HTTP 500", undefined, { nonQuota: true, shortWindow: true });
    expect(horizonMin()).toBe(30);
  });
});

// #1825 (ported from main #1900, lot A of #641) — the recovery-yield record's
// bounds, and its composition with the #1826 gap reset. The route pins Y1–Y4
// (proxy-server-dwell-pin-route.test.ts) cover the cooldown itself; these drive
// the module directly so the record can be filled (513 sessions) at one instant
// and the eviction order read back through the cooldown.
describe("#1825 — the recovery-yield record is bounded (512 per role)", () => {
  const ENV = {
    CLAUDISH_FAILOVER_SONNET: "s0-ep@fake-s0>s1-ep@fake-s1",
    CLAUDISH_FAILOVER_AUTO: "1",
    CLAUDISH_FAILOVER_RECOVERY_GRACE_MS: "1",
    CLAUDISH_FAILOVER_YIELD_COOLDOWN_MS: "3600000", // 1 h — the clock moves 11 min per batch
  } as NodeJS.ProcessEnv;
  const realNow = Date.now;
  let clock = 1_000_000;

  beforeEach(() => {
    clock = 1_000_000;
    Date.now = () => clock;
    initFailover(ENV);
  });
  afterEach(() => {
    Date.now = realNow;
  });

  /** Arm, pin every listed session at step 0, serve the nominal past the
   * grace: each session the cooldown allows yields NOW, a few ms apart, in the
   * order given. Returns each session's stepIndex: -1 = yielded (recorded),
   * 0 = held by the cooldown (its record is still live). */
  function yieldBatch(sessions: string[]): number[] {
    expect(armFailover("sonnet", "wall")).toBe(true);
    for (const s of sessions) {
      expect(resolveFailoverTargetForSession("sonnet", s).stepIndex).toBe(0);
    }
    clock += 9 * 60_000; // one resolve renews the pin for a full dwell
    for (const s of sessions) {
      expect(resolveFailoverTargetForSession("sonnet", s).stepIndex).toBe(0);
    }
    clock += 2 * 60_000; // +11 min: the wall TTL (10 min) elapsed, the pins live (until +19)
    onNominalSuccess("sonnet");
    clock += 2; // past the 1 ms grace
    const out = sessions.map((s) => {
      const stepIndex = resolveFailoverTargetForSession("sonnet", s).stepIndex;
      clock += 1;
      return stepIndex;
    });
    // The first onNominalSuccess probed the expired wall (isFailoverActive →
    // isBucketWalled), which records the disarm escalation AFTER the success
    // cleared it — a second success clears it again, so the next batch arms
    // for the base 10 min instead of the escalated 20.
    onNominalSuccess("sonnet");
    return out;
  }

  it("513 sessions: the oldest record is evicted at the cap, the rest stay held", () => {
    const sessions = Array.from({ length: 513 }, (_, i) => `cap-${String(i).padStart(3, "0")}`);
    expect(yieldBatch(sessions).every((i) => i === -1)).toBe(true); // 513 yields → 512 kept

    // cap-512, recorded last, is still held; cap-000, the oldest, was evicted
    // and yields again even inside the 1 h cooldown — its re-record evicts
    // cap-001, now the oldest, while cap-512 stays.
    expect(yieldBatch(["cap-512"])).toEqual([0]);
    expect(yieldBatch(["cap-000"])).toEqual([-1]);
    expect(yieldBatch(["cap-001"])).toEqual([-1]);
    expect(yieldBatch(["cap-512"])).toEqual([0]);
  });

  it("a re-recorded session moves to the end of the eviction order — it is not the one evicted", () => {
    expect(yieldBatch(["sess-A"])).toEqual([-1]); // recorded
    clock += 3_600_000; // past A's 1 h cooldown
    expect(yieldBatch(["sess-X", "sess-A"])).toEqual([-1, -1]); // X recorded, then A RE-recorded
    const fillers = Array.from({ length: 510 }, (_, i) => `fill-${String(i).padStart(3, "0")}`);
    expect(yieldBatch(fillers).every((i) => i === -1)).toBe(true); // 512 entries — at the cap
    expect(yieldBatch(["sess-Z"])).toEqual([-1]); // the 513th → evicts the oldest entry

    // With the refresh the oldest is sess-X (recorded before A's re-record) →
    // evicted; sess-A stays on record → held by the cooldown. Without it A
    // would still be first and be the one evicted: both expectations flip.
    expect(yieldBatch(["sess-A"])).toEqual([0]);
    expect(yieldBatch(["sess-X"])).toEqual([-1]);
  });
});

describe("#1825 × #1826 — the cooldown covers a recovery yield after a gap reset", () => {
  const ENV = {
    CLAUDISH_FAILOVER_SONNET: "s0-ep@fake-s0>s1-ep@fake-s1>s2-ep@fake-s2",
    CLAUDISH_FAILOVER_AUTO: "1",
    CLAUDISH_FAILOVER_RECOVERY_GRACE_MS: "1",
    CLAUDISH_FAILOVER_YIELD_COOLDOWN_MS: "3600000",
  } as NodeJS.ProcessEnv;
  const BUCKET = "glm-coding";
  const realNow = Date.now;
  let clock = 1_000_000;

  beforeEach(() => {
    clock = 1_000_000;
    Date.now = () => clock;
    initFailover(ENV);
  });
  afterEach(() => {
    Date.now = realNow;
  });

  /** A first recorded yield for `session`: armed on BUCKET, pinned at step 0,
   * the wall's TTL lapses, the nominal's recovery is served → the session
   * yields to the nominal and is on record. Returns the instant of the yield. */
  function firstYield(session: string): number {
    expect(armFailover("sonnet", "walled", BUCKET)).toBe(true);
    expect(resolveFailoverTargetForSession("sonnet", session, BUCKET).stepIndex).toBe(0);
    clock += 9 * 60_000;
    expect(resolveFailoverTargetForSession("sonnet", session, BUCKET).stepIndex).toBe(0); // renew
    clock += 2 * 60_000; // +11 min: the wall TTL (10 min) elapsed
    onNominalSuccess("sonnet", BUCKET);
    clock += 2; // past the 1 ms grace
    expect(resolveFailoverTargetForSession("sonnet", session, BUCKET).stepIndex).toBe(-1);
    // Clears the disarm escalation the probe inside the first success recorded
    // (isBucketWalled on the expired wall) — the next arm is a base-TTL wall.
    onNominalSuccess("sonnet", BUCKET);
    return clock;
  }

  it("a session that yielded less than one cooldown ago stays on its step after a gap reset; it yields once the cooldown elapses", () => {
    const session = "sess-comp";
    const recordedAt = firstYield(session);
    expect(getSessionDwellPinForTests("sonnet", session)).toBeNull();

    // The walled episode of #1826 in the same bucket: pinned at 0, walks to 1, then the PAYG tail.
    expect(armFailover("sonnet", "walled", BUCKET)).toBe(true);
    expect(resolveFailoverTargetForSession("sonnet", session, BUCKET).stepIndex).toBe(0);
    markStepFailed("sonnet", 0, "step 0 walled");
    expect(resolveFailoverTargetForSession("sonnet", session, BUCKET).stepIndex).toBe(1);
    markStepFailed("sonnet", 1, "step 1 walled");
    expect(resolveFailoverTargetForSession("sonnet", session, BUCKET).stepIndex).toBe(2);
    expect(getSessionDwellPinForTests("sonnet", session)?.stepIndex).toBe(2);

    // Ride the tail across the arm TTL (each resolve renews the pin) → the gap opens.
    for (let i = 0; i < 3; i++) {
      clock += 3 * 60_000;
      expect(resolveFailoverTargetForSession("sonnet", session, BUCKET).stepIndex).toBe(2);
    }
    clock += 7 * 60_000 + 1_000; // +10 min: the arm TTL elapsed
    onNominalSuccess("sonnet", "terra"); // a sibling bucket's success inside the gap → resetAllStepFailures
    expect(armFailover("sonnet", "still refused", BUCKET)).toBe(true);
    markStepFailed("sonnet", 0, "step 0 still walled");
    clock += 2_000;
    resetStepSuccess("sonnet", 1); // step 1's FIRST success since the gap → the #619 stamp lands (#1826)

    // Past the grace the yield WOULD fire (#1826's own pin proves it) — the
    // cooldown holds it: same instant, inside the 1 h window since recordedAt.
    clock += 2;
    expect(clock - recordedAt).toBeLessThan(3_600_000);
    expect(resolveFailoverTargetForSession("sonnet", session, BUCKET).stepIndex).toBe(2);
    expect(getSessionDwellPinForTests("sonnet", session)?.stepIndex).toBe(2);

    // The pin stays live (renewed every 8 min) while the cooldown runs out.
    for (;;) {
      const next = clock + 8 * 60_000;
      if (next - recordedAt >= 3_600_000) break;
      clock = next;
      expect(resolveFailoverTargetForSession("sonnet", session, BUCKET).stepIndex).toBe(2);
    }
    clock = recordedAt + 3_600_000; // the cooldown's edge — the pin (renewed) is still live
    clock += 2;
    // Re-armed (a yield re-resolves; the walk must be live), step 0 still down:
    // the yield lands on the recovered step 1 and re-pins there.
    markStepFailed("sonnet", 0, "step 0 still walled");
    expect(armFailover("sonnet", "still refused", BUCKET)).toBe(true);
    const back = resolveFailoverTargetForSession("sonnet", session, BUCKET);
    expect(back.stepIndex).toBe(1);
    expect(getSessionDwellPinForTests("sonnet", session)?.stepIndex).toBe(1);
  });
});

// #822 — Z.AI announces its reset in UTC+8. MEASURED 2026-11-02 (hub, three wall
// episodes): the offset is ~8h00, UTC and UTC+1 refuted outright. The parser
// tries the UTC+8 reading only when the UTC reading fails its plausibility
// guard, and the guard judges the shifted value too — a body that really were
// UTC yields a past instant, is declined, and today's backoff applies
// unchanged. Kill switch `CLAUDISH_FAILOVER_RESET_TZ_CANDIDATES=0`.
//
// Port note (v15): this branch's `docs/reference/budget-failover.md` and
// `docker-compose.yml` already carried #822's measurement, its section and its
// kill-switch line — the CODE had not been ported. It comes here, with #875
// (the wall that consumes the parsed reset) and #1905 (the native headers that
// announce one).
describe("#822 — the UTC+8 candidate reads Z.AI's reset", () => {
  const realNow = Date.now;
  let clock = 0;

  beforeEach(() => {
    Date.now = () => clock;
  });
  afterEach(() => {
    Date.now = realNow;
  });

  it("accepts a reset further off than its window via the UTC+8 candidate — Z.AI means Shanghai", () => {
    clock = Date.UTC(1970, 0, 1, 0, 16, 40);
    // 12h ahead while the body says the window is 5h: impossible under UTC, exact
    // shape of the production 1308 corpus (8-12h ahead, PR #822). The shifted
    // reading lands 4h ahead — inside the window the body itself states.
    const got = parseResetAtFromBody(
      '{"error":{"code":"1308","message":"Usage limit reached for 5 hour. Your limit will reset at 1970-01-01 12:16:40"}}'
    );
    expect(got?.getTime()).toBe(clock + 4 * 3600_000);
  });

  it("declines a reset implausible under BOTH readings (3 days ahead of a 5h window)", () => {
    clock = Date.UTC(1970, 0, 1, 0, 16, 40);
    const got = parseResetAtFromBody(
      '{"error":{"code":"1308","message":"Usage limit reached for 5 hour. Your limit will reset at 1970-01-04 03:16:40"}}'
    );
    expect(got).toBeUndefined();
  });

  it("parses the real 2026-11-02 Z.AI bodies at announced − 8h", () => {
    const pad = (n: number) => String(n).padStart(2, "0");
    // [refusal h:m:s, announced reset h:m:s] — all three agree on exactly 8h.
    const cases: Array<[[number, number, number], [number, number, number]]> = [
      [
        [2, 38, 58],
        [10, 56, 47],
      ],
      [
        [8, 16, 12],
        [16, 19, 6],
      ],
      [
        [13, 27, 6],
        [21, 56, 50],
      ],
    ];
    for (const [[rh, rm, rs], [xh, xm, xs]] of cases) {
      clock = Date.UTC(2026, 10, 2, rh, rm, rs);
      const body = `{"error":{"code":"1308","message":"Usage limit reached for 5 hour. Your limit will reset at 2026-11-02 ${pad(xh)}:${pad(xm)}:${pad(xs)}"}}`;
      expect(parseResetAtFromBody(body)?.getTime()).toBe(Date.UTC(2026, 10, 2, xh - 8, xm, xs));
    }
  });

  it("kill switch CLAUDISH_FAILOVER_RESET_TZ_CANDIDATES=0 restores the UTC-only reading", () => {
    initFailover({ CLAUDISH_FAILOVER_RESET_TZ_CANDIDATES: "0" } as NodeJS.ProcessEnv);
    clock = Date.UTC(2026, 10, 2, 2, 38, 58);
    const body =
      '{"error":{"code":"1308","message":"Usage limit reached for 5 hour. Your limit will reset at 2026-11-02 10:56:47"}}';
    expect(parseResetAtFromBody(body)).toBeUndefined();
    initFailover({} as NodeJS.ProcessEnv);
  });

  it("resetFailoverForTests() with no env restores the parser switch, so one test's kill switch cannot leak", () => {
    // The switch is restored only in resetFailoverForTests's no-env branch — a
    // describe's initFailover({"…": "0"}) must not reach the next one. Read the
    // no-arg reset DIRECTLY: any later initFailover() re-reads the switch, so a
    // probe that inits again afterwards would pass even with the restore removed.
    // The real 02/11 body, read through the candidate (announced − 8h).
    clock = Date.UTC(2026, 10, 2, 2, 38, 58);
    const body =
      '{"error":{"code":"1308","message":"Usage limit reached for 5 hour. Your limit will reset at 2026-11-02 10:56:47"}}';
    initFailover({ CLAUDISH_FAILOVER_RESET_TZ_CANDIDATES: "0" } as NodeJS.ProcessEnv);
    expect(parseResetAtFromBody(body)).toBeUndefined(); // the switch bites
    resetFailoverForTests(); // no env: the no-arg reset the file's own beforeEach runs
    expect(parseResetAtFromBody(body)?.getTime()).toBe(clock + 17 * 60_000 + 49 * 1000);
  });

  it("a rules-only warm-up after the no-arg reset cannot inherit a leaked wall switch", () => {
    // Bench A9 — this is the path that makes the restore line load-bearing.
    // ensureFailoverRulesLoaded() (#993, the MCP read surface) re-populates
    // `rules` and `autoArmEnabled` WITHOUT touching wallTtlFromReset: it is not
    // initFailover(). So after resetFailoverForTests() with no env, a warm-up +
    // armFailover() reads whatever the switch was left at — if the reset failed
    // to restore it, a kill switch from a previous describe would leak into
    // every later arm and silence the #875 shortening.
    const atArm = Date.UTC(2026, 10, 2, 2, 38, 58);
    const resetAt = new Date(atArm + 4 * 60_000);
    clock = atArm;
    initFailover({
      CLAUDISH_FAILOVER_SONNET: "ds@deepseek-v4-flash",
      CLAUDISH_FAILOVER_AUTO: "1",
      CLAUDISH_FAILOVER_ARM_AFTER: "1",
      CLAUDISH_FAILOVER_WALL_TTL_FROM_RESET: "0", // the switch OFF
    } as NodeJS.ProcessEnv);
    expect(armFailover("sonnet", "wall", "*", resetAt)).toBe(true);
    clock = resetAt.getTime() + 31_000;
    expect(isFailoverActive("sonnet")).toBe(true); // the rung holds: a reset 4 min ahead is NOT used

    resetFailoverForTests(); // no env: clears rules, auto-arm AND must restore the switch
    expect(isFailoverActive("sonnet")).toBe(false);
    // The warm-up path: rules + auto-arm come back from a normal env, the switch
    // is NOT re-read here.
    clock = atArm;
    ensureFailoverRulesLoaded({
      CLAUDISH_FAILOVER_SONNET: "ds@deepseek-v4-flash",
      CLAUDISH_FAILOVER_AUTO: "1",
    } as NodeJS.ProcessEnv);
    expect(isAutoArmEnabled()).toBe(true);
    expect(armFailover("sonnet", "wall", "*", resetAt)).toBe(true);
    clock = resetAt.getTime() + 29_000;
    expect(isFailoverActive("sonnet")).toBe(true);
    clock = resetAt.getTime() + 31_000;
    expect(isFailoverActive("sonnet")).toBe(false); // lifted at the reset + 30 s, not at the rung
  });
});

// #875 — the bucket wall took its TTL from the ladder alone, so a wall re-armed
// just before an announced reset benched the nominal for a whole rung after its
// window reopened. Hub 05/11: re-ARMED 10:33:04Z on the 40-min rung, 47 s before
// the 10:33:51Z reset (Z.AI announces `18:33:51`, UTC+8 — #822's candidate
// reads it); the lane served PAYG until the next probe ~11:13Z. The refusal's
// own reset now bounds the wall — shorten only, never lengthen, ladder unchanged
// otherwise.
describe("#875 — the bucket wall lifts at the announced reset", () => {
  const ENV = {
    CLAUDISH_FAILOVER_SONNET: "ds@deepseek-v4-flash",
    CLAUDISH_FAILOVER_SONNET_LABEL: "DeepSeek",
    CLAUDISH_FAILOVER_AUTO: "1",
    CLAUDISH_FAILOVER_ARM_AFTER: "1",
  } as NodeJS.ProcessEnv;
  // The real 05/11 08:00:46Z body: reset announced in Asia/Shanghai.
  const BODY_1308 =
    '{"error":{"code":"1308","message":"Usage limit reached for 5 hour. Your limit will reset at 2026-11-05 18:33:51"}}';
  const AT_REARM = Date.UTC(2026, 10, 5, 10, 33, 4); // 47 s before 10:33:51Z
  const sec = (n: number) => n * 1000;
  const min = (n: number) => n * 60 * 1000;

  const realNow = Date.now;
  let clock = 0;

  beforeEach(() => {
    Date.now = () => clock;
  });
  afterEach(() => {
    Date.now = realNow;
  });

  /** Two reset-less disarms so the next arm sits on the 40-min rung, landing at AT_REARM. */
  function escalateToTopRung(): void {
    clock = AT_REARM - min(32);
    expect(armFailover("sonnet", "wall")).toBe(true); // 10 min
    clock += min(11);
    expect(isFailoverActive("sonnet")).toBe(false); // disarm #1
    expect(armFailover("sonnet", "still walled")).toBe(true); // 20 min
    clock += min(21);
    expect(isFailoverActive("sonnet")).toBe(false); // disarm #2 — now at AT_REARM
    expect(clock).toBe(AT_REARM);
  }

  it("the measured case: armed 47 s before the reset on the 40-min rung → lifts at reset + 30 s", () => {
    initFailover(ENV);
    escalateToTopRung();
    expect(onNominalRefusal("sonnet", "1308", null, BODY_1308).outcome).toBe("armed");
    clock += sec(76); // 47 s to the reset + 29 s of margin
    expect(isFailoverActive("sonnet")).toBe(true);
    clock += sec(2); // reset + 31 s — was benched until +40 min
    expect(isFailoverActive("sonnet")).toBe(false);
  });

  it("a refusal still naming a reset that is now PAST arms on the ladder (no 30-s re-probe loop)", () => {
    initFailover(ENV);
    escalateToTopRung();
    expect(onNominalRefusal("sonnet", "1308", null, BODY_1308).outcome).toBe("armed");
    clock += sec(78);
    expect(isFailoverActive("sonnet")).toBe(false); // lifted at the reset (disarm #3)
    // The provider still refuses with the SAME reset, 31 s behind us: the parser
    // accepts it (its -5 min skew tolerance), the wall must not.
    expect(parseResetAtFromBody(BODY_1308)?.getTime()).toBe(Date.UTC(2026, 10, 5, 10, 33, 51));
    expect(onNominalRefusal("sonnet", "1308", null, BODY_1308).outcome).toBe("armed");
    clock += min(39);
    expect(isFailoverActive("sonnet")).toBe(true); // the 40-min rung held
    clock += min(2);
    expect(isFailoverActive("sonnet")).toBe(false);
  });

  it("a stale reset the parser declines leaves the ladder unchanged", () => {
    initFailover(ENV);
    escalateToTopRung();
    const stale = BODY_1308.replace("18:33:51", "18:20:00"); // 13 min behind as UTC+8
    expect(parseResetAtFromBody(stale)).toBeUndefined();
    expect(onNominalRefusal("sonnet", "1308", null, stale).outcome).toBe("armed");
    clock += min(39);
    expect(isFailoverActive("sonnet")).toBe(true);
  });

  it("a body without a reset keeps the ladder (base 10 min)", () => {
    initFailover(ENV);
    clock = AT_REARM;
    const silent = '{"error":{"code":"1308","message":"Usage limit reached for 5 hour."}}';
    expect(onNominalRefusal("sonnet", "1308", null, silent).outcome).toBe("armed");
    clock += min(9);
    expect(isFailoverActive("sonnet")).toBe(true);
    clock += min(2);
    expect(isFailoverActive("sonnet")).toBe(false);
  });

  it("a reset further off than the rung never LENGTHENS the wall", () => {
    initFailover(ENV);
    clock = AT_REARM;
    // 12:33:51Z under UTC+8 — 2 h ahead, plausible, beyond the 10-min rung.
    const far = BODY_1308.replace("18:33:51", "20:33:51");
    expect(parseResetAtFromBody(far)?.getTime()).toBe(Date.UTC(2026, 10, 5, 12, 33, 51));
    expect(onNominalRefusal("sonnet", "1308", null, far).outcome).toBe("armed");
    clock += min(11);
    expect(isFailoverActive("sonnet")).toBe(false); // the ladder's early probe kept
  });

  it("a reset-shortened wall still climbs the ladder on its disarm", () => {
    initFailover(ENV);
    clock = AT_REARM; // first arm of the episode: 10-min rung, reset 47 s ahead
    expect(onNominalRefusal("sonnet", "1308", null, BODY_1308).outcome).toBe("armed");
    clock += sec(78);
    expect(isFailoverActive("sonnet")).toBe(false); // lifted at the reset → disarm #1
    expect(armFailover("sonnet", "walled again, no reset named")).toBe(true);
    clock += min(15);
    expect(isFailoverActive("sonnet")).toBe(true); // 20-min rung, not the base 10
  });

  it("armFailover takes resetAt directly (any parser form) and shortens to it + 30 s", () => {
    initFailover(ENV);
    clock = AT_REARM;
    expect(armFailover("sonnet", "wall", undefined, new Date(clock + min(2)))).toBe(true);
    clock += min(2) + sec(29);
    expect(isFailoverActive("sonnet")).toBe(true);
    clock += sec(2);
    expect(isFailoverActive("sonnet")).toBe(false);
  });

  it("kill switch CLAUDISH_FAILOVER_WALL_TTL_FROM_RESET=0 restores the ladder-only TTL", () => {
    initFailover({ ...ENV, CLAUDISH_FAILOVER_WALL_TTL_FROM_RESET: "0" } as NodeJS.ProcessEnv);
    escalateToTopRung();
    expect(onNominalRefusal("sonnet", "1308", null, BODY_1308).outcome).toBe("armed");
    clock += min(39);
    expect(isFailoverActive("sonnet")).toBe(true); // pre-#875: the whole 40-min rung
  });
});

// #1905 — a refusal can announce its reset somewhere its body does not say. A
// native 429 keeps it in its `anthropic-ratelimit-*` headers, and
// parseResetAtFromBody answers undefined for Anthropic's cap body. Measured
// 22/12 (from #1876): five blind probes (06:10, 06:40, 07:20, 08:00, 08:50Z)
// for a window that reopened at 08:57Z. The announced reset now reaches the
// wall as onNominalRefusal's last argument; armFailover applies the #875 rule
// to it — shorten only, never lengthen.
describe("#1905 — a reset announced outside the body bounds the wall", () => {
  const ENV = {
    CLAUDISH_FAILOVER_OPUS: "ds@deepseek-v4-flash",
    CLAUDISH_FAILOVER_OPUS_LABEL: "DeepSeek",
    CLAUDISH_FAILOVER_AUTO: "1",
    CLAUDISH_FAILOVER_ARM_AFTER: "1",
  } as NodeJS.ProcessEnv;
  // The 22/12 native cap body: it names no reset.
  const NATIVE_CAP = JSON.stringify({
    type: "error",
    error: {
      type: "rate_limit_error",
      message: "This request would exceed your account's rate limit. Please try again later.",
    },
  });
  const BUCKET = nativeBucketFor("claude-opus-5");
  // The 22/12 episode's last rung: armed 08:40Z on the 40-min rung.
  const AT_ARM = Date.UTC(2026, 11, 22, 8, 40, 0);
  const WINDOW_RESET = Date.UTC(2026, 11, 22, 8, 57, 0);
  const sec = (n: number) => n * 1000;
  const min = (n: number) => n * 60 * 1000;

  const realNow = Date.now;
  let clock = 0;

  beforeEach(() => {
    Date.now = () => clock;
  });
  afterEach(() => {
    Date.now = realNow;
  });

  /** Two reset-less disarms, so the next arm sits on the 40-min rung, landing at AT_ARM. */
  function escalateToTopRung(): void {
    clock = AT_ARM - min(32);
    expect(armFailover("opus", "wall", BUCKET)).toBe(true); // 10 min
    clock += min(11);
    expect(isFailoverActive("opus", BUCKET)).toBe(false); // disarm #1
    expect(armFailover("opus", "still walled", BUCKET)).toBe(true); // 20 min
    clock += min(21);
    expect(isFailoverActive("opus", BUCKET)).toBe(false); // disarm #2 — now at AT_ARM
  }

  const refuse = (announced?: Date, body: string = NATIVE_CAP) =>
    onNominalRefusal("opus", "HTTP 429 from claude-opus-5", null, body, BUCKET, announced);

  it("the cap body names no reset: the wall had nothing to read before", () => {
    expect(isQuotaExhaustion(429, NATIVE_CAP)).toBe(true);
    expect(parseResetAtFromBody(NATIVE_CAP)).toBeUndefined();
  });

  it("the measured case in native dress: reset 17 min ahead on the 40-min rung → lifts at reset + 30 s, not at 09:20", () => {
    initFailover({ ...ENV });
    escalateToTopRung();
    expect(refuse(new Date(WINDOW_RESET)).outcome).toBe("armed");
    clock = WINDOW_RESET + sec(29);
    expect(isFailoverActive("opus", BUCKET)).toBe(true);
    clock += sec(2); // 08:57:31Z — the rung would have benched the nominal until 09:20Z
    expect(isFailoverActive("opus", BUCKET)).toBe(false);
  });

  it("the wall is the bucket's, as before: the native bucket is walled, no other is", () => {
    initFailover({ ...ENV });
    clock = AT_ARM;
    expect(refuse(new Date(clock + min(4))).outcome).toBe("armed");
    expect(isBucketWalled(BUCKET)).toBe(true);
    expect(isBucketWalled("*")).toBe(false); // the role-wide bucket is untouched
    expect(isFailoverActive("opus", BUCKET)).toBe(true);
    expect(isFailoverActive("opus", nativeBucketFor("claude-sonnet-5"))).toBe(false); // another nominal's meter
  });

  it("a reset further off than the rung never LENGTHENS the wall", () => {
    initFailover({ ...ENV });
    clock = AT_ARM;
    expect(refuse(new Date(clock + min(120))).outcome).toBe("armed");
    clock += min(9) + sec(59);
    expect(isFailoverActive("opus", BUCKET)).toBe(true);
    clock += sec(2); // the 10-min rung's early probe is kept
    expect(isFailoverActive("opus", BUCKET)).toBe(false);
  });

  it("a reset already PAST leaves the ladder (no 30-s re-probe loop)", () => {
    initFailover({ ...ENV });
    clock = AT_ARM;
    expect(refuse(new Date(clock - min(1))).outcome).toBe("armed");
    clock += min(9) + sec(59);
    expect(isFailoverActive("opus", BUCKET)).toBe(true);
    clock += sec(2);
    expect(isFailoverActive("opus", BUCKET)).toBe(false);
  });

  it("body first: a body that names a reset keeps today's reading — the announced one is not read", () => {
    initFailover({ ...ENV });
    // Port note (v15): the form carries its year — this branch's parser reads
    // `MM-DD HH:mm:ss UTC` against the REAL clock's year, which would roll a
    // November date forward depending on the day the suite runs.
    clock = Date.UTC(2026, 10, 5, 10, 33, 4);
    const body = JSON.stringify({
      error: { message: "The quota will reset at 2026-11-05 10:35:00" },
    });
    const bodyReset = parseResetAtFromBody(body)!.getTime();
    const announced = new Date(clock + min(9)); // 10:42:04 — not before the body's 10:35:00
    expect(announced.getTime()).toBeGreaterThan(bodyReset);
    expect(refuse(announced, body).outcome).toBe("armed");
    clock = bodyReset + sec(29);
    expect(isFailoverActive("opus", BUCKET)).toBe(true);
    clock += sec(2); // lifted at the BODY's reset + 30 s
    expect(isFailoverActive("opus", BUCKET)).toBe(false);
  });

  it("no announced reset: the ladder, exactly as before (omitted and undefined alike)", () => {
    initFailover({ ...ENV });
    clock = AT_ARM;
    expect(refuse().outcome).toBe("armed");
    clock += min(9) + sec(59);
    expect(isFailoverActive("opus", BUCKET)).toBe(true);
    clock += sec(2);
    expect(isFailoverActive("opus", BUCKET)).toBe(false);
    // A fresh episode for the explicit `undefined`: the same ladder.
    initFailover({ ...ENV });
    clock = AT_ARM;
    expect(refuse(undefined).outcome).toBe("armed");
    clock += min(9) + sec(59);
    expect(isFailoverActive("opus", BUCKET)).toBe(true);
    clock += sec(2);
    expect(isFailoverActive("opus", BUCKET)).toBe(false);
  });

  it("the #875 kill switch covers the announced reset: ladder only", () => {
    initFailover({ ...ENV, CLAUDISH_FAILOVER_WALL_TTL_FROM_RESET: "0" } as NodeJS.ProcessEnv);
    escalateToTopRung();
    expect(refuse(new Date(WINDOW_RESET)).outcome).toBe("armed");
    clock = WINDOW_RESET + sec(31);
    expect(isFailoverActive("opus", BUCKET)).toBe(true); // the whole 40-min rung
  });

  it("the ARMED line names the announced reset and the rung it cut", () => {
    initFailover({ ...ENV });
    escalateToTopRung();
    const lines = captureStderr(() => {
      expect(refuse(new Date(WINDOW_RESET)).outcome).toBe("armed");
    });
    const armed = lines.filter((l) => l.includes("[Failover] ARMED bucket"));
    expect(armed).toHaveLength(1);
    expect(armed[0]).toContain(
      `lifts at the announced reset ${new Date(WINDOW_RESET).toISOString()} + 30s`
    );
    expect(armed[0]).toContain("ladder step was 40min");
  });

  it("a reset further off leaves no `lifts at` on the ARMED line", () => {
    initFailover({ ...ENV });
    clock = AT_ARM;
    const lines = captureStderr(() => {
      expect(refuse(new Date(clock + min(120))).outcome).toBe("armed");
    });
    expect(lines.filter((l) => l.includes("lifts at the announced reset"))).toEqual([]);
  });

  it("a burst is still a burst: a short retry-after never arms, announced reset or not", () => {
    initFailover({ ...ENV });
    clock = AT_ARM;
    const v = onNominalRefusal(
      "opus",
      "HTTP 429",
      "30",
      NATIVE_CAP,
      BUCKET,
      new Date(clock + min(4))
    );
    expect(v.outcome).toBe("burst");
    expect(isFailoverActive("opus", BUCKET)).toBe(false);
  });

  it("under ARM_AFTER=2 the refusal that ARMS is the one whose reset is read", () => {
    initFailover({ ...ENV, CLAUDISH_FAILOVER_ARM_AFTER: "2" } as NodeJS.ProcessEnv);
    clock = AT_ARM;
    // First qualifying refusal: grace. Its reset must not leak into the arm.
    expect(refuse(new Date(clock + min(2))).outcome).toBe("grace");
    expect(refuse(new Date(clock + min(6))).outcome).toBe("armed");
    clock += min(6) + sec(29);
    expect(isFailoverActive("opus", BUCKET)).toBe(true);
    clock += sec(2);
    expect(isFailoverActive("opus", BUCKET)).toBe(false);
  });
});

// ── #1998 — a walk that skipped a step on the request's images writes no pin ──
//
// v15 port: main's sibling describe (`#1828 — a content-refusal skip leaves the
// session's dwell pin exactly as it was`) is not on this base (#1828 is
// main-only), so this block opens here where main puts it after that describe.
// The walk call names the media set as the LAST parameter — this base has no
// `requestOnlySkips` before it — and `setRoleNominalResolver` (a nominal
// delegation seam these media walks never touch) is not set.

describe("#1998 — a media step-skip touches no dwell pin", () => {
  // The image count is a property of the REQUEST, not of the session. A walk
  // that skipped a step on it writes no pin at the step it landed on, and a
  // pin already sitting on the skipped step is kept exactly as it was — so the
  // session's next image-free request resolves that step again. Whatever else
  // the walk skipped: a later step's context or busy refusal says nothing
  // about whether the media-refused step can serve the image-free requests.
  const ENV = {
    CLAUDISH_FAILOVER_SONNET: "s0@fake-s0>s1@fake-s1>s2@fake-s2",
    CLAUDISH_FAILOVER_ACTIVE: "sonnet",
  } as NodeJS.ProcessEnv;
  const BUCKET = "fake-bucket";

  /** What the loop passes for a skip: `skipSteps` carries EVERY skipped index
   *  (the walk's exclusion), `mediaSkips` the subset refused on the image
   *  count — two Set objects, as in the loop. */
  const skips = (all: number[], media: number[]) => ({
    skipSteps: new Set<number>(all),
    mediaSkips: new Set<number>(media),
  });
  const mediaWalk = (
    key: string,
    skipSteps: ReadonlySet<number>,
    mediaSkips: ReadonlySet<number>
  ) =>
    resolveFailoverTargetForSession("sonnet", key, BUCKET, skipSteps, undefined, null, mediaSkips);
  const markers = (lines: string[]) =>
    lines.filter(
      (l) =>
        l.includes("[Failover] DWELL sonnet") &&
        l.includes("media skip wrote no pin") &&
        l.includes("(#1998)")
    );

  beforeEach(() => {
    initFailover(ENV);
  });

  // Mutation k2 (drop the no-write return) ⇒ red — the unpinned session is
  // pinned at the successor: the measured defect, 968 requests on the paid step.
  it("unpinned session: the walk reaches the successor, no pin is written, and the next request re-decides from the walk", () => {
    const { skipSteps, mediaSkips } = skips([0], [0]);
    const lines = captureStderr(() => {
      expect(mediaWalk("s-1998-a", skipSteps, mediaSkips).stepIndex).toBe(1);
    });
    expect(getSessionDwellPinForTests("sonnet", "s-1998-a")).toBeNull();
    expect(markers(lines).length).toBe(1);
    expect(markers(lines)[0]).toContain("step(s) 0 refused this request's images (#1998)");
    expect(lines.some((l) => l.includes("pinned to step"))).toBe(false);
    expect(lines.some((l) => l.includes("yielded"))).toBe(false);
    // The next request (image-free) starts at step 0 again — nothing was held.
    expect(resolveFailoverTargetForSession("sonnet", "s-1998-a", BUCKET).stepIndex).toBe(0);
  });

  // Mutation k1 (drop the `mediaSkips?.has(pin.stepIndex)` branch) ⇒ red —
  // #431's yield deletes the pin (null where `before` is expected).
  it("pinned at the skipped step: the pin is kept exactly as it was, and the next request holds it", () => {
    expect(resolveFailoverTargetForSession("sonnet", "s-1998-b", BUCKET).stepIndex).toBe(0);
    const before = getSessionDwellPinForTests("sonnet", "s-1998-b");
    expect(before?.stepIndex).toBe(0);
    const { skipSteps, mediaSkips } = skips([0], [0]);
    const lines = captureStderr(() => {
      expect(mediaWalk("s-1998-b", skipSteps, mediaSkips).stepIndex).toBe(1);
    });
    // Same step, same stamps, same expiry: not moved, not deleted, not renewed.
    expect(getSessionDwellPinForTests("sonnet", "s-1998-b")).toEqual(before);
    expect(lines.some((l) => l.includes("yielded"))).toBe(false);
    expect(markers(lines).length).toBe(1);
    expect(markers(lines)[0]).toContain("; pin kept on step 0 (#1998)");
    expect(resolveFailoverTargetForSession("sonnet", "s-1998-b", BUCKET).stepIndex).toBe(0);
  });

  it("mixed (a later step refused the context too): the pin is still kept, and none is written at the deeper step", () => {
    expect(resolveFailoverTargetForSession("sonnet", "s-1998-c", BUCKET).stepIndex).toBe(0);
    const before = getSessionDwellPinForTests("sonnet", "s-1998-c");
    const { skipSteps, mediaSkips } = skips([0, 1], [0]);
    expect(mediaWalk("s-1998-c", skipSteps, mediaSkips).stepIndex).toBe(2);
    // Step 1 stays oversized for this session; step 0 never said it could not
    // serve it — so the session is not parked on step 2.
    expect(getSessionDwellPinForTests("sonnet", "s-1998-c")).toEqual(before);
    expect(resolveFailoverTargetForSession("sonnet", "s-1998-c", BUCKET).stepIndex).toBe(0);
  });

  it("a pin a WALL wrote on the media-skipped step keeps its protection: the next request does not probe the walled step", () => {
    markStepFailed("sonnet", 0, "s0 benched");
    expect(resolveFailoverTargetForSession("sonnet", "s-1998-d", BUCKET).stepIndex).toBe(1);
    const before = getSessionDwellPinForTests("sonnet", "s-1998-d");
    expect(before?.stepIndex).toBe(1);
    const { skipSteps, mediaSkips } = skips([1], [1]);
    const lines = captureStderr(() => {
      expect(mediaWalk("s-1998-d", skipSteps, mediaSkips).stepIndex).toBe(2);
    });
    expect(getSessionDwellPinForTests("sonnet", "s-1998-d")).toEqual(before);
    expect(resolveFailoverTargetForSession("sonnet", "s-1998-d", BUCKET).stepIndex).toBe(1);
    // Writes no failure state either: another session, same instant, sees the walk unchanged.
    expect(resolveFailoverTarget("sonnet", BUCKET).stepIndex).toBe(1);
    expect(lines.some((l) => l.includes("died non-quota"))).toBe(false);
  });

  // Mutation k2, from the other side: the pin on the context-skipped step is
  // deleted by #431's own yield (that rule stands) — and the media skip of the
  // walk keeps the successor from being pinned.
  it("mixed, pinned on the step that refused the context: #431's yield stands, the media in the walk still writes nothing", () => {
    markStepFailed("sonnet", 0, "s0 benched");
    expect(resolveFailoverTargetForSession("sonnet", "s-1998-e", BUCKET).stepIndex).toBe(1);
    expect(getSessionDwellPinForTests("sonnet", "s-1998-e")?.stepIndex).toBe(1);
    // Step 0 refuses the images, step 1 — the pinned one — overflows.
    const { skipSteps, mediaSkips } = skips([0, 1], [0]);
    expect(mediaWalk("s-1998-e", skipSteps, mediaSkips).stepIndex).toBe(2);
    expect(getSessionDwellPinForTests("sonnet", "s-1998-e")).toBeNull();
    // The next request re-decides: the ordinary walk, and its ordinary pin.
    expect(resolveFailoverTargetForSession("sonnet", "s-1998-e", BUCKET).stepIndex).toBe(1);
    expect(getSessionDwellPinForTests("sonnet", "s-1998-e")?.stepIndex).toBe(1);
  });

  // Mutation k5 (widen the guard to every skip class) ⇒ red — the #431 rule
  // for a context or busy skip is untouched.
  it("control: a non-media skip (context / busy) still re-pins at the successor", () => {
    expect(mediaWalk("s-1998-f", new Set([0]), new Set()).stepIndex).toBe(1);
    expect(getSessionDwellPinForTests("sonnet", "s-1998-f")?.stepIndex).toBe(1);
  });

  // Mutation k7 (drop the per-request WeakSet) ⇒ red — a second resolution of
  // the same walk repeats the line (the loop resolves twice per attempt).
  it("the marker is per REQUEST: a second resolution of the same walk is silent, a new request's is not", () => {
    const first = skips([0], [0]);
    expect(
      markers(captureStderr(() => mediaWalk("s-1998-g", first.skipSteps, first.mediaSkips))).length
    ).toBe(1);
    expect(
      markers(captureStderr(() => mediaWalk("s-1998-g", first.skipSteps, first.mediaSkips))).length
    ).toBe(0);
    const second = skips([0], [0]);
    expect(
      markers(captureStderr(() => mediaWalk("s-1998-g", second.skipSteps, second.mediaSkips)))
        .length
    ).toBe(1);
  });
});
