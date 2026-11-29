#!/usr/bin/env python3
r"""The daily refusal series must say which days it may compare, and never
count a refusal as a failure of a request it never saw.

`sidecar-refusal-series.py` replaces the hand-rolled recount the lane did each
cycle for #445. The hand count had three ways of being wrong, each pinned here:

1. the refusal shape is a 429 whose body is 96 bytes; another status (400, a
   resolution failure) is counted apart, never folded into the wall count;
2. the `upstream-nonok` kv pairs are read BY NAME, so a different field order
   in the line is still parsed (the measured order is
   `status route bytes_in bytes_out`);
3. a day is `closed` only when the corpus covers it whole AND the day is over:
   - a day still running is `open` (a day read before 24:00Z is not a day);
   - a day the container's journal starts in the middle of is `partial`
     (the journal starts at the FIRST LIFE OF THE IMAGE, not at `StartedAt`);
   - a day cut by a drained recreate is `holed`, and the gap is NAMED;
   - the gaps are read over the WHOLE sorted corpus and charged to the day(s)
     they overlap, cut at midnight: a hole across midnight is named on both
     days, and the day before it is never `closed`;
   - the end of a day is covered when its last line is within the slack of
     midnight OR the gap leaving the day is under the hole threshold (the
     journal was there, merely idle). A later day existing is NOT enough.
4. the ratio is refusals per 100 requests that reached a first event, so it can
   exceed 100: a refused request writes NO `[ttft]` line;
5. the AUTONOMOUS transitions are NOT counted here (that table is
   `relay-episodes.py`, PR #1255) and the word never appears in the output;
6. an unparsed refusal line is counted on the control line, never dropped;
7. the exit contract: 0 table, 1 input unreadable, 2 bad argument.

Run standalone:   python scripts/tests/test_sidecar_refusal_series.py
Or under pytest:  pytest scripts/tests/test_sidecar_refusal_series.py
"""

import contextlib
import importlib.util
import io
import json
import os
import tempfile

_HERE = os.path.dirname(os.path.abspath(__file__))
_MOD_PATH = os.path.join(_HERE, os.pardir, "sidecar-refusal-series.py")

_spec = importlib.util.spec_from_file_location("sidecar_refusal_series", _MOD_PATH)
srs = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(srs)

# The measured line shape (27/11, this seat).
NONOK_429_96 = (
    "2026-11-27T22:38:45.178012601Z [claudish] [relay] upstream-nonok "
    "status=429 route=/v1/messages bytes_in=378977 bytes_out=96"
)
NONOK_400_253 = (
    "2026-11-28T16:02:29.000000000Z [claudish] [relay] upstream-nonok "
    "status=400 route=/v1/messages bytes_in=117 bytes_out=253"
)
TTFT = (
    "2026-11-27T22:38:44.900000000Z   [ttft] anthropic model=claude-sonnet-5-5 "
    "reqN=36 headers=1692ms firstEvent=0ms total=1692ms"
)
AUTONOMOUS = (
    "2026-11-28T00:27:39.036785817Z [Relay] upstream http://192.168.0.50:3000 DOWN "
    "after 2 failure(s) (heartbeat) → AUTONOMOUS"
)
FALLBACK_SUFFIX = (
    "2026-11-28T00:27:39.036902094Z [Relay] forward failed (aborted-on-autonomous) "
    "→ this request served LOCALLY [2/2 before AUTONOMOUS]"
)


def _ttft(ts):
    return "%s  [ttft] anthropic model=claude-sonnet-5-5 reqN=1 headers=10ms" % ts


def _log(lines):
    fh = tempfile.NamedTemporaryFile("w", suffix=".log", delete=False, encoding="utf-8")
    fh.writelines(line + "\n" for line in lines)
    fh.close()
    return fh.name


def _run(argv):
    out, err = io.StringIO(), io.StringIO()
    with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
        rc = srs.main(argv)
    return rc, out.getvalue(), err.getvalue()


# 1. The refusal shape.

def test_the_429_96_shape_is_counted_and_another_status_counted_apart():
    other = NONOK_400_253.replace("2026-11-28T16:02:29", "2026-11-27T23:10:29")
    path = _log([NONOK_429_96, other, _ttft("2026-11-27T22:38:44.900000000Z")])
    rc, out, _ = _run(["--log", path, "--now", "2026-11-29T00:00:00Z"])
    assert rc == 0, out
    rows = [l for l in out.splitlines() if l.startswith("2026-11-27")]
    assert len(rows) == 1, out
    cells = [c.strip() for c in rows[0].split("|")]
    # day | verdict | first | last | lines | [ttft] | refusals | 429/96 | other | ratio | [Request] | gap
    assert cells[6] == "2", rows[0]
    assert cells[7] == "1", rows[0]
    assert cells[8] == "1", rows[0]


# 2. The kv pairs are read by name.

def test_the_field_order_of_the_refusal_line_is_not_assumed():
    swapped = (
        "2026-11-27T22:38:45.178012601Z [claudish] [relay] upstream-nonok "
        "bytes_out=96 bytes_in=378977 route=/v1/messages status=429"
    )
    path = _log([swapped, _ttft("2026-11-27T22:38:44.900000000Z")])
    rc, out, _ = _run(["--log", path, "--now", "2026-11-29T00:00:00Z"])
    assert rc == 0, out
    row = [l for l in out.splitlines() if l.startswith("2026-11-27")][0]
    cells = [c.strip() for c in row.split("|")]
    assert cells[7] == "1", row


# 3. Which days may be compared.

def test_a_day_still_running_is_open_not_closed():
    path = _log([_ttft("2026-11-28T10:00:00.000000000Z")])
    rc, out, _ = _run(["--log", path, "--now", "2026-11-28T12:00:00Z"])
    assert rc == 0, out
    row = [l for l in out.splitlines() if l.startswith("2026-11-28")][0]
    assert row.split("|")[1].strip() == "open", row


def test_a_day_still_running_and_cut_reads_open_holed():
    lines = [_ttft("2026-11-28T10:00:00.000000000Z"), _ttft("2026-11-28T15:00:00.000000000Z")]
    path = _log(lines)
    rc, out, _ = _run(["--log", path, "--now", "2026-11-28T20:00:00Z"])
    assert rc == 0, out
    row = [l for l in out.splitlines() if l.startswith("2026-11-28")][0]
    assert row.split("|")[1].strip() == "open+holed", row


def test_a_day_the_journal_starts_inside_is_partial():
    # The journal starts at 21:38 on 27/11 (the container was recreated then).
    lines = [
        _ttft("2026-11-27T%02d:%02d:00.000000000Z" % (h, m))
        for h in range(21, 24)
        for m in (38, 48, 58)
    ]
    path = _log(lines)
    rc, out, _ = _run(["--log", path, "--now", "2026-11-29T00:00:00Z"])
    assert rc == 0, out
    row = [l for l in out.splitlines() if l.startswith("2026-11-27")][0]
    assert row.split("|")[1].strip() == "partial", row


def test_a_whole_day_is_closed_and_its_ratio_is_comparable():
    lines = [
        _ttft("2026-11-27T%02d:%02d:00.000000000Z" % (h, m))
        for h in range(24)
        for m in (0, 10, 20, 30, 40, 50)
    ]
    # The corpus carries a later day: the journal was still writing after
    # midnight, so the day's tail was read.
    lines.append(_ttft("2026-11-28T00:05:00.000000000Z"))
    path = _log(lines)
    rc, out, _ = _run(["--log", path, "--now", "2026-11-29T00:00:00Z"])
    assert rc == 0, out
    row = [l for l in out.splitlines() if l.startswith("2026-11-27")][0]
    assert row.split("|")[1].strip() == "closed", row


def test_the_last_day_of_a_corpus_is_never_closed_at_its_end():
    lines = [
        _ttft("2026-11-27T%02d:%02d:00.000000000Z" % (h, m))
        for h in range(24)
        for m in (0, 10, 20, 30, 40, 50)
    ]
    path = _log(lines)
    rc, out, _ = _run(["--log", path, "--now", "2026-11-29T00:00:00Z"])
    assert rc == 0, out
    row = [l for l in out.splitlines() if l.startswith("2026-11-27")][0]
    assert row.split("|")[1].strip() == "partial", row


def test_a_day_cut_by_a_recreate_is_holed_and_the_gap_is_named():
    # The measured 28/11 hole: 05:18:39Z -> 10:24:47Z, 5 h 06.
    lines = [_ttft("2026-11-28T05:18:39.206000000Z"), _ttft("2026-11-28T10:24:47.888000000Z")]
    path = _log(lines)
    rc, out, _ = _run(["--log", path, "--now", "2026-11-29T00:00:00Z"])
    assert rc == 0, out
    row = [l for l in out.splitlines() if l.startswith("2026-11-28")][0]
    # The corpus is short of the day's edges AND cut inside: both facts are kept.
    assert row.split("|")[1].strip() == "partial+holed", row
    rc, out, _ = _run(["--log", path, "--now", "2026-11-29T00:00:00Z", "--json"])
    doc = json.loads(out)
    day = [d for d in doc["days"] if d["day"] == "2026-11-28"][0]
    assert day["max_gap_from"].startswith("2026-11-28T05:18:39"), day
    assert day["max_gap_to"].startswith("2026-11-28T10:24:47"), day
    assert day["comparable"] is False, day
    assert day["holed"] is True, day


def test_a_day_covered_whole_but_cut_inside_reads_holed():
    lines = [_ttft("2026-11-28T00:00:10.000000000Z"), _ttft("2026-11-28T05:18:39.206000000Z"),
             _ttft("2026-11-28T10:24:47.888000000Z"), _ttft("2026-11-28T23:59:40.000000000Z"),
             _ttft("2026-11-29T00:05:00.000000000Z")]
    path = _log(lines)
    rc, out, _ = _run(["--log", path, "--now", "2026-11-29T00:00:00Z"])
    assert rc == 0, out
    row = [l for l in out.splitlines() if l.startswith("2026-11-28")][0]
    assert row.split("|")[1].strip() == "holed", row


def test_the_hole_threshold_is_a_flag():
    lines = [_ttft("2026-11-28T05:18:39.206000000Z"), _ttft("2026-11-28T10:24:47.888000000Z")]
    path = _log(lines)
    rc, out, _ = _run(["--log", path, "--now", "2026-11-29T00:00:00Z", "--gap-minutes", "600"])
    assert rc == 0, out
    row = [l for l in out.splitlines() if l.startswith("2026-11-28")][0]
    assert row.split("|")[1].strip() != "holed", row


# 3b. A hole that crosses midnight: the corpus is read whole, and each day is
# charged the part of the gap it overlaps, cut at midnight.

def test_a_hole_that_spans_midnight_is_charged_to_both_days():
    # 26/11 writes until 21:59:00Z, the journal is gone (a recreate at night),
    # and it comes back at 03:00:00Z on 27/11: 5 h 01 across midnight.
    lines = [
        _ttft("2026-11-26T%02d:%02d:00.000000000Z" % (h, m))
        for h in range(22)
        for m in (0, 10, 20, 30, 40, 50)
    ]
    lines.append(_ttft("2026-11-26T21:59:00.000000000Z"))
    lines += [
        _ttft("2026-11-27T%02d:%02d:00.000000000Z" % (h, m))
        for h in range(3, 24)
        for m in (0, 10, 20, 30, 40, 50)
    ]
    lines.append(_ttft("2026-11-27T23:50:00.000000000Z"))
    lines.append(_ttft("2026-11-28T00:05:00.000000000Z"))
    path = _log(lines)
    rc, out, _ = _run(["--log", path, "--now", "2026-11-29T00:00:00Z", "--json"])
    assert rc == 0, out
    doc = json.loads(out)
    first = [d for d in doc["days"] if d["day"] == "2026-11-26"][0]
    second = [d for d in doc["days"] if d["day"] == "2026-11-27"][0]
    # 26/11 is NOT closed: its tail is cut by a hole that crosses midnight.
    assert first["verdict"] != "closed", first
    assert first["holed"] is True, first
    assert first["comparable"] is False, first
    # The hole is named with BOTH bounds, on each side of the midnight.
    assert first["max_gap_from"] == "2026-11-26T21:59:00+00:00", first
    assert first["max_gap_to"] == "2026-11-27T00:00:00+00:00", first
    assert second["max_gap_from"] == "2026-11-27T00:00:00+00:00", second
    assert second["max_gap_to"] == "2026-11-27T03:00:00+00:00", second
    assert second["holed"] is True, second
    # 26/11's end is NOT certified (the gap leaving it is 5 h 01), while 27/11's
    # IS (the next line is 15 min later: the journal was there, merely idle).
    assert first["end_covered"] is False, first
    assert second["end_covered"] is True, second
    assert first["gap_leaving_minutes"] == 301.0, first
    assert second["gap_leaving_minutes"] == 15.0, second


def test_a_day_whose_next_line_is_far_is_not_covered_at_its_end():
    # A later day existing is NOT enough: the day is cut when the gap LEAVING
    # it is over the threshold (here 28/11 has no line at all).
    lines = [
        _ttft("2026-11-26T%02d:%02d:00.000000000Z" % (h, m))
        for h in range(24)
        for m in (0, 10, 20, 30, 40, 50)
    ]
    lines.append(_ttft("2026-11-29T00:05:00.000000000Z"))
    path = _log(lines)
    rc, out, _ = _run(["--log", path, "--now", "2026-11-30T00:00:00Z", "--json"])
    assert rc == 0, out
    doc = json.loads(out)
    day = [d for d in doc["days"] if d["day"] == "2026-11-26"][0]
    assert day["start_covered"] is True, day
    assert day["end_covered"] is False, day
    assert day["verdict"] == "partial", day


# 3c. The three surviving mutants of the review.

def test_an_out_of_order_dump_is_sorted_before_the_gaps_are_read():
    # Two lives of a container, dumped out of order: the real gap is
    # 10:30 -> 16:00 (5 h 30), the file order would read 10:00 -> 16:00.
    lines = [
        _ttft("2026-11-28T10:00:00.000000000Z"),
        _ttft("2026-11-28T16:00:00.000000000Z"),
        _ttft("2026-11-28T10:30:00.000000000Z"),
    ]
    path = _log(lines)
    rc, out, _ = _run(["--log", path, "--now", "2026-11-29T00:00:00Z", "--json"])
    assert rc == 0, out
    doc = json.loads(out)
    day = [d for d in doc["days"] if d["day"] == "2026-11-28"][0]
    assert day["max_gap_from"] == "2026-11-28T10:30:00+00:00", day
    assert day["max_gap_to"] == "2026-11-28T16:00:00+00:00", day
    assert day["max_gap_minutes"] == 330.0, day


def test_a_429_with_another_body_size_is_counted_apart():
    # A 429 whose body is not 96 bytes is not the wall shape: it is counted
    # apart, never folded into the wall count.
    line = (
        "2026-11-28T16:02:29.000000000Z [claudish] [relay] upstream-nonok "
        "status=429 route=/v1/messages bytes_in=117 bytes_out=412"
    )
    path = _log([line, _ttft("2026-11-28T16:02:30.000000000Z")])
    rc, out, _ = _run(["--log", path, "--now", "2026-11-29T00:00:00Z"])
    assert rc == 0, out
    row = [l for l in out.splitlines() if l.startswith("2026-11-28")][0]
    cells = [c.strip() for c in row.split("|")]
    assert cells[6] == "1", row
    assert cells[7] == "0", row
    assert cells[8] == "1", row


def test_a_day_whose_first_line_is_six_minutes_late_is_partial():
    # The start slack is 5 min: a journal that starts at 00:06 has lost the
    # first six minutes of the day, and the day is not comparable.
    lines = [
        _ttft("2026-11-27T%02d:%02d:00.000000000Z" % (h, m))
        for h in range(24)
        for m in (6, 16, 26, 36, 46, 56)
    ]
    lines.append(_ttft("2026-11-28T00:05:00.000000000Z"))
    path = _log(lines)
    rc, out, _ = _run(["--log", path, "--now", "2026-11-29T00:00:00Z"])
    assert rc == 0, out
    row = [l for l in out.splitlines() if l.startswith("2026-11-27")][0]
    assert row.split("|")[1].strip() == "partial", row


# 4. The ratio is not a failure rate.

def test_the_ratio_can_exceed_a_hundred_and_is_labelled_not_a_failure_rate():
    # 10 refusals, 5 requests that reached a first event.
    lines = [NONOK_429_96.replace("2026-11-27T22:38:45.178012601Z", "2026-11-27T22:%02d:45.178012601Z" % (30 + i))
             for i in range(10)]
    lines += [_ttft("2026-11-27T22:00:0%d.000000000Z" % i) for i in range(5)]
    path = _log(lines)
    rc, out, _ = _run(["--log", path, "--now", "2026-11-29T00:00:00Z"])
    assert rc == 0, out
    assert "not a failure rate" in out, out
    row = [l for l in out.splitlines() if l.startswith("2026-11-27")][0]
    cells = [c.strip() for c in row.split("|")]
    assert cells[9] == "200.00", row


# 5. The AUTONOMOUS transitions are not counted here.

def test_the_autonomous_transitions_are_not_counted_and_the_word_never_appears():
    path = _log([AUTONOMOUS, FALLBACK_SUFFIX, _ttft("2026-11-28T00:30:00.000000000Z")])
    rc, out, _ = _run(["--log", path, "--now", "2026-11-29T00:00:00Z"])
    assert rc == 0, out
    assert "AUTONOMOUS" not in out, out
    rc, out, _ = _run(["--log", path, "--now", "2026-11-29T00:00:00Z", "--json"])
    doc = json.loads(out)
    day = [d for d in doc["days"] if d["day"] == "2026-11-28"][0]
    assert day["refusals"] == 0, day
    assert day["ttft"] == 1, day


# 6. An unparsed refusal line is counted, not dropped.

def test_an_unparsed_refusal_line_is_counted_on_the_control_line():
    broken = "2026-11-27T22:38:45.178012601Z [claudish] [relay] upstream-nonok status=429 route=/v1/messages"
    path = _log([broken, NONOK_429_96])
    rc, out, _ = _run(["--log", path, "--now", "2026-11-29T00:00:00Z"])
    assert rc == 0, out
    head = out.splitlines()[0]
    assert "looks=2" in head and "parsed=1" in head and "unparsed=1" in head, head


# 7. The exit contract.

def test_exit_contract():
    path = _log([NONOK_429_96])
    assert _run(["--log", path + ".absent"])[0] == 1
    assert _run(["--log", path, "--since", "2026-11-27T00"])[0] == 2
    assert _run(["--log", path, "--since", "not-a-day"])[0] == 2
    assert _run(["--log", path, "--now", "not-an-instant"])[0] == 2
    assert _run(["--log", path, "--gap-minutes", "0"])[0] == 2
    assert _run(["--log", path, "--now", "2026-11-29T00:00:00Z"])[0] == 0


def test_the_since_and_until_filters_bound_the_days():
    lines = [_ttft("2026-11-26T12:00:00.000000000Z"), _ttft("2026-11-27T12:00:00.000000000Z"),
             _ttft("2026-11-28T12:00:00.000000000Z")]
    path = _log(lines)
    rc, out, _ = _run(["--log", path, "--since", "2026-11-27", "--until", "2026-11-27",
                       "--now", "2026-11-29T00:00:00Z"])
    assert rc == 0, out
    days = [l[:10] for l in out.splitlines() if l.startswith("2026-11-")]
    assert days == ["2026-11-27"], out


if __name__ == "__main__":
    failures = 0
    for name, fn in sorted(globals().items()):
        if name.startswith("test_") and callable(fn):
            try:
                fn()
                print("ok   %s" % name)
            except AssertionError as e:
                failures += 1
                print("FAIL %s: %s" % (name, e))
    print("\n%d failure(s)" % failures)
    raise SystemExit(1 if failures else 0)
