#!/usr/bin/env python3
"""Query the usage store -- L3, the access layer of #116 (#1698).

Every answer carries the COVERAGE of the window it read: the lines behind it,
the ones that failed to read, the first and last stamp, the longest silence,
and the machines of the fleet with no line in the window (`BLIND`: the unknown
is named, never "no traffic" -- the rule of scripts/lib/blind_spot.py; the
causes stated are the ledger's own, `LEDGER_BLIND_TEXT` in
scripts/usage_store.py).  An aggregate printed without its coverage is not
publishable.

  python scripts/usage-query.py top --since 2026-12-06T00 --by provider,machine_ws
  python scripts/usage-query.py series --since 2026-12-06 --by provider --bucket day
  python scripts/usage-query.py sessions --top 10 --provider OpenAI
  (--db <store> before or after the command, --json on any of them)

`--by` takes: machine, workspace, machine_ws (the `machine:workspace` poste),
provider (the family, scripts/lib/usage_dims.py), payer, model, role, workload,
subagent, status.

WHAT IT CANNOT SEE

  * Bounds are HOURS.  The store is hourly, so a finer bound is refused, never
    rounded: a bound it cannot hold would be read as held.
  * `share` is of the requests of the window, before the `--provider` filter.
  * A session is counted whole: `sessions` lists the sessions that OVERLAP the
    window, with their totals since their first line.
  * A machine whose root is not ingested, or whose proxy does not write the
    ledger yet, is BLIND.  A window with no line at all says so.
  * What the writer dropped before writing is in nobody's count (grain A).
"""
import argparse
import datetime
import importlib.util
import json
import os
import sqlite3
import sys
import time
from pathlib import Path

_HERE = Path(__file__).resolve().parent


def _load_store():
    spec = importlib.util.spec_from_file_location("usage_store", _HERE / "usage_store.py")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


usage_store = _load_store()

# dimension asked -> the column or expression that answers it
DIMS = {
    "machine": '"machine"',
    "workspace": '"workspace"',
    "machine_ws": "COALESCE(\"machine\", '(none)') || ':' || COALESCE(\"workspace\", '(none)')",
    "provider": '"provider_family"',
    "payer": '"payer_class"',
    "model": '"model_served"',
    "role": '"role"',
    "workload": '"workload"',
    "subagent": '"subagent"',
    "status": '"status"',
}
# No row in the window: 0 requests are HELD (a count), and the tokens are
# unknown -- NULL, printed "-", never 0.
SUMS = "COALESCE(SUM(n), 0), SUM(\"in\"), SUM(cache_read), SUM(cache_create), SUM(out)"


def _open(path):
    path = os.path.abspath(path)
    if not os.path.isfile(path):
        raise usage_store.StoreError("no store at %s -- run scripts/usage_store.py ingest first" % path)
    conn = sqlite3.connect(Path(path).as_uri() + "?mode=ro", uri=True, timeout=30.0)
    try:
        conn.row_factory = sqlite3.Row
        schema = usage_store.meta_get(conn, "schema")
    except (ValueError, sqlite3.Error):
        conn.close()                     # refused: the connection does not outlive the refusal
        raise usage_store.StoreError("store %s holds no schema this reader can read: build it again"
                                     " from the ledger files" % path)
    if schema != usage_store.SCHEMA_VERSION:
        conn.close()
        raise usage_store.StoreError("store %s was written by %s, this reader reads %s"
                                     % (path, schema, usage_store.SCHEMA_VERSION))
    return conn


def _bound(text, name, default):
    """'YYYY-MM-DD' | 'YYYY-MM-DDTHH' -> (the hour 'YYYY-MM-DDTHH', its datetime, UTC)."""
    if text is None:
        text = default
    raw = text.strip()
    if raw[-1:] in ("Z", "z"):
        raw = raw[:-1]
    for fmt in ("%Y-%m-%d", "%Y-%m-%dT%H", "%Y-%m-%dT%H:%M", "%Y-%m-%dT%H:%M:%S"):
        try:
            moment = datetime.datetime.strptime(raw, fmt)
            break
        except ValueError:
            continue
    else:
        raise ValueError("--%s: expected a day (YYYY-MM-DD) or an hour (YYYY-MM-DDTHH), got %r"
                         % (name, text))
    if moment.minute or moment.second or moment.microsecond:
        raise ValueError("--%s: the store is hourly, give the hour %sT%02d:00 -- %r is finer and"
                         " would be read as held" % (name, moment.strftime("%Y-%m-%d"), moment.hour, text))
    return moment.strftime("%Y-%m-%dT%H"), moment.replace(tzinfo=datetime.timezone.utc)


def _now_hour():
    return datetime.datetime.now(datetime.timezone.utc).replace(minute=0, second=0, microsecond=0)


def _dims(by):
    names = [d.strip() for d in by.split(",") if d.strip()]
    if not names or any(d not in DIMS for d in names):
        raise ValueError("--by: expected one or more of %s, got %r" % (", ".join(DIMS), by))
    return names


def _shown(name, value):
    if value is None:
        return None
    if name == "subagent":
        return bool(value)
    return value


def _sums(row):
    return {"n": row[0], "in": row[1], "cache_read": row[2], "cache_create": row[3], "out": row[4]}


def run(argv):
    """argv (without the program) -> (payload, text, json_wanted)."""
    args = _PARSER.parse_args(argv)
    since, since_dt = _bound(args.since, "since", (_now_hour() - datetime.timedelta(days=7)).strftime("%Y-%m-%dT00"))
    until, until_dt = _bound(args.until, "until", (_now_hour() + datetime.timedelta(hours=1)).strftime("%Y-%m-%dT%H"))
    if not since < until:
        raise ValueError("--since must come before --until (got %s, %s)" % (since, until))
    if args.command in ("top", "sessions") and args.top < 1:
        raise ValueError("--top: at least 1")
    t0 = time.perf_counter()
    conn = _open(getattr(args, "db", None) or usage_store.DEFAULT_DB)
    try:
        payload = {"command": args.command, "window": {"since": since, "until": until}}
        if args.command == "top":
            by = _dims(args.by)
            cols = [DIMS[d] for d in by]
            where, params = "hour >= ? AND hour < ?", [since, until]
            payload["filter"] = {"provider": args.provider}
            if args.provider:
                where += " AND provider_family = ? COLLATE NOCASE"
                params.append(args.provider)
            total = conn.execute('SELECT %s FROM agg_hour WHERE hour >= ? AND hour < ?' % SUMS,
                                 (since, until)).fetchone()
            group = ", ".join("d%d" % i for i in range(len(cols)))
            order = "SUM(n) DESC" + (", " + group if group else "")
            rows = conn.execute(
                "SELECT " + ", ".join("%s AS d%d" % (c, i) for i, c in enumerate(cols))
                + ", " + SUMS + " FROM agg_hour WHERE " + where + " GROUP BY " + group
                + " ORDER BY " + order + " LIMIT ?", params + [args.top]).fetchall()
            share_of = total[0] or 1
            payload["by"] = by
            payload["total"] = _sums(total)
            payload["rows"] = []
            for rank, row in enumerate(rows, 1):
                item = {"rank": rank, "dims": {d: _shown(d, row[i]) for i, d in enumerate(by)}}
                item.update(_sums(row[len(by):]))
                item["share"] = (item["n"] or 0) / share_of if total[0] else 0.0
                payload["rows"].append(item)
        elif args.command == "series":
            by = _dims(args.by)
            if len(by) != 1:
                raise ValueError("--by: series takes ONE dimension, got %r" % args.by)
            bucket = "hour" if args.bucket == "hour" else "substr(hour, 1, 10)"
            step = datetime.timedelta(hours=1) if args.bucket == "hour" else datetime.timedelta(days=1)
            shape = "%Y-%m-%dT%H" if args.bucket == "hour" else "%Y-%m-%d"
            held = {}
            for row in conn.execute(
                    'SELECT %s AS d0, %s AS d1, %s FROM agg_hour WHERE hour >= ? AND hour < ?'
                    ' GROUP BY d0, d1' % (bucket, DIMS[by[0]], SUMS), (since, until)):
                held[(row[0], row[1])] = _sums(row[2:])
            values = sorted({key[1] for key in held}, key=lambda v: (v is None, str(v)))
            buckets = []
            moment = since_dt
            while moment < until_dt:
                buckets.append(moment.strftime(shape))
                moment += step
            payload.update({"by": by[0], "bucket": args.bucket, "values": len(values)})
            payload["rows"] = []
            for name in buckets:
                for value in values:
                    item = {"bucket": name, "by": _shown(by[0], value)}
                    item.update(held.get((name, value), {"n": 0, "in": None, "cache_read": None,
                                                         "cache_create": None, "out": None}))
                    payload["rows"].append(item)
        else:
            order = {"n": "n", "in": '"in"', "out": '"out"'}[args.order]
            rows = conn.execute(
                'SELECT session8, machine, workspace, first_ts, last_ts, n, "in", cache_read,'
                ' cache_create, "out", providers FROM sessions'
                " WHERE last_ts_s >= ? AND first_ts_s < ? ORDER BY %s DESC, k"
                % order, (int(since_dt.timestamp()), int(until_dt.timestamp()))).fetchall()
            payload["filter"] = {"provider": args.provider}
            payload["order"] = args.order
            payload["rows"] = []
            for row in rows:
                providers = json.loads(row[10]) if row[10] else []
                if args.provider and args.provider.lower() not in (p.lower() for p in providers):
                    continue
                item = {"rank": len(payload["rows"]) + 1, "session8": row[0],
                        "machine": row[1], "workspace": row[2], "first_ts": row[3], "last_ts": row[4],
                        "providers": providers}
                item.update({"n": row[5], "in": row[6], "cache_read": row[7], "cache_create": row[8], "out": row[9]})
                payload["rows"].append(item)
                if len(payload["rows"]) >= args.top:
                    break
            payload["note"] = "sessions overlapping the window; each total is the whole session"
        payload["coverage"] = usage_store.coverage_summary(conn, since, until)
    finally:
        conn.close()
    payload["elapsed_ms"] = int(round((time.perf_counter() - t0) * 1000))
    return payload, _render(args, payload), args.json


def _i(value):
    return "-" if value is None else format(int(value), ",")


def _n(value):
    if value is None:
        return "-"
    return format(value, ",.1f") if isinstance(value, float) and not value.is_integer() else format(int(value), ",")


def _gap(value):
    return "n/a" if value in (None, 0) else "%d s" % round(value)


def _table(headers, rows, numeric):
    cells = [list(headers)] + [[str(c) for c in r] for r in rows]
    widths = [max(len(r[i]) for r in cells) for i in range(len(headers))]
    out = []
    for r in cells:
        out.append("  ".join((r[i].rjust(widths[i]) if i < numeric else r[i].ljust(widths[i]))
                             for i in range(len(r))).rstrip())
    return out


def _text_of(value):
    return "-" if value is None else str(value)


def _coverage_text(cov):
    out = ["COVERAGE %s..%s (until exclusive): lines %s | parse_errors %s"
           % (cov["since"], cov["until"], _i(cov["lines"]), _i(cov["parse_errors"]))]
    if cov["lines"]:
        out.append("  first %s | last %s | longest silence %s"
                   % (cov["first_ts"], cov["last_ts"], _gap(cov["gap_max_s"])))
    else:
        out.append('  NO LINE was read in this window: that is not "no traffic" --'
                   " check the roots and the writer before reading a zero")
    for s in cov["sources"]:
        line = "  %s  %s: lines %s | parse_errors %s" % (s["source"], s["root"], _i(s["lines"]), _i(s["parse_errors"]))
        if s["lines"]:
            line += (" | first %s | last %s | longest silence %s | hours without a line %d"
                     % (s["first_ts"], s["last_ts"], _gap(s["gap_max_s"]), s["hours_without_line"]))
            if s["first_hours_without_line"]:
                line += " (from %s)" % s["first_hours_without_line"][0]
        out.append(line)
    for e in cov.get("no_hour", []):
        out.append("  parse errors with no hour (outside every window): %s  %s: %s line(s)"
                   % (e["source"], e["root"], _i(e["parse_errors"])))
    if cov["fleet"] is None:
        out.append("  fleet: NOT DECLARED (usage_store.py ingest --fleet m1,m2) --"
                   " the blind machines of this window are not assessed")
    else:
        out.append("  fleet (declared at ingest): " + ", ".join(cov["fleet"]))
        for blind in cov["blind"]:
            out.append("    %s -> BLIND -- %s" % (blind["machine"], blind["reason"]))
    return out


def _render(args, payload):
    since, until = payload["window"]["since"], payload["window"]["until"]
    out = []
    if args.command == "top":
        out.append("top --since %s --until %s --by %s --top %d --provider %s"
                   % (since, until, ",".join(payload["by"]), args.top, args.provider or "-"))
        total = payload["total"]
        out.append("window requests %s | in %s | cache_read %s | cache_create %s | out %s"
                   % (_i(total["n"]), _i(total["in"]), _i(total["cache_read"]),
                      _i(total["cache_create"]), _i(total["out"])))
        out.append("share = of the requests of the window, before the --provider filter")
        if not payload["rows"]:
            out.append("no line in this window for this filter")
        else:
            headers = ["rank", "requests", "share", "in", "cache_read", "cache_create", "out"]
            headers += ["| " + d for d in payload["by"]]
            rows = [[r["rank"], _i(r["n"]), "%.2f %%" % (100.0 * r["share"]), _n(r["in"]),
                     _n(r["cache_read"]), _n(r["cache_create"]), _n(r["out"])]
                    + ["| " + _text_of(r["dims"][d]) for d in payload["by"]] for r in payload["rows"]]
            out.extend(_table(headers, rows, 7))
    elif args.command == "series":
        out.append("series --since %s --until %s --by %s --bucket %s" % (since, until, payload["by"], payload["bucket"]))
        headers = ["bucket", "by", "requests", "in", "cache_read", "cache_create", "out"]
        rows = [[r["bucket"], "| " + _text_of(r["by"]), _i(r["n"]), _n(r["in"]), _n(r["cache_read"]),
                 _n(r["cache_create"]), _n(r["out"])] for r in payload["rows"]]
        out.extend(_table(headers, rows, 1))
    else:
        out.append("sessions --since %s --until %s --top %d --order %s --provider %s"
                   % (since, until, args.top, args.order, args.provider or "-"))
        out.append(payload["note"])
        headers = ["rank", "requests", "in", "cache_read", "cache_create", "out", "first", "last",
                   "providers", "machine:workspace", "session8"]
        rows = [[r["rank"], _i(r["n"]), _n(r["in"]), _n(r["cache_read"]), _n(r["cache_create"]),
                 _n(r["out"]), r["first_ts"], r["last_ts"], ",".join(r["providers"]),
                 "%s:%s" % (r["machine"] or "(none)", r["workspace"] or "(none)"), r["session8"]]
                for r in payload["rows"]]
        out.extend(_table(headers, rows, 6))
    out.extend(_coverage_text(payload["coverage"]))
    out.append("answered in %d ms" % payload["elapsed_ms"])
    return "\n".join(out)


def _parser():
    parent = argparse.ArgumentParser(add_help=False)
    parent.add_argument("--db", default=argparse.SUPPRESS, metavar="STORE",
                        help="the store to read (default ~/.claudish/usage.sqlite)")
    parser = argparse.ArgumentParser(
        prog="usage-query.py", parents=[parent],
        description="Query the usage store (#1698): top, series, sessions. Every answer carries its coverage.")
    sub = parser.add_subparsers(dest="command", required=True, metavar="COMMAND")
    for name, help_text in (("top", "who used what: the first postes of the window"),
                            ("series", "requests and tokens per bucket, one lane per value of --by"),
                            ("sessions", "the sessions that overlap the window")):
        command = sub.add_parser(name, parents=[parent], help=help_text)
        command.add_argument("--since", default=None, metavar="DAY|HOUR",
                             help="first hour of the window (default: 7 days ago at 00)")
        command.add_argument("--until", default=None, metavar="DAY|HOUR",
                             help="hour after the last one (default: the next hour)")
        command.add_argument("--json", action="store_true", help="print the answer as JSON")
        if name == "series":
            command.add_argument("--by", required=True, metavar="DIM")
            command.add_argument("--bucket", choices=("hour", "day"), default="hour")
        else:
            command.add_argument("--top", type=int, default=20, metavar="N", help="how many rows (default 20)")
            if name == "top":
                command.add_argument("--by", required=True, metavar="DIM[,DIM]")
            command.add_argument("--provider", default=None, metavar="FAMILY",
                                 help="keep one provider family only (shares stay of the whole window)")
            if name == "sessions":
                command.add_argument("--order", choices=("n", "in", "out"), default="n")
    return parser


_PARSER = _parser()


def main(argv=None):
    try:
        payload, text, as_json = run(sys.argv[1:] if argv is None else argv)
    except usage_store.StoreError as exc:
        print("usage-query: %s" % exc, file=sys.stderr)
        return 1
    except ValueError as exc:
        print("usage-query: %s" % exc, file=sys.stderr)
        return 2
    except sqlite3.Error as exc:
        # "database is locked": a pass is writing the store.  Said, never an
        # empty answer -- an empty answer would be read as "no traffic".
        print("usage-query: %s (a pass may be writing the store: run it again)" % exc, file=sys.stderr)
        return 3
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(errors="replace")
    print(json.dumps(payload, indent=2) if as_json else text)
    return 0


if __name__ == "__main__":
    sys.exit(main())
