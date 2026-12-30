#!/usr/bin/env python3
"""Tests for settings-picker.py and for the fleet view of its reports.

The fake Claude Code below answers the `initialize` control request the way the
real one does (2.1.358, 30/12), extra "Sonnet 4.6" row included.

Run standalone:  python scripts/tests/test_settings_picker.py
"""
import contextlib
import datetime as dt
import importlib.util
import io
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


def _settings(tmp, content='{"env": {"CLAUDE_CODE_SUBAGENT_MODEL": "sonnet"}}'):
    path = os.path.join(tmp, "settings.json")
    with open(path, "w", encoding="utf-8") as f:
        f.write(content)
    return path


def test_apply_on_an_off_canon_seat_names_every_key_it_moves():
    with tempfile.TemporaryDirectory() as tmp:
        path = _settings(tmp)
        picker.apply_canon(path)
        with open(path, encoding="utf-8") as f:
            assert json.load(f) == {"env": {"CLAUDE_CODE_SUBAGENT_MODEL": "haiku"},
                                    "modelPicker": picker.CANON_PICKER}


def test_a_failed_write_leaves_the_settings_whole():
    # A full disk, at the write then at the swap: the seat keeps its settings.
    def full(*_args):
        raise OSError(28, "No space left on device")
    for name in ("fsync", "replace"):
        with tempfile.TemporaryDirectory() as tmp:
            path = _settings(tmp)
            with open(path, "rb") as f:
                before = f.read()
            saved = getattr(os, name)
            setattr(os, name, full)
            try:
                picker.apply_canon(path)
                raise AssertionError("%s: the failure was hidden" % name)
            except picker.NotMeasured as exc:
                assert "No space left" in str(exc), exc
            finally:
                setattr(os, name, saved)
            with open(path, "rb") as f:
                assert f.read() == before, name
            assert not [n for n in os.listdir(tmp) if n.endswith(".new")], os.listdir(tmp)


def _run(tmp, settings, answer, *extra):
    """main() on a seat whose Claude Code prints `answer`; (exit code, output)."""
    out = io.StringIO()
    saved, picker.find_claude = picker.find_claude, lambda: _fake_claude(tmp, answer=answer)
    argv, sys.argv = sys.argv, ["settings-picker.py", "--settings", settings, "--machine", "seat", *extra]
    out.reconfigure = lambda **_kw: None
    try:
        with contextlib.redirect_stdout(out):
            return picker.main(), out.getvalue()
    finally:
        picker.find_claude, sys.argv = saved, argv


GOOD = {"type": "control_response", "response": {"response": {"models": CANON}}}
ON_CANON = '{"env": {"CLAUDE_CODE_SUBAGENT_MODEL": "haiku"}}'


def test_only_a_measured_difference_exits_1():
    with tempfile.TemporaryDirectory() as tmp:
        good = _settings(tmp, ON_CANON)
        assert _run(tmp, good, GOOD)[0] == 0
        stale = {"type": "control_response", "response": {"response": {"models": CANON + [STALE]}}}
        assert _run(tmp, good, stale)[0] == 1
        # An answer of another shape, whatever the shape.
        for answer in ({"type": "control_response"}, {"type": "control_response", "response": ["x"]},
                       {"type": "control_response", "response": {"response": {"models": ["x", 3]}}}, ["x"]):
            code, out = _run(tmp, good, answer)
            assert code == 2 and "NOT MEASURED" in out, (answer, code, out)


def test_an_unreadable_settings_file_is_not_a_missing_value():
    for content in ("{not json", '["x"]', '{"env": ["x"]}'):
        for extra in ((), ("--apply",)):
            with tempfile.TemporaryDirectory() as tmp:
                path = _settings(tmp, content)
                code, out = _run(tmp, path, GOOD, *extra)
                assert code == 2 and "NOT MEASURED" in out and "absent" not in out, (content, extra, code, out)
                with open(path, encoding="utf-8") as f:
                    assert f.read() == content


def test_a_failed_publication_does_not_change_the_verdict():
    with tempfile.TemporaryDirectory() as tmp:
        code, out = _run(tmp, _settings(tmp, ON_CANON), GOOD, "--publish", "--shared", tmp)
        assert code == 0 and "published: no (" in out and "verdict: on canon" in out, (code, out)


def _fake_claude(tmp, rows=None, answer=None):
    if answer is None:
        answer = {"type": "control_response",
                  "response": {"subtype": "success", "response": {"models": rows}}}
    body = os.path.join(tmp, "fake.py")
    with open(body, "w", encoding="utf-8") as f:
        f.write("import json,sys\n"
                "sys.stdin.readline()\n"
                "print('not json')\n"
                "print('[1]')\n"
                "print(json.dumps({'type': 'system'}))\n"
                "print(json.dumps(%r))\n" % (answer,))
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
