#!/usr/bin/env python3
"""Pins for scripts/relay-episodes.py — the AUTONOMOUS episode table.

No docker, no network: every corpus is synthetic (upstream `hub.example`,
fabricated timestamps on 2026-11-26), and each expected value is computed BY
HAND from the lines printed in `corpus()` below.

THE TRAPS EACH PIN HOLDS (the wrong-but-plausible row it produces):
  T1 the table itself: two lives, two episodes, every field read by hand.
  T2 the WORD is not the event: a fallthrough line and a captured request
     body that QUOTES a flip line open nothing.
  T3 a transition LINE is not an episode: a second DOWN line while already
     AUTONOMOUS is counted, never opened.
  T4 a `RECOVERED->NOMINAL` written while NOMINAL is a blip, not a closure.
  T5 a process death while AUTONOMOUS closes at the LAST RECORD of the life
     and is labelled `life-end` (a lower bound).
  T6 a heartbeat blip that RECOVERED dates no later flip.
  T7 the hub gauges are read on the FAILED line and on the closing line. The
     image verdict reads on LIVES, the coverage on EPISODES: one image with
     one gauged episode beside one bare forward episode is NOT an image change.
  T8 the `docker logs -t` form and the reader's TSV form give the same table.
  T9 a blind interval is REPORTED (measured 28/11: the first version
     validated it and dropped it, in silence, rc 0).
  T10 exit codes through main(): 0 produced, 1 unreadable, 2 bad argument.
  T11 lines without a timestamp never bound an episode, and are counted.
  T12 --since/--until keep episodes by START; the machine reads it all.
  T13 the summary is ASCII whatever the corpus carries.
  T14 an empty table prints itself instead of dividing by zero.
  T15 the failure class names WHAT CAME BACK (no HTTP answer, or one that is
     not healthy), read on the exact shapes relay.ts writes -- never a cause.
  T16 --table prints the series: one line per episode, with its class.
  T17 a selection keeps the episodes by START and takes its share INSIDE
     itself (measured 28/11: a 24 h series printed 0.38 % -- the share of a
     20 day corpus).
  T18 the verdict names only what was measured (review 7244257683 on #1255):
     a new image that flipped before any body was read is not an old image;
     `eventLoopMax60sMs=none` is not classifiable; a life with no FAILED and
     no healthy-again line proves nothing about its image, so it never makes
     an image change; one proof of each still does; a captured body that
     QUOTES a gauged line proves nothing.
  T19 a per-request fallthrough storm is COUNTED, never inferred from the
     episode count: the retry line is anchored, a quoted body counts nothing,
     a replay inside an episode is not a fallthrough; the bar is INCLUSIVE
     (exactly 10 is a storm) and its window is EXACTLY 600 s (a span of 600 s
     counts whole, 601 s does not; 12 replays over 14 min are not a storm).
  T20 (#1606) what an episode actually SERVED: `served LOCALLY` counts only
     the forwards aborted at the flip, so the `[Request]` lines are counted
     apart, per episode (attributed by index span, one episode each), outside
     ones kept, quoted bodies ignored, the old line unchanged; a selection
     bounds them and NAMES the lines of an episode it does not keep.
"""
from __future__ import annotations

import contextlib
import csv
import importlib.util
import io
import json
import os
import pathlib
import shutil
import sys
import tempfile

REPO_ROOT = pathlib.Path(__file__).resolve().parents[2]
SCRIPT = REPO_ROOT / "scripts" / "relay-episodes.py"

spec = importlib.util.spec_from_file_location("relay_episodes", SCRIPT)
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


# --- the corpus: (timestamp, text); text alone = undated ----------------------

STARTUP = "[Relay] sidecar mode: upstream=http://hub.example:3000 compress=true"
UP = "https://hub.example"


def corpus() -> list[tuple[str, str]]:
    return [
        ("2026-11-26T00:00:00.000Z", STARTUP),
        # a fallthrough BEFORE any flip: carries the word, opens nothing (T2)
        ("2026-11-26T00:00:05.000Z",
         "  [Relay] forward failed (connect: Error: x) → this request served LOCALLY [1/2 before AUTONOMOUS]"),
        ("2026-11-26T00:00:10.000Z",
         "[Relay] heartbeat FAILED after 9001ms — timeout after 9000ms (http://hub.example:3000)"
         " — hub-last instanceId=inst-a eventLoopMax60sMs=528.8 activeStreams=3 age=0.2s"),
        ("2026-11-26T00:00:20.000Z", f"[Relay] upstream {UP} DOWN after 2 failure(s) (heartbeat) → AUTONOMOUS"),
        # inside episode 1 (T2: carries the word too)
        ("2026-11-26T00:00:25.000Z",
         "  [Relay] forward failed (aborted-on-autonomous) → this request served LOCALLY [2/2 before AUTONOMOUS]"),
        # a second transition line while already AUTONOMOUS (T3)
        ("2026-11-26T00:00:26.000Z",
         f"[Relay] upstream {UP} DOWN after 2 failure(s) (forward-connect: Error: Was there a typo (in the url)?) → AUTONOMOUS"),
        ("2026-11-26T00:01:20.000Z",
         f"[Relay] upstream {UP} healthy again → NOMINAL (relay resumed) — queue RECOVERED→NOMINAL 16.1s"
         " = wait 14.6s (cooldown floor 60s) + probe 1.5s [m 1500ms ok]"
         " — hub-last instanceId=inst-a eventLoopMax60sMs=12 activeStreams=1 age=0.1s"),
        # a heartbeat blip that recovers while NOMINAL (T4, T6)
        ("2026-11-26T00:02:00.000Z", "[Relay] heartbeat FAILED after 84ms — ConnectionRefused (Error) (http://hub.example:3000)"),
        ("2026-11-26T00:02:05.000Z",
         "[Relay] heartbeat RECOVERED after 1 failure(s) over 10.0s — first: ConnectionRefused (Error)"),
        ("2026-11-26T00:02:30.000Z", f"[Relay] upstream {UP} healthy again → NOMINAL (relay resumed) — probe 2.5s [m 2500ms ok]"),
        # episode 2: opened by the forward path, no pending heartbeat failure
        ("2026-11-26T00:03:00.000Z", f"[Relay] upstream {UP} DOWN after 2 failure(s) (forward-http-502) → AUTONOMOUS"),
        # a captured request body that QUOTES a flip line (T2)
        ("2026-11-26T00:03:40.000Z",
         '  [msg:7] {"role":"user","content":"log says [Relay] upstream https://hub.example'
         ' DOWN after 2 failure(s) (heartbeat) → AUTONOMOUS"}'),
        # life 0 dies here, AUTONOMOUS (T5)
        ("2026-11-26T00:05:00.000Z", STARTUP),
        ("2026-11-26T00:05:30.000Z", "  [ttft] anthropic model=m reqN=0 headers=100ms firstEvent=1ms total=101ms"),
    ]


def as_docker(rows: list[tuple[str, str]]) -> str:
    return "".join(f"{ts}  {text}\n" if ts else f"{text}\n" for ts, text in rows)


def as_tsv(rows: list[tuple[str, str]]) -> str:
    return "".join(f"{ts}\tstdout\t{text}\n" for ts, text in rows)


def build_text(text: str) -> dict:
    return mod.build([mod.split_line(line) for line in text.splitlines() if line.strip()])


# --- T1 the table -------------------------------------------------------------
res = build_text(as_docker(corpus()))
eps = res["episodes"]
check("T1: two process lives", res["lives"] == 2, str(res["lives"]))
check("T1: two episodes", len(eps) == 2, json.dumps(eps, default=str)[:400])
if len(eps) == 2:
    e1, e2 = eps
    check("T1: episode 1 start / end / close",
          (e1["start"], e1["end"], e1["close"]) == ("2026-11-26T00:00:20.000Z", "2026-11-26T00:01:20.000Z", "healthy"), str(e1))
    check("T1: episode 1 duration is 60.0 s", e1["dur_s"] == 60.0, str(e1["dur_s"]))
    check("T1: episode 1 trigger / reason", e1["trigger"] == "heartbeat" and e1["reason"] == "heartbeat", str(e1))
    check("T1: episode 1 first heartbeat failure (ms, shape)",
          e1["first_hb_ms"] == 9001 and e1["first_hb_shape"] == "timeout after 9000ms", str(e1))
    check("T1: episode 2 start / end / close",
          (e2["start"], e2["end"], e2["close"]) == ("2026-11-26T00:03:00.000Z", "2026-11-26T00:03:40.000Z", "life-end"), str(e2))
    check("T1: episode 2 duration is the LOWER BOUND 40.0 s", e2["dur_s"] == 40.0, str(e2["dur_s"]))
    check("T1: episode 2 trigger is the http code of the forward", e2["trigger"] == "forward-http-502", e2["trigger"])
    check("T1: episode 1 is life 0, episode 2 is life 0 too", e1["life"] == 0 and e2["life"] == 0, f"{e1['life']}/{e2['life']}")
    check("T1: no episode is closed by the life-1 banner's own timestamp",
          all(e["end"] != "2026-11-26T00:05:00.000Z" for e in eps), "closed on the banner")

# --- T2/T3/T4/T5/T6 the counters ---------------------------------------------
check("T2: the word on fallthrough and quoted lines opened nothing (still 2)", len(eps) == 2, str(len(eps)))
check("T3: the second DOWN line while AUTONOMOUS is counted as a duplicate", res["dup_down_lines"] == 1, str(res["dup_down_lines"]))
check("T4: the NOMINAL line written while NOMINAL is a blip", res["blips"] == 1, str(res["blips"]))
check("T5: one life-end closure", sum(1 for e in eps if e["close"] == "life-end") == 1, "")
check("T6: the recovered blip dates no later flip (episode 2 has no heartbeat failure)",
      eps[1]["first_hb_ms"] is None and eps[1]["first_hb_shape"] is None, str(eps[1]))
check("T2: served LOCALLY counted inside / outside", (res["local_inside"], res["local_outside"]) == (1, 1),
      f"{res['local_inside']}/{res['local_outside']}")

# --- T7 the hub gauges --------------------------------------------------------
check("T7: gauges read on the FAILED line", eps[0]["fail_loop_ms"] == "528.8" and eps[0]["fail_hub_instance"] == "inst-a", str(eps[0]))
check("T7: gauges read on the closing line", eps[0]["close_loop_ms"] == "12" and eps[0]["close_hub_instance"] == "inst-a", str(eps[0]))
text = mod.summarise(res, [])
BY_LIFE = "hub segment (hub-last) by life: "
BY_EPISODE = "hub gauge by episode: "
WRITES_ONE = BY_LIFE + "writes=1 does-not-write=0 unobserved=0 -- every observed life (1) was written by an image that writes it"
OLD_ONE = BY_LIFE + "writes=0 does-not-write=1 unobserved=0 -- every observed life (1) was written by an image older than #1061 (14/11)"


def hub_line(out: str, key: str) -> str:
    """one of the two hub lines, WHOLE: a pin on a fragment lets a wrong count ride."""
    return next((line for line in out.splitlines() if line.startswith(key)), "<no line starts with %r>" % key)


# ONE image wrote this corpus: both episodes are in life 0. Episode 2 was
# opened by the forward path and closed by a death, so it carries no segment
# on ANY image -- which is not an image change (case (c) of review 7244257683).
check("T7: one gauged episode beside one bare forward episode is ONE image, not an image change",
      hub_line(text, BY_LIFE) == WRITES_ONE, hub_line(text, BY_LIFE))
check("T7: the coverage is split three ways, and only a numeric gauge is classifiable",
      hub_line(text, BY_EPISODE) == BY_EPISODE + "1 of 2 numeric -- classifiable | 0 segment-no-value | 1 no-segment",
      hub_line(text, BY_EPISODE))
plain = [row for row in corpus() if "hub-last" not in row[1]]
plain_res = build_text(as_docker(plain))
plain_text = mod.summarise(plain_res, [])
check("T7: an image that writes the lines WITHOUT the segment is named, and the seat cannot class its flips",
      hub_line(plain_text, BY_LIFE) == OLD_ONE and hub_line(plain_text, BY_EPISODE)
      == BY_EPISODE + "0 of 2 numeric -- classifiable | 0 segment-no-value | 2 no-segment -- this seat cannot class its own flips",
      hub_line(plain_text, BY_LIFE) + " // " + hub_line(plain_text, BY_EPISODE))

# --- T8 both input forms ------------------------------------------------------
tsv_res = build_text(as_tsv(corpus()))
check("T8: the TSV form gives the same episodes as `docker logs -t`", tsv_res["episodes"] == res["episodes"],
      "tables differ")
mixed = build_text(as_docker(corpus()[:6]) + as_tsv(corpus()[6:]))
check("T8: both forms in one file are detected line by line", mixed["episodes"] == res["episodes"], "tables differ")
check("T8: a text field that merely contains a tab is not mistaken for TSV",
      mod.split_line("2026-11-26T00:00:00.000Z  [msg:1] a\tb")[0] == "2026-11-26T00:00:00.000Z",
      str(mod.split_line("2026-11-26T00:00:00.000Z  [msg:1] a\tb")))

# --- T9 the blind interval is reported --------------------------------------
blind = mod.summarise(res, [("2026-11-26T00:00:30.000Z", "2026-11-26T00:00:50.000Z")])
check("T9: a blind interval prints its bounds, its length and the episodes touching it",
      "blind 2026-11-26T00:00:30.000Z .. 2026-11-26T00:00:50.000Z (20 s): episodes touching it=1" in blind,
      blind[blind.find("blind"):][:200])
check("T9: an interval no episode touches prints 0, not nothing",
      "episodes touching it=0" in mod.summarise(res, [("2026-11-26T00:30:00Z", "2026-11-26T00:31:00Z")]), "")

# --- T10/T11/T12 through main() ----------------------------------------------
tmp = tempfile.mkdtemp(prefix="relay-episodes-")
log_path = os.path.join(tmp, "seat.log")
pathlib.Path(log_path).write_text(as_docker(corpus()), encoding="utf-8")


def run(argv: list[str]) -> tuple[int, str, str]:
    out, err = io.StringIO(), io.StringIO()
    with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
        code = mod.main(argv)
    return code, out.getvalue(), err.getvalue()


code, out, err = run(["--log", log_path])
check("T10: a readable log exits 0 and prints the table", code == 0 and "episodes: 2" in out, f"rc={code} {out[:200]} {err[:200]}")
code, out, _ = run(["--log", log_path, "--blind", "2026-11-26T00:00:30.000Z/2026-11-26T00:00:50.000Z"])
check("T9: a blind interval given on the COMMAND LINE reaches the summary", code == 0 and "episodes touching it=1" in out,
      f"rc={code} {out[-300:]}")
code, _, err = run(["--log", log_path, "--blind", "2026-11-26T00:00:30Z"])
check("T10: a --blind without START/END exits 2", code == 2 and "bad argument: --blind" in err, f"rc={code} {err[:200]}")
code, _, err = run(["--log", log_path, "--since", "yesterday"])
check("T10: a non-ISO --since exits 2", code == 2 and "bad argument: --since" in err, f"rc={code} {err[:200]}")
code, _, err = run(["--tsv", log_path, "--log", log_path])
check("T10: --tsv and --log together exit 2", code == 2 and "exclusive" in err, f"rc={code} {err[:200]}")
code, _, err = run(["--log", os.path.join(tmp, "no-such-file.log")])
check("T10: an unreadable file exits 1, one ASCII line, no traceback", code == 1 and "unreadable:" in err and "Traceback" not in err,
      f"rc={code} {err[:200]}")
code, out, _ = run(["--log", log_path, "--since", "2026-11-26T00:03:00", "--until", "2026-11-26T00:04:00"])
check("T12: --since/--until keep the episodes by START (1 of 2)", code == 0 and "episodes: 1" in out and "life-end=1" in out,
      f"rc={code} {out[:300]}")
check("T12: an episode kept by --since is still closed by its life's last record",
      "duration s: min 40  median 40" in out, out[out.find("duration"):][:120])

undated_path = os.path.join(tmp, "undated.log")
pathlib.Path(undated_path).write_text(
    "  [ttft] anthropic model=m\n[Relay] upstream https://hub.example DOWN after 2 failure(s) (heartbeat) → AUTONOMOUS\n",
    encoding="utf-8")
code, _, err = run(["--log", undated_path])
check("T11: a corpus with no timestamp exits 1 and says why", code == 1 and "no timestamped line" in err, f"rc={code} {err[:200]}")
partly = as_docker(corpus()) + "  [Relay] upstream https://hub.example DOWN after 2 failure(s) (heartbeat) → AUTONOMOUS\n"
partly_path = os.path.join(tmp, "partly.log")
pathlib.Path(partly_path).write_text(partly, encoding="utf-8")
partly_res = mod.build([mod.split_line(l) for l in partly.splitlines() if l.strip()])
check("T11: an undated flip line is counted and bounds nothing",
      partly_res["undated_lines"] == 1 and partly_res["undated_flips"] == 1 and partly_res["episodes"] == res["episodes"],
      f"{partly_res['undated_lines']}/{partly_res['undated_flips']}")

# --- T13/T14 the output itself ------------------------------------------------
check("T13: the summary is ASCII although the corpus carries the arrow",
      all(ord(ch) < 128 for ch in text), repr([ch for ch in text if ord(ch) >= 128][:5]))
code, out, _ = run(["--log", log_path, "--json"])
payload = json.loads(out)
check("T10: --json exits 0, parses, and carries the counters and the class",
      code == 0 and payload["lives"] == 2 and len(payload["episodes"]) == 2 and payload["dup_down_lines"] == 1
      and payload["episodes"][0]["class"] == "refused-or-delay"
      and all(ord(ch) < 128 for ch in out), f"rc={code} {out[:200]}")
empty = mod.build([mod.split_line(f"2026-11-26T00:00:00.000Z  {STARTUP}")])
empty_text = mod.summarise(empty, [])
check("T14: an empty table prints itself and divides nothing",
      "episodes: 0" in empty_text and "no episode to date" in empty_text and " 0.00% of the window" in empty_text,
      empty_text[:400])
check("T14: the fraction buckets of an empty table print 0, never a ZeroDivisionError",
      "60-300 s :    0 (0%)" in empty_text, empty_text[empty_text.find("duration"):][:300])

# --- T15 the failure class: what came back, never who is at fault -------------
check("T15: a timeout is `refused-or-delay` (no HTTP answer)", eps[0]["class"] == "refused-or-delay", eps[0]["class"])
check("T15: a forward-http flip is `invalid-response` (an HTTP answer came back)", eps[1]["class"] == "invalid-response",
      eps[1]["class"])
cases = [
    ("heartbeat", "timeout after 9000ms", "refused-or-delay"),
    ("heartbeat", "ConnectionRefused (Error)", "refused-or-delay"),
    ("heartbeat", "FailedToOpenSocket (Error)", "refused-or-delay"),
    ("heartbeat", "ECONNRESET (Error)", "refused-or-delay"),
    ("heartbeat", "ERR_TLS_CERT_ALTNAME_INVALID (Error)", "refused-or-delay"),
    ("heartbeat", "HTTP 502", "invalid-response"),
    ("heartbeat", "HTTP 503", "invalid-response"),
    ("heartbeat", "body read aborted", "invalid-response"),
    ("heartbeat", "self-loop (the upstream IS this process)", "self-loop"),
    ("heartbeat", None, "no failure line before the flip"),
    ("forward-connect: Error: Unable to connect. Is the computer able to access the url?", "timeout after 9000ms",
     "refused-or-delay"),
    ("forward-http-500", None, "invalid-response"),
    ("forward-http-502", "timeout after 9000ms", "invalid-response"),
]
bad = [(t, s, want) for t, s, want in cases if mod.failure_class(t, s) != want]
check("T15: the class follows the shape the relay writes (%d cases)" % len(cases), not bad, str(bad))
check("T15: a forward-opened episode is classed on the DOWN line, never on a stale heartbeat shape",
      mod.failure_class("forward-http-502", "timeout after 9000ms") == "invalid-response", "")
check("T15: the summary prints the class counts",
      "failure class: refused-or-delay=1 | invalid-response=1" in text, text[text.find("failure class"):][:120])

# --- T16 the series -----------------------------------------------------------------
code, out, _ = run(["--log", log_path, "--table"])
table_rows = [line for line in out.splitlines() if line.startswith("  2026-11-26T")]
check("T16: --table prints one line per episode, with its class, before the summary",
      code == 0 and len(table_rows) == 2 and "refused-or-delay" in table_rows[0] and "invalid-response" in table_rows[1]
      and "60.0" in table_rows[0] and "life-end" in table_rows[1] and "episode table:" in out and "episodes: 2" in out,
      f"rc={code} {out[:500]}")
csv_path = os.path.join(tmp, "episodes.csv")
code, _, err = run(["--log", log_path, "--csv", csv_path])
with open(csv_path, encoding="ascii") as f:
    csv_rows = list(csv.DictReader(f))
check("T16: --csv carries the class column and the three-way hub coverage, and the file is ASCII",
      code == 0 and len(csv_rows) == 2 and list(csv_rows[0])[5] == "class" and csv_rows[0]["class"] == "refused-or-delay"
      and list(csv_rows[0])[12] == "hub_cover" and csv_rows[0]["hub_cover"] == "numeric"
      and csv_rows[1]["hub_cover"] == "no-segment",
      f"rc={code} {err[:200]}")


def day_rows(out: str) -> list[list[str]]:
    """the per-day section, one token list per day (the selection line quotes
    `share_of_day` too: anchor on the per-day header, never on that word)."""
    body = out[out.find("per-day UTC, by episode START"):].splitlines()[1:]
    return [line.split() for line in body if line.strip()]


# --- T17 the selection is a window with its own share -------------------------------
code, out, _ = run(["--log", log_path])
check("T17: with no selection the share is the one of the whole window, and no selection line",
      code == 0 and "autonomous time: 0.03 h = 30.30% of the window" in out and "selection:" not in out
      and day_rows(out) == [["2026-11-26", "2", "100", "0.12%"]]
      and "served LOCALLY lines: inside episodes=1 outside=1" in out, f"rc={code} {out[:300]}")
code, out, _ = run(["--log", log_path, "--since", "2026-11-26T00:00:00", "--until", "2026-11-26T00:00:50"])
check("T17: under a selection the share is taken on the part of each episode INSIDE it (30 s of a 60 s episode over 50 s)",
      code == 0 and "autonomous time: 0.01 h = 60.00% of the window" in out
      and "selection: episodes by START in 2026-11-26T00:00:00Z .. 2026-11-26T00:00:50Z (0.0 h)" in out
      and day_rows(out) == [["2026-11-26", "1", "30", "60.00%"]], f"rc={code} {out[:600]}")
check("T17: under a selection the durations printed stay WHOLE", "duration s: min 60  median 60  p90 60  p95 60  max 60" in out, "")
check("T17: under a selection the served LOCALLY counts are those of the WHOLE corpus, and say so",
      "served LOCALLY lines (whole corpus): inside episodes=1 outside=1" in out, out[out.find("served LOCALLY"):][:120])
code, out, _ = run(["--log", log_path, "--since", "2026-11-01T00:00:00"])
check("T17: a --since before the corpus clamps the selection to it (same share as unselected)",
      code == 0 and "selection: episodes by START in 2026-11-26T00:00:00.000Z .. 2026-11-26T00:05:30.000Z (0.1 h)" in out
      and "autonomous time: 0.03 h = 30.30% of the window" in out
      and day_rows(out) == [["2026-11-26", "2", "100", "30.30%"]], f"rc={code} {out[:400]}")
# episode 1 runs 00:00:20 -> 00:01:20: it OVERLAPS this selection but starts before it.
# Kept by START = 0 episodes; a filter by end (or by overlap) would keep it.
code, out, _ = run(["--log", log_path, "--since", "2026-11-26T00:00:30", "--until", "2026-11-26T00:00:40"])
check("T17: an episode that started before --since and ends after it is NOT kept",
      code == 0 and "episodes: 0" in out and "no episode to date" in out, f"rc={code} {out[:300]}")

# --- T18 the verdict names only what was measured ----------------------------------
# Every line below is in the exact format relay.ts writes: the DOWN line
# (l.488) carries no hub segment; the FAILED line (l.1211) and the healthy-again
# line (l.1581) carry whichever form hubHealthSegment returns (l.1193/1197).
FAILED = "[Relay] heartbeat FAILED after 9001ms — timeout after 9000ms (http://hub.example:3000)"
DOWN_HB = f"[Relay] upstream {UP} DOWN after 2 failure(s) (heartbeat) → AUTONOMOUS"
DOWN_FWD = (f"[Relay] upstream {UP} DOWN after 2 failure(s)"
            " (forward-connect: Error: Unable to connect. Is the computer able to access the url?) → AUTONOMOUS")
AGAIN = f"[Relay] upstream {UP} healthy again → NOMINAL (relay resumed) — probe 1.0s [m 1000ms ok]"
TTFT = "  [ttft] anthropic model=m reqN=0 headers=100ms firstEvent=1ms total=101ms"
GAUGED = " — hub-last instanceId=abcd eventLoopMax60sMs=528.8 activeStreams=3 age=0.2s"
NO_BODY = " — hub-last=none (no /health body read yet)"
NONE_VAL = " — hub-last instanceId=abcd eventLoopMax60sMs=none activeStreams=none age=5.0s"


def at(second: int, text: str) -> tuple[str, str]:
    return "2026-11-27T00:%02d:%02d.000Z" % divmod(second, 60), text


def verdict(rows: list[tuple[str, str]]) -> str:
    return mod.summarise(build_text(as_docker(rows)), [])


C_UNOBSERVED = BY_LIFE + ("writes=1 does-not-write=0 unobserved=1 -- every observed life (1) was written by an image"
                          " that writes it; the 1 unobserved prove nothing, on any image")
CHANGE = BY_LIFE + "writes=1 does-not-write=1 unobserved=0 -- the corpus spans an image change"
NOTHING = BY_LIFE + ("writes=0 does-not-write=0 unobserved=1 -- nothing observed -- no heartbeat FAILED and no"
                     " healthy-again line in the lives of these episodes, on any image")
ONE_NO_VALUE = BY_EPISODE + ("0 of 1 numeric -- classifiable | 1 segment-no-value | 0 no-segment"
                             " -- this seat cannot class its own flips")
TWO_SPLIT = BY_EPISODE + "1 of 2 numeric -- classifiable | 0 segment-no-value | 1 no-segment"


def detail(out: str) -> str:
    """the two hub lines of a summary (what a failed check prints)."""
    return " // ".join(hub_line(out, key) for key in (BY_LIFE, BY_EPISODE))


# (a') the process dies AUTONOMOUS: no healthy-again line, one FAILED line, no body read yet.
a_prime = verdict([at(0, STARTUP), at(10, FAILED + NO_BODY), at(20, DOWN_HB), at(60, TTFT)])
check("T18 (a'): a post-#1061 image that flipped before any /health body was read is NOT named an old image",
      hub_line(a_prime, BY_LIFE) == WRITES_ONE, detail(a_prime))
check("T18 (a'): that episode is `segment-no-value` -- neither classifiable nor `no-segment`",
      hub_line(a_prime, BY_EPISODE) == ONE_NO_VALUE, detail(a_prime))
# (b) the hub does not publish the gauge.
b = verdict([at(0, STARTUP), at(10, FAILED + NONE_VAL), at(20, DOWN_HB), at(80, AGAIN + NONE_VAL)])
check("T18 (b): `eventLoopMax60sMs=none` is a segment without a value, never a classifiable episode",
      hub_line(b, BY_LIFE) == WRITES_ONE and hub_line(b, BY_EPISODE) == ONE_NO_VALUE, detail(b))
# (c) ONE image: a gauged heartbeat life, then a life whose only flip is a forward one, closed by a death.
c = verdict([at(0, STARTUP), at(10, FAILED + GAUGED), at(20, DOWN_HB), at(80, AGAIN + GAUGED),
             at(120, STARTUP), at(150, DOWN_FWD), at(200, TTFT)])
check("T18 (c): ONE image, a gauged life beside a life with no line to carry the segment: no image change",
      hub_line(c, BY_LIFE) == C_UNOBSERVED, detail(c))
check("T18 (c): the gauged episode counts `numeric`, the bare one `no-segment`",
      hub_line(c, BY_EPISODE) == TWO_SPLIT, detail(c))
# (d) the control: the verdict is narrowed, not silenced.
d = verdict([at(0, STARTUP), at(10, FAILED), at(20, DOWN_HB), at(80, AGAIN),
             at(120, STARTUP), at(130, FAILED + GAUGED), at(140, DOWN_HB), at(200, AGAIN + GAUGED)])
check("T18 (d): one proof of each IS an image change", hub_line(d, BY_LIFE) == CHANGE
      and hub_line(d, BY_EPISODE) == TWO_SPLIT, detail(d))
# (e) nothing to observe is not an observation.
e = verdict([at(0, STARTUP), at(10, DOWN_FWD), at(60, TTFT)])
check("T18 (e): a life with no FAILED and no healthy-again line proves nothing about its image",
      hub_line(e, BY_LIFE) == NOTHING, detail(e))
# (g) each of the two lines is a proof on its own.
g = verdict([at(0, STARTUP), at(10, FAILED), at(20, DOWN_HB), at(60, TTFT)])  # death while AUTONOMOUS
check("T18 (g): a FAILED line without the segment is a proof on its own (no healthy-again line came)",
      hub_line(g, BY_LIFE) == OLD_ONE, detail(g))
g2 = verdict([at(0, STARTUP), at(10, DOWN_FWD), at(60, AGAIN)])  # a forward flip closed healthy: no FAILED line ever
check("T18 (g): a healthy-again line without the segment is a proof on its own (no FAILED line in the life)",
      hub_line(g2, BY_LIFE) == OLD_ONE, detail(g2))
# a captured request body that QUOTES a gauged relay line.
f = verdict([at(0, STARTUP), at(10, DOWN_FWD), at(60, TTFT),
             at(70, '  [msg:7] {"role":"user","content":"[Relay] heartbeat FAILED after 1ms — x (http://h)'
                   + GAUGED.replace(" — ", "") + '"}')])
check("T18: a captured request body that QUOTES a gauged line proves nothing about the image",
      hub_line(f, BY_LIFE) == NOTHING, detail(f))
# (h) the segment read on the CLOSING line alone, in the form HUB_RE does not match.
h = verdict([at(0, STARTUP), at(10, DOWN_FWD), at(60, AGAIN + NO_BODY)])
check("T18 (h): a segment without a value read on the closing line alone is `segment-no-value`",
      hub_line(h, BY_LIFE) == WRITES_ONE and hub_line(h, BY_EPISODE) == ONE_NO_VALUE, detail(h))

# --- T19 (#1590) a per-request fallthrough storm is counted, not inferred -----
RETRY = "[Relay] forward connect failed (TimeoutError: The operation timed out.) — retrying 1/1"
LOCAL_LINE = ("  [Relay] forward failed (connect: TimeoutError)"
              " → this request served LOCALLY [0/2 before AUTONOMOUS]")


def storm(n: int, step: int = 8) -> list[tuple[str, str]]:
    rows = [at(0, STARTUP)]
    for k in range(n):
        rows.append(at(600 + k * step, RETRY))
        rows.append(at(601 + k * step, LOCAL_LINE))
    return rows


storm_rows = storm(12)
storm_text = verdict(storm_rows)
check("T19: a storm of per-request replays leaves the episode count at 0",
      "episodes: 0" in storm_text, storm_text[:200])
check("T19: the retry lines are counted, named, and anchored to the relay",
      "forward connect failed lines (whole corpus): 12" in storm_text, storm_text)
check("T19: the local replays outside episodes are counted beside the episodes",
      "per-request fallthrough outside episodes (whole corpus): local=12 forward-connect-failed=12" in storm_text,
      storm_text)
check("T19: the 10-minute bucket carries both counts",
      any(line.strip().startswith("bucket 2026-11-27T00:10")
          and line.rstrip().endswith("local=12 | forward-connect-failed=12")
          for line in storm_text.splitlines()), storm_text)
check("T19: no summary line is shaped like an episode-table row (`  <date>T` without `bucket`)",
      all(line.startswith("  bucket ") for line in storm_text.splitlines()
          if line.startswith("  20") and line[12:13] == "T"), storm_text)
check("T19: the densest 10 minutes name their window (storm spanning two minutes)",
      "densest 10 min: local=12 from 2026-11-27T00:10:01.000Z to 2026-11-27T00:11:29.000Z"
      in storm_text, storm_text)
check("T19: above the bar the summary names FALLBACK-STORM",
      "FALLBACK-STORM: 12 local replays outside any episode within 10 min" in storm_text, storm_text)
quiet_text = verdict([at(0, STARTUP), at(60, TTFT)])
check("T19: a quiet window says none, and never the storm word",
      "per-request fallthrough outside episodes (whole corpus): none" in quiet_text
      and "FALLBACK-STORM" not in quiet_text, quiet_text)
quoted = verdict([at(0, STARTUP),
                  at(10, '  [msg:7] {"role":"user","content":"[Relay] forward connect failed (x)"}'),
                  at(60, TTFT)])
check("T19: a captured request body that QUOTES the retry line is not counted",
      "forward connect failed lines (whole corpus): 0" in quoted, quoted)
check("T19: a replay INSIDE an episode is not counted as a fallthrough",
      "local=1 forward-connect-failed=0" in text, text)
check("T19: --json carries the retry count and not the timestamp lists",
      payload.get("fwd_failed") == 0 and "fwd_ts" not in payload and "local_out_ts" not in payload,
      str(sorted(payload))[:300])
storm_path = os.path.join(tmp, "storm.log")
pathlib.Path(storm_path).write_text(as_docker(storm_rows), encoding="utf-8")
code, sel_out, _ = run(["--log", storm_path, "--since", "2026-11-27T00:10:20",
                        "--until", "2026-11-27T00:11:00"])
check("T19: --since/--until bound the storm view (5 locals of 12, 5 retries)",
      code == 0 and "per-request fallthrough outside episodes (selection" in sel_out
      and "local=5 forward-connect-failed=5" in sel_out, f"rc={code} {sel_out[-700:]}")
check("T19: under the bar the storm word is absent, and the counts still print",
      "FALLBACK-STORM" not in sel_out and "forward connect failed lines (selection" in sel_out,
      sel_out[-400:])

# --- the bar and its window, pinned at their edges (review 7532028307: both
# survived as mutants -- the only storm fixture spanned 88 s, so any width
# passed, and nothing held the tool to its printed `>=10`).
# Sparse: 12 replays 70 s apart (first to last 770 s = 12 min 50 s). At most 9
# fall inside any 600 s (9 x 70 = 560 < 600; the 10th is 630 s away).
sparse_text = verdict(storm(12, step=70))
check("T19: 12 replays 70 s apart are NOT a storm -- at most 9 inside any 600 s",
      "densest 10 min: local=9 from 2026-11-27T00:10:01.000Z to 2026-11-27T00:19:21.000Z"
      in sparse_text and "FALLBACK-STORM" not in sparse_text, sparse_text)
# At the bar: exactly 10 replays inside 600 s (first to last 540 s).
at_bar_text = verdict(storm(10, step=60))
check("T19: exactly 10 replays inside 600 s ARE a storm -- the bar is inclusive",
      "FALLBACK-STORM: 10 local replays outside any episode within 10 min" in at_bar_text, at_bar_text)


def replays_at(offsets: list[int]) -> list[tuple[str, str]]:
    """local replays at 00:10:00 + each offset (seconds); no retry line."""
    return [at(0, STARTUP)] + [at(600 + off, LOCAL_LINE) for off in offsets]


# The window is INCLUSIVE: 11 replays 60 s apart span exactly 600 s (00:10:00
# to 00:20:00) and all 11 are inside.
edge_text = verdict(replays_at([60 * k for k in range(11)]))
check("T19: a first-to-last span of exactly 600 s counts whole",
      "densest 10 min: local=11 from 2026-11-27T00:10:00.000Z to 2026-11-27T00:20:00.000Z"
      in edge_text and "FALLBACK-STORM: 11 local replays" in edge_text, edge_text)
# One second wider: 10 replays spanning 601 s (00:10:00 to 00:20:01). The
# first leaves the window of the last one -- 9 remain, under the bar.
beyond_text = verdict(replays_at([0, 66, 132, 198, 264, 330, 396, 462, 528, 601]))
check("T19: a first-to-last span of 601 s is NOT within 10 min -- 9 remain",
      "densest 10 min: local=9 from 2026-11-27T00:10:00.000Z to 2026-11-27T00:18:48.000Z"
      in beyond_text and "FALLBACK-STORM" not in beyond_text, beyond_text)

# --- T20 (#1606) what an episode actually served ----------------------------------
# `served LOCALLY` is written only for a forward aborted at the flip. A request
# the seat serves through its own pipeline writes a `[Request]` line (the relay
# branch returns before logRequest). Expected values, by hand, from the rows:
#   episode 1 (DOWN at :20, AGAIN at :60): requests at :25 :30 :50  = 3
#   episode 2 (DOWN at 02:00, AGAIN at 02:15): requests at 02:05 02:10 = 2
#   outside every episode: :70 :80 03:20 = 3
REQ = "[claudish] [Request] model=m handler=X src=direct stream=true msgs=2 max_tokens=8000 ua=probe"
QUOTED_REQ = ('  [msg:7] {"role":"user","content":"[claudish] [Request] model=m handler=X'
              ' src=direct stream=true msgs=2 max_tokens=8000"}')
served_rows = [
    at(0, STARTUP), at(10, FAILED), at(20, DOWN_HB),
    at(25, REQ), at(30, REQ),
    at(40, QUOTED_REQ),  # a captured request body that QUOTES a [Request] line
    at(45, LOCAL_LINE),  # the forward aborted at the flip: the OLD counter alone
    at(50, REQ),
    at(60, AGAIN),
    at(70, REQ), at(80, REQ),
    at(120, DOWN_FWD), at(125, REQ), at(130, REQ), at(135, AGAIN),
    at(200, REQ),
]
served = build_text(as_docker(served_rows))
served_text = mod.summarise(served, [])
REQ_WRITTEN = sum(1 for _, line in served_rows if line == REQ)  # 8 lines, not counting the quoted one
check("T20: each episode carries the [Request] lines inside it, and only those",
      [e["local_requests"] for e in served["episodes"]] == [3, 2]
      and (served["local_requests_inside"], served["local_requests_outside"]) == (5, 3),
      str([(e["local_requests"]) for e in served["episodes"]])
      + " %s/%s" % (served["local_requests_inside"], served["local_requests_outside"]))
check("T20: every [Request] line written is in exactly one count -- inside + outside = %d" % REQ_WRITTEN,
      served["local_requests_inside"] + served["local_requests_outside"] == REQ_WRITTEN == 8,
      "%s" % (served["local_requests_inside"] + served["local_requests_outside"],))
check("T20: the summary prints both counts and the per-episode series",
      "requests served by the local pipeline ([Request] lines, whole corpus): inside episodes=5 outside=3"
      " -- per episode: 3/2" in served_text, served_text[served_text.find("requests served"):][:300])
check("T20: a captured request body that QUOTES a [Request] line counts nothing (3 in episode 1, not 4)",
      served["episodes"][0]["local_requests"] == 3
      and served["local_requests_inside"] + served["local_requests_outside"] == REQ_WRITTEN,
      str([(e["local_requests"]) for e in served["episodes"]]))
check("T20: the fallthrough line keeps its OWN count beside the requests (1 beside 5)",
      served["local_inside"] == 1 and "served LOCALLY lines: inside episodes=1 outside=0" in served_text,
      served_text[served_text.find("served LOCALLY"):][:120])
served_path = os.path.join(tmp, "served.log")
pathlib.Path(served_path).write_text(as_docker(served_rows), encoding="utf-8")
code, out, _ = run(["--log", served_path, "--json"])
served_payload = json.loads(out) if code == 0 else {}
check("T20: --json carries the per-episode count and the two totals, not the instants",
      code == 0 and [e.get("local_requests") for e in served_payload.get("episodes", [])] == [3, 2]
      and served_payload.get("local_requests_inside") == 5 and served_payload.get("local_requests_outside") == 3
      and served_payload.get("local_requests_unkept") == 0
      and "local_req_ts" not in served_payload["episodes"][0] and "req_out_ts" not in served_payload,
      f"rc={code} {out[:300]}")
hub_text = verdict([at(0, STARTUP), at(10, REQ), at(20, REQ)])
check("T20: with no episode the lines are all outside, and the line says it says nothing about episodes",
      "requests served by the local pipeline ([Request] lines, whole corpus): inside episodes=0 outside=2"
      " -- per episode: (none)" in hub_text
      and "no episode kept (whole corpus) to attribute them to -- on a HUB corpus every request is one" in hub_text,
      hub_text[hub_text.find("requests served"):][:400])
check("T20: the caveat is printed only when there is no episode",
      "says nothing about episodes" not in served_text, served_text[served_text.find("requests served"):][:300])
# a selection bounds the counts like the #1590 lines, and says so.
code, out, _ = run(["--log", served_path, "--since", "2026-11-27T00:00:20", "--until", "2026-11-27T00:01:30"])
check("T20: under a selection the counts are bounded by it (episode 1 and its 3 requests, 2 outside)",
      code == 0 and "requests served by the local pipeline ([Request] lines, selection"
      " 2026-11-27T00:00:20Z .. 2026-11-27T00:01:30Z): inside episodes=3 outside=2 -- per episode: 3" in out
      and "neither count" not in out, f"rc={code} {out[out.find('requests served'):][:300]}")
code, out, _ = run(["--log", served_path, "--since", "2026-11-27T00:00:20", "--until", "2026-11-27T00:00:40"])
check("T20: a selection shorter than its episode takes the requests INSIDE it (:25 :30, not :50)",
      code == 0 and "inside episodes=2 outside=0 -- per episode: 2" in out, f"rc={code} {out[out.find('requests served'):][:300]}")
# the selection opens INSIDE episode 1: by START it is not kept, so its 2
# requests inside the window are in neither count -- and are named, not dropped.
code, out, _ = run(["--log", served_path, "--since", "2026-11-27T00:00:30", "--until", "2026-11-27T00:00:50"])
check("T20: the requests inside an episode the selection does not keep are NAMED, never silently dropped",
      code == 0 and "episodes: 0" in out and "inside episodes=0 outside=0 -- per episode: (none)" in out
      and "  2 more inside an episode the selection does NOT keep (it started outside it): in neither count" in out,
      f"rc={code} {out[out.find('requests served'):][:400]}")
code, out, _ = run(["--log", served_path, "--json", "--since", "2026-11-27T00:00:30", "--until", "2026-11-27T00:00:50"])
cut_payload = json.loads(out) if code == 0 else {}
check("T20: --json under that selection carries 0 / 0 / 2",
      code == 0 and cut_payload.get("local_requests_inside") == 0 and cut_payload.get("local_requests_outside") == 0
      and cut_payload.get("local_requests_unkept") == 2, f"rc={code} {out[-300:]}")
# a life-end episode closes on its last dated row: a [Request] line that IS that
# row is inside the episode, like the `served LOCALLY` count (a <= i <= b).
for tail in ([], [at(40, STARTUP)]):
    r = build_text(as_docker([at(0, STARTUP), at(10, FAILED), at(20, DOWN_HB),
                              at(25, REQ), at(30, REQ)] + tail))
    check("T20: a [Request] line on the closing row of a life-end episode is inside it (%s)"
          % ("restart" if tail else "end of corpus"),
          [e["local_requests"] for e in r["episodes"]] == [2]
          and (r["local_requests_inside"], r["local_requests_outside"]) == (2, 0),
          str([e["local_requests"] for e in r["episodes"]])
          + " %s/%s" % (r["local_requests_inside"], r["local_requests_outside"]))
served_csv = os.path.join(tmp, "served.csv")
code, _, err = run(["--log", served_path, "--csv", served_csv])
with open(served_csv, encoding="ascii") as f:
    served_rows_csv = list(csv.DictReader(f))
check("T20: --csv ends each episode row with its local_requests (3, 2) after the 14 columns read by name",
      code == 0 and list(served_rows_csv[0])[-1] == "local_requests"
      and [r["local_requests"] for r in served_rows_csv] == ["3", "2"]
      and list(served_rows_csv[0])[:14] == ["start", "end", "dur_s", "close", "trigger", "class", "reason", "first_hb_ms",
                                            "first_hb_shape", "fail_loop_ms", "close_loop_ms", "close_hub_instance",
                                            "hub_cover", "life"], f"rc={code} {err[:200]}")

shutil.rmtree(tmp, ignore_errors=True)  # named scratch of THIS run, never a repo path
print()
print(f"{CHECKS[0]} checks, {len(FAILURES)} failed")
if FAILURES:
    for failure in FAILURES:
        print(f"  - {failure}")
    sys.exit(1)
print("all pins green")
