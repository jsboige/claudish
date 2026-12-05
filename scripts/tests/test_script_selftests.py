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

WHY EXTRA_ARGS EXISTS (#1410 CR). A selftest may need refs a CI checkout does
not have. `actions/checkout@v5` at depth 1 on a PR gives the merge ref and no
local `main`/`upstream/main`, and sync-cost.py's defaults are exactly those two
(`--fork main`, `--upstream upstream/main`): there it exits 2 before measuring
("fork ref does not resolve: 'main'") — red for an environmental reason, not for
a defect. EXTRA_ARGS carries the argv this suite appends per script. For
sync-cost.py, `--fork HEAD --upstream HEAD` degrades the check to DETERMINISM
and the `control` block on an empty divergence — not the conflict ordering — and
runs in ~2 s instead of ~41 s. The trade is pinned from both sides on a
one-commit repository: the bare form reproduces CI's exit 2, the appended form
exits 0. The per-script bound stays 180 s.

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
    "scripts/compaction-census.py",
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

# Per script, the argv this suite appends to `<script> --selftest` (#1410 CR).
# Only scripts whose selftest CANNOT run with its own defaults on a depth-1 CI
# checkout belong here, and each entry says what it degrades to. Today one:
# sync-cost.py measures against live refs (`--fork main`, `--upstream
# upstream/main`), which a depth-1 PR checkout does not have. `HEAD…HEAD`
# keeps the determinism check and the `control` block on an empty divergence,
# and drops the conflict ordering (nothing to order). Measured on a seat:
# rc 0 in ~2 s against ~41 s with the live refs.
EXTRA_ARGS = {
    "scripts/sync-cost.py": ["--fork", "HEAD", "--upstream", "HEAD"],
}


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
    """(returncode, output) of `python -I <rel> --selftest` from the repo root,
    plus the per-script argv in EXTRA_ARGS (#1410 CR)."""
    argv = [sys.executable, "-I", rel, "--selftest", *EXTRA_ARGS.get(rel, [])]
    try:
        p = subprocess.run(
            argv, cwd=_ROOT, capture_output=True, text=True,
            encoding="utf-8", errors="replace", env=_CHILD_ENV, timeout=BOUND_S,
        )
        return p.returncode, (p.stdout or "") + (p.stderr or "")
    except subprocess.TimeoutExpired:
        return "TIMEOUT", "no result within %d s" % BOUND_S


def _git(cwd, env, *args):
    """(returncode, output) of a git command — never raises, so a pin can assert
    on a failure it EXPECTS."""
    p = subprocess.run(
        ["git", *args], cwd=cwd, capture_output=True, text=True,
        encoding="utf-8", errors="replace", env=env, timeout=60,
    )
    return p.returncode, (p.stdout or "") + (p.stderr or "")


def _one_commit_repo(tmp):
    """A repository shaped like `actions/checkout@v5` at depth 1 on a PR: ONE
    commit, on a branch that is not `main`, and no `main` ref at all.

    The git config is isolated (empty GIT_CONFIG_GLOBAL, no system config) on
    purpose: a seat whose `init.defaultBranch` is `main` would otherwise make
    the `main` ref exist by accident and silently defeat the pin. Identity comes
    from the environment for the same reason.
    """
    repo = os.path.join(tmp, "ci-shaped")
    os.makedirs(repo)
    cfg = os.path.join(tmp, "empty.gitconfig")
    with open(cfg, "w", encoding="utf-8"):
        pass
    env = {
        **_CHILD_ENV,
        "GIT_CONFIG_GLOBAL": cfg,
        "GIT_CONFIG_NOSYSTEM": "1",
        "GIT_AUTHOR_NAME": "selftest", "GIT_AUTHOR_EMAIL": "selftest@example.invalid",
        "GIT_COMMITTER_NAME": "selftest", "GIT_COMMITTER_EMAIL": "selftest@example.invalid",
    }
    rc, out = _git(repo, env, "init", "-q", "-b", "ci-shape")
    assert rc == 0, "git init failed: %s" % out
    with open(os.path.join(repo, "README.md"), "w", encoding="utf-8") as fh:
        fh.write("one commit\n")
    for args in (("add", "README.md"), ("commit", "-q", "-m", "one")):
        rc, out = _git(repo, env, *args)
        assert rc == 0, "git %s failed: %s" % (" ".join(args), out)
    return repo, env


def _run_selftest_here(script, extra, cwd, env):
    """(returncode, output) of `python -I <script> --selftest <extra>` in `cwd`."""
    try:
        p = subprocess.run(
            [sys.executable, "-I", script, "--selftest", *extra],
            cwd=cwd, capture_output=True, text=True,
            encoding="utf-8", errors="replace", env=env, timeout=BOUND_S,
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


def test_extra_args_only_name_declared_scripts():
    # A key naming a script outside EXPECTED would be argv applied to nothing:
    # silent by construction, so it is red here.
    stale = sorted(set(EXTRA_ARGS) - set(EXPECTED))
    assert not stale, "EXTRA_ARGS names a script outside EXPECTED: %s" % stale


def test_sync_cost_selftest_survives_a_depth_one_checkout():
    """#1410 CR — the reason EXTRA_ARGS exists, pinned from BOTH sides on the
    same one-commit repository (CI's shape). The bare form must reproduce the
    environmental red (exit 2, "does not resolve"), the appended argv must be
    green. Without the first half this would prove only that some argv works;
    without the second, nothing."""
    rel = "scripts/sync-cost.py"
    script = os.path.join(_ROOT, rel)
    with tempfile.TemporaryDirectory() as tmp:
        repo, env = _one_commit_repo(tmp)
        # The fixture's shape is asserted before it is trusted: a `main` ref
        # here would mean the pin no longer reproduces CI.
        rc_main, out_main = _git(repo, env, "rev-parse", "--verify", "--quiet", "main^{commit}")
        assert rc_main != 0, (
            "the fixture HAS a `main` ref — it would not reproduce CI: %s" % out_main)
        rc_head, out_head = _git(repo, env, "rev-parse", "--verify", "--quiet", "HEAD^{commit}")
        assert rc_head == 0, "the fixture has no HEAD commit: %s" % out_head

        bare_rc, bare_out = _run_selftest_here(script, [], repo, env)
        assert bare_rc == 2, (
            "with its own defaults sync-cost.py must reproduce CI's environmental red "
            "in a depth-1 checkout (exit 2), got %r: %s" % (bare_rc, _printable(bare_out[-400:])))
        assert "does not resolve" in bare_out, (
            "the bare form must name the ref that is missing: %s" % _printable(bare_out[-400:]))

        extra = EXTRA_ARGS.get(rel, [])
        fixed_rc, fixed_out = _run_selftest_here(script, extra, repo, env)
        assert fixed_rc == 0, (
            "with EXTRA_ARGS[%r] = %r the selftest must run where CI runs it — "
            "an empty entry leaves it red: %s"
            % (rel, extra, _printable(fixed_out[-400:])))


if __name__ == "__main__":
    fails = 0
    for fn in [test_discovery_matches_the_pinned_list,
               test_discovery_ignores_a_docstring_example,
               test_discovery_accepts_both_declaration_forms,
               test_extra_args_only_name_declared_scripts,
               test_sync_cost_selftest_survives_a_depth_one_checkout,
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
