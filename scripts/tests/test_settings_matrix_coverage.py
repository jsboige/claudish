#!/usr/bin/env python3
r"""Tests for how settings-matrix.py finds (and fails to find) a snapshot.

`latest_snapshot()` is the only thing standing between the fleet's settings
posture and a wrong answer. Everything the coordinator reads per machine -- the
harmonized values, the credential shapes, the canon flags -- is downstream of
"which file did you open". Two failures are silent by construction:

  - a machine resolved to a STALE package when a fresher one exists (the reader
    then reports yesterday's settings as if they were today's);
  - a machine reported NOT COVERED when a snapshot is right there (it drops off
    the fleet reading entirely -- this is the class that put myia-po-2024 on the
    NOT COVERED list for a week, 01/11).

Neither throws. Neither prints anything unusual. Both are pinned here.

The lookup picks the FRESHEST readable snapshot by `collectedAt`, whatever the
source (#1136 volet 2): the standalone file, the `latest.json` pointer and the
versioned packages are all candidates. Source order only breaks ties. The fixed
order this reader used to share with RSM's findLatestClaudeSettingsSnapshot is
what let a 14/11 standalone eclipse a 23/11 publish (measured on ai-01's tree)
-- the pins below hold both directions: a fresher package beats an older
standalone AND a fresher standalone keeps beating an older package.

Run standalone:  python scripts/tests/test_settings_matrix_coverage.py
"""

import importlib.util
import json
import os
import subprocess
import sys
import tempfile

_HERE = os.path.dirname(os.path.abspath(__file__))
_TARGET = os.path.join(os.path.dirname(_HERE), "settings-matrix.py")

_spec = importlib.util.spec_from_file_location("smx_cov", _TARGET)
smx = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(smx)

# #1186: the child's bytes are pinned to UTF-8 whatever the seat's own encoding
# is, and the readers below always ask for UTF-8 -- the two layers are ONE contract.
_CHILD_ENV = dict(os.environ, PYTHONIOENCODING="utf-8")

MACHINE = "myia-po-2024"


# --------------------------------------------------------------------------
# Fixtures -- a shared tree shaped like the real one
# --------------------------------------------------------------------------

def _snapshot(collected_at, state="ok", harmonization=None):
    return {
        "format": 1,
        "machineId": MACHINE,
        "collectedAt": collected_at,
        "state": state,
        "harmonization": harmonization if harmonization is not None else {},
        "maskedEnvKeys": {},
        "otherTopLevelKeys": [],
    }


def _write(path, snap):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8") as f:
        json.dump(snap, f)


def _versioned(root, name, snap):
    d = os.path.join(root, "configs", MACHINE, name, "claude-settings")
    _write(os.path.join(d, "claude-settings.json"), snap)
    return os.path.dirname(d)


def _standalone(root, snap):
    _write(os.path.join(root, "configs", MACHINE, "claude-settings", "claude-settings.json"), snap)


def _pointer(root, target):
    cdir = os.path.join(root, "configs", MACHINE)
    os.makedirs(cdir, exist_ok=True)
    with open(os.path.join(cdir, "latest.json"), "w", encoding="utf-8") as f:
        json.dump({"version": "x", "timestamp": "x", "path": target}, f)


def _raw(root, rel, text):
    path = os.path.join(root, "configs", MACHINE, rel)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8") as f:
        f.write(text)


# --------------------------------------------------------------------------
# NOT COVERED -- the silent drop-off
# --------------------------------------------------------------------------

def test_absent_machine_dir_is_not_covered():
    """No directory at all resolves to None -- the NOT COVERED branch, not a crash."""
    with tempfile.TemporaryDirectory() as root:
        os.makedirs(os.path.join(root, "configs"))
        assert smx.latest_snapshot(root, MACHINE) == (None, None)


def test_empty_machine_dir_is_not_covered():
    """A directory holding no snapshot (the live po-2024 shape before 31/10)."""
    with tempfile.TemporaryDirectory() as root:
        os.makedirs(os.path.join(root, "configs", MACHINE))
        assert smx.latest_snapshot(root, MACHINE) == (None, None)


def test_not_covered_is_printed_as_absence_not_silence():
    """The reading must SAY it is uncovered: silence would read as compliance."""
    with tempfile.TemporaryDirectory() as root:
        os.makedirs(os.path.join(root, "configs", MACHINE))
        proc = subprocess.run(
            [sys.executable, _TARGET, "--shared", root, MACHINE],
            capture_output=True, text=True, encoding="utf-8", errors="replace",
            env=_CHILD_ENV,
        )
    assert proc.returncode == 0, (proc.returncode, (proc.stderr or "")[-400:])
    assert "NOT COVERED: no claude-settings snapshot published" in (proc.stdout or ""), (proc.stdout or "")[-800:]
    assert "%s: NOT COVERED" % MACHINE in (proc.stdout or ""), (proc.stdout or "")[-800:]


def _run_whole_fleet(root, *machines):
    proc = subprocess.run(
        [sys.executable, _TARGET, "--shared", root, *machines],
        capture_output=True, text=True, encoding="utf-8", errors="replace",
        env=_CHILD_ENV,
    )
    assert proc.returncode == 0, (proc.returncode, (proc.stderr or "")[-400:])
    return proc.stdout or ""


def _publish(root, machine):
    folder = os.path.join(root, "configs", machine, "claude-settings")
    os.makedirs(folder)
    with open(os.path.join(folder, "claude-settings.json"), "w", encoding="utf-8") as f:
        json.dump(_snapshot("2026-12-23T00:00:00.000Z"), f)


def test_a_publishing_machine_missing_from_the_list_is_flagged():
    """myia-po-2026 published 280000 on 21/12 and 22/12 and no run read it (23/12)."""
    with tempfile.TemporaryDirectory() as root:
        _publish(root, "myia-po-2099")
        _publish(root, MACHINE)
        os.makedirs(os.path.join(root, "configs", "myia-po-2098"))
        out = _run_whole_fleet(root)
        assert "myia-po-2099: publishes a settings snapshot but is missing" in out, out[-800:]
        assert "%s: publishes" % MACHINE not in out, out[-800:]
        assert "myia-po-2098" not in out, out[-800:]
        assert "myia-po-2099" not in _run_whole_fleet(root, MACHINE), "a one-machine run stays quiet"


def test_the_two_machine_lists_agree():
    """verify-machine-header.py keeps its own roster: a machine absent from either is a blind spot."""
    spec = importlib.util.spec_from_file_location(
        "vmh_roster", os.path.join(os.path.dirname(_TARGET), "verify-machine-header.py"))
    vmh = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(vmh)
    assert sorted(smx.DEFAULT_MACHINES) == sorted(vmh.ROSTER), (smx.DEFAULT_MACHINES, vmh.ROSTER)


# --------------------------------------------------------------------------
# The documented lookup order
# --------------------------------------------------------------------------

def test_a_fresher_version_beats_an_older_standalone():
    """Freshness rule: the winner is the greatest `collectedAt`, whatever the source.

    This used to be the opposite (standalone consulted first, period), and that
    is exactly the fossil class measured on 22-23/11: a 14/11 standalone hid a
    23/11 publish from ai-01's reader. A reader that prefers a SOURCE over a
    DATE reports yesterday's settings as today's."""
    with tempfile.TemporaryDirectory() as root:
        _standalone(root, _snapshot("2026-10-20T00:00:00.000Z"))
        _versioned(root, "v1-2026-10-31T00-00-00-000Z", _snapshot("2026-10-31T00:00:00.000Z"))
        snap, source = smx.latest_snapshot(root, MACHINE)
    assert snap is not None
    assert snap["collectedAt"] == "2026-10-31T00:00:00.000Z", snap["collectedAt"]
    assert source == "v1-2026-10-31T00-00-00-000Z", source


def test_a_fresher_standalone_beats_an_older_version():
    """The other direction, so the rule cannot be "always prefer the package"."""
    with tempfile.TemporaryDirectory() as root:
        _standalone(root, _snapshot("2026-10-31T00:00:00.000Z"))
        _versioned(root, "v1-2026-10-20T00-00-00-000Z", _snapshot("2026-10-20T00:00:00.000Z"))
        snap, source = smx.latest_snapshot(root, MACHINE)
    assert snap is not None
    assert snap["collectedAt"] == "2026-10-31T00:00:00.000Z", snap["collectedAt"]
    assert source == "standalone", source


def test_latest_pointer_resolves():
    """The `latest.json` pointer is a candidate like any other: it wins when its
    target is the freshest package, and the source is named as such."""
    with tempfile.TemporaryDirectory() as root:
        pointed = _versioned(root, "v1-2026-10-31T00-00-00-000Z", _snapshot("2026-10-31T00:00:00.000Z"))
        _versioned(root, "v1-2026-10-20T00-00-00-000Z", _snapshot("2026-10-20T00:00:00.000Z"))
        _pointer(root, pointed)
        snap, source = smx.latest_snapshot(root, MACHINE)
    assert snap is not None
    assert snap["collectedAt"] == "2026-10-31T00:00:00.000Z", snap["collectedAt"]
    assert source == "latest.json", source


def test_pointer_is_not_a_priority_over_a_fresher_package():
    """A stale pointer must not serve an older package while a fresher one sits
    in the same folder -- the pointer names the winner at publish time, and a
    publish that did not move it leaves it behind, not authoritative."""
    with tempfile.TemporaryDirectory() as root:
        pointed = _versioned(root, "v1-2026-10-20T00-00-00-000Z", _snapshot("2026-10-20T00:00:00.000Z"))
        _versioned(root, "v1-2026-10-31T00-00-00-000Z", _snapshot("2026-10-31T00:00:00.000Z"))
        _pointer(root, pointed)
        snap, source = smx.latest_snapshot(root, MACHINE)
    assert snap is not None
    assert snap["collectedAt"] == "2026-10-31T00:00:00.000Z", snap["collectedAt"]
    assert source == "v1-2026-10-31T00-00-00-000Z", source


def test_dead_pointer_falls_through_to_the_versioned_scan():
    """A pointer at a directory that no longer exists must not report NOT COVERED
    while a readable package is right there."""
    with tempfile.TemporaryDirectory() as root:
        _versioned(root, "v1-2026-10-31T00-00-00-000Z", _snapshot("2026-10-31T00:00:00.000Z"))
        _pointer(root, os.path.join(root, "configs", MACHINE, "v1-gone-2026-01-01T00-00-00-000Z"))
        snap, _source = smx.latest_snapshot(root, MACHINE)
    assert snap is not None
    assert snap["collectedAt"] == "2026-10-31T00:00:00.000Z", snap["collectedAt"]


def test_versioned_fallback_picks_by_collected_at_not_by_directory_name():
    """Order rule 3: the winner is the greatest `collectedAt`, never the name.

    The two orders are deliberately opposed here: the alphabetically LATER
    directory carries the EARLIER collection. A name-sorted fallback would serve
    yesterday's settings and say nothing."""
    with tempfile.TemporaryDirectory() as root:
        _versioned(root, "v9-2026-10-20T00-00-00-000Z", _snapshot("2026-10-20T00:00:00.000Z"))
        _versioned(root, "v1-2026-10-31T00-00-00-000Z", _snapshot("2026-10-31T00:00:00.000Z"))
        snap, source = smx.latest_snapshot(root, MACHINE)
    assert snap is not None
    assert snap["collectedAt"] == "2026-10-31T00:00:00.000Z", snap["collectedAt"]
    assert source == "v1-2026-10-31T00-00-00-000Z", source


def test_an_undated_source_never_outranks_a_dated_one():
    """A standalone with no readable `collectedAt` is "no age signal": it must
    not win over a dated package just by being first in the tie order. The
    old rule would have served it unconditionally."""
    with tempfile.TemporaryDirectory() as root:
        _standalone(root, _snapshot(""))
        _versioned(root, "v1-2026-10-31T00-00-00-000Z", _snapshot("2026-10-31T00:00:00.000Z"))
        snap, source = smx.latest_snapshot(root, MACHINE)
    assert snap is not None
    assert snap["collectedAt"] == "2026-10-31T00:00:00.000Z", snap["collectedAt"]
    assert source == "v1-2026-10-31T00-00-00-000Z", source


def test_a_dated_incumbent_is_not_displaced_by_an_undated_challenger():
    """The REVERSE direction of the rule above, and the shape the M2 mutant kept
    alive (#1136, 27/11): guard the challenger's date with a HIGH sentinel
    instead of the empty string and an undated challenger beats ANY dated
    incumbent -- while the pin above stays green, because there the undated
    candidate is met FIRST and the dated one wins on the way in.

    Ordering is the whole pin: `snapshot_candidates` yields the standalone
    before the versioned packages, so the dated standalone is the incumbent.
    That premise is asserted, not assumed -- with the order reversed this test
    would pass under the mutant too and prove nothing."""
    with tempfile.TemporaryDirectory() as root:
        _standalone(root, _snapshot("2026-10-31T00:00:00.000Z"))
        _versioned(root, "v1-undated", _snapshot(""))
        sources = [source for source, _snap in smx.snapshot_candidates(root, MACHINE)]
        assert sources.index("standalone") < sources.index("v1-undated"), sources
        snap, source = smx.latest_snapshot(root, MACHINE)
    assert snap is not None
    assert snap["collectedAt"] == "2026-10-31T00:00:00.000Z", snap
    assert source == "standalone", source


def test_an_undated_package_does_not_displace_a_dated_pointer():
    """Second source pair for the same property: the `latest.json` candidate is
    built before the versioned scan, so a dated target it points at is the
    incumbent when an undated package is met later. A reader that lets the
    undated package win would serve settings with no age signal at all."""
    with tempfile.TemporaryDirectory() as root:
        pointed = _versioned(root, "v1-dated", _snapshot("2026-10-31T00:00:00.000Z"))
        _versioned(root, "v2-undated", _snapshot(""))
        _pointer(root, pointed)
        sources = [source for source, _snap in smx.snapshot_candidates(root, MACHINE)]
        assert sources.index("latest.json") < sources.index("v2-undated"), sources
        snap, source = smx.latest_snapshot(root, MACHINE)
    assert snap is not None
    assert snap["collectedAt"] == "2026-10-31T00:00:00.000Z", snap
    assert source == "latest.json", source


# --------------------------------------------------------------------------
# What does NOT count as a snapshot
# --------------------------------------------------------------------------

def test_foreign_or_broken_payload_is_skipped():
    """`format != 1`, a missing `harmonization`, invalid JSON and a non-object
    payload are all "no snapshot" -- never a half-read one."""
    cases = {
        "wrong-format": json.dumps(_snapshot("2026-10-31T00:00:00.000Z") | {"format": 2}),
        "no-harmonization": json.dumps({k: v for k, v in _snapshot("2026-10-31T00:00:00.000Z").items()
                                        if k != "harmonization"}),
        "invalid-json": "{not json",
        "array-payload": "[]",
    }
    for label, text in cases.items():
        with tempfile.TemporaryDirectory() as root:
            _raw(root, os.path.join("claude-settings", "claude-settings.json"), text)
            assert smx.latest_snapshot(root, MACHINE) == (None, None), label


def test_a_broken_standalone_falls_through_to_a_good_versioned_package():
    """The skip is a fall-through, not a dead end: an unreadable standalone must
    not hide the versioned package behind it."""
    with tempfile.TemporaryDirectory() as root:
        _raw(root, os.path.join("claude-settings", "claude-settings.json"), "{truncated")
        _versioned(root, "v1-2026-10-31T00-00-00-000Z", _snapshot("2026-10-31T00:00:00.000Z"))
        snap, _source = smx.latest_snapshot(root, MACHINE)
    assert snap is not None
    assert snap["collectedAt"] == "2026-10-31T00:00:00.000Z", snap["collectedAt"]


def test_non_versioned_sibling_directories_are_not_scanned():
    """The fallback only walks entries starting with `v` -- `archived-*`, `latest`
    and friends are not candidates (they hold no publish of their own)."""
    with tempfile.TemporaryDirectory() as root:
        _versioned(root, "archived-vv1.0.1-old", _snapshot("2026-10-31T00:00:00.000Z"))
        assert smx.latest_snapshot(root, MACHINE) == (None, None)


# --------------------------------------------------------------------------
# Freshness -- the other half of the reading
# --------------------------------------------------------------------------

def test_fresh_snapshot_is_not_flagged_stale():
    """Inside the window: no staleness flag (the reading is usable as today's).

    Dated relative to NOW: a literal date here was a time bomb (31/10 23:50Z went
    red past 02/11 23:50Z, the 48 h window, measured 05/11)."""
    fresh = (smx.dt.datetime.now(smx.dt.timezone.utc) - smx.dt.timedelta(hours=1)).strftime(
        "%Y-%m-%dT%H:%M:%S.000Z"
    )
    with tempfile.TemporaryDirectory() as root:
        _versioned(root, "v1-fresh", _snapshot(fresh))
        proc = subprocess.run(
            [sys.executable, _TARGET, "--shared", root, "--stale-hours", "48", MACHINE],
            capture_output=True, text=True, encoding="utf-8", errors="replace",
            env=_CHILD_ENV,
        )
    assert proc.returncode == 0, (proc.returncode, (proc.stderr or "")[-400:])
    assert "snapshot stale" not in (proc.stdout or ""), (proc.stdout or "")[-800:]


def test_old_snapshot_is_flagged_stale():
    """Outside the window: flagged, and named by its collectedAt so the reader
    knows HOW old -- a bare "stale" would not say whether it is one hour or one week."""
    with tempfile.TemporaryDirectory() as root:
        _versioned(root, "v1-old", _snapshot("2020-01-01T00:00:00.000Z"))
        proc = subprocess.run(
            [sys.executable, _TARGET, "--shared", root, "--stale-hours", "1", MACHINE],
            capture_output=True, text=True, encoding="utf-8", errors="replace",
            env=_CHILD_ENV,
        )
    assert proc.returncode == 0, (proc.returncode, (proc.stderr or "")[-400:])
    assert "snapshot stale (2020-01-01T00:00:00.000Z)" in (proc.stdout or ""), (proc.stdout or "")[-800:]


def test_missing_collected_at_reads_as_stale_not_as_fresh():
    """An unparseable or absent collectedAt is "no age signal" -- the reader must
    not assume fresh. (Same rule as a null count in the drain: absence of a signal
    is not a signal.)"""
    with tempfile.TemporaryDirectory() as root:
        snap = _snapshot("")
        _versioned(root, "v1-undated", snap)
        assert smx.age_hours(snap.get("collectedAt"), smx.dt.datetime.now(smx.dt.timezone.utc)) is None
        proc = subprocess.run(
            [sys.executable, _TARGET, "--shared", root, MACHINE],
            capture_output=True, text=True, encoding="utf-8", errors="replace",
            env=_CHILD_ENV,
        )
    assert proc.returncode == 0, (proc.returncode, (proc.stderr or "")[-400:])
    assert "snapshot stale" in (proc.stdout or ""), (proc.stdout or "")[-800:]


# --------------------------------------------------------------------------
# The reading survives a non-ASCII value (#1186)
# --------------------------------------------------------------------------

def test_a_non_ascii_harmonized_value_reaches_the_reader_verbatim():
    """main() prints harmonization values with `ensure_ascii=False`; the child
    pin and the reader net are what let a non-ASCII value cross the pipe
    (#1186). Measured on po-2027: with either layer removed the value comes
    back mojibake, or the strict decoder hands back `stdout=None` (#1175)."""
    value = "claude-fable-Á"  # Á: UTF-8 C3 81, and 0x81 is undefined in cp1252
    with tempfile.TemporaryDirectory() as root:
        _versioned(root, "v1-enc", _snapshot(
            "2026-10-31T00:00:00.000Z",
            harmonization={"env.FIXTURE_ENCODING_CARRIER": value},
        ))
        proc = subprocess.run(
            [sys.executable, _TARGET, "--shared", root, MACHINE],
            capture_output=True, text=True, encoding="utf-8", errors="replace",
            env=_CHILD_ENV,
        )
    assert proc.returncode == 0, (proc.returncode, (proc.stderr or "")[-400:])
    assert value in (proc.stdout or ""), (proc.stdout or "")[-800:]


# --------------------------------------------------------------------------
# The output names WHICH snapshot was read -- the date and the source
# --------------------------------------------------------------------------

def test_output_names_the_date_and_the_source_it_read():
    """AC of #1136 volet 2: the read date appears in the output, next to the
    source, so a reader can see that the freshest candidate won and from where.
    Two snapshots are on disk; the output must show the newer one's date AND its
    version directory, never the older standalone's."""
    with tempfile.TemporaryDirectory() as root:
        _standalone(root, _snapshot("2026-10-20T00:00:00.000Z"))
        _versioned(root, "v1-2026-10-31T00-00-00-000Z", _snapshot("2026-10-31T00:00:00.000Z"))
        proc = subprocess.run(
            [sys.executable, _TARGET, "--shared", root, MACHINE],
            capture_output=True, text=True, encoding="utf-8", errors="replace",
            env=_CHILD_ENV,
        )
    assert proc.returncode == 0, (proc.returncode, proc.stderr[-400:])
    assert "collectedAt=2026-10-31T00:00:00.000Z" in proc.stdout, proc.stdout[-800:]
    assert "source=v1-2026-10-31T00-00-00-000Z" in proc.stdout, proc.stdout[-800:]
    assert "collectedAt=2026-10-20T00:00:00.000Z" not in proc.stdout, proc.stdout[-800:]


if __name__ == "__main__":
    _passed = failures = 0
    for name, fn in sorted(globals().items()):
        if name.startswith("test_") and callable(fn):
            try:
                fn()
                _passed += 1
                print("PASS %s" % name)
            except AssertionError as e:
                failures += 1
                print("FAIL %s: %s" % (name, e))
            except Exception as e:
                failures += 1
                print("ERROR %s: %r" % (name, e))
    print("--- %d passed, %d failed" % (_passed, failures))
    sys.exit(1 if failures else 0)
