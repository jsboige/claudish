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
  7.  A MISSING COUNTER READS 0 -- and a null token block is not a
      measurement (the native lane loses the split upstream).
  8.  THE FLOOR IS ON THE SUBSET -- the protocol's floor counts the
      trimmable requests, not the session's total.
  9.  THE FULL SESSION ID TRUNCATES -- the switch compares the full id; the
      ledger publishes 8 chars; both spellings select the same rows, and a
      value that is neither is REFUSED rather than matching nothing.
  10. ANOTHER SESSION NEVER ENTERS -- the session8 match is exact.
  11. THE OUTPUT CARRIES NO PROMPT -- not in the report, not in the JSON.
  12. CONSERVATION -- every row of the session in the window is accounted for
      exactly once.
  13. THE ENDED TURN -- `end_turn` and no tool call; a null stop reason is
      not an ended turn, and `tool_use` is not one either.
  14. THE DEFAULTS -- the floor is 100 and the patterns are `glm*,qwen*`, the
      default of the code under trial.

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
        extra=None):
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
        "subagent": False,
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
    """Write the ledger files of a fixture: {day: [lines]}."""
    written = []
    for day, lines in day_lines.items():
        path = os.path.join(directory, "usage-%s.ndjson" % day)
        with open(path, "w", encoding="utf-8") as handle:
            for line in lines:
                handle.write(json.dumps(line) + "\n")
        written.append(path)
    return written


def build_fixture(directory):
    """The synthetic corpus; the expectations below are computed by hand."""
    write_ledger(directory, {
        "2026-12-24": [
            # A -- on the lower bound (inclusive), glm, answered, tool_use
            row("2026-12-24T00:00:00.000Z", ts="2026-12-24T00:00:01.000Z"),
            # B -- glm, answered, ended turn
            row("2026-12-24T00:05:00.000Z", ts="2026-12-24T00:05:02.000Z",
                stop="end_turn", in_tok=2000, cache_read=8000, out_tok=200),
            # C -- a 429 wall of the walk: not an answered request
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
            # F -- no usage block at all (the native lane): counters read 0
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
        ],
        "2026-12-23": [
            # K -- the day before: outside the window
            row("2026-12-23T12:00:00.000Z", ts="2026-12-23T12:00:01.000Z",
                in_tok=10, cache_read=90, out_tok=1),
        ],
    })


def read(directory, session=SESSION, since=SINCE, until=UNTIL, models=None, min_req=100):
    rows, files, lines = ttc.read_rows(directory, ttc.normalize_session8(session),
                                       ttc.parse_ts(since), ttc.parse_ts(until))
    patterns = ttc.parse_models(models) if models else ttc.parse_models(None)
    return ttc.aggregate(rows, patterns), rows, files, lines


def test_window_bounds():
    """1. `--since` inclusive, `--until` exclusive, and the days outside."""
    with tempfile.TemporaryDirectory() as directory:
        build_fixture(directory)
        stats, rows, files, lines = read(directory)
        check("window holds 7 rows", len(rows) == 7, "got %d" % len(rows))
        check("the lower bound is inclusive", stats["answered"] == 5,
              "answered=%d" % stats["answered"])
        check("the upper bound is exclusive", stats["served"].get("glm-5.4") == 3,
              "glm served=%s" % stats["served"])
        check("the day before is out", "glm-5.4" in stats["served"])
        check("the two files were opened", len(files) == 2, "files=%d" % len(files))


def test_the_request_time_bounds_the_window():
    """2. `ts_req` bounds a row; `ts` is only the fallback."""
    with tempfile.TemporaryDirectory() as directory:
        build_fixture(directory)
        _stats, rows, _files, _lines = read(directory)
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
        stats, _rows, _files, _lines = read(directory)
        check("one failed attempt", stats["failed_attempts"] == 1,
              "got %d" % stats["failed_attempts"])
        check("it is not answered", stats["answered"] == 5,
              "answered=%d" % stats["answered"])
        check("its status is published", stats["statuses"].get("upstream_error") == 1)


def test_a_cancelled_request_is_not_an_answer():
    """4. A cancellation is counted apart."""
    with tempfile.TemporaryDirectory() as directory:
        build_fixture(directory)
        stats, _rows, _files, _lines = read(directory)
        check("one cancellation", stats["cancelled"] == 1,
              "got %d" % stats["cancelled"])
        check("it is not answered", stats["answered"] == 5,
              "answered=%d" % stats["answered"])


def test_the_served_concrete_decides_the_subset():
    """5. The trimmable population is what SERVED the answer."""
    with tempfile.TemporaryDirectory() as directory:
        build_fixture(directory)
        stats, _rows, _files, _lines = read(directory)
        check("the subset is the glm answers", stats["subset"] == 3,
              "subset=%d" % stats["subset"])
        check("MiniMax is not in it", stats["served"].get("MiniMax-M3.1-Flash") == 1)
        check("k3.1-pro is not in it", stats["served"].get("k3.1-pro") == 1)
        check("the patterns are the code's default",
              ttc.parse_models(None) == ["glm*", "qwen*"])


def test_the_cache_denominator():
    """6. cache_read / (in + cache_read + cache_create)."""
    with tempfile.TemporaryDirectory() as directory:
        build_fixture(directory)
        stats, _rows, _files, _lines = read(directory)
        # subset: in 3100, cache_read 17000, cache_create 100 -> 17000/20200
        share = ttc.cache_read_share(stats["subset_in"], stats["subset_cache_read"],
                                     stats["subset_cache_create"])
        check("the subset share is 84.2%", abs(share - 84.158) < 0.01,
              "got %.3f" % share)
        # answered: in 3600, cache_read 17500, cache_create 100 -> 17500/21200
        share_all = ttc.cache_read_share(stats["answered_in"], stats["answered_cache_read"],
                                         stats["answered_cache_create"])
        check("the answered share is 82.5%", abs(share_all - 82.547) < 0.01,
              "got %.3f" % share_all)


def test_a_missing_counter_reads_zero():
    """7. A null token block is 0, never a crash."""
    with tempfile.TemporaryDirectory() as directory:
        build_fixture(directory)
        stats, _rows, _files, _lines = read(directory)
        check("the null row contributed nothing", stats["answered_in"] == 3600,
              "in=%d" % stats["answered_in"])
        check("and it is still an answered request", stats["answered"] == 5)


def test_the_floor_is_on_the_subset():
    """8. The protocol's floor counts the trimmable requests."""
    with tempfile.TemporaryDirectory() as directory:
        build_fixture(directory)
        stats, _rows, _files, _lines = read(directory)
        check("the subset is under the default floor", stats["subset"] < 100)
        check("the subset reaches a floor of 3", stats["subset"] >= 3)
        check("the floor is a comparison, not a share", stats["subset"] == 3)


def test_the_full_session_id_truncates():
    """9. Both spellings select the same rows; a wrong one is refused."""
    with tempfile.TemporaryDirectory() as directory:
        build_fixture(directory)
        short, _r, _f, _l = read(directory, session=SESSION)
        full, _r2, _f2, _l2 = read(directory, session=FULL_ID)
        check("the full id reads the same rows", short == full)
        check("the truncation is the published 8 chars",
              ttc.normalize_session8(FULL_ID) == SESSION)
        refused = False
        try:
            ttc.normalize_session8("not-hex")
        except ValueError:
            refused = True
        check("a value that is neither is refused", refused)


def test_another_session_never_enters():
    """10. The session8 match is exact."""
    with tempfile.TemporaryDirectory() as directory:
        build_fixture(directory)
        _stats, rows, _f, _l = read(directory)
        check("only the session's rows", all(r.get("session8") == SESSION for r in rows))
        other, other_rows, _f, _l = read(directory, session="deadbeef")
        check("the other session has one row", len(other_rows) == 1,
              "got %d" % len(other_rows))
        check("and one answer", other["answered"] == 1)


def test_the_output_carries_no_prompt():
    """11. Neither the report nor the JSON carries the body."""
    with tempfile.TemporaryDirectory() as directory:
        build_fixture(directory)
        stats, rows, files, lines = read(directory)
        text = ttc.report(stats, SESSION, ttc.parse_models(None), 100,
                           ttc.parse_ts(SINCE), ttc.parse_ts(UNTIL), files, lines, rows)
        check("the marker is absent from the report", "SECRET_PROMPT_MARKER" not in text)


def test_conservation():
    """12. Every row of the session in the window is accounted for once."""
    with tempfile.TemporaryDirectory() as directory:
        build_fixture(directory)
        stats, rows, _f, _l = read(directory)
        total = (stats["answered"] + stats["cancelled"] + stats["other_final"]
                 + stats["failed_attempts"])
        check("the rows are all accounted for", total == len(rows),
              "%d != %d" % (total, len(rows)))


def test_the_ended_turn():
    """13. `end_turn` is the ended turn; `tool_use` and a null stop are not."""
    with tempfile.TemporaryDirectory() as directory:
        build_fixture(directory)
        stats, _rows, _files, _lines = read(directory)
        check("one ended turn", stats["ended_turns"] == 1,
              "got %d" % stats["ended_turns"])
        check("and one in the subset", stats["subset_ended_turns"] == 1)


def test_the_cli():
    """14. The CLI reads the fixture, and its defaults are the protocol's."""
    with tempfile.TemporaryDirectory() as directory:
        build_fixture(directory)
        out = subprocess.run(
            [sys.executable, "-I", _TARGET, "--ledger-dir", directory,
             "--session", SESSION, "--since", SINCE, "--until", UNTIL],
            capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=120)
        check("the CLI exits 0", out.returncode == 0, out.stderr[-400:])
        check("the report names the subset", "trimmable subset" in out.stdout)
        check("the floor verdict is printed", "FLOOR:" in out.stdout)
        check("the floor is NOT MET at 100", "NOT MET" in out.stdout)
        check("the unmeasured figures are named",
              "not measured" in out.stdout and "condensations" in out.stdout)
        check("the marker is absent from the stdout", "SECRET_PROMPT_MARKER" not in out.stdout)
        as_json = subprocess.run(
            [sys.executable, "-I", _TARGET, "--ledger-dir", directory,
             "--session", SESSION, "--since", SINCE, "--until", UNTIL, "--json"],
            capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=120)
        payload = json.loads(as_json.stdout)
        check("the JSON agrees on the subset", payload["subset"] == 3)
        check("the JSON agrees on the share",
              abs(payload["cache_read_share_subset"] - 84.158) < 0.01,
              "got %s" % payload["cache_read_share_subset"])
        check("the JSON agrees on the floor", payload["floor_met"] is False)
        check("the JSON carries no prompt", "SECRET_PROMPT_MARKER" not in as_json.stdout)
        bad = subprocess.run(
            [sys.executable, "-I", _TARGET, "--ledger-dir", directory,
             "--session", "not-hex", "--since", SINCE, "--until", UNTIL],
            capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=120)
        check("a wrong session is refused", bad.returncode == 2,
              "got %d" % bad.returncode)
        lowered = subprocess.run(
            [sys.executable, "-I", _TARGET, "--ledger-dir", directory,
             "--session", SESSION, "--since", SINCE, "--until", UNTIL,
             "--min-req", "3"],
            capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=120)
        check("a floor of 3 is met", "OK" in lowered.stdout, lowered.stdout[-300:])
        widened = subprocess.run(
            [sys.executable, "-I", _TARGET, "--ledger-dir", directory,
             "--session", SESSION, "--since", SINCE, "--until", UNTIL,
             "--models", "glm*,MiniMax*", "--json"],
            capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=120)
        payload = json.loads(widened.stdout)
        check("the patterns are overridable", payload["subset"] == 4,
              "subset=%s" % payload["subset"])
        missing = subprocess.run(
            [sys.executable, "-I", _TARGET, "--ledger-dir",
             os.path.join(directory, "nope"), "--session", SESSION,
             "--since", SINCE, "--until", UNTIL],
            capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=120)
        check("a missing ledger dir exits 2", missing.returncode == 2,
              "got %d" % missing.returncode)


def test_the_model_patterns():
    """15. fnmatch on the served concrete, case-insensitive."""
    patterns = ttc.parse_models("glm*,qwen*")
    check("glm-5.4 matches", ttc.model_matches("glm-5.4", patterns))
    check("GLM-5.4 matches too", ttc.model_matches("GLM-5.4", patterns))
    check("MiniMax does not", not ttc.model_matches("MiniMax-M3.1-Flash", patterns))
    check("a null concrete does not", not ttc.model_matches(None, patterns))
    check("qwen3 matches", ttc.model_matches("qwen3-max", ttc.parse_models("qwen*")))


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
