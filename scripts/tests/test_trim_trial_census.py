#!/usr/bin/env python3
r"""Pins for trim-trial-census.py — the reading path of the #1955 trial.

The trial compares two 24 h windows of the SAME session (before the switch and
with it) on three figures per 100 main-thread requests: condensations, the
cache-read share, and the turns ended without a tool call. This file pins the
instrument that answers the two the LEDGER can answer, and the two it cannot.

What a plausible implementation gets WRONG here, and would bend the reading:

  1.  THE WINDOW -- `--since` inclusive, `--until` exclusive; a row on the
      upper bound is not in the window.
  2.  THE REQUEST TIME, NOT THE WRITE TIME -- the row is bounded by
      `ts_req` (the request's admission) when it carries one; `ts` is the
      fallback for an orphan line.
  3.  A FAILED ATTEMPT IS NOT A REQUEST ANSWERED -- the 429 wall of a
      cascade walk is `final:false`; it must not enter the denominator.
  4.  A CANCELLED REQUEST IS NOT AN ANSWER -- no model answered it; it is
      counted apart, never inside the denominator.
  5.  THE SERVED CONCRETE, NOT THE REQUESTED MODEL -- the trim applies to
      what served the answer; a `glm*` request answered by MiniMax is not in
      the trimmable population.
  6.  THE CACHE DENOMINATOR -- cache_read / (in + cache_read +
      cache_create), the #445 rule; a cache_creation is part of the input.
  7.  A MISSING COUNTER IS UNKNOWN, NOT 0 -- a row that lacks one of the three
      input counters keeps OUT of the cache share and is counted; a share over
      nothing prints `n/a` and is JSON null, never 0 %.
  8.  THE FLOOR IS ON THE MAIN-THREAD SUBSET -- the protocol's floor counts
      the trimmable PROVEN main-thread requests, not the session's total, and
      neither a sub-agent nor an unproven row can fill it.
  9.  THE FULL SESSION ID TRUNCATES -- the switch compares the full id; the
      ledger publishes 8 chars; both spellings select the same rows, and a
      value that is neither is REFUSED rather than matching nothing. So is
      `48a8f096-anything`, whose head alone used to be read as a session8.
  10. ANOTHER SESSION NEVER ENTERS -- the session8 match is exact.
  11. THE OUTPUT CARRIES NO PROMPT -- not in the report, not in the JSON.
  12. CONSERVATION -- every row of the session in the window is accounted for
      exactly once, across the three thread classes and the non-answers.
  13. THE ENDED TURN -- `end_turn` and no tool call; a null stop reason is
      not an ended turn, and `tool_use` is not one either.
  14. THE DEFAULTS -- the floor is 100 and the patterns are `glm*,qwen*`, the
      default of the code under trial.
  15. THE MODEL PATTERNS -- fnmatch on the served concrete, case-insensitive,
      AND the code's never-list: a custom `--models deepseek*` cannot invent a
      trimmable population the proxy refuses to trim.
  16. SUB-AGENTS ARE BESIDE THE DENOMINATOR -- `subagent` is true, false or
      null ("no proof, never guessed"). Only false enters the subset and the
      floor; the other two classes are counted and printed apart. A null is
      NOT a main turn and NOT a sub-agent.
  17. A MISSING DAY IS NAMED, AN UNREADABLE LINE IS COUNTED -- a window with a
      hole covers half a window; a torn or foreign line is skipped but never
      invisible. Outside the window a missing day is NOT a hole.
  18. THE EXIT CODE CARRIES THE VERDICT -- 0 the floor is met, 3 it is not
      (text and JSON alike), 2 a bad argument; `--min-req` below 1 is refused,
      because a floor of 0 is met by an empty window.

All fixtures are SYNTHETIC (2026-12-24 stamps, small token counts); no
measured console or capture value is reproduced here.

Run standalone:  python scripts/tests/test_trim_trial_census.py
Or under pytest: pytest scripts/tests/test_trim_trial_census.py
"""

import importlib.util
import json
import os
import subprocess
import sys
import tempfile

_HERE = os.path.dirname(os.path.abspath(__file__))
_ROOT = os.path.dirname(os.path.dirname(_HERE))
_TARGET = os.path.join(_ROOT, "scripts", "trim-trial-census.py")

_spec = importlib.util.spec_from_file_location("trim_trial_census", _TARGET)
ttc = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(ttc)

FAILS = []

SESSION = "48a8f096"
FULL_ID = "48a8f096-ca27-431d-ac15-5fe9f6176934"
SINCE = "2026-12-24T00:00:00Z"
UNTIL = "2026-12-24T01:00:00Z"


def check(name, cond, detail=""):
    """RAISES on failure: a check that only appends to FAILS is green under pytest."""
    if cond:
        print(f"  ok   {name}")
    else:
        print(f"  FAIL {name} {detail}")
        FAILS.append(name)
        raise AssertionError(f"{name} {detail}")


def row(ts_req, ts=None, session=SESSION, served="glm-5.4", status="ok", final=True,
        stop="tool_use", in_tok=1000, cache_read=9000, cache_create=0, out_tok=100,
        subagent=False, extra=None):
    """One ledger line, in the ledger's own shape (the keys it publishes)."""
    line = {
        "ts": ts or ts_req,
        "ts_req": ts_req,
        "instance": "test",
        "req_n": 1,
        "attempt": 0,
        "final": final,
        "machine": "myia-po-2024",
        "workspace": "claudish",
        "cwd_tail": "claudish",
        "session8": session,
        "device8": "test",
        "entrypoint": "claude-vscode",
        "workload": "cron",
        "lane": "myia-po-2024:claudish",
        "inbound_key": "test",
        "subagent": subagent,
        "model_req": "claude-sonnet",
        "role": "sonnet",
        "provider": "test",
        "model_served": served,
        "parser": "anthropic-sse",
        "step": 0,
        "direction": "out",
        "status": status,
        "http": 200 if status == "ok" else 429,
        "stop_reason": stop,
        "closed": True,
        "in": in_tok,
        "cache_read": cache_read,
        "cache_create": cache_create,
        "out": out_tok,
        "ttft_ms": 100,
        "elapsed_ms": 900,
        "relay": "hub",
    }
    if extra:
        line.update(extra)
    return line


def write_ledger(directory, day_lines):
    """Write the ledger files of a fixture: {day: [lines]}.

    A line may be a raw STRING: it is written as-is, so a torn or foreign
    line can be pinned rather than assumed away.
    """
    written = []
    for day, lines in day_lines.items():
        path = os.path.join(directory, "usage-%s.ndjson" % day)
        with open(path, "w", encoding="utf-8") as handle:
            for line in lines:
                if isinstance(line, str):
                    handle.write(line + "\n")
                else:
                    handle.write(json.dumps(line) + "\n")
        written.append(path)
    return written


def build_fixture(directory):
    """The synthetic corpus; the expectations below are computed by hand.

    The MAIN thread carries exactly 5 answered requests, of which 3 are glm.
    Beside it, one sub-agent answer and one unproven answer - the two classes
    that must never reach the trial's denominator - and one glm main answer
    with NO counters, which must not be able to invent a cache share.
    """
    write_ledger(directory, {
        "2026-12-24": [
            # A -- on the lower bound (inclusive), glm, answered, tool_use
            row("2026-12-24T00:00:00.000Z", ts="2026-12-24T00:00:01.000Z"),
            # B -- glm, answered, ended turn
            row("2026-12-24T00:05:00.000Z", ts="2026-12-24T00:05:02.000Z",
                stop="end_turn", in_tok=2000, cache_read=8000, out_tok=200),
            # C -- a 429 wall of the walk: not an answered request. Its token
            # block is all-null in the ledger's own shape.
            row("2026-12-24T00:10:00.000Z", ts="2026-12-24T00:10:01.000Z",
                status="upstream_error", final=False, stop=None,
                in_tok=None, cache_read=None, cache_create=None, out_tok=None),
            # D -- a glm REQUEST answered by MiniMax: not trimmable
            row("2026-12-24T00:15:00.000Z", ts="2026-12-24T00:15:01.000Z",
                served="MiniMax-M3.1-Flash", in_tok=500, cache_read=500, out_tok=50),
            # E -- cancelled: no model answered it
            row("2026-12-24T00:20:00.000Z", ts="2026-12-24T00:20:01.000Z",
                status="client_cancel", stop="client-cancel",
                in_tok=None, cache_read=None, cache_create=None, out_tok=None),
            # F -- no usage block at all (the native lane): still ANSWERED, but
            # with no counter the row cannot contribute to a cache share
            row("2026-12-24T00:25:00.000Z", ts="2026-12-24T00:25:01.000Z",
                served="k3.1-pro", in_tok=None, cache_read=None, cache_create=None,
                out_tok=None),
            # G -- a cache CREATION is part of the input denominator
            row("2026-12-24T00:30:00.000Z", ts="2026-12-24T00:30:01.000Z",
                in_tok=100, cache_read=0, cache_create=100, out_tok=10,
                extra={"text": "SECRET_PROMPT_MARKER"}),
            # H -- before the window
            row("2026-12-23T23:59:59.000Z", ts="2026-12-23T23:59:59.500Z"),
            # I -- ON the upper bound: excluded
            row("2026-12-24T01:00:00.000Z", ts="2026-12-24T01:00:01.000Z"),
            # J -- another session
            row("2026-12-24T00:35:00.000Z", ts="2026-12-24T00:35:01.000Z",
                session="deadbeef"),
            # L -- written inside the window, REQUESTED outside it
            row("2026-12-23T23:00:00.000Z", ts="2026-12-24T00:40:00.000Z"),
            # M -- a SUB-AGENT answer, trimmable by its concrete: it would take
            # the subset over a floor of 3 if the thread were not read
            row("2026-12-24T00:45:00.000Z", ts="2026-12-24T00:45:01.000Z",
                subagent=True, stop="end_turn", in_tok=10, cache_read=10, out_tok=1),
            # N -- a second sub-agent answer
            row("2026-12-24T00:46:00.000Z", ts="2026-12-24T00:46:01.000Z",
                subagent=True, in_tok=10, cache_read=10, out_tok=1),
            # O -- UNPROVEN (subagent null): no billing header, no JSON flag.
            # The producer's "no proof - never guessed". Not a main turn.
            row("2026-12-24T00:47:00.000Z", ts="2026-12-24T00:47:01.000Z",
                subagent=None, in_tok=10, cache_read=10, out_tok=1),
            # P -- an unproven answer that is not trimmable either
            row("2026-12-24T00:48:00.000Z", ts="2026-12-24T00:48:01.000Z",
                subagent=None, served="MiniMax-M3.1-Flash", in_tok=10, cache_read=10,
                out_tok=1),
            # Q -- a MAIN-THREAD glm answer whose `in` is null: reading that
            # null as 0 would score 100 % cache read on a row that proves
            # nothing. In the subset, out of the share. `cache_create` stays
            # the ledger's real 0, so ONLY `in` is missing here.
            row("2026-12-24T00:50:00.000Z", ts="2026-12-24T00:50:01.000Z",
                in_tok=None, cache_read=100, cache_create=0, out_tok=1),
        ],
        "2026-12-23": [
            # K -- the day before: outside the window
            row("2026-12-23T12:00:00.000Z", ts="2026-12-23T12:00:01.000Z",
                in_tok=10, cache_read=90, out_tok=1),
        ],
    })


def read(directory, session=SESSION, since=SINCE, until=UNTIL):
    rows, files, lines, skipped, missing = ttc.read_rows(
        directory, ttc.normalize_session8(session), ttc.parse_ts(since), ttc.parse_ts(until))
    return ttc.aggregate(rows, ttc.parse_models(None)), rows, files, lines, skipped, missing


def render(stats, session=SESSION, min_req=100, since=SINCE, until=UNTIL,
           files=(), lines=0, rows=(), skipped=0, missing=None):
    return ttc.report(stats, session, ttc.parse_models(None), min_req,
                      ttc.parse_ts(since), ttc.parse_ts(until), list(files), lines,
                      list(rows), skipped, missing or [])


def cli(directory, session=SESSION, since=SINCE, until=UNTIL, extra=()):
    """Run the real CLI on a fixture directory; the caller asserts the exit code."""
    return subprocess.run(
        [sys.executable, "-I", _TARGET, "--ledger-dir", directory,
         "--session", session, "--since", since, "--until", until, *extra],
        capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=120)


def test_window_bounds():
    """1. `--since` inclusive, `--until` exclusive, and the days outside."""
    with tempfile.TemporaryDirectory() as directory:
        build_fixture(directory)
        stats, rows, files, lines, skipped, missing = read(directory)
        check("window holds 12 rows", len(rows) == 12, "got %d" % len(rows))
        check("the lower bound is inclusive", stats["answered"] == 6,
              "answered=%d" % stats["answered"])
        check("the upper bound is exclusive", stats["served"].get("glm-5.4") == 4,
              "glm served=%s" % stats["served"])
        check("the day before is out", "glm-5.4" in stats["served"])
        check("the two files were opened", len(files) == 2, "files=%d" % len(files))
        check("both days are present, no hole", missing == [], "missing=%s" % missing)
        check("every line of the fixture reads", skipped == 0, "skipped=%d" % skipped)
        check("the line count is the real one", lines == 17, "lines=%d" % lines)


def test_the_request_time_bounds_the_window():
    """2. `ts_req` bounds a row; `ts` is only the fallback."""
    with tempfile.TemporaryDirectory() as directory:
        build_fixture(directory)
        _stats, rows, _files, _lines, _skipped, _missing = read(directory)
        check("a row written inside but requested outside is out",
              all(r.get("ts_req") != "2026-12-23T23:00:00.000Z" for r in rows))
        check("its write time is inside the window",
              any(r.get("ts") == "2026-12-24T00:40:00.000Z" for r in rows) is False)
        # the rule itself: ts_req first, ts as the fallback
        when, key = ttc.row_time({"ts_req": "2026-12-24T00:00:00Z",
                                  "ts": "2026-12-24T01:00:00Z"})
        check("ts_req wins", key == "ts_req" and when.hour == 0, "%s %s" % (key, when))
        when, key = ttc.row_time({"ts": "2026-12-24T01:00:00Z"})
        check("ts is the fallback", key == "ts" and when.hour == 1, "%s %s" % (key, when))
        when, key = ttc.row_time({"ts_req": None, "ts": None})
        check("a row with no time at all is bounded by nothing", when is None)


def test_a_failed_attempt_is_not_an_answered_request():
    """3. The 429 wall never enters the denominator."""
    with tempfile.TemporaryDirectory() as directory:
        build_fixture(directory)
        stats, _r, _f, _l, _s, _m = read(directory)
        check("one failed attempt", stats["failed_attempts"] == 1,
              "got %d" % stats["failed_attempts"])
        check("it is not answered", stats["answered"] == 6,
              "answered=%d" % stats["answered"])
        check("its status is published", stats["statuses"].get("upstream_error") == 1)


def test_a_cancelled_request_is_not_an_answer():
    """4. A cancellation is counted apart."""
    with tempfile.TemporaryDirectory() as directory:
        build_fixture(directory)
        stats, _r, _f, _l, _s, _m = read(directory)
        check("one cancellation", stats["cancelled"] == 1,
              "got %d" % stats["cancelled"])
        check("it is not answered", stats["answered"] == 6,
              "answered=%d" % stats["answered"])


def test_the_served_concrete_decides_the_subset():
    """5. The trimmable population is what SERVED the answer."""
    with tempfile.TemporaryDirectory() as directory:
        build_fixture(directory)
        stats, _r, _f, _l, _s, _m = read(directory)
        check("the subset is the main-thread glm answers", stats["subset"] == 4,
              "subset=%d" % stats["subset"])
        check("MiniMax is not in it", stats["served"].get("MiniMax-M3.1-Flash") == 1)
        check("k3.1-pro is not in it", stats["served"].get("k3.1-pro") == 1)
        check("the patterns are the code's default",
              ttc.parse_models(None) == ["glm*", "qwen*"])


def test_the_cache_denominator():
    """6. cache_read / (in + cache_read + cache_create), over the rows that
    carry their counters - the null-counter rows are not zeros."""
    with tempfile.TemporaryDirectory() as directory:
        build_fixture(directory)
        stats, _r, _f, _l, _s, _m = read(directory)
        # subset rows: A(1000,9000,0) B(2000,8000,0) G(100,0,100); Q is left out.
        # in 3100, cache_read 17000, cache_create 100 -> 17000/20200
        share = ttc.cache_read_share(stats["subset_tokens"]["in"],
                                     stats["subset_tokens"]["cache_read"],
                                     stats["subset_tokens"]["cache_create"])
        check("the subset share is 84.2%", abs(share - 84.158) < 0.01,
              "got %.3f" % share)
        # answered: A+B+D(500,500,0)+G = in 3600, cache_read 17500, create 100
        # (F has no counters and is left out) -> 17500/21200
        share_all = ttc.cache_read_share(stats["answered_tokens"]["in"],
                                         stats["answered_tokens"]["cache_read"],
                                         stats["answered_tokens"]["cache_create"])
        check("the answered share is 82.5%", abs(share_all - 82.547) < 0.01,
              "got %.3f" % share_all)
        check("the shares are not the same population",
              stats["subset_tokens"]["with_counters"] == 3
              and stats["answered_tokens"]["with_counters"] == 4,
              "%s / %s" % (stats["subset_tokens"], stats["answered_tokens"]))


def test_a_missing_counter_leaves_the_share():
    """7. A null counter is UNKNOWN: the row stays answered and stays in the
    subset (the floor counts requests), but it cannot move the share, and a
    share over nothing is n/a / JSON null - never 0 %."""
    with tempfile.TemporaryDirectory() as directory:
        build_fixture(directory)
        stats, _r, _f, _l, _s, _m = read(directory)
        check("the null-`in` glm row is in the subset", stats["subset"] == 4)
        check("and it is NOT in the share", stats["subset_tokens"]["with_counters"] == 3,
              "%s" % stats["subset_tokens"])
        check("it is counted as left out", stats["subset_tokens"]["no_counters"] == 1)
        check("the native row is still an answered request", stats["answered"] == 6)
        # TWO main-thread rows lack counters: F (all null) and Q (in null).
        check("both counter-less rows are counted as left out",
              stats["answered_tokens"]["no_counters"] == 2,
              "%s" % stats["answered_tokens"])
        check("its nulls did not become zeros in the sums",
              stats["answered_tokens"]["in"] == 3600, "in=%d" % stats["answered_tokens"]["in"])
        # The report says how many were left out, next to the share.
        text = render(stats)
        check("the subset share names the population",
              "over 3 rows with their counters, 1 left out" in text,
              [l for l in text.splitlines() if "share (subset)" in l])
        # The review's example, verbatim in shape: in null, cache_read 100.
        alone = ttc.aggregate([row(SINCE, in_tok=None, cache_read=100)],
                              ttc.parse_models(None))
        check("a row with only cache_read has no share",
              ttc.cache_read_share(alone["subset_tokens"]["in"],
                                   alone["subset_tokens"]["cache_read"],
                                   alone["subset_tokens"]["cache_create"]) is None)
        check("a null share prints n/a", "n/a" in render(alone))
        # A share over real zeros is n/a too, not 0 %.
        check("0/0 is not 0%", ttc.cache_read_share(0, 0, 0) is None)
        check("0 over a real denominator IS 0%",
              ttc.cache_read_share(100, 0, 0) == 0.0)


def test_the_floor_is_on_the_main_thread_subset():
    """8. The protocol's floor counts the trimmable PROVEN main-thread
    requests - the review's case: 3 main answers + 1 sub-agent answer must
    NOT read as a floor of 4 met."""
    with tempfile.TemporaryDirectory() as directory:
        build_fixture(directory)
        stats, _r, _f, _l, _s, _m = read(directory)
        check("the subset is under the default floor", stats["subset"] < 100)
        check("the subset reaches a floor of 4", stats["subset"] >= 4)
        check("the floor is a comparison, not a share", stats["subset"] == 4)
        # The arithmetic the review warns about: without the thread split the
        # same corpus would hold 5 trimmable answers (M and O included).
        check("the two other classes would have added 3",
              stats["subagent_subset"] + stats["unproven_subset"] == 3,
              "%s / %s" % (stats["subagent_subset"], stats["unproven_subset"]))
        check("the printed floor names the main thread", "FLOOR (main thread only)" in render(stats))
        # A floor of 5 is NOT met here; it would be if a sub-agent counted.
        text = render(stats, min_req=5)
        check("a floor of 5 is not met on the main thread", "4 < 5 -> NOT MET" in text,
              [l for l in text.splitlines() if l.startswith("FLOOR")])
        check("the report shows what the wrong count would have been",
              "counting the unproven rows as main turns would read 5 of 5" in text)


def test_the_full_session_id_truncates():
    """9. Both spellings select the same rows; a wrong one is refused - and so
    is `48a8f096-anything`, whose head alone used to select a session."""
    with tempfile.TemporaryDirectory() as directory:
        build_fixture(directory)
        short = read(directory, session=SESSION)[0]
        full = read(directory, session=FULL_ID)[0]
        check("the full id reads the same rows", short == full)
        check("the truncation is the published 8 chars",
              ttc.normalize_session8(FULL_ID) == SESSION)
        check("the upper-case spelling reads the same",
              ttc.normalize_session8(FULL_ID.upper()) == SESSION)
        for bad in ("not-hex", "48a8f096-anything", SESSION + "-not-a-uuid",
                    "48a8f09", "", "48a8f096ca27-431d-ac15-5fe9f6176934"):
            refused = False
            try:
                ttc.normalize_session8(bad)
            except ValueError:
                refused = True
            check("a value that is neither is refused: %r" % bad, refused)


def test_another_session_never_enters():
    """10. The session8 match is exact."""
    with tempfile.TemporaryDirectory() as directory:
        build_fixture(directory)
        _stats, rows, _f, _l, _s, _m = read(directory)
        check("only the session's rows", all(r.get("session8") == SESSION for r in rows))
        other = read(directory, session="deadbeef")[0]
        check("the other session has one answer", other["answered"] == 1,
              "got %d" % other["answered"])
        check("and its one answer is main-thread", other["subagent_answered"] == 0)


def test_the_output_carries_no_prompt():
    """11. Neither the report nor the JSON carries the body."""
    with tempfile.TemporaryDirectory() as directory:
        build_fixture(directory)
        stats, rows, files, lines, skipped, missing = read(directory)
        text = render(stats, files=files, lines=lines, rows=rows, skipped=skipped,
                      missing=missing)
        check("the marker is absent from the report", "SECRET_PROMPT_MARKER" not in text)
        check("the report says what it does NOT check",
              "not checked here: whether the trim actually ran" in text
              and "[ReasoningTrim]" in text)


def test_conservation():
    """12. Every row of the session in the window is accounted for once: the
    three thread classes among the answers, plus the non-answers."""
    with tempfile.TemporaryDirectory() as directory:
        build_fixture(directory)
        stats, rows, _f, _l, _s, _m = read(directory)
        total = (stats["answered"] + stats["subagent_answered"] + stats["unproven_answered"]
                 + stats["cancelled"] + stats["other_final"] + stats["failed_attempts"])
        check("the rows are all accounted for", total == len(rows),
              "%d != %d" % (total, len(rows)))
        check("the served concretes cover the main-thread answers",
              sum(stats["served"].values()) == stats["answered"])
        for prefix in ("subagent", "unproven"):
            check("the %s concretes cover its answers" % prefix,
                  sum(stats[prefix + "_served"].values()) == stats[prefix + "_answered"])


def test_the_ended_turn():
    """13. `end_turn` is the ended turn; `tool_use` and a null stop are not -
    and an ended turn of a sub-agent is not the main thread's."""
    with tempfile.TemporaryDirectory() as directory:
        build_fixture(directory)
        stats, _r, _f, _l, _s, _m = read(directory)
        check("one ended turn on the main thread", stats["ended_turns"] == 1,
              "got %d" % stats["ended_turns"])
        check("and one in the subset", stats["subset_ended_turns"] == 1)
        check("the sub-agent's ended turn is counted apart",
              stats["subagent_ended_turns"] == 1, "got %d" % stats["subagent_ended_turns"])


def test_the_cli():
    """14. The CLI reads the fixture, and its defaults are the protocol's."""
    with tempfile.TemporaryDirectory() as directory:
        build_fixture(directory)
        out = cli(directory, extra=("--min-req", "4"))
        check("the CLI exits 0 when the floor is met", out.returncode == 0, out.stderr[-400:])
        check("the report names the subset", "trimmable subset" in out.stdout)
        check("the floor verdict is printed", "FLOOR" in out.stdout)
        check("a floor of 4 is met", "4 of 4 -> OK" in out.stdout, out.stdout[-900:])
        check("the unmeasured figures are named",
              "not measured" in out.stdout and "condensations" in out.stdout)
        check("the marker is absent from the stdout", "SECRET_PROMPT_MARKER" not in out.stdout)
        check("the days are named as present", "missing days inside the window: none" in out.stdout)
        as_json = cli(directory, extra=("--json",))
        check("the JSON run carries the same verdict in its exit code",
              as_json.returncode == ttc.EXIT_FLOOR_NOT_MET == 3,
              "got %d" % as_json.returncode)
        payload = json.loads(as_json.stdout)
        check("the JSON agrees on the subset", payload["subset"] == 4)
        check("the JSON agrees on the share",
              abs(payload["cache_read_share_subset"] - 84.158) < 0.01,
              "got %s" % payload["cache_read_share_subset"])
        check("the JSON agrees on the floor", payload["floor_met"] is False)
        check("the JSON names the left-out rows", payload["subset_no_counters"] == 1)
        check("the JSON names the missing days", payload["missing_days"] == [])
        check("the JSON names the skipped lines", payload["lines_skipped"] == 0)
        check("the JSON carries no prompt", "SECRET_PROMPT_MARKER" not in as_json.stdout)
        bad = cli(directory, session="not-hex")
        check("a wrong session is refused", bad.returncode == 2,
              "got %d" % bad.returncode)
        forged = cli(directory, session="48a8f096-anything")
        check("a forged full id is refused too", forged.returncode == 2,
              "got %d" % forged.returncode)
        lowered = cli(directory, extra=("--min-req", "4"))
        check("a floor of 4 is met", lowered.returncode == 0, lowered.stdout[-300:])
        widened = cli(directory, extra=("--models", "glm*,MiniMax*", "--min-req", "1", "--json"))
        payload = json.loads(widened.stdout)
        # A custom --models naming MiniMax does NOT add it: the never-list
        # wins (review's non-blocking point). MiniMax is counted apart as
        # never_listed, not in the subset.
        check("a never-listed pattern does not widen the subset", payload["subset"] == 4,
              "subset=%s" % payload["subset"])
        check("the never-listed answer is named", payload["never_listed"] == 1)
        # A custom --models that IS trimmable does widen it (k3.1-pro here).
        widened2 = cli(directory, extra=("--models", "glm*,k3*", "--min-req", "1", "--json"))
        payload2 = json.loads(widened2.stdout)
        check("a trimmable custom pattern widens the subset", payload2["subset"] == 5,
              "subset=%s" % payload2["subset"])
        missing = cli(os.path.join(directory, "nope"))
        check("a missing ledger dir exits 2", missing.returncode == 2,
              "got %d" % missing.returncode)


def test_the_model_patterns():
    """15. fnmatch on the served concrete, case-insensitive, AND the code's
    never-list: a custom --models cannot invent a population the proxy never
    trims."""
    patterns = ttc.parse_models("glm*,qwen*")
    check("glm-5.4 matches", ttc.model_matches("glm-5.4", patterns))
    check("GLM-5.4 matches too", ttc.model_matches("GLM-5.4", patterns))
    check("MiniMax does not", not ttc.model_matches("MiniMax-M3.1-Flash", patterns))
    check("a null concrete does not", not ttc.model_matches(None, patterns))
    check("qwen3 matches", ttc.model_matches("qwen3-max", ttc.parse_models("qwen*")))
    # The never-list is a SUBSTRING on the model half, like reasoningTrimNever.
    for never in ("deepseek-flash", "kimi-k2", "MiniMax-M3.1-Flash", "moonshot-v1",
                  "claude-sonnet", "codex-mini", "gpt-5"):
        check("%s is never trimmable, whatever the pattern" % never,
              not ttc.model_matches(never, ["*"]))
    check("a provider-prefixed never-listed concrete is refused on its model half",
          not ttc.model_matches("or@deepseek/deepseek-r1", ["*"]))
    # And in the aggregate: a --models that names a never-listed concrete.
    with tempfile.TemporaryDirectory() as directory:
        write_ledger(directory, {"2026-12-24": [
            row(SINCE, served="deepseek-flash"),
            row(SINCE, served="glm-5.4"),
        ]})
        rows, files, lines, skipped, missing = ttc.read_rows(
            directory, SESSION, ttc.parse_ts(SINCE), ttc.parse_ts(UNTIL))
        stats = ttc.aggregate(rows, ["deepseek*", "glm*"])
        check("only the glm answer is trimmable", stats["subset"] == 1,
              "subset=%d" % stats["subset"])
        check("the never-listed one is named", stats["never_listed"] == 1)
        check("the report names it", "NEVER trims" in render(stats))


def test_subagents_are_beside_the_denominator():
    """16. Three classes, not two: `subagent` false is the main thread, true a
    sub-agent, null NO PROOF. Only the first enters the subset and the floor.
    The other two are printed, with what they would have added."""
    with tempfile.TemporaryDirectory() as directory:
        build_fixture(directory)
        stats, _r, _f, _l, _s, _m = read(directory)
        check("two sub-agent answers", stats["subagent_answered"] == 2,
              "got %d" % stats["subagent_answered"])
        check("two unproven answers", stats["unproven_answered"] == 2,
              "got %d" % stats["unproven_answered"])
        check("six main-thread answers", stats["answered"] == 6)
        check("the sub-agents' trimmable part is counted apart",
              stats["subagent_subset"] == 2)
        check("the unproven trimmable part is counted apart",
              stats["unproven_subset"] == 1)
        check("the subset is the main thread alone", stats["subset"] == 4)
        check("the sub-agent concretes are named, not merged",
              stats["served"].get("glm-5.4") == 4 and stats["subagent_served"].get("glm-5.4") == 2)
        # The three-class reader itself, on the values the ledger publishes.
        check("false is the main thread", ttc.thread_of({"subagent": False}) == "main")
        check("true is a sub-agent", ttc.thread_of({"subagent": True}) == "subagent")
        check("null is unproven", ttc.thread_of({"subagent": None}) == "unproven")
        check("an absent key is unproven too", ttc.thread_of({}) == "unproven")
        check("a foreign value is not guessed into a class",
              ttc.thread_of({"subagent": "true"}) == "unproven")
        # The review's arithmetic, as a standalone fixture: 3 main + 1
        # sub-agent must not read as a floor of 4 met.
        with tempfile.TemporaryDirectory() as small:
            write_ledger(small, {"2026-12-24": [
                row("2026-12-24T00:00:00Z"), row("2026-12-24T00:01:00Z"),
                row("2026-12-24T00:02:00Z"),
                row("2026-12-24T00:03:00Z", subagent=True),
            ]})
            out = cli(small, extra=("--min-req", "4"))
            check("3 main + 1 sub-agent does NOT meet a floor of 4",
                  out.returncode == 3 and "3 < 4 -> NOT MET" in out.stdout,
                  "exit=%d\n%s" % (out.returncode, out.stdout[-500:]))
            check("the sub-agent answer is visible beside the floor",
                  "1 sub-agent answer(s), 1 trimmable" in out.stdout)
            # And the unproven class alone cannot fill it either.
        with tempfile.TemporaryDirectory() as unproven:
            write_ledger(unproven, {"2026-12-24": [
                row("2026-12-24T00:00:00Z", subagent=None) for _ in range(150)
            ]})
            out = cli(unproven)
            check("150 unproven answers meet no floor", out.returncode == 3,
                  "got %d" % out.returncode)
            check("they are named", "150 unproven answer(s), 150 trimmable" in out.stdout)


def test_missing_days_and_unreadable_lines_are_named():
    """17. A day inside the window with no file is NAMED (the reading covers
    half a window); a torn or foreign line is counted, not invisible. Outside
    the window a missing day is not a hole."""
    with tempfile.TemporaryDirectory() as directory:
        # Only the 24th exists; the window is the 22nd -> the 25th.
        write_ledger(directory, {"2026-12-24": [
            row("2026-12-24T00:00:00Z"),
            "{not json",
            "[1, 2, 3]",
            "plain text, not a line of the ledger",
            "",
            "   ",
        ]})
        stats, rows, files, lines, skipped, missing = read(
            directory, since="2026-12-22T00:00:00Z", until="2026-12-25T00:00:00Z")
        check("the two absent days are named", missing == ["2026-12-22", "2026-12-23"],
              "missing=%s" % missing)
        check("the day before the window is NOT a hole", "2026-12-21" not in missing)
        check("the day on the exclusive bound is NOT a hole", "2026-12-25" not in missing)
        check("the three unreadable lines are counted", skipped == 3, "skipped=%d" % skipped)
        check("blank lines are not lines of the ledger", lines == 4, "lines=%d" % lines)
        check("the row that reads still counts", len(rows) == 1 and stats["answered"] == 1)
        text = render(stats, files=files, lines=lines, rows=rows, skipped=skipped, missing=missing)
        check("the report names the missing days",
              "MISSING DAYS inside the window: 2026-12-22, 2026-12-23" in text)
        check("the report names the skipped lines", "lines skipped (not a JSON object)=3" in text)
        out = cli(directory, since="2026-12-22T00:00:00Z", until="2026-12-25T00:00:00Z")
        check("the CLI names them too", "2026-12-22, 2026-12-23" in out.stdout)
        payload = json.loads(cli(directory, since="2026-12-22T00:00:00Z",
                                 until="2026-12-25T00:00:00Z", extra=("--json",)).stdout)
        check("the JSON carries the same days", payload["missing_days"] == ["2026-12-22", "2026-12-23"])
        check("and the same skipped count", payload["lines_skipped"] == 3)
        # An unbounded side is closed on the ledger's own files: the newest
        # day is "nothing written yet", not a hole.
        unbounded = read(directory, since=None, until=None)
        check("with no bounds there is no hole to name", unbounded[5] == [])
        # The day-boundary helper itself: [since, until) intersects a day.
        days = ttc.window_days(ttc.parse_ts("2026-12-24T01:00:00Z"),
                               ttc.parse_ts("2026-12-24T11:00:00Z"))
        check("a window inside one day names that day", days == ["2026-12-24"])
        days = ttc.window_days(ttc.parse_ts("2026-12-23T01:00:00Z"),
                               ttc.parse_ts("2026-12-24T01:00:00Z"))
        # The trial's 01:00->01:00 window really spans TWO UTC days: the 23rd
        # from 01:00 and the 24th up to 01:00. Both files must be read, and a
        # hole in either is named. A midnight->midnight window names one day.
        check("the trial's 01:00 window names two days", days == ["2026-12-23", "2026-12-24"],
              "days=%s" % days)
        days = ttc.window_days(ttc.parse_ts("2026-12-23T00:00:00Z"),
                               ttc.parse_ts("2026-12-24T00:00:00Z"))
        check("a midnight->midnight window names one day", days == ["2026-12-23"])


def test_the_exit_code_carries_the_verdict():
    """18. 0 the floor is met, 3 it is not (text AND JSON), 2 a bad argument.
    --min-req below 1 is refused: a floor of 0 is met by an empty window."""
    with tempfile.TemporaryDirectory() as directory:
        build_fixture(directory)
        check("under the floor the text run exits 3",
              cli(directory).returncode == 3)
        check("and so does the JSON run",
              cli(directory, extra=("--json",)).returncode == 3)
        payload = json.loads(cli(directory, extra=("--json",)).stdout)
        check("the payload says it", payload["exit_code"] == 3 and payload["floor_met"] is False)
        met = cli(directory, extra=("--min-req", "1"))
        check("a floor of 1 is met", met.returncode == 0, met.stdout[-400:])
        payload = json.loads(cli(directory, extra=("--min-req", "1", "--json")).stdout)
        check("the met payload says so", payload["exit_code"] == 0 and payload["floor_met"] is True)
        for bad in ("0", "-1", "-100"):
            out = cli(directory, extra=("--min-req", bad))
            check("--min-req %s is refused" % bad, out.returncode == 2,
                  "got %d" % out.returncode)
            check("the refusal says why", "--min-req" in out.stderr, out.stderr[-200:])
        # The empty-window trap: with a floor of 0 it would have been a success.
        with tempfile.TemporaryDirectory() as empty:
            write_ledger(empty, {"2026-12-24": []})
            out = cli(empty)
            check("an empty window under a real floor is 3", out.returncode == 3)
            check("an empty window with --min-req 0 is refused, not a success",
                  cli(empty, extra=("--min-req", "0")).returncode == 2)
            payload = json.loads(cli(empty, extra=("--json",)).stdout)
            check("an empty window has NO share, not 0 %",
                  payload["cache_read_share_subset"] is None
                  and payload["cache_read_share_answered"] is None)
            # The file for the 24th EXISTS but is empty: that is not a missing
            # day. The floor (>=1) still refuses the empty window via exit 3.
            check("a present-but-empty day is not a hole", payload["missing_days"] == [],
                  "%s" % payload["missing_days"])
            check("but the floor still refuses it", payload["floor_met"] is False)


def main():
    cases = [value for name, value in sorted(globals().items()) if name.startswith("test_")]
    for case in cases:
        print(f"\n{case.__name__}")
        case()
    print()
    if FAILS:
        print(f"{len(FAILS)} pin(s) rouge(s): {', '.join(FAILS)}")
        return 1
    print(f"{len(cases)} cas, tous verts.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
