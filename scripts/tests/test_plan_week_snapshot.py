#!/usr/bin/env python3
"""plan-week-snapshot.py (#1726): where a week starts and ends, what it counts, what it says it cannot see.

Run:
  python scripts/tests/test_plan_week_snapshot.py
Fixtures are written here, never read from a live store or history.
"""
import contextlib
import datetime as dt
import importlib.util
import io
import json
import os
import shutil
import tempfile
import unittest

SCRIPTS = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def _load(name, filename):
    spec = importlib.util.spec_from_file_location(name, os.path.join(SCRIPTS, filename))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


snap = _load('plan_week_snapshot', 'plan-week-snapshot.py')

END = dt.datetime(2026, 12, 14, 0, 0, tzinfo=dt.timezone.utc)      # the reset of the week under test
AT = END + dt.timedelta(hours=12)


def iso(hours):
    """A time `hours` after the start of the week under test."""
    return snap.stamp(END - snap.WEEK + dt.timedelta(hours=hours))


def line(req_n, hours, **over):
    """One ledger line served on the MiniMax plan lane."""
    ts = iso(hours)
    obj = {
        'v': 1, 'ts': ts, 'ts_req': ts, 'instance': 'inst-a', 'req_n': req_n, 'attempt': 0, 'final': True,
        'machine': 'm-a', 'workspace': 'ws-a', 'cwd_tail': 'ws-a', 'session8': 'abcdef01', 'device8': 'd1',
        'entrypoint': 'cli', 'workload': 'interactive', 'lane': 'm-a:ws-a', 'inbound_key': 'k1',
        'subagent': False, 'model_req': 'claude-haiku-5-5', 'role': 'haiku', 'provider': 'mmc',
        'model_served': 'MiniMax-M3.1-Flash', 'parser': 'openai-sse', 'step': 0, 'direction': None,
        'status': 'ok', 'http': 200, 'stop_reason': 'end_turn', 'closed': True, 'in': 100, 'cache_read': 1000,
        'cache_create': 50, 'out': 200, 'ttft_ms': 1200, 'elapsed_ms': 5400, 'relay': 'hub',
    }
    obj.update(over)
    return obj


def reading(hours, used, reset=None, plan='minimax', window='semaine'):
    return {'ts': iso(hours), 'plan': plan, 'window': window, 'used': used, 'reset': reset or snap.stamp(END)}


class PlanWeek(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix='plan-week-')
        self.addCleanup(shutil.rmtree, self.tmp, ignore_errors=True)
        self.root = os.path.join(self.tmp, 'ledger')
        os.makedirs(self.root)
        self.db = os.path.join(self.tmp, 'usage.sqlite')
        self.history = os.path.join(self.tmp, 'plan-quotas.jsonl')
        self.out = os.path.join(self.tmp, 'snapshot.json')

    def ingest(self, lines, fleet=('m-a',)):
        with open(os.path.join(self.root, 'usage-2026-12-07.ndjson'), 'a', encoding='utf-8') as fh:
            fh.write(''.join(json.dumps(one) + '\n' for one in lines))
        store = snap.usage_store.UsageStore(self.db)
        try:
            store.ingest([self.root], fleet=list(fleet) if fleet else None)
        finally:
            store.close()

    def record(self, *rows):
        with open(self.history, 'a', encoding='utf-8') as fh:
            fh.write(''.join(json.dumps(row) + '\n' for row in rows))

    def run_cli(self, *args, at=AT):
        out, err = io.StringIO(), io.StringIO()
        base = ['--db', self.db, '--history', self.history]
        if '--replay' not in args:
            base += ['--at', snap.stamp(at)]
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = snap.main(base + list(args))
        return code, out.getvalue(), err.getvalue()

    def snapshot(self, *args, at=AT):
        code, out, err = self.run_cli('--json', *args, at=at)
        self.assertEqual(code, 0, err)
        return json.loads(out)

    def test_the_week_holds_its_first_second_and_not_its_end(self):
        self.ingest([line(1, -0.01), line(2, 0), line(3, 167.99), line(4, 168)])
        self.record(reading(0.5, 3), reading(167.5, 90))
        entry = self.snapshot()['plans']['minimax']
        self.assertEqual(entry['week'], {'start': iso(0), 'end': snap.stamp(END)})
        self.assertEqual(sum(row['attempts'] for row in entry['usage']), 2)
        self.assertEqual(entry['ledger']['lines'], 2)

    def test_rows_are_lane_role_payer_and_another_family_stays_out(self):
        direct = {'provider': 'mm'}
        self.ingest([line(1, 1), line(2, 2), line(3, 3, role='sonnet'), line(4, 4, workspace='ws-b', **direct),
                     line(5, 5, provider='cx', model_served='gpt-6.2-sol', parser='openai-responses-sse'),
                     line(6, 6, out=None, **{'in': None}, workspace='ws-c')])
        self.record(reading(1, 10))
        entry = self.snapshot()['plans']['minimax']
        rows = {(row['lane'], row['role'], row['payer']): row for row in entry['usage']}
        self.assertEqual(sorted(rows), [('m-a:ws-a', 'haiku', 'subscription'), ('m-a:ws-a', 'sonnet', 'subscription'),
                                        ('m-a:ws-b', 'haiku', 'unknown'), ('m-a:ws-c', 'haiku', 'subscription')])
        first = rows[('m-a:ws-a', 'haiku', 'subscription')]
        self.assertEqual([first[name] for name in snap.MEASURES], [2, 200, 2000, 100, 400])
        unknown = rows[('m-a:ws-c', 'haiku', 'subscription')]
        self.assertIsNone(unknown['in'])
        self.assertIsNone(unknown['out'])

    def test_each_plan_takes_its_own_week(self):
        openai = {'provider': 'cx', 'model_served': 'gpt-6.2-sol'}
        self.ingest([line(1, 1), line(2, 30, **openai), line(3, 60, **openai)])
        other = snap.stamp(END - dt.timedelta(days=5))          # openai's reset: 48 h after minimax's week starts
        self.record(reading(1, 10), reading(30, 5, reset=other, plan='openai'))
        plans = self.snapshot()['plans']
        self.assertEqual(plans['minimax']['week']['end'], snap.stamp(END))
        self.assertEqual(plans['openai']['week']['end'], other)
        self.assertEqual(sum(row['attempts'] for row in plans['openai']['usage']), 1)    # +60 h is after it

    def test_a_reset_seen_only_for_the_running_week_places_the_closed_one(self):
        self.ingest([line(1, 1)])
        self.record(reading(170, 2, reset=snap.stamp(END + snap.WEEK)))
        entry = self.snapshot(at=END + dt.timedelta(hours=48))['plans']['minimax']
        self.assertEqual(entry['week']['end'], snap.stamp(END))
        self.assertIn('reset_inferred', entry['flags'])
        self.assertIn('no_reading', entry['flags'])             # the reading counts the next week

    def test_readings_and_their_edges(self):
        self.ingest([line(1, 0.2), line(2, 167.8)])
        self.record(reading(20, 12), reading(100, 60))
        entry = self.snapshot()['plans']['minimax']
        self.assertEqual(entry['readings'], {'count': 2, 'first': {'at': iso(20), 'used': 12},
                                             'last': {'at': iso(100), 'used': 60}})
        self.assertIn('first_reading_late', entry['flags'])
        self.assertIn('last_reading_early', entry['flags'])
        self.assertNotIn('counter_fell_before_its_reset', entry['flags'])

    def test_a_counter_that_fell_and_a_reset_that_moved_are_said(self):
        self.ingest([line(1, 1)])
        early = snap.stamp(END - dt.timedelta(days=3))
        self.record(reading(20, 80, reset=early), reading(40, 2), reading(167.5, 30))
        entry = self.snapshot()['plans']['minimax']
        self.assertIn('counter_fell_before_its_reset', entry['flags'])
        self.assertIn('reset_moved_inside_the_week', entry['flags'])
        self.assertEqual(entry['readings']['first'], {'at': iso(40), 'used': 2})

    def test_what_the_store_cannot_show_is_named(self):
        self.ingest([line(1, 50, workspace=None, cwd_tail=None)], fleet=('m-a', 'm-b'))
        self.record(reading(1, 10))
        entry = self.snapshot()['plans']['minimax']
        for flag in ('store_starts_after_the_week', 'ledger_silent_over_1h', 'blind_machines'):
            self.assertIn(flag, entry['flags'])
        self.assertEqual(entry['ledger']['blind'], ['m-b'])
        self.assertEqual(entry['ledger']['unnamed_attempts'], 1)
        text = self.run_cli()[1]
        self.assertIn('No line from: m-b', text)
        self.assertIn('is unknown, not zero', text)
        self.assertIn('No provider was asked', text)

    def test_the_silence_after_the_last_line_counts_to_the_end_of_the_week(self):
        self.ingest([line(1, 1)])
        self.record(reading(1, 10))
        entry = self.snapshot()['plans']['minimax']
        self.assertEqual(entry['ledger']['longest_silence_s'], 167 * 3600)
        self.assertIn('ledger_silent_over_1h', entry['flags'])

    def test_a_reading_that_changes_between_the_edges_changes_the_digest(self):
        self.ingest([line(1, 1)])
        self.record(reading(20, 12), reading(60, 30), reading(100, 60))
        self.assertEqual(self.run_cli('--out', self.out)[0], 0)
        self.record(reading(60, 31))            # the middle point only: count, first and last stay as they were
        code, out, _err = self.run_cli('--replay', self.out)
        self.assertEqual(code, 1, out)
        self.assertIn('minimax: digest', out)
        self.assertNotIn('minimax: readings', out)

    def test_no_weekly_reset_recorded_is_exit_3(self):
        self.ingest([line(1, 1)])
        self.record(reading(1, 10, window='5 h'))
        code, _out, err = self.run_cli()
        self.assertEqual(code, 3)
        self.assertIn('no weekly reset recorded', err)
        code, _out, err = self.run_cli('--plan', 'kimi')
        self.assertEqual((code, 'kimi' in err), (3, True))

    def test_replay_is_identical_until_the_week_changes(self):
        self.ingest([line(1, 1), line(2, 2)])
        self.record(reading(1, 10), reading(100, 60))
        self.assertEqual(self.run_cli('--out', self.out)[0], 0)
        # What arrives later, outside the week, changes nothing: a later reading, a line of the next week.
        self.record(reading(180, 1, reset=snap.stamp(END + snap.WEEK)))
        self.ingest([line(3, 170)])
        code, out, err = self.run_cli('--replay', self.out)
        self.assertEqual((code, out.startswith('identical')), (0, True), out + err)
        # A line of the week that was ingested late does.
        self.ingest([line(4, 3)])
        code, out, _err = self.run_cli('--replay', self.out)
        self.assertEqual(code, 1)
        for field in ('minimax: usage', 'minimax: digest', 'minimax: ledger'):
            self.assertIn(field, out)
        self.assertNotIn('minimax: readings', out)

    def test_the_session_map_names_a_lane_and_a_replay_takes_the_same_way(self):
        self.ingest([line(1, 1, workspace=None, cwd_tail=None, session8='cccccccc')])
        self.record(reading(1, 10))
        session_map = os.path.join(self.tmp, 'session-map.json')
        with open(session_map, 'w', encoding='utf-8') as fh:
            json.dump({'m-a:cccccccc': {'workspace': 'ws-mapped'}}, fh)
        entry = self.snapshot('--session-map', session_map, '--out', self.out)['plans']['minimax']
        self.assertEqual([row['lane'] for row in entry['usage']], ['m-a:ws-mapped'])
        self.assertEqual(entry['ledger']['unnamed_attempts'], 0)
        self.assertEqual(self.run_cli('--replay', self.out, '--session-map', session_map)[0], 0)
        code, _out, err = self.run_cli('--replay', self.out)
        self.assertEqual(code, 2)
        self.assertIn('replay it the same way', err)
        # A map that names nothing is refused, never dropped silently.
        os.remove(session_map)
        code, _out, err = self.run_cli('--session-map', session_map)
        self.assertEqual(code, 2)
        self.assertIn('names no session', err)

    def test_a_missing_store_is_exit_2_not_an_empty_week(self):
        self.record(reading(1, 10))
        code, out, err = self.run_cli()
        self.assertEqual((code, out), (2, ''))
        self.assertIn('no store at', err)


if __name__ == '__main__':
    unittest.main()
