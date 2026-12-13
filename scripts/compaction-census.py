#!/usr/bin/env python3
"""Compaction census over hub captures: how many Claude Code compactions, on which served lane,
at what cache share, and how much of each lane's output they account for.

Wire shape (measured 05/11/2026 on CC 2.1.31x, docs/reference/compaction-on-the-wire.md): a
compaction request is the main conversation re-sent unchanged (same messages, tools, model,
effort) with an instruction block appended to the LAST user message. It is detected by two
built-in instruction phrases, both inside that last user message's text blocks. The older marker
"create a detailed summary of the conversation" does not match this shape.

Join trap (instrument-pieges §48): the hub's request counter restarts with the container, so a
(pid, reqN) pair can name several response files in one window. Each request is joined to the
FIRST response with the same (pid, reqN) that ends at or after the request, within 30 minutes.

Prints counts, token numbers, served lane and idle gap. Never prints prompt or tool content.

    python scripts/compaction-census.py D:\\claudish-captures 2026-11-05T08-00-00 2026-11-05T12-30-00 --denominator
    python scripts/compaction-census.py D:\\claudish-captures 2026-11-05T08-00-00 2026-11-05T12-30-00 --per-session
    python scripts/compaction-census.py --self-test
"""
import argparse
import json
import os
import re
import sys
import tempfile
from collections import Counter, defaultdict
from datetime import datetime

REQ = re.compile(r"^req-(\d+)-(\d+)-(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2})")
RESP = re.compile(r"^resp-(\d+)-r(\d+)-(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2})[^-]*-[^-]*Z-(.+)\.sse$")
MARKS = ("conversation so far", "do not call any tools")
JOIN_WINDOW_S = 1800
IDLE_MIN = 50
# fl% at or above which the floor eats the band (saturation). ONE constant: the row
# flag and the TOTAL must never disagree (#1433 follow-up 2 — two copies of 0.75,
# each surviving the other's mutation).
SAT_FLOOR_SHARE = 0.75
# A request with no metadata.user_id has NO session identity. Keying all of them on
# the bare string below merged two quiet sessions into one row that then read
# `comp=2 rate=3.00/h THRASH SAT` — a verdict word on a non-event (#1433 follow-up 1).
NOSID = "nosid"
NOSID_CHAIN_GAP_S = JOIN_WINDOW_S


def ts(s):
    return datetime.strptime(s, "%Y-%m-%dT%H-%M-%S")


def is_compaction(body):
    """True when the LAST user message's text blocks carry both instruction phrases."""
    msgs = body.get("messages") or []
    last = next((m for m in reversed(msgs) if isinstance(m, dict) and m.get("role") == "user"), None)
    if last is None:
        return False
    c = last.get("content")
    if isinstance(c, list):
        txt = " ".join(b.get("text", "") for b in c if isinstance(b, dict) and b.get("type") == "text")
    else:
        txt = c or ""
    low = txt.lower()
    return all(k in low for k in MARKS)


def session_of(body):
    uid = (body.get("metadata") or {}).get("user_id") or ""
    m = re.search(r'"session_id":\s*"([0-9a-f]{8})', uid) or re.search(r"session_([0-9a-f]{8})", uid)
    return m.group(1) if m else NOSID


_SF = None


def subagent_flag(raw):
    """The #1051 predicate (`cc_is_subagent`, ONE copy in lib/), loaded once
    per process — same loader pattern as split-brain-content.py.

    True / False / None. None ("no proof in this text") is NEVER a sub-agent:
    a zero we measured, not a zero we guessed.
    """
    global _SF
    if _SF is None:
        import importlib.util
        p = os.path.join(os.path.dirname(os.path.abspath(__file__)), "lib", "subagent_flag.py")
        spec = importlib.util.spec_from_file_location("subagent_flag", p)
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        _SF = mod
    return _SF.subagent_flag(raw)


def nosid_chains(stamps):
    """`{(machine, ts): 'nosid#N'}` for requests that carry no session id.

    Without an id two requests cannot be proven to be ONE session, so none of them
    may be merged into a row that then earns a verdict. They are split per machine
    on an idle gap (NOSID_CHAIN_GAP_S): the Nth chain of a machine, in time order.
    Two clients interleaving inside one gap still land in the same chain — the
    split is a lower bound on the number of sessions, and the legend says so.
    """
    per_mach = defaultdict(list)
    for mach, t in stamps:
        per_mach[mach].append(t)
    out = {}
    for mach, tss in per_mach.items():
        last, n = None, 0
        for t in sorted(set(tss)):
            if last is None or (ts(t) - ts(last)).total_seconds() > NOSID_CHAIN_GAP_S:
                n += 1
            out[(mach, t)] = f"{NOSID}#{n}"
            last = t
    return out


def usage(path):
    """message_start usage merged with the terminal message_delta usage (the delta wins)."""
    st, dl = None, None
    try:
        with open(path, encoding="utf-8", errors="replace") as f:
            for line in f:
                if not line.startswith("data:"):
                    continue
                try:
                    o = json.loads(line[5:])
                except ValueError:
                    continue
                if o.get("type") == "message_start":
                    st = (o.get("message") or {}).get("usage")
                elif o.get("type") == "message_delta":
                    dl = o.get("usage")
    except OSError:
        return None
    u = dict(st or {})
    u.update(dl or {})
    return u


def scan(cdir, since, until):
    reqs, resps = [], {}
    with os.scandir(cdir) as it:
        for e in it:
            m = REQ.match(e.name)
            if m and since <= m.group(3) < until:
                reqs.append((m.group(3), m.group(1), int(m.group(2)), e.path))
                continue
            r = RESP.match(e.name)
            if r and since <= r.group(3):  # a response ends after its request: no upper bound
                resps.setdefault((r.group(1), int(r.group(2))), []).append((r.group(3), e.path, r.group(4)))
    reqs.sort()
    return reqs, resps


def pick(resps, pid, n, req_ts):
    """First response with the same (pid, reqN) ending at or after the request, within the window."""
    best = None
    for end, path, lane in resps.get((pid, n), []):
        if end >= req_ts and (ts(end) - ts(req_ts)).total_seconds() <= JOIN_WINDOW_S:
            if best is None or end < best[0]:
                best = (end, path, lane)
    return (best[1], best[2]) if best else None


def census(cdir, since, until, denominator, out=sys.stdout):
    reqs, resps = scan(cdir, since, until)
    last_seen, hits, per_mach = {}, [], Counter()
    for req_ts, pid, n, p in reqs:
        try:
            with open(p, encoding="utf-8", errors="replace") as f:
                env = json.load(f)
        except (OSError, ValueError):
            continue
        body = env.get("body") if isinstance(env, dict) else None
        if not isinstance(body, dict):
            continue
        mach = env.get("machine") or "?"
        per_mach[mach] += 1
        key = (mach, session_of(body))
        if is_compaction(body):
            prev = last_seen.get(key)
            gap = (ts(req_ts) - ts(prev)).total_seconds() / 60 if prev else None
            hits.append((req_ts, mach, key[1], pid, n, env.get("model"), len(body.get("messages") or []), gap))
        last_seen[key] = req_ts

    print("window", since, "->", until, "| req files", len(reqs),
          "| resp files", sum(len(v) for v in resps.values()),
          "| (pid,reqN) keys with >1 resp (counter restart)", sum(1 for v in resps.values() if len(v) > 1), file=out)
    print("requests per machine", dict(per_mach.most_common()), file=out)
    print("compaction requests", len(hits), file=out)
    agg = defaultdict(Counter)
    for req_ts, mach, sid, pid, n, model, nm, gap in hits:
        rp = pick(resps, pid, n, req_ts)
        u = usage(rp[0]) if rp else None
        lane = rp[1] if rp else "no-resp"
        fresh = (u or {}).get("input_tokens") or 0
        cr = (u or {}).get("cache_read_input_tokens") or 0
        cw = (u or {}).get("cache_creation_input_tokens") or 0
        o = (u or {}).get("output_tokens") or 0
        tot = fresh + cr + cw
        print(f"  {req_ts[11:]} {mach:13} {sid} r{n} asked={model} served={lane} msgs={nm} "
              f"in={tot} cache_read={cr} ({(100 * cr / tot if tot else 0):.0f}%) cache_write={cw} out={o} "
              f"gap_min={'%.0f' % gap if gap is not None else 'first-seen'}", file=out)
        a = agg[lane]
        a["n"] += 1
        a["in"] += tot
        a["cr"] += cr
        a["out"] += o
        if gap is not None and gap >= IDLE_MIN:
            a["idle"] += 1
    den = defaultdict(Counter)
    if denominator:
        for req_ts, pid, n, _p in reqs:
            rp = pick(resps, pid, n, req_ts)
            if not rp:
                den["no-resp"]["n"] += 1
                continue
            u = usage(rp[0]) or {}
            d = den[rp[1]]
            d["n"] += 1
            cr = u.get("cache_read_input_tokens") or 0
            d["in"] += (u.get("input_tokens") or 0) + cr + (u.get("cache_creation_input_tokens") or 0)
            d["cr_nonzero"] += 1 if cr else 0
            d["out"] += u.get("output_tokens") or 0
    print(f"by served lane (compaction | all requests in window if --denominator; idle = gap >= {IDLE_MIN} min):", file=out)
    for lane in sorted(set(agg) | set(den), key=lambda x: -agg[x]["n"] if x in agg else 0):
        a, d = agg[lane], den[lane]
        share = ""
        if d["in"] and d["out"]:
            share = (f" | all n={d['n']} in={d['in']} out={d['out']} -> compaction share "
                     f"in={100 * a['in'] / d['in']:.1f}% out={100 * a['out'] / d['out']:.1f}%")
            if d["n"] and not d["cr_nonzero"]:
                share += " | NO response on this lane reports a cache read: 0% is the instrument, not a miss"
        print(f"  {lane:45} n={a['n']:3} in={a['in']} cache_read%={(100 * a['cr'] / a['in'] if a['in'] else 0):.0f} "
              f"out={a['out']} idle={a['idle']}{share}", file=out)
    return hits, agg, den


def per_session(cdir, since, until, min_req=30, out=sys.stdout):
    """Per-SESSION compaction rate and what each compaction actually pays (--per-session).

    Two distinct costs, never merged:
      compaction_cost - the compaction request itself: the whole context re-sent
                        as input, plus the summary it produces as output.
      floor_cost      - the floor the compaction installs, paid again on EVERY
                        request until the next one. Measured as the smallest
                        prompt observed between two compactions, multiplied by
                        the number of requests in that stretch.

    A session is flagged THRASH when it compacts TWICE OR MORE, at least once an
    hour, with enough priced requests to matter (min_req) — all three, never two.
    The rate is per hour of the session's own span inside the window, so a long
    session is not punished for lasting.

    Only a PRICED request (response captured, prompt > 0) enters a floor or the
    request count: a request still in flight has no prompt yet, and letting its
    zero into min() reported floor 0 for the whole stretch (#1433 CR). A
    compaction that never got a response is counted apart (`unpriced_comp`) and
    never in the rate — a failed-then-relaunched compaction is ONE event, and
    it installed no floor. Both exclusions can only under-count.

    #1680: the row describes the session's DOMINANT MODEL — the model with the
    most priced requests; a tie goes to the lexicographically smallest name so
    the row is stable. The census does NOT split a session per (session,
    model). A sub-agent sends the parent's metadata.user_id with another model
    and a much smaller prompt; left in the stretch it entered min() and printed
    its own prompt as the session's floor (measured 12/12: 46.7k for an Opus
    session whose floor was 124.9k). Requests of another model are set aside
    and counted in `minor=`; requests carrying cc_is_subagent=true are set
    aside and counted in `sub=` (predicate: scripts/lib/subagent_flag.py, the
    #1051 single copy — absent header is None, never "not a sub-agent"). When
    EVERY priced request is flagged, the flag names no sub-agent relative to
    anything: the row keeps them all and says `allsub=`, rather than print an
    empty session.

    #1688: that filter is for the ROW. The TOTAL's two `share_of_window_*`
    ratios divide by EVERY priced request of the window, the set-aside ones
    included - they were paid in that window like any other, and #1683 let the
    denominator shrink to the dominant models' traffic (34.5% -> 35.4% on a
    hub window, a rise made by the instrument). Each row therefore sums the
    window population BEFORE the filter (`total_all` / `total_out_all`), and
    the TOTAL prints both denominators (`window_prompt=` / `window_output=`)
    next to the rows' own traffic (`dominant_prompt=` / `dominant_output=`),
    so a cycle can check the former against `--denominator` on the same corpus.

    floor/peak/band describe the LAST stretch ONLY — the priced requests after
    the LAST compaction, i.e. the floor that compaction actually installed and
    the next one will replace. A session whose last compaction has no priced
    request after it prints `-` for the three (an EARLIER stretch is not the
    installed floor; printing it was #1433 follow-up 3). The `floor_cost` total
    still sums every stretch. A session whose requests all carry the SAME
    second has a ZERO span: its rate is undefined, printed `n/a`, and it is
    never THRASH. A request without `metadata.user_id` is keyed per machine on
    an idle gap (`nosid#N`, see `nosid_chains`), never merged into one row.
    """
    reqs, resps = scan(cdir, since, until)
    # Only what the pass needs survives the read: the session id and the
    # compaction verdict. Keeping every decoded body held the whole window's
    # prompts in memory at once (#1467 review) - a 2 h hub window is hundreds
    # of MB of JSON; the verdict is one bool per request.
    items = []   # (machine, session id or NOSID, req_ts, pid, reqN, is_compaction, model, sub)
    for req_ts, pid, n, p in reqs:
        try:
            with open(p, encoding="utf-8", errors="replace") as f:
                raw = f.read()
            env = json.loads(raw)
        except (OSError, ValueError):
            continue
        body = env.get("body") if isinstance(env, dict) else None
        if not isinstance(body, dict):
            continue
        items.append((env.get("machine") or "?", session_of(body), req_ts, pid, n,
                      is_compaction(body), env.get("model") or "?", subagent_flag(raw)))
        del env, body, raw
    chains = nosid_chains((mach, t) for (mach, sid, t, _pid, _n, _c, _m, _s) in items if sid == NOSID)

    per = defaultdict(lambda: {"req": [], "comp": []})
    for mach, raw_sid, req_ts, pid, n, comp, model, sub in items:
        key = (mach, chains[(mach, req_ts)] if raw_sid == NOSID else raw_sid)
        rp = pick(resps, pid, n, req_ts)
        u = (usage(rp[0]) if rp else None) or {}
        prompt = ((u.get("input_tokens") or 0) + (u.get("cache_read_input_tokens") or 0)
                  + (u.get("cache_creation_input_tokens") or 0))
        priced = prompt > 0
        per[key]["req"].append((req_ts, prompt, priced, u.get("output_tokens") or 0, model, sub))
        if comp:
            per[key]["comp"].append((req_ts, prompt, u.get("output_tokens") or 0, priced, model, sub))

    rows = []
    for (mach, sid), d in per.items():
        if not d["req"]:
            continue
        # #1680: a sub-agent sends the PARENT's metadata.user_id with another
        # model and a much smaller prompt. Left in the stretch, it entered
        # min() and printed its own prompt as the session's floor (measured
        # 12/12 on myia-po-2024:CoursIA-3, session 525e38bf: 46.7k printed for
        # an Opus session whose real floor was 124.9k), which turns a saturated
        # session into a "structural floor" and silences the handover. The row
        # therefore describes the session's DOMINANT MODEL - the model with the
        # most priced requests. Requests of another model are set aside and
        # counted in `minor=`; requests carrying cc_is_subagent=true are set
        # aside and counted in `sub=` (a request can be both: it then counts in
        # `minor=` only, its model alone already excludes it). A tie on the
        # count goes to the lexicographically smallest model name, so the row
        # is stable. When EVERY priced request is flagged, the flag names no
        # sub-agent relative to anything: the row keeps them all and says so
        # with `allsub=`, rather than print an empty session.
        principal = [e for e in d["req"] if e[2] and e[5] is not True]
        all_sub = not principal
        if all_sub:
            principal = [e for e in d["req"] if e[2]]
        by_model = Counter(e[4] for e in principal)
        if by_model:
            dominant = min(by_model, key=lambda m: (-by_model[m], m))

            def keep(e):
                return e[4] == dominant and (e[5] is not True or all_sub)
        else:
            # No priced request at all: there is no floor to protect from a
            # minority model, so the row is everything the session sent.
            dominant = None

            def keep(e):
                return True
        kept = [e for e in d["req"] if keep(e)]
        reqs_sorted = sorted(kept, key=lambda e: e[0])
        priced = [(t, p) for (t, p, ok, _o, _m, _s) in reqs_sorted if ok]
        comps = sorted((c for c in d["comp"] if c[3] and keep(c)), key=lambda c: c[0])
        minor = sum(1 for e in d["req"] if e[2] and e[4] != dominant)
        sub_marked = sum(1 for e in d["req"]
                         if e[2] and e[5] is True and e[4] == dominant and not all_sub)
        allsub = sum(1 for e in d["req"] if e[2] and e[5] is True) if all_sub else 0
        # A session whose requests all carry the SAME second has a ZERO span: its
        # rate is undefined, not infinite. The old `or 1e-9` printed 1000000000.00/h
        # for it (#1433 CR) — a number nobody can read as a rate.
        span_h = (ts(reqs_sorted[-1][0]) - ts(reqs_sorted[0][0])).total_seconds() / 3600.0
        comp_prompt_cost = sum(c[1] for c in comps)
        comp_out_cost = sum(c[2] for c in comps)
        comp_cost = comp_prompt_cost + comp_out_cost
        floor_cost = 0
        tail = None   # (floor, peak, band) of the stretch after the LAST compaction, if it has one
        for i, cts in enumerate(c[0] for c in comps):
            nxt = comps[i + 1][0] if i + 1 < len(comps) else "9999"
            stretch = [p for (t, p) in priced if cts < t < nxt]
            # An empty stretch after a compaction installs no MEASURED floor: an earlier
            # stretch is not the floor that compaction left behind (#1433 follow-up 3).
            tail = None
            if not stretch:
                continue
            fl = min(stretch)
            floor_cost += fl * len(stretch)
            # The context a session actually had to work with between two
            # compactions: what it grew to (peak) minus what the compaction
            # left behind (floor). A band squeezed by a big floor is the
            # saturation the user asked the tools to name -- the session
            # compacts, and has almost nothing free before compacting again.
            pk = max(stretch)
            tail = (fl, pk, pk - fl)
        floor, peak, band = tail if tail else (None, None, None)
        total_prompt = sum(p for _t, p in priced)
        total_out = sum(e[3] for e in reqs_sorted if e[2])
        # #1688: summed BEFORE the dominant-model filter - these two are the
        # window's denominators, never the dominant models' traffic.
        all_priced = [e for e in d["req"] if e[2]]
        total_all = sum(e[1] for e in all_priced)
        total_out_all = sum(e[3] for e in all_priced)
        rate = (len(comps) / span_h) if span_h > 0 else None
        rows.append({
            "mach": mach, "sid": sid, "n": len(reqs_sorted), "span": span_h,
            "ncomp": len(comps), "rate": rate, "comp_cost": comp_cost,
            "comp_prompt_cost": comp_prompt_cost, "comp_out_cost": comp_out_cost,
            "floor": floor, "floor_cost": floor_cost, "peak": peak, "band": band,
            "floor_share": (floor / peak) if peak else None,
            "total": total_prompt, "total_out": total_out,
            "total_all": total_all, "total_out_all": total_out_all,
            "priced": len(priced), "unpriced": len(reqs_sorted) - len(priced),
            "comp_unpriced": sum(1 for c in d["comp"] if keep(c)) - len(comps),
            "minor": minor, "sub": sub_marked, "allsub": allsub,
        })

    def num(v, width):
        """`-` for a value the session could not measure, right-aligned like a number."""
        return f"{v:{width}d}" if v is not None else "-".rjust(width)

    print(f"PER-SESSION | window {since} -> {until} | sessions={len(rows)} | "
          f"floor/peak/band describe the LAST stretch ONLY (the priced requests after the last "
          f"compaction; `-` = none measured after it): "
          f"floor = the smallest PRICED prompt of that stretch, peak = its largest, band = peak - floor, "
          f"the context FREE before the next compaction; fl% = floor/peak "
          f"(SAT = >={100 * SAT_FLOOR_SHARE:.0f}%, the floor eats the band); "
          f"rate = PRICED compactions per hour of the session's own span (n/a when the span is zero); "
          f"the row describes the session's DOMINANT MODEL (most priced requests; tie -> smallest name): "
          f"req counts its priced requests only (u=unpriced, excluded), "
          f"minor=N priced requests of another model set aside, sub=M carrying cc_is_subagent=true "
          f"set aside, allsub=K kept because EVERY priced request was flagged; "
          f"the TOTAL's share_of_window_prompt / share_of_window_output divide by every PRICED "
          f"request of the window, minor= and sub= ones included (denominators printed as "
          f"window_prompt= / window_output=; dominant_prompt= is the rows' own traffic); "
          f"{NOSID}#N = requests without metadata.user_id, split per machine on a "
          f">{NOSID_CHAIN_GAP_S // 60} min idle gap (a lower bound: two clients interleaving inside "
          f"one gap stay merged, so a chain never earns THRASH or SAT)", file=out)
    rows.sort(key=lambda r: -(r["comp_cost"] + r["floor_cost"]))
    shown = 0
    def is_anon(r):
        # A `nosid#N` chain is a LOWER BOUND on sessions, never one session: two
        # clients interleaving inside one idle gap share it. A verdict word on it
        # would name a session nobody can restart (#1467 review). Its costs and
        # compactions still count; its verdicts never do.
        return r["sid"].startswith(NOSID)

    def is_sat(r):
        # ONE definition for the row flag and the TOTAL (#1433 follow-up 2).
        if is_anon(r):
            return False
        return r["floor_share"] is not None and r["floor_share"] >= SAT_FLOOR_SHARE

    def thrash_of(r):
        # A zero span has NO rate: such a session is one moment, not a thrashing one.
        if r["rate"] is None or is_anon(r):
            return ""
        return "THRASH" if (r["ncomp"] >= 2 and r["rate"] >= 1.0 and r["priced"] >= min_req) else ""

    def flags_of(r):
        f = thrash_of(r)
        if is_sat(r):
            f = (f + " SAT").strip()
        return f

    for r in rows:
        if r["ncomp"] == 0 and r["total"] < 1_000_000:
            continue
        unp = f" u={r['unpriced']}" if r["unpriced"] else ""
        ucomp = f" ucomp={r['comp_unpriced']}" if r["comp_unpriced"] else ""
        exc = ""
        if r["minor"]:
            exc += f" minor={r['minor']}"
        if r["sub"]:
            exc += f" sub={r['sub']}"
        if r["allsub"]:
            exc += f" allsub={r['allsub']}"
        rate_txt = "n/a" if r["rate"] is None else f"{r['rate']:4.2f}/h"
        fl_txt = "  -" if r["floor_share"] is None else f"{100 * r['floor_share']:3.0f}"
        print(f"  {r['mach']:13} {r['sid']:8} req={r['priced']:5d}{unp}{exc} span={r['span']:5.1f}h "
              f"comp={r['ncomp']:3d}{ucomp} rate={rate_txt} "
              f"comp_cost={r['comp_cost']:9d} floor={num(r['floor'], 7)} "
              f"floor_cost={r['floor_cost']:10d} "
              f"band={num(r['band'], 7)} fl%={fl_txt} peak={num(r['peak'], 7)} "
              f"total={r['total']:10d} {flags_of(r)}", file=out)
        shown += 1
        if shown >= 40:
            print("  ... (truncated at 40 rows)", file=out)
            break
    n_thrash = sum(1 for r in rows if thrash_of(r))
    anon = [r for r in rows if is_anon(r)]
    n_sat = sum(1 for r in rows if is_sat(r))
    tot_comp = sum(r["comp_cost"] for r in rows)
    tot_comp_prompt = sum(r["comp_prompt_cost"] for r in rows)
    tot_comp_out = sum(r["comp_out_cost"] for r in rows)
    tot_floor = sum(r["floor_cost"] for r in rows)
    # #1688: the two ratios divide by EVERY priced request of the window - summed
    # per row BEFORE the dominant-model filter (#1683 had them divide by the
    # dominant models' traffic alone, and a set-aside request is still paid).
    tot_prompt = sum(r["total_all"] for r in rows)
    tot_out = sum(r["total_out_all"] for r in rows)
    rows_prompt = sum(r["total"] for r in rows)
    rows_out = sum(r["total_out"] for r in rows)
    unpriced_req = sum(r["unpriced"] for r in rows)
    unpriced_comp = sum(r["comp_unpriced"] for r in rows)
    extra = ""
    if unpriced_req or unpriced_comp:
        extra = (f" unpriced_requests={unpriced_req} unpriced_compactions={unpriced_comp}"
                 f" (excluded: no response captured, prompt unknown)")
    # The two ratios stay APART: a compaction pays a prompt AND an output, but the
    # window's prompt denominator holds prompts only (#1433 CR — the old single
    # ratio put output tokens over a prompt-only denominator and read above 100%).
    print(f"TOTAL compactions={sum(r['ncomp'] for r in rows)} sessions_thrashing={n_thrash} "
          f"sessions_saturated={n_sat} "
          f"paid_by_compactions={tot_comp} paid_by_compactions_prompt={tot_comp_prompt} "
          f"paid_by_compactions_output={tot_comp_out} paid_by_floors={tot_floor} "
          f"window_prompt={tot_prompt} window_output={tot_out} "
          f"dominant_prompt={rows_prompt} dominant_output={rows_out} "
          f"share_of_window_prompt={100.0 * (tot_comp_prompt + tot_floor) / max(1, tot_prompt):.1f}% "
          f"share_of_window_output={100.0 * tot_comp_out / max(1, tot_out):.1f}%"
          f" anonymous_chains={len(anon)} "
          f"anonymous_compactions={sum(r['ncomp'] for r in anon)} (no verdict: no session id)"
          f"{extra}",
          file=out)


def _write(d, name, obj, sse=False):
    with open(os.path.join(d, name), "w", encoding="utf-8") as f:
        if sse:
            for o in obj:
                f.write("data: " + json.dumps(o) + "\n\n")
        else:
            json.dump(obj, f)


def self_test():
    """Synthetic corpus pinning the two traps: last-user-message-only detection, time-based join."""
    instr = "Your task is to create a summary of the conversation so far. Do not call any tools."
    with tempfile.TemporaryDirectory() as d:
        def req(n, t, sid, msgs):
            _write(d, f"req-1-{n}-{t}-000Z-x.json", {"machine": "m1", "model": "claude-opus-5-5", "body": {
                "metadata": {"user_id": json.dumps({"session_id": sid + "-0000"})}, "messages": msgs}})

        def resp(n, t, lane, cr, out):
            _write(d, f"resp-1-r{n}-{t}-000Z-{lane}.sse", [
                {"type": "message_start", "message": {"usage": {"input_tokens": 10, "cache_read_input_tokens": cr}}},
                {"type": "message_delta", "usage": {"output_tokens": out}}], sse=True)
        u = lambda text: {"role": "user", "content": [{"type": "text", "text": text}]}
        a = {"role": "assistant", "content": [{"type": "text", "text": "ok"}]}
        # 1: ordinary turn. 2: compaction. 3: instruction quoted in an EARLIER user message -> not one.
        req(1, "2026-11-05T10-00-00", "aaaaaaaa", [u("hello")])
        req(2, "2026-11-05T11-00-00", "aaaaaaaa", [u("hello"), a, u(instr)])
        req(3, "2026-11-05T11-10-00", "bbbbbbbb", [u(instr), a, u("next")])
        resp(1, "2026-11-05T10-00-05", "native-x", 90, 5)
        # counter restart: an OLDER resp-1-r2 from the previous container life must not be picked
        resp(2, "2026-11-05T10-59-59", "wrong-lane", 0, 999)
        resp(2, "2026-11-05T11-03-00", "native-x", 990, 50)
        resp(3, "2026-11-05T11-10-04", "native-x", 90, 5)
        sink = open(os.devnull, "w")
        hits, agg, den = census(d, "2026-11-05T00-00-00", "2026-11-06T00-00-00", True, out=sink)
        sink.close()
        assert len(hits) == 1 and hits[0][4] == 2, hits
        assert hits[0][7] == 60.0, hits[0]  # idle gap from the previous request of the same session
        assert "wrong-lane" not in agg and agg["native-x"]["out"] == 50, dict(agg)
        assert agg["native-x"]["idle"] == 1
        assert den["native-x"]["n"] == 3 and den["native-x"]["out"] == 60, dict(den)

        # --per-session: two compactions in 40 min, the floor they install paid on
        # every request until the next one. Prompts are cr+in from the response.
        req(4, "2026-11-05T12-00-00", "cccccccc", [u("hello"), a, u(instr)])
        req(5, "2026-11-05T12-10-00", "cccccccc", [u("hello")])
        req(6, "2026-11-05T12-20-00", "cccccccc", [u("hello")])
        req(7, "2026-11-05T12-30-00", "cccccccc", [u("hello"), a, u(instr)])
        req(8, "2026-11-05T12-40-00", "cccccccc", [u("hello")])
        resp(4, "2026-11-05T12-00-04", "native-x", 990, 50)   # prompt 1000
        resp(5, "2026-11-05T12-10-04", "native-x", 390, 5)    # prompt 400
        resp(6, "2026-11-05T12-20-04", "native-x", 590, 5)    # prompt 600
        resp(7, "2026-11-05T12-30-04", "native-x", 990, 50)   # prompt 1000
        resp(8, "2026-11-05T12-40-04", "native-x", 490, 5)    # prompt 500
        import io
        buf = io.StringIO()
        per_session(d, "2026-11-05T12-00-00", "2026-11-05T13-00-00", min_req=3, out=buf)
        txt = buf.getvalue()
        assert "sessions_thrashing=1" in txt, txt
        assert "paid_by_compactions=2100" in txt, txt      # (1000+50) x 2
        assert "paid_by_compactions_prompt=2000" in txt, txt   # the split stays separable
        assert "paid_by_compactions_output=100" in txt, txt
        assert "paid_by_floors=1300" in txt, txt           # 400x2 + 500x1
        assert "cccccccc" in txt and "THRASH" in txt, txt
        assert "anonymous_chains=0 anonymous_compactions=0 " in txt, txt   # a named session is not one

        # Two anonymous sessions (no metadata.user_id), one compaction each, 40 min
        # apart: TWO chains, neither THRASH — merged they read comp=2 THRASH (#1433 f-u 1).
        with tempfile.TemporaryDirectory() as d2:
            def req2(n, t, msgs):
                _write(d2, f"req-1-{n}-{t}-000Z-x.json", {"machine": "m1", "model": "claude-opus-5-5",
                                                          "body": {"messages": msgs}})

            def resp2(n, t):
                _write(d2, f"resp-1-r{n}-{t}-000Z-native-x.sse", [
                    {"type": "message_start", "message": {"usage": {"input_tokens": 10,
                                                                  "cache_read_input_tokens": 990}}},
                    {"type": "message_delta", "usage": {"output_tokens": 50}}], sse=True)
            req2(1, "2026-11-06T12-00-00", [u("hello"), a, u(instr)])
            resp2(1, "2026-11-06T12-00-04")
            req2(2, "2026-11-06T12-10-00", [u("hello")])
            resp2(2, "2026-11-06T12-10-04")
            req2(3, "2026-11-06T13-00-00", [u("hello"), a, u(instr)])
            resp2(3, "2026-11-06T13-00-04")
            req2(4, "2026-11-06T13-10-00", [u("hello")])
            resp2(4, "2026-11-06T13-10-04")
            buf = io.StringIO()
            per_session(d2, "2026-11-06T12-00-00", "2026-11-06T14-00-00", min_req=1, out=buf)
            txt = buf.getvalue()
            assert "nosid#1" in txt and "nosid#2" in txt, txt
            assert txt.count("comp=  1 ") == 2, txt
            assert "THRASH" not in txt.split("\n", 1)[1], txt   # the legend names the word
            assert "TOTAL compactions=2 " in txt, txt
            assert "anonymous_chains=2 anonymous_compactions=2 " in txt, txt

        # ONE anonymous chain that compacts twice in 20 min, every request inside
        # the idle gap: as a session it would read comp=2 THRASH (and SAT, its
        # floor is its peak). Two clients may share the chain, so it earns NO
        # verdict word and is counted apart - its compactions still count
        # (#1467 review).
        with tempfile.TemporaryDirectory() as d3:
            def req3(n, t, msgs):
                _write(d3, f"req-1-{n}-{t}-000Z-x.json", {"machine": "m1", "model": "claude-opus-5-5",
                                                          "body": {"messages": msgs}})

            def resp3(n, t):
                _write(d3, f"resp-1-r{n}-{t}-000Z-native-x.sse", [
                    {"type": "message_start", "message": {"usage": {"input_tokens": 10,
                                                                  "cache_read_input_tokens": 990}}},
                    {"type": "message_delta", "usage": {"output_tokens": 50}}], sse=True)
            req3(1, "2026-11-07T12-00-00", [u("hello"), a, u(instr)])
            resp3(1, "2026-11-07T12-00-04")
            req3(2, "2026-11-07T12-10-00", [u("hello")])
            resp3(2, "2026-11-07T12-10-04")
            req3(3, "2026-11-07T12-20-00", [u("hello"), a, u(instr)])
            resp3(3, "2026-11-07T12-20-04")
            req3(4, "2026-11-07T12-30-00", [u("hello")])
            resp3(4, "2026-11-07T12-30-04")
            buf = io.StringIO()
            per_session(d3, "2026-11-07T12-00-00", "2026-11-07T13-00-00", min_req=1, out=buf)
            txt = buf.getvalue()
            assert "nosid#1" in txt and "nosid#2" not in txt, txt
            assert "comp=  2 " in txt, txt
            assert "THRASH" not in txt.split("\n", 1)[1], txt
            assert " SAT" not in txt.split("\n", 1)[1], txt
            assert "sessions_thrashing=0 sessions_saturated=0 " in txt, txt
            assert "TOTAL compactions=2 " in txt, txt
            assert "anonymous_chains=1 anonymous_compactions=2 " in txt, txt
    # #1680: a sub-agent shares the parent's metadata.user_id but not its
        # model, and its prompt is much smaller. Ten Opus turns at ~125k after a
        # compaction, one Sonnet at ~47k mid-stretch, one FLAGGED Opus at ~30k:
        # unfiltered, min() takes 30k/47k as the floor; the dominant model's
        # floor is 125000. Every assert below is red on a mutant that drops
        # either filter (model, or cc_is_subagent).
        with tempfile.TemporaryDirectory() as d4:
            def req4(n, t, model, msgs=None, sub=False):
                blk = {"type": "text", "text": "You are a coding agent."}
                if sub:
                    blk["text"] += " x-anthropic-billing-header: cc_version=2.1.330;cc_is_subagent=true"
                _write(d4, f"req-1-{n}-{t}-000Z-x.json", {
                    "machine": "m1", "model": model,
                    "body": {"metadata": {"user_id": json.dumps({"session_id": "dddddddd-0000"})},
                             "system": [blk], "messages": msgs or [u("hello")]}})

            def resp4(n, t, prompt):
                _write(d4, f"resp-1-r{n}-{t}-000Z-native-x.sse", [
                    {"type": "message_start", "message": {"usage": {"input_tokens": 10,
                                                                   "cache_read_input_tokens": prompt - 10}}},
                    {"type": "message_delta", "usage": {"output_tokens": 5}}], sse=True)
            req4(1, "2026-11-08T12-00-00", "claude-opus-5-5", [u("hello"), a, u(instr)])
            resp4(1, "2026-11-08T12-00-04", 125000)      # the compaction, prompt 125000
            for i in range(2, 12):                        # ten Opus turns at 125k
                req4(i, f"2026-11-08T12-{i:02d}-00", "claude-opus-5-5")
                resp4(i, f"2026-11-08T12-{i:02d}-04", 125000)
            req4(12, "2026-11-08T12-20-00", "claude-sonnet-5-5")
            resp4(12, "2026-11-08T12-20-04", 47000)      # another model, 47k
            req4(13, "2026-11-08T12-25-00", "claude-opus-5-5", sub=True)
            resp4(13, "2026-11-08T12-25-04", 30000)      # flagged sub-agent, same model, 30k
            buf = io.StringIO()
            per_session(d4, "2026-11-08T12-00-00", "2026-11-08T13-00-00", min_req=1, out=buf)
            txt = buf.getvalue()
            assert "floor= 125000" in txt, txt    # NOT 47000 nor 30000: the mutant dies here
            assert "peak= 125000" in txt, txt
            assert "req=   11 minor=1 sub=1" in txt, txt
            assert "sessions_saturated=1" in txt, txt
            # #1688: the TOTAL's denominators are the WINDOW's. The Sonnet turn
            # (47000) and the flagged Opus turn (30000) were paid in it, so the
            # window holds 11 x 125000 + 77000; the rows' own traffic stops at the
            # dominant model's 11 x 125000. A sum taken after the filter prints
            # 1375000 as the window and dies here.
            assert "window_prompt=1452000 window_output=65 " in txt, txt
            assert "dominant_prompt=1375000 dominant_output=55 " in txt, txt
    print("self-test OK")


def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("captures", nargs="?")
    ap.add_argument("since", nargs="?", help="capture timestamp, e.g. 2026-11-05T08-00-00")
    ap.add_argument("until", nargs="?")
    ap.add_argument("--denominator", action="store_true", help="also total every request of the window per served lane")
    ap.add_argument("--per-session", action="store_true",
                    help="per session: compaction rate, what each compaction pays, and the floor it re-installs")
    ap.add_argument("--min-req", type=int, default=30,
                    help="requests a session needs before it can be flagged THRASH (default: %(default)s)")
    ap.add_argument("--self-test", "--selftest", action="store_true", dest="self_test",
                    help="run the synthetic pins (--selftest is the alias #1410 calls)")
    args = ap.parse_args()
    if args.self_test:
        self_test()
        return
    if not (args.captures and args.since and args.until):
        ap.error("captures, since and until are required")
    if not os.path.isdir(args.captures):
        # A capture dir that is not there is a READ failure, not a crash: the
        # sibling #1372 exits 2 on one line (#1433 CR).
        print(f"[compaction-census] ERROR: could not read captures: {args.captures}", file=sys.stderr)
        return 2
    if args.per_session:
        per_session(args.captures, args.since, args.until, args.min_req)
        return 0
    census(args.captures, args.since, args.until, args.denominator)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
