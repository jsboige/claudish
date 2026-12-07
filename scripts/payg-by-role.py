#!/usr/bin/env python
"""PAYG share per ROLE, from the hub's request/response capture pairs (#41).

Why this exists
---------------
The cascade can serve a `claude-sonnet-5-5` request from GLM (forfait), DeepSeek
Flash (PAYG), MiniMax (forfait), swift (local) or the Anthropic lane. The hub
log knows the ROLE (`[Request] model=`) and the SERVED model (`[ttft] model=`)
but never pairs them — `[Request]` carries no reqN. The capture pair does:

    req-1-<N>-<ts>-direct.json            the request body: model = the ROLE
    resp-1-r<N>-<ts>-<format>-<model>.sse the served response: model = SERVED

Counting traps this script exists to avoid
------------------------------------------
1. reqN RESTARTS, so `N` alone is NOT a key (#48, measured). Two resp files named
   `r10100` exist — one from 27/10, one from 28/10. A pair is accepted only when
   both halves name the same `N` AND the response timestamp falls inside
   [req_ts, req_ts + MAX_STREAM_S] AND no later request with the same key
   precedes that response (a response is credited ONCE — trap 6); everything
   else is reported UNMATCHED, never guessed.
2. The capture directory is FLAT and holds ~145k files. `glob` dies there (>120 s,
   and returns an EMPTY set under write load — silence is not "no traffic").
   One `os.scandir` pass, no glob, no recursion — and NO `is_file()`: on a
   Docker-Desktop bind mount each stat costs ~14 ms, measured 2026-10-28 as
   5.6 s of CPU inside 35 min of wall clock for a 24 h run (I/O-blocked on
   145k per-entry stats, not on work). The name decides; the regexes already
   require a .json/.sse suffix. By role, the request opens are bounded by
   --max-pairs and the overflow is REPORTED, never silently dropped. Under
   --by-seat EVERY request in the window is opened (HEAD_BYTES each, matched
   or not): a seat's coverage is resolved pairs over its REQUESTS, so there
   --max-pairs bounds the pairs, not the opens.
3. A role is read from the request BODY, never inferred from the served model:
   `glm-5.3` serves sonnet, fable and haiku requests alike.
4. PAYG is decided by an explicit MODEL -> PLAN table (below), never by "not
   Anthropic": `deepseek-v4.1-flash-1017` is the QWEN PREPAID alias, while
   `deepseek-flash` and `deepseek-v4-flash` are PAYG. The names differ by a
   suffix; the table is the only thing that can be reviewed.
5. Request bodies can be megabytes (msgs=446). Only the first HEAD_BYTES of each
   request file is read — the `model` field is at the top of the JSON object.
6. The capture counter is PER PROCESS and ZERO-PADDED on both halves
   (`req-1-0001-…` / `resp-1-r0001-…`). The key is `(pid, N)`, normalised the
   SAME way on both halves — literally `N.lstrip("0") or "0"`: `"0001"` reads
   `"1"` and `"0000"` reads `"0"`. The regexes have already made `N`
   digits-only, so this equals `int(N)` without parsing one. Normalising ONE
   side only hides the first 999 requests of every process START (measured
   03/12 — the pairing missed 41 % of that window; measured 04/12 on the
   hub's last 24 h: 3 starts, 2 997 requests, 3.4 % of 88 572 — so the blind
   spot is per RESTART, not a fixed share, and it reads as a per-seat fact).
   The repo already applies the rule elsewhere: `native-consumption.py` keys
   on `(pid, int(N))` for the same reason.
   The pid is `1` for every container life, so a restart REPLAYS the counter:
   a request whose process died before its response landed shares its key
   with the next life's request, and while the two windows overlap that one
   response would make two pairs. It is credited to the LATEST request at or
   before it; the dead one is UNMATCHED. Measured on the hub corpus
   02/12–05/12 (3.6 days, 142 299 pairs): 0 such shapes — the rule changes
   nothing measured.

By seat (--by-seat)
-------------------
The same pairing and the same plan table, attributed to the seat that sent the
request (`machine:lane`, read from the capture ENVELOPE, never from the body).
Measured 03/12 on the hub corpus, 8 671 pairs: `lane` is EMPTY on every one, so
the attribution is per MACHINE, not per `machine:workspace` — the output says so
instead of printing a lane column that reads as filled. Pairs without a machine
land under `<no-machine>`, and are counted: 5.8 % of that corpus.
A seat is LISTED when the window saw at least one of its REQUESTS, matched or
not: a seat whose requests all went unmatched prints with n=0 and its request
count, and its share is `n/a` — the seat with the worst coverage is not the one
the table drops (#1400 CR).

Usage
-----
  python -I scripts/payg-by-role.py                         # last 24 h, human table
  python -I scripts/payg-by-role.py --hours 6               # the wall episode itself
  python -I scripts/payg-by-role.py --by-seat --max-pairs 40000   # the same, per machine
  python -I scripts/payg-by-role.py --json                  # machine-readable
  python -I scripts/payg-by-role.py --print-table           # the plan classifier
  python -I scripts/payg-by-role.py --selftest              # synthetic, no real data

Exit: 0 ok, 2 nothing in the window, an unreadable capture dir, or selftest failure.
"""
from __future__ import annotations

import argparse
import ast
import contextlib
import io
import json
import os
import re
import sys
import tempfile
import time
import traceback
from bisect import bisect_right
from collections import Counter, defaultdict
from datetime import datetime, timedelta, timezone

# Generous upper bound for "this response belongs to that request": the capture
# name carries the FIRST-BYTE time, measured 8.6 s after the request on a real
# pair; a long stream can push it further, but past MAX_STREAM_S the same-N
# candidate is more likely a counter reuse than this request's own response.
MAX_STREAM_S = 300

HEAD_BYTES = 4096

TS_PAT = r"\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z"
TS_RE = re.compile(r"^(\d{4})-(\d{2})-(\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z$")
# The timestamp is spelled out in both patterns: with a lazy `(.+?)` the dash
# inside the date splits first and every file is silently skipped (measured —
# the first selftest returned 0/3 because of exactly that).
REQ_RE = re.compile(r"^req-(\d+)-(\d+)-(" + TS_PAT + r")-(.+)\.json$")
# Longer formats first: `openai-responses` must win over `openai`.
# `native` (the Anthropic lane — the subscription credential) and `responses`
# (the OpenAI Responses API) are shapes the hub writes and this alternation
# did NOT accept: measured 03/12 on the hub corpus, 214 response files in one
# window (169 native Opus + 45 OpenAI Responses) were invisible to the pairing.
# A lane that is not in the alternation is not a quiet lane, it is an
# unmeasured one — and an unmeasured lane reads as a clean one.
RESP_RE = re.compile(r"^resp-(\d+)-r(\d+)-(" + TS_PAT +
                     r")-(openai-responses|openai|anthropic|gemini|ollama|native|responses)-(.+)\.sse$")
ROLE_RE = re.compile(r'^claude-(opus|sonnet|haiku|fable)')

# MODEL -> PLAN. Prepaid = a subscription/forfait pays it; local = our own engine
# (no per-token bill); payg = metered money. An unlisted name reads UNKNOWN and is
# reported as such — an unclassified model must never be silently counted as
# prepaid (that is how a PAYG leak stays invisible). One deliberate exception: the
# narrow family fallback in plan_of() classifies an unlisted `deepseek-*` as payg
# (#1542). A new DeepSeek id used to read `unknown`, so a metered turn silently
# left the PAYG share low until someone noticed (#1532) — the fallback catches the
# next id the day it appears. The explicit table still wins: the Qwen prepaid
# alias below is spelled like a PAYG id, which is exactly why the order matters.
PLAN = {
    # --- forfaits ---
    "glm-5.3": "prepaid",
    "glm-5.2": "prepaid",
    "glm-5.4": "prepaid",      # GLM Coding plan (the direct z.ai lane, same account as 5.3)
    "glm-4.5-air": "prepaid",
    "MiniMax-M3.1-Flash": "prepaid",
    "MiniMax-M3": "prepaid",
    "gpt-6.1-sol": "prepaid",
    # The OpenAI Responses lane (capture tag `responses`), served from the
    # Codex/subscription account whose weekly credits the fleet tracks (the
    # same account as gpt-6.1-sol above). FALSIFICATION: if one of these is
    # ever served by a metered OpenAI API key, this row hides a PAYG leak and
    # must be split — the captured model name alone cannot tell the two.
    "gpt-6-luna": "prepaid",
    "gpt-6.1-terra": "prepaid",
    "gpt-6.2-sol": "prepaid",
    # Kimi forfait is cancelled (27/10) but the rung still exists on some seats:
    # labelled apart so it can never be read as "forfait still paying".
    "k3.1-pro": "forfait-cancelled",
    "kimi-k3": "forfait-cancelled",
    # --- local engines (free) ---
    "swift-1.5-27b": "local",
    "swift-1.5-27b-no-thinking": "local",
    "qwen3.6-35b-a3b": "local",
    "frognano-4b": "local",
    # --- PAYG (metered) ---
    "deepseek-flash": "payg",
    "deepseek-v4-flash": "payg",     # the RSM condensation client names it directly (#713)
    "deepseek-chat": "payg",
    "deepseek-reasoner": "payg",
    "deepseek-v4-pro": "payg",       # 18 responses 04:10-04:29Z on 07/12 read `unknown` (#1532)
    # --- prepaid alias whose NAME looks PAYG: never classify by name ---
    "deepseek-v4.1-flash-1017": "prepaid",  # qwen-token-plan alias (Qwen plan, walled until 11/11)
}


def parse_ts(s: str):
    m = TS_RE.match(s)
    if not m:
        return None
    y, mo, d, h, mi, se, ms = (
        int(m.group(1)), int(m.group(2)), int(m.group(3)),
        int(m.group(4)), int(m.group(5)), int(m.group(6)), int(m.group(7)),
    )
    return datetime(y, mo, d, h, mi, se, ms * 1000, tzinfo=timezone.utc).timestamp()


def role_of(model: str) -> str:
    if not model:
        return "unknown"
    m = ROLE_RE.match(model)
    return m.group(1) if m else "other:" + model


def plan_of(model: str) -> str:
    if not model:
        return "unknown"
    if model in PLAN:
        return PLAN[model]
    if model.startswith("claude-"):
        return "native"
    # family fallbacks, deliberately narrow
    # `deepseek-*` is metered money (#1542). This MUST stay below the PLAN
    # lookup: `deepseek-v4.1-flash-1017` is the Qwen Token Plan alias and reads
    # prepaid from the table, even though its name looks like a PAYG id. Without
    # the fallback the next unlisted DeepSeek id reads `unknown` and drops out of
    # the PAYG share, which is how #1532 stayed invisible for 18 responses.
    if model.startswith("deepseek-"):
        return "payg"
    if model.startswith("glm-") or model.startswith("zai-glm-"):
        return "prepaid"
    # `z-ai_glm-*` is the OpenRouter CATALOGUE spelling (`z-ai/glm-4.5-air`,
    # `/` flattened to `_` in capture filenames), not the z.ai forfait lane.
    # Measured on the wire 14/11 (review c.6891755835): the client sends bare
    # `glm-4.5-air`, the hub's vendor-prefix resolution maps it to the
    # OpenRouter entry, and the response is served `z-ai_glm-4.5-air` with
    # parser=openai (req-1-18737-2026-11-14T15-20-21-500Z-direct.json, an RSM
    # condensation checkpoint). OpenRouter bills per token: PAYG. The bare
    # `glm-4.5-air` above stays prepaid — that spelling is the z.ai direct lane.
    if model.startswith("z-ai_glm-"):
        return "payg"
    if model.startswith("MiniMax-"):
        return "prepaid"
    return "unknown"


def read_requested_model(path: str) -> str:
    """The requested model, read from the head of the body only."""
    try:
        with open(path, "rb") as f:
            head = f.read(HEAD_BYTES).decode("utf-8", "replace")
    except OSError:
        return ""
    m = re.search(r'"model"\s*:\s*"([^"]+)"', head)
    return m.group(1) if m else ""


# The capture file is `{"ts":..,"machine":..,"lane":..,...,"body":{..}}`: the
# envelope precedes the body, so the first HEAD_BYTES hold it whole (measured
# 03/12: 8 671 / 8 671 pairs on the hub corpus). A pair whose envelope cannot be
# parsed keeps its ROLE and lands under the seat `<no-envelope>` — it is counted,
# never dropped and never attributed by guess.
NO_ENVELOPE = "<no-envelope>"
NO_MACHINE = "<no-machine>"


def read_request_meta(path: str) -> dict:
    """The requested model AND the capture envelope, from the head of the file.

    The envelope is PARSED, never regexed: a `"lane"` inside a tool result or a
    message must not win (the trap `traffic-consumption.py` pins on its side).
    Only the envelope keys the seat table uses are read — the body is never
    parsed here.
    """
    meta = {"model": "", "machine": "", "lane": "", "entrypoint": "",
            "meta_fail": ""}
    try:
        with open(path, "rb") as f:
            head = f.read(HEAD_BYTES).decode("utf-8", "replace")
    except OSError:
        meta["meta_fail"] = "head-unreadable"
        return meta
    i = head.find('"body":')
    if i <= 0:
        meta["meta_fail"] = "no-body-key-in-head"
    else:
        try:
            env = json.loads(head[:i].rstrip().rstrip(",") + "}")
            if isinstance(env, dict):
                for k in ("machine", "lane", "entrypoint"):
                    v = env.get(k)
                    meta[k] = "" if v is None else str(v)
            else:
                meta["meta_fail"] = "envelope-not-an-object"
        except ValueError:
            meta["meta_fail"] = "envelope-unparsed"
    m = re.search(r'"model"\s*:\s*"([^"]+)"', head)
    meta["model"] = m.group(1) if m else ""
    return meta


def scan(captures: str, since_ts: float, until_ts: float, max_pairs: int = 4000,
         reader=None):
    """One pass over the flat capture dir. Returns (pairs, stats).

    `reader` is the function that reads the first element of each pair from the
    request file: `read_requested_model` (a str — the default, the by-role
    table) or `read_request_meta` (a dict — `--by-seat`). The pairing rule is
    the same for both; only what travels WITH the pair changes.

    No `entry.is_file()`: on a Docker-Desktop bind mount every stat costs ~14 ms
    here (MEASURED 2026-10-28: 145k entries, 5.6 s of CPU in 35 min of wall
    clock - the scan was I/O-blocked on per-entry stats, not on work). The name
    decides, and the regexes already require a `.json`/`.sse` suffix, so a
    directory can never match. Directory enumeration alone is fast.
    """
    read = reader or read_requested_model
    # The counter is PER PROCESS: the capture names it `req-<pid>-<N>` and
    # `resp-<pid>-r<N>`, and the pid is part of the key. MEASURED 03/12 on the
    # hub corpus: the key must carry the pid, and BOTH sides must normalise
    # their N the same way.
    #
    # The normalization was the bigger bug: the request side kept the raw
    # zero-padded string ("0001") while the response side was stripped
    # ("1"), so the two halves of a pair never met — except when the counter
    # had reached 4 digits (N >= 1000), i.e. for the long-lived process runs
    # only. BOTH writers pad to FOUR — `request-logger.ts:238` and
    # `response-capture.ts:134` — so "0999" met "999" never, and "1000" met
    # "1000" always: the old join matched from N >= 1000, NOT from 10 000.
    # Measured on the same window: 1 597 of 2 712 requests matched, and
    # the matched set was NOT a sample — it was the requests served by the
    # processes that had survived 1 000 requests. A blind spot shaped like
    # a process lifetime reads as a per-seat fact. The blind spot was 41 %.
    reqs = defaultdict(list)   # (pid, N) -> [(ts, path, raw_ts)]
    resps = defaultdict(list)  # (pid, N) -> [(ts, model, raw_ts)]
    # Requests in (until_ts, until_ts + MAX_STREAM_S]: OUTSIDE the window, so
    # never paired nor counted, but kept as SHADOWS. A response just past the
    # upper bound may belong to a request that is itself past it; without its
    # time, the older in-window request of the same (pid, N) would take that
    # response (independent finding on #1469, 05/12).
    margin = defaultdict(list)  # (pid, N) -> [ts]
    try:
        entries = os.scandir(captures)
    except OSError as e:
        # The docstring's promise — "a quiet dir and an unreadable dir must never
        # look alike" — is only kept if the unreadable one SAYS so. A traceback
        # reads as a broken instrument, and a broken instrument gets replaced by
        # a greppable lie.
        print(f"capture dir unreadable: {captures} "
              f"({e.strerror or e}) — nothing was measured", file=sys.stderr)
        raise SystemExit(2)
    with entries:
        for entry in entries:
            name = entry.name
            if name.startswith("req-"):
                m = REQ_RE.match(name)
                if not m:
                    continue
                ts = parse_ts(m.group(3))
                if ts is None or ts < since_ts or ts > until_ts + MAX_STREAM_S:
                    continue
                key = m.group(1), m.group(2).lstrip("0") or "0"
                if ts > until_ts:
                    margin[key].append(ts)
                    continue
                reqs[key].append((ts, entry.path, m.group(3)))
            elif name.startswith("resp-"):
                m = RESP_RE.match(name)
                if not m:
                    continue
                ts = parse_ts(m.group(3))
                if ts is None or ts < since_ts - MAX_STREAM_S or ts > until_ts + MAX_STREAM_S:
                    continue
                resps[m.group(1), m.group(2).lstrip("0") or "0"].append((ts, m.group(5), m.group(3)))
    pairs = []
    unmatched = 0
    ambiguous = 0
    capped = 0
    # The per-seat COVERAGE: how many requests each seat sent in the window,
    # matched or not. A PAYG share per seat is meaningless without its own
    # denominator — a seat at 10 % coverage and a seat at 90 % print the same
    # share, and only one of them is a fact about that seat. Counted only in
    # the by-seat mode (the reader returns the envelope there).
    seat_requests = Counter()
    by_seat_mode = reader is read_request_meta
    for key, items in reqs.items():
        cand = sorted(resps.get(key, []))
        # A response is credited to ONE request — the latest one at or before
        # it (#1400 follow-up 6). The pid is `1` for every container life, so
        # a restart replays the counter: a request whose process died before
        # its response landed shares its `(pid, N)` with the next life's
        # request, and while the two windows overlap the one response made
        # two pairs. `first_later[i]` is the first request of the same key
        # AFTER items[i] (None when there is none); a candidate at or after
        # it belongs to that later request, never to this one.
        first_later = None
        shadows = margin.get(key, [])
        if len(items) + len(shadows) > 1:
            times = sorted([t for t, _p, _r in items] + shadows)
            first_later = []
            for t, _p, _r in items:
                j = bisect_right(times, t)
                first_later.append(times[j] if j < len(times) else None)
        for i, (ts, path, raw) in enumerate(items):
            shadow = first_later[i] if first_later else None
            ok = [c for c in cand if ts <= c[0] <= ts + MAX_STREAM_S
                  and not (shadow is not None and shadow <= c[0])]
            if len(ok) == 1:
                # The body read is the other measured cost. By role it is one
                # open per pair, so --max-pairs bounds it; under --by-seat
                # every request of the window is opened, whatever becomes of
                # it. Past the bound the pair is counted as capped, NEVER
                # silently dropped: a truncated window that reports itself
                # complete is the same lie as a glob returning an empty set.
                if len(pairs) >= max_pairs:
                    capped += 1
                    if by_seat_mode:
                        seat_requests[seat_key(read(path))] += 1
                    continue
                first = read(path)
                pairs.append((first, ok[0][1], raw, ok[0][2]))
                if by_seat_mode:
                    seat_requests[seat_key(first)] += 1
            elif not ok:
                unmatched += 1
                if by_seat_mode:
                    seat_requests[seat_key(read(path))] += 1
            else:
                ambiguous += 1
                if by_seat_mode:
                    seat_requests[seat_key(read(path))] += 1
    return pairs, {"requests": sum(len(v) for v in reqs.values()),
                   "responses": sum(len(v) for v in resps.values()),
                   "matched": len(pairs), "unmatched": unmatched, "ambiguous": ambiguous,
                   "capped": capped,
                   "seat_requests": dict(seat_requests) if by_seat_mode else {}}


def aggregate(pairs):
    """role -> plan -> count, plus the served-model detail per role."""
    by_role = defaultdict(Counter)
    served = defaultdict(Counter)
    for req_model, served_model, _ts, _rts in pairs:
        role = role_of(req_model)
        by_role[role][plan_of(served_model)] += 1
        served[role][served_model] += 1
    return by_role, served


SEAT_ROLE_ORDER = ("sonnet", "haiku", "opus", "fable")


def seat_key(meta: dict) -> str:
    """The seat a pair is attributed to: `machine:lane`, from the envelope.

    An empty lane prints `-`. An envelope that could not be parsed attributes
    NOTHING — the pair lands under `<no-envelope>` rather than under a guessed
    or empty machine: "I could not read who sent this" and "nobody's machine"
    are two different facts.
    """
    if meta.get("meta_fail"):
        return NO_ENVELOPE
    machine = meta.get("machine") or ""
    lane = meta.get("lane") or "-"
    return f"{machine or NO_MACHINE}:{lane}"


def aggregate_by_seat(pairs):
    """seat -> role -> plan -> count, the per-seat totals, and what the
    envelope did and did NOT carry."""
    by_seat = defaultdict(lambda: defaultdict(Counter))
    seat_n = Counter()
    seat_payg = Counter()
    machine_seen = Counter()
    lane_seen = Counter()
    entry_seen = Counter()
    meta_fail = Counter()
    for meta, served_model, _ts, _rts in pairs:
        role = role_of(meta["model"])
        plan = plan_of(served_model)
        if meta.get("meta_fail"):
            meta_fail[meta["meta_fail"]] += 1
        seat = seat_key(meta)
        by_seat[seat][role][plan] += 1
        seat_n[seat] += 1
        if plan == "payg":
            seat_payg[seat] += 1
        machine_seen[meta.get("machine") or "<empty>"] += 1
        lane_seen[meta.get("lane") or "<empty>"] += 1
        entry_seen[meta.get("entrypoint") or "<empty>"] += 1
    return {"by_seat": by_seat, "seat_n": seat_n, "seat_payg": seat_payg,
            "machine": machine_seen, "lane": lane_seen, "entrypoint": entry_seen,
            "meta_fail": meta_fail}


def _seat_order(agg, seat_requests=None):
    """Every seat the window SAW — the union of the resolved pairs and the
    requests (#1400 CR, ai-01 05/12).

    `seat_n` only holds a seat once one of its pairs is RESOLVED, so a seat
    whose requests all went unmatched had n=0 and simply vanished from the
    table — the seat with the worst coverage was the one not printed. It is
    listed with n=0 and its request count; its share is `n/a`, never 0 %
    (nothing was measured about it).
    """
    seats = set(agg["seat_n"]) | set(seat_requests or {})
    return sorted(seats, key=lambda s: (-agg["seat_payg"][s], -agg["seat_n"][s],
                                        -(seat_requests or {}).get(s, 0), s))


def render_by_seat(agg, stats, hours, since=None, until=None):
    out = []
    out.append(f"PAYG by seat — last {hours} h (capture pairs, attributed to machine:lane)")
    if since is not None and until is not None:
        out.append(f"window: {iso(since)} .. {iso(until)}")
    out.append(f"pairs: {stats['matched']} matched / {stats['requests']} requests "
               f"({stats['unmatched']} unmatched, {stats['ambiguous']} ambiguous"
               + (f", {stats['capped']} CAPPED - raise --max-pairs" if stats.get("capped") else "")
               + ")")
    grand = sum(agg["seat_n"].values())
    grand_payg = sum(agg["seat_payg"].values())
    # The blind spots are part of the measurement, printed before the table:
    # a lane column that is empty everywhere is NOT an attribution per
    # workspace, and reading it as one overstates what was measured.
    lane_empty = agg["lane"].get("<empty>", 0)
    if grand and lane_empty == grand:
        out.append(f"lane: EMPTY on {lane_empty}/{grand} pairs — the attribution is per MACHINE, "
                   "not per machine:workspace.")
    elif lane_empty:
        out.append(f"lane: empty on {lane_empty}/{grand} pairs (those are attributed per machine only).")
    else:
        out.append(f"lane: present on {grand}/{grand} pairs.")
    if agg["meta_fail"]:
        detail = " · ".join(f"{k}={v}" for k, v in agg["meta_fail"].most_common())
        out.append(f"envelope unreadable: {sum(agg['meta_fail'].values())} pair(s) ({detail}) — under '{NO_ENVELOPE}'.")
    else:
        out.append("envelope unreadable: none.")
    out.append(f"entrypoint: " + " · ".join(f"{k}={v}" for k, v in agg["entrypoint"].most_common()))
    out.append("")
    out.append(f"grand total: {grand} pairs, {grand_payg} PAYG")
    # The per-seat COVERAGE: the requests that seat sent in the window, and
    # how many of them the pairing could resolve. A seat's PAYG share is only
    # as true as its coverage — the share is computed on the resolved pairs
    # alone, so a low-coverage seat has a share with a wide, unstated margin.
    seat_requests = stats.get("seat_requests") or {}
    if seat_requests:
        total_req = sum(seat_requests.values())
        cov = (100.0 * grand / total_req) if total_req else 0.0
        out.append(f"coverage: {grand} of {total_req} requests resolved ({cov:.1f} %) — "
                   "the PAYG share below is computed on the resolved pairs only")
    out.append(f"{'seat (machine:lane)':24} {'reqs':>6} {'n':>6} {'payg':>6} {'payg%':>6} "
               f"{'cover':>6} {'%ofPAYG':>7}  "
               + " ".join(f"{r:>11}" for r in SEAT_ROLE_ORDER) + "   (role cell = n/payg)")
    for seat in _seat_order(agg, seat_requests):
        n = agg["seat_n"][seat]
        payg = agg["seat_payg"][seat]
        reqs = seat_requests.get(seat, n)
        cells = []
        roles_here = agg["by_seat"].get(seat) or {}
        for role in SEAT_ROLE_ORDER:
            c = roles_here.get(role)
            cells.append(f"{sum(c.values()):>4}/{c.get('payg', 0):<6}" if c else f"{'-':>11}")
        # A seat with NO resolved pair has no share: 0 % would read as "all
        # forfait" where nothing was measured.
        share = f"{100.0 * payg / n:5.1f}%" if n else "  n/a"
        out.append(f"{seat:24} {reqs:6d} {n:6d} {payg:6d} {share} "
                   f"{(100.0 * n / reqs if reqs else 0):5.1f}% "
                   f"{(100.0 * payg / grand_payg if grand_payg else 0):6.1f}%  " + " ".join(cells))
    out.append("")
    out.append("per seat x role x plan:")
    for seat in _seat_order(agg, seat_requests):
        out.append(f"  [{seat}] n={agg['seat_n'][seat]} payg={agg['seat_payg'][seat]}")
        for role, plans in sorted((agg["by_seat"].get(seat) or {}).items(), key=lambda kv: -sum(kv[1].values())):
            rn = sum(plans.values())
            rp = plans.get("payg", 0)
            detail = " · ".join(f"{k}={v}" for k, v in plans.most_common())
            # The seat row's own rule, one level down: no pair, no share. The
            # renderer is TOTAL — a zero-count role must not divide by zero
            # (05/12 mutation run: three mutants died here by the crash,
            # naming nothing).
            share = f"{100.0 * rp / rn:5.1f}%" if rn else "  n/a"
            out.append(f"      {role:22} n={rn:5d} payg={rp:5d} ({share})  {detail}")
    return "\n".join(out)


def by_seat_json(agg, stats=None):
    seat_requests = (stats or {}).get("seat_requests") or {}
    seats = {}
    for seat in _seat_order(agg, seat_requests):
        n = agg["seat_n"][seat]
        reqs = seat_requests.get(seat, n)
        seats[seat] = {
            "n": n,
            "payg": agg["seat_payg"][seat],
            # null when no pair was resolved: a 0 here would read as "all
            # forfait" for a seat nothing was measured about.
            "payg_pct": (round(100.0 * agg["seat_payg"][seat] / n, 1) if n else None),
            "requests": reqs,
            "coverage": (round(100.0 * n / reqs, 1) if reqs else None),
            "roles": {role: dict(plans) for role, plans in (agg["by_seat"].get(seat) or {}).items()},
        }
    return {"seats": seats,
            "coverage": {"requests": sum(seat_requests.values()) if seat_requests else None,
                         "matched": sum(agg["seat_n"].values())},
            "envelope": {"machine": dict(agg["machine"]), "lane": dict(agg["lane"]),
                         "entrypoint": dict(agg["entrypoint"]), "meta_fail": dict(agg["meta_fail"])}}


def iso(ts: float) -> str:
    return datetime.fromtimestamp(ts, tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def resolve_as_of(s: str) -> float:
    """The window's END, from an ISO-8601 instant. Raises ValueError on garbage.

    A naive instant is REFUSED: the capture timestamps are UTC, and reading a
    local-time `--as-of` as UTC silently shifts the window by the box's offset
    (the "Get-Date -Format u" trap, transplanted).
    """
    t = s.strip().replace("Z", "+00:00")
    dt = datetime.fromisoformat(t)
    if dt.tzinfo is None:
        raise ValueError(f"--as-of {s!r} has no timezone; the window is UTC")
    return dt.timestamp()


def render(by_role, served, stats, hours, since=None, until=None):
    out = []
    out.append(f"PAYG by role — last {hours} h (capture pairs)")
    if since is not None and until is not None:
        out.append(f"window: {iso(since)} .. {iso(until)}")
    out.append(f"pairs: {stats['matched']} matched / {stats['requests']} requests "
               f"({stats['unmatched']} unmatched, {stats['ambiguous']} ambiguous"
               + (f", {stats['capped']} CAPPED - raise --max-pairs" if stats.get("capped") else "")
               + ")")
    out.append("")
    out.append(f"{'role':8} {'n':>6} {'payg':>6} {'payg%':>6}  plans")
    for role in sorted(by_role, key=lambda r: -sum(by_role[r].values())):
        plans = by_role[role]
        n = sum(plans.values())
        payg = plans.get("payg", 0)
        share = f"{100.0 * payg / n:5.1f}%" if n else "    -"
        detail = " · ".join(f"{k}={v}" for k, v in plans.most_common())
        out.append(f"{role:8} {n:6d} {payg:6d} {share:>6}  {detail}")
    out.append("")
    out.append("served model per role:")
    for role in sorted(served, key=lambda r: -sum(served[r].values())):
        detail = " · ".join(f"{k}={v}" for k, v in served[role].most_common(6))
        out.append(f"  {role:8} {detail}")
    return "\n".join(out)


def selftest():
    """The verdict around `_selftest_pins`: a red is NAMED, never a traceback.

    A selftest that dies on an exception exits 1 and names nothing: in the
    05/12 mutation run on #1400 seven mutants were caught by the crash alone,
    which cannot tell the headline fix from a typo. The checks that already
    failed are printed, then the raise with its line — and that line says the
    checks after it did NOT run (the full traceback goes to stderr).
    """
    fails = []
    raised = None
    try:
        _selftest_pins(fails)
    except Exception as e:  # noqa: BLE001 — the red is REPORTED, never hidden
        traceback.print_exc()
        raised = e
    counts = _checks_per_corpus()
    total = sum(counts) if counts else None
    if fails or raised is not None:
        red = len(fails) + (1 if raised is not None else 0)
        print(f"SELFTEST FAIL — {red} red of {total or '?'} checks")
        for f in fails:
            print("  -", f)
        if raised is not None:
            frame = raised.__traceback__
            while frame.tb_next is not None:
                frame = frame.tb_next
            where = f"{os.path.basename(frame.tb_frame.f_code.co_filename)}:{frame.tb_lineno}"
            print(f"  - selftest raised {type(raised).__name__}: {raised} at {where} — "
                  "the checks after that line did NOT run (traceback on stderr)")
        return 2
    print(f"SELFTEST OK — {total} checks in {len(counts)} synthetic corpora "
          f"({' · '.join(str(c) for c in counts)}): by-role, by-seat, "
          "padded/shape, pairing guards")
    return 0


def _checks_per_corpus():
    """`fails.append` calls per synthetic corpus, counted on THIS file's own AST.

    The OK line used to carry hand-counted groups and drifted at every edit
    (#1400 merge review: "9 pairing-shape pins" over ten labels). A number
    read from the source cannot drift. `None` when the source cannot be read.
    """
    try:
        with open(os.path.abspath(__file__), encoding="utf-8") as f:
            tree = ast.parse(f.read())
    except (OSError, SyntaxError, ValueError):
        return None
    fn = next((n for n in tree.body if isinstance(n, ast.FunctionDef)
               and n.name == "_selftest_pins"), None)
    if fn is None:
        return None

    def is_corpus(node):
        first = node.items[0].context_expr if isinstance(node, ast.With) and node.items else None
        return (isinstance(first, ast.Call)
                and getattr(first.func, "attr", "") == "TemporaryDirectory")

    def is_check(node):
        return (isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute)
                and node.func.attr == "append" and isinstance(node.func.value, ast.Name)
                and node.func.value.id == "fails")

    def count(node):
        # A corpus nested in another counts its OWN checks only (the corpora
        # are written one inside the first one's `with` for brevity).
        total, stack = 0, list(node.body)
        while stack:
            n = stack.pop()
            if isinstance(n, ast.With) and is_corpus(n):
                continue
            total += is_check(n)
            stack.extend(ast.iter_child_nodes(n))
        return total

    return [count(n) for n in sorted((n for n in ast.walk(fn)
                                      if isinstance(n, ast.With) and is_corpus(n)),
                                     key=lambda n: n.lineno)]


def _selftest_pins(fails):
    """Synthetic corpus: one clean pair, one cross-day impostor (#48), one unmatched."""
    with tempfile.TemporaryDirectory() as d:
        def write(name, body=b""):
            with open(os.path.join(d, name), "wb") as f:
                f.write(body)

        ts_req = "2026-10-28T00-49-38-569Z"
        write(f"req-1-10100-{ts_req}-direct.json",
              b'{"model":"claude-sonnet-5-5","max_tokens":128000}')
        write("resp-1-r10100-2026-10-28T00-49-47-162Z-openai-glm-5.3.sse", b"data: {}\n\n")
        # trap #48: same N, different day — must NOT be paired
        write("resp-1-r10100-2026-10-27T07-15-21-921Z-openai-deepseek-flash.sse", b"data: {}\n\n")
        # a haiku served by PAYG, clean pair
        write("req-1-10101-2026-10-28T00-50-00-000Z-direct.json",
              b'{"model":"claude-haiku-5-5","max_tokens":64000}')
        write("resp-1-r10101-2026-10-28T00-50-02-000Z-openai-deepseek-flash.sse", b"data: {}\n\n")
        # unmatched request: no response at all
        write("req-1-10102-2026-10-28T00-51-00-000Z-direct.json",
              b'{"model":"claude-opus-5-5","max_tokens":64000}')
        # #1532: a clean pair served by deepseek-v4-pro — its absence from PLAN
        # read it as `unknown`, so a metered turn left the PAYG share under-counted.
        write("req-1-10103-2026-10-28T00-52-00-000Z-direct.json",
              b'{"model":"claude-opus-5-5","max_tokens":64000}')
        write("resp-1-r10103-2026-10-28T00-52-02-000Z-openai-deepseek-v4-pro.sse", b"data: {}\n\n")

        since = parse_ts("2026-10-28T00-00-00-000Z")
        until = parse_ts("2026-10-29T00-00-00-000Z")
        pairs, stats = scan(d, since, until)
        by_role, _served = aggregate(pairs)

        if stats["matched"] != 3:
            fails.append(f"expected 3 matched pairs, got {stats['matched']}")
        if stats["unmatched"] != 1:
            fails.append(f"expected 1 unmatched, got {stats['unmatched']}")
        if stats["ambiguous"] != 0:
            fails.append(f"expected 0 ambiguous, got {stats['ambiguous']}")
        if by_role["sonnet"].get("prepaid") != 1:
            fails.append("sonnet must be 1 prepaid (glm-5.3)")
        if by_role["haiku"].get("payg") != 1:
            fails.append("haiku must be 1 payg (deepseek-flash)")
        # #1532: the fixture whose served model was missing from PLAN must land
        # in payg, never in unknown (unknown is the bucket that stays visible).
        if by_role["opus"].get("payg") != 1:
            fails.append("deepseek-v4-pro pair not counted as payg")
        if by_role["opus"].get("unknown"):
            fails.append("deepseek-v4-pro served name read unknown (a PAYG turn hidden)")
        # the cross-day resp must not leak into sonnet as payg
        if by_role["sonnet"].get("payg"):
            fails.append("trap #48: the 27/10 impostor was paired")
        # the plan table must not read the prepaid alias as PAYG
        if plan_of("deepseek-v4.1-flash-1017") != "prepaid":
            fails.append("qwen prepaid alias classified as PAYG")
        if plan_of("deepseek-v4-flash") != "payg":
            fails.append("condensation model not classified as PAYG")
        if plan_of("deepseek-v4-pro") != "payg":
            fails.append("deepseek-v4-pro not classified as PAYG (#1532)")
        # #1532, table-wide: the next new DeepSeek id must be caught the day it
        # appears. Every deepseek-* served name is metered money except the Qwen
        # prepaid alias — an unlisted one reads `unknown`, which is visible but
        # still under-counts the PAYG share.
        for mid in sorted(PLAN):
            if mid.startswith("deepseek-") and mid != "deepseek-v4.1-flash-1017" \
                    and PLAN[mid] != "payg":
                fails.append(f"{mid} is {PLAN[mid]}, not payg — add the deepseek id to PLAN as payg")
        # #1542: the family fallback is what catches the NEXT unlisted DeepSeek
        # id — the table sweep above only guards the ids already written down.
        # Pinned both ways: an invented id reads payg, and the Qwen prepaid alias
        # still reads prepaid. The second pin is what a fallback placed BEFORE the
        # PLAN lookup turns red, so the ordering is pinned, not assumed.
        if plan_of("deepseek-v9-test") != "payg":
            fails.append("an unlisted deepseek-* served name read unknown (#1542)")
        if plan_of("deepseek-v4.1-flash-1017") != "prepaid":
            fails.append("the deepseek-* fallback outranked PLAN and swallowed the "
                         "qwen prepaid alias (#1542)")
        # z-ai_glm-* = the OpenRouter catalogue spelling, measured 14/11:
        # per-token money. Misreading it prepaid would hide a metered leak —
        # the exact blindness the unknown bucket exists to prevent.
        if plan_of("z-ai_glm-4.5-air") != "payg":
            fails.append("z-ai_glm-* served name read prepaid (an OpenRouter PAYG left invisible)")

        # --as-of: the window END must move, and the two timestamp spellings
        # (capture filenames vs ISO-8601 on the command line) must agree.
        if resolve_as_of("2026-10-29T00:00:00Z") != parse_ts("2026-10-29T00-00-00-000Z"):
            fails.append("--as-of disagrees with the capture timestamp parser")
        try:
            resolve_as_of("2026-10-29T00:00:00")
            fails.append("a timezone-less --as-of was accepted (local time read as UTC)")
        except ValueError:
            pass
        as_of = resolve_as_of("2026-10-27T12:00:00Z")
        past_pairs, _s = scan(d, as_of - 86400, as_of)
        if past_pairs:
            fails.append(f"--as-of moved nothing: {len(past_pairs)} pair(s) before the corpus")
        # The refusal must reach the EXIT CONTRACT through main(): every pin
        # above calls the helpers directly, so a main() that ignored args.as_of
        # would leave them all green. argparse refuses on stderr; capture it so
        # the selftest output stays readable.
        err = io.StringIO()
        try:
            with contextlib.redirect_stderr(err):
                main(["--captures", d, "--as-of", "2026-10-29T00:00:00"])
            fails.append("main() accepted a timezone-less --as-of (no SystemExit)")
        except SystemExit as e:
            if e.code != 2:
                fails.append(f"refused --as-of exited {e.code}, the contract says 2")
            if "has no timezone" not in err.getvalue():
                fails.append("refused --as-of said nothing on stderr")

        # --by-seat: a SECOND synthetic corpus, enveloped the way the real
        # capture files are. Separate from the first so the pins above keep
        # their exact counts.
        with tempfile.TemporaryDirectory() as d2:
            def env(machine, lane, body):
                return json.dumps({"ts": "2026-12-03T08:29:00.000Z", "machine": machine,
                                   "lane": lane, "entrypoint": "claude-vscode",
                                   "device_id8": "a1b2c3d4", "body": body}).encode()

            def write2(name, body=b""):
                with open(os.path.join(d2, name), "wb") as f:
                    f.write(body)

            t_req = "2026-12-03T08-29-00-000Z"
            t_resp = "2026-12-03T08-29-02-000Z"
            # po-2025, no lane: a sonnet served prepaid, a haiku served PAYG.
            write2(f"req-1-20100-{t_req}-direct.json",
                   env("myia-po-2025", "", {"model": "claude-sonnet-5-5", "max_tokens": 1000}))
            write2(f"resp-1-r20100-{t_resp}-openai-glm-5.3.sse", b"data: {}\n\n")
            write2(f"req-1-20101-{t_req}-direct.json", env("myia-po-2025", "", {"model": "claude-haiku-5-5"}))
            write2(f"resp-1-r20101-{t_resp}-openai-deepseek-flash.sse", b"data: {}\n\n")
            # po-2028 WITH a lane: a sonnet served PAYG.
            write2(f"req-1-20102-{t_req}-direct.json", env("myia-po-2028", "nb-coder", {"model": "claude-sonnet-5-5"}))
            write2(f"resp-1-r20102-{t_resp}-openai-deepseek-flash.sse", b"data: {}\n\n")
            # no envelope at all (a bare body): attributed to nothing, counted.
            write2(f"req-1-20103-{t_req}-direct.json", b'{"model":"claude-sonnet-5-5","max_tokens":128000}')
            write2(f"resp-1-r20103-{t_resp}-openai-deepseek-flash.sse", b"data: {}\n\n")
            # trap: a "lane" inside the BODY must not win over the envelope's
            # (absent) one — the envelope is parsed, the body is not.
            write2(f"req-1-20104-{t_req}-direct.json",
                   env("myia-po-2023", "", {"model": "claude-sonnet-5-5",
                                            "messages": [{"role": "user", "content": '{"lane":"evil"}'}]}))
            write2(f"resp-1-r20104-{t_resp}-openai-glm-5.3.sse", b"data: {}\n\n")
            # #1400 CR (ai-01, 05/12): a seat whose request was never
            # answered — the response never landed. It has NO resolved pair,
            # and the table used to drop exactly that seat: n was counted
            # from the resolved pairs only.
            write2(f"req-1-20105-{t_req}-direct.json",
                   env("myia-po-2024", "coursia", {"model": "claude-sonnet-5-5", "max_tokens": 1000}))

            s2 = parse_ts("2026-12-03T00-00-00-000Z")
            u2 = parse_ts("2026-12-04T00-00-00-000Z")
            pairs_meta, stats2 = scan(d2, s2, u2, reader=read_request_meta)
            agg2 = aggregate_by_seat(pairs_meta)
            if stats2["matched"] != 5:
                fails.append(f"by-seat: expected 5 matched pairs, got {stats2['matched']}")
            if agg2["seat_n"]["myia-po-2025:-"] != 2:
                fails.append("by-seat: po-2025 must hold 2 pairs (an empty lane prints '-')")
            if agg2["seat_payg"]["myia-po-2025:-"] != 1:
                fails.append("by-seat: po-2025 must hold exactly 1 PAYG pair (the haiku)")
            if agg2["seat_n"].get("myia-po-2028:nb-coder") != 1:
                fails.append("by-seat: a lane present in the envelope must be kept in the seat key")
            if agg2["seat_n"].get(NO_ENVELOPE) != 1:
                fails.append("by-seat: a pair without an envelope must land under <no-envelope>")
            if agg2["meta_fail"].get("no-body-key-in-head") != 1:
                fails.append("by-seat: the envelope-less pair must be COUNTED as unreadable")
            if agg2["by_seat"]["myia-po-2023:-"]["sonnet"].get("prepaid") != 1:
                fails.append("by-seat trap: a lane inside the body won over the envelope")
            if sum(agg2["seat_payg"].values()) != 3:
                fails.append("by-seat: the grand PAYG total must be 3 (the seat shares are computed on it)")
            # --max-pairs under --by-seat bounds the PAIRS, not the opens:
            # coverage is resolved pairs over REQUESTS, so every request is
            # opened whatever becomes of it. 5 pairable requests here: 2 kept,
            # 3 CAPPED, and all 6 requests still counted for their seats.
            capped_pairs, capped_stats = scan(d2, s2, u2, max_pairs=2, reader=read_request_meta)
            capped_got = (len(capped_pairs), capped_stats["capped"], capped_stats["unmatched"],
                          sum(capped_stats["seat_requests"].values()))
            if capped_got != (2, 3, 1, 6):
                fails.append(f"--max-pairs under --by-seat: expected 2 pairs kept, 3 capped, "
                             f"1 unmatched and 6 requests counted for coverage, got {capped_got}")

            # The by-role totals of a --by-seat run ARE the stock ones: same
            # scan, same aggregate, only the reader differs.
            stock_pairs, _ = scan(d2, s2, u2)
            by_role_meta, _ = aggregate([(m["model"], s, t, r) for m, s, t, r in pairs_meta])
            by_role_stock, _ = aggregate(stock_pairs)
            if ({r: dict(c) for r, c in by_role_meta.items()}
                    != {r: dict(c) for r, c in by_role_stock.items()}):
                fails.append("--by-seat changed the by-role totals")

            # The renderer STATES the blind spot: a lane empty everywhere is
            # not an attribution per workspace.
            lanes_all_empty = aggregate_by_seat(
                [p for p in pairs_meta if not p[0]["lane"] and not p[0]["meta_fail"]])
            if "the attribution is per MACHINE" not in render_by_seat(lanes_all_empty, stats2, 24):
                fails.append("by-seat render: an all-empty lane column was not declared per MACHINE")
            if "attributed per machine only" not in render_by_seat(agg2, stats2, 24):
                fails.append("by-seat render: a partly-empty lane column was not declared")
            # The renderer is TOTAL: a role row with no pair prints no share
            # instead of dividing by zero. `aggregate_by_seat` never builds an
            # empty counter — the shape is what a mutant leaves behind when an
            # earlier pin reads a missing role — so it is built by hand.
            hollow = {"by_seat": {"x:-": {"sonnet": Counter()}}, "seat_n": Counter({"x:-": 0}),
                      "seat_payg": Counter(), "machine": Counter(), "lane": Counter(),
                      "entrypoint": Counter(), "meta_fail": Counter()}
            try:
                hollow_txt = render_by_seat(
                    hollow, {"matched": 0, "requests": 0, "unmatched": 0, "ambiguous": 0}, 24)
            except ZeroDivisionError:
                # The pin NAMES the guard; the blanket wrapper would say only
                # "raised … at render_by_seat".
                hollow_txt = ""
            hollow_row = [ln for ln in hollow_txt.splitlines() if ln.startswith("      sonnet")]
            if len(hollow_row) != 1 or "n/a" not in hollow_row[0]:
                fails.append(f"by-seat render: a role with no pair must print no share (n/a), "
                             f"got {hollow_row}")
            doc = by_seat_json(agg2, stats2)
            # `.get`, never a bare subscript: under a seat-key mutant the key
            # is what moved, and a KeyError names nothing.
            seat28 = doc["seats"].get("myia-po-2028:nb-coder")
            if not seat28 or seat28["payg"] != 1:
                fails.append(f"by-seat json: the po-2028 PAYG pair is missing (got {seat28})")
            if doc["envelope"]["meta_fail"].get("no-body-key-in-head") != 1:
                fails.append("by-seat json: the unreadable envelope is not reported")
            # #1400 CR: the seat with NO resolved pair is LISTED — n=0, its
            # request count, and no share (0 % would read as "all forfait"
            # where nothing was measured).
            zero = "myia-po-2024:coursia"
            if zero in agg2["seat_n"]:
                fails.append("by-seat zero-resolved: an unanswered request must not be counted as a pair")
            if stats2["seat_requests"].get(zero) != 1:
                fails.append("by-seat zero-resolved: the unanswered request must be counted in its seat's requests")
            row_zero = [ln for ln in render_by_seat(agg2, stats2, 24).splitlines() if ln.startswith(zero)]
            if len(row_zero) != 1:
                fails.append(f"by-seat zero-resolved: the seat with no resolved pair is not in the table ({len(row_zero)} row)")
            elif "n/a" not in row_zero[0]:
                fails.append("by-seat zero-resolved: a seat with n=0 must print no share (n/a), never 0 %")
            if zero not in doc["seats"]:
                fails.append("by-seat json: the seat with no resolved pair is missing")
            else:
                z = doc["seats"][zero]
                if z["n"] != 0 or z["requests"] != 1 or z["payg_pct"] is not None or z["coverage"] != 0.0:
                    fails.append("by-seat json: the zero-resolved seat must carry n=0, requests=1, "
                                 f"payg_pct=null, coverage=0.0 (got {z})")

            # Through main(): the flag must reach the output and the exit
            # contract (the pins above call the helpers directly).
            out = io.StringIO()
            try:
                with contextlib.redirect_stdout(out):
                    rc = main(["--captures", d2, "--as-of", "2026-12-04T00:00:00Z", "--hours", "24",
                               "--by-seat"])
            except Exception as e:  # noqa: BLE001 — a main() that raises is a NAMED red
                rc = f"raised {type(e).__name__}: {e}"
            if rc != 0 or "PAYG by seat" not in out.getvalue() or "PAYG by role" not in out.getvalue():
                fails.append(f"main(--by-seat) rc={rc}: the two tables were not both printed")
            if zero not in out.getvalue():
                fails.append("main(--by-seat): the seat with no resolved pair is not in the printed table")

        # A THIRD synthetic corpus for the two shapes the pairing used to
        # refuse. Both were measured on the real corpus 03/12: the capture
        # counter is zero-padded on BOTH halves, so a request `req-1-0001-`
        # answers `resp-1-r0001-` — and the instrument normalized only the
        # response side, so the two never met and the blind spot had the shape
        # of a process lifetime (measured: 41 % of the requests, 1 597 of
        # 2 712 on the hub window, the matched ones being the runs that had
        # reached 1 000 requests — the writers pad to FOUR, so the old join
        # matched from N >= 1000). The `native` (Anthropic subscription) and
        # `responses` (OpenAI Responses) shapes were not in the alternation at
        # all: 214 response files invisible in one window.
        with tempfile.TemporaryDirectory() as d3:
            def write3(name, body=b""):
                with open(os.path.join(d3, name), "wb") as f:
                    f.write(body)

            t3 = "2026-12-03T08-29-00-000Z"
            r3 = "2026-12-03T08-29-02-000Z"
            # N=0001: padded on both halves. PAYG (deepseek).
            write3(f"req-1-0001-{t3}-direct.json",
                   env("myia-po-2025", "", {"model": "claude-sonnet-5-5"}))
            write3(f"resp-1-r0001-{r3}-openai-deepseek-flash.sse", b"data: {}\n\n")
            # N=0002: the native Anthropic lane — must be seen, and must NOT be
            # read as PAYG (it is the subscription).
            write3(f"req-1-0002-{t3}-direct.json",
                   env("myia-po-2025", "", {"model": "claude-opus-5-5"}))
            write3(f"resp-1-r0002-{r3}-native-claude-opus-5-5.sse", b"data: {}\n\n")
            # N=0003: the OpenAI Responses lane.
            write3(f"req-1-0003-{t3}-direct.json",
                   env("myia-po-2026", "", {"model": "cx@gpt-6-luna"}))
            write3(f"resp-1-r0003-{r3}-responses-gpt-6-luna.sse", b"data: {}\n\n")
            # N=0004: no response at all — the seat's coverage denominator
            # must count it, or the coverage reads as 100 %.
            write3(f"req-1-0004-{t3}-direct.json",
                   env("myia-po-2025", "", {"model": "claude-haiku-5-5"}))

            s3 = parse_ts("2026-12-03T00-00-00-000Z")
            u3 = parse_ts("2026-12-04T00-00-00-000Z")
            pairs3, stats3 = scan(d3, s3, u3, reader=read_request_meta)
            agg3 = aggregate_by_seat(pairs3)
            if stats3["matched"] != 3:
                fails.append(f"padded/shape pairs: expected 3 matched, got {stats3['matched']} "
                             "(a zero-padded N must pair, and native/responses must be accepted)")
            if stats3["unmatched"] != 1:
                fails.append(f"padded/shape pairs: expected 1 unmatched, got {stats3['unmatched']}")
            if agg3["seat_payg"].get("myia-po-2025:-") != 1:
                fails.append("padded/shape pairs: the deepseek pair must be the ONLY PAYG one")
            if agg3["by_seat"]["myia-po-2025:-"]["opus"].get("native") != 1:
                fails.append("padded/shape pairs: the native lane must be read as 'native', not PAYG")
            if stats3["seat_requests"].get("myia-po-2025:-") != 3:
                fails.append(f"padded/shape pairs: the seat's request count must include the "
                             f"unmatched one, got {stats3['seat_requests'].get('myia-po-2025:-')}")
            if stats3["seat_requests"].get("myia-po-2026:-") != 1:
                fails.append("padded/shape pairs: the po-2026 seat must be counted")
            txt3 = render_by_seat(agg3, stats3, 24)
            if "coverage:" not in txt3:
                fails.append("by-seat render: the coverage line is missing")
            if "66.7%" not in txt3:
                fails.append("by-seat render: the per-seat coverage (2 of 3 for po-2025) is wrong")
            # The GLOBAL coverage VALUE (the sweep of 04/12: hardcoding it to
            # 100.0 left every pin green — the per-seat column was pinned, the
            # total was not). Here: 3 matched of 4 requests = 75.0 %.
            if "coverage: 3 of 4 requests resolved (75.0 %)" not in txt3:
                fails.append("by-seat render: the GLOBAL coverage value is wrong "
                             "(3 of 4 requests resolved = 75.0 %)")
            # The seat's PAYG share is computed on the RESOLVED PAIRS, never on
            # its requests: a seat at 33 % coverage and a seat at 90 % print
            # the same share, and only one of them is a fact about that seat.
            # po-2025 here: 1 PAYG of 2 pairs = 50.0 % (on its 3 requests it
            # would read 33.3 %). The column is the 5th field of the row.
            row3 = [ln for ln in txt3.splitlines() if ln.startswith("myia-po-2025:-")]
            if not row3:
                fails.append("by-seat render: the po-2025 row is missing")
            else:
                f3 = row3[0].split()
                if len(f3) < 6 or f3[4] != "50.0%":
                    fails.append(f"by-seat render: the seat PAYG share must be computed on the "
                                 f"PAIRS (1 of 2 = 50.0 %), got {f3[4:6]}")
            doc3 = by_seat_json(agg3, stats3)
            seat25 = doc3["seats"].get("myia-po-2025:-")
            if not seat25 or seat25["coverage"] != 66.7:
                fails.append(f"by-seat json: the per-seat coverage is wrong (got {seat25})")

        # A FOURTH synthetic corpus: the two pairing GUARDS, each pinned from
        # the side ai-01's CR named (04/12). These two lines decide whether a
        # pair exists AT ALL, and no corpus exercised either: a request with
        # two candidate responses in the window, and a response past the
        # window's end. The two mutants — `if ok:` (ambiguous pairs accepted
        # silently) and `ts <= c[0]` (the 300 s bound dropped) — left all 34
        # pins green.
        # The corpus carries a third shape: an envelope that parses and
        # carries NO machine. The `<no-machine>` sentinel had never been
        # reached by any corpus.
        with tempfile.TemporaryDirectory() as d4:
            def write4(name, body=b""):
                with open(os.path.join(d4, name), "wb") as f:
                    f.write(body)

            t4 = "2026-12-03T09-00-00-000Z"
            # no machine in the envelope, but a lane: "<no-machine>:nb-coder"
            write4(f"req-2-0001-{t4}-direct.json",
                   json.dumps({"ts": "2026-12-03T09:00:00.000Z", "lane": "nb-coder",
                               "entrypoint": "claude-vscode", "device_id8": "a1b2c3d4",
                               "body": {"model": "claude-sonnet-5-5"}}).encode())
            write4("resp-2-r0001-2026-12-03T09-00-02-000Z-native-claude-sonnet-5-5.sse",
                   b"data: {}\n\n")
            # TWO responses for the same request, both inside the window
            write4(f"req-2-0002-{t4}-direct.json",
                   env("myia-po-2029", "", {"model": "claude-sonnet-5-5"}))
            write4("resp-2-r0002-2026-12-03T09-00-01-000Z-openai-glm-5.3.sse", b"data: {}\n\n")
            write4("resp-2-r0002-2026-12-03T09-00-02-000Z-openai-deepseek-flash.sse", b"data: {}\n\n")
            # a response 301 s later: outside the window, so UNMATCHED
            write4(f"req-2-0003-{t4}-direct.json",
                   env("myia-po-2029", "", {"model": "claude-haiku-5-5"}))
            write4("resp-2-r0003-2026-12-03T09-05-01-000Z-openai-deepseek-flash.sse",
                   b"data: {}\n\n")
            # #1400 follow-up 6: a restart between a request and its response
            # replays the counter, so the SAME (pid, N) is requested twice.
            # The first process died before its response landed; the second
            # request's response (120 s after the first request, 20 s after
            # its own) falls inside BOTH windows. It is credited ONCE — to
            # the latest request, its real owner — and the dead one is
            # UNMATCHED. The two requests come from different seats, so a
            # wrong owner is a named red too.
            write4("req-2-0004-2026-12-03T09-10-00-000Z-direct.json",
                   env("myia-po-2029", "", {"model": "claude-haiku-5-5"}))
            write4("req-2-0004-2026-12-03T09-11-40-000Z-direct.json",
                   env("myia-po-2030", "", {"model": "claude-sonnet-5-5"}))
            write4("resp-2-r0004-2026-12-03T09-12-00-000Z-openai-deepseek-flash.sse",
                   b"data: {}\n\n")
            # The same replay ACROSS the window's upper bound (independent
            # finding on #1469, 05/12): the dead request sits 10 s before the
            # bound, its successor 30 s after it, the response 60 s after it.
            # The successor is outside the window, so it is neither paired nor
            # counted - but it still SHADOWS the dead request: the response is
            # not the dead request's, which stays UNMATCHED.
            write4("req-2-0005-2026-12-03T23-59-50-000Z-direct.json",
                   env("myia-po-2031", "", {"model": "claude-haiku-5-5"}))
            write4("req-2-0005-2026-12-04T00-00-30-000Z-direct.json",
                   env("myia-po-2030", "", {"model": "claude-sonnet-5-5"}))
            write4("resp-2-r0005-2026-12-04T00-01-00-000Z-openai-deepseek-flash.sse",
                   b"data: {}\n\n")

            s4 = parse_ts("2026-12-03T00-00-00-000Z")
            u4 = parse_ts("2026-12-04T00-00-00-000Z")
            pairs4, stats4 = scan(d4, s4, u4, reader=read_request_meta)
            agg4 = aggregate_by_seat(pairs4)
            # Two responses in the window are AMBIGUOUS (never a pair), a
            # response at ts + 301 s is outside it (the request is UNMATCHED),
            # and a response two requests of the same key both see is one pair.
            if stats4["matched"] != 2:
                fails.append(f"pairing guards: expected 2 matched, got {stats4['matched']} "
                             "(two responses in the window are AMBIGUOUS, a response at "
                             "ts+301 s is outside it, and a response two requests of the "
                             "same (pid, N) both see is credited ONCE)")
            if stats4["ambiguous"] != 1:
                fails.append(f"pairing guards: expected 1 ambiguous, got {stats4['ambiguous']} "
                             "(two responses for the same request must never be a pair)")
            if stats4["unmatched"] != 3:
                fails.append(f"pairing guards: expected 3 unmatched, got {stats4['unmatched']} "
                             "(a response at ts+301 s is outside the 300 s window, and the "
                             "two requests whose process died before their response - one "
                             "of them shadowed by a successor past the window's end)")
            # The sentinel: an envelope that parses and names no machine.
            if agg4["seat_n"].get(f"{NO_MACHINE}:nb-coder") != 1:
                fails.append(f"pairing guards: a pair whose envelope carries no machine must "
                             f"land under {NO_MACHINE}:<lane>, got {dict(agg4['seat_n'])}")
            # ...and every request is COUNTED, not dropped.
            if stats4["requests"] != 6:
                fails.append(f"pairing guards: expected 6 requests counted, got {stats4['requests']} "
                             "(a request past the window's end shadows, it is never counted)")
            # The shared response goes to the LATEST request: its own seat
            # holds the pair, the dead request's seat holds none.
            if agg4["seat_n"].get("myia-po-2030:-") != 1:
                fails.append("pairing guards: a response two requests of the same (pid, N) "
                             "both see must be credited to the LATEST one")
            if "myia-po-2029:-" in agg4["seat_n"]:
                fails.append("pairing guards: the request that died with its process took a pair")
            if stats4["seat_requests"].get("myia-po-2029:-") != 3:
                fails.append(f"pairing guards: po-2029 sent 3 requests (ambiguous, past the "
                             f"window, dead) and coverage must count all three, got "
                             f"{stats4['seat_requests'].get('myia-po-2029:-')}")
            # The shadow past the window's end: the dead request takes no pair,
            # and the successor is not a request of this window at all.
            if "myia-po-2031:-" in agg4["seat_n"]:
                fails.append("pairing guards: a request took a response that belongs to its "
                             "successor past the window's end (the margin shadow is missing)")
            if stats4["seat_requests"].get("myia-po-2030:-") != 1:
                fails.append(f"pairing guards: the successor past the window's end must never be "
                             f"counted as a request of the window; po-2030 coverage expected 1, "
                             f"got {stats4['seat_requests'].get('myia-po-2030:-')}")


def main(argv=None):
    ap = argparse.ArgumentParser(description="PAYG share per role, from capture pairs")
    ap.add_argument("--captures", default=r"D:/claudish-captures")
    ap.add_argument("--hours", type=float, default=24.0)
    ap.add_argument("--as-of", default=None,
                    help="ISO-8601 instant the window ends at (e.g. "
                         "2026-11-14T00:00:00Z). Default: now. Needed to measure a "
                         "DAY out of an archive, where 'the last 24 h' would be empty "
                         "and the emptiness would read as 'no PAYG'")
    ap.add_argument("--max-pairs", type=int, default=4000,
                    help="bound on the PAIRS kept; overflow is reported as CAPPED, "
                         "never dropped silently. By role this also bounds the "
                         "request opens (one per pair). Under --by-seat EVERY "
                         "request in the window is opened for the coverage, so "
                         "there the opens are NOT bounded here")
    ap.add_argument("--json", action="store_true")
    ap.add_argument("--by-seat", action="store_true",
                    help="also attribute each pair to its seat (machine:lane, from the "
                         "capture envelope) and print the per-seat table after the "
                         "by-role one. The by-role totals are unchanged — they are "
                         "the cross-check. Raise --max-pairs: a seat table is "
                         "computed on a whole episode, not on a sample")
    ap.add_argument("--print-table", action="store_true")
    ap.add_argument("--selftest", action="store_true")
    args = ap.parse_args(argv)

    if args.selftest:
        return selftest()
    if args.print_table:
        for k in sorted(PLAN):
            print(f"{k:28} {PLAN[k]}")
        return 0

    try:
        now = resolve_as_of(args.as_of) if args.as_of else time.time()
    except ValueError as e:
        # argparse's own refusal: usage and message on stderr, exit 2. The
        # docstring promises 2 for a refused window, and a traceback reads as
        # a broken instrument (the same reasoning as the unreadable dir).
        ap.error(str(e))
    since = now - args.hours * 3600
    pairs, stats = scan(args.captures, since, now, max_pairs=args.max_pairs,
                        reader=read_request_meta if args.by_seat else None)
    if not pairs:
        print(f"no capture pair in the window {iso(since)} .. {iso(now)} — a quiet dir "
              "and an unreadable dir look alike, check --captures and --as-of before "
              "concluding 'no PAYG'")
        return 2
    if args.by_seat:
        # The by-role totals come from the SAME aggregate() as the stock path,
        # fed the model each pair carries: the by-role table of a --by-seat run
        # must equal the stock table for the same window, line for line.
        by_role, served = aggregate([(m["model"], s, t, r) for m, s, t, r in pairs])
        seat_agg = aggregate_by_seat(pairs)
    else:
        by_role, served = aggregate(pairs)
    if args.json:
        doc = {
            "hours": args.hours,
            "window": {"since": iso(since), "until": iso(now)},
            "stats": stats,
            "by_role": {r: dict(c) for r, c in by_role.items()},
            "served": {r: dict(c) for r, c in served.items()},
        }
        if args.by_seat:
            doc["by_seat"] = by_seat_json(seat_agg, stats)
        print(json.dumps(doc, indent=2))
    else:
        print(render(by_role, served, stats, args.hours, since, now))
        if args.by_seat:
            print()
            print(render_by_seat(seat_agg, stats, args.hours, since, now))
    return 0


if __name__ == "__main__":
    sys.exit(main())
