#!/usr/bin/env python3
"""Site log vs a hold-probe CSV: in-flight concurrency, who holds the slots, FIFO order.

Read-only. The columns bound to a value are eight, by NAME, from the file's own
``#Fields:`` header: date, time, time-taken, sc-status, sc-substatus,
sc-win32-status, cs-uri-stem and cs(User-Agent). Never bound: c-ip, s-ip,
c-port, s-port, cs-username, cs(Referer) -- an address cannot leak from a value
that was never read. URIs are printed as stems only (no query string), and only
for the most frequent ones.

A data line whose token count disagrees with its header is SKIPPED and counted
(``skipped=``), never misread (an unquoted IIS user agent of several words adds
tokens and shifts every column after it).

Reading rules: the log line's time is the END of the request; an in-flight series
built from it counts a request from ``end - time-taken`` to ``end``; requests are
selected by END time inside the window.

Usage:
    python -I scripts/diagnostic/iis49/iis_concurrency.py <log> <date YYYY-MM-DD> <start HH:MM:SS> <end HH:MM:SS> [<legs csv>] [--ua UA] [--slow-ms N] [--out FILE]

The optional legs CSV is a hold-probe ``legs-*.csv``; the pairing between its
``iis`` leg and the log rows carrying ``--ua`` is by time-taken +/- 50 ms.
Exit 2 on a usage error, 1 when the log carries no ``#Fields`` header or misses a
column this reader needs, 0 when the window was measured (a missing legs file is
reported as skipped, never fatal).
"""
import argparse
import csv
import sys
import time
from collections import Counter, defaultdict
from datetime import date, datetime, timezone

READ = ("date", "time", "time-taken", "sc-status", "sc-substatus", "sc-win32-status", "cs-uri-stem",
        "cs(User-Agent)")
NEED = ("date", "time", "time-taken")
PAIR_TOL_MS = 50.0


def epoch(d, t):
    return datetime.combine(d, t, tzinfo=timezone.utc).timestamp()


def hms(x):
    return time.strftime("%H:%M:%S", time.gmtime(x)) + "Z"


def fields_of(path):
    with open(path, encoding="utf-8-sig", errors="replace") as fh:
        for line in fh:
            if line.startswith("#Fields:"):
                return line[len("#Fields:"):].split()
    return None


def load(path, t0, t1):
    """(rows ended inside the window, counters, field names). Binds only the READ columns."""
    fields = fields_of(path)
    if not fields:
        return None, {"error": "no #Fields header"}
    idx = {name: i for i, name in enumerate(fields)}
    missing = [n for n in NEED if n not in idx]
    if missing:
        return None, {"error": "missing columns: %s" % missing}
    keep = {name: idx[name] for name in READ if name in idx}
    reqs, n_all, skipped = [], 0, 0
    with open(path, encoding="utf-8-sig", errors="replace") as fh:
        for line in fh:
            line = line.rstrip("\r\n")
            if not line or line.startswith("#"):
                continue
            parts = line.split()
            if len(parts) != len(fields):
                skipped += 1
                continue
            n_all += 1
            row = {name: parts[i] for name, i in keep.items()}
            try:
                d = datetime.strptime(row["date"], "%Y-%m-%d").date()
                tt = datetime.strptime(row["time"], "%H:%M:%S").time()
                ms = float(row["time-taken"])
            except (KeyError, ValueError):
                continue
            e = epoch(d, tt)
            reqs.append({"e": e, "s": e - ms / 1000.0, "ms": ms, "st": row.get("sc-status"),
                         "sub": row.get("sc-substatus"), "w32": row.get("sc-win32-status"),
                         "stem": row.get("cs-uri-stem", ""), "ua": row.get("cs(User-Agent)")})
    win = [r for r in reqs if t0 <= r["e"] <= t1]
    return {"reqs": reqs, "win": win, "n_all": n_all, "skipped": skipped, "fields": fields,
            "has_ua": "cs(User-Agent)" in fields}, {}


def inflight(win, t0, t1):
    """In-flight series at 1 s resolution: a request occupies [end - time-taken, end]."""
    n = int(t1 - t0) + 2
    diff = [0] * (n + 1)
    for r in win:
        a = max(0, int(r["s"] - t0))
        b = min(n - 1, int(r["e"] - t0))
        if b >= a:
            diff[a] += 1
            diff[b + 1] -= 1
    cur, series = 0, []
    for k in range(n):
        cur += diff[k]
        series.append(cur)
    return series


def overtaken(win, slow):
    """Per slow request: how many requests ARRIVED later (start > start + 1 s) and ENDED earlier
    (end <= end - 1 s). A FIFO queue yields 0 for the slow request it is holding.

    Every request is examined. The reader of 13/12 stopped at the first later arrival that
    outlived the slow request, which hid every short request that came after that one: a count
    of 0 could be the exit, not the order.
    """
    out = []
    for r in slow:
        s_after, e_before = r["s"] + 1.0, r["e"] - 1.0
        out.append(sum(1 for x in win if x["s"] > s_after and x["e"] <= e_before))
    return out


def dist(v):
    if not v:
        return "n=0"
    v2 = sorted(v)
    return ("n=%d median=%d max=%d zero=%d le2=%d ge5=%d"
            % (len(v), v2[len(v2) // 2], v2[-1], sum(1 for x in v if x == 0),
               sum(1 for x in v if x <= 2), sum(1 for x in v if x >= 5)))


def legs_pairing(legs_path, rows, ua):
    """(line) pairing the legs CSV's iis leg with log rows carrying `ua`, by time-taken +-50 ms."""
    try:
        with open(legs_path, newline="", encoding="utf-8") as fh:
            legs = [r for r in csv.DictReader(fh) if r.get("leg") == "iis"]
    except OSError as e:
        return "legs pairing skipped: %s" % type(e).__name__
    tot = sorted(r["ms"] for r in rows if r.get("ua") == ua) if rows else []
    hit = 0
    for r in legs:
        if not r.get("total_ms"):
            continue
        x = float(r["total_ms"])
        if any(abs(x - y) <= PAIR_TOL_MS for y in tot):
            hit += 1
    return ("pairing legs(iis answered) vs log rows with UA '%s' by time-taken +-%g ms: %d/%d"
            % (ua, PAIR_TOL_MS, hit, sum(1 for r in legs if r.get("total_ms"))))


def analyse(loaded, t0, t1, t0s, t1s, ua, legs_path=None, slow_ms=9000.0):
    """The report, as a list of lines."""
    win, has_ua = loaded["win"], loaded["has_ua"]
    out = ["log rows total=%d parsed=%d skipped=%d" % (loaded["n_all"], len(loaded["reqs"]),
                                                       loaded["skipped"]),
           "header field names: " + " | ".join(loaded["fields"]),
           "run window %sZ..%sZ: requests ended inside = %d" % (t0s, t1s, len(win))]
    mine = [r for r in win if has_ua and r["ua"] == ua]
    out.append("my probe's rows by UA: %d (UA field present: %s)" % (len(mine), has_ua))

    series = inflight(win, t0, t1)
    hist = Counter(series)
    out.append("in-flight (log-derived): mean=%.1f max=%d histogram(count: seconds)=%s"
               % (sum(series) / len(series), max(series), dict(sorted(hist.items()))))
    ten = sum(v for k, v in hist.items() if k >= 10)
    out.append("seconds with in-flight >= 10: %d (%.1f %%) ; >= 9: %d ; <= 4: %d"
               % (ten, 100.0 * ten / len(series), sum(v for k, v in hist.items() if k >= 9),
                  sum(v for k, v in hist.items() if k <= 4)))

    by_stem = defaultdict(list)
    for r in win:
        by_stem[r["stem"] or "?"].append(r["ms"])
    dur = t1 - t0
    out.append("== per stem (n, median ms, p99 ms, request-seconds, mean in-flight contribution)")
    for stem, v in sorted(by_stem.items(), key=lambda kv: -sum(kv[1]))[:12]:
        v2 = sorted(v)
        out.append("    %s: n=%d median=%d p99=%d max=%d req_s=%d inflight=%.2f"
                   % (stem[:60], len(v), v2[len(v2) // 2], v2[max(0, int(0.99 * len(v2)) - 1)],
                      v2[-1], sum(v) / 1000, sum(v) / 1000 / dur))
    long = Counter((r["stem"] or "?") for r in win if r["ms"] >= 30000)
    out.append("requests >= 30 s by stem: %s ; >= 9 s: %d of %d ; >= 9 s not mine: %d"
               % (dict(long.most_common(8)), sum(1 for r in win if r["ms"] >= slow_ms), len(win),
                  sum(1 for r in win if r["ms"] >= slow_ms
                      and not (has_ua and r["ua"] == ua))))
    out.append("status in window: %s"
               % dict(Counter((r["st"], r["sub"], r["w32"]) for r in win if r["st"] != "200")
                      .most_common(10)))

    slow = [r for r in win if r["ms"] >= slow_ms]
    ov = overtaken(win, slow)
    is_mine = lambda r: has_ua and r["ua"] == ua
    out.append("== FIFO ORDER TEST on slow requests (>= %g ms): number of requests that ARRIVED "
               "later and ENDED earlier" % slow_ms)
    out.append("    mine: %s" % dist([k for r, k in zip(slow, ov) if is_mine(r)]))
    out.append("    others: %s" % dist([k for r, k in zip(slow, ov) if not is_mine(r)]))
    out.append("== slow requests, mine (start, end, ms, status, in-flight at start (log), overtaken_by)")
    for r, k in sorted(zip(slow, ov), key=lambda rk: rk[0]["s"]):
        if is_mine(r):
            fl = series[max(0, int(r["s"] - t0))]
            out.append("    %s -> %s %8.0f ms st=%s.%s/%s inflight_at_start=%d overtaken_by=%d"
                       % (hms(r["s"]), hms(r["e"]), r["ms"], r["st"], r["sub"], r["w32"], fl, k))

    fl_slow = [series[max(0, int(r["s"] - t0))] for r in slow]
    fl_all = [series[max(0, int(r["s"] - t0))] for r in win if r["ms"] < slow_ms]
    out.append("in-flight at start: slow requests %s" % dict(sorted(Counter(fl_slow).items())))
    out.append("in-flight at start: fast requests %s" % dict(sorted(Counter(fl_all).items())))

    out.append("== non-200 in window (end time, ms, status.sub/win32)")
    for r in sorted((r for r in win if r["st"] != "200"), key=lambda r: r["e"])[:40]:
        out.append("    %s %8.0f ms %s.%s/%s %s"
                   % (hms(r["e"]), r["ms"], r["st"], r["sub"], r["w32"],
                      "MINE" if is_mine(r) else ""))
    if legs_path:
        out.append(legs_pairing(legs_path, mine, ua))
    return out


def main(argv):
    ap = argparse.ArgumentParser(description="in-flight concurrency, slot holders and FIFO order "
                                             "from an IIS site log")
    ap.add_argument("log")
    ap.add_argument("date", help="the log day, YYYY-MM-DD (UTC)")
    ap.add_argument("start", help="window start, HH:MM:SS (UTC)")
    ap.add_argument("end", help="window end, HH:MM:SS (UTC)")
    ap.add_argument("legs", nargs="?", help="optional hold-probe legs CSV")
    ap.add_argument("--ua", default="claudish-probe-po2023-iis49/2.0")
    ap.add_argument("--slow-ms", type=float, default=9000.0)
    ap.add_argument("--out")
    args = ap.parse_args(argv[1:])
    try:
        d = datetime.strptime(args.date, "%Y-%m-%d").date()
        t0s = datetime.strptime(args.start, "%H:%M:%S").time()
        t1s = datetime.strptime(args.end, "%H:%M:%S").time()
    except ValueError as e:
        print("argparse: %s" % e, file=sys.stderr)
        return 2
    t0, t1 = epoch(d, t0s), epoch(d, t1s)
    if t1 <= t0:
        print("the window end must be after its start", file=sys.stderr)
        return 2
    loaded, err = load(args.log, t0, t1)
    if loaded is None:
        print(err["error"], file=sys.stderr)
        return 1
    lines = analyse(loaded, t0, t1, args.start, args.end, args.ua, args.legs, args.slow_ms)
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