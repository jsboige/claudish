#!/usr/bin/env python3
"""seat-takeover.py -- who holds a lane's seat, and what the sessions before it were doing.

The user, 20/12: « Si je parle à quelqu'un il devient le siège quelque soit
le contexte. » And: « la commande "reprise" doit assurer cette transition
douce, avec un organe qui permet facilement de consulter ce que faisait la
tâche précédente avant de s'arrêter. [...] souvent, un crash a figé la
session précédente dont le cron court toujours. »

This reader is that organ, for ONE lane on THIS machine: one Claude Code
projects folder (`~/.claude/projects/<dir>`). It reads, never acts. Nothing
is armed, deleted or posted.

THE SEAT IS THE LAST HUMAN INTERACTION
--------------------------------------
The seat is the session whose transcript holds the most recent message the
user typed. It is NOT the session that wrote last: a frozen session whose
process still lives keeps writing a line at every cron fire, and the rule
the fleet followed before (« the session that keeps the cron arms first »)
made fresh sessions wait behind crashed ones (po-2025:CoursIA and
po-2026:CoursIA-3, 20/12). A user message is recognised, in this order:

  1. a `user` record whose `origin.kind` is `human`. Measured 20/12 on this
     seat: a typed message and a typed `/reprise` carry it; a cron fire is
     `isMeta: true` with no origin; a background-task notification is
     `origin.kind: task-notification`; a message from another session is
     `origin.kind: peer`; a compaction summary carries `isCompactSummary`;
  2. a `queue-operation` line `remove` / `absorbed_mid_turn` whose content is
     plain text: a message typed while a turn was running never becomes a
     `user` line (memory of 05/12). Content opening with `<` (a notification,
     a cross-session message) or equal to a known cron prompt is not one;
  3. only for a record with NO `origin` key at all (an older build): a `user`
     record with text content, neither `isMeta` nor `isCompactSummary`, and
     not opening with `<`.

A session that does not answer is not proven dead: it is simply not the
seat. The reader never says a session is dead. It reports the last write it
can date, and the cron roster's own judgement (`armed`, or `armed (session
silent since ...)`, #1509), which `lane-cron-roster.py` owns.

WHAT IS PRINTED
---------------
Per session written in the window (`--hours`, default 48): its last user
interaction, its last write, its armed crons, the last cron fire it
recorded; then, for the sessions that are NOT the seat, newest first, what
they were doing: working directory and git branch of their last line, last
dashboard post (tags and message id only), the names of their last tools,
the last user message and the last assistant texts (`--tail`, default 3),
each cut to one line. Text is printed because this organ is read by the
lane about its OWN sessions; `--no-text` removes every user and assistant
text for any other use. Obvious secret shapes are masked before printing
(belt only: the fleet rule is that no secret is ever printed).

Exit codes: 0 = a seat is designated and no other session holds a firing
cron; 1 = another session still holds an armed, non-silent cron, so it must
cede at its next wake (save its work, `CronDelete` its own cron, post
`[HANDOVER]`); 3 = no user interaction in the window, so no seat can be
designated (the fallback names the most recently written session, flagged);
2 = the input could not be read, or the reader crashed.

    python scripts/seat-takeover.py                          # lane of the current directory
    python scripts/seat-takeover.py --workspace D:/dev/CoursIA-3
    python scripts/seat-takeover.py --project-dir ~/.claude/projects/d--dev-claudish --json
"""

import argparse
import collections
import importlib.util
import json
import os
import re
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent


def _load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


# The cron roster owns what ARMED means (by effect, #1480), the one-shot
# retirement (#1485), the silence rule (#1509/#1529) and the clock (#1498).
roster = _load("lane_cron_roster", ROOT / "lane-cron-roster.py")

PROMPT_KEY = 80          # a cron prompt is matched on its first characters
TEXT_LIMIT = 280         # one assistant text, one line
USER_TEXT_LIMIT = 200    # one user message, one line
TOOL_TAIL = 6

SECRET_SHAPES = (
    (re.compile(r"sk-[A-Za-z0-9_\-]{12,}"), "sk-<masked>"),
    (re.compile(r"(?i)\b(bearer)\s+[A-Za-z0-9._\-+/=]{8,}"), r"\1 <masked>"),
    (re.compile(r"(?i)\b(api[_-]?key|token|password|secret)(\s*[:=]\s*)\S{8,}"),
     r"\1\2<masked>"),
    (re.compile(r"[A-Za-z0-9_\-+/]{40,}={0,2}"), "<masked>"),
)


def mask(text):
    for shape, replacement in SECRET_SHAPES:
        text = shape.sub(replacement, text)
    return text


def one_line(value, limit):
    text = roster._clean(value, 100000)
    if not text:
        return None
    text = mask(text)
    return text if len(text) <= limit else text[:limit - 1] + "…"


def project_dirs_for(workspace, projects_root):
    """Every projects folder Claude Code keeps for a workspace path.

    Claude Code names it after the absolute path with every character that
    is not a letter or a digit replaced by `-` (`d:\\dev\\claudish` ->
    `d--dev-claudish`). The drive letter's case varies between launches
    (`D:/dev/CoursIA` resolves to the folder listed as `d--dev-CoursIA`
    on po-2025, 20/12), so names are compared case-insensitively. On a
    case-insensitive filesystem that is one folder; on a case-sensitive
    one both spellings can exist, and the lane is their union.
    """
    name = re.sub(r"[^A-Za-z0-9]", "-", os.path.abspath(workspace)).lower()
    found = []
    try:
        children = sorted(os.listdir(projects_root))
    except OSError:
        return found
    for child in children:
        path = os.path.join(projects_root, child)
        if child.lower() == name and os.path.isdir(path):
            found.append(path)
    return found


def _user_text(message):
    """The typed text of a `user` message, or None for a tool result."""
    content = message.get("content")
    if isinstance(content, str):
        return content
    if not isinstance(content, list):
        return None
    texts = []
    for block in content:
        if not isinstance(block, dict):
            continue
        if block.get("type") == "text" and isinstance(block.get("text"), str):
            texts.append(block["text"])
    return " ".join(texts) if texts else None


def _assistant_texts(message):
    out = []
    content = message.get("content")
    if isinstance(content, list):
        for block in content:
            if (isinstance(block, dict) and block.get("type") == "text"
                    and isinstance(block.get("text"), str)
                    and block["text"].strip()):
                out.append(block["text"])
    return out


def _new_session():
    return {
        "human": [],            # (stamp, text) of user records, rule 1 or 3
        "absorbed": [],         # (stamp, text) of mid-turn queue removals
        "meta": [],             # (stamp, text) of isMeta user records
        "prompts": set(),       # cron prompts this session armed
        "assistant": collections.deque(maxlen=12),
        "tools": collections.deque(maxlen=TOOL_TAIL),
        "dashboard": None,
        "cwd": None,
        "branch": None,
        "first": None,
    }


def walk(path, tail):
    """Read ONE transcript into the facts this organ prints."""
    facts = _new_session()
    with open(path, "r", encoding="utf-8", errors="replace") as handle:
        for raw in handle:
            try:
                record = json.loads(raw)
            except ValueError:
                continue
            if not isinstance(record, dict) or record.get("isSidechain"):
                continue
            stamp = roster._parse_ts(record.get("timestamp"))
            if stamp is not None and facts["first"] is None:
                facts["first"] = stamp
            if isinstance(record.get("cwd"), str):
                facts["cwd"] = record["cwd"]
            if isinstance(record.get("gitBranch"), str):
                facts["branch"] = record["gitBranch"]
            kind = record.get("type")
            if kind == "queue-operation":
                content = record.get("content")
                if (record.get("operation") == "remove"
                        and record.get("reason") == "absorbed_mid_turn"
                        and isinstance(content, str) and content.strip()
                        and stamp is not None):
                    facts["absorbed"].append((stamp, content))
                continue
            message = record.get("message")
            if not isinstance(message, dict):
                continue
            if kind == "user":
                text = _user_text(message)
                if text is None or stamp is None:
                    continue
                if record.get("isCompactSummary"):
                    continue
                if record.get("isMeta"):
                    facts["meta"].append((stamp, text))
                    continue
                origin = record.get("origin")
                if isinstance(origin, dict):
                    if origin.get("kind") == "human":
                        facts["human"].append((stamp, text))
                elif "origin" not in record and not text.lstrip().startswith("<"):
                    facts["human"].append((stamp, text))
                continue
            if kind != "assistant":
                continue
            for text in _assistant_texts(message):
                facts["assistant"].append((stamp, text))
            content = message.get("content")
            if not isinstance(content, list):
                continue
            for block in content:
                if not isinstance(block, dict) or block.get("type") != "tool_use":
                    continue
                name = block.get("name")
                if not isinstance(name, str):
                    continue
                facts["tools"].append((stamp, name))
                payload = block.get("input")
                payload = payload if isinstance(payload, dict) else {}
                if name == "CronCreate" and isinstance(payload.get("prompt"), str):
                    facts["prompts"].add(payload["prompt"].strip()[:PROMPT_KEY])
                if (name.endswith("roosync_dashboard")
                        and payload.get("action") == "append"):
                    tags = payload.get("tags")
                    facts["dashboard"] = {
                        "at": stamp,
                        "type": roster._clean(payload.get("type"), 20),
                        "tags": [roster._clean(t, 30) for t in tags
                                 if isinstance(t, str)] if isinstance(tags, list) else [],
                        "message_id": roster._clean(payload.get("messageId"), 100),
                    }
    facts["assistant"] = list(facts["assistant"])[-tail:] if tail > 0 else []
    return facts


def _stamp_text(moment):
    return moment.strftime("%Y-%m-%dT%H:%M:%SZ") if moment else None


def collect(project_dirs, as_of, hours, zone, tail):
    files = sorted(
        p for d in project_dirs for p in roster._listdir(d, "*.jsonl")
        if os.path.isfile(p))
    since = as_of - timedelta(hours=hours) if hours > 0 else None
    chosen = []
    for path in files:
        last = roster._last_write(path)
        if since is None or (last is not None and last >= since):
            chosen.append((path, last))
    sessions = {}
    prompts = set()
    for path, last in chosen:
        sid = os.path.splitext(os.path.basename(path))[0]
        facts = walk(path, tail)
        facts["last_write"] = last
        sessions[sid] = facts
        prompts |= facts["prompts"]
    report, errors = roster.collect([p for p, _ in chosen], None, as_of,
                                    hours, zone) if chosen else ({}, [])
    armed = []
    for workspace in report.values():
        armed.extend(workspace["armed"])
    rows = []
    for sid, facts in sessions.items():
        humans = [(s, t) for s, t in facts["human"]]
        for stamp, text in facts["absorbed"]:
            key = text.strip()[:PROMPT_KEY]
            if text.lstrip().startswith("<") or key in prompts:
                continue
            humans.append((stamp, text))
        if since is not None:
            humans = [(s, t) for s, t in humans if s >= since and s <= as_of]
        humans.sort(key=lambda pair: pair[0])
        fires = [s for s, t in facts["meta"] if t.strip()[:PROMPT_KEY] in prompts]
        crons = [c for c in armed if c["session"] == sid]
        rows.append({
            "session": sid,
            "short": sid[:8],
            "last_human_dt": humans[-1][0] if humans else None,
            "last_human_text": humans[-1][1] if humans else None,
            "human_count": len(humans),
            "first_write": _stamp_text(facts["first"]),
            "last_write": _stamp_text(facts["last_write"]),
            "_last_write_dt": facts["last_write"],
            "last_cron_fire": _stamp_text(max(fires)) if fires else None,
            "crons": [{"id": c["id"], "expression": c["expression"],
                       "recurring": c["recurring"], "armed_at": c["armed_at"],
                       "due_at": c.get("due_at"),
                       "silent_since": c.get("silent_since")} for c in crons],
            "cwd": facts["cwd"],
            "branch": facts["branch"],
            "dashboard": facts["dashboard"],
            "tools": [name for _, name in facts["tools"]],
            "assistant": [(s, t) for s, t in facts["assistant"]],
        })
    seat = None
    rule = None
    with_human = [r for r in rows if r["last_human_dt"] is not None]
    if with_human:
        seat = max(with_human, key=lambda r: (r["last_human_dt"], r["session"]))
        rule = "last-human-interaction"
    elif rows:
        dated = [r for r in rows if r["_last_write_dt"] is not None]
        if dated:
            seat = max(dated, key=lambda r: (r["_last_write_dt"], r["session"]))
            rule = "fallback-last-write"
    for row in rows:
        firing = [c for c in row["crons"] if not c["silent_since"]]
        if seat is not None and row is seat:
            row["role"] = "seat"
        elif firing:
            row["role"] = "cede"
        else:
            row["role"] = "other"
    rows.sort(key=lambda r: (r["_last_write_dt"] or datetime.min.replace(
        tzinfo=timezone.utc)), reverse=True)
    return {"rows": rows, "seat": seat, "rule": rule,
            "transcripts": len(files), "in_window": len(chosen)}, errors


def _cron_text(cron):
    kind = "recurring" if cron["recurring"] else "one-shot"
    text = "%s `%s` %s, armed %s" % (cron["id"], cron["expression"] or "?",
                                     kind, cron["armed_at"] or "?")
    if cron.get("due_at") and not cron["recurring"]:
        text += ", due %s" % cron["due_at"]
    if cron["silent_since"]:
        text += " (session silent since %s)" % cron["silent_since"]
    return text


def render_text(result, label, as_of, hours, me, no_text):
    out = []
    rows = result["rows"]
    seat = result["seat"]
    out.append("seat takeover -- workspace %s, %d session(s) written in the "
               "last %s h of %d transcript(s), as of %s"
               % (label, len(rows), ("%g" % hours) if hours else "all",
                  result["transcripts"], _stamp_text(as_of)))
    if seat is None:
        out.append("no session in the window: nothing to take over")
        return "\n".join(out)
    if result["rule"] == "fallback-last-write":
        out.append("NO USER INTERACTION in the window: no seat can be "
                   "designated by the rule. Fallback, for information: the "
                   "most recently written session is %s." % seat["short"])
    out.append("")
    for row in rows:
        tag = {"seat": "SEAT ", "cede": "CEDE ", "other": "OTHER"}[row["role"]]
        if result["rule"] != "last-human-interaction" and row["role"] == "seat":
            tag = "LAST "
        mine = "  (this session)" if me and row["session"].startswith(me) else ""
        human = (_stamp_text(row["last_human_dt"]) + " (%d in window)"
                 % row["human_count"]) if row["last_human_dt"] else "none in window"
        out.append("%s %s  last user interaction %s ; last write %s%s"
                   % (tag, row["short"], human, row["last_write"] or "?", mine))
        if row["last_cron_fire"]:
            out.append("       last cron fire recorded %s" % row["last_cron_fire"])
        for cron in row["crons"]:
            out.append("       cron %s" % _cron_text(cron))
        if row["role"] == "seat" and result["rule"] == "last-human-interaction":
            out.append("       first post line: [REPRISE] session=%s" % row["short"])
            out.append("       post it only once CronList shows this session's own "
                       "cron armed: an old session cedes on reading it")
        if row["role"] == "cede":
            ids = " ".join(c["id"] for c in row["crons"] if not c["silent_since"])
            out.append("       not the seat: at its next wake it saves its work, "
                       "runs CronDelete %s in ITS OWN session, posts [HANDOVER] "
                       "and starts no work. Nobody deletes it for it; nobody "
                       "waits for it." % ids)
    if me:
        mine = [r for r in rows if r["session"].startswith(me)]
        if mine and seat is not None and mine[0] is not seat and \
                result["rule"] == "last-human-interaction":
            out.append("")
            out.append("THIS SESSION (%s) IS NOT THE SEAT: the user last spoke "
                       "to %s. Cede: save the work, CronDelete your own cron, "
                       "post [HANDOVER], start no work." % (me, seat["short"]))
    previous = [r for r in rows if r is not seat]
    if previous:
        out.append("")
        out.append("What the other sessions were doing (newest first):")
    for row in previous:
        out.append("== %s  cwd %s  branch %s  last write %s"
                   % (row["short"], row["cwd"] or "?", row["branch"] or "?",
                      row["last_write"] or "?"))
        board = row["dashboard"]
        if board:
            out.append("   last dashboard post %s on %s, tags [%s], id %s"
                       % (_stamp_text(board["at"]) or "?", board["type"] or "?",
                          ", ".join(t for t in board["tags"] if t),
                          board["message_id"] or "-"))
        if row["tools"]:
            out.append("   last tools: %s" % ", ".join(row["tools"]))
        if no_text:
            continue
        if row["last_human_text"]:
            out.append("   last user message (%s): %s"
                       % (_stamp_text(row["last_human_dt"]),
                          one_line(row["last_human_text"], USER_TEXT_LIMIT)))
        for stamp, text in row["assistant"]:
            out.append("   %s  %s" % (_stamp_text(stamp) or "?",
                                      one_line(text, TEXT_LIMIT)))
    return "\n".join(out)


def render_json(result, label, as_of, hours, me, no_text):
    rows = []
    for row in result["rows"]:
        item = {k: v for k, v in row.items() if not k.startswith("_")}
        item["last_human"] = _stamp_text(row["last_human_dt"])
        del item["last_human_dt"]
        if row["dashboard"]:
            item["dashboard"] = dict(row["dashboard"])
            item["dashboard"]["at"] = _stamp_text(row["dashboard"]["at"])
        if no_text:
            item["last_human_text"] = None
            item["assistant"] = []
        else:
            item["last_human_text"] = one_line(row["last_human_text"],
                                               USER_TEXT_LIMIT)
            item["assistant"] = [{"at": _stamp_text(s),
                                  "text": one_line(t, TEXT_LIMIT)}
                                 for s, t in row["assistant"]]
        rows.append(item)
    seat = result["seat"]
    return json.dumps({
        "workspace": label,
        "as_of": _stamp_text(as_of),
        "hours": hours,
        "rule": result["rule"],
        "seat": seat["session"] if seat else None,
        "me": me,
        "transcripts": result["transcripts"],
        "sessions": rows,
    }, ensure_ascii=False, indent=2)


def main(argv=None):
    parser = argparse.ArgumentParser(
        prog="seat-takeover.py",
        description="Who holds a lane's seat (the last user interaction) and "
                    "what the sessions before it were doing. A reader: arms, "
                    "deletes and posts nothing.")
    parser.add_argument("--workspace", metavar="PATH",
                        help="the lane's workspace path (default: the current "
                             "directory)")
    parser.add_argument("--project-dir", metavar="DIR",
                        help="the lane's Claude Code projects folder, instead "
                             "of deriving it from --workspace")
    parser.add_argument("--projects-root", metavar="DIR",
                        default=os.path.join(os.path.expanduser("~"), ".claude",
                                             "projects"),
                        help="where the projects folders live (default "
                             "~/.claude/projects)")
    parser.add_argument("--hours", default="48",
                        help="sessions written in the last HOURS (default 48; "
                             "0 = every transcript)")
    parser.add_argument("--as-of", metavar="WHEN",
                        help="read as of this ISO 8601 instant (default: now)")
    parser.add_argument("--tz", metavar="OFFSET",
                        help="the clock the cron expressions were armed on "
                             "(default: this host's), as in lane-cron-roster.py")
    parser.add_argument("--tail", type=int, default=3,
                        help="assistant texts printed per session (default 3)")
    parser.add_argument("--me", metavar="SESSION",
                        help="this session's id or prefix (default: "
                             "CLAUDE_CODE_SESSION_ID)")
    parser.add_argument("--no-text", action="store_true",
                        help="print no user or assistant text")
    parser.add_argument("--json", action="store_true",
                        help="machine-readable output")
    args = parser.parse_args(
        roster._one_token_clock(sys.argv[1:] if argv is None else argv))

    if args.project_dir:
        if not os.path.isdir(args.project_dir):
            print("seat-takeover: no such directory: %s" % args.project_dir,
                  file=sys.stderr)
            return 2
        project_dirs = [args.project_dir]
    else:
        workspace = args.workspace or os.getcwd()
        project_dirs = project_dirs_for(workspace, args.projects_root)
        if not project_dirs:
            print("seat-takeover: no projects folder for workspace %s under %s"
                  % (workspace, args.projects_root), file=sys.stderr)
            return 2
    as_of = (datetime.now(timezone.utc) if args.as_of is None
             else roster._parse_ts(args.as_of))
    if as_of is None:
        print("seat-takeover: --as-of is not an ISO 8601 instant",
              file=sys.stderr)
        return 2
    hours = roster._hours(args.hours)
    if hours is None:
        print("seat-takeover: --hours is not a number of hours >= 0",
              file=sys.stderr)
        return 2
    zone = roster._parse_zone(args.tz)
    if args.tz is not None and zone is None:
        print("seat-takeover: --tz is not a UTC offset", file=sys.stderr)
        return 2
    me = args.me if args.me is not None else os.environ.get(
        "CLAUDE_CODE_SESSION_ID")
    me = (me or "").strip() or None
    result, errors = collect(project_dirs, as_of, hours, zone,
                             max(0, args.tail))
    if errors:
        for message in errors:
            print("seat-takeover: %s" % message, file=sys.stderr)
        return 2
    label = " + ".join(os.path.basename(os.path.normpath(d))
                       for d in project_dirs)
    render = render_json if args.json else render_text
    print(render(result, label, as_of, hours, me, args.no_text))
    if result["rule"] == "fallback-last-write":
        return 3
    if any(row["role"] == "cede" for row in result["rows"]):
        return 1
    return 0


def _run_guarded(argv=None):
    try:
        return main(argv)
    except Exception as exc:
        print("seat-takeover: unexpected error (%s): %s -- the reader crashed; "
              "exit 2; nothing was armed, changed or deleted"
              % (type(exc).__name__, roster._clean(str(exc), 160) or "no message"),
              file=sys.stderr)
        return 2


if __name__ == "__main__":
    for stream in (sys.stdout, sys.stderr):
        reconfigure = getattr(stream, "reconfigure", None)
        if reconfigure is not None:
            try:
                reconfigure(encoding="utf-8", errors="replace")
            except (ValueError, OSError):
                pass
    sys.exit(_run_guarded())
