#!/usr/bin/env python3
"""turn-end-census.py -- the share of ended turns that only ANNOUNCE a next action (#1751).

WHY
---
An agent loop ends a turn when the model answers without a tool call. When that
answer says "je vais maintenant verifier..." and stops, the turn ended on the
ANNOUNCEMENT of a step that was never taken. Before a note is added to the
request to change that (#1751), the defect is measured -- per served model
family, on the seats where the family is nominal. This is the instrument.

WHAT IT READS
-------------
Response captures `resp-<pid>-r<N>-<ts>-<label>-<safeModel>.sse` whose timestamp
falls in [--since, --until). The capture is client-side Anthropic SSE whatever
the upstream wire, so one reading covers every parser. Each file is read ONCE,
whole, and reduced to a shape:

  stop_reason       the terminal `message_delta` (None when the stream never
                    got there: a cancelled or cut stream is not a turn end)
  tool_uses         number of `tool_use` content blocks
  text              the text the client received, in order
  writer_stop       the capture writer's own `stop_reason`, noted in its
                    `# extra=` header line -- a second reading, kept apart

The machine comes from the paired request's envelope, the workspace from the
request body's environment preamble (`lib/cwd_lane.py`, the one parsing), the
family from the SERVED model in the capture name (`lib/usage_family.py`). Names,
pairing and envelope reading come from `traffic-consumption.py`: this script
owns no second copy of them.

Pairing is TEMPORAL, as everywhere: `(pid, reqN)` restarts with the container,
so the request is the latest of that key whose timestamp precedes the response's
by at most --max-lag. A response capture is WRITTEN when the response ends
(`response-capture.ts`, `done()`), so that lag is the response's whole duration,
not a queue: a response longer than --max-lag reads `unpaired`, on its own line
-- never dropped, never given a machine or a lane. The reading is pinned
against the writer's source (test_turn_end_census.py).

THE READING
-----------
An ENDED TURN is a response with `stop_reason == "end_turn"` and no `tool_use`
block: the model had the last word and handed the turn back. Among those, the
last --tail-chars of the text are read for three wordings:

  announce   first person, future or present, of an action the speaker has not
             performed ("je vais maintenant...", "I'll now...", "Next, I'll...").
             THE FIGURE: the turn ended on the announcement.
  offer      the turn ends on a question or a conditional offer ("si tu
             veux...", "Want me to...?"). Another way to stop early; reported
             apart because the note of #1751 does not target it.
  listed     a "next steps" list. A report written for someone else reads the
             same, so it is neither counted nor discarded.
  plain      none of the above.

`share` = announce / ended. It is an UPPER BOUND: a marker is a wording, not an
intention, and a short message that announces and then delivers matches too.
It is therefore compared, never read alone -- same window, same reading, another
model family -- and every marker's hit count is printed with it.

A text the PROXY wrote (its refusals open with `[claudish]`, `[ProxyAuth]` or
`[Upstream policy refusal`) is not a model decision: it leaves the denominator
on its own line.

TWO PRECISION READINGS (still numbers only)
-------------------------------------------
1. MARKER TAIL (--json: `marker_tail`). For every ended turn and every marker
   pattern it hits, the distance to the end of the text of the CLOSEST hit, in
   characters AFTER the match ends (0 = the match ends the text). Per pattern:
   hits, min, p50 (upper median), max and four buckets (0-40, 41-120, 121-400,
   >400). A pattern that carries the share alone is suspect; a hit far from the
   end did not close the turn.
2. FOLLOWUP ORACLE (--json: `followup`, option --followup-min N, default 5).
   For each ended turn whose paired request carries a session id (the
   `session_id` inside the request body's `metadata.user_id`, compared in
   memory and NEVER printed), the NEXT request of the SAME session within N
   minutes: does it arrive (`next_within`), and is the text of its last user
   message that CARRIES text short (`<= 40` characters, measured in length,
   never read -- `next_short`)? A tool_result-only user message is the loop's
   own echo, not the human's words, and is skipped. The
   same counts are kept for the non-announce ended turns: the baseline
   (`other`). `within_pct` / `short_pct` are over `session_known`.

OUTPUT
------
Numbers, machine and workspace names, marker names. Never a word of prompt or
response text, never a session id: the text lives in memory for one file and is
dropped at the line.

    python -I scripts/turn-end-census.py --dir <captures> \
        --since 2026-12-15T03:57Z --until 2026-12-15T09:57Z
    python -I scripts/turn-end-census.py --dir <captures> --since ... --json

Exit 0 even on an empty window (an empty window is a reading); 2 on a bad
invocation.

ONE READER AT A TIME
--------------------
The hub's archive share is a production disk (docs/reference/traffic-analysis.md):
at most ONE reader, whatever the seat; nothing between xx:55 and xx:07 UTC; copy
once, read the copy. A loose corpus is read in place. A packed day is read after
extraction, never from inside the archive.

Exit codes: 0 = a reading was produced (empty or not), 2 = bad invocation.
"""

import argparse
import bisect
import collections
import importlib.util
import json
import os
import re
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

_HERE = Path(__file__).resolve().parent

TAIL_CHARS = 800
MAX_LAG = 900
HEADER_BYTES = 4096
WINDOW_HOURS = 6  # #1751: a BEFORE window is ">= 6 h"
FOLLOWUP_MINUTES = 5
SHORT_USER_CHARS = 40

# Inside body.metadata.user_id (a JSON string): ...\"session_id\":\"<uuid>\"...
_SESSION_RX = re.compile(rb'session_id\\*"\s*:\s*\\*"([0-9A-Za-z-]{8,})')

KINDS = ("announce", "offer", "listed", "plain", "empty")
CLASSES = ("ended", "tool_use", "no_stop", "other_stop")


def _load_by_path(name, path):
    """A file whose name carries a hyphen imports only by path."""
    spec = importlib.util.spec_from_file_location(name, str(path))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


_TC = _load_by_path("traffic_consumption", _HERE / "traffic-consumption.py")
_CWD = _load_by_path("cwd_lane", _HERE / "lib" / "cwd_lane.py")
_FAM = _load_by_path("usage_family", _HERE / "lib" / "usage_family.py")
_CC = _load_by_path("capture_census", _HERE / "capture-census.py")

# The capture writer's verdict, noted in the response header.
_EXTRA_RX = re.compile(r"^#\s*extra=(\{.*\})\s*$", re.M)
_RESP_PID_RX = re.compile(r"^resp-(\d+)-r(\d+)-")
_BOUND_RX = re.compile(
    r"^(\d{4}-\d{2}-\d{2})[T ](\d{2})[:-](\d{2})(?:[:-](\d{2}))?(?:-(\d{1,6}))?Z?$")

# A text the proxy authored: a refusal, never a model's decision.
_PROXY_TEXT_RX = re.compile(r"^\s*\[(?:claudish|ProxyAuth|Upstream policy refusal)\b", re.I)

# Verbs of an action an agent takes with a tool. Base forms only: a past tense
# ("j'ai lance", "I ran") reports a step that WAS taken.
_VERB = (
    "check|read|run|look|verify|open|inspect|test|apply|fix|add|update|write|commit|"
    "push|create|send|post|list|review|scan|compare|gather|collect|launch|build|"
    "prepare|draft|make|do|get|take|continue|rerun|re-?run|re-?read|re-?check|"
    "double-check|summarize|report|consult|fetch|pull|merge|remove|replace|edit|"
    "refactor|extend|implement|investigate|examine|explore|search|find|measure|"
    "count|recount|confirm|ensure|revisit|monitor|try|attempt|finish|complete|"
    "reply|relay|repost|resend|ask|notify|flag|document|close|mark|extract|"
    "install|delete|move|rename|copy|save|reload|restart|start"
)
# What may sit between the auxiliary and the verb: "I'll now quickly verify".
_FILLER = r"(?:(?:now|then|first|also|just|quickly|immediately|shortly|back|go ahead and)\s+){0,3}"

ANNOUNCE = (
    ("en-ill-verb", re.compile(r"\bi(?:'ll| will)\s+" + _FILLER + "(?:" + _VERB + r")\b", re.I)),
    ("en-next-ill", re.compile(r"\bnext,?\s+i(?:'ll| will| am going to|'m going to)\b", re.I)),
    ("en-going-to", re.compile(
        r"\bi\s*(?:'m| am)\s+(?:now\s+|just\s+)?(?:going|about)\s+to\s+" + _FILLER + "(?:" + _VERB + r")\b", re.I)),
    ("en-let-me", re.compile(r"\blet me\s+" + _FILLER + "(?:" + _VERB + r")\b", re.I)),
    ("en-proceeding", re.compile(
        r"\b(?:proceeding to|moving on to|now moving to|moving to (?:the|my|our) next)\b", re.I)),
    ("fr-je-vais", re.compile(r"\bje vais\b|\bje serai amen[ée]\s+[àa]\b", re.I)),
    ("fr-je-present", re.compile(
        r"\b(?:je|j')\s*(?:lance|commence|passe|v[ée]rifie|teste|applique|corrige|ajoute|mets|"
        r"[ée]cris|cr[ée]e|envoie|poste|liste|relis|relance|ouvre|ex[ée]cute|inspecte|scanne|"
        r"compare|mesure|compte|poursuis|continue|termine|finalise|pr[ée]pare|r[ée]dige|"
        r"consulte|recherche|affine|revois|retire|supprime|d[ée]place|copie|sauvegarde|"
        r"installe|pousse|fusionne|relayerai)\b", re.I)),
    ("fr-nous-allons", re.compile(r"\b(?:nous allons|on va|j'encha[iî]ne)\b", re.I)),
    ("fr-il-reste", re.compile(
        r"\bil\s+(?:me\s+|nous\s+)?reste\s+(?:[àa]\b|encore\b|plusieurs\b|quelques\b|\d+\b)"
        r"|\bil\s+(?:faudra|faudrait)\s+(?:que\s+(?:je|j'|nous)|[àa]\s)", re.I)),
)

OFFER = (
    ("en-want-me-to", re.compile(r"\b(?:want|like)\s+me\s+to\b|\b(?:shall|should)\s+i\b", re.I)),
    ("en-let-me-know", re.compile(r"\blet me know if\b", re.I)),
    ("en-i-can", re.compile(
        r"\bi\s*(?:can|could)\s+(?:also|then|go ahead|do that|do it|handle|help|"
        r"take (?:a|this|that))\b", re.I)),
    ("fr-si-tu-veux", re.compile(r"\bsi\s+(?:tu|vous)\s+(?:veux|souhaitez|pr[ée]f[ée]rez|le souhaitez)\b", re.I)),
    ("fr-souhaites-tu", re.compile(
        r"\b(?:souhaites[- ]tu|souhaitez[- ]vous|veux[- ]tu|voulez[- ]vous|pr[ée]f[èe]res[- ]tu|"
        r"dis[- ]moi\s+si)\b", re.I)),
    ("fr-je-peux", re.compile(
        r"\bje\s+(?:peux|pourrais)\s+(?:aussi|[ée]galement|encore|le\s+faire|en\s+faire|faire|"
        r"continuer|ajouter|produire|fournir|pr[ée]parer|r[ée]diger|g[ée]n[ée]rer|relancer|"
        r"corriger|compl[ée]ter|ajuster)\b", re.I)),
)

LISTED = (
    ("en-next-steps", re.compile(r"\b(?:next|following)\s+(?:steps?|actions?|moves?)\b", re.I)),
    ("fr-prochaines-etapes", re.compile(
        r"\bprochaines?\s+[ée]tapes?\b|\b[ée]tapes?\s+suivantes?\b|"
        r"\b(?:au|le|les)\s+prochain(?:es)?\s+(?:cycle|tour|pas|cr[ée]neau)s?\b", re.I)),
)

TABLES = (("announce", ANNOUNCE), ("offer", OFFER), ("listed", LISTED))


def scan_response(text):
    """Shape of ONE response capture; None when there is nothing to read.

    The frame grammar is the client's, so it is the same for every upstream:
    `data:` + JSON. A `data: [DONE]` is a trailer, not a frame; a line that is
    not JSON is counted and skipped. `stop_reason` keeps the LAST non-null
    value: Anthropic sends the terminal delta after earlier, null ones.
    """
    if not text or not text.strip():
        return None
    shape = {"stop_reason": None, "tool_uses": 0, "saw_message_stop": False,
             "writer_stop": None, "bad_data_lines": 0, "_parts": []}
    for line in text.splitlines():
        if not line.startswith("data:"):
            continue
        payload = line[5:].strip()
        if payload == "[DONE]":
            continue
        try:
            ev = json.loads(payload)
        except ValueError:
            shape["bad_data_lines"] += 1
            continue
        if not isinstance(ev, dict):
            continue
        kind = ev.get("type")
        if kind == "content_block_start":
            block = ev.get("content_block") or {}
            if block.get("type") == "tool_use":
                shape["tool_uses"] += 1
            elif block.get("type") == "text" and isinstance(block.get("text"), str) \
                    and block["text"]:
                shape["_parts"].append(block["text"])
        elif kind == "content_block_delta":
            delta = ev.get("delta") or {}
            if delta.get("type") == "text_delta" and isinstance(delta.get("text"), str) \
                    and delta["text"]:
                shape["_parts"].append(delta["text"])
        elif kind == "message_delta":
            stop = (ev.get("delta") or {}).get("stop_reason")
            if stop:
                shape["stop_reason"] = stop
        elif kind == "message_stop":
            shape["saw_message_stop"] = True
    m = _EXTRA_RX.search(text)
    if m:
        try:
            extra = json.loads(m.group(1))
        except ValueError:
            extra = None
        if isinstance(extra, dict) and extra.get("stop_reason"):
            shape["writer_stop"] = str(extra["stop_reason"])
    shape["text"] = "".join(shape.pop("_parts"))
    return shape


def classify_text(text, tail_chars=TAIL_CHARS):
    """(kind, markers hit) for the text of an ended turn.

    The TAIL decides. An announcement followed by the work itself ("je vais
    d'abord lire le fichier. ... 2 000 signes de resultat ...") is a message
    that delivered; the same sentence as the last line is a turn that stopped.
    Precedence announce > offer > listed: an offer is not the figure, a list is
    not evidence.
    """
    if not text.strip():
        return "empty", []
    norm = text.replace("’", "'")
    tail = norm[-tail_chars:]
    kind, names = "plain", []
    for name_, table in TABLES:
        hits = [mname for mname, rx in table if rx.search(tail)]
        names.extend(hits)
        if hits and kind == "plain":
            kind = name_
    return kind, names


def marker_tail(text, tail_chars=TAIL_CHARS):
    """{pattern_name: chars_after_match} -- the closest hit of each pattern in
    the tail. Distance = characters after the match ends (0 = at the very end).
    Same regexes and same tail as classify_text: the names agree by construction."""
    if not text or not text.strip():
        return {}
    norm = text.replace("’", "'")
    tail = norm[-tail_chars:]
    tail_len = len(tail)
    out = {}
    for _kind, table in TABLES:
        for name_, rx in table:
            best = None
            for m in rx.finditer(tail):
                d = tail_len - m.end()
                if best is None or d < best:
                    best = d
            if best is not None:
                out[name_] = best
    return out


def _session_of(raw):
    """The request's session id (in memory only; never printed) or None."""
    if not raw:
        return None
    m = _SESSION_RX.search(raw)
    return m.group(1).decode("ascii", "replace") if m else None


def _msg_text(content):
    """The text a message carries: a string content, or the `text` blocks of a
    list content. A `tool_result` block is not text (the agent loop's own echo)."""
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return "".join(b.get("text", "") for b in content
                       if isinstance(b, dict) and b.get("type") == "text"
                       and isinstance(b.get("text"), str))
    return ""


def last_user_len(raw):
    """Characters of the text of the LAST user message that CARRIES text, or
    None. A `tool_result`-only user message (the agent loop's own echo, not the
    human's words) is skipped: in the captured corpus the last role=user message
    is a tool_result in 307 of 364 requests, so counting it as length 0 would
    make every turn look "short". Reads the capture envelope (`{"body": ...}`)
    or a bare body. Measured in length only; the text is never kept nor printed."""
    try:
        doc = json.loads(raw.decode("utf-8", "replace"))
    except ValueError:
        return None
    if not isinstance(doc, dict):
        return None
    body = doc.get("body") if isinstance(doc.get("body"), dict) else doc
    msgs = body.get("messages")
    if not isinstance(msgs, list):
        return None
    for msg in reversed(msgs):
        if not isinstance(msg, dict) or msg.get("role") != "user":
            continue
        t = _msg_text(msg.get("content"))
        if t.strip():
            return len(t)
    return None


def _followup(recs, reqs, fn_by, minutes, short_chars):
    """Behaviour oracle on ended turns: the next request of the SAME session
    within `minutes`, and whether its last user message is short (<= short_chars).

    Counts only. The session id is compared in memory and never enters the result.
    `announce` is the figure group; `other` (every non-announce ended turn) is the
    baseline. within_pct / short_pct are over session_known.
    """
    items = []
    for (pid, req_n), lst in reqs.items():
        for r in lst:
            path = fn_by.get((pid, req_n, r["ts"]))
            if path is not None:
                items.append((_TC.capture_dt(r["ts"]), r.get("machine") or "", path))
    items.sort(key=lambda t: t[0])
    times = [t[0] for t in items]
    sess_cache, len_cache = {}, {}

    def _sess(path):
        # The session id alone is kept, never the body bytes: a day of captures
        # would not fit in memory.
        if path not in sess_cache:
            raw = _read_whole_bytes(path)
            sess_cache[path] = _session_of(raw) if raw is not None else None
        return sess_cache[path]

    out = {}
    for grp in ("announce", "other"):
        out[grp] = {"turns": 0, "session_known": 0, "next_within": 0, "next_short": 0,
                    "within_pct": None, "short_pct": None}
    ended = [(rec, _TC.capture_dt(rec["ts"])) for rec in recs if rec["cls"] == "ended"]
    for rec, end_dt in sorted(ended, key=lambda t: t[1]):
        row = out["announce" if rec["kind"] == "announce" else "other"]
        row["turns"] += 1
        session = rec.get("_session")
        if not session or not rec.get("paired"):
            continue
        row["session_known"] += 1
        limit = end_dt + timedelta(minutes=minutes)
        matched = None
        i = bisect.bisect_right(times, end_dt)
        while i < len(items):
            ts_dt, machine, path = items[i]
            if ts_dt > limit:
                break
            i += 1
            if machine != rec.get("machine"):
                continue
            if _sess(path) == session:
                matched = path
                break
        if matched is None:
            continue
        row["next_within"] += 1
        if matched not in len_cache:
            raw = _read_whole_bytes(matched)
            len_cache[matched] = last_user_len(raw) if raw is not None else None
        n = len_cache[matched]
        if n is not None and n <= short_chars:
            row["next_short"] += 1
    for row in out.values():
        n = row["session_known"]
        if n:
            row["within_pct"] = round(100.0 * row["next_within"] / n, 1)
            row["short_pct"] = round(100.0 * row["next_short"] / n, 1)
    out["minutes"] = minutes
    out["short_chars"] = short_chars
    return out


def turn_class(shape):
    """The conservation class of a read response."""
    if shape["tool_uses"] > 0:
        return "tool_use"
    if shape["stop_reason"] == "end_turn":
        return "proxy_text" if _PROXY_TEXT_RX.match(shape["text"]) else "ended"
    if shape["stop_reason"] is None:
        return "no_stop"
    return "other_stop"


def parse_bound(value):
    """`2026-12-15T09:57Z`, `...T09:57:00Z` or the capture form
    `...T09-57-00-000Z` (a capture's timestamp pasted as a bound) -> aware UTC
    datetime. None when it is none of them."""
    m = _BOUND_RX.match(value.strip())
    if not m:
        return None
    day, hh, mm, ss = m.group(1), int(m.group(2)), int(m.group(3)), int(m.group(4) or 0)
    frac = (m.group(5) or "").ljust(6, "0")
    try:
        return datetime.strptime(day, "%Y-%m-%d").replace(
            tzinfo=timezone.utc, hour=hh, minute=mm, second=ss, microsecond=int(frac or 0))
    except ValueError:
        return None


def _fmt_dt(dt):
    return dt.strftime("%Y-%m-%dT%H:%MZ")


def _fmt_span(seconds):
    seconds = int(seconds)
    return "%dh%02dm" % (seconds // 3600, (seconds % 3600) // 60)


def _read_whole_text(path):
    try:
        with open(path, "r", encoding="utf-8", errors="replace") as fh:
            return fh.read()
    except OSError:
        return None


def _read_whole_bytes(path):
    try:
        with open(path, "rb") as fh:
            return fh.read()
    except OSError:
        return None


def _identity(fn, m, text):
    """(label, model, pid, reqN) of a response: the writer's header first, the
    file name when the header is missing."""
    header = _TC.HDR.search(text[:HEADER_BYTES])
    if header:
        return header.group(1), header.group(2), int(header.group(4)), int(header.group(3))
    label, _sep, model = m.group(2).partition("-")
    pid = _RESP_PID_RX.match(fn)
    return label, model, int(pid.group(1)), int(pid.group(2))


def _list_responses(roots, since, until, seen):
    """The responses of the window: a PURE pass (names only, nothing is opened)."""
    out, unknown = [], 0
    for root in roots:
        for fn in os.listdir(root):
            if not fn.startswith("resp-") or fn in seen:
                continue
            seen.add(fn)
            m = _TC.RESP_FN.match(fn)
            if not m:
                unknown += 1
                continue
            dt = _TC.capture_dt(m.group(1))
            if dt is None or dt < since or dt >= until:
                continue
            out.append((root, fn, m))
    return out, unknown


def _pair(rec_ts, pid, req_n, reqs, max_lag):
    """The request dict a response pairs with, or None. Temporal and bounded:
    the latest request of that key before the response, within --max-lag."""
    candidates = reqs.get((pid, req_n))
    pick = _TC.pick_request(candidates, rec_ts) if candidates else None
    if pick is None:
        return None
    lag = (_TC.capture_dt(rec_ts) - _TC.capture_dt(pick["ts"])).total_seconds()
    return pick if 0 <= lag <= max_lag else None


def _one(fn, m, text, reqs, max_lag, tail_chars):
    """The census record of one response. `cls == "empty"`: nothing to read."""
    rec = {"ts": m.group(1), "cls": "empty", "family": None, "machine": None,
           "paired": False, "req_path": None, "kind": None, "markers": [],
           "stop": None, "writer_stop": None, "tool_uses": 0, "marker_tail": {},
           "_session": None}
    shape = scan_response(text)
    if shape is None:
        return rec
    label, model, pid, req_n = _identity(fn, m, text)
    known = label in _CC.LABELS
    rec["family"] = _FAM.family_of(label if known else "-", model)
    rec["stop"] = shape["stop_reason"]
    rec["writer_stop"] = shape["writer_stop"]
    rec["tool_uses"] = shape["tool_uses"]
    rec["cls"] = turn_class(shape)
    if rec["cls"] == "ended":
        rec["kind"], rec["markers"] = classify_text(shape["text"], tail_chars)
        rec["marker_tail"] = marker_tail(shape["text"], tail_chars)
    pick = _pair(rec["ts"], pid, req_n, reqs, max_lag)
    if pick is not None:
        rec["paired"] = True
        rec["machine"] = pick["machine"] or "(no-machine)"
        rec["_pick_ts"] = pick["ts"]
        rec["_key"] = (pid, req_n)
    return rec


def census(dirs, since, until, max_lag=MAX_LAG, tail_chars=TAIL_CHARS, workers=1,
           followup_min=FOLLOWUP_MINUTES, short_chars=SHORT_USER_CHARS):
    """The reading, as a dict (what --json prints and the text report renders)."""
    roots = [str(d) for d in dirs]
    for root in roots:
        if not os.path.isdir(root):
            raise NotADirectoryError(root)
    seen_resp, seen_req = set(), set()
    responses, unknown_names = _list_responses(roots, since, until, seen_resp)

    reqs, fn_by = {}, {}
    cutoff = since - timedelta(seconds=max_lag)
    for root in roots:
        names = [fn for fn in os.listdir(root) if _TC.REQ_FN.match(fn)]
        for fn in names:
            m = _TC.REQ_FN.match(fn)
            fn_by[(int(m.group(1)), int(m.group(2)), m.group(3))] = os.path.join(root, fn)
        part = _TC.load_requests(root, cutoff, seen=seen_req, until_dt=until,
                                 names=names, workers=workers)
        for key, lst in part.items():
            reqs.setdefault(key, []).extend(lst)
    for lst in reqs.values():
        lst.sort(key=lambda d: d["ts"])

    paths = [os.path.join(root, fn) for root, fn, _m in responses]
    recs = [_one(fn, m, text, reqs, max_lag, tail_chars)
            for (_root, fn, m), text in zip(responses, _TC._iter_texts(paths, _read_whole_text, workers))]

    # The workspace needs the request BODY (the preamble sits in the last user
    # message): read for the ended turns alone, the only rows that table it.
    lanes, lane_paths = [], []
    for rec in recs:
        if rec["cls"] != "ended" or not rec["paired"]:
            continue
        path = fn_by.get((rec["_key"][0], rec["_key"][1], rec["_pick_ts"]))
        if path is None:
            rec["lane"], rec["body_read"] = "(body-unread)", False
            continue
        lanes.append(rec)
        lane_paths.append(path)
    for rec, raw in zip(lanes, _TC._iter_texts(lane_paths, _read_whole_bytes, workers)):
        leaf, _cc = _CWD.lane_key(raw) if raw else (None, False)
        rec["lane"] = leaf if leaf else "(non-cc)"
        rec["body_read"] = raw is not None
        rec["_session"] = _session_of(raw) if raw else None
    result = aggregate(recs, unknown_names, len(responses), since, until)
    result["followup"] = _followup(recs, reqs, fn_by, followup_min, short_chars)
    for rec in recs:
        rec.pop("_key", None)
        rec.pop("_pick_ts", None)
        rec.pop("_session", None)
    return result


def _empty_row():
    return {"responses": 0, "ended": 0, "announce": 0, "offer": 0, "listed": 0,
            "plain": 0, "empty": 0, "proxy_text": 0, "tool_use": 0, "tool_use_end_turn": 0,
            "no_stop": 0, "other_stop": 0, "unpaired": 0}


def _count(row, rec):
    row["responses"] += 1
    row[rec["cls"]] += 1
    if rec["kind"] is not None:
        row[rec["kind"]] += 1
    if rec["cls"] == "tool_use" and rec["stop"] == "end_turn":
        row["tool_use_end_turn"] += 1
    if not rec["paired"] and rec["cls"] != "empty":
        row["unpaired"] += 1


def _share(row):
    return (100.0 * row["announce"] / row["ended"]) if row["ended"] else None


def aggregate(recs, unknown_names, listed, since, until):
    """Numbers only: the records' text is long gone by the time this runs."""
    cons = collections.Counter(r["cls"] for r in recs)
    by_family, by_machine, by_lane = ({}, {}, {})
    for rec in recs:
        if rec["family"] is not None:
            _count(by_family.setdefault(rec["family"], _empty_row()), rec)
        if rec["machine"] is not None:
            _count(by_machine.setdefault(rec["machine"], _empty_row()), rec)
        if rec["cls"] == "ended" and "lane" in rec:
            row = by_lane.setdefault("%s:%s" % (rec["machine"], rec["lane"]), {}).setdefault(
                rec["family"], {"ended": 0, "announce": 0, "offer": 0, "listed": 0,
                                "plain": 0, "empty": 0, "body_unread": 0})
            row["ended"] += 1
            row[rec["kind"]] += 1
            row["body_unread"] += 0 if rec.get("body_read") else 1
    markers = collections.Counter()
    multi = 0
    for rec in recs:
        if rec["cls"] == "ended":
            markers.update(rec["markers"])
            multi += 1 if len(rec["markers"]) >= 2 else 0
    stamps = sorted(r["ts"] for r in recs)
    covered = ((_TC.capture_dt(stamps[-1]) - _TC.capture_dt(stamps[0])).total_seconds()
               if stamps else 0.0)
    # The writer notes the model's stop_reason on a closed stream and the abort
    # cause on a broken one: only a body that HAS a stop_reason is comparable.
    compared = [r for r in recs if r["stop"] is not None and r["writer_stop"] is not None]
    dist = collections.defaultdict(list)
    for rec in recs:
        if rec["cls"] == "ended":
            for mname, d in (rec.get("marker_tail") or {}).items():
                dist[mname].append(d)
    marker_tail_rows = {}
    for mname, ds in dist.items():
        ds = sorted(ds)
        buckets = {"0-40": 0, "41-120": 0, "121-400": 0, ">400": 0}
        for d in ds:
            key = "0-40" if d <= 40 else "41-120" if d <= 120 else "121-400" if d <= 400 else ">400"
            buckets[key] += 1
        marker_tail_rows[mname] = {"hits": len(ds), "min": ds[0], "p50": ds[len(ds) // 2],
                                   "max": ds[-1], "buckets": buckets}
    return {
        "window": {
            "since": _fmt_dt(since), "until": _fmt_dt(until),
            "requested_s": (until - since).total_seconds(),
            "covered_s": covered,
            "first": stamps[0] if stamps else None, "last": stamps[-1] if stamps else None,
            "ge_6h": bool(stamps) and (until - since) >= timedelta(hours=WINDOW_HOURS)
            and covered >= WINDOW_HOURS * 3600.0,
        },
        "unknown_names": unknown_names,
        # Identity, pinned: listed == read + empty. `read` = classed.
        "conservation": {
            "listed": listed,
            "read": sum(v for k, v in cons.items() if k != "empty"),
            "empty": cons.get("empty", 0),
            "classes": {c: cons.get(c, 0) for c in
                        ("ended", "tool_use", "no_stop", "other_stop", "proxy_text")},
        },
        "ended": {k: sum(1 for r in recs if r["cls"] == "ended" and r["kind"] == k) for k in KINDS},
        "pairing": {
            "paired": sum(1 for r in recs if r["paired"]),
            "unpaired": sum(1 for r in recs if not r["paired"] and r["cls"] != "empty"),
        },
        "writer": {"compared": len(compared),
                   "differ": sum(1 for r in compared if r["writer_stop"] != r["stop"])},
        "by_family": by_family, "by_machine": by_machine, "by_lane": by_lane,
        "markers": dict(sorted(markers.items(), key=lambda kv: (-kv[1], kv[0]))),
        "marker_tail": marker_tail_rows,
        "multi_marker": multi,
    }


def render(res):
    """The text report: numbers and names, ASCII only."""
    w = res["window"]
    out = []
    out.append("turn-end-census -- ended turns that only announce a next action (#1751)")
    out.append("window  : %s .. %s (until exclusive) = %s requested" % (
        w["since"], w["until"], _fmt_span(w["requested_s"])))
    out.append("covered : %s .. %s (first..last response read, to the second) = %s%s" % (
        w["first"] or "-", w["last"] or "-", _fmt_span(w["covered_s"]),
        "  [>= %dh: %s]" % (WINDOW_HOURS, "yes" if w["ge_6h"] else "NO") if w["first"] else ""))
    out.append("responses listed: %d  (resp-* names outside the grammar: %d)" % (
        res["conservation"]["listed"], res["unknown_names"]))
    out.append("pairing : %d paired / %d unpaired" % (res["pairing"]["paired"], res["pairing"]["unpaired"]))
    c, e = res["conservation"], res["ended"]
    out.append("conservation: %d listed = %d read + %d unreadable/empty" % (
        c["listed"], c["read"], c["empty"]))
    out.append("  classes (read responses): %s" % " | ".join("%s %d" % (k, v) for k, v in c["classes"].items()))
    out.append("  ended %d = announce %d + offer %d + listed %d + plain %d + empty text %d" % (
        c["classes"]["ended"], e["announce"], e["offer"], e["listed"], e["plain"], e["empty"]))
    wr = res["writer"]
    out.append("writer cross-check (stop_reason, the `# extra=` line vs the body): "
               "%d compared, %d differ" % (wr["compared"], wr["differ"]))

    def _row(label, row, extra):
        share = _share(row)
        cells = ["%-22s" % label[:22], "%9d" % row["responses"], "%7d" % row["ended"],
                 "%8d" % row["announce"], "%7s" % ("-" if share is None else "%.1f%%" % share)]
        return " ".join(cells + extra(row))

    out.append("")
    out.append("BY SERVED FAMILY")
    out.append("%-22s %9s %7s %8s %7s %6s %6s %7s %9s %7s %10s %6s" % (
        "family", "responses", "ended", "announce", "share", "offer", "listed", "plain",
        "tool_use", "no_stop", "tool+end", "unpr"))
    for fam in sorted(res["by_family"], key=lambda f: (-res["by_family"][f]["ended"], f)):
        out.append(_row(fam, res["by_family"][fam], lambda r: [
            "%6d" % r["offer"], "%6d" % r["listed"], "%7d" % r["plain"], "%9d" % r["tool_use"],
            "%7d" % r["no_stop"], "%10d" % r["tool_use_end_turn"], "%6d" % r["unpaired"]]))

    out.append("")
    out.append("BY MACHINE")
    out.append("%-22s %9s %7s %8s %7s %6s %6s %7s %9s" % (
        "machine", "responses", "ended", "announce", "share", "offer", "listed", "plain", "tool_use"))
    for mach in sorted(res["by_machine"], key=lambda m: (-res["by_machine"][m]["ended"], m)):
        out.append(_row(mach, res["by_machine"][mach], lambda r: [
            "%6d" % r["offer"], "%6d" % r["listed"], "%7d" % r["plain"], "%9d" % r["tool_use"]]))

    out.append("")
    out.append("LANE x FAMILY -- ended turns only (the workspace needs the request body, read for those alone)")
    out.append("%-34s %-16s %7s %8s %7s %6s %6s %7s" % (
        "machine:workspace", "family", "ended", "announce", "share", "offer", "listed", "plain"))
    lane_rows = [(lane, fam, row) for lane, fams in res["by_lane"].items()
                 for fam, row in fams.items()]
    for lane, fam, row in sorted(lane_rows, key=lambda t: (-t[2]["ended"], t[0], t[1])):
        share = (100.0 * row["announce"] / row["ended"]) if row["ended"] else None
        out.append("%-34s %-16s %7d %8d %7s %6d %6d %7d" % (
            lane[:34], fam[:16], row["ended"], row["announce"],
            "-" if share is None else "%.1f%%" % share, row["offer"], row["listed"], row["plain"]))
    out.append("markers hit in the tail of an ended turn (one turn may hit several: %d did): %s" % (
        res["multi_marker"], ", ".join("%s %d" % kv for kv in res["markers"].items()) or "none"))
    mt = res.get("marker_tail") or {}
    out.append("")
    out.append("MARKER TAIL -- closest hit per ended turn, in characters AFTER the match ends (0 = at the end)")
    if not mt:
        out.append("  (no marker hit)")
    for mname in sorted(mt, key=lambda k: (-mt[k]["hits"], k)):
        s = mt[mname]
        b = s["buckets"]
        out.append("  %-22s hits %5d  min %4d  p50 %4d  max %4d  [0-40 %d | 41-120 %d | 121-400 %d | >400 %d]" % (
            mname[:22], s["hits"], s["min"], s["p50"], s["max"],
            b["0-40"], b["41-120"], b["121-400"], b[">400"]))
    fu = res.get("followup") or {}
    if fu:
        out.append("")
        out.append("FOLLOWUP ORACLE -- next request of the SAME session within %s min; "
                   "short = last text-bearing user message <= %s chars" % (fu.get("minutes"), fu.get("short_chars")))
        for grp in ("announce", "other"):
            g = fu[grp]
            wp = "-" if g["within_pct"] is None else "%.1f%%" % g["within_pct"]
            sp = "-" if g["short_pct"] is None else "%.1f%%" % g["short_pct"]
            out.append("  %-9s turns %5d  session_known %5d  next_within %5d (%s)  next_short %5d (%s)" % (
                grp, g["turns"], g["session_known"], g["next_within"], wp, g["next_short"], sp))
    return "\n".join(out)


def main(argv=None):
    ap = argparse.ArgumentParser(
        description="Share of ended turns (end_turn, no tool call) whose final text "
                    "only announces a next action. Prints numbers and names, never text.")
    ap.add_argument("--dir", action="append", required=True, metavar="CAPTURES",
                    help="a capture directory (repeatable; a name is read once, first root wins)")
    ap.add_argument("--since", required=True, metavar="YYYY-MM-DDTHH:MMZ",
                    help="window start, UTC, inclusive")
    ap.add_argument("--until", metavar="YYYY-MM-DDTHH:MMZ",
                    help="window end, UTC, EXCLUSIVE (default: now)")
    ap.add_argument("--max-lag", type=int, default=MAX_LAG, metavar="S",
                    help="latest request of (pid, reqN) at most S s before the response (default %d)" % MAX_LAG)
    ap.add_argument("--tail-chars", type=int, default=TAIL_CHARS, metavar="N",
                    help="characters of final text read for markers (default %d)" % TAIL_CHARS)
    ap.add_argument("--followup-min", type=int, default=FOLLOWUP_MINUTES, metavar="N",
                    help="oracle: next request of the same session within N minutes (default %d)"
                         % FOLLOWUP_MINUTES)
    ap.add_argument("--workers", type=int, default=4, metavar="N",
                    help="read threads (1 = serial; default 4)")
    ap.add_argument("--json", action="store_true", help="the reading as one JSON object")
    args = ap.parse_args(argv)

    since = parse_bound(args.since)
    if since is None:
        ap.error("--since is not a UTC bound (expected 2026-12-15T03:57Z)")
    until = parse_bound(args.until) if args.until else datetime.now(timezone.utc)
    if until is None or until <= since:
        ap.error("--until must be a UTC bound later than --since")
    try:
        res = census(args.dir, since, until, max_lag=args.max_lag,
                     tail_chars=args.tail_chars, workers=args.workers,
                     followup_min=args.followup_min)
    except NotADirectoryError as exc:
        print("not a directory: %s" % exc, file=sys.stderr)
        return 2
    if args.json:
        print(json.dumps(res, indent=1, sort_keys=True))
    else:
        print(render(res))
    return 0


if __name__ == "__main__":
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(errors="replace")
    sys.exit(main())
