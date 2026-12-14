#!/usr/bin/env python3
"""Impact of a window (a relay restart, an outage) on the WAN entry, read from the IIS site log.

Counts only. Never selects, prints or aggregates a client or server address: the
column set is taken from the ``#Fields:`` header and only time / status /
substatus / win32-status / time-taken are bound to a value.

A data line whose token count disagrees with its header is SKIPPED and counted
(``skipped=``), never misread -- an IIS user agent is not quoted, so a user agent
of several words shifts every column after it. Measured on the site-49 log of
13/12: 42 rows of 21 120 carry 15 extra tokens.

The log line's time is the END of the request; ``time-taken`` is milliseconds.

Usage: python -I scripts/diagnostic/iis49/iis_impact.py <log> <start UTC HH:MM:SS> <end UTC HH:MM:SS> [...]
       (windows are pairs; several windows may be given)

Exit 2 on a usage error, 1 when the file carries no ``#Fields`` header or misses a
required column, 0 when the windows were measured.
"""
import sys
from collections import Counter

NEED = ["time", "sc-status", "sc-substatus", "sc-win32-status", "time-taken"]
SLOW_MS = 9000.0


def fields_of(path):
    cols = None
    with open(path, "r", encoding="utf-8-sig", errors="replace") as fh:
        for line in fh:
            if line.startswith("#Fields:"):
                cols = line[len("#Fields:"):].split()
                break
    return cols


def measure(path, windows):
    """Per window: requests, non-200 by (status, substatus, win32), per-minute totals and slow count.

    -> (report lines, exit code). `windows` is a list of (start, end) HH:MM:SS strings.
    """
    cols = fields_of(path)
    if not cols:
        return ["no #Fields header"], 1
    idx = {name: i for i, name in enumerate(cols)}
    missing = [n for n in NEED if n not in idx]
    if missing:
        return ["missing columns: %s" % missing], 1
    it, ist, isub, iw, itt = (idx[n] for n in NEED)
    total = Counter()
    nonok = [Counter() for _ in windows]
    per_min = [Counter() for _ in windows]
    slow = [Counter() for _ in windows]
    first = last = None
    n = skipped = 0
    with open(path, "r", encoding="utf-8-sig", errors="replace") as fh:
        for line in fh:
            if not line or line[0] == "#":
                continue
            p = line.split()
            if len(p) != len(cols):
                skipped += 1
                continue
            t = p[it]
            n += 1
            if first is None or t < first:
                first = t
            if last is None or t > last:
                last = t
            for w, (a, b) in enumerate(windows):
                if a <= t <= b:
                    total[w] += 1
                    key = (p[ist], p[isub], p[iw])
                    if p[ist] != "200":
                        nonok[w][key] += 1
                    per_min[w][t[:5]] += 1
                    try:
                        if float(p[itt]) >= SLOW_MS:
                            slow[w][t[:5]] += 1
                    except ValueError:
                        pass
    out = ["file lines=%d skipped=%d first=%s last=%s" % (n, skipped, first, last)]
    for w, (a, b) in enumerate(windows):
        out.append("--- window %s..%s requests=%d non200=%d over9s=%d"
                   % (a, b, total[w], sum(nonok[w].values()), sum(slow[w].values())))
        for key, c in sorted(nonok[w].items(), key=lambda kv: -kv[1]):
            out.append("    non200 status=%s.%s win32=%s count=%d" % (key[0], key[1], key[2], c))
        for m in sorted(per_min[w]):
            out.append("    %s total=%d over9s=%d" % (m, per_min[w][m], slow[w][m]))
    return out, 0


def main(argv):
    if len(argv) < 4 or (len(argv) - 2) % 2:
        print("usage: iis_impact.py <log> <start> <end> [<start> <end> ...]")
        return 2
    windows = [(argv[k], argv[k + 1]) for k in range(2, len(argv), 2)]
    lines, rc = measure(argv[1], windows)
    for line in lines:
        print(line)
    return rc


if __name__ == "__main__":
    sys.exit(main(sys.argv))