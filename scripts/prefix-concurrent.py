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
  * ENGINE VIEW (`--engine-view`): the capture is ALWAYS pre-strip -
    `logRequest` runs before `stripBillingHeaderFromBody`, and that strip
    runs on the NON-native lanes only. So the figures above are the HUB
    plane: they carry the client's billing line
    (`x-anthropic-billing-header: cc_version=...; cc_entrypoint=...;
    cc_workload=...;`), and that line FORKS on its BUILD FIELDS - the
    patch digits of `cc_version`, the fourth component, `cc_workload` -
    across builds and machines, so the common prefix stops inside it.
    (#640, 05/11: NO per-request `cch=` token appears in the 522 headers
    read that day, and same-build pairs share ~3 960 B before the strip.)
    The engine view recomputes the same figures on the
    body the PROVIDER receives: the captured `system` minus that line, with
    the proxy's own regex, on every request whose lane is known and not
    native; a native request keeps the line. A request's lane is not in its
    capture: it is read from the NAME of its response
    (`resp-<pid>-r<counter>-<ts>-<label>-<model>.sse`, label `native` being
    the Anthropic lane) - no response file is opened. The pairing is
    TEMPORAL (`0 <= ts_resp - ts_req <= 180 s`): the pid is `1` in EVERY
    container life and the counter restarts at 1, so two lives of the hub
    share the keys of the first ones. A request with no candidate in that
    window, and a request with SEVERAL candidates in it, both have an
    UNKNOWN lane: it is counted and kept out of BOTH
    engine figures, and the hub plane is computed again on that same paired
    subset, so the two planes compare like for like. The engine plane models
    the strip and nothing else: what an adapter adds or merges after the
    capture is not in it. The lane names the PARSER that served the
    response, so a native-nominal request whose cascade walked to a
    non-native step is labelled by the step that served it - its line is
    stripped although the nominal was native.
  * BUILD MARKERS (engine view): `cc_version` / `cc_entrypoint` /
    `cc_workload` are read from the first billing line of the captured
    `system` and carried per group as columns, and a group per
    (`cc_version`, `cc_entrypoint`) is added - a group that mixes client
    builds shows as such instead of reading as a harness fork.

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
import importlib.util
import json
import os
import random
import re
import sys
import time
from collections import Counter, defaultdict
from concurrent.futures import ThreadPoolExecutor


def _load_lib(name):
    """Charge une lib de scripts/lib/ — une copie par semantique, pas deux."""
    from pathlib import Path

    p = Path(__file__).resolve().parent / "lib" / f"{name}.py"
    spec = importlib.util.spec_from_file_location(name, p)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


# #1453 suite — le parseur de session n'est PAS defini ici. Une seule copie
# vit dans lib/session_key.py (JSON `{"session_id":…}`, forme plate
# `user_…_session_…`, enveloppe ou corps nu, dernier recours borne) : la
# troisieme copie privee de ce script ne lisait que la forme JSON et nommait
# une AUTRE session que les deux autres instruments sur les formes plates.
_SESSION_KEY = _load_lib("session_key")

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
# --- the engine view -------------------------------------------------------
# The EXACT pattern of packages/cli/src/fork/middleware/billing-header-strip.ts
# (`stripBillingHeaderFromBody`): it starts at the client's `cc_version=`
# marker and runs to the end of the line, so EVERY field of that line -
# the build fields included - leaves with it. A billing line without
# `cc_version=` right after the colon is NOT matched there, and is not here
# either.
BILLING_RE = re.compile(r"x-anthropic-billing-header: cc_version=[^\n]*\n?")
CC_VERSION_RE = re.compile(r"cc_version=([^;\s]+)")
CC_ENTRYPOINT_RE = re.compile(r"cc_entrypoint=([^;\s]+)")
CC_WORKLOAD_RE = re.compile(r"cc_workload=([^;\s]+)")
# The response capture (handlers/shared/response-capture.ts):
# `resp-<pid>-r<counter>-<ts>-<label>-<model>.sse`, paired with
# `req-<pid>-<counter>-<ts>-<src>.json` by pid and counter. `label` names
# the parser; `native` is the Anthropic lane, the only handler for which
# the strip does not run (`handler instanceof NativeHandler`).
RESP_RE = re.compile(
    r"^resp-(\d+)-r(\d+)-(\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d\d\dZ)-([a-z]+)-(.+)\.sse$")
NATIVE_LABEL = "native"
LANE_UNKNOWN = "unknown"
# The pairing window of a request and its response. The pid is `1` in EVERY
# container life and the counter restarts at 1, so the KEY alone cannot tell
# two lives apart - the time can: a response belongs to the request that
# precedes it, within this many seconds.
PAIR_WINDOW_SECONDS = 180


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
    """Filename ts group -> epoch seconds (UTC), or None when the group is
    not a real date.

    The group is fixed-width ISO: YYYY-MM-DDTHH-MM-SS-mmmZ. The proxy only
    writes real dates, but a NAME is data: month 13 and the 31st of
    February are names this instrument cannot place in time. It answers
    None and the CALLER counts the name apart - it never guesses a date
    (a guessed date would put a request in a slice it does not belong to)
    and it never raises (a traceback on one bad name was the whole of
    #1435's follow-up point).
    """
    try:
        dt = datetime.datetime(
            int(ts[0:4]), int(ts[5:7]), int(ts[8:10]),
            int(ts[11:13]), int(ts[14:16]), int(ts[17:19]),
            tzinfo=datetime.timezone.utc,
        )
    except ValueError:
        return None
    return int(dt.timestamp())


def slice_index(ts, slice_seconds):
    """Slice index of a filename ts group, or None when the group is not a
    real date (the caller counts the name apart)."""
    epoch = parse_ts(ts)
    return None if epoch is None else epoch // slice_seconds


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


def session_key(raw):
    """Session key of one capture — `lib/session_key.py`, pas une copie (#1453).

    Le corps est deja en memoire ici (`read_capture` l'a decode) ; la lib le
    RELECTURE depuis les octets, un `json.loads` de plus, parce que le
    predicat doit rester UN (les deux autres appelants lui passent aussi des
    octets). La forme plate `user_…_session_…` etait absente de la copie privee
    d'ici : 175 requetes du corpus du 02/12 se lisaient sous une AUTRE session
    que le parseur canonique.

    `structural_only=True` (revue #1472) : cet axe DOIT laisser non attribuee
    une requete dont le corps cite un identifiant de session sans le porter
    dans `metadata.user_id`. Le dernier recours de la lib scannerait les
    octets et l'attribuerait a une session qu'elle ne fait que mentionner —
    la copie privee d'ici n'avait aucun scan, et ce mode conserve ce
    comportement par choix, pas par oubli.
    """
    return _SESSION_KEY.session_key(raw, structural_only=True)


def envelope_fields(head_text):
    """(machine, model) from the capture envelope head."""
    mm = MACHINE_RE.search(head_text)
    mo = MODEL_RE.search(head_text)
    return (mm.group(1) if mm else "", mo.group(1) if mo else "")


def _system_texts(system_value):
    """The text pieces of a system value, in order: the string itself, or
    the `text` of its text blocks. Any other shape has no text here."""
    if isinstance(system_value, str):
        return [system_value]
    if isinstance(system_value, list):
        return [b["text"] for b in system_value
                if isinstance(b, dict) and b.get("type") == "text"
                and isinstance(b.get("text"), str)]
    return []


def strip_billing_header(system_value):
    """The proxy's strip on a NON-native lane: the same regex, the same walk.

    Mirrors `stripBillingHeaderFromBody`
    (packages/cli/src/fork/middleware/billing-header-strip.ts): a string
    `system` is replaced as a whole; an array is walked block by block and
    only a `text` block carrying a string is touched. Every occurrence goes,
    as with the global regex there. Whether to strip is NOT decided here -
    the caller knows the lane. Pure: the input is never mutated.
    """
    if isinstance(system_value, str):
        return BILLING_RE.sub("", system_value)
    if isinstance(system_value, list):
        out = []
        for block in system_value:
            if (isinstance(block, dict) and block.get("type") == "text"
                    and isinstance(block.get("text"), str)):
                out.append(dict(block, text=BILLING_RE.sub("", block["text"])))
            else:
                out.append(block)
        return out
    return system_value


def billing_markers(system_value):
    """(cc_version, cc_entrypoint, cc_workload) of the FIRST billing line.

    The client writes its own block first (`system[0]`), so the first
    `x-anthropic-billing-header:` line of the system is the client's and a
    later one is a quotation inside the prompt. A field the line does not
    carry is "", and no line at all is ("", "", "").
    """
    for text in _system_texts(system_value):
        for line in text.split("\n"):
            if "x-anthropic-billing-header:" not in line:
                continue

            def field(rx, line=line):
                m = rx.search(line)
                return m.group(1) if m else ""

            return (field(CC_VERSION_RE), field(CC_ENTRYPOINT_RE),
                    field(CC_WORKLOAD_RE))
    return "", "", ""


class LaneIndex:
    """The response-name index of a capture directory.

    `candidates` maps `(pid, counter)` -> the `(ts, label)` pairs the
    response names carry. A key can hold SEVERAL candidates: the pid is `1`
    in every container life and the counter restarts at 1, so two lives of
    the hub write the SAME keys (measured 11/09: 9 236 request files for
    7 170 keys = 22,4 % collisions - `docs/reference/measurement-protocol.md`
    §"Pair a request with its response"). The candidates are kept apart and
    the pairing is done by TIME (`lane_of`), never by "the last name scanned
    wins".

    `files` counts the response FILES seen, not the keys: two lives write
    two files under one key. `unparsed` counts the response names whose
    date is not a real one: they are files (they count in `files`) that can
    never be placed in time, so they never become candidates.

    The rule is the one of `docs/reference/measurement-protocol.md`: keep a
    list of candidates per key, filter on the time window, and REFUSE to
    pair rather than guess - "no candidate in the window" is a result.
    """

    def __init__(self):
        self.candidates = defaultdict(list)
        self.files = 0
        self.unparsed = 0

    @property
    def keys(self):
        """The number of distinct (pid, counter) keys."""
        return len(self.candidates)

    @property
    def collisions(self):
        """The number of keys carrying more than one candidate."""
        return sum(1 for cands in self.candidates.values() if len(cands) > 1)


def lane_map(dirpath):
    """The LaneIndex of a capture directory, read from the resp-* NAMES.

    A request capture does not record which handler served it, and the strip
    depends on that. The response's file name does:
    `resp-<pid>-r<counter>-<ts>-<label>-<model>.sse`, paired with
    `req-<pid>-<counter>-...` by pid and counter. Names only - no response
    file is opened.

    A response name whose date is not a real one is counted (`unparsed`)
    and never becomes a candidate: a candidate needs a time to be paired
    by, and the time is never guessed.
    """
    index = LaneIndex()
    try:
        entries = os.scandir(dirpath)
    except OSError:
        return index
    with entries:
        for entry in entries:
            m = RESP_RE.match(entry.name)
            if m:
                index.files += 1
                ts = parse_ts(m.group(3))
                if ts is None:
                    index.unparsed += 1
                    continue
                index.candidates[(m.group(1), int(m.group(2)))].append(
                    (ts, m.group(4)))
    return index


def lane_of(name, index):
    """Parser label of a request file name; LANE_UNKNOWN when unpaired.

    The pairing is TEMPORAL: a response pairs with the request when
    `0 <= ts_resp - ts_req <= PAIR_WINDOW_SECONDS`. A key with no candidate
    in that window (no response, or a response of another life) and a key
    with SEVERAL candidates in it (two lives close enough to overlap) both
    give LANE_UNKNOWN: the lane is NEVER guessed. A request name whose date
    is not a real one has no window to pair in: LANE_UNKNOWN as well.
    """
    m = REQ_RE.match(name)
    if m:
        t_req = parse_ts(m.group(3))
        if t_req is None:
            return LANE_UNKNOWN
        cands = index.candidates.get((m.group(1), int(m.group(2))))
        if cands:
            hits = [label for ts, label in cands
                    if 0 <= ts - t_req <= PAIR_WINDOW_SECONDS]
            if len(hits) == 1:
                return hits[0]
    return LANE_UNKNOWN


def engine_system(system_value, lane):
    """The `system` the provider receives, for a KNOWN lane.

    A native request keeps the billing line - the proxy does not strip it on
    the Anthropic lane, so the fork it carries is real there. Any other
    parser label gets the proxy's strip.
    """
    if lane == NATIVE_LABEL:
        return system_value
    return strip_billing_header(system_value)


def read_capture(path, want_body, lane=LANE_UNKNOWN):
    """Parse one capture. Returns a record dict, or None when unreadable.

    Never keeps the raw bytes: only the derived fields and, for the seeded
    body sample, the canonical body bytes. `lane` is the parser label read
    from the paired response's name (LANE_UNKNOWN when there is none):
    `system_engine` is None for an unknown lane - the engine plane is never
    guessed.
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
    has_system = "system" in body
    return {
        "machine": machine,
        "model": model,
        "session": session_key(raw),
        "has_system": has_system,
        "system": canon(body["system"]) if has_system else b"",
        "body": canon(body) if want_body else None,
        "lane": lane,
        "markers": billing_markers(body["system"]) if has_system else ("", "", ""),
        "system_engine": (canon(engine_system(body["system"], lane))
                          if has_system and lane != LANE_UNKNOWN else None),
    }


def enumerate_window(dirpath, since, until):
    """[(name, ts)] of the req files of the window, oldest first.

    Both bounds are normalised to the filename ts form first, so a caller
    passing the colon-ISO spelling gets the window it named.

    The COUNT is over the window, not the directory: a corpus directory holds
    every day it kept (hundreds of thousands of names), and only the names
    whose ts falls in [since, until) belong to this run — `len(...)` is the
    window's request count, never a count of the folder.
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


def labels_of(rec, with_build=False):
    """The groups a record belongs to.

    Three by default - (machine, model), machine, fleet. With `with_build`
    (the engine view) a fourth: (`build`, cc_version, cc_entrypoint), for a
    record whose captured system carries a billing line. A record without
    one joins no build group: it has no build to be grouped by.
    """
    machine = rec["machine"] or NO_MACHINE
    model = rec["model"] or UNKNOWN_MODEL
    labels = [("machine_model", machine, model), ("machine", machine, ""),
              ("fleet", "", "")]
    if with_build:
        version, entrypoint, _workload = rec.get("markers") or ("", "", "")
        if version:
            labels.append(("build", version, entrypoint or UNKNOWN_MODEL))
    return labels


def new_acc(paired=False):
    """An empty group accumulator.

    `paired` (the engine view) opens the two-plane sub-accumulator and the
    lane / build columns; without it the accumulator is exactly what it was
    before the engine view existed.
    """
    acc = {"slices": 0, "requests": 0, "sessions": 0,
           "group_prefixes": [], "pair_hist": Counter(), "body_pair_hist": Counter()}
    if paired:
        acc["paired"] = {"requests": 0, "hub_group_prefixes": [],
                         "hub_pair_hist": Counter(), "engine_group_prefixes": [],
                         "engine_pair_hist": Counter()}
        acc["lane"] = Counter()
        acc["cc_versions"] = Counter()
        acc["entrypoints"] = Counter()
        acc["workloads"] = Counter()
    return acc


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
    paired = acc.get("paired")
    if paired is None:
        return
    # ENGINE VIEW: both planes on the requests of KNOWN lane - the same
    # subset on each, so they compare like for like. A group prefix has no
    # meaning on one request, so the subset is per slice, as above.
    for r in records:
        acc["lane"][r["lane"]] += 1
        version, entrypoint, workload = r.get("markers") or ("", "", "")
        if version:
            acc["cc_versions"][version] += 1
        if entrypoint:
            acc["entrypoints"][entrypoint] += 1
        if workload:
            acc["workloads"][workload] += 1
    hub = [(r["session"], r["system"]) for r in records
           if r["system_engine"] is not None]
    engine = [(r["session"], r["system_engine"]) for r in records
              if r["system_engine"] is not None]
    paired["requests"] += len(hub)
    for plane, plane_values in (("hub", hub), ("engine", engine)):
        gp = group_prefix([v for _, v in plane_values])
        if gp is not None:
            paired[plane + "_group_prefixes"].append(gp)
        _pairs, hist = pairwise_prefix_stats(plane_values)
        paired[plane + "_pair_hist"].update(hist)


def summarize(acc):
    """Percentile summary of one group's accumulator."""
    gp = acc["group_prefixes"]
    pairs = sum(acc["pair_hist"].values())
    below = sum(v for k, v in acc["pair_hist"].items() if k < 300)
    body = sum(acc["body_pair_hist"].values())
    body_ge_4k = sum(v for k, v in acc["body_pair_hist"].items() if k >= 4096)
    row = {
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
    if acc.get("paired") is not None:
        row["engine_view"] = summarize_paired(acc)
    return row


def summarize_paired(acc):
    """The engine view of one group: two planes on the paired subset, and
    the lane / build columns read over EVERY attributed request of the group
    with a system (a request of unknown lane is counted, never dropped from
    the columns)."""
    p = acc["paired"]
    return {
        "lane": dict(acc["lane"]),
        "paired_requests": p["requests"],
        "hub_group_prefix": percentiles(histogram(p["hub_group_prefixes"])),
        "engine_group_prefix": percentiles(histogram(p["engine_group_prefixes"])),
        "hub_pairwise_prefix": percentiles(p["hub_pair_hist"]),
        "engine_pairwise_prefix": percentiles(p["engine_pair_hist"]),
        "cc_versions": dict(acc["cc_versions"].most_common()),
        "entrypoints": dict(acc["entrypoints"].most_common()),
        "workloads": dict(acc["workloads"].most_common()),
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
    engine_view = bool(getattr(args, "engine_view", False))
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
        "engine_view": engine_view,
        "resp_names": 0, "lane_keys": 0, "lane_collisions": 0,
        "unparsed_req_names": 0, "unparsed_resp_names": 0,
        "groups": [],
    }
    if not names:
        return report

    # The engine view needs the lane, and the lane lives in the response's
    # NAME: one directory listing, no response opened. `resp_names` counts
    # the response FILES, `lane_keys` the distinct (pid, counter) keys and
    # `lane_collisions` the keys carrying more than one candidate - two
    # lives of the hub write the same keys. `unparsed_resp_names` counts the
    # response names whose date is not a real one (never candidates), and
    # `unparsed_req_names`, in the slicing loop below, the request names of
    # that kind: both are counted apart, never guessed.
    lanes = lane_map(args.dir) if engine_view else LaneIndex()
    report["resp_names"] = lanes.files
    report["lane_keys"] = lanes.keys
    report["lane_collisions"] = lanes.collisions
    report["unparsed_resp_names"] = lanes.unparsed

    rng = random.Random(args.seed)
    slices = defaultdict(list)
    body_flags = {}
    for fn, ts in names:
        sindex = slice_index(ts, args.slice_seconds)
        if sindex is None:
            # A name whose date is not a real one cannot be placed in a
            # slice: it is counted apart, never read, never guessed.
            report["unparsed_req_names"] += 1
            continue
        slices[sindex].append(fn)
        body_flags[fn] = rng.random() < args.body_sample_rate
    report["slices"] = len(slices)

    accs = defaultdict(lambda: new_acc(engine_view))
    seen_sessions = set()
    pool = ThreadPoolExecutor(max_workers=args.workers)
    started = time.time()
    done = 0
    try:
        for sindex in sorted(slices):
            futures = [pool.submit(read_capture, os.path.join(args.dir, fn),
                                   body_flags[fn], lane_of(fn, lanes))
                       for fn in slices[sindex]]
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
                    for label in labels_of(rec, engine_view):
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
    unparsed_req = report.get("unparsed_req_names", 0)
    unparsed_resp = report.get("unparsed_resp_names", 0)
    if unparsed_req or unparsed_resp:
        # The #933 shape: the line names what could not be read, it never
        # hides it behind a zero.
        print("UNPARSED: %d request name(s) and %d response name(s) carry a date that"
              " is not real - counted apart, never read, never paired"
              % (unparsed_req, unparsed_resp))
        sys.stderr.write(
            "UNPARSED: %d capture name(s) carry an impossible date - they are counted"
            " apart, never placed in a slice, never paired.\n"
            % (unparsed_req + unparsed_resp))
        sys.stderr.flush()
    print("slices : %d" % report.get("slices", 0))
    if not report["groups"]:
        print("no group with an attributed request carrying a system prompt")
        return
    print("")
    print("HUB PLANE - every request of the window, on the capture as it stands")
    print("(pre-strip). The engine plane, when asked for, is computed on the PAIRED")
    print("subset only - the two are not the same population.")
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
        # Only the machine rows and the fleet row live here. A `build` group
        # is named by its cc_version: printed under this header it would read
        # as a machine.
        if row["group"]["kind"] not in ("machine", "fleet"):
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
    if report.get("engine_view"):
        print_engine_view(report)


def print_engine_view(report):
    """The two planes side by side, and the build columns.

    The hub plane is what the capture holds (the client sent it, billing
    line included). The engine plane is what the provider receives: the
    capture minus that line, with the proxy's own regex, on every request
    whose lane is known and not native. A request of unknown lane is left
    out of BOTH planes here, so the two compare on the same population.
    """
    print("")
    print("ENGINE VIEW - the provider's plane: the capture minus the billing-header line")
    print("  the proxy strips on the non-native lanes (its own regex); a native request")
    print("  keeps it, so its fork is real. Both planes below are computed on the")
    print("  requests of KNOWN lane (the lane is read from the paired resp-*.sse NAME:")
    print("  no response is opened). The strip is modelled; what an adapter adds or")
    print("  merges after the capture is not.")
    print("  resp-* files read: %d | keys=%d | collisions=%d | unparsed=%d" % (
        report.get("resp_names", 0), report.get("lane_keys", 0),
        report.get("lane_collisions", 0), report.get("unparsed_resp_names", 0)))
    fleet = next((r for r in report["groups"] if r["group"]["kind"] == "fleet"), None)
    ev = fleet.get("engine_view") if fleet else None
    if ev:
        known = sum(ev["lane"].values())
        paired = ev["paired_requests"]
        print("  paired requests: %d of %d carrying a system (%.1f %%)" % (
            paired, known, (100.0 * paired / known) if known else 0.0))
        if not paired:
            # The #933 shape: the line names the unknown, never "no traffic".
            sys.stderr.write(
                "BLIND: 0 request of KNOWN lane in this window - the engine plane is "
                "EMPTY (the hub-plane figures above cover every request, the engine "
                "ones cover none). The lane is read from the paired resp-*.sse NAME: "
                "no response is opened, so a window whose responses were rotated out "
                "reads as empty.\n")
            sys.stderr.flush()
        print("")
        print("FLEET: lane %s | paired requests %d" % (ev["lane"], ev["paired_requests"]))
        print("  group prefix p50 : hub %s B -> engine %s B" % (
            cell(ev["hub_group_prefix"], "p50"), cell(ev["engine_group_prefix"], "p50")))
        print("  pair  prefix p50 : hub %s B -> engine %s B" % (
            cell(ev["hub_pairwise_prefix"], "p50"),
            cell(ev["engine_pairwise_prefix"], "p50")))
    print("")
    print("%-16s %-22s %7s | %10s %10s | %10s %10s | %s" % (
        "machine", "model", "paired", "grp hub", "grp engine",
        "pair hub", "pair engine", "cc_version"))
    for row in report["groups"]:
        if row["group"]["kind"] != "machine_model" or not row.get("engine_view"):
            continue
        ev = row["engine_view"]
        builds = ", ".join("%s x%d" % (v, n)
                           for v, n in list(ev["cc_versions"].items())[:3]) or "-"
        print("%-16s %-22s %7d | %10s %10s | %10s %10s | %s" % (
            row["group"]["machine"], row["group"]["model"], ev["paired_requests"],
            cell(ev["hub_group_prefix"], "p50"), cell(ev["engine_group_prefix"], "p50"),
            cell(ev["hub_pairwise_prefix"], "p50"),
            cell(ev["engine_pairwise_prefix"], "p50"), builds))
    builds = [r for r in report["groups"]
              if r["group"]["kind"] == "build" and r.get("engine_view")]
    if builds:
        print("")
        print("PER BUILD (cc_version, cc_entrypoint) - the same client build, alone:")
        print("%-24s %-18s %7s | %10s %10s | %10s %10s" % (
            "cc_version", "cc_entrypoint", "paired", "grp hub", "grp engine",
            "pair hub", "pair engine"))
        for row in builds:
            ev = row["engine_view"]
            print("%-24s %-18s %7d | %10s %10s | %10s %10s" % (
                row["group"]["machine"], row["group"]["model"], ev["paired_requests"],
                cell(ev["hub_group_prefix"], "p50"),
                cell(ev["engine_group_prefix"], "p50"),
                cell(ev["hub_pairwise_prefix"], "p50"),
                cell(ev["engine_pairwise_prefix"], "p50")))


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
    ap.add_argument("--engine-view", dest="engine_view", action="store_true",
                    help="also compute the figures on the provider's plane: the "
                         "captured system minus the billing-header line the proxy "
                         "strips on the non-native lanes (the lane is read from "
                         "the paired resp-*.sse NAME), with the cc_version / "
                         "cc_entrypoint / cc_workload columns per group")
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
