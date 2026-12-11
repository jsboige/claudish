#!/usr/bin/env python3
"""Pins: `backcensus.py --hourly` dates a stretch where a backend stops serving (#1644).

A `--leak-policy` lot that answers « Aucune capture native dans la fenêtre » is an
honest refusal without a date, and the day census sums the day. Pinned here on a
scratch corpus of NAMES (no body is ever written; the script opens none):

  1. the day output does not change: without `--hourly` the table is the one the
     script printed before the option existed, and it is the head of the
     `--hourly` output;
  2. `--hourly` buckets by the hour in the name and prints every hour of the day,
     an hour without response as a zero row;
  3. each tag's first and last response of the day are read from the names, in
     either scan order;
  4. a name whose stamp is not the full form is counted in a declared
     `unparsed-stamp` cell, and the hourly rows sum to the day census;
  5. a name whose stamp HAS the full form but an impossible hour/minute/second
     (T24, minute 60, second 60) is declared the same way: the day census counts
     it, so the hourly rows must count it too;
  6. a response closed at 00:xx lands in row `00` and is its tag's FIRST;
  7. another day's files and `req-*` files stay out of the table; a day without
     response says so instead of printing rows.

The cells are read BY TAG NAME, never by column position, and the day census is
read as a mapping: an ORDER must never be what a pin depends on. The 11/12 CI run
showed the hourly columns follow the directory walk — the same corpus printed
`openai` before `BILLED(anthropic)` there and the reverse here — so a pin on the
order would have been a coin toss. The script now sorts the hourly columns
(count descending, then name); the pin asserts that RULE, computed from the day
census the script prints, not a literal order.

Run: python scripts/tests/test_backcensus.py
"""

import os
import re
import shutil
import subprocess
import sys
import tempfile

_HERE = os.path.dirname(os.path.abspath(__file__))
_SCRIPT = os.path.join(_HERE, "..", "backcensus.py")

DAY = "2026-12-10"
OTHER = "2026-12-09"
NATIVE = "BILLED(anthropic)"   # the day census's own label for a `native-claude…` name

# Chronological when the directory is walked in name order. The sixth name carries
# a stamp that is not <YYYY-MM-DD>THH-MM-SS-mmmZ: the day census counts it, the
# hour cannot. The last two are not responses of the day at all.
FILES = (
    f"resp-1-r0001-{DAY}T06-59-59-000Z-native-claude-opus-5-5.sse",
    f"resp-1-r0002-{DAY}T07-14-03-500Z-native-claude-sonnet-5-5.sse",
    f"resp-1-r0003-{DAY}T07-15-00-000Z-responses-gpt-6-1.sse",
    f"resp-1-r0004-{DAY}T08-05-10-000Z-openai-gpt-6-1.sse",
    f"resp-1-r0005-{DAY}T08-06-10-000Z-openai-gpt-6-1.sse",
    f"resp-1-r0006-{DAY}T1814-59-999Z-anthropic-claude-opus-5-5.sse",
    f"resp-1-r0007-{OTHER}T23-59-59-000Z-native-claude-opus-5-5.sse",
    f"req-1-0001-{DAY}T07-00-00-000Z-direct.json",
    "resp-not-a-capture.sse",
)
# The same responses, the two native ones under the other counter: in name order
# the later response is now walked first.
FILES_REVERSED = (
    f"resp-1-r0001-{DAY}T07-14-03-500Z-native-claude-sonnet-5-5.sse",
    f"resp-1-r0002-{DAY}T06-59-59-000Z-native-claude-opus-5-5.sse",
) + FILES[2:]

DAY_TABLE = [(NATIVE, 2), ("openai", 2), ("responses", 1), ("anthropic", 1)]

_TMP = []   # corpora created by the running test, removed when it returns


def _corpus(prefix, names):
    d = tempfile.mkdtemp(prefix=prefix)
    _TMP.append(d)
    for n in names:
        with open(os.path.join(d, n), "w", encoding="utf-8"):
            pass
    return d


def _run(root, *args):
    env = dict(os.environ, CLAUDISH_CAPTURES_ROOT=root, PYTHONIOENCODING="utf-8")
    p = subprocess.run([sys.executable, _SCRIPT, *args], capture_output=True, text=True,
                       encoding="utf-8", errors="replace", env=env)
    return p.returncode, p.stdout, p.stderr


def _rows(out):
    """The hourly table of the first day block.

    Returns (tags in column order, [(hour, {tag: n})]). The cells are a MAPPING
    keyed by tag: the position of a column is not part of the contract.
    """
    lines = out.splitlines()
    i = next(n for n, ln in enumerate(lines) if ln.startswith("    heure |"))
    tags = [c.strip() for c in lines[i].split(" | ")][2:]
    rows = []
    for ln in lines[i + 1:]:
        if " | " not in ln:
            break
        cells = [c.strip() for c in ln.split(" | ")]
        rows.append((cells[0], {t: int(c) for t, c in zip(tags, cells[2:])}))
    return tags, rows


def _by(rows):
    """The hourly rows as {hour: {tag: n}}."""
    return dict(rows)


def _day_counts(out):
    """The day census of the first day block: {tag: n}, order-independent."""
    got = {}
    for ln in out.splitlines()[1:]:
        parts = ln.split()
        # the count is printed with thousands separators (`1,234`)
        if len(parts) < 2 or not parts[1].replace(",", "").isdigit():
            break
        got[parts[0]] = int(parts[1].replace(",", ""))
    return got


def _edges(out):
    """[(tag, first, last)] as the script prints them for the first day block.

    The tag column is padded, so the fields are read by shape, not by position.
    """
    got = []
    for ln in out.splitlines():
        m = re.match(r"\s*(\S+)\s+premiere=(\S+)\s+derniere=(\S+)\s*$", ln)
        if not m:
            continue
        got.append((m.group(1), m.group(2), m.group(3)))
    return got


def test_day_output_unchanged():
    d = _corpus("bc-day-", FILES)
    code, out, err = _run(d, DAY)
    assert code == 0, (code, err)
    lines = out.splitlines()
    assert lines[0] == f"--- {DAY} : 6 resp servies", out
    # the day census is read as a MAPPING: for the ties its line order follows the
    # directory walk, and a pin must not depend on it
    got = {ln.split()[0]: int(ln.split()[1]) for ln in lines[1:]}
    assert got == dict(DAY_TABLE), got
    assert len(got) == len(DAY_TABLE), got
    assert "heure" not in out and "premiere" not in out, out
    assert OTHER not in out, out
    # the hourly run opens with the very same table
    _, hourly, _ = _run(d, "--hourly", DAY)
    assert hourly.startswith(out), (out, hourly)


def test_hourly_rows_and_zero_hours():
    d = _corpus("bc-hourly-", FILES)
    code, out, err = _run(d, "--hourly", DAY)
    assert code == 0, (code, err)
    # the table declares its blind spot: a zero hour can also mean "served by a
    # sidecar in AUTONOMOUS", whose captures never reach the hub corpus
    assert "corpus du hub seul" in out and "AUTONOMOUS" in out, out
    tags, rows = _rows(out)
    assert set(tags) == {NATIVE, "openai", "responses", "anthropic", "unparsed-stamp"}, tags
    # the columns follow a RULE (count descending, then name), computed from the
    # day census the script prints — never from the order of the directory walk
    day = _day_counts(out)
    expected = [t for t, _ in sorted(day.items(), key=lambda kv: (-kv[1], kv[0]))]
    if "unparsed-stamp" in tags:
        expected.append("unparsed-stamp")
    assert tags == expected, (tags, expected, day)
    assert [h for h, _ in rows] == [f"{h:02d}" for h in range(24)] + ["??"], rows
    by = _by(rows)
    assert by["06"][NATIVE] == 1 and sum(by["06"].values()) == 1, by["06"]
    assert by["07"][NATIVE] == 1 and by["07"]["responses"] == 1, by["07"]
    assert by["08"]["openai"] == 2 and sum(by["08"].values()) == 2, by["08"]
    assert by["??"]["unparsed-stamp"] == 1, by["??"]
    quiet = [h for h, cells in rows if h not in ("06", "07", "08", "??")]
    assert len(quiet) == 21 and all(sum(by[h].values()) == 0 for h in quiet), by


def test_first_and_last_per_tag_in_either_scan_order():
    for prefix, names in (("bc-edges-", FILES), ("bc-edges-rev-", FILES_REVERSED)):
        d = _corpus(prefix, names)
        code, out, err = _run(d, "--hourly", DAY)
        assert code == 0, (code, err)
        e = dict((t, (f, l)) for t, f, l in _edges(out))
        assert e[NATIVE] == ("06:59:59", "07:14:03"), (prefix, e)
        assert e["openai"] == ("08:05:10", "08:06:10"), (prefix, e)
        assert e["responses"] == ("07:15:00", "07:15:00"), (prefix, e)
        # counted by the day, no hour to place it in
        assert e["anthropic"] == ("-", "-"), (prefix, e)


def test_unparsed_stamp_declared_and_rows_sum_to_the_day():
    d = _corpus("bc-sum-", FILES)
    _, out, _ = _run(d, "--hourly", DAY)
    tags, rows = _rows(out)
    assert "unparsed-stamp" in tags, tags
    cells = sum(sum(c.values()) for _, c in rows)
    day_total = int(out.splitlines()[0].split(":")[1].split("resp")[0].strip().replace(",", ""))
    assert cells == day_total == 6, (cells, day_total)
    # the declared cell is exactly what the hours cannot place
    declared = sum(c["unparsed-stamp"] for _, c in rows)
    assert declared == 1, declared


def test_out_of_range_stamp_is_declared_and_rows_still_sum_to_the_day():
    """A name whose stamp has the full FORM but an impossible hour/minute/second.

    `T24-00-00-000Z` matches the stamp pattern (the hour is `(\\d{2})`), so the
    name is counted in the day census — it must then be counted somewhere in the
    hourly table too, or the rows stop summing to the day.
    """
    names = (
        f"resp-1-r0001-{DAY}T06-59-59-000Z-native-claude-opus-5-5.sse",
        f"resp-1-r0002-{DAY}T24-00-00-000Z-native-claude-sonnet-5-5.sse",
        f"resp-1-r0003-{DAY}T12-60-00-000Z-openai-gpt-6-1.sse",
        f"resp-1-r0004-{DAY}T12-00-60-000Z-openai-gpt-6-1.sse",
    )
    d = _corpus("bc-range-", names)
    code, out, err = _run(d, "--hourly", DAY)
    assert code == 0, (code, err)
    tags, rows = _rows(out)
    assert set(tags) == {NATIVE, "openai", "unparsed-stamp"}, tags
    cells = sum(sum(c.values()) for _, c in rows)
    day_total = int(out.splitlines()[0].split(":")[1].split("resp")[0].strip().replace(",", ""))
    assert day_total == 4, out
    assert cells == day_total, (cells, day_total)
    # the three impossible stamps are DECLARED, never placed in an hour
    declared = sum(c["unparsed-stamp"] for _, c in rows)
    assert declared == 3, declared
    # and no row beyond 23 holds one of them
    by = _by(rows)
    assert by["06"][NATIVE] == 1 and sum(by["06"].values()) == 1, by["06"]
    assert sum(by["12"].values()) == 0, by["12"]
    assert by["??"]["unparsed-stamp"] == 3, by["??"]
    assert [h for h, _ in rows] == [f"{h:02d}" for h in range(24)] + ["??"], rows


def test_midnight_response_lands_in_hour_00_and_is_the_first():
    """A response closed at 00:xx belongs to row 00 — and is the tag's FIRST.

    Without a midnight fixture, a mutant that files every hour under 01 survives.
    """
    names = (
        f"resp-1-r0001-{DAY}T00-00-01-000Z-native-claude-opus-5-5.sse",
        f"resp-1-r0002-{DAY}T00-30-00-000Z-native-claude-sonnet-5-5.sse",
        f"resp-1-r0003-{DAY}T07-15-00-000Z-responses-gpt-6-1.sse",
    )
    d = _corpus("bc-midnight-", names)
    code, out, err = _run(d, "--hourly", DAY)
    assert code == 0, (code, err)
    _, rows = _rows(out)
    by = _by(rows)
    assert by["00"][NATIVE] == 2 and sum(by["00"].values()) == 2, by["00"]
    assert by["07"]["responses"] == 1 and sum(by["07"].values()) == 1, by["07"]
    e = dict((t, (f, l)) for t, f, l in _edges(out))
    assert e[NATIVE] == ("00:00:01", "00:30:00"), e


def test_other_day_req_and_empty_day():
    d = _corpus("bc-other-", FILES)
    code, out, err = _run(d, "--hourly", DAY, "2026-12-11")
    assert code == 0, (code, err)
    blocks = out.split("--- ")
    assert len(blocks) == 3, out
    assert blocks[1].startswith(f"{DAY} : 6 resp servies"), blocks[1]
    # a day without response says so: no tag, no rows
    assert blocks[2].startswith("2026-12-11 : 0 resp servies"), blocks[2]
    assert "aucune reponse ce jour" in blocks[2] and "heure |" not in blocks[2], blocks[2]
    assert OTHER not in out, out
    # asked on its own, the other day is one response at its own hour
    code, out2, _ = _run(d, "--hourly", OTHER)
    assert code == 0, out2
    _, rows = _rows(out2)
    assert [h for h, c in rows if sum(c.values())] == ["23"], rows


if __name__ == "__main__":
    fails = 0
    for name, fn in sorted(globals().items()):
        if not name.startswith("test_") or not callable(fn):
            continue
        try:
            fn()
            print(f"ok   {name}")
        except AssertionError as exc:
            fails += 1
            print(f"FAIL {name}: {exc}")
        finally:
            while _TMP:
                shutil.rmtree(_TMP.pop(), ignore_errors=True)
    sys.exit(1 if fails else 0)
