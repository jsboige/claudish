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
     days, and the day before it is not `closed` unless its last line
     already sits within the slack of midnight;
   - the end of a day is covered when its last line is within the slack of
     midnight OR the gap leaving the day is under the hole threshold (the
     journal was there, merely idle). A later day existing is NOT enough.
4. the ratio is refusals per 100 requests that reached a first event, so it can
   exceed 100: a refused request writes NO `[ttft]` line;
5. the AUTONOMOUS transitions are NOT counted here (that table is
   `relay-episodes.py`, PR #1255) and the word never appears in the output;
6. an unparsed refusal line is counted on the control line, never dropped;
7. the exit contract: 0 table, 1 input unreadable, 2 bad argument;
8. a day with NO line at all, between two days of the corpus, is `absent`:
   it gets a row of its own, it carries no ratio, and the whole day is named
   as the hole (1440 min, with both bounds). A day outside the corpus extent
   gets no row at all. `absent` keys on the LINE, never on the `[ttft]`: a day
   whose every request was refused has lines and no `[ttft]`, and it is the
   worst day of the series, not a day without a journal;
9. the input is read as bytes, whatever the interpreter's own stdin encoding:
   a BOM (Windows PowerShell 5.1 writes one on a console in code page 65001)
   never costs a line its place, at the head of the stream or at the head of
   a later part of an assembled corpus: the strip is per line;
10. a `[ttft]` line that ends `sync` (#1566) is a `stream:false` answer buffered
    by the seat's OWN pipeline - a local serving, never a relay: it stays in
    the `[ttft]` column (the ratio's definition does not move) and is counted
    apart as `ttft_sync`; a `sync` that is not the trailing flag is a name.

Run standalone:   python scripts/tests/test_sidecar_refusal_series.py
Or under pytest:  pytest scripts/tests/test_sidecar_refusal_series.py
"""

import contextlib
import importlib.util
import io
import json
import os
import sys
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


def _whole_day(day):
    """One line every ten minutes of a UTC day."""
    return [
        _ttft("%sT%02d:%02d:00.000000000Z" % (day, h, m))
        for h in range(24)
        for m in (0, 10, 20, 30, 40, 50)
    ]


def _refusal_day(day):
    """One refusal line every ten minutes of a UTC day, and no `[ttft]` line:
    the journal is there, and every request it saw was refused."""
    return [
        "%sT%02d:%02d:45.178012601Z [claudish] [relay] upstream-nonok "
        "status=429 route=/v1/messages bytes_in=378977 bytes_out=96" % (day, h, m)
        for h in range(24)
        for m in (0, 10, 20, 30, 40, 50)
    ]


def _wall_corpus():
    """Three days of extent; the middle one holds refusals only."""
    lines = (
        _whole_day("2026-11-26")
        + _refusal_day("2026-11-27")
        + _whole_day("2026-11-28")
    )
    lines.append(_ttft("2026-11-29T00:05:00.000000000Z"))
    return _log(lines)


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


# 3d. A day with no line at all is named `absent`.

def test_a_day_with_no_line_at_all_is_printed_absent_and_without_a_ratio():
    # The corpus writes on the 26/11 and on the 28/11: the 27/11 says nothing,
    # and the table must say so instead of jumping from one row to the other.
    lines = _whole_day("2026-11-26") + _whole_day("2026-11-28")
    lines.append(_ttft("2026-11-29T00:05:00.000000000Z"))
    path = _log(lines)
    rc, out, _ = _run(["--log", path, "--now", "2026-11-30T00:00:00Z"])
    assert rc == 0, out
    days = [l[:10] for l in out.splitlines() if l.startswith("2026-11-")]
    assert days == ["2026-11-26", "2026-11-27", "2026-11-28", "2026-11-29"], out
    row = [l for l in out.splitlines() if l.startswith("2026-11-27")][0]
    cells = [c.strip() for c in row.split("|")]
    # day | verdict | first | last | lines | [ttft] | refusals | 429/96 | other
    #      | ratio | [Request] | max gap min
    assert cells[1] == "absent", row
    assert cells[2] == "-", row
    assert cells[3] == "-", row
    assert cells[4] == "0", row
    assert cells[5] == "0", row
    assert cells[9] == "n/a", row
    # the whole day IS the hole
    assert cells[11] == "1440", row
    # the 26/11 ends at 23:50, outside the slack of midnight, and the gap
    # leaving it is the absent day: its tail is cut, it reads `partial`
    before = [l for l in out.splitlines() if l.startswith("2026-11-26")][0]
    assert before.split("|")[1].strip() == "partial", before
    head = out.splitlines()[0]
    assert "days=4" in head and "absent=1" in head, head


def test_an_absent_day_carries_no_measurement_and_names_the_whole_day_as_a_hole():
    lines = _whole_day("2026-11-26") + _whole_day("2026-11-28")
    lines.append(_ttft("2026-11-29T00:05:00.000000000Z"))
    path = _log(lines)
    rc, out, _ = _run(["--log", path, "--now", "2026-11-30T00:00:00Z", "--json"])
    assert rc == 0, out
    doc = json.loads(out)
    day = [d for d in doc["days"] if d["day"] == "2026-11-27"][0]
    assert day["absent"] is True, day
    assert day["verdict"] == "absent", day
    assert day["comparable"] is False, day
    assert day["lines"] == 0, day
    assert day["ttft"] == 0, day
    assert day["refusals"] == 0, day
    assert day["per_100_ttft"] is None, day
    assert day["first"] is None and day["last"] is None, day
    # the hole is named with BOTH bounds, and it is the whole day
    assert day["max_gap_minutes"] == 1440.0, day
    assert day["max_gap_from"] == "2026-11-27T00:00:00+00:00", day
    assert day["max_gap_to"] == "2026-11-28T00:00:00+00:00", day
    # the neighbours are not absent: they carry their own piece of the hole
    before = [d for d in doc["days"] if d["day"] == "2026-11-26"][0]
    after = [d for d in doc["days"] if d["day"] == "2026-11-28"][0]
    assert before["absent"] is False, before
    assert after["absent"] is False, after
    assert before["gap_leaving_minutes"] == 1450.0, before


def test_two_absent_days_in_a_row_are_named_one_by_one():
    lines = _whole_day("2026-11-26") + _whole_day("2026-11-29")
    path = _log(lines)
    rc, out, _ = _run(["--log", path, "--now", "2026-11-30T00:00:00Z", "--json"])
    assert rc == 0, out
    doc = json.loads(out)
    days = {d["day"]: d for d in doc["days"]}
    assert "2026-11-27" in days and "2026-11-28" in days, doc["days"]
    assert days["2026-11-27"]["absent"] is True, days["2026-11-27"]
    assert days["2026-11-28"]["absent"] is True, days["2026-11-28"]
    assert days["2026-11-27"]["max_gap_minutes"] == 1440.0, days["2026-11-27"]
    assert days["2026-11-28"]["max_gap_minutes"] == 1440.0, days["2026-11-28"]
    assert days["2026-11-26"]["verdict"] != "closed", days["2026-11-26"]
    assert days["2026-11-29"]["verdict"] != "closed", days["2026-11-29"]


def test_the_day_before_an_absent_day_keeps_the_ordinary_end_rule():
    # An absent day does not cut its neighbour by itself. The end of a day is
    # covered when its last line sits within the slack of midnight: the 26/11
    # is then `closed` with a line at 23:57, exactly as it would be with a
    # line at 00:00 the next day. The hole belongs to the absent day alone.
    lines = _whole_day("2026-11-26") + _whole_day("2026-11-28")
    lines.append(_ttft("2026-11-29T00:05:00.000000000Z"))
    # out of order on purpose: the gaps are read over the sorted corpus
    lines.append(_ttft("2026-11-26T23:57:00.000000000Z"))
    path = _log(lines)
    rc, out, _ = _run(["--log", path, "--now", "2026-11-30T00:00:00Z", "--json"])
    assert rc == 0, out
    days = {d["day"]: d for d in json.loads(out)["days"]}
    assert days["2026-11-27"]["verdict"] == "absent", days["2026-11-27"]
    before = days["2026-11-26"]
    assert before["verdict"] == "closed", before
    assert before["comparable"] is True, before
    assert before["last"] == "2026-11-26T23:57:00+00:00", before
    # 23:57 -> 00:00 two days later
    assert before["gap_leaving_minutes"] == 1443.0, before
    # the piece of the hole charged to the 26/11 is the 3 min to midnight,
    # under the 10 min between its own lines
    assert before["max_gap_minutes"] == 10.0, before
    # the day after the absent one starts at midnight: it loses nothing
    after = days["2026-11-28"]
    assert after["verdict"] == "closed", after
    assert after["first"] == "2026-11-28T00:00:00+00:00", after
    assert after["max_gap_minutes"] == 10.0, after


def test_a_day_whose_every_request_was_refused_is_not_absent():
    # A refused request writes no `[ttft]` line (rule 3), so a day on which
    # every request was refused has lines and zero `[ttft]`. That is the worst
    # day this series exists to show: it IS measured, and `absent` would hide
    # its 144 refusals behind the word that means "no journal". The
    # discriminator of `absent` is the LINE, never the `[ttft]`.
    path = _wall_corpus()
    rc, out, _ = _run(["--log", path, "--now", "2026-11-30T00:00:00Z"])
    assert rc == 0, out
    row = [l for l in out.splitlines() if l.startswith("2026-11-27")][0]
    cells = [c.strip() for c in row.split("|")]
    # day | verdict | first | last | lines | [ttft] | refusals | 429/96 | other
    #      | ratio | [Request] | max gap min
    assert cells[1] != "absent", row
    assert cells[4] == "144", row
    assert cells[5] == "0", row
    assert cells[6] == "144", row
    assert cells[7] == "144", row
    # no denominator: the ratio is not a number, and it is not 0.00 either
    assert cells[9] == "n/a", row
    rc, out, _ = _run(["--log", path, "--now", "2026-11-30T00:00:00Z", "--json"])
    assert rc == 0, out
    day = [d for d in json.loads(out)["days"] if d["day"] == "2026-11-27"][0]
    assert day["verdict"] != "absent", day
    assert day["absent"] is False, day
    assert day["lines"] == 144, day
    assert day["ttft"] == 0, day
    assert day["refusals"] == 144, day
    assert day["refusal_429_96"] == 144, day
    assert day["other_refusals"] == 0, day
    assert day["per_100_ttft"] is None, day


def test_the_control_line_does_not_count_a_day_of_refusals_only_as_absent():
    # `absent=` counts the days with NO line at all, not the days without a
    # `[ttft]` line. Same corpus twice: the middle day empty reads absent=1,
    # the middle day holding 144 refusals reads absent=0.
    rc, out, _ = _run(["--log", _wall_corpus(), "--now", "2026-11-30T00:00:00Z"])
    assert rc == 0, out
    head = out.splitlines()[0]
    assert "days=4" in head and "absent=0" in head, head
    # positive control: the same extent, the middle day really empty
    lines = _whole_day("2026-11-26") + _whole_day("2026-11-28")
    lines.append(_ttft("2026-11-29T00:05:00.000000000Z"))
    rc, out, _ = _run(["--log", _log(lines), "--now", "2026-11-30T00:00:00Z"])
    assert rc == 0, out
    head = out.splitlines()[0]
    assert "days=4" in head and "absent=1" in head, head


def test_the_days_outside_the_corpus_extent_get_no_row():
    # Nothing says the journal was meant to be there before the first line or
    # after the last one: those days get no row, absent or not.
    path = _log(_whole_day("2026-11-27"))
    rc, out, _ = _run(["--log", path, "--now", "2026-11-30T00:00:00Z"])
    assert rc == 0, out
    days = [l[:10] for l in out.splitlines() if l.startswith("2026-11-")]
    assert days == ["2026-11-27"], out
    rc, out, _ = _run(["--log", path, "--since", "2026-11-20",
                       "--now", "2026-11-30T00:00:00Z"])
    days = [l[:10] for l in out.splitlines() if l.startswith("2026-11-")]
    assert days == ["2026-11-27"], out


def test_a_filter_that_lands_on_an_absent_day_answers_absent():
    lines = _whole_day("2026-11-26") + _whole_day("2026-11-28")
    path = _log(lines)
    rc, out, _ = _run(["--log", path, "--since", "2026-11-27", "--until", "2026-11-27",
                       "--now", "2026-11-30T00:00:00Z"])
    assert rc == 0, out
    rows = [l for l in out.splitlines() if l.startswith("2026-11-27")]
    assert len(rows) == 1, out
    assert rows[0].split("|")[1].strip() == "absent", rows[0]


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


# 9. The input's bytes never decide the count.

def test_a_dump_that_starts_with_a_byte_order_mark_keeps_its_first_line():
    # Windows PowerShell 5.1 encodes a native pipe with the console's output
    # encoding, and on a console in code page 65001 that encoding writes a
    # BOM first. The first line's timestamp was then preceded by three bytes
    # the `^` anchor refused, and that line was lost from the count
    # (measured on this seat's journal: 9400 read, 9399 counted, the table
    # of the 28/11 differing by exactly one line).
    path = _log(_whole_day("2026-11-28"))
    with open(path, "rb") as fh:
        raw = fh.read()
    bom = path + ".bom"
    with open(bom, "wb") as fh:
        fh.write(b"\xef\xbb\xbf" + raw)
    rc, out, _ = _run(["--log", bom, "--now", "2026-11-30T00:00:00Z"])
    assert rc == 0, out
    row = [l for l in out.splitlines() if l.startswith("2026-11-28")][0]
    cells = [c.strip() for c in row.split("|")]
    # the first line of this corpus is a `[ttft]` one: losing it takes one
    # off the denominator, and the first line off the clock
    assert cells[2] == "00:00:00", row
    assert cells[4] == "144", row
    assert cells[5] == "144", row


def test_a_dump_piped_with_a_byte_order_mark_keeps_its_first_line():
    # The pipe itself, the shape PowerShell 5.1 hands over: a BOM, then the
    # non-ASCII characters already turned into `?`. stdin is read as bytes,
    # whatever the interpreter's own stdin encoding is (cp1252 here, as on a
    # console of this fleet): under that encoding the BOM reads `ï»¿`, three
    # characters the anchor refuses just the same.
    data = (
        b"\xef\xbb\xbf"
        b"2026-11-28T00:00:00.000000000Z   [ttft] anthropic model=x reqN=1 headers=10ms\n"
        b"2026-11-28T00:00:01.000000000Z [claudish] [relay] upstream-nonok "
        b"status=429 route=/v1/messages bytes_in=378977 bytes_out=96\n"
        b"2026-11-28T00:00:02.000000000Z [Relay] upstream DOWN after 2 failure(s) ? AUTONOMOUS\n"
    )
    stdin = sys.stdin
    sys.stdin = io.TextIOWrapper(io.BytesIO(data), encoding="cp1252")
    try:
        rc, out, _ = _run(["--now", "2026-11-30T00:00:00Z"])
    finally:
        sys.stdin = stdin
    assert rc == 0, out
    assert "input=(stdin)" in out.splitlines()[0], out
    row = [l for l in out.splitlines() if l.startswith("2026-11-28")][0]
    cells = [c.strip() for c in row.split("|")]
    assert cells[4] == "3", row
    assert cells[5] == "1", row
    assert cells[6] == "1", row
    # the first line is the only `[ttft]`: without it the ratio reads n/a
    assert cells[9] == "100.00", row


def test_a_bom_at_the_head_of_a_later_part_keeps_that_part_s_first_line():
    # A corpus can be an assembly of several captures. One written by Windows
    # PowerShell 5.1 on a code page 65001 console carries its BOM at the head
    # of its OWN first line, and every part but the first is not the head of
    # the stream. The strip is per line, so the part keeps its first line; a
    # strip on the stream's first line only would drop it from the count.
    part2_first = "2026-11-29T00:00:00.000000000Z"
    lines = _whole_day("2026-11-28") + [
        _ttft(part2_first),
        NONOK_429_96.replace("2026-11-27T22:38:45", "2026-11-29T00:10:00"),
    ]
    plain = _log(lines)
    with open(plain, "rb") as fh:
        raw = fh.read()
    head, sep, tail = raw.partition(part2_first.encode("ascii"))
    assert sep, "the second part's first line is not in the corpus"
    bom = plain + ".part-bom"
    with open(bom, "wb") as fh:
        fh.write(head + b"\xef\xbb\xbf" + sep + tail)
    rows = {}
    for name, path in (("plain", plain), ("bom", bom)):
        rc, out, _ = _run(["--log", path, "--now", "2026-11-30T00:00:00Z"])
        assert rc == 0, out
        rows[name] = [l for l in out.splitlines() if l.startswith("2026-11-29")][0]
    # lines | [ttft] | refusals: the part's `[ttft]` line is its first line
    for row in rows.values():
        cells = [c.strip() for c in row.split("|")]
        assert cells[4] == "2", row
        assert cells[5] == "1", row
        assert cells[6] == "1", row
    assert rows["plain"] == rows["bom"], rows


def test_the_since_and_until_filters_bound_the_days():
    lines = [_ttft("2026-11-26T12:00:00.000000000Z"), _ttft("2026-11-27T12:00:00.000000000Z"),
             _ttft("2026-11-28T12:00:00.000000000Z")]
    path = _log(lines)
    rc, out, _ = _run(["--log", path, "--since", "2026-11-27", "--until", "2026-11-27",
                       "--now", "2026-11-29T00:00:00Z"])
    assert rc == 0, out
    days = [l[:10] for l in out.splitlines() if l.startswith("2026-11-")]
    assert days == ["2026-11-27"], out


# 10. A `[ttft]` line flagged `sync` is a local buffered answer, not a relay (#1566).

# The producer-built shape (packages/cli/__fixtures__/traffic-format/
# ttft-lines.txt pins it in the emitting repo): the flag is the LAST token.
TTFT_SYNC = (
    "2026-11-27T22:38:44.900000000Z   [ttft] anthropic model=claude-sonnet-5-5 "
    "reqN=36 headers=1692ms firstEvent=12ms total=1704ms sync"
)


def test_a_ttft_line_flagged_sync_stays_in_the_denominator_and_is_counted_apart():
    # Three [ttft] lines, one of them flagged: the [ttft] column keeps all
    # three (the ratio's definition does not move with the flag), and
    # `ttft_sync` names the one that never was a relay.
    lines = [
        NONOK_429_96,
        _ttft("2026-11-27T22:38:44.100000000Z"),
        _ttft("2026-11-27T22:38:44.200000000Z"),
        TTFT_SYNC,
    ]
    path = _log(lines)
    rc, out, _ = _run(["--log", path, "--now", "2026-11-29T00:00:00Z"])
    assert rc == 0, out
    row = [l for l in out.splitlines() if l.startswith("2026-11-27")][0]
    cells = [c.strip() for c in row.split("|")]
    # day | verdict | first | last | lines | [ttft] | refusals | 429/96 | other
    #      | ratio | [Request] | max gap min
    assert cells[5] == "3", row
    assert "1 [ttft] line(s) end `sync`" in out, out
    assert "never a relay" in out, out
    rc, out, _ = _run(["--log", path, "--now", "2026-11-29T00:00:00Z", "--json"])
    assert rc == 0, out
    doc = json.loads(out)
    day = [d for d in doc["days"] if d["day"] == "2026-11-27"][0]
    assert day["ttft"] == 3, day
    assert day["ttft_sync"] == 1, day


def test_a_sync_that_is_not_the_trailing_flag_is_a_name_and_prints_no_note():
    # `sync` inside a model id is a name, not the flag: the match is anchored
    # on the end of the line. An unflagged line is a forward or a locally
    # streamed serving, and a corpus without a flagged line reads exactly as
    # it did before the flag existed -- no note.
    named = (
        "2026-11-27T22:38:44.900000000Z   [ttft] anthropic model=sync-1.5-27b "
        "reqN=36 headers=1692ms firstEvent=12ms total=1704ms"
    )
    path = _log([named, _ttft("2026-11-27T22:38:44.100000000Z")])
    rc, out, _ = _run(["--log", path, "--now", "2026-11-29T00:00:00Z", "--json"])
    assert rc == 0, out
    doc = json.loads(out)
    day = [d for d in doc["days"] if d["day"] == "2026-11-27"][0]
    assert day["ttft"] == 2, day
    assert day["ttft_sync"] == 0, day
    rc, out, _ = _run(["--log", path, "--now", "2026-11-29T00:00:00Z"])
    assert rc == 0, out
    assert "end `sync`" not in out, out


def test_an_absent_day_carries_the_sync_count_as_a_zero():
    # The absent row is built apart from the others: it must carry the key
    # like any row, or the table would stop on a corpus that has an absent
    # day. `absent` keys on the LINE (rule 4), so the fixture is a day with
    # NO line at all between two days that have one -- not a refusals-only day.
    path = _log([
        _ttft("2026-11-26T12:00:00.000000000Z"),
        _ttft("2026-11-28T12:00:00.000000000Z"),
    ])
    rc, out, _ = _run(["--log", path, "--now", "2026-11-30T00:00:00Z", "--json"])
    assert rc == 0, out
    doc = json.loads(out)
    absent = [d for d in doc["days"] if d["day"] == "2026-11-27"][0]
    assert absent["absent"] is True, absent
    assert absent["lines"] == 0, absent
    assert absent["ttft_sync"] == 0, absent
    rc, out, _ = _run(["--log", path, "--now", "2026-11-30T00:00:00Z"])
    assert rc == 0, out
    assert "end `sync`" not in out, out


if __name__ == "__main__":
    failures = 0
    for name, fn in sorted(globals().items()):
        if name.startswith("test_") and callable(fn):
            try:
                fn()
                print("ok   %s" % name)
            except Exception as e:  # a pin that ERRORS is a red pin, not a crash
                failures += 1
                print("FAIL %s: %s: %s" % (name, type(e).__name__, e))
    print("\n%d failure(s)" % failures)
    raise SystemExit(1 if failures else 0)
