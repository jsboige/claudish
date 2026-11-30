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
 * Test names are `main`'s, so the next sync can diff the two files by name.
 * Nothing else of `main`'s file is brought: what it pins that v14 does not
 * have is listed in the R1 PR body.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  aliasOnlyExplicitPin,
  armFailover,
  classifyNominalBucket,
  earliestWalledReprobeAt,
  getFailoverRule,
  initFailover,
  isBucketWalled,
  isFailoverActive,
  machineArmBucket,
  markStepFailed,
  onNominalSuccess,
  resetFailoverForTests,
  resolveFailoverTarget,
  resolveTransientStep,
  roleFromModelName,
} from "./failover.js";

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
    onNominalSuccess("opus"); // a later recovery drops the expired record outright
    expect((await resolveTransientStep("opus"))?.stepIndex).toBe(0);
  });

  it("(c2) a walk mark whose TTL lapsed is dropped by the reset — a later wall starts a fresh ladder", async () => {
    markStepFailed("opus", 0, "walk step 0 quota wall (402)", undefined, WALK_MARK);
    onNominalSuccess("opus"); // still binding: the bench is kept
    clock += 11 * 60_000; // the first rung lapses
    onNominalSuccess("opus"); // expired: dropped like any other record

    // A later wall on the same step is a NEW episode — the first rung (10 min),
    // not an escalated 30-min one. Servability alone cannot see this (the
    // readers adjudicate by TTL at read time); the re-probe horizon can.
    markStepFailed("opus", 0, "walk step 0 walled again", undefined, WALK_MARK);
    expect(earliestWalledReprobeAt("opus")!.getTime() - Date.now()).toBe(10 * 60_000);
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
