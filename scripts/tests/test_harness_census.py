#!/usr/bin/env python3
"""Pins for harness-census.py (EPIC #1316 -- the slimming campaign's before/after instrument).

What is pinned: one bundle per request (a re-injected file counted once, at
its largest), the last segment cut at its closing tag, the owner axis never
printing a full path, even sampling, the window bound, and -- end to end --
that no byte of carried content reaches stdout.

Run: python scripts/tests/test_harness_census.py
 or: python -m pytest scripts/tests/test_harness_census.py -q
(the checks live in functions: a module-level sys.exit would stop pytest's
collection with INTERNALERROR -- review c.7287414189 on #1318).
"""

import collections
import contextlib
import importlib.util
import io
import json
import os
import sys
import tempfile

_HERE = os.path.dirname(os.path.abspath(__file__))
_SPEC = importlib.util.spec_from_file_location(
    "harness_census", os.path.join(_HERE, "..", "harness-census.py"))
hc = importlib.util.module_from_spec(_SPEC)
_SPEC.loader.exec_module(hc)

FAILS = []
SENTINEL = "SENTINEL-CONTENT-NEVER-PRINTED"
G = r"C:\Users\someone\.claude\CLAUDE.md"
R = r"d:\dev\alpha\CLAUDE.md"
MEM = r"C:\Users\someone\.claude\projects\d--dev-alpha\memory\MEMORY.md"
# A workspace under a home folder: the project dir encodes the user's name.
MEM_HOME = r"C:\Users\someone\.claude\projects\C--Users-someone-dev-alpha\memory\MEMORY.md"


def check(name, cond, detail=""):
    if cond:
        print(f"  ok   {name}")
    else:
        print(f"  FAIL {name} {detail}")
        FAILS.append(name)


def block(files, tail=""):
    parts = [f"Contents of {p} (instructions):\n\n{body}\n" for p, body in files]
    return "<system-reminder>\n" + "\n".join(parts) + "</system-reminder>" + tail


def body_with(*texts, cwd=r"d:\dev\alpha"):
    msgs = [{"role": "user", "content": [{"type": "text", "text": t} for t in texts]}]
    msgs[0]["content"].append({"type": "text", "text": f"Primary working directory: {cwd}\n"})
    return {"model": "x", "messages": msgs}


def run_carriers():
    print("carriers")
    b = body_with(block([(G, "a" * 100), (R, "b" * 50)], tail="\n<system-reminder>other " + "z" * 900 + "</system-reminder>"))
    c = hc.carriers(b)
    check("two files found", set(c) == {G, R}, str(c.keys()))
    check("last segment cut at its closing tag (trap 3)", c[R] < 200, str(c[R]))
    b2 = body_with(block([(G, "a" * 100)]), block([(G, "a" * 300)]))
    c2 = hc.carriers(b2)
    check("a re-injected path counts once, at its largest (trap 2)", len(c2) == 1 and c2[G] > 300, str(c2))
    b3 = body_with(block([(r"d:\dev\alpha\notes.txt", "x" * 40)]))
    check("a non-.md carrier is ignored", hc.carriers(b3) == {}, str(hc.carriers(b3)))
    check("no harness block -> empty", hc.carriers(body_with("hello")) == {})


def run_owner_of():
    print("owner_of")
    check("windows global", hc.owner_of(G) == ("global", ".claude/CLAUDE.md"), str(hc.owner_of(G)))
    check("linux global", hc.owner_of("/home/u/.claude/rules/x.md") == ("global", ".claude/rules/x.md"))
    check("memory index named by the request's lane",
          hc.owner_of(MEM, "alpha") == ("memory", "alpha/MEMORY.md"), str(hc.owner_of(MEM, "alpha")))
    check("memory under a home-folder project dir: lane, not the encoded path (#1318 follow-up)",
          hc.owner_of(MEM_HOME, "alpha") == ("memory", "alpha/MEMORY.md"), str(hc.owner_of(MEM_HOME, "alpha")))
    check("memory without a lane: '?', never a path segment",
          hc.owner_of(MEM_HOME) == ("memory", "?/MEMORY.md"), str(hc.owner_of(MEM_HOME)))
    check("repo rule", hc.owner_of(r"d:\dev\alpha\.claude\rules\r.md") == ("alpha", ".claude/rules/r.md"))
    check("repo CLAUDE.md", hc.owner_of(R) == ("alpha", "CLAUDE.md"))
    check("no user name in any tail",
          all("someone" not in "/".join(hc.owner_of(p, lane)) for p, lane in (
              (G, None), (MEM, "alpha"), (MEM_HOME, "alpha"), (MEM_HOME, None))))


def run_sample_evenly():
    print("sample_evenly")
    names = [f"n{i:03d}" for i in range(100)]
    s = hc.sample_evenly(names, 10)
    check("capped", len(s) == 10, str(len(s)))
    check("spread across the window", s[0] == "n000" and s[-1] >= "n090", str(s))
    check("small list read in full", hc.sample_evenly(names[:5], 10) == names[:5])


def run_end_to_end():
    print("end to end")
    with tempfile.TemporaryDirectory() as d:
        def cap(name, machine, body):
            with open(os.path.join(d, name), "w", encoding="utf-8") as f:
                json.dump({"ts": "x", "machine": machine, "body": body}, f)
        secret_body = body_with(block([(G, SENTINEL + "a" * 100), (R, SENTINEL + "b" * 50)]))
        cap("req-1-1-2026-11-30T06-10-00-000Z-x.json", "myia-m1", secret_body)
        cap("req-1-2-2026-11-30T07-10-00-000Z-x.json", "myia-m2",
            body_with(block([(G, SENTINEL + "a" * 100), (MEM_HOME, SENTINEL + "m" * 30)]),
                      cwd=r"d:\dev\beta"))
        cap("req-1-3-2026-11-30T15-10-00-000Z-x.json", "myia-m1", secret_body)  # outside the window
        out = ""
        for as_json in (False, True):
            buf = io.StringIO()
            argv = [d, "--since=2026-11-30T06", "--until=2026-11-30T14"] + (["--json"] if as_json else [])
            with contextlib.redirect_stdout(buf):
                rc = hc.main(argv)
            out = buf.getvalue()
            tag = "json" if as_json else "text"
            check(f"{tag}: exit 0", rc == 0, str(rc))
            check(f"{tag}: no carried content on stdout", SENTINEL not in out)
            check(f"{tag}: no user name on stdout", "someone" not in out)
        res = json.loads(out)
        check("window bound excludes the 15Z capture", sum(res["captures"].values()) == 2, str(res["captures"]))
        lanes = {(x["machine"], x["lane"]) for x in res["lanes"]}
        check("lanes keyed by machine and cwd basename",
              lanes == {("myia-m1", "alpha"), ("myia-m2", "beta")}, str(lanes))
        gl = [f for f in res["files"] if f["owner"] == "global"]
        check("global file seen on both lanes", gl and gl[0]["lanes"] == 2, str(gl))
        mem = [f["file"] for f in res["files"] if f["owner"] == "memory"]
        check("memory row named by the capture's lane, end to end", mem == ["beta/MEMORY.md"], str(mem))
        check("total is the sum of file volumes",
              res["est_total_chars"] == sum(f["est_chars"] for f in res["files"]))
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf), contextlib.redirect_stderr(io.StringIO()):
            rc = hc.main([d, "--since=2026-12-01T00"])
        check("empty window -> exit 1, not a zero census", rc == 1, str(rc))


def run_vanishing():
    """A capture that disappears between the directory scan and its open (the hub
    rotates and compacts its corpus while the census reads it) is skipped and
    counted. Measured on po-2024, 01/12: a 23 min run died on FileNotFoundError."""
    print("vanishing captures")
    import builtins
    real_open = builtins.open
    with tempfile.TemporaryDirectory() as d:
        def cap(name, machine):
            with open(os.path.join(d, name), "w", encoding="utf-8") as f:
                json.dump({"ts": "x", "machine": machine, "body": body_with(block([(G, "a" * 100)]))}, f)
        gone_head = "req-1-1-2026-11-30T06-10-00-000Z-x.json"
        gone_sample = "req-1-2-2026-11-30T07-10-00-000Z-x.json"
        kept = "req-1-3-2026-11-30T08-10-00-000Z-x.json"
        plain = "req-1-4-2026-11-30T09-10-00-000Z-x.json"
        # still listed, but their open is refused (rights, a sharing violation): not gone
        refused_head = "req-1-5-2026-11-30T10-10-00-000Z-x.json"
        refused_sample = "req-1-6-2026-11-30T11-10-00-000Z-x.json"
        refused_extra = "req-1-7-2026-11-30T12-10-00-000Z-x.json"
        for n, m in ((gone_head, "myia-m1"), (gone_sample, "myia-m1"), (kept, "myia-m1"), (plain, "myia-m2"),
                     (refused_head, "myia-m3"), (refused_sample, "myia-m2"), (refused_extra, "myia-m3")):
            cap(n, m)
        opens = collections.Counter()

        def flaky_open(file, *a, **k):
            name = os.path.basename(str(file))
            opens[name] += 1
            # gone at the head read: never openable; gone at the sample read: openable once.
            if name == gone_head or (name == gone_sample and opens[name] > 1):
                raise FileNotFoundError(2, "No such file or directory", str(file))
            # refused: same two moments, another exception (the file is still there).
            if name in (refused_head, refused_extra) or (name == refused_sample and opens[name] > 1):
                raise PermissionError(13, "Permission denied", str(file))
            return real_open(file, *a, **k)

        builtins.open = flaky_open
        try:
            def call(*extra):
                b, e = io.StringIO(), io.StringIO()
                with contextlib.redirect_stdout(b), contextlib.redirect_stderr(e):
                    try:
                        r = hc.main([d, "--since=2026-11-30T06", "--until=2026-11-30T14", *extra])
                    except OSError as ex:
                        r = f"crash {type(ex).__name__}"
                return r, b.getvalue(), e.getvalue()[-200:]
            rc, out, err = call()
        finally:
            builtins.open = real_open
        check("a capture that vanished is skipped, not fatal", rc == 0, f"rc={rc} {err}")
        if rc != 0:
            return
        check("the vanished ones are named in the text header", "vanished captures skipped: 2" in out, out[:400])
        opens.clear()  # the json run replays the same vanishings, not shifted ones
        builtins.open = flaky_open
        try:
            rc_json, out_json, err_json = call("--json")
        finally:
            builtins.open = real_open
        check("json: exit 0 under the same vanishings", rc_json == 0, f"rc={rc_json} {err_json}")
        res = json.loads(out_json)
        check("json carries the count", res.get("vanished") == 2, str(res.get("vanished")))
        # A refused open is not a rotation: counted apart, never under "vanished"
        # (review nit on #1334). 2 gone, 3 refused: crossed keys cannot pass.
        check("a refused open is counted apart, not as vanished",
              res.get("vanished") == 2 and res.get("open_failed") == 3,
              f"vanished={res.get('vanished')} open_failed={res.get('open_failed')}")
        check("the refused ones are named in the text header", "open-failed captures skipped: 3" in out, out[:600])
        check("the one refused before its head read is not in the population",
              res["captures"] == {"myia-m1": 2, "myia-m2": 2}, str(res["captures"]))
        check("the one gone before its head read is not in the population", res["captures"].get("myia-m1") == 2, str(res["captures"]))
        m1 = [x for x in res["lanes"] if x["machine"] == "myia-m1"]
        check("the one gone at its sample read is not counted as sampled", m1 and m1[0]["sampled"] == 1, str(m1))
        m2 = [x for x in res["lanes"] if x["machine"] == "myia-m2"]
        check("the one refused at its sample read is not counted as sampled", m2 and m2[0]["sampled"] == 1, str(m2))


def run_unreadable():
    """A capture that opens but whose body does not parse is `unreadable`: a third
    counter, fed by neither a rotation nor a failed open."""
    print("unreadable")
    with tempfile.TemporaryDirectory() as d:
        def put(name, text):
            with open(os.path.join(d, name), "w", encoding="utf-8") as f:
                f.write(text)
        put("req-1-1-2026-11-30T06-10-00-000Z-x.json", '{"ts": "x", "machine": "myia-m1", "body": {"mo')  # cut
        put("req-1-2-2026-11-30T07-10-00-000Z-x.json", '{"ts": "x", "machine": "myia-m1"}')  # no body
        put("req-1-3-2026-11-30T08-10-00-000Z-x.json",
            json.dumps({"ts": "x", "machine": "myia-m1", "body": body_with("hello")}))
        outs = {}
        for as_json in (False, True):
            buf = io.StringIO()
            with contextlib.redirect_stdout(buf):
                rc = hc.main([d, "--since=2026-11-30T06", "--until=2026-11-30T14"] + (["--json"] if as_json else []))
            check(f"{'json' if as_json else 'text'}: exit 0 with one lane read", rc == 0, str(rc))
            outs[as_json] = buf.getvalue()
        res = json.loads(outs[True])
        check("counted as unreadable, and only there",
              (res["unreadable"], res["vanished"], res.get("open_failed")) == (2, 0, 0),
              str((res["unreadable"], res["vanished"], res.get("open_failed"))))
        check("the sound one is read", res["lanes"] and res["lanes"][0]["sampled"] == 1, str(res["lanes"]))
        check("named in the text header", "unreadable captures skipped: 2" in outs[False], outs[False][:400])


def run_nothing_read():
    """A window whose captures are all listed and none can be read exits 1. Between the
    head reads and the samples a share can stop answering: that is not an empty census."""
    print("nothing read")
    import builtins
    real_open = builtins.open
    with tempfile.TemporaryDirectory() as d:
        def cap(name):
            with open(os.path.join(d, name), "w", encoding="utf-8") as f:
                json.dump({"ts": "x", "machine": "myia-m1", "body": body_with("hello")}, f)
        names = [f"req-1-{i}-2026-11-30T0{i}-10-00-000Z-x.json" for i in (6, 7, 8)]
        for n in names:
            cap(n)
        opens = collections.Counter()

        def refused_after_the_head(file, *a, **k):
            opens[str(file)] += 1
            if opens[str(file)] > 1:  # listed at its head read, refused at its sample read
                raise PermissionError(13, "Permission denied", str(file))
            return real_open(file, *a, **k)

        builtins.open = refused_after_the_head
        try:
            b, e = io.StringIO(), io.StringIO()
            with contextlib.redirect_stdout(b), contextlib.redirect_stderr(e):
                rc = hc.main([d, "--since=2026-11-30T06", "--until=2026-11-30T14"])
        finally:
            builtins.open = real_open
        check("listed, none read -> exit 1, not an empty census", rc == 1, f"rc={rc}")
        check("the verdict names what happened", "none read" in e.getvalue() and "open-failed 3" in e.getvalue(), e.getvalue()[-300:])
        check("no table is printed", "per lane" not in b.getvalue(), b.getvalue()[-200:])


SECTIONS = (run_carriers, run_owner_of, run_sample_evenly, run_end_to_end, run_vanishing, run_nothing_read,
            run_unreadable)


def _run(section):
    FAILS.clear()
    section()
    assert not FAILS, FAILS


def test_carriers():
    _run(run_carriers)


def test_owner_of():
    _run(run_owner_of)


def test_sample_evenly():
    _run(run_sample_evenly)


def test_end_to_end():
    _run(run_end_to_end)


def test_vanishing():
    _run(run_vanishing)


def test_nothing_read():
    _run(run_nothing_read)


def test_unreadable():
    _run(run_unreadable)


if __name__ == "__main__":
    for section in SECTIONS:
        section()
    print(f"\n{'FAIL' if FAILS else 'PASS'}: {len(FAILS)} failure(s)")
    sys.exit(1 if FAILS else 0)
