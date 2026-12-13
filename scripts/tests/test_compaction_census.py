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

The #1433 follow-ups are pinned the same way: an anonymous request never earns
a verdict (`nosid#N`), the SAT threshold is ONE constant for the row and the
TOTAL, floor/peak/band describe the stretch AFTER the last compaction only,
the rate counts priced compactions only, the cost split stays separable, the
CLI default is 30, and the grouping key is (machine, session).

#1680 adds the model axis: a sub-agent shares the parent's `metadata.user_id`
with another model and a much smaller prompt, and left in the stretch it set
the floor to its own prompt. The row is the DOMINANT model's, the set-aside
requests are counted (`minor=` / `sub=`), and a session whose every request is
flagged keeps them all (`allsub=`) instead of printing empty.

#1688 keeps the two axes apart: the ROW is the dominant model's, the TOTAL's two
`share_of_window_*` ratios divide by every priced request of the window. ONE
`minor=` request turns them red on the narrower denominator, and the plain
census (`--denominator`) totals the same window by another code path.

`check()` RAISES on failure: pytest imports the test functions and never runs
`main()`, so a non-raising check left every mutant green under pytest.

Run standalone:  python scripts/tests/test_compaction_census.py
Or under pytest: pytest scripts/tests/test_compaction_census.py
"""

import importlib.util
import io
import json
import os
import pathlib
import re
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
    """RAISES on failure: a check that only appends to FAILS is green under pytest.

    #1433's merge review measured it: 28 mutants, 8 survived, and under pytest
    EVERY mutant read `12 passed` — pytest imports the test functions and never
    runs `main()`, so a non-raising check cannot turn a pytest leg red.
    """
    if cond:
        print(f"  ok   {name}")
    else:
        print(f"  FAIL {name} {detail}")
        FAILS.append(name)
        raise AssertionError(f"{name} {detail}")


def u(text):
    return {"role": "user", "content": [{"type": "text", "text": text}]}


A = {"role": "assistant", "content": [{"type": "text", "text": "ok"}]}


class Corpus:
    """One capture directory; reqN is global per corpus, as the hub's counter is."""

    def __init__(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.dir = self._tmp.name
        self.n = 0

    def request(self, hhmm, sid="aaaaaaaa", compaction=False, machine="m1",
                model="claude-opus-5-5", sub=None):
        """Write a request file; returns its (pid, reqN) so a response can join it.

        `sid=None` writes NO `metadata.user_id`: the request carries no session
        identity at all (the `nosid` shape of #1433 follow-up 1).
        `model` is the request's own model (#1680: a sub-agent's differs).
        `sub` writes the `x-anthropic-billing-header:` system segment the shared
        predicate reads: True carries `cc_is_subagent=true`, False is the header
        WITHOUT the flag (a proven main turn), None writes no header at all
        (unknown — never guessed as a sub-agent).
        """
        self.n += 1
        msgs = [u("hello"), A, u(INSTR)] if compaction else [u("hello")]
        body = {"messages": msgs}
        if sid is not None:
            body["metadata"] = {"user_id": json.dumps({"session_id": sid + "-0000"})}
        if sub is not None:
            hdr = " x-anthropic-billing-header: cc_version=2.1.330"
            if sub:
                hdr += ";cc_is_subagent=true"
            body["system"] = [{"type": "text", "text": "You are a coding agent." + hdr}]
        name = f"req-1-{self.n}-{DAY}T{hhmm}-00-000Z-x.json"
        with open(os.path.join(self.dir, name), "w", encoding="utf-8") as f:
            json.dump({"machine": machine, "model": model, "body": body}, f)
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


def test_nosid_requests_never_merge_into_a_verdict():
    """#1433 follow-up 1: two quiet sessions with NO user_id must not merge.

    Merged (the bare `nosid` key), the two one-compaction sessions read
    `comp=2 rate=1.50/h ... THRASH` — a verdict on a session that does not
    exist. Split on the idle gap, each is `comp=1` and neither is THRASH.
    """
    c = Corpus()
    try:
        n = c.request("12-00", sid=None, compaction=True)
        c.response(n, "12-00-04", 1000, 50)
        for hh in ("12-10", "12-20"):
            c.response(c.request(hh, sid=None), hh + "-04", 400)
        # 40 min of silence: past NOSID_CHAIN_GAP_S -> a second anonymous chain
        n = c.request("13-00", sid=None, compaction=True)
        c.response(n, "13-00-04", 1000, 50)
        for hh in ("13-10", "13-20"):
            c.response(c.request(hh, sid=None), hh + "-04", 400)
        txt = c.run(min_req=3)
        check("nosid#1 = une seule compaction", "comp=  1 " in _line(txt, "nosid#1"), txt)
        check("nosid#2 = une seule compaction", "comp=  1 " in _line(txt, "nosid#2"), txt)
        check("aucune ligne nosid n'est THRASH",
              _thrash(txt, "nosid#1") is False and _thrash(txt, "nosid#2") is False, txt)
        check("sessions_thrashing=0", "sessions_thrashing=0" in txt, txt)
        check("les deux compactions restent comptées", "TOTAL compactions=2 " in txt, txt)
        check("la légende déclare la borne basse", "lower bound" in txt, txt)

        # The DECLARED limit: two anonymous clients interleaving inside one gap
        # stay one chain. Pinned so a move to per-request keying is deliberate.
        c2 = Corpus()
        try:
            n = c2.request("14-00", sid=None, compaction=True)
            c2.response(n, "14-00-04", 1000, 50)
            c2.response(c2.request("14-05", sid=None), "14-05-04", 400)
            txt2 = c2.run(min_req=1)
            check("dans un même gap : une seule chaîne, et c'est ce qui est dit",
                  txt2.count("nosid#") >= 1 and "nosid#2" not in txt2, txt2)
        finally:
            c2.close()
    finally:
        c.close()


def test_sat_threshold_is_one_constant():
    """#1433 follow-up 2: fl% 0.75 is the boundary, and the row flag and the TOTAL agree.

    Three sessions at 0.74 / 0.75 / 0.76: exactly the two last are SAT, and
    `sessions_saturated=2`. Mutating ONE of the two copies of the threshold makes
    the row and the TOTAL disagree -> red.
    """
    c = Corpus()
    try:
        for sid, fl in (("aaaaaa21", 740), ("aaaaaa22", 750), ("aaaaaa23", 760)):
            n = c.request("12-00", sid, compaction=True)
            c.response(n, "12-00-04", 1000, 50)
            c.response(c.request("12-10", sid), "12-10-04", fl)
            c.response(c.request("12-20", sid), "12-20-04", 1000)
        txt = c.run(min_req=1)
        check("fl% 74 -> pas SAT", _sat(txt, "aaaaaa21") is False, _line(txt, "aaaaaa21"))
        check("fl% 75 -> SAT (borne incluse)", _sat(txt, "aaaaaa22") is True, _line(txt, "aaaaaa22"))
        check("fl% 76 -> SAT", _sat(txt, "aaaaaa23") is True, _line(txt, "aaaaaa23"))
        check("le TOTAL compte exactement les deux", "sessions_saturated=2" in txt, txt)
        check("la légende porte le seuil", "SAT = >=75%" in txt, txt)
    finally:
        c.close()


def test_last_stretch_is_the_one_after_the_last_compaction():
    """#1433 follow-up 3: an EARLIER stretch is not the floor the last compaction installed.

    comp@12:00 + requests 400/500 + comp@13:00 and nothing after: the old code
    printed `floor=400`, an earlier stretch, under a header claiming "the last".
    Now the three print `-`, while floor_cost still sums every stretch.
    """
    c = Corpus()
    try:
        n = c.request("12-00", "aaaaaa31", compaction=True)
        c.response(n, "12-00-04", 1000, 50)
        c.response(c.request("12-10", "aaaaaa31"), "12-10-04", 400)
        c.response(c.request("12-20", "aaaaaa31"), "12-20-04", 500)
        n = c.request("13-00", "aaaaaa31", compaction=True)
        c.response(n, "13-00-04", 1000, 50)
        line = _line(c.run(min_req=1), "aaaaaa31")
        check("floor non mesuré après la dernière compaction -> `-`", "floor=      -" in line, line)
        check("peak `-`", "peak=      -" in line, line)
        check("band `-`", "band=      -" in line, line)
        check("fl% `-`", "fl%=  -" in line, line)
        check("pas de SAT sur une queue non mesurée", "SAT" not in line, line)
        check("floor_cost somme quand même les stretches", "floor_cost=       800" in line, line)

        # Control: a priced stretch after the last compaction -> THAT is the floor,
        # and it replaces the earlier 400 rather than being averaged with it.
        c.response(c.request("13-10", "aaaaaa31"), "13-10-04", 700)
        c.response(c.request("13-20", "aaaaaa31"), "13-20-04", 1000)
        line = _line(c.run(min_req=1), "aaaaaa31")
        check("la queue mesurée donne floor=700, pas 400", "floor=    700" in line, line)
        check("et fl% revient à 70", "fl%= 70" in line, line)
        check("band = 1000 - 700", "band=    300" in line, line)
    finally:
        c.close()


def test_rate_numerator_counts_priced_compactions_only():
    """#1433 follow-up 4: an unanswered compaction must not inflate the rate.

    ONE priced compaction over 1.167 h is 0.86/h; counting the failed attempt
    too would print 1.71/h.
    """
    c = Corpus()
    try:
        c.request("12-00", "aaaaaa41", compaction=True)       # attempt 1: no response
        n = c.request("12-02", "aaaaaa41", compaction=True)
        c.response(n, "12-02-04", 1000, 50)
        c.response(c.request("12-10", "aaaaaa41"), "12-10-04", 400)
        c.response(c.request("13-10", "aaaaaa41"), "13-10-04", 400)
        line = _line(c.run(min_req=1), "aaaaaa41")
        check("rate = 1 compaction payée / 1.167 h = 0.86/h", "rate=0.86/h" in line, line)
        check("pas 1.71/h", "rate=1.71/h" not in line, line)
    finally:
        c.close()


def test_cost_split_prompt_against_output():
    """#1433 follow-up 4: the two halves of what a compaction pays stay separable."""
    c = Corpus()
    try:
        for hh in ("12-00", "12-30"):
            n = c.request(hh, "aaaaaa51", compaction=True)
            c.response(n, hh + "-04", 1000, 50)
        c.response(c.request("13-00", "aaaaaa51"), "13-00-04", 400)
        txt = c.run(min_req=1)
        check("paid_by_compactions=2100", "paid_by_compactions=2100" in txt, txt)
        check("dont prompt=2000", "paid_by_compactions_prompt=2000" in txt, txt)
        check("dont output=100", "paid_by_compactions_output=100" in txt, txt)
    finally:
        c.close()


def test_min_req_default_is_30():
    """#1433 follow-up 4: the CLI default is 30 — not 3, not 31.

    30 priced requests qualify at the default; 29 do not (but do at --min-req 29).
    """
    c = Corpus()
    try:
        def session(sid, filler):
            n = c.request("12-00", sid, compaction=True)
            c.response(n, "12-00-04", 1000, 50)
            for i in range(filler):
                c.response(c.request("12-30", sid), "12-30-04", 400)
            n = c.request("13-30", sid, compaction=True)
            c.response(n, "13-30-04", 1000, 50)
        session("aaaaaa61", 28)   # 2 compactions + 28 = 30 priced requests
        session("aaaaaa62", 27)   # 29
        base = (c.dir, f"{DAY}T00-00-00", "2026-11-06T00-00-00", "--per-session")
        r = _cli(*base)
        check("30 requêtes payées -> THRASH au défaut",
              r.returncode == 0 and _flag(r.stdout, "aaaaaa61", "THRASH") is True,
              (r.stdout + r.stderr)[-400:])
        check("29 requêtes payées -> pas THRASH au défaut",
              r.returncode == 0 and _flag(r.stdout, "aaaaaa62", "THRASH") is False,
              (r.stdout + r.stderr)[-400:])
        r29 = _cli(*base, "--min-req", "29")
        check("le même 29 -> THRASH à --min-req 29",
              _flag(r29.stdout, "aaaaaa62", "THRASH") is True, (r29.stdout + r29.stderr)[-400:])
    finally:
        c.close()


def test_dominant_model_floor_ignores_a_subagent():
    """#1680: a sub-agent shares the parent's `user_id`, not its model — nor its floor.

    Measured 12/12 on myia-po-2024:CoursIA-3 (525e38bf): the census printed
    `floor= 46 7xx` for an Opus session whose Opus-only floor was 124 9xx —
    the sub-agent's request entered min(). Here: a compaction, ten Opus turns
    at 125k, ONE Sonnet turn at 47k, ONE FLAGGED Opus turn at 30k. Unfiltered,
    min() takes 30000; with the flag alone, 47000; the dominant model's floor
    is 125000. Both filters are pinned — dropping either turns a check red.
    """
    c = Corpus()
    try:
        n = c.request("12-00", "aaaaaa81", compaction=True)
        c.response(n, "12-00-04", 125000, 50)
        for i in range(10):
            hh = f"12-{10 + i}"
            c.response(c.request(hh, "aaaaaa81"), hh + "-04", 125000)
        n = c.request("12-40", "aaaaaa81", model="claude-sonnet-5-5")
        c.response(n, "12-40-04", 47000)
        n = c.request("12-45", "aaaaaa81", sub=True)
        c.response(n, "12-45-04", 30000)
        line = _line(c.run(min_req=1), "aaaaaa81")
        check("floor = celui du modele dominant (125000), ni 47000 ni 30000",
              "floor= 125000" in line, line)
        check("peak = 125000", "peak= 125000" in line, line)
        check("req ne compte que le modele dominant", "req=   11 " in line, line)
        check("les requetes ecartees sont comptees", "minor=1 sub=1" in line, line)
        check("la ligne garde son verdict de saturation", line.rstrip().endswith("SAT"), line)

        # Control: a MAIN turn (header PRESENT, flag absent) on the minority
        # model is still a minority model — the model axis does not need the flag.
        c2 = Corpus()
        try:
            n = c2.request("12-00", "aaaaaa82", compaction=True)
            c2.response(n, "12-00-04", 125000, 50)
            n = c2.request("12-10", "aaaaaa82")
            c2.response(n, "12-10-04", 125000)
            n = c2.request("12-20", "aaaaaa82", model="claude-sonnet-5-5", sub=False)
            c2.response(n, "12-20-04", 47000)
            line = _line(c2.run(min_req=1), "aaaaaa82")
            check("un tour principal d'un autre modele est minor=1", "minor=1" in line and " sub=" not in line, line)
            check("et il ne pose pas le plancher", "floor= 125000" in line, line)
        finally:
            c2.close()

        # Fallback: EVERY priced request flagged (a cron session whose traffic is
        # all sub-agents). The flag names no sub-agent relative to anything; the
        # row keeps them all and says `allsub=`, rather than print an empty one.
        c3 = Corpus()
        try:
            n = c3.request("12-00", "aaaaaa83", compaction=True, sub=True)
            c3.response(n, "12-00-04", 125000, 50)
            for hh in ("12-10", "12-20"):
                n = c3.request(hh, "aaaaaa83", sub=True)
                c3.response(n, hh + "-04", 1000)
            line = _line(c3.run(min_req=1), "aaaaaa83")
            check("tout sous-agent : la ligne existe", "req=    3 " in line, line)
            check("tout sous-agent : elle est declaree allsub=3", "allsub=3" in line, line)
            check("tout sous-agent : plancher mesure sur la population reelle",
                  "floor=   1000" in line, line)
        finally:
            c3.close()
    finally:
        c.close()


def test_total_shares_divide_by_the_whole_window():
    """#1688: the TOTAL's two ratios divide by EVERY priced request of the window.

    #1683 made the row the dominant model's, and let the TOTAL's denominators
    shrink with it: a `minor=` request is set aside for the FLOOR, but it was
    still paid in the window. Here: one compaction at 1000, one Opus turn at
    400, ONE Sonnet turn at 47000 with a 900-token answer. The window is 48400
    prompt / 955 output tokens; the dominant model's traffic alone is 1400 /
    55. On that narrower denominator the two shares read 100.0% and 90.9% -
    the checks below are red there; over the window they are 1400/48400 and
    50/955.
    """
    c = Corpus()
    try:
        n = c.request("12-00", "aaaaaa91", compaction=True)
        c.response(n, "12-00-04", 1000, 50)
        c.response(c.request("12-10", "aaaaaa91"), "12-10-04", 400)
        n = c.request("12-20", "aaaaaa91", model="claude-sonnet-5-5")
        c.response(n, "12-20-04", 47000, 900)
        txt = c.run(min_req=1)
        total = next(ln for ln in txt.splitlines() if ln.startswith("TOTAL"))
        check("part prompt = 1400 / 48400 = 2.9% (fenetre entiere)",
              "share_of_window_prompt=2.9%" in total, total)
        check("part output = 50 / 955 = 5.2%",
              "share_of_window_output=5.2%" in total, total)
        check("pas 100.0% (denominateur = trafic du modele dominant seul)",
              "share_of_window_prompt=100.0%" not in total, total)
        check("pas 90.9%", "share_of_window_output=90.9%" not in total, total)
        check("les denominateurs de la fenetre sont imprimes",
              "window_prompt=48400 window_output=955 " in total, total)
        check("et le trafic propre des lignes a cote",
              "dominant_prompt=1400 dominant_output=55 " in total, total)
        line = _line(txt, "aaaaaa91")
        check("la ligne reste celle du modele dominant : minor=1, total=1400",
              "minor=1" in line and re.search(r"total=\s+1400\b", line) is not None, line)
        legend = txt.splitlines()[0]
        check("la legende dit par quelle population chaque part divise",
              "divide by every PRICED request of the window" in legend, legend)

        # The figure IS the whole-window one, by the OTHER instrument: the plain
        # census totals every request of the window per served lane. Two sums,
        # two code paths, one number.
        buf = io.StringIO()
        cc.census(c.dir, f"{DAY}T00-00-00", "2026-11-06T00-00-00", True, out=buf)
        n_all = in_all = out_all = 0
        for ln in buf.getvalue().splitlines():
            m = re.search(r"all n=(\d+) in=(\d+) out=(\d+)", ln)
            if m:
                n_all, in_all, out_all = n_all + int(m[1]), in_all + int(m[2]), out_all + int(m[3])
        check("--denominator : 3 requetes payees dans la fenetre", n_all == 3, buf.getvalue())
        check("--denominator : prompt = window_prompt du TOTAL", in_all == 48400, buf.getvalue())
        check("--denominator : output = window_output du TOTAL", out_all == 955, buf.getvalue())
    finally:
        c.close()


def test_same_session_id_on_two_machines_is_two_rows():
    """#1433 follow-up 4: the grouping key is (machine, session), not the session.

    A hub sees several seats; one 8-hex id reused on two machines is two
    different conversations and must never be summed into one row.
    """
    c = Corpus()
    try:
        n = c.request("12-00", "aaaaaa71", compaction=True, machine="m1")
        c.response(n, "12-00-04", 1000, 50)
        c.response(c.request("12-10", "aaaaaa71", machine="m1"), "12-10-04", 400)
        n = c.request("12-20", "aaaaaa71", compaction=True, machine="m2")
        c.response(n, "12-20-04", 1000, 50)
        c.response(c.request("12-30", "aaaaaa71", machine="m2"), "12-30-04", 400)
        txt = c.run(min_req=1)
        rows = [ln for ln in txt.splitlines() if " aaaaaa71 " in ln]
        check("deux lignes, pas une", len(rows) == 2, "\n".join(rows))
        check("chacune porte sa machine", any("m1" in ln for ln in rows) and any("m2" in ln for ln in rows),
              "\n".join(rows))
        check("chacune comp=  1", all("comp=  1 " in ln for ln in rows), "\n".join(rows))
        check("sessions=2 dans l'en-tête", "sessions=2" in txt, txt)
    finally:
        c.close()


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
