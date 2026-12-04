#!/usr/bin/env python3
"""Pins for the ARCHIVE lane report (#1055 AC2/AC3).

`lane-daily-report.py` reads one loose directory; `lane-archive-report.py`
reads the SAME day from its `.7z` archive, in streaming. The two must agree
on every number, or a budget derived from an archive is not the budget of the
day it describes.

Pinned here:
  1. the stream reader's three windows (small member, middle member, big
     member) — the middle one is the trap: the tail window OVERLAPS the head,
     so a duplicated text would be read twice by the usage scanner;
  2. the envelope readers (lane from the envelope, model from the head);
  3. the identity check — a member whose content contradicts its NAME is a
     desynchronised stream, and it ABORTS instead of rendering a number;
  4. the equivalence pin: the archive table == the loose-directory table of
     `lane-daily-report.py` on the same synthetic captures (lane, served
     model, request count, prompt tokens, output tokens, unpaired);
  5. the same equivalence through the real `7z e -so` path when a 7z binary
     is on the seat (skipped, not failed, when it is not).

Run: python scripts/tests/test_lane_archive_report.py
"""

import importlib.util
import io
import json
import os
import shutil
import sys
import tempfile
from datetime import datetime, timezone

_HERE = os.path.dirname(os.path.abspath(__file__))


def _load(name, relpath):
    spec = importlib.util.spec_from_file_location(
        name, os.path.join(_HERE, "..", relpath))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


lar = _load("lane_archive_report", os.path.join("lane-archive-report.py"))
ldr = _load("lane_daily_report", os.path.join("lane-daily-report.py"))

FAILS = []


def check(name, cond, detail=""):
    if cond:
        print("ok   %s" % name)
    else:
        print("FAIL %s%s" % (name, (" -- " + detail) if detail else ""))
        FAILS.append(name)


# ------------------------------------------------------------- the fixtures

PID = 42
REQN = 7
TS = "2026-12-02T10-00-00-000Z"


def req_text(lane="nb-coder", ts=TS, pid=PID, model="nb-minimax"):
    """A request capture: the envelope (lane, machine, model) then the body."""
    return json.dumps({
        "ts": ts,
        "src": "direct",
        "machine": "myia-po-2024",
        "model": model,
        "lane": lane,
        "pid": pid,
        "entrypoint": "cli",
        "workload": "wl",
        "instanceId": "i1",
        "device_id8": "d1",
        "hops": [],
        "body": {"model": model, "messages": []},
    }) + "\n"


def resp_text(served="MiniMax-M3.1-Flash", reqn=REQN, pid=PID,
              inp=100, out=25, cr=10, cc=0):
    """A response capture: the header, then the SSE usage blocks."""
    return (
        "# claudish response capture\n"
        "# parser=anthropic-sse model=%s reqN=%d pid=%d\n"
        "# instance=i1\n"
        "# elapsed_ms=123 events~=4\n"
        "# notes=\n"
        "# extra={\"closed\":true}\n"
        "# ====\n"
        "data: {\"type\":\"message_start\",\"message\":{\"usage\":{\"input_tokens\":%d,"
        "\"cache_read_input_tokens\":%d,\"cache_creation_input_tokens\":%d,"
        "\"output_tokens\":0}}}\n"
        "data: {\"type\":\"message_delta\",\"usage\":{\"input_tokens\":0,"
        "\"cache_read_input_tokens\":0,\"cache_creation_input_tokens\":0,"
        "\"output_tokens\":%d}}\n"
        "data: {\"type\":\"message_stop\"}\n"
        % (served, reqn, pid, inp, cr, cc, out)
    )


def build_corpus(root):
    """The synthetic corpus: 3 requests, 4 responses.

    * req 7 / lane nb-coder  -> resp 7 (paired, counted)
    * req 8 / lane ''        -> resp 8 (paired, NO lane: not attributed)
    * req 9 / lane nb-coder  -> no response (the request is not counted:
                               the loose instrument counts RESPONSES)
    * resp 99                -> no request (unpaired)
    """
    os.makedirs(root, exist_ok=True)
    files = {
        "req-%d-%d-%s-direct.json" % (PID, 7, TS): req_text(),
        "req-%d-%d-%s-direct.json" % (PID, 8, TS): req_text(lane=""),
        "req-%d-%d-%s-direct.json" % (PID, 9, TS): req_text(),
        "resp-%d-r1-%s-MiniMax-M3.1-Flash.sse" % (PID, TS): resp_text(),
        "resp-%d-r2-%s-MiniMax-M3.1-Flash.sse" % (PID, TS): resp_text(reqn=8),
        "resp-%d-r3-%s-MiniMax-M3.1-Flash.sse" % (PID, TS): resp_text(reqn=99),
    }
    for name, text in files.items():
        with open(os.path.join(root, name), "w", encoding="utf-8", newline="\n") as fh:
            fh.write(text)
    return files


def table(report):
    """The comparable shape of a report: lane -> model -> (n, inp, out)."""
    out = {}
    for lane, entry in report["lanes"].items():
        out[lane] = {m: (v["n"], v["inp"], v["out"])
                     for m, v in entry["models"].items()}
    return out


# ------------------------------------------------------- 1. the three windows


def test_windows():
    head, tail = 100, 50
    body = b"".join(bytes([65 + (i % 26)]) for i in range(400))
    reader = lar.MemberReader(io.BytesIO(body), head=head, tail=tail)

    small = body[:40]
    got = reader.member(len(small))
    check("window/small = the whole member", got == small.decode(),
          repr(got[:40]))

    reader = lar.MemberReader(io.BytesIO(body), head=head, tail=tail)
    mid = body[:120]                      # head < size <= head+tail
    got = reader.member(len(mid))
    check("window/middle = head + rest, no duplication", got == mid.decode(),
          "%d chars for a %d-byte member" % (len(got), len(mid)))

    reader = lar.MemberReader(io.BytesIO(body), head=head, tail=tail)
    got = reader.member(len(body))
    want = body[:head] + body[-tail:]
    check("window/big = head + last tail", got == want.decode(),
          "%d chars" % len(got))


# --------------------------------------------------------- 2. the envelope


def test_envelope():
    rec = lar.parse_request("req-%d-%d-%s-direct.json" % (PID, REQN, TS),
                            req_text())
    check("envelope/lane read from the envelope", rec["hlane"] == "nb-coder",
          rec["hlane"])
    check("envelope/model read from the head", rec["model"] == "nb-minimax",
          rec["model"])
    check("envelope/ts keeps the source suffix",
          rec["ts"] == TS + "-direct", rec["ts"])
    check("envelope/pid from the name", rec["pid"] == PID, str(rec["pid"]))

    resp = lar.parse_response(
        "resp-%d-r1-%s-MiniMax-M3.1-Flash.sse" % (PID, TS), resp_text())
    check("response/served model from the header",
          resp["served"] == "MiniMax-M3.1-Flash", resp["served"])
    check("response/request number from the header", resp["reqn"] == REQN,
          str(resp["reqn"]))
    check("response/tokens: prompt = in + cache read + cache creation",
          (resp["inp"], resp["out"]) == (110, 25),
          "%s" % ((resp["inp"], resp["out"]),))


# --------------------------------------------------------- 3. the identity


def test_identity():
    req = lar.parse_request("req-%d-%d-%s-direct.json" % (PID, REQN, TS),
                            req_text())
    problems = lar.identity_problems(
        "req-x.json", req, None,
        req_text(ts="2026-12-03T10-00-00-000Z"))
    check("identity/a shifted request is caught", len(problems) == 1,
          str(problems))

    req2 = lar.parse_request("req-%d-%d-%s-direct.json" % (PID, REQN, TS),
                             req_text())
    problems = lar.identity_problems("req-x.json", req2, None, req_text(pid=99))
    check("identity/a shifted process is caught", len(problems) == 1,
          str(problems))

    resp = lar.parse_response(
        "resp-%d-r1-%s-MiniMax-M3.1-Flash.sse" % (PID, TS), resp_text(pid=99))
    problems = lar.identity_problems("resp-x.sse", None, resp)
    check("identity/a shifted response process is caught", len(problems) == 1,
          str(problems))

    # The member's text is NEVER retained: a head text kept per request is
    # gigabytes on a 48k-request day (the run died with a MemoryError on the
    # 2026-12-02 archive before this pin existed).
    check("identity/the request record keeps no member text",
          "_head" not in req and "text" not in req, str(sorted(req)))


# ------------------------------------------- 4. the equivalence with the loose


def test_equivalence():
    tmp = tempfile.mkdtemp(prefix="lane-archive-test-")
    try:
        cdir = os.path.join(tmp, "corpus")
        build_corpus(cdir)
        cutoff = datetime(2026, 12, 1, tzinfo=timezone.utc)

        loose = ldr.build_report(cdir, cutoff, None)

        # The archive holds the SAME captures; the stream is the members
        # concatenated in the archive order — what `7z e -so` emits.
        import py7zr
        archive = os.path.join(tmp, "captures-2026-12-02.7z")
        with py7zr.SevenZipFile(archive, "w") as z:
            z.writeall(cdir, "captures-2026-12-02")
        header = lar.read_header(archive, "2026-12-02")
        check("header/the day's members are listed", len(header) == 6,
              "%d members" % len(header))
        outdir = os.path.join(tmp, "out")
        with py7zr.SevenZipFile(archive, "r") as z:
            z.extractall(path=outdir)
        stream = io.BytesIO()
        for stored, _name, size in header:
            with open(os.path.join(outdir, stored.replace("/", os.sep)), "rb") as fh:
                data = fh.read()
            check("header/size matches the member", len(data) == size,
                  "%s: %d != %d" % (stored, len(data), size))
            stream.write(data)
        stream.seek(0)

        report = lar.read_stream(header, stream, None)
        check("equivalence/the archive table == the loose table",
              table(report) == table(loose),
              "%s != %s" % (table(report), table(loose)))
        check("equivalence/unpaired matches",
              report["unpaired"] == loose["unpaired"],
              "%s != %s" % (report["unpaired"], loose["unpaired"]))

        # The same corpus, restricted to one lane.
        stream.seek(0)
        report_lane = lar.read_stream(header, stream, "nb-coder")
        loose_lane = ldr.build_report(cdir, cutoff, "nb-coder")
        check("equivalence/with a lane filter",
              table(report_lane) == table(loose_lane),
              "%s != %s" % (table(report_lane), table(loose_lane)))

        # A desynchronised stream ABORTS: no number is rendered.
        broken = list(header)
        stored, name, size = broken[0]
        broken[0] = (stored, name.replace("2026-12-02", "2026-12-09"), size)
        stream.seek(0)
        try:
            lar.read_stream(broken, stream, None)
            check("desync/a shifted member aborts the read", False,
                  "no exception raised")
        except RuntimeError as exc:
            check("desync/a shifted member aborts the read",
                  "desynchronised" in str(exc), str(exc)[:120])
        except Exception as exc:                      # pragma: no cover
            check("desync/a shifted member aborts the read", False,
                  "%s: %s" % (type(exc).__name__, exc))
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


# --------------------------------------------------- 5. the real 7z pipeline


def test_sevenz_pipeline():
    exe = lar.find_7z()
    if not exe:
        print("skip  sevenz/pipeline -- no 7z binary on this seat")
        return
    tmp = tempfile.mkdtemp(prefix="lane-archive-7z-")
    try:
        cdir = os.path.join(tmp, "corpus")
        build_corpus(cdir)
        import py7zr
        archive = os.path.join(tmp, "captures-2026-12-02.7z")
        with py7zr.SevenZipFile(archive, "w") as z:
            z.writeall(cdir, "captures-2026-12-02")
        cutoff = datetime(2026, 12, 1, tzinfo=timezone.utc)
        loose = ldr.build_report(cdir, cutoff, None)
        report = lar.read_archive(archive, "2026-12-02", None, exe)
        check("sevenz/pipeline == the loose table", table(report) == table(loose),
              "%s != %s" % (table(report), table(loose)))
        check("sevenz/pipeline counts the members", report["members"] == 6,
              str(report["members"]))
    except Exception as exc:                          # pragma: no cover
        check("sevenz/pipeline == the loose table", False,
              "%s: %s" % (type(exc).__name__, exc))
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


if __name__ == "__main__":
    test_windows()
    test_envelope()
    test_identity()
    test_equivalence()
    test_sevenz_pipeline()
    if FAILS:
        print("FAILED: %d -> %s" % (len(FAILS), FAILS))
        sys.exit(1)
    print("all pins green")
