#!/usr/bin/env python3
"""relay-episodes.py — the AUTONOMOUS episode table of ONE relay seat.

WHY THIS EXISTS (measured 2026-11-28, po-2027, container `claudish-sidecar`):
"how often does this seat flip, and for how long?" was answered by hand three
times in one cycle, and each answer could count the same line three ways.

  * The WORD is not the event. On the 08-28/11 life of that container
    `AUTONOMOUS` stands on 1 233 lines; 502 are transitions (x2.45). Every
    per-request fallthrough carries it ("... served LOCALLY [2/2 before
    AUTONOMOUS]").
  * A transition LINE is not an episode. An episode is a maximal AUTONOMOUS run
    between two process-start banners, so a second "DOWN" line while already
    AUTONOMOUS is counted (`duplicate transition lines`) and opens nothing.
  * A process death while AUTONOMOUS ends the episode with no closing line.
    Its duration is a LOWER BOUND and is labelled `life-end`.
  * `RECOVERED->NOMINAL` can be written while the relay never left NOMINAL (a
    heartbeat blip). That is counted as a blip, never as a closure.
  * An episode is bounded by INDEX inside its own life, never by a timestamp
    search: two lives can carry the same instant after a restart.

WHAT IT CANNOT SEE — printed on every run: the CAUSE. A heartbeat timeout is
one shape for two causes (this seat's path, or the hub answering late). Since
#1061 (14/11) the relay's `heartbeat FAILED` and `healthy again` lines carry
the hub's own /health gauges (`hub-last ... eventLoopMax60sMs=`), which is what
separates them. The script prints what it MEASURED of that gauge and never
classifies. The verdict reads on two lines, because an image and an episode
are not the same population (review 7244257683 on #1255: a per-episode count
read as an image verdict named an old image about a new one, "classifiable"
about a `none`, and an image change about one image):
  * BY LIFE -- does the image write the segment? Proven YES by any relay line
    carrying `hub-last` in either form (`hub-last instanceId=` or
    `hub-last=none`). Proven NO only by a line that WOULD carry it -- a
    `heartbeat FAILED` or a `healthy again` line, the two relay.ts appends it
    to -- and does not. A life with no such line proves nothing on ANY image
    (a forward-path flip has neither). "The corpus spans an image change"
    needs one proof of each.
  * BY EPISODE -- a numeric `eventLoopMax60sMs` (the only classifiable form) ·
    the segment with no value (`hub-last=none`: no body read yet;
    `eventLoopMax60sMs=none`: not published) · no segment.

THE CLASS COLUMN names what came back, in the two classes of the #80 reading
rule -- never who is at fault:
  refused-or-delay  no HTTP answer: a timeout, or a socket code
                    (ConnectionRefused, FailedToOpenSocket, ECONNRESET...).
                    Client-side ONLY under #80's precondition (the hub
                    independently reachable at that instant): a seat cannot
                    check that alone.
  invalid-response  an HTTP answer that is not healthy (HTTP 502/503/500, a
                    body read aborted): the path carried the request there and
                    the answer back, so it is hub-end, not this seat's WAN.
For an episode the per-request forward path opened, the class is read on the
DOWN line's own reason (`forward-connect:`, `forward-http-<code>`).

THE LOCAL REQUESTS OF AN EPISODE were UNDER-READ by the fallthrough count
(#1606): `served LOCALLY` is written only for a forward aborted at the flip,
while a request the seat serves through its own pipeline writes a `[Request]`
line (`logRequest`, request-logger.ts -- the relay branch returns before it).
Measured on the myia-ai-01 sidecar on 09/12 (01:57 -> 03:54Z): 4 episodes, 11
fallthrough lines inside them, 69 `[Request]` lines (18/11/14/26) -- 6.3x on
that corpus, 6x to 21x over the three corpora read in #1606.
Both are printed, side by side, and the per-episode count travels in the JSON
and the CSV. On a HUB corpus every request is one, so the count there says
nothing about episodes, and the summary says so.

A SELECTION (--since/--until) keeps the episodes by their START and prints its
own line: the autonomous share is taken on the part of each episode INSIDE the
selection, so a 24 h series never reports a share of a 20 day corpus.

READ-ONLY: reads a log, prints counters and timestamps. Request bodies are
never printed.

Input, auto-detected per line:
  * `docker logs -t <container>`        `2026-11-28T12:00:00.1Z  text`
  * `local-log-reader.py --emit` TSV    `ts<TAB>source<TAB>text`
The TSV is the form that reads a `local`-driver corpus PAST its holes;
`docker logs` stops at the first one.

Usage:
  python scripts/local-log-reader.py --path <driver copy> --emit --out x.tsv
  python scripts/relay-episodes.py --tsv x.tsv
  python scripts/relay-episodes.py --tsv x.tsv --blind 2026-11-27T13:52:14.827Z/2026-11-27T17:07:46.409Z
  python scripts/relay-episodes.py --tsv x.tsv --since 2026-11-27T18:21:24 --table
  python scripts/relay-episodes.py --log seat.log --json

Exit codes: 0 a table was produced · 1 the input could not be read · 2 a bad
argument (the contract of local-log-reader.py, so a caller branching on the
code never reads a refused argument as an unreadable corpus).
"""
from __future__ import annotations

import argparse
import csv
import datetime as dt
import importlib.util
import json
import os
import re
import sys

_HERE = os.path.dirname(os.path.abspath(__file__))
_AUDIT = os.path.join(_HERE, "relay-reqnumber-audit.py")


def _load_sort_key():
    """`_key` from relay-reqnumber-audit.py: ONE normalisation of an ISO stamp
    (fraction right-padded to 9 digits) so `.6Z` sorts before `.63Z`."""
    spec = importlib.util.spec_from_file_location("relay_reqnumber_audit", _AUDIT)
    if spec is None or spec.loader is None:  # pragma: no cover - packaging guard
        raise OSError("relay-reqnumber-audit.py not loadable next to this script")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod._key


# Anchored at the START of the log line: a captured request body (`[msg:N]`)
# that QUOTES a flip line must not count. Zero such line on the corpus above;
# the anchor costs nothing and the class is structural.
_TAG = r"^\s*(?:\[claudish\] )?"
STARTUP_RE = re.compile(_TAG + r"\[Relay\] sidecar mode:")
DOWN_RE = re.compile(
    _TAG + r"\[Relay\] upstream \S+ DOWN after \d+ failure\(s\) \((.*)\)\s*(?:→|->)\s*AUTONOMOUS\s*$"
)
UP_RE = re.compile(_TAG + r"\[Relay\] upstream \S+ healthy again\s*(?:→|->)\s*NOMINAL")
HBF_RE = re.compile(r"\[Relay\] heartbeat FAILED after (\d+)ms — (.+?) \(https?://")
HBR_RE = re.compile(r"\[Relay\] heartbeat RECOVERED after")
HUB_RE = re.compile(
    r"hub-last instanceId=(\S+) eventLoopMax60sMs=(\S+) activeStreams=(\S+) age=([\d.]+)s"
)
# The segment in EITHER form relay.ts writes (hubHealthSegment, l.1193/1197).
HUB_SEG_RE = re.compile(r"hub-last(?:=none\b| instanceId=)")
# A line OF THE RELAY (anchored: a captured request body that quotes a relay
# line is not one). The two sites the segment is appended to: the FAILED line
# (HBF_RE, below) and the healthy-again line (UP_RE). The DOWN line and the
# RECOVERED line never carry it.
RELAY_LINE_RE = re.compile(_TAG + r"\[Relay\] ")
HBF_SITE_RE = re.compile(_TAG + r"\[Relay\] heartbeat FAILED after")
LOCAL_RE = re.compile(r"served LOCALLY")
# #1590: the per-request forward's retry line. Anchored like the other relay
# lines, so a captured request body that QUOTES it is not counted.
FORWARD_RETRY_RE = re.compile(_TAG + r"\[Relay\] forward connect failed")
# #1606: a request the proxy logged as served by its OWN pipeline. Anchored at
# the line start like the relay lines: a captured request body that QUOTES one
# is not counted.
REQUEST_LINE_RE = re.compile(_TAG + r"\[Request\] ")
# A per-request fallthrough is NOT a mode switch (#5201): a burst of them leaves
# `episodes: 0`, and a surveillance that reads only that count concludes
# "nothing happened". This bar names the burst. It is a threshold, not a
# measurement: 37 local replays in 10 min 02 s on the myia-ai-01 sidecar on
# 08/12 (36 inside the densest 600 s; each forward waited past ~300 s for the
# hub's headers and bun's default fetch timeout killed it, re-POSTed by the
# relay -- #1590); the corpus read after the recovery had none. Re-tuned with
# data, and printed with the line it gates. The bar is INCLUSIVE and the
# window EXACTLY 600 s, both pinned in test_relay_episodes.py (T19).
STORM_LINES_PER_10MIN = 10
DOCKER_TS_RE = re.compile(r"^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)\s")
TSV_TS_RE = re.compile(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$")
ISO_PREFIX_RE = re.compile(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?$")

_key = _load_sort_key()


def split_line(line: str) -> tuple[str | None, str]:
    """(timestamp | None, text) for either input form."""
    if "\t" in line:
        parts = line.rstrip("\r\n").split("\t", 2)
        if len(parts) == 3 and TSV_TS_RE.match(parts[0]):
            return parts[0], parts[2]
    found = DOCKER_TS_RE.match(line)
    if found:
        return found.group(1), line[found.end():]
    return None, line.rstrip("\r\n")


def _instant(stamp: str) -> float:
    return dt.datetime.fromisoformat(stamp[:-1]).replace(tzinfo=dt.timezone.utc).timestamp()


def _gauge(text: str) -> tuple[str | None, str | None] | None:
    """(instanceId, eventLoopMax60sMs | 'none') when the line carries the segment."""
    hit = HUB_RE.search(text)
    if not hit:
        return None
    return hit.group(1), hit.group(2)


def _is_numeric(value: str | None) -> bool:
    """A real `eventLoopMax60sMs`. `none` is relay.ts's own word for "never read
    or not published by that image" (l.1194) -- never 0, never a value."""
    return value is not None and value != "none"


def hub_cover(episode: dict) -> str:
    """What the EPISODE carries of the hub gauge, three ways. Only `numeric`
    can anything be classified on."""
    if _is_numeric(episode["fail_loop_ms"]) or _is_numeric(episode["close_loop_ms"]):
        return "numeric"
    if episode["hub_seg"] or episode["fail_loop_ms"] is not None or episode["close_loop_ms"] is not None:
        return "segment-no-value"
    return "no-segment"


def image_capability(stats: list[int] | None) -> str:
    """What a LIFE proves about the image that wrote it, from
    `[lines that would carry the segment, those that do, relay lines that do]`.
    `writes` and `does not write` are proofs; `unknown` (no FAILED and no
    healthy-again line in the life) is the absence of an observation, on any
    image."""
    if not stats:
        return "unknown"
    sites, with_seg, any_seg = stats
    if with_seg or any_seg:
        return "writes"
    return "does not write" if sites else "unknown"


def failure_class(trigger: str, shape: str | None) -> str:
    """What the heartbeat got, in the two classes of the #80 reading rule.
    NOT a cause: `refused-or-delay` is client-side only under #80's
    precondition, which this seat cannot check alone. Every shape below is the
    exact text `shapeOfHeartbeatError` / `heartbeat` write (relay.ts)."""
    if trigger.startswith("forward-http-"):
        return "invalid-response"
    if trigger.startswith("forward-connect"):
        return "refused-or-delay"
    if shape is None:
        return "no failure line before the flip"
    if shape.startswith("self-loop"):
        return "self-loop"
    if shape.startswith("HTTP ") or shape == "body read aborted":
        return "invalid-response"
    return "refused-or-delay"


def build(rows: list[tuple[str | None, str]]) -> dict:
    """Pure: rows -> lives, episodes, counters. Never raises on content."""
    eps: list[dict] = []
    lives = dups = blips = undated = undated_flips = 0
    state = "NOMINAL"
    opened: dict | None = None
    last_ts: str | None = None
    last_i = -1
    hb_ms: int | None = None
    hb_shape: str | None = None
    hb_gauge = None
    hb_seg = False  # the FAILED line that dates the next flip carried the segment (any form)
    first_ts: str | None = None
    # life -> [lines that would carry the hub segment, those that do, other
    # relay lines that do]: what each life PROVES about its image.
    life_hub: dict[int, list[int]] = {}

    def close(ts: str, how: str, j: int, gauge=None, seg: bool = False) -> None:
        nonlocal opened
        assert opened is not None
        opened["end"] = ts
        opened["close"] = how
        opened["dur_s"] = round(max(0.0, _instant(ts) - _instant(opened["start"])), 1)
        opened["i1"] = j
        if gauge:
            opened["close_hub_instance"], opened["close_loop_ms"] = gauge
        opened["hub_seg"] = opened["hub_seg"] or seg
        eps.append(opened)
        opened = None

    for i, (ts, text) in enumerate(rows):
        if STARTUP_RE.match(text):
            if opened is not None and last_ts is not None:
                close(last_ts, "life-end", last_i)
            lives += 1
            state = "NOMINAL"
            hb_ms = hb_shape = None
            hb_gauge = None
            hb_seg = False
        hit = HBF_RE.search(text)
        up = UP_RE.match(text)
        # counted on every row of the life, dated or not: an image is proved
        # by what it writes, which does not need an instant
        seg = bool(RELAY_LINE_RE.match(text)) and HUB_SEG_RE.search(text) is not None
        if seg or hit or up:
            st = life_hub.setdefault(lives - 1, [0, 0, 0])
            if HBF_SITE_RE.match(text) or up:  # a line the segment is appended to
                st[0] += 1
                st[1] += 1 if seg else 0
            else:
                st[2] += 1 if seg else 0
        if ts is None:
            undated += 1
            if DOWN_RE.match(text) or UP_RE.match(text):
                undated_flips += 1
            continue
        if first_ts is None:
            first_ts = ts
        last_ts, last_i = ts, i
        if hit:
            hb_ms, hb_shape = int(hit.group(1)), hit.group(2)
            hb_gauge = _gauge(text)
            hb_seg = seg
        elif HBR_RE.search(text):
            hb_ms = hb_shape = None  # a blip recovered while NOMINAL dates no later flip
            hb_gauge = None
            hb_seg = False
        down = DOWN_RE.match(text)
        if down:
            if state == "AUTONOMOUS":
                dups += 1
                continue
            state = "AUTONOMOUS"
            reason = down.group(1)
            if reason == "heartbeat":
                trigger = "heartbeat"
            elif reason.startswith("forward-http-"):
                trigger = reason
            elif reason.startswith("forward-connect"):
                trigger = "forward-connect"
            else:
                trigger = "other"
            opened = {
                "start": ts, "end": None, "close": None, "dur_s": None,
                "trigger": trigger,
                "class": failure_class(trigger, hb_shape),
                "reason": reason.encode("ascii", "replace").decode("ascii")[:120],
                "first_hb_ms": hb_ms, "first_hb_shape": hb_shape,
                "fail_hub_instance": hb_gauge[0] if hb_gauge else None,
                "fail_loop_ms": hb_gauge[1] if hb_gauge else None,
                "close_hub_instance": None, "close_loop_ms": None,
                "hub_seg": hb_seg or seg,
                "life": lives - 1, "i0": i, "i1": None,
                # #1606: the `[Request]` lines whose index falls inside this
                # episode (in-memory timestamps; dropped before --json)
                "local_requests": 0, "local_req_ts": [],
            }
            hb_ms = hb_shape = None
            hb_gauge = None
            hb_seg = False
        elif up:
            if state == "AUTONOMOUS":
                state = "NOMINAL"
                close(ts, "healthy", i, _gauge(text), seg)
            else:
                blips += 1
    if opened is not None and last_ts is not None:
        close(last_ts, "life-end", last_i)

    spans = [(e["i0"], e["i1"]) for e in eps]
    local_in = local_out = 0
    local_out_ts: list[str] = []
    req_out_ts: list[str] = []
    fwd_ts: list[str] = []
    k = 0  # #1606: the episode a `[Request]` line is being placed in
    for i, (ts, text) in enumerate(rows):
        if ts is not None and FORWARD_RETRY_RE.match(text):
            fwd_ts.append(ts)
        if ts is not None and LOCAL_RE.search(text):
            if any(a <= i <= b for a, b in spans):
                local_in += 1
            else:
                local_out += 1
                local_out_ts.append(ts)
        if ts is not None and REQUEST_LINE_RE.match(text):
            # #1606: by INDEX, like the episode bounds themselves. The spans
            # are ordered and never overlap, so a line lands in exactly ONE
            # episode -- the one whose span holds it; a line in none of them
            # is counted outside, never dropped.
            while k < len(eps) and i > eps[k]["i1"]:
                k += 1
            if k < len(eps) and i >= eps[k]["i0"]:
                eps[k]["local_requests"] += 1
                eps[k]["local_req_ts"].append(ts)
            else:
                req_out_ts.append(ts)
    return {
        "lives": lives,
        "episodes": eps,
        "dup_down_lines": dups,
        "blips": blips,
        "undated_lines": undated,
        "undated_flips": undated_flips,
        "local_inside": local_in,
        "local_outside": local_out,
        "local_requests_inside": sum(e["local_requests"] for e in eps),
        "local_requests_outside": len(req_out_ts),
        # only a selection can leave request lines in an episode it does not
        # keep (that episode started outside it): 0 on the whole corpus
        "local_requests_unkept": 0,
        "fwd_failed": len(fwd_ts),
        "fwd_ts": fwd_ts,
        "local_out_ts": local_out_ts,
        "req_out_ts": req_out_ts,
        "life_hub": life_hub,
        "first_ts": first_ts,
        "last_ts": last_ts,
    }


def _q(vals: list[float], p: float) -> float:
    return vals[min(len(vals) - 1, int(p * len(vals)))] if vals else 0.0


def _bind(stamp: str) -> float:
    return _instant(stamp if stamp.endswith("Z") else stamp + "Z")


def summarise(res: dict, blind: list[tuple[str, str]]) -> str:
    eps = res["episodes"]
    out: list[str] = []
    add = out.append
    span = max(0.0, _instant(res["last_ts"]) - _instant(res["first_ts"])) if res["first_ts"] else 0.0
    durs = sorted(e["dur_s"] for e in eps)
    healthy = sum(1 for e in eps if e["close"] == "healthy")
    # A selection (--since/--until) keeps the episodes by START. Its share is
    # then taken on the part of each episode INSIDE it, never on the whole
    # duration of an episode that runs past the selection's end.
    sel0, sel1 = res.get("sel_start"), res.get("sel_end")

    def _inside(e: dict) -> float:
        if not sel0:
            return e["dur_s"]
        return max(0.0, min(_bind(e["end"]), _bind(sel1)) - max(_bind(e["start"]), _bind(sel0)))

    add("window read: %s .. %s (%.1f h)" % (res["first_ts"], res["last_ts"], span / 3600))
    add("process lives: %d | episodes: %d | duplicate transition lines: %d"
        % (res["lives"], len(eps), res["dup_down_lines"]))
    add("closures: healthy=%d life-end=%d (life-end durations are LOWER BOUNDS) | blips: %d"
        % (healthy, len(eps) - healthy, res["blips"]))
    add("undated lines: %d (flip lines among them: %d -- unusable as a boundary)"
        % (res["undated_lines"], res["undated_flips"]))
    if sel0:
        base = max(0.0, _bind(sel1) - _bind(sel0))
        add("selection: episodes by START in %s .. %s (%.1f h) -- the state machine read the whole corpus;"
            " autonomous time and share_of_day are taken INSIDE the selection, durations are whole"
            % (sel0, sel1, base / 3600))
    else:
        base = span
    inside = sum(_inside(e) for e in eps)
    add("autonomous time: %.2f h = %.2f%% of the window" % (inside / 3600, 100 * inside / base if base else 0.0))
    add("duration s: min %.0f  median %.0f  p90 %.0f  p95 %.0f  max %.0f"
        % (_q(durs, 0), _q(durs, .5), _q(durs, .9), _q(durs, .95), _q(durs, 1 - 1e-9)))
    for lo, hi, label in ((0, 10, "0-10"), (10, 60, "10-60"), (60, 300, "60-300"),
                          (300, 1800, "300-1800"), (1800, 7200, "1800-7200"), (7200, 10 ** 12, ">7200")):
        n = sum(1 for d in durs if lo <= d < hi)
        add("  %9s s : %4d (%s%%)" % (label, n, ("%.0f" % (100 * n / len(durs))) if durs else "0"))
    for title, field in (("trigger", "trigger"), ("first heartbeat failure shape", "first_hb_shape"),
                         ("failure class", "class")):
        counts: dict[str, int] = {}
        for e in eps:
            k = e[field] or "(none before the flip)"
            counts[k] = counts.get(k, 0) + 1
        add("%s: %s" % (title, " | ".join("%s=%d" % (k, v) for k, v in sorted(counts.items(), key=lambda kv: -kv[1]))))
    if not eps:
        add("hub gauge coverage: no episode to date")
    else:
        # An image is not an episode population. The verdict reads on LIVES
        # (what each proves about the image that wrote it) and on EPISODES
        # (what each carries), and never lets one stand for the other.
        cover = {"numeric": 0, "segment-no-value": 0, "no-segment": 0}
        for e in eps:
            cover[hub_cover(e)] += 1
        life_hub = res.get("life_hub", {})
        caps = [image_capability(life_hub.get(life, life_hub.get(str(life))))
                for life in sorted({e["life"] for e in eps})]
        writes = caps.count("writes")
        old = caps.count("does not write")
        unknown = caps.count("unknown")
        if writes and old:
            by_life = "the corpus spans an image change"
        elif old:
            by_life = "every observed life (%d) was written by an image older than #1061 (14/11)" % old
        elif writes:
            by_life = "every observed life (%d) was written by an image that writes it%s" % (writes, (
                "; the %d unobserved prove nothing, on any image" % unknown if unknown else ""))
        else:
            by_life = ("nothing observed -- no heartbeat FAILED and no healthy-again line in the lives of"
                       " these episodes, on any image")
        add("hub segment (hub-last) by life: writes=%d does-not-write=%d unobserved=%d -- %s"
            % (writes, old, unknown, by_life))
        add("hub gauge by episode: %d of %d numeric -- classifiable | %d segment-no-value | %d no-segment%s"
            % (cover["numeric"], len(eps), cover["segment-no-value"], cover["no-segment"],
               "" if cover["numeric"] else " -- this seat cannot class its own flips"))
    # counted over the WHOLE corpus even under a selection: said, never implied
    add("served LOCALLY lines%s: inside episodes=%d outside=%d"
        % (" (whole corpus)" if sel0 else "", res["local_inside"], res["local_outside"]))
    # #1606: what the seat actually served through its own pipeline. The line
    # above counts the forwards aborted at the flip ONLY; a request served
    # locally writes a `[Request]` line. Per episode, in the table's order.
    req_scope = "selection %s .. %s" % (sel0, sel1) if sel0 else "whole corpus"
    add("requests served by the local pipeline ([Request] lines, %s): inside episodes=%d outside=%d -- per episode: %s"
        % (req_scope, res["local_requests_inside"], res["local_requests_outside"],
           "/".join(str(e["local_requests"]) for e in eps) or "(none)"))
    if not eps and (res["local_requests_inside"] or res["local_requests_outside"]):
        add("  no episode kept (%s) to attribute them to -- on a HUB corpus every request is one:"
            " this count says nothing about episodes" % req_scope)
    if res.get("local_requests_unkept"):
        add("  %d more inside an episode the selection does NOT keep (it started outside it): in neither count"
            % res["local_requests_unkept"])
    # #1590: the retry lines and the local replays OUTSIDE any episode, per
    # 10-minute bucket, the densest 10 minutes, and a named verdict above the
    # bar. Bounded by the selection when one is given (the reader of --since
    # wants that window), and said so on every line.
    kept_lo = _bind(sel0) if sel0 else None
    kept_hi = _bind(sel1) if sel0 else None

    def _kept(ts: str) -> bool:
        if kept_lo is None:
            return True
        t = _instant(ts)
        return kept_lo <= t <= kept_hi

    scope = ("selection %s .. %s" % (sel0, sel1)) if sel0 else "whole corpus"
    fwd = [ts for ts in res.get("fwd_ts", []) if _kept(ts)]
    outp = [ts for ts in res.get("local_out_ts", []) if _kept(ts)]
    add("forward connect failed lines (%s): %d" % (scope, len(fwd)))
    if not outp and not fwd:
        add("per-request fallthrough outside episodes (%s): none -- 0 local replay,"
            " 0 forward connect failed" % scope)
    else:
        add("per-request fallthrough outside episodes (%s): local=%d forward-connect-failed=%d"
            " -- the episode count above does NOT carry these" % (scope, len(outp), len(fwd)))
        buckets: dict[str, list[int]] = {}
        for ts in outp:
            buckets.setdefault(ts[:14] + "%02d" % (int(ts[14:16]) - int(ts[14:16]) % 10), [0, 0])[0] += 1
        for ts in fwd:
            buckets.setdefault(ts[:14] + "%02d" % (int(ts[14:16]) - int(ts[14:16]) % 10), [0, 0])[1] += 1
        # `bucket` first: a line starting with `  <date>T` is an episode-table
        # row to every reader of --table (the T16 pin reads them that way).
        add("  10-min buckets UTC: local | forward-connect-failed")
        for k in sorted(buckets):
            add("  bucket %s  local=%d | forward-connect-failed=%d" % (k, buckets[k][0], buckets[k][1]))
        best, best_a, best_b, j = 0, "", "", 0
        for i2, ts in enumerate(outp):
            while j <= i2 and _instant(ts) - _instant(outp[j]) > 600:
                j += 1
            if i2 - j + 1 > best:
                best, best_a, best_b = i2 - j + 1, outp[j], ts
        add("densest 10 min: local=%d from %s to %s" % (best, best_a or "(none)", best_b or "(none)"))
        if best >= STORM_LINES_PER_10MIN:
            add("FALLBACK-STORM: %d local replays outside any episode within 10 min"
                " (bar >=%d; 37 measured in 10 min 02 s on the ai-01 sidecar on 08/12)"
                " -- the episode count"
                " above does NOT carry this window" % (best, STORM_LINES_PER_10MIN))
    per: dict[str, list] = {}
    for e in eps:
        cell = per.setdefault(e["start"][:10], [0, 0.0])
        cell[0] += 1
        cell[1] += _inside(e)
    add("per-day UTC, by episode START: date eps autonomous_s share_of_day")
    for d in sorted(per):
        n, s = per[d]
        d0 = _bind(d + "T00:00:00")
        d1 = _bind(str(dt.date.fromisoformat(d) + dt.timedelta(days=1)) + "T00:00:00")
        if sel0:  # a UTC day the selection cuts keeps only the part inside it
            d0, d1 = max(d0, _bind(sel0)), min(d1, _bind(sel1))
        add("  %s %3d %8.0f %6.2f%%" % (d, n, s, 100 * s / (d1 - d0) if d1 > d0 else 0.0))
    for b0, b1 in blind:
        k0, k1 = _key(b0), _key(b1)
        n = sum(1 for e in eps if _key(e["start"]) <= k1 and _key(e["end"]) >= k0)
        add("blind %s .. %s (%.0f s): episodes touching it=%d -- a boundary inside it is NOT observable"
            % (b0, b1, max(0.0, _bind(b1) - _bind(b0)), n))
    return "\n".join(out)


def _err(msg: str) -> None:
    """One ASCII line on stderr: a French OSError carries accents, and a cp1252
    seat would turn a named refusal into a UnicodeEncodeError traceback."""
    sys.stderr.write((msg.encode("ascii", "replace").decode("ascii") + "\n"))
    sys.stderr.flush()


def _read(path: str | None) -> str | None:
    try:
        if path:
            with open(path, "r", encoding="utf-8", errors="replace") as f:
                return f.read()
        return sys.stdin.buffer.read().decode("utf-8", "replace")
    except OSError as exc:
        _err("relay-episodes: unreadable: %s: %s" % (path or "<stdin>", exc.__class__.__name__))
        return None


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="AUTONOMOUS episode table of one relay seat")
    ap.add_argument("--tsv", default=None, help="output of local-log-reader.py --emit (reads past the driver's holes)")
    ap.add_argument("--log", default=None, help="`docker logs -t <container>` (stops at the first hole)")
    ap.add_argument("--since", default=None, help="ISO prefix: keep the episodes starting at or after it")
    ap.add_argument("--until", default=None, help="ISO prefix: keep the episodes starting before it")
    ap.add_argument("--blind", action="append", default=[],
                    help="START/END of an unobservable interval, ISO (Z or an offset required); repeatable")
    ap.add_argument("--json", action="store_true", help="the episode table as JSON (ASCII-escaped)")
    ap.add_argument("--table", action="store_true",
                    help="print one line per episode (start, end, duration, closure, trigger, class, first failure shape) before the summary")
    ap.add_argument("--csv", default=None, help="write the episode table to this path (ASCII)")
    args = ap.parse_args(argv)
    try:
        blinds: list[tuple[str, str]] = []
        for raw in args.blind:
            parts = raw.split("/")
            if len(parts) != 2 or not all(ISO_PREFIX_RE.match(p) for p in parts):
                raise ValueError("--blind wants START/END, both ISO with Z (got: %s)" % raw[:80])
            blinds.append((parts[0], parts[1]))
        for name in ("--since", "--until"):
            value = getattr(args, name[2:])
            if value and not ISO_PREFIX_RE.match(value):
                raise ValueError("%s wants an ISO prefix such as 2026-11-26T02:07:08 (got: %s)" % (name, value[:80]))
        if args.tsv and args.log:
            raise ValueError("--tsv and --log are exclusive")
    except ValueError as exc:
        _err("relay-episodes: bad argument: %s" % exc)
        return 2
    text = _read(args.tsv or args.log)
    if text is None:
        return 1
    try:
        rows = [split_line(line) for line in text.splitlines() if line.strip()]
    except ValueError as exc:  # a timestamp the clock cannot parse
        _err("relay-episodes: unreadable: bad timestamp: %s" % exc)
        return 1
    if not any(ts is not None for ts, _ in rows):
        _err("relay-episodes: unreadable: no timestamped line (an episode needs instants)")
        return 1
    res = build(rows)
    # The state machine always reads the WHOLE corpus (a life may start before
    # --since); the window keeps the episodes by their START.
    eps = res["episodes"]
    all_eps = eps  # #1606: the ones a selection does not keep are still accounted
    if args.since:
        eps = [e for e in eps if _key(e["start"]) >= _key(args.since)]
    if args.until:
        eps = [e for e in eps if _key(e["start"]) < _key(args.until)]
    res["episodes"] = eps
    if args.since or args.until:
        # The window the share is taken over: the selection, clamped to the corpus.
        first, last = _instant(res["first_ts"]), _instant(res["last_ts"])
        lo_s = (args.since + ("" if args.since.endswith("Z") else "Z")) if args.since else res["first_ts"]
        hi_s = (args.until + ("" if args.until.endswith("Z") else "Z")) if args.until else res["last_ts"]
        res["sel_start"] = lo_s if _bind(lo_s) >= first else res["first_ts"]
        res["sel_end"] = hi_s if _bind(hi_s) <= last else res["last_ts"]
        # #1606: the local-request counts are bounded by the selection, like
        # the #1590 lines -- the reader of --since wants that window, and the
        # top-level `inside` must stay the sum of the episodes it is printed
        # with. The lines of a kept episode are taken INSIDE the selection, as
        # its autonomous time is.
        lo, hi = _bind(res["sel_start"]), _bind(res["sel_end"])
        for e in eps:
            e["local_req_ts"] = [ts for ts in e["local_req_ts"] if lo <= _instant(ts) <= hi]
            e["local_requests"] = len(e["local_req_ts"])
        res["req_out_ts"] = [ts for ts in res["req_out_ts"] if lo <= _instant(ts) <= hi]
        res["local_requests_inside"] = sum(e["local_requests"] for e in eps)
        res["local_requests_outside"] = len(res["req_out_ts"])
        # An episode that started before --since is not kept (its time is not
        # counted either): its request lines inside the selection are named,
        # never silently folded into either count above.
        kept = {id(e) for e in eps}
        res["local_requests_unkept"] = sum(1 for e in all_eps if id(e) not in kept
                                           for ts in e["local_req_ts"] if lo <= _instant(ts) <= hi)
    if args.csv:
        try:
            with open(args.csv, "w", encoding="ascii", errors="replace", newline="") as f:
                w = csv.writer(f)
                w.writerow(["start", "end", "dur_s", "close", "trigger", "class", "reason", "first_hb_ms",
                            "first_hb_shape", "fail_loop_ms", "close_loop_ms", "close_hub_instance", "hub_cover", "life",
                            "local_requests"])
                for e in eps:
                    w.writerow([e["start"], e["end"], e["dur_s"], e["close"], e["trigger"], e["class"], e["reason"],
                                "" if e["first_hb_ms"] is None else e["first_hb_ms"], e["first_hb_shape"] or "",
                                e["fail_loop_ms"] or "", e["close_loop_ms"] or "",
                                e["close_hub_instance"] or "", hub_cover(e), e["life"], e["local_requests"]])
        except OSError as exc:
            _err("relay-episodes: unreadable: cannot write --csv: %s" % exc.__class__.__name__)
            return 1
    if args.json:
        for e in eps:
            e.pop("i0", None)
            e.pop("i1", None)
            e.pop("local_req_ts", None)  # #1606: the count travels, not the instants
        # the buckets and the densest window are summarise()'s reading; the
        # count travels, the raw timestamp lists stay out of the payload
        res.pop("fwd_ts", None)
        res.pop("local_out_ts", None)
        res.pop("req_out_ts", None)
        sys.stdout.write(json.dumps(res, indent=1) + "\n")
    else:
        if args.table:
            lines = ["episode table: start | end | dur_s | closure | trigger | class | first heartbeat failure"]
            for e in eps:
                lines.append("  %s  %s  %7.1f  %-8s  %-18s  %-31s  %s"
                             % (e["start"], e["end"], e["dur_s"], e["close"], e["trigger"], e["class"],
                                e["first_hb_shape"] or "(none before the flip)"))
            lines.append("")
            sys.stdout.write("\n".join(lines) + "\n")
        sys.stdout.write(summarise(res, blinds) + "\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
