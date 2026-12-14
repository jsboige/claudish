#!/usr/bin/env python3
"""The IIS site-log readers: what they count, what they refuse, what they never print.

Three readers, one rule at the centre of each: a data line whose token count disagrees with the
file's own ``#Fields:`` header is skipped AND counted, never misread (an IIS user agent is not
quoted, so a user agent of several words shifts every column after it -- measured 13/12: 42 rows
of 21 120 on the site-49 log). The fixtures here carry such rows; a reader that stops skipping them
turns red. A request belongs to a window by the END it carries, never by its start.

Run: python scripts/tests/test_iis49_log_readers.py
"""
import contextlib
import datetime
import io
import os
import sys
import tempfile
import unittest

_HERE = os.path.dirname(os.path.abspath(__file__))
_ROOT = os.path.dirname(os.path.dirname(_HERE))
sys.path.insert(0, os.path.join(_ROOT, "scripts", "diagnostic", "iis49"))

import iis_concurrency as conc  # noqa: E402
import iis_impact as impact  # noqa: E402
import iis_log_shape as shape_mod  # noqa: E402

HEADER = ("#Software: Microsoft Internet Information Services 10.0\n"
          "#Version: 1.0\n"
          "#Date: 2026-12-13 00:00:00\n"
          "#Fields: date time s-ip cs-method cs-uri-stem cs-uri-query s-port cs-username c-ip "
          "cs(User-Agent) cs(Referer) sc-status sc-substatus sc-win32-status sc-bytes cs-bytes "
          "time-taken X-Claudish-Machine\n")
CLIENT_IP = "10.9.9.9"
SERVER_IP = "10.0.0.1"


def line(t="08:00:00", stem="/health", status="200", sub="0", w32="0", tt="10",
         ua="claudish-probe/2.0", date="2026-12-13"):
    return " ".join((date, t, SERVER_IP, "GET", stem, "-", "443", "-", CLIENT_IP, ua, "-",
                     status, sub, w32, "100", "50", tt, "po-2023"))


def write_log(dir_, body, name="u_ex261213_x.log"):
    path = os.path.join(dir_, name)
    with open(path, "w", encoding="ascii", newline="\n") as f:
        f.write(body)
    return path


class ShapeTests(unittest.TestCase):
    def test_a_multi_word_user_agent_row_is_skipped_and_counted(self):
        body = (HEADER
                + line(t="08:00:01") + "\n"
                + line(t="08:00:31", stem="/v1/messages", status="502", sub="3", w32="12152", tt="9001")
                + "\n"
                + line(t="08:01:01", ua="Mozilla/5.0 (Windows NT 10.0; Win64; x64) probe/2.0") + "\n"
                + line(t="08:01:02", ua="python-requests/2.31.0 some words here") + "\n"
                + line(t="08:01:03") + "\n")
        with tempfile.TemporaryDirectory() as td:
            s = shape_mod.shape(write_log(td, body))
        self.assertEqual(s["rows"], 3)
        self.assertEqual(s["skipped"], 2)
        self.assertEqual(s["field_count"], 18)
        self.assertEqual(s["first"], "08:00:01")
        self.assertEqual(s["last"], "08:01:03")
        self.assertEqual(s["per_min"]["08:00"], 2)
        self.assertEqual(s["non200_min"]["08:00"], 1)
        self.assertEqual(len(s["tail"]), 3)

    def test_a_data_line_before_the_header_names_no_column(self):
        body = (line(t="07:00:00") + "\n"
                + HEADER
                + line(t="08:00:01") + "\n")
        with tempfile.TemporaryDirectory() as td:
            s = shape_mod.shape(write_log(td, body))
        self.assertEqual(s["rows"], 1, "a row before #Fields was read as if its columns were known")
        self.assertEqual(s["first"], "08:00:01")

    def test_the_report_prints_no_address(self):
        body = HEADER + line() + "\n"
        with tempfile.TemporaryDirectory() as td:
            text = "\n".join(shape_mod.report(shape_mod.shape(write_log(td, body))))
        self.assertIn("rows=1 skipped=0", text)
        self.assertIn("uri=/health", text)
        self.assertNotIn(CLIENT_IP, text)
        self.assertNotIn(SERVER_IP, text)

    def test_a_file_without_fields_says_zero_and_infers_nothing(self):
        with tempfile.TemporaryDirectory() as td:
            s = shape_mod.shape(write_log(td, "#Software: IIS\n" + line() + "\n"))
        self.assertEqual(s["rows"], 0)
        self.assertEqual(s["skipped"], 0)
        self.assertEqual(s["field_count"], 0)
        self.assertIsNone(s["first"])

    def test_main_refuses_without_a_path(self):
        with contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(shape_mod.main(["prog"]), 2)


class ImpactTests(unittest.TestCase):
    def _log(self, td):
        body = (HEADER
                + line(t="08:00:00", tt="10") + "\n"
                + line(t="08:00:30", status="502", sub="3", w32="12152", tt="9500") + "\n"
                + line(t="08:01:00", tt="9000") + "\n"
                + line(t="08:02:00", status="400", sub="604", w32="64", tt="12000") + "\n"
                + line(t="08:02:30", status="500", sub="0", w32="0", ua="a b c d e f") + "\n"
                + line(t="08:03:00", tt="not-a-number") + "\n")
        return write_log(td, body)

    def test_windows_are_inclusive_and_the_slow_threshold_is_ge_9000(self):
        with tempfile.TemporaryDirectory() as td:
            path = self._log(td)
            lines, rc = impact.measure(path, [("08:00:00", "08:00:59"), ("08:01:00", "08:02:00")])
        self.assertEqual(rc, 0)
        text = "\n".join(lines)
        self.assertIn("skipped=1", text)
        self.assertIn("--- window 08:00:00..08:00:59 requests=2 non200=1 over9s=1", text)
        self.assertIn("--- window 08:01:00..08:02:00 requests=2 non200=1 over9s=2", text)
        self.assertIn("non200 status=502.3 win32=12152 count=1", text)
        self.assertIn("08:01 total=1 over9s=1", text)
        self.assertIn("08:02 total=1 over9s=1", text)

    def test_a_header_without_time_taken_is_refused(self):
        body = ("#Fields: date time sc-status\n"
                + "2026-12-13 08:00:00 200\n")
        with tempfile.TemporaryDirectory() as td:
            lines, rc = impact.measure(write_log(td, body), [("08:00:00", "08:00:59")])
        self.assertEqual(rc, 1)
        self.assertIn("missing columns", lines[0])
        self.assertIn("time-taken", lines[0])

    def test_no_fields_header_is_not_a_green_run(self):
        with tempfile.TemporaryDirectory() as td:
            lines, rc = impact.measure(write_log(td, line() + "\n"), [("08:00:00", "08:00:59")])
        self.assertEqual((lines, rc), (["no #Fields header"], 1))

    def test_main_refuses_an_unpaired_window(self):
        with tempfile.TemporaryDirectory() as td:
            path = self._log(td)
            self.assertEqual(impact.main(["prog", path, "08:00:00"]), 2)
            self.assertEqual(impact.main(["prog", path, "08:00:00", "08:00:59", "08:01:00"]), 2)


def req(s, e, ms=1000, st="200", ua="claudish-probe/2.0", stem="/health"):
    return {"s": float(s), "e": float(e), "ms": float(ms), "st": st, "sub": "0", "w32": "0",
            "stem": stem, "ua": ua}


class ConcurrencyTests(unittest.TestCase):
    def test_inflight_counts_a_request_from_start_to_end(self):
        win = [req(0, 10), req(5, 15)]
        series = conc.inflight(win, 0, 20)
        self.assertEqual(series[0], 1)
        self.assertEqual(series[4], 1)
        self.assertEqual(series[7], 2)
        self.assertEqual(series[12], 1)
        self.assertEqual(series[16], 0)

    def test_overtaken_counts_every_later_short_request_not_just_the_first(self):
        slow = req(100, 120)
        # x1 arrived later and outlived the slow request; x2 and x3 arrived even later and ended
        # before it. A reader that stopped at x1 reported 0 here (the 13/12 exit).
        win = [slow, req(102, 125), req(103, 105), req(110, 111)]
        self.assertEqual(conc.overtaken(win, [slow]), [2])

    def test_overtaken_boundaries(self):
        slow = req(100, 120)
        win = [slow, req(101.0, 110), req(101.5, 119.0), req(101.5, 119.5), req(100.5, 110)]
        # counted: start strictly after 101 s AND end at or before 119 s
        self.assertEqual(conc.overtaken(win, [slow]), [1])

    def _legs(self, td, total_ms):
        path = os.path.join(td, "legs-20261213T000000Z.csv")
        with open(path, "w", encoding="ascii", newline="\n") as f:
            f.write("leg,slot,late_ms,t_start,t_end,t_start_s,t_end_s,total_ms,connect_ms,tls_ms,"
                    "ttfb_ms,status,err,bytes,reused,fail_ms,gen\n")
            f.write("iis,0,0.0,x,y,1.0,2.0,%s,1.0,0.0,1.0,200,,2,0,,1\n" % total_ms)
            f.write("iis,1,0.0,x,y,2.0,3.0,200.0,1.0,0.0,1.0,200,,2,0,,1\n")
        return path

    def test_legs_pairing_matches_by_time_taken_plus_or_minus_50_ms(self):
        rows = [{"ms": 120.0, "ua": "u"}]
        with tempfile.TemporaryDirectory() as td:
            got = conc.legs_pairing(self._legs(td, "130.0"), rows, "u")
            miss = conc.legs_pairing(self._legs(td, "400.0"), rows, "u")
        self.assertIn("1/2", got)
        self.assertIn("0/2", miss)

    def test_a_missing_legs_file_is_reported_never_fatal(self):
        got = conc.legs_pairing(os.path.join(tempfile.gettempdir(), "no-such-legs-file.csv"), [], "u")
        self.assertTrue(got.startswith("legs pairing skipped: "), got)

    def test_load_counts_skipped_rows(self):
        day = datetime.date(2026, 12, 13)
        at = lambda h, m, s: conc.epoch(day, datetime.time(h, m, s))
        body = (HEADER
                + line(t="07:59:59", tt="300") + "\n"          # ends before the window
                + line(t="08:00:01", tt="500") + "\n"
                + line(t="08:00:02", ua="a b c d e f") + "\n"  # token mismatch: skipped
                + line(t="08:00:03", tt="700") + "\n")
        with tempfile.TemporaryDirectory() as td:
            path = write_log(td, body)
            loaded, err = conc.load(path, at(8, 0, 0), at(8, 0, 3))
        self.assertEqual(err, {})
        self.assertEqual(loaded["n_all"], 3)
        self.assertEqual(loaded["skipped"], 1)
        self.assertEqual(len(loaded["reqs"]), 3)
        self.assertEqual(sorted(r["ms"] for r in loaded["win"]), [500.0, 700.0])

    def test_the_window_keeps_a_request_by_its_end_not_its_start(self):
        # The log line's time is the END of the request. Two requests straddle the window's edges:
        # one began before it and ended inside, one began inside and ended after. Selecting by
        # start keeps the wrong one -- and the slot held at the window's first second disappears.
        day = datetime.date(2026, 12, 13)
        at = lambda h, m, s: conc.epoch(day, datetime.time(h, m, s))
        t0, t1 = at(8, 0, 30), at(8, 1, 30)
        body = (HEADER
                + line(t="08:00:40", tt="20000") + "\n"   # 08:00:20 -> 08:00:40: began before
                + line(t="08:01:40", tt="20000") + "\n"   # 08:01:20 -> 08:01:40: ends after
                + line(t="08:01:00", tt="100") + "\n"
                + line(t="07:59:50", tt="1000") + "\n")   # wholly before
        with tempfile.TemporaryDirectory() as td:
            path = write_log(td, body)
            loaded, err = conc.load(path, t0, t1)
            report = "\n".join(conc.analyse(loaded, t0, t1, "08:00:30", "08:01:30", "none"))
        self.assertEqual(err, {})
        self.assertEqual(len(loaded["reqs"]), 4)
        self.assertEqual(sorted(conc.hms(r["e"]) for r in loaded["win"]), ["08:00:40Z", "08:01:00Z"])
        self.assertLess(min(r["s"] for r in loaded["win"]), t0, "the request that began before the window was dropped")
        self.assertIn("run window 08:00:30Z..08:01:30Z: requests ended inside = 2", report)
        self.assertEqual(conc.inflight(loaded["win"], t0, t1)[0], 1,
                         "the slot held at the window's first second by the request begun before it")

    def test_a_header_missing_a_needed_column_is_refused(self):
        day = datetime.date(2026, 12, 13)
        at = lambda h, m, s: conc.epoch(day, datetime.time(h, m, s))
        with tempfile.TemporaryDirectory() as td:
            loaded, err = conc.load(write_log(td, "#Fields: date time sc-status\n"),
                                    at(8, 0, 0), at(9, 0, 0))
        self.assertIsNone(loaded)
        self.assertIn("missing columns", err["error"])

    def test_main_exit_codes(self):
        with tempfile.TemporaryDirectory() as td:
            path = write_log(td, HEADER + line(t="08:00:01") + "\n")
            self.assertEqual(conc.main(["prog", path, "2026-12-13", "08:00:00", "08:10:00"]), 0)
            self.assertEqual(conc.main(["prog", path, "2026-12-13", "08:10:00", "08:00:00"]), 2)
            self.assertEqual(conc.main(["prog", path, "2026-13-99", "a", "b"]), 2)
            np = write_log(td, line(t="08:00:01") + "\n", name="noheader.log")
            self.assertEqual(conc.main(["prog", np, "2026-12-13", "08:00:00", "08:10:00"]), 1)


if __name__ == "__main__":
    unittest.main(verbosity=1)