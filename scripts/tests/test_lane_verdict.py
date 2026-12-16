#!/usr/bin/env python3
"""Regression tests for lane-verdict.py (#362) on synthetic ledger lines."""

import importlib.util
import json
import os
import pathlib
import subprocess
import sys
import tempfile
import unittest

SCRIPT = pathlib.Path(os.environ.get(
    "LANE_VERDICT", pathlib.Path(__file__).resolve().parents[1] / "lane-verdict.py"))
SPEC = importlib.util.spec_from_file_location("lane_verdict", SCRIPT)
MOD = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MOD)

NOW = "2026-12-15T12:00:00Z"
SINCE = "2026-12-14T12:00:00Z"


def row(machine="myia-po-2027", workspace="claudish", session8="aaaaaaaa",
        ts="2026-12-15T10:00:00Z", **kw):
    base = {"v": 1, "ts": ts, "ts_req": ts, "machine": machine, "workspace": workspace,
            "session8": session8, "workload": None, "model_served": "deepseek-flash",
            "out": 100, "in": 1000, "cache_read": 0, "cache_create": 0, "final": True,
            "status": "ok", "relay": "hub"}
    base.update(kw)
    return base


def pr(number=5, body="", created="2026-12-15T09:00:00Z", merged=None,
       repo="https://api.github.com/repos/jsboige/CoursIA"):
    return {"repository_url": repo, "number": number, "created_at": created, "body": body,
            "pull_request": {"merged_at": merged}}


def write_ledger(folder, rows, day="2026-12-15"):
    path = pathlib.Path(folder) / ("usage-" + day + ".ndjson")
    path.write_text("\n".join(json.dumps(r) for r in rows) + "\n", encoding="utf-8")
    return path


class AttributionTests(unittest.TestCase):
    def test_first_grain_line_names_the_lane(self):
        body = "Grain: #1234 something lane <myia-po-2027:CoursIA-2>\n\nmore text"
        self.assertEqual(MOD.parse_pr_attribution(body), {"myia-po-2027:CoursIA-2"})

    def test_lane_line_survives(self):
        body = "title\n\nSome text.\n\nLane: myia-ai-01:claudish\n"
        self.assertEqual(MOD.parse_pr_attribution(body), {"myia-ai-01:claudish"})

    def test_no_rule_means_unattributed(self):
        self.assertEqual(MOD.parse_pr_attribution("just a body, no attribution"), set())

    def test_grain_line_without_angle_brackets_is_not_guessed(self):
        body = "Grain: #1234 lane myia-po-2027:CoursIA-2\n"
        self.assertEqual(MOD.parse_pr_attribution(body), set())

    def test_only_the_first_grain_line_speaks(self):
        body = "Grain: #1 no lane here\nGrain: #2 lane <myia-po-2027:other>\n"
        self.assertEqual(MOD.parse_pr_attribution(body), set())


class VerdictTests(unittest.TestCase):
    def compute(self, rows, items=(), declared=None, seuil_out=1000000, gap=12):
        with tempfile.TemporaryDirectory() as tmp:
            path = write_ledger(tmp, rows)
            rws, _ = MOD.read_ledger([path], MOD.timestamp(SINCE), MOD.timestamp(NOW))
        return MOD.compute(rws, [MOD.normalize_pr(i) for i in items], declared or {},
                           MOD.timestamp(SINCE), MOD.timestamp(NOW), gap, seuil_out)

    def test_produit_by_created_pr(self):
        result = self.compute([row()], [pr(body="Grain: #5 lane <myia-po-2027:claudish>")])
        entry = result["entries"]["myia-po-2027:claudish"]
        self.assertEqual(entry["verdict"], "produit")
        self.assertEqual(entry["pr_created"], 1)

    def test_produit_by_merged_pr(self):
        item = pr(body="Lane: myia-po-2027:claudish", created="2026-12-10T09:00:00Z",
                  merged="2026-12-15T08:00:00Z")
        result = self.compute([row()], [item])
        entry = result["entries"]["myia-po-2027:claudish"]
        self.assertEqual(entry["verdict"], "produit")
        self.assertEqual(entry["pr_merged"], 1)

    def test_consomme_sans_produire_above_threshold(self):
        result = self.compute([row(out=2000000)], [])
        self.assertEqual(result["entries"]["myia-po-2027:claudish"]["verdict"],
                         "consomme sans produire")

    def test_threshold_is_strict(self):
        result = self.compute([row(out=1000000)], [])
        self.assertEqual(result["entries"]["myia-po-2027:claudish"]["verdict"], "sous le seuil")

    def test_arrete_is_a_declared_lane_with_no_line(self):
        result = self.compute([row()], [], declared={"myia-po-2027:CoursIA-2": "17 */5 * * *"})
        entry = result["entries"]["myia-po-2027:CoursIA-2"]
        self.assertEqual(entry["verdict"], "arrete")
        self.assertIn("AUTONOMOUS", entry["notes"])

    def test_doublon_two_sessions_firing_together(self):
        rows = [row(session8="aaaaaaaa", workload="cron", ts="2026-12-15T10:00:00Z"),
                row(session8="bbbbbbbb", workload="cron", ts="2026-12-15T10:05:00Z")]
        result = self.compute(rows, [])
        entry = result["entries"]["myia-po-2027:claudish"]
        self.assertEqual(entry["verdict"], "doublon")
        self.assertEqual(entry["doublon"], [["aaaaaaaa", "bbbbbbbb"]])
        self.assertEqual(entry["cron_sessions"], 2)

    def test_two_sessions_far_apart_are_not_a_doublon(self):
        rows = [row(session8="aaaaaaaa", workload="cron", ts="2026-12-15T08:00:00Z"),
                row(session8="bbbbbbbb", workload="cron", ts="2026-12-15T11:00:00Z")]
        result = self.compute(rows, [])
        entry = result["entries"]["myia-po-2027:claudish"]
        self.assertEqual(entry["verdict"], "sous le seuil")
        self.assertEqual(entry["doublon"], [])

    def test_non_cron_rows_never_make_a_doublon(self):
        rows = [row(session8="aaaaaaaa", ts="2026-12-15T10:00:00Z"),
                row(session8="bbbbbbbb", ts="2026-12-15T10:01:00Z")]
        result = self.compute(rows, [])
        self.assertEqual(result["entries"]["myia-po-2027:claudish"]["verdict"], "sous le seuil")

    def test_payg_out_counts_only_metered_plans(self):
        rows = [row(model_served="deepseek-flash", out=400),
                row(model_served="glm-5.3", out=600)]
        result = self.compute(rows, [])
        entry = result["entries"]["myia-po-2027:claudish"]
        self.assertEqual(entry["out"], 1000)
        self.assertEqual(entry["payg_out"], 400)

    def test_unattributed_pr_lands_in_its_own_bucket(self):
        result = self.compute([row()], [pr(body="no attribution here")])
        self.assertEqual(result["entries"]["myia-po-2027:claudish"]["verdict"], "sous le seuil")
        self.assertEqual(result["unattributed_prs"], {"created": 1, "merged": 0})

    def test_missing_workspace_is_a_named_bucket(self):
        result = self.compute([row(workspace="-")], [])
        entry = result["entries"]["myia-po-2027:(non attribue)"]
        self.assertEqual(entry["verdict"], "non attribue")

    def test_sessions_map_resolves_a_missing_workspace(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = write_ledger(tmp, [row(workspace=None)])
            rws, _ = MOD.read_ledger([path], MOD.timestamp(SINCE), MOD.timestamp(NOW))
        result = MOD.compute(rws, [], {}, MOD.timestamp(SINCE), MOD.timestamp(NOW), 12, 1000000,
                             sessions={"myia-po-2027:aaaaaaaa": "CoursIA-2"})
        self.assertIn("myia-po-2027:CoursIA-2", result["entries"])


class CliTests(unittest.TestCase):
    def run_cli(self, *args):
        # -X utf8 survives -I (which ignores PYTHONIOENCODING); the script also
        # reconfigures its own streams, so a cp1252 seat never dies on an accent.
        env = dict(os.environ, PYTHONIOENCODING="utf-8")
        return subprocess.run([sys.executable, "-I", "-X", "utf8", str(SCRIPT), *args],
                              capture_output=True, text=True, encoding="utf-8",
                              errors="replace", env=env)

    def test_end_to_end_writes_json_and_verdicts(self):
        with tempfile.TemporaryDirectory() as tmp:
            write_ledger(tmp, [row(out=500)])
            declared = pathlib.Path(tmp) / "cron-declared.json"
            declared.write_text(json.dumps({"schema": "cron-declared/1", "seats": {
                "myia-po-2027:claudish": {"crons": [{"expr": "17 */5 * * *", "recurring": True}]},
                "myia-po-2027:CoursIA-2": {"crons": [{"expr": "17 */5 * * *", "recurring": True}]}}}),
                encoding="utf-8")
            prs = pathlib.Path(tmp) / "prs.json"
            prs.write_text(json.dumps([pr(body="Grain: #5 lane <myia-po-2027:claudish>")]),
                           encoding="utf-8")
            out = pathlib.Path(tmp) / "verdict.json"
            done = self.run_cli("--ledger-dir", tmp, "--now", NOW, "--hours", "24",
                                "--declared", str(declared), "--prs", str(prs), "--json", str(out))
            self.assertEqual(done.returncode, 0, done.stderr)
            self.assertIn("myia-po-2027:claudish", done.stdout)
            saved = json.loads(out.read_text(encoding="utf-8"))
            self.assertEqual(saved["entries"]["myia-po-2027:claudish"]["verdict"], "produit")
            self.assertEqual(saved["entries"]["myia-po-2027:CoursIA-2"]["verdict"], "arrete")
            self.assertEqual(saved["ledger"]["lines"], 1)

    def test_compact_prints_the_table_only_and_dir_is_an_alias(self):
        with tempfile.TemporaryDirectory() as tmp:
            write_ledger(tmp, [row(out=500)])
            prs = pathlib.Path(tmp) / "prs.json"
            prs.write_text("[]", encoding="utf-8")
            done = self.run_cli("--dir", tmp, "--now", NOW, "--hours", "24", "--compact",
                                "--prs", str(prs))
            self.assertEqual(done.returncode, 0, done.stderr)
            self.assertIn("myia-po-2027:claudish", done.stdout)
            self.assertIn("sous le seuil", done.stdout)
            self.assertNotIn("Verdict par lane", done.stdout)
            self.assertNotIn("Angles morts", done.stdout)
            self.assertNotIn("journal :", done.stdout)
            self.assertTrue(all(ord(c) < 128 for c in done.stdout))

    def test_empty_ledger_is_not_a_verdict(self):
        with tempfile.TemporaryDirectory() as tmp:
            (pathlib.Path(tmp) / "usage-2026-12-15.ndjson").write_text("", encoding="utf-8")
            done = self.run_cli("--ledger-dir", tmp, "--now", NOW, "--prs",
                                str(pathlib.Path(tmp) / "prs.json"))
            self.assertEqual(done.returncode, 2)
            self.assertIn("aucun journal lisible", done.stderr)

    def test_missing_ledger_is_not_a_verdict(self):
        with tempfile.TemporaryDirectory() as tmp:
            done = self.run_cli("--ledger-dir", tmp, "--now", NOW, "--prs",
                                str(pathlib.Path(tmp) / "prs.json"))
            self.assertEqual(done.returncode, 2)


if __name__ == "__main__":
    unittest.main()
