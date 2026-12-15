"""Synthetic-only tests for the privacy-preserving harness floor reader."""
import importlib.util
import json
from datetime import datetime, timedelta, timezone
from pathlib import Path
import tempfile
import unittest

SPEC = importlib.util.spec_from_file_location('floor_report', Path(__file__).resolve().parents[1] / 'harness-floor-report.py')
floor = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(floor)


RO = '<system-reminder>'
RC = '</system-reminder>'
CARR = 'Contents of C:/private-dir/MEMORY.md:\n' + 'm' * 20 + '\n'
LHEAD = 'The following deferred tools are now available via ToolSearch.\n'
SUM = 'This session is being continued from a previous conversation that ran out of context.\n' + 'p' * 30


class FloorReportTests(unittest.TestCase):
    def test_X_privacy(self):
        content = RO + floor.SKILL_BLOCK + ' x.\n### Skill: C:/Users/PRIVATE/report v2\n' + 'a' * 20 + RC
        result = floor.decompose({'messages': [{'role': 'user', 'content': content}]})
        self.assertEqual(list(result['messages']['skills']), ['(preamble)', 'unknown'])
        self.assertNotIn('PRIVATE', repr(result))

    def test_X_summary_once(self):
        content = SUM[:60] + '\n' + RO + CARR + RC + floor.SKILL_BLOCK + ' x.\n### Skill: s\n' + 'a' * 20
        messages = [{'role': 'user', 'content': content}]
        result = floor.decompose({'messages': messages})
        self.assertEqual(result['messages']['categories']['summary'], 61)
        self.assertEqual(result['messages']['chars'], len(floor.encoded(messages)) - len(CARR))

    def test_X_sections(self):
        messages = [{'role': 'user', 'content': RO + CARR + RC},
                    {'role': 'user', 'content': LHEAD + 'mcp__z__late\n' + '\nafter'}]
        body = {'messages': messages}
        result = floor.decompose(body)
        self.assertEqual(sum(result[k]['chars'] for k in ('system', 'tools', 'messages')),
                         sum(len(floor.encoded(body.get(k) or [])) for k in ('system', 'tools', 'messages')))
        self.assertEqual(result['messages']['chars'], len(floor.encoded(messages)) - len(CARR) - 13)

    def test_X_listing_overlap(self):
        content = RO + CARR + LHEAD + 'mcp__s__t\n' + RC
        result = floor.decompose({'messages': [{'role': 'user', 'content': content}]})
        self.assertEqual(result['tools']['deferred_names'], [])
        # The group may exist with value zero on the head.
        self.assertEqual(result['tools']['groups'].get('deferred_listing', 0), 0)

    def test_X_listing_masked(self):
        messages = [{'role': 'user', 'content': RO + LHEAD + 'mcp__z__late\n' + RC}]
        result = floor.decompose({'messages': messages})
        self.assertEqual(result['messages']['categories']['reminders'], len(RO) + len(LHEAD) + len(RC))
        self.assertEqual(result['tools']['deferred_names'], ['mcp__z__late'])
        self.assertEqual(result['messages']['chars'], len(floor.encoded(messages)) - 13)

    def test_X_skill_end(self):
        content = RO + floor.SKILL_BLOCK + ' x.\n### Skill: a\n' + 'a' * 20 + '\n' + RC + 'TRAILING PLAIN TEXT'
        result = floor.decompose({'messages': [{'role': 'user', 'content': content}]})
        self.assertEqual(result['messages']['skills']['a'], 34)

    def test_X_reminder_once(self):
        block = RO + floor.SKILL_BLOCK + ' in this session.\n### Skill: one\n' + 'a' * 100 + '\n' + RC
        result = floor.decompose({'messages': [{'role': 'user', 'content': block}]})
        self.assertEqual(result['messages']['categories']['reminders'], len(RO) + len(RC))
        self.assertEqual(result['messages']['categories']['skills_reinjected'], len(block) - len(RO) - len(RC))

    def test_accounting_and_privacy(self):
        body = {'system': 'base', 'tools': [{'name': 'mcp__test__ping'}],
                'messages': [{'role': 'user', 'content': '<system-reminder>Contents of C:/Users/PRIVATE/MEMORY.md:\nsecret content\n</system-reminder>'},
                             {'role': 'user', 'content': 'The following deferred tools are now available via ToolSearch.\nmcp__test__later\n\nend'}]}
        result = floor.decompose(body)
        for section in ('system', 'tools', 'messages'):
            groups = result[section]['groups' if section == 'tools' else 'categories']
            self.assertEqual(sum(groups.values()), result[section]['chars'])
            self.assertGreaterEqual(min(groups.values()), 0)
        self.assertIn('memory/MEMORY.md', result['system']['carriers'])
        self.assertEqual(result['tools']['deferred_names'], ['mcp__test__later'])
        self.assertNotIn('PRIVATE', json.dumps(result))
        self.assertNotIn('secret content', json.dumps(result))

    def test_last_drop_of_latest_session_dominant_role(self):
        t = datetime(2026, 1, 1, tzinfo=timezone.utc)
        def item(sec, sid, role, tok):
            return {'time': t + timedelta(seconds=sec), 'sid': sid, 'role': role, 'tokens': tok, 'source': 'ledger'}
        rows = [item(0, 'old', 'sonnet', 180000), item(1, 'new', 'sonnet', 120000),
                item(2, 'new', 'haiku', 8000), item(3, 'new', 'sonnet', 60000),
                item(4, 'new', 'sonnet', 110000), item(5, 'new', 'sonnet', 50000)]
        chosen, role, why = floor.select(rows)
        self.assertEqual((chosen['time'], role, why), (t + timedelta(seconds=5), 'sonnet', 'after_last_measured_drop'))

    def test_response_header_and_instance(self):
        with tempfile.TemporaryDirectory() as d:
            p = Path(d) / 'response.sse'
            p.write_text('# parser=anthropic model=x reqN=7 pid=1\n# instance=life-a\ndata: {"type":"message_start","message":{"usage":{"input_tokens":123}}}\n', encoding='utf-8')
            self.assertEqual(floor.response_usage(p, '1', '7', 'life-a'), 123)
            self.assertIsNone(floor.response_usage(p, '1', '8', 'life-a'))
            self.assertIsNone(floor.response_usage(p, '1', '7', 'life-b'))

    def test_report_sums_and_redacts_values(self):
        with tempfile.TemporaryDirectory() as d:
            p = Path(d) / 'capture.json'
            secret = 'sk-secret-not-for-output'
            body = {'model': secret, 'system': 'Private ' + secret,
                    'tools': [{'name': secret, 'description': secret}, {'name': 'mcp__test__ping', 'description': secret}],
                    'messages': [{'role': 'user', 'content': secret}]}
            p.write_text(json.dumps({'body': body}), encoding='utf-8')
            item = {'path': p, 'sid': 'abcdef12', 'time': datetime.now(timezone.utc),
                    'role': floor.role(secret), 'tokens': 12345, 'source': 'ledger', 'called': set()}
            report = floor.build({('machine', 'workspace'): [item]}, {}, 3)
            row = report['seats'][0]
            self.assertEqual(sum(row['breakdown'][k]['estimated_tokens'] for k in ('system', 'tools', 'messages')), 12345)
            self.assertNotIn(secret, json.dumps(report))
            self.assertNotIn(secret, floor.markdown(report))

    def test_calls_window_and_coursia_exception(self):
        with tempfile.TemporaryDirectory() as d:
            p = Path(d) / 'capture.json'
            body = {'system': '', 'messages': [], 'tools': [
                {'name': 'mcp__called__ping'}, {'name': 'mcp__unused__ping'},
                {'name': 'mcp__jupyter-papermill__ping'}]}
            p.write_text(json.dumps({'body': body}), encoding='utf-8')
            t = datetime.now(timezone.utc)
            item = {'path': p, 'sid': 'a', 'time': t, 'role': 'sonnet', 'tokens': 10000,
                    'source': 'ledger', 'called': set()}
            older = {**item, 'sid': 'b', 'time': t - timedelta(seconds=1), 'called': {'mcp__called__ping'}}
            row = floor.build({('host', 'coursia-1'): [older, item]}, {}, 3)['seats'][0]
            recs = ' '.join(row['recommendations'])
            self.assertIn('unused', recs)
            self.assertNotIn('called;', recs)
            self.assertNotIn('jupyter-papermill', recs)

    def test_excludes_subagent(self):
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            body = {'model': 'claude-sonnet-5', 'metadata': {'user_id': json.dumps({'session_id': 'abcdef12-0000'})},
                    'system': 'Primary working directory: D:/dev/workspace\n', 'messages': []}
            for i, sub in enumerate((False, True)):
                env = {'machine': 'host', 'cc_is_subagent': sub, 'body': body}
                (root / f'req-1-{i+1}-2026-01-01T00-00-0{i}-000Z-src.json').write_text(json.dumps(env), encoding='utf-8')
            start = datetime(2026, 1, 1, tzinfo=timezone.utc)
            rows, counts = floor.scan(root, start, start + timedelta(minutes=3), {})
            self.assertEqual(len(rows[('host', 'workspace')]), 1)
            self.assertEqual(counts['subagents_excluded'], 1)

    def test_ledger_subagent_is_excluded_without_billing_header(self):
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            body = {'model': 'claude-sonnet-5', 'metadata': {'user_id': json.dumps({'session_id': 'abcdef12-0000'})},
                    'system': 'Primary working directory: D:/dev/workspace\n', 'messages': []}
            (root / 'req-1-0001-2026-01-01T00-00-00-000Z-src.json').write_text(
                json.dumps({'machine': 'host', 'instanceId': 'life', 'body': body}), encoding='utf-8')
            stamp = datetime(2026, 1, 1, tzinfo=timezone.utc)
            ledger = {('life', 1): [(stamp, 0, {'machine': 'host', 'session8': 'abcdef12', 'subagent': True})]}
            rows, counts = floor.scan(root, stamp, stamp + timedelta(minutes=3), ledger)
            self.assertFalse(rows)
            self.assertEqual(counts['subagents_excluded'], 1)

    def test_ledger_supplies_role_for_a_non_native_model(self):
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            body = {'model': 'provider@concrete', 'metadata': {'user_id': json.dumps({'session_id': 'abcdef12-0000'})},
                    'system': 'Primary working directory: D:/dev/workspace\n', 'messages': []}
            (root / 'req-1-0001-2026-01-01T00-00-00-000Z-src.json').write_text(
                json.dumps({'machine': 'host', 'instanceId': 'life', 'body': body}), encoding='utf-8')
            stamp = datetime(2026, 1, 1, tzinfo=timezone.utc)
            ledger = {('life', 1): [(stamp, 123, {'machine': 'host', 'session8': 'abcdef12', 'role': 'sonnet'})]}
            rows, _ = floor.scan(root, stamp, stamp + timedelta(minutes=3), ledger)
            self.assertEqual(rows[('host', 'workspace')][0]['role'], 'sonnet')

    def test_main_writes_per_seat_without_disclosing_capture(self):
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            captures = root / 'captures'
            captures.mkdir()
            out = root / 'out'
            publish = root / 'published' / 'harness'
            publish.parent.mkdir()
            secret = 'sk-secret-content-to-hide'
            now = datetime.now(timezone.utc) - timedelta(minutes=1)
            ts = now.strftime('%Y-%m-%dT%H-%M-%S-') + f'{now.microsecond // 1000:03d}Z'
            env = {'machine': 'host', 'body': {'model': 'claude-sonnet-5',
                    'metadata': {'user_id': json.dumps({'session_id': 'abcdef12-0000-0000-0000-000000000000'})},
                    'system': 'Primary working directory: D:/dev/workspace\n' + secret,
                    'messages': [], 'tools': []}}
            (captures / f'req-1-0001-{ts}-src.json').write_text(json.dumps(env), encoding='utf-8')
            self.assertEqual(floor.main([str(captures), '--output-dir', str(out), '--publish-dir', str(publish)]), 0)
            for dest, names in ((out, ('harness-floor.json', 'harness-floor.md', 'host__workspace.md')),
                                (publish, ('harness-floor.md', 'host__workspace.md'))):
                for name in names:
                    contents = (dest / name).read_text(encoding='utf-8')
                    self.assertNotIn(secret, contents)
                    self.assertNotIn('D:/dev/', contents)
            self.assertFalse((publish / 'harness-floor.json').exists())

    def test_scan_pairs_response_by_header_not_filename(self):
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            req = {'instanceId': 'life-a', 'machine': 'machine-a', 'body': {
                'model': 'claude-sonnet-5',
                'metadata': {'user_id': json.dumps({'session_id': 'abcdef12-0000-0000-0000-000000000000'})},
                'system': 'Primary working directory: D:/dev/workspace\n', 'messages': [], 'tools': []}}
            (root / 'req-1-0007-2026-01-01T00-00-00-000Z-src.json').write_text(json.dumps(req), encoding='utf-8')
            (root / 'resp-1-r99-2026-01-01T00-00-01-000Z-parser-model.sse').write_text(
                '# parser=anthropic model=x reqN=7 pid=1\n# instance=life-a\ndata: {"type":"message_start","message":{"usage":{"input_tokens":123}}}\n', encoding='utf-8')
            start = datetime(2026, 1, 1, tzinfo=timezone.utc)
            rows, counts = floor.scan(root, start, start + timedelta(minutes=3), {})
            self.assertEqual(rows[('machine-a', 'workspace')][0]['tokens'], 123)

    def test_levers_ranked_by_tokens_across_categories(self):
        # A large message remainder outranks MEMORY.md, which outranks
        # an unused MCP server: the first recommendation is the largest lever.
        with tempfile.TemporaryDirectory() as d:
            p = Path(d) / 'capture.json'
            body = {'system': '', 'tools': [{'name': 'mcp__unused__ping'}],
                    'messages': [{'role': 'user', 'content': '<system-reminder>Contents of C:/x/MEMORY.md:\n' + 'm' * 12000 + '\n</system-reminder>'},
                                 {'role': 'assistant', 'content': 'r' * 60000}]}
            p.write_text(json.dumps({'body': body}), encoding='utf-8')
            item = {'path': p, 'sid': 'abcdef12', 'time': datetime.now(timezone.utc),
                    'role': 'sonnet', 'tokens': None, 'source': None, 'called': set()}
            row = floor.build({('host', 'workspace'): [item]}, {}, 3)['seats'][0]
            recs = row['recommendations']
            self.assertTrue(recs[0].startswith('Message remainder'), recs)
            # A single request is not a measured floor: the label must not claim one.
            self.assertIn('no compaction in window', recs[0])
            self.assertTrue(recs[1].startswith('MEMORY.md'), recs)
            self.assertIn('unused', recs[2])
            sizes = [lever['tokens'] for lever in row['levers']]
            self.assertEqual(sizes, sorted(sizes, reverse=True))

    def test_reinjected_skill_bodies_are_split_by_name(self):
        # The block after a compaction: preamble, two skill sections, then a
        # recognized harness section that is not a skill (#1755).
        listing = 'The following skills are available for use with the Skill tool:\n' + '- a\n' * 100
        block = ('<system-reminder>The following skills were invoked EARLIER in this session.\n\n'
                 '### Skill: coordinate\nPath: x\n' + 'c' * 9000 + '\n\n'
                 '### Skill: pr-review\nPath: y\n' + 'p' * 3000 + '\n' + listing + '</system-reminder>')
        # A carrier inside a section runs to the reminder close; it stays a carrier.
        carried = ('<system-reminder>The following skills were invoked EARLIER.\n'
                   '### Skill: worker\n' + 'w' * 700 + '\nContents of C:/x/MEMORY.md:\n' + 'm' * 500 + '\n</system-reminder>')
        body = {'system': '', 'tools': [], 'messages': [{'role': 'user', 'content': block}, {'role': 'user', 'content': carried}]}
        result = floor.decompose(body)
        cats = result['messages']['categories']
        self.assertEqual(sum(cats.values()), result['messages']['chars'])
        self.assertGreaterEqual(min(cats.values()), 0)
        skills = result['messages']['skills']
        self.assertEqual(set(skills), {'(preamble)', 'coordinate', 'pr-review', 'worker'})
        self.assertGreater(skills['coordinate'], 9000)
        self.assertLess(skills['pr-review'], 3100)
        self.assertLess(skills['worker'], 800)
        self.assertIn('memory/MEMORY.md', result['system']['carriers'])
        self.assertEqual(cats['skills_reinjected'], sum(skills.values()))
        # The listing ends the block: it is not a skill and stays in reminders.
        self.assertGreaterEqual(cats['reminders'], len(listing))
        self.assertLess(cats['reminders'], len(listing) + 100)
        with tempfile.TemporaryDirectory() as d:
            p = Path(d) / 'capture.json'
            p.write_text(json.dumps({'body': body}), encoding='utf-8')
            item = {'path': p, 'sid': 'abcdef12', 'time': datetime.now(timezone.utc),
                    'role': 'sonnet', 'tokens': None, 'source': None, 'called': set()}
            row = floor.build({('host', 'workspace'): [item]}, {}, 3)['seats'][0]
            self.assertEqual(sum(row['breakdown']['messages']['skill_tokens'].values()),
                             row['breakdown']['messages']['category_tokens']['skills_reinjected'])
            self.assertTrue(row['recommendations'][0].startswith('Invoked skill bodies'), row['recommendations'])
            self.assertIn('coordinate', row['recommendations'][0])
            self.assertIn('| skill | coordinate |', floor.markdown(floor.build({('host', 'workspace'): [item]}, {}, 3)))

    def test_worktree_seat_folds_to_its_lane(self):
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            body = {'model': 'claude-sonnet-5', 'metadata': {'user_id': json.dumps({'session_id': 'abcdef12-0000'})},
                    'system': 'Primary working directory: D:/dev/wt-1701\n', 'messages': []}
            (root / 'req-1-0001-2026-01-01T00-00-00-000Z-src.json').write_text(
                json.dumps({'machine': 'myia-po-2024', 'body': body}), encoding='utf-8')
            start = datetime(2026, 1, 1, tzinfo=timezone.utc)
            rows, _ = floor.scan(root, start, start + timedelta(minutes=3), {})
            self.assertEqual(list(rows), [('myia-po-2024', 'claudish')])

    def test_ledger_keeps_final_and_normalizes_counter(self):
        with tempfile.TemporaryDirectory() as d:
            p = Path(d) / 'ledger.ndjson'
            row = {'v': 1, 'ts_req': '2026-01-01T00:00:00Z', 'instance': 'life',
                   'req_n': 7, 'session8': 'abcdef12', 'in': 100, 'final': True}
            p.write_text(json.dumps(row) + '\n' + json.dumps({**row, 'final': False}) + '\n', encoding='utf-8')
            rows = floor.load_ledger([p])
            self.assertEqual(len(rows[('life', 7)]), 1)
            self.assertEqual(rows[('life', 7)][0][1], 100)


if __name__ == '__main__':
    unittest.main()
