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
import contextlib
import importlib.util
import io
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


def _body_bytes(uid):
    return json.dumps({"metadata": {"user_id": uid}, "messages": []}).encode("utf-8")


def test_session_key_reads_user_id_json():
    # Guard: the session key is the `session_id` INSIDE metadata.user_id
    # (user_id is a JSON string). Reading the raw string would compare
    # device_id and account_uuid, and two sessions of one account would
    # look like one session.
    assert pc.session_key(_body_bytes(json.dumps(
        {"device_id": "d1", "account_uuid": "a1", "session_id": "S7"}))) == "S7"
    assert pc.session_key(_body_bytes(json.dumps(
        {"device_id": "d1", "account_uuid": "a1", "session_id": "S8"}))) == "S8"
    assert pc.session_key(_body_bytes("not json")) is None
    assert pc.session_key(b'{"metadata": {}}') is None
    assert pc.session_key(b"{}") is None


def test_session_key_is_the_canonical_parser_not_a_private_copy():
    # Guard (#1453 suite): three forms the private copy here could not read.
    # Measured 02/12: 175 requests of the hub corpus named a DIFFERENT session
    # under the form-reading parser than under the canonical one.
    #   (1) flat form `user_<hash>_account_<uuid>_session_<uuid>`;
    #   (2) the capture ENVELOPE `{"body": {…}}` (the shape read_capture gets);
    #   (3) a user_id with no session fragment -> None, never a fake key.
    flat = ("user_03a1b2c3d4e5f60718293a4b5c6d7e8f9a0b1c2d3e4f5a6b7c8d9e0f"
            "_account_11111111-2222-3333-4444-555555555555"
            "_session_aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee")
    assert pc.session_key(_body_bytes(flat)) == "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"
    env = json.dumps({"body": {"metadata": {"user_id": json.dumps(
        {"device_id": "d1", "session_id": "S-env"})}}}).encode("utf-8")
    assert pc.session_key(env) == "S-env"
    assert pc.session_key(_body_bytes("device-only")) is None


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


# ---------------------------------------------------------------------------
# The pins the 04/12 review asked for (CHANGES-NEEDED on PR #1413, c.7404302896).
# Each of the six survivors it reported was a definition of the BODY's own
# figures that no test held: a mutant could change the reported number and
# the suite stayed green.
# ---------------------------------------------------------------------------


def test_window_bound_is_normalised_to_the_filename_form():
    # Guard: the window bound is compared as a RAW STRING against the
    # filename ts group, so it must be normalised to that exact shape first.
    # The colon-ISO habit sorts AFTER the dashed capture form ('-' 0x2D,
    # ':' 0x3A) and would silently select the wrong window.
    assert pc.normalize_bound("2026-12-03T18:00:00Z") == "2026-12-03T18-00-00-000Z"
    assert pc.normalize_bound("2026-12-03T18:00:00") == "2026-12-03T18-00-00-000Z"
    assert pc.normalize_bound("2026-12-03T18:00:00.500Z") == "2026-12-03T18-00-00-500Z"
    assert pc.normalize_bound("2026-12-03T18-00-00-000Z") == "2026-12-03T18-00-00-000Z"
    assert pc.normalize_bound("2026-12-03T18-00-00") == "2026-12-03T18-00-00-000Z"
    # A bound that is not a capture timestamp is REFUSED, never guessed.
    for bad in ("2026-12-03", "2026-12-03T18:00", "18:00:00", "not-a-time", ""):
        try:
            pc.normalize_bound(bad)
        except ValueError:
            continue
        raise AssertionError("bound %r must be refused" % bad)


def test_colon_form_bound_selects_the_same_window_as_the_capture_form():
    # Guard: the two spellings of the same instant select the same files.
    # On a raw compare the colon form drops the whole 18:xx hour (its ':'
    # sorts after the capture form's '-') and ADMITS the upper-bound hour:
    # 2 of 4 files instead of 3, with no error.
    stamps = ("2026-12-03T18-00-30-000Z", "2026-12-03T18-30-00-000Z",
              "2026-12-03T19-00-00-000Z", "2026-12-03T20-00-00-000Z")
    files = [("req-1-%d-%s-direct.json" % (i, ts), b"{}")
             for i, ts in enumerate(stamps, start=1)]
    with tempfile.TemporaryDirectory() as td:
        _write(td, files)
        colon = [n for n, _ in pc.enumerate_window(
            td, "2026-12-03T18:00:00Z", "2026-12-03T20:00:00Z")]
        dashed = [n for n, _ in pc.enumerate_window(
            td, "2026-12-03T18-00-00-000Z", "2026-12-03T20-00-00-000Z")]
    assert colon == dashed, "the two spellings must select the same window"
    assert len(colon) == 3, "18:00:30, 18:30 and 19:00 - 20:00 is excluded"


def test_main_refuses_a_missing_dir_without_a_traceback():
    # Guard: a wrong invocation is exit 2 with a readable line, like
    # payg-by-role.py. A FileNotFoundError traceback reads as a broken
    # instrument.
    with tempfile.TemporaryDirectory() as td:
        missing = os.path.join(td, "no-such-capture-dir")
        rc = pc.main(["--dir", missing])
    assert rc == 2, "a missing capture dir must exit 2, not raise"


def test_main_refuses_a_malformed_bound_with_exit_2():
    # Guard: a bound that is not a capture timestamp exits 2 with a
    # message, BEFORE any file is read - it must never be silently
    # interpreted as a raw string compare.
    with tempfile.TemporaryDirectory() as td:
        rc = pc.main(["--dir", td, "--since", "2026-12-03", "--until", "2026-12-04"])
    assert rc == 2, "a malformed bound must exit 2"


def test_sessions_counts_the_distinct_sessions_of_each_slice():
    # Guard: `sessions` is the SUM of the DISTINCT sessions of each slice. A
    # session that lives across two slices is counted in each slice it
    # appears in; two sessions of one slice count two. Counting one session
    # per slice would make the figure the number of slices - and the body's
    # definition ("the sum of distinct sessions per slice") was a number no
    # test held.
    one = _capture("S1", "shared", ts="2026-12-03T22-00-00-000Z", counter=1)
    one_bis = _capture("S1", "shared", ts="2026-12-03T22-10-00-000Z", counter=2)
    two = _capture("S2", "shared", ts="2026-12-03T22-10-00-000Z", counter=3)
    args = argparse.Namespace(
        dir=None, since=None, until=None, slice_seconds=60, workers=2,
        body_sample_rate=1.0, seed="pin", representative="all")
    with tempfile.TemporaryDirectory() as td:
        _write(td, [one, one_bis, two])
        args.dir = td
        report = pc.run_census(args)
    fleet = [r for r in report["groups"] if r["group"]["kind"] == "fleet"][0]
    assert fleet["requests"] == 3
    assert fleet["sessions"] == 3, "1 distinct session in the first slice + 2 in the second"


def test_a_request_without_system_is_counted_apart():
    # Guard: a request without a `system` field has no system prompt to
    # compare - it is counted apart (`without_system`), never mixed into the
    # prefix population. The body reports "0 request without system", which
    # is exactly what an always-true detector would also print.
    name, raw = _capture("S1", "hello", ts="2026-12-03T22-00-00-000Z", counter=1)
    doc = json.loads(raw.decode("utf-8"))
    del doc["body"]["system"]
    args = argparse.Namespace(
        dir=None, since=None, until=None, slice_seconds=60, workers=2,
        body_sample_rate=1.0, seed="pin", representative="all")
    with tempfile.TemporaryDirectory() as td:
        _write(td, [(name, json.dumps(doc).encode("utf-8"))])
        args.dir = td
        report = pc.run_census(args)
    assert report["attributed"] == 1
    assert report["without_system"] == 1, "the request without a system must be counted apart"


def test_the_machine_model_row_exists():
    # Guard: the (machine, model) cut is the cut of the 24/10 census and the
    # body's conclusion rests on it ("the lever is per machine"). Dropping
    # that row leaves the fleet and per-machine rows intact - the suite
    # stayed green and the per-(machine, model) table silently vanished.
    one = _capture("S1", "shared", ts="2026-12-03T22-00-00-000Z", counter=1)
    args = argparse.Namespace(
        dir=None, since=None, until=None, slice_seconds=60, workers=2,
        body_sample_rate=1.0, seed="pin", representative="all")
    with tempfile.TemporaryDirectory() as td:
        _write(td, [one])
        args.dir = td
        report = pc.run_census(args)
    kinds = {(r["group"]["kind"], r["group"]["machine"], r["group"]["model"])
             for r in report["groups"]}
    assert ("machine_model", "myia-po-2024", "claude-sonnet-5-5") in kinds, kinds
    assert ("machine", "myia-po-2024", "") in kinds, kinds
    assert ("fleet", "", "") in kinds, kinds


def test_body_sample_rate_selects_in_both_directions():
    # Guard: the body figures are SAMPLED, and the sample rate is a knob.
    # A rate that kept every file or no file at all passed the suite; both
    # directions are now held.
    one = _capture("S1", "shared", ts="2026-12-03T22-00-00-000Z", counter=1)
    two = _capture("S2", "shared", ts="2026-12-03T22-00-10-000Z", counter=2)
    base = dict(since=None, until=None, slice_seconds=60, workers=2,
                seed="pin", representative="all")
    with tempfile.TemporaryDirectory() as td:
        _write(td, [one, two])
        keep_all = pc.run_census(argparse.Namespace(
            dir=td, body_sample_rate=1.0, **base))
        keep_none = pc.run_census(argparse.Namespace(
            dir=td, body_sample_rate=0.0, **base))
    fleet_all = [r for r in keep_all["groups"]
                 if r["group"]["kind"] == "fleet"][0]
    fleet_none = [r for r in keep_none["groups"]
                  if r["group"]["kind"] == "fleet"][0]
    assert fleet_all["body_pairs"] == 1, "rate 1.0 keeps the body of every file"
    assert fleet_none["body_pairs"] == 0, "rate 0.0 keeps no body at all"
    assert fleet_none["body_pairwise_prefix"]["n"] == 0


def test_pairs_below_300_is_counted_exactly():
    # Guard: the "<300 B" column is a count, and the body's share is derived
    # from it. Halving the count left every test green.
    one = _capture("S1", "x" * 1000, ts="2026-12-03T22-00-00-000Z", counter=1)
    two = _capture("S2", "x" * 1000, ts="2026-12-03T22-00-10-000Z", counter=2)
    three = _capture("S3", "y" * 1000, ts="2026-12-03T22-00-20-000Z", counter=3)
    args = argparse.Namespace(
        dir=None, since=None, until=None, slice_seconds=60, workers=2,
        body_sample_rate=1.0, seed="pin", representative="all")
    with tempfile.TemporaryDirectory() as td:
        _write(td, [one, two, three])
        args.dir = td
        report = pc.run_census(args)
    fleet = [r for r in report["groups"] if r["group"]["kind"] == "fleet"][0]
    assert fleet["pairs"] == 3, "S1xS2, S1xS3, S2xS3"
    assert fleet["pairs_below_300"] == 2, "only the S1xS2 pair shares 300 B or more"
    assert abs(fleet["share_pairs_below_300"] - 2.0 / 3.0) < 0.01


def test_envelope_is_read_from_the_head_only():
    # Guard: the machine and the model are read from the capture ENVELOPE
    # HEAD (the first 2048 bytes), not from anywhere in the file. A capture
    # whose envelope fields sit past the head is UNATTRIBUTED, and a body
    # carrying its own `machine` key never overrides the envelope's.
    uid = json.dumps({"device_id": "d1", "account_uuid": "a1", "session_id": "S1"})
    doc = {
        "ts": "2026-12-03T22:00:00.000Z",
        "note": "x" * 4000,
        "machine": "myia-po-2024",
        "model": "claude-sonnet-5-5",
        "body": {"model": "claude-sonnet-5-5",
                 "messages": [{"role": "user", "content": "turn one"}],
                 "system": [{"type": "text", "text": "hello"}],
                 "metadata": {"user_id": uid}},
    }
    name = "req-1-1-2026-12-03T22-00-00-000Z-direct.json"
    with tempfile.TemporaryDirectory() as td:
        _write(td, [(name, json.dumps(doc).encode("utf-8"))])
        rec = pc.read_capture(os.path.join(td, name), False)
    assert rec["machine"] == "", "the envelope fields are past the 2048-byte head"
    assert rec["model"] == ""
    assert rec["session"] == "S1", "the body is read in full"

    del doc["note"]
    doc["body"]["machine"] = "body-machine"
    with tempfile.TemporaryDirectory() as td:
        _write(td, [(name, json.dumps(doc).encode("utf-8"))])
        rec = pc.read_capture(os.path.join(td, name), False)
    assert rec["machine"] == "myia-po-2024", "the envelope wins over the body"


def test_a_session_without_an_envelope_machine_is_not_the_unattributed_count():
    # Guard: two different populations wore the same word. `unattributed`
    # counts requests WITHOUT a session key (kept out of every group); a
    # capture that has a session but no machine name in its envelope is an
    # ordinary session, cut under `(no-machine)`. On the live corpus a row
    # "(unattributed) glm-5.3 | 174 reqs" sat beside "287 unattributed".
    name, raw = _capture("S1", "hello", machine="", ts="2026-12-03T22-00-00-000Z",
                         counter=1)
    args = argparse.Namespace(
        dir=None, since=None, until=None, slice_seconds=60, workers=2,
        body_sample_rate=1.0, seed="pin", representative="all")
    with tempfile.TemporaryDirectory() as td:
        _write(td, [(name, raw)])
        args.dir = td
        report = pc.run_census(args)
    assert report["unattributed"] == 0, "the request HAS a session"
    assert report["attributed"] == 1
    machines = {r["group"]["machine"] for r in report["groups"]
                if r["group"]["kind"] == "machine"}
    assert machines == {"(no-machine)"}, machines
    assert "(unattributed)" not in machines


# --- the engine view -------------------------------------------------------
# The capture is ALWAYS pre-strip: the proxy strips the client's billing line
# on the non-native lanes, AFTER the capture. So the hub plane carries the
# line, and that line FORKS on its BUILD FIELDS across builds and machines -
# that fork cuts the common prefix inside the line. The engine view
# recomputes the figures on what the provider receives.

BILLING_A = ("You are Claude Code.\n"
             "x-anthropic-billing-header: cc_version=2.1.258; cc_entrypoint=cli; cc_workload=cron;\n"
             + "the shared system prompt tail of this fleet. " * 40)
BILLING_B = BILLING_A.replace("cc_workload=cron;", "cc_workload=interactive;")
# A line the proxy's regex does NOT match: the pattern wants `cc_version=`
# right after the colon, so this one survives the strip upstream too.
BILLING_ODD = "x-anthropic-billing-header: other=CCCC;"


def _resp(counter, label, ts="2026-12-03T22-00-00-000Z", model="claude-sonnet-5-5"):
    """One response capture NAME - the lane is read from it, never from a body."""
    return "resp-1-r%d-%s-%s-%s.sse" % (counter, ts, label, model)


def _args(td, **kw):
    base = dict(dir=td, since=None, until=None, slice_seconds=60, workers=2,
                body_sample_rate=1.0, seed="pin", representative="all")
    base.update(kw)
    return argparse.Namespace(**base)


def test_the_engine_view_strips_exactly_what_the_proxy_strips():
    # Guard: the proxy's OWN regex (billing-header-strip.ts). The strip starts
    # at `cc_version=` and runs to the end of the line, so EVERY field of the
    # billing line - the build fields included - leaves with it.
    out = pc.strip_billing_header(BILLING_A)
    assert "x-anthropic-billing-header" not in out
    assert "cc_version" not in out
    assert "the shared system prompt tail of this fleet." in out
    # The array form: only a `text` block carrying a string is touched.
    blocks = [{"type": "text", "text": BILLING_A},
              {"type": "text", "text": BILLING_ODD},
              {"type": "image", "source": {}}]
    stripped = pc.strip_billing_header(blocks)
    assert "billing-header" not in stripped[0]["text"]
    # A line the proxy does not match is not matched here either.
    assert stripped[1]["text"] == BILLING_ODD
    assert stripped[2] == {"type": "image", "source": {}}
    # Pure: the input is never mutated.
    assert blocks[0]["text"] == BILLING_A


def test_the_native_lane_keeps_the_billing_line():
    # Guard: the strip happens on the NON-native lanes only. On the Anthropic
    # lane the header is transmitted, so the fork it carries is real there.
    assert pc.engine_system(BILLING_A, pc.NATIVE_LABEL) == BILLING_A
    assert "billing-header" not in pc.engine_system(BILLING_A, "openai")


def test_billing_markers_read_the_clients_own_line():
    # Guard: the build markers are read from the FIRST billing line - the
    # client writes its own block first, a later one is a quotation.
    assert pc.billing_markers(BILLING_A) == ("2.1.258", "cli", "cron")
    quoted = BILLING_A + "\nx-anthropic-billing-header: cc_version=9.9.9; cc_entrypoint=x;"
    assert pc.billing_markers(quoted)[0] == "2.1.258"
    assert pc.billing_markers(BILLING_ODD) == ("", "", "")
    assert pc.billing_markers("no header here") == ("", "", "")


def test_the_lane_is_read_from_the_response_name():
    # Guard: a request capture does not carry its handler, and the strip
    # depends on it. The lane comes from the paired response's NAME.
    with tempfile.TemporaryDirectory() as td:
        name, raw = _capture("S1", BILLING_A, counter=7)
        _write(td, [(name, raw), (_resp(7, "native"), b"")])
        lanes = pc.lane_map(td)
    assert pc.lane_of(name, lanes) == "native"
    # An unpaired request has an UNKNOWN lane - never guessed.
    assert pc.lane_of("req-1-9-2026-12-03T22-00-00-000Z-direct.json", lanes) == pc.LANE_UNKNOWN


def test_an_unknown_lane_never_enters_the_engine_figures():
    # Guard: the engine plane is computed on the requests of KNOWN lane only.
    # An unpaired request is counted, and the two planes are compared on the
    # same population - so the unknown one is out of BOTH.
    name, raw = _capture("S1", BILLING_A, counter=1)
    with tempfile.TemporaryDirectory() as td:
        _write(td, [(name, raw)])
        report = pc.run_census(_args(td, engine_view=True))
    fleet = next(r for r in report["groups"] if r["group"]["kind"] == "fleet")
    ev = fleet["engine_view"]
    assert ev["paired_requests"] == 0
    assert ev["lane"] == {"unknown": 1}
    assert ev["engine_group_prefix"]["n"] == 0


def test_the_engine_view_raises_the_shared_prefix_above_the_billing_line():
    # Guard: THE pin of the mode. Two sessions that differ only by a BUILD
    # FIELD of the billing line (`cc_workload` here - the fork the fleet
    # shows) share a long prefix on the engine plane and a short one on the
    # hub plane. Remove the strip from the instrument and the engine figure
    # collapses onto the hub figure - this goes red.
    name_a, raw_a = _capture("S1", BILLING_A, counter=1)
    name_b, raw_b = _capture("S2", BILLING_B, counter=2)
    with tempfile.TemporaryDirectory() as td:
        _write(td, [(name_a, raw_a), (name_b, raw_b),
                     (_resp(1, "openai"), b""), (_resp(2, "openai"), b"")])
        report = pc.run_census(_args(td, engine_view=True))
    fleet = next(r for r in report["groups"] if r["group"]["kind"] == "fleet")
    ev = fleet["engine_view"]
    # The capture carries the system as ONE text block: the expected figure
    # is the canonical of that block, stripped.
    expected = len(pc.canon(pc.strip_billing_header(
        [{"type": "text", "text": BILLING_A}])))
    assert ev["paired_requests"] == 2
    assert ev["engine_group_prefix"]["p50"] == expected, ev["engine_group_prefix"]
    assert ev["hub_group_prefix"]["p50"] < expected, "the hub plane carries the billing line"
    # The lane and the build columns are read over every attributed request.
    assert ev["lane"] == {"openai": 2}
    assert ev["cc_versions"] == {"2.1.258": 2}
    assert ev["entrypoints"] == {"cli": 2}
    # A group per client build exists: the two sessions share a build.
    builds = [r for r in report["groups"] if r["group"]["kind"] == "build"]
    assert len(builds) == 1, builds
    assert builds[0]["group"]["machine"] == "2.1.258"
    assert builds[0]["group"]["model"] == "cli"


def test_removing_the_strip_collapses_the_engine_figure():
    # Guard: the pin above has teeth. With the strip disabled (the guard
    # removed), the engine figure must fall back on the hub figure - so a
    # silent removal of the strip cannot keep the old number.
    name_a, raw_a = _capture("S1", BILLING_A, counter=1)
    name_b, raw_b = _capture("S2", BILLING_B, counter=2)
    with tempfile.TemporaryDirectory() as td:
        _write(td, [(name_a, raw_a), (name_b, raw_b),
                     (_resp(1, "openai"), b""), (_resp(2, "openai"), b"")])
        report = pc.run_census(_args(td, engine_view=True))
    kept = pc.strip_billing_header
    try:
        pc.strip_billing_header = lambda value: value
        with tempfile.TemporaryDirectory() as td:
            _write(td, [(name_a, raw_a), (name_b, raw_b),
                         (_resp(1, "openai"), b""), (_resp(2, "openai"), b"")])
            mutated = pc.run_census(_args(td, engine_view=True))
    finally:
        pc.strip_billing_header = kept
    before = next(r for r in report["groups"]
                  if r["group"]["kind"] == "fleet")["engine_view"]
    after = next(r for r in mutated["groups"]
                 if r["group"]["kind"] == "fleet")["engine_view"]
    assert after["engine_group_prefix"]["p50"] == after["hub_group_prefix"]["p50"]
    assert before["engine_group_prefix"]["p50"] > after["engine_group_prefix"]["p50"]


def test_without_the_flag_the_mode_is_additive():
    # Guard: the mode is ADDITIVE, not "the report keeps its shape". Without
    # --engine-view no group carries an engine row and no build group exists
    # - and four top-level keys appear all the same (engine_view, resp_names,
    # lane_keys, lane_collisions): a reader that enumerates the keys of the
    # report sees them. No key it read before changes value.
    name, raw = _capture("S1", BILLING_A, counter=1)
    with tempfile.TemporaryDirectory() as td:
        _write(td, [(name, raw), (_resp(1, "openai"), b"")])
        report = pc.run_census(_args(td))
    assert report.get("engine_view") is False
    assert report["resp_names"] == 0 and report["lane_keys"] == 0
    assert report["lane_collisions"] == 0
    assert all("engine_view" not in r for r in report["groups"])
    assert all(r["group"]["kind"] != "build" for r in report["groups"])


# --- the pairing of a request with its response -----------------------------
# The pid is `1` in EVERY container life and the counter restarts at 1, so
# (pid, counter) alone does not tell two lives of the hub apart: 9 236 request
# files for 7 170 keys on the day measurement-protocol.md records (22.4 %
# collisions). The pairing is TEMPORAL, and it refuses rather than guesses.

TS_A = "2026-12-04T10-20-00-000Z"
TS_B = "2026-12-04T10-45-00-000Z"


def _fleet(report):
    return next(r for r in report["groups"] if r["group"]["kind"] == "fleet")


def test_two_lives_of_the_hub_do_not_steal_each_others_lane():
    # Guard: the pairing is TEMPORAL, never "the last name scanned wins". Two
    # lives of the hub write the SAME (pid, counter) key; the request of life
    # A must read the response of life A, not the one life B wrote later
    # under the same key. Revert to a plain dict, or drop the time window,
    # and one of the two requests wears the other life's lane - this goes red.
    name_a, raw_a = _capture("S1", BILLING_A, counter=7, ts=TS_A)
    name_b, raw_b = _capture("S2", BILLING_A, counter=7, ts=TS_B)
    with tempfile.TemporaryDirectory() as td:
        _write(td, [(name_a, raw_a), (name_b, raw_b),
                    (_resp(7, "native", ts=TS_A), b""),
                    (_resp(7, "openai", ts=TS_B), b"")])
        index = pc.lane_map(td)
        report = pc.run_census(_args(td, engine_view=True))
    assert pc.lane_of(name_a, index) == "native"
    assert pc.lane_of(name_b, index) == "openai"
    # One key, two FILES: the two counts are not the same number, and the
    # collision is declared, never absorbed.
    assert index.keys == 1 and index.files == 2 and index.collisions == 1
    assert report["resp_names"] == 2
    assert report["lane_keys"] == 1 and report["lane_collisions"] == 1
    assert _fleet(report)["engine_view"]["lane"] == {"native": 1, "openai": 1}


def test_an_ambiguous_key_is_unknown_never_guessed():
    # Guard: SEVERAL candidates inside the window - two lives close enough to
    # overlap - give the UNKNOWN lane. The request is counted and kept out of
    # BOTH planes; a guess would put a native request on an openai plane.
    name, raw = _capture("S1", BILLING_A, counter=7, ts=TS_A)
    with tempfile.TemporaryDirectory() as td:
        _write(td, [(name, raw),
                    (_resp(7, "native", ts=TS_A), b""),
                    (_resp(7, "openai", ts="2026-12-04T10-20-30-000Z"), b"")])
        index = pc.lane_map(td)
        report = pc.run_census(_args(td, engine_view=True))
    assert pc.lane_of(name, index) == pc.LANE_UNKNOWN
    assert index.collisions == 1
    ev = _fleet(report)["engine_view"]
    assert ev["lane"] == {"unknown": 1}
    assert ev["paired_requests"] == 0


def test_a_response_outside_the_window_does_not_pair():
    # Guard: the window is bounded, both ends inclusive. A response of the
    # same key that lands BEFORE the request, or long after it, belongs to
    # another life: it does not pair, and the request is unknown. "No
    # candidate in the window" is a result, never an error.
    name, _raw = _capture("S1", BILLING_A, counter=7, ts=TS_A)
    for resp_ts in ("2026-12-04T10-19-30-000Z",      # 30 s before the request
                    "2026-12-04T10-23-01-000Z"):     # 181 s after it
        with tempfile.TemporaryDirectory() as td:
            _write(td, [(_resp(7, "native", ts=resp_ts), b"")])
            index = pc.lane_map(td)
        assert pc.lane_of(name, index) == pc.LANE_UNKNOWN, resp_ts
    for resp_ts in ("2026-12-04T10-20-00-000Z",      # same second
                    "2026-12-04T10-23-00-000Z"):     # exactly 180 s
        with tempfile.TemporaryDirectory() as td:
            _write(td, [(_resp(7, "native", ts=resp_ts), b"")])
            index = pc.lane_map(td)
        assert pc.lane_of(name, index) == "native", resp_ts


def test_a_record_without_a_billing_line_joins_no_build_group():
    # Guard: the `if version` of labels_of. Under the engine view a build
    # group is opened by a record whose captured system carries a billing
    # line; a record without one has no build to be grouped by. Remove the
    # guard and an empty ("build", "", ...) group appears - this goes red.
    name, raw = _capture("S1", "the shared system prompt tail of this fleet. " * 40,
                         counter=1)
    with tempfile.TemporaryDirectory() as td:
        _write(td, [(name, raw), (_resp(1, "openai"), b"")])
        report = pc.run_census(_args(td, engine_view=True))
    kinds = sorted({r["group"]["kind"] for r in report["groups"]})
    assert kinds == ["fleet", "machine", "machine_model"], kinds


def _printed(report):
    """(stdout, stderr) of print_report on a ready report."""
    out, err = io.StringIO(), io.StringIO()
    with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
        pc.print_report(report)
    return out.getvalue(), err.getvalue()


def test_a_build_group_never_prints_under_per_machine():
    # Guard: the kind filter of the "PER MACHINE ... and FLEET" block. A build
    # group is named by its cc_version: printed under that header it reads as
    # a machine of the fleet. Revert the filter to "!= machine_model" and the
    # build row lands there - this goes red.
    name, raw = _capture("S1", BILLING_A, counter=1)
    with tempfile.TemporaryDirectory() as td:
        _write(td, [(name, raw), (_resp(1, "openai"), b"")])
        report = pc.run_census(_args(td, engine_view=True))
    out, _err = _printed(report)
    block = out.split("PER MACHINE (all its models) and FLEET:", 1)[1]
    block = block.split("* body figures are SAMPLED", 1)[0]
    assert "2.1.258" not in block, block
    assert "(fleet)" in block
    # The build has its own section, under its own header.
    assert "PER BUILD (cc_version, cc_entrypoint)" in out


def test_a_window_without_one_paired_request_says_it_is_blind():
    # Guard: the #933 shape. With 0 request of known lane the engine section
    # still prints its header and rc stays 0 - so the emptiness is SAID, loud,
    # on stderr: the line names the unknown, never "no traffic".
    name, raw = _capture("S1", BILLING_A, counter=1)
    with tempfile.TemporaryDirectory() as td:
        _write(td, [(name, raw)])            # no response: nothing pairs
        report = pc.run_census(_args(td, engine_view=True))
    out, err = _printed(report)
    assert "ENGINE VIEW" in out
    assert "BLIND" in err and "KNOWN lane" in err, err
    assert "paired requests: 0 of 1" in out, out
    # The counts are printed even when nothing pairs.
    assert "resp-* files read: 0 | keys=0 | collisions=0" in out
    # With a paired request the line is not written: the share is printed.
    with tempfile.TemporaryDirectory() as td:
        _write(td, [(name, raw), (_resp(1, "openai"), b"")])
        report = pc.run_census(_args(td, engine_view=True))
    out, err = _printed(report)
    assert "BLIND" not in err, err
    assert "paired requests: 1 of 1 carrying a system (100.0 %)" in out, out


def test_the_main_tables_are_labelled_as_the_hub_plane():
    # Guard: the label of the two main tables. They cover EVERY request of
    # the window on the capture as it stands; the engine section's own hub
    # figures cover the paired subset only - a reader must be told which is
    # which before comparing them.
    name, raw = _capture("S1", BILLING_A, counter=1)
    with tempfile.TemporaryDirectory() as td:
        _write(td, [(name, raw), (_resp(1, "openai"), b"")])
        report = pc.run_census(_args(td, engine_view=True))
    out, _err = _printed(report)
    assert "HUB PLANE - every request of the window" in out
    assert "computed on the PAIRED" in out


# --- a name whose date is not a real one ------------------------------------
# The proxy only writes real dates, but a NAME is data. Each of the three
# sites that read a date out of a name counts an impossible one apart: a
# traceback on one bad name was #1435's follow-up point, and a guessed date
# would put a request in a slice it does not belong to.
IMPOSSIBLE_TS = "2026-13-04T10-20-00-000Z"


def test_parse_ts_refuses_a_date_that_is_not_real():
    # Guard: the `except ValueError` of parse_ts. Month 13 and the 31st of
    # February are not dates: the instrument answers None. Remove the guard
    # and this raises instead - the test goes red on the exception.
    assert pc.parse_ts(IMPOSSIBLE_TS) is None
    assert pc.parse_ts("2026-02-31T22-00-00-000Z") is None
    assert pc.parse_ts(TS_A) is not None
    assert pc.slice_index(IMPOSSIBLE_TS, 60) is None
    assert pc.slice_index(TS_A, 60) is not None


def test_a_response_name_with_an_impossible_date_never_becomes_a_candidate():
    # Guard: the `if ts is None` of lane_map. A response that cannot be
    # placed in time must not enter the index: as a candidate it would pair
    # with whichever request sits near the guessed time. It is a FILE
    # (counted) and it is UNPARSED (counted), and it is no candidate.
    name, raw = _capture("S1", BILLING_A, counter=7, ts=TS_A)
    with tempfile.TemporaryDirectory() as td:
        _write(td, [(name, raw), (_resp(7, "native", ts=IMPOSSIBLE_TS), b"")])
        index = pc.lane_map(td)
        report = pc.run_census(_args(td, engine_view=True))
    assert index.files == 1 and index.unparsed == 1
    assert index.keys == 0 and index.collisions == 0
    # The request has no candidate in its window: unknown, never guessed.
    assert pc.lane_of(name, index) == pc.LANE_UNKNOWN
    assert report["resp_names"] == 1 and report["unparsed_resp_names"] == 1
    out, _err = _printed(report)
    assert "resp-* files read: 1 | keys=0 | collisions=0 | unparsed=1" in out, out


def test_a_request_name_with_an_impossible_date_is_unknown_never_guessed():
    # Guard: the `if t_req is None` of lane_of. A request that cannot be
    # placed in time has no window to pair in. The response sits one minute
    # after the epoch: a guard that GUESSED a time (epoch 0 is the handy
    # one) would pair the two - remove the guard and this goes red, on the
    # TypeError first, on a guess next.
    bad, _raw = _capture("S1", BILLING_A, counter=7, ts=IMPOSSIBLE_TS)
    with tempfile.TemporaryDirectory() as td:
        _write(td, [(_resp(7, "native", ts="1970-01-01T00-01-00-000Z"), b"")])
        index = pc.lane_map(td)
    assert index.keys == 1
    assert pc.lane_of(bad, index) == pc.LANE_UNKNOWN


def test_the_census_counts_an_impossible_date_instead_of_crashing():
    # Guard: the `if sindex is None` of run_census. A request that cannot be
    # placed in a slice is counted apart and the OTHER requests are read:
    # before the guard this was a traceback and exit 1 on the whole run.
    good, raw = _capture("S1", BILLING_A, counter=1)
    bad, raw_bad = _capture("S2", BILLING_A, counter=2, ts="2026-13-03T22-00-00-000Z")
    with tempfile.TemporaryDirectory() as td:
        _write(td, [(good, raw), (bad, raw_bad), (_resp(1, "openai"), b"")])
        report = pc.run_census(_args(td, engine_view=True))
        out, err = _printed(report)
        # main() itself: exit 0, a report, and no traceback.
        stdout, stderr = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
            rc = pc.main(["--dir", td])
    assert rc == 0
    assert "Traceback" not in stdout.getvalue() + stderr.getvalue()
    assert report["unparsed_req_names"] == 1 and report["requests_read"] == 1
    assert report["window"]["files_in_window"] == 2
    assert "UNPARSED: 1 request name(s) and 0 response name(s)" in out
    assert "UNPARSED: 1 capture name(s)" in err
    assert "UNPARSED: 1 request name(s)" in stdout.getvalue()
    # A corpus with real dates only says nothing about it: the line is not
    # printed, and the two keys are there, at zero.
    with tempfile.TemporaryDirectory() as td:
        _write(td, [(good, raw), (_resp(1, "openai"), b"")])
        clean = pc.run_census(_args(td))
    assert clean["unparsed_req_names"] == 0 and clean["unparsed_resp_names"] == 0
    clean_out, clean_err = _printed(clean)
    assert "UNPARSED" not in clean_out and "UNPARSED" not in clean_err


def test_a_window_where_nothing_can_be_dated_exits_1_without_a_traceback():
    # Guard: `return 0 if report["requests_read"] else 1`. A corpus whose
    # every name carries an impossible date reads ZERO requests: that is a
    # blind run (exit 1), not a healthy zero (exit 0) - and it says so
    # instead of dying. A main() that returned 0 here would report "no
    # concurrency" on a corpus it never read; a main() that let the
    # unparsed name through would die on the TypeError.
    bad, raw = _capture("S1", BILLING_A, counter=1, ts=IMPOSSIBLE_TS)
    stdout, stderr = io.StringIO(), io.StringIO()
    with tempfile.TemporaryDirectory() as td:
        _write(td, [(bad, raw), (_resp(1, "openai", ts=IMPOSSIBLE_TS), b"")])
        with contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
            # --engine-view so that BOTH name kinds are enumerated and
            # counted (the response names are listed for the lane only).
            rc = pc.main(["--dir", td, "--engine-view"])
    out, err = stdout.getvalue(), stderr.getvalue()
    assert rc == 1, "a window read as zero requests must not answer 0"
    assert "Traceback" not in out + err
    assert "UNPARSED: 1 request name(s) and 1 response name(s)" in out
    assert "UNPARSED: 2 capture name(s)" in err  # the request name and the response name


def test_json_output_carries_the_two_unparsed_counters():
    # Guard: the two keys are in the REPORT, so `--json` carries them
    # without a second code path. A reader that has to re-derive "was any
    # name unreadable?" from the printed line would miss them in a
    # machine-read report (the machine:workspace tables are consumed that
    # way).
    good, raw = _capture("S1", BILLING_A, counter=1)
    bad, raw_bad = _capture("S2", BILLING_A, counter=2, ts=IMPOSSIBLE_TS)
    with tempfile.TemporaryDirectory() as td:
        _write(td, [(good, raw), (bad, raw_bad),
                    (_resp(1, "openai"), b""),
                    (_resp(2, "openai", ts=IMPOSSIBLE_TS), b"")])
        out_path = os.path.join(td, "report.json")
        stdout, stderr = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
            rc = pc.main(["--dir", td, "--engine-view", "--json", out_path])
        with open(out_path, encoding="utf-8") as fh:
            dumped = json.load(fh)
    assert rc == 0
    assert dumped["unparsed_req_names"] == 1
    assert dumped["unparsed_resp_names"] == 1
    assert dumped["requests_read"] == 1


if __name__ == "__main__":
    # pytest never runs this block: it collects the `test_*` functions. The
    # standalone runner (CI's per-file leg) runs THIS block - so the two
    # legs judge the same list, and a new pin cannot be collected by one
    # and skipped by the other (#1457).
    import sys

    failed = 0
    for _name, _fn in sorted(globals().items()):
        if _name.startswith("test_") and callable(_fn):
            try:
                _fn()
            except Exception as exc:  # noqa: BLE001 - a pin's failure is the report
                failed += 1
                print("FAIL %s — %s: %s" % (_name, type(exc).__name__, exc))
            else:
                print("ok   %s" % _name)
    print()
    if failed:
        print("%d pin(s) failed" % failed)
    sys.exit(1 if failed else 0)
