#!/usr/bin/env python3
"""Pins for the `~tok` triage caveat and the `--with-usage` billed cross-check (#1447).

Measured 2026-12-04 on the fleet's own captures (myia-po-2027, session 2bc6ea64,
window 20:57->22:07Z): 94 requests of 3.1-3.9 MB, each re-sending the SAME
3,001,299-byte tool_result. `prompt-size-dist.py` answered `p50=173.3k
p90=963.8k max=1042.1k`; the response captures were billed 153,004-266,354
prompt tokens -- **15.01 bytes per billed token**, not 3.75. The "~1 Mt
context" was an artefact of dividing bytes by a prose constant.

Two properties are pinned here, in the order the issue asks for them:

  1. The `~tok` line is LABELLED a triage figure -- it ranks who overflows, it
     is not a context size. A pin on the legend (before the fix the tool said
     nothing, and a 1 Mt cell was quotable).
  2. `--with-usage` prints the BILLED prompt size beside it, joined on the
     `(pid, reqN)` PAIR -- never on the ordinal alone, which restarts with the
     container -- and the first response ENDING at or after the request within
     30 min. A request with no response is COUNTED, never guessed.

The fixtures are SYNTHETIC and shape-faithful; no capture is read. The
discrimination is by VALUE: the decoy response (same `reqN`, other `pid`)
carries a billed prompt of 777 777 tokens, so a join that keys on the ordinal
alone surfaces it and this file says so.

Run standalone:  python scripts/tests/test_prompt_size_triage.py
Or under pytest: pytest scripts/tests/test_prompt_size_triage.py
"""

import contextlib
import importlib.util
import io
import json
import os
import sys
import tempfile

_HERE = os.path.dirname(os.path.abspath(__file__))
_SCRIPTS = os.path.dirname(_HERE)


def _load(name):
    key = "_triage_" + name.replace("-", "_")
    spec = importlib.util.spec_from_file_location(key, os.path.join(_SCRIPTS, name + ".py"))
    mod = importlib.util.module_from_spec(spec)
    sys.modules[key] = mod
    spec.loader.exec_module(mod)
    return mod


psd = _load("prompt-size-dist")

FAILS = []


def check(name, cond, detail=""):
    """RAISES on failure: a check that only appends to FAILS is green under pytest."""
    if cond:
        print(f"  ok   {name}")
    else:
        FAILS.append(name)
        print(f"  FAIL {name}  {detail}")
        raise AssertionError(f"{name}  {detail}")


def _out(root, *extra):
    out = io.StringIO()
    with contextlib.redirect_stdout(out):
        psd.main(["--captures", root, *extra])
    return out.getvalue()


def _req(root, pid, n, stamp, machine, payload, workload="interactive"):
    doc = {"ts": stamp, "src": "direct", "machine": machine, "model": "claude-haiku-4-5",
           "pid": pid, "workload": workload,
           "body": {"model": "claude-haiku-4-5",
                    "messages": [{"role": "user", "content": payload}]}}
    name = f"req-{pid}-{n:04d}-{stamp.replace(':', '-')}-direct.json"
    with open(os.path.join(root, name), "w", encoding="utf-8", newline="\n") as f:
        json.dump(doc, f)


def _resp(root, pid, n, end_dash, billed, start=None, delta=None):
    """A response capture whose usage bills `billed` prompt tokens in total."""
    fresh = billed // 10
    cache_read = billed - fresh
    default_usage = {"input_tokens": fresh, "cache_read_input_tokens": cache_read,
                     "cache_creation_input_tokens": 0}
    lines = [
        {"type": "message_start", "message": {"usage": default_usage if start is None else start}},
        {"type": "message_delta", "usage": {"output_tokens": 5, **(default_usage if delta is None else delta)}},
    ]
    name = f"resp-{pid}-r{n}-{end_dash}-500Z-anthropic-replay.sse"
    with open(os.path.join(root, name), "w", encoding="utf-8", newline="\n") as f:
        for o in lines:
            f.write("data: " + json.dumps(o) + "\n\n")


# One big tool result: whitespace-heavy, the shape that made bytes/token 15.01.
HEAVY = "x" * 4000


def test_the_tok_line_is_labelled_a_triage_figure():
    print("case: the ~tok legend says TRIAGE, not context size (#1447)")
    with tempfile.TemporaryDirectory() as d:
        _req(d, 1, 1, "2026-10-26T09:00:10", "syn-a", "hello")
        out = _out(d)
    legend = [ln for ln in out.splitlines() if "TRIAGE" in ln]
    check("a legend line names the estimate a TRIAGE figure", len(legend) == 1, repr(out))
    check("... says it is NOT a billed context size", "NOT a billed context size" in legend[0],
          legend[0])
    check("... carries the measured band that contradicts 3.75", "~15 o/token" in legend[0],
          legend[0])
    check("the docstring carries the measured 15.01 fact", "15.01 bytes per billed token"
          in psd.__doc__, "")


def test_the_join_is_the_pid_reqn_pair_never_the_ordinal_alone():
    print("case: the response join keys on (pid, reqN), not on reqN alone")
    with tempfile.TemporaryDirectory() as d:
        # Same reqN=7 under pid 1 (ours) and pid 9 (decoy). The decoy ENDS EARLIER,
        # so a join that keys on the ordinal alone -- and takes the first response
        # at or after the request -- surfaces the decoy DETERMINISTICALLY.
        _req(d, 1, 7, "2026-10-26T09:00:10", "syn-a", HEAVY)
        _resp(d, 1, 7, "2026-10-26T09-00-12", 1000)
        _resp(d, 9, 7, "2026-10-26T09-00-11", 777777)
        _req(d, 1, 9, "2026-10-26T09:30:00", "syn-a", "hi")   # no response at all
        out = _out(d, "--with-usage")
    check("an unpaired request is counted beside the paired ones", "no-response 1" in out, out)
    check("the billed figure comes from OUR (pid, reqN)", "777777" not in out, out)
    check("... and the real one is printed", "1000" in out, out)
    check("the o/tok line gives bytes per BILLED token", "o/tok" in out
          and "bytes per BILLED prompt token" in out, out)
    # 4000 bytes of body / 1000 billed tokens ~ 4: the estimate (4000/3.75 ~ 1067)
    # overstates by that same factor -- the defect the caveat describes.
    ratio = [ln for ln in out.splitlines() if ln.strip().startswith("o/tok")]
    check("the ratio is ~4 for this body, so the estimate overstates", bool(ratio)
          and " 4.0" in ratio[0], ratio[0] if ratio else "no line")


def test_a_response_ending_before_the_request_is_not_picked():
    print("case: the response must END at or after the request (first one, 30 min)")
    with tempfile.TemporaryDirectory() as d:
        _req(d, 1, 8, "2026-10-26T09:10:00", "syn-a", HEAVY)
        _resp(d, 1, 8, "2026-10-26T09-05-00", 424242)   # ended before: not this request's
        out = _out(d, "--with-usage")
    check("a response that ended BEFORE the request is not paired",
          "424242" not in out, out)
    check("... the request is counted as unpaired, never guessed",
          "no response paired (1 requests)" in out, out)


def test_without_the_flag_the_default_output_is_unchanged():
    print("case: --with-usage is opt-in; the default output gains only the legend")
    with tempfile.TemporaryDirectory() as d:
        _req(d, 1, 7, "2026-10-26T09:00:10", "syn-a", HEAVY)
        _resp(d, 1, 7, "2026-10-26T09-00-12", 1000)
        out = _out(d)
    lines = out.splitlines()
    # The legend itself says "billed" -- a pin on the bare word would be red forever.
    check("no billed line without the flag",
          not any(ln.strip().startswith("billed") for ln in lines), out)
    check("no o/tok line without the flag",
          not any(ln.strip().startswith("o/tok") for ln in lines), out)
    check("the ~tok line is still there (triage instrument kept)", "~tok" in out, out)


def test_billed_prompt_sums_the_three_input_counters():
    print("case: billed_prompt = fresh + cache read + cache write")
    check("the three counters are summed",
          psd.billed_prompt({"input_tokens": 1, "cache_read_input_tokens": 2,
                             "cache_creation_input_tokens": 3}) == 6)
    check("a missing usage answers None (never a fabricated 0)",
          psd.billed_prompt(None) is None)
    check("a usage with no input counters answers 0, not None",
          psd.billed_prompt({"output_tokens": 5}) == 0)


def test_later_life_is_bounded_and_window_constant_matters():
    with tempfile.TemporaryDirectory() as d:
        _req(d, 1, 7, "2026-10-26T09:00:00", "syn-a", HEAVY)
        _resp(d, 1, 7, "2026-10-26T09-31-00", 777777)
        out = _out(d, "--with-usage")
        check("later life is not paired", "777777" not in out and "no-response 1" in out, out)
        original = psd.JOIN_WINDOW_S
        try:
            psd.JOIN_WINDOW_S = 10**9
            out = _out(d, "--with-usage")
            check("widened window pairs later life", "777777" in out and "no-response 0" in out, out)
        finally:
            psd.JOIN_WINDOW_S = original


def test_terminal_delta_overrides_start_usage():
    with tempfile.TemporaryDirectory() as d:
        _req(d, 1, 7, "2026-10-26T09:00:00", "syn-a", HEAVY)
        _resp(d, 1, 7, "2026-10-26T09-00-01", 0,
              start={"input_tokens": 151621, "cache_read_input_tokens": 0},
              delta={"input_tokens": 4365, "cache_read_input_tokens": 151552,
                     "cache_creation_input_tokens": 0})
        out = _out(d, "--with-usage")
        check("terminal delta wins", "155917" in out and "151621" not in out, out)


def test_per_machine_usage_and_workload_splits():
    with tempfile.TemporaryDirectory() as d:
        for pid, machine, value in ((1, "syn-a", 1234), (2, "syn-b", 5678)):
            _req(d, pid, 1, "2026-10-26T09:00:00", machine, HEAVY, "cron")
            _resp(d, pid, 1, "2026-10-26T09-00-01", value)
            _req(d, pid, 2, "2026-10-26T09:01:00", machine, "hi")
        out = _out(d, "--with-usage", "--per-machine")
        for machine, value in (("syn-a", "1234"), ("syn-b", "5678")):
            section = out.split("== " + machine + ":", 1)[1].split("==", 1)[1].split("\n==", 1)[0]
            check(machine + " billed and unpaired", "billed p50=" in section and value in section
                  and "no-response 1" in section, section)
            check(machine + " split", "cron n=" in section and "intr n=" in section, section)


def test_unpriced_is_distinct_from_no_response():
    with tempfile.TemporaryDirectory() as d:
        for n in range(1, 5):
            _req(d, 1, n, "2026-10-26T09:00:00", "syn-a", HEAVY)
        _resp(d, 1, 1, "2026-10-26T09-00-01", 1000)
        _resp(d, 1, 2, "2026-10-26T09-00-01", 0)
        _resp(d, 1, 3, "2026-10-26T09-00-01", 0, start={}, delta={})
        out = _out(d, "--with-usage")
        check("priced, unpriced and missing separated", "1000" in out and "unpriced 2, no-response 1" in out, out)
    with tempfile.TemporaryDirectory() as d:
        _req(d, 1, 1, "2026-10-26T09:00:00", "syn-a", HEAVY)
        _resp(d, 1, 1, "2026-10-26T09-00-01", 0)
        out = _out(d, "--with-usage")
        check("all unpriced", "no priced response" in out and "unpriced 1, no-response 0" in out, out)


def test_usage_absent_is_unpriced_never_missing():
    """A paired response carrying no usage at all is unpriced, not 'no response'.

    The fixture must be a file with NO usage line: every `_resp` writes an
    `output_tokens` in its message_delta, which keeps the usage dict truthy and
    makes `billed_prompt` answer 0 -- the absent-usage path would stay unpinned.
    """
    print("case: a response with no usage line is unpriced, never 'no response'")
    with tempfile.TemporaryDirectory() as d:
        _req(d, 1, 1, "2026-10-26T09:00:00", "syn-a", HEAVY)
        name = "resp-1-r1-2026-10-26T09-00-01-500Z-anthropic-replay.sse"
        with open(os.path.join(d, name), "w", encoding="utf-8", newline="\n") as f:
            f.write('data: {"type":"content_block_delta","delta":{"text":"hi"}}\n\n')
        out = _out(d, "--with-usage")
    check("usage absent -> unpriced, not no-response",
          "unpriced 1, no-response 0" in out and "no priced response" in out, out)


def main():
    for t in (test_the_tok_line_is_labelled_a_triage_figure,
              test_the_join_is_the_pid_reqn_pair_never_the_ordinal_alone,
              test_a_response_ending_before_the_request_is_not_picked,
              test_without_the_flag_the_default_output_is_unchanged,
              test_billed_prompt_sums_the_three_input_counters,
              test_later_life_is_bounded_and_window_constant_matters,
              test_terminal_delta_overrides_start_usage,
              test_per_machine_usage_and_workload_splits,
              test_unpriced_is_distinct_from_no_response,
              test_usage_absent_is_unpriced_never_missing):
        t()
    print()
    if FAILS:
        print(f"FAILED: {len(FAILS)} -> {FAILS}")
        return 1
    print("all checks passed")
    return 0


if __name__ == "__main__":
    sys.exit(main())
