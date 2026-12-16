#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""cron-table-ingest.py -- file each lane's `cron-table` DM into the cron registry.

THE QUESTION THIS FILE SERVES
-----------------------------
The user (15/12): "les lanes doivent te répondre par message pour que tu ai la
version officielle complète". The OFFICIAL cron of a lane is the `CronList`
output it sends back in a DM titled `cron-table <machine:workspace>` (or a reply
on that thread, `Re: cron-table …`) -- never a reading of the usage ledger. `~/.claudish/cron-declared.json` (schema
`cron-declared/1`) is the registry `lane-board.py` compares with the wanted
cadence (`nominal.period_min`). This script replaces the hand copy of those DMs
into the registry.

WHAT THIS SCRIPT IS
-------------------
A RECORDER, like `lane-pulse.py`: the read of the inbox stays the lane's MCP
call (`roosync_messages`). The lane saves the messages it read as a JSON list
(or NDJSON) of objects carrying `id`, `from` (`machine:workspace`), `timestamp`
(ISO-8601) and `body` (the full text, not the inbox preview); `subject` is
optional. The script never posts, never arms or deletes a cron, never touches
`nominal` (the wanted cadence is the user's, filed by hand with its quote).

WHAT A BODY IS READ FOR
-----------------------
A `CronList` job line, as the harness prints it and as the lanes paste it:

    c8ff6112 — 7,37 * * * * (recurring) [session-only], next run Dec 15 7:19pm: /adjoint-secretary
    8dbaead2 — Every 5 hours at :41 (recurring) [session-only], next run Dec 15 9:11pm local : /executor

The schedule is either the raw expression or the HUMAN form. The human forms
this script converts are the ones measured on 15/12: `Every N hours at :MM`,
`Every hour at :MM`, `Every N minutes`. Any other human form is filed with
`expr: null` and its text in `schedule_text` -- unless the body states the
expression itself (`Expression 41 */5 * * *`, `expression `...``), which then
wins when the message carries a single job. A stated expression that
contradicts a converted one is kept as stated and the conflict is printed.

Two reworded shapes the lanes sent on 15/12 are read too. A dashed line with
the fields in their own slots (dashes are em or en dashes only, since a cron
field may hold a hyphen):

    0f1bbefe — 7,37 * * * * — /coordinate-sibling — recurring — prochain tir Dec 15 7:38pm (18:38Z)

And a labelled list, read only when it names a SINGLE job id (two ids in a
labelled body cannot be paired with their fields, so the body stays unread):

    - id : 339bd8f8
    - expression : 7,37 * * * *
    - récurrent : oui (recurring, session-only)
    - prochain tir : Dec 15 7:28pm (heure locale)
    - début du prompt : /coordinate-sibling

A job line whose text BEFORE the id calls it deleted or old (`Ancien job
supprime : d92ed8aa — 4-59/10 * * * * (recurring)`, myia-po-2024:CoursIA-2,
15/12) is history, not a live cron, and is skipped.

Any other line holding ONE job id and ONE schedule is read too, whatever sits
between them (`·`, `|`, `—`, `id:`/`expression:` labels, French `récurrent`):
the five 19:00Z DMs of 15/12 the shapes above left unread. The schedule is a
five-field expression with at least one `*` (five bare numbers are a date) or
a human form (`every 30m`); the id is the last 8-hex token before it -- not one
following `session`, `transcript`, `msg`, `commit`, `tête`, `head`, `rev` -- or,
when there is none, a backticked name opening a list item (myia-ai-01:hermes-agent
is no Claude Code session: its jobs are named). Recurrence is read from the
line, never guessed. A free-form job in a body that also says `No scheduled
jobs` is filed with a note: it may be another session's job, recopied (15/12,
myia-po-2026:CoursIA-3, an empty session quoting the holder's line). A free
line with a deletion word anywhere, or opening on `Avant`/`Before`/`ancien`, is
the replaced job and is skipped with a note (15/12, myia-po-2026:roo-extensions:
"Avant : `9679ea02` — Every 4 hours at :41 — … — supprimé").

`No scheduled jobs` files an explicit empty list -- unless the body also names a
job id that is neither deleted nor a session id (15/12, myia-ai-01:CoursIA-2:
"this session: No scheduled jobs; the lane's cron 339bd8f8 lives in the other
session"): then the seat is left as it was and the line says why. A body with
neither a job line nor that sentence is UNREAD: the seat is left as it was and
the line says so -- an unparsed DM is never filed as "no cron".

WHAT IS WRITTEN
---------------
Per seat: `crons` (replaced whole), `reported_utc` (the DM's timestamp) and
`source_msg` (the DM's id). A DM older than or as old as the seat's current
`reported_utc` is STALE and skipped. Before any write the registry is copied
to `cron-declared.json.bak-<UTC stamp>`; the write itself is atomic (temp file
+ replace). `--dry-run` prints the same lines and writes nothing.

A seat whose new job ids share none with the ones on file, reported within 30
minutes, prints a `DOUBLON?` line: either the lane re-armed, or two live
sessions of the seat each hold a cron (15/12, myia-ai-01:CoursIA-2: 0f1bbefe
then 339bd8f8, 2 min apart, both `7,37`). The registry still keeps the newest;
only the `CronList` of each session can settle it.

Exit codes: 0 every message filed or knowingly skipped; 1 at least one message
UNREAD (a body to look at by hand); 2 bad input or registry.
"""

import argparse
import datetime as dt
import json
import os
import pathlib
import re
import shutil
import sys
import tempfile

SCHEMA = 'cron-declared/1'
# A list or range separator joins two parts, never ends a field: in "53 */5 * * *, heure locale"
# the comma is prose punctuation, not part of the day-of-week field.
CRON_FIELD = r'[0-9*/]+(?:[,\-][0-9*/]+)*'
CRON_EXPR = re.compile(r'^' + CRON_FIELD + r'(?:\s+' + CRON_FIELD + r'){4}$')
JOB = re.compile(
    r'(?<![0-9a-f])([0-9a-f]{8})\s*[—–-]{1,2}\s*(.+?)\s*\((recurring|one-shot|one shot)\)(.*)$',
    re.IGNORECASE)
NEXT_RUN = re.compile(r'next run\s+(.+?(?:am|pm))(?:\s*\([^)]*\))?\s*(?:local\s*)?:\s*(.*)$',
                      re.IGNORECASE)
NOT_OFFICIAL = re.compile(r'pas la version officielle|not the official', re.IGNORECASE)
# A lane answering the coordinator's relance replies on its thread: "Re: cron-table <seat>" is
# the same official answer as "cron-table <seat>" (15/12, po-2028:CoursIA-2 was ignored for it).
REPLY_PREFIX = re.compile(r'^\s*(?:(?:re|tr|fwd?)\s*:\s*)+', re.IGNORECASE)
STATED = re.compile(r'expression\s*:?\s*`?(' + CRON_FIELD + r'(?:[ \t]+' + CRON_FIELD + r'){4})`?',
                    re.IGNORECASE)
DASHED = re.compile(
    r'(?<![0-9a-f])([0-9a-f]{8})\s*[—–]\s*(.+?)\s*[—–]\s*(.+?)\s*[—–]\s*(recurring|one-shot|one shot)\b'
    r'(?:\s*[—–]\s*(?:prochain tir|next run)\s*:?\s*(.+?(?:am|pm)))?',
    re.IGNORECASE)
LABEL_ID = re.compile(r'^\s*[-*]?\s*id\s*:\s*`?([0-9a-f]{8})`?\s*$', re.IGNORECASE | re.MULTILINE)
LABEL_KIND = re.compile(r'^\s*[-*]?\s*r[ée]current\s*:\s*(.+)$', re.IGNORECASE | re.MULTILINE)
LABEL_NEXT = re.compile(r'^\s*[-*]?\s*(?:prochain tir|next run)\s*:\s*(.+?(?:am|pm))', re.IGNORECASE | re.MULTILINE)
LABEL_PROMPT = re.compile(r'^\s*[-*]?\s*(?:début du prompt|prompt)\s*:\s*(.+?)\s*$', re.IGNORECASE | re.MULTILINE)
EMPTY = re.compile(r'no scheduled jobs', re.IGNORECASE)
GONE = re.compile(r'supprim|delet|remov|ancien|\bold\b', re.IGNORECASE)
SEAT = re.compile(r'^[\w.-]+:[\w.-]+$')
# The free-form line: one job id and one schedule on the same line, whatever sits between them.
EXPR_ANY = re.compile(r'(?<![\w/,*-])(' + CRON_FIELD + r'(?:[ \t]+' + CRON_FIELD + r'){4})(?![\w/*-]|,\S)')
HUMAN_ANY = re.compile(r'every\s+(?:\d+\s*(?:minutes?|min|m|hours?|h)\b|hour)(?:\s+at\s+:\d{1,2})?', re.IGNORECASE)
HEX_ID = re.compile(r'(?<![0-9A-Za-z])([0-9a-f]{8})(?![0-9A-Za-z])')
NOT_A_JOB_ID = re.compile(r'(?:session|transcript|msg|commit|t[êe]te|head|rev(?:ision)?)\W{0,3}$', re.IGNORECASE)
TICK_LEAD = re.compile(r'^\s*[-*]?\s*`([A-Za-z][\w.-]*)`')
# A free line that opens on the job it replaced ("Avant : `9679ea02` — Every 4 hours … — supprimé").
PRIOR_LEAD = re.compile(r'^\s*[-*]?\s*(?:avant|before|previously|pr[ée]c[ée]demment|ancien|old)\b', re.IGNORECASE)
KIND_ONE = re.compile(r'one.?shot|ponctuel', re.IGNORECASE)
KIND_REC = re.compile(r'recurr?ing|r[ée]current', re.IGNORECASE)
FREE_NEXT = re.compile(r'(?:prochain tir|next run)\s*:?\s*(.+?)(?=\s+[—–·|]\s|$)', re.IGNORECASE)
FREE_PROMPT = re.compile(r'(?:d[ée]but du prompt|prompt)\s*:?\s*(.+?)(?=\s+[—–·|]\s|$)', re.IGNORECASE)
PROMPT_HEAD_MAX = 120
DUPLICATE_WINDOW_MIN = 30


def human_to_expr(text):
    """The cron expression behind a CronList human schedule, or None."""
    text = text.strip()
    match = re.fullmatch(r'every\s+(\d+)\s+hours?\s+at\s+:(\d{1,2})', text, re.IGNORECASE)
    if match:
        hours, minute = int(match.group(1)), int(match.group(2))
        return f'{minute} */{hours} * * *' if hours > 1 else f'{minute} * * * *'
    match = re.fullmatch(r'every\s+hour\s+at\s+:(\d{1,2})', text, re.IGNORECASE)
    if match:
        return f'{int(match.group(1))} * * * *'
    match = re.fullmatch(r'every\s+(\d+)\s*(?:minutes?|min|m)', text, re.IGNORECASE)
    if match:
        return f'*/{int(match.group(1))} * * * *'
    return None


def job_ids_named(line):
    """The 8-hex ids of a line that may name a cron: not after a deletion word, not a session/commit id."""
    out = []
    for match in HEX_ID.finditer(line):
        head = line[:match.start()]
        if GONE.search(head) or NOT_A_JOB_ID.search(head):
            continue
        out.append(match)
    return out


def free_job(line):
    """(id, schedule, recurring, next_run, prompt, id_start) of a free-form job line, or None."""
    found = EXPR_ANY.search(line)
    if found and '*' in found.group(1):
        schedule, at = re.sub(r'\s+', ' ', found.group(1)), found.start()
    else:
        found = HUMAN_ANY.search(line)
        if not found:
            return None
        schedule, at = found.group(0), found.start()
    head = line[:at]
    ids = list(HEX_ID.finditer(head))
    ids = [m for m in ids if not NOT_A_JOB_ID.search(head[:m.start()])]
    if ids:
        job_id, start = ids[-1].group(1), ids[-1].start()
    else:
        lead = TICK_LEAD.match(head)
        if not lead:
            return None
        job_id, start = lead.group(1), lead.start(1)
    tail = line[at + len(found.group(0)):]
    recurring = False if KIND_ONE.search(line) else True if KIND_REC.search(line) else None
    next_run = FREE_NEXT.search(tail)
    prompt = FREE_PROMPT.search(tail)
    return (job_id, schedule, recurring, next_run.group(1).strip() if next_run else None,
            prompt.group(1) if prompt else None, start)


def parse_body(body, tz_offset_h=1):
    """Read a cron-table DM body.

    Returns (crons, notes): `crons` is a list of job dicts, [] for an explicit
    `No scheduled jobs`, or None when the body holds neither.
    """
    jobs, notes = [], []
    seen = set()

    def add(job_id, schedule, recurring, next_run, prompt):
        schedule = schedule.strip().strip('`')
        expr = schedule if CRON_EXPR.match(schedule) else human_to_expr(schedule)
        prompt = (prompt or '').strip().strip('`') or None
        if prompt and len(prompt) > PROMPT_HEAD_MAX:
            prompt = prompt[:PROMPT_HEAD_MAX].rstrip()
        jobs.append({'id': job_id, 'expr': expr, 'recurring': recurring,
                     'tz_offset_h': tz_offset_h, 'next_run_local': next_run.strip() if next_run else None,
                     'prompt_head': prompt, 'schedule_text': None if expr == schedule else schedule})

    lines = [line.strip().strip('`') for line in body.splitlines()]
    for line in lines:
        match = JOB.search(line) or DASHED.search(line)
        if match and GONE.search(line[:match.start()]):
            continue
        match = JOB.search(line)
        if match:
            job_id, schedule, kind, tail = match.groups()
            if job_id in seen:
                continue
            seen.add(job_id)
            found = NEXT_RUN.search(tail)
            add(job_id, schedule, kind.lower() == 'recurring',
                found.group(1) if found else None, found.group(2) if found else None)
            continue
        match = DASHED.search(line)
        if match:
            if match.group(1) not in seen:
                job_id, schedule, prompt, kind, next_run = match.groups()
                seen.add(job_id)
                add(job_id, schedule, kind.lower() == 'recurring', next_run, prompt)
    # Free-form lines only after every CronList line: prose naming the job before its CronList line
    # ("CronCreate `603a4cdd` (`7,37 * * * *`, 30 min …)") must not shadow the line that states the recurrence.
    for line in lines:
        if JOB.search(line) or DASHED.search(line):
            continue
        free = free_job(line)
        if free and free[0] not in seen and not GONE.search(line[:free[5]]):
            if GONE.search(line) or PRIOR_LEAD.match(line):
                notes.append(f'{free[0]} écarté : la ligne libre le dit supprimé ou antérieur')
                continue
            job_id, schedule, recurring, next_run, prompt, _ = free
            seen.add(job_id)
            if EMPTY.search(body):
                notes.append(f'{job_id} lu sur une ligne libre d\'un message qui cite aussi « No scheduled jobs » : '
                             'peut-être le job d\'une autre session')
            if recurring is None:
                notes.append(f'{job_id} : récurrence non déclarée')
            add(job_id, schedule, recurring, next_run, prompt)
    if not jobs:
        ids = sorted(set(LABEL_ID.findall(body)))
        stated = STATED.search(body)
        if len(ids) == 1 and stated:
            kind = LABEL_KIND.search(body)
            kind_text = kind.group(1).lower() if kind else ''
            if re.search(r'one.?shot|\bnon\b|\bno\b', kind_text):
                recurring = False
            elif re.search(r'recurring|\boui\b|\byes\b', kind_text):
                recurring = True
            else:
                recurring = None
                notes.append(f'{ids[0]} : récurrence non déclarée')
            next_run = LABEL_NEXT.search(body)
            prompt = LABEL_PROMPT.search(body)
            add(ids[0], re.sub(r'\s+', ' ', stated.group(1)).rstrip(',-/'), recurring,
                next_run.group(1) if next_run else None, prompt.group(1) if prompt else None)
    if jobs:
        stated = sorted({re.sub(r'\s+', ' ', m.group(1)).rstrip(',-/') for m in STATED.finditer(body)})
        if len(jobs) == 1 and len(stated) == 1:
            job = jobs[0]
            if job['expr'] is None:
                job['expr'] = stated[0]
            elif job['expr'] != stated[0]:
                notes.append(f"expression déclarée {stated[0]} ≠ lue {job['expr']} : la déclarée est gardée")
                job['expr'] = stated[0]
        for job in jobs:
            if job['expr'] is None:
                notes.append(f"{job['id']} : horaire non converti « {job['schedule_text']} »")
            if job['schedule_text'] is None:
                del job['schedule_text']
        return jobs, notes
    if EMPTY.search(body):
        live = sorted({m.group(1) for line in body.splitlines() for m in job_ids_named(line)})
        if live:
            notes.append(f'« No scheduled jobs » cité, mais le message nomme {" + ".join(live)} sans ligne '
                         'de job lisible (une autre session ?) : siège laissé tel quel')
            return None, notes
        return [], notes
    return None, notes


def parse_ts(text):
    try:
        moment = dt.datetime.fromisoformat(str(text).replace('Z', '+00:00'))
    except ValueError:
        return None
    if moment.tzinfo is None:
        return None
    return moment.astimezone(dt.timezone.utc)


def load_messages(path):
    raw = pathlib.Path(path).read_text(encoding='utf-8')
    stripped = raw.strip()
    if stripped.startswith('['):
        data = json.loads(stripped)
    else:
        data = [json.loads(line) for line in stripped.splitlines() if line.strip()]
    if not isinstance(data, list) or not all(isinstance(m, dict) for m in data):
        raise ValueError('messages: a JSON list of objects is expected')
    return data


def ingest(registry, messages, tz_offset_h=1, subject_prefix='cron-table'):
    """Apply the messages to the registry in place; return (lines, unread_count, changed)."""
    seats = registry['seats']
    lines, unread, changed = [], 0, False
    ordered = sorted(messages, key=lambda m: str(m.get('timestamp', '')))
    for message in ordered:
        seat = str(message.get('from', '')).strip()
        msg_id = str(message.get('id', '')).strip()
        subject = message.get('subject')
        if subject is not None and not REPLY_PREFIX.sub('', str(subject)).lower().startswith(subject_prefix):
            lines.append(f'IGNORÉ  {seat or "?"} {msg_id} : sujet hors `{subject_prefix}`')
            continue
        if NOT_OFFICIAL.search(str(subject or '')) or NOT_OFFICIAL.search(str(message.get('body', ''))):
            lines.append(f'IGNORÉ  {seat or "?"} {msg_id} : se déclare « pas la version officielle »')
            continue
        moment = parse_ts(message.get('timestamp'))
        if not SEAT.match(seat) or not msg_id or moment is None or not isinstance(message.get('body'), str):
            unread += 1
            lines.append(f'ILLISIBLE {seat or "?"} {msg_id or "?"} : from/id/timestamp/body manquant')
            continue
        crons, notes = parse_body(message['body'], tz_offset_h)
        if crons is None:
            unread += 1
            lines.append(f'ILLISIBLE {seat} {msg_id} : ni ligne CronList ni « No scheduled jobs »')
            lines.extend(f'        note : {note}' for note in notes)
            continue
        stamp = str(message['timestamp'])
        current = seats.get(seat)
        if current and parse_ts(current.get('reported_utc')) and parse_ts(current['reported_utc']) >= moment:
            lines.append(f'PÉRIMÉ  {seat} {msg_id} : registre déjà au {current["reported_utc"]}')
            continue
        verdict = 'MIS À JOUR' if current else 'NOUVEAU'
        if current is None:
            current = seats[seat] = {'reported_utc': None, 'source_msg': None, 'crons': [],
                                     'nominal': None, 'gap': None, 'notes': None}
        before = [job.get('expr') for job in current.get('crons') or []]
        before_ids = {job.get('id') for job in current.get('crons') or []} - {None}
        after_ids = {job['id'] for job in crons}
        previous = parse_ts(current.get('reported_utc'))
        if before_ids and after_ids and not before_ids & after_ids and previous \
                and moment - previous <= dt.timedelta(minutes=DUPLICATE_WINDOW_MIN):
            gap_min = int((moment - previous).total_seconds() // 60)
            lines.append(f'DOUBLON? {seat} : {" + ".join(sorted(before_ids))} puis {" + ".join(sorted(after_ids))} '
                         f'à {gap_min} min d\'écart -- réarmement, ou deux sessions vivantes ? '
                         'demander le CronList de chacune ; le registre garde le dernier')
        current.update({'reported_utc': stamp, 'source_msg': msg_id, 'crons': crons})
        changed = True
        after = [job['expr'] for job in crons]
        shown = ' + '.join(str(e) for e in after) if crons else 'aucun job'
        moved = '' if before == after else f' (avant : {" + ".join(str(e) for e in before) or "aucun"})'
        lines.append(f'{verdict} {seat} {msg_id} : {shown}{moved}')
        lines.extend(f'        note : {note}' for note in notes)
    return lines, unread, changed


def write_registry(path, registry, now):
    path = pathlib.Path(path)
    backup = path.with_name(path.name + '.bak-' + now.strftime('%Y%m%dT%H%M%SZ'))
    shutil.copy2(path, backup)
    registry['updated_utc'] = now.strftime('%Y-%m-%dT%H:%M:%SZ')
    handle, temp = tempfile.mkstemp(prefix='.cron-declared-', suffix='.json', dir=str(path.parent))
    try:
        with os.fdopen(handle, 'w', encoding='utf-8', newline='\n') as out:
            json.dump(registry, out, ensure_ascii=False, indent=1)
            out.write('\n')
        os.replace(temp, path)
    except BaseException:
        if os.path.exists(temp):
            os.unlink(temp)
        raise
    return backup


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.split('\n\n')[0])
    parser.add_argument('--messages', required=True, help='JSON list or NDJSON of {id, from, timestamp, body[, subject]}')
    parser.add_argument('--registry', default=str(pathlib.Path.home() / '.claudish' / 'cron-declared.json'))
    parser.add_argument('--tz-offset-h', type=float, default=1, help='clock of the reporting seats (default UTC+1)')
    parser.add_argument('--dry-run', action='store_true')
    args = parser.parse_args(argv)
    try:
        messages = load_messages(args.messages)
        registry = json.loads(pathlib.Path(args.registry).read_text(encoding='utf-8'))
        if registry.get('schema') != SCHEMA or not isinstance(registry.get('seats'), dict):
            raise ValueError(f'registry: schema {SCHEMA} with a `seats` object expected')
    except (OSError, ValueError) as error:
        print(f'cron-table-ingest: {error}', file=sys.stderr)
        return 2
    offset = int(args.tz_offset_h) if float(args.tz_offset_h).is_integer() else args.tz_offset_h
    lines, unread, changed = ingest(registry, messages, offset)
    for line in lines:
        print(line)
    if changed and not args.dry_run:
        backup = write_registry(args.registry, registry, dt.datetime.now(dt.timezone.utc))
        print(f'registre écrit ; copie avant écriture : {backup}')
    elif changed:
        print('--dry-run : rien écrit')
    else:
        print('registre inchangé')
    return 1 if unread else 0


if __name__ == '__main__':
    sys.exit(main())
