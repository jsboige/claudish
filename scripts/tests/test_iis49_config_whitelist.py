#!/usr/bin/env python3
"""The allow-listed IIS configuration read: by value only when the value cannot be a secret.

One gate (``shown``) decides what a printed attribute looks like. Two ways in: the attribute's
name says credential -- masked whatever its value looks like, including a numeric password -- or
its value has the numeric/boolean/duration shape, or it is one of the named attributes of an
``<add>``/``<application>`` element. Everything else prints as ``name=<N chars>``. A config that
cannot be read exits 2: a denied read is a verdict, not an empty report.

Run: python scripts/tests/test_iis49_config_whitelist.py
"""
import contextlib
import io
import os
import sys
import tempfile
import unittest
import xml.etree.ElementTree as ET

_HERE = os.path.dirname(os.path.abspath(__file__))
_ROOT = os.path.dirname(os.path.dirname(_HERE))
sys.path.insert(0, os.path.join(_ROOT, "scripts", "diagnostic", "iis49"))

import iis_cfg_whitelist as wl  # noqa: E402

POOL_XML = """<configuration>
  <system.applicationHost>
    <applicationPools>
      <add name="models.myia.io" queueLength="1000" password="12345678"
           managedRuntimeVersion="v4.0" startMode="AlwaysRunning" />
      <applicationPoolDefaults>
        <processModel identityType="ApplicationPoolIdentity" userName="svc-probe"
                      password="Sup3rSecret!" />
      </applicationPoolDefaults>
      <applicationPool name="other" password="abcd" />
    </applicationPools>
    <sites>
      <site name="models.myia.io" id="49">
        <application path="/" applicationPool="models.myia.io" />
        <limits connectionTimeout="00:02:00" password="4321" />
        <logFile directory="C:\\inetpub\\logs" logExtFileFlags="2097151" />
      </site>
      <site name="not-mine" id="50">
        <application path="/x" applicationPool="another-pool" />
      </site>
    </sites>
  </system.applicationHost>
</configuration>"""

SECRETS = ("12345678", "Sup3rSecret!", "abcd", "4321", "svc-probe", "C:\\inetpub\\logs")


def report_of(xml):
    return "\n".join(wl.describe(ET.fromstring(xml), "models.myia.io"))


class ShownTests(unittest.TestCase):
    def test_a_binding_is_never_printed_whatever_it_holds(self):
        binding = ":443:models.myia.io"
        got = wl.shown("bindingInformation", binding, "binding")
        self.assertEqual(got, "bindingInformation=<%d chars>" % len(binding))
        self.assertNotIn("models.myia.io", got)

    def test_a_binding_is_masked_by_its_name_even_when_its_value_is_a_number(self):
        # the default-deny shape would let such a value through: the NAME is the first gate
        for value in ("443", "true", "00:02:00", "0x1F"):
            got = wl.shown("bindingInformation", value, "binding")
            self.assertEqual(got, "bindingInformation=<%d chars>" % len(value), got)

    def test_a_numeric_value_under_a_credential_name_is_still_masked(self):
        for name in ("password", "pwd", "clientSecret", "machineKey", "accessToken", "userName",
                     "connectionString", "apiKey", "key", "value"):
            got = wl.shown(name, "12345678", "add")
            self.assertEqual(got, "%s=<8 chars>" % name, "%s printed a numeric-shaped value" % name)

    def test_a_number_is_printed(self):
        self.assertEqual(wl.shown("queueLength", "1000", "add"), "queueLength=1000")
        self.assertEqual(wl.shown("enabled", "true", "add"), "enabled=true")
        self.assertEqual(wl.shown("timeout", "00:02:00", "limits"), "timeout=00:02:00")
        self.assertEqual(wl.shown("flags", "0x1F", "logFile"), "flags=0x1F")

    def test_a_named_value_is_printed_only_on_an_allowed_element(self):
        self.assertEqual(wl.shown("name", "models.myia.io", "add"), "name=models.myia.io")
        self.assertEqual(wl.shown("path", "/", "application"), "path=/")
        self.assertEqual(wl.shown("name", "models.myia.io", "site"), "name=<14 chars>")

    def test_an_unrecognised_name_is_masked(self):
        self.assertEqual(wl.shown("weirdThing", "something", "add"), "weirdThing=<9 chars>")


class DescribeTests(unittest.TestCase):
    def test_the_pool_report_prints_numbers_and_masks_credential_values(self):
        text = report_of(POOL_XML)
        self.assertIn("queueLength=1000", text)
        self.assertIn("managedRuntimeVersion=v4.0", text)
        self.assertIn("startMode=AlwaysRunning", text)
        self.assertNotIn("12345678", text)
        self.assertNotIn("Sup3rSecret!", text)

    def test_the_application_path_is_printed_and_the_site_name_is_not(self):
        text = report_of(POOL_XML)
        self.assertIn("<application path=/ pool matches>", text)
        self.assertNotIn("<application path=/x", text)

    def test_site_limits_and_log_file_go_through_the_same_gate(self):
        text = report_of(POOL_XML)
        self.assertIn("connectionTimeout=00:02:00", text)
        self.assertIn("logExtFileFlags=2097151", text)
        self.assertNotIn("4321", text)
        self.assertNotIn("C:\\inetpub\\logs", text)
        self.assertIn("directory=<%d chars>" % len("C:\\inetpub\\logs"), text)

    def test_no_secret_of_the_fixture_reaches_the_report(self):
        text = report_of(POOL_XML)
        for secret in SECRETS:
            self.assertNotIn(secret, text)

    def test_a_pool_the_file_does_not_hold_is_said_not_invented(self):
        text = "\n".join(wl.describe(ET.fromstring(POOL_XML), "absent-pool"))
        self.assertIn("pool 'absent-pool': not found among <add> elements", text)


class MainTests(unittest.TestCase):
    def _run(self, *args):
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf), contextlib.redirect_stderr(buf):
            rc = wl.main(["prog", *args])
        return rc, buf.getvalue()

    def test_a_readable_config_is_reported(self):
        with tempfile.TemporaryDirectory() as td:
            path = os.path.join(td, "applicationHost.config")
            with open(path, "w", encoding="ascii", newline="\n") as f:
                f.write(POOL_XML)
            rc, text = self._run(path)
        self.assertEqual(rc, 0)
        self.assertIn("config: %d bytes" % len(POOL_XML), text)

    def test_a_missing_file_exits_two_and_says_it(self):
        rc, text = self._run(os.path.join(tempfile.gettempdir(), "no-such-applicationHost.config"))
        self.assertEqual(rc, 2)
        self.assertIn("READ FAILED:", text)

    def test_a_directory_in_place_of_a_file_exits_two(self):
        with tempfile.TemporaryDirectory() as td:
            rc, text = self._run(td)
        self.assertEqual(rc, 2)
        # Windows raises PermissionError on a directory, other platforms OSError: the wording
        # follows the cause, the verdict is the same.
        self.assertTrue(text.startswith("READ DENIED:") or text.startswith("READ FAILED:"), text)

    def test_malformed_xml_exits_two(self):
        with tempfile.TemporaryDirectory() as td:
            path = os.path.join(td, "applicationHost.config")
            with open(path, "w", encoding="ascii", newline="\n") as f:
                f.write("<configuration><unclosed>")
            rc, text = self._run(path)
        self.assertEqual(rc, 2)
        self.assertIn("READ FAILED:", text)


if __name__ == "__main__":
    unittest.main(verbosity=1)