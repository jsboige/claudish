#!/usr/bin/env python3
"""Analysis of a hold-probe run (hold_probe.py): per-leg stats, slow windows, the passive sampler.

Read-only on the probe outputs. Prints counts, durations, process names and pids only -- the probe
writes no address, and this reader binds no address column.

Reading rules: a slow reading is ``total_ms > --slow-ms`` (default 9000); readings of one leg are
merged into ONE window when a reading starts within ``--gap-s`` (default 15) of the previous end;
a window is ``PARTAGEE`` when any other leg (pipe, hub, ka5, ka30) carries a slow reading inside it
(+- 2 s) and ``IIS-SEUL`` otherwise; the INSIDE/OUTSIDE sampler aggregate uses the pipe, hub and
ka5 legs -- as measured on 13/12, the two definitions agree when no window is slow on ka30 alone.

Usage: python -I scripts/diagnostic/iis49/probe_analysis.py <probe output dir>
           [--legs legs-*.csv] [--sys sys-*.csv] [--slow-ms N] [--gap-s N] [--out FILE]

Exit 2 when the directory does not hold exactly one legs-*.csv and one sys-*.csv (an analysis over
nothing is not a green run).
"""
import argparse
import csv
import glob
import os
import sys
import time
from collections import Counter

LEGS = ("iis", "pipe", "hub", "ka5", "ka30", "ctl", "ka5_ctl", "ka30_ctl")
NUM_S = ("t_s", "dt_s", "sys_busy_pct", "w3wp_cpu_pct", "w3wp_threads", "w3wp_handles", "w3wp_ws_mb",
         "w3wp_active", "active_total", "pipe_cpu_pct", "pipe_threads", "arr_pool", "arr_other", "node_est",
         "tw_pipe", "ctl_cpu_pct", "hq_ms", "hq_active", "hq_queued", "hq_arrived", "hq_rejected", "hq_blocks")
LEG_NUM = ("t_start_s", "t_end_s", "total_ms", "connect_ms", "tls_ms", "ttfb_ms", "late_ms", "fail_ms")
LEG_INT = ("status", "bytes", "reused", "gen", "slot")


def fnum(v):
    try:
        return float(v)
    except (TypeError, ValueError):
        return None


def fint(v):
    try:
        return int(v)
    except (TypeError, ValueError):
        return None


def hms(x, ms=False):
    if x is None:
        return "-"
    return time.strftime("%H:%M:%S", time.gmtime(x)) + (".%03d" % int(round((x % 1) * 1000)) if ms else "Z")


def load_legs(path):
    with open(path, newline="", encoding="utf-8") as fh:
        rows = list(csv.DictReader(fh))
    for r in rows:
        for k in LEG_NUM:
            r[k] = fnum(r.get(k))
        for k in LEG_INT:
            r[k] = fint(r.get(k))
    return rows


def load_sys(path):
    with open(path, newline="", encoding="utf-8") as fh:
        rows = list(csv.DictReader(fh))
    for r in rows:
        for k in NUM_S:
            r[k] = fnum(r.get(k))
    return [r for r in rows if r["t_s"] is not None]


def q(vals, x):
    v = sorted(vals)
    return v[max(0, int(x * len(v) + 0.999999) - 1)] if v else None


def col(sel, key, nd=1):
    v = sorted(r[key] for r in sel if r.get(key) is not None)
    if not v:
        return "n=0"
    return "n=%d mean=%.*f min=%.*f p95=%.*f max=%.*f" % (len(v), nd, sum(v) / len(v), nd, v[0],
                                                         nd, q(v, 0.95), nd, v[-1])


def windows(rows, slow_ms=9000.0, gap_s=15.0):
    """Readings above slow_ms, merged when one starts within gap_s of the previous end."""
    rows = [r for r in rows if r.get("total_ms") is not None]
    o = []
    for r in sorted(rows, key=lambda r: (r["t_start_s"] or 0)):
        tot = r["total_ms"]
        if tot is None or tot <= slow_ms:
            continue
        if o and r["t_start_s"] <= o[-1]["end_s"] + gap_s:
            w = o[-1]
            w["end_s"] = max(w["end_s"], r["t_end_s"])
            w["n"] += 1
            w["n_err"] += 1 if r["err"] else 0
            w["rows"].append(r)
        else:
            o.append({"start_s": r["t_start_s"], "end_s": r["t_end_s"], "n": 1,
                      "n_err": 1 if r["err"] else 0, "rows": [r]})
    for w in o:
        w["dur_s"] = w["end_s"] - w["start_s"]
        w["max_ms"] = max(r["total_ms"] for r in w["rows"])
    return o


def report(legs, srows, slow_ms=9000.0, gap_s=15.0):
    """The report, as a list of lines."""
    out = []

    def p(s=""):
        out.append(s)

    by = {leg: sorted((r for r in legs if r["leg"] == leg), key=lambda r: (r["t_start_s"] or 0))
          for leg in LEGS}
    t0 = min(r["t_start_s"] for r in legs if r["t_start_s"] is not None)
    t1 = max(r["t_end_s"] for r in legs if r["t_end_s"] is not None)
    p("RUN start=%s end=%s dur_s=%.0f legs_rows=%d sys_rows=%d"
      % (hms(t0, True), hms(t1, True), t1 - t0, len(legs), len(srows)))
    p("sampler dt_s: %s ; sys first=%s last=%s"
      % (col(srows, "dt_s", 3), hms(srows[0]["t_s"]) if srows else "-",
         hms(srows[-1]["t_s"]) if srows else "-"))
    p("sampler errors: %s" % dict(Counter(r["err"] for r in srows if r["err"])))
    p("w3wp_pids: %s" % dict(Counter(r["w3wp_pid"] for r in srows if r["w3wp_pid"] is not None)))
    p("pipe_pids: %s" % dict(Counter(r["pipe_pid"] for r in srows if r["pipe_pid"] is not None)))
    p("ctl_pids: %s" % dict(Counter(r["ctl_pid"] for r in srows if r["ctl_pid"] is not None)))
    p()

    p("== LEGS")
    for leg in LEGS:
        rows = by[leg]
        ok = [r for r in rows if r["status"]]
        tot = [r["total_ms"] for r in ok]
        slots = [r["slot"] for r in rows if r["slot"] is not None]
        p("%s: n=%d answered=%d status=%s errors=%s"
          % (leg, len(rows), len(ok), dict(Counter(r["status"] for r in rows)),
             dict(Counter(r["err"] for r in rows if r["err"]))))
        p("    total_ms %s | over9s=%d | connect %s | tls %s | ttfb %s"
          % (col(ok, "total_ms"), sum(1 for x in tot if x > slow_ms), col(ok, "connect_ms"),
             col(ok, "tls_ms"), col(ok, "ttfb_ms")))
        p("    reused=%s gen=%s slots min/max=%s/%s late_ms %s"
          % (dict(Counter(r["reused"] for r in rows)), dict(Counter(r["gen"] for r in rows)),
             min(slots) if slots else "-", max(slots) if slots else "-", col(rows, "late_ms", 0)))
    p()

    p("== WINDOWS (> %g ms, merged at %g s)" % (slow_ms, gap_s))
    wins = {leg: windows(by[leg], slow_ms, gap_s) for leg in LEGS}
    for leg in LEGS:
        w = wins[leg]
        tot = sum(x["dur_s"] for x in w)
        p("%s: windows=%d slow_readings=%d covered_s=%.0f (%.1f %% of the run) max_ms=%s"
          % (leg, len(w), sum(x["n"] for x in w), tot, 100.0 * tot / (t1 - t0),
             max((x["max_ms"] for x in w), default=None)))
    p()

    p("== SAMPLER (whole run)")
    for k in ("w3wp_cpu_pct", "sys_busy_pct", "pipe_cpu_pct", "ctl_cpu_pct", "w3wp_active", "active_total",
              "arr_pool", "arr_other", "node_est", "tw_pipe", "w3wp_threads", "w3wp_handles", "w3wp_ws_mb",
              "hq_ms", "hq_active", "hq_queued", "hq_arrived", "hq_rejected", "hq_blocks"):
        p("    %s: %s" % (k, col(srows, k)))
    p("arr_pool histogram (value: seconds): %s"
      % dict(sorted(Counter(int(r["arr_pool"]) for r in srows if r["arr_pool"] is not None).items())))
    p("hq_queued histogram (value: readings): %s"
      % dict(sorted(Counter(int(r["hq_queued"]) for r in srows if r["hq_queued"] is not None).items())))
    hq = [r for r in srows if r["hq_arrived"] is not None]
    if len(hq) > 1:
        p("hq_arrived first=%.0f last=%.0f delta=%.0f over %.0f min (my iis leg = %d requests)"
          % (hq[0]["hq_arrived"], hq[-1]["hq_arrived"], hq[-1]["hq_arrived"] - hq[0]["hq_arrived"],
             (hq[-1]["t_s"] - hq[0]["t_s"]) / 60, len(by["iis"])))
    p("top (most frequent first entry): %s"
      % Counter((r["top"].split("|")[0].split("=")[0] if r["top"] else "") for r in srows).most_common(8))
    p()

    p("== IIS WINDOWS (detail)")
    TRACE = 4
    traced = 0
    iw = wins["iis"]
    for n, w in enumerate(iw, 1):
        a, b = w["start_s"], w["end_s"]
        sel = [r for r in srows if a <= r["t_s"] <= b]
        pre = [r for r in srows if a - 30 <= r["t_s"] < a]
        post = [r for r in srows if b < r["t_s"] <= b + 30]
        oth = {}
        for leg in ("pipe", "hub", "ka5", "ka30"):
            s2 = [r for r in by[leg] if r["t_start_s"] is not None and a - 2 <= r["t_start_s"] <= b + 2]
            oth[leg] = (len(s2), max((r["total_ms"] for r in s2), default=None),
                        sum(1 for r in s2 if r["status"] and r["total_ms"] > slow_ms))
        shared = any(v[2] for v in oth.values())
        ends = sorted((r["t_end_s"], r["total_ms"]) for r in w["rows"])
        last = ends[-1][0]
        together = sum(1 for e, _ in ends if e >= last - 1.0)
        p("--- W%02d %s -> %s dur=%.1fs slow_readings=%d max_ms=%.0f err=%d class=%s released_within_1s=%d/%d"
          % (n, hms(a), hms(b), w["dur_s"], w["n"], w["max_ms"], w["n_err"],
             "PARTAGEE" if shared else "IIS-SEUL", together, len(ends)))
        p("    iis ends (hms.msc / ms): " + " ".join("%s/%.0f" % (hms(e, True), d) for e, d in ends))
        p("    others in window (n, max_ms, over9s): " + " ".join("%s=%s" % (k, v) for k, v in oth.items()))
        hqsel = [r for r in sel if r["hq_queued"] is not None]
        hqs = ("readings=%d active=%s queued=%s arrived_delta=%s"
               % (len(hqsel), sorted(set(int(r["hq_active"]) for r in hqsel)),
                  sorted(set(int(r["hq_queued"]) for r in hqsel)),
                  (hqsel[-1]["hq_arrived"] - hqsel[0]["hq_arrived"]) if len(hqsel) > 1 else None)
               if hqsel else "no http.sys reading")
        p("    http.sys queue: %s" % hqs)
        p("    arr_pool in:  %s" % col(sel, "arr_pool"))
        p("    arr_pool pre30s: %s | post30s: %s" % (col(pre, "arr_pool"), col(post, "arr_pool")))
        p("    arr_other %s | node_est %s | tw_pipe %s"
          % (col(sel, "arr_other"), col(sel, "node_est"), col(sel, "tw_pipe")))
        p("    tw_pipe pre30s %s | post30s %s" % (col(pre, "tw_pipe"), col(post, "tw_pipe")))
        p("    w3wp_active %s | active_total %s" % (col(sel, "w3wp_active"), col(sel, "active_total")))
        p("    w3wp_cpu_pct %s | sys_busy_pct %s | pipe_cpu_pct %s | ctl_cpu_pct %s"
          % (col(sel, "w3wp_cpu_pct"), col(sel, "sys_busy_pct"), col(sel, "pipe_cpu_pct"),
             col(sel, "ctl_cpu_pct")))
        tops = Counter()
        for r in sel:
            for item in (r["top"] or "").split("|"):
                if item:
                    tops[item.split("=")[0]] += 1
        p("    top in window: %s" % tops.most_common(6))
        if traced < TRACE and w["dur_s"] >= 20:
            traced += 1
            p("    trace (t arr_pool arr_other node_est tw_pipe w3wp_active active_total w3wp_cpu "
              "sys_busy pipe_cpu hq_act hq_queued):")
            for r in [x for x in srows if a - 6 <= x["t_s"] <= b + 6]:
                def g(k, d=0):
                    return "-" if r[k] is None else "%.*f" % (d, r[k])
                p("      %s %s %s %s %s %s %s %s %s %s %s %s"
                  % (hms(r["t_s"]), g("arr_pool"), g("arr_other"), g("node_est"), g("tw_pipe"),
                     g("w3wp_active"), g("active_total"), g("w3wp_cpu_pct", 1), g("sys_busy_pct", 1),
                     g("pipe_cpu_pct", 1), g("hq_active"), g("hq_queued")))
    p()

    inside_iis = []
    for w in iw:
        a, b = w["start_s"], w["end_s"]
        s2 = [r for r in by["pipe"] if r["t_start_s"] is not None and a - 2 <= r["t_start_s"] <= b + 2] + \
             [r for r in by["hub"] if r["t_start_s"] is not None and a - 2 <= r["t_start_s"] <= b + 2] + \
             [r for r in by["ka5"] if r["t_start_s"] is not None and a - 2 <= r["t_start_s"] <= b + 2]
        if not any(r["status"] and r["total_ms"] > slow_ms for r in s2):
            inside_iis.append(w)

    def within(t):
        return any(w["start_s"] <= t <= w["end_s"] for w in inside_iis)

    ins = [r for r in srows if within(r["t_s"])]
    outs = [r for r in srows if not within(r["t_s"])
            and not any(w["start_s"] - 30 <= r["t_s"] <= w["end_s"] + 30 for w in iw)]
    cov = sum(w["dur_s"] for w in inside_iis)
    p("== IIS-SEUL windows: %d covered_s=%.0f (%.1f %% of the run) ; sampler rows inside=%d "
      "outside(any iis window +-30s)=%d"
      % (len(inside_iis), cov, 100.0 * cov / (t1 - t0), len(ins), len(outs)))
    for k in ("arr_pool", "arr_other", "node_est", "tw_pipe", "w3wp_active", "active_total", "w3wp_cpu_pct",
              "sys_busy_pct", "pipe_cpu_pct", "ctl_cpu_pct", "hq_active", "hq_queued"):
        p("    %s: INSIDE %s | OUTSIDE %s" % (k, col(ins, k), col(outs, k)))
    p("    arr_pool INSIDE histogram: %s"
      % dict(sorted(Counter(int(r["arr_pool"]) for r in ins if r["arr_pool"] is not None).items())))
    p("    arr_pool OUTSIDE histogram: %s"
      % dict(sorted(Counter(int(r["arr_pool"]) for r in outs if r["arr_pool"] is not None).items())))
    return out


def find_one(base, pattern):
    hits = sorted(glob.glob(os.path.join(base, pattern)))
    return hits[0] if len(hits) == 1 else None


def main(argv):
    ap = argparse.ArgumentParser(description="analysis of a hold-probe run")
    ap.add_argument("dir")
    ap.add_argument("--legs", help="legs-*.csv (default: the only one under <dir>)")
    ap.add_argument("--sys", help="sys-*.csv (default: the only one under <dir>)")
    ap.add_argument("--slow-ms", type=float, default=9000.0)
    ap.add_argument("--gap-s", type=float, default=15.0)
    ap.add_argument("--out")
    args = ap.parse_args(argv[1:])
    legs_path = args.legs or find_one(args.dir, "legs-*.csv")
    sys_path = args.sys or find_one(args.dir, "sys-*.csv")
    if not legs_path or not sys_path:
        print("need exactly one legs-*.csv and one sys-*.csv under %s (or --legs/--sys)" % args.dir,
              file=sys.stderr)
        return 2
    legs, srows = load_legs(legs_path), load_sys(sys_path)
    if not legs:
        print("no leg row to analyse", file=sys.stderr)
        return 2
    lines = report(legs, srows, args.slow_ms, args.gap_s)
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