#!/usr/bin/env python3
r"""Census of ONE session's requests from the usage ledger — the reading path
of the #1955 old-reasoning-trim trial.

The trial compares two 24 h windows of the SAME session (the one before the
switch and the one with it) on three figures, per 100 main-thread requests:
condensations, cache-read share, turns ended without a tool call. This script
answers the two figures the LEDGER can answer — the cache-read share and the
ended turns — plus the request counts, the served concretes and the floor the
protocol fixes, and it says plainly what it does NOT answer.

Why the ledger and not the capture corpus: the corpus is 313 905 files on the
hub's production disk (one reader, and never between xx:55 and xx:07 UTC);
the ledger is ONE file per UTC day (`usage-YYYY-MM-DD.ndjson`), already
deployed on the hub (`CLAUDISH_CAPTURE_DIR` -> `/captures/usage-ledger/`).

What is NOT measured here, and why:
  - CONDENSATIONS. A compaction is recognised by its wire shape (both
    instruction phrases inside the LAST user message); the ledger carries no
    request body. Read it with `scripts/compaction-census.py --per-session`
    on the capture corpus, from the seat that holds it.
  - THE FULL SESSION ID. The ledger publishes `session8`, the first 8 hex
    chars of `session_id`; the switch `CLAUDISH_OLD_REASONING_TRIM_SESSIONS`
    compares the FULL id (`metadata.user_id.session_id`, a 36-char UUID),
    exactly. This script accepts the full id as well and truncates it, but it
    CANNOT publish the full id back: read it on the seat, or from one capture
    body. Pasting the 8-char form into the switch scopes NOTHING (and the
    trial then measures an unscoped run).
  - THE CACHE SPLIT ON THE NATIVE LANE. The Anthropic wire omits zero-valued
    cache counters, so a native line publishes `in` = the full input and
    `cache_read` = 0. The split is lost upstream, not here.

The trimmable population: the trial's switch trims the OLD reasoning of the
requests whose SERVED concrete matches `CLAUDISH_OLD_REASONING_TRIM_MODELS`
(default `glm*,qwen*` — the default of the code, `packages/cli/src/handlers/
shared/old-reasoning-trim.ts`). A failed attempt (a 429 wall) is not a served
concrete: the denominator here is the requests the CLIENT was answered by a
matching concrete, not the attempts that died.

Usage:
    python -I scripts/trim-trial-census.py --ledger-dir <dir> --session <id>
        --since 2026-12-24T00:00:00Z --until 2026-12-25T00:00:00Z
        [--models "glm*,qwen*"] [--min-req 100] [--json]

The window is `--since` INCLUSIVE, `--until` EXCLUSIVE. `--since`/`--until`
accept "YYYY-MM-DD", "YYYY-MM-DDTHH:MM" and a full ISO 8601 stamp.

Run standalone: python scripts/tests/test_trim_trial_census.py
"""

import argparse
import fnmatch
import json
import os
import re
import sys
from datetime import datetime, timedelta, timezone

UTC = timezone.utc

# The default of the code under trial (old-reasoning-trim.ts). Kept here as a
# mirror, not a copy of the truth: --models overrides it.
DEFAULT_MODELS = "glm*,qwen*"

LEDGER_FILE_RE = re.compile(r"^usage-(\d{4}-\d{2}-\d{2})\.ndjson$")

# The statuses a CLIENT was really answered by. `client_cancel` and
# `refused_local` end a request too, but no model answered it: they are
# counted apart, never inside the denominator.
ANSWERED_STATUS = "ok"

# The stop reason of a turn that ended WITHOUT a tool call. On the Anthropic
# wire a tool call sets `tool_use`; `end_turn` therefore IS the ended turn the
# census of the captures counts (which additionally reads the blocks, for the
# wording markers).
ENDED_TURN_STOP = "end_turn"


def normalize_session8(value):
    """Accept the full session id or the published 8-char form, return the 8.

    The ledger publishes the first 8 hex chars of the session id; a full id
    starts with exactly those. A shorter or non-hex value is refused: a
    session8 that matches nothing is a silent zero, and the reading must not
    be a zero by accident.
    """
    if value is None:
        raise ValueError("session is required")
    raw = str(value).strip()
    if not raw:
        raise ValueError("session is empty")
    head = raw.split("-", 1)[0].lower()
    if re.fullmatch(r"[0-9a-f]{8}", head):
        return head
    if re.fullmatch(r"[0-9a-f]{32}", head) or re.fullmatch(r"[0-9a-f]{40,}", head):
        return head[:8]
    raise ValueError("session %r is neither a session8 nor a session id" % raw)


def parse_ts(value):
    """Parse an ISO 8601 stamp into an aware UTC datetime, or None."""
    if value is None:
        return None
    text = str(value).strip()
    if not text:
        return None
    if text.endswith("Z"):
        text = text[:-1] + "+00:00"
    try:
        parsed = datetime.fromisoformat(text)
    except ValueError:
        return None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=UTC)
    return parsed.astimezone(UTC)


def parse_models(spec):
    """The trim's model patterns: comma separated, fnmatch globs."""
    if spec is None:
        spec = DEFAULT_MODELS
    patterns = [p.strip().lower() for p in str(spec).split(",")]
    return [p for p in patterns if p]


def model_matches(model, patterns):
    """A served concrete matches the trim's patterns (case-insensitive).

    The never-list of the code (claude, deepseek, minimax, kimi, moonshot,
    codex, gpt-) is NOT applied here: it is the code's own gate, and this
    instrument reads what was SERVED. A never-listed concrete never reaches
    the trim, so it never enters the denominator the trial reports.
    """
    if not model:
        return False
    name = str(model).lower()
    return any(fnmatch.fnmatchcase(name, p) for p in patterns)


def row_time(row):
    """The time a row is bounded by: the request's ingestion, else the write.

    `ts_req` is when the request was admitted; `ts` is when the line was
    written (the attempt's end). A window of REQUESTS is bounded by `ts_req`.
    An orphan line carries no request time and falls back to its own.
    """
    for key in ("ts_req", "ts"):
        parsed = parse_ts(row.get(key))
        if parsed is not None:
            return parsed, key
    return None, None


def in_window(when, since, until):
    """`--since` inclusive, `--until` exclusive; no bound means no bound."""
    if when is None:
        return False
    if since is not None and when < since:
        return False
    if until is not None and when >= until:
        return False
    return True


def ledger_files(directory, since, until):
    """The ledger files of the window, by their UTC day, sorted by name."""
    if not os.path.isdir(directory):
        raise IOError("ledger dir not found: %s" % directory)
    days = []
    for name in os.listdir(directory):
        match = LEDGER_FILE_RE.match(name)
        if match:
            days.append((match.group(1), os.path.join(directory, name)))
    days.sort()
    if since is None and until is None:
        return [path for _day, path in days]
    low = (since.date() if since is not None else days[0][0])
    high = (until.date() if until is not None else days[-1][0])
    picked = []
    for day, path in days:
        try:
            day_date = datetime.strptime(day, "%Y-%m-%d").date()
        except ValueError:
            continue
        if low - timedelta(days=1) <= day_date <= high + timedelta(days=1):
            picked.append(path)
    return picked


def read_rows(directory, session8, since, until):
    """Stream the ledger files, keep the rows of ONE session in the window.

    Returns (rows, files_read, lines_scanned). A row that is not JSON, or a
    line that does not start with `{`, is skipped, never fatal: the ledger is
    appended to while it is read.
    """
    rows = []
    lines = 0
    files = ledger_files(directory, since, until)
    for path in files:
        with open(path, encoding="utf-8", errors="replace") as handle:
            for line in handle:
                line = line.strip()
                if not line or not line.startswith("{"):
                    continue
                lines += 1
                try:
                    row = json.loads(line)
                except ValueError:
                    continue
                if not isinstance(row, dict):
                    continue
                if row.get("session8") != session8:
                    continue
                when, _key = row_time(row)
                if not in_window(when, since, until):
                    continue
                rows.append(row)
    return rows, files, lines


def _tokens(row):
    """The four counters of a row; a missing one reads 0 (never a guess)."""
    def num(key):
        value = row.get(key)
        return value if isinstance(value, (int, float)) else 0
    return num("in"), num("cache_read"), num("cache_create"), num("out")


def aggregate(rows, patterns):
    """The trial's figures, over the answered requests and over the trimmable
    subset of them.

    `answered` = a final row the client received from a model (`status: ok`).
    `failed_attempts` = the final:false rows (the steps of a cascade walk
    that died before the answer).
    """
    stats = {
        "answered": 0,
        "cancelled": 0,
        "other_final": 0,
        "failed_attempts": 0,
        "ended_turns": 0,
        "served": {},
        "subset": 0,
        "subset_ended_turns": 0,
        "subset_in": 0,
        "subset_cache_read": 0,
        "subset_cache_create": 0,
        "subset_out": 0,
        "answered_in": 0,
        "answered_cache_read": 0,
        "answered_cache_create": 0,
        "answered_out": 0,
        "no_stop_reason": 0,
        "subagent_rows": 0,
        "statuses": {},
    }
    for row in rows:
        status = row.get("status") or "<none>"
        stats["statuses"][status] = stats["statuses"].get(status, 0) + 1
        if row.get("subagent") is True:
            stats["subagent_rows"] += 1
        final = row.get("final") is True
        if not final:
            stats["failed_attempts"] += 1
            continue
        if status != ANSWERED_STATUS:
            if status == "client_cancel":
                stats["cancelled"] += 1
            else:
                stats["other_final"] += 1
            continue
        stats["answered"] += 1
        served = row.get("model_served") or "<none>"
        stats["served"][served] = stats["served"].get(served, 0) + 1
        stop = row.get("stop_reason")
        if stop is None:
            stats["no_stop_reason"] += 1
        elif stop == ENDED_TURN_STOP:
            stats["ended_turns"] += 1
        in_tok, cache_read, cache_create, out_tok = _tokens(row)
        stats["answered_in"] += in_tok
        stats["answered_cache_read"] += cache_read
        stats["answered_cache_create"] += cache_create
        stats["answered_out"] += out_tok
        if model_matches(row.get("model_served"), patterns):
            stats["subset"] += 1
            if stop == ENDED_TURN_STOP:
                stats["subset_ended_turns"] += 1
            stats["subset_in"] += in_tok
            stats["subset_cache_read"] += cache_read
            stats["subset_cache_create"] += cache_create
            stats["subset_out"] += out_tok
    return stats


def cache_read_share(in_tok, cache_read, cache_create):
    """cache_read / (in + cache_read + cache_create); 0.0 with no denominator."""
    total = in_tok + cache_read + cache_create
    if not total:
        return 0.0
    return 100.0 * cache_read / total


def report(stats, session8, patterns, min_req, since, until, files, lines, rows):
    """The human reading. Numbers and names only, never a prompt."""
    out = []
    out.append("session=%s  window=[%s, %s)" % (
        session8,
        since.strftime("%Y-%m-%dT%H:%M:%SZ") if since else "-",
        until.strftime("%Y-%m-%dT%H:%M:%SZ") if until else "-",
    ))
    out.append("ledger files=%d  lines scanned=%d  rows of the session=%d" % (
        len(files), lines, len(rows)))
    out.append("answered=%d  cancelled=%d  other_final=%d  failed_attempts=%d" % (
        stats["answered"], stats["cancelled"], stats["other_final"],
        stats["failed_attempts"]))
    out.append("--- served concrete (answered) ---")
    for name, count in sorted(stats["served"].items(), key=lambda kv: (-kv[1], kv[0])):
        out.append("   %s: %d" % (name, count))
    out.append("--- status ---")
    for name, count in sorted(stats["statuses"].items(), key=lambda kv: (-kv[1], kv[0])):
        out.append("   %s: %d" % (name, count))
    share_all = cache_read_share(stats["answered_in"], stats["answered_cache_read"],
                                 stats["answered_cache_create"])
    share_sub = cache_read_share(stats["subset_in"], stats["subset_cache_read"],
                                 stats["subset_cache_create"])
    out.append("cache-read share (answered)=%.1f%%  (in=%d cache_read=%d cache_create=%d out=%d)" % (
        share_all, stats["answered_in"], stats["answered_cache_read"],
        stats["answered_cache_create"], stats["answered_out"]))
    out.append("ended turns without a tool call: %d / %d answered (%.1f%%)" % (
        stats["ended_turns"], stats["answered"],
        100.0 * stats["ended_turns"] / stats["answered"] if stats["answered"] else 0.0))
    out.append("trimmable subset (models=%s): %d answered requests" % (
        ",".join(patterns), stats["subset"]))
    out.append("   cache-read share (subset)=%.1f%%  (in=%d cache_read=%d cache_create=%d out=%d)" % (
        share_sub, stats["subset_in"], stats["subset_cache_read"],
        stats["subset_cache_create"], stats["subset_out"]))
    out.append("   ended turns without a tool call: %d / %d (%.1f%%)" % (
        stats["subset_ended_turns"], stats["subset"],
        100.0 * stats["subset_ended_turns"] / stats["subset"] if stats["subset"] else 0.0))
    floor_ok = stats["subset"] >= min_req
    out.append("FLOOR: %d %s %d -> %s" % (
        stats["subset"], "of" if floor_ok else "<", min_req,
        "OK" if floor_ok else "NOT MET"))
    out.append("not measured: condensations (the ledger carries no request body) "
               "-> scripts/compaction-census.py --per-session on the capture corpus")
    out.append("not measured: the full session id (the ledger publishes session8 only) "
               "-> read it on the seat; the switch compares the FULL id")
    return "\n".join(out)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--ledger-dir", required=True,
                        help="directory holding usage-YYYY-MM-DD.ndjson")
    parser.add_argument("--session", required=True,
                        help="session8 (8 hex chars) or the full session id")
    parser.add_argument("--since", help="ISO 8601, inclusive")
    parser.add_argument("--until", help="ISO 8601, exclusive")
    parser.add_argument("--models", default=DEFAULT_MODELS,
                        help="the trim's served-concrete patterns (default %s)" % DEFAULT_MODELS)
    parser.add_argument("--min-req", type=int, default=100,
                        help="the protocol's floor of trimmable requests (default 100)")
    parser.add_argument("--json", action="store_true", help="machine reading")
    args = parser.parse_args(argv)

    try:
        session8 = normalize_session8(args.session)
    except ValueError as exc:
        print("error: %s" % exc, file=sys.stderr)
        return 2
    since = parse_ts(args.since) if args.since else None
    until = parse_ts(args.until) if args.until else None
    if args.since and since is None:
        print("error: --since is not an ISO 8601 stamp", file=sys.stderr)
        return 2
    if args.until and until is None:
        print("error: --until is not an ISO 8601 stamp", file=sys.stderr)
        return 2
    if since and until and until < since:
        print("error: --until is before --since", file=sys.stderr)
        return 2

    patterns = parse_models(args.models)
    try:
        rows, files, lines = read_rows(args.ledger_dir, session8, since, until)
    except IOError as exc:
        print("error: %s" % exc, file=sys.stderr)
        return 2

    stats = aggregate(rows, patterns)
    if args.json:
        payload = {
            "session8": session8,
            "window": {
                "since": since.strftime("%Y-%m-%dT%H:%M:%SZ") if since else None,
                "until": until.strftime("%Y-%m-%dT%H:%M:%SZ") if until else None,
            },
            "models": patterns,
            "min_req": args.min_req,
            "files": len(files),
            "lines_scanned": lines,
            "rows": len(rows),
            "answered": stats["answered"],
            "cancelled": stats["cancelled"],
            "other_final": stats["other_final"],
            "failed_attempts": stats["failed_attempts"],
            "ended_turns": stats["ended_turns"],
            "served": stats["served"],
            "statuses": stats["statuses"],
            "subset": stats["subset"],
            "subset_ended_turns": stats["subset_ended_turns"],
            "cache_read_share_answered": round(cache_read_share(
                stats["answered_in"], stats["answered_cache_read"],
                stats["answered_cache_create"]), 3),
            "cache_read_share_subset": round(cache_read_share(
                stats["subset_in"], stats["subset_cache_read"],
                stats["subset_cache_create"]), 3),
            "floor_met": stats["subset"] >= args.min_req,
        }
        print(json.dumps(payload, ensure_ascii=False, indent=2))
        return 0

    print(report(stats, session8, patterns, args.min_req, since, until, files, lines, rows))
    return 0


if __name__ == "__main__":
    sys.exit(main())
