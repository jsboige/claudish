#!/usr/bin/env python3
r"""The upstream-errors table must count what each provider SAID, and only that.

`upstream-errors-hourly.py` replaces a hand-rolled recount the coordinator did
each cycle (#445). The hand count had already over-counted once: the provider's
code is escaped inside `body`, so `grep -c 1302` also counts a MiniMax refusal
whose request id contains those four digits. The pins below hold:

1. the code is read where each provider puts it (Z.AI, Qwen, MiniMax, Kimi,
   anything else), with bodies copied from the hub log of 28/11;
2. a digit run in a request id is never a code;
3. the bisection that seeks the window returns the same table as a full scan;
4. the window is [since, until), whole UTC hours;
5. an unparsed line is counted on the header, never dropped in silence;
6. no body is ever printed (an OpenRouter 403 names a key-derived id);
7. the exit contract: 0 table, 1 log unreadable, 2 bad argument.

Run standalone:   python scripts/tests/test_upstream_errors_hourly.py
Or under pytest:  pytest scripts/tests/test_upstream_errors_hourly.py
"""

import contextlib
import importlib.util
import io
import json
import os
import tempfile
from datetime import datetime, timedelta, timezone

_HERE = os.path.dirname(os.path.abspath(__file__))
_MOD_PATH = os.path.join(_HERE, os.pardir, "upstream-errors-hourly.py")

_spec = importlib.util.spec_from_file_location("upstream_errors_hourly", _MOD_PATH)
ueh = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(ueh)

ZAI_1302 = '{"error":{"code":"1302","message":"Rate limit reached for requests"}}'
ZAI_1308 = ('{"error":{"code":"1308","message":"Usage limit reached for 5 hour. '
            'Your limit will reset at 2026-11-28 19:13:29"}}')
QWEN = ('{"code":"Throttling.AllocationQuota","message":"Your token-plan 1-month quota has '
        'been exhausted. The quota will reset at 12-11 16:00:00 UTC.","request_id":"dc09"}')
# The request id carries "1302" on purpose: the over-count trap.
MINIMAX = ('{"type":"error","error":{"type":"rate_limit_error","message":"Token Plan usage '
           'limit reached: Upgrade your Token Plan or purchase Credits for more usage. (2056)"},'
           '"request_id":"07581302e22c0faa9e05cd8b4245759d"}')
KIMI = ('{"error":{"type":"exceeded_current_quota_error","message":"You\'ve reached your '
        'weekly (7-day) usage limit."}}')
HTML_502 = '<!DOCTYPE html><html><head><title>502</title></head></html>'
OPENROUTER = ('{"error":{"message":"Key limit exceeded (total limit). Manage it using '
              'https://openrouter.ai/workspaces/default/keys/SECRETDERIVEDID0123 $20.58 of $20.00 used"}}')


def _line(ts, provider, status, body, model="m"):
    return json.dumps({"ts": ts, "model": model, "provider": provider,
                       "status": status, "body": body}) + "\n"


def _log(lines):
    fh = tempfile.NamedTemporaryFile("w", suffix=".log", delete=False, encoding="utf-8")
    fh.writelines(lines)
    fh.close()
    return fh.name


def _run(argv):
    out, err = io.StringIO(), io.StringIO()
    with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
        rc = ueh.main(argv)
    return rc, out.getvalue(), err.getvalue()


def _big_log():
    """~3 600 lines over 12 h (one every 12 s), cycling through the shapes."""
    shapes = [("GLM Coding", 429, ZAI_1302), ("GLM Coding", 429, ZAI_1302),
              ("MiniMax Coding", 429, MINIMAX), ("Kimi Coding", 429, KIMI),
              ("Qwen-token-plan", 429, QWEN), ("Vllm-myia", 502, HTML_502),
              ("GLM Coding", 429, ZAI_1308)]
    t0 = datetime(2026, 11, 28, 6, 0, 0, tzinfo=timezone.utc)
    lines = []
    for i in range(3600):
        ts = (t0 + timedelta(seconds=12 * i)).strftime("%Y-%m-%dT%H:%M:%S.000Z")
        p, s, b = shapes[i % len(shapes)]
        lines.append(_line(ts, p, s, b))
    return lines


# 1. Where each provider puts its code.

def test_code_is_read_where_each_provider_puts_it():
    assert ueh.code_of(429, ZAI_1302) == "1302"
    assert ueh.code_of(429, ZAI_1308) == "1308"
    assert ueh.code_of(429, QWEN) == "Throttling.AllocationQuota"
    assert ueh.code_of(429, MINIMAX) == "2056"
    assert ueh.code_of(429, KIMI) == "exceeded_current_quota_error"
    assert ueh.code_of(502, HTML_502) == "http502"
    assert ueh.code_of(403, OPENROUTER) == "http403"


# 2. The over-count trap.

def test_a_digit_run_in_a_request_id_is_never_a_code():
    path = _log([_line("2026-11-28T12:00:01.000Z", "MiniMax Coding", 429, MINIMAX)])
    rc, out, _ = _run(["--log", path, "--since", "2026-11-28T12", "--until", "2026-11-28T13"])
    assert rc == 0, out
    assert "MiniMax Coding:2056" in out, out
    assert ":1302" not in out, out


# 3. Bisection == full scan.

def test_bisection_returns_the_same_table_as_a_full_scan():
    path = _log(_big_log())
    assert os.path.getsize(path) > 20 * 4096  # the bisection really bisects
    args = ["--log", path, "--since", "2026-11-28T11", "--until", "2026-11-28T15"]
    rc1, bis, _ = _run(args)
    rc2, full, _ = _run(args + ["--full-scan"])
    assert rc1 == 0 and rc2 == 0
    assert bis.splitlines()[1:] == full.splitlines()[1:], (bis, full)
    since = datetime(2026, 11, 28, 11, tzinfo=timezone.utc)
    rows, meta = ueh.scan(path, since, since + timedelta(hours=4))
    _, meta_full = ueh.scan(path, since, since + timedelta(hours=4), full_scan=True)
    assert meta["start_offset"] > 0  # it skipped the head of the file
    assert meta["lines_read"] < meta_full["lines_read"]


# 4. The window.

def test_the_window_is_since_inclusive_until_exclusive():
    lines = [
        _line("2026-11-28T11:59:59.999Z", "GLM Coding", 429, ZAI_1302),
        _line("2026-11-28T12:00:00.000Z", "GLM Coding", 429, ZAI_1302),
        _line("2026-11-28T12:59:59.999Z", "GLM Coding", 429, ZAI_1302),
        _line("2026-11-28T13:00:00.000Z", "GLM Coding", 429, ZAI_1302),
    ]
    path = _log(lines)
    rc, out, _ = _run(["--log", path, "--since", "2026-11-28T12", "--until", "2026-11-28T13"])
    assert rc == 0, out
    rows = [l for l in out.splitlines() if l.startswith("2026-")]
    assert rows == ["2026-11-28T12\t2"], out
    assert "in_window=2" in out.splitlines()[0], out


# 5. Unparsed lines are counted.

def test_an_unparsed_line_is_counted_not_dropped():
    lines = [
        _line("2026-11-28T12:00:01.000Z", "GLM Coding", 429, ZAI_1302),
        "this is not json\n",
        json.dumps({"model": "m", "provider": "GLM Coding", "status": 429, "body": ZAI_1302}) + "\n",
        _line("2026-11-28T12:00:02.000Z", "GLM Coding", 429, ZAI_1302),
    ]
    path = _log(lines)
    rc, out, _ = _run(["--log", path, "--since", "2026-11-28T12", "--full-scan"])
    assert rc == 0, out
    head = out.splitlines()[0]
    assert "unparsed=2" in head and "in_window=2" in head, head


# 6. No body is printed.

def test_no_body_is_ever_printed():
    lines = [_line("2026-11-28T12:00:01.000Z", "OpenRouter", 403, OPENROUTER),
             _line("2026-11-28T12:00:02.000Z", "GLM Coding", 429, ZAI_1308)]
    path = _log(lines)
    rc, out, _ = _run(["--log", path, "--since", "2026-11-28T12"])
    assert rc == 0, out
    assert "SECRETDERIVEDID" not in out and "openrouter.ai" not in out, out
    assert "Usage limit reached" not in out, out
    assert "reset_at=2026-11-28 19:13:29" in out, out


# 7. Exit contract.

def test_exit_contract():
    path = _log([_line("2026-11-28T12:00:01.000Z", "GLM Coding", 429, ZAI_1302)])
    assert _run(["--log", path, "--since", "2026-11-28"])[0] == 2
    assert _run(["--log", path, "--since", "2026-11-28T12", "--until", "2026-11-28T12"])[0] == 2
    assert _run(["--log", path, "--since", "2026-11-28T12", "--top", "0"])[0] == 2
    assert _run(["--log", path, "--bogus"])[0] == 2
    assert _run(["--log", path + ".absent", "--since", "2026-11-28T12"])[0] == 1
    assert _run(["--log", path, "--since", "2026-11-28T12"])[0] == 0


if __name__ == "__main__":
    failures = 0
    for name, fn in sorted(globals().items()):
        if name.startswith("test_") and callable(fn):
            try:
                fn()
                print(f"ok   {name}")
            except AssertionError as e:
                failures += 1
                print(f"FAIL {name}: {e}")
    print(f"\n{failures} failure(s)")
    raise SystemExit(1 if failures else 0)
