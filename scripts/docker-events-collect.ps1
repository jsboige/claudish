# Claudish docker-events collector — writes down container lifecycle events
# while they are happening, because `docker events` forgets them in ~35 min.
#
# WHY (jsboige/claudish#169). During the 2026-09-20 hub incident (5-6 restart
# windows 03:49Z→09:07Z plus a recreate at 09:13Z) nobody could attribute a
# single gesture: the daemon's ring buffer had evicted the `die` events with
# their exit codes, and RestartCount stayed 0 because the gestures were manual
# `compose up/start`, not the restart policy. The information existed while it
# was happening. This writes it to a file. Success criterion from the issue:
# the next unexplained restart window is attributable within one cycle, from a
# FILE, with no forensics archaeology.
#
# IT WRITES LIFECYCLE EVENTS ONLY, AND THAT IS A SECURITY PROPERTY, not a
# tidiness one (incident 2026-09-21, ai-01). The first version filtered on
# `type=container` alone — which admits `exec_create` and `exec_start`, whose
# Action field carries THE EXECUTED COMMAND LINE. Every Docker healthcheck that
# passes a secret as an argument was therefore copied in clear text into this
# persisted, rotated log, every 15 minutes, including containers belonging to
# other workspaces on the same host. Measured in a dry-run before installing:
# 328 events / 453 532 bytes in 8 seconds, 328 of 328 carrying a command line,
# and lifecycle events 0 of 328 — one missing filter made the collector capture
# everything it must never touch and nothing it exists for.
#
# Two layers, because they answer different questions. The daemon-side filter
# (Get-DockerEventsFilterArgs) means the bytes are never read; the sink guard
# (Select-LifecycleDockerEvents) means they are never written even on a daemon
# that honors the request differently, and it is testable with no docker at all.
# `exec_*` is refused unconditionally, above any allowlist.
#
# THERE IS NO ACTUATOR HERE, deliberately and by mandate. Collecting is not
# acting. A collector that "helpfully" restarts something on a suspicious event
# is how a remediation tore a host's Docker engine down on 2026-09-20 (#173):
# the teardown half was tested, the rebuild half never was. A static test in
# scripts/tests/claudish-docker-events.Tests.ps1 walks this file's AST and
# refuses any Restart-*/Stop-*/`docker stop|restart|kill`/-Verb RunAs.
#
# Install as the logged-on operator, no elevation (docker answers that account;
# the task runs while the operator is logged on, as Docker Desktop does). A
# 15-minute tick against a ring buffer of ~35 minutes:
#   schtasks /create /tn "ClaudishDockerEvents" /tr "powershell.exe -NoProfile -ExecutionPolicy Bypass -File D:\Dev\claudish\scripts\docker-events-collect.ps1" /sc minute /mo 15 /rl LIMITED /f
#   powershell.exe -NoProfile -ExecutionPolicy Bypass -File D:\Dev\claudish\scripts\Set-HiddenTaskLauncher.ps1 -TaskName ClaudishDockerEvents -LauncherDir C:\Users\<op>\.claudish -DryRun
# then the second line again without -DryRun: it hides the console window the
# task would otherwise flash at every tick. An existing SYSTEM registration is
# removed first, from an elevated shell:
#   schtasks /delete /tn "ClaudishDockerEvents" /f
# On a machine whose operator is not `jsboi`, append the home:
#   ... -File <path>\docker-events-collect.ps1 -ClaudishHome C:\Users\<op>\.claudish
#
# Outputs, both under <ClaudishHome>:
#   docker-events.log         append-only NDJSON, one docker event per line
#   docker-events-state.json  last tick + a bounded history of ticks
#
# The state file is what makes a DEAD collector distinguishable from a QUIET
# daemon: an empty log means nothing on its own (same trap as a grep -L over a
# zero-byte capture, which reads as a violation when it is an absence of data).
#
# A SILENT WINDOW IS NOT AUTOMATICALLY A QUIET ONE (#1399, measured 2026-12-03).
# "Silence is a measurement" holds for a healthy engine with nothing to say, and
# it was indistinguishable from an engine that held the CLI connection but could
# not stream its event log: the tick covering the hub's 17:55:47Z relaunch wrote
# `events=0 ok=True` and advanced the watermark past the restart. So a silent
# window is now cross-checked -- bounded `docker ps -aq` then
# `docker inspect -f '{{.Id}}{{println}}...{{.State.StartedAt}}...'` -- and a
# start inside the window flips the tick to Ok=false, verdict=unknown,
# reason=silent-window-but-container-restarted, holds the watermark, and names
# the hole in the state (`Holes`) and on stdout. An unanswered probe is
# `silent-window-engine-unresponsive`, never `quiet`. Each tick also records the
# engine identity (`docker info -f '{{.ID}}:{{.ServerVersion}}'`): a change
# means the daemon was REPLACED and the events it held are unrecoverable, which
# the journal says (`engine-replaced`) instead of implying. A window wider than
# 1.5x the cadence is flagged `Gap` (the tick that should have covered it never
# ran).
#
# A CONTRADICTED SILENCE MAY BE A START ALREADY WRITTEN (#1770, #1784). After
# `engine-replaced` the held watermark outlives what the daemon ring can still
# return, and the cross-check re-finds as "holes" the very starts the
# replacement tick wrote. The state keeps those starts on record
# (`WrittenStarts`); a later tick that measures the SAME engine and reads every
# listed container closes the range (`engine-replaced-range-closed`). A proof
# that is missing -- a start not on record, a mute probe, a container not read
# -- holds, exactly as #1399 always did.

param(
    # Root of the .claudish directory this writes into. Not derived at runtime:
    # a task registered as SYSTEM sees the system profile, where no .claudish
    # exists. The default keeps existing installs byte-identical.
    [string]$ClaudishHome = "C:\Users\jsboi\.claudish",

    # How long one window stays open. The process is KILLED at this bound, and
    # the kill IS the window close — measured 2026-09-20 on Docker Desktop
    # 29.8.0 (po-2024): `docker events` did not self-terminate in any of four
    # argument forms, including an explicit past `--until`. Kept comfortably
    # under the tick interval so two runs cannot overlap.
    [int]$WindowSec = 20,

    # First-run lookback, and the fallback whenever the stored watermark is
    # unreadable. Deliberately under the ~35 min ring buffer: asking for more
    # than the daemon still holds returns nothing, silently.
    [int]$LookbackMinutes = 30,

    # Rotation cap for docker-events.log, and how many rotated files to keep.
    [long]$MaxLogBytes = 5242880,
    [int]$KeepRotated = 5,

    # Bounded history of ticks kept in the state file (48 ticks ≈ 12h at 15 min).
    [int]$HistoryCap = 48,

    # Bounded liveness / identity probes for the silent-window cross-check
    # (#1399). A probe that does not answer inside this bound is a measurement
    # in itself: `docker inspect` was mute for more than 20s at 18:10:33Z on the
    # measured seat, while `docker events` had returned nothing three seconds
    # earlier and the tick still wrote ok=True.
    [int]$ProbeTimeoutSec = 10,

    # Gap flag: a tick whose window is wider than CadenceMinutes * GapFactor is
    # recorded with Gap=true. Measured 03/12: 17:42:47 -> 18:09:50 = 27 min
    # against a 15 min cadence, because the 17:57 tick never ran (#1399).
    [int]$CadenceMinutes = 15,
    [double]$GapFactor = 1.5,

    # How many holes the state keeps (a restart the event stream withheld).
    [int]$HolesCap = 50
)

$ErrorActionPreference = "Stop"

if (-not (Test-Path -LiteralPath $ClaudishHome)) {
    throw "ClaudishHome '$ClaudishHome' does not exist. Pass -ClaudishHome <path> in the scheduled-task command line."
}

Import-Module (Join-Path $PSScriptRoot 'lib\claudish-engine.psm1') -Force

$LogPath   = Join-Path $ClaudishHome 'docker-events.log'
$StatePath = Join-Path $ClaudishHome 'docker-events-state.json'
$Invariant = [System.Globalization.CultureInfo]::InvariantCulture

function Read-CollectorState {
    if (-not (Test-Path -LiteralPath $StatePath)) { return $null }
    try {
        $raw = Get-Content -LiteralPath $StatePath -Raw -ErrorAction Stop
        if ([string]::IsNullOrWhiteSpace($raw)) { return $null }
        return ($raw | ConvertFrom-Json)
    } catch {
        # A corrupt state file must not stop collection: losing the watermark
        # costs one lookback window, losing the tick costs the incident.
        return $null
    }
}

function Write-CollectorState {
    param($State)
    try {
        $json = $State | ConvertTo-Json -Depth 6
        # No BOM. Add-Content/-Encoding UTF8 writes one on file creation under
        # Windows PowerShell 5.1, and a BOM in front of the first `{` makes the
        # state file unparseable by ConvertFrom-Json — the collector would then
        # re-read a 30-minute lookback on every tick, forever, with no error.
        [System.IO.File]::WriteAllText($StatePath, $json, (New-Object System.Text.UTF8Encoding($false)))
    } catch {
        Write-Output ("[docker-events] state write failed: {0}" -f $_.Exception.Message)
    }
}

function Write-EventsAppend {
    param([string[]]$JsonLines)
    if ($null -eq $JsonLines -or $JsonLines.Count -eq 0) { return 0 }
    $sb = New-Object System.Text.StringBuilder
    foreach ($l in $JsonLines) {
        if ([string]::IsNullOrWhiteSpace($l)) { continue }
        [void]$sb.AppendLine($l)
    }
    $text = $sb.ToString()
    if ($text.Length -eq 0) { return 0 }
    try {
        # UTF8 without BOM, for the same reason as the state file: a BOM on the
        # first line of an NDJSON file corrupts exactly the first event, and the
        # first event of a rotation is the one a reader is most likely to want.
        [System.IO.File]::AppendAllText($LogPath, $text, (New-Object System.Text.UTF8Encoding($false)))
        return ($text -split "`r?`n" | Where-Object { $_ }).Count
    } catch {
        Write-Output ("[docker-events] append failed: {0}" -f $_.Exception.Message)
        return 0
    }
}

function Invoke-RotationIfNeeded {
    $plan = Get-DockerEventsRotationPlan -CurrentBytes 0 -MaxBytes $MaxLogBytes -ExistingRotatedCount 0 -KeepRotated $KeepRotated
    if (-not (Test-Path -LiteralPath $LogPath)) { return }
    $bytes = 0
    try { $bytes = (Get-Item -LiteralPath $LogPath).Length } catch { return }
    $plan = Get-DockerEventsRotationPlan -CurrentBytes $bytes -MaxBytes $MaxLogBytes -ExistingRotatedCount 0 -KeepRotated $KeepRotated
    if (-not $plan.Rotate) { return }
    $stamp = (Get-Date).ToUniversalTime().ToString('yyyyMMddTHHmmssZ', $Invariant)
    $target = Join-Path $ClaudishHome ("docker-events-{0}.log" -f $stamp)
    try { Move-Item -LiteralPath $LogPath -Destination $target -Force } catch {
        Write-Output ("[docker-events] rotation failed: {0}" -f $_.Exception.Message)
        return
    }
    # Keep the newest N rotations, delete the rest. Sorted by name, which is the
    # timestamp — no filesystem date to trust.
    if ($KeepRotated -gt 0) {
        try {
            $rotated = @(Get-ChildItem -LiteralPath $ClaudishHome -Filter 'docker-events-*.log' -File |
                Sort-Object Name -Descending)
            if ($rotated.Count -gt $KeepRotated) {
                foreach ($old in $rotated[$KeepRotated..($rotated.Count - 1)]) {
                    try { Remove-Item -LiteralPath $old.FullName -Force } catch { }
                }
            }
        } catch { }
    }
    Write-Output ("[docker-events] rotated: {0} bytes -> {1}" -f $bytes, (Split-Path -Leaf $target))
}

# ---- one tick ---------------------------------------------------------------

$tickStart = (Get-Date).ToUniversalTime()
$state = Read-CollectorState

# #1770 -- the starts a previous tick WROTE and that are still ahead of the
# watermark (WrittenStarts), read once and normalized: the state may hold a
# [datetime] from the JSON round-trip. This is the journal's own answer to a
# hole -- a start the collector wrote is an event the stream did return. No
# record (an engine never replaced, or a state from before the record existed)
# leaves every hole unexplained, and #1399's hold is the only verdict.
$carriedStarts = @()
if ($null -ne $state) {
    $rawStarts = @()
    try { $rawStarts = @($state.WrittenStarts) } catch { $rawStarts = @() }
    foreach ($w in @($rawStarts)) {
        if ($null -eq $w) { continue }
        try {
            $wid = ([string]$w.Id).Trim()
            $wat = [string](ConvertTo-DockerSinceInstant -Value $w.At)
            if ($wid -and -not [string]::IsNullOrWhiteSpace($wat)) { $carriedStarts += [PSCustomObject]@{ Id = $wid; At = $wat } }
        } catch { }
    }
}

$sinceUtc = ''
$sinceSource = 'lookback'
if ($null -ne $state) {
    # NEVER `[string]$state.SinceUtc`. ConvertFrom-Json hands back a [datetime],
    # and [string] renders it in the ambient culture ("09/20/2026 17:34:59"),
    # which docker refuses with "failed to parse value as time or duration" —
    # measured on the first live tick, 2026-09-20. It only breaks from tick 2 on,
    # after state has been written, so tick 1 looks perfect.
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

# Bounded. The kill closes the window; see -WindowSec.
# The filter args keep command-bearing events (exec_*) inside the daemon — see
# Select-LifecycleDockerEvents for the incident that made that load-bearing.
$dockerArgs = @('events', '--since', $sinceUtc) + @(Get-DockerEventsFilterArgs) + @('--format', '{{json .}}')
$res = Invoke-DockerEventsBounded -DockerArgs $dockerArgs -TimeoutSec $WindowSec
$killInstant = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ss.fffZ', $Invariant)

# The window END is measured BEFORE parsing, so a slow parse cannot make the
# watermark jump past events the daemon had already emitted.
$rawParsed = @()
foreach ($line in @($res.Lines)) {
    $e = ConvertFrom-DockerEventLine -Line $line
    if ($null -ne $e) { $rawParsed += $e }
}

# Enforced at the sink, independently of the daemon-side filter. This runs BEFORE
# the group verdict on purpose: healthcheck exec events on five distinct
# containers inside one second would otherwise read as `shared-cause`, i.e. the
# collector would manufacture the host-wide-event signal it exists to report.
$lifecycle = Select-LifecycleDockerEvents -Events $rawParsed
$parsed = @($lifecycle.Kept)
$filtered = @($lifecycle.Dropped).Count

$seen = @()
if ($null -ne $state) {
    try { $seen = @($state.Seen) } catch { $seen = @() }
}
$sel = Select-NewDockerEvents -Events $parsed -Seen $seen -SeenCap 200

# ---- engine identity and silent-window cross-check (#1399) ------------------
# A silent window is a MEASUREMENT only if the engine was alive AND nothing
# started inside it. Measured 2026-12-03 17:55:47Z (po-2025): the hub was killed
# and relaunched by the logon guard, the daemon held the CLI connection but
# could not stream its event log, and the 18:09:50Z tick -- the only one whose
# window covered it -- recorded `events=0 ok=True reason=closed-by-kill-silent`,
# then advanced the watermark past the restart. For the same day's 18:32:17Z
# restart, Docker Desktop was REPLACED inside the window: that range is not
# merely unread, it is unrecoverable, and only the engine identity can say so.
$prevIdentity = ''
if ($null -ne $state) { try { $prevIdentity = [string]$state.EngineIdentity } catch { $prevIdentity = '' } }
$identityProbe = Invoke-DockerProbeBounded -DockerArgs @('info', '-f', '{{.ID}}:{{.ServerVersion}}') -TimeoutSec $ProbeTimeoutSec
$engineIdentity = ''
if ($identityProbe.Answered -and @($identityProbe.Lines).Count -gt 0) {
    $engineIdentity = ([string]@($identityProbe.Lines)[0]).Trim()
}
$identityCheck = Get-DockerEventsEngineIdentityVerdict -Identity $engineIdentity -PreviousIdentity $prevIdentity
# #1424 review -- a silent `docker info` is NO measurement: writing '' below
# would erase the baseline exactly when it is needed (an upgrade takes the
# daemon down, the probe fails for one tick, and the next tick reports "first
# identity recorded" instead of the replacement it exists to name). Known is
# the verdict's own answer to "did this tick measure anything?"; when it did
# not, the previous identity stands. The record keeps the MEASURED value (a
# reader sees the probe was mute); the state keeps the baseline in force.
$storedIdentity = $engineIdentity
if (-not $identityCheck.Known) { $storedIdentity = $prevIdentity }

$silentCheck = $null
$newHoles = @()
# #1784 review (2) -- did the probe read EVERY container the list named? False
# until the readings say otherwise, so a window that was not fully read can
# never lift a hold.
$coverageComplete = $false
if ($parsed.Count -eq 0 -and $res.Ok) {
    $probeAnswered = $false
    $probeReason = ''
    $readings = @()
    # How many containers the StartedAt probe was ASKED about -- 0 when the
    # list never answered. The verdict refuses a partially read window
    # (#1424 review): one dropped block must not leave a container outside a
    # check whose whole job is to say "nothing started".
    $expectedCount = 0

    $listProbe = Invoke-DockerProbeBounded -DockerArgs @('ps', '-aq') -TimeoutSec $ProbeTimeoutSec
    if ($listProbe.Answered) {
        $ids = @(@($listProbe.Lines) | ForEach-Object { ([string]$_).Trim() } | Where-Object { $_ })
        $expectedCount = @($ids).Count
        if ($ids.Count -eq 0) {
            $probeAnswered = $true
            # No container listed, none left unread.
            $coverageComplete = $true
        }
        else {
            # Template carries no space and no double quote: see
            # ConvertFrom-DockerStartedAtProbe for both measured reasons.
            $startedProbe = Invoke-DockerProbeBounded -DockerArgs (@('inspect', '-f', '{{.Id}}{{println}}{{.Name}}{{println}}{{.State.StartedAt}}{{println}}{{.RestartCount}}') + $ids) -TimeoutSec $ProbeTimeoutSec
            if ($startedProbe.Answered) {
                $probeAnswered = $true
                # NOT wrapped in @(): the function already returns its readings
                # as a real array (`return ,$out`). @() on that nests it -- one
                # element that IS the readings array -- so every date lands
                # joined in one string, DateTime.Parse throws, the catch
                # swallows it, and NO hole is ever found from two containers on
                # (measured 2026-12-04 on the reviewer's seat, #1424 review,
                # where `docker ps -aq` returns 65).
                $readings = ConvertFrom-DockerStartedAtProbe -Lines $startedProbe.Lines
                # #1784 review (2) -- asked on the raw facts, by id. The verdict
                # answers the holes it proved before its count gate, and "one
                # hole found" must never read as "the window was inspected".
                $cov = Test-DockerEventsProbeCoverage -Ids $ids -Readings $readings
                $coverageComplete = [bool]$cov.Complete
            }
            else { $probeReason = $startedProbe.Reason }
        }
    }
    else { $probeReason = $listProbe.Reason }

    $silentCheck = Get-DockerEventsSilentWindowVerdict -ProbeAnswered $probeAnswered -ProbeReason $probeReason -Readings $readings -SinceUtc $sinceUtc -WindowEndUtc $killInstant -ExpectedCount $expectedCount
    if (-not $silentCheck.Ok) {
        # The window was not read: hold the watermark (Get-DockerEventsNextSince
        # does it for a failed invocation) and let the next tick re-ask.
        $res.Ok = $false
        $res.Reason = $silentCheck.Reason
    }
    $newHoles = @($silentCheck.Holes)
}

# #1770 -- a contradicted silence may be a start the collector has ALREADY
# WRITTEN. After `engine-replaced`, the held watermark outlives what the daemon
# ring can still return: every following tick re-finds the same starts, the
# cross-check contradicts the silence, and rc=1 runs until an unrelated
# lifecycle event moves the watermark. The decision is the journal's
# (Get-DockerEventsUnrecoverableDisposition): every hole on record as written,
# the identity MEASURED and unchanged since the previous tick, every listed
# container read -> the hold is lifted, the reason names the closure, the
# watermark advances. Anything else holds (#1784 review: a time bound is not a
# proof, a mute probe is not a measurement, a hole found is not a window read).
# Only the holes that are NOT written are journaled: a start whose event the
# stream returned is not a hole.
$disposition = $null
$closedRange = $false
if ($null -ne $silentCheck) {
    $disposition = Get-DockerEventsUnrecoverableDisposition -Holes @($silentCheck.Holes) -WrittenStarts $carriedStarts -IdentityStable ([bool]$identityCheck.Unchanged) -CoverageComplete $coverageComplete
    if ($disposition.Close) {
        $res.Ok = $true
        $res.Reason = 'engine-replaced-range-closed'
        $closedRange = $true
    }
    $newHoles = @($disposition.Unexplained)
}

if ($identityCheck.Replaced) {
    # Nothing to recover, but the gap must be visible: a `--since` into the
    # replaced daemon's history will never return it. The watermark is held
    # (#1399). The starts THIS tick writes are put on record below
    # (WrittenStarts): they are what a later tick needs to tell a written start
    # from a withheld one.
    if ($res.Ok) {
        $res.Ok = $false
        $res.Reason = 'engine-replaced'
    }
}

# Only the NEW events are appended; the fingerprint ring rides forward.
$written = 0
if ($sel.Kept.Count -gt 0) {
    $keptLines = @($res.Lines | Where-Object { $null -ne (ConvertFrom-DockerEventLine -Line $_) })
    # Match kept events back to their raw lines by fingerprint, so the file keeps
    # the provider's own bytes rather than a re-serialization of ours.
    $keepFp = @{}
    foreach ($k in $sel.Kept) { $keepFp[(Get-DockerEventFingerprint -Event $k)] = $true }
    $linesToWrite = @()
    foreach ($line in $keptLines) {
        $e = ConvertFrom-DockerEventLine -Line $line
        if ($null -eq $e) { continue }
        if ($keepFp.ContainsKey((Get-DockerEventFingerprint -Event $e))) {
            $linesToWrite += $line
            $keepFp.Remove((Get-DockerEventFingerprint -Event $e))
        }
    }
    $written = Write-EventsAppend -JsonLines $linesToWrite
}

$watermark = Get-DockerEventsNextSince -Events $sel.Kept -KillInstantUtc $killInstant -PreviousSinceUtc $sinceUtc -InvocationOk $res.Ok

# #1770 -- the journal's own record: every start this tick wrote, plus the ones
# carried, kept only while they are still AHEAD of the new watermark. Once the
# watermark has passed a start's instant no later window can contain that start,
# so the record is spent exactly when the range closes (the watermark advances
# past it). An Ok tick that writes a start advances past it at once: nothing
# is kept, and only a tick that HOLDS the watermark leaves a record behind.
$tickStarts = Select-DockerEventsWrittenStarts -Events $sel.Kept
$keptRecord = Select-DockerEventsKeptStarts -Carried $carriedStarts -Tick $tickStarts -WatermarkUtc ([string]$watermark.SinceUtc)
try { $keptStarts = @($keptRecord.Kept) } catch { $keptStarts = @() }
try { $keptFromTick = [int]$keptRecord.FromTick } catch { $keptFromTick = 0 }

# The group verdict is recorded as EVIDENCE, never as an attribution. It says
# whether many distinct containers moved together — the 2026-08-30 error was
# reading exactly that as a targeted action and naming a lane.
$verdict = Get-DockerEventGroupVerdict -Events $parsed -GroupSpanMs 1000 -MinContainers 5

# A contradicted silence or a replaced engine outranks the group verdict: `none`
# means "no events", and must never read as "no cause" when the window was not
# read (#1399).
$unknownNotes = @()
if ($identityCheck.Replaced) { $unknownNotes += $identityCheck.Reason }
if ($null -ne $silentCheck -and -not $silentCheck.Ok) {
    if ($closedRange) {
        # The window itself returned nothing; the note says why that is not a hole.
        $unknownNotes += ('the window returned nothing and all {0} start(s) inside it are on record as written by an earlier tick -- range closed, watermark advanced (#1770)' -f @($disposition.Released).Count)
    }
    else { $unknownNotes += $silentCheck.Note }
}
if ($unknownNotes.Count -gt 0) {
    $verdict = [PSCustomObject]@{
        Verdict            = 'unknown'
        DistinctContainers = $verdict.DistinctContainers
        EventCount         = $verdict.EventCount
        SpanMs             = $verdict.SpanMs
        Reason             = ($unknownNotes -join ' | ')
    }
}

$windowMinutes = 0
try {
    $invDt = [System.Globalization.CultureInfo]::InvariantCulture
    $styles = [System.Globalization.DateTimeStyles]::AdjustToUniversal -bor [System.Globalization.DateTimeStyles]::AssumeUniversal
    $windowMinutes = [math]::Round(([datetime]::Parse($killInstant, $invDt, $styles) - [datetime]::Parse($sinceUtc, $invDt, $styles)).TotalMinutes, 1)
} catch { $windowMinutes = 0 }
$gap = ($windowMinutes -gt ($CadenceMinutes * $GapFactor))

$silentCheckName = 'not-run'
if ($null -ne $silentCheck) { $silentCheckName = $silentCheck.Reason }

$record = [PSCustomObject]@{
    AtUtc        = $tickStart.ToString('yyyy-MM-ddTHH:mm:ss.fffZ', $Invariant)
    Ok           = $res.Ok
    Reason       = $res.Reason
    SinceUtc     = $sinceUtc
    SinceSource  = $sinceSource
    EventCount   = $parsed.Count
    Written      = $written
    Skipped      = $sel.Skipped.Count
    # Non-lifecycle events the guard refused. Counted, never written: a number
    # here says "the filter worked", and it must stay distinguishable from the
    # daemon simply having been quiet.
    Filtered     = $filtered
    Verdict      = $verdict.Verdict
    VerdictNote  = $verdict.Reason
    # #1399 -- what the window actually covered, and what contradicted it.
    WindowMinutes = $windowMinutes
    Gap           = [bool]$gap
    SilentCheck   = $silentCheckName
    Holes         = @($newHoles)
    # #1424 review -- a partially answered probe is named, never silent: this
    # is how many containers the check could NOT cover on this tick.
    Uncovered     = $(if ($null -ne $silentCheck) { [int]$silentCheck.Uncovered } else { 0 })
    EngineIdentity = $engineIdentity
    EngineReplaced = [bool]$identityCheck.Replaced
}

$newState = Add-DockerEventsTickRecord -State $state -Record $record -HistoryCap $HistoryCap
$newState | Add-Member NoteProperty SinceUtc $watermark.SinceUtc -Force
$newState | Add-Member NoteProperty WatermarkReason $watermark.Reason -Force
$newState | Add-Member NoteProperty Seen @($sel.Seen) -Force
$newState | Add-Member NoteProperty EngineIdentity $storedIdentity -Force
# The holes ring rides forward like the Seen ring: the same (container, start)
# is journaled once, and a tick that re-asks a held range does not print it
# again on every tick until an unrelated event moves the watermark past it.
# A hole read back from JSON may be a [datetime] (ConvertFrom-Json converts ISO
# strings) and `[string]` on one renders in the AMBIENT culture -- the exact
# trap ConvertTo-DockerSinceInstant exists for. Every hole is normalized to an
# invariant instant before it is compared or written, or the dedupe silently
# stops matching on tick 2 and the same hole is journaled up to the cap.
$normHole = {
    param($x)
    [PSCustomObject]@{
        Id           = [string]$x.Id
        Name         = [string]$x.Name
        StartedAtUtc = (ConvertTo-DockerSinceInstant -Value $x.StartedAtUtc)
        RestartCount = [string]$x.RestartCount
    }
}
$allHoles = @()
$addedHoles = @()
if ($null -ne $state) {
    try { foreach ($h in @($state.Holes)) { if ($null -ne $h) { $allHoles += (& $normHole $h) } } } catch { $allHoles = @() }
}
foreach ($h in @($newHoles)) {
    if ($null -eq $h) { continue }
    $nh = & $normHole $h
    $dup = @($allHoles | Where-Object { ([string]$_.Id) -eq ([string]$nh.Id) -and ([string]$_.StartedAtUtc) -eq ([string]$nh.StartedAtUtc) }).Count -gt 0
    if (-not $dup) { $allHoles += $nh; $addedHoles += $nh }
}
if ($HolesCap -gt 0 -and $allHoles.Count -gt $HolesCap) { $allHoles = @($allHoles | Select-Object -Last $HolesCap) }
$newState | Add-Member NoteProperty Holes @($allHoles) -Force
# #1770 -- the starts on record (see WrittenStarts above). Written even when
# empty, so a reader never has to tell "none" from "unknown".
$newState | Add-Member NoteProperty WrittenStarts @($keptStarts) -Force
Write-CollectorState -State $newState

Invoke-RotationIfNeeded

if ($closedRange) {
    # #1770 -- the range is closed: name the window, what released it and the
    # watermark it advanced to. Nothing is journaled as a hole: every start
    # inside was written by an earlier tick. The watermark is NOT held here, so
    # the per-hole "watermark held" line below would be a lie; this line
    # replaces it.
    $newestStarted = ''
    foreach ($h in @($disposition.Released)) { $newestStarted = [string]$h.StartedAtUtc }
    Write-Output ("[docker-events] RANGE CLOSED engine-replaced -- {0} start(s) re-found inside the held window {1} .. {2} are on record as written by an earlier tick (last startedAt={3}); none unexplained; watermark advanced to {4}, the hold is broken (#1770)" -f @($disposition.Released).Count, $sinceUtc, $killInstant, $newestStarted, $watermark.SinceUtc)
}
else {
    # Some re-found starts are on record but the hold stays: say which proof is
    # missing. The HOLE lines that follow name only the starts NOT written.
    if ($null -ne $disposition -and @($disposition.Released).Count -gt 0) {
        $nRel = @($disposition.Released).Count
        Write-Output ("[docker-events] HOLDS engine-replaced -- {0} of {1} start(s) re-found in the window are on record as written; the hold stays: {2} (#1770)" -f $nRel, ($nRel + @($disposition.Unexplained).Count), $disposition.Reason)
    }
    foreach ($h in @($addedHoles)) {
        Write-Output ("[docker-events] HOLE container={0} id={1} startedAt={2} restartCount={3} -- the event stream returned nothing for a window that contains this start; watermark held, the next tick re-reads it (#1399)" -f $h.Name, $h.Id, $h.StartedAtUtc, $h.RestartCount)
    }
}
if ($keptFromTick -gt 0) {
    Write-Output ("[docker-events] STARTS ON RECORD -- {0} start event(s) written by this tick are ahead of the held watermark {1}; a later tick that re-finds them will not call them withheld (#1770)" -f $keptFromTick, $watermark.SinceUtc)
}
if ($null -ne $silentCheck -and [int]$silentCheck.Uncovered -gt 0) {
    Write-Output ("[docker-events] PROBE INCOMPLETE {0} container(s) answered no complete StartedAt block for this window -- those containers are NOT covered by the silent-window check; watermark held (#1424 review)" -f [int]$silentCheck.Uncovered)
}
if ($identityCheck.Replaced) {
    Write-Output ("[docker-events] ENGINE REPLACED {0} -- events before the replacement inside this window are unrecoverable; watermark held (#1399)" -f $identityCheck.Reason)
}
if ($gap) {
    Write-Output ("[docker-events] GAP window={0}min is wider than {1}min -- a previous tick did not run (#1399)" -f $windowMinutes, ($CadenceMinutes * $GapFactor))
}

Write-Output ("[docker-events] ok={0} reason={1} since={2}({3}) events={4} filtered={5} written={6} skipped={7} verdict={8} -> next={9}" -f `
    $res.Ok, $res.Reason, $sinceUtc, $sinceSource, $parsed.Count, $filtered, $written, $sel.Skipped.Count, $verdict.Verdict, $watermark.SinceUtc)

if (-not $res.Ok) { exit 1 }
exit 0
