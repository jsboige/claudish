#!/usr/bin/env python3
"""What Claude Code's model selector shows on THIS machine, and the fix for it.

The selector is not a copy of settings.json: Claude Code adds rows of its own. A
role pinned to a bare role name (`claude-sonnet[1m]`, the fleet rule of 13/11) is
an id it does not know, so it offers "Sonnet 4.6 (1M context)" next to it, on every
seat, with no 4.6 in any settings file (user 30/12, measured on 2.1.358). A reader
of settings.json can therefore never see the defect: this script asks Claude Code
itself, through the `initialize` control request, which calls no model.

    settings-picker.py                 print the rows; exit 1 when off canon
    settings-picker.py --apply         write the canon in settings.json
                                       (backup first), then check again
    settings-picker.py --publish       also write the result where
                                       settings-matrix.py reads it for the fleet

The fix is the `modelPicker` setting with `replaceBuiltInOptions: true`; without
that flag the rows are only added to the built-in ones and the stale row stays.
--apply also replaces an older Sol id and sets the sub-agents' model to haiku (user
27/12). A role pinned to a version is reported and left alone: its replacement needs
a `modelSettings` entry of the same name, or the seat falls back to 32k of output.

A new model version is one edit here: each seat's daily run writes it after its next
pull (docs/reference/ops-scripts.md, "The model selector").

The sub-agents' value is the one of the user's 27/12 trial: while CANON_SUBAGENT says
haiku, each daily run writes it back. The end of the trial is an edit of that line.

What is measured is this machine FROM THE CURRENT FOLDER: Claude Code also loads that
folder's own `.claude/settings*.json`, which --apply never writes.

Exit: 0 on canon, 1 off canon, 2 not measured (no Claude Code found, no usable answer,
settings.json unreadable or not writable). A failed --publish is printed on its own line
and leaves the exit code alone.
No secret is read out: only the names in ENV_KEYS are ever looked at.
"""
import argparse
import datetime as dt
import glob
import json
import os
import re
import shutil
import socket
import subprocess
import sys
import threading

CANON_PICKER = {
    "replaceBuiltInOptions": True,
    "options": [
        {"model": "opus", "label": "Opus",
         "description": "Rôle Opus, version décidée par claudish"},
        {"model": "sonnet", "label": "Sonnet",
         "description": "Rôle Sonnet, modèle décidé par claudish selon les quotas"},
        {"model": "haiku", "label": "Haiku",
         "description": "Rôle Haiku, modèle décidé par claudish selon les quotas"},
        {"model": "fable", "label": "Fable",
         "description": "Rôle Fable, version décidée par claudish"},
        {"model": "gpt-6.2-sol", "label": "Sol (GPT-6.2)",
         "description": "OpenAI Pro, analyse lourde, hors cascade"},
    ],
}
CANON_ROWS = {"default"} | {row["model"] for row in CANON_PICKER["options"]}
# The settings a row resolves through. None is a secret; nothing else is read.
ENV_KEYS = (
    "ANTHROPIC_DEFAULT_OPUS_MODEL",
    "ANTHROPIC_DEFAULT_SONNET_MODEL",
    "ANTHROPIC_DEFAULT_HAIKU_MODEL",
    "ANTHROPIC_DEFAULT_FABLE_MODEL",
    "ANTHROPIC_CUSTOM_MODEL_OPTION",
    "CLAUDE_CODE_SUBAGENT_MODEL",
    "CLAUDE_CODE_AUTO_COMPACT_WINDOW",
    "CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS",
)
REPORT_NAME = "claude-picker.json"
CANON_SOL = CANON_PICKER["options"][-1]["model"]
CANON_SUBAGENT = "haiku"


class NotMeasured(Exception):
    """settings.json could not be read or written: no verdict (exit 2)."""


def version_key(path):
    match = re.search(r"claude-code-(\d+(?:\.\d+)*)", path.replace("\\", "/"))
    return tuple(int(n) for n in match.group(1).split(".")) if match else ()


def find_claude():
    """The newest Claude Code of the VS Code extension, else the one on PATH."""
    found = []
    for root in ("~/.vscode", "~/.vscode-insiders", "~/.vscode-server"):
        for name in ("claude.exe", "claude"):
            found += glob.glob(os.path.expanduser(
                root + "/extensions/anthropic.claude-code-*/resources/native-binary/" + name))
    # Numeric order: as text, 2.1.99 would win over 2.1.358.
    return max(found, key=version_key) if found else shutil.which("claude")


def ask_rows(exe, timeout=90):
    """The selector's rows as Claude Code computes them, or None without an answer."""
    # The caller's own session exports its settings; keep them out of the child,
    # which must read them from the file like a new window does.
    env = {k: v for k, v in os.environ.items()
           if not k.startswith(("CLAUDE_CODE_", "ANTHROPIC_DEFAULT_", "ANTHROPIC_CUSTOM_MODEL"))
           and k != "CLAUDECODE"}
    proc = subprocess.Popen(
        [exe, "-p", "--input-format", "stream-json", "--output-format", "stream-json",
         "--verbose", "--strict-mcp-config", "--no-session-persistence",
         "--settings", json.dumps({"disableAllHooks": True})],
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
        text=True, encoding="utf-8", errors="replace", env=env)
    timer = threading.Timer(timeout, proc.kill)
    timer.start()
    try:
        proc.stdin.write(json.dumps({
            "type": "control_request", "request_id": "picker",
            "request": {"subtype": "initialize"}}) + "\n")
        proc.stdin.flush()
        for line in proc.stdout:
            try:
                message = json.loads(line)
            except ValueError:
                continue
            if isinstance(message, dict) and message.get("type") == "control_response":
                answer = message["response"].get("response") or message["response"]
                return [
                    {k: row[k] for k in ("value", "displayName", "resolvedModel") if k in row}
                    for row in answer.get("models", [])
                ] or None
    except (OSError, KeyError, TypeError, AttributeError):
        pass  # An answer of another shape is no answer: never "off canon".
    finally:
        timer.cancel()
        proc.kill()
        proc.wait()
    return None


def row_problems(rows):
    """Every way the list differs from the canon, in words."""
    shown = [row.get("value") for row in rows]
    problems = ["row '%s' (%s) is not in the canon" % (row.get("displayName"), row.get("value"))
                for row in rows if row.get("value") not in CANON_ROWS]
    problems += ["row '%s' is missing" % name for name in sorted(CANON_ROWS - set(shown))]
    return problems


def env_problems(env):
    """The off-canon values among ENV_KEYS, in words."""
    problems = []
    for role in ("opus", "sonnet", "fable"):
        name = "ANTHROPIC_DEFAULT_%s_MODEL" % role.upper()
        if re.match(r"claude-%s-\d" % role, env.get(name, "")):
            problems.append("%s = %s names a version (canon: the role, claude-%s[1m])"
                            % (name, env[name], role))
    option = env.get("ANTHROPIC_CUSTOM_MODEL_OPTION")
    if option and option != CANON_SOL:
        problems.append("ANTHROPIC_CUSTOM_MODEL_OPTION = %s (canon %s)" % (option, CANON_SOL))
    subagent = env.get("CLAUDE_CODE_SUBAGENT_MODEL")
    if subagent != CANON_SUBAGENT:
        problems.append("CLAUDE_CODE_SUBAGENT_MODEL = %s (canon %s)" % (subagent, CANON_SUBAGENT))
    return problems


def canon_settings(settings):
    """A copy of the settings with the canon written in."""
    env = dict(settings.get("env") or {}, CLAUDE_CODE_SUBAGENT_MODEL=CANON_SUBAGENT)
    option = env.get("ANTHROPIC_CUSTOM_MODEL_OPTION", "")
    if re.fullmatch(r"gpt-[\d.]+-sol", option) and option != CANON_SOL:
        env["ANTHROPIC_CUSTOM_MODEL_OPTION"] = CANON_SOL
        env["ANTHROPIC_CUSTOM_MODEL_OPTION_NAME"] = CANON_PICKER["options"][-1]["label"]
        env["ANTHROPIC_CUSTOM_MODEL_OPTION_DESCRIPTION"] = CANON_PICKER["options"][-1]["description"]
    return dict(settings, env=env, modelPicker=CANON_PICKER)


def read_settings(path):
    try:
        with open(path, encoding="utf-8-sig") as f:
            settings = json.load(f)
    except (OSError, ValueError) as exc:
        raise NotMeasured("%s unreadable (%s)" % (os.path.basename(path), type(exc).__name__))
    if not isinstance(settings, dict) or not isinstance(settings.get("env", {}), dict):
        raise NotMeasured("%s is not a settings object" % os.path.basename(path))
    return settings


def apply_canon(path, now=None):
    """Write the canon; return the backup's path, or None when already there."""
    current = read_settings(path)
    settings = canon_settings(current)
    if settings == current:
        return None
    stamp = (now or dt.datetime.now()).strftime("%Y%m%d-%H%M%S")
    backup = "%s.bak-%s" % (path, stamp)
    target = os.path.realpath(path)
    fresh = target + ".new"
    # Written beside the file, then swapped in: a full disk must never leave a seat
    # with an empty settings.json, that is without the proxy's address.
    try:
        shutil.copy2(path, backup)
        with open(fresh, "w", encoding="utf-8", newline="\n") as f:
            f.write(json.dumps(settings, ensure_ascii=False, indent=2) + "\n")
            f.flush()
            os.fsync(f.fileno())
        shutil.copymode(target, fresh)
        os.replace(fresh, target)
    except OSError as exc:
        if os.path.exists(fresh):
            os.remove(fresh)
        raise NotMeasured("%s left as it was: %s" % (os.path.basename(path), exc.strerror or exc))
    return backup


def machine_name():
    return (os.environ.get("ROOSYNC_MACHINE_ID") or socket.gethostname()).lower()


def read_env(path):
    env = read_settings(path).get("env", {})
    return {key: env[key] for key in ENV_KEYS if key in env}


def publish(shared, machine, exe, rows, problems, env):
    folder = os.path.join(shared, "configs", machine)
    if not os.path.isdir(folder):
        raise OSError("no folder for %s under the shared configs" % machine)
    report = {
        "machineId": machine,
        "measuredAt": dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "claudeCode": ".".join(str(n) for n in version_key(exe)) or "unknown",
        "rows": rows,
        "problems": problems,
        "env": env,
    }
    target = os.path.join(folder, REPORT_NAME)
    with open(target, "w", encoding="utf-8") as f:
        json.dump(report, f, ensure_ascii=False, indent=2)
    return target


def main():
    sys.stdout.reconfigure(encoding="utf-8")
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--settings", default=os.path.expanduser("~/.claude/settings.json"))
    ap.add_argument("--apply", action="store_true", help="write the canon (backup first)")
    ap.add_argument("--publish", action="store_true", help="write the result for settings-matrix.py")
    ap.add_argument("--shared", default=os.environ.get("ROOSYNC_SHARED_PATH", ""))
    ap.add_argument("--machine", default=machine_name())
    args = ap.parse_args()
    if args.publish and not args.shared:
        ap.error("--publish needs --shared or ROOSYNC_SHARED_PATH")

    try:
        return measure(args)
    except NotMeasured as exc:
        print("NOT MEASURED: %s" % exc)
        return 2


def measure(args):
    if args.apply:
        backup = apply_canon(args.settings)
        print("settings.json: %s" % ("written, backup %s" % os.path.basename(backup)
                                     if backup else "already on canon"))
    env = read_env(args.settings)
    exe = find_claude()
    rows = ask_rows(exe) if exe else None
    if not rows:
        print("NOT MEASURED: %s" % ("no answer from Claude Code" if exe else "Claude Code not found"))
        return 2
    problems = row_problems(rows) + env_problems(env)
    for row in rows:
        print("  %-14s %-24s -> %s" % (row.get("value"), row.get("displayName"),
                                       row.get("resolvedModel", "?")))
    for key in ENV_KEYS:
        print("  env.%s = %s" % (key, env.get(key, "(absent)")))
    if args.publish:
        try:
            print("published: %s" % publish(args.shared, args.machine, exe, rows, problems, env))
        except OSError as exc:
            print("published: no (%s)" % exc)
    for problem in problems:
        print("OFF CANON: %s" % problem)
    print("verdict: %s" % ("off canon" if problems else "on canon"))
    return 1 if problems else 0


if __name__ == "__main__":
    sys.exit(main())
