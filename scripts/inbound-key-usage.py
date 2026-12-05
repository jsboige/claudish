#!/usr/bin/env python
"""Traffic and token usage per scoped inbound key, from the hub's capture pairs.

Why this exists
---------------
A consumer who needs an Anthropic/OpenAI key gets a scoped `inboundKey` from
claudish, never the raw PAYG key (vault doctrine 06/11). The budget for those
keys is a fixed monthly provider credit (user 01/12), so two questions come
back every cycle:

  1. who spends, on which model: requests and tokens per key x model;
  2. is "haiku wherever possible" applied: the haiku share per key.

The money itself is read on the provider console (per API key). This script
carries NO price table on purpose: a price written here would age silently,
and a dollar figure is only as good as the table behind it. It reports the
four token counters the provider bills on, so the console figure can be
explained, never replaced.

Where the data sits
-------------------
    req-<pid>-<N>-<ts>-<src>.json     envelope: ts, src, machine, inbound_key, model
    resp-<pid>-r<N>-<ts>-<fmt>-<served>.sse   the served stream: usage counters

`inbound_key` is written by request-logger.ts (#400) only for a request
authenticated by a scoped key; it is a key NAME, never a key value. Pairing
follows payg-by-role.py (#41/#48): the key is (pid, int(N)) on BOTH sides and
the response time must fall inside [req_ts, req_ts + MAX_STREAM_S]; anything
else is UNMATCHED, never guessed. One `os.scandir` pass, no glob, no
per-entry stat.

The counter is the trap (#1442). BOTH writers pad to FOUR
(`request-logger.ts:238`, `response-capture.ts:134`): the request file carries
"0087" and the response file carries "r0087". This script's request side kept
the RAW string ("0087") while its response side stripped the zeros ("87"), so
the two halves of a pair met only from N >= 1000 — every process start hid
its first 999 requests. Measured 04/12 on the hub's last 24 h: 2 997 requests
with N < 1000 out of 88 572 (3.4 %), exactly 3 x 999 for the 3 counter
starts of the window. The key is now (pid, int(N)) on both sides, and the
zero-padded class is reported (paired of total) so the reader sees it
measured instead of assumed.

The `responses` lane (the OpenAI Responses API) is a shape the hub writes
and this script's alternation did NOT accept: measured 04/12 on the live
capture dir, 3 857 response files (`responses-gpt-6-luna.sse` and friends)
were invisible to the pairing. A lane absent from the alternation is not a
quiet lane, it is an unmeasured one — and an unmeasured lane reads as a
clean one.

Usage
-----
  python -I scripts/inbound-key-usage.py                 # last 24 h, all keys
  python -I scripts/inbound-key-usage.py --hours 168     # one week
  python -I scripts/inbound-key-usage.py --key coursia-nb --json
  python -I scripts/inbound-key-usage.py --selftest

Exit: 0 ok (zero scoped traffic among scanned captures is valid), 2 when no
request captures were found, the capture dir is unreadable, or selftest fails.
"""
from __future__ import annotations

import argparse
import json
import os
import re
import sys
import tempfile
import time
from collections import Counter, defaultdict
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone

MAX_STREAM_S = 300
# The envelope (ts, src, machine, inbound_key, model) precedes `lane` and
# `body`: 1 KiB holds it. The cost of a run is one open per request in the
# window, not the bytes read — keep the window to what the question needs.
HEAD_BYTES = 1024
RESP_HEAD = 16384
RESP_TAIL = 65536

TS_PAT = r"\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z"
TS_RE = re.compile(r"^(\d{4})-(\d{2})-(\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z$")
REQ_RE = re.compile(r"^req-(\d+)-(\d+)-(" + TS_PAT + r")-(.+)\.json$")
# Longer formats first: `openai-responses` must win over `openai`.
# `responses` (the OpenAI Responses API) is a lane the hub writes: measured
# 04/12 on the live capture dir, 3 857 response files (`responses-gpt-6-luna`,
# `responses-gpt-6.1-*`, `responses-gpt-6.2-*`) were invisible to the pairing
# before it was added (#1442).
RESP_RE = re.compile(r"^resp-(\d+)-r(\d+)-(" + TS_PAT +
                     r")-(openai-responses|openai|anthropic|native|gemini|ollama|responses)-(.+)\.sse$")
_DECODER = json.JSONDecoder()
_WS = re.compile(r"[ \t\n\r]*")
COUNTERS = ("input_tokens", "cache_creation_input_tokens",
            "cache_read_input_tokens", "output_tokens")
COUNTER_RES = {c: re.compile(r'"' + c + r'"\s*:\s*(\d+)') for c in COUNTERS}


def parse_ts(s: str):
    m = TS_RE.match(s)
    if not m:
        return None
    y, mo, d, h, mi, se, ms = (int(g) for g in m.groups())
    return datetime(y, mo, d, h, mi, se, ms * 1000, tzinfo=timezone.utc).timestamp()


def envelope_fields(head: str) -> dict:
    """Top-level scalar fields of the capture envelope, in file order.

    The envelope is the first members of the request's JSON object (ts, src,
    machine, inbound_key, model, ...); the client's `body` and the relay
    `hops` come after it, as containers. The walk reads one top-level member
    at a time and STOPS at the first container value: whatever a client puts
    inside its body, nested at any depth, is never read as an envelope field.
    A regex over the raw head could not tell the two apart (review of #1343:
    an unscoped request whose body carried `{"inbound_key":"ghost-key"}` was
    attributed to `ghost-key`). A head cut inside a value ends the walk with
    what was read so far.
    """
    out = {}
    pos = _WS.match(head, 0).end()
    if not head.startswith("{", pos):
        return out
    pos += 1
    while True:
        pos = _WS.match(head, pos).end()
        if not head.startswith('"', pos):
            return out
        try:
            key, pos = _DECODER.raw_decode(head, pos)
        except ValueError:
            return out
        pos = _WS.match(head, pos).end()
        if not head.startswith(":", pos):
            return out
        pos = _WS.match(head, pos + 1).end()
        if head.startswith(("{", "["), pos):
            return out
        try:
            value, pos = _DECODER.raw_decode(head, pos)
        except ValueError:
            return out
        out.setdefault(key, value)
        pos = _WS.match(head, pos).end()
        if not head.startswith(",", pos):
            return out
        pos += 1


def read_envelope(path: str):
    """(inbound_key or None, requested model) from the request's envelope only."""
    try:
        with open(path, "rb") as f:
            head = f.read(HEAD_BYTES).decode("utf-8", "replace")
    except OSError:
        return None, ""
    env = envelope_fields(head)
    key = env.get("inbound_key")
    model = env.get("model")
    return (key if isinstance(key, str) and key else None), (model if isinstance(model, str) else "")


def read_usage(path: str):
    """Last value of each billed counter in the stream (the terminal one).

    Head + tail only: message_start carries the input counters near the top,
    message_delta the final output count near the end. A counter absent from
    both reads 0 and the file is counted in `usage_missing`.
    """
    try:
        size = os.path.getsize(path)
        with open(path, "rb") as f:
            if size <= RESP_HEAD + RESP_TAIL:
                text = f.read().decode("utf-8", "replace")
            else:
                head = f.read(RESP_HEAD)
                f.seek(size - RESP_TAIL)
                text = (head + b"\n" + f.read()).decode("utf-8", "replace")
    except OSError:
        return None
    out = {}
    for c, rx in COUNTER_RES.items():
        vals = rx.findall(text)
        out[c] = int(vals[-1]) if vals else 0
    return out


def is_haiku(model: str) -> bool:
    return "haiku" in model.lower()


def scan(captures: str, since_ts: float, until_ts: float, key_filter=None,
         max_reads: int = 50000):
    # The pairing key is (pid, int(N)) on BOTH sides. The counter is padded to
    # FOUR digits by both writers, so the request file says "0087" and the
    # response file says "r0087": the old join kept the raw string on the
    # request side and stripped the zeros on the response side, and the two
    # halves of a pair met only from N >= 1000 (every process start hid its
    # first 999 requests — measured 04/12, see the docstring). The pid is in
    # the key because two processes count from 1 and would otherwise share a
    # counter (#48).
    reqs = defaultdict(list)   # (pid, N) -> [(ts, path, raw_n)]
    resps = defaultdict(list)  # (pid, N) -> [(ts, served, path)]
    try:
        entries = os.scandir(captures)
    except OSError as e:
        print(f"capture dir unreadable: {captures} ({e.strerror or e}) "
              f"— nothing was measured", file=sys.stderr)
        raise SystemExit(2)
    with entries:
        for entry in entries:
            name = entry.name
            if name.startswith("req-"):
                m = REQ_RE.match(name)
                if not m:
                    continue
                ts = parse_ts(m.group(3))
                if ts is None or ts < since_ts or ts > until_ts:
                    continue
                reqs[int(m.group(1)), int(m.group(2))].append((ts, entry.path, m.group(2)))
            elif name.startswith("resp-"):
                m = RESP_RE.match(name)
                if not m:
                    continue
                ts = parse_ts(m.group(3))
                if ts is None or ts < since_ts or ts > until_ts + MAX_STREAM_S:
                    continue
                resps[int(m.group(1)), int(m.group(2))].append((ts, m.group(5), entry.path))
    stats = Counter(requests=sum(len(v) for v in reqs.values()))
    all_ts = [ts for items in reqs.values() for ts, _, _ in items]
    # The live dir only holds what the nightly compaction has not archived yet:
    # the window asked for is not the window covered, so the covered one is said.
    stats["first_seen"] = iso(min(all_ts)) if all_ts else None
    stats["last_seen"] = iso(max(all_ts)) if all_ts else None
    todo = [(pair_key, ts, path, raw) for pair_key, items in reqs.items()
            for ts, path, raw in items]
    todo.sort(key=lambda t: t[1])
    if len(todo) > max_reads:
        stats["capped"] = len(todo) - max_reads
        todo = todo[-max_reads:]   # keep the most recent, report the rest
    # One open per request is the whole cost (I/O wait, ~30 ms each measured on
    # the hub's capture dir); the opens are independent, so they overlap.
    with ThreadPoolExecutor(max_workers=16) as pool:
        envelopes = list(pool.map(lambda t: read_envelope(t[2]), todo))
    rows = []
    for (pair_key, ts, _path, raw_n), (key, model) in zip(todo, envelopes):
        if key is None or (key_filter and key != key_filter):
            continue
        stats["scoped"] += 1
        # The class the old join hid: a zero-padded counter (N < 1000). It is
        # counted and reported, so the reader sees it measured, not assumed.
        padded = raw_n != str(int(raw_n))
        if padded:
            stats["padded"] += 1
        ok = [c for c in sorted(resps.get(pair_key, [])) if ts <= c[0] <= ts + MAX_STREAM_S]
        if len(ok) != 1:
            stats["unmatched" if not ok else "ambiguous"] += 1
            rows.append((key, model, None, None))
            continue
        if padded:
            stats["padded_paired"] += 1
        usage = read_usage(ok[0][2])
        if usage is None or not any(usage.values()):
            stats["usage_missing"] += 1
        rows.append((key, model, ok[0][1], usage))
    return rows, dict(stats)


def aggregate(rows):
    keys = {}
    for key, model, served, usage in rows:
        k = keys.setdefault(key, {"requests": 0, "haiku_requests": 0,
                                  "models": {}, "served": Counter()})
        k["requests"] += 1
        if is_haiku(model):
            k["haiku_requests"] += 1
        m = k["models"].setdefault(model, {"requests": 0, "paired": 0,
                                           **{c: 0 for c in COUNTERS}})
        m["requests"] += 1
        if served is not None:
            k["served"][served] += 1
        if usage:
            m["paired"] += 1
            for c in COUNTERS:
                m[c] += usage[c]
    for k in keys.values():
        out_all = sum(m["output_tokens"] for m in k["models"].values())
        out_h = sum(m["output_tokens"] for mod, m in k["models"].items() if is_haiku(mod))
        k["haiku_share_requests"] = round(k["haiku_requests"] / k["requests"], 3) if k["requests"] else None
        k["haiku_share_output"] = round(out_h / out_all, 3) if out_all else None
        k["served"] = dict(k["served"])
    return keys


def iso(ts: float) -> str:
    return datetime.fromtimestamp(ts, tz=timezone.utc).strftime("%Y-%m-%dT%H:%MZ")


def render(keys, stats, since_ts, until_ts) -> str:
    lines = [f"window {iso(since_ts)} -> {iso(until_ts)} | covered "
             f"{stats.get('first_seen')} -> {stats.get('last_seen')} (live dir only; "
             f"older days sit in the nightly archives) | requests scanned "
             f"{stats.get('requests', 0)}, scoped {stats.get('scoped', 0)}, "
             f"unmatched {stats.get('unmatched', 0)}, ambiguous {stats.get('ambiguous', 0)}, "
             f"usage_missing {stats.get('usage_missing', 0)}, capped {stats.get('capped', 0)}, "
             f"zero-padded counter paired {stats.get('padded_paired', 0)} "
             f"of {stats.get('padded', 0)}"]
    if not stats.get('requests', 0):
        lines.append("window not measured: no request captures in the window")
        return "\n".join(lines)
    if not keys:
        lines.append("no scoped-key traffic among scanned captures (a measured zero, not a gap)")
        return "\n".join(lines)
    for name in sorted(keys):
        k = keys[name]
        hs = k["haiku_share_requests"]
        ho = k["haiku_share_output"]
        lines.append(f"key {name}: {k['requests']} req | haiku share "
                     f"{'n/a' if hs is None else f'{hs:.0%}'} of requests, "
                     f"{'n/a' if ho is None else f'{ho:.0%}'} of output tokens")
        for mod in sorted(k["models"], key=lambda x: -k["models"][x]["requests"]):
            m = k["models"][mod]
            lines.append(f"  {mod:<44} req {m['requests']:>5} paired {m['paired']:>5} | "
                         f"in {m['input_tokens']:>10} cw {m['cache_creation_input_tokens']:>10} "
                         f"cr {m['cache_read_input_tokens']:>11} out {m['output_tokens']:>9}")
    return "\n".join(lines)


def selftest() -> int:
    with tempfile.TemporaryDirectory() as d:
        def w(name, body):
            with open(os.path.join(d, name), "w", encoding="utf-8") as f:
                f.write(body)
        t = "2026-12-01T10-00-00-000Z"
        t2 = "2026-12-01T10-00-05-000Z"
        t3 = "2026-12-01T10-00-10-000Z"
        t4 = "2026-12-01T10-05-01-000Z"   # t + 301 s: past MAX_STREAM_S
        env = '{"ts":"x","src":"direct","machine":"m",%s"model":"%s","body":{}}'
        sse = ('event: message_start\ndata: {"usage":{"input_tokens":100,'
               '"cache_creation_input_tokens":10,"cache_read_input_tokens":1000,'
               '"output_tokens":1}}\n\nevent: message_delta\ndata: {"usage":'
               '{"output_tokens":%d}}\n\n')
        # 1. scoped haiku, paired
        w(f"req-1-1-{t}-direct.json", env % ('"inbound_key":"ka",', "anthropic-payg-coursia@claude-haiku-5-5"))
        w(f"resp-1-r1-{t2}-anthropic-claude-haiku-5-5.sse", sse % 50)
        # 2. scoped sonnet, paired
        w(f"req-1-2-{t}-direct.json", env % ('"inbound_key":"ka",', "anthropic-payg-coursia@claude-sonnet-5-5"))
        w(f"resp-1-r2-{t2}-anthropic-claude-sonnet-5-5.sse", sse % 150)
        # 3. unscoped request: ignored
        w(f"req-1-3-{t}-direct.json", env % ("", "claude-sonnet-5-5"))
        w(f"resp-1-r3-{t2}-native-claude-sonnet-5-5.sse", sse % 999)
        # 4. scoped, no response: unmatched, still counted as a request
        w(f"req-1-4-{t}-direct.json", env % ('"inbound_key":"kb",', "oai-payg@gpt-6-luna"))
        # 5. UNSCOPED request whose client body nests an `inbound_key` (review
        #    of #1343): the envelope has none, so the request stays unscoped.
        w(f"req-1-5-{t}-direct.json",
          '{"ts":"x","src":"direct","machine":"m","model":"claude-sonnet-5-5",'
          '"lane":"","body":{"metadata":{"inbound_key":"ghost-key"},'
          '"model":"ghost-model"}}')
        w(f"resp-1-r5-{t2}-native-claude-sonnet-5-5.sse", sse % 7)
        # 6. UNSCOPED request whose `machine` STRING carries the field's text:
        #    a string value is one member, never re-read as a field.
        w(f"req-1-6-{t}-direct.json", json.dumps(
            {"ts": "x", "src": "direct", "machine": 'm","inbound_key":"ghost-str',
             "model": "claude-sonnet-5-5", "body": {}}, separators=(",", ":")))
        # 7. SCOPED request whose body nests another key and another model:
        #    the envelope's own pair wins.
        w(f"req-1-7-{t}-direct.json",
          '{"ts":"x","src":"direct","machine":"m","inbound_key":"kc",'
          '"model":"oai-payg@gpt-6-luna","lane":"","body":{"inbound_key":"ghost-key",'
          '"model":"ghost-model"}}')
        w(f"resp-1-r7-{t2}-openai-responses-gpt-6-luna.sse", sse % 3)
        # 8-13 (#1442). From here the counter is written the way BOTH writers
        #    write it: padded to FOUR digits. The first seven use a bare "1".."7",
        #    a shape the hub never produces — and the shape on which the old
        #    join happened to work.
        # 8. zero-padded pair: the request says "0087", the response "r0087".
        #    The old join compared "0087" with "87": unmatched, usage lost.
        w(f"req-1-0087-{t}-direct.json", env % ('"inbound_key":"kp",', "anthropic-payg-coursia@claude-haiku-5-5"))
        w(f"resp-1-r0087-{t2}-anthropic-claude-haiku-5-5.sse", sse % 11)
        # 9. TWO responses for one request, both inside the window: ambiguous,
        #    never a pair — the first one is not "the" answer.
        w(f"req-1-0088-{t}-direct.json", env % ('"inbound_key":"kq",', "anthropic-payg-coursia@claude-sonnet-5-5"))
        w(f"resp-1-r0088-{t2}-anthropic-claude-sonnet-5-5.sse", sse % 12)
        w(f"resp-1-r0088-{t3}-anthropic-claude-sonnet-5-5.sse", sse % 13)
        # 10. a response PAST the window (t + 301 s): unmatched. The file is
        #     scanned (until + MAX_STREAM_S admits it) and still never paired.
        w(f"req-1-0089-{t}-direct.json", env % ('"inbound_key":"kr",', "anthropic-payg-coursia@claude-sonnet-5-5"))
        w(f"resp-1-r0089-{t4}-anthropic-claude-sonnet-5-5.sse", sse % 14)
        # 11. the `responses` lane (OpenAI Responses API): a shape the hub
        #     writes and the alternation did NOT accept.
        w(f"req-1-0090-{t}-direct.json", env % ('"inbound_key":"ks",', "oai-payg@gpt-6-luna"))
        w(f"resp-1-r0090-{t2}-responses-gpt-6-luna.sse", sse % 15)
        # 12. two processes at the same counter: the pid keeps them apart.
        w(f"req-1-0091-{t}-direct.json", env % ('"inbound_key":"kt",', "anthropic-payg-coursia@claude-haiku-5-5"))
        w(f"resp-1-r0091-{t2}-anthropic-claude-haiku-5-5.sse", sse % 16)
        w(f"req-2-0091-{t}-direct.json", env % ('"inbound_key":"ku",', "anthropic-payg-coursia@claude-haiku-5-5"))
        w(f"resp-2-r0091-{t2}-anthropic-claude-haiku-5-5.sse", sse % 17)
        # 13. a response under ANOTHER pid: never a pair, however close the clock.
        w(f"req-3-0092-{t}-direct.json", env % ('"inbound_key":"kv",', "anthropic-payg-coursia@claude-haiku-5-5"))
        w(f"resp-2-r0092-{t2}-anthropic-claude-haiku-5-5.sse", sse % 18)
        since = parse_ts(t) - 60
        until = parse_ts(t) + 60
        rows, stats = scan(d, since, until)
        keys = aggregate(rows)
        haiku = "anthropic-payg-coursia@claude-haiku-5-5"
        checks = [
            ("scoped count", stats.get("scoped") == 11),
            ("unmatched", stats.get("unmatched") == 3),
            ("unscoped ignored", set(keys) == {"ka", "kb", "kc", "kp", "kq", "kr",
                                               "ks", "kt", "ku", "kv"}),
            ("nested body key never attributed", "ghost-key" not in keys),
            ("string value never re-read as a field", "ghost-str" not in keys),
            ("envelope model wins over body model",
             set(keys.get("kc", {}).get("models", {})) == {"oai-payg@gpt-6-luna"}),
            ("ka requests", keys["ka"]["requests"] == 2),
            ("ka haiku share req", keys["ka"]["haiku_share_requests"] == 0.5),
            ("ka haiku share out", keys["ka"]["haiku_share_output"] == 0.25),
            ("terminal output kept", keys["ka"]["models"]["anthropic-payg-coursia@claude-haiku-5-5"]["output_tokens"] == 50),
            ("cache read summed", keys["ka"]["models"]["anthropic-payg-coursia@claude-sonnet-5-5"]["cache_read_input_tokens"] == 1000),
            ("kb unpaired", keys["kb"]["models"]["oai-payg@gpt-6-luna"]["paired"] == 0),
            ("filter", set(aggregate(scan(d, since, until, key_filter="kb")[0])) == {"kb"}),
            ("empty window", scan(d, until + 3600, until + 7200)[1].get("scoped", 0) == 0),
            ("coverage said", stats.get("first_seen") == "2026-12-01T10:00Z"),
            ("cap keeps recent", scan(d, since, until, max_reads=1)[1].get("capped") == 13),
            ("truncated head keeps what was read",
             envelope_fields('{"ts":"x","inbound_key":"kd","model":"claude-hai')
             == {"ts": "x", "inbound_key": "kd"}),
            ("not an object", envelope_fields('["inbound_key","x"]') == {}),
            # --- the pairing key and the lane alternation (#1442) ---
            ("zero-padded pair resolves",
             keys["kp"]["models"][haiku]["paired"] == 1
             and keys["kp"]["models"][haiku]["output_tokens"] == 11),
            ("zero-padded class counted",
             stats.get("padded") == 7 and stats.get("padded_paired") == 4),
            ("ambiguous is never a pair",
             stats.get("ambiguous") == 1 and keys["kq"]["models"]["anthropic-payg-coursia@claude-sonnet-5-5"]["paired"] == 0),
            ("past the window is unmatched",
             keys["kr"]["models"]["anthropic-payg-coursia@claude-sonnet-5-5"]["paired"] == 0),
            ("responses lane counted",
             keys["ks"]["models"]["oai-payg@gpt-6-luna"]["paired"] == 1
             and keys["ks"]["served"] == {"gpt-6-luna": 1}),
            ("pid keeps two counters apart",
             keys["kt"]["models"][haiku]["paired"] == 1 and keys["kt"]["served"] == {"claude-haiku-5-5": 1}
             and keys["ku"]["models"][haiku]["paired"] == 1 and keys["ku"]["served"] == {"claude-haiku-5-5": 1}
             and keys["ku"]["models"][haiku]["output_tokens"] == 17),
            ("a response of another pid never pairs",
             keys["kv"]["models"][haiku]["paired"] == 0),
            ("the padded class is said in the window line",
             "zero-padded counter paired 4 of 7" in render(keys, stats, since, until)),
        ]
        empty_rows, empty_stats = scan(d, until + 3600, until + 7200)
        checks.append(("empty window not measured", "not measured" in render(aggregate(empty_rows), empty_stats, since, until)
                       and "measured zero" not in render(aggregate(empty_rows), empty_stats, since, until)))
        checks.append(("covered unscoped is measured zero", "measured zero" in render({}, stats, since, until)))
        import subprocess
        with tempfile.TemporaryDirectory() as empty:
            for extra in ([], ["--json"]):
                result = subprocess.run([sys.executable, "-I", __file__, "--captures", empty, *extra],
                                        capture_output=True, text=True, check=False)
                checks.append((f"empty CLI exit {extra}", result.returncode == 2))
                if not extra:
                    checks.append(("empty CLI wording", "not measured" in result.stdout
                                   and "measured zero" not in result.stdout))
        bad = [n for n, ok in checks if not ok]
        print("selftest:", "OK" if not bad else "FAIL " + ", ".join(bad))
        return 0 if not bad else 2


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description="Traffic and tokens per scoped inbound key")
    ap.add_argument("--captures", default=r"D:/claudish-captures")
    ap.add_argument("--hours", type=float, default=24.0)
    ap.add_argument("--key", default=None, help="restrict to one inbound key name")
    ap.add_argument("--max-reads", type=int, default=50000,
                    help="bound on request heads read; overflow is reported as capped")
    ap.add_argument("--json", action="store_true")
    ap.add_argument("--selftest", action="store_true")
    a = ap.parse_args(argv)
    if a.selftest:
        return selftest()
    until = time.time()
    since = until - a.hours * 3600
    rows, stats = scan(a.captures, since, until, a.key, a.max_reads)
    keys = aggregate(rows)
    if a.json:
        print(json.dumps({"since": iso(since), "until": iso(until), "stats": stats,
                          "keys": keys}, indent=2, sort_keys=True))
    else:
        print(render(keys, stats, since, until))
    return 0 if stats.get("requests", 0) else 2


if __name__ == "__main__":
    sys.exit(main())
