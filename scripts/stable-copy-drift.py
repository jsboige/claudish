#!/usr/bin/env python3
"""Is the stable copy a scheduled task runs still the committed one? (#1242)

The sidecar-host watchdog is deployed as a STABLE COPY outside the repo
(<ClaudishHome>/bin, module in bin/lib) so that a branch switch cannot remove
the file a scheduled task runs. The price of that design is drift: on
2026-12-04 the po-2028 seat was still running its 2026-11-21 copy, 13 days
and six commits later. Among them #1376/#1386 -- the #1242 instrument that
names a missing cycle -- so the journal held 0 `GAP:` line over 2 MB while
the detector had been "delivered" for a day. The witness was there all along
(`copy_mtime=` on every verdict line) and nothing compared it with the repo.

This organ does. Two halves, because they answer different questions:

  - the FILES: is each stable copy the content committed at --ref? A copy
    that differs is dated by the commit whose blob it matches -- by CONTENT,
    never by ancestry: a squash merge rewrites the commit, and an ancestry
    test answers "not in main" for a copy byte-identical to main's own blob;
  - the JOURNAL: which file EXECUTED last? The file on disk is only what
    will run next; `copy_mtime=` on the last verdict line names what ran.

Usage:
    python scripts/stable-copy-drift.py [--repo DIR] [--ref REF] [--claudish-home DIR]

Exit: 0  every stable copy is the committed one, or this seat runs none
      1  drift: a copy differs, or one of the pair is missing
      2  instrument error -- NOT a verdict (no git, ref unresolvable)

ASCII output only: the seats run their organs with stdio on cp1252 (#1186).
"""
from __future__ import annotations

import argparse
import hashlib
import os
import re
import subprocess
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

# (path in the repo, path under <ClaudishHome>) -- the stable layout is flat.
PAIRS = (
    ("scripts/claudish-sidecar-host-watchdog.ps1", "bin/claudish-sidecar-host-watchdog.ps1"),
    ("scripts/lib/claudish-engine.psm1", "bin/lib/claudish-engine.psm1"),
)
LOG_NAME = "sidecar-host-watchdog.log"
# How far back a deployed copy may be dated: commits of --ref touching the file.
MAX_HISTORY = 60
# copy_mtime and the filesystem mtime come from the same clock; 2 s absorbs
# the rounding of the 'o' format and nothing real.
MTIME_TOLERANCE_SEC = 2.0

_COPY_MTIME = re.compile(r"copy_mtime=(\S+)")
_ISO = re.compile(
    r"(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:\d{2})?"
)


class InstrumentError(RuntimeError):
    """The reader could not measure. Never reported as a healthy or drifting seat."""


def norm(raw: bytes) -> bytes:
    """One line ending: a copy taken from an autocrlf checkout is not a drift."""
    return raw.replace(b"\r\n", b"\n")


def _run(repo: Path, *args: str):
    """One git invocation, a missing `git` binary included.

    A bare `subprocess.run(["git", ...])` raises `FileNotFoundError`, which escaped
    `main()`'s `except InstrumentError` and exited 1 -- the DRIFT band. That is the
    class this docstring forbids: a broken instrument reported as a verdict (ai-01
    review of 04/12 on #1423). Every probe goes through here, the two direct ones
    (`blob_at`, `commits_since`) included.
    """
    try:
        return subprocess.run(["git", "-C", str(repo), *args], capture_output=True)
    except OSError as exc:
        raise InstrumentError("git %s: %s" % (" ".join(args), exc)) from exc


def git(repo: Path, *args: str) -> bytes:
    out = _run(repo, *args)
    if out.returncode != 0:
        detail = out.stderr.decode("utf-8", "replace").strip().splitlines()
        raise InstrumentError("git %s: %s" % (" ".join(args), detail[0] if detail else "rc=%d" % out.returncode))
    return out.stdout


def blob_at(repo: Path, ref: str, path: str) -> bytes | None:
    """The file's content at ref, or None when it does not exist there."""
    probe = _run(repo, "cat-file", "-e", "%s:%s" % (ref, path))
    if probe.returncode != 0:
        return None
    return git(repo, "show", "%s:%s" % (ref, path))


def matching_commit(repo: Path, ref: str, path: str, content: bytes, limit: int = MAX_HISTORY):
    """(full sha, day) of the newest commit on ref whose blob for path IS content, else None."""
    rows = git(repo, "log", "--format=%H%x09%cs", "-n", str(limit), ref, "--", path)
    for line in rows.decode("ascii", "replace").splitlines():
        sha, _, day = line.partition("\t")
        if not sha.strip():
            continue
        try:
            if norm(git(repo, "show", "%s:%s" % (sha.strip(), path))) == content:
                return sha.strip(), day.strip()
        except InstrumentError:
            continue  # a commit that no longer carries the path
    return None


def commits_since(repo: Path, ref: str, path: str, commit: str):
    """Non-merge commits on ref, after commit, touching path; None when commit is not on ref."""
    probe = _run(repo, "merge-base", "--is-ancestor", commit, ref)
    if probe.returncode != 0:
        return None
    count = git(repo, "rev-list", "--count", "--no-merges", "%s..%s" % (commit, ref), "--", path)
    count = count.decode("ascii", "replace").strip()
    return int(count) if count.isdigit() else None


def utc_dt(text: str):
    """Parse the journal's ISO-8601 stamps (7 fractional digits on Windows), or None."""
    m = _ISO.match(text.strip())
    if not m:
        return None
    year, month, day, hour, minute, second = (int(m.group(i)) for i in range(1, 7))
    micro = int((m.group(7) or "0")[:6].ljust(6, "0"))
    offset = 0
    zone = m.group(8)
    if zone and zone not in ("Z", "z"):
        offset = (1 if zone[0] == "+" else -1) * (int(zone[1:3]) * 3600 + int(zone[4:6]) * 60)
    moment = datetime(year, month, day, hour, minute, second, micro, tzinfo=timezone.utc)
    return moment - timedelta(seconds=offset)


def last_execution(home: Path, log_name: str = LOG_NAME, tail_bytes: int = 65536):
    """(journal stamp, copy_mtime) of the newest verdict line, else None."""
    path = home / log_name
    if not path.is_file():
        return None
    with open(path, "rb") as handle:
        size = handle.seek(0, os.SEEK_END)
        handle.seek(max(0, size - tail_bytes))
        raw = handle.read()
    for line in reversed(raw.splitlines()):
        text = line.decode("utf-8", "replace")
        found = _COPY_MTIME.search(text)
        if found:
            return text.split(" ", 1)[0], found.group(1)
    return None


def _fmt(moment: datetime) -> str:
    return moment.strftime("%Y-%m-%dT%H:%M:%SZ")


def report(repo: Path, ref: str, home: Path) -> int:
    git(repo, "rev-parse", "--verify", "--quiet", ref)
    short = git(repo, "rev-parse", "--short", ref).decode("ascii", "replace").strip()
    print("== stable-copy drift (ref %s @ %s)" % (ref, short))
    print("   repo %s | stable home %s" % (repo, home))
    present = absent = differing = 0
    for repo_path, stable_rel in PAIRS:
        committed = blob_at(repo, ref, repo_path)
        if committed is None:
            raise InstrumentError("%s does not exist at %s -- the PAIRS table is stale" % (repo_path, ref))
        want = norm(committed)
        stable = home / stable_rel
        if not stable.is_file():
            absent += 1
            print("%-44s ABSENT" % stable_rel)
            continue
        present += 1
        have = norm(stable.read_bytes())
        if have == want:
            print("%-44s IDENTICAL   %7d B  sha %s" % (stable_rel, len(want), hashlib.sha256(want).hexdigest()[:12]))
            continue
        differing += 1
        found = matching_commit(repo, ref, repo_path, have)
        if found is None:
            print("%-44s DIFFERENT   deployed %d B matches NO commit among the last %d on %s | %s has %d B"
                  % (stable_rel, stable.stat().st_size, MAX_HISTORY, ref, ref, len(committed)))
            continue
        since = commits_since(repo, ref, repo_path, found[0])
        tail = ("%d commit(s) on %s touch it since" % (since, ref)) if since is not None else "not an ancestor of %s" % ref
        print("%-44s DIFFERENT   deployed %d B = the blob of %s (%s) | %s has %d B | %s"
              % (stable_rel, stable.stat().st_size, found[0][:8], found[1], ref, len(committed), tail))

    if present == 0:
        print("NO-STABLE-COPY: none of the %d files is under %s" % (len(PAIRS), home))
        print("VERDICT: NO-STABLE-COPY (this seat runs no stable copy -- neither healthy nor drifting)")
        return 0

    # The journal half. Only the script carries copy_mtime; the module is
    # witnessed by nothing, which is why its comparison above is file-only.
    witness = last_execution(home)
    if witness is None:
        print("last execution: no verdict line with copy_mtime= in %s" % (home / LOG_NAME))
    else:
        stamp, copy_mtime = witness
        stable_script = home / PAIRS[0][1]
        ran = utc_dt(copy_mtime)
        if not stable_script.is_file():
            reading = "the stable script it would name is ABSENT"
        elif ran is None:
            reading = "copy_mtime unreadable"
        else:
            on_disk = datetime.fromtimestamp(stable_script.stat().st_mtime, tz=timezone.utc)
            gap = (ran - on_disk).total_seconds()
            if abs(gap) <= MTIME_TOLERANCE_SEC:
                reading = "the stable script is the one that ran"
            elif gap < 0:
                reading = "the copy on disk is NEWER -- the next tick runs it"
            else:
                reading = "the task last ran ANOTHER file than the stable copy"
        print("last execution: %s  copy_mtime=%s  -> %s" % (stamp, copy_mtime, reading))

    if absent:
        print("VERDICT: DRIFT (%d of %d missing, %d differ) -- the task goes inert at its next tick"
              % (absent, len(PAIRS), differing))
        return 1
    if differing:
        print("VERDICT: DRIFT (%d of %d differ from %s)" % (differing, len(PAIRS), ref))
        return 1
    print("VERDICT: IDENTICAL (%d of %d are the committed content)" % (len(PAIRS), len(PAIRS)))
    return 0


def main(argv=None) -> int:
    here = Path(__file__).resolve().parents[1]
    default_home = os.path.join(os.environ.get("USERPROFILE") or os.path.expanduser("~"), ".claudish")
    parser = argparse.ArgumentParser(description="Is the stable copy a scheduled task runs still the committed one?")
    parser.add_argument("--repo", default=str(here), help="a checkout of this repository (default: the one holding this file)")
    parser.add_argument("--ref", default="origin/main", help="what the stable copy should be (default: origin/main)")
    parser.add_argument("--claudish-home", default=default_home, help="where the stable copy and the journal live")
    args = parser.parse_args(argv)
    try:
        return report(Path(args.repo), args.ref, Path(args.claudish_home))
    except InstrumentError as exc:
        print(("INSTRUMENT-ERROR: %s" % exc).encode(sys.stdout.encoding or "utf-8", errors="backslashreplace").decode(sys.stdout.encoding or "utf-8"))
        print("VERDICT: UNKNOWN (an instrument error is not a verdict)")
        return 2


if __name__ == "__main__":
    sys.exit(main())
