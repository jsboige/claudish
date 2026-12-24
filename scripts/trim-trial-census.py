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
  - WHETHER THE TRIM ACTUALLY RAN. This script reads the answers, never the
    proxy's own log: the `[ReasoningTrim]` lines, the image the hub is running
    (an image older than the scope code trims nothing, whatever the env says)
    and the EFFECTIVE scope of `CLAUDISH_OLD_REASONING_TRIM_SESSIONS` are all
    read on the seat and in the container, not here. A window that reads well
    is not a window the trim engaged in.

MAIN THREAD ONLY, AND THREE CLASSES, NOT TWO. #1955's denominator is the
session's main-thread requests. The ledger's `subagent` is `true`, `false` or
`null` (`deriveSubagentFlag` in packages/cli/src/fork/usage-ledger.ts): null
means the request carried NO proof either way — no billing header, no JSON-key
flag — and the producer never guesses. Guessing null as a main turn would
inflate the very floor the trial reads. So the answered requests are reported
in THREE classes, never folded into one: proven main thread, proven sub-agent,
and unproven. The trimmable subset and the FLOOR are computed on the proven
main thread alone; the other two are printed beside it, with the subset each
would add if the unproven rows were wrongly counted as main turns. A caller
can then see the gap instead of having it silently closed. Measured 24/12 on
the hub's ledger, every session, 181 250 answered rows: 122 107 false, 47 508
true, 11 635 null — the unproven class is real, not a corner case.

The trimmable population: the trial's switch trims the OLD reasoning of the
requests whose SERVED concrete matches `CLAUDISH_OLD_REASONING_TRIM_MODELS`
(default `glm*,qwen*` — the default of the code, `packages/cli/src/handlers/
shared/old-reasoning-trim.ts`). A failed attempt (a 429 wall) is not a served
concrete: the denominator here is the requests the CLIENT was answered by a
matching concrete, not the attempts that died. The code's NEVER-list
(`reasoningTrimNever`) IS applied, unlike a bare glob: a custom `--models`
naming `deepseek*` or `kimi*` would otherwise call trimmable a concrete the
proxy refuses to trim whatever the list says.

Usage:
    python -I scripts/trim-trial-census.py --ledger-dir <dir> --session <id>
        --since 2026-12-24T00:00:00Z --until 2026-12-25T00:00:00Z
        [--models "glm*,qwen*"] [--min-req 100] [--json]

The window is `--since` INCLUSIVE, `--until` EXCLUSIVE. `--since`/`--until`
accept "YYYY-MM-DD", "YYYY-MM-DDTHH:MM" and a full ISO 8601 stamp.

EXIT CODES: 0 = the floor is met; 2 = a bad argument, a session id that is
neither a session8 nor a session id, or an unreadable ledger directory;
3 = the reading is valid but the FLOOR is NOT MET (text and JSON alike) — a
caller must never read an unreadable trial as a success.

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

# Mirror of `reasoningTrimNever()` in old-reasoning-trim.ts: a concrete whose
# model half CONTAINS one of these is never trimmed, whatever --models says
# (DeepSeek's echo is required, MiniMax its chain, Kimi 400s without the
# field). Applied as a SUBSTRING, like the code — `minimax` must catch
# `MiniMax-M3.1-Flash`. A served concrete this list names is not trimmable,
# and it is printed once, so a custom --models cannot invent a population.
NEVER_TRIMMED = ("claude", "deepseek", "minimax", "kimi", "moonshot", "codex", "gpt-")

# Exit code of a valid reading whose FLOOR is not met (a verdict refused, as
# native-consumption.py's 3). 2 stays the argument/IO error code.
EXIT_FLOOR_NOT_MET = 3


def normalize_session8(value):
    """Accept the full session id or the published 8-char form, return the 8.

    The ledger publishes the first 8 hex chars of the session id; a full id
    starts with exactly those. The split is on the WHOLE value, not on a dash:
    `48a8f096-anything` is neither a session8 nor a session id and must be
    REFUSED, where an earlier revision split at the dash, read the head as a
    valid session8 and silently scoped the reading to a session the operator
    never named. A shorter or non-hex value is refused for the same reason: a
    session8 that matches nothing is a silent zero.
    """
    if value is None:
        raise ValueError("session is required")
    raw = str(value).strip().lower()
    if not raw:
        raise ValueError("session is empty")
    if re.fullmatch(r"[0-9a-f]{8}", raw):
        return raw
    # A 36-char UUID: its first group IS the session8.
    if re.fullmatch(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}", raw):
        return raw[:8]
    # The unhyphenated and extended hex forms the instrument already accepted.
    if re.fullmatch(r"[0-9a-f]{32}", raw) or re.fullmatch(r"[0-9a-f]{40,}", raw):
        return raw[:8]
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
    """A served concrete is trimmable: the pattern AND the code's never-list.

    The never-list is the code's own gate (`reasoningTrimNever`), not a
    comment: with a custom `--models deepseek*` a bare glob would report a
    trimmable population the proxy never trims. The list is a SUBSTRING test
    on the model half, as in the code; an explicit `provider@model` is matched
    on its model half, so `or@deepseek/x` is refused like `deepseek/x`.
    """
    if not model:
        return False
    name = str(model).lower()
    half = name.split("@", 1)[1] if "@" in name else name
    if any(n in half for n in NEVER_TRIMMED):
        return False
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


def window_days(since, until, first_day=None, last_day=None):
    """The UTC days a row of the window can be REQUESTED on, as 'YYYY-MM-DD'.

    A day belongs to the window when its 24 h interval intersects
    [since, until). A side of the window that carries no bound is closed on
    the ledger's own first (resp. last) file day: beyond the newest file a
    missing day is "nothing written yet", not a hole. With no ledger file at
    all and an open side, that side names no day - the report then shows zero
    rows and the floor is not met, which is the honest reading.
    """
    day = timedelta(days=1)
    low = since.date() if since is not None else first_day
    high = (until - timedelta(microseconds=1)).date() if until is not None else last_day
    if low is None or high is None or low > high:
        return []
    days = []
    cursor = low
    while cursor <= high:
        days.append(cursor.isoformat())
        cursor += day
    return days


def ledger_files(directory, since, until):
    """The ledger files of the window, by their UTC day, sorted by name.

    Returns (paths, missing_days): `missing_days` names every day INSIDE the
    window (`window_days`) that has no `usage-<day>.ndjson`. A window whose
    days are half missing covers half a window; the caller prints them, so the
    reading never looks complete when it is not. The files opened are wider
    than the window by a day on each side on purpose: a row is bounded by
    `ts_req`, its file by when it was written, and a request admitted late
    on one day can be written on the next.
    """
    if not os.path.isdir(directory):
        raise IOError("ledger dir not found: %s" % directory)
    days = []
    for name in os.listdir(directory):
        match = LEDGER_FILE_RE.match(name)
        if match:
            days.append((match.group(1), os.path.join(directory, name)))
    days.sort()
    present = set(day for day, _path in days)
    first_day = _date(days[0][0]) if days else None
    last_day = _date(days[-1][0]) if days else None
    wanted = window_days(since, until, first_day, last_day)
    missing = [day for day in wanted if day not in present]
    if since is None and until is None:
        return [path for _day, path in days], missing
    low = since.date() if since is not None else first_day
    high = until.date() if until is not None else last_day
    if low is None or high is None:
        return [], missing
    low -= timedelta(days=1)
    high += timedelta(days=1)
    picked = []
    for day, path in days:
        day_date = _date(day)
        if day_date is None:
            continue
        if low <= day_date <= high:
            picked.append(path)
    return picked, missing


def _date(day):
    """'YYYY-MM-DD' -> date, or None when the name is not a real day."""
    try:
        return datetime.strptime(day, "%Y-%m-%d").date()
    except ValueError:
        return None


def read_rows(directory, session8, since, until):
    """Stream the ledger files, keep the rows of ONE session in the window.

    Returns (rows, files_read, lines_scanned, lines_skipped, missing_days).
    A line that is not a JSON object is skipped, never fatal - the ledger is
    appended to while it is read - but it is COUNTED: `lines_scanned` is every
    non-blank line, `lines_skipped` the ones that could not be read, so a
    torn or foreign line never disappears from the reading.
    """
    rows = []
    lines = 0
    skipped = 0
    files, missing = ledger_files(directory, since, until)
    for path in files:
        with open(path, encoding="utf-8", errors="replace") as handle:
            for line in handle:
                line = line.strip()
                if not line:
                    continue
                lines += 1
                if not line.startswith("{"):
                    skipped += 1
                    continue
                try:
                    row = json.loads(line)
                except ValueError:
                    skipped += 1
                    continue
                if not isinstance(row, dict):
                    skipped += 1
                    continue
                if row.get("session8") != session8:
                    continue
                when, _key = row_time(row)
                if not in_window(when, since, until):
                    continue
                rows.append(row)
    return rows, files, lines, skipped, missing


def thread_of(row):
    """'main' (subagent false), 'subagent' (true) or 'unproven' (null, or a
    value that is none of the three) - the ledger's three classes, never
    folded into two.

    `null` is the producer's "no proof - never guessed". Reading it as a
    main turn would put sub-agents in the denominator the protocol reserves
    to the main thread; reading it as a sub-agent would hide main turns. So
    it is a class of its own, reported beside the main thread, and neither
    the subset nor the floor counts it.
    """
    value = row.get("subagent")
    if value is True:
        return "subagent"
    if value is False:
        return "main"
    return "unproven"


def _counters(row):
    """The three INPUT counters of a row, or None when one is missing.

    `in`, `cache_read` and `cache_create` are the terms of the cache share's
    numerator and denominator. A null is "unknown", not 0: a row published as
    `in: null, cache_read: 100` has no denominator, and reading the null as 0
    would score it a 100 % cache-read share. Such a row still counts as an
    answered request (the floor is a count of requests, not of tokens); it
    only stays out of the share, and is counted so the report can say so.

    Why ALL THREE must be present, rather than `in` alone: the rule follows
    the ledger's own shape, where a usage block is kept WHOLE or not at all
    (usage-ledger.ts: "the LAST block with in + cache_read + cache_create > 0
    wins WHOLE"). The bias this accepts is on the safe side - a native row
    that omits its zero cache counters stays out of the share although `in`
    is real, which UNDERSTATES the denominator; guessing the missing zeros
    would let a row without them invent a share. Measured 24/12 on the hub's
    ledger: on the trial's 129 glm main-thread answers that day all three
    counters are numeric, so the case is not in the baseline - it is pinned
    here because the trial window may have it.
    """
    values = tuple(row.get(key) for key in ("in", "cache_read", "cache_create"))
    if not all(isinstance(v, (int, float)) and not isinstance(v, bool) for v in values):
        return None
    return values


def _token_block():
    """The token figures of ONE population: sums over the rows that carry
    their counters, and the count of those that do not."""
    return {"in": 0, "cache_read": 0, "cache_create": 0, "out": 0,
            "with_counters": 0, "no_counters": 0}


def _add_tokens(block, row):
    """Fold one answered row into a token block: the sums only when the row
    carries its three input counters, else the no-counters count."""
    counters = _counters(row)
    if counters is None:
        block["no_counters"] += 1
        return
    block["in"] += counters[0]
    block["cache_read"] += counters[1]
    block["cache_create"] += counters[2]
    block["with_counters"] += 1
    out = row.get("out")
    if isinstance(out, (int, float)) and not isinstance(out, bool):
        block["out"] += out


def aggregate(rows, patterns):
    """The trial's figures: the main thread's, and the two other classes
    beside them.

    `answered` = a final row the client received from a model (`status: ok`).
    `failed_attempts` = the final:false rows (the steps of a cascade walk
    that died before the answer). The trimmable subset and the floor are on
    the PROVEN main thread alone (`subagent: false`); the sub-agent and the
    unproven answers are counted beside, each with the trimmable part it
    would add. Conservation: main + sub-agent + unproven answered + the rows
    that are not answers (all threads) == every row of the session.
    """
    stats = {
        # The proven main thread: the trial's denominator.
        "answered": 0,
        "ended_turns": 0,
        "served": {},
        "subset": 0,
        "subset_ended_turns": 0,
        "never_listed": 0,
        "no_stop_reason": 0,
        "answered_tokens": _token_block(),
        "subset_tokens": _token_block(),
        # The two other classes, beside the figures and never inside them.
        "subagent_answered": 0,
        "subagent_served": {},
        "subagent_subset": 0,
        "subagent_ended_turns": 0,
        "unproven_answered": 0,
        "unproven_served": {},
        "unproven_subset": 0,
        "unproven_ended_turns": 0,
        # Whatever the thread: these are not denominators.
        "cancelled": 0,
        "other_final": 0,
        "failed_attempts": 0,
        "statuses": {},
    }
    for row in rows:
        status = row.get("status") or "<none>"
        stats["statuses"][status] = stats["statuses"].get(status, 0) + 1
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
        served = row.get("model_served") or "<none>"
        stop = row.get("stop_reason")
        trimmable = model_matches(served, patterns)
        thread = thread_of(row)
        if thread != "main":
            # The two classes the protocol does NOT put in its denominator:
            # counted beside it, with the trimmable part each would add.
            prefix = "subagent" if thread == "subagent" else "unproven"
            stats[prefix + "_answered"] += 1
            table = stats[prefix + "_served"]
            table[served] = table.get(served, 0) + 1
            if trimmable:
                stats[prefix + "_subset"] += 1
                if stop == ENDED_TURN_STOP:
                    stats[prefix + "_ended_turns"] += 1
            continue
        stats["answered"] += 1
        stats["served"][served] = stats["served"].get(served, 0) + 1
        if stop is None:
            stats["no_stop_reason"] += 1
        elif stop == ENDED_TURN_STOP:
            stats["ended_turns"] += 1
        _add_tokens(stats["answered_tokens"], row)
        if trimmable:
            stats["subset"] += 1
            if stop == ENDED_TURN_STOP:
                stats["subset_ended_turns"] += 1
            _add_tokens(stats["subset_tokens"], row)
        elif model_matches_any(served, patterns):
            stats["never_listed"] += 1
    return stats


def never_trimmed(model):
    """True for a concrete the code's never-list names (see NEVER_TRIMMED)."""
    if not model:
        return False
    name = str(model).lower()
    half = name.split("@", 1)[1] if "@" in name else name
    return any(n in half for n in NEVER_TRIMMED)


def model_matches_any(model, patterns):
    """The patterns alone, never-list NOT applied - `model_matches` is the
    trimmable verdict, this is its first half, used to count the concretes a
    custom --models names although the code never trims them."""
    if not model:
        return False
    name = str(model).lower()
    return any(fnmatch.fnmatchcase(name, p) for p in patterns)


def model_matches(model, patterns):
    """A served concrete is trimmable: the pattern AND the code's never-list.

    The never-list is the code's own gate (`reasoningTrimNever`), not a
    comment: with a custom `--models deepseek*` a bare glob would report a
    trimmable population the proxy never trims. The list is a SUBSTRING test
    on the model half, as in the code; an explicit `provider@model` is matched
    on its model half, so `or@deepseek/x` is refused like `deepseek/x`.
    """
    return model_matches_any(model, patterns) and not never_trimmed(model)


def cache_read_share(in_tok, cache_read, cache_create):
    """cache_read / (in + cache_read + cache_create); None with no denominator.

    None is printed `n/a` and published as JSON null: a share over nothing
    is not 0 %, and a caller must be able to tell the two apart.
    """
    total = in_tok + cache_read + cache_create
    if not total:
        return None
    return 100.0 * cache_read / total


def _share_text(share, block):
    """One share, its population and what was left out, on one line."""
    head = "n/a" if share is None else "%.1f%%" % share
    return "%s  over %d rows with their counters, %d left out (a missing counter is unknown, not 0)" % (
        head, block["with_counters"], block["no_counters"])


def _round_or_none(share):
    """The JSON form of a share: null when there is nothing to divide by."""
    return None if share is None else round(share, 3)


def report(stats, session8, patterns, min_req, since, until, files, lines, rows,
           skipped=0, missing=None):
    """The human reading. Numbers and names only, never a prompt.

    Every denominator names its population: the main thread is the PROVEN
    one, the two other classes are printed beside it, and each share says how
    many rows carry their counters and how many were left out.
    """
    missing = missing or []
    sub = stats["subset_tokens"]
    ans = stats["answered_tokens"]
    share_all = cache_read_share(ans["in"], ans["cache_read"], ans["cache_create"])
    share_sub = cache_read_share(sub["in"], sub["cache_read"], sub["cache_create"])
    floor_ok = stats["subset"] >= min_req
    out = []
    out.append("session=%s  window=[%s, %s)" % (
        session8,
        since.strftime("%Y-%m-%dT%H:%M:%SZ") if since else "-",
        until.strftime("%Y-%m-%dT%H:%M:%SZ") if until else "-",
    ))
    out.append("ledger files=%d  lines scanned=%d  lines skipped (not a JSON object)=%d  rows of the session=%d" % (
        len(files), lines, skipped, len(rows)))
    if missing:
        out.append("MISSING DAYS inside the window: %s (%d day file(s) absent - the reading covers only the days named above)" % (
            ", ".join(missing), len(missing)))
    else:
        out.append("missing days inside the window: none")
    out.append("--- thread (the ledger's subagent flag: true / false / null = no proof, never guessed) ---")
    out.append("answered main thread (subagent=false)=%d  sub-agent (true)=%d  unproven (null)=%d" % (
        stats["answered"], stats["subagent_answered"], stats["unproven_answered"]))
    out.append("not an answer (all threads): cancelled=%d  other_final=%d  failed_attempts=%d" % (
        stats["cancelled"], stats["other_final"], stats["failed_attempts"]))
    out.append("--- served concrete (main thread answered) ---")
    for name, count in sorted(stats["served"].items(), key=lambda kv: (-kv[1], kv[0])):
        out.append("   %s: %d" % (name, count))
    for prefix, label in (("subagent", "sub-agent"), ("unproven", "unproven")):
        table = stats[prefix + "_served"]
        if table:
            out.append("--- served concrete (%s answered, NOT in the denominator) ---" % label)
            for name, count in sorted(table.items(), key=lambda kv: (-kv[1], kv[0])):
                out.append("   %s: %d" % (name, count))
    out.append("--- status (every row of the session) ---")
    for name, count in sorted(stats["statuses"].items(), key=lambda kv: (-kv[1], kv[0])):
        out.append("   %s: %d" % (name, count))
    out.append("--- the main thread (the trial's denominator) ---")
    out.append("cache-read share (answered)=%s" % _share_text(share_all, ans))
    out.append("   in=%d cache_read=%d cache_create=%d out=%d" % (
        ans["in"], ans["cache_read"], ans["cache_create"], ans["out"]))
    out.append("ended turns without a tool call: %d / %d answered (%.1f%%)" % (
        stats["ended_turns"], stats["answered"],
        100.0 * stats["ended_turns"] / stats["answered"] if stats["answered"] else 0.0))
    out.append("trimmable subset (models=%s): %d answered requests on the main thread" % (
        ",".join(patterns), stats["subset"]))
    if stats["never_listed"]:
        out.append("   %d main-thread answer(s) match --models but the code NEVER trims them "
                   "(the never-list of old-reasoning-trim.ts) - left out of the subset" % (
                       stats["never_listed"]))
    out.append("   cache-read share (subset)=%s" % _share_text(share_sub, sub))
    out.append("   in=%d cache_read=%d cache_create=%d out=%d" % (
        sub["in"], sub["cache_read"], sub["cache_create"], sub["out"]))
    out.append("   ended turns without a tool call: %d / %d (%.1f%%)" % (
        stats["subset_ended_turns"], stats["subset"],
        100.0 * stats["subset_ended_turns"] / stats["subset"] if stats["subset"] else 0.0))
    out.append("FLOOR (main thread only): %d %s %d -> %s" % (
        stats["subset"], "of" if floor_ok else "<", min_req,
        "OK" if floor_ok else "NOT MET"))
    out.append("beside the floor, NOT counted: %d sub-agent answer(s), %d trimmable; "
               "%d unproven answer(s), %d trimmable" % (
                   stats["subagent_answered"], stats["subagent_subset"],
                   stats["unproven_answered"], stats["unproven_subset"]))
    out.append("   counting the unproven rows as main turns would read %d of %d - "
               "they are not counted, the floor stays on proven main-thread requests" % (
                   stats["subset"] + stats["unproven_subset"], min_req))
    out.append("not measured: condensations (the ledger carries no request body) "
               "-> scripts/compaction-census.py --per-session on the capture corpus")
    out.append("not measured: the full session id (the ledger publishes session8 only) "
               "-> read it on the seat; the switch compares the FULL id")
    out.append("not checked here: whether the trim actually ran - the [ReasoningTrim] lines, "
               "the image the hub is running and the effective scope of "
               "CLAUDISH_OLD_REASONING_TRIM_SESSIONS are read on the seat and in the container")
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
                        help="the protocol's floor of trimmable main-thread requests "
                             "(default 100; at least 1 - below 1 the reading is refused)")
    parser.add_argument("--json", action="store_true", help="machine reading")
    args = parser.parse_args(argv)

    if args.min_req < 1:
        print("error: --min-req must be at least 1 (got %d) - a floor of 0 or less is met by an empty window, "
              "which is exactly what the floor exists to refuse" % args.min_req, file=sys.stderr)
        return 2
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
        rows, files, lines, skipped, missing = read_rows(
            args.ledger_dir, session8, since, until)
    except IOError as exc:
        print("error: %s" % exc, file=sys.stderr)
        return 2

    stats = aggregate(rows, patterns)
    floor_met = stats["subset"] >= args.min_req
    ans = stats["answered_tokens"]
    sub = stats["subset_tokens"]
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
            "missing_days": missing,
            "lines_scanned": lines,
            "lines_skipped": skipped,
            "rows": len(rows),
            # The main thread (subagent false): the trial's denominator.
            "answered": stats["answered"],
            "cancelled": stats["cancelled"],
            "other_final": stats["other_final"],
            "failed_attempts": stats["failed_attempts"],
            "ended_turns": stats["ended_turns"],
            "served": stats["served"],
            "statuses": stats["statuses"],
            "subset": stats["subset"],
            "subset_ended_turns": stats["subset_ended_turns"],
            "never_listed": stats["never_listed"],
            "answered_with_counters": ans["with_counters"],
            "answered_no_counters": ans["no_counters"],
            "subset_with_counters": sub["with_counters"],
            "subset_no_counters": sub["no_counters"],
            # null = nothing carries its counters: a share over nothing is not 0 %.
            "cache_read_share_answered": _round_or_none(cache_read_share(
                ans["in"], ans["cache_read"], ans["cache_create"])),
            "cache_read_share_subset": _round_or_none(cache_read_share(
                sub["in"], sub["cache_read"], sub["cache_create"])),
            # Beside the denominator, never inside it.
            "subagent": {
                "answered": stats["subagent_answered"],
                "trimmable": stats["subagent_subset"],
                "ended_turns": stats["subagent_ended_turns"],
                "served": stats["subagent_served"],
            },
            "unproven": {
                "answered": stats["unproven_answered"],
                "trimmable": stats["unproven_subset"],
                "ended_turns": stats["unproven_ended_turns"],
                "served": stats["unproven_served"],
            },
            "floor_met": floor_met,
            "exit_code": 0 if floor_met else EXIT_FLOOR_NOT_MET,
        }
        print(json.dumps(payload, ensure_ascii=False, indent=2))
        return 0 if floor_met else EXIT_FLOOR_NOT_MET

    print(report(stats, session8, patterns, args.min_req, since, until, files, lines, rows,
                 skipped, missing))
    return 0 if floor_met else EXIT_FLOOR_NOT_MET


if __name__ == "__main__":
    sys.exit(main())
