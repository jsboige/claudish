<#
session-watch.ps1 — Session surveillance organ (detector-first, journal-only by default).

Background replacement for the interactive tripwire cron (#362-P4 reconciled; user 07/10:
surveillance "devrait etre l'objet d'un organe que tu lances en bg"). Scheduled task
ClaudishSessionWatch, non-elevated jsboi/Interactive/Limited, every 15 min — same class
as the failover/docker-events collectors (an instrument, NOT a schtasks worker).

Per tick:
  0. ONE RUN AT A TIME (#1639). A named mutex, local to the run's ClaudishHome,
     is taken first and held to the end. A tick that finds it held journals
     'skipped' and exits 0: it does nothing. Before this, a tick that ran
     longer than the 15-minute repetition simply piled on the previous one
     (54 session-watch processes and 11 GB on po-2025, 10/12).
     EVERY EXTERNAL STEP IS BOUNDED: the scan, the split-brain hook and the
     schtasks query each run in a CHILD process the tick waits for by
     -ScanTimeoutSec / -SplitBrainTimeoutSec / -SchTasksTimeoutSec (120 /
     300 / 60 s by default: 480 s in the worst case, well under the tick's
     900). A step still running at its limit is killed, TREE included (the
     step that hangs is usually the grandchild), and journaled 'timeout' with
     the step's name; the tick goes on and says so again in its duration
     line. A RUN MARKER ($ClaudishHome\session-watch.running.json: the
     running tick's pid and start) is written once the mutex is taken and
     removed when the tick closes. A tick that died (killed, crashed) leaves
     it behind — the mutex alone cannot tell, it dies with its last handle —
     so the next tick that takes the mutex and still finds the marker
     journals 'run-recovered' with that pid and start.
  1. live-session-scan.py --hours 0.3 --json  (short-window tripwire, #362)
  2. OPENAI-SHAPED sessions:
       - remote machine         -> journal 'remote-openai'    (owning lane relays/acts)
       - exempt workspace AND its worktrees -> journal 'exempt' (user-authorized
         CoursIA-2 adjoint, cron coordinate-adjoint, principal gpt-6-sol declared —
         NEVER killed, NEVER posted; unconditional, dominance-independent — user
         arbitration 06/10 23:05. B3, CR 08/10: the frontier is the boundary match
         ^<exempt-project>(--|$) — worktree project dirs carry a
         '--claude-worktrees-*' suffix and the exact -eq left them killable.
         Q85: the pattern is seat config, never repo content — it arrives via
         -ExemptProjectPattern / CLAUDISH_SESSION_WATCH_EXEMPT_PATTERN; UNSET
         journals 'exempt-pattern-unset' and no session on the host is killable)
       - local, sonnet-majority -> journal 'sonnet-majority'  (never killed)
       - workspace identity unestablished (transcript under no project dir)
                            -> journal 'no-workspace-identity' and STOP (B3, CR
         08/10: an empty $projectName must never traverse into the kill branch —
         consent + binding would reach StopProcess on a session we cannot place)
       - session_id empty/short -> journal 'skip-unattributed' BEFORE anything else
         (B1, CR 07/10: [regex]::Escape('') matches EVERY claude.exe CommandLine, so a
         sid-less line would bind-and-kill all sessions on the host once consent is
         armed, and -Filter "$sid8*.jsonl" degenerates to '*.jsonl' which resolves the
         first project that answers — starving the CoursIA-2 exemption of its verdict)
       - local, sol > 50%       -> kill path, gated by consent file
         $ClaudishHome\session-watch.kill.enabled (ABSENT = detector only); no binding
         + capture < 2 min old -> 'no-binding-recent' (never conclude "already exited");
         never kill a process not bound to the sid.
         BINDING HONESTY (N1, CR 07/10): a real claude.exe command line carries NO
         session id — the one live kill (06/10) bound via transcript CreationTime <->
         process CreationTime correlation instead. The CommandLine-substring binding is
         therefore near-inoperant BY DESIGN: pre-B1 the only "binding" class was the
         sid-less line (it matched everything); post-B1 the branch almost always
         journals 'no-binding-*'. Until a correlation-based binder lands, an armed kill
         is a tripwire of last resort, not an operative control.
       - local, sol-minority    -> journal 'sol-minority'     (WARN-class at relay)
  3. MiniMax coding catalog watch: GET /v1/models (key read from the hub config.json,
     NEVER journaled, never printed); new/retired id vs baseline file -> journal
     'new-model' / 'model-gone' (e.g. a future M3.1 Flash appearing, or MiniMax-M3
     being retired — both change routing).
  4. split-brain-scan.ps1 hook: journaled digest when the script exists (PR #342
     pending merge at time of writing). Bounded since #1639: the scan itself
     keeps a per-file state under $ClaudishHome and reads only what is new
     (its own header, INCREMENTAL CRON ROSTER), and the hook that launches it
     can no longer wait forever.

Close. One 'tick-duration' line closes every tick that ran: total_s= and one
     _s= per step, plus timeouts= — the number a surveillance reads to see
     the organ keep up with its own cadence (#1639: "a per-tick duration
     line in the journal"). A tick that skipped (step 0) writes none.

Journal: $ClaudishHome\session-watch.log — one NDJSON line per event
{ts(UTC), kind, sid, detail}. Relayed to the workspace dashboard by the /worker cycle
(watermark $ClaudishHome\session-watch-relay.ts), same pattern as model-version-events.log.
NEVER truncate the journal (durable trace, post-mortem evidence).

DEPLOYED COPY. The scheduled task runs the copy at $ClaudishHome\session-watch.ps1,
not this file: a fix here changes nothing on a seat until the copy is refreshed
(docs/reference/ops-scripts.md, "Refreshing the deployed session-watch.ps1").

Exit code is always 0 — a crashed tick is worse than a skipped one; failures journal
kind='error'. Kill arming is a deliberate operator act: create the consent file only
after >=24h of clean journal (see SKILL.md relay notes).
#>

param(
    [string]$ClaudishHome = (Join-Path $env:USERPROFILE '.claudish'),
    [string]$ScanScript = '',
    [string]$PythonExe = "$env:USERPROFILE\AppData\Local\Microsoft\WindowsApps\PythonSoftwareFoundation.Python.3.13_qbz5n2kfra8p0\python.exe",
    [string]$HubConfig = 'D:\claudish-shadow\config\config.json',
    [string]$RepoScripts = 'D:\dev\claudish\scripts',
    [double]$WindowHours = 0.3,
    # Exemption frontier (Q85: seat config, not repo content). Boundary-match
    # regex covering the main checkout AND its '--'-derived worktrees, e.g.
    # '^d--dev-<lane>(--|$)'. Empty/whitespace = frontier unproven: every
    # would-be-exempt session journals 'exempt-pattern-unset' and the kill path
    # stays unreachable on that host (same philosophy as identity-unproven).
    [string]$ExemptProjectPattern = $env:CLAUDISH_SESSION_WATCH_EXEMPT_PATTERN,
    [switch]$DryRun,
    # Injectable seams (CR B2): tests pass fixtures so a kill-capable organ can be
    # pinned WITHOUT touching a live process list. Absent = production default,
    # normalized just below. Hub-first defaults note (N2): $PythonExe/$HubConfig/
    # $RepoScripts target po-2025 (the hub) — on any other machine pass them
    # explicitly; an absent scan script or hub config then journals 'scan-skip'/
    # 'catalog-skip' (benign, distinct from 'error') instead of failing every tick.
    [scriptblock]$RunScan = $null,
    # Workspace identity source (B3, CR 08/10): the transcripts root the identity
    # resolution walks. Injectable so the suite can plant project dirs in a
    # sandbox — a pin must never depend on (or touch) the real ~/.claude\projects.
    [string]$ProjectsRoot = (Join-Path $env:USERPROFILE '.claude\projects'),
    [scriptblock]$GetProcesses = $null,
    [scriptblock]$StopProcess = $null,
    # -GetSchTasks and -RunSplitBrain (#1639) are the BODIES of two bounded
    # steps: each one runs in a child process of its own, never longer than
    # its -...TimeoutSec. Absent = the production body.
    [scriptblock]$GetSchTasks = $null,
    [scriptblock]$FetchCatalog = $null,
    [scriptblock]$RunSplitBrain = $null,
    # The three bounds, in seconds. 0 = wait forever (NOT recommended: the
    # whole point of #1639 is that nothing in a tick can).
    [int]$ScanTimeoutSec = 120,
    [int]$SplitBrainTimeoutSec = 300,
    [int]$SchTasksTimeoutSec = 60
)

$ErrorActionPreference = 'Continue'
if (-not $ScanScript) { $ScanScript = Join-Path $ClaudishHome 'live-session-scan.py' }
$JournalPath = Join-Path $ClaudishHome 'session-watch.log'
$Utf8NoBom = New-Object System.Text.UTF8Encoding($false)
$tickClock = [System.Diagnostics.Stopwatch]::StartNew()
$tScan = 0.0; $tCatalog = 0.0; $tSplit = 0.0; $tTasks = 0.0
$nTimeouts = 0
function Get-Tenths([double]$seconds) { return $seconds.ToString('0.0', [System.Globalization.CultureInfo]::InvariantCulture) }

# N2 (CR): NO default installer for $RunScan — installing one here made the
# `if ($RunScan)` branch below always true in production, so the scan-skip
# elseif was dead code and the docstring's promise ('absent scan script
# journals scan-skip') never fired. The seam stays injection-only; a
# non-injected run reaches the real path/existence checks.
if (-not $GetProcesses) { $GetProcesses = { Get-CimInstance Win32_Process -Filter "Name='claude.exe'" -ErrorAction SilentlyContinue } }
if (-not $StopProcess)  { $StopProcess  = { param($ProcessId) Stop-Process -Id $ProcessId -Force -Confirm:$false -ErrorAction Stop } }
if (-not $GetSchTasks)  { $GetSchTasks  = { & schtasks.exe /Query /FO CSV /V 2>$null } }
if (-not $FetchCatalog) { $FetchCatalog = { param($Url,$Key) Invoke-RestMethod -Uri $Url -Headers @{ Authorization = "Bearer $Key" } -TimeoutSec 20 -ErrorAction Stop } }

function Write-Journal {
    param([string]$Kind, [string]$Sid = '', [string]$Detail = '')
    $entry = [ordered]@{
        ts    = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ')
        kind  = $Kind
        sid   = $Sid
        detail = $Detail
    }
    # AppendAllText (no BOM, share-friendly) — Add-Content UTF8 would write a BOM on
    # file creation and poison the first JSON line at relay time.
    [System.IO.File]::AppendAllText($JournalPath, ($entry | ConvertTo-Json -Compress) + "`n", $Utf8NoBom)
}

function Invoke-Bounded {
    # ONE external step in a child process, waited for by its limit and no
    # longer (#1639). Output comes back through pipes read asynchronously: a
    # full pipe would otherwise block the child while the parent waits on it.
    # Input is cut: a bounded child has nothing to read and nobody to answer.
    # A timeout kills the child's whole PROCESS TREE — the step that hangs is
    # usually the grandchild (schtasks.exe under a powershell body).
    param([string]$FileName, [string]$Arguments = '', [string]$Encoded = '', [int]$TimeoutSec, [System.Text.Encoding]$Encoding)
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = $FileName
    if ($Encoded) { $psi.Arguments = '-NoProfile -ExecutionPolicy Bypass -EncodedCommand ' + $Encoded } else { $psi.Arguments = $Arguments }
    $psi.UseShellExecute = $false
    $psi.CreateNoWindow = $true
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $psi.RedirectStandardInput = $true
    $psi.StandardOutputEncoding = $Encoding
    $psi.StandardErrorEncoding = $Encoding
    $limitMs = [int]::MaxValue
    if ($TimeoutSec -gt 0) { $limitMs = [int]($TimeoutSec * 1000) }
    $sw = [System.Diagnostics.Stopwatch]::StartNew()
    $p = [System.Diagnostics.Process]::Start($psi)
    # The child gets NO stdin: its pipe is closed here. A step that ends up
    # reading its input would otherwise be held to its limit — cmd.exe started
    # without /C opens an interactive prompt and waits there for as long as
    # the pipe stays open (measured 2026-12-11 under 7.6.11 and 5.1: still
    # alive at 6 s with the pipe open, out in 0.16 s once closed).
    try { $p.StandardInput.Close() } catch {}
    $outTask = $p.StandardOutput.ReadToEndAsync()
    $errTask = $p.StandardError.ReadToEndAsync()
    $timedOut = -not $p.WaitForExit($limitMs)
    if ($timedOut) {
        try { & taskkill.exe /PID $p.Id /T /F 2>$null | Out-Null } catch {}
        [void]$p.WaitForExit(10000)
    }
    # The pipes close when every holder is gone. A holder that survived the
    # kill must not hold the TICK: wait a bounded time, read what is there.
    [void]$outTask.Wait(10000)
    [void]$errTask.Wait(5000)
    $out = ''; $errText = ''
    if ($outTask.IsCompleted) { try { $out = $outTask.Result } catch {} }
    if ($errTask.IsCompleted) { try { $errText = $errTask.Result } catch {} }
    $sw.Stop()
    $childId = $p.Id
    $code = -1
    try { $code = $p.ExitCode } catch {}
    $p.Dispose()
    $lines = @()
    if ($out) { $lines = @(($out -split "`r?`n") | Where-Object { $_ -match '\S' } | ForEach-Object { $_.TrimEnd() }) }
    return [pscustomobject]@{ TimedOut = $timedOut; ExitCode = $code; Lines = $lines; Out = $out; ErrorText = $errText; Seconds = $sw.Elapsed.TotalSeconds; ChildId = $childId }
}

function Get-SeamCommand([scriptblock]$Body) {
    # The text handed to Invoke-Bounded as -Encoded for a step BODY.
    # The body runs between BRACES: inlined bare after `&` it was cut at its
    # first `;` and only its last statement reached the pipeline (measured
    # 2026-12-11 under 7.6.11 and 5.1.26100.10248).
    # What the body produced leaves the child as UTF-8 BYTES written to the
    # stdout handle. A bounded child gets a console of its own, on the seat's
    # default code page, and the host's writer encodes with the code page it
    # meets at its first write: `[Console]::OutputEncoding = UTF8` set before
    # the output did not change it (same measurement — on a console-code-page
    # 850 child every accented character came back as U+FFFD). The prelude
    # puts that console on the TICK's code page first, so a native command the
    # body calls is decoded as the tick itself decodes one. A line the body
    # writes through the HOST (Write-Host) keeps that code page: a step body
    # returns its lines, it does not host-write them.
    # The child's exit code is the body's last native exit code (none = 0).
    # Base 64 carries the text untouched: no quoting layer between the seam
    # and the child, whatever quotes the seam holds.
    $prelude = ''
    $cp = 0
    try { $cp = [Console]::OutputEncoding.CodePage } catch {}
    if ($cp -gt 0) { $prelude = 'try { [Console]::OutputEncoding = [System.Text.Encoding]::GetEncoding(' + $cp + ') } catch {}; ' }
    $text = $prelude + '$ErrorActionPreference = ''Continue''; $ProgressPreference = ''SilentlyContinue''; $__o = @(& { ' + $Body.ToString() + ' } | ForEach-Object { '''' + $_ }); $__b = [System.Text.Encoding]::UTF8.GetBytes(($__o -join [char]10) + [char]10); $__s = [Console]::OpenStandardOutput(); $__s.Write($__b, 0, $__b.Length); $__s.Flush(); exit $LASTEXITCODE'
    return [Convert]::ToBase64String([System.Text.Encoding]::Unicode.GetBytes($text))
}

function Get-FirstErrorLine([string]$text) {
    # first meaningful stderr line of a child (5.1 prefixes CLIXML there)
    $l = @(($text -split "`r?`n") | Where-Object { $_ -match '\S' -and $_ -notmatch '^\s*(#< CLIXML|<Objs)' } | Select-Object -First 1)
    if ($l.Count -gt 0) { return $l[0].Trim() }
    return ''
}

# --- 0. one run at a time --------------------------------------------------------
# The mutex is named after the journal, so it is per ClaudishHome: two ticks
# of the same organ never overlap, and a sandboxed tick never blocks the real
# one. A mutex this tick cannot even create must not stop the organ: the tick
# runs unguarded and says so.
# The RUN MARKER is what tells a dead run from a live one. A mutex is
# abandoned only while another handle keeps the object alive: when the tick
# that died was its only holder, the mutex is gone with it and the next tick
# acquires a new one (measured 2026-12-11 - a holder killed with no other
# handle open leaves nothing to observe). So the tick that owns the run
# writes {pid, started} and removes it when it closes; a marker found on a
# mutex just taken is a run that never closed.
$runMarker = Join-Path $ClaudishHome 'session-watch.running.json'
$runMutex = $null
$runOwned = $false
$runNote = ''
try {
    $sha = [System.Security.Cryptography.SHA256]::Create()
    try { $mutexId = (([System.BitConverter]::ToString($sha.ComputeHash([System.Text.Encoding]::UTF8.GetBytes($JournalPath.ToUpperInvariant())))) -replace '-', '').Substring(0, 16) } finally { $sha.Dispose() }
    $runMutex = New-Object System.Threading.Mutex($false, ('Local\ClaudishSessionWatch-' + $mutexId))
    $held = $false
    try { $held = $runMutex.WaitOne(0) }
    catch [System.Threading.AbandonedMutexException] { $held = $true; $runNote = 'abandoned' }
    if (-not $held) {
        Write-Journal 'skipped' '' 'previous run active: the run mutex is held, this tick did nothing'
        exit 0
    }
    $runOwned = $true
    if ([System.IO.File]::Exists($runMarker)) {
        $who = 'pid and start unreadable'
        try {
            $m = Get-Content -LiteralPath $runMarker -Raw -ErrorAction Stop | ConvertFrom-Json
            $who = 'pid=' + $m.pid + ', started ' + $m.started
        } catch {}
        if ($runNote -eq 'abandoned') { $who += ', its run mutex found abandoned' }
        $runNote = 'recovered: ' + $who
    }
} catch { $runNote = 'unguarded: ' + $_.Exception.Message }
if ($runNote -eq 'abandoned') {
    Write-Journal 'run-recovered' '' 'the previous run died holding the run mutex (killed or crashed); this tick runs alone'
} elseif ($runNote -like 'recovered: *') {
    Write-Journal 'run-recovered' '' ('the previous run never closed (' + $runNote.Substring(11) + ') - killed or crashed; this tick runs alone')
} elseif ($runNote) {
    Write-Journal 'error' '' ('run mutex unavailable, the tick runs unguarded: ' + $runNote)
}
# This tick's own marker. One it cannot write is said, not hidden: without it
# the death of this tick would go unreported.
$markerWritten = $false
if ($runOwned) {
    try {
        $markerText = ([ordered]@{ pid = $PID; started = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ') }) | ConvertTo-Json -Compress
        [System.IO.File]::WriteAllText($runMarker, $markerText, $Utf8NoBom)
        $markerWritten = $true
    } catch { Write-Journal 'error' '' ('run marker not written, the death of this tick would go unreported: ' + $_.Exception.Message) }
}

# --- 1. Tripwire scan -----------------------------------------------------------
$swStep = [System.Diagnostics.Stopwatch]::StartNew()
$data = $null
try {
    $raw = $null
    if ($RunScan) {
        # injected seam (test): the caller provides the scan output, path checks moot
        $raw = & $RunScan $PythonExe $ScanScript $WindowHours
    } elseif (-not (Test-Path $ScanScript)) {
        Write-Journal 'scan-skip' '' ("scan script not found: $ScanScript (pass -ScanScript/-PythonExe on a non-hub machine)")
    } else {
        if (-not (Test-Path $PythonExe)) { throw "python not found: $PythonExe (Store-Python full path required, bare python = silent no-op)" }
        # A real child process, bounded (#1639): a scan that never answers
        # used to hold the tick for as long as it liked.
        $scanArgs = '"' + $ScanScript + '" --hours ' + $WindowHours.ToString([System.Globalization.CultureInfo]::InvariantCulture) + ' --top 12 --json'
        # #1870: the suite stands PowerShell in for python here (-PythonExe
        # $script:ScanExe). Without -NoProfile a 5.1 host loads the seat's
        # profile first, whose chcp line prints on stdout BEFORE the JSON --
        # measured 22/12 on myia-po-2024, where ConvertFrom-Json then failed
        # on 'Page'. Production is byte-unchanged: $PythonExe is python.
        if ([IO.Path]::GetFileNameWithoutExtension($PythonExe) -match '^(?i)(powershell|pwsh)$') { $scanArgs = '-NoProfile ' + $scanArgs }
        $r = Invoke-Bounded -FileName $PythonExe -Arguments $scanArgs -TimeoutSec $ScanTimeoutSec -Encoding $Utf8NoBom
        if ($r.TimedOut) {
            $nTimeouts++
            Write-Journal 'timeout' '' ('scan: no answer after {0} s (limit -ScanTimeoutSec) - process tree {1} killed; the step was skipped this tick' -f $ScanTimeoutSec, $r.ChildId)
        } elseif ($r.ExitCode -ne 0) {
            throw ('python exited ' + $r.ExitCode + ': ' + (Get-FirstErrorLine $r.ErrorText))
        } else {
            $raw = $r.Out
        }
    }
    if ($raw) { $data = $raw | ConvertFrom-Json }
} catch {
    Write-Journal 'error' '' ("scan failed: " + $_.Exception.Message)
    $data = $null
}
$swStep.Stop()
$tScan = $swStep.Elapsed.TotalSeconds

$solId = 'gpt-6-sol'
$localMachine = $env:COMPUTERNAME.ToLower()

if ($data -and $data.sessions) {
    foreach ($s in @($data.sessions)) {
        if (@($s.flags) -notcontains 'OPENAI-SHAPED') { continue }
        $sid = [string]$s.session_id

        # B1 (CR): refuse a sid-less line before ANYTHING can consume it — binding,
        # workspace resolution, consent path. The unattributed bucket keeps the
        # envelope machine, so it passes the local-machine test and would otherwise
        # reach the kill branch with an empty regex.
        if ([string]::IsNullOrWhiteSpace($sid) -or $sid.Length -lt 8) {
            Write-Journal 'skip-unattributed' '' ("machine=" + $s.machine + " total=" + $s.requests + " (session_id empty/short — never reaches binding)")
            continue
        }
        $sid8 = $sid.Substring(0, 8)

        if ([string]$s.machine -ne $localMachine) {
            Write-Journal 'remote-openai' $sid8 ("machine=" + $s.machine + " sol=" + $s.models.PSObject.Properties[$solId].Value + " total=" + $s.requests)
            continue
        }

        # Workspace resolution: the transcript lives under ~/.claude/projects/<project>/<sid8>*.jsonl
        $projectName = ''
        if (Test-Path $projectsRoot) {
            foreach ($d in (Get-ChildItem $projectsRoot -Directory -ErrorAction SilentlyContinue)) {
                if (Get-ChildItem -LiteralPath $d.FullName -Filter "$sid8*.jsonl" -ErrorAction SilentlyContinue) {
                    $projectName = $d.Name
                    break
                }
            }
        }

        # B3 (CR): the user-authorized exemption covers the main checkout AND its
        # worktrees. A worktree project dir is the main dir plus a
        # '--claude-worktrees-*' suffix (path separators flatten to '--'), so the
        # frontier is the boundary match ^<main>(--|$): the main checkout exactly,
        # every '--'-derived worktree of it, and NOT a different repo sharing the
        # prefix (alpha-lane0) — a permissive contains draws no frontier.
        # -match is case-insensitive: project dirs arrive as D--dev-… or d--dev-…
        # Q85: the pattern is seat config (the repo carries no real folder name),
        # from -ExemptProjectPattern or CLAUDISH_SESSION_WATCH_EXEMPT_PATTERN.
        if ($projectName -and $ExemptProjectPattern -and $projectName -match $ExemptProjectPattern) {
            Write-Journal 'exempt' $sid8 ("exempt workspace or worktree (user-authorized): $projectName")
            continue
        }
        # UNSET pattern = the exemption frontier is unproven on this host. Identity
        # unproven => no kill is this organ's philosophy (B3), so a kill that could
        # have hit the exempt workspace is never taken: journal and stop BEFORE the
        # dominance branches. The seat names its exempt workspace (scheduled-task
        # action or machine env) to make the kill path reachable again.
        if ($projectName -and -not $ExemptProjectPattern) {
            Write-Journal 'exempt-pattern-unset' $sid8 ("project=$projectName (no -ExemptProjectPattern/CLAUDISH_SESSION_WATCH_EXEMPT_PATTERN — kill path unreachable until the seat names its exempt workspace)")
            continue
        }

        # B3 (CR): workspace identity unestablished => NO kill and no verdict that
        # could arm one. An empty $projectName must not traverse into the
        # sol-majority branch where consent + a positively-bound process would
        # reach StopProcess on a session we cannot place. Journal and stop.
        if (-not $projectName) {
            $solUnk = 0
            if ($s.models.PSObject.Properties[$solId]) { $solUnk = [int]$s.models.PSObject.Properties[$solId].Value }
            Write-Journal 'no-workspace-identity' $sid8 ("sol=$solUnk total=" + $s.requests + " (transcript not found under any project dir — identity unproven, no kill)")
            continue
        }

        $sol = 0
        if ($s.models.PSObject.Properties[$solId]) { $sol = [int]$s.models.PSObject.Properties[$solId].Value }
        $total = [int]$s.requests
        $sonnet = 0
        foreach ($p in $s.models.PSObject.Properties) {
            # By role, like the hub's roleFromModelName (substring, any case): since
            # #555 the fleet's settings name bare roles (`sonnet`), and a
            # `claude-sonnet*` prefix test counted them as zero.
            if ($p.Name -match 'sonnet') { $sonnet += [int]$p.Value }
        }

        if ($sonnet -gt ($total / 2)) {
            Write-Journal 'sonnet-majority' $sid8 ("sonnet=$sonnet total=$total project=$projectName")
            continue
        }

        if ($sol -gt ($total / 2)) {
            $consentFile = Join-Path $ClaudishHome 'session-watch.kill.enabled'
            if (-not (Test-Path $consentFile)) {
                Write-Journal 'kill-blocked-no-consent' $sid8 ("sol=$sol total=$total project=$projectName (consent file absent — detector only)")
                continue
            }
            if ($DryRun) {
                Write-Journal 'dryrun-kill' $sid8 ("sol=$sol total=$total project=$projectName")
                continue
            }
            $bound = @()
            try {
                $bound = @(& $GetProcesses |
                    Where-Object { $_.CommandLine -and ($_.CommandLine -match [regex]::Escape($sid8)) })
            } catch { Write-Journal 'error' $sid8 ("process query failed: " + $_.Exception.Message) }
            if ($bound.Count -gt 0) {
                foreach ($p in $bound) {
                    try {
                        & $StopProcess $p.ProcessId
                        Write-Journal 'killed' $sid8 ("pid=" + $p.ProcessId + " sol=$sol total=$total project=$projectName")
                    } catch {
                        Write-Journal 'error' $sid8 ("kill failed pid=" + $p.ProcessId + ": " + $_.Exception.Message)
                    }
                }
            } else {
                $ageMin = ((Get-Date) - [datetime]$s.last).TotalMinutes
                if ($ageMin -lt 2) {
                    Write-Journal 'no-binding-recent' $sid8 ("last=" + $s.last + " (<2min — cannot conclude exited)")
                } else {
                    Write-Journal 'no-binding-stale' $sid8 ("last=" + $s.last + " (captures stopped, no process bound)")
                }
            }
        } else {
            Write-Journal 'sol-minority' $sid8 ("sol=$sol total=$total project=$projectName")
        }
    }
}

# --- 3. MiniMax coding catalog watch --------------------------------------------
$swStep = [System.Diagnostics.Stopwatch]::StartNew()
try {
    if (-not (Test-Path $HubConfig)) {
        Write-Journal 'catalog-skip' '' ("hub config not found: $HubConfig (catalog watch is hub-only)")
    } else {
        $cfg = Get-Content $HubConfig -Raw -ErrorAction Stop | ConvertFrom-Json
        $apiKey = $cfg.apiKeys.MINIMAX_CODING_API_KEY
        if ($apiKey) {
            $resp = & $FetchCatalog 'https://api.minimax.io/v1/models' $apiKey
            $ids = @($resp.data | ForEach-Object { $_.id } | Sort-Object)
            $baselineFile = Join-Path $ClaudishHome 'session-watch-models.baseline.json'
            if (Test-Path $baselineFile) {
                # PS 5.1 vs 7 divergence: under 5.1 ConvertFrom-Json emits a JSON array as ONE
                # pipeline object, so @() alone nests it (count=1, element=the array) and every
                # -notcontains misfires (measured 07/10: new-model x8 + model-gone x1 on an
                # UNCHANGED catalog). Piping through ForEach-Object unrolls in BOTH interpreters.
                $old = @((Get-Content $baselineFile -Raw -ErrorAction Stop | ConvertFrom-Json) | ForEach-Object { "$_" })
                foreach ($id in $ids) { if ($old -notcontains $id) { Write-Journal 'new-model' '' ("minimax-coding now offers: $id") } }
                foreach ($id in $old) { if ($ids -notcontains $id) { Write-Journal 'model-gone' '' ("minimax-coding retired: $id") } }
            }
            [System.IO.File]::WriteAllText($baselineFile, (ConvertTo-Json -InputObject @($ids)), $Utf8NoBom)
        } else {
            Write-Journal 'catalog-error' '' 'MINIMAX_CODING_API_KEY absent from hub config'
        }
    }
} catch {
    Write-Journal 'catalog-error' '' ("catalog watch failed: " + $_.Exception.Message)
}
$swStep.Stop()
$tCatalog = $swStep.Elapsed.TotalSeconds

# --- 4. split-brain hook (activates when PR #342 merges) -------------------------
# Bounded since #1639: the scan is launched in a child process the tick waits
# for by -SplitBrainTimeoutSec. Before, the hook was waited on with no limit
# at all — on po-2025 (10/12) no run of it ever finished.
$splitBrain = Join-Path $RepoScripts 'split-brain-scan.ps1'
if ($RunSplitBrain -or (Test-Path $splitBrain)) {
    $swStep = [System.Diagnostics.Stopwatch]::StartNew()
    try {
        if ($RunSplitBrain) {
            # injected seam: the same bounded child, with the seam as its body
            $r = Invoke-Bounded -FileName (Get-Process -Id $PID).Path -Encoded (Get-SeamCommand $RunSplitBrain) -TimeoutSec $SplitBrainTimeoutSec -Encoding $Utf8NoBom
        } else {
            # The scan as the BODY of a bounded child, under 5.1 as before. Its
            # lines come back as UTF-8 bytes whatever the seat's console code
            # page (Get-SeamCommand). The scan's own exit code (1: findings,
            # 2: incomplete) is not read here - its lines say so in words.
            $scanBody = [scriptblock]::Create('& ' + "'" + ($splitBrain -replace "'", "''") + "'")
            $r = Invoke-Bounded -FileName 'powershell.exe' -Encoded (Get-SeamCommand $scanBody) -TimeoutSec $SplitBrainTimeoutSec -Encoding $Utf8NoBom
        }
        if ($r.TimedOut) {
            $nTimeouts++
            Write-Journal 'timeout' '' ('split-brain: no answer after {0} s (limit -SplitBrainTimeoutSec) - process tree {1} killed; the step was skipped this tick' -f $SplitBrainTimeoutSec, $r.ChildId)
        } else {
            $sbOut = @($r.Lines)
            $digest = ($sbOut | Select-Object -Last 3) -join ' | '
            if ($digest) { Write-Journal 'split-brain' '' $digest }
        }
    } catch {
        Write-Journal 'error' '' ("split-brain scan failed: " + $_.Exception.Message)
    }
    $swStep.Stop()
    $tSplit = $swStep.Elapsed.TotalSeconds
}

# --- 5. rogue schtasks detector (po-2027 escalation 07/10) -----------------------
# An agent created a Windows scheduled task to carry its session cadence instead of
# CronCreate (split-brain class: launcher vs in-session scheduler drift apart). The
# criterion is the ACTION, never the name: a task whose command launches a claude
# session (claude.exe, --print, /continue, /coordinate). Our organs launch only
# powershell/wscript/python — no claude.exe — so the predicate needs no allowlist.
# Journal the task NAME only: a /TR line can carry credentials (docker-events #192
# lesson) and never enters the journal.
# DETECTOR BOUNDARY (N3, CR): the predicate sees only actions literally carrying
# claude.exe/--print//continue//coordinate — a cadence carried by a .vbs/.cmd launcher
# that reaches claude indirectly escapes it. A "clean" verdict from this detector is a
# WEAK negative (nothing of the SEEN class was found), never proof that no rogue exists.
$swStep = [System.Diagnostics.Stopwatch]::StartNew()
try {
    # The query runs in a bounded child (#1639): a hung Schedule service used
    # to hold the tick forever.
    $r = Invoke-Bounded -FileName (Get-Process -Id $PID).Path -Encoded (Get-SeamCommand $GetSchTasks) -TimeoutSec $SchTasksTimeoutSec -Encoding $Utf8NoBom
    if ($r.TimedOut) {
        $nTimeouts++
        Write-Journal 'timeout' '' ('schtasks: no answer after {0} s (limit -SchTasksTimeoutSec) - process tree {1} killed; the rogue-task detector was blind this tick' -f $SchTasksTimeoutSec, $r.ChildId)
    } elseif ($r.ExitCode -ne 0) {
        Write-Journal 'error' '' ("schtasks detector failed: the query exited " + $r.ExitCode + ": " + (Get-FirstErrorLine $r.ErrorText))
    } else {
        $csv = $r.Lines
        foreach ($ln in $csv) {
            if ($ln -notmatch 'claude') { continue }
            if ($ln -match 'claude\.exe|claude"?\s+--print|--print\b.*claude|/continue|/coordinate') {
                if ($ln -match '^"[^"]*","([^"]*)"') { $tn = $Matches[1] } else { $tn = '(unparsed)' }
                if ($tn -notmatch '\\Microsoft\\') {
                    Write-Journal 'rogue-schtasks' '' ("task=$tn — action launches a claude session (split-brain class)")
                }
            }
        }
    }
} catch {
    Write-Journal 'error' '' ("schtasks detector failed: " + $_.Exception.Message)
}
$swStep.Stop()
$tTasks = $swStep.Elapsed.TotalSeconds

# --- 6. the tick's duration ------------------------------------------------------
# One line per tick that ran, the number a surveillance reads to see the organ
# keep up with its own cadence (#1639). Invariant digits, never the locale's
# comma. timeouts= counts the steps killed at their limit this tick.
Write-Journal 'tick-duration' '' ('total_s={0} scan_s={1} catalog_s={2} split_brain_s={3} schtasks_s={4} timeouts={5}' -f (Get-Tenths $tickClock.Elapsed.TotalSeconds), (Get-Tenths $tScan), (Get-Tenths $tCatalog), (Get-Tenths $tSplit), (Get-Tenths $tTasks), $nTimeouts)

# The marker goes first and the run mutex after it. Reversed, a tick that took
# the mutex in between would read the closing tick's marker as a dead run; as
# ordered, a tick dying between the two closes unreported - it had run all its
# steps.
try {
    if ($markerWritten -and [System.IO.File]::Exists($runMarker)) { [System.IO.File]::Delete($runMarker) }
} catch { Write-Journal 'error' '' ('run marker not removed, the next tick will report a recovery that did not happen: ' + $_.Exception.Message) }
if ($runMutex -and $runOwned) { try { $runMutex.ReleaseMutex() } catch {} }

exit 0
