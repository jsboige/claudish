#!/usr/bin/env python3
"""harness-census.py -- fleet census of the always-loaded instruction bundle (EPIC #1316).

What every lane carries in EVERY request, read on the hub's request captures:
the files announced as `Contents of <path>` inside its harness blocks (global
CLAUDE.md and rules, the repo's CLAUDE.md and rules, the seat's MEMORY.md --
keyed by SEAT, `machine:lane`, never by a project directory), per lane, per
seat and per carrier file. Prints SIZES and path tails only -- never a
byte of content, never a full path (a path names a user; a workspace name is
a table axis -- lib/cwd_lane.py).

    python -I scripts/harness-census.py <capture_dir> [--since=2026-11-30T06]
        [--until=2026-11-30T14] [--per-machine=250] [--json]

Run it ON THE HUB, against its own disk. Listing the window opens every
capture in it (first 2 000 bytes) to read its machine, before any sampling.
Over UNC that cost ~0.11 s per capture from ai-01 (30/11, merge note on
#1318): an 8 h working-day window (~14 k captures) takes ~25 min there,
against seconds on the hub.

This is the "before/after" instrument of the slimming campaign: a child issue
of #1316 closes on a census run over the SAME window shape (06:00 -> 14:00Z,
working day), never on a lane's announcement or an on-disk size.

Unit: CHARACTERS (doctrine L2 of #23). Tokens depend on the tokenizer and do
not compare across lanes.

--------------------------------------------------------------------------
FIVE TRAPS. Each gives a WRONG AND PLAUSIBLE number.
--------------------------------------------------------------------------

1) TWO PARSERS DRIFT. Finding the harness blocks and splitting them into
   files is harness-injection-measure.py's job (its traps 7 and 8: blocks
   are not guaranteed in messages[0], and a condensation re-injects them
   further down). This census IMPORTS `harness_blocks` and `CONTENTS_OF`
   from it -- one copy of the rule, never two.

2) BUNDLE vs RE-INJECTION. Per request, a path is counted ONCE, at its
   largest occurrence: the bundle "as loaded". A file re-injected after a
   condensation costs the window a second time, but it does not make the
   bundle bigger. Summing occurrences would report a 330 k bundle as 600 k.

3) THE LAST FILE OF A BLOCK. A block's last `Contents of` runs to the end of
   the text block, which can hold other reminders after the harness. Each
   segment is cut at the `</system-reminder>` that closes it, when there is
   one.

4) SAMPLING. Per machine, captures are taken evenly across the window, at
   most --per-machine; a machine's population estimate is its sample scaled
   by (machine captures / sample size). A machine with few captures is read
   in full. "Volume" = estimated requests x median size of the file.

5) COVERAGE. Only requests the hub captured are seen. A NOMINAL side-car's
   requests are captured at the hub; an AUTONOMOUS side-car's, or a lane
   served without the hub, are not. The census is blind to them and the
   header says so -- an absent lane is "not seen", never "slim".
--------------------------------------------------------------------------
"""
import argparse
import collections
import importlib.util
import json
import os
import re
import statistics
import sys

_HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, _HERE)
from lib.cwd_lane import lane_key  # noqa: E402

_SPEC = importlib.util.spec_from_file_location(
    "harness_injection_measure", os.path.join(_HERE, "harness-injection-measure.py"))
_HIM = importlib.util.module_from_spec(_SPEC)
_SPEC.loader.exec_module(_HIM)

REQ_RE = re.compile(r"^req-\d+-\d+-(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3})Z-.+\.json$")
MACH_RE = re.compile(rb'"machine":\s*"([^"]*)"')
NO_MACHINE = "(none)"
CLOSE = "</system-reminder>"
GLOBAL_RE = re.compile(r"^(?:[a-z]:/users/[^/]+|/home/[^/]+|/root)/\.claude/")


def bound_key(stamp):
    """`2026-11-30T06` or `2026-11-30T06:00` -> the capture file name's dashed form."""
    return stamp.replace(":", "-") if stamp else stamp


def machine_token(machine):
    """The captured machine id as a key token; `?` when the capture carries none.

    The census reads the machine from the capture's own `machine` field -- the
    `X-Claudish-Machine` the client sent, captured by the hub (#1612). A capture
    without one is bucketed explicitly, never dropped and never fused into a
    neighbour's row.
    """
    if not machine or machine == NO_MACHINE:
        return "?"
    return machine


def carriers(body):
    """{path: chars} for one request body -- each path once, largest occurrence (trap 2)."""
    seen = {}
    for _mi, _bi, text in _HIM.harness_blocks(body):
        pos = [(m.start(), m.group(1).strip()) for m in _HIM.CONTENTS_OF.finditer(text)]
        for i, (start, path) in enumerate(pos):
            end = pos[i + 1][0] if i + 1 < len(pos) else len(text)
            close = text.find(CLOSE, start, end)
            if close >= 0:
                end = close  # trap 3
            if not path.lower().endswith(".md"):
                continue
            seen[path] = max(seen.get(path, 0), end - start)
    return seen


def owner_of(path, lane=None, machine=None):
    """(owner, tail) -- the table axis of a carrier file, never its full path.

    A MEMORY.md is named by its SEAT -- the captured machine, then the request's
    lane (`lane_key`, the cwd basename) -- never by its project directory: that
    directory encodes the workspace's full path, and a workspace under a home
    folder encodes the user's name (`C--Users-<name>-...`) -- follow-up of
    #1318. The machine is the id CAPTURED with the request
    (`X-Claudish-Machine`), never a path segment (#1612): a capture that
    carries none lands in the explicit `?` bucket, and its row is never
    dropped.
    """
    p = path.replace("\\", "/")
    low = p.lower()
    segs = p.split("/")
    lsegs = [s.lower() for s in segs]
    if "/.claude/projects/" in low and low.endswith("/memory/memory.md"):
        return "memory", f"{machine_token(machine)}:{lane or '?'}/MEMORY.md"
    if GLOBAL_RE.match(low):
        i = lsegs.index(".claude")
        return "global", "/".join(segs[i:])
    if ".claude" in lsegs:
        i = lsegs.index(".claude")
        return (segs[i - 1] if i > 0 else "?"), "/".join(segs[i:])
    return (segs[-2] if len(segs) > 1 else "?"), segs[-1]


def sample_evenly(names, per):
    """At most `per` names, evenly spaced across the (sorted) list (trap 4)."""
    if per <= 0 or len(names) <= per:
        return list(names)
    step = len(names) / per
    return [names[int(i * step)] for i in range(per)]


def read_capture(cdir, name, nbytes):
    """(bytes, None), or (None, why) when the capture was not read.

    `why` is "vanished" on FileNotFoundError and "open_failed" on any other
    OSError, at open or at read. Only the exception class is known: a rotated
    capture and a share that stopped resolving both raise FileNotFoundError
    (21 s per open on an unreachable host, 01/12), and a holder that shares
    nothing raises PermissionError. Counted apart, since a refused open is
    no rotation."""
    try:
        with open(os.path.join(cdir, name), "rb") as f:
            return f.read(nbytes), None
    except FileNotFoundError:
        return None, "vanished"
    except OSError:
        return None, "open_failed"


def list_captures(cdir, since, until):
    """({machine: [file names]}, skipped, listed) in the window, by the file name's stamp (no open for the bound).

    `skipped` counts the captures the scan picked that were not read at their head
    read, by reason (read_capture). `listed` is how many the scan picked."""
    lo, hi = bound_key(since), bound_key(until)
    picked = []
    with os.scandir(cdir) as it:
        for e in it:
            m = REQ_RE.match(e.name)
            if not m:
                continue
            ts = m.group(1)
            if lo and ts < lo:
                continue
            if hi and ts >= hi:
                continue
            picked.append((ts, e.name))
    picked.sort()
    by_machine = collections.defaultdict(list)
    skipped = collections.Counter()
    for _ts, name in picked:
        head, why = read_capture(cdir, name, 2000)
        if head is None:
            skipped[why] += 1
            continue
        mm = MACH_RE.search(head)
        by_machine[(mm.group(1).decode("utf-8", "replace") if mm else "") or NO_MACHINE].append(name)
    return by_machine, skipped, len(picked)


def census(cdir, since, until, per):
    by_machine, skipped, listed = list_captures(cdir, since, until)
    lane_n = collections.Counter()
    lane_pop = collections.Counter()
    lane_bundle = collections.defaultdict(list)
    f_sizes = collections.defaultdict(list)
    f_lanes = collections.defaultdict(set)
    f_pop = collections.Counter()
    seat_of = {}  # (#1629) a memory row's seat, carried as data -- never split back
    unreadable = 0
    for mach, names in sorted(by_machine.items()):
        sample = sample_evenly(names, per)
        scale = len(names) / max(1, len(sample))
        for name in sample:
            raw, why = read_capture(cdir, name, -1)
            if raw is None:
                # Not read at its sample read: not sampled. The population it stood
                # for (scale) stays in the estimate of its lane, so the count says so.
                skipped[why] += 1
                continue
            try:
                body = json.loads(raw)["body"]
            except Exception:
                unreadable += 1
                continue
            lane, _cc = lane_key(raw)
            key = (mach, lane or "(non-cc)")
            lane_n[key] += 1
            lane_pop[key] += scale
            seen = carriers(body)
            if seen:
                lane_bundle[key].append(sum(seen.values()))
            for path, size in seen.items():
                ow = owner_of(path, key[1], mach)
                if ow[0] == "memory":
                    token = machine_token(mach)
                    seat_of[ow] = None if token == "?" else token
                f_sizes[ow].append(size)
                f_lanes[ow].add(f"{mach.replace('myia-', '')}:{key[1]}")
                f_pop[ow] += scale
    lanes = []
    for key in sorted(lane_n, key=lambda k: -lane_pop[k]):
        bl = lane_bundle.get(key, [])
        lanes.append({
            "machine": key[0], "lane": key[1],
            "est_requests": round(lane_pop[key]), "sampled": lane_n[key],
            "with_bundle_pct": round(100.0 * len(bl) / lane_n[key], 1),
            "median_bundle_chars": int(statistics.median(bl)) if bl else 0,
        })
    files = []
    for ow, sizes in f_sizes.items():
        med = statistics.median(sizes)
        row = {
            "owner": ow[0], "file": ow[1], "median_chars": int(med),
            "lanes": len(f_lanes[ow]), "est_chars": round(f_pop[ow] * med),
        }
        # The seat axis of a memory index: the captured machine it belongs to
        # (#1612). The other carriers are fleet-wide files -- the global
        # CLAUDE.md and the rules -- and carry no machine: their key stays
        # absent rather than empty, so a reader can tell "no axis" from
        # "the ? bucket".
        if ow[0] == "memory":
            row["machine"] = seat_of.get(ow)
        files.append(row)
    files.sort(key=lambda r: -r["est_chars"])
    return {
        "window": {"since": since, "until": until},
        "listed": listed,
        "captures": {m: len(v) for m, v in sorted(by_machine.items())},
        "per_machine_cap": per,
        "unreadable": unreadable,
        "vanished": skipped["vanished"],
        "open_failed": skipped["open_failed"],
        "lanes": lanes,
        "files": files,
        "est_total_chars": sum(r["est_chars"] for r in files),
        "coverage": "hub-captured requests only; AUTONOMOUS side-cars and hub-less lanes are not seen",
    }


def render(res, top):
    w = res["window"]
    out = [f"window {w['since'] or '(start)'} -> {w['until'] or '(now)'}Z : "
           f"{sum(res['captures'].values())} request captures, sample <= {res['per_machine_cap']} per machine",
           f"coverage: {res['coverage']}"]
    out += [f"  {m}: {n}" for m, n in res["captures"].items()]
    if res["unreadable"]:
        out.append(f"  unreadable captures skipped: {res['unreadable']}")
    if res.get("open_failed"):
        out.append(f"  open-failed captures skipped: {res['open_failed']} (another OSError at their open or read)")
    if res.get("vanished"):
        out.append(f"  vanished captures skipped: {res['vanished']} (FileNotFoundError at their open or read: "
                   "a rotated capture, or a share that stopped resolving)")
    out.append("\n## per lane (est. requests | sampled | share with a bundle | median bundle, chars)")
    for r in res["lanes"]:
        out.append(f"  {r['machine'].replace('myia-', ''):9s} {r['lane'][:34]:34s} "
                   f"est.req={r['est_requests']:7d} sampled={r['sampled']:4d} "
                   f"with-bundle={r['with_bundle_pct']:5.1f}% median={r['median_bundle_chars']:8,d}")
    by_owner = collections.defaultdict(list)
    for r in res["files"]:
        by_owner[r["owner"]].append(r)
    out.append("\n## per carrier file (median chars | lanes | est. volume, M chars)")
    for owner, rows in sorted(by_owner.items(), key=lambda kv: -sum(r["est_chars"] for r in kv[1])):
        out.append(f"\n### owner={owner}  files={len(rows)}  "
                   f"est.volume={sum(r['est_chars'] for r in rows) / 1e6:,.0f}M")
        for r in rows[:top]:
            out.append(f"  {r['median_chars']:7,d}  lanes={r['lanes']:2d}  "
                       f"vol={r['est_chars'] / 1e6:8.1f}M  {r['file']}")
        if len(rows) > top:
            out.append(f"  (+{len(rows) - top} more)")  # (#1629) a cut table says so
    out.append(f"\nestimated total: {res['est_total_chars'] / 1e9:.2f} G chars over the window")
    return "\n".join(out)


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n", 1)[0])
    ap.add_argument("capture_dir")
    ap.add_argument("--since", default=None, help="window start, YYYY-MM-DDTHH[:MM] UTC")
    ap.add_argument("--until", default=None, help="window end (exclusive), same form")
    ap.add_argument("--per-machine", type=int, default=250)
    ap.add_argument("--top", type=int, default=40, help="files printed per owner")
    ap.add_argument("--json", action="store_true")
    a = ap.parse_args(argv)
    if not os.path.isdir(a.capture_dir):
        print(f"capture dir not found: {a.capture_dir}", file=sys.stderr)
        return 2
    res = census(a.capture_dir, a.since, a.until, a.per_machine)
    if not res["listed"]:
        print("no request capture in the window -- check --since/--until and the directory",
              file=sys.stderr)
        return 1
    if not res["lanes"]:
        # Listed, none read: at a head read, at a sample read, or no body parsed. An
        # empty table would read as a slim fleet, and the bare "no request capture"
        # as a quiet window, so the counts are named and the run fails instead.
        print(f"{res['listed']} captures listed, none read "
              f"(vanished {res['vanished']}, open-failed {res['open_failed']}, "
              f"unreadable {res['unreadable']}) -- not an empty window",
              file=sys.stderr)
        return 1
    print(json.dumps(res, ensure_ascii=False, indent=1) if a.json else render(res, a.top))
    return 0


if __name__ == "__main__":
    sys.exit(main())
