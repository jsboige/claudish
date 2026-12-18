#!/usr/bin/env python3
"""Pins for traffic-consumption.py lane classification (#555).

Since #555 the fleet's Claude Code settings name bare roles (`opus`, `sonnet`).
The resp-* capture header carries the SERVED model: on every lane but the native
one that is the resolved target id (`glm-5.3`, `MiniMax-M3.1-Flash`, ...); on the
native lane the #218 pin rewrites a bare role to `claude-*`, but an unpinned
native request serves the bare role verbatim. Both spellings must classify as
native-anthropic, and a role keyword inside a budget id must not.

#1547: every id the hub serves names its lane. An alias spelled like a PAYG id
(`deepseek-v4.1-flash-1017`) is read from an explicit table BEFORE the family
rules; the Codex variants Terra and Luna, the local engine (`swift-*`) and
Kimi Coding (`k3*` / `kimi*`) are named lanes instead of their own served id.
Each row of the #1547 table is pinned twice: on lane_for(), then through the
reader's own scan (collect()), which is its only production caller here.

#1801: the Token Plan renamed its build (`-1017` -> `-1214`) and also serves
the unversioned id; the two are pinned like every other row of the table —
they are read from the same explicit list (`TOKEN_PLAN_BUILDS` in
lib/lane_table.py), never from a date pattern: `deepseek-v4.1-flash-1018`
and `-12140` stay `ds@ PAYG`.

Run: python scripts/tests/test_traffic_consumption_lanes.py
"""

import importlib.util
import os
import sys
import tempfile
from datetime import datetime, timedelta, timezone

_HERE = os.path.dirname(os.path.abspath(__file__))
_SPEC = importlib.util.spec_from_file_location(
    "traffic_consumption", os.path.join(_HERE, "..", "traffic-consumption.py"))
tc = importlib.util.module_from_spec(_SPEC)
_SPEC.loader.exec_module(tc)

FAILS = []


def check(name, cond, detail=""):
    if cond:
        print(f"  ok   {name}")
    else:
        print(f"  FAIL {name} {detail}")
        FAILS.append(name)


print("lane_for — native lane, both spellings")
for served in ("claude-opus-5-5", "claude-sonnet-5-5", "opus", "sonnet", "fable", "haiku", "Opus"):
    got = tc.lane_for(served)
    check(f"{served} -> native-anthropic", got == "native-anthropic", f"(got {got!r})")

print("lane_for — budget lanes untouched")
for served, lane in (
    ("glm-5.3", "gc@ GLM Coding"),
    ("MiniMax-M3.1-Flash", "mmc@ MiniMax"),
    # `deepseek-v4.1-flash-1017` left this block on #1547: it is the Qwen plan
    # alias, and its pin here (`-> ds@ PAYG`) pinned the defect. It is pinned
    # in the #1547 table below, on its real lane.
    ("qwen3.8-max", "qwen-token-plan"),
    # #564: the Sol pattern must survive version bumps — the pre-fix regex
    # `^gpt-5\.6-sol` missed the post-#307 served id `gpt-6.1-sol`.
    ("gpt-6.1-sol", "cx@ Sol (OpenAI Pro)"),
    ("gpt-5.6-sol", "cx@ Sol (OpenAI Pro)"),
    ("codex-mini-1", "cx@ Sol (OpenAI Pro)"),
):
    got = tc.lane_for(served)
    check(f"{served} -> {lane}", got == lane, f"(got {got!r})")

print("lane_for — a role keyword INSIDE another id is not native")
for served in ("my-sonnet-finetune", "opus-local", "gpt-6.1-sol"):
    got = tc.lane_for(served)
    check(f"{served} -> not native", got != "native-anthropic", f"(got {got!r})")

# The 5 ids #1547 corrects, then the 4 whose lane was already right and must stay
# byte-identical. One check per id, so a mutant turns exactly its own pin(s)
# red and nothing else.
TABLE_1547 = (
    ("deepseek-v4.1-flash-1017", "qwen-token-plan"),
    ("gpt-6.1-terra", "cx@ Terra (OpenAI Pro)"),
    ("gpt-6-luna", "cx@ Luna (OpenAI Pro)"),
    ("swift-1.5-27b", "vllm@ swift (local)"),
    ("k3.1-pro", "kc@ Kimi Coding"),
    ("gpt-6.2-sol", "cx@ Sol (OpenAI Pro)"),
    ("deepseek-v4-pro", "ds@ PAYG"),
    ("glm-5.4", "gc@ GLM Coding"),
    ("MiniMax-M3.1-Flash", "mmc@ MiniMax"),
    # #1801: the plan's next build and its unversioned id, same explicit row
    ("deepseek-v4.1-flash-1214", "qwen-token-plan"),
    ("deepseek-v4.1-flash", "qwen-token-plan"),
)

print("lane_for — #1547 table: one pin per served id")
for served, lane in TABLE_1547:
    got = tc.lane_for(served)
    check(f"{served} -> {lane}", got == lane, f"(got {got!r})")

print("lane_for — #1547: what the new rules must NOT swallow")
# The alias lookup is exact: a DeepSeek id that merely looks like it stays PAYG.
# An id no rule names is still its own lane — visible, never hidden.
for served, lane in (
    ("deepseek-v4.1-flash-1018", "ds@ PAYG"),
    # #1801: a longer number is not the plan's 1214 build
    ("deepseek-v4.1-flash-12140", "ds@ PAYG"),
    ("gpt-6.1-other", "gpt-6.1-other"),
    ("my-model-x", "my-model-x"),
):
    got = tc.lane_for(served)
    check(f"{served} -> {lane}", got == lane, f"(got {got!r})")

print("lane_for — #1547: the families behind the new lanes")
for served, lane in (
    ("swift-1.5-27b-no-thinking", "vllm@ swift (local)"),
    ("kimi-k3", "kc@ Kimi Coding"),
):
    got = tc.lane_for(served)
    check(f"{served} -> {lane}", got == lane, f"(got {got!r})")

print("reader — #1547 table through the scan: the same ids, counted under their lane")
# lane_for() has one production caller in this reader: collect() reads the served
# id from the resp header (`lane = lane_for(model)`). The pins above prove the
# function; these prove the reader. One response per SCAN: a shared corpus would
# let a neighbour's misclassification (the alias read as PAYG) turn the pin of
# the PAYG row red, and a mutant must turn exactly its own pins red.
_stamp = datetime.now(timezone.utc).replace(microsecond=0).strftime(
    "%Y-%m-%dT%H-%M-%S") + "-000Z"
_cutoff = datetime.now(timezone.utc) - timedelta(hours=1)
read = 0
with tempfile.TemporaryDirectory() as td:
    for i, (served, lane) in enumerate(TABLE_1547, start=1):
        fn = os.path.join(td, f"resp-1-r{i}-{_stamp}-x-{served}.sse")
        with open(fn, "w", encoding="utf-8") as fh:
            fh.write(f"# parser=openai model={served} reqN={i} pid=1\n")
        res = tc.collect([td], _cutoff)
        os.remove(fn)
        read += res["files"]["resp"]
        scanned = res["lanes"]
        got_n = scanned.get(lane, {}).get("other", {}).get("n", 0)
        check(f"scan: {served} counted under {lane}",
              got_n == 1 and served not in scanned,
              f"(n={got_n}, lanes {sorted(scanned)!r})")
check("each of the 11 scans read its one response", read == 11, f"(got {read})")

print()
if FAILS:
    print(f"FAILED: {len(FAILS)} -> {FAILS}")
    sys.exit(1)
print("all pins green")
