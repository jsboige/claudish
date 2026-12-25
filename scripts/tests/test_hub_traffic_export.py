#!/usr/bin/env python3
"""Pins for the LLM-free hub traffic export (#1731).

Run: python scripts/tests/test_hub_traffic_export.py
All ledgers, stores and outputs are fixtures in a temporary directory.
The atomicity mutant (write the destination directly) is driven separately by
test_hub_traffic_export_mutants.py against this pin, with a green control.
"""
import contextlib
import datetime
import importlib.util
import io
import json
import os
import shutil
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPTS = os.path.dirname(HERE)


def _load(name, filename):
    spec = importlib.util.spec_from_file_location(name, os.path.join(SCRIPTS, filename))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


store_mod = _load("usage_store", "usage_store.py")
export = _load("hub_traffic_export", "hub-traffic-export.py")


def ledger_line(ts, i=0, **over):
    obj = {
        "v": 1, "ts": ts, "ts_req": ts, "instance": "fixture", "req_n": i, "attempt": 0, "final": True,
        "machine": "m-a", "workspace": "ws-a", "cwd_tail": "ws-a", "session8": "12345678",
        "device8": "abcdef12", "entrypoint": "cli", "workload": "interactive", "lane": "m-a:ws-a",
        "inbound_key": "fixture", "subagent": False,
        "model_req": "claude-sonnet-5-5", "role": "sonnet", "provider": "cx", "model_served": "gpt-6.2-sol",
        "parser": "openai-responses-sse", "step": 0, "direction": None,
        "status": "ok", "http": 200, "stop_reason": "end_turn", "closed": True,
        "in": 10, "cache_read": 90, "cache_create": 5, "out": 20, "ttft_ms": 100, "elapsed_ms": 200,
        "relay": "hub",
    }
    obj.update(over)
    return obj


class ExportPins(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="hub-traffic-export-pin-")
        self.root = os.path.join(self.tmp, "ledger")
        os.mkdir(self.root)
        self.db = os.path.join(self.tmp, "usage.sqlite")
        self.out = os.path.join(self.tmp, "hub-traffic-latest.json")
        self.now = datetime.datetime(2026, 12, 6, 23, 42, tzinfo=datetime.timezone.utc)
        self.store = store_mod.UsageStore(self.db)

    def tearDown(self):
        self.store.close()
        shutil.rmtree(self.tmp, ignore_errors=True)

    def ingest(self, rows, fleet=("m-a", "m-b")):
        path = os.path.join(self.root, "usage-2026-12-06.ndjson")
        with open(path, "w", encoding="utf-8", newline="\n") as stream:
            for row in rows:
                stream.write(json.dumps(row, separators=(",", ":")) + "\n")
        self.store.ingest([self.root], fleet=list(fleet) if fleet else None)

    def build(self):
        return export.build_payload(self.db, now=self.now)

    def test_lane_windows_counts_breakdowns_errors_and_coverage(self):
        rows = [
            ledger_line("2026-12-06T21:30:00.000Z", 0),
            ledger_line("2026-12-06T21:45:00.000Z", 1, provider="mistral", model_served="zai-glm-5-3",
                        parser="anthropic-sse", status="upstream_error", http=500, **{"in": 30, "out": 40}),
            ledger_line("2026-12-06T19:10:00.000Z", 2, machine="m-b", workspace="ws-b", cwd_tail="ws-b",
                        lane="m-b:ws-b", **{"in": 50, "out": 60}),
            ledger_line("2026-12-06T02:00:00.000Z", 3, machine="m-b", workspace="ws-b", cwd_tail="ws-b",
                        lane="m-b:ws-b", status="client_cancel", **{"in": 70, "out": 80}),
        ]
        self.ingest(rows)
        payload = self.build()
        self.assertEqual(payload["schema"], "hub-traffic/1")
        self.assertEqual(payload["generated_at"], "2026-12-06T23:42:00Z")
        self.assertEqual(set(payload), {"generated_at", "schema", "coverage", "known_biases", "lanes",
                                        "complete_until", "complete_until_reason"})
        lane = payload["lanes"]["m-a:ws-a"]
        self.assertEqual(set(lane["w2h"]), {"requests", "input_tokens", "output_tokens", "by_provider",
                                            "by_model", "errors", "last_request_utc", "since", "until"})
        self.assertIs(lane["w2h"], lane["windows"]["2h"], "consumer alias must not be a second measurement")
        self.assertEqual((lane["w2h"]["requests"], lane["w2h"]["input_tokens"], lane["w2h"]["output_tokens"]), (2, 40, 60))
        self.assertEqual(lane["w2h"]["errors"], 1, "client_cancel outside this window is not an upstream error")
        self.assertEqual(lane["w2h"]["last_request_utc"], "2026-12-06T21:45:00.000Z")
        self.assertEqual(lane["w2h"]["by_provider"]["OpenAI"],
                         {"requests": 1, "input_tokens": 10, "output_tokens": 20})
        self.assertEqual(lane["w2h"]["by_model"]["zai-glm-5-3"],
                         {"requests": 1, "input_tokens": 30, "output_tokens": 40})
        # The independent grouped query, not the export's own arithmetic, is
        # the oracle for both published breakdowns.
        grouped, _, _ = export.usage_query.run([
            "--db", self.db, "top", "--since", "2026-12-06T21", "--until", "2026-12-06T23",
            "--by", "machine_ws,provider,model", "--top", "1000000000", "--json"])
        expected_providers, expected_models = {}, {}
        for row in grouped["rows"]:
            if row["dims"]["machine_ws"] != "m-a:ws-a":
                continue
            metrics = {"requests": row["n"], "input_tokens": row["in"], "output_tokens": row["out"]}
            expected_providers[row["dims"]["provider"]] = metrics
            expected_models["null" if row["dims"]["model"] is None else row["dims"]["model"]] = metrics
        self.assertEqual(lane["w2h"]["by_provider"], expected_providers)
        self.assertEqual(lane["w2h"]["by_model"], expected_models)
        self.assertEqual((lane["w6h"]["requests"], lane["w24h"]["requests"]), (2, 2))
        other = payload["lanes"]["m-b:ws-b"]
        self.assertEqual((other["w2h"]["requests"], other["w2h"]["input_tokens"]), (0, None))
        self.assertEqual((other["w6h"]["requests"], other["w6h"]["output_tokens"]), (1, 60))
        self.assertEqual(other["w24h"]["errors"], 0, "client_cancel is not counted as an upstream error")
        self.assertEqual(other["w24h"]["last_request_utc"], "2026-12-06T19:10:00.000Z")
        for name in ("w2h", "w6h", "w24h"):
            self.assertEqual(payload["coverage"][name]["lines"], {"w2h": 2, "w6h": 3, "w24h": 4}[name])
            self.assertEqual([item["machine"] for item in payload["coverage"][name]["blind"]],
                             ["m-b"] if name == "w2h" else [])
            self.assertNotIn("blind_reason", payload["coverage"][name],
                             "a declared fleet is assessed: blind stays a list")
        self.assertGreaterEqual(len(payload["known_biases"]), 8)

    def test_unattributed_and_cwd_tail_lanes_get_their_last_request_stamp(self):
        # agg_hour stores the normalised workspace: a line with no workspace
        # and no cwd_tail lands in the (unknown) bucket, a line with only a
        # cwd_tail lands in its leaf.  requests keeps the raw NULLs, so a
        # stamp read by the label verbatim stays null.  The stamp and errors
        # must find the lane under the same normalisation as the aggregate.
        rows = [
            ledger_line("2026-12-06T21:30:00.000Z", 0, workspace=None, cwd_tail=None,
                        lane="m-a:(unknown)", status="upstream_error", http=500),
            ledger_line("2026-12-06T21:50:00.000Z", 1, workspace=None, cwd_tail=None,
                        lane="m-a:(unknown)"),
            ledger_line("2026-12-06T22:05:00.000Z", 2, workspace=None, cwd_tail="ws-cwd",
                        lane="m-a:ws-cwd"),
            ledger_line("2026-12-06T22:20:00.000Z", 3, machine=None, workspace="ws-n",
                        cwd_tail="ws-n", lane="(none):ws-n"),
        ]
        self.ingest(rows)
        payload = self.build()
        unknown = payload["lanes"]["m-a:(unknown)"]
        self.assertEqual(unknown["w2h"]["requests"], 2)
        self.assertEqual(unknown["w2h"]["last_request_utc"], "2026-12-06T21:50:00.000Z")
        self.assertEqual(unknown["w2h"]["errors"], 1)
        self.assertEqual(payload["lanes"]["m-a:ws-cwd"]["w2h"]["last_request_utc"],
                         "2026-12-06T22:05:00.000Z")
        nameless = payload["lanes"]["(none):ws-n"]
        self.assertEqual(nameless["w2h"]["last_request_utc"], "2026-12-06T22:20:00.000Z")

    def test_blind_is_null_with_a_reason_when_the_store_declares_no_fleet(self):
        self.ingest([ledger_line("2026-12-06T22:10:00.000Z", 0)], fleet=())
        payload = self.build()
        for name in ("w2h", "w6h", "w24h"):
            coverage = payload["coverage"][name]
            self.assertIsNone(coverage["fleet"])
            self.assertIsNone(coverage["blind"], "no fleet declared: blind is not measured, never []")
            self.assertIn("not measured", coverage["blind_reason"])

    def test_a_window_with_no_line_is_unknown_not_zero_lanes(self):
        self.ingest([ledger_line("2026-12-05T22:10:00.000Z", 0)])
        payload = self.build()
        self.assertEqual(payload["lanes"], {}, "the only line is outside all three windows")
        for name in ("w2h", "w6h", "w24h"):
            coverage = payload["coverage"][name]
            self.assertEqual(coverage["lines"], 0)
            self.assertEqual(coverage["first_ts"], None)
            self.assertEqual([item["machine"] for item in coverage["blind"]], ["m-a", "m-b"])
            self.assertIn('not "no traffic"', coverage["blind"][0]["reason"])

    def test_empty_narrow_windows_stay_unknown_for_a_lane_seen_only_in_24h(self):
        self.ingest([ledger_line("2026-12-06T16:10:00.000Z", 0)])
        payload = self.build()
        self.assertEqual(list(payload["lanes"]), ["m-a:ws-a"])
        lane = payload["lanes"]["m-a:ws-a"]
        self.assertEqual(set(lane), {"windows", "w24h"})
        for name in ("w2h", "w6h"):
            self.assertEqual(payload["coverage"][name]["lines"], 0)
            self.assertNotIn(name, lane, "unknown narrow windows must not be fabricated as zero")
        self.assertEqual(lane["w24h"]["requests"], 1)
        self.assertEqual(lane["w24h"]["until"], "2026-12-06T23")

    def test_current_partial_hour_is_excluded_and_exact_midnight_belongs_to_the_next_window(self):
        self.ingest([ledger_line("2026-12-06T22:59:59.999Z", 0)])
        payload = self.build()
        lane = payload["lanes"]["m-a:ws-a"]
        self.assertEqual((lane["w2h"]["requests"], lane["w6h"]["requests"], lane["w24h"]["requests"]), (1, 1, 1))
        # Replace the same fixture ledger and store from scratch, then read a
        # snapshot whose current partial hour contains the only request.
        self.store.close()
        os.unlink(self.db)
        self.store = store_mod.UsageStore(self.db)
        self.ingest([ledger_line("2026-12-07T00:30:00.000Z", 1)])
        later_now = datetime.datetime(2026, 12, 7, 0, 42, tzinfo=datetime.timezone.utc)
        late = export.build_payload(self.db, now=later_now)
        self.assertEqual(late["lanes"], {}, "a request in the current partial hour is not exported yet")

    def test_missing_token_usage_stays_null_and_unknown_dimensions_survive(self):
        self.ingest([ledger_line("2026-12-06T22:10:00.000Z", 0, provider=None, model_served=None,
                                 parser=None, **{"in": None, "out": None})])
        lane = self.build()["lanes"]["m-a:ws-a"]["w2h"]
        self.assertEqual((lane["requests"], lane["input_tokens"], lane["output_tokens"]), (1, None, None))
        self.assertEqual(lane["by_provider"]["unknown"], {"requests": 1, "input_tokens": None, "output_tokens": None})
        self.assertEqual(lane["by_model"]["null"], {"requests": 1, "input_tokens": None, "output_tokens": None})

    def test_an_idle_lane_of_a_read_machine_has_zero_tokens_and_a_blind_one_unknown(self):
        # m-a has a line in the 2 h window and m-b has none: fleet declared or not.
        rows = [
            ledger_line("2026-12-06T16:10:00.000Z", 0),
            ledger_line("2026-12-06T22:10:00.000Z", 1, workspace="busy", cwd_tail="busy"),
            ledger_line("2026-12-06T16:11:00.000Z", 2, machine="m-b", workspace="ws-b", cwd_tail="ws-b"),
        ]
        for fleet in (("m-a", "m-b"), ()):
            self.store.close()
            if os.path.exists(self.db):
                os.unlink(self.db)
            self.store = store_mod.UsageStore(self.db)
            self.ingest(rows, fleet=fleet)
            payload = self.build()
            idle, blind = payload["lanes"]["m-a:ws-a"]["w2h"], payload["lanes"]["m-b:ws-b"]["w2h"]
            self.assertEqual((idle["requests"], idle["input_tokens"], idle["output_tokens"]), (0, 0, 0), fleet)
            self.assertEqual((blind["requests"], blind["input_tokens"], blind["output_tokens"]), (0, None, None), fleet)

    def test_cli_writes_complete_json_and_reports_lane_count(self):
        self.ingest([ledger_line("2026-12-06T22:10:00.000Z", 0)])
        expected = self.build()
        # Inject the clock at main's boundary; the real query, validation and
        # write path still run.  Mocking the shared datetime module would also
        # corrupt usage-query's own hour parser.
        stdout = io.StringIO()
        with contextlib.redirect_stdout(stdout):
            code = export.main(["--db", self.db, "--out", self.out], now=self.now)
        self.assertEqual(code, 0)
        self.assertIn("1 lanes", stdout.getvalue())
        with open(self.out, encoding="utf-8") as stream:
            self.assertEqual(json.load(stream), expected)

    def test_unreachable_output_is_nonzero_names_path_and_preserves_old_file(self):
        self.ingest([ledger_line("2026-12-06T22:10:00.000Z", 0)])
        Path(self.out).write_text('{"old":true}\n', encoding="utf-8")
        missing = os.path.join(self.tmp, "absent", "hub-traffic-latest.json")
        stderr = io.StringIO()
        with contextlib.redirect_stderr(stderr):
            code = export.main(["--db", self.db, "--out", missing])
        self.assertNotEqual(code, 0)
        self.assertIn(missing, stderr.getvalue())
        self.assertEqual(Path(self.out).read_text(encoding="utf-8"), '{"old":true}\n')
        self.assertFalse(os.path.exists(missing))
        self.assertFalse(any(name.endswith(".tmp") for name in os.listdir(os.path.dirname(self.out))))

    def test_failed_replace_preserves_the_previous_export_at_the_same_path(self):
        self.ingest([ledger_line("2026-12-06T22:10:00.000Z", 0)])
        previous = b'{"schema":"previous","complete":true}\n'
        Path(self.out).write_bytes(previous)
        stderr = io.StringIO()
        with mock.patch.object(export.os, "replace", side_effect=OSError("fixture rename refusal")):
            with contextlib.redirect_stderr(stderr):
                code = export.main(["--db", self.db, "--out", self.out])
        self.assertNotEqual(code, 0)
        self.assertIn(self.out, stderr.getvalue())
        self.assertIn("fixture rename refusal", stderr.getvalue())
        self.assertEqual(Path(self.out).read_bytes(), previous)
        self.assertFalse(any(name.endswith(".tmp") for name in os.listdir(os.path.dirname(self.out))))


class SessionMapPins(unittest.TestCase):
    """The optional hub session map (#1769): it names what the store cannot, and nothing else."""

    setUp = ExportPins.setUp
    tearDown = ExportPins.tearDown
    ingest = ExportPins.ingest

    def write_map(self, content):
        path = os.path.join(self.tmp, "session-map.json")
        Path(path).write_text(content if isinstance(content, str) else json.dumps(content), encoding="utf-8")
        return path

    def build_with(self, path, now=None):
        stderr = io.StringIO()
        with contextlib.redirect_stderr(stderr):
            payload = export.build_payload(self.db, now=now or self.now, session_map=path)
        return payload, stderr.getvalue()

    @staticmethod
    def unnamed(ts, i, session, cwd_tail=None, **over):
        return ledger_line(ts, i, workspace=None, cwd_tail=cwd_tail, session8=session, **over)

    @staticmethod
    def counts(payload, window="w2h"):
        return {lane: item[window]["requests"] for lane, item in payload["lanes"].items() if window in item}

    def test_the_map_names_unknown_and_worktree_requests(self):
        self.ingest([
            self.unnamed("2026-12-06T21:10:00.000Z", 0, "aaaaaaaa", status="upstream_error", http=500),
            self.unnamed("2026-12-06T22:50:00.000Z", 1, "bbbbbbbb", "wt-7", provider="mistral",
                         model_served="zai-glm-5-3", parser="anthropic-sse", **{"in": 30, "out": 40}),
        ])
        # `CoursIA-2` matches the worktree pattern, and is a lane: its case says so.
        path = self.write_map({"m-a:aaaaaaaa": {"workspace": "CoursIA"}, "m-a:bbbbbbbb": {"workspace": "CoursIA-2"}})
        payload, err = self.build_with(path)
        self.assertEqual(err, "")
        self.assertEqual(self.counts(payload), {"m-a:CoursIA": 1, "m-a:CoursIA-2": 1})
        first, second = payload["lanes"]["m-a:CoursIA"]["w2h"], payload["lanes"]["m-a:CoursIA-2"]["w2h"]
        self.assertEqual((first["errors"], first["last_request_utc"]), (1, "2026-12-06T21:10:00.000Z"))
        self.assertEqual((second["errors"], second["last_request_utc"]), (0, "2026-12-06T22:50:00.000Z"))
        self.assertEqual(second["by_provider"], {"Mistral": {"requests": 1, "input_tokens": 30, "output_tokens": 40}})
        self.assertEqual(second["by_model"], {"zai-glm-5-3": {"requests": 1, "input_tokens": 30, "output_tokens": 40}})
        self.assertEqual(payload["session_map"], {"status": "read", "sessions": 2, "declared_seats": 0,
                                                  "named_requests": 2, "not_respelled": []})
        self.assertEqual(payload["known_biases"], list(export.KNOWN_BIASES) + [export.SESSION_BIAS])

    def test_what_the_map_cannot_name_stays_as_it_was(self):
        self.ingest([
            self.unnamed("2026-12-06T22:00:00.000Z", 0, "cccccccc", "wt-8"),
            self.unnamed("2026-12-06T22:01:00.000Z", 1, "dddddddd", "wt-9"),
            self.unnamed("2026-12-06T22:02:00.000Z", 2, "eeeeeeee"),
            self.unnamed("2026-12-06T22:03:00.000Z", 3, "ffffffff"),
            self.unnamed("2026-12-06T22:04:00.000Z", 4, "99999999"),
            self.unnamed("2026-12-06T22:05:00.000Z", 5, None),
            self.unnamed("2026-12-06T22:06:00.000Z", 6, "77777777"),
            # A stated workspace keeps its name, whatever the map says of the session.
            ledger_line("2026-12-06T22:07:00.000Z", 7, workspace="ws-a", session8="88888888"),
        ])
        path = self.write_map({
            "m-a:cccccccc": {"workspace": "wt-999"},   # a worktree folder, marked by lane-board
            "m-a:dddddddd": {"workspace": "cs42"},     # a worktree leaf echoed back in lower case
            "m-a:eeeeeeee": {"workspace": ".tmp"},
            "m-a:ffffffff": {"workspace": 7},
            "m-a:99999999": {"workspace": "(root)"},
            "m-a:77777777": {"workspace": "c23"},      # unreadable, marked by lane-board's own list
            "m-a:88888888": {"workspace": "elsewhere"},
        })
        payload, _err = self.build_with(path)
        self.assertEqual(self.counts(payload), {"m-a:(unknown)": 5, "m-a:(worktree)": 2, "m-a:ws-a": 1})
        self.assertEqual(payload["session_map"]["named_requests"], 0)

    def test_a_session_override_of_the_board_applies(self):
        board = _load("lane_board_for_pin", "lane-board.py")
        (machine, session), lane = next(iter(board.SESSION_FOLDS.items()))
        self.ingest([self.unnamed("2026-12-06T22:00:00.000Z", 0, session, "wt-1", machine=machine)])
        payload, _err = self.build_with(self.write_map({machine + ":" + session: {"workspace": "wt-1"}}))
        self.assertEqual(self.counts(payload), {machine + ":" + lane: 1})

    def test_a_lowercase_lane_takes_the_spelling_of_the_map(self):
        self.ingest([
            self.unnamed("2026-12-06T22:00:00.000Z", 0, "11111111", "coursia"),
            self.unnamed("2026-12-06T22:01:00.000Z", 1, "aaaaaaaa"),
            # The map holds two spellings of this one: neither is taken.
            self.unnamed("2026-12-06T22:02:00.000Z", 2, "22222222", "twice"),
        ])
        path = self.write_map({"m-z:aaaaaaaa": {"workspace": "CoursIA"}, "m-a:aaaaaaaa": {"workspace": "coursia"},
                               "m-z:bbbbbbbb": {"workspace": "Twice"}, "m-z:cccccccc": {"workspace": "TWICE"}})
        payload, _err = self.build_with(path)
        self.assertEqual(self.counts(payload), {"m-a:CoursIA": 2, "m-a:twice": 1})

    def test_a_spelling_that_is_already_another_lane_merges_nothing(self):
        # `coursia` from a cwd tail and a stated `CoursIA` are two lanes today.
        # The stated one is older than the 2 h window: the name holds across windows.
        self.ingest([
            ledger_line("2026-12-06T16:10:00.000Z", 0, workspace="CoursIA", cwd_tail="coursia"),
            self.unnamed("2026-12-06T22:00:00.000Z", 1, "11111111", "coursia"),
            self.unnamed("2026-12-06T22:01:00.000Z", 2, "aaaaaaaa"),
        ])
        payload, _err = self.build_with(self.write_map({"m-a:aaaaaaaa": {"workspace": "CoursIA"}}))
        self.assertEqual(self.counts(payload), {"m-a:coursia": 1, "m-a:CoursIA": 1})
        self.assertEqual(self.counts(payload, "w24h"), {"m-a:coursia": 1, "m-a:CoursIA": 2})
        self.assertEqual(payload["session_map"]["not_respelled"], ["m-a:coursia"])

    def test_a_map_that_names_nothing_leaves_every_lane_byte_for_byte(self):
        # With a map read, the windows are re-read from `requests`: the result
        # must be the one usage-query gives from the aggregates.
        rows = [
            ledger_line("2026-12-06T21:00:00.000Z", 0),
            ledger_line("2026-12-06T21:01:00.000Z", 1, provider="mistral", model_served="zai-glm-5-3",
                        parser="anthropic-sse", status="broken"),
            ledger_line("2026-12-06T21:02:00.000Z", 2, status="refused_local", **{"in": None, "out": None}),
            ledger_line("2026-12-06T22:00:00.000Z", 3, machine="m-b", workspace="ws-b", provider=None,
                        model_served=None, parser=None, **{"in": None, "out": None}),
            ledger_line("2026-12-06T22:30:00.000Z", 4, machine=None, workspace="ws-n"),
            self.unnamed("2026-12-06T18:00:00.000Z", 5, "33333333", "wt-12"),
            self.unnamed("2026-12-06T02:00:00.000Z", 6, "44444444", status="client_cancel"),
        ]
        path = os.path.join(self.root, "usage-2026-12-06.ndjson")
        with open(path, "w", encoding="utf-8", newline="\n") as stream:
            stream.write("".join(json.dumps(row, separators=(",", ":")) + "\n" for row in rows))
        self.store.ingest([self.root], fleet=["m-a", "m-b"], fold={"wt-12": "claudish"})
        plain = export.build_payload(self.db, now=self.now)
        payload, _err = self.build_with(self.write_map({"m-q:00000000": {"workspace": "Nowhere"}}))
        self.assertIn("m-a:claudish(wt)", plain["lanes"])
        self.assertEqual(json.dumps(payload["lanes"]), json.dumps(plain["lanes"]))
        self.assertEqual(payload["coverage"], plain["coverage"])

    def test_a_map_that_cannot_serve_is_said_and_changes_no_lane(self):
        self.ingest([self.unnamed("2026-12-06T22:00:00.000Z", 0, "aaaaaaaa"),
                     self.unnamed("2026-12-06T22:01:00.000Z", 1, "11111111", "coursia")])
        plain = export.build_payload(self.db, now=self.now)
        self.assertNotIn("session_map", plain)
        absent = os.path.join(self.tmp, "nowhere.json")
        for path, status in ((absent, "absent"), (self.write_map("{not json"), "unusable"),
                             (self.write_map([]), "unusable"), (self.tmp, "unusable")):
            payload, err = self.build_with(path)
            self.assertEqual(payload.pop("session_map"), {"status": status})
            self.assertIn(path, err)
            self.assertEqual(payload, plain)

    def declare(self, *seats):
        """The seat registry lane-board.py reads, one level above the map's directory."""
        Path(self.tmp, "cron-declared.json").write_text(
            json.dumps({"schema": "cron-declared/1", "seats": {seat: {} for seat in seats}}), encoding="utf-8")

    def write_hub_map(self, content):
        folder = os.path.join(self.tmp, "lane-board")
        os.makedirs(folder, exist_ok=True)
        path = os.path.join(folder, "session-map.json")
        Path(path).write_text(json.dumps(content), encoding="utf-8")
        return path

    def test_a_scratch_folder_of_a_declared_seat_counts_on_the_seat(self):
        # A session of a seat works in <seat>/.tmp/<name>: the ledger writes the
        # leaf, which no worktree pattern matches.
        self.ingest([
            self.unnamed("2026-12-06T22:00:00.000Z", 0, "aaaaaaaa", "31809-pymc"),
            self.unnamed("2026-12-06T22:01:00.000Z", 1, "aaaaaaaa", "c97", status="broken"),
            self.unnamed("2026-12-06T22:02:00.000Z", 2, "aaaaaaaa", "coursia-2"),
            # The folder is itself a declared seat: the request stays there.
            self.unnamed("2026-12-06T22:03:00.000Z", 3, "aaaaaaaa", "roo-extensions"),
            # A stated workspace is never moved.
            ledger_line("2026-12-06T22:04:00.000Z", 4, workspace="notes", session8="aaaaaaaa"),
            # The map names a lane that is no seat: the folder stays.
            self.unnamed("2026-12-06T22:05:00.000Z", 5, "bbbbbbbb", "scratch"),
            # The seat of another machine is not a seat here.
            self.unnamed("2026-12-06T22:06:00.000Z", 6, "cccccccc", "py_34279"),
        ])
        self.declare("m-a:CoursIA-2", "m-a:roo-extensions", "m-b:vllm")
        path = self.write_hub_map({"m-a:aaaaaaaa": {"workspace": "CoursIA-2"}, "m-a:bbbbbbbb": {"workspace": "Elsewhere"},
                                   "m-a:cccccccc": {"workspace": "vllm"}})
        payload, _err = self.build_with(path)
        self.assertEqual(self.counts(payload), {"m-a:CoursIA-2": 3, "m-a:roo-extensions": 1, "m-a:notes": 1,
                                                "m-a:scratch": 1, "m-a:py_34279": 1})
        seat = payload["lanes"]["m-a:CoursIA-2"]["w2h"]
        self.assertEqual((seat["errors"], seat["last_request_utc"], seat["input_tokens"], seat["output_tokens"]),
                         (1, "2026-12-06T22:02:00.000Z", 30, 60))
        self.assertEqual(payload["session_map"]["named_requests"], 3)

    def test_without_the_seat_registry_a_folder_keeps_its_name(self):
        self.ingest([self.unnamed("2026-12-06T22:00:00.000Z", 0, "aaaaaaaa", "31809-pymc")])
        path = self.write_hub_map({"m-a:aaaaaaaa": {"workspace": "CoursIA-2"}})
        for registry in (None, "{not json", json.dumps({"schema": "other", "seats": {"m-a:CoursIA-2": {}}})):
            if registry is not None:
                Path(self.tmp, "cron-declared.json").write_text(registry, encoding="utf-8")
            payload, _err = self.build_with(path)
            self.assertEqual(self.counts(payload), {"m-a:31809-pymc": 1}, registry)

    def test_cli_takes_the_map(self):
        self.ingest([self.unnamed("2026-12-06T22:00:00.000Z", 0, "aaaaaaaa")])
        path = self.write_map({"m-a:aaaaaaaa": {"workspace": "CoursIA"}})
        with contextlib.redirect_stdout(io.StringIO()):
            code = export.main(["--db", self.db, "--out", self.out, "--session-map", path], now=self.now)
        self.assertEqual(code, 0)
        with open(self.out, encoding="utf-8") as stream:
            self.assertEqual(list(json.load(stream)["lanes"]), ["m-a:CoursIA"])


class AtomicityPin(unittest.TestCase):
    def test_reader_never_sees_a_partial_destination(self):
        """Block inside os.replace; the reader must still see all old bytes.

        A direct `out.write_text(...)` mutant never calls os.replace: the
        barrier times out and this pin is RED.  On the implementation the
        temporary write is complete and the old file remains readable.
        """
        import threading
        with tempfile.TemporaryDirectory(prefix="hub-traffic-atomic-") as tmp:
            out = Path(tmp) / "hub-traffic-latest.json"
            old = b'{"schema":"old","complete":true}\n'
            new = {"schema": "hub-traffic/1", "text": "x" * 500000}
            out.write_bytes(old)
            replace_entered = threading.Event()
            release = threading.Event()
            real_replace = os.replace

            def held_replace(src, dst):
                replace_entered.set()
                if not release.wait(5):
                    raise AssertionError("test did not release os.replace")
                return real_replace(src, dst)

            failure = []

            def writer():
                try:
                    export.write_atomic(out, new)
                except Exception as exc:  # surfaced in the test thread
                    failure.append(exc)

            thread = threading.Thread(target=writer)
            with mock.patch.object(export.os, "replace", held_replace):
                thread.start()
                self.assertTrue(replace_entered.wait(2),
                                "no atomic replace was reached: a direct write can expose partial JSON")
                self.assertEqual(out.read_bytes(), old)
                release.set()
                thread.join(5)
            self.assertFalse(thread.is_alive())
            self.assertEqual(failure, [])
            self.assertEqual(json.loads(out.read_text(encoding="utf-8")), new)
            self.assertEqual([p.name for p in Path(tmp).iterdir()], [out.name])


if __name__ == "__main__":
    unittest.main(verbosity=2)
