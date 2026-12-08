#!/usr/bin/env python3
"""Pins for the single lane/plan table (#1556).

Both readers used to write the mapping twice, and the two copies drifted
(the Qwen prepaid alias read `ds@ PAYG` in one and `prepaid` in the other).
They now read ONE row per served id in lib/lane_table.py: the lane label is
the traffic reader's vocabulary, the plan is payg-by-role.py's value, and the
join between the two vocabularies is the served id itself.

What is pinned here, per acceptance criterion:
  (a) for every id of the #1547 table AND every explicit id of the plan table,
      `lane_for(id)` and `plan_of(id)` read the same row — one pin per id,
      checked through BOTH readers' public names, not only the module's;
  (b) the #1547 lane labels themselves are unchanged (out of scope: renaming);
  (c) the second copy is GONE: neither reader carries its own table any more,
      so the asked-for mutant ("a row edited in one copy only") has no second
      site to edit. The mutant that DOES bite is the reverse: re-introduce a
      per-reader table (or shadow the alias) and pin (a) turns red — replayed
      in the PR body;
  (d) `qwen-token-plan` belongs to NO_CACHE_LANES (trap 3 of the reader's
      header: the Qwen wire is OpenAI-compatible and reports no cache field);
  (e) family fallbacks stay narrow and below the explicit lookup (#1542);
  (f) the two halves of a row agree: a LITERAL lane -> plans map, written in
      the test and not derived from the table, checked over every row
      (coordinator review on #1569 — its mutant B survived (a) to (e)).

Run: python scripts/tests/test_lane_table_single_source.py
"""

import importlib.util
import os
import re
import sys

_HERE = os.path.dirname(os.path.abspath(__file__))
_ROOT = os.path.join(_HERE, "..")
sys.path.insert(0, os.path.join(_ROOT, "lib"))

import lane_table as lt  # noqa: E402


def _load(name, rel):
    spec = importlib.util.spec_from_file_location(
        name, os.path.join(_ROOT, rel))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


tc = _load("traffic_consumption", "traffic-consumption.py")
pr = _load("payg_by_role", "payg-by-role.py")

FAILS = []


def check(name, cond, detail=""):
    if cond:
        print(f"  ok   {name}")
    else:
        print(f"  FAIL {name} {detail}")
        FAILS.append(name)


# (a) one pin per id: both readers read the same row of the same table.
print("#1556 — every explicit id: lane_for and plan_of read one row")
for mid, (lane, plan) in sorted(lt.EXACT_ROWS.items()):
    check(f"row {mid!r} -> {lane!r} / {plan!r}",
          lt.lane_for(mid) == lane and lt.plan_of(mid) == plan
          and tc.lane_for(mid) == lane and pr.plan_of(mid) == plan,
          f"lt=({lt.lane_for(mid)!r},{lt.plan_of(mid)!r}) "
          f"tc={tc.lane_for(mid)!r} pr={pr.plan_of(mid)!r}")

# (b) the #1547 lane labels are unchanged, families included (no rename).
print("#1556 — the #1547 lane table, reproduced through the new module")
LANE_PINS = {
    "deepseek-v4.1-flash-1017": "qwen-token-plan",
    "glm-5.3": "gc@ GLM Coding",
    "glm-5.4": "gc@ GLM Coding",
    "MiniMax-M3.1-Flash": "mmc@ MiniMax",
    "qwen3.8-flash": "qwen-token-plan",
    "deepseek-flash": "ds@ PAYG",
    "deepseek-v4-pro": "ds@ PAYG",
    "gpt-5.6-sol": "cx@ Sol (OpenAI Pro)",
    "gpt-6.1-sol": "cx@ Sol (OpenAI Pro)",
    "gpt-6.2-sol": "cx@ Sol (OpenAI Pro)",
    "codex-1": "cx@ Sol (OpenAI Pro)",
    "gpt-6.1-terra": "cx@ Terra (OpenAI Pro)",
    "gpt-6-luna": "cx@ Luna (OpenAI Pro)",
    "swift-1.5-27b": "vllm@ swift (local)",
    "k3.1-pro": "kc@ Kimi Coding",
    "kimi-k3": "kc@ Kimi Coding",
    "claude-sonnet-5-5": "native-anthropic",
    "claude-opus-5-5": "native-anthropic",
    "opus": "native-anthropic",
    "sonnet": "native-anthropic",
    "haiku": "native-anthropic",
    "fable": "native-anthropic",
    "gpt-6.1-other": "gpt-6.1-other",         # not a Codex variant
    "z-ai_glm-4.5-air": "z-ai_glm-4.5-air",   # not the z.ai forfait lane
    "weird-thing": "weird-thing",
}
for mid, lane in sorted(LANE_PINS.items()):
    check(f"lane unchanged {mid!r} -> {lane!r}",
          tc.lane_for(mid) == lane and lt.lane_for(mid) == lane,
          f"got {tc.lane_for(mid)!r}")

# (c) the second copy no longer exists: each reader loads the shared module by
# path (as it already does for bare_roles.py), so object identity across two
# loads is NOT the pin — the behaviour and the absence of a local table are.
# A reader that shadows its alias with a local table breaks these pins.
print("#1556 — no second table survives in a reader")
check("the readers' tables are equal in CONTENT to the module's",
      tc.EXACT_LANES == lt.EXACT_LANES and pr.PLAN == lt.PLAN
      and [(rx.pattern, l) for rx, l in tc.LANES]
      == [(rx.pattern, l) for rx, l in lt.FAMILY_ROWS])
check("PLAN is derived from EXACT_ROWS (one source for both vocabularies)",
      pr.PLAN == {m: p for m, (_l, p) in lt.EXACT_ROWS.items()})
check("EXACT_LANES is derived from EXACT_ROWS",
      tc.EXACT_LANES == {m: l for m, (l, _p) in lt.EXACT_ROWS.items()})
for name, path in (("traffic-consumption.py", "traffic-consumption.py"),
                   ("payg-by-role.py", "payg-by-role.py")):
    src = open(os.path.join(_ROOT, path), encoding="utf-8").read()
    check(f"{name} no longer declares its own table",
          not re.search(r"^PLAN = \{|^EXACT_LANES = \{|^LANES = \[",
                        src, re.M))
    check(f"{name} no longer re-implements its classifier",
          not re.search(r"^def (?:lane_for|plan_of)\(", src, re.M))

# (d) the qwen-token-plan verdict of the issue: the Qwen wire reports no cache
# field, so its hit% reads n/a like the other OpenAI-compatible lanes.
print("#1556 — qwen-token-plan reports no cache field (trap 3)")
check("qwen-token-plan in NO_CACHE_LANES",
      "qwen-token-plan" in lt.NO_CACHE_LANES
      and "qwen-token-plan" in tc.NO_CACHE_LANES)
check("the alias's lane is the one that reads n/a",
      tc.lane_for("deepseek-v4.1-flash-1017") in tc.NO_CACHE_LANES)
check("native and Codex lanes still report their cache fields",
      "native-anthropic" not in lt.NO_CACHE_LANES
      and "cx@ Sol (OpenAI Pro)" not in lt.NO_CACHE_LANES)

# (e) the ordering and the narrow fallbacks, pinned against the #1542 traps.
print("#1556 — explicit lookup first, narrow family fallback second")
check("an unlisted deepseek-* reads payg (#1542)",
      pr.plan_of("deepseek-v9-test") == "payg")
check("the Qwen prepaid alias still reads prepaid above that fallback",
      pr.plan_of("deepseek-v4.1-flash-1017") == "prepaid")
check("z-ai_glm-* (OpenRouter catalogue spelling) reads payg",
      pr.plan_of("z-ai_glm-4.5-air") == "payg")
check("zai-glm-* (z.ai direct lane) reads prepaid",
      pr.plan_of("zai-glm-5-3") == "prepaid")
check("an unknown id stays visible as unknown",
      pr.plan_of("weird-thing") == "unknown" and pr.plan_of("") == "unknown")

# (f) the two halves of a row agree — the #1556 drift, now inside ONE row.
# Coordinator review on #1569: a row reading `ds@ PAYG` / `prepaid` survived
# the whole suite, because (a) compares the table with itself. This map is a
# LITERAL: lane label -> the plans that label may carry, written here and not
# derived from the table. A row whose lane says one plan and whose plan says
# another turns red; so does a row under a label this map does not list, and
# a label no row carries any more — both are decisions, taken here.
print("#1556 — the two halves of every row agree (lane -> plans it may carry)")
LANE_PLANS = {
    "ds@ PAYG": {"payg"},
    "gc@ GLM Coding": {"prepaid"},
    "mmc@ MiniMax": {"prepaid"},
    "cx@ Sol (OpenAI Pro)": {"prepaid"},
    "cx@ Terra (OpenAI Pro)": {"prepaid"},
    "cx@ Luna (OpenAI Pro)": {"prepaid"},
    "kc@ Kimi Coding": {"forfait-cancelled"},
    "vllm@ swift (local)": {"local"},
    # an unnamed lane: the served id stands as its own label
    "frognano-4b": {"local"},
    # Kept decision (coordinator review, 08/12): the label carries the Qwen
    # Token Plan alias (prepaid) AND the local engine id `qwen3.6-35b-a3b`,
    # which the `^qwen` family rule names `qwen-token-plan`. Renaming a lane
    # label is out of the #1556 scope; the label itself: #1571.
    "qwen-token-plan": {"prepaid", "local"},
}
_row_lanes = {lane for lane, _plan in lt.EXACT_ROWS.values()}
check("LANE_PLANS lists exactly the lanes the rows carry",
      set(LANE_PLANS) == _row_lanes,
      f"map labels no row carries={sorted(set(LANE_PLANS) - _row_lanes)} "
      f"row labels absent from the map={sorted(_row_lanes - set(LANE_PLANS))}")
for mid, (lane, plan) in sorted(lt.EXACT_ROWS.items()):
    allowed = LANE_PLANS.get(lane)
    check(f"row {mid!r}: plan {plan!r} is allowed under lane {lane!r}",
          allowed is not None and plan in allowed,
          f"lane allows {sorted(allowed) if allowed is not None else 'nothing: label not listed'}")

print()
if FAILS:
    print(f"FAILED {len(FAILS)} pin(s)")
    sys.exit(1)
print("all lane-table pins ok")
