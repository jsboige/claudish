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
     is on the seat (skipped, not failed, when it is not);
  6. the exit codes of `main()`: 0 (sound archive), 2 (absent archive, absent
     7z binary, absent `py7zr`, UNREADABLE archive), 3 (desynchronised stream).

The three unreadable families are pinned off a MADE raise (the open is
monkeypatched to raise each of them), not off a broken file: which family
py7zr raises for a given broken file moved with its version (the same 6-byte
cut answers `struct.error` on 1.1.3 and `Bad7zFile` on 1.1.4), and CI
installs py7zr unpinned. A real broken file pins the BAND (exit 2, one line,
no traceback); the family is pinned by the made raise.

The fixture is built so that the equivalence pin is NOT vacuous:
  * the responses are stamped 2 s AFTER their requests — `pick_request` keeps
    a candidate only when `request.ts <= response.ts`, and the request's ts
    carries its `-direct` suffix (`"...-000Z-direct" > "...-000Z"`), so a
    same-instant pair leaves EVERY response unpaired and both tables empty
    (the defect the review of `eb01b640` measured);
  * TWO lanes are paired, so a lane filter that runs, is inverted, or is
    inert changes the table;
  * one request carries NO lane and is paired: it must land in no lane at
    all, never in a default one;
  * `cache_creation_input_tokens` is NOT zero, so dropping it from the token
    sum changes the number;
  * the archive holds a SECOND day, so a day filter that is ignored shows up;
  * the durations are asserted, not only the counts.

Run: python scripts/tests/test_lane_archive_report.py

The pins are `check()` calls that RAISE (#1471 form). Both legs judge them:
the own runner reports `FAILED: n -> [...]` and exits 1, and under pytest a
red pin fails its `test_*` function instead of leaving a green leg over a
broken pin (review of #1473). A red is booked ONCE, under its own name: the
fixture guard (`_fixture`) lets a red pin through and books only an exception
of the fixture itself.
"""

import contextlib
import importlib.util
import io
import json
import lzma
import os
import shutil
import struct
import subprocess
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
    """RAISES on failure (#1471 form, asked by the review of #1473): pytest
    collects `test_*` functions and never runs `__main__`, so a check that
    only appends to FAILS leaves the leg green whatever the code does."""
    if cond:
        print("ok   %s" % name)
    else:
        print("FAIL %s%s" % (name, (" -- " + detail) if detail else ""))
        FAILS.append(name)
        raise AssertionError(("%s -- %s" % (name, detail)) if detail else name)


@contextlib.contextmanager
def _fixture(label):
    """The guard around a test's fixture. An exception of the FIXTURE (a
    directory that does not build, a library that does not import) is booked
    under `label`. A red pin is not: `check()` raises `AssertionError` since
    #1471, and catching it here booked a real red a second time, under the
    fixture's name (review of #1473)."""
    try:
        yield
    except AssertionError:
        raise
    except Exception as exc:                          # pragma: no cover
        check(label, False, "%s: %s" % (type(exc).__name__, exc))


def test_a_red_pin_keeps_its_own_name():
    """The fixture guard books a red pin ONCE, under its own name. The red is
    MADE here on a pin of this file's own making, printed nowhere, and taken
    out of `FAILS` right after the measure: the own runner does not book it."""
    before = len(FAILS)
    raised = None
    with contextlib.redirect_stdout(io.StringIO()):
        try:
            with _fixture("child/the fixture builds"):
                check("child/a red made for the measure", False, "made")
        except AssertionError as exc:
            raised = exc
    booked = list(FAILS[before:])
    del FAILS[before:]
    check("guard/a red pin is booked once, under its own name",
          raised is not None
          and str(raised) == "child/a red made for the measure -- made"
          and booked == ["child/a red made for the measure"],
          "raised=%r booked=%r" % (raised, booked))


# ------------------------------------------------------------- the fixtures

PID = 42
REQN = 7
TS = "2026-12-02T10-00-00-000Z"          # the REQUEST sample
TS_RESP = "2026-12-02T10-00-02-000Z"      # the RESPONSE sample: 2 s later
OTHER_DAY = "2026-12-09T10-00-00-000Z"
OTHER_DAY_RESP = "2026-12-09T10-00-02-000Z"   # 2 s later, like the corpus
LANE_A = "nb-coder"
LANE_B = "nb-other"
SERVED_A = "MiniMax-M3.1-Flash"
SERVED_B = "deepseek-chat"


def req_text(lane=LANE_A, ts=TS, pid=PID, model="nb-minimax"):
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


def resp_text(served=SERVED_A, reqn=REQN, pid=PID,
              inp=100, out=25, cr=10, cc=3):
    """A response capture: the header, then the SSE usage blocks.

    `cc` (cache creation) is NOT zero on purpose: the prompt tokens are
    `in + cache_read + cache_creation`, so a reader that drops the cache
    creation from the sum changes the number."""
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
    """The synthetic corpus: 4 requests, 4 responses.

    * req 7  / lane nb-coder  -> resp 7  (paired, counted)
    * req 8  / lane ''         -> resp 8  (paired, NO lane: not attributed)
    * req 9  / lane nb-coder  -> no response (the request is not counted:
                                the loose instrument counts RESPONSES)
    * req 10 / lane nb-other  -> resp 10 (paired, a SECOND lane)
    * resp 99                  -> no request (unpaired)

    The responses are stamped 2 s after the requests: `pick_request` keeps a
    candidate only when `request.ts <= response.ts`, and the request's ts
    carries its `-direct` suffix — the same instant would leave every
    response unpaired and both tables empty."""
    os.makedirs(root, exist_ok=True)
    files = {
        "req-%d-%d-%s-direct.json" % (PID, 7, TS): req_text(),
        "req-%d-%d-%s-direct.json" % (PID, 8, TS): req_text(lane=""),
        "req-%d-%d-%s-direct.json" % (PID, 9, TS): req_text(),
        "req-%d-%d-%s-direct.json" % (PID, 10, TS): req_text(lane=LANE_B),
        "resp-%d-r1-%s-%s.sse" % (PID, TS_RESP, SERVED_A): resp_text(),
        "resp-%d-r2-%s-%s.sse" % (PID, TS_RESP, SERVED_A): resp_text(reqn=8),
        "resp-%d-r3-%s-%s.sse" % (PID, TS_RESP, SERVED_A): resp_text(reqn=99),
        "resp-%d-r4-%s-%s.sse" % (PID, TS_RESP, SERVED_B): resp_text(
            served=SERVED_B, reqn=10),
    }
    for name, text in files.items():
        with open(os.path.join(root, name), "w", encoding="utf-8", newline="\n") as fh:
            fh.write(text)
    return files


def build_other_day(root):
    """A SECOND day, in the ARCHIVE only (never in the loose corpus).

    The loose instrument filters on a CUTOFF, not on a day; putting this day
    in the loose directory would change its table too. Here it is only ever
    read through the day filter of the archive reader — a day filter that is
    ignored adds this pair to the table.

    The pair is COHERENT, the way a real capture is: the request's envelope
    carries day 2 as well as its name (an envelope of day 1 under a day-2
    name is what `identity_problems` refuses — a desynchronised stream, exit
    3, not a second day), and the response is stamped 2 s after the request
    (`pick_request` keeps a request only when its ts, `-direct` suffix
    included, sorts before the response's)."""
    os.makedirs(root, exist_ok=True)
    files = {
        "req-%d-%d-%s-direct.json" % (PID, 11, OTHER_DAY): req_text(
            lane=LANE_B, ts=OTHER_DAY),
        "resp-%d-r1-%s-%s.sse" % (PID, OTHER_DAY_RESP, SERVED_B): resp_text(
            served=SERVED_B, reqn=11),
    }
    for name, text in files.items():
        with open(os.path.join(root, name), "w", encoding="utf-8", newline="\n") as fh:
            fh.write(text)
    return files


def build_archive(path, cdir, other=None):
    """The archive of the corpus (+ the other day when given)."""
    import py7zr
    with py7zr.SevenZipFile(path, "w") as z:
        z.writeall(cdir, "captures-2026-12-02")
        if other:
            z.writeall(other, "captures-2026-12-09")
    return path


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
    check("envelope/lane read from the envelope", rec["hlane"] == LANE_A,
          rec["hlane"])
    check("envelope/model read from the head", rec["model"] == "nb-minimax",
          rec["model"])
    check("envelope/ts keeps the source suffix",
          rec["ts"] == TS + "-direct", rec["ts"])
    check("envelope/pid from the name", rec["pid"] == PID, str(rec["pid"]))

    resp = lar.parse_response(
        "resp-%d-r1-%s-%s.sse" % (PID, TS_RESP, SERVED_A), resp_text())
    check("response/served model from the header",
          resp["served"] == SERVED_A, resp["served"])
    check("response/request number from the header", resp["reqn"] == REQN,
          str(resp["reqn"]))
    check("response/tokens: prompt = in + cache read + cache creation",
          (resp["inp"], resp["out"]) == (113, 25),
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
        "resp-%d-r1-%s-%s.sse" % (PID, TS_RESP, SERVED_A), resp_text(pid=99))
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
        other = os.path.join(tmp, "other")
        build_corpus(cdir)
        build_other_day(other)
        cutoff = datetime(2026, 12, 1, tzinfo=timezone.utc)

        loose = ldr.build_report(cdir, cutoff, None)

        # The archive holds the SAME captures, plus a second day; the stream
        # is the members concatenated in the archive order — what `7z e -so`
        # emits.
        archive = build_archive(os.path.join(tmp, "captures-2026-12-02.7z"),
                                cdir, other)
        header = lar.read_header(archive, "2026-12-02")
        check("header/the day's members are listed", len(header) == 8,
              "%d members" % len(header))
        outdir = os.path.join(tmp, "out")
        import py7zr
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

        # NOT vacuous: the tables carry something to disagree about.
        check("equivalence/the loose table is not empty", bool(table(loose)),
              str(table(loose)))
        check("equivalence/the archive table is not empty", bool(table(report)),
              str(table(report)))
        check("equivalence/the archive table == the loose table",
              table(report) == table(loose),
              "%s != %s" % (table(report), table(loose)))
        check("equivalence/unpaired matches",
              report["unpaired"] == loose["unpaired"],
              "%s != %s" % (report["unpaired"], loose["unpaired"]))
        check("equivalence/only the response without a request is unpaired",
              report["unpaired"] == 1, str(report["unpaired"]))

        # The lane-less request is in NO lane — never in a default one.
        check("equivalence/a lane-less request lands in no lane",
              "" not in table(report) and "default" not in table(report),
              str(sorted(table(report))))

        # The durations are computed, not only the counts.
        check("equivalence/the durations are computed",
              report["lanes"][LANE_A]["durations_s"] == [2.0],
              str(report["lanes"][LANE_A]["durations_s"]))
        check("equivalence/the durations match the loose table",
              report["lanes"][LANE_A]["durations_s"]
              == loose["lanes"][LANE_A]["durations_s"],
              "%s != %s" % (report["lanes"][LANE_A]["durations_s"],
                            loose["lanes"][LANE_A]["durations_s"]))

        # The same corpus, restricted to one lane — and a SECOND lane is
        # there, so a filter that runs, is inverted or is inert shows up.
        stream.seek(0)
        report_lane = lar.read_stream(header, stream, LANE_A)
        loose_lane = ldr.build_report(cdir, cutoff, LANE_A)
        check("equivalence/with a lane filter",
              table(report_lane) == table(loose_lane),
              "%s != %s" % (table(report_lane), table(loose_lane)))
        check("equivalence/the lane filter keeps the requested lane only",
              set(table(report_lane)) == {LANE_A},
              str(sorted(table(report_lane))))

        # The day filter is what excludes the SECOND day: read the same
        # archive without a day, and the other-day pair is in the table.
        header_all = lar.read_header(archive, None)
        check("day/the whole archive lists the second day", len(header_all) == 10,
              "%d members" % len(header_all))
        stream_all = io.BytesIO()
        for stored, _name, _size in header_all:
            with open(os.path.join(outdir, stored.replace("/", os.sep)), "rb") as fh:
                stream_all.write(fh.read())
        stream_all.seek(0)
        report_all = lar.read_stream(header_all, stream_all, None)
        one = table(report)[LANE_B][SERVED_B]
        check("day/a read with the day leaves the second day out",
              one[0] == 1, str(one))
        check("day/a read without a day adds the second day's pair",
              table(report_all)[LANE_B][SERVED_B] == (2 * one[0], 2 * one[1], 2 * one[2]),
              "%s for one day, %s for the whole archive"
              % (one, table(report_all)[LANE_B][SERVED_B]))
        check("day/the other day's pair is coherent (no identity problem)",
              report_all["unpaired"] == report["unpaired"],
              "%s != %s" % (report_all["unpaired"], report["unpaired"]))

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
        except AssertionError:                         # a red pin: already booked
            raise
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
        with _fixture("sevenz/pipeline == the loose table"):
            cdir = os.path.join(tmp, "corpus")
            other = os.path.join(tmp, "other")
            build_corpus(cdir)
            build_other_day(other)
            archive = build_archive(os.path.join(tmp, "captures-2026-12-02.7z"),
                                    cdir, other)
            cutoff = datetime(2026, 12, 1, tzinfo=timezone.utc)
            loose = ldr.build_report(cdir, cutoff, None)
            report = lar.read_archive(archive, "2026-12-02", None, exe)
            check("sevenz/pipeline == the loose table", table(report) == table(loose),
                  "%s != %s" % (table(report), table(loose)))
            check("sevenz/pipeline counts the members", report["members"] == 8,
                  str(report["members"]))
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


# ------------------------------------------------------- 6. the exits of main


def _run_main(argv):
    """`main(argv)` with its output captured: the exit code is the pin, the
    rendering is not.

    An exception that ESCAPES `main()` is what the CLI shows as a traceback,
    so it is recorded as `code=None` with one stderr line naming it, and it
    is never re-raised. A raise here would abort the whole function and the
    runner would book the death under the name of whichever check came first
    (review of `9e327870c`: the LZMAError mutant died as "exit/0 on a sound
    archive"). A red line names its own cause."""
    out = io.StringIO()
    err = io.StringIO()
    with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
        try:
            code = lar.main(argv)
        except Exception as exc:
            code = None
            # Module-qualified: `struct.error` is named "error" by its class,
            # which reads as a typo on a red line.
            print("Traceback (most recent call last): %s.%s: %s"
                  % (type(exc).__module__, type(exc).__name__, exc),
                  file=sys.stderr)
    return code, out.getvalue(), err.getvalue()


@contextlib.contextmanager
def _open_raises(exc_type, message):
    """`py7zr.SevenZipFile` raises `exc_type(message)` at the open, restored
    on exit. The module is the one `read_header` imports, so the patched
    attribute is the one it calls."""
    import py7zr
    saved = py7zr.SevenZipFile

    def boom(_archive, **_kwargs):
        raise exc_type(message)

    py7zr.SevenZipFile = boom
    try:
        yield
    finally:
        py7zr.SevenZipFile = saved


def test_main_exits():
    import py7zr
    tmp = tempfile.mkdtemp(prefix="lane-archive-exit-")
    try:
        with _fixture("exit/the fixture builds and the files are written"):
            cdir = os.path.join(tmp, "corpus")
            build_corpus(cdir)
            good = build_archive(os.path.join(tmp, "captures-2026-12-02.7z"), cdir)

            code, _out, _err = _run_main(["--archive", good, "--json"])
            check("exit/0 on a sound archive", code == 0, "code=%s" % code)

            code, _out, err = _run_main(["--archive", os.path.join(tmp, "absent.7z")])
            check("exit/2 on an absent archive", code == 2, "code=%s" % code)
            check("exit/2 on an absent archive says it in one line",
                  err.count("\n") == 1, repr(err))

            # An explicit 7z path that does not exist is a MISSING BINARY, not a
            # broken archive: exit 2, never the desynchronised band (3).
            code, _out, err = _run_main(["--archive", good, "--sevenz",
                                         os.path.join(tmp, "absent.exe")])
            check("exit/2 on an absent 7z binary", code == 2, "code=%s" % code)
            check("exit/2 on an absent 7z binary says it in one line",
                  err.count("\n") == 1, repr(err))

            # `py7zr` absent: the instrument cannot run — exit 2 as well.
            saved = sys.modules.get("py7zr", None)
            sys.modules["py7zr"] = None
            try:
                code, _out, err = _run_main(["--archive", good])
            finally:
                if saved is None:
                    sys.modules.pop("py7zr", None)
                else:
                    sys.modules["py7zr"] = saved
            check("exit/2 when py7zr is absent", code == 2, "code=%s" % code)
            check("exit/2 when py7zr is absent says it in one line",
                  err.count("\n") == 1, repr(err))

            # The ORDER of the except clauses. `InstrumentMissing` is documented
            # as "not a RuntimeError" (exit 2, never the desynchronised band 3);
            # what makes that true is that main() catches it FIRST. Derive the
            # class from RuntimeError and the band must not move: swap the two
            # clauses in main() and this reads 3.
            base = lar.InstrumentMissing

            class InstrumentAsRuntimeError(base, RuntimeError):
                pass

            lar.InstrumentMissing = InstrumentAsRuntimeError
            saved = sys.modules.get("py7zr", None)
            sys.modules["py7zr"] = None
            try:
                code, _out, err = _run_main(["--archive", good])
            finally:
                if saved is None:
                    sys.modules.pop("py7zr", None)
                else:
                    sys.modules["py7zr"] = saved
                lar.InstrumentMissing = base
            check("exit/2 for a missing instrument, even as a RuntimeError",
                  code == 2, "code=%s" % code)

            # An archive that is NOT a 7z file. py7zr answers Bad7zFile, which
            # derives from Exception - neither OSError nor ValueError: unwrapped,
            # the reader died with a TRACEBACK and exit 1. The realistic case is a
            # replica cut mid-copy (21/09), pinned right below with a truncation.
            junk = os.path.join(tmp, "junk.7z")
            with open(junk, "wb") as fh:
                fh.write(bytes((i * 37 + 11) % 256 for i in range(4096)))
            code, _out, err = _run_main(["--archive", junk])
            check("exit/2 on a file that is not a 7z archive", code == 2,
                  "code=%s" % code)
            check("exit/2 on an unreadable archive says it in one line",
                  err.count("\n") == 1, repr(err))
            check("exit/2 on an unreadable archive prints no traceback",
                  "Traceback" not in err, repr(err))
            check("exit/2 on an unreadable archive names the cause",
                  "Bad7zFile" in err and "not a 7z file" in err
                  and "Traceback" not in err, repr(err))

            # A copy cut mid-way: the sound archive, truncated.
            with open(good, "rb") as fh:
                sound = fh.read()
            # A copy cut INSIDE the signature block: py7zr reads the 6-byte
            # signature and then wants 4 more bytes. It is the case the re-review
            # reproduced on a real archive ("next header size 23 exceeds the
            # archive size"). WHICH family answers the cut is py7zr's business,
            # and it moved: `struct.error` ("unpack requires a buffer of 4 bytes")
            # on 1.1.3, `Bad7zFile` ("truncated archive: expected 4 bytes for a
            # uint32") on 1.1.4, for the same 6 bytes. CI installs py7zr unpinned,
            # so a real file pins the BAND here and nothing more; each family is
            # pinned below, off a made raise.
            cut = os.path.join(tmp, "cut-signature.7z")
            with open(cut, "wb") as fh:
                fh.write(sound[:6])
            code, _out, err = _run_main(["--archive", cut])
            check("exit/2 on a cut inside the signature block", code == 2,
                  "code=%s" % code)
            check("exit/2 on a cut inside the signature block prints no traceback",
                  err.count("\n") == 1 and "Traceback" not in err, repr(err))
            check("exit/2 on a cut inside the signature block names a known family",
                  ("Bad7zFile" in err or "struct.error" in err)
                  and "Traceback" not in err, repr(err))
            seen = ("struct.error" if "struct.error" in err
                    else "Bad7zFile" if "Bad7zFile" in err else "?")
            print("info  the signature-block cut raised %s (py7zr %s)"
                  % (seen, py7zr.__version__))

            # Each family of the caught tuple, pinned WITHOUT py7zr: the open is
            # MADE to raise, so the pin holds on every version. A family read off
            # a real broken file is proven only on the version that raises it —
            # on 1.1.4 nothing reaches `struct.error` through the cut above.
            for family, raised in (
                    ("ArchiveError",
                     (py7zr.exceptions.ArchiveError, "not a 7z file")),
                    ("struct.error",
                     (struct.error, "unpack requires a buffer of 4 bytes")),
                    ("LZMAError",
                     (lzma.LZMAError, "Corrupt input data"))):
                label = "exit/2 when the open raises %s" % family
                with _open_raises(*raised):
                    code, _out, err = _run_main(["--archive", good])
                check(label, code == 2, "code=%s" % code)
                check(label + " and says it in one line",
                      err.count("\n") == 1 and "Traceback" not in err, repr(err))
                # Named by the INSTRUMENT: the line `_run_main` records for an
                # escaped exception carries the same name, so `family in err`
                # alone is satisfied by a traceback.
                check(label + " and names that family itself",
                      family in err and "Traceback" not in err, repr(err))
            for share in (0.25, 0.5):
                cut = os.path.join(tmp, "cut-%s.7z" % share)
                with open(cut, "wb") as fh:
                    fh.write(sound[:int(len(sound) * share)])
                code, _out, err = _run_main(["--archive", cut])
                check("exit/2 on a truncated archive (%s of the file)" % share,
                      code == 2, "code=%s" % code)
                check("exit/2 on a truncated archive (%s) prints no traceback" % share,
                      err.count("\n") == 1 and "Traceback" not in err, repr(err))

            # The third family: a byte-flipped payload. py7zr writes the header
            # LZMA-COMPRESSED at the end of the file, so corrupting the bytes that
            # end 32 B before the end makes the OPEN raise `lzma.LZMAError`
            # ("Corrupt input data") - not `Bad7zFile`, not `struct.error`. The
            # offset is taken FROM THE END on purpose: the archive is not
            # byte-identical from one build to the next (794-803 B measured over
            # four builds of this corpus), and an offset from the start would
            # drift out of the header.
            flip = bytearray(sound)
            for i in range(len(flip) - 40, len(flip) - 32):
                flip[i] ^= 0xFF
            flipped = os.path.join(tmp, "flipped.7z")
            with open(flipped, "wb") as fh:
                fh.write(bytes(flip))
            code, _out, err = _run_main(["--archive", flipped])
            check("exit/2 on a byte-flipped encoded header", code == 2,
                  "code=%s" % code)
            check("exit/2 on a byte-flipped encoded header prints no traceback",
                  err.count("\n") == 1 and "Traceback" not in err, repr(err))
            check("exit/2 on a byte-flipped encoded header names the family",
                  "LZMAError" in err and "Traceback" not in err, repr(err))

            # A member whose CONTENT contradicts its NAME: the stream is
            # desynchronised — exit 3, and no table.
            bad_dir = os.path.join(tmp, "bad")
            os.makedirs(bad_dir, exist_ok=True)
            with open(os.path.join(bad_dir, "req-%d-%d-%s-direct.json"
                                   % (PID, 7, TS)), "w",
                      encoding="utf-8", newline="\n") as fh:
                fh.write(req_text(ts=OTHER_DAY))
            bad = build_archive(os.path.join(tmp, "captures-2026-12-02.7z"), bad_dir)
            code, out, err = _run_main(["--archive", bad])
            check("exit/3 on a desynchronised stream", code == 3, "code=%s" % code)
            check("exit/3 renders no table", "nb-coder" not in out, out[:120])
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


# ------------------------------------- 7. the child: exit code and stderr drain


def _fake_sevenz(tmp, stream_path, tag, code=0, flood=0, flood_first=False,
                 hang=0):
    """A stand-in for the `7z` binary: `find_7z` accepts any EXISTING path, so
    a launcher is enough. The payload writes `flood` bytes to stderr (before
    or after the stream) and exits `code` — the two facts the real child
    carries and that used to be ignored or read too late. `hang` > 0 closes
    stdout after the stream and then SLEEPS, the shape a bounded wait must
    kill rather than follow."""
    payload = os.path.join(tmp, "fake7z_%s.py" % tag)
    with open(payload, "w", encoding="utf-8", newline="\n") as fh:
        fh.write(
            "import sys\n"
            "flood = b'7z: warning, a member could not be extracted\\n' * %d\n"
            "if %r:\n"
            "    sys.stderr.buffer.write(flood)\n"
            "    sys.stderr.buffer.flush()\n"
            "sys.stdout.buffer.write(open(%r, 'rb').read())\n"
            "sys.stdout.buffer.flush()\n"
            "if %r:\n"
            "    sys.stdout.buffer.close()\n"
            "    import time\n"
            "    time.sleep(%r)\n"
            "if not %r:\n"
            "    sys.stderr.buffer.write(flood)\n"
            "    sys.stderr.buffer.flush()\n"
            "sys.exit(%d)\n"
            % (max(1, flood // 50), bool(flood_first), stream_path,
               bool(hang), float(hang), bool(flood_first), code))
    if os.name == "nt":
        shim = os.path.join(tmp, "fake7z_%s.bat" % tag)
        with open(shim, "w", newline="\r\n") as fh:
            fh.write('@echo off\n"%s" "%s" %%*\n' % (sys.executable, payload))
    else:
        shim = os.path.join(tmp, "fake7z_%s.sh" % tag)
        with open(shim, "w", newline="\n") as fh:
            fh.write('#!/bin/sh\nexec "%s" "%s" "$@"\n'
                     % (sys.executable, payload))
        os.chmod(shim, 0o755)
    return shim


def test_the_child_is_reaped():
    """The `7z` child's TWO properties the streaming reader depends on.

    1. Its EXIT CODE is a verdict: a child that exits non-zero after emitting
       a stream the reader found consistent still did not yield every member
       the header listed (7-Zip 1 = warning "a member not processed"). That
       table is not the day's: exit 2's band (unreadable), one line, no
       traceback — never a rendered number.
    2. Its STDERR is drained WHILE the stream is read. `7z` talks on stderr
       as it goes; once that pipe's buffer is full the child blocks on its
       next write, its stdout stops, and a reader that only reads stderr
       after `read_stream()` returns waits on a stream that never resumes
       (deadlock). The flood pin writes the noise BEFORE the stream, so a
       late reader cannot finish at all — it is bounded by a timeout, never
       left to hang CI.
    """
    import py7zr
    tmp = tempfile.mkdtemp(prefix="lane-archive-child-")
    try:
        with _fixture("child/the fixture builds"):
            cdir = os.path.join(tmp, "corpus")
            build_corpus(cdir)
            archive = build_archive(os.path.join(tmp, "captures-2026-12-02.7z"), cdir)
            header = lar.read_header(archive, "2026-12-02")
            outdir = os.path.join(tmp, "out")
            with py7zr.SevenZipFile(archive, "r") as z:
                z.extractall(path=outdir)
            stream_path = os.path.join(tmp, "stream.bin")
            size_sum = 0
            with open(stream_path, "wb") as fh:
                for stored, _name, size in header:
                    with open(os.path.join(outdir, stored.replace("/", os.sep)),
                              "rb") as member:
                        fh.write(member.read())
                    size_sum += size
            check("child/the stand-in stream is the day's members",
                  size_sum > 0 and size_sum == os.path.getsize(stream_path),
                  "%d != %d" % (size_sum, os.path.getsize(stream_path)))

            # 1. A non-zero exit with a consistent stream: exit 2, one line.
            failing = _fake_sevenz(tmp, stream_path, "exit1", code=1)
            code, out, err = _run_main(["--archive", archive, "--sevenz", failing])
            check("child/a non-zero 7z exit is refused (exit 2)", code == 2,
                  "code=%s err=%r" % (code, err))
            check("child/a non-zero 7z exit says it in one line",
                  err.count("\n") == 1 and "Traceback" not in err, repr(err))
            check("child/a non-zero 7z exit names the exit code",
                  "7z exited 1" in err, repr(err))
            check("child/a non-zero 7z exit renders no table",
                  LANE_A not in out, out[:200])

            # 2. A chatty child: >64 KiB of stderr BEFORE the stream. Read late,
            #    this deadlocks; drained concurrently, the run completes.
            flooder = _fake_sevenz(tmp, stream_path, "flood", code=0,
                                   flood=256 * 1024, flood_first=True)
            try:
                p = subprocess.run(
                    [sys.executable,
                     os.path.join(_HERE, "..", "lane-archive-report.py"),
                     "--archive", archive, "--sevenz", flooder],
                    capture_output=True, text=True, encoding="utf-8",
                    errors="replace", timeout=120,
                    env={**os.environ, "PYTHONIOENCODING": "utf-8"})
                rc, out, err = p.returncode, p.stdout or "", p.stderr or ""
                timed_out = False
            except subprocess.TimeoutExpired as exc:
                rc, out, err, timed_out = None, "", str(exc), True
            check("child/a 256 KiB stderr flood before the stream does not deadlock",
                  not timed_out, "timed out (the stderr pipe was read too late)")
            check("child/a flooded child still renders the day (exit 0)",
                  rc == 0 and "Traceback" not in out + err,
                  "rc=%s out=%r err=%r" % (rc, out[:200], err[:200]))
            check("child/the flood does not swallow the table",
                  LANE_A in out or "nb-coder" in out, out[:200])

            # 3. A child that emits its stream then NEVER exits: the wait is
            #    BOUNDED (review of #1473). The bound is a module constant, so the
            #    pin spends 0.4 s instead of the real 30 s — and the lingerer
            #    exits by itself 2 s later, so even the unbounded form finishes
            #    (red on the message pin) instead of hanging the suite.
            lingerer = _fake_sevenz(tmp, stream_path, "hang", code=0, hang=2)
            saved = lar.EXIT_TIMEOUT_S
            lar.EXIT_TIMEOUT_S = 0.4
            try:
                try:
                    lar.read_archive(archive, "2026-12-02", sevenz=lingerer)
                    verdict = None
                except ValueError as exc:
                    verdict = str(exc)
            finally:
                lar.EXIT_TIMEOUT_S = saved
            check("child/a child that never exits is killed at the bound",
                  verdict is not None, "read_archive returned a report")
            check("child/the bound says so in one line",
                  verdict is not None and "\n" not in verdict
                  and "did not exit within 0.4 s" in verdict, repr(verdict))

            # 4. A reader that fails MID-stream keeps its own cause (review of
            #    #1473). Its exception closes stdout early; the child then
            #    dies on the broken pipe or exits non-zero, and its verdict
            #    used to replace the real cause. The reader is MADE to fail
            #    after a few bytes of a stream the stand-in delivers in full.
            class ReaderGaveUp(Exception):
                pass

            def quitting_reader(_header, stream, _lane_filter=None):
                stream.read(16)
                raise ReaderGaveUp("made: the reader failed mid-stream")

            real_read_stream = lar.read_stream
            lar.read_stream = quitting_reader
            try:
                caught = None
                try:
                    lar.read_archive(archive, "2026-12-02", sevenz=failing)
                except Exception as exc:
                    caught = exc
                check("child/a reader that failed mid-stream keeps its cause",
                      isinstance(caught, ReaderGaveUp),
                      "read_archive raised %s: %s" % (type(caught).__name__, caught))
                lar.EXIT_TIMEOUT_S = 0.4
                try:
                    caught = None
                    try:
                        lar.read_archive(archive, "2026-12-02", sevenz=lingerer)
                    except Exception as exc:
                        caught = exc
                    check("child/a failed reader is not answered by the bound's verdict",
                          isinstance(caught, ReaderGaveUp),
                          "read_archive raised %s: %s" % (type(caught).__name__, caught))
                finally:
                    lar.EXIT_TIMEOUT_S = saved
            finally:
                lar.read_stream = real_read_stream
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


if __name__ == "__main__":
    test_windows()
    test_envelope()
    test_identity()
    test_equivalence()
    test_sevenz_pipeline()
    test_main_exits()
    test_the_child_is_reaped()
    test_a_red_pin_keeps_its_own_name()
    if FAILS:
        print("FAILED: %d -> %s" % (len(FAILS), FAILS))
        sys.exit(1)
    print("all pins green")
