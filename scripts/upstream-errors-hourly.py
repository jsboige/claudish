#!/usr/bin/env python3
r"""Count the proxy's upstream refusals per hour, by provider and by the
provider's own code: the coordinator's 429 table in one command (#445).

The proxy appends one JSON line per refused upstream call to
`<captures>/upstream-errors.log`: `{"ts","model","provider","status","body"}`.
The provider's code is INSIDE `body`, escaped, so a naive `grep -c 1302`
counts every line whose body or request id happens to contain those digits.
The coordinator re-derived this table by hand each cycle (two or three turns,
and one over-count already). This reader parses each line, takes the code
from where each provider puts it, and prints a table.

Where the code is read, first match wins (measured on the hub log, 28/11):

    body.error.code        Z.AI       {"error":{"code":"1302",...}}
    body.code              Qwen       {"code":"Throttling.AllocationQuota",...}
    "(NNNN)" ending        MiniMax    "...purchase Credits for more usage. (2056)"
      body.error.message
    body.error.type        Kimi       {"error":{"type":"exceeded_current_quota_error"}}
    http<status>           anything else (an HTML 502 page, an unknown shape)

A code is a label, never a verdict: which code is a wall and which a burst is
decided by the reader of the table (SKILL.md Phase 3), not here.

No body is ever printed. Some bodies carry account metadata (an OpenRouter
403 names a key-derived id). The one thing taken from a message is a
"reset at <date time>" phrase, printed as `reset_at=` for the LAST line of
each series, because it dates the wall (Z.AI 1308 gives it in UTC+8).

The window is [--since, --until) on whole UTC hours. The log is append-only
and ordered by `ts` up to concurrent writes, so the reader seeks to the
window by bisection instead of reading tens of MB over SMB; it starts a
margin (10 min) before `--since` and filters every line by its own `ts`.
`--full-scan` reads the whole file instead (the oracle for the bisection).

    python scripts/upstream-errors-hourly.py --log //192.168.0.50/d$/claudish-captures/upstream-errors.log --since 2026-11-28T12
    python scripts/upstream-errors-hourly.py --since 2026-11-28T06 --until 2026-11-28T12 --top 8

Exit: 0 table printed (an unparsed line is counted on the header, never
dropped in silence) · 1 log unreadable · 2 bad argument.
"""

import argparse
import datetime as dt
import json
import os
import re
import sys
from collections import Counter, defaultdict

DEFAULT_LOG = "D:/claudish-captures/upstream-errors.log"
SEEK_MARGIN = dt.timedelta(minutes=10)

_TRAILING_CODE = re.compile(r"\((\d{3,5})\)\s*$")
_RESET_AT = re.compile(r"reset(?:s)? at\s+([0-9][0-9:\- T]+[0-9])", re.IGNORECASE)


def _err(msg):
    print(f"upstream-errors-hourly: {msg}", file=sys.stderr)


def parse_hour(text):
    """'YYYY-MM-DDTHH' (UTC) -> aware datetime, or ValueError."""
    return dt.datetime.strptime(text, "%Y-%m-%dT%H").replace(tzinfo=dt.timezone.utc)


def parse_ts(text):
    """The log's ISO 'ts' ('...Z') -> aware datetime, or None."""
    if not isinstance(text, str):
        return None
    try:
        return dt.datetime.fromisoformat(text.replace("Z", "+00:00"))
    except ValueError:
        return None


def code_of(status, body):
    """The provider's own code for one refusal (rules: module docstring)."""
    try:
        doc = json.loads(body) if isinstance(body, str) else None
    except ValueError:
        doc = None
    if isinstance(doc, dict):
        err = doc.get("error")
        if isinstance(err, dict):
            code = err.get("code")
            if isinstance(code, (str, int)) and str(code) != "":
                return str(code)
        code = doc.get("code")
        if isinstance(code, (str, int)) and str(code) != "":
            return str(code)
        if isinstance(err, dict):
            msg = err.get("message")
            if isinstance(msg, str):
                m = _TRAILING_CODE.search(msg)
                if m:
                    return m.group(1)
            etype = err.get("type")
            if isinstance(etype, str) and etype:
                return etype
    return f"http{status}"


def reset_at_of(body):
    """The 'reset at <date time>' phrase of a body's message, or None."""
    try:
        doc = json.loads(body) if isinstance(body, str) else None
    except ValueError:
        return None
    if not isinstance(doc, dict):
        return None
    msgs = [doc.get("message")]
    err = doc.get("error")
    if isinstance(err, dict):
        msgs.append(err.get("message"))
    for msg in msgs:
        if isinstance(msg, str):
            m = _RESET_AT.search(msg)
            if m:
                return m.group(1).strip()
    return None


def _ts_at(fh, offset):
    """ts of the first whole line starting after `offset`, with its start."""
    fh.seek(offset)
    if offset > 0:
        fh.readline()  # the partial line we landed in
    while True:
        start = fh.tell()
        raw = fh.readline()
        if not raw:
            return None, start
        try:
            ts = parse_ts(json.loads(raw).get("ts"))
        except (ValueError, AttributeError):
            ts = None
        if ts is not None:
            return ts, start


def seek_offset(fh, size, target):
    """Byte offset of a line start at or before the first line >= target."""
    lo, hi = 0, size
    best = 0
    while hi - lo > 4096:
        mid = (lo + hi) // 2
        ts, start = _ts_at(fh, mid)
        if ts is None or ts >= target:
            hi = mid
        else:
            best = start
            lo = mid
    return best


def scan(path, since, until, full_scan=False):
    """Read the window. Returns (rows, meta).

    rows: {hour_key: Counter{(provider, code): n}};
    meta: lines_read, unparsed, out_of_window, last {(provider, code): (ts, reset_at)}.
    """
    rows = defaultdict(Counter)
    meta = {"lines_read": 0, "unparsed": 0, "last": {}, "start_offset": 0}
    size = os.path.getsize(path)
    with open(path, "rb") as fh:
        start = 0 if full_scan else seek_offset(fh, size, since - SEEK_MARGIN)
        meta["start_offset"] = start
        fh.seek(start)
        for raw in fh:
            meta["lines_read"] += 1
            try:
                doc = json.loads(raw)
            except ValueError:
                meta["unparsed"] += 1
                continue
            if not isinstance(doc, dict):
                meta["unparsed"] += 1
                continue
            ts = parse_ts(doc.get("ts"))
            if ts is None:
                meta["unparsed"] += 1
                continue
            if ts < since or (until is not None and ts >= until):
                continue
            series = (str(doc.get("provider")), code_of(doc.get("status"), doc.get("body")))
            rows[ts.strftime("%Y-%m-%dT%H")][series] += 1
            prev = meta["last"].get(series)
            if prev is None or ts >= prev[0]:
                meta["last"][series] = (ts, reset_at_of(doc.get("body")))
    return rows, meta


def render(rows, meta, top, since, until, path):
    totals = Counter()
    for counter in rows.values():
        totals.update(counter)
    ranked = [s for s, _ in totals.most_common()]
    shown = ranked[:top]
    rest = ranked[top:]
    out = []
    out.append(
        f"upstream-errors-hourly: log={path} since={since:%Y-%m-%dT%H} "
        f"until={until:%Y-%m-%dT%H}" if until else
        f"upstream-errors-hourly: log={path} since={since:%Y-%m-%dT%H} until=end"
    )
    out[-1] += (
        f" lines_read={meta['lines_read']} in_window={sum(totals.values())}"
        f" unparsed={meta['unparsed']}"
    )
    header = ["hour(Z)"] + [f"{p}:{c}" for p, c in shown] + (["other"] if rest else [])
    out.append("\t".join(header))
    for hour in sorted(rows):
        counter = rows[hour]
        cells = [hour] + [str(counter.get(s, 0)) for s in shown]
        if rest:
            cells.append(str(sum(counter.get(s, 0) for s in rest)))
        out.append("\t".join(cells))
    cells = ["total"] + [str(totals[s]) for s in shown]
    if rest:
        cells.append(str(sum(totals[s] for s in rest)))
    out.append("\t".join(cells))
    for series in ranked:
        ts, reset_at = meta["last"][series]
        line = f"last {series[0]}:{series[1]} n={totals[series]} at={ts:%Y-%m-%dT%H:%M:%SZ}"
        if reset_at:
            line += f" reset_at={reset_at}"
        out.append(line)
    return "\n".join(out)


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--log", default=DEFAULT_LOG)
    ap.add_argument("--since", help="first UTC hour, YYYY-MM-DDTHH (default: 6 h ago)")
    ap.add_argument("--until", help="end UTC hour, exclusive, YYYY-MM-DDTHH (default: end of log)")
    ap.add_argument("--top", type=int, default=6, help="series shown as columns (rest = other)")
    ap.add_argument("--full-scan", action="store_true", help="read the whole log (bisection oracle)")
    try:
        args = ap.parse_args(argv)
    except SystemExit as exc:
        return 2 if exc.code else 0
    try:
        if args.since:
            since = parse_hour(args.since)
        else:
            now = dt.datetime.now(dt.timezone.utc).replace(minute=0, second=0, microsecond=0)
            since = now - dt.timedelta(hours=6)
        until = parse_hour(args.until) if args.until else None
    except ValueError as exc:
        _err(f"bad argument: {exc}")
        return 2
    if until is not None and until <= since:
        _err("bad argument: --until must be after --since")
        return 2
    if args.top < 1:
        _err("bad argument: --top must be >= 1")
        return 2
    try:
        rows, meta = scan(args.log, since, until, full_scan=args.full_scan)
    except OSError as exc:
        _err(f"log unreadable: {exc}")
        return 1
    print(render(rows, meta, args.top, since, until, args.log))
    return 0


if __name__ == "__main__":
    sys.exit(main())
