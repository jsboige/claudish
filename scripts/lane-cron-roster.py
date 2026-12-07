#!/usr/bin/env python3
"""lane-cron-roster.py -- the cron roster of every lane, read BY EFFECT (#1480).

Per workspace (a Claude Code projects folder, `~/.claude/projects/<dir>`),
this reader journals which crons are armed, which one-shots have already
fired, which were deleted, whether one expression is armed more than once
inside the recent window (split brain), and which sessions did work while
holding no armed cron (their next tick never comes).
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

ARMED is not alive (#1485)
--------------------------
A cron is ARMED when its newest arming is not followed by a `Cancelled job
<id>` on a `CronDelete` result. Timestamps decide when both sides carry one;
the line order decides otherwise and breaks a tie. ARMED means ARMED AND NOT
CANCELLED -- never more: a session that dies takes its crons with it and
leaves no trace, and `CronList` in the carrying session is what decides. The
section is named for what it measures; the word it bore before, `live`,
promised the rest.

A ONE-SHOT FIRES ONCE AND DELETES ITSELF (#1485)
------------------------------------------------
A one-shot (`recurring: false`) is due at the first minute its expression
names strictly after its arming. Due before `--as-of` (default: now), it has
fired by construction: the roster lists it as `fired`, never as `armed`. An
arming that cannot be dated, or whose expression cannot be read, is never
retired on a guess: it stays `armed`, its fire time unknown.

THE CLOCK OF AN EXPRESSION (found 2026-12-06 in this very reader)
------------------------------------------------------------------------
A cron expression names minutes on the clock of the seat that armed it:
Claude Code reads one in the user's local time zone (its `CronCreate`
contract), and a seat at UTC+1 fired `23 */2 * * *` at 19:53Z, 21:53Z and
23:53Z -- even LOCAL hours. This reader had every expression as UTC: a
one-shot armed for 13:27 local was dated 13:27Z where it fires at 12:27Z,
and retired an hour late; on a seat west of UTC it would have retired a
one-shot BEFORE it fired. The expression is now read on the seat's clock
-- this host's by default, `--tz OFFSET` for a corpus copied from another
seat -- and the fire time is printed in UTC. Inside a daylight-saving
transition hour the answer can be one hour off. `--tz -05:00` and
`--tz=-05:00` are one clock: the reader joins the two tokens itself
(argparse reads a value that starts with `-` as an option before
Python 3.14).

The 30 minutes the same seat measured on a RECURRING job are the
scheduler's own shift, not the reader's: this build's CronCreate contract
delays a recurring job by a fixed per-job offset ("up to 50% of its period
late, max 30 min"; `23 */2` fired at :53 on six fires) and moves a one-shot
only when it is named :00 or :30 ("up to 90 s early"). So a one-shot's
fire time is the expression's own within 90 s, and the reader retires it
at most 90 s after its real fire.

A SILENT SESSION IS NOT AN ARMED ONE (#1509, #1529)
---------------------------------------------------
A session that holds a recurring cron writes to its transcript at
least once per period. The tick it OWED is the first minute its own
expression names after the later of its arming and its last write,
plus the scheduler's offset -- up to half the period, 30 min at most
(the CronCreate contract measured above). Past that tick the cron is
not firing: it keeps its `armed` line as
`armed (session silent since <ts>)`, carries `silent_since` in JSON,
joins no group and leaves the anomaly count, because two ids of one
expression where one session is provably silent are not a split
brain. The tick is read from the expression, never from a measured
period (#1529): `0 9,17 * * 1-5` is 8 h apart on a workday and 64 h
across the weekend, so a period-plus-offset rule retired a healthy
carrier every Saturday and turned its real split brain into exit 0.
The last write is the stamp of the transcript's LAST timestamped line
in a bounded tail, never the file's mtime: a copied corpus carries a
fresh mtime. Limits: the stamp search keeps the last timestamp-shaped
token on that line, so a structured `toolUseResult` carrying its own
`timestamp` after the record's would be read instead (rare, and
unmeasured: an escaped string does not match); and with `--as-of` in
the past a `last_write` later than `as_of` reads as alive, which is
conservative. A one-shot is never retired by silence -- its fire time
decides -- and an undated arming, an unreadable expression or a
session with no readable stamp is never retired on a guess.

GROUPS, INSIDE ONE WINDOW (#1485)
---------------------------------
The anomaly is one EXPRESSION armed more than once in one workspace by armed
RECURRING crons, inside the `--window` hours (default 48) that end at
`--as-of` (default: now) -- the `INTRA-DIR` window of #1459 / #1479,
bounded by the reader's clock and never by the workspace's own history. The
split brain measured on 2026-12-05 had this shape: one lane, one expression,
two sessions, the lane fired twice per period for 3 h 56. Each such group
prints as ONE line listing its ids. An older arming is HISTORY: a session that
re-arms without deleting leaves ids behind, and successive re-arms of one loop
printed n(n-1)/2 pair lines. It stays under `armed`, joins no group and is
counted. `--window 0` removes the window: every arming is grouped -- the
whole journal -- and the exit code follows what is shown.

The expression is what makes two ids the same loop -- a workspace legitimately
holds several loops on different cadences, and pairing those made the roster
cry on every healthy seat, the false positive of #1459. A one-shot is not a
loop, and an arming with no readable expression is never grouped: it cannot be
proven the same loop.

The last section, sessions that fired with no armed cron, is read as written:
any session holding a `queue-operation` line or an assistant message and no
armed cron of that workspace is listed. On a real seat that section is long --
it is the journal of every session that works without a schedule (1 321 rows
on one seat, 05/12). It is INFORMATION: it never sets the exit code.

Privacy -- a hard property, pinned by the tests
-----------------------------------------------
Only `tool_use` blocks whose name starts with `Cron`, their paired
`tool_result`, and the `queue-operation` lines reach the output. The cron
PROMPT (`input.prompt`, `wireToolInputs[...].prompt`), user text and every
other tool's arguments are never printed, in text mode as in JSON: this
reader runs over a whole machine's transcripts, and a roster that echoes
prompts is a disclosure channel. A result with no known Cron call is COUNTED
as orphan, never applied -- the pairing is what makes a text a `CronDelete`.

Exit codes: 0 = no group inside the window; 1 = at least one such group; 2 =
the input could not be read (a missing path, an unreadable transcript, an
unreadable `--as-of` or `--window`) OR the reader crashed -- one line per
error on stderr, never a traceback. A crash is never exit 1: a caller reading
the code alone must not take one for an anomaly.

    python scripts/lane-cron-roster.py ~/.claude/projects
    python scripts/lane-cron-roster.py --projects-dir <root> --json
    python scripts/lane-cron-roster.py --projects-dir <root> --as-of 2026-12-06T00:00:00Z --window 0
"""


import argparse
import glob
import json
import math
import os
import re
import sys
from datetime import datetime, timedelta, timezone

CRON_PREFIX = "Cron"

# The RESULT text forms. Ids are short tokens (75e4e283, e4d30d1a).
CREATE_TEXT_ID = re.compile(
    r"Scheduled (?:recurring job|one-shot task) ([0-9A-Za-z_-]{4,64})")
DELETE_TEXT_ID = re.compile(r"Cancelled job ([0-9A-Za-z_-]{4,64})")

# A transcript line's own stamp, read WITHOUT parsing the line: the
# silence rule (#1509) needs every line's date, and the walker parses
# only the lines that can carry a cron fact. The field is written
# compact or spaced; the LAST match on a line is the record's own
# `timestamp` in every observed trace (a tool result may quote one
# earlier in the line).
LINE_STAMP = re.compile(r'"timestamp"\s*:\s*"([^"]{10,40})"')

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


_MONTHS = {"jan": 1, "feb": 2, "mar": 3, "apr": 4, "may": 5, "jun": 6,
           "jul": 7, "aug": 8, "sep": 9, "oct": 10, "nov": 11, "dec": 12}
_DAYS = {"sun": 0, "mon": 1, "tue": 2, "wed": 3, "thu": 4, "fri": 5, "sat": 6}

# Eight years hold every date a cron expression can name, across the leap day
# that 2100 does not have: 29 February waits at most eight years.
_MATCH_HORIZON_DAYS = 366 * 8


def _field_values(field, low, high, names=None):
    """The numbers one cron field names, sorted -- or None when unreadable.

    `*`, one number, a range, a list and a step (`*/15`, `10-40/5`) are read.
    A value out of the field's bounds, a name this reader does not know,
    anything else: the expression is unreadable. An unknown fire time is
    information; a wrong one would retire a one-shot that has not fired.
    """
    def number(token):
        token = token.strip().lower()
        if token.isdigit():
            return int(token)
        return names.get(token) if names else None

    values = set()
    for part in field.split(","):
        head, _, step_text = part.partition("/")
        step_text = step_text.strip()
        if step_text and (not step_text.isdigit() or int(step_text) < 1):
            return None
        step = int(step_text) if step_text else 1
        head = head.strip()
        if head == "*":
            first, last = low, high
        elif "-" in head:
            bound_a, _, bound_b = head.partition("-")
            first, last = number(bound_a), number(bound_b)
            if first is None or last is None:
                return None
        else:
            first = number(head)
            if first is None:
                return None
            last = first
        if first < low or last > high or first > last:
            return None
        values.update(range(first, last + 1, step))
    return sorted(values) or None


def _host_zone(wall):
    """This host's clock at a wall time: the offset the OS gives it there."""
    return wall.astimezone().tzinfo


def _to_wall(moment, zone):
    """The same instant, read on the clock `zone` names (None: this host's)."""
    wall = moment.astimezone(zone or _host_zone(moment))
    return wall.replace(tzinfo=None)


def _from_wall(wall, zone):
    """The instant a wall-clock time names on the clock `zone` (None: host's)."""
    return wall.replace(tzinfo=zone or _host_zone(wall)).astimezone(timezone.utc)


def _next_match(expression, after, zone=None):
    """The first minute a 5-field cron expression names strictly after `after`.

    `after` is a datetime; the answer is the same instant, in UTC. The
    expression is read on the clock `zone` names -- None is this host's
    clock -- because that is the clock a cron is armed on: Claude Code
    reads an expression in the seat's local time zone (measured
    2026-12-06 on one seat at UTC+1: `23 */2 * * *` fired at 19:53Z,
    21:53Z, 23:53Z -- even LOCAL hours). Read as UTC instead, a one-shot
    armed for 13:27 local was dated 13:27Z where it fires at 12:27Z.
    None when the expression cannot be read, when `after` is undated, or
    when no match exists inside the horizon. Standard cron: the day of
    month and the day of week both restricted means EITHER of them, and
    0 and 7 are both Sunday.
    """
    if not isinstance(expression, str) or after is None:
        return None
    fields = expression.split()
    if len(fields) != 5:
        return None
    minutes = _field_values(fields[0], 0, 59)
    hours = _field_values(fields[1], 0, 23)
    days = _field_values(fields[2], 1, 31)
    months = _field_values(fields[3], 1, 12, _MONTHS)
    weekdays = _field_values(fields[4], 0, 7, _DAYS)
    if None in (minutes, hours, days, months, weekdays):
        return None
    weekdays = {value % 7 for value in weekdays}
    either_day = fields[2] != "*" and fields[4] != "*"
    clock = sorted(hour * 60 + minute for hour in hours for minute in minutes)
    after_wall = _to_wall(after, zone)
    day = after_wall.date()
    for _ in range(_MATCH_HORIZON_DAYS):
        if day.month in months:
            on_month_day = day.day in days
            on_weekday = (day.weekday() + 1) % 7 in weekdays
            if ((on_month_day or on_weekday) if either_day
                    else (on_month_day and on_weekday)):
                for tick in clock:
                    when = datetime(day.year, day.month, day.day,
                                    tick // 60, tick % 60)
                    if when > after_wall:
                        return _from_wall(when, zone)
        day += timedelta(days=1)
    return None


def _period(expression, after, zone=None):
    """The interval between two consecutive ticks, in seconds, or None.

    Two ticks, not a table: `*/2` names a 2-hour period on any clock,
    a day expression a day. Read on the same clock as `_next_match`
    -- the seat that armed the expression. Since #1529 the period no
    longer decides silence -- the NEXT tick does, because the gap
    between ticks varies (`0 9,17 * * 1-5` is 8 h on a workday and
    64 h across the weekend). It only sizes the scheduler's jitter
    allowance, half the period capped at 30 min. None when the
    expression cannot be read or names no two ticks inside the
    horizon: an offset this reader cannot prove retires nothing.
    """
    first = _next_match(expression, after, zone)
    if first is None:
        return None
    second = _next_match(expression, first, zone)
    if second is None:
        return None
    seconds = (second - first).total_seconds()
    return seconds if seconds > 0 else None


def _minute_text(when):
    return when.strftime("%Y-%m-%dT%H:%M:%SZ") if when else None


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


_TAIL_BYTES = 262144


def _last_write(path):
    """The stamp of the transcript's last timestamped line, or None.

    Read from the transcript's OWN lines, never the file's mtime (#1509):
    a corpus copied from another seat carries a fresh mtime. A bounded tail
    read -- the recorder appends, so the last write sits at the end -- and
    every line without a stamp (a `summary` record, prose) is skipped
    backwards. On a block read from mid-file the first line is partial and
    is dropped. A period this reader cannot date retires nothing, so an
    unreadable file answers None.
    """
    try:
        with open(path, "rb") as handle:
            handle.seek(0, os.SEEK_END)
            size = handle.tell()
            start = max(0, size - _TAIL_BYTES)
            handle.seek(start)
            block = handle.read()
    except OSError:
        return None
    lines = block.decode("utf-8", "replace").splitlines()
    if start > 0 and lines:
        lines = lines[1:]
    for line in reversed(lines):
        if '"timestamp"' not in line:
            continue
        stamp = None
        for candidate in LINE_STAMP.findall(line):
            parsed = _parse_ts(candidate)
            if parsed is not None:
                stamp = parsed
        if stamp is not None:
            return stamp
    return None


def _walk_transcript(path, session, state, counter):
    """Read ONE transcript: the Cron calls and queue lines, plus each
    line's own stamp -- the silence rule (#1509) dates the session."""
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


def _summarize(state, as_of, window_hours, zone=None):
    """Fold one workspace's events into the roster sections."""
    armed = []
    fired = []
    for cron_id in sorted(state["arms"]):
        last = _last_event(state["arms"][cron_id])
        retired = any(
            _at_or_after(deletion, last)
            for deletion in state["deletions"].get(cron_id, []))
        if retired:
            continue
        due = None
        if not last["recurring"]:
            # A one-shot fires once and deletes itself (#1485). Due before
            # the instant the roster is read at, it is gone by construction.
            # An undated arming or an unreadable expression keeps it ARMED:
            # the reader never retires a cron on a guess.
            due = _next_match(last["expression"], last["dt"], zone)
            if due is not None and as_of is not None and due < as_of:
                fired.append({
                    "id": cron_id,
                    "expression": last["expression"],
                    "armed_at": last["ts"],
                    "session": last["session"],
                    "due_at": _minute_text(due),
                })
                continue
        armed.append({
            "id": cron_id,
            "expression": last["expression"],
            "armed_at": last["ts"],
            "session": last["session"],
            "recurring": last["recurring"],
            "due_at": _minute_text(due),
            "_dt": last["dt"],
        })
    armed.sort(key=lambda cron: (cron["armed_at"] or "", cron["id"]))
    # A RECURRING cron whose carrying session stopped writing is not
    # firing (#1509): a session holding a recurring cron writes at
    # least once per period. Measured on the transcript's OWN lines
    # -- never the file's mtime, which a copied corpus makes fresh.
    # The tick it owed is the first the expression names after the
    # LATER of its arming and its last write; past that tick plus the
    # scheduler's offset (up to half the period, 30 min at most, the
    # CronCreate contract measured in #1498) it is not firing. Reading
    # a measured PERIOD instead retired a live carrier (#1529):
    # `0 9,17 * * 1-5` is 8 h apart on a workday and 64 h across the
    # weekend. It keeps its line as `armed (session silent since
    # ...)`, joins no group and leaves the anomaly count: two ids of
    # one expression where one session is provably silent are not a
    # split brain. An undated arming, an unreadable expression or a
    # session with no readable stamp is never retired on a guess --
    # and a one-shot is never retired by silence: its fire time
    # decides.
    retired_silent = 0
    for cron in armed:
        cron["silent_since"] = None
        if not cron["recurring"] or as_of is None:
            continue
        if cron["_dt"] is None or not cron["expression"]:
            continue
        counts = state["sessions"].get(cron["session"]) or {}
        last_write = counts.get("last_write")
        if last_write is None:
            continue
        anchor = max(last_write, cron["_dt"])
        next_tick = _next_match(cron["expression"], anchor, zone)
        if next_tick is None:
            continue
        period = _period(cron["expression"], cron["_dt"], zone)
        if period is None:
            continue
        offset = timedelta(seconds=min(period / 2.0, 1800.0))
        if next_tick + offset < as_of:
            cron["silent_since"] = _minute_text(last_write)
            retired_silent += 1
    fired.sort(key=lambda cron: (cron["due_at"] or "", cron["id"]))
    deletions = []
    for cron_id in sorted(state["deletions"]):
        for event in state["deletions"][cron_id]:
            deletions.append({
                "id": cron_id,
                "deleted_at": event["ts"],
                "session": event["session"],
            })
    deletions.sort(key=lambda hit: (hit["deleted_at"] or "", hit["id"]))
    # The window is the one #1479 calls INTRA-DIR: the last `window_hours`
    # hours before the instant the roster is read at (`--as-of`, default:
    # now). Anchored on the workspace's own newest arming instead -- that
    # file's second hole -- a pair armed months ago fires as a live group on
    # every run, forever. `newest` is still reported: it dates the workspace,
    # it no longer sizes the window.
    newest = None
    for events in state["arms"].values():
        for event in events:
            if event["dt"] is not None and (
                    newest is None or _after(event, newest)):
                newest = event

    def inside_window(moment):
        if window_hours <= 0:
            return True
        if moment is None or as_of is None:
            return False
        return (moment <= as_of
                and as_of - moment <= timedelta(hours=window_hours))

    # One expression armed more than once by armed RECURRING crons inside the
    # window is the split brain the fleet measured (2026-12-05: same lane,
    # same expression, two sessions, the lane fired twice per period for
    # 3 h 56). It prints as ONE group. An arming before the window is HISTORY
    # -- a session that re-arms without deleting leaves ids behind: it stays
    # under `armed` and joins no group. The expression is what makes two ids
    # the same loop: a workspace legitimately holds SEVERAL loops on different
    # cadences, and pairing those made the roster cry on every healthy seat,
    # the false positive of issue #1459. An arming with no readable expression
    # is never grouped: it cannot be proven the same loop. A one-shot is not
    # a loop.
    by_expression = {}
    before_window = 0
    for cron in armed:
        if not cron["recurring"]:
            continue
        if cron["silent_since"]:
            continue
        if not inside_window(cron["_dt"]):
            before_window += 1
            continue
        if cron["expression"]:
            by_expression.setdefault(cron["expression"], []).append(cron)
    for cron in armed:
        del cron["_dt"]
    groups = []
    for expression in sorted(by_expression):
        members = sorted(by_expression[expression],
                         key=lambda cron: (cron["armed_at"] or "", cron["id"]))
        if len(members) < 2:
            continue
        groups.append({
            "expression": expression,
            "members": [{"id": cron["id"], "session": cron["session"],
                         "armed_at": cron["armed_at"]} for cron in members],
        })
    holders = {cron["session"] for cron in armed}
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
        "newest_armed_at": newest["ts"] if newest else None,
        "armed": armed,
        "fired": fired,
        "armed_before_window": before_window,
        "retired_silent": retired_silent,
        "deletions": deletions,
        "groups": groups,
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


def collect(paths, projects_dir=None, as_of=None, window_hours=48,
            zone=None):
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
            session, {"queue": 0, "assistant_ids": set(),
                      "last_write": None})
        state["sessions"][session]["last_write"] = _last_write(path)
        state["transcripts"] += 1
        try:
            _walk_transcript(path, session, state, counter)
        except OSError as exc:
            errors.append("cannot read transcript %s: %s" % (path, exc))
    report = {label: _summarize(workspaces[label], as_of, window_hours,
                                zone)
              for label in sorted(workspaces)}
    return report, errors


def _anomalies(report):
    """What an operator must act on: one count per group inside the window."""
    return sum(len(ws["groups"]) for ws in report.values())


def render_text(report, as_of_text, window_hours, clock_text="host"):
    lines = []
    lines.append(
        "lane cron roster -- %d workspace(s), %d transcript(s), %d armed "
        "cron(s), %d fired one-shot(s), %d deletion(s)" % (
            len(report),
            sum(ws["transcripts"] for ws in report.values()),
            sum(len(ws["armed"]) for ws in report.values()),
            sum(len(ws["fired"]) for ws in report.values()),
            sum(len(ws["deletions"]) for ws in report.values())))
    lines.append(
        "as of %s -- armed means armed and not cancelled, never alive: "
        "CronList in the carrying session decides" % as_of_text)
    lines.append(
        "clock: %s -- a cron expression is read on the clock of the seat "
        "that armed it; fire times are printed in UTC" % clock_text)
    lines.append(
        "window: %s -- a GROUP is one expression armed more than once inside "
        "it" % ("none, the whole journal is grouped (--window 0)"
                if window_hours <= 0 else
                "%g h ending at %s (--as-of)"
                % (window_hours, as_of_text)))
    lines.append(
        "silence: %d recurring cron(s) retired from the anomaly count "
        "-- the carrying session wrote nothing before its next tick + "
        "the scheduler's offset (up to half the period, 30 min at "
        "most); printed 'armed (session silent since ...)'"
        % sum(ws["retired_silent"] for ws in report.values()))
    for label in sorted(report):
        ws = report[label]
        lines.append("")
        lines.append("== %s (%d transcript(s))" % (label, ws["transcripts"]))
        if ws["newest_armed_at"]:
            lines.append("  newest arming %s" % ws["newest_armed_at"])
        if ws["armed"]:
            for cron in ws["armed"]:
                tail = ""
                if cron["recurring"] and cron.get("silent_since"):
                    tail = ("  (session silent since %s)"
                            % cron["silent_since"])
                elif not cron["recurring"]:
                    tail = ("  (one-shot, due %s)" % cron["due_at"]
                            if cron["due_at"]
                            else "  (one-shot, fire time unknown)")
                lines.append("  armed   %s  %s  armed %s  session %s%s" % (
                    cron["id"], cron["expression"] or "(expression unknown)",
                    cron["armed_at"] or "(undated)", cron["session"], tail))
        else:
            lines.append("  armed   (none)")
        for cron in ws["fired"]:
            lines.append(
                "  fired   %s  %s  armed %s  session %s  (one-shot, was due "
                "%s)" % (cron["id"],
                         cron["expression"] or "(expression unknown)",
                         cron["armed_at"] or "(undated)", cron["session"],
                         cron["due_at"]))
        for deletion in ws["deletions"]:
            lines.append("  deleted %s  at %s  session %s" % (
                deletion["id"], deletion["deleted_at"] or "(undated)",
                deletion["session"]))
        for group in ws["groups"]:
            lines.append("  GROUP   %s  %d armed inside the window: %s" % (
                group["expression"], len(group["members"]),
                " + ".join("%s (%s, %s)" % (
                    member["id"], member["session"],
                    member["armed_at"] or "(undated)")
                           for member in group["members"])))
        for firing in ws["sessions_without_cron"]:
            lines.append(
                "  NO-CRON %s  (%d queue-operation, %d assistant message(s))"
                % (firing["session"], firing["queue_operations"],
                   firing["assistant_messages"]))
        notes = []
        if ws["armed_before_window"]:
            notes.append("%d armed recurring cron(s) before the window, in "
                         "no group (--window 0 groups them)"
                         % ws["armed_before_window"])
        if ws["unbound_armings"]:
            notes.append("%d arming result(s) without an id"
                         % ws["unbound_armings"])
        if ws["unbound_deletions"]:
            notes.append("%d deletion result(s) without an id"
                         % ws["unbound_deletions"])
        if ws["orphan_results"]:
            notes.append("%d orphan Cron result(s)" % ws["orphan_results"])
        if ws["bad_lines"]:
            # A floor, not a tally (#1485): a line with no cron needle is
            # never parsed, so it cannot be counted here.
            notes.append(
                "at least %d unparsable line(s) read (lines without a cron "
                "needle are not parsed)" % ws["bad_lines"])
        if notes:
            lines.append("  note: " + ", ".join(notes))
    lines.append("")
    lines.append("anomalies: %d (group(s) of one expression armed inside the "
                 "window); NO-CRON lines are information"
                 % _anomalies(report))
    return "\n".join(lines)


def render_json(report, as_of_text, window_hours, clock_text="host"):
    return json.dumps({
        "as_of": as_of_text,
        "clock": clock_text,
        "window_hours": (int(window_hours)
                         if window_hours == int(window_hours)
                         else window_hours),
        "workspaces": [dict({"workspace": label}, **report[label])
                       for label in sorted(report)],
        "anomalies": _anomalies(report),
    }, indent=2)


def _hours(text):
    """`--window`'s value: a finite number of hours, 0 or more, or None."""
    try:
        hours = float(text)
    except ValueError:
        return None
    return hours if math.isfinite(hours) and hours >= 0 else None


_OFFSET = re.compile(r"^(Z|[+-]\d{2}(?::?\d{2})?)$")


def _parse_zone(text):
    """`--tz`'s value as a fixed-offset clock: `Z`, `+HH`, `+HH:MM`, `-HHMM`.

    A corpus copied from another seat is read on THAT seat's clock; a
    zone with daylight-saving time is given as its offset at the dates
    read. None when the text is not one.
    """
    clean = _clean(text, 16)
    if not clean or not _OFFSET.match(clean):
        return None
    if clean == "Z":
        return timezone.utc
    sign = -1 if clean[0] == "-" else 1
    digits = clean[1:].replace(":", "")
    try:
        return timezone(sign * timedelta(hours=int(digits[:2]),
                                         minutes=int(digits[2:] or 0)))
    except ValueError:
        return None


def _offset_text(delta):
    """A UTC offset as `+HH:MM`; `?` when the clock cannot be read."""
    if delta is None:
        return "?"
    minutes = int(delta.total_seconds()) // 60
    return "%s%02d:%02d" % ("-" if minutes < 0 else "+",
                            abs(minutes) // 60, abs(minutes) % 60)


def _clock_text(zone, as_of):
    """What the header prints for the clock the expressions were read on."""
    if zone is None:
        return "this host's (%s)" % _offset_text(
            as_of.astimezone().utcoffset())
    if zone == timezone.utc:
        return "Z (--tz)"
    return _offset_text(zone.utcoffset(None)) + " (--tz)"


def _one_token_clock(argv):
    """`--tz -05:00` as ONE token, whatever the Python. To argparse a
    value that starts with `-` is an option before Python 3.14: the two
    tokens were "expected one argument" on Python 3.12.16 (the CI
    runner, 2026-12-06) and 3.13.14 (the hub seat), and read as a
    clock on a 3.14 host."""
    out = []
    index = 0
    while index < len(argv):
        token = argv[index]
        if (token == "--tz" and index + 1 < len(argv)
                and argv[index + 1][:1] == "-"):
            out.append("--tz=" + argv[index + 1])
            index += 2
            continue
        out.append(token)
        index += 1
    return out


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
        "--as-of", metavar="WHEN",
        help="the instant the roster is read at, ISO 8601 (default: now). It "
             "dates one judgement only: a one-shot due before it has fired")
    parser.add_argument(
        "--window", metavar="HOURS", default="48",
        help="a group is one expression armed more than once inside this many "
             "hours before --as-of (default 48, the #1479 window; 0 = the "
             "whole journal)")
    parser.add_argument(
        "--tz", metavar="OFFSET",
        help="the clock the cron expressions were armed on: Z, +HH, +HH:MM "
             "or -HHMM (default: this host's clock). Claude Code reads a "
             "cron in the seat's local time zone; pass the seat's offset "
             "for a corpus copied from another seat")
    parser.add_argument(
        "--json", action="store_true",
        help="machine-readable output instead of the text roster")
    args = parser.parse_args(
        _one_token_clock(sys.argv[1:] if argv is None else argv))

    if not args.paths and args.projects_dir is None:
        parser.print_usage(sys.stderr)
        print("lane-cron-roster: give at least one transcript, one directory "
              "or --projects-dir", file=sys.stderr)
        return 2
    as_of = (datetime.now(timezone.utc) if args.as_of is None
             else _parse_ts(args.as_of))
    if as_of is None:
        print("lane-cron-roster: --as-of is not an ISO 8601 instant: %s"
              % (_clean(args.as_of, 40) or ""), file=sys.stderr)
        return 2
    window_hours = _hours(args.window)
    if window_hours is None:
        print("lane-cron-roster: --window is not a number of hours >= 0: %s"
              % (_clean(args.window, 40) or ""), file=sys.stderr)
        return 2
    zone = _parse_zone(args.tz)
    if args.tz is not None and zone is None:
        print("lane-cron-roster: --tz is not a UTC offset (Z, +HH, +HH:MM, "
              "-HHMM): %s" % (_clean(args.tz, 40) or ""), file=sys.stderr)
        return 2
    report, errors = collect(args.paths, args.projects_dir, as_of,
                             window_hours, zone)
    if errors:
        for message in errors:
            print("lane-cron-roster: %s" % message, file=sys.stderr)
        return 2
    as_of_text = as_of.strftime("%Y-%m-%dT%H:%M:%SZ")
    clock_text = _clock_text(zone, as_of)
    print(render_json(report, as_of_text, window_hours, clock_text)
          if args.json
          else render_text(report, as_of_text, window_hours, clock_text))
    return 1 if _anomalies(report) else 0


def _run_guarded(argv=None):
    """`main`, with a crash mapped to exit 2 and ONE stderr line (#1485).

    Uncaught, an exception made the reader exit 1 -- the anomaly code -- with
    a traceback: a caller reading the code alone took a crash for an anomaly.
    KeyboardInterrupt and SystemExit are not Exception: they pass through.
    """
    try:
        return main(argv)
    except Exception as exc:
        print("lane-cron-roster: unexpected error (%s): %s -- the reader "
              "crashed; exit 2, not an anomaly; nothing was armed, changed "
              "or deleted" % (type(exc).__name__,
                              _clean(str(exc), 160) or "no message"),
              file=sys.stderr)
        return 2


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
    sys.exit(_run_guarded())
