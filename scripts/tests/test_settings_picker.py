#!/usr/bin/env python3
"""Tests for settings-picker.py and for the fleet view of its reports.

The fake Claude Code below answers the `initialize` control request the way the
real one does (2.1.358, 30/12), extra "Sonnet 4.6" row included.

Run standalone:  python scripts/tests/test_settings_picker.py
"""
import datetime as dt
import importlib.util
import json
import os
import subprocess
import sys
import tempfile

_HERE = os.path.dirname(os.path.abspath(__file__))
_SCRIPTS = os.path.dirname(_HERE)
_CHILD_ENV = dict(os.environ, PYTHONIOENCODING="utf-8")


def _load(name, filename):
    spec = importlib.util.spec_from_file_location(name, os.path.join(_SCRIPTS, filename))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


picker = _load("settings_picker", "settings-picker.py")
matrix = _load("settings_matrix_picker", "settings-matrix.py")

CANON = [{"value": "default", "displayName": "Default"}] + [
    {"value": o["model"], "displayName": o["label"]} for o in picker.CANON_PICKER["options"]]
STALE = {"value": "claude-sonnet-4-6[1m]", "displayName": "Sonnet 4.6 (1M context)"}


def test_the_canon_list_has_no_problem():
    assert picker.row_problems(CANON) == []


def test_a_row_claude_code_adds_is_named():
    problems = picker.row_problems(CANON + [STALE])
    assert len(problems) == 1 and "Sonnet 4.6" in problems[0], problems


def test_a_missing_role_is_named():
    problems = picker.row_problems([r for r in CANON if r["value"] != "fable"])
    assert problems == ["row 'fable' is missing"], problems


def test_the_builtin_rows_are_replaced_not_completed():
    # Without the flag Claude Code only adds the options to its own list.
    assert picker.CANON_PICKER["replaceBuiltInOptions"] is True


def test_versions_compare_as_numbers():
    root = "C:/x/extensions/anthropic.claude-code-%s-win32-x64/resources/native-binary/claude.exe"
    assert max([root % "2.1.99", root % "2.1.358"], key=picker.version_key) == root % "2.1.358"


def test_apply_keeps_the_rest_and_a_backup():
    with tempfile.TemporaryDirectory() as tmp:
        path = os.path.join(tmp, "settings.json")
        before = {"env": {"SOME_TOKEN": "kept", "CLAUDE_CODE_SUBAGENT_MODEL": "haiku"},
                  "hooks": {"Stop": []}, "outputStyle": "Rôle"}
        with open(path, "w", encoding="utf-8") as f:
            json.dump(before, f)
        backup = picker.apply_canon(path)
        with open(path, "rb") as f:
            raw = f.read()
        after = json.loads(raw.decode("utf-8"))
        assert not raw.startswith(b"\xef\xbb\xbf")
        assert after.pop("modelPicker") == picker.CANON_PICKER
        assert after == before
        with open(backup, encoding="utf-8") as f:
            assert json.load(f) == before
        assert picker.apply_canon(path) is None, "a second run writes nothing"


def test_an_older_sol_and_the_subagent_model_are_brought_to_canon():
    env = picker.canon_settings({"env": {"ANTHROPIC_CUSTOM_MODEL_OPTION": "gpt-6.1-sol",
                                         "CLAUDE_CODE_SUBAGENT_MODEL": "sonnet"}})["env"]
    assert env["ANTHROPIC_CUSTOM_MODEL_OPTION"] == "gpt-6.2-sol"
    assert env["CLAUDE_CODE_SUBAGENT_MODEL"] == "haiku"
    assert picker.env_problems(env) == []


def test_another_custom_model_is_reported_never_replaced():
    env = picker.canon_settings({"env": {"ANTHROPIC_CUSTOM_MODEL_OPTION": "qwen3.8-max"}})["env"]
    assert env["ANTHROPIC_CUSTOM_MODEL_OPTION"] == "qwen3.8-max"
    assert len(picker.env_problems(env)) == 1


def test_a_role_pinned_to_a_version_is_reported_and_left_alone():
    env = picker.canon_settings({"env": {"ANTHROPIC_DEFAULT_SONNET_MODEL": "claude-sonnet-5-5[1m]",
                                         "ANTHROPIC_DEFAULT_OPUS_MODEL": "claude-opus[1m]"}})["env"]
    assert env["ANTHROPIC_DEFAULT_SONNET_MODEL"] == "claude-sonnet-5-5[1m]"
    problems = picker.env_problems(env)
    assert len(problems) == 1 and "names a version" in problems[0], problems


def test_only_listed_env_names_are_read():
    with tempfile.TemporaryDirectory() as tmp:
        path = os.path.join(tmp, "settings.json")
        with open(path, "w", encoding="utf-8") as f:
            json.dump({"env": {"ANTHROPIC_CUSTOM_HEADERS": "x-proxy-key: hidden",
                               "CLAUDE_CODE_SUBAGENT_MODEL": "haiku"}}, f)
        assert picker.read_env(path) == {"CLAUDE_CODE_SUBAGENT_MODEL": "haiku"}


def _fake_claude(tmp, rows):
    body = os.path.join(tmp, "fake.py")
    with open(body, "w", encoding="utf-8") as f:
        f.write("import json,sys\n"
                "sys.stdin.readline()\n"
                "print('not json')\n"
                "print(json.dumps({'type': 'system'}))\n"
                "print(json.dumps({'type': 'control_response', 'response': "
                "{'subtype': 'success', 'response': {'models': %r}}}))\n" % (rows,))
    if os.name == "nt":
        launcher = os.path.join(tmp, "claude.cmd")
        text = '@"%s" "%s"\r\n' % (sys.executable, body)
    else:
        launcher = os.path.join(tmp, "claude")
        text = '#!/bin/sh\nexec "%s" "%s"\n' % (sys.executable, body)
    with open(launcher, "w", encoding="utf-8", newline="") as f:
        f.write(text)
    os.chmod(launcher, 0o755)
    return launcher


def test_the_rows_come_from_claude_code_itself():
    with tempfile.TemporaryDirectory() as tmp:
        assert picker.ask_rows(_fake_claude(tmp, CANON + [STALE])) == CANON + [STALE]


def test_no_answer_is_not_a_clean_list():
    with tempfile.TemporaryDirectory() as tmp:
        assert picker.ask_rows(_fake_claude(tmp, [])) is None


NOW = dt.datetime(2026, 12, 30, 12, 0, tzinfo=dt.timezone.utc)


def _shared(tmp, machine, report):
    folder = os.path.join(tmp, "configs", machine)
    os.makedirs(folder)
    if report is not None:
        env = {"CLAUDE_CODE_SUBAGENT_MODEL": "haiku"}
        path = picker.publish(tmp, machine, "claude-code-2.1.358", report,
                              picker.row_problems(report), env)
        assert os.path.basename(path) == "claude-picker.json"


def test_the_matrix_reads_what_a_seat_published():
    with tempfile.TemporaryDirectory() as tmp:
        _shared(tmp, "seat", CANON + [STALE])
        report = matrix.picker_report(tmp, "seat")
        now = dt.datetime.now(dt.timezone.utc)
        lines, flags = matrix.picker_lines_and_flags(report, "seat", now, 48)
        assert "Sonnet 4.6" in lines[0] and "2.1.358" in lines[0], lines
        assert len(flags) == 1 and "off canon" in flags[0], flags


def test_a_silent_seat_and_an_old_report_are_flagged():
    with tempfile.TemporaryDirectory() as tmp:
        _shared(tmp, "seat", None)
        report = matrix.picker_report(tmp, "seat")
        assert "never measured" in matrix.picker_lines_and_flags(report, "seat", NOW, 48)[1][0]
    old = {"measuredAt": "2026-12-27T12:00:00Z", "rows": CANON, "problems": []}
    assert "stale" in matrix.picker_lines_and_flags(old, "seat", NOW, 48)[1][0]
    fresh = dict(old, measuredAt="2026-12-30T00:00:00Z")
    assert matrix.picker_lines_and_flags(fresh, "seat", NOW, 48)[1] == []


def test_the_matrix_output_carries_the_selector_without_a_snapshot():
    with tempfile.TemporaryDirectory() as tmp:
        _shared(tmp, "seat", CANON + [STALE])
        out = subprocess.run(
            [sys.executable, os.path.join(_SCRIPTS, "settings-matrix.py"), "--shared", tmp, "seat"],
            capture_output=True, text=True, encoding="utf-8", errors="replace",
            env=_CHILD_ENV).stdout
        assert "NOT COVERED" in out and "settings off canon" in out, out


if __name__ == "__main__":
    failed = 0
    for name, fn in sorted(globals().items()):
        if name.startswith("test_") and callable(fn):
            try:
                fn()
                print("ok   %s" % name)
            except AssertionError as exc:
                failed += 1
                print("FAIL %s: %s" % (name, exc))
    print("%d failed" % failed)
    sys.exit(1 if failed else 0)
