#!/usr/bin/env python3
"""plan-quotas.py: the providers' payloads, the pace, the wall, the resets that come early, DeepSeek's spend."""
import contextlib
import datetime as dt
import importlib.util
import io
import json
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest import mock

spec = importlib.util.spec_from_file_location('plan_quotas', Path(__file__).resolve().parents[1] / 'plan-quotas.py')
q = importlib.util.module_from_spec(spec)
spec.loader.exec_module(q)
NOW = None  # setUp: the run reads the real clock, and the suite can reach a test minutes after the import


def iso(hours):
    return (NOW + dt.timedelta(hours=hours)).strftime('%Y-%m-%dT%H:%M:%SZ')


def ms(hours):
    return int((NOW + dt.timedelta(hours=hours)).timestamp() * 1000)


def token(used, reset, seen, window='7d', reset_seen=None):
    """One credential of /health `anthropicUsage`, read `seen` hours from now.

    #1876 ages each field on its own: `reset_seen` lets a test read the percent before a reset and the
    reset after it. Left out, both carry the same read time, as the hub writes them on a single answer."""
    return {'slot': 1, 'windows': {window: {'utilization': used, 'resetAt': ms(reset) // 1000}},
            'readAtMs': {'windows': {window: {'utilization': ms(seen),
                                              'resetAt': ms(seen if reset_seen is None else reset_seen)}}}}


def payloads():
    return {
        'zai': {'data': {'limits': [
            {'type': 'TIME_LIMIT', 'unit': 5, 'number': 1, 'percentage': 3, 'nextResetTime': ms(500)},
            {'type': 'TOKENS_LIMIT', 'unit': 3, 'number': 5, 'percentage': 62, 'nextResetTime': ms(2)}]}},
        'minimax': {'model_remains': [
            {'model_name': 'video', 'current_interval_used_percent': '20%', 'end_time': ms(9),
             'current_weekly_used_percent': '3%', 'weekly_end_time': ms(99)},
            {'model_name': 'general', 'current_interval_used_percent': '5%', 'end_time': ms(3),
             'current_weekly_used_percent': '45%', 'weekly_end_time': ms(90)}]},
        'kimi': {'usage': {'limit': '100', 'remaining': '100', 'resetTime': iso(120)[:-1] + '.184733Z'},
                 'limits': [{'window': {'duration': 300, 'timeUnit': 'TIME_UNIT_MINUTE'},
                             'detail': {'limit': '100', 'used': '5', 'remaining': '95', 'resetTime': iso(4)}}],
                 'usages': {'limit_month_total': {'used_ratio': 0.6038, 'reset_time': iso(500)}}},
        'anthropic': {'anthropicUsage': {'credentials': [
            token(.64, 28, seen=-7), token(.74, 28, seen=-.1), token(.70, 28, seen=-2)]}},
        'openai': {'codexUsage': {'accounts': [
            {'slot': 1, 'weeklyUsedPercent': 48, 'weeklyResetAt': ms(100) // 1000, 'observedAtMs': ms(-.1)}]}},
        'deepseek': {'is_available': True, 'balance_infos': [
            {'currency': 'CNY', 'total_balance': '7.00'}, {'currency': 'USD', 'total_balance': '500.00'}]}}


def rows(*points, plan='kimi', window='semaine', reset=100):
    """[(hours ago, used), …] or [(hours ago, used, reset in hours), …] as loaded history."""
    return [{'plan': plan, 'window': window, 'used': p[1], 'reset': iso(p[2] if len(p) > 2 else reset),
             't': NOW - dt.timedelta(hours=p[0])} for p in points]


def balances(*points):
    """[(hours ago, dollars), …] as loaded history."""
    return [{'plan': 'deepseek', 'window': 'solde', 'balance': b, 't': NOW - dt.timedelta(hours=h)} for h, b in points]


class PlanQuotas(unittest.TestCase):
    def setUp(self):
        global NOW
        NOW = dt.datetime.now(dt.timezone.utc).replace(microsecond=0)
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.history = Path(temp.name) / 'sub/quotas.jsonl'

    def run_main(self, answers, *argv):
        out = io.StringIO()
        ask = mock.Mock(side_effect=answers) if isinstance(answers, Exception) else mock.Mock(return_value=answers)
        with mock.patch.object(q, 'ask', ask), contextlib.redirect_stdout(out), contextlib.redirect_stderr(out):
            code = q.main(['--history', str(self.history), *argv])
        return code, out.getvalue()

    def test_every_payload_becomes_its_gauges(self):
        gauges, failed = q.normalise(payloads())
        self.assertEqual(failed, {})
        self.assertEqual(gauges.pop(), {'plan': 'deepseek', 'window': 'solde', 'balance': 500})
        self.assertEqual([(g['plan'], g['window'], g['used'], g['reset']) for g in gauges], [
            ('zai', '5 h', 62, iso(2)), ('minimax', '5 h', 5, iso(3)), ('minimax', 'semaine', 45, iso(90)),
            ('kimi', '5 h', 5, iso(4)), ('kimi', 'semaine', 0, iso(120)), ('kimi', 'mois', 60.4, iso(500)),
            ('anthropic', 'semaine', 74, iso(28)), ('openai', 'semaine', 48, iso(100))])

    def test_the_freshest_token_speaks_for_the_anthropic_account(self):
        def read(*tokens):
            return q.read_anthropic({'anthropicUsage': {'credentials': list(tokens)}})
        # The order of the slots says nothing, nor does the highest percent: a week just reset reads lower.
        self.assertEqual([(g['window'], g['used'], g['seen']) for g in read(
            token(.02, 160, seen=-.1), token(.98, -.5, seen=-.6), token(.9, 30, seen=-3))], [('semaine', 2, iso(-.1))])
        # Each window has its own freshest token.
        self.assertEqual([(g['window'], g['used'], g['reset']) for g in read(
            token(.7, 28, seen=-1), token(.31, 2, seen=-2, window='5h'), token(.74, 28, seen=-.1))],
            [('semaine', 74, iso(28)), ('5 h', 31, iso(2))])
        # Two resets to come inside one hour: two accounts, named instead of mixed.
        two = {**payloads(), 'anthropic': {'anthropicUsage': {'credentials': [
            token(.2, 90, seen=-.1), token(.74, 28, seen=-.5)]}}}
        gauges, failed = q.normalise(two)
        self.assertNotIn('anthropic', {g['plan'] for g in gauges})
        self.assertIn('two accounts', failed['anthropic'])
        # A token without its percent or its reset is no reading; a hub that relayed nothing yet is named.
        half = token(.5, 28, seen=-.1)
        half['windows']['7d']['resetAt'] = None
        self.assertEqual(read(half, token(.4, 28, seen=-1))[0]['used'], 40)
        for silent in ({}, {'anthropicUsage': {'credentials': []}}):
            self.assertEqual(q.normalise({**payloads(), 'anthropic': silent})[1],
                             {'anthropic': 'ValueError: no gauge in the answer'})

    def test_a_reading_older_than_its_own_reset_is_said_stale(self):
        # #1967 case F: the hub dates `utilization` and `resetAt` separately, so a percent read before a
        # reset can sit beside the next week's date. It is a stale reading, never a live 90 %.
        stale = token(.9, 168, seen=-.5, reset_seen=-.05)
        row = q.read_anthropic({'anthropicUsage': {'credentials': [stale]}})[0]
        # ML: keying the freshness on the reset's own read time instead of the utilization's must go red.
        self.assertEqual(row['seen'], iso(-.5))
        # A single token no longer holds the reset it crossed — #1876 replaced the field — so the crossed
        # reset is read back from the history, which is where the old 90 % with its old date still is.
        # A reading is stamped when the task runs, not when the provider answered: the row that carries
        # the crossed reset can have been RECORDED after this percent, while still predating that reset.
        history = rows((.4, 89, -.05), plan='anthropic')
        self.assertIn('plus rien lu', q.render([row], {}, history + [{**row, 't': q.instant(row['seen'])}], NOW))
        # Its percent is also older than the reset it announces: not that window's remnant.
        late = rows((.4, 89, .3), plan='anthropic')
        self.assertNotIn('plus rien lu', q.render([row], {}, late + [{**row, 't': q.instant(row['seen'])}], NOW))
        # Without that history the row keeps its percent and its read time: no invented staleness.
        self.assertNotIn('plus rien lu', q.render([row], {}, [{**row, 't': q.instant(row['seen'])}], NOW))
        # A percent read after a passed reset is the new count, not a stale one; so is a reading taken after
        # the reset its history announced, whatever the reset says now.
        for fresh in (token(.02, 168, seen=-.02, reset_seen=-.05), token(.02, 200, seen=-.02, reset_seen=-.01)):
            row = q.read_anthropic({'anthropicUsage': {'credentials': [fresh]}})[0]
            self.assertNotIn('plus rien lu', q.render([row], {}, history + [{**row, 't': q.instant(row['seen'])}], NOW))

    def test_a_fresh_reading_stays_fresh_whatever_the_other_tokens_hold(self):
        # Review of #1968, replayed on the hub's six credentials at the weekly reset. A login that answered
        # after the reset carries the new week's count; a credential that has not spoken since keeps last
        # week's percent beside a reset that has passed. The latter says nothing about the former.
        fresh = token(.02, 168, seen=-5 / 60)
        silent = [token(used, -1, seen=-hours) for used, hours in ((.41, 3), (.66, 1), (.9, 9), (.23, 11), (.57, 6))]
        row = q.read_anthropic({'anthropicUsage': {'credentials': [fresh, *silent]}})[0]
        self.assertEqual((row['used'], row['reset'], row['seen']), (2, iso(168), iso(-5 / 60)))
        self.assertNotIn('stale_since', row)
        last_week = rows((20, 66, -1), (5, 90, -1), plan='anthropic')
        text = q.render([row], {}, last_week + [{**row, 't': q.instant(row['seen'])}], NOW)
        self.assertNotIn('plus rien lu', text)
        self.assertIn('rythme inconnu (trop peu de relevés)', text)

    def test_an_account_switch_is_neither_a_gift_nor_a_pace(self):
        # #1967 cases G and H: two accounts whose weekly resets sit inside the same ten minutes are one
        # window to `same_reset`, and still two counters. Only an identical reset keeps two rows together.
        switch = rows((1, 90, 100), (0, 5, 100.15), plan='anthropic')
        self.assertEqual(q.early_resets(switch), [])
        # A real early reset keeps its reset date: still told.
        self.assertEqual(len(q.early_resets(rows((2, 90, 100), (0, 5, 100), plan='anthropic'))), 1)
        # The check is Anthropic's alone. Every other plan has one reader, and there a reset that moved IS
        # the early reset: Codex's week and MiniMax's five hours start again, on a new date.
        codex = rows((1, 66, 91.4), (0, 1, 123.1), plan='openai')
        self.assertEqual([(a['used'], b['used']) for a, b in q.early_resets(codex)], [(66, 1)])
        minimax = rows((1.5, 60, 1), (.5, 2, 4), plan='minimax', window='5 h')
        self.assertEqual([(a['used'], b['used']) for a, b in q.early_resets(minimax)], [(60, 2)])
        text = q.render([{'plan': 'openai', 'window': 'semaine', 'used': 1, 'reset': iso(123.1)}], {}, codex, NOW)
        self.assertIn('- openai, semaine : de 66 % à 1 %', text)
        bridged = rows((1.5, 20, 100), (.6, 60, 100.05), (0, 70, 100.1), plan='anthropic')
        self.assertEqual(q.outlook(bridged, NOW, 24), (None, None, None))
        # The ten-minute tolerance still serves its only purpose: not calling one Kimi window two accounts.
        self.assertTrue(q.same_reset(iso(100), iso(100.0003)))
        self.assertTrue(q.same_reset(ms(100) // 1000, iso(100.15)))
        self.assertFalse(q.same_window(None, iso(100)))
        # No reset date on either side is no window change: the fall is told as before, and nothing throws.
        missing = rows((1, 90), (0, 5), plan='anthropic')
        for row in missing:
            row['reset'] = None
        self.assertEqual(len(q.early_resets(missing)), 1)
        self.assertTrue(q.same_window(None, None))
        bare = rows((2, 30), (0, 60))
        for row in bare:
            row['reset'] = None
        self.assertAlmostEqual(q.outlook(bare, NOW, 3)[0], 15)
        self.assertAlmostEqual(q.outlook(rows((1, 50, 100), (0, 60, 100), plan='anthropic'), NOW, 3)[0], 10)

    def test_a_full_kimi_window_comes_without_its_remaining(self):
        answers = payloads()
        detail = answers['kimi']['limits'][0]['detail']
        detail.update(used='100')
        del detail['remaining']
        self.assertEqual([(g['window'], g['used']) for g in q.read_kimi(answers['kimi'])],
                         [('5 h', 100), ('semaine', 0), ('mois', 60.4)])
        del detail['used']                      # neither of the two: not a reading, and never 0 % or 100 %
        gauges, failed = q.normalise(answers)
        self.assertNotIn('kimi', {g['plan'] for g in gauges})
        self.assertIn('kimi', failed)

    def test_a_plan_that_did_not_answer_is_named_and_the_others_stay(self):
        answers = payloads()
        answers['kimi'] = ValueError('HTTP 401')
        answers['zai'] = {'data': {}}
        del answers['minimax']
        self.assertEqual(q.normalise({**payloads(), 'zai': {'data': {'limits': []}}})[1],
                         {'zai': 'ValueError: no gauge in the answer'})
        gauges, failed = q.normalise(answers)
        self.assertEqual([g['plan'] for g in gauges], ['anthropic', 'openai', 'deepseek'])
        self.assertEqual(set(failed), {'kimi', 'zai', 'minimax'})
        self.assertIn('HTTP 401', failed['kimi'])

    def test_an_openai_percent_without_its_reset_is_not_a_reading(self):
        answers = payloads()
        del answers['openai']['codexUsage']['accounts'][0]['weeklyResetAt']
        gauges, failed = q.normalise(answers)
        self.assertNotIn('openai', {g['plan'] for g in gauges})
        self.assertIn('openai', failed)

    def test_two_openai_accounts_are_two_lines(self):
        answers = payloads()
        accounts = answers['openai']['codexUsage']['accounts']
        accounts.append({**accounts[0], 'slot': 2, 'weeklyUsedPercent': 7})
        self.assertEqual([g['plan'] for g in q.normalise(answers)[0]][-3:-1], ['openai #1', 'openai #2'])

    def test_an_openai_account_without_its_reset_is_named_beside_the_one_that_answered(self):
        answers = payloads()
        accounts = answers['openai']['codexUsage']['accounts']
        accounts.append({**accounts[0], 'slot': 2, 'weeklyResetAt': None})
        gauges, failed = q.normalise(answers)
        self.assertEqual([g['plan'] for g in gauges][-2:], ['openai #1', 'deepseek'])
        self.assertEqual(list(failed), ['openai #2'])
        code, text = self.run_main(answers)
        self.assertEqual(code, 1)
        self.assertIn('| openai #2 | — | — | — | — | **NON LU**', text)
        self.assertEqual(q.normalise({**payloads(), 'openai': {}})[1], {'openai': 'ValueError: no gauge in the answer'})

    def test_instants_in_every_form_the_providers_use(self):
        expected = dt.datetime(2026, 12, 28, 20, 8, 53, tzinfo=dt.timezone.utc)
        for value in ('2026-12-28T20:08:53Z', '2026-12-28T21:08:53+01:00', expected.timestamp(),
                      int(expected.timestamp() * 1000)):
            self.assertEqual(q.instant(value), expected, value)
        self.assertEqual(q.instant('2026-12-28T20:08:53.184733123Z').microsecond, 184733)
        self.assertIsNone(q.instant(None))
        # Two aware datetimes are equal across zones, so only the text shows a zone that was not converted.
        self.assertEqual(q.gauge('kimi', 'mois', 1, '2026-12-28T21:08:53+01:00')['reset'], '2026-12-28T20:08:53Z')
        with self.assertRaises(ValueError):
            q.instant('2026-12-28T20:08:53')

    def test_the_pace_leads_to_a_wall(self):
        pace, wall, covered = q.outlook(rows((2, 40), (1, 50), (0, 60)), NOW, 3)
        self.assertAlmostEqual(pace, 10)
        self.assertAlmostEqual(covered, 2)
        self.assertEqual(wall, NOW + dt.timedelta(hours=4))

    def test_the_pace_reads_the_window_running_now_and_the_last_hours_only(self):
        # A reset passed one hour ago: the points before it belong to another count.
        self.assertAlmostEqual(q.outlook(rows((2, 0, -1), (1, 0), (0, 5)), NOW, 3)[0], 5)
        # Same announced reset, but the counter went down: a gift starts another count too.
        self.assertAlmostEqual(q.outlook(rows((2, 90), (1, 0), (0, 5)), NOW, 3)[0], 5)
        # Four hours ago is outside three hours.
        self.assertAlmostEqual(q.outlook(rows((4, 0), (2, 40), (0, 60)), NOW, 3)[0], 10)
        # Kimi moves its own reset by a second: still the same window.
        self.assertAlmostEqual(q.outlook(rows((1, 50, 100), (0, 60, 100.0003)), NOW, 3)[0], 10)

    def test_a_short_or_flat_history_gives_no_wall(self):
        self.assertEqual(q.outlook(rows((0, 60)), NOW, 3), (None, None, None))
        self.assertEqual(q.outlook(rows((.2, 50), (0, 60)), NOW, 3), (None, None, None))
        self.assertEqual(q.outlook(rows((1, 60), (0, 60)), NOW, 3)[:2], (0, None))

    def test_a_week_is_judged_on_a_day_and_five_hours_on_the_last_three(self):
        def line(window, *points, hours=None):
            history = [{**r, 'plan': 'p', 'window': window} for r in rows(*points)]
            return q.render([{'plan': 'p', 'window': window, **{k: history[-1][k] for k in ('used', 'reset')}}],
                            {}, history, NOW, hours).splitlines()[4]
        # A burst two days ago, then a slow day that ends on three busy hours.
        burst = ((48, 0), (24, 40), (3, 43), (0, 52))
        for window in ('semaine', 'mois'):
            self.assertIn('| 0.5 (sur 24 h) |', line(window, *burst))
        self.assertIn('| 3.0 (sur 3 h) |', line('5 h', *burst))
        self.assertIn('| 3.0 (sur 3 h) |', line('semaine', *burst, hours=3))
        # A history younger than the day says how much of it was read.
        self.assertIn('| 2.0 (sur 4 h) |', line('mois', (4, 60), (0, 68)))

    def test_the_reading_says_full_wall_or_holds(self):
        def say(used, pace, wall_h, reset_h=10):
            wall = None if wall_h is None else NOW + dt.timedelta(hours=wall_h)
            return q.verdict({'used': used, 'reset': iso(reset_h)}, pace, wall, NOW)
        self.assertTrue(say(100, 5, 0).startswith('PLEIN jusqu'))
        self.assertIn('MUR vers', say(60, 10, 4))
        self.assertIn('6 h avant la remise', say(60, 10, 4))
        self.assertIn('tient', say(60, 1, 40))
        self.assertIn('rythme inconnu', say(60, None, None))
        self.assertIn('arrêt', say(60, 0, None))
        # A gauge nobody has read since its reset is neither full nor heading for a wall.
        self.assertIn('plus rien lu', say(100, 5, 0, reset_h=-1))
        self.assertIn('plus rien lu', say(60, 10, 4, reset_h=-1))

    def test_a_reset_before_its_time_is_told_from_an_announced_one(self):
        self.assertEqual(len(q.early_resets(rows((2, 100, 120), (0, 0, 120)))), 1)
        self.assertEqual(q.early_resets(rows((2, 100, -1), (0, 0, 120))), [])
        self.assertEqual(q.early_resets(rows((2, 45), (0, 44))), [])   # one point down is rounding

    def test_a_top_up_is_not_a_spend_and_older_readings_are_out(self):
        history = balances((30, 900), (20, 100), (10, 90), (9, 590), (0, 570))
        self.assertEqual(q.spent(history, NOW, 24), (30, 20))
        self.assertEqual(q.spent(history, NOW, 40)[0], 830)

    def test_the_month_comes_from_a_covered_day_only(self):
        def table(*points, hours=3):
            return q.render_spend(balances(*points), NOW, hours)[5:]
        day = (NOW + dt.timedelta(days=5)).strftime('%d/%m')
        self.assertEqual(table((24, 120), (3, 101), (0, 100)), [
            '| 3 h | 1.00 $ | — | — |', f'| 24 h | 20.00 $ | 600 $ | {day} |', '| 168 h (relevés sur 24.0 h) | 20.00 $ | — | — |'])
        self.assertEqual(table((12, 110), (3, 101), (0, 100))[1:], ['| 24 h (relevés sur 12.0 h) | 10.00 $ | — | — |'])
        self.assertEqual(table((22.9, 110), (3, 101), (0, 100))[1], '| 24 h (relevés sur 22.9 h) | 10.00 $ | — | — |')
        self.assertIn('| 24 h | 10.00 $ | 313 $ |', table((23, 110), (3, 101), (0, 100))[1])
        self.assertEqual(table((24, 100), (0, 100), hours=24)[0], '| 24 h | 0.00 $ | — | — |')
        self.assertEqual(len(table((24, 100), (0, 100), hours=24)), 2)

    def test_a_hole_in_the_last_hours_does_not_hide_the_day(self):
        table = q.render_spend(balances((24, 120), (4, 110), (0, 100)), NOW, 3)[5:]
        day = (NOW + dt.timedelta(days=5)).strftime('%d/%m')
        self.assertEqual(table, ['| 3 h (relevés sur 0.0 h) | — | — | — |', f'| 24 h | 20.00 $ | 600 $ | {day} |',
                                 '| 168 h (relevés sur 24.0 h) | 20.00 $ | — | — |'])

    def test_a_low_balance_is_said(self):
        self.assertIn('SOLDE BAS', q.render_spend(balances((0, 59.99)), NOW, 3)[1])
        self.assertNotIn('SOLDE BAS', q.render_spend(balances((0, 60)), NOW, 3)[1])

    def test_a_run_records_and_shows_what_the_history_knows(self):
        self.history.parent.mkdir()
        old = [{'ts': iso(-2), 'plan': 'kimi', 'window': 'semaine', 'used': 100.0, 'reset': iso(120)},
               {'ts': iso(-2), 'plan': 'minimax', 'window': 'semaine', 'used': 35.0, 'reset': iso(90)},
               {'ts': iso(-2.5), 'plan': 'deepseek', 'window': 'solde', 'balance': 501.25},
               {'ts': iso(-300), 'plan': 'zai', 'window': '5 h', 'used': 100.0, 'reset': iso(500)}]
        self.history.write_text(''.join(json.dumps(r) + '\n' for r in old), encoding='utf-8')
        code, text = self.run_main(payloads())
        self.assertEqual(code, 0)
        self.assertRegex(text, r'\| minimax \| semaine \| 45 % \| 5\.0 \(sur 2 h\) \|.*MUR vers')
        self.assertIn('kimi, semaine : de 100 % à 0 %', text)
        self.assertNotIn('- zai', text)                                # older than the seven days shown
        self.assertIn('solde 500.00 $\n', text)
        self.assertRegex(text, r'\| 3 h \| 1\.25 \$ \| — \| — \|\n\| 24 h \(relevés sur 2\.5 h\)')
        self.assertNotIn('| deepseek |', text)                          # money has its own table
        self.assertEqual(len(self.history.read_text(encoding='utf-8').splitlines()), 4 + 9)

    def test_a_torn_line_costs_itself_only(self):
        self.history.parent.mkdir()
        self.history.write_text('{"ts": "torn', encoding='utf-8')
        self.run_main(payloads())
        self.assertEqual(len(q.load(self.history, NOW - dt.timedelta(days=1))), 9)

    def test_no_record_leaves_no_trace_and_json_is_json(self):
        code, text = self.run_main(payloads(), '--no-record', '--json')
        self.assertEqual((code, len(json.loads(text)['gauges'])), (0, 9))
        self.assertFalse(self.history.exists())

    def test_the_exit_code_tells_a_silent_plan_from_a_missing_hub(self):
        answers = payloads()
        answers['kimi'] = ValueError('HTTP 401')
        code, text = self.run_main(answers)
        self.assertEqual(code, 1)
        self.assertIn('| kimi | — | — | — | — | **NON LU** : ValueError: HTTP 401 |', text)
        code, text = self.run_main(OSError('docker : FileNotFoundError'))
        self.assertEqual(code, 2)
        self.assertIn('pas de hub', text)
        with self.assertRaises(SystemExit), contextlib.redirect_stderr(io.StringIO()):
            q.main(['--hours', '0'])

    def test_the_container_is_asked_once_and_its_refusal_is_a_missing_hub(self):
        done = subprocess.CompletedProcess(
            [], 0, '{"plan":"zai","payload":{"a":1}}\n{"plan":"kimi","error":"no key"}\n', '')
        with mock.patch.object(q.subprocess, 'run', return_value=done) as run, \
                mock.patch.object(q.urllib.request, 'urlopen', side_effect=OSError('refused')):
            answers = q.ask('hub', 'http://x')
        self.assertEqual(run.call_args.args[0][:5], ['docker', 'exec', 'hub', 'node', '-e'])
        self.assertEqual(answers['zai'], {'a': 1})
        self.assertEqual(str(answers['kimi']), 'no key')
        self.assertIsInstance(answers['openai'], OSError)
        self.assertIsInstance(answers['anthropic'], OSError)
        health = io.BytesIO(json.dumps({'codexUsage': {}, 'anthropicUsage': {}}).encode())
        with mock.patch.object(q.subprocess, 'run', return_value=done), \
                mock.patch.object(q.urllib.request, 'urlopen', return_value=health):
            answers = q.ask('hub', 'http://x')
        self.assertEqual(answers['anthropic'], {'codexUsage': {}, 'anthropicUsage': {}})
        self.assertEqual(answers['openai'], answers['anthropic'])
        for failure in (subprocess.CompletedProcess([], 1, '', '\nNo such container: hub\n'), FileNotFoundError()):
            kind = 'side_effect' if isinstance(failure, Exception) else 'return_value'
            with mock.patch.object(q.subprocess, 'run', **{kind: failure}), self.assertRaises(OSError):
                q.ask('hub', 'http://x')


if __name__ == '__main__':
    unittest.main()
