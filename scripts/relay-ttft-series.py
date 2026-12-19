#!/usr/bin/env python3
"""relay-ttft-series.py — the header wait of FORWARDED requests, per hour, on ONE seat.

WHY THIS EXISTS (measured 2026-12-13 -> 12-19, relay seat po-2026, #1808): "is
sonnet slow right now?" was answered by hand for 160 hours in a row, each time
by a scratch script that lived outside the repo. From that seat the sonnet
header wait switches by WHOLE HOURS between ~1 s and 279 s (78 of 160 hours at
>= 30 s). The hub-side reading of 19/12 names the cause — the hub's own FIFO
queue in front of `gc@glm-5.4` — and the effect of a change there is read HERE,
one hop later, on the seats that wait.

ONE LINE = ONE REQUEST THAT REACHED A FIRST USEFUL EVENT. On a relay seat:

    <ts>   [ttft] anthropic model=claude-sonnet-5-5 reqN=24865 headers=5210ms firstEvent=0ms total=5210ms

`headers=` = ms between the relay's forward and the hub's response headers:
generation time excluded; everything queued before the first byte included.

WHAT IT CANNOT SEE — say so with the figure:
  * NOT A POPULATION OF REQUESTS. A relayed 4xx/5xx writes no `[ttft]` line:
    refusals and failures are not counted, so an hour that refuses more reads
    FASTER than it served.
  * NOT THE CAUSE. One slow hour is one figure for a hub queue, a wall, a stall.
  * A WALLED HOUR IS FAST FOR ANOTHER REASON. While z.ai's 5 h wall is up the
    hub serves sonnet from its cascade (Qwen 1214 at ~2 s on 18/12 22-23Z): the
    median drops because ANOTHER MODEL served. The script does not read the
    wall: cut the series there, or say it beside the figure.
  * AN AUTONOMOUS EPISODE IS ANOTHER SERVER. Inside one the line carries the
    LOCAL concrete, not the requested id. Pass `--episodes` — the `--json` of
    scripts/relay-episodes.py over the same dump — and every line stamped inside
    an episode is dropped, and counted.
  * THE SEAT IS THE CALLER'S. The same `[ttft]` lines read on a HUB measure
    `ComposedHandler.handle()` start -> upstream headers (the per-transport
    limiter wait included): another thing, one hop earlier.
  * AN HOUR WITH NO LINE IS NOT A ZERO. It prints `n=0 (no line read: not a
    zero)` and is LISTED only when both --since and --until are given.

DEFINITIONS (the ones the published series used): median = the UPPER median
(v[n // 2]); p90 = v[min(n - 1, int(n * 0.9))]; `ge6s` = lines at >= 6 000 ms;
the regime of a bucket = `slow` (median >= 30 s), `fast` (< 6 s), `mid` between.
The two counters of the header line (`kept`, `dropped`) are read on EVERY
`[ttft]` line of the window, whatever its model: `dropped` is how much of the
window another server served.

Usage (dump ONCE, never `docker logs --since/--tail`):

    docker logs -t claudish-proxy > dump.log
    python -I scripts/relay-ttft-series.py dump.log --since 2026-12-19T00:00:00 --until 2026-12-19T05:00:00
    python -I scripts/relay-ttft-series.py dump.log --since ... --until ... --episodes episodes.json

`--since` (inclusive) and `--until` (exclusive) are read on the timestamp's
first characters, UTC: a date alone (`2026-12-19`) means midnight, a date and
hour (`2026-12-19T00`) means :00:00. Exit: 0 produced, 1 unreadable dump or
episode file, 2 bad argument.
"""
from __future__ import annotations

import argparse
import json
import re
import sys
from collections import defaultdict
from datetime import datetime, timedelta

TS = re.compile(r"^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})")
# the exact shape ttft-logger writes after the timestamp: a captured body that
# QUOTES such a line does not match (it carries the quote mark first).
LINE = re.compile(r"^\S+[ \t]+\[ttft\] \S+ model=(\S+) reqN=\d+ headers=(\d+)ms")
# a `[ttft]` line that BEGINS the line carries no timestamp at all
UNDATED = re.compile(r"^\[ttft\] ")
EMPTY = "n=0 (no line read: not a zero)"
REGIMES = ("slow", "mid", "fast")
MAX_BUCKETS = 10000


def median_ms(values):
    values = sorted(values)
    return values[len(values) // 2]


def regime(values):
    med = median_ms(values) / 1000
    return "slow" if med >= 30 else ("fast" if med < 6 else "mid")


def stat(values):
    if not values:
        return EMPTY
    values = sorted(values)
    n = len(values)
    ge6 = sum(1 for x in values if x >= 6000)
    return (
        f"n={n:5d} med={median_ms(values) / 1000:7.1f}s "
        f"p90={values[min(n - 1, int(n * 0.9))] / 1000:7.1f}s "
        f"max={values[-1] / 1000:7.1f}s ge6s={ge6}/{n} ({100 * ge6 / n:.1f}%)"
    )


def parse_bound(text, name):
    """A --since/--until value -> naive UTC datetime; raises ValueError naming the bound."""
    m = re.match(r"^(\d{4}-\d{2}-\d{2})(?:T(\d{2})(?::(\d{2})(?::(\d{2}))?)?)?$", text)
    if not m:
        raise ValueError(f"{name}: not a UTC bound (YYYY-MM-DD[Thh[:mm[:ss]]]): {text!r}")
    day, hh, mm, ss = m.groups()
    try:
        return datetime(int(day[:4]), int(day[5:7]), int(day[8:10]),
                        int(hh or 0), int(mm or 0), int(ss or 0))
    except ValueError as exc:
        raise ValueError(f"{name}: {exc}") from exc


def bucket_labels(since, until, width):
    """Every bucket label from since (floored to the width) to until (exclusive)."""
    labels = []
    cur = since.replace(minute=since.minute - since.minute % width, second=0)
    while cur < until:
        labels.append(cur.strftime("%Y-%m-%dT%H:%M"))
        cur += timedelta(minutes=width)
    return labels


def read(lines, models, since, until, episodes, width=60):
    """The whole reading, from an iterable of lines: a pure function of what it is given.

    `episodes` = [(start, end)]. Returns (values per model, buckets, counters, first, last).
    """
    values = {m: [] for m in models}
    buckets = defaultdict(list)
    counts = {"lines": 0, "kept": 0, "dropped": 0, "undated": 0}
    first = last = ""
    for line in lines:
        counts["lines"] += 1
        dated = TS.match(line)
        if dated:
            if not first:
                first = dated.group(1)
            last = dated.group(1)
        if "[ttft]" not in line:
            continue
        m = LINE.match(line)
        if not m:
            if UNDATED.match(line):
                counts["undated"] += 1
            continue
        ts = dated.group(1)
        if since and ts < since:
            continue
        if until and ts >= until:
            continue
        if any(s <= line[:len(s) - 1] < e for s, e in episodes):
            counts["dropped"] += 1
            continue
        counts["kept"] += 1
        wait = int(m.group(2))
        model = m.group(1)
        if model not in values:
            continue
        values[model].append(wait)
        # a bucket is keyed on the minutes of the line's own timestamp
        hh, mn = int(ts[11:13]), int(ts[14:16])
        buckets[f"{ts[:11]}{hh:02d}:{mn - mn % width:02d}"].append((model, wait))
    return values, buckets, counts, first, last


def main(argv=None):
    ap = argparse.ArgumentParser(prog="relay-ttft-series.py")
    ap.add_argument("log", help="a `docker logs -t <container>` dump (or the reader's TSV form)")
    ap.add_argument("--since")
    ap.add_argument("--until")
    ap.add_argument("--models", default="claude-sonnet-5-5,claude-haiku-5-5")
    ap.add_argument("--bucket", type=int, default=60, help="minutes per row (default 60)")
    ap.add_argument("--table-model", default="claude-sonnet-5-5")
    ap.add_argument("--episodes", help="scripts/relay-episodes.py --json over the same dump")
    ap.add_argument("--no-table", action="store_true")
    a = ap.parse_args(argv)

    models = [m for m in a.models.split(",") if m]
    if a.bucket <= 0:
        print("--bucket: positive minutes, got %d" % a.bucket, file=sys.stderr)
        return 2
    if a.table_model not in models:
        print("--table-model %s is not among --models %s" % (a.table_model, a.models), file=sys.stderr)
        return 2
    try:
        since = parse_bound(a.since, "--since") if a.since else None
        until = parse_bound(a.until, "--until") if a.until else None
    except ValueError as exc:
        print(exc, file=sys.stderr)
        return 2
    if since and until and since >= until:
        print("--since must be before --until", file=sys.stderr)
        return 2
    labels = []
    if since and until:
        labels = bucket_labels(since, until, a.bucket)
        if len(labels) > MAX_BUCKETS:
            print("window too wide: %d buckets of %d min (max %d)" % (len(labels), a.bucket, MAX_BUCKETS),
                  file=sys.stderr)
            return 2
    episodes = []
    if a.episodes:
        try:
            with open(a.episodes, encoding="utf-8") as fh:
                episodes = [(e["start"], e["end"]) for e in json.load(fh)["episodes"]]
        except (OSError, ValueError, KeyError, TypeError) as exc:
            print(f"episodes file unreadable: {type(exc).__name__}: {exc}", file=sys.stderr)
            return 1
    try:
        with open(a.log, encoding="utf-8", errors="replace") as fh:
            values, buckets, counts, first, last = read(
                fh, models, a.since or "", a.until or "", episodes, a.bucket)
    except OSError as exc:
        print(f"dump unreadable: {exc}", file=sys.stderr)
        return 1

    since_txt = a.since or (first + "Z" if first else "(no dated line)")
    until_txt = a.until or (last + "Z" if last else "(no dated line)")
    print(f"log lines={counts['lines']} kept [ttft]={counts['kept']} "
          f"dropped inside an AUTONOMOUS episode={counts['dropped']} undated={counts['undated']} "
          f"dump first={first}Z last={last}Z")
    print(f"window read: {since_txt} -> {until_txt} "
          "(a relayed 4xx/5xx writes no [ttft]: not counted)")
    for model in models:
        print(f"{model:18s}", stat(values[model]))
    if a.no_table:
        return 0

    per_day = defaultdict(lambda: {"buckets": 0, "empty": 0, "slow": 0, "mid": 0, "fast": 0})
    rows = []
    if labels:
        rows = [(label, [w for mo, w in buckets.get(label, []) if mo == a.table_model]) for label in labels]
    else:
        rows = [(label, [w for mo, w in waits if mo == a.table_model]) for label, waits in sorted(buckets.items())]
    for label, waits in rows:
        day = per_day[label[:10]]
        day["buckets"] += 1
        if waits:
            day[regime(waits)] += 1
        else:
            day["empty"] += 1
    print(f"--- buckets of {a.bucket} min for {a.table_model}, "
          f"by regime of the bucket median (slow >= 30 s, fast < 6 s, mid between)")
    for label, waits in rows:
        print(label + "Z", stat(waits))
    if labels:
        print("--- every bucket between --since and --until is listed, the empty ones included")
    else:
        print("--- buckets without a line are NOT listed: give both --since and --until to name them")
    for day in sorted(per_day):
        d = per_day[day]
        print(f"{day} buckets={d['buckets']:2d} slow={d['slow']:2d} mid={d['mid']:2d} "
              f"fast={d['fast']:2d} empty={d['empty']:2d}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
