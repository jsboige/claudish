# Claudish failover-events collector — writes the proxy's [Failover] lines to
# a file, because a recreate destroys both the docker log and process memory.
#
# WHY (jsboige/claudish#347, from #331 Q2). The hub's failover markers (ARMED /
# DISARMED / walled / failed / DWELL / CLOSED / RECOVERED) live only in
# `docker logs` and in the failover state's process memory. A recreate
# destroys both, walls and all: the 04/10 window that produced the "408 walls
# on haiku[1]" was lost at the 05/10 07:58:44Z recreate, so the breakdown
# #331 asks for can no longer be rebuilt — and failed cascade attempts leave
# no resp-* capture either (0 *kimi* files on 04/10 and 05/10 although the
# Kimi step walled on both days). Any past-window question about walls dies at
# the next recreate. This file is where they survive.
#
# IT WRITES `[Failover]` LINES ONLY, AND THAT IS A SECURITY PROPERTY (the
# #192 lesson, applied from the start rather than after an incident): a
# `docker logs` window contains request lines, body previews with user text,
# and Authorization-looking strings. The allowlist is the exact token
# `[Failover]` — enforced at the SINK (Select-FailoverLines), testable with no
# docker at all, so a line without the marker never reaches the file whatever
# the daemon hands back. Widening the capture to other markers is deliberately
# out of scope: each marker needs its own allowlist review.
#
# THE WINDOW IS ONE SLICE, NOT THE WHOLE BACKLOG (#1446). Each read is closed
# with `--until` at min(window start, since + -SliceMinutes), so a tick killed
# at its docker bound costs ONE slice on the next tick, and a backlog catches
# up one slice per tick instead of in a single unbounded catch-up that outran
# the tick's own budget (04/12: 46 of 96 ticks not measured, four bursts).
# The slice is TWICE the schedule (30 min for /mo 15): each tick then reads
# two cadences while one passes, and a backlog shrinks by one cadence per
# tick. A slice equal to the cadence would re-read the backlog one slice per
# tick, forever (review of #1446, #1454).
#
# THE SLICE ADAPTS TO THE READ RATE (#1605). #1446 assumed one slice is always
# readable inside a tick. Measured on the hub, 09/12 03:44Z: it is not. 31
# consecutive ticks stayed on the SAME 30-minute slice, each killed at its
# 60 s bound after delivering 895 to 11 102 of the slice's 13 608 lines (15 to
# 185 lines/s); a killed read holds the watermark (rightly, #1247), so the
# window was re-read forever for 7.5 h and the durable [Failover] record fell
# ~19 h behind. The slice now lives in the state: a kill at the bound halves
# it (floor -MinSliceMinutes), a clean saturated tick doubles it back toward
# -SliceMinutes ONLY when its own read finished in at most half its bound, and
# a clean tick that read its own window resets it. The other not-measured
# verdicts (refused docker, stale segment, untested probe) do NOT shrink it -
# see Get-FailoverNextSlice for why, for why doubling needs room (half a slice
# fitting while the whole one does not must not become a ping-pong), and for
# why the floor is not a place to live.
#
# AN EMPTY SLICE IS ADJUDICATED, NOT ASSUMED (#1454). Closed at `until`, an
# empty window is THE slice, re-read for as long as its verdict says stale —
# so "quiet slice" and "stale segment" are told apart through the tail path
# (see the coherence block below), never conflated.
#
# THE COLLECTOR RAISES ITS OWN I/O PRIORITY (#1619 a). The task runs at
# priority 7, which starts its process with LOW I/O priority, and every
# `docker.exe` it spawns inherits that. Measured on the hub, 09/12: the same
# 3 509-line read took 0.6 s interactively, 10.4 s at low I/O priority, and
# 56 to 62 s - killed at its bound - under the task. I/O priority belongs to
# the PROCESS, so it is raised here, at start, before the first docker call:
# Normal (2), and no privilege is needed. The step line carries the value
# read BACK from the kernel, never the one asked for. A refusal is a WARN on
# that line and the tick runs on unchanged. -IoPriority -1 leaves the
# inherited priority alone.
#
# A QUIET SLICE OLDER THAN THE LOG JUMPS TO THE LOG (#1619 b). A recreate
# starts the container log over. A watermark older than the new log's first
# line asks for slices in which nothing can exist; a tick moves it 30
# minutes while 15 minutes of new log arrive, so on the hub it would have
# taken ~100 ticks (25 h) at that net rate to reach the live log. The whole-log
# probe already proves when that is so (depth 0: the retained log starts
# after the close). The watermark then moves to the log's start less
# -RetainedStartMarginSec, under its own reason ('retained-log-start'), and
# the record names the range that was never readable. Never on a killed,
# stale or untested read - see Get-FailoverRetainedLogJump.
#
# THERE IS NO ACTUATOR HERE, deliberately. Collecting is not acting (#173).
# A static test in scripts/tests/claudish-failover-events.Tests.ps1 walks
# this file's AST and refuses any Restart-*/Stop-*/docker stop|restart|kill|
# rm|compose/-Verb RunAs.
#
# RECREATE-SAFE BY NAME + ID: the container is addressed by NAME (the recreate
# keeps the name), and each tick probes /health for the per-process
# `instanceId` (#156) — a change is recorded in the state file's tick record,
# so a window that spans a recreate is visible from the file.
#
# DRY RUN before installing (Register-ScheduledTask has no -WhatIf):
#   powershell -ExecutionPolicy Bypass -File <this file> -ClaudishHome $env:TEMP\fe-dry
# then inspect %TEMP%\fe-dry\failover-events.log + -state.json — the values
# are the ones the task will write, from the same code path. Only then, as the
# logged-on operator, no elevation (docker answers that account):
#   schtasks /create /tn "ClaudishFailoverEvents" /tr "powershell.exe -NoProfile -ExecutionPolicy Bypass -File D:\Dev\claudish\scripts\failover-events-collect.ps1" /sc minute /mo 15 /rl LIMITED /f
#   powershell.exe -NoProfile -ExecutionPolicy Bypass -File D:\Dev\claudish\scripts\Set-HiddenTaskLauncher.ps1 -TaskName ClaudishFailoverEvents -LauncherDir C:\Users\<op>\.claudish -DryRun
# (then the second line again without -DryRun, which hides the console window),
# and verify by RE-READING the registered task (not by trusting the create):
#   schtasks /query /tn "ClaudishFailoverEvents" /v /fo list
# An existing SYSTEM registration is removed first, from an elevated shell:
#   schtasks /delete /tn "ClaudishFailoverEvents" /f
# On a machine whose operator is not `jsboi`, append
#   -ClaudishHome C:\Users\<op>\.claudish  (and -HealthUrl when not :3000)
#
# Outputs, both under <ClaudishHome>:
#   failover-events.log         append-only NDJSON, one kept line per record:
#                               {ts, line, container, instanceId, instanceIdSource}
#                               (instanceIdSource #782: 'started-at' = attributed
#                               via the container's StartedAt across a restart,
#                               'collect-instant' = instance stable for the whole
#                               window, 'unattributed' = change tick whose
#                               StartedAt could not be read — id '' rather than a
#                               guess)
#   failover-events-state.json  last tick + bounded history + dedup ring
#
# The state file is what makes a DEAD collector distinguishable from a QUIET
# proxy: an empty log means nothing on its own (the grep -L-over-zero-bytes
# trap). One tick record per run, bounded — that history answers "was the
# collector even running at 03:49Z?" from a file.
#
# Targets PowerShell 5.1 (the scheduled task runs powershell, not pwsh).

param(
    # See the install block above for why this cannot be derived at runtime.
    [string]$ClaudishHome = "C:\Users\jsboi\.claudish",

    # Addressed by NAME: a recreate keeps the name, so the tick after a
    # recreate simply reads the new container (its log starts over — the file
    # and the dedup ring are what carry the history across).
    [string]$Container = "claudish-proxy",

    # Where /health is probed for the per-process instanceId. '' disables the
    # probe (instanceId recorded as '').
    [string]$HealthUrl = "http://127.0.0.1:3000/health",

    # First-run lookback and fallback on an unreadable watermark. Unlike
    # `docker events` there is no ~35 min ring: --since over a log that holds
    # more simply returns more. 30 min bounds the FIRST window only.
    [int]$LookbackMinutes = 30,

    # docker logs self-terminates; this bound only guards a wedged CLI. It is a
    # CAP per call: each call actually gets min(this, what is left of
    # -BudgetSec), see Get-CollectorCallBound (#1247).
    [int]$DockerTimeoutSec = 60,

    # Total wall-clock budget of ONE tick, all bounded calls together (#1247).
    # The drain's pre-gesture tick kills the collector at 120 s
    # (claudish-drain.ps1, -FailoverTickTimeoutSec), while the calls alone
    # could take 5 (health) + 3 x 60 (docker) = 185 s: a wedged docker CLI was
    # enough to get the collector killed with nothing written (28/11, drain
    # log "FAILOVER-TICK killed after 120s bound", both output files 0 bytes).
    # 100 s leaves the process start, the module import and the state write
    # inside the drain's bound; a call that no longer fits is SKIPPED (step
    # line "skipped: budget exhausted"), the tick ends NOT MEASURED with its
    # watermark held, and it ends on its own instead of being killed.
    # The tail-depth ladder below adds up to seven docker calls to that
    # worst case (three rungs of two, then the whole-log probe): each takes
    # its bound from what is left of the SAME budget, so the sum cannot.
    [int]$BudgetSec = 100,

    # The window is closed at `since + slice` (#1446). This is the DEFAULT and
    # the CEILING: the slice actually used is carried in the state and can be
    # smaller after a read killed at its bound (#1605, Get-FailoverNextSlice).
    # As a default it stays STRICTLY above the task's schedule (15 min): an
    # up-to-date collector reads exactly its own window (`until` = the
    # pre-invocation instant), and a backlog tick reads one slice while one
    # schedule period passes. 30 = twice the cadence, so a backlog shrinks by
    # one cadence per tick. Equal to the cadence, a backlog would be re-read
    # one slice per tick and never caught up (measured on the review of #1446:
    # 15 min of watermark for 15 min of clock). Same default in the module's
    # Get-FailoverWindowUntil; a pin holds the two together.
    [int]$SliceMinutes = 30,

    # #1807 - the RIGHT EDGE of an up-to-date window settles for this many
    # seconds before it is read: until = min(window start - SettleSeconds,
    # since + slice). An up-to-date tick used to close its window AT its own
    # start and read that instant. Read from the hub's History by the
    # coordinator (issue #1807, 18/12 15:46-20:01Z - reported, not measured
    # on this seat): eight up-to-date ticks of twenty ended `doors-disagree`
    # - door 2, read seconds later, held 1 to 20 lines of the window that
    # door 1 lacked - and wrote nothing; the tick 15 minutes later re-read
    # the same window and closed it. Every window bounded in the past closed.
    # The watermark rule does not move: a tick certifies only up to its
    # `until` and the next one starts there, so the settle delays a
    # certification and never skips a line. Its cost is `settle` of watermark
    # on an up-to-date seat - far below the drain's lag guard (120 min) and
    # than its own catch-up stop (one slice).
    # The default is the order of magnitude the issue names, taken with room
    # for a seat more loaded than any it was read on: on po-2024 (18/12
    # 21:18-21:22Z, a quiet relay seat, tail path) the read bounded at the
    # tick's instant and taken 0.5 s later already held every line a
    # reference read held 12 s later, over 8 ticks. The hub's own figure is
    # read in `History` after the deploy (#1807 AC3). The value is carried in
    # each tick's record, so a seat reads the one it runs by VALUE.
    # 0 (or less) = the pre-#1807 shape. Same knob in the module's
    # Get-FailoverWindowUntil and Test-FailoverSliceSaturated; a pin holds
    # the three together.
    [int]$SettleSeconds = 60,

    # Floor of the adaptive slice (#1605). A read killed at its bound halves
    # the slice down to here and no further: below a few minutes one tick
    # buys less backlog than the schedule adds, so the ladder must stop.
    [int]$MinSliceMinutes = 5,

    # Tail depths of the empty-slice ladder (#1454), shallowest first. Each
    # rung is one slice read and one depth probe through the tail path. The
    # last is larger than any retained log (1e8 lines is 2 GB at the
    # smallest line docker writes): the whole retained log, read the way
    # --since cannot lie. Shallower rungs exist only to spare the daemon a
    # full backward scan on the common cases.
    #
    # NOT EVERY DAEMON HONOURS A DEPTH THAT LARGE (#1641, measured on ai-01,
    # 10/12, Docker 29.10.1, driver `local`): `logs --tail 500000` answers 0
    # lines with exit 0 and empty stderr, where `--tail 200000` answers
    # 191 711 lines. On such a seat the last rung is a SILENT NO-OP, and what
    # keeps the ladder alive is the rung guard below (a probe that EXITED with
    # nothing asks for the whole-log probe). The ceiling is a property of the
    # daemon, not of the corpus: it cannot be derived from the log's size, so
    # a seat that hits it must be recognised from the probe's shape.
    [int[]]$TailDepths = @(100, 10000, 100000000),

    # #1701: extra depths, probed ONLY when no rung of -TailDepths covered the
    # window, to name how far back the tail path reaches (door 2's reach start
    # T2). The first silent rung ends the walk: beyond it nothing was read.
    [int[]]$ReachDepths = @(100000, 1000000, 10000000),

    # #1763: how many depths the band search may probe when a ladder rung
    # answers WITHOUT reaching the window and a deeper one is SILENT (docker
    # exited 0 without a line). Each probe is one slice read and one depth
    # probe, each bounded from the tick's budget like every other call. 14
    # bisects the default ladder's gap (100 .. 10000) down to one depth; 0
    # leaves the search off.
    [int]$TailFitMaxProbes = 14,

    # #1701 (review 16/12, blocking B1): the reach-fit search. When rule 7 is
    # about to close a window on the word of the deepest rung, a shallower
    # answering rung that answered a NEWER line is proof the nesting holds
    # at the sampled rungs only; a depth in between that answers an OLDER
    # line proves the reach rung answered from a SMALLER set (ai-01: the
    # live file only above K about 370000) and the reach is re-measured (see
    # Test-DockerReachFitWanted). MaxProbes bounds the search; 0 = off (no
    # search: rule 7 closes on the reach's word alone, the pre-B1
    # behaviour). Confirm = first confirm step above the converged boundary,
    # halved down to 1.
    # A search that ends WITHOUT a verdict is NOT MEASURED, watermark held:
    # the cap, the tick budget, a probe that answers nothing or is killed at
    # its bound. Only `no-island` lets rule 7 close. The band
    # 10000..100000000 costs 31 probes to say no-island (26 bisections and
    # 5 confirms, measured on the suite's shim), so a lower MaxProbes holds
    # every window the search is asked on - a deliberate kill, not a saving.
    [int]$ReachFitMaxProbes = 40,
    [int]$ReachFitConfirm = 16,

    [long]$MaxLogBytes = 5242880,
    [int]$KeepRotated = 5,

    # Bounded tick history (96 ticks = 24 h at 15 min) and dedup ring size.
    [int]$HistoryCap = 96,
    [int]$SeenCap = 200,

    # #1617: a state file above this many bytes is not parsed. The watermark
    # is salvaged from the head of the file, the ring and the history are
    # dropped. A healthy state is tens of KB; the runaway measured on po-2028,
    # 13/12 was 1 306 140 861 bytes and every read of it cost the tick.
    [int]$StateMaxBytes = 4194304,

    # The I/O priority the collector raises ITS OWN process to at start,
    # #1619 a: 0 VeryLow, 1 Low, 2 Normal (the default), 3 High (refused for
    # a process without the privilege: a WARN, and the tick runs on). -1
    # leaves the inherited priority alone - the kill switch. The task keeps
    # its own settings; nothing here needs a schtasks gesture. Deliberately
    # NOT a [ValidateRange]: a binding error here would land before the START
    # line and cost the tick, and a value out of range is a WARN like any
    # other refusal. (A comment line in a param block must not BEGIN with a
    # parenthesis after a trailing comma: the parser reads it as the next
    # element - measured 09/12, three parse errors, zero ticks.)
    [int]$IoPriority = 2,

    # #1619 b: how many seconds BEFORE the retained log's first line the
    # watermark lands after a jump, so the next window opens a little ahead
    # of that first line rather than exactly on it.
    [int]$RetainedStartMarginSec = 60
)

$ErrorActionPreference = "Stop"
$Invariant = [System.Globalization.CultureInfo]::InvariantCulture

# ---- step trace (#1247) -----------------------------------------------------
# The collector used to write ONE line, at the very end. A collector killed in
# flight (the drain's 120 s bound, 28/11) therefore left 0 bytes, and a slow
# collector and a wedged one had the same trace. Now: a START line first, then
# one STEP line before every bounded call, each stamped with the seconds spent
# since the start. Write-Output reaches a redirected stdout file line by line
# (measured 28/11 under 5.1: a child launched like the drain's tick and killed
# 6 s in left both of its lines in its .out.log), so whatever kills the
# collector, its output file says where it was and how long it had been there.
# These lines are emitted at SCRIPT level only: inside a function whose result
# is assigned they would be captured into the variable instead of stdout.
$TickClock = [System.Diagnostics.Stopwatch]::StartNew()
# #1816 AC2: the marks are taken at the phases' own edges. Setup starts at the
# stopwatch (module import, state read, window arithmetic included), not after
# it. The ordered ledger is the source of every phase duration in the record.
$phaseMarks = @()

function Get-CollectorElapsedSec { return $TickClock.Elapsed.TotalSeconds }

function Add-CollectorPhaseMark {
    # PURE (#1816 AC2): one more boundary. A mark is [the phase that OPENS
    # here, the tick's own seconds]; the marks are the tick's memory of where
    # its time went, and nothing else reads them.
    param([object]$Marks, [string]$Phase, [double]$ElapsedSec)
    return @($Marks) + @([PSCustomObject]@{ Phase = $Phase; AtSec = $ElapsedSec })
}

function Get-CollectorPhaseMarks {
    # PURE (#1816 AC2): the usable marks, in the order taken: a name and a
    # non-negative instant each. A malformed mark is dropped, never fatal --
    # this instrument must not own the tick it measures. An instant EARLIER
    # than the mark taken before it contradicts the clock: what is known is
    # the order the marks were taken, so that instant is dropped and the
    # phase reads as never opened -- no negative duration is ever invented.
    param([object]$Marks)
    $clean = @()
    $prev = -1.0
    foreach ($m in @($Marks)) {
        if ($null -eq $m) { continue }
        $name = ''
        $at = -1.0
        try { $name = [string]$m.Phase } catch { $name = '' }
        try { $at = [double]$m.AtSec } catch { $at = -1.0 }
        if ([string]::IsNullOrWhiteSpace($name) -or $at -lt 0 -or $at -lt $prev) { continue }
        $clean += ,@{ Phase = $name; At = $at }
        $prev = $at
    }
    return $clean
}

function Get-CollectorPhaseDurations {
    # PURE (#1816 AC2): the seconds of each phase, rounded to 0.1 s, in an
    # ORDERED table: a phase lasts from its own mark to the next one, and the
    # phase opened last lasts to -TotalSec -- the seconds between the last
    # boundary and the record are carried by that phase, never dropped into
    # an 'other' bucket and never invented. A phase that never opened is
    # ABSENT, not zero. A later mark of the same name adds to the phase.
    param([object]$Marks, [double]$TotalSec)
    $marks = @(Get-CollectorPhaseMarks -Marks $Marks)
    $out = [ordered]@{}
    for ($i = 0; $i -lt $marks.Count; $i++) {
        $at = [double]$marks[$i]['At']
        $end = [double]$TotalSec
        if ($i + 1 -lt $marks.Count) { $end = [double]$marks[$i + 1]['At'] }
        # An end BEFORE the opening mark contradicts the order of the marks
        # (a total handed in too early): not a measurement, never a 0.
        if ($end -lt $at) { continue }
        $sec = [Math]::Round($end - $at, 1)
        $name = [string]$marks[$i]['Phase']
        if ($out.Contains($name)) { $sec = [Math]::Round(([double]$out[$name] + $sec), 1) }
        $out[$name] = $sec
    }
    return $out
}

function Get-CollectorPhaseSpan {
    # PURE (#1816 AC2): the seconds from the mark that opens -FromPhase to the
    # mark that opens -ToPhase (to -TotalSec when -ToPhase is empty). -1 when
    # either boundary was never taken: that span was NOT MEASURED, and no
    # number stands in for it.
    param([object]$Marks, [string]$FromPhase, [string]$ToPhase = '', [double]$TotalSec = -1.0)
    $marks = @(Get-CollectorPhaseMarks -Marks $Marks)
    $fromAt = -1.0
    $toAt = -1.0
    for ($i = 0; $i -lt $marks.Count; $i++) {
        if ($fromAt -lt 0 -and [string]$marks[$i]['Phase'] -eq $FromPhase) { $fromAt = [double]$marks[$i]['At'] }
        if ($ToPhase -ne '' -and $toAt -lt 0 -and $fromAt -ge 0 -and [string]$marks[$i]['Phase'] -eq $ToPhase) { $toAt = [double]$marks[$i]['At'] }
    }
    if ($ToPhase -eq '') { $toAt = $TotalSec }
    if ($fromAt -lt 0 -or $toAt -lt 0 -or $toAt -lt $fromAt) { return -1.0 }
    return [Math]::Round($toAt - $fromAt, 1)
}

function Get-CollectorPhaseSeconds {
    # PURE (#1816 AC2): the seconds of ONE phase, counted as
    # Get-CollectorPhaseDurations counts it (its own mark to the next one, to
    # -TotalSec for the phase opened last). -1 when the phase never opened.
    param([object]$Marks, [string]$Phase, [double]$TotalSec)
    $all = Get-CollectorPhaseDurations -Marks $Marks -TotalSec $TotalSec
    if ($all.Contains($Phase)) { return [double]$all[$Phase] }
    return -1.0
}
# The setup phase opens with the clock itself: the module import, the state
# read and the window arithmetic are part of the tick, not before it.
$phaseMarks = @(Add-CollectorPhaseMark -Marks $phaseMarks -Phase 'setup' -ElapsedSec (Get-CollectorElapsedSec))

function Format-CollectorStepLine {
    # PURE: one step line. $Detail is free text, appended when non-empty.
    param([string]$Step, [double]$ElapsedSec, [string]$Detail = '')
    $line = '[failover-events] step {0} t={1}s' -f $Step, $ElapsedSec.ToString('0.0', [System.Globalization.CultureInfo]::InvariantCulture)
    if (-not [string]::IsNullOrWhiteSpace($Detail)) { $line = $line + ' ' + $Detail }
    return $line
}

function Get-CollectorCallBound {
    # PURE: the bound of the NEXT call, derived from what is left of the tick's
    # budget (#1247). TimeoutSec = min(CapSec, remaining); a call is not made
    # at all when fewer than FloorSec seconds remain (Run = $false) -- a call
    # given a 0 s bound would be killed at once and read as a measurement.
    param([double]$BudgetSec, [double]$ElapsedSec, [int]$CapSec, [int]$FloorSec = 2)
    $remaining = $BudgetSec - $ElapsedSec
    if ($remaining -lt $FloorSec) {
        return [PSCustomObject]@{ Run = $false; TimeoutSec = 0; RemainingSec = [int][Math]::Max(0, [Math]::Floor($remaining)) }
    }
    $t = [int][Math]::Floor([Math]::Min([double]$CapSec, $remaining))
    return [PSCustomObject]@{ Run = $true; TimeoutSec = $t; RemainingSec = [int][Math]::Floor($remaining) }
}

function Get-CollectorIoPriorityResult {
    # The ONE decision about this process's I/O priority (#1619 a). NEVER
    # THROWS: the priority is a gain, and a host that refuses it is owed its
    # tick all the same. Before and After are the kernel's own readings
    # (Set-ClaudishProcessIoPriority reads the value back after the call), -1
    # = not read; Ok is $true only when the read-back equals the request.
    # A value outside -1..3 is a misuse: said as a WARN, nothing is attempted.
    param([int]$Priority)
    $r = @{ Attempted = $false; Requested = $Priority; Before = -1; After = -1; Ok = $false; Warning = '' }
    if ($Priority -eq -1) { return $r }
    if ($Priority -lt 0 -or $Priority -gt 3) {
        $r.Warning = ('-IoPriority {0} is outside 0..3: the inherited priority was left alone' -f $Priority)
        return $r
    }
    try {
        $r.Attempted = $true
        $set = Set-ClaudishProcessIoPriority -Priority $Priority
        $r.Before = [int]$set.Before
        $r.After = [int]$set.After
        $r.Ok = [bool]$set.Ok
        if (-not $r.Ok) { $r.Warning = [string]$set.Reason }
    } catch {
        $r.Warning = $_.Exception.Message
    }
    return $r
}

function Format-CollectorIoPriorityDetail {
    # PURE: the detail of the 'io-priority' step line (#1619 a). The value
    # printed is the one read BACK from the kernel, never the one asked for.
    param($Result)
    if ($Result.Attempted) {
        $text = 'requested={0} before={1} after={2}' -f $Result.Requested, $Result.Before, $Result.After
        if ([string]::IsNullOrWhiteSpace($Result.Warning)) { return $text }
        return 'WARN {0}: {1}' -f $text, $Result.Warning
    }
    if (-not [string]::IsNullOrWhiteSpace($Result.Warning)) { return 'WARN {0}' -f $Result.Warning }
    return 'skipped: -IoPriority -1 leaves the inherited priority alone'
}

function Merge-CollectorProbePool {
    # #1701: after every bounded probe, MERGE the container's stderr into the
    # line pool exactly as the window read does (docker demuxes the
    # container's stderr to the CLI's stderr; the [Failover] markers are
    # logStderr-class). The pool feeds PURE decisions only - the sink's
    # allowlist still gates every write.
    param($Probe)
    $merged = @($Probe.Lines)
    try { $err = [string]$Probe.ErrorText } catch { $err = '' }
    if (-not [string]::IsNullOrWhiteSpace($err)) {
        $merged += @($err -split "`r?`n" | Where-Object { $_ })
    }
    return @($merged | Where-Object { $_ })
}

Write-Output ('[failover-events] start pid={0} container={1} budget={2}s docker-cap={3}s at={4}' -f `
    $PID, $Container, $BudgetSec, $DockerTimeoutSec, (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ss.fffZ', $Invariant))

if (-not (Test-Path -LiteralPath $ClaudishHome)) {
    throw "ClaudishHome '$ClaudishHome' does not exist. Pass -ClaudishHome <path> in the scheduled-task command line."
}

Import-Module (Join-Path $PSScriptRoot 'lib\claudish-engine.psm1') -Force

# OWN I/O PRIORITY, BEFORE THE FIRST DOCKER CALL (#1619 a). Nothing below
# acts on the outcome - a refusal is said on this line and the tick runs on
# with the priority it inherited. $ioResult feeds the step line and the tick
# record only. NOT $ioPriority: variables ignore case, that is the [int]
# parameter itself, and assigning it a table fails every tick (measured
# 09/12 on the dry run).
$ioResult = Get-CollectorIoPriorityResult -Priority $IoPriority
Write-Output (Format-CollectorStepLine -Step 'io-priority' -ElapsedSec (Get-CollectorElapsedSec) -Detail (Format-CollectorIoPriorityDetail -Result $ioResult))

$LogPath   = Join-Path $ClaudishHome 'failover-events.log'
$StatePath = Join-Path $ClaudishHome 'failover-events-state.json'

function Read-CollectorState {
    # Returns the state object, or $null. A note for the trace is left in
    # $script:StateReadNote and emitted at SCRIPT level: this function's
    # output is assigned, so a line written here would be captured into
    # $state instead of reaching stdout.
    $script:StateReadNote = ''
    if (-not (Test-Path -LiteralPath $StatePath)) { return $null }
    $bytes = 0
    try { $bytes = (Get-Item -LiteralPath $StatePath -ErrorAction Stop).Length } catch { $bytes = 0 }
    if ($bytes -gt $StateMaxBytes) {
        # #1617: A STATE ABOVE THE CAP IS NOT PARSED. ConvertFrom-Json on the
        # runaway measured on po-2028, 13/12 (1.3 GB) spent the whole tick and
        # grew with every pass. The top-level watermark is the one fact worth
        # keeping: it is written right before WatermarkReason
        # (Add-Member order below), so it is read from the head of the file
        # by pattern, without parsing anything. The ring and the history are
        # dropped: the boundary lines of the next window may be written twice.
        $salvaged = ''
        try {
            $want = [int][Math]::Min(8388608, $bytes)
            $head = New-Object byte[] $want
            $n = 0
            $fs = [System.IO.File]::OpenRead($StatePath)
            try {
                while ($n -lt $want) {
                    $r = $fs.Read($head, $n, $want - $n)
                    if ($r -le 0) { break }
                    $n += $r
                }
            } finally { $fs.Dispose() }
            $text = [System.Text.Encoding]::UTF8.GetString($head, 0, $n)
            $m = [regex]::Match($text, '"SinceUtc"\s*:\s*"([^"]+)"\s*,\s*"WatermarkReason"')
            if ($m.Success) { $salvaged = $m.Groups[1].Value }
        } catch { $salvaged = '' }
        if ([string]::IsNullOrWhiteSpace($salvaged)) {
            $script:StateReadNote = ('[failover-events] WARN state is {0} bytes, above the {1}-byte cap, and its head carries no top-level watermark: read as absent (one lookback window)' -f $bytes, $StateMaxBytes)
            return $null
        }
        $script:StateReadNote = ('[failover-events] WARN state is {0} bytes, above the {1}-byte cap: watermark salvaged ({2}), ring and history dropped' -f $bytes, $StateMaxBytes, $salvaged)
        return [PSCustomObject]@{ SinceUtc = $salvaged; SliceMinutes = $null; History = @(); Seen = @() }
    }
    try {
        # UTF-8 BY NAME. Write-CollectorState writes UTF-8 without a BOM;
        # under Windows PowerShell 5.1 Get-Content decodes as the ANSI code
        # page when no encoding is named, and every non-ASCII character of a
        # ring entry came back as several - re-encoded on write, so the state
        # DOUBLED on every tick (#1617: 301 bytes to 5 239 506 in 16 cycles,
        # reproduced po-2028, 13/12). pwsh 7 defaults to UTF-8.
        $raw = Get-Content -LiteralPath $StatePath -Raw -Encoding UTF8 -ErrorAction Stop
        if ([string]::IsNullOrWhiteSpace($raw)) { return $null }
        return ($raw | ConvertFrom-Json)
    } catch {
        # A corrupt state file must not stop collection: losing the watermark
        # costs one lookback window, losing the tick costs the wall history.
        return $null
    }
}

function Write-CollectorState {
    param($State)
    try {
        $json = $State | ConvertTo-Json -Depth 6
        # No BOM: Add-Content/-Encoding UTF8 writes one on file creation under
        # 5.1, and a BOM in front of the first `{` makes the state file
        # unparseable by ConvertFrom-Json — the collector would then re-read a
        # 30-minute lookback on every tick, forever, with no error.
        [System.IO.File]::WriteAllText($StatePath, $json, (New-Object System.Text.UTF8Encoding($false)))
    } catch {
        Write-Output ("[failover-events] state write failed: {0}" -f $_.Exception.Message)
    }
}

function Get-InstanceId {
    # Per-process id published at /health (#156). A probe failure is not a
    # collection failure: the tick's RECORD carries the id as '' and the tick
    # carries on; the STATE keeps the id it remembered (#1771 N8 - a probe
    # that answered nothing is not an observation).
    # The bound comes from the tick's budget (#1247), capped at 5 s.
    param([int]$TimeoutSec = 5)
    if ([string]::IsNullOrWhiteSpace($HealthUrl)) { return $null }
    try {
        $h = Invoke-RestMethod -Uri $HealthUrl -Method Get -TimeoutSec $TimeoutSec
        if ($null -ne $h -and $h.PSObject.Properties['instanceId']) {
            return ([string]$h.instanceId)
        }
        return $null
    } catch { return $null }
}

# ---- one tick ---------------------------------------------------------------

$tickStart = (Get-Date).ToUniversalTime()
$state = Read-CollectorState
if (-not [string]::IsNullOrWhiteSpace($script:StateReadNote)) { Write-Output $script:StateReadNote }

# THE SLICE THIS TICK ASKS FOR (#1605). Carried in the state, because a read
# killed at its bound must shrink the NEXT window and nothing else can pass
# that across runs. An absent or out-of-range value reads as the default: a
# state file written by an older collector carries no SliceMinutes field, and
# a corrupt one must not land on the floor.
$currentSlice = $SliceMinutes
if ($null -ne $state) {
    $storedSlice = 0
    try { $storedSlice = [int]$state.SliceMinutes } catch { $storedSlice = 0 }
    if ($storedSlice -ge $MinSliceMinutes -and $storedSlice -le $SliceMinutes) { $currentSlice = $storedSlice }
}

# NEVER `[string]$state.SinceUtc` — the culture round-trip broke the
# docker-events collector on its second tick (measured 2026-09-20):
# ConvertFrom-Json hands back a [datetime], [string] renders it in the
# ambient culture, and docker refuses it. Render invariant or fall back.
$sinceUtc = ''
$sinceSource = 'lookback'
if ($null -ne $state) {
    $candidate = $null
    try { if ($state.SinceUtc) { $candidate = ConvertTo-DockerSinceInstant -Value $state.SinceUtc } } catch { }
    if (-not [string]::IsNullOrWhiteSpace($candidate)) {
        $sinceUtc = $candidate
        $sinceSource = 'watermark'
    } else {
        $sinceSource = 'lookback-unreadable-watermark'
    }
}
if ([string]::IsNullOrWhiteSpace($sinceUtc)) {
    $sinceUtc = $tickStart.AddMinutes(-1 * $LookbackMinutes).ToString('yyyy-MM-ddTHH:mm:ss.fffZ', $Invariant)
}

# `docker logs` self-terminates (unlike `docker events`), so the bound is a
# guard, not the window close. --timestamps prefixes BOTH container streams.
#
# WATERMARK = THE INSTANT BEFORE THIS CALL, NOT AFTER IT (measured 05/10).
# `docker logs --since` (no --follow) snapshots the log when the daemon is
# ASKED, but the process only RETURNS seconds later while it streams the dump
# out. Taking the watermark at return opened a permanent hole: on the live run
# a burst written at 15:57:18-25Z (22 markers) was absent from the 15:57:16
# snapshot yet EARLIER than the 15:57:29 return instant, so the next tick's
# `--since 15:57:29` excluded it — read by neither window, ever. Anchoring on
# the pre-invocation instant instead makes the next window overlap this one by
# the call's own latency, and Select-NewFailoverLines' ring drops the re-read.
$windowStartUtc = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ss.fffZ', $Invariant)
# ...AND THE WINDOW IS CLOSED AT ITS END (#1446). `--since` alone read
# "everything since the watermark", so a tick killed at its bound — which
# holds the watermark, rightly — made the NEXT window bigger, not smaller: one
# slow read spiralled into a burst until a lucky fast read swallowed the log
# (hub, 04/12: 46 of 96 ticks not measured, bursts up to 25, catch-ups of
# 116 000-287 000 lines that outran the tick's own budget). The close is
# min(window start, since + SliceMinutes): an up-to-date collector reads
# exactly the window it read before, a backlog catches up one slice — two
# cadences — per tick.
# ...AND THE RIGHT EDGE SETTLES (#1807). The window start of an up-to-date
# tick is the instant itself: lines stamped just before it can reach the log
# after door 1 has read, and door 2 (seconds later) then holds lines of the
# window that door 1 lacks - `doors-disagree`, watermark held, a tick spent
# for nothing (hub, 18/12: eight ticks of twenty). The close is held
# SettleSeconds behind the window start; a backlog window is unchanged. The
# settle only widens the overlap a tick already had through the read's own
# latency: each window opens where the previous one closed, and the ring
# drops a line read on both sides of that boundary.
$untilUtc = Get-FailoverWindowUntil -SinceUtc $sinceUtc -WindowStartUtc $windowStartUtc -SliceMinutes $currentSlice -SettleSeconds $SettleSeconds
# Both forms are fixed-width UTC: ordinal order is chronological order. True =
# this tick read a whole slice and left backlog behind for the next one. The
# comparison is the module's, against the SETTLED edge (#1807): an up-to-date
# tick now closes BEFORE its window start, and must still read as "it read
# its own window" - against the raw start every tick would say it left
# backlog, and the slice would never reset to its default.
$sliceSaturated = Test-FailoverSliceSaturated -UntilUtc $untilUtc -WindowStartUtc $windowStartUtc -SettleSeconds $SettleSeconds
$budgetExhausted = $false
# "This tick killed its own window read" - the ONLY signal that shrinks the
# slice (#1605). A refused docker or an inconclusive probe is not a read-rate
# measurement and must not touch it.
$logsKilled = $false
# Seconds the window read itself took, and whether that leaves ROOM for a
# doubled slice: the ONLY signal that grows the slice back (#1605). The read
# is timed around the call; 2 x read <= the bound it was given is the
# projection that a double still fits (a cost per line doubles with the slice,
# a fixed walk to `--since` less than doubles). Growing on any clean read
# instead would ping-pong whenever half a slice fits and the whole one does
# not - the measured night's own regime.
$logsReadSec = 0.0
$roomToDouble = $false
$phaseMarks = @(Add-CollectorPhaseMark -Marks $phaseMarks -Phase 'door1' -ElapsedSec (Get-CollectorElapsedSec))
$logsBound = Get-CollectorCallBound -BudgetSec $BudgetSec -ElapsedSec (Get-CollectorElapsedSec) -CapSec $DockerTimeoutSec
if ($logsBound.Run) {
    Write-Output (Format-CollectorStepLine -Step 'docker-logs-since' -ElapsedSec (Get-CollectorElapsedSec) -Detail ('timeout={0}s slice={1}m since={2}({3}) until={4}' -f $logsBound.TimeoutSec, $currentSlice, $sinceUtc, $sinceSource, $untilUtc))
    $logsT0 = Get-CollectorElapsedSec
    $res = Invoke-DockerEventsBounded -DockerArgs @('logs', $Container, '--since', $sinceUtc, '--until', $untilUtc, '--timestamps') -TimeoutSec $logsBound.TimeoutSec
    $logsReadSec = (Get-CollectorElapsedSec) - $logsT0
    # A KILLED `docker logs` IS A TRUNCATED WINDOW, NOT A CLOSED ONE (#1247).
    # Invoke-DockerEventsBounded carries the `docker events` semantics, where
    # the kill is how a healthy window closes (closed-by-kill = Ok). `docker
    # logs` self-terminates: a kill at the bound means the dump was cut, and
    # everything after the cut would be written off by an advancing
    # watermark. Not a measurement -- the watermark is held, the next tick
    # re-reads the range.
    if ($res.Ok -and -not $res.Exited) {
        $res.Ok = $false
        $logsKilled = $true
        $res.Reason = ('docker logs killed at its {0}s bound - window not read to its end ({1} line(s) before the kill)' -f $logsBound.TimeoutSec, @($res.Lines).Count)
    } elseif ($res.Ok) {
        $roomToDouble = ((2 * $logsReadSec) -le $logsBound.TimeoutSec)
    }
} else {
    $budgetExhausted = $true
    Write-Output (Format-CollectorStepLine -Step 'docker-logs-since' -ElapsedSec (Get-CollectorElapsedSec) -Detail 'skipped: budget exhausted')
    $res = @{ Ok = $false; Reason = 'budget exhausted before docker logs'; Exited = $false; Code = -1; Lines = @(); ErrorText = '' }
}
$phaseMarks = @(Add-CollectorPhaseMark -Marks $phaseMarks -Phase 'tail-probe' -ElapsedSec (Get-CollectorElapsedSec))

# Container stderr lands in ErrorText (the hub's [Failover] markers are
# logStderr-class): merge it into the line pool ONLY on a successful
# invocation — on a failure the pool is not trusted and nothing is written.
# The merged pool feeds the coherence probe too (never the sink: the
# allowlist still gates every write).
$pool = @($res.Lines)
if ($res.Ok -and -not [string]::IsNullOrWhiteSpace($res.ErrorText)) {
    $pool += @($res.ErrorText -split "`r?`n" | Where-Object { $_ })
}
$pool = @($pool | Where-Object { $_ })

# STALE-SEGMENT COHERENCE PROBE (review of PR #357, 2026-10-06): the third
# path into the "collector dead / proxy calm" ambiguity. On the json-file
# driver after a rotation, `docker logs --since` can serve the PREVIOUS
# segment instead of the current one — no error, no warning (measured on
# ai-01 and po-2025 on 06-07/09, three epochs, three times; reproduced on
# .46 on 04/10; po-203 does not have the defect; traffic-live.ps1 GOTCHA #2
# carries a tail-depth fallback against the same signature). The collector
# then receives old lines or nothing, Invoke-DockerEventsBounded renders Ok,
# an open-instant watermark ADVANCES, and the tick certifies a window nobody
# read. The discriminator is the one traffic-live.ps1 measured reliable: a
# SHORT tail probe (`--tail 1 --timestamps`, the only mode that never lies
# where --since can). The verdict is pure logic
# (Test-DockerLogsSinceCoherence) and receives the RAW probe result — the
# transport truth there is the exit code, not the events-verdict Ok, because
# a healthy one-line tail can land entirely on the container's stderr.
# 'stale' or an inconclusive probe both hold the watermark and exit 1 — a
# tick not measured costs one tick, a swallowed window costs the history.
#
# CLOSED WINDOW, EMPTY SLICE (#1454 round 2). The verdict carries -UntilUtc.
# A newest container line INSIDE the slice is 'stale' on proof, as before. A
# newest line at-or-after the close says nothing about the slice itself: a
# QUIET slice (calm minutes inside a backlog, a line logged between the
# window read and the tail-1 probe, a watermark older than a recreated
# container's first line) and a stale segment read exactly the same — and
# with a closed window a false 'stale' is no longer one skipped tick, since
# the same empty slice is re-read and held for good. The verdict then asks
# for a depth probe, and the tail path decides rung by rung (-TailDepths,
# then the whole retained log):
#   1. the SLICE read, `logs --tail K --since S --until U` — through the
#      tail path, which does not lie where --since can;
#   2. the DEPTH probe, `logs --tail K` (Get-DockerTailOldestLine): how far
#      back the newest K lines reach, read at O(1).
# docker takes --tail BEFORE the time filter (measured po-2023, 05/12:
# `--tail 200 --since S --until U` answers 0 lines where `--tail 20000`
# answers the slice's 132), so the slice read says "nothing" both for a
# quiet slice and for a depth that does not reach it — hence the pair.
# Covered and empty = quiet (measured); covered and not empty = stale
# (proof); not covered = the next rung. The ORDER is part of the contract:
# the slice read runs BEFORE the depth probe, because the newest-K set only
# moves forward — covered after the read means covered at the read
# (Test-DockerLogsEmptySlice). Every verdict here is pure logic; every call
# is bounded from the tick's budget.
$coherence = @{ Verdict = 'untested'; Reason = 'not run' }
# #1701: what the tick's probes proved, for the record and for the last word.
$closure = ''
$door1StopUtc = ''
$door2StartUtc = ''
$door2Depth = 0
$crossReadLines = 0
$degenerateDepths = @()
$reachRejectedDepth = 0
$reachFitProbes = 0
$reachFitStop = ''
# A reach-fit search that could not CONCLUDE (a probe answered nothing between
# two answering depths, or the cap / the budget came before a verdict): the
# nesting of the tail path is not proven up to the reach, rule 7 may not
# close, the tick is NOT MEASURED.
$reachFitUnproven = $false
$reachFitWhy = ''
$reachFitDepth = 0
$reachRungs = @()
$prevRung = $null
# #1763: the first SILENT rung of the ladder (docker exit 0, no line): the
# upper edge of the tail path's answering band, 0 = none was met.
$firstSilentDepth = 0
$rungProbed = $false
# #1816 AC3: the ladder rungs whose depth probe ANSWERED this tick - it gave
# the oldest line of its newest-K set - in the order read. A SILENT rung and a
# degenerate one are absent: neither is a reach. Whether an answering rung
# SPANS the window is decided per rung below, and the one that spanned is
# SpanDepth; every other entry was read without closing the window. A
# measurement for the record: no decision reads it (AST pin in the suite).
$answeredRungs = @()
# Door 1's own line count: the pool is replaced by door 2's read when a rung
# fitted to the hole closes the window (#1763), and the record keeps both.
$door1Lines = -1
# #1763: the band search's own account, declared before any probe. A tick
# that never reaches the search (a verdict before the ladder, a refused
# probe, the budget) records zeros and 'not-run' - never an empty field.
$tailCeiling = 0
$fitDepth = 0
$fitProbes = 0
$fitStop = 'not-run'
# The depth whose reads produced the verdict: -1 = the ladder was not
# consulted, 0 = the whole retained log, K = that rung.
$tailDepth = -1
if ($res.Ok) {
    $tailBound = Get-CollectorCallBound -BudgetSec $BudgetSec -ElapsedSec (Get-CollectorElapsedSec) -CapSec $DockerTimeoutSec
    if ($tailBound.Run) {
        Write-Output (Format-CollectorStepLine -Step 'docker-logs-tail' -ElapsedSec (Get-CollectorElapsedSec) -Detail ('timeout={0}s window-lines={1}' -f $tailBound.TimeoutSec, $pool.Count))
        $tailProbe = Invoke-DockerEventsBounded -DockerArgs @('logs', $Container, '--tail', '1', '--timestamps') -TimeoutSec $tailBound.TimeoutSec
        $coherence = Test-DockerLogsSinceCoherence -TailProbe $tailProbe -WindowLines $pool -SinceUtc $sinceUtc -UntilUtc $untilUtc
    } else {
        $budgetExhausted = $true
        Write-Output (Format-CollectorStepLine -Step 'docker-logs-tail' -ElapsedSec (Get-CollectorElapsedSec) -Detail 'skipped: budget exhausted')
        $coherence = @{ Verdict = 'untested'; Reason = 'budget exhausted before the tail probe' }
    }
}
$windowLastKey = ''
$windowLastTs = ''
# #1816 AC3: the window's INDEX - its line identities and its extent, in ONE
# pass. The ladder adjudicates the SAME window at every rung (only the rung's
# slice changes), so the index is built once per tick and handed to every
# adjudication below. It is dropped as soon as the pool is replaced by a
# door-2 read (the pool is then the slice, not the window).
$windowIndex = $null
$tailNewestTs = ''
$tailNewestText = ''
if ($res.Ok -and $coherence.Verdict -ne 'stale') {
    $winExtent = New-DockerLineSetIndex -Lines $pool
    $windowIndex = $winExtent
    $windowLastTs = [string]$winExtent.LastTs
    $windowLastKey = [string]$winExtent.LastKey
    try {
        $tailPoolAll = @(Merge-CollectorProbePool -Probe $tailProbe)
        $tailBestKey = $null
        foreach ($tl in $tailPoolAll) {
            $tp = ConvertFrom-DockerLogLine -Line ([string]$tl)
            if ($null -eq $tp) { continue }
            $tk = ConvertTo-Rfc3339NanoKey -Value ([string]$tp.Ts)
            if ($null -eq $tk) { continue }
            if ($null -eq $tailBestKey -or [string]::CompareOrdinal($tk, $tailBestKey) -gt 0) { $tailBestKey = $tk; $tailNewestTs = [string]$tp.Ts; $tailNewestText = [string]$tp.Rest }
        }
    } catch { $tailNewestTs = ''; $tailNewestText = '' }
}

# A WINDOW IS CLOSED BY A READ THAT SPANS IT - NEVER BY A READ THAT STARTS AT
# ITS END (#1701). A non-empty `--since` window used to be `coherent` as soon
# as it held a line at-or-after --since. Measured po-2024, tick
# 2026-12-14T22:31:53.746Z: 33 lines all at-or-before the hole, the raw file
# holds 60 in the window - the 27 after-hole lines include the 4 [Failover]
# lines of the new life's start banner, and the watermark moved over them.
# Door 1 (the time filter) cannot see past a hole; door 2 (the newest-K set)
# can - but only the part of the window its own K-set reaches. So EVERY rung
# is proven to span (criterion ii: its oldest line at-or-before --since, or
# the first line of the retained log) before its slice read closes anything,
# and its slice read must hold the window line for line (stamp AND text,
# Compare-DockerLineSets). ONE ladder for both window kinds:
#   non-empty window: Test-DockerWindowTailSpan;
#   empty window: Test-DockerLogsEmptySlice (stale, the #1619 jump), and its
#     `coherent-silent` is a closure ONLY when the rung spans the slice - a
#     rung that covers the slice without reaching --since proves nothing
#     about the part of the window before its own oldest line. Its `stale`
#     verdict takes the same guard (#1785): a covering rung that does not
#     span is recorded and the ladder goes on (the #1763 band search
#     included); a SPANNING rung closes the window on its read
#     (Test-DockerFittedRungSpan), and when no read spans, the recorded
#     stale evidence stands.
# On a healthy up-to-date seat this costs TWO extra calls at the first rung.
# ARGV ORDER IS PART OF THE CONTRACT: the daemon accepts any order (measured
# 15/12 07:26Z on claudish-sidecar, Docker 29.10.1), the suite's shim
# dispatches on it. Slice read: logs <c> --tail K --since S --until U
# --timestamps. Cross-read (door 2's reading of a bracket, below): logs <c>
# --tail K --until Y --since X --timestamps.
$kSinceWin = ConvertTo-Rfc3339NanoKey -Value $sinceUtc
$kUntilWin = ConvertTo-Rfc3339NanoKey -Value $untilUtc
$windowEmpty = ($windowLastKey -eq '')
# What the tick's probes proved, for the record and for the last word.
$spanDepth = 0          # K of the rung whose newest-K set spanned the window
$door2Lines = @()       # every door-2 slice reading (arrays of lines): the boot contradiction and the last word search them all
$lastAnswer = $null     # the deepest answering ladder rung: @{ Depth; Pool; SliceOk; OldestTs }
$probeRefused = $false  # a slice read or a depth probe did not complete: not measured, never adjudicated
$ladderSettled = $false # the ladder closed the window or named a disagreement
$staleEvidence = $null  # #1785: the stale rung that did NOT span - @{ Depth; Reason; Door1StopUtc; Door2StartUtc }, restored if no read spans the window
# Door 2's newest line predates --since and door 1's window is empty: both
# doors hold nothing at-or-after --since (door 2 by its newest line, door 1 by
# the window read).
if ($res.Ok -and $coherence.Verdict -eq 'coherent-silent' -and $windowEmpty) { $closure = 'closed-by-newest-line' }
if ($res.Ok -and ($coherence.Verdict -eq 'coherent' -or $coherence['DepthProbeNeeded'])) {
    # #1816 AC2: the ladder opens only when it is consulted. Per rung, three
    # phases: the slice read, the depth probe, and the pure adjudication that
    # follows it (closed by the next mark, whichever rung or path takes it).
    $phaseMarks = @(Add-CollectorPhaseMark -Marks $phaseMarks -Phase 'ladder' -ElapsedSec (Get-CollectorElapsedSec))
    foreach ($depth in @($TailDepths)) {
        $tailDepth = $depth
        # 1. the slice read, at this rung's depth.
        $sliceBound = Get-CollectorCallBound -BudgetSec $BudgetSec -ElapsedSec (Get-CollectorElapsedSec) -CapSec $DockerTimeoutSec
        if (-not $sliceBound.Run) {
            $budgetExhausted = $true
            Write-Output (Format-CollectorStepLine -Step 'docker-logs-tail-slice' -ElapsedSec (Get-CollectorElapsedSec) -Detail ('depth={0} skipped: budget exhausted' -f $depth))
            $coherence = @{ Verdict = 'untested'; Reason = 'budget exhausted before the tail-path slice read' }
            $probeRefused = $true
            break
        }
        Write-Output (Format-CollectorStepLine -Step 'docker-logs-tail-slice' -ElapsedSec (Get-CollectorElapsedSec) -Detail ('timeout={0}s depth={1}' -f $sliceBound.TimeoutSec, $depth))
        $phaseMarks = @(Add-CollectorPhaseMark -Marks $phaseMarks -Phase ('rung-slice@{0}' -f $depth) -ElapsedSec (Get-CollectorElapsedSec))
        $sliceProbe = Invoke-DockerEventsBounded -DockerArgs @('logs', $Container, '--tail', "$depth", '--since', $sinceUtc, '--until', $untilUtc, '--timestamps') -TimeoutSec $sliceBound.TimeoutSec
        # 2. the depth probe of the SAME rung - after the slice read (see
        # the ORDER note above).
        $depthBound = Get-CollectorCallBound -BudgetSec $BudgetSec -ElapsedSec (Get-CollectorElapsedSec) -CapSec $DockerTimeoutSec
        if (-not $depthBound.Run) {
            $budgetExhausted = $true
            Write-Output (Format-CollectorStepLine -Step 'docker-logs-tail-depth' -ElapsedSec (Get-CollectorElapsedSec) -Detail ('depth={0} skipped: budget exhausted' -f $depth))
            $coherence = @{ Verdict = 'untested'; Reason = 'budget exhausted before the tail-depth probe' }
            $probeRefused = $true
            break
        }
        Write-Output (Format-CollectorStepLine -Step 'docker-logs-tail-depth' -ElapsedSec (Get-CollectorElapsedSec) -Detail ('timeout={0}s depth={1}' -f $depthBound.TimeoutSec, $depth))
        $phaseMarks = @(Add-CollectorPhaseMark -Marks $phaseMarks -Phase ('rung-depth@{0}' -f $depth) -ElapsedSec (Get-CollectorElapsedSec))
        $tailOldest = Get-DockerTailOldestLine -Container $Container -Depth $depth -TimeoutSec $depthBound.TimeoutSec
        $phaseMarks = @(Add-CollectorPhaseMark -Marks $phaseMarks -Phase ('rung-judge@{0}' -f $depth) -ElapsedSec (Get-CollectorElapsedSec))
        $rungProbed = $true
        # #1763: a SILENT rung (docker exited 0 without a line) is the upper
        # edge of the tail path's answering band. The first one bounds the
        # band search below.
        if ((-not [bool]$tailOldest.Ok) -and ($null -ne $tailOldest.Code) -and ([int]$tailOldest.Code -eq 0) -and $firstSilentDepth -eq 0) { $firstSilentDepth = $depth }
        $slicePool = Merge-CollectorProbePool -Probe $sliceProbe
        $sliceCount = @($slicePool).Count
        $sliceOk = ([bool]$sliceProbe.Exited -and [int]$sliceProbe.Code -eq 0)
        # 3. DEGENERACY BEFORE ADJUDICATION (#1701, criterion iii). On a
        # damaged log the tail path answers LESS as the depth grows: measured
        # ai-01, K above about 370000 returns the live file only (76862 lines,
        # exit 0) where K = 370000 returned it plus the after-hole region.
        # A rung that answers less is not a covered rung: it is recorded, and
        # the ladder goes on - adjudicating it would certify the quiet slice
        # this issue exists to forbid. The #1641 guard below still owns the
        # SILENT-answer shape (it must keep DepthProbeNeeded set).
        $degen = Test-DockerTailRungDegenerate -Depth $depth -SliceCount $sliceCount -TailOldest $tailOldest -PreviousRung $prevRung
        $rungOldest = ''
        try { if ($tailOldest.Ok) { $rungOldest = [string]$tailOldest.FirstTs } } catch { $rungOldest = '' }
        if ($degen.Degenerate) {
            $degenerateDepths = @($degenerateDepths) + @($depth)
            $reachRungs = @($reachRungs) + @(@{ Depth = $depth; OldestTs = '' })
            $coherence = @{ Verdict = 'untested'; Depth = $depth; Reason = $degen.Reason }
            if ($windowEmpty) { $coherence['DepthProbeNeeded'] = $true }
            continue
        }
        # #1816 AC3: this rung ANSWERED - the oldest line of its newest-K set
        # was read. What it proves about the window is adjudicated below.
        if ($rungOldest -ne '') { $answeredRungs = @($answeredRungs) + @($depth) }
        if ($windowEmpty) {
            $coherence = Test-DockerLogsEmptySlice -TailOldest $tailOldest -SliceProbe $sliceProbe -SinceUtc $sinceUtc -UntilUtc $untilUtc
            if ($rungOldest -ne '') {
                $reachRungs = @($reachRungs) + @(@{ Depth = $depth; OldestTs = $rungOldest })
                $prevRung = @{ Depth = $depth; SliceCount = $sliceCount; OldestTs = $rungOldest }
                $door2Lines = @($door2Lines) + @(, @($slicePool))
            }
            # A RUNG WHOSE PROBE EXITED WITH NOTHING KEEPS THE LADDER ALIVE (#1641).
            # The adjudication above returns 'untested' WITHOUT DepthProbeNeeded for
            # a probe that answered nothing, so without this the loop exhausts the
            # ladder, the guard below never fires, and the whole-retained-log probe
            # (the only source of RetainedStartUtc, hence of the #1619 jump) never
            # runs. The shape matters: `Code 0` with no stamped line is a SILENT
            # ANSWER (measured on ai-01, 10/12 : `docker logs --tail 500000` -> 0
            # lines, exit 0, empty stderr on a `local` driver), and the answer to it
            # is a deeper read. A probe KILLED at its bound is a WEDGED CLI - it was
            # already given its time, asking deeper would only spend the budget, so
            # the ladder still stops there (its own pin, #1454).
            if (-not $tailOldest.Ok -and $null -ne $tailOldest.Code -and [int]$tailOldest.Code -eq 0) { $coherence['DepthProbeNeeded'] = $true }
            if ($coherence.Verdict -eq 'coherent-silent') {
                # Covered and empty. It is a CLOSURE only when this rung's
                # newest-K set reaches at-or-before --since (#1701 review,
                # blocking item 3): otherwise the part of the slice before
                # the set's own oldest line was not read by door 2.
                $span = Test-DockerRungSpans -TailOldest $tailOldest -SinceUtc $sinceUtc
                if ($span.Spans) {
                    $coherence = @{ Verdict = 'coherent-silent'; Reason = ('{0}; {1} - door 2 read the whole slice' -f $coherence.Reason, $span.Reason) }
                    $closure = 'closed-by-tail-span-read'
                    $spanDepth = $depth
                    $door2Depth = $depth
                    $door2StartUtc = [string]$span.OldestTs
                    $ladderSettled = $true
                    break
                }
                $coherence = @{ Verdict = 'untested'; DepthProbeNeeded = $true; Depth = $depth; Reason = ('{0}; {1}' -f $coherence.Reason, $span.Reason) }
                continue
            }
            if ($coherence.Verdict -eq 'stale') {
                # A DISAGREEMENT NAMES BOTH REACHES (#1701, criterion i): where
                # the time filter stopped inside the window ('' = it holds no
                # line), and where this rung's newest-K set reaches back to.
                $t1Name = $windowLastTs
                if ($t1Name -eq '') { $t1Name = '(no line in the window)' }
                $t2Name = $rungOldest
                if ($t2Name -eq '') { $t2Name = '(not read)' }
                $staleReason = ('{0} (the time filter stopped at {1}, the tail path reaches back to {2})' -f [string]$coherence.Reason, $t1Name, $t2Name)
                # #1785: the stale half gets the quiet half's #1701 guard. A
                # rung that reaches --until WITHOUT spanning the window (its
                # oldest line is INSIDE it) proves nothing about the part of
                # the window before its own oldest line: it is recorded, the
                # ladder goes on, and the #1763 band search can open from it.
                # A spanning rung closes the window on its read - door 2 read
                # the whole window - as the fitted rung does.
                $span = Test-DockerRungSpans -TailOldest $tailOldest -SinceUtc $sinceUtc
                if ($span.Spans) {
                    $fitVerdict = Test-DockerFittedRungSpan -WindowLines $pool -SliceOk $sliceOk -SliceLines $slicePool -TailOldest $tailOldest -SinceUtc $sinceUtc -UntilUtc $untilUtc -WindowIndex $windowIndex
                    if ($fitVerdict.Verdict -eq 'closed') {
                        # Door 2's read IS the window: the pool it replaces
                        # feeds the sink's allowlist like any window read.
                        $door1Lines = @($pool).Count
                        $pool = @($slicePool)
                        # The pool is the slice now: the window's index does
                        # not describe it any more.
                        $windowIndex = $null
                        $spanDepth = $depth
                        $door2Depth = $depth
                        $door2StartUtc = [string]$fitVerdict.OldestTs
                        $closure = 'closed-by-tail-span-read'
                        $ladderSettled = $true
                        if ([bool]$fitVerdict.Silent) { $coherence = @{ Verdict = 'coherent-silent'; Reason = [string]$fitVerdict.Reason } }
                        else { $coherence = @{ Verdict = 'coherent'; Reason = [string]$fitVerdict.Reason } }
                        break
                    }
                    if ($fitVerdict.Verdict -eq 'doors-disagree') {
                        $coherence = @{ Verdict = 'doors-disagree'; Reason = [string]$fitVerdict.Reason }
                        $door1StopUtc = $windowLastTs
                        $door2StartUtc = [string]$fitVerdict.OldestTs
                        $door2Depth = $depth
                        $spanDepth = $depth
                        $ladderSettled = $true
                        break
                    }
                    # a shape the module does not adjudicate (a line outside
                    # the window, ...): not measured, never a closure.
                    $coherence = @{ Verdict = 'untested'; Reason = [string]$fitVerdict.Reason }
                    $probeRefused = $true
                    break
                }
                $staleEvidence = @{ Depth = $depth; Reason = $staleReason; Door1StopUtc = $windowLastTs; Door2StartUtc = $rungOldest }
                $coherence = @{ Verdict = 'untested'; DepthProbeNeeded = $true; Depth = $depth; Reason = ('{0}; {1}' -f $staleReason, $span.Reason) }
                # the answering edge a band search starts from (#1763): the
                # rung ANSWERED, and its slice read holds lines of the window.
                if ($rungOldest -ne '') { $lastAnswer = @{ Depth = $depth; Pool = @($slicePool); SliceOk = $sliceOk; OldestTs = $rungOldest } }
                continue
            }
            if (-not $sliceOk) { $probeRefused = $true }
            # A depth probe KILLED at its bound or exited non-zero is a wedged
            # CLI: nothing below it was measured, and the last word must not
            # adjudicate a window whose door 2 was never read (#1454).
            if (-not [bool]$tailOldest.Ok -and ($null -eq $tailOldest.Code -or [int]$tailOldest.Code -ne 0)) { $probeRefused = $true }
            if (-not $coherence['DepthProbeNeeded']) { break }
            # #1763: this rung ANSWERED without reaching the window - the
            # answering edge a band search starts from.
            if ($rungOldest -ne '') { $lastAnswer = @{ Depth = $depth; Pool = @($slicePool); SliceOk = $sliceOk; OldestTs = $rungOldest } }
        } else {
            if (-not $sliceOk) {
                # The slice read was killed at its bound or exited non-zero:
                # nothing was compared. Not measured.
                $coherence = @{ Verdict = 'untested'; Reason = ('the tail slice read at depth {0} did not complete (killed at its bound or non-zero exit) - not measured' -f $depth) }
                $probeRefused = $true
                break
            }
            if ($rungOldest -eq '') {
                # The rung's depth probe was killed at its bound or exited
                # non-zero: a WEDGED CLI, not a measurement. Nothing deeper
                # is asked (#1454).
                $coherence = @{ Verdict = 'untested'; Reason = ('the tail depth probe at depth {0} did not answer (killed at its bound or non-zero exit) - not measured' -f $depth) }
                $probeRefused = $true
                break
            }
            $reachRungs = @($reachRungs) + @(@{ Depth = $depth; OldestTs = $rungOldest })
            $prevRung = @{ Depth = $depth; SliceCount = $sliceCount; OldestTs = $rungOldest }
            $door2Lines = @($door2Lines) + @(, @($slicePool))
            $span = Test-DockerWindowTailSpan -WindowLines $pool -SliceOk $sliceOk -SliceLines $slicePool -TailOldest $tailOldest -SinceUtc $sinceUtc -WindowIndex $windowIndex
            if ($span.Verdict -eq 'doors-disagree') {
                $coherence = @{ Verdict = 'doors-disagree'; Reason = [string]$span.Reason }
                $door1StopUtc = [string]$span.Door1StopUtc
                $door2StartUtc = [string]$span.Door2StartUtc
                $door2Depth = $depth
                $ladderSettled = $true
                break
            }
            if ($span.Verdict -eq 'closed') {
                $coherence = @{ Verdict = 'coherent'; Reason = [string]$span.Reason }
                $closure = 'closed-by-tail-span-read'
                $spanDepth = $depth
                $door2Depth = $depth
                $door2StartUtc = [string]$span.Door2StartUtc
                $ladderSettled = $true
                break
            }
            # Consistent so far and the set does not span, or the window holds
            # lines older than the set: a deeper rung decides.
            $lastAnswer = @{ Depth = $depth; Pool = @($slicePool); SliceOk = $sliceOk; OldestTs = $rungOldest }
            $coherence = @{ Verdict = 'untested'; Reason = [string]$span.Reason }
        }
    }
    # A non-empty window is NEVER measured because no rung read it: with an
    # empty -TailDepths the loop above does not run and the verdict would
    # stay the tail probe's `coherent` - the assumption #1701 removes. No
    # door-2 read exists, so nothing downstream may adjudicate it either (the
    # whole-log probe and Proof B included): same refusal as a wedged CLI.
    if ($res.Ok -and $coherence.Verdict -eq 'coherent' -and -not $ladderSettled -and $tailDepth -lt 0) {
        $coherence = @{ Verdict = 'untested'; Reason = 'no tail rung read the window (-TailDepths is empty) - not measured' }
        $probeRefused = $true
    }
    # FIT A RUNG TO THE HOLE (#1763). On a holed `local` log the tail path
    # answers inside a BAND of depths only: measured po-2024, Docker 29.10.1,
    # 15/12 22:14:52Z, `--tail K` answers up to K = 6202 and is SILENT from
    # 6203 on (exit 0, no line, empty stderr), while the time filter answers
    # nothing for a window the raw file holds 565 lines of. The ladder
    # straddles such a band - its shallow rung answers without reaching the
    # window, a deeper one is silent - and what lies between was never read.
    # So when BOTH were met, the gap between them is BISECTED: at most
    # -TailFitMaxProbes candidates, each one slice read then the depth probe
    # of the same depth (the ladder's own order), each bounded from the tick's
    # budget. The deepest ANSWERING depth that SPANS the window is the rung;
    # the shallowest silent one is the measured ceiling. The last tick's two
    # answers only choose the FIRST candidate (the band moves deeper as the
    # log grows), never a verdict: every depth counted here was read now.
    #   - a candidate that did not complete (budget, kill at its bound,
    #     non-zero exit) is not a measurement: with no spanning read in hand
    #     the tick is NOT MEASURED and the watermark held; with one in hand
    #     the read stands and only the ceiling stays coarser;
    #   - a deeper candidate that reaches LESS far back answers from a
    #     smaller set (the ai-01 shape): the band is not understood - not
    #     measured;
    #   - no answering candidate spans: the window lies deeper than the tail
    #     path reaches (a window straddling the hole does, on this seat) -
    #     the ladder's own way on decides, unchanged.
    # The closure itself is the module's (Test-DockerFittedRungSpan).
    # #1785: a spanning stale rung already replaced the pool with the window
    # it read and recorded door 1's own count before doing so.
    if ($door1Lines -lt 0) { $door1Lines = @($pool).Count }
    $tailCeiling = $firstSilentDepth
    if ($res.Ok -and -not $ladderSettled -and -not $probeRefused -and $TailFitMaxProbes -gt 0 -and $firstSilentDepth -gt 0 -and $null -ne $lastAnswer) {
        $fitted = $null
        $fitStop = ''
        $fitReason = ''
        $hintFit = 0
        $hintCeil = 0
        if ($null -ne $state) { try { $hintFit = [int]$state.TailFitDepth; $hintCeil = [int]$state.TailCeiling } catch { $hintFit = 0; $hintCeil = 0 } }
        $fitLo = [int]$lastAnswer.Depth
        $fitHi = [int]$firstSilentDepth
        $fitOldest = [string]$lastAnswer.OldestTs
        $fitCandidate = 0
        $fitConfirmOf = 0
        # The hint chooses the FIRST candidate only. A recorded ceiling equal
        # to the ladder's own silent rung is that rung read again, not a
        # measurement inside the band: it names nothing.
        if ($hintFit -gt $fitLo -and $hintFit -lt $fitHi) { $fitCandidate = $hintFit }
        elseif ($hintCeil -gt ($fitLo + 1) -and $hintCeil -lt $fitHi) { $fitCandidate = $hintCeil - 1 }
        while ($fitStop -eq '') {
            if ($fitCandidate -eq 0) { $fitCandidate = [int][Math]::Floor(($fitLo + $fitHi) / 2) }
            if ($fitCandidate -le $fitLo -or $fitCandidate -ge $fitHi) { break }
            # The confirming pair of a candidate already counted is not a new
            # probe: a cap reached while it is pending lets it through
            # (review 16/12, #1766 item 1). Stopped anywhere else, stop ''
            # means the band was narrowed to nothing left to ask.
            if ($fitProbes -ge $TailFitMaxProbes -and $fitConfirmOf -ne $fitCandidate) { break }
            $fitK = $fitCandidate
            $fitCandidate = 0
            # 1. the slice read of the candidate depth. ARGV ORDER: the
            # ladder's own (logs <c> --tail K --since S --until U --timestamps).
            $fitSliceBound = Get-CollectorCallBound -BudgetSec $BudgetSec -ElapsedSec (Get-CollectorElapsedSec) -CapSec $DockerTimeoutSec
            $fitSlice = $null
            if (-not $fitSliceBound.Run) {
                $budgetExhausted = $true
                Write-Output (Format-CollectorStepLine -Step 'docker-logs-tail-fit' -ElapsedSec (Get-CollectorElapsedSec) -Detail ('depth={0} skipped: budget exhausted' -f $fitK))
                $fitStop = 'budget'
                $fitReason = ('budget exhausted before the tail band search slice read at depth {0} - not measured' -f $fitK)
            } else {
                # One CANDIDATE is one probe of the cap, counted only when its
                # slice read is ISSUED (review 16/12, #1766 item 2: a read
                # skipped for budget probed nothing); the confirming pair of
                # the same depth (below) belongs to it.
                if ($fitConfirmOf -ne $fitK) { $fitProbes = [int]$fitProbes + 1 }
                Write-Output (Format-CollectorStepLine -Step 'docker-logs-tail-fit' -ElapsedSec (Get-CollectorElapsedSec) -Detail (('timeout={0}s depth={1} probe={2}/{3} band={4}..{5}{6}' -f $fitSliceBound.TimeoutSec, $fitK, $fitProbes, $TailFitMaxProbes, $fitLo, $fitHi, $(if ($fitConfirmOf -eq $fitK) { ' confirm' } else { '' }))))
                $phaseMarks = @(Add-CollectorPhaseMark -Marks $phaseMarks -Phase ('fit-slice@{0}' -f $fitK) -ElapsedSec (Get-CollectorElapsedSec))
                $fitSlice = Invoke-DockerEventsBounded -DockerArgs @('logs', $Container, '--tail', "$fitK", '--since', $sinceUtc, '--until', $untilUtc, '--timestamps') -TimeoutSec $fitSliceBound.TimeoutSec
            }
            # A slice read that did not complete is no measurement, and the
            # depth probe of the same depth is NOT asked after it: nothing
            # would be compared, and on a CLI that just hung it would only
            # spend the tick's budget a second time.
            if ($fitStop -eq '' -and -not ([bool]$fitSlice.Exited -and [int]$fitSlice.Code -eq 0)) {
                $fitStop = 'refused'
                $fitReason = ('the tail band search slice read at depth {0} did not complete (killed at its bound or non-zero exit) - not measured' -f $fitK)
            }
            # 2. the depth probe of the SAME depth - after the slice read.
            $fitOldestAnswer = $null
            if ($fitStop -eq '') {
                $fitDepthBound = Get-CollectorCallBound -BudgetSec $BudgetSec -ElapsedSec (Get-CollectorElapsedSec) -CapSec $DockerTimeoutSec
                if (-not $fitDepthBound.Run) {
                    $budgetExhausted = $true
                    Write-Output (Format-CollectorStepLine -Step 'docker-logs-tail-fit-depth' -ElapsedSec (Get-CollectorElapsedSec) -Detail ('depth={0} skipped: budget exhausted' -f $fitK))
                    $fitStop = 'budget'
                    $fitReason = ('budget exhausted before the tail band search depth probe at depth {0} - not measured' -f $fitK)
                } else {
                    Write-Output (Format-CollectorStepLine -Step 'docker-logs-tail-fit-depth' -ElapsedSec (Get-CollectorElapsedSec) -Detail ('timeout={0}s depth={1}' -f $fitDepthBound.TimeoutSec, $fitK))
                    $phaseMarks = @(Add-CollectorPhaseMark -Marks $phaseMarks -Phase ('fit-depth@{0}' -f $fitK) -ElapsedSec (Get-CollectorElapsedSec))
                    $fitOldestAnswer = Get-DockerTailOldestLine -Container $Container -Depth $fitK -TimeoutSec $fitDepthBound.TimeoutSec
                    $phaseMarks = @(Add-CollectorPhaseMark -Marks $phaseMarks -Phase ('fit-judge@{0}' -f $fitK) -ElapsedSec (Get-CollectorElapsedSec))
                }
            }
            if ($fitStop -ne '') { break }
            $fitPool = @(Merge-CollectorProbePool -Probe $fitSlice)
            $fitSliceOk = ([bool]$fitSlice.Exited -and [int]$fitSlice.Code -eq 0)
            if (-not $fitOldestAnswer.Ok) {
                if (($null -ne $fitOldestAnswer.Code) -and ([int]$fitOldestAnswer.Code -eq 0) -and (@($fitPool).Count -eq 0)) {
                    # SILENT at this depth: the ceiling comes down to it.
                    $fitHi = $fitK
                    $tailCeiling = $fitK
                } elseif (($null -ne $fitOldestAnswer.Code) -and ([int]$fitOldestAnswer.Code -eq 0)) {
                    $fitStop = 'refused'
                    $fitReason = ('the tail band search depth probe at depth {0} gave no line while its slice read holds {1} line(s) - a shape this search does not adjudicate, not measured' -f $fitK, @($fitPool).Count)
                } else {
                    $fitStop = 'refused'
                    $fitReason = ('the tail band search depth probe at depth {0} did not answer (killed at its bound or non-zero exit) - not measured' -f $fitK)
                }
            } elseif (@($fitPool).Count -eq 0 -and $fitConfirmOf -ne $fitK) {
                # AN EMPTY SLICE READ UNDER AN ANSWERING PROBE IS NOT YET A
                # QUIET WINDOW. The ceiling moves while the search runs
                # (measured: 6287 silent at probe 3, answering from 6325 on
                # at probe 7 of the same tick). A depth above the ceiling
                # answers NOTHING to the slice read and has stepped below it
                # by the time the probe runs: the pair then reads "covered,
                # empty" - the shape of a quiet window - for a window nobody
                # read. So the pair is read ONCE MORE at the same depth, in
                # the contract's order: the probe that just answered puts
                # the depth under a ceiling that only grows, so the second
                # slice read is a true read, and the probe after it says
                # whether the set still spans.
                $fitConfirmOf = $fitK
                $fitCandidate = $fitK
            } else {
                $fitTs = [string]$fitOldestAnswer.FirstTs
                $kFit = ConvertTo-Rfc3339NanoKey -Value $fitTs
                $kFitOldest = $null
                if ($fitOldest -ne '') { $kFitOldest = ConvertTo-Rfc3339NanoKey -Value $fitOldest }
                if ($null -ne $kFit -and $null -ne $kFitOldest -and [string]::CompareOrdinal($kFit, $kFitOldest) -gt 0) {
                    # REGRESSED: a deeper read that reaches LESS far back
                    # answers from a smaller set. Reported, never used.
                    $fitStop = 'refused'
                    $degenerateDepths = @($degenerateDepths) + @($fitK)
                    $fitReason = ('the tail band search depth {0} answers from a smaller set: its oldest line {1} is NEWER than the {2} of the shallower depth {3} - not measured' -f $fitK, $fitTs, $fitOldest, $fitLo)
                } else {
                    $fitLo = $fitK
                    $fitDepth = $fitK
                    $fitOldest = $fitTs
                    $fitSpan = Test-DockerRungSpans -TailOldest $fitOldestAnswer -SinceUtc $sinceUtc
                    if ($fitSpan.Spans) { $fitted = @{ Depth = $fitK; Pool = $fitPool; SliceOk = $fitSliceOk; OldestTs = $fitTs } }
                }
            }
        }
        if ($null -ne $fitted) {
            $fitProbe = @{ Ok = $true; FirstTs = [string]$fitted.OldestTs; Depth = [int]$fitted.Depth; Code = 0 }
            $fitVerdict = Test-DockerFittedRungSpan -WindowLines $pool -SliceOk ([bool]$fitted.SliceOk) -SliceLines $fitted.Pool -TailOldest $fitProbe -SinceUtc $sinceUtc -UntilUtc $untilUtc -WindowIndex $windowIndex
            if ($fitVerdict.Verdict -eq 'closed') {
                # Door 2's read IS the window: the pool it replaces feeds the
                # sink's allowlist like any window read.
                $pool = @($fitted.Pool)
                # The pool is the fitted read now: the window's index does
                # not describe it any more.
                $windowIndex = $null
                $spanDepth = [int]$fitted.Depth
                $door2Depth = [int]$fitted.Depth
                $door2StartUtc = [string]$fitVerdict.OldestTs
                $tailDepth = [int]$fitted.Depth
                $closure = 'closed-by-tail-span-read'
                $ladderSettled = $true
                if ([bool]$fitVerdict.Silent) { $coherence = @{ Verdict = 'coherent-silent'; Reason = [string]$fitVerdict.Reason } }
                else { $coherence = @{ Verdict = 'coherent'; Reason = [string]$fitVerdict.Reason } }
            } elseif ($fitVerdict.Verdict -eq 'doors-disagree') {
                $coherence = @{ Verdict = 'doors-disagree'; Reason = [string]$fitVerdict.Reason }
                $door1StopUtc = $windowLastTs
                $door2StartUtc = [string]$fitVerdict.OldestTs
                $door2Depth = [int]$fitted.Depth
                $spanDepth = [int]$fitted.Depth
                $ladderSettled = $true
            } else {
                $coherence = @{ Verdict = 'untested'; Reason = [string]$fitVerdict.Reason }
                $probeRefused = $true
            }
        } elseif ($fitStop -ne '') {
            $coherence = @{ Verdict = 'untested'; Reason = $fitReason }
            $probeRefused = $true
        }
        # The search's own account, on EVERY outcome (#1763, criterion c): the
        # depth whose read served (0 = none spanned), the deepest answering
        # depth, the shallowest SILENT depth read, what it cost, what stopped
        # it (none = the band was narrowed to nothing left to ask).
        $fitServed = 0
        if ($null -ne $fitted) { $fitServed = [int]$fitted.Depth }
        $fitStopText = $fitStop
        if ($fitStopText -eq '') { $fitStopText = 'none' }
        Write-Output (Format-CollectorStepLine -Step 'docker-logs-tail-fit-result' -ElapsedSec (Get-CollectorElapsedSec) -Detail (('served={0} deepest-answering={1} ceiling={2} probes={3} stop={4}' -f $fitServed, $fitDepth, $tailCeiling, $fitProbes, $fitStopText)))
    }
    $goWhole = $false
    if ($res.Ok -and -not $ladderSettled -and -not $probeRefused) {
        if ($windowEmpty) { $goWhole = [bool]$coherence['DepthProbeNeeded'] } else { $goWhole = ($coherence.Verdict -eq 'untested') }
    }
    if ($goWhole) {
        # No rung spans the window. The whole retained log says which: its
        # oldest line after the close = nothing at-or-before it exists, a
        # quiet slice (#1619 jump); at-or-before it = the slice sits deeper
        # than the ladder reads. For a non-empty window a K-set whose oldest
        # line IS the retained log's first line holds the whole log: the
        # deepest answering rung is then re-adjudicated as spanning.
        $tailDepth = 0
        $phaseMarks = @(Add-CollectorPhaseMark -Marks $phaseMarks -Phase 'whole-log' -ElapsedSec (Get-CollectorElapsedSec))
        $wholeBound = Get-CollectorCallBound -BudgetSec $BudgetSec -ElapsedSec (Get-CollectorElapsedSec) -CapSec $DockerTimeoutSec
        if ($wholeBound.Run) {
            Write-Output (Format-CollectorStepLine -Step 'docker-logs-tail-depth' -ElapsedSec (Get-CollectorElapsedSec) -Detail ('timeout={0}s depth=0 (whole retained log)' -f $wholeBound.TimeoutSec))
            $tailOldest = Get-DockerTailOldestLine -Container $Container -Depth 0 -TimeoutSec $wholeBound.TimeoutSec
            if ($windowEmpty) {
                $coherence = Test-DockerLogsEmptySlice -TailOldest $tailOldest -SliceProbe $null -SinceUtc $sinceUtc -UntilUtc $untilUtc
                try {
                    if ($coherence.Verdict -eq 'coherent-silent' -and [string]$coherence['RetainedStartUtc'] -ne '') { $closure = 'retained-log-start' }
                } catch { }
            } else {
                $wholeStart = ''
                try { if ($tailOldest.Ok) { $wholeStart = [string]$tailOldest.FirstTs } } catch { $wholeStart = '' }
                if ($wholeStart -eq '') {
                    $coherence = @{ Verdict = 'untested'; Reason = ('the whole-log depth probe did not answer ({0}) - not measured' -f [string]$tailOldest.Reason) }
                    $probeRefused = $true
                } else {
                    $coherence['RetainedStartUtc'] = $wholeStart
                    if ($null -ne $lastAnswer) {
                        $rungProbe = @{ Ok = $true; FirstTs = [string]$lastAnswer.OldestTs }
                        $span = Test-DockerWindowTailSpan -WindowLines $pool -SliceOk ([bool]$lastAnswer.SliceOk) -SliceLines $lastAnswer.Pool -TailOldest $rungProbe -SinceUtc $sinceUtc -RetainedStartUtc $wholeStart -WindowIndex $windowIndex
                        if ($span.Verdict -eq 'doors-disagree') {
                            $coherence = @{ Verdict = 'doors-disagree'; Reason = [string]$span.Reason }
                            $door1StopUtc = [string]$span.Door1StopUtc
                            $door2StartUtc = [string]$span.Door2StartUtc
                            $door2Depth = [int]$lastAnswer.Depth
                            $ladderSettled = $true
                        } elseif ($span.Verdict -eq 'closed') {
                            $coherence = @{ Verdict = 'coherent'; Reason = [string]$span.Reason }
                            $closure = 'closed-by-tail-span-read'
                            $spanDepth = [int]$lastAnswer.Depth
                            $door2Depth = [int]$lastAnswer.Depth
                            $door2StartUtc = [string]$span.Door2StartUtc
                            $ladderSettled = $true
                        } else {
                            $coherence = @{ Verdict = 'untested'; Reason = [string]$span.Reason }
                        }
                    }
                }
            }
        } else {
            $budgetExhausted = $true
            Write-Output (Format-CollectorStepLine -Step 'docker-logs-tail-depth' -ElapsedSec (Get-CollectorElapsedSec) -Detail 'depth=0 skipped: budget exhausted')
            $coherence = @{ Verdict = 'untested'; Reason = 'budget exhausted before the whole-log depth probe' }
            $probeRefused = $true
        }
    }
    # #1785: the stale half. No read in hand SPANS the window (the rungs that
    # answered started inside it, the band search fitted nothing, the whole
    # retained log answered nothing): the evidence of the rung that read
    # lines door 1 lacks stands. The tick is held, loud - never a closure,
    # never a bare 'untested'. A refused probe keeps its own verdict.
    if ($res.Ok -and -not $probeRefused -and $null -ne $staleEvidence -and -not $ladderSettled -and $closure -eq '' -and $coherence.Verdict -eq 'untested') {
        $coherence = @{ Verdict = 'stale'; Reason = [string]$staleEvidence.Reason }
        $door1StopUtc = [string]$staleEvidence.Door1StopUtc
        $door2StartUtc = [string]$staleEvidence.Door2StartUtc
        $door2Depth = [int]$staleEvidence.Depth
        $tailDepth = [int]$staleEvidence.Depth
    }
}
$phaseMarks = @(Add-CollectorPhaseMark -Marks $phaseMarks -Phase 'attribution' -ElapsedSec (Get-CollectorElapsedSec))
# $retainedStartUtc: set here, BEFORE its first reader (#1701 review, fix
# item 6 - it used to be read at the T1 naming, lines before it was defined,
# and `$null -ne ''` labelled every silent closure `retained-log-start`).
$retainedStartUtc = ''
try { if ($coherence.ContainsKey('RetainedStartUtc')) { $retainedStartUtc = [string]$coherence['RetainedStartUtc'] } } catch { $retainedStartUtc = '' }



# SPLIT FIRST, ALLOWLIST SECOND — both are pure functions from the module:
# the split drops docker's own non-prefixed noise, the allowlist drops
# everything that is not a [Failover] line (request lines, body previews,
# Authorization-looking strings: counted, never written).
# PIPELINE, not `+=`: a catch-up window (long collector gap) hauls tens of
# thousands of lines, and array-append in a loop is quadratic — the 400-min
# first-run window wedged past 120 s on exactly that (measured 05/10).
Write-Output (Format-CollectorStepLine -Step 'parse' -ElapsedSec (Get-CollectorElapsedSec) -Detail ('lines={0} coherence={1}' -f $pool.Count, $coherence.Verdict))
$phaseMarks = @(Add-CollectorPhaseMark -Marks $phaseMarks -Phase 'parse' -ElapsedSec (Get-CollectorElapsedSec))
$parsed = @($pool | ForEach-Object { ConvertFrom-DockerLogLine -Line $_ } | Where-Object { $null -ne $_ })
$sel = Select-FailoverLines -Events $parsed
$failover = @($sel.Kept)

$seen = @()
if ($null -ne $state) {
    try { $seen = @($state.Seen) } catch { $seen = @() }
}
$new = Select-NewFailoverLines -Events $failover -Seen $seen -SeenCap $SeenCap

$instanceId = $null
# A health probe SKIPPED for budget is not an observation: the state keeps the
# previous instanceId instead of overwriting it with '' (which would disarm
# InstanceChanged on the next tick, the #422 failure shape).
$healthSkipped = $false
if (-not [string]::IsNullOrWhiteSpace($HealthUrl)) {
    $healthBound = Get-CollectorCallBound -BudgetSec $BudgetSec -ElapsedSec (Get-CollectorElapsedSec) -CapSec 5
    if ($healthBound.Run) {
        Write-Output (Format-CollectorStepLine -Step 'health' -ElapsedSec (Get-CollectorElapsedSec) -Detail ('timeout={0}s' -f $healthBound.TimeoutSec))
        $phaseMarks = @(Add-CollectorPhaseMark -Marks $phaseMarks -Phase 'health' -ElapsedSec (Get-CollectorElapsedSec))
        $instanceId = Get-InstanceId -TimeoutSec $healthBound.TimeoutSec
    } else {
        $budgetExhausted = $true
        $healthSkipped = $true
        Write-Output (Format-CollectorStepLine -Step 'health' -ElapsedSec (Get-CollectorElapsedSec) -Detail 'skipped: budget exhausted')
    }
}
$prevInstance = ''
if ($null -ne $state) { try { $prevInstance = [string]$state.InstanceId } catch { $prevInstance = '' } }
$instanceChanged = ($null -ne $instanceId -and $prevInstance -ne '' -and $instanceId -ne $prevInstance)
# #1771 (N8): the id the STATE carries forward. A probe that RAN and answered
# nothing is as little an observation as one skipped for budget (measured
# po-2024, 16/12: one unreachable /health at 11:30:02Z wrote '' over the
# remembered id, and the tick that followed compared the new id with that
# empty string - the host's reboot was flagged by no tick). The record keeps
# the probe's own reading ('' on that tick); the state keeps what it knew.
$instanceKept = "$instanceId"
if ($healthSkipped -or [string]::IsNullOrEmpty("$instanceId")) { $instanceKept = $prevInstance }

# #782: on the tick that discovers a NEW instanceId, read the container's
# StartedAt (host clock — one bounded docker inspect) and attribute each kept
# line to the instance that was LIVE when the LINE was written; a stable tick
# needs no split (the collect-time id is then each line's id). A read failure
# (docker unreachable, inspect refused) degrades the attribution to
# ''/'unattributed' — never a guess — and costs nothing to collection itself.
#
# #1701 THE BOOT BOUNDARY OUTLIVES THE TICK THAT SAW IT (criterion vii;
# review 15/12, blocking item 5). A life change seen inside a window that
# stayed NOT MEASURED is PENDING until that window is measured or left: the
# next tick would otherwise compare the instance with the one the tick that
# saw the change recorded, read `instanceChanged = false`, and close the
# same held window on door 1 alone. The pending start is read back from the
# state; it counts only while it lies inside the window being read. A
# pending change whose start could not be read asks for it again.
$pendingBoot = $null
if ($null -ne $state) { try { $pendingBoot = $state.PendingBoot } catch { $pendingBoot = $null } }
if ($null -eq $pendingBoot -or $pendingBoot -is [string]) { $pendingBoot = $null }
$bootPendingStart = ''
if ($null -ne $pendingBoot) {
    $pendingRead = $null
    try { $pendingRead = ConvertTo-DockerSinceInstant -Value ([string]$pendingBoot.StartedAtUtc) } catch { $pendingRead = $null }
    if ($null -ne $pendingRead -and "$pendingRead" -ne '') { $bootPendingStart = [string]$pendingRead }
}
$bootSeen = ($instanceChanged -or $null -ne $pendingBoot)
$bootWanted = ($instanceChanged -or ($null -ne $pendingBoot -and $bootPendingStart -eq ''))
$inspectWhy = 'instance changed'
if (-not $instanceChanged) { $inspectWhy = 'pending boot: start not read yet' }
$startedAtUtc = ''
$inspectBound = $null
if ($bootWanted) {
    $inspectBound = Get-CollectorCallBound -BudgetSec $BudgetSec -ElapsedSec (Get-CollectorElapsedSec) -CapSec $DockerTimeoutSec
    if ($inspectBound.Run) {
        Write-Output (Format-CollectorStepLine -Step 'docker-inspect' -ElapsedSec (Get-CollectorElapsedSec) -Detail ('timeout={0}s ({1})' -f $inspectBound.TimeoutSec, $inspectWhy))
    } else {
        # Attribution degrades to ''/'unattributed', exactly as on an
        # unreadable StartedAt -- the lines are still written.
        $budgetExhausted = $true
        Write-Output (Format-CollectorStepLine -Step 'docker-inspect' -ElapsedSec (Get-CollectorElapsedSec) -Detail ('skipped: budget exhausted ({0})' -f $inspectWhy))
    }
}
if ($bootWanted -and $inspectBound.Run) {
    $phaseMarks = @(Add-CollectorPhaseMark -Marks $phaseMarks -Phase 'inspect' -ElapsedSec (Get-CollectorElapsedSec))
    $ins = Invoke-DockerEventsBounded -DockerArgs @('inspect', '--format', '{{.State.StartedAt}}', $Container) -TimeoutSec $inspectBound.TimeoutSec
    if ($ins.Ok) {
        $first = @($ins.Lines | Where-Object { $_ })[0]
        if ($null -ne $first) { $startedAtUtc = ([string]$first).Trim() }
    }
}
# The life change this tick knows about: the one it just saw (its start is
# $startedAtUtc, which the record and the #782 attribution keep), else the
# pending one. It matters only while its start lies INSIDE the window.
$bootKnownStart = $bootPendingStart
if ($instanceChanged) {
    $bootKnownStart = $startedAtUtc
} elseif ($null -ne $pendingBoot) {
    # A pending change whose start no tick has read yet: the inspect that
    # just answered is the first reading of it. A pending start already known
    # stays the boundary (no change was seen on this tick).
    if ($bootKnownStart -eq '') { $bootKnownStart = $startedAtUtc }
    $startedAtUtc = ''
} else {
    $startedAtUtc = ''
}
$bootBoundaryUtc = ''
$bootStartUnknown = ($bootSeen -and $bootKnownStart -eq '')
if ($bootKnownStart -ne '') {
    $kBoot = ConvertTo-Rfc3339NanoKey -Value $bootKnownStart
    if ($null -ne $kBoot -and $null -ne $kSinceWin -and $null -ne $kUntilWin -and [string]::CompareOrdinal($kBoot, $kSinceWin) -ge 0 -and [string]::CompareOrdinal($kBoot, $kUntilWin) -lt 0) { $bootBoundaryUtc = $bootKnownStart }
}
# #1771 (N3): a change whose start lies AHEAD of the window being read (at or
# after its end) is judged by no reading this tick holds: a backlog still
# closing windows the previous life wrote, or the seconds between a window's
# close and the /health call. It is neither inside the window nor left behind
# - it stays PENDING (PendingBoot below) until a window that holds it is read,
# where the criterion-vii judgement runs, or a MEASURED closure takes the
# watermark past it.
$bootAhead = $false
if ($bootKnownStart -ne '' -and $null -ne $kBoot -and $null -ne $kUntilWin -and [string]::CompareOrdinal($kBoot, $kUntilWin) -ge 0) { $bootAhead = $true }

# THE LAST WORD WHEN NO RUNG SPANNED THE WINDOW (#1701, criteria i and ii).
# `deeper than the ladder` is not a verdict: ai-01 sat on it for 323 ticks
# while the 01/12 slice was a genuine 73-minute silence one forward read can
# prove, and po-2024 sat on it since 14/12 22:31Z on a real hole. A window no
# door-2 rung spanned closes only by door 1's ONE forward read that reaches
# BOTH sides of the slice - a line at-or-before --since and its next line
# at-or-after --until, from ONE read - cross-checked by door 2: its reach
# start (T2), and its own reading of that bracket when T2 lies inside it. A
# hole is NAMED, never crossed (criterion iv: no operator jump in this
# collector - the watermark holds until a read proves the range, and only an
# operator's recreate turns it into the #1619 case).
# A tick whose probe was REFUSED (slice read killed, depth probe wedged) is
# already a hold with its own reason: it is NOT adjudicated here.
$proofB = ($res.Ok -and -not $ladderSettled -and -not $probeRefused -and $tailDepth -ge 0 -and $coherence.Verdict -eq 'untested')
# Every reading of the tick the boot test may search (arrays of lines).
$bootReadings = @($door2Lines)
# #1816 AC2: the reconciliation probes (reach walk, bracket reads, the last
# word) open here, whether or not any of them is issued this tick.
$phaseMarks = @(Add-CollectorPhaseMark -Marks $phaseMarks -Phase 'probes' -ElapsedSec (Get-CollectorElapsedSec))
if ($res.Ok -and $proofB) {
    # 1. DOOR 2'S REACH (T2): the probes deeper than the deepest answering
    # ladder rung. The reach only ever moves BACKWARD. A probe that answers
    # nothing, or whose oldest line is NEWER than the reach so far (a
    # regressing rung: it answers from a smaller set), is reported in
    # DegenerateDepths and ends the walk - never silently dropped, never used
    # (review 15/12, blocking item 4).
    $reach = Get-DockerTailReachStart -Rungs $reachRungs
    foreach ($reachDepth in @($ReachDepths)) {
        if ([int]$reach.Depth -gt 0 -and [int]$reachDepth -le [int]$reach.Depth) { continue }
        $phaseMarks = @(Add-CollectorPhaseMark -Marks $phaseMarks -Phase ('reach@{0}' -f $reachDepth) -ElapsedSec (Get-CollectorElapsedSec))
        $reachBound = Get-CollectorCallBound -BudgetSec $BudgetSec -ElapsedSec (Get-CollectorElapsedSec) -CapSec $DockerTimeoutSec
        if (-not $reachBound.Run) {
            $budgetExhausted = $true
            Write-Output (Format-CollectorStepLine -Step 'docker-logs-tail-reach' -ElapsedSec (Get-CollectorElapsedSec) -Detail ('depth={0} skipped: budget exhausted' -f $reachDepth))
            break
        }
        Write-Output (Format-CollectorStepLine -Step 'docker-logs-tail-reach' -ElapsedSec (Get-CollectorElapsedSec) -Detail ('timeout={0}s depth={1}' -f $reachBound.TimeoutSec, $reachDepth))
        $reachOldest = Get-DockerTailOldestLine -Container $Container -Depth $reachDepth -TimeoutSec $reachBound.TimeoutSec
        $reachTs = ''
        try { if ($reachOldest.Ok) { $reachTs = [string]$reachOldest.FirstTs } } catch { $reachTs = '' }
        $prevStart = [string]$reach.StartUtc
        $reachRungs = @($reachRungs) + @(@{ Depth = $reachDepth; OldestTs = $reachTs })
        $reach = Get-DockerTailReachStart -Rungs $reachRungs
        if ([int]$reach.Depth -ne [int]$reachDepth) {
            $why = 'answered nothing: the reach is what the rungs before it saw'
            $rejected = $true
            if ($reachTs -ne '') {
                $kNewR = ConvertTo-Rfc3339NanoKey -Value $reachTs
                $kPrevR = $null
                if ($prevStart -ne '') { $kPrevR = ConvertTo-Rfc3339NanoKey -Value $prevStart }
                if ($null -ne $kNewR -and $null -ne $kPrevR -and [string]::CompareOrdinal($kNewR, $kPrevR) -gt 0) {
                    $why = ('regressed: its oldest line {0} is NEWER than the reach {1} - rejected' -f $reachTs, $prevStart)
                } else {
                    $why = 'not trusted: a shallower rung of the ladder answers nothing, so nothing deeper is read'
                    $rejected = $false
                }
            }
            if ($rejected) { $degenerateDepths = @($degenerateDepths) + @($reachDepth) }
            Write-Output (Format-CollectorStepLine -Step 'docker-logs-tail-reach' -ElapsedSec (Get-CollectorElapsedSec) -Detail ('depth={0} {1}' -f $reachDepth, $why))
            break
        }
    }
    $door2StartUtc = [string]$reach.StartUtc
    $door2Depth = [int]$reach.Depth
    $reachRejectedDepth = [int]$reach.RejectedDepth

    # 2. DOOR 1'S ONE FORWARD READ. It must reach BOTH sides of the slice: a
    # line at-or-before --since (X) and its next line at-or-after --until (Y).
    # Bounded reads, widening 1 h -> 1 d -> 32 d -> the whole retained log on
    # each side of the window; the first read that holds both sides answers.
    # The search no longer stops at 32 days (review 15/12): a read that holds
    # no line at-or-before --since at the widest width says so, and the
    # window is NOT MEASURED - never `doors-disagree` on an empty answer.
    # ARGV ORDER (the shim dispatches on it): logs <c> --timestamps --since A
    # --until B.
    $spanOk = $false
    $spanPool = @()
    $bracket = $null
    # The upper bound of the LAST forward read (#1701 review round 2): door 2's
    # newest line may lie beyond it, and a line door 1 was never asked about is
    # not a line door 1 lacks.
    $spanUntilUtc = ''
    $kRetainedStart = $null
    if ($retainedStartUtc -ne '') { $kRetainedStart = ConvertTo-Rfc3339NanoKey -Value $retainedStartUtc }
    $kTailNewest = $null
    if ($tailNewestTs -ne '') { $kTailNewest = ConvertTo-Rfc3339NanoKey -Value $tailNewestTs }
    $untilDt = $null
    try { $untilDt = [datetime]::Parse($untilUtc, $Invariant, ([System.Globalization.DateTimeStyles]::AssumeUniversal -bor [System.Globalization.DateTimeStyles]::AdjustToUniversal)) } catch { $untilDt = $null }
    $sinceDt = $null
    try { $sinceDt = [datetime]::Parse($sinceUtc, $Invariant, ([System.Globalization.DateTimeStyles]::AssumeUniversal -bor [System.Globalization.DateTimeStyles]::AdjustToUniversal)) } catch { $sinceDt = $null }
    if ($null -ne $untilDt -and $null -ne $sinceDt) {
        foreach ($spanMin in @(60, 1440, 43200, 5256000)) {
            $probeSince = $sinceDt.AddMinutes(-1 * $spanMin).ToString('yyyy-MM-ddTHH:mm:ss.fffZ', $Invariant)
            $probeUntil = $untilDt.AddMinutes($spanMin).ToString('yyyy-MM-ddTHH:mm:ss.fffZ', $Invariant)
            $phaseMarks = @(Add-CollectorPhaseMark -Marks $phaseMarks -Phase ('since-after@{0}' -f $spanMin) -ElapsedSec (Get-CollectorElapsedSec))
            $afterBound = Get-CollectorCallBound -BudgetSec $BudgetSec -ElapsedSec (Get-CollectorElapsedSec) -CapSec $DockerTimeoutSec
            if (-not $afterBound.Run) {
                $budgetExhausted = $true
                $spanOk = $false
                Write-Output (Format-CollectorStepLine -Step 'docker-logs-since-after' -ElapsedSec (Get-CollectorElapsedSec) -Detail ('span={0}m skipped: budget exhausted' -f $spanMin))
                break
            }
            Write-Output (Format-CollectorStepLine -Step 'docker-logs-since-after' -ElapsedSec (Get-CollectorElapsedSec) -Detail ('timeout={0}s span={1}m' -f $afterBound.TimeoutSec, $spanMin))
            $afterProbe = Invoke-DockerEventsBounded -DockerArgs @('logs', $Container, '--timestamps', '--since', $probeSince, '--until', $probeUntil) -TimeoutSec $afterBound.TimeoutSec
            if (-not ([bool]$afterProbe.Exited -and [int]$afterProbe.Code -eq 0)) { $spanOk = $false; break }
            $afterPool = @(Merge-CollectorProbePool -Probe $afterProbe)
            $spanOk = $true
            $spanPool = $afterPool
            $spanUntilUtc = $probeUntil
            $bracket = Get-DockerSpanBracket -WindowLines $pool -SpanLines $afterPool -SinceUtc $sinceUtc -UntilUtc $untilUtc -TailNewestTs $tailNewestTs -TailNewestText $tailNewestText
            # WHEN TO READ WIDER. The left side is settled once the read holds
            # a line at-or-before --since, or the retained log is known to
            # start inside the window (its first line IS that side). The right
            # side is settled once the read holds a line at-or-after --until;
            # when it holds none, the read is widened ONLY while door 2 says
            # the log goes past what door 1 just read (its newest line lies
            # at-or-after this read's upper bound) - never to the whole
            # retained log for a log that both doors say has ended. The widest
            # width always stops the loop.
            $leftSettled = ([bool]$bracket.HasBefore -or ($null -ne $kRetainedStart -and [string]::CompareOrdinal($kRetainedStart, $kSinceWin) -ge 0))
            $door2Beyond = ($null -ne $kTailNewest -and $null -ne (ConvertTo-Rfc3339NanoKey -Value $probeUntil) -and [string]::CompareOrdinal($kTailNewest, (ConvertTo-Rfc3339NanoKey -Value $probeUntil)) -ge 0)
            if ($leftSettled -and ([bool]$bracket.HasAfter -or -not $door2Beyond -or $spanMin -eq 5256000)) { break }
        }
    }

    # 2b. THE REACH FIT (#1701 review 16/12, blocking B1). Rule 7 is about
    # to close on the word of the deepest rung, and a deeper rung on a
    # damaged log answers from a SMALLER set (measured ai-01: the live file
    # only above K about 370000, 76 862 lines; its first line is older than
    # the shallower rungs' so nothing in the ladder names it, and it is also
    # the forward read's after-line). The newest-K sets of a healthy tail
    # are nested: a depth between a shallower answering rung (Lo, strictly
    # newer than the reach's T2) and the reach (Hi, T2) answers the reach's
    # line or a NEWER one - one that answers OLDER is an island whose
    # newest-K set reaches further back than the reach rung's own. The reach
    # is then re-measured: Reach/ReachTs = the island's edge (the deepest
    # depth that still answers older), the rung that was the reach and every
    # climb probe that left the island are reported degenerate, and the
    # cross-read below runs at the re-measured reach. No island (healthy
    # tail) leaves the reach untouched and the closure stands. A search that
    # could not CONCLUDE is NOT MEASURED, never "no island": a probe that
    # answered nothing between two answering depths is the tail path
    # answering LESS as the depth grew (criterion iii), and a cap or the
    # budget coming before a verdict leaves the nesting unproven. That holds
    # for a probe of the CONFIRM phase too (#1771 N7, ai-01's probe R4b: two
    # silent candidates above the boundary used to halve on to no-island).
    $retainedInsideFit = $false
    if ($retainedStartUtc -ne '') {
        $kRetFit = ConvertTo-Rfc3339NanoKey -Value $retainedStartUtc
        if ($null -ne $kRetFit -and $null -ne $kSinceWin -and $null -ne $kUntilWin -and [string]::CompareOrdinal($kRetFit, $kSinceWin) -ge 0 -and [string]::CompareOrdinal($kRetFit, $kUntilWin) -lt 0) { $retainedInsideFit = $true }
    }
    $reachFitWant = Test-DockerReachFitWanted -Rungs $reachRungs -ReachDepth $door2Depth -ReachStartUtc $door2StartUtc -SpanOk $spanOk -Bracket $bracket -RetainedInside $retainedInsideFit
    if ([bool]$reachFitWant.Wanted -and [int]$ReachFitMaxProbes -gt 0) {
        $reachFit = New-DockerReachFit -LoDepth ([int]$reachFitWant.LoDepth) -HiDepth ([int]$reachFitWant.HiDepth) -StartTs ([string]$door2StartUtc) -MaxProbes ([int]$ReachFitMaxProbes) -Confirm ([int]$ReachFitConfirm)
        while ([int]$reachFit.Next -gt 0) {
            $reachFitDepth = [long]$reachFit.Next
            $reachFitPhase = [string]$reachFit.Phase
            $reachFitProbeNo = [int]$reachFit.Probes + 1
            $phaseMarks = @(Add-CollectorPhaseMark -Marks $phaseMarks -Phase ('reach-fit@{0}' -f $reachFitDepth) -ElapsedSec (Get-CollectorElapsedSec))
            $reachFitBound = Get-CollectorCallBound -BudgetSec $BudgetSec -ElapsedSec (Get-CollectorElapsedSec) -CapSec $DockerTimeoutSec
            if (-not $reachFitBound.Run) {
                $budgetExhausted = $true
                $reachFitWhy = 'the tick budget was exhausted before the probe'
                Write-Output (Format-CollectorStepLine -Step 'docker-logs-tail-regress' -ElapsedSec (Get-CollectorElapsedSec) -Detail ('depth={0} skipped: budget exhausted' -f $reachFitDepth))
                $reachFit.Stop = 'budget'
                $reachFit.Next = [long]0
                break
            }
            $reachFitOldest = Get-DockerTailOldestLine -Container $Container -Depth ([int]$reachFitDepth) -TimeoutSec $reachFitBound.TimeoutSec
            $reachFitTs = ''
            $reachFitWhy = ''
            try {
                if ($reachFitOldest.Ok) { $reachFitTs = [string]$reachFitOldest.FirstTs }
                else { $reachFitWhy = [string]$reachFitOldest.Reason }
            } catch { $reachFitWhy = 'the probe result is unreadable' }
            $reachFitNote = ''
            if ($reachFitWhy -ne '') { $reachFitNote = ' why=' + $reachFitWhy }
            Write-Output (Format-CollectorStepLine -Step 'docker-logs-tail-regress' -ElapsedSec (Get-CollectorElapsedSec) -Detail (('timeout={0}s depth={1} phase={2} probe={3}/{4} band={5}..{6} oldest={7}' -f $reachFitBound.TimeoutSec, $reachFitDepth, $reachFitPhase, $reachFitProbeNo, [int]$ReachFitMaxProbes, [int]$reachFitWant.LoDepth, [int]$reachFitWant.HiDepth, $reachFitTs) + $reachFitNote))
            $reachFit = Step-DockerReachFit -Fit $reachFit -OldestTs $reachFitTs
            if ($reachFitWhy -ne '' -and ([string]$reachFit.Stop -eq 'no-answer' -or [string]$reachFit.Stop -eq 'confirm-no-answer')) { $reachFit.Stop = 'refused' }
        }
        Write-Output (Format-CollectorStepLine -Step 'docker-logs-tail-regress' -ElapsedSec (Get-CollectorElapsedSec) -Detail ('result={0} reach={1} probes={2}' -f [string]$reachFit.Stop, [long]$reachFit.Reach, [int]$reachFit.Probes))
        $reachFitProbes = [int]$reachFit.Probes
        $reachFitStop = [string]$reachFit.Stop
        if ([long]$reachFit.Reach -gt 0) {
            $door2Depth = [int]$reachFit.Reach
            $door2StartUtc = [string]$reachFit.ReachTs
            $reachRejectedDepth = [int]$reachFitWant.HiDepth
            if (@($degenerateDepths) -notcontains [int]$reachFitWant.HiDepth) { $degenerateDepths = @($degenerateDepths) + @([int]$reachFitWant.HiDepth) }
            foreach ($fitRejectedDepth in @($reachFit.Rejected)) {
                if (@($degenerateDepths) -notcontains [int]$fitRejectedDepth) { $degenerateDepths = @($degenerateDepths) + @([int]$fitRejectedDepth) }
            }
        }
        if ([long]$reachFit.Reach -le 0 -and [string]$reachFit.Stop -ne 'no-island') {
            $reachFitUnproven = $true
        }
    }
    if ($spanOk) { $bootReadings = @($bootReadings) + @(, @($spanPool)) }
    if ($null -ne $bracket) { $door1StopUtc = [string]$bracket.StopUtc }
    $bootNow = Test-DockerBootContradiction -InstanceChanged ($bootBoundaryUtc -ne '') -StartedAtUtc $bootBoundaryUtc -SinceUtc $sinceUtc -UntilUtc $untilUtc -WindowLines $pool -OtherLines $bootReadings -ReachStartUtc $door2StartUtc
    # T1: door 1's last line before the range it skipped - NAMING ONLY, never
    # load-bearing for the verdict. The forward read names it (its newest
    # line before the close); when that read did not complete, or the new
    # life's start was not read, backward probes do.
    # ARGV ORDER: logs <c> --timestamps --until B [--since A].
    $needsName = ((-not $spanOk) -or $bootNow.Contradiction) -and ($door1StopUtc -eq '')
    if ($needsName) {
        $nameEnd = $door2StartUtc
        if ($nameEnd -eq '') { $nameEnd = $tailNewestTs }
        $nameEndDt = $null
        if ($nameEnd -ne '') {
            try { $nameEndDt = [datetime]::Parse($nameEnd, $Invariant, ([System.Globalization.DateTimeStyles]::AssumeUniversal -bor [System.Globalization.DateTimeStyles]::AdjustToUniversal)) } catch { $nameEndDt = $null }
        }
        if ($null -ne $nameEndDt) {
            $retainedKey = ''
            if ($retainedStartUtc -ne '') { $retainedKey = ConvertTo-Rfc3339NanoKey -Value $retainedStartUtc }
            foreach ($spanMin in @(60, 1440, 46080, 0)) {
                $beforeSince = ''
                if ($spanMin -gt 0) {
                    $beforeSince = $nameEndDt.AddMinutes(-1 * $spanMin).ToString('yyyy-MM-ddTHH:mm:ss.fffZ', $Invariant)
                    $bk = ConvertTo-Rfc3339NanoKey -Value $beforeSince
                    # Do not probe below the retained log's own first line.
                    if ($null -ne $bk -and $retainedKey -ne '' -and [string]::CompareOrdinal($bk, $retainedKey) -le 0) { continue }
                }
                $phaseMarks = @(Add-CollectorPhaseMark -Marks $phaseMarks -Phase ('since-before@{0}m' -f $spanMin) -ElapsedSec (Get-CollectorElapsedSec))
                $beforeBound = Get-CollectorCallBound -BudgetSec $BudgetSec -ElapsedSec (Get-CollectorElapsedSec) -CapSec $DockerTimeoutSec
                if (-not $beforeBound.Run) {
                    $budgetExhausted = $true
                    Write-Output (Format-CollectorStepLine -Step 'docker-logs-since-before' -ElapsedSec (Get-CollectorElapsedSec) -Detail 'skipped: budget exhausted')
                    break
                }
                Write-Output (Format-CollectorStepLine -Step 'docker-logs-since-before' -ElapsedSec (Get-CollectorElapsedSec) -Detail ('timeout={0}s until={1} since={2}' -f $beforeBound.TimeoutSec, $nameEnd, $beforeSince))
                $beforeArgs = @('logs', $Container, '--timestamps', '--until', $nameEnd)
                if ($beforeSince -ne '') { $beforeArgs += @('--since', $beforeSince) }
                $beforeProbe = Invoke-DockerEventsBounded -DockerArgs $beforeArgs -TimeoutSec $beforeBound.TimeoutSec
                if (-not ([bool]$beforeProbe.Exited -and [int]$beforeProbe.Code -eq 0)) { break }
                $beforeExtent = Get-DockerLinesExtent -Lines (Merge-CollectorProbePool -Probe $beforeProbe)
                if ([int]$beforeExtent.Count -gt 0) { $door1StopUtc = [string]$beforeExtent.LastTs; break }
                if ($spanMin -eq 0) { break }
            }
        }
    }

    # 3. DOOR 2'S OWN READING OF THE BRACKET. When its reach start T2 lies
    # inside [X, Y) it reads lines there, and that reading is compared with
    # the forward read's. ARGV ORDER: logs <c> --tail K --until Y --since X
    # --timestamps.
    $bracketOk = $false
    $bracketPool = @()
    if ($spanOk -and -not $reachFitUnproven -and $null -ne $bracket -and $bracket.HasAfter -and $door2Depth -gt 0 -and $door2StartUtc -ne '') {
        $kT2b = ConvertTo-Rfc3339NanoKey -Value $door2StartUtc
        if ($null -ne $kT2b -and [string]::CompareOrdinal($kT2b, [string]$bracket.AfterKey) -lt 0) {
            $leftUtc = [string]$bracket.BeforeUtc
            if (-not $bracket.HasBefore) {
                $kRetB = $null
                if ($retainedStartUtc -ne '') { $kRetB = ConvertTo-Rfc3339NanoKey -Value $retainedStartUtc }
                if ($null -ne $kRetB -and [string]::CompareOrdinal($kRetB, $kSinceWin) -ge 0) { $leftUtc = $retainedStartUtc }
            }
            if ($leftUtc -ne '') {
                $phaseMarks = @(Add-CollectorPhaseMark -Marks $phaseMarks -Phase 'cross' -ElapsedSec (Get-CollectorElapsedSec))
                $crossBound = Get-CollectorCallBound -BudgetSec $BudgetSec -ElapsedSec (Get-CollectorElapsedSec) -CapSec $DockerTimeoutSec
                if ($crossBound.Run) {
                    Write-Output (Format-CollectorStepLine -Step 'docker-logs-tail-cross' -ElapsedSec (Get-CollectorElapsedSec) -Detail ('timeout={0}s depth={1} since={2} until={3}' -f $crossBound.TimeoutSec, $door2Depth, $leftUtc, [string]$bracket.AfterUtc))
                    $crossProbe = Invoke-DockerEventsBounded -DockerArgs @('logs', $Container, '--tail', "$door2Depth", '--until', [string]$bracket.AfterUtc, '--since', $leftUtc, '--timestamps') -TimeoutSec $crossBound.TimeoutSec
                    $bracketPool = @(Merge-CollectorProbePool -Probe $crossProbe)
                    $bracketOk = ([bool]$crossProbe.Exited -and [int]$crossProbe.Code -eq 0)
                    $crossReadLines = @($bracketPool).Count
                    if ($bracketOk) { $bootReadings = @($bootReadings) + @(, @($bracketPool)) }
                } else {
                    $budgetExhausted = $true
                    Write-Output (Format-CollectorStepLine -Step 'docker-logs-tail-cross' -ElapsedSec (Get-CollectorElapsedSec) -Detail ('depth={0} skipped: budget exhausted' -f $door2Depth))
                }
            }
        }
    }
    if ($reachFitUnproven) {
        # NOT MEASURED: the nesting of the tail path is unproven up to the
        # reach, so the closure the forward read was about to make (rule 7,
        # on the word of the deepest rung) is not adjudicated.
        $reachFitBecause = ''
        if ([string]$reachFitWhy -ne '') { $reachFitBecause = ' (' + [string]$reachFitWhy + ')' }
        $coherence = @{ Verdict = 'untested'; Reason = (('the reach fit stopped {0} at depth {1} without a verdict{2} - the tail path is not proven nested up to the reach of rung {3} - not measured' -f [string]$reachFitStop, $reachFitDepth, $reachFitBecause, [int]$reachFitWant.HiDepth)) }
        $closure = ''
    } else {
        $adjudicated = Test-DockerForwardSpan -WindowLines $pool -SinceUtc $sinceUtc -UntilUtc $untilUtc -TailNewestTs $tailNewestTs -TailNewestText $tailNewestText -ReachStartUtc $door2StartUtc -ReachDepth $door2Depth -Door2Lines $door2Lines -SpanOk $spanOk -SpanLines $spanPool -BracketOk $bracketOk -BracketLines $bracketPool -RetainedStartUtc $retainedStartUtc -BootContradiction ([bool]$bootNow.Contradiction) -StartedAtUtc $bootBoundaryUtc -Door1StopUtc $door1StopUtc -SpanUntilUtc $spanUntilUtc
        $coherence = $adjudicated
        $closure = [string]$adjudicated.Closure
        $door1StopUtc = [string]$adjudicated.Door1StopUtc
        $door2StartUtc = [string]$adjudicated.Door2StartUtc
    }
}
# THE LAST WORD ON A LIFE CHANGE (criterion vii). A closure that rests on
# door 1 alone cannot stand against a life change whose beginning no reading
# reached; it is judged once more here, over EVERY reading of the tick, with
# door 2's reach beside it: a reach start at-or-before the change, or a
# whole-retained-log read, means the new life's lines were read and it
# printed no [Failover] line - a fact, not a hole. The #1619 retained-log-start
# branch is a door-1-only closure too: it is judged like the others.
if (($coherence.Verdict -eq 'coherent' -or $coherence.Verdict -eq 'coherent-silent') -and $closure -ne '' -and ($bootBoundaryUtc -ne '' -or $bootStartUnknown) -and $closure -ne 'closed-by-tail-span-read') {
    if ($bootStartUnknown) {
        $coherence = @{ Verdict = 'boot-unread'; Reason = ('the instance changed but the container start was not read (docker inspect skipped or refused), and this closure rests on door 1 alone ({0}) - not measured' -f $closure) }
        $closure = ''
    } else {
        $bootWhole = ($closure -eq 'retained-log-start' -or $closure -eq 'closed-by-newest-line')
        $bootReach = $door2StartUtc
        if ($closure -eq 'retained-log-start') { $bootReach = $retainedStartUtc }
        $bootFinal = Test-DockerBootContradiction -InstanceChanged $true -StartedAtUtc $bootBoundaryUtc -SinceUtc $sinceUtc -UntilUtc $untilUtc -WindowLines $pool -OtherLines $bootReadings -ReachStartUtc $bootReach -Door2WholeLog $bootWhole
        if ($bootFinal.Contradiction) {
            $coherence = @{ Verdict = 'boot-unread'; Reason = $bootFinal.Reason }
            $closure = ''
        }
    }
}

$measured = $res.Ok -and ($coherence.Verdict -eq 'coherent' -or $coherence.Verdict -eq 'coherent-silent')

# #1701 (criterion vii): the life change this tick could not clear travels
# with the state while the window that holds it stays NOT MEASURED (review
# 15/12, blocking item 5). Dropped as soon as a window is measured.
# #1771 (N3): a start AHEAD of the window is carried on a MEASURED tick too
# (the two backlog windows of the pin close, each handing the change on); a
# start left behind by a measured closure still drops it. The id carried is
# the one the state keeps (N8), and the start is the one this tick knows.
$bootPendingOut = $null
if ($bootAhead -or (-not $measured -and ($bootBoundaryUtc -ne '' -or $bootStartUnknown))) {
    $bootPendingOut = @{ StartedAtUtc = $bootKnownStart; InstanceId = $instanceKept; SinceUtc = $sinceUtc }
}



# THE NEXT TICK'S SLICE (#1605), decided from what THIS tick managed. Pure
# decision in the module; the state carries it, so the behaviour is readable
# days later from the tick record (slice, next slice, reason, read seconds).
# The width of the window this read was GIVEN comes from the module as well
# (#1614): -1 (an unparsable bound) keeps the legacy halving rather than
# inventing a width here.
# #1796: `budget exhausted after a completed read` = the window read itself
# finished ($res.Ok: not refused, not killed) and the tick still ran out of
# budget before closing the window. A read that never ran ($res.Ok false) is
# not a width and must not shrink anything. The module acts on it only for a
# NOT MEASURED tick, and on the tick's own -BudgetExhausted only to block a
# growth: a measured tick that used its whole budget holds instead of growing.
# #1816 AC2: the last phase (the slice governor, the NDJSON sink, the
# watermark decision and this record's own construction) opens here and is
# closed by the tick's clock at the record.
$phaseMarks = @(Add-CollectorPhaseMark -Marks $phaseMarks -Phase 'post' -ElapsedSec (Get-CollectorElapsedSec))
$budgetExhaustedAfterRead = ($res.Ok -and $budgetExhausted)
# #1816: the LENGTH of the tick against the budget its calls share. The flag
# above is set only when a call was skipped; a tick can spend 96 of its 100 s
# in the tail ladder without skipping one, on a 1.0 s door-1 read that says
# "room". The governor needs both: the read against its bound, and the tick
# against its budget. Read on the collector's own clock, at the decision.
$nextSlice = Get-FailoverNextSlice -CurrentSlice $currentSlice -DefaultSlice $SliceMinutes -MinSlice $MinSliceMinutes -LogsKilled $logsKilled -Measured $measured -SliceSaturated $sliceSaturated -RoomToDouble $roomToDouble -BudgetExhausted $budgetExhausted -BudgetExhaustedAfterRead $budgetExhaustedAfterRead -TickElapsedSec (Get-CollectorElapsedSec) -TickBudgetSec $BudgetSec -EffectiveMinutes (Get-FailoverWindowMinutes -SinceUtc $sinceUtc -UntilUtc $untilUtc)
$logsReadText = $logsReadSec.ToString('0.0', $Invariant)

# NDJSON, one record per kept line: the LINE's own docker timestamp (not the
# collect instant), the line verbatim, the container name, and the
# instance-attribution pair (#782).
$written = 0
if ($measured -and $new.Kept.Count -gt 0) {
    $attr = @(Get-FailoverInstanceAttribution -Events $new.Kept -CurrentInstanceId "$instanceId" -PreviousInstanceId $prevInstance -InstanceChanged $instanceChanged -StartedAtUtc $startedAtUtc)
    $sb = New-Object System.Text.StringBuilder
    $i = 0
    foreach ($e in @($new.Kept)) {
        $rec = @{
            ts               = $e.Ts
            line             = $e.Rest
            container        = $Container
            instanceId       = [string]$attr[$i].Id
            instanceIdSource = [string]$attr[$i].Source
        }
        [void]$sb.AppendLine(($rec | ConvertTo-Json -Compress))
        $i++
    }
    try {
        # UTF8 no BOM — a BOM corrupts exactly the first record, and the first
        # record of a rotation is the one a reader is most likely to want.
        [System.IO.File]::AppendAllText($LogPath, $sb.ToString(), (New-Object System.Text.UTF8Encoding($false)))
        $written = @($new.Kept).Count
    } catch {
        Write-Output ("[failover-events] append failed: {0}" -f $_.Exception.Message)
        $written = 0
    }
}

# THE WATERMARK ADVANCES ONLY ON A MEASURED TICK (#1247). It used to key on
# the docker verdict alone ($res.Ok): an UNTESTED coherence probe (tail probe
# refused, killed at its bound, or skipped for budget) left $measured false --
# nothing written, ring not advanced -- while the watermark still moved to the
# window start, so the next tick never re-read that window. That contradicted
# the NOT MEASURED line below ("watermark held") and the probe's own contract
# ("an inconclusive probe holds the watermark"). Keying on $measured holds it
# in every not-measured case; 'stale' still wins with its own reason.
# The candidate is the window's CLOSE ($untilUtc), not its open instant
# (#1446): on an up-to-date tick both are the same instant, and on a backlog
# tick the watermark advances by exactly the slice that was read.
# #1619 b: WHEN THE SLICE IS OLDER THAN THE LOG, THE WATERMARK JUMPS TO THE
# LOG. The depth-0 answer above carries the retained log's first line, and
# only it does (Test-DockerLogsEmptySlice). The decision is the module's
# (Get-FailoverRetainedLogJump, behind the holds), the range that no read
# could ever have reached is written in the record, and the next tick reads
# the log from its own beginning instead of walking up to it for a day.
# ($retainedStartUtc is read where the ladder defines it, above - #1701 review,
# fix item 6.)
$watermark = Get-FailoverNextSince -InvocationOk $measured -WindowStartUtc $untilUtc -PreviousSinceUtc $sinceUtc -CoherenceVerdict $coherence.Verdict -RetainedStartUtc $retainedStartUtc -RetainedStartMarginSec $RetainedStartMarginSec
$skipFromUtc = ''
$skipToUtc = ''
if ($watermark.Reason -eq 'retained-log-start') {
    $skipFromUtc = [string]$watermark.SkippedFromUtc
    $skipToUtc = [string]$watermark.SkippedToUtc
}
$jumpNote = ''
$skipNote = ''
if (-not [string]::IsNullOrWhiteSpace($skipToUtc)) {
    $skipNote = ' skipped={0}..{1}' -f $skipFromUtc, $skipToUtc
    $jumpNote = ' watermark=retained-log-start' + $skipNote
}

# #1816 AC3: the deepest rung that ANSWERED this tick (0 = none did). Read
# from the list the ladder filled, never from a decision: the record carries
# it so the rungs that were read without closing the window can be weighed
# against the per-rung seconds of PhasesSec.
$answeredDepth = 0
foreach ($answeredRungDepth in $answeredRungs) {
    if ([int]$answeredRungDepth -gt $answeredDepth) { $answeredDepth = [int]$answeredRungDepth }
}

# #1816 AC2: ONE reading of the clock serves every phase figure of the
# record, taken here. ElapsedSec below is read a few microseconds later on
# the same clock, so no phase can exceed its tick's total.
$tickPhaseNow = Get-CollectorElapsedSec
$phaseDurations = Get-CollectorPhaseDurations -Marks $phaseMarks -TotalSec $tickPhaseNow
$record = [PSCustomObject]@{
    AtUtc            = $tickStart.ToString('yyyy-MM-ddTHH:mm:ss.fffZ', $Invariant)
    Ok               = $measured
    Reason           = $res.Reason
    Coherence        = $coherence.Verdict
    # The probe's own reason carries the tail-1 instant — the one number that
    # separates "stale segment served" from "quiet log" when reading this
    # record days later.
    CoherenceReason  = $coherence.Reason
    # #1454: the tail depth whose reads produced the coherence verdict.
    # -1 = the empty-slice ladder was not consulted (the window held lines,
    # the tail-1 line was before --since, or it lay INSIDE the slice: stale
    # on proof); 0 = the whole retained log adjudicated; K = that rung of
    # -TailDepths. With CoherenceReason it replays an empty-slice tick days
    # later: which depth, how far back it reached, what was decided.
    # #1701: how the window was closed, and the two reaches when the doors
    # disagree (T1 = where the time filter stopped, T2 = where the tail path
    # reaches back to; '' when no read named it). Instants and counts only -
    # never a log line's text: the allowlist sink rule covers this record too.
    Closure          = $closure
    Door1StopUtc     = $door1StopUtc
    Door2StartUtc    = $door2StartUtc
    Door2Depth       = $door2Depth
    DegenerateDepths = @($degenerateDepths)
    # The rung the reach walk REJECTED for answering from a smaller set (a
    # deeper read whose oldest line is newer than the reach so far), 0 = none.
    ReachRejectedDepth = $reachRejectedDepth
    # #1701 (B1): the reach-fit search - probes spent and how it ended
    # ('' = not asked, 'island*' = the reach was re-measured to Reach, see
    # Door2Depth, 'no-island'/'no-answer'/'cap'/'budget' = reach untouched;
    # 'refused' = a probe of ANY phase did not complete or answered nothing -
    # the module's 'no-answer' and 'confirm-no-answer' (#1771 N7), reach
    # untouched, the tick not measured).
    ReachFitProbes   = $reachFitProbes
    ReachFitStop     = $reachFitStop
    CrossReadLines   = $crossReadLines
    TailDepth        = $tailDepth
    # #1701: K of the rung whose newest-K set spanned the window (0 = none
    # did), and the life change the tick judged against its closures: the
    # start inside the window ('' = none inside, or not read), whether a
    # change was seen whose start could not be read, and whether it is
    # handed to the next tick.
    SpanDepth        = $spanDepth
    # #1816 AC3: the ladder rungs whose depth probe ANSWERED this tick, in
    # the order read, and the deepest of them (0 = none answered). A rung in
    # this list that is not the SpanDepth rung was read and did NOT close the
    # window: beside the per-rung entries of PhasesSec this is what the
    # rungs that cannot span cost, and what a rule could skip. Diagnostic
    # only: no decision of the tick reads it.
    AnsweredRungs    = @($answeredRungs)
    AnsweredDepth    = $answeredDepth
    # #1763: the tail path's answering band, when a rung was silent (0 = none
    # was met): the shallowest SILENT depth read this tick, the deepest
    # ANSWERING depth the band search read, how many candidates it probed,
    # and door 1's own line count (-1 = the ladder was not consulted; when a
    # fitted rung closed the window, LinesSeen is door 2's read and this is
    # what the time filter served).
    TailCeiling      = $tailCeiling
    FitDepth         = $fitDepth
    FitProbes        = $fitProbes
    # What stopped the band search: '' = nothing (narrowed to nothing left
    # to ask); 'budget' = a read no longer fit the tick's budget; 'refused' =
    # a read did not complete or answered a shape the search does not
    # adjudicate; 'not-run' = the search did not start this tick (the
    # ladder settled the window, was not consulted, or met no silent rung).
    # With SpanDepth > 0 the served read was measured BEFORE the stop and
    # stands; the ceiling is then coarser than the band.
    FitStop          = $fitStop
    Door1Lines       = $door1Lines
    SinceUtc         = $sinceUtc
    SinceSource      = $sinceSource
    # #1446: the close this tick asked for, and whether it was a slice of a
    # deeper backlog (true) or the window's own end (false). A run of
    # SliceSaturated=True records is a backlog being caught up, one tick at a
    # time — readable days later, when the burst itself is long over.
    UntilUtc         = $untilUtc
    SliceSaturated   = $sliceSaturated
    # #1807: the settle this tick closed its right edge with (seconds, 0 =
    # none). A seat reads the value it runs by VALUE, from its own history.
    SettleSeconds    = $SettleSeconds
    # #1605: the slice this tick asked for, the one the next tick will ask
    # for, why it moved, and how long the window read took. A run of
    # NextSliceMinutes < SliceMinutes is a degraded read being survived;
    # 'held-no-room-to-double' says the read is too slow to prove a double
    # fits; kills at the floor say the floor is too high.
    SliceMinutes     = $currentSlice
    NextSliceMinutes = $nextSlice.SliceMinutes
    NextSliceReason  = $nextSlice.Reason
    # #1619 a: the I/O priority the KERNEL read back for this process at
    # start, the one it started from, and the refusal when the raise was not
    # honoured ('' when it was, and when -IoPriority -1 skipped it). -1 =
    # not read. Days later, a run of IoPriority = 1 says the raise stopped
    # working, and every LogsReadSec beside it is a low-priority number.
    IoPriority       = $ioResult.After
    IoPriorityBefore = $ioResult.Before
    IoPriorityWarning = $ioResult.Warning
    # #1619 b: why the watermark moved as it did, and - for a jump to the
    # retained log's start - the range no read could ever have reached (''
    # otherwise). CoherenceReason beside it says where the log begins.
    WatermarkReason  = $watermark.Reason
    SkippedFromUtc   = $skipFromUtc
    SkippedToUtc     = $skipToUtc
    LogsReadSec      = [Math]::Round($logsReadSec, 1)
    LinesSeen        = $pool.Count
    FailoverLines    = $failover.Count
    # Dropped = allowlist refusals. Counted, never written: a number here says
    # "the filter worked", distinguishable from a simply quiet proxy.
    Dropped          = $sel.Dropped
    Written          = $written
    Skipped          = @($new.Skipped).Count
    InstanceId       = "$instanceId"
    InstanceChanged  = $instanceChanged
    # The StartedAt a change tick split its attribution on ('' when unreadable
    # or no change) — days later this is what separates a real boundary from a
    # degraded 'unattributed' tick.
    StartedAtUtc     = $startedAtUtc
    BootBoundaryUtc  = $bootBoundaryUtc
    BootStartUnknown = $bootStartUnknown
    BootPending      = ($null -ne $bootPendingOut)
    # #1247: what the tick cost and whether a call was skipped for budget --
    # read days later, this is what separates a slow tick from a wedged one.
    ElapsedSec       = [Math]::Round((Get-CollectorElapsedSec), 1)
    BudgetSec        = $BudgetSec
    BudgetExhausted  = $budgetExhausted
    # #1816 AC2: where the tick's seconds went. Diagnostic only: no decision
    # reads them. Each figure is the seconds of one phase of THIS tick,
    # rounded to 0.1 s; -1 = that phase never opened (NOT MEASURED, never a
    # zero). SetupSec = module import, state read, window arithmetic;
    # Door1Sec = the forward window read and its kill adjudication (LogsReadSec
    # times the call alone); TailProbeSec = the tail-1 coherence probe and
    # its scan; LadderSec = the tail path from the moment it is entered
    # (per-rung slice and depth reads, pure adjudication, band search,
    # whole-retained-log probe), -1 when it never was (a failed window read,
    # or a probe that did not ask for it); AfterLadderSec = everything up to
    # this record (attribution reads, split, /health, docker inspect,
    # reconciliation probes, governor, sink, watermark). The five partition
    # the tick where they are measured: their sum is ElapsedSec to within the
    # rounding. PhasesSec is the ORDERED table behind them, one entry per
    # boundary actually taken (rung-slice@100, rung-depth@100,
    # rung-judge@100, fit-*, reach@K, since-after@60m, ...): the entry that
    # names the costly call. The state write and the rotation come AFTER this
    # record and are not in it: they stay on the step trace ('state-write'
    # t=<s>s, the last line's t=).
    SetupSec        = Get-CollectorPhaseSeconds -Marks $phaseMarks -Phase 'setup' -TotalSec $tickPhaseNow
    Door1Sec        = Get-CollectorPhaseSeconds -Marks $phaseMarks -Phase 'door1' -TotalSec $tickPhaseNow
    TailProbeSec    = Get-CollectorPhaseSeconds -Marks $phaseMarks -Phase 'tail-probe' -TotalSec $tickPhaseNow
    LadderSec       = Get-CollectorPhaseSpan -Marks $phaseMarks -FromPhase 'ladder' -ToPhase 'attribution'
    AfterLadderSec  = Get-CollectorPhaseSpan -Marks $phaseMarks -FromPhase 'attribution' -TotalSec $tickPhaseNow
    PhasesSec       = $phaseDurations
}

$newState = Add-DockerEventsTickRecord -State $state -Record $record -HistoryCap $HistoryCap
$newState | Add-Member NoteProperty SinceUtc $watermark.SinceUtc -Force
$newState | Add-Member NoteProperty WatermarkReason $watermark.Reason -Force
# #1605: the slice the next tick starts from. It moves on a KILLED read (not
# on the other not-measured verdicts) and grows back only on a clean read
# that finished with room to spare; see Get-FailoverNextSlice.
$newState | Add-Member NoteProperty SliceMinutes $nextSlice.SliceMinutes -Force
# #1763: the tail path's answering band as this tick read it - a HINT for the
# next tick's band search (where to probe first), never a measurement: a
# depth is counted only when the tick that uses it read it. A tick that
# probed no rung (docker refused, budget, a verdict before the ladder)
# carries the previous hint over; one that probed a rung and met no silent
# depth clears the ceiling and keeps the deepest rung that answered as
# TailFitDepth - the band is gone (review 16/12, #1766 item 3).
$fitHint = 0
$ceilingHint = 0
if ($rungProbed) {
    $ceilingHint = $tailCeiling
    $fitHint = $fitDepth
    if ($null -ne $lastAnswer -and [int]$lastAnswer.Depth -gt $fitHint) { $fitHint = [int]$lastAnswer.Depth }
} elseif ($null -ne $state) { try { $fitHint = [int]$state.TailFitDepth; $ceilingHint = [int]$state.TailCeiling } catch { $fitHint = 0; $ceilingHint = 0 } }
$newState | Add-Member NoteProperty TailFitDepth $fitHint -Force
$newState | Add-Member NoteProperty TailCeiling $ceilingHint -Force
if ($null -ne $bootPendingOut) {
    $newState | Add-Member NoteProperty PendingBoot $bootPendingOut -Force
}
# The ring advances ONLY on a measured tick. Ingesting fingerprints from a
# window whose lines were never written (probe untested, stale segment, failed
# invocation) would make the re-read a skip on the next tick — the window
# swallowed exactly the way the CR of #357 forbids: a tick not measured costs
# one tick, a swallowed window costs the history.
if ($measured) {
    $newState | Add-Member NoteProperty Seen @($new.Seen) -Force
} else {
    $newState | Add-Member NoteProperty Seen @($seen | Where-Object { $null -ne $_ }) -Force
}
# The id the state keeps: the one this tick's probe answered, else - a probe
# skipped for budget, not configured, or one that ran and answered nothing -
# the one it remembered (#422 failure shape, #1771 N8).
$newState | Add-Member NoteProperty InstanceId $instanceKept -Force
Write-Output (Format-CollectorStepLine -Step 'state-write' -ElapsedSec (Get-CollectorElapsedSec) -Detail (('measured={0} watermark={1}' -f $measured, $watermark.Reason) + $skipNote))
Write-CollectorState -State $newState

# Rotation, same discipline as docker-events (size-based, newest N kept,
# sorted by the timestamp in the name — no filesystem date to trust).
if (Test-Path -LiteralPath $LogPath) {
    $bytes = 0
    try { $bytes = (Get-Item -LiteralPath $LogPath).Length } catch { $bytes = 0 }
    $plan = Get-DockerEventsRotationPlan -CurrentBytes $bytes -MaxBytes $MaxLogBytes -ExistingRotatedCount 0 -KeepRotated $KeepRotated
    if ($plan.Rotate) {
        $stamp = (Get-Date).ToUniversalTime().ToString('yyyyMMddTHHmmssZ', $Invariant)
        $target = Join-Path $ClaudishHome ("failover-events-{0}.log" -f $stamp)
        try {
            Move-Item -LiteralPath $LogPath -Destination $target -Force
            Write-Output ("[failover-events] rotated: {0} bytes -> {1}" -f $bytes, (Split-Path -Leaf $target))
            if ($KeepRotated -gt 0) {
                $rotated = @(Get-ChildItem -LiteralPath $ClaudishHome -Filter 'failover-events-*.log' -File -ErrorAction SilentlyContinue |
                    Sort-Object Name -Descending)
                if ($rotated.Count -gt $KeepRotated) {
                    foreach ($old in $rotated[$KeepRotated..($rotated.Count - 1)]) {
                        try { Remove-Item -LiteralPath $old.FullName -Force } catch { }
                    }
                }
            }
        } catch {
            Write-Output ("[failover-events] rotation failed: {0}" -f $_.Exception.Message)
        }
    }
}

if ($measured) {
    Write-Output ("[failover-events] ok since={0}({1}) lines={2} failover={3} dropped={4} written={5} skipped={6} instance={7} changed={8} coherence={9} -> next={10} t={11}s budget-exhausted={12} slice={13}m->{14}m read={15}s{16}" -f `
        $sinceUtc, $sinceSource, $pool.Count, $failover.Count, $sel.Dropped, $written, @($new.Skipped).Count, ("$instanceId").Substring(0, [Math]::Min(8, ("$instanceId").Length)), $instanceChanged, $coherence.Verdict, $watermark.SinceUtc, (Get-CollectorElapsedSec).ToString('0.0', $Invariant), $budgetExhausted, $currentSlice, $nextSlice.SliceMinutes, $logsReadText, $jumpNote)
    exit 0
}
# A failed invocation OR an incoherent window is NOT a measurement: the
# watermark was held, the window stays unread for the next tick, and the
# scheduler sees a non-zero exit. The stale-segment verdict is FATAL (never
# swallowed): a "measured" tick built on the previous rotation's segment is
# strictly worse than a held one — it certifies a window nobody read.
# #1763: the band's two edges close the line - the shallowest silent depth
# read this tick and the deepest answering depth of the search (0 = the
# search did not run).
Write-Output ("[failover-events] doors: coherence={0} door1-stop={1} door2-reach-start={2} door2-depth={3} degenerate={4} cross-lines={5} span-depth={6} closure={7} since={8} until={9} ceiling={10} fit-depth={11} fit-probes={12}" -f $coherence.Verdict, $door1StopUtc, $door2StartUtc, $door2Depth, (@($degenerateDepths) -join ','), $crossReadLines, $spanDepth, $closure, $sinceUtc, $untilUtc, $tailCeiling, $fitDepth, $fitProbes)
Write-Output ("[failover-events] NOT MEASURED — watermark held ({0}); coherence={1}; docker said: {2}; probe said: {3}; t={4}s budget-exhausted={5}; slice={6}m->{7}m read={8}s" -f $watermark.Reason, $coherence.Verdict, $res.Reason, $coherence.Reason, (Get-CollectorElapsedSec).ToString('0.0', $Invariant), $budgetExhausted, $currentSlice, $nextSlice.SliceMinutes, $logsReadText)
exit 1
