#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""lane-pulse.py -- the pulse of every lane, one aggregate line per closed day (#1337 point 3).

THE QUESTION THIS FILE SERVES
-----------------------------
The user asked (01/12) whether the drop in consumption is a MASTERY of costs
or lanes that are BLOCKED. The verdict needs two daily series nobody was
maintaining (#1337):

  1. the responses served per model family, per machine, per hour -- the
     lane-series store, fed by `lane-matrix.py` (points 1 and 2);
  2. the pulse of the lanes' cycles: DONE / BLOCKED / DEGRADED per day and
     per author -- THIS FILE (point 3).

The reading that crosses the two (point 4: "a lane silent for N hours that
was active over 48 h") belongs to `lane-daily-report.py` or
`fleet-dashboard.py`; `read` below serves it the second series.

WHAT THIS SCRIPT IS
-------------------
A RECORDER and a READER. It appends to a LOCAL file and prints what the file
holds. It never posts to a dashboard, arms a cron, or touches the store: the
census itself is the `roosync_dashboard` MCP call, made by the lane. The file
is never in git: it lives under `~/.claudish`.

WHY A DAY IS THE DIFFERENCE OF TWO WINDOWS (measured 14/12)
-----------------------------------------------------------
    roosync_dashboard(action:"census", aggregate:true,
                      tags:["DONE","BLOCKED","DEGRADED"], since:<instant>)

answers an ENVELOPE: `success`, `pgCensusWindow`, and a `censusCounts`
object -- `total`, `byTag`, `byDay`, `byDayTag`, `byAuthor`
(`machine:workspace` -> n) and `byDashboard` -- over the ARCHIVED rows
created at or after `since`. Two measured facts shape the protocol:

  * the aggregate carries NO author-by-day cross. `byAuthor` is cumulative
    over the window; `byDayTag` is per day but fleet-wide.
  * a same-day reading is worth nothing. Read at about 01:00Z on 14/12 with
    `since` = that midnight, the census answered `total: 0`: the day's cycles
    were still in the dashboards' live views. A row enters the census when
    its dashboard condenses, which a quiet dashboard does late or never -- so
    a same-day series would count the busy dashboards and mute the quiet
    lanes, the very ones the verdict is about.

So a closed day D is read as TWO windows, both read at the same pass:
`since` = D at midnight UTC, then `since` = D+1 at midnight UTC. The rows
created on D are the first count minus the second, per author as per tag:

    day D  =  census(since D 00:00Z)  -  census(since D+1 00:00Z)

Read at about 00:20Z on 14/12, the pair gave 335 - 0 for 13/12, equal to the
`byDayTag` of that day. `record` REFUSES anything that would write a line it
cannot vouch for (exit 2, no line):

  * a window that is not a UTC midnight, or an `--until` that is not the
    midnight 24 h after `--since` -- the day key must mean a day;
  * a second window that counts more than the first, or any label whose
    difference is negative -- the two readings do not nest: read them again;
  * a tag difference that differs from the day's own tally (`byDayTag[D]` of
    the first window), or a total that differs from `byDay[D]` -- the archive
    moved between the two readings: read the pair again;
  * a payload that is not the envelope the tool serves. `success` must BE
    true and `pgCensusWindow` must BE `complete` -- said, never assumed.
    The tool is fail-closed (an answer it could not serve is `success`
    false and carries no counts), so an envelope without `success`, without
    `pgCensusWindow` or without `censusCounts` is not an answer that says
    what it read. A bare counts object is refused for the same reason: it
    carries no proof (review 14/12: `{"censusCounts": {...}}` used to
    record a zero day, exit 0);
  * a payload that lacks one of the maps -- a missing map is not a zero --
    or whose map is not an object: `byDayTag: []` used to raise, exit 1
    (same review), where this contract promises a refusal;
  * a file that is not UTF-8 (the tool serves text).

A reading is a floor that only rises: rows of day D archived later raise the
next reading of D. That is why a pass re-reads the last few closed days, and
`read` keeps the LATEST reading of each day.

WHAT A LINE HOLDS (and never holds)
-----------------------------------
    {"pulse": 1, "at": "<UTC clock read at the write>", "since": "<D 00:00Z>",
     "until": "<D+1 00:00Z>", "total": n,
     "byTag": {"done": n, "blocked": n, "degraded": n},
     "byAuthor": {"machine:workspace": n, ...}}

Aggregates only: no message body, no message id, no client address, no key.
A label at 0 is left out: a lane absent from a day's `byAuthor` published
nothing counted that day. The file is written pure ASCII (`ensure_ascii`), so
no reader of it has to guess an encoding.

Usage
-----
    # one pass = for each of the last K closed days D (K = 3 is enough):
    #   two census calls, each answer saved to a file, then one record
    python -I scripts/lane-pulse.py record --since 2026-12-13T00:00:00Z \
        --until 2026-12-14T00:00:00Z --from w13.json --from-until w14.json

    python -I scripts/lane-pulse.py read                  # one line per day
    python -I scripts/lane-pulse.py read --days 7 --lane myia-po-2026:claudish
    python -I scripts/lane-pulse.py read --json

The file defaults to ~/.claudish/lane-pulse.jsonl; `--file` or the env var
CLAUDISH_LANE_PULSE_FILE moves it. Two seats running the same pass read the
same store and write the same series into two local files.

Exit codes: 0 done (an ABSENT file is reported as such, exit 0 -- no reading
is not a zero); 2 refused input. Nothing here exits 1 on purpose: the lane
decides what to act on.
"""
import argparse
import json
import os
import sys
from datetime import datetime, timedelta, timezone

PULSE = 1
ENV_FILE = "CLAUDISH_LANE_PULSE_FILE"
TAGS = ("done", "blocked", "degraded")


class Refused(Exception):
    """Input this script will not record or trust (exit 2)."""


def default_file(env=None):
    env = os.environ if env is None else env
    home = os.path.expanduser("~")
    return env.get(ENV_FILE) or os.path.join(home, ".claudish", "lane-pulse.jsonl")


def utc_stamp(dt=None):
    """`2026-12-14T00:35:12.345Z`, always UTC, always the same width."""
    dt = datetime.now(timezone.utc) if dt is None else dt.astimezone(timezone.utc)
    return dt.strftime("%Y-%m-%dT%H:%M:%S.") + "%03dZ" % (dt.microsecond // 1000)


def parse_instant(text, what):
    """A Z-suffixed ISO-8601 instant, or Refused."""
    if not isinstance(text, str):
        raise Refused("%s is not a string" % what)
    raw = text.strip()
    if not raw.endswith("Z"):
        raise Refused("%s must end with Z (UTC): %r" % (what, text))
    try:
        parsed = datetime.fromisoformat(raw[:-1] + "+00:00")
    except ValueError:
        raise Refused("%s is not an ISO-8601 instant: %r" % (what, text))
    return parsed


def _counts(value, what):
    """{label: non-negative integer}. A missing map is refused, never read as empty."""
    if not isinstance(value, dict):
        raise Refused("%s is not an object" % what)
    out = {}
    for key, count in value.items():
        if not isinstance(key, str) or not key:
            raise Refused("%s has an empty or non-string label" % what)
        if isinstance(count, bool) or not isinstance(count, int) or count < 0:
            raise Refused("%s[%r] is not a non-negative integer: %r" % (what, key, count))
        if count:
            out[key] = count
    return out


def load_window(payload, what):
    """One census answer: the counts of the rows created at or after its `since`.

    The answer is the envelope the tool serves, and nothing else. `success`,
    `pgCensusWindow` and `censusCounts` are read with `.get`, so an absent
    field reads as absent: the tool never serves a count without saying it
    read the whole window, and an answer that does not say it is refused."""
    if not isinstance(payload, dict):
        raise Refused("the census payload %s is not a JSON object" % what)
    if payload.get("success") is not True:
        bare = (" -- a bare counts object carries no proof: save the whole answer the tool serves"
                if "total" in payload and "byTag" in payload else "")
        raise Refused("the census %s did not succeed, or does not say so (`success` is %r, not "
                      "true)%s" % (what, payload.get("success"), bare))
    if payload.get("pgCensusWindow") != "complete":
        raise Refused("the census window %s is not complete (%r): a count over part of "
                      "the window is not a reading" % (what, payload.get("pgCensusWindow")))
    if "censusCounts" not in payload:
        raise Refused("the census payload %s has no censusCounts: the tool serves counts only "
                      "with a served window -- read the pair again" % what)
    counts = payload["censusCounts"]
    if not isinstance(counts, dict):
        raise Refused("censusCounts %s is not an object: %r" % (what, counts))
    total = counts.get("total")
    if isinstance(total, bool) or not isinstance(total, int) or total < 0:
        raise Refused("total %s is not a non-negative integer: %r" % (what, total))
    for name in ("byTag", "byAuthor", "byDay", "byDayTag"):
        if name not in counts:
            raise Refused("the census payload %s has no %s: a missing map is not a zero"
                          % (what, name))
        # The shape is checked BEFORE the map is read: a map that is not an
        # object is refused here, never an attribute error two lines later.
        if not isinstance(counts[name], dict):
            raise Refused("%s %s is not an object: %r" % (name, what, counts[name]))
    by_day = _counts(counts["byDay"], "byDay %s" % what)
    by_day_tag = {}
    for day, tags in counts["byDayTag"].items():
        by_day_tag[day] = _counts(tags, "byDayTag[%s] %s" % (day, what))
    return {
        "total": total,
        "byTag": _counts(counts["byTag"], "byTag %s" % what),
        "byAuthor": _counts(counts["byAuthor"], "byAuthor %s" % what),
        "byDay": by_day,
        "byDayTag": by_day_tag,
    }


def read_payload(path, what):
    try:
        with open(path, "r", encoding="utf-8-sig") as handle:
            text = handle.read()
    except OSError as exc:
        raise Refused("cannot read %s (%s): %s" % (path, what, exc))
    except UnicodeDecodeError as exc:
        raise Refused("the census payload %s is not UTF-8 (%s): the tool serves text -- save "
                      "the answer as served" % (what, exc))
    try:
        return json.loads(text)
    except ValueError as exc:
        raise Refused("the census payload %s is not JSON: %s" % (what, exc))


def day_of(since_text, until_text):
    """`YYYY-MM-DD`, or Refused: `since` a UTC midnight, `until` the next one."""
    since = parse_instant(since_text, "--since")
    until = parse_instant(until_text, "--until")
    if since.hour or since.minute or since.second or since.microsecond:
        raise Refused("--since must be a UTC midnight: %r" % since_text)
    if until - since != timedelta(days=1):
        raise Refused("--until must be the UTC midnight 24 h after --since: %r then %r"
                      % (since_text, until_text))
    return since.strftime("%Y-%m-%d")


def subtract(first, second):
    """First window minus second: the rows of the day between them. Any negative is Refused."""
    if second["total"] > first["total"]:
        raise Refused("the second window counts more rows than the first (%d > %d): the two "
                      "readings do not nest -- read the pair again"
                      % (second["total"], first["total"]))
    out = {"total": first["total"] - second["total"]}
    for name in ("byTag", "byAuthor"):
        out[name] = {}
        for label in sorted(set(first[name]) | set(second[name])):
            delta = first[name].get(label, 0) - second[name].get(label, 0)
            if delta < 0:
                raise Refused("%s[%r] counts more rows in the second window than in the first "
                              "(%d > %d): the two readings do not nest -- read the pair again"
                              % (name, label, second[name].get(label, 0),
                                 first[name].get(label, 0)))
            if delta:
                out[name][label] = delta
    return out


def record(args):
    """Append one line: a closed day, read as two windows. Returns the line written."""
    first = load_window(read_payload(args.from_file, "(--from)"), "(--from)")
    second = load_window(read_payload(args.from_until, "(--from-until)"), "(--from-until)")
    day = day_of(args.since, args.until)
    line = {"pulse": PULSE, "since": args.since.strip(), "until": args.until.strip()}
    if args.at:
        line["at"] = _stamp(parse_instant(args.at, "--at"))
    else:
        line["at"] = utc_stamp()
    line.update(subtract(first, second))
    # The day's own tally, read in the FIRST window, is the control: the two
    # answers must have been read over the same archive.
    if line["byTag"] != first["byDayTag"].get(day, {}):
        raise Refused("the tag difference %r differs from the day's own tally %r: the archive "
                      "moved between the two readings -- read the pair again"
                      % (line["byTag"], first["byDayTag"].get(day, {})))
    if line["total"] != first["byDay"].get(day, 0):
        raise Refused("the total difference %d differs from the day's own tally %d: the archive "
                      "moved between the two readings -- read the pair again"
                      % (line["total"], first["byDay"].get(day, 0)))
    return append_line(args.file, line)


def append_line(path, line):
    """One write, one line, pure ASCII. Never rewrites a line already there."""
    parent = os.path.dirname(os.path.abspath(path))
    os.makedirs(parent, exist_ok=True)
    text = json.dumps(line, sort_keys=True, ensure_ascii=True, separators=(",", ":"))
    text.encode("ascii")  # a line that is not ASCII is refused before anything is written
    with open(path, "a", encoding="utf-8", newline="\n") as handle:
        handle.write(text + "\n")
    return line


def read_file(path):
    """(readings, malformed) -- every parseable line, and the line numbers of the others."""
    readings = []
    malformed = []
    if not os.path.exists(path):
        return readings, malformed
    with open(path, "r", encoding="utf-8", errors="replace") as handle:
        for number, raw in enumerate(handle, 1):
            raw = raw.strip()
            if not raw:
                continue
            try:
                line = json.loads(raw)
                if not isinstance(line, dict):
                    raise ValueError("not an object")
                reading = {
                    "at": parse_instant(line.get("at"), "at"),
                    "since": parse_instant(line.get("since"), "since"),
                    "until": parse_instant(line.get("until"), "until"),
                    "total": line.get("total"),
                    "byTag": _counts(line.get("byTag"), "byTag"),
                    "byAuthor": _counts(line.get("byAuthor"), "byAuthor"),
                }
                if isinstance(reading["total"], bool) or not isinstance(reading["total"], int) \
                        or reading["total"] < 0:
                    raise ValueError("total is not a non-negative integer")
            except (ValueError, Refused) as exc:
                malformed.append((number, str(exc)))
                continue
            readings.append(reading)
    return readings, malformed


def last_per_day(readings):
    """The last reading of each day named by `since`, in day order. A day with no
    reading has no entry: silence is not a zero."""
    best = {}
    per_day = {}
    for reading in readings:
        day = reading["since"].strftime("%Y-%m-%d")
        per_day[day] = per_day.get(day, 0) + 1
        chosen = best.get(day)
        if chosen is None or reading["at"] > chosen["at"]:
            best[day] = reading
    return [{"day": day, "readings": per_day[day], "reading": best[day]}
            for day in sorted(best)]


def _stamp(dt):
    return dt.strftime("%Y-%m-%dT%H:%M:%S.") + "%03dZ" % (dt.microsecond // 1000)


def read(args):
    """Print what the file holds. Returns 0, or raises Refused (exit 2) for a refused ask."""
    if args.days < 0:
        raise Refused("--days must be a non-negative number of days: %r" % args.days)
    path = args.file
    readings, malformed = read_file(path)
    days = last_per_day(readings)
    if args.days:
        days = days[-args.days:]
    view = {
        "file": path,
        "absent": not os.path.exists(path),
        "readings": len(readings),
        "malformed": len(malformed),
        "days": [],
    }
    for item in days:
        reading = item["reading"]
        entry = {
            "day": item["day"],
            "readings": item["readings"],
            "at": _stamp(reading["at"]),
            "since": _stamp(reading["since"]),
            "until": _stamp(reading["until"]),
            "total": reading["total"],
            "byTag": reading["byTag"],
            "byAuthor": reading["byAuthor"],
        }
        if args.lane:
            entry["lane"] = args.lane
            entry["lane_count"] = reading["byAuthor"].get(args.lane)
        view["days"].append(entry)
    for number, reason in malformed[:5]:
        print("line %d of %s skipped (malformed): %s" % (number, path, reason), file=sys.stderr)
    if args.json:
        print(json.dumps(view, sort_keys=True, ensure_ascii=True))
        return 0
    if not days:
        state = "absent" if view["absent"] else "empty"
        print("no reading in %s (%s) -- nothing measured yet" % (path, state))
    for entry in view["days"]:
        known = [name for name in TAGS if name in entry["byTag"]]
        tags = "  ".join("%s=%d" % (name, entry["byTag"][name]) for name in known)
        if len(entry["byTag"]) > len(known):
            tags += "  other-tags=%d" % (len(entry["byTag"]) - len(known))
        lanes = "  lanes=%d" % len(entry["byAuthor"])
        if args.lane:
            count = entry["lane_count"]
            lanes += "  lane=%s %s" % (args.lane, "absent" if count is None else str(count))
        print("%s  readings=%d  last=%s  total=%d  %s%s"
              % (entry["day"], entry["readings"], entry["at"], entry["total"], tags, lanes))
    if malformed:
        print("%d malformed line(s) skipped in %s" % (len(malformed), path))
    print("%d reading(s), %d day(s), %d malformed" % (len(readings), len(days), len(malformed)))
    return 0


def build_parser():
    parser = argparse.ArgumentParser(
        prog="lane-pulse.py",
        description="Record or read the per-lane pulse: one aggregate line per closed day.")
    commands = parser.add_subparsers(dest="command", metavar="{record,read}")
    record_parser = commands.add_parser(
        "record", help="append one closed day, read as two census windows")
    record_parser.add_argument("--since", required=True,
                               help="the day's first instant: a UTC midnight (ISO-8601, Z)")
    record_parser.add_argument("--until", required=True,
                               help="the next UTC midnight, 24 h later (ISO-8601, Z)")
    record_parser.add_argument("--from", dest="from_file", required=True,
                               help="file holding the census answer read with since=<--since>")
    record_parser.add_argument("--from-until", dest="from_until", required=True,
                               help="file holding the census answer read with since=<--until>")
    record_parser.add_argument("--file", default=None,
                               help="the pulse file (default: $%s, else ~/.claudish/lane-pulse.jsonl)"
                                    % ENV_FILE)
    record_parser.add_argument("--at", default=None,
                               help="the reading's clock, ISO-8601 Z (default: now, UTC). For pins.")
    read_parser = commands.add_parser("read", help="print the last reading of each day")
    read_parser.add_argument("--days", type=int, default=0,
                             help="keep only the N most recent days (default: all)")
    read_parser.add_argument("--lane", default=None,
                             help="machine:workspace -- add that lane's count to each day")
    read_parser.add_argument("--json", action="store_true", help="print the view as JSON")
    read_parser.add_argument("--file", default=None, help="the pulse file")
    return parser


def main(argv=None):
    argv = list(sys.argv[1:] if argv is None else argv)
    args = build_parser().parse_args(argv)
    if not args.command:
        print("a command is required: record or read", file=sys.stderr)
        return 2
    args.file = args.file or default_file()
    try:
        if args.command == "record":
            line = record(args)
            print("recorded day=%s at=%s total=%d lanes=%d -> %s"
                  % (line["since"][:10], line["at"], line["total"],
                     len(line["byAuthor"]), args.file))
            return 0
        return read(args)
    except Refused as exc:
        print("refused: %s" % exc, file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main())
