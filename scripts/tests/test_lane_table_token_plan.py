#!/usr/bin/env python3
"""The Qwen Token Plan's builds, read by three readers through ONE list (#1801).

The Token Plan changed the build it serves (`deepseek-v4.1-flash-1017` ->
`-1214`) and the readers keyed on the `-1017` literal: the hub's probes of
18/12 14:28Z and every response since the hub took the new build read
DeepSeek PAYG -- prepaid turns counted as metered money, in the store's rule
(lib/usage_dims.py) and in the reference pass's (lib/usage_family.py) alike.

#1801 measured the hub's usage ledger 15/12 06:58Z -> 18/12 15:14Z (211 305
lines, 0 unparsable): the `qwen-token-plan` lane served
`deepseek-v4.1-flash-1214` and the unversioned `deepseek-v4.1-flash`, while
`ds@`/`deepseek` PAYG served only `deepseek-flash` and `deepseek-v4-flash`.
So the builds are an EXPLICIT list, `TOKEN_PLAN_BUILDS` in lib/lane_table.py
-- never a date pattern: a `\\d{4}` rule would read a PAYG twin of the plan's
build as prepaid. The three readers ask the one predicate, and no reader
carries a build literal of its own (pinned in test_lane_table_single_source.py).

What is pinned here:

  1. the list is the three explicit builds;
  2. each build is one row of the lane/plan table (lane_for / plan_of);
  3. no look-alike is read from a pattern: `deepseek-v4.1-flash-1018`,
     `-12140`, `-1214-pro`, ... stay `ds@ PAYG` / `payg`;
  4. the predicate folds case and never raises;
  5. the store's rule (usage_dims) reads every build on every lane it can be
     met on -- the lane, no lane, the wire the hub served it over;
  6. the reference pass's rule (usage_family) reads every build;
  7. both rules keep the look-alikes metered.

This file is also the pin set of scripts/tests/test_lane_table_mutants.py,
which runs it on a COPY of the tree with one line broken at a time: every
module is loaded by path, relative to this file.

Run: python scripts/tests/test_lane_table_token_plan.py
"""
import importlib.util
import os
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPTS = os.path.dirname(HERE)


def _load(name, *parts):
    spec = importlib.util.spec_from_file_location(name, os.path.join(SCRIPTS, *parts))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


lane_table = _load("lane_table", "lib", "lane_table.py")
usage_dims = _load("usage_dims", "lib", "usage_dims.py")
usage_family = _load("usage_family", "lib", "usage_family.py")

BUILDS = ("deepseek-v4.1-flash-1017", "deepseek-v4.1-flash-1214", "deepseek-v4.1-flash")
# spelled like the plan's builds, metered like every other DeepSeek id
NON_BUILDS = ("deepseek-v4.1-flash-1018", "deepseek-v4.1-flash-1", "deepseek-v4.1-flash-12140",
              "deepseek-v4.1-flash-1214-pro", "deepseek-v4-flash", "deepseek-flash",
              "deepseek-v4-pro", "deepseek-v9-test")


class TokenPlanBuilds(unittest.TestCase):

    def test_the_list_is_the_three_explicit_builds(self):
        self.assertEqual(tuple(lane_table.TOKEN_PLAN_BUILDS), BUILDS)

    def test_each_build_is_one_row_of_the_table(self):
        for build in BUILDS:
            with self.subTest(build=build):
                self.assertTrue(lane_table.is_token_plan_build(build))
                self.assertEqual(lane_table.EXACT_ROWS.get(build), ("qwen-token-plan", "prepaid"))
                self.assertEqual((lane_table.lane_for(build), lane_table.plan_of(build)),
                                 ("qwen-token-plan", "prepaid"))

    def test_no_look_alike_is_read_from_a_pattern(self):
        for other in NON_BUILDS:
            with self.subTest(model=other):
                self.assertFalse(lane_table.is_token_plan_build(other))
                self.assertEqual((lane_table.lane_for(other), lane_table.plan_of(other)),
                                 ("ds@ PAYG", "payg"))

    def test_the_predicate_folds_case_and_never_raises(self):
        self.assertTrue(lane_table.is_token_plan_build(" DeepSeek-V4.1-Flash-1214 "))
        self.assertTrue(lane_table.is_token_plan_build("DEEPSEEK-V4.1-FLASH"))
        for value in (None, 42, b"deepseek-v4.1-flash-1214", ["deepseek-v4.1-flash-1214"], ""):
            with self.subTest(value=value):
                self.assertIs(lane_table.is_token_plan_build(value), False)

    def test_usage_dims_reads_every_build_on_every_lane(self):
        # The lane, no lane, and the wire the hub served the build over on
        # 18/12 (`anthropic-deepseek-v4.1-flash-1214.sse`): the MODEL alone
        # states the plan -- before #1801 the store's rule was keyed on the
        # `-1017` literal and read the 1214 build DeepSeek-PAYG.
        for build in BUILDS:
            for provider, parser in (("qwen-token-plan", "openai-sse"),
                                     ("anthropic", "anthropic-sse"),
                                     (None, "openai-sse"), ("", None)):
                with self.subTest(build=build, provider=provider):
                    got = usage_dims.provider_family(provider, build, parser)
                    self.assertEqual((got, usage_dims.payer_class(got, provider)), ("Qwen-TP", "prepaid"))

    def test_usage_dims_keeps_the_look_alikes_metered(self):
        for other in NON_BUILDS:
            for provider in (None, "anthropic", "ds"):
                with self.subTest(model=other, provider=provider):
                    got = usage_dims.provider_family(provider, other, "openai-sse")
                    self.assertEqual((got, usage_dims.payer_class(got, provider)), ("DeepSeek-PAYG", "payg"))

    def test_usage_family_reads_every_build(self):
        for build in BUILDS:
            for label in ("openai", "anthropic", "ds", ""):
                with self.subTest(build=build, label=label):
                    self.assertEqual(usage_family.family_of(label, build), "Qwen Token Plan")
        # compared case-insensitively, like the rest of the rule
        self.assertEqual(usage_family.family_of("anthropic", "DeepSeek-V4.1-Flash-1214"), "Qwen Token Plan")

    def test_usage_family_keeps_the_look_alikes_metered(self):
        for other in NON_BUILDS:
            for label in ("openai", "anthropic", ""):
                with self.subTest(model=other, label=label):
                    self.assertEqual(usage_family.family_of(label, other), "DeepSeek PAYG")


if __name__ == "__main__":
    unittest.main(verbosity=2)
