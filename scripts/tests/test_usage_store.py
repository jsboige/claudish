#!/usr/bin/env python3
"""Pins of the usage store -- grain B of #116 (#1698).

Run:
  python scripts/tests/test_usage_store.py [UsageStorePins[.test_name] ...]
Or under pytest:
  pytest scripts/tests/test_usage_store.py

Fixtures are written here, never read from a live ledger.  Each pin prints
what it measured: a threshold is read next to its value, never without it.
The mutations the issue names are shown by test_usage_store_mutants.py, which
runs the pins named here on a tree where one guard is broken.
"""
import importlib.util
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPTS = os.path.dirname(HERE)
USAGE_STORE = os.path.join(SCRIPTS, "usage_store.py")
USAGE_QUERY = os.path.join(SCRIPTS, "usage-query.py")
WINDOW = ("--since", "2026-12-06", "--until", "2026-12-07")
THRESHOLD_S = 1.0


def _load(name, *parts):
    spec = importlib.util.spec_from_file_location(name, os.path.join(SCRIPTS, *parts))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


usage_store = _load("usage_store", "usage_store.py")
usage_query = _load("usage_query", "usage-query.py")
usage_dims = _load("usage_dims", "lib", "usage_dims.py")


def line(i=0, **over):
    """One `usage-ledger/1` line: the 35 keys, with the values a hub writes."""
    ts = "2026-12-06T10:%02d:%02d.%03dZ" % ((i // 60) % 60, i % 60, i % 1000)
    obj = {
        "v": 1, "ts": ts, "ts_req": ts, "instance": "inst-a", "req_n": i, "attempt": 0, "final": True,
        "machine": "m-a", "workspace": "ws-a", "cwd_tail": "ws-a", "session8": "s%07x" % (i % 5),
        "device8": "d1234567", "entrypoint": "cli", "workload": "interactive", "lane": "m-a:ws-a",
        "inbound_key": "k1", "subagent": False,
        "model_req": "claude-sonnet-5-5", "role": "sonnet", "provider": "cx", "model_served": "gpt-6.2-sol",
        "parser": "openai-responses-sse", "step": 0, "direction": None,
        "status": "ok", "http": 200, "stop_reason": "end_turn", "closed": True,
        "in": 100, "cache_read": 1000, "cache_create": 50, "out": 200, "ttft_ms": 1200, "elapsed_ms": 5400,
        "relay": "hub",
    }
    obj.update(over)
    return obj


def ndjson(lines):
    """The lines as the writer emits them.  ONE line is `[line(0)]`.

    A bare line OBJECT iterates as its keys: it would write 35 non-objects,
    ingest nothing, and let a pin pass on an empty store.  Refused here.
    """
    out = []
    for o in lines:
        if not isinstance(o, dict):
            raise TypeError("ndjson() takes line objects: wrap ONE line in a list -- ndjson([line(0)])")
        out.append(json.dumps(o, separators=(",", ":")) + "\n")
    return "".join(out)


def run_cli(script, *args):
    """(exit code, stdout, stderr, wall seconds) of one command of the store."""
    t0 = time.perf_counter()
    done = subprocess.run([sys.executable, script, *args], capture_output=True, text=True,
                          encoding="utf-8", errors="replace", timeout=600)
    return done.returncode, done.stdout, done.stderr, time.perf_counter() - t0


def _raise_at(stage):
    def hook(seen):
        if seen == stage:
            raise RuntimeError("simulated interruption after " + stage)
    return hook


_BIG = ('{"v":1,"ts":"2026-12-%02dT%02d:%02d:%02d.%03dZ","ts_req":"2026-12-%02dT%02d:%02d:%02d.%03dZ",'
        '"instance":"inst-hub","req_n":%d,"attempt":0,"final":true,"machine":"m-%d","workspace":"ws%d",'
        '"cwd_tail":"ws%d","session8":"%08x","device8":"dev%04d","entrypoint":"cli","workload":"%s",'
        '"lane":"m-%d:ws%d","inbound_key":"k1","subagent":%s,"model_req":"claude-sonnet-5-5","role":"sonnet",'
        '"provider":"%s","model_served":"%s","parser":"openai-sse","step":0,"direction":null,"status":"ok",'
        '"http":200,"stop_reason":"end_turn","closed":true,"in":%d,"cache_read":%d,"cache_create":%d,'
        '"out":%d,"ttft_ms":%d,"elapsed_ms":%d,"relay":"hub"}\n')


def _big_line(i, day, lanes):
    clock = i * 86400 // 50_000
    hh, rest = divmod(clock, 3600)
    mm, ss = divmod(rest, 60)
    seat = i % 4
    provider, model = lanes[i % len(lanes)]
    ttft = 200 + i % 5000
    return _BIG % (day, hh, mm, ss, i % 1000, day, hh, mm, ss, i % 1000, (day - 6) * 50_000 + i,
                   seat, seat, seat, i % 3000, i % 50, "cron" if i % 5 == 0 else "interactive",
                   seat, seat, "true" if i % 7 == 0 else "false", provider, model,
                   100 + i % 900, 1000 + i % 9000, i % 200, 50 + i % 400, ttft, ttft * 3)


class _StoreCase(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="usage-store-pin-")
        self.root = os.path.join(self.tmp, "ledger")
        os.makedirs(self.root)
        self.db = os.path.join(self.tmp, "usage.sqlite")
        self.store = usage_store.UsageStore(self.db)

    def tearDown(self):
        self.store.close()
        shutil.rmtree(self.tmp, ignore_errors=True)

    def path(self, name="usage-2026-12-06.ndjson"):
        return os.path.join(self.root, name)

    def append(self, text, name="usage-2026-12-06.ndjson"):
        with open(self.path(name), "ab") as fh:
            fh.write(text.encode("utf-8"))

    def query(self, *args):
        return usage_query.run(["--db", self.db, *args])[:2]

    def facts(self):
        return self.store.conn.execute("SELECT COUNT(*) FROM requests").fetchone()[0]

    def snapshot(self):
        conn = self.store.conn
        return (self.facts(),
                conn.execute("SELECT COALESCE(SUM(n), 0) FROM agg_hour").fetchone()[0],
                conn.execute("SELECT COALESCE(SUM(n), 0) FROM sessions").fetchone()[0],
                conn.execute("SELECT COALESCE(SUM(lines), 0) FROM coverage").fetchone()[0],
                conn.execute('SELECT COALESCE(SUM("offset"), 0) FROM files').fetchone()[0])


class UsageStorePins(_StoreCase):
    # 1 -- a line is one fact, however many times its file is read
    def test_pin1_a_pass_over_the_same_lines_changes_no_count(self):
        self.append(ndjson(line(i) for i in range(20)))
        first = self.store.ingest([self.root])
        self.assertEqual((first["lines_read"], first["facts_new"]), (20, 20))
        second = self.store.ingest([self.root])
        self.assertEqual((second["lines_read"], second["facts_new"]), (0, 0))
        copy = os.path.join(self.tmp, "copy-of-ledger")
        os.makedirs(copy)
        shutil.copyfile(self.path(), os.path.join(copy, "usage-2026-12-06.ndjson"))
        third = self.store.ingest([self.root, copy])
        self.assertEqual((third["lines_read"], third["facts_new"], third["dup_ignored"]), (20, 0, 20))
        payload, _ = self.query("top", *WINDOW, "--by", "machine_ws")
        self.assertEqual((self.facts(), payload["total"]["n"], payload["coverage"]["lines"]), (20, 20, 20))

    # 2 -- a pass reads what was appended, exactly
    def test_pin2_incremental_reads_exactly_the_appended_lines(self):
        self.append(ndjson(line(i) for i in range(20)))
        self.store.ingest([self.root])
        self.append(ndjson(line(i) for i in range(20, 30)))
        stats = self.store.ingest([self.root])
        held = self.store.conn.execute("SELECT SUM(n) FROM agg_hour").fetchone()[0]
        print("[pin2] 10 lines appended: read %d, new facts %d, facts held %d, aggregated %d"
              % (stats["lines_read"], stats["facts_new"], self.facts(), held))
        self.assertEqual((stats["lines_read"], stats["facts_new"], self.facts(), held), (10, 10, 30, 30))

    # 3 -- a line without its newline is nobody's until it is complete
    def test_pin3_a_truncated_line_is_not_counted_then_counted_once(self):
        whole = ndjson([line(5)])
        self.append(ndjson(line(i) for i in range(5)) + whole[:40])
        first = self.store.ingest([self.root])
        self.assertEqual((first["lines_read"], self.facts(), first["partial_pending"]), (5, 5, 1))
        self.append(whole[40:])
        second = self.store.ingest([self.root])
        self.assertEqual((second["lines_read"], second["facts_new"], self.facts()), (1, 1, 6))
        third = self.store.ingest([self.root])
        self.assertEqual((third["lines_read"], self.facts()), (0, 6))

    # 4 -- the aggregates are the facts, and a check that cannot fail proves nothing
    def test_pin4_check_passes_and_fails_on_a_hand_altered_aggregate(self):
        self.append(ndjson(line(i) for i in range(12)))
        self.store.ingest([self.root], fleet=["m-a", "m-b"])
        ok, lines = self.store.check()
        self.assertTrue(ok, "\n".join(lines))
        code, out, err, _ = run_cli(USAGE_STORE, "check", "--db", self.db)
        self.assertEqual((code, "DIFFERS" in out), (0, False), err)
        for what, sql in (("agg_hour", "UPDATE agg_hour SET n = n + 1"),
                          ("sessions", 'UPDATE sessions SET "out" = "out" + 1'),
                          ("coverage", "UPDATE coverage SET lines = lines - 1")):
            with self.subTest(altered=what):
                self.store.conn.execute(sql)
                ok, lines = self.store.check()
                self.assertFalse(ok, what + " altered and not seen:\n" + "\n".join(lines))
                code, out, err, _ = run_cli(USAGE_STORE, "check", "--db", self.db)
                self.assertEqual(code, 1, "%s altered: exit %d\n%s%s" % (what, code, out, err))
                self.assertIn(what + " DIFFERS", out)
                self.store.rebuild()
                ok, lines = self.store.check()
                self.assertTrue(ok, "rebuild did not restore " + what + ":\n" + "\n".join(lines))

    def test_pin4_interrupted_pass_leaves_no_trace(self):
        self.append(ndjson(line(i) for i in range(10)))
        self.store.ingest([self.root])
        before = self.snapshot()
        self.append(ndjson(line(i) for i in range(10, 25)))
        for stage in ("facts", "aggregates", "coverage"):
            with self.subTest(interrupted_after=stage):
                with self.assertRaises(RuntimeError):
                    self.store.ingest([self.root], hook=_raise_at(stage))
                self.assertEqual(self.snapshot(), before, "the interrupted pass left something")
                ok, lines = self.store.check()
                self.assertTrue(ok, stage + "\n" + "\n".join(lines))
        stats = self.store.ingest([self.root])
        self.assertEqual((stats["lines_read"], self.facts()), (15, 25))
        ok, lines = self.store.check()
        self.assertTrue(ok, "\n".join(lines))

    # 5 -- one case per family, the names read at the hub
    def test_pin5_provider_family_case_table(self):
        family, payer = usage_dims.provider_family, usage_dims.payer_class
        lanes = (
            (("cx", "gpt-6.1-terra", "openai-responses-sse"), ("OpenAI", "subscription")),
            (("cx", "gpt-6.2-sol", "openai-responses-sse"), ("OpenAI", "subscription")),
            (("mmc", "MiniMax-M3.1-Flash", "openai-sse"), ("MiniMax", "subscription")),
            (("gc", "glm-5.4", "anthropic-sse"), ("z.ai", "subscription")),
            (("mistral", "zai-glm-5-3", "anthropic-sse"), ("Mistral", "prepaid")),
            (("kc", "k3.1-pro", "anthropic-sse"), ("Kimi", "subscription")),
            (("qwen-token-plan", "deepseek-v4.1-flash-1017", "openai-sse"), ("Qwen-TP", "prepaid")),
            (("ds", "deepseek-flash", "openai-sse"), ("DeepSeek-PAYG", "payg")),
            (("anthropic", "claude-opus-5-5", "native"), ("Anthropic", "subscription")),
        )
        for (provider, model, parser), want in lanes:
            with self.subTest(provider=provider, model=model):
                got = family(provider, model, parser)
                self.assertEqual((got, payer(got)), want)
        # the model alone, when the line names no lane -- the reference pass's rule (#116)
        for model, want in (("gpt-6.1-terra", "OpenAI"), ("MiniMax-M3.1-Flash", "MiniMax"), ("glm-5.4", "z.ai"),
                            ("zai-glm-5-3", "Mistral"), ("k3.1-pro", "Kimi"),
                            ("deepseek-v4.1-flash-1017", "Qwen-TP"), ("deepseek-flash", "DeepSeek-PAYG"),
                            ("claude-opus-5-5", "Anthropic")):
            with self.subTest(model=model, provider=None):
                self.assertEqual(family(None, model, "openai-sse"), want)
        # the Token Plan lane serves the un-suffixed build (budget-failover.md:74)
        self.assertEqual(family("qwen-token-plan", "deepseek-v4.1-flash", None), "Qwen-TP")
        # a wire is not a lane
        self.assertEqual(family("anthropic", "MiniMax-M3.1-Flash", "anthropic-sse"), "MiniMax")
        self.assertEqual(family("openai", "gpt-6.2-sol", "openai-sse"), "OpenAI")
        # not stated by any source: unknown, never a default
        self.assertEqual((family(None, "some-model", None), payer(family(None, "some-model", None))),
                         ("unknown", "unknown"))
        self.assertEqual((family(None, None, None), payer(None)), ("unknown", "unknown"))
        self.assertEqual((family("ollama", "llama3.2:3", None), payer("local:llama3.2:3")),
                         ("local:llama3.2:3", "local"))

    # 6 -- the ranking is the one asked for
    def test_pin6_top_json_ranks_exactly(self):
        posts = (
            ("m-a", "ws-a", "cx", "gpt-6.2-sol", "openai-responses-sse", 5),
            ("m-a", "ws-a", "anthropic", "claude-opus-5-5", "native", 2),
            ("m-b", "ws-b", "cx", "gpt-6.2-sol", "openai-responses-sse", 3),
            ("m-b", "ws-b", "mmc", "MiniMax-M3.1-Flash", "openai-sse", 1),
            ("m-c", "ws-c", "mmc", "MiniMax-M3.1-Flash", "openai-sse", 3),
        )
        lines = []
        for machine, ws, provider, model, parser, count in posts:
            for _ in range(count):
                i = len(lines)
                lines.append(line(i, machine=machine, workspace=ws, cwd_tail=ws, provider=provider,
                                  model=model, parser=parser,
                                  ts="2026-12-06T1%d:00:%02d.000Z" % (i % 2, i % 60)))
        self.append(ndjson(lines) + ndjson([line(99, machine="m-d", ts="2026-12-05T23:59:00.000Z")]))
        self.store.ingest([self.root])
        payload, _ = self.query("top", *WINDOW, "--by", "machine_ws")
        self.assertEqual([(r["dims"]["machine_ws"], r["n"]) for r in payload["rows"]],
                         [("m-a:ws-a", 7), ("m-b:ws-b", 4), ("m-c:ws-c", 3)])
        self.assertEqual(payload["total"]["n"], 14)          # m-d sits before the window
        first = payload["rows"][0]
        self.assertEqual((first["in"], first["cache_read"], first["cache_create"], first["out"]),
                         (700, 7000, 350, 1400))
        self.assertAlmostEqual(first["share"], 0.5)
        payload, _ = self.query("top", *WINDOW, "--by", "machine_ws,provider")
        self.assertEqual([(r["dims"]["machine_ws"], r["dims"]["provider"], r["n"]) for r in payload["rows"]],
                         [("m-a:ws-a", "OpenAI", 5), ("m-b:ws-b", "OpenAI", 3), ("m-c:ws-c", "MiniMax", 3),
                          ("m-a:ws-a", "Anthropic", 2), ("m-b:ws-b", "MiniMax", 1)])
        payload, _ = self.query("top", *WINDOW, "--by", "provider", "--provider", "minimax")
        self.assertEqual([(r["dims"]["provider"], r["n"], round(r["share"], 4)) for r in payload["rows"]],
                         [("MiniMax", 4, 0.2857)])

    # 7 -- the figure the issue asks: seven days, fifty thousand lines a day, under a second
    def test_pin7_top_answers_under_one_second_on_seven_days(self):
        lanes = (("cx", "gpt-6.2-sol"), ("mmc", "MiniMax-M3.1-Flash"), ("gc", "glm-5.4"),
                 ("mistral", "zai-glm-5-3"), ("kc", "k3.1-pro"),
                 ("qwen-token-plan", "deepseek-v4.1-flash-1017"), ("ds", "deepseek-flash"),
                 ("anthropic", "claude-opus-5-5"))
        per_day, days = 50_000, range(6, 13)
        t0 = time.perf_counter()
        for day in days:
            with open(self.path("usage-2026-12-%02d.ndjson" % day), "w", encoding="utf-8", newline="\n") as fh:
                fh.write("".join(_big_line(i, day, lanes) for i in range(per_day)))
        wrote = time.perf_counter() - t0
        t1 = time.perf_counter()
        stats = self.store.ingest([self.root], fleet="m-0,m-1,m-2,m-3")
        ingested = time.perf_counter() - t1
        self.assertEqual((stats["facts_new"], stats["parse_errors"], stats["partial_pending"]),
                         (per_day * len(days), 0, 0))
        ask = ("top", "--since", "2026-12-06", "--until", "2026-12-13",
               "--by", "provider,machine_ws", "--top", "50")
        best, payload = None, None
        for _ in range(3):
            t2 = time.perf_counter()
            payload, _ = self.query(*ask)
            spent = time.perf_counter() - t2
            best = spent if best is None else min(best, spent)
        code, out, err, wall = run_cli(USAGE_QUERY, "--db", self.db, *ask)
        ok, lines = self.store.check()
        print("[pin7] 7 days x %d lines: written in %.1f s, ingested in %.1f s | top in process %d ms"
              " (best of 3, threshold %d ms) | top through the command %d ms -- printed, not pinned:"
              " it includes the interpreter's start | check %s"
              % (per_day, wrote, ingested, best * 1000, THRESHOLD_S * 1000, wall * 1000,
                 "OK" if ok else "DIFFERS"))
        self.assertLess(best, THRESHOLD_S, "top took %.0f ms on 7 days x %d lines (threshold %d ms)"
                        % (best * 1000, per_day, THRESHOLD_S * 1000))
        self.assertEqual(payload["total"]["n"], per_day * len(days))
        self.assertEqual((code, "answered in" in out), (0, True), err)
        self.assertTrue(ok, "\n".join(lines))

    # 8 -- a machine of the fleet with no line is blind, never quiet
    def test_pin8_a_fleet_machine_without_a_line_is_blind(self):
        self.append(ndjson(line(i) for i in range(3)))
        code, out, err, _ = run_cli(USAGE_STORE, "ingest", "--dir", self.root, "--db", self.db,
                                    "--fleet", "m-a,m-b,m-c")
        self.assertEqual(code, 0, err + out)
        payload, text = self.query("top", *WINDOW, "--by", "machine")
        self.assertEqual(payload["coverage"]["fleet"], ["m-a", "m-b", "m-c"])
        self.assertEqual([b["machine"] for b in payload["coverage"]["blind"]], ["m-b", "m-c"])
        self.assertIn("m-b -> BLIND -- no ledger line from m-b in this window", text)
        self.assertIn("m-c -> BLIND", text)
        self.assertNotIn("m-a -> BLIND", text)
        # "no traffic" is printed only to be denied
        self.assertEqual(text.count("no traffic"), text.count('not "no traffic"'))


class UsageStoreLimits(_StoreCase):
    def test_without_a_declared_fleet_the_blind_spots_say_they_are_not_assessed(self):
        self.append(ndjson([line(0)]))
        self.store.ingest([self.root])
        payload, text = self.query("top", *WINDOW, "--by", "machine")
        self.assertEqual((payload["total"]["n"], payload["coverage"]["lines"]), (1, 1))   # the line is held
        self.assertIsNone(payload["coverage"]["fleet"])
        self.assertEqual(payload["coverage"]["blind"], [])
        self.assertIn("fleet: NOT DECLARED", text)

    def test_an_empty_window_is_not_read_as_no_traffic(self):
        payload, text = self.query("top", *WINDOW, "--by", "machine")
        self.assertEqual((payload["total"]["n"], payload["coverage"]["lines"]), (0, 0))
        self.assertIn('NO LINE was read in this window: that is not "no traffic"', text)

    def test_a_bad_line_is_counted_and_never_stops_the_pass(self):
        bad = ('{"v":2,"ts":"2026-12-06T10:05:00.000Z"}\n'
               "this is not json\n"
               '{"v":1}\n'
               + json.dumps(line(60, ts=None)) + "\n"
               + json.dumps(line(61, source="somewhere-else")) + "\n")
        self.append(ndjson(line(i) for i in range(2)) + bad + ndjson(line(i) for i in range(2, 5)))
        stats = self.store.ingest([self.root])
        self.assertEqual((stats["lines_read"], stats["parse_errors"], self.facts()), (10, 5, 5))
        kinds = sorted(r[0] for r in self.store.conn.execute("SELECT kind FROM parse_errors"))
        self.assertEqual(kinds, ["bad-source", "bad-ts", "bad-version", "missing-keys", "not-json"])
        ok, lines = self.store.check()
        self.assertTrue(ok, "\n".join(lines))
        payload, text = self.query("top", *WINDOW, "--by", "provider")
        self.assertEqual((payload["coverage"]["lines"], payload["coverage"]["parse_errors"]), (5, 5))
        self.assertIn("parse_errors 5", text)
        self.assertEqual(payload["total"]["n"], 5)

    def test_a_line_whose_key_is_null_is_still_one_fact(self):
        twin = json.dumps(line(7, instance=None), separators=(",", ":")) + "\n"
        other = json.dumps(line(8, instance=None), separators=(",", ":")) + "\n"
        self.append(twin + other)
        with open(self.path("usage-2026-12-07.ndjson"), "wb") as fh:
            fh.write(twin.encode("utf-8"))             # the same line, another file
        stats = self.store.ingest([self.root])
        self.assertEqual((stats["facts_new"], self.facts(), stats["parse_errors"]), (2, 2, 0))

    def test_a_replaced_file_is_read_again_without_a_double_count(self):
        self.append(ndjson(line(i) for i in range(6)))
        self.store.ingest([self.root])
        with open(self.path(), "wb") as fh:            # rewritten shorter
            fh.write(ndjson(line(i) for i in range(6, 9)).encode("utf-8"))
        shorter = self.store.ingest([self.root])
        self.assertEqual((shorter["lines_read"], self.facts()), (3, 9))
        other = "".join(json.dumps(line(100 + k, instance="inst-z"), separators=(",", ":")) + "\n"
                        for k in range(12))
        with open(self.path(), "wb") as fh:            # another content, longer than the offset
            fh.write(other.encode("utf-8"))
        replaced = self.store.ingest([self.root])
        self.assertEqual((replaced["lines_read"], self.facts()), (12, 21))

    def test_a_number_that_is_not_one_is_held_as_null_and_counted(self):
        self.append(ndjson([line(0, **{"in": "1200", "out": 2.5}), line(1, **{"in": "many", "cache_read": True})]))
        stats = self.store.ingest([self.root])
        held = self.store.conn.execute('SELECT "in", "out", "cache_read" FROM requests ORDER BY "req_n"').fetchall()
        self.assertEqual([tuple(r) for r in held], [(1200, None, 1000), (None, 200, None)])
        self.assertEqual((stats["coerced"], stats["parse_errors"]), (3, 0))

    def test_source_comes_from_the_line_then_from_the_root(self):
        self.append(ndjson(line(i, source="backfill-captures") for i in range(2))
                    + ndjson(line(10 + i) for i in range(3)))
        back = os.path.join(self.tmp, "backfill")
        os.makedirs(back)                               # grain C names its own file
        with open(os.path.join(back, "day-2026-11-15.ndjson"), "w", encoding="utf-8", newline="\n") as fh:
            fh.write(ndjson(line(20 + i, ts="2026-11-15T05:00:00.000Z") for i in range(4)))
        stats = self.store.ingest([self.root], backfill_dirs=[back])
        self.assertEqual((stats["facts_new"], stats["parse_errors"]), (9, 0))
        payload, text = self.query("top", "--since", "2026-11-01", "--until", "2026-12-13", "--by", "provider")
        held = sorted((s["source"], s["root"] == back, s["lines"]) for s in payload["coverage"]["sources"])
        self.assertEqual(held, [("backfill-captures", False, 2),      # said by the line, under the ledger root
                                ("backfill-captures", True, 4),       # said by the root, under the backfill root
                                ("ledger", False, 3)])
        self.assertIn("backfill-captures", text)
        nowhere = self.store.ingest([os.path.join(self.tmp, "no-such-root")])
        self.assertEqual((nowhere["lines_read"], nowhere["missing_roots"]), (0, [os.path.join(self.tmp, "no-such-root")]))

    def test_rebuild_equals_the_incremental_aggregates(self):
        self.append(ndjson(line(i) for i in range(8)))
        self.store.ingest([self.root], fold={"ws-b": "ws-a"})
        self.append(ndjson(line(20 + i, workspace="ws-b", cwd_tail="wt-9") for i in range(6)))
        self.store.ingest([self.root], fold={"wt-9": "ws-a"})
        asks = (("top", *WINDOW, "--by", "provider,machine_ws"), ("top", *WINDOW, "--by", "workspace"),
                ("series", *WINDOW, "--by", "provider"), ("sessions", *WINDOW, "--top", "5"))
        before = [[{k: v for k, v in self.query(*ask)[0].items() if k != "elapsed_ms"}] for ask in asks]
        self.store.rebuild()
        after = [[{k: v for k, v in self.query(*ask)[0].items() if k != "elapsed_ms"}] for ask in asks]
        self.assertEqual(after, before)
        ok, lines = self.store.check()
        self.assertTrue(ok, "\n".join(lines))

    def test_series_is_dense_and_sessions_filter_by_provider(self):
        self.append(ndjson(line(i, session8="ccccccc", ts="2026-12-06T1%d:00:00.000Z" % (i % 2)) for i in range(4))
                    + ndjson(line(100 + i, provider="mmc", model="MiniMax-M3.1-Flash", parser="openai-sse",
                                  session8="m%07x" % i, ts="2026-12-06T10:30:00.000Z") for i in range(2)))
        self.store.ingest([self.root])
        payload, _ = self.query("series", *WINDOW, "--by", "provider")
        held = {(r["bucket"], r["by"]): r["n"] for r in payload["rows"]}
        self.assertEqual(len(payload["rows"]), 24 * 2)       # every hour, every family, the zeros included
        self.assertEqual((held[("2026-12-06T10", "OpenAI")], held[("2026-12-06T11", "OpenAI")]),
                         (2, 2))
        self.assertEqual((held[("2026-12-06T10", "MiniMax")], held[("2026-12-06T23", "MiniMax")]), (2, 0))
        payload, _ = self.query("series", "--since", "2026-12-06", "--until", "2026-12-08",
                                "--by", "provider", "--bucket", "day")
        held = {(r["bucket"], r["by"]): r["n"] for r in payload["rows"]}
        self.assertEqual((len(payload["rows"]), held[("2026-12-06", "OpenAI")], held[("2026-12-07", "MiniMax")]),
                         (4, 4, 0))
        payload, _ = self.query("sessions", *WINDOW, "--top", "5")
        self.assertEqual([(r["session8"], r["n"], r["providers"]) for r in payload["rows"][:1]],
                         [("ccccccc", 4, ["OpenAI"])])
        payload, _ = self.query("sessions", *WINDOW, "--top", "5", "--provider", "minimax")
        self.assertEqual(sorted(r["session8"] for r in payload["rows"]), ["m0000000", "m0000001"])
        self.assertEqual([r["providers"] for r in payload["rows"]], [["MiniMax"], ["MiniMax"]])
        self.assertEqual([r["rank"] for r in payload["rows"]], [1, 2])

    def test_workspace_folds_a_worktree_leaf_and_takes_a_parent_only_from_the_operator(self):
        workspace = usage_dims.workspace
        self.assertEqual(workspace("claudish", "wt-1698", None), "claudish")        # the line's header first
        self.assertEqual(workspace(None, "claudish", None), "claudish")
        self.assertEqual(workspace(None, "wt-1698", None), "(worktree)")            # the parent is not in the line
        self.assertEqual(workspace(None, "cs01", None), "(worktree)")
        self.assertEqual(workspace(None, ".tmp", None), "(worktree)")
        self.assertEqual(workspace(None, "wt-1698", {"wt-1698": "claudish"}), "claudish(wt)")
        self.assertEqual(workspace(None, "wt-1698", {"wt-7": "claudish"}), "(worktree)")
        self.assertEqual(workspace("", "", None), "(unknown)")

    def test_a_bound_finer_than_an_hour_is_refused_not_rounded(self):
        self.append(ndjson([line(0)]))
        self.store.ingest([self.root])
        for ask in (("top", "--since", "2026-12-06T10:30", "--by", "machine"),
                    ("top", "--since", "2026-12-07", "--until", "2026-12-06", "--by", "machine"),
                    ("top", "--since", "2026-12-06", "--by", "lane"),
                    ("series", "--since", "2026-12-06", "--by", "machine,provider")):
            with self.subTest(ask=ask):
                with self.assertRaises(ValueError):
                    self.query(*ask)
        payload, text = self.query("top", "--since", "2026-12-06T10", "--until", "2026-12-06T11", "--by", "machine")
        self.assertEqual(payload["total"]["n"], 1)
        self.assertEqual(text.count("\nBLIND"), 0)


if __name__ == "__main__":
    unittest.main(verbosity=2)
