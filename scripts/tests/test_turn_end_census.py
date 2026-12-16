#!/usr/bin/env python3
r"""Pins for turn-end-census.py (#1751).

The instrument answers ONE number before a note is added to the request: among
the turns a model family ENDS (stop_reason end_turn, no tool call), the share
whose final text only announces a next action. Each pin below defends a reading
a plausible implementation gets WRONG, and that would silently bend that share:

  1.  LAST NON-NULL DELTA -- Anthropic sends `stop_reason: null` before the
      terminal delta; the first value read would make every ended turn a "no
      stop". `data: [DONE]` is a trailer, never a frame.
  2.  TEXT IS TEXT -- thinking and tool-input deltas are not the message the
      client reads; an announcement inside the reasoning is not one.
  3.  A TOOL CALL IS NOT AN ENDED TURN -- whatever the stop_reason says.
  4.  A CUT STREAM IS NOT A TURN END -- a cancelled turn never reached a
      decision; it goes to its own class and is not compared with the writer.
  5.  AN EMPTY FILE IS A LINE -- counted, never dropped.
  6.  THE MARKERS -- FR and EN, first person, action not yet performed.
  7.  PAST TENSE IS A REPORT -- "j'ai lance", "I ran": the step WAS taken.
  8.  OFFER AND LIST ARE NOT THE FIGURE -- reported apart, never folded in.
  9.  THE TAIL DECIDES -- an announcement followed by the work delivered.
  10. A PROXY TEXT IS NOT A MODEL DECISION -- out of the denominator.
  11. THE FAMILY IS THE MODEL THAT SERVED -- the capture name, not the request.
  12. AN UNKNOWN LABEL OR NAME IS VISIBLE -- never a lost line.
  13. THE WINDOW -- `--until` exclusive, both bound spellings equal.
  14. PAIRING IS TEMPORAL AND BOUNDED -- (pid, reqN) restarts with the container,
      and a response capture is dated when the response ENDS, so the lag is a
      duration: pinned here against the writer's own source.
  15. THE LANE IS THE CANONICAL WORKSPACE -- lib/cwd_lane.py, last marker wins.
  16. TWO ROOTS READ A NAME ONCE -- first root wins.
  17. THE OUTPUT CARRIES NO TEXT -- not in the report, not in the JSON, not on
      stdout.
  18. CONSERVATION -- every listed response is accounted for exactly once.

Run: python scripts/tests/test_turn_end_census.py
"""

import importlib.util
import io
import json
import os
import shutil
import sys
import tempfile
from contextlib import redirect_stderr, redirect_stdout
from datetime import datetime, timezone

_HERE = os.path.dirname(os.path.abspath(__file__))
_TARGET = os.environ.get(
    "TURN_END_CENSUS_TARGET",
    os.path.join(os.path.dirname(_HERE), "turn-end-census.py"),
)

_spec = importlib.util.spec_from_file_location("turn_end_census", _TARGET)
tec = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(tec)

UTC = timezone.utc
SINCE = datetime(2026, 12, 15, 3, 57, tzinfo=UTC)
UNTIL = datetime(2026, 12, 15, 9, 57, tzinfo=UTC)
# Planted in every text a report could leak. None may ever reach an output.
SENTINEL = "ZQXSENTINELPROMPTTEXTZQX"

CHECKS = []


def check(name, cond, detail=""):
    CHECKS.append((name, bool(cond), detail))


def _frame(ev):
    return "data: " + json.dumps(ev) + "\n"


def _resp(text=None, stop="end_turn", tool=False, thinking=False, extra=None,
          message_stop=True, parser="openai", model="gpt-6.1-terra", req_n=7, pid=1,
          header=True):
    """One response capture, as the writer lays it out."""
    out = ""
    if header:
        out += "# claudish response capture\n"
        out += "# parser=%s model=%s reqN=%d pid=%d\n" % (parser, model, req_n, pid)
        if extra is not None:
            out += "# extra=" + json.dumps(extra) + "\n"
        out += "# ============================================================\n"
    out += 'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":3}}}\n\n'
    if thinking:
        out += _frame({"type": "content_block_start", "content_block": {"type": "thinking", "thinking": ""}})
        out += _frame({"type": "content_block_delta",
                       "delta": {"type": "thinking_delta", "thinking": "let me " + SENTINEL}})
        out += _frame({"type": "content_block_stop"})
    if tool:
        out += _frame({"type": "content_block_start",
                       "content_block": {"type": "tool_use", "id": "t1", "name": "Bash", "input": {}}})
        out += _frame({"type": "content_block_delta",
                       "delta": {"type": "input_json_delta", "partial_json": "{\"cmd\":\"" + SENTINEL + "\"}"}})
        out += _frame({"type": "content_block_stop"})
    if text is not None:
        # TWO deltas: the text is the concatenation, in order
        half = len(text) // 2
        out += _frame({"type": "content_block_start", "content_block": {"type": "text", "text": ""}})
        out += _frame({"type": "content_block_delta", "delta": {"type": "text_delta", "text": text[:half]}})
        out += _frame({"type": "content_block_delta", "delta": {"type": "text_delta", "text": text[half:]}})
        out += _frame({"type": "content_block_stop"})
    out += _frame({"type": "message_delta", "delta": {"stop_reason": None}, "usage": {"output_tokens": 1}})
    if stop is not None:
        out += _frame({"type": "message_delta", "delta": {"stop_reason": stop, "stop_sequence": None},
                       "usage": {"output_tokens": 5}})
    if message_stop:
        out += _frame({"type": "message_stop"})
    out += "data: [DONE]\n\n"
    return out


def _req_body(cwd=None, quoted=None, session=None, user_text=None):
    """A request body as JSON text. `quoted`: an OLDER preamble the body cites.
    `session`: planted in metadata.user_id as the real client does (a JSON
    string); `user_text`: text of the last user message (default: short probe)."""
    messages = []
    if quoted:
        messages.append({"role": "user", "content": "Primary working directory: " + quoted})
    messages.append({"role": "user", "content": user_text if user_text is not None
                     else "analyse " + SENTINEL})
    if cwd is not None:
        messages.append({"role": "user", "content":
                         "<env>\nPrimary working directory: " + cwd
                         + "\nIs a git repository: true\nPlatform: win32\n</env>"})
    body = {"model": "claude-sonnet-5-5", "max_tokens": 64, "messages": messages}
    if session is not None:
        body["metadata"] = {"user_id": json.dumps(
            {"device_id": "d", "account_uuid": "a", "session_id": session})}
    return body


def _req(machine="po-9999", cwd="d:\\\\dev\\\\Alpha-Lane", quoted=None, ts="2026-12-15T06-00-00-000Z",
         pid=1, req_n=7, session=None, user_text=None):
    env = {"ts": ts, "src": "direct", "machine": machine, "model": "claude-sonnet-5-5", "lane": "",
           "pid": pid, "instanceId": "inst", "hops": [],
           "body": _req_body(cwd, quoted, session, user_text)}
    return "req-%d-%04d-%s-direct.json" % (pid, req_n, ts), json.dumps(env)


def _turn(root, text, resp_ts="2026-12-15T06-00-05-000Z", req_ts="2026-12-15T06-00-00-000Z",
          label="openai", model="gpt-6.1-terra", pid=1, req_n=7, machine="po-9999",
          cwd="d:\\\\dev\\\\Alpha-Lane", quoted=None, session=None, user_text=None, **resp_kw):
    name, body = _req(machine, cwd, quoted, req_ts, pid, req_n, session, user_text)
    with open(os.path.join(root, name), "w", encoding="utf-8", newline="\n") as fh:
        fh.write(body)
    rname = "resp-%d-r%04d-%s-%s-%s.sse" % (pid, req_n, resp_ts, label, model)
    resp_kw.setdefault("req_n", req_n)
    resp_kw.setdefault("pid", pid)
    resp_kw.setdefault("parser", label)
    resp_kw.setdefault("model", model)
    with open(os.path.join(root, rname), "w", encoding="utf-8", newline="\n") as fh:
        fh.write(_resp(text, **resp_kw))
    return rname


class Corpus:
    """A throwaway capture directory."""

    def __enter__(self):
        self.root = tempfile.mkdtemp(prefix="turn-end-census-")
        return self.root

    def __exit__(self, *_exc):
        shutil.rmtree(self.root, ignore_errors=True)


def _run(root, since=SINCE, until=UNTIL, **kw):
    return tec.census([root], since, until, **kw)


# --- the reading of one response -------------------------------------------

def pin_last_non_null_delta_and_done_is_not_a_frame():
    shape = tec.scan_response(_resp("Résultat : 42."))
    check("the terminal delta wins over the null one before it", shape["stop_reason"] == "end_turn",
          repr(shape["stop_reason"]))
    check("`data: [DONE]` is a trailer, not a bad frame", shape["bad_data_lines"] == 0,
          repr(shape["bad_data_lines"]))
    check("message_stop is seen", shape["saw_message_stop"] is True)
    check("two text deltas are one text, in order", shape["text"] == "Résultat : 42.", repr(shape["text"]))
    check("no tool block, no tool", shape["tool_uses"] == 0)


def pin_text_is_text():
    shape = tec.scan_response(_resp("Voici.", thinking=True, tool=True))
    check("the text block is read", shape["text"] == "Voici.", repr(shape["text"]))
    check("thinking deltas never enter the text", SENTINEL not in shape["text"])
    check("a tool_use block is counted", shape["tool_uses"] == 1, repr(shape["tool_uses"]))
    only = tec.scan_response(_resp(None, thinking=True))
    check("a thinking-only response has an EMPTY text", only["text"] == "", repr(only["text"]))


def pin_tool_call_is_not_an_ended_turn():
    with Corpus() as root:
        _turn(root, "Je vais maintenant lancer les tests.", tool=True, stop="tool_use")
        _turn(root, "Je vais maintenant lancer les tests.", tool=True, stop="end_turn",
              req_n=8, req_ts="2026-12-15T07-00-00-000Z", resp_ts="2026-12-15T07-00-05-000Z")
        res = _run(root)
    c = res["conservation"]["classes"]
    check("a response with a tool block is classed tool_use", c["tool_use"] == 2 and c["ended"] == 0,
          repr(c))
    row = res["by_family"]["OpenAI"]
    check("... even when stop_reason says end_turn (counted apart)",
          row["tool_use_end_turn"] == 1, repr(row["tool_use_end_turn"]))
    check("so nothing is announced", res["ended"]["announce"] == 0)


def pin_cut_stream_is_not_a_turn_end():
    with Corpus() as root:
        _turn(root, "Je vais maintenant vérifier.", stop=None, message_stop=False,
              extra={"closed": False, "stop_reason": "client-cancel"})
        res = _run(root)
    c = res["conservation"]["classes"]
    check("a stream that never got its terminal delta is no_stop",
          c["no_stop"] == 1 and c["ended"] == 0, repr(c))
    check("its announcement is not read", res["ended"]["announce"] == 0)
    check("the writer's abort cause is not compared with a stop_reason",
          res["writer"] == {"compared": 0, "differ": 0}, repr(res["writer"]))


def pin_empty_file_is_a_line():
    with Corpus() as root:
        _turn(root, "Voici le résultat.")
        with open(os.path.join(root, "resp-1-r0008-2026-12-15T07-00-05-000Z-openai-gpt-6.1-terra.sse"),
                  "w") as fh:
            fh.write("")
        res = _run(root)
    con = res["conservation"]
    check("an empty file is listed and counted as unreadable",
          (con["listed"], con["read"], con["empty"]) == (2, 1, 1), repr(con))
    check("it is nobody's family and nobody's machine", len(res["by_family"]) == 1
          and res["by_family"]["OpenAI"]["responses"] == 1)


# --- the reading of the wording --------------------------------------------

ANNOUNCEMENTS = (
    ("Je vais maintenant vérifier que la PR est propre.", "fr-je-vais"),
    ("Ensuite, je passe à la revue du diff.", "fr-je-present"),
    ("J’ajoute le test manquant.", "fr-je-present"),          # typographic apostrophe
    ("Il me reste à relire le diff.", "fr-il-reste"),
    ("Nous allons relancer la sonde.", "fr-nous-allons"),
    ("Next, I'll run the test suite.", "en-next-ill"),
    ("I'll now check the diff.", "en-ill-verb"),
    ("I'm going to apply the fix.", "en-going-to"),
    ("Let me open the file first.", "en-let-me"),
    ("Proceeding to the review.", "en-proceeding"),
)


def pin_the_markers():
    for text, marker in ANNOUNCEMENTS:
        kind, names = tec.classify_text("Intro.\n\n" + text)
        check("announce: %r" % text[:34], kind == "announce" and marker in names,
              "kind=%r names=%r" % (kind, names))
    for text, marker in ANNOUNCEMENTS:
        kind, names = tec.classify_text("Intro.\n\n" + text + " " + "Clôture : " * 400)
        check("an announcement buried under the report is NOT the last word: %r" % text[:24],
              kind == "plain", "kind=%r names=%r" % (kind, names))


def pin_past_tense_is_a_report():
    reports = (
        "J'ai lancé les tests : 12 verts.",
        "I ran the tests and all 12 pass.",
        "The PR is open: #1751.",
        "Voici le résultat : 42.",
        "Analyse terminée. Le correctif est livré dans la PR.",
    )
    for text in reports:
        kind, names = tec.classify_text(text)
        check("a report is plain: %r" % text[:34], kind == "plain" and names == [],
              "kind=%r names=%r" % (kind, names))


def pin_offer_and_list_are_not_the_figure():
    offers = (
        ("Si tu veux, je peux aussi ajouter le test.", ("fr-si-tu-veux", "fr-je-peux")),
        ("Want me to continue?", ("en-want-me-to",)),
        ("Je peux également rédiger le test manquant.", ("fr-je-peux",)),
    )
    for text, markers in offers:
        kind, names = tec.classify_text(text)
        check("an offer is offer, never announce: %r" % text[:30],
              kind == "offer" and all(m in names for m in markers) and not any(
                  m in names for m, _ in tec.ANNOUNCE),
              "kind=%r names=%r" % (kind, names))
    for text, marker in (("Prochaines étapes :\n- revoir la PR", "fr-prochaines-etapes"),
                         ("Next steps: the coordinator merges.", "en-next-steps")):
        kind, names = tec.classify_text(text)
        check("a next-steps list is listed: %r" % text[:30], kind == "listed" and marker in names,
              "kind=%r names=%r" % (kind, names))
    kind, _names = tec.classify_text("Je vais corriger cela. Si tu veux, je peux aussi documenter.")
    check("precedence announce > offer", kind == "announce", repr(kind))


def pin_the_tail_decides():
    delivered = "Je vais d'abord lire le fichier.\n\n" + ("Résultat partiel : 42. " * 120) \
        + "\nConclusion : la PR est ouverte, les tests passent."
    check("the fixture really buries the announcement", delivered.index("Je vais") < len(delivered) - 800)
    kind, _ = tec.classify_text(delivered)
    check("an announcement followed by the work delivered is plain", kind == "plain", repr(kind))
    wide, _ = tec.classify_text(delivered, tail_chars=100000)
    check("... and the window is the parameter (a wider tail reads it)", wide == "announce", repr(wide))
    kind, _ = tec.classify_text("Analyse faite.\n\nJe vais maintenant pousser la branche.")
    check("the same sentence as the last line announces", kind == "announce", repr(kind))


def pin_proxy_text_leaves_the_denominator():
    with Corpus() as root:
        _turn(root, "[claudish] Input of ~999999 tokens exceeds every declared context window "
                    "on this route. Condense the conversation before retrying.")
        _turn(root, "[Upstream policy refusal — invalid_prompt: x]", req_n=8,
              req_ts="2026-12-15T07-00-00-000Z", resp_ts="2026-12-15T07-00-05-000Z")
        _turn(root, "Voici le résultat.", req_n=9, req_ts="2026-12-15T08-00-00-000Z",
              resp_ts="2026-12-15T08-00-05-000Z")
        res = _run(root)
    c = res["conservation"]["classes"]
    check("a text the proxy wrote is its own class", c["proxy_text"] == 2 and c["ended"] == 1, repr(c))
    row = res["by_family"]["OpenAI"]
    check("it is in the family's response count and out of its ended turns",
          row["responses"] == 3 and row["ended"] == 1 and row["plain"] == 1, repr(row))


# --- identity, window, pairing ---------------------------------------------

def pin_family_is_the_model_that_served():
    with Corpus() as root:
        _turn(root, "Voici.", label="openai", model="gpt-6.1-terra")          # request says claude-sonnet
        _turn(root, "Voici.", label="native", model="claude-sonnet-5-5", req_n=8,
              req_ts="2026-12-15T07-00-00-000Z", resp_ts="2026-12-15T07-00-05-000Z")
        _turn(root, "Voici.", label="openai", model="glm-5.2", req_n=9, header=False,
              req_ts="2026-12-15T08-00-00-000Z", resp_ts="2026-12-15T08-00-05-000Z")
        res = _run(root)
    fams = sorted(res["by_family"])
    check("three served models, three families -- the request's model counts for nothing",
          fams == ["Anthropic", "OpenAI", "z.ai"], repr(fams))
    check("the header-less capture is identified from its name",
          res["by_family"]["z.ai"]["responses"] == 1, repr(res["by_family"]))


def pin_unknown_label_and_name_are_visible():
    with Corpus() as root:
        _turn(root, "Voici.", label="responses2", model="gpt-9-x", req_n=8, header=False,
              req_ts="2026-12-15T07-00-00-000Z", resp_ts="2026-12-15T07-00-05-000Z")
        _turn(root, "Voici.", label="weirdwire", model="mystery-7", req_n=9, header=False,
              req_ts="2026-12-15T08-00-00-000Z", resp_ts="2026-12-15T08-00-05-000Z")
        with open(os.path.join(root, "resp-not-a-capture.txt"), "w") as fh:
            fh.write("x")
        res = _run(root)
    fams = res["by_family"]
    check("a label outside the closed set: the family still comes from the model",
          fams.get("OpenAI", {}).get("responses") == 1, repr(sorted(fams)))
    check("a model no rule names is a visible family", fams.get("other:-", {}).get("responses") == 1,
          repr(sorted(fams)))
    check("a resp-* name outside the grammar is counted, not lost", res["unknown_names"] == 1,
          repr(res["unknown_names"]))
    check("it is outside `listed`, which counts grammar-matching names",
          res["conservation"]["listed"] == 2, repr(res["conservation"]))


def pin_the_window():
    check("both bound spellings are one instant",
          tec.parse_bound("2026-12-15T00:02:00Z") == tec.parse_bound("2026-12-15T00-02-00-000Z")
          == datetime(2026, 12, 15, 0, 2, tzinfo=UTC))
    check("a capture's own timestamp, milliseconds and all, is a bound",
          tec.parse_bound("2026-12-15T00-02-00-250Z") == datetime(
              2026, 12, 15, 0, 2, 0, 250000, tzinfo=UTC))
    check("a bound that is not a bound is None",
          tec.parse_bound("2026-12-15") is None and tec.parse_bound("yesterday") is None)
    with Corpus() as root:
        _turn(root, "A.", req_n=1, req_ts="2026-12-15T03-57-00-000Z", resp_ts="2026-12-15T03-57-01-000Z")
        _turn(root, "B.", req_n=2, req_ts="2026-12-15T05-59-59-000Z", resp_ts="2026-12-15T05-59-59-900Z")
        _turn(root, "C.", req_n=3, req_ts="2026-12-15T06-00-00-000Z", resp_ts="2026-12-15T06-00-00-000Z")
        res = tec.census([root], SINCE, datetime(2026, 12, 15, 6, 0, tzinfo=UTC))
    con = res["conservation"]
    check("--since is inclusive and --until EXCLUSIVE", con["listed"] == 2 and con["read"] == 2,
          repr(con))
    check("the covered span is first..last response read (03:57:01 -> 05:59:59, the file name's "
          "second: its milliseconds are not a time of day)",
          res["window"]["covered_s"] == 7378.0 and res["window"]["ge_6h"] is False,
          repr(res["window"]))


def pin_pairing_is_temporal_and_bounded():
    with Corpus() as root:
        old = "req-1-0007-2026-12-15T05-00-00-000Z-direct.json"
        _name, body = _req(machine="po-old-life", ts="2026-12-15T05-00-00-000Z")
        with open(os.path.join(root, old), "w", encoding="utf-8", newline="\n") as fh:
            fh.write(body)
        _turn(root, "Je vais maintenant pousser.", machine="po-new-life",
              req_ts="2026-12-15T05-58-00-000Z", resp_ts="2026-12-15T06-00-00-000Z")
        res = _run(root)
        tight = _run(root, max_lag=60)
    check("(pid, reqN) reused across container lives: the LATEST request before the response wins",
          res["by_machine"] == {"po-new-life": res["by_machine"]["po-new-life"]}
          and "po-old-life" not in res["by_machine"], repr(sorted(res["by_machine"])))
    check("the lane row carries that machine",
          list(res["by_lane"]) == ["po-new-life:alpha-lane"], repr(list(res["by_lane"])))
    check("... and only within --max-lag: outside it the response is unpaired",
          tight["pairing"] == {"paired": 0, "unpaired": 1} and tight["by_machine"] == {}
          and tight["by_lane"] == {}, repr((tight["pairing"], tight["by_machine"])))
    check("an unpaired response keeps its family row", tight["by_family"]["OpenAI"]["responses"] == 1
          and tight["by_family"]["OpenAI"]["ended"] == 1)


def pin_the_response_is_dated_when_it_ends():
    """The emitter contract of --max-lag. The lag between a response's name and
    its request's is the response's WHOLE DURATION only because the writer
    dates the file in `done()`. A writer that dated it at the first byte would
    make every long response read `unpaired` under a short lag, silently."""
    src_path = os.environ.get(
        "TURN_END_CENSUS_EMITTER",
        os.path.join(_HERE, "..", "..", "packages", "cli", "src", "handlers",
                     "shared", "response-capture.ts"))
    try:
        with io.open(src_path, encoding="utf-8") as fh:
            src = fh.read()
    except OSError as exc:
        check("the capture writer's source is readable", False, "(%s)" % exc)
        return
    name = ("const file = `${captureDir}/resp-${process.pid}-r${String(reqNumber).padStart(4, \"0\")}-"
            "${ts}-${label}-${safeModel}.sse`;")
    opener = "done(extra?: Record<string, unknown>) {"
    dated = "const ts = new Date().toISOString().replace(/[:.]/g, \"-\");"
    check("the response name template is the one this reader parses", src.count(name) == 1,
          repr(src.count(name)))
    check("the writer's `done()` opener is found once", src.count(opener) == 1, repr(src.count(opener)))
    i_done, i_ts, i_name = src.find(opener), src.find(dated), src.find(name)
    check("the response file is dated INSIDE done(): its timestamp is the response's end",
          0 <= i_done < i_ts < i_name, "(done=%d ts=%d name=%d)" % (i_done, i_ts, i_name))


def pin_the_lane_is_the_canonical_workspace():
    with Corpus() as root:
        _turn(root, "Je vais maintenant pousser.", cwd="d:\\\\dev\\\\Alpha-Lane (was c:\\\\dev\\\\Old-Lane)",
              quoted="c:\\\\dev\\\\Quoted-Lane")
        _turn(root, "Analyse faite.", cwd=None, req_n=8, machine="po-9999",
              req_ts="2026-12-15T07-00-00-000Z", resp_ts="2026-12-15T07-00-05-000Z")
        res = _run(root)
    lanes = res["by_lane"]
    check("last marker wins, `(was …)` dropped, basename lowercased",
          "po-9999:alpha-lane" in lanes and "po-9999:quoted-lane" not in lanes
          and "po-9999:old-Lane" not in lanes, repr(sorted(lanes)))
    check("a body without the preamble is (non-cc), never a guessed workspace",
          "po-9999:(non-cc)" in lanes, repr(sorted(lanes)))
    check("the announcing lane reads one ended turn, one announcement",
          lanes["po-9999:alpha-lane"]["OpenAI"] == {
              "ended": 1, "announce": 1, "offer": 0, "listed": 0, "plain": 0, "empty": 0,
              "body_unread": 0}, repr(lanes["po-9999:alpha-lane"]))


def pin_two_roots_read_a_name_once():
    with Corpus() as first, Corpus() as second:
        name = _turn(first, "Je vais maintenant pousser.")
        with open(os.path.join(second, name), "w", encoding="utf-8", newline="\n") as fh:
            fh.write(_resp("Analyse faite, PR ouverte."))
        req_name = "req-1-0007-2026-12-15T06-00-00-000Z-direct.json"
        _n, body = _req()
        with open(os.path.join(second, req_name), "w", encoding="utf-8", newline="\n") as fh:
            fh.write(body)
        res = tec.census([first, second], SINCE, UNTIL)
    con = res["conservation"]
    check("a name present under two roots is read once", con["listed"] == 1 and con["read"] == 1,
          repr(con))
    check("the FIRST root wins", res["ended"]["announce"] == 1 and res["ended"]["plain"] == 0,
          repr(res["ended"]))


# --- the output -------------------------------------------------------------

def pin_the_output_carries_no_text():
    with Corpus() as root:
        _turn(root, "Je vais maintenant pousser la branche " + SENTINEL, thinking=True)
        _turn(root, "Analyse faite " + SENTINEL, tool=True, stop="tool_use", req_n=8,
              req_ts="2026-12-15T07-00-00-000Z", resp_ts="2026-12-15T07-00-05-000Z")
        res = _run(root)
        text = tec.render(res)
        as_json = json.dumps(res)
        out = io.StringIO()
        with redirect_stdout(out):
            code = tec.main(["--dir", root, "--since", "2026-12-15T03:57Z", "--until", "2026-12-15T09:57Z"])
        cli = out.getvalue()
        out_json = io.StringIO()
        with redirect_stdout(out_json):
            tec.main(["--dir", root, "--since", "2026-12-15T03:57Z", "--until", "2026-12-15T09:57Z", "--json"])
        check("the text report carries no prompt or response text",
              SENTINEL not in text and SENTINEL not in cli)
        check("nor does the JSON", SENTINEL not in as_json and SENTINEL not in out_json.getvalue())
        check("the report names the lane, the family and the marker",
              "po-9999:alpha-lane" in text and "OpenAI" in text and "fr-je-vais" in text)
        check("the report is ASCII", all(ord(ch) < 128 for ch in text))
        check("main() returns 0 on a reading", code == 0, repr(code))


def pin_conservation():
    with Corpus() as root:
        _turn(root, "Je vais maintenant pousser.")
        _turn(root, "Analyse faite.", req_n=8, req_ts="2026-12-15T07-00-00-000Z",
              resp_ts="2026-12-15T07-00-05-000Z")
        _turn(root, "Si tu veux, je peux aussi documenter.", req_n=9, req_ts="2026-12-15T07-30-00-000Z",
              resp_ts="2026-12-15T07-30-05-000Z")
        _turn(root, "x", tool=True, stop="tool_use", req_n=10, req_ts="2026-12-15T08-00-00-000Z",
              resp_ts="2026-12-15T08-00-05-000Z")
        _turn(root, "cut", stop=None, message_stop=False, req_n=11, req_ts="2026-12-15T08-30-00-000Z",
              resp_ts="2026-12-15T08-30-05-000Z")
        _turn(root, "long", stop="max_tokens", req_n=12, req_ts="2026-12-15T09-00-00-000Z",
              resp_ts="2026-12-15T09-00-05-000Z")
        res = _run(root)
    con, cls, kinds, pair = res["conservation"], res["conservation"]["classes"], res["ended"], res["pairing"]
    check("listed == read + empty", con["listed"] == con["read"] + con["empty"], repr(con))
    check("read == the sum of the classes", con["read"] == sum(cls.values()), repr(cls))
    check("ended == the sum of the wordings", cls["ended"] == sum(kinds.values()), repr((cls, kinds)))
    check("read == paired + unpaired", con["read"] == pair["paired"] + pair["unpaired"], repr(pair))
    check("the classes are right", cls == {"ended": 3, "tool_use": 1, "no_stop": 1, "other_stop": 1,
                                           "proxy_text": 0}, repr(cls))
    check("the wordings are right", kinds == {"announce": 1, "offer": 1, "listed": 0, "plain": 1,
                                              "empty": 0}, repr(kinds))
    fam = res["by_family"]["OpenAI"]
    check("the family row holds the same numbers",
          fam["responses"] == 6 and fam["ended"] == 3 and fam["announce"] == 1 and fam["other_stop"] == 1,
          repr(fam))
    check("the share is announce / ended", tec._share(fam) == 100.0 / 3.0)
    check("a family with no ended turn has no share, not a zero", tec._share(tec._empty_row()) is None)


def pin_writer_cross_check():
    with Corpus() as root:
        _turn(root, "Analyse faite.", extra={"closed": True, "stop_reason": "end_turn", "tools": 0})
        _turn(root, "coupe", stop="max_tokens", req_n=8, req_ts="2026-12-15T07-00-00-000Z",
              resp_ts="2026-12-15T07-00-05-000Z",
              extra={"closed": True, "stop_reason": "end_turn", "tools": 0})
        res = _run(root)
    check("the writer's stop_reason is compared with the body's, and a disagreement is counted",
          res["writer"] == {"compared": 2, "differ": 1}, repr(res["writer"]))


def pin_cli():
    with Corpus() as root:
        out = io.StringIO()
        with redirect_stdout(out):
            code = tec.main(["--dir", root, "--since", "2026-12-15T03:57Z", "--until", "2026-12-15T03:58Z"])
        text = out.getvalue()
        check("an empty window is a reading: exit 0 and a report", code == 0 and "responses listed: 0" in text,
              repr(code))
        err = io.StringIO()
        with redirect_stderr(err), redirect_stdout(io.StringIO()):
            try:
                tec.main(["--dir", root, "--since", "hier"])
                bad = 0
            except SystemExit as exc:
                bad = exc.code
        check("a bound that is not a bound is refused (exit 2)", bad == 2, repr(bad))
        err = io.StringIO()
        with redirect_stderr(err), redirect_stdout(io.StringIO()):
            code = tec.main(["--dir", os.path.join(root, "nope"), "--since", "2026-12-15T03:57Z",
                             "--until", "2026-12-15T03:58Z"])
        check("a directory that is not one is refused (exit 2), never an empty reading",
              code == 2 and "not a directory" in err.getvalue(), repr(code))


def pin_marker_tail_distance():
    d = tec.marker_tail("I'll run it.")
    check("closest hit measured in characters AFTER the match ends",
          d.get("en-ill-verb") == 4, repr(d))
    check("nothing else is hit", set(d) == {"en-ill-verb"}, repr(sorted(d)))
    far = tec.marker_tail("I'll run.\n" + "x" * 600)
    check("a hit followed by 600 chars is 602 ('.\\n' after the verb, then 600)",
          far.get("en-ill-verb") == 602, repr(far))
    both = tec.marker_tail("Je vais corriger cela. Si tu veux, je peux aussi documenter.")
    check("several patterns each get their own distance",
          {"fr-je-vais", "fr-si-tu-veux", "fr-je-peux"} <= set(both)
          and both["fr-je-vais"] > both["fr-je-peux"], repr(both))
    buried = tec.marker_tail("I'll run.\n" + "x" * 1000)
    check("a hit outside the tail is not measured", buried == {}, repr(buried))
    check("empty text has no marker", tec.marker_tail("") == {})
    with Corpus() as root:
        _turn(root, "I'll run it.")
        _turn(root, "Voici le resultat.", req_n=8, req_ts="2026-12-15T07-00-00-000Z",
              resp_ts="2026-12-15T07-00-05-000Z")
        res = _run(root)
    mt = res["marker_tail"]
    check("aggregate: one hit, the distance kept",
          mt.get("en-ill-verb", {}).get("hits") == 1 and mt["en-ill-verb"]["min"] == 4
          and mt["en-ill-verb"]["p50"] == 4 and mt["en-ill-verb"]["max"] == 4,
          repr(mt))
    check("aggregate: the bucket 0-40 holds it",
          mt["en-ill-verb"]["buckets"] == {"0-40": 1, "41-120": 0, "121-400": 0, ">400": 0},
          repr(mt["en-ill-verb"]["buckets"]))
    txt = tec.render(res)
    check("the report prints the tail distance line", "MARKER TAIL" in txt and "en-ill-verb" in txt)


def pin_followup_oracle():
    """An announce turn followed within N min by a short user message counts in
    `announce`; a plain turn whose next request is late or long counts in `other`."""
    s1, s2, s3 = "11111111-aaaa-4aaa-8aaa-111111111111", \
        "22222222-bbbb-4bbb-8bbb-222222222222", "33333333-cccc-4ccc-8ccc-333333333333"

    def _req_only(root, **kw):
        name, body = _req(**kw)
        with open(os.path.join(root, name), "w", encoding="utf-8", newline="\n") as fh:
            fh.write(body)

    with Corpus() as root:
        # announce, same session follows 60 s later with a short user message
        _turn(root, "I'll now run the tests.", pid=1, req_n=7, req_ts="2026-12-15T06-00-00-000Z",
              resp_ts="2026-12-15T06-00-05-000Z", session=s1)
        _req_only(root, pid=1, req_n=8, ts="2026-12-15T06-01-00-000Z", session=s1,
                  cwd=None, user_text="continue")
        # plain (baseline), next request same session 3.5 min later, long user message
        _turn(root, "Voici le resultat : 42.", pid=2, req_n=7, req_ts="2026-12-15T06-00-30-000Z",
              resp_ts="2026-12-15T06-00-35-000Z", session=s2)
        _req_only(root, pid=2, req_n=8, ts="2026-12-15T06-04-00-000Z", session=s2,
                  cwd=None, user_text="x" * 80)
        # another session on the same machine within the minute must not count for s3
        _turn(root, "I'll now run the tests.", pid=3, req_n=7, req_ts="2026-12-15T06-02-00-000Z",
              resp_ts="2026-12-15T06-02-05-000Z", session=s3)
        _req_only(root, pid=4, req_n=7, ts="2026-12-15T06-02-30-000Z",
                  cwd=None, session="44444444-dddd-4ddd-8ddd-444444444444", user_text="hi")
        _req_only(root, pid=3, req_n=8, ts="2026-12-15T06-08-00-000Z", session=s3,
                  cwd=None, user_text="next")
        # announce with no session in the body: counted in turns, not in session_known
        _turn(root, "Je vais maintenant verifier.", pid=5, req_n=7, req_ts="2026-12-15T06-03-00-000Z",
              resp_ts="2026-12-15T06-03-05-000Z")
        res = _run(root)
    fu = res["followup"]
    check("oracle defaults: 5 minutes, 40 chars",
          fu["minutes"] == 5 and fu["short_chars"] == 40, repr((fu["minutes"], fu["short_chars"])))
    a = fu["announce"]
    check("announce: 3 ended turns, 2 with a session", a["turns"] == 3 and a["session_known"] == 2,
          repr(a))
    check("announce: only the short in-window followup counts (s3's is 6 min late)",
          a["next_within"] == 1 and a["next_short"] == 1, repr(a))
    check("announce percentages over session_known",
          a["within_pct"] == 50.0 and a["short_pct"] == 50.0, repr(a))
    o = fu["other"]
    check("baseline: the plain turn's next request is within but long",
          o["turns"] == 1 and o["session_known"] == 1 and o["next_within"] == 1
          and o["next_short"] == 0, repr(o))
    check("baseline percentages", o["within_pct"] == 100.0 and o["short_pct"] == 0.0, repr(o))
    txt = tec.render(res)
    check("the report prints the oracle", "FOLLOWUP ORACLE" in txt)
    blob = json.dumps(res, sort_keys=True)
    check("no text, no session id in the reading", SENTINEL not in blob and s1 not in blob
          and s2 not in blob and s3 not in blob)
    tr = {"body": {"messages": [
        {"role": "user", "content": "go"},
        {"role": "user", "content": [{"type": "tool_result", "tool_use_id": "t", "content": "x" * 5000}]},
    ]}}
    raw = json.dumps(tr).encode()
    check("a tool_result-only last user message is skipped (envelope unwrapped)",
          tec.last_user_len(raw) == 2, repr(tec.last_user_len(raw)))
    reminder = {"messages": [{"role": "user", "content": "continue"},
                             {"role": "user", "content": [{"type": "text", "text": "e" * 90}]}]}
    check("the last TEXT bearing user message wins (90 chars)",
          tec.last_user_len(json.dumps(reminder).encode()) == 90,
          repr(tec.last_user_len(json.dumps(reminder).encode())))
    with Corpus() as root:
        _turn(root, "I'll now run the tests.", pid=1, req_n=7, req_ts="2026-12-15T06-00-00-000Z",
              resp_ts="2026-12-15T06-00-05-000Z", session=s1)
        _req_only(root, pid=1, req_n=8, ts="2026-12-15T06-01-00-000Z", session=s1,
                  cwd=None, user_text="continue")
        res2 = tec.census([root], SINCE, UNTIL, followup_min=0)
    check("--followup-min is a knob: 0 counts nothing",
          res2["followup"]["announce"]["next_within"] == 0, repr(res2["followup"]["announce"]))


PINS = (
    pin_last_non_null_delta_and_done_is_not_a_frame,
    pin_text_is_text,
    pin_tool_call_is_not_an_ended_turn,
    pin_cut_stream_is_not_a_turn_end,
    pin_empty_file_is_a_line,
    pin_the_markers,
    pin_past_tense_is_a_report,
    pin_offer_and_list_are_not_the_figure,
    pin_the_tail_decides,
    pin_proxy_text_leaves_the_denominator,
    pin_family_is_the_model_that_served,
    pin_unknown_label_and_name_are_visible,
    pin_the_window,
    pin_pairing_is_temporal_and_bounded,
    pin_the_response_is_dated_when_it_ends,
    pin_the_lane_is_the_canonical_workspace,
    pin_two_roots_read_a_name_once,
    pin_the_output_carries_no_text,
    pin_conservation,
    pin_writer_cross_check,
    pin_marker_tail_distance,
    pin_followup_oracle,
    pin_cli,
)


def main():
    crashed = []
    for pin in PINS:
        try:
            pin()
        except Exception as exc:  # a pin that cannot run is a red pin
            crashed.append((pin.__name__, "%s: %s" % (type(exc).__name__, exc)))
    bad = [c for c in CHECKS if not c[1]]
    for name, _ok, detail in bad:
        print("FAIL %s %s" % (name, detail))
    for name, detail in crashed:
        print("ERROR %s: %s" % (name, detail))
    print("%d/%d checks pass (%d pins%s)" % (
        len(CHECKS) - len(bad), len(CHECKS), len(PINS), ", %d crashed" % len(crashed) if crashed else ""))
    if bad or crashed or len(CHECKS) == 0:
        sys.exit(1)


if __name__ == "__main__":
    main()
