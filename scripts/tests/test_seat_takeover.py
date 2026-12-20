#!/usr/bin/env python3
"""Pins for scripts/seat-takeover.py (user mandate 20/12).

The user, 20/12: « Si je parle à quelqu'un il devient le siège quelque soit
le contexte. » The organ names the seat of ONE lane as the session holding
the most recent message the user typed, and tells every other session that
still holds a firing cron to cede. The properties worth pinning, each with a
named mutant applied to a COPY of the reader:

  * THE SEAT IS THE LAST HUMAN MESSAGE, NOT THE LAST WRITE (M1). A frozen
    session whose process lives keeps writing at every cron fire; the rule
    the fleet followed before made the fresh session wait behind it. Mutant
    M1 picks the seat by last write; the takeover pin turns red.
  * A CRON FIRE IS NOT THE USER (M2). A fire is a `user` record with
    `isMeta: true`. Mutant M2 counts it as a human message; the meta pin
    and the takeover pin turn red.
  * A CRON PROMPT ABSORBED MID-TURN IS NOT THE USER (M3). A message typed
    during a turn only exists as a queue `remove`/`absorbed_mid_turn` line;
    the same line shape carries a cron prompt. Mutant M3 stops filtering the
    prompts; the absorbed pin turns red.
  * A SILENT CARRIER DOES NOT HAVE TO CEDE (M4). A cron whose session wrote
    nothing since the tick it owed (`lane-cron-roster.py`, #1509) is not
    firing: the session is OTHER, exit 0. Mutant M4 makes every armed cron
    a reason to cede; the silent-carrier pin turns red.
  * SECRET SHAPES ARE MASKED (M5). The organ prints assistant texts of the
    lane's own sessions; obvious secret shapes are masked first. Mutant M5
    disables the mask; the doing pin turns red.

Every fixture is synthetic, written under the directory each pin is given
(pytest's `tmp_path`, a fresh temporary directory standalone). No transcript
content of a real seat enters this file. Every run is read at AS_OF on the
UTC clock (`--as-of`, `--tz Z`) and without the caller's session id, so a pin
does not depend on today or on the session that runs it.

Run standalone (no pytest needed):
    python -I scripts/tests/test_seat_takeover.py
Or under pytest:
    python -m pytest scripts/tests/test_seat_takeover.py -q
"""

import importlib.util
import json
import os
import pathlib
import shutil
import subprocess
import sys
import tempfile
from datetime import datetime, timedelta, timezone

_HERE = os.path.dirname(os.path.abspath(__file__))
_SCRIPT = pathlib.Path(os.path.join(_HERE, "..", "seat-takeover.py"))
_ROSTER = pathlib.Path(os.path.join(_HERE, "..", "lane-cron-roster.py"))

# What `_run` executes. A mutant replay repoints it at a mutated COPY and
# restores it; the original file is never written.
_TARGET = _SCRIPT

AS_OF = "2026-12-20T12:00:00Z"
OLD = "aaaaaaaa-1111-4111-8111-111111111111"     # the session that crashed
NEW = "bbbbbbbb-2222-4222-8222-222222222222"     # the session the user resumed
OLD8, NEW8 = OLD[:8], NEW[:8]
PROMPT = "LANE CYCLE PROMPT alpha: read the skill and run the cycle"
SECRET = "sk-ABCDEFGHIJKLMNOPQRST0123"
LONG_TOKEN = "Zq9" * 15


# --------------------------------------------------------------------------
# Synthetic transcript records, in the shapes measured on 20/12.
# --------------------------------------------------------------------------

def _at(hhmm):
    return "2026-12-20T%s:00Z" % hhmm


def _user(ts, content, **extra):
    record = {"type": "user", "timestamp": ts,
              "message": {"role": "user", "content": content}}
    record.update(extra)
    return json.dumps(record)


def _human(ts, text):
    return _user(ts, text, origin={"kind": "human"})


def _meta(ts, text):
    return _user(ts, text, isMeta=True)


def _absorbed(ts, text):
    return json.dumps({"type": "queue-operation", "operation": "remove",
                       "reason": "absorbed_mid_turn", "timestamp": ts,
                       "content": text})


def _enqueue(ts, text):
    return json.dumps({"type": "queue-operation", "operation": "enqueue",
                       "timestamp": ts, "content": text})


def _say(ts, text, message_id="msg-say"):
    return json.dumps({"type": "assistant", "timestamp": ts,
                       "message": {"id": message_id, "role": "assistant",
                                   "content": [{"type": "text",
                                                "text": text}]}})


def _use(ts, call_id, name, inputs):
    return json.dumps({"type": "assistant", "timestamp": ts,
                       "message": {"id": "msg-" + call_id,
                                   "role": "assistant",
                                   "content": [{"type": "tool_use",
                                                "id": call_id, "name": name,
                                                "input": inputs}]}})


def _result(ts, call_id, text, structured=None):
    record = {"type": "user", "timestamp": ts,
              "message": {"role": "user",
                          "content": [{"type": "tool_result",
                                       "tool_use_id": call_id,
                                       "content": text}]}}
    if structured is not None:
        record["toolUseResult"] = structured
    return json.dumps(record)


def _arm(ts, call_id, cron_id, expression, prompt=PROMPT):
    return [_use(ts, call_id, "CronCreate",
                 {"cron": expression, "prompt": prompt, "recurring": True}),
            _result(ts, call_id,
                    "Scheduled recurring job %s (%s). Session-only."
                    % (cron_id, expression),
                    {"id": cron_id, "recurring": True})]


def _fire(ts, prompt=PROMPT):
    """A cron fire: the queue deposit, then the isMeta prompt line."""
    return [_enqueue(ts, prompt), _meta(ts, prompt)]


def _write(path, lines):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(("\n".join(lines) + "\n").encode("utf-8"))


def _lane(root, sessions, name="proj"):
    project = root / name
    for sid, lines in sessions.items():
        _write(project / ("%s.jsonl" % sid), lines)
    return project


def _env():
    env = dict(os.environ)
    env.pop("CLAUDE_CODE_SESSION_ID", None)
    return env


def _run(args, as_of=AS_OF):
    extra = (["--as-of", as_of] if as_of else []) + ["--tz", "Z"]
    return subprocess.run(
        [sys.executable, "-I", str(_TARGET)] + extra + [str(a) for a in args],
        capture_output=True, encoding="utf-8", errors="replace", env=_env())


def _json(args, codes=(0, 1, 3)):
    done = _run(list(args) + ["--json"])
    assert done.returncode in codes, (done.returncode, done.stderr)
    try:
        return done, json.loads(done.stdout)
    except ValueError:
        raise AssertionError("stdout is not JSON: %r" % done.stdout[:300])


def _row(data, sid):
    for row in data["sessions"]:
        if row["session"] == sid:
            return row
    raise AssertionError("no row for %s in %r"
                         % (sid, [r["session"] for r in data["sessions"]]))


def _module():
    spec = importlib.util.spec_from_file_location("seat_takeover_under_test",
                                                  _TARGET)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


# --------------------------------------------------------------------------
# The founding case: the crashed session keeps its cron and keeps writing;
# the user resumed the lane in a new session.
# --------------------------------------------------------------------------

def _takeover_lane(root):
    old = [_human(_at("07:50"), "MARKER-A-USER old lane order"),
           _say(_at("07:52"), "starting the cycle")]
    old += _arm(_at("08:00"), "c-old", "cronA01", "*/10 * * * *")
    minute = datetime(2026, 12, 20, 8, 10, tzinfo=timezone.utc)
    while minute <= datetime(2026, 12, 20, 11, 50, tzinfo=timezone.utc):
        stamp = minute.strftime("%Y-%m-%dT%H:%M:%SZ")
        if stamp == _at("11:40"):
            old.append(_use(stamp, "t-bash", "Bash", {"command": "git status"}))
            old.append(_use(_at("11:41"), "t-read", "Read",
                            {"file_path": "x.md"}))
            old.append(_use(_at("11:45"), "t-dash",
                            "mcp__roo-state-manager__roosync_dashboard",
                            {"action": "append", "type": "workspace",
                             "tags": ["DONE", "INFO"],
                             "messageId": "mid-a-done",
                             "content": "MARKER-A-DASHBOARD-BODY"}))
            old.append(_say(_at("11:48"),
                            "MARKER-A-SAY token %s and %s here"
                            % (SECRET, LONG_TOKEN)))
        old += _fire(stamp)
        minute += timedelta(minutes=10)
    new = [_human(_at("10:00"),
                  "<command-message>reprise</command-message>\n"
                  "<command-name>/reprise</command-name>")]
    new += _arm(_at("10:01"), "c-new", "cronB01", "7 */5 * * *")
    new += _fire(_at("10:07"))
    new.append(_say(_at("10:10"), "MARKER-B-SAY the seat resumes"))
    return _lane(root, {OLD: old, NEW: new})


def test_takeover_seat_is_the_last_human_message(tmp_path):
    project = _takeover_lane(tmp_path)
    done, data = _json(["--project-dir", project])
    assert done.returncode == 1, (done.returncode, done.stderr)
    assert data["rule"] == "last-human-interaction", data["rule"]
    assert data["seat"] == NEW, data["seat"]
    old, new = _row(data, OLD), _row(data, NEW)
    assert old["role"] == "cede", old["role"]
    assert [c["id"] for c in old["crons"]] == ["cronA01"], old["crons"]
    assert new["role"] == "seat", new["role"]
    assert [c["id"] for c in new["crons"]] == ["cronB01"], new["crons"]
    # The old session wrote LAST: a last-write rule would have kept it.
    assert old["last_write"] > new["last_write"], (old["last_write"],
                                                   new["last_write"])
    assert old["last_cron_fire"] == "2026-12-20T11:50:00Z", old["last_cron_fire"]

    text = _run(["--project-dir", project])
    assert text.returncode == 1, (text.returncode, text.stderr)
    out = text.stdout
    assert "SEAT  %s" % NEW8 in out, out
    assert "CEDE  %s" % OLD8 in out, out
    assert "first post line: [REPRISE] session=%s" % NEW8 in out, out
    assert "post it only once CronList shows this session's own cron armed" in out, out
    assert "CronDelete cronA01" in out, out
    assert "nobody waits for it" in out, out


def test_me_not_the_seat_is_told_to_cede(tmp_path):
    project = _takeover_lane(tmp_path)
    out = _run(["--project-dir", project, "--me", OLD8]).stdout
    assert "THIS SESSION (%s) IS NOT THE SEAT" % OLD8 in out, out
    assert "the user last spoke to %s" % NEW8 in out, out
    assert "(this session)" in out, out
    out = _run(["--project-dir", project, "--me", NEW8]).stdout
    assert "IS NOT THE SEAT" not in out, out


def test_a_cron_fire_is_not_the_user(tmp_path):
    project = _lane(tmp_path, {
        OLD: [_human(_at("08:00"), "old order"),
              _meta(_at("11:00"), "a cron prompt fired")],
        NEW: [_human(_at("10:00"), "new order")],
    })
    done, data = _json(["--project-dir", project])
    assert done.returncode == 0, (done.returncode, done.stderr)
    assert data["seat"] == NEW, data["seat"]


def test_notifications_peers_summaries_sidechains_are_not_the_user(tmp_path):
    project = _lane(tmp_path, {
        OLD: [_human(_at("08:00"), "old order"),
              _user(_at("11:00"), "<task-notification>done</task-notification>",
                    origin={"kind": "task-notification"}),
              _user(_at("11:10"), "plain words from another session",
                    origin={"kind": "peer"}),
              _user(_at("11:20"), "This session is being continued from a "
                                  "previous conversation", isCompactSummary=True),
              _user(_at("11:30"), "a sub-agent brief",
                    origin={"kind": "human"}, isSidechain=True)],
        NEW: [_human(_at("10:00"), "new order")],
    })
    done, data = _json(["--project-dir", project])
    assert done.returncode == 0, (done.returncode, done.stderr)
    assert data["seat"] == NEW, data["seat"]
    assert _row(data, OLD)["human_count"] == 1, _row(data, OLD)


def test_absorbed_mid_turn_message_is_the_user_but_not_a_prompt(tmp_path):
    typed = _lane(tmp_path, {
        OLD: [_human(_at("08:00"), "old order"),
              _absorbed(_at("11:00"), "also check the relay please")],
        NEW: [_human(_at("10:00"), "new order")],
    }, name="typed")
    done, data = _json(["--project-dir", typed])
    assert data["seat"] == OLD, ("a message typed mid-turn is the user",
                                 data["seat"])

    notice = _lane(tmp_path, {
        OLD: [_human(_at("08:00"), "old order"),
              _absorbed(_at("11:00"),
                        "<task-notification>finished</task-notification>")],
        NEW: [_human(_at("10:00"), "new order")],
    }, name="notice")
    done, data = _json(["--project-dir", notice])
    assert data["seat"] == NEW, ("an absorbed notification is not the user",
                                 data["seat"])

    prompt = _lane(tmp_path, {
        OLD: [_human(_at("08:00"), "old order")]
        + _arm(_at("08:01"), "c-p", "cronP01", "7 */5 * * *")
        + [_absorbed(_at("11:00"), PROMPT)],
        NEW: [_human(_at("10:00"), "new order")],
    }, name="prompt")
    done, data = _json(["--project-dir", prompt])
    assert data["seat"] == NEW, ("an absorbed cron prompt is not the user",
                                 data["seat"])


def test_legacy_record_without_origin(tmp_path):
    plain = _lane(tmp_path, {
        OLD: [_human(_at("08:00"), "old order"),
              _user(_at("11:00"), "plain text from an older build")],
        NEW: [_human(_at("10:00"), "new order")],
    }, name="plain")
    done, data = _json(["--project-dir", plain])
    assert data["seat"] == OLD, ("a plain legacy line is the user",
                                 data["seat"])

    for name, line in (
            ("tagged", _user(_at("11:00"),
                             "<command-message>x</command-message>")),
            ("meta", _user(_at("11:00"), "plain but meta", isMeta=True)),
            ("result", _result(_at("11:00"), "t-1", "a tool result"))):
        lane = _lane(tmp_path, {
            OLD: [_human(_at("08:00"), "old order"), line],
            NEW: [_human(_at("10:00"), "new order")],
        }, name=name)
        done, data = _json(["--project-dir", lane])
        assert data["seat"] == NEW, (name, data["seat"])


def test_silent_carrier_does_not_have_to_cede(tmp_path):
    old = [_human(_at("07:50"), "old order")]
    old += _arm(_at("08:00"), "c-old", "cronA01", "*/10 * * * *")
    old.append(_say(_at("08:05"), "then the session froze"))
    project = _lane(tmp_path, {
        OLD: old,
        NEW: [_human(_at("10:00"), "new order"),
              _say(_at("10:10"), "working")],
    })
    done, data = _json(["--project-dir", project])
    assert done.returncode == 0, (done.returncode, done.stderr)
    old_row = _row(data, OLD)
    assert old_row["role"] == "other", old_row["role"]
    assert old_row["crons"][0]["silent_since"] == "2026-12-20T08:05:00Z", \
        old_row["crons"]
    out = _run(["--project-dir", project]).stdout
    assert "OTHER %s" % OLD8 in out, out
    assert "session silent since" in out, out


def test_what_the_previous_session_was_doing(tmp_path):
    project = _takeover_lane(tmp_path)
    out = _run(["--project-dir", project]).stdout
    assert "What the other sessions were doing" in out, out
    assert ("last tools: CronCreate, Bash, Read, "
            "mcp__roo-state-manager__roosync_dashboard") \
        in out, out
    assert "tags [DONE, INFO], id mid-a-done" in out, out
    assert "last user message (2026-12-20T07:50:00Z): MARKER-A-USER" in out, out
    assert "MARKER-A-SAY token sk-<masked> and <masked> here" in out, out
    assert SECRET not in out and LONG_TOKEN not in out, out
    # The dashboard body is never printed; the seat's own texts are not
    # "what the previous session was doing".
    assert "MARKER-A-DASHBOARD-BODY" not in out, out
    assert "MARKER-B-SAY" not in out, out

    quiet = _run(["--project-dir", project, "--no-text"]).stdout
    assert "MARKER-A-SAY" not in quiet and "MARKER-A-USER" not in quiet, quiet
    assert "id mid-a-done" in quiet and "last tools:" in quiet, quiet

    done, data = _json(["--project-dir", project, "--no-text"])
    for row in data["sessions"]:
        assert row["assistant"] == [] and row["last_human_text"] is None, row


def test_project_dirs_follow_the_workspace_case_insensitively(tmp_path):
    workspace = tmp_path / "ws" / "My Lane.v2"
    workspace.mkdir(parents=True)
    absolute = os.path.abspath(str(workspace))
    expected = "".join(c if (c.isascii() and c.isalnum()) else "-"
                       for c in absolute)
    projects = tmp_path / "projects"
    folder = projects / expected.swapcase()
    _write(folder / ("%s.jsonl" % NEW), [_human(_at("10:00"), "order")])
    (projects / (expected + "-other")).mkdir()

    found = _module().project_dirs_for(absolute, str(projects))
    assert [os.path.basename(p).lower() for p in found] == [expected.lower()], \
        found
    if os.name == "nt":
        # The documented example, on the drive-letter case Claude Code
        # happened to record.
        (projects / "D--dev-claudish").mkdir()
        found = _module().project_dirs_for(r"d:\dev\claudish", str(projects))
        assert [os.path.basename(p) for p in found] == ["D--dev-claudish"], \
            found

    done = _run(["--workspace", absolute, "--projects-root", projects])
    assert done.returncode == 0, (done.returncode, done.stderr)
    assert "SEAT  %s" % NEW8 in done.stdout, done.stdout


def test_no_user_interaction_is_exit_3_with_a_flagged_fallback(tmp_path):
    project = _lane(tmp_path, {
        OLD: _fire(_at("09:00")),
        NEW: [_say(_at("10:00"), "nobody spoke to me")],
    })
    done = _run(["--project-dir", project])
    assert done.returncode == 3, (done.returncode, done.stderr)
    assert "NO USER INTERACTION" in done.stdout, done.stdout
    assert "LAST  %s" % NEW8 in done.stdout, done.stdout
    assert "[REPRISE]" not in done.stdout, done.stdout
    done, data = _json(["--project-dir", project])
    assert data["rule"] == "fallback-last-write", data["rule"]


def test_input_errors_exit_2(tmp_path):
    missing = _run(["--project-dir", tmp_path / "absent"])
    assert missing.returncode == 2, (missing.returncode, missing.stderr)
    (tmp_path / "projects").mkdir()
    nowhere = _run(["--workspace", tmp_path / "ws",
                    "--projects-root", tmp_path / "projects"])
    assert nowhere.returncode == 2, (nowhere.returncode, nowhere.stderr)
    project = _lane(tmp_path, {NEW: [_human(_at("10:00"), "order")]})
    clock = _run(["--project-dir", project], as_of="not-a-time")
    assert clock.returncode == 2, (clock.returncode, clock.stderr)


def test_the_reader_writes_nothing(tmp_path):
    project = _takeover_lane(tmp_path)
    before = {p.name: p.read_bytes() for p in project.iterdir()}
    _run(["--project-dir", project])
    after = {p.name: p.read_bytes() for p in project.iterdir()}
    assert before == after, sorted(set(before) ^ set(after))


# --------------------------------------------------------------------------
# Mutants: each replaces ONE snippet of a COPY, runs the pins it must break,
# and fails if they all stay green.
# --------------------------------------------------------------------------

MUTANTS = {
    "M1-seat-by-last-write": (
        'seat = max(with_human, key=lambda r: (r["last_human_dt"], r["session"]))',
        'seat = max(with_human, key=lambda r: (r["_last_write_dt"], r["session"]))',
        ("test_takeover_seat_is_the_last_human_message",)),
    "M2-meta-is-human": (
        '                    facts["meta"].append((stamp, text))\n'
        '                    continue',
        '                    facts["meta"].append((stamp, text))\n'
        '                    facts["human"].append((stamp, text))\n'
        '                    continue',
        ("test_a_cron_fire_is_not_the_user",
         "test_takeover_seat_is_the_last_human_message")),
    "M3-absorbed-prompt-is-human": (
        'if text.lstrip().startswith("<") or key in prompts:',
        'if text.lstrip().startswith("<"):',
        ("test_absorbed_mid_turn_message_is_the_user_but_not_a_prompt",)),
    "M4-silent-carrier-cedes": (
        'firing = [c for c in row["crons"] if not c["silent_since"]]',
        'firing = list(row["crons"])',
        ("test_silent_carrier_does_not_have_to_cede",)),
    "M5-no-mask": (
        "def mask(text):\n",
        "def mask(text):\n    return text\n",
        ("test_what_the_previous_session_was_doing",)),
}


def _replay(tmp_path, name):
    global _TARGET
    original, mutated, pins = MUTANTS[name]
    source = _SCRIPT.read_text(encoding="utf-8")
    assert source.count(original) == 1, ("mutant %s: snippet found %d times"
                                         % (name, source.count(original)))
    copy = tmp_path / ("mutant-" + name)
    copy.mkdir()
    shutil.copyfile(str(_ROSTER), str(copy / "lane-cron-roster.py"))
    target = copy / "seat-takeover.py"
    target.write_text(source.replace(original, mutated), encoding="utf-8")
    _TARGET = target
    try:
        for pin in pins:
            work = tmp_path / ("run-%s-%s" % (name, pin))
            work.mkdir()
            try:
                globals()[pin](work)
            except AssertionError:
                continue
            raise AssertionError("mutant %s left %s green" % (name, pin))
    finally:
        _TARGET = _SCRIPT


def test_mutant_m1_seat_by_last_write(tmp_path):
    _replay(tmp_path, "M1-seat-by-last-write")


def test_mutant_m2_meta_is_human(tmp_path):
    _replay(tmp_path, "M2-meta-is-human")


def test_mutant_m3_absorbed_prompt_is_human(tmp_path):
    _replay(tmp_path, "M3-absorbed-prompt-is-human")


def test_mutant_m4_silent_carrier_cedes(tmp_path):
    _replay(tmp_path, "M4-silent-carrier-cedes")


def test_mutant_m5_no_mask(tmp_path):
    _replay(tmp_path, "M5-no-mask")


PINS = (
    test_takeover_seat_is_the_last_human_message,
    test_me_not_the_seat_is_told_to_cede,
    test_a_cron_fire_is_not_the_user,
    test_notifications_peers_summaries_sidechains_are_not_the_user,
    test_absorbed_mid_turn_message_is_the_user_but_not_a_prompt,
    test_legacy_record_without_origin,
    test_silent_carrier_does_not_have_to_cede,
    test_what_the_previous_session_was_doing,
    test_project_dirs_follow_the_workspace_case_insensitively,
    test_no_user_interaction_is_exit_3_with_a_flagged_fallback,
    test_input_errors_exit_2,
    test_the_reader_writes_nothing,
    test_mutant_m1_seat_by_last_write,
    test_mutant_m2_meta_is_human,
    test_mutant_m3_absorbed_prompt_is_human,
    test_mutant_m4_silent_carrier_cedes,
    test_mutant_m5_no_mask,
)


def main():
    failures = []
    for pin in PINS:
        root = pathlib.Path(tempfile.mkdtemp(prefix="seat-takeover-"))
        try:
            pin(root)
        except Exception as exc:  # report every pin, not only the first
            failures.append(pin.__name__)
            print("FAIL %s: %s: %s" % (pin.__name__, type(exc).__name__, exc))
            continue
        finally:
            shutil.rmtree(root, ignore_errors=True)
        print("ok   %s" % pin.__name__)
    print("test_seat_takeover: %d pin(s), %d failed"
          % (len(PINS), len(failures)))
    for name in failures:
        print("   FAILED %s" % name)
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
