#!/usr/bin/env python3
"""usage-backfill-captures.py — replay a day of hub captures as `usage-ledger/1` lines (#1699).

WHY THIS EXISTS

Every instrument that answers "who draws on which provider" re-pairs the hub
captures with a rule of its own (#116, measured 13/12): the requester is in
`req-*.json`, the provider that served is in the NAME of `resp-*.sse`, the
tokens are in its BODY. The proxy will write one line per upstream attempt
itself (grain A, #1697). Until it does — and for every day before it did —
this tool rebuilds that same line from the captures, with
`source: "backfill-captures"` and its limits declared next to the output, so
the store (grain B, #1698) ingests a backfilled day and a live day through
one reader.

A line is one `resp-*.sse`: an upstream attempt that reached a stream parser.
A refusal answered BEFORE the parser leaves no `resp-*`, so a backfilled day
has no `upstream_error` attempt of that kind — the first limit the header
declares.

PAIRING (the rule measured on the hub corpus, 13/12)

* Names: `req-<pid>-<N>-<ts>-<src>.json`, `resp-<pid>-r<N>-<ts>-<label>-
  <model>.sse`. `N` restarts at every process life and `pid` is 1 in every
  container life, so a counter alone names nothing.
* A response pairs with the request of the same `(pid, N)` whose timestamp
  is the most recent at or before its own — the response's is the end of the
  stream, the request's its arrival.
* Two lives are told apart by the instanceId: the request's `instanceId`
  field and the response's `# instance=` line (#662) must be equal, or the
  pair is REJECTED and counted. Without the check, the response of a life
  whose request is missing pairs with an older life's request of the same
  counter — a crossed pair, a line that names the wrong requester.
* When either side predates #662 the pair stands on the timestamp alone and
  the line says so: `pairing: "ts-only"`. The header declares the range.
* Several responses on one request are a cascade walk: `attempt` follows the
  timestamps, `final` is true on the last.

WHAT IS READ WHERE

The requester comes from the head of the request (the envelope the proxy
writes before the body). `session8` and `subagent` come from the two libs
that own those parsers (`lib/session_key.py`, `lib/subagent_flag.py`), the
working directory from `lib/cwd_lane.py`, the usage from
`lib/usage_reader.py` — one coherent block, the three input counters
together (#179). Nothing here re-derives a rule those files already carry.

A line never carries a message body, a key or a client address: the request's
`src` is read by nobody, and `inbound_key` is the key's NAME or null.

THE OUTPUT

`--out` holds data lines only — the L0 shape plus `source` and `pairing` —
so an ingester never meets a non-record line. The fidelity header (window,
inputs, counts, the per-key `null_counts`, limits, the status and family
histograms) is written next to it as `<out>.header.json` and printed on
stderr. A pass whose reader has a
blind spot (a name it could not parse, a file it could not read, an empty
window) still writes what it read and exits 2: the lines are there, the
verdict on them is not "all clear".

    python scripts/usage-backfill-captures.py --day 2026-12-13 --dir D:\\claudish-captures --out usage-2026-12-13.ndjson
    python scripts/usage-backfill-captures.py --day 2026-12-12 --archive-root <drive>\\Backups-Cloud\\claudish --archive-tag p0047 --until 11:00Z --out usage-2026-12-12.ndjson

An archive is extracted under `.tmp/` and removed at the end of the pass —
`--keep-extract` leaves it for a second reader. Read-only on every input.

The day is 21.3 GiB uncompressed on the hub (measured 12/12: 73 285 members,
18.8 GB of requests for 4.0 GB of responses), so a request is opened only
when a response points at it, and once however many attempts answered it.
"""

import argparse
import bisect
import importlib.util
import json
import os
import re
import shutil
import subprocess
import sys
import time
from collections import Counter
from concurrent.futures import ProcessPoolExecutor
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

SCHEMA = "usage-ledger/1"
SOURCE = "backfill-captures"
RELAYS = ("hub", "autonomous", "local")
EXTRACT_PREFIX = "usage-backfill-"
GIB = 1 << 30

# The contract's keys, in the order of the #116 table. A line carries ALL of
# them: `null` when a capture cannot state a value, never a guess.
KEYS = (
    "v", "ts", "ts_req",
    "instance", "req_n", "attempt", "final",
    "machine", "workspace", "cwd_tail", "session8", "device8", "entrypoint",
    "workload", "lane", "inbound_key", "subagent",
    "model_req", "role", "provider", "model_served", "parser", "step",
    "direction",
    "status", "http", "stop_reason", "closed",
    "in", "cache_read", "cache_create", "out",
    "ttft_ms", "elapsed_ms",
    "relay",
)
EXTRA_KEYS = ("source", "pairing")

LIMITS = (
    "No line for an attempt that never reached a stream parser: an upstream "
    "error answered before it has no resp-* capture, so those upstream_error "
    "attempts are missing from a backfilled day.",
    "step and direction are null: a capture name does not carry them.",
    "role is null: the role the proxy resolved is not in a capture, and "
    "re-deriving it here would be a guess at that resolution.",
    "http is null: the upstream status is not in a resp-* capture.",
    "ttft_ms is null; elapsed_ms is the `# elapsed_ms=` header line when the "
    "capture carries one.",
    "status is read from the capture's `# extra=` line (closed, stop_reason, "
    "reason, path): a shape that line does not state is null, never inferred "
    "from the look of the stream.",
    "AUTONOMOUS sidecar captures are not in the hub corpus: replay them from "
    "their own archive, in a pass of their own with --relay autonomous.",
    "a null is the capture's silence: `null_counts` in the header states, key "
    "by key, how many lines of the pass it silenced — a coverage figure, "
    "never a zero. `role`, `step`, `direction`, `http` and `ttft_ms` are null "
    "on every line by construction; the requester keys are null as often as "
    "the client sent no X-Claudish-* header for them.",
    "an empty response capture (opened, never written: `resp_empty`) is read, "
    "counted and lined with what it states — nothing: no instance, no status, "
    "no usage, `pairing: ts-only`.",
    "unpaired responses (no request of that counter at or before them in the "
    "inputs) and instance_mismatch ones (the candidate request belongs to "
    "another process life) are counted in the header and produce no line.",
    "cwd_tail is the basename of the working directory, lowercased, as "
    "lib/cwd_lane.py reads it — a table axis, never a path. A Claude Code "
    "marker that is not a directory reads `(unparsed)`, the lane instrument's "
    "own bucket (179 lines of 17 919 on 12/12), never a fabricated name.",
    "out is the terminal cumulative output_tokens of the coherent usage rule "
    "(lib/usage_reader.py): a streamed figure, not a billed one.",
)

_TS = r"(\d{4})-(\d{2})-(\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z"
REQ_NAME = re.compile(r"^req-(\d+)-(\d+)-" + _TS + r"-(.+)\.json$")
RESP_NAME = re.compile(r"^resp-(\d+)-r(\d+)-" + _TS + r"-([^-]+)-(.+)\.sse$")
PARSER_LINE = re.compile(r"^# parser=(\S+) model=(\S+) reqN=(\d+) pid=(\d+)")
ELAPSED_LINE = re.compile(r"^# elapsed_ms=(\d+)")
IDENT = re.compile(r"^[A-Za-z0-9._-]{1,64}$")
BOUND_RX = re.compile(r"(?:(\d{4}-\d{2}-\d{2})T)?(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?Z?")
ADDR = re.compile(r"\b\d{1,3}(?:\.\d{1,3}){3}\b")
# The same seat locations lane-archive-report.py and lane-matrix.py already
# probe: the hub seat (po-2025) carries 7-Zip only inside NVIDIA App, so a list
# without it refused the archive route there while its siblings found 7z.
SEVENZIP_FALLBACKS = (r"C:\Program Files\7-Zip\7z.exe",
                      r"C:\Program Files (x86)\7-Zip\7z.exe",
                      r"C:\Program Files\NVIDIA Corporation\NVIDIA App\7z.exe",
                      r"C:\PortableApps\7-ZipPortable\App\7-Zip64\7z.exe")
EPOCH = datetime(1970, 1, 1, tzinfo=timezone.utc)
_EPOCH_ORDINAL = EPOCH.toordinal()


class Refused(Exception):
    """The pass cannot run as asked: a usage error, or an instrument that is
    not there. Exit 2 — never a silent empty output."""


# --------------------------------------------------------------------------
# small helpers
# --------------------------------------------------------------------------
def _load_lib(name):
    """One library of scripts/lib/, loaded by path: a rule that already has a
    home is imported, never written a second time here."""
    p = Path(__file__).resolve().parent / "lib" / ("%s.py" % name)
    spec = importlib.util.spec_from_file_location(name, p)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


_LIBS = None


def _libs():
    """The four parsers this tool delegates to, loaded once per process."""
    global _LIBS
    if _LIBS is None:
        _LIBS = {
            "usage": _load_lib("usage_reader"),
            "session": _load_lib("session_key"),
            "subagent": _load_lib("subagent_flag"),
            "cwd": _load_lib("cwd_lane"),
            "family": _load_lib("usage_family"),
        }
    return _LIBS


def ts_ms(y, mo, d, h, mi, s, ms):
    """A capture timestamp as an integer of milliseconds, or None when it is
    not a date (13th month, hour 24): sorted and compared as a NUMBER — the
    name's text sorts the same way only while its fields keep their width."""
    try:
        days = date(int(y), int(mo), int(d)).toordinal()
    except ValueError:
        return None
    hh, mm, ss = int(h), int(mi), int(s)
    if hh > 23 or mm > 59 or ss > 59:
        return None
    secs = (days - _EPOCH_ORDINAL) * 86400 + hh * 3600 + mm * 60 + ss
    return secs * 1000 + int(ms)


def iso_ms(ms):
    """ISO 8601 UTC, millisecond precision: `2026-12-12T10:15:02.608Z`."""
    dt = EPOCH + timedelta(milliseconds=ms)
    return dt.strftime("%Y-%m-%dT%H:%M:%S.") + "%03dZ" % (ms % 1000)


def parse_name(name):
    """The identity a capture NAME carries, or None when it is not a capture
    of this grammar: the caller counts it — never a quiet skip."""
    if name.startswith("resp-"):
        m = RESP_NAME.match(name)
        if not m:
            return None
        ms = ts_ms(*m.group(3, 4, 5, 6, 7, 8, 9))
        if ms is None:
            return None
        return {"pid": int(m.group(1)), "n": int(m.group(2)), "ts_ms": ms,
                "ts": iso_ms(ms), "name": name,
                "label": m.group(10), "model": m.group(11)}
    if name.startswith("req-"):
        m = REQ_NAME.match(name)
        if not m:
            return None
        ms = ts_ms(*m.group(3, 4, 5, 6, 7, 8, 9))
        if ms is None:
            return None
        return {"pid": int(m.group(1)), "n": int(m.group(2)), "ts_ms": ms,
                "ts": iso_ms(ms), "name": name}
    return None


def _ident(v):
    """An identifier as the proxy writes it ([A-Za-z0-9._-], 64 at most), or
    None: a value of another shape is not propagated into a line."""
    if isinstance(v, str) and v and IDENT.match(v):
        return v
    return None


def _text(v):
    return v[:64] if isinstance(v, str) and v else None


def request_head(raw):
    """The envelope's own fields — everything before `"body":` — as a dict.

    Parsed, not pattern-matched: the head is a flat JSON object the proxy
    serialized field by field (request-logger.ts), so it is closed and read
    whole. A capture without the envelope (the bare body of the first era)
    has no head to read: an empty dict, and the fields stay null.
    """
    cut = raw.find(b',"body":')
    if cut < 0:
        return {}, False
    try:
        head = json.loads(raw[:cut].decode("utf-8", "replace") + "}")
    except ValueError:
        return {}, True
    return (head if isinstance(head, dict) else {}), False


def status_of(extra):
    """The ledger status a capture's `# extra=` line states — or None.

    Each branch is a `cap.done({...})` call site, read in the source (13/12):
    every `closed: false` is a client-cancel path; `exception` and
    `reason: "error"` are the catch paths; `error-graceful` is the anthropic
    lane finalizing an in-stream upstream error with a synthetic tail, and
    `path: "api-error"` the responses lane surfacing an upstream error event
    as text. `sawMessageStop: false` is a stream that closed without its
    terminal frame.

    The openai lane's `finalize("unexpected")` is its exit without the
    `[DONE]` punctuation (openai-sse.ts) — not an error path. It has one
    failure sub-lane, taken when `finish_reason` never came while a tool
    call was in flight: that lane alone sends `end_turn` with started tools.
    Every other `unexpected` turn went through the lane's success exit, where
    `max_tokens` labels a turn the provider cut or ended without a
    finish_reason, and an empty answer gets a notice text. So: `max_tokens`
    / `tool_use` / `refusal` under `unexpected` is `ok` by construction; an
    `end_turn` is `broken` with started tools, `ok` with nothing in flight,
    and None when text was produced (complete, or cut on a text-recovered
    call: the line cannot say which). `policy-refusal` is the upstream's
    refusal, surfaced labeled (#65): `upstream_error`. Anything else is
    unknown, and says so.
    """
    if not isinstance(extra, dict):
        return None
    closed = extra.get("closed")
    stop = extra.get("stop_reason")
    reason = extra.get("reason")
    path = extra.get("path")
    if closed is False or stop == "client-cancel":
        return "client_cancel"
    if stop == "exception" or reason == "error":
        return "broken"
    if stop == "error-graceful" or path == "api-error" or reason == "policy-refusal":
        return "upstream_error"
    if path == "interrupted":
        return "broken"
    if closed is True:
        if extra.get("sawMessageStop") is False:
            return "broken"
        if (extra.get("sawMessageStop") is True or reason == "done"
                or path == "normal"):
            return "ok"
        if reason == "unexpected":
            if stop in ("max_tokens", "tool_use", "refusal"):
                return "ok"
            if stop == "end_turn":
                tools = extra.get("tools")
                if isinstance(tools, int) and not isinstance(tools, bool) and tools > 0:
                    return "broken"
                if extra.get("text_len") == 0:
                    return "ok"
    return None


def instance_verdict(req_instance, resp_instance):
    """`instance` when both ids are there and equal, `mismatch` when they are
    there and differ, `ts-only` when either side predates #662."""
    if req_instance and resp_instance:
        return "instance" if req_instance == resp_instance else "mismatch"
    return "ts-only"


def build_line(resp, req, facts, attempt, final, pairing, relay):
    """One `usage-ledger/1` line. Every key is written, in the contract's
    order; the two extras say where the line comes from and what it stands on."""
    trip = facts["triplet"]
    extra = facts["extra"]
    line = {
        "v": 1,
        "ts": resp["ts"],
        "ts_req": req["ts"],
        "instance": facts["instance"],
        "req_n": resp["n"],
        "attempt": attempt,
        "final": final,
        "machine": req["machine"],
        "workspace": req["workspace"],
        "cwd_tail": req["cwd_tail"],
        "session8": req["session8"],
        "device8": req["device8"],
        "entrypoint": req["entrypoint"],
        "workload": req["workload"],
        "lane": req["lane"],
        "inbound_key": req["inbound_key"],
        "subagent": req["subagent"],
        "model_req": req["model_req"],
        "role": None,
        "provider": resp["label"],
        "model_served": resp["model"],
        "parser": facts["parser"],
        "step": None,
        "direction": None,
        "status": status_of(extra),
        "http": None,
        "stop_reason": _text(extra.get("stop_reason")) if isinstance(extra, dict) else None,
        "closed": extra.get("closed") if isinstance(extra, dict) and isinstance(extra.get("closed"), bool) else None,
        "in": trip[0] if trip else None,
        "cache_read": trip[2] if trip else None,
        "cache_create": trip[3] if trip else None,
        "out": trip[1] if trip else None,
        "ttft_ms": None,
        "elapsed_ms": facts["elapsed_ms"],
        "relay": relay,
        "source": SOURCE,
        "pairing": pairing,
    }
    assert tuple(line) == KEYS + EXTRA_KEYS, "the line drifted from the contract"
    return line


# --------------------------------------------------------------------------
# reading (runs in a worker: reads files, decides nothing)
# --------------------------------------------------------------------------
def read_response(path):
    """A `resp-*.sse`: its header lines and its terminal usage."""
    with open(path, "rb") as f:
        raw = f.read()
    text = raw.decode("utf-8", "replace")
    out = {"ok": True, "instance": None, "parser": None, "reqN": None,
           "elapsed_ms": None, "extra": None, "triplet": None,
           "instance_unparsable": False, "extra_unparsed": False,
           # A capture opened and never written (a process that died with the
           # stream in flight — measured 12/12: three 0-byte files in 2 ms at
           # a hub restart). It states nothing: read, counted, never guessed.
           "empty": not raw.strip()}
    for line in text.split("\n", 60):
        if not line.startswith("#"):
            break
        if line.startswith("# instance="):
            value = line[len("# instance="):].strip()
            ident = _ident(value)
            if ident is None:
                out["instance_unparsable"] = True
            out["instance"] = ident
        elif line.startswith("# parser="):
            m = PARSER_LINE.match(line)
            if m:
                out["parser"] = m.group(1)
                out["reqN"] = int(m.group(3))
        elif line.startswith("# elapsed_ms="):
            m = ELAPSED_LINE.match(line)
            if m:
                out["elapsed_ms"] = int(m.group(1))
        elif line.startswith("# extra="):
            try:
                obj = json.loads(line[len("# extra="):].strip())
            except ValueError:
                out["extra_unparsed"] = True
            else:
                out["extra"] = obj if isinstance(obj, dict) else None
    trip = _libs()["usage"].usage_triplet(text)
    if trip is not None:
        out["triplet"] = (int(trip[0]), int(trip[1]), int(trip[2]), int(trip[3]))
    return out


def read_request(path):
    """A `req-*.json`: the envelope's fields, then the three parsers the libs own."""
    with open(path, "rb") as f:
        raw = f.read()
    # The three parsers take the text: subagent_flag's patterns are str
    # patterns (a bytes body raised on them, measured 13/12 — every request
    # of a pass read "unreadable").
    text = raw.decode("utf-8", "replace")
    head, head_unparsable = request_head(raw)
    libs = _libs()
    # The session axis is built on the request itself, so the last-ditch scan
    # stays off (review #1472): a session id QUOTED in a transcript must not
    # become the line's session — the proxy reads `metadata.user_id`, and so
    # does this.
    sid = libs["session"].session_key(text, structural_only=True)
    leaf, from_cc = libs["cwd"].lane_key(text)
    model = head.get("model")
    return {
        "ok": True,
        "ts": None,  # the caller fills it from the name: the pairing identity
        "instance": _ident(head.get("instanceId")),
        "machine": _text(head.get("machine")),
        "workspace": _text(head.get("workspace")),
        "lane": _text(head.get("lane")),
        "device8": _text(head.get("device_id8")),
        "entrypoint": _text(head.get("entrypoint")),
        "workload": _text(head.get("workload")),
        "inbound_key": _ident(head.get("inbound_key")),
        "model_req": None if model == "(none)" else _text(model),
        "session8": sid[:8] if isinstance(sid, str) and sid else None,
        "subagent": libs["subagent"].subagent_flag(text),
        "cwd_tail": leaf[:64] if from_cc and isinstance(leaf, str) else None,
        "head_unparsable": head_unparsable,
        "without_envelope": not head,
    }


def read_group(task):
    """One candidate request and the responses that point at it. The request
    is read ONCE however many attempts answered it — a cascade walk re-reads
    nothing. A file that cannot be read is reported, never raised: the
    caller's policy decides what an unreadable member costs."""
    req_entry, resps = task
    out = {"req": None, "resps": []}
    try:
        out["req"] = read_request(req_entry[2])
    except Exception as exc:  # noqa: BLE001 — reported, not swallowed
        out["req"] = {"ok": False, "error": repr(exc)[:200]}
    if out["req"].get("ok"):
        out["req"]["ts"] = req_entry[3]
    for r in resps:
        try:
            out["resps"].append(read_response(r["path"]))
        except Exception as exc:  # noqa: BLE001
            out["resps"].append({"ok": False, "error": repr(exc)[:200]})
    return out


def run_groups(groups, workers):
    """Yields `read_group` of every group, in the order of `groups`."""
    if workers <= 1:
        for task in groups:
            yield read_group(task)
        return
    chunk = max(1, 256 // workers)
    with ProcessPoolExecutor(workers) as ex:
        for out in ex.map(read_group, groups, chunksize=chunk):
            yield out


# --------------------------------------------------------------------------
# index and pairing (names only: no file is opened here)
# --------------------------------------------------------------------------
def index_captures(pairs, since_ms, until_ms):
    """`(requests, responses, counts)` from `(name, path)` pairs.

    Every name is accounted: a duplicate (the same capture in two inputs) is
    dropped and counted, an unparsable one is counted, a response outside the
    window is counted. Requests are indexed whatever their hour: a response
    at 00:00:04 pairs with a request that arrived the day before.
    """
    req = {}
    resp = []
    counts = Counter()
    unparsed = []
    seen = set()
    for name, path in pairs:
        if name in seen:
            counts["duplicate_names"] += 1
            continue
        seen.add(name)
        if not (name.startswith("req-") or name.startswith("resp-")):
            continue
        parsed = parse_name(name)
        if parsed is None:
            counts["name_unparsed"] += 1
            if len(unparsed) < 5:
                unparsed.append(name)
            continue
        if "label" in parsed:
            if not since_ms <= parsed["ts_ms"] < until_ms:
                counts["resp_outside_window"] += 1
                continue
            parsed["path"] = path
            resp.append(parsed)
        else:
            lst = req.get((parsed["pid"], parsed["n"]))
            if lst is None:
                lst = req[(parsed["pid"], parsed["n"])] = ([], [])
            lst[0].append(parsed["ts_ms"])
            lst[1].append((parsed["ts_ms"], parsed["name"], path, parsed["ts"]))
    for ts_list, entries in req.values():
        order = sorted(range(len(entries)), key=lambda i: (entries[i][0], entries[i][1]))
        ts_list[:] = [entries[i][0] for i in order]
        entries[:] = [entries[i] for i in order]
    resp.sort(key=lambda r: (r["ts_ms"], r["name"]))
    counts["unparsed_samples"] = tuple(unparsed)
    return req, resp, counts


def group_responses(req, resp):
    """`(groups, unpaired)`: each response with the most recent request of
    its `(pid, N)` at or before it. `unpaired` counts the responses with no
    such request in the inputs. The instanceId is NOT consulted here — it
    lives in the files; `decide()` applies it once they are read."""
    groups = {}
    unpaired = 0
    for r in resp:
        found = req.get((r["pid"], r["n"]))
        if not found:
            unpaired += 1
            continue
        ts_list, entries = found
        i = bisect.bisect_right(ts_list, r["ts_ms"]) - 1
        if i < 0:
            unpaired += 1
            continue
        groups.setdefault(entries[i], []).append(r)
    return groups, unpaired


def decide(groups, facts_iter, relay, counts):
    """The pairing verdict and the walk order. Pure bookkeeping over facts
    that were READ elsewhere, so the rule has one home and a pin can reach it.

    Accounting: every response in the window ends as a line, `unpaired`,
    `instance_mismatch`, `resp_unreadable`, or the response of a request that
    could not be read — five outcomes, and the header checks they sum back.
    """
    lines = []
    for (_ts, _name, _path, req_ts), resps in groups:
        facts = next(facts_iter)
        rq = facts["req"]
        if not rq.get("ok"):
            counts["request_unreadable"] += 1
            counts["resp_request_unreadable"] += len(resps)
            continue
        if rq.get("head_unparsable"):
            counts["req_head_unparsable"] += 1
        if rq.get("without_envelope"):
            counts["req_without_envelope"] += 1
        accepted = []
        for r, f in zip(resps, facts["resps"]):
            if not f.get("ok"):
                counts["resp_unreadable"] += 1
                continue
            if f["empty"]:
                counts["resp_empty"] += 1
            if f["instance_unparsable"]:
                counts["instance_unparsable"] += 1
            if f["extra_unparsed"]:
                counts["extra_unparsed"] += 1
            if f["reqN"] is not None and f["reqN"] != r["n"]:
                counts["reqn_disagreement"] += 1
            verdict = instance_verdict(rq["instance"], f["instance"])
            if verdict == "mismatch":
                counts["instance_mismatch"] += 1
                continue
            accepted.append((r, f, verdict))
        for attempt, (r, f, verdict) in enumerate(accepted):
            final = attempt == len(accepted) - 1
            lines.append(build_line(r, rq, f, attempt, final, verdict, relay))
            counts["lines"] += 1
            if verdict == "ts-only":
                counts["pairing_ts-only"] += 1
                counts["ts_only_missing_%s" % (
                    "both" if not rq["instance"] and not f["instance"]
                    else "req" if not rq["instance"] else "resp")] += 1
    return lines


# --------------------------------------------------------------------------
# 7-Zip
# --------------------------------------------------------------------------
def seven_zip(arg):
    if arg:
        if os.path.isfile(arg):
            return arg
        raise Refused("not a file: %s" % arg)
    for name in ("7z", "7zr", "7za", "7zz"):
        found = shutil.which(name)
        if found:
            return found
    for cand in SEVENZIP_FALLBACKS:
        if os.path.isfile(cand):
            return cand
    raise Refused("no 7-Zip found (7z, 7zr, 7za, 7zz): pass --7z <path to 7z>")


def _run_7z(z, args):
    p = subprocess.run([z] + args, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    out = p.stdout.decode("utf-8", "replace")
    err = p.stderr.decode("utf-8", "replace").strip()
    return p.returncode, out, err


def list_members(z, archive, patterns):
    """`(name, size)` of the members `patterns` select — no file is opened."""
    rc, out, err = _run_7z(z, ["l", "-ba", "-slt", archive] + patterns)
    if rc != 0:
        raise Refused("7z list exit %d on %s: %s" % (rc, archive, err[-300:]))
    members = []
    name = None
    size = 0
    is_dir = False

    def close():
        if name is not None and not is_dir:
            members.append((name, size))

    for line in out.splitlines():
        if line.startswith("Path = "):
            close()
            name, size, is_dir = line[7:], 0, False
        elif name is not None and line.startswith("Size = "):
            size = int(line[7:] or 0)
        elif name is not None and line.startswith("Attributes = ") and "D" in line[13:]:
            is_dir = True
    close()
    return members


def select_archives(root, day, tags):
    """The day's archives under `root`. `captures-<day>*.7z` and the first
    volume of a split set (`.7z.001`); a tag keeps the archives whose name
    carries it. A root that holds MORE THAN ONE corpus of the day and no tag
    is refused: the seats mirror sidecar archives next to the hub's, and one
    `relay` value cannot describe both."""
    if not os.path.isdir(root):
        raise Refused("not a directory: %s" % root)
    rx = re.compile(r"^captures-%s[^/\\]*?\.7z(?:\.001)?$" % re.escape(day))
    found = sorted(n for n in os.listdir(root) if rx.match(n))
    if tags:
        found = [n for n in found if any(t in n for t in tags)]
    if not found:
        raise Refused("no archive captures-%s*.7z under %s%s" % (
            day, root, (" tagged %s" % "/".join(tags)) if tags else ""))
    corpora = {re.sub(r"\.(7z|7z\.001)$", "", n) for n in found}
    if len(corpora) > 1 and not tags:
        raise Refused("%d corpora of %s under %s (%s): name one with --archive-tag" % (
            len(corpora), day, root, ", ".join(found[:6])))
    return [os.path.join(root, n) for n in found]


# --------------------------------------------------------------------------
# report
# --------------------------------------------------------------------------
def family_histogram(lines):
    """`{family: [responses, out tokens]}` — the report's axis, shared with
    the reference pass through lib/usage_family.py."""
    fam = _libs()["family"].family_of
    hist = {}
    for ln in lines:
        f = fam(ln["provider"], ln["model_served"])
        row = hist.setdefault(f, [0, 0])
        row[0] += 1
        row[1] += ln["out"] or 0
    return hist


def null_counts(lines):
    """`{key: lines where the capture states nothing}` — a backfilled day's
    own coverage, key by key. `role`, `step`, `direction`, `http` and
    `ttft_ms` are null on every line by construction (declared in LIMITS);
    the others are measured: a header that says only "null when unknown"
    leaves the reader of a coverage table to guess how often."""
    counts = Counter(k for ln in lines for k in KEYS if ln[k] is None)
    return {k: counts[k] for k in sorted(counts, key=lambda k: (-counts[k], k))}


def blind_spots(counts):
    """The counters that make a pass exit 2: something the reader could not
    read. `unpaired`, `instance_mismatch` and `ts-only` are limits of the
    MATERIAL, declared in the header; a `duplicate_names` is the same capture
    read twice in the inputs, dropped and counted — neither fails a pass."""
    return {k: v for k, v in counts.items()
            if v and k in ("name_unparsed", "resp_unreadable", "request_unreadable",
                           "reqn_disagreement", "instance_unparsable",
                           "extra_unparsed", "req_head_unparsable",
                           "member_count_mismatch")}


def build_header(args, report):
    return {
        "schema": "usage-ledger-header/1",
        "generated_at": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "source": SOURCE,
        "day": args.day,
        "window": {"since": iso_ms(report["since_ms"]),
                   "until": iso_ms(report["until_ms"]), "until_exclusive": True},
        "relay": args.relay,
        "inputs": report["inputs"],
        "counts": {k: (list(v) if isinstance(v, tuple) else v)
                   for k, v in sorted(report["counts"].items())
                   if not k.startswith("unparsed_samples")},
        "accounting_ok": report["accounting_ok"],
        "ts_only_range": report["ts_only_range"],
        "status": report["status"],
        "families": report["families"],
        "null_counts": report["null_counts"],
        "limits": list(LIMITS),
        "blind_spots": report["blind_spots"],
    }


def print_report(rep, header):
    err = sys.stderr
    c = rep["counts"]
    w = header["window"]
    err.write("usage-backfill-captures — day %s, window %s -> %s (exclusive), relay %s\n"
              % (rep["day"], w["since"], w["until"], rep["relay"]))
    for line in rep["inputs"]:
        err.write("  input: %s\n" % line)
    err.write("  responses in window: %d = lines %d + unpaired %d + instance_mismatch %d"
              " + resp_unreadable %d + request_unreadable %d  [%s]\n"
              % (rep["responses"], c.get("lines", 0), c.get("unpaired", 0),
                 c.get("instance_mismatch", 0), c.get("resp_unreadable", 0),
                 c.get("resp_request_unreadable", 0),
                 "sums back" if rep["accounting_ok"] else "DOES NOT SUM BACK"))
    err.write("  requests seen %d, with a candidate response %d; lines per such request %.3f\n"
              % (rep["requests"], c.get("paired_requests", 0), rep["attempts_per_request"]))
    err.write("  pairing: instance %d, ts-only %d%s\n"
              % (c.get("lines", 0) - c.get("pairing_ts-only", 0),
                 c.get("pairing_ts-only", 0),
                 (" (range %s -> %s)" % tuple(rep["ts_only_range"])) if rep["ts_only_range"] else ""))
    err.write("  status: %s\n" % ", ".join(
        "%s %d" % kv for kv in sorted(rep["status"].items(), key=lambda kv: (-kv[1], str(kv[0])))))
    err.write("  families (responses, out tokens): %s\n" % "; ".join(
        "%s %d, %d" % (k, v[0], v[1]) for k, v in
        sorted(rep["families"].items(), key=lambda kv: (-kv[1][0], kv[0]))))
    err.write("  null — the capture does not state it (lines, of %d): %s\n"
              % (c.get("lines", 0),
                 ", ".join("%s %d" % kv for kv in rep["null_counts"].items())))
    for key in ("name_unparsed", "resp_unreadable", "request_unreadable",
                "reqn_disagreement", "instance_unparsable", "extra_unparsed",
                "req_head_unparsable", "member_count_mismatch", "resp_empty",
                "duplicate_names", "duplicate_members", "resp_outside_window",
                "req_without_envelope"):
        if c.get(key):
            err.write("  %s: %d\n" % (key, c[key]))
    for name in c.get("unparsed_samples", ()):
        err.write("    unparsable name (address masked): %s\n" % ADDR.sub("<addr>", name))
    if rep["extracted"]:
        err.write("  extracted %s to %s (%s)\n" % (
            rep["extracted"][0], rep["extracted"][1],
            "kept" if rep["keep_extract"] else "removed at the end of the pass"))
    for lim in LIMITS:
        err.write("  limit: %s\n" % lim)
    if rep["blind_spots"]:
        err.write("  BLIND SPOTS: %s\n" % rep["blind_spots"])
    err.write("  output: %s (%d lines) — header: %s\n"
              % (rep["out"], c.get("lines", 0), rep["header_path"] or "(none, report above)"))
    err.write("  elapsed %.1fs, workers %d\n" % (rep["elapsed"], rep["workers"]))


# --------------------------------------------------------------------------
# main
# --------------------------------------------------------------------------
def _bound(text, day, default):
    """`--since`/`--until`: HH:MM[:SS[.mmm]]Z? on the day, or a full date-time."""
    if not text:
        return default
    m = BOUND_RX.fullmatch(text.strip())
    if not m:
        raise Refused("not a time on the day (%s): %s — HH:MM[:SS]Z" % (day, text))
    ymd = (m.group(1) or day).split("-")
    ms = ts_ms(ymd[0], ymd[1], ymd[2], m.group(2), m.group(3), m.group(4) or "0",
               (m.group(5) or "0").ljust(3, "0"))
    if ms is None:
        raise Refused("not a time: %s" % text)
    return ms


def _scan_dir(d):
    with os.scandir(d) as it:
        for entry in it:
            if not entry.is_dir():
                yield entry.name, os.path.abspath(os.path.join(d, entry.name))


def main(argv=None):
    argv = list(sys.argv[1:] if argv is None else argv)
    ap = argparse.ArgumentParser(
        prog="usage-backfill-captures.py",
        description="Replay a day of hub captures as usage-ledger/1 lines (#1699). "
                    "Read-only on every input; the report goes to stderr.")
    ap.add_argument("--day", required=True, help="YYYY-MM-DD, on the RESPONSE names")
    ap.add_argument("--dir", action="append", default=[],
                    help="a directory of flat captures (repeatable)")
    ap.add_argument("--archive-root", action="append", default=[],
                    help="a directory holding captures-<day>*.7z (repeatable)")
    ap.add_argument("--archive-tag", action="append", default=[],
                    help="keep only the archives whose name carries this "
                         "(repeatable); required when a root holds several corpora")
    ap.add_argument("--since", help="HH:MM[:SS]Z on the day (default 00:00Z)")
    ap.add_argument("--until", help="HH:MM[:SS]Z on the day, exclusive (default next 00:00Z)")
    ap.add_argument("--out", default="-", help="the .ndjson to write (default: stdout)")
    ap.add_argument("--header", help="where to write the fidelity header "
                                     "(default: <out>.header.json)")
    ap.add_argument("--relay", choices=RELAYS, default="hub",
                    help="the mode of the process that wrote the corpus (default: hub)")
    ap.add_argument("--7z", dest="seven_z", help="path to a 7-Zip CLI (default: PATH, then the usual seats)")
    ap.add_argument("--tmp-dir", help="where to extract an archive (default: <repo>/.tmp)")
    ap.add_argument("--keep-extract", action="store_true",
                    help="leave the extraction in place for a second reader")
    ap.add_argument("--workers", type=int, default=None,
                    help="reader processes (default: min(8, cpus); 0 or 1 = in-process)")
    args = ap.parse_args(argv)

    started = time.time()
    counts = Counter()
    rep = {"counts": counts, "day": args.day, "relay": args.relay, "inputs": [],
           "extracted": None, "keep_extract": args.keep_extract, "out": args.out,
           "header_path": None, "ts_only_range": None, "status": {},
           "families": {}, "null_counts": {}, "blind_spots": {},
           "workers": 0, "elapsed": 0.0}
    extract_dir = None
    tmp_root = None
    try:
        if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", args.day):
            raise Refused("--day is not a date (YYYY-MM-DD): %s" % args.day)
        y, mo, d = args.day.split("-")
        since_ms = ts_ms(y, mo, d, "0", "0", "0", "0")
        if since_ms is None:
            raise Refused("--day is not a date: %s" % args.day)
        until_default = since_ms + 86_400_000
        until_ms = _bound(args.until, args.day, until_default)
        since_ms = _bound(args.since, args.day, since_ms)
        if not since_ms < until_ms <= until_default:
            raise Refused("empty or out-of-day window: %s -> %s"
                          % (iso_ms(since_ms), iso_ms(until_ms)))
        rep["since_ms"], rep["until_ms"] = since_ms, until_ms
        if not args.dir and not args.archive_root:
            raise Refused("no input: pass --dir or --archive-root")

        workers = args.workers
        if workers is None:
            workers = min(8, os.cpu_count() or 1)
        if workers < 0:
            raise Refused("--workers is a count of processes")
        rep["workers"] = workers

        # ---- inputs: flat dirs are read where they are; archives are extracted
        pairs = []
        for d_ in args.dir:
            if not os.path.isdir(d_):
                raise Refused("not a directory: %s" % d_)
            rep["inputs"].append("%s (flat)" % os.path.abspath(d_))
            pairs.extend(_scan_dir(d_))
        archives = []
        for root in args.archive_root:
            archives.extend(select_archives(root, args.day, args.archive_tag))
        if archives:
            # The hour patterns below are HOURS OF `--day`: a fully dated bound
            # on another day would be wrapped onto this one (`% 24`) and
            # silently truncate the window (measured: 11 lines become 1). The
            # flat route filters by each line's own timestamp and honours it;
            # this one refuses it, naming both dates.
            for flag, text in (("--since", args.since), ("--until", args.until)):
                m = BOUND_RX.fullmatch((text or "").strip())
                if m and m.group(1) and m.group(1) != args.day:
                    raise Refused(
                        "%s %s is not on --day %s: the archive route extracts the "
                        "members of --day only — give a time on the day "
                        "(HH:MM[:SS[.mmm]]Z), or read another day with --dir"
                        % (flag, text.strip(), args.day))
            z = seven_zip(args.seven_z)
            tmp_root = os.path.abspath(args.tmp_dir) if args.tmp_dir else str(
                Path(__file__).resolve().parent.parent / ".tmp")
            os.makedirs(tmp_root, exist_ok=True)
            extract_dir = os.path.join(tmp_root, "%s%s-%d" % (EXTRACT_PREFIX, args.day, os.getpid()))
            if os.path.exists(extract_dir):
                raise Refused("extraction dir already exists: %s" % extract_dir)
            last_hour = ((until_ms - 1) // 3_600_000) % 24
            first_hour = (since_ms // 3_600_000) % 24
            pats = ["req-*-%sT%02d-*" % (args.day, h) for h in range(0, last_hour + 1)]
            pats += ["resp-*-%sT%02d-*" % (args.day, h) for h in range(first_hour, last_hour + 1)]
            members = []
            for archive in archives:
                got = list_members(z, archive, pats)
                members.extend(got)
                rep["inputs"].append("%s (archive: %d members, %.2f GiB)" % (
                    archive, len(got), sum(s for _, s in got) / GIB))
            total = sum(s for _, s in members)
            free = shutil.disk_usage(tmp_root).free
            if free < total + GIB:
                raise Refused("not enough room to extract %d members (%.2f GiB) under %s: "
                              "%.2f GiB free — pass --tmp-dir" % (len(members), total / GIB,
                                                                  tmp_root, free / GIB))
            os.makedirs(extract_dir)
            for archive in archives:
                rc, _out, err = _run_7z(z, ["x", archive, "-o" + extract_dir, "-y", "-aos",
                                            "-bso0", "-bsp0"] + pats)
                if rc != 0:
                    raise Refused("7z extract exit %d on %s: %s" % (rc, archive, err[-300:]))
            extracted = sum(1 for _ in _scan_dir(extract_dir))
            counts["members_listed"] = len(members)
            listed_twice = len(members) - len({n for n, _ in members})
            if listed_twice:
                # The same member listed by two archives: `-aos` extracts it
                # once, and the pass reads it once. Counted, not a blind spot.
                counts["duplicate_members"] = listed_twice
            counts["members_extracted"] = extracted
            if set(n for n, _ in members) != set(n for n, _ in _scan_dir(extract_dir)):
                counts["member_count_mismatch"] = abs(len(members) - extracted) or 1
            rep["extracted"] = ("%d members, %.2f GiB" % (len(members), total / GIB), extract_dir)
            pairs.extend(_scan_dir(extract_dir))

        # ---- index, pair, read, decide
        req, resp, c = index_captures(pairs, since_ms, until_ms)
        counts.update({k: v for k, v in c.items() if k != "unparsed_samples"})
        if c.get("unparsed_samples"):
            counts["unparsed_samples"] = c["unparsed_samples"]
        rep["responses"] = len(resp)
        rep["requests"] = sum(len(e) for _t, e in req.values())
        if not resp:
            raise Refused("no response in the window %s -> %s under the inputs given"
                          % (iso_ms(since_ms), iso_ms(until_ms)))
        groups, unpaired = group_responses(req, resp)
        counts["unpaired"] = unpaired
        counts["paired_requests"] = len(groups)
        tasks = list(groups.items())
        lines = decide(tasks, run_groups(tasks, workers), args.relay, counts)
        counts["lines"] = len(lines)
        # The header states the whole accounting, zeros included: a counter
        # that is absent reads as "not measured", and a coverage table must
        # never leave that doubt.
        for key in ("lines", "unpaired", "instance_mismatch", "resp_unreadable",
                    "resp_request_unreadable", "pairing_ts-only", "resp_empty"):
            counts.setdefault(key, 0)
        counts["responses"] = len(resp)
        counts["requests"] = rep["requests"]
        lines.sort(key=lambda ln: (ln["ts"], ln["instance"] or "", ln["req_n"], ln["attempt"]))
        ts_only = [ln["ts"] for ln in lines if ln["pairing"] == "ts-only"]
        if ts_only:
            rep["ts_only_range"] = [min(ts_only), max(ts_only)]
        rep["accounting_ok"] = (
            len(resp) == len(lines) + unpaired + counts["instance_mismatch"]
            + counts["resp_unreadable"] + counts["resp_request_unreadable"])
        rep["attempts_per_request"] = (len(lines) / len(groups)) if groups else 0.0
        rep["status"] = dict(Counter(
            "null" if ln["status"] is None else ln["status"] for ln in lines))
        rep["families"] = family_histogram(lines)
        rep["null_counts"] = null_counts(lines)

        # ---- output: data lines only; the header sits next to them
        payload = "".join(json.dumps(ln, ensure_ascii=False, separators=(",", ":")) + "\n"
                          for ln in lines)
        if args.out == "-":
            out = sys.stdout
            if hasattr(out, "reconfigure"):
                out.reconfigure(encoding="utf-8", newline="\n")
            out.write(payload)
            out.flush()
        else:
            with open(args.out, "w", encoding="utf-8", newline="\n") as f:
                f.write(payload)
        # The verdict on the pass is computed BEFORE the header that carries
        # it is written (a header file with empty blind spots next to an exit
        # 2 is a false "all clear").
        rep["blind_spots"] = blind_spots(counts)
        header = build_header(args, rep)
        header_path = args.header or (None if args.out == "-" else args.out + ".header.json")
        if header_path:
            with open(header_path, "w", encoding="utf-8", newline="\n") as f:
                f.write(json.dumps(header, ensure_ascii=False, indent=1) + "\n")
        rep["header_path"] = header_path
    except Refused as exc:
        sys.stderr.write("REFUSED: %s\n" % exc)
        return 2
    finally:
        if extract_dir and not args.keep_extract:
            parent, base = os.path.split(extract_dir)
            if base.startswith(EXTRACT_PREFIX) and os.path.isdir(extract_dir):
                shutil.rmtree(extract_dir, ignore_errors=True)
                if os.path.exists(extract_dir):
                    sys.stderr.write("could not remove %s\n" % extract_dir)

    rep["elapsed"] = time.time() - started
    print_report(rep, build_header(args, rep))
    return 1 if not rep["accounting_ok"] else (2 if rep["blind_spots"] else 0)


if __name__ == "__main__":
    sys.exit(main())
