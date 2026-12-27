"""Exercise the Windows-only test manifest and its guard against the real tree.

The runner (`scripts/tests/ci-windows-only.ps1`) is one shared script: the CI
job of `pester-scripts.yml` and a seat both call it, so these tests exercise
the same entry point CI pays for, not a reimplementation.

This is the instrument of #1918 as ported to replatform/v15 (#1949, #1975).
The tree differs from main's in three ways these pins follow:
  - two bun groups, both conditional tests written AT THE CALL (Scope = test,
    read by test name); no pytest group;
  - eight files of the tree are gated on darwin and none of them is a
    Windows-only group. `darwin` carries the letters `win`, so main's line net
    reported them: the guard reads the gate's own condition and withdraws a
    gate that names no Windows. Witness 1 is that rule, end to end - a scratch
    carrying only darwin gates beside the two listed files stays green;
  - this file is excluded from the scan by name
    (Get-ClaudishWindowsOnlyInstrumentFiles): its witnesses carry marker text
    as strings.

Outcomes pinned, not just the happy path:
  - -ListOnly prints every manifest entry with its scope;
  - -CheckOnly is GREEN on the real tree, counts the two groups and reads a
    positive number of files (a guard that reads nothing is not green);
  - RED on an unlisted Windows-only group (witness 2), an entry whose gate
    changed (3), an empty root (4), a listed group left out of the manifest
    (5). Each red sits beside its own green control on the same scratch.

Run: python scripts/tests/test_windows_only_manifest.py
"""
import os
import re
import shutil
import subprocess
import sys
import tempfile

_HERE = os.path.dirname(os.path.abspath(__file__))
_ROOT = os.path.dirname(os.path.dirname(_HERE))
RUNNER = os.path.join(_ROOT, "scripts", "tests", "ci-windows-only.ps1")
TABLE = os.path.join(_ROOT, "scripts", "tests", "windows-only-tests.ps1")
REAL = (
    "packages/cli/src/cwd-env-control.test.ts",
    "packages/cli/src/launch-env.test.ts",
)
OK = "WINDOWS-ONLY-GUARD: OK"
MANIFEST = "WINDOWS-ONLY-MANIFEST: 2 entry/entries, 2 file(s) with a Windows-only marker, "

FAILS = []
SHELL = shutil.which("pwsh") or shutil.which("powershell")

# Marker text, as strings - the reason this file is excluded from the scan.
WIN_ONLY_PY = """\
import sys
import unittest

IS_WIN = sys.platform == 'win32'


@unittest.skipUnless(IS_WIN, 'Windows only')
class UnlistedTests(unittest.TestCase):
    def test_nothing(self):
        self.assertTrue(True)
"""
# Three spellings of a darwin gate: a flag, a comparison, and the skipIf
# direction. Each carries the letters `win`; none names Windows.
MAC_ONLY_PY = """\
import sys
import unittest

import pytest

IS_DARWIN = sys.platform == 'darwin'


@unittest.skipUnless(IS_DARWIN, 'macOS only')
class MacOnlyTests(unittest.TestCase):
    def test_nothing(self):
        self.assertTrue(True)


@pytest.mark.skipif(sys.platform != 'darwin', reason='macOS only')
def test_mac_too():
    assert True
"""
MAC_ONLY_TS = """\
import { describe, it } from "bun:test";

const macOnly = describe.skipIf(process.platform !== "darwin");

macOnly("a darwin gate", () => {
  it("runs on darwin", () => {});
});

it.skipIf(process.platform === "darwin")("skipped ON darwin", () => {});
"""
WIN_ONLY_TS = """\
import { describe, it } from "bun:test";

describe("an ordinary suite", () => {
  it.skipIf(process.platform !== "win32")("unlisted: a Windows-only test", () => {});
});
"""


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


def tail(r):
    return (r.stdout or "")[-700:] + (r.stderr or "")[-300:]


def real_tree(scratch):
    """The two listed files of the real tree, unmodified."""
    for rel in REAL:
        dst = os.path.join(scratch, *rel.split("/"))
        os.makedirs(os.path.dirname(dst), exist_ok=True)
        shutil.copy(os.path.join(_ROOT, *rel.split("/")), dst)


def write(path, text):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8", newline="") as f:
        f.write(text)


def main():
    check("the seat ships a PowerShell", SHELL is not None, "pwsh/powershell not found")
    if not SHELL:
        return 1
    check("the runner exists", os.path.isfile(RUNNER), RUNNER)
    check("the table exists", os.path.isfile(TABLE), TABLE)

    listed = run(_ROOT, "-ListOnly")
    check("ListOnly exit 0", listed.returncode == 0, tail(listed))
    check("ListOnly names the first bun group with its scope",
          "bun: " + REAL[0] + " [skipIf] scope=test" in listed.stdout, listed.stdout)
    check("ListOnly names the second bun group with its scope",
          "bun: " + REAL[1] + " [skipIf] scope=test" in listed.stdout, listed.stdout)
    check("ListOnly names no pytest group on this tree", "pytest" not in listed.stdout,
          listed.stdout)

    guard = run(_ROOT, "-CheckOnly")
    check("CheckOnly exit 0 on the real tree", guard.returncode == 0, tail(guard))
    check("the guard says OK and prints its scan size",
          OK in guard.stdout and "file(s) scanned" in guard.stdout, tail(guard))
    check("the guard counts the two groups", MANIFEST in guard.stdout, tail(guard))
    # The blind-scanner regression, measured while writing the runner: an
    # absolute-path exclusion swallowed a checkout living under .tmp/ and the
    # guard saw 0 files. The root of this run IS such a checkout on an agent
    # seat, so a green guard here is the proof; the count must be positive too.
    m = re.search(r"(\d+) file\(s\) scanned", guard.stdout)
    scanned = int(m.group(1)) if m else 0
    check("the guard scanned a positive number of files", scanned > 0, tail(guard))

    # ---- witness 1: darwin gates name no Windows - the scratch stays green
    with tempfile.TemporaryDirectory() as td:
        scratch = os.path.join(td, "tree")
        real_tree(scratch)
        write(os.path.join(scratch, "scripts", "tests", "test_mac_only_shape.py"), MAC_ONLY_PY)
        write(os.path.join(scratch, "packages", "cli", "src", "mac-only.test.ts"), MAC_ONLY_TS)

        r = run(scratch, "-CheckOnly")
        check("a scratch carrying only darwin gates beside the two listed files is GREEN",
              r.returncode == 0, tail(r))
        # 4 scanned: the darwin files were READ and withdrawn, not excluded.
        check("... having read the darwin files, and counted nothing but the two groups",
              MANIFEST + "4 file(s) scanned" in r.stdout, tail(r))

        # ---- witness 2: an unlisted Windows-only group turns the guard red
        extra_py = os.path.join(scratch, "scripts", "tests", "test_unlisted_win_group.py")
        write(extra_py, WIN_ONLY_PY)
        r = run(scratch, "-CheckOnly")
        check("an unlisted Windows-only pytest group is RED", r.returncode == 1, tail(r))
        check("the failure names the file",
              "UNLISTED Windows-only group in scripts/tests/test_unlisted_win_group.py" in r.stdout,
              tail(r))
        check("the failure names the remedy", "Get-ClaudishWindowsOnlyTests" in r.stdout, tail(r))
        check("the darwin files are still not reported",
              "UNLISTED Windows-only group in scripts/tests/test_mac_only_shape.py" not in r.stdout
              and "UNLISTED Windows-only group in packages/cli/src/mac-only.test.ts" not in r.stdout,
              tail(r))

        # The same failure on the bun side, written at the call like the two
        # listed groups.
        os.remove(extra_py)
        write(os.path.join(scratch, "packages", "cli", "src", "unlisted.test.ts"), WIN_ONLY_TS)
        r = run(scratch, "-CheckOnly")
        check("an unlisted Windows-only bun test is RED", r.returncode == 1, tail(r))
        check("the failure names the bun file",
              "UNLISTED Windows-only group in packages/cli/src/unlisted.test.ts" in r.stdout,
              tail(r))

    # ---- witness 3: an entry whose gate changed is STALE, not green
    with tempfile.TemporaryDirectory() as td:
        scratch = os.path.join(td, "tree")
        real_tree(scratch)
        target = os.path.join(scratch, *REAL[0].split("/"))
        with open(target, "r", encoding="utf-8", newline="") as f:
            text = f.read()
        gate = '.skipIf(process.platform !== "win32")'
        # The instrument before the measurement: a witness whose mutation
        # touched nothing would prove the scratch red for another reason.
        check("the stale witness finds the gate it mutates", text.count(gate) >= 1,
              "occurrences: %d" % text.count(gate))
        # Skipped ON Windows now: no Windows-only marker is left in the file.
        write(target, text.replace(gate, '.skipIf(process.platform === "win32")'))
        r = run(scratch, "-CheckOnly")
        check("a stale entry is RED", r.returncode == 1, tail(r))
        check("the failure says STALE and names the file",
              "STALE entry " + REAL[0] in r.stdout, tail(r))

    # ---- witness 4: a root with no test file at all is an error, never green
    with tempfile.TemporaryDirectory() as td:
        r = run(td, "-CheckOnly")
        check("an empty root is RED (a blind scanner cannot pass)", r.returncode != 0, tail(r))
        check("the failure says the scan read nothing",
              "0 test file scanned" in r.stdout + r.stderr, tail(r))

    # ---- witness 5: a real listed group cannot be omitted
    with tempfile.TemporaryDirectory() as td:
        scratch = os.path.join(td, "tree")
        real_tree(scratch)
        # The runner resolves its table beside itself: invoke its scratch copy.
        runner = os.path.join(scratch, "scripts", "tests", "ci-windows-only.ps1")
        table = os.path.join(scratch, "scripts", "tests", "windows-only-tests.ps1")
        os.makedirs(os.path.dirname(runner), exist_ok=True)
        shutil.copy(RUNNER, runner)
        shutil.copy(TABLE, table)
        r = run(scratch, "-CheckOnly", runner=runner)
        check("the scratch runner is GREEN on the unmodified table (control)",
              r.returncode == 0, tail(r))
        with open(TABLE, "r", encoding="utf-8", newline="") as f:
            text = f.read()
        for rel in REAL:
            entry = re.search(
                r"(?ms)^        \[ordered\]@\{\r?\n            Kind   = 'bun'\r?\n"
                r"            File   = '" + re.escape(rel) + r"'.*?^        \}\r?\n", text)
            check("the real entry is found before mutation: " + rel, entry is not None)
            if not entry:
                continue
            with open(table, "w", encoding="utf-8", newline="") as f:
                f.write(text[:entry.start()] + text[entry.end():])
            r = run(scratch, "-CheckOnly", runner=runner)
            check("a listed group left out of the manifest is RED: " + rel,
                  r.returncode == 1, tail(r))
            check("it is named UNLISTED: " + rel,
                  "UNLISTED Windows-only group in " + rel in r.stdout, tail(r))

    print()
    if FAILS:
        print("FAILED: %d -> %s" % (len(FAILS), FAILS))
        return 1
    print("all pins green")
    return 0


if __name__ == "__main__":
    sys.exit(main())
