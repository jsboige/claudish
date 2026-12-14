#!/usr/bin/env python3
"""The hold probe's pure parts, its parsers and its loopback behaviour -- no traffic to any entry.

The instrument's HTTP legs are exercised against servers this file starts on 127.0.0.1: that is
the only network the tests touch (the probe's own rule: nothing to the entry from a test).

The platform splits are pinned, not skipped quietly: everything that needs kernel32/ntdll/iphlpapi/
pdh runs on Windows only, and on the other platforms the test asserts that the module IMPORTS and
that the lazy loader raises -- an eager load at import would take the whole reader suite down in
the ubuntu CI job.

Run: python scripts/tests/test_iis49_hold_probe.py
"""
import argparse
import csv
import io
import json
import os
import socket
import ssl
import sys
import tempfile
import threading
import time
import unittest

_HERE = os.path.dirname(os.path.abspath(__file__))
_ROOT = os.path.dirname(os.path.dirname(_HERE))
_SCRIPTS = os.path.join(_ROOT, "scripts", "diagnostic", "iis49")
sys.path.insert(0, _SCRIPTS)

import cap_test  # noqa: E402
import hold_probe as hp  # noqa: E402
import probe_analysis as pa  # noqa: E402
import probe_shape as ps  # noqa: E402
import w3wp_census  # noqa: E402

IS_WIN = sys.platform == "win32"

NETSH_FR = (
    "Nom de la file d’attente de demandes : models.myia.io\n"
    "    Demandes actives : 9\n"
    "    Demandes en file d’attente : 0\n"
    "    Demandes arrivées : 32992\n"
    "    Demandes rejetées : 0\n"
    "    Nombre de processus actifs attachés : 1\n"
    "        ID: 5444, image: <?>\n"
    "        Services: WAS, W3SVC\n"
    "        Service balisé : WAS\n"
    "    PROCESSUS:\n"
    "        ID: 11600, image: <?>\n"
    "        Nom de la file d’attente de demandes : models.myia.io\n"
    "            Nombre d’URL inscrites : 2\n"
    "            URL inscrites :\n"
    "                HTTPS://MODELS.MYIA.IO:443/\n"
    "                HTTP://MODELS.MYIA.IO:80/\n"
    "Nom de la file d’attente de demandes : other.myia.io\n"
    "    Demandes actives : 0\n"
    "    Demandes en file d’attente : 0\n"
    "    Demandes arrivées : 7\n"
    "    Demandes rejetées : 0\n")
NETSH_EN = (
    "Request queue name: models.myia.io\n"
    "    Active requests: 4\n"
    "    Queued requests: 2\n"
    "    Arrived requests: 100\n"
    "    Rejected requests: 1\n"
    "    Process:\n"
    "        ID: 555, image: <?>\n")


# ---------- a loopback server with a scripted answer per request ----------
def _read_request(c):
    head = b""
    while b"\r\n\r\n" not in head and len(head) < 65536:
        chunk = c.recv(4096)
        if not chunk:
            return False
        head += chunk
    return b"\r\n\r\n" in head


class Loop:
    """Answers each request with the next scripted action: ok | chunked | close_header | eof | drop."""

    def __init__(self, actions=()):
        self.actions = list(actions)
        self.seen = []                       # (connection number, action)
        self.conns = 0
        self._stop = threading.Event()
        self.srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        self.srv.bind(("127.0.0.1", 0))
        self.srv.listen(8)
        self.srv.settimeout(0.2)
        self.port = self.srv.getsockname()[1]
        self.t = threading.Thread(target=self._run, daemon=True)
        self.t.start()

    def _answer(self, c, act):
        """-> True when the server must close the connection."""
        if act == "ok":
            c.sendall(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok")
            return False
        if act == "chunked":
            c.sendall(b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n2\r\nok\r\n0\r\n\r\n")
            return False
        if act == "close_header":
            c.sendall(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok")
            return True
        if act == "eof":
            c.sendall(b"HTTP/1.1 200 OK\r\n\r\nok")
            return True
        return True                          # drop: no answer at all

    def _run(self):
        while not self._stop.is_set():
            try:
                c, _ = self.srv.accept()
            except socket.timeout:
                continue
            except OSError:
                break
            self.conns += 1
            with c:
                c.settimeout(5.0)
                while not self._stop.is_set():
                    try:
                        if not _read_request(c):
                            break
                        act = self.actions.pop(0) if self.actions else "ok"
                        self.seen.append((self.conns, act))
                        if self._answer(c, act):
                            break
                    except OSError:
                        break

    def close(self):
        self._stop.set()
        try:
            self.srv.close()
        except OSError:
            pass
        self.t.join(timeout=2.0)


class ArgTests(unittest.TestCase):
    def test_the_run_bounds(self):
        self.assertEqual(hp.validate_args(600, 5, 30, 12), [])
        self.assertEqual(hp.validate_args(10800, 5, 30, 12), [])
        self.assertTrue(hp.validate_args(0, 5, 30, 12))
        self.assertTrue(hp.validate_args(10800.5, 5, 30, 12))
        self.assertTrue(hp.validate_args(600, 0.5, 30, 12))
        self.assertTrue(hp.validate_args(600, 5, 3, 12))
        self.assertEqual(hp.validate_args(600, 5, 5, 12), [])

    def test_a_bound_must_be_a_number(self):
        """NaN compares False to every range check: refused by name, never admitted as unpaced."""
        nan = float("nan")
        for args in ((600, nan, 30, 12), (nan, 5, 30, 12), (600, 5, nan, 12), (600, 5, 30, nan)):
            got = hp.validate_args(*args)
            self.assertEqual(len(got), 1, (args, got))
            self.assertIn("must be a finite number", got[0])

    def test_main_refuses_a_control_cadence_below_one(self):
        """--ctl-every 0 would divide by zero in the control thread, mid-run: refused at the door."""
        argv = ["prog", "--out", tempfile.gettempdir(), "--ctl-every", "0"]
        old, sys.argv = sys.argv, argv
        try:
            with self.assertRaises(SystemExit):
                with _silent_stderr():
                    hp.main()
        finally:
            sys.argv = old

    def test_the_control_delay_must_exceed_the_slow_threshold(self):
        self.assertTrue(hp.validate_args(600, 5, 30, 9))
        self.assertTrue(hp.validate_args(600, 5, 30, 8.9))
        self.assertEqual(hp.validate_args(600, 5, 30, 9.001), [])

    def test_host_port_parsing(self):
        self.assertEqual(hp.parse_hp("127.0.0.1:18182"), ("127.0.0.1", 18182))
        self.assertEqual(hp.parse_hp("models.myia.io:443"), ("models.myia.io", 443))
        for bad in ("abc", ":80", "h:", "h:x", ""):
            with self.assertRaises(ValueError):
                hp.parse_hp(bad)

    def test_configure_rebuilds_the_request(self):
        try:
            hp.configure("other.test", ("127.0.0.1", 9), ("127.0.0.1", 8))
            self.assertIn(b"Host: other.test", hp.REQ)
            self.assertEqual(hp.PIPE, ("127.0.0.1", 9))
            self.assertEqual(hp.IIS, ("127.0.0.1", 8))
            self.assertEqual(hp.pool_suffix(), "_other.test")
        finally:
            hp.configure("models.myia.io", ("127.0.0.1", 18182), ("127.0.0.1", 443))


class QueueParseTests(unittest.TestCase):
    def test_the_french_capture_parses_into_its_queue_and_its_url_group(self):
        blocks = hp.parse_queues(NETSH_FR)
        self.assertEqual(len(blocks), 3)            # 2 queues; the first is split at its nested name line
        first = blocks[0]
        self.assertEqual(first["name"], "models.myia.io")
        self.assertEqual((first["active"], first["queued"], first["arrived"], first["rejected"]),
                         ("9", "0", "32992", "0"))
        self.assertEqual((first["attached"], first["worker"]), ("5444", "11600"))
        self.assertEqual(blocks[1]["urls"], ["HTTPS://MODELS.MYIA.IO:443/", "HTTP://MODELS.MYIA.IO:80/"])

    def test_site_queue_keeps_the_block_that_carries_the_counts(self):
        got = hp.site_queue(hp.parse_queues(NETSH_FR), "models.myia.io")
        self.assertEqual(len(got), 1)
        self.assertEqual((got[0]["active"], got[0]["worker"]), ("9", "11600"))

    def test_site_queue_matches_no_other_site(self):
        self.assertEqual(hp.site_queue(hp.parse_queues(NETSH_FR), "absent.myia.io"), [])

    def test_the_english_spelling_parses_too(self):
        blocks = hp.parse_queues(NETSH_EN)
        self.assertEqual((blocks[0]["active"], blocks[0]["queued"], blocks[0]["arrived"],
                          blocks[0]["rejected"]), ("4", "2", "100", "1"))
        self.assertEqual(blocks[0]["worker"], "555")

    def test_norm_folds_accents_and_typographic_apostrophes(self):
        self.assertEqual(hp._norm("  Demandes en file d’attente "), "demandes en file d'attente")
        self.assertEqual(hp._norm("Arrivées"), "arrivees")

    def test_a_cp1252_byte_does_not_take_the_reader_down(self):
        self.assertEqual(hp.decode_out(b"caf\xe9"), "café")
        self.assertEqual(hp.decode_out(b"ok: 1"), "ok: 1")


def leg_row(**kw):
    r = {k: "" for k in hp.FIELDS}
    r.update(leg="iis", slot=0, late_ms=0.0, t_start="x", t_end="y", t_start_s=0.0, t_end_s=1.0,
             total_ms=100.0, connect_ms=1.0, tls_ms=0.0, ttfb_ms=1.0, status="200", err="", bytes=2,
             reused=0, fail_ms="", gen=1)
    r.update(kw)
    return r


class SeriesTests(unittest.TestCase):
    def test_pct_is_a_ceil_percentile(self):
        self.assertIsNone(hp.pct([], 0.5))
        self.assertEqual(hp.pct([1, 2, 3, 4], 0.5), 2)
        self.assertEqual(hp.pct([1, 2, 3, 4], 0.99), 4)
        self.assertEqual(hp.pct([5], 0.0), 5)

    def test_windows_merge_within_the_gap_and_only_above_the_threshold(self):
        rows = [leg_row(t_start_s=0.0, t_end_s=10.0, total_ms=12000.0),
                leg_row(t_start_s=20.0, t_end_s=30.0, total_ms=20000.0, err="read:EOFError"),
                leg_row(t_start_s=40.0, t_end_s=41.0, total_ms=9000.0)]
        merged = hp.windows(rows)
        self.assertEqual(len(merged), 1)
        self.assertEqual((merged[0]["n"], merged[0]["max_ms"], merged[0]["n_err"]), (2, 20000.0, 1))
        split = hp.windows(rows, gap_s=2.0)
        self.assertEqual([w["n"] for w in split], [1, 1])

    def test_stats_separates_an_error_with_an_answer_from_one_without(self):
        rows = [leg_row(), leg_row(status="", err="read:EOFError"),
                leg_row(err="send-read:TimeoutError")]
        s = hp.stats(rows)
        self.assertEqual((s["n"], s["n_answered"], s["n_err"], s["n_unanswered"]), (3, 2, 2, 1))
        self.assertEqual(s["status"], {"200": 2, "": 1})      # the empty key: unanswered
        self.assertEqual(s["over_9s"], 0)

    def test_col_summarises_the_numbers_only(self):
        self.assertEqual(hp.col([], "x"), {"n": 0, "mean": None, "min": None, "p95": None, "max": None})
        got = hp.col([{"x": 1.0}, {"x": 2.0}, {"x": 3.0}, {"x": ""}], "x")
        self.assertEqual((got["n"], got["mean"], got["min"], got["max"]), (3, 2.0, 1.0, 3.0))


class KeepAliveTests(unittest.TestCase):
    def setUp(self):
        self.srv = Loop()

    def tearDown(self):
        self.srv.close()

    def _leg(self):
        leg = hp.KeepAliveLeg("ka5", "127.0.0.1", self.srv.port)
        self.addCleanup(leg.close)                  # a leg the test is done with leaves no open socket
        return leg

    def test_a_kept_socket_carries_the_next_request(self):
        self.srv.actions = ["ok", "ok"]
        leg = self._leg()
        r1 = leg.sample(0, time.perf_counter())
        r2 = leg.sample(1, time.perf_counter())
        self.assertEqual((r1["status"], r1["reused"], r1["gen"]), ("200", 0, 1))
        self.assertEqual((r2["status"], r2["reused"], r2["gen"]), ("200", 1, 1))
        self.assertEqual(len(self.srv.seen), 2)
        self.assertEqual(self.srv.conns, 1)

    def test_a_chunked_answer_is_read_whole_and_the_socket_kept(self):
        self.srv.actions = ["chunked", "ok"]
        leg = self._leg()
        r1 = leg.sample(0, time.perf_counter())
        r2 = leg.sample(1, time.perf_counter())
        self.assertEqual((r1["status"], r1["bytes"], r1["err"]), ("200", 0, ""))
        self.assertEqual((r2["status"], r2["reused"], r2["gen"]), ("200", 1, 1))

    def test_an_eof_delimited_answer_ends_the_connection(self):
        self.srv.actions = ["eof", "ok"]
        leg = self._leg()
        r1 = leg.sample(0, time.perf_counter())
        r2 = leg.sample(1, time.perf_counter())
        self.assertEqual(r1["status"], "200")
        self.assertEqual((r2["reused"], r2["gen"]), (0, 2))

    def test_a_connection_close_header_reopens_next_time(self):
        self.srv.actions = ["close_header", "ok"]
        leg = self._leg()
        r1 = leg.sample(0, time.perf_counter())
        r2 = leg.sample(1, time.perf_counter())
        self.assertEqual(r1["status"], "200")
        self.assertEqual((r2["reused"], r2["gen"], r2["status"]), (0, 2, "200"))
        self.assertEqual(self.srv.conns, 2)

    def test_one_failure_on_the_kept_socket_is_retried_once_and_the_failure_is_kept(self):
        self.srv.actions = ["ok", "drop", "ok"]
        leg = self._leg()
        leg.sample(0, time.perf_counter())
        r2 = leg.sample(1, time.perf_counter())
        self.assertEqual(r2["status"], "200")
        self.assertIn("EOFError", r2["err"])
        self.assertIsInstance(r2["fail_ms"], float)
        self.assertEqual(r2["reused"], 1)
        self.assertEqual(len(self.srv.seen), 3, "the retry is ONE new connection")
        self.assertEqual(self.srv.conns, 2)

    def test_two_failures_in_a_row_are_reported_not_retried_again(self):
        self.srv.actions = ["ok", "drop", "drop"]
        leg = self._leg()
        leg.sample(0, time.perf_counter())
        r2 = leg.sample(1, time.perf_counter())
        self.assertEqual(r2["status"], "")
        self.assertIn("|", r2["err"])
        self.assertEqual(len(self.srv.seen), 3, "a second retry would be a third request")


class FreshTests(unittest.TestCase):
    def setUp(self):
        self.srv = Loop()

    def tearDown(self):
        self.srv.close()

    def test_one_fresh_connection_one_answer(self):
        ctx = ssl.create_default_context()
        r = hp.sample_fresh("ctl", 0, time.perf_counter(), "127.0.0.1", self.srv.port, False, ctx)
        self.assertEqual((r["status"], r["err"], r["bytes"]), ("200", "", 2))
        self.assertIsInstance(r["total_ms"], float)
        self.assertIsInstance(r["connect_ms"], float)

    def test_a_server_that_closes_without_answering_is_recorded_not_raised(self):
        self.srv.actions = ["drop"]
        ctx = ssl.create_default_context()
        r = hp.sample_fresh("ctl", 0, time.perf_counter(), "127.0.0.1", self.srv.port, False, ctx)
        self.assertEqual(r["status"], "")
        self.assertTrue(r["err"].startswith("read:"), r["err"])

    def test_the_control_server_injects_a_slow_answer_then_a_close(self):
        state = {"n": 0, "injected_slow": 0, "injected_err": 0, "every": 1, "close_mod": 2,
                 "delay_s": 0.05, "port": 0}
        stop = threading.Event()
        t = threading.Thread(target=hp.control_server, args=(state, stop), daemon=True)
        t.start()
        try:
            deadline = time.time() + 5.0
            while state["port"] == 0 and time.time() < deadline:
                time.sleep(0.01)
            self.assertNotEqual(state["port"], 0)
            ctx = ssl.create_default_context()
            r1 = hp.sample_fresh("ctl", 0, time.perf_counter(), "127.0.0.1", state["port"], False, ctx)
            r2 = hp.sample_fresh("ctl", 1, time.perf_counter(), "127.0.0.1", state["port"], False, ctx)
        finally:
            stop.set()
            t.join(timeout=2.0)
        self.assertEqual(r1["status"], "200")
        self.assertGreaterEqual(r1["total_ms"], 40.0)
        self.assertEqual(r2["status"], "")
        self.assertEqual((state["injected_slow"], state["injected_err"]), (1, 1))

    def test_inject_pattern(self):
        state = {"n": 0, "injected_slow": 0, "injected_err": 0, "every": 3, "close_mod": 2, "delay_s": 0}
        self.assertEqual([hp.inject(state) for _ in range(6)],
                         ["", "", "slow", "", "", "close"])
        self.assertEqual((state["injected_slow"], state["injected_err"]), (1, 1))


class RecorderTests(unittest.TestCase):
    def test_every_row_is_on_disk_as_soon_as_it_is_recorded(self):
        """A three-hour run is read while it goes (interim summary, a tail): no row waits in a buffer."""
        with tempfile.TemporaryDirectory() as td:
            path = os.path.join(td, "legs.csv")
            rec = hp.Recorder(path, hp.FIELDS)
            try:
                for k in range(3):
                    start = time.perf_counter()
                    r = hp.blank("iis", k, start)
                    r["total_ms"] = 1.0
                    rec.add(hp.finish(r, start))
                with open(path, encoding="utf-8") as f:        # read while the recorder is still open
                    rows = list(csv.DictReader(f))
            finally:
                rec.close()
        self.assertEqual(len(rows), len(rec.rows), "a recorded row is not yet on disk")
        self.assertEqual(len(rows), 3)


class LegLoopTests(unittest.TestCase):
    def test_a_reading_that_overruns_its_slot_is_counted_as_missed(self):
        hp.STOP.clear()
        with tempfile.TemporaryDirectory() as td:
            rec = hp.Recorder(os.path.join(td, "legs.csv"), hp.FIELDS)

            def slow_fn(k, target):
                start = time.perf_counter()
                time.sleep(0.3)
                r = hp.blank("ka5", k, target)
                r["total_ms"] = 1.0
                return hp.finish(r, start)

            try:
                hp.leg_loop("ka5", slow_fn, time.perf_counter(), 0.5, 0.1, rec)
            finally:
                hp.STOP.set()
                rec.close()
            with open(os.path.join(td, "legs.csv"), encoding="utf-8") as f:
                rows = list(csv.DictReader(f))
        self.assertGreaterEqual(len(rec.rows), 2)
        self.assertGreaterEqual(rec.missed["ka5"], 2, "the overrun was not counted as a missed slot")
        self.assertEqual(len(rows), len(rec.rows), "the recorder did not flush every row")


class SummaryTests(unittest.TestCase):
    def test_write_summary_replaces_atomically(self):
        with tempfile.TemporaryDirectory() as td:
            hp.write_summary(td, {"a": 1})
            with open(os.path.join(td, "summary.json"), encoding="utf-8") as f:
                self.assertEqual(json.load(f), {"a": 1})
            self.assertFalse(os.path.exists(os.path.join(td, "summary.json.tmp")))

    def test_build_summary_counts_what_the_controls_injected(self):
        rows = [leg_row(leg="iis", total_ms=12000.0),
                leg_row(leg="ctl", status="200", total_ms=12000.0),
                leg_row(leg="ctl", status="", err="read:EOFError")]
        rec, rec_s = io_object(), io_object()
        rec.rows, rec.missed = rows, {"ka5": 3}
        rec_s.rows = []
        args = argparse.Namespace(duration_s=600.0, interval_s=5.0, ka_idle_s=30.0, busy_ctl_s=45.0)
        states = {n: {"injected_slow": 1, "injected_err": 1} for n in ("ctl", "ka5_ctl", "ka30_ctl")}
        s = hp.build_summary(rec, rec_s, args, states, {"pid": 4242})
        self.assertEqual(s["legs"]["iis"]["n"], 1)
        self.assertEqual(s["legs"]["iis"]["over_9s"], 1)
        self.assertEqual(s["controls"]["ctl"]["found_slow"], 1)
        self.assertEqual(s["controls"]["ctl"]["found_err"], 1)
        self.assertEqual(s["controls"]["busy_child"]["pid"], 4242)
        self.assertEqual(s["missed_slots"], {"ka5": 3})


def io_object():
    class O:
        pass
    return O()


def sys_row(**kw):
    r = {k: "" for k in hp.FIELDS_S}
    r.update(t_s=100.0, dt_s=5.0, arr_pool="1", err="")
    r.update(kw)
    return r


class ProbeShapeTests(unittest.TestCase):
    def _dir(self, td):
        with open(os.path.join(td, "legs-20261213T000000Z.csv"), "w", encoding="ascii", newline="\n") as f:
            f.write("leg,slot\nka5,0\nka5,1\n")
        with open(os.path.join(td, "sys-20261213T000000Z.csv"), "w", encoding="ascii", newline="\n") as f:
            f.write("t,t_s\nx,1.0\n")
        return td

    def test_shape_describes_every_csv(self):
        with tempfile.TemporaryDirectory() as td:
            lines = ps.shape(self._dir(td))
        text = "\n".join(lines)
        self.assertIn("== legs-20261213T000000Z.csv: rows=2 cols=2", text)
        self.assertIn("HEADER: leg | slot", text)

    def test_main_refuses_a_directory_without_csv(self):
        with tempfile.TemporaryDirectory() as td:
            with _silent_stderr():
                rc = ps.main(["prog", td])
        self.assertEqual(rc, 2)

    def test_main_measures_a_probe_directory(self):
        with tempfile.TemporaryDirectory() as td:
            with _silent_stdout() as buf:
                rc = ps.main(["prog", self._dir(td)])
        self.assertEqual(rc, 0)
        self.assertIn("legs-20261213T000000Z.csv", buf.getvalue())


class ProbeAnalysisTests(unittest.TestCase):
    def _write(self, td):
        legs = os.path.join(td, "legs-20261213T000000Z.csv")
        rows = [leg_row(leg="iis", t_start_s=100.0, t_end_s=110.0, total_ms=12000.0),
                leg_row(leg="iis", slot=1, t_start_s=200.0, t_end_s=210.0, total_ms=30000.0),
                leg_row(leg="pipe", slot=0, t_start_s=105.0, t_end_s=113.0, total_ms=12000.0),
                leg_row(leg="pipe", slot=1, t_start_s=203.0, t_end_s=203.1, total_ms=50.0)]
        with open(legs, "w", encoding="utf-8", newline="") as f:
            w = csv.DictWriter(f, fieldnames=list(hp.FIELDS))
            w.writeheader()
            for r in rows:
                w.writerow(r)
        sysp = os.path.join(td, "sys-20261213T000000Z.csv")
        with open(sysp, "w", encoding="utf-8", newline="") as f:
            w = csv.DictWriter(f, fieldnames=list(hp.FIELDS_S))
            w.writeheader()
            w.writerow(sys_row(t_s=150.0))
            w.writerow(sys_row(t_s=205.0, arr_pool="10"))
        return legs, sysp

    def test_a_window_is_partagee_when_another_leg_is_slow_inside_it(self):
        with tempfile.TemporaryDirectory() as td:
            legs, sysp = self._write(td)
            rows, srows = pa.load_legs(legs), pa.load_sys(sysp)
            text = "\n".join(pa.report(rows, srows))
        self.assertIn("class=PARTAGEE", text)
        self.assertIn("class=IIS-SEUL", text)
        self.assertIn("== IIS-SEUL windows: 1", text)
        self.assertIn("W01", text)
        self.assertIn("W02", text)

    def test_the_window_reader_merges_by_gap(self):
        rows = [leg_row(leg="iis", t_start_s=0.0, t_end_s=5.0, total_ms=12000.0),
                leg_row(leg="iis", t_start_s=10.0, t_end_s=15.0, total_ms=12000.0)]
        self.assertEqual(len(pa.windows(rows)), 1)
        self.assertEqual(len(pa.windows(rows, gap_s=2.0)), 2)

    def test_main_refuses_when_it_cannot_choose_the_files(self):
        with tempfile.TemporaryDirectory() as td:
            legs, sysp = self._write(td)
            with open(os.path.join(td, "legs-20261213T000001Z.csv"), "w", encoding="utf-8") as f:
                f.write("leg\n")
            with _silent_stderr():
                rc = pa.main(["prog", td])
        self.assertEqual(rc, 2)

    def test_main_analyses_one_run(self):
        with tempfile.TemporaryDirectory() as td:
            self._write(td)
            with _silent_stdout() as buf:
                rc = pa.main(["prog", td])
        self.assertEqual(rc, 0)
        self.assertIn("RUN start=", buf.getvalue())


class _silent_stdout:
    def __enter__(self):
        self._old = sys.stdout
        self._buf = io.StringIO()
        sys.stdout = self._buf
        return self._buf

    def __exit__(self, *exc):
        sys.stdout = self._old
        return False


class _silent_stderr:
    def __enter__(self):
        self._old = sys.stderr
        sys.stderr = io.StringIO()
        return sys.stderr

    def __exit__(self, *exc):
        sys.stderr = self._old
        return False


class CensusReadingTests(unittest.TestCase):
    def test_a_seat_without_a_worker_pool_is_a_reading(self):
        """No w3wp.exe: the wildcard counter answers no instance -- the census states zero, exit 0."""
        code = -0x7ffff82d                       # PDH_CSTATUS_NO_COUNTER, measured on a seat without IIS
        lines = w3wp_census.no_pool_reading(0, 5.0, code)
        self.assertTrue(lines[0].startswith("w3wp processes=0  pdh instances=0"), lines[0])
        self.assertIn("pdh array error %#x" % code, lines[0])
        self.assertEqual(lines[1], w3wp_census.COLUMNS)
        self.assertEqual(lines[2], "active_total=0")


@unittest.skipUnless(IS_WIN, "kernel32 / ntdll / iphlpapi / pdh are Windows only")
class WindowsOnlyTests(unittest.TestCase):
    def test_the_four_libraries_load_once(self):
        libs = hp.load()
        self.assertEqual(sorted(libs), ["iphlp", "k32", "ntdll", "pdh"])
        self.assertIs(hp.load(), libs)

    def test_the_snapshot_sees_this_process(self):
        me = hp.spi_snapshot().get(os.getpid())
        self.assertIsNotNone(me)
        self.assertIn("python", me["name"].lower())
        self.assertIsInstance(me["cpu_s"], float)

    def test_the_tcp_table_is_a_list_of_rows(self):
        rows = hp.tcp_rows()
        self.assertIsInstance(rows, list)
        for st, lp, rp, pid in rows[:20]:
            self.assertIsInstance((st, lp, rp, pid), tuple)
            self.assertIsInstance(pid, int)

    def test_system_times_include_idle_in_kernel(self):
        idle, kernel, user = hp.system_times()
        self.assertGreaterEqual(kernel, idle)
        self.assertGreater(user, 0.0)

    def test_the_layout_check_agrees_with_the_probe_reader(self):
        got = cap_test.layout_check()
        self.assertTrue(got["ok"], got)
        self.assertTrue(got["counts_equal"] and got["name_equal"], got)
        # CPU times are recounted at the system tick (15.625 ms on this seat) and the handle is read
        # after the snapshot: the gap is a tick or two, while a wrong unit or offset is off by orders.
        self.assertLessEqual(got["cap_delta_s"], 0.032, got)
        self.assertLessEqual(got["probe_delta_s"], 0.032, got)
        self.assertTrue(got["ws_near_handle"], got)
        self.assertTrue(got["ws_follows_trim"], got)
        # the trim was real for the handle's own reading, and the readers followed it
        self.assertLess(got["ws_handle"][2], got["ws_before"] / 2, got)
        self.assertLess(got["ws_read"][2], got["ws_before"] / 2, got)
        self.assertLess(got["ws_read"][3], got["ws_before"] / 2, got)

    def test_the_readers_follow_a_trim_but_the_peak_field_does_not(self):
        """The working set moves and comes back; the peak is a maximum: it never drops."""
        pid = os.getpid()
        block = bytearray(64 << 20)                 # touched page by page: the working set grows by it
        for i in range(0, len(block), 4096):
            block[i] = 1
        try:
            before = next(r for r in cap_test.spi_snapshot() if r["pid"] == pid)
        finally:
            del block
        self.assertGreater(before["ws"], 48 * 1048576, before)          # the block IS in the reading
        self.assertEqual(cap_test.trim_own_working_set(), "ok")
        after = next(r for r in cap_test.spi_snapshot() if r["pid"] == pid)
        self.assertLess(after["ws"], before["ws"] / 4, (before["ws"], after["ws"]))
        self.assertGreaterEqual(after["ws_peak"], before["ws_peak"], (before, after))

    def test_cap_test_runs_and_reports(self):
        with _silent_stdout() as buf:
            rc = cap_test.main([])
        self.assertEqual(rc, 0)
        self.assertIn("layout: OK", buf.getvalue())

    def test_the_census_runs(self):
        lines, rc = w3wp_census.census(0.05)
        self.assertIn(rc, (0, 1))
        self.assertTrue(lines)
        self.assertTrue(lines[0].startswith("w3wp processes=") or lines[0].startswith("pdh unavailable"))

    def test_main_reaches_its_first_csv_header(self):
        """main() as committed: it starts, every leg writes its CSV header, the bound stops it.

        Every target is a closed loopback port (the legs record a connect error, never raise) and
        --busy-ctl-s 0 drops the busy child: no socket leaves this machine, nothing reaches the
        entry. A run that cannot start is red here, not in the field.
        """
        with tempfile.TemporaryDirectory() as td:
            old_argv = sys.argv
            sys.argv = ["prog", "--out", td, "--duration-s", "1", "--interval-s", "1",
                        "--ka-idle-s", "1", "--ctl-delay-s", "12", "--busy-ctl-s", "0",
                        "--host", "127.0.0.1", "--iis", "127.0.0.1:1", "--pipe", "127.0.0.1:1",
                        "--hub", "127.0.0.1:1"]
            try:
                with _silent_stdout():
                    rc = hp.main()
            finally:
                sys.argv = old_argv
                hp.configure("models.myia.io", ("127.0.0.1", 18182), ("127.0.0.1", 443))
            self.assertEqual(rc, 0)
            legs = [f for f in os.listdir(td) if f.startswith("legs-") and f.endswith(".csv")]
            self.assertEqual(len(legs), 1, os.listdir(td))
            with open(os.path.join(td, legs[0]), encoding="utf-8") as f:
                self.assertEqual(next(csv.reader(f)), list(hp.FIELDS))
            self.assertIn("summary.json", os.listdir(td))


@unittest.skipIf(IS_WIN, "the lazy loader's refusal is only observable off Windows")
class LazyLoadTests(unittest.TestCase):
    def test_the_module_imports_without_kernel32(self):
        self.assertTrue(hasattr(hp, "parse_queues"))
        self.assertTrue(hasattr(cap_test, "layout_check"))

    def test_loading_the_windows_libraries_raises(self):
        hp._LIBS.clear()
        with self.assertRaises((AttributeError, OSError)):
            hp.load()

    def test_cap_test_says_windows_only_and_exits_two(self):
        with _silent_stdout() as buf:
            rc = cap_test.main([])
        self.assertEqual(rc, 2)
        self.assertIn("Windows only", buf.getvalue())

    def test_the_census_says_windows_only(self):
        lines, rc = w3wp_census.census()
        self.assertEqual(rc, 2)
        self.assertIn("Windows only", lines[0])


if __name__ == "__main__":
    unittest.main(verbosity=1)