#!/usr/bin/env python3
r"""Pins for compaction-census.py --per-session — the THRASH predicate and its floor.

The defect this file exists against (ai-01 CR on #1433) was not a crash: the
census *ran fine* and produced a plausible table. A request still in flight has
no captured response, so its prompt was 0, and `min(stretch)` at the top of a
stretch reported **floor 0** for the whole session — every such session looked
cheap. A compaction retried after a failed attempt was counted once per attempt,
so the rate doubled.

So the pins are a boundary table on BOTH sides of each clause, plus the two
zero-prompt shapes. All fixtures are SYNTHETIC (2026-11-05 dates, tiny token
counts); no measured console or capture value is reproduced here.

Run standalone:  python scripts/tests/test_compaction_census.py
Or under pytest: pytest scripts/tests/test_compaction_census.py
"""

import importlib.util
import io
import json
import os
import pathlib
import subprocess
import sys
import tempfile

try:
    sys.stdout.reconfigure(encoding="utf-8")
except (AttributeError, OSError, ValueError):
    pass

_HERE = os.path.dirname(os.path.abspath(__file__))
_SCRIPT = os.path.join(_HERE, "..", "compaction-census.py")
_SPEC = importlib.util.spec_from_file_location("compaction_census", _SCRIPT)
cc = importlib.util.module_from_spec(_SPEC)
_SPEC.loader.exec_module(cc)

FAILS = []
INSTR = "Your task is to create a summary of the conversation so far. Do not call any tools."
DAY = "2026-11-05"


def check(name, cond, detail=""):
    if cond:
        print(f"  ok   {name}")
    else:
        print(f"  FAIL {name} {detail}")
        FAILS.append(name)


def u(text):
    return {"role": "user", "content": [{"type": "text", "text": text}]}


A = {"role": "assistant", "content": [{"type": "text", "text": "ok"}]}


class Corpus:
    """One capture directory; reqN is global per corpus, as the hub's counter is."""

    def __init__(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.dir = self._tmp.name
        self.n = 0

    def request(self, hhmm, sid="aaaaaaaa", compaction=False):
        """Write a request file; returns its (pid, reqN) so a response can join it."""
        self.n += 1
        msgs = [u("hello"), A, u(INSTR)] if compaction else [u("hello")]
        name = f"req-1-{self.n}-{DAY}T{hhmm}-00-000Z-x.json"
        with open(os.path.join(self.dir, name), "w", encoding="utf-8") as f:
            json.dump({"machine": "m1", "model": "claude-opus-5-5", "body": {
                "metadata": {"user_id": json.dumps({"session_id": sid + "-0000"})},
                "messages": msgs}}, f)
        return self.n

    def response(self, n, hhmm, prompt, out=5):
        """A response joining (1, n): prompt is input+cache_read, as the census prices it."""
        name = f"resp-1-r{n}-{DAY}T{hhmm}-000Z-native-x.sse"   # hhmm = "12-00-04" (full HH-MM-SS)
        rows = [{"type": "message_start", "message": {"usage": {"input_tokens": 10,
                                                                "cache_read_input_tokens": prompt - 10}}},
                {"type": "message_delta", "usage": {"output_tokens": out}}]
        with open(os.path.join(self.dir, name), "w", encoding="utf-8") as f:
            for o in rows:
                f.write("data: " + json.dumps(o) + "\n\n")

    def run(self, min_req=3, since=f"{DAY}T00-00-00", until="2026-11-06T00-00-00"):
        buf = io.StringIO()
        cc.per_session(self.dir, since, until, min_req=min_req, out=buf)
        return buf.getvalue()

    def close(self):
        self._tmp.cleanup()


def _line(txt, sid):
    for line in txt.splitlines():
        if (" " + sid + " ") in line:
            return line
    raise AssertionError(f"session {sid} absent de la sortie:\n{txt}")


def _thrash(txt, sid):
    return "THRASH" in _line(txt, sid)


def _sat(txt, sid):
    # the header line carries the legend ("SAT = >=75%"), the session line the flag
    return _line(txt, sid).rstrip().endswith("SAT") or " SAT " in _line(txt, sid)


def test_ncomp_boundary():
    """`ncomp >= 2`: one compaction at 2/h is NOT thrashing; the second one flips it."""
    c = Corpus()
    try:
        n = c.request("12-00", "aaaaaaa1", compaction=True)
        c.response(n, "12-00-04", 1000, 50)
        for hh in ("12-10", "12-20"):
            n = c.request(hh, "aaaaaaa1")
            c.response(n, "12-10-04" if hh == "12-10" else "12-20-04", 400)
        txt = c.run(min_req=3)
        check("1 compaction, rate 2.0/h, 3 req -> pas THRASH", _thrash(txt, "aaaaaaa1") is False)

        n = c.request("12-30", "aaaaaaa1", compaction=True)
        c.response(n, "12-30-04", 1000, 50)
        c.response(c.request("12-40", "aaaaaaa1"), "12-40-04", 400)
        txt = c.run(min_req=3)
        check("2 compactions, rate 2.5/h -> THRASH", _thrash(txt, "aaaaaaa1") is True)
    finally:
        c.close()


def test_rate_boundary():
    """`rate >= 1.0/h`: 2 compactions over a 2 h span IS thrashing; 2 h 2 min is not."""
    c = Corpus()
    try:
        # span 12:00 -> 14:00 = exactly 2.0 h, 2 compactions -> rate 1.00
        n = c.request("12-00", "aaaaaaa2", compaction=True)
        c.response(n, "12-00-04", 1000, 50)
        c.response(c.request("12-30", "aaaaaaa2"), "12-30-04", 400)
        n = c.request("14-00", "aaaaaaa2", compaction=True)
        c.response(n, "14-00-04", 1000, 50)
        txt = c.run(min_req=3)
        check("rate = 1.00/h (borne incluse) -> THRASH", _thrash(txt, "aaaaaaa2") is True)
        check("la ligne porte rate=1.00/h", "rate=1.00/h" in txt, txt)

        # same shape, last request 2 min later -> span 2.033 h -> rate 0.98
        c.response(c.request("14-02", "aaaaaaa2"), "14-02-04", 400)
        txt = c.run(min_req=3)
        check("rate = 0.98/h -> pas THRASH", _thrash(txt, "aaaaaaa2") is False)
        check("la ligne porte rate=0.98/h", "rate=0.98/h" in txt, txt)
    finally:
        c.close()


def test_min_req_boundary():
    """`n >= min_req` counts PRICED requests: 2 against min_req 3 is out, 3 is in."""
    c = Corpus()
    try:
        n = c.request("12-00", "aaaaaaa3", compaction=True)
        c.response(n, "12-00-04", 1000, 50)
        n = c.request("12-10", "aaaaaaa3", compaction=True)
        c.response(n, "12-10-04", 1000, 50)
        c.response(c.request("12-20", "aaaaaaa3"), "12-20-04", 400)
        check("3 req, min_req=3 -> THRASH", _thrash(c.run(min_req=3), "aaaaaaa3") is True)
        check("3 req, min_req=4 -> pas THRASH", _thrash(c.run(min_req=4), "aaaaaaa3") is False)
    finally:
        c.close()


def test_response_less_request_does_not_zero_the_floor():
    """The CR defect: an in-flight request (prompt 0) pulled min() to 0 for the stretch."""
    c = Corpus()
    try:
        n = c.request("12-00", "aaaaaaa4", compaction=True)
        c.response(n, "12-00-04", 1000, 50)
        c.response(c.request("12-10", "aaaaaaa4"), "12-10-04", 400)
        c.request("12-20", "aaaaaaa4")                       # sent, response never captured
        txt = c.run(min_req=1)
        check("floor = 400 (le prix le plus bas MESURÉ), pas 0", "floor=    400" in txt, txt)
        check("floor_cost = 400 x 1 seule requête appariée", "floor_cost=       400" in txt, txt)
        check("la requête en vol est déclarée, pas comptée", "req=    2 u=1" in txt, txt)
        check("le TOTAL déclare l'exclusion", "unpriced_requests=1" in txt, txt)
    finally:
        c.close()


def test_relaunched_compaction_counts_once():
    """A compaction with no response, relaunched, is ONE event — the rate must not double."""
    c = Corpus()
    try:
        c.request("12-00", "aaaaaaa5", compaction=True)      # attempt 1: no response
        n = c.request("12-02", "aaaaaaa5", compaction=True)  # attempt 2: answered
        c.response(n, "12-02-04", 1000, 50)
        c.response(c.request("12-10", "aaaaaaa5"), "12-10-04", 400)
        txt = c.run(min_req=1)
        check("comp=  1 (la tentative sans réponse n'est pas un événement)", "comp=  1 ucomp=1" in txt, txt)
        check("comp_cost = 1050, pas 1050 + une tentative non tarifable",
              "comp_cost=     1050" in txt, txt)
        check("le TOTAL ne compte pas la compaction non tarifée", "unpriced_compactions=1" in txt, txt)
        check("compactions=1 au TOTAL", "TOTAL compactions=1 " in txt, txt)
    finally:
        c.close()


def test_band_is_the_free_context_between_two_compactions():
    """band = peak - floor, the context a session really had; fl% >= 75 is saturation."""
    c = Corpus()
    try:
        # after the compaction the session sits at 1000 and grows to 1200
        # -> band 200, fl% 83 -> SAT
        n = c.request("12-00", "aaaaaaa6", compaction=True)
        c.response(n, "12-00-04", 1000, 50)
        c.response(c.request("12-10", "aaaaaaa6"), "12-10-04", 1000)
        c.response(c.request("12-20", "aaaaaaa6"), "12-20-04", 1200)
        txt = c.run(min_req=1)
        check("band = peak - floor = 200", "band=    200" in txt, txt)
        check("fl% = 83", "fl%= 83" in txt, txt)
        check("la saturation est nommée SAT", _sat(txt, "aaaaaaa6") is True, txt)
        check("le TOTAL compte la saturation", "sessions_saturated=1" in txt, txt)
    finally:
        c.close()


def test_band_wide_is_not_saturated():
    """The other side: a small floor against a big peak is a healthy band, no SAT."""
    c = Corpus()
    try:
        n = c.request("12-00", "aaaaaaa7", compaction=True)
        c.response(n, "12-00-04", 1000, 50)
        c.response(c.request("12-10", "aaaaaaa7"), "12-10-04", 400)
        c.response(c.request("12-20", "aaaaaaa7"), "12-20-04", 1200)
        txt = c.run(min_req=1)
        check("band = 800", "band=    800" in txt, txt)
        check("fl% = 33 -> pas SAT", "fl%= 33" in txt and _sat(txt, "aaaaaaa7") is False, txt)
        check("sessions_saturated=0", "sessions_saturated=0" in txt, txt)
    finally:
        c.close()


def test_selftest_alias_is_wired():
    """#1410 runs `--selftest`; argparse must accept it and run the same pins."""
    r = subprocess.run([sys.executable, "-I", _SCRIPT, "--selftest"],
                       capture_output=True, text=True, encoding="utf-8",
                       errors="replace", timeout=120)
    check("--selftest sort 0", r.returncode == 0, r.stderr[-400:])
    check("--selftest imprime self-test OK", "self-test OK" in r.stdout, r.stdout[-200:])


def _cli(*args, timeout=180):
    """Run the script the way a reader does: as a PROCESS, not as an import."""
    return subprocess.run([sys.executable, "-I", _SCRIPT, *args],
                          capture_output=True, text=True, encoding="utf-8",
                          errors="replace", timeout=timeout)


def _flag(txt, sid, word):
    """True/False when the session line is there, None when the session is ABSENT."""
    for line in txt.splitlines():
        if line.startswith("PER-SESSION"):
            continue
        if (" " + sid + " ") in line:
            return word in line
    return None


def test_cli_per_session_dispatch_is_pinned():
    """The mode's ENTRY POINT is pinned, as a process.

    The CR's surviving mutant deleted the `--per-session` dispatch in main():
    the CLI then printed the CENSUS table, every other pin still passed (they
    all called per_session() in-process), and CI stayed green. Only a
    subprocess can see that the dispatch is gone.
    """
    c = Corpus()
    try:
        n = c.request("12-00", "aaaaaa11", compaction=True)
        c.response(n, "12-00-04", 1000, 50)
        c.response(c.request("12-10", "aaaaaa11"), "12-10-04", 400)
        base = (c.dir, f"{DAY}T00-00-00", "2026-11-06T00-00-00")
        r = _cli(*base, "--per-session")
        check("--per-session sort 0", r.returncode == 0, r.stderr[-400:])
        check("--per-session imprime l'en-tête PER-SESSION", "PER-SESSION" in r.stdout, r.stdout[-400:])
        check("--per-session n'imprime PAS la sortie census", "req files" not in r.stdout, r.stdout[-400:])
        plain = _cli(*base)
        check("sans --per-session : la sortie census", "req files" in plain.stdout, plain.stdout[-300:])
        check("sans --per-session : PAS l'en-tête PER-SESSION", "PER-SESSION" not in plain.stdout, plain.stdout[-300:])
    finally:
        c.close()


def test_cli_min_req_flag_is_pinned():
    """`--min-req` is the threshold the CLI applies — the CR's mutant replaced
    `args.min_req` by a constant 3 and every in-process pin missed it."""
    c = Corpus()
    try:
        n = c.request("12-00", "aaaaaa12", compaction=True)
        c.response(n, "12-00-04", 1000, 50)
        n = c.request("12-10", "aaaaaa12", compaction=True)
        c.response(n, "12-10-04", 1000, 50)
        c.response(c.request("12-20", "aaaaaa12"), "12-20-04", 400)
        base = (c.dir, f"{DAY}T00-00-00", "2026-11-06T00-00-00", "--per-session")
        r3 = _cli(*base, "--min-req", "3")
        r4 = _cli(*base, "--min-req", "4")
        check("--min-req 3 : 3 requêtes payées -> THRASH",
              r3.returncode == 0 and _flag(r3.stdout, "aaaaaa12", "THRASH") is True,
              (r3.stdout + r3.stderr)[-400:])
        check("--min-req 4 : 3 requêtes payées -> PAS THRASH",
              r4.returncode == 0 and _flag(r4.stdout, "aaaaaa12", "THRASH") is False,
              (r4.stdout + r4.stderr)[-400:])
    finally:
        c.close()


def test_zero_span_session_has_no_rate():
    """Two requests in the SAME second plus one compaction: the span is zero, so
    the rate is undefined. The old guard printed 1000000000.00/h.

    The pin runs the CLI: dropping the guard must turn it RED — a
    ZeroDivisionError has to be VISIBLE, not a silent wrong number.
    """
    c = Corpus()
    try:
        n = c.request("12-00", "aaaaaa13", compaction=True)
        c.response(n, "12-00-04", 1000, 50)
        n = c.request("12-00", "aaaaaa13", compaction=True)   # the very same second
        c.response(n, "12-00-04", 1000, 50)
        c.response(c.request("12-00", "aaaaaa13"), "12-00-04", 400)
        r = _cli(c.dir, f"{DAY}T00-00-00", "2026-11-06T00-00-00", "--per-session")
        check("span nul : le script sort 0 (pas de ZeroDivisionError)", r.returncode == 0, r.stderr[-400:])
        check("span nul : le taux est n/a", "rate=n/a" in r.stdout, r.stdout[-400:])
        check("span nul : pas de THRASH", _flag(r.stdout, "aaaaaa13", "THRASH") is False, r.stdout[-400:])
    finally:
        c.close()


def test_missing_captures_dir_exits_2():
    """A capture dir that is not there is a READ failure (exit 2, one line),
    not a traceback — the sibling #1372's convention."""
    missing = os.path.join(tempfile.gettempdir(), "compaction-census-absent-dir")
    r = _cli(missing, f"{DAY}T00-00-00", "2026-11-06T00-00-00")
    check("répertoire absent : exit 2", r.returncode == 2, f"rc={r.returncode} {(r.stderr or '')[-300:]}")
    check("répertoire absent : une ligne, pas de traceback",
          "Traceback" not in (r.stderr or "") and (r.stderr or "").strip().count("\n") == 0,
          (r.stderr or "")[-400:])


def main():
    cases = [value for name, value in sorted(globals().items()) if name.startswith("test_")]
    for case in cases:
        print(f"\n{case.__name__}")
        case()
    print()
    if FAILS:
        print(f"{len(FAILS)} pin(s) rouge(s): {', '.join(FAILS)}")
        return 1
    print(f"{len(cases)} cas, tous verts.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
