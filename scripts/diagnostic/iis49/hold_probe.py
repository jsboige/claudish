"""Where does an IIS site's hold sit? Read-only probe of one entry (site 49, po-2023, 12-13/12).

Built and run on po-2023 on 13/12 under the claudish coordinator's ACK: read-only, GET /health
only, no model call, no budget. Writes nothing outside --out. Changes nothing on the entry (no
pipe journal, no IIS trace, no FREB, no task, no container, no .env). No address field is written
anywhere: the legs are labels, the TCP counts are counts.

This file is the instrument, not the measurement: it carries no seat-specific default beyond the
measured ones (--iis, --pipe, --hub, --host), so another seat can probe its own entry.

Legs (one reading every --interval-s s, slots anchored on one common t0, at most 3 h):
  fresh connection per reading:
    iis   https <--iis>    SNI + Host <--host>  HTTP.sys -> w3wp/ARR -> <--pipe> -> hub
    pipe  http  <--pipe>   the pipe -> hub
    hub   http  <--hub>    the hub itself
  kept-alive connection to the pipe (the 4th leg): one socket carries every request; it is
  reopened only when the server closes it or a request fails on it (columns reused / gen / err /
  fail_ms):
    ka5   one request every 5 s   a warm reused connection
    ka30  one request every 30 s  a reused connection left idle between requests
  controls, not measurements: ctl = local server on fresh connections; ka5_ctl / ka30_ctl = local
  keep-alive servers - one slow answer and one close without answer on a regular basis; a busy
  child process (one core for --busy-ctl-s s) that the CPU sampler must read at about 100 %.
Passive sampler, every --interval-s s (no handle opened on any process; one performance-data
query): CPU of the w3wp that owns the connections to the pipe and of the pipe, system CPU, top CPU
consumers, w3wp active requests, TCP counts around the pipe.

usage: python -I hold_probe.py --out <dir> [--duration-s 10800] [--interval-s 5] [--ka-idle-s 30]
       [--host models.myia.io] [--iis 127.0.0.1:443] [--pipe 127.0.0.1:18182]
       [--hub 192.168.0.50:3000] [--httpq-selftest]
"""
import argparse
import csv
import ctypes
import http.client
import json
import math
import os
import re
import socket
import ssl
import struct
import subprocess
import sys
import threading
import time
import unicodedata
from collections import Counter
from ctypes import wintypes
from datetime import datetime, timezone

UA = "claudish-probe-po2023-iis49/2.0"
HOSTNAME = "models.myia.io"                       # --host: the Host header and the TLS SNI
PIPE = ("127.0.0.1", 18182)                       # --pipe: the raw TCP pipe behind ARR
IIS = ("127.0.0.1", 443)                          # --iis: the site's front end (TLS on)
MAX_DURATION_S = 10800.0
CONNECT_TIMEOUT_S = 10.0
SOCKET_TIMEOUT_S = 60.0
SLOW_MS = 9000.0
MERGE_GAP_S = 15.0
FIELDS = ("leg", "slot", "late_ms", "t_start", "t_end", "t_start_s", "t_end_s", "total_ms", "connect_ms",
          "tls_ms", "ttfb_ms", "status", "err", "bytes", "reused", "fail_ms", "gen")
FIELDS_S = ("t", "t_s", "dt_s", "sys_busy_pct", "w3wp_pid", "w3wp_cpu_pct", "w3wp_threads", "w3wp_handles",
            "w3wp_ws_mb", "w3wp_active", "active_total", "pipe_pid", "pipe_cpu_pct", "pipe_threads",
            "arr_pool", "arr_other", "node_est", "tw_pipe", "ctl_pid", "ctl_cpu_pct", "top", "err",
            "hq_ms", "hq_pid", "hq_active", "hq_queued", "hq_arrived", "hq_rejected", "hq_blocks")
SKEYS = ("w3wp_cpu_pct", "sys_busy_pct", "ctl_cpu_pct", "w3wp_active", "arr_pool", "pipe_cpu_pct",
         "hq_active", "hq_queued", "hq_arrived")
LEGS = ("iis", "pipe", "hub", "ka5", "ka30", "ctl", "ka5_ctl", "ka30_ctl")
STOP = threading.Event()
SOCKS = {}                                         # keep-alive leg name -> its live socket
EMPTY = {"name": "", "cpu_s": 0.0, "threads": "", "handles": "", "ws": 0}


def close_leg_sockets():
    """Close every keep-alive socket a leg left open: a run that is over leaves nothing open."""
    for name in list(SOCKS):
        s = SOCKS.pop(name)
        try:
            s.close()
        except OSError:
            pass


# ---------- win32, read-only queries ----------
# The DLLs are loaded on first use, not at import: this module's parsers, windows and summary
# must stay importable (and testable) on a platform that has no kernel32.
_LIBS = {}


class FILETIME(ctypes.Structure):
    _fields_ = [("lo", wintypes.DWORD), ("hi", wintypes.DWORD)]


class PDH_VAL(ctypes.Structure):
    class _U(ctypes.Union):
        _fields_ = [("long", ctypes.c_long), ("double", ctypes.c_double), ("large", ctypes.c_longlong)]
    _fields_ = [("CStatus", wintypes.DWORD), ("u", _U)]


class PDH_ITEM(ctypes.Structure):
    _fields_ = [("name", wintypes.LPWSTR), ("value", PDH_VAL)]


class MIB_TCPROW_OWNER_PID(ctypes.Structure):
    _fields_ = [("state", wintypes.DWORD), ("laddr", wintypes.DWORD), ("lport", wintypes.DWORD),
                ("raddr", wintypes.DWORD), ("rport", wintypes.DWORD), ("pid", wintypes.DWORD)]


def load():
    """Load the four DLLs and pin their signatures once. Raises on a platform without them."""
    if not _LIBS:
        k32 = ctypes.WinDLL("kernel32", use_last_error=True)
        ntdll = ctypes.WinDLL("ntdll")
        iphlp = ctypes.WinDLL("iphlpapi", use_last_error=True)
        pdh = ctypes.WinDLL("pdh")
        k32.GetSystemTimes.argtypes = [ctypes.POINTER(FILETIME)] * 3
        k32.GetSystemTimes.restype = wintypes.BOOL
        iphlp.GetExtendedTcpTable.argtypes = [ctypes.c_void_p, ctypes.POINTER(wintypes.DWORD), wintypes.BOOL,
                                              wintypes.ULONG, ctypes.c_int, wintypes.ULONG]
        iphlp.GetExtendedTcpTable.restype = wintypes.DWORD
        pdh.PdhOpenQueryW.argtypes = [wintypes.LPCWSTR, ctypes.c_ulonglong, ctypes.POINTER(wintypes.HANDLE)]
        pdh.PdhAddEnglishCounterW.argtypes = [wintypes.HANDLE, wintypes.LPCWSTR, ctypes.c_ulonglong,
                                              ctypes.POINTER(wintypes.HANDLE)]
        pdh.PdhCollectQueryData.argtypes = [wintypes.HANDLE]
        pdh.PdhGetFormattedCounterArrayW.argtypes = [wintypes.HANDLE, wintypes.DWORD,
                                                     ctypes.POINTER(wintypes.DWORD),
                                                     ctypes.POINTER(wintypes.DWORD), ctypes.c_void_p]
        _LIBS.update(k32=k32, ntdll=ntdll, iphlp=iphlp, pdh=pdh)
    return _LIBS


# SYSTEM_PROCESS_INFORMATION, x64: offsets checked against the current process before the run
# (threads, handles, name, CPU time equal to GetProcessTimes on its own handle; the working set
# follows a trim of the working set while the peak does not): cap_test.py.
# 128 PageFaultCount (ULONG) and 4 bytes of padding, 136 PEAK working set, 144 working set,
# 152 QuotaPeakPagedPoolUsage.
SPI_FMT = "<II32xqqHH4xQi4xQQIIQQQI4xQQ"            # 152 bytes: 0 next, 4 threads, 40 user, 48 kernel,
#                                                      56 name len, 64 name ptr, 80 pid, 96 handles, 144 ws


def spi_snapshot():
    """Every process: pid -> name, CPU seconds, threads, handles, working set. Opens no handle."""
    ntdll = load()["ntdll"]
    size = 1 << 21
    while True:
        buf = ctypes.create_string_buffer(size)
        ret = wintypes.ULONG(0)
        st = ntdll.NtQuerySystemInformation(5, buf, size, ctypes.byref(ret)) & 0xFFFFFFFF
        if st == 0:
            break
        if st != 0xC0000004:                        # STATUS_INFO_LENGTH_MISMATCH: ask for more
            raise OSError(f"NtQuerySystemInformation status {st:#x}")
        size *= 2
    out, off = {}, 0
    while True:
        vals = struct.unpack_from(SPI_FMT, buf, off)
        nxt, nthreads, user, kernel, ln = vals[0], vals[1], vals[2], vals[3], vals[4]
        pid, handles, ws = vals[8], vals[10], vals[17]     # vals[16] is the PEAK (the 13/12 reader's error)
        ptr = ctypes.c_size_t.from_buffer(buf, off + 64).value
        out[pid] = {"name": ctypes.wstring_at(ptr, ln // 2) if ptr else "",
                    "cpu_s": (user + kernel) / 1e7, "threads": nthreads, "handles": handles, "ws": ws}
        if nxt == 0:
            return out
        off += nxt


def tcp_rows():
    """(state, local port, remote port, owner pid) for every IPv4 TCP row. Ports and counts only."""
    iphlp = load()["iphlp"]
    size = wintypes.DWORD(0)
    iphlp.GetExtendedTcpTable(None, ctypes.byref(size), False, 2, 5, 0)
    buf = ctypes.create_string_buffer(size.value + 256)
    rc = iphlp.GetExtendedTcpTable(buf, ctypes.byref(size), False, 2, 5, 0)
    if rc != 0:
        raise OSError(f"GetExtendedTcpTable rc={rc}")
    n = ctypes.cast(buf, ctypes.POINTER(wintypes.DWORD))[0]
    arr = ctypes.cast(ctypes.addressof(buf) + 4, ctypes.POINTER(MIB_TCPROW_OWNER_PID * n))[0]
    return [(r.state, socket.ntohs(r.lport & 0xFFFF), socket.ntohs(r.rport & 0xFFFF), r.pid) for r in arr]


def system_times():
    """(idle, kernel-including-idle, user) in seconds, whole system."""
    k32 = load()["k32"]
    i, k, u = FILETIME(), FILETIME(), FILETIME()
    if not k32.GetSystemTimes(ctypes.byref(i), ctypes.byref(k), ctypes.byref(u)):
        raise OSError(f"GetSystemTimes {ctypes.get_last_error()}")
    f = lambda x: ((x.hi << 32) | x.lo) / 1e7
    return f(i), f(k), f(u)


def pool_suffix():
    """PDH instance suffix of the site's pool: '<pid>_<application pool>'."""
    return "_" + HOSTNAME


class ActiveRequests:
    """\\W3SVC_W3WP(*)\\Active Requests: requests inside each worker process, by '<pid>_<pool>'."""

    def __init__(self):
        pdh = load()["pdh"]
        self.hq, self.hc = wintypes.HANDLE(), wintypes.HANDLE()
        rc = pdh.PdhOpenQueryW(None, 0, ctypes.byref(self.hq))
        rc2 = pdh.PdhAddEnglishCounterW(self.hq, r"\W3SVC_W3WP(*)\Active Requests", 0, ctypes.byref(self.hc))
        self.ok = (rc == 0 and rc2 == 0)
        self.err = "" if self.ok else f"pdh open {rc:#x} add {rc2:#x}"
        if self.ok:
            pdh.PdhCollectQueryData(self.hq)

    def read(self):
        """(requests inside the site's worker, requests inside every worker, error text)."""
        if not self.ok:
            return "", "", self.err
        pdh = load()["pdh"]
        rc = pdh.PdhCollectQueryData(self.hq)
        size, cnt = wintypes.DWORD(0), wintypes.DWORD(0)
        pdh.PdhGetFormattedCounterArrayW(self.hc, 0x400, ctypes.byref(size), ctypes.byref(cnt), None)
        buf = ctypes.create_string_buffer(size.value + 64)
        rc2 = pdh.PdhGetFormattedCounterArrayW(self.hc, 0x400, ctypes.byref(size), ctypes.byref(cnt), buf)
        if rc2 != 0:
            return "", "", f"pdh array {rc2:#x}"
        arr = ctypes.cast(buf, ctypes.POINTER(PDH_ITEM * cnt.value))[0]
        mine, total = "", ""
        for it in arr:
            v = it.value
            if v.CStatus not in (0, 1):
                continue
            if it.name == "_Total":
                total = v.u.large
            elif it.name.endswith(pool_suffix()):
                mine = v.u.large
        return mine, total, ("" if rc == 0 else f"pdh collect {rc:#x}")


NETSH_QUEUE = ["netsh", "http", "show", "servicestate", "view=requestq", "verbose=yes"]
HQ_KEYS = (("active", ("demandes actives", "active requests")),
           ("queued", ("demandes en file d'attente", "queued requests")),
           ("arrived", ("demandes arrivees", "arrived requests")),
           ("rejected", ("demandes rejetees", "rejected requests")))


def _norm(s):
    """Lower case, accents and typographic apostrophes folded: the netsh output is localized."""
    s = unicodedata.normalize("NFD", s)
    s = "".join(ch for ch in s if not unicodedata.combining(ch))
    return s.lower().replace("’", "'").replace("‘", "'").replace("ʼ", "'").strip()


def parse_queues(txt):
    """HTTP.sys request queues from the text of `netsh http show servicestate`. One block per
    queue: the counts the service publishes (requests active in the worker, waiting in the queue,
    arrived, rejected), the worker process behind it, and the URL prefixes registered on it."""
    blocks, cur, in_proc = [], None, False
    for line in txt.splitlines():
        s = line.strip()
        if not s:
            continue
        low = _norm(s)
        if low.startswith("nom de la file d") or low.startswith("request queue name"):
            cur = {"name": (s.split(":", 1)[1].strip() if ":" in s else ""), "active": "", "queued": "",
                   "arrived": "", "rejected": "", "attached": "", "worker": "", "urls": []}
            blocks.append(cur)
            in_proc = False
            continue
        if cur is None:
            continue
        if low.startswith("processus") or low.startswith("process:"):
            in_proc = True
            continue
        m = re.match(r"id:\s*(\d+)", low)
        if m:
            if in_proc:
                cur["worker"] = m.group(1)
            elif not cur["attached"]:
                cur["attached"] = m.group(1)
            continue
        if low.startswith("http://") or low.startswith("https://"):
            cur["urls"].append(s)
            continue
        k, sep, v = s.partition(":")
        if not sep:
            continue
        nk = _norm(k)
        for field, names in HQ_KEYS:
            if nk in names:
                cur[field] = v.strip()
                break
    return blocks


def decode_out(raw):
    """Bytes of a console command's output: UTF-8 when it is, the Windows code page otherwise."""
    try:
        return raw.decode("utf-8")
    except UnicodeDecodeError:
        return raw.decode("cp1252", "replace")


def http_queues():
    """HTTP.sys request queues - a read-only snapshot ('netsh http show servicestate')."""
    p = subprocess.run(NETSH_QUEUE, capture_output=True, timeout=30,
                       creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    return parse_queues(decode_out(p.stdout or b""))


def site_queue(blocks, host):
    """The queue blocks of one site (the queue and its URL group share the site name)."""
    want = host.lower()
    out = [b for b in blocks if b["name"].lower() == want and (b["arrived"] != "" or b["active"] != "")]
    if not out:
        out = [b for b in blocks if b["name"].lower() == want]
    return out


# ---------- legs ----------
def iso_ms(epoch_s):
    return datetime.fromtimestamp(epoch_s, tz=timezone.utc).isoformat(timespec="milliseconds").replace(
        "+00:00", "Z")


def iso_s(epoch_s):
    return datetime.fromtimestamp(epoch_s, tz=timezone.utc).isoformat(timespec="seconds").replace(
        "+00:00", "Z")


def say(msg):
    print(f"[{iso_ms(time.time())}] {msg}", flush=True)


def request_bytes():
    return (f"GET /health HTTP/1.1\r\nHost: {HOSTNAME}\r\nUser-Agent: {UA}\r\nAccept: */*\r\n"
            "Accept-Encoding: identity\r\n\r\n").encode("ascii")


REQ = request_bytes()


def configure(host=None, pipe=None, iis=None):
    """Point the probe at another entry: Host/SNI, the pipe, the site's front end (HOST:PORT)."""
    global HOSTNAME, PIPE, IIS, REQ
    if host:
        HOSTNAME = host
    if pipe:
        PIPE = pipe
    if iis:
        IIS = iis
    REQ = request_bytes()


def parse_hp(s):
    """'host:port' -> (host, port). Raises ValueError with the offending text."""
    host, sep, port = s.rpartition(":")
    if not sep or not host or not port.isdigit():
        raise ValueError("expected HOST:PORT, got %r" % s)
    return host, int(port)


class Conn(http.client.HTTPConnection):
    """HTTP to a fixed address, Host and SNI = HOSTNAME, phase timings in `m`."""

    def __init__(self, ip, port, tls, ctx, m):
        super().__init__(HOSTNAME, port, timeout=SOCKET_TIMEOUT_S)
        self._ip, self._port, self._tls, self._ctx, self._m = ip, port, tls, ctx, m

    def connect(self):
        t = time.perf_counter()
        sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)      # literal address: no name lookup
        sock.settimeout(CONNECT_TIMEOUT_S)
        sock.connect((self._ip, self._port))
        sock.settimeout(SOCKET_TIMEOUT_S)
        sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        self._m["connect_ms"] = round((time.perf_counter() - t) * 1000.0, 1)
        if self._tls:
            t = time.perf_counter()
            sock = self._ctx.wrap_socket(sock, server_hostname=HOSTNAME)
            self._m["tls_ms"] = round((time.perf_counter() - t) * 1000.0, 1)
        else:
            self._m["tls_ms"] = 0.0
        self.sock = sock


def blank(name, slot, target):
    return {"leg": name, "slot": slot, "late_ms": round((time.perf_counter() - target) * 1000.0, 1),
            "connect_ms": "", "tls_ms": 0.0, "ttfb_ms": "", "status": "", "err": "", "bytes": 0,
            "reused": 0, "fail_ms": "", "gen": 0}


def finish(rec, start):
    now = time.time()
    rec["t_start_s"] = round(now - (time.perf_counter() - start), 3)
    rec["t_end_s"] = round(now, 3)
    rec["t_start"], rec["t_end"] = iso_ms(rec["t_start_s"]), iso_ms(now)
    return rec


def sample_fresh(name, slot, target, ip, port, tls, ctx):
    """One GET /health on a NEW connection. Records, never raises."""
    m = {"connect_ms": "", "tls_ms": ""}
    start = time.perf_counter()
    status, err, nbytes = "", "", 0
    conn = None
    try:
        conn = Conn(ip, port, tls, ctx, m)
        conn.request("GET", "/health", headers={
            "Host": HOSTNAME, "User-Agent": UA, "Accept": "*/*", "Accept-Encoding": "identity"})
        resp = conn.getresponse()
        ttfb = time.perf_counter()
        body = resp.read()
        end = time.perf_counter()
        status, nbytes = str(resp.status), len(body)
        m["ttfb_ms"] = round((ttfb - start) * 1000.0, 1)
        m["total_ms"] = round((end - start) * 1000.0, 1)
    except Exception as e:
        end = time.perf_counter()
        err = ("connect:" if not isinstance(m["connect_ms"], float) else "read:") + type(e).__name__
        m["ttfb_ms"] = ""
        m["total_ms"] = round((end - start) * 1000.0, 1)
    finally:
        if conn is not None:
            try:
                conn.close()
            except Exception:
                pass
    rec = blank(name, slot, target)
    rec.update(total_ms=m["total_ms"], connect_ms=m["connect_ms"], tls_ms=m["tls_ms"],
               ttfb_ms=m["ttfb_ms"], status=status, err=err, bytes=nbytes)
    return finish(rec, start)


class KeepAliveLeg:
    """One GET /health per slot on a socket that stays open across requests."""

    def __init__(self, name, ip, port):
        self.name, self.ip, self.port = name, ip, port
        self.sock, self.gen, self.leftover = None, 0, 0

    def _drop(self):
        s, self.sock = self.sock, None
        SOCKS.pop(self.name, None)
        if s is not None:
            try:
                s.close()
            except Exception:
                pass

    def close(self):
        """Drop the kept socket: a leg that is over leaves nothing open."""
        self._drop()

    def _connect(self):
        t = time.perf_counter()
        s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        s.settimeout(CONNECT_TIMEOUT_S)
        s.connect((self.ip, self.port))
        s.settimeout(SOCKET_TIMEOUT_S)
        s.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        self.gen += 1
        self.sock = s
        SOCKS[self.name] = s
        return round((time.perf_counter() - t) * 1000.0, 1)

    def _request(self):
        """Send one request on self.sock, read exactly one response. -> (status, server_closes)."""
        s = self.sock
        ttfb, buf = None, bytearray()
        s.sendall(REQ)

        def more():
            nonlocal ttfb
            c = s.recv(65536)
            if not c:
                raise EOFError("eof")
            if ttfb is None:
                ttfb = time.perf_counter()
            buf.extend(c)

        while b"\r\n\r\n" not in buf:
            more()
        head, _, rest = bytes(buf).partition(b"\r\n\r\n")
        buf = bytearray(rest)
        lines = head.split(b"\r\n")
        status = int(lines[0].split()[1])
        hdr = {}
        for ln in lines[1:]:
            k, _, v = ln.partition(b":")
            hdr[k.strip().lower()] = v.strip().lower()
        if b"chunked" in hdr.get(b"transfer-encoding", b""):
            while True:
                while b"\r\n" not in buf:
                    more()
                line, _, rest = bytes(buf).partition(b"\r\n")
                buf = bytearray(rest)
                n = int(line.split(b";")[0], 16)
                if n == 0:
                    while True:                                   # trailers end with an empty line
                        while b"\r\n" not in buf:
                            more()
                        line, _, rest = bytes(buf).partition(b"\r\n")
                        buf = bytearray(rest)
                        if line == b"":
                            break
                    break
                while len(buf) < n + 2:
                    more()
                buf = buf[n + 2:]
        elif b"content-length" in hdr:
            n = int(hdr[b"content-length"])
            while len(buf) < n:
                more()
            buf = buf[n:]
        else:                                                      # body ends at EOF
            while True:
                try:
                    c = s.recv(65536)
                except (socket.timeout, TimeoutError):
                    break
                if not c:
                    break
                buf.extend(c)
            hdr[b"connection"] = b"close"
        self.leftover = len(buf)
        return status, hdr.get(b"connection") == b"close"

    def _attempt(self, rec):
        """One request on the current socket (opened when there is none). -> (ok, datum)."""
        reused = self.sock is not None
        ta = time.perf_counter()
        gen = self.gen
        try:
            rec["connect_ms"] = 0.0 if reused else self._connect()
            gen = self.gen
            t = time.perf_counter()
            st, closes = self._request()
            rec["ttfb_ms"] = round((time.perf_counter() - t) * 1000.0, 1)
            if closes:
                self._drop()
            return True, {"reused": int(reused), "gen": gen, "err": "", "fail_ms": "", "status": str(st)}
        except Exception as e:
            self._drop()
            where = "connect:" if not isinstance(rec["connect_ms"], float) else "send-read:"
            return False, {"reused": int(reused), "gen": gen, "err": where + type(e).__name__,
                           "fail_ms": round((time.perf_counter() - ta) * 1000.0, 1), "status": ""}

    def sample(self, slot, target):
        """The datum is the FIRST attempt; after a failure on the kept socket there is ONE retry on a
        new one (its answer is timed, the failure stays in err / fail_ms)."""
        start = time.perf_counter()
        rec = blank(self.name, slot, target)
        ok, first = self._attempt(rec)
        rec.update(first)
        if not ok:
            ok, second = self._attempt(rec)
            if ok:
                rec["status"] = second["status"]
            else:
                rec["status"], rec["err"] = "", first["err"] + "|" + second["err"]
        rec["total_ms"] = round((time.perf_counter() - start) * 1000.0, 1)
        return finish(rec, start)


class Recorder:
    def __init__(self, path, fields):
        self._lock = threading.Lock()
        self.rows, self.missed, self.fields = [], {}, fields
        self._f = open(path, "w", newline="", encoding="utf-8")
        self._w = csv.writer(self._f)
        self._w.writerow(fields)
        self._f.flush()

    def add(self, rec):
        with self._lock:
            self.rows.append(rec)
            self._w.writerow([rec[k] for k in self.fields])
            self._f.flush()

    def close(self):
        with self._lock:
            if not self._f.closed:
                self._f.flush()
                self._f.close()


def leg_loop(name, fn, t0, duration, interval, rec):
    k, missed = 0, 0
    while not STOP.is_set():
        now = time.perf_counter()
        target = t0 + k * interval
        if target < now - 0.25:                   # the previous reading overran its slot
            k2 = int((now - t0) // interval)
            if t0 + k2 * interval < now - 0.25:
                k2 += 1
            missed += k2 - k
            k, target = k2, t0 + k2 * interval
        if target - t0 >= duration - 1e-9:
            break
        if target > now:
            time.sleep(target - now)
        if STOP.is_set():
            break
        try:
            rec.add(fn(k, target))
        except Exception as e:
            say(f"leg {name} slot {k}: {type(e).__name__}: {e}")
        k += 1
    with rec._lock:
        rec.missed[name] = missed


# ---------- controls (local servers: loopback only) ----------
BODY = b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 2\r\n\r\nok"


def inject(state):
    """Count the request; -> 'slow' (answer after delay_s), 'close' (never answer), '' (answer now)."""
    state["n"] += 1
    n = state["n"]
    if n % state["every"] == 0:
        if (n // state["every"]) % state["close_mod"] == 0:
            state["injected_err"] += 1
            return "close"
        state["injected_slow"] += 1
        return "slow"
    return ""


def read_request(c):
    head = b""
    while b"\r\n\r\n" not in head and len(head) < 65536:
        chunk = c.recv(4096)
        if not chunk:
            return False
        head += chunk
    return b"\r\n\r\n" in head


def control_server(state, stop):
    """Fresh-connection control."""
    srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    srv.bind(("127.0.0.1", 0))
    srv.listen(8)
    srv.settimeout(0.5)
    state["port"] = srv.getsockname()[1]
    while not stop.is_set():
        try:
            c, _ = srv.accept()
        except socket.timeout:
            continue
        except OSError:
            break
        with c:
            c.settimeout(30.0)
            try:
                if not read_request(c):
                    continue
                act = inject(state)
                if act == "close":
                    continue
                if act == "slow":
                    time.sleep(state["delay_s"])
                c.sendall(BODY)
            except OSError:
                pass
    srv.close()


def ka_control_server(state, stop):
    """Keep-alive control: the same injections on connections this server keeps open."""
    srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    srv.bind(("127.0.0.1", 0))
    srv.listen(8)
    srv.settimeout(0.5)
    state["port"] = srv.getsockname()[1]
    while not stop.is_set():
        try:
            c, _ = srv.accept()
        except socket.timeout:
            continue
        except OSError:
            break
        with c:
            c.settimeout(30.0)
            try:
                while not stop.is_set():
                    if not read_request(c):
                        break
                    act = inject(state)
                    if act == "close":
                        break                              # close without answering
                    if act == "slow":
                        time.sleep(state["delay_s"])
                    c.sendall(BODY)
            except OSError:
                pass
    srv.close()


# ---------- passive sampler ----------
def pct_of_core(prev, snap, pid, dt):
    cur = snap.get(pid)
    if not pid or not cur or pid not in prev["snap"]:
        return ""
    return round((cur["cpu_s"] - prev["snap"][pid]["cpu_s"]) * 100.0 / dt, 1)


def sampler_loop(t0, duration, interval, rec_s, busy, active, hq_every):
    prev, last_w3wp, last_pipe, k = None, None, None, 0
    while not STOP.is_set():
        now = time.perf_counter()
        target = t0 + interval / 2.0 + k * interval
        if target - t0 >= duration:
            break
        if target > now:
            time.sleep(target - now)
        if STOP.is_set():
            break
        row = dict.fromkeys(FIELDS_S, "")
        try:
            t = time.time()
            snap = spi_snapshot()
            tcp = tcp_rows()
            idle, ktot, utot = system_times()
            to_arr, listening, node_est, tw_pipe = Counter(), Counter(), 0, 0
            for st, lp, rp, pid in tcp:
                if st == 5 and rp == PIPE[1]:                # client side: toward the pipe
                    to_arr[pid] += 1
                elif st == 5 and lp == PIPE[1]:              # server side: the pipe's own sockets
                    node_est += 1
                elif st == 2 and lp == PIPE[1]:
                    listening[pid] += 1
                if st == 11 and (lp == PIPE[1] or rp == PIPE[1]):
                    tw_pipe += 1
            wpids = [p for p in to_arr if snap.get(p, EMPTY)["name"].lower() == "w3wp.exe"]
            if wpids and last_w3wp not in wpids:
                last_w3wp = max(wpids, key=lambda p: to_arr[p])
            if listening:
                last_pipe = listening.most_common(1)[0][0]
            mine, total, perr = active.read()
            row.update(t=iso_ms(t), t_s=round(t, 3), arr_pool=to_arr.get(last_w3wp, 0),
                       arr_other=sum(n for p, n in to_arr.items() if p != last_w3wp),
                       node_est=node_est, tw_pipe=tw_pipe, w3wp_active=mine, active_total=total,
                       err=perr)
            if hq_every and k % hq_every == 0:
                hq_t = time.perf_counter()
                try:
                    q = site_queue(http_queues(), HOSTNAME)

                    def _sum(field):
                        vals = []
                        for b in q:
                            try:
                                vals.append(int(b[field]))
                            except (TypeError, ValueError):
                                pass
                        return sum(vals) if vals else ""

                    row.update(hq_ms=round((time.perf_counter() - hq_t) * 1000.0, 1), hq_blocks=len(q),
                               hq_pid="|".join(b["worker"] or b["attached"] for b in q),
                               hq_active=_sum("active"), hq_queued=_sum("queued"),
                               hq_arrived=_sum("arrived"), hq_rejected=_sum("rejected"))
                except Exception as e:
                    row["err"] = (row["err"] + ";" if row["err"] else "") + "hq:" + type(e).__name__
            if prev is not None:
                dt = t - prev["t"]
                dk, du, di = ktot - prev["k"], utot - prev["u"], idle - prev["i"]
                if dt > 0 and dk + du > 0:
                    deltas = ((p, (s["cpu_s"] - prev["snap"][p]["cpu_s"]) * 100.0 / dt)
                              for p, s in snap.items() if p and p in prev["snap"])
                    top = [f"{snap[p]['name'] or '?'}:{p}={c:.1f}"
                           for p, c in sorted(deltas, key=lambda x: -x[1])[:5] if c >= 0.5]
                    w = snap.get(last_w3wp, EMPTY)
                    n = snap.get(last_pipe, EMPTY)
                    row.update(dt_s=round(dt, 3), sys_busy_pct=round(100.0 * (dk + du - di) / (dk + du), 1),
                               w3wp_pid=last_w3wp or "", w3wp_cpu_pct=pct_of_core(prev, snap, last_w3wp, dt),
                               w3wp_threads=w["threads"], w3wp_handles=w["handles"],
                               w3wp_ws_mb=round(w["ws"] / 1048576.0, 1) if w["ws"] else "",
                               pipe_pid=last_pipe or "", pipe_cpu_pct=pct_of_core(prev, snap, last_pipe, dt),
                               pipe_threads=n["threads"], ctl_pid=busy["pid"] or "",
                               ctl_cpu_pct=pct_of_core(prev, snap, busy["pid"], dt), top="|".join(top))
            prev = {"t": t, "i": idle, "k": ktot, "u": utot, "snap": snap}
        except Exception as e:
            row["err"] = (row["err"] + ";" if row["err"] else "") + type(e).__name__ + ":" + str(e)[:60]
        rec_s.add(row)
        k += 1


# ---------- summary ----------
def pct(sorted_vals, q):
    return sorted_vals[max(0, math.ceil(q * len(sorted_vals)) - 1)] if sorted_vals else None


def windows(rows, slow_ms=SLOW_MS, gap_s=MERGE_GAP_S):
    """Readings above slow_ms, merged when one starts within gap_s of the previous end."""
    out = []
    for r in sorted(rows, key=lambda r: r["t_start_s"]):
        if not isinstance(r["total_ms"], float) or r["total_ms"] <= slow_ms:
            continue
        if out and r["t_start_s"] <= out[-1]["end_s"] + gap_s:
            w = out[-1]
            w["end_s"] = max(w["end_s"], r["t_end_s"])
            w["n"] += 1
            w["max_ms"] = max(w["max_ms"], r["total_ms"])
            w["n_err"] += 1 if r["err"] else 0
        else:
            out.append({"start_s": r["t_start_s"], "end_s": r["t_end_s"], "n": 1, "max_ms": r["total_ms"],
                        "n_err": 1 if r["err"] else 0})
    return out


def stats(rows):
    ok = [r for r in rows if r["status"]]
    tot = sorted(r["total_ms"] for r in ok)
    return {"n": len(rows), "n_answered": len(ok),
            "n_err": sum(1 for r in rows if r["err"]),
            "n_unanswered": sum(1 for r in rows if r["err"] and not r["status"]),
            "n_on_kept_socket": sum(1 for r in rows if r["reused"]),
            "median_ms": pct(tot, 0.5), "p99_ms": pct(tot, 0.99), "max_ms": tot[-1] if tot else None,
            "over_9s": sum(1 for r in rows if r["status"] and r["total_ms"] > SLOW_MS),
            "status": dict(Counter(r["status"] for r in rows)),
            "errors": dict(Counter(r["err"] for r in rows if r["err"]))}


def col(sel, key):
    vals = sorted(r[key] for r in sel if isinstance(r[key], (int, float)) and not isinstance(r[key], bool))
    if not vals:
        return {"n": 0, "mean": None, "min": None, "p95": None, "max": None}
    return {"n": len(vals), "mean": round(sum(vals) / len(vals), 1), "min": vals[0], "p95": pct(vals, 0.95),
            "max": vals[-1]}


def describe_window(w, by, srows):
    a, b = w["start_s"], w["end_s"]
    d = {"start_s": round(a, 3), "end_s": round(b, 3), "start": iso_s(a), "end": iso_s(b),
         "dur_s": round(b - a, 1), "n_slow": w["n"], "max_ms": w["max_ms"], "n_err": w["n_err"]}
    for leg in ("pipe", "hub", "ka5", "ka30"):
        sel = [r for r in by[leg] if a <= r["t_start_s"] <= b]
        d[leg] = {"n": len(sel), "over_9s": sum(1 for r in sel if r["status"] and r["total_ms"] > SLOW_MS),
                  "max_ms": max((r["total_ms"] for r in sel), default=None)}
    sel = [r for r in srows if isinstance(r["t_s"], float) and a <= r["t_s"] <= b]
    d["sampler"] = {k: col(sel, k) for k in SKEYS}
    return d


def build_summary(rec, rec_s, args, states, busy):
    by = {leg: sorted((r for r in rec.rows if r["leg"] == leg), key=lambda r: r["t_start_s"]) for leg in LEGS}
    srows = list(rec_s.rows)
    s = {"generated": iso_ms(time.time()), "duration_s": args.duration_s, "interval_s": args.interval_s,
         "ka_idle_s": args.ka_idle_s, "slow_ms": SLOW_MS, "rows": len(rec.rows), "sys_rows": len(srows),
         "legs": {}, "windows": {}, "sampler": {}, "controls": {}, "missed_slots": dict(rec.missed)}
    for leg in LEGS:
        s["legs"][leg] = stats(by[leg])
        s["windows"][leg] = [describe_window(w, by, srows) for w in windows(by[leg])]
    iw = s["windows"]["iis"]

    def inside(t):
        return any(w["start_s"] - 1 <= t <= w["end_s"] + 1 for w in iw)

    base = [r for r in srows if isinstance(r["t_s"], float) and not inside(r["t_s"])]
    s["sampler"] = {"n": len(srows), "n_err": sum(1 for r in srows if r["err"]),
                    "errors": dict(Counter(r["err"] for r in srows if r["err"])),
                    "w3wp_pids": dict(Counter(str(r["w3wp_pid"]) for r in srows if r["w3wp_pid"] != "")),
                    "pipe_pids": dict(Counter(str(r["pipe_pid"]) for r in srows if r["pipe_pid"] != "")),
                    "outside_iis_windows": {k: col(base, k) for k in SKEYS}}
    for name, st in states.items():
        s["controls"][name] = {"injected_slow": st["injected_slow"], "injected_err": st["injected_err"],
                               "found_slow": sum(1 for r in by[name] if r["status"] and r["total_ms"] > SLOW_MS),
                               "found_err": sum(1 for r in by[name] if r["err"])}
    c = col(srows, "ctl_cpu_pct")
    s["controls"]["busy_child"] = {"pid": busy["pid"], "seconds": args.busy_ctl_s, "read_pct_of_one_core": c}
    return s


def write_summary(out, s):
    tmp = os.path.join(out, "summary.json.tmp")
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(s, f, indent=1, ensure_ascii=True)
    os.replace(tmp, os.path.join(out, "summary.json"))


def validate_args(duration_s, interval_s, ka_idle_s, ctl_delay_s):
    """The refusal reasons, empty when the run parameters are acceptable."""
    errs = []
    for flag, v in (("--duration-s", duration_s), ("--interval-s", interval_s),
                    ("--ka-idle-s", ka_idle_s), ("--ctl-delay-s", ctl_delay_s)):
        if not math.isfinite(v):
            errs.append("%s must be a finite number" % flag)
    if errs:
        return errs                 # a non-finite bound makes every range check below meaningless
    if not 0 < duration_s <= MAX_DURATION_S:
        errs.append("--duration-s must be in (0, %g]" % MAX_DURATION_S)
    if interval_s < 1 or ka_idle_s < interval_s:
        errs.append("--interval-s >= 1 and --ka-idle-s >= --interval-s required")
    if ctl_delay_s * 1000.0 <= SLOW_MS:
        errs.append("--ctl-delay-s must exceed the slow threshold (%g s)" % (SLOW_MS / 1000.0))
    return errs


# ---------- main ----------
def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", required=True)
    ap.add_argument("--duration-s", type=float, default=10800.0)
    ap.add_argument("--interval-s", type=float, default=5.0)
    ap.add_argument("--ka-idle-s", type=float, default=30.0)
    ap.add_argument("--ctl-every", type=int, default=60)
    ap.add_argument("--ctl-close-mod", type=int, default=7)
    ap.add_argument("--ka5-ctl-every", type=int, default=12)
    ap.add_argument("--ka30-ctl-every", type=int, default=2)
    ap.add_argument("--ctl-delay-s", type=float, default=12.0)
    ap.add_argument("--busy-ctl-s", type=float, default=45.0)
    ap.add_argument("--host", default=HOSTNAME, help="Host header and TLS SNI of the site")
    ap.add_argument("--iis", default="%s:%d" % IIS, help="the site's front end, HOST:PORT (TLS on)")
    ap.add_argument("--pipe", default="%s:%d" % PIPE, help="the raw TCP pipe behind ARR, HOST:PORT")
    ap.add_argument("--hub", default="192.168.0.50:3000", help="the hub the pipe forwards to, HOST:PORT")
    ap.add_argument("--httpq-selftest", action="store_true",
                    help="print the HTTP.sys request-queue snapshot once and exit")
    ap.add_argument("--hq-every", type=int, default=4, help="sampler samples between two queue readings")
    args = ap.parse_args()
    if args.httpq_selftest:
        t = time.perf_counter()
        blocks = http_queues()
        ms = round((time.perf_counter() - t) * 1000.0, 1)
        print(f"blocks={len(blocks)} ms={ms}")
        for b in site_queue(blocks, HOSTNAME):
            print(f"site={b['name']} attached={b['attached']} worker={b['worker']} active={b['active']} "
                  f"queued={b['queued']} arrived={b['arrived']} rejected={b['rejected']} urls={b['urls'][:3]}")
        return 0
    errs = validate_args(args.duration_s, args.interval_s, args.ka_idle_s, args.ctl_delay_s)
    if args.ctl_every < 1 or args.ka5_ctl_every < 1 or args.ka30_ctl_every < 1:
        errs.append("--ctl-every, --ka5-ctl-every and --ka30-ctl-every must be >= 1")
    try:
        iis_hp, pipe_hp, hub_hp = parse_hp(args.iis), parse_hp(args.pipe), parse_hp(args.hub)
    except ValueError as e:
        errs.append(str(e))
    if errs:
        ap.error("; ".join(errs))
    hub_ip, hub_port = hub_hp
    configure(args.host, pipe_hp, iis_hp)
    os.makedirs(args.out, exist_ok=True)

    load()
    me = spi_snapshot().get(os.getpid(), EMPTY)
    say(f"start pid={os.getpid()} out={args.out} duration_s={args.duration_s:g} interval_s={args.interval_s:g}")
    say(f"target host={HOSTNAME} iis_port={IIS[1]} pipe_port={PIPE[1]} hub_port={hub_port}")
    say(f"sampler self-check: name={me['name']} cpu_s={me['cpu_s']:.3f} process_time_s={time.process_time():.3f}")

    ctx = ssl.create_default_context()
    try:
        ctx.verify_flags |= ssl.VERIFY_X509_PARTIAL_CHAIN
    except AttributeError:
        pass
    tag = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    rec = Recorder(os.path.join(args.out, f"legs-{tag}.csv"), FIELDS)
    rec_s = Recorder(os.path.join(args.out, f"sys-{tag}.csv"), FIELDS_S)

    states = {
        "ctl": {"n": 0, "injected_slow": 0, "injected_err": 0, "every": args.ctl_every,
                "close_mod": args.ctl_close_mod, "delay_s": args.ctl_delay_s, "port": 0},
        "ka5_ctl": {"n": 0, "injected_slow": 0, "injected_err": 0, "every": args.ka5_ctl_every,
                    "close_mod": args.ctl_close_mod, "delay_s": args.ctl_delay_s, "port": 0},
        "ka30_ctl": {"n": 0, "injected_slow": 0, "injected_err": 0, "every": args.ka30_ctl_every,
                     "close_mod": args.ctl_close_mod, "delay_s": args.ctl_delay_s, "port": 0}}
    threads = []
    for name in ("ctl", "ka5_ctl", "ka30_ctl"):
        fn = control_server if name == "ctl" else ka_control_server
        t = threading.Thread(target=fn, args=(states[name], STOP), daemon=True)
        t.start()
        threads.append(t)
    time.sleep(0.5)
    active = ActiveRequests()
    say(f"pdh active requests: {'ok' if active.ok else 'UNAVAILABLE ' + active.err}")

    busy, child = {"pid": None}, None
    if args.busy_ctl_s > 0:
        child = subprocess.Popen(
            [sys.executable, "-I", "-c",
             f"import time\nt=time.time()\nwhile time.time()-t<{args.busy_ctl_s!r}: pass"],
            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        busy["pid"] = child.pid
        say(f"busy control child pid={child.pid} for {args.busy_ctl_s:g} s (one core)")

    t0 = time.perf_counter() + 1.0
    ka, i = args.ka_idle_s, args.interval_s
    legs = {
        "iis": (lambda k, tgt: sample_fresh("iis", k, tgt, IIS[0], IIS[1], True, ctx), i),
        "pipe": (lambda k, tgt: sample_fresh("pipe", k, tgt, PIPE[0], PIPE[1], False, ctx), i),
        "hub": (lambda k, tgt: sample_fresh("hub", k, tgt, hub_ip, hub_port, False, ctx), i),
        "ctl": (lambda k, tgt: sample_fresh("ctl", k, tgt, "127.0.0.1", states["ctl"]["port"], False, ctx), i),
        "ka5": (lambda k, tgt, L=KeepAliveLeg("ka5", PIPE[0], PIPE[1]): L.sample(k, tgt), i),
        "ka30": (lambda k, tgt, L=KeepAliveLeg("ka30", PIPE[0], PIPE[1]): L.sample(k, tgt), ka),
        "ka5_ctl": (lambda k, tgt, L=KeepAliveLeg("ka5_ctl", "127.0.0.1", states["ka5_ctl"]["port"]):
                    L.sample(k, tgt), i),
        "ka30_ctl": (lambda k, tgt, L=KeepAliveLeg("ka30_ctl", "127.0.0.1", states["ka30_ctl"]["port"]):
                     L.sample(k, tgt), ka)}
    for name, (fn, interval) in legs.items():
        t = threading.Thread(target=leg_loop, args=(name, fn, t0, args.duration_s, interval, rec), daemon=True)
        t.start()
        threads.append(t)
    t = threading.Thread(target=sampler_loop, args=(t0, args.duration_s, i, rec_s, busy, active,
                                                    args.hq_every), daemon=True)
    t.start()
    threads.append(t)
    say(f"legs started: {', '.join(legs)}; sampler every {i:g} s")

    nxt, step = t0 + 600.0, 600.0
    while True:
        left = t0 + args.duration_s - time.perf_counter()
        if left <= 0:
            break
        now = time.perf_counter()
        if now >= nxt:
            s = build_summary(rec, rec_s, args, states, busy)
            write_summary(args.out, s)
            say(f"interim rows={s['rows']} sys_rows={s['sys_rows']} iis_windows={len(s['windows']['iis'])} "
                f"pipe_windows={len(s['windows']['pipe'])} hub_windows={len(s['windows']['hub'])} "
                f"ka5_windows={len(s['windows']['ka5'])} sys_err={s['sampler']['n_err']}")
            nxt += step
        time.sleep(min(5.0, max(0.05, left)))

    STOP.set()
    for s in list(SOCKS.values()):
        try:
            s.shutdown(socket.SHUT_RDWR)
        except OSError:
            pass
    for t in threads:
        t.join(timeout=5.0)
    close_leg_sockets()
    if child is not None and child.poll() is None:
        child.kill()
        child.wait(5)
    s = build_summary(rec, rec_s, args, states, busy)
    write_summary(args.out, s)
    rec.close()
    rec_s.close()
    say(f"done rows={s['rows']} sys_rows={s['sys_rows']} iis_windows={len(s['windows']['iis'])} "
        f"pipe_windows={len(s['windows']['pipe'])} hub_windows={len(s['windows']['hub'])} "
        f"ka5_windows={len(s['windows']['ka5'])} ka30_windows={len(s['windows']['ka30'])} "
        f"sys_err={s['sampler']['n_err']} summary={os.path.join(args.out, 'summary.json')}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())