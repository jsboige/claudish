# Subscription consoles — the wall ledger

The cascade is driven by other people's quota walls. A wall is only legible from
the provider's own console: the proxy sees the *refusal*, never the remaining
budget or the reset anchor. This file is the inventory of those consoles and the
instrument to read them.

Catalogue (single source): `python scripts/console-tabs.py list` ·
`scripts/console-tabs.py urls` prints the reopen list, one URL per line.
Readings accumulate in `~/.claudish/console-readings.jsonl` (machine-local, never
committed — one JSON object per observation, so a series exists instead of a
snapshot).

**Reading the series from any seat** (user, 04/11): the browser profile is **not**
exclusive to ai-01 — measured 03/12 on the hub seat (po-2025), whose own
playwright profile was authenticated on MiniMax (read 20:42Z) and on z.ai (read
20:43Z) in the same run. The profile lock is **per machine**, so each seat may
carry its own sessions. What stays single-writer is the **ledger**: the seat
that publishes owns the shared copy, and a seat that merely reads appends to its
own local `console-readings.jsonl` only; `console-tabs.py publish` mirrors it to
`<gdrive>\Backups-Cloud\claudish\console-readings\console-readings.jsonl` (the
private Drive, next to the capture archives — never git, console figures stay
internal), with a `_meta.json` beside it (`published_at`, `rows`, `last_ts`,
`sha256_16`). On any machine: `python scripts/console-tabs.py series --days 14` reads
the seat's local ledger AND that shared copy when the seat holds both — the union of
their rows, a row present in both printed once — and names every file it read with
its newest date; `--ledger <path>` reads that one file alone. Until 20/12 (#1831) the
local ledger came first and the shared copy only when no local one existed: on the
hub seat, whose own ledger had stopped on 13/12, `series` answered that no console
had been read for 48 h while the shared copy held rows 18 h old. `series` ends with the
**age of each provider's last line** and names the providers silent for more than 48 h
(`PÉRIMÉS`), read on the whole ledger — both files — whatever `--days`: a reader that
stopped is named, not absent from a clean table. `PÉRIMÉS` names a console that **no
file** feeds: one read on another seat reads fresh here. A seat whose own registry
stopped is told so by its `source :` line (its newest date), not by the ages.

**`FIGÉ depuis <ts>` (#1893) — a row's `ts` dates the READING, never the page.** From
20/12 10:25Z to 22/12 12:55Z one seat's reader took 202 readings of three tabs whose
text never changed, every row stamped fresh. `series` reads the page itself now. A
row is `FIGÉ depuis <ts of the first identical reading>` when its **relative
countdown did not move** while the clock passed that countdown's own resolution (a
minute countdown after 6 min, a whole-day one after a day — 5 min of slack), or
when it still announces a **reset instant the reading's clock has passed** (z.ai's
« Heure de réinitialisation », waited 12 h more when the page prints no zone); the
age block then shows the **figure's** age from that instant, the row's beside it.
A **reset instant still ahead is no clock**: the first reading of a text is clean
(the text just changed), the same text read again is `gel non vérifiable — l'heure
de réinitialisation annoncée est encore à venir` until the instant passes, then
`FIGÉ` from the run's first reading. Read as a clock on 22/12, an instant weeks
ahead kept z.ai's and Qwen's rows clean on runs of one unchanged text hundreds of
readings long (review of #1897).
A page printing neither — DeepSeek, OpenAI, claude.ai, whose « Réinitialisation le
vendredi 02:00 » is a weekly wall time, not an instant — is `gel non vérifiable`:
it cannot be proven frozen and must not read as fresh; the count of distinct texts
over 48 h beside it is a hint, never a verdict. Pins: `scripts/tests/test_console_tabs_series.py`.

The copy is atomic and **never shrinks**: a
publish whose local ledger has fewer rows than the shared copy is refused (exit 3).
Freshness: the console reader publishes after each 15-min snapshot once restarted on
the patched version; until then each coordinator cycle publishes (≤ 8 h). Check
`_meta.json` `last_ts` before quoting a figure as current.

## The plans' quotas without a browser

`python scripts/plan-quotas.py`, on the hub seat, answers "how full is each plan, and when does it hit its
wall" in about three seconds, for z.ai, MiniMax, Kimi, OpenAI and Anthropic. The first three are asked through
their own API from inside the hub container, which already holds the keys: no key is printed or leaves it. OpenAI
and Anthropic come from the hub's `/health` (`codexUsage`, `anthropicUsage` #1876).

Those two are read on the answers the hub relays, so the line says when (`vu à 21:04Z`); after a weekly reset it
says `remise à zéro passée : plus rien lu depuis` until the next answer. `/health` keeps one Anthropic reading per
access token, and a login changes token several times a day: the freshest one is shown. Two different resets to
come, read within the same hour, mean two accounts; the line is then `NON LU` rather than a mix of both.
`/health` dates the percent and its reset separately, and a reset can be refreshed alone (#1876): the freshest
reading is the one whose **percent** was read last, and a percent read before a reset that has since passed is
told `remise à zéro passée : plus rien lu depuis` even when the date beside it is next week's — the reset it
crossed is read back from the history (#1967). A percent read at or after that reset is the new count, whatever
older reading another token still holds.

One line per plan and window: percent used, points per hour, the announced reset, and the reading: `MUR vers
18:40Z, 12 h avant la remise à zéro`, `tient jusqu'à la remise à zéro`, or `PLEIN`. Each run appends to
`~/.claudish/plan-quotas.jsonl` (machine-local, never committed). Two
things need that history:

- **the pace**, which stops at the start of the running window and needs 20 minutes between two readings. The
  task `ClaudishPlanQuotas` therefore reads every 30 minutes; register it with
  `scripts/register-lane-board-task.ps1 -Script D:\dev\claudish\scripts\plan-quotas.py -TaskName
  ClaudishPlanQuotas -EveryMinutes 30 -AtMinute 3`, `-WhatIf` first. **A week or a month is judged on the last
  24 hours, a five-hour window on the last three** (`--hours` forces one width). Never divide the percentage by
  the time since the reset: the average keeps an old burst alive (23/12, Anthropic: 2.1 points per hour since the
  reset, 0.8 over the last six hours). The line says how many hours were really read: `0.9 (sur 24 h)`. Two
  Anthropic logins whose weekly resets sit minutes apart are two counters: the pace never crosses from one to the
  other (#1967);
- **a counter that went down before its announced reset**, listed for seven days: a gift from the provider, or
  a reset card. On 23/12 a plan's week was emptied five days early (#1938) and nothing said so. Anthropic alone is
  read through several logins under one name: there a fall whose reset date moved is another account's week, not
  a gift (#1967). Every other plan has one reader, and there a moved reset is the early reset itself — Codex's
  week and MiniMax's five hours start again, on a new date.

Exit 1 names the plan that did not answer, or whose answer changed shape, down to the one OpenAI account
(`openai #2`) while its neighbour is read; exit 2 means no hub here. An OpenAI percent without its reset is
refused: a hub image older than #1858 reads the empty slot and says 0 %.

**DeepSeek has no plan, so the same run reads its balance** (#1940) and shows it in a table of its own: dollars
spent over the pace window, 24 h and 7 days, the month that rhythm leads to, and the day the balance reaches
zero. The spend is the sum of the falls between two readings, so it holds every consumer of the account, those
that never cross the hub included; `lane-saturation.py` says which seat. Four limits:

- a rise is a top-up and counts for nothing, and what was spent between the two readings around it is lost;
- the month and the zero date need the 24 h window filled. A window is filled when its first reading comes at most
  one hour late (the task reads every half hour), so 23 h of readings is the least that extrapolates;
- a window that is not filled says how many hours it holds. After a hole in the readings, the wider windows are
  still shown; they are left out only when the whole history already fits in the narrower one;
- the balance moves when DeepSeek bills, not at the call: two equal readings a few minutes apart prove nothing.

What it does not see: Qwen and Mistral; OpenAI's five-hour window, and Anthropic's when the answers do not
carry it (23/12: they did not). The consoles below remain the reference for those, and for the other
balances.

**One plan week, replayable** (#1726): `python scripts/plan-week-snapshot.py --out <file.json>`, on the hub seat,
gives for each plan the last week closed (its own reset) `machine:workspace` × role × payer from the usage store,
beside the percents this history recorded, each with its time. `--session-map <map>` names the lanes as the hub's
export does, `--at <time>` picks an older week, `--replay <file.json>` computes the same weeks again and says what
differs. It asks no provider, so an old snapshot is never a fresh measurement. Read its `Flags` before a figure:
a week the store or the history does not cover, a silent hour, a machine with no line and a moved reset are named
there, and what never crossed the hub is unknown, not zero.

## The console profile

All consoles are read through the **playwright MCP's persistent browser profile**.
One browser, several tabs, one session cookie per provider. Consequences:

- **A lost cookie is the normal failure**, not an incident: the tab lands on a
  login wall. Ask the user to re-authenticate in the visible tab — do not attempt
  a password flow, and never type credentials.
- **The MCP owns the profile lock**, so no second process may launch the same
  profile. A script cannot drive these tabs; it can only hold the catalogue.
- **Never click a destructive control in a console.** In particular z.ai's
  *« Réinitialiser le quota »* spends one of a finite number of resets, and any
  "top up" / "activate additional usage" button spends money. Reading is the job.

## Reading recipe

    # 1. reopen (only the missing tabs — the rest usually survive)
    roosync playwright browser_tabs list
    roosync playwright browser_tabs new <url>          # per missing console

    # 2. read: text digest, bounded, never a full snapshot (a snapshot of a
    #    dashboard is thousands of lines for one number)
    browser_evaluate: () => { const t=(document.body.innerText||'').replace(/\n{2,}/g,'\n').trim();
                              return { url: location.href, text: t.slice(0, 700) }; }

    # 3. when the number is buried, target it instead of dumping the page:
    browser_evaluate: () => { const m=(document.body.innerText||'').match(/[^\n]*(Utilisation|[Ll]imite|restant|Réinitialis)[^\n]*/g)||[];
                              return m.slice(0,20); }

    # 4. persist
    python scripts/console-tabs.py log --provider zai --field "5h=100%" --field "resets_available=3"

`location.href` matters: some consoles rewrite the URL with trace parameters
(QwenCloud does), so record the clean form and never paste the session-laden one
into a document.

### A tab is not a live view — reload before you read

An open tab renders when it was last loaded, not when it is read. Measured
2026-11-03 on a plan-usage console: the DOM was **byte-identical at 14:45Z to the
reading taken 4 h 45 earlier — same share, same countdowns** — and only a
`browser_navigate` to the same URL moved both the consumed share (by ~13 %
relative) and the remaining window (from hours to minutes). Nothing in the text
announces the staleness: the countdown still reads like a countdown.

So step 2 carries a step 0 — **`browser_navigate` to the console URL before
extracting**, and record the instant of the *reading*, not of the tab. Two
consecutive readings that agree to the minute on every countdown are the same
render, not a flat curve: re-read before concluding either. `series` says so on the
ledger — `FIGÉ depuis <ts>` marks such a reading (see the top of this file).

### From a reading to a projection

`scripts/minimax-projection.py` (pins: `scripts/tests/test_minimax_projection.py`)
computes the weekly wall from a single reading and **refuses a caller-chosen pace
window**: the window is `reset_anchor − 7 d`, so the pace is elapsed time since the
window opened, never the gap between two samples. The distinction is not academic —
on a decelerating curve the two windows disagree by more than ×2 on the same reading,
enough to flip "the wall lands before the reset" into "no wall", and on 2026-11-03
three successive hand computations of one journal came out ×1.7 apart (cumulative
pace, a 5.3 h gap, and a reset anchor slipped by a day applied to remaining time).
`--recompute-log` re-derives a whole journal with the canonical column and flags the
rows that disagree; `--assume-anchor` repairs a row whose stored anchor slipped a
day (the same reading projects **×3 higher** on that anchor).

⚠ Measured console levels never enter this repository (public fork): the readings
live in the machine-local watch logs. What travels here is the ratio, the duration
and the arithmetic.

## The inventory

| id | console | answers | wall shape it produces |
|---|---|---|---|
| `minimax` | platform.minimax.io/console/usage | 5 h **and** weekly plan usage | weekly wall → haiku cascade diverts to `role:sonnet` |
| `zai` | z.ai/manage-apikey/coding-plan/personal/usage | Coding Plan **5 h** quota, MCP quota, available resets | `1302` rate limit + `1308` 5 h window, arms the **sonnet** bucket for 20-40 min |
| `kimi` | kimi.ai/settings/subscription | **5 h and 7 day** Code windows | 7-day saturates and stays at 100 % for days |
| `deepseek` | platform.deepseek.com/usage | **the PAYG bill**: balance, 30-day cost/requests/tokens | none — this is what the other walls cost |
| `qwen` | home.qwencloud.com/analytics/token-plan/individual | **monthly** Token Plan quota + reset timestamp | dead for the rest of the month once at 0 % |
| `mistral` | admin.mistral.ai/subscription | API allowance **included in the Pro subscription** | `402 API budget exhausted` — a *budget*, not a rate limit |
| `claude` | claude.ai/new#settings/usage | Anthropic plan weekly limit + reset | the interactive seats' own ceiling |
| `chatgpt` | chatgpt.com/settings/usage?tab=overview | weekly limit shared by Codex/Work/agents | Codex capacity |
| `copilot` | github.com/settings/copilot/features | monthly AI credits | rarely bound — a large idle reservoir |
| `openrouter` | openrouter.ai/workspaces/default/activity | **PAYG aggregator** — what the fleet pays when a direct step is walled and the route lands on `or@` | an aggregator wall moves the bill, not the cap |
| `anthropic-payg` | console.anthropic.com/settings/billing | **PAYG API**, distinct from the claude.ai plan; carries a monthly credit | *to authenticate* — the natural home for the dashboard condensation (Haiku) if vllm no longer wants it on swift |
| `openai-payg` | platform.openai.com/settings/organization/usage | **PAYG API**, distinct from the chatgpt weekly plan | *to authenticate* |

⚠ Two pairs are easy to conflate: **claude.ai plan ≠ Anthropic PAYG**, and
**chatgpt weekly plan ≠ OpenAI PAYG**. They are separate counters with separate
wallets; a read of one says nothing about the other.

**A console printing two named blocks (MiniMax, #1920):** `series` reads `used`
and `reset` from the `Weekly limit` block and prints the `5-hour limit` block
under `used_5h` — never as `used`. While a named block opens the page, the
generic line patterns may not fill `used` or `reset`: an unreadable weekly figure
leaves `used` absent, not borrowed from the 5-hour share.

### Provenance — the tab set moves

The catalogue is the single source of *what each console answers*, not of *what
was open at some past instant*. The user opens and closes tabs; a URL recorded
once and printed later can land the next session on a page with no session, which
reads as a dead plan. Every entry therefore carries a `provenance` (`vu` in
`list`): `verbatim tab-NN, <instant>` = read off that live tab at that instant,
`jamais observé` = a standard console path still to confirm. **Re-verify an entry
whose provenance is old before reopening it**, and correct it here rather than
inheriting a stale link.

## Readings live elsewhere

Levels — balances, percentages, reset anchors — **never go in this file**: they
expire the moment they are written and eight-day-old numbers get read as current.
They accumulate in `~/.claudish/console-readings.jsonl` (machine-local) and are
reported on the fleet dashboard. What belongs here are the **structural** facts
that do not move: Mistral's API allowance is monthly and included in the Pro plan;
Qwen's Token Plan is a monthly window; Kimi carries two windows (5 h and 7 d); the
Anthropic account carries a monthly PAYG credit distinct from the claude.ai plan.

## Why this matters to the cascade

A wall in a console is not the same event as a wall in the proxy log. Three
distinctions that changed a diagnosis on 2026-11-02:

1. **A rate limit is not a quota.** `1302` ("rate limit reached for requests")
   clears in seconds and *still* arms a 20-40 minute bucket wall, because two
   consecutive qualifying refusals arm the SONNET bucket
   (`CLAUDISH_FAILOVER_ARM_AFTER`, default 2). The console shows the 5 h quota
   still refilling while the lane is benched — the cost is ours, not theirs.
2. **A budget is not a rate limit.** Mistral's `402 API budget exhausted` is a
   **prepaid allowance inside the subscription**, monthly, not a 5 h window. It
   cannot be waited out; only the calendar closes it.
3. **A 7-day window is not a 5-hour window.** Kimi's 5 h sits at 0 % while the
   7-day sits at 100 %: the step is refused for days, and a 5 h reading alone
   would wrongly call it healthy.

Reading rule that follows: **never infer a wall's shape from its status code
alone.** Read the console for the window that produced it, and record the reset
anchor with the percentage.

## Adding a console

Append one entry to `CONSOLES` in `scripts/console-tabs.py` (`id`, `name`, `url`,
`role`, `auth`, `fields`, `provenance`, and `todo: True` while unauthenticated).
`provenance` is mandatory in practice: say which tab you read it off and when, or
write `jamais observé`. No other file needs to change; `list` and `urls` pick it up.
