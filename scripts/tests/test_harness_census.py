#!/usr/bin/env python3
"""Pins for harness-census.py (EPIC #1316 -- the slimming campaign's before/after instrument).

What is pinned: one bundle per request (a re-injected file counted once, at
its largest), the last segment cut at its closing tag, the owner axis never
printing a full path, the memory index counted per SEAT (`machine:lane`, the
machine as captured -- #1612), even sampling, the window bound, and -- end to
end -- that no byte of carried content reaches stdout.

The seat axis has its own corpus (two seats, one lane name, two sizes: one
row per seat, the old fused row gone) and its own mutant bench: each mutant
removes ONE guard of #1612 and is killed by the pin written for THAT guard --
the driver prints which pins died, so a pin built from the same code cannot
hide behind a neighbour (rule of #1609).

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
import re
import sys
import tempfile
import types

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
    """RAISES on failure (#1457): pytest collects test_* functions and never
    runs __main__, so a check that only appends to FAILS leaves the leg green
    whatever the code does. Same fix as #333/#378."""
    if cond:
        print(f"  ok   {name}")
    else:
        print(f"  FAIL {name} {detail}")
        FAILS.append(name)
        raise AssertionError(f"{name}  {detail}")


def block(files, tail=""):
    parts = [f"Contents of {p} (instructions):\n\n{body}\n" for p, body in files]
    return "<system-reminder>\n" + "\n".join(parts) + "</system-reminder>" + tail


def leaks_a_user_path(text):
    """A `Users` path segment, raw (`/Users/<name>/`) or as a project directory
    encodes it (`C--Users-<name>-...`, the #1318 shape)."""
    low = text.lower().replace("\\", "/")
    return "/users/" in low or low.startswith("users/") or "c--users-" in low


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


def run_owner_of(mod=hc):
    print("owner_of")
    check("windows global", mod.owner_of(G) == ("global", ".claude/CLAUDE.md"), str(mod.owner_of(G)))
    check("linux global", mod.owner_of("/home/u/.claude/rules/x.md") == ("global", ".claude/rules/x.md"))
    check("repo rule", mod.owner_of(r"d:\dev\alpha\.claude\rules\r.md") == ("alpha", ".claude/rules/r.md"))
    check("repo CLAUDE.md", mod.owner_of(R) == ("alpha", "CLAUDE.md"))
    check("no user name in any tail",
          all("someone" not in "/".join(mod.owner_of(*args)) for args in (
              (G,), (MEM, "alpha", "myia-m1"), (MEM_HOME, "alpha", "myia-m1"), (MEM_HOME, None, "myia-m1"))))


def run_sample_evenly():
    print("sample_evenly")
    names = [f"n{i:03d}" for i in range(100)]
    s = hc.sample_evenly(names, 10)
    check("capped", len(s) == 10, str(len(s)))
    check("spread across the window", s[0] == "n000" and s[-1] >= "n090", str(s))
    check("small list read in full", hc.sample_evenly(names[:5], 10) == names[:5])


def run_end_to_end(mod=hc):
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
                rc = mod.main(argv)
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
        check("memory row named by the capture's seat, end to end (#1612)",
              mem == ["myia-m2:beta/MEMORY.md"], str(mem))
        check("total is the sum of file volumes",
              res["est_total_chars"] == sum(f["est_chars"] for f in res["files"]))
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf), contextlib.redirect_stderr(io.StringIO()):
            rc = mod.main([d, "--since=2026-12-01T00"])
        check("empty window -> exit 1, not a zero census", rc == 1, str(rc))


# ---------------------------------------------------------------------------
# #1612 -- the memory carrier is per SEAT (`machine:lane`). The pins are DATA:
# the mutant bench evaluates each one ALONE against a variant of the source,
# so a pin that raises (the base `owner_of` has no machine parameter) is red
# BY NAME instead of ending the run before any pin is named, and every mutant
# gets the list of the pins it killed (rule of #1609: a pin built from the
# same code cannot die on its own mutant).
# --------------------------------------------------------------------------
SEAT_SMALL, SEAT_BIG = 1000, 5000  # body chars of each seat's MEMORY.md
SEAT1 = "myia-m1:alpha/MEMORY.md"
SEAT2 = "myia-m2:alpha/MEMORY.md"
NO_MACHINE_ROW = "?:alpha/MEMORY.md"


def promised_segment(path, body_len):
    """The size the fixture promises for a carrier: its announced line and its
    body, up to the closing tag (trap 3). Written from the fixture's own
    strings, never asked to the code under test."""
    return len(f"Contents of {path} (instructions):\n\n" + "m" * body_len + "\n")


# The pins below write these sizes OUT (#1609). A fixture edit that moves them
# fails here, at its source, instead of reading as a regression of the census.
assert (promised_segment(MEM, SEAT_SMALL), promised_segment(MEM_HOME, SEAT_BIG),
        promised_segment(MEM_HOME, SEAT_SMALL)) == (1094, 5108, 1108), "the fixture drifted: rewrite the sizes"


def _capture(d, name, machine, mem_path, body_len):
    """One capture on the lane `alpha`: the global CLAUDE.md and a MEMORY.md.
    `machine=None` writes no `machine` field at all (a capture of an older hub)."""
    body = body_with(block([(G, "g" * 100), (mem_path, "m" * body_len)]), cwd=r"d:\dev\alpha")
    rec = {"ts": "x"}
    if machine is not None:
        rec["machine"] = machine  # before the body: the head read sees only 2 000 bytes
    rec["body"] = body
    with open(os.path.join(d, name), "w", encoding="utf-8") as f:
        json.dump(rec, f)


def _two_seats(d):
    """Two seats, ONE lane name (`alpha`), two MEMORY.md sizes (#1612)."""
    _capture(d, "req-3-1-2026-11-30T06-10-00-000Z-x.json", "myia-m1", MEM, SEAT_SMALL)
    _capture(d, "req-3-2-2026-11-30T07-10-00-000Z-x.json", "myia-m2", MEM_HOME, SEAT_BIG)


def _no_machine(d):
    """One capture that carries no machine field."""
    _capture(d, "req-4-1-2026-11-30T06-10-00-000Z-x.json", None, MEM_HOME, SEAT_SMALL)


def _empty_machine(d):
    """One capture the way the hub writes a header-less request: the `machine`
    key PRESENT and empty (`request-logger.ts:183`), never absent (#1629)."""
    _capture(d, "req-6-1-2026-11-30T06-10-00-000Z-x.json", "", MEM_HOME, SEAT_SMALL)


def _colon_machine(d):
    """One capture whose machine id itself contains ':' (#1629): the row's
    machine must be carried as data, never re-read from the display key."""
    _capture(d, "req-7-1-2026-11-30T06-10-00-000Z-x.json", "myia-m1:x", MEM, SEAT_SMALL)


def _seat_census(mod, d, *extra):
    """(rc, stdout, stderr) of `mod` on the corpus in `d`. A crash of the census
    is `(None, "", why)`: a red pin names its own guard, never a dead run."""
    b, e = io.StringIO(), io.StringIO()
    try:
        with contextlib.redirect_stdout(b), contextlib.redirect_stderr(e):
            rc = mod.main([d, "--since=2026-11-30T06", "--until=2026-11-30T14", *extra])
    except Exception as exc:
        return None, b.getvalue(), f"census crashed: {type(exc).__name__}: {exc}"
    return rc, b.getvalue(), e.getvalue()


def _rows(out, owner):
    """The `files` rows of one owner, from the census JSON -- `[]` if it did not parse."""
    try:
        return [f for f in json.loads(out).get("files", []) if f["owner"] == owner]
    except Exception:
        return []


def seat_pins(mod):
    """[(name, ok, detail)] -- every pin of the seat axis, each evaluated alone on `mod`."""
    out = []

    def pin(name, holds, seen=lambda: ""):
        try:
            ok = bool(holds())
            detail = "" if ok else str(seen())
        except Exception as exc:  # the variant has not the call this pin makes
            ok, detail = False, f"raised {type(exc).__name__}: {exc}"
        out.append((name, ok, detail))

    def key(*args):
        return "/".join(mod.owner_of(*args))

    # -- owner_of: the key is the seat, and the machine never comes from a path
    pin("the memory key is the seat: the captured machine, then the request's lane (#1612)",
        lambda: mod.owner_of(MEM, "alpha", "myia-m1") == ("memory", SEAT1), lambda: key(MEM, "alpha", "myia-m1"))
    pin("two project dirs, one seat: the project directory is not the key (#1318 follow-up)",
        lambda: mod.owner_of(MEM_HOME, "alpha", "myia-m1") == ("memory", SEAT1), lambda: key(MEM_HOME, "alpha", "myia-m1"))
    pin("the machine in the key is the CAPTURED id, never a path segment (#1612)",
        lambda: (mod.owner_of(MEM_HOME, "alpha", "myia-m1")[1], mod.owner_of(MEM_HOME, "alpha", "myia-m9")[1])
        == (SEAT1, "myia-m9:alpha/MEMORY.md"),
        lambda: [key(MEM_HOME, "alpha", m) for m in ("myia-m1", "myia-m9")])
    pin("a request without a lane: '?', never a path segment",
        lambda: mod.owner_of(MEM_HOME, None, "myia-m1") == ("memory", "myia-m1:?/MEMORY.md"),
        lambda: key(MEM_HOME, None, "myia-m1"))
    pin("a capture without a machine: the explicit '?' bucket (#1612)",
        lambda: (mod.owner_of(MEM_HOME, "alpha"), mod.owner_of(MEM_HOME, "alpha", mod.NO_MACHINE))
        == (("memory", NO_MACHINE_ROW), ("memory", NO_MACHINE_ROW)),
        lambda: [key(MEM_HOME, "alpha"), key(MEM_HOME, "alpha", mod.NO_MACHINE)])
    pin("no 'Users' path segment in the memory key (#1612)",
        lambda: not any(leaks_a_user_path(key(*a)) for a in (
            (MEM, "alpha", "myia-m1"), (MEM_HOME, "alpha", "myia-m1"), (MEM_HOME, None, "myia-m1"), (MEM_HOME,))),
        lambda: [key(*a) for a in ((MEM, "alpha", "myia-m1"), (MEM_HOME, "alpha", "myia-m1"))])
    pin("no user name in the memory key",
        lambda: all("someone" not in key(*a) for a in (
            (MEM, "alpha", "myia-m1"), (MEM_HOME, "alpha", "myia-m1"), (MEM_HOME, None, "myia-m1"), (MEM_HOME,))),
        lambda: key(MEM_HOME, "alpha", "myia-m1"))

    # -- end to end, two seats and one lane name
    with tempfile.TemporaryDirectory() as d:
        _two_seats(d)
        rc, text, err = _seat_census(mod, d)
        _, as_json, _ = _seat_census(mod, d, "--json")
        mem = _rows(as_json, "memory")
        by_file = {f["file"]: f for f in mem}
        medians = sorted(f["median_chars"] for f in mem)
    pin("two seats, one lane: the census answers", lambda: rc == 0, lambda: f"rc={rc} {err[-300:]}")
    pin("one memory row per seat, keyed `machine:lane` (#1612)",
        lambda: sorted(by_file) == [SEAT1, SEAT2], lambda: sorted(by_file))
    pin("each seat's row carries its own size (#1612)",
        lambda: [(f, by_file.get(f, {}).get("median_chars")) for f in (SEAT1, SEAT2)]
        == [(SEAT1, 1094), (SEAT2, 5108)],
        lambda: {f: r.get("median_chars") for f, r in by_file.items()})
    pin("the old fused row is gone (#1612)",
        lambda: "alpha/MEMORY.md" not in by_file and 3101 not in medians, lambda: sorted(by_file))
    pin("the JSON names each memory row's seat (#1612)",
        lambda: sorted((f["file"], f.get("machine")) for f in mem)
        == [(SEAT1, "myia-m1"), (SEAT2, "myia-m2")],
        lambda: str(mem))
    pin("a memory row is one seat's: its lanes count is 1 (#1612)",
        lambda: [by_file[f]["lanes"] for f in (SEAT1, SEAT2)] == [1, 1] if set(by_file) == {SEAT1, SEAT2} else False,
        lambda: {f: r.get("lanes") for f, r in by_file.items()})
    pin("the table names each seat's row (#1612)",
        lambda: SEAT1 in text and SEAT2 in text, lambda: text[-600:])
    pin("no 'Users' path segment in the table or in the JSON (#1612)",
        lambda: not (leaks_a_user_path(text) or leaks_a_user_path(as_json)),
        lambda: "table" if leaks_a_user_path(text) else "json")
    pin("no user name in the table or in the JSON",
        lambda: "someone" not in text and "someone" not in as_json, lambda: text[-300:])
    gl = _rows(as_json, "global")
    pin("a fleet-wide carrier has no machine axis: the key is absent, not empty (#1612)",
        lambda: len(gl) == 1 and "machine" not in gl[0], lambda: str(gl))

    # -- end to end, a capture that carries no machine
    with tempfile.TemporaryDirectory() as d:
        _no_machine(d)
        rc, text, err = _seat_census(mod, d)
        _, as_json, _ = _seat_census(mod, d, "--json")
        try:
            captures = json.loads(as_json).get("captures")
        except Exception:
            captures = None
        rows = _rows(as_json, "memory")
    pin("a capture without a machine is read, never dropped (#1612)",
        lambda: rc == 0 and captures == {"(none)": 1}, lambda: f"rc={rc} captures={captures} {err[-200:]}")
    pin("a capture without a machine lands in the explicit '?' bucket, end to end (#1612)",
        lambda: [f["file"] for f in rows] == [NO_MACHINE_ROW], lambda: str(rows))
    pin("the '?' bucket's row carries a null machine -- the key is present (#1612)",
        lambda: len(rows) == 1 and "machine" in rows[0] and rows[0]["machine"] is None, lambda: str(rows))
    pin("the '?' bucket's row carries its own size (#1612)",
        lambda: len(rows) == 1 and rows[0]["median_chars"] == 1108, lambda: str(rows))

    # -- end to end, the hub's own empty-machine shape (#1629)
    with tempfile.TemporaryDirectory() as d:
        _empty_machine(d)
        rc_e, text_e, err_e = _seat_census(mod, d)
        _, as_json_e, _ = _seat_census(mod, d, "--json")
        try:
            captures_e = json.loads(as_json_e).get("captures")
        except Exception:
            captures_e = None
        rows_e = _rows(as_json_e, "memory")
    pin("a machine field the hub writes empty is read as no machine, end to end (#1629)",
        lambda: rc_e == 0 and captures_e == {"(none)": 1}, lambda: f"rc={rc_e} captures={captures_e} {err_e[-200:]}")
    pin("the hub's empty machine field lands in the '?' bucket, machine null (#1629)",
        lambda: [(f["file"], f.get("machine")) for f in rows_e] == [(NO_MACHINE_ROW, None)], lambda: str(rows_e))

    # -- the row's seat is data, never a split of its display key (#1629)
    with tempfile.TemporaryDirectory() as d:
        _colon_machine(d)
        _, as_json_c, _ = _seat_census(mod, d, "--json")
        rows_c = _rows(as_json_c, "memory")
    pin("a machine id containing ':' keeps its full value in the JSON row (#1629)",
        lambda: [(f["file"], f.get("machine")) for f in rows_c]
        == [("myia-m1:x:alpha/MEMORY.md", "myia-m1:x")],
        lambda: str(rows_c))

    # -- a cut carrier table says so (#1629)
    with tempfile.TemporaryDirectory() as d:
        _two_seats(d)
        _, text_t, _err_t = _seat_census(mod, d, "--top=1")
    pin("a truncated carrier table prints how many rows it left out (#1629)",
        lambda: "(+1 more)" in text_t, lambda: text_t[-400:])
    return out


def run_seat_axis(mod=hc):
    print("seat axis (#1612)")
    for name, ok, detail in seat_pins(mod):
        check(name, ok, detail)


# ---------------------------------------------------------------------------
# The mutant bench. One mutant per guard; each is loaded IN MEMORY (the tree
# is never mutated), compiled before any pin runs, and must be killed by the
# pin written for ITS guard. The driver prints which pins died.
# --------------------------------------------------------------------------
SCRIPT = os.path.join(_HERE, "..", "harness-census.py")
with open(SCRIPT, encoding="utf-8") as _f:
    SOURCE = _f.read()

K_SEAT = "the memory key is the seat: the captured machine, then the request's lane (#1612)"
K_FUSED = "the old fused row is gone (#1612)"
K_Q = "a capture without a machine: the explicit '?' bucket (#1612)"
K_Q_ROW = "a capture without a machine lands in the explicit '?' bucket, end to end (#1612)"
K_PATH = "the machine in the key is the CAPTURED id, never a path segment (#1612)"
K_USERS = "no 'Users' path segment in the table or in the JSON (#1612)"
K_JSON = "the JSON names each memory row's seat (#1612)"
K_JSON_Q = "the '?' bucket's row carries a null machine -- the key is present (#1612)"
K_FLEET = "a fleet-wide carrier has no machine axis: the key is absent, not empty (#1612)"
K_KEPT = "a capture without a machine is read, never dropped (#1612)"
K_SIZE = "each seat's row carries its own size (#1612)"
K_PER_SEAT = "one memory row per seat, keyed `machine:lane` (#1612)"
K_EMPTY = "a machine field the hub writes empty is read as no machine, end to end (#1629)"
K_COLON = "a machine id containing ':' keeps its full value in the JSON row (#1629)"
K_TOP = "a truncated carrier table prints how many rows it left out (#1629)"

MEMORY_KEY = '        return "memory", f"{machine_token(machine)}:{lane or \'?\'}/MEMORY.md"'
MUTANTS = [
    ("M-A, the machine dropped from the memory key (the base shape)",
     [(MEMORY_KEY, '        return "memory", f"{lane or \'?\'}/MEMORY.md"')],
     {K_SEAT, K_PER_SEAT, K_SIZE, K_FUSED}),
    ("M-B, the census calls owner_of without the captured machine",
     [("                ow = owner_of(path, key[1], mach)", "                ow = owner_of(path, key[1])")],
     {K_PER_SEAT, K_FUSED}),
    ("M-C, the '?' bucket dropped: a machine-less capture gets an empty token",
     [('        return "?"\n    return machine', '        return ""\n    return machine')],
     {K_Q, K_Q_ROW, K_JSON_Q}),
    ("M-D, the machine read from the project directory instead of the capture",
     [(MEMORY_KEY, '        return "memory", f"{segs[-3]}:{lane or \'?\'}/MEMORY.md"')],
     {K_PATH, K_USERS}),
    ("M-E, the seat axis dropped from the JSON row",
     [('            row["machine"] = seat_of.get(ow)', "            pass")],
     {K_JSON}),
    ("M-H, the row's machine re-read from the display key instead of carried as data (#1629)",
     [('            row["machine"] = seat_of.get(ow)',
       '            seat = ow[1].split(":", 1)[0]\n            row["machine"] = None if seat == "?" else seat')],
     {K_COLON}),
    ("M-I, an empty machine field keyed as '' instead of the '(none)' bucket (#1629)",
     [('        by_machine[(mm.group(1).decode("utf-8", "replace") if mm else "") or NO_MACHINE].append(name)',
       '        by_machine[(mm.group(1).decode("utf-8", "replace") if mm else "")].append(name)')],
     {K_EMPTY, K_KEPT}),
    ("M-J, a cut carrier table no longer says how many rows it left out (#1629)",
     [('        if len(rows) > top:\n            out.append(f"  (+{len(rows) - top} more)")  # (#1629) a cut table says so',
       "        pass")],
     {K_TOP}),
    ("M-F, every carrier given a machine axis",
     [('        if ow[0] == "memory":\n            row["machine"] = seat_of.get(ow)',
       '        if True:\n            row["machine"] = seat_of.get(ow)')],
     {K_FLEET}),
    ("M-G, a capture without a machine dropped at the listing",
     [('        by_machine[(mm.group(1).decode("utf-8", "replace") if mm else "") or NO_MACHINE].append(name)',
       '        if mm:\n            by_machine[mm.group(1).decode("utf-8", "replace") or NO_MACHINE].append(name)')],
     {K_KEPT, K_Q_ROW}),
]


def load_variant(snippets):
    """The census source with `snippets` applied, in memory. Each snippet must
    occur exactly once (a mutation that does not apply proves nothing), and the
    result must compile (a mutant that does not compile tests nothing)."""
    src = SOURCE
    for old, new in snippets:
        hits = src.count(old)
        if hits != 1:
            raise AssertionError(f"snippet occurs {hits} time(s): {old!r}")
        src = src.replace(old, new)
    code = compile(src, SCRIPT, "exec")
    mod = types.ModuleType("harness_census_variant")
    mod.__file__ = SCRIPT
    exec(code, mod.__dict__)
    return mod


def run_mutants():
    print("mutant bench (#1612)")
    control = load_variant([])
    lived = [name for name, ok, _ in seat_pins(control) if not ok]
    check("control: the unmutated source holds every seat pin", not lived, str(lived))
    for mname, snippets, own in MUTANTS:
        try:
            variant = load_variant(snippets)
        except AssertionError as exc:
            check(f"{mname}: applies to the source", False, str(exc))
            continue
        except SyntaxError as exc:
            check(f"{mname}: compiles (a driver error is never a kill)", False, str(exc))
            continue
        print(f"  applied {mname}")
        died = [name for name, ok, _ in seat_pins(variant) if not ok]
        for name in died:
            print(f"      killed by{' [own pin]' if name in own else '          '} {name}")
        check(f"{mname}: killed by the pin of its own guard", own <= set(died),
              f"own pins not dead: {sorted(own - set(died))}; died: {died}")
        check(f"{mname}: the mutation had an effect (not an equivalent)", bool(died), "no pin died")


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
        check("json: listed is every capture the scan picked, the skipped ones included",
              res.get("listed") == 7, str(res.get("listed")))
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
        put("req-1-3-2026-11-30T08-10-00-000Z-x.json", '{"ts": "x", "machine": "myia-m1", "body": {')  # cut too
        rc, out, err = _census([d, "--since=2026-11-30T06", "--until=2026-11-30T14"])
        check("none parsed -> exit 1, and the third counter is in the verdict",
              rc == 1 and "3 captures listed, none read (vanished 0, open-failed 0, unreadable 3)" in err
              and "not an empty window" in err,
              f"rc={rc} {err[-300:]}")


def _census(argv, raises=None):
    """hc.main(argv) as (rc, stdout, stderr). Under `raises(name, open number)`, an open
    of a file raises the class it returns (None: the real open). An OSError that escapes
    hc.main is reported as `crash <class>`: the tool died that way before #1334."""
    import builtins
    real_open = builtins.open
    opens = collections.Counter()

    def patched_open(file, *a, **k):
        name = os.path.basename(str(file))
        opens[name] += 1
        ex = raises(name, opens[name])
        if ex is not None:
            raise ex(str(file))
        return real_open(file, *a, **k)

    b, e = io.StringIO(), io.StringIO()
    if raises is not None:
        builtins.open = patched_open
    try:
        with contextlib.redirect_stdout(b), contextlib.redirect_stderr(e):
            try:
                rc = hc.main(argv)
            except OSError as ex:
                rc = f"crash {type(ex).__name__}"
    finally:
        builtins.open = real_open
    return rc, b.getvalue(), e.getvalue()


def _sound_captures(d, names):
    for n in names:
        with open(os.path.join(d, n), "w", encoding="utf-8") as f:
            json.dump({"ts": "x", "machine": "myia-m1", "body": body_with("hello")}, f)


def run_nothing_read():
    """A window whose captures are all listed and none can be read at its sample exits 1.
    The verdict counts every capture the scan picked: a share that stops resolving
    mid-run fails heads and samples in the same run (the mix played here)."""
    print("nothing read")
    gone = "req-1-9-2026-11-30T09-10-00-000Z-x.json"
    names = [f"req-1-{i}-2026-11-30T0{i}-10-00-000Z-x.json" for i in (6, 7, 8)] + [gone]
    with tempfile.TemporaryDirectory() as d:
        _sound_captures(d, names)

        def raises(name, n):
            if name == gone:
                return FileNotFoundError  # the share stopped resolving before this head read
            return PermissionError if n > 1 else None  # listed at its head read, refused at its sample read

        rc, out, err = _census([d, "--since=2026-11-30T06", "--until=2026-11-30T14"], raises)
    check("listed, none read -> exit 1, not an empty window", rc == 1, f"rc={rc}")
    check("the verdict counts every capture the scan picked and names what happened",
          "4 captures listed, none read (vanished 1, open-failed 3" in err, err[-300:])
    check("no table is printed", "per lane" not in out, out[-200:])
    check("an empty window is not claimed", "no request capture in the window" not in err, err[-300:])


def run_total_outage():
    """Every head read fails: no capture is keyed to a machine, so no sample is taken.
    The run must say how many it listed and why it read none. Until review c.7321023664
    on #1352 it answered "no request capture in the window": an outage read as a quiet
    window. 2 gone and 3 refused: different counts, so crossed keys cannot pass."""
    print("total read outage")
    names = [f"req-1-{i}-2026-11-30T{i:02d}-10-00-000Z-x.json" for i in (6, 7, 8, 9, 10)]
    with tempfile.TemporaryDirectory() as d:
        _sound_captures(d, names)
        plays = (
            ("2 gone, 3 refused", {**dict.fromkeys(names[:2], FileNotFoundError),
                                   **dict.fromkeys(names[2:], PermissionError)}, (2, 3)),
            ("5 gone", dict.fromkeys(names, FileNotFoundError), (5, 0)),
        )
        for label, fails, (gone, refused) in plays:
            for as_json in (False, True):
                rc, out, err = _census(
                    [d, "--since=2026-11-30T06", "--until=2026-11-30T14"] + (["--json"] if as_json else []),
                    lambda name, n: fails[name])
                tag = f"{label}, {'json' if as_json else 'text'}"
                check(f"{tag}: exit 1", rc == 1, f"rc={rc}")
                check(f"{tag}: nothing is printed on stdout", out == "", out[-200:])
                check(f"{tag}: the verdict counts the listed captures and names the classes",
                      f"5 captures listed, none read (vanished {gone}, open-failed {refused}, "
                      "unreadable 0) -- not an empty window" in err, err[-300:])
                check(f"{tag}: an empty window is not claimed", "no request capture in the window" not in err,
                      err[-300:])


SECTIONS = (run_carriers, run_owner_of, run_sample_evenly, run_end_to_end, run_vanishing, run_nothing_read,
            run_unreadable, run_total_outage, run_seat_axis, run_mutants)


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


def test_total_outage():
    _run(run_total_outage)


def test_seat_axis():
    _run(run_seat_axis)


def test_mutants():
    _run(run_mutants)


if __name__ == "__main__":
    for section in SECTIONS:
        section()
    print(f"\n{'FAIL' if FAILS else 'PASS'}: {len(FAILS)} failure(s)")
    sys.exit(1 if FAILS else 0)
