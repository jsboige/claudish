#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Pins for scripts/lane-pulse.py (#1337 point 3).

The recorder keeps the second of the two series the mastery/blocking verdict
needs (#1337): DONE / BLOCKED / DEGRADED per closed day and per author. A
closed day is the DIFFERENCE of two census windows (`since` D midnight, `since`
D+1 midnight), because the aggregate carries no author-by-day cross and a
same-day reading counts only what the dashboards have already archived
(measured 14/12: `total: 0` at about 01:00Z for that day). Its value rests on
properties a reader of the file has to be able to trust blindly, so each one
has a named mutant, applied to a COPY of the script:

  * THE DAY IS THE DIFFERENCE (baseline). Both windows may hold later days;
    the line holds the day alone, tags and authors alike.
  * REFUSED, NOT GUESSED (F). `--since` is a UTC midnight and `--until` the
    next one, or nothing is written: a day key that could mean 36 h is not a
    daily series. Mutant F drops the midnight test.
  * THE TWO WINDOWS MUST NEST (A). The second counts rows the first counts
    too; a label that counts more in the second is two readings that do not
    belong together. Mutant A writes the negative difference.
  * THE ARCHIVE MUST NOT MOVE BETWEEN THE TWO READINGS (E). The tag
    difference must equal the day's own tally (`byDayTag[D]` of the first
    window) and the total difference `byDay[D]`. Mutant E drops the tag
    control.
  * A MISSING MAP IS NOT A ZERO (B). A census answer without `byAuthor` (or
    any other map) is refused, not recorded as an empty fleet. Mutant B reads
    a missing map as `{}`.
  * THE FILE STAYS PURE ASCII (C). A workspace named with an accent is
    escaped, so no reader has to guess an encoding. The guard that refuses a
    non-ASCII line is the second lock, not a licence: mutant C turns BOTH
    (`ensure_ascii=False` and the guard), and the ASCII pin must still go red
    on the bytes the file holds.
  * THE LAST READING OF A DAY WINS (D). A reading is a floor that only rises;
    the later reading of a day supersedes the earlier. Mutant D keeps the
    first.
  * WHAT THE READER REFUSES, THE EDGE REFUSES TOO. A `--at` that does not end
    with Z never reaches the file, and a negative `--days` is a refused ask
    (exit 2), not a window. `_counts` drops a zero and refuses an empty label:
    an answer carrying either shape neither invents a tag nor passes the
    archive control on a normalisation.
  * AN ANSWER IS THE ENVELOPE THE TOOL SERVES (G, H, I). `success` must be
    true and `pgCensusWindow` `complete` -- said, never assumed -- and
    `censusCounts` must be there. The tool is fail-closed: it serves no
    count without saying it read the whole window, so an answer that does
    not say so is refused, and so is a bare counts object (it carries no
    proof). Review 14/12: an envelope without its proof recorded a zero
    day, exit 0. Mutants G, H and I make each of the three optional again.
  * A MAP IS CHECKED BEFORE IT IS READ (J). `byDayTag: []` raised an
    attribute error (exit 1) where this contract promises a refusal (exit
    2). Mutant J drops the shape check. A sweep type-flips every field of
    the envelope, on either answer: none is recorded, none crashes.
  * A FILE THE TOOL DID NOT SERVE IS REFUSED (K). The tool answers text; a
    stray byte is refused like an unreadable file, never a traceback. A
    byte-order mark is read. Mutant K drops that refusal.

How a mutant is killed: `_apply` writes the mutated script to a copy and points
every child run at it; `_expect_red` then replays ONE named behaviour pin
against the copy. A red pin is the kill. A pin that stays green is a survivor
and fails the suite by name; any other exception is reported, never counted as
a kill.

Everything else is a plain behaviour pin: append-only (the first line is never
rewritten), no reading invented for an absent file, a malformed line named and
skipped rather than dropped in silence, a lane absent from a reading reported
as ABSENT rather than 0, and the view's day window.

Every fixture is synthetic, written under a fresh temporary directory; the
census answers have the envelope `roosync_dashboard` serves (`handleCensus`:
`success`, `pgCensusWindow`, `censusCounts`) with invented numbers. No
transcript or dashboard content of a real seat enters this file.

Run standalone (no pytest needed):
    python -I scripts/tests/test_lane_pulse.py
"""
import json
import os
import shutil
import subprocess
import sys
import tempfile
from datetime import datetime, timedelta

_HERE = os.path.dirname(os.path.abspath(__file__))
_TARGET = os.path.join(os.path.dirname(_HERE), "lane-pulse.py")
_SCRIPT = os.path.basename(_TARGET)
# Set by `_apply` while a mutant copy stands in for the script: every run then
# goes to the copy, so the behaviour pins are replayed unchanged against it.
_OVERRIDE = None

DAY = "2026-12-13"
NEXT = "2026-12-14"
SINCE = DAY + "T00:00:00Z"
UNTIL = NEXT + "T00:00:00Z"
AT1 = "2026-12-14T00:35:12.100Z"
AT2 = "2026-12-15T06:41:09.900Z"
TAGS = {"done": 12, "blocked": 1}
LANES = {"lane-a": 6, "lane-b": 3}
LATER_TAGS = {"done": 4, "degraded": 2}
LATER_LANES = {"lane-a": 4, "lane-c": 2}


def _next_day(day):
    return (datetime.strptime(day, "%Y-%m-%d") + timedelta(days=1)).strftime("%Y-%m-%d")


def _window(entries, **patch):
    """A census answer whose window holds the given days: [(day, tags, lanes), ...]."""
    tags, lanes, by_day, by_day_tag = {}, {}, {}, {}
    for day, day_tags, day_lanes in entries:
        for key, value in day_tags.items():
            tags[key] = tags.get(key, 0) + value
        for key, value in day_lanes.items():
            lanes[key] = lanes.get(key, 0) + value
        if day_tags:
            by_day[day] = sum(day_tags.values())
            by_day_tag[day] = dict(day_tags)
    return dict({
        "success": True,
        "action": "census",
        "pgCensusWindow": "complete",
        "censusCounts": {"total": sum(tags.values()), "firstAt": None, "lastAt": None,
                         "byTag": tags, "byDay": by_day, "byDayTag": by_day_tag,
                         "byAuthor": lanes, "byDashboard": {}},
    }, **patch)


def _pair(day=DAY, tags=TAGS, lanes=LANES, later=(LATER_TAGS, LATER_LANES)):
    """The two answers of one closed day, as the tool serves them at one pass."""
    nxt = _next_day(day)
    later_tags, later_lanes = later
    first = _window([(day, tags, lanes), (nxt, later_tags, later_lanes)])
    second = _window([(nxt, later_tags, later_lanes)])
    return first, second


def _write(path, payload):
    with open(path, "w", encoding="utf-8") as handle:
        handle.write(payload if isinstance(payload, str) else json.dumps(payload))


def _run(args, stdin_text=None, script=None):
    script = script or _OVERRIDE or _TARGET
    return subprocess.run(
        [sys.executable, "-I", script] + [str(a) for a in args],
        input=stdin_text, capture_output=True, encoding="utf-8", errors="replace")


def _lines(path):
    with open(path, "r", encoding="utf-8") as handle:
        return [line for line in handle.read().splitlines() if line]


def _record(root, first, second, since=SINCE, until=UNTIL, at=AT1, name="p"):
    """Write both answers and run `record`; returns (process, pulse file path)."""
    a, b = (os.path.join(root, name + "-since.json"), os.path.join(root, name + "-until.json"))
    _write(a, first)
    _write(b, second)
    path = os.path.join(root, name + ".jsonl")
    done = _run(["record", "--since", since, "--until", until, "--from", a,
                 "--from-until", b, "--file", path, "--at", at])
    return done, path


def _refused(done, path, needle):
    assert done.returncode == 2, (done.returncode, done.stdout, done.stderr)
    assert needle in done.stderr, done.stderr
    assert not os.path.exists(path), "a refused record wrote a file"


def _read(path, *extra):
    view = _run(["read", "--file", path] + list(extra))
    assert view.returncode == 0, (view.returncode, view.stderr)
    return view


# ---------------------------------------------------------------- behaviour

def pin_the_day_is_the_difference_of_two_windows(root):
    done, path = _record(root, *_pair())
    assert done.returncode == 0, (done.returncode, done.stderr)
    lines = _lines(path)
    assert len(lines) == 1, lines
    assert json.loads(lines[0]) == {
        "pulse": 1, "at": AT1, "since": SINCE, "until": UNTIL, "total": 13,
        "byTag": {"blocked": 1, "done": 12},
        "byAuthor": {"lane-a": 6, "lane-b": 3},
    }, lines[0]
    assert "recorded day=%s at=%s total=13 lanes=2" % (DAY, AT1) in done.stdout


def pin_an_empty_day_is_recorded_as_empty(root):
    done, path = _record(root, *_pair(tags={}, lanes={}))
    assert done.returncode == 0, (done.returncode, done.stderr)
    line = json.loads(_lines(path)[0])
    assert (line["total"], line["byTag"], line["byAuthor"]) == (0, {}, {}), line


def pin_a_bare_counts_object_is_refused(root):
    # the counts alone carry no proof: an answer is the envelope the tool serves
    first, second = _pair()
    done, path = _record(root, first["censusCounts"], second["censusCounts"])
    _refused(done, path, "a bare counts object carries no proof")


def _set(payload, path, value):
    """A copy of `payload` where `path` holds `value`."""
    out = json.loads(json.dumps(payload))
    node = out
    for key in path[:-1]:
        node = node[key]
    node[path[-1]] = value
    return out


_SIDES = ("--from", "--from-until")


def _refused_on_both_sides(root, first, second, cripple, needle, label):
    """The crippled answer is refused as `--from` and as `--from-until`. A needle
    may hold one `%s`: the argument the crippled answer was read from."""
    for side in (0, 1):
        pair = [first, second]
        pair[side] = cripple(pair[side])
        done, out = _record(root, pair[0], pair[1], name="c%d" % side)
        wanted = needle % _SIDES[side] if "%s" in needle else needle
        try:
            _refused(done, out, wanted)
        except AssertionError as exc:
            raise AssertionError("%s on %s: %s" % (label, _SIDES[side], exc))


def pin_an_envelope_without_its_proof_is_refused(root):
    # Review 14/12 (po-2025): `{"censusCounts": {...}}` recorded a zero day,
    # exit 0. The tool is fail-closed -- it never serves counts without saying
    # it read the whole window -- so an answer that does not say it is refused.
    def without(*keys):
        return lambda answer: {k: v for k, v in answer.items() if k not in keys}

    def with_(**patch):
        return lambda answer: dict(answer, **patch)

    def bare_counts(answer):
        return {"censusCounts": answer["censusCounts"]}

    said, window, counts = "does not say so", "is not complete", "has no censusCounts"
    cases = [
        ("both proofs absent", bare_counts, said),
        ("success absent", without("success"), said),
        ("window absent", without("pgCensusWindow"), window),
        ("counts absent", without("censusCounts"), counts),
        ("success null", with_(success=None), said),
        ("window null", with_(pgCensusWindow=None), window),
        ("success 1", with_(success=1), said),
        ('success "true"', with_(success="true"), said),
        ("success false", with_(success=False), said),
    ]
    for index, (label, cripple, needle) in enumerate(cases):
        # the zero day the review saw recorded, and a day that carries rows
        for filled in (False, True):
            first, second = _pair() if filled else _pair(tags={}, lanes={})
            _refused_on_both_sides(root, first, second, cripple, needle,
                                   "%s (%s day)" % (label, "filled" if filled else "zero"))


def pin_a_map_that_is_not_an_object_is_refused(root):
    # Review 14/12 (po-2025): `byDayTag: []` raised an attribute error, exit 1.
    # The shape is checked before the map is read, on every map, on either answer.
    first, second = _pair()
    not_an_object = [None, [], ["x"], "x", 5, 1.5, True]
    for index, value in enumerate(not_an_object):
        for name in ("byTag", "byAuthor", "byDay", "byDayTag", ("byDayTag", DAY)):
            shown = name if isinstance(name, str) else "byDayTag[%s]" % name[1]
            path = ("censusCounts",) + ((name,) if isinstance(name, str) else name)

            def cripple(answer, path=path, value=value):
                return _set(answer, path, value)
            _refused_on_both_sides(root, first, second, cripple,
                                   "%s (%%s) is not an object" % shown, "%s = %r" % (shown, value))


def pin_a_type_flipped_envelope_is_never_recorded_nor_crashed(root):
    # The sweep behind the two pins above: every field of the envelope read
    # with a type it never has. Exit 2, the cause named, nothing written -- a
    # crash (exit 1) or a line is a survivor of this class.
    first, second = _pair()
    flips = [
        (("success",), [None, False, 0, 1, "true", "True", [], {}]),
        (("pgCensusWindow",), [None, "", "partial", "timeout", "no-url", 1, True, [], {}]),
        (("censusCounts",), [None, [], "x", 5, True]),
        (("censusCounts", "total"), [None, True, -1, 1.5, "13", [], {}]),
    ]
    for path, values in flips:
        for value in values:
            for side in (0, 1):
                pair = [first, second]
                pair[side] = _set(pair[side], path, value)
                done, out = _record(root, pair[0], pair[1], name="t")
                where = "%s = %r on %s" % (".".join(path), value, _SIDES[side])
                assert done.returncode == 2, (where, done.returncode, done.stdout, done.stderr)
                assert done.stderr.startswith("refused: "), (where, done.stderr)
                assert not os.path.exists(out), (where, "a refused record wrote a file")


def pin_a_file_that_is_not_utf8_is_refused(root):
    # The tool answers text. A byte no UTF-8 reader can read is refused like a
    # file that cannot be read; a byte-order mark is read.
    first, second = _pair()
    other = os.path.join(root, "u-until.json")
    _write(other, second)

    def recorded(since_file, name):
        out = os.path.join(root, name + ".jsonl")
        return _run(["record", "--since", SINCE, "--until", UNTIL, "--from", since_file,
                     "--from-until", other, "--at", AT1, "--file", out]), out

    stray = os.path.join(root, "stray.json")
    with open(stray, "wb") as handle:
        handle.write(json.dumps(first).encode("ascii").replace(b'"lane-b"', b'"lane-b\xe9"'))
    done, out = recorded(stray, "stray")
    _refused(done, out, "is not UTF-8")
    marked = os.path.join(root, "marked.json")
    with open(marked, "wb") as handle:
        handle.write(b"\xef\xbb\xbf" + json.dumps(first).encode("ascii"))
    done, out = recorded(marked, "marked")
    assert done.returncode == 0, (done.returncode, done.stderr)
    assert json.loads(_lines(out)[0])["total"] == 13


def pin_windows_are_utc_midnights(root):
    first, second = _pair()
    # noon to noon spans 24 h: only the midnight test tells it is not a day
    _refused(_record(root, first, second, since=DAY + "T12:00:00Z",
                     until=NEXT + "T12:00:00Z")[0],
             os.path.join(root, "p.jsonl"), "--since must be a UTC midnight")
    _refused(_record(root, first, second, until="2026-12-15T00:00:00Z")[0],
             os.path.join(root, "p.jsonl"), "--until must be the UTC midnight 24 h after")
    _refused(_record(root, first, second, until="2026-12-14")[0],
             os.path.join(root, "p.jsonl"), "must end with Z")


def pin_windows_that_do_not_nest_are_refused(root):
    # second total above the first
    first, second = _pair()
    second["censusCounts"]["total"] = 99
    _refused(_record(root, first, second)[0], os.path.join(root, "p.jsonl"),
             "the second window counts more rows than the first")
    # one label above: total still nests, the label does not
    first, second = _pair()
    second["censusCounts"]["byAuthor"]["lane-z"] = 40
    _refused(_record(root, first, second, name="q")[0], os.path.join(root, "q.jsonl"),
             "the two readings do not nest")


def pin_a_moved_archive_is_refused(root):
    # the tags disagree with the day's own tally (the total agrees)
    first, second = _pair()
    first["censusCounts"]["byDayTag"][DAY] = {"done": 11, "blocked": 1}
    _refused(_record(root, first, second)[0], os.path.join(root, "p.jsonl"),
             "the tag difference")
    # the total disagrees (the tags agree)
    first, second = _pair()
    first["censusCounts"]["byDay"][DAY] = 12
    _refused(_record(root, first, second, name="q")[0], os.path.join(root, "q.jsonl"),
             "the total difference")


def pin_bad_counts_and_missing_maps_are_refused(root):
    first, second = _pair()
    for name in ("byTag", "byAuthor", "byDay", "byDayTag"):
        crippled = json.loads(json.dumps(first))
        del crippled["censusCounts"][name]
        _refused(_record(root, crippled, second, name="m")[0], os.path.join(root, "m.jsonl"),
                 "is not a zero")
    for total in (-1, "13", True):
        crippled = json.loads(json.dumps(first))
        crippled["censusCounts"]["total"] = total
        _refused(_record(root, crippled, second, name="t")[0], os.path.join(root, "t.jsonl"),
                 "not a non-negative integer")
    crippled = json.loads(json.dumps(second))
    crippled["censusCounts"]["byAuthor"]["lane-a"] = -4
    _refused(_record(root, first, crippled, name="n")[0], os.path.join(root, "n.jsonl"),
             "not a non-negative integer")


def pin_a_census_that_did_not_read_its_window_is_refused(root):
    for patch in ({"success": False}, {"pgCensusWindow": "partial"}):
        _refused(_record(root, dict(_pair()[0], **patch), _pair()[1], name="a")[0],
                 os.path.join(root, "a.jsonl"), "did not succeed" if "success" in patch
                 else "is not complete")
        _refused(_record(root, _pair()[0], dict(_pair()[1], **patch), name="b")[0],
                 os.path.join(root, "b.jsonl"), "did not succeed" if "success" in patch
                 else "is not complete")


def pin_not_json_is_refused(root):
    done, path = _record(root, "not json at all", _pair()[1])
    _refused(done, path, "not JSON")
    done, path = _record(root, _pair()[0], "[1, 2]", name="q")
    _refused(done, path, "not a JSON object")


def pin_a_missing_file_is_refused(root):
    _write(os.path.join(root, "b.json"), _pair()[1])
    done = _run(["record", "--since", SINCE, "--until", UNTIL,
                 "--from", os.path.join(root, "absent.json"),
                 "--from-until", os.path.join(root, "b.json"),
                 "--file", os.path.join(root, "p.jsonl"), "--at", AT1])
    _refused(done, os.path.join(root, "p.jsonl"), "cannot read")


def pin_append_only(root):
    path = os.path.join(root, "pulse.jsonl")
    first, second = _pair()
    a, b = os.path.join(root, "w-since.json"), os.path.join(root, "w-until.json")
    _write(a, first)
    _write(b, second)
    args = ["record", "--since", SINCE, "--until", UNTIL, "--from", a, "--from-until", b,
            "--file", path]
    assert _run(args + ["--at", AT1]).returncode == 0
    head = _lines(path)[0]
    _write(a, _window([(DAY, {"done": 30, "blocked": 2}, {"lane-a": 20, "lane-b": 12}),
                       (NEXT, LATER_TAGS, LATER_LANES)]))
    assert _run(args + ["--at", AT2]).returncode == 0
    lines = _lines(path)
    assert len(lines) == 2, lines
    assert lines[0] == head, "the first reading was rewritten"
    assert json.loads(lines[1])["total"] == 32


def pin_the_file_is_pure_ascii(root):
    first, second = _pair(lanes={"lane-été": 2})
    done, path = _record(root, first, second)
    assert done.returncode == 0, done.stderr
    with open(path, "rb") as handle:
        raw = handle.read()
    try:
        raw.decode("ascii")
    except UnicodeDecodeError as exc:
        raise AssertionError("the pulse file is not pure ASCII: %s" % exc)
    assert b"lane-\\u00e9t\\u00e9" in raw, raw


def _two_readings(root):
    """Day D read twice: the archive filled between the two readings."""
    path = os.path.join(root, "pulse.jsonl")
    a, b = os.path.join(root, "w-since.json"), os.path.join(root, "w-until.json")
    _write(a, _pair()[0])
    _write(b, _pair()[1])
    args = ["record", "--since", SINCE, "--until", UNTIL, "--from", a, "--from-until", b,
            "--file", path]
    assert _run(args + ["--at", AT1]).returncode == 0
    _write(a, _window([(DAY, {"done": 40, "blocked": 1}, {"lane-a": 20, "lane-b": 21}),
                       (NEXT, LATER_TAGS, LATER_LANES)]))
    assert _run(args + ["--at", AT2]).returncode == 0
    return path


def pin_last_reading_of_the_day_wins(root):
    path = _two_readings(root)
    data = json.loads(_read(path, "--json").stdout)
    assert data["readings"] == 2 and len(data["days"]) == 1, data
    day = data["days"][0]
    assert day["at"] == AT2 and day["total"] == 41 and day["readings"] == 2, day
    assert day["byAuthor"] == {"lane-a": 20, "lane-b": 21}, day


def pin_days_are_ordered_and_windowed(root):
    path = os.path.join(root, "pulse.jsonl")
    for day in ("2026-12-12", "2026-12-13", "2026-12-14"):
        _record(root, *_pair(day=day), since=day + "T00:00:00Z",
                until=_next_day(day) + "T00:00:00Z", name="d" + day[-2:])
        with open(os.path.join(root, "d" + day[-2:] + ".jsonl")) as handle:
            with open(path, "a") as out:
                out.write(handle.read())
    view = json.loads(_read(path, "--json").stdout)
    assert [d["day"] for d in view["days"]] == ["2026-12-12", "2026-12-13", "2026-12-14"], view
    last_two = json.loads(_read(path, "--json", "--days", "2").stdout)
    assert [d["day"] for d in last_two["days"]] == ["2026-12-13", "2026-12-14"], last_two


def pin_a_lane_absent_is_absent_not_zero(root):
    first, second = _pair(lanes={"lane-a": 8})
    _record(root, first, second)
    path = os.path.join(root, "p.jsonl")
    view = json.loads(_read(path, "--json", "--lane", "lane-a").stdout)
    assert view["days"][0]["lane_count"] == 8, view["days"][0]
    absent = json.loads(_read(path, "--json", "--lane", "lane-ghost").stdout)
    assert absent["days"][0]["lane_count"] is None, absent["days"][0]
    text = _read(path, "--lane", "lane-ghost")
    assert "lane=lane-ghost absent" in text.stdout, text.stdout
    assert "done=12  blocked=1  lanes=1" in text.stdout, text.stdout


def pin_a_malformed_line_is_named_and_skipped(root):
    path = _two_readings(root)
    with open(path, "a", encoding="utf-8") as handle:
        handle.write('{"pulse": 1, "at": "nope", "since": "%s"}\n' % SINCE)
    view = _read(path, "--json")
    data = json.loads(view.stdout)
    assert data["readings"] == 2 and data["malformed"] == 1, data
    assert "line 3 of" in view.stderr and "skipped (malformed)" in view.stderr, view.stderr
    text = _read(path)
    assert "1 malformed" in text.stdout and "2 reading(s), 1 day(s), 1 malformed" in text.stdout, \
        text.stdout


def pin_an_absent_file_is_not_a_zero(root):
    path = os.path.join(root, "never-written.jsonl")
    data = json.loads(_read(path, "--json").stdout)
    assert data == {"absent": True, "days": [], "file": path, "malformed": 0, "readings": 0}, data
    assert "nothing measured yet" in _read(path).stdout


def pin_no_command_is_usage_not_silence(root):
    done = _run([])
    assert done.returncode == 2, done.returncode
    assert "record or read" in done.stderr, done.stderr


# ---------------------------------------------------------------- mutants

def _apply(root, name, *replacements):
    """Write the mutated script to a COPY under `root`; point every run at it."""
    global _OVERRIDE
    with open(_TARGET, "r", encoding="utf-8") as handle:
        source = handle.read()
    for old, new in replacements:
        assert source.count(old) == 1, "mutant anchor is not unique: %r" % old
        source = source.replace(old, new)
    path = os.path.join(root, name + ".py")
    with open(path, "w", encoding="utf-8", newline="\n") as handle:
        handle.write(source)
    _OVERRIDE = path
    return path


def _expect_red(name, pin, root):
    """Run ONE behaviour pin against the mutant copy. A red pin is the kill; a pin
    that stays green is a survivor; any other exception is reported, not counted."""
    global _OVERRIDE
    scratch = os.path.join(root, "scratch")
    os.makedirs(scratch)
    try:
        pin(scratch)
    except AssertionError:
        return
    finally:
        _OVERRIDE = None
    raise AssertionError("mutant %s SURVIVED: %s stayed green" % (name, pin.__name__))


def mutant_A_negative_difference_written(root):
    """A label that counts more in the second window is written as a negative count."""
    _apply(root, "mutant_A", ("            if delta < 0:", "            if False:"))
    _expect_red("A", pin_windows_that_do_not_nest_are_refused, root)


def mutant_B_missing_map_is_empty(root):
    """An answer without `byAuthor` is recorded as an empty fleet."""
    _apply(root, "mutant_B",
           ('        if name not in counts:\n            raise Refused(',
            '        if name not in counts:\n            counts[name] = {}\n        if False:\n            raise Refused('))
    _expect_red("B", pin_bad_counts_and_missing_maps_are_refused, root)


def mutant_C_non_ascii_file(root):
    """`ensure_ascii=False` and no ASCII guard: a reader must guess the encoding."""
    _apply(root, "mutant_C",
           ('ensure_ascii=True, separators=(",", ":"))',
            'ensure_ascii=False, separators=(",", ":"))'),
           ('    text.encode("ascii")', "    pass"))
    _expect_red("C", pin_the_file_is_pure_ascii, root)


def mutant_D_first_reading_wins(root):
    """A day reports its FIRST reading instead of its last."""
    _apply(root, "mutant_D",
           ('if chosen is None or reading["at"] > chosen["at"]:', "if chosen is None:"))
    _expect_red("D", pin_last_reading_of_the_day_wins, root)


def mutant_E_no_archive_control(root):
    """The tag difference is written even when it differs from the day's own tally."""
    _apply(root, "mutant_E",
           ('    if line["byTag"] != first["byDayTag"].get(day, {}):', "    if False:"))
    _expect_red("E", pin_a_moved_archive_is_refused, root)


def mutant_F_any_instant_is_a_day(root):
    """`--since` at noon is accepted: the day key no longer means a day."""
    _apply(root, "mutant_F",
           ("    if since.hour or since.minute or since.second or since.microsecond:",
            "    if False:"))
    _expect_red("F", pin_windows_are_utc_midnights, root)


def mutant_G_the_proof_of_success_is_optional_again(root):
    """An envelope that does not say it succeeded is read as one that did."""
    _apply(root, "mutant_G", ('    if payload.get("success") is not True:',
                              '    if "success" in payload and payload["success"] is not True:'))
    _expect_red("G", pin_an_envelope_without_its_proof_is_refused, root)


def mutant_H_the_proof_of_the_window_is_optional_again(root):
    """An envelope that does not say its window is complete is read as complete."""
    _apply(root, "mutant_H", ('    if payload.get("pgCensusWindow") != "complete":',
                              '    if "pgCensusWindow" in payload and payload["pgCensusWindow"] != "complete":'))
    _expect_red("H", pin_an_envelope_without_its_proof_is_refused, root)


def mutant_I_counts_are_not_required(root):
    """An envelope without `censusCounts` is not refused: the read crashes."""
    _apply(root, "mutant_I", ('    if "censusCounts" not in payload:', "    if False:"))
    _expect_red("I", pin_an_envelope_without_its_proof_is_refused, root)


def mutant_J_a_map_is_not_checked_before_it_is_read(root):
    """`byDayTag` that is not an object is iterated: the attribute error is back."""
    _apply(root, "mutant_J", ('        if not isinstance(counts[name], dict):', "        if False:"))
    _expect_red("J", pin_a_map_that_is_not_an_object_is_refused, root)


def mutant_K_a_file_that_is_not_text_is_read(root):
    """A stray byte is no longer refused: the decode error is back."""
    _apply(root, "mutant_K", ("    except UnicodeDecodeError as exc:",
                              "    except ArithmeticError as exc:"))
    _expect_red("K", pin_a_file_that_is_not_utf8_is_refused, root)


def pin_the_stamp_the_reader_skips_is_refused(root):
    # `--at nope` used to be written, then skipped by every reading: a line the
    # day's view never counted. The write refuses what the reader refuses.
    _refused(_record(root, *_pair(), at="nope")[0], os.path.join(root, "p.jsonl"),
             "--at must end with Z")


def pin_a_negative_day_window_is_refused(root):
    # `days[-N:]` on a negative N served a window as if the ask were valid
    _record(root, *_pair())
    path = os.path.join(root, "p.jsonl")
    for days in ("-1", "-5"):
        done = _run(["read", "--file", path, "--days", days])
        assert done.returncode == 2, (days, done.returncode, done.stdout, done.stderr)
        assert "--days must be a non-negative number of days" in done.stderr, done.stderr
    assert json.loads(_read(path, "--json", "--days", "0").stdout)["days"], "a good read broke"


def pin_a_zero_count_is_not_kept(root):
    # _counts drops zeros, so the day's own tally with an explicit zero is the
    # same tally: keeping the zero would make the archive control refuse a good
    # pair, and would write a label no row carries.
    first, second = _pair()
    first["censusCounts"]["byDayTag"][DAY]["blocked-absent"] = 0
    done, path = _record(root, first, second)
    assert done.returncode == 0, (done.returncode, done.stderr)
    line = json.loads(_lines(path)[0])
    assert "blocked-absent" not in line["byTag"], line


def pin_an_empty_label_is_refused(root):
    # an empty label is a refused map, never a label the file carries
    first, second = _pair()
    first["censusCounts"]["byTag"][""] = 3
    _refused(_record(root, first, second)[0], os.path.join(root, "p.jsonl"),
             "empty or non-string label")


PINS = [
    pin_the_day_is_the_difference_of_two_windows,
    pin_an_empty_day_is_recorded_as_empty,
    pin_a_bare_counts_object_is_refused,
    pin_windows_are_utc_midnights,
    pin_windows_that_do_not_nest_are_refused,
    pin_a_moved_archive_is_refused,
    pin_bad_counts_and_missing_maps_are_refused,
    pin_a_census_that_did_not_read_its_window_is_refused,
    pin_not_json_is_refused,
    pin_a_missing_file_is_refused,
    pin_append_only,
    pin_the_file_is_pure_ascii,
    pin_last_reading_of_the_day_wins,
    pin_days_are_ordered_and_windowed,
    pin_a_lane_absent_is_absent_not_zero,
    pin_a_malformed_line_is_named_and_skipped,
    pin_an_absent_file_is_not_a_zero,
    pin_no_command_is_usage_not_silence,
    pin_the_stamp_the_reader_skips_is_refused,
    pin_a_negative_day_window_is_refused,
    pin_a_zero_count_is_not_kept,
    pin_an_empty_label_is_refused,
    pin_an_envelope_without_its_proof_is_refused,
    pin_a_map_that_is_not_an_object_is_refused,
    pin_a_type_flipped_envelope_is_never_recorded_nor_crashed,
    pin_a_file_that_is_not_utf8_is_refused,
    mutant_A_negative_difference_written,
    mutant_B_missing_map_is_empty,
    mutant_C_non_ascii_file,
    mutant_D_first_reading_wins,
    mutant_E_no_archive_control,
    mutant_F_any_instant_is_a_day,
    mutant_G_the_proof_of_success_is_optional_again,
    mutant_H_the_proof_of_the_window_is_optional_again,
    mutant_I_counts_are_not_required,
    mutant_J_a_map_is_not_checked_before_it_is_read,
    mutant_K_a_file_that_is_not_text_is_read,
]


def main():
    failures = []
    for pin in PINS:
        root = tempfile.mkdtemp(prefix="lane-pulse-")
        try:
            pin(root)
        except Exception as exc:  # report every pin, not only the first
            failures.append(pin.__name__)
            print("FAIL %s: %s: %s" % (pin.__name__, type(exc).__name__, exc))
            continue
        finally:
            shutil.rmtree(root, ignore_errors=True)
        print("ok   %s" % pin.__name__)
    print("%s: %d pin(s), %d failed" % (_SCRIPT, len(PINS), len(failures)))
    for name in failures:
        print("   FAILED %s" % name)
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
