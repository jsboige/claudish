#!/usr/bin/env python3
"""Pins for scripts/relay-ttft-series.py — the header wait of forwarded requests, per hour.

No docker, no network: the corpus is synthetic (upstream `hub.example`,
fabricated timestamps on 2026-11-26) and every expected value is computed BY
HAND from the lines of `corpus()` below.

THE TRAPS EACH PIN HOLDS (the wrong-but-plausible row it produces):
  T1 the per-hour median by hand: a slow hour and a fast hour, every field.
  T2 an hour with no line of the table model is named, never skipped and never
     a zero. Between two bounds every bucket is listed; without them a bucket
     that carries no `[ttft]` line at all is not listed (the output says why), one
     that carries another model's line is still named empty.
  T3 the window: --since is inclusive, --until exclusive, read on the line's own
     timestamp.
  T4 an even count takes the UPPER median (the definition of the published
     series): 1, 2, 9, 40 s reads 9 s, `mid`.
  T5 an AUTONOMOUS episode is another server: the local concrete is never the
     requested id; every line stamped inside an episode (the local concrete's
     included) is dropped only with --episodes, and counted.
  T6 the WORD is not the line: a captured body that QUOTES a `[ttft]` line
     counts nothing; an undated line counts nothing and is counted.
  T7 every model of --models is summarised; only --table-model is tabled.
  T8 exit codes through main(): 0 produced, 1 unreadable dump or episode file,
     2 bad argument (model, bucket, bound, window, width).
  T9 the output is ASCII whatever the corpus carries.
  T10 the `docker logs -t` form (stamp, spaces) and a TSV form (stamp, tab)
     give the same table.
"""
from __future__ import annotations

import contextlib
import importlib.util
import io
import json
import os
import pathlib
import sys
import tempfile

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
        # hour 13Z: an episode 13:05 -> 13:30; the local concrete, a line stamped inside, one after
        ("2026-11-26T13:05:00.000Z", "[Relay] upstream http://hub.example:3000 DOWN after 3 failure(s) (heartbeat) \u2192 AUTONOMOUS"),
        ("2026-11-26T13:05:00.500Z", "[ttft] openai model=glm-5.2 reqN=13 headers=2400ms firstEvent=0ms total=2400ms"),
        ("2026-11-26T13:10:00.000Z", ttft(SONNET, 14, 9000)),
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
    ]


def docker_form():
    return [f"{stamp}   {text}" if stamp else text for stamp, text in corpus()]


def tsv_form():
    return [f"{stamp}\t{text}" if stamp else text for stamp, text in corpus()]


EPISODES = [(EPISODE_START, EPISODE_END)]
SINCE, UNTIL = "2026-11-26T10:00:00", "2026-11-26T15:00:00"
MODELS = [SONNET, HAIKU]


def rows(text):
    """The bucket rows of a run's stdout: {label: stat text}."""
    found = {}
    for line in text.splitlines():
        if line.startswith("2026-") and line[17:18] == " ":
            label, _, stat_text = line.partition(" ")
            found[label] = stat_text.strip()
    return found


def main():
    lines = docker_form()

    # T1, T2, T3, T5, T6, T7 -- the reading itself
    values, buckets, counts, first, last = mod.read(lines, MODELS, SINCE, UNTIL, EPISODES)
    check("T1 first/last stamp of the dump are read on the first and last DATED line",
          (first, last) == ("2026-11-26T09:59:59", "2026-11-26T17:00:00"), f"{first} {last}")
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
          counts["dropped"] == 2 and values[SONNET] == [1000, 3000, 45000, 62000, 300000,
                                                        5000, 1000, 3000, 2500, 2000, 40000,
                                                        40000, 1000, 9000, 2000],
          f"dropped={counts['dropped']} n_sonnet={len(values[SONNET])}")
    no_ep = mod.read(lines, MODELS, SINCE, UNTIL, [])
    check("T5 without --episodes the same line is kept (the two readings differ by exactly it)",
          no_ep[0][SONNET] == values[SONNET][:10] + [9000] + values[SONNET][10:]
          and no_ep[2]["dropped"] == 0, f"n={len(no_ep[0][SONNET])}")
    check("T5 the local concrete `glm-5.2` is never a requested id: not in the values",
          "glm-5.2" not in values and values[HAIKU] == [700], str(values[HAIKU]))
    check("T6 the quoted [ttft] line and the undated one count nothing, the undated one is counted",
          999 not in values[SONNET] and 888 not in values[SONNET] and counts["undated"] == 1
          and counts["kept"] == 16, f"undated={counts['undated']} kept={counts['kept']}")
    check("T6 every line of the corpus was read", counts["lines"] == len(lines), str(counts))

    # T2, T7, T9 -- through main(), the docker form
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
              "kept [ttft]=16 dropped inside an AUTONOMOUS episode=2 undated=1" in out
              and "a relayed 4xx/5xx writes no [ttft]: not counted" in out, out)
        check("T9 the output is ASCII whatever the corpus carries", out.isascii(), out)

        rc2, out2, _ = run([dump])
        table2 = rows(out2)
        check("T2 without the two bounds a bucket with no line at all is NOT listed, and the output says why",
              rc2 == 0 and "2026-11-26T16:00Z" not in table2
              and "2026-11-26T09:00Z" in table2 and "2026-11-26T15:00Z" in table2
              and "2026-11-26T17:00Z" in table2
              and "NOT listed: give both --since and --until to name them" in out2, out2)
        check("T2 without the two bounds a bucket that carries another model's line is still named empty",
              table2.get("2026-11-26T12:00Z") == mod.EMPTY, str(table2.get("2026-11-26T12:00Z")))
        rc3, out3, _ = run([dump, "--since", "2026-11-26T10", "--until", "2026-11-26T11"])
        check("T3 a date-and-hour bound means :00:00 (one row, the 10Z one)",
              rc3 == 0 and list(rows(out3)) == ["2026-11-26T10:00Z"], out3)
        rc4, out4, _ = run(base + ["--no-table"])
        check("T7 --no-table prints the summary lines and no row",
              rc4 == 0 and rows(out4) == {} and "kept [ttft]=16" in out4, out4)

        # T10 the TSV form
        dump_tsv = os.path.join(tmp, "dump.tsv")
        with open(dump_tsv, "w", encoding="utf-8", newline="\n") as fh:
            fh.write("\n".join(tsv_form()) + "\n")
        rc5, out5, _ = run([dump_tsv, "--since", SINCE, "--until", UNTIL, "--episodes", eps])
        check("T10 the TSV form gives the same table", rc5 == 0 and rows(out5) == table,
              "\n".join(f"{k} {v}" for k, v in sorted(rows(out5).items())))

        # T8 exit codes
        missing = os.path.join(tmp, "absent.log")
        bad_eps = os.path.join(tmp, "bad.json")
        with open(bad_eps, "w", encoding="utf-8", newline="\n") as fh:
            fh.write("{not json")
        rc6, _, err6 = run([missing])
        check("T8 an unreadable dump exits 1 and names it", rc6 == 1 and "dump unreadable" in err6, err6)
        rc7, _, err7 = run([dump, "--episodes", bad_eps])
        check("T8 an unreadable episode file exits 1 and names it",
              rc7 == 1 and "episodes file unreadable" in err7, err7)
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
