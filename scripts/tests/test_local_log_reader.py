#!/usr/bin/env python3
"""Pins for scripts/local-log-reader.py (#1231).

`docker logs` on a `local`-driver container stops at the first run of zero bytes
in the driver file: exit 0, no warning, everything after the hole invisible
(measured on po-2027, 2026-11-27: 10 633 lines of a 21 461 496-byte / 174 366
record file, ending at the first hole of 2026-11-10T00:12:07Z).

The pin that matters is the one a mutant breaks: a reader that stops at the
first hole yields ZERO lines after it. `test_past_the_hole_is_mandatory` fails
on exactly that mutant, and `test_a_false_resync_candidate_is_swallowed` pins the
two-consecutive-records rule that keeps a decoy header inside a payload from
restarting the read.

The second pin a review found missing: a resync candidate may have ANY length up
to MAX_RECORD. A mutant that accepts only headers reading `00 00 00 xx` with
xx < 0x80 swallows every frame of 128 bytes and more after a hole (review
7231074433) -- section 5b turns 8 checks red under it, the 100-byte row staying
green as the control.

The third: the exit-code contract, THROUGH main() (review 7239078741). The
docstring reserves rc 1 for "the corpus could not be read" and promises rc 2
for a bad argument; the naive-datetime refusal and the float/int conversions
left main as a bare ValueError, so a caller branching on the code read a
refused argument as an unreadable corpus. Section 11 pins `parse_iso`; the CLI
path was the untested half. Section 12 pins it in-process (`main(argv)`) and
through the interpreter, with a mutant that neutralises the `except` turning
the rc-2 checks red while the two controls stay green.

Run: python scripts/tests/test_local_log_reader.py
"""

import contextlib
import importlib.util
import io
import json
import os
import struct
import subprocess
import sys
import tempfile
from datetime import datetime, timezone

_HERE = os.path.dirname(os.path.abspath(__file__))
_SCRIPT = os.path.join(_HERE, "..", "local-log-reader.py")


def _load():
    spec = importlib.util.spec_from_file_location("local_log_reader", _SCRIPT)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


reader = _load()

FAILS = []
CHECKS = [0]


def check(name, cond, detail=""):
    CHECKS[0] += 1
    if cond:
        print("ok   %s" % name)
    else:
        print("FAIL %s %s" % (name, detail))
        FAILS.append(name)


def ts(*args):
    return int(datetime(*args, tzinfo=timezone.utc).timestamp() * 1e9)


T0 = ts(2026, 11, 27, 0, 0, 0)
MIN = 60 * 10 ** 9


def _varint(v):
    out = bytearray()
    while True:
        b = v & 0x7F
        v >>= 7
        if v:
            out.append(b | 0x80)
        else:
            out.append(b)
            return bytes(out)


def rec(source=b"stdout", ts_ns=T0, line=b"x", with_line=True, partial=False):
    """One driver record: [u32 len][protobuf: 1 source, 2 time_nano, 3 line, 4 flags][u32 len].

    The line length is a VARINT, so a line of 128 bytes and more makes a frame
    past 128 bytes -- the shape real claudish lines have (a [ttft] line is well
    past 100 characters). The first version capped fixture lines below 128
    bytes, so no pin could see a resync that rejects long frames.
    """
    entry = bytearray()
    entry += b"\x0a" + bytes([len(source)]) + source
    entry += b"\x10" + _varint(ts_ns)
    if with_line:
        entry += b"\x1a" + _varint(len(line)) + line
    if partial:
        entry += b"\x20\x01"   # field 4, varint 1: "the line continues"
    frame = bytes(entry)
    return struct.pack(">I", len(frame)) + frame + struct.pack(">I", len(frame))


def fixture_long_frames(line_len):
    """Two LONG frames, 75 zero bytes, six LONG frames: all with `line_len`-byte lines."""
    long_line = b"L" * line_len
    return b"".join(
        [rec(line=long_line, ts_ns=T0 + i * MIN) for i in range(2)]
        + [b"\x00" * 75]
        + [rec(line=long_line, ts_ns=T0 + (i + 2) * MIN) for i in range(6)])


def fixture_with_hole():
    """A, B, [75 zero bytes], C, D, empty-line E, partial F+G, H."""
    empty = rec(ts_ns=T0 + 4 * MIN, with_line=False)
    return b"".join([
        rec(line=b"before-hole-1", ts_ns=T0),
        rec(source=b"stderr", line=b"before-hole-2", ts_ns=T0 + MIN),
        b"\x00" * 75,
        rec(line=b"after-hole-1", ts_ns=T0 + 2 * MIN),
        rec(line=b"after-hole-2", ts_ns=T0 + 3 * MIN),
        empty,
        rec(line=b"partial-", ts_ns=T0 + 5 * MIN, partial=True),
        rec(line=b"merged", ts_ns=T0 + 6 * MIN),
        rec(line=b"last", ts_ns=T0 + 7 * MIN),
    ])


def _corpus_from(data):
    fd, path = tempfile.mkstemp(suffix=".log")
    os.close(fd)
    with open(path, "wb") as f:
        f.write(data)
    try:
        return reader.read_corpus(path), path
    finally:
        os.unlink(path)


def texts(c):
    return [txt.decode("utf-8") for (_o, _s, _t, txt) in c.records]


def main():
    data = fixture_with_hole()
    c, _ = _corpus_from(data)

    # 1. Both sides of the hole are read, in order, with the empty line skipped.
    check("reads both sides of the zero hole",
          texts(c) == ["before-hole-1", "before-hole-2", "after-hole-1",
                       "after-hole-2", "partial-merged", "last"],
          repr(texts(c)))
    check("one hole, 75 zero bytes",
          len(c.holes) == 1 and c.holes[0]["end"] - c.holes[0]["start"] == 75
          and c.holes[0]["zero_bytes"] == 75, repr(c.holes))

    # 2. THE PIN: a reader that stops at the first hole emits nothing after it.
    after = [txt for (_o, _s, t, txt) in c.records if t > T0 + MIN]
    check("past the hole is mandatory (mutant: stop at first hole -> 0 here)",
          len(after) == 4, "got %d" % len(after))
    check("hole names the record that resumes it",
          c.holes[0]["next_good_ns"] == T0 + 2 * MIN,
          repr(c.holes[0]["next_good_ns"]))

    # 3. An empty-line record (source + timestamp, no line) is a record, not a break.
    check("empty-line record counted, not a hole",
          c.empty_records == 1 and len(c.holes) == 1, repr(c.summary()))

    # 4. Partial records merge per source, keeping the FIRST timestamp.
    merged = [(t, txt) for (_o, _s, t, txt) in c.records if txt == b"partial-merged"]
    check("partial records merged", len(merged) == 1, repr(merged))
    check("merged line keeps the first timestamp",
          merged and merged[0][0] == T0 + 5 * MIN, repr(merged[:1]))

    # 5. A decoy header inside the break is swallowed: two consecutive records
    #    are required to resynchronise.
    decoy = rec(line=b"decoy-that-must-not-resync", ts_ns=T0 + 30 * MIN)
    data2 = b"".join([
        rec(line=b"one", ts_ns=T0),
        b"\x00" * 20,
        decoy,
        b"\xff" * 16,
        rec(line=b"two", ts_ns=T0 + MIN),
        rec(line=b"three", ts_ns=T0 + 2 * MIN),
    ])
    c2, _ = _corpus_from(data2)
    check("a false resync candidate is swallowed",
          texts(c2) == ["one", "two", "three"], repr(texts(c2)))
    check("the break covers the decoy",
          len(c2.holes) == 1
          and c2.holes[0]["end"] - c2.holes[0]["start"] > len(decoy),
          repr(c2.holes))

    # 5b. LONG frames on both sides of a hole. The first version only accepted
    #     a resync header reading `00 00 00 xx` with xx < 0x80, so a frame of
    #     128 bytes or more was never a resync point and every long record
    #     after a hole was swallowed into the break (coordinator review
    #     7231074433: 200-byte lines -> 2 lines emitted instead of 8, 1 449
    #     break bytes instead of 75). Rows are (line bytes, declared length).
    #     The 100-byte row stays green under the mutant: it proves the pin is
    #     not red for another reason.
    for line_len, declared in ((100, 120), (120, 140), (128, 149), (200, 221), (400, 421)):
        data_l = fixture_long_frames(line_len)
        head_len = struct.unpack(">I", data_l[:4])[0]
        cl, _ = _corpus_from(data_l)
        check("line %d B (frame %d B): all 8 read past the hole" % (line_len, head_len),
              len(texts(cl)) == 8
              and all(len(t) == line_len for t in texts(cl)),
              "%d emitted (mutant < 0x80: 2 here)" % len(texts(cl)))
        check("line %d B: the break is the 75 zeros alone" % line_len,
              len(cl.holes) == 1
              and cl.holes[0]["end"] - cl.holes[0]["start"] == 75
              and cl.holes[0]["zero_bytes"] == 75, repr(cl.holes))
        check("line %d B: declared length is as built" % line_len,
              head_len == declared, "%d != %d" % (head_len, declared))

    # 6. A header truncated at EOF is reported, never dropped silently.
    data3 = rec(line=b"only", ts_ns=T0) + b"\x00\x00\x00\x10" + b"\x00" * 4
    c3, _ = _corpus_from(data3)
    check("truncated tail reported as a hole to EOF",
          texts(c3) == ["only"] and len(c3.holes) == 1
          and c3.holes[0]["end"] == len(data3), repr(c3.holes))

    # 7. The window filters on record timestamps, bounds echoed.
    fd, path = tempfile.mkstemp(suffix=".log")
    os.close(fd)
    try:
        with open(path, "wb") as f:
            f.write(data)
        with tempfile.TemporaryDirectory() as td:
            out = os.path.join(td, "win.tsv")
            proc = subprocess.run(
                [sys.executable, _SCRIPT, "--path", path, "--emit", "--out", out,
                 "--since", "2026-11-27T00:02:00Z",
                 "--until", "2026-11-27T00:04:00Z"],
                capture_output=True, text=True, encoding="utf-8", errors="replace")
            body = open(out, "r", encoding="utf-8", errors="replace").read()
            check("window keeps only in-bounds records",
                  proc.returncode == 0
                  and [ln.split("\t")[2] for ln in body.strip().splitlines()]
                  == ["after-hole-1", "after-hole-2"], repr(body))
            check("window bounds are echoed on stderr",
                  "window: [2026-11-27T00:02:00.000Z, 2026-11-27T00:04:00.000Z)" in proc.stderr
                  and "lines in window: 2" in proc.stderr, repr(proc.stderr[-300:]))

        # 8. An empty window is an explicit answer, never bare silence.
        proc = subprocess.run(
            [sys.executable, _SCRIPT, "--path", path, "--json",
             "--since", "2026-11-27T05:00:00Z"],
            capture_output=True, text=True, encoding="utf-8", errors="replace")
        payload = json.loads(proc.stdout)
        check("empty window is named, not silent",
              proc.returncode == 0 and payload["window"]["lines"] == 0
              and payload["window"]["since"] == "2026-11-27T05:00:00.000Z"
              and payload["last_ts"] == "2026-11-27T00:07:00.000Z", repr(payload.get("window")))

        # 9. CLI envelope: counts, holes and emitted lines agree with the module.
        proc = subprocess.run(
            [sys.executable, _SCRIPT, "--path", path, "--json", "--emit"],
            capture_output=True, text=True, encoding="utf-8", errors="replace")
        payload = json.loads(proc.stdout)
        check("json envelope counts",
              payload["records_well_formed"] == 8
              and payload["empty_line_records"] == 1
              and payload["partial_flag_records"] == 1
              and payload["holes"] == 1
              and payload["break_bytes"] == 75
              and len(payload["lines"]) == 6, repr({k: payload[k] for k in (
                  "records_well_formed", "empty_line_records",
                  "partial_flag_records", "holes", "break_bytes")}))
        check("json lines carry ts/source/text",
              [ln["text"] for ln in payload["lines"]][:2] == ["before-hole-1", "before-hole-2"]
              and payload["lines"][1]["source"] == "stderr"
              and payload["lines"][0]["ts"] == "2026-11-27T00:00:00.000Z",
              repr(payload["lines"][:2]))
    finally:
        os.unlink(path)

    # 10. A hole that INTERRUPTS a record (zeros overwrite the middle of a frame
    #     -- NOT the shape of the po-2027 holes, which sit between two intact
    #     records) truncates docker logs on both drivers; the reader must
    #     resynchronise on the next record and say so.
    a = rec(line=b"alpha", ts_ns=T0)
    victim = rec(line=b"victim-line-to-be-zeroed", ts_ns=T0 + MIN)
    tail_rec = rec(line=b"omega", ts_ns=T0 + 2 * MIN)
    v0 = len(a) + 8            # victim's entry starts after its 4-byte header
    broken = bytearray(a + victim + tail_rec)
    broken[v0 + 4:v0 + 24] = b"\x00" * 20
    c4, _ = _corpus_from(bytes(broken))
    check("a record-interrupting hole resynchronises on the next record",
          texts(c4) == ["alpha", "omega"], repr(texts(c4)))
    check("the interrupting hole is reported with its bytes",
          len(c4.holes) == 1 and c4.holes[0]["zero_bytes"] >= 20,
          repr(c4.holes))

    # 11. A naive datetime is refused, never assumed UTC.
    try:
        reader.parse_iso("2026-11-27T00:00:00")
        raised = False
    except ValueError:
        raised = True
    check("naive datetime refused", raised)

    # 12. The exit-code contract, THROUGH main(): a refused argument is rc 2,
    #     one line on stderr, never a traceback and never rc 1 (review
    #     7239078741). `_cli` gives an exception that escapes main the code the
    #     shell would give it -- rc 1 -- which is exactly what the pin forbids.
    def _cli(argv):
        err = io.StringIO()
        try:
            with contextlib.redirect_stderr(err):
                return reader.main(argv), err.getvalue()
        except Exception as exc:            # the pin's subject: an escaped error
            return 1, "%s: %s" % (type(exc).__name__, exc)

    fd, path_rc = tempfile.mkstemp(suffix=".log")
    os.close(fd)
    try:
        with open(path_rc, "wb") as f:
            f.write(data)
        rc, err = _cli(["--path", path_rc, "--since", "2026-11-27T00:00:00"])
        check("naive --since is rc 2 through main() (mutant: no except -> 1)",
              rc == 2, "rc=%s err=%r" % (rc, err))
        check("naive --since is one line on stderr, naming the refusal",
              err.count("\n") == 1 and "naive datetime" in err, repr(err))
        rc, err = _cli(["--path", path_rc, "--hours", "abc"])
        check("--hours abc is rc 2 through main()",
              rc == 2, "rc=%s err=%r" % (rc, err))
        rc, err = _cli(["--path", path_rc, "--tail", "abc"])
        check("--tail abc is rc 2 through main()",
              rc == 2, "rc=%s err=%r" % (rc, err))
        rc, err = _cli(["--path", path_rc, "--hours"])
        check("--hours without a value is rc 2 (was an IndexError traceback)",
              rc == 2, "rc=%s err=%r" % (rc, err))
        rc, err = _cli(["--path", path_rc, "--since"])
        check("--since without a value is rc 2, not a silently dropped filter",
              rc == 2, "rc=%s err=%r" % (rc, err))
        # The window is parsed before the file: a refused argument stays rc 2
        # even when the corpus itself cannot be read.
        rc, err = _cli(["--path", path_rc + ".absent", "--since", "2026-11-27T00:00:00"])
        check("a refused argument is rc 2 even on an unreadable file",
              rc == 2, "rc=%s err=%r" % (rc, err))

        # The controls, at interpreter level: rc 2 must not be the answer to
        # everything, and a real corpus problem keeps rc 1.
        proc = subprocess.run(
            [sys.executable, _SCRIPT, "--path", path_rc, "--json",
             "--since", "2026-11-27T00:02:00Z", "--until", "2026-11-27T00:04:00Z"],
            capture_output=True, text=True, encoding="utf-8", errors="replace")
        check("a valid call still exits 0 with its window (the control)",
              proc.returncode == 0 and json.loads(proc.stdout)["window"]["lines"] == 2,
              "rc=%s" % proc.returncode)
        proc = subprocess.run(
            [sys.executable, _SCRIPT, "--path", path_rc + ".absent"],
            capture_output=True, text=True, encoding="utf-8", errors="replace")
        check("an unreadable file is still rc 1, not 2",
              proc.returncode == 1 and proc.stderr.startswith("unreadable:"),
              "rc=%s err=%r" % (proc.returncode, proc.stderr))
        proc = subprocess.run(
            [sys.executable, _SCRIPT, "--path", path_rc, "--since", "2026-11-27T00:00:00"],
            capture_output=True, text=True, encoding="utf-8", errors="replace")
        check("the CLI exits 2 on a naive datetime, with no traceback",
              proc.returncode == 2 and "Traceback" not in proc.stderr
              and proc.stderr.count("\n") == 1,
              "rc=%s err=%r" % (proc.returncode, proc.stderr))
        proc = subprocess.run(
            [sys.executable, _SCRIPT, "--path", path_rc, "--hours", "24", "--json"],
            capture_output=True, text=True, encoding="utf-8", errors="replace")
        check("--hours alone still yields the same window (the control)",
              proc.returncode == 0 and json.loads(proc.stdout)["window"]["lines"] == 6,
              "rc=%s" % proc.returncode)
        # A non-ASCII argument or path must not turn the refusal into a
        # traceback on a cp1252 seat: the line stays ASCII, the code stays.
        proc = subprocess.run(
            [sys.executable, _SCRIPT, "--path", path_rc, "--since", "2026-11-27T00:00:00é"],
            capture_output=True, text=True, encoding="utf-8", errors="replace")
        check("a non-ASCII argument is still rc 2, on an ASCII stderr line",
              proc.returncode == 2 and proc.stderr.isascii()
              and "Traceback" not in proc.stderr,
              "rc=%s err=%r" % (proc.returncode, proc.stderr))
        odd = os.path.join(os.path.dirname(path_rc), "fichier-specifie-absent.log")
        proc = subprocess.run(
            [sys.executable, _SCRIPT, "--path", odd],
            capture_output=True, text=True, encoding="utf-8", errors="replace")
        check("an unreadable path is rc 1 on an ASCII line (no traceback)",
              proc.returncode == 1 and proc.stderr.isascii()
              and "unreadable:" in proc.stderr and "Traceback" not in proc.stderr,
              "rc=%s err=%r" % (proc.returncode, proc.stderr))
    finally:
        os.unlink(path_rc)

    print("\n%d checks, %d failed" % (CHECKS[0], len(FAILS)))
    if FAILS:
        print("failed: %s" % ", ".join(FAILS))
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
