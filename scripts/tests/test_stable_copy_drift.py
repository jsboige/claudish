#!/usr/bin/env python3
"""Pins for scripts/stable-copy-drift.py (#1242).

Each case is one reading a seat needs: identical, drifted (dated by content,
not ancestry), CRLF-only difference, no stable copy at all, half a pair,
an unresolvable ref (instrument error, never a verdict), and the journal
witness that says WHICH file executed last.
"""
import contextlib
import importlib.util
import io
import os
import subprocess
import sys
import tempfile
from datetime import datetime, timezone
from pathlib import Path

TARGET = Path(__file__).resolve().parents[1] / "stable-copy-drift.py"
spec = importlib.util.spec_from_file_location("stable_copy_drift", TARGET)
drift = importlib.util.module_from_spec(spec)
spec.loader.exec_module(drift)

SCRIPT_REL, SCRIPT_STABLE = drift.PAIRS[0]
MODULE_REL, MODULE_STABLE = drift.PAIRS[1]


def _git(repo, *args):
    subprocess.run(
        ["git", "-C", str(repo), "-c", "user.name=pin", "-c", "user.email=pin@example.invalid",
         "-c", "commit.gpgsign=false", *args],
        check=True, capture_output=True,
    )


def _repo(root):
    repo = Path(root) / "repo"
    repo.mkdir()
    _git(repo, "init", "-q")
    # Bytes, not write_text: on Windows text mode turns \n into \r\n and the
    # CRLF case below would then double-convert (\r\r\n, a mangled file).
    for rel, raw in ((SCRIPT_REL, b"Write-Host 'one'\n"), (MODULE_REL, b"function One { 1 }\n")):
        path = repo / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(raw)
    _git(repo, "add", "-A")
    _git(repo, "commit", "-q", "-m", "one")
    return repo


def _deploy(repo, home, crlf=False):
    for repo_rel, stable_rel in drift.PAIRS:
        target = Path(home) / stable_rel
        target.parent.mkdir(parents=True, exist_ok=True)
        raw = (Path(repo) / repo_rel).read_bytes()
        target.write_bytes(raw.replace(b"\n", b"\r\n") if crlf else raw)


def _run(repo, home, ref="HEAD"):
    stream = io.StringIO()
    with contextlib.redirect_stdout(stream):
        code = drift.main(["--repo", str(repo), "--ref", ref, "--claudish-home", str(home)])
    return code, stream.getvalue()


def test_identical_pair_is_not_drift():
    with tempfile.TemporaryDirectory() as root:
        repo = _repo(root)
        home = Path(root) / "home"
        _deploy(repo, home)
        code, out = _run(repo, home)
    assert code == 0, out
    assert "VERDICT: IDENTICAL (2 of 2 are the committed content)" in out
    assert "DIFFERENT" not in out


def test_a_committed_change_after_the_deploy_is_drift_dated_by_content():
    with tempfile.TemporaryDirectory() as root:
        repo = _repo(root)
        home = Path(root) / "home"
        _deploy(repo, home)
        deployed_from = subprocess.run(
            ["git", "-C", str(repo), "rev-parse", "--short", "HEAD"],
            capture_output=True, text=True, encoding="utf-8", errors="replace",
        ).stdout.strip()
        (repo / SCRIPT_REL).write_bytes(b"Write-Host 'two'\n")
        _git(repo, "add", "-A")
        _git(repo, "commit", "-q", "-m", "two")
        code, out = _run(repo, home)
    assert code == 1, out
    # Dated by the blob it matches, which is the commit the copy was taken from --
    # an ancestry test would have been the wrong instrument (squash merges).
    assert "= the blob of %s" % deployed_from in out
    assert "1 commit(s) on HEAD touch it since" in out
    lines = out.splitlines()
    assert sum(line.startswith(SCRIPT_STABLE) and "DIFFERENT" in line for line in lines) == 1, out
    # Only the script moved: the module is still the committed one.
    assert sum(line.startswith(MODULE_STABLE) and "IDENTICAL" in line for line in lines) == 1, out
    assert "VERDICT: DRIFT (1 of 2 differ from HEAD)" in out


def test_a_crlf_copy_is_the_same_file():
    # The cardinality trap this repo already paid for once: a worktree copy
    # with autocrlf has other bytes and the same lines.
    with tempfile.TemporaryDirectory() as root:
        repo = _repo(root)
        home = Path(root) / "home"
        _deploy(repo, home, crlf=True)
        assert b"\r\n" in (home / SCRIPT_STABLE).read_bytes()
        code, out = _run(repo, home)
    assert code == 0, out
    assert "VERDICT: IDENTICAL (2 of 2 are the committed content)" in out


def test_a_seat_without_a_stable_copy_is_not_a_verdict_about_health():
    with tempfile.TemporaryDirectory() as root:
        repo = _repo(root)
        home = Path(root) / "home"
        home.mkdir()
        code, out = _run(repo, home)
    assert code == 0, out
    assert "NO-STABLE-COPY" in out
    assert "IDENTICAL" not in out


def test_half_a_pair_is_drift_because_the_task_goes_inert():
    with tempfile.TemporaryDirectory() as root:
        repo = _repo(root)
        home = Path(root) / "home"
        _deploy(repo, home)
        (home / MODULE_STABLE).unlink()
        code, out = _run(repo, home)
    assert code == 1, out
    assert sum(line.startswith(MODULE_STABLE) and line.rstrip().endswith("ABSENT") for line in out.splitlines()) == 1, out
    assert "VERDICT: DRIFT (1 of 2 missing, 0 differ)" in out
    assert "goes inert at its next tick" in out


def test_an_unresolvable_ref_is_an_instrument_error_not_a_verdict():
    with tempfile.TemporaryDirectory() as root:
        repo = _repo(root)
        home = Path(root) / "home"
        _deploy(repo, home)
        code, out = _run(repo, home, ref="origin/main")  # no remote in the temp repo
    assert code == 2, out
    assert "INSTRUMENT-ERROR" in out
    assert "UNKNOWN" in out
    assert "IDENTICAL" not in out and "DRIFT" not in out


def test_localized_instrument_error_survives_ascii_stdio():
    # Run the actual entry point in a new interpreter, injecting a localized git
    # failure without depending on the host's locale or executable lookup.
    bootstrap = (
        "import runpy, subprocess, sys; "
        "subprocess.run = lambda *a, **k: subprocess.CompletedProcess(a, 1, b'', "
        "'erreur \\u00e9'.encode('utf-8')); "
        "sys.argv = [sys.argv[1]]; runpy.run_path(sys.argv[0], run_name='__main__')"
    )
    env = os.environ.copy()
    env["PYTHONIOENCODING"] = "ascii"
    result = subprocess.run([sys.executable, "-c", bootstrap, str(TARGET)],
                            capture_output=True, env=env)
    assert result.returncode == 2, (result.stdout, result.stderr)
    assert b"INSTRUMENT-ERROR: git rev-parse --verify --quiet origin/main: erreur \\xe9" in result.stdout
    assert b"VERDICT: UNKNOWN" in result.stdout
    assert b"UnicodeEncodeError" not in result.stderr


def test_no_git_on_the_path_is_an_instrument_error_not_drift():
    """ai-01 blocked #1423 on this: with git removed from PATH, `subprocess.run` raised
    OSError, which escaped `except InstrumentError`; Python then exits 1 -- the DRIFT band.
    A broken instrument was being reported as a verdict. Every probe now goes through
    `_run()`, so the same seat exits 2 with a named UNKNOWN."""
    with tempfile.TemporaryDirectory() as root:
        repo = _repo(root)                      # built with git, before the PATH is cut
        home = Path(root) / "home"
        _deploy(repo, home)
        saved = os.environ.get("PATH", "")
        os.environ["PATH"] = ""
        try:
            code, out = _run(repo, home)
        finally:
            os.environ["PATH"] = saved
    assert code == 2, out
    assert "INSTRUMENT-ERROR" in out and "UNKNOWN" in out
    assert "DRIFT" not in out and "IDENTICAL" not in out


def test_a_pairs_path_absent_at_the_ref_is_an_instrument_error():
    """A stale PAIRS table must not check fewer files and still print IDENTICAL: here only
    the module was ever committed, so the script does not exist at the ref."""
    with tempfile.TemporaryDirectory() as root:
        repo = Path(root) / "repo"
        repo.mkdir()
        _git(repo, "init", "-q")
        path = repo / MODULE_REL
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(b"function One { 1 }\n")
        _git(repo, "add", "-A")
        _git(repo, "commit", "-q", "-m", "module only")
        home = Path(root) / "home"
        for _repo_rel, stable_rel in drift.PAIRS:   # _deploy reads the repo: it is incomplete
            target = home / stable_rel
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(b"x\n")
        code, out = _run(repo, home)
    assert code == 2, out
    assert "does not exist at HEAD" in out and "IDENTICAL" not in out


def test_commits_since_counts_only_the_commits_that_touch_the_file():
    """`-- path` on the rev-list: a commit that touches ANOTHER file must not inflate the
    age of the deployed copy (the body says 'commits that touch the file')."""
    with tempfile.TemporaryDirectory() as root:
        repo = _repo(root)
        home = Path(root) / "home"
        _deploy(repo, home)
        (repo / "scripts" / "unrelated.txt").write_bytes(b"x\n")
        _git(repo, "add", "-A")
        _git(repo, "commit", "-q", "-m", "unrelated")
        (repo / SCRIPT_REL).write_bytes(b"Write-Host 'two'\n")
        _git(repo, "add", "-A")
        _git(repo, "commit", "-q", "-m", "two")
        code, out = _run(repo, home)
    assert code == 1, out
    assert "1 commit(s) on HEAD touch it since" in out   # two commits exist, one touches it
    assert "2 commit(s)" not in out


def _journal(home, copy_mtime):
    line = ("2026-12-04T08:30:06.2848032+00:00 verdict=HEALTHY v6=True v4=True engine=up "
            "port=3000 pid=58664 copy_mtime=%s vmmem_gb=1\n" % copy_mtime)
    (Path(home) / drift.LOG_NAME).write_text(line, encoding="ascii")


def test_the_journal_names_the_file_that_executed():
    with tempfile.TemporaryDirectory() as root:
        repo = _repo(root)
        home = Path(root) / "home"
        _deploy(repo, home)
        ran_at = datetime(2026, 12, 4, 8, 26, 15, tzinfo=timezone.utc).timestamp()
        os.utime(home / SCRIPT_STABLE, (ran_at, ran_at))
        _journal(home, "2026-12-04T08:26:15.0763055Z")
        code, out = _run(repo, home)
        assert code == 0, out
        assert "the stable script is the one that ran" in out

        # Deployed since the last tick: the file on disk is what will run next.
        _journal(home, "2026-12-04T08:21:06.0000000Z")
        code, out = _run(repo, home)
        assert code == 0, out
        assert "the copy on disk is NEWER" in out

        # What the 04/12 finding looked like: the task ran a file that is not
        # the stable copy any more (here: the stable copy moved forward).
        _journal(home, "2026-12-04T09:00:00.0000000Z")
        code, out = _run(repo, home)
        assert code == 0, out
        assert "the task last ran ANOTHER file" in out


def test_the_journal_reader_takes_the_newest_verdict_line():
    """The fixture used to carry ONE line, so a reader taking the oldest line survived the
    mutation pass (ai-01 review). Here the newest line names a file that is NOT the stable
    copy while the older one matches: the verdict must follow the newest."""
    with tempfile.TemporaryDirectory() as root:
        repo = _repo(root)
        home = Path(root) / "home"
        _deploy(repo, home)
        ran_at = datetime(2026, 12, 4, 8, 26, 15, tzinfo=timezone.utc).timestamp()
        os.utime(home / SCRIPT_STABLE, (ran_at, ran_at))
        _journal(home, "2026-12-04T08:26:15.0763055Z")        # older: matches the file
        with open(home / drift.LOG_NAME, "a", encoding="ascii") as handle:
            handle.write("2026-12-04T09:00:00.0000000Z verdict=HEALTHY "
                         "copy_mtime=2026-12-04T09:00:00.0000000Z\n")
        code, out = _run(repo, home)
    assert code == 0, out
    assert "the task last ran ANOTHER file" in out
    assert "the stable script is the one that ran" not in out


if __name__ == "__main__":
    test_identical_pair_is_not_drift()
    test_a_committed_change_after_the_deploy_is_drift_dated_by_content()
    test_a_crlf_copy_is_the_same_file()
    test_a_seat_without_a_stable_copy_is_not_a_verdict_about_health()
    test_half_a_pair_is_drift_because_the_task_goes_inert()
    test_an_unresolvable_ref_is_an_instrument_error_not_a_verdict()
    test_localized_instrument_error_survives_ascii_stdio()
    test_the_journal_names_the_file_that_executed()
    test_no_git_on_the_path_is_an_instrument_error_not_drift()
    test_a_pairs_path_absent_at_the_ref_is_an_instrument_error()
    test_commits_since_counts_only_the_commits_that_touch_the_file()
    test_the_journal_reader_takes_the_newest_verdict_line()
    print("stable-copy-drift pins: 12/12")
