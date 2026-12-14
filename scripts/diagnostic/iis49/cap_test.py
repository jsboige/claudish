#!/usr/bin/env python3
"""Capability pre-check of the hold_probe sampler on this seat (read-only; prints no address, no
client data).

Checks, before a run: (1) can this non-elevated process read w3wp CPU times through a handle;
(2) does the handle-less NtQuerySystemInformation layout parse correctly (checked against the
current process through a handle), for this file's reader AND for hold_probe's own -- the one the
run will use; (3) which pids own the pipe's listener and the connections to the pipe (counts);
(4) which PDH counters exist with English names on this localized Windows; (5) GetSystemTimes.

The readers here are written independently of hold_probe's on purpose (other offsets, other
access): a check that shares the code it checks proves nothing.

Windows only: on another platform ``main`` says so and exits 2. Exit 0 is "measured", not "all
capabilities present": read the lines.

Usage: python -I scripts/diagnostic/iis49/cap_test.py [--pipe-port 18182]
"""
import argparse
import ctypes
import os
import socket
import sys
import time
from collections import Counter
from ctypes import wintypes

HERE = os.path.dirname(os.path.abspath(__file__))
_LIBS = {}


def out(msg):
    print(msg, flush=True)


def load():
    """Load the four DLLs and pin their signatures once. Raises on a platform without them."""
    if not _LIBS:
        k32 = ctypes.WinDLL("kernel32", use_last_error=True)
        ntdll = ctypes.WinDLL("ntdll")
        iphlp = ctypes.WinDLL("iphlpapi", use_last_error=True)
        pdh = ctypes.WinDLL("pdh")
        k32.OpenProcess.restype = wintypes.HANDLE
        k32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
        k32.GetProcessTimes.argtypes = [wintypes.HANDLE] + [ctypes.POINTER(FILETIME)] * 4
        k32.QueryFullProcessImageNameW.argtypes = [wintypes.HANDLE, wintypes.DWORD, wintypes.LPWSTR,
                                                   ctypes.POINTER(wintypes.DWORD)]
        k32.GetSystemTimes.argtypes = [ctypes.POINTER(FILETIME)] * 3
        k32.GetCurrentProcess.restype = wintypes.HANDLE
        k32.SetProcessWorkingSetSize.argtypes = [wintypes.HANDLE, ctypes.c_size_t, ctypes.c_size_t]
        k32.SetProcessWorkingSetSize.restype = wintypes.BOOL
        k32.K32GetProcessMemoryInfo.argtypes = [wintypes.HANDLE, ctypes.POINTER(PROCESS_MEMORY_COUNTERS),
                                                wintypes.DWORD]
        k32.K32GetProcessMemoryInfo.restype = wintypes.BOOL
        pdh.PdhOpenQueryW.argtypes =[wintypes.LPCWSTR, ctypes.c_ulonglong, ctypes.POINTER(wintypes.HANDLE)]
        pdh.PdhAddEnglishCounterW.argtypes = [wintypes.HANDLE, wintypes.LPCWSTR, ctypes.c_ulonglong,
                                              ctypes.POINTER(wintypes.HANDLE)]
        pdh.PdhCollectQueryData.argtypes = [wintypes.HANDLE]
        pdh.PdhGetFormattedCounterValue.argtypes = [wintypes.HANDLE, wintypes.DWORD, ctypes.c_void_p,
                                                    ctypes.POINTER(PDH_VAL)]
        pdh.PdhGetFormattedCounterArrayW.argtypes = [wintypes.HANDLE, wintypes.DWORD,
                                                     ctypes.POINTER(wintypes.DWORD),
                                                     ctypes.POINTER(wintypes.DWORD), ctypes.c_void_p]
        _LIBS.update(k32=k32, ntdll=ntdll, iphlp=iphlp, pdh=pdh)
    return _LIBS


# ---------- (1) handle-based process times ----------
class FILETIME(ctypes.Structure):
    _fields_ = [("lo", wintypes.DWORD), ("hi", wintypes.DWORD)]


def ft_s(ft):
    return ((ft.hi << 32) | ft.lo) / 1e7


def proc_times_handle(pid):
    """(cpu seconds through the handle, 'ok' or the failure, image name)."""
    k32 = load()["k32"]
    h = k32.OpenProcess(0x1000, False, pid)        # PROCESS_QUERY_LIMITED_INFORMATION
    if not h:
        return None, f"open-failed-{ctypes.get_last_error()}", None
    try:
        buf = ctypes.create_unicode_buffer(1024)
        n = wintypes.DWORD(1024)
        img = ""
        if k32.QueryFullProcessImageNameW(h, 0, buf, ctypes.byref(n)):
            img = os.path.basename(buf.value)
        c, e, kt, ut = FILETIME(), FILETIME(), FILETIME(), FILETIME()
        if not k32.GetProcessTimes(h, ctypes.byref(c), ctypes.byref(e), ctypes.byref(kt), ctypes.byref(ut)):
            return None, f"times-failed-{ctypes.get_last_error()}", img
        return ft_s(kt) + ft_s(ut), "ok", img
    finally:
        k32.CloseHandle(h)


# ---------- (2) handle-less snapshot ----------
def spi_snapshot():
    """Every process as a row, reading the buffer field by field (hold_probe uses one struct)."""
    ntdll = load()["ntdll"]
    size = 1 << 21
    while True:
        buf = ctypes.create_string_buffer(size)
        ret = wintypes.ULONG(0)
        st = ntdll.NtQuerySystemInformation(5, buf, size, ctypes.byref(ret)) & 0xFFFFFFFF
        if st == 0:
            break
        if st != 0xC0000004:
            raise OSError(f"NtQuerySystemInformation status {st:#x}")
        size *= 2
    base = ctypes.addressof(buf)
    off, rows = 0, []
    while True:
        u32 = lambda a: ctypes.c_uint32.from_address(base + a).value
        nxt = u32(off)
        img_len = ctypes.c_uint16.from_address(base + off + 56).value
        img_ptr = ctypes.c_void_p.from_address(base + off + 64).value
        rows.append({
            "pid": ctypes.c_size_t.from_address(base + off + 80).value,
            "name": ctypes.wstring_at(img_ptr, img_len // 2) if img_ptr else "",
            "user": ctypes.c_int64.from_address(base + off + 40).value,
            "kernel": ctypes.c_int64.from_address(base + off + 48).value,
            "threads": u32(off + 4),
            "handles": u32(off + 96),
            "faults": u32(off + 128),                                         # PageFaultCount, then 4 bytes of padding
            "ws_peak": ctypes.c_size_t.from_address(base + off + 136).value,  # PeakWorkingSetSize
            "ws": ctypes.c_size_t.from_address(base + off + 144).value,       # WorkingSetSize
            # 152 is QuotaPeakPagedPoolUsage -- not a working set figure
        })
        if nxt == 0:
            break
        off += nxt
    return rows


# ---------- (2b) handle-based memory counters: the ground truth of the working set ----------
class PROCESS_MEMORY_COUNTERS(ctypes.Structure):
    _fields_ = [("cb", wintypes.DWORD), ("faults", wintypes.DWORD),
                ("ws_peak", ctypes.c_size_t), ("ws", ctypes.c_size_t),
                ("quota_peak_paged", ctypes.c_size_t), ("quota_paged", ctypes.c_size_t),
                ("quota_peak_nonpaged", ctypes.c_size_t), ("quota_nonpaged", ctypes.c_size_t),
                ("pagefile", ctypes.c_size_t), ("pagefile_peak", ctypes.c_size_t)]


def memory_handle(pid):
    """(working set bytes, peak working set bytes, 'ok' or the failure) read through a handle."""
    k32 = load()["k32"]
    h = k32.OpenProcess(0x1000, False, pid)        # PROCESS_QUERY_LIMITED_INFORMATION
    if not h:
        return None, None, f"open-failed-{ctypes.get_last_error()}"
    try:
        c = PROCESS_MEMORY_COUNTERS()
        c.cb = ctypes.sizeof(c)
        if not k32.K32GetProcessMemoryInfo(h, ctypes.byref(c), c.cb):
            return None, None, f"mem-failed-{ctypes.get_last_error()}"
        return c.ws, c.ws_peak, "ok"
    finally:
        k32.CloseHandle(h)


def trim_own_working_set():
    """Empty THIS process's working set (its pages move to the standby list). -> 'ok' or the failure."""
    k32 = load()["k32"]
    if not k32.SetProcessWorkingSetSize(k32.GetCurrentProcess(), ctypes.c_size_t(-1),
                                        ctypes.c_size_t(-1)):
        return f"trim-failed-{ctypes.get_last_error()}"
    return "ok"


LAYOUT_TOL_S = 0.05          # the two reads are a few milliseconds apart on an almost idle process
WS_BAND = 0.25               # a working set moves between two reads: a quarter of the handle's figure,
WS_SLACK = 6 * 1048576       # plus the snapshot's own buffer (2 MiB, doubled at most once) and margin


def layout_check():
    """Both handle-less readers on the CURRENT process, against its own handle. -> dict with `ok`.

    A reading that moves between two reads is never compared for equality:
    - CPU time: each reader against the handle's, inside LAYOUT_TOL_S;
    - thread and handle counts: the two readers agree on ONE pair of adjacent reads (re-read a few
      times: the counts of a live process move, a wrong offset does not);
    - working set: each reader stays inside a band of the handle's figure, and both FOLLOW a trim
      of this process's working set -- the peak (offset 136, one field earlier), a virtual size or a
      quota figure sitting at a neighbouring offset would stay put. Measured 14/12 on this seat:
      136 keeps the handle's peak byte for byte across a trim, 144 drops with the handle.
    """
    pid = os.getpid()
    sys.path.insert(0, HERE)
    import hold_probe as hp

    def mine():                                   # this file's reader, this process's row
        return next((r for r in spi_snapshot() if r["pid"] == pid), None)

    def probe():                                  # hold_probe's reader, this process's row
        return hp.spi_snapshot().get(pid)

    me, pr = mine(), probe()
    if me is None or not pr:
        return {"ok": False, "why": "this process is not in a snapshot",
                "cap_test_sees_it": me is not None, "hold_probe_sees_it": bool(pr)}
    htot, hst, _ = proc_times_handle(pid)
    if hst != "ok":
        return {"ok": False, "why": "handle: " + hst}
    # The snapshot's times are in 100 ns units; the handle's are converted to seconds.
    d_cap = abs((me["user"] + me["kernel"]) / 1e7 - htot)
    d_probe = abs(pr["cpu_s"] - htot)
    counts_equal = False
    for _ in range(5):
        counts_equal = me["threads"] == pr["threads"] and me["handles"] == pr["handles"]
        if counts_equal:
            break
        me, pr = mine(), probe()
    ws0, _, mst = memory_handle(pid)              # before the trim
    if mst != "ok":
        return {"ok": False, "why": "handle: " + mst}

    def pair():
        """(this reader's working set, the handle's right after it, hold_probe's, the handle's after)."""
        a = mine()["ws"]
        wa = memory_handle(pid)[0]
        b = probe()["ws"]
        return a, wa, b, memory_handle(pid)[0]

    a, wa, b, wb = pair()
    band = lambda x, ref: bool(ref) and abs(x - ref) <= WS_BAND * ref + WS_SLACK
    near = band(a, wa) and band(b, wb)
    trim = trim_own_working_set()
    a2, wa2, b2, wb2 = pair()
    # The trim measures something only if the handle itself saw the working set halve.
    trimmed = bool(ws0) and bool(wa2) and bool(wb2) and wa2 < ws0 / 2 and wb2 < ws0 / 2
    follow = bool(trim == "ok" and trimmed and a2 < ws0 / 2 and b2 < ws0 / 2)
    name_equal = me["name"] == pr["name"]
    checks = [("cpu time (this reader)", d_cap <= LAYOUT_TOL_S), ("cpu time (hold_probe)", d_probe <= LAYOUT_TOL_S),
              ("thread and handle counts", counts_equal), ("name", name_equal),
              ("working set near the handle's figure", near), ("working set follows a trim", follow)]
    return {"ok": all(ok for _, ok in checks), "why": "; ".join(n for n, ok in checks if not ok),
            "trim": trim, "handle_s": htot, "cap_delta_s": d_cap, "probe_delta_s": d_probe,
            "counts_equal": counts_equal, "name_equal": name_equal, "ws_near_handle": near,
            "ws_follows_trim": follow, "ws_before": ws0, "ws_handle": [wa, wb, wa2, wb2],
            "ws_read": [a, b, a2, b2], "ws_peak_read": me.get("ws_peak"),
            "name": me["name"], "threads": me["threads"], "handles": me["handles"]}


# ---------- (3) TCP table (counts only) ----------
AF_INET, TCP_TABLE_OWNER_PID_ALL = 2, 5


class MIB_TCPROW_OWNER_PID(ctypes.Structure):
    _fields_ = [("state", wintypes.DWORD), ("laddr", wintypes.DWORD), ("lport", wintypes.DWORD),
                ("raddr", wintypes.DWORD), ("rport", wintypes.DWORD), ("pid", wintypes.DWORD)]


def tcp_rows():
    iphlp = load()["iphlp"]
    size = wintypes.DWORD(0)
    iphlp.GetExtendedTcpTable(None, ctypes.byref(size), False, AF_INET, TCP_TABLE_OWNER_PID_ALL, 0)
    buf = ctypes.create_string_buffer(size.value + 16)
    rc = iphlp.GetExtendedTcpTable(buf, ctypes.byref(size), False, AF_INET, TCP_TABLE_OWNER_PID_ALL, 0)
    if rc != 0:
        raise OSError(f"GetExtendedTcpTable rc={rc}")
    n = ctypes.cast(buf, ctypes.POINTER(wintypes.DWORD))[0]
    arr = ctypes.cast(ctypes.addressof(buf) + 4, ctypes.POINTER(MIB_TCPROW_OWNER_PID * n))[0]
    return [(r.state, socket.ntohs(r.lport & 0xFFFF), socket.ntohs(r.rport & 0xFFFF), r.pid) for r in arr]


def pipe_owners(t, port):
    """(listeners on the port, clients connected to the port, servers connected on the port):
    pid -> count."""
    lst, est, est2 = Counter(), Counter(), Counter()
    for st, lp, rp, pid in t:
        if st == 2 and lp == port:
            lst[pid] += 1
        elif st == 5 and rp == port:
            est[pid] += 1
        elif st == 5 and lp == port:
            est2[pid] += 1
    return lst, est, est2


# ---------- (4) PDH ----------
class PDH_VAL(ctypes.Structure):
    class _U(ctypes.Union):
        _fields_ = [("long", ctypes.c_long), ("double", ctypes.c_double), ("large", ctypes.c_longlong)]
    _fields_ = [("CStatus", wintypes.DWORD), ("u", _U)]


class PDH_ITEM(ctypes.Structure):
    _fields_ = [("name", wintypes.LPWSTR), ("value", PDH_VAL)]


COUNTERS = [
    r"\W3SVC_W3WP(*)\Active Requests",
    r"\HTTP Service Request Queues(*)\CurrentQueueSize",
    r"\HTTP Service Queues(*)\CurrentQueueSize",
    r"\Processor Information(_Total)\% Processor Time",
    r"\Process(w3wp)\ID Process",
]


def pdh_probe(paths):
    """Per counter path: the instances with a non-zero value, or why it could not be read."""
    pdh = load()["pdh"]
    hq = wintypes.HANDLE()
    rc = pdh.PdhOpenQueryW(None, 0, ctypes.byref(hq))
    if rc != 0:
        return {"open": f"{rc:#x}"}
    hcs = {}
    for p in paths:
        hc = wintypes.HANDLE()
        rc = pdh.PdhAddEnglishCounterW(hq, p, 0, ctypes.byref(hc))
        hcs[p] = (rc, hc)
    res = {}
    for rnd in range(2):
        rc = pdh.PdhCollectQueryData(hq)
        if rnd == 0:
            time.sleep(1.0)
    res["collect"] = f"{rc:#x}"
    for p, (rc, hc) in hcs.items():
        if rc != 0:
            res[p] = f"add-failed {rc:#x}"
            continue
        items = []
        if "(*)" in p:
            size, cnt = wintypes.DWORD(0), wintypes.DWORD(0)
            pdh.PdhGetFormattedCounterArrayW(hc, 0x400, ctypes.byref(size), ctypes.byref(cnt), None)
            buf = ctypes.create_string_buffer(size.value + 16)
            rc2 = pdh.PdhGetFormattedCounterArrayW(hc, 0x400, ctypes.byref(size), ctypes.byref(cnt), buf)
            if rc2 != 0:
                res[p] = f"array-failed {rc2:#x}"
                continue
            arr = ctypes.cast(buf, ctypes.POINTER(PDH_ITEM * cnt.value))[0]
            for it in arr:
                v = it.value
                if v.CStatus in (0, 1) and v.u.large != 0:
                    items.append((it.name, v.u.large, v.CStatus))
        else:
            v = PDH_VAL()
            rc2 = pdh.PdhGetFormattedCounterValue(hc, 0x400, None, ctypes.byref(v))
            items.append(("<single>", v.u.large, v.CStatus if rc2 == 0 else f"{rc2:#x}"))
        res[p] = items[:40]
    return res


def main(argv=None):
    if sys.platform != "win32":
        out("cap_test: Windows only (the sampler reads kernel32 / ntdll / iphlpapi / pdh)")
        return 2
    ap = argparse.ArgumentParser(description="capability pre-check of the hold_probe sampler")
    ap.add_argument("--pipe-port", type=int, default=18182)
    args = ap.parse_args(argv)
    load()
    k32 = _LIBS["k32"]
    out(f"pid={os.getpid()} utc={time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime())}")
    lay = layout_check()
    out(f"layout: {'OK' if lay['ok'] else 'MISMATCH'} this-reader delta_s={lay.get('cap_delta_s', -1):.4f} "
        f"hold_probe delta_s={lay.get('probe_delta_s', -1):.4f} threads={lay.get('threads')} "
        f"handles={lay.get('handles')} name={lay.get('name')!r} {lay.get('why', '')}")
    if lay.get("ws_read"):
        f = lambda n: f"{n / 1048576.0:.1f} MiB"
        out(f"layout working set: handle before={f(lay['ws_before'])} read=[{f(lay['ws_read'][0])}, "
            f"{f(lay['ws_read'][1])}] handle after=[{f(lay['ws_handle'][0])}, {f(lay['ws_handle'][1])}] ; "
            f"after the trim ({lay['trim']}): read=[{f(lay['ws_read'][2])}, {f(lay['ws_read'][3])}] "
            f"handle=[{f(lay['ws_handle'][2])}, {f(lay['ws_handle'][3])}] peak read="
            f"{f(lay.get('ws_peak_read') or 0)}")
    rows = spi_snapshot()
    if len(rows) > 1:
        out(f"pid0 name={rows[0]['name']!r} pid4 kernel={rows[1]['kernel']} name={rows[1]['name']!r} "
            f"nthreads={rows[1]['threads']}")
    names = {r["pid"]: r["name"] for r in rows}
    ok = fail = 0
    for r in rows:
        if r["name"].lower() != "w3wp.exe":
            continue
        tot, st, img = proc_times_handle(r["pid"])
        ok += st == "ok"
        fail += st != "ok"
        if ok + fail <= 6:
            out(f"w3wp pid={r['pid']} handle={st} cpu={tot} spi={r['user'] + r['kernel']:.3f} "
                f"threads={r['threads']} handles={r['handles']}")
    out(f"w3wp handle-open: ok={ok} fail={fail}")
    t = tcp_rows()
    out(f"tcp rows={len(t)}")
    lst, est, est2 = pipe_owners(t, args.pipe_port)
    who = lambda c: [(pid, names.get(pid, "?"), n) for pid, n in sorted(c.items())]
    out(f"listen :{args.pipe_port} -> {who(lst)}")
    out(f"established -> :{args.pipe_port} by owner: {who(est)}")
    out(f"established on :{args.pipe_port} (server side) by owner: {who(est2)}")
    out(f"tcp states: {dict(sorted(Counter(st for st, _, _, _ in t).items()))}")
    i, k, u = FILETIME(), FILETIME(), FILETIME()
    k32.GetSystemTimes(ctypes.byref(i), ctypes.byref(k), ctypes.byref(u))
    out(f"GetSystemTimes rc ok idle={ft_s(i):.1f} kernel={ft_s(k):.1f} user={ft_s(u):.1f} "
        f"ncpu={os.cpu_count()}")
    for key, v in pdh_probe(COUNTERS).items():
        out(f"PDH {key} -> {v}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
