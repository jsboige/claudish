#!/usr/bin/env python3
"""Pins for scripts/relay-ttft-series.py — the header wait of forwarded requests, per hour.

No docker, no network: the corpus is synthetic (upstream `hub.example`,
fabricated timestamps on 2026-11-26) and every expected value is computed BY
HAND from the lines of `corpus()` below. The marker lines carry the shape the
producer writes (`  [ttft] ...`: two spaces, traffic-markers.ts), so that the
form `docker logs` prints WITHOUT `-t` is the real one.

THE TRAPS EACH PIN HOLDS (the wrong-but-plausible row it produces):
  T1 the per-hour median by hand: a slow hour and a fast hour, every field.
  T2 an hour with no header wait of the table model is named, never skipped
     and never a zero: three rows, three texts. Between two bounds every bucket
     is listed; without them a bucket that carries no timed `[ttft]` line is not
     listed (the output says why), one that carries another model's line is
     named with what it holds.
  T3 the window: --since is inclusive, --until exclusive, read on the line's own
     timestamp.
  T4 an even count takes the UPPER median (the definition of the published
     series): 1, 2, 9, 40 s reads 9 s, `mid`.
  T5 an AUTONOMOUS episode is another server: the local concrete is never the
     requested id; every line stamped inside an episode (the local concrete's
     included, a ` sync` line included) is dropped only with --episodes, and
     counted.
  T6 the WORD is not the line: a captured body that QUOTES a `[ttft]` line is
     `unparsed` (in no median, counted); a marker line with no stamp is
     `undated` (the same).
  T7 every model of --models is summarised; only --table-model is tabled.
  T8 exit codes through main(): 0 produced, 1 unreadable dump or episode file,
     2 bad argument (model, bucket, bound, window, width).
  T9 the output is ASCII whatever the corpus carries.
  T10 the `docker logs -t` form (stamp, blank) and the reader's TSV form
     (`ts<TAB>source<TAB>text`, what local-log-reader.py --emit writes) give
     the same table and the same kept account.
  T11 a --bucket that does not cut the hour (45, 120) loses no line: the rows
     and the lines are cut by ONE rule, from each day's midnight, and the
     table's n adds up to the summary's. A bound that cuts a bucket is named.
  T12 a `[ttft] ... sync` line is NOT a header wait: labelled `relay` it is a
     buffered forward whose `headers=` holds the generation; labelled by a
     parser it is a local serving. Both are counted apart (the header line
     accounts every kept line) and named on their row.
  T13 a line without a latency (`headers=-1ms`) is counted, never read as a
     wait; a line that is flagged AND without a latency is one line, one class.
  T14 every line that holds `[ttft]` is in ONE class of the header's account.
     The three inputs that read as "nothing" are read or named: the reader's
     TSV, a dump taken without `-t`, a UTF-16 file (PowerShell 5.1 `>`).
  T15 an hour that holds other models' header waits (in --models or not) names
     the class AND the table model; an hour with no line at all keeps
     `no line read`; an hour whose lines are all dropped inside an episode
     says so.
  T16 the edges: the `$` of a bound, --since inclusive at the bound, a bound to
     the second, 30 s / 6 s / 6 000 ms, an empty dump, a marker line with no
     stamp (no traceback).
  T17 split_line(): either input form, and what is not one.
  T18 equal bounds are refused BEFORE the walk of the buckets: a guard whose
     loss is a script that does not end is pinned through ANOTHER process,
     bounded in time — the pin itself can never hang the suite.
  T19 the reader's TSV: the text is everything after the second tab, a tab in
     it included.
  T20 the `$` of the reader's stamp rule: a stamp column that carries text
     after the stamp is no stamp (`unparsed`, never read at a cut instant).
  T21 an instant is an instant: a stamp to the millisecond AT an episode bound
     to the nanosecond, and the other way round.
  T22 the selection reads a ROLE, not a version (#1933): the role's own name,
     a bracketed suffix and any version. An id that changes name in the middle
     of the window gives no empty bucket; the summary lines and the table
     header name the ids counted, with their lines; a window with lines and
     no header wait of a selected role names the ids it read.
  T23 `--models` keeps the reading by exact ids, and the default --table-model
     it had before #1933; --table-model names a ROLE in role mode.
"""
from __future__ import annotations

import contextlib
import importlib.util
import io
import json
import os
import pathlib
import re
import subprocess
import sys
import tempfile
from datetime import datetime

REPO_ROOT = pathlib.Path(__file__).resolve().parents[2]
SCRIPT = REPO_ROOT / "scripts" / "relay-ttft-series.py"

spec = importlib.util.spec_from_file_location("relay_ttft_series", SCRIPT)
assert spec is not None and spec.loader is not None
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

FAILURES: list[str] = []
CHECKS = [0]


def check(name: str, condition: bool, detail: str = "") -> None:
    CHECKS[0] += 1
    if condition:
        print(f"ok - {name}")
    else:
        FAILURES.append(f"{name}: {detail}")
        print(f"not ok - {name}: {detail}")


def run(argv):
    """main() with its two streams captured: (rc, stdout, stderr).

    The historical pins below assert the EXACT-ID reading, which #1933 keeps
    behind --models while the no-flag default becomes the role reading: pin it
    explicitly here (same ids, same default table model as before) so each of
    them still proves what it proved before, not the new default. T22/T23 use
    run_raw() and give their own flags."""
    return run_raw(argv + ["--models", ",".join(MODELS)])


def run_raw(argv):
    """main() exactly as the caller would invoke it, with no flag added."""
    out, err = io.StringIO(), io.StringIO()
    with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
        rc = mod.main(argv)
    return rc, out.getvalue(), err.getvalue()


def run_bounded(argv, seconds):
    """The script as ANOTHER process, ended by force when it outlives `seconds`:
    (rc | None, stdout, stderr, ended_by_force). For a pin on a guard whose loss
    is a script that does not end: the pin goes red, the suite goes on."""
    try:
        done = subprocess.run([sys.executable, str(SCRIPT), *argv],
                              capture_output=True, text=True, encoding="utf-8",
                              errors="replace", timeout=seconds)
    except subprocess.TimeoutExpired:
        return None, "", "", True
    return done.returncode, done.stdout, done.stderr, False


def write(path, text, encoding="utf-8", newline="\n"):
    with open(path, "w", encoding=encoding, newline=newline) as fh:
        fh.write(text)


# --- the corpus: (timestamp or None, text) -------------------------------------

SONNET = "claude-sonnet-5-5"
HAIKU = "claude-haiku-5-5"
OPUS = "claude-opus-5-5"


def ttft(model, req, headers_ms):
    """A marker line as ttftMarkerLine writes it: indented by two spaces."""
    return f"  [ttft] anthropic model={model} reqN={req} headers={headers_ms}ms firstEvent=0ms total={headers_ms}ms"


def sync_ttft(label, model, req, headers_ms, first_event_ms):
    """A `[ttft]` line flagged ` sync` (#1566), the shape ttftMarkerLine writes:
    the label, the flag LAST on the line, total=-1 when the latency is unknown."""
    total = headers_ms + first_event_ms if headers_ms >= 0 else -1
    return (f"  [ttft] {label} model={model} reqN={req} headers={headers_ms}ms "
            f"firstEvent={first_event_ms}ms total={total}ms sync")


EPISODE_START = "2026-11-26T13:05:00.000Z"
EPISODE_END = "2026-11-26T13:30:00.000Z"
QUOTED = '   [system] [{"type":"text","text":"' + ttft(SONNET, 99, 999) + '"}]'
# the marker line of a dump taken without `-t`: the text alone
UNROUTED = ttft(SONNET, 98, 888)
RELAYED_5XX = ("[Relay] hub HTTP 529 (upstream error relayed by a live hub, marked) "
               "\u2014 passed through to client, no local replay (#1213)")
# a marker the shape rule does not read: no unit on the latency
NO_UNIT = "  [ttft] anthropic model=claude-sonnet-5-5 reqN=30 headers=5210 firstEvent=0ms total=5210"


def corpus():
    return [
        # before --since: a slow line the window must not read
        ("2026-11-26T09:59:59.000Z", ttft(SONNET, 1, 100000)),
        ("2026-11-26T10:00:00.000Z", "[Relay] sidecar mode: upstream=http://hub.example:3000 compress=true"),
        # hour 10Z: sorted 1, 3, 45, 62, 300 s -> upper median 45 s, p90 300 s, 3 of 5 at >= 6 s
        ("2026-11-26T10:05:00.000Z", ttft(SONNET, 2, 1000)),
        ("2026-11-26T10:20:00.000Z", ttft(SONNET, 3, 3000)),
        ("2026-11-26T10:35:00.000Z", ttft(SONNET, 4, 45000)),
        ("2026-11-26T10:50:00.000Z", ttft(SONNET, 5, 62000)),
        ("2026-11-26T10:59:59.000Z", ttft(SONNET, 6, 300000)),
        # hour 11Z: sorted 1, 2, 2.5, 3, 5 s -> 2.5 s, none at >= 6 s
        ("2026-11-26T11:00:00.000Z", ttft(SONNET, 7, 5000)),
        ("2026-11-26T11:10:00.000Z", ttft(SONNET, 8, 1000)),
        ("2026-11-26T11:20:00.000Z", ttft(SONNET, 9, 3000)),
        ("2026-11-26T11:30:00.000Z", ttft(SONNET, 10, 2500)),
        ("2026-11-26T11:40:00.000Z", ttft(SONNET, 11, 2000)),
        # hour 12Z: another model's header wait, and a relayed 5xx (no [ttft] line at all)
        ("2026-11-26T12:00:10.000Z", ttft(HAIKU, 12, 700)),
        ("2026-11-26T12:00:20.000Z", RELAYED_5XX),
        # hour 13Z: an episode 13:05 -> 13:30; the local concrete, a LOCAL sync serving, a line
        # stamped inside, one after
        ("2026-11-26T13:05:00.000Z", "[Relay] upstream http://hub.example:3000 DOWN after 3 failure(s) (heartbeat) \u2192 AUTONOMOUS"),
        ("2026-11-26T13:05:00.500Z", "  [ttft] openai model=glm-5.2 reqN=13 headers=2400ms firstEvent=0ms total=2400ms"),
        ("2026-11-26T13:10:00.000Z", ttft(SONNET, 14, 9000)),
        ("2026-11-26T13:20:00.000Z", sync_ttft("openai", "MiniMax-M3.1-Flash", 29, 5000, 10)),
        ("2026-11-26T13:40:00.000Z", ttft(SONNET, 15, 40000)),
        # hour 14Z: 40, 1, 9, 2 s -> upper median 9 s (mid), p90 40 s, 2 of 4 at >= 6 s
        ("2026-11-26T14:00:00.000Z", ttft(SONNET, 16, 40000)),
        ("2026-11-26T14:10:00.000Z", ttft(SONNET, 17, 1000)),
        ("2026-11-26T14:20:00.000Z", ttft(SONNET, 18, 9000)),
        ("2026-11-26T14:30:00.000Z", ttft(SONNET, 19, 2000)),
        ("2026-11-26T14:40:00.000Z", QUOTED),
        (None, UNROUTED),
        ("2026-11-26T14:50:00.000Z", "[claudish] d\u00e9marr\u00e9 \u2713"),
        # at --until: excluded
        ("2026-11-26T15:00:00.000Z", ttft(SONNET, 20, 100000)),
        # hour 16Z carries no [ttft] line at all: a bucket the boundless table does not list
        ("2026-11-26T17:00:00.000Z", ttft(SONNET, 21, 1000)),
        # hours 18Z-20Z, read by their own window (T12, T13): one real forward at 1 s, a
        # buffered forward `relay ... sync` whose headers= holds a 240 s generation, a
        # local serving after the header deadline `openai ... sync`, two more forwards,
        # a line without a latency, and one that is flagged AND without a latency
        ("2026-11-26T18:10:00.000Z", ttft(SONNET, 22, 1000)),
        ("2026-11-26T18:20:00.000Z", sync_ttft("relay", SONNET, 23, 240000, 300000)),
        ("2026-11-26T18:30:00.000Z", sync_ttft("openai", "glm-5.2", 24, 90000, 2000)),
        ("2026-11-26T19:10:00.000Z", ttft(SONNET, 25, 2000)),
        ("2026-11-26T19:50:00.000Z", ttft(SONNET, 26, 3000)),
        ("2026-11-26T20:20:00.000Z", ttft(SONNET, 27, -1)),
        ("2026-11-26T20:40:00.000Z", sync_ttft("anthropic", "MiniMax-M3.1-Flash", 28, -1, 10)),
    ]


def docker_form():
    """What `docker logs -t` prints: the stamp, ONE blank, the line."""
    return [f"{stamp} {text}" if stamp else text for stamp, text in corpus()]


def text_only_form():
    """What `docker logs` prints WITHOUT `-t`: the line, nothing before it."""
    return [text for _, text in corpus()]


def tsv_form():
    """What local-log-reader.py --emit writes: `ts<TAB>source<TAB>text`. The
    reader stamps every record, so the one stamp-less line of the corpus (a
    form `docker logs` alone prints) has no TSV form (the proxy logs on stderr)."""
    return [f"{stamp}\tstderr\t{text}" for stamp, text in corpus() if stamp]


def crafted(model, first_req):
    """Three header waits of ONE model in hour 10Z: 1, 2, 3 s, the docker form."""
    return [f"2026-11-26T10:{minute:02d}:00.000Z {ttft(model, first_req + i, ms)}"
            for i, (minute, ms) in enumerate(((5, 1000), (20, 2000), (35, 3000)))]


EPISODES = [(EPISODE_START, EPISODE_END)]
SINCE, UNTIL = "2026-11-26T10:00:00", "2026-11-26T15:00:00"
LATE_SINCE, LATE_UNTIL = "2026-11-26T18:00:00", "2026-11-26T21:00:00"
MODELS = [SONNET, HAIKU]
DUMP_FIRST, DUMP_LAST = "2026-11-26T09:59:59Z", "2026-11-26T20:40:00Z"


def account(lines, looks, kept, dropped, outside, undated, unparsed):
    """The opening of the header line: every line that holds `[ttft]` is in ONE class."""
    return (f"log lines={lines} ttft looks={looks} = kept {kept} + dropped {dropped} "
            f"+ out of the window {outside} + undated {undated} + unparsed {unparsed}")


def kept_account(kept, waits, relay=0, local=0, no_latency=0, other=0,
                 first=DUMP_FIRST, last=DUMP_LAST):
    """The rest of the header line: the kept lines in one class, then the dump's ends."""
    return (f" | kept [ttft]={kept} = header waits {waits} + sync {relay + local} "
            f"(relay buffered={relay}, local={local}) + without latency={no_latency} "
            f"+ other model={other} | dump first={first} last={last}")


# the docker form over the whole dump: 31 lines hold the word (29 marker lines,
# the quoted one, the undated one); the window 10 -> 15Z keeps 16, drops 3
HEADER = account(35, 31, 16, 3, 10, 1, 1) + kept_account(16, 16)
HEADER_LATE = account(35, 31, 7, 0, 22, 1, 1) + kept_account(7, 3, relay=1, local=2, no_latency=1)
HEADER_OPUS = account(3, 3, 3, 0, 0, 0, 0) + kept_account(
    3, 0, other=3, first="2026-11-26T10:05:00Z", last="2026-11-26T10:35:00Z")
NAMED_OTHER = "n=0 (no header wait of claude-sonnet-5-5 read: not a zero) [its lines: 1 header wait of another model]"
BRACKET_NOTE = ("--- in brackets: the bucket's `[ttft]` lines that are not a header wait of claude-sonnet-5-5 "
                "(` sync` #1566, without latency, dropped inside an episode, or another model's)")


def rows(text):
    """The bucket rows of a run's stdout: {label: stat text}."""
    found = {}
    for line in text.splitlines():
        if line.startswith("2026-") and line[17:18] == " ":
            label, _, stat_text = line.partition(" ")
            found[label] = stat_text.strip()
    return found


def n_of(stat_text):
    """The n of a stat text (0 on an empty bucket)."""
    m = re.search(r"n=\s*(\d+)", stat_text)
    return int(m.group(1)) if m else 0


def summary(model, text):
    """A line of the summary as main() prints it: the key on 18 characters, a blank, the text."""
    return f"{model:18s} {text}"


def accounted(counts):
    """kept = header waits + sync + without latency + other model; and every line
    that holds the word is in ONE class of the account."""
    return (counts["kept"] == counts["waits"] + counts["sync_relay"] + counts["sync_local"]
            + counts["no_latency"] + counts["other_model"]
            and counts["looks"] == counts["kept"] + counts["dropped"] + counts["outside"]
            + counts["undated"] + counts["unparsed"])


def main():
    lines = docker_form()

    # T1, T2, T3, T5, T6, T7 -- the reading itself
    reading = mod.read(lines, MODELS, SINCE, UNTIL, EPISODES)
    values, buckets, aside, counts, first, last = (reading.values, reading.buckets, reading.aside,
                                                   reading.counts, reading.first, reading.last)
    check("T1 first/last stamp of the dump are read on the first and last DATED line",
          (first, last) == ("2026-11-26T09:59:59", "2026-11-26T20:40:00"), f"{first} {last}")
    check("T1 hour 10Z by hand: n=5 med=45.0s p90=300.0s max=300.0s ge6=3/5",
          mod.stat([w for _, w in buckets["2026-11-26T10:00"]])
          == "n=    5 med=   45.0s p90=  300.0s max=  300.0s ge6s=3/5 (60.0%)",
          mod.stat([w for _, w in buckets["2026-11-26T10:00"]]))
    check("T1 hour 10Z regime is slow",
          mod.regime([w for _, w in buckets["2026-11-26T10:00"]]) == "slow")
    check("T1 hour 11Z by hand: n=5 med=2.5s p90=5.0s max=5.0s ge6=0/5",
          mod.stat([w for _, w in buckets["2026-11-26T11:00"]])
          == "n=    5 med=    2.5s p90=    5.0s max=    5.0s ge6s=0/5 (0.0%)",
          mod.stat([w for _, w in buckets["2026-11-26T11:00"]]))
    check("T1 hour 11Z regime is fast",
          mod.regime([w for _, w in buckets["2026-11-26T11:00"]]) == "fast")
    check("T3 the line before --since and the line at --until are out of the window",
          "2026-11-26T09:00" not in buckets and "2026-11-26T15:00" not in buckets
          and 100000 not in values[SONNET], str(sorted(buckets)))
    check("T2 hour 12Z has no table-model line: its bucket carries the haiku line only",
          buckets.get("2026-11-26T12:00") == [(HAIKU, 700)], str(buckets.get("2026-11-26T12:00")))
    check("T2 the empty figure is named, not a number", mod.stat([]) == mod.EMPTY and "not a zero" in mod.EMPTY)
    check("T2 the row of a bucket with lines and no table-model wait names the table model",
          mod.empty_named(SONNET) == "n=0 (no header wait of claude-sonnet-5-5 read: not a zero)"
          and mod.empty_named(HAIKU) == "n=0 (no header wait of claude-haiku-5-5 read: not a zero)"
          and mod.empty_named(SONNET) != mod.EMPTY, mod.empty_named(SONNET))
    check("T4 hour 14Z even count: upper median 9.0 s, p90 40.0 s, 2 of 4, regime mid",
          mod.stat([w for _, w in buckets["2026-11-26T14:00"]])
          == "n=    4 med=    9.0s p90=   40.0s max=   40.0s ge6s=2/4 (50.0%)"
          and mod.regime([w for _, w in buckets["2026-11-26T14:00"]]) == "mid",
          mod.stat([w for _, w in buckets["2026-11-26T14:00"]]))
    check("T5 with --episodes the line stamped inside the episode is dropped and counted",
          counts["dropped"] == 3 and counts["sync_relay"] == 0 and counts["sync_local"] == 0
          and values[SONNET] == [1000, 3000, 45000, 62000, 300000,
                                 5000, 1000, 3000, 2500, 2000, 40000,
                                 40000, 1000, 9000, 2000],
          f"dropped={counts['dropped']} n_sonnet={len(values[SONNET])} sync={counts['sync_local']}")
    no_ep = mod.read(lines, MODELS, SINCE, UNTIL, [])
    check("T5 without --episodes the same line is kept (the two readings differ by exactly it)",
          no_ep.values[SONNET] == values[SONNET][:10] + [9000] + values[SONNET][10:]
          and no_ep.counts["dropped"] == 0 and no_ep.counts["sync_local"] == 1 and no_ep.counts["other_model"] == 1,
          f"n={len(no_ep.values[SONNET])} counts={no_ep.counts}")
    check("T5 the local concrete `glm-5.2` is never a requested id: not in the values",
          "glm-5.2" not in values and values[HAIKU] == [700], str(values[HAIKU]))
    edge = ["2026-11-26T13:05:00.300Z " + ttft(SONNET, 31, 1000),
            "2026-11-26T13:05:00.500Z " + ttft(SONNET, 32, 2000),
            "2026-11-26T13:29:59.900Z " + ttft(SONNET, 33, 3000),
            "2026-11-26T13:30:00.000Z " + ttft(SONNET, 34, 4000)]
    fine = mod.read(edge, MODELS, "", "", [("2026-11-26T13:05:00.500Z", "2026-11-26T13:30:00.000Z")])
    check("T5 an episode is read to the millisecond: inside from its start instant, outside from its end instant",
          fine.values[SONNET] == [1000, 4000] and fine.counts["dropped"] == 2,
          f"{fine.values[SONNET]} dropped={fine.counts['dropped']}")
    # the form scripts/relay-episodes.py --json writes (measured 19/12): 9 fraction digits
    nano = mod.read(["2026-12-19T00:47:51.308467100Z " + ttft(SONNET, 36, 1000),
                     "2026-12-19T00:47:51.308467436Z " + ttft(SONNET, 37, 2000),
                     "2026-12-19T00:47:51.308467900Z " + ttft(SONNET, 38, 3000)],
                    MODELS, "", "", [("2026-12-19T00:47:51.308467436Z", "2026-12-19T01:13:48.590781748Z")])
    check("T5 an episode bound written to the nanosecond is read to the nanosecond (the reader's own JSON)",
          nano.values[SONNET] == [1000] and nano.counts["dropped"] == 2, f"{nano.values[SONNET]}")
    check("T6 the quoted [ttft] line and the undated one are in no median: unparsed=1, undated=1",
          999 not in values[SONNET] and 888 not in values[SONNET] and counts["undated"] == 1
          and counts["unparsed"] == 1 and counts["kept"] == 16, f"undated={counts['undated']} kept={counts['kept']}")
    check("T6 every line of the corpus was read", counts["lines"] == len(lines), str(counts))
    check("T14 every line that holds [ttft] is in ONE class: looks 31 = kept 16 + dropped 3 + outside 10 + undated 1 + unparsed 1",
          accounted(counts) and counts["looks"] == 31 and counts["dropped"] == 3 and counts["outside"] == 10,
          str(counts))
    check("T12 every kept line of the window is in one class (header waits 16 = 15 sonnet + 1 haiku)",
          counts["waits"] == 16 and counts["kept"] == 16, f"{counts}")
    check("T2/T5 aside: what each bucket holds besides header waits of --models (the haiku line is one of them)",
          dict(aside) == {"2026-11-26T13:00": {"sync": 0, "no_latency": 0, "dropped": 3, "other_model": 0}},
          str(dict(aside)))

    # T12, T13 -- the sync lines and the line without a latency, through read()
    late = mod.read(lines, MODELS, LATE_SINCE, LATE_UNTIL, [])
    l_values, l_buckets, l_aside, l_counts = late.values, late.buckets, late.aside, late.counts
    check("T12 through read(): the three real forwards are the waits (1, 2, 3 s), neither sync line is",
          l_values[SONNET] == [1000, 2000, 3000] and l_values[HAIKU] == []
          and dict(l_buckets) == {"2026-11-26T18:00": [(SONNET, 1000)],
                                  "2026-11-26T19:00": [(SONNET, 2000), (SONNET, 3000)]},
          f"{l_values} {dict(l_buckets)}")
    check("T12 through read(): the relay-labelled sync line and the parser-labelled ones are counted apart",
          l_counts["sync_relay"] == 1 and l_counts["sync_local"] == 2, str(l_counts))
    check("T13 through read(): the line without a latency is counted, never read; a flagged one is sync only",
          l_counts["no_latency"] == 1 and accounted(l_counts) and l_counts["kept"] == 7 and l_counts["outside"] == 22,
          str(l_counts))
    check("T12/T13 through read(): each bucket names what it holds besides header waits",
          dict(l_aside) == {"2026-11-26T18:00": {"sync": 2, "no_latency": 0, "dropped": 0, "other_model": 0},
                            "2026-11-26T20:00": {"sync": 1, "no_latency": 1, "dropped": 0, "other_model": 0}},
          str(dict(l_aside)))
    check("T12 the hour is fast where its three lines read together would say slow",
          mod.regime([1000, 240000, 90000]) == "slow"
          and mod.regime([w for _, w in l_buckets["2026-11-26T18:00"]]) == "fast")
    zero = mod.read(["2026-11-26T18:15:00.000Z " + ttft(SONNET, 35, 0)], MODELS, LATE_SINCE, LATE_UNTIL, [])
    check("T13 a latency of 0 ms is a header wait (measured): only a negative one is `without latency`",
          zero.values[SONNET] == [0] and zero.counts["waits"] == 1 and zero.counts["no_latency"] == 0,
          f"{zero.values[SONNET]} {zero.counts['no_latency']}")

    # T11 -- the cut of the buckets: one rule for the rows and for the lines
    day100 = mod.bucket_labels(datetime(2026, 11, 26), datetime(2026, 11, 27), 100)
    check("T11 a label is always the key of its own first minute, at 45, 100 and 120 min",
          all(mod.bucket_key(label + ":00", w) == label
              for w in (45, 100, 120)
              for label in mod.bucket_labels(datetime(2026, 11, 26), datetime(2026, 11, 27), w)),
          "labels and keys disagree")
    check("T11 a bucket never straddles midnight, at 60 min or at a width that does not cut the day",
          day100[0] == "2026-11-26T00:00" and day100[-1] == "2026-11-26T23:20" and len(day100) == 15
          and mod.bucket_key("2026-11-26T23:59:59", 100) == "2026-11-26T23:20"
          and mod.bucket_labels(datetime(2026, 11, 26, 23, 30), datetime(2026, 11, 27, 0, 30), 100)
          == ["2026-11-26T23:20", "2026-11-27T00:00"]
          and mod.bucket_labels(datetime(2026, 11, 26, 22, 30), datetime(2026, 11, 27, 0, 30), 60)
          == ["2026-11-26T22:00", "2026-11-26T23:00", "2026-11-27T00:00"]
          and len(mod.bucket_labels(datetime(2026, 11, 26), datetime(2026, 11, 27), 60)) == 24,
          f"{day100[:2]} … {day100[-1:]}")
    check("T16 a --until to the second lists the bucket that holds the window's last instants",
          mod.bucket_labels(datetime(2026, 11, 26, 13, 0, 30), datetime(2026, 11, 26, 13, 0, 45), 60)
          == ["2026-11-26T13:00"]
          and mod.bucket_labels(datetime(2026, 11, 26, 12, 59, 30), datetime(2026, 11, 26, 13, 0, 30), 60)
          == ["2026-11-26T12:00", "2026-11-26T13:00"], "labels of a window cut inside a minute")
    check("T16 the edges of the regime and of ge6s: 30 s is slow, 6 s is not fast, 6 000 ms counts",
          mod.regime([29999]) == "mid" and mod.regime([30000]) == "slow"
          and mod.regime([5999]) == "fast" and mod.regime([6000]) == "mid"
          and mod.stat([5999, 6000]) == "n=    2 med=    6.0s p90=    6.0s max=    6.0s ge6s=1/2 (50.0%)",
          f"{mod.regime([6000])} {mod.stat([5999, 6000])}")
    check("T16 --since is inclusive: a line stamped AT the bound is in the window",
          mod.read(lines, MODELS, "2026-11-26T11:00:00", "2026-11-26T12:00:00", []).values[SONNET]
          == [5000, 1000, 3000, 2500, 2000], "the line stamped at --since is out")

    # T2, T7, T9, T11, T12, T13 -- through main(), the docker form
    with tempfile.TemporaryDirectory() as tmp:
        dump = os.path.join(tmp, "dump.log")
        write(dump, "\n".join(lines) + "\n")
        eps = os.path.join(tmp, "episodes.json")
        write(eps, json.dumps({"episodes": [{"start": EPISODE_START, "end": EPISODE_END}]}))
        base = [dump, "--since", SINCE, "--until", UNTIL, "--episodes", eps]
        rc, out, err = run(base)
        table = rows(out)
        check("T8 a produced reading exits 0 with an empty stderr", rc == 0 and err == "", f"rc={rc} err={err}")
        check("T2 five rows, one per hour of the window, in order",
              [k[:16] for k in table] == ["2026-11-26T10:00", "2026-11-26T11:00", "2026-11-26T12:00",
                                          "2026-11-26T13:00", "2026-11-26T14:00"], str(list(table)))
        check("T2/T15 the hour that holds another model's header wait names the class and the table model",
              table.get("2026-11-26T12:00Z") == NAMED_OTHER, str(table.get("2026-11-26T12:00Z")))
        check("T5/T2 an hour with header waits and dropped lines: the figure, then what is not a header wait",
              table.get("2026-11-26T13:00Z")
              == "n=    1 med=   40.0s p90=   40.0s max=   40.0s ge6s=1/1 (100.0%) "
                 "[not header waits: 3 dropped inside an AUTONOMOUS episode]",
              str(table.get("2026-11-26T13:00Z")))
        check("T2 the day line counts the regimes and the empty hour (no header wait of the table model)",
              "2026-11-26 buckets= 5 slow= 2 mid= 1 fast= 1 empty= 1" in out,
              "\n".join(l for l in out.splitlines() if l.startswith("2026-11-26 buckets")))
        check("T2 the output says every bucket is listed, and what `empty` counts",
              "every bucket between --since and --until is listed, the empty ones included" in out
              and "--- empty = no header wait of claude-sonnet-5-5 in the bucket: its row says what it holds, if anything" in out,
              out)
        check("T11 bounds that open and close their buckets cut none: no partial line",
              "partial buckets" not in out, out)
        check("T7 the haiku model is summarised, not tabled",
              f"{HAIKU:18s} n=    1 med=    0.7s" in out and "model=claude-haiku" not in out
              and "p90=    0.7s" in out, out)
        check("T7 the sonnet summary by hand: the window's 15 waits, upper median 3.0 s, p90 62.0 s, 6 of 15 at >= 6 s",
              f"{SONNET:18s} n=   15 med=    3.0s p90=   62.0s max=  300.0s ge6s=6/15 (40.0%)" in out, out)
        check("T14 the header line opens with the account of every line that holds [ttft], then the kept account",
              out.splitlines()[0] == HEADER, out.splitlines()[0])
        check("T14 the header line carries the blind spot",
              "a relayed 4xx/5xx writes no [ttft]: not counted" in out, out)
        check("T12 the legend names the four kinds of lines a bracket holds", BRACKET_NOTE in out, out)
        check("T9 the output is ASCII whatever the corpus carries", out.isascii(), out)

        rc2, out2, _ = run([dump])
        table2 = rows(out2)
        check("T2 without the two bounds a bucket with no line at all is NOT listed, and the output says why",
              rc2 == 0 and "2026-11-26T16:00Z" not in table2
              and "2026-11-26T09:00Z" in table2 and "2026-11-26T15:00Z" in table2
              and "2026-11-26T17:00Z" in table2 and "2026-11-26T18:00Z" in table2
              and "2026-11-26T20:00Z" not in table2
              and "NOT listed: give both --since and --until to name them" in out2, out2)
        check("T2 without the two bounds a bucket that carries another model's line is named with what it holds",
              table2.get("2026-11-26T12:00Z") == NAMED_OTHER, str(table2.get("2026-11-26T12:00Z")))
        rc3, out3, _ = run([dump, "--since", "2026-11-26T10", "--until", "2026-11-26T11"])
        check("T3 a date-and-hour bound means :00:00 (one row, the 10Z one)",
              rc3 == 0 and list(rows(out3)) == ["2026-11-26T10:00Z"], out3)
        rc4, out4, _ = run(base + ["--no-table"])
        check("T7 --no-table prints the summary lines and no row",
              rc4 == 0 and rows(out4) == {} and "kept [ttft]=16" in out4, out4)

        # T12, T13 through main(): the late window, by the hour
        rc5, out5, _ = run([dump, "--since", LATE_SINCE, "--until", LATE_UNTIL])
        late_rows = rows(out5)
        check("T12 the sync lines are not header waits: hour 18Z reads its single real forward",
              rc5 == 0 and late_rows.get("2026-11-26T18:00Z")
              == "n=    1 med=    1.0s p90=    1.0s max=    1.0s ge6s=0/1 (0.0%) [not header waits: 2 sync]",
              str(late_rows))
        check("T12 the summary carries the three real forwards (2.0 s), not the 90 s the lines of 18Z would give",
              f"{SONNET:18s} n=    3 med=    2.0s p90=    3.0s max=    3.0s ge6s=0/3 (0.0%)" in out5
              and "2026-11-26 buckets= 3 slow= 0 mid= 0 fast= 2 empty= 1" in out5, out5)
        check("T13 a line without a latency is counted, not read: its hour is named with what it holds",
              late_rows.get("2026-11-26T20:00Z")
              == "n=0 (no header wait of claude-sonnet-5-5 read: not a zero) [its lines: 1 sync, 1 without latency]",
              str(late_rows))
        check("T12 the header line accounts every kept line in one class",
              out5.splitlines()[0] == HEADER_LATE, out5.splitlines()[0])

        # T11 through main(): widths that do not cut the hour
        rc6, out6, _ = run([dump, "--since", "2026-11-26T10", "--until", "2026-11-26T13", "--bucket", "45"])
        wide = rows(out6)
        check("T11 --bucket 45: five rows cut from midnight, each a key of its own lines",
              rc6 == 0 and list(wide) == ["2026-11-26T09:45Z", "2026-11-26T10:30Z", "2026-11-26T11:15Z",
                                          "2026-11-26T12:00Z", "2026-11-26T12:45Z"], str(list(wide)))
        check("T11 --bucket 45: the rows by hand (2, 5 and 3 lines; one with another model only; one with no line)",
              [wide.get(k) for k in wide] == [
                  "n=    2 med=    3.0s p90=    3.0s max=    3.0s ge6s=0/2 (0.0%)",
                  "n=    5 med=   45.0s p90=  300.0s max=  300.0s ge6s=3/5 (60.0%)",
                  "n=    3 med=    2.5s p90=    3.0s max=    3.0s ge6s=0/3 (0.0%)",
                  NAMED_OTHER,
                  mod.EMPTY],
              str(wide))
        check("T11 --bucket 45: the table keeps every line of the window (10 + 1 in the rows, 10 + 1 in the summary)",
              sum(n_of(v) for v in wide.values()) == 10
              and f"{SONNET:18s} n=   10 med=    3.0s p90=  300.0s max=  300.0s ge6s=3/10 (30.0%)" in out6
              and f"{HAIKU:18s} n=    1 med=    0.7s" in out6
              and "kept [ttft]=11 = header waits 11" in out6
              and "2026-11-26 buckets= 5 slow= 1 mid= 0 fast= 2 empty= 2" in out6, out6)
        check("T11 --bucket 45: a line names the two buckets the bounds cut",
              "--- partial buckets (the row holds the window's part of the bucket only): "
              "first: bucket 2026-11-26T09:45Z, window from 2026-11-26T10:00Z; "
              "last: bucket 2026-11-26T12:45Z, window until 2026-11-26T13:00Z" in out6, out6)
        rc7, out7, _ = run(base + ["--bucket", "120"])
        two_hours = rows(out7)
        check("T11 --bucket 120: three rows of two hours, the odd hours are not lost (10 + 1 + 4 = 15)",
              rc7 == 0 and list(two_hours) == ["2026-11-26T10:00Z", "2026-11-26T12:00Z", "2026-11-26T14:00Z"]
              and two_hours["2026-11-26T10:00Z"] == "n=   10 med=    3.0s p90=  300.0s max=  300.0s ge6s=3/10 (30.0%)"
              and two_hours["2026-11-26T12:00Z"]
              == "n=    1 med=   40.0s p90=   40.0s max=   40.0s ge6s=1/1 (100.0%) " \
                 "[not header waits: 3 dropped inside an AUTONOMOUS episode, 1 header wait of another model]"
              and sum(n_of(v) for v in two_hours.values()) == 15, str(two_hours))
        check("T11 --bucket 120: only the last bucket is cut (15:00Z is not a bucket start at 120 min)",
              "partial buckets (the row holds the window's part of the bucket only): "
              "last: bucket 2026-11-26T14:00Z, window until 2026-11-26T15:00Z" in out7 and "first:" not in out7, out7)

        # T15 -- an hour with no header wait of the table model: the three rows
        rc16, out16, _ = run([dump, "--since", "2026-11-26T16", "--until", "2026-11-26T18"])
        check("T15 an hour with no [ttft] line at all keeps `no line read`; the next one carries its figure",
              rc16 == 0 and rows(out16) == {"2026-11-26T16:00Z": mod.EMPTY,
                                            "2026-11-26T17:00Z": "n=    1 med=    1.0s p90=    1.0s max=    1.0s ge6s=0/1 (0.0%)"},
              str(rows(out16)))
        rc17, out17, _ = run([dump, "--since", "2026-11-26T13", "--until", "2026-11-26T14", "--bucket", "30", "--episodes", eps])
        check("T15 an hour whose lines are all dropped inside an episode says so",
              rc17 == 0 and rows(out17) == {
                  "2026-11-26T13:00Z": "n=0 (no header wait of claude-sonnet-5-5 read: not a zero) "
                                       "[its lines: 3 dropped inside an AUTONOMOUS episode]",
                  "2026-11-26T13:30Z": "n=    1 med=   40.0s p90=   40.0s max=   40.0s ge6s=1/1 (100.0%)"},
              str(rows(out17)))
        rc30, out30, _ = run([dump, "--since", "2026-11-26T13", "--until", "2026-11-26T13:30", "--episodes", eps])
        check("T15 a window whose every marker line is dropped: read and dropped, so not `no line read`",
              rc30 == 0 and rows(out30) == {"2026-11-26T13:00Z": "n=0 (no header wait of claude-sonnet-5-5 read: not a zero) "
                                                               "[its lines: 3 dropped inside an AUTONOMOUS episode]"}
              and out30.splitlines()[0] == account(35, 31, 0, 3, 26, 1, 1) + kept_account(0, 0)
              and f"{SONNET:18s} n=0 (no header wait of claude-sonnet-5-5 read: not a zero)" in out30
              and "2026-11-26 buckets= 1 slow= 0 mid= 0 fast= 0 empty= 1" in out30, out30)
        opus_dump = os.path.join(tmp, "opus.log")
        write(opus_dump, "\n".join(crafted(OPUS, 40)) + "\n")
        haiku_dump = os.path.join(tmp, "haiku.log")
        write(haiku_dump, "\n".join(crafted(HAIKU, 50)) + "\n")
        hour = ["--since", "2026-11-26T10", "--until", "2026-11-26T11"]
        rc18, out18, _ = run([opus_dump] + hour)
        check("T15 an hour of a model OUTSIDE --models: the row names the class, the header counts it `other model`",
              rc18 == 0 and rows(out18) == {"2026-11-26T10:00Z": NAMED_OTHER.replace("1 header wait", "3 header waits")}
              and out18.splitlines()[0] == HEADER_OPUS
              and "2026-11-26 buckets= 1 slow= 0 mid= 0 fast= 0 empty= 1" in out18
              and f"{SONNET:18s} n=0 (no header wait of claude-sonnet-5-5 read: not a zero)" in out18, out18)
        rc19, out19, _ = run([haiku_dump] + hour)
        check("T15 an hour of a model INSIDE --models: the same row, while the model's own summary reads n=3",
              rc19 == 0 and rows(out19) == {"2026-11-26T10:00Z": NAMED_OTHER.replace("1 header wait", "3 header waits")}
              and f"{HAIKU:18s} n=    3 med=    2.0s p90=    3.0s max=    3.0s ge6s=0/3 (0.0%)" in out19
              and f"{SONNET:18s} n=0 (no header wait of claude-sonnet-5-5 read: not a zero)" in out19, out19)
        rc20, out20, _ = run([haiku_dump] + hour + ["--table-model", HAIKU])
        check("T15 --table-model haiku: the row is haiku's figure, the bracket legend names haiku",
              rc20 == 0 and rows(out20) == {"2026-11-26T10:00Z": "n=    3 med=    2.0s p90=    3.0s max=    3.0s ge6s=0/3 (0.0%)"}
              and "--- buckets of 60 min for claude-haiku-5-5," in out20, out20)
        rc21, out21, _ = run([opus_dump] + hour + ["--table-model", HAIKU])
        check("T15 the text names the TABLE model, not a hard-coded one",
              rc21 == 0 and rows(out21) == {"2026-11-26T10:00Z": NAMED_OTHER.replace("claude-sonnet-5-5", "claude-haiku-5-5")
                                                                     .replace("1 header wait", "3 header waits")}, out21)

        # T10, T14 -- the other input forms
        dump_tsv = os.path.join(tmp, "dump.tsv")
        write(dump_tsv, "\n".join(tsv_form()) + "\n")
        rc8, out8, err8 = run([dump_tsv, "--since", SINCE, "--until", UNTIL, "--episodes", eps])
        check("T10 the reader's TSV form (ts<TAB>source<TAB>text) gives the same table and the same kept account",
              rc8 == 0 and err8 == "" and rows(out8) == table
              # the TSV holds no form of the undated line: 34 lines, 30 looks, none undated
              and out8.splitlines()[0] == account(34, 30, 16, 3, 10, 0, 1) + kept_account(16, 16),
              "\n".join([out8.splitlines()[0] if out8 else ""] + [f"{k} {v}" for k, v in sorted(rows(out8).items())]))

        dump_text = os.path.join(tmp, "no-t.log")
        write(dump_text, "\n".join(text_only_form()) + "\n")
        rc22, out22, err22 = run([dump_text, "--since", SINCE, "--until", UNTIL])
        check("T14 a dump taken without -t: every marker line is undated, the account says so, no line is read",
              rc22 == 0 and out22.splitlines()[0] == account(35, 31, 0, 0, 0, 30, 1)
              + kept_account(0, 0, first="-", last="-")
              and set(rows(out22).values()) == {mod.EMPTY} and len(rows(out22)) == 5
              and f"{SONNET:18s} n=0 (no line read: not a zero)" in out22, out22)
        check("T14 a dump taken without -t: stderr names why (one line, no traceback)",
              err22 == "no dated line in this dump: 31 [ttft] line(s) carry no stamp. "
                       "Dump it with `docker logs -t <container>`, or read the TSV of local-log-reader.py --emit.\n",
              err22)

        dump_utf16 = os.path.join(tmp, "utf16.log")
        write(dump_utf16, "\r\n".join(lines) + "\r\n", encoding="utf-16", newline="")
        with open(dump_utf16, "rb") as fh:
            head16 = fh.read(2)
        rc23, out23, err23 = run([dump_utf16, "--since", SINCE, "--until", UNTIL, "--episodes", eps])
        check("T14 a UTF-16 dump (BOM, CRLF: what PowerShell 5.1 `>` writes) gives the same header and table",
              head16 == b"\xff\xfe" and rc23 == 0 and err23 == "" and rows(out23) == table
              and out23.splitlines()[0] == out.splitlines()[0] and out23 == out,
              f"head={head16!r} rc={rc23} err={err23}")
        dump_bom = os.path.join(tmp, "utf8bom.log")
        write(dump_bom, "\r\n".join(lines) + "\r\n", encoding="utf-8-sig", newline="")
        rc24, out24, _ = run([dump_bom, "--since", SINCE, "--until", UNTIL, "--episodes", eps])
        check("T14 a UTF-8 dump with a BOM and CRLF gives the same output",
              rc24 == 0 and out24 == out, out24.splitlines()[0] if out24 else "")
        check("T14 open_dump reads the encoding on the first two bytes",
              mod.open_dump(dump_utf16).encoding == "utf-16" and mod.open_dump(dump_bom).encoding == "utf-8-sig"
              and mod.open_dump(dump).encoding == "utf-8-sig",
              f"{mod.open_dump(dump_utf16).encoding} {mod.open_dump(dump).encoding}")
        for fh in (mod.open_dump(dump_utf16), mod.open_dump(dump_bom), mod.open_dump(dump)):
            fh.close()

        shape_dump = os.path.join(tmp, "shape.log")
        write(shape_dump, "\n".join(lines + [f"2026-11-26T21:00:00.000Z {NO_UNIT}"]) + "\n")
        rc25, out25, err25 = run([shape_dump, "--since", "2026-11-26T21", "--until", "2026-11-26T22"])
        check("T14 a marker the shape rule does not read is `unparsed`: counted, in no row",
              rc25 == 0 and err25 == "" and rows(out25) == {"2026-11-26T21:00Z": mod.EMPTY}
              and out25.splitlines()[0] == account(36, 32, 0, 0, 29, 1, 2)
              + kept_account(0, 0, last="2026-11-26T21:00:00Z"),
              out25)

        broken_dump = os.path.join(tmp, "broken.log")
        with open(broken_dump, "wb") as fh:
            # a multi-byte character cut at a chunk boundary: one byte that is not UTF-8
            fh.write(b"2026-11-26T10:05:00.000Z " + ttft(SONNET, 2, 1000).encode() + b"\n"
                     b"2026-11-26T10:06:00.000Z [x] caf\xe9 troncqu\xff\n"
                     b"2026-11-26T10:10:00.000Z " + ttft(SONNET, 3, 3000).encode() + b"\n")
        rc_shape, out_shape, err_shape = run([broken_dump, "--since", "2026-11-26T10", "--until", "2026-11-26T11"])
        check("T14 a byte that is not UTF-8 (a character cut at a chunk boundary) loses no line and no exit code",
              rc_shape == 0 and err_shape == "" and "Traceback" not in err_shape
              and out_shape.splitlines()[0] == account(3, 2, 2, 0, 0, 0, 0)
              + kept_account(2, 2, first="2026-11-26T10:05:00Z", last="2026-11-26T10:10:00Z")
              and rows(out_shape) == {"2026-11-26T10:00Z": "n=    2 med=    3.0s p90=    3.0s max=    3.0s ge6s=0/2 (0.0%)"}
              and out_shape.isascii(),
              f"rc={rc_shape} err={err_shape} out={out_shape}")

        # T16 -- the edges
        rc26, out26, err26 = run([dump, "--since", "2026-11-26T13:00:30", "--until", "2026-11-26T13:00:45"])
        check("T16 a window cut inside one minute lists that bucket and names both cuts",
              rc26 == 0 and rows(out26) == {"2026-11-26T13:00Z": mod.EMPTY}
              and "--- partial buckets (the row holds the window's part of the bucket only): "
                  "first: bucket 2026-11-26T13:00Z, window from 2026-11-26T13:00:30Z; "
                  "last: bucket 2026-11-26T13:00Z, window until 2026-11-26T13:00:45Z" in out26, out26)
        rc27, out27, _ = run([dump, "--since", "2026-11-26T11:00:00", "--until", "2026-11-26T12:00:00"])
        check("T16 through main(): the line stamped AT --since is read in its hour",
              rc27 == 0 and rows(out27) == {"2026-11-26T11:00Z": "n=    5 med=    2.5s p90=    5.0s max=    5.0s ge6s=0/5 (0.0%)"},
              str(rows(out27)))
        empty = os.path.join(tmp, "empty.log")
        write(empty, "")
        rc28, out28, err28 = run([empty])
        check("T16 an empty dump exits 0 and says so: no line, no dated line",
              rc28 == 0 and err28 == "" and out28.splitlines()[:2] == [
                  account(0, 0, 0, 0, 0, 0, 0) + kept_account(0, 0, first="-", last="-"),
                  "window read: (no dated line) -> (no dated line) (a relayed 4xx/5xx writes no [ttft]: not counted)"]
              and f"{SONNET:18s} {mod.EMPTY}" in out28, "\n".join(out28.splitlines()[:2]))
        date_only = os.path.join(tmp, "date.log")
        write(date_only, "2026-11-26 [ttft] anthropic model=claude-sonnet-5-5 reqN=98 headers=888ms firstEvent=0ms total=888ms\n")
        rc29, out29, err29 = run([date_only])
        check("T16 a marker line that carries a date and no time is counted `unparsed`: no traceback",
              rc29 == 0 and "Traceback" not in err29 and "+ undated 0 + unparsed 1" in out29
              and "dump first=- last=-" in out29 and f"{SONNET:18s} {mod.EMPTY}" in out29, f"rc={rc29} err={err29}")

        # T8 exit codes
        missing = os.path.join(tmp, "absent.log")
        bad_eps = os.path.join(tmp, "bad.json")
        write(bad_eps, "{not json")
        rc9, _, err9 = run([missing])
        check("T8 an unreadable dump exits 1 and names it", rc9 == 1 and "dump unreadable" in err9, err9)
        rc10, _, err10 = run([dump, "--episodes", bad_eps])
        check("T8 an unreadable episode file exits 1 and names it",
              rc10 == 1 and "episodes file unreadable" in err10, err10)
        bad_instant = os.path.join(tmp, "bad-instant.json")
        write(bad_instant, json.dumps({"episodes": [{"start": EPISODE_START, "end": "yesterday"}]}))
        rc_inst, _, err_inst = run([dump, "--episodes", bad_instant])
        check("T8 an episode instant that is not a timestamp exits 1 and names it (no traceback)",
              rc_inst == 1 and "episode instant not a UTC timestamp: '2026-11-26T13:05:00.000Z' -> 'yesterday'" in err_inst
              and "Traceback" not in err_inst, f"rc={rc_inst} {err_inst}")
        for label, argv, needle in (
            ("a table model outside --models", [dump, "--table-model", "glm-5.2"], "--table-model"),
            ("a non-positive bucket", [dump, "--bucket", "0"], "--bucket"),
            ("a bound that is not a UTC bound", [dump, "--since", "yesterday"], "--since"),
            ("a bound with a trailing letter", [dump, "--until", "2026-11-26T10Z"], "--until: not a UTC bound"),
            ("a bound with trailing text", [dump, "--since", "2026-11-26T10:00:00junk"], "--since: not a UTC bound"),
            ("a window whose bounds are reversed", [dump, "--since", UNTIL, "--until", SINCE], "before --until"),
            ("a window whose bounds are equal", [dump, "--since", "2026-11-26T10:00:30", "--until", "2026-11-26T10:00:30"], "before --until"),
            ("a window too wide for the bucket", [dump, "--since", "2020-01-01", "--until", SINCE], "too wide"),
        ):
            rc_i, _, err_i = run(argv)
            check(f"T8/T16 {label} exits 2 and names it", rc_i == 2 and needle in err_i, f"rc={rc_i} {err_i}")

        # T18 -- equal bounds at the opening of a bucket. The walk of the buckets
        # starts at --since and ends at the bucket that holds the window's last
        # instant; with equal bounds that bucket is BEHIND the start, and only
        # the guard keeps the walk from looking for it for ever. Pinned through
        # ANOTHER process, bounded in time.
        for label, bound in (("an hour", "2026-11-26T10"), ("a day", "2026-11-26")):
            rc_eq, out_eq, err_eq, forced = run_bounded([dump, "--since", bound, "--until", bound], 60)
            check(f"T18 bounds equal ({label}): exit 2 inside 60 s, the reason named, nothing on stdout",
                  rc_eq == 2 and "--since must be before --until" in err_eq and out_eq == "",
                  f"rc={rc_eq} ended_by_force={forced} err={err_eq!r}")

    # T17 -- split_line(): the one place a line becomes a stamp and a text
    line = docker_form()[2]
    raw, text = "2026-11-26T10:05:00.000Z", ttft(SONNET, 2, 1000)
    check("T17 the docker -t form: the stamp's first 19 characters, the raw stamp, the indented text",
          mod.split_line(line) == ("2026-11-26T10:05:00", raw, text), str(mod.split_line(line)))
    check("T17 the reader's TSV form: the stamp, the raw stamp, the text after the source",
          mod.split_line(f"2026-11-26T10:05:00.000Z\tstderr\t{text}\r\n") == ("2026-11-26T10:05:00", raw, text),
          str(mod.split_line(f"2026-11-26T10:05:00.000Z\tstderr\t{text}\r\n")))
    check("T17 a stamp without its fraction (a docker form that prints none) is a stamp",
          mod.split_line("2026-11-26T10:05:00 " + text) == ("2026-11-26T10:05:00", "2026-11-26T10:05:00", text),
          str(mod.split_line("2026-11-26T10:05:00 " + text)))
    check("T17 a bare text line carries no stamp and loses its line end",
          mod.split_line(text + "\r\n") == (None, "", text), str(mod.split_line(text + "\r\n")))
    check("T17 a stamp alone on the line is a dated line with no text",
          mod.split_line(raw) == ("2026-11-26T10:05:00", raw, ""), str(mod.split_line(raw)))
    date_only_line = mod.split_line("2026-11-26 [ttft] x")
    swapped = mod.split_line("stdout\t" + raw + "\t" + text)
    check("T17 a date without a time, a tab line whose first column is not a stamp: no stamp",
          date_only_line[0] is None and swapped[0] is None, f"{date_only_line} {swapped}")

    # T19, T20 -- the reader's TSV form: the text after the second tab, the `$` of its stamp rule
    tabbed_text = ttft(SONNET, 51, 1000) + "\tin the text"
    tabbed = f"2026-11-26T10:05:00.000Z\tstderr\t{tabbed_text}"
    in_tsv = mod.read([tabbed], MODELS, "", "", [])
    check("T19 the reader's TSV: the text is everything after the second tab, a tab in it included",
          mod.split_line(tabbed) == ("2026-11-26T10:05:00", "2026-11-26T10:05:00.000Z", tabbed_text)
          and in_tsv.values[SONNET] == [1000] and in_tsv.counts["unparsed"] == 0,
          f"{mod.split_line(tabbed)} {in_tsv.values[SONNET]} {in_tsv.counts}")
    offset = "2026-11-26T10:00:00.100Z+01:00\tstderr\t" + ttft(SONNET, 52, 1000)
    not_a_stamp = mod.read([offset], MODELS, "", "", [])
    check("T20 the `$` of the reader's stamp rule: a stamp column with text after the stamp is no stamp (`unparsed`)",
          mod.split_line(offset)[0] is None and not_a_stamp.values[SONNET] == []
          and not_a_stamp.counts["looks"] == 1 and not_a_stamp.counts["unparsed"] == 1,
          f"{mod.split_line(offset)[0]} {not_a_stamp.values[SONNET]} {not_a_stamp.counts}")

    # T21 -- an instant is an instant: the fraction is read to the nanosecond, whatever its width
    padded = mod.read(["2026-11-26T13:05:00.000Z " + ttft(SONNET, 61, 1000),
                       "2026-11-26T13:10:00.000Z " + ttft(SONNET, 62, 2000),
                       "2026-11-26T13:30:00.000Z " + ttft(SONNET, 63, 4000)],
                      MODELS, "", "", [("2026-11-26T13:05:00.000000000Z", "2026-11-26T13:30:00.000000000Z")])
    check("T21 a stamp to the millisecond AT an episode bound to the nanosecond: inside from the start, outside from the end",
          padded.values[SONNET] == [4000] and padded.counts["dropped"] == 2,
          f"{padded.values[SONNET]} dropped={padded.counts['dropped']}")
    padded_b = mod.read(["2026-11-26T13:05:00.000000000Z " + ttft(SONNET, 64, 1000),
                         "2026-11-26T13:10:00.000Z " + ttft(SONNET, 65, 2000),
                         "2026-11-26T13:30:00.000000000Z " + ttft(SONNET, 66, 4000)],
                        MODELS, "", "", [("2026-11-26T13:05:00.000Z", "2026-11-26T13:30:00.000Z")])
    check("T21 the other way round: a stamp to the nanosecond AT an episode bound to the millisecond",
          padded_b.values[SONNET] == [4000] and padded_b.counts["dropped"] == 2,
          f"{padded_b.values[SONNET]} dropped={padded_b.counts['dropped']}")


def role_selection_checks():
    """T22/T23 — #1933: the selection reads a ROLE, and --models keeps the exact ids.

    A corpus of the same shape as the published seat's: an id change in the
    middle of the window (the client switched from a versioned id to the role
    name), a bracketed suffix, another role, an id that names no role. Every
    figure below is computed by hand from these lines."""
    for name, model, role in (
            ("the role's own name", "claude-sonnet", "claude-sonnet"),
            ("the role name with a bracketed suffix", "claude-sonnet[1m]", "claude-sonnet"),
            ("a version of the role", "claude-sonnet-5-5", "claude-sonnet"),
            ("a version with a bracketed suffix", "claude-sonnet-5-5[1m]", "claude-sonnet"),
            ("haiku", "claude-haiku-5-5", "claude-haiku"),
            ("fable", "claude-fable-5-2", "claude-fable"),
            ("an id that merely starts like a role", "claude-sonnetx", None),
            ("a concrete of another provider", "glm-5.2", None),
            ("a name without the claude prefix", "sonnet", None)):
        check(f"T22 role_of: {name}", mod.role_of(model) == role, f"{model} -> {mod.role_of(model)}")

    # 10Z: two lines of the VERSION (1, 3 s) and one of the ROLE (2 s): the same
    # bucket, upper median 2 s. 11Z: the bracketed role (4 s). 12Z: haiku under
    # its own version (0.7 s). 13Z: opus only, no selected role's header wait.
    lines = [
        "2026-11-26T10:05:00.000Z " + ttft(SONNET, 1, 1000),
        "2026-11-26T10:20:00.000Z " + ttft(SONNET, 2, 3000),
        "2026-11-26T10:40:00.000Z " + ttft("claude-sonnet", 3, 2000),
        "2026-11-26T11:10:00.000Z " + ttft("claude-sonnet[1m]", 4, 4000),
        "2026-11-26T12:00:00.000Z " + ttft(HAIKU, 5, 700),
        "2026-11-26T13:00:00.000Z " + ttft(OPUS, 6, 9000),
    ]
    reading = mod.read(lines, ["claude-sonnet", "claude-haiku"], "", "", [], by_role=True)
    check("T22 an id change in the middle of the bucket leaves one role's series, by hand (1, 3, 2 s -> 2 s)",
          len(reading.buckets["2026-11-26T10:00"]) == 3
          and mod.stat([w for _, w in reading.buckets["2026-11-26T10:00"]])
          == "n=    3 med=    2.0s p90=    3.0s max=    3.0s ge6s=0/3 (0.0%)"
          and reading.values["claude-sonnet"] == [1000, 3000, 2000, 4000]
          and reading.values["claude-haiku"] == [700],
          f"{reading.values} {dict(reading.buckets)}")
    check("T22 the ids of the role are counted with their lines, the other role with its own",
          reading.found == {"claude-sonnet": {SONNET: 2, "claude-sonnet": 1, "claude-sonnet[1m]": 1},
                            "claude-haiku": {HAIKU: 1}}
          and reading.seen == {SONNET: 2, "claude-sonnet": 1, "claude-sonnet[1m]": 1, HAIKU: 1, OPUS: 1}
          and mod.ids_text(reading.found["claude-sonnet"]) == f"{SONNET}=2, claude-sonnet=1, claude-sonnet[1m]=1"
          and mod.ids_text({}) == "none",
          f"{reading.found} {reading.seen}")
    check("T22 the default reading (by_role False) is the exact-id one, unchanged",
          mod.read(lines, [SONNET], "", "", []).values[SONNET] == [1000, 3000],
          str(mod.read(lines, [SONNET], "", "", []).values))

    with tempfile.TemporaryDirectory() as tmp:
        dump = os.path.join(tmp, "roles.log")
        write(dump, "\n".join(lines) + "\n")
        window = ["--since", "2026-11-26T10", "--until", "2026-11-26T14"]
        rc, out, err = run_raw([dump] + window)
        check("T22 the default invocation reads the roles and exits 0",
              rc == 0 and err == "", f"rc={rc} err={err}")
        # the median is the UPPER median (v[n // 2]): 1, 2, 3, 4 s reads 3 s
        check("T22 the summary names the ids counted and their lines",
              summary("claude-sonnet", "n=    4 med=    3.0s p90=    4.0s max=    4.0s ge6s=0/4 (0.0%) "
                      f"[ids counted: {SONNET}=2, claude-sonnet=1, claude-sonnet[1m]=1]") in out
              and summary("claude-haiku", "n=    1 med=    0.7s p90=    0.7s max=    0.7s ge6s=0/1 (0.0%) "
                          f"[ids counted: {HAIKU}=1]") in out, out)
        check("T22 a role that has header waits gets no `none is a header wait of` line",
              "the window read" not in out, out)
        check("T22 the table header names the ids it counted",
              f"--- buckets of 60 min for claude-sonnet "
              f"(ids counted: {SONNET}=2, claude-sonnet=1, claude-sonnet[1m]=1), " in out, out)
        check("T22 the bucket where the id changed holds all three lines (no empty bucket)",
              rows(out).get("2026-11-26T10:00Z") == "n=    3 med=    2.0s p90=    3.0s max=    3.0s ge6s=0/3 (0.0%)"
              and rows(out).get("2026-11-26T11:00Z") == "n=    1 med=    4.0s p90=    4.0s max=    4.0s ge6s=0/1 (0.0%)"
              and rows(out).get("2026-11-26T12:00Z")
              == "n=0 (no header wait of claude-sonnet read: not a zero) [its lines: 1 header wait of another model]",
              str(rows(out)))
        check("T22 the day line reads the two real hours, the other role's hour named, not skipped",
              "2026-11-26 buckets= 4 slow= 0 mid= 0 fast= 2 empty= 2" in out
              and rows(out).get("2026-11-26T13:00Z")
              == "n=0 (no header wait of claude-sonnet read: not a zero) [its lines: 1 header wait of another model]",
              str(rows(out)))

        # a window with lines and no header wait of a selected role: the ids read are named
        rc2, out2, err2 = run_raw([dump, "--since", "2026-11-26T13", "--until", "2026-11-26T14"])
        check("T22 a window that read only another role names the ids it read, for EACH selected role",
              rc2 == 0 and err2 == ""
              and out2.count(f"--- the window read 1 [ttft] line(s) and none is a header wait of") == 2
              and f"--- the window read 1 [ttft] line(s) and none is a header wait of claude-sonnet: "
                  f"ids read: {OPUS}=1" in out2
              and f"--- the window read 1 [ttft] line(s) and none is a header wait of claude-haiku: "
                  f"ids read: {OPUS}=1" in out2
              and summary("claude-sonnet", "n=0 (no header wait of claude-sonnet read: not a zero) [ids counted: none]") in out2,
              out2)
        empty = os.path.join(tmp, "empty.log")
        write(empty, "2026-11-26T13:00:00.000Z [Relay] nothing here\n")
        rc3, out3, _ = run_raw([empty, "--since", "2026-11-26T13", "--until", "2026-11-26T14"])
        check("T22 a window that read NO line keeps `no line read`, and names no ids-read line",
              rc3 == 0 and summary("claude-sonnet", f"{mod.EMPTY} [ids counted: none]") in out3
              and "the window read" not in out3, out3)
        eps = os.path.join(tmp, "eps.json")
        write(eps, json.dumps({"episodes": [{"start": "2026-11-26T13:00:00.000Z", "end": "2026-11-26T14:00:00.000Z"}]}))
        rc4, out4, _ = run_raw([dump, "--since", "2026-11-26T13", "--until", "2026-11-26T14", "--episodes", eps])
        check("T22 every line dropped inside an episode says so, instead of naming an empty id list",
              rc4 == 0 and "no id kept (1 dropped inside an AUTONOMOUS episode)" in out4
              and "ids read: none" not in out4, out4)

        # T23 -- --models keeps the exact-id reading and its own default table model
        rc5, out5, err5 = run_raw([dump] + window + ["--models", f"{SONNET},{HAIKU}"])
        check("T23 --models reads the exact ids: the role name and its bracketed form are `other model`",
              rc5 == 0 and err5 == ""
              and f"{SONNET:18s} n=    2 med=    3.0s p90=    3.0s max=    3.0s ge6s=0/2 (0.0%)" in out5
              and f"{HAIKU:18s} n=    1 med=    0.7s" in out5
              and "+ other model=3" in out5 and "[ids counted:" not in out5, out5)
        check("T23 --models keeps its own default table model (claude-sonnet-5-5) and the versioned empty text",
              "--- buckets of 60 min for claude-sonnet-5-5, " in out5
              and rows(out5).get("2026-11-26T10:00Z")
              == "n=    2 med=    3.0s p90=    3.0s max=    3.0s ge6s=0/2 (0.0%) [not header waits: 1 header wait of another model]"
              and rows(out5).get("2026-11-26T11:00Z")
              == "n=0 (no header wait of claude-sonnet-5-5 read: not a zero) "
                 "[its lines: 1 header wait of another model]",
              str(rows(out5)))
        rc6, out6, _ = run_raw([dump] + window + ["--roles", "claude-haiku", "--table-model", "claude-haiku"])
        check("T23 in role mode --table-model names a ROLE",
              rc6 == 0 and f"--- buckets of 60 min for claude-haiku (ids counted: {HAIKU}=1), " in out6
              and rows(out6).get("2026-11-26T12:00Z") == "n=    1 med=    0.7s p90=    0.7s max=    0.7s ge6s=0/1 (0.0%)",
              out6)
        rc7, out7, _ = run_raw([dump] + window + ["--roles", "sonnet,haiku", "--table-model", "sonnet"])
        check("T23 a role can be given without the claude- prefix, --table-model included",
              rc7 == 0 and "--- buckets of 60 min for claude-sonnet " in out7
              and sum(n_of(v) for v in rows(out7).values()) == 4, out7)
        check("T23 ... and its rows are the default invocation's, texts of the empty buckets included",
              rows(out7) == rows(out), f"{rows(out7)} != {rows(out)}")
        for label, argv, needle in (
                ("--models and --roles together", ["--models", SONNET, "--roles", "claude-haiku"], "give one of them"),
                ("a role name that is none", ["--roles", "glm-5.2"], "role names among"),
                ("a versioned id as a --roles entry", ["--roles", SONNET], "role names among"),
                ("a table role outside --roles", ["--roles", "claude-haiku", "--table-model", "claude-sonnet"], "--table-model"),
                ("a table id outside --models", ["--models", SONNET, "--table-model", HAIKU], "--table-model"),
                ("--models with no id", ["--models", ""], "no id given"),
                ("--roles with no role", ["--roles", ""], "role names among")):
            rc_i, _, err_i = run_raw([dump] + window + argv)
            check(f"T23 {label}: exit 2, the reason named", rc_i == 2 and needle in err_i, f"rc={rc_i} {err_i}")


if __name__ == "__main__":
    main()
    role_selection_checks()
    print(f"== {CHECKS[0]} check(s): {CHECKS[0] - len(FAILURES)} ok, {len(FAILURES)} failed")
    for failure in FAILURES:
        print(f"   FAILED {failure}")
    sys.exit(1 if FAILURES else 0)
