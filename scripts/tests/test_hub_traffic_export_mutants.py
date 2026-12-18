#!/usr/bin/env python3
"""Mutation proof for the #1731 export's atomic-write pin.

On a disposable copy, run the atomicity pin green, replace os.replace by a
plain destination write, compile the mutant, and require the same named pin to
go red.  Restore the original bytes and compare their SHA-256 before finishing.

Run: python -I scripts/tests/test_hub_traffic_export_mutants.py
"""
import hashlib
import os
import py_compile
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
SCRIPTS = HERE.parent
PINS = HERE / "test_hub_traffic_export.py"
# lib/lane_table.py + lib/bare_roles.py since #1801: usage_dims.py reads the Token Plan builds
# through the shared predicate of lane_table.py.
TREE = ("usage_store.py", "usage-query.py", "hub-traffic-export.py",
        os.path.join("lib", "usage_dims.py"), os.path.join("lib", "cwd_lane.py"),
        os.path.join("lib", "lane_table.py"), os.path.join("lib", "bare_roles.py"))
PIN = "AtomicityPin.test_reader_never_sees_a_partial_destination"
OLD = "        os.replace(temporary, out)\n"
NEW = "        Path(out).write_bytes(data)\n"


def _read(path):
    with open(path, "rb") as stream:
        return stream.read()


def _write(path, data):
    with open(path, "wb") as stream:
        stream.write(data)


class AtomicWriteMutation(unittest.TestCase):
    def test_direct_destination_write_turns_the_atomicity_pin_red(self):
        with tempfile.TemporaryDirectory(prefix="hub-traffic-export-mutant-") as tmp:
            tree = Path(tmp) / "scripts"
            (tree / "tests").mkdir(parents=True)
            for relative in TREE:
                destination = tree / relative
                destination.parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(SCRIPTS / relative, destination)
            shutil.copyfile(PINS, tree / "tests" / PINS.name)
            path = tree / "hub-traffic-export.py"
            source = _read(path)
            crlf = b"\r\n" in source
            text = source.decode("utf-8").replace("\r\n", "\n")
            self.assertEqual(text.count(OLD), 1, "the exact os.replace anchor must be unique")
            pin = tree / "tests" / PINS.name

            def run_pin():
                return subprocess.run([sys.executable, "-I", str(pin), PIN], capture_output=True,
                                      text=True, encoding="utf-8", errors="replace", timeout=60)

            control = run_pin()
            self.assertEqual(control.returncode, 0,
                             "CONTROL RED -- the unmutated atomicity pin failed:\n%s" % control.stderr)
            print("[atomic-write] control: PASS")
            try:
                mutated = text.replace(OLD, NEW)
                _write(path, mutated.replace("\n", "\r\n").encode("utf-8") if crlf else mutated.encode("utf-8"))
                py_compile.compile(str(path), cfile=str(Path(tmp) / "mutant.pyc"), doraise=True)
                result = run_pin()
            finally:
                _write(path, source)
                self.assertEqual(hashlib.sha256(_read(path)).hexdigest(),
                                 hashlib.sha256(source).hexdigest(),
                                 "the source bytes were not restored")
            named = PIN.rsplit(".", 1)[-1]
            killed = result.returncode != 0 and (("FAIL: " + named) in result.stderr
                                                  or ("ERROR: " + named) in result.stderr)
            print("[atomic-write] direct write: %s; restore: SHA-256 OK"
                  % ("RED, pin named" if killed else "SURVIVED"))
            self.assertTrue(killed, "SURVIVED -- the pin stayed green with a direct write:\n%s" % result.stderr)


if __name__ == "__main__":
    unittest.main(verbosity=2)
