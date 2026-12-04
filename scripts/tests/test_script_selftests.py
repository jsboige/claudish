#!/usr/bin/env python3
"""Run the --selftest of every script that declares one (scripts/**).

WHY THIS FILE EXISTS. Nine scripts under `scripts/` carry their own `--selftest`.
Measured 2026-12-04 on main 2db9132e: nine declarations, and no file under
scripts/tests ran a single one — `grep -rn -- '--selftest' scripts/tests` was
empty. A selftest that nothing executes is a claim, not a gate: an instrument's
own invariants (the shapes a parser accepts, the redaction vectors a scrubber
holds, an aggregation's control block) can rot while every pin around them
stays green.

WHAT "DECLARES --selftest" MEANS, and why not argparse alone. Eight scripts wire
it through argparse — `add_argument("--selftest", ...)` — and one
(`verify-decision-refs.py`) compares argv directly:
`if argv[:1] == ["--selftest"]:`. A regex over `add_argument` misses that ninth
file (measured: 8 vs 9). The rule here is therefore "`--selftest` appears as a
non-docstring string literal", read from the AST: a fenced example in a module
docstring is prose, not a declaration, and must not drag a script into the
suite. Both halves of that rule are pinned below on temp fixtures.

WHY THE EXPECTED LIST IS PINNED. Discovery is dynamic, so a new declaring
script is covered the day it lands — but discovery alone fails SILENTLY when a
declaration disappears (a refactor drops the flag; the suite stays green while
coverage shrinks). Comparing the discovered set against EXPECTED makes both
directions red, with a message naming which side moved. Adding a script is a
one-line edit here, deliberately.

CHILD ENVIRONMENT. `python -I <script> --selftest`, from the repository root —
the invocation each script's own docstring documents; `-I` keeps a seat's
user-site and PYTHON* variables out of the measurement. stdout/stderr are read
as UTF-8 with errors="replace" (#1186), and the tail is printed on failure.
sync-cost.py's selftest is the slow one (~41 s measured on a seat, 2026-12-04);
the per-script bound is 180 s.

Exit: 0 all green; 1 at least one selftest failed. Real asserts, so both CI
steps gate on it — pytest collects the test_* functions, and the per-file
runner executes them.
"""
import ast
import os
import subprocess
import sys
import tempfile

_HERE = os.path.dirname(os.path.abspath(__file__))
_ROOT = os.path.dirname(os.path.dirname(_HERE))

# #1186 — a child inherits the runner's stdio codec unless the call pins it.
_CHILD_ENV = {**os.environ, "PYTHONIOENCODING": "utf-8"}
BOUND_S = 180

# The declaration set, measured 2026-12-04. Sorted, repository-relative.
EXPECTED = sorted([
    "scripts/harness-mobilization-measure.py",
    "scripts/inbound-key-usage.py",
    "scripts/native-consumption.py",
    "scripts/payg-by-role.py",
    "scripts/review-rounds.py",
    "scripts/seat-charge.py",
    "scripts/sync-cost.py",
    "scripts/tool-gap.py",
    "scripts/verify-decision-refs.py",
])


def declares_selftest(path):
    """True when `--selftest` appears in `path` as a string literal that is not
    a docstring. The docstring exclusion is by node identity, so a docstring
    that is exactly `--selftest` is prose too; a declaration inside a call
    (`add_argument`, `argv[:1] == [...]`) is a Constant of its own and stays."""
    try:
        with open(path, encoding="utf-8", errors="replace") as fh:
            tree = ast.parse(fh.read())
    except (OSError, SyntaxError, ValueError):
        return False
    docstrings = set()
    for node in ast.walk(tree):
        if isinstance(node, (ast.Module, ast.ClassDef, ast.FunctionDef, ast.AsyncFunctionDef)):
            body = getattr(node, "body", [])
            if (body and isinstance(body[0], ast.Expr)
                    and isinstance(body[0].value, ast.Constant)
                    and isinstance(body[0].value.value, str)):
                docstrings.add(id(body[0].value))
    return any(
        isinstance(n, ast.Constant) and n.value == "--selftest" and id(n) not in docstrings
        for n in ast.walk(tree)
    )


def discover(root=_ROOT):
    """Every scripts/**/*.py declaring --selftest, except the test suite itself.
    Walked, not globbed with a pattern: the point is to see a declaration in a
    folder nobody thought about."""
    found = []
    scripts_dir = os.path.join(root, "scripts")
    for dirpath, _dirnames, filenames in os.walk(scripts_dir):
        if os.path.relpath(dirpath, root).replace("\\", "/") == "scripts/tests":
            continue
        for name in filenames:
            if not name.endswith(".py"):
                continue
            path = os.path.join(dirpath, name)
            if declares_selftest(path):
                found.append(os.path.relpath(path, root).replace("\\", "/"))
    return sorted(found)


def run_selftest(rel):
    """(returncode, output) of `python -I <rel> --selftest` from the repo root."""
    try:
        p = subprocess.run(
            [sys.executable, "-I", rel, "--selftest"],
            cwd=_ROOT, capture_output=True, text=True,
            encoding="utf-8", errors="replace", env=_CHILD_ENV, timeout=BOUND_S,
        )
        return p.returncode, (p.stdout or "") + (p.stderr or "")
    except subprocess.TimeoutExpired:
        return "TIMEOUT", "no result within %d s" % BOUND_S


def test_discovery_matches_the_pinned_list():
    found = discover()
    missing = [p for p in EXPECTED if p not in found]
    new = [p for p in found if p not in EXPECTED]
    assert not missing, (
        "a pinned script no longer declares --selftest (coverage shrinks silently): %s — "
        "either restore the declaration or remove it from EXPECTED" % missing)
    assert not new, (
        "a script declares --selftest and is not pinned: %s — add it to EXPECTED, "
        "the run below iterates the pinned list" % new)
    assert found == EXPECTED, "discovery order/duplicates drifted: %r" % (found,)


def test_discovery_ignores_a_docstring_example():
    with tempfile.TemporaryDirectory() as tmp:
        p = os.path.join(tmp, "prose.py")
        with open(p, "w", encoding="utf-8") as fh:
            fh.write('"""Usage: python -I scripts/prose.py --selftest"""\nprint("hi")\n')
        assert declares_selftest(p) is False, "a docstring example is not a declaration"


def test_discovery_accepts_both_declaration_forms():
    with tempfile.TemporaryDirectory() as tmp:
        argparse_form = os.path.join(tmp, "argparse_form.py")
        with open(argparse_form, "w", encoding="utf-8") as fh:
            fh.write('import argparse\nap = argparse.ArgumentParser()\n'
                     'ap.add_argument("--selftest", action="store_true")\n')
        argv_form = os.path.join(tmp, "argv_form.py")
        with open(argv_form, "w", encoding="utf-8") as fh:
            fh.write('import sys\nif sys.argv[1:2] == ["--selftest"]:\n    sys.exit(0)\n')
        assert declares_selftest(argparse_form) is True
        assert declares_selftest(argv_form) is True, "the argv comparison form must be found"


def _printable(text):
    """A tail that can be PRINTED by a cp1252 runner (CI's second loop, #1186):
    the child was read as UTF-8, but a non-ASCII line in a failure tail must not
    turn a red selftest into an UnicodeEncodeError of the reporter."""
    enc = sys.stdout.encoding or "utf-8"
    return text.encode(enc, "replace").decode(enc)


def test_every_declared_selftest_passes():
    failures = []
    for rel in EXPECTED:
        rc, out = run_selftest(rel)
        tail = _printable("\n".join(out.strip().splitlines()[-12:]))
        print("%s %s" % ("ok  " if rc == 0 else "FAIL", rel))
        if rc != 0:
            failures.append(rel)
            print(tail)
    assert not failures, "selftest failed: %s" % failures


def test_a_failure_tail_survives_a_cp1252_runner():
    # #1186: the child's bytes are UTF-8, the RUNNER's stdio may be cp1252 — the
    # tail of a failure must degrade, never raise inside the reporter.
    assert isinstance(_printable("é — ü"), str)


def test_the_suite_is_never_vacuous():
    # A discovery that silently found nothing would pass every loop above.
    assert len(EXPECTED) >= 9, "the pinned coverage shrank below the measured nine"
    assert os.path.isdir(os.path.join(_ROOT, "scripts")), "not a checkout with scripts/"


if __name__ == "__main__":
    fails = 0
    for fn in [test_discovery_matches_the_pinned_list,
               test_discovery_ignores_a_docstring_example,
               test_discovery_accepts_both_declaration_forms,
               test_every_declared_selftest_passes,
               test_a_failure_tail_survives_a_cp1252_runner,
               test_the_suite_is_never_vacuous]:
        print("## %s" % fn.__name__)
        try:
            fn()
        except AssertionError as e:
            fails += 1
            print("FAIL %s — %s" % (fn.__name__, e))
    print()
    if fails:
        print("FAILED: %d" % fails)
        sys.exit(1)
    print("all pins ok")
