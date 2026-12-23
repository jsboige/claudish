#!/usr/bin/env python3
"""Find secrets that landed in hub captures, then move the hit files out of the
compaction's way — counting, never echoing (user 29/11: "dotez-vous d'un organe,
car ça n'est sans doute pas la dernière fois").

A secret reaches a capture whenever a session shows it in a tool turn: every
later request of that session re-sends the turn, so one display becomes
hundreds of files, and the nightly compaction packs them and uploads them
off-site. Three occurrences in a month (28/10, 28/11, 29/11) were handled with
throwaway scripts; this is the shared form.

Two subcommands.

  scan        Reads every selected req-/resp- capture in full and counts, per
              file, the exact bytes of each named secret, plus optional SHAPES
              (a pattern for a secret whose value this seat must not open, e.g.
              the cluster key that lives only in the hub's .env).
  quarantine  Moves the files a scan listed to a quarantine directory on the
              SAME volume: manifest (name, size, sha256) written first, each
              file re-hashed before and after the move, a file changed since
              the scan is left in place and reported.

What it never does: print, log or write a secret value, or any digest of one
(a fingerprint in a report is a dictionary key for whoever holds a candidate
list). Output is per-secret NAME counts and file names only. It never deletes:
the only mutation is os.replace into the quarantine. It never globs the
capture root: one os.scandir pass, selection by the file name's timestamp.

Secret values come from the config's `apiKeys` map, by NAME (--names). A value
shorter than MIN_SECRET_LEN is refused: it would match ordinary text and the
counts would mean nothing.

Exit codes (scan):       0 no hit · 3 hits listed · 1 instrument error
Exit codes (quarantine): 0 every listed file moved · 1 a problem was reported

  python scripts/capture-key-scan.py scan --day 2026-11-29 \
      --config D:/claudish-shadow/config/config.json --names VLLM_API_KEY \
      --shape proxy-key --machine myia-ai-01 --out hits.tsv
  python scripts/capture-key-scan.py quarantine --tsv hits.tsv \
      --dest D:/claudish-shadow/quarantine/keys-2026-11-29 --note "VLLM key, ai-01 session"
  # independent recount: run the same scan again; the target is exit 0.
"""
import argparse
from datetime import datetime, timezone
import hashlib
import json
import os
import re
import sys
import time

DEFAULT_DIR = "D:/claudish-captures"
MIN_SECRET_LEN = 16
NAME_RX = re.compile(r"^(req|resp)-.*?(\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d)")
SHAPES = {
    # the header name (any case), a short separator (": ", "\": \"", escaped
    # quotes), then exactly 64 key characters — the shape of the fleet's
    # cluster key. ALPHABET: [A-Za-z0-9_-]. The live key was measured to fit it
    # on 30/11 (64 lowercase hex, booleans printed only). A value carrying
    # '+', '/', '.' or '=' (base64) is a silent MISS: if the key is ever
    # regenerated in another alphabet, widen the class and re-pin 63/65.
    "proxy-key": re.compile(
        rb"x-proxy-key[^A-Za-z0-9]{1,24}([A-Za-z0-9_\-]{64})(?![A-Za-z0-9_\-])", re.I
    ),
}
HEAD_BYTES = 1024


def load_secrets(config_path, names):
    """name -> value bytes. Raises ValueError with a NAME-only message."""
    with open(config_path, "rb") as fh:
        cfg = json.loads(fh.read().decode("utf-8-sig"))
    store = cfg.get("apiKeys") or {}
    out = {}
    for n in names:
        v = store.get(n)
        if not isinstance(v, str) or not v:
            raise ValueError(f"apiKeys has no non-empty value named {n}")
        if v.startswith("${"):
            raise ValueError(f"apiKeys.{n} is a reference, not a value; scan its target name")
        if len(v) < MIN_SECRET_LEN:
            raise ValueError(f"apiKeys.{n} is shorter than {MIN_SECRET_LEN} characters; counts would be noise")
        out[n] = v.encode("utf-8")
    vals = list(out.values())
    for i, a in enumerate(vals):
        for b in vals[i + 1:]:
            if a in b or b in a:
                raise ValueError("two named secrets contain one another; counts would double")
    return out


def select(capture_dir, day, ts_from, ts_to, kinds):
    """(ts, name) of the root's req-/resp- files, by the timestamp in the name."""
    sel = []
    with os.scandir(capture_dir) as it:
        for e in it:
            m = NAME_RX.match(e.name)
            if not m or m.group(1) not in kinds:
                continue
            ts = m.group(2)
            if day and not ts.startswith(day):
                continue
            if ts_from and ts < ts_from:
                continue
            if ts_to and ts >= ts_to:
                continue
            if not e.is_file(follow_symlinks=False):
                continue
            sel.append((ts, e.name))
    sel.sort()
    return sel


def machine_of(head, machines):
    for m in machines:
        mb = m.encode()
        if b'"machine":"' + mb + b'"' in head or b'"machine": "' + mb + b'"' in head:
            return m
    return None


def cmd_scan(a):
    try:
        secrets = load_secrets(a.config, a.names) if a.names else {}
    except (OSError, ValueError) as exc:
        print(f"ERROR {exc}", file=sys.stderr)
        return 1
    shapes = {}
    for s in a.shape:
        if s not in SHAPES:
            print(f"ERROR unknown shape {s} (known: {', '.join(SHAPES)})", file=sys.stderr)
            return 1
        shapes[s] = SHAPES[s]
    if not secrets and not shapes:
        print("ERROR nothing to look for: give --names and/or --shape", file=sys.stderr)
        return 1
    try:
        sel = select(a.dir, a.day, a.ts_from, a.ts_to, set(a.kinds))
    except OSError as exc:
        print(f"ERROR cannot list {a.dir}: {exc.strerror}", file=sys.stderr)
        return 1
    cols = list(secrets) + [f"shape:{s}" for s in shapes]
    totals = dict.fromkeys(cols, 0)
    distinct = {s: set() for s in shapes}
    scanned = hits = unreadable = off_machine = 0
    t0 = time.time()
    print(f"selected {len(sel)} capture name(s) in {a.dir}", flush=True)
    with open(a.out, "w", encoding="utf-8", newline="\n") as out:
        out.write("name\tsize\tsha256\tmachine\t" + "\t".join(cols) + "\n")
        for i, (_ts, name) in enumerate(sel):
            p = os.path.join(a.dir, name)
            try:
                with open(p, "rb") as fh:
                    data = fh.read()
            except OSError:
                unreadable += 1  # rotated away mid-scan: not a hit, counted
                continue
            mach = machine_of(data[:HEAD_BYTES], a.machine) if a.machine else ""
            if a.machine and mach is None:
                off_machine += 1  # includes files with NO machine field: never a completeness recount
                continue
            scanned += 1
            counts = {n: data.count(v) for n, v in secrets.items()}
            for s, rx in shapes.items():
                toks = rx.findall(data)
                counts[f"shape:{s}"] = len(toks)
                distinct[s].update(toks)
            if any(counts.values()):
                hits += 1
                for c in cols:
                    totals[c] += counts[c]
                out.write(f"{name}\t{len(data)}\t{hashlib.sha256(data).hexdigest()}\t{mach or '-'}\t"
                          + "\t".join(str(counts[c]) for c in cols) + "\n")
                out.flush()
            if a.progress and (i + 1) % a.progress == 0:
                print(f"  {i + 1}/{len(sel)} read, {hits} hit file(s), {time.time() - t0:.0f} s", flush=True)
    skipped = f", skipped by --machine {off_machine}" if a.machine else ""
    print(f"scanned {scanned} file(s), unreadable {unreadable}{skipped}, hit files {hits}, {time.time() - t0:.0f} s")
    for c in cols:
        extra = f", {len(distinct[c[6:]])} distinct token(s)" if c.startswith("shape:") else ""
        print(f"  {c}: {totals[c]} occurrence(s){extra}")
    print(f"hits listed in {a.out}" if hits else "no hit")
    return 3 if hits else 0


def sha256_file(p):
    h = hashlib.sha256()
    with open(p, "rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def read_tsv(paths):
    rows = []
    for p in paths:
        with open(p, encoding="utf-8") as fh:
            header = fh.readline().rstrip("\n").split("\t")
            if header[:3] != ["name", "size", "sha256"]:
                raise ValueError(f"{p} is not a scan TSV (header {header[:3]})")
            for line in fh:
                f = line.rstrip("\n").split("\t")
                if len(f) >= 3 and f[0]:
                    rows.append((f[0], int(f[1]), f[2]))
    return rows


def cmd_quarantine(a):
    try:
        rows = read_tsv(a.tsv)
    except (OSError, ValueError) as exc:
        print(f"ERROR {exc}", file=sys.stderr)
        return 1
    src_drive = os.path.splitdrive(os.path.abspath(a.dir))[0].lower()
    dst_drive = os.path.splitdrive(os.path.abspath(a.dest))[0].lower()
    if src_drive != dst_drive:
        print(f"ERROR quarantine must be on the capture volume ({src_drive or '/'} vs {dst_drive or '/'}): "
              "a cross-volume move is a copy + delete", file=sys.stderr)
        return 1
    os.makedirs(a.dest, exist_ok=True)
    manifest = os.path.join(a.dest, "MANIFEST.tsv")
    new = not os.path.exists(manifest)
    with open(manifest, "a", encoding="utf-8", newline="\n") as mf:
        if new:
            mf.write("name\tsize\tsha256\tnote\n")
        for name, size, sha in rows:
            mf.write(f"{name}\t{size}\t{sha}\t{a.note}\n")
    moved = problems = 0
    for name, size, sha in rows:
        src = os.path.join(a.dir, name)
        dst = os.path.join(a.dest, name)
        if not os.path.exists(src):
            if os.path.exists(dst) and sha256_file(dst) == sha:
                continue  # already quarantined by an earlier run
            print(f"PROBLEM {name}: absent from the root and not in the quarantine")
            problems += 1
            continue
        if os.path.exists(dst):
            print(f"PROBLEM {name}: a file of that name is already in the quarantine; left in place")
            problems += 1
            continue
        if sha256_file(src) != sha:
            print(f"PROBLEM {name}: changed since the scan; left in place, rescan it")
            problems += 1
            continue
        try:
            os.replace(src, dst)  # a rename on the same volume: never copy + delete
        except OSError as exc:
            # e.g. PermissionError on a file the compaction holds open: report, keep going
            print(f"PROBLEM {name}: move failed ({type(exc).__name__}); left in place")
            problems += 1
            continue
        if sha256_file(dst) != sha:
            print(f"PROBLEM {name}: digest differs after the move")
            problems += 1
            continue
        moved += 1
    with open(manifest, "a", encoding="utf-8", newline="\n") as mf:
        stamp = datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")
        mf.write(f"# run {stamp} moved={moved} problems={problems}\n")
    left = sum(1 for name, _s, _h in rows if os.path.exists(os.path.join(a.dir, name)))
    in_dest = sum(1 for e in os.scandir(a.dest) if e.is_file() and e.name != "MANIFEST.tsv")
    print(f"moved {moved} | problems {problems} | listed left in root {left} | files in quarantine {in_dest}")
    return 1 if problems or left else 0


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    sub = ap.add_subparsers(dest="cmd", required=True)
    s = sub.add_parser("scan")
    s.add_argument("--dir", default=DEFAULT_DIR)
    s.add_argument("--day", help="YYYY-MM-DD, matched on the file name's timestamp")
    s.add_argument("--from", dest="ts_from", help="YYYY-MM-DDTHH-MM-SS, inclusive")
    s.add_argument("--to", dest="ts_to", help="YYYY-MM-DDTHH-MM-SS, exclusive")
    s.add_argument("--kinds", nargs="+", default=["req", "resp"], choices=["req", "resp"])
    s.add_argument("--config", help="config.json whose apiKeys hold the named values")
    s.add_argument("--names", type=lambda x: [n for n in x.split(",") if n], default=[])
    s.add_argument("--shape", action="append", default=[])
    s.add_argument("--machine", type=lambda x: [m for m in x.split(",") if m], default=[],
                   help="only read files whose first 1 KB names one of these machines")
    s.add_argument("--progress", type=int, default=0, help="a progress line every N names")
    s.add_argument("--out", required=True)
    q = sub.add_parser("quarantine")
    q.add_argument("--dir", default=DEFAULT_DIR)
    q.add_argument("--tsv", nargs="+", required=True)
    q.add_argument("--dest", required=True)
    q.add_argument("--note", default="")
    a = ap.parse_args(argv)
    if a.cmd == "scan" and a.names and not a.config:
        ap.error("--names needs --config")
    return cmd_scan(a) if a.cmd == "scan" else cmd_quarantine(a)


if __name__ == "__main__":
    sys.exit(main())
