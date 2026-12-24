#!/usr/bin/env python3
"""Atomically export the usage store for the LLM-free lane production feed (#1731).

The only input is the #1698 SQLite store, read through scripts/usage-query.py.
No capture, proxy log, network service or LLM is consulted.  Three hour-aligned
UTC windows (2 h, 6 h, 24 h) are exported per machine:workspace.  `w2h`, `w6h`,
`w24h` are the #1731 names; `windows.2h`, `windows.6h`, `windows.24h` are the
same dictionaries under the merged CoursIA consumer's names, not a second read.

Every window carries the store's coverage, including parse errors and declared
BLIND machines.  A lane with no request in an otherwise read window has 0
requests and null tokens.  If the whole window has no line, lanes are omitted
and coverage says so: an empty lane map is not a claim of zero fleet traffic.

A lane label is the store's normalised `machine:workspace`, so the last-request
stamp is read through the same normalisation: an unattributed workspace
(`(unknown)`) or one taken from the log line's cwd tail is stamped like any
other lane, never left null.  When the store declares no fleet, `blind` is
null with a `blind_reason` -- an empty list alone is never written as "no blind
machine".

`complete_until` is the end of the last hour known to be fully read: under every
ledger root the caller declares, a line exists at or after that bound and the
day file of the hour before it was read to its end.  Otherwise it is null with a
`complete_until_reason`; an hour with no line after it is unknown, not quiet.
Only hub-traffic-hourly.py declares roots, right after its own ingestion pass.

Run:
  python scripts/hub-traffic-export.py --db <store> --out <path>

`--out` is mandatory and no Drive path is built in.  The destination directory
must already exist.  A unique temporary file is written, flushed and renamed
with os.replace; any failure exits non-zero, names the path, and preserves an
existing export.  Registering the hub's scheduled task belongs to its seat.
"""
import argparse
import datetime
import importlib.util
import json
import os
import sqlite3
import sys
import tempfile
from pathlib import Path

_HERE = Path(__file__).resolve().parent


def _load(name, filename):
    spec = importlib.util.spec_from_file_location(name, _HERE / filename)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


usage_store = _load("usage_store", "usage_store.py")
usage_query = _load("usage_query", "usage-query.py")

SCHEMA = "hub-traffic/1"
WINDOWS = (("w2h", "2h", 2), ("w6h", "6h", 6), ("w24h", "24h", 24))
ERROR_STATUSES = frozenset(("upstream_error", "broken", "refused_local"))
KNOWN_BIASES = (
    "Only finished attempts present in the usage store are counted; a line the ledger writer dropped is absent.",
    "A machine whose ledger root is not ingested, or whose proxy does not write the ledger, is BLIND, not idle.",
    "A window without a store line has no lane entries: this is unknown traffic, never a fleet-wide zero.",
    "For a lane with no request in a read window, requests is 0 and token totals are null (unknown), not 0.",
    "Input tokens exclude cache_read and cache_create; see the #1698 coherent usage rule.",
    "The native wire can lose the cache split and a parser seed can publish in=100/out=1 when upstream sent no usage.",
    "Provider and model dimensions use the store's normalised provider_family and the concrete model_served; null is kept as null.",
    "errors counts upstream_error, broken and refused_local; client_cancel is not an upstream error.",
    "Windows end at the current whole UTC hour and start 2, 6 or 24 hours earlier; the current partial hour is excluded.",
    "The export is a snapshot of the store as read, not live proxy state; generated_at is not the last request time.",
    "Registering and scheduling this exporter is a separate hub-seat gesture; this command performs one export only.",
    "A lane label is the store's normalised machine:workspace; an unattributed workspace is (unknown), a missing machine (none), a cwd-tail workspace its leaf or (worktree).",
    "blind is null with a blind_reason when the store declares no fleet; [] is written only when a fleet was assessed.",
    "complete_until bounds the hours known to be fully read; null means not concluded, and complete_until_reason says why.",
)
NO_FLEET_REASON = ("not measured: the store declares no fleet"
                   " (usage_store.py ingest --fleet lists its machines)")


def _hour(moment):
    return moment.strftime("%Y-%m-%dT%H")


def completeness(conn, live_roots, until_dt):
    """(complete_until, None), or (None, why the rule cannot conclude).

    The hour H that ends at `until_dt` is complete when, for every live root:
    the store holds a line of that root at or after `until_dt` (the ledger has
    moved past H), and the cursor of H's day file is at the end of the file as
    the last ingestion pass saw it (no line of H is left to read).
    """
    if not live_roots:
        return None, "not measured: no ledger root was declared to check"
    until = _hour(until_dt)
    day = (until_dt - datetime.timedelta(hours=1)).strftime("%Y-%m-%d")
    day_name = os.path.normcase("usage-%s%s" % (day, usage_store.LEDGER_SUFFIX))
    cursors = conn.execute('SELECT "file", root, size, "offset" FROM files').fetchall()
    for root in live_roots:
        wanted = os.path.normcase(os.path.abspath(root))
        held = [row for row in cursors if os.path.normcase(row[1]) == wanted]
        if not held:
            return None, "not concluded: no ledger file of %s was ingested" % root
        moved_on = conn.execute(
            'SELECT 1 FROM requests r JOIN files f ON f."file" = r."file"'
            ' WHERE r."ts_hour" >= ? AND f.root = ? LIMIT 1', (until, held[0][1])).fetchone()
        if moved_on is None:
            return None, ("not concluded: no line at or after %s:00Z under %s;"
                          " the hour before it is unknown, not quiet" % (until, root))
        day_files = [row for row in held if os.path.basename(row[0]) == day_name]
        if not day_files:
            return None, "not concluded: no ledger file of %s was ingested under %s" % (day, root)
        for name, _root, size, offset in day_files:
            if offset < size:
                return None, ("not concluded: the cursor of %s is behind (%d of %d bytes)"
                              % (name, offset, size))
    return until + ":00:00Z", None


def _empty_window(since, until):
    return {"requests": 0, "input_tokens": None, "output_tokens": None,
            "by_provider": {}, "by_model": {}, "errors": 0, "last_request_utc": None,
            "since": since, "until": until}


def _breakdown(rows, dimension):
    out = {}
    for row in rows:
        key = row["dims"][dimension]
        # JSON object keys are strings.  Keep an unknown dimension visible,
        # without inventing a provider/model value for the null in the store.
        label = "null" if key is None else str(key)
        item = out.setdefault(label, {"requests": 0, "input_tokens": 0, "output_tokens": 0,
                                      "input_tokens_known": False, "output_tokens_known": False})
        item["requests"] += row["n"] or 0
        for public, source in (("input_tokens", "in"), ("output_tokens", "out")):
            if row[source] is not None:
                item[public] += row[source]
                item[public + "_known"] = True
    for item in out.values():
        for public in ("input_tokens", "output_tokens"):
            if not item.pop(public + "_known"):
                item[public] = None
    return dict(sorted(out.items()))


def _add_sums(target, payload):
    target["requests"] += payload["n"] or 0
    for public, source in (("input_tokens", "in"), ("output_tokens", "out")):
        if payload[source] is not None:
            if target[public] is None:
                target[public] = 0
            target[public] += payload[source]


def _validate_totals(payload, lane_rows):
    """The unfiltered lane query is the independent total of the lane rows."""
    expected = dict(lane_rows["total"])
    actual = {"requests": 0, "input_tokens": None, "output_tokens": None}
    for lane in payload["lanes"].values():
        for short, _consumer, _hours in WINDOWS:
            if short not in lane:
                continue
            row = lane[short]
            _add_sums(actual, {"n": row["requests"], "in": row["input_tokens"], "out": row["output_tokens"]})
    for public, key in (("requests", "n"), ("input_tokens", "in"), ("output_tokens", "out")):
        if actual[public] != expected[key]:
            raise usage_store.StoreError("export conservation failed for %s: %r != query total %r"
                                         % (public, actual[public], expected[key]))


def _coverage_with_blind(coverage):
    """A fleet that is not declared is 'not measured', never an empty blind list.

    `usage_store.coverage_summary` computes `blind` from the fleet stored in
    the database; with none declared it returns `fleet: null` and `blind: []`,
    which a consumer cannot tell from "every machine was seen".  This export
    writes `blind: null` plus `blind_reason` in that case and leaves a real
    assessment untouched.
    """
    if coverage.get("fleet") is not None:
        return coverage
    marked = dict(coverage)
    marked["blind"] = None
    marked["blind_reason"] = NO_FLEET_REASON
    return marked


def build_payload(db, now=None, live_roots=()):
    """Read one store and return the serialisable export, writing nothing."""
    if now is None:
        now = datetime.datetime.now(datetime.timezone.utc)
    if now.tzinfo is None:
        raise ValueError("now must be timezone-aware UTC")
    now = now.astimezone(datetime.timezone.utc)
    until_dt = now.replace(minute=0, second=0, microsecond=0)
    payload = {"generated_at": now.replace(microsecond=0).isoformat().replace("+00:00", "Z"),
               "schema": SCHEMA, "coverage": {}, "known_biases": list(KNOWN_BIASES), "lanes": {}}
    conn = usage_query._open(str(db))
    try:
        complete_until, reason = completeness(conn, live_roots, until_dt)
    finally:
        conn.close()
    payload["complete_until"] = complete_until
    if complete_until is None:
        payload["complete_until_reason"] = reason
    for short, consumer, hours in sorted(WINDOWS, key=lambda item: item[2], reverse=True):
        since_dt = until_dt - datetime.timedelta(hours=hours)
        since, until = _hour(since_dt), _hour(until_dt)
        bounds = ("--since", since, "--until", until)
        lane_rows, _, _ = usage_query.run(["--db", str(db), "top", *bounds,
                                           "--by", "machine_ws", "--top", "1000000000", "--json"])
        coverage = lane_rows["coverage"]
        # Every query re-reads the same immutable window.  Its own coverage is
        # retained verbatim; a zero-line window is not decorated with fake lanes.
        payload["coverage"][short] = _coverage_with_blind(coverage)
        if not coverage["lines"]:
            continue
        # A lane seen in a wider window must expose all three windows.  Zeros
        # here mean "the store read this window and this lane has no request",
        # unlike an empty global coverage, which means the traffic is unknown.
        for known in payload["lanes"].values():
            known[short] = _empty_window(since, until)
            known["windows"][consumer] = known[short]
        window_lanes = {}
        for row in lane_rows["rows"]:
            lane = row["dims"]["machine_ws"]
            item = _empty_window(since, until)
            _add_sums(item, row)
            item["last_request_utc"] = None  # filled by the timestamp query below
            window_lanes[lane] = item
            if lane not in payload["lanes"]:
                payload["lanes"][lane] = {"windows": {}}
            payload["lanes"][lane][short] = item
            payload["lanes"][lane]["windows"][consumer] = item
        if not window_lanes:
            continue

        # These reads stay in L3.  The grouped aggregate supplies the last
        # ledger timestamp exactly; no capture corpus and no raw NDJSON walk.
        grouped, _, _ = usage_query.run(["--db", str(db), "top", *bounds,
                                         "--by", "machine_ws,provider,model", "--top", "1000000000", "--json"])
        if grouped["coverage"]["lines"] != coverage["lines"]:
            raise usage_store.StoreError("store changed between export reads for %s..%s" % (since, until))
        providers, models, stamps = {}, {}, {}
        for row in grouped["rows"]:
            lane = row["dims"]["machine_ws"]
            providers.setdefault(lane, []).append({"dims": {"provider": row["dims"]["provider"]},
                                                   "n": row["n"], "in": row["in"], "out": row["out"]})
            models.setdefault(lane, []).append({"dims": {"model": row["dims"]["model"]},
                                                "n": row["n"], "in": row["in"], "out": row["out"]})
        # Last request and error count are read from the same facts in the
        # store.  The lane label is the normalised `machine:workspace` of
        # agg_hour (usage-query.py DIMS["machine_ws"]); requests keeps the raw
        # columns, so the stamp groups on those raw columns and labels each
        # group with the SAME normalisation (usage_dims.workspace, with the
        # store's fold map).  Reading requests by the label verbatim loses
        # every lane whose workspace came from the cwd tail or is the
        # unattributed `(unknown)` bucket.
        conn = usage_query._open(str(db))
        try:
            fold = usage_store.meta_get(conn, "fold", {})
            workspace_of = usage_store._dims().workspace
            stamps = {}
            for machine, ws_raw, cwd_tail, stamp in conn.execute(
                    'SELECT "machine", "workspace", "cwd_tail", MAX("ts") FROM requests'
                    ' WHERE "ts_hour" >= ? AND "ts_hour" < ?'
                    ' GROUP BY "machine", "workspace", "cwd_tail"', (since, until)):
                label = "%s:%s" % ("(none)" if machine is None else machine,
                                   workspace_of(ws_raw, cwd_tail, fold))
                previous = stamps.get(label)
                if stamp is not None and (previous is None or stamp > previous):
                    stamps[label] = stamp
            for lane in window_lanes:
                stamp = stamps.get(lane)
                if stamp is None:
                    raise usage_store.StoreError(
                        "no request timestamp for lane %s in %s..%s: its label matches"
                        " no requests row" % (lane, since, until))
                window_lanes[lane]["last_request_utc"] = stamp
                machine, workspace = lane.split(":", 1)
                machine = None if machine == "(none)" else machine
                workspace = None if workspace == "(none)" else workspace
                errors = conn.execute(
                    'SELECT COALESCE(SUM(n), 0) FROM agg_hour WHERE hour >= ? AND hour < ?'
                    ' AND "machine" IS ? AND "workspace" IS ? AND status IN (?, ?, ?)',
                    (since, until, machine, workspace, *sorted(ERROR_STATUSES))).fetchone()[0]
                window_lanes[lane]["errors"] = errors
        finally:
            conn.close()
        for lane, item in window_lanes.items():
            item["by_provider"] = _breakdown(providers.get(lane, []), "provider")
            item["by_model"] = _breakdown(models.get(lane, []), "model")
        # _validate_totals reads this window's flat names only, before the next
        # window is added.  It compares against usage-query, never against the
        # export's own breakdown as its oracle.
        _validate_totals({"lanes": {lane: {short: item} for lane, item in window_lanes.items()}}, lane_rows)
    return payload


def write_atomic(out, payload):
    """Write one complete JSON document, then replace `out` atomically."""
    out = Path(out).expanduser().resolve()
    if not out.parent.is_dir():
        raise OSError("output directory is not an existing directory: %s" % out.parent)
    data = (json.dumps(payload, ensure_ascii=False, indent=2) + "\n").encode("utf-8")
    fd, temporary = tempfile.mkstemp(prefix="." + out.name + ".", suffix=".tmp", dir=str(out.parent))
    try:
        with os.fdopen(fd, "wb") as stream:
            stream.write(data)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, out)
    except Exception:
        try:
            os.unlink(temporary)
        except OSError:
            pass
        raise
    return out


def main(argv=None, now=None):
    parser = argparse.ArgumentParser(prog="hub-traffic-export.py", description=__doc__.splitlines()[0])
    parser.add_argument("--db", default=usage_store.DEFAULT_DB, metavar="STORE",
                        help="usage store to read (default ~/.claudish/usage.sqlite)")
    parser.add_argument("--out", required=True, metavar="JSON", help="complete destination path; no default Drive path")
    args = parser.parse_args(argv)
    try:
        payload = build_payload(args.db, now=now)
        out = write_atomic(args.out, payload)
    except (usage_store.StoreError, ValueError, sqlite3.Error, OSError) as exc:
        print("hub-traffic-export: output %s: %s" % (args.out, exc), file=sys.stderr)
        return 1
    print("hub-traffic-export: wrote %s (%d lanes)" % (out, len(payload["lanes"])))
    return 0


if __name__ == "__main__":
    sys.exit(main())
