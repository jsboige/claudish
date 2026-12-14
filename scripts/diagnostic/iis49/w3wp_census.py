#!/usr/bin/env python3
"""Census of IIS worker processes on this seat (read-only, no handle opened).

Lists every ``\\W3SVC_W3WP(*)\\Active Requests`` instance (``<pid>_<pool>``) with
its active-request count, and for every ``w3wp.exe`` its CPU over a short
interval, threads, handles and working set. Prints counts, pids and pool names
only - no address.

Windows only: on another platform ``census`` says so and returns 2.

Usage: python -I scripts/diagnostic/iis49/w3wp_census.py [interval_s=5]

A worker without a performance-counter instance reads ``<no instance>`` and -1:
that is a reading, not a zero. A seat that runs no worker pool at all (no
``w3wp.exe``) reads ``w3wp processes=0  pdh instances=0`` and exits 0: zero
workers is a reading, not an error.
"""
import ctypes
import os
import sys
import time
from ctypes import wintypes

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:                  # -I keeps the script's directory out of sys.path
    sys.path.insert(0, HERE)
import hold_probe as hp  # noqa: E402

COLUMNS = "pid    active  cpu_pct_core  threads  handles  ws_mb  pool"


def no_pool_reading(rc, dt, rc2):
    """The reading of a seat with no worker pool: zero workers, and the raw code for the evidence."""
    return ["w3wp processes=0  pdh instances=0  collect_rc=%d  interval_s=%.1f  "
            "(no worker pool: pdh array error %#x)" % (rc, dt, rc2),
            COLUMNS,
            "active_total=0"]


def census(dt=5.0):
    """-> (lines, exit code). Two performance-data collections `dt` s apart, two process snapshots
    `dt` s after that. Opens no handle on any process."""
    if sys.platform != "win32":
        return ["w3wp_census: Windows only (performance counters and the process snapshot)"], 2
    pdh = hp.load()["pdh"]
    a = hp.ActiveRequests()
    if not a.ok:
        return ["pdh unavailable: %s" % a.err], 1
    a.read()
    time.sleep(dt)
    rc = pdh.PdhCollectQueryData(a.hq)
    size, cnt = wintypes.DWORD(0), wintypes.DWORD(0)
    pdh.PdhGetFormattedCounterArrayW(a.hc, 0x400, ctypes.byref(size), ctypes.byref(cnt), None)
    buf = ctypes.create_string_buffer(size.value + 64)
    rc2 = pdh.PdhGetFormattedCounterArrayW(a.hc, 0x400, ctypes.byref(size), ctypes.byref(cnt), buf)
    if rc2 != 0:
        # No worker-pool instance is a reading, not an error: with no w3wp.exe the wildcard
        # counter expands to no instance and this call answers PDH_CSTATUS_NO_INSTANCE /
        # NO_COUNTER. The census states the zero and keeps the raw code for the evidence.
        if not any(s["name"].lower() == "w3wp.exe" for s in hp.spi_snapshot().values()):
            return no_pool_reading(rc, dt, rc2), 0
        return ["pdh array error %#x" % rc2], 1
    arr = ctypes.cast(buf, ctypes.POINTER(hp.PDH_ITEM * cnt.value))[0]
    inst = {}
    for it in arr:
        if not it.name or it.name == "_Total" or it.value.CStatus not in (0, 1):
            continue
        pid_s, _, pool = it.name.partition("_")
        try:
            inst[int(pid_s)] = (pool, it.value.u.large)
        except ValueError:
            pass
    s1 = hp.spi_snapshot()
    time.sleep(dt)
    s2 = hp.spi_snapshot()
    procs = sorted(pid for pid, s in s2.items() if s["name"].lower() == "w3wp.exe")
    out = ["w3wp processes=%d  pdh instances=%d  collect_rc=%d  interval_s=%.1f"
           % (len(procs), len(inst), rc, dt),
           COLUMNS]
    tot_active = 0
    for pid in procs:
        prev = s1.get(pid)
        cpu = ((s2[pid]["cpu_s"] - prev["cpu_s"]) / dt * 100.0) if prev else float("nan")
        pool, act = inst.get(pid, ("<no instance>", -1))
        tot_active += max(act, 0)
        out.append("%-6d %-7s %-12.2f %-8d %-8d %-6.1f %s"
                   % (pid, act, cpu, s2[pid]["threads"], s2[pid]["handles"],
                      s2[pid]["ws"] / 1048576.0, pool))
    out.append("active_total=%d" % tot_active)
    return out, 0


def main(argv):
    dt = float(argv[1]) if len(argv) > 1 else 5.0
    lines, rc = census(dt)
    for line in lines:
        print(line)
    return rc


if __name__ == "__main__":
    sys.exit(main(sys.argv))
