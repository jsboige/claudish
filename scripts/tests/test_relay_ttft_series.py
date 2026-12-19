#!/usr/bin/env python3
"""Pins for scripts/relay-ttft-series.py — the header wait of forwarded requests, per hour.

No docker, no network: the corpus is synthetic (upstream `hub.example`,
fabricated timestamps on 2026-11-26) and every expected value is computed BY
HAND from the lines of `corpus()` below.

THE TRAPS EACH PIN HOLDS (the wrong-but-plausible row it produces):
  T1 the per-hour median by hand: a slow hour and a fast hour, every field.
  T2 an hour with no line of the table model is named, never skipped and never
     a zero. Between two bounds every bucket is listed; without them a bucket
     that carries no timed `[ttft]` line is not listed (the output says why), one
     that carries another model's line is still named empty.
  T3 the window: --since is inclusive, --until exclusive, read on the line's own
     timestamp.
  T4 an even count takes the UPPER median (the definition of the published
     series): 1, 2, 9, 40 s reads 9 s, `mid`.
  T5 an AUTONOMOUS episode is another server: the local concrete is never the
     requested id; every line stamped inside an episode (the local concrete's
     included, a ` sync` line included) is dropped only with --episodes, and
     counted.
  T6 the WORD is not the line: a captured body that QUOTES a `[ttft]` line
     counts nothing; an undated line counts nothing and is counted.
  T7 every model of --models is summarised; only --table-model is tabled.
  T8 exit codes through main(): 0 produced, 1 unreadable dump or episode file,
     2 bad argument (model, bucket, bound, window, width).
  T9 the output is ASCII whatever the corpus carries.
  T10 the `docker logs -t` form (stamp, spaces) and a TSV form (stamp, tab)
     give the same table.
  T11 a --bucket that does not cut the hour (45, 120) loses no line: the rows
     and the lines are cut by ONE rule, from each day's midnight, and the
     table's n adds up to the summary's.
  T12 a `[ttft] ... sync` line is NOT a header wait: labelled `relay` it is a
     buffered forward whose `headers=` holds the generation; labelled by a
     parser it is a local serving. Both are counted apart (the header line
     accounts every kept line) and named on their row.
  T13 a line without a latency (`headers=-1ms`) is counted, never read as a
     wait; a line that is flagged AND without a latency is one line, one class.
"""
from __future__ import annotations

import contextlib
import importlib.util
import io
import json
import os
import pathlib
import re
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
    """main() with its two streams captured: (rc, stdout, stderr)."""
    out, err = io.StringIO(), io.StringIO()
    with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
        rc = mod.main(argv)
    return rc, out.getvalue(), err.getvalue()


# --- the corpus: (timestamp or None, text) -------------------------------------

SONNET = "claude-sonnet-5-5"
HAIKU = "claude-haiku-5-5"


def ttft(model, req, headers_ms):
    return f"[ttft] anthropic model={model} reqN={req} headers={headers_ms}ms firstEvent=0ms total={headers_ms}ms"


def sync_ttft(label, model, req, headers_ms, first_event_ms):
    """A `[ttft]` line flagged ` sync` (#1566), the shape ttftMarkerLine writes:
    the label, the flag LAST on the line, total=-1 when the latency is unknown."""
    total = headers_ms + first_event_ms if headers_ms >= 0 else -1
    return (f"[ttft] {label} model={model} reqN={req} headers={headers_ms}ms "
            f"firstEvent={first_event_ms}ms total={total}ms sync")


EPISODE_START = "2026-11-26T13:05:00.000Z"
EPISODE_END = "2026-11-26T13:30:00.000Z"
QUOTED = '   [system] [{"type":"text","text":"' + ttft(SONNET, 99, 999) + '"}]'
UNROUTED = "[ttft] anthropic model=claude-sonnet-5-5 reqN=98 headers=888ms firstEvent=0ms total=888ms"
RELAYED_5XX = ("[Relay] hub HTTP 529 (upstream error relayed by a live hub, marked) "
               "\u2014 passed through to client, no local replay (#1213)")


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
        # hour 12Z: another model, and a relayed 5xx (no [ttft] line at all) -> EMPTY for the table
        ("2026-11-26T12:00:10.000Z", ttft(HAIKU, 12, 700)),
        ("2026-11-26T12:00:20.000Z", RELAYED_5XX),
        # hour 13Z: an episode 13:05 -> 13:30; the local concrete, a LOCAL sync serving, a line
        # stamped inside, one after
        ("2026-11-26T13:05:00.000Z", "[Relay] upstream http://hub.example:3000 DOWN after 3 failure(s) (heartbeat) \u2192 AUTONOMOUS"),
        ("2026-11-26T13:05:00.500Z", "[ttft] openai model=glm-5.2 reqN=13 headers=2400ms firstEvent=0ms total=2400ms"),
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
    return [f"{stamp}   {text}" if stamp else text for stamp, text in corpus()]


def tsv_form():
    return [f"{stamp}\t{text}" if stamp else text for stamp, text in corpus()]


EPISODES = [(EPISODE_START, EPISODE_END)]
SINCE, UNTIL = "2026-11-26T10:00:00", "2026-11-26T15:00:00"
LATE_SINCE, LATE_UNTIL = "2026-11-26T18:00:00", "2026-11-26T21:00:00"
MODELS = [SONNET, HAIKU]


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


def accounted(counts):
    """kept = header waits + sync + without latency + other model."""
    return counts["kept"] == (counts["waits"] + counts["sync_relay"] + counts["sync_local"]
                              + counts["no_latency"] + counts["other_model"])


def main():
    lines = docker_form()

    # T1, T2, T3, T5, T6, T7 -- the reading itself
    values, buckets, aside, counts, first, last = mod.read(lines, MODELS, SINCE, UNTIL, EPISODES)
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
          no_ep[0][SONNET] == values[SONNET][:10] + [9000] + values[SONNET][10:]
          and no_ep[3]["dropped"] == 0 and no_ep[3]["sync_local"] == 1 and no_ep[3]["other_model"] == 1,
          f"n={len(no_ep[0][SONNET])} counts={no_ep[3]}")
    check("T5 the local concrete `glm-5.2` is never a requested id: not in the values",
          "glm-5.2" not in values and values[HAIKU] == [700], str(values[HAIKU]))
    check("T6 the quoted [ttft] line and the undated one count nothing, the undated one is counted",
          999 not in values[SONNET] and 888 not in values[SONNET] and counts["undated"] == 1
          and counts["kept"] == 16, f"undated={counts['undated']} kept={counts['kept']}")
    check("T6 every line of the corpus was read", counts["lines"] == len(lines), str(counts))
    check("T12 every kept line of the window is in one class (header waits 16 = 15 sonnet + 1 haiku)",
          accounted(counts) and counts["waits"] == 16 and aside == {}, f"{counts} {dict(aside)}")

    # T12, T13 -- the sync lines and the line without a latency, through read()
    late = mod.read(lines, MODELS, LATE_SINCE, LATE_UNTIL, [])
    l_values, l_buckets, l_aside, l_counts = late[0], late[1], late[2], late[3]
    check("T12 through read(): the three real forwards are the waits (1, 2, 3 s), neither sync line is",
          l_values[SONNET] == [1000, 2000, 3000] and l_values[HAIKU] == []
          and l_buckets == {"2026-11-26T18:00": [(SONNET, 1000)],
                            "2026-11-26T19:00": [(SONNET, 2000), (SONNET, 3000)]},
          f"{l_values} {dict(l_buckets)}")
    check("T12 through read(): the relay-labelled sync line and the parser-labelled ones are counted apart",
          l_counts["sync_relay"] == 1 and l_counts["sync_local"] == 2, str(l_counts))
    check("T13 through read(): the line without a latency is counted, never read; a flagged one is sync only",
          l_counts["no_latency"] == 1 and accounted(l_counts) and l_counts["kept"] == 7,
          str(l_counts))
    check("T12/T13 through read(): each bucket names what it holds besides header waits",
          dict(l_aside) == {"2026-11-26T18:00": {"sync": 2, "no_latency": 0},
                            "2026-11-26T20:00": {"sync": 1, "no_latency": 1}}, str(dict(l_aside)))
    check("T12 the hour is fast where its three lines read together would say slow",
          mod.regime([1000, 240000, 90000]) == "slow"
          and mod.regime([w for _, w in l_buckets["2026-11-26T18:00"]]) == "fast")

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

    # T2, T7, T9, T11, T12, T13 -- through main(), the docker form
    with tempfile.TemporaryDirectory() as tmp:
        dump = os.path.join(tmp, "dump.log")
        with open(dump, "w", encoding="utf-8", newline="\n") as fh:
            fh.write("\n".join(lines) + "\n")
        eps = os.path.join(tmp, "episodes.json")
        with open(eps, "w", encoding="utf-8", newline="\n") as fh:
            json.dump({"episodes": [{"start": EPISODE_START, "end": EPISODE_END}]}, fh)
        base = [dump, "--since", SINCE, "--until", UNTIL, "--episodes", eps]
        rc, out, err = run(base)
        table = rows(out)
        check("T8 a produced reading exits 0 with an empty stderr", rc == 0 and err == "", f"rc={rc} err={err}")
        check("T2 the empty hour is LISTED between the two bounds",
              table.get("2026-11-26T12:00Z") == mod.EMPTY, str(sorted(table)))
        check("T2 five rows, one per hour of the window, in order",
              [k[:16] for k in table] == ["2026-11-26T10:00", "2026-11-26T11:00", "2026-11-26T12:00",
                                          "2026-11-26T13:00", "2026-11-26T14:00"], str(list(table)))
        check("T2 the day line counts the regimes and the empty hour",
              "2026-11-26 buckets= 5 slow= 2 mid= 1 fast= 1 empty= 1" in out,
              "\n".join(l for l in out.splitlines() if l.startswith("2026-11-26 buckets")))
        check("T2 the output says every bucket is listed",
              "every bucket between --since and --until is listed, the empty ones included" in out, out)
        check("T7 the haiku model is summarised, not tabled",
              f"{HAIKU:18s} n=    1 med=    0.7s" in out and "model=claude-haiku" not in out
              and "p90=    0.7s" in out, out)
        check("T6 the header line carries the dropped and undated counts and the blind spot",
              "kept [ttft]=16 = header waits 16 + sync 0 (relay buffered=0, local=0) "
              "+ without latency=0 + other model=0 | dropped inside an AUTONOMOUS episode=3 undated=1" in out
              and "a relayed 4xx/5xx writes no [ttft]: not counted" in out, out)
        check("T9 the output is ASCII whatever the corpus carries", out.isascii(), out)

        rc2, out2, _ = run([dump])
        table2 = rows(out2)
        check("T2 without the two bounds a bucket with no line at all is NOT listed, and the output says why",
              rc2 == 0 and "2026-11-26T16:00Z" not in table2
              and "2026-11-26T09:00Z" in table2 and "2026-11-26T15:00Z" in table2
              and "2026-11-26T17:00Z" in table2 and "2026-11-26T18:00Z" in table2
              and "2026-11-26T20:00Z" not in table2
              and "NOT listed: give both --since and --until to name them" in out2, out2)
        check("T2 without the two bounds a bucket that carries another model's line is still named empty",
              table2.get("2026-11-26T12:00Z") == mod.EMPTY, str(table2.get("2026-11-26T12:00Z")))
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
              == "n=0 (no header wait read: not a zero) [its lines: 1 sync, 1 without latency]",
              str(late_rows))
        check("T12 the header line accounts every kept line in one class",
              "kept [ttft]=7 = header waits 3 + sync 3 (relay buffered=1, local=2) "
              "+ without latency=1 + other model=0 | dropped inside an AUTONOMOUS episode=0 undated=1" in out5
              and "in brackets: the bucket's lines that are not header waits" in out5, out5)

        # T11 through main(): widths that do not cut the hour
        rc6, out6, _ = run([dump, "--since", "2026-11-26T10", "--until", "2026-11-26T13", "--bucket", "45"])
        wide = rows(out6)
        check("T11 --bucket 45: five rows cut from midnight, each a key of its own lines",
              rc6 == 0 and list(wide) == ["2026-11-26T09:45Z", "2026-11-26T10:30Z", "2026-11-26T11:15Z",
                                          "2026-11-26T12:00Z", "2026-11-26T12:45Z"], str(list(wide)))
        check("T11 --bucket 45: the rows by hand (2, 5 and 3 lines; the two last ones empty)",
              [wide.get(k) for k in wide] == [
                  "n=    2 med=    3.0s p90=    3.0s max=    3.0s ge6s=0/2 (0.0%)",
                  "n=    5 med=   45.0s p90=  300.0s max=  300.0s ge6s=3/5 (60.0%)",
                  "n=    3 med=    2.5s p90=    3.0s max=    3.0s ge6s=0/3 (0.0%)",
                  mod.EMPTY, mod.EMPTY], str(wide))
        check("T11 --bucket 45: the table keeps every line of the window (10 in the rows, 10 in the summary)",
              sum(n_of(v) for v in wide.values()) == 10
              and f"{SONNET:18s} n=   10 med=    3.0s" in out6
              and "2026-11-26 buckets= 5 slow= 1 mid= 0 fast= 2 empty= 2" in out6, out6)
        rc7, out7, _ = run(base + ["--bucket", "120"])
        two_hours = rows(out7)
        check("T11 --bucket 120: three rows of two hours, the odd hours are not lost (10 + 1 + 4 = 15)",
              rc7 == 0 and list(two_hours) == ["2026-11-26T10:00Z", "2026-11-26T12:00Z", "2026-11-26T14:00Z"]
              and two_hours["2026-11-26T10:00Z"] == "n=   10 med=    3.0s p90=  300.0s max=  300.0s ge6s=3/10 (30.0%)"
              and two_hours["2026-11-26T12:00Z"] == "n=    1 med=   40.0s p90=   40.0s max=   40.0s ge6s=1/1 (100.0%)"
              and sum(n_of(v) for v in two_hours.values()) == 15, str(two_hours))

        # T10 the TSV form
        dump_tsv = os.path.join(tmp, "dump.tsv")
        with open(dump_tsv, "w", encoding="utf-8", newline="\n") as fh:
            fh.write("\n".join(tsv_form()) + "\n")
        rc8, out8, _ = run([dump_tsv, "--since", SINCE, "--until", UNTIL, "--episodes", eps])
        check("T10 the TSV form gives the same table", rc8 == 0 and rows(out8) == table,
              "\n".join(f"{k} {v}" for k, v in sorted(rows(out8).items())))

        # T8 exit codes
        missing = os.path.join(tmp, "absent.log")
        bad_eps = os.path.join(tmp, "bad.json")
        with open(bad_eps, "w", encoding="utf-8", newline="\n") as fh:
            fh.write("{not json")
        rc9, _, err9 = run([missing])
        check("T8 an unreadable dump exits 1 and names it", rc9 == 1 and "dump unreadable" in err9, err9)
        rc10, _, err10 = run([dump, "--episodes", bad_eps])
        check("T8 an unreadable episode file exits 1 and names it",
              rc10 == 1 and "episodes file unreadable" in err10, err10)
        for label, argv, needle in (
            ("a table model outside --models", [dump, "--table-model", "glm-5.2"], "--table-model"),
            ("a non-positive bucket", [dump, "--bucket", "0"], "--bucket"),
            ("a bound that is not a UTC bound", [dump, "--since", "yesterday"], "--since"),
            ("a window whose bounds are reversed", [dump, "--since", UNTIL, "--until", SINCE], "before --until"),
            ("a window too wide for the bucket", [dump, "--since", "2020-01-01", "--until", SINCE], "too wide"),
        ):
            rc_i, _, err_i = run(argv)
            check(f"T8 {label} exits 2 and names it", rc_i == 2 and needle in err_i, f"rc={rc_i} {err_i}")


if __name__ == "__main__":
    main()
    print(f"== {CHECKS[0]} check(s): {CHECKS[0] - len(FAILURES)} ok, {len(FAILURES)} failed")
    for failure in FAILURES:
        print(f"   FAILED {failure}")
    sys.exit(1 if FAILURES else 0)
