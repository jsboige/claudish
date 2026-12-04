"""Pins for prefix-concurrent.py (#640 head figure, time-sliced concurrency mode).

Each test names the guard it defends: removing the guarded line in the
instrument must make at least one of these red.

The head figure of #640 is the prefix common to the sessions CONCURRENT at
the same instant. Two rules carry it and are pinned here:
  * the comparison is CROSS-SESSION (a pair of the same session is not a
    pair of concurrent sessions - that is the intra-session figure PR #1153
    already delivered), and
  * the concurrency window is a TIME SLICE: two requests one second apart
    across a slice boundary are NOT concurrent and must never be paired.
"""
import argparse
import importlib.util
import json
import os
import tempfile

_HERE = os.path.dirname(os.path.abspath(__file__))
_SPEC = importlib.util.spec_from_file_location(
    "prefix_concurrent", os.path.join(_HERE, "..", "prefix-concurrent.py"))
pc = importlib.util.module_from_spec(_SPEC)
_SPEC.loader.exec_module(pc)


def _capture(session, system_text, machine="myia-po-2024", model="claude-sonnet-5-5",
             ts="2026-12-03T22-00-00-000Z", counter=1):
    """One capture file: envelope + body carrying the session and a system."""
    uid = json.dumps({"device_id": "d1", "account_uuid": "a1", "session_id": session})
    doc = {
        "ts": "2026-12-03T22:00:00.000Z",
        "src": "direct",
        "machine": machine,
        "model": model,
        "lane": "",
        "pid": 1,
        "body": {
            "model": model,
            "messages": [{"role": "user", "content": "turn one"}],
            "system": [{"type": "text", "text": system_text}],
            "metadata": {"user_id": uid},
            "max_tokens": 32000,
        },
    }
    name = "req-1-%d-%s-direct.json" % (counter, ts)
    return name, json.dumps(doc).encode("utf-8")


def _write(td, files):
    for name, raw in files:
        with open(os.path.join(td, name), "wb") as fh:
            fh.write(raw)
    return td


def test_common_len_is_exact():
    # Guard: the binary-search LCP. Exact on a shared head, 0 on an instant
    # divergence, bounded by the shorter input.
    assert pc.common_len(b"abcdef", b"abcXYZ") == 3
    assert pc.common_len(b"abc", b"xyz") == 0
    assert pc.common_len(b"abc", b"abcdef") == 3
    assert pc.common_len(b"", b"abc") == 0


def test_group_prefix_is_the_prefix_shared_by_all():
    # Guard: the group prefix is the prefix of ALL the members (min-bounded),
    # and a single member has NO prefix - it is counted, never fabricated.
    assert pc.group_prefix([b"abcdef", b"abcXYZ", b"abcZZZ"]) == 3
    assert pc.group_prefix([b"abcdef", b"abcdef"]) == 6
    assert pc.group_prefix([b"abcdef"]) is None
    assert pc.group_prefix([]) is None


def test_pairwise_prefix_stats_skips_same_session_pairs():
    # Guard: the head figure is about CONCURRENT SESSIONS. A pair of requests
    # of the SAME session is the intra-session figure (PR #1153), not this
    # one - it must not enter the pairwise population.
    items = [("S1", b"abcdef"), ("S1", b"abcxyz"), ("S2", b"abcQQQ")]
    pairs, hist = pc.pairwise_prefix_stats(items)
    assert pairs == 2, "3 requests -> 2 cross-session pairs"
    assert sum(hist.values()) == pairs, "the histogram must carry every pair"
    assert hist[3] == 2, "S1 and S2 share 3 bytes"


def test_pairwise_prefix_stats_matches_brute_force():
    # Guard: the sorted-adjacent fold. The prefix two values share is the
    # MINIMUM of the adjacent lengths between them - using the maximum, or
    # the first adjacent length, would report a prefix the pair does not
    # share. Brute force over the same inputs is the oracle.
    values = [("S0", b"abcdef"), ("S1", b"abcdeg"), ("S2", b"abc"), ("S3", b"abd")]
    _pairs, hist = pc.pairwise_prefix_stats(values)
    expected = {}
    for i in range(len(values)):
        for j in range(i + 1, len(values)):
            a, b = values[i][1], values[j][1]
            n = 0
            while n < min(len(a), len(b)) and a[n] == b[n]:
                n += 1
            expected[n] = expected.get(n, 0) + 1
    assert dict(hist) == expected, \
        "the fold must take the MINIMUM of the adjacent lengths"


def test_pairwise_prefix_stats_does_not_materialise_the_pairs():
    # Guard: a window-level slice holds thousands of sessions and the pair
    # count grows as the square of that. The instrument must return a
    # histogram, never the list of the pairs.
    items = [("S%d" % i, b"abcdef") for i in range(60)]
    pairs, hist = pc.pairwise_prefix_stats(items)
    assert pairs == 60 * 59 // 2
    assert len(hist) == 1, "one distinct length for one distinct prefix"


def test_session_key_reads_user_id_json():
    # Guard: the session key is the `session_id` INSIDE metadata.user_id
    # (user_id is a JSON string). Reading the raw string would compare
    # device_id and account_uuid, and two sessions of one account would
    # look like one session.
    body = {"metadata": {"user_id": json.dumps(
        {"device_id": "d1", "account_uuid": "a1", "session_id": "S7"})}}
    assert pc.session_key(body) == "S7"
    other = {"metadata": {"user_id": json.dumps(
        {"device_id": "d1", "account_uuid": "a1", "session_id": "S8"})}}
    assert pc.session_key(other) == "S8"
    assert pc.session_key({"metadata": {}}) is None
    assert pc.session_key({}) is None
    assert pc.session_key({"metadata": {"user_id": "not json"}}) is None


def test_read_capture_extracts_envelope_body_and_system():
    # Guard: the record carries the ENVELOPE machine/model, the session key,
    # the canonical system bytes, and the canonical body ONLY when the
    # seeded body sample asked for it (the body is the expensive part).
    name, raw = _capture("S1", "hello world")
    with tempfile.TemporaryDirectory() as td:
        _write(td, [(name, raw)])
        path = os.path.join(td, name)
        rec = pc.read_capture(path, False)
        rec_body = pc.read_capture(path, True)
    assert rec["machine"] == "myia-po-2024"
    assert rec["model"] == "claude-sonnet-5-5"
    assert rec["session"] == "S1"
    assert rec["has_system"] is True
    assert b"hello world" in rec["system"]
    assert rec["body"] is None
    assert rec_body["body"] is not None
    assert b"turn one" in rec_body["body"]


def test_enumerate_window_filters_on_the_filename_ts_group():
    # Guard: the window is decided on the NAME ts group, lower bound
    # INCLUSIVE and upper bound EXCLUSIVE. A file still being written is
    # never half-read, and the window cannot leak a neighbour's file.
    a = "req-1-1-2026-12-03T22-00-00-000Z-direct.json"
    b = "req-1-2-2026-12-03T23-00-00-000Z-direct.json"
    c = "req-1-3-2026-12-04T00-00-00-000Z-direct.json"
    with tempfile.TemporaryDirectory() as td:
        _write(td, [(a, b"{}"), (b, b"{}"), (c, b"{}")])
        got = [n for n, _ts in pc.enumerate_window(
            td, "2026-12-03T22-00-00-000Z", "2026-12-04T00-00-00-000Z")]
    assert got == [a, b], "lower bound inclusive, upper bound exclusive"


def test_slice_index_marks_the_boundary():
    # Guard: the concurrency slice is a TIME slice. Two requests one second
    # apart across a slice boundary are NOT concurrent; two inside the same
    # slice are.
    assert pc.slice_index("2026-12-03T22-00-00-000Z", 60) == \
        pc.slice_index("2026-12-03T22-00-59-000Z", 60)
    assert pc.slice_index("2026-12-03T22-00-59-000Z", 60) != \
        pc.slice_index("2026-12-03T22-01-00-000Z", 60)


def test_run_census_pairs_only_inside_one_slice():
    # Guard: the cross-session pairing happens INSIDE a slice. Two requests
    # of two different sessions share a long prefix but sit in two different
    # slices -> they are concurrent by neither the clock nor the population
    # rule, so no pair is formed. Two more, in the SAME slice, are paired.
    shared = "x" * 400
    far = "req-1-1-2026-12-03T22-00-00-000Z-direct.json"
    far2 = "req-1-2-2026-12-03T22-10-00-000Z-direct.json"
    near1 = "req-1-3-2026-12-03T23-00-00-000Z-direct.json"
    near2 = "req-1-4-2026-12-03T23-00-30-000Z-direct.json"
    files = [
        (far, _capture("S1", shared, counter=1)[1]),
        (far2, _capture("S2", shared, counter=2)[1]),
        (near1, _capture("S3", shared, counter=3)[1]),
        (near2, _capture("S4", shared, counter=4)[1]),
    ]
    args = argparse.Namespace(
        dir=None, since=None, until=None, slice_seconds=60, workers=2,
        body_sample_rate=1.0, seed="pin", representative="all")
    with tempfile.TemporaryDirectory() as td:
        _write(td, files)
        args.dir = td
        report = pc.run_census(args)
    fleet = [r for r in report["groups"] if r["group"]["kind"] == "fleet"]
    assert fleet, "the fleet row must exist"
    row = fleet[0]
    assert row["pairs"] == 1, "only the two requests of the same slice pair"
    assert row["pairs_below_300"] == 0, "their shared prefix is 400 B"
    assert row["group_system_prefix"]["p50"] is not None


def test_run_census_excludes_unattributed_requests():
    # Guard: a request without a session key is NOT a session. Counting it
    # would inflate the concurrent set with one-shot probe bodies - the
    # 24/10 census counted them as their own session, this instrument does
    # not, and says so.
    good = _capture("S1", "shared prefix", ts="2026-12-03T22-00-00-000Z", counter=1)
    doc = json.loads(good[1].decode("utf-8"))
    doc["body"]["metadata"] = {}
    bad = ("req-1-2-2026-12-03T22-00-10-000Z-direct.json",
           json.dumps(doc).encode("utf-8"))
    args = argparse.Namespace(
        dir=None, since=None, until=None, slice_seconds=60, workers=2,
        body_sample_rate=1.0, seed="pin", representative="all")
    with tempfile.TemporaryDirectory() as td:
        _write(td, [good, bad])
        args.dir = td
        report = pc.run_census(args)
    assert report["attributed"] == 1
    assert report["unattributed"] == 1
    fleet = [r for r in report["groups"] if r["group"]["kind"] == "fleet"]
    assert fleet[0]["requests"] == 1
    assert fleet[0]["pairs"] == 0, "one session alone forms no pair"


def test_representative_cold_keeps_only_the_first_request_of_a_session():
    # Guard: the `cold` representative is the CACHE-COLD shape the 24/10
    # census used (the earliest request of each session). Two requests of one
    # session plus one of another: `all` counts the three, `cold` counts
    # two - the first request of each session. If `cold` kept every request,
    # the window-level replication of the census would silently become the
    # instant reading.
    one = _capture("S1", "shared", ts="2026-12-03T22-00-00-000Z", counter=1)
    one_bis = _capture("S1", "shared", ts="2026-12-03T22-00-05-000Z", counter=2)
    two = _capture("S2", "shared", ts="2026-12-03T22-00-10-000Z", counter=3)
    base = dict(since=None, until=None, slice_seconds=60, workers=2,
                body_sample_rate=1.0, seed="pin")
    with tempfile.TemporaryDirectory() as td:
        _write(td, [one, one_bis, two])
        all_args = argparse.Namespace(dir=td, representative="all", **base)
        cold_args = argparse.Namespace(dir=td, representative="cold", **base)
        all_report = pc.run_census(all_args)
        cold_report = pc.run_census(cold_args)
    fleet_all = [r for r in all_report["groups"] if r["group"]["kind"] == "fleet"][0]
    fleet_cold = [r for r in cold_report["groups"] if r["group"]["kind"] == "fleet"][0]
    assert fleet_all["requests"] == 3
    assert fleet_cold["requests"] == 2, "one representative per session"
    assert cold_report["cold_representatives"] == 2
    assert fleet_all["pairs"] == 2, "S1 x S2 twice: the S1/S1 pair is not a pair"
    assert fleet_cold["pairs"] == 1, "one pair once the cold filter is on"


def test_percentiles_follow_the_census_index_convention():
    # Guard: the percentile helper - the index convention is the one of the
    # 24/10 census (the median is the value at the sorted index total//2),
    # and it must read a HISTOGRAM the same way it reads a list, so the
    # pair population can be counted without materialising it.
    out = pc.percentiles(pc.histogram([10, 20, 30, 40]))
    assert out["n"] == 4
    assert out["min"] == 10 and out["max"] == 40
    assert out["p50"] == 30, "the census convention: the value at index n//2"
    assert out["p10"] == 10 and out["p90"] == 40
    empty = pc.percentiles(pc.histogram([]))
    assert empty["n"] == 0 and empty["p50"] is None
