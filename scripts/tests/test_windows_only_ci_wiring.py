# The wiring of #1918 on replatform/v15 (#1949, #1975), pinned from the
# workflow files as CI will read them.
#
# The behaviour is pinned elsewhere (windows-only-manifest.Tests.ps1 pins the
# readers, test_windows_only_manifest.py runs the guard on real and broken
# trees). What is left is the part a unit test cannot see: the YAML a runner
# executes. A job with a wrong `if:` compiles and never runs, and a trigger
# that does not fire on a packages-only PR is silent - both are the failure
# mode of #1918 itself, so they are pinned here as text. A generic YAML load
# would accept the drift this file exists to catch (a step moved under the
# wrong job, a lost guard), because the drift IS valid YAML.
#
# One thing this port does differently from main, and pins: the Windows-only
# run is a JOB of its own in pester-scripts.yml, not a step of a Pester leg as
# on main. It has no interpreter axis (bun is the same under both) and a short
# timeout of its own, so its red is read on its own line and no Pester leg
# pays for its bun install; no Pester step may carry it.
#
# The suite axis (#2089, the port of #1320) is pinned here for what the Pester
# guard cannot see: suite-partition.Tests.ps1 proves the TABLE (every
# *.Tests.ps1 in exactly one leg), but only the workflow says which legs CI
# starts. A leg of the table missing from the matrix is green everywhere and
# never runs; a step that loses its -Suite runs the whole directory again, at
# 90 % of the cap; a SUITE env dropped from the job turns $env:SUITE empty.
# Until #2089 this file pinned the opposite ("no suite axis on this branch,
# two legs that each run the whole scripts/tests directory, 27 min 00 s / 27
# min 20 s (pwsh) and 27 min 21 s / 27 min 30 s (powershell) against the
# 30-minute cap, runs 51758320641, 51385799956"): those three pins went red
# in CI on the PR that introduced the axis (run 52442417966, 29/12).
#
# This file is scanned by the guard like every scripts/**/*.py: it carries no
# Windows-only marker text.
#
# Run: python scripts/tests/test_windows_only_ci_wiring.py
import os
import re

_HERE = os.path.dirname(os.path.abspath(__file__))
_ROOT = os.path.dirname(os.path.dirname(_HERE))
PESTER = os.path.join(_ROOT, ".github", "workflows", "pester-scripts.yml")
TEST = os.path.join(_ROOT, ".github", "workflows", "test.yml")
TABLE = os.path.join(_ROOT, "scripts", "tests", "windows-only-tests.ps1")
SUITES = os.path.join(_ROOT, "scripts", "tests", "ci-suites.ps1")
GATE = os.path.join(_ROOT, "scripts", "tests", "windows-only-manifest.Tests.ps1")

FAILS = []

# The extractor's own control, parsed by the same functions as the real
# workflows: a literal block whose comment MENTIONS another step's command, a
# one-line run, a `uses:` step, a job-level comment that names a script, a
# second job, and four-space mapping lines above `jobs:` (which read as jobs
# for a looser parser - measured on main, 23/12).
FIXTURE = """\
name: Fixture
on:
  pull_request:
    paths:
      - 'scripts/**'
concurrency:
  group: x
jobs:
  job:
    runs-on: windows-latest
    steps:
      # a comment block between steps
      - name: first
        shell: pwsh
        run: |
          & ./scripts/tests/run-pester.ps1 -ExcludeTagFilter HostBound
          # a mention, not a command: ci-windows-only.ps1
      - name: second
        if: matrix.shell == 'pwsh'
        shell: pwsh
        run: ./scripts/tests/ci-windows-only.ps1 -CheckOnly
      - uses: actions/checkout@v5
  # a job-level comment naming a script: ci-windows-only.ps1
  other:
    runs-on: ubuntu-latest
    timeout-minutes: 5
    steps:
      - run: echo hi
"""


def check(name, cond, detail=""):
    if cond:
        print("ok   %s" % name)
    else:
        print("FAIL %s: %s" % (name, detail))
        FAILS.append(name)


def read(path):
    with open(path, "r", encoding="utf-8") as f:
        return f.read()


def steps_of(text, job_name):
    """The blocks (text) of the step entries of ONE job.

    A job is a two-space child of the top-level `jobs:` key, a step a
    `      - ` line under it. Each block runs to the next step of the same
    job, so an `if:` is read on the step that carries it - never somewhere
    else in the file.
    """
    lines = text.splitlines()
    in_jobs = False
    jobs = {}
    current = None
    for i, line in enumerate(lines):
        if line.strip() == "jobs:" and not line.startswith(" "):
            in_jobs = True
            continue
        if not in_jobs:
            continue
        if line and not line[0].isspace():
            break  # a new top-level key ends the jobs mapping
        m = re.match(r"^  ([A-Za-z0-9_-]+):\s*$", line)
        if m:
            current = m.group(1)
            jobs[current] = []
        elif current is not None and re.match(r"^      - ", line):
            jobs[current].append(i)
    if job_name not in jobs:
        return []
    starts = jobs[job_name]
    out = []
    for n, start in enumerate(starts):
        end = starts[n + 1] if n + 1 < len(starts) else len(lines)
        # The block ends at the first line that leaves the step list: a
        # less-indented, non-blank line (the next job, or a comment above it).
        block = []
        for line in lines[start:end]:
            if block and line.strip() and (len(line) - len(line.lstrip(" "))) < 6:
                break
            block.append(line)
        out.append("\n".join(block))
    return out


def job_block(text, job_name):
    """The text of ONE job, its header line to the next job header - for the
    job-level keys (`runs-on`, `timeout-minutes`, `strategy`) a step block
    cannot carry."""
    lines = text.splitlines()
    start = None
    for i, line in enumerate(lines):
        if re.match(r"^  %s:\s*$" % re.escape(job_name), line):
            start = i
            break
    if start is None:
        return ""
    out = [lines[start]]
    for line in lines[start + 1:]:
        if re.match(r"^  [A-Za-z0-9_-]+:\s*$", line):
            break
        out.append(line)
    return "\n".join(out)


def parse_step(block):
    """name / if (list) / uses / run (the command lines) of one step block.

    `run` holds the COMMANDS: the value of a one-line run, or the non-comment
    lines of its literal block (a comment line that names another step's
    script is not a command - the first extractor read it as one).
    """
    info = {"name": None, "if": [], "uses": None, "run": []}
    run_indent = None
    for line in block.splitlines():
        if not line.strip():
            continue
        indent = len(line) - len(line.lstrip(" "))
        m = re.match(r"^\s*(?:- )?(name|if|uses|run):\s*(.*)$", line)
        if m:
            key, value = m.group(1), m.group(2).strip()
            run_indent = None
            if key == "name":
                info["name"] = value
            elif key == "if":
                info["if"].append(value)
            elif key == "uses":
                info["uses"] = value
            elif value:
                if value in ("|", "|-", "|+", ">", ">-", ">+"):
                    run_indent = indent
                else:
                    info["run"].append(value)
            continue
        if run_indent is not None and indent > run_indent:
            if not line.strip().startswith("#"):
                info["run"].append(line.strip())
            continue
        run_indent = None
    return info


def steps_running(blocks, needle):
    return [b for b in blocks if any(needle in c for c in parse_step(b)["run"])]


def label(block):
    info = parse_step(block)
    return info["name"] or info["uses"] or block.splitlines()[0].strip()


def extractor_control():
    """The instrument before the measurement: fails loudly, never green-on-empty."""
    control = steps_of(FIXTURE, "job")
    assert [label(b) for b in control] == ["first", "second", "actions/checkout@v5"], \
        "step extractor control failed: %s" % [label(b) for b in control]
    assert [label(b) for b in steps_of(FIXTURE, "other")] == ["- run: echo hi"]
    assert steps_of(FIXTURE, "paths") == [], "a mapping line above jobs: is not a job"
    assert steps_of(FIXTURE, "no-such-job") == []
    first = parse_step(control[0])
    assert first["run"] == ["& ./scripts/tests/run-pester.ps1 -ExcludeTagFilter HostBound"], first["run"]
    second = parse_step(control[1])
    assert second["if"] == ["matrix.shell == 'pwsh'"], second["if"]
    assert len(steps_running(control, "run-pester.ps1")) == 1
    assert len(steps_running(control, "ci-windows-only.ps1")) == 1, \
        "a comment that names a script is not a step that runs it"
    assert steps_running(control, "ci-windows-only.ps1")[0] is control[1]
    other = job_block(FIXTURE, "other")
    assert "a job-level comment naming a script" not in other, \
        "the extraction of a job stops at its own header: %r" % other


def main():
    extractor_control()
    pester = read(PESTER)
    test = read(TEST)
    table = read(TABLE)

    # ---- 1. the Windows-only run is a JOB of its own in pester-scripts.yml ----
    pester_blocks = steps_of(pester, "pester-scripts")
    check("the pester-scripts job is found in its own workflow", len(pester_blocks) > 0,
          "jobs: %s" % re.findall(r"^  ([A-Za-z0-9_-]+):\s*$", pester, re.M))
    check("no Pester step runs the Windows-only runner: it is a job of its own on this branch",
          steps_running(pester_blocks, "ci-windows-only.ps1") == [],
          "candidates: %s" % [label(b) for b in steps_running(pester_blocks, "ci-windows-only.ps1")])

    # ---- the suite axis (#2089, the port of #1320) ----
    declared = re.search(r"^\s+suite:\s*\[([^\]]+)\]", pester, re.M)
    check("the Pester job declares its suite axis", declared is not None,
          "no `suite: [...]` line: the legs would run the whole scripts/tests directory again")
    pester_job = job_block(pester, "pester-scripts")
    check("the job hands its leg to the steps as SUITE from the matrix",
          re.search(r"^\s+SUITE:\s*\$\{\{\s*matrix\.suite\s*\}\}\s*$", pester_job, re.M) is not None,
          "without it $env:SUITE is empty and the step runs the whole directory")
    suites = read(SUITES)
    legs = re.findall(r"^        '([a-z0-9-]+)' = @\(\n(.*?)^        \)", suites, re.M | re.S)
    leg_names = [name for name, body in legs]
    if declared is not None:
        matrix_legs = [s.strip() for s in declared.group(1).split(",")]
        check("every matrix leg is a leg of the table (an unknown leg stops the step at exit 2)",
              all(m in leg_names for m in matrix_legs), "%s vs %s" % (matrix_legs, leg_names))
        check("every leg of the table is in the matrix (a leg left out never runs in CI)",
              all(n in matrix_legs for n in leg_names), "%s vs %s" % (matrix_legs, leg_names))
    else:
        check("the table of legs is read (never green on an empty read)", len(leg_names) > 0, str(leg_names))

    blocks = steps_of(pester, "windows-only")
    check("the windows-only job is found", len(blocks) > 0,
          "jobs: %s" % re.findall(r"^  ([A-Za-z0-9_-]+):\s*$", pester, re.M))
    found = steps_running(blocks, "ci-windows-only.ps1")
    check("exactly one step runs ci-windows-only.ps1", len(found) == 1,
          "candidates: %s" % [label(b) for b in found])
    if not found:
        print()
        print("FAILED: %d -> %s" % (len(FAILS), FAILS))
        return 1
    step = found[0]
    info = parse_step(step)
    check("the step carries no if: - its job has no matrix to gate on",
          info["if"] == [], str(info["if"]))
    check("the step runs on the pwsh shell (the lane the readers were written for)",
          re.search(r"^\s+shell:\s*pwsh\s*$", step, re.M) is not None)
    check("the step runs the groups, not the guard alone",
          not any(re.search(r"-CheckOnly\b", c) for c in info["run"]), str(info["run"]))
    check("the step runs the runner as a command of its own",
          any(re.search(r"ci-windows-only\.ps1\s*$", c) for c in info["run"]), str(info["run"]))
    check("the step does not preset the home (the win32 sandbox is the preload's to create)",
          not any("CLAUDISH_TEST_PRESET_HOME" in c for c in info["run"]),
          "preset mode needs a throwaway HOME set by the launcher; on win32 the preload makes one")
    check("the step is the LAST step of its job (checkout and pins come before it)",
          blocks.index(step) == len(blocks) - 1, "steps: %s" % [label(b) for b in blocks])

    job = job_block(pester, "windows-only")
    check("the windows-only job is a windows-latest job",
          re.search(r"^\s+runs-on:\s*windows-latest\s*$", job, re.M) is not None)
    m = re.search(r"^\s+timeout-minutes:\s*(\d+)\s*$", job, re.M)
    check("the windows-only job carries its own short timeout (not the Pester cap)",
          m is not None and 1 <= int(m.group(1)) <= 15, m.group(1) if m else "no timeout-minutes")
    check("the windows-only job declares no matrix (one interpreter, no axis to split)",
          re.search(r"^\s+matrix:", job, re.M) is None)
    check("the windows-only job checks out the repository",
          any((parse_step(b)["uses"] or "").startswith("actions/checkout@v") for b in blocks),
          "steps: %s" % [label(b) for b in blocks])

    # ---- the toolchain pins, ahead of the step ----
    pins = {}
    for b in blocks:
        p = parse_step(b)
        if p["uses"] and "setup-python" in p["uses"]:
            pins["python"] = b
        if p["uses"] and "setup-bun" in p["uses"]:
            pins["bun"] = b
    has_pytest = re.search(r"Kind\s*=\s*'pytest'", table) is not None
    if has_pytest:
        check("the table lists a pytest group, so the job installs a pinned Python before the step",
              "python" in pins and re.search(r'python-version:\s*"?3\.12"?', pins.get("python", "")) is not None,
              label(pins["python"]) if "python" in pins else "no setup-python step")
        if "python" in pins:
            check("the Python pin precedes the step", blocks.index(pins["python"]) < blocks.index(step))
    else:
        check("no Python is installed, and the table lists no pytest group (the two must agree)",
              "python" not in pins,
              "a setup-python step with no pytest group to run; add the group to the table or drop the pin")
    check("the job installs a pinned bun before the step (bare `bun` would be the image's)",
          "bun" in pins and blocks.index(pins["bun"]) < blocks.index(step),
          "no setup-bun step" if "bun" not in pins else "after the step")
    if "bun" in pins:
        check("the bun pin is oven-sh/setup-bun@v2 (a versioned action, not a floating ref)",
              re.search(r"oven-sh/setup-bun@v2\b", pins["bun"]) is not None, pins["bun"].splitlines()[0])
        m = re.search(r"bun-version-file:\s*(\S+)", pins["bun"])
        t = re.search(r"bun-version-file:\s*(\S+)", test)
        check("the bun pin is test.yml's file pin (one version per CI, commensurable counts)",
              m is not None and t is not None and m.group(1) == t.group(1),
              "%s vs %s" % (m.group(1) if m else "?", t.group(1) if t else "?"))
        check("the file the bun pin names exists at the repository root",
              m is not None and os.path.isfile(os.path.join(_ROOT, m.group(1))),
              m.group(1) if m else "?")
        check("the bun pin is not `latest`", re.search(r"bun-version:\s*latest", pins["bun"]) is None)

    # ---- each Pester step runs the LEG the matrix names, through ci-pester.ps1 ----
    # ci-pester.ps1 is the one entry point: it resolves -Suite through the
    # table (ci-suites.ps1) and calls the hermetic runner ONCE PER FILE,
    # printing a FILE-DURATION line for each. Without -Suite it runs the whole
    # directory - the 90 % of the cap this axis exists to leave (#2089).
    for lane, shell in (("pwsh", "pwsh"), ("win51", "powershell")):
        hits = [b for b in pester_blocks
                if any("ci-pester.ps1" in c and "-Lane %s" % lane in c
                       for c in parse_step(b)["run"])]
        check("ci-pester.ps1 is run by exactly one step of the %s lane" % lane, len(hits) == 1,
              "steps: %s" % [label(b) for b in hits])
        if not hits:
            continue
        step = hits[0]
        info = parse_step(step)
        cmd = [c for c in info["run"] if "ci-pester.ps1" in c]
        check("the %s step runs the leg the matrix names (-Suite $env:SUITE), never the whole directory" % lane,
              len(cmd) == 1 and re.search(r"-Suite\s+\$env:SUITE\b", cmd[0]) is not None, str(cmd))
        check("the %s step excludes the HostBound tag on CI, loudly (#1096)" % lane,
              any(re.search(r"-ExcludeTagFilter\s+HostBound\b", c) for c in cmd), str(cmd))
        check("the %s step is gated on its own matrix shell and runs under that interpreter" % lane,
              info["if"] == ["matrix.shell == '%s'" % shell]
              and re.search(r"^\s+shell:\s*%s\s*$" % shell, step, re.M) is not None,
              "if: %s" % info["if"])
    check("the job still has its timeout (the #1032 pin's object)",
          re.search(r"^\s+timeout-minutes:\s*\d+", pester_job, re.M) is not None)

    # ---- 2. the guard also runs where the Windows job never starts ----
    tblocks = steps_of(test, "typecheck")
    guard = steps_running(tblocks, "ci-windows-only.ps1")
    check("test.yml carries the manifest guard on a packages-only PR", len(guard) == 1,
          "typecheck steps: %s" % [label(b) for b in tblocks])
    if guard:
        g = parse_step(guard[0])
        check("the ubuntu half is the GUARD alone, never the run (-CheckOnly on the command line)",
              any(re.search(r"ci-windows-only\.ps1\s+(-\w+\s+)*-CheckOnly\b", c) for c in g["run"]),
              str(g["run"]))
        check("the ubuntu half is not gated away by an if:", g["if"] == [], str(g["if"]))
        check("test.yml is not path-filtered on pull_request (the guard must see every PR)",
              not re.search(r"^  pull_request:\s*\n\s+paths:", test, re.M))
    check("the Pester trigger is NOT widened to packages/** (runner minutes for every leg)",
          not re.search(r"^\s+- '?packages/", pester, re.M),
          "the guard in test.yml is what covers a packages-only PR instead")

    # ---- the trigger must still fire when the Windows-only instrument changes.
    # #1937 took `!scripts/**/*.py` back out of `scripts/**`: a Python-only PR
    # does not start these legs. The instrument's two .ps1 are covered by
    # `scripts/**`; its two Python pin files stay behind the exclusion on
    # purpose - test.yml's scripts-tests job walks scripts/tests/test_*.py on
    # every pull request. The matcher is a last-match-wins walk, as GitHub's.
    def path_patterns(text, event):
        # A list item is an indented `- ` line; a comment line INSIDE the list
        # must not end it, or the pins below would read a truncated trigger.
        m = re.search(
            r"^  %s:\n(?:(?!^  \w)[^\n]*\n)*?^\s+paths:\n((?:(?:\s+-[^\n]*|\s+#[^\n]*)\n)+)"
            % event, text, re.M)
        assert m, "no paths: block found under %s: - the extractor is blind" % event
        # the raw entries, quotes stripped, in FILE ORDER (the last match wins)
        return [p.strip().strip("'\"") for p in
                re.findall(r"^\s+-\s+([^\n]+)$", m.group(1), re.M)]

    def fnmatch(pat, path):
        # GitHub path filters: a '*' crosses '/' in these patterns, so fnmatch's
        # own translation is the right approximation for a last-match-wins test.
        import fnmatch as _fn
        return _fn.fnmatchcase(path, pat)

    def matches(flat, path):
        verdict = False
        for p in flat:
            if p.startswith("!"):
                if fnmatch(p[1:], path):
                    verdict = False
            elif fnmatch(p, path):
                verdict = True
        return verdict

    # The matcher itself before any verdict on the real workflow: an instrument
    # that always answers True would pass every pin below.
    demo = ["scripts/**", "!scripts/**/*.py", "scripts/tests/ci-windows-only.ps1"]
    assert matches(demo, "scripts/tests/x.Tests.ps1") is True
    assert matches(demo, "scripts/foo/other.py") is False
    assert matches(demo, "scripts/tests/ci-windows-only.ps1") is True
    assert matches(demo, "package.json") is False

    for event in ("pull_request", "push"):
        flat = path_patterns(pester, event)
        check("%s trigger: the paths block is read with scripts/** in it" % event,
              "scripts/**" in flat, str(flat))
        assert "!scripts/**/*.py" in flat, (
            "#1937's exclusion is gone from the %s trigger - these pins need a rewrite" % event)
        # The cases that matter, decided by the file ORDER (last match wins):
        cases = (
            ("scripts/tests/ci-windows-only.ps1", True,
             "the runner starts the workflow (it decides what the job executes)"),
            ("scripts/tests/windows-only-tests.ps1", True,
             "the manifest starts the workflow"),
            ("scripts/tests/windows-only-manifest.Tests.ps1", True,
             "the Pester gate of the readers starts the legs (a .ps1, covered by scripts/**)"),
            ("scripts/tests/test_windows_only_manifest.py", False,
             "the Python pins stay behind the .py exclusion: test.yml runs them on every PR"),
            ("scripts/tests/test_windows_only_ci_wiring.py", False,
             "same: a Python-only PR does not pay for the Pester legs"),
            ("scripts/tests/some_other_probe.py", False,
             "#1937 stays intact: an unrelated Python file does not pay for the legs"),
            ("packages/cli/src/cwd-env-control.test.ts", False,
             "the bun group stays out of this trigger: test.yml carries the guard there"),
        )
        for path, wanted, why in cases:
            check("%s trigger: %s -> %s (%s)" % (event, path, wanted, why),
                  matches(flat, path) is wanted, str(flat))
    check("the trigger stays narrow: no broad scripts/tests/** addition (runner minutes)",
          not re.search(r"^\s+- '?scripts/tests/\*\*", pester, re.M),
          "only the files whose change changes the Windows-only run are added back")

    # ---- 3. the Pester gate of the readers sits in exactly one rest leg ----
    # A leg is a file list of ci-suites.ps1. The gate must run exactly once,
    # and not in a drain leg: the drain leg is a one-file leg (#2089, the port
    # of #1689 on main).
    check("the Pester gate of the readers is a file of the suite the legs walk", os.path.isfile(GATE), GATE)
    placed = [name for name, body in legs if "'windows-only-manifest.Tests.ps1'" in body]
    check("the Pester gate of the readers is placed in exactly one leg", len(placed) == 1, str(placed))
    if placed:
        check("that leg is a rest leg (a drain leg is a one-file leg)", placed[0].startswith("rest-"), placed[0])

    # ---- 4. the two shebang files stay LF on every checkout ----
    # Measured on the windows-latest runner (PR #2048, 2026-12-27): with the
    # runner's core.autocrlf=true, launch-env.test.ts read line 1 of these two
    # files as "#!/usr/bin/env -S bun --no-env-file\r" and 2 of its 16 tests
    # failed. That group runs on THAT runner; without the eol=lf attribute the
    # checkout is CRLF and the shebang read is red again.
    attrs = read(os.path.join(_ROOT, ".gitattributes"))
    for shebang in ("packages/cli/src/index.ts", "packages/cli/bin/claudish.cjs"):
        check(".gitattributes pins %s to LF (eol=lf)" % shebang,
              re.search(r"^%s\s+text\s+eol=lf\s*$" % re.escape(shebang), attrs, re.M) is not None,
              "the windows-only bun leg reads its shebang line byte-exact")

    print()
    if FAILS:
        print("FAILED: %d -> %s" % (len(FAILS), FAILS))
        return 1
    print("all pins green")
    return 0


if __name__ == "__main__":
    import sys
    sys.exit(main())
