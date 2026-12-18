#!/usr/bin/env python3
"""Pins for scripts/usage-backfill-captures.py — the usage backfill (#1699).

The tool rebuilds a `usage-ledger/1` line per upstream attempt from a day of
hub captures, for every day before the proxy writes the line itself. What a
wrong line costs is not a wrong number in a table: it is a line that names
the WRONG requester — a response of one process life paired with the request
of an older life that reused the same counter. So the pins here are ordered
by what they protect:

  1. the instanceId check (two lives, one counter) — the pairing rule;
  2. the walk (two attempts, one request) — `attempt` / `final`;
  3. the coherent usage block (#179) — `in` is not a sum;
  4. the counted absence — a response without a request;
  5. the contract — every key, in the order of the #116 table;
  then what a line must never carry, the pre-#662 fallback, the status
  reading, the integer counter, the window, the "not green when empty"
  rule, the archive route, the pool route, the family axis, an empty
  capture and the pass's own null coverage.

These pins use `assert`, not the `check()` accumulator (#1449): a collection
of booleans prints its own count, and a test that prints its own count can
pass while asserting nothing. The corpus is synthetic and written here — no
capture leaves the hub for a test.

Run: python scripts/tests/test_usage_backfill_captures.py
"""

import contextlib
import importlib.util
import io
import json
import os
import shutil
import subprocess
import sys
import tempfile

_HERE = os.path.dirname(os.path.abspath(__file__))
_ROOT = os.path.join(_HERE, "..", "..")
SCRIPT = os.path.join(_ROOT, "scripts", "usage-backfill-captures.py")


def _load(name, relative_path):
    spec = importlib.util.spec_from_file_location(name, os.path.join(_ROOT, relative_path))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


ub = _load("usage_backfill_captures", os.path.join("scripts", "usage-backfill-captures.py"))
fam = _load("usage_family", os.path.join("scripts", "lib", "usage_family.py"))

DAY = "2026-12-13"
INST_A = "aaaaaaaa-1111-4aaa-8aaa-aaaaaaaaaaaa"
INST_B = "bbbbbbbb-2222-4bbb-8bbb-bbbbbbbbbbbb"
INST_C = "cccccccc-3333-4ccc-8ccc-cccccccccccc"
# RFC 5737 documentation address: it stands for the client address a capture
# name carries, and that no line may carry.
ADDR = "203.0.113.9"
BODY_SENTINEL = "SENTINEL-BODY-TEXT-7f3a"
SESSION = "65230986-1c2d-4e3f-aabb-ccddeeff0011"

BILLING = ("x-anthropic-billing-header: cch=0000; cc_entrypoint=%s; cc_workload=%s; "
           "cc_is_subagent=%s\nPrimary working directory: D:\\Dev\\claudish (was C:\\old)")

# The shape measured on the hub (lane-out-trend.py, #179): message_start
# seeds the session's PRIOR turn, the terminal delta carries the coherent
# triple. Per-field maxima would read 495 294 here; the block reads 244 867.
SSE_CACHED = (
    'event: message_start\n'
    'data: {"type":"message_start","message":{"id":"msg_1","type":"message","role":"assistant",'
    '"content":[],"model":"m","stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":250494,'
    '"output_tokens":1,"cache_creation_input_tokens":0,"cache_read_input_tokens":0}}}\n\n'
    'event: content_block_start\n'
    'data: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"toolu_1",'
    '"name":"Read","input":{}}}\n\n'
    'event: content_block_delta\n'
    'data: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\\"p\\""}}\n\n'
    'event: message_delta\n'
    'data: {"type":"message_delta","delta":{"stop_reason":"tool_use","stop_sequence":null},"usage":'
    '{"input_tokens":67,"cache_creation_input_tokens":0,"cache_read_input_tokens":244800,'
    '"output_tokens":318}}\n\n'
    'event: message_stop\n'
    'data: {"type":"message_stop"}\n\n'
)
SSE_SMALL = (
    'event: message_start\n'
    'data: {"type":"message_start","message":{"usage":{"input_tokens":321,"output_tokens":1,'
    '"cache_creation_input_tokens":0,"cache_read_input_tokens":0}}}\n\n'
    'event: message_delta\n'
    'data: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"input_tokens":321,'
    '"cache_creation_input_tokens":0,"cache_read_input_tokens":0,"output_tokens":12}}\n\n'
    'event: message_stop\n'
    'data: {"type":"message_stop"}\n\n'
)
SSE_PLAIN = (
    'event: message_start\n'
    'data: {"type":"message_start","message":{"usage":{"input_tokens":1200,"output_tokens":1,'
    '"cache_creation_input_tokens":0,"cache_read_input_tokens":0}}}\n\n'
    'event: message_delta\n'
    'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"input_tokens":1200,'
    '"cache_creation_input_tokens":0,"cache_read_input_tokens":0,"output_tokens":40}}\n\n'
    'event: message_stop\n'
    'data: {"type":"message_stop"}\n\n'
)
OK_ANTHROPIC = {"closed": True, "stop_reason": "tool_use", "sawMessageStop": True, "path": "normal"}
OK_OPENAI = {"closed": True, "stop_reason": "tool_use", "reason": "done", "tools": 1,
             "text_len": 156, "err": None}


def stamp(h, m, s, ms):
    return "%sT%02d-%02d-%02d-%03dZ" % (DAY, h, m, s, ms)


def body(entrypoint="claude-vscode", workload="cron", sub="false", cwd=True):
    system = BILLING % (entrypoint, workload, sub) if cwd else (
        "x-anthropic-billing-header: cc_entrypoint=%s; cc_workload=%s; cc_is_subagent=%s"
        % (entrypoint, workload, sub))
    return {
        "model": "claude-sonnet-5-5", "max_tokens": 64,
        "metadata": {"user_id": '{"device_id":"a13baee2","session_id":"%s"}' % SESSION},
        "system": [{"type": "text", "text": system}],
        "messages": [{"role": "user", "content": BODY_SENTINEL}],
    }


def write_req(d, n, ts, inst, machine="myia-po-2026", workspace="claudish", lane="",
              src=ADDR, with_instance=True, envelope=True, inbound_key=None, hops=(),
              model="claude-sonnet-5-5", **kw):
    # The serialization of request-logger.ts: the envelope's fields, then
    # `"hops"`, then the body as the LAST key. `model` is the ENVELOPE's.
    env = {"ts": ts, "src": src, "machine": machine, "model": model}
    if inbound_key:
        env["inbound_key"] = inbound_key
    if workspace:
        env["workspace"] = workspace
    env["lane"] = lane
    env["pid"] = 1
    if with_instance:
        env["instanceId"] = inst
    env["device_id8"] = "a13baee2"
    env["entrypoint"] = kw.get("entrypoint", "claude-vscode")
    env["workload"] = kw.get("workload", "cron")
    env["hops"] = list(hops)
    raw = json.dumps(env)[:-1] + ',"body":' + json.dumps(body(**kw)) + "}"
    if not envelope:
        raw = json.dumps(body(**kw))
    name = "req-1-%04d-%s-%s.json" % (n, ts, src)
    with open(os.path.join(d, name), "wb") as f:
        f.write(raw.encode("utf-8"))
    return name


def write_resp(d, n, ts, inst, label="anthropic", model="glm-5.4", sse=SSE_PLAIN,
               extra=OK_ANTHROPIC, with_instance=True, elapsed=15000, parser=None):
    hdr = ["# claudish response capture",
           "# parser=%s model=%s reqN=%d pid=1" % (parser or label, model, n)]
    if with_instance:
        hdr.append("# instance=%s" % inst)
    hdr.append("# elapsed_ms=%d events~=5" % elapsed)
    hdr.append("# notes=+15000ms upstream-done sawMessageStop=true stop_reason=tool_use toolUse=1")
    if extra is not None:
        hdr.append("# extra=%s" % json.dumps(extra))
    hdr.append("# " + "=" * 60)
    name = "resp-1-r%04d-%s-%s-%s.sse" % (n, ts, label, model)
    with open(os.path.join(d, name), "wb") as f:
        f.write(("\n".join(hdr) + "\n\n" + sse).encode("utf-8"))
    return name


def build_corpus(d):
    """Thirteen responses, ten of them a line — every outcome of the
    accounting once, plus the shapes the pins below name."""
    os.makedirs(d)
    # 1 — two lives reuse counter 7; a third life's response has no request.
    write_req(d, 7, stamp(10, 0, 0, 0), INST_A)
    write_resp(d, 7, stamp(10, 0, 20, 0), INST_A)
    write_req(d, 7, stamp(11, 0, 0, 0), INST_B, machine="myia-po-2027")
    write_resp(d, 7, stamp(11, 0, 20, 0), INST_B)
    write_resp(d, 7, stamp(12, 0, 20, 0), INST_C)
    # 2/3 — one request, two attempts (a cascade walk); the last carries the cache.
    write_req(d, 8, stamp(10, 1, 0, 0), INST_A)
    write_resp(d, 8, stamp(10, 1, 5, 0), INST_A, label="openai", model="glm-5.4", sse=SSE_SMALL,
               extra=OK_OPENAI)
    write_resp(d, 8, stamp(10, 1, 30, 0), INST_A, model="MiniMax-M3.1-Flash", sse=SSE_CACHED)
    # 4 — a response whose counter has no request at all.
    write_resp(d, 999, stamp(10, 5, 0, 0), INST_A)
    # 9 — a response EARLIER than the only request of its counter: not a pair.
    write_req(d, 100, stamp(9, 0, 5, 0), INST_A)
    write_resp(d, 100, stamp(9, 0, 0, 0), INST_A)
    # 9 — the counter is an integer: 10 000 is not "smaller than" 9 999.
    write_req(d, 10000, stamp(10, 10, 0, 0), INST_A)
    write_resp(d, 10000, stamp(10, 10, 30, 0), INST_A)
    write_req(d, 9999, stamp(10, 20, 0, 0), INST_A)
    write_resp(d, 9999, stamp(10, 20, 30, 0), INST_A)
    # 7 — pre-#662 on the response side: no `# instance=` line.
    write_req(d, 20, stamp(10, 29, 50, 0), INST_A)
    write_resp(d, 20, stamp(10, 30, 0, 0), INST_A, with_instance=False)
    # 8 — a cancelled stream, read from the `# extra=` line.
    write_req(d, 21, stamp(10, 30, 50, 0), INST_A)
    write_resp(d, 21, stamp(10, 31, 0, 0), INST_A, extra={"closed": False, "reason": "client-cancel"})
    # 7 — pre-#98 on the request side: the bare body, no envelope.
    with open(os.path.join(d, "req-1-0022-%s-direct.json" % stamp(10, 31, 50, 0)), "wb") as f:
        f.write(json.dumps(body(sub="true", cwd=False)).encode("utf-8"))
    write_resp(d, 22, stamp(10, 32, 0, 0), INST_A)
    # 6 — a key named, never valued; a sub-agent; a harness lane.
    write_req(d, 23, stamp(10, 32, 50, 0), INST_A, workspace=None, lane="nb-coder",
              inbound_key="external-a", workload="sdk", sub="true", entrypoint="sdk-ts",
              hops=(INST_A,))
    write_resp(d, 23, stamp(10, 33, 0, 0), INST_A)


def run(args):
    """In-process, serial (`--workers 0`): the rule with no pool between it
    and the pin. stderr (the report) is captured for the assertions."""
    err, out = io.StringIO(), io.StringIO()
    with contextlib.redirect_stderr(err), contextlib.redirect_stdout(out):
        rc = ub.main(args)
    return rc, err.getvalue(), out.getvalue()


def run_cli(args):
    p = subprocess.run([sys.executable, SCRIPT] + args, cwd=_ROOT, stdout=subprocess.PIPE,
                       stderr=subprocess.PIPE)
    return p.returncode, p.stdout.decode("utf-8", "replace"), p.stderr.decode("utf-8", "replace")


def lines_of(text):
    return [json.loads(l) for l in text.splitlines() if l.strip()]


tmp = tempfile.mkdtemp(prefix="usage-backfill-test-")
try:
    corpus = os.path.join(tmp, "captures")
    build_corpus(corpus)
    out_path = os.path.join(tmp, "day.ndjson")

    # ---------------------------------------------------------------- flat run
    rc, report, _ = run(["--day", DAY, "--dir", corpus, "--out", out_path, "--workers", "0"])
    assert rc == 0, ("exit", rc, report)
    full_report = report  # the pins below re-run the tool; this one stays the whole corpus
    with open(out_path, encoding="utf-8") as f:
        out_text = f.read()
    lines = lines_of(out_text)
    with open(out_path + ".header.json", encoding="utf-8") as f:
        header = json.load(f)
    counts = header["counts"]

    print("1. the instanceId check — two lives, one counter")
    seven = [l for l in lines if l["req_n"] == 7]
    assert len(seven) == 2, ("counter 7 must yield exactly the two true pairs", len(seven))
    assert [(l["instance"], l["ts_req"]) for l in seven] == [
        (INST_A, "2026-12-13T10:00:00.000Z"), (INST_B, "2026-12-13T11:00:00.000Z")], seven
    assert not any(l["instance"] == INST_C for l in lines), "the orphan life must not be paired"
    # …and the orphan's candidate was life B's request: without the check it
    # would have paired with it, naming po-2027 as the requester of life C.
    assert counts["instance_mismatch"] == 1, counts
    assert counts["lines"] == 10 and counts["unpaired"] == 2, counts
    assert header["accounting_ok"] is True, header["accounting_ok"]
    assert header["window"] == {"since": "2026-12-13T00:00:00.000Z",
                                "until": "2026-12-14T00:00:00.000Z", "until_exclusive": True}
    assert header["source"] == "backfill-captures" and header["relay"] == "hub"
    assert "BLIND SPOTS" not in report, report

    print("2. the walk — two attempts, one request")
    eight = [l for l in lines if l["req_n"] == 8]
    assert [l["attempt"] for l in eight] == [0, 1], eight
    assert [l["final"] for l in eight] == [False, True], eight
    assert {l["ts_req"] for l in eight} == {"2026-12-13T10:01:00.000Z"}, eight
    assert [(l["provider"], l["model_served"], l["parser"]) for l in eight] == [
        ("openai", "glm-5.4", "openai"), ("anthropic", "MiniMax-M3.1-Flash", "anthropic")], eight
    assert [l["ts"] for l in eight] == ["2026-12-13T10:01:05.000Z", "2026-12-13T10:01:30.000Z"]
    assert counts["paired_requests"] == 9 and counts["lines"] == 10, counts

    print("3. usage with cache — the three input counters together, `in` is not the sum")
    cached = eight[1]
    assert (cached["in"], cached["cache_read"], cached["cache_create"], cached["out"]) == (
        67, 244800, 0, 318), cached
    assert cached["in"] not in (67 + 244800, 250494), "a per-field maximum or a sum, not the block"
    first = eight[0]
    assert (first["in"], first["cache_read"], first["cache_create"], first["out"]) == (321, 0, 0, 12), first

    print("4. a response without a request is counted, not lined")
    assert not any(l["req_n"] == 999 for l in lines), "an unpaired response must have no line"
    assert not any(l["req_n"] == 100 for l in lines), "a response before its request is not a pair"

    print("5. the contract — every key, the contract's order, `source` on top")
    want_keys = ub.KEYS + ub.EXTRA_KEYS
    assert len(ub.KEYS) == 35 and len(want_keys) == 37 and len(set(want_keys)) == 37, want_keys
    for l in lines:
        assert tuple(l) == want_keys, [k for k in want_keys if k not in l]
        assert l["v"] == 1 and l["source"] == "backfill-captures", l
        assert l["pairing"] in ("instance", "ts-only") and l["relay"] == "hub", l
        # null when a capture cannot state it — never guessed
        for key in ("role", "step", "direction", "http", "ttft_ms"):
            assert l[key] is None, (key, l[key])
        assert l["final"] is (l["attempt"] == max(x["attempt"] for x in lines
                                                  if (x["instance"], x["req_n"]) == (l["instance"], l["req_n"])))
    plain = next(l for l in lines if l["req_n"] == 10000)
    assert plain["ts"] == "2026-12-13T10:10:30.000Z" and plain["ts_req"] == "2026-12-13T10:10:00.000Z"
    assert plain["instance"] == INST_A and plain["machine"] == "myia-po-2026"
    assert plain["workspace"] == "claudish" and plain["cwd_tail"] == "claudish"
    assert plain["session8"] == SESSION[:8] and plain["device8"] == "a13baee2"
    assert plain["entrypoint"] == "claude-vscode" and plain["workload"] == "cron"
    assert plain["subagent"] is False and plain["inbound_key"] is None and plain["lane"] is None
    assert plain["model_req"] == "claude-sonnet-5-5" and plain["status"] == "ok"
    assert plain["stop_reason"] == "tool_use" and plain["closed"] is True
    assert plain["elapsed_ms"] == 15000
    assert (plain["in"], plain["cache_read"], plain["cache_create"], plain["out"]) == (1200, 0, 0, 40)
    # every line is in time order, one record per line, and no header line among them
    assert [l["ts"] for l in lines] == sorted(l["ts"] for l in lines)
    assert out_text.count("\n") == len(lines)
    # …and the envelope's `(none)` — a request that named no model (#1422) —
    # is not a model: the line says null, it never repeats the sentinel
    nomodel = os.path.join(tmp, "no-model")
    os.makedirs(nomodel)
    sentinel = write_req(nomodel, 51, stamp(16, 0, 0, 0), INST_A, model="(none)")
    assert ub.read_request(os.path.join(nomodel, sentinel))["model_req"] is None, \
        "the envelope's `(none)` reached the line as a model name"

    print("6. a line carries no address, no body — a key by its name only")
    for needle in (ADDR, BODY_SENTINEL, '"src"', '"hops"', '"body"'):
        assert needle not in out_text, needle
        assert needle not in report, needle
    assert ADDR not in json.dumps(header), "the header names its inputs, never a client"
    keyed = next(l for l in lines if l["req_n"] == 23)
    assert keyed["inbound_key"] == "external-a", "the envelope's inbound_key is the key's NAME (#400)"
    assert keyed["subagent"] is True and keyed["lane"] == "nb-coder" and keyed["workspace"] is None
    assert keyed["workload"] == "sdk" and keyed["entrypoint"] == "sdk-ts"
    # …and a string of another shape is not propagated: the proxy writes a
    # name, so anything that is not shaped like one is not one
    assert ub._ident("external-a") == "external-a"
    assert ub._ident("Bearer " + "x" * 80) is None and ub._ident("a b") is None, "not a name"
    assert ub._ident("") is None and ub._ident(7) is None
    # …read through the READER the pass uses, not through the predicate alone:
    # a key VALUE in the envelope never reaches a line under the key's name
    shaped = os.path.join(tmp, "shaped")
    os.makedirs(shaped)
    kname = write_req(shaped, 41, stamp(15, 0, 0, 0), INST_A, inbound_key="Bearer " + "k" * 80)
    read = ub.read_request(os.path.join(shaped, kname))
    assert read["inbound_key"] is None, "a key VALUE is not propagated under the key's name"
    assert "Bearer" not in out_text and "Bearer" not in report

    print("7. pre-#662 — the timestamp alone, and the line says so")
    old = next(l for l in lines if l["req_n"] == 20)
    assert old["pairing"] == "ts-only" and old["instance"] is None, old
    assert old["ts_req"] == "2026-12-13T10:29:50.000Z"
    bare = next(l for l in lines if l["req_n"] == 22)
    assert bare["pairing"] == "ts-only" and bare["instance"] == INST_A, bare
    assert bare["machine"] is None and bare["entrypoint"] is None, "never invented from the body"
    assert bare["session8"] == SESSION[:8] and bare["subagent"] is True and bare["cwd_tail"] is None
    assert header["ts_only_range"] == ["2026-12-13T10:30:00.000Z", "2026-12-13T10:32:00.000Z"]
    assert counts["pairing_ts-only"] == 2, counts
    assert counts["ts_only_missing_resp"] == 1 and counts["ts_only_missing_req"] == 1, counts
    assert counts["req_without_envelope"] == 1, counts

    print("8. status is read from the `# extra=` line, call site by call site")
    table = [
        (OK_ANTHROPIC, "ok"),
        (OK_OPENAI, "ok"),
        ({"closed": True, "stop_reason": "tool_use", "sawMessageStop": False, "path": "normal"}, "broken"),
        ({"closed": False, "stop_reason": "client-cancel", "path": "cancel"}, "client_cancel"),
        ({"closed": False, "reason": "client-cancel"}, "client_cancel"),
        ({"closed": True, "reason": "done"}, "ok"),
        ({"closed": True, "reason": "error", "err": "x"}, "broken"),
        ({"closed": True, "stop_reason": "exception", "path": "catch", "error": "x"}, "broken"),
        ({"closed": True, "stop_reason": "error-graceful", "path": "p"}, "upstream_error"),
        ({"closed": True, "stop_reason": "end_turn", "path": "api-error", "error": "x"}, "upstream_error"),
        ({"closed": True, "stop_reason": "interrupted", "path": "interrupted"}, "broken"),
        ({"closed": True, "stop_reason": "end_turn", "reason": "done", "path": "finalize"}, "ok"),
        ({"closed": True, "stop_reason": "end_turn", "reason": "policy-refusal"}, "upstream_error"),
        # the openai lane's `finalize("unexpected")`: its exit without the
        # `[DONE]` punctuation. The first three rows are the real `# extra=`
        # lines of 12/12 (16 captures read); the lane's success exit sends
        # max_tokens/tool_use/refusal there, its failure exit only end_turn.
        ({"closed": True, "stop_reason": "max_tokens", "reason": "unexpected", "tools": 0,
          "text_len": 3230, "err": None}, "ok"),
        ({"closed": True, "stop_reason": "max_tokens", "reason": "unexpected", "tools": 0,
          "text_len": 0, "err": None}, "ok"),
        ({"closed": True, "stop_reason": "end_turn", "reason": "unexpected", "tools": 0,
          "text_len": 0, "err": None}, "ok"),
        ({"closed": True, "stop_reason": "tool_use", "reason": "unexpected", "tools": 1,
          "text_len": 10}, "ok"),
        ({"closed": True, "stop_reason": "refusal", "reason": "unexpected"}, "ok"),
        ({"closed": True, "stop_reason": "end_turn", "reason": "unexpected", "tools": 2,
          "text_len": 10}, "broken"),
        ({"closed": True, "stop_reason": "end_turn", "reason": "unexpected", "tools": 0,
          "text_len": 900}, None),
        ({"closed": True, "reason": "unexpected"}, None),
        ({"closed": True}, None),
        (None, None),
        ("closed", None),
    ]
    for extra, want in table:
        assert ub.status_of(extra) == want, (extra, ub.status_of(extra), want)
    assert len(table) == 24, len(table)
    cancelled = next(l for l in lines if l["req_n"] == 21)
    assert cancelled["status"] == "client_cancel" and cancelled["closed"] is False
    assert cancelled["stop_reason"] is None
    assert header["status"] == {"ok": 9, "client_cancel": 1}, header["status"]

    print("9. the counter is an integer, and time is not the name's order")
    late = next(l for l in lines if l["req_n"] == 9999)
    assert late["ts_req"] == "2026-12-13T10:20:00.000Z" and late["ts"] == "2026-12-13T10:20:30.000Z"
    assert len({l["req_n"] for l in lines if l["req_n"] in (9999, 10000)}) == 2
    assert ub.parse_name("req-1-9999-%s-direct.json" % stamp(13, 0, 0, 0))["n"] == 9999
    assert ub.parse_name("resp-1-r10000-%s-openai-glm-5.4.sse" % stamp(13, 0, 0, 0))["n"] == 10000
    assert ub.parse_name("resp-1-r0001-2026-13-40T00-00-00-000Z-openai-m.sse") is None, "13th month"

    print("10. the window is on the response's timestamp, `--until` exclusive")
    rc, report, _ = run(["--day", DAY, "--dir", corpus, "--out", out_path, "--workers", "0",
                         "--until", "11:00Z"])
    assert rc == 0, (rc, report)
    w = lines_of(open(out_path, encoding="utf-8").read())
    assert len(w) == 9 and max(l["ts"] for l in w) < "2026-12-13T11:00:00.000Z", len(w)
    assert not any(l["instance"] == INST_B for l in w), "a response at 11:00:20 is outside"
    assert json.load(open(out_path + ".header.json", encoding="utf-8"))["counts"]["instance_mismatch"] == 0
    rc, report, _ = run(["--day", DAY, "--dir", corpus, "--out", out_path, "--workers", "0",
                         "--since", "10:05:00Z"])
    assert rc == 0, (rc, report)
    w = lines_of(open(out_path, encoding="utf-8").read())
    assert len(w) == 7 and min(l["ts"] for l in w) >= "2026-12-13T10:05:00.000Z", len(w)
    assert json.load(open(out_path + ".header.json", encoding="utf-8"))["counts"]["unpaired"] == 1, \
        "`--since` is inclusive: the unpaired response written AT 10:05:00.000 is still counted"
    # …a response ON each bound: the fixture has one at exactly 10:30:00.000
    # (counter 20). Outside `--until`, inside `--since` — 5 lines either way.
    rc, report, _ = run(["--day", DAY, "--dir", corpus, "--out", out_path, "--workers", "0",
                         "--until", "10:30:00Z"])
    assert rc == 0, (rc, report)
    w = lines_of(open(out_path, encoding="utf-8").read())
    assert len(w) == 5 and max(l["ts"] for l in w) == "2026-12-13T10:20:30.000Z", [l["ts"] for l in w]
    rc, report, _ = run(["--day", DAY, "--dir", corpus, "--out", out_path, "--workers", "0",
                         "--since", "10:30:00Z"])
    assert rc == 0, (rc, report)
    w = lines_of(open(out_path, encoding="utf-8").read())
    assert len(w) == 5 and min(l["ts"] for l in w) == "2026-12-13T10:30:00.000Z", [l["ts"] for l in w]
    rc, report, _ = run(["--day", DAY, "--dir", corpus, "--workers", "0", "--until", "25:00Z"])
    assert rc == 2 and "REFUSED" in report, (rc, report)
    rc, report, _ = run(["--day", "2026-13-01", "--dir", corpus, "--workers", "0"])
    assert rc == 2 and "not a date" in report, (rc, report)

    print("11. an empty window is not a green run")
    empty = os.path.join(tmp, "empty")
    os.makedirs(empty)
    rc, report, _ = run(["--day", DAY, "--dir", empty, "--out", out_path, "--workers", "0"])
    assert rc == 2 and "no response in the window" in report, (rc, report)
    rc, report, _ = run(["--day", DAY, "--workers", "0"])
    assert rc == 2 and "no input" in report, (rc, report)

    print("12. a name the reader cannot parse is a blind spot: exit 2, lines still written")
    broken_dir = os.path.join(tmp, "broken")
    shutil.copytree(corpus, broken_dir)
    with open(os.path.join(broken_dir, "resp-1-r0001-truncated.sse"), "wb") as f:
        f.write(b"x")
    # The broken request name carries the client address the real names
    # carry (`req-<pid>-<N>-<ts>-<src>.json`): the report quotes an unparsable
    # name so the reader can find it, and the quote is where an address leaks.
    with open(os.path.join(broken_dir, "req-1-0002-2026-12-13T99-00-00-000Z-%s.json" % ADDR),
              "wb") as f:
        f.write(b"{}")
    rc, report, _ = run(["--day", DAY, "--dir", broken_dir, "--out", out_path, "--workers", "0"])
    assert rc == 2 and "BLIND SPOTS" in report, (rc, report)
    h = json.load(open(out_path + ".header.json", encoding="utf-8"))
    assert h["blind_spots"] == {"name_unparsed": 2}, h["blind_spots"]
    assert h["counts"]["lines"] == 10, "what could be read is written"
    assert "<addr>" in report and ADDR not in report, \
        "an unparsable name is quoted with its address masked"
    assert ADDR not in open(out_path + ".header.json", encoding="utf-8").read(), \
        "the header carries no unparsable name: the address would ride in with it"

    print("13. the same capture in two inputs is read once")
    rc, report, _ = run(["--day", DAY, "--dir", corpus, "--dir", corpus, "--out", out_path,
                         "--workers", "0"])
    assert rc == 0, (rc, report)
    written = lines_of(open(out_path, encoding="utf-8").read())
    assert len(written) == 10, "the same capture in two inputs is read twice: %d lines" % len(written)
    assert json.load(open(out_path + ".header.json", encoding="utf-8"))["counts"]["duplicate_names"] == 23

    print("14. the family axis — the reference pass's rule, the concordance instrument")
    family_axis = [
        (("native", "claude-opus-5-5"), "Anthropic"),
        (("openai", "gpt-6.1-terra"), "OpenAI"),
        (("openai", "zai-glm-5-3"), "Mistral"),
        (("openai", "glm-5.4"), "z.ai"),
        (("anthropic", "MiniMax-M3.1-Flash"), "MiniMax"),
        (("anthropic", "k3.1-pro"), "Kimi"),
        (("anthropic", "kimi-k2.5"), "Kimi"),
        (("anthropic", "deepseek-v4.1-flash-1017"), "Qwen Token Plan"),
        # #1801: the plan's next build and its unversioned id — the same
        # list as the store reads (lib/lane_table.py, TOKEN_PLAN_BUILDS)
        (("anthropic", "deepseek-v4.1-flash-1214"), "Qwen Token Plan"),
        (("openai", "deepseek-v4.1-flash"), "Qwen Token Plan"),
        (("openai", "DeepSeek-V4.1-Flash-1214"), "Qwen Token Plan"),
        (("ds", "deepseek-flash"), "DeepSeek PAYG"),
        (("openai", "deepseek-v4.1-flash-1018"), "DeepSeek PAYG"),
        (("openai", "deepseek-v4.1-flash-12140"), "DeepSeek PAYG"),
        (("openai", "swift-1.5-27b"), "other:openai"),
        (("openai", "frognano-4b"), "other:openai"),
        (("", None), "other:-")]
    for (label, model), want in family_axis:
        assert fam.family_of(label, model) == want, (label, model, fam.family_of(label, model))
    assert fam.family_of("openai", "glm-5.4-k3") == "z.ai", "the rule's order decides a name that fits two"

    print("15. the pool route and the CLI — the same lines as the serial rule")
    rc, stdout, stderr = run_cli(["--day", DAY, "--dir", corpus, "--out", "-", "--workers", "2"])
    assert rc == 0, (rc, stderr[-600:])
    cli_lines = lines_of(stdout)
    assert [json.dumps(l, sort_keys=True) for l in cli_lines] == [json.dumps(l, sort_keys=True) for l in lines], \
        "a pooled pass and the serial rule disagree"
    assert all(l["v"] == 1 and l["source"] == "backfill-captures" for l in cli_lines), \
        "stdout holds data lines only — no header line among the records"
    assert "workers 2" in stderr and ADDR not in stderr, stderr[-600:]
    rc, stdout, stderr = run_cli(["--day", DAY, "--dir", corpus, "--out", "-", "--relay", "autonomous"])
    assert rc == 0 and {l["relay"] for l in lines_of(stdout)} == {"autonomous"}, stderr[-600:]

    print("16. an indexed request that cannot be read is reported, never raised")
    facts = ub.read_group((("ts", "name", os.path.join(tmp, "no-such-request.json"), "iso"), []))
    assert facts["req"]["ok"] is False and "No such file" in facts["req"]["error"], facts
    os.makedirs(os.path.join(tmp, "as-a-directory"))
    facts = ub.read_group((("ts", "name", os.path.join(tmp, "as-a-directory"), "iso"), []))
    assert facts["req"]["ok"] is False and facts["req"]["error"], facts

    print("17. the archive route — extracted under .tmp, removed at the end of the pass")
    # A missing dependency FAILS, it never skips (review protocol): a green
    # file that skipped this route would still print "archive route" in its
    # own last line.
    try:
        z = ub.seven_zip(None)
    except ub.Refused as exc:
        raise AssertionError(
            "the archive route needs 7-Zip (7z, 7zr, 7za or 7zz on PATH, or --7z): %s" % exc)
    assert z
    root = os.path.join(tmp, "archives")
    os.makedirs(root)
    members = sorted(os.listdir(corpus))
    subprocess.run([z, "a", os.path.join(root, "captures-%s-p0047.7z" % DAY)] + members,
                   cwd=corpus, check=True, stdout=subprocess.DEVNULL)
    extract_root = os.path.join(tmp, "extract-here")
    refused_out = os.path.join(tmp, "refused.ndjson")
    rc, report, _ = run(["--day", DAY, "--archive-root", root, "--archive-tag", "p0047",
                         "--tmp-dir", extract_root, "--out", out_path, "--workers", "0"])
    assert rc == 0, (rc, report)
    with open(out_path, encoding="utf-8") as f:
        assert lines_of(f.read()) == lines, "the archive and the flat dir disagree"
    assert os.listdir(extract_root) == [], "the extraction outlives the pass"
    # a bound dated OFF the day: the same bound on both routes. The flat route
    # filters by each line's own timestamp and honours it; the archive route
    # picks members by hours of `--day`, so it would silently truncate the
    # window — it refuses, naming both dates, and a spelling on the day reads
    # the same lines as before.
    off_day = "2026-12-12T23:00Z"
    rc, report, out = run(["--day", DAY, "--dir", corpus, "--since", off_day, "--out", "-",
                           "--workers", "0"])
    assert rc == 0, (rc, report)
    flat_lines = lines_of(out)
    assert len(flat_lines) == len(lines), ("the flat route honours an off-day bound",
                                           len(flat_lines), len(lines))
    rc, report, _ = run(["--day", DAY, "--archive-root", root, "--archive-tag", "p0047",
                         "--tmp-dir", extract_root, "--out", refused_out, "--workers", "0",
                         "--since", off_day])
    assert rc == 2 and "--since %s is not on --day %s" % (off_day, DAY) in report, (rc, report)
    assert not os.path.exists(refused_out), "a refused pass writes nothing"
    assert os.listdir(extract_root) == [], "a refused pass leaves no extraction behind"
    rc, report, out = run(["--day", DAY, "--archive-root", root, "--archive-tag", "p0047",
                           "--tmp-dir", extract_root, "--out", "-", "--workers", "0",
                           "--since", "00:00Z"])
    assert rc == 0, (rc, report)
    assert lines_of(out) == flat_lines, "a time on the day and the off-day flat bound disagree"
    h = json.load(open(out_path + ".header.json", encoding="utf-8"))
    assert h["counts"]["members_listed"] == 23 and h["counts"]["members_extracted"] == 23, h["counts"]
    assert "p0047.7z (archive: 23 members" in report
    # …and a seat without the room: refused before a byte is extracted,
    # nothing written (the disk is the one instrument the pass cannot
    # fake for itself, so the pin lends it a full one)
    import types
    real_usage = ub.shutil.disk_usage
    ub.shutil.disk_usage = lambda _p: types.SimpleNamespace(free=0)
    try:
        rc, report, _ = run(["--day", DAY, "--archive-root", root, "--archive-tag", "p0047",
                             "--tmp-dir", extract_root, "--out", refused_out, "--workers", "0"])
    finally:
        ub.shutil.disk_usage = real_usage
    assert rc == 2 and "not enough room to extract 23 members" in report, (rc, report)
    assert not os.path.exists(refused_out) and os.listdir(extract_root) == []
    # a second corpus next to the first, and no tag: refused, not mixed
    shutil.copy(os.path.join(root, "captures-%s-p0047.7z" % DAY),
                os.path.join(root, "captures-%s-po-2026.7z" % DAY))
    rc, report, _ = run(["--day", DAY, "--archive-root", root, "--tmp-dir", extract_root,
                         "--out", refused_out, "--workers", "0"])
    assert rc == 2 and "name one with --archive-tag" in report, (rc, report)
    assert not os.path.exists(refused_out), "a refused pass writes nothing"
    assert os.listdir(extract_root) == [], "a refused pass leaves no extraction behind"
    # both corpora named: the same members twice, read once
    rc, report, _ = run(["--day", DAY, "--archive-root", root, "--archive-tag", "p0047",
                         "--archive-tag", "po-2026", "--tmp-dir", extract_root,
                         "--out", out_path, "--workers", "0"])
    assert rc == 0, (rc, report)
    with open(out_path, encoding="utf-8") as f:
        assert lines_of(f.read()) == lines
    assert json.load(open(out_path + ".header.json", encoding="utf-8"))["counts"]["duplicate_members"] == 23
    # `--keep-extract` leaves it for a second reader
    rc, report, _ = run(["--day", DAY, "--archive-root", root, "--archive-tag", "p0047",
                         "--tmp-dir", extract_root, "--out", out_path, "--workers", "0",
                         "--keep-extract"])
    assert rc == 0, (rc, report)
    kept = os.listdir(extract_root)
    assert len(kept) == 1 and kept[0].startswith("usage-backfill-%s-" % DAY), kept
    assert len(os.listdir(os.path.join(extract_root, kept[0]))) == 23
    shutil.rmtree(os.path.join(extract_root, kept[0]))
    rc, report, _ = run(["--day", "2026-12-12", "--archive-root", root, "--tmp-dir", extract_root,
                         "--out", out_path, "--workers", "0"])
    assert rc == 2 and "no archive captures-2026-12-12" in report, (rc, report)
    # …and a seat without 7-Zip at all: the route is REFUSED (exit 2, nothing
    # written), never a green pass that read no archive
    def _no_seven_zip(_arg):
        raise ub.Refused("no 7-Zip found (7z, 7zr, 7za, 7zz): pass --7z <path to 7z>")
    real_seven_zip = ub.seven_zip
    ub.seven_zip = _no_seven_zip
    try:
        rc, report, _ = run(["--day", DAY, "--archive-root", root, "--archive-tag", "p0047",
                             "--tmp-dir", extract_root, "--out", refused_out, "--workers", "0"])
    finally:
        ub.seven_zip = real_seven_zip
    assert rc == 2 and "no 7-Zip found" in report, (rc, report)
    assert not os.path.exists(refused_out), "a refused pass writes nothing"

    print("18. an empty capture states nothing — counted, lined with nulls; null_counts is the pass's coverage")
    hollow = os.path.join(tmp, "hollow")
    os.makedirs(hollow)
    write_req(d=hollow, n=31, ts=stamp(14, 0, 0, 0), inst=INST_A)
    name = write_resp(hollow, 31, stamp(14, 0, 9, 0), INST_A)
    with open(os.path.join(hollow, name), "wb"):
        pass  # opened, never written: the 0-byte capture measured 12/12
    rc, report, _ = run(["--day", DAY, "--dir", hollow, "--out", out_path, "--workers", "0"])
    assert rc == 0, (rc, report)
    (one,) = lines_of(open(out_path, encoding="utf-8").read())
    assert one["req_n"] == 31 and one["status"] is None and one["closed"] is None, one
    assert one["instance"] is None and one["parser"] is None, one
    assert None is one["in"] is one["cache_read"] is one["cache_create"] is one["out"], one
    assert one["pairing"] == "ts-only" and one["machine"] == "myia-po-2026", one
    h = json.load(open(out_path + ".header.json", encoding="utf-8"))
    assert h["counts"]["resp_empty"] == 1 and h["blind_spots"] == {}, h
    assert h["accounting_ok"] is True, h
    nulls = h["null_counts"]
    assert nulls.get("status") == 1 and nulls.get("in") == 1, nulls
    assert "resp_empty: 1" in report and "BLIND SPOTS" not in report, report
    # …and the pass's own coverage, key by key, on the pin corpus: a literal
    # the fixture promises (9 lines without a lane header; the bare-body
    # request 22 without its envelope: machine, model_req, device8,
    # entrypoint, workload, cwd_tail; the request 23 written without a
    # workspace header; one pre-#662 response; one cancel without a reason).
    assert header["null_counts"] == {
        "direction": 10, "http": 10, "role": 10, "step": 10, "ttft_ms": 10,
        "inbound_key": 9, "lane": 9,
        "cwd_tail": 1, "device8": 1, "entrypoint": 1, "instance": 1, "machine": 1,
        "model_req": 1, "stop_reason": 1, "workload": 1, "workspace": 2}, header["null_counts"]
    assert counts["resp_empty"] == 0, "stated even at zero: absent reads as not measured"
    assert ("null — the capture does not state it (lines, of 10): direction 10, http 10, role 10, "
            "step 10, ttft_ms 10, inbound_key 9, lane 9") in full_report, full_report
    print("     %d lines, 13 responses: 10 lines + 2 unpaired + 1 instance_mismatch" % len(lines))
finally:
    shutil.rmtree(tmp, ignore_errors=True)

print("ok — 18 pins: instanceId check, walk order, coherent usage, counted absence, "
      "the 35-key contract plus `source` and `pairing`, nothing private in a line, ts-only fallback, "
      "status table (24 shapes), integer counter, window, empty-is-not-green, blind-spot exit, "
      "duplicate inputs, family axis (%d rows), pool route = serial rule, unreadable request, "
      "archive route, empty capture and null coverage" % len(family_axis))
