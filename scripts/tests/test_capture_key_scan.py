#!/usr/bin/env python3
"""Pins for scripts/capture-key-scan.py — the organ that finds secrets in hub
captures and moves the hit files out of the compaction's way.

The load-bearing property is the negative one: no secret VALUE and no DIGEST
of a value ever reaches the TSV or stdout, whatever the scan finds. Then the
counts, the selection by the file name's timestamp, the machine filter, the
shape bounds, the refusals, and the quarantine's re-hash discipline.

All secrets here are synthetic. Run: python scripts/tests/test_capture_key_scan.py
"""
import contextlib
import hashlib
import importlib.util
import io
import json
import os
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
spec = importlib.util.spec_from_file_location(
    "capture_key_scan", os.path.join(HERE, "..", "capture-key-scan.py"))
cks = importlib.util.module_from_spec(spec)
spec.loader.exec_module(cks)

SECRET_A = "ck-SYNTHETIC-alpha-0123456789abcdef"
SECRET_B = "sk-SYNTHETIC-bravo-fedcba9876543210"
PROXY_TOKEN = "Q7" * 32  # 64 chars, the cluster-key shape


def _corpus(tmp):
    cap = os.path.join(tmp, "captures")
    os.makedirs(cap)
    cfg = os.path.join(tmp, "config.json")
    with open(cfg, "w", encoding="utf-8") as fh:
        json.dump({"apiKeys": {"KEY_A": SECRET_A, "KEY_B": SECRET_B, "SHORT": "abc",
                               "REF": "${KEY_A}"}}, fh)

    def put(name, machine, body):
        with open(os.path.join(cap, name), "w", encoding="utf-8") as fh:
            fh.write(json.dumps({"machine": machine}) + "\n" + body)

    put("req-1-1-2026-11-29T10-00-00-000Z-direct.json", "seat-a", f"tool_result {SECRET_A} and again {SECRET_A}")
    put("resp-1-1-2026-11-29T10-00-01-000Z-direct.json", "seat-a", "nothing here")
    put("req-2-1-2026-11-29T11-00-00-000Z-direct.json", "seat-b", f"{SECRET_B} x-proxy-key: {PROXY_TOKEN}\n")
    put("req-3-1-2026-11-28T23-59-59-000Z-direct.json", "seat-a", SECRET_A)  # other day
    put("req-4-1-2026-11-29T12-00-00-000Z-direct.json", "seat-a", '"x-proxy-key": "' + "a" * 63 + '"')
    put("req-5-1-2026-11-29T12-30-00-000Z-direct.json", "seat-a", '"x-proxy-key": "' + "a" * 65 + '"')
    with open(os.path.join(cap, "compaction.log"), "w") as fh:
        fh.write(SECRET_A)  # not a capture name: never selected
    return cap, cfg


def run(argv):
    out, err = io.StringIO(), io.StringIO()
    with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
        rc = cks.main(argv)
    return rc, out.getvalue(), err.getvalue()


def rows(tsv):
    with open(tsv, encoding="utf-8") as fh:
        lines = [l.rstrip("\n").split("\t") for l in fh]
    head = lines[0]
    return [dict(zip(head, l)) for l in lines[1:]]


def forbidden_strings():
    out = []
    for v in (SECRET_A, SECRET_B, PROXY_TOKEN):
        d = hashlib.sha256(v.encode()).hexdigest()
        out += [v, d[:8], d]
    return out


def test_scan_counts_names_never_values():
    with tempfile.TemporaryDirectory() as tmp:
        cap, cfg = _corpus(tmp)
        tsv = os.path.join(tmp, "hits.tsv")
        rc, out, err = run(["scan", "--dir", cap, "--day", "2026-11-29", "--config", cfg,
                            "--names", "KEY_A,KEY_B", "--shape", "proxy-key", "--out", tsv])
        assert rc == 3, (rc, out, err)
        r = {x["name"]: x for x in rows(tsv)}
        assert set(r) == {"req-1-1-2026-11-29T10-00-00-000Z-direct.json",
                          "req-2-1-2026-11-29T11-00-00-000Z-direct.json"}, sorted(r)
        assert r["req-1-1-2026-11-29T10-00-00-000Z-direct.json"]["KEY_A"] == "2"
        assert r["req-2-1-2026-11-29T11-00-00-000Z-direct.json"]["KEY_B"] == "1"
        assert r["req-2-1-2026-11-29T11-00-00-000Z-direct.json"]["shape:proxy-key"] == "1"
        with open(tsv, encoding="utf-8") as fh:
            published = fh.read() + out + err
        for s in forbidden_strings():
            assert s not in published, "a secret value or its digest reached the output"


def test_shape_bounds_63_and_65_are_not_the_cluster_key():
    rx = cks.SHAPES["proxy-key"]
    assert rx.search(('{\\"x-proxy-key\\": \\"' + PROXY_TOKEN + '\\"}').encode())
    assert rx.search(("ANTHROPIC_CUSTOM_HEADERS=x-proxy-key: " + PROXY_TOKEN + "\\n").encode())
    assert not rx.search(('"x-proxy-key": "' + "a" * 63 + '"').encode())
    assert not rx.search(('"x-proxy-key": "' + "a" * 65 + '"').encode())


def test_window_and_machine_filter():
    with tempfile.TemporaryDirectory() as tmp:
        cap, cfg = _corpus(tmp)
        tsv = os.path.join(tmp, "hits.tsv")
        rc, out, _ = run(["scan", "--dir", cap, "--from", "2026-11-29T10-30-00", "--config", cfg,
                          "--names", "KEY_A,KEY_B", "--out", tsv])
        assert rc == 3 and [x["name"][:5] for x in rows(tsv)] == ["req-2"], out
        rc, out, _ = run(["scan", "--dir", cap, "--to", "2026-11-29T10-30-00", "--day", "2026-11-29",
                          "--config", cfg, "--names", "KEY_A,KEY_B", "--out", tsv])
        assert rc == 3 and [x["name"][:5] for x in rows(tsv)] == ["req-1"], out
        rc, out, _ = run(["scan", "--dir", cap, "--day", "2026-11-29", "--config", cfg,
                          "--names", "KEY_B", "--machine", "seat-a", "--out", tsv])
        assert rc == 0 and rows(tsv) == [] and "no hit" in out, out
        rc, _, _ = run(["scan", "--dir", cap, "--day", "2026-11-29", "--kinds", "resp",
                        "--config", cfg, "--names", "KEY_A", "--out", tsv])
        assert rc == 0, "resp-only selection must not read req files"


def test_refusals_are_instrument_errors_named_not_valued():
    with tempfile.TemporaryDirectory() as tmp:
        cap, cfg = _corpus(tmp)
        tsv = os.path.join(tmp, "hits.tsv")
        for names, needle in (("SHORT", "shorter than"), ("MISSING", "no non-empty value"),
                              ("REF", "a reference")):
            rc, out, err = run(["scan", "--dir", cap, "--config", cfg, "--names", names, "--out", tsv])
            assert rc == 1 and needle in err, (names, rc, err)
            assert "abc" not in err
        rc, _, err = run(["scan", "--dir", cap, "--out", tsv])
        assert rc == 1 and "nothing to look for" in err
        rc, _, err = run(["scan", "--dir", cap, "--shape", "nope", "--out", tsv])
        assert rc == 1 and "unknown shape" in err


def test_quarantine_moves_rehashes_and_refuses_a_changed_file():
    with tempfile.TemporaryDirectory() as tmp:
        cap, cfg = _corpus(tmp)
        tsv = os.path.join(tmp, "hits.tsv")
        run(["scan", "--dir", cap, "--day", "2026-11-29", "--config", cfg,
             "--names", "KEY_A,KEY_B", "--out", tsv])
        changed = os.path.join(cap, "req-2-1-2026-11-29T11-00-00-000Z-direct.json")
        with open(changed, "a", encoding="utf-8") as fh:
            fh.write("appended after the scan")
        dest = os.path.join(tmp, "quarantine")
        rc, out, _ = run(["quarantine", "--dir", cap, "--tsv", tsv, "--dest", dest, "--note", "t"])
        assert rc == 1, out
        assert "changed since the scan" in out and "moved 1 | problems 1 | listed left in root 1" in out, out
        assert os.path.exists(changed), "a changed file must stay in place"
        assert os.path.exists(os.path.join(dest, "req-1-1-2026-11-29T10-00-00-000Z-direct.json"))
        with open(os.path.join(dest, "MANIFEST.tsv"), encoding="utf-8") as fh:
            man = fh.read()
        assert man.count("\n") == 3, "the manifest lists every TSV row, written before any move"
        # rescan + quarantine the changed file: the earlier move is recognised, not a problem
        run(["scan", "--dir", cap, "--day", "2026-11-29", "--config", cfg,
             "--names", "KEY_A,KEY_B", "--out", tsv])
        rc, out, _ = run(["quarantine", "--dir", cap, "--tsv", tsv, "--dest", dest])
        assert rc == 0 and "moved 1 | problems 0 | listed left in root 0 | files in quarantine 2" in out, out
        rc, out, _ = run(["scan", "--dir", cap, "--day", "2026-11-29", "--config", cfg,
                          "--names", "KEY_A,KEY_B", "--out", tsv])
        assert rc == 0, "independent recount after quarantine: target 0"


if __name__ == "__main__":
    fails = []
    for n, f in sorted(globals().items()):
        if n.startswith("test_") and callable(f):
            try:
                f()
                print(f"ok   {n}")
            except AssertionError as exc:
                print(f"FAIL {n}: {exc}")
                fails.append(n)
    if fails:
        print(f"FAILED: {len(fails)} -> {fails}")
        sys.exit(1)
    print("all pins green")
