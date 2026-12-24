#!/usr/bin/env python3
"""Regression tests for lane-verdict.py (#362) on synthetic ledger lines.

No network: PRs come from `--prs` files, the session map and the cron
declarations live under a throwaway `--home`.
"""

import datetime as dt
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
       repo="https://api.github.com/repos/jsboige/CoursIA", merge_message=None, head_message=None,
       author_type="User"):
    return {"repository_url": repo, "number": number, "created_at": created, "body": body,
            "pull_request": {"merged_at": merged}, "merge_commit_message": merge_message,
            "head_commit_message": head_message, "user": {"type": author_type}}


def write_ledger(folder, rows, day="2026-12-15"):
    path = pathlib.Path(folder) / ("usage-" + day + ".ndjson")
    path.write_text("\n".join(json.dumps(r) for r in rows) + "\n", encoding="utf-8")
    return path


def at(**kw):
    return MOD.timestamp("2026-12-15T10:00:00Z") + dt.timedelta(**kw)


class AttributionTests(unittest.TestCase):
    def test_first_grain_line_names_the_lane(self):
        body = "Grain: #1234 something lane <myia-po-2027:CoursIA-2>\n\nmore text"
        self.assertEqual(MOD.parse_pr_attribution(body), {"myia-po-2027:CoursIA-2"})

    def test_lane_line_survives(self):
        body = "title\n\nSome text.\n\nLane: myia-ai-01:claudish\n"
        self.assertEqual(MOD.parse_pr_attribution(body), {"myia-ai-01:claudish"})

    def test_no_rule_means_unattributed(self):
        self.assertEqual(MOD.parse_pr_attribution("just a body, no attribution"), set())

    def test_the_canonical_grain_line_has_no_angle_brackets(self):
        # variation-protocol.md writes `lane <machine:workspace>` as a placeholder.
        body = "Grain: MED/notebook-dotnet -- lane myia-po-2024:CoursIA-2 -- prev: MED/x #34180\n"
        self.assertEqual(MOD.parse_pr_attribution(body), {"myia-po-2024:CoursIA-2"})
        body = "Grain: LIGHT/infra -- lane `myia-ai-01:CoursIA`.\n"
        self.assertEqual(MOD.parse_pr_attribution(body), {"myia-ai-01:CoursIA"})

    def test_a_grain_line_without_a_machine_workspace_shape_is_not_guessed(self):
        self.assertEqual(MOD.parse_pr_attribution("Grain: #1234 lane claudish\n"), set())

    def test_only_the_first_grain_line_speaks(self):
        body = "Grain: #1 no lane here\nGrain: #2 lane <myia-po-2027:other>\n"
        self.assertEqual(MOD.parse_pr_attribution(body), set())


class SourceTests(unittest.TestCase):
    """The lane comes from the merge commit, else the head commit, else the body."""

    MERGED = "2026-12-15T08:00:00Z"

    def attributed(self, **kw):
        item = MOD.normalize_pr(pr(**kw))
        return item["lanes"], item["source"]

    def test_merge_commit_trailer(self):
        self.assertEqual(
            self.attributed(merged=self.MERGED, merge_message="feat: x (#5)\n\nLane: myia-po-2027:claudish\n",
                            head_message="y\n\nLane: myia-po-2023:claudish",
                            body="Lane: myia-po-2025:claudish"),
            (["myia-po-2027:claudish"], "merge"))

    def test_head_commit_trailer_when_the_merge_commit_names_none(self):
        self.assertEqual(
            self.attributed(merged=self.MERGED, merge_message="Merge pull request #5 from a/b",
                            head_message="fix: y\r\n\r\nLane: myia-po-2023:claudish\r\nCo-Authored-By: z",
                            body="Lane: myia-po-2025:claudish"),
            (["myia-po-2023:claudish"], "head"))

    def test_body_when_no_commit_names_a_lane(self):
        self.assertEqual(
            self.attributed(merged=self.MERGED, merge_message="squash without trailer",
                            head_message="fix: y", body="Lane: myia-po-2025:claudish"),
            (["myia-po-2025:claudish"], "body"))

    def test_an_unmerged_pr_has_no_merge_commit_to_read(self):
        self.assertEqual(
            self.attributed(merge_message="test merge\n\nLane: myia-po-2027:claudish",
                            head_message="fix: y\n\nLane: myia-po-2023:claudish"),
            (["myia-po-2023:claudish"], "head"))

    def test_nothing_names_a_lane(self):
        self.assertEqual(self.attributed(merged=self.MERGED, merge_message="a", head_message="b"), ([], None))

    def test_the_source_is_counted_per_lane_and_printed(self):
        items = [MOD.normalize_pr(i) for i in (
            pr(number=1, head_message="a\n\nLane: myia-po-2027:claudish"),
            pr(number=2, body="Lane: myia-po-2027:claudish"),
            pr(number=3, merged=self.MERGED, merge_message="a\n\nLane: myia-po-2027:claudish"))]
        result = MOD.compute([], items, {}, MOD.timestamp(SINCE), MOD.timestamp(NOW), 12, 1000000)
        entry = result["entries"]["myia-po-2027:claudish"]
        self.assertEqual(entry["pr_sources"], {"head": 1, "body": 1, "merge": 1})
        for compact in (False, True):
            text = MOD.render(result, {"lines": 1, "malformed": 0, "missing": []}, compact=compact)
            self.assertIn("source PR", text)
            self.assertIn("merge 1 head 1 body 1", text)


class OffLaneTests(unittest.TestCase):
    """A PR that is nobody's lane work, by its own declaration, suspends no verdict."""

    def verdict(self, *prs):
        items = [MOD.normalize_pr(i) for i in prs]
        rows = [row(out=2000000, _time=at())]
        result = MOD.compute(rows, items, {}, MOD.timestamp(SINCE), MOD.timestamp(NOW), 12, 1000000)
        return result, result["entries"]["myia-po-2027:claudish"]["verdict"]

    def test_bot_and_off_fleet_prs_are_set_aside_and_named(self):
        repo = "https://api.github.com/repos/jsboige/claudish"
        result, verdict = self.verdict(
            pr(number=1, author_type="Bot", repo=repo),
            pr(number=2, body="**Hors flotte — session cloud.**\n\ntexte", repo=repo))
        self.assertEqual(verdict, "consomme sans produire")
        self.assertEqual(result["unattributed_prs"]["off_lane"], {"bot": 1, "hors flotte": 1})
        text = MOD.render(result, {"lines": 1, "malformed": 0, "missing": []}, compact=True)
        self.assertIn("PR hors lane : bot 1, hors flotte 1", text)

    def test_a_mention_further_down_is_not_a_declaration(self):
        repo = "https://api.github.com/repos/jsboige/claudish"
        result, verdict = self.verdict(pr(number=1, body="Titre\n\nHors flotte aussi concernee.", repo=repo))
        self.assertEqual(verdict, "non concluant")
        self.assertEqual(result["unattributed_prs"]["off_lane"], {})

    def test_a_bot_pr_that_names_a_lane_still_counts_for_it(self):
        item = MOD.normalize_pr(pr(author_type="Bot", body="Lane: myia-po-2027:claudish"))
        self.assertEqual((item["lanes"], item["off_lane"]), (["myia-po-2027:claudish"], None))


class SearchTests(unittest.TestCase):
    """gh_search reads GraphQL pages without a call per PR; a partial read is no read."""

    def run_with(self, stdout, returncode=0):
        calls = []

        def fake_run(command, **kw):
            calls.append(command)
            return subprocess.CompletedProcess(command, returncode, stdout, "")

        real = MOD.subprocess.run
        MOD.subprocess.run = fake_run
        try:
            return MOD.gh_search("repo:o/r is:pr"), calls
        finally:
            MOD.subprocess.run = real

    def page(self, nodes, count=None):
        return {"data": {"search": {"issueCount": len(nodes) if count is None else count,
                                    "nodes": nodes}}}

    def node(self, number, **kw):
        base = {"number": number, "body": "", "createdAt": "2026-12-15T09:00:00Z", "mergedAt": None,
                "repository": {"nameWithOwner": "jsboige/CoursIA"}, "mergeCommit": None,
                "commits": {"nodes": [{"commit": {"message": "h\n\nLane: myia-po-2027:claudish"}}]}}
        base.update(kw)
        return base

    def test_pages_map_to_search_shaped_items_in_one_call(self):
        pages = [self.page([self.node(1), {}]),
                 self.page([self.node(2, mergedAt="2026-12-15T10:00:00Z",
                                      mergeCommit={"message": "m\n\nLane: myia-ai-01:claudish"})])]
        items, calls = self.run_with(json.dumps(pages))
        self.assertEqual(len(calls), 1)
        first, second = [MOD.normalize_pr(i) for i in items]
        self.assertEqual((first["repo"], first["lanes"], first["source"]),
                         ("jsboige/CoursIA", ["myia-po-2027:claudish"], "head"))
        self.assertEqual((second["lanes"], second["source"]), (["myia-ai-01:claudish"], "merge"))

    def test_more_results_than_the_search_cap_is_not_a_read(self):
        items, _ = self.run_with(json.dumps([self.page([self.node(1)], count=1001)]))
        self.assertIsNone(items)

    def test_a_refused_or_garbled_call_is_not_a_read(self):
        self.assertIsNone(self.run_with("", returncode=1)[0])
        self.assertIsNone(self.run_with('[{"errors": [{"message": "x"}]}]')[0])


class SessionMapTests(unittest.TestCase):
    def test_session_map_reads_the_form_lane_board_writes(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = pathlib.Path(tmp) / "session-map.json"
            path.write_text(json.dumps({
                "myia-ai-01:3558e5cf": {"workspace": "CoursIA", "first_seen": "x", "last_seen": "y"},
                "myia-ai-01:0e629c22": {"workspace": "CoursIA-2"}}), encoding="utf-8")
            sessions = MOD.session_workspaces(path)
        self.assertEqual(sessions["myia-ai-01:3558e5cf"]["workspace"], "CoursIA")
        lane = MOD.lane_of(row(machine="myia-ai-01", workspace=None, session8="3558e5cf"), sessions)
        self.assertEqual(lane, "myia-ai-01:CoursIA")

    def test_session_map_converts_the_legacy_form(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = pathlib.Path(tmp) / "live.json"
            path.write_text(json.dumps({"sessions": {
                "myia-po-2027:CoursIA-2:aaaabbbbcccc": {"n": 3}}}), encoding="utf-8")
            sessions = MOD.session_workspaces(path)
        # The legacy key is cut to the session's 8 characters, as the map is keyed.
        self.assertEqual(sessions, {"myia-po-2027:aaaabbbb": {"workspace": "CoursIA-2"}})

    def test_a_missing_or_unreadable_map_is_an_empty_one(self):
        self.assertEqual(MOD.session_workspaces(None), {})
        with tempfile.TemporaryDirectory() as tmp:
            path = pathlib.Path(tmp) / "session-map.json"
            path.write_text("{not json", encoding="utf-8")
            self.assertEqual(MOD.session_workspaces(path), {})


class VerdictTests(unittest.TestCase):
    def compute(self, rows, items=(), declared=None, seuil_out=1000000, gap=12, **kw):
        # The rows take the road a real ledger takes: written, then read back.
        with tempfile.TemporaryDirectory() as tmp:
            path = write_ledger(tmp, rows)
            read, _ = MOD.read_ledger([path], MOD.timestamp(SINCE), MOD.timestamp(NOW))
        items = [MOD.normalize_pr(i) for i in items]
        return MOD.compute(read, items, declared or {}, MOD.timestamp(SINCE), MOD.timestamp(NOW),
                           gap, seuil_out, **kw)

    # -- the ordered control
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
        declared = {"myia-po-2027:claudish": "17 */5 * * *"}
        result = self.compute(rows, [], declared=declared)
        entry = result["entries"]["myia-po-2027:claudish"]
        self.assertEqual(entry["verdict"], "doublon")
        self.assertEqual(entry["doublon"], [["aaaaaaaa", "bbbbbbbb"]])
        self.assertEqual(entry["cron_sessions"], 2)
        self.assertEqual(entry["declared_crons"], 1)
        self.assertIn("crons declares : 1", entry["notes"])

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
        entry = self.compute(rows, [])["entries"]["myia-po-2027:claudish"]
        self.assertEqual((entry["out"], entry["payg_out"]), (1000, 400))

    # -- N4: the --gap boundary, on both sides
    def test_fire_gap_boundary_is_pinned(self):
        self.assertEqual(len(MOD.fire_intervals([at(), at(minutes=12)], 12)), 1)
        self.assertEqual(len(MOD.fire_intervals([at(), at(minutes=12, seconds=1)], 12)), 2)

    def test_fire_gap_boundary_through_the_verdict(self):
        declared = {"myia-po-2027:claudish": "17 */5 * * *"}
        edge = [row(session8="aaaaaaaa", workload="cron", ts="2026-12-15T10:00:00Z"),
                row(session8="aaaaaaaa", workload="cron", ts="2026-12-15T10:12:00Z")]
        apart = [edge[0], row(session8="aaaaaaaa", workload="cron", ts="2026-12-15T10:12:01Z")]
        self.assertEqual(self.compute(edge, [], declared=declared)["entries"]["myia-po-2027:claudish"]["fires"], 1)
        self.assertEqual(self.compute(apart, [], declared=declared)["entries"]["myia-po-2027:claudish"]["fires"], 2)

    # -- PRs nobody attributes: a per-repo bucket (B2)
    def test_unattributed_pr_is_counted_total_and_per_repo(self):
        items = [pr(number=1, body="no attribution here"),
                 pr(number=2, body="no attribution either",
                    repo="https://api.github.com/repos/jsboige/claudish")]
        result = self.compute([row()], items)
        unattributed = result["unattributed_prs"]
        self.assertEqual((unattributed["created"], unattributed["merged"], unattributed["any"]), (2, 0, 2))
        self.assertEqual(unattributed["by_repo"], {
            "jsboige/CoursIA": {"created": 1, "merged": 0, "any": 1},
            "jsboige/claudish": {"created": 1, "merged": 0, "any": 1}})
        self.assertEqual(result["entries"]["myia-po-2027:claudish"]["verdict"], "sous le seuil")

    def test_orphan_pr_in_the_lane_repo_makes_consumption_inconclusive(self):
        result = self.compute([row(workspace="CoursIA-2", out=2000000)],
                              [pr(number=1, body="no attribution here")])
        entry = result["entries"]["myia-po-2027:CoursIA-2"]
        self.assertEqual(entry["verdict"], "non concluant")
        self.assertEqual(entry["repo"], "jsboige/CoursIA")
        self.assertIn("1 PR non attribuee(s) sur jsboige/CoursIA", entry["notes"])

    def test_orphan_pr_in_another_repo_leaves_the_verdict_stand(self):
        result = self.compute([row(workspace="CoursIA-2", out=2000000)],
                              [pr(number=1, body="no attribution",
                                  repo="https://api.github.com/repos/jsboige/claudish")])
        self.assertEqual(result["entries"]["myia-po-2027:CoursIA-2"]["verdict"],
                         "consomme sans produire")

    def test_lane_of_an_unknown_repo_is_inconclusive_while_prs_are_orphans(self):
        result = self.compute([row(workspace="Maintenance", out=2000000)],
                              [pr(number=1, body="no attribution here")])
        entry = result["entries"]["myia-po-2027:Maintenance"]
        self.assertIsNone(entry["repo"])
        self.assertEqual(entry["verdict"], "non concluant")
        clean = self.compute([row(workspace="Maintenance", out=2000000)], [])
        self.assertEqual(clean["entries"]["myia-po-2027:Maintenance"]["verdict"],
                         "consomme sans produire")

    def test_prs_that_could_not_be_read_make_consumption_inconclusive(self):
        result = self.compute([row(out=2000000)], [], pr_source="gh indisponible")
        entry = result["entries"]["myia-po-2027:claudish"]
        self.assertEqual(entry["verdict"], "non concluant")
        self.assertIn("PR non lues", entry["notes"])

    # -- lines without a workspace: a bucket, and `arrete` suspended (B1, N3)
    def bucket(self, workspace, session8="aaaaaaaa"):
        # The bucket's name is lane-board.py's own (`fold`), not a copy here.
        return "myia-po-2027:" + MOD.lane_board.fold("myia-po-2027", workspace, session8)

    def test_missing_workspace_is_a_named_bucket(self):
        result = self.compute([row(workspace=None)], [])
        name = self.bucket(None)
        self.assertTrue(name.startswith("myia-po-2027:("))
        entry = result["entries"][name]
        self.assertEqual(entry["verdict"], "non attribue")
        self.assertEqual(entry["out"], 100)

    def test_an_unreadable_folder_is_lane_boards_bucket_not_a_hardcode(self):
        result = self.compute([row(workspace="c23")], [])
        entry = result["entries"][self.bucket("c23")]
        self.assertEqual(entry["verdict"], "non attribue")

    def test_the_unreadable_list_is_lane_boards_not_ours(self):
        self.assertEqual(MOD.lane_board.fold("myia-po-2027", "-", "aaaaaaaa").startswith("("), True)
        self.assertEqual(MOD.lane_board.fold("myia-po-2027", ".tmp", "aaaaaaaa").startswith("("), True)
        self.assertEqual(MOD.lane_board.fold("myia-po-2027", "claudish", "aaaaaaaa"), "claudish")

    def test_sessions_map_resolves_a_missing_workspace(self):
        sessions = {"myia-po-2027:aaaaaaaa": {"workspace": "CoursIA-2"}}
        result = self.compute([row(workspace=None)], [], sessions=sessions)
        self.assertIn("myia-po-2027:CoursIA-2", result["entries"])
        self.assertNotIn(self.bucket(None), result["entries"])

    def test_the_map_gives_a_hidden_lane_its_lines_back(self):
        # The review's finding on the hub ledger: a declared lane read `arrete`
        # while its lines sat in the machine's bucket.
        rows = [row(session8="3558e5cf", workspace=None, out=500)] * 9 + [row(workspace=None, out=500)]
        declared = {"myia-po-2027:CoursIA-2": "17 */5 * * *", "myia-po-2027:vllm": "23 */5 * * *"}
        without = self.compute(rows, [], declared=declared)
        self.assertEqual(without["entries"]["myia-po-2027:CoursIA-2"]["verdict"], "non concluant")
        sessions = {"myia-po-2027:3558e5cf": {"workspace": "CoursIA-2", "first_seen": "x", "last_seen": "y"}}
        with_map = self.compute(rows, [], declared=declared, sessions=sessions)
        self.assertEqual(with_map["entries"]["myia-po-2027:CoursIA-2"]["verdict"], "sous le seuil")
        self.assertEqual(with_map["entries"]["myia-po-2027:CoursIA-2"]["out"], 4500)
        self.assertEqual(with_map["entries"]["myia-po-2027:vllm"]["verdict"], "arrete")
        self.assertEqual(with_map["sans_workspace"]["share"], 10.0)
        self.assertEqual(with_map["session_map_size"], 1)

    def test_a_doublon_without_a_declaration_says_zero(self):
        rows = [row(session8="aaaaaaaa", workload="cron"), row(session8="bbbbbbbb", workload="cron")]
        entry = self.compute(rows, [])["entries"]["myia-po-2027:claudish"]
        self.assertEqual(entry["verdict"], "doublon")
        self.assertEqual(entry["declared_crons"], 0)
        self.assertIn("crons declares : 0", entry["notes"])

    def test_a_lane_named_by_a_path_finds_its_repo(self):
        self.assertEqual(MOD.repo_for_lane("myia-po-2027:d:/dev/CoursIA-2"), "jsboige/CoursIA")
        self.assertEqual(MOD.repo_for_lane("myia-po-2027:C:\\Dev\\CoursIA"), "jsboige/CoursIA")
        self.assertEqual(MOD.repo_for_lane("myia-po-2027:wt-1701 (worktree?)"), None)
        self.assertEqual(MOD.REPOS, MOD.lane_board.REPOS)

    def test_arrete_is_suspended_where_the_machine_has_unreadable_lines(self):
        rows = [row(session8="11111111", workspace=None, out=500),
                row(session8="22222222", workspace=None, out=500)]
        declared = {"myia-po-2027:CoursIA-2": "17 */5 * * *"}
        result = self.compute(rows, [], declared=declared)
        entry = result["entries"]["myia-po-2027:CoursIA-2"]
        self.assertEqual(entry["verdict"], "non concluant")
        self.assertIn("100.0 % des lignes de myia-po-2027 sans workspace", entry["notes"])
        self.assertEqual(result["sans_workspace"]["share"], 100.0)

    def test_arrete_stands_below_the_unreadable_threshold_and_falls_above_it(self):
        declared = {"myia-po-2027:CoursIA-2": "17 */5 * * *"}
        rows = [row(session8=str(i) * 8) for i in range(9)] + [row(session8="9" * 8, workspace=None)]
        self.assertEqual(self.compute(rows, [], declared=declared)["entries"]["myia-po-2027:CoursIA-2"]["verdict"],
                         "arrete")
        rows = [row(session8=str(i) * 8) for i in range(8)] + [
            row(session8="8" * 8, workspace=None), row(session8="9" * 8, workspace=None)]
        self.assertEqual(self.compute(rows, [], declared=declared)["entries"]["myia-po-2027:CoursIA-2"]["verdict"],
                         "non concluant")

    def test_arrete_suspension_is_the_machine_s_own_share(self):
        rows = [row(machine="myia-ai-01", session8="11111111", workspace=None, out=700)]
        declared = {"myia-po-2027:CoursIA-2": "17 */5 * * *", "myia-ai-01:vllm": "23 */5 * * *"}
        entries = self.compute(rows, [], declared=declared)["entries"]
        self.assertEqual(entries["myia-po-2027:CoursIA-2"]["verdict"], "arrete")
        self.assertEqual(entries["myia-ai-01:vllm"]["verdict"], "non concluant")
        by_machine = self.compute(rows, [], declared=declared)["sans_workspace"]["by_machine"]
        self.assertEqual(by_machine["myia-ai-01"]["out_unreadable"], 700)

    def test_an_underestimated_out_is_said_not_hidden(self):
        rows = [row(session8="11111111", out=100)] * 4 + [row(session8="22222222", workspace=None, out=100)]
        entry = self.compute(rows, [])["entries"]["myia-po-2027:claudish"]
        self.assertEqual(entry["verdict"], "sous le seuil")
        self.assertIn("out sous-estime : 20.0 % des lignes de myia-po-2027 sans workspace", entry["notes"])

    # -- N1: the threshold is a rate
    def test_the_default_threshold_scales_with_the_window(self):
        self.assertEqual(MOD.seuil_for_window(48)[0], 2000000)
        self.assertEqual(MOD.seuil_for_window(12)[0], 500000)
        self.assertIn("1000000 par 24 h sur 48 h", MOD.seuil_for_window(48)[1])

    def test_an_explicit_threshold_is_per_window(self):
        seuil, note = MOD.seuil_for_window(48, 1000000)
        self.assertEqual((seuil, note), (1000000, "1000000 (fixe, par fenetre)"))

    # -- N2: zero and a few hundred tokens never read alike
    def test_tok_keeps_zero_and_small_values_apart(self):
        self.assertEqual([MOD.tok(v) for v in (0, 1, 499, 1000, 1500, 25000)],
                         ["0", "1", "499", "1.0k", "1.5k", "25k"])


class CliTests(unittest.TestCase):
    def run_cli(self, *args, home):
        # -X utf8 survives -I (which ignores PYTHONIOENCODING); the script also
        # reconfigures its own streams, so a cp1252 seat never dies on an accent.
        env = dict(os.environ, PYTHONIOENCODING="utf-8")
        return subprocess.run([sys.executable, "-I", "-X", "utf8", str(SCRIPT), "--home", home, *args],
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
                                "--declared", str(declared), "--prs", str(prs), "--json", str(out),
                                home=tmp)
            self.assertEqual(done.returncode, 0, done.stderr)
            self.assertIn("myia-po-2027:claudish", done.stdout)
            self.assertIn("0.0 %) ; carte des sessions : absent", done.stdout)
            saved = json.loads(out.read_text(encoding="utf-8"))
            self.assertEqual(saved["entries"]["myia-po-2027:claudish"]["verdict"], "produit")
            self.assertEqual(saved["entries"]["myia-po-2027:CoursIA-2"]["verdict"], "arrete")
            self.assertEqual(saved["ledger"]["lines"], 1)

    def test_the_session_map_under_home_is_read_by_default(self):
        with tempfile.TemporaryDirectory() as tmp:
            write_ledger(tmp, [row(workspace=None, session8="3558e5cf")])
            (pathlib.Path(tmp) / "lane-board").mkdir()
            (pathlib.Path(tmp) / "lane-board" / "session-map.json").write_text(json.dumps(
                {"myia-po-2027:3558e5cf": {"workspace": "CoursIA-2", "first_seen": "x", "last_seen": "y"}}),
                encoding="utf-8")
            done = self.run_cli("--dir", tmp, "--now", NOW, "--prs", str(pathlib.Path(tmp) / "none.json"),
                                home=tmp)
            self.assertEqual(done.returncode, 0, done.stderr)
            self.assertIn("myia-po-2027:CoursIA-2", done.stdout)
            self.assertIn("(1 sessions)", done.stdout)
            self.assertNotIn("(non attribu", done.stdout)
            self.assertNotIn("workspace illisible", done.stdout)

    def test_a_session_map_given_and_missing_is_said(self):
        with tempfile.TemporaryDirectory() as tmp:
            write_ledger(tmp, [row(out=500)])
            done = self.run_cli("--dir", tmp, "--now", NOW, "--sessions",
                                str(pathlib.Path(tmp) / "nowhere.json"),
                                "--prs", str(pathlib.Path(tmp) / "prs.json"), home=tmp)
            self.assertEqual(done.returncode, 0, done.stderr)
            self.assertIn("carte des sessions illisible", done.stderr)
            self.assertIn("carte des sessions : absente (0 sessions)", done.stdout)

    def test_the_threshold_scales_on_the_cli(self):
        with tempfile.TemporaryDirectory() as tmp:
            write_ledger(tmp, [row(out=1500000)])
            prs = str(pathlib.Path(tmp) / "prs.json")
            pathlib.Path(prs).write_text("[]", encoding="utf-8")
            day = self.run_cli("--dir", tmp, "--now", NOW, "--prs", prs, home=tmp)
            two_days = self.run_cli("--dir", tmp, "--now", NOW, "--hours", "48", "--prs", prs, home=tmp)
            fixed = self.run_cli("--dir", tmp, "--now", NOW, "--hours", "48", "--seuil-out", "1000000",
                                 "--prs", prs, home=tmp)
        self.assertIn("consomme sans produire", day.stdout)
        self.assertIn("1000000 par 24 h sur 24 h", day.stdout)
        self.assertNotIn("consomme sans produire", two_days.stdout)
        self.assertIn("2000000 (1000000 par 24 h sur 48 h)", two_days.stdout)
        self.assertIn("1000000 (fixe, par fenetre)", fixed.stdout)
        self.assertIn("consomme sans produire", fixed.stdout)

    def test_the_header_gives_the_share_of_lines_without_workspace(self):
        with tempfile.TemporaryDirectory() as tmp:
            write_ledger(tmp, [row(out=500)] * 3 + [row(workspace=None, out=700)])
            prs = pathlib.Path(tmp) / "prs.json"
            prs.write_text(json.dumps([
                pr(number=1, body="no attribution here"),
                pr(number=2, body="no attribution either",
                   repo="https://api.github.com/repos/jsboige/claudish")]), encoding="utf-8")
            full = self.run_cli("--dir", tmp, "--now", NOW, "--prs", str(prs), home=tmp)
            compact = self.run_cli("--dir", tmp, "--now", NOW, "--prs", str(prs), "--compact",
                                   home=tmp)
            saved = pathlib.Path(tmp) / "verdict.json"
            dumped = self.run_cli("--dir", tmp, "--now", NOW, "--prs", str(prs), "--compact",
                                  "--json", str(saved), home=tmp)
            data = json.loads(saved.read_text(encoding="utf-8"))
        self.assertEqual((full.returncode, compact.returncode, dumped.returncode), (0, 0, 0), full.stderr)
        self.assertIn("4 dans la fenetre, 1 sans workspace (25.0 %)", full.stdout)
        self.assertIn("Lignes sans workspace par machine : myia-po-2027 25.0 %", full.stdout)
        self.assertIn("PR non attribuees sur la fenetre : 2 creee(s), 0 fusionnee(s)", full.stdout)
        self.assertIn("Par depot (creees/fusionnees) : jsboige/CoursIA 1/0, jsboige/claudish 1/0",
                      full.stdout)
        self.assertIn("lignes sans workspace : 1 sur 4 (25.0 %) ; PR non attribuees par depot "
                      "(creees/fusionnees) : jsboige/CoursIA 1/0, jsboige/claudish 1/0", compact.stdout)
        self.assertEqual(data["sans_workspace"]["by_machine"]["myia-po-2027"],
                         {"rows": 4, "unreadable": 1, "out": 2200, "out_unreadable": 700,
                          "share": 25.0})
        self.assertEqual(data["unattributed_prs"]["by_repo"]["jsboige/CoursIA"],
                         {"created": 1, "merged": 0, "any": 1})
        self.assertEqual(data["window"], {"since": SINCE, "until": NOW})

    def test_prs_not_read_are_announced_on_both_outputs(self):
        with tempfile.TemporaryDirectory() as tmp:
            write_ledger(tmp, [row(out=2000000)])
            missing = str(pathlib.Path(tmp) / "none.json")
            full = self.run_cli("--dir", tmp, "--now", NOW, "--prs", missing, home=tmp)
            compact = self.run_cli("--dir", tmp, "--now", NOW, "--prs", missing, "--compact", home=tmp)
        self.assertIn("ATTENTION PR non lues", full.stdout)
        self.assertEqual(compact.stdout.count("non concluant"), 1)
        self.assertIn("ATTENTION PR non lues", compact.stderr)
        self.assertNotIn("ATTENTION PR non lues", compact.stdout)

    def test_arrete_is_withheld_on_an_unreadable_machine_on_the_cli(self):
        with tempfile.TemporaryDirectory() as tmp:
            write_ledger(tmp, [row(workspace=None)] * 5)
            declared = pathlib.Path(tmp) / "cron-declared.json"
            declared.write_text(json.dumps({"seats": {
                "myia-po-2027:CoursIA-2": {"crons": [{"expr": "17 */5 * * *", "recurring": True}]}}}),
                encoding="utf-8")
            no_prs = str(pathlib.Path(tmp) / "none.json")
            done = self.run_cli("--ledger-dir", tmp, "--now", NOW, "--declared", str(declared),
                                "--compact", "--prs", no_prs, home=tmp)
            lifted = self.run_cli("--ledger-dir", tmp, "--now", NOW, "--declared", str(declared),
                                  "--compact", "--seuil-sans-workspace", "100", "--prs", no_prs,
                                  home=tmp)
        self.assertEqual((done.returncode, lifted.returncode), (0, 0), done.stderr)
        self.assertEqual(done.stdout.count("non concluant"), 1)
        self.assertNotIn(" arrete ", done.stdout)
        self.assertIn(" arrete ", lifted.stdout)

    def test_compact_prints_the_table_only_and_dir_is_an_alias(self):
        with tempfile.TemporaryDirectory() as tmp:
            write_ledger(tmp, [row(out=500)])
            prs = pathlib.Path(tmp) / "prs.json"
            prs.write_text("[]", encoding="utf-8")
            done = self.run_cli("--dir", tmp, "--now", NOW, "--hours", "24", "--compact",
                                "--prs", str(prs), home=tmp)
            self.assertEqual(done.returncode, 0, done.stderr)
            self.assertIn("myia-po-2027:claudish", done.stdout)
            self.assertIn("sous le seuil", done.stdout)
            self.assertIn("lignes sans workspace : 0 sur 1 (0.0 %)", done.stdout)
            self.assertNotIn("Verdict par lane", done.stdout)
            self.assertNotIn("Angles morts", done.stdout)
            self.assertNotIn("journal :", done.stdout)
            self.assertTrue(all(ord(c) < 128 for c in done.stdout), done.stdout)

    def test_empty_ledger_is_not_a_verdict(self):
        with tempfile.TemporaryDirectory() as tmp:
            (pathlib.Path(tmp) / "usage-2026-12-15.ndjson").write_text("", encoding="utf-8")
            done = self.run_cli("--ledger-dir", tmp, "--now", NOW, "--prs",
                                str(pathlib.Path(tmp) / "prs.json"), home=tmp)
            self.assertEqual(done.returncode, 2)
            self.assertIn("aucun journal lisible", done.stderr)

    def test_missing_ledger_is_not_a_verdict(self):
        with tempfile.TemporaryDirectory() as tmp:
            done = self.run_cli("--ledger-dir", tmp, "--now", NOW, "--prs",
                                str(pathlib.Path(tmp) / "prs.json"), home=tmp)
            self.assertEqual(done.returncode, 2)


if __name__ == "__main__":
    unittest.main()
