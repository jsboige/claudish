# Usage ledger

The `usage-ledger/1` line format and its live writer are described by grain A
(#1697); this file is completed by the grain that ships each part. The section
below documents the replay path only.

## Backfill from captures (« rattrapage ») — #1699

`scripts/usage-backfill-captures.py` replays one day — or a clock window of it —
of hub captures into `usage-ledger/1` lines with `source: "backfill-captures"`,
so days that predate the live writer are ingested by the same reader as live
days (grain B, #1698). One line per response, in the schema's key order; the
extra `pairing` key states how the response found its request.

### Inputs

- `--dir <dir>` (repeatable): a flat capture directory.
- `--archive-root <dir>` + `--archive-tag <tag>` (repeatable): a daily archive
  `captures-<day>-<tag>.7z` (or `.7z.001`). Several corpora for the same day
  require one `--archive-tag` each — a pass never silently mixes two corpora.
  Extraction goes to a `usage-backfill-*` directory under `--tmp-dir` (default
  `<repo>/.tmp`) and is removed at the end of the pass; `--keep-extract`
  leaves it for inspection. The free-space guard refuses a pass whose
  uncompressed volume does not fit (day ≈ 21 GiB uncompressed).
- `--day YYYY-MM-DD` (required) bounds names only; `--since`/`--until`
  (`HH:MM[:SS[.mmm]]Z` or a full date, `--until` exclusive) bound responses.
  On the archive route the members are picked by hours of `--day`, so a fully
  dated bound must fall on `--day` itself: one that names another day is
  refused (exit 2, both dates in the message) rather than read as a truncated
  window — the flat route honours it, and `--dir` is the route for a window
  that crosses days.

### Pairing

A response `resp-<pid>-r<N>-<ts>-<label>-<model>.sse` pairs with the most
recent request `req-<pid>-<N>-<ts>-<src>.json` of the same `(pid, N)` whose
timestamp is ≤ the response's. When both sides carry an `instanceId` (hub
builds since #662) they must be equal — a response pairing to another process
life is counted `instance_mismatch`, never lined. Older captures fall back to
the timestamp alone: the line says `pairing: "ts-only"` and the header declares
the range it covers (`ts_only_range`).

Several responses on one request are a cascade walk: `attempt` follows the
timestamp order, `final: true` marks the last accepted attempt.

### Output

- `--out <file>` (default `-`, stdout): NDJSON, **data lines only** — a reader
  ingests the stream without special-casing, and the pass's own bookkeeping
  lives beside it.
- `--header <file>` (default `<out>.header.json`; none when `--out -` unless
  `--header` names a file): schema `usage-ledger-header/1` — window, inputs,
  counts, the accounting identity verdict, status/family histograms,
  `null_counts`, declared limits and blind spots.
- stderr: the human report, including the accounting identity
  `responses = lines + unpaired + instance_mismatch + resp_unreadable +
  request_unreadable`.

Every response of the window ends in exactly one of those five outcomes, and
the header checks that they sum back. Exit codes: `0` clean pass; `1` the
accounting does not sum back; `2` a blind spot (unparsable name, unreadable
request/response, `reqN` disagreement, unparsable `# extra=` line) — lines are
still written, the header names what the pass could not read. An empty window
is exit 2, never a silent empty file. The store ingests the file as it is
(`usage_store.py ingest --backfill-dir <root>` reads every `*.ndjson` under a
root); the header beside it is not a data file.

### What a line carries — and what it never does

The 35 keys of the contract, null when the material does not state the fact —
never inferred from the look of the stream. `status` is read from the capture's
`# extra=` line (`closed`, `stop_reason`, `reason`, `path`), the same fields
the live writer maps from `cap.done(...)` call sites. `in`/`cache_read`/
`cache_create`/`out` follow the coherent usage rule of
`lib/usage_reader.py` (#179/#600): the three input counters travel together;
`out` is the terminal cumulative `output_tokens` — a streamed figure, not a
billed one.

Never in a line: a request body, a key value (`inbound_key` is the key's
*name*), a client address. `cwd_tail` is a basename, `device8`/`session8` are
truncated hashes — the same shapes the live writer emits. A `cwd_tail` of
`(unparsed)` is not a directory: it is the lane instrument's bucket for a
Claude Code marker that is not a path (179 lines of 17 919 on 12/12), never a
name fabricated from a fragment.

### What the header says about the day itself

- **`null_counts`** — per key, how many lines the capture left silent. It is
  the backfilled day's own coverage: `role`, `step`, `direction`, `http` and
  `ttft_ms` are null on every line by construction, and a requester key is
  null as often as the client sent no `X-Claudish-*` header for it. Measured
  on 12/12 00:00Z→11:00Z (17 919 lines): `workspace` null on 98.4 % (the
  header is seldom sent — the working-directory axis is `cwd_tail`, null on
  14.4 %), `machine` on 10.3 %, `in`/`out` on 0.06 %. A null is a measured
  absence, never a zero.
- **`resp_empty`** — captures opened and never written (a process that died
  with the stream in flight): read, counted, and lined with what they state —
  nothing. Three on 12/12, in 2 ms, at a hub restart.
- **`status`** is read from the `# extra=` line against the parser's
  `cap.done(...)` call sites. The openai lane's `finalize("unexpected")` is
  its exit without the `[DONE]` punctuation, not an error: `max_tokens`,
  `tool_use` and `refusal` there are `ok`; an `end_turn` is `broken` with
  started tools (the turn was cut) and `ok` with nothing in flight.

### Relay axis and families

`--relay hub|autonomous|local` (default `hub`) stamps every line of the pass:
AUTONOMOUS sidecar captures are not in the hub corpus, replay them from their
own archive in a pass of their own. A line carries no family: it carries
`provider` and `model_served`, and the report's histogram is computed from
them by `lib/usage_family.py` — **the reference pass's rule** (#116, comment
7671299152), because the definition of done asks a ±2 % concordance with that
pass and a concordance is read on one axis. The store's own normalisation
(`scripts/lib/usage_dims.py`, grain B) lets the wire decide where that rule
says `other:<wire>`; the two were measured apart on 13/12 (944 lines of
17 919, OpenAI +65.6 % on the `other:openai` rows) and which one the store
answers with is an open arbitration — the docstring of `usage_family.py`
carries the figures.

### Examples

```bash
# One day from the local archive copy, up to 11:00Z (the reference window):
python -I scripts/usage-backfill-captures.py --day 2026-12-12 \
  --archive-root D:\Dev\claudish\.tmp\grain-1699\archives --archive-tag p0047 \
  --until 11:00Z --out .tmp/usage-2026-12-12-1100.ndjson --workers 8

# Two corpora of the same day, one pass, nothing mixed by accident:
python -I scripts/usage-backfill-captures.py --day 2026-12-13 \
  --archive-root G:\...\claudish --archive-tag p0047 --archive-tag p0050 \
  --out .tmp/usage-2026-12-13.ndjson
```

A real day costs minutes (7z solid archive: one full decompression, requests
opened only when a response points at them, once per cascade). The pass is
never part of CI — the suite pins it on a synthetic corpus; the daily replay is
an operational run.
