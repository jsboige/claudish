#!/usr/bin/env python3
"""Shape of a hold-probe run: file sizes, CSV headers, first/last rows, the summary, the log tail.

Read-only on the probe outputs. Prints counts, field names, the first and the last rows of each
CSV (hold_probe.py writes its legs by label, never an address), the summary and the tail of the
probe log.

Usage: python -I scripts/diagnostic/iis49/probe_shape.py <probe output dir> [--log FILE] [--tail K] [--out FILE]

Exit 2 when the directory holds no CSV: nothing to describe is not a green run.
"""
import argparse
import csv
import os
import sys


def shape(base, log=None, tail=25):
    """The report, as a list of lines."""
    out = ["FILE\t%s\t%d bytes" % (name, os.path.getsize(os.path.join(base, name)))
           for name in sorted(os.listdir(base))]
    for fn in sorted(n for n in os.listdir(base) if n.endswith(".csv")):
        with open(os.path.join(base, fn), newline="", encoding="utf-8") as f:
            rows = list(csv.reader(f))
        out.append("== %s: rows=%d cols=%d" % (fn, max(len(rows) - 1, 0), len(rows[0]) if rows else 0))
        if rows:
            out.append("HEADER: " + " | ".join(rows[0]))
        for row in rows[1:4]:
            out.append("FIRST: " + " | ".join(row))
        for row in rows[-3:] if len(rows) > 1 else []:
            out.append("LAST: " + " | ".join(row))
    sp = os.path.join(base, "summary.json")
    if os.path.exists(sp):
        out.append("== summary.json")
        with open(sp, encoding="utf-8") as f:
            out.append(f.read())
    if log and os.path.exists(log):
        out.append("== probe log (last %d lines)" % tail)
        with open(log, encoding="utf-8", errors="replace") as f:
            out.extend(f.read().splitlines()[-tail:])
    return out


def main(argv):
    ap = argparse.ArgumentParser(description="shape of a hold-probe output directory")
    ap.add_argument("dir")
    ap.add_argument("--log", help="the probe log, for its tail")
    ap.add_argument("--tail", type=int, default=25)
    ap.add_argument("--out")
    args = ap.parse_args(argv[1:])
    if not os.path.isdir(args.dir):
        print("not a directory: %s" % args.dir, file=sys.stderr)
        return 2
    if not any(n.endswith(".csv") for n in os.listdir(args.dir)):
        print("no CSV under %s" % args.dir, file=sys.stderr)
        return 2
    lines = shape(args.dir, args.log, args.tail)
    if args.out:
        with open(args.out, "w", encoding="utf-8") as fh:
            fh.write("\n".join(lines) + "\n")
        print("written", args.out, "lines", len(lines))
    else:
        for line in lines:
            print(line)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))