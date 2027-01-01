#!/usr/bin/env python3
"""Self-executing pins for split-brain-content.py (#41).

The 2026-10-09 full run produced only a 0 — a verdict that exercises the
happy path but never proves the instrument can actually FIRE. This suite
embeds the missing positive control: a synthetic corpus where one session_id
genuinely hosts two concurrently-alive MAIN chains must be flagged
SPLIT-BRAIN?, and a sequential compaction restart in the same corpus must
stay clean (a sequential break is not a fork). Unit pins cover the
primitives each trap taught (T1/T2 harness removal is exercised end-to-end
by the corpus itself; T3/T4/T5/T6 have unit-level pins below).

Run: python scripts/tests/test_split_brain_content.py   (or under pytest)
"""
import importlib.util
import json
import os
import subprocess
import sys
import tempfile

_HERE = os.path.dirname(os.path.abspath(__file__))
_SCRIPT = os.path.join(_HERE, "..", "split-brain-content.py")

# #1186 -- the encoding contract: child bytes pinned to UTF-8 (PYTHONIOENCODING)
# and a reader that always asks for UTF-8 text with errors="replace". A reader
# with no encoding= decodes with the SEAT's locale, and a strict reader dies in
# subprocess' _readerthread on undecodable bytes (stdout=None, rc 0 -- #1175).
_CHILD_ENV = {**os.environ, "PYTHONIOENCODING": "utf-8"}


def run_child(argv, timeout=None):
    # No **kwargs on purpose: the static guard in
    # test_subprocess_encoding_contract.py skips an unverifiable spread, so
    # this call must stay literal for the guard to see it.
    p = subprocess.run(argv, capture_output=True, text=True,
                       encoding="utf-8", errors="replace",
                       env=_CHILD_ENV, timeout=timeout)
    p.stdout, p.stderr = p.stdout or "", p.stderr or ""
    return p

spec = importlib.util.spec_from_file_location("split_brain_content", _SCRIPT)
sbc = importlib.util.module_from_spec(spec)
spec.loader.exec_module(sbc)

FAILS = []


def check(name, cond, detail=""):
    """RAISES on failure (#1457): pytest collects test_* functions and never
    runs __main__, so a check that only appends to FAILS leaves the leg green
    whatever the code does. Same fix as #333/#378."""
    print("%s %s%s" % ("ok  " if cond else "FAIL", name, (" — " + detail) if detail else ""))
    if not cond:
        FAILS.append(name)
        raise AssertionError(("%s — %s" % (name, detail)) if detail else name)


# ---------------------------------------------------------------- fixtures

# Harness text shared by EVERY request (df=100% -> removed by document
# frequency). It carries a cc_version line WITHOUT the subagent flag, like
# the real fleet preamble.
HARNESS = "fleet preamble cc_version=2.1.300 (cli) x-init=1 injected every request"
DATE = "2026-10-10"
SID_FORK = "aaaaaaaa-1111-2222-3333-444444444444"
SID_CLEAN = "bbbbbbbb-1111-2222-3333-444444444444"


def req_json(sid, ts, segs, sub=False):
    """A capture-shaped request: harness + user segments, nested user_id."""
    harness = HARNESS
    if sub:
        # Real form (#1053): the flag rides the billing-header k=v segment,
        # not a bare append to the preamble.
        harness += (" x-anthropic-billing-header: cc_version=2.1.300;"
                    " cc_entrypoint=cli; cc_is_subagent=true;")
    msgs = [{"role": "user", "content": harness},
            {"role": "assistant", "content": "ok"}]
    for s in segs:
        msgs.append({"role": "user", "content": s})
        msgs.append({"role": "assistant", "content": "ok"})
    return {
        "ts": ts,
        "body": {
            "model": "claude-sonnet-5-5",
            "messages": msgs,
            "metadata": {"user_id": json.dumps({"session_id": sid})},
        },
    }


def fname(ts):
    # must match the script's glob: req-*-YYYYMMDD*.json
    return "req-%s-10.0.0.1-%s-direct.json" % (ts.replace("-", "").replace(":", ""), DATE)


def build_corpus(root):
    """Two sessions under one roof:
    - SID_FORK: MAIN chain A (10:00->10:40) + disjoint MAIN chain B
      (10:05->10:25) under the SAME session id = the real split-brain shape.
    - SID_CLEAN: chain A' (12:00->12:40) then a compaction restart chain C
      (13:00->13:20) — sequential, must NOT flag.
    """
    paths = []

    def emit(sid, t, segs):
        p = os.path.join(root, fname(t))
        with open(p, "w", encoding="utf-8") as fh:
            json.dump(req_json(sid, t, segs), fh)
        paths.append(p)

    def thread(base, tag, n):
        # cumulative: request i carries base + extras 0..i (append-only history)
        return [base + ["%s-extra %d" % (tag, k) for k in range(i + 1)] for i in range(n)]

    a_base = ["turn a %d" % i for i in range(8)]
    b_base = ["turn b %d" % i for i in range(8)]
    c_base = ["post-compact %d" % i for i in range(8)]

    for i, segs in enumerate(thread(a_base, "a", 8)):  # chain A: 10:00 -> 10:35
        emit(SID_FORK, "%sT10:%02d:00Z" % (DATE, i * 5), segs)
    # chain B: 10:03 -> 10:23, disjoint, INSIDE A's span (minutes offset so the
    # capture filenames — one per distinct ts — never collide with A's)
    for j, segs in enumerate(thread(b_base, "b", 5)):
        emit(SID_FORK, "%sT10:%02d:00Z" % (DATE, 3 + j * 5), segs)

    for i, segs in enumerate(thread(a_base, "a2", 8)):  # chain A': 12:00 -> 12:35
        emit(SID_CLEAN, "%sT12:%02d:00Z" % (DATE, i * 5), segs)
    for j, segs in enumerate(thread(c_base, "c", 5)):  # compaction C: 13:00 -> 13:20
        emit(SID_CLEAN, "%sT13:%02d:00Z" % (DATE, j * 5), segs)
    return paths


# ---------------------------------------------------------------- unit pins

def test_chain_append_only():
    cores = [[str(i) for i in range(8)],
             [str(i) for i in range(9)],
             [str(i) for i in range(11)]]
    chains = sbc.chain([("%sT10:0%d:00Z" % (DATE, i), c) for i, c in enumerate(cores)], 8)
    check("chain: append-only sequence yields ONE chain", len(chains) == 1 and len(chains[0]) == 3,
          "chains=%d" % len(chains))


def test_chain_disjoint_opens_second():
    a = [str(i) for i in range(8)]
    b = ["x%d" % i for i in range(8)]
    chains = sbc.chain([("%sT10:00:00Z" % DATE, a),
                        ("%sT10:05:00Z" % DATE, b),
                        ("%sT10:10:00Z" % DATE, a + ["more"]),
                        ("%sT10:15:00Z" % DATE, b + ["more"])], 8)
    check("chain: disjoint core opens a SECOND chain", len(chains) == 2,
          "chains=%d" % len(chains))


def test_chain_min_core_floor():
    shallow = [[str(i) for i in range(3)], [str(i) for i in range(4)]]
    chains = sbc.chain([("%sT10:0%d:00Z" % (DATE, i), c) for i, c in enumerate(shallow)], 8)
    check("chain: shallow cores (T3) are not chains", chains == [], "chains=%r" % (chains,))


def test_concurrent_overlap_vs_sequential():
    mk = lambda h, m: "%sT%s:%02d:00Z" % (DATE, h, m)
    live = [[(mk(10, 0), None), (mk(10, 40), None)],
            [(mk(10, 5), None), (mk(10, 25), None)]]
    seq = [[(mk(10, 0), None), (mk(10, 40), None)],
           [(mk(13, 0), None), (mk(13, 20), None)]]
    check("concurrent: overlapping spans pair", len(sbc.concurrent(live)) == 1)
    check("concurrent: sequential (compaction) does NOT pair", sbc.concurrent(seq) == [])


def test_is_subagent_segment_scoped():
    """#1053: the shared predicate decides — billing-header SEGMENT, last one
    wins, JSON key only when no segment exists. An echo of the bare literal
    (T4: the fleet's own CLAUDE.md quotes it, so it rides every claudish
    system prompt) has no marker and cannot vote."""
    hdr = "x-anthropic-billing-header: cc_version=2.1.300; cc_entrypoint=cli;"
    main = 'You are Claude Code.\n%s cc_workload=interactive;' % hdr
    sub = 'You are Claude Code.\n%s cc_workload=interactive; cc_is_subagent=true;' % hdr
    # PIN — echo alone -> not a sub-agent: the CLAUDE.md quote has no
    # billing marker, and the old line-scoped defense would have read the
    # same text as True when the echo sat inside the cc_version window.
    echo_only = ('cc_is_subagent=true is the leak signature, and it lives in '
                 'the request body, not stdout (fleet CLAUDE.md)')
    check("segment with flag -> sub", sbc.is_subagent(sub) is True)
    check("segment without flag -> main (proven)", sbc.is_subagent(main) is False)
    check("PIN: echo alone -> not a sub-agent", sbc.is_subagent(echo_only) is False)
    # Guard of the shared predicate: an EARLIER quoted segment (echo of a
    # real header inside the conversation) never overrides the true one,
    # which is serialized after messages.
    echo_then_main = ('user quoted "x-anthropic-billing-header: cc_is_subagent=true"\n'
                      + main)
    check("earlier echo overridden by later real segment",
          sbc.is_subagent(echo_then_main) is False)
    main_then_echo = (main + '\nuser quoted "x-anthropic-billing-header:'
                      ' cc_is_subagent=true"')
    # Last-wins is the #1051 semantics, inherited here: the real system
    # block serializes AFTER messages, so in a real capture the true header
    # is always the last one. A quote carrying the full marker AFTER the
    # true block cannot occur on the wire — this pins the semantics, not a
    # wire case.
    check("last segment wins (serialization-order trust, #1051)",
          sbc.is_subagent(main_then_echo) is True)


def test_user_segments_order():
    with tempfile.TemporaryDirectory() as tmp:
        p = os.path.join(tmp, "x.json")
        with open(p, "w", encoding="utf-8") as fh:
            json.dump(req_json(SID_FORK, "%sT10:00:00Z" % DATE, ["one", "two"]), fh)
        segs = sbc.user_segments(p)
        check("user_segments: harness + turns in order, assistant skipped",
              len(segs) == 3, "segs=%d" % len(segs))


def test_cache_control_not_hashed():
    # point 4, re-review #432: cache_control moves at every request, so the
    # same block must hash identically with and without it.
    base = {"type": "tool_result", "tool_use_id": "t1",
            "content": [{"type": "text", "text": "same block"}]}
    with_cc = dict(base, cache_control={"type": "ephemeral"})
    d1 = {"body": {"messages": [{"role": "user", "content": [base]}]}}
    d2 = {"body": {"messages": [{"role": "user", "content": [with_cc]}]}}
    check("hash: cache_control does NOT change a block's hash",
          sbc.segments_of(d1) == sbc.segments_of(d2) and len(sbc.segments_of(d1)) == 1)


# ------------------------------------------------- end-to-end positive control

def test_child_encoding_contract():
    # #1186 -- the runtime half, on the carrier: U+00C1 is UTF-8 C3 81 and
    # cp1252 C1; 0x81 is undefined in cp1252, so a strict cp1252 reader raises
    # instead of mis-reading. See run_child().
    p = run_child([sys.executable, "-c", "print(chr(0xC1))"])
    check("child encoding: U+00C1 survives the reader",
          p.stdout.strip() == "Á", "stdout=%r" % p.stdout)


def test_end_to_end_fork_fires_and_sequential_stays_clean():
    with tempfile.TemporaryDirectory() as tmp:
        build_corpus(tmp)
        r = run_child(
            [sys.executable, _SCRIPT, "--date", DATE, "--captures", tmp,
             # df=1.0 on purpose: at 26 requests the default 10% threshold would
             # classify the conversation's OWN history as harness (a segment
             # recurs in every later request of its thread — 13/26 = 50%). The
             # default presumes a full-day corpus where no single conversation
             # dominates the sample.
             "--harness-df", "1.0",
             "--session", SID_FORK[:8], "--session", SID_CLEAN[:8]],
            timeout=300)
        out = r.stdout
        check("e2e: exit 0", r.returncode == 0, "rc=%d stderr=%s" % (r.returncode, r.stderr[:200]))
        check("e2e: corpus read whole (26 captures)", "corpus: 26 captures" in out,
              out.splitlines()[0] if out else "")
        fork_line = [l for l in out.splitlines() if l.startswith(SID_FORK[:13])]
        clean_line = [l for l in out.splitlines() if l.startswith(SID_CLEAN[:13])]
        check("e2e: POSITIVE CONTROL — concurrent disjoint MAIN chains => SPLIT-BRAIN?",
              bool(fork_line) and fork_line[0].rstrip().endswith("SPLIT-BRAIN?"),
              fork_line[0] if fork_line else "line absent")
        check("e2e: compaction restart (sequential) stays clean",
              bool(clean_line) and clean_line[0].rstrip().endswith("clean"),
              clean_line[0] if clean_line else "line absent")
        check("e2e: exactly ONE flagged session", "verdict: 1 session(s)" in out)
        # point 2, re-review #432: the per-session line carries its sampling
        # step and the resulting detection floor (~2x step, in requests).
        check("e2e: per-session line shows step and floor",
              " step floor " in out or (" step " in out and " floor " in out),
              next((l for l in out.splitlines() if l.startswith("session ")), "header absent"))


def test_end_to_end_max_samples_zero_reads_all():
    # point 2, re-review #432: --max-samples 0 means "every request" (step 1)
    # — it used to raise ZeroDivisionError at `len(files) // 0`.
    with tempfile.TemporaryDirectory() as tmp:
        build_corpus(tmp)
        r = run_child(
            [sys.executable, _SCRIPT, "--date", DATE, "--captures", tmp,
             "--harness-df", "1.0", "--max-samples", "0",
             "--session", SID_FORK[:8]],
            timeout=300)
        out = r.stdout
        check("e2e --max-samples 0: exit 0 (no ZeroDivisionError)",
              r.returncode == 0, "rc=%d stderr=%s" % (r.returncode, r.stderr[:200]))
        fork_line = [l for l in out.splitlines() if l.startswith(SID_FORK[:13])]
        cols = fork_line[0].split() if fork_line else []
        check("e2e --max-samples 0: step=1 on the session line, fork still fires",
              bool(fork_line) and fork_line[0].rstrip().endswith("SPLIT-BRAIN?")
              and len(cols) >= 3 and cols[-3] == "1" and cols[-2] == "2",
              fork_line[0] if fork_line else "line absent")


# ------------------------------------------------------ build_harness unit pins
# The corpus above exercises `build_harness` through the child process. The pins
# below give the function paths of its own. Every request carries the preamble
# (HARNESS: a share of 100%), its own turn (a share that shrinks as the sample
# grows) and, on the even requests, `shared` (a share between the two). The
# expected sets are read from the requests through `user_segments`, which the
# pins above already hold: what is pinned here is WHICH requests are read and
# WHERE the share threshold falls.

def harness_paths(root, n):
    """`n` request captures of SID_FORK: request i carries HARNESS, `turn i`,
    and `shared` when i is even."""
    paths = []
    for i in range(n):
        segs = ["turn %d" % i] + (["shared"] if i % 2 == 0 else [])
        p = os.path.join(root, "req-%02d.json" % i)
        with open(p, "w", encoding="utf-8") as fh:
            json.dump(req_json(SID_FORK, "%sT10:%02d:00Z" % (DATE, i), segs), fh)
        paths.append(p)
    return paths


# build_harness: 19 of 21 modified versions detected
# (The figure is read as in test_live_consumption.py: one modified version of
# the function at a time, its pins run against it -- on Linux, and on Windows
# with the modified source on disk.) The two survivors test `limit > 1` where
# the function tests `limit > 0`: one on the step, one on the sample. They part
# from the function only at limit == 1, where the step is len(paths) and
# paths[::step] already holds one path: a step of 1, cut to one path, and a
# sample left uncut read the same request. Checked by exhaustion -- every path
# count from 0 to 200 against every limit from -3 to 201 (41 205 pairs, each
# read against both survivors: 82 410 comparisons): no difference in the paths
# read.

def test_build_harness_limit_zero_or_less_samples_every_path():
    with tempfile.TemporaryDirectory() as tmp:
        paths = harness_paths(tmp, 5)
        preamble = {sbc.user_segments(paths[0])[0]}
        for limit in (0, -1):
            got = sbc.build_harness(paths, limit, 1.0)
            check("build_harness: limit %d reads every path (the --max-samples 0 escape hatch)"
                  % limit, got == (preamble, 5), "got %r" % (got,))


def test_build_harness_empty_paths_read_nothing():
    got = sbc.build_harness([], 10, 0.5)
    check("build_harness: no path -> an empty harness and a count of 0",
          got == (set(), 0), "got %r" % (got,))


def test_build_harness_limit_caps_the_paths_read_spread_over_the_list():
    with tempfile.TemporaryDirectory() as tmp:
        paths = harness_paths(tmp, 10)
        # step = 10 // 4 = 2: requests 0, 2, 4 and 6 -- even ones, so `shared`
        # rides each of the four
        segs = sbc.user_segments(paths[0])
        got = sbc.build_harness(paths, 4, 1.0)
        check("build_harness: ten paths, limit 4 -> four requests read, two apart",
              got == ({segs[0], segs[2]}, 4), "got %r" % (got,))
    with tempfile.TemporaryDirectory() as tmp:
        paths = harness_paths(tmp, 5)
        # step = max(1, 5 // 4) = 1: the first four, one apart -- `shared` is in
        # two of them, below a share of 100%
        got = sbc.build_harness(paths, 4, 1.0)
        check("build_harness: five paths, limit 4 -> the first four, one apart",
              got == ({sbc.user_segments(paths[0])[0]}, 4), "got %r" % (got,))


def test_build_harness_skips_what_cannot_be_read_and_goes_on():
    with tempfile.TemporaryDirectory() as tmp:
        good = harness_paths(tmp, 1)[0]
        bad = os.path.join(tmp, "req-bad.json")
        with open(bad, "wb") as fh:
            fh.write(b"{not json")
        missing = os.path.join(tmp, "req-gone.json")
        alone = set(sbc.user_segments(good))  # one request read: every segment at 100%
        for label, paths in (("[bad, good]", [bad, good]),
                             ("[missing, good]", [missing, good]),
                             ("[bad, missing, good]", [bad, missing, good])):
            got = sbc.build_harness(paths, 0, 1.0)
            check("build_harness: %s -> the request is read, the others skipped" % label,
                  got == (alone, 1), "got %r" % (got,))
        got = sbc.build_harness([bad, missing], 0, 1.0)
        check("build_harness: nothing readable -> an empty harness and a count of 0",
              got == (set(), 0), "got %r" % (got,))


def test_build_harness_threshold_bounds_the_share_of_requests_carrying_a_segment():
    with tempfile.TemporaryDirectory() as tmp:
        paths = harness_paths(tmp, 5)       # `shared` rides three of the five requests
        segs = sbc.user_segments(paths[0])  # the preamble, `turn 0`, `shared`
        got = sbc.build_harness(paths, 0, 0.75)
        check("build_harness: three requests in five are below a 75% share -- the preamble alone",
              got == ({segs[0]}, 5), "got %r" % (got,))
        got = sbc.build_harness(paths, 0, 0.5)
        check("build_harness: at a 50% share `shared` is harness; a segment of ONE request is not",
              got == ({segs[0], segs[2]}, 5), "got %r" % (got,))


def test_build_harness_threshold_is_a_share_of_the_requests_read():
    with tempfile.TemporaryDirectory() as tmp:
        paths = harness_paths(tmp, 4)       # `shared` rides the first two requests
        segs = sbc.user_segments(paths[0])
        # limit 3 -> step 1 -> requests 0, 1 and 2 are read: `shared` is in two
        # of the THREE read, though in two of the four given
        got = sbc.build_harness(paths, 3, 0.6)
        check("build_harness: the share counts the requests READ (2 of 3), "
              "not those given (2 of 4)",
              got == ({segs[0], segs[2]}, 3), "got %r" % (got,))
        got = sbc.build_harness(paths, 0, 0.6)
        check("build_harness: given all four requests, two in four is below the same threshold",
              got == ({segs[0]}, 4), "got %r" % (got,))


def test_block_hash_reads_the_block_not_a_prefix_of_it():
    # `test_cache_control_not_hashed` asks the hash one thing: the same block
    # with and without cache_control. It cannot see what the hash COVERS. A
    # hash of the first thirty characters answers it just as well, and most
    # tool results open with the same thirty. Two long tool results that
    # differ only at their end are two turns: hashed alike, a chain would read
    # each as the one before it. The text is hashed as it stands, accents
    # and the characters beyond latin-1 included -- two blocks that differ
    # by one character are two blocks.
    a = {"type": "tool_result", "tool_use_id": "t1", "content": "x" * 80}
    b = dict(a, content="x" * 79 + "y")
    check("hash: positive control -- the blocks differ only past their thirtieth character",
          str(a)[:30] == str(b)[:30] and a != b)
    check("hash: two blocks that differ past the thirtieth character hash apart",
          sbc._block_hash(a) != sbc._block_hash(b),
          "%s / %s" % (sbc._block_hash(a), sbc._block_hash(b)))
    u = {"type": "text", "text": "é"}
    v = {"type": "text", "text": "è"}
    check("hash: two blocks that differ by an accent hash apart",
          sbc._block_hash(u) != sbc._block_hash(v),
          "%s / %s" % (sbc._block_hash(u), sbc._block_hash(v)))
    w = {"type": "text", "text": "日"}
    z = {"type": "text", "text": "本"}
    check("hash: two blocks that differ beyond latin-1 hash apart",
          sbc._block_hash(w) != sbc._block_hash(z),
          "%s / %s" % (sbc._block_hash(w), sbc._block_hash(z)))
    h = sbc._block_hash(a)
    check("hash: a block read again keeps its hash", sbc._block_hash(dict(a)) == h, h)
    check("hash: ten lowercase hexadecimal characters",
          len(h) == 10 and all(c in "0123456789abcdef" for c in h), h)


if __name__ == "__main__":
    for fn in [test_chain_append_only, test_chain_disjoint_opens_second,
               test_chain_min_core_floor, test_concurrent_overlap_vs_sequential,
               test_is_subagent_segment_scoped, test_user_segments_order,
               test_cache_control_not_hashed,
               test_child_encoding_contract,
               test_end_to_end_fork_fires_and_sequential_stays_clean,
               test_end_to_end_max_samples_zero_reads_all,
               test_build_harness_limit_zero_or_less_samples_every_path,
               test_build_harness_empty_paths_read_nothing,
               test_build_harness_limit_caps_the_paths_read_spread_over_the_list,
               test_build_harness_skips_what_cannot_be_read_and_goes_on,
               test_build_harness_threshold_bounds_the_share_of_requests_carrying_a_segment,
               test_build_harness_threshold_is_a_share_of_the_requests_read,
               test_block_hash_reads_the_block_not_a_prefix_of_it]:
        print("## %s" % fn.__name__)
        fn()
    print()
    if FAILS:
        print("FAILED: %d — %s" % (len(FAILS), ", ".join(FAILS)))
        sys.exit(1)
    print("all pins ok")
