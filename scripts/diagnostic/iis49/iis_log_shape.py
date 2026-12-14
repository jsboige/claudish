#!/usr/bin/env python3
"""Structure-only look at an IIS W3C log: head/tail timestamps and per-minute counts.

Never prints an address column. The columns bound to a value are seven, by NAME,
from the file's own ``#Fields:`` header: ``date``, ``time``, ``sc-status``,
``sc-substatus``, ``sc-win32-status``, ``time-taken`` and ``cs-uri-stem`` (stems
only, first 24 characters). An address column (``c-ip``, ``s-ip``), a port, a
user name or a user agent is never among them: what is not read cannot be printed.

A data line whose token count disagrees with its header is SKIPPED and counted
(``skipped=``), never misread. The user-agent column of an IIS W3C log is not
quoted: a user agent of several words adds tokens and shifts every column after
it (``sc-status``, ``time-taken``...). Measured on the site-49 log of 13/12:
42 rows of 21 120 carry 15 extra tokens. The rule is the one
``scripts/iis-site-log-totals.py`` already keeps.

Reading rules: the time of a log line is the END of the request; ``time-taken``
is in milliseconds.

Usage: python -I scripts/diagnostic/iis49/iis_log_shape.py <log> [tail_minutes=N] [tail_lines=K]

Exit 0 when the file was read. A file without a ``#Fields:`` header prints
``field_count=0`` and no row: nothing is inferred.
"""
import sys
from collections import Counter

# The only columns this reader binds to a value. By name: the order of the
# columns is the file's, read from its own #Fields: line.
READ = ("date", "time", "sc-status", "sc-substatus", "sc-win32-status", "time-taken", "cs-uri-stem")


def bind(fields, parts):
    """{name: value} for the READ columns only."""
    idx = {name: i for i, name in enumerate(fields)}
    return {name: parts[idx[name]] for name in READ if name in idx}


def shape(path, tail_lines=6):
    """Rows, first/last time, per-minute counters, the header lines and the last rows."""
    cols = None
    heads = []
    rows = skipped = 0
    first = last = None
    per_min = Counter()
    non200_min = Counter()
    tail = []
    with open(path, "r", encoding="utf-8-sig", errors="replace") as fh:
        for line in fh:
            if line.startswith("#"):
                heads.append(line.rstrip("\r\n")[:160])
                if line.startswith("#Fields:"):
                    cols = line[len("#Fields:"):].split()
                continue
            if cols is None:
                continue                        # a data line before the header names no column
            p = line.split()
            if len(p) != len(cols):
                skipped += 1                    # token/field mismatch: skip, never misread
                continue
            rows += 1
            rec = bind(cols, p)
            t = rec.get("time", "?")
            if first is None:
                first = t
            last = t
            per_min[t[:5]] += 1
            if rec.get("sc-status") != "200":
                non200_min[t[:5]] += 1
            tail.append((rec.get("date", "?"), t, rec.get("sc-status"),
                         rec.get("sc-substatus"), rec.get("sc-win32-status"),
                         rec.get("time-taken"), rec.get("cs-uri-stem", "")[:24]))
            if len(tail) > tail_lines:
                tail.pop(0)
    return {"rows": rows, "skipped": skipped, "first": first, "last": last, "heads": heads,
            "field_count": len(cols) if cols else 0, "per_min": per_min, "non200_min": non200_min,
            "tail": tail}


def report(s, tail_min=20):
    """The report as a list of lines (ASCII: CI prints it under cp1252 too)."""
    out = ["rows=%d skipped=%d first=%s last=%s" % (s["rows"], s["skipped"], s["first"], s["last"]),
           "headers:"]
    out += ["  " + h for h in s["heads"] if not h.startswith("#Fields:")]
    out.append("field_count=%d" % s["field_count"])
    if s["last"]:
        keys = sorted(s["per_min"])
        out.append("last %d minutes with rows:" % tail_min)
        for k in keys[-tail_min:]:
            out.append("  %s rows=%d non200=%d" % (k, s["per_min"][k], s["non200_min"][k]))
    out.append("tail (no address columns):")
    out += ["  %s %s status=%s.%s win32=%s time-taken=%s uri=%s" % r for r in s["tail"]]
    return out


def main(argv):
    if len(argv) < 2:
        print(__doc__)
        return 2
    tail_min, tail_lines = 20, 6
    for a in argv[2:]:
        k, _, v = a.partition("=")
        if k == "tail_minutes":
            tail_min = int(v)
        elif k == "tail_lines":
            tail_lines = int(v)
    for line in report(shape(argv[1], tail_lines), tail_min):
        print(line)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
