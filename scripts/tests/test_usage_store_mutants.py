#!/usr/bin/env python3
"""The three mutations #1698 names, each shown against the pin that must go red.

A pin that stays green with its guard broken proves nothing (measurement
protocol: "a control that cannot fail proves nothing").  For each mutant, on a
copy of the tree:

  1. CONTROL -- the unmutated copy runs the target pin: it must pass, else the
     red that follows would say nothing about the mutation;
  2. the one line is broken, the copy runs the same pin: it must fail AND name
     it;
  3. the file is written back and its digest compared with the copy taken
     before the gesture.

Run:  python scripts/tests/test_usage_store_mutants.py
"""
import hashlib
import os
import shutil
import subprocess
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPTS = os.path.dirname(HERE)
PINS = os.path.join("tests", "test_usage_store.py")

# what the copy needs to run the three pins, nothing else
TREE = ("usage_store.py", "usage-query.py", os.path.join("lib", "usage_dims.py"),
        os.path.join("lib", "cwd_lane.py"), os.path.join("lib", "blind_spot.py"), PINS)

MUTANTS = (
    # id, what is broken, file under scripts/, the line as written, what replaces it, the pin
    ("a", "the cursor is removed: every pass reads every file again",
     "usage_store.py",
     "                    return 0            # same length, other content\n        return resume\n",
     "                    return 0            # same length, other content\n        return 0\n",
     "test_pin2_incremental_reads_exactly_the_appended_lines"),
    ("b", "the aggregates leave the facts' transaction, and the pass is interrupted between the two",
     "usage_store.py",
     "            _update_aggregates(conn, before, fold_all)\n",
     '            conn.execute("COMMIT")\n            conn.execute("BEGIN IMMEDIATE")\n'
     "            _update_aggregates(conn, before, fold_all)\n",
     "test_pin4_interrupted_pass_leaves_no_trace"),
    ("c", "the Token Plan's build is classed with DeepSeek PAYG",
     os.path.join("lib", "usage_dims.py"),
     '    if m.startswith("deepseek") and m.endswith("-1017"):\n',
     "    if False:\n",
     "test_pin5_provider_family_case_table"),
)


def _read(path):
    with open(path, "rb") as fh:
        return fh.read()


def _write(path, data):
    with open(path, "wb") as fh:
        fh.write(data)


def _run_pin(tree, pin):
    done = subprocess.run([sys.executable, os.path.join(tree, *PINS.split(os.sep)), "UsageStorePins." + pin],
                          capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=900)
    return done.returncode, done.stderr


class MutationShow(unittest.TestCase):
    def test_each_mutant_is_killed_by_its_pin(self):
        tmp = tempfile.mkdtemp(prefix="usage-store-mutants-")
        tree = os.path.join(tmp, "scripts")
        shown = []
        try:
            for rel in TREE:
                dst = os.path.join(tree, rel)
                os.makedirs(os.path.dirname(dst), exist_ok=True)
                shutil.copyfile(os.path.join(SCRIPTS, rel), dst)
            for ident, what, rel, old, new, pin in MUTANTS:
                with self.subTest(mutant=ident):
                    path = os.path.join(tree, rel)
                    source = _read(path)
                    crlf = b"\r\n" in source            # the tree of a seat that checks out CRLF
                    text = source.decode("utf-8").replace("\r\n", "\n")
                    self.assertEqual(text.count(old), 1,
                                     "mutant %s: its line is not in %s exactly once" % (ident, rel))
                    code, err = _run_pin(tree, pin)
                    self.assertEqual(code, 0, "CONTROL RED -- %s does not pass on the unmutated copy:\n%s" % (pin, err))
                    try:
                        mutated = text.replace(old, new)
                        _write(path, mutated.replace("\n", "\r\n").encode("utf-8") if crlf else mutated.encode("utf-8"))
                        code, err = _run_pin(tree, pin)
                    finally:
                        _write(path, source)
                        self.assertEqual(hashlib.sha256(_read(path)).digest(), hashlib.sha256(source).digest(),
                                         "the restore of %s did not put the original bytes back" % rel)
                    killed = code != 0 and (("FAIL: " + pin) in err or ("ERROR: " + pin) in err)
                    shown.append("[mutant %s] %s | pin %s | control: pass | mutant: %s"
                                 % (ident, what, pin, "RED, the pin is named" if killed else "SURVIVED"))
                    print(shown[-1])
                    self.assertTrue(killed, "SURVIVED -- the pin stayed green with its guard broken:\n%s" % err)
        finally:
            shutil.rmtree(tmp, ignore_errors=True)
        self.assertEqual(len(shown), len(MUTANTS))


if __name__ == "__main__":
    unittest.main(verbosity=2)
