<#
.SYNOPSIS
  Split-brain / ghost-session scan for a Claude Code host (read-only).

.DESCRIPTION
  Answers four questions a fleet operator actually asks, each from a source
  that is authoritative for that question — never from a proxy signal:

    1. Which Claude sessions are LIVE on this machine right now?
       Source: transcript files under <ProjectsRoot>\<project>\<session>.jsonl,
       by mtime. A session id spread over MORE THAN ONE file is flagged
       DUPLICATE — the one shape a split brain leaves behind at rest, since a
       single live session owns exactly one transcript.

    2. Which processes are behind them, and did anything double-fire?
       Source: ONE unfiltered Win32_Process snapshot (CIM, not Get-Process —
       the latter fails silently on VS Code "utility-node" parents and invents
       ghost parents, measured 2026-10-04 po-2024). A claude.exe carries NO
       session id in its command line when VS Code spawns it (--output-format
       stream-json stdio), so process->session mapping is impossible by
       design: the session check is (1), the process check is the double-fire
       signature — THE SAME COMMAND STARTED TWICE BY THE SAME PARENT in the
       window — never a same-name burst: one Claude Code session legitimately
       launches several MCP servers at once (launcher+server node.exe each,
       DISTINCT command lines), so any name/threshold burst is in permanent
       alarm on a real host (measured on ai-01, review #342: rc=1, 20
       PROCESS-BURST flags on a healthy machine — 21:06:27Z session start,
       3 MCPs = 6 node.exe under explorer.exe); and never a
       same-command-different-parent burst either: after a host reboot + VS
       Code update, ELEVEN restored windows each launched an identical
       450-char claude.exe command under ELEVEN DISTINCT Code.exe parents and
       the (name, command) key flagged them all (rc=1, 35 flags, 2026-10-05
       20:40:17-20:41:54Z) — the parent pid joined the key after that. The
       single snapshot also serves root-ancestor
       resolution for the display — a per-process filtered query costs
       ~1.5 s each and a 40-process scan spent a minute on them (review #342).

    3. Are the scheduled launchers sane?
       Source: Get-ScheduledTask, EVERY action of each task (a task with
       several actions is inspected on each — a first-action-only read misses
       a direct claude launch hidden as action #2, review #342). Flags: an
       action launching `claude` WITHOUT the VBS/PowerShell indirection
       (repointing/leak signature, doctrine 2026-09-27), several actions
       sharing one target (real duplication — COUNT BY ACTION, NEVER BY NAME:
       one task with three triggers prints three identical rows in
       schtasks /v and is NOT a duplicate, measured 2026-10-05 po-2025), and
       a failing LastTaskResult in ANY state. Result codes are INTERPRETED,
       never tested by `!= 0`: the benign set is the NINE codes held in the
       code below (0 plus 0x800710E0 IgnoreNew-overlap and the SCHED_S_*
       status family 0x41300-0x41305, 0x41325 — READY, RUNNING, DISABLED,
       HAS_NOT_RUN, NO_MORE_RUNS, NOT_SCHEDULED, QUEUED are statuses, not
       failures); 0x41306 TERMINATED is deliberately NOT benign. Anything else
       non-zero flags — a Ready task whose last run died (LastTaskResult=1) is
       exactly the "ghost cron fails on every tick" shape the old Running-only
       test could not see.

    4. Which cron armings live in the session transcripts, and did two
       sessions — in one dir or in two — arm the same loop? (mandate #362 P2,
       #1459)
       Source: the CronCreate traces inside EVERY transcript under
       <ProjectsRoot>\<ws-dir>\<session>.jsonl — each arming is a
       "cron":"<expr>","prompt":"<text>" pair on a line that carries its own
       "timestamp". The roster keyed on (ws-dir, cron, prompt) keeps the LATEST
       arming per key: last= is what separates history from the living.
       The prompt-root names the LOOP. A slash command as typed
       (/coordinate-adjoint); else an explicit "lane <machine>[:<workspace>]"
       token; else the first three words, lowercased. The first token alone
       rooted every prose loop of the fleet on the word "Cycle" — two distinct
       lanes in permanent false DOUBLON (#1459). At most three words of a
       prompt are ever printed; the body never is.
       Flags: DOUBLON — one prompt-root armed from MORE THAN ONE workspace dir
       with the dirs' latest armings within 48h of each other (the 2026-10-01
       shape: CoursIA-2 worktrees armed their own /coordinate-adjoint while the
       main workspace held its — two simultaneous adjoint loops, the OpenAI
       burn). INTRA-DIR — one prompt-root armed as MORE THAN ONE distinct cron
       id INSIDE one workspace dir, latest armings within 48h of the newest:
       two sessions of the same dir, which a dir count can never see (the
       2026-12-05 CoursIA shape). The cron id is read from the CronCreate
       result line, bound to the arming through the call's tool_use id (or
       from a session_cron_carry attachment); an id whose "Cancelled job"
       trace is later than its last arming is retired, and so is a one-shot
       that has already FIRED (#1507 — a lane's successive wake-ups are not a
       loop armed twice). Its fire time is read from the scheduler's own
       instant first (nextFireAt on the CronCreate result line, where the
       result also says "recurring":false — the job is a one-shot by the
       trace's word, whatever its expression), else from the expression's
       literal minute/hour/day/month — read on the clock of the seat RUNNING
       THE SCAN, since a cron names LOCAL wall-clock minutes and this is the
       clock the process has; a day-of-week field other than "*" is not
       evaluated and the candidate is reported NOT CLASSIFIED (#1518). A one-shot
       still due keeps counting, a recurring job is never retired this way,
       and an unbound arming is
       rostered but never counted here. -AsOf freezes the clock all of this
       is judged against.
       The roster says ARMED, never ALIVE: INTRA-DIR names candidates, the
       nominative check (CronList / CronDelete) stays with the carrying
       session. STALE — a prompt-root the CALLER declares alive (-AliveRoles)
       whose last arming exceeds -StaleDays (the /executor */30 secretary
       believed alive but last armed 2026-08-24). STALE is INFO and never
       flips the exit code: "reputed alive" is a belief the caller asserts,
       not something this scan measures, and an empty -AliveRoles (default)
       means the class never fires.

  INCREMENTAL CRON ROSTER (#1639). Question 4 used to re-read EVERY transcript
  on EVERY run: 23.4 GB every 15 minutes on po-2025, where 54 runs piled up
  and held 11 GB on 10/12. The roster now keeps a per-file STATE: for each
  transcript its length, its mtime, the byte offsets already read and the
  cron traces already extracted (armings, CronCreate results, CronDelete
  traces; never a prompt body: a root and a fingerprint, as below). A file
  is read from its saved offset only: the bytes appended since the last
  run, an unread file backwards from its end (the newest history first),
  and in full again only when it is new, when it SHRANK, or when an OLDER
  file replaced it. Growth is judged on the directory entry's length and
  mtime (what Get-ChildItem reports): measured 2026-12-10 on 40 live
  transcripts on po-2026, no writer holds its transcript open between two
  appends (an exclusive open succeeds on every one), so the entry is fresh;
  a writer that did keep the handle open would show a stale entry and its
  tail would be read when the entry refreshes — later, never lost.
  A deleted transcript leaves the state and its armings
  leave the roster, exactly as they left a full scan; old armings stay in
  the state, so the STALE view keeps its depth. An unterminated last line
  is not read: a transcript line is a record when it ends with a line feed
  (a writer mid-append is not one yet). One run reads at most
  -MaxBytesPerRun and spends at most -MaxSecondsPerRun; what is left is a
  BACKLOG, reported INCOMPLETE (exit 2: a partial roster's "no flag" is a
  non-verdict) and continued from the saved offset by the next run. The
  first run on a large corpus is such a catch-up. -FullRescan ignores the
  offsets and reads everything in one unbounded run: the reference side of
  the comparison the incremental mode is verified by.

  READ-ONLY on everything it looks at. No process, service, task or
  transcript is modified. A detector that acts on what it finds is the #173
  shape (teardown without rebuild). The suite pins this with an AST guard.
  The ONE file this scan writes is its own scan state (above), by atomic
  replace.

  ⚠ Coverage limit, printed in the report: a NON-ELEVATED run is blind to
  SYSTEM-owned tasks (the #169 trap — an empty result is indistinguishable
  from absence). Run elevated for full task coverage; the session and process
  sections are complete either way.

  Exit codes: 0 = all three sources read, no flag · 1 = flags found ·
  2 = INCOMPLETE — a source was unreadable (ProjectsRoot absent, Win32_Process
  query failed, Get-ScheduledTask failed), or -AsOf was given and could not be
  read, or the cron roster still has a backlog (INCREMENTAL CRON ROSTER,
  above), so its section is blind and "no
  flag" there is a non-verdict. 2 outranks 1: a cron wrapper must never
  mistake blindness for clean.

  PROCESS-BURST flags a DOUBLE-FIRE only — the same command line started
  twice BY THE SAME PARENT within BurstWindowSec — because a burst of
  DISTINCT commands is what every healthy session start looks like, and the
  same command under distinct parents is what a VS Code window restore looks
  like (both measured on ai-01, review #342). A process whose command line is
  unreadable (access denied, non-elevated) is never grouped: two unknowns are
  not equal.

  Flags carry ISO 8601 UTC timestamps (machine-local times drift across hosts
  and against the hub's UTC logs).

.PARAMETER ActiveMinutes
  Transcript mtime window that counts as "live". Default 30.

.PARAMETER StaleDays
  Age beyond which a -AliveRoles prompt-root's last CronCreate arming prints an
  INFO STALE line. Default 14.

.PARAMETER AliveRoles
  Prompt-roots (first token of the cron prompt, e.g. '/executor') the caller
  declares alive. Empty (default) = the STALE class never fires: the belief
  that a role is alive is carried by the operator's roster, never discovered
  here.

.PARAMETER BurstWindowSec
  Birth window for the PROCESS-BURST double-fire signature: two or more
  processes launched BY ONE PARENT with an IDENTICAL command line within this
  many seconds. Default 3. A machine-wide co-birth count is ALSO printed
  unconditionally — raw visibility, no threshold.

.PARAMETER AsOf
  The SESSION-ROSTER's clock: an ISO 8601 instant (UTC, or carrying its
  offset — one without an offset is read on this seat's clock) the roster
  answers for, like the sibling roster's --as-of. Empty (default) = now. The
  one-shot retirement and the 48h windows of DOUBLON and INTRA-DIR are judged
  against it, so a pin can freeze them; the session, process and task
  sections keep the real clock. An unreadable value is an input error (exit
  2, INCOMPLETE): the roster then answers on the real clock and says so,
  never a silent "now".

.PARAMETER StatePath
  The cron roster's scan state file (#1639, INCREMENTAL CRON ROSTER above).
  Default: ~/.claudish\split-brain-scan.state.json when -ProjectsRoot is the
  default ~/.claude/projects. With ANY other root the default is NO state
  file: the scan reads everything, unbounded, and writes nothing, unless
  this parameter names one. A state file that belongs to another
  ProjectsRoot (it records its root) is ignored and left untouched.

.PARAMETER MaxBytesPerRun
  The most transcript bytes one run reads for the cron roster. 0 = unbounded.
  Default 1 GiB. What is not read is a backlog: exit 2, INCOMPLETE, and the
  next run continues from the state file. Unbounded on its own when no state
  file is in use (nothing would remember the offsets) and under -FullRescan.

.PARAMETER MaxSecondsPerRun
  The wall-clock bound of the same reads. 0 = unbounded. Default 90, well
  under the timeout its caller allows the scan (session-watch.ps1,
  -SplitBrainTimeoutSec). Same unbounded cases as -MaxBytesPerRun.

.PARAMETER HistorySliceBytes
  How much of a transcript's unread history one round of a run reads, from
  the end backwards, per file. Default 64 MiB. Not a correctness knob: a
  smaller slice only spreads the same reading over more rounds.

.PARAMETER FullRescan
  Ignores the saved offsets and reads every transcript in full, unbounded,
  then saves the state. The reference side of the comparison the
  incremental mode is verified by: its SESSION-ROSTER output equals this
  run's on a corpus at rest.

.EXAMPLE
  pwsh -File scripts/split-brain-scan.ps1
  powershell -ExecutionPolicy Bypass -File scripts/split-brain-scan.ps1 -ActiveMinutes 120
  pwsh -File scripts/split-brain-scan.ps1 -AliveRoles '/executor','/coordinate-adjoint'
  powershell -ExecutionPolicy Bypass -File scripts/split-brain-scan.ps1 -FullRescan
#>
[CmdletBinding()]
param(
    [int]$ActiveMinutes = 30,
    [string]$ProjectsRoot = (Join-Path $env:USERPROFILE '.claude\projects'),
    [int]$BurstWindowSec = 3,
    [int]$StaleDays = 14,
    [string[]]$AliveRoles = @(),
    [string]$AsOf = '',
    [string]$StatePath = '',
    [long]$MaxBytesPerRun = 1073741824,
    [int]$MaxSecondsPerRun = 90,
    [long]$HistorySliceBytes = 67108864,
    [switch]$FullRescan
)

$ErrorActionPreference = 'Continue'
$now = Get-Date
$flags = New-Object System.Collections.Generic.List[string]
$incomplete = New-Object System.Collections.Generic.List[string]

function Write-Section([string]$t) { Write-Output ''; Write-Output ("=== " + $t + " ===") }

# ---------------------------------------------------------------- 1. sessions
Write-Section "LIVE SESSIONS (transcripts touched in the last $ActiveMinutes min)"
$live = @()
if (Test-Path -LiteralPath $ProjectsRoot) {
    foreach ($proj in (Get-ChildItem -LiteralPath $ProjectsRoot -Directory -ErrorAction SilentlyContinue)) {
        foreach ($f in (Get-ChildItem -LiteralPath $proj.FullName -Filter '*.jsonl' -File -ErrorAction SilentlyContinue)) {
            $age = ($now - $f.LastWriteTime).TotalMinutes
            if ($age -le $ActiveMinutes) {
                $live += [pscustomobject]@{
                    Session = $f.BaseName
                    Project = $proj.Name
                    AgeMin  = [math]::Round($age, 1)
                    SizeMB  = [math]::Round($f.Length / 1MB, 2)
                }
            }
        }
    }
} else {
    # Absent root = the whole section is blind, not "no sessions": the default
    # path can be reallocated by an env change, and an OK verdict built on an
    # unread source is the false-clean shape exit 2 exists for (review #342).
    $incomplete.Add("transcripts (no ProjectsRoot at '$ProjectsRoot')")
}
if ($live.Count -eq 0) {
    Write-Output "  (none)"
} else {
    $live | Sort-Object AgeMin | Format-Table -AutoSize | Out-String -Width 200 | Write-Output
}

# the one at-rest split-brain shape: one session id, several transcript files
$dupes = $live | Group-Object Session | Where-Object { $_.Count -gt 1 }
foreach ($d in $dupes) {
    $flags.Add("DUPLICATE-SESSION: session $($d.Name) is live in $($d.Count) transcript files: " + (($d.Group | ForEach-Object { $_.Project }) -join ', '))
}
Write-Output ("  live sessions: {0}   distinct ids: {1}" -f $live.Count, ($live | Select-Object -ExpandProperty Session -Unique).Count)

# --------------------------------------------------------------- 2. processes
Write-Section "PROCESSES (claude / node / bun) and birth bursts"
$snap = @()
try {
    $snap = @(Get-CimInstance Win32_Process -ErrorAction Stop)
} catch {
    Write-Output ("  (Win32_Process query failed: " + $_.Exception.Message + ")")
    $incomplete.Add('Win32_Process (process section blind)')
}
$allProcs = @{}
foreach ($p in $snap) { $allProcs[[int]$p.ProcessId] = $p }
$procs = @($snap | Where-Object { $_.Name -match '^(claude|node|bun)(\.exe)?$' })

function Get-RootAncestor([int]$procId) {
    # Walks the ONE snapshot — no per-process CIM round-trip. A parent pid
    # absent from the snapshot is gone-or-protected: the topmost reachable
    # node IS the root and is named. (The original branch queried the missing
    # parent and its catch was dead code — a filtered Win32_Process query for
    # a dead pid returns $null, it does not throw, so the "gone" case rendered
    # as an empty name; review #342.)
    $seen = @{}
    $cur = $procId
    while ($allProcs.ContainsKey($cur)) {
        if ($seen.ContainsKey($cur)) { return ("(cycle:" + $cur + ")") }
        $seen[$cur] = $true
        $par = [int]$allProcs[$cur].ParentProcessId
        if (-not $allProcs.ContainsKey($par)) {
            return ($allProcs[$cur].Name + "(" + $cur + ")")
        }
        $cur = $par
    }
    return ("(gone:" + $cur + ")")
}
$rows = @()
foreach ($p in $procs) {
    $rows += [pscustomobject]@{
        Pid       = [int]$p.ProcessId
        ParentPid = [int]$p.ParentProcessId
        Name      = $p.Name
        Started   = $p.CreationDate
        Cmd       = ("" + $p.CommandLine).Trim()
        Root      = (Get-RootAncestor ([int]$p.ProcessId))
    }
}
$rows | Sort-Object Started | Format-Table -AutoSize | Out-String -Width 200 | Write-Output
Write-Output ("  total: {0}" -f $rows.Count)

# PROCESS-BURST = what a double-fire IS: THE SAME LAUNCHER starting THE SAME
# COMMAND twice in the window. Key = (parent pid, Name, command) — review
# #342, second pass. The first rework keyed on (Name, command) alone and the
# ai-01 live run refuted it: after the 19:56Z host reboot + VS Code update,
# ELEVEN restored windows each launched a Claude Code panel between
# 20:40:17 and 20:41:54Z — eleven claude.exe with the SAME 450-char command
# line (VS Code puts no session id on it) under ELEVEN DISTINCT Code.exe
# parents: 35 PROCESS-BURST flags, rc=1 at both interpreters, on a healthy
# machine. Measured on the same snapshot: (Name, command) groups 11 of them,
# (parent, Name, command) groups 0. A double-fire is the same LAUNCHER doing
# the same thing twice — an extension host opening two identical panels, a
# claude.exe launching one MCP server twice, two identical actions under one
# Schedule service — all still caught; two windows each restoring their panel
# is not that shape. The arguments are kept in the FLAG, exactly as DIRECT
# does; only equality is tested. Threshold 2: any second launch of an
# identical command by the same parent inside the window is a duplication,
# never a burst of distinct commands.
# A process whose CommandLine is UNREADABLE (access denied, non-elevated — 3
# on ai-01) enters NO equality group: "unavailable" is a rendering, not an
# identity, and two unknowns are not equal.
$groupable = @($rows | Where-Object { $_.Cmd })
foreach ($g in ($groupable | Group-Object ParentPid, Name, Cmd)) {
    $sorted = $g.Group | Sort-Object Started
    for ($i = 0; $i -lt $sorted.Count; $i++) {
        $j = $i
        while (($j + 1) -lt $sorted.Count -and (($sorted[$j + 1].Started - $sorted[$i].Started).TotalSeconds -le $BurstWindowSec)) { $j++ }
        if (($j - $i + 1) -ge 2) {
            # UTC ISO timestamp: machine-local times drift across hosts and
            # against the hub's UTC logs (review #342). The message is built
            # before Add(): `"..." -f a, b, c` inside a method call parses as
            # several Add() arguments and -f gets one arg for four
            # placeholders (measured 2026-10-05).
            $ts = ([datetime]$sorted[$i].Started).ToUniversalTime().ToString('o')
            $msg = "PROCESS-BURST: {0} x identical {1} command born within {2}s under parent {3} (first {4}) -> {5}" -f (($j - $i + 1), $sorted[$i].Name, $BurstWindowSec, $sorted[$i].ParentPid, $ts, $sorted[$i].Cmd)
            $flags.Add($msg)
            $i = $j
        }
    }
}

# Machine-wide co-birth count, printed unconditionally (info, never a flag):
# the per-parent grouping above answers "did ONE launcher start the same thing
# twice" and deliberately does NOT see the same command spawned by different
# parents — the legitimate VS Code window-restore shape (05/10) — so the raw
# number is what keeps that shape visible without flagging it.
$allSorted = @($rows | Sort-Object Started)
$maxCo = 0
for ($i = 0; $i -lt $allSorted.Count; $i++) {
    $j = $i
    while (($j + 1) -lt $allSorted.Count -and (($allSorted[$j + 1].Started - $allSorted[$i].Started).TotalSeconds -le $BurstWindowSec)) { $j++ }
    if (($j - $i + 1) -gt $maxCo) { $maxCo = ($j - $i + 1) }
}
Write-Output ("  machine-wide max co-births within {0}s (all roots): {1}" -f $BurstWindowSec, $maxCo)

# ------------------------------------------------------------------ 3. tasks
Write-Section "SCHEDULED TASKS (launcher shape and duplication)"
$tasks = @()
try {
    $tasks = Get-ScheduledTask -ErrorAction Stop
} catch {
    Write-Output ("  (Get-ScheduledTask failed: " + $_.Exception.Message + ")")
    $incomplete.Add('Get-ScheduledTask (task section blind)')
}

# ONE ROW PER MATCHING ACTION (review #342): a task with several actions is
# inspected on each — the first-action-only read missed a direct claude launch
# sitting as action #2 behind an innocent VBS action #1. Duplication below is
# counted by ACTION TARGET, never by task name and never by trigger count.
$info = @()
foreach ($t in $tasks) {
    foreach ($act in @($t.Actions)) {
        if (-not $act -or -not $act.Execute) { continue }
        $target = ("" + $act.Execute + " " + $act.Arguments).Trim()
        if ($target -notmatch 'claude|wscript|claude-hidden-launchers|compress-captures') { continue }
        # Per-task LastTaskResult may be unreadable (throttle/ACL): unknown is
        # NOT failed — the row stays with an empty cell, never a flag.
        $last = $null
        try { $last = (Get-ScheduledTaskInfo -TaskName $t.TaskName -TaskPath $t.TaskPath -ErrorAction Stop).LastTaskResult } catch {}
        $wd = ''
        try { $wd = "" + $act.WorkingDirectory } catch {}
        $info += [pscustomobject]@{
            Name     = ($t.TaskPath + $t.TaskName)
            State    = ("" + $t.State)
            Triggers = (@($t.Triggers)).Count
            LastRes  = $last
            Target   = $target
            Execute  = ("" + $act.Execute)
            WorkDir  = $wd
        }
    }
}
# The table shows the EXECUTABLE and working directory, not the full target:
# arguments can carry tokens verbatim (the #192 healthcheck lesson). The
# PROCESS-BURST flag DOES echo the full command line — that is what the
# double-fire signature requires (review #342); a redaction seam here would
# have to be owned by the launcher conventions, which never embed secrets
# (the DirectSecretArg pin lives in the task section's tests).
$info | Sort-Object Name | Format-Table Name, State, Triggers, LastRes, Execute, WorkDir -AutoSize | Out-String -Width 220 | Write-Output
Write-Output ("  launcher-shaped actions visible: {0}   (a NON-ELEVATED run cannot see SYSTEM tasks)" -f $info.Count)

# real duplication = several actions sharing one target (NEVER by name alone —
# and same-target actions inside ONE task fire the launcher twice, which is a
# double-fire even though only one task name is involved)
foreach ($g in ($info | Group-Object Target | Where-Object { $_.Count -gt 1 })) {
    $names = @($g.Group | ForEach-Object { $_.Name } | Select-Object -Unique) -join ' | '
    $flags.Add("DUPLICATE-TASK: $($g.Count) actions share one target under: $names -> " + $g.Name)
}
# the repointing/leak signature: an action LAUNCHING the claude binary with no
# VBS/PowerShell indirection. Match a real launch, never a mere path that
# happens to contain "claude" (…\Temp\claude\<session>\… is a data path).
$launchesClaude = 'claude\.(exe|cmd|bat)\b|\bnpx\s+(@?anthropic[^\s]*\s+)?claude\b|(^|\s)claude\s+(-p|--print|--resume|--continue|--model)'
foreach ($t in $info) {
    if ($t.Target -match $launchesClaude -and $t.Target -notmatch 'wscript|\.vbs|\.ps1') {
        # Executable PATH only, arguments withheld — a task argument can carry
        # a credential in clear (review #342, the #192 healthcheck class).
        $flags.Add("DIRECT-CLAUDE-TASK: $($t.Name) launches the claude binary without the VBS/PowerShell indirection -> $($t.Execute) (arguments withheld — verify manually)")
    }
    # Task result codes are INTERPRETED, never tested by `!= 0` — benign
    # codes print a non-zero LastTaskResult on a perfectly healthy task
    # (0x800710E0 + 0x41301 measured 2026-10-05, po-2025; the SCHED_S_*
    # status family added on review #342, measured on ai-01: 82 tasks carry
    # 0x41303 — every freshly registered task flags until its first run):
    #   2147946720 = 0x800710E0  MultipleInstances=IgnoreNew refused a second
    #                            start while the previous instance still runs
    #                            (#199/#205) — the healthy overlap shape.
    #   267008     = 0x41300     SCHED_S_TASK_READY — a status, not a failure.
    #   267009     = 0x41301     SCHED_S_TASK_RUNNING = "still running".
    #   267010     = 0x41302     SCHED_S_TASK_DISABLED.
    #   267011     = 0x41303     SCHED_S_TASK_HAS_NOT_RUN — LastRunTime holds
    #                            the 1999 sentinel; not a ghost, not a failure.
    #   267012     = 0x41304     SCHED_S_TASK_NO_MORE_RUNS.
    #   267013     = 0x41305     SCHED_S_TASK_NOT_SCHEDULED.
    #   267045     = 0x41325     SCHED_S_TASK_QUEUED.
    # 0x41306 (267014) SCHED_S_TASK_TERMINATED is deliberately NOT benign —
    # a killed task is a signal. Any OTHER non-zero flags in ANY state
    # (review #342): the Running-only test was blind to a Ready task failing
    # on every tick.
    $benign = 0, 2147946720, 267008, 267009, 267010, 267011, 267012, 267013, 267045
    # Disabled tasks are skipped by STATE (#362 calibration, measured 15/10:
    # the machine-local \WMI-Startup-Capture, State=Disabled, carries a frozen
    # LastTaskResult=0xFFFD0000 and cried ~20 flags/day per machine, blocking
    # the kill-armament precondition). A task that cannot run reports frozen
    # history, never a live signal — and the skip stays state-scoped: #342's
    # "any state" intent holds for Ready/Running, so the same result code on
    # a Ready task still flags (pinned in the tests).
    if (($null -ne $t.LastRes) -and ($t.State -ne 'Disabled') -and ($benign -notcontains [long]$t.LastRes)) {
        $flags.Add(("TASK-NONZERO-RESULT: {0} State={1} LastTaskResult={2} (0x{3:X8})" -f $t.Name, $t.State, $t.LastRes, [long]$t.LastRes))
    }
}

# --------------------------------------------------------- 4. session roster
# Mandate #362 (session surveillance organ, P2): the cron roster is rebuilt
# from the transcripts themselves — every CronCreate a session ever issued is
# traced as a "cron":"<expr>","prompt":"<text>" pair on a line carrying its own
# "timestamp". Two anomaly classes, both measured 2026-10-06:
#   DOUBLON — CoursIA-2 worktrees armed their OWN /coordinate-adjoint while
#             the main workspace held its (2026-10-01: two adjoint loops
#             running simultaneously = the OpenAI burn);
#   STALE   — the /executor */30 secretary believed alive, whose last arming
#             dates from 2026-08-24.
#   INTRA-DIR (#1459) — TWO sessions of ONE dir armed the same loop (CoursIA,
#             2026-12-05: 6238a311 at 04:04:18Z and d2dc094e at 04:17:10Z);
#             DOUBLON counts DIRS, so it never saw it.
#
# Prompt-root identity (#1459). The rule used to be "first token of the
# prompt", and every prose loop of the fleet starts with the same word:
# "Cycle CONTINUE lane myia-po-2025:CoursIA" and "Cycle ADJOINT lane
# myia-po-2025:CoursIA-2" both rooted on "Cycle" — two distinct lanes in
# permanent DOUBLON (8 false lines in po-2025's session-watch.log, 05:04Z to
# 07:38Z). Three shapes, most specific first:
#   1. a slash command, as typed — the loop's own name and the -AliveRoles
#      vocabulary (/coordinate-adjoint, /executor); never cut;
#   2. an explicit lane token, "lane <machine>[:<workspace>]" — the identity
#      the issue asks for: the same loop wherever the prompt was typed;
#   3. otherwise the first THREE words, lowercased — one word is too coarse.
# The root is printed: shapes 2 and 3 echo at most three words of a prompt,
# never its body.
# Roots are COMPARED case-insensitively (the rollup's Group-Object is): "as
# typed" and "lower case" govern the PRINTED form only. Measured 2026-12-06
# on #1479: /Executor and /executor are one loop — a detector over-merges,
# it never misses a double on a capital letter.
function Get-PromptRoot([string]$prompt) {
    $words = @($prompt -split '\s+' | Where-Object { $_ })
    if ($words.Count -eq 0) { return '' }
    if ($words[0] -like '/*') { return $words[0] }
    if ($prompt -match '(?i)\blane\s+([a-z0-9][a-z0-9._-]*(?::[a-z0-9][a-z0-9._-]*)?)') {
        return ('lane ' + $Matches[1].ToLowerInvariant())
    }
    $n = [Math]::Min(3, $words.Count)
    return ((@($words[0..($n - 1)] | ForEach-Object { $_.ToLowerInvariant() })) -join ' ')
}

# The roster key's prompt fingerprint: SHA-256 of the WHOLE prompt. The root
# reads the first 90 characters, the key must still tell two long prompts
# that share them apart (review ai-01 on #1479). The body is hashed and
# dropped: a fingerprint is not the prompt, and nothing prints it.
function Get-PromptFp([string]$prompt) {
    $sha = [System.Security.Cryptography.SHA256]::Create()
    try {
        $h = $sha.ComputeHash([System.Text.Encoding]::UTF8.GetBytes($prompt))
    } finally { $sha.Dispose() }
    return (([System.BitConverter]::ToString($h)) -replace '-', '').ToLowerInvariant().Substring(0, 32)
}

# A FIRED one-shot is not an armed loop (#1507). A lane schedules dated
# wake-ups ("27 13 3 12 *"): each arming gets its own cron id, every one of
# them shares the lane's prompt root, so INTRA-DIR counted them as a loop
# armed twice — five ids on ai-01's seat, all already fired, and the
# coordinator's CronList could only answer "nothing armed". Such an arming
# is retired once its FIRE TIME is at or before $nowUtc. Two sources, the
# scheduler's first (review of ai-01 on #1511):
#   1. $nextFireAt — the instant the scheduler itself announced for the job
#      (nextFireAt on the CronCreate result line; measured 2026-12-06 on two
#      seats). It is passed only for an arming whose result line also says
#      "recurring":false, so the job is a one-shot by the trace's own word,
#      whatever its expression looks like, and the scheduler's instant
#      outranks any reading of that expression (it may shift a fire: the
#      #1498 note in ops-scripts.md).
#   2. the expression, when the trace carries no instant (a session_cron_carry
#      attachment, an older client): minute, hour, day-of-month and month all
#      literal name a dated one-shot, anchored on the arming itself since a
#      cron carries no year. A cron expression names minutes on the CLOCK OF
#      THE SEAT THAT ARMED IT — Claude Code reads one in local time (UTC+1
#      here in winter) — so the candidate is built on that clock from the
#      arming's own local date, then compared in UTC. The first cut built it
#      as UTC: a one-shot fired 30 minutes earlier stayed "due" for an hour
#      (the scan contradicting the roster #1507 exists to agree with), and
#      west of Greenwich the reverse retires a wake-up before it fires. The
#      SCANNING seat's clock is used: a corpus copied from a seat in another
#      zone is read on the wrong clock.
# A wildcard month/day ("7 3 * * *" = every day at 03:07) is a recurring
# loop on the expression path and is never adjudicated there. A day-of-week
# field other than "*" ("0 9 * * 1" = every Monday) is not evaluated by this
# scan at all: such an arming is never retired here and is REPORTED as NOT
# CLASSIFIED (#1518). An arming
# with no readable timestamp cannot anchor a fire time and is never retired
# here — an unknown fire time is information; a wrong one would retire a
# wake-up that has not fired. (The 48h window drops it from the census.)
function Test-FiredOneShot([string]$expr, [datetime]$armedAt, [datetime]$nowUtc, [datetime]$nextFireAt = [datetime]::MinValue, [System.TimeZoneInfo]$seatClock = [System.TimeZoneInfo]::Local) {
    $nowU = $nowUtc.ToUniversalTime()
    if ($nextFireAt.Ticks -gt [datetime]::MinValue.Ticks) { return ($nextFireAt.ToUniversalTime() -le $nowU) }
    $f = @((("" + $expr).Trim()) -split '\s+')
    if ($f.Count -ne 5) { return $false }
    $nums = @(0, 0, 0, 0)
    for ($i = 0; $i -lt 4; $i++) {
        if ($f[$i] -notmatch '^\d{1,2}$') { return $false }
        $nums[$i] = [int]$f[$i]
    }
    $mi = $nums[0]; $h = $nums[1]; $d = $nums[2]; $mo = $nums[3]
    if ($mi -gt 59 -or $h -gt 23 -or $d -lt 1 -or $d -gt 31 -or $mo -lt 1 -or $mo -gt 12) { return $false }
    # #1518 — the 5th field is NOT reasoned about here. "0 9 * * 1" fires
    # every Monday and looks like a dated one-shot to the four fields above;
    # reading it as one would retire a live weekly loop once its next Monday
    # is past. Such an expression is never adjudicated on this path: the
    # caller reports it NOT CLASSIFIED (Get-OneShotUnclassified) and it keeps
    # counting. Only the scheduler's own instant above may retire it.
    if ($f[4] -ne '*') { return $false }
    $base = $armedAt.ToUniversalTime()
    if ($base.Ticks -le [datetime]::MinValue.Ticks) { return $false }
    $armedLocal = [System.TimeZoneInfo]::ConvertTimeFromUtc($base, $seatClock)
    try { $cand = [datetime]::new($armedLocal.Year, $mo, $d, $h, $mi, 0) } catch { return $false }
    if ($cand -lt $armedLocal) {
        try { $cand = [datetime]::new(($armedLocal.Year + 1), $mo, $d, $h, $mi, 0) } catch { return $false }
    }
    try { $candUtc = [System.TimeZoneInfo]::ConvertTimeToUtc($cand, $seatClock) } catch { return $false }
    return ($candUtc -le $nowU)
}

# #1518 — WHY the expression path refuses to adjudicate an arming, or '' when
# it does. The retirement above reads four literal fields; a 5th field other
# than '*' makes the cron a day-of-week recurrence ("0 9 * * 1" = every
# Monday), which this scan does not evaluate. Such an arming is REPORTED —
# the INTRA-DIR candidate carries "NOT CLASSIFIED: day-of-week field … is not
# \"*\"" — instead of being silently read as a dated one-shot. Never a blank
# refusal: an unclassified id looks exactly like a live one in CronList, so
# the operator has to be told why the census kept it.
function Get-OneShotUnclassified([string]$expr) {
    $f = @((("" + $expr).Trim()) -split '\s+')
    if ($f.Count -ne 5) { return '' }
    if ($f[4] -ne '*') { return ('day-of-week field "' + $f[4] + '" is not "*"') }
    return ''
}

# The fire instant the scheduler announced for a ONE-SHOT, read from the
# CronCreate RESULT line at $at (the index of its "toolUseResult":{"id":
# opening — the shape the roster pattern already requires). The result object
# is flat and closed by its first "}", and the instant counts only when that
# same object says "recurring":false: a RECURRING job's nextFireAt passes
# all the time without the job being over. Absent, recurring, malformed or
# out of range: [datetime]::MinValue — which Test-FiredOneShot never takes as
# an instant, so the expression decides. nextFireAt is UTC epoch ms (a
# fractional tail is tolerated: measured on live transcripts).
function Get-OneShotFireAt([string]$line, [int]$at) {
    $end = $line.IndexOf('}', $at)
    if ($end -lt $at) { return [datetime]::MinValue }
    $frag = $line.Substring($at, $end - $at)
    if ($frag -notmatch '"recurring":false') { return [datetime]::MinValue }
    if ($frag -notmatch '"nextFireAt":(\d{12,14})(?:\.\d+)?') { return [datetime]::MinValue }
    try { return ([System.DateTimeOffset]::FromUnixTimeMilliseconds([long]$Matches[1])).UtcDateTime } catch { return [datetime]::MinValue }
}

# The capture of the LAST match of $pattern that sits BEFORE $index on $line:
# the transcript puts a block's own "id" ahead of the fields that follow it,
# and one line can carry several blocks (parallel tool calls) — the nearest
# preceding id is the one that owns the text at $index.
function Get-NearestPrecedingId([string]$line, [int]$index, [string]$pattern) {
    if (-not $line -or $index -le 0) { return $null }
    $ms = [regex]::Matches($line.Substring(0, $index), $pattern)
    if ($ms.Count -eq 0) { return $null }
    return $ms[$ms.Count - 1].Groups[1].Value
}

Write-Section "SESSION-ROSTER (cron armings traced in transcripts)"
$roster = @{}
$idArmings = @{}   # (ws|prompt-root|cron id) -> latest bound arming of that id; feeds INTRA-DIR
$deleted = @{}     # cron id -> timestamp of its latest "Cancelled job" trace
# ONE pass per file over the four compact-JSON shapes a cron leaves in a
# transcript (all measured on live transcripts, 2026-12-05, #1459):
#   ARMING   "cron":"<expr>","prompt":"<text>" — inside the CronCreate tool_use
#            block (and a second time in the line's wireToolInputs copy); the
#            line holds the tool_use id, never the cron id;
#   CARRY    {"id":"<cron id>","cron":"<expr>","prompt":"<text>"} — a
#            session_cron_carry attachment (resume reinjection), the id
#            sitting right before the pair;
#   RESULT   "toolUseResult":{"id":"<cron id>","humanSchedule":… — the
#            CronCreate result line, which also carries its "tool_use_id";
#   DELETE   "Cancelled job <cron id>" — the CronDelete result.
# The arming is bound to its cron id through its tool_use id and the result
# line of the same call — and, on that result line, to the fire instant the
# scheduler announced when the job is a one-shot (Get-OneShotFireAt above).
# An arming that binds to nothing is still rostered (DOUBLON and STALE never
# needed an id); it simply never counts for INTRA-DIR.
$rosterPattern = '"id":"([0-9a-z]{6,16})","cron":"([^"]+)","prompt":"([^"]*)"' +
    '|"cron":"([^"]+)","prompt":"([^"]*)"' +
    '|"toolUseResult":\{"id":"([0-9a-z]{6,16})","humanSchedule"' +
    '|Cancelled job ([0-9a-z]{6,16})'
# The pattern is applied to a LINE, case-insensitively, exactly as
# Select-String applied it before #1639. What changed is how a line is
# FOUND: each of the four shapes carries one literal marker, so a line with
# no marker cannot match, and an ordinal search for the three markers walks
# the bytes instead of the pattern (measured 2026-12-10 on 256 MiB of a live
# transcript, read-only: 90 MB/s on 5.1 and 495 MB/s on 7, against 37 and 16
# for the pattern itself). The markers are part of the contract: a new shape
# in the pattern needs its marker here, and the pin "every shape of the
# roster pattern is reached through its marker" refuses a miss.
$rosterRegex = New-Object System.Text.RegularExpressions.Regex($rosterPattern, ([System.Text.RegularExpressions.RegexOptions]::IgnoreCase))
$rosterMarks = @('"cron":"', '"toolUseResult":{"id":"', 'Cancelled job ')
$rosterSlice = [long]$HistorySliceBytes
if ($rosterSlice -le 0) { $rosterSlice = [long]67108864 }   # unread history is read BACKWARDS, in slices
$rosterChunk = 8388608    # ... a slice or an appended tail, in pieces of 8 MiB

# The line's own timestamp as UTC; MinValue when absent or unreadable (an
# unknown instant never displaces a known one, below).
function Get-RosterStamp([string]$s) {
    if (-not $s) { return [datetime]::MinValue }
    try { return [datetime]::Parse($s, [System.Globalization.CultureInfo]::InvariantCulture, [System.Globalization.DateTimeStyles]::RoundtripKind).ToUniversalTime() } catch { return [datetime]::MinValue }
}

# Tenths of a second in invariant digits: the scan line is read by machines.
function Get-RosterTenths([double]$seconds) { return $seconds.ToString('0.0', [System.Globalization.CultureInfo]::InvariantCulture) }

# One regex match of one transcript line, folded into the FILE's remembered
# traces ($entry: a = armings, r = CronCreate results by tool_use id,
# d = latest CronDelete trace by cron id). Same reading as before #1639; only
# the container changed, from per-file variables that died with the run to
# facts the state keeps. A result line binds every arming of its call the
# file already holds: the arming line is appended before its result line, and
# an appended tail may be read between the two.
function Add-RosterTrace($entry, [string]$line, $g, [string]$tsRaw, [datetime]$ts) {
    if ($g.Groups[6].Success) {
        $callId = Get-NearestPrecedingId $line $g.Index '"tool_use_id":"(call_[^"]+)"'
        if ($callId) {
            $prev = $entry.r[$callId]
            if ((-not $prev) -or ($ts -gt $prev.ts)) {
                $entry.r[$callId] = @{ id = $g.Groups[6].Value; nf = (Get-OneShotFireAt $line $g.Index); ts = $ts }
            }
            foreach ($x in $entry.a) {
                if ($x.c -and ($x.c -ceq $callId) -and (-not $x.i)) { $x.i = $entry.r[$callId].id; $x.n = $entry.r[$callId].nf }
            }
        }
        return
    }
    if ($g.Groups[7].Success) {
        # a session that dies takes its crons with it and leaves NOTHING:
        # only CronDelete is traced; keep the latest trace per id
        $did = $g.Groups[7].Value
        $prevDel = $entry.d[$did]
        if ((-not $prevDel) -or ($ts -gt $prevDel)) { $entry.d[$did] = $ts }
        return
    }
    $isCarry = $g.Groups[1].Success
    $pFull = $(if ($isCarry) { $g.Groups[3].Value } else { $g.Groups[5].Value })
    # cut at the JSON terminator '","' (defensive: the capture's character
    # class excludes quotes, so on well-formed input the cut never fires; it
    # exists so neither the key nor the root can grow a neighbor field even
    # if the pattern is widened). The prompt is captured WHOLE and never
    # kept: the ROOT reads its first 90 characters, the roster KEY a
    # SHA-256 fingerprint of the whole text. The prompt body itself is
    # instruction text, not schedule data: it never enters the state.
    $cutIx = $pFull.IndexOf('","')
    if ($cutIx -ge 0) { $pFull = $pFull.Substring(0, $cutIx) }
    $pCut = $pFull
    if ($pCut.Length -gt 90) { $pCut = $pCut.Substring(0, 90) }
    $pRoot = Get-PromptRoot $pCut
    if (-not $pRoot) { return }
    $cronId = ''
    $nextFire = [datetime]::MinValue
    $callId = ''
    if ($isCarry) {
        $cronId = $g.Groups[1].Value
    } else {
        $callId = Get-NearestPrecedingId $line $g.Index '"id":"(call_[^"]+)"'
        if ($callId -and $entry.r.ContainsKey($callId)) { $cronId = $entry.r[$callId].id; $nextFire = $entry.r[$callId].nf }
    }
    $entry.a.Add(@{ c = ('' + $callId); i = $cronId; n = $nextFire; x = $(if ($isCarry) { $g.Groups[2].Value } else { $g.Groups[4].Value }); f = (Get-PromptFp $pFull); r = $pRoot; t = $tsRaw })
}

# Every candidate line of a block of COMPLETE lines (each ends with a line
# feed). A line hit by two markers is read once: the line starts are
# collected first.
function Invoke-RosterBlock($entry, [string]$block) {
    if (-not $block) { return }
    $starts = @{}
    foreach ($m in $rosterMarks) {
        $at = 0
        while ($true) {
            $hit = $block.IndexOf($m, $at, [System.StringComparison]::OrdinalIgnoreCase)
            if ($hit -lt 0) { break }
            $s = 0
            if ($hit -gt 0) { $s = $block.LastIndexOf([char]10, $hit - 1) + 1 }
            $starts[$s] = $true
            $at = $hit + 1
        }
    }
    if ($starts.Count -eq 0) { return }
    foreach ($s in @($starts.Keys | Sort-Object)) {
        $end = $block.IndexOf([char]10, $s)
        $line = $block.Substring($s, $end - $s)
        $tsRaw = ''
        if ($line -match '"timestamp":"([^"]+)"') { $tsRaw = $Matches[1] }
        $ts = Get-RosterStamp $tsRaw
        foreach ($g in $rosterRegex.Matches($line)) { Add-RosterTrace $entry $line $g $tsRaw $ts }
    }
}

# The run's budget: bytes read and wall clock, either ends the reading. It
# is consulted BEFORE a reading step, never inside one: a step that started
# finishes (a history slice and its probe, one 8 MiB piece of a tail), so a
# run always moves at least one frontier of the first file it touches and
# the catch-up cannot stall on a budget smaller than a slice. The overshoot
# is bounded by one step: at most one slice (64 MiB by default) over.
function Test-RosterBudget {
    if ($script:rosterLeft -le 0) { return $true }
    if ([datetime]::UtcNow -gt $script:rosterDeadline) { return $true }
    return $false
}

function Open-RosterFile([string]$path) {
    # read while the session that owns the transcript keeps appending to it
    return [System.IO.File]::Open($path, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, ([System.IO.FileShare]::ReadWrite -bor [System.IO.FileShare]::Delete))
}

function Read-RosterBytes($fs, [byte[]]$buf, [int]$count) {
    $n = 0
    while ($n -lt $count) {
        $k = $fs.Read($buf, $n, $count - $n)
        if ($k -le 0) { break }
        $n += $k
    }
    $script:rosterRead += $n
    $script:rosterLeft -= $n
    return $n
}

# Reads complete lines in [$from, $to), $from sitting right after a line
# feed, and returns TWO things: the offset after the LAST complete line read
# (the next forward read of this file starts there) and whether the reading
# reached $to. A trailing line without its line feed is left unread on
# purpose (INCREMENTAL CRON ROSTER, above), so the offset may be below $to
# even once $to was reached: that is an OPEN line, not unread transcript.
function Invoke-RosterForward($fs, [long]$from, [long]$to, $entry) {
    $buf = New-Object byte[] $rosterChunk
    $chars = New-Object char[] ($rosterChunk + 2)
    $dec = [System.Text.Encoding]::UTF8.GetDecoder()
    $carry = ''
    $pos = $from
    $done = $from
    [void]$fs.Seek($from, [System.IO.SeekOrigin]::Begin)
    while ($pos -lt $to) {
        if (Test-RosterBudget) { break }
        $n = Read-RosterBytes $fs $buf ([int][Math]::Min([long]$rosterChunk, $to - $pos))
        if ($n -le 0) { break }
        $pos += $n
        # one decoder for the whole read: a character split between two
        # pieces is completed by the next call, never replaced
        $c = $dec.GetChars($buf, 0, $n, $chars, 0, $false)
        $lastLf = [Array]::LastIndexOf($chars, [char]10, $c - 1)
        if ($lastLf -lt 0) {
            $carry += [string]::new($chars, 0, $c)
            continue
        }
        if ($carry) { $block = $carry + [string]::new($chars, 0, $lastLf + 1) } else { $block = [string]::new($chars, 0, $lastLf + 1) }
        $carry = [string]::new($chars, $lastLf + 1, $c - $lastLf - 1)
        # the byte offset is taken from the BYTES (the same line feed, found
        # in the raw piece): a decoded length is not a byte count
        $done = $pos - ($n - 1 - [Array]::LastIndexOf($buf, [byte]10, $n - 1))
        Invoke-RosterBlock $entry $block
    }
    $reached = ($pos -ge $to)
    return $done, $reached
}

# The offset right after the first line feed in [$from, $to), or -1: there
# is none up to $to.
function Find-RosterLineStart($fs, [long]$from, [long]$to) {
    $buf = New-Object byte[] 65536
    [void]$fs.Seek($from, [System.IO.SeekOrigin]::Begin)
    $at = $from
    if (Test-RosterBudget) { return [long]-1 }
    while ($at -lt $to) {
        $n = Read-RosterBytes $fs $buf ([int][Math]::Min([long]65536, $to - $at))
        if ($n -le 0) { break }
        $k = [Array]::IndexOf($buf, [byte]10, 0, $n)
        if ($k -ge 0) { return ($at + $k + 1) }
        $at += $n
    }
    return [long]-1
}

# Reads the newest not-yet-read lines of a file, at most $slice bytes of
# them, and moves the file's history frontier ($entry.hi: everything BELOW
# it is still unread) back to where the reading started. $entry.hi always
# sits right after a line feed, so the bytes [start, hi) are whole lines.
# $start is the first line boundary AT OR AFTER $hi-$slice — and when the
# slice is swallowed by ONE line (a tool result can outrun any slice), the
# boundary BEFORE it, however far back that line begins: the probe must
# cross the whole line, or a file whose lines are longer than the slice
# would never move its frontier again (measured: the catch-up stalled on
# the roster's own 400-byte arming lines against a 300-byte slice, and
# every run re-read the same 299 probe bytes, forever).
# Returns $false when the budget ended before anything was read.
function Invoke-RosterBackward($fs, $entry, [long]$slice) {
    $hi = [long]$entry.hi
    if ($hi -le 0) { return $false }
    $target = [long]0
    if ($hi -gt $slice) { $target = $hi - $slice }
    $probe = New-Object byte[] 65536
    $start = [long]-1
    if (Test-RosterBudget) { return $false }
    # 1a. the first line boundary at/after $target: forward, in 64 KiB
    #     pieces, bounded by $hi-1 (the feed that ends the newest unread
    #     line belongs to the lines already read)
    $at = $target
    while ($at -lt ($hi - 1)) {
        $segTo = [long]$at + 65536
        if ($segTo -gt ($hi - 1)) { $segTo = ($hi - 1) }
        [void]$fs.Seek($at, [System.IO.SeekOrigin]::Begin)
        $n = Read-RosterBytes $fs $probe ([int]($segTo - $at))
        if ($n -le 0) { return $false }
        $k = [Array]::IndexOf($probe, [byte]10, 0, $n)
        if ($k -ge 0) { $start = $at + $k + 1; break }
        $at += $n
    }
    if ($start -lt 0) {
        # 1b. no boundary in [$target, $hi-1): one line holds them all.
        #     The boundary that STARTS that line: backward from $target,
        #     in 64 KiB pieces, however deep the line runs
        $end = $target
        while ($end -gt 0) {
            $from = [long]$end - 65536
            if ($from -lt 0) { $from = [long]0 }
            [void]$fs.Seek($from, [System.IO.SeekOrigin]::Begin)
            $n = Read-RosterBytes $fs $probe ([int]($end - $from))
            if ($n -le 0) { return $false }
            $k = [Array]::LastIndexOf($probe, [byte]10, $n - 1)
            if ($k -ge 0) { $start = $from + $k + 1; break }
            $end = $from
        }
        if ($start -lt 0) { $start = [long]0 }
    }
    # 2. the lines themselves
    $len = [int]($hi - $start)
    $buf = New-Object byte[] $len
    [void]$fs.Seek($start, [System.IO.SeekOrigin]::Begin)
    $n = Read-RosterBytes $fs $buf $len
    if ($n -le 0) { return $false }
    Invoke-RosterBlock $entry ([System.Text.Encoding]::UTF8.GetString($buf, 0, $n))
    $entry.hi = $start
    return $true
}

# Instants cross the state file as NUMBERS: UTC ticks, 0 = none. Never as
# ISO text: pwsh 7's ConvertFrom-Json turns an ISO 8601 string into a
# DateTime and a [string] cast drops its kind ("12/10/2026 23:31:21"),
# which reads back as LOCAL time — every remembered instant shifted by the
# seat's offset at each import (measured 2026-12-11: armings one hour back
# on a UTC+1 seat; west of UTC the recorded mtime would sit AHEAD of its
# file and every run would reset it). 5.1 keeps the string and never showed
# it — the two interpreters do not agree, so neither gets to decide.
function Get-RosterTicks([datetime]$t) {
    if ($t.Ticks -le [datetime]::MinValue.Ticks) { return [long]0 }
    return [long]($t.ToUniversalTime().Ticks)
}
function Get-RosterFromTicks($v) {
    $k = [long]$v
    if ($k -le 0) { return [datetime]::MinValue }
    return [datetime]::SpecifyKind((New-Object System.DateTime($k)), [System.DateTimeKind]::Utc)
}

# Free text read back from the state: the same conversion must not rewrite
# it in the seat's culture (the raw stamp of an arming is printed verbatim
# in the STALE line).
function Get-RosterStateText($v) {
    if ($null -eq $v) { return '' }
    if ($v -is [datetime]) { return ([datetime]$v).ToString('o') }
    return ('' + $v)
}

# The state file, as it was saved: @{ files = @{ <path> = entry } ; root } .
# A string instead ('ABSENT' when there is none yet — a first run — and
# 'UNREADABLE' when one exists but cannot be trusted) tells the caller to
# start from zero, saying so only in the second case. One entry that cannot
# be read is dropped, never guessed: its transcript is read as new.
function Import-RosterState([string]$path) {
    if (-not [System.IO.File]::Exists($path)) { return 'ABSENT' }
    try { $raw = [System.IO.File]::ReadAllText($path) } catch { return 'UNREADABLE' }
    if (-not $raw.Trim()) { return 'UNREADABLE' }
    try { $o = ConvertFrom-Json -InputObject $raw -ErrorAction Stop } catch { return 'UNREADABLE' }
    $vp = $o.PSObject.Properties['v']
    if (-not $vp -or ([int]$vp.Value -ne 1)) { return 'UNREADABLE' }
    $rootP = $o.PSObject.Properties['root']
    $files = @{}
    $fp = $o.PSObject.Properties['files']
    if ($fp -and $fp.Value) {
        foreach ($p in $fp.Value.PSObject.Properties) {
            $s = $p.Value
            try {
                $e = @{ len = [long]$s.len; mt = (Get-RosterFromTicks $s.mt); hi = [long]$s.hi; te = [long]$s.te; op = 0; path = ''; ws = ''; a = (New-Object System.Collections.Generic.List[object]); r = @{}; d = @{} }
                $opP = $s.PSObject.Properties['op']
                if ($opP) { $e.op = [int]$opP.Value }
                foreach ($x in @($s.a)) {
                    if ($null -eq $x) { continue }
                    $xa = @($x)
                    $e.a.Add(@{ c = (Get-RosterStateText $xa[0]); i = (Get-RosterStateText $xa[1]); n = (Get-RosterFromTicks $xa[2]); x = (Get-RosterStateText $xa[3]); f = (Get-RosterStateText $xa[4]); r = (Get-RosterStateText $xa[5]); t = (Get-RosterStateText $xa[6]) })
                }
                $rp = $s.PSObject.Properties['r']
                if ($rp -and $rp.Value) {
                    foreach ($k in $rp.Value.PSObject.Properties) {
                        $v = @($k.Value)
                        $e.r['' + $k.Name] = @{ id = (Get-RosterStateText $v[0]); nf = (Get-RosterFromTicks $v[1]); ts = (Get-RosterFromTicks $v[2]) }
                    }
                }
                $dp = $s.PSObject.Properties['d']
                if ($dp -and $dp.Value) {
                    foreach ($k in $dp.Value.PSObject.Properties) { $e.d['' + $k.Name] = (Get-RosterFromTicks $k.Value) }
                }
                $files['' + $p.Name] = $e
            } catch {}
        }
    }
    $rootText = ''
    if ($rootP) { $rootText = Get-RosterStateText $rootP.Value }
    return @{ files = $files; root = $rootText }
}

# The state file, replaced atomically (a reader never sees a half-written
# one; a run killed mid-save leaves the previous state, not a torn one).
function Export-RosterState([string]$path, [hashtable]$entries) {
    $o = @{ v = 1; root = ('' + $ProjectsRoot); files = @{} }
    foreach ($p in $entries.Keys) {
        $e = $entries[$p]
        $a = New-Object System.Collections.Generic.List[object]
        foreach ($x in $e.a) { $a.Add(@(('' + $x.c), ('' + $x.i), (Get-RosterTicks $x.n), ('' + $x.x), ('' + $x.f), ('' + $x.r), ('' + $x.t))) }
        $r = @{}
        foreach ($k in $e.r.Keys) { $r['' + $k] = @(('' + $e.r[$k].id), (Get-RosterTicks $e.r[$k].nf), (Get-RosterTicks $e.r[$k].ts)) }
        $d = @{}
        foreach ($k in $e.d.Keys) { $d['' + $k] = (Get-RosterTicks $e.d[$k]) }
        $o.files['' + $p] = @{ len = [long]$e.len; mt = (Get-RosterTicks $e.mt); hi = [long]$e.hi; te = [long]$e.te; op = [int]$e.op; a = $a; r = $r; d = $d }
    }
    $json = ConvertTo-Json -InputObject $o -Depth 8 -Compress
    [void][System.IO.Directory]::CreateDirectory((Split-Path -Parent $path))
    $tmp = $path + '.' + $PID + '.tmp'
    [System.IO.File]::WriteAllText($tmp, $json, (New-Object System.Text.UTF8Encoding($false)))
    if ([System.IO.File]::Exists($path)) { [System.IO.File]::Replace($tmp, $path, [System.Management.Automation.Language.NullString]::Value) }
    else { [System.IO.File]::Move($tmp, $path) }
}

# One remembered arming, rolled up into the roster: the LATEST arming wins
# per key (last= separates history from the living) and an unparseable
# timestamp (MinValue) never displaces a good one. Keyed on (dir, cron,
# prompt fingerprint) for the roster, on (dir, prompt-root, cron id) for
# INTRA-DIR, which counts DISTINCT ids: two ids, same prompt, same
# expression collapse into ONE roster row.
function Add-RosterArming([string]$ws, $x) {
    $ts = Get-RosterStamp $x.t
    $key = $ws + '|' + $x.x + '|' + $x.f
    $e = $roster[$key]
    if ($null -eq $e) {
        $roster[$key] = [pscustomobject]@{ Ws = $ws; Cron = $x.x; Root = $x.r; LastRaw = $x.t; Last = $ts }
    } elseif ($ts -ge $e.Last) {
        $e.LastRaw = $x.t
        $e.Last = $ts
    }
    if ($x.i) {
        $ik = $ws + '|' + $x.r + '|' + $x.i
        $ia = $idArmings[$ik]
        if ($null -eq $ia) {
            $idArmings[$ik] = [pscustomobject]@{ Ws = $ws; Root = $x.r; CronId = $x.i; Cron = $x.x; LastRaw = $x.t; Last = $ts; NextFire = $x.n }
        } else {
            # the fire instant is a property of the cron id, not of one line:
            # a later CARRY of the same id carries none, so a known instant is
            # never overwritten by MinValue
            if ($x.n.Ticks -gt [datetime]::MinValue.Ticks) { $ia.NextFire = $x.n }
            if ($ts -ge $ia.Last) {
                $ia.LastRaw = $x.t
                $ia.Last = $ts
            }
        }
    }
}

# Where the state lives: the default file only for the default
# ProjectsRoot. Any other root (a sandbox, a copied corpus) runs unbounded
# and stateless unless -StatePath names a file: nothing it reads is
# remembered, and nothing is written next to the real state.
$rosterStatePath = ''
if ($StatePath) {
    $rosterStatePath = $StatePath
} elseif ($ProjectsRoot.TrimEnd('\') -ieq (Join-Path $env:USERPROFILE '.claude\projects').TrimEnd('\')) {
    $rosterStatePath = Join-Path $env:USERPROFILE '.claudish\split-brain-scan.state.json'
}

$backFiles = 0
$rosterBlind = $false
if (-not (Test-Path -LiteralPath $ProjectsRoot)) {
    # Section 1 already flagged the absent root as INCOMPLETE — its blindness
    # covers this section too; do not double-count the source.
    Write-Output "  (skipped — no ProjectsRoot; already flagged INCOMPLETE above)"
} else {
    $script:rosterRead = [long]0
    $script:rosterLeft = [long]::MaxValue
    $script:rosterDeadline = [datetime]::MaxValue
    $rosterMode = 'stateless full scan'
    if ($rosterStatePath) {
        if ($FullRescan) {
            $rosterMode = 'forced full scan (state rebuilt)'
        } else {
            $rosterMode = 'incremental'
            if ($MaxBytesPerRun -gt 0) { $script:rosterLeft = [long]$MaxBytesPerRun }
            if ($MaxSecondsPerRun -gt 0) { $script:rosterDeadline = [datetime]::UtcNow.AddSeconds($MaxSecondsPerRun) }
        }
    }
    # One writer per state file. A scan that finds the lock taken reads
    # nothing and says so: two scans saving the same state would each drop
    # the other's reading.
    $rosterLock = $null
    $rosterLockHeld = $true
    $rosterNote = ''
    if ($rosterStatePath) {
        $rosterLockHeld = $false
        $sha = [System.Security.Cryptography.SHA256]::Create()
        try { $lockId = (([System.BitConverter]::ToString($sha.ComputeHash([System.Text.Encoding]::UTF8.GetBytes($rosterStatePath.ToUpperInvariant())))) -replace '-', '').Substring(0, 16) } finally { $sha.Dispose() }
        $rosterLock = New-Object System.Threading.Mutex($false, ('Local\ClaudishSplitBrainScan-' + $lockId))
        try { $rosterLockHeld = $rosterLock.WaitOne(0) }
        catch [System.Threading.AbandonedMutexException] { $rosterLockHeld = $true; $rosterNote = 'the previous scan holding the state was killed; its last save is used' }
    }
    if (-not $rosterLockHeld) {
        # the roster section below must not read as "no arming found": none
        # was looked for
        $rosterBlind = $true
        Write-Output "  (skipped — another scan holds the state file; flagged INCOMPLETE below)"
        $incomplete.Add("transcripts, cron roster (another scan holds the state file '$rosterStatePath')")
    } else {
        $rosterClock = [System.Diagnostics.Stopwatch]::StartNew()
        [long]$backBytes = 0
        $rosterUnread = New-Object System.Collections.Generic.List[string]
        $rosterSaved = ''
        $nNew = 0; $nGrown = 0; $nSame = 0; $nReset = 0; $nDropped = 0
        try {
            # 1. the transcripts on disk. Deliberately NOT bounded by the
            # mtime window of section 1: an arming months old is exactly what
            # the STALE class must see.
            $rosterFiles = @{}
            foreach ($proj in (Get-ChildItem -LiteralPath $ProjectsRoot -Directory -ErrorAction SilentlyContinue)) {
                foreach ($f in (Get-ChildItem -LiteralPath $proj.FullName -Filter '*.jsonl' -File -ErrorAction SilentlyContinue)) {
                    $rosterFiles[$f.FullName] = [pscustomobject]@{ Len = [long]$f.Length; Mt = $f.LastWriteTimeUtc; Ws = $proj.Name }
                }
            }
            # 2. what the previous runs remembered
            $rosterKept = @{}
            if ($rosterStatePath -and -not $FullRescan) {
                $saved = Import-RosterState $rosterStatePath
                if (($saved -is [string]) -and ($saved -eq 'UNREADABLE')) {
                    $rosterNote = 'state file unreadable: rebuilt from zero'
                } elseif ($saved -is [string]) {
                    # ABSENT: a first run, nothing to remember yet — not an
                    # incident, nothing to say
                } elseif ($saved.root -and ($saved.root.TrimEnd('\') -ine $ProjectsRoot.TrimEnd('\'))) {
                    $rosterNote = 'state file belongs to another ProjectsRoot: ignored and left untouched'
                    $rosterStatePath = ''
                    $rosterMode = 'stateless full scan'
                    $script:rosterLeft = [long]::MaxValue
                    $script:rosterDeadline = [datetime]::MaxValue
                } else {
                    $rosterKept = $saved.files
                }
            }
            # 3. reconcile. A file is read in full again ONLY when it is new,
            # when it SHRANK, or when an OLDER file took its place (an mtime
            # that went backwards: content was replaced, not appended). Same
            # length and a newer mtime is a file appended to in place and
            # cut back to the same length, or merely touched: unreadable
            # from the outside, and read as unchanged. A file REPLACED by
            # LONGER content under the same name is read as grown — nothing
            # in a directory entry tells a rewrite from an append — and the
            # traces of its earlier lines stay in the state, as a full scan
            # reading the new file alone would not keep them.
            $rosterEntries = @{}
            foreach ($p in $rosterFiles.Keys) {
                $fi = $rosterFiles[$p]
                $e = $rosterKept[$p]
                if ($e -and ($e.len -le $fi.Len) -and (-not ($fi.Mt -lt $e.mt)) -and ($e.te -ge 0) -and ($e.te -le $fi.Len) -and ($e.hi -le $e.te)) {
                    # "grown" = bytes this run has to read from the saved
                    # offset. A file whose last line was still OPEN (op) and
                    # whose length did not change has none: the same open
                    # bytes would be read again for nothing.
                    $e.new = (($e.te -lt $fi.Len) -and ((-not $e.op) -or ($fi.Len -ne $e.len)))
                    if ($e.new) { $nGrown++ } else { $nSame++ }
                    $e.len = $fi.Len
                    $e.mt = $fi.Mt
                    $e.ws = $fi.Ws
                } else {
                    # "reset" is a file that WAS read and cannot be read on
                    # from its saved offset (it shrank, or an older file took
                    # its place). An entry that a budget-ended run wrote
                    # without reaching its file was never read: that file is
                    # still NEW. (Measured 11/12 on a 42-file copy: the run
                    # after a first one stopped on its byte budget announced
                    # "reset 29" - 29 files nothing had replaced.)
                    if ($e -and ([long]$e.te -ge 0)) { $nReset++ } else { $nNew++ }
                    $e = @{ len = $fi.Len; mt = $fi.Mt; hi = [long]0; te = [long]-1; op = 0; path = $p; ws = $fi.Ws; a = (New-Object System.Collections.Generic.List[object]); r = @{}; d = @{}; new = $true }
                }
                $e.path = $p
                $rosterEntries[$p] = $e
            }
            foreach ($p in $rosterKept.Keys) { if (-not $rosterFiles.ContainsKey($p)) { $nDropped++ } }
            # 4. read. Newest files first. (a) every appended tail, from the
            # saved offset; a file read for the first time starts at the
            # line nearest to its end that keeps the last 64 MiB whole, so
            # the newest history of a large transcript is read first.
            $rosterOrder = @($rosterEntries.Keys | Sort-Object { $rosterEntries[$_].mt } -Descending)
            foreach ($p in $rosterOrder) {
                $e = $rosterEntries[$p]
                if (-not $e.new) { continue }
                if (Test-RosterBudget) { break }
                $fs = $null
                try {
                    $fs = Open-RosterFile $p
                    if ($e.te -lt 0) {
                        $from = [long]0
                        if ($e.len -gt $rosterSlice) {
                            $from = Find-RosterLineStart $fs ($e.len - $rosterSlice) $e.len
                            if ($from -lt 0) { $from = [long]0 }
                        }
                        $e.hi = $from
                        $e.te = $from
                    }
                    $fwd = @(Invoke-RosterForward $fs $e.te $e.len $e)
                    $e.te = [long]$fwd[0]
                    $e.op = 0
                    if ($fwd.Count -gt 1 -and $fwd[1]) { $e.op = 1 }
                } catch {
                    if (-not $rosterUnread.Contains($p)) { $rosterUnread.Add($p) }
                } finally {
                    if ($fs) { $fs.Dispose() }
                }
            }
            # (b) the history not read yet, backwards, a slice per file per
            # round, until the budget ends
            $rosterHist = New-Object System.Collections.Generic.List[object]
            foreach ($p in $rosterOrder) { if ($rosterEntries[$p].hi -gt 0) { $rosterHist.Add($rosterEntries[$p]) } }
            while ($rosterHist.Count -gt 0) {
                $moved = $false
                $i = 0
                while ($i -lt $rosterHist.Count) {
                    if (Test-RosterBudget) { break }
                    $e = $rosterHist[$i]
                    $fs = $null
                    $ok = $false
                    try {
                        $fs = Open-RosterFile $e.path
                        $ok = Invoke-RosterBackward $fs $e $rosterSlice
                    } catch {
                        if (-not $rosterUnread.Contains($e.path)) { $rosterUnread.Add($e.path) }
                    } finally {
                        if ($fs) { $fs.Dispose() }
                    }
                    if ($ok) { $moved = $true }
                    if ($e.hi -le 0) { $rosterHist.RemoveAt($i) } else { $i++ }
                }
                if (-not $moved) { break }
            }
            # 5. the state, before anything is judged: a run that is killed
            # from here on loses nothing of what it read
            if ($rosterStatePath) {
                try { Export-RosterState $rosterStatePath $rosterEntries; $rosterSaved = 'saved' }
                catch { $rosterSaved = 'NOT SAVED (' + $_.Exception.Message + ')' }
            }
            # 6. what is left, and what the corpus holds
            foreach ($e in $rosterEntries.Values) {
                # backlog = transcript that IS on disk and was NOT read. The
                # open last line of a file (no line feed yet) is not one:
                # nothing complete is waiting there.
                $left = [long]$e.hi
                if ($e.te -lt 0) { $left = [long]$e.len }
                elseif (-not $e.op) { $left = ($e.len - $e.te) + $e.hi }
                if ($left -gt 0) { $backFiles++; $backBytes += $left }
                foreach ($x in $e.a) { Add-RosterArming $e.ws $x }
                foreach ($k in $e.d.Keys) {
                    if ((-not $deleted.ContainsKey($k)) -or ($e.d[$k] -gt $deleted[$k])) { $deleted[$k] = $e.d[$k] }
                }
            }
        } finally {
            if ($rosterLock) { try { $rosterLock.ReleaseMutex() } catch {} }
        }
        $rosterClock.Stop()
        $stateText = 'none'
        if ($rosterStatePath) { $stateText = $rosterStatePath + ' (' + $rosterSaved + ')' }
        Write-Output ('  roster scan: {0} | files {1} (new {2}, grown {3}, unchanged {4}, reset {5}, gone {6}) | read {7} bytes in {8} s | backlog {9} file(s), {10} bytes | state {11}' -f $rosterMode, $rosterEntries.Count, $nNew, $nGrown, $nSame, $nReset, $nDropped, $script:rosterRead, (Get-RosterTenths $rosterClock.Elapsed.TotalSeconds), $backFiles, $backBytes, $stateText)
        if ($rosterNote) { Write-Output ('  roster state: ' + $rosterNote) }
        if ($rosterUnread.Count -gt 0) {
            Write-Output ('  roster: {0} transcript(s) could not be read (first: {1})' -f $rosterUnread.Count, $rosterUnread[0])
            $incomplete.Add(('transcripts, cron roster: {0} file(s) could not be read (first: {1})' -f $rosterUnread.Count, $rosterUnread[0]))
        }
        if ($backFiles -gt 0) {
            # digits in the invariant form: session-watch.ps1 and the relays
            # read these lines under the seat's culture
            $backMiB = ($backBytes / 1MB).ToString('0.0', [System.Globalization.CultureInfo]::InvariantCulture)
            Write-Output ('  roster: CATCHING UP - {0} file(s) not fully scanned yet, {1} MiB of transcript left to read; the next run continues from the state' -f $backFiles, $backMiB)
            $incomplete.Add(('transcripts, cron roster (catching up: {0} file(s) not fully scanned, {1} MiB left)' -f $backFiles, $backMiB))
        }
        if ($rosterSaved -like 'NOT SAVED*') { $incomplete.Add('transcripts, cron roster (state file not written: ' + $rosterSaved + ')') }
    }
}

# The roster's clock. -AsOf fixes it (ISO 8601 instant): the one-shot
# retirement and every 48h window below are judged against it, so a pin can
# freeze them (the sibling roster's --as-of) — without it a pin's verdict
# rides on the hour the suite runs. Empty = now. An unreadable value is an
# input error, never a silent "now": the roster answers on the real clock and
# the scan says so (exit 2, the non-verdict code). The value is not echoed.
$scanNow = [datetime]::UtcNow
$scanClock = 'now'
if ($AsOf) {
    $asOfUtc = [datetime]::MinValue
    try { $asOfUtc = [datetime]::Parse('' + $AsOf, [System.Globalization.CultureInfo]::InvariantCulture, [System.Globalization.DateTimeStyles]::RoundtripKind).ToUniversalTime() } catch { $asOfUtc = [datetime]::MinValue }
    if ($asOfUtc.Ticks -le [datetime]::MinValue.Ticks) {
        $incomplete.Add('-AsOf unreadable (the session roster answered on the real clock)')
    } else {
        $scanNow = $asOfUtc
        $scanClock = '-AsOf'
    }
}

# Per-root rollup: Dirs = distinct workspace dirs that ever armed the root,
# NewestLast = latest arming anywhere (the roster's "is this loop living?").
$rootRows = @()
$rootDirs = @{}
foreach ($g in ($roster.Values | Group-Object Root)) {
    $dirs = @{}
    foreach ($e in $g.Group) {
        if (-not $dirs.ContainsKey($e.Ws) -or $e.Last -gt $dirs[$e.Ws]) { $dirs[$e.Ws] = $e.Last }
    }
    $newest = [datetime]::MinValue
    foreach ($v in $dirs.Values) { if ($v -gt $newest) { $newest = $v } }
    $rootDirs[$g.Name] = $dirs
    # Cadences capped at 4 + counter: an auto-sized free-text column swallows
    # the whole table width and PowerShell DROPS the columns beyond it (measured
    # 2026-10-06 on the real projects dir: NewestLast — the one column the
    # operator needs — vanished behind /coordinate-adjoint's 15 cadences).
    $cads = @($g.Group | Select-Object -ExpandProperty Cron -Unique | Sort-Object)
    $cadTxt = if ($cads.Count -gt 4) { (($cads[0..3] -join ', ') + ('  +{0} more' -f ($cads.Count - 4))) } else { ($cads -join ', ') }
    $rootRows += [pscustomobject]@{
        Root       = $g.Name
        Dirs       = $dirs.Count
        Armings    = $g.Count
        NewestLast = $newest
        Cadences   = $cadTxt
    }
}
if ($rosterBlind) {
    Write-Output "  (roster not read this run: another scan holds the state file - the roster section says nothing about this host's armings)"
} elseif ($rootRows.Count -eq 0) {
    if ($backFiles -gt 0) {
        Write-Output ('  (no cron armings found in the transcripts read so far - the roster is catching up: {0} file(s) not fully scanned)' -f $backFiles)
    } else {
        Write-Output "  (no cron armings found in any transcript)"
    }
} else {
    $rootRows | Sort-Object NewestLast -Descending |
        Format-Table Root, Dirs, Armings, @{L = 'NewestLast(UTC)'; E = { $_.NewestLast.ToString('yyyy-MM-ddTHH:mm') }}, Cadences -AutoSize |
        Out-String -Width 220 | Write-Output
}

# DOUBLON — same prompt-root armed from >1 workspace dir, the dirs' LATEST
# armings within 48h of the root's newest: two loops armed in the same window,
# the double-adjoint burn shape. A sibling dir whose last arming slid out of
# that 48h window is HISTORY, not a live double — that is what last= is for.
# Re-arming inside ONE dir (session restarts) is never a DOUBLON: the same-dir
# double is INTRA-DIR's, right below.
foreach ($row in $rootRows) {
    $dirs = $rootDirs[$row.Root]
    if ($dirs.Count -lt 2) { continue }
    $live = @($dirs.GetEnumerator() | Where-Object { ($row.NewestLast - $_.Value).TotalHours -le 48 } | Sort-Object Value -Descending)
    if ($live.Count -lt 2) { continue }
    $names = ($live | ForEach-Object { '{0} (last {1})' -f $_.Key, $_.Value.ToString('o') }) -join '; '
    # The 48h window above is relative to the root's NEWEST arming; a group
    # whose newest arming is itself months old is history, not a live double.
    # Without this bound the pair fires WARN + FLAG on every run, forever —
    # the permanent-false-positive shape this PR removes elsewhere (review
    # 6205333469 point 2; measured: /coordinate-adjoint 06/10, /continue 22/08).
    $ageHours = ($scanNow - $row.NewestLast).TotalHours
    if ($ageHours -gt 48) {
        Write-Output ('  INFO SESSION-ROSTER DOUBLON (history): prompt-root {0} armed from {1} workspace dirs, newest arming {2:N0}h ago (threshold 48h): {3}' -f $row.Root, $live.Count, $ageHours, $names)
        continue
    }
    $msg = 'SESSION-ROSTER DOUBLON: prompt-root {0} armed from {1} workspace dirs within 48h: {2}' -f $row.Root, $live.Count, $names
    Write-Output ('  WARN ' + $msg)
    $flags.Add($msg)
}

# INTRA-DIR (#1459) — ONE workspace dir, ONE prompt-root, MORE THAN ONE
# distinct cron id whose latest armings sit within 48h of the newest: two
# sessions of the same dir each armed the loop. Measured 2026-12-05 on
# po-2025 (CoursIA): 6238a311 armed 04:04:18Z and d2dc094e armed 04:17:10Z,
# same prompt, same expression — the lane fired twice per period for 3h56,
# and DOUBLON never said a word, because it counts DIRS.
# Keyed on (dir, prompt-root), never the dir alone: one dir legitimately
# holds several DIFFERENT loops. An id whose latest "Cancelled job" trace is
# LATER than its last arming is retired — delete, then re-arm is the everyday
# "re-arm my cron" gesture, not a split brain. A FIRED dated one-shot is
# retired too (#1507): a lane scheduling wake-ups ("27 13 3 12 *") arms a new
# cron id each time, all on one prompt root, and counting them as a double
# armed loop costs the coordinator a CronList that can only answer "nothing
# armed" (five such ids on ai-01's seat, all fired). Test-FiredOneShot above
# decides it — from the scheduler's own fire instant when the result line
# carries one, else from the expression read on the seat's clock; a one-shot
# still DUE (fire time after the scan) keeps counting, a recurring job is
# never retired, and any wildcard month/day stays
# a recurring loop on the expression path; a day-of-week field other than
# "*" is not evaluated — the candidate carries "NOT CLASSIFIED" and keeps
# counting (#1518). The roster says ARMED, never
# ALIVE: a session that dies takes its crons with it and leaves no trace, so
# the ids printed here are CANDIDATES and the nominative decision (CronList,
# CronDelete) stays with the session that carries them. An arming whose cron
# id could not be bound is not counted.
$intraGroups = @{}
$nowUtc = $scanNow
foreach ($ia in $idArmings.Values) {
    if ($deleted.ContainsKey($ia.CronId) -and ($deleted[$ia.CronId] -ge $ia.Last)) { continue }
    if (Test-FiredOneShot $ia.Cron $ia.Last $nowUtc $ia.NextFire) { continue }
    $ig = $ia.Ws + '|' + $ia.Root
    if (-not $intraGroups.ContainsKey($ig)) { $intraGroups[$ig] = @() }
    $intraGroups[$ig] += $ia
}
foreach ($ig in $intraGroups.Keys) {
    $cands = @($intraGroups[$ig])
    if ($cands.Count -lt 2) { continue }
    $newest = [datetime]::MinValue
    foreach ($c in $cands) { if ($c.Last -gt $newest) { $newest = $c.Last } }
    $live = @($cands | Where-Object { ($newest - $_.Last).TotalHours -le 48 } | Sort-Object Last -Descending)
    if ($live.Count -lt 2) { continue }
    $names = ($live | ForEach-Object {
        # #1518 — the marker is about the EXPRESSION path only: an arming the
        # scheduler's own instant classified carries no "not classified" tag.
        $why = ''
        if ($_.NextFire.Ticks -le [datetime]::MinValue.Ticks) { $why = Get-OneShotUnclassified $_.Cron }
        if ($why) { '{0} ({1}, last {2}, NOT CLASSIFIED: {3})' -f $_.CronId, $_.Cron, $_.Last.ToString('o'), $why }
        else { '{0} ({1}, last {2})' -f $_.CronId, $_.Cron, $_.Last.ToString('o') }
    }) -join '; '
    # Same now-bound as DOUBLON: the 48h above is relative to the group's
    # newest arming, so a pair armed months ago (intra-48h of EACH OTHER)
    # would otherwise WARN + FLAG on every run forever. History stays INFO.
    $ageHours = ($scanNow - $newest).TotalHours
    if ($ageHours -gt 48) {
        Write-Output ('  INFO SESSION-ROSTER INTRA-DIR (history): prompt-root {0} armed as {1} distinct cron ids in ONE workspace dir, newest arming {2:N0}h ago (threshold 48h): {3}: {4}' -f $live[0].Root, $live.Count, $ageHours, $live[0].Ws, $names)
        continue
    }
    $msg = 'SESSION-ROSTER INTRA-DIR: prompt-root {0} armed as {1} distinct cron ids in ONE workspace dir within 48h: {2}: {3}' -f $live[0].Root, $live.Count, $live[0].Ws, $names
    Write-Output ('  WARN ' + $msg)
    $flags.Add($msg)
}

# STALE — a prompt-root the CALLER declares alive (-AliveRoles) whose last
# arming exceeds -StaleDays. Opt-in by design: "reputed alive" is carried by
# the operator's roster, never discovered here, and an empty list means the
# class never fires. INFO severity — printed, never added to $flags: the
# discrepancy is real, but liveness was asserted, not measured. Not judged
# at all in a run that could not read the transcripts (rosterBlind): "no
# arming found" would then be a statement about a reading that did not
# happen.
if (-not $rosterBlind) {
foreach ($role in @($AliveRoles)) {
    $r = ('' + $role).Trim()
    if (-not $r) { continue }
    $entries = @($roster.Values | Where-Object { $_.Root -ieq $r })
    if ($entries.Count -eq 0) {
        if ($backFiles -gt 0) {
            # not conclusive while the roster catches up: the arming may sit
            # in transcript bytes no run has read yet
            Write-Output ('  INFO SESSION-ROSTER STALE: prompt-root {0} declared alive (-AliveRoles): no CronCreate arming found in the transcripts read so far - NOT CONCLUSIVE, the roster is catching up ({1} file(s) not fully scanned)' -f $r, $backFiles)
            continue
        }
        Write-Output ('  INFO SESSION-ROSTER STALE: prompt-root {0} declared alive (-AliveRoles) but no CronCreate arming found in any transcript' -f $r)
        continue
    }
    $newest = ($entries | Sort-Object Last -Descending | Select-Object -First 1)
    $ageDays = ($scanNow - $newest.Last).TotalDays
    if ($ageDays -gt $StaleDays) {
        Write-Output ('  INFO SESSION-ROSTER STALE: prompt-root {0} declared alive (-AliveRoles) but last arming {1} ({2:N0} days ago, threshold {3} days)' -f $r, $newest.LastRaw, $ageDays, $StaleDays)
    }
}
}
if ($rosterBlind) {
    Write-Output ('  roster: NOT READ this run (another scan holds the state file) | roster clock {0}' -f ($scanNow.ToString('yyyy-MM-ddTHH:mm:ssZ') + ' (' + $scanClock + ')'))
} else {
    Write-Output ('  roster: {0} distinct armings | {1} workspace dirs | {2} prompt roots (stale threshold {3} days, alive roles declared: {4}) | roster clock {5}' -f $roster.Count, @($roster.Values | Select-Object -ExpandProperty Ws -Unique).Count, $rootRows.Count, $StaleDays, @($AliveRoles).Count, ($scanNow.ToString('yyyy-MM-ddTHH:mm:ssZ') + ' (' + $scanClock + ')'))
}

# ----------------------------------------------------------------- 5. verdict
Write-Section "VERDICT"
if ($flags.Count -gt 0) {
    foreach ($f in $flags) { Write-Output ("  FLAG  " + $f) }
}
if ($incomplete.Count -gt 0) {
    foreach ($s in $incomplete) { Write-Output ("  INCOMPLETE SOURCE  " + $s) }
    Write-Output "  A blind source makes its section's 'no flag' a non-verdict — rerun with the source available (elevated for SYSTEM tasks)."
    exit 2
}
if ($flags.Count -eq 0) {
    # Scoped claim: this scan checks defined signatures; absence of a flag is
    # absence OF THOSE SIGNATURES, never proof that no split-brain exists.
    Write-Output "  OK - none of the checked signatures found (duplicate session, double-fired command, duplicate/direct launcher, failing task result, duplicate cron arming across dirs or inside one)."
}
Write-Output ""
Write-Output "  Sources: transcripts (live sessions), Win32_Process (bursts), Get-ScheduledTask (launchers), transcripts again (cron roster, #362)."
Write-Output "  Hub-side complement (which session burned which lane/model) lives in the #41 consumption organs, not here."
exit $(if ($flags.Count -gt 0) { 1 } else { 0 })
