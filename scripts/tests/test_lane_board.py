import datetime as dt
import importlib.util
from pathlib import Path
import unittest

spec = importlib.util.spec_from_file_location('lane_board', Path(__file__).resolve().parents[1] / 'lane-board.py')
b = importlib.util.module_from_spec(spec)
spec.loader.exec_module(b)


class BoardTests(unittest.TestCase):
    def row(self, minute, ctx, **kw):
        return {'_time':dt.datetime(2026,12,15,tzinfo=dt.timezone.utc)+dt.timedelta(minutes=minute), 'in':ctx, 'role':'sonnet', **kw}

    def test_compaction_floor_and_interval(self):
        rows = [self.row(0,197000), self.row(1,87000), self.row(20,197000), self.row(21,87000), self.row(40,197000), self.row(41,1000)]
        s = b.saturation(rows)
        self.assertEqual(s['compactions'], 2)
        self.assertEqual(s['floor'], 87000)
        self.assertEqual(s['interval_min'], 20)

    def test_join_fold_and_unattributed(self):
        cache = b.merge_sessions({}, {'myia-po-2024:wt-1701:123456789':{'n':3}})
        self.assertEqual(b.seat_for({'machine':'myia-po-2024','session8':'12345678'}, cache), 'myia-po-2024:claudish')
        self.assertEqual(b.seat_for({'machine':'myia-po-2028','session8':'7ded875b'}, {}), 'myia-po-2028:CoursIA-2')
        self.assertEqual(b.seat_for({'machine':'m','session8':'x'}, {}), 'm:(non attribué)')
        self.assertEqual(b.fold('m','wt-other','x'),'wt-other (worktree?)')

    def test_render(self):
        board={'generated_utc':'now','hours':6,'sources':'test','flags':[],'lanes':{'m:w':{}}}
        md, html = b.render(board)
        self.assertIn('m:w',md)
        self.assertIn('m:w',html)
        self.assertEqual(len([s for s in md.splitlines() if s.startswith('|')]),5)

    def test_trailers(self):
        pr={'commits':[{'messageHeadline':'fix', 'messageBody':'Body\n\nLane: myia-po-2025:claudish\nCo-Authored-By: x'}]}
        self.assertEqual(b.pr_lanes(pr), {'myia-po-2025:claudish'})
        self.assertEqual(b.pr_lanes({'commits':[]}),set())

    def test_declarations(self):
        self.assertEqual(b.declarations_text({'seats':{'m:w':{'crons':[{'recurring':True,'expr':'7 */3 * * *'}]}}}), 'm:w=7 */3 * * *\n')

    def test_probe_absent(self):
        import tempfile
        from unittest.mock import patch
        with tempfile.TemporaryDirectory() as tmp, patch.object(b, 'ROOT', Path(tmp)):
            self.assertEqual(b.probe([],Path(tmp)/'live',{},tmp)[1], 'sonde absente (#1748)')


if __name__ == '__main__': unittest.main()
