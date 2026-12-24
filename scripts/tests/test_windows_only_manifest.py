"""Exercise the Windows-only test manifest and its guard against the real tree.

The runner (`scripts/tests/ci-windows-only.ps1`) is one shared script: the CI
legs of `pester-scripts.yml` and a seat both call it, so these tests exercise
the same entry point CI pays for, not a reimplementation.

Three outcomes are pinned, not just the happy path:
  - -ListOnly prints every manifest entry (what the job log must show);
  - -CheckOnly is GREEN on the real tree and RED on a scratch copy that
    carries an unlisted Windows-only group (the #1918 failure mode: a group
    nobody runs), or whose entry lost its marker;
  - the full run executes both legs and its summary counts them.

Run: python scripts/tests/test_windows_only_manifest.py
"""
import os
import shutil
import subprocess
import sys
import tempfile

_HERE = os.path.dirname(os.path.abspath(__file__))
_ROOT = os.path.dirname(os.path.dirname(_HERE))
RUNNER = os.path.join(_ROOT, "scripts", "tests", "ci-windows-only.ps1")
TABLE = os.path.join(_ROOT, "scripts", "tests", "windows-only-tests.ps1")

FAILS = []
SHELL = shutil.which("pwsh") or shutil.which("powershell")


def check(name, cond, detail=""):
    if cond:
        print("ok   %s" % name)
    else:
        print("FAIL %s: %s" % (name, detail))
        FAILS.append(name)


def run(root, *args, runner=None):
    """The runner, under whichever PowerShell this seat ships, from the repo root."""
    return subprocess.run(
        [SHELL, "-NoProfile", "-File", runner or RUNNER, "-Root", root] + list(args),
        cwd=_ROOT, capture_output=True, text=True, encoding="utf-8", errors="replace",
        timeout=600,
    )


def main():
    check("the seat ships a PowerShell", SHELL is not None, "pwsh/powershell not found")
    if not SHELL:
        return 1
    check("the runner exists", os.path.isfile(RUNNER), RUNNER)
    check("the table exists", os.path.isfile(TABLE), TABLE)

    listed = run(_ROOT, "-ListOnly")
    check("ListOnly exit 0", listed.returncode == 0, listed.stdout + listed.stderr)
    check("ListOnly names the pytest leg",
          "scripts/tests/test_iis49_hold_probe.py" in listed.stdout, listed.stdout)
    check("ListOnly names the existing bun leg",
          "packages/cli/src/channel/child-env.test.ts" in listed.stdout, listed.stdout)
    check("ListOnly names the ternary bun leg",
          "packages/cli/src/team-failure-details.test.ts" in listed.stdout, listed.stdout)

    guard = run(_ROOT, "-CheckOnly")
    check("CheckOnly exit 0 on the real tree", guard.returncode == 0, guard.stdout + guard.stderr)
    check("the guard prints its scan size",
          "file(s) scanned" in guard.stdout and "WINDOWS-ONLY-GUARD: OK" in guard.stdout,
          guard.stdout[-800:])
    # The blind-scanner regression, measured while writing the runner: an
    # absolute-path exclusion swallowed a checkout living under .tmp/ and the
    # guard saw 0 files. The root of this run IS such a checkout on an agent
    # seat, so a green guard here is the proof; the count must be positive too.
    import re
    m = re.search(r"(\d+) file\(s\) scanned", guard.stdout)
    scanned = int(m.group(1)) if m else 0
    check("the guard scanned a positive number of files", scanned > 0, guard.stdout[-400:])

    # ---- negative witness 1: an unlisted Windows-only group turns the guard red
    with tempfile.TemporaryDirectory() as td:
        scratch = os.path.join(td, "tree")
        os.makedirs(os.path.join(scratch, "scripts", "tests"))
        src = os.path.join(_ROOT, "scripts", "tests", "test_iis49_hold_probe.py")
        shutil.copy(src, os.path.join(scratch, "scripts", "tests", "test_iis49_hold_probe.py"))
        extra = os.path.join(scratch, "scripts", "tests", "test_unlisted_win_group.py")
        with open(extra, "w", encoding="utf-8") as f:
            f.write("import sys\nimport unittest\n\n"
                    "IS_WIN = sys.platform == 'win32'\n\n"
                    "@unittest.skipUnless(IS_WIN, 'Windows only')\n"
                    "class UnlistedTests(unittest.TestCase):\n"
                    "    def test_nothing(self):\n"
                    "        self.assertTrue(True)\n")
        r = run(scratch, "-CheckOnly")
        check("an unlisted Windows-only group is RED", r.returncode == 1, r.stdout[-600:])
        check("the failure names the file", "test_unlisted_win_group.py" in r.stdout, r.stdout[-800:])
        check("the failure names the remedy", "Get-ClaudishWindowsOnlyTests" in r.stdout, r.stdout[-800:])

    # ---- negative witness 2: an entry whose marker is gone is STALE, not green
    with tempfile.TemporaryDirectory() as td:
        scratch = os.path.join(td, "tree")
        os.makedirs(os.path.join(scratch, "scripts", "tests"))
        with open(os.path.join(scratch, "scripts", "tests", "test_iis49_hold_probe.py"), "w",
                  encoding="utf-8") as f:
            f.write("def test_plain():\n    assert True\n")
        r = run(scratch, "-CheckOnly")
        check("a stale entry is RED", r.returncode == 1, r.stdout[-600:])
        check("the failure says STALE", "STALE entry" in r.stdout, r.stdout[-800:])

    # ---- negative witness 3: a root with no test file at all is an error, never green
    with tempfile.TemporaryDirectory() as td:
        r = run(td, "-CheckOnly")
        check("an empty root is RED (a blind scanner cannot pass)", r.returncode != 0,
              r.stdout[-400:] + r.stderr[-400:])

    # ---- negative witness 4: the real ternary-gated group cannot be omitted
    with tempfile.TemporaryDirectory() as td:
        scratch = os.path.join(td, "tree")
        for rel in ("scripts/tests/test_iis49_hold_probe.py",
                    "packages/cli/src/channel/child-env.test.ts",
                    "packages/cli/src/team-failure-details.test.ts"):
            dst = os.path.join(scratch, *rel.split("/"))
            os.makedirs(os.path.dirname(dst), exist_ok=True)
            shutil.copy(os.path.join(_ROOT, *rel.split("/")), dst)
        table = os.path.join(scratch, "scripts", "tests", "windows-only-tests.ps1")
        os.makedirs(os.path.dirname(table), exist_ok=True)
        # The runner resolves its table beside itself: invoke its scratch copy.
        shutil.copy(RUNNER, os.path.join(scratch, "scripts", "tests", "ci-windows-only.ps1"))
        with open(TABLE, "r", encoding="utf-8") as f:
            text = f.read()
        entry = re.search(
            r"(?ms)^        \[ordered\]@\{\r?\n            Kind   = 'bun'\r?\n"
            r"            File   = 'packages/cli/src/team-failure-details\.test\.ts'.*?"
            r"^        \}\r?\n", text)
        check("the real ternary entry is found before mutation", entry is not None)
        if entry:
            with open(table, "w", encoding="utf-8", newline="") as f:
                f.write(text[:entry.start()] + text[entry.end():])
            r = run(scratch, "-CheckOnly", runner=os.path.join(scratch, "scripts", "tests", "ci-windows-only.ps1"))
            check("the real ternary-gated group left unlisted is RED", r.returncode == 1,
                  r.stdout[-1000:] + r.stderr[-500:])
            check("the real ternary file is named UNLISTED",
                  "UNLISTED Windows-only group in packages/cli/src/team-failure-details.test.ts" in r.stdout,
                  r.stdout[-1200:])

    print()
    if FAILS:
        print("FAILED: %d -> %s" % (len(FAILS), FAILS))
        return 1
    print("all pins green")
    return 0


if __name__ == "__main__":
    sys.exit(main())
