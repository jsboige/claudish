#!/usr/bin/env python3
"""key-registry.py: every way the registry and the hub can disagree, and no key value in any output."""
import contextlib
import hashlib
import importlib.util
import io
import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

spec = importlib.util.spec_from_file_location('kr', Path(__file__).resolve().parents[1] / 'key-registry.py')
kr = importlib.util.module_from_spec(spec)
spec.loader.exec_module(kr)

PLAIN, HELD = 'ck-plain-value', 'ck-held-value'


def config(**changes):
    keys = {'bot': {'key': PLAIN, 'allowModels': ['b', 'a'], 'maxConcurrency': 4},
            'friend': {'key': '${FRIEND_KEY}', 'allowModels': ['a'], 'maxConcurrency': 2}}
    return {'apiKeys': {'FRIEND_KEY': HELD}, 'inboundKeys': {**keys, **changes}}


class KeyRegistry(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.config, self.registry = Path(folder.name, 'config.json'), Path(folder.name, 'shared', 'registry.json')

    def run_main(self, content, *args):
        self.config.write_text(content if isinstance(content, str) else json.dumps(content), encoding='utf-8')
        out = io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(out), mock.patch.object(
                sys, 'argv', ['kr', '--config', str(self.config), '--registry', str(self.registry), *args]):
            code = kr.main()
        for secret in (PLAIN, HELD):
            self.assertNotIn(secret, out.getvalue())
            self.assertNotIn(secret, self.registry.read_text(encoding='utf-8') if self.registry.exists() else '')
        return code, out.getvalue()

    def fill(self, **more):
        rows = json.loads(self.registry.read_text(encoding='utf-8'))
        for row in rows.values():
            row.update({'family': 'bots', 'holders': ['m:w'], 'delivered': '23/12', **more})
        self.registry.write_text(json.dumps(rows), encoding='utf-8')

    def recorded(self):
        self.run_main(config(), '--record')
        self.fill()

    def test_a_first_record_asks_for_what_only_a_person_knows(self):
        code, text = self.run_main(config(), '--record')
        self.assertEqual(code, 1)
        self.assertEqual(text.splitlines(), ['bot: no family', 'bot: no holders', 'friend: no family', 'friend: no holders'])

    def test_agreement_is_said_and_a_reference_is_resolved(self):
        self.recorded()
        self.assertEqual(self.run_main(config()), (0, '2 keys, the registry and the hub agree\n'))
        rows = json.loads(self.registry.read_text(encoding='utf-8'))
        self.assertEqual(rows['bot']['sha256'], hashlib.sha256(PLAIN.encode()).hexdigest()[:12])
        self.assertEqual(rows['friend']['sha256'], hashlib.sha256(HELD.encode()).hexdigest()[:12])

    def test_every_disagreement_is_named(self):
        self.recorded()
        for change, expected in (
                ({'bot': {'key': 'other', 'allowModels': ['a', 'b'], 'maxConcurrency': 4}}, 'bot: sha256 is '),
                ({'bot': {'key': PLAIN, 'allowModels': ['a'], 'maxConcurrency': 4}}, "bot: allowModels is ['a'] on the hub, ['a', 'b']"),
                ({'bot': {'key': PLAIN, 'allowModels': ['a', 'b']}}, 'bot: maxConcurrency is None on the hub, 4 in'),
                ({'new': {'key': 'k', 'allowModels': ['a']}}, 'new: on the hub, not in the registry')):
            code, text = self.run_main(config(**change))
            self.assertEqual((code, len(text.splitlines())), (1, 1), text)
            self.assertIn(expected, text)
        gone = config()
        del gone['inboundKeys']['friend']
        self.assertEqual(self.run_main(gone), (1, 'friend: in the registry, no longer on the hub\n'))

    def test_a_second_record_keeps_the_hand_written_part_and_drops_a_dead_key(self):
        self.recorded()
        changed = config(bot={'key': 'other', 'allowModels': ['c'], 'maxConcurrency': 1})
        del changed['inboundKeys']['friend']
        self.assertEqual(self.run_main(changed, '--record')[0], 0)
        rows = json.loads(self.registry.read_text(encoding='utf-8'))
        self.assertEqual(list(rows), ['bot'])
        self.assertEqual((rows['bot']['family'], rows['bot']['delivered'], rows['bot']['allowModels']), ('bots', '23/12', ['c']))

    def test_a_key_held_by_the_container_is_not_given_a_fingerprint(self):
        held = config(bot={'key': '${ONLY_IN_ENV}', 'allowModels': ['a']})
        self.assertEqual(kr.measured(held)['bot']['sha256'], 'in the container environment')

    def test_an_unreadable_file_is_exit_2_and_quotes_nothing(self):
        self.assertEqual(self.run_main(config())[0], 2)                     # no registry yet: not an empty one
        for broken, name in (('{"inboundKeys": "' + PLAIN, 'JSONDecodeError'), ('{}', 'KeyError'),
                             ('{"inboundKeys": []}', 'AttributeError'), ('{"inboundKeys": {"bot": []}}', 'TypeError'),
                             (json.dumps({'inboundKeys': {'bot': {'key': PLAIN}}}), 'KeyError')):
            # the type and nothing else: the message itself could carry a piece of the file
            self.assertEqual(self.run_main(broken, '--record'), (2, f'unreadable: {name}\n'))
        self.assertFalse(self.registry.exists())


if __name__ == '__main__':
    unittest.main()
