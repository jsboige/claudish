#!/usr/bin/env python3
"""Pins for the machine:workspace table of native-consumption.py (#116).

User consigne 29/11: the Anthropic consumption reads by `machine:workspace`
and NEVER as a per-machine rollup ("that cut is almost never relevant").
Before this table the script carried the two axes separately — the machine
in --leak-policy only, the workspace in the full mode — and never crossed
them; `traffic-mxws.py` crosses them on every lane at once, so neither
answered "what does the native lane cost, per machine:workspace".

Pinned on a synthetic corpus:
  1. one row per (machine, workspace), the machine read from the request
     ENVELOPE, the workspace from the same heuristic as the Workspace table;
  2. two seats working in the same workspace give two rows, never one merged;
  3. a request without a machine lands in the named bucket, never in a
     machine and never dropped from the table;
  4. no line is a per-machine total: summing the table's `n` over its rows
     equals the paired responses, and each row is a pair;
  5. the totals line counts every response, the unpaired ones included; the
     table is the paired share;
  6. a MATCHED response whose envelope cannot be read counts as unpaired.
     Without that count it sat in the totals and in no table, and the control
     line read DIFFERENT on the 20-27/11 hub corpus (42,556 of 42,562).

Run: python scripts/tests/test_native_machine_workspace.py
"""

import importlib.util
import json
import os
import tempfile

_HERE = os.path.dirname(os.path.abspath(__file__))
_SPEC = importlib.util.spec_from_file_location(
    "leak_helpers", os.path.join(_HERE, "test_native_leak_policy.py"))
_h = importlib.util.module_from_spec(_SPEC)
_SPEC.loader.exec_module(_h)

WS_A = " d:\\dev\\coursia\\a d:\\dev\\coursia\\b d:\\dev\\coursia\\c "
WS_B = " d:\\dev\\claudish\\a d:\\dev\\claudish\\b d:\\dev\\claudish\\c "

FAILS = []


def check(name, cond, detail=""):
    """RAISES on failure (#1457): pytest collects test_* functions and never
    runs __main__, so a check that only appends to FAILS leaves the leg green
    whatever the code does. Same fix as #333/#378."""
    if cond:
        print(f"  ok   {name}")
    else:
        print(f"  FAIL {name} {detail}")
        FAILS.append(name)
        raise AssertionError(f"{name}  {detail}")


def _resp_usage(d, pid, rank, stamp, model, reqN, inp, cr, out):
    name = f"resp-{pid}-r{rank}-{stamp}-native-{model}.sse"
    with open(os.path.join(d, name), "w", encoding="utf-8") as f:
        f.write(f"# parser=anthropic-sse model={model} reqN={reqN} pid={pid}\n")
        f.write('event: message_start\ndata: {"type":"message_start","message":'
                '{"usage":{"input_tokens":%d,"cache_read_input_tokens":%d}}}\n\n'
                % (inp, cr))
        f.write('event: message_delta\ndata: {"type":"message_delta","usage":'
                '{"output_tokens":%d}}\n\n' % out)


def _rows(out):
    """Parse the six numeric columns from the right; labels can contain spaces."""
    table = out.split("machine:workspace —", 1)[-1].split("Par device", 1)[0]
    rows = {}
    for line in table.splitlines():
        parts = line.rsplit(None, 6)
        if len(parts) == 7 and all(x.replace(",", "").isdigit() for x in parts[1:]):
            machine, workspace = parts[0].strip().rsplit(None, 1)
            rows[(machine, workspace)] = tuple(int(x.replace(",", "")) for x in parts[1:])
    return table, rows


def main():
    d = tempfile.mkdtemp(prefix="mxws-")
    _h._anchor(d)
    _h._req(d, 1, 1, "2026-11-09T06-00-00-000Z", "myia-po-2028",
            body={"messages": [{"role": "user", "content": "CRITICAL: Respond with TEXT " + WS_A}]})
    _resp_usage(d, 1, 900, "2026-11-09T06-00-05-000Z", "claude-sonnet-5-5", 1, 100, 50, 200)
    # same workspace, another seat: two rows, never one
    _h._req(d, 1, 2, "2026-11-09T06-10-00-000Z", "myia-po-2024-extra-long-machine",
            body={"messages": [{"role": "user", "content": "This session is being continued " + WS_A}]})
    _resp_usage(d, 1, 901, "2026-11-09T06-10-05-000Z", "claude-sonnet-5-5", 2, 10, 5, 20)
    # another workspace on the first seat
    _h._req(d, 1, 3, "2026-11-09T06-20-00-000Z", "myia-po-2028",
            body={"messages": [{"role": "user", "content": "go " + WS_B}]})
    _resp_usage(d, 1, 902, "2026-11-09T06-20-05-000Z", "claude-sonnet-5-5", 3, 7, 3, 9)
    # no machine in the envelope
    name = "req-1-4-2026-11-09T06-30-00-000Z-direct.json"
    with open(os.path.join(d, name), "w", encoding="utf-8") as f:
        json.dump({"ts": "2026-11-09T06-30-00-000Z", "src": "direct",
                   "model": "claude-sonnet-5-5",
                   "body": {"messages": [{"role": "user", "content": "go " + WS_B}]}}, f)
    _resp_usage(d, 1, 903, "2026-11-09T06-30-05-000Z", "claude-sonnet-5-5", 4, 5, 2, 4)
    # unpaired response: outside the table, declared in the control line
    _resp_usage(d, 1, 904, "2026-11-09T06-40-05-000Z", "claude-sonnet-5-5", 99, 1, 1, 1)
    # a MATCHED response whose envelope cannot be read: unpaired, never missing.
    # Without the count, it sat in the totals and in no table, and the control
    # line read DIFFERENT on the real corpus (42,556 of 42,562; pinned 30/11).
    with open(os.path.join(d, "req-1-5-2026-11-09T06-50-00-000Z-direct.json"),
              "w", encoding="utf-8") as f:
        f.write("{ this envelope is truncated")
    _resp_usage(d, 1, 905, "2026-11-09T06-50-05-000Z", "claude-sonnet-5-5", 5, 1, 1, 1)

    code, out = _h._run_full(d, "--since", "2026-11-09T00")
    assert code == 0, f"expected exit 0, got {code}\n{out}"
    table, rows = _rows(out)
    print(table)
    check("machine x workspace crossed from the envelope (po-2028, coursia)",
          rows.get(("myia-po-2028", "coursia")) == (1, 200, 100, 50, 1, 0), rows)
    check("same workspace, another seat = another row",
          rows.get(("myia-po-2024-extra-long-machine", "coursia")) == (1, 20, 10, 5, 0, 1), rows)
    check("another workspace on the same seat = another row",
          rows.get(("myia-po-2028", "claudish")) == (1, 9, 7, 3, 0, 0), rows)
    check("a request without a machine is a named bucket, not a machine",
          rows.get(("(sans machine)", "claudish")) == (1, 4, 5, 2, 0, 0), rows)
    check("exactly the pairs, nothing else", len(rows) == 4, sorted(rows))
    check("no per-machine total line: sum n = paired responses, declared EGAL",
          "somme n = 4 sur 4 reponses appariees" in table and "EGAL" in table, table)
    check("both unpaired responses are declared outside the table",
          "2 non appariees hors table" in table, table)
    check("unreadable envelope is named", "1 enveloppes illisibles" in table, table)
    spec = importlib.util.spec_from_file_location(
        "native_consumption", os.path.join(_HERE, "..", "native-consumption.py"))
    native = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(native)
    different = native._machine_workspace_control(3, 4, 2, 1)
    check("mismatched counts refuse the table",
          "DIFFERENT, ne pas citer la table" in different and "EGAL" not in different,
          different)
    # the totals line counts every response, the two unpaired included (235 =
    # 200 + 20 + 9 + 4 in the table + 2 unpaired): the table is the paired share
    check("the table's tokens are the paired share of the totals line",
          "OUT=235" in out and "in_frais=124" in out and "cache_read=62" in out, out)
    print()
    if FAILS:
        print(f"FAIL: {len(FAILS)} check(s) failed: {', '.join(FAILS)}")
        raise SystemExit(1)
    print("all checks passed")


def test_machine_workspace_table():
    main()


if __name__ == "__main__":
    main()
