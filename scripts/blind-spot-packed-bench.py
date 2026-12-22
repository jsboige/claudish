#!/usr/bin/env python3
"""blind-spot-packed-bench.py — wall time of the packed leg of the blind-spot count (#1898).

WHY. #1898 adds one step to `native-consumption.py --leak-policy`: after the
day parts of the window are extracted (a cost the exact reader already paid),
their request envelopes are counted into the coverage block
(`blind_spot.count_packed_requests`). The issue asks for the added wall time
on one packed hour to be written in the PR, and a figure nobody can replay is
a claim — this is the measurer.

WHAT IT MEASURES, all wall-clock seconds, on a SYNTHETIC corpus (never the
hub's own parts: a real part is solid and several GB, this one is built here):

  extract   partial_parts.read_members() of ONE part holding N request
            envelopes — the pre-#1898 cost of the exact reader. Reported for
            scale; the fix does not add it.
  count16   count_packed_requests() on the freshly extracted files, 16
            workers (the reader's default) — the cost #1898 ADDS.
  count1    the same on one worker — the serial reference.

A control that cannot fail proves nothing: every run checks the per-machine
counts against what was written and their sum against N, and prints how many
runs passed (`control_ok`). A timing printed with `control_ok < repeats`
measures nothing.

Measured 2026-12-22 on myia-po-2026 (Windows 11, quiet machine, medians of 3,
Python 3.11, py7zr 1.1.4, control_ok 3/3 on every line), N = 1 700 envelopes:
    ~300 B each    extract 2.80 s   count16 0.373 s (0.22 ms/envelope)  count1 4.99 s
    ~400 KB each   extract 5.10 s   count16 1.03 s  (0.61 ms/envelope)  count1 14.5 s
The second shape writes 680 MB (its three count16 runs: 0.99, 1.07, 1.03 s).
Its archive is 121 KB because the padding is repetitive text — a real part
decompresses from a far larger solid block, so `extract` here is NOT the hub's
extraction time. `count16` is the figure to compare: a first open of N freshly
extracted files, divided by the pool.

The fixture is built under the system temp directory and removed on exit.

    python scripts/blind-spot-packed-bench.py [--members N] [--bytes B] [--repeats R]
"""

import argparse
import importlib.util
import json
import os
import shutil
import statistics
import sys
import tempfile
import time
from datetime import datetime, timedelta, timezone

_HERE = os.path.dirname(os.path.abspath(__file__))
FLEET = ["myia-ai-01", "myia-po-2024", "myia-po-2025", "myia-po-2026"]
DAY = "2026-12-21"
PAD = ("x-anthropic-billing-header: cc_version=2.1.330 cc_entrypoint=cli "
       "cc_workload=core\n")


def _load(name):
    spec = importlib.util.spec_from_file_location(name, os.path.join(_HERE, "lib", name + ".py"))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def main():
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--members", type=int, default=1700)
    ap.add_argument("--bytes", type=int, default=400_000)
    ap.add_argument("--repeats", type=int, default=3)
    a = ap.parse_args()
    import py7zr
    pp, bs = _load("partial_parts"), _load("blind_spot")

    w_start = datetime(2026, 12, 21, 8, 0, tzinfo=timezone.utc)
    w_end = datetime(2026, 12, 21, 9, 0, tzinfo=timezone.utc)
    with tempfile.TemporaryDirectory(prefix="blind-packed-bench-") as td:
        expect, names = {}, []
        span = int((w_end - w_start).total_seconds()) - 1
        for i in range(a.members):
            ts = w_start + timedelta(seconds=(i * 7919) % span)
            machine = FLEET[i % len(FLEET)]
            expect[machine] = expect.get(machine, 0) + 1
            env = {"ts": ts.strftime("%Y-%m-%dT%H:%M:%SZ"), "src": "direct",
                   "machine": machine, "model": "claude-opus",
                   "body": {"pad": (PAD * max(1, a.bytes // len(PAD)))[:a.bytes]}}
            n = "req-1-%04d-%s-000Z-direct.json" % (
                i + 1, ts.strftime("%Y-%m-%dT%H-%M-%S"))
            with open(os.path.join(td, n), "w", encoding="utf-8") as fh:
                json.dump(env, fh)
            names.append(n)
        part = os.path.join(td, "archive", "captures-%s-p0900.7z" % DAY)
        os.makedirs(os.path.dirname(part))
        with py7zr.SevenZipFile(part, "w") as z:
            for n in names:
                z.write(os.path.join(td, n), arcname=n)
        for n in names:
            os.remove(os.path.join(td, n))

        def one_run(workers):
            scratch = tempfile.mkdtemp(prefix="blind-packed-bench-x-")
            try:
                t = time.perf_counter()
                paths = pp.read_members([part], scratch,
                                        keep=lambda b: b.startswith("req-"))
                extract_s = time.perf_counter() - t
                t = time.perf_counter()
                got = bs.count_packed_requests(paths, w_start, w_end, workers=workers)
                count_s = time.perf_counter() - t
                return (extract_s, count_s,
                        sum(got.values()) == a.members and got == expect
                        and len(paths) == a.members, got)
            finally:
                shutil.rmtree(scratch, ignore_errors=True)

        print("members=%d bytes_per_member~%d archive_bytes=%d repeats=%d "
              "expected=%s" % (a.members, a.bytes, os.path.getsize(part),
                               a.repeats, expect))
        for label, workers in (("count16", 16), ("count1", 1)):
            ex, co, ok, last = [], [], 0, None
            for _ in range(a.repeats):
                e, c, ctrl, got = one_run(workers)
                ex.append(e)
                co.append(c)
                ok += 1 if ctrl else 0
                last = got
            print("%s: extract_median_s=%.3f count_median_s=%.3f count_all_s=%s "
                  "per_member_ms=%.3f control_ok=%d/%d%s"
                  % (label, statistics.median(ex), statistics.median(co),
                     [round(x, 3) for x in co],
                     1000 * statistics.median(co) / a.members, ok, a.repeats,
                     "" if ok == a.repeats else " CONTROL FAIL got=%r" % (last,)))
    return 0


if __name__ == "__main__":
    sys.exit(main())
