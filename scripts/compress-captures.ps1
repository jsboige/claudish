#requires -Version 5.1
<#
.SYNOPSIS
  Nightly compaction of claudish diagnostic captures with 7-Zip.

.DESCRIPTION
  The claudish proxy writes raw request/response captures (req-*.json /
  resp-*.sse) into a flat directory bind-mounted from the container
  (CLAUDISH_CAPTURE_DIR=/captures -> D:\claudish-captures). These are text
  with massive cross-request redundancy (the same large system prompts and
  conversation histories repeat across thousands of files), so 7-Zip LZMA2
  compresses them ~30:1 or better.

  Left uncompressed, ~3-8 GB/day of loose files would fill the disk within
  months. This script packs every COMPLETED past day (UTC) into a single
  per-day .7z under <CaptureDir>\archive\, verifies the archive integrity,
  copies it off-site, and ONLY THEN deletes the loose originals -- tolerating
  any file another process still holds open. The current day (and any extra
  days requested via -KeepDays) is left untouched so live analysis still has
  fresh loose files to work with.

  Designed to run unattended (Windows Task Scheduler). Idempotent: re-running
  appends stragglers to an existing day archive (a canonical that FAILS its
  own integrity probe is quarantined first, then re-packed), re-verifies, and
  removes the loose copies. Never deletes anything without a verified archive
  (7z t == 0).

  SLOT MODE (#1152 c, opt-in via -SlotMode — the default is unchanged): the
  rolling loose window. Captures younger than -RollingWindowHours (default 6)
  stay loose; older ones are packed into a day PART
  captures-YYYY-MM-DD-pHHMM[-<tag>].7z (HHMM = the pass's UTC time), with the
  SAME verify-before-delete discipline as the nightly pass. A file whose mtime
  is younger than -MinLooseAgeMinutes (default 30) is never packed: a
  resp-*.sse may still be open. The nightly pass stays the day's final pass
  (a day's history = its parts + its canonical archive), and the sha manifest
  records each part as its own entry. Arming the slot cadence on the hub is a
  separate [PROPOSAL] (po-2025) — this script only provides the mode.

  Single writer: a pid-bearing lock file (<ArchiveDir>\.compress-captures.lock)
  makes a second run -- typically a manual one during the scheduled night --
  exit without touching anything, instead of both packing the same canonical
  name (measured 27->28/10: the loser died rc=2 in 93 s and the night produced
  no archive at all).

  TWO PACK PRESETS (#1403): the 7z METHOD switches of a pack are chosen by the
  RAW size of the set being packed, never by the archive's. Up to
  -SmallSetMaxMB (default 128) of raw text takes the small preset
  (-mx=3 -md=8m -mfb=64 -mmt=1); anything larger keeps the day preset
  (-mx=9 -md=32m -mfb=273 -mmt=8), which was sized for a 30 GB day and spends
  the same per-byte search on a 35 MB set. -SmallSetMaxMB 0 restores one
  preset for every pack. Each pack writes one PRESET line to the journal, so
  a seat's compaction.log says which preset it used and on what size. The
  decision itself is Get-CapturePackPreset, in lib\claudish-engine.psm1;
  the measured figures of both presets are beside the pack site.

.PARAMETER CaptureDir
  Directory holding the loose req-*/resp-* capture files.

.PARAMETER ArchiveDir
  Where per-day .7z archives are written. Default: <CaptureDir>\archive.

.PARAMETER SevenZip
  Path to 7z.exe.

.PARAMETER KeepDays
  Number of most-recent UTC days to leave loose (including today).
  1 = archive everything strictly before today (default).

.PARAMETER SmallSetMaxMB
  #1403: a set of at most this many MB (1 MB = 1 048 576 bytes) of RAW text
  takes the small pack preset; a larger one takes the day preset. Default 128.
  0 = off: every pack takes the day preset. A negative value is warned about
  and read as 0 - never a failed night.

.PARAMETER DayPackThreads
  #1806: the day preset's 7z thread count (-mmt), 1 to 8, default 8. It can
  only lower the measured bound (Maintenance#281); the small preset keeps one
  thread. A value outside 1-8 is warned about and read as 8. The PRESET line
  journals the value in force.

.PARAMETER PackPriority
  #1613: the 7z child's CPU priority class, BelowNormal or Normal (default
  Normal). The scheduled task's inherited BelowNormal measured 0.52-0.91 MB/s
  on the hub 09/12; Normal, same process, measured 6.09 MB/s. The memory
  bound (-md=32m -mmt=8) is unchanged.

.PARAMETER LooseProgressEvery
  #1613: log a PROGRESS line every N loose deletions during the purge (a
  measured 57 min block for 109 k files). 0 disables it.

.PARAMETER WhatIf
  Show what would be archived/deleted without changing anything.

.NOTES
  Installed on the hub as the nightly Task Scheduler job
  "ClaudishCaptureCompaction" — measured 21/11: the hub fires at 00:47Z
  every night (02:47 local in summer/UTC+2, 01:47 in winter/UTC+1 — the
  old "02:47 local" note was summer time). The trigger hour is PER-SEAT:
  the recipe below registers LOCAL 02:47; the deployed hub task carries
  00:47Z. Moved off 04:17 on 2026-08-20: the 60-70 min run collided with
  the 04:00 container restart. Runs as the interactive user,
  StartWhenAvailable to catch up missed runs.
  Re-create it with:

    $action  = New-ScheduledTaskAction -Execute 'C:\Program Files\PowerShell\7\pwsh.exe' `
                 -Argument '-NoProfile -ExecutionPolicy Bypass -File "d:\Dev\claudish\scripts\compress-captures.ps1"'
    $trigger = New-ScheduledTaskTrigger -Daily -At ([datetime]'02:47')
    # 6 h, not 3: the worst measured day (38.8 GB loose, hub night 20/11)
    # packed + verified in 4 h 18 — a 3 h limit kills exactly that night
    # (#1138), and 6 h leaves ~40% margin over the worst day without
    # parking a wedged run all morning. The live hub task carries PT12H.
    $set     = New-ScheduledTaskSettingsSet -StartWhenAvailable -DontStopOnIdleEnd `
                 -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
                 -ExecutionTimeLimit (New-TimeSpan -Hours 6) -MultipleInstances IgnoreNew
    $princ   = New-ScheduledTaskPrincipal -UserId "$env:USERDOMAIN\$env:USERNAME" -LogonType Interactive -RunLevel Limited
    Register-ScheduledTask -TaskName 'ClaudishCaptureCompaction' -Action $action `
                 -Trigger $trigger -Settings $set -Principal $princ -Force

  Remove it with:  Unregister-ScheduledTask -TaskName 'ClaudishCaptureCompaction' -Confirm:$false
#>
[CmdletBinding(SupportsShouldProcess = $true)]
param(
  [string]$CaptureDir = "D:\claudish-captures",
  [string]$ArchiveDir = "",
  # 7z binary. Empty (the default) = resolve from the built-in candidate list
  # (#214): the historical single hardcoded default was wrong on this machine
  # AND a second, different hardcoded value in the launcher was wrong too, so the
  # 2026-09-22 night died with the binary sitting on disk under a third path. An
  # explicit value that exists is used as-is; one that does not exist is warned
  # about and the candidate list is tried instead.
  [string]$SevenZip   = "",
  # Kill the candidate fallback: an explicit (or absent) 7z that cannot be
  # resolved is then a hard FATAL, which is what a caller that insists on one
  # exact binary wants - and what the precondition pins exercise.
  [switch]$NoSevenZipFallback,
  # Extra 7z candidates, appended AFTER the built-ins (a fallback of last resort).
  [string[]]$SevenZipCandidates = @(),
  [int]   $KeepDays   = 1,
  # Off-site backup via Google Drive Desktop (mounted drive, no API/auth).
  # Empty = skip GDrive entirely (local compaction only). The path is the local
  # mount point of the Drive, so this is just a Windows file copy. Files land
  # online-only by default (DriveFS does not hydrate what it wrote) — never
  # pin this folder for offline access, that would re-hydrate the whole
  # history onto local disk.
  [string]$GDriveDir  = "",
  # Local retention: archives older than this (in days) are purged from the
  # local ArchiveDir, BUT only after confirming the copy exists on GDrive.
  # GDrive keeps everything; this only bounds local disk usage.
  # 0 = GDrive is the only home: every local archive is deleted as soon as
  # its GDrive copy is confirmed (same run, right after the upload).
  # Negative = keep all local archives (escape hatch).
  [int]   $KeepLocalDays = 0,
  # Machine qualifier for the archive name: captures-<day>-<tag>.7z.
  # GDriveDir is a SHARED namespace across the fleet and the upload is a forced
  # overwrite, so two producers writing captures-<day>.7z destroy each other's
  # day (see Get-CaptureArchivePolicy). A tag makes the collision structurally
  # impossible. Empty is allowed ONLY with -AllowUntaggedSharedArchive.
  [string]$MachineTag = "",
  # Opt-in for the ONE machine that owns the legacy untagged namespace, so its
  # existing archive names — and every reader matching captures-<day>.7z —
  # are unchanged. Any other machine must pass -MachineTag instead.
  [switch]$AllowUntaggedSharedArchive,
  # #389: how many manifest entries the nightly sha re-check verifies per run
  # (deterministic rotation; 3 by default, 0 disables). Each entry re-hashed is
  # one DriveFS hydration, so keep this small.
  [int]$ShaCheckCount = 3,
  # #1795: the sha re-check reads an entry AGAIN while the stream stops before
  # the size the file system announces (the ai-01 Drive mount handed 113 090 of
  # 3 389 399 bytes twice on 18/12) - at most this many reads, spaced
  # -ShaReadRetryDelayMs. A stream that still stops is named SHORT READ, never
  # CONTENT DRIFT. 1 disables the re-read; 0 ms removes the spacing (tests).
  [int]$ShaReadTries = 3,
  [int]$ShaReadRetryDelayMs = 2000,
  # #1138: heartbeat interval (seconds) while a 7z call runs — one PROGRESS
  # line per interval, plus one before every call. The 20/11 hub night packed
  # 38.8 GB in 4 h 18 with -bso0/-bsp0: four hours of journal silence is what
  # made a healthy run read as stalled. 0 disables the during-call heartbeat
  # (the before-call line stays). Tests set 1 to pin it without waiting.
  [int]$ProgressHeartbeatSec = 3600,
  # --- #1613: the pack's CPU priority, an explicit bounded choice -------------
  # Inherited from the scheduled task it was BelowNormal (task priority 7):
  # measured on the hub 09/12, 0.52-0.91 MB/s on 0.38-0.42 cores with three
  # threads READY (runnable, not running); the SAME process raised to Normal
  # read 6.09 MB/s on 2.45 cores, x7-12. Normal is the default because it is
  # what the hub night was measured at; BelowNormal stays available for a seat
  # that shares a loaded host on purpose; High is deliberately absent -- the
  # night must never outrank the hub's serving path. The memory bound
  # (-md=32m -mmt=8, Maintenance#281) is unchanged: this is CPU scheduling,
  # not commit.
  [ValidateSet('BelowNormal', 'Normal')]
  [string]$PackPriority = 'Normal',
  # #1613 (2): one PROGRESS line every N loose deletions. The purge is a
  # second long phase (57 min for 109 k files, measured 09/12) and used to be
  # journal-silent. 0 disables the during-purge line.
  [int]$LooseProgressEvery = 5000,
  # --- #1152 (c): slot mode, the rolling loose window -------------------------
  # OFF by default: the nightly day archive is the fleet's proven path and
  # stays exactly what a run without -SlotMode does. When set, this run packs
  # the loose captures OLDER than -RollingWindowHours into a day PART
  # captures-<day>-p<HHMM>[-<tag>].7z (HHMM = this pass's UTC time, day = the
  # FILE's filename day) instead of packing completed days. The nightly pass
  # remains the day's final pass: whatever the slot passes left loose (the W
  # window tail, held files, stragglers) is the nightly pass's input, and the
  # day's history = its parts + its canonical archive. KeepDays is ignored for
  # selection in slot mode (the W window rules); retention (KeepLocalDays)
  # applies to parts as to day archives.
  [switch]$SlotMode,
  # W: captures younger than this stay loose (hours). 6 = the coordinator's
  # decision (c.7076270061): expected peak W+3h of growth.
  [int]$RollingWindowHours = 6,
  # A file whose mtime is younger than this is NEVER packed in slot mode: a
  # resp-*.sse may still be open (the writer holds it; CPython's open() does
  # not share FILE_SHARE_DELETE). 30 minutes per the decision.
  [int]$MinLooseAgeMinutes = 30,
  # --- #1403: the pack preset, by the set's RAW size --------------------------
  # Up to this many MB of raw text takes the small preset; more takes the day
  # preset. 0 = off (one preset for every pack, as before #1403). Default 128:
  # the largest set measured on ONE thread under the day preset was 112 MB
  # (process CPU / wall 1.03-1.09 at 24-112 MB, 2.7-3.0 at 355-368 MB - po-2026,
  # 05/12, 7-Zip 26.00). Under the ceiling that preset pays its per-byte search
  # serially; nothing between 112 and 355 MB was measured. The decision is
  # Get-CapturePackPreset.
  [int]$SmallSetMaxMB = 128,
  # --- #1806: the day preset's thread count -----------------------------------
  # -mmt of the DAY preset only (the small preset is always one thread). 8 is
  # the default AND the ceiling: the bound measured against the commit famine
  # (Maintenance#281). A lower value trades pack time for CPU left to the hub's
  # serving path during the night - the trial Q-PACK-1806 (a) asks about. A
  # value outside 1-8 is a WARN read as 8, never a failed night.
  [int]$DayPackThreads = 8,
  # --- #1337: lane x day series ingestion (opt-in per seat) -------------------
  # The hub's lane-series store (scripts/lane-matrix.py, #118) went a month
  # stale because nothing ingested it after the night. Path of the sqlite
  # store; empty here AND in CLAUDISH_LANE_SERIES_STORE = inert, which is every
  # seat but the one that owns the store.
  [string]$LaneSeriesStore = "",
  # Bound on one ingestion, in seconds. A nightly increment is one new day plus
  # the loose current day (about a minute); past the bound the child is killed
  # and the night goes on. Known days are skipped, so the next run resumes.
  # A value the wait refuses (negative) is a WARN, never a failed night.
  [int]$LaneSeriesTimeoutSec = 1800,
  # Interpreter for lane-matrix.py; empty = the first `python` on PATH.
  [string]$LaneSeriesPython = ""
)

$ErrorActionPreference = "Stop"
Import-Module (Join-Path $PSScriptRoot 'lib\claudish-engine.psm1') -Force -DisableNameChecking
if (-not $ArchiveDir) { $ArchiveDir = Join-Path $CaptureDir "archive" }
# Q85: the Drive mount is seat config — CLAUDISH_GDRIVE_ROOT + the shared
# subpath, resolved only when the env names a root. Empty stays empty = the
# documented "off-site deferred" path below, never a hardcoded repo default.
# String concat, NOT Join-Path: Join-Path VALIDATES the drive on PS 5.1 and
# throws when the mount is absent — an unmounted Drive must degrade to the
# deferred path, not kill the local compaction.
if (-not $GDriveDir -and $env:CLAUDISH_GDRIVE_ROOT) {
  $GDriveDir = ($env:CLAUDISH_GDRIVE_ROOT.TrimEnd('\') + '\Backups-Cloud\claudish')
}
if (-not $LaneSeriesStore -and $env:CLAUDISH_LANE_SERIES_STORE) {
  $LaneSeriesStore = $env:CLAUDISH_LANE_SERIES_STORE
}
$logFile = Join-Path $CaptureDir "compaction.log"

function Log([string]$msg) {
  $line = "{0:yyyy-MM-ddTHH:mm:ssZ} {1}" -f (Get-Date).ToUniversalTime(), $msg
  Write-Host $line
  try { Add-Content -LiteralPath $logFile -Value $line -Encoding utf8 } catch {}
}

# --- #1613: the pack's CPU priority, applied to the 7z CHILD -----------------
# Measured on the hub 09/12 (issue #1613): the nightly 7z inherited the
# scheduled task's BelowNormal (task priority 7) and read 0.52-0.91 MB/s on
# 0.38-0.42 cores while three of its threads sat READY (runnable, not
# running). The SAME process raised to Normal read 6.09 MB/s on 2.45 cores,
# x7-12, and finished the remaining ~7.5 GiB in 20 min instead of 2.5-4 h.
# A refusal (an already-exited child, a policy that forbids the class) is a
# WARN, never a failed night. The class is read BACK after the assignment:
# a log line built from the intent alone would keep printing "-> Normal"
# after a mutation that never assigned anything.
function Set-ProcessPriorityClass([System.Diagnostics.Process]$Proc, [string]$Target, [string]$Who) {
  $current = 'unknown'
  try { $current = $Proc.PriorityClass.ToString() } catch {}
  try {
    $Proc.PriorityClass = [System.Enum]::Parse([System.Diagnostics.ProcessPriorityClass], $Target)
    $after = $Proc.PriorityClass.ToString()
    if ($current -eq $after) { Log ("PRIORITY {0}: already {1}" -f $Who, $after) }
    else { Log ("PRIORITY {0}: {1} -> {2} (#1613)" -f $Who, $current, $after) }
  } catch {
    try {
      if (-not $Proc.HasExited) { Log ("WARN  PRIORITY {0}: could not set {1} ({2}) - continuing" -f $Who, $Target, $_.Exception.Message) }
    } catch {}
  }
}

# --- #1613 (2): the heartbeat says HOW FAR, not just how long ----------------
# "still running (N s elapsed)" cannot separate a slow pack from a stuck one.
# The issue offered two readings; this takes the ARCHIVE SIZE, read from the
# local filesystem: 7z writes its output progressively, so a growing archive
# is exactly the "how far" signal, and Get-Item costs nothing.
# The child's own read counter (Win32_Process.ReadTransferCount) was tried
# first and measured out: Get-CimInstance took ~3 s inside the heartbeat loop
# (a WMI warm-up, stalling a loop whose whole point is cadence) and returned
# nothing for the child on the pin host. Optional by construction: a call
# whose archive does not exist yet simply omits the detail -- never a throw.
function Get-PackProgressDetail([string]$ArchiveCandidate) {
  try {
    if ($ArchiveCandidate -and (Test-Path -LiteralPath $ArchiveCandidate)) {
      return ("archive {0:N1} MB" -f ((Get-Item -LiteralPath $ArchiveCandidate).Length / 1MB))
    }
  } catch {}
  return ''
}

# --- #1138: every 7z call is announced, and a long one beats a heartbeat ------
# Why Start-Process + poll instead of `& $SevenZip ...`: an engine event or
# timer cannot fire while the pipeline is blocked on a native call under
# PS 5.1, so the heartbeat has to come from a poll loop around a child
# process. Exit code flows back from $p.ExitCode; -NoNewWindow keeps the
# (silent: -bso0 -bsp0) console stream where it was. Elements containing
# spaces are pre-quoted: PS 5.1's -ArgumentList joins with spaces verbatim.
function Invoke-SevenZipLogged([string]$Label, [string[]]$Argv, [switch]$NoEcho) {
  Log ("PROGRESS {0}: 7z {1}" -f $Label, ($Argv -join ' '))
  # The archive this call writes or verifies (every call site passes it), used
  # only to report its size in the heartbeat below.
  $archiveCandidate = $Argv | Where-Object { $_ -like '*.7z' } | Select-Object -First 1
  $quoted = $Argv | ForEach-Object { if ($_ -match '\s') { '"{0}"' -f $_ } else { $_ } }
  $argString = $quoted -join ' '
  # A .cmd/.bat 7z (a stub, or a seat's shim) cannot be exec'd by
  # CreateProcess directly: route through cmd.exe /c. pwsh 7 tolerates a bare
  # .cmd, PS 5.1 does not (measured 21/11: the pack died mid-call and the
  # journal lost the outcome line). Real .exe paths never take this branch.
  $exe = $SevenZip
  if ($SevenZip -match '\.(cmd|bat)$') {
    $exe = $env:ComSpec
    if ($SevenZip -match '\s') { $SevenZip = '"{0}"' -f $SevenZip }
    $argString = '/c {0} {1}' -f $SevenZip, $argString
  }
  # Raw System.Diagnostics.Process, NOT Start-Process -PassThru: on this
  # fleet's PS 5.1 the cmdlet's returned object NEVER yields ExitCode (null in
  # every shape -- with WaitForExit, with Refresh, measured 21/11: both rc's
  # read blank and a healthy pack was quarantined as a failed night). The raw
  # Process object answers ExitCode correctly under 5.1 and pwsh 7 alike.
  # UseShellExecute=$false + redirects: the child's own words are CAPTURED
  # (#1987) and re-emitted below, so the console flow is unchanged.
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $exe
  # #1145 review — the list file carries BARE names and the script resolves
  # them from the PS location (Push-Location $CaptureDir). A raw Process does
  # NOT inherit that location: it starts in [Environment]::CurrentDirectory,
  # which Push-Location never moves -- measured 21/11 on ai-01 with a real
  # 7z: every night hit "cannot find listed file" and went QUARANTINE. Pass
  # the caller's location explicitly.
  $psi.WorkingDirectory = (Get-Location).ProviderPath
  $psi.Arguments = $argString
  $psi.UseShellExecute = $false
  $psi.CreateNoWindow = $true
  # #1987: rc=1 is 7-Zip's WARNING code, and the journal used to keep the
  # return code and drop the MESSAGE: the night of 24/12 wrote "add rc=1
  # test rc=0" and nothing else, so nobody could tell which path had raised
  # the warning, and a COMPLETE archive (150 325 entries, verified) was
  # thrown away with 42.7 GB of loose captures left on D:.
  # The two streams are read ASYNCHRONOUSLY from the start: a pipe that is
  # only drained after the child exits deadlocks on a long pack.
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  # $t0, never the Process's StartTime: under PS 5.1 a Process whose child
  # has died hands back a StartTime that breaks op_Subtraction (measured
  # 21/11 -- the second heartbeat killed the whole run with
  # $ErrorActionPreference = Stop).
  $t0 = Get-Date
  $p = [System.Diagnostics.Process]::Start($psi)
  # Drain from the start: the child's output must never sit in a full pipe
  # while the heartbeat loop waits for its exit.
  $outTask = $p.StandardOutput.ReadToEndAsync()
  $errTask = $p.StandardError.ReadToEndAsync()
  # #1613: an explicit, bounded class instead of the scheduled task's
  # inherited BelowNormal. Measured 09/12 on the hub: 0.52-0.91 MB/s inherited
  # vs 6.09 MB/s at Normal, same process.
  Set-ProcessPriorityClass -Proc $p -Target $PackPriority -Who ('7z {0}' -f $Label)
  $lastHb = $t0
  while (-not $p.HasExited) {
    Start-Sleep -Milliseconds 250
    if ($ProgressHeartbeatSec -gt 0 -and ((Get-Date) - $lastHb).TotalSeconds -ge $ProgressHeartbeatSec) {
      $lastHb = Get-Date
      $elapsed = [int]((Get-Date) - $t0).TotalSeconds
      # #1613 (2): a heartbeat that only counts seconds cannot tell a slow pack
      # from a stuck one; carry the archive size (7z grows it progressively).
      $detail = Get-PackProgressDetail -ArchiveCandidate $archiveCandidate
      if ($detail) {
        Log ("PROGRESS {0}: still running ({1:N0} s elapsed, {2})" -f $Label, $elapsed, $detail)
      } else {
        Log ("PROGRESS {0}: still running ({1:N0} s elapsed)" -f $Label, $elapsed)
      }
    }
  }
  # WaitForExit synchronizes the exit code (instant here -- the loop already
  # saw the process gone).
  $p.WaitForExit()
  # The two streams are now at EOF; the reads finish on their own. The wait
  # is bounded: a stream that does not close must not hold the night.
  $stdout = ''
  $stderr = ''
  try { if ($outTask.Wait(30000)) { $stdout = [string]$outTask.Result } } catch {}
  try { if ($errTask.Wait(30000)) { $stderr = [string]$errTask.Result } } catch {}
  # The console flow is unchanged: the child's text is re-emitted where it
  # used to land (it inherited our console), so a run redirected to a file
  # still carries it. -NoEcho is for the calls whose output is DATA (the
  # listing), never for a call whose output is a message.
  if (-not $NoEcho) {
    if ($stdout) { [Console]::Out.Write($stdout) }
    if ($stderr) { [Console]::Error.Write($stderr) }
  }
  return [pscustomobject]@{ ExitCode = $p.ExitCode; StdOut = $stdout; StdErr = $stderr }
}

# --- #1987: 7-Zip's own words, and a warning code decided on EVIDENCE -------
# 7-Zip's exit code 1 is a WARNING, not a failure: the archive is written and
# `7z t` verifies it, but something was skipped - a file that vanished between
# the enumeration and the pack, or a file held open by another process. The
# night of 24/12 threw away a COMPLETE archive on that code and kept 42.7 GB
# of loose captures on D:.
#
# The three helpers below are the evidence path:
#   Get-SevenZipWarningLines  the warnings 7-Zip wrote, bounded (first 5 and
#                              the count) - the journal keeps them;
#   Get-SevenZipArchiveIndex  the archive's OWN listing (name -> size), read
#                              with `7z l -ba`: what the archive really holds,
#                              as opposed to what we ASKED it to hold;
#   Test-ClaudishArchiveCoversLoose  the decision: every listed file that is
#                              still on disk must be in the archive, at the
#                              same size. A file that is GONE from the disk is
#                              not a fault (it is logged, bounded); a file
#                              still on disk that the archive does not hold -
#                              or holds at another size - IS a fault, and the
#                              archive is quarantined exactly as before.
function Get-SevenZipWarningLines {
    param([string]$Text, [int]$Max = 5)
    $hits = @()
    foreach ($raw in ($Text -split "`r?`n")) {
        $t = $raw.Trim()
        if (-not $t) { continue }
        if ($t -match '(?i)\b(warning|error)\b') { $hits += $t }
    }
    return @{ Count = $hits.Count; Lines = @($hits | Select-Object -First $Max) }
}

# The archive's own listing. `-ba` gives one line per entry (date, time,
# attributes, size, packed size, name) - a listing of 150 325 entries stays a
# 150 325-line text instead of the 750 000 lines `-slt` would print.
# A listing that cannot be parsed yields an EMPTY index, and an empty index
# fails the evidence rule (every listed file is "missing") -> the archive is
# quarantined: the safe side, and the behaviour of 24/12.
function Get-SevenZipArchiveIndex {
    param([string]$ArchivePath)
    $index = @{}
    $leaf = Split-Path $ArchivePath -Leaf
    $r = Invoke-SevenZipLogged -Label ("listing {0}" -f $leaf) -Argv @('l', '-ba', '-bsp0', $ArchivePath) -NoEcho
    if ($r.ExitCode -ne 0) { Log ("WARN  7z listing {0}: rc={1} - the archive cannot be read, it cannot be accepted" -f $leaf, $r.ExitCode); return $null }
    foreach ($raw in ($r.StdOut -split "`r?`n")) {
        # A SOLID archive leaves the "Compressed" column EMPTY from the second
        # entry on: 7-Zip charges the whole solid block to its first file. A
        # line that REQUIRES that column therefore reads ONE entry out of five
        # (measured with the real 7-Zip, 25/12) and the whole day goes to
        # quarantine.
        # The packed size is thus OPTIONAL: digits when 7-Zip printed them,
        # and the name follows either way. The names this script packs are
        # req-*/resp-* (the enumeration regex near the top of this file), so a
        # name never starts with a digit: the two readings cannot collide.
        $m = [regex]::Match($raw, '^\S+\s+\S+\s+\S+\s+(?<size>\d+)\s+(?:\d+\s+)?(?<name>.+)$')
        if ($m.Success) { $index[$m.Groups['name'].Value.Trim()] = [long]$m.Groups['size'].Value }
    }
    Log ("LISTING {0}: {1} entr(y/ies) read from the archive itself" -f $leaf, $index.Count)
    return $index
}

# The decision. $Index is the archive's own listing (name -> size),
# $ListedNames the names 7-Zip was given (the list file), $CaptureDir where
# the loose files live.
function Test-ClaudishArchiveCoversLoose {
    param([hashtable]$Index, [string[]]$ListedNames, [string]$CaptureDir)
    $vanished = @()
    $missing = @()
    $sizeMismatch = @()
    foreach ($name in $ListedNames) {
        $path = Join-Path $CaptureDir $name
        # ONE stat per file: the loose set can hold 150 000 files, and a
        # second stat per file doubles the night's I/O for nothing.
        $item = $null
        try { $item = Get-Item -LiteralPath $path -ErrorAction Stop } catch { $item = $null }
        if (-not $item) { $vanished += $name; continue }
        $onDisk = [long]$item.Length
        if (-not $Index.ContainsKey($name)) { $missing += $name; continue }
        if ([long]$Index[$name] -ne $onDisk) { $sizeMismatch += $name }
    }
    return [pscustomobject]@{
        Accept      = ($missing.Count -eq 0 -and $sizeMismatch.Count -eq 0)
        Checked     = @($ListedNames).Count
        Vanished    = @($vanished)
        Missing     = @($missing)
        SizeMismatch = @($sizeMismatch)
    }
}

# --- #1337: lane-series ingestion, NEVER counted in $errors -----------------
# A failed ingestion must not fail the compaction (the archives are what the
# night owes), but it must be VISIBLE: a silent skip is exactly how the store
# went a month stale. So every outcome writes one LANE-SERIES line, and a
# failure is a WARN that the journal keeps, outside the errors= contract.
function ConvertTo-ProcessArg([string]$s) {
  if ($s -notmatch '[\s"]') { return $s }
  # CommandLineToArgvW: backslashes are literal unless they precede a quote,
  # so double those (the closing quote included) and escape embedded quotes.
  $e = $s -replace '(\\*)"', '$1$1\"'
  $e = $e -replace '(\\+)$', '$1$1'
  return '"' + $e + '"'
}

function Invoke-LaneSeriesIngest([string]$Store, [string]$ArchivesDir, [string]$LooseDir,
                                 [string]$LooseDate, [int]$TimeoutSec, [string]$PythonExe) {
  $matrix = Join-Path $PSScriptRoot 'lane-matrix.py'
  if (-not (Test-Path -LiteralPath $matrix)) { Log ("WARN  LANE-SERIES skipped: {0} not found" -f $matrix); return }
  if (-not $PythonExe) {
    $cmd = Get-Command python -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($cmd) { $PythonExe = $cmd.Source }
  }
  if (-not $PythonExe) { Log "WARN  LANE-SERIES skipped: no python on PATH (set -LaneSeriesPython)"; return }
  $argv = @('-I', $matrix, '--store', $Store, '--archives-dir', $ArchivesDir,
            '--loose-dir', $LooseDir, '--loose-date', $LooseDate, '--top', '1')
  $argString = (($argv | ForEach-Object { ConvertTo-ProcessArg $_ }) -join ' ')
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $PythonExe
  $psi.Arguments = $argString
  if ($PythonExe -match '\.(cmd|bat)$') {
    # A shim interpreter (pyenv-win ships python.bat) goes through cmd.exe, as
    # Invoke-SevenZipLogged does for a .cmd 7z. /s strips exactly the outer
    # quote pair, so quoted paths inside the command line survive.
    $psi.FileName = $env:ComSpec
    $psi.Arguments = '/d /s /c "{0} {1}"' -f (ConvertTo-ProcessArg $PythonExe), $argString
  }
  $psi.UseShellExecute = $false
  $psi.CreateNoWindow = $true
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $psi.StandardOutputEncoding = [System.Text.Encoding]::UTF8
  $psi.StandardErrorEncoding = [System.Text.Encoding]::UTF8
  $psi.EnvironmentVariables['PYTHONIOENCODING'] = 'utf-8'
  $t0 = Get-Date
  try { $p = [System.Diagnostics.Process]::Start($psi) }
  catch { Log ("WARN  LANE-SERIES failed to start ({0}): {1}" -f $PythonExe, $_.Exception.Message); return }
  try {
    # Both streams drained asynchronously: a child that fills one pipe while we
    # wait on the other would otherwise deadlock until the bound.
    $outTask = $p.StandardOutput.ReadToEndAsync()
    $errTask = $p.StandardError.ReadToEndAsync()
    if (-not $p.WaitForExit($TimeoutSec * 1000)) {
      # Tree kill: under the cmd.exe route the interpreter is a grandchild, and
      # PS 5.1's Process.Kill() has no tree form. taskkill /T covers both.
      Stop-LaneSeriesChild $p
      Log ("WARN  LANE-SERIES timed out after {0} s -> killed (not counted in errors=; known days are skipped, the next run resumes)" -f $TimeoutSec)
      return
    }
    $p.WaitForExit()
    $secs = [int]((Get-Date) - $t0).TotalSeconds
    if ($p.ExitCode -eq 0) {
      $first = @(($outTask.Result -split "`r?`n") | Where-Object { $_ }) | Select-Object -First 1
      Log ("LANE-SERIES ok ({0} s): {1}" -f $secs, $first)
    } else {
      $last = @(($errTask.Result -split "`r?`n") | Where-Object { $_ }) | Select-Object -Last 1
      Log ("WARN  LANE-SERIES failed rc={0} ({1} s, not counted in errors=): {2}" -f $p.ExitCode, $secs, $last)
    }
  } catch {
    # A throw once the child is running (a timeout WaitForExit refuses, a .NET
    # failure) must not orphan it: tree kill, then the call site logs it.
    Stop-LaneSeriesChild $p
    throw
  }
}

function Stop-LaneSeriesChild([System.Diagnostics.Process]$Child) {
  try { if (-not $Child.HasExited) { & taskkill.exe /T /F /PID $Child.Id 2>&1 | Out-Null } } catch {}
  try { if (-not $Child.HasExited) { $Child.Kill() } } catch {}
}

# --- Q85 / #1095 review: an unset Drive root must COUNT, not vanish ----------
# The root is SEAT configuration, which is why the repo default had to go. But
# on a seat that has archived off-site before, an unset value is a
# configuration REGRESSION, and a silent skip is exactly the degradation a
# monitor keyed on `END (errors=N)` cannot see: the night logs a clean END
# while no off-site copy was made and the retention purge (correctly) keeps
# every local archive. The proof of history has two forms (see the block
# below): a LOCAL marker written on every confirmed off-site copy — written
# only after a size+sha confirmation, never on intent — and, retroactively,
# the journal lines every past upload already left. A seat that never archived
# off-site stays errors=0 (a fresh install owes nobody an off-site copy).
$errors = 0
$offSiteMarker = Join-Path $ArchiveDir '.offsite-state.json'
function Set-OffSiteMarker([string]$MarkerPath, [string]$DestDir) {
  $line = ("{0}|{1}" -f (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ'), $DestDir)
  try { [System.IO.File]::WriteAllText($MarkerPath, $line, (New-Object System.Text.UTF8Encoding($false))) } catch {}
}
if (-not $GDriveDir) {
  # Two proofs of history, because the marker is NEW: an existing seat has
  # uploaded for months and carries no marker yet, so the first night after
  # this lands must already count. The journal line is the retroactive proof
  # (every run writes it after a size+sha confirmation); the marker is the
  # durable one (it survives log rotation and a deleted journal).
  $offSiteProof = ''
  if (Test-Path -LiteralPath $offSiteMarker) {
    try { $offSiteProof = ([System.IO.File]::ReadAllText($offSiteMarker)).Trim() } catch {}
  }
  if (-not $offSiteProof -and (Test-Path -LiteralPath $logFile)) {
    try {
      $hit = Select-String -LiteralPath $logFile -Pattern 'GDRIVE .*(uploaded|re-uploaded|already current)' -List -ErrorAction Stop
      if ($hit) { $offSiteProof = 'compaction.log: ' + $hit.Line.Trim() }
    } catch {}
  }
  if ($offSiteProof) {
    $errors++
    Log ("ERROR GDriveDir unset but this seat archived off-site before ({0}) - off-site deferred, END counts this night as failed (Q85: the Drive root is seat config; set CLAUDISH_GDRIVE_ROOT)" -f $offSiteProof)
  }
}

# #322/#741: move an unreadable or partial archive out of the CANONICAL name.
# Rename only, never delete: the suffix goes AFTER ".7z" so the captures-*.7z
# filter, the day parser and every reader exclude it structurally, and the
# quarantined-partial purge below is the only pass that may remove one (and
# only with an off-site proof). Returns Ok + the new leaf name, or Ok=$false
# with the message when the rename itself failed -- the caller escalates.
function Invoke-ArchiveQuarantine([string]$Path) {
  $qTs = (Get-Date).ToUniversalTime().ToString('yyyyMMddTHHmmss')
  $qPath = "$Path.partial-$qTs"
  $n = 1
  while (Test-Path -LiteralPath $qPath) { $n++; $qPath = "$Path.partial-$qTs-$n" }
  try {
    Rename-Item -LiteralPath $Path -NewName (Split-Path $qPath -Leaf) -ErrorAction Stop
    return [pscustomobject]@{ Ok = $true; Name = (Split-Path $qPath -Leaf); Error = '' }
  } catch {
    return [pscustomobject]@{ Ok = $false; Name = ''; Error = $_.Exception.Message }
  }
}

# --- preconditions -----------------------------------------------------------
# Namespace policy FIRST: refuse before archiving, never after uploading. A run
# that joins the shared off-site directory anonymously overwrites another
# machine's archive for the same day and then purges its own local copy, so the
# day is lost everywhere — and that is the DEFAULT configuration, which is why
# the refusal has to be the default too.
$archivePolicy = Get-CaptureArchivePolicy -GDriveDir $GDriveDir -MachineTag $MachineTag `
                   -AllowUntaggedSharedArchive:$AllowUntaggedSharedArchive
if (-not $archivePolicy.Ok) { Log ("FATAL: {0}" -f $archivePolicy.Reason); exit 3 }
$MachineTag = $archivePolicy.MachineTag
Log ("NAMESPACE {0}" -f $archivePolicy.Reason)

# 7z resolution (#214): never a single hardcoded path. An explicit -SevenZip is
# honoured when it exists; when it does not, the built-in candidates are tried
# (and the miss is warned about) so a churned launcher cannot kill the night.
# The failure path NAMES every path probed - a bare "7z not found at <path>" left
# the 2026-09-22 operator guessing which of two hardcodes was the live one.
$candidates = @(Get-SevenZipCandidates -Extra $SevenZipCandidates)
$sevenZipOnPath = Get-Command 7z -ErrorAction SilentlyContinue
if ($sevenZipOnPath -and $sevenZipOnPath.Source) { $candidates += $sevenZipOnPath.Source }
$sevenZipResolved = Resolve-SevenZipPath -Explicit $SevenZip -Candidates $candidates -NoFallback:$NoSevenZipFallback
if (-not $sevenZipResolved.Path) {
  Log ("FATAL: 7z not found - tried: {0}" -f (($sevenZipResolved.Tried) -join '; ')); exit 2
}
if ($sevenZipResolved.ExplicitMissing) {
  Log ("WARN  -SevenZip '{0}' does not exist -> resolved to {1}" -f $SevenZip, $sevenZipResolved.Path)
}
$SevenZip = $sevenZipResolved.Path
Log ("SEVENZIP {0} (source={1})" -f $SevenZip, $sevenZipResolved.Source)

if (-not (Test-Path -LiteralPath $CaptureDir)) { Log "FATAL: capture dir not found: $CaptureDir"; exit 2 }
if (-not (Test-Path -LiteralPath $ArchiveDir)) { New-Item -ItemType Directory -Path $ArchiveDir -Force | Out-Null }

# #1403: a negative preset ceiling is a misconfigured seat, never a failed
# night. Read as 0 (off), so every pack takes the proven day preset.
if ($SmallSetMaxMB -lt 0) {
  Log ("WARN  -SmallSetMaxMB {0} is negative -> read as 0 (the day preset for every pack)" -f $SmallSetMaxMB)
  $SmallSetMaxMB = 0
}
# #1806: same doctrine for the day preset's threads. Out of 1-8 is read as the
# proven 8; a seat can lower it, never raise it past the measured bound.
if ($DayPackThreads -lt 1 -or $DayPackThreads -gt 8) {
  Log ("WARN  -DayPackThreads {0} is outside 1-8 -> read as 8 (the measured bound)" -f $DayPackThreads)
  $DayPackThreads = 8
}

# --- mode selection (#1152 c) -------------------------------------------------
# Nightly (the default, unchanged): archive any day strictly older than
# (todayUTC - (KeepDays-1)). Slot mode: archive the loose captures OLDER than
# the rolling W window, whatever their day, grouped by filename day so each
# slice lands in ITS day's part. Both paths feed the SAME pack loop below —
# only the target set and the archive name differ.
$nowUtc = (Get-Date).ToUniversalTime()
$slotHHmm = ''
if ($SlotMode) {
  $slotHHmm = $nowUtc.ToString('HHmm')
  $ageCutoff = $nowUtc.AddHours(-[Math]::Max(0, $RollingWindowHours))
  $mtimeCutoff = $nowUtc.AddMinutes(-[Math]::Max(0, $MinLooseAgeMinutes))
  Log ("START slot compaction CaptureDir=$CaptureDir W={0}h mtimeGuard={1}min slot(UTC)={2}" -f $RollingWindowHours, $MinLooseAgeMinutes, $slotHHmm)
} else {
  $cutoff = $nowUtc.Date.AddDays(-([Math]::Max(0, $KeepDays - 1)))
  Log "START compaction CaptureDir=$CaptureDir KeepDays=$KeepDays cutoff(UTC)=$($cutoff.ToString('yyyy-MM-dd'))"
}

# --- enumerate loose captures, group by their filename date (UTC) ------------
$rx = '^(req|resp)-.*?(?<d>\d{4}-\d{2}-\d{2})T\d{2}-\d{2}-\d{2}'
$rxTs = '^(req|resp)-.*?(?<ts>\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2})'
$loose = Get-ChildItem -LiteralPath $CaptureDir -File | Where-Object { $_.Name -match $rx }
if (-not $loose) { Log "nothing to do (0 loose capture files)"; Log ("END (errors={0})" -f $errors); exit $errors }

$byDay = @{}
$slotSkippedYoung = 0; $slotSkippedFreshMtime = 0
foreach ($f in $loose) {
  if ($f.Name -match $rx) {
    # Capture the day group NOW: the slot block below re-matches and resets
    # $matches (same trap the lib's Get-CapturePartialInfo documents).
    $d = $matches['d']
    if ($SlotMode) {
      # The filename ts is the capture time (the writer derives it from the
      # request); the mtime is the write time. Age keys on the FILENAME ts —
      # a copy or a re-touch must not move a capture out of (or into) the
      # window — while the still-open guard keys on MTIME, the only signal
      # that says "a writer may hold this file right now".
      if (-not ($f.Name -match $rxTs)) { continue }
      $ts = [datetime]::ParseExact($matches['ts'], 'yyyy-MM-ddTHH-mm-ss', [System.Globalization.CultureInfo]::InvariantCulture)
      if ($ts -ge $ageCutoff) { $slotSkippedYoung++; continue }
      if ($f.LastWriteTimeUtc -gt $mtimeCutoff) { $slotSkippedFreshMtime++; continue }
    }
    if (-not $byDay.ContainsKey($d)) { $byDay[$d] = New-Object System.Collections.ArrayList }
    [void]$byDay[$d].Add($f)
  }
}

if ($SlotMode) {
  $daysToArchive = $byDay.Keys | Sort-Object
  Log ("SLOT selection: {0} day-group(s) eligible; skipped {1} file(s) younger than W, {2} file(s) with a fresh mtime (<{3} min, never packed)" -f $byDay.Count, $slotSkippedYoung, $slotSkippedFreshMtime, $MinLooseAgeMinutes)
  if (-not $daysToArchive) { Log "nothing to do (no loose capture older than the W window)"; Log ("END (errors={0})" -f $errors); exit $errors }
} else {
  $daysToArchive = $byDay.Keys | Where-Object { [datetime]::ParseExact($_, 'yyyy-MM-dd', $null) -lt $cutoff } | Sort-Object
  if (-not $daysToArchive) { Log "nothing to do (no completed past days; newest is kept loose)"; Log ("END (errors={0})" -f $errors); exit $errors }
}

# --- single-writer lock (#741) ------------------------------------------------
# Everything below MUTATES the archive directory, and two runs can reach it at
# once: the scheduled night (02:47 local) and a manual run. Measured 27->28/10:
# the second pack died rc=2 in 93 s on a file the first still held, and that
# night produced NO archive at all. Task Scheduler's -MultipleInstances
# IgnoreNew only serialises the SCHEDULER against itself.
#
# Acquired here, after the early "nothing to do" exits, so a no-op run never
# blocks a real one. Released explicitly at the single exit below; a crash or a
# kill leaves the file behind on purpose -- the next run steals it on pid
# liveness, so an unattributed corpse can never wedge the night (the ceiling in
# Get-CompactionLockDecision covers pid recycling on top of that).
$lockPath = Join-Path $ArchiveDir '.compress-captures.lock'
if (Test-Path -LiteralPath $lockPath) {
  $lockRaw = ''
  try { $lockRaw = [System.IO.File]::ReadAllText($lockPath) } catch {}
  $lockInfo = ConvertFrom-CompactionLockContent -Content $lockRaw
  $lockPid = 0; $lockAgeSec = 0L; $lockAlive = $false
  if ($lockInfo) {
    $lockPid    = $lockInfo.Pid
    $lockAgeSec = $lockInfo.AgeSec
    # A torn write can leave a readable pid with no readable timestamp. Falling
    # back to the FILE's mtime keeps the age real: WriteAllText never appends,
    # so mtime marks the acquisition. Without this, such a lock would report
    # age 0 forever and a live pid would wait for all eternity.
    if (-not $lockInfo.HasStart) {
      try {
        $mtime = (Get-Item -LiteralPath $lockPath -ErrorAction Stop).LastWriteTimeUtc
        $lockAgeSec = [long][Math]::Max(0, ((Get-Date).ToUniversalTime() - $mtime).TotalSeconds)
      } catch {}
    }
    # A pid we cannot query is assumed LIVE: the ceiling still bounds the wait,
    # whereas a wrong "gone" would put two runs on the same canonical name.
    try { $lockAlive = [bool](Get-Process -Id $lockPid -ErrorAction SilentlyContinue) }
    catch { $lockAlive = $true }
  }
  $lockVerdict = Get-CompactionLockDecision -LockExists $true -LockPid $lockPid `
                   -LockAgeSec $lockAgeSec -PidAlive $lockAlive
  # Our own pid in the file is a re-entrant run (dot-sourced, or a caller that
  # invoked us from a process which already holds it): waiting on ourselves
  # would be a permanent SKIP.
  if ($lockInfo -and $lockInfo.Pid -eq $PID) {
    $lockVerdict = [pscustomobject]@{ Action = 'take'; Reason = 're-entrant (this very process)' }
  }
  if ($lockVerdict.Action -eq 'wait') {
    Log ("LOCK held: {0} -> this run exits without touching anything (the holder is doing this night's work)" -f $lockVerdict.Reason)
    Log ("END (errors={0})" -f $errors)
    exit $errors
  }
  if ($lockVerdict.Action -eq 'steal') { Log ("WARN  stale lock stolen: {0}" -f $lockVerdict.Reason) }
}
try {
  [System.IO.File]::WriteAllText($lockPath, ("{0}|{1}|{2}" -f $PID, (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ'), $env:COMPUTERNAME), (New-Object System.Text.UTF8Encoding($false)))
} catch {
  Log ("WARN  cannot write the single-writer lock ({0}) - continuing, serialised by nothing but the scheduler" -f $_.Exception.Message)
}

$totalRaw = 0L; $totalArch = 0L; $totalFiles = 0   # $errors is seeded above (Q85 precheck) and only ever increments

foreach ($day in $daysToArchive) {
  $files = $byDay[$day]
  $rawBytes = ($files | Measure-Object -Property Length -Sum).Sum
  # Slot mode packs this slice into the DAY'S PART named for this pass; the
  # nightly path keeps the day's canonical. Everything downstream (probe,
  # quarantine, pack, verify, off-site, loose purge) is name-agnostic.
  $archiveLeaf = if ($SlotMode) { Get-CapturePartName -Day $day -SlotHHmm $slotHHmm -MachineTag $MachineTag }
                 else           { Get-CaptureArchiveName -Day $day -MachineTag $MachineTag }
  $archivePath = Join-Path $ArchiveDir $archiveLeaf

  # #1355: an archive that already has an off-site copy is CLOSED. Appending
  # this run's late files changes its size, and the #208 guard then reads this
  # run's own earlier upload as another producer: the copy is refused, the loose
  # file is deleted anyway, and the off-site archive lacks it for good (measured
  # on the hub, captures-2026-11-30, 02/12). Late files therefore go to a fresh
  # day PART: the canonical and its off-site copy stay byte-identical, and every
  # downstream pass (probe, upload, manifest, retention, readers) already knows
  # day parts (#1152 c). A destination is only trusted as "already off-site"
  # when the drive is reachable to look at it -- AND only when it proves to be
  # THIS archive's copy. The proof is the #389 deposit record: a manifest entry
  # for this archive name whose recorded byte count equals the live destination.
  # Anything else (no record, size divergence) is the #208 case of a name owned
  # by another producer, and keeps its REFUSE untouched -- the local archive's
  # own size is no proof, since KeepLocalDays may already have purged it.
  if ($GDriveDir -and (Test-Path -LiteralPath $GDriveDir)) {
    $offsiteDest = Join-Path $GDriveDir (Split-Path $archivePath -Leaf)
    $ownCopy = $false
    if (Test-Path -LiteralPath $offsiteDest) {
      $lateManifest = Read-ShaManifest -Path (Get-ShaManifestPath -GDriveDir $GDriveDir -MachineTag $MachineTag)
      $lateRec = $null
      if ($lateManifest.Entries.ContainsKey($archiveLeaf)) { $lateRec = $lateManifest.Entries[$archiveLeaf] }
      if ($lateRec -and [long]$lateRec.bytes -eq (Get-Item -LiteralPath $offsiteDest).Length) { $ownCopy = $true }
    }
    if ($ownCopy) {
      $lateLeaf = $null
      for ($mi = 0; $mi -lt 1440; $mi++) {
        $slot = $nowUtc.AddMinutes($mi).ToString('HHmm')
        $candidate = Get-CapturePartName -Day $day -SlotHHmm $slot -MachineTag $MachineTag
        if (-not (Test-Path -LiteralPath (Join-Path $ArchiveDir $candidate)) -and
            -not (Test-Path -LiteralPath (Join-Path $GDriveDir $candidate))) { $lateLeaf = $candidate; break }
      }
      if (-not $lateLeaf) {
        $errors++
        Log ("ERROR {0}: no free day-part slot (1440 taken locally and off-site) -> {1} loose file(s) KEPT for the next run" -f $day, $files.Count)
        continue
      }
      Log ("LATE {0}: {1} already off-site -> {2} file(s) go to a fresh part {3} (an uploaded archive is never appended to, #1355)" -f $day, $archiveLeaf, $files.Count, $lateLeaf)
      $archiveLeaf = $lateLeaf
      $archivePath = Join-Path $ArchiveDir $lateLeaf
    }
  }

  if ($PSCmdlet.ShouldProcess("$($files.Count) files for $day", "7z archive -> $archivePath then purge loose after the off-site copy")) {
    # --- #741: probe the canonical BEFORE appending to it -------------------
    # The 27->28/10 night found a pack truncated the night before still sitting
    # under the CANONICAL name. `7z a` refuses that corpse (rc=2 in 18 s), the
    # run quarantined it only AFTERWARDS, and the night's archive was lost --
    # one whole night paid for a file a two-second `7z t` would have moved
    # aside. Probing first turns that into a successful night.
    # `a` on a VALID canonical is a legitimate incremental update (measured
    # 35:1 on a re-run), so this acts only when the probe is RED.
    if (Test-Path -LiteralPath $archivePath) {
      $preRc = (Invoke-SevenZipLogged -Label ("probe {0}" -f $day) -Argv @('t', '-bso0', '-bsp0', $archivePath)).ExitCode
      if ($preRc -ne 0) {
        $q = Invoke-ArchiveQuarantine -Path $archivePath
        if ($q.Ok) {
          Log ("QUARANTINE {0}: canonical archive fails 7z t (rc={1}) -> renamed to {2}, packing fresh" -f $day, $preRc, $q.Name)
        } else {
          Log ("WARN  {0}: canonical archive fails 7z t (rc={1}) and the quarantine rename failed ({2}) - the pack below will likely fail too" -f $day, $preRc, $q.Error)
        }
      }
    }

    # Write an exact file list (bare names, no BOM) for 7z's @listfile.
    $listFile = Join-Path $env:TEMP ("claudish-compact-$day-{0}.lst" -f $PID)
    [System.IO.File]::WriteAllLines($listFile, ($files | ForEach-Object { $_.Name }), (New-Object System.Text.UTF8Encoding($false)))

    Push-Location $CaptureDir
    try {
      # LZMA2, with a BOUND on dictionary and threads: an unattended nightly job
      # must never starve the machine. Measured 06/11 (jsboige/Maintenance#281):
      # -md=128m -mmt=on reached 15.2 G of commit (99.8 % charge, pagefile
      # pushed 80 -> 91.8 GB, machine unresponsive ~3 h, user reboot) — the
      # "~1.5 GB" the old comment claimed was refuted by measurement (4th
      # occurrence of the signature, first fatal one).
      # #1403: the METHOD switches are Get-CapturePackPreset's, chosen by this
      # set's RAW size (never the archive's: an append is a pack of the appended
      # bytes). Measured figures of both presets:
      #   DAY   -mx=9 -md=32m -mfb=273 -mmt=8 (a set over -SmallSetMaxMB).
      #     ai-01 06/11, 629 MB of real captures, 1 315 files: peak private
      #     bytes 2.46 G, working set 1.83 G, ratio 91.6:1.
      #     po-2026 05/12, real captures, mean of 2 runs: 24 MB 6.4 s / 303 MB /
      #     28:1; 105 MB 29.9 s / 378 MB / 48:1; 355 MB 42.9 s / 1750 MB / 121:1.
      #     ONE thread from 24 to 112 MB (process CPU / wall 1.03-1.09), 2.7-3.0
      #     at 355-368 MB.
      #   SMALL -mx=3 -md=8m -mfb=64 -mmt=1 (a set up to -SmallSetMaxMB).
      #     Same sets, same runs: 24 MB 0.9 s / 62 MB / 21:1; 105 MB 3.2 s /
      #     62 MB / 35:1; 355 MB 7.2 s / 62 MB / 101:1. One thread whatever the
      #     set, so 62 MB is the whole peak.
      # (wall / peak private bytes in MB / ratio. `scripts/capture-preset-bench.ps1`
      # measures them again on any set.) On a set up to the ceiling the small
      # archive is 31-41 % larger than the day one - at most 0.81 MB more on
      # the sets measured - for a pack 7-14x faster.
      # The thread count is fixed in both, so the peak does not grow with the
      # core count. That is ~6x under the incident and under the 4 G guard
      # below, but NOT "under 1 G" for the day preset: re-measure before writing
      # a smaller figure here.
      # The cost is a lower ratio on redundancy farther apart than the dictionary,
      # visible in the SUMMARY ratio line. Maintenance's commit-famine guard (armed
      # 06/11, kills a claudish-captures 7z >= 4 G in famine) stays the backstop,
      # not the fix.
      # NB: no `--` here — 7-Zip's `--` stops @listfile parsing too, which would
      # make it treat the list as a literal filename. The archive path and the
      # @list arg are both safe (no leading `-`), so `--` is unnecessary.
      $packPreset = Get-CapturePackPreset -RawBytes $rawBytes -SmallSetMaxMB $SmallSetMaxMB -DayThreads $DayPackThreads
      Log ("PRESET {0}: {1} (raw {2:N1} MB, small-set ceiling {3} MB) day-threads {4}" -f $day, $packPreset.Name, ($rawBytes/1MB), $SmallSetMaxMB, $DayPackThreads)
      $addRun  = Invoke-SevenZipLogged -Label ("pack {0}" -f $day) -Argv (@('a', '-t7z') + $packPreset.Switches + @('-bso0', '-bsp0', $archivePath, "@$listFile"))
      $testRun = Invoke-SevenZipLogged -Label ("verify {0}" -f $day) -Argv @('t', '-bso0', '-bsp0', $archivePath)
      $addRc  = $addRun.ExitCode
      $testRc = $testRun.ExitCode
      # #1987: the list file is what 7-Zip was actually given. It is read
      # HERE, before the finally removes it: the evidence rule compares the
      # archive's OWN listing against it.
      $listedNames = @()
      try { $listedNames = @([System.IO.File]::ReadAllLines($listFile)) } catch { $listedNames = @() }
    } finally {
      Pop-Location
      Remove-Item -LiteralPath $listFile -Force -ErrorAction SilentlyContinue
    }

    # #1987: 7-Zip's rc=1 is a WARNING, not a failure. The archive is accepted
    # only on EVIDENCE: every listed file that is STILL on disk must be in the
    # archive, at the same size. A file that is gone from the disk is not a
    # fault (it is logged, bounded); a file still on disk that the archive does
    # not hold - or holds at another size - IS a fault, and the archive is
    # quarantined exactly as before. rc >= 2 stays fatal, unchanged.
    $packAccepted = ($addRc -eq 0 -and $testRc -eq 0 -and (Test-Path -LiteralPath $archivePath))
    $archiveIndex = $null
    if ($addRc -ne 0) {
      # The warnings 7-Zip wrote are KEPT in the journal: the night of 24/12
      # recorded the return code and nothing else, and no one could tell
      # which path had raised the warning.
      $warn = Get-SevenZipWarningLines -Text ("{0}`n{1}" -f $addRun.StdOut, $addRun.StdErr)
      $warnText = ''
      if (@($warn.Lines).Count -gt 0) { $warnText = (" - first {0}: {1}" -f @($warn.Lines).Count, (@($warn.Lines) -join ' | ')) }
      Log ("WARN  7z pack {0}: rc={1}, {2} warning line(s) from 7z{3}" -f $day, $addRc, $warn.Count, $(if ($warnText) { $warnText } else { ' (none captured)' }))
    }
    if (-not $packAccepted -and $addRc -eq 1 -and $testRc -eq 0 -and (Test-Path -LiteralPath $archivePath)) {
      $archiveIndex = Get-SevenZipArchiveIndex -ArchivePath $archivePath
      if ($archiveIndex) {
        $evidence = Test-ClaudishArchiveCoversLoose -Index $archiveIndex -ListedNames $listedNames -CaptureDir $CaptureDir
        if ($evidence.Accept) {
          $packAccepted = $true
          Log ("ACCEPT {0}: 7z add rc=1 (warning), 7z t rc=0, and the archive holds every listed file still on disk ({1} checked, {2} already gone from the disk) - the archive is KEPT and the loose files are reclaimed from the archive's own listing" -f $day, $evidence.Checked, @($evidence.Vanished).Count)
          if (@($evidence.Vanished).Count -gt 0) {
            $v = @($evidence.Vanished | Select-Object -First 5)
            $more = ''
            if (@($evidence.Vanished).Count -gt 5) { $more = ', ...' }
            Log ("WARN  {0}: {1} listed file(s) were gone from the disk before 7z packed them: {2}{3}" -f $day, @($evidence.Vanished).Count, ($v -join ', '), $more)
          }
        } else {
          # The FAULT is named, and the two faults are counted apart: a file
          # the archive does not hold (7z could not read it) is a different
          # remedy from a file it holds at another size (it changed).
          $missNames = @($evidence.Missing | Select-Object -First 5)
          $sizeNames = @($evidence.SizeMismatch | Select-Object -First 5)
          Log ("REFUSE {0}: 7z add rc=1 (warning), 7z t rc=0, but the archive does NOT hold every listed file still on disk ({1} missing, {2} held at another size) - quarantined; missing: {3}; at another size: {4}" -f $day, @($evidence.Missing).Count, @($evidence.SizeMismatch).Count, ($missNames -join ', '), ($sizeNames -join ', '))
          $archiveIndex = $null
        }
      } else {
        Log ("REFUSE {0}: 7z add rc=1 (warning), 7z t rc=0, but the archive's own listing could not be read - quarantined" -f $day)
      }
    }

    if ($packAccepted) {
      $archBytes = (Get-Item -LiteralPath $archivePath).Length
      $ratio = if ($archBytes -gt 0) { [Math]::Round($rawBytes / $archBytes, 1) } else { 0 }
      # NB: the loose originals are NOT deleted here any more (#741). They are
      # purged at the END of this day's block, after the off-site upload and its
      # manifest record. The old order deleted them first, so anything holding
      # one of them open (a req-*.json read by a Python scanner -- CPython's
      # open() does not share FILE_SHARE_DELETE) killed the run BETWEEN the two
      # and left the day half-deleted with no off-site copy.
      Log ("OK  {0}: {1} files, {2:N1} MB -> {3:N1} MB ({4}:1), archive verified" -f `
           $day, $files.Count, ($rawBytes/1MB), ($archBytes/1MB), $ratio)
      $totalRaw += $rawBytes; $totalArch += $archBytes; $totalFiles += $files.Count

      # --- off-site backup (Google Drive Desktop mount, plain file copy) ------
      # #1355: what the loose purge below may assume. 'confirmed' = this run
      # deposited, or found idempotent, the very bytes the archive holds.
      # 'deferred' = the Drive is not configured or not mounted; the local
      # archive is then the day's home and the re-upload pass ships it later.
      # 'failed' = a refuse, a size or SHA mismatch, or a copy error: the only
      # copy is local, so no loose file may be deleted. Failed is the default
      # whenever the Drive is configured, so a path that does not explicitly
      # confirm keeps the loose files.
      $offsiteState = 'none'
      if ($GDriveDir) { $offsiteState = 'failed' }
      $offsiteWhy = 'off-site not confirmed'
      # Non-fatal: if the Drive isn't mounted (laptop offline, G: missing) or
      # the copy fails, we log a WARN and continue. The local archive already
      # exists (verified), so we never lose data — only the off-site copy is
      # deferred. The retention purge block below will NOT delete local archives that
      # aren't confirmed on GDrive, so a missed upload retries the next night.
      if ($GDriveDir) {
        if (Test-Path -LiteralPath $GDriveDir) {
          # Read the destination AS IT EXISTS PRIOR TO THE WRITE (#208). The forced
          # overwrite below must never replace a different producer's file: a
          # different size on a name this run owns means someone else wrote it, and
          # the post-copy confirmation cannot catch it (it would compare against
          # the very bytes this run just wrote). Refuse -> no copy; the retention
          # purge below requires an exact size match, so the local archive
          # survives and the next run re-runs the decision.
          $dest = Join-Path $GDriveDir (Split-Path $archivePath -Leaf)
          $destItem = Get-Item -LiteralPath $dest -ErrorAction SilentlyContinue
          $destBytes = 0L
          if ($destItem) { $destBytes = $destItem.Length }
          # #1402: the sha manifest decides the WORDING of a size refusal, never
          # the action. THIS site is already shielded by #1355 above: when the
          # destination is this seat's own deposit at its recorded size, $ownCopy
          # is true, the loose files go to a fresh day part and no refusal is
          # reached at all. Measured (05/12): the four hub nights that said
          # "another producer owns this name" came from the re-upload pass, which
          # carries the own-deposit wording; adding it here was unreachable and
          # was removed rather than kept as dead code.
          $verdict = Get-OffsiteWriteVerdict -DestExists ([bool]$destItem) -DestBytes $destBytes -LocalBytes $archBytes
          if ($verdict.Action -eq 'refuse') {
            $errors++
            $offsiteState = 'failed'
            $offsiteWhy = 'off-site refused (destination owned by another producer)'
            Log ("REFUSE {0}: off-site {1} -> local kept, purge will skip, NOT overwritten" -f $day, $verdict.Reason)
          } elseif ($verdict.Action -eq 'idempotent') {
            $offsiteState = 'confirmed'
            $offsiteWhy = 'off-site already current'
            Log ("GDRIVE {0}: already current ({1} bytes), idempotent - no copy needed" -f $day, $archBytes)
            Set-OffSiteMarker $offSiteMarker $GDriveDir
          } else {
            try {
              Copy-Item -LiteralPath $archivePath -Destination $GDriveDir -Force -ErrorAction Stop
              # Confirm the copy landed with matching size before trusting it.
              if ((Test-Path -LiteralPath $dest) -and (Get-Item -LiteralPath $dest).Length -eq $archBytes) {
                # #389: size equality is not content equality. Hash BOTH sides at
                # deposit and refuse on mismatch (bytes corrupted in flight land
                # with the right size), then record the DESTINATION hash as the
                # off-site reference - the rotating re-check below compares the
                # live Drive file against exactly this, so drift at equal size
                # stops being invisible.
                $shaLocal  = (Get-FileHash -LiteralPath $archivePath -Algorithm SHA256).Hash
                $shaDest   = (Get-FileHash -LiteralPath $dest -Algorithm SHA256).Hash
                if ($shaLocal -ne $shaDest) {
                  $errors++
                  $offsiteState = 'failed'
                  $offsiteWhy = 'off-site copy SHA mismatch'
                  Log ("WARN  {0}: GDrive copy SHA mismatch after size-equal copy (local {1}.. vs dest {2}..) -> local kept, retry next run" -f $day, $shaLocal.Substring(0,8), $shaDest.Substring(0,8))
                } else {
                  $manifestPath = Get-ShaManifestPath -GDriveDir $GDriveDir -MachineTag $MachineTag
                  $null = Update-ShaManifest -Path $manifestPath -Archive (Split-Path $archivePath -Leaf) `
                           -Sha256 $shaDest -Bytes $archBytes `
                           -RecordedUtc ((Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ')) `
                           -Extra @{ source = 'deposit' }
                  Log ("GDRIVE {0}: uploaded ({1:N1} MB, sha256 {2}.. recorded)" -f $day, ($archBytes/1MB), $shaDest.Substring(0,8))
                  Set-OffSiteMarker $offSiteMarker $GDriveDir
                  $offsiteState = 'confirmed'
                  $offsiteWhy = 'off-site copy uploaded and hash-confirmed'
                }
              } else {
                $errors++
                $offsiteState = 'failed'
                $offsiteWhy = 'off-site copy size mismatch'
                Log ("WARN  {0}: GDrive copy size mismatch -> local kept, retry next run" -f $day)
              }
            } catch {
              $errors++
              $offsiteState = 'failed'
              $offsiteWhy = 'off-site copy failed'
              Log ("WARN  {0}: GDrive copy failed: {1} -> local kept, retry next run" -f $day, $_.Exception.Message)
            }
          }
        } else {
          $offsiteState = 'deferred'
          $offsiteWhy = 'off-site deferred (Drive not mounted; the re-upload pass ships the local archive once it is back)'
          Log ("WARN  GDriveDir not mounted ({0}) -> off-site deferred, local kept" -f $GDriveDir)
        }
      }

      # --- loose purge LAST (#741) -------------------------------------------
      # The archive is verified above, so this is pure reclamation of files the
      # archive already holds -- and it now runs after the upload, so a file it
      # cannot delete stops nothing that matters. Tolerance is per FILE, not per
      # run: a single held req-*.json used to abort the whole night's work for
      # that day. Held files stay loose; the next run packs them into a fresh
      # part (see #1355 above) and tries again. Kept silent in $errors on
      # purpose: it is self-healing, and a held file is a concurrent reader's
      # presence, not a failed archive.
      #
      # #1355: a verified LOCAL archive is not an off-site copy. After a refuse,
      # a size or SHA mismatch, or a copy error, the loose file's only copy is
      # local, so nothing is deleted and the journal says exactly that. The
      # deferred case (Drive not configured or not mounted) keeps its
      # long-standing meaning: the local archive is the day's home and the
      # re-upload pass will ship it, so the loose files are still reclaimed.
      # #1987: on the ACCEPTED path the deletion works from the archive's OWN
      # listing, never from the list file: only a file the archive holds, at
      # the size it holds it, is deleted. On the rc=0 path nothing changes.
      $purgeFiles = $files
      if ($archiveIndex) {
        $purgeFiles = New-Object System.Collections.ArrayList
        foreach ($f in $files) {
          if (-not $archiveIndex.ContainsKey($f.Name)) { continue }
          $size = -1L
          try { $size = [long](Get-Item -LiteralPath $f.FullName -ErrorAction Stop).Length } catch { continue }
          if ($size -eq [long]$archiveIndex[$f.Name]) { [void]$purgeFiles.Add($f) }
        }
        Log ("LOOSE {0}: {1} of {2} loose file(s) are held by the archive at the same size - only those are deleted" -f $day, $purgeFiles.Count, @($files).Count)
      }
      if ($offsiteState -eq 'failed') {
        Log ("LOOSE {0}: {1} loose file(s) KEPT - {2}; the archive is verified locally, but its only copy is local, so the purge waits for a confirmed off-site copy (#1355)" -f $day, $files.Count, $offsiteWhy)
      } else {
        $looseHeld = 0
        $purgeDone = 0
        $purgeTotal = $purgeFiles.Count
        foreach ($f in $purgeFiles) {
          try { Remove-Item -LiteralPath $f.FullName -Force -ErrorAction Stop }
          catch { $looseHeld++ }
          # #1613 (2): the purge is a second long phase (57 min for 109 k files,
          # 09/12) and used to be journal-silent. One line per N deletions makes
          # its progress readable from compaction.log alone.
          $purgeDone++
          if ($LooseProgressEvery -gt 0 -and ($purgeDone % $LooseProgressEvery) -eq 0) {
            Log ("PROGRESS loose {0}: {1}/{2} deleted" -f $day, $purgeDone, $purgeTotal)
          }
        }
        if ($looseHeld -gt 0) {
          Log ("WARN  {0}: {1} loose file(s) held open -> kept (archive verified, nothing lost), retried next run" -f $day, $looseHeld)
        } else {
          $label = 'no off-site configured'
          if ($offsiteState -eq 'confirmed') { $label = 'off-site copy confirmed' }
          elseif ($offsiteState -eq 'deferred') { $label = "off-site DEFERRED, local archive is the day's home until the re-upload pass ships it" }
          Log ("LOOSE {0}: {1} file(s) deleted (archive verified, {2})" -f $day, $purgeFiles.Count, $label)
        }
      }
    } else {
      $errors++
      # #322: a failed pack leaves a PARTIAL archive on disk, and the re-upload
      # pass below ships whatever carries the canonical name — measured 04/10:
      # captures-2026-09-30.7z truncated mid-pack (93 MB standing in for 22 GB
      # of input) went off-site as a valid archive, and the next nights kept
      # retrying against the corpse. Quarantine the partial the moment the pack
      # fails: rename (reversible, never delete), suffix AFTER ".7z" so the
      # captures-*.7z filter, the day parser and every reader exclude it
      # structurally. The loose files are kept below, so the next run re-packs
      # the day from scratch instead of appending to a corpse. If the rename
      # itself fails, the partial keeps its canonical name — but the re-upload
      # pass now tests every archive with `7z t` before shipping it, so the two
      # guards cover each other.
      if (Test-Path -LiteralPath $archivePath) {
        $q = Invoke-ArchiveQuarantine -Path $archivePath
        if ($q.Ok) {
          Log ("QUARANTINE {0}: partial archive renamed to {1} (add rc={2} test rc={3}) - loose files kept for re-pack" -f $day, $q.Name, $addRc, $testRc)
        } else {
          Log ("WARN  {0}: quarantine rename failed ({1}) - partial LEFT under canonical name, the 7z t re-upload gate must catch it" -f $day, $q.Error)
        }
      }
      Log ("ERROR {0}: 7z add rc={1} test rc={2} -> KEEPING loose files (not deleted)" -f $day, $addRc, $testRc)
    }
  }
}

# --- stranded archive in the capture ROOT (#418, the same shape as the partial)
# Every pass above walks $ArchiveDir, and the compress loop enumerates only
# req-*/resp-* loose files — so a canonical captures-<day>.7z that ends up in
# $CaptureDir ITSELF is invisible to all three: never re-uploaded, never
# re-packed, never purged. Measured on the hub 2026-10-08: a 500 MB
# captures-2026-09-30.7z sitting in the root, byte-identical to its off-site copy.
# Relocate it into $ArchiveDir — a REVERSIBLE move, never a delete — so the
# re-upload, sha re-check and retention passes below own it from this line on and
# apply their own proof gates. Placed here, after the compress loop: moving an
# archive for a day that still has loose files could make `7z a` APPEND to it.
# A name this run does not own, or a collision with a file already in the
# archive dir, is left exactly where it is and said out loud — never guessed at.
if (Test-Path -LiteralPath $ArchiveDir) {
  foreach ($stray in (Get-ChildItem -LiteralPath $CaptureDir -Filter 'captures-*.7z' -File)) {
    # Day archive OR day part (#1152 c): both belong in the archive dir; the
    # part parsers reject the other's spelling, so accept either shape.
    if (-not (Get-CaptureArchiveDay -Name $stray.Name) -and -not (Get-CapturePartInfo -Name $stray.Name)) { continue }
    if ((Get-CaptureArchiveMachineTag -Name $stray.Name) -ne $MachineTag) { continue }
    $strayTarget = Join-Path $ArchiveDir $stray.Name
    if (Test-Path -LiteralPath $strayTarget) {
      Log ("WARN  stranded archive {0} in the capture root has a namesake in the archive dir - LEFT in place, resolve by hand" -f $stray.Name)
      continue
    }
    if ($PSCmdlet.ShouldProcess($stray.FullName, ("relocate stranded archive into the archive dir: {0}" -f $stray.Name))) {
      Move-Item -LiteralPath $stray.FullName -Destination $strayTarget
      Log ("RELOCATE stranded archive {0} from the capture root into the archive dir (the retention/re-upload passes own it from here)" -f $stray.Name)
    }
  }
}

# --- re-upload pass: retry any local archive whose GDrive copy is MISSING. A
# destination that exists at a DIFFERENT size is not retried — it is refused
# (#208): that file belongs to another producer on this name, and re-uploading
# would silently destroy it (the pre-#208 code copied blind exactly then).
# Without the missing-copy retry, a night where the Drive was unmounted strands
# the archive locally forever: with KeepLocalDays=0 the compress loop above
# never revisits an already-archived day, so nothing would ever retry the copy
# and the purge would (correctly) refuse to delete it. Ported from PR #64,
# which otherwise duplicated #63 but kept the pre-migration GDrive path.
if ($GDriveDir -and (Test-Path -LiteralPath $ArchiveDir) -and (Test-Path -LiteralPath $GDriveDir)) {
  foreach ($arch in (Get-ChildItem -LiteralPath $ArchiveDir -Filter 'captures-*.7z' -File)) {
    # Only ever re-upload archives this run OWNS. A machine that once ran
    # untagged and now carries a tag still has those old names on disk; pushing
    # them would walk straight back into the collision the tag exists to close.
    if ((Get-CaptureArchiveMachineTag -Name $arch.Name) -ne $MachineTag) { continue }
    $dest = Join-Path $GDriveDir $arch.Name
    $destItem = Get-Item -LiteralPath $dest -ErrorAction SilentlyContinue
    $destBytes = 0L
    if ($destItem) { $destBytes = $destItem.Length }
    # #1402: same manifest-first WORDING as the in-loop upload above - read per
    # archive, because this pass itself updates the manifest on a successful
    # re-upload. The action is unchanged: never overwrite a different size.
    $ownDepManifest = Read-ShaManifest -Path (Get-ShaManifestPath -GDriveDir $GDriveDir -MachineTag $MachineTag)
    $ownDep = Test-OffsiteOwnDeposit -Entries $ownDepManifest.Entries -Archive $arch.Name -DestBytes $destBytes
    $verdict = Get-OffsiteWriteVerdict -DestExists ([bool]$destItem) -DestBytes $destBytes -LocalBytes $arch.Length `
                 -DestIsOwnDeposit ([bool]$ownDep.IsOwn) -DepositRecordedUtc $ownDep.RecordedUtc
    if ($verdict.Action -eq 'refuse') {
      $errors++
      Log ("REFUSE {0}: off-site {1} -> local kept, NOT overwritten" -f $arch.BaseName, $verdict.Reason)
      continue
    }
    if ($verdict.Action -eq 'idempotent') {
      Log ("GDRIVE {0}: already current ({1} bytes), idempotent - no re-upload needed" -f $arch.BaseName, $arch.Length)
      Set-OffSiteMarker $offSiteMarker $GDriveDir
      continue
    }
    # #322: the verdict only compares SIZES — it cannot know the local archive
    # itself is unreadable (the 04/10 incident: a pack truncated mid-run, left
    # under the canonical name, shipped off-site as valid). Whatever produced
    # the file, it must pass its own integrity test before leaving the machine.
    # Refuse + error (non-zero night for the scheduler), never rename here:
    # for an OLD day the loose originals are long gone, so renaming its only
    # copy on a possibly-transient test failure would hide the day from every
    # reader without helping anyone — the log line is the escalation.
    $gateRc = (Invoke-SevenZipLogged -Label ("verify {0}" -f $arch.BaseName) -Argv @('t', '-bso0', '-bsp0', $arch.FullName)).ExitCode
    if ($gateRc -ne 0) {
      $errors++
      Log ("REFUSE {0}: local archive fails 7z t (rc={1}) -> NOT uploaded, kept local for review" -f $arch.BaseName, $gateRc)
      continue
    }
    try {
      Copy-Item -LiteralPath $arch.FullName -Destination $GDriveDir -Force -ErrorAction Stop
      if ((Test-Path -LiteralPath $dest) -and (Get-Item -LiteralPath $dest).Length -eq $arch.Length) {
        # #389: same deposit discipline as the in-loop upload - hash both sides,
        # refuse on drift, record the destination hash as the off-site reference.
        $shaLocal = (Get-FileHash -LiteralPath $arch.FullName -Algorithm SHA256).Hash
        $shaDest  = (Get-FileHash -LiteralPath $dest -Algorithm SHA256).Hash
        if ($shaLocal -ne $shaDest) {
          $errors++
          Log ("WARN  {0}: re-upload SHA mismatch after size-equal copy (local {1}.. vs dest {2}..) -> kept local, retried next run" -f $arch.BaseName, $shaLocal.Substring(0,8), $shaDest.Substring(0,8))
        } else {
          $manifestPath = Get-ShaManifestPath -GDriveDir $GDriveDir -MachineTag $MachineTag
          $null = Update-ShaManifest -Path $manifestPath -Archive $arch.Name `
                   -Sha256 $shaDest -Bytes $arch.Length `
                   -RecordedUtc ((Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ')) `
                   -Extra @{ source = 'deposit' }
          Log ("GDRIVE {0}: re-uploaded ({1:N1} MB, was missing, sha256 {2}.. recorded)" -f $arch.BaseName, ($arch.Length/1MB), $shaDest.Substring(0,8))
          Set-OffSiteMarker $offSiteMarker $GDriveDir
        }
      } else {
        $errors++
        Log ("WARN  {0}: re-upload size mismatch -> kept local, retried next run" -f $arch.BaseName)
      }
    } catch {
      $errors++
      Log ("WARN  {0}: re-upload failed: {1} -> kept local, retried next run" -f $arch.BaseName, $_.Exception.Message)
    }
  }
}

# --- rotating off-site sha re-check (#389): every night, re-hash a small,
# deterministically rotating sample of the manifests this machine owns and
# compare against the hash recorded at deposit. This is the ONLY guard that can
# see content drift at EQUAL size on the off-site copy - #208 compares sizes,
# #322 tests readability, and neither knows what the bytes should be. Drift
# surfaces as a loud ERROR and a non-zero night (the scheduler's escalation
# path), never as a deletion: the manifest names the expected hash, the log
# names both hashes, and the operator arbitrates.
# Cost note: re-hashing reads the file through DriveFS, which hydrates it into
# the local content cache - bounded to -ShaCheckCount files a night, and DriveFS
# evicts under pressure. 0 disables the re-check (escape hatch, like every knob).
# #1795: the re-check COUNTS the bytes it hashes. A stream that stops before
# the size the file system announces is read again (bounded, spaced) and, if
# it still stops, named SHORT READ - never CONTENT DRIFT: a short read calls
# for another read, a drift calls for an investigation.
if ($GDriveDir -and (Test-Path -LiteralPath $GDriveDir) -and $ShaCheckCount -gt 0) {
  $manifestPath = Get-ShaManifestPath -GDriveDir $GDriveDir -MachineTag $MachineTag
  $m = Read-ShaManifest -Path $manifestPath
  if ($m.BadLines -gt 0) {
    Log ("WARN  sha manifest has {0} unparseable line(s) ({1}) - skipped, other entries still checked" -f $m.BadLines, $manifestPath)
  }
  $names = @($m.Entries.Keys | Sort-Object)
  if ($names.Count -gt 0) {
    $sample = Select-ShaRotation -Names $names -Count $ShaCheckCount -SeedDateUtc (Get-Date).ToUniversalTime()
    foreach ($name in $sample) {
      $rec = $m.Entries[$name]
      $live = Join-Path $GDriveDir $name
      if (-not (Test-Path -LiteralPath $live)) {
        $errors++
        Log ("ERROR SHA-CHECK {0}: recorded in manifest but ABSENT off-site (recorded {1}, {2} bytes) - never overwritten here, investigate" -f $name, $rec.recorded, $rec.bytes)
        continue
      }
      # #1795: count what the stream delivers before naming anything. The read
      # is retried while it stops early (bounded, spaced); the hash and the
      # byte count handed back are those of the LAST read, and the live size
      # printed below is the size READ - never the size the file system reports.
      $rr = Get-ShaRecheckRead -Path $live -Record $rec -Tries $ShaReadTries -RetryDelayMs $ShaReadRetryDelayMs
      if (-not $rr.Complete) {
        $errors++
        Log ("ERROR SHA-CHECK {0}: {1}" -f $name, $rr.Line)
        continue
      }
      $liveSha = $rr.Hash
      $retryNote = ''
      if ($rr.Retried) { $retryNote = " - " + $rr.Line }
      if ($liveSha -ne $rec.sha256) {
        # #872 step 2: on a SEEDED record, LastWriteTime < recorded means the
        # bytes predate the hash — the seed recorded a hash for bytes that are
        # not these (the entry does not describe this file): SEED MISMATCH.
        # A rewrite AFTER recording (LastWriteTime > recorded) is real drift —
        # the re-seed read the bytes twice, so the file changed under a verified
        # entry: CONTENT DRIFT, same class as a deposit. Same severity either
        # way (loud ERROR, non-zero night, read-only verdict).
        $class = 'CONTENT DRIFT'
        if ($rec.source -eq 'reseed') {
          try {
            # recorded is a DateTime under pwsh 7 (ConvertFrom-Json) but a raw string
            # under PS 5.1. Use -f: formats a DateTime ISO, passes a string through.
            $recTime = [DateTimeOffset]::ParseExact(('{0:yyyy-MM-ddTHH:mm:ssZ}' -f $rec.recorded), 'yyyy-MM-ddTHH:mm:ssZ', [System.Globalization.CultureInfo]::InvariantCulture)
            if ((Get-Item -LiteralPath $live).LastWriteTimeUtc -lt $recTime.UtcDateTime) { $class = 'SEED MISMATCH' }
          } catch { }   # unparseable recorded: stay on the conservative CONTENT DRIFT
        }
        $errors++
        Log ("ERROR SHA-CHECK {0}: $class at destination (recorded {1}.., live {2}.., {3} bytes recorded vs {4} live) - equal-size drift is invisible to every other guard{5}" -f $name, $rec.sha256.Substring(0,8), $liveSha.Substring(0,8), $rec.bytes, $rr.Bytes, $retryNote)
      } else {
        Log ("SHA-CHECK {0}: OK (matches deposit hash {1}..){2}" -f $name, $liveSha.Substring(0,8), $retryNote)
      }
    }
  }
}

# --- local retention purge: delete archives older than KeepLocalDays, ONLY if
# confirmed present (and same size) on GDrive. This bounds local disk; GDrive
# keeps the full history. With KeepLocalDays=0 the purge runs on every local
# archive — including the one just uploaded this run — so GDrive (online-only)
# is the single home of history. If GDriveDir is unset or not mounted, purge is
# skipped entirely (safe default — never delete without an off-site copy;
# a DriveFS outage just lets local archives accumulate until it returns).
if ($KeepLocalDays -ge 0 -and $GDriveDir -and (Test-Path -LiteralPath $ArchiveDir) -and (Test-Path -LiteralPath $GDriveDir)) {
  $purgeCutoff = (Get-Date).ToUniversalTime().Date.AddDays(-$KeepLocalDays)
  $purged = 0; $purgeSkipped = 0
  foreach ($arch in (Get-ChildItem -LiteralPath $ArchiveDir -Filter 'captures-*.7z' -File)) {
    if ((Get-CaptureArchiveMachineTag -Name $arch.Name) -ne $MachineTag) { continue }
    # Day archive or day part (#1152 c): both age by the day they encode, both
    # need the same off-site proof before a local delete. Tag parsing is
    # part-aware (see the lib), so the ownership filter above already owns both.
    $archDay = Get-CaptureArchiveDay -Name $arch.Name
    if (-not $archDay) { $archDay = (Get-CapturePartInfo -Name $arch.Name).Day }
    if (-not $archDay) { continue }   # unparseable name: skip, never guess before deleting
    $dayDate = [datetime]::ParseExact($archDay, 'yyyy-MM-dd', $null)
    if ($dayDate -ge $purgeCutoff) { continue }   # within retention window
    $dest = Join-Path $GDriveDir $arch.Name
    # Require off-site copy to exist AND match local size before deleting.
    if ((Test-Path -LiteralPath $dest) -and (Get-Item -LiteralPath $dest).Length -eq $arch.Length) {
      if ($PSCmdlet.ShouldProcess($arch.FullName, "purge local (retention={0}d, confirmed on GDrive)" -f $KeepLocalDays)) {
        Remove-Item -LiteralPath $arch.FullName -Force
        $purged++
      }
    } else {
      $purgeSkipped++
    }
  }
  if ($purged -gt 0 -or $purgeSkipped -gt 0) {
    Log ("PURGE retention={0}d: {1} local archive(s) deleted, {2} kept (not yet on GDrive)" -f $KeepLocalDays, $purged, $purgeSkipped)
  }
}

# --- quarantined-partial purge (#418): the missing other half of #322 --------
# #322 renames a failed pack's partial to captures-<day>[-<tag>].7z.partial-<ts>
# precisely so the `captures-*.7z` selector skips it. But the retention purge
# above uses that SAME selector, so a quarantined corpse is unreachable by both
# scans — never re-uploaded (correct) and never removed (not intended by
# anyone). Measured on the hub 2026-10-08: a 97 MB corpse written 10-05 was
# still there 7 days later, unreadable (`7z l` answers "Cannot open the file as
# archive"). This pass is the explicit, narrowly-scoped selector the quarantine
# naming needs: `-Filter 'captures-*.7z.partial-*'`.
#
# What it deletes — and only that: a partial whose DAY is already preserved
# off-site under its canonical tagged name AND whose off-site copy matches the
# size recorded at deposit. The manifest is written only after a verified
# upload, so a matching record proves the day survived the pack that failed.
# A partial whose day is not provably off-site is KEPT: that is the whole point
# of quarantining instead of deleting, and a failed pack is exactly when the day
# is least likely to be safe yet. It is independent of $KeepLocalDays — a corpse
# is dead weight the moment its day is safe, whatever the retention window.
if ($GDriveDir -and (Test-Path -LiteralPath $ArchiveDir) -and (Test-Path -LiteralPath $GDriveDir)) {
  $qPurged = 0; $qNotOffsite = 0; $qUnproven = 0
  $qManifest = Read-ShaManifest -Path (Get-ShaManifestPath -GDriveDir $GDriveDir -MachineTag $MachineTag)
  foreach ($q in (Get-ChildItem -LiteralPath $ArchiveDir -Filter 'captures-*.7z.partial-*' -File)) {
    $qInfo = Get-CapturePartialInfo -Name $q.Name
    if (-not $qInfo) { continue }                    # not a quarantine of ours: skip, never guess
    if ($qInfo.Tag -ne $MachineTag) { continue }     # another producer's partial on a shared mount
    $qDestItem = Get-Item -LiteralPath (Join-Path $GDriveDir $qInfo.Canonical) -ErrorAction SilentlyContinue
    if (-not $qDestItem) { $qNotOffsite++; continue }
    $qRec = $qManifest.Entries[$qInfo.Canonical]
    if (-not $qRec -or $qRec.bytes -ne $qDestItem.Length) { $qUnproven++; continue }
    # Parenthesised: in a METHOD argument list the comma separates arguments, so
    # a bare `-f $a, $b` here would bind only $a and strand the {1} placeholder.
    if ($PSCmdlet.ShouldProcess($q.FullName, ("purge quarantined partial (day {0} confirmed off-site at {1} bytes)" -f $qInfo.Day, $qDestItem.Length))) {
      Remove-Item -LiteralPath $q.FullName -Force
      $qPurged++
    }
  }
  if ($qPurged -gt 0 -or $qNotOffsite -gt 0 -or $qUnproven -gt 0) {
    Log ("QUARANTINE purge: {0} partial(s) deleted, {1} kept (day not off-site), {2} kept (no matching deposit record)" -f $qPurged, $qNotOffsite, $qUnproven)
  }
}

# #1337: the series reads the OFF-SITE namespace, never the local ArchiveDir.
# Off-site holds every producer of a day (captures-<day>-<tag>.7z); the local
# dir holds this seat's alone, and lane-matrix re-ingests a day whenever its
# producer set changes -- a local fallback would REPLACE merged days with an
# under-count. No mounted Drive = skipped, said in the journal.
if ($LaneSeriesStore) {
  if (-not ($GDriveDir -and (Test-Path -LiteralPath $GDriveDir))) {
    Log "WARN  LANE-SERIES skipped: off-site dir unset or not mounted (the series reads every producer's archives there)"
  } elseif ($PSCmdlet.ShouldProcess($LaneSeriesStore, 'lane-series ingest (lane-matrix.py)')) {
    # An opt-in feeder never changes the outcome of the night it rides on: the
    # script runs under ErrorAction Stop, so any throw inside the ingestion (a
    # -LaneSeriesTimeoutSec that WaitForExit refuses, a .NET failure) would end
    # the night before its SUMMARY and change its exit code. One WARN instead.
    try {
      Invoke-LaneSeriesIngest -Store $LaneSeriesStore -ArchivesDir $GDriveDir -LooseDir $CaptureDir `
        -LooseDate ((Get-Date).ToUniversalTime().ToString('yyyy-MM-dd')) `
        -TimeoutSec $LaneSeriesTimeoutSec -PythonExe $LaneSeriesPython
    } catch {
      Log ("WARN  LANE-SERIES failed (not counted in errors=): {0}" -f $_.Exception.Message)
    }
  }
}

if ($totalArch -gt 0) {
  $tr = [Math]::Round($totalRaw / $totalArch, 1)
  Log ("SUMMARY: {0} day(s), {1} files, {2:N1} MB -> {3:N1} MB ({4}:1)" -f `
       $daysToArchive.Count, $totalFiles, ($totalRaw/1MB), ($totalArch/1MB), $tr)
}
Log "END (errors=$errors)"
# Release the single-writer lock (#741) -- the only exit that can follow the
# acquisition above. A crash or a kill skips this on purpose: the file stays,
# and the next run steals it on pid liveness (see the acquisition block).
Remove-Item -LiteralPath $lockPath -Force -ErrorAction SilentlyContinue
exit $errors
