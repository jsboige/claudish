#!/usr/bin/env python3
"""Daily lane report read from an ARCHIVE, in streaming — the archive twin of
`lane-daily-report.py` (#1055 AC2/AC3).

`lane-daily-report.py` reads ONE loose directory, anchored on "now": on a hub
whose days rotate to `.7z`, its real window is today and nothing else. This
reader produces the SAME table for a day that only exists as an archive —
same lane, same served model, same token definition — without extracting it:

* nothing is written: `7z e -so` streams the members and the reader splits the
  stream on the 7z header's per-member sizes;
* the readers are the SHARED ones (`traffic-consumption.py`: `HDR`,
  `RESP_TS`, `pick_request`, `usage_of`, the envelope fields), so a number can
  only differ from the loose-directory instrument if the captures do;
* every member is checked against its NAME (request: envelope `ts` + `pid`;
  response: header `pid`): a desynchronised stream aborts with exit 3 instead
  of rendering a wrong number.

Why streaming rather than "extract, then read": on a seat where the FIRST open
of a freshly written file costs ~17 ms (measured po-2024, 04/12, NVMe behind
the antivirus), extracting a 90 844-member day and then reading it spends
~26 min in opens alone. The stream decodes the archive in memory and opens no
file at all.

Scope: one archive per process. A week is one process per day — the days are
independent, and each archive is read once.

Dependencies: `py7zr` — declared by the `scripts-tests` CI job only
(`.github/workflows/test.yml:168`), so a seat that runs the instrument
locally installs it itself (`python -m pip install --user py7zr`; a
`python -I` run does NOT see a user-site copy — the isolated mode drops it).
The `7z`/`7zr` BINARY is declared nowhere: it is detected on the seat
(`7zr`/`7z`/`7za` on PATH, then the known install paths) and its absence is an
instrument error (exit 2), never a wrong number.

Usage:
    python scripts/lane-archive-report.py --archive "<hub>/archive/captures-2026-12-03.7z"
    python scripts/lane-archive-report.py --archives-dir "<hub>/archive" --day 2026-12-03 --lane nb-coder --json
    python scripts/lane-archive-report.py --archive "..." --lane nb-coder --csv table.csv
"""

import argparse
import csv
import importlib.util
import io
import json
import lzma
import os
import re
import shutil
import struct
import subprocess
import sys
import tempfile
import threading
from collections import defaultdict

_HERE = os.path.dirname(os.path.abspath(__file__))

# The archive member names are the capture names, unchanged.
REQ_NAME = re.compile(r"^req-(\d+)-(\d+)-(.+)\.json$")
RESP_NAME = re.compile(r"^resp-(\d+)-r(\d+)-(\d{4}-\d{2}-\d{2}T[\d-]+Z)-(.+)\.sse$")
ENV_TS = re.compile(r'"ts"\s*:\s*"([^"]*)"')
ENV_PID = re.compile(r'"pid"\s*:\s*(\d+)')

# Bound on the child's EXIT once its stdout is closed (review of #1473). The
# stderr drain is joined with the same order of magnitude; together they mean
# no wait in `read_archive` is open-ended. A module constant, not a literal,
# so a pin can shrink it instead of spending the real 30 s.
EXIT_TIMEOUT_S = 30


def _load(path, name):
    spec = importlib.util.spec_from_file_location(name, path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


_TC = _load(os.path.join(_HERE, "traffic-consumption.py"), "tc")
_LDR = _load(os.path.join(_HERE, "lane-daily-report.py"), "ldr")

class InstrumentMissing(Exception):
    """A dependency of the reader is absent (`py7zr`, the 7z binary).

    Deliberately NOT a `RuntimeError`: the caller maps `RuntimeError` to exit 3
    (a stream that ran and disagreed) and this to exit 2. An instrument that
    cannot run must not borrow the band of a desynchronised stream (#1413,
    point 3). What makes that true in `main()` is the ORDER of its `except`
    clauses - this class is caught before `RuntimeError` - so the band holds
    even for a class that would derive from `RuntimeError`; the pin "exit/2
    ... even as a RuntimeError" of the test file holds that order."""


def _winget_7zr():
    """The winget-installed `7zr`, built from `%LOCALAPPDATA%`.

    The path is seat-independent on purpose: the previous literal carried one
    user's home and could only ever match that seat."""
    base = os.environ.get("LOCALAPPDATA") or ""
    if not base:
        return None
    return os.path.join(base, "Microsoft", "WinGet", "Packages",
                        "7zip.7zr_Microsoft.Winget.Source_8wekyb3d8bbwe",
                        "7zr.exe")


SEVENZ_CANDIDATES = [
    r"C:\Program Files\7-Zip\7z.exe",
    r"C:\Program Files\NVIDIA Corporation\NVIDIA App\7z.exe",
    r"C:\PortableApps\7-ZipPortable\App\7-Zip64\7z.exe",
] + ([_winget_7zr()] if _winget_7zr() else [])


def find_7z(explicit=None):
    """The 7z executable, or None.

    `7zr`/`7z` on PATH first (a seat with 7-Zip installed anywhere), then the
    known install paths. A missing binary is a `None`, not an exception: the
    caller decides whether it can work without it."""
    if explicit:
        return explicit if os.path.exists(explicit) else None
    for name in ("7zr", "7z", "7za"):
        found = shutil.which(name)
        if found:
            return found
    for cand in SEVENZ_CANDIDATES:
        if os.path.exists(cand):
            return cand
    return None


# ---------------------------------------------------------------- the header


def read_header(archive, day=None):
    """[(path_in_archive, name, uncompressed_size)] in the 7z HEADER order.

    The header order is the order `7z e -so` emits the members in, so the
    reader can split the stream on the sizes alone. (The `7z l` LISTING is
    name-sorted and must not be used for this — see
    `harness-mobilization-measure.py`.)

    An archive that cannot be OPENED raises `ValueError`: the caller maps it
    to exit 2 with one line. `py7zr` answers `Bad7zFile` there, and that class
    derives from `ArchiveError`, then from `Exception` - neither an `OSError`
    nor a `ValueError` - so unwrapped it left the seat with a TRACEBACK and
    exit 1 (review of #1430). The realistic case is a replica cut mid-copy
    (21/09: a 5.25 MB copy for a 285 MB archive)."""
    try:
        import py7zr
    except ImportError as exc:
        raise InstrumentMissing("py7zr is not installed on this seat (%s)" % exc)
    # Measured 04/12 (py7zr 1.1.3) on what a broken archive raises at the
    # open: random bytes or an empty file -> Bad7zFile ("not a 7z file"); a
    # truncated copy -> Bad7zFile ("invalid header data"), or struct.error
    # when the cut lands in the signature block ("unpack requires a buffer of
    # 4 bytes"); a byte-flipped payload -> LZMAError ("Corrupt input data").
    unreadable = (py7zr.exceptions.ArchiveError, struct.error, lzma.LZMAError)
    keep = _TC.day_member_filter(day) if day else None
    out = []
    try:
        with py7zr.SevenZipFile(archive, mode="r") as z:
            for fi in z.list():
                if fi.is_directory:
                    continue
                name = os.path.basename(fi.filename)
                if keep is not None and not keep(name):
                    continue
                out.append((fi.filename, name, fi.uncompressed))
    except unreadable as exc:
        # `struct.error` is named "error" by its class, which reads as a typo
        # on a stderr line: name the family as a reader knows it.
        family = "struct.error" if isinstance(exc, struct.error) else type(exc).__name__
        raise ValueError("%s: %s" % (family, exc)) from exc
    return out


# --------------------------------------------------------------- the members


class MemberReader:
    """Reads members out of a concatenated 7z stream.

    `read_head_tail` on a file keeps the first HEAD_BYTES and the last
    TAIL_BYTES; this keeps the same two windows and consumes the member in
    between, because the stream is sequential and the next member starts
    right after."""

    def __init__(self, stream, head=_TC.HEAD_BYTES, tail=_TC.TAIL_BYTES):
        self.stream = stream
        self.head_bytes = head
        self.tail_bytes = tail

    def member(self, size):
        """(text) for a member of `size` bytes — the SAME text `read_head_tail`
        returns for that file.

        Three cases, identical to the shared reader:
        * size <= head  -> the whole member;
        * size <= head+tail -> head + the bytes after it;
        * bigger -> head + the last tail bytes.

        The middle case is why the member is consumed entirely instead of
        being skipped: the tail window would OVERLAP the head, and the
        duplicated text would be read twice by the usage scanner."""
        head = b""
        mid = b""
        tail = b""
        left = size
        while left > 0:
            chunk = self.stream.read(min(left, 1 << 20))
            if not chunk:
                raise IOError("stream ended %d bytes before the end of the member"
                              % left)
            left -= len(chunk)
            if len(head) < self.head_bytes:
                take = min(len(chunk), self.head_bytes - len(head))
                head += chunk[:take]
                chunk = chunk[take:]
            if not chunk:
                continue
            if len(mid) < self.tail_bytes:
                mid += chunk[: self.tail_bytes - len(mid)]
            if self.tail_bytes:
                tail = (tail + chunk)[-self.tail_bytes:]
        if size <= self.head_bytes:
            text = head
        elif size <= self.head_bytes + self.tail_bytes:
            text = head + mid
        else:
            text = head + tail
        return text.decode("utf-8", "replace")


# ---------------------------------------------------------------- the records


def parse_request(name, head_text):
    """The request record of a `req-*.json` member, or None when the member is
    not a request.

    The envelope fields are read exactly like `load_requests` does: the lane
    inside the envelope (before `"body"`), the requested model inside the
    first REQ_ENVELOPE_BYTES, machine/entrypoint/workload anywhere in the
    head. `ts` keeps the NAME's group — including its `-<source>` suffix —
    because `pick_request` compares those strings."""
    m = REQ_NAME.match(name)
    if not m:
        return None
    pid, reqn, ts = int(m.group(1)), int(m.group(2)), m.group(3)
    env = head_text[: head_text.find('"body"')] if '"body"' in head_text else head_text
    lm = _TC.LANE_FIELD.search(env)
    dm = _TC.MODEL_FIELD.search(head_text[: _TC.REQ_ENVELOPE_BYTES])
    mm = _TC.MACHINE_FIELD.search(head_text)
    em = _TC.ENTRYPOINT_FIELD.search(head_text) or _TC.BILLING_EP.search(head_text)
    wm = _TC.WORKLOAD_FIELD.search(head_text) or _TC.BILLING_WL.search(head_text)
    return {
        "pid": pid,
        "reqn": reqn,
        "ts": ts,
        "machine": mm.group(1) if mm else "",
        "ep": em.group(1) if em else "",
        "wl": wm.group(1) if wm else "",
        "hlane": lm.group(1) if lm else "",
        "model": dm.group(1) if dm else "",
    }


def parse_response(name, text):
    """The response record of a `resp-*.sse` member, or None.

    `served` is the model the response was SERVED with (the header's `model=`),
    `reqn`/`pid` the request it answers (the header's `reqN=`/`pid=` — the
    response's own `-rNNNN` counter has nothing to do with them). `inp`/`out`
    come from the SHARED usage reader, so a day read from an archive and a day
    read from a loose directory count the same tokens."""
    m = RESP_NAME.match(name)
    if not m:
        return None
    pid = int(m.group(1))
    h = _TC.HDR.search(text)
    if not h:
        return None
    served, hreqn, hpid = h.group(2), int(h.group(3)), int(h.group(4))
    usage = _TC.usage_of(text)
    inp = out = 0
    if usage:
        inp, out = usage[0] + usage[2] + usage[3], usage[1]
    return {
        "served": served,
        "pid": hpid,
        "reqn": hreqn,
        "resp_ts": m.group(3),
        "name_pid": pid,
        "inp": inp,
        "out": out,
    }


def aggregate(reqs, resps, lane_filter=None):
    """The same structure `build_report` returns.

    `reqs` is {(pid, reqn): [record, ...]}, `resps` a list of response
    records. A response without a paired request counts as unpaired; a
    response whose request carries no harness lane is attributed to NO lane
    (never to a default one)."""
    lanes = defaultdict(lambda: {"n": 0,
                                 "models": defaultdict(lambda: {"n": 0, "inp": 0, "out": 0}),
                                 "durations_s": []})
    unpaired = 0
    for r in resps:
        candidates = reqs.get((r["pid"], r["reqn"])) or []
        req = _TC.pick_request(candidates, r["resp_ts"])
        if req is None:
            unpaired += 1
            continue
        lane = req.get("hlane") or ""
        if not lane or (lane_filter and lane != lane_filter):
            continue
        entry = lanes[lane]
        entry["n"] += 1
        m = entry["models"][r["served"]]
        m["n"] += 1
        m["inp"] += r["inp"]
        m["out"] += r["out"]
        req_dt = _TC.capture_dt(req.get("ts") or "")
        resp_dt = _TC.capture_dt(r.get("resp_ts") or "")
        if req_dt is not None and resp_dt is not None:
            entry["durations_s"].append(max(0.0, (resp_dt - req_dt).total_seconds()))
    return {"lanes": lanes, "unpaired": unpaired}


# --------------------------------------------------------------- the identity


def identity_problems(name, req, resp, head_text=""):
    """What the member's CONTENT says against what its NAME says.

    A stream read in the wrong order, or with a size that does not match the
    header, would otherwise be rendered as a number. Every member is checked
    instead, and the first disagreements abort the run.

    `head_text` is passed, never kept: the request records are held for the
    whole day (one per request), and a head text retained per request is
    gigabytes on a 48k-request day (measured: the run died with a
    MemoryError on 2026-12-02's archive)."""
    problems = []
    if req is not None:
        tsm = ENV_TS.search(head_text[:4096])
        pm = ENV_PID.search(head_text[:4096])
        # The name's ts group carries the `-<source>` suffix; the envelope
        # carries the bare sample.
        ts = req["ts"]
        z = ts.find("Z")
        name_ts = ts[: z + 1] if z > 0 else ts
        if tsm and tsm.group(1) != name_ts:
            problems.append("%s: envelope ts %r != name %r" % (name, tsm.group(1), name_ts))
        elif pm and int(pm.group(1)) != req["pid"]:
            problems.append("%s: envelope pid %s != name %d" % (name, pm.group(1), req["pid"]))
    if resp is not None and resp["pid"] != resp["name_pid"]:
        problems.append("%s: header pid %d != name pid %d"
                        % (name, resp["pid"], resp["name_pid"]))
    return problems


# ------------------------------------------------------------------- the run


def read_stream(header, stream, lane_filter=None):
    """The report of a CONCATENATED member stream, given its 7z header.

    `header` is [(stored_path, name, uncompressed_size)] in the archive
    order — the order `7z e -so` emits the members in. Raises `RuntimeError`
    when a member's content contradicts its name (a desynchronised stream):
    the caller turns that into exit 3, never into a number."""
    reader = MemberReader(stream)
    reqs = defaultdict(list)
    resps = []
    problems = []
    n_req = n_resp = n_skipped = 0
    for stored, name, size in header:
        text = reader.member(size)
        req = parse_request(name, text)
        if req is not None:
            # Checked NOW, with the text still a local — nothing of the member
            # is retained (see identity_problems).
            problems.extend(identity_problems(name, req, None, text))
            reqs[(req["pid"], req["reqn"])].append(req)
            n_req += 1
            continue
        resp = parse_response(name, text)
        if resp is not None:
            problems.extend(identity_problems(name, None, resp))
            resps.append(resp)
            n_resp += 1
            continue
        n_skipped += 1
    if problems:
        raise RuntimeError("desynchronised stream (%d problems): %s"
                           % (len(problems), "; ".join(problems[:10])))
    for v in reqs.values():
        v.sort(key=lambda d: d["ts"])
    report = aggregate(reqs, resps, lane_filter)
    # Only the lane table leaves this function: the per-request records are a
    # day's worth of memory and are released here.
    del reqs, resps
    report.update({
        "members": len(header),
        "req_members": n_req,
        "resp_members": n_resp,
        "members_without_record": n_skipped,
    })
    return report


def read_archive(archive, day=None, lane_filter=None, sevenz=None, tmpdir=None):
    """The report of one archive. Raises `RuntimeError` on a desynchronised
    stream (the caller turns that into exit 3), `InstrumentMissing` when a
    dependency is absent and `ValueError` when the archive cannot be read
    (both exit 2), including a `7z` that exits non-zero: its exit code is
    checked, never ignored, and a `7z` that does not exit at all: it is killed
    at `EXIT_TIMEOUT_S`, never waited on indefinitely. Both verdicts of the
    child come after the reader's: a read that failed keeps its own cause.

    The member list is a scratch file: inside `tmpdir` when the caller gives
    one (the caller owns it), in a temporary directory removed here otherwise
    — a leaked `lane-archive-*` per run is a week of `%TEMP%` on a cron."""
    header = read_header(archive, day)
    if not header:
        raise ValueError("no member for %s in %s" % (day or "the day", archive))
    # An explicit path that does not exist is a missing binary, not a
    # FileNotFound from the child: find_7z answers None for it.
    exe = find_7z(sevenz)
    if not exe:
        raise InstrumentMissing("no 7z executable found (7zr/7z/7za on PATH, %s)"
                                % " | ".join(SEVENZ_CANDIDATES))
    own_tmp = tmpdir is None
    tmp = tmpdir or tempfile.mkdtemp(prefix="lane-archive-")
    try:
        listfile = os.path.join(tmp, "members.txt")
        with open(listfile, "w", encoding="utf-8", newline="\n") as fh:
            for stored, _name, _size in header:
                fh.write(stored + "\n")
        proc = subprocess.Popen([exe, "e", "-so", archive, "@" + listfile],
                                stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        # stderr is drained WHILE the stream is read, not after. `7z` talks on
        # stderr as it goes (a member it cannot extract, one warning per
        # file); once that pipe's buffer is full the child blocks on its next
        # write, its stdout stops, and the reader waits on a stream that will
        # never resume - both sides wait on each other. Reading stderr only
        # after `read_stream()` returns is that deadlock. The thread is a
        # daemon, the join is bounded and the child's exit is bounded too
        # (`EXIT_TIMEOUT_S`): no read of this function can hang the run.
        err_chunks = []
        drain = threading.Thread(
            target=lambda: err_chunks.append(proc.stderr.read()), daemon=True)
        drain.start()
        failure = None
        try:
            report = read_stream(header, proc.stdout, lane_filter)
        except BaseException as exc:      # re-raised below, after the reaping
            failure = exc
        try:
            proc.stdout.close()
        except OSError:
            pass
        try:
            proc.wait(timeout=EXIT_TIMEOUT_S)
        except subprocess.TimeoutExpired:
            # A child that outlives its closed stdout is the same hang class
            # as the stderr deadlock, one layer up: kill it and refuse the
            # table rather than wait on a process the reader no longer needs.
            proc.kill()
            try:
                proc.wait(timeout=10)
            except subprocess.TimeoutExpired:
                pass                      # a child SIGKILL does not reap is not ours to wait on
            drain.join(30)
            # A reader that already failed keeps its cause (the rule below).
            if failure is not None:
                raise failure from None
            raise ValueError(
                "7z did not exit within %g s of closing its stdout - killed, "
                "no table is rendered" % EXIT_TIMEOUT_S)
        drain.join(30)
        try:
            proc.stderr.close()
        except OSError:
            pass
        err = b"".join(err_chunks)
        # The reader's own failure is the cause and comes first. An exception
        # raised MID-stream closes stdout early; the child then dies on the
        # broken pipe (or lingers, above) and its verdict would replace the
        # real cause. So the child's exit code is read only after a stream the
        # reader found consistent (review of #1473).
        if failure is not None:
            raise failure
        # The child's exit code is a verdict of its own. A non-zero exit after
        # a stream the reader found consistent still means the archive did not
        # yield what its own header listed (7-Zip: 1 = warning, a member not
        # processed; 2 = fatal): rendering that table would report a number
        # the archive does not support. Exit 2's band - the archive could not
        # be read - not exit 3's (a stream that ran and disagreed).
        if proc.returncode:
            tail = " | ".join(
                err.decode("utf-8", "replace").strip().splitlines()[-3:]) or "no stderr"
            raise ValueError("7z exited %d - the archive did not yield every "
                             "member its header lists (%s)" % (proc.returncode, tail))
    finally:
        if own_tmp:
            shutil.rmtree(tmp, ignore_errors=True)
    report.update({
        "archive": os.path.basename(archive),
        "day": day,
        "lane_filter": lane_filter,
        "unpaired": report["unpaired"],
        "stderr": err.decode("utf-8", "replace").strip(),
    })
    return report


def render(report):
    """The loose instrument's own rendering, so the two tables read alike."""
    lines = ["archive %s (jour %s)" % (report["archive"], report["day"] or "?")]
    text = _LDR.render(report["lanes"], {}, report["unpaired"], 24,
                       report["lane_filter"])
    return lines[0] + "\n" + text


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--archive", default="", help="une archive .7z de captures")
    ap.add_argument("--archives-dir", default="", help="dossier d'archives")
    ap.add_argument("--day", default="", help="YYYY-MM-DD (defaut : lu dans le nom)")
    ap.add_argument("--lane", default="", help="une seule lane harnais")
    ap.add_argument("--sevenz", default="", help="chemin de l'executable 7z")
    ap.add_argument("--json", action="store_true")
    ap.add_argument("--csv", default="", help="export CSV (lane, modele, n, in, out)")
    args = ap.parse_args(argv)

    archive = args.archive
    if not archive:
        if not args.archives_dir or not args.day:
            ap.error("--archive, ou --archives-dir avec --day")
        archive = os.path.join(args.archives_dir, "captures-%s.7z" % args.day)
    if not os.path.exists(archive):
        print("archive introuvable : %s" % archive, file=sys.stderr)
        return 2
    day = args.day
    if not day:
        m = re.search(r"captures-(\d{4}-\d{2}-\d{2})", os.path.basename(archive))
        day = m.group(1) if m else ""

    try:
        report = read_archive(archive, day or None, args.lane or None,
                              args.sevenz or None)
    except InstrumentMissing as exc:
        # Exit 2, never the desynchronised band: the stream did not run.
        print("instrument incomplet : %s" % exc, file=sys.stderr)
        return 2
    except RuntimeError as exc:
        print("LECTURE IMPOSSIBLE : %s" % exc, file=sys.stderr)
        return 3
    except (OSError, ValueError) as exc:
        print("archive illisible : %s: %s" % (type(exc).__name__, exc),
              file=sys.stderr)
        return 2

    if args.csv:
        with open(args.csv, "w", encoding="utf-8", newline="") as fh:
            w = csv.writer(fh)
            w.writerow(["day", "lane", "served_model", "n", "in", "out"])
            for lane in sorted(report["lanes"]):
                for model in sorted(report["lanes"][lane]["models"]):
                    m = report["lanes"][lane]["models"][model]
                    w.writerow([day, lane, model, m["n"], m["inp"], m["out"]])
    if args.json:
        print(json.dumps({
            "archive": report["archive"],
            "day": report["day"],
            "lane_filter": report["lane_filter"],
            "members": report["members"],
            "req_members": report["req_members"],
            "resp_members": report["resp_members"],
            "unpaired": report["unpaired"],
            "lanes": {lane: {"n": e["n"],
                             "models": {m: dict(v) for m, v in e["models"].items()}}
                      for lane, e in report["lanes"].items()},
        }, ensure_ascii=False, indent=2))
    else:
        print(render(report))
    return 0


if __name__ == "__main__":
    sys.exit(main())
