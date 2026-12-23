# Compaction on the wire

What a Claude Code compaction looks like when it crosses the proxy, how often it happens on the
fleet, what it costs per lane, and why routing it to a cheaper model is not the lever. Measured
05/11/2026 on the hub captures (Claude Code 2.1.31x). Instrument: `scripts/compaction-census.py`.

## Shape

A compaction is **not a separate, small request**. It is the main conversation re-sent unchanged —
same `messages`, same `tools`, same `model`, same effort, `max_tokens` 128000, adaptive thinking —
with an instruction block appended to the **last user message**. The model answers with text only:
an `<analysis>` block, then a `<summary>` with nine numbered sections (primary request, technical
concepts, files, errors, problem solving, all user messages, pending tasks, current work, next step).

Detection (what the census uses): both phrases `conversation so far` and `do not call any tools`
inside the text blocks of the last user message. Two traps:

- The older marker `create a detailed summary of the conversation` does **not** match this shape.
- A conversation that quotes the instruction in an *earlier* message is not a compaction — only the
  last user message counts.

Because the request is the conversation itself, it reaches the same lane as the turn before it, and
its prefix is the one that lane has just cached.

## Measured on 05/11, 08:00→12:30Z (all machines through the hub)

| Served lane | Compactions | Cache read on the compaction | Compactions' share of the lane's output tokens |
| --- | ---: | ---: | ---: |
| DeepSeek flash (PAYG) | 69 | 98 % | 11.8 % |
| Anthropic native (Opus) | 36 | 98 % | 21.2 % |
| GLM-5.3 | 24 | 83 % | 14.7 % |
| swift (vllm) | 17 | 0 % *(see below)* | 18.7 % |
| MiniMax | 12 | 100 % | 8.9 % |
| sol (OpenAI) | 6 | 24 % | 61.6 % |

- 176 compactions in 4 h 30 (12 without a paired response). **10 only** came after the session had
  been silent for ≥ 50 min; the rest fire mid-flight, between two working turns.
- One long interactive session alone produced 17 compactions in 3 h 40.
- **vllm never reports a cache read**: 205/205 swift responses carry `cache_read_input_tokens: 0`
  over 11:00–12:30Z, whatever the engine's prefix cache actually did (its own counters showed a
  ~74 % prefix hit rate that morning). The census flags such a lane: 0 % there is the instrument,
  not a miss. Whether vllm serves compactions from its prefix cache is an open question for the vllm
  lane, answerable only from the engine's counters.

## Routing compactions elsewhere — measured, not a gain

The idea (user, 05/11): route every compaction to a small cheap model, so that compacting more often
costs less. The measurement goes against it:

- On its own lane, a compaction is read at the **cache price** (83–100 % above). Moving it to another
  model pays a **cold prefill of the whole conversation** (~200 k tokens) on the target, to save only
  the output (6–17 k tokens).
- Probe: one captured compaction replayed on `kc@k3` (Kimi, Coding plan). It answered 200, text
  only, the same nine-section structure, in 193 s, slightly less faithful on the verbatim user quotes
  (section 6 at ~44 % of the original's length). It reported almost no cache read (~1 % of its
  input). Cost on the Kimi console: **+0.50 pt of the 7-day window and +1.26 pt of the 5-hour window
  for one compaction** (the 5-hour window was at 0 just before, so the whole increment is the probe).
  At that rate the remaining 7-day budget holds about two hours of the fleet's compactions.

So the lever is the **number** of compactions, not where they run:

- the **floor** each request carries (harness, system prompt, tool schemas — #874), which sets how
  soon a working conversation reaches the auto-compact threshold;
- the **idle-compaction threshold** (`CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS`): until 23/12 the fleet's
  auto-compact stood at 230 k × 95 % minus the reserve (≈ 197 k; measured 191–197 k, median per
  machine, 21–23/12), so a session never sat idle above the default 200 000 tokens and idle
  compaction never fired. At 240 k (the standard since 23/12) the same arithmetic gives ≈ 207 k:
  a session can now sit idle just above that default. Lowering the threshold moves compactions from
  mid-flight to the silence between cron cycles — a user decision, not applied by this document;
- the **effort** the compaction inherits from the session (same effort as the working turn).

## Running the census

```text
python scripts/compaction-census.py D:\claudish-captures 2026-11-05T08-00-00 2026-11-05T12-30-00 --denominator
python scripts/compaction-census.py --self-test
```

- Timestamps are capture-file timestamps (`YYYY-MM-DDTHH-MM-SS`, UTC).
- The join is by time: the hub's request counter restarts with the container, so `(pid, reqN)` can
  name several response files; each request takes the first response of the same pair that ends at
  or after it, within 30 minutes — a join on the number alone picks a response from the previous
  container life. `--self-test` pins this and the
  last-message-only detection on a synthetic corpus.
- Output: one line per compaction (time, machine, 8-char session id, requested and served model,
  message count, token usage, idle gap), then per served lane. It never prints prompt or tool content.

## The per-session mode (`--per-session`)

```text
python scripts/compaction-census.py D:\claudish-captures 2026-11-05T08-00-00 2026-11-05T12-30-00 --per-session [--min-req 30]
```

It answers the question the census cannot: **which SESSION pays, and how much**. One row per
session, and three costs kept apart:

- `comp_cost` — the compaction request itself: the whole context re-sent as input, plus the summary
  it produces as output. The TOTAL prints the two sides separately (`paid_by_compactions_prompt` /
  `paid_by_compactions_output`) because the window's prompt denominator holds **prompts only**:
  mixing output tokens into it made the share read above 100 %.
- `floor_cost` — the floor the compaction installs, paid again on EVERY request until the next one
  (the smallest priced prompt of the stretch, times the number of requests in that stretch).
- `floor` / `peak` / `band` describe the **LAST** stretch (the priced requests after the last
  compaction): `band = peak - floor` is the context actually FREE before the next compaction, and
  `fl% = floor/peak ≥ 75 %` is the saturation a session sits in.

A session is flagged **THRASH** when it compacts at least twice, at least once an hour **of its own
span**, with at least `--min-req` priced requests. A session whose requests all carry the same second
has a zero span: its rate is undefined, printed `n/a`, and it is never THRASH.

Only a **priced** request counts (response captured, prompt > 0): a request still in flight has no
prompt yet, and a compaction that never got a response is one event, not two (`u=` / `ucomp=`).

The row is the session's **dominant model**'s (#1680 — the model with the most priced requests; a tie
goes to the smallest name). A request of another model, or one flagged `cc_is_subagent=true`, is set
aside for the floor and counted (`minor=` / `sub=`; `allsub=` when every priced request is flagged).
That filter is for the **row**: the TOTAL's two `share_of_window_*` ratios divide by **every priced
request of the window**, set-aside ones included (#1688 — #1683 had let the denominator shrink to the
dominant models' traffic, and both shares read a rise the instrument had made). The TOTAL prints the
two denominators (`window_prompt=` / `window_output=`) beside the rows' own traffic
(`dominant_prompt=` / `dominant_output=`); `--denominator` on the same corpus totals the same window
per served lane, which is the independent check that the denominator is the window.
