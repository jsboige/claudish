#!/usr/bin/env python3
"""lane-relaunch.py -- open the next session of a lane once the last one handed over.

The user, 30/12: « Est-ce que tu pourras etudier le moyen de le faire
toi-meme? [...] Le point crucial est que je puisse bien repasser tes
nouvelles sessions en foreground a partir de l'historique ou elles devraient
apparaitre ». This tool starts the new session as a Claude Code BACKGROUND
session (`claude --bg`), on THIS machine only.

WHY A BACKGROUND SESSION, AND NOT `claude -p` (measured 30/12, client 2.1.358)
------------------------------------------------------------------------------
The history list of the VS Code extension hides three kinds of transcript:
an `sdk-*` entrypoint (what `claude -p` writes, so what the dashboard
listener's WAKE writes), a `daemon`/`daemon-worker` session, and a NESTED
session, that is one started with the variables of another session in its
environment. A `claude --bg` session started from a clean environment is
none of them: entrypoint `cli`, kind `bg`. Its cron arms and fires, the
user's MCP servers answer, and the client documents that a pending scheduled
task keeps the process alive (an idle one is stopped after about an hour).

IT STAYS IN THE LANE'S FOLDER (measured 30/12, two real launches)
-----------------------------------------------------------------
By default the client refuses that a background session writes in the shared
checkout: the first Write sends it into a worktree of its own. Its transcript
then MOVES to that worktree's history folder and it opens an empty memory: the
user no longer finds the lane where it was, nor does seat-takeover.py. The
launch therefore carries `worktree.bgIsolation: none`, the setting that refusal
names, for this one session: no settings file is touched, any other background
session keeps the guard. The guard is there against two sessions in one
checkout; here the previous one has handed over, checked below.

TAKING THE SESSION BACK
-----------------------
While it runs in the background, opening it from the history is REFUSED by
the client (« That session is running in the background »): the lane cannot
be split in two. `--give-back <id>` stops it; the history then opens it under
the same id, with its whole conversation and its armed cron.

WHAT IT REFUSES
---------------
Without `--apply` nothing starts. With it, the lane must have handed over: a
dashboard post that opens with `[HANDOVER]`, no message typed by the user and
no other dashboard post after it, no session of the folder still holding a firing cron, no write for
`--quiet` minutes, no background session already in that folder. A lane that
died without a handover is refused too: that one is the user's call.

It never answers a consent question in the user's place. Two are theirs, once
each: trusting the folder, and accepting that a session nobody watches acts
without asking (`claude --dangerously-skip-permissions`, typed once in a
terminal of the machine). The tool prints the gesture and stops. The MCP
servers a project declares in its own `.mcp.json` need such an approval as
well: they are left out, and named.

STARTED IS NOT ARMED
--------------------
A lane without a cron never fires again. The first prompt therefore gives the
order to arm it, itself: `/reprise` §0 does not let a session arm on a
`/reprise` that comes from a peer, so the prompt names the mandate and never
pretends that the user typed the command. The proof is the new session's
`[REPRISE]` post, which carries the cron's id: until it is read, the lane is
started, not back.

Exit codes: 0 = done, or the dry run found nothing against it; 1 = refused,
the reasons are printed; 2 = an input could not be read or the client failed.

    python scripts/lane-relaunch.py --lane <machine:workspace> --workspace <clone>
    python scripts/lane-relaunch.py --lane <machine:workspace> --workspace <clone> --model "opus[1m]" --apply
    python scripts/lane-relaunch.py --list
    python scripts/lane-relaunch.py --give-back <id>
"""

import argparse
import glob
import json
import os
import re
import shutil
import subprocess
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent
HOME = Path(os.path.expanduser("~"))
DASHBOARD_TOOL = "roosync_dashboard"
# The tag first, or right after a lane signature: « **Claude Code @ m:w** — [HANDOVER] ». Whose signature is not checked.
OPENS_WITH_HANDOVER = re.compile(r"[\s*#]*(?:Claude Code @ [\w.:-]+[\s*]*[—–-][\s*]*)?\[HANDOVER\]")
# Everything a running session exports. Left in, the new session is written as
# NESTED and the extension's history hides it.
INHERITED = re.compile(r"^(CLAUDE|ANTHROPIC_|VSCODE_|ELECTRON_|MCP_|AI_AGENT)", re.I)
# Given to the one session started here, never written in a settings file.
IN_PLACE = '{"worktree": {"bgIsolation": "none"}}'
PROMPT = (
    "Relance de la lane {lane} par le siege du hub claudish, sur mandat du user du 30/12/2026 "
    "(« tu as relance une nouvelle session par derriere [...] que je puisse bien repasser tes nouvelles "
    "sessions en foreground a partir de l'historique »). "
    "La session precedente {old} a rendu la main a {when} et n'a plus de cron. Tu es la session "
    "titulaire de cette lane, pas un WAKE ni un worker : le user n'a pas tape /reprise, c'est ce "
    "mandat qui te dit d'armer. Dans l'ordre : "
    "1) lis la passation (memory/handover-*.md de ce dossier et le dernier [HANDOVER] de la lane) ; "
    "2) CronList ; si le cron de la lane manque, CronCreate avec l'expression et le prompt exacts de "
    "la passation, puis CronList de preuve ; expression ou prompt introuvable : poste [BLOCKED] et "
    "dis lequel, n'en invente pas ; "
    "3) poste [REPRISE] session=<id8> avec l'id du cron et son prochain tir, en disant que tu es une "
    "session d'arriere-plan nommee « {name} » ; "
    "4) suis les sections 2 a 5 de ~/.claude/commands/reprise.md et finis ce que la passation laisse. "
    "Le user peut rouvrir cette session depuis son historique a tout moment."
)


class Refused(Exception):
    """The input could not be read, or the client failed (exit 2)."""


def norm(path):
    return os.path.normcase(os.path.abspath(path)).replace("\\", "/").rstrip("/").lower()


def client_path():
    """The client VS Code itself runs: the newest installed extension's."""
    found = []
    for path in glob.glob(str(HOME / ".vscode/extensions/anthropic.claude-code-*/resources/native-binary/claude*")):
        version = re.search(r"claude-code-(\d+)\.(\d+)\.(\d+)", path)
        if version:
            found.append((tuple(int(x) for x in version.groups()), path))
    path = max(found)[1] if found else shutil.which("claude")
    if not path:
        raise Refused("no Claude Code client found on this machine")
    return path


def clean_env(env):
    return {k: v for k, v in env.items() if not INHERITED.match(k)}


def run_client(args, cwd=None, timeout=90):
    try:
        done = subprocess.run([client_path(), *args], cwd=cwd, env=clean_env(os.environ),
                              stdin=subprocess.DEVNULL, capture_output=True, text=True,
                              encoding="utf-8", errors="replace", timeout=timeout)
    except (OSError, subprocess.TimeoutExpired) as exc:
        raise Refused("the client did not answer: %s" % type(exc).__name__)
    return done.returncode, done.stdout, done.stderr


def background_sessions():
    code, out, err = run_client(["agents", "--json", "--all"])
    if code != 0:
        raise Refused("`claude agents` exit %s: %s" % (code, err.strip()[:200]))
    try:
        rows = json.loads(out)
    except ValueError:
        raise Refused("`claude agents` did not print JSON")
    return [row for row in rows if row.get("kind") == "background"]


def read_config(path):
    """Two facts of ~/.claude.json, nothing else: it also holds credentials."""
    try:
        data = json.loads(Path(path).read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        raise Refused("%s unreadable: %s" % (path, type(exc).__name__))
    trusted = [folder for folder, entry in (data.get("projects") or {}).items()
               if isinstance(entry, dict) and entry.get("hasTrustDialogAccepted")]
    return trusted, sorted(data.get("mcpServers") or {})


def project_servers(workspace):
    try:
        data = json.loads((Path(workspace) / ".mcp.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return []
    return sorted(data.get("mcpServers") or {})


def seat_report(workspace, hours):
    """The lane's sessions and crons, as seat-takeover.py reads them."""
    done = subprocess.run([sys.executable, "-X", "utf8", str(ROOT / "seat-takeover.py"), "--workspace",
                           workspace, "--hours", str(hours), "--json", "--no-text"],
                          capture_output=True, text=True, encoding="utf-8", errors="replace")
    if done.returncode not in (0, 1, 3):
        raise Refused("seat-takeover.py exit %s: %s" % (done.returncode, done.stderr.strip()[-200:]))
    return json.loads(done.stdout)


def handover_at(transcript):
    """(when this session last posted a message that OPENS with [HANDOVER], when it posted
    another one after that).

    A message that merely cites the tag (« no [HANDOVER] seen yet ») is not a handover.
    """
    last = after = None
    with open(transcript, encoding="utf-8", errors="replace") as handle:
        for raw in handle:
            if DASHBOARD_TOOL not in raw:
                continue
            try:
                record = json.loads(raw)
            except ValueError:
                continue
            content = (record.get("message") or {}).get("content")
            for block in content if isinstance(content, list) else []:
                if not (isinstance(block, dict) and block.get("type") == "tool_use"
                        and str(block.get("name", "")).endswith(DASHBOARD_TOOL)):
                    continue
                given = block.get("input") or {}
                if given.get("action") != "append":
                    continue
                opens = OPENS_WITH_HANDOVER.match(str(given.get("content") or ""))
                at = record.get("timestamp")
                if opens or "HANDOVER" in (given.get("tags") or []):
                    last, after = at or last, None
                elif last:
                    after = at or after
    return last, after


def parse_ts(value):
    return datetime.fromisoformat(value.replace("Z", "+00:00")) if value else None


def judge(sessions, handovers, live, now, quiet_minutes, hours):
    """(reasons against a relaunch, the session that handed over)."""
    reasons = []
    for row in live:
        if row.get("state") != "stopped":
            reasons.append("a background session already runs in this folder: %s « %s »"
                           % (row.get("id"), row.get("name")))
    if not sessions:
        return reasons + ["no session of this folder in the last %g h: nothing handed over" % hours], None
    for session in sessions:
        firing = [cron["id"] for cron in session["crons"] if not cron.get("silent_since")]
        if firing:
            reasons.append("session %s still holds cron %s" % (session["short"], ", ".join(firing)))
    done = [(parse_ts(at), sid, after) for sid, (at, after) in handovers.items() if at]
    if not done:
        return reasons + ["no [HANDOVER] posted from this folder in the last %g h (--hours reads further back)"
                          % hours], None
    when, old, after = max(done, key=lambda item: item[0])
    if after:
        # The handover is the last thing a lane writes: a later post means it went on.
        reasons.append("session %s posted again at %s, after its handover"
                       % (old[:8], parse_ts(after).strftime("%d/%m %H:%MZ")))
    for session in sessions:
        human = parse_ts(session.get("last_human"))
        if human and human > when:
            reasons.append("the user typed in session %s at %s, after the handover"
                           % (session["short"], human.strftime("%H:%MZ")))
        wrote = parse_ts(session.get("last_write"))
        if wrote and now - wrote < timedelta(minutes=quiet_minutes):
            reasons.append("session %s wrote %d s ago" % (session["short"], (now - wrote).total_seconds()))
    return reasons, (old, when)


def relaunch(args):
    now = datetime.now(timezone.utc)
    config = HOME / ".claude.json"
    trusted, servers = read_config(config)
    folder = next((path for path in trusted if norm(path) == norm(args.workspace)), None)
    report = seat_report(args.workspace, args.hours)
    transcripts = {Path(path).stem: path for path in
                   glob.glob(str(HOME / ".claude/projects" / glob.escape(report["workspace"]) / "*.jsonl"))}
    handovers = {s["session"]: handover_at(transcripts[s["session"]])
                 for s in report["sessions"] if s["session"] in transcripts}
    live = [row for row in background_sessions() if norm(row.get("cwd") or "") == norm(args.workspace)]
    reasons, old = judge(report["sessions"], handovers, live, now, args.quiet, args.hours)
    if folder is None:
        reasons.append("the folder is not trusted by the client: run `claude` in it once and accept")
    left_out = [name for name in project_servers(args.workspace) if name not in servers]
    if left_out:
        print("not loaded (declared by the project, never approved for this client): " + ", ".join(left_out))
    if reasons:
        print("REFUSED %s" % args.lane)
        for reason in reasons:
            print("  - " + reason)
        return 1
    name = "%s - relancee %s" % (args.lane, now.astimezone().strftime("%d/%m %Hh%M"))
    prompt = PROMPT.format(lane=args.lane, old=old[0][:8], when=old[1].strftime("%d/%m %H:%MZ"), name=name)
    if not args.apply:
        print("READY %s: session %s handed over at %s; --apply starts « %s »"
              % (args.lane, old[0][:8], old[1].strftime("%d/%m %H:%MZ"), name))
        return 0
    command = ["--bg", "-n", name, "--permission-mode", "bypassPermissions", "--settings", IN_PLACE,
               "--strict-mcp-config", "--mcp-config=%s" % config]
    if args.model:
        command += ["--model", args.model]
    code, out, err = run_client(command + [prompt], cwd=folder.replace("/", os.sep))
    started = re.search(r"backgrounded\s+\S+\s+([0-9a-f]{8})", out)
    if code != 0 or not started:
        if "disclaimer" in err:
            print("REFUSED %s\n  - the user has never accepted, on this machine, that an unwatched session acts "
                  "without asking: `claude --dangerously-skip-permissions`, once, in a terminal" % args.lane)
            return 1
        raise Refused("the client did not start the session (exit %s): %s" % (code, (err or out).strip()[:300]))
    print("STARTED %s « %s » id=%s" % (args.lane, name, started.group(1)))
    print("not back yet: read its [REPRISE] post, which must carry the id of its cron")
    print("to open it in VS Code: --give-back %s, then the history" % started.group(1))
    return 0


def list_sessions():
    rows = background_sessions()
    for row in rows:
        print("%s  %-8s  %s  (%s)" % (row.get("id"), row.get("state"), row.get("name"), row.get("cwd")))
    if not rows:
        print("no background session on this machine")
    return 0


def give_back(prefix, now):
    row = next((r for r in background_sessions() if str(r.get("id", "")).startswith(prefix)), None)
    if row is None:
        print("REFUSED: no background session %s on this machine" % prefix)
        return 1
    if row.get("state") != "stopped":
        if row.get("status") == "busy" and not now:
            print("REFUSED: « %s » is in the middle of a turn; wait, or add --now to cut it" % row.get("name"))
            return 1
        code, _out, err = run_client(["stop", row["id"]])
        if code != 0:
            raise Refused("`claude stop` exit %s: %s" % (code, err.strip()[:200]))
    print("GIVEN BACK « %s »: open it from the VS Code history (session %s)" % (row.get("name"), row.get("sessionId")))
    return 0


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--lane", help="machine:workspace, used in the session's name")
    parser.add_argument("--workspace", help="the lane's clone")
    parser.add_argument("--model", help="the lane's model; default: the client's settings")
    parser.add_argument("--hours", type=float, default=96.0, help="how far back a session is read")
    parser.add_argument("--quiet", type=float, default=5.0, help="minutes without a write before a relaunch")
    parser.add_argument("--apply", action="store_true", help="start the session (default: dry run)")
    parser.add_argument("--list", action="store_true", help="the background sessions of this machine")
    parser.add_argument("--give-back", metavar="ID", help="stop a session so the history can open it")
    parser.add_argument("--now", action="store_true", help="with --give-back: even in the middle of a turn")
    args = parser.parse_args(argv)
    try:
        if args.list:
            return list_sessions()
        if args.give_back:
            return give_back(args.give_back, args.now)
        if not (args.lane and args.workspace):
            parser.error("--lane and --workspace are required")
        return relaunch(args)
    except Refused as exc:
        print("UNREADABLE: %s" % exc, file=sys.stderr)
        return 2


if __name__ == "__main__":
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8", errors="replace")
    sys.exit(main())
