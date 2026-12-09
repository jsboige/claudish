#!/usr/bin/env python3
r"""The sidecar's daily refusal series: upstream refusals per 100 relayed
requests that reached a first event (#445, the AC 5 follow-up).

A relay seat in NOMINAL mode serves the client from the hub, so its own journal
holds no capture and no `[Request]` line: the volume that really went through is
the `[ttft]` lines, one per relayed request that produced a first event (the
lines flagged `sync` are local buffered answers, not relays: rule 6). The
refusals are the `[relay] upstream-nonok` lines, one per upstream call that was
refused (measured shape, 27/11 and 28/11 on this seat):

    2026-11-27T22:38:45.178012601Z [claudish] [relay] upstream-nonok status=429 route=/v1/messages bytes_in=378977 bytes_out=96

The `bytes_out=96` is the upstream's error payload; `status=429` with that body
is the shape this series counts (the other shape measured, `status=400
bytes_out=253`, is a resolution failure, not a wall, and is counted apart).

Six rules this reader enforces, each one a mistake already made:

1. **A closed day only.** A day is `closed` when the corpus covers it from
   00:00:00Z to 24:00:00Z and the day is over. The journal of a container starts
   at the FIRST LIFE OF THE IMAGE, not at `StartedAt`, so the first day of a
   fresh container is covered from its birth only: measured, the 27/11 row of
   the AC 5 corpus starts at 21:38:00Z (the hub recreate that ran #1227), so
   27/11 is `partial`, never `closed`. A day read before 24:00Z is not a day.
   The start is covered when the day's first line is within 5 min of 00:00Z.
   The end is covered when the day's last line is within 5 min of 24:00Z, OR
   when the next line of the corpus is less than `--gap-minutes` later (the
   journal was there, merely idle). The last day of a corpus is never covered
   at its end unless its last line closes the day.
2. **A hole is named.** A drained recreate cuts the journal: the 28/11 row of
   the AC 5 corpus has a 5 h 06 gap (05:18:39Z -> 10:24:47Z). A day with a gap
   over `--gap-minutes` is `holed` (default 60 min, measured: the largest
   genuine idle patch of the 27/11 row is 33 min), and its ratio is not
   comparable with a closed day's. A gap is a LOSS until proven otherwise —
   the reader names it with both bounds, the operator judges it. A day that is
   both short of its edges and cut inside reads `partial+holed`.
   The gaps are read over the WHOLE sorted corpus, not inside each day: a
   recreate at night (the very case of the 28/11 row) leaves a hole that
   crosses midnight, and a per-day count would lose it twice — the last hours
   of one day, the first hours of the next. Each gap is charged to the day(s)
   it overlaps, cut at midnight, so a hole from 22:00Z to 03:00Z reads as
   22:00Z -> 24:00Z on the first day and 00:00Z -> 03:00Z on the next.
3. **The ratio is not a failure rate.** A refused request writes NO `[ttft]`
   line, so it is absent from the denominator: the printed number is refusals
   per 100 requests that reached a first event. It can exceed 100.
4. **A day with no line at all is named `absent`.** A corpus that writes on
   the 26/11 and on the 28/11 says nothing about the 27/11: the table would
   jump from one row to the other and a reader would take the 26/11 for the
   previous day of the 28/11. Every day of the corpus extent (from the first
   day that carries a line to the last one, both included) therefore gets a
   row, and a day with no line reads `absent`: no ratio, no measurement, the
   whole day being the hole. A day BEFORE the first or AFTER the last is not
   in the corpus and gets no row -- nothing says the journal was meant to be
   there. `absent` keys on the LINE, never on the `[ttft]`: a day whose every
   request was refused has lines and no `[ttft]` (rule 3), and it is the
   worst day of the series, not a day without a journal.
5. **The input is read as bytes.** Whatever pipes the journal, its encoding
   does not decide the count. A BOM is stripped at the head of EVERY line,
   not only at the head of the stream. Windows PowerShell 5.1 encodes a
   native pipe with the console's output encoding, and on a console in code
   page 65001 that encoding writes its BOM first: the journal's first line
   was then lost (measured on this seat: 9400 lines read, 9399 counted).
   pwsh 7 writes none, and neither does a `--log` dump. The strip is per
   line because a corpus can be an assembly of several captures, and a
   capture written that way carries its BOM at the head of its OWN first
   line: every part but the first is not the head of the stream, and a
   strip on the first line only would cost that part its first line. No
   journal line starts with U+FEFF otherwise, so the strip eats no content.
6. **A `[ttft]` line that ends `sync` is not a relay.** Since #1566 the
   `[ttft]` line of an answer BUFFERED into one JSON message for a
   `stream:false` client ends with the flag `sync` -- the grammar's last token:
   `  [ttft] <label> model=<model> reqN=<n> headers=<hdr>ms firstEvent=<fe>ms
   total=<total>ms[ sync]`. Such an answer is served by the seat's OWN
   pipeline, never forwarded: the relay pass-through streams what the hub sends
   and buffers nothing. The line IS a request that reached a first event, so it
   stays in the `[ttft]` column and in the ratio's denominator -- the ratio's
   definition does not move, and a row published before the flag was computed
   that way -- and it is ALSO counted apart: `ttft_sync` in the JSON, one note
   under the table when the corpus holds one. A reader who wants "what reached
   the hub" subtracts it. `[ttft]` minus `ttft_sync` is forwards PLUS locally
   streamed servings, which the flag does not separate. The shape is anchored
   on the end of the line: a `sync` anywhere else (a model id) is a name. On a
   journal written by an image built before #1566 the count is 0, which means
   "none flagged", never "none buffered".

The `upstream-nonok` fields are parsed ORDER-INDEPENDENTLY (the kv pairs are
read as pairs, the order in the line is not assumed): the field order in the
measured line is `status route bytes_in bytes_out`, and a reader that assumed
that order would read a future field order as a missing value.

The AUTONOMOUS transitions are NOT counted here: that table is
`relay-episodes.py` (PR #1255), and counting them by grepping `AUTONOMOUS`
overcounts ~6x (the word also appears in the `[x/3 before AUTONOMOUS]` suffix
of every fallback line; `[x/2]` on corpora written before #1526).

A control line is always printed (`looks` / `parsed` / `unparsed`): an
instrument that measures nothing must say so.

Usage:
    docker logs -t claudish-sidecar | python scripts/sidecar-refusal-series.py
    python scripts/sidecar-refusal-series.py --log sidecar-journal.log
    python scripts/sidecar-refusal-series.py --log j.log --since 2026-11-27 --until 2026-11-29 --json

`--now` fixes the clock the open/closed verdict uses, so a published row can be
reproduced later (the verdict of a day depends on whether the day is over).

Exit: 0 = the table was produced (read the `verdict` column: only a `closed`
row's ratio is comparable with another closed row) · 1 = the input is
unreadable · 2 = bad argument.
"""

import argparse
import datetime as dt
import json
import re
import sys
from collections import Counter, defaultdict

DOCKER_TS = re.compile(r"^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.\d+)?Z ")
KV = re.compile(r"(\w+)=(\S+)")
NONOK = re.compile(r"upstream-nonok\b")
TTFT = re.compile(r"\[ttft\]")
# #1566 (rule 6): the flag is the grammar's LAST token, so the match is
# anchored on the end of the line -- never on the bare word.
TTFT_SYNC = re.compile(r"\[ttft\].* total=-?\d+ms sync\s*$")
REQUEST = re.compile(r"\[Request\]")

# The refusal shape this series counts: a 429 whose body is 96 bytes.
WALL_STATUS = "429"
WALL_BYTES_OUT = "96"

DEFAULT_GAP_MINUTES = 60

# The slack at a day's edges: the journal was writing "at" the edge when its
# line is this close to it.
EDGE_SLACK_MINUTES = 5


def _err(msg):
    print("sidecar-refusal-series: %s" % msg, file=sys.stderr)


def parse_ts(text):
    """A docker `-t` stamp -> aware UTC datetime, or None."""
    m = DOCKER_TS.match(text)
    if not m:
        return None
    try:
        return dt.datetime.strptime(m.group(1), "%Y-%m-%dT%H:%M:%S").replace(
            tzinfo=dt.timezone.utc
        )
    except ValueError:
        return None


def kv_of(line):
    """The kv pairs of an `upstream-nonok` line, order-independent."""
    return dict(KV.findall(line))


def day_bounds(day):
    """(start, end) of a UTC day."""
    start = dt.datetime.strptime(day, "%Y-%m-%d").replace(tzinfo=dt.timezone.utc)
    return start, start + dt.timedelta(days=1)


def _new_row():
    """The counts of a day, before any line of it is read."""
    return {
        "lines": 0,
        "ttft": 0,
        # (#1566) the `[ttft]` lines that end `sync`: local buffered answers,
        # already inside `ttft` -- a count apart, never a second population.
        "ttft_sync": 0,
        "request": 0,
        "nonok": 0,
        "refusal_429_96": 0,
        "other_refusals": 0,
        "shapes": Counter(),
        "stamps": [],
    }


def with_absent_days(rows):
    """Give a row to every day of the corpus extent that carries no line.

    The extent runs from the first day that has a line to the last one, both
    included. The row is inserted BEFORE the gaps are charged, so the hole
    that crosses an absent day is named on it like on its two neighbours (the
    whole day, 1440 min).
    """
    if not rows:
        return rows
    out = dict(rows)
    day = min(rows)
    last = max(rows)
    while day <= last:
        if day not in out:
            row = _new_row()
            row.pop("stamps", None)
            out[day] = row
        day = (
            dt.datetime.strptime(day, "%Y-%m-%d") + dt.timedelta(days=1)
        ).strftime("%Y-%m-%d")
    return out


def _decoded_lines(handle):
    """The journal's bytes -> text, one line at a time.

    The journal is UTF-8, and it is read as BYTES on purpose: the reader must
    not depend on the interpreter's own stdin encoding (cp1252 on this fleet).

    A BOM is stripped at the head of EVERY line, not only at the head of the
    stream. Windows PowerShell 5.1 encodes a native pipe with the console's
    output encoding; on a console in code page 65001 that encoding writes its
    BOM first, and the timestamp of the FIRST line is then preceded by three
    bytes the `^` anchor does not accept: that line was silently lost from
    the count (measured on this seat's journal: 9400 lines read, 9399
    counted). The strip is per line because a corpus can be an assembly of
    several captures: each carries its BOM at the head of its OWN first line,
    and every part but the first is not the head of the stream. No journal
    line starts with U+FEFF otherwise, so the strip eats no content.
    """
    for raw in handle:
        if isinstance(raw, bytes):
            raw = raw.decode("utf-8", "replace")
        # Per line, on purpose: an assembled corpus carries one BOM per part.
        yield raw.lstrip("\ufeff")


def scan(lines):
    """Read the journal. Returns (rows, control).

    rows: {day: {...}} with the counts of that UTC day;
    control: the positive control of the refusal parse.

    The day bounds and the gaps are computed over the timestamps SORTED, not in
    the order they were read: a dump is not guaranteed to be ordered (a
    container that was recreated writes a new life after the old one), and an
    out-of-order pair would otherwise read as a negative gap and hide the real
    one.
    """
    rows = defaultdict(_new_row)
    control = {"looks": 0, "parsed": 0, "unparsed": 0}
    for line in lines:
        stamp = parse_ts(line)
        if stamp is None:
            continue
        row = rows[stamp.strftime("%Y-%m-%d")]
        row["lines"] += 1
        row["stamps"].append(stamp)
        if TTFT.search(line):
            row["ttft"] += 1
            if TTFT_SYNC.search(line):
                row["ttft_sync"] += 1
        if REQUEST.search(line):
            row["request"] += 1
        if NONOK.search(line):
            control["looks"] += 1
            kv = kv_of(line)
            status = kv.get("status")
            bytes_out = kv.get("bytes_out")
            if not status or not bytes_out:
                control["unparsed"] += 1
                continue
            control["parsed"] += 1
            shape = "status=%s bytes_out=%s" % (status, bytes_out)
            row["shapes"][shape] += 1
            row["nonok"] += 1
            if status == WALL_STATUS and bytes_out == WALL_BYTES_OUT:
                row["refusal_429_96"] += 1
            else:
                row["other_refusals"] += 1
    # The gaps are read over the WHOLE sorted corpus, not inside each day:
    # a journal is not guaranteed to be ordered (a container recreated writes a
    # new life after the old one), and a hole that crosses midnight belongs to
    # BOTH days -- read per day, it disappears twice (the last hours of one
    # day, the first hours of the next).
    corpus = sorted(stamp for row in rows.values() for stamp in row.pop("stamps"))
    # A day with NO line at all gets its row BEFORE the gaps are charged: the
    # hole that crosses it is then named on it like on its two neighbours.
    rows = with_absent_days(rows)
    for row in rows.values():
        row["first"] = None
        row["last"] = None
        row["max_gap_s"] = 0.0
        row["max_gap_at"] = None
        row["gap_after"] = None
        row["gap_leaving_s"] = None
    for stamp in corpus:
        row = rows[stamp.strftime("%Y-%m-%d")]
        if row["first"] is None or stamp < row["first"]:
            row["first"] = stamp
        if row["last"] is None or stamp > row["last"]:
            row["last"] = stamp
    # Each inter-record gap is charged to the day(s) it overlaps, CUT AT
    # MIDNIGHT: a hole from 22:00Z to 03:00Z is 22:00Z -> 24:00Z for the first
    # day and 00:00Z -> 03:00Z for the next, and each day names its own piece
    # with both bounds.
    for before, after in zip(corpus, corpus[1:]):
        cursor = before
        while cursor < after:
            day = cursor.strftime("%Y-%m-%d")
            _, day_end = day_bounds(day)
            piece_end = min(after, day_end)
            seconds = (piece_end - cursor).total_seconds()
            row = rows.get(day)
            if row is not None and seconds > row["max_gap_s"]:
                row["max_gap_s"] = seconds
                row["max_gap_at"] = cursor
                row["gap_after"] = piece_end
            cursor = piece_end
    # The gap LEAVING a day: from its last line to the next line of the
    # corpus (a later day). It certifies the day's end when it is under the
    # hole threshold: the journal was there, merely idle.
    for index, stamp in enumerate(corpus):
        row = rows[stamp.strftime("%Y-%m-%d")]
        if row["last"] == stamp and index + 1 < len(corpus):
            row["gap_leaving_s"] = (corpus[index + 1] - stamp).total_seconds()
    return rows, control


def verdict_for(day, row, now, gap_minutes):
    """`closed`, `open`, `holed`, `partial`, `partial+holed` or `absent`.

    A day can be short of its edges AND cut inside: the two facts are kept
    (`partial+holed`), because dropping one of them would let a reader call a
    cut day "partial" and compare its ratio with a closed day's. A day still
    running is `open`, and `open+holed` when it is cut as well.

    A day with NO line at all is `absent`: nothing was measured on it, so it
    carries no ratio and it is not comparable with anything. It is not
    `partial` (a day the corpus starts inside HAS lines) and not `holed` alone
    (a hole is read between two lines): the whole day IS the hole.

    Coverage is a property of the CORPUS, not of the day alone:

    * the start is covered when the day's first line is within the slack of
      the day's start (the journal was already writing when the day began);
    * the end is covered when the day's last line is within the slack of the
      day's end, OR when the gap leaving the day (its last line -> the next
      line of the corpus) is under `gap_minutes`: the journal was there,
      merely idle. A later day existing is NOT enough: a 5 h hole from 22:00Z
      to 03:00Z leaves a later day, and the day before is still cut. The last
      day of a corpus has no gap leaving it -- it is covered at its end only
      when its last line closes the day.
    """
    if row["lines"] == 0:
        return {
            "verdict": "absent",
            "absent": True,
            "coverage_full": False,
            "start_covered": False,
            "end_covered": False,
            "holed": True,
            "gap_minutes": round(row["max_gap_s"] / 60.0, 1),
            "comparable": False,
        }
    start, end = day_bounds(day)
    slack = dt.timedelta(minutes=EDGE_SLACK_MINUTES)
    start_covered = row["first"] is not None and row["first"] <= start + slack
    end_covered = row["last"] is not None and (
        row["last"] >= end - slack
        or (
            row["gap_leaving_s"] is not None
            and row["gap_leaving_s"] < gap_minutes * 60
        )
    )
    coverage_full = start_covered and end_covered
    gap_min = row["max_gap_s"] / 60.0
    holed = gap_min > gap_minutes
    if now < end:
        verdict = "open+holed" if holed else "open"
    elif holed and not coverage_full:
        verdict = "partial+holed"
    elif holed:
        verdict = "holed"
    elif not coverage_full:
        verdict = "partial"
    else:
        verdict = "closed"
    return {
        "verdict": verdict,
        "absent": False,
        "coverage_full": coverage_full,
        "start_covered": start_covered,
        "end_covered": end_covered,
        "holed": holed,
        "gap_minutes": round(gap_min, 1),
        "comparable": verdict == "closed",
    }


def render(rows, control, now, gap_minutes, path):
    out = []
    absent = sum(1 for row in rows.values() if row["lines"] == 0)
    out.append(
        "sidecar-refusal-series: input=%s days=%d absent=%d looks=%d parsed=%d unparsed=%d"
        % (path, len(rows), absent, control["looks"], control["parsed"], control["unparsed"])
    )
    out.append(
        "day (UTC) | verdict | first | last | lines | [ttft] | refusals | 429/96 | other | per 100 [ttft] | [Request] | max gap min"
    )
    for day in sorted(rows):
        row = rows[day]
        v = verdict_for(day, row, now, gap_minutes)
        ratio = (
            100.0 * row["refusal_429_96"] / row["ttft"] if row["ttft"] else float("nan")
        )
        first = row["first"].strftime("%H:%M:%S") if row["first"] else "-"
        last = row["last"].strftime("%H:%M:%S") if row["last"] else "-"
        out.append(
            "%s | %s | %s | %s | %d | %d | %d | %d | %d | %s | %d | %.0f"
            % (
                day,
                v["verdict"],
                first,
                last,
                row["lines"],
                row["ttft"],
                row["nonok"],
                row["refusal_429_96"],
                row["other_refusals"],
                ("%.2f" % ratio) if row["ttft"] else "n/a",
                row["request"],
                v["gap_minutes"],
            )
        )
    out.append(
        "(per 100 [ttft] is refusals per 100 requests that reached a first event, "
        "not a failure rate: a refused request writes no [ttft])"
    )
    out.append(
        "(only a `closed` row's ratio is comparable with another closed row; "
        "`open` = the day is not over, `holed` = a gap over %d min, "
        "`partial` = the corpus does not cover the whole day (its start: no line "
        "within %d min of 00:00Z; its end: no line within %d min of 24:00Z and "
        "no later line within %d min), "
        "`+holed` = both facts, "
        "`absent` = no line at all that day, between two days of the corpus: "
        "the whole day is the hole and no ratio is printed)" % (gap_minutes, EDGE_SLACK_MINUTES, EDGE_SLACK_MINUTES, gap_minutes)
    )
    # Printed only when the corpus holds a flagged line: a journal written
    # before #1566 reads exactly as it did (rule 6).
    total_sync = sum(row["ttft_sync"] for row in rows.values())
    if total_sync:
        out.append(
            "(%d [ttft] line(s) end `sync` (#1566): `stream:false` answers BUFFERED by "
            "this seat's own pipeline -- a LOCAL serving, never a relay. They stay in the "
            "[ttft] column and in the ratio's denominator; subtract them for what reached "
            "the hub. `[ttft]` minus `sync` = forwards + locally streamed servings, which "
            "the flag does not separate)" % total_sync
        )
    return "\n".join(out)


def as_json(rows, control, now, gap_minutes):
    days = []
    for day in sorted(rows):
        row = rows[day]
        v = verdict_for(day, row, now, gap_minutes)
        days.append(
            {
                "day": day,
                "verdict": v["verdict"],
                "absent": v["absent"],
                "comparable": v["comparable"],
                "coverage_full": v["coverage_full"],
                "start_covered": v["start_covered"],
                "end_covered": v["end_covered"],
                "holed": v["holed"],
                "first": row["first"].isoformat() if row["first"] else None,
                "last": row["last"].isoformat() if row["last"] else None,
                "lines": row["lines"],
                "ttft": row["ttft"],
                # (#1566) the `[ttft]` lines flagged `sync` -- local buffered
                # answers, already counted in `ttft`.
                "ttft_sync": row["ttft_sync"],
                "request": row["request"],
                "refusals": row["nonok"],
                "refusal_429_96": row["refusal_429_96"],
                "other_refusals": row["other_refusals"],
                "per_100_ttft": (
                    100.0 * row["refusal_429_96"] / row["ttft"] if row["ttft"] else None
                ),
                "max_gap_minutes": v["gap_minutes"],
                "max_gap_from": row["max_gap_at"].isoformat() if row["max_gap_at"] else None,
                "max_gap_to": row["gap_after"].isoformat() if row["gap_after"] else None,
                "gap_leaving_minutes": (
                    round(row["gap_leaving_s"] / 60.0, 1)
                    if row["gap_leaving_s"] is not None
                    else None
                ),
                "shapes": dict(row["shapes"]),
            }
        )
    return {
        "control": control,
        "days": days,
        "note": "per_100_ttft is not a failure rate; only a 'closed' row is comparable",
    }


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--log", help="journal dump (`docker logs -t <sidecar>`); stdin if absent")
    ap.add_argument("--since", help="first UTC day, YYYY-MM-DD (default: all)")
    ap.add_argument("--until", help="last UTC day, inclusive, YYYY-MM-DD (default: all)")
    ap.add_argument(
        "--gap-minutes",
        type=int,
        default=DEFAULT_GAP_MINUTES,
        help="a gap over this marks the day `holed` (default: %d)" % DEFAULT_GAP_MINUTES,
    )
    ap.add_argument("--json", action="store_true", help="emit the table as JSON")
    ap.add_argument(
        "--now",
        help="ISO-8601 UTC clock for the open/closed verdict (default: now)",
    )
    args = ap.parse_args(argv)

    if args.gap_minutes < 1:
        _err("bad argument: --gap-minutes must be >= 1")
        return 2
    since = args.since
    until = args.until
    for flag, value in (("--since", since), ("--until", until)):
        if value is None:
            continue
        try:
            dt.datetime.strptime(value, "%Y-%m-%d")
        except ValueError:
            _err("bad argument: %s must be YYYY-MM-DD" % flag)
            return 2
    if args.now:
        try:
            now = dt.datetime.fromisoformat(args.now.replace("Z", "+00:00"))
        except ValueError:
            _err("bad argument: --now must be an ISO-8601 instant")
            return 2
        if now.tzinfo is None:
            now = now.replace(tzinfo=dt.timezone.utc)
    else:
        now = dt.datetime.now(dt.timezone.utc)

    path = args.log or "(stdin)"
    try:
        if args.log:
            handle = open(args.log, "rb")
        else:
            handle = getattr(sys.stdin, "buffer", sys.stdin)
        try:
            rows, control = scan(_decoded_lines(handle))
        finally:
            if args.log:
                handle.close()
    except OSError as exc:
        _err("input unreadable: %s" % exc)
        return 1

    if since:
        rows = {d: r for d, r in rows.items() if d >= since}
    if until:
        rows = {d: r for d, r in rows.items() if d <= until}

    if args.json:
        print(json.dumps(as_json(rows, control, now, args.gap_minutes), indent=2))
    else:
        print(render(rows, control, now, args.gap_minutes, path))
    return 0


if __name__ == "__main__":
    sys.stdout.reconfigure(errors="replace")
    sys.exit(main())
