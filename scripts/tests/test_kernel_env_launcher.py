#!/usr/bin/env python3
"""Self-executing pins for kernel-env-launcher.py.

The launcher exists because a kernelspec's `kernel.json` is carried around
with its secret: po-2028 found a 64-character cluster key in clear under
`%APPDATA%\\jupyter\\kernels\\`, where every sync and backup sweeps it. The
secret must live in the user environment and be read at kernel start.

What these pins hold:
  * the value reaches the kernel process (a launcher that starts a kernel
    WITHOUT the secret would be the silent failure the file exists to end);
  * the process environment wins over the user environment (an explicit
    export is a deliberate override);
  * a declared variable found nowhere refuses to start: exit 3, the NAME on
    stderr and never the value;
  * the kernel arguments after the options are passed unchanged, with or
    without the `--` separator (a kernelspec may be written either way).

Run: python scripts/tests/test_kernel_env_launcher.py   (or under pytest)
"""
import importlib.util
import io
import os
import sys
from contextlib import redirect_stderr

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPT = os.path.abspath(os.path.join(HERE, "..", "kernel-env-launcher.py"))


def _load():
    spec = importlib.util.spec_from_file_location("kernel_env_launcher", SCRIPT)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def _run_main(argv, environ, reader=lambda name: None, seen=None):
    seen = {} if seen is None else seen
    module = _load()
    err = io.StringIO()
    with redirect_stderr(err):
        code = module.main(argv, reader=reader, environ=environ,
                           runner=(lambda cmd, env: seen.setdefault("call", (cmd, env)) and 0))
    return module, code, err.getvalue(), (seen or {}).get("call")


def test_value_reaches_the_kernel_process():
    _, code, _, call = _run_main(
        ["--env-var", "LOCAL_LLM_API_KEY", "--", "-f", "conn.json"],
        {"PATH": "x"}, reader=lambda name: "value-from-user-env")
    assert code == 0
    cmd, env = call
    assert env["LOCAL_LLM_API_KEY"] == "value-from-user-env"
    assert cmd[1:] == ["-Xfrozen_modules=off", "-m", "ipykernel_launcher", "-f", "conn.json"]


def test_process_environment_wins_over_user_environment():
    module = _load()
    found, missing = module.resolve(["K"], reader=lambda name: "user-value",
                                    environ={"K": "process-value"})
    assert found == {"K": "process-value"} and missing == []


def test_missing_variable_refuses_and_never_prints_a_value():
    module, code, err, call = _run_main(["--env-var", "LOCAL_LLM_API_KEY", "--", "-f", "c"],
                                         {"PATH": "x", "OTHER": "do-not-print-me"})
    assert code == module.EXIT_MISSING == 3
    assert "LOCAL_LLM_API_KEY" in err
    assert "do-not-print-me" not in err
    assert call is None


def test_kernel_arguments_pass_through_with_or_without_separator():
    module = _load()
    assert module.parse_args(["--env-var", "A", "--", "-f", "c"]) == (["A"], ["-f", "c"])
    assert module.parse_args(["--env-var", "A", "--env-var", "B", "-f", "c"]) == (["A", "B"], ["-f", "c"])
    assert module.parse_args(["-f", "c"]) == ([], ["-f", "c"])


def test_user_env_reader_answers_none_off_windows():
    module = _load()
    if sys.platform != "win32":
        assert module.user_env("ANY_NAME") is None


def _self_check():
    failures = 0
    for name, fn in sorted(globals().items()):
        if name.startswith("test_") and callable(fn):
            try:
                fn()
                print("pass %s" % name)
            except AssertionError as exc:
                failures += 1
                print("FAIL %s: %s" % (name, exc))
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(_self_check())
