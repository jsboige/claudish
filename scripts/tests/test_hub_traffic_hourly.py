#!/usr/bin/env python3
"""Pins for the hourly ingest-then-export pass (#1769 point 3).

Run: python scripts/tests/test_hub_traffic_hourly.py
All ledgers, stores and outputs are fixtures in a temporary directory.
"""
import contextlib
import datetime
import importlib.util
import io
import json
import os
import shutil
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPTS = os.path.dirname(HERE)


def _load(name, filename):
    spec = importlib.util.spec_from_file_location(name, os.path.join(SCRIPTS, filename))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


hourly = _load("hub_traffic_hourly", "hub-traffic-hourly.py")

PREVIOUS = '{"previous": true}\n'


def line(ts, i=0):
    return json.dumps({
        "v": 1, "ts": ts, "ts_req": ts, "instance": "fixture", "req_n": i, "attempt": 0, "final": True,
        "machine": "m-a", "workspace": "ws-a", "cwd_tail": "ws-a", "session8": "12345678",
        "device8": "abcdef12", "entrypoint": "cli", "workload": "interactive", "lane": "m-a:ws-a",
        "inbound_key": "fixture", "subagent": False,
        "model_req": "claude-sonnet-5-5", "role": "sonnet", "provider": "cx", "model_served": "gpt-6.2-sol",
        "parser": "openai-responses-sse", "step": 0, "direction": None,
        "status": "ok", "http": 200, "stop_reason": "end_turn", "closed": True,
        "in": 10, "cache_read": 90, "cache_create": 5, "out": 20, "ttft_ms": 100, "elapsed_ms": 200,
        "relay": "hub",
    }, separators=(",", ":")) + "\n"


class HourlyPins(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="hub-traffic-hourly-pin-")
        self.root = os.path.join(self.tmp, "ledger")
        os.mkdir(self.root)
        self.db = os.path.join(self.tmp, "usage.sqlite")
        self.out = os.path.join(self.tmp, "hub-traffic-latest.json")
        with open(self.out, "w", encoding="utf-8", newline="\n") as stream:
            stream.write(PREVIOUS)
        self.now = datetime.datetime(2026, 12, 7, 0, 12, tzinfo=datetime.timezone.utc)

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def ledger(self, day, *chunks):
        path = os.path.join(self.root, "usage-%s.ndjson" % day)
        with open(path, "a", encoding="utf-8", newline="\n") as stream:
            stream.write("".join(chunks))
        return path

    def run_pass(self, roots=None, now=None):
        err = io.StringIO()
        with contextlib.redirect_stderr(err), contextlib.redirect_stdout(io.StringIO()):
            code = hourly.run(self.db, roots or [self.root], self.out, now=now or self.now)
        return code, err.getvalue()

    def kept(self):
        with open(self.out, encoding="utf-8") as stream:
            return stream.read() == PREVIOUS

    def test_ledger_past_the_hour_writes_the_export_with_its_bound(self):
        self.ledger("2026-12-06", line("2026-12-06T23:30:00.000Z", 0))
        self.ledger("2026-12-07", line("2026-12-07T00:01:00.000Z", 1))
        code, err = self.run_pass()
        self.assertEqual((code, err), (0, ""))
        with open(self.out, encoding="utf-8") as stream:
            payload = json.load(stream)
        self.assertEqual(payload["complete_until"], "2026-12-07T00:00:00Z")
        self.assertNotIn("complete_until_reason", payload)
        self.assertEqual(payload["lanes"]["m-a:ws-a"]["w2h"]["requests"], 1,
                         "the partial hour stays out of the window")

    def test_ledger_that_has_not_moved_past_the_hour_keeps_the_previous_export(self):
        self.ledger("2026-12-06", line("2026-12-06T23:30:00.000Z", 0))
        code, err = self.run_pass()
        self.assertEqual(code, hourly.HOUR_NOT_COMPLETE)
        self.assertIn("HOUR_NOT_COMPLETE", err)
        self.assertIn("no line at or after 2026-12-07T00:00Z", err)
        self.assertTrue(self.kept())

    def test_cursor_behind_the_day_file_keeps_the_previous_export(self):
        # A line still being written: no newline, so the cursor stops before it.
        self.ledger("2026-12-06", line("2026-12-06T23:30:00.000Z", 0),
                    line("2026-12-06T23:59:59.000Z", 1).rstrip("\n"))
        self.ledger("2026-12-07", line("2026-12-07T00:01:00.000Z", 2))
        code, err = self.run_pass()
        self.assertEqual(code, hourly.HOUR_NOT_COMPLETE)
        self.assertIn("is behind", err)
        self.assertTrue(self.kept())

    def test_no_file_for_the_day_of_the_hour_is_unknown_not_quiet(self):
        self.ledger("2026-12-07", line("2026-12-07T00:01:00.000Z", 0))
        code, err = self.run_pass()
        self.assertEqual(code, hourly.HOUR_NOT_COMPLETE)
        self.assertIn("no ledger file of 2026-12-06", err)
        self.assertTrue(self.kept())

    def test_every_declared_root_must_have_moved_on(self):
        other = os.path.join(self.tmp, "other")
        os.mkdir(other)
        with open(os.path.join(other, "usage-2026-12-06.ndjson"), "w", encoding="utf-8", newline="\n") as stream:
            stream.write(line("2026-12-06T22:00:00.000Z", 9))
        self.ledger("2026-12-06", line("2026-12-06T23:30:00.000Z", 0))
        self.ledger("2026-12-07", line("2026-12-07T00:01:00.000Z", 1))
        code, err = self.run_pass(roots=[self.root, other])
        self.assertEqual(code, hourly.HOUR_NOT_COMPLETE)
        self.assertIn(other, err)
        self.assertTrue(self.kept())

    def test_missing_root_is_an_incomplete_ingestion(self):
        code, err = self.run_pass(roots=[os.path.join(self.tmp, "absent")])
        self.assertEqual(code, hourly.INGEST_INCOMPLETE)
        self.assertIn("INGEST_INCOMPLETE", err)
        self.assertTrue(self.kept())

    def test_the_pass_hands_the_session_map_to_the_export(self):
        unnamed = json.loads(line("2026-12-06T23:30:00.000Z", 0))
        unnamed.update(workspace=None, cwd_tail=None)
        self.ledger("2026-12-06", json.dumps(unnamed) + "\n")
        self.ledger("2026-12-07", line("2026-12-07T00:01:00.000Z", 1))
        session_map = os.path.join(self.tmp, "session-map.json")
        with open(session_map, "w", encoding="utf-8") as stream:
            json.dump({"m-a:12345678": {"workspace": "CoursIA"}}, stream)
        with contextlib.redirect_stdout(io.StringIO()):
            code = hourly.main(["--db", self.db, "--dir", self.root, "--out", self.out,
                                "--session-map", session_map], now=self.now)
        self.assertEqual(code, 0)
        with open(self.out, encoding="utf-8") as stream:
            self.assertEqual(list(json.load(stream)["lanes"]), ["m-a:CoursIA"])

    def counts(self):
        store = hourly.usage_store.UsageStore(self.db)
        try:
            ok, lines = store.check()
            self.assertTrue(ok, lines)
            return {
                "facts": store.conn.execute("SELECT COUNT(*) FROM requests").fetchone()[0],
                "in_hours": store.conn.execute("SELECT SUM(n) FROM agg_hour").fetchone()[0],
                "in_sessions": store.conn.execute("SELECT SUM(n) FROM sessions").fetchone()[0],
                "parse_errors": store.conn.execute("SELECT COUNT(*) FROM parse_errors").fetchone()[0],
                "oldest": store.conn.execute("SELECT MIN(hour) FROM coverage").fetchone()[0],
            }
        finally:
            store.close()

    def aged_ledger(self):
        self.ledger("2026-12-01", line("2026-12-01T10:00:00.000Z", 0), "not a ledger line\n")
        self.ledger("2026-12-06", line("2026-12-06T23:30:00.000Z", 1))
        self.ledger("2026-12-07", line("2026-12-07T00:01:00.000Z", 2))

    def test_without_retention_the_store_keeps_every_fact(self):
        self.aged_ledger()
        self.assertEqual(self.run_pass(), (0, ""))
        self.assertEqual(self.counts(), {"facts": 3, "in_hours": 3, "in_sessions": 3,
                                         "parse_errors": 1, "oldest": "2026-12-01T10"})

    def test_retention_drops_old_facts_and_the_aggregates_follow(self):
        self.aged_ledger()
        with contextlib.redirect_stdout(io.StringIO()) as out:
            code = hourly.main(["--db", self.db, "--dir", self.root, "--out", self.out,
                                "--retain-days", "2"], now=self.now)
        self.assertEqual(code, 0)
        self.assertIn("retention dropped 1 fact(s) older than 2 day(s)", out.getvalue())
        self.assertEqual(self.counts(), {"facts": 2, "in_hours": 2, "in_sessions": 2,
                                         "parse_errors": 0, "oldest": "2026-12-06T23"})
        with open(self.out, encoding="utf-8") as stream:
            self.assertEqual(json.load(stream)["lanes"]["m-a:ws-a"]["w2h"]["requests"], 1)

    def test_retention_cuts_at_a_utc_day_start(self):
        self.ledger("2026-12-05", line("2026-12-05T00:00:00.000Z", 0))
        self.ledger("2026-12-06", line("2026-12-06T23:30:00.000Z", 1))
        self.ledger("2026-12-07", line("2026-12-07T00:01:00.000Z", 2))
        with contextlib.redirect_stdout(io.StringIO()):
            code = hourly.main(["--db", self.db, "--dir", self.root, "--out", self.out,
                                "--retain-days", "2"], now=self.now)
        self.assertEqual(code, 0)
        self.assertEqual(self.counts()["facts"], 3, "the whole first day is kept")

    def test_an_error_with_no_hour_is_not_aged_out(self):
        self.ledger("2026-12-02", "not a ledger line\n")       # no readable line: no hour at all
        self.ledger("2026-12-06", line("2026-12-06T23:30:00.000Z", 1))
        self.ledger("2026-12-07", line("2026-12-07T00:01:00.000Z", 2))
        with contextlib.redirect_stdout(io.StringIO()):
            code = hourly.main(["--db", self.db, "--dir", self.root, "--out", self.out,
                                "--retain-days", "2"], now=self.now)
        self.assertEqual(code, 0)
        self.assertEqual(self.counts()["parse_errors"], 1)

    def test_a_negative_retention_is_refused(self):
        with contextlib.redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
            hourly.main(["--db", self.db, "--dir", self.root, "--out", self.out,
                         "--retain-days", "-1"], now=self.now)
        self.assertTrue(self.kept())

    def test_export_alone_says_it_did_not_measure(self):
        self.ledger("2026-12-06", line("2026-12-06T23:30:00.000Z", 0))
        store = hourly.usage_store.UsageStore(self.db)
        try:
            store.ingest([self.root])
        finally:
            store.close()
        payload = hourly.export.build_payload(self.db, now=self.now)
        self.assertIsNone(payload["complete_until"])
        self.assertIn("not measured", payload["complete_until_reason"])


if __name__ == "__main__":
    unittest.main()
