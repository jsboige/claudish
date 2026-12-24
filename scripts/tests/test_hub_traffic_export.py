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
