#!/usr/bin/env python3
"""lane-cron-roster.py -- the cron roster of every lane, read BY EFFECT (#1480).

Per workspace (a Claude Code projects folder, `~/.claude/projects/<dir>`),
this reader journals which crons are still armed, which were deleted, whether
a lane carries TWO armed loops on one cadence (split brain), and which
sessions did work while holding no armed cron (their next tick never comes).
It is a READER: no actuator, no network, nothing is armed or deleted.

WHY the structured id, and why the text is second
-------------------------------------------------
A `CronCreate` tool_use carries only the request (`cron`, `prompt`) -- no cron
id. The id is minted by the call and appears on its RESULT line, in the
structured field `toolUseResult.id` (verified 2026-12-05 on this machine's
live transcripts: `{"id": "e4d30d1a", "recurring": true, ...}`, and
independently by a second lane, issue comment 7441189942 / PR #1479). Three
measured defects of the text make it a SECONDARY source, read only when the
structured field is absent: the parentheses hold the raw expression on one job
and the HUMAN schedule `(Every 4 hours at :27)` on the next; a one-shot prints
`Scheduled one-shot task <id>` instead of `Scheduled recurring job <id>`
(109 traces on the 2026-12-05 corpus); and a failed delete prints
`<tool_use_error>No scheduled job with id '...'</tool_use_error>` (9 traces),
which must never be applied as a deletion. The expression is read from the
call's `cron` input -- the text is never parsed for it. An arming is bound to
its id by `tool_use_id`.

A one-shot is kept in the roster (it IS armed) and is excluded from the
duplicate pairing: a task that fires once is not a loop.

Liveness
--------
A cron is ALIVE when its newest arming is not followed by a `Cancelled job
<id>` on a `CronDelete` result. Timestamps decide when both sides carry one;
the line order decides otherwise and breaks a tie. ALIVE means ARMED AND NOT
CANCELLED -- never more: a session that dies takes its crons with it and
leaves no trace, and `CronList` in the carrying session is what decides.

Duplicates
----------
A pair is two live RECURRING crons of one workspace sharing one expression:
the split brain measured on 2026-12-05 (one lane, same expression, two
sessions, the lane fired twice per period for 3 h 56). The expression is
what makes two ids the same loop -- a workspace legitimately holds several
loops on different cadences, and pairing those would make the roster cry on
every healthy seat, the false positive of #1459. An arming with no readable
expression is never paired: it cannot be proven the same loop.

The fourth section, sessions that fired with no live cron, is read as
written: any session holding a `queue-operation` line or an assistant
message and no live cron of that workspace is listed. On a real seat that
section is long -- it is the journal of every session that works without a
schedule -- and it is what makes exit 1 the common answer.

Privacy -- a hard property, pinned by the tests
-----------------------------------------------
Only `tool_use` blocks whose name starts with `Cron`, their paired
`tool_result`, and the `queue-operation` lines reach the output. The cron
PROMPT (`input.prompt`, `wireToolInputs[...].prompt`), user text and every
other tool's arguments are never printed, in text mode as in JSON: this
reader runs over a whole machine's transcripts, and a roster that echoes
prompts is a disclosure channel. A result with no known Cron call is COUNTED
as orphan, never applied -- the pairing is what makes a text a `CronDelete`.

Exit codes: 0 = no anomaly; 1 = at least one duplicate pair or one session
firing with no live cron; 2 = the input could not be read (missing path,
unreadable transcript) -- one line per error on stderr, never a traceback.

    python scripts/lane-cron-roster.py ~/.claude/projects
    python scripts/lane-cron-roster.py --projects-dir <root> --json
"""

import argparse
import glob
import json
import os
import re
import sys
from datetime import datetime, timezone

CRON_PREFIX = "Cron"

# The RESULT text forms. Ids are short tokens (75e4e283, e4d30d1a).
CREATE_TEXT_ID = re.compile(
    r"Scheduled (?:recurring job|one-shot task) ([0-9A-Za-z_-]{4,64})")
DELETE_TEXT_ID = re.compile(r"Cancelled job ([0-9A-Za-z_-]{4,64})")

_CONTROL = re.compile(r"[\x00-\x1f\x7f]+")


def _clean(value, limit=120):
    """A printable one-line form of a transcript string, or None.

    A roster line is a journal line: a transcript field carrying a newline or
    a control character must not forge a second roster line, and a corrupt
    field must not flood the journal.
    """
    if not isinstance(value, str):
        return None
    text = " ".join(_CONTROL.sub(" ", value).split())
    return text[:limit] or None


def _parse_ts(raw):
    """The line's ISO stamp as a datetime, or None -- ordering only.

    A stamp WITHOUT a timezone is read as UTC: the transcripts are UTC-stamped,
    and a naive stamp beside an aware one made the comparison raise
    `TypeError` (measured: 16 naive stamps on a seat's 4.9 M, written by the
    harness on MCP result records). A journal must not die on a field.
    """
    if not isinstance(raw, str) or not raw:
        return None
    try:
        stamp = datetime.fromisoformat(
            raw[:-1] + "+00:00" if raw.endswith("Z") else raw)
    except ValueError:
        return None
    return stamp if stamp.tzinfo is not None else stamp.replace(
        tzinfo=timezone.utc)


def _text_of(block):
    """A tool_result's text (str or list content), newlines folded."""
    body = block.get("content")
    if isinstance(body, list):
        body = " ".join(
            part.get("text", "") for part in body if isinstance(part, dict))
    return (body if isinstance(body, str) else "").replace("\n", " ")


def _structured_id(record):
    """`toolUseResult.id` on a Cron result line -- the primary source."""
    result = record.get("toolUseResult")
    if isinstance(result, dict):
        return _clean(result.get("id"), 64)
    return None


def _after(later, earlier):
    """True when `later` happened strictly after `earlier`.

    Timestamps decide when both events carry one; otherwise, and on a tie,
    the transcript order (the ordinal) decides.
    """
    if later["dt"] is not None and earlier["dt"] is not None:
        if later["dt"] != earlier["dt"]:
            return later["dt"] > earlier["dt"]
    return later["ordinal"] > earlier["ordinal"]


def _at_or_after(later, earlier):
    if later["dt"] is not None and earlier["dt"] is not None:
        if later["dt"] != earlier["dt"]:
            return later["dt"] >= earlier["dt"]
    return later["ordinal"] >= earlier["ordinal"]


def _new_state():
    return {
        "arms": {},        # cron id -> [arming events]
        "deletions": {},   # cron id -> [deletion events]
        "sessions": {},    # transcript stem -> {"queue": n, "assistant_ids"}
        "pending": {},     # tool_use id -> the Cron call it belongs to
        "seen": set(),     # tool_use ids whose result was already applied
        "unbound_armings": 0,
        "unbound_deletions": 0,
        "orphan_results": 0,
        "bad_lines": 0,
        "transcripts": 0,
    }


def _walk_transcript(path, session, state, counter):
    """Read ONE transcript, touching only the Cron calls and queue lines."""
    with open(path, "r", encoding="utf-8", errors="replace") as handle:
        for line_no, raw in enumerate(handle, 1):
            # A line that cannot carry a fact this roster prints is not even
            # parsed: the reader walks a whole machine's transcripts, and
            # most lines are attachments, request blobs or prose. The needles
            # cover every line read below, compact or spaced JSON.
            if ('"Cron' not in raw and '"queue-operation"' not in raw
                    and '"tool_use_id"' not in raw
                    and '"toolUseResult"' not in raw
                    and '"assistant' not in raw):
                continue
            try:
                record = json.loads(raw)
            except ValueError:
                state["bad_lines"] += 1
                continue
            if not isinstance(record, dict):
                state["bad_lines"] += 1
                continue
            kind = record.get("type")
            if kind == "queue-operation":
                # A prompt deposited into the queue: this session FIRES.
                state["sessions"][session]["queue"] += 1
                continue
            message = record.get("message")
            message = message if isinstance(message, dict) else {}
            if kind == "assistant":
                # One TURN is streamed as many records that share one
                # message id (measured: 1 505 records, 739 ids); the roster
                # counts the messages, not the records. A record without an
                # id counts as one message of its own.
                mid = message.get("id")
                key = (mid if isinstance(mid, str) and mid
                       else "\x00%d" % line_no)
                state["sessions"][session]["assistant_ids"].add(key)
            content = message.get("content")
            if not isinstance(content, list):
                continue
            wire = record.get("wireToolInputs")
            for block in content:
                if not isinstance(block, dict):
                    continue
                if block.get("type") == "tool_use":
                    name = block.get("name")
                    if (not isinstance(name, str)
                            or not name.startswith(CRON_PREFIX)):
                        continue
                    call_id = _clean(block.get("id"), 128)
                    if call_id is None:
                        continue
                    payload = block.get("input")
                    payload = payload if isinstance(payload, dict) else {}
                    expression = payload.get("cron")
                    recurring = payload.get("recurring")
                    state["pending"][call_id] = {
                        "name": name,
                        "expression": _clean(expression) or None,
                        "recurring": (recurring if isinstance(recurring, bool)
                                      else None),
                        "stamp": _clean(record.get("timestamp"), 40),
                    }
                    continue
                if block.get("type") != "tool_result":
                    continue
                call_id = _clean(block.get("tool_use_id"), 128)
                call = state["pending"].get(call_id)
                if call is None:
                    # A Cron-shaped result whose call is not in the corpus:
                    # counted, never applied (see the module docstring).
                    text = _text_of(block)
                    if (CREATE_TEXT_ID.search(text)
                            or DELETE_TEXT_ID.search(text)):
                        state["orphan_results"] += 1
                    continue
                if call_id in state["seen"]:
                    continue
                state["seen"].add(call_id)
                counter[0] += 1
                stamp = _clean(record.get("timestamp"), 40) or call["stamp"]
                cron_id = _structured_id(record)
                if call["name"] == "CronCreate":
                    if cron_id is None:
                        match = CREATE_TEXT_ID.search(_text_of(block))
                        cron_id = match.group(1) if match else None
                    if cron_id is None:
                        state["unbound_armings"] += 1
                        continue
                    expression = call["expression"]
                    recurring = call["recurring"]
                    result = record.get("toolUseResult")
                    if isinstance(result, dict):
                        if recurring is None and isinstance(
                                result.get("recurring"), bool):
                            recurring = result["recurring"]
                    if expression is None and isinstance(wire, dict):
                        # The result line echoes the call's inputs; only the
                        # cron field is read -- never the prompt.
                        echoed = wire.get(block.get("tool_use_id"))
                        if isinstance(echoed, dict):
                            expression = _clean(echoed.get("cron")) or None
                    state["arms"].setdefault(cron_id, []).append({
                        "dt": _parse_ts(stamp), "ts": stamp,
                        "session": session, "ordinal": counter[0],
                        "expression": expression,
                        "recurring": True if recurring is None else recurring,
                    })
                elif call["name"] == "CronDelete":
                    if cron_id is None:
                        match = DELETE_TEXT_ID.search(_text_of(block))
                        cron_id = match.group(1) if match else None
                    if cron_id is None:
                        state["unbound_deletions"] += 1
                        continue
                    state["deletions"].setdefault(cron_id, []).append({
                        "dt": _parse_ts(stamp), "ts": stamp,
                        "session": session, "ordinal": counter[0],
                    })
                # CronList is a read: it changes no roster state.


def _last_event(events):
    last = events[0]
    for event in events[1:]:
        if _after(event, last):
            last = event
    return last


def _summarize(state):
    """Fold one workspace's events into the four roster sections."""
    live = []
    for cron_id in sorted(state["arms"]):
        last = _last_event(state["arms"][cron_id])
        retired = any(
            _at_or_after(deletion, last)
            for deletion in state["deletions"].get(cron_id, []))
        if retired:
            continue
        live.append({
            "id": cron_id,
            "expression": last["expression"],
            "armed_at": last["ts"],
            "session": last["session"],
            "recurring": last["recurring"],
        })
    live.sort(key=lambda cron: (cron["armed_at"] or "", cron["id"]))
    deletions = []
    for cron_id in sorted(state["deletions"]):
        for event in state["deletions"][cron_id]:
            deletions.append({
                "id": cron_id,
                "deleted_at": event["ts"],
                "session": event["session"],
            })
    deletions.sort(key=lambda hit: (hit["deleted_at"] or "", hit["id"]))
    # Two live crons on ONE cadence in ONE workspace is the split brain the
    # fleet measured (2026-12-05: same lane, same expression, two sessions,
    # the lane fired twice per period for 3 h 56). The expression is what
    # makes two ids the same loop: a workspace legitimately holds SEVERAL
    # loops on different cadences, and pairing those would make the roster
    # cry on every healthy seat -- the false positive of issue #1459. An
    # arming with no readable expression is never paired: it cannot be
    # proven the same loop.
    by_expression = {}
    for cron in live:
        if cron["expression"] and cron["recurring"]:
            by_expression.setdefault(cron["expression"], []).append(cron["id"])
    duplicates = []
    for expression in sorted(by_expression):
        ids = by_expression[expression]
        for i in range(len(ids)):
            for j in range(i + 1, len(ids)):
                duplicates.append({"ids": [ids[i], ids[j]],
                                   "expression": expression})
    holders = {cron["session"] for cron in live}
    firing = []
    for session in sorted(state["sessions"]):
        counts = state["sessions"][session]
        if session in holders:
            continue
        assistant = len(counts["assistant_ids"])
        if counts["queue"] + assistant == 0:
            continue
        firing.append({
            "session": session,
            "queue_operations": counts["queue"],
            "assistant_messages": assistant,
        })
    return {
        "live": live,
        "deletions": deletions,
        "duplicates": duplicates,
        "sessions_without_cron": firing,
        "unbound_armings": state["unbound_armings"],
        "unbound_deletions": state["unbound_deletions"],
        "orphan_results": state["orphan_results"],
        "bad_lines": state["bad_lines"],
        "transcripts": state["transcripts"],
    }


def _listdir(directory, pattern):
    """`glob` with an ESCAPED directory: a folder named `[x]` is a folder."""
    return glob.glob(os.path.join(glob.escape(directory), pattern))


def discover(paths, projects_dir=None):
    """Every (transcript path, workspace label) pair, and the input errors.

    A workspace label is the name of the transcript's parent directory -- the
    projects folder. A directory argument holds its transcripts directly (one
    project dir) or one level down (a projects root); `--projects-dir` names
    that root explicitly, which is what the tests use.
    """
    found = []
    errors = []
    roots = list(paths)
    if projects_dir is not None:
        if not os.path.isdir(projects_dir):
            errors.append("no such directory: %s" % projects_dir)
        else:
            roots.extend(sorted(
                child for child in _listdir(projects_dir, "*")
                if os.path.isdir(child)))
    for root in roots:
        if os.path.isfile(root):
            found.append((root, os.path.basename(os.path.dirname(
                os.path.abspath(root)))))
        elif os.path.isdir(root):
            direct = sorted(p for p in _listdir(root, "*.jsonl")
                            if os.path.isfile(p))
            if direct:
                found.extend((p, os.path.basename(os.path.normpath(root)))
                             for p in direct)
                continue
            for child in sorted(_listdir(root, "*")):
                if os.path.isdir(child):
                    found.extend(
                        (p, os.path.basename(child))
                        for p in sorted(_listdir(child, "*.jsonl"))
                        if os.path.isfile(p))
        else:
            errors.append("no such file or directory: %s" % root)
    seen = set()
    unique = []
    for path, label in found:
        key = os.path.normcase(os.path.abspath(path))
        if key in seen:
            continue
        seen.add(key)
        unique.append((os.path.abspath(path), label))
    unique.sort(key=lambda pair: (pair[1], pair[0]))
    return unique, errors


def collect(paths, projects_dir=None):
    """Read every transcript; returns (report by workspace, input errors)."""
    files, errors = discover(paths, projects_dir)
    workspaces = {}
    counter = [0]
    for path, label in files:
        state = workspaces.get(label)
        if state is None:
            state = workspaces[label] = _new_state()
        session = _clean(os.path.splitext(os.path.basename(path))[0], 160)
        state["sessions"].setdefault(
            session, {"queue": 0, "assistant_ids": set()})
        state["transcripts"] += 1
        try:
            _walk_transcript(path, session, state, counter)
        except OSError as exc:
            errors.append("cannot read transcript %s: %s" % (path, exc))
    report = {label: _summarize(workspaces[label])
              for label in sorted(workspaces)}
    return report, errors


def _anomalies(report):
    return sum(len(ws["duplicates"]) + len(ws["sessions_without_cron"])
               for ws in report.values())


def render_text(report):
    lines = []
    lines.append(
        "lane cron roster -- %d workspace(s), %d transcript(s), %d live "
        "cron(s), %d deletion(s)" % (
            len(report),
            sum(ws["transcripts"] for ws in report.values()),
            sum(len(ws["live"]) for ws in report.values()),
            sum(len(ws["deletions"]) for ws in report.values())))
    for label in sorted(report):
        ws = report[label]
        lines.append("")
        lines.append("== %s (%d transcript(s))" % (label, ws["transcripts"]))
        if ws["live"]:
            for cron in ws["live"]:
                lines.append("  live    %s  %s  armed %s  session %s%s" % (
                    cron["id"], cron["expression"] or "(expression unknown)",
                    cron["armed_at"] or "(undated)", cron["session"],
                    "" if cron["recurring"] else "  (one-shot)"))
        else:
            lines.append("  live    (none)")
        for deletion in ws["deletions"]:
            lines.append("  deleted %s  at %s  session %s" % (
                deletion["id"], deletion["deleted_at"] or "(undated)",
                deletion["session"]))
        for duplicate in ws["duplicates"]:
            lines.append("  DUPLICATE %s <-> %s  (%s)" % (
                duplicate["ids"][0], duplicate["ids"][1],
                duplicate["expression"]))
        for firing in ws["sessions_without_cron"]:
            lines.append(
                "  NO-CRON %s  (%d queue-operation, %d assistant message(s))"
                % (firing["session"], firing["queue_operations"],
                   firing["assistant_messages"]))
        notes = []
        if ws["unbound_armings"]:
            notes.append("%d arming result(s) without an id"
                         % ws["unbound_armings"])
        if ws["unbound_deletions"]:
            notes.append("%d deletion result(s) without an id"
                         % ws["unbound_deletions"])
        if ws["orphan_results"]:
            notes.append("%d orphan Cron result(s)" % ws["orphan_results"])
        if ws["bad_lines"]:
            notes.append("%d unparsable line(s)" % ws["bad_lines"])
        if notes:
            lines.append("  note: " + ", ".join(notes))
    lines.append("")
    lines.append("anomalies: %d (duplicate pairs + sessions firing without a "
                 "cron)" % _anomalies(report))
    return "\n".join(lines)


def render_json(report):
    return json.dumps({
        "workspaces": [dict({"workspace": label}, **report[label])
                       for label in sorted(report)],
        "anomalies": _anomalies(report),
    }, indent=2)


def main(argv=None):
    parser = argparse.ArgumentParser(
        prog="lane-cron-roster.py",
        description="Journal the cron roster of every lane, by effect, from "
                    "Claude Code session transcripts (a reader: arms and "
                    "deletes nothing).")
    parser.add_argument(
        "paths", nargs="*",
        help="transcript files, project dirs, or a projects root")
    parser.add_argument(
        "--projects-dir", metavar="DIR",
        help="a Claude Code projects root: every child dir is one workspace")
    parser.add_argument(
        "--json", action="store_true",
        help="machine-readable output instead of the text roster")
    args = parser.parse_args(sys.argv[1:] if argv is None else argv)

    if not args.paths and args.projects_dir is None:
        parser.print_usage(sys.stderr)
        print("lane-cron-roster: give at least one transcript, one directory "
              "or --projects-dir", file=sys.stderr)
        return 2
    report, errors = collect(args.paths, args.projects_dir)
    if errors:
        for message in errors:
            print("lane-cron-roster: %s" % message, file=sys.stderr)
        return 2
    print(render_json(report) if args.json else render_text(report))
    return 1 if _anomalies(report) else 0


if __name__ == "__main__":
    # A journal must not die on a name: a workspace folder or a transcript
    # field outside the console's codepage is printed, never raised.
    for stream in (sys.stdout, sys.stderr):
        reconfigure = getattr(stream, "reconfigure", None)
        if reconfigure is not None:
            try:
                reconfigure(encoding="utf-8", errors="replace")
            except (ValueError, OSError):
                pass
    sys.exit(main())
