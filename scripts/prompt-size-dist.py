#!/usr/bin/env python3
r"""Prompt-size distribution per role and machine, from the hub's capture files.

Claudish #116 (allocation map) / #565 (context admission): the question "how big
are the requests this role actually sends" has to be answered from the REQUEST,
not from anything the proxy logged. Every capture under `--captures` is a JSON
envelope whose `body` is the prompt as the client sent it:

    {ts, src, machine, model, pid, device_id8, entrypoint, workload, hops,
     body: {model, messages, system, tools, metadata, max_tokens, ...}}

Prompt size = serialized `body` bytes = what the engine admits. Token estimate =
bytes / --bpt, with 3.75 the measured p50 bytes-per-token on the local engine
(1111-response sample, 2026-10; range 3.75-4.5 across providers — quote the band,
never a single token figure, when the number drives a decision).

THE `~tok` LINE IS A TRIAGE FIGURE, NOT A CONTEXT SIZE
------------------------------------------------------
bytes / bpt ranks who overflows; it is only as good as the bytes-per-token of
the body it divides. Ordinary prose measures 3.75-4.5; a body that carries one
big tool result measures far fewer tokens per byte. Measured 2026-12-04, window
20:57->22:07Z, myia-po-2027, session 2bc6ea64: 94 requests of 3.1-3.9 MB, each
re-sending the SAME 3,001,299-byte tool_result in its history. This instrument
answered `p50=173.3k p90=963.8k max=1042.1k`, 19 % of the fleet above 330k; the
response captures were billed 153,004-266,354 prompt tokens (p50 230,096), i.e.
**15.01 bytes per billed token** — a "~1 Mt context" that did not exist (#1447).
Quote the `~tok` line as a rank, never as the size of a context.

`--with-usage` prints the BILLED prompt size next to the estimate, for the same
selection. It joins each request to its response capture the way
`compaction-census.py` does — on the `(pid, reqN)` pair, the first response
ENDING at or after the request within 30 min, never on the `reqN` ordinal alone
(that ordinal restarts with the container: see the paragraph below) — and reads
`input_tokens + cache_read_input_tokens + cache_creation_input_tokens` from the
`message_start` usage merged with the terminal `message_delta` (the delta wins).
A request whose response is absent is COUNTED as such, never guessed. The
default output is unchanged apart from one legend line.

WHY THIS INSTRUMENT EXISTS AS A SEPARATE, CAPTURE-ONLY TOOL
-----------------------------------------------------------
It is deliberately free of any `[Request]` -> `reqN` ordinal join. `reqN` is a
PER-PROCESS counter in the proxy: it restarts at 1 with the container process, so
an ordinal join spanning a container restart silently shifts every index and
returns pure noise — measured 2026-10-25, where a 24 h join across
`State.StartedAt = 2026-10-25T00:58:53Z` produced a false "33 % of haiku requests
have no `[ttft]`" (real figure on one process: 0.3 %) and a false served-model
split. Sizes come from the captures, which are per-request files: no ordinal, no
restart sensitivity. If you need SERVED attribution, anchor the log window at the
container start and assert `max(reqN) == count([Request])` before publishing — and
NOT on a relay seat: since 2026-11-25 a RELAYED request takes a request number too
(relay.ts `assignRequestNumber`, so its `[ttft]` line keys to its own request)
while emitting no `[Request]` line, so `max(reqN)` there counts committed forwards
(plus any locally served turn) and never equals `count([Request])` — that assertion
refuses by design.

Usage:
    python scripts/prompt-size-dist.py                          # all roles, all time
    python scripts/prompt-size-dist.py --role haiku             # one role family
    python scripts/prompt-size-dist.py --role haiku \
        --since 2026-10-26T09:00 --until 2026-10-26T11:00        # the vllm window
    python scripts/prompt-size-dist.py --role haiku --per-machine
    python scripts/prompt-size-dist.py --bpt 4.0 --captures /captures
    python scripts/prompt-size-dist.py --with-usage          # billed size beside ~tok

Windows are compared on the capture `ts` string's first 16 chars, i.e. they are
MINUTE-wide: `2026-10-26T09:00` and `2026-10-26T09:00:00Z` are the same bound, and
`--until` is exclusive at the minute. Accepted spellings: `YYYY-MM-DD` (midnight),
`YYYY-MM-DDTHH`, `YYYY-MM-DDTHH:MM`, and the same with seconds / a fraction and an
optional `Z`, in colons or in the captures' own dashes. Sub-minute digits are read
as their minute, and that reading is printed once on stderr.

A BOUND IS UNDERSTOOD OR THE RUN REFUSES. One that matches none of those spellings
raises with a message instead of being dropped: `--since 2026-10-26` (date only)
used to normalise to None, so the run went UNBOUNDED and answered on the whole
corpus while the caller believed the window applied (measured 2026-11-27: 4 of 4
captures selected where 3 were asked, the window echoed as `- .. (now]`). The
date-only and date-hour spellings now resolve (midnight, the hour); an impossible
date refuses instead of selecting nothing.

WINDOW FILTERING HAPPENS ON THE FILENAME
---------------------------------------
The request timestamp is IN the filename, so a windowed run never opens an
out-of-window file — the difference between ~1 s and several minutes on a
directory holding tens of thousands of loose captures:

    req-<pid>-<reqN>-<YYYY-MM-DD>T<HH-MM-SS-mmm>Z-<src>.json

Regex trap (same one lane-matrix.py hit, keep it): the time segment carries a
MILLISECOND field, so its seconds part is `[\\d-]+`, never `\\d{2}-\\d{2}`. A
stricter pattern silently matches nothing and every window comes back empty.

THE ENVELOPE `ts` IS NOT ISO-8601
---------------------------------
`doc["ts"]` is written in the SAME dash form as the filename —
`2026-10-25T18-00-00-204Z`, not `18:00:00.204Z`. Comparing its first 16 chars
against a `YYYY-MM-DDTHH:MM` window therefore compares `18-00` to `18:00`, and
since `-` (0x2D) sorts before `:` (0x3A) every file falls BELOW `--since`: a
windowed run reports "all captures out of window" and zero requests, silently.
Measured 2026-10-25, and only because a fixture written in colon form passed while
the real corpus returned nothing. `norm_ts()` accepts both forms for that reason.
The filename stays the pre-filter; the envelope stays authoritative.
"""

import argparse
import collections
import json
import os
import re
import sys
from datetime import datetime

DEFAULT_CAPTURES = os.environ.get("CLAUDISH_CAPTURE_HOST_DIR") or r"D:\claudish-captures"
DEFAULT_BPT = 3.75

BANDS = [
    (0, 50_000, "<50k"),
    (50_000, 100_000, "50-100k"),
    (100_000, 200_000, "100-200k"),
    (200_000, 330_000, "200-330k"),
    (330_000, 1_000_000_000, ">330k"),
]

# `req-<pid>-<reqN>-<YYYY-MM-DD>T<HH-MM-SS-mmm>Z-<src>.json` — milliseconds in the
# time segment, hence `[\d-]+` for seconds (see module docstring).
TS_IN_NAME = re.compile(r"(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})")

# The response join (#1447). `req-<pid>-<reqN>-<stamp>Z-<src>.json` carries the
# request's own number; `resp-<pid>-r<reqN>-<end>-<ms>Z-<lane>.sse` carries the
# same pair on the response. The key is the PAIR: reqN is a per-process counter
# that restarts with the container, so an ordinal-only join shifts every index.
REQ_NAME = re.compile(r"^req-(\d+)-(\d+)-(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2})")
RESP_NAME = re.compile(r"^resp-(\d+)-r(\d+)-(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2})")
JOIN_WINDOW_S = 1800     # same window as compaction-census.py: the request's own response

# One line, printed once: the estimate ranks, it does not size a context.
TRIAGE_NOTE = ("~tok = bytes / bpt: a TRIAGE figure -- it ranks who overflows, it is NOT"
               " a billed context size; a body heavy in whitespace/repetition measures"
               " ~15 o/token, not 3.75 (#1447)")

# The envelope's requested model sits in the first few hundred bytes; the body can
# be megabytes. Reading only the head lets the role filter run BEFORE the parse —
# see HEAD_BYTES.
HEAD_BYTES = 2048
HEAD_MODEL = re.compile(r'"model"\s*:\s*"([^"]*)"')


# Accepts BOTH the dash form the captures actually use (`2026-10-25T18-00-00-204Z`)
# and ISO colons (`2026-10-25T18:00:00.204Z`), on the filename and on the CLI alike.
TS_KEY = re.compile(r"^(\d{4}-\d{2}-\d{2})T(\d{2})[-:](\d{2})")


def norm_ts(value):
    """Normalize any timestamp spelling to the 16-char `YYYY-MM-DDTHH:MM` key."""
    if not value:
        return None
    m = TS_KEY.match(value.strip())
    return f"{m.group(1)}T{m.group(2)}:{m.group(3)}" if m else None


# Accepted CLI bound spellings, each resolved to the minute key the window
# compares (module docstring: a bound is UNDERSTOOD or the run refuses).
BOUND_RE = re.compile(
    r"^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2})(?:[-:](\d{2})(?:[-:](\d{2})(?:[.-](\d+))?)?)?)?Z?$")


def bound_key(text, flag):
    """`--since`/`--until` -> minute key; SystemExit when it cannot be read.

    Every spelling the window read before keeps its key. The date-only and
    date-hour spellings resolve now instead of becoming None — a None bound
    bounded nothing, silently. Sub-minute digits keep their documented reading
    (the minute), but the reading is no longer tacit: one stderr line names it.
    """
    if not text:
        return None
    m = BOUND_RE.match(text.strip())
    if not m:
        raise SystemExit(
            f"{flag} {text!r}: expected YYYY-MM-DD, YYYY-MM-DDTHH or "
            "YYYY-MM-DDTHH:MM (optional Z; the window is minute-wide)")
    date, hh, mm, ss, frac = m.groups()
    hh, mm = hh or "00", mm or "00"
    key = f"{date}T{hh}:{mm}"
    try:
        datetime.strptime(key, "%Y-%m-%dT%H:%M")
    except ValueError:
        raise SystemExit(f"{flag} {text!r}: not a calendar date/time")
    if (ss and ss != "00") or (frac and int(frac) != 0):
        print(f"note: {flag} {text.strip()!r} carries sub-minute digits; "
              f"the window is minute-wide and reads it as {key}", file=sys.stderr)
    return key


def name_ts(name):
    """Window key read from the filename, or None when the name carries no stamp."""
    m = TS_IN_NAME.search(name)
    return f"{m.group(1)}T{m.group(2)}:{m.group(3)}" if m else None


def head_model(path):
    """Requested model read from the envelope head, or None when absent/unreadable.

    Used ONLY as a pre-filter: a None falls through to the full parse, so a file
    whose head is truncated is still counted by the authoritative envelope path.
    """
    try:
        with open(path, "r", encoding="utf-8", errors="replace") as f:
            head = f.read(HEAD_BYTES)
    except OSError:
        return None
    m = HEAD_MODEL.search(head)
    return m.group(1) if m else None



def _dash_ts(s):
    """`2026-10-26T09-00-10` (the captures' own stamp form) -> datetime."""
    return datetime.strptime(s, "%Y-%m-%dT%H-%M-%S")


def resp_usage(path):
    """message_start usage merged with the terminal message_delta usage (the delta wins).

    Same reading as compaction-census.py: the three input counters ship together
    on the terminal message_delta, and a delta that omits one leaves the start's
    value in place. Returns None when the file cannot be read.
    """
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


def billed_prompt(usage):
    """The prompt tokens a request was actually billed: fresh + cache read + cache write."""
    if not usage:
        return None
    return ((usage.get("input_tokens") or 0)
            + (usage.get("cache_read_input_tokens") or 0)
            + (usage.get("cache_creation_input_tokens") or 0))


def pick(resps, pid, n, req_ts):
    """First response with the same (pid, reqN) ENDING at or after the request, in window.

    PID and reqN can both repeat after a restart (PID is 1 in each container).
    The end-time and 30-minute bounds exclude later responses outside that window;
    a later life within the window can still pair with the earlier request.
    """
    best = None
    for end, path in resps.get((pid, n), ()):
        if end >= req_ts:
            try:
                gap = (_dash_ts(end) - _dash_ts(req_ts)).total_seconds()
            except ValueError:
                continue
            if 0 <= gap <= JOIN_WINDOW_S and (best is None or end < best[0]):
                best = (end, path)
    return best[1] if best else None


def pct(vals, p):
    vals = sorted(vals)
    if not vals:
        return 0
    k = max(0, min(len(vals) - 1, int(round(p / 100 * (len(vals) - 1)))))
    return vals[k]


def report(title, vals, bpt, billed=None):
    n = len(vals)
    if not n:
        print(f"\n== {title}: n=0 ==")
        return
    toks = [v / bpt for v in vals]
    print(f"\n== {title}: n={n} ==")
    print(
        f"  bytes  p50={pct(vals, 50) / 1024:8.0f}K  p90={pct(vals, 90) / 1024:8.0f}K"
        f"  p99={pct(vals, 99) / 1024:8.0f}K  max={max(vals) / 1024:8.0f}K"
    )
    print(
        f"  ~tok   p50={pct(toks, 50) / 1000:8.1f}k  p90={pct(toks, 90) / 1000:8.1f}k"
        f"  p99={pct(toks, 99) / 1000:8.1f}k  max={max(toks) / 1000:8.1f}k"
    )
    cells = []
    for lo, hi, lab in BANDS:
        c = sum(1 for t in toks if lo <= t < hi)
        cells.append(f"{lab}: {c} ({100 * c // n}%)")
    print("  bands ~tok: " + " · ".join(cells))
    if billed is not None:
        paired = [(v, b) for v, b in zip(vals, billed) if b is not None and b > 0]
        unpriced = sum(b == 0 for b in billed)
        no_response = sum(b is None for b in billed)
        if not paired:
            if not unpriced:
                print(f"  billed: no response paired ({n} requests)   (unpriced 0, no-response {no_response})")
            else:
                print(f"  billed: no priced response   (unpriced {unpriced}, no-response {no_response})")
            return
        bt = [b for _, b in paired]
        print(
            f"  billed p50={pct(bt, 50):8d}  p90={pct(bt, 90):8d}"
            f"  p99={pct(bt, 99):8d}  max={max(bt):8d}"
            f"   (unpriced {unpriced}, no-response {no_response})"
        )
        ratio = [v / b for v, b in paired]
        print(
            f"  o/tok  p50={pct(ratio, 50):5.2f}  p90={pct(ratio, 90):5.2f}"
            f"  max={max(ratio):5.2f}   bytes per BILLED prompt token"
        )


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--captures", default=DEFAULT_CAPTURES,
                    help=f"capture directory (default: {DEFAULT_CAPTURES})")
    ap.add_argument("--role", default=None,
                    help="substring match on the requested model (role alias or family), e.g. haiku")
    ap.add_argument("--since", default=None,
                    help="inclusive lower bound, e.g. 2026-10-26T09:00 (minute-wide, optional Z); "
                         "an unreadable spelling refuses the run")
    ap.add_argument("--until", default=None, help="exclusive upper bound, same spellings")
    ap.add_argument("--bpt", type=float, default=DEFAULT_BPT,
                    help=f"bytes per token (default {DEFAULT_BPT})")
    ap.add_argument("--per-machine", action="store_true",
                    help="per-machine distributions and cron/interactive split")
    ap.add_argument("--top", type=int, default=12, help="max machines listed (default 12)")
    ap.add_argument("--with-usage", action="store_true",
                    help="print the BILLED prompt size beside the ~tok estimate, from the "
                         "response captures joined on (pid, reqN) (#1447)")
    args = ap.parse_args(argv)

    since, until = bound_key(args.since, "--since"), bound_key(args.until, "--until")
    if not os.path.isdir(args.captures):
        print(f"capture directory not found: {args.captures}", file=sys.stderr)
        return 2

    samples = []          # (machine, workload, requested model, body bytes, billed or None)
    n_files = n_unreadable = n_no_ts = n_out_of_window = n_ts_mismatch = 0
    n_out_of_role = 0
    spellings = collections.Counter()
    resps = {}            # (pid, reqN) -> [(end stamp, path)], only under --with-usage

    if args.with_usage:
        # Pass 1 indexes every response BEFORE any request is read: directory
        # order is arbitrary, and a response is listed after its request as
        # often as before it. A response file is never counted as a capture.
        with os.scandir(args.captures) as it:
            for entry in it:
                m = RESP_NAME.match(entry.name)
                if m:
                    resps.setdefault((m.group(1), int(m.group(2))), []).append(
                        (m.group(3), entry.path))

    with os.scandir(args.captures) as it:     # scandir: 33k+ loose files, no shell glob
        for entry in it:
            name = entry.name
            if not (name.startswith("req-") and name.endswith(".json")):
                continue
            n_files += 1
            # Pre-filter on the filename so a windowed run opens almost nothing.
            nkey = name_ts(name)
            if since or until:
                if nkey is None:
                    n_no_ts += 1          # fall through: the envelope decides
                elif (since and nkey < since) or (until and nkey >= until):
                    n_out_of_window += 1
                    continue
            # Head pre-filter: drop another role's file BEFORE parsing megabytes of
            # body. The metric is untouched — every surviving file still goes
            # through the same json.load + body measurement below.
            if args.role:
                hmodel = head_model(entry.path)
                if hmodel is not None and args.role.lower() not in hmodel.lower():
                    n_out_of_role += 1
                    continue
            try:
                with open(entry.path, "r", encoding="utf-8", errors="replace") as f:
                    doc = json.load(f)
            except Exception:
                n_unreadable += 1
                continue
            key = norm_ts(doc.get("ts"))
            if not key:
                n_no_ts += 1
                continue
            if (since and key < since) or (until and key >= until):
                n_out_of_window += 1
                continue
            if nkey and nkey != key:
                n_ts_mismatch += 1
            model = doc.get("model") or (doc.get("body") or {}).get("model") or ""
            if args.role and args.role.lower() not in model.lower():
                continue
            body = doc.get("body") or {}
            size = len(json.dumps(body, ensure_ascii=False).encode("utf-8", "replace"))
            billed = None
            if args.with_usage:
                # PID and reqN can repeat on restart (PID 1 in each life).
                # End >= request and the 30-minute bound constrain the join;
                # a later life within that window can still pair. No response
                # is None; a paired response without usable usage is unpriced.
                m = REQ_NAME.match(name)
                if m:
                    rp = pick(resps, m.group(1), int(m.group(2)), m.group(3))
                    if rp:
                        billed = billed_prompt(resp_usage(rp)) or 0
            samples.append((doc.get("machine") or "?", doc.get("workload") or "?",
                            model, size, billed))
            spellings[model] += 1

    window = f"{since or '-'} .. {until or '(now]'}"
    role = args.role or "(all roles)"
    print(f"captures scanned: {n_files}  (out of window {n_out_of_window},"
          f" unreadable {n_unreadable}, no ts {n_no_ts})")
    if n_out_of_role:
        print(f"  pre-filtered by role from the file head: {n_out_of_role}")
    if n_ts_mismatch:
        print(f"  WARN filename/envelope timestamp disagreements: {n_ts_mismatch}"
              f" (envelope used)")
    print(f"role: {role}   window: {window}   bpt: {args.bpt}")
    print(f"  {TRIAGE_NOTE}")
    print(f"requests selected: {len(samples)}")

    if not samples:
        return 0

    by_machine = collections.Counter((m, w) for m, w, _, _, _ in samples)
    print("\n-- volume machine x workload --")
    for (m, w), c in sorted(by_machine.items(), key=lambda kv: -kv[1])[:args.top]:
        print(f"  {m:16s} {w:12s} {c:6d}")

    if args.per_machine:
        print("\n-- per-machine distribution --")
        machines = [m for m, _ in collections.Counter(
            m for m, _, _, _, _ in samples).most_common(args.top)]
        for m in machines:
            rows = [(s, b) for mm, _, _, s, b in samples if mm == m]
            vals = [s for s, _ in rows]
            report(m, vals, args.bpt,
                   [b for _, b in rows] if args.with_usage else None)
            cron = [s for mm, w, _, s, _ in samples if mm == m and w == "cron"]
            inter = [s for mm, w, _, s, _ in samples if mm == m and w != "cron"]
            for lab, sub in (("cron", cron), ("intr", inter)):
                if sub:
                    toks = [v / args.bpt for v in sub]
                    print(f"    {lab} n={len(sub):5d} ~tok p50={pct(toks, 50) / 1000:6.1f}k"
                          f" p90={pct(toks, 90) / 1000:6.1f}k max={max(toks) / 1000:6.1f}k")

    report(f"FLEET {role}", [s for _, _, _, s, _ in samples], args.bpt,
           [b for _, _, _, _, b in samples] if args.with_usage else None)

    print("\n-- requested model spellings --")
    for mo, c in spellings.most_common(10):
        print(f"  {mo:30s} {c:6d}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
