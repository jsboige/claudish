#!/usr/bin/env python3
"""Pins for scripts/lane-cron-roster.py (#1480).

The roster journals a machine's crons from Claude Code transcripts. Three
properties are worth more than its section list, and each has a named mutant:

  * PRIVACY. The reader may run over every transcript of a seat, so a cron
    PROMPT or a user text must never reach stdout, in text mode as in JSON.
    Mutant A dumps every content block; the non-disclosure pin turns red.
  * THE STRUCTURED ID. `toolUseResult.id` is the primary source: the text
    prints `Scheduled one-shot task <id>` for a one-shot and a
    `<tool_use_error>` for a failed delete (measured on the 2026-12-05
    corpus: 109 and 9 traces). Mutant B reads only the text; the id pin turns
    red on a fixture whose text and structured id disagree.
  * LIVENESS. A `Cancelled job <id>` retires the arming; delete-then-re-arm is
    the everyday gesture, not a split brain. Mutant C keeps a cancelled job
    armed; the arm/delete/re-arm pin and the resolved-duplicate pin turn red.

Every fixture is synthetic, written under the directory each pin is given
(pytest's `tmp_path`, a fresh temporary directory standalone). No transcript
content of a real seat enters this file; the workspace labels are `lane-a`
and `lane-b`.

Run standalone (no pytest needed):
    python -I scripts/tests/test_lane_cron_roster.py
Or under pytest:
    python -m pytest scripts/tests/test_lane_cron_roster.py -q
"""

import hashlib
import json
import os
import pathlib
import shutil
import subprocess
import sys
import tempfile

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


def _run(args):
    return subprocess.run(
        [sys.executable, "-I", str(_TARGET)] + [str(a) for a in args],
        capture_output=True, encoding="utf-8", errors="replace")


def _json(args):
    done = _run(list(args) + ["--json"])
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
    _write(projects / "lane-a" / "s-1.jsonl", lines)

    done, data = _json(["--projects-dir", projects])
    ws = _workspace(data)
    assert [c["id"] for c in ws["live"]] == ["cccc3333"], ws["live"]
    assert ws["live"][0]["session"] == "s-1", ws["live"]
    assert [d["id"] for d in ws["deletions"]] == ["aaaa1111"], ws["deletions"]
    assert ws["duplicates"] == [], ws["duplicates"]
    assert ws["sessions_without_cron"] == [], ws["sessions_without_cron"]
    assert data["anomalies"] == 0, data
    assert done.returncode == 0, done.returncode

    text = _run(["--projects-dir", projects])
    assert text.returncode == 0, text.returncode
    assert ("  live    cccc3333  */15 * * * *  armed 2026-12-05T06:00:00Z"
            "  session s-1") in text.stdout, text.stdout
    assert "  deleted aaaa1111  at 2026-12-05T05:00:00Z  session s-1" \
        in text.stdout, text.stdout
    assert "DUPLICATE" not in text.stdout, text.stdout
    assert "NO-CRON" not in text.stdout, text.stdout


def _pin_duplicate_is_one_line_per_pair(root):
    projects = pathlib.Path(root) / "projects"
    expression = "11,41 * * * *"
    for index, cron_id in enumerate(("a1a1a1a1", "b2b2b2b2", "c3c3c3c3"), 1):
        _write(projects / "lane-a" / ("s-%d.jsonl" % index),
               _arm("call_%d" % index, cron_id, expression,
                    "2026-12-05T0%d:00:00Z" % index))
    done, data = _json(["--projects-dir", projects])
    ws = _workspace(data)
    assert len(ws["live"]) == 3, ws["live"]
    pairs = sorted(tuple(d["ids"]) for d in ws["duplicates"])
    assert pairs == [("a1a1a1a1", "b2b2b2b2"), ("a1a1a1a1", "c3c3c3c3"),
                     ("b2b2b2b2", "c3c3c3c3")], pairs
    assert all(d["expression"] == expression for d in ws["duplicates"])
    assert data["anomalies"] == 3, data
    assert done.returncode == 1, done.returncode

    text = _run(["--projects-dir", projects])
    assert text.returncode == 1, text.returncode
    duplicate_lines = [line for line in text.stdout.splitlines()
                       if "DUPLICATE" in line]
    assert len(duplicate_lines) == 3, text.stdout
    for a, b in pairs:
        assert any(a in line and b in line for line in duplicate_lines), (
            a, b, duplicate_lines)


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
    assert [c["id"] for c in ws["live"]] == ["bbbb2222"], ws["live"]
    assert ws["duplicates"] == [], ws["duplicates"]
    # s-1 armed and deleted: it works and holds no live cron now. That is the
    # fourth section of the roster, not a duplicate.
    assert [s["session"] for s in ws["sessions_without_cron"]] == ["s-1"], (
        ws["sessions_without_cron"])
    assert data["anomalies"] == 1, data
    assert done.returncode == 1, done.returncode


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
    assert data["anomalies"] == 3, data
    assert done.returncode == 1, done.returncode
    text = _run(["--projects-dir", projects])
    assert text.returncode == 1, text.returncode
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
    assert [c["id"] for c in ws["live"]] == ["aaaa1111"], ws["live"]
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
    _write(projects / "lane-a" / "s-1.jsonl", lines)
    done, data = _json(["--projects-dir", projects])
    ws = _workspace(data)
    assert ws["bad_lines"] == 1, ws["bad_lines"]
    assert ws["live"] == [], ws["live"]
    assert [d["id"] for d in ws["deletions"]] == ["aaaa1111"], ws["deletions"]
    assert done.returncode == 1, done.returncode  # s-1 works, holds nothing
    text = _run(["--projects-dir", projects])
    assert "Traceback" not in text.stderr, text.stderr
    assert "1 unparsable line(s)" in text.stdout, text.stdout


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
    assert ws["live"] == [], ws["live"]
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
    live = {c["id"]: c for c in ws["live"]}
    assert set(live) == {"struct02", "oneshot3", "wired0004"}, live
    assert live["struct02"]["expression"] == "27 */4 * * *", live["struct02"]
    assert live["struct02"]["recurring"] is True, live["struct02"]
    assert live["oneshot3"]["recurring"] is False, live["oneshot3"]
    assert live["wired0004"]["expression"] == "7 */6 * * *", live["wired0004"]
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
    assert [c["id"] for c in ws["live"]] == ["aaaa1111", "bbbb2222"], (
        ws["live"])
    assert [c["recurring"] for c in ws["live"]] == [True, False], ws["live"]
    assert ws["duplicates"] == [], ws["duplicates"]
    assert data["anomalies"] == 0, data
    assert done.returncode == 0, done.returncode
    text = _run(["--projects-dir", projects])
    assert text.stdout.count("(one-shot)") == 1, text.stdout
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
    assert len(ws["live"]) == 2, ws["live"]
    assert ws["duplicates"] == [], ws["duplicates"]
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
    assert "  live    feed0001  7 */6 * * *  armed 2026-12-05T04:00:00.100Z" \
        in text.stdout, text.stdout
    assert text.returncode == 0, text.returncode

    done, data = _json(["--projects-dir", projects])
    for marker in MARKERS:
        assert marker not in done.stdout, (marker, done.stdout)
        assert marker not in done.stderr, (marker, done.stderr)
    assert '"prompt"' not in done.stdout, done.stdout
    assert [c["id"] for c in _workspace(data)["live"]] == ["feed0001"], data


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
    ids = [c["id"] for ws in explicit["workspaces"] for c in ws["live"]]
    assert ids == ["aaaa1111", "bbbb2222"], ids

    # The projects root as a positional directory: the same roster.
    _, positional = _json([projects])
    assert positional == explicit, positional
    # One project dir, then one transcript file: workspace lane-a only.
    for args in ([projects / "lane-a"], [projects / "lane-a" / "s-1.jsonl"]):
        _, single = _json(args)
        labels = [ws["workspace"] for ws in single["workspaces"]]
        assert labels == ["lane-a"], (args, labels)
        ids = [c["id"] for c in single["workspaces"][0]["live"]]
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
        ids = [c["id"] for c in data["workspaces"][0]["live"]]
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
    assert ws["live"] == [], ws["live"]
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
    assert done.returncode == 1, done.returncode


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
    assert [c["id"] for c in ws["live"]] == ["cccc3333"], ws["live"]
    assert "  live    cccc3333" in text.stdout, text.stdout
    assert "  deleted aaaa1111" in text.stdout, text.stdout
    assert ("anomalies: %d" % data["anomalies"]) in text.stdout, text.stdout
    again = _run(["--projects-dir", projects])
    assert again.stdout == text.stdout, "the roster is not deterministic"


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


# --------------------------------------------------------------------------
# The pytest entry points: one per pin, each on pytest's own tmp_path.
# --------------------------------------------------------------------------

def test_arm_delete_rearm(tmp_path):
    _pin_arm_delete_rearm(tmp_path)


def test_duplicate_is_one_line_per_pair(tmp_path):
    _pin_duplicate_is_one_line_per_pair(tmp_path)


def test_resolved_duplicate_retires(tmp_path):
    _pin_resolved_duplicate_retires(tmp_path)


def test_session_without_cron(tmp_path):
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


def test_mutant_a_dumping_every_block_breaks_non_disclosure(tmp_path):
    _mutant_a(tmp_path)


def test_mutant_b_text_id_only_breaks_the_id_pin(tmp_path):
    _mutant_b(tmp_path)


def test_mutant_c_cancelled_counted_alive_breaks_liveness(tmp_path):
    _mutant_c(tmp_path)


# --------------------------------------------------------------------------
# Standalone runner (no pytest): each pin gets a fresh temporary directory --
# the role of pytest's tmp_path -- and every failure is reported.
# --------------------------------------------------------------------------

PINS = (
    test_arm_delete_rearm,
    test_duplicate_is_one_line_per_pair,
    test_resolved_duplicate_retires,
    test_session_without_cron,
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
    test_mutant_a_dumping_every_block_breaks_non_disclosure,
    test_mutant_b_text_id_only_breaks_the_id_pin,
    test_mutant_c_cancelled_counted_alive_breaks_liveness,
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
