#!/usr/bin/env python3
"""Pins for scripts/lane-cron-roster.py (#1480, #1485).

The roster journals a machine's crons from Claude Code transcripts. Some
properties are worth more than its section list, and each has a named mutant,
applied to a COPY of the reader:

  * PRIVACY (A). The reader may run over every transcript of a seat, so a
    cron PROMPT or a user text must never reach stdout, in text mode as in
    JSON. Mutant A dumps every content block; the non-disclosure pin turns red.
  * THE STRUCTURED ID (B). `toolUseResult.id` is the primary source: the text
    prints `Scheduled one-shot task <id>` for a one-shot and a
    `<tool_use_error>` for a failed delete (measured on the 2026-12-05
    corpus: 109 and 9 traces). Mutant B reads only the text; the id pin turns
    red on a fixture whose text and structured id disagree.
  * ARMED, NOT CANCELLED (C). A `Cancelled job <id>` retires the arming;
    delete-then-re-arm is the everyday gesture, not a split brain. Mutant C
    keeps a cancelled job armed; the arm/delete/re-arm pin and the
    resolved-group pin turn red.
  * A FIRED ONE-SHOT RETIRES (D, K; #1485). Due before `--as-of`, a one-shot
    has fired by construction. Mutant D never retires it; mutant K reads the
    day fields as AND where cron says EITHER.
  * THE GROUP WINDOW (E, L, #1485). Same-expression armings older than the
    window before `--as-of` are history, in no group. Mutant E ignores the
    window; mutant L anchors it on the workspace's newest arming again.
  * THE CLOCK OF AN EXPRESSION (M, N, O, #1498). An expression names minutes
    on the clock of the seat that armed it: `--tz` pins fixed clocks, one
    pin reads this host's. Mutant M reads a wall time as UTC; mutant N
    projects the instant on UTC's wall.
  * EXIT 1 IS FOR WHAT TO ACT ON (F, #1485). Sessions without a cron are
    information. Mutant F counts them again.
  * ARMED IS THE WORD (G, #1485). No `live` in the roster: the section is
    named for what it measures. Mutant G writes `live` again.
  * A REPLAYED RESULT COUNTS ONCE (H, #1485). Mutant H applies it again.
  * THE UNPARSABLE NOTE IS A FLOOR (I, #1485). Lines without a cron needle
    are never parsed, so the note cannot be a tally. Mutant I drops the words.
  * A CRASH IS EXIT 2, NOT 1 (J, #1485). Mutant J removes the guard.
  * A SILENT SESSION IS NOT AN ARMED ONE (P, Q, R; #1509, #1529). A
    recurring cron whose carrying session wrote nothing before the tick
    it owed -- its expression's first match after the later of its
    arming and its last write, plus the scheduler's offset -- prints
    `armed (session silent since ...)`, carries `silent_since`, and
    joins no group. Mutant P removes the silence test; mutant Q decides
    it on a measured PERIOD, which retires a live carrier on an
    irregular expression; mutant R anchors on the last write alone,
    which retires a cron armed after a rewound stamp.

Every fixture is synthetic, written under the directory each pin is given
(pytest's `tmp_path`, a fresh temporary directory standalone). No transcript
content of a real seat enters this file; the workspace labels are `lane-a`
and `lane-b`.

Every pinned roster is read at AS_OF, 2026-12-05T12:00:00Z, passed as
`--as-of`. Without it the reader uses the wall clock, and a one-shot armed on
05/12 for 06/12 04:00 would turn `fired` the moment the clock passed it: a
pin that depended on today would go red on its own. One pin reads without it,
on purpose.

Run standalone (no pytest needed):
    python -I scripts/tests/test_lane_cron_roster.py
Or under pytest:
    python -m pytest scripts/tests/test_lane_cron_roster.py -q
"""

import hashlib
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
_SCRIPT = pathlib.Path(os.path.join(_HERE, "..", "lane-cron-roster.py"))

# What `_run` executes. A mutant replay repoints it at a mutated COPY and
# restores it; the original file is never written.
_TARGET = _SCRIPT

# Markers a real transcript could not contain; any of them in an output line is
# a disclosure. Each lives in a place the reader must never print.
MARKER_USER_TEXT = "MARKER-USER-TEXT-9182"
MARKER_USER_BLOCK = "MARKER-USER-BLOCK-1294"
MARKER_CRON_PROMPT = "MARKER-CRON-PROMPT-4471"
MARKER_QUEUE = "MARKER-QUEUE-CONTENT-6650"
MARKER_BASH_ARG = "MARKER-BASH-ARG-2203"
MARKER_BASH_RESULT = "MARKER-BASH-RESULT-7734"
MARKER_LIST_RESULT = "MARKER-LIST-RESULT-5518"
MARKERS = (MARKER_USER_TEXT, MARKER_USER_BLOCK, MARKER_CRON_PROMPT,
           MARKER_QUEUE, MARKER_BASH_ARG, MARKER_BASH_RESULT,
           MARKER_LIST_RESULT)


# --------------------------------------------------------------------------
# Synthetic transcript records: the shapes the reader is allowed to read, and
# the shapes it must never print.
# --------------------------------------------------------------------------

def _assistant(ts, content, message_id="msg-1"):
    return json.dumps({
        "type": "assistant",
        "timestamp": ts,
        "message": {"id": message_id, "role": "assistant",
                    "content": content},
    })


def _use(call_id, name, inputs, ts, message_id="msg-1"):
    return _assistant(
        ts,
        [{"type": "tool_use", "id": call_id, "name": name, "input": inputs}],
        message_id)


def _result(call_id, text, ts, tool_use_result=None, wire=None):
    record = {
        "type": "user",
        "timestamp": ts,
        "message": {"role": "user",
                    "content": [{"type": "tool_result",
                                 "tool_use_id": call_id,
                                 "content": text}]},
    }
    if tool_use_result is not None:
        record["toolUseResult"] = tool_use_result
    if wire is not None:
        record["wireToolInputs"] = wire
    return json.dumps(record)


def _queue(ts, content="QUEUED-TEXT", operation="enqueue"):
    return json.dumps({"type": "queue-operation", "operation": operation,
                       "timestamp": ts, "content": content})


def _arm(call_id, cron_id, expression, ts, prompt="CRON-PROMPT",
         recurring=True, structured=True):
    """A CronCreate pair: the call, then its result -- a real trace's shape."""
    kind = "recurring job" if recurring else "one-shot task"
    result = _result(
        call_id,
        "Scheduled %s %s (%s). Session-only." % (kind, cron_id, expression),
        ts,
        tool_use_result=({"id": cron_id, "recurring": recurring}
                         if structured else None))
    return [_use(call_id, "CronCreate",
                 {"cron": expression, "prompt": prompt,
                  "recurring": recurring}, ts), result]


def _cancel(call_id, cron_id, ts):
    return [_use(call_id, "CronDelete", {"id": cron_id}, ts),
            _result(call_id, "Cancelled job %s." % cron_id, ts,
                    tool_use_result={"id": cron_id})]


def _write(path, lines):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(("\n".join(lines) + "\n").encode("utf-8"))


AS_OF = "2026-12-05T12:00:00Z"


def _module():
    """The script under test as a module (one pin reads a function)."""
    spec = importlib.util.spec_from_file_location(
        "lane_cron_roster_under_test", _TARGET)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def _run(args, as_of=AS_OF, tz="Z"):
    # Every pin names its clock (`Z`) except the one whose subject is the
    # host's own: a hand-computed fire time must not depend on the seat.
    extra = (["--as-of", as_of] if as_of else []) + (
        ["--tz", tz] if tz else [])
    return subprocess.run(
        [sys.executable, "-I", str(_TARGET)] + extra + [str(a) for a in args],
        capture_output=True, encoding="utf-8", errors="replace")


def _json(args, as_of=AS_OF, tz="Z"):
    done = _run(list(args) + ["--json"], as_of=as_of, tz=tz)
    assert done.returncode in (0, 1), (done.returncode, done.stderr)
    try:
        data = json.loads(done.stdout)
    except ValueError:
        raise AssertionError("stdout is not JSON: %r" % done.stdout[:300])
    return done, data


def _workspace(data, label="lane-a"):
    for workspace in data["workspaces"]:
        if workspace["workspace"] == label:
            return workspace
    raise AssertionError("no workspace %r in %r" % (label, data))


# --------------------------------------------------------------------------
# The pins. Each takes a root directory, writes its fixtures under it and
# asserts -- with `assert`, so the pin raises (#1457: a `check()` accumulator
# that never raises is a pin pytest cannot see fail).
# --------------------------------------------------------------------------

def _pin_arm_delete_rearm(root):
    projects = pathlib.Path(root) / "projects"
    lines = _arm("call_1", "aaaa1111", "*/15 * * * *", "2026-12-05T04:00:00Z")
    lines += _cancel("call_2", "aaaa1111", "2026-12-05T05:00:00Z")
    lines += _arm("call_3", "cccc3333", "*/15 * * * *", "2026-12-05T06:00:00Z")
    # the carrier is alive (#1509)
    lines.append(_queue("2026-12-05T11:59:00Z"))
    _write(projects / "lane-a" / "s-1.jsonl", lines)

    done, data = _json(["--projects-dir", projects])
    ws = _workspace(data)
    assert [c["id"] for c in ws["armed"]] == ["cccc3333"], ws["armed"]
    assert ws["armed"][0]["session"] == "s-1", ws["armed"]
    assert [d["id"] for d in ws["deletions"]] == ["aaaa1111"], ws["deletions"]
    assert ws["groups"] == [], ws["groups"]
    assert ws["sessions_without_cron"] == [], ws["sessions_without_cron"]
    assert data["anomalies"] == 0, data
    assert done.returncode == 0, done.returncode

    text = _run(["--projects-dir", projects])
    assert text.returncode == 0, text.returncode
    assert ("  armed   cccc3333  */15 * * * *  armed 2026-12-05T06:00:00Z"
            "  session s-1") in text.stdout, text.stdout
    assert "  deleted aaaa1111  at 2026-12-05T05:00:00Z  session s-1" \
        in text.stdout, text.stdout
    assert "DUPLICATE" not in text.stdout, text.stdout
    assert "  NO-CRON" not in text.stdout, text.stdout


def _pin_group_is_one_line_with_its_ids(root):
    projects = pathlib.Path(root) / "projects"
    expression = "11,41 * * * *"
    for index, cron_id in enumerate(("a1a1a1a1", "b2b2b2b2", "c3c3c3c3"), 1):
        # The carrying sessions are alive (#1509): a session silent past
        # its period is retired as `armed (session silent since ...)` and
        # joins no group -- a different subject than this pin.
        _write(projects / "lane-a" / ("s-%d.jsonl" % index),
               _arm("call_%d" % index, cron_id, expression,
                    "2026-12-05T0%d:00:00Z" % index)
               + [_queue("2026-12-05T11:59:00Z")])
    done, data = _json(["--projects-dir", projects])
    ws = _workspace(data)
    assert len(ws["armed"]) == 3, ws["armed"]
    # Three armings of one expression inside 48 h are ONE group, oldest
    # first -- not the three pairs n(n-1)/2 used to print.
    assert len(ws["groups"]) == 1, ws["groups"]
    group = ws["groups"][0]
    assert group["expression"] == expression, group
    assert [m["id"] for m in group["members"]] == [
        "a1a1a1a1", "b2b2b2b2", "c3c3c3c3"], group
    assert [m["session"] for m in group["members"]] == [
        "s-1", "s-2", "s-3"], group
    assert ws["armed_before_window"] == 0, ws["armed_before_window"]
    assert data["anomalies"] == 1, data
    assert done.returncode == 1, done.returncode

    # The roster's header names a GROUP too: a group is a LINE labelled so.
    text = _run(["--projects-dir", projects])
    assert text.returncode == 1, text.returncode
    group_lines = [line for line in text.stdout.splitlines()
                   if line.startswith("  GROUP   ")]
    assert len(group_lines) == 1, text.stdout
    for cron_id in ("a1a1a1a1", "b2b2b2b2", "c3c3c3c3"):
        assert cron_id in group_lines[0], (cron_id, group_lines)
    assert "DUPLICATE" not in text.stdout, text.stdout


def _pin_resolved_duplicate_retires(root):
    projects = pathlib.Path(root) / "projects"
    expression = "11,41 * * * *"
    _write(projects / "lane-a" / "s-1.jsonl",
           _arm("call_1", "aaaa1111", expression, "2026-12-05T04:00:00Z")
           + _cancel("call_2", "aaaa1111", "2026-12-05T05:00:00Z"))
    _write(projects / "lane-a" / "s-2.jsonl",
           _arm("call_3", "bbbb2222", expression, "2026-12-05T04:10:00Z"))
    done, data = _json(["--projects-dir", projects])
    ws = _workspace(data)
    assert [c["id"] for c in ws["armed"]] == ["bbbb2222"], ws["armed"]
    assert ws["groups"] == [], ws["groups"]
    # s-1 armed and deleted: it works and holds no armed cron now. It is
    # listed in the last section -- information, not an anomaly (#1485).
    assert [s["session"] for s in ws["sessions_without_cron"]] == ["s-1"], (
        ws["sessions_without_cron"])
    assert data["anomalies"] == 0, data
    assert done.returncode == 0, done.returncode


def _pin_session_without_cron(root):
    projects = pathlib.Path(root) / "projects"
    _write(projects / "lane-a" / "s-quiet.jsonl", [
        _queue("2026-12-05T04:00:00Z", content=MARKER_QUEUE,
               operation="remove"),
    ])
    _write(projects / "lane-a" / "s-busy.jsonl", [
        _assistant("2026-12-05T04:01:00Z", MARKER_USER_BLOCK, "msg-busy-1"),
        _assistant("2026-12-05T04:02:00Z", "plain assistant text",
                   "msg-busy-2"),
        # A streamed turn: a second record of the SAME message counts once.
        _assistant("2026-12-05T04:02:05Z", "plain assistant text, again",
                   "msg-busy-2"),
    ])
    _write(projects / "lane-a" / "s-tool.jsonl", [
        _use("call_bash", "Bash", {"command": "echo " + MARKER_BASH_ARG},
             "2026-12-05T04:03:00Z"),
        _result("call_bash", MARKER_BASH_RESULT, "2026-12-05T04:03:01Z"),
    ])
    done, data = _json(["--projects-dir", projects])
    ws = _workspace(data)
    sessions = {s["session"]: s for s in ws["sessions_without_cron"]}
    assert set(sessions) == {"s-quiet", "s-busy", "s-tool"}, sessions
    assert sessions["s-quiet"]["queue_operations"] == 1
    assert sessions["s-quiet"]["assistant_messages"] == 0
    assert sessions["s-busy"]["assistant_messages"] == 2, sessions["s-busy"]
    assert sessions["s-tool"]["assistant_messages"] == 1, sessions["s-tool"]
    # Information, never an exit (#1485): on a real seat this section is the
    # journal of every unscheduled session, and it made exit 1 the usual
    # answer.
    assert data["anomalies"] == 0, data
    assert done.returncode == 0, done.returncode
    text = _run(["--projects-dir", projects])
    assert text.returncode == 0, text.returncode
    for stem in ("s-quiet", "s-busy", "s-tool"):
        assert "  NO-CRON %s  (" % stem in text.stdout, text.stdout
    for marker in (MARKER_QUEUE, MARKER_BASH_ARG, MARKER_BASH_RESULT):
        assert marker not in text.stdout, (marker, text.stdout)
        assert marker not in done.stdout, (marker, done.stdout)


def _pin_orphan_result_is_counted_not_applied(root):
    projects = pathlib.Path(root) / "projects"
    lines = _arm("call_1", "aaaa1111", "*/15 * * * *",
                 "2026-12-05T04:00:00Z")
    # A CronDelete-shaped result with no CronDelete call in the corpus: the
    # pairing is what makes a text a deletion.
    lines.append(_result("call_unknown", "Cancelled job aaaa1111.",
                         "2026-12-05T05:00:00Z"))
    lines.append(_result(
        "call_unknown_2",
        "Scheduled recurring job d1d1d1d1 (Every 15 minutes).",
        "2026-12-05T05:10:00Z"))
    _write(projects / "lane-a" / "s-1.jsonl", lines)
    done, data = _json(["--projects-dir", projects])
    ws = _workspace(data)
    assert [c["id"] for c in ws["armed"]] == ["aaaa1111"], ws["armed"]
    assert ws["deletions"] == [], ws["deletions"]
    assert ws["orphan_results"] == 2, ws["orphan_results"]
    assert data["anomalies"] == 0, data
    assert done.returncode == 0, done.returncode
    text = _run(["--projects-dir", projects])
    assert "2 orphan Cron result(s)" in text.stdout, text.stdout


def _pin_non_json_line_is_tolerated(root):
    projects = pathlib.Path(root) / "projects"
    lines = _arm("call_1", "aaaa1111", "*/15 * * * *",
                 "2026-12-05T04:00:00Z")
    lines.append('{"type": "assistant", "message": {"content": ['
                 '{"type": "tool_use", "name": "CronCreate"')
    lines += _cancel("call_2", "aaaa1111", "2026-12-05T05:00:00Z")
    # Two more unreadable lines, with no cron needle: the reader never parses
    # them, so the note's count cannot include them -- a floor, not a tally.
    lines.append("not json at all")
    lines.append("neither is this one")
    _write(projects / "lane-a" / "s-1.jsonl", lines)
    done, data = _json(["--projects-dir", projects])
    ws = _workspace(data)
    assert ws["bad_lines"] == 1, ws["bad_lines"]
    assert ws["armed"] == [], ws["armed"]
    assert [d["id"] for d in ws["deletions"]] == ["aaaa1111"], ws["deletions"]
    assert done.returncode == 0, done.returncode  # s-1 works, holds nothing
    text = _run(["--projects-dir", projects])
    assert "Traceback" not in text.stderr, text.stderr
    # The note says it is a floor (#1485): lines without a cron needle are
    # skipped, so the count is the least it can be.
    assert ("at least 1 unparsable line(s) read (lines without a cron "
            "needle are not parsed)") in text.stdout, text.stdout
    assert "\n  note: 1 unparsable" not in text.stdout, text.stdout


def _pin_naive_timestamp_is_utc(root):
    # A stamp without a timezone is written by the harness itself (16 on this
    # seat's 4.9 M timestamps, on MCP result records). Beside an aware stamp
    # the comparison used to raise `TypeError`, killing the whole run with a
    # traceback -- the reader must read a naive stamp as UTC instead.
    projects = pathlib.Path(root) / "projects"
    _write(projects / "lane-a" / "s-1.jsonl", [
        _use("call_1", "CronCreate",
             {"cron": "*/15 * * * *", "prompt": "CRON-PROMPT"},
             "2026-12-05T04:00:00"),
        _result("call_1",
                "Scheduled recurring job aaaa1111 (Every 15 minutes).",
                "2026-12-05T04:00:00",
                tool_use_result={"id": "aaaa1111", "recurring": True}),
        _use("call_2", "CronDelete", {"id": "aaaa1111"},
             "2026-12-05T05:00:00Z"),
        _result("call_2", "Cancelled job aaaa1111.", "2026-12-05T05:00:00Z",
                tool_use_result={"id": "aaaa1111"}),
    ])
    done, data = _json(["--projects-dir", projects])
    assert "Traceback" not in done.stderr, done.stderr
    ws = _workspace(data)
    assert ws["armed"] == [], ws["armed"]
    assert [d["id"] for d in ws["deletions"]] == ["aaaa1111"], ws["deletions"]
    text = _run(["--projects-dir", projects])
    assert "Traceback" not in text.stderr, text.stderr
    assert "  deleted aaaa1111" in text.stdout, text.stdout


def _pin_structured_id_is_primary(root):
    projects = pathlib.Path(root) / "projects"
    # (1) text and structured id DISAGREE: the structured one is the truth.
    _write(projects / "lane-a" / "s-1.jsonl", [
        _use("call_1", "CronCreate",
             {"cron": "27 */4 * * *", "prompt": MARKER_CRON_PROMPT},
             "2026-12-05T04:00:00Z"),
        _result("call_1",
                "Scheduled recurring job text0001 (Every 4 hours at :27).",
                "2026-12-05T04:00:00Z",
                tool_use_result={"id": "struct02", "recurring": True}),
    ])
    # (2) no structured field, the one-shot text form: the secondary source
    # still names it.
    _write(projects / "lane-a" / "s-2.jsonl", [
        _use("call_2", "CronCreate",
             {"cron": "5 4 3 2 *", "recurring": False},
             "2026-12-05T04:10:00Z"),
        _result("call_2", "Scheduled one-shot task oneshot3 (5 4 3 2 *).",
                "2026-12-05T04:10:00Z"),
    ])
    # (3) the call carries no cron; the result line echoes the call's inputs.
    # Only `cron` is read from the echo -- never the prompt.
    _write(projects / "lane-a" / "s-3.jsonl", [
        _use("call_3", "CronCreate", {}, "2026-12-05T04:20:00Z"),
        _result("call_3",
                "Scheduled recurring job wired0004 (Every 6 hours).",
                "2026-12-05T04:20:00Z",
                tool_use_result={"id": "wired0004"},
                wire={"call_3": {"cron": "7 */6 * * *",
                                 "prompt": MARKER_CRON_PROMPT}}),
    ])
    done, data = _json(["--projects-dir", projects])
    ws = _workspace(data)
    armed = {c["id"]: c for c in ws["armed"]}
    assert set(armed) == {"struct02", "oneshot3", "wired0004"}, armed
    assert armed["struct02"]["expression"] == "27 */4 * * *", armed["struct02"]
    assert armed["struct02"]["recurring"] is True, armed["struct02"]
    assert armed["oneshot3"]["recurring"] is False, armed["oneshot3"]
    assert armed["wired0004"]["expression"] == "7 */6 * * *", armed["wired0004"]
    assert "text0001" not in done.stdout, "the text id won over the field"
    assert MARKER_CRON_PROMPT not in done.stdout, done.stdout
    assert '"prompt"' not in done.stdout, done.stdout


def _pin_one_shot_is_not_paired(root):
    projects = pathlib.Path(root) / "projects"
    expression = "0 4 * * *"
    _write(projects / "lane-a" / "s-1.jsonl",
           _arm("call_1", "aaaa1111", expression, "2026-12-05T04:00:00Z"))
    _write(projects / "lane-a" / "s-2.jsonl",
           _arm("call_2", "bbbb2222", expression, "2026-12-05T04:10:00Z",
                recurring=False))
    done, data = _json(["--projects-dir", projects])
    ws = _workspace(data)
    assert [c["id"] for c in ws["armed"]] == ["aaaa1111", "bbbb2222"], (
        ws["armed"])
    assert [c["recurring"] for c in ws["armed"]] == [True, False], ws["armed"]
    assert ws["groups"] == [], ws["groups"]
    assert ws["fired"] == [], ws["fired"]
    assert data["anomalies"] == 0, data
    assert done.returncode == 0, done.returncode
    text = _run(["--projects-dir", projects])
    # Read at AS_OF (12:00Z): due the next day at 04:00, so still armed.
    assert text.stdout.count("(one-shot, due 2026-12-06T04:00:00Z)") == 1, (
        text.stdout)
    assert "bbbb2222  0 4 * * *" in text.stdout, text.stdout


def _pin_different_cadences_are_not_a_duplicate(root):
    projects = pathlib.Path(root) / "projects"
    _write(projects / "lane-a" / "s-1.jsonl",
           _arm("call_1", "aaaa1111", "5 * * * *", "2026-12-05T04:00:00Z"))
    _write(projects / "lane-a" / "s-2.jsonl",
           _arm("call_2", "bbbb2222", "43 */2 * * *",
                "2026-12-05T04:10:00Z"))
    done, data = _json(["--projects-dir", projects])
    ws = _workspace(data)
    assert len(ws["armed"]) == 2, ws["armed"]
    assert ws["groups"] == [], ws["groups"]
    assert data["anomalies"] == 0, data
    assert done.returncode == 0, done.returncode


def _pin_non_disclosure(root):
    projects = pathlib.Path(root) / "projects"
    _write(projects / "lane-a" / "s-1.jsonl", [
        # 1. A user message whose content is a STRING.
        json.dumps({"type": "user", "timestamp": "2026-12-05T03:59:00Z",
                    "message": {"role": "user",
                                "content": MARKER_USER_TEXT}}),
        # 2. A user message whose content is a LIST of text blocks.
        json.dumps({"type": "user", "timestamp": "2026-12-05T03:59:01Z",
                    "message": {"role": "user", "content": [
                        {"type": "text", "text": MARKER_USER_BLOCK}]}}),
        # 3. A queue line: its content is user text.
        _queue("2026-12-05T03:59:02Z", content=MARKER_QUEUE),
        # 4. The arming: its prompt is the job's, and is never printed.
        _use("call_1", "CronCreate",
             {"cron": "7 */6 * * *", "prompt": MARKER_CRON_PROMPT,
              "recurring": True}, "2026-12-05T04:00:00Z"),
        _result("call_1", "Scheduled recurring job feed0001 (Every 6 hours).",
                "2026-12-05T04:00:00.100Z",
                tool_use_result={"id": "feed0001", "recurring": True},
                wire={"call_1": {"cron": "7 */6 * * *",
                                 "prompt": MARKER_CRON_PROMPT}}),
        # 5. Another tool's argument and result.
        _use("call_bash", "Bash", {"command": "echo " + MARKER_BASH_ARG},
             "2026-12-05T04:01:00Z"),
        _result("call_bash", MARKER_BASH_RESULT, "2026-12-05T04:01:01Z",
                tool_use_result={"stdout": MARKER_BASH_RESULT}),
        # 6. A CronList, whose text and jobs carry prompts.
        _use("call_list", "CronList", {}, "2026-12-05T04:02:00Z"),
        _result("call_list",
                "feed0001 -- Every 6 hours at :07 (recurring): "
                + MARKER_LIST_RESULT,
                "2026-12-05T04:02:01Z",
                tool_use_result={"jobs": [{"id": "feed0001",
                                           "prompt": MARKER_LIST_RESULT}]}),
    ])

    # Text mode first: a leak there is the pin, and it must be seen before
    # any JSON is parsed (a dump also breaks the JSON framing).
    text = _run(["--projects-dir", projects])
    for marker in MARKERS:
        assert marker not in text.stdout, (marker, text.stdout)
    # The control: the roster did read the arming, so an empty stdout cannot
    # make this pin green by accident.
    assert "  armed   feed0001  7 */6 * * *  armed 2026-12-05T04:00:00.100Z" \
        in text.stdout, text.stdout
    assert text.returncode == 0, text.returncode

    done, data = _json(["--projects-dir", projects])
    for marker in MARKERS:
        assert marker not in done.stdout, (marker, done.stdout)
        assert marker not in done.stderr, (marker, done.stderr)
    assert '"prompt"' not in done.stdout, done.stdout
    assert [c["id"] for c in _workspace(data)["armed"]] == ["feed0001"], data


def _pin_input_errors_exit_2(root):
    missing = pathlib.Path(root) / "absent"
    for args in ([str(missing)],
                 ["--projects-dir", str(missing)],
                 [str(pathlib.Path(root) / "nope.jsonl")]):
        done = _run(args)
        assert done.returncode == 2, (args, done.returncode)
        assert done.stdout.strip() == "", (args, done.stdout)
        assert "Traceback" not in done.stderr, (args, done.stderr)
        # An input error is ONE line and a code.
        assert len(done.stderr.strip().splitlines()) == 1, (args, done.stderr)
    done = _run([])
    assert done.returncode == 2, done.returncode
    assert done.stdout.strip() == "", done.stdout
    assert "Traceback" not in done.stderr, done.stderr


def _pin_arguments_agree(root):
    projects = pathlib.Path(root) / "projects"
    _write(projects / "lane-a" / "s-1.jsonl",
           _arm("call_1", "aaaa1111", "5 * * * *", "2026-12-05T04:00:00Z"))
    _write(projects / "lane-b" / "s-2.jsonl",
           _arm("call_2", "bbbb2222", "43 */2 * * *",
                "2026-12-05T04:10:00Z"))
    _, explicit = _json(["--projects-dir", projects])
    labels = [ws["workspace"] for ws in explicit["workspaces"]]
    assert labels == ["lane-a", "lane-b"], labels
    ids = [c["id"] for ws in explicit["workspaces"] for c in ws["armed"]]
    assert ids == ["aaaa1111", "bbbb2222"], ids

    # The projects root as a positional directory: the same roster.
    _, positional = _json([projects])
    assert positional == explicit, positional
    # One project dir, then one transcript file: workspace lane-a only.
    for args in ([projects / "lane-a"], [projects / "lane-a" / "s-1.jsonl"]):
        _, single = _json(args)
        labels = [ws["workspace"] for ws in single["workspaces"]]
        assert labels == ["lane-a"], (args, labels)
        ids = [c["id"] for c in single["workspaces"][0]["armed"]]
        assert ids == ["aaaa1111"], (args, ids)


def _pin_a_bracketed_folder_is_a_folder(root):
    # `glob` reads `[a]` as a character class: a workspace folder that carries
    # brackets must still be walked as itself, by either argument form.
    projects = pathlib.Path(root) / "projects"
    _write(projects / "lane [a]" / "s-1.jsonl",
           _arm("call_1", "aaaa1111", "5 * * * *", "2026-12-05T04:00:00Z"))
    for args in (["--projects-dir", projects], [projects / "lane [a]"]):
        done, data = _json(args)
        labels = [ws["workspace"] for ws in data["workspaces"]]
        assert labels == ["lane [a]"], (args, labels)
        ids = [c["id"] for c in data["workspaces"][0]["armed"]]
        assert ids == ["aaaa1111"], (args, ids)


def _pin_compact_json_is_read(root):
    # Claude Code writes COMPACT JSON; the helpers above emit spaced JSON.
    # The real wire form is pinned here line by line, arming, result, queue
    # line and deletion, so the reader's needles are proven on both forms.
    projects = pathlib.Path(root) / "projects"
    _write(projects / "lane-a" / "s-1.jsonl", [
        '{"parentUuid":"p1","isSidechain":false,"userType":"external",'
        '"cwd":"/w","sessionId":"s-1","version":"2.1.153","gitBranch":"main",'
        '"message":{"id":"msg_01","type":"message","role":"assistant",'
        '"model":"m","content":[{"type":"tool_use","id":"toolu_01",'
        '"name":"CronCreate","input":{"cron":"37 */5 * * *","prompt":"P",'
        '"recurring":true}}],"stop_reason":null},'
        '"timestamp":"2026-12-05T04:00:00.000Z","type":"assistant"}',
        '{"parentUuid":"p2","message":{"role":"user","content":[{"tool_use_id":'
        '"toolu_01","type":"tool_result","content":"Scheduled recurring job '
        '75e40001 (Every 5 hours at :37). Session-only (not written to disk, '
        'dies when Claude exits)."}]},"timestamp":"2026-12-05T04:00:00.500Z",'
        '"type":"user","toolUseResult":{"id":"75e40001","humanSchedule":'
        '"Every 5 hours at :37","recurring":true,"durable":false}}',
        '{"type":"queue-operation","operation":"enqueue",'
        '"timestamp":"2026-12-05T04:05:00.000Z","content":"Q","sessionId":"s-1"}',
        '{"parentUuid":"p3","message":{"role":"assistant","content":[{"type":'
        '"tool_use","id":"toolu_02","name":"CronDelete","input":'
        '{"id":"75e40001"}}]},"timestamp":"2026-12-05T05:00:00.000Z",'
        '"type":"assistant"}',
        '{"parentUuid":"p4","message":{"role":"user","content":[{"tool_use_id":'
        '"toolu_02","type":"tool_result","content":"Cancelled job '
        '75e40001.\\n\\n"}]},"timestamp":"2026-12-05T05:00:00.500Z",'
        '"type":"user","toolUseResult":{"id":"75e40001"}}',
    ])
    done, data = _json(["--projects-dir", projects])
    ws = _workspace(data)
    assert ws["transcripts"] == 1, ws["transcripts"]
    assert ws["armed"] == [], ws["armed"]
    assert [d["id"] for d in ws["deletions"]] == ["75e40001"], ws["deletions"]
    assert ws["deletions"][0]["deleted_at"] == "2026-12-05T05:00:00.500Z", (
        ws["deletions"])
    assert ws["bad_lines"] == 0, ws["bad_lines"]
    # The queue line and the assistant records were read on the compact form.
    assert [s["session"] for s in ws["sessions_without_cron"]] == ["s-1"], (
        ws["sessions_without_cron"])
    firing = ws["sessions_without_cron"][0]
    assert firing["queue_operations"] == 1, firing
    assert firing["assistant_messages"] == 2, firing
    assert done.returncode == 0, done.returncode  # no armed cron


def _pin_text_and_json_agree(root):
    projects = pathlib.Path(root) / "projects"
    _write(projects / "lane-a" / "s-1.jsonl",
           _arm("call_1", "aaaa1111", "5 * * * *", "2026-12-05T04:00:00Z")
           + _cancel("call_2", "aaaa1111", "2026-12-05T05:00:00Z")
           + _arm("call_3", "cccc3333", "5 * * * *", "2026-12-05T06:00:00Z"))
    text = _run(["--projects-dir", projects])
    done, data = _json(["--projects-dir", projects])
    assert text.returncode == done.returncode == 0, (
        text.returncode, done.returncode)
    ws = _workspace(data)
    assert [c["id"] for c in ws["armed"]] == ["cccc3333"], ws["armed"]
    assert "  armed   cccc3333" in text.stdout, text.stdout
    assert "  deleted aaaa1111" in text.stdout, text.stdout
    assert ("anomalies: %d" % data["anomalies"]) in text.stdout, text.stdout
    again = _run(["--projects-dir", projects])
    assert again.stdout == text.stdout, "the roster is not deterministic"


def _pin_fired_one_shot_retires(root):
    projects = pathlib.Path(root) / "projects"
    _write(projects / "lane-a" / "s-1.jsonl",
           # A recurring loop: the clock never retires it.
           _arm("call_1", "aaaa1111", "23 */2 * * *", "2026-12-05T04:00:00Z")
           # A one-shot armed on 28/09 at 10:00 for 17:37 that day.
           + _arm("call_9", "9b9b0001", "37 17 28 9 *",
                  "2026-09-28T10:00:00Z", recurring=False)
           # A one-shot armed on 05/12 for 07/06/2027: not due at AS_OF.
           + _arm("call_2", "d4d4d4d4", "30 14 7 6 *",
                  "2026-12-05T05:00:00Z", recurring=False))
    done, data = _json(["--projects-dir", projects])
    ws = _workspace(data)
    assert [c["id"] for c in ws["armed"]] == ["aaaa1111", "d4d4d4d4"], (
        ws["armed"])
    assert [c["id"] for c in ws["fired"]] == ["9b9b0001"], ws["fired"]
    assert ws["fired"][0]["due_at"] == "2026-09-28T17:37:00Z", ws["fired"]
    assert ws["fired"][0]["session"] == "s-1", ws["fired"]
    assert ws["armed"][1]["due_at"] == "2027-06-07T14:30:00Z", ws["armed"]
    assert ws["armed"][1]["recurring"] is False, ws["armed"]
    # It fired: nobody deleted it, and a one-shot is not a loop.
    assert ws["deletions"] == [], ws["deletions"]
    assert ws["groups"] == [], ws["groups"]
    assert data["anomalies"] == 0, data
    assert done.returncode == 0, done.returncode
    text = _run(["--projects-dir", projects])
    assert ("  fired   9b9b0001  37 17 28 9 *  armed 2026-09-28T10:00:00Z"
            "  session s-1  (one-shot, was due 2026-09-28T17:37:00Z)"
            ) in text.stdout, text.stdout
    assert ("  armed   d4d4d4d4  30 14 7 6 *  armed 2026-12-05T05:00:00Z"
            "  session s-1  (one-shot, due 2027-06-07T14:30:00Z)"
            ) in text.stdout, text.stdout
    assert text.stdout.count("9b9b0001") == 1, text.stdout
    assert "1 fired one-shot(s)" in text.stdout, text.stdout


def _pin_fire_time_follows_the_expression(root):
    projects = pathlib.Path(root) / "projects"
    # (expression, armed at, due at). The due dates are read off a calendar
    # by hand, so the reader's cron arithmetic is checked against something
    # other than itself. The stamp is the result's, written after the call:
    # the minute of the arming itself is never a fire time.
    cases = (
        ("37 17 28 9 *", "2026-09-28T10:00:00Z", "2026-09-28T17:37:00Z"),
        ("0 4 * * *", "2026-12-05T04:10:00Z", "2026-12-06T04:00:00Z"),
        ("*/15 * * * *", "2026-12-05T04:00:00.500Z", "2026-12-05T04:15:00Z"),
        ("*/15 * * * *", "2026-12-05T04:00:00Z", "2026-12-05T04:15:00Z"),
        ("20,40 8-10 * * *", "2026-12-05T08:30:00Z", "2026-12-05T08:40:00Z"),
        # The 1st is a Tuesday; the first Monday is two days after a Saturday.
        ("0 12 1 * mon", "2026-12-05T05:00:00Z", "2026-12-07T12:00:00Z"),
        ("0 0 31 * *", "2026-12-05T05:00:00Z", "2026-12-31T00:00:00Z"),
        ("0 9 * * 7", "2026-12-05T05:00:00Z", "2026-12-06T09:00:00Z"),
        ("0 6 * * sat", "2026-12-05T05:00:00Z", "2026-12-05T06:00:00Z"),
        ("30 14 7 6 *", "2026-12-05T05:00:00Z", "2027-06-07T14:30:00Z"),
        ("0 0 1 jan *", "2026-12-05T05:00:00Z", "2027-01-01T00:00:00Z"),
        ("0 0 29 2 *", "2026-12-05T05:00:00Z", "2028-02-29T00:00:00Z"),
    )
    lines = []
    for index, (expression, armed_at, _) in enumerate(cases, 1):
        lines += _arm("call_%d" % index, "ff%06d" % index, expression,
                      armed_at, recurring=False)
    _write(projects / "lane-a" / "s-1.jsonl", lines)
    # Read in 2030: every one-shot above has fired, and its printed fire time
    # is the date a calendar gives.
    done, data = _json(["--projects-dir", projects], as_of="2030-01-01T00:00:00Z")
    ws = _workspace(data)
    assert ws["armed"] == [], ws["armed"]
    fired = {c["id"]: c["due_at"] for c in ws["fired"]}
    for index, (expression, armed_at, due_at) in enumerate(cases, 1):
        assert fired["ff%06d" % index] == due_at, (expression, armed_at, fired)


def _pin_expression_is_read_on_the_given_clock(root):
    projects = pathlib.Path(root) / "projects"
    # Armed on 31/12 at 12:00Z. The fire times below are read off a calendar
    # in each clock, by hand; the reader must land on the same instant.
    _write(projects / "lane-a" / "s-1.jsonl",
           # 09:00 at -05:00 on 01/01 is 14:00Z the same day.
           _arm("call_1", "c1000001", "0 9 1 1 *",
                "2025-12-31T12:00:00Z", recurring=False)
           # 23:30 at -05:00 on 31/12 is 04:30Z on 01/01: the date moves.
           + _arm("call_2", "c1000002", "30 23 31 12 *",
                  "2025-12-31T12:00:00Z", recurring=False))
    # The row measured on a seat at UTC+1 (2026-12-06): armed for 13:27
    # local, a one-shot fires at 12:27Z -- never at 13:27Z, where a UTC
    # reading of the expression has it.
    _write(projects / "lane-b" / "s-2.jsonl",
           _arm("call_3", "c1000003", "27 13 3 12 *",
                "2026-12-03T09:41:49Z", recurring=False))

    done, data = _json([projects / "lane-a"],
                       as_of="2026-01-01T04:00:00Z", tz="-05:00")
    ws = _workspace(data, "lane-a")
    assert {c["id"]: c["due_at"] for c in ws["armed"]} == {
        "c1000001": "2026-01-01T14:00:00Z",
        "c1000002": "2026-01-01T04:30:00Z"}, ws["armed"]
    assert ws["fired"] == [], ws["fired"]
    done, data = _json([projects / "lane-a"],
                       as_of="2026-01-01T14:30:00Z", tz="-05:00")
    ws = _workspace(data, "lane-a")
    assert ws["armed"] == [], ws["armed"]
    assert [c["id"] for c in ws["fired"]] == ["c1000002", "c1000001"], ws["fired"]
    assert data["clock"] == "-05:00 (--tz)", data

    # The arming instant is projected on the seat's clock too: armed at
    # 12:30Z (07:30 at -05:00 on 01/01), 09:00 that day is still ahead.
    _write(projects / "lane-c" / "s-3.jsonl",
           _arm("call_4", "c1000004", "0 9 1 1 *",
                "2026-01-01T12:30:00Z", recurring=False))
    done, data = _json([projects / "lane-c"],
                       as_of="2026-01-01T13:30:00Z", tz="-05:00")
    ws = _workspace(data, "lane-c")
    assert [c["id"] for c in ws["armed"]] == ["c1000004"], ws["armed"]
    assert ws["armed"][0]["due_at"] == "2026-01-01T14:00:00Z", ws["armed"]
    done, data = _json([projects / "lane-c"],
                       as_of="2026-01-01T14:30:00Z", tz="-05:00")
    assert [c["id"] for c in _workspace(data, "lane-c")["fired"]] == [
        "c1000004"], data

    # Half an hour either side of 12:27Z on the seat at UTC+1.
    done, data = _json([projects / "lane-b"],
                       as_of="2026-12-03T12:00:00Z", tz="+01:00")
    ws = _workspace(data, "lane-b")
    assert [c["id"] for c in ws["armed"]] == ["c1000003"], ws["armed"]
    assert ws["armed"][0]["due_at"] == "2026-12-03T12:27:00Z", ws["armed"]
    assert ws["fired"] == [], ws["fired"]
    done, data = _json([projects / "lane-b"],
                       as_of="2026-12-03T12:30:00Z", tz="+01:00")
    ws = _workspace(data, "lane-b")
    assert [c["id"] for c in ws["fired"]] == ["c1000003"], ws
    assert ws["fired"][0]["due_at"] == "2026-12-03T12:27:00Z", ws["fired"]
    # The header names the clock: a fire time printed without its clock is
    # how the defect hid.
    assert data["clock"] == "+01:00 (--tz)", data
    text = _run([projects / "lane-b"], as_of="2026-12-03T12:00:00Z", tz="+01:00")
    assert "clock: +01:00 (--tz)" in text.stdout, text.stdout
    assert "(one-shot, due 2026-12-03T12:27:00Z)" in text.stdout, text.stdout


def _pin_default_clock_is_this_hosts(root):
    # Without --tz the expressions are read on THIS host's clock -- the
    # default every seat runs. The fixture is built on the host's own wall
    # time, so the pin is green on any seat; on a seat that is not on UTC it
    # is what kills a reader that reads every clock as UTC (a UTC host sees
    # no difference: the given-clock pin kills it there).
    def iso(moment):
        return moment.strftime("%Y-%m-%dT%H:%M:%SZ")

    as_of = datetime(2026, 12, 5, 12, 0, tzinfo=timezone.utc)
    due_wall = (as_of + timedelta(hours=1)).astimezone().replace(tzinfo=None)
    expression = "%d %d %d %d *" % (
        due_wall.minute, due_wall.hour, due_wall.day, due_wall.month)
    expected = iso(due_wall.astimezone(timezone.utc))
    offset = as_of.astimezone().strftime("%z")
    projects = pathlib.Path(root) / "projects"
    _write(projects / "lane-a" / "s-1.jsonl",
           _arm("call_1", "c2000001", expression, "2026-12-05T09:00:00Z",
                recurring=False))

    done, data = _json(["--projects-dir", projects], tz=None)
    ws = _workspace(data)
    assert [c["id"] for c in ws["armed"]] == ["c2000001"], (expression, ws)
    assert ws["armed"][0]["due_at"] == expected, (expression, ws["armed"])
    assert data["clock"] == "this host's (%s:%s)" % (offset[:3], offset[3:]), data
    # Half an hour before that instant it is armed; half an hour after, it
    # has fired -- on this host's clock.
    due_at = datetime.fromisoformat(expected.replace("Z", "+00:00"))
    done, data = _json(["--projects-dir", projects],
                       as_of=iso(due_at - timedelta(minutes=30)), tz=None)
    assert [c["id"] for c in _workspace(data)["armed"]] == ["c2000001"], data
    done, data = _json(["--projects-dir", projects],
                       as_of=iso(due_at + timedelta(minutes=30)), tz=None)
    assert [c["id"] for c in _workspace(data)["fired"]] == ["c2000001"], data
    text = _run(["--projects-dir", projects],
                as_of=iso(due_at + timedelta(minutes=30)), tz=None)
    assert "clock: this host's (" in text.stdout, text.stdout


def _pin_a_clock_it_cannot_read_is_an_input_error(root):
    projects = pathlib.Path(root) / "projects"
    _write(projects / "lane-a" / "s-1.jsonl",
           _arm("call_1", "c3000001", "0 9 1 1 *",
                "2025-12-31T12:00:00Z", recurring=False))
    # Not an offset: ONE stderr line and exit 2 -- never the anomaly code,
    # and nothing on stdout.
    for bad in ("plusone", "+25:00", "+5", "1"):
        done = _run(["--projects-dir", projects, "--json"], tz=bad)
        assert done.returncode == 2, (bad, done.returncode, done.stderr)
        assert len(done.stderr.strip().splitlines()) == 1, (bad, done.stderr)
        assert "--tz is not a UTC offset" in done.stderr, (bad, done.stderr)
        assert done.stdout == "", (bad, done.stdout)
    # Every accepted spelling names its clock in the header.
    for text, clock in (("-0500", "-05:00"), ("+05", "+05:00"),
                        ("-00:30", "-00:30"), ("Z", "Z")):
        done, data = _json(["--projects-dir", projects], tz=text)
        assert data["clock"] == clock + " (--tz)", (text, data)
    # `--tz -05:00` is two tokens on a command line, and to argparse a
    # value that starts with `-` is an option before Python 3.14:
    # Python 3.12.16 (the CI runner) and 3.13.14 (the hub seat) refused
    # the two-token spelling where a 3.14 host read it. The reader joins
    # them, so both spellings are one clock.
    joined = subprocess.run(
        [sys.executable, "-I", str(_TARGET), "--json", "--as-of", AS_OF,
         "--projects-dir", str(projects), "--tz=-05:00"], capture_output=True,
        encoding="utf-8", errors="replace")
    assert joined.returncode == 0, joined.stderr
    done, two_tokens = _json(["--projects-dir", projects], tz="-05:00")
    assert json.loads(joined.stdout) == two_tokens, (
        joined.stdout, two_tokens)
    join = _module()._one_token_clock
    assert join(["--tz", "-05:00", "x"]) == ["--tz=-05:00", "x"]
    assert join(["a", "--tz", "Z", "--json"]) == ["a", "--tz", "Z", "--json"]
    assert join(["a", "--tz"]) == ["a", "--tz"]
    assert join(["--tz=-05:00"]) == ["--tz=-05:00"]


def _pin_one_shot_fire_time_defaults_to_now(root):
    # Without --as-of the roster is read at the wall clock. A one-shot armed
    # for every five minutes, two hours ago, has fired at any minute of any
    # day: the pin does not depend on when it runs.
    two_hours_ago = datetime.now(timezone.utc) - timedelta(hours=2)
    projects = pathlib.Path(root) / "projects"
    _write(projects / "lane-a" / "s-1.jsonl",
           _arm("call_1", "a1a10001", "*/5 * * * *",
                two_hours_ago.strftime("%Y-%m-%dT%H:%M:%SZ"), recurring=False))
    done, data = _json(["--projects-dir", projects], as_of=None)
    ws = _workspace(data)
    assert [c["id"] for c in ws["fired"]] == ["a1a10001"], ws["fired"]
    assert ws["armed"] == [], ws["armed"]
    today = datetime.now(timezone.utc).strftime("%Y-%m-%d")
    assert data["as_of"][:10] in (today, two_hours_ago.strftime("%Y-%m-%d")), (
        data["as_of"])


def _pin_one_shot_without_a_fire_time_stays_armed(root):
    projects = pathlib.Path(root) / "projects"
    # (1) No timestamp on either line of the arming.
    lines = _arm("call_1", "0d0d0001", "37 17 28 9 *", None, recurring=False)
    # (2) Words no calendar reads, on an arming a year old.
    lines += _arm("call_2", "0d0d0002", "at noon every day",
                  "2025-01-01T00:00:00Z", recurring=False)
    # (3) A minute out of its field, on the same old arming.
    lines += _arm("call_3", "0d0d0003", "0 67 * * *",
                  "2025-01-01T00:00:00Z", recurring=False)
    # (4) A date no year has.
    lines += _arm("call_4", "0d0d0004", "0 0 30 2 *",
                  "2025-01-01T00:00:00Z", recurring=False)
    _write(projects / "lane-a" / "s-1.jsonl", lines)
    # The reader never retires a cron on a guess: read five years later,
    # all four are still armed, and none claims a fire time.
    done, data = _json(["--projects-dir", projects], as_of="2030-01-01T00:00:00Z")
    ws = _workspace(data)
    assert ws["fired"] == [], ws["fired"]
    assert [c["id"] for c in ws["armed"]] == [
        "0d0d0001", "0d0d0002", "0d0d0003", "0d0d0004"], ws["armed"]
    assert [c["due_at"] for c in ws["armed"]] == [None, None, None, None], (
        ws["armed"])
    text = _run(["--projects-dir", projects], as_of="2030-01-01T00:00:00Z")
    assert text.stdout.count("(one-shot, fire time unknown)") == 4, text.stdout
    assert "  fired   " not in text.stdout, text.stdout


def _pin_group_needs_the_window(root):
    projects = pathlib.Path(root) / "projects"
    expression = "11,41 * * * *"
    # lane-a: one arming 15 days old, then two inside the window.
    # Every carrier is alive (#1509): grouping is this pin's subject, not
    # silence -- a quiet session would be retired before the window test.
    _write(projects / "lane-a" / "s-1.jsonl",
           _arm("call_1", "aaaa1111", expression, "2026-11-20T04:00:00Z")
           + [_queue("2026-12-05T11:59:00Z")])
    _write(projects / "lane-a" / "s-2.jsonl",
           _arm("call_2", "bbbb2222", expression, "2026-12-05T05:00:00Z")
           + [_queue("2026-12-05T11:59:00Z")])
    _write(projects / "lane-a" / "s-3.jsonl",
           _arm("call_3", "cccc3333", expression, "2026-12-05T06:00:00Z")
           + [_queue("2026-12-05T11:59:00Z")])
    # lane-b: the seat the coordinator measured -- same-expression armings,
    # all older than the window, beside a loop armed this week on another
    # cadence. History, not a split brain.
    _write(projects / "lane-b" / "s-4.jsonl",
           _arm("call_4", "dddd4444", expression, "2026-11-01T04:00:00Z")
           + [_queue("2026-12-05T11:59:00Z")])
    _write(projects / "lane-b" / "s-5.jsonl",
           _arm("call_5", "eeee5555", expression, "2026-11-02T04:00:00Z")
           + [_queue("2026-12-05T11:59:00Z")])
    _write(projects / "lane-b" / "s-6.jsonl",
           _arm("call_6", "ffff6666", "5 * * * *", "2026-12-05T07:00:00Z")
           + [_queue("2026-12-05T11:59:00Z")])
    done, data = _json(["--projects-dir", projects])
    lane_a, lane_b = _workspace(data, "lane-a"), _workspace(data, "lane-b")
    assert lane_a["newest_armed_at"] == "2026-12-05T06:00:00Z", lane_a
    assert [[m["id"] for m in g["members"]] for g in lane_a["groups"]] == [
        ["bbbb2222", "cccc3333"]], lane_a["groups"]
    assert lane_a["armed_before_window"] == 1, lane_a["armed_before_window"]
    # aaaa1111 is history: still armed, in no group.
    assert [c["id"] for c in lane_a["armed"]] == [
        "aaaa1111", "bbbb2222", "cccc3333"], lane_a["armed"]
    assert lane_b["groups"] == [], lane_b["groups"]
    assert lane_b["armed_before_window"] == 2, lane_b["armed_before_window"]
    assert data["anomalies"] == 1, data
    assert done.returncode == 1, done.returncode

    text = _run(["--projects-dir", projects])
    assert sum(line.startswith("  GROUP   ")
               for line in text.stdout.splitlines()) == 1, text.stdout
    assert ("  GROUP   11,41 * * * *  2 armed inside the window: bbbb2222 "
            "(s-2, 2026-12-05T05:00:00Z) + cccc3333 (s-3, 2026-12-05T06:00:00Z)"
            ) in text.stdout, text.stdout

    # lane-b alone: nothing to act on. Its old armings are counted, not
    # grouped, and the exit code says so.
    alone, alone_data = _json([projects / "lane-b"])
    assert _workspace(alone_data, "lane-b")["groups"] == [], alone_data
    assert alone_data["anomalies"] == 0, alone_data
    assert alone.returncode == 0, alone.returncode
    alone_text = _run([projects / "lane-b"])
    assert ("  note: 2 armed recurring cron(s) before the window, in no group "
            "(--window 0 groups them)") in alone_text.stdout, alone_text.stdout

    # The whole journal behind the flag: every arming is grouped, and the
    # exit code follows what is shown.
    whole, whole_data = _json(["--projects-dir", projects, "--window", "0"])
    assert whole_data["window_hours"] == 0, whole_data["window_hours"]
    assert [[m["id"] for m in g["members"]]
            for g in _workspace(whole_data, "lane-a")["groups"]] == [
        ["aaaa1111", "bbbb2222", "cccc3333"]], whole_data
    assert [[m["id"] for m in g["members"]]
            for g in _workspace(whole_data, "lane-b")["groups"]] == [
        ["dddd4444", "eeee5555"]], whole_data
    assert whole_data["anomalies"] == 2, whole_data
    assert whole.returncode == 1, whole.returncode


def _pin_group_window_ends_at_as_of(root):
    # The window must end at the instant the roster is read at, never at
    # the newest arming of the workspace it measures (#1479's second
    # hole, found in this very file before review). A pair armed months
    # ago is history: armed, in no group, exit 0.
    projects = pathlib.Path(root) / "projects"
    expression = "11,41 * * * *"
    # lane-a: the shape po-2025 measured on the hub seat -- two armings
    # months old, both far before AS_OF (48 h of it at most).
    _write(projects / "lane-a" / "s-1.jsonl",
           _arm("call_1", "aaaa1111", expression, "2026-06-10T04:00:00Z")
           + [_queue("2026-12-05T11:59:00Z")])
    _write(projects / "lane-a" / "s-2.jsonl",
           _arm("call_2", "bbbb2222", expression, "2026-06-11T04:00:00Z")
           + [_queue("2026-12-05T11:59:00Z")])
    # lane-b: a live pair 7 h and 6 h before AS_OF -- the split brain
    # this reader exists to name, still named.
    _write(projects / "lane-b" / "s-3.jsonl",
           _arm("call_3", "cccc3333", expression, "2026-12-05T05:00:00Z")
           + [_queue("2026-12-05T11:59:00Z")])
    _write(projects / "lane-b" / "s-4.jsonl",
           _arm("call_4", "dddd4444", expression, "2026-12-05T06:00:00Z")
           + [_queue("2026-12-05T11:59:00Z")])

    done, data = _json(["--projects-dir", projects])
    lane_a, lane_b = _workspace(data, "lane-a"), _workspace(data, "lane-b")
    assert lane_a["groups"] == [], lane_a["groups"]
    assert lane_a["armed_before_window"] == 2, (
        lane_a["armed_before_window"])
    assert [[m["id"] for m in g["members"]] for g in lane_b["groups"]] == [
        ["cccc3333", "dddd4444"]], lane_b["groups"]
    assert data["anomalies"] == 1, data
    assert done.returncode == 1, done.returncode

    # lane-a alone: nothing to act on.
    alone, alone_data = _json([projects / "lane-a"])
    assert _workspace(alone_data, "lane-a")["groups"] == [], alone_data
    assert alone_data["anomalies"] == 0, alone_data
    assert alone.returncode == 0, alone.returncode

    # The header names the anchor the window works from.
    text = _run(["--projects-dir", projects])
    assert ("window: 48 h ending at 2026-12-05T12:00:00Z (--as-of)"
            ) in text.stdout, text.stdout
    assert "2026-06-10T04:00:00Z" in text.stdout, text.stdout


def _pin_armed_is_the_word(root):
    # The section says what it measures (#1485): a cron in the journal is
    # ARMED and not cancelled. `live` promised a liveness no transcript has.
    projects = pathlib.Path(root) / "projects"
    _write(projects / "lane-a" / "s-1.jsonl",
           _arm("call_1", "aaaa1111", "5 * * * *", "2026-12-05T04:00:00Z")
           + [_queue("2026-12-05T11:59:00Z")])  # alive (#1509)
    done, data = _json(["--projects-dir", projects])
    ws = _workspace(data)
    assert "live" not in ws, sorted(ws)
    assert "duplicates" not in ws, sorted(ws)
    assert "groups" in ws and "fired" in ws, sorted(ws)
    assert [c["id"] for c in ws["armed"]] == ["aaaa1111"], ws["armed"]
    assert '"armed"' in done.stdout and '"live"' not in done.stdout
    text = _run(["--projects-dir", projects])
    assert ("  armed   aaaa1111  5 * * * *  armed 2026-12-05T04:00:00Z"
            "  session s-1") in text.stdout, text.stdout
    assert not any(line.startswith("  live")
                   for line in text.stdout.splitlines()), text.stdout
    assert "1 armed cron(s)" in text.stdout, text.stdout
    assert "never alive" in text.stdout, text.stdout


def _pin_replayed_result_counts_once(root):
    projects = pathlib.Path(root) / "projects"
    lines = _arm("call_1", "aaaa1111", "5 * * * *", "2026-12-05T04:00:00Z")
    cancel = _cancel("call_2", "aaaa1111", "2026-12-05T05:00:00Z")
    # The deletion's RESULT line is in the transcript twice. Whatever writes
    # a line twice, the roster journals the deletion once.
    lines += cancel + [cancel[1], cancel[1]]
    _write(projects / "lane-a" / "s-1.jsonl", lines)
    done, data = _json(["--projects-dir", projects])
    ws = _workspace(data)
    assert ws["armed"] == [], ws["armed"]
    assert [d["id"] for d in ws["deletions"]] == ["aaaa1111"], ws["deletions"]
    text = _run(["--projects-dir", projects])
    assert text.stdout.count("  deleted aaaa1111") == 1, text.stdout


def _pin_crash_exits_2_not_1(root):
    # A line no JSON reader survives: 5 000 nested arrays, carrying a cron
    # needle so that the reader does parse it. Before #1485 the reader exited
    # 1 -- the anomaly code -- with a traceback.
    projects = pathlib.Path(root) / "projects"
    # Deep OBJECTS, not arrays: the JSON scanner walks arrays iteratively but
    # recurses into objects (measured: 20 000 deep raises RecursionError).
    deep = ('{"type": "assistant", "name": "CronCreate", "message": '
            + '{"a": ' * 20000 + '1' + '}' * 20000 + '}')
    _write(projects / "lane-a" / "s-1.jsonl",
           _arm("call_1", "aaaa1111", "5 * * * *", "2026-12-05T04:00:00Z")
           + [deep])
    for args in (["--projects-dir", projects],
                 ["--projects-dir", projects, "--json"]):
        done = _run(args)
        assert done.returncode == 2, (done.returncode, done.stderr[-400:])
        assert done.stdout.strip() == "", done.stdout
        assert "Traceback" not in done.stderr, done.stderr
        # One line, naming the error and saying it is not an anomaly.
        assert len(done.stderr.strip().splitlines()) == 1, done.stderr
        assert "RecursionError" in done.stderr, done.stderr
        assert "not an anomaly" in done.stderr, done.stderr


def _pin_as_of_and_window_are_validated(root):
    projects = pathlib.Path(root) / "projects"
    _write(projects / "lane-a" / "s-1.jsonl",
           _arm("call_1", "aaaa1111", "5 * * * *", "2026-12-05T04:00:00Z"))
    for option, bad in (("--as-of", "yesterday"),
                        ("--as-of", "2026-13-45T00:00:00Z"),
                        ("--window", "two"), ("--window", "-5"),
                        ("--window", "nan"), ("--window", "inf")):
        done = _run(["--projects-dir", projects, option, bad], as_of=None)
        assert done.returncode == 2, (option, bad, done.returncode)
        assert done.stdout.strip() == "", (option, bad, done.stdout)
        assert "Traceback" not in done.stderr, done.stderr
        # An input error is ONE line naming the option, and a code.
        assert len(done.stderr.strip().splitlines()) == 1, done.stderr
        assert option in done.stderr, done.stderr
    done, data = _json(["--projects-dir", projects, "--as-of",
                        "2026-12-05T11:00:00Z", "--window", "168"], as_of=None)
    assert data["as_of"] == "2026-12-05T11:00:00Z", data["as_of"]
    assert data["window_hours"] == 168, data["window_hours"]


def _pin_silence_retires_a_dead_carrier(root):
    """#1509: a recurring cron whose session went quiet leaves the anomalies.

    One expression, two sessions: s-dead armed it and its transcript stops;
    s-live armed it an hour later and is still writing. Without the rule the
    two ids are one GROUP (exit 1). With it, s-dead is retired as
    `armed (session silent since ...)` and there is nothing to group.
    A third session, quiet for HALF a period, stays a live holder.
    """
    projects = pathlib.Path(root) / "projects"
    expression = "11 * * * *"          # hourly: dead is 36 h quiet
    _write(projects / "lane-a" / "s-dead.jsonl",
           _arm("call_1", "dead1111", expression, "2026-12-04T00:00:00Z"))
    fresh = _arm("call_2", "live2222", expression, "2026-12-05T11:00:00Z")
    fresh.append(_queue("2026-12-05T11:59:00Z"))   # still writing
    _write(projects / "lane-a" / "s-live.jsonl", fresh)
    # Quiet for an hour on a 2-hour expression: its next tick is 12:37Z.
    half = _arm("call_3", "warm3333", "37 */2 * * *", "2026-12-05T04:00:00Z")
    half.append(_queue("2026-12-05T11:00:00Z"))    # before its 12:37Z tick
    _write(projects / "lane-b" / "s-warm.jsonl", half)

    done, data = _json(["--projects-dir", projects])
    lane_a = _workspace(data)
    by_id = {cron["id"]: cron for cron in lane_a["armed"]}
    assert by_id["dead1111"]["silent_since"] == "2026-12-04T00:00:00Z", by_id
    assert by_id["live2222"]["silent_since"] is None, by_id
    assert lane_a["retired_silent"] == 1, lane_a["retired_silent"]
    # The pair is NOT a split brain: one of the two provably never fired.
    assert lane_a["groups"] == [], lane_a["groups"]
    assert data["anomalies"] == 0, data
    assert done.returncode == 0, (done.returncode, done.stderr)

    lane_b = _workspace(data, "lane-b")
    assert lane_b["armed"][0]["silent_since"] is None, lane_b["armed"]
    assert lane_b["retired_silent"] == 0, lane_b

    text = _run(["--projects-dir", projects])
    assert text.returncode == 0, (text.returncode, text.stdout)
    assert "1 recurring cron(s) retired from the anomaly count" in text.stdout
    assert ("  armed   dead1111  %s  armed 2026-12-04T00:00:00Z  session "
            "s-dead  (session silent since 2026-12-04T00:00:00Z)"
            % expression) in text.stdout, text.stdout
    armed_lines = [line for line in text.stdout.splitlines()
                   if line.startswith("  armed   ")]
    assert not any("warm3333" in line and "silent since" in line
                   for line in armed_lines), text.stdout


def _pin_silence_never_retires_a_one_shot(root):
    """#1509: a one-shot's fire time decides; silence never retires it."""
    projects = pathlib.Path(root) / "projects"
    # Due AFTER AS_OF (20:00Z), armed 8 h earlier: silent, still armed.
    lines = _arm("call_1", "once4444", "0 20 * * *", "2026-12-05T04:00:00Z",
                 recurring=False)
    _write(projects / "lane-a" / "s-1.jsonl", lines)
    done, data = _json(["--projects-dir", projects])
    ws = _workspace(data)
    assert [cron["id"] for cron in ws["armed"]] == ["once4444"], ws["armed"]
    assert ws["armed"][0]["recurring"] is False, ws["armed"]
    assert ws["armed"][0]["silent_since"] is None, ws["armed"]
    assert ws["retired_silent"] == 0, ws["retired_silent"]
    assert data["anomalies"] == 0, data


def _pin_silence_reads_lines_not_mtime(root):
    """#1509: the last write is the transcript's OWN lines, never its mtime.

    Both directions: a transcript whose lines are old but whose mtime is
    fresh (the copied corpus) is still silent; one whose lines are fresh but
    whose mtime is old is not.
    """
    projects = pathlib.Path(root) / "projects"
    expression = "11 * * * *"
    stale = projects / "lane-a" / "s-copied.jsonl"
    _write(stale, _arm("call_1", "copy5555", expression,
                       "2026-12-02T00:00:00Z"))
    fresh = projects / "lane-b" / "s-replayed.jsonl"
    # Its own tick is due at 11:11Z: written at 11:59Z, it is alive (#1529
    # reads the NEXT tick, so a line before that tick would be silent).
    _write(fresh, _arm("call_2", "warm6666", expression,
                       "2026-12-05T11:00:00Z")
           + [_queue("2026-12-05T11:59:00Z")])

    def stamp(when):
        return datetime.strptime(when, "%Y-%m-%dT%H:%M:%SZ").replace(
            tzinfo=timezone.utc).timestamp()

    # The copied corpus: mtime at AS_OF, lines from three days before.
    os.utime(stale, (stamp(AS_OF), stamp(AS_OF)))
    # The replayed one: mtime three days old, lines from an hour ago.
    os.utime(fresh, (stamp("2026-12-02T00:00:00Z"),
                     stamp("2026-12-02T00:00:00Z")))
    done, data = _json(["--projects-dir", projects])
    lane_a = _workspace(data)
    assert lane_a["armed"][0]["silent_since"] == "2026-12-02T00:00:00Z", lane_a
    assert lane_a["retired_silent"] == 1, lane_a
    lane_b = _workspace(data, "lane-b")
    assert lane_b["armed"][0]["silent_since"] is None, lane_b
    assert lane_b["retired_silent"] == 0, lane_b


def _pin_silence_reads_the_next_tick_not_a_period(root):
    """#1529: an IRREGULAR expression is judged by its NEXT tick.

    The probe of po-2025's review: `0 9,17 * * 1-5` is 8 h apart on a
    workday and 64 h across the weekend. A carrier that fired Friday
    09:00 and 17:00 and is quiet on Saturday has nothing to fire until
    Monday 09:00: it is armed, and its same-expression twin is a real
    split brain. A rule that added a measured PERIOD to the last write
    retired it on every Saturday and turned that split brain into exit 0.
    """
    projects = pathlib.Path(root) / "projects"
    expression = "0 9,17 * * 1-5"
    weekend = _arm("call_1", "week1111", expression, "2026-12-04T08:00:00Z")
    weekend.append(_queue("2026-12-04T09:00:00Z"))   # fired both Friday ticks
    weekend.append(_queue("2026-12-04T17:00:00Z"))   # nothing due till Monday
    _write(projects / "lane-a" / "s-weekend.jsonl", weekend)
    twin = _arm("call_2", "twin2222", expression, "2026-12-04T10:00:00Z")
    twin.append(_queue("2026-12-05T11:59:00Z"))      # alive, as its own probe
    _write(projects / "lane-a" / "s-twin.jsonl", twin)

    done, data = _json(["--projects-dir", projects])
    ws = _workspace(data)
    by_id = {cron["id"]: cron for cron in ws["armed"]}
    assert by_id["week1111"]["silent_since"] is None, ws["armed"]
    assert by_id["twin2222"]["silent_since"] is None, ws["armed"]
    assert ws["retired_silent"] == 0, ws["retired_silent"]
    # Both armings are provably between two ticks: the group is real and
    # stays the anomaly (the old rule hid it behind a false silence).
    assert [sorted(member["id"] for member in group["members"])
            for group in ws["groups"]] == [["twin2222", "week1111"]], (
                ws["groups"])
    assert data["anomalies"] == 1, data
    assert done.returncode == 1, (done.returncode, done.stderr)

    text = _run(["--projects-dir", projects])
    assert text.returncode == 1, (text.returncode, text.stdout)
    armed_lines = [line for line in text.stdout.splitlines()
                   if line.startswith("  armed   ")]
    assert not any("silent since" in line for line in armed_lines), (
        text.stdout)
    assert "silence: 0 recurring cron(s) retired" in text.stdout, text.stdout

    # A transcript that REWINDS: its last stamp predates its arming (the
    # reader assumes no line order, so it anchors on the LATER of the two).
    # Anchored on the last write alone, the tick it would ask for (09:11Z)
    # already passed, and a cron armed at 10:00Z reads silent at 10:20Z.
    rewind = pathlib.Path(root) / "rewind"
    lines = _arm("call_8", "rewind88", "11 * * * *",
                 "2026-12-05T10:00:00Z")
    lines.append(_queue("2026-12-05T09:00:00Z"))
    _write(rewind / "lane-a" / "s-1.jsonl", lines)
    done, data = _json(["--projects-dir", rewind],
                       as_of="2026-12-05T10:20:00Z")
    ws = _workspace(data)
    assert ws["armed"][0]["silent_since"] is None, ws["armed"]
    assert ws["retired_silent"] == 0, ws["retired_silent"]
    assert data["anomalies"] == 0, data
    assert done.returncode == 0, (done.returncode, done.stderr)


# --------------------------------------------------------------------------
# Mutation proofs. Each mutation is applied to a COPY of the script; the pin
# is replayed against the copy and must turn red; the original is proven
# byte-identical afterwards (sha256), and reverting the mutation on the copy
# is proven to reproduce the original bytes.
# --------------------------------------------------------------------------

MUTANT_DUMP_EVERY_BLOCK = (
    "            for block in content:\n"
    "                if not isinstance(block, dict):\n"
    "                    continue",
    "            for block in content:\n"
    "                print('BLOCK', json.dumps(block, ensure_ascii=False))\n"
    "                if not isinstance(block, dict):\n"
    "                    continue",
)

MUTANT_TEXT_ID_ONLY = (
    "                cron_id = _structured_id(record)",
    "                cron_id = None  # MUTANT: the structured id is ignored",
)

MUTANT_CANCELLED_COUNTED_ALIVE = (
    "_at_or_after(deletion, last)",
    "False  # MUTANT: a cancelled job stays armed",
)

MUTANT_SILENCE_NEVER_RETIRES = (
    "        if next_tick + offset < as_of:",
    "        if False:  # MUTANT: silence never retires",
)

# The decision the review of #1529 named: a measured PERIOD plus the offset.
# On `0 9,17 * * 1-5` the first gap is 8 h and the weekend gap 64 h, so a
# carrier between two ticks is retired and its split brain reads as exit 0.
MUTANT_SILENCE_ANCHORED_ON_LAST_WRITE = (
    "        anchor = max(last_write, cron[\"_dt\"])",
    "        anchor = last_write",
)

MUTANT_SILENCE_BY_PERIOD = (
    "        anchor = max(last_write, cron[\"_dt\"])\n"
    "        next_tick = _next_match(cron[\"expression\"], anchor, zone)\n"
    "        if next_tick is None:\n"
    "            continue\n"
    "        period = _period(cron[\"expression\"], cron[\"_dt\"], zone)\n"
    "        if period is None:\n"
    "            continue\n"
    "        offset = timedelta(seconds=min(period / 2.0, 1800.0))\n"
    "        if next_tick + offset < as_of:",
    "        period = _period(cron[\"expression\"], cron[\"_dt\"], zone)\n"
    "        if period is None:\n"
    "            continue\n"
    "        limit = timedelta(seconds=period + min(period / 2.0, 1800.0))\n"
    "        if as_of - last_write > limit:",
)


def _assert_mutant_killed(tmp_path, tag, anchor, replacement, pin):
    """`pin` is green on the original, red on the mutant, and the original
    is restored to the byte."""
    tmp_path = pathlib.Path(tmp_path)
    pin(tmp_path / (tag + "-control"))          # the pin is alive: control

    original = _SCRIPT.read_bytes()
    before = hashlib.sha256(original).hexdigest()
    text = original.decode("utf-8")
    assert text.count(anchor) == 1, (
        "the mutation anchor must appear exactly once, found %d"
        % text.count(anchor))
    mutant = tmp_path / (tag + "-mutant.py")
    mutant.write_bytes(text.replace(anchor, replacement).encode("utf-8"))

    global _TARGET
    saved = _TARGET
    _TARGET = mutant
    try:
        pin(tmp_path / (tag + "-mutant"))
    except AssertionError:
        pass
    else:
        raise AssertionError("mutant %s SURVIVED pin %s"
                             % (tag, pin.__name__))
    finally:
        _TARGET = saved

    after = hashlib.sha256(_SCRIPT.read_bytes()).hexdigest()
    assert after == before, "the original script changed during the replay"
    reverted = mutant.read_bytes().decode("utf-8").replace(replacement,
                                                            anchor)
    assert reverted.encode("utf-8") == _SCRIPT.read_bytes(), (
        "the mutant is not the original plus its anchor")
    return before


def _mutant_a(tmp_path):
    digest = _assert_mutant_killed(tmp_path, "dump-every-block",
                                   *MUTANT_DUMP_EVERY_BLOCK,
                                   pin=_pin_non_disclosure)
    print("     mutant A (every block dumped) -> pin non-disclosure RED; "
          "original sha256 %s" % digest[:16])


def _mutant_p(tmp_path):
    digest = _assert_mutant_killed(
        tmp_path, "silence-never-retires", *MUTANT_SILENCE_NEVER_RETIRES,
        pin=_pin_silence_retires_a_dead_carrier)
    print("     mutant P (silence test removed) -> pin silence RED; "
          "original sha256 %s" % digest[:16])


def _mutant_q(tmp_path):
    digest = _assert_mutant_killed(
        tmp_path, "silence-by-period", *MUTANT_SILENCE_BY_PERIOD,
        pin=_pin_silence_reads_the_next_tick_not_a_period)
    print("     mutant Q (silence by measured period) -> pin next-tick RED; "
          "original sha256 %s" % digest[:16])


def _mutant_r(tmp_path):
    digest = _assert_mutant_killed(
        tmp_path, "silence-anchored-on-last-write",
        *MUTANT_SILENCE_ANCHORED_ON_LAST_WRITE,
        pin=_pin_silence_reads_the_next_tick_not_a_period)
    print("     mutant R (anchor on the last write alone) -> pin next-tick "
          "RED; original sha256 %s" % digest[:16])


def _mutant_b(tmp_path):
    digest = _assert_mutant_killed(tmp_path, "text-id-only",
                                   *MUTANT_TEXT_ID_ONLY,
                                   pin=_pin_structured_id_is_primary)
    print("     mutant B (structured id ignored) -> pin structured-id RED; "
          "original sha256 %s" % digest[:16])


def _mutant_c(tmp_path):
    digest = _assert_mutant_killed(tmp_path, "cancelled-alive",
                                   *MUTANT_CANCELLED_COUNTED_ALIVE,
                                   pin=_pin_arm_delete_rearm)
    digest_bis = _assert_mutant_killed(
        tmp_path, "cancelled-alive-duplicate",
        *MUTANT_CANCELLED_COUNTED_ALIVE, pin=_pin_resolved_duplicate_retires)
    assert digest_bis == digest
    print("     mutant C (cancelled job kept armed) -> pins "
          "arm-delete-rearm and resolved-duplicate RED; original sha256 %s"
          % digest[:16])


MUTANT_FIRED_ONE_SHOT_STAYS_ARMED = (
    "            if due is not None and as_of is not None and due < as_of:",
    "            if False:  # MUTANT: a fired one-shot is never retired")

MUTANT_WINDOW_IGNORED = (
    "        return (moment <= as_of\n"
    "                and as_of - moment <= timedelta(hours=window_hours))",
    "        return True  # MUTANT: the window is ignored")

MUTANT_WINDOW_ANCHORED_ON_HISTORY = (
    "        return (moment <= as_of\n"
    "                and as_of - moment <= timedelta(hours=window_hours))",
    "        return (newest is not None\n"
    "                and newest[\"dt\"] - moment <= timedelta(hours=window_hours))"
    "  # MUTANT: the window ends at the newest arming again")

MUTANT_CLOCK_IGNORED = (
    "    return wall.replace(tzinfo=zone or _host_zone(wall))"
    ".astimezone(timezone.utc)",
    "    return wall.replace(tzinfo=timezone.utc)"
    "  # MUTANT: the wall time is read as UTC")
MUTANT_INSTANT_ON_UTC_WALL = (
    "    wall = moment.astimezone(zone or _host_zone(moment))",
    "    wall = moment.astimezone(timezone.utc)"
    "  # MUTANT: the instant is projected on UTC's wall")

MUTANT_CLOCK_NOT_JOINED = (
    "def _one_token_clock(argv):\n",
    "def _one_token_clock(argv):\n"
    "    return list(argv)  # MUTANT: the two tokens are left to argparse\n")

MUTANT_NO_CRON_COUNTS_AGAIN = (
    "    return sum(len(ws[\"groups\"]) for ws in report.values())",
    "    return sum(len(ws[\"groups\"]) + len(ws[\"sessions_without_cron\"])\n"
    "               for ws in report.values())  # MUTANT")

MUTANT_ARMED_READS_LIVE = (
    "        \"armed\": armed,",
    "        \"live\": armed,  # MUTANT")

MUTANT_REPLAY_APPLIED_AGAIN = (
    "                if call_id in state[\"seen\"]:",
    "                if False:  # MUTANT: a replayed result is applied again")

MUTANT_UNPARSABLE_NOTE_NOT_A_FLOOR = (
    "                \"at least %d unparsable line(s) read (lines without a cron \"",
    "                \"%d unparsable line(s) read (lines without a cron \"  # MUTANT")

MUTANT_NO_GUARD = (
    "    sys.exit(_run_guarded())",
    "    sys.exit(main())  # MUTANT: a crash is exit 1 again")

MUTANT_DAY_RULE_IS_AND = (
    "            if ((on_month_day or on_weekday) if either_day",
    "            if ((on_month_day and on_weekday) if either_day  # MUTANT")


def _mutant_d(tmp_path):
    digest = _assert_mutant_killed(
        tmp_path, "fired-one-shot-armed", *MUTANT_FIRED_ONE_SHOT_STAYS_ARMED,
        pin=_pin_fired_one_shot_retires)
    print("     mutant D (a fired one-shot never retired) -> pin "
          "fired-one-shot-retires RED; original sha256 %s" % digest[:16])


def _mutant_e(tmp_path):
    digest = _assert_mutant_killed(
        tmp_path, "window-ignored", *MUTANT_WINDOW_IGNORED,
        pin=_pin_group_needs_the_window)
    print("     mutant E (the window ignored) -> pin group-needs-the-window "
          "RED; original sha256 %s" % digest[:16])


def _mutant_l(tmp_path):
    digest = _assert_mutant_killed(
        tmp_path, "window-anchored-on-history",
        *MUTANT_WINDOW_ANCHORED_ON_HISTORY,
        pin=_pin_group_window_ends_at_as_of)
    print("     mutant L (the window ends at the newest arming again) -> "
          "pin group-window-ends-at-as-of RED; original sha256 %s"
          % digest[:16])


def _mutant_m(tmp_path):
    digest = _assert_mutant_killed(
        tmp_path, "clock-read-as-utc", *MUTANT_CLOCK_IGNORED,
        pin=_pin_expression_is_read_on_the_given_clock)
    print("     mutant M (a wall time is read as UTC) -> pin "
          "expression-is-read-on-the-given-clock RED; original sha256 %s"
          % digest[:16])


def _mutant_n(tmp_path):
    digest = _assert_mutant_killed(
        tmp_path, "instant-on-utc-wall", *MUTANT_INSTANT_ON_UTC_WALL,
        pin=_pin_expression_is_read_on_the_given_clock)
    print("     mutant N (the instant is projected on UTC's wall) -> pin "
          "expression-is-read-on-the-given-clock RED; original sha256 %s"
          % digest[:16])


def _mutant_o(tmp_path):
    digest = _assert_mutant_killed(
        tmp_path, "clock-not-joined", *MUTANT_CLOCK_NOT_JOINED,
        pin=_pin_a_clock_it_cannot_read_is_an_input_error)
    print("     mutant O (the clock's two tokens are left to argparse) -> "
          "pin a-clock-it-cannot-read RED; original sha256 %s" % digest[:16])


def _mutant_f(tmp_path):
    digest = _assert_mutant_killed(
        tmp_path, "no-cron-counts-again", *MUTANT_NO_CRON_COUNTS_AGAIN,
        pin=_pin_session_without_cron)
    print("     mutant F (sessions without a cron counted again) -> pin "
          "session-without-cron RED; original sha256 %s" % digest[:16])


def _mutant_g(tmp_path):
    digest = _assert_mutant_killed(
        tmp_path, "armed-reads-live", *MUTANT_ARMED_READS_LIVE,
        pin=_pin_armed_is_the_word)
    print("     mutant G (the section reads live again) -> pin "
          "armed-is-the-word RED; original sha256 %s" % digest[:16])


def _mutant_h(tmp_path):
    digest = _assert_mutant_killed(
        tmp_path, "replayed-result-applied-again", *MUTANT_REPLAY_APPLIED_AGAIN,
        pin=_pin_replayed_result_counts_once)
    print("     mutant H (a replayed result applied again) -> pin "
          "replayed-result-counts-once RED; original sha256 %s" % digest[:16])


def _mutant_i(tmp_path):
    digest = _assert_mutant_killed(
        tmp_path, "unparsable-note-not-a-floor",
        *MUTANT_UNPARSABLE_NOTE_NOT_A_FLOOR,
        pin=_pin_non_json_line_is_tolerated)
    print("     mutant I (the note drops its floor) -> pin "
          "non-json-line-is-tolerated RED; original sha256 %s" % digest[:16])


def _mutant_j(tmp_path):
    digest = _assert_mutant_killed(
        tmp_path, "no-guard", *MUTANT_NO_GUARD,
        pin=_pin_crash_exits_2_not_1)
    print("     mutant J (no guard) -> pin crash-exits-2-not-1 RED; "
          "original sha256 %s" % digest[:16])


def _mutant_k(tmp_path):
    digest = _assert_mutant_killed(
        tmp_path, "day-rule-is-and", *MUTANT_DAY_RULE_IS_AND,
        pin=_pin_fire_time_follows_the_expression)
    print("     mutant K (day of month AND day of week) -> pin "
          "fire-time-follows-the-expression RED; original sha256 %s"
          % digest[:16])


# --------------------------------------------------------------------------
# The pytest entry points: one per pin, each on pytest's own tmp_path.
# --------------------------------------------------------------------------

def test_arm_delete_rearm(tmp_path):
    _pin_arm_delete_rearm(tmp_path)


def test_group_is_one_line_with_its_ids(tmp_path):
    _pin_group_is_one_line_with_its_ids(tmp_path)


def test_resolved_duplicate_retires(tmp_path):
    _pin_resolved_duplicate_retires(tmp_path)


def test_session_without_cron_is_information(tmp_path):
    _pin_session_without_cron(tmp_path)


def test_orphan_result_is_counted_not_applied(tmp_path):
    _pin_orphan_result_is_counted_not_applied(tmp_path)


def test_non_json_line_is_tolerated(tmp_path):
    _pin_non_json_line_is_tolerated(tmp_path)


def test_naive_timestamp_is_utc(tmp_path):
    _pin_naive_timestamp_is_utc(tmp_path)


def test_structured_id_is_primary(tmp_path):
    _pin_structured_id_is_primary(tmp_path)


def test_one_shot_is_not_paired(tmp_path):
    _pin_one_shot_is_not_paired(tmp_path)


def test_different_cadences_are_not_a_duplicate(tmp_path):
    _pin_different_cadences_are_not_a_duplicate(tmp_path)


def test_non_disclosure(tmp_path):
    _pin_non_disclosure(tmp_path)


def test_input_errors_exit_2(tmp_path):
    _pin_input_errors_exit_2(tmp_path)


def test_arguments_agree(tmp_path):
    _pin_arguments_agree(tmp_path)


def test_a_bracketed_folder_is_a_folder(tmp_path):
    _pin_a_bracketed_folder_is_a_folder(tmp_path)


def test_compact_json_is_read(tmp_path):
    _pin_compact_json_is_read(tmp_path)


def test_text_and_json_agree(tmp_path):
    _pin_text_and_json_agree(tmp_path)


def test_silence_retires_a_dead_carrier(tmp_path):
    _pin_silence_retires_a_dead_carrier(tmp_path)


def test_silence_never_retires_a_one_shot(tmp_path):
    _pin_silence_never_retires_a_one_shot(tmp_path)


def test_silence_reads_lines_not_mtime(tmp_path):
    _pin_silence_reads_lines_not_mtime(tmp_path)


def test_silence_reads_the_next_tick_not_a_period(tmp_path):
    _pin_silence_reads_the_next_tick_not_a_period(tmp_path)


def test_mutant_p_silence_never_retires(tmp_path):
    _mutant_p(tmp_path)


def test_mutant_q_silence_by_period(tmp_path):
    _mutant_q(tmp_path)


def test_mutant_r_silence_anchored_on_last_write(tmp_path):
    _mutant_r(tmp_path)


def test_mutant_a_dumping_every_block_breaks_non_disclosure(tmp_path):
    _mutant_a(tmp_path)


def test_mutant_b_text_id_only_breaks_the_id_pin(tmp_path):
    _mutant_b(tmp_path)


def test_mutant_c_cancelled_counted_alive_breaks_liveness(tmp_path):
    _mutant_c(tmp_path)


def test_fired_one_shot_retires(tmp_path):
    _pin_fired_one_shot_retires(tmp_path)


def test_fire_time_follows_the_expression(tmp_path):
    _pin_fire_time_follows_the_expression(tmp_path)


def test_one_shot_fire_time_defaults_to_now(tmp_path):
    _pin_one_shot_fire_time_defaults_to_now(tmp_path)


def test_one_shot_without_a_fire_time_stays_armed(tmp_path):
    _pin_one_shot_without_a_fire_time_stays_armed(tmp_path)


def test_group_needs_the_window(tmp_path):
    _pin_group_needs_the_window(tmp_path)


def test_group_window_ends_at_as_of(tmp_path):
    _pin_group_window_ends_at_as_of(tmp_path)


def test_armed_is_the_word(tmp_path):
    _pin_armed_is_the_word(tmp_path)


def test_replayed_result_counts_once(tmp_path):
    _pin_replayed_result_counts_once(tmp_path)


def test_crash_exits_2_not_1(tmp_path):
    _pin_crash_exits_2_not_1(tmp_path)


def test_as_of_and_window_are_validated(tmp_path):
    _pin_as_of_and_window_are_validated(tmp_path)


def test_mutant_d_fired_one_shot_never_retired(tmp_path):
    _mutant_d(tmp_path)


def test_mutant_e_window_ignored(tmp_path):
    _mutant_e(tmp_path)


def test_mutant_l_window_anchored_on_history(tmp_path):
    _mutant_l(tmp_path)


def test_expression_is_read_on_the_given_clock(tmp_path):
    _pin_expression_is_read_on_the_given_clock(tmp_path)


def test_default_clock_is_this_hosts(tmp_path):
    _pin_default_clock_is_this_hosts(tmp_path)


def test_a_clock_it_cannot_read_is_an_input_error(tmp_path):
    _pin_a_clock_it_cannot_read_is_an_input_error(tmp_path)


def test_mutant_m_clock_ignored(tmp_path):
    _mutant_m(tmp_path)


def test_mutant_n_instant_on_utc_wall(tmp_path):
    _mutant_n(tmp_path)


def test_mutant_o_clock_not_joined(tmp_path):
    _mutant_o(tmp_path)


def test_mutant_f_no_cron_counts_again(tmp_path):
    _mutant_f(tmp_path)


def test_mutant_g_armed_reads_live(tmp_path):
    _mutant_g(tmp_path)


def test_mutant_h_replayed_result_applied_again(tmp_path):
    _mutant_h(tmp_path)


def test_mutant_i_unparsable_note_not_a_floor(tmp_path):
    _mutant_i(tmp_path)


def test_mutant_j_crash_exits_1_again(tmp_path):
    _mutant_j(tmp_path)


def test_mutant_k_day_rule_is_and(tmp_path):
    _mutant_k(tmp_path)


# --------------------------------------------------------------------------
# Standalone runner (no pytest): each pin gets a fresh temporary directory --
# the role of pytest's tmp_path -- and every failure is reported.
# --------------------------------------------------------------------------

PINS = (
    test_arm_delete_rearm,
    test_group_is_one_line_with_its_ids,
    test_resolved_duplicate_retires,
    test_session_without_cron_is_information,
    test_orphan_result_is_counted_not_applied,
    test_non_json_line_is_tolerated,
    test_naive_timestamp_is_utc,
    test_structured_id_is_primary,
    test_one_shot_is_not_paired,
    test_different_cadences_are_not_a_duplicate,
    test_non_disclosure,
    test_input_errors_exit_2,
    test_arguments_agree,
    test_a_bracketed_folder_is_a_folder,
    test_compact_json_is_read,
    test_text_and_json_agree,
    test_fired_one_shot_retires,
    test_fire_time_follows_the_expression,
    test_one_shot_fire_time_defaults_to_now,
    test_one_shot_without_a_fire_time_stays_armed,
    test_group_needs_the_window,
    test_group_window_ends_at_as_of,
    test_expression_is_read_on_the_given_clock,
    test_default_clock_is_this_hosts,
    test_a_clock_it_cannot_read_is_an_input_error,
    test_armed_is_the_word,
    test_replayed_result_counts_once,
    test_crash_exits_2_not_1,
    test_as_of_and_window_are_validated,
    test_silence_retires_a_dead_carrier,
    test_silence_never_retires_a_one_shot,
    test_silence_reads_lines_not_mtime,
    test_silence_reads_the_next_tick_not_a_period,
    test_mutant_a_dumping_every_block_breaks_non_disclosure,
    test_mutant_b_text_id_only_breaks_the_id_pin,
    test_mutant_c_cancelled_counted_alive_breaks_liveness,
    test_mutant_d_fired_one_shot_never_retired,
    test_mutant_e_window_ignored,
    test_mutant_f_no_cron_counts_again,
    test_mutant_g_armed_reads_live,
    test_mutant_h_replayed_result_applied_again,
    test_mutant_i_unparsable_note_not_a_floor,
    test_mutant_j_crash_exits_1_again,
    test_mutant_k_day_rule_is_and,
    test_mutant_l_window_anchored_on_history,
    test_mutant_p_silence_never_retires,
    test_mutant_q_silence_by_period,
    test_mutant_r_silence_anchored_on_last_write,
    test_mutant_m_clock_ignored,
    test_mutant_n_instant_on_utc_wall,
    test_mutant_o_clock_not_joined,
)


def main():
    failures = []
    for pin in PINS:
        root = pathlib.Path(tempfile.mkdtemp(prefix="lane-cron-roster-"))
        try:
            pin(root)
        except Exception as exc:  # report every pin, not only the first
            failures.append(pin.__name__)
            print("FAIL %s: %s: %s" % (pin.__name__, type(exc).__name__, exc))
            continue
        finally:
            shutil.rmtree(root, ignore_errors=True)
        print("ok   %s" % pin.__name__)
    print("test_lane_cron_roster: %d pin(s), %d failed"
          % (len(PINS), len(failures)))
    for name in failures:
        print("   FAILED %s" % name)
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
