<#
    Shared fixture block of the drain suites (#1689).

    Dot-source it INSIDE the file-level BeforeAll of a drain test file, then
    do what stays local to that BeforeAll:

        BeforeAll {
            . (Join-Path $PSScriptRoot 'drain-harness.ps1')
            . $script:DrainScript
            $LogPath = $script:TestLog
            $DrainFailoverTickCollector = ''
        }

    keep the matching AfterAll (PATH restored, sandbox removed), and close
    the file with its sandbox pin (Assert-DrainSandbox, the last function
    below):

        Describe 'the sandbox of this file (#1689)' {
            It 'the drain log resolves to the sandbox and docker to the shim' {
                Assert-DrainSandbox
            }
        }

    Three files do exactly that: claudish-drain.Tests.ps1 and
    claudish-drain-wait.Tests.ps1 (the two halves of #1689), and
    claudish-drain-failover-lag.Tests.ps1 (#1627).

    WHY ONE FILE: until #1689 the block below lived twice, verbatim (the
    drain file, and the #1627 lag file whose header said "a shim fix goes to
    BOTH files"). Splitting the drain file would have made it three.

    It is EXECUTED, not imported: the body is the former BeforeAll of
    claudish-drain.Tests.ps1, moved without a change of text, plus the one
    function #1689 adds at its end (Assert-DrainSandbox). A dot-source
    runs it in the caller's scope -- measured on Pester 6.2.0 under pwsh 7
    and Windows PowerShell 5.1: a `$script:` it writes and a function it
    defines are both visible from the It blocks.

    WHAT STAYS OUT, ON PURPOSE: the dot-source of claudish-drain.ps1 and
    the two BeforeAll-local assignments that follow it ($LogPath,
    $DrainFailoverTickCollector). The production functions resolve those
    dynamically; a `$script:` of the same name would be another scope.

    Not a *.Tests.ps1 on purpose, so no leg collects it and the partition
    guard (suite-partition.Tests.ps1) does not list it. It carries a UTF-8
    BOM because the moved block keeps its original comments (#519).

-------------------------
A throwaway docker.cmd is prepended to PATH for the lifetime of this
suite. Every invocation appends its arguments to docker-calls.log — that
log IS the assertion surface for "zero stop calls" (a stop happens inside
`compose`, so asserting no compose invocation asserts nothing was
stopped). Responses are driven by fixture files in the shim dir:
  ps_out.txt        lines "name state" returned by `docker ps -a` (SPACE
                    separator: PowerShell does not quote a "|" argument
                    handed to a .cmd shim, and cmd re-parses it as a
                    pipe operator — the script's --format avoids "|" for
                    exactly that reason)
  inspect_out.txt   returned by every `docker inspect` (armed-env guard,
                    rollback State.Running probe — the tests choose values
                    that keep the two uses consistent)
  inspect_exit.txt  exit code for `docker inspect` (absent = 0 — a miss
                    makes the #372 guard refuse; output still prints)
  compose_exit.txt  exit code for `docker compose` (absent = 0)
  rm_exit.txt       exit code for `docker rm` (absent = 0)
  restart_exit.txt  exit code for `docker restart` (absent = 0; the name is
                    still echoed, as the real CLI does)   #1321 CR
  port_out.txt      the published mapping `docker port <c> 3000/tcp`
                    prints, e.g. "0.0.0.0:3915" (#1295: drives the probe
                    door list; absent = CLI says nothing = one door)
Like docker.exe, `start`, `rm` and `restart` echo the container name on
stdout when they succeed. The first version of this shim stayed silent,
and so could not see that an uncaptured `docker rm` put the twin's name
into the function's return value: a failed deploy came back as
@('<twin>', $false), which is truthy.
The batch file uses labels instead of parenthesized blocks: `exit /b %CE%`
inside an `if (...)` block would expand %CE% BEFORE `set /p` runs (classic
delayed-expansion trap).

    The body below is that former BeforeAll, from its first statement to
    its last helper (the four-space indent is the one it had).
#>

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

    # #1689 -- what each drain test file says about ITSELF. On CI a file is
    # its own process, so "this file keeps the sandbox" has to be a test in
    # the file: a neighbour's green run lends it nothing. Dot-sourcing
    # claudish-drain.ps1 runs its param(), and $LogPath goes back to the REAL
    # ~/.claudish/drain.log (CLAUDE.md, Debugging & Tests). The file-level
    # BeforeAll re-pins it. This reads the path the production writer will
    # resolve, REFUSES to write on any other, then writes one line through
    # that writer and reads it back. One It per file calls it, LAST in the
    # file: the line lands in the sandbox log and no test inherits it.
    function Assert-DrainSandbox {
        [string]$LogPath | Should -Be $script:TestLog -Because 'the drain would write its log into the real ~/.claudish: the dot-source reset $LogPath and this file''s BeforeAll did not re-pin it'
        $dockerCmd = Get-Command docker -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
        $dockerCmd.Source | Should -Be (Join-Path $script:ShimDir 'docker.cmd')
        $mark = 'SANDBOX-PIN-' + [guid]::NewGuid().ToString('N')
        Write-DrainLog $mark
        (Get-DrainLogText) | Should -Match ([regex]::Escape($mark))
    }
