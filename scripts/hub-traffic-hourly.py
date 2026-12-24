#!/usr/bin/env python3
"""One hourly pass of the lane production feed: ingest, then export (#1769).

Reads what was appended to the hub's usage ledger since the previous pass
(usage_store.py), then writes hub-traffic-latest.json (hub-traffic-export.py)
only when the last whole hour is complete: under every `--dir`, a line exists
after it and its day file was read to its end.  In every other case the previous
export is left untouched and the exit code names why:

  0  export written
  1  FAILED              the store, the query or the write raised
  3  HOUR_NOT_COMPLETE   the ledger has not moved past the last whole hour, or
                         its day file is not read to the end
  4  INGEST_INCOMPLETE   a root is missing or unlisted, or a file was unreadable
  5  STORE_INCONSISTENT  the aggregates differ from the facts

Registering the scheduled task belongs to the hub seat; this command does one
pass.

Run:
  python scripts/hub-traffic-hourly.py --db <store> --dir <ledger root> --out <path>
      [--session-map <json>]   (hub-traffic-export.py's optional session map)
      [--retain-days <n>]      (drop older facts from the store; default: keep all)
"""
import argparse
import datetime
import importlib.util
import sqlite3
import sys
from pathlib import Path

_HERE = Path(__file__).resolve().parent


def _load(name, filename):
    spec = importlib.util.spec_from_file_location(name, _HERE / filename)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


export = _load("hub_traffic_export", "hub-traffic-export.py")
usage_store = export.usage_store

FAILED, HOUR_NOT_COMPLETE, INGEST_INCOMPLETE, STORE_INCONSISTENT = 1, 3, 4, 5


def _stop(code, name, why):
    print("hub-traffic-hourly: %s: %s; the previous export is kept" % (name, why), file=sys.stderr)
    return code


def run(db, dirs, out, fleet=None, fold=None, now=None, session_map=None, retain_days=0):
    # Read the clock before ingesting: a pass that crosses an hour boundary
    # exports the hour it set out to export.
    if now is None:
        now = datetime.datetime.now(datetime.timezone.utc)
    pruned = 0
    try:
        store = usage_store.UsageStore(db)
        try:
            stats = store.ingest(dirs, fleet=fleet, fold=fold)
            if retain_days:
                # Cut at a UTC day start: facts age out once a day, so most
                # passes drop nothing and recompute nothing.
                oldest = now.astimezone(datetime.timezone.utc) - datetime.timedelta(days=retain_days)
                pruned = store.prune(oldest.strftime("%Y-%m-%dT00"))
            ok, lines = store.check()
        finally:
            store.close()
        unread = stats["missing_roots"] + [path for path, _why in stats["refused_roots"] + stats["refused_dirs"]]
        if unread or stats["files_unreadable"]:
            return _stop(INGEST_INCOMPLETE, "INGEST_INCOMPLETE",
                         "%d file(s) unreadable, directories not read: %s"
                         % (stats["files_unreadable"], ", ".join(unread) or "none"))
        if not ok:
            return _stop(STORE_INCONSISTENT, "STORE_INCONSISTENT",
                         " | ".join(line for line in lines if "DIFFER" in line or "parse_errors" in line))
        payload = export.build_payload(db, now=now, live_roots=dirs, session_map=session_map)
        if payload["complete_until"] is None:
            return _stop(HOUR_NOT_COMPLETE, "HOUR_NOT_COMPLETE", payload["complete_until_reason"])
        written = export.write_atomic(out, payload)
    except (usage_store.StoreError, ValueError, sqlite3.Error, OSError) as exc:
        return _stop(FAILED, "FAILED", "output %s: %s" % (out, exc))
    print("hub-traffic-hourly: wrote %s (%d lanes, complete until %s, %d new line(s))"
          % (written, len(payload["lanes"]), payload["complete_until"], stats["facts_new"]))
    if pruned:
        print("hub-traffic-hourly: retention dropped %d fact(s) older than %d day(s)" % (pruned, retain_days))
    return 0


def main(argv=None, now=None):
    parser = argparse.ArgumentParser(prog="hub-traffic-hourly.py", description=__doc__.splitlines()[0])
    parser.add_argument("--db", default=usage_store.DEFAULT_DB, metavar="STORE",
                        help="usage store to feed and read (default ~/.claudish/usage.sqlite)")
    parser.add_argument("--dir", action="append", required=True, metavar="ROOT",
                        help="a live ledger root; the hour must be complete under each (repeatable)")
    parser.add_argument("--out", required=True, metavar="JSON", help="complete destination path; no default Drive path")
    parser.add_argument("--fleet", default="", metavar="M1,M2", help="the machines of the fleet, for `blind`")
    parser.add_argument("--fold", action="append", default=[], metavar="LEAF=WORKSPACE",
                        help="declare the workspace a worktree leaf belongs to (repeatable)")
    parser.add_argument("--session-map", metavar="JSON", help="the hub session map, passed to the export")
    parser.add_argument("--retain-days", type=int, default=0, metavar="N",
                        help="drop from the store the facts older than N UTC days (default 0: keep all)")
    args = parser.parse_args(argv)
    if args.retain_days < 0:
        parser.error("--retain-days expects 0 or more")
    try:
        fold = usage_store._parse_fold(args.fold)
    except ValueError as exc:
        parser.error(str(exc))
    fleet = [m.strip() for m in args.fleet.split(",") if m.strip()]
    return run(args.db, args.dir, args.out, fleet=fleet or None, fold=fold or None, now=now,
               session_map=args.session_map, retain_days=args.retain_days)


if __name__ == "__main__":
    sys.exit(main())
