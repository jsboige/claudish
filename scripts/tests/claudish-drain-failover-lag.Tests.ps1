<#
    Pester 5 suite for the #1617 failover-events lag gate of claudish-drain.ps1:
    the pre-pass, the pre-gesture tick's measured verdict, the recreate
    refusal and its three shapes.

    Run:  bun run test:scripts        (pwsh 7)
          bun run test:scripts:win51  (Windows PowerShell 5.1 — what the task runs)

    ITS OWN FILE (#1320 mechanism; review of #1627, 10/12)
    ----------------
    The CI job `pester-scripts` has a 30-minute timeout and the `drain` job
    was already close to it on the `main` lineage. With this Describe inside
    `claudish-drain.Tests.ps1`, both `drain` legs of run 48430998872 were
    cancelled at the cap (ai-01, 10/12). So it lives here, on its own `suite`
    value (`drain-lag`): same hermetic runner, same one-file-per-invocation
    loop, no test skipped or removed.

    THE FIXTURE BLOCK IS THE DRAIN FILE'S
    ------------------------------------
    `BeforeAll` / `AfterAll` below are the `claudish-drain.Tests.ps1` ones,
    copied verbatim (the docker.cmd shim, the dot-source, the helpers):
    Pester keeps a BeforeAll inside its own container, so a second file needs
    its own. A shim fix goes to BOTH files.

    WHAT IS PINNED
    --------------
    #1617 founding measurement (hub, 09/12 11:44Z): the pre-gesture tick
    wrote `FAILOVER-TICK ok` while the collector was 26 h behind — it had
    read ONE 30-min slice of a 26 h backlog, and the recreate destroyed the
    rest. Since then `ok` is MEASURED. Since the 10/12 review:
      - the lag is measured and the bounded catch-up runs in a PRE-PASS, on
        a recreate only, BEFORE the drain wait and unfrozen — like the
        #141/#716/#1395 guards, the refusal spends no drain;
      - the pre-gesture tick is back to its #368 ONE-round shape (the only
        part of #1617 inside the freeze window), and its own ask of the
        refusal catches only a lag that grew during the wait;
      - the refusal names the third shape (state present, collector task
        absent) and its three exits.
    Worst case at the defaults: the pre-pass spends budget + one
    overshooting round = 240 + 120 = 360 s; after the wait, <= the single
    tick's 120 s.
#>

BeforeAll {
    $script:ScriptsRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
    $script:DrainScript = Join-Path $script:ScriptsRoot 'claudish-drain.ps1'

    $script:TestDir = Join-Path ([System.IO.Path]::GetTempPath()) ("claudish-drain-tests-" + [guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Path $script:TestDir -Force | Out-Null
    $script:ShimDir = Join-Path $script:TestDir 'shim'
    New-Item -ItemType Directory -Path $script:ShimDir -Force | Out-Null
    $script:TestLog = Join-Path $script:TestDir 'drain.log'
    $script:CallsLog = Join-Path $script:TestDir 'docker-calls.log'
    $script:EnvFile = Join-Path $script:TestDir 'test.env'
    [System.IO.File]::WriteAllText($script:EnvFile, "CLAUDISH_FAILOVER_SONNET=example@model`n", (New-Object System.Text.UTF8Encoding($false)))

    $shim = @'
@echo off
if "%SHIM_LOG%"=="" exit /b 1
echo %* >> "%SHIM_LOG%"
if "%1"=="ps" goto :ps
if "%1"=="inspect" goto :inspect
if "%1"=="image" goto :image
if "%1"=="port" goto :port
if "%1"=="start" goto :start
if "%1"=="rm" goto :rm
if "%1"=="restart" goto :restart
if "%1"=="compose" goto :compose
exit /b 0

:ps
if exist "%SHIM_DIR%\ps_out.txt" type "%SHIM_DIR%\ps_out.txt"
exit /b 0

:inspect
:: #1411 x #1395 -- ONE label read serves BOTH guards: the compose PROJECT
:: guard (com.docker.compose.project.working_dir) and the image probe
:: (com.docker.compose.service). The source reads this block exactly once
:: (#1411's pin), so the shim routes the ONE argv to ONE branch. Match on the
:: QUOTE-FREE template `{{json .Config.Labels}}`: a branch keyed on the label
:: name cannot work -- the name lives in the JSON output, not in the argv.
:: And an argv-keyed branch on a quoted template would be blind to the 5.1
:: defect this shim exists beside -- Windows PowerShell 5.1 strips the
:: embedded quotes before the .cmd sees them, so a `{{index .Config.Labels
:: "…"}}` read dies on the real docker with exit 64 while this shim happily
:: matched it (measured 04/12 on the live seat).
echo %* | findstr /C:"json .Config.Labels" >nul
if not errorlevel 1 goto :inspect_labels
echo %* | findstr /C:"State.StartedAt" >nul
if not errorlevel 1 goto :inspect_startedat
echo %* | findstr /C:"{{.Image}}" >nul
if not errorlevel 1 goto :inspect_image
if exist "%SHIM_DIR%\inspect_out.txt" (type "%SHIM_DIR%\inspect_out.txt") else (echo true)
if not exist "%SHIM_DIR%\inspect_exit.txt" exit /b 0
set /p IE=<"%SHIM_DIR%\inspect_exit.txt"
exit /b %IE%

:: The label block, as `docker inspect --format '{{json .Config.Labels}}'`
:: prints it. Whichever fixture a test wrote is served, in this order:
::   inspect_labels_out.txt -- a SHAPED block (#1395: '{}' = no service
::                              label while the project declares several
::                              services)
::   workingdir_out.txt     -- the po-2026 shape (#1411: the container was
::                              created from another clone)
::   neither                -- NO output at all: a container compose did not
::                              create, which #1411 reads as "nothing to
::                              compare" and #1395 as "fall back to the
::                              project's own shape".
:: workingdir_exit.txt forces a FAILED read (stderr message, no stdout, that
:: exit code) -- the shape `docker inspect` has when the container is gone or
:: when the template itself is rejected: on 5.1 a quoted template answered
:: `function "com" not defined` with exit 64 (measured 04/12).
:inspect_labels
if exist "%SHIM_DIR%\workingdir_exit.txt" goto :inspect_labels_fail
if exist "%SHIM_DIR%\inspect_labels_out.txt" goto :inspect_labels_shaped
if exist "%SHIM_DIR%\workingdir_out.txt" goto :inspect_labels_workingdir
exit /b 0
:inspect_labels_shaped
type "%SHIM_DIR%\inspect_labels_out.txt"
exit /b 0
:inspect_labels_workingdir
type "%SHIM_DIR%\workingdir_out.txt"
exit /b 0
:inspect_labels_fail
set /p WDE=<"%SHIM_DIR%\workingdir_exit.txt"
echo Error response from daemon: No such object: claudish-proxy 1>&2
exit /b %WDE%

:: #1395 -- the image guard's read of the RUNNING side. Its own fixture, so
:: a test can shape the image without touching the env probe the cascade
:: guards read through inspect_out.txt. No file = the default below, and it
:: is the SAME id as :image_id's: a test that shapes nothing measures
:: "image unchanged".
:inspect_image
if exist "%SHIM_DIR%\inspect_image_out.txt" (type "%SHIM_DIR%\inspect_image_out.txt") else (echo sha256:running-default)
if not exist "%SHIM_DIR%\inspect_image_exit.txt" exit /b 0
set /p IIE=<"%SHIM_DIR%\inspect_image_exit.txt"
exit /b %IIE%

:inspect_startedat
:: StartedAt is read TWICE by the clock-free no-op verdict (before the verb,
:: then after). `startedat_out.txt` serves the FIRST call (the "before"
:: reading); `startedat2_out.txt`, when present, serves every later call (the
:: "after" reading). No startedat2 file means the container never restarted —
:: both reads are identical.
if exist "%SHIM_DIR%\startedat_used.flag" goto :inspect_startedat_next
if not exist "%SHIM_DIR%\startedat_out.txt" goto :inspect_startedat_mark
type "%SHIM_DIR%\startedat_out.txt"
:inspect_startedat_mark
type nul > "%SHIM_DIR%\startedat_used.flag"
exit /b 0
:inspect_startedat_next
if exist "%SHIM_DIR%\startedat2_out.txt" type "%SHIM_DIR%\startedat2_out.txt"
if not exist "%SHIM_DIR%\startedat2_out.txt" if exist "%SHIM_DIR%\startedat_out.txt" type "%SHIM_DIR%\startedat_out.txt"
exit /b 0

:image
echo %* | findstr /C:"{{.Id}}" >nul
if not errorlevel 1 goto :image_id
if exist "%SHIM_DIR%\image_out.txt" (type "%SHIM_DIR%\image_out.txt") else (echo 2026-09-24T22:47:44.000000000Z)
exit /b 0

:: #1395 -- `docker image inspect --format {{.Id}} <name>`: the CANDIDATE
:: side of the image guard. A non-zero exit is the "not present locally"
:: shape (compose would pull it).
:image_id
if exist "%SHIM_DIR%\image_id_out.txt" (type "%SHIM_DIR%\image_id_out.txt") else (echo sha256:running-default)
if not exist "%SHIM_DIR%\image_id_exit.txt" exit /b 0
set /p IID=<"%SHIM_DIR%\image_id_exit.txt"
exit /b %IID%

:port
:: #1295 -- `docker port <container> 3000/tcp`. A fixture file names the
:: published mapping; NO file means the CLI answer is empty, which is the
:: pre-#1295 fallback path (one door: the caller's URL) every older test
:: already runs on.
if exist "%SHIM_DIR%\port_out.txt" type "%SHIM_DIR%\port_out.txt"
exit /b 0

:start
if not exist "%SHIM_DIR%\start_exit.txt" goto :start_ok
set /p SE=<"%SHIM_DIR%\start_exit.txt"
exit /b %SE%
:start_ok
echo %2
exit /b 0

:rm
if not exist "%SHIM_DIR%\rm_exit.txt" goto :rm_ok
set /p RE=<"%SHIM_DIR%\rm_exit.txt"
exit /b %RE%
:rm_ok
echo %2
exit /b 0

:restart
if not exist "%SHIM_DIR%\restart_exit.txt" goto :restart_ok
set /p RSE=<"%SHIM_DIR%\restart_exit.txt"
echo %4
exit /b %RSE%
:restart_ok
echo %4
exit /b 0

:compose
:: #1395 -- the image guard's READ-ONLY probes come before the `up -d` they
:: guard: `docker compose config --format json`, and -- for a service that
:: declares only `build:` (ai-01 CR, 04/12) -- `config --images <service>`.
:: They have their own fixtures and never write the
:: "compose-stopping-old-container" marker: that marker is what the suite's
:: "compose never ran" assertions read (Assert-NoComposeDeploy). A blanket
:: "no line starts with compose" would forbid that probe and fail on a guard
:: that did nothing wrong.
:: #1401 -- the shim records the directory compose was called IN
:: (compose_cwd.txt): the probe must ask compose in the compose dir, and
:: nothing else asserted that (the mutant `Push-Location $ComposeDir` ->
:: `Push-Location "."` kept 15/15 green).
echo %CD% >> "%SHIM_DIR%\compose_cwd.txt"
echo %* | findstr /C:"config --format json" >nul
if not errorlevel 1 goto :compose_config
echo %* | findstr /C:"config --images" >nul
if not errorlevel 1 goto :compose_images
echo compose-stopping-old-container >> "%SHIM_LOG%"
if exist "%SHIM_DIR%\compose_stderr.txt" type "%SHIM_DIR%\compose_stderr.txt" 1>&2
if not exist "%SHIM_DIR%\compose_exit.txt" exit /b 0
set /p CE=<"%SHIM_DIR%\compose_exit.txt"
exit /b %CE%

:compose_config
if exist "%SHIM_DIR%\compose_config_exit.txt" goto :compose_config_exit
if exist "%SHIM_DIR%\compose_config.json" (type "%SHIM_DIR%\compose_config.json") else (echo {"services":{"claudish-proxy":{"image":"test-image:tag"}}})
exit /b 0
:compose_config_exit
set /p CCE=<"%SHIM_DIR%\compose_config_exit.txt"
exit /b %CCE%

:: #1395 CR -- `compose config --format json` omits the `image` key of a
:: `build:`-only service (measured 04/12 on the repo's own compose file read
:: without its override); `config --images` names it.
:: #1401 -- compose is asked for THE service: `config --images <service>`.
:: The OLD form paired the index of a service in `config --services` with the
:: image at the same index in `config --images`, and compose does not order
:: those two lists the same way twice (ai-01, 05/12: 8 runs one order, 4 the
:: other on ONE project). The answer comes from
:: compose_images_by_service.txt (lines "service=image"); a service with NO
:: line there has NO image (compose names none) -- a real shape, exit 0. A
:: service compose does not know exits 1 ("no such service"): those are
:: named in compose_unknown_service.txt. No fixture at all = the one image
:: the default JSON declares. compose_listing_exit.txt fails the call.
:compose_images
if exist "%SHIM_DIR%\compose_listing_exit.txt" goto :compose_listing_fail
shift
set "SVC="
:compose_images_find
if "%~1"=="" goto :compose_images_have
if "%~1"=="--images" (
    set "SVC=%~2"
    goto :compose_images_have
)
shift
goto :compose_images_find
:compose_images_have
if "%SVC%"=="" goto :compose_images_none
if exist "%SHIM_DIR%\compose_unknown_service.txt" goto :compose_images_unknown
:compose_images_map
if not exist "%SHIM_DIR%\compose_images_by_service.txt" (
    echo test-image:tag
    exit /b 0
)
for /f "usebackq tokens=1,* delims==" %%A in ("%SHIM_DIR%\compose_images_by_service.txt") do (
    if "%%A"=="%SVC%" (
        echo %%B
        exit /b 0
    )
)
goto :compose_images_none
:compose_images_none
exit /b 0
:compose_images_unknown
findstr /B /C:"%SVC%" "%SHIM_DIR%\compose_unknown_service.txt" >nul
if errorlevel 1 goto :compose_images_map
echo no such service: %SVC% 1>&2
exit /b 1
:compose_listing_fail
set /p CLE=<"%SHIM_DIR%\compose_listing_exit.txt"
exit /b %CLE%
'@
    # A .cmd batch file MUST carry CRLF: cmd.exe's `goto :label` search fails
    # on LF-only files ("Le système ne trouve pas le nom de fichier de
    # commandes", exit 1) — measured 2026-09-24 on an `autocrlf=input` checkout
    # where the here-string's endings leak straight into docker.cmd and the
    # plain-restart test fails 1/15 while an `autocrlf=true` clone (po-2026)
    # passes 15/15. Normalizing here makes the suite independent of each
    # machine's git config.
    $shim = $shim -replace "`r?`n", "`r`n"
    [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'docker.cmd'), $shim, (New-Object System.Text.ASCIIEncoding))

    $env:SHIM_DIR = $script:ShimDir
    $env:SHIM_LOG = $script:CallsLog
    $script:OldPath = $env:Path
    $env:Path = "$script:ShimDir;$env:Path"

    # Prove the suite cannot reach the real docker CLI. If this assert fires,
    # every "zero docker calls" assertion below is testing the wrong binary —
    # and the suite may be mutating a live container.
    $dockerCmd = Get-Command docker -ErrorAction SilentlyContinue
    if (-not $dockerCmd -or $dockerCmd.Source -notlike "$script:ShimDir*") {
        throw "docker resolves to '$($dockerCmd.Source)' — expected the suite's shim in $script:ShimDir. Aborting before any test can touch a real container."
    }

    # Dot-source defines the functions only (standalone guard sees '.').
    # The script's param() then runs here with defaults — reassign the ones
    # the functions resolve dynamically so the suite never touches the real
    # ~/.claudish (same clobber the watchdog saves/restores around).
    . $script:DrainScript
    $LogPath = $script:TestLog
    # #368 — neutralize the pre-gesture failover-events tick for every suite
    # test (same pattern as $LogPath above): the default points at the REAL
    # collector, which would spawn a powershell.exe child per test against the
    # shim. The dedicated #368 Describe binds -FailoverTickCollectorPath to
    # fixtures instead.
    $DrainFailoverTickCollector = ''

    function Reset-DrainFixture {
        Remove-Item -LiteralPath $script:CallsLog -Force -ErrorAction SilentlyContinue
        foreach ($f in 'ps_out.txt', 'inspect_out.txt', 'inspect_exit.txt', 'compose_exit.txt', 'compose_stderr.txt', 'image_out.txt', 'port_out.txt', 'start_exit.txt', 'rm_exit.txt', 'restart_exit.txt', 'startedat_out.txt', 'startedat2_out.txt', 'startedat_used.flag', 'workingdir_out.txt', 'workingdir_exit.txt', 'inspect_image_out.txt', 'inspect_image_exit.txt', 'inspect_labels_out.txt', 'image_id_out.txt', 'image_id_exit.txt', 'compose_config.json', 'compose_config_exit.txt', 'compose_images_by_service.txt', 'compose_unknown_service.txt', 'compose_listing_exit.txt', 'compose_cwd.txt') {
            Remove-Item -LiteralPath (Join-Path $script:ShimDir $f) -Force -ErrorAction SilentlyContinue
        }
        Remove-Item -LiteralPath $script:TestLog -Force -ErrorAction SilentlyContinue
    }

    function Get-DrainLogText {
        if (Test-Path -LiteralPath $script:TestLog) { return (Get-Content -LiteralPath $script:TestLog) -join "`n" }
        return ''
    }

    function Get-CallsText {
        if (Test-Path -LiteralPath $script:CallsLog) { return (Get-Content -LiteralPath $script:CallsLog) -join "`n" }
        return ''
    }

    function Assert-NoComposeDeploy {
        # #1395 -- the image guard READS compose before it deploys:
        # `docker compose ... config --format json` asks compose what it WOULD
        # deploy. That read is not a stop, and the shim knows it: it writes the
        # marker "compose-stopping-old-container" on every compose call EXCEPT
        # that read. So the marker is the exact "a deploy compose ran" signal,
        # and "compose never ran" must be asserted against it -- a blanket
        # "no line starts with compose" forbids the guard's own probe.
        (Get-CallsText) | Should -Not -Match 'compose-stopping-old-container'
    }

    function Wait-WatchLogMatch {
        # #428 — the -Detach fixtures write their handshake line FIRST
        # (`START pid <pid>`) and their parameter dump as a LATER append, while
        # Start-DrainDetached returns as soon as it observes the handshake. A
        # single read straight after the call can therefore observe a file that
        # does not yet hold the dump — measured on po-2026: the same test
        # reddened 1 full run in N (526 ms) and passed in isolation (896 ms).
        # Poll to a bounded budget instead of racing the child: the assertion
        # is unchanged, only its timing is. Returns the last text read, so a
        # GENUINE quoting defect still fails the caller's -Match (the timeout
        # path returns the short text and the assert fires, never a false
        # green). 15 s sits far inside the 25 s the detached entry is given.
        param([string]$Path, [string]$Pattern, [int]$TimeoutSec = 15)
        $deadline = (Get-Date).AddSeconds($TimeoutSec)
        $raw = ''
        do {
            if (Test-Path -LiteralPath $Path) { $raw = Get-Content -LiteralPath $Path -Raw }
            if ($raw -and $raw -match $Pattern) { return $raw }
            Start-Sleep -Milliseconds 50
        } while ((Get-Date) -lt $deadline)
        return $raw
    }
}

AfterAll {
    $env:Path = $script:OldPath
    Remove-Item -LiteralPath $script:TestDir -Recurse -Force -ErrorAction SilentlyContinue
}

Describe 'Invoke-ClaudishDrainedRestart — the #1617 failover-events lag gate: pre-pass, measured tick, refusal and its shapes' {
    BeforeAll {
        $utf8 = New-Object System.Text.UTF8Encoding($false)
        $lagTickDir = Join-Path $TestDrive 'lag-tick'
        New-Item -ItemType Directory -Path $lagTickDir -Force | Out-Null
        $script:LagHome = Join-Path $TestDrive 'lag-home'
        New-Item -ItemType Directory -Path $script:LagHome -Force | Out-Null
        $script:LagEnv = Join-Path $TestDrive 'lag.env'
        [System.IO.File]::WriteAllText($script:LagEnv, "CLAUDISH_FAILOVER_SONNET=example@model`n", $utf8)

        # Write a collector state file the way the collector writes it (no
        # BOM, ConvertTo-Json shape) with a watermark N minutes old. The
        # interpreter typing difference (pwsh7 DateTime / 5.1 string) is why
        # the watermark renders invariant here: the drain must read BOTH the
        # same. <0 minutes = in the future, the fresh-watermark shape.
        # #1679 — the collector's OWN verdict fields (WatermarkReason,
        # Last.Reason) are optional here: the refusal names them when they
        # are there, and says nothing about them when they are not.
        function Write-LagState {
            param([int]$BehindMinutes, [int]$Slice = 30, [string]$WatermarkReason = '', [string]$LastReason = '', [string]$CoherenceReason = '')
            $wm = [DateTimeOffset]::UtcNow.AddMinutes(-1 * $BehindMinutes).ToString('yyyy-MM-ddTHH:mm:ss.fffZ', [System.Globalization.CultureInfo]::InvariantCulture)
            $extra = ''
            if ($WatermarkReason) { $extra += "`n  `"WatermarkReason`": `"$WatermarkReason`"," }
            if ($LastReason -or $CoherenceReason) {
                # Valid JSON on BOTH interpreters: Windows PowerShell 5.1's
                # ConvertFrom-Json is strict and refuses a trailing comma,
                # while pwsh 7 tolerates one — the first shape of this fixture
                # carried one, and the 5.1 leg read the state as UNREADABLE
                # (no pre-pass line at all, the recreate went through).
                $fields = @("`"Ok`": false", "`"Reason`": `"$LastReason`"")
                if ($CoherenceReason) { $fields += "`"CoherenceReason`": `"$CoherenceReason`"" }
                $extra += "`n  `"Last`": { $($fields -join ', ') },"
            }
            $json = "{`n  `"AtUtc`": `"$wm`",`n  `"SinceUtc`": `"$wm`",`n  `"SliceMinutes`": $Slice,$extra`n  `"InstanceId`": `"abcdef123456`",`n  `"Seen`": [`"fp1`", `"fp2`"]`n}"
            [System.IO.File]::WriteAllText((Join-Path $script:LagHome 'failover-events-state.json'), $json, $utf8)
        }

        # No state file at all: since the 09/12 arbitration the drain runs no
        # tick and writes `FAILOVER-TICK absent` (pinned below) — never `ok`.
        function Remove-LagState { Remove-Item -LiteralPath (Join-Path $script:LagHome 'failover-events-state.json') -Force -ErrorAction SilentlyContinue }

        # The catch-up fixture: a collector that, per invocation, advances
        # the state's watermark by one 30-min slice over its PREVIOUS
        # watermark (counter file, not wall clock, so a re-run is
        # deterministic). Accepts the arguments the drain passes, like the
        # #368 fixtures.
        $script:AdvancesBody = @'
param([string]$Container, [string]$ClaudishHome, [string]$HealthUrl)
$statePath = Join-Path $ClaudishHome 'failover-events-state.json'
$counterPath = Join-Path $ClaudishHome 'advances.count'
$n = 0
if (Test-Path -LiteralPath $counterPath) { $n = [int](Get-Content -LiteralPath $counterPath -Raw) }
Set-Content -LiteralPath $counterPath -Value ($n + 1)
if (-not (Test-Path -LiteralPath $statePath)) { Set-Content -LiteralPath $statePath -Value '{"SinceUtc": "2026-01-01T00:00:00.000Z", "SliceMinutes": 30}'; exit 0 }
$raw = Get-Content -LiteralPath $statePath -Raw | ConvertFrom-Json
$wm = [DateTimeOffset]::Parse($raw.SinceUtc, [System.Globalization.CultureInfo]::InvariantCulture).AddMinutes(30)
$next = '{"SinceUtc": "' + $wm.ToString('yyyy-MM-ddTHH:mm:ss.fffZ', [System.Globalization.CultureInfo]::InvariantCulture) + '", "SliceMinutes": 30}'
[System.IO.File]::WriteAllText($statePath, $next, (New-Object System.Text.UTF8Encoding($false)))
exit 0
'@
        [System.IO.File]::WriteAllText((Join-Path $lagTickDir 'tick-advance.ps1'), $script:AdvancesBody, $utf8)

        # How many times the fixtures were launched: the counter the two
        # fixtures above keep in the home the Describe shares. Read it only
        # after a `Remove-Item … advances.count` of your own.
        function Get-LagLaunches {
            $p = Join-Path $script:LagHome 'advances.count'
            if (-not (Test-Path -LiteralPath $p)) { return 0 }
            return [int](Get-Content -LiteralPath $p -Raw)
        }
    }

    It 'a FRESH watermark (within one slice): the pre-pass runs no round, the pre-gesture tick runs ONE and still writes FAILOVER-TICK ok' {
        # The healthy seat's recreate: measured within one slice before the
        # wait, so the pre-pass launches nothing; the #368 tick's single
        # round right before the verb persists the last slice. Exactly ONE
        # launch: the tick is back to its cheap one-round shape.
        Reset-DrainFixture
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'ps_out.txt'), 'claudish-proxy running', (New-Object System.Text.ASCIIEncoding))
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'inspect_out.txt'), "PATH=/usr/bin`n", (New-Object System.Text.ASCIIEncoding))
        Remove-Item -LiteralPath (Join-Path $script:LagHome 'advances.count') -Force -ErrorAction SilentlyContinue
        Write-LagState -BehindMinutes (-5)
        $r = Invoke-ClaudishDrainedRestart -Reason 'lag-fresh' -Url 'http://127.0.0.1:1' -Recreate -EnvFile $script:LagEnv `
            -FreezeClaudishHome $script:LagHome `
            -FailoverTickCollectorPath (Join-Path $lagTickDir 'tick-advance.ps1') -FailoverTickTimeoutSec 30
        $r | Should -BeTrue
        $log = Get-DrainLogText
        $log | Should -Match ([regex]::Escape('FAILOVER-TICK pre-pass — watermark '))
        $log | Should -Match 'nothing to catch up before the drain wait'
        $log | Should -Match 'FAILOVER-TICK ok'
        $log | Should -Match 'lag .*m within slice 30m'
        # #1679 C2 — the clause says "up to the watermark": with a lag of up
        # to one slice, the last minutes are NOT persisted. The founding
        # sentence ("persisted before the gesture") overstated it.
        $log | Should -Match ([regex]::Escape('persisted up to the watermark'))
        $log | Should -Not -Match ([regex]::Escape('persisted before the gesture'))
        $log | Should -Match 'OUTCOME success'
        $log | Should -Not -Match 'behind'
        $log | Should -Not -Match 'REFUSED'
        Get-LagLaunches | Should -Be 1
    }

    It 'the state reader clamps the slice to the collector''s OWN band [5..30] — a bogus slice never reads as a wide one (#1679 A1/A2)' {
        # #1617 shipped the clamp with NO pin: every fixture wrote 30, and
        # the mutant that REMOVES the clamp survived the whole lag file on
        # both interpreters (ai-01's own 20-mutant bench: 19 killed, 1
        # survived — this one). Without the clamp a state carrying a huge
        # slice makes `lag <= slice` true for anything — the founding defect
        # of #1617 (a 26 h lag reading `FAILOVER-TICK ok`).
        # The band is the COLLECTOR's own ([MinSliceMinutes..SliceMinutes]
        # = [5..30] at its defaults): the documented task recipe passes no
        # -SliceMinutes and the collector never writes a slice outside it
        # (its own read at failover-events-collect.ps1:368 applies the same
        # fallback — the 30-min default). The drain used to believe
        # [5..240], a range the collector does not honour (#1679 A2):
        # narrowing it can only refuse more, never less.
        Reset-DrainFixture
        Write-LagState -BehindMinutes 5 -Slice 9999
        (Get-DrainFailoverTickState -ClaudishHome $script:LagHome).SliceMinutes | Should -Be 30
        Write-LagState -BehindMinutes 5 -Slice 0
        (Get-DrainFailoverTickState -ClaudishHome $script:LagHome).SliceMinutes | Should -Be 30
        Write-LagState -BehindMinutes 5 -Slice 4
        (Get-DrainFailoverTickState -ClaudishHome $script:LagHome).SliceMinutes | Should -Be 30
        # 31..240: the band the drain used to believe and the collector does
        # not honour.
        Write-LagState -BehindMinutes 5 -Slice 31
        (Get-DrainFailoverTickState -ClaudishHome $script:LagHome).SliceMinutes | Should -Be 30
        Write-LagState -BehindMinutes 5 -Slice 240
        (Get-DrainFailoverTickState -ClaudishHome $script:LagHome).SliceMinutes | Should -Be 30
        # In band: the state's own slice is the collector's, and it is read
        # as it is — a reader that always answered 30 would be just as wrong.
        Write-LagState -BehindMinutes 5 -Slice 15
        (Get-DrainFailoverTickState -ClaudishHome $script:LagHome).SliceMinutes | Should -Be 15
        Write-LagState -BehindMinutes 5 -Slice 5
        (Get-DrainFailoverTickState -ClaudishHome $script:LagHome).SliceMinutes | Should -Be 5
        Write-LagState -BehindMinutes 5 -Slice 30
        (Get-DrainFailoverTickState -ClaudishHome $script:LagHome).SliceMinutes | Should -Be 30
    }

    It 'the state reader decodes UTF-8 BY NAME - a non-ASCII character of a reason survives the round trip (#1617)' {
        # The collector writes this file as UTF-8 without a BOM. Under
        # Windows PowerShell 5.1 Get-Content decoded it as the ANSI code
        # page when no encoding was named: on po-2028 (13/12) the same
        # mismatch made the collector's state DOUBLE on every tick. The
        # reader's reasons are truncated at 120 characters, so a mangled
        # one is also a different one.
        Reset-DrainFixture
        $arrow = [string][char]0x2192
        $reason = 'window holds a line at 2026-12-12T05:28:29.615Z ' + $arrow + ' sonnet nominal'
        Write-LagState -BehindMinutes 5 -CoherenceReason $reason
        $read = Get-DrainFailoverTickState -ClaudishHome $script:LagHome
        $read.CoherenceReason | Should -Be $reason
        $read.CoherenceReason.Contains($arrow) | Should -Be $true
        # ...and no cp1252 reading of the arrow's three UTF-8 bytes
        $read.CoherenceReason.Contains([string][char]0x00E2) | Should -Be $false
    }

    It 'a 26 h-old watermark with a bogus slice NEVER produces ok (#1679 A1)' {
        # The end-to-end half of the same pin: the state carries
        # "SliceMinutes": 9999 and a 26 h-old watermark, and the collector
        # fixture leaves the state untouched (the collector's own held shape),
        # so the bogus slice survives the whole run. With the clamp the slice
        # reads 30: the lag is 20 slices behind, the catch-up runs, the
        # watermark holds, the line is `behind`. Without the clamp the slice
        # reads 9999: `lag <= slice` is true for anything, the pre-pass
        # catches up NOTHING and the tick writes `FAILOVER-TICK ok` on a
        # 26 h backlog — the founding defect of #1617, back.
        # The refusal is disabled here (-FailoverTickMaxLagMinutes 0): this
        # pin is the LINE, the refusal has its own Its below.
        $holdBody = @'
param([string]$Container, [string]$ClaudishHome, [string]$HealthUrl)
$counterPath = Join-Path $ClaudishHome 'advances.count'
$n = 0
if (Test-Path -LiteralPath $counterPath) { $n = [int](Get-Content -LiteralPath $counterPath -Raw) }
Set-Content -LiteralPath $counterPath -Value ($n + 1)
exit 0
'@
        [System.IO.File]::WriteAllText((Join-Path $lagTickDir 'tick-hold.ps1'), $holdBody, $utf8)
        Reset-DrainFixture
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'ps_out.txt'), 'claudish-proxy running', (New-Object System.Text.ASCIIEncoding))
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'inspect_out.txt'), "PATH=/usr/bin`n", (New-Object System.Text.ASCIIEncoding))
        Remove-Item -LiteralPath (Join-Path $script:LagHome 'advances.count') -Force -ErrorAction SilentlyContinue
        Write-LagState -BehindMinutes 1560 -Slice 9999
        $r = Invoke-ClaudishDrainedRestart -Reason 'lag-bogus-slice' -Url 'http://127.0.0.1:1' -Recreate -EnvFile $script:LagEnv `
            -FreezeClaudishHome $script:LagHome `
            -FailoverTickCollectorPath (Join-Path $lagTickDir 'tick-hold.ps1') -FailoverTickTimeoutSec 30 `
            -FailoverTickCatchupBudgetSec 60 -FailoverTickMaxLagMinutes 0
        $r | Should -BeTrue
        $log = Get-DrainLogText
        $log | Should -Not -Match 'FAILOVER-TICK ok'
        $log | Should -Not -Match ([regex]::Escape('within slice 9999m'))
        $log | Should -Match 'FAILOVER-TICK behind'
        $log | Should -Match ([regex]::Escape('FAILOVER-TICK pre-pass catch-up round 1: watermark held at '))
        $log | Should -Match 'OUTCOME success'
    }

    It 'a 26 h-old watermark NEVER produces ok — the behind line names the watermark and the range at stake' {
        # The founding measurement (hub 09/12 11:44Z): the tick wrote `ok`
        # while the collector was 26 h behind — it had read ONE slice of a
        # 26 h backlog, and the recreate destroyed the rest. The catch-up
        # fixture advances one slice per round, so 26 h (1560 min) spends the
        # 6 s budget long before it catches up: the pre-pass must end on the
        # issue's line, with the watermark instant in it. The lag REFUSAL is
        # disabled here (-FailoverTickMaxLagMinutes 0): this pin is the LINE;
        # the refusal has its own Its below.
        Reset-DrainFixture
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'ps_out.txt'), 'claudish-proxy running', (New-Object System.Text.ASCIIEncoding))
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'inspect_out.txt'), "PATH=/usr/bin`n", (New-Object System.Text.ASCIIEncoding))
        Write-LagState -BehindMinutes 1560
        $sw = [System.Diagnostics.Stopwatch]::StartNew()
        $r = Invoke-ClaudishDrainedRestart -Reason 'lag-behind' -Url 'http://127.0.0.1:1' -Recreate -EnvFile $script:LagEnv `
            -FreezeClaudishHome $script:LagHome `
            -FailoverTickCollectorPath (Join-Path $lagTickDir 'tick-advance.ps1') -FailoverTickTimeoutSec 30 `
            -FailoverTickCatchupBudgetSec 6 -FailoverTickMaxLagMinutes 0
        $sw.Stop()
        $r | Should -BeTrue
        $log = Get-DrainLogText
        $log | Should -Match ([regex]::Escape('FAILOVER-TICK behind — watermark '))
        $log | Should -Match 'of markers will not survive this recreate'
        $log | Should -Not -Match 'FAILOVER-TICK ok'
        $log | Should -Not -Match 'RECREATE REFUSED'
        $log | Should -Match 'OUTCOME success'
        # Budget bounded, not slice-count bounded: the budget line proves the
        # bound fired (a mutant without the budget runs the 52 rounds that
        # close the backlog, ≈ 135 s). The wall assert is loose (45 s): each
        # round is a powershell.exe spawn (~2.6 s measured) and a loaded CI
        # seat stretches it — what matters is ONE budget-bound stop, not a
        # fast machine.
        $log | Should -Match 'budget 6s spent'
        $sw.Elapsed.TotalSeconds | Should -BeLessThan 45
    }

    It 'the catch-up writes markers from the WHOLE range, not only the first slice — round count proves multi-slice progress' {
        # The issue's pin: a log stub spanning MORE than two slices. The
        # fixture advances exactly one 30-min slice per invocation and marks
        # every invocation; a drain that ran the collector only once (the
        # old single-tick shape, or a mutated one-round catch-up) leaves the
        # marker count below the slices a 26 h backlog needs to come within
        # one slice.
        Reset-DrainFixture
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'ps_out.txt'), 'claudish-proxy running', (New-Object System.Text.ASCIIEncoding))
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'inspect_out.txt'), "PATH=/usr/bin`n", (New-Object System.Text.ASCIIEncoding))
        Write-LagState -BehindMinutes 1560
        # The counter is reset FIRST: the fixture accumulates it in the home
        # the Describe shares, and the earlier Its advanced it too (measured
        # 66 on the first run — 1 + 13 from them, 52 from this very run).
        Remove-Item -LiteralPath (Join-Path $script:LagHome 'advances.count') -Force -ErrorAction SilentlyContinue
        $r = Invoke-ClaudishDrainedRestart -Reason 'lag-catchup' -Url 'http://127.0.0.1:1' -Recreate -EnvFile $script:LagEnv `
            -FreezeClaudishHome $script:LagHome `
            -FailoverTickCollectorPath (Join-Path $lagTickDir 'tick-advance.ps1') -FailoverTickTimeoutSec 30 `
            -FailoverTickCatchupBudgetSec 600
        $r | Should -BeTrue
        $log = Get-DrainLogText
        # From 26 h behind, each advance closes 30 min: lag after k advances
        # is (now - setup) + 1560 - 30k, and ok needs lag <= 30. The pre-pass
        # measures FIRST, so with the test's own runtime epsilon > 0 it
        # takes k = 52 catch-up rounds (51 would leave 30 min + epsilon,
        # outside one slice); then the pre-gesture tick's own single round
        # makes 53. A single read (the old shape) or a one-round mutant
        # stops far short.
        $log | Should -Match 'caught up — watermark'
        $log | Should -Match 'FAILOVER-TICK ok'
        $advances = Get-LagLaunches
        $advances | Should -BeGreaterThan 2 -Because 'a >2-slice backlog demands more than the first slice'
        $advances | Should -Be 53
    }

    It 'a recreate over the threshold is REFUSED before anything stopped, WITHOUT the switch' {
        # The threshold is 120 min by default; the fixture pins a small one
        # (30). The backlog is 600 min = 20 slices: the catch-up needs 19
        # rounds, every round a powershell.exe spawn, so the 3 s budget fits
        # a handful on ANY machine — measured 5 in 2.8 s on a fast seat. The
        # lag stays far over the threshold when the budget is spent. (180 min
        # was NOT enough: 5 rounds closed it inside the budget and the
        # recreate went through — the test was machine-speed dependent.)
        Reset-DrainFixture
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'ps_out.txt'), 'claudish-proxy running', (New-Object System.Text.ASCIIEncoding))
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'inspect_out.txt'), "PATH=/usr/bin`n", (New-Object System.Text.ASCIIEncoding))
        Write-LagState -BehindMinutes 600
        $r = Invoke-ClaudishDrainedRestart -Reason 'lag-refuse' -Url 'http://127.0.0.1:1' -Recreate -EnvFile $script:LagEnv `
            -FreezeClaudishHome $script:LagHome `
            -FailoverTickCollectorPath (Join-Path $lagTickDir 'tick-advance.ps1') -FailoverTickTimeoutSec 30 `
            -FailoverTickMaxLagMinutes 30 -FailoverTickCatchupBudgetSec 3
        $r | Should -BeFalse
        $log = Get-DrainLogText
        $log | Should -Match 'RECREATE REFUSED'
        $log | Should -Match 'min behind'
        $log | Should -Match ([regex]::Escape('Re-run with -AllowFailoverLag'))
        $log | Should -Match 'OUTCOME refused'
        $log | Should -Match 'nothing stopped'
        # Refused at the PRE-PASS, not backstopped by the pre-gesture tick
        # (bench 10/12: two mutants that disarm the pre-pass — its switch
        # read as given, its behind flag never set — left this pin green:
        # the tick's own ask refused the same lag AFTER the wait). The
        # pre-pass wording is the proof: no wait spent, no "grew during the
        # wait" line, no deliberate-loss announcement (the switch was not
        # given), ONE refusal.
        $log | Should -Match ([regex]::Escape('no drain wait was spent'))
        $log | Should -Not -Match 'grew past it during the drain wait'
        $log | Should -Not -Match 'lost deliberately'
        $log | Should -Not -Match 'waited \d+s'
        $refusals = @((Get-DrainLogText) -split "`n" | Where-Object { $_ -match 'RECREATE REFUSED' })
        $refusals.Count | Should -Be 1
        Assert-NoComposeDeploy
    }

    It 'the SAME lag with -AllowFailoverLag proceeds — the deliberate-loss escape, and it says so' {
        Reset-DrainFixture
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'ps_out.txt'), 'claudish-proxy running', (New-Object System.Text.ASCIIEncoding))
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'inspect_out.txt'), "PATH=/usr/bin`n", (New-Object System.Text.ASCIIEncoding))
        Write-LagState -BehindMinutes 600
        $r = Invoke-ClaudishDrainedRestart -Reason 'lag-deliberate' -Url 'http://127.0.0.1:1' -Recreate -EnvFile $script:LagEnv `
            -FreezeClaudishHome $script:LagHome `
            -FailoverTickCollectorPath (Join-Path $lagTickDir 'tick-advance.ps1') -FailoverTickTimeoutSec 30 `
            -FailoverTickMaxLagMinutes 30 -FailoverTickCatchupBudgetSec 3 -AllowFailoverLag
        $r | Should -BeTrue
        $log = Get-DrainLogText
        $log | Should -Match 'AllowFailoverLag'
        $log | Should -Match 'lost deliberately'
        # Said ONCE per run: the pre-pass announces, the pre-gesture tick's
        # own ask of the same refusal stays silent.
        ([regex]::Matches($log, 'lost deliberately')).Count | Should -Be 1
        $log | Should -Not -Match 'RECREATE REFUSED'
        $log | Should -Match 'OUTCOME success'
    }

    It 'a plain RESTART never refuses on lag and never catches up — ONE tick round (the container log survives a restart)' {
        # -Recreate is the lag refusal's only scope: `docker restart` keeps
        # the log, so a behind collector must not block it. It is also the
        # catch-up's only scope: the watchdog's plain restart must stay
        # inside its PT15M ExecutionTimeLimit (observe + adaptive + grace +
        # settle, #925) — no pre-pass line and exactly ONE collector launch,
        # the #368 tick, even with a 3 s budget on the call.
        Reset-DrainFixture
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'ps_out.txt'), 'claudish-proxy running', (New-Object System.Text.ASCIIEncoding))
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'inspect_out.txt'), "PATH=/usr/bin`n", (New-Object System.Text.ASCIIEncoding))
        Remove-Item -LiteralPath (Join-Path $script:LagHome 'advances.count') -Force -ErrorAction SilentlyContinue
        Write-LagState -BehindMinutes 600
        $r = Invoke-ClaudishDrainedRestart -Reason 'lag-restart' -Url 'http://127.0.0.1:1' `
            -FreezeClaudishHome $script:LagHome `
            -FailoverTickCollectorPath (Join-Path $lagTickDir 'tick-advance.ps1') -FailoverTickTimeoutSec 30 `
            -FailoverTickMaxLagMinutes 30 -FailoverTickCatchupBudgetSec 3
        $r | Should -BeTrue
        $log = Get-DrainLogText
        $log | Should -Match 'FAILOVER-TICK behind'
        $log | Should -Not -Match 'FAILOVER-TICK pre-pass'
        $log | Should -Not -Match 'RECREATE REFUSED'
        $log | Should -Match 'OUTCOME success'
        Get-LagLaunches | Should -Be 1
    }

    It 'NO state and NO collector task — FAILOVER-TICK absent "no collector on this seat": no tick, no ok, never a refusal (the sidecar normal shape)' {
        # Arbitration 09/12 (a): without collector state the drain runs NO
        # tick and writes neither `ok` nor a refusal. A seat without the
        # collector's scheduled task (a WAN sidecar) is the NORMAL case. The
        # task query is mocked so the pin holds on any host — the hub seat
        # runs this suite with the real task present. The fixture leaves a
        # marker IF the collector is ever launched: no marker = no tick ran.
        $touchBody = @'
param([string]$Container, [string]$ClaudishHome, [string]$HealthUrl)
Set-Content -LiteralPath (Join-Path $ClaudishHome 'touch.marker') -Value 'launched'
exit 0
'@
        [System.IO.File]::WriteAllText((Join-Path $lagTickDir 'tick-touch.ps1'), $touchBody, $utf8)
        Mock Get-ScheduledTask { $null }
        Reset-DrainFixture
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'ps_out.txt'), 'claudish-proxy running', (New-Object System.Text.ASCIIEncoding))
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'inspect_out.txt'), "PATH=/usr/bin`n", (New-Object System.Text.ASCIIEncoding))
        Remove-LagState
        $r = Invoke-ClaudishDrainedRestart -Reason 'lag-absent-seat' -Url 'http://127.0.0.1:1' -Recreate -EnvFile $script:LagEnv `
            -FreezeClaudishHome $script:LagHome `
            -FailoverTickCollectorPath (Join-Path $lagTickDir 'tick-touch.ps1') -FailoverTickTimeoutSec 30
        $r | Should -BeTrue
        $log = Get-DrainLogText
        $log | Should -Match ([regex]::Escape('FAILOVER-TICK absent — no collector on this seat'))
        # The line names the path that was read.
        $log | Should -Match ([regex]::Escape((Join-Path $script:LagHome 'failover-events-state.json')))
        $log | Should -Not -Match 'collector task present'
        $log | Should -Not -Match 'FAILOVER-TICK ok'
        $log | Should -Not -Match 'REFUSED'
        $log | Should -Match 'OUTCOME success'
        Test-Path -LiteralPath (Join-Path $script:LagHome 'touch.marker') | Should -BeFalse
    }

    It 'NO state but the collector task IS present — FAILOVER-TICK absent "collector task present, state missing": not normal, still no refusal (the hub)' {
        # The second absent shape (arbitration 09/12): the collector IS
        # installed here (its scheduled task exists — the hub) but its state
        # file is gone. NOT normal, the line must read at grep — and the
        # drain still passes: an unknown range cannot be weighed, so it never
        # refuses. The two shapes are told apart by the task query alone; a
        # mutant that confuses them turns this pin AND the one above red
        # (each asserts the other's phrase absent).
        $touchBody = @'
param([string]$Container, [string]$ClaudishHome, [string]$HealthUrl)
Set-Content -LiteralPath (Join-Path $ClaudishHome 'touch.marker') -Value 'launched'
exit 0
'@
        [System.IO.File]::WriteAllText((Join-Path $lagTickDir 'tick-touch.ps1'), $touchBody, $utf8)
        Mock Get-ScheduledTask { [pscustomobject]@{ TaskName = 'ClaudishFailoverEvents'; State = 'Ready' } }
        Reset-DrainFixture
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'ps_out.txt'), 'claudish-proxy running', (New-Object System.Text.ASCIIEncoding))
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'inspect_out.txt'), "PATH=/usr/bin`n", (New-Object System.Text.ASCIIEncoding))
        Remove-LagState
        $r = Invoke-ClaudishDrainedRestart -Reason 'lag-absent-hub' -Url 'http://127.0.0.1:1' -Recreate -EnvFile $script:LagEnv `
            -FreezeClaudishHome $script:LagHome `
            -FailoverTickCollectorPath (Join-Path $lagTickDir 'tick-touch.ps1') -FailoverTickTimeoutSec 30
        $r | Should -BeTrue
        $log = Get-DrainLogText
        $log | Should -Match ([regex]::Escape('FAILOVER-TICK absent — collector task present, state missing'))
        $log | Should -Match ([regex]::Escape((Join-Path $script:LagHome 'failover-events-state.json')))
        $log | Should -Not -Match 'no collector on this seat'
        $log | Should -Not -Match 'FAILOVER-TICK ok'
        $log | Should -Not -Match 'REFUSED'
        $log | Should -Match 'OUTCOME success'
        Test-Path -LiteralPath (Join-Path $script:LagHome 'touch.marker') | Should -BeFalse
    }

    It 'a state READABLE before the tick and gone after it never reads ok — the absent line; an unmeasurable lag never refuses' {
        # The fixture deletes the state and exits 0 (a collector that removes
        # its own state): the drain held a watermark, then holds none. The
        # retired behavior wrote `ok` here — a verdict with nothing measured
        # behind it. Now: the absent line (task query mocked absent), and the
        # recreate is NOT refused even under a 30-min threshold — unknown is
        # not "over".
        $deleteBody = @'
param([string]$Container, [string]$ClaudishHome, [string]$HealthUrl)
Remove-Item -LiteralPath (Join-Path $ClaudishHome 'failover-events-state.json') -Force -ErrorAction SilentlyContinue
exit 0
'@
        [System.IO.File]::WriteAllText((Join-Path $lagTickDir 'tick-delete.ps1'), $deleteBody, $utf8)
        Mock Get-ScheduledTask { $null }
        Reset-DrainFixture
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'ps_out.txt'), 'claudish-proxy running', (New-Object System.Text.ASCIIEncoding))
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'inspect_out.txt'), "PATH=/usr/bin`n", (New-Object System.Text.ASCIIEncoding))
        Write-LagState -BehindMinutes 5
        $r = Invoke-ClaudishDrainedRestart -Reason 'lag-unreadable' -Url 'http://127.0.0.1:1' -Recreate -EnvFile $script:LagEnv `
            -FreezeClaudishHome $script:LagHome `
            -FailoverTickCollectorPath (Join-Path $lagTickDir 'tick-delete.ps1') -FailoverTickTimeoutSec 30 `
            -FailoverTickMaxLagMinutes 30
        $r | Should -BeTrue
        $log = Get-DrainLogText
        $log | Should -Match 'FAILOVER-TICK absent'
        $log | Should -Not -Match 'FAILOVER-TICK ok'
        $log | Should -Not -Match 'REFUSED'
        $log | Should -Match 'OUTCOME success'
    }

    It 'a held watermark stops the catch-up on the FIRST non-advancing round — no retry storm' {
        # No collector read advances the watermark: the fixture only counts
        # its own launches (exit 0, state untouched — the collector's own
        # held shape, a backlog it cannot read). The pre-pass's first
        # catch-up round finds the watermark unchanged and must STOP there
        # and report behind; a mutant that keeps looping on a held watermark
        # runs to the budget and leaves a far higher count (60 s here: the
        # stop itself lands within two rounds, so the pin stays quick on any
        # seat). The lag REFUSAL is disabled (-FailoverTickMaxLagMinutes 0):
        # this pin is the held STOP; the refusal has its own Its. The
        # counter is reset first (shared home).
        $holdBody = @'
param([string]$Container, [string]$ClaudishHome, [string]$HealthUrl)
$counterPath = Join-Path $ClaudishHome 'advances.count'
$n = 0
if (Test-Path -LiteralPath $counterPath) { $n = [int](Get-Content -LiteralPath $counterPath -Raw) }
Set-Content -LiteralPath $counterPath -Value ($n + 1)
exit 0
'@
        [System.IO.File]::WriteAllText((Join-Path $lagTickDir 'tick-hold.ps1'), $holdBody, $utf8)
        Reset-DrainFixture
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'ps_out.txt'), 'claudish-proxy running', (New-Object System.Text.ASCIIEncoding))
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'inspect_out.txt'), "PATH=/usr/bin`n", (New-Object System.Text.ASCIIEncoding))
        Remove-Item -LiteralPath (Join-Path $script:LagHome 'advances.count') -Force -ErrorAction SilentlyContinue
        Write-LagState -BehindMinutes 1560
        $r = Invoke-ClaudishDrainedRestart -Reason 'lag-held' -Url 'http://127.0.0.1:1' -Recreate -EnvFile $script:LagEnv `
            -FreezeClaudishHome $script:LagHome `
            -FailoverTickCollectorPath (Join-Path $lagTickDir 'tick-hold.ps1') -FailoverTickTimeoutSec 30 `
            -FailoverTickCatchupBudgetSec 60 -FailoverTickMaxLagMinutes 0
        $r | Should -BeTrue
        $log = Get-DrainLogText
        $log | Should -Match 'watermark held'
        $log | Should -Match 'FAILOVER-TICK behind'
        $log | Should -Not -Match 'RECREATE REFUSED'
        # Exactly ONE pre-pass catch-up round before the held stop, plus the
        # pre-gesture tick's own single round.
        $log | Should -Match ([regex]::Escape('FAILOVER-TICK pre-pass catch-up round 1: watermark held at '))
        Get-LagLaunches | Should -Be 2
    }

    It 'a recreate over the threshold refuses at the PRE-PASS — zero drain wait spent, zero /health read for the wait (review 10/12)' {
        # #141, #716 and #1395 refuse BEFORE spending a drain; this refusal
        # must too. The wait is NOT trivial here: /health is shadowed BUSY
        # (6 streams, never a zero), so a refusal decided after the wait
        # would burn the whole -MaxWait (60 s) reading it. The shadow counts
        # its calls: exactly ONE — the pre-pass's own door read (#1310: the
        # collector probes the door that ANSWERS), taken only because a
        # catch-up round is about to run. A refusal that lands late reads
        # /health ~60 more times and logs the wait it spent.
        #
        # The shadow is a function defined in THIS scope, not a `Mock`: the
        # drain is dot-sourced, so its call resolves the name through the
        # call chain — this It's scope first, then the file-level BeforeAll's,
        # where the real reader lives (measured 10/12: a `function:script:`
        # shadow sits ABOVE that block and is never reached). It disappears
        # with the It; the real reader serves every other one.
        Reset-DrainFixture
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'ps_out.txt'), 'claudish-proxy running', (New-Object System.Text.ASCIIEncoding))
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'inspect_out.txt'), "PATH=/usr/bin`n", (New-Object System.Text.ASCIIEncoding))
        Write-LagState -BehindMinutes 600
        $script:LagHealthReads = 0
        function Get-ClaudishProxyHealthFromDoors {
            param($Doors)
            $script:LagHealthReads += 1
            [pscustomobject]@{ Door = 'http://127.0.0.1:1'; ActiveStreams = 6; PendingRequests = 0; Status = 'ok' }
        }
        $sw = [System.Diagnostics.Stopwatch]::StartNew()
        $r = Invoke-ClaudishDrainedRestart -Reason 'lag-prepass-order' -Url 'http://127.0.0.1:1' -Recreate -EnvFile $script:LagEnv `
            -FreezeClaudishHome $script:LagHome -MaxWait 60 -PollSec 1 `
            -FailoverTickCollectorPath (Join-Path $lagTickDir 'tick-advance.ps1') -FailoverTickTimeoutSec 30 `
            -FailoverTickMaxLagMinutes 30 -FailoverTickCatchupBudgetSec 3
        $sw.Stop()
        $r | Should -BeFalse
        $log = Get-DrainLogText
        $log | Should -Match 'FAILOVER-TICK pre-pass'
        $log | Should -Match 'RECREATE REFUSED'
        $log | Should -Match ([regex]::Escape('no drain wait was spent'))
        $log | Should -Match 'OUTCOME refused'
        $log | Should -Not -Match 'waited \d+s'
        $log | Should -Not -Match 'decision->action'
        $script:LagHealthReads | Should -Be 1
        # Loose on purpose: the refusal itself lands in a few seconds (a 3 s
        # budget of powershell.exe spawns) and a late one costs the full
        # 60 s wait.
        $sw.Elapsed.TotalSeconds | Should -BeLessThan 45
        Assert-NoComposeDeploy
    }

    It 'the THIRD shape is named in the refusal — collector state present, scheduled task ABSENT — with its three exits' {
        # Review 10/12: {stale state, no task} — two seats measured —
        # refuses on every recreate, and retrying changes nothing: nothing
        # runs the collector between two drains. The refusal line must SAY
        # so and name the exits. The task query is mocked absent so the pin
        # holds on any host (the hub seat runs this suite with the real task
        # present).
        Mock Get-ScheduledTask { $null }
        Reset-DrainFixture
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'ps_out.txt'), 'claudish-proxy running', (New-Object System.Text.ASCIIEncoding))
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'inspect_out.txt'), "PATH=/usr/bin`n", (New-Object System.Text.ASCIIEncoding))
        Write-LagState -BehindMinutes 600
        $r = Invoke-ClaudishDrainedRestart -Reason 'lag-third-shape' -Url 'http://127.0.0.1:1' -Recreate -EnvFile $script:LagEnv `
            -FreezeClaudishHome $script:LagHome `
            -FailoverTickCollectorPath (Join-Path $lagTickDir 'tick-advance.ps1') -FailoverTickTimeoutSec 30 `
            -FailoverTickMaxLagMinutes 30 -FailoverTickCatchupBudgetSec 3
        $r | Should -BeFalse
        $refusals = @((Get-DrainLogText) -split "`n" | Where-Object { $_ -match 'RECREATE REFUSED' })
        $refusals.Count | Should -Be 1
        $line = $refusals[0]
        $line | Should -Match ([regex]::Escape("Third shape — collector state present, scheduled task 'ClaudishFailoverEvents' ABSENT"))
        $line | Should -Match ([regex]::Escape('--tail reader'))
        $line | Should -Match ([regex]::Escape("retire the state file (the drain then reads 'FAILOVER-TICK absent — no collector on this seat')"))
        $line | Should -Match ([regex]::Escape('install the collector'))
        Assert-NoComposeDeploy
    }

    It 'the HELD shape is named in the refusal — collector task present, watermark held: the pre-pass cannot clear it (#1679 B)' {
        # ai-01's shape (12/12): the collector's scheduled task IS present
        # there and its watermark is HELD — every tick of the last 24 h wrote
        # nothing, `WatermarkReason=held-not-measured`. The pre-pass cannot
        # clear it (round 1 is the collector's own verdict), so the operator
        # used to get a lag number that reads like a backlog and nothing
        # else. The refusal now names the shape, says where the cause lives
        # (the collector's own verdict in its state file) and names that
        # shape's exits. The task query is mocked PRESENT so the pin holds
        # on any host (the WAN sidecar seat runs this suite with no task).
        $holdBody = @'
param([string]$Container, [string]$ClaudishHome, [string]$HealthUrl)
$counterPath = Join-Path $ClaudishHome 'advances.count'
$n = 0
if (Test-Path -LiteralPath $counterPath) { $n = [int](Get-Content -LiteralPath $counterPath -Raw) }
Set-Content -LiteralPath $counterPath -Value ($n + 1)
exit 0
'@
        [System.IO.File]::WriteAllText((Join-Path $lagTickDir 'tick-hold.ps1'), $holdBody, $utf8)
        Mock Get-ScheduledTask { [pscustomobject]@{ TaskName = 'ClaudishFailoverEvents'; State = 'Ready' } }
        Reset-DrainFixture
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'ps_out.txt'), 'claudish-proxy running', (New-Object System.Text.ASCIIEncoding))
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'inspect_out.txt'), "PATH=/usr/bin`n", (New-Object System.Text.ASCIIEncoding))
        Remove-Item -LiteralPath (Join-Path $script:LagHome 'advances.count') -Force -ErrorAction SilentlyContinue
        Write-LagState -BehindMinutes 1560 -WatermarkReason 'held-not-measured' -LastReason 'closed-by-until-silent' -CoherenceReason 'tail-1 served a stale segment'
        $r = Invoke-ClaudishDrainedRestart -Reason 'lag-held-shape' -Url 'http://127.0.0.1:1' -Recreate -EnvFile $script:LagEnv `
            -FreezeClaudishHome $script:LagHome `
            -FailoverTickCollectorPath (Join-Path $lagTickDir 'tick-hold.ps1') -FailoverTickTimeoutSec 30 `
            -FailoverTickMaxLagMinutes 30 -FailoverTickCatchupBudgetSec 60
        $r | Should -BeFalse
        $refusals = @((Get-DrainLogText) -split "`n" | Where-Object { $_ -match 'RECREATE REFUSED' })
        $refusals.Count | Should -Be 1
        $line = $refusals[0]
        $line | Should -Match ([regex]::Escape('Held shape — collector task'))
        $line | Should -Match ([regex]::Escape('watermark HELD'))
        # Where the cause lives: the collector's OWN verdict, read from its
        # state file (WatermarkReason / Last.Reason).
        $line | Should -Match ([regex]::Escape("WatermarkReason 'held-not-measured'"))
        $line | Should -Match ([regex]::Escape("Last.Reason 'closed-by-until-silent'"))
        $line | Should -Match ([regex]::Escape("Last.CoherenceReason 'tail-1 served a stale segment'"))
        # And that shape's exits.
        $line | Should -Match ([regex]::Escape('--tail reader'))
        $line | Should -Match ([regex]::Escape('-AllowFailoverLag'))
        # Not the other shape: the task query alone tells them apart.
        $line | Should -Not -Match 'Third shape'
        $log = Get-DrainLogText
        $log | Should -Match 'OUTCOME refused'
        $log | Should -Match 'nothing stopped'
        Assert-NoComposeDeploy
    }

    It 'a backlog the catch-up did not close in its budget says so — and says a re-run resumes it (#1679 B)' {
        # The third refusal shape: the task is present, the collector runs
        # and advances, but the bounded catch-up spent its budget before the
        # backlog closed. The watermark persists, so the next run resumes it
        # — the operator must read that, not "the lag is huge, give up".
        Mock Get-ScheduledTask { [pscustomobject]@{ TaskName = 'ClaudishFailoverEvents'; State = 'Ready' } }
        Reset-DrainFixture
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'ps_out.txt'), 'claudish-proxy running', (New-Object System.Text.ASCIIEncoding))
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'inspect_out.txt'), "PATH=/usr/bin`n", (New-Object System.Text.ASCIIEncoding))
        Remove-Item -LiteralPath (Join-Path $script:LagHome 'advances.count') -Force -ErrorAction SilentlyContinue
        Write-LagState -BehindMinutes 1560
        $r = Invoke-ClaudishDrainedRestart -Reason 'lag-backlog' -Url 'http://127.0.0.1:1' -Recreate -EnvFile $script:LagEnv `
            -FreezeClaudishHome $script:LagHome `
            -FailoverTickCollectorPath (Join-Path $lagTickDir 'tick-advance.ps1') -FailoverTickTimeoutSec 30 `
            -FailoverTickMaxLagMinutes 30 -FailoverTickCatchupBudgetSec 3
        $r | Should -BeFalse
        $refusals = @((Get-DrainLogText) -split "`n" | Where-Object { $_ -match 'RECREATE REFUSED' })
        $refusals.Count | Should -Be 1
        $line = $refusals[0]
        $line | Should -Match ([regex]::Escape('The bounded catch-up stopped: budget 3s spent'))
        $line | Should -Match ([regex]::Escape('a re-run resumes it'))
        # Neither of the other two shapes.
        $line | Should -Not -Match 'Held shape'
        $line | Should -Not -Match 'Third shape'
        $log = Get-DrainLogText
        $log | Should -Match 'OUTCOME refused'
        Assert-NoComposeDeploy
    }

    It 'a refusal on a seat whose collector task IS present names no third shape — the task query alone tells the two apart' {
        # The converse of the pin above: a mutant that names the third shape
        # on every refusal turns this red, one that never names it turns the
        # other red.
        Mock Get-ScheduledTask { [pscustomobject]@{ TaskName = 'ClaudishFailoverEvents'; State = 'Ready' } }
        Reset-DrainFixture
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'ps_out.txt'), 'claudish-proxy running', (New-Object System.Text.ASCIIEncoding))
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'inspect_out.txt'), "PATH=/usr/bin`n", (New-Object System.Text.ASCIIEncoding))
        Write-LagState -BehindMinutes 600
        $r = Invoke-ClaudishDrainedRestart -Reason 'lag-installed-seat' -Url 'http://127.0.0.1:1' -Recreate -EnvFile $script:LagEnv `
            -FreezeClaudishHome $script:LagHome `
            -FailoverTickCollectorPath (Join-Path $lagTickDir 'tick-advance.ps1') -FailoverTickTimeoutSec 30 `
            -FailoverTickMaxLagMinutes 30 -FailoverTickCatchupBudgetSec 3
        $r | Should -BeFalse
        $refusals = @((Get-DrainLogText) -split "`n" | Where-Object { $_ -match 'RECREATE REFUSED' })
        $refusals.Count | Should -Be 1
        $refusals[0] | Should -Match 'min behind'
        $refusals[0] | Should -Not -Match 'Third shape'
        Assert-NoComposeDeploy
    }

    It 'the gate is asked AGAIN at the pre-gesture tick: a lag that grew past the threshold DURING the wait still refuses, nothing stopped' {
        # The pre-pass passes this seat (within one slice, no round). The
        # pre-gesture tick's ONE round then reads a collector that fell 600
        # min behind meanwhile (the fixture rewinds the watermark): the
        # refusal must land here too, before the verb — a mutant that keeps
        # only the pre-pass gate lets this recreate through.
        $rewindBody = @'
param([string]$Container, [string]$ClaudishHome, [string]$HealthUrl)
$statePath = Join-Path $ClaudishHome 'failover-events-state.json'
$wm = [DateTimeOffset]::UtcNow.AddMinutes(-600).ToString('yyyy-MM-ddTHH:mm:ss.fffZ', [System.Globalization.CultureInfo]::InvariantCulture)
[System.IO.File]::WriteAllText($statePath, ('{"SinceUtc": "' + $wm + '", "SliceMinutes": 30}'), (New-Object System.Text.UTF8Encoding($false)))
exit 0
'@
        [System.IO.File]::WriteAllText((Join-Path $lagTickDir 'tick-rewind.ps1'), $rewindBody, $utf8)
        Reset-DrainFixture
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'ps_out.txt'), 'claudish-proxy running', (New-Object System.Text.ASCIIEncoding))
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'inspect_out.txt'), "PATH=/usr/bin`n", (New-Object System.Text.ASCIIEncoding))
        Write-LagState -BehindMinutes (-5)
        $r = Invoke-ClaudishDrainedRestart -Reason 'lag-grew-in-wait' -Url 'http://127.0.0.1:1' -Recreate -EnvFile $script:LagEnv `
            -FreezeClaudishHome $script:LagHome `
            -FailoverTickCollectorPath (Join-Path $lagTickDir 'tick-rewind.ps1') -FailoverTickTimeoutSec 30 `
            -FailoverTickMaxLagMinutes 30
        $r | Should -BeFalse
        $log = Get-DrainLogText
        $log | Should -Match 'nothing to catch up before the drain wait'
        $log | Should -Not -Match 'pre-pass catch-up'
        $log | Should -Match 'RECREATE REFUSED'
        $log | Should -Match ([regex]::Escape('grew past it during the drain wait'))
        $log | Should -Not -Match 'no drain wait was spent'
        $log | Should -Match 'OUTCOME refused'
        Assert-NoComposeDeploy
    }

    It 'a catch-up round KILLED at its bound is logged as killed — never as a held watermark' {
        # Review 10/12 (small): the loop used to log every non-empty round
        # result — `killed` included — as `watermark held, stop`. A killed
        # collector says nothing about the watermark. The fixture wedges on
        # EVERY launch (sleeps far past the 3 s bound), so the first
        # catch-up round is killed whatever the machine's speed; the
        # pre-gesture tick's own kill follows (the #368 line).
        $wedgeBody = @'
param([string]$Container, [string]$ClaudishHome, [string]$HealthUrl)
Start-Sleep -Seconds 120
exit 0
'@
        [System.IO.File]::WriteAllText((Join-Path $lagTickDir 'tick-wedge.ps1'), $wedgeBody, $utf8)
        Reset-DrainFixture
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'ps_out.txt'), 'claudish-proxy running', (New-Object System.Text.ASCIIEncoding))
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'inspect_out.txt'), "PATH=/usr/bin`n", (New-Object System.Text.ASCIIEncoding))
        Write-LagState -BehindMinutes 1560
        $r = Invoke-ClaudishDrainedRestart -Reason 'lag-killed' -Url 'http://127.0.0.1:1' -Recreate -EnvFile $script:LagEnv `
            -FreezeClaudishHome $script:LagHome `
            -FailoverTickCollectorPath (Join-Path $lagTickDir 'tick-wedge.ps1') -FailoverTickTimeoutSec 3 `
            -FailoverTickMaxLagMinutes 0
        $r | Should -BeTrue
        $log = Get-DrainLogText
        $log | Should -Match ([regex]::Escape('FAILOVER-TICK pre-pass catch-up round 1: killed after 3s bound (wedged collector invocation) — stop'))
        $log | Should -Match ([regex]::Escape('stopped: round 1 killed at the 3s bound'))
        $log | Should -Not -Match 'watermark held'
        $log | Should -Match 'FAILOVER-TICK behind'
        $log | Should -Match ([regex]::Escape('FAILOVER-TICK killed after 3s bound (wedged collector invocation) — swallowed, drain proceeds'))
        $log | Should -Not -Match 'FAILOVER-TICK ok'
        $log | Should -Match 'OUTCOME success'
    }

    It 'forwards -AllowFailoverLag to the detached child (the guard runs THERE), never without it' {
        $parts = Get-DrainDetachForwardedArguments -ScriptPath 'C:\some where\claudish-drain.ps1' `
            -Reason 'why not' -ContainerName 'claudish-proxy' -ProxyUrl 'http://localhost:3000' `
            -MaxWaitSec 600 -LogPath 'C:\logs with space\drain.log' -ClaudishHome 'C:\home dir' `
            -EnvFile 'D:\env dir\hub.env' -Recreate -AllowFailoverLag
        $parts | Should -Contain '-AllowFailoverLag'
        $without = Get-DrainDetachForwardedArguments -ScriptPath 'C:\some where\claudish-drain.ps1' `
            -Reason 'why not' -ContainerName 'claudish-proxy' -ProxyUrl 'http://localhost:3000' `
            -MaxWaitSec 600 -LogPath 'C:\logs with space\drain.log' -ClaudishHome 'C:\home dir' `
            -EnvFile 'D:\env dir\hub.env' -Recreate
        $without | Should -Not -Contain '-AllowFailoverLag'
    }
}
