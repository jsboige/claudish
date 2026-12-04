#!/usr/bin/env python3
"""prefix-concurrent.py - the TIME-SLICED CONCURRENCY mode of #640's head
figure, on the LIVE hub capture corpus.

WHAT THIS ANSWERS
-----------------
The head figure of issue #640: "the longest system-prompt prefix common to
ALL concurrent Claude-Code-family sessions is 143 bytes (~35 tokens); every
pair of sessions diverges before byte 300" (engine-side, vLLM `_iteration_log`).

The hub-side census of 24/10 (`prefix-divergence.py`, pasted in the issue)
measured the CROSS-SESSION system prefix, but explicitly at WINDOW level:
"sessions are grouped over the whole capture day", with the caveat "a
time-sliced concurrency mode is a small extension if wanted". The coordinator
re-stated the gap on 30/11: the head figure needs a cross-session comparison
ON THE SAME INSTANT, on the live corpus, cut by machine and in total.

This script is that mode. It slices the capture stream in time and measures,
inside each slice, the prefix common to the sessions concurrent in it.

METHOD (stated so the numbers are falsifiable)
----------------------------------------------
  * WINDOW: the files of a capture directory whose FILENAME ts group falls in
    [--since, --until). The ts group of the filename
    (`req-<pid>-<counter>-<ts>-<src>.json`) is fixed-width UTC, so its plain
    string order is time order. Window membership is decided on the NAME, so
    a file still being written is never half-read.
    The bound is NORMALISED to that fixed-width shape before the compare
    (`normalize_bound`): the colon-ISO habit (`2026-12-03T18:00:00Z`) sorts
    AFTER the dashed capture form and would silently select the wrong window.
    A bound that is not a capture timestamp is refused (exit 2), never guessed.
  * SLICE (the concurrency proxy): requests whose ts lands in the same
    `--slice-seconds` window are treated as concurrent. Default 60 s. This is
    a proxy for simultaneity, not simultaneity: arrival times are stamped to
    the millisecond on the hub, but the upstream service overlap is not
    observable there. The width is printed with the results.
  * POPULATION: a request is ATTRIBUTED when its body carries
    `metadata.user_id` - a JSON string whose `session_id` field is the session
    key. Unattributed requests are counted and reported, never mixed into the
    session statistics: the head figure is about SESSIONS, and a request
    without a session key is not a session. A request without a `system` field
    is counted apart too (`without_system`): it has no system prompt to
    compare, and inside a group it would only collapse the prefix to zero.
    Two counts must not be read as one: `unattributed` names requests
    WITHOUT a session key (kept out of every group), while a cut labelled
    `(no-machine)` holds ordinary attributed sessions whose envelope carries
    no machine name.
  * GROUP PREFIX (the head-figure number): inside a slice and a group, the
    longest prefix shared by ALL attributed requests of that group - the one
    cache entry the whole concurrent set could share. It is MIN-BOUNDED: one
    odd member collapses it. A group with a single request has no prefix: it
    is counted in `slices`, not fabricated.
  * PAIRWISE PREFIX (the typical number): the prefix shared by each pair of
    attributed requests of DIFFERENT sessions, same slice, same group. Every
    pair is measured - no sampling - by sorting the group's values and folding
    the adjacent lengths (the LCP of two sorted strings is the minimum of the
    adjacent LCPs between them).
  * PREFIX COMPARED: the canonical compact JSON of the parsed value
    (`json.dumps`, separators (",",":"), ensure_ascii=False) - the convention
    of the 24/10 census, so the two are comparable. Two values: `system` (the
    system prompt - the metric of the head figure) and, on a seeded sample of
    files, the whole `body` (the socle the 24/10 census found inside
    `messages`). The body numbers are SAMPLED and printed as such.
  * READ PROFILE: every measured file is read and parsed in full. The
    `system` block sits AFTER `messages` in the body, so no head/tail window
    reaches it; the session key sits inside the body too. Nothing is kept but
    the derived fields (and, for the sampled files, the canonical body).
  * CUTS: per (machine, model) - the cut of the 24/10 census, machine and
    model read from the capture ENVELOPE HEAD (the first 2048 bytes of the
    file), per machine over its models, and a fleet row over every machine.
    The head is the whole rule: a capture whose envelope machine/model sits
    past it is UNATTRIBUTED, and a body that carries its own `machine` key
    never overrides the envelope's.
  * REPRESENTATIVE (`--representative`):
      `all`  - every request of the slice counts (the instant reading: the
               requests that were really in flight together);
      `cold` - only the EARLIEST request of each session counts, the
               cache-cold shape the 24/10 census used. With a slice wider
               than the window, `cold` reproduces the census' window-level
               statistic, so the two readings can be compared on the same
               corpus.
  * TOKENS: bytes/4 estimates, the convention of the engine note.

Read-only. Stdlib only. Never prints prompt content - only lengths, counts,
key names and byte offsets.

Usage:
  python scripts/prefix-concurrent.py --dir <capture dir> \
      --since 2026-12-03T18-00-00-000Z --until 2026-12-04T00-00-00-000Z
  python scripts/prefix-concurrent.py --dir <dir> --slice-seconds 10 \
      --json out.json
"""
import argparse
import datetime
import json
import os
import random
import re
import sys
import time
from collections import Counter, defaultdict
from concurrent.futures import ThreadPoolExecutor

REQ_RE = re.compile(r"^req-(\d+)-(\d+)-(\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d\d\dZ)-(.+)\.json$")
# A window bound: the ISO habit (T18:00:00, T18:00:00.500, optional Z) and the
# capture form (T18-00-00-000Z) are the same instant; both are normalised.
BOUND_RE = re.compile(
    r"^(\d{4}-\d{2}-\d{2})T(\d{2})[:-](\d{2})[:-](\d{2})(?:[-.](\d{1,3}))?Z?$")
BOUND_FORMS = ("YYYY-MM-DDTHH:MM:SS[.mmm][Z] or the capture form "
               "YYYY-MM-DDTHH-MM-SS[-mmm][Z]")
MACHINE_RE = re.compile(r'"machine"\s*:\s*"([^"]*)"')
MODEL_RE = re.compile(r'"model"\s*:\s*"([^"]*)"')
ENVELOPE_HEAD_BYTES = 2048
BODY_SAMPLE_RATE = 0.25
DEFAULT_WORKERS = 8
PROGRESS_EVERY = 30
# Label of a cut whose envelope carries no machine name. Deliberately NOT
# "(unattributed)": on the live corpus (04/12 09Z) a row "(unattributed)
# glm-5.3 | 174 reqs" sat beside the header "287 unattributed", and the two
# numbers are different populations - the row's requests ARE sessions.
NO_MACHINE = "(no-machine)"
UNKNOWN_MODEL = "(unknown)"


def normalize_bound(value):
    """A window bound -> the fixed-width FILENAME ts form.

    The window test is a plain string compare against the filename ts group,
    so the bound has to wear the very same shape. It does not by habit: the
    colon-ISO spelling (`2026-12-03T18:00:00Z`) sorts AFTER the dashed
    capture form ('-' is 0x2D, ':' is 0x3A), which on a raw compare EXCLUDES
    the whole lower-bound hour and INCLUDES the whole upper-bound hour, with
    no error (measured 04/12 on a 4-file probe: 2 of 4 selected instead of
    3 - both 18:xx files dropped, the 20:00 one admitted). Both spellings
    are normalised here; anything else raises ValueError and the caller
    exits 2 - a bound is never guessed.
    """
    m = BOUND_RE.match(value.strip())
    if not m:
        raise ValueError("window bound %r is not a capture timestamp; expected %s"
                         % (value, BOUND_FORMS))
    day, hh, mm, ss, ms = m.groups()
    return "%sT%s-%s-%s-%sZ" % (day, hh, mm, ss, (ms or "0").ljust(3, "0"))


def parse_ts(ts):
    """Filename ts group -> epoch seconds (UTC). The group is fixed-width
    ISO: YYYY-MM-DDTHH-MM-SS-mmmZ."""
    dt = datetime.datetime(
        int(ts[0:4]), int(ts[5:7]), int(ts[8:10]),
        int(ts[11:13]), int(ts[14:16]), int(ts[17:19]),
        tzinfo=datetime.timezone.utc,
    )
    return int(dt.timestamp())


def slice_index(ts, slice_seconds):
    """Slice index of a filename ts group."""
    return parse_ts(ts) // slice_seconds


def canon(value):
    """Canonical compact JSON bytes of a parsed value."""
    return json.dumps(value, separators=(",", ":"), ensure_ascii=False).encode("utf-8")


def common_len(a, b):
    """Length of the common prefix of two byte strings (binary search)."""
    lo, hi = 0, min(len(a), len(b))
    while lo < hi:
        mid = (lo + hi + 1) // 2
        if a[:mid] == b[:mid]:
            lo = mid
        else:
            hi = mid - 1
    return lo


def group_prefix(values):
    """Longest prefix shared by ALL values (None for fewer than two)."""
    if len(values) < 2:
        return None
    prefix = values[0]
    for v in values[1:]:
        if not prefix:
            break
        prefix = prefix[:common_len(prefix, v)]
    return len(prefix)


def pairwise_prefix_stats(items):
    """(pairs, histogram) over the pairs of DIFFERENT keys.

    `items` is a list of (key, bytes). The histogram counts the common-prefix
    lengths. Every pair is measured - no sampling - by sorting the values and
    folding the adjacent lengths (the prefix two sorted values share is the
    minimum of the adjacent lengths between them).

    The pairs are NOT materialised: a window-level slice holds thousands of
    sessions, and the pair count grows as the square of that.
    """
    hist = Counter()
    pairs = 0
    if len(items) < 2:
        return pairs, hist
    ordered = sorted(items, key=lambda kv: kv[1])
    adj = [common_len(ordered[i - 1][1], ordered[i][1]) for i in range(1, len(ordered))]
    for i in range(len(ordered)):
        run = None
        key_i = ordered[i][0]
        for j in range(i + 1, len(ordered)):
            run = adj[j - 1] if run is None else min(run, adj[j - 1])
            if key_i == ordered[j][0]:
                continue
            hist[run] += 1
            pairs += 1
    return pairs, hist


def session_key(body):
    """Session key from body.metadata.user_id, None when unattributed.

    `user_id` is a JSON STRING whose `session_id` field is the session key
    (measured on the live corpus: its keys are device_id, account_uuid,
    session_id).
    """
    metadata = body.get("metadata")
    if not isinstance(metadata, dict):
        return None
    raw = metadata.get("user_id")
    if not isinstance(raw, str):
        return None
    try:
        inner = json.loads(raw)
    except ValueError:
        return None
    if isinstance(inner, dict):
        sid = inner.get("session_id")
        if isinstance(sid, str) and sid:
            return sid
    return None


def envelope_fields(head_text):
    """(machine, model) from the capture envelope head."""
    mm = MACHINE_RE.search(head_text)
    mo = MODEL_RE.search(head_text)
    return (mm.group(1) if mm else "", mo.group(1) if mo else "")


def read_capture(path, want_body):
    """Parse one capture. Returns a record dict, or None when unreadable.

    Never keeps the raw bytes: only the derived fields and, for the seeded
    body sample, the canonical body bytes.
    """
    try:
        with open(path, "rb") as fh:
            raw = fh.read()
    except OSError:
        return None
    try:
        doc = json.loads(raw.decode("utf-8", "replace"))
    except ValueError:
        return None
    if not isinstance(doc, dict):
        return None
    body = doc.get("body")
    if not isinstance(body, dict):
        body = {}
    machine, model = envelope_fields(
        raw[:ENVELOPE_HEAD_BYTES].decode("utf-8", "replace"))
    return {
        "machine": machine,
        "model": model,
        "session": session_key(body),
        "has_system": "system" in body,
        "system": canon(body["system"]) if "system" in body else b"",
        "body": canon(body) if want_body else None,
    }


def enumerate_window(dirpath, since, until):
    """[(name, ts)] of the req files of the window, oldest first.

    Both bounds are normalised to the filename ts form first, so a caller
    passing the colon-ISO spelling gets the window it named.
    """
    since = normalize_bound(since) if since else None
    until = normalize_bound(until) if until else None
    picked = []
    for entry in os.scandir(dirpath):
        m = REQ_RE.match(entry.name)
        if not m:
            continue
        ts = m.group(3)
        if since and ts < since:
            continue
        if until and ts >= until:
            continue
        picked.append((entry.name, ts))
    picked.sort(key=lambda item: item[1])
    return picked


def labels_of(rec):
    """The three groups a record belongs to."""
    machine = rec["machine"] or NO_MACHINE
    model = rec["model"] or UNKNOWN_MODEL
    return [("machine_model", machine, model), ("machine", machine, ""), ("fleet", "", "")]


def new_acc():
    return {"slices": 0, "requests": 0, "sessions": 0,
            "group_prefixes": [], "pair_hist": Counter(), "body_pair_hist": Counter()}


def feed(acc, records):
    """Feed one slice's attributed records of a group into its accumulator."""
    values = [(r["session"], r["system"]) for r in records]
    acc["slices"] += 1
    acc["requests"] += len(records)
    acc["sessions"] += len({s for s, _ in values})
    gp = group_prefix([v for _, v in values])
    if gp is not None:
        acc["group_prefixes"].append(gp)
    pairs, hist = pairwise_prefix_stats(values)
    acc["pair_hist"].update(hist)
    sampled = [(r["session"], r["body"]) for r in records if r["body"] is not None]
    _bpairs, bhist = pairwise_prefix_stats(sampled)
    acc["body_pair_hist"].update(bhist)


def summarize(acc):
    """Percentile summary of one group's accumulator."""
    gp = acc["group_prefixes"]
    pairs = sum(acc["pair_hist"].values())
    below = sum(v for k, v in acc["pair_hist"].items() if k < 300)
    body = sum(acc["body_pair_hist"].values())
    body_ge_4k = sum(v for k, v in acc["body_pair_hist"].items() if k >= 4096)
    return {
        "slices": acc["slices"],
        "requests": acc["requests"],
        "sessions": acc["sessions"],
        "slices_with_group_prefix": len(gp),
        "group_system_prefix": percentiles(histogram(gp)),
        "pairwise_system_prefix": percentiles(acc["pair_hist"]),
        "pairs": pairs,
        "pairs_below_300": below,
        "share_pairs_below_300": (below / pairs) if pairs else None,
        "body_pairs": body,
        "body_pairwise_prefix": percentiles(acc["body_pair_hist"]),
        "body_pairs_ge_4096": body_ge_4k,
    }


def histogram(values):
    """Counter of the values."""
    h = Counter()
    for v in values:
        h[v] += 1
    return h


def percentiles(hist):
    """n, min, p10, p50, p90, max from a histogram of prefix lengths.

    The index convention is the one of the 24/10 census: the median is the
    value at the sorted index total//2, and p_k is the value at the sorted
    index floor(k * total) - no interpolation, so a histogram and a plain
    list give the same answer.
    """
    total = sum(hist.values())
    if not total:
        return {"n": 0, "min": None, "p10": None, "p50": None, "p90": None, "max": None}
    keys = sorted(hist)

    def at(index):
        cum = 0
        for v in keys:
            cum += hist[v]
            if cum > index:
                return v
        return keys[-1]

    return {"n": total, "min": keys[0],
            "p10": at(min(total - 1, int(0.10 * total))),
            "p50": at(min(total - 1, total // 2)),
            "p90": at(min(total - 1, int(0.90 * total))),
            "max": keys[-1]}


def tok(n):
    """bytes/4 estimate - the engine note's convention."""
    return round(n / 4) if n is not None else None


def cell(p, name, with_tok=False):
    v = p[name]
    if v is None:
        return "-"
    return "%d" % v if not with_tok else "%d/%d" % (v, tok(v))


def run_census(args):
    """The whole census. Returns the report dict."""
    names = enumerate_window(args.dir, args.since, args.until)
    report = {
        "window": {"since": args.since, "until": args.until,
                   "files_in_window": len(names)},
        "slice_seconds": args.slice_seconds,
        "representative": args.representative,
        "seed": args.seed,
        "body_sample_rate": args.body_sample_rate,
        "requests_read": 0, "attributed": 0, "unattributed": 0,
        "without_system": 0, "read_errors": 0, "cold_representatives": 0,
        "groups": [],
    }
    if not names:
        return report

    rng = random.Random(args.seed)
    slices = defaultdict(list)
    body_flags = {}
    for fn, ts in names:
        slices[slice_index(ts, args.slice_seconds)].append(fn)
        body_flags[fn] = rng.random() < args.body_sample_rate
    report["slices"] = len(slices)

    accs = defaultdict(new_acc)
    seen_sessions = set()
    pool = ThreadPoolExecutor(max_workers=args.workers)
    started = time.time()
    done = 0
    try:
        for sindex in sorted(slices):
            futures = [pool.submit(read_capture, os.path.join(args.dir, fn),
                                   body_flags[fn]) for fn in slices[sindex]]
            records = []
            for fut in futures:
                rec = fut.result()
                if rec is None:
                    report["read_errors"] += 1
                    continue
                records.append(rec)
            report["requests_read"] += len(records)
            attr = [r for r in records if r["session"]]
            report["unattributed"] += len(records) - len(attr)
            report["attributed"] += len(attr)
            if args.representative == "cold":
                # The slices are walked in time order, so the first sighting
                # of a session IS its earliest request: the cache-cold shape.
                cold = []
                for rec in attr:
                    if rec["session"] in seen_sessions:
                        continue
                    seen_sessions.add(rec["session"])
                    cold.append(rec)
                report["cold_representatives"] += len(cold)
                attr = cold
            with_sys = [r for r in attr if r["has_system"]]
            report["without_system"] += len(attr) - len(with_sys)
            if with_sys:
                buckets = defaultdict(list)
                for rec in with_sys:
                    for label in labels_of(rec):
                        buckets[label].append(rec)
                for label, items in buckets.items():
                    feed(accs[label], items)
            done += 1
            if done % PROGRESS_EVERY == 0:
                sys.stderr.write("progress: %d/%d slices, %d requests, %.0f s\n"
                                 % (done, len(slices), report["requests_read"],
                                    time.time() - started))
                sys.stderr.flush()
    finally:
        pool.shutdown()
    report["seconds"] = round(time.time() - started, 1)

    for label in sorted(accs):
        row = summarize(accs[label])
        row["group"] = {"kind": label[0], "machine": label[1], "model": label[2]}
        report["groups"].append(row)
    return report


def print_report(report):
    """Human-readable tables. Names and numbers only."""
    window = report["window"]
    print("prefix-concurrent.py - #640 head figure, time-sliced concurrency mode")
    print("window : %s -> %s (%d req files)" % (
        window["since"], window["until"], window["files_in_window"]))
    print("slice  : %d s | representative=%s | body sample rate=%.2f | seed=%s | %s s"
          % (report["slice_seconds"], report.get("representative", "all"),
             report["body_sample_rate"], report["seed"],
             report.get("seconds", "-")))
    print("read   : %d requests | %d attributed | %d unattributed | %d without system | %d errors"
          % (report["requests_read"], report["attributed"], report["unattributed"],
             report["without_system"], report["read_errors"]))
    print("slices : %d" % report.get("slices", 0))
    if not report["groups"]:
        print("no group with an attributed request carrying a system prompt")
        return
    print("")
    print("SYSTEM prefix, concurrent DIFFERENT-session pairs of a slice (bytes; ~tok = bytes/4)")
    print("%-16s %-24s %6s %6s %6s | %11s %11s %11s %6s | %11s %6s" % (
        "machine", "model", "slices", "reqs", "sess",
        "grp p50", "pair p50", "pair max", "<300B", "body p50*", ">=4kB"))
    for row in report["groups"]:
        if row["group"]["kind"] != "machine_model":
            continue
        print("%-16s %-24s %6d %6d %6d | %11s %11s %11s %6s | %11s %6d" % (
            row["group"]["machine"], row["group"]["model"],
            row["slices"], row["requests"], row["sessions"],
            cell(row["group_system_prefix"], "p50", True),
            cell(row["pairwise_system_prefix"], "p50", True),
            cell(row["pairwise_system_prefix"], "max"),
            ("%.0f%%" % (100 * row["share_pairs_below_300"]))
            if row["share_pairs_below_300"] is not None else "-",
            cell(row["body_pairwise_prefix"], "p50"),
            row["body_pairs_ge_4096"]))
    print("")
    print("GROUP prefix common to ALL concurrent sessions of a slice (bytes): p10 / p50 / max")
    print("%-16s %-24s %10s %9s %11s" % ("machine", "model", "grp p10", "grp p50", "grp max"))
    for row in report["groups"]:
        if row["group"]["kind"] != "machine_model":
            continue
        gp = row["group_system_prefix"]
        print("%-16s %-24s %10s %9s %11s" % (
            row["group"]["machine"], row["group"]["model"],
            cell(gp, "p10", True), cell(gp, "p50", True), cell(gp, "max", True)))
    print("")
    print("PER MACHINE (all its models) and FLEET:")
    for row in report["groups"]:
        if row["group"]["kind"] == "machine_model":
            continue
        gp = row["group_system_prefix"]
        pp = row["pairwise_system_prefix"]
        name = row["group"]["machine"] or "(fleet)"
        print("  %-16s slices=%d reqs=%d | grp p50 %s | pair p50 %s, max %s, <300B %s | pairs=%d" % (
            name, row["slices"], row["requests"],
            cell(gp, "p50", True), cell(pp, "p50", True), cell(pp, "max"),
            ("%.0f%%" % (100 * row["share_pairs_below_300"]))
            if row["share_pairs_below_300"] is not None else "-",
            row["pairs"]))
    print("")
    print("* body figures are SAMPLED: only files drawn by the seeded body sample carry")
    print("  their canonical body; pairs are formed among those, per slice and group.")


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--dir", required=True, help="capture dir (req-*.json)")
    ap.add_argument("--since", default=None,
                    help="filename ts lower bound (inclusive); %s" % BOUND_FORMS)
    ap.add_argument("--until", default=None,
                    help="filename ts upper bound (exclusive); same forms as --since")
    ap.add_argument("--slice-seconds", type=int, default=60,
                    help="concurrency slice width in seconds (default 60)")
    ap.add_argument("--workers", type=int, default=DEFAULT_WORKERS)
    ap.add_argument("--representative", choices=("all", "cold"), default="all",
                    help="'all' = every request of the slice (the instant "
                         "reading); 'cold' = only the earliest request of each "
                         "session (the 24/10 census' shape)")
    ap.add_argument("--body-sample-rate", type=float, default=BODY_SAMPLE_RATE,
                    help="share of files kept with their canonical body "
                         "(default %.2f)" % BODY_SAMPLE_RATE)
    ap.add_argument("--seed", default="prefix-concurrent")
    ap.add_argument("--json", dest="json_out", default=None)
    args = ap.parse_args(argv)

    if args.slice_seconds < 1:
        print("--slice-seconds must be >= 1")
        return 2
    if args.workers < 1:
        print("--workers must be >= 1")
        return 2
    if not os.path.isdir(args.dir):
        # A missing directory is a wrong invocation, not an instrument
        # failure: exit 2 with a readable line, like payg-by-role.py, never
        # a traceback.
        print("--dir %s is not a directory (expected the capture dir of req-*.json)"
              % args.dir)
        return 2
    try:
        # Normalised here too, so the report prints the bound that was
        # APPLIED and a malformed bound exits 2 before any file is read.
        if args.since:
            args.since = normalize_bound(args.since)
        if args.until:
            args.until = normalize_bound(args.until)
    except ValueError as exc:
        print(exc)
        return 2
    if args.since and args.until and args.since >= args.until:
        print("--since must be earlier than --until (got %s -> %s)"
              % (args.since, args.until))
        return 2
    report = run_census(args)
    if args.json_out:
        with open(args.json_out, "w", encoding="utf-8") as fh:
            json.dump(report, fh, indent=1, default=str)
    print_report(report)
    return 0 if report["requests_read"] else 1


if __name__ == "__main__":
    sys.exit(main())
