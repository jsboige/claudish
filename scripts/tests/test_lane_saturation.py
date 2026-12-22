import contextlib
import datetime as dt
import importlib.util
import io
import json
from pathlib import Path
import sqlite3
import tempfile
import unittest
from unittest import mock

spec = importlib.util.spec_from_file_location('lane_saturation', Path(__file__).resolve().parents[1] / 'lane-saturation.py')
s = importlib.util.module_from_spec(spec)
spec.loader.exec_module(s)

NOW = dt.datetime(2026, 12, 22, 12, tzinfo=dt.timezone.utc)
DAY = '2026-12-22'


def line(minutes_ago, ctx, session='aaaaaaaa', machine='m1', **kw):
    """One ledger line, `minutes_ago` before NOW; the context is split over the three input counters."""
    row = {'v': 'usage-ledger/1', 'ts_req': (NOW - dt.timedelta(minutes=minutes_ago)).isoformat().replace('+00:00', 'Z'),
           'final': True, 'machine': machine, 'session8': session, 'role': 'sonnet', 'subagent': False,
           'provider': 'glm-coding', 'model_served': 'glm-5.4', 'in': 1000, 'cache_read': ctx - 1500, 'cache_create': 500,
           'out': 10, 'workspace': None, 'cwd_tail': 'CoursIA'}
    row.update(kw)
    return json.dumps(row)


def condensing(n, floor=80000, start=170, step=10, **kw):
    """n drops from 200k to `floor`, one every `step` minutes."""
    out = []
    for i in range(n):
        out += [line(start - i * step, 200000, **kw), line(start - i * step - 1, floor, **kw)]
    return out


class Base(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.dir = Path(tmp.name)
        self.ledger = self.dir / 'ledger'
        self.ledger.mkdir()
        self.db = s.open_store(self.dir / 'out/store.sqlite')
        self.addCleanup(self.db.close)

    def write(self, lines, day=DAY, end='\n'):
        (self.ledger / ('usage-%s.ndjson' % day)).write_bytes(('\n'.join(lines) + end).encode())

    def read(self, lines, hours=3, cache=None, seats=None):
        self.write(lines)
        s.catch_up(self.db, self.ledger, NOW)
        return s.build(self.db, NOW, hours, cache or {}, seats or {})

    def only(self, lines, **kw):
        sessions = self.read(lines, **kw)['sessions']
        self.assertEqual(len(sessions), 1)
        return sessions[0]


class CatchUp(Base):
    def state(self, db):
        return (db.execute('SELECT * FROM req ORDER BY t, session').fetchall(),
                db.execute('SELECT * FROM ledger ORDER BY day').fetchall())

    def test_any_cut_gives_the_state_of_a_single_pass(self):
        lines = condensing(2) + ['not json'] + condensing(1, start=60, session='bbbbbbbb')
        whole = ('\n'.join(lines) + '\n').encode()
        path = self.ledger / ('usage-%s.ndjson' % DAY)
        path.write_bytes(whole)
        s.catch_up(self.db, self.ledger, NOW)
        expected = self.state(self.db)
        self.assertEqual(len(expected[0]), 6)
        self.assertEqual(expected[1], [(DAY, len(whole), 1)])
        first = len(lines[0]) + 1
        # inside the first line, on its end, just after it, inside a later line, before the last newline
        for cut in (5, first - 1, first, first + 7, len(whole) - 1):
            with contextlib.closing(s.open_store(self.dir / ('cut%d.sqlite' % cut))) as db:
                path.write_bytes(whole[:cut])
                s.catch_up(db, self.ledger, NOW)
                path.write_bytes(whole)
                s.catch_up(db, self.ledger, NOW)
                self.assertEqual(self.state(db), expected, 'cut at %d' % cut)

    def test_a_pass_reads_only_what_was_added(self):
        self.write(condensing(1))
        s.catch_up(self.db, self.ledger, NOW)
        self.write(condensing(1) + condensing(1, start=60))
        with mock.patch.object(s, 'parse', side_effect=s.parse) as parse:
            s.catch_up(self.db, self.ledger, NOW)
        self.assertEqual(parse.call_count, 2)

    def test_a_shorter_file_is_read_again_from_the_start(self):
        self.write(condensing(3))
        s.catch_up(self.db, self.ledger, NOW)
        self.write(condensing(1))
        s.catch_up(self.db, self.ledger, NOW)
        self.assertEqual(self.db.execute('SELECT COUNT(*) FROM req').fetchone()[0], 2)

    def test_a_failure_leaves_neither_rows_nor_offset(self):
        # the rows are in, the offset is refused: keeping the rows would count them twice on the next pass
        self.write(condensing(1))
        self.db.execute("CREATE TRIGGER stop BEFORE INSERT ON ledger BEGIN SELECT RAISE(ABORT, 'killed'); END")
        with self.assertRaises(sqlite3.IntegrityError):
            s.catch_up(self.db, self.ledger, NOW)
        self.assertEqual(self.state(self.db), ([], []))
        self.db.execute('DROP TRIGGER stop')
        s.catch_up(self.db, self.ledger, NOW)
        self.assertEqual(len(self.state(self.db)[0]), 2)

    def test_old_days_leave_the_store(self):
        self.write(condensing(1))
        s.catch_up(self.db, self.ledger, NOW)
        s.catch_up(self.db, self.ledger, NOW + dt.timedelta(days=s.KEEP_DAYS + 1))
        self.assertEqual(self.state(self.db), ([], []))

    def test_an_attempt_that_is_not_final_is_not_a_request(self):
        lines = [line(20, 200000), line(19, 200000, final=False), line(18, 80000)]
        self.read(lines)
        self.assertEqual(self.db.execute('SELECT COUNT(*) FROM req').fetchone()[0], 2)
        self.assertEqual(self.db.execute('SELECT malformed FROM ledger').fetchone()[0], 0)


class Reading(Base):
    def test_the_rule_is_the_one_of_the_lane_board(self):
        self.assertIs(s.board.condensations, s.board.saturation.__globals__['condensations'])
        with mock.patch.object(s.board, 'condensations', return_value=None) as rule:
            self.assertEqual(self.read(condensing(2))['sessions'], [])
        rule.assert_called_once()

    def test_counts_floors_rate_and_payers(self):
        one = self.only(condensing(4, floor=80000) + condensing(3, floor=120000, start=60, provider='deepseek',
                                                                model_served='deepseek-flash'))
        self.assertEqual((one['condensations'], one['condensations_total']), (7, 7))
        self.assertEqual((one['floor_birth'], one['floor_now']), (80000, 80000))
        self.assertEqual(one['context'], 120000)
        self.assertEqual(one['payers'], [['glm-coding', 57], ['deepseek', 43]])
        # 6 requests x (1000 uncached + 500 cache writes + 10 output)
        self.assertEqual(one['payg_tokens'], 6 * 1510)
        self.assertEqual([round(x) for x in one['timeline'][0][1:]], [200000, 80000])

    def test_only_the_window_counts_but_the_birth_floor_is_kept(self):
        early = condensing(4, floor=70000, start=600)
        one = self.only(early + condensing(3, floor=100000, start=100))
        self.assertEqual((one['condensations'], one['condensations_total']), (3, 7))
        self.assertEqual((one['floor_birth'], one['floor_now']), (70000, 100000))
        self.assertEqual(one['flags'], ['plancher monté'])

    def test_the_birth_floor_is_the_middle_of_the_first_three(self):
        # a session opened by one low condensation has not climbed: 100 k is its floor from the second on
        early = [line(m, c) for m, c in ((700, 200000), (690, 70000), (680, 200000), (670, 100000), (660, 200000), (650, 110000))]
        one = self.only(early + condensing(3, floor=100000, start=100))
        self.assertEqual((one['floor_birth'], one['floor_now']), (100000, 100000))
        self.assertEqual(one['flags'], [])

    def test_a_later_request_is_not_in_the_window(self):
        one = self.only(condensing(2) + condensing(2, start=-10))
        self.assertEqual((one['condensations'], one['condensations_total']), (2, 2))

    def test_idle_time_is_not_active_time(self):
        lines = [line(170 - i, 200000 if i % 2 else 80000) for i in range(31)] + [line(5, 90000)]
        one = self.only(lines)
        # thirty minutes of work, then one gap counted ten minutes and not two hours
        self.assertAlmostEqual(one['active_h'], 40 / 60, places=2)
        self.assertEqual(one['rate_h'], round(one['condensations'] / (40 / 60), 1))

    def test_no_rate_on_a_few_minutes(self):
        self.assertIsNone(self.only(condensing(2, step=2))['rate_h'])

    def test_a_subagent_does_not_condense_but_its_payg_counts(self):
        sub = condensing(3, start=100, subagent=True, provider='deepseek', model_served='deepseek-flash')
        one = self.only([line(170, 90000), line(20, 95000)] + sub)
        self.assertEqual(one['condensations'], 0)
        self.assertEqual(one['payers'], [['glm-coding', 100]])
        self.assertEqual(one['payg_tokens'], 6 * 1510)

    def test_flags(self):
        base = {'condensations': 3, 'condensations_total': 6, 'floor_birth': 75000, 'floor_now': 90000,
                'rate_h': 4.9, 'active_h': 1}
        self.assertEqual(s.flags(base), ['plancher monté'])
        for change in ({'condensations': 2}, {'condensations_total': 5}, {'floor_now': 84999, 'floor_birth': 60000},
                       {'floor_birth': 75001}):
            self.assertEqual(s.flags({**base, **change}), [], change)
        calm = {**base, 'floor_now': 80000}
        self.assertEqual(s.flags({**calm, 'rate_h': 5}), ['rythme'])
        self.assertEqual(s.flags({**calm, 'rate_h': 5, 'active_h': .99}), [])
        self.assertEqual(s.flags({**calm, 'rate_h': None}), [])

    def first_flags(self, other):
        old = condensing(3, floor=70000, start=900) + condensing(4, floor=110000, start=170)
        return {x['session']: x for x in self.read(old + other)['sessions']}['aaaaaaaa']['flags']

    def test_a_session_the_lane_has_left_is_marked_replaced(self):
        later = [line(60, 90000, session='bbbbbbbb'), line(5, 95000, session='bbbbbbbb')]
        self.assertEqual(self.first_flags(later), ['plancher monté', 'remplacée par bbbbbbbb'])
        self.assertIn('plancher monté, remplacée par bbbbbbbb', s.render(s.build(self.db, NOW, 3, {}, {})))

    def test_a_later_session_of_another_lane_replaces_nothing(self):
        self.assertEqual(self.first_flags([line(5, 95000, session='dddddddd', cwd_tail='vllm')]), ['plancher monté'])

    def test_sessions_without_a_lane_do_not_replace_each_other(self):
        # each basket gathers sessions of several lanes: the newest one says nothing about the others
        lines = []
        baskets = ({'cwd_tail': None}, {'cwd_tail': '.tmp'}, {'machine': None, 'cwd_tail': 'docs'})
        for i, change in enumerate(baskets):
            old, new = ({**change, 'session': name + str(i)} for name in ('older00', 'newer00'))
            lines += condensing(3, floor=70000, start=900, **old) + condensing(4, floor=110000, start=170, **old)
            lines += [line(m, 90000, **new) for m in (60, 5)]
        data = {x['session']: x for x in self.read(lines)['sessions']}
        for i, lane in enumerate(('m1:(non attribué)', 'm1:(workspace illisible: .tmp)', '(machine absente):docs')):
            self.assertEqual([data[name + str(i)]['lane'] for name in ('older00', 'newer00')], [lane, lane])
            self.assertEqual(data['older00%d' % i]['flags'], ['plancher monté'], lane)

    def test_a_session_that_runs_beside_the_first_replaces_nothing(self):
        beside = [line(150, 90000, session='cccccccc'), line(5, 95000, session='cccccccc')]
        self.assertEqual(self.first_flags(beside), ['plancher monté'])


class Lanes(Base):
    def lane(self, folders, cache=None, seats=None, machine='m1', session='aaaaaaaa'):
        return s.lane_of(machine, session, folders, cache or {}, seats or {})

    def test_a_declared_folder_names_the_lane_with_its_declared_case(self):
        for folder in ('coursia', 'CoursIA'):
            self.assertEqual(self.lane([('docs', 1), (folder, 3)], seats={'m1:CoursIA': {}}), 'm1:CoursIA')

    def test_a_worktree_folder_does_not_beat_a_declared_one(self):
        self.assertEqual(self.lane([('wt-1', 50), ('coursia', 3)], seats={'m1:CoursIA': {}}), 'm1:CoursIA')

    def test_the_most_used_declared_folder_wins(self):
        seats = {'m1:CoursIA': {}, 'm1:claudish': {}}
        self.assertEqual(self.lane([('claudish', 1), ('coursia', 9)], seats=seats), 'm1:CoursIA')

    def test_a_seat_declared_on_another_machine_does_not_count(self):
        self.assertEqual(self.lane([('coursia', 3)], seats={'m2:CoursIA': {}}), 'm1:coursia')

    def test_the_session_map_serves_an_undeclared_folder(self):
        cache = {'m1:aaaaaaaa': {'workspace': 'vllm'}}
        self.assertEqual(self.lane([('src', 3)], cache=cache), 'm1:vllm')

    def test_without_map_or_seat_the_first_folder_is_shown(self):
        self.assertEqual(self.lane([('src', 1), ('docs', 9)]), 'm1:src')
        self.assertEqual(self.lane([('wt-9', 1)]), 'm1:wt-9 (worktree?)')
        self.assertEqual(self.lane([]), 'm1:(non attribué)')

    def test_a_session_fold_beats_everything(self):
        (machine, session), lane = next(iter(s.board.SESSION_FOLDS.items()))
        seats = {machine + ':other': {}}
        self.assertEqual(self.lane([('other', 9)], seats=seats, machine=machine, session=session), machine + ':' + lane)

    def test_the_folder_of_the_ledger_line_is_enough(self):
        self.assertEqual(self.only(condensing(2, cwd_tail='coursia'), seats={'m1:CoursIA': {}})['lane'], 'm1:CoursIA')


class Rendering(Base):
    def test_table_and_hidden_sessions(self):
        text = s.render(self.read(condensing(2) + condensing(1, session='bbbbbbbb')))
        self.assertIn('m1:CoursIA', text)
        self.assertIn('80 → 80', text)
        self.assertNotIn('bbbbbbbb', text)
        self.assertIn('sous 2 condensations : 1.', text)

    def test_one_lane_with_each_condensation(self):
        lines = condensing(1) + condensing(2, session='bbbbbbbb', machine='m2')
        data = self.read(lines)
        text = s.render(data, lane='M1:coursia')
        self.assertIn('`aaaaaaaa` : 09:11Z 200 → 80 k.', text)
        self.assertNotIn('bbbbbbbb', text)
        self.assertIn('Aucune session de « m9 »', s.render(data, lane='m9'))

    def test_a_silent_machine_is_named_with_its_last_request(self):
        text = s.render(self.read(condensing(1, start=600, machine='m2') + condensing(2)))
        self.assertIn('m2 depuis 22/12 02:01Z', text)
        self.assertNotIn('m1 depuis', text)

    def test_a_stale_or_empty_ledger_says_so(self):
        self.assertIn('rien n’a été mesuré', s.render(s.build(self.db, NOW, 3, {}, {})))
        self.assertIn('n’est pas à jour', s.render(self.read([line(11, 90000)])))
        self.assertNotIn('n’est pas à jour', s.render(self.read([line(11, 90000), line(9, 90000)])))

    def test_a_missing_day_of_the_window_is_named(self):
        self.assertEqual(self.read(condensing(2))['missing_days'], [])
        data = self.read(condensing(2), hours=13)
        self.assertEqual(data['missing_days'], ['2026-12-21'])
        self.assertIn('Registre absent pour : 2026-12-21', s.render(data))

    def test_unreadable_lines_are_counted(self):
        text = s.render(self.read(condensing(2) + ['{"final": true}', '[]']))
        self.assertIn('Lignes illisibles dans le registre : 2.', text)


class Command(Base):
    def run_main(self, *args):
        home = self.dir / 'home'
        out = io.StringIO()

        class Clock(dt.datetime):
            @classmethod
            def now(cls, tz=None):
                return NOW

        with mock.patch.object(s.board, 'HOME', home), mock.patch.object(s.dt, 'datetime', Clock), \
                contextlib.redirect_stdout(out):
            code = s.main(['--ledger', str(self.ledger), '--out-dir', str(self.dir / 'pub'), *args])
        self.assertEqual(code, 0)
        return out.getvalue()

    def test_the_published_file_covers_three_hours_whatever_was_asked(self):
        self.write(condensing(2, start=600) + condensing(2))
        printed = json.loads(self.run_main('--hours', '11', '--json'))
        published = json.loads((self.dir / 'pub/current.json').read_text(encoding='utf-8'))
        self.assertEqual((printed['hours'], printed['sessions'][0]['condensations']), (11, 4))
        self.assertEqual((published['hours'], published['sessions'][0]['condensations']), (3, 2))
        self.assertIn('fenêtre 3 h', (self.dir / 'pub/current.md').read_text(encoding='utf-8'))

    def test_json_follows_the_lane_filter_and_the_published_file_does_not(self):
        self.write(condensing(2) + condensing(2, session='bbbbbbbb', machine='m2'))
        self.assertEqual(len(json.loads(self.run_main('--lane', 'm2', '--json'))['sessions']), 1)
        published = json.loads((self.dir / 'pub/current.json').read_text(encoding='utf-8'))
        self.assertEqual(len(published['sessions']), 2)

    def test_a_window_longer_than_the_store_is_refused(self):
        with contextlib.redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
            s.main(['--hours', str(24 * s.KEEP_DAYS)])

    def test_a_reader_that_holds_the_file_is_waited_for(self):
        calls = []

        def atomic(path, text):
            calls.append(path.name)
            if len(calls) < 3:
                raise PermissionError
        with mock.patch.object(s.board, 'atomic', atomic), mock.patch.object(s.time, 'sleep'):
            s.publish(self.dir, 'text', {})
            self.assertEqual(calls, ['current.md'] * 3 + ['current.json'])
        with mock.patch.object(s.board, 'atomic', side_effect=PermissionError), mock.patch.object(s.time, 'sleep'):
            with self.assertRaises(PermissionError):
                s.publish(self.dir, 'text', {})

    def test_the_store_is_a_regular_database(self):
        self.write(condensing(2))
        self.run_main()
        with contextlib.closing(sqlite3.connect(self.dir / 'pub/store.sqlite')) as db:
            self.assertEqual(db.execute('SELECT COUNT(*) FROM req').fetchone()[0], 4)


if __name__ == '__main__':
    unittest.main()
