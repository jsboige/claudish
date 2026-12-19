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

TWO KINDS OF LINE ARE NOT A HEADER WAIT — counted apart, never in a median:
  * A ` sync` LINE (#1566: the flag is the LAST token of the line). Labelled
    `relay` it is a forwarded `stream:false` request (`/compact` is the caller):
    the hub sends its headers once the whole answer is collected, so `headers=`
    holds the GENERATION (119 to 306 s measured on 08/12), not a queue wait.
    Labelled by a parser (`openai`, `anthropic`, `responses`) it was served
    LOCALLY — in an AUTONOMOUS episode, or after the relay's header deadline
    (#1209) — and is not a forwarded request at all: its `model=` is the local
    concrete. The same split as scripts/sidecar-refusal-series.py.
  * A LINE WITHOUT A LATENCY (`headers=-1ms`): there is nothing to read.
Both are counted on the header line and named on their bucket's row.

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
    an episode is dropped, and counted, whatever kind of line it is.
  * THE SEAT IS THE CALLER'S. The same `[ttft]` lines read on a HUB measure
    `ComposedHandler.handle()` start -> upstream headers (the per-transport
    limiter wait included): another thing, one hop earlier.
  * AN HOUR WITH NO LINE IS NOT A ZERO. It prints `n=0 (no line read: not a
    zero)` and is LISTED only when both --since and --until are given. An hour
    whose lines are all of the two kinds above prints `n=0 (no header wait
    read: not a zero)` with what it holds.

DEFINITIONS (the ones the published series used): median = the UPPER median
(v[n // 2]); p90 = v[min(n - 1, int(n * 0.9))]; `ge6s` = lines at >= 6 000 ms;
the regime of a bucket = `slow` (median >= 30 s), `fast` (< 6 s), `mid` between.
A bucket is `--bucket` minutes cut from each day's midnight, at any width: the
rows and the lines are cut by ONE rule, and a bucket never straddles midnight.
A line of the window lands in ONE class, read on EVERY `[ttft]` line whatever
its model: `dropped` (stamped inside an episode: how much of the window another
server served), then `sync` (`relay buffered` or `local`), `without latency`,
`other model` (not in --models), and at last a header wait. The header line adds
them up: kept = header waits + sync + without latency + other model.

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
# QUOTES such a line does not match (it carries the quote mark first). Group 1 is
# the label (`relay` on a buffered forward, a parser otherwise), group 3 the
# latency, -1 when it was not measured.
LINE = re.compile(r"^\S+[ \t]+\[ttft\] (\S+) model=(\S+) reqN=\d+ headers=(-?\d+)ms")
# the #1566 flag: the bare ` sync` token, LAST on the line
SYNC = re.compile(r"[ \t]sync[ \t\r]*$")
# a `[ttft]` line that BEGINS the line carries no timestamp at all
UNDATED = re.compile(r"^\[ttft\] ")
EMPTY = "n=0 (no line read: not a zero)"
EMPTY_NAMED = "n=0 (no header wait read: not a zero)"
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


def bucket_key(ts, width):
    """The bucket that holds a `YYYY-MM-DDTHH:MM:SS` stamp: `YYYY-MM-DDTHH:MM`.

    `width`-minute slices cut from the day's midnight, so a bucket never
    straddles midnight, whatever the width (45, 100, 120: all key alike).
    """
    minute = int(ts[11:13]) * 60 + int(ts[14:16])
    start = minute - minute % width
    return f"{ts[:10]}T{start // 60:02d}:{start % 60:02d}"


def bucket_labels(since, until, width):
    """Every bucket label from the one that holds --since to --until (exclusive),
    cut by the rule of bucket_key(): a label is always the key of its own lines."""
    labels = []
    cur = bucket_key(since.strftime("%Y-%m-%dT%H:%M:%S"), width)
    end = until.strftime("%Y-%m-%dT%H:%M")
    while cur < end:
        labels.append(cur)
        day, hm = cur.split("T")
        minute = int(hm[:2]) * 60 + int(hm[3:]) + width
        if minute < 1440:
            cur = f"{day}T{minute // 60:02d}:{minute % 60:02d}"
        else:
            cur = (datetime.strptime(day, "%Y-%m-%d") + timedelta(days=1)).strftime("%Y-%m-%d") + "T00:00"
    return labels


def read(lines, models, since, until, episodes, width=60):
    """The whole reading, from an iterable of lines: a pure function of what it is given.

    `episodes` = [(start, end)]. Returns (values per model, buckets, aside per
    bucket, counters, first, last). A line of the window lands in ONE class, in
    this order: dropped (inside an episode), sync (relay buffered / local),
    without latency, other model, header wait. `aside` is what a bucket holds
    besides header waits, every model included.
    """
    values = {m: [] for m in models}
    buckets = defaultdict(list)
    aside = defaultdict(lambda: {"sync": 0, "no_latency": 0})
    counts = {"lines": 0, "kept": 0, "waits": 0, "sync_relay": 0, "sync_local": 0,
              "no_latency": 0, "other_model": 0, "dropped": 0, "undated": 0}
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
        model, wait = m.group(2), int(m.group(3))
        key = bucket_key(ts, width)
        if SYNC.search(line):
            counts["sync_relay" if m.group(1) == "relay" else "sync_local"] += 1
            aside[key]["sync"] += 1
            continue
        if wait < 0:
            counts["no_latency"] += 1
            aside[key]["no_latency"] += 1
            continue
        if model not in values:
            counts["other_model"] += 1
            continue
        counts["waits"] += 1
        values[model].append(wait)
        buckets[key].append((model, wait))
    return values, buckets, aside, counts, first, last


def aside_text(counts, has_waits):
    """What a bucket holds besides header waits; '' when it holds nothing else
    (`counts` is None for a bucket no such line stamped)."""
    counts = counts or {"sync": 0, "no_latency": 0}
    named = ", ".join(f"{counts[k]} {word}"
                      for k, word in (("sync", "sync"), ("no_latency", "without latency")) if counts[k])
    if not named:
        return ""
    return f" [not header waits: {named}]" if has_waits else f" [its lines: {named}]"


def main(argv=None):
    ap = argparse.ArgumentParser(prog="relay-ttft-series.py")
    ap.add_argument("log", help="a `docker logs -t <container>` dump (or the reader's TSV form)")
    ap.add_argument("--since")
    ap.add_argument("--until")
    ap.add_argument("--models", default="claude-sonnet-5-5,claude-haiku-5-5")
    ap.add_argument("--bucket", type=int, default=60,
                    help="minutes per row (default 60), cut from each day's midnight")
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
            values, buckets, aside, counts, first, last = read(
                fh, models, a.since or "", a.until or "", episodes, a.bucket)
    except OSError as exc:
        print(f"dump unreadable: {exc}", file=sys.stderr)
        return 1

    since_txt = a.since or (first + "Z" if first else "(no dated line)")
    until_txt = a.until or (last + "Z" if last else "(no dated line)")
    sync = counts["sync_relay"] + counts["sync_local"]
    print(f"log lines={counts['lines']} kept [ttft]={counts['kept']} = header waits {counts['waits']} "
          f"+ sync {sync} (relay buffered={counts['sync_relay']}, local={counts['sync_local']}) "
          f"+ without latency={counts['no_latency']} + other model={counts['other_model']} "
          f"| dropped inside an AUTONOMOUS episode={counts['dropped']} undated={counts['undated']} "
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
    named = 0
    for label, waits in rows:
        extra = aside_text(aside.get(label), bool(waits))
        # a bucket whose lines are all of the two other kinds says what it holds
        text = (EMPTY_NAMED + extra) if (extra and not waits) else (stat(waits) + extra)
        named += 1 if extra else 0
        print(label + "Z", text)
    if named:
        print("--- in brackets: the bucket's lines that are not header waits "
              "(` sync` #1566, or without latency), every model")
    if labels:
        print("--- every bucket between --since and --until is listed, the empty ones included")
    else:
        print("--- buckets without a timed [ttft] line are NOT listed: "
              "give both --since and --until to name them")
    for day in sorted(per_day):
        d = per_day[day]
        print(f"{day} buckets={d['buckets']:2d} slow={d['slow']:2d} mid={d['mid']:2d} "
              f"fast={d['fast']:2d} empty={d['empty']:2d}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
