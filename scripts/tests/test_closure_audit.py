#!/usr/bin/env python3
r"""The closure audit names an orphan from GitHub's records, never from a body.

Six dated shapes, each pinned against a way a reader gets it wrong:

  1. The body carries the keyword and GitHub never parsed it. PR #1713
     (merged 2026-12-14) opened its definition-of-done paragraph with the
     keyword between backticks; #1321 stayed open three days, with
     `closingIssuesReferences` 0 and no `closed` event. The verdict is ORPHAN
     because of those two records; the body is read again only to say where
     the keyword sits.
  2. The issue was closed, then opened again (#1728: by its PR, on purpose).
     REOPENED, never ORPHAN -- a sweep must not lead anyone to close it twice.
     The close event can sit on a later page of the timeline: every page is
     read, and events that are not a close are ignored.
  3. The keyword was parsed and the issue never closed: PARSED-OPEN, with the
     base.
  4. A merge off the default branch (base replatform/v14: PR #1373 citing
     #641) parses no closing keyword at all and closes nothing:
     MERGED-ELSEWHERE, never ORPHAN. Found by the live run of 2026-12-17 --
     the first version called it an orphan because
     `closingIssuesReferences` is empty on such a pull request.
  5. A closure from BEFORE the last merge that names the issue proves nothing
     about that merge (review of #1793, 18/12: #50 closed 01/12, reopened
     03/12 on purpose, then PR #20 merged into main on 15/12 with the keyword
     in a code span). REOPENED is only a `closed` event at or after the
     mergedAt of the last merge that names it toward the default branch;
     otherwise the merge is judged on its own records and the closure is
     only named.
  6. A merge toward another branch is not a naming merge (merge review of
     #1793, 18/12): it never moves the last merge that names the issue. A
     `release` merge that lands AFTER a kept promise must not turn REOPENED
     into a false ORPHAN, and a closure that comes after such a merge is
     not the reopening of any promise.

The keyword is read in both forms GitHub reads: `#N` and the issue URL
`https://github.com/<owner>/<repo>/issues/N` (another repository's URL is
not this repository's issue).

And the ways the instrument dies quietly, each refused: a keyword in plain
text is not read as parsed (the verdict is GitHub's), an empty listing is not
a green run, an answer that is not what was asked for is not a verdict, a
failing gh is not "no orphan", a window read to its limit says so, and the
blind spot -- open issues cited without a keyword -- prints itself.

Run: python scripts/tests/test_closure_audit.py
"""

import contextlib
import copy
import datetime
import importlib.util
import io
import json
import os
import sys
import unittest

_HERE = os.path.dirname(os.path.abspath(__file__))
_SCRIPT = os.path.join(os.path.dirname(_HERE), "closure-audit.py")

_spec = importlib.util.spec_from_file_location("closure_audit", _SCRIPT)
_audit = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(_audit)


# The line that left #1321 open, as PR #1713's body carries it (line 32).
LINE_1713 = (
    "`Closes #1321`: DoD (1) the 13/12 02:08:06Z `performed` record reached "
    "the dashboard 19 min later"
)

PR_1713 = {
    "number": 1713,
    "mergedAt": "2026-12-14T21:47:40Z",
    "baseRefName": "main",
    "body": "Ships the fix.\n\n" + LINE_1713,
}
PR_1729 = {
    "number": 1729,
    "mergedAt": "2026-12-11T10:00:00Z",
    "baseRefName": "main",
    "body": "Closes #1728",
}
PR_ELSEWHERE = {
    "number": 1500,
    "mergedAt": "2026-12-12T10:00:00Z",
    "baseRefName": "replatform/v14",
    "body": "Fixes #1400",
}


def where_of(body):
    return [(m.issue, m.keyword, m.where, m.line) for m in _audit.closing_mentions(body)]


class BodyReadingTests(unittest.TestCase):
    def test_a_keyword_in_plain_text_is_read_as_text(self):
        self.assertEqual(where_of("This closes #12 for good."), [(12, "closes", "text", 1)])

    def test_the_1713_line_sits_in_a_code_span(self):
        self.assertEqual(where_of(LINE_1713), [(1321, "closes", "code-span", 1)])

    def test_every_keyword_form_is_read_and_lines_count_from_one(self):
        self.assertEqual(
            where_of("FIXES #1\nResolved: #2\nclosed  #3"),
            [(1, "fixes", "text", 1), (2, "resolved", "text", 2), (3, "closed", "text", 3)],
        )

    def test_a_reference_is_not_a_closing_keyword(self):
        for body in ("Refs #4", "See #5", "#6 alone", "closed by hand in #7", "owner/other#8",
                     "Closes owner/other#8"):
            self.assertEqual(where_of(body), [], body)

    def test_the_issue_url_form_of_a_closing_keyword_is_read(self):
        # GitHub parses `Closes https://github.com/<owner>/<repo>/issues/N` too.
        self.assertEqual(
            where_of("Closes https://github.com/jsboige/claudish/issues/12"),
            [(12, "closes", "text", 1)],
        )
        self.assertEqual(
            where_of("FIXES: https://github.com/jsboige/claudish/issues/7"),
            [(7, "fixes", "text", 1)],
        )

    def test_the_url_form_sits_in_a_code_span_like_any_keyword(self):
        self.assertEqual(
            where_of("`Closes https://github.com/jsboige/claudish/issues/12`"),
            [(12, "closes", "code-span", 1)],
        )

    def test_a_keyword_before_another_repositorys_issue_url_is_not_this_repositorys_issue(self):
        other = _audit.closing_mentions(
            "Closes https://github.com/other/repo/issues/12", repo="jsboige/claudish"
        )
        self.assertEqual(other, [])
        mine = _audit.closing_mentions(
            "Closes https://github.com/jsboige/claudish/issues/12", repo="jsboige/claudish"
        )
        self.assertEqual([m.issue for m in mine], [12])

    def test_a_fenced_block_is_masked_and_only_its_own_fence_closes_it(self):
        body = "\n".join(
            [
                "before",
                "```",
                "closes #10",
                "~~~",
                "still inside",
                "```",
                "after the block",
            ]
        )
        self.assertEqual(where_of(body), [(10, "closes", "code-block", 3)])

    def test_an_unmatched_backtick_masks_nothing(self):
        # A lone run is a literal backtick: what follows is plain text.
        self.assertEqual(where_of("` see closes #11"), [(11, "closes", "text", 1)])

    def test_a_span_after_the_keyword_does_not_hide_it(self):
        self.assertEqual(where_of("fixes #12 `note`"), [(12, "fixes", "text", 1)])

    def test_mask_keeps_positions(self):
        body = "ab\ncd\r\nef"  # whatever the line ends, the mask has the body's length
        self.assertEqual(len(_audit.mask_code(body)), len(body))
        masked = _audit.mask_inline("x `y` z")
        self.assertEqual(len(masked), len("x `y` z"))
        self.assertEqual(masked[1:6], "     ")
        self.assertEqual((masked[0], masked[6]), ("x", "z"))
        # A run with no twin is literal; the next pair is still a span.
        self.assertEqual(_audit.mask_inline("`a ``b`` c"), "`a       c")


class AuditTests(unittest.TestCase):
    """`audit` alone: the verdict is the records', the body only explains."""

    def audit_with(self, prs, issues, parsed=None, timelines=None):
        calls = {"parsed": [], "timeline": []}
        parsed, timelines = parsed or {}, timelines or {}

        def parsed_numbers(pr):
            calls["parsed"].append(pr)
            return set(parsed.get(pr, []))

        def timeline(issue):
            calls["timeline"].append(issue)
            return list(timelines.get(issue, []))

        rows, blind = _audit.audit(prs, issues, parsed_numbers, timeline, default_branch="main")
        return rows, blind, calls

    def test_a_keyword_never_parsed_and_never_closed_is_an_orphan(self):
        rows, blind, _ = self.audit_with(
            [PR_1713], [{"number": 1321}], parsed={1713: []}, timelines={1321: []}
        )
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["verdict"], _audit.ORPHAN)
        self.assertEqual(rows[0]["why"], "no keyword parsed: it sits in a code span")
        self.assertEqual(rows[0]["places"], ["code-span"])
        self.assertEqual(rows[0]["prs"][0]["line"], 3)
        self.assertEqual(blind, [])

    def test_a_closed_then_reopened_issue_is_reopened_even_though_nothing_was_parsed(self):
        events = [
            {"event": "closed", "created_at": "2026-12-11T10:00:05Z"},
            {"event": "reopened", "created_at": "2026-12-12T09:00:00Z"},
        ]
        rows, _, _ = self.audit_with(
            [PR_1729], [{"number": 1728}], parsed={1729: []}, timelines={1728: events}
        )
        self.assertEqual(rows[0]["verdict"], _audit.REOPENED)
        self.assertEqual(rows[0]["why"], "closed 2026-12-11T10:00:05Z, open again")

    def test_a_parsed_keyword_that_never_closed_names_its_base(self):
        rows, _, _ = self.audit_with(
            [dict(PR_ELSEWHERE, baseRefName="main")], [{"number": 1400}], parsed={1500: [1400]},
            timelines={1400: []},
        )
        self.assertEqual(rows[0]["verdict"], _audit.PARSED_OPEN)
        self.assertEqual(rows[0]["why"], "keyword parsed, never closed; base main")

    def test_a_merge_off_the_default_branch_is_not_an_orphan(self):
        # #1373's shape (base replatform/v14): GitHub parses a closing keyword
        # only toward the default branch, so closingIssuesReferences is empty
        # whatever the body says -- and the merge closed nothing.
        rows, _, _ = self.audit_with(
            [PR_ELSEWHERE], [{"number": 1400}], parsed={1500: []}, timelines={1400: []}
        )
        self.assertEqual(rows[0]["verdict"], _audit.ELSEWHERE)
        self.assertEqual(
            rows[0]["why"],
            "merged into replatform/v14, not the default branch (main): "
            "a keyword closes nothing there",
        )

    def test_one_merge_on_the_default_branch_is_enough_to_be_an_orphan(self):
        # Cited by a v14 merge and by a main merge: the main one decided.
        pr_off = dict(PR_ELSEWHERE, number=1501)
        pr_on = {"number": 1502, "mergedAt": "2026-12-13T00:00:00Z", "baseRefName": "main",
                 "body": "closes #1400"}
        rows, _, _ = self.audit_with(
            [pr_off, pr_on], [{"number": 1400}], parsed={1501: [], 1502: []}, timelines={1400: []}
        )
        self.assertEqual(rows[0]["verdict"], _audit.ORPHAN)

    def test_a_keyword_in_plain_text_is_not_read_as_parsed(self):
        # The body looks right; GitHub's records say otherwise. The records win.
        rows, _, _ = self.audit_with(
            [PR_1729], [{"number": 1728}], parsed={1729: []}, timelines={1728: []}
        )
        self.assertEqual(rows[0]["verdict"], _audit.ORPHAN)
        self.assertEqual(
            rows[0]["why"],
            "no keyword parsed, and it sits in plain text: read the PR body",
        )

    def test_an_issue_that_is_not_open_is_not_audited(self):
        rows, blind, calls = self.audit_with([PR_1713, PR_1729], [{"number": 9999}])
        self.assertEqual((rows, blind, calls["parsed"], calls["timeline"]), ([], [], [], []))

    def test_only_candidates_are_looked_up(self):
        rows, blind, calls = self.audit_with(
            [PR_1713, PR_1729, PR_ELSEWHERE],
            [{"number": 1321}, {"number": 1728}],
            parsed={1713: [], 1729: []},
            timelines={1321: [], 1728: []},
        )
        self.assertEqual(sorted(calls["parsed"]), [1713, 1729])
        self.assertEqual(calls["timeline"], [1321, 1728])

    def test_a_closure_before_the_last_naming_merge_is_not_reopened_and_the_orphan_is_named(self):
        # Review of #1793 (18/12), the reproduction: #50 closed 2026-12-01 and
        # reopened on purpose 2026-12-03; PR #20 merges into main on 15/12 with
        # `Closes #50` in a code span. GitHub parsed nothing and closed nothing.
        # The 01/12 closure predates the last merge that names it, so it
        # proves nothing about PR #20: ORPHAN, the closure only named.
        pr = {
            "number": 20,
            "mergedAt": "2026-12-15T10:00:00Z",
            "baseRefName": "main",
            "body": "ships the fix\n\n`Closes #50`: done",
        }
        events = [
            {"event": "closed", "created_at": "2026-12-01T10:00:00Z"},
            {"event": "reopened", "created_at": "2026-12-03T08:00:00Z"},
        ]
        rows, _, _ = self.audit_with([pr], [{"number": 50}], parsed={20: []}, timelines={50: events})
        self.assertEqual(rows[0]["verdict"], _audit.ORPHAN)
        self.assertEqual(
            rows[0]["why"],
            "no keyword parsed: it sits in a code span; closed earlier (2026-12-01T10:00:00Z), "
            "before the last merge that names it (2026-12-15T10:00:00Z)",
        )

    def test_an_earlier_parsed_merge_does_not_speak_for_the_last_one(self):
        # PR #5 (01/12) named #50 and GitHub parsed it; reopened 03/12; PR #20
        # (15/12) names it again in a code span. The last merge is judged on
        # its own records: its parsed references are empty -> ORPHAN.
        early = {"number": 5, "mergedAt": "2026-12-01T09:00:00Z", "baseRefName": "main",
                 "body": "Closes #50"}
        late = {"number": 20, "mergedAt": "2026-12-15T10:00:00Z", "baseRefName": "main",
                "body": "`Closes #50`"}
        events = [
            {"event": "closed", "created_at": "2026-12-01T10:00:00Z"},
            {"event": "reopened", "created_at": "2026-12-03T08:00:00Z"},
        ]
        rows, _, _ = self.audit_with(
            [early, late], [{"number": 50}], parsed={5: [50], 20: []}, timelines={50: events}
        )
        self.assertEqual(rows[0]["verdict"], _audit.ORPHAN)
        self.assertIn("closed earlier (2026-12-01T10:00:00Z)", rows[0]["why"])

    def test_reopened_holds_when_the_closure_is_at_or_after_the_last_naming_merge(self):
        # The same instant counts: GitHub stamps the closed event when it
        # processes the merge.
        pr = {"number": 21, "mergedAt": "2026-12-15T10:00:00Z", "baseRefName": "main",
              "body": "Closes #51"}
        events = [
            {"event": "closed", "created_at": "2026-12-15T10:00:00Z"},
            {"event": "reopened", "created_at": "2026-12-16T08:00:00Z"},
        ]
        rows, _, _ = self.audit_with([pr], [{"number": 51}], parsed={21: [51]}, timelines={51: events})
        self.assertEqual(rows[0]["verdict"], _audit.REOPENED)
        self.assertEqual(rows[0]["why"], "closed 2026-12-15T10:00:00Z, open again")

    def test_a_later_merge_off_the_default_branch_does_not_move_the_last_merge_that_names(self):
        # Merge review of #1793 (comment IC_kwDOSabi7M8AAAAB0_qtmw): the
        # mutant `if pr["base"] == default_branch` -> `if True` survived
        # 46/46. A merge toward another branch names nothing toward the
        # default one, so it must not enter `last_named`. PR #30 merged into
        # main on 01/12 and its promise was kept (closed 05/12, opened again
        # on purpose); PR #40 merged into `release` on 15/12 and says
        # `Closes #60` in plain text. With the mutant, that later off-branch
        # merge moves last_named to 15/12, the 05/12 closure stops counting,
        # and the row reads ORPHAN -- a false orphan, exit 1.
        main_pr = {"number": 30, "mergedAt": "2026-12-01T09:00:00Z", "baseRefName": "main",
                   "body": "Closes #60"}
        off_pr = {"number": 40, "mergedAt": "2026-12-15T10:00:00Z", "baseRefName": "release",
                  "body": "Closes #60"}
        events = [
            {"event": "closed", "created_at": "2026-12-05T10:00:00Z"},
            {"event": "reopened", "created_at": "2026-12-06T08:00:00Z"},
        ]
        rows, _, _ = self.audit_with(
            [main_pr, off_pr], [{"number": 60}], parsed={30: [60], 40: []},
            timelines={60: events},
        )
        self.assertEqual(rows[0]["verdict"], _audit.REOPENED)
        self.assertEqual(rows[0]["why"], "closed 2026-12-05T10:00:00Z, open again")

    def test_a_closure_after_an_off_branch_naming_merge_is_not_a_reopened(self):
        # The other side of the same seam: when only an off-branch merge names
        # the issue, a closed event AFTER it is not the reopening of a promise
        # toward the default branch -- that merge closed nothing, so the row
        # stays MERGED-ELSEWHERE and the closure is only named on the line.
        off_pr = {"number": 41, "mergedAt": "2026-12-15T10:00:00Z", "baseRefName": "release",
                  "body": "Closes #61"}
        events = [
            {"event": "closed", "created_at": "2026-12-20T10:00:00Z"},
            {"event": "reopened", "created_at": "2026-12-21T08:00:00Z"},
        ]
        rows, _, _ = self.audit_with(
            [off_pr], [{"number": 61}], parsed={41: []}, timelines={61: events}
        )
        self.assertEqual(rows[0]["verdict"], _audit.ELSEWHERE)
        self.assertEqual(
            rows[0]["why"],
            "merged into release, not the default branch (main): a keyword closes nothing "
            "there; closed earlier (2026-12-20T10:00:00Z), no merge into main names it",
        )

    def test_a_closed_event_without_a_readable_instant_does_not_make_a_reopened(self):
        # An instant the audit cannot read proves nothing about the order: the
        # row falls back to the merge's own records.
        rows, _, _ = self.audit_with(
            [PR_1729], [{"number": 1728}], parsed={1729: [1728]},
            timelines={1728: [{"event": "closed", "created_at": "x"}]},
        )
        self.assertEqual(rows[0]["verdict"], _audit.PARSED_OPEN)
        self.assertIn(
            "closed earlier (x), before the last merge that names it (2026-12-11T10:00:00Z)",
            rows[0]["why"],
        )

    def test_an_open_issue_cited_without_a_keyword_is_the_named_blind_spot(self):
        pr = {
            "number": 5,
            "mergedAt": "2026-12-10T00:00:00Z",
            "baseRefName": "main",
            "body": "Refs #20 and see #21; owner/other#22; closes #23",
        }
        rows, blind, _ = self.audit_with(
            [pr],
            [{"number": n} for n in (20, 21, 22, 23)],
            parsed={5: [23]},
            timelines={23: []},
        )
        self.assertEqual(blind, [20, 21])
        self.assertEqual([row["issue"] for row in rows], [23])


class FakeGh:
    """Answers the four calls the audit makes with `gh`'s own wire text.

    `gh api --paginate` prints one JSON document per page; the timeline here
    is cut into pages of 30, as GitHub's default page size does it.
    """

    PAGE = 30

    def __init__(self, pull_requests, issues, parsed=None, timelines=None, default_branch="main"):
        self.pull_requests = pull_requests
        self.issues = issues
        self.parsed = parsed or {}
        self.timelines = timelines or {}
        self.default_branch = default_branch
        self.calls = []

    def __call__(self, args):
        args = list(args)
        self.calls.append(args)
        if args[:2] == ["pr", "list"]:
            return json.dumps(self.pull_requests)
        if args[:2] == ["issue", "list"]:
            return json.dumps(self.issues)
        if args[:2] == ["api", "repos/jsboige/claudish"]:
            return json.dumps({"default_branch": self.default_branch})
        if args[:2] == ["api", "graphql"]:
            number = int([a for a in args if a.startswith("number=")][0][len("number="):])
            nodes = [{"number": n, "state": "OPEN"} for n in self.parsed.get(number, [])]
            return json.dumps(
                {
                    "data": {
                        "repository": {
                            "pullRequest": {"closingIssuesReferences": {"nodes": nodes}}
                        }
                    }
                }
            )
        if args[0] == "api" and "/timeline" in args[1]:
            number = int(args[1][: args[1].index("/timeline")].rsplit("/", 1)[-1])
            events = copy.deepcopy(self.timelines.get(number, []))
            pages = [events[i:i + self.PAGE] for i in range(0, len(events), self.PAGE)] or [[]]
            return "\n".join(json.dumps(page) for page in pages)
        raise AssertionError("unexpected gh call: %r" % (args,))


class BrokenGh:
    def __call__(self, args):
        raise _audit.NotMeasured("gh %s exited 1: HTTP 401: Bad credentials" % args[0])


ISSUES_17_12 = [
    {"number": n, "title": "t", "createdAt": "2026-12-01T00:00:00Z"} for n in (1321, 1728, 1400)
]


class MainTests(unittest.TestCase):
    def run_main(self, gh, *extra):
        out, err = io.StringIO(), io.StringIO()
        code = _audit.main(["--since", "2026-12-01", *extra], gh=gh, out=out, err=err)
        return code, out.getvalue(), err.getvalue()

    def test_an_orphan_is_named_and_the_exit_is_1(self):
        gh = FakeGh([PR_1713], ISSUES_17_12, parsed={1713: []}, timelines={1321: []})
        code, out, err = self.run_main(gh)
        self.assertEqual((code, err), (1, ""))
        self.assertIn(
            "closure audit jsboige/claudish: 1 merged pull request(s) since 2026-12-01, "
            "3 open issue(s)",
            out,
        )
        self.assertRegex(
            out,
            r"#1321\s+ORPHAN\s+#1713 merged 2026-12-14T21:47:40Z base main"
            r" -- no keyword parsed: it sits in a code span",
        )
        self.assertIn("verdict: 1 ORPHAN, 0 REOPENED, 0 PARSED-OPEN, 0 MERGED-ELSEWHERE", out)

    def test_a_reopened_issue_alone_exits_0_and_is_not_called_an_orphan(self):
        events = [
            {"event": "closed", "created_at": "2026-12-11T10:00:05Z"},
            {"event": "reopened", "created_at": "2026-12-12T09:00:00Z"},
        ]
        gh = FakeGh([PR_1729], ISSUES_17_12, parsed={1729: [1728]}, timelines={1728: events})
        code, out, _ = self.run_main(gh)
        self.assertEqual(code, 0)
        self.assertRegex(out, r"#1728\s+REOPENED\s+#1729 merged")
        self.assertIn("verdict: 0 ORPHAN, 1 REOPENED, 0 PARSED-OPEN, 0 MERGED-ELSEWHERE", out)

    def test_an_issue_cited_by_a_merge_off_the_default_branch_exits_0(self):
        gh = FakeGh([PR_ELSEWHERE], ISSUES_17_12, parsed={1500: []}, timelines={1400: []})
        code, out, _ = self.run_main(gh)
        self.assertEqual(code, 0)
        self.assertRegex(out, r"#1400\s+MERGED-ELSEWHERE\s+#1500 merged 2026-12-12T10:00:00Z")
        self.assertIn("verdict: 0 ORPHAN, 0 REOPENED, 0 PARSED-OPEN, 1 MERGED-ELSEWHERE", out)

    def test_the_default_branch_is_read_from_the_repository(self):
        # Nothing is hard-coded: on a repository whose default branch is not
        # `main`, a merge into `main` closes nothing either.
        gh = FakeGh([PR_1729], ISSUES_17_12, parsed={1729: []}, timelines={1728: []},
                    default_branch="trunk")
        code, out, _ = self.run_main(gh)
        self.assertEqual(code, 0)
        self.assertIn("not the default branch (trunk)", out)
        self.assertTrue(any(c[1] == "repos/jsboige/claudish" for c in gh.calls))

    def test_an_unexpected_repository_answer_is_not_measured(self):
        class NoBranch(FakeGh):
            def __call__(self, args):
                if args[:2] == ["api", "repos/jsboige/claudish"]:
                    self.calls.append(list(args))
                    return json.dumps({"message": "Not Found"})
                return FakeGh.__call__(self, args)

        code, out, err = self.run_main(NoBranch([PR_1729], ISSUES_17_12))
        self.assertEqual((code, out), (2, ""))
        self.assertIn(
            "NOT MEASURED: default branch of jsboige/claudish: unexpected answer", err
        )

    def test_a_close_event_on_a_later_timeline_page_is_seen(self):
        # A busy issue: 70 events before the close, so it sits on page 3.
        events = [{"event": "referenced", "created_at": "2026-12-01T00:00:00Z"}] * 70
        events += [
            {"event": "closed", "created_at": "2026-12-11T10:00:05Z"},
            {"event": "reopened", "created_at": "2026-12-12T09:00:00Z"},
        ]
        gh = FakeGh([PR_1729], ISSUES_17_12, parsed={1729: [1728]}, timelines={1728: events})
        code, out, _ = self.run_main(gh)
        self.assertEqual(code, 0)
        self.assertRegex(out, r"#1728\s+REOPENED\s+#1729 merged")
        self.assertIn("closed 2026-12-11T10:00:05Z, open again", out)

    def test_a_closure_before_the_last_merge_leaves_the_orphan_named_and_the_exit_1(self):
        # Review 7836953401 (1), end to end: #50 closed 2026-12-01, reopened
        # on purpose 2026-12-03, PR #20 merged into main 2026-12-15 with
        # `Closes #50` in a code span. Before the fix this printed REOPENED
        # and exited 0 -- the orphan never named.
        pr = {"number": 20, "mergedAt": "2026-12-15T10:00:00Z", "baseRefName": "main",
              "body": "`Closes #50`: done"}
        events = [
            {"event": "closed", "created_at": "2026-12-01T10:00:00Z"},
            {"event": "reopened", "created_at": "2026-12-03T08:00:00Z"},
        ]
        gh = FakeGh([pr], [{"number": 50}], parsed={20: []}, timelines={50: events})
        code, out, _ = self.run_main(gh)
        self.assertEqual(code, 1)
        self.assertRegex(
            out,
            r"#50\s+ORPHAN\s+#20 merged 2026-12-15T10:00:00Z base main"
            r" -- no keyword parsed: it sits in a code span; closed earlier"
            r" \(2026-12-01T10:00:00Z\), before the last merge that names it"
            r" \(2026-12-15T10:00:00Z\)",
        )
        self.assertIn("verdict: 1 ORPHAN, 0 REOPENED, 0 PARSED-OPEN, 0 MERGED-ELSEWHERE", out)

    def test_events_that_are_not_a_close_never_make_a_verdict(self):
        events = [{"event": "referenced", "created_at": "2026-12-01T00:00:00Z"}] * 5
        events += [{"event": "reopened", "created_at": "2026-12-12T09:00:00Z"}]
        gh = FakeGh([PR_1713], ISSUES_17_12, parsed={1713: []}, timelines={1321: events})
        code, out, _ = self.run_main(gh)
        self.assertEqual(code, 1)
        self.assertRegex(out, r"#1321\s+ORPHAN\s+")

    def test_the_blind_spot_prints_itself(self):
        pr = {"number": 5, "mergedAt": "2026-12-10T00:00:00Z", "baseRefName": "main",
              "body": "Refs #1728"}
        code, out, _ = self.run_main(FakeGh([pr], ISSUES_17_12))
        self.assertEqual(code, 0)
        self.assertIn("no open issue is named with a closing keyword by these merges", out)
        self.assertIn(
            "not judged: 1 open issue(s) cited without a closing keyword: #1728", out
        )

    def test_the_listings_carry_the_window_and_the_state(self):
        gh = FakeGh([PR_1729], ISSUES_17_12)
        self.run_main(gh)
        pr_call, issue_call = gh.calls[0], gh.calls[1]
        self.assertEqual(pr_call[pr_call.index("--search") + 1], "merged:>=2026-12-01")
        self.assertEqual(pr_call[pr_call.index("--state") + 1], "merged")
        self.assertEqual(issue_call[issue_call.index("--state") + 1], "open")
        self.assertEqual(pr_call[pr_call.index("--repo") + 1], "jsboige/claudish")
        for field in ("number", "mergedAt", "baseRefName", "body"):
            self.assertIn(field, pr_call[-1])
        self.assertIn("number", issue_call[-1])

    def test_the_default_window_is_thirty_days_back(self):
        expected = "merged:>=" + (
            datetime.datetime.now(datetime.timezone.utc).date()
            - datetime.timedelta(days=_audit.WINDOW_DAYS)
        ).isoformat()
        gh = FakeGh([PR_1729], ISSUES_17_12)
        _audit.main([], gh=gh, out=io.StringIO(), err=io.StringIO())
        self.assertEqual(gh.calls[0][gh.calls[0].index("--search") + 1], expected)

    def test_an_empty_listing_is_not_a_green_run(self):
        for prs, issues, words in (
            ([], ISSUES_17_12, "no merged pull request read since 2026-12-01"),
            ([PR_1729], [], "no open issue read under jsboige/claudish"),
        ):
            code, out, err = self.run_main(FakeGh(prs, issues))
            self.assertEqual((code, out), (2, ""), words)
            self.assertEqual(err, "NOT MEASURED: %s\n" % words)

    def test_an_answer_that_is_not_one_json_list_is_not_measured(self):
        class NotAList:
            def __call__(self, args):
                return json.dumps({"message": "Moved Permanently"})

        code, out, err = self.run_main(NotAList())
        self.assertEqual((code, out), (2, ""))
        self.assertEqual(err, "NOT MEASURED: pr listing: not one JSON list\n")

    def test_an_answer_that_is_not_json_is_not_measured(self):
        class NotJson:
            def __call__(self, args):
                return "Bad credentials"

        code, out, err = self.run_main(NotJson())
        self.assertEqual((code, out), (2, ""))
        self.assertIn("NOT MEASURED: an answer is not JSON", err)

    def test_a_failing_gh_is_not_measured_neither(self):
        code, out, err = self.run_main(BrokenGh())
        self.assertEqual((code, out), (2, ""))
        self.assertEqual(err, "NOT MEASURED: gh pr exited 1: HTTP 401: Bad credentials\n")

    def test_an_unexpected_graphql_answer_is_not_measured(self):
        class NullPr(FakeGh):
            def __call__(self, args):
                if args[:2] == ["api", "graphql"]:
                    self.calls.append(list(args))
                    return json.dumps({"data": {"repository": {"pullRequest": None}}})
                return FakeGh.__call__(self, args)

        code, out, err = self.run_main(NullPr([PR_1713], ISSUES_17_12))
        self.assertEqual((code, out), (2, ""))
        self.assertIn("NOT MEASURED: closingIssuesReferences of PR 1713: unexpected answer", err)

    def test_an_unexpected_timeline_answer_is_not_measured(self):
        class OddTimeline(FakeGh):
            def __call__(self, args):
                if args[0] == "api" and "/timeline" in args[1]:
                    self.calls.append(list(args))
                    return json.dumps({"event": "closed"})
                return FakeGh.__call__(self, args)

        code, out, err = self.run_main(OddTimeline([PR_1713], ISSUES_17_12, parsed={1713: []}))
        self.assertEqual((code, out), (2, ""))
        self.assertEqual(err, "NOT MEASURED: timeline of issue 1321: unexpected answer\n")

    def test_a_bad_argument_is_a_usage_error(self):
        for extra in (["--since", "2026-12"], ["--since", "20261201"], ["--limit", "0"],
                      ["--repo", "claudish"]):
            with contextlib.redirect_stderr(io.StringIO()) as err:
                with self.assertRaises(SystemExit) as raised:
                    _audit.main(extra, gh=FakeGh([], []), out=io.StringIO())
            self.assertEqual(raised.exception.code, 2, extra)
            self.assertIn("usage:", err.getvalue())

    def test_json_prints_the_rows(self):
        gh = FakeGh(
            [PR_1713, PR_1729],
            ISSUES_17_12,
            parsed={1713: [], 1729: [1728]},
            timelines={1321: [], 1728: [{"event": "closed", "created_at": "2026-12-11T10:00:05Z"}]},
        )
        code, out, _ = self.run_main(gh, "--json")
        self.assertEqual(code, 1)
        got = json.loads(out)
        self.assertEqual(got["since"], "2026-12-01")
        self.assertEqual(got["mergedPullRequests"], 2)
        self.assertEqual(got["defaultBranch"], "main")
        self.assertEqual(got["limitReached"], False)
        self.assertEqual(got["issuesLimitReached"], False)
        self.assertEqual(
            [(r["issue"], r["verdict"]) for r in got["rows"]],
            [(1321, "ORPHAN"), (1728, "REOPENED")],
        )
        self.assertEqual(got["rows"][0]["places"], ["code-span"])

    def test_the_output_stays_ascii_on_any_console(self):
        pr = dict(PR_1729, baseRefName="d\xe9velopp")
        code, out, _ = self.run_main(
            FakeGh([pr], ISSUES_17_12, parsed={1729: []}, timelines={1728: []})
        )
        # A base that is not the default one is MERGED-ELSEWHERE: exit 0.
        self.assertEqual(code, 0)
        self.assertTrue(out.isascii(), "a byte a cp1252 console cannot map would stop the run")
        self.assertIn("base d?velopp", out)

    def test_a_window_read_to_its_limit_says_so(self):
        # 300 merges with --limit 300: the window may hold more. The count
        # line alone would read as the whole window.
        prs = [dict(PR_1729, number=n, body="refs") for n in range(300)]
        code, out, _ = self.run_main(FakeGh(prs, ISSUES_17_12))
        self.assertEqual(code, 0)
        self.assertIn("300 merged pull request(s) since 2026-12-01, 3 open issue(s)", out)
        self.assertIn(
            "limit reached: the window may hold more merges than the 300 read (--limit)", out
        )
        # One under the limit is the whole window: nothing is said.
        code, out, _ = self.run_main(FakeGh(prs[:299], ISSUES_17_12))
        self.assertEqual(code, 0)
        self.assertNotIn("limit reached", out)

    def test_an_open_issue_listing_read_to_its_limit_says_so(self):
        # An issue past the cut would never be named: the count alone reads
        # as every open issue.
        issues = [
            {"number": n + 1, "title": "t", "createdAt": "2026-12-01T00:00:00Z"} for n in range(1000)
        ]
        gh = FakeGh([PR_1729], issues, parsed={1729: [1728]}, timelines={1728: []})
        code, out, _ = self.run_main(gh)
        self.assertEqual(code, 0)
        self.assertIn(
            "limit reached: the repository may hold more open issues than the 1000 read", out
        )


if __name__ == "__main__":
    unittest.main(verbosity=1)
