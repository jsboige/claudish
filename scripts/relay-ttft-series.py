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

WHICH LINES ARE READ — A ROLE, NOT A VERSION (#1933). Client settings carry
the ROLE (`claude-sonnet`, user 13/11), so a default that names a version
finds nothing on an up-to-date seat. Measured on the hub's usage ledger, seat
po-2026, role sonnet: `claude-sonnet-5-5` is on every hour of 22/12 00-13Z and
on none from 14Z — `claude-sonnet` is. The default selection is the ROLE,
then: `--roles` (default `claude-sonnet,claude-haiku`) reads every id that
names one of them (role_of(): the role's name, that name with a bracketed
suffix such as `[1m]`, any version of it) as ONE line of the summary, and the
table reads the role `--table-model` names (`claude-sonnet`). The summary
lines and the table header name the ids that were counted, with their lines.
`--models a,b` keeps the reading by exact ids.

INPUT FORMS, found on each line (scripts/relay-episodes.py reads the same two):
  * `docker logs -t <container>`:  `<ts><blank><text>`
  * the reader's TSV:              `<ts><TAB>source<TAB><text>` — what
    `scripts/local-log-reader.py --emit` writes, the form that reads a
    `local`-driver corpus past the holes where `docker logs` stops.
The file is UTF-8 (a leading BOM stripped) or UTF-16 (what PowerShell 5.1 `>`
writes), read on its first two bytes. A dump taken WITHOUT `-t` carries no
stamp: no line can be placed in an hour. It is still counted — every marker
line is `undated` — and the header line says so.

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

EVERY LINE THAT HOLDS THE WORD `[ttft]` IS COUNTED, IN ONE CLASS. The header
line opens with the account: `ttft looks=L = kept + dropped + out of the window
+ undated + unparsed`. `undated` is a marker line with no stamp; `unparsed` is
a line the shape rule does not read — a captured body that QUOTES a marker
line, or a marker the producer no longer writes as it did. An instrument that
reads nothing must say so (the rule of scripts/sidecar-refusal-series.py).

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
  * AN HOUR WITH NO HEADER WAIT OF THE TABLE MODEL IS NOT A ZERO. Three rows,
    three texts. No `[ttft]` line of the window stamped in the bucket:
    `n=0 (no line read: not a zero)`. Lines stamped there and none of them a
    header wait of the table model: `n=0 (no header wait of <table model> read:
    not a zero) [its lines: ...]`, the bracket naming another model's header
    waits, ` sync`, without latency, or dropped inside an episode. A model's
    summary line follows the same rule: `no line read` only when the window
    read none. Header waits
    of the table model and other lines too: the figure, then
    `[not header waits: ...]`. The day line's `empty` counts the first two
    kinds, for the table model.
  * A WINDOW WITH LINES AND NO HEADER WAIT OF A SELECTED ROLE NAMES THE IDS IT
    READ (#1933). One line per such role, under the summary lines: `--- the
    window read 3 [ttft] line(s) and none is a header wait of claude-sonnet:
    ids read: claude-opus-5-5=3`. The seat asked another model, or the client
    changed the id it sends: the line says which.
  * THE FIRST AND LAST ROWS OF A WINDOW CAN BE PARTIAL. A bucket is cut from
    midnight, the window where --since and --until fall: the row holds the
    window's part of the bucket and nothing else. A line under the table names
    the buckets a bound cuts (only when both bounds are given).

DEFINITIONS (the ones the published series used): median = the UPPER median
(v[n // 2]); p90 = v[min(n - 1, int(n * 0.9))]; `ge6s` = lines at >= 6 000 ms;
the regime of a bucket = `slow` (median >= 30 s), `fast` (< 6 s), `mid` between.
A bucket is `--bucket` minutes cut from each day's midnight, at any width: the
rows and the lines are cut by ONE rule, and a bucket never straddles midnight.
A line of the window lands in ONE class, read on EVERY `[ttft]` line whatever
its model: `dropped` (stamped inside an episode: how much of the window another
server served), then `sync` (`relay buffered` or `local`), `without latency`,
`other model` (not selected: not one of --models, or naming none of --roles),
and at last a header wait. The header line adds them up: kept = header waits +
sync + without latency + other model.

Usage (dump ONCE, never `docker logs --since/--tail`):

    docker logs -t claudish-proxy > dump.log
    python -I scripts/relay-ttft-series.py dump.log --since 2026-12-19T00:00:00 --until 2026-12-19T05:00:00
    python -I scripts/relay-ttft-series.py dump.log --since ... --until ... --episodes episodes.json
    python -I scripts/relay-ttft-series.py dump.log --models claude-sonnet-5-5,claude-haiku-5-5   (exact ids)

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
from collections import defaultdict, namedtuple
from datetime import datetime, timedelta

# `docker logs -t <container>`: the stamp (group 1 = its first 19 characters,
# group 2 = the fraction and `Z` as written), ONE blank, the text — the text is
# returned whole, the producer's indentation included
DOCKER_TS_RE = re.compile(r"^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})((?:\.\d+)?Z?)(?:[ \t]|$)")
# scripts/local-log-reader.py --emit: `ts<TAB>source<TAB><text>`, the stamp alone in its column
TSV_TS_RE = re.compile(r"^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})((?:\.\d+)?Z?)$")
# the exact shape ttftMarkerLine writes (handlers/shared/traffic-markers.ts):
# the producer INDENTS it by two spaces, so the rule admits any indentation at
# the start of the text. A captured body that QUOTES such a line does not match
# (it carries its own prefix first). Group 1 is the label (`relay` on a buffered
# forward, a parser otherwise), group 3 the latency, -1 when it was not measured.
LINE = re.compile(r"^[ \t]*\[ttft\] (\S+) model=(\S+) reqN=\d+ headers=(-?\d+)ms")
# the #1566 flag: the bare ` sync` token, LAST on the line
SYNC = re.compile(r"[ \t]sync[ \t\r]*$")
# a timestamp as either input writes it: the fraction optional, `Z` optional
MOMENT_RE = re.compile(r"^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}:\d{2})(?:\.(\d{1,9}))?Z?$")
EMPTY = "n=0 (no line read: not a zero)"
UTF16_BOMS = (b"\xff\xfe", b"\xfe\xff")
MAX_BUCKETS = 10000
# an id that names a ROLE (#1933): the role's own name (`claude-sonnet`), that
# name followed by a version (`claude-sonnet-5-5`), each with or without a
# bracketed suffix (`claude-sonnet[1m]`). Read on the WHOLE id: an id that
# merely starts like one (`claude-sonnetx`) names no role. A version is
# whatever follows the role after `-`: none is enumerated, so the next one
# does not break the selection.
ROLE_ID_RE = re.compile(r"^claude-(opus|sonnet|haiku|fable)(?:-[^[ \t]+)?(?:\[[^ \t]+\])?$")
ROLE_NAMES = ("claude-opus", "claude-sonnet", "claude-haiku", "claude-fable")
DEFAULT_ROLES = ("claude-sonnet", "claude-haiku")

Reading = namedtuple("Reading", "values buckets aside counts first last found seen")


def role_of(model):
    """The role a request id names (`claude-sonnet`, `claude-haiku`, ...), or
    None when it names none (ROLE_ID_RE)."""
    m = ROLE_ID_RE.match(model)
    return "claude-" + m.group(1) if m else None


def ids_text(counts):
    """`id=count` per id, the most counted first then by name — what a
    selection read; `none` when it read no id."""
    if not counts:
        return "none"
    return ", ".join(f"{model}={n}" for model, n in sorted(counts.items(), key=lambda kv: (-kv[1], kv[0])))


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


def empty_named(table_model):
    """The row of a bucket that holds lines and no header wait of the table model."""
    return f"n=0 (no header wait of {table_model} read: not a zero)"


def split_line(line):
    """(stamp | None, raw stamp, text) for either input form, read on the line.

    `stamp` is the first 19 characters of the timestamp (the window and the
    bucket are read on them), `raw` the timestamp as written (the episodes are).
    Both are None/'' for a line that carries none: a dump taken without `-t`,
    or a line `docker logs` split.
    """
    if "\t" in line:
        parts = line.rstrip("\r\n").split("\t", 2)
        if len(parts) == 3:
            found = TSV_TS_RE.match(parts[0])
            if found:
                return found.group(1), parts[0], parts[2]
    found = DOCKER_TS_RE.match(line)
    if found:
        return found.group(1), found.group(1) + found.group(2), line[found.end():]
    return None, "", line.rstrip("\r\n")


def open_dump(path):
    """The dump under its own encoding, read on its first two bytes: UTF-16 (a
    BOM — the file PowerShell 5.1 `>` writes) or UTF-8 (a leading BOM stripped:
    5.1 `Out-File` writes one, pwsh 7 `>` does not)."""
    with open(path, "rb") as probe:
        head = probe.read(2)
    encoding = "utf-16" if head in UTF16_BOMS else "utf-8-sig"
    return open(path, encoding=encoding, errors="replace")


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


def _bucket_start(moment, width):
    """The instant the bucket that holds `moment` opens."""
    return datetime.strptime(bucket_key(moment.strftime("%Y-%m-%dT%H:%M:%S"), width), "%Y-%m-%dT%H:%M")


def bucket_labels(since, until, width):
    """Every bucket label from the one that holds --since to the one that holds
    the window's last instant (--until is exclusive), cut by the rule of
    bucket_key(): a label is always the key of its own lines."""
    labels = []
    cur = bucket_key(since.strftime("%Y-%m-%dT%H:%M:%S"), width)
    end = bucket_key((until - timedelta(seconds=1)).strftime("%Y-%m-%dT%H:%M:%S"), width)
    while True:
        labels.append(cur)
        if cur == end:
            return labels
        day, hm = cur.split("T")
        minute = int(hm[:2]) * 60 + int(hm[3:]) + width
        if minute < 1440:
            cur = f"{day}T{minute // 60:02d}:{minute % 60:02d}"
        else:
            cur = (datetime.strptime(day, "%Y-%m-%d") + timedelta(days=1)).strftime("%Y-%m-%d") + "T00:00"


def partial_buckets(since, until, width):
    """The buckets a window's bounds CUT, as text: the first row when --since
    does not open its bucket, the last when --until does not close the one
    before it. A bucket cut from midnight holds the window's part only."""
    def stamp(moment):
        return moment.strftime("%Y-%m-%dT%H:%M:%S" if moment.second else "%Y-%m-%dT%H:%M")

    out = []
    first_start = _bucket_start(since, width)
    if since != first_start:
        out.append(f"first: bucket {first_start.strftime('%Y-%m-%dT%H:%M')}Z, window from {stamp(since)}Z")
    last_start = _bucket_start(until, width)
    if until != last_start:
        out.append(f"last: bucket {last_start.strftime('%Y-%m-%dT%H:%M')}Z, window until {stamp(until)}Z")
    return out


def _new_aside():
    return {"sync": 0, "no_latency": 0, "dropped": 0, "other_model": 0}


def _moment(text):
    """A timestamp of either input form -> a key that compares to the
    NANOSECOND: (day, clock, fraction), each a fixed-width string (the episodes
    JSON carries 9 fraction digits). None when the text is not a timestamp. An
    episode is read on instants, never on the text as written: a bound and a
    stamp that differ by a fraction digit or a `Z` must still compare."""
    found = MOMENT_RE.match(text)
    if not found:
        return None
    day, clock, fraction = found.groups()
    return (day.replace("-", ""), clock.replace(":", ""), (fraction or "").ljust(9, "0")[:9])


def _spans(episodes):
    """[(start, end)] as written -> [(key, key)]; raises ValueError naming an
    instant that is not a timestamp."""
    spans = []
    for start, end in episodes:
        start_at, end_at = _moment(start), _moment(end)
        if start_at is None or end_at is None:
            raise ValueError(f"episode instant not a UTC timestamp: {start!r} -> {end!r}")
        spans.append((start_at, end_at))
    return spans


def read(lines, models, since, until, episodes, width=60, by_role=False):
    """The whole reading, from an iterable of lines: a pure function of what it is given.

    `models` = the KEYS of the summary, one line each. By default (`by_role`
    False) a key is an exact id and a line is filed under its own `model=`. With
    `by_role` a key is a role (`claude-sonnet`) and every id that names it
    (role_of()) is filed under that one key — the reading by default since #1933.
    `episodes` = [(start, end)], each instant `[start, end)`. Returns a Reading:
    values per key, the header waits per bucket, `aside` per bucket (what it
    holds besides header waits of the keys), the counters, the first and last
    stamp of the dump, `found` (per key: the ids counted as header waits, and
    how many lines each) and `seen` (every id of the window's kept lines,
    whatever its class).
    Every line that holds `[ttft]` lands in ONE class: dropped (stamped inside
    an episode), sync (relay buffered / local), without latency, other model,
    header wait — or, before the window is read: `undated` (no stamp),
    `unparsed` (not the producer's shape), `outside` (out of the window).
    """
    values = {m: [] for m in models}
    found = {m: {} for m in models}
    seen = {}
    buckets = defaultdict(list)
    aside = defaultdict(_new_aside)
    counts = {"lines": 0, "looks": 0, "kept": 0, "waits":  0, "sync_relay": 0, "sync_local": 0,
              "no_latency": 0, "other_model": 0, "dropped": 0, "outside": 0, "undated": 0, "unparsed": 0}
    spans = _spans(episodes)
    first = last = ""
    for line in lines:
        counts["lines"] += 1
        stamp, raw, text = split_line(line)
        if stamp:
            if not first:
                first = stamp
            last = stamp
        if "[ttft]" not in text:
            continue
        counts["looks"] += 1
        m = LINE.match(text)
        if not m:
            counts["unparsed"] += 1
            continue
        if not stamp:
            counts["undated"] += 1
            continue
        if since and stamp < since:
            counts["outside"] += 1
            continue
        if until and stamp >= until:
            counts["outside"] += 1
            continue
        key = bucket_key(stamp, width)
        moment = _moment(raw) if spans else None
        if moment is not None and any(s <= moment < e for s, e in spans):
            counts["dropped"] += 1
            aside[key]["dropped"] += 1
            continue
        counts["kept"] += 1
        model, wait = m.group(2), int(m.group(3))
        seen[model] = seen.get(model, 0) + 1
        if SYNC.search(text):
            counts["sync_relay" if m.group(1) == "relay" else "sync_local"] += 1
            aside[key]["sync"] += 1
            continue
        if wait < 0:
            counts["no_latency"] += 1
            aside[key]["no_latency"] += 1
            continue
        # the key this header wait is filed under: the role the id names, or the id itself
        selected = role_of(model) if by_role else model
        if selected not in values:
            counts["other_model"] += 1
            aside[key]["other_model"] += 1
            continue
        counts["waits"] += 1
        values[selected].append(wait)
        found[selected][model] = found[selected].get(model, 0) + 1
        buckets[key].append((selected, wait))
    return Reading(values, buckets, aside, counts, first, last, found, seen)


def aside_text(bucket_waits, side, table_model, has_waits):
    """What a bucket holds besides the TABLE MODEL's header waits; '' when it
    holds nothing else. `bucket_waits` = the bucket's header waits of the keys,
    `side` its other lines (None when it has none)."""
    side = side or _new_aside()
    others = sum(1 for model, _ in bucket_waits if model != table_model) + side["other_model"]
    named = [f"{side[k]} {word}" for k, word in (("sync", "sync"), ("no_latency", "without latency"),
                                                 ("dropped", "dropped inside an AUTONOMOUS episode")) if side[k]]
    if others:
        named.append(f"{others} header wait{'s' if others > 1 else ''} of another model")
    if not named:
        return ""
    bracket = "[not header waits: " if has_waits else "[its lines: "
    return bracket + ", ".join(named) + "]"


def main(argv=None):
    ap = argparse.ArgumentParser(prog="relay-ttft-series.py")
    ap.add_argument("log", help="a `docker logs -t <container>` dump, or the TSV scripts/local-log-reader.py --emit writes")
    ap.add_argument("--since")
    ap.add_argument("--until")
    ap.add_argument("--models",
                    help="the exact model ids read, comma-separated: each is a line of the summary, the reading "
                         "before #1933. Default: none — every id that names a role of --roles is read")
    ap.add_argument("--roles", default=",".join(DEFAULT_ROLES),
                    help="the roles read by default, comma-separated (default claude-sonnet,claude-haiku): an id "
                         "names a role when it is the role's name (`claude-sonnet`), that name with a bracketed "
                         "suffix (`claude-sonnet[1m]`) or a version of it (`claude-sonnet-5-5`). Not with --models")
    ap.add_argument("--bucket", type=int, default=60,
                    help="minutes per row (default 60), cut from each day's midnight")
    ap.add_argument("--table-model",
                    help="what the table reads. Default claude-sonnet, or with --models claude-sonnet-5-5 (as before "
                         "#1933): a role's name — every id that names the role — or, with --models, one of the ids")
    ap.add_argument("--episodes", help="scripts/relay-episodes.py --json over the same dump")
    ap.add_argument("--no-table", action="store_true")
    a = ap.parse_args(argv)

    if a.bucket <= 0:
        print("--bucket: positive minutes, got %d" % a.bucket, file=sys.stderr)
        return 2
    # the selection: the ROLES (--roles) unless exact ids are asked for (--models)
    by_role = a.models is None
    if not by_role and a.roles != ",".join(DEFAULT_ROLES):
        print("--models and --roles: give one of them (--models reads exact ids, --roles every id that names a role)",
              file=sys.stderr)
        return 2
    if by_role:
        models = [r if r.startswith("claude-") else "claude-" + r for r in a.roles.split(",") if r]
        if not models or any(role_of(r) != r for r in models):
            print("--roles: role names among %s, got %s" % (", ".join(ROLE_NAMES), a.roles), file=sys.stderr)
            return 2
    else:
        models = [m for m in a.models.split(",") if m]
        if not models:
            print("--models: no id given", file=sys.stderr)
            return 2
    # the table reads ONE key: the role --table-model names, or one of the exact ids. Untold, the
    # default keeps the invocation that worked before #1933 in each mode.
    # a role can be given with or without the claude- prefix, --table-model included
    if by_role:
        table = role_of(a.table_model if a.table_model.startswith("claude-") else "claude-" + a.table_model) \
            if a.table_model is not None else DEFAULT_ROLES[0]
        among = "--roles %s" % a.roles
    else:
        table = a.table_model if a.table_model is not None else "claude-sonnet-5-5"
        among = "--models %s" % a.models
    if table not in models:
        print("--table-model %s is not among %s" % (a.table_model, among), file=sys.stderr)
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
        with open_dump(a.log) as fh:
            reading = read(fh, models, a.since or "", a.until or "", episodes, a.bucket, by_role)
    except ValueError as exc:
        print(f"episodes file unreadable: {exc}", file=sys.stderr)
        return 1
    except OSError as exc:
        print(f"dump unreadable: {exc}", file=sys.stderr)
        return 1
    values, buckets, aside, counts, first, last, found, seen = reading

    sync = counts["sync_relay"] + counts["sync_local"]
    # the account: every line that holds [ttft] is in ONE of the five classes
    print(f"log lines={counts['lines']} ttft looks={counts['looks']} = kept {counts['kept']} "
          f"+ dropped {counts['dropped']} + out of the window {counts['outside']} "
          f"+ undated {counts['undated']} + unparsed {counts['unparsed']} | "
          f"kept [ttft]={counts['kept']} = header waits {counts['waits']} "
          f"+ sync {sync} (relay buffered={counts['sync_relay']}, local={counts['sync_local']}) "
          f"+ without latency={counts['no_latency']} + other model={counts['other_model']} "
          f"| dump first={first + 'Z' if first else '-'} last={last + 'Z' if last else '-'}")
    if not first and counts["looks"]:
        # no dated line at all: every line that holds the word is unstamped
        print(f"no dated line in this dump: {counts['looks']} [ttft] line(s) carry no stamp. "
              "Dump it with `docker logs -t <container>`, or read the TSV of local-log-reader.py --emit.",
              file=sys.stderr)
    since_txt = a.since or (first + "Z" if first else "(no dated line)")
    until_txt = a.until or (last + "Z" if last else "(no dated line)")
    print(f"window read: {since_txt} -> {until_txt} "
          "(a relayed 4xx/5xx writes no [ttft]: not counted)")
    # a model with no wait in the window: `no line read` only when the window
    # read none (the rule of the rows, on the summary line)
    lines_in_window = counts["kept"] + counts["dropped"]
    for model in models:
        waits = values[model]
        text = stat(waits) if waits else (empty_named(model) if lines_in_window else EMPTY)
        # a role is served under more than one id: the line names the ones it counted (#1933)
        if by_role:
            text += f" [ids counted: {ids_text(found[model])}]"
        print(f"{model:18s}", text)
    # a selected role with no header wait in a window that read lines is not
    # "nothing happened": one line names the ids the window read (#1933)
    for model in models:
        if by_role and not values[model] and lines_in_window:
            what = (f"ids read: {ids_text(seen)}" if seen
                    else f"no id kept ({counts['dropped']} dropped inside an AUTONOMOUS episode)")
            print(f"--- the window read {counts['kept']} [ttft] line(s) and none is a header wait of {model}: {what}")
    if a.no_table:
        return 0

    per_day = defaultdict(lambda: {"buckets": 0, "empty": 0, "slow": 0, "mid": 0, "fast": 0})
    rows = []
    if labels:
        rows = [(label, [w for mo, w in buckets.get(label, []) if mo == table]) for label in labels]
    else:
        rows = [(label, [w for mo, w in waits if mo == table]) for label, waits in sorted(buckets.items())]
    for label, waits in rows:
        day = per_day[label[:10]]
        day["buckets"] += 1
        if waits:
            day[regime(waits)] += 1
        else:
            day["empty"] += 1
    # the header names the ids that were counted, with their lines (#1933): a role has more than one
    named_ids = f" (ids counted: {ids_text(found[table])})" if by_role else ""
    print(f"--- buckets of {a.bucket} min for {table}{named_ids}, "
          f"by regime of the bucket median (slow >= 30 s, fast < 6 s, mid between)")
    named = 0
    for label, waits in rows:
        bracket = aside_text(buckets.get(label, []), aside.get(label), table, bool(waits))
        extra = " " + bracket if bracket else ""
        # a bucket with lines and no header wait of the table model says which lines it holds
        text = (stat(waits) + extra) if waits else ((empty_named(table) + extra) if extra else EMPTY)
        named += 1 if extra else 0
        print(label + "Z", text)
    if named:
        print(f"--- in brackets: the bucket's `[ttft]` lines that are not a header wait of {table} "
              "(` sync` #1566, without latency, dropped inside an episode, or another model's)")
    if labels:
        print("--- every bucket between --since and --until is listed, the empty ones included")
        cut = partial_buckets(since, until, a.bucket)
        if cut:
            print("--- partial buckets (the row holds the window's part of the bucket only): " + "; ".join(cut))
    else:
        print("--- buckets without a timed [ttft] line are NOT listed: "
              "give both --since and --until to name them")
    for day in sorted(per_day):
        d = per_day[day]
        print(f"{day} buckets={d['buckets']:2d} slow={d['slow']:2d} mid={d['mid']:2d} "
              f"fast={d['fast']:2d} empty={d['empty']:2d}")
    print(f"--- empty = no header wait of {table} in the bucket: its row says what it holds, if anything")
    return 0


if __name__ == "__main__":
    sys.exit(main())
