#!/usr/bin/env python3
r"""Pins for lib/cwd_lane.py — the ONE cwd-preamble parser (#1055 item 2).

Extracted verbatim from capture-workspace-attribution.py (whose own pins,
29 at last count, now exercise it through the consumer). These pins defend
the predicate at the source, because two consumers now read it:

  1. PREVIOUS-DIRECTORY SUFFIX — `d:\\dev\\alpha-lane (was c:\\dev\\alpha-lane)`
     yields `alpha-lane`, never `alpha-lane)`. Measured 14/09: 38 of 300 sampled
     bodies split in two without this.
  2. BACKSLASH BEFORE THE ESCAPED NEWLINE — `\\` is a literal separator and
     `\n` the JSON newline; unescaping in the wrong order cuts `d:\\dev\\new`
     to `d:` (the first run's `d:` bucket).
  3. LAST MARKER WINS — a body quoting an older preamble (tool_result,
     compaction summary) must not have its own directory overwritten.
  4. MARKER INSIDE QUOTED CODE — a script discussing this very string is
     not a directory: the visible bucket is `(unparsed)`, never a workspace
     minted from a source fragment.
  5. BASENAME ONLY, LOWERCASE — the coordinator's arbitration (15/11): a
     path is private, a name is an axis. `D:\\Dev\\Claudish\\` -> `claudish`.
  6. NO MARKER IS NONE, NOT A GUESS — only the caller knows its non-CC
     bucket (signatures stay in the canonical instrument).
  7. BYTES AND STR — the canonical instrument reads files as bytes, the
     blind_spot pool returns decoded str: both must find the same line.
  8. A LEAF THAT ENDS IN `)` KEEPS IT — only `(was …)` / `(previously …)`
     groups are removed; the strip must not degenerate into trailing-
     punctuation removal.

Run: python scripts/tests/test_cwd_lane.py
"""

import importlib.util
import json
import os

_HERE = os.path.dirname(os.path.abspath(__file__))
_spec = importlib.util.spec_from_file_location(
    "cwd_lane", os.path.join(_HERE, "..", "lib", "cwd_lane.py"))
cl = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(cl)

CHECKS = []


def check(name, ok, detail=""):
    """RAISES on failure (#1457): pytest collects test_* functions and never
    runs __main__, so a check that only appends to CHECKS leaves the leg green
    whatever the code does. Same fix as #333/#378."""
    CHECKS.append((name, ok, detail))
    if not ok:
        print(f"FAIL {name}: {detail}")
        raise AssertionError(f"{name}: {detail}")


def test_cwd_lane_pins():
    """Every pin, run as ONE pytest test (#1457)."""
    del CHECKS[:]
    # 1. previous-directory suffix
    key, cc = cl.lane_key(b"Primary working directory: d:\\\\dev\\\\alpha-lane (was c:\\\\dev\\\\alpha-lane)")
    check("previous suffix dropped", (key, cc) == ("alpha-lane", True), f"got {(key, cc)!r}")
    key, _ = cl.lane_key(b"Primary working directory: c:\\\\dev\\\\alpha-lane-2 (previously d:\\\\alpha-lane-2)")
    check("previously variant", key == "alpha-lane-2", f"got {key!r}")

    # 2. backslash before the escaped newline
    key, _ = cl.lane_key(b"Primary working directory: d:\\\\dev\\\\new\\nnext line")
    check("escaped separator survives", key == "new", f"got {key!r}")

    # 3. last marker wins
    key, _ = cl.lane_key(b"quote: Primary working directory: c:\\\\old\\\\place\\n"
                         b"Primary working directory: d:\\\\dev\\\\alpha-lane")
    check("last marker wins", key == "alpha-lane", f"got {key!r}")

    # 4. marker inside quoted code is not a directory
    key, cc = cl.lane_key(b"regex = re.compile(rb\"Primary working directory: n]+)') {\")")
    check("quoted code -> (unparsed)", (key, cc) == (cl.UNPARSED, True), f"got {(key, cc)!r}")

    # 5. basename only, lowercase, trailing separator
    key, _ = cl.lane_key(b"Primary working directory: D:\\\\Dev\\\\Claudish\\\\")
    check("basename lowercased", key == "claudish", f"got {key!r}")
    # a bare drive: the unescape + rstrip leaves `D:` with no separator, and
    # the ABSOLUTE guard refuses it — a marker hit that is not a directory
    # reads (unparsed), the same visible bucket as quoted code (canonical
    # semantics, kept verbatim). ROOT is the POSIX "/" only.
    check("bare drive -> (unparsed)",
          cl.lane_key(b"Primary working directory: D:\\\\")[0] == cl.UNPARSED, "")
    check("posix root", cl.lane_key(b"Primary working directory: /")[0] == cl.ROOT, "")

    # 6. no marker is None
    key, cc = cl.lane_key(b'{"model":"gpt-6.1-sol","messages":[]}')
    check("no marker -> (None, False)", (key, cc) == (None, False), f"got {(key, cc)!r}")

    # 7. bytes and str agree
    body = b"Primary working directory: d:\\\\dev\\\\stage-2 (bis)"
    check("str and bytes agree",
          cl.lane_key(body) == cl.lane_key(body.decode("utf-8")) == ("stage-2 (bis)", True),
          f"{cl.lane_key(body)!r} vs {cl.lane_key(body.decode('utf-8'))!r}")

    # 8. a real leaf ending in ')' keeps it
    key, _ = cl.lane_key(b"Primary working directory: d:\\\\dev\\\\stage-2 (bis)")
    check("legitimate ')' kept", key == "stage-2 (bis)", f"got {key!r}")


    # 9. #1453 — the FOUR measured forms that minted a lane on the 02/12 archive.
    # Reproduced on synthetic bodies from the 05/12 comment of #1452 (9/9 there).
    # A request body is built here: a REAL preamble (LF-terminated) first, then a
    # quoted text that comes AFTER it, so "last marker wins" hands the parser the
    # quoted fragment — exactly what the corpus holds.
    def _body(last_text):
        real = "Primary working directory: d:\\dev\\real-lane\n"
        return json.dumps({"system": real,
                           "messages": [{"role": "user", "content": last_text}]},
                          ensure_ascii=False).encode("utf-8")


    _QUOTED = (
        # form 1 (26 reqs on 02/12): the first char after unescaping is a LONE
        # backslash; ABSOLUTE used to accept it, and the leaf was `s*([^`.
        ("{0,N} bound",
         'r"Primary working directory:\\s*([^\\\\"\\\\\\n]{0,999})"'),
        # form 2 (3 reqs): same leading backslash; the `[\\r\\n]` tail became the
        # last path segment, so the lane was `n]`.
        ("[\\r\\n] tail",
         'cwd_map = re.compile(r"Primary working directory:\\s*(.+?)[\\r\\n]")'),
        # form 3 (43 reqs): the escaped `\\\\n` survives the unescape, the line
        # never gets its line feed, and the last segment is `n`.
        ("escaped \\\\n tail",
         'm = re.search(r"Primary working directory:\\s*(.+?)\\\\n", text)'),
    )
    for _name, _text in _QUOTED:
        _key, _cc = cl.lane_key(_body(_text))
        check(f"quoted regex source -> (unparsed) [{_name}]",
              (_key, _cc) == (cl.UNPARSED, True), f"got {(_key, _cc)!r}")

    # form 4 (15 reqs): a REAL marker line terminated by CRLF. `marker_line`
    # unescaped `\n`, `\t` and `\"` but not `\r`, so the CR survived as a
    # backslash + `r` and became the lane `r` — with and without `(was ...)`.
    for _name, _text in (
        ("with the (was ...) suffix",
         "Primary working directory: e:\\dev\\crlf-lane (was f:\\dev\\old-lane)\r\n"),
        ("without it", "Primary working directory: e:\\dev\\crlf-lane\r\n"),
    ):
        _key, _cc = cl.lane_key(_body(_text))
        check(f"CRLF-terminated marker -> its directory [{_name}]",
              (_key, _cc) == ("crlf-lane", True), f"got {(_key, _cc)!r}")

    # 10. #1452 AC4, the FIFTH form met on live traffic (ai-01's comment of
    # 05/12: 20 requests on po-2025 between 21 and 22Z). A body quoting the
    # documentation example makes `<lane-workspace>` a lane. Same fixture as
    # items 9: a real preamble first, the quoted example last.
    for _name, _text in (
        ("the documentation example, with the (was ...) suffix",
         "Primary working directory: d:\\dev\\<lane-workspace> "
         "(was c:\\dev\\<lane-workspace>)\n"),
        ("the live shape, no suffix",
         "Primary working directory: d:\\dev\\<lane-workspace>\n"),
        ("a POSIX example",
         "Primary working directory: /home/dev/<lane-workspace>\n"),
    ):
        _key, _cc = cl.lane_key(_body(_text))
        check(f"angle-bracket example -> (unparsed) [{_name}]",
              (_key, _cc) == (cl.UNPARSED, True), f"got {(_key, _cc)!r}")
    # The guard is on the PATH, not on the line: a real directory keeps its
    # leaf even in a body that contains other text.
    _key, _cc = cl.lane_key(b"Primary working directory: g:\\\\Mon Drive\\\\alpha-lane")
    check("a real path with no angle bracket keeps its leaf",
          (_key, _cc) == ("alpha-lane", True), f"got {(_key, _cc)!r}")
    bad = [c for c in CHECKS if not c[1]]
    print(f"{len(CHECKS) - len(bad)}/{len(CHECKS)} pins pass")
    assert not bad, "%d/%d pins failed: %s" % (
        len(bad), len(CHECKS), ", ".join(c[0] for c in bad))


if __name__ == "__main__":
    test_cwd_lane_pins()
