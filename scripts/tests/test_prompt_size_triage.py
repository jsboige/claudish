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


def _req(root, pid, n, stamp, machine, payload):
    doc = {"ts": stamp, "src": "direct", "machine": machine, "model": "claude-haiku-4-5",
           "pid": pid, "workload": "interactive",
           "body": {"model": "claude-haiku-4-5",
                    "messages": [{"role": "user", "content": payload}]}}
    name = f"req-{pid}-{n:04d}-{stamp.replace(':', '-')}-direct.json"
    with open(os.path.join(root, name), "w", encoding="utf-8", newline="\n") as f:
        json.dump(doc, f)


def _resp(root, pid, n, end_dash, billed):
    """A response capture whose usage bills `billed` prompt tokens in total."""
    fresh = billed // 10
    cache_read = billed - fresh
    lines = [
        {"type": "message_start",
         "message": {"usage": {"input_tokens": fresh, "cache_read_input_tokens": cache_read}}},
        {"type": "message_delta", "usage": {"output_tokens": 5}},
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


def main():
    for t in (test_the_tok_line_is_labelled_a_triage_figure,
              test_the_join_is_the_pid_reqn_pair_never_the_ordinal_alone,
              test_a_response_ending_before_the_request_is_not_picked,
              test_without_the_flag_the_default_output_is_unchanged,
              test_billed_prompt_sums_the_three_input_counters):
        t()
    print()
    if FAILS:
        print(f"FAILED: {len(FAILS)} -> {FAILS}")
        return 1
    print("all checks passed")
    return 0


if __name__ == "__main__":
    sys.exit(main())
