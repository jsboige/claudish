#!/usr/bin/env python3
"""Pins for scripts/lane-relaunch.py (user mandate 30/12).

What would hurt: two sessions on one lane, a session the user cannot find in
the VS Code history, a consent answered in the user's place, a turn cut while
handing a session back. No client is started and no real transcript is read.

Run standalone: python -I scripts/tests/test_lane_relaunch.py
"""

import contextlib
import importlib.util
import io
import json
import pathlib
import shutil
import sys
import tempfile
from datetime import datetime, timezone

SCRIPT = pathlib.Path(__file__).resolve().parents[1] / "lane-relaunch.py"
spec = importlib.util.spec_from_file_location("lane_relaunch", SCRIPT)
tool = importlib.util.module_from_spec(spec)
spec.loader.exec_module(tool)

NOW = datetime(2026, 12, 30, 15, 0, tzinfo=timezone.utc)
OLD = "aaaaaaaa-0000-0000-0000-000000000000"
HANDED = "2026-12-30T14:00:00Z"


def session(sid=OLD, crons=(), human="2026-12-30T13:00:00Z", wrote="2026-12-30T14:01:00Z"):
    return {"session": sid, "short": sid[:8], "last_human": human, "last_write": wrote,
            "crons": [{"id": c, "silent_since": s} for c, s in crons]}


def judge(sessions, handovers=None, live=()):
    return tool.judge(sessions, {OLD: (HANDED, None)} if handovers is None else handovers, list(live), NOW, 5, 96)


def test_a_handed_over_lane_is_ready():
    reasons, old = judge([session()])
    assert reasons == [], reasons
    assert old[0] == OLD


def test_each_reason_refuses():
    cases = {
        "still holds cron": judge([session(crons=[("c1", None)])]),
        "no [HANDOVER] posted from this folder in the last 96 h": judge([session()], handovers={OLD: (None, None)}),
        "posted again at 30/12 14:03Z": judge([session()], handovers={OLD: (HANDED, "2026-12-30T14:03:00Z")}),
        "after the handover": judge([session(human="2026-12-30T14:30:00Z")]),
        "wrote": judge([session(wrote="2026-12-30T14:58:00Z")]),
        "already runs": judge([session()], live=[{"id": "b1", "name": "n", "state": "working"}]),
        "in the last 96 h: nothing handed over": judge([]),
    }
    for words, (reasons, _old) in cases.items():
        assert len(reasons) == 1 and words in reasons[0], (words, reasons)


def test_a_newer_session_of_the_lane_refuses():
    newer = session("bbbbbbbb-0000-0000-0000-000000000000", human="2026-12-30T14:20:00Z")
    reasons, _old = judge([session(), newer])
    assert any("bbbbbbbb" in r for r in reasons), reasons


def test_a_silent_cron_and_a_stopped_session_do_not_refuse():
    reasons, _old = judge([session(crons=[("c1", "2026-12-29T00:00:00Z")])],
                          live=[{"id": "b1", "name": "n", "state": "stopped"}])
    assert reasons == [], reasons


def post(content, action="append", tags=None, at=HANDED):
    given = {"action": action, "content": content}
    if tags:
        given["tags"] = tags
    return json.dumps({"timestamp": at, "message": {"content": [
        {"type": "tool_use", "name": "mcp__roo-state-manager__roosync_dashboard", "input": given}]}})


def test_only_a_post_that_opens_with_the_tag_is_a_handover(tmp_path):
    def read(*lines):
        path = tmp_path / "t.jsonl"
        path.write_text("\n".join(lines), encoding="utf-8")
        return tool.handover_at(path)
    assert read(post("[HANDOVER] lane rendue")) == (HANDED, None)
    assert read(post("**[HANDOVER]** lane rendue")) == (HANDED, None)
    assert read(post("fin", tags=["HANDOVER"])) == (HANDED, None)
    # Two real posts of one lane, which signs before the tag (27/12 and 31/12).
    signed = "**Claude Code @ myia-po-2025:2025-Epita-Intelligence-Symbolique"
    assert read(post(signed + "** — [HANDOVER] 31/12 10:24Z")) == (HANDED, None)
    assert read(post(signed + " — [HANDOVER] avant redémarrage** : fin")) == (HANDED, None)
    assert read(post(signed + "** — [INFO] no [HANDOVER] seen yet")) == (None, None)
    assert read(post("[INFO] no [HANDOVER] seen yet")) == (None, None)
    assert read(post("> [HANDOVER] lane rendue")) == (None, None)  # a quote
    assert read(post("[HANDOVER]", action="read")) == (None, None)


def test_a_post_after_the_handover_is_seen(tmp_path):
    def read(*lines):
        path = tmp_path / "t.jsonl"
        path.write_text("\n".join(lines), encoding="utf-8")
        return tool.handover_at(path)
    before, later = "2026-12-30T13:00:00Z", "2026-12-30T14:03:00Z"
    assert read(post("[DONE] fin", at=before), post("[HANDOVER] x")) == (HANDED, None)
    assert read(post("[HANDOVER] x"), post("[INFO] encore un mot", at=later)) == (HANDED, later)
    assert read(post("[HANDOVER] x"), post("lecture", action="read", at=later)) == (HANDED, None)
    # It handed over again: the last handover counts, not the posts before it.
    assert read(post("[HANDOVER] x", at=before), post("[INFO] y"), post("[HANDOVER] z", at=later)) == (later, None)


def test_the_prompt_arms_by_itself():
    # /reprise refuses to arm on a peer's /reprise: the order must be in the prompt.
    prompt = tool.PROMPT.format(lane="m:w", old="aaaaaaaa", when="30/12 14:00Z", name="n")
    assert "CronCreate" in prompt and "[REPRISE]" in prompt and "[BLOCKED]" in prompt
    assert "comme si le user" not in prompt and "n'a pas tape /reprise" in prompt


def test_the_environment_of_the_caller_is_dropped():
    kept = tool.clean_env({"CLAUDECODE": "1", "CLAUDE_CODE_CHILD_SESSION": "1", "ANTHROPIC_BASE_URL": "x",
                           "VSCODE_PID": "1", "MCP_TIMEOUT": "1", "PATH": "p", "USERPROFILE": "u"})
    assert kept == {"PATH": "p", "USERPROFILE": "u"}, kept


def with_lane(root, sessions, client, trusted=True, argv=(), local=None, switched_off=(), workspace=None, also=()):
    """Run main() on a fake home; `client` answers instead of Claude Code.
    `local` is the text of the clone's settings.local.json.
    `workspace` is the text given to --workspace (default: the clone's path).
    `also` are other trusted folders, written before the clone's."""
    clone = root / "clone"
    (clone / ".claude").mkdir(parents=True, exist_ok=True)
    answers_file = clone / ".claude" / "settings.local.json"
    answers_file.unlink(missing_ok=True)
    if local is not None:
        answers_file.write_text(local, encoding="utf-8")
    (clone / ".mcp.json").write_text('{"mcpServers": {"known": {}, "stranger": {}}}', encoding="utf-8")
    projects = {folder: {"hasTrustDialogAccepted": True, "disabledMcpServers": []} for folder in also}
    projects[str(clone)] = {"hasTrustDialogAccepted": trusted, "disabledMcpServers": list(switched_off)}
    (root / ".claude.json").write_text(json.dumps({
        "projects": projects,
        "mcpServers": {"known": {"env": {"K": "SECRET-VALUE"}}}}), encoding="utf-8")
    folder = root / ".claude/projects/lane"
    folder.mkdir(parents=True, exist_ok=True)
    (folder / (OLD + ".jsonl")).write_text(post("[HANDOVER] rendu"), encoding="utf-8")
    calls = []

    def fake(args, cwd=None, timeout=90):
        calls.append((args, cwd))
        return client(args)

    def report(workspace, hours):
        print("read back %g h" % hours)
        return {"workspace": "lane", "sessions": sessions}
    saved = tool.HOME, tool.run_client, tool.seat_report
    tool.HOME, tool.run_client = root, fake
    tool.seat_report = report
    out = io.StringIO()
    try:
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(out):
            code = tool.main(["--lane", "m:w", "--workspace", workspace or str(clone), *argv])
    finally:
        tool.HOME, tool.run_client, tool.seat_report = saved
    return code, out.getvalue(), [c for c in calls if "--bg" in c[0]], str(clone)


def answers(start=(0, "backgrounded \u00b7 1234abcd \u00b7 n\n", "")):
    return lambda args: (0, "[]", "") if args[0] == "agents" else start


def test_a_dry_run_starts_nothing(tmp_path):
    code, out, started, _clone = with_lane(tmp_path, [session()], answers())
    assert code == 0 and "READY" in out and started == [], out


def test_the_default_window_reaches_past_a_weekend(tmp_path):
    # A lane that handed over on Friday evening is still found on Monday.
    code, out, _started, _clone = with_lane(tmp_path, [], answers())
    assert code == 1 and "read back 96 h" in out and "in the last 96 h: nothing handed over" in out, out


def test_apply_starts_one_named_session_in_the_trusted_folder(tmp_path):
    code, out, started, clone = with_lane(tmp_path, [session()], answers(), argv=["--apply", "--model", "opus[1m]"])
    assert code == 0 and "id=1234abcd" in out, out
    (args, cwd), = started
    assert args[args.index("-n") + 1].startswith("m:w - relancee ")
    assert "--strict-mcp-config" in args and args[args.index("--model") + 1] == "opus[1m]"
    assert tool.norm(cwd) == tool.norm(clone)
    # Without it the first Write moves the transcript to a worktree's history.
    assert json.loads(args[args.index("--settings") + 1]) == {"worktree": {"bgIsolation": "none"}}
    assert "stranger" in out and "SECRET-VALUE" not in out


def servers_of(out):
    """The two printed lists: (loaded, left out)."""
    def read(head):
        line = next((row for row in out.splitlines() if row.startswith(head)), None)
        return line and line[len(head):].split(", ")
    return read("MCP servers loaded: "), read("MCP servers left out on purpose: ")


def launch(root, *argv, **kw):
    code, out, started, _clone = with_lane(root, [session()], answers(), argv=["--apply", *argv], **kw)
    args = started[0][0] if started else None
    return code, out, args, args and json.loads(args[args.index("--settings") + 1])


def test_a_project_server_without_an_answer_keeps_the_machine_s_servers_only(tmp_path):
    for local in (None, "{}", '{"enabledMcpjsonServers": ["known"]}'):
        code, out, args, _settings = launch(tmp_path, local=local)
        assert code == 0 and "--strict-mcp-config" in args, (local, out)
        assert servers_of(out) == (["known"], None), (local, out)
        assert "never answered for: " in out and "stranger" in out, (local, out)


def test_once_all_are_answered_the_project_s_servers_load(tmp_path):
    # The lane myia-po-2025:CoursIA lives on its notebook server: a strict list would drop it.
    for local in ('{"enabledMcpjsonServers": ["known", "stranger"]}', '{"enableAllProjectMcpServers": true}'):
        code, out, args, settings = launch(tmp_path, local=local)
        assert code == 0 and not [a for a in args if "mcp-config" in a], (local, args)
        assert servers_of(out) == (["known", "stranger"], None) and "never answered" not in out, (local, out)
        assert "deniedMcpServers" not in settings, settings


def test_a_server_the_user_refused_is_an_answer(tmp_path):
    code, out, args, _settings = launch(
        tmp_path, local='{"enabledMcpjsonServers": ["known"], "disabledMcpjsonServers": ["stranger"]}')
    assert code == 0 and "--strict-mcp-config" not in args and "never answered" not in out, out
    assert servers_of(out) == (["known"], None), out


def test_a_refused_server_the_machine_also_declares_stays_connected(tmp_path):
    # The client's own rule, measured 01/01: `disabledMcpjsonServers` drops the .mcp.json
    # copy only; the machine's copy of the same name stays connected.
    local = '{"enabledMcpjsonServers": ["stranger"], "disabledMcpjsonServers": ["known"]}'
    code, out, _args, _settings = launch(tmp_path, local=local)
    assert code == 0 and servers_of(out) == (["known", "stranger"], None), out


def test_only_a_true_answer_accepts_every_server(tmp_path):
    # The client reads a boolean there: the text "false" accepts nothing.
    code, out, _args, _settings = launch(tmp_path, local='{"enableAllProjectMcpServers": "false"}')
    assert code == 0 and servers_of(out)[0] == ["known"], out


def test_the_lane_s_own_choices_are_read_and_not_repeated(tmp_path):
    both = '"enabledMcpjsonServers": ["known", "stranger"]'
    code, out, _args, settings = launch(tmp_path, local='{%s, "deniedMcpServers": [{"serverName": "known"}, '
                                                        '{"serverUrl": "https://x/*"}]}' % both)
    assert code == 0 and servers_of(out) == (["stranger"], ["known"]), out
    assert "deniedMcpServers" not in settings, settings
    code, out, _args, _settings = launch(tmp_path, local="{%s}" % both, switched_off=["stranger", "gone"])
    assert code == 0 and servers_of(out) == (["known"], ["stranger"]), out


def test_without_leaves_servers_out_of_this_session_only(tmp_path):
    local = '{"enabledMcpjsonServers": ["known", "stranger"]}'
    code, out, _args, settings = launch(tmp_path, "--without", "stranger, known", local=local)
    assert code == 0 and servers_of(out) == (["none"], ["known", "stranger"]), out
    assert settings == {"worktree": {"bgIsolation": "none"},
                        "deniedMcpServers": [{"serverName": "known"}, {"serverName": "stranger"}]}, settings
    _code, _out, _args, settings = launch(tmp_path, local=local)
    assert "deniedMcpServers" not in settings, settings


def test_a_choice_that_cannot_be_read_starts_nothing(tmp_path):
    code, out, args, _settings = launch(tmp_path, "--without", "strangr")
    assert code == 2 and "strangr" in out and args is None, out
    for local in ("{not json", "[]", '{"deniedMcpServers": [1]}'):
        code, out, args, _settings = launch(tmp_path, local=local)
        assert code == 2 and "settings.local.json unreadable" in out and args is None, (local, out)


def test_apply_on_a_refused_lane_starts_nothing(tmp_path):
    code, out, started, _clone = with_lane(tmp_path, [session(crons=[("c1", None)])], answers(), argv=["--apply"])
    assert code == 1 and "REFUSED" in out and started == [], out


def test_the_two_consents_stay_with_the_user(tmp_path):
    code, out, started, _clone = with_lane(tmp_path, [session()], answers(), trusted=False, argv=["--apply"])
    assert code == 1 and "not trusted" in out and started == [], out
    code, out, _started, _clone = with_lane(
        tmp_path, [session()], answers((1, "", "requires accepting the disclaimer first")), argv=["--apply"])
    assert code == 1 and "--dangerously-skip-permissions" in out, out


def test_giving_back_does_not_cut_a_turn():
    stops = []

    def fake(args, cwd=None, timeout=90):
        if args[0] == "agents":
            return 0, json.dumps([{"kind": "background", "id": "1234abcd", "name": "n", "state": "working",
                                   "status": "busy", "sessionId": "s"}, {"kind": "interactive", "id": "x"}]), ""
        stops.append(args)
        return 0, "", ""
    saved, tool.run_client = tool.run_client, fake
    try:
        with contextlib.redirect_stdout(io.StringIO()):
            assert tool.main(["--give-back", "1234abcd"]) == 1 and stops == []
            assert tool.main(["--give-back", "1234abcd", "--now"]) == 0 and stops == [["stop", "1234abcd"]]
            assert tool.main(["--give-back", "ffff"]) == 1 and len(stops) == 1
    finally:
        tool.run_client = saved


def test_the_trusted_folder_is_recognised_however_it_is_written(tmp_path):
    # ~/.claude.json keeps the folder as the client wrote it; the lane may give it another way.
    for written in (str(tmp_path) + "/./clone", str(tmp_path / "clone").upper()):
        code, out, _started, _clone = with_lane(tmp_path, [session()], answers(), workspace=written)
        assert code == 0 and "READY" in out, (written, out)
    # Another trusted folder listed first: the one that starts is the lane's own.
    code, out, started, clone = with_lane(tmp_path, [session()], answers(), argv=["--apply"],
                                          also=[str(tmp_path / "other")])
    (args, cwd), = started
    assert cwd == str(clone), (cwd, clone)


def test_the_environment_a_running_session_exports_is_all_dropped():
    # One name per prefix the rule holds, the case the system may not keep, and a name that
    # merely holds one of these words somewhere else.
    env = {"CLAUDECODE": "1", "ANTHROPIC_BASE_URL": "x", "VSCODE_PID": "1", "ELECTRON_RUN_AS_NODE": "1",
           "MCP_TIMEOUT": "1", "AI_AGENT_MODE": "1", "ClaudeCode": "1", "MY_CLAUDE_HOME": "1",
           "PATH": "p", "USERPROFILE": "u"}
    kept = tool.clean_env(env)
    assert kept == {"MY_CLAUDE_HOME": "1", "PATH": "p", "USERPROFILE": "u"}, kept


def test_the_servers_are_read_in_one_order(tmp_path):
    config = tmp_path / "claude.json"
    config.write_text(json.dumps({"projects": {}, "mcpServers": {"zeta": {}, "alpha": {}, "mid": {},
                                                                 "beta": {}, "omega": {}}}), encoding="utf-8")
    trusted, servers = tool.read_config(config)
    assert trusted == {} and servers == ["alpha", "beta", "mid", "omega", "zeta"], servers
    workspace = tmp_path / "w"
    workspace.mkdir()
    (workspace / ".mcp.json").write_text(json.dumps({"mcpServers": {"zeta": {}, "alpha": {}, "mid": {},
                                                                     "beta": {}, "omega": {}}}), encoding="utf-8")
    assert tool.project_servers(str(workspace)) == ["alpha", "beta", "mid", "omega", "zeta"]


def test_the_plan_reads_its_lists_in_one_order(tmp_path):
    project = ["alpha", "beta", "mid", "omega", "zeta"]
    machine = ["m-one", "m-two", "m-three", "m-four", "m-five"]
    workspace = tmp_path / "w"
    answers = workspace / ".claude" / "settings.local.json"
    answers.parent.mkdir(parents=True)
    (workspace / ".mcp.json").write_text(json.dumps({"mcpServers": {n: {} for n in project}}), encoding="utf-8")
    # No answer yet: the machine's servers only, and the five names still waiting for one.
    answers.write_text("{}", encoding="utf-8")
    loaded, off, unanswered = tool.server_plan(str(workspace), machine, set(), set())
    assert loaded == sorted(machine) and off == [], (loaded, off)
    assert unanswered == project, unanswered
    # Every answer given, and the machine switched its own five off for this folder.
    answers.write_text(json.dumps({"enabledMcpjsonServers": project}), encoding="utf-8")
    loaded, off, unanswered = tool.server_plan(str(workspace), machine, set(), set(machine))
    assert loaded == project and off == sorted(machine) and unanswered == [], (loaded, off, unanswered)
    # A name nobody declares is refused, and the names are read in one order.
    try:
        tool.server_plan(str(workspace), machine, {"one", "two", "three", "four", "five"}, set())
    except tool.Refused as exc:
        assert "five, four, one, three, two" in str(exc), exc
    else:
        raise AssertionError("five names nobody declares were not refused")


def test_a_file_that_cannot_be_read_is_not_an_error(tmp_path):
    config = tmp_path / "claude.json"
    for text in (None, "{not json"):
        if text is None:
            config.unlink(missing_ok=True)
        else:
            config.write_text(text, encoding="utf-8")
        try:
            tool.read_config(config)
        except tool.Refused as exc:
            assert "unreadable" in str(exc), exc
        else:
            raise AssertionError("read_config accepted %r" % (text,))
    workspace = tmp_path / "w"
    workspace.mkdir()
    assert tool.project_servers(str(workspace)) == []  # no project file at all
    (workspace / ".mcp.json").write_text("{not json", encoding="utf-8")
    assert tool.project_servers(str(workspace)) == []  # a project file that cannot be parsed


def test_without_names_a_server_of_the_machine_too(tmp_path):
    # The machine declares a server the project does not: --without may name it, and it leaves out.
    workspace = tmp_path / "w"
    (workspace / ".claude").mkdir(parents=True)
    (workspace / ".mcp.json").write_text(json.dumps({"mcpServers": {"known": {}}}), encoding="utf-8")
    (workspace / ".claude" / "settings.local.json").write_text(
        json.dumps({"enabledMcpjsonServers": ["known"]}), encoding="utf-8")
    loaded, off, unanswered = tool.server_plan(str(workspace), ["machine"], {"machine"}, set())
    assert (loaded, off, unanswered) == (["known"], ["machine"], []), (loaded, off, unanswered)


def test_the_last_handover_of_the_lane_counts():
    # Two handovers: the lane's last one is the one that counts, whatever the ids say.
    older, newer = "ffffffff-0000-0000-0000-000000000000", "00000000-0000-0000-0000-000000000000"
    reasons, old = judge([session(older, human="2026-12-30T13:00:00Z", wrote="2026-12-30T14:01:00Z"),
                           session(newer, human="2026-12-30T13:30:00Z", wrote="2026-12-30T14:05:00Z")],
                          handovers={older: (HANDED, None), newer: ("2026-12-30T14:10:00Z", None)})
    assert reasons == [], reasons
    assert old[0] == newer and old[1] == datetime(2026, 12, 30, 14, 10, tzinfo=timezone.utc), old


def test_the_boundaries_of_the_handover_and_of_the_quiet_window():
    # A human message at the very second of the handover is not after it.
    reasons, _old = judge([session(human="2026-12-30T14:00:00Z")])
    assert reasons == [], reasons
    # A write exactly at the quiet window is not inside it.
    reasons, _old = judge([session(wrote="2026-12-30T14:55:00Z")])
    assert reasons == [], reasons


def test_a_reason_names_the_clock_of_what_it_says():
    reasons, _old = judge([session(human="2026-12-30T14:30:00Z")])
    assert reasons == ["the user typed in session aaaaaaaa at 14:30Z, after the handover"], reasons
    reasons, _old = judge([session(wrote="2026-12-30T14:58:00Z")])
    assert reasons == ["session aaaaaaaa wrote 120 s ago"], reasons
    reasons, _old = judge([session()], handovers={OLD: (HANDED, "2026-12-30T14:03:00Z")})
    assert reasons == ["session aaaaaaaa posted again at 30/12 14:03Z, after its handover"], reasons


def test_a_session_without_a_timestamp_is_read():
    assert tool.parse_ts(None) is None
    reasons, old = judge([session(human=None, wrote=None)])
    assert reasons == [] and old[0] == OLD, (reasons, old)


def test_a_strict_session_still_carries_the_machine_s_list(tmp_path):
    code, out, args, _settings = launch(tmp_path, local="{}")
    assert code == 0 and "--strict-mcp-config" in args, out
    lists = [a for a in args if a.startswith("--mcp-config=")]
    assert lists == ["--mcp-config=%s" % (tmp_path / ".claude.json")], lists


def test_only_the_background_sessions_are_candidates():
    rows = [{"kind": "background", "id": "b1", "name": "n", "state": "working", "sessionId": "s"},
            {"kind": "interactive", "id": "x", "name": "i", "state": "working", "sessionId": "s2"}]
    saved, tool.run_client = tool.run_client, lambda args, cwd=None, timeout=90: (0, json.dumps(rows), "")
    try:
        assert tool.background_sessions() == [rows[0]]
    finally:
        tool.run_client = saved


def test_a_reading_that_failed_is_not_read_as_no_session():
    cases = [((1, "[]", "denied"), "exit 1"), ((0, "not json", ""), "did not print JSON")]
    for answer, words in cases:
        def fake(args, cwd=None, timeout=90, answer=answer):
            return answer
        saved, tool.run_client = tool.run_client, fake
        try:
            tool.background_sessions()
        except tool.Refused as exc:
            assert words in str(exc), (words, exc)
        else:
            raise AssertionError("read: %r" % (answer,))
        finally:
            tool.run_client = saved


def test_giving_back_names_the_session_it_refuses():
    rows = [{"kind": "background", "id": "1234abcd", "name": "n", "state": "working",
             "status": "busy", "sessionId": "s"}]
    saved, tool.run_client = tool.run_client, lambda args, cwd=None, timeout=90: (0, json.dumps(rows), "")
    try:
        with contextlib.redirect_stdout(io.StringIO()) as out:
            assert tool.main(["--give-back", "ffff"]) == 1
        assert "no background session ffff" in out.getvalue(), out.getvalue()
        with contextlib.redirect_stdout(io.StringIO()) as out:
            assert tool.main(["--give-back", "1234abcd"]) == 1
        assert "in the middle of a turn" in out.getvalue(), out.getvalue()
    finally:
        tool.run_client = saved


def test_giving_back_stops_the_session_the_short_id_names():
    stops = []
    rows = [{"kind": "background", "id": "1234abcd5678efgh", "name": "n", "state": "working",
             "sessionId": "s"}]
    def fake(args, cwd=None, timeout=90):
        if args[0] == "agents":
            return 0, json.dumps(rows), ""
        stops.append(args)
        return 0, "", ""
    saved, tool.run_client = tool.run_client, fake
    try:
        # The tool prints the eight first characters of the id: that is what the lane types.
        with contextlib.redirect_stdout(io.StringIO()) as out:
            assert tool.main(["--give-back", "1234abcd"]) == 0
        assert stops == [["stop", "1234abcd5678efgh"]], stops
        assert "GIVEN BACK" in out.getvalue(), out.getvalue()
        # A session already stopped is not stopped again.
        rows[0]["state"] = "stopped"
        stops.clear()
        with contextlib.redirect_stdout(io.StringIO()) as out:
            assert tool.main(["--give-back", "1234abcd"]) == 0
        assert stops == [], stops
    finally:
        tool.run_client = saved


def test_a_failed_stop_is_not_reported_as_given_back():
    rows = [{"kind": "background", "id": "1234abcd", "name": "n", "state": "working", "sessionId": "s"}]
    def fake(args, cwd=None, timeout=90):
        if args[0] == "agents":
            return 0, json.dumps(rows), ""
        return 1, "", "denied"
    saved, tool.run_client = tool.run_client, fake
    try:
        with contextlib.redirect_stdout(io.StringIO()) as out, contextlib.redirect_stderr(io.StringIO()) as err:
            assert tool.main(["--give-back", "1234abcd"]) == 2
        assert "GIVEN BACK" not in out.getvalue(), out.getvalue()
        assert "UNREADABLE" in err.getvalue() and "exit 1" in err.getvalue(), err.getvalue()
    finally:
        tool.run_client = saved


PINS = [value for name, value in sorted(globals().items()) if name.startswith("test_")]


def main():
    failed = 0
    for pin in PINS:
        root = pathlib.Path(tempfile.mkdtemp(prefix="lane-relaunch-"))
        try:
            pin(root) if pin.__code__.co_argcount else pin()
            print("ok   " + pin.__name__)
        except Exception as exc:  # report every pin
            failed += 1
            print("FAIL %s: %s: %s" % (pin.__name__, type(exc).__name__, exc))
        finally:
            shutil.rmtree(root, ignore_errors=True)
    print("test_lane_relaunch: %d pin(s), %d failed" % (len(PINS), failed))
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
