#!/usr/bin/env python3
"""Read-only, allow-listed read of the IIS configuration: where does a concurrency ceiling of 10 live?

Prints NUMERIC / BOOLEAN / duration attribute values of a fixed list of elements, and, for every
other attribute, its NAME only with the value replaced by ``<N chars>``. Never prints bindings,
hosts, addresses, credentials or keys: an attribute is printed by value only when its name does
not say credential AND its value matches the numeric/boolean/duration shape OR (for named
values) its element is one of the allowed ones. ``bindingInformation`` is never printed,
whatever it holds.

One gate for every printed attribute (``shown``). What it cannot do: a secret of purely numeric
shape under an attribute name that does not say credential is not told from a number.

Usage: python -I scripts/diagnostic/iis49/iis_cfg_whitelist.py <applicationHost.config>
           [--pool NAME] [--out FILE]

``--pool`` is the application pool to describe (default: models.myia.io, the site-49 pool of
the 12/12 measurement).

Exit 2 when the configuration could not be read -- a denied or failed read is a verdict, printed
and returned non-zero, never a silent empty report (a control that cannot fail proves nothing).
Exit 0 when the allow-listed report was produced.
"""
import argparse
import os
import re
import sys
import xml.etree.ElementTree as ET

NUM = re.compile(r"^(true|false|-?\d+(\.\d+)?|\d{1,3}:\d{2}:\d{2}(\.\d+)?|0x[0-9a-fA-F]+)$")
NAMED_TAGS = ("add", "application")
SAFE_NAMED = {"managedRuntimeVersion", "managedPipelineMode", "startMode", "pool", "name", "protocol",
              "loadUserProfile", "pingingEnabled", "applicationPool", "path"}
# An attribute whose (lower-cased) name is one of these, or ends with one of them, is masked
# whatever its value looks like: the 13/12 reader let a numeric password through the shape test.
CREDENTIAL = ("password", "passwd", "pwd", "secret", "key", "token", "value", "credential",
              "connectionstring", "username", "user", "apikey", "accesskey", "accountkey",
              "privatekey")


def says_credential(k):
    lk = k.lower()
    return lk in CREDENTIAL or lk.endswith(CREDENTIAL)


def shown(k, v, tag):
    """The attribute as printed: `k=v` only for an allowed value, `k=<N chars>` otherwise."""
    if k == "bindingInformation" or says_credential(k):
        return "%s=<%d chars>" % (k, len(v or ""))
    if NUM.match(v or "") or (k in SAFE_NAMED and tag in NAMED_TAGS):
        return "%s=%s" % (k, v)
    return "%s=<%d chars>" % (k, len(v or ""))


def describe(root, pool_name, max_children=40):
    """The report, as a list of lines. `root` is the parsed applicationHost.config element."""
    out = []

    def p(s=""):
        out.append(s)

    def show(path, label=None):
        el = root.find(path)
        if el is None:
            p("  %s: <absent>" % (label or path))
            return
        p("  %s:" % (label or path))
        for node in [el] + list(el.iter())[1:max_children]:
            tag = node.tag.split("}")[-1]
            p("    <%s> %s" % (tag, " ".join(shown(k, v, tag) for k, v in sorted(node.attrib.items()))))

    p("root: <%s>" % root.tag)
    p("== the site's application pool and the defaults")
    pool = None
    for add in root.iter("add"):
        if add.get("name") == pool_name:
            pool = add
            break
    if pool is None:
        p("  pool '%s': not found among <add> elements" % pool_name)
    else:
        for node in pool.iter():
            tag = node.tag.split("}")[-1]
            p("    <%s> %s" % (tag, " ".join(shown(k, v, tag) for k, v in sorted(node.attrib.items()))))
    show("system.applicationHost/applicationPools/applicationPoolDefaults", "applicationPoolDefaults")
    p("== applications bound to the pool (path only) and site limits")
    for app in root.iter("application"):
        if app.get("applicationPool") == pool_name:
            p("    <application %s pool matches>" % shown("path", app.get("path"), "application"))
    for site in root.iter("site"):
        if any(a.get("applicationPool") == pool_name for a in site.iter("application")):
            lim = site.find("limits")
            if lim is not None:
                p("    site <limits> " + " ".join(shown(k, v, "limits")
                                                   for k, v in sorted(lim.attrib.items())))
            log = site.find("logFile")
            if log is not None:
                p("    site <logFile> " + " ".join(shown(k, v, "logFile")
                                                   for k, v in sorted(log.attrib.items())))
    p("== proxy (ARR) settings")
    show("system.webServer/proxy")
    show("system.webServer/applicationRequestRouting")
    for tag in ("webFarms", "webFarm", "applicationRequestRouting", "loadBalancer", "cache"):
        els = list(root.iter(tag))
        p("  elements named <%s>: %d" % (tag, len(els)))
        for node in els[:6]:
            p("    <%s> %s" % (tag, " ".join(shown(k, v, tag) for k, v in sorted(node.attrib.items()))))
    p("== managed runtime settings (numeric only)")
    show("system.web/processModel")
    show("system.web/httpRuntime")
    p("== ASP limits (numeric only)")
    show("system.webServer/asp/limits")
    p("== fastCgi")
    p("  <application> elements in all the file: %d" % len(list(root.iter("application"))))
    return out


def main(argv):
    ap = argparse.ArgumentParser(description="allow-listed read of an IIS applicationHost.config")
    ap.add_argument("config")
    ap.add_argument("--pool", default="models.myia.io")
    ap.add_argument("--out")
    args = ap.parse_args(argv[1:])
    try:
        size = os.path.getsize(args.config)
        root = ET.parse(args.config).getroot()
    except PermissionError as e:
        lines, rc = ["READ DENIED: %s: %s" % (type(e).__name__, e)], 2
    except Exception as e:  # noqa: BLE001 -- an unreadable config is a verdict, never a traceback
        lines, rc = ["READ FAILED: %s: %s" % (type(e).__name__, str(e)[:200])], 2
    else:
        lines, rc = ["config: %d bytes" % size] + describe(root, args.pool), 0
    if args.out:
        with open(args.out, "w", encoding="utf-8") as fh:
            fh.write("\n".join(lines) + "\n")
        print("written", args.out, "lines", len(lines))
    else:
        for line in lines:
            print(line)
    return rc


if __name__ == "__main__":
    sys.exit(main(sys.argv))