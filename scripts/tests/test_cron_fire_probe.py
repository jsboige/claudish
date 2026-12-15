#!/usr/bin/env python3
"""Standalone CLI regression tests with synthetic usage-ledger records."""

import json
import os
import pathlib
import subprocess
import sys
import tempfile
import unittest
from datetime import datetime, timedelta, timezone

SCRIPT = pathlib.Path(os.environ.get(
    "CRON_FIRE_PROBE", pathlib.Path(__file__).resolve().parents[1] / "cron-fire-probe.py"))
BASE = datetime(2026, 12, 5, tzinfo=timezone.utc)


def record(minutes, session="aaaaaaaa", workload="cron", machine="machine-a"):
    stamp = (BASE + timedelta(minutes=minutes)).isoformat().replace("+00:00", "Z")
    return {"ts_req": stamp, "machine": machine, "session8": session,
            "workload": workload}


class CronFireProbeTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = pathlib.Path(self.tmp.name)
        self.ledger = self.root / "ledger.ndjson"
        self.sessions = self.root / "sessions.json"
        self.declared = self.root / "declared.json"
        self.output = self.root / "output.json"

    def write_ledger(self, rows):
        self.ledger.write_text("\n".join(
            row if isinstance(row, str) else json.dumps(row) for row in rows
        ) + "\n", encoding="utf-8")

    def write_sessions(self, sessions):
        self.sessions.write_text(json.dumps({"sessions": sessions}), encoding="utf-8")

    def run_probe(self, *args):
        result = subprocess.run(
            [sys.executable, "-I", str(SCRIPT), str(self.ledger),
             "--json", str(self.output), *map(str, args)],
            capture_output=True, text=True, encoding="utf-8", errors="replace",
            timeout=15,
        )
        self.assertEqual(result.returncode, 0, (result.stdout, result.stderr))
        self.assertNotIn("Traceback", result.stderr)
        return json.loads(self.output.read_text(encoding="utf-8"))

    def declared_run(self, rows, expression="0 * * * *", tz_offset="0"):
        self.write_ledger(rows)
        self.write_sessions({"machine-a:lane-a:aaaaaaaa-full": {"n": 10}})
        self.declared.write_text(json.dumps({"machine-a:lane-a": expression}),
                                 encoding="utf-8")
        data = self.run_probe("--sessions", self.sessions, "--declared", self.declared,
                              "--tz-offset-hours", tz_offset)
        return data["seats"]["machine-a:lane-a"]["declared"]

    def test_clusters_at_strict_gap_boundary_and_ignores_non_cron(self):
        self.write_ledger([record(0), record(12), record(25), record(26),
                           record(27, workload="interactive")])
        data = self.run_probe()
        session = data["seats"]["machine-a:?aaaaaaaa"]["sessions"][0]
        self.assertEqual(session["cron_requests"], 4)
        self.assertEqual(len(session["fires"]), 2)
        self.assertEqual(session["fires"][0]["start"], "2026-12-05T00:00:00Z")
        self.assertEqual(session["fires"][0]["end"], "2026-12-05T00:12:00Z")
        self.assertEqual(session["fires"][1]["start"], "2026-12-05T00:25:00Z")
        self.assertEqual(session["intervals_minutes"], [25])

    def test_join_selects_highest_count_and_flags_split(self):
        self.write_ledger([record(0), record(1, "bbbbbbbb")])
        self.write_sessions({"machine-a:wrong:aaaaaaaa-1": {"n": 1},
                             "machine-a:lane-a:aaaaaaaa-2": {"n": 8},
                             "machine-a:lane-a:bbbbbbbb-1": {"n": 2}})
        seats = self.run_probe("--sessions", self.sessions)["seats"]
        self.assertEqual(set(seats), {"machine-a:lane-a"})
        self.assertTrue(seats["machine-a:lane-a"]["split"])
        self.assertEqual({s["session8"] for s in seats["machine-a:lane-a"]["sessions"]},
                         {"aaaaaaaa", "bbbbbbbb"})

    def test_match_29_minutes_after_slot(self):
        declared = self.declared_run([record(0, workload="interactive"), record(29),
                                      record(89), record(120, workload="interactive")])
        self.assertEqual(declared["verdict"], "match")
        self.assertGreaterEqual(len(declared["expected_slots"]), 2)

    def test_mismatch_45_minutes_after_slot(self):
        declared = self.declared_run([record(0, workload="interactive"), record(45),
                                      record(105), record(120, workload="interactive")])
        self.assertEqual(declared["verdict"], "mismatch")
        self.assertGreaterEqual(len(declared["expected_slots"]), 2)

    def test_match_seconds_past_the_thirtieth_minute(self):
        # Real fires land at slot + 30 min + 0.6 to 1.8 s (reviewer, 15/12): the
        # offset is read at minute granularity, so minute +30 is inside the default.
        declared = self.declared_run([record(0, workload="interactive"), record(30 + 2 / 60),
                                      record(90 + 1.5 / 60), record(120, workload="interactive")])
        self.assertEqual(declared["verdict"], "match")

    def test_slot_eligible_only_once_its_window_has_closed(self):
        # Reviewer fixtures (15/12, round 4): an unfired slot at 120 is judged only
        # once the ledger reaches the end of its +30th minute, i.e. slot + 31 min.
        rows = [record(0, workload="interactive"), record(30 + 2 / 60), record(90 + 1.5 / 60)]
        open_edge = self.declared_run(rows + [record(150.5, workload="interactive")])
        self.assertEqual((open_edge["verdict"], open_edge["eligible_slots"]), ("match", 2))
        closed = self.declared_run(rows + [record(151, workload="interactive")])
        self.assertEqual((closed["verdict"], closed["eligible_slots"]), ("mismatch", 3))

    def test_offset_is_truncated_to_the_minute_not_rounded(self):
        declared = self.declared_run([record(0, workload="interactive"), record(30 + 45 / 60),
                                      record(90 + 1.5 / 60), record(120, workload="interactive")])
        self.assertEqual(declared["verdict"], "match")

    def test_mismatch_in_the_thirty_first_minute(self):
        declared = self.declared_run([record(0, workload="interactive"), record(31 + 1 / 60),
                                      record(91 + 1 / 60), record(122, workload="interactive")])
        self.assertEqual(declared["verdict"], "mismatch")

    def test_continuous_session_is_unobservable(self):
        declared = self.declared_run([record(n) for n in range(0, 121, 10)])
        self.assertEqual(declared["verdict"], "unobservable")

    def test_malformed_line_is_ignored(self):
        self.write_ledger([record(0), '{"broken":', record(20)])
        session = self.run_probe()["seats"]["machine-a:?aaaaaaaa"]["sessions"][0]
        self.assertEqual(session["cron_requests"], 2)
        self.assertEqual(len(session["fires"]), 2)

    def test_missing_expected_fire_is_mismatch(self):
        rows = [record(0, workload='interactive'), record(24), record(264),
                record(300, workload='interactive')]
        self.assertEqual(self.declared_run(rows, '23 */2 * * *')['verdict'], 'mismatch')

    def test_first_cluster_is_censored(self):
        rows = [record(0, workload='interactive'), record(1), record(55),
                record(175), record(210, workload='interactive')]
        self.assertEqual(self.declared_run(rows, '25 */2 * * *')['verdict'], 'match')

    def test_opening_cluster_hides_slot_with_one_observable(self):
        rows = [record(0, workload='interactive')] + [record(n) for n in range(1, 131)]
        rows += [record(175), record(210, workload='interactive')]
        result = self.declared_run(rows, '25 */2 * * *')
        self.assertEqual((result['verdict'], result['hidden_slots'], result['eligible_slots']),
                         ('unobservable', 1, 1))

    def test_opening_cluster_hides_slot_with_two_observable(self):
        rows = [record(0, workload='interactive')] + [record(n) for n in range(1, 131)]
        rows += [record(175), record(295), record(330, workload='interactive')]
        result = self.declared_run(rows, '25 */2 * * *')
        self.assertEqual((result['verdict'], result['hidden_slots'], result['eligible_slots']),
                         ('match', 1, 2))

    def test_reviewer_real_shape(self):
        rows = [record(418 + 17 / 60, workload='interactive')]
        rows += [record(n) for n in range(419, 487)]
        rows += [record(593), record(598)] + [record(n) for n in range(713, 754, 10)]
        rows += [record(754 + 56 / 60, workload='interactive')]
        result = self.declared_run(rows, '23 */2 * * *', tz_offset='1')
        self.assertEqual((result['verdict'], result['hidden_slots'], result['eligible_slots']),
                         ('match', 1, 2))

    def test_hidden_boundaries_and_late_clusters(self):
        rows = [record(0, workload='interactive'), record(23), record(33),
                record(96), record(144), record(264), record(320, workload='interactive')]
        result = self.declared_run(rows, '23 */2 * * *')
        self.assertEqual(result['hidden_slots'], 1)  # start is inclusive
        self.assertEqual(result['late_clusters'], 1)  # 96 is 73 minutes after 23
        self.assertEqual(result['verdict'], 'mismatch')

    def test_silent_tool_gap_is_continuation(self):
        rows = [record(0, workload='interactive'), record(24), record(63),
                record(144), record(183), record(200, workload='interactive')]
        self.assertEqual(self.declared_run(rows, '23 */2 * * *')['verdict'], 'match')

    def test_far_future_window_is_bounded(self):
        self.write_ledger([record(0), {'ts_req': '2099-01-01T00:00:00Z',
                           'machine': 'machine-a', 'session8': 'aaaaaaaa'}])
        self.declared.write_text('{"machine-a:?aaaaaaaa": "0 * * * *"}', encoding='utf-8')
        result = subprocess.run([sys.executable, '-I', str(SCRIPT), str(self.ledger),
                                 '--declared', str(self.declared), '--json', str(self.output)],
                                capture_output=True, timeout=3)
        self.assertEqual(result.returncode, 0)
        data = json.loads(self.output.read_text(encoding='utf-8'))
        self.assertEqual(data['seats']['machine-a:?aaaaaaaa']['declared']['verdict'], 'unobservable')

    def test_bad_text_declaration_warns_and_skips(self):
        self.write_ledger([record(0)])
        self.declared.write_text('broken\nmachine-a:?aaaaaaaa = 0 * * * *\n', encoding='utf-8')
        result = subprocess.run([sys.executable, '-I', str(SCRIPT), str(self.ledger),
                                 '--declared', str(self.declared)], capture_output=True, text=True,
                                encoding='utf-8', errors='replace')
        self.assertEqual(result.returncode, 0)
        self.assertIn('line 1', result.stderr)
        self.assertIn('machine-a:?aaaaaaaa', result.stdout)

    def test_unsupported_expression_is_reported(self):
        declared = self.declared_run([record(0), record(120)], "@hourly")
        self.assertEqual(declared["verdict"], "unsupported expression")


if __name__ == "__main__":
    unittest.main()
