<#
    Pester 5 suite for claudish-drain.ps1 (#233) -- part 1 of 2: the gesture.

    Run:  bun run test:scripts        (pwsh 7)
          bun run test:scripts:win51  (Windows PowerShell 5.1 -- what the task runs)

    WHY THIS EXISTS
    ---------------
    2026-09-23, hub: a `docker compose up` that failed or was interrupted left
    the old container STOPPED with no rename/start ever issued — two gaps
    (16 min + 11 min), fleet-wide AUTONOMOUS episodes, recovery by watchdog
    or by hand. The wrapper returned $false having stopped the hub itself.
    #233 adds: rollback start on compose failure (AC1), a leftover-twin
    preflight refuse (AC2), a terminal OUTCOME line on every exit plus
    PREVIOUS RUN INTERRUPTED detection (AC3).

    SPLIT IN TWO FILES (#1689)
    -------------------------
    This file and claudish-drain-wait.Tests.ps1 were ONE file until #1689:
    5 685 lines, 27 Describes, 190 Its, and a CI leg at the cap: 26 min 51 s
    (pwsh) and 26 min 57 s (Windows PowerShell 5.1) of the 30-minute job on
    main 594fca95 (run 49054573053, 13/12 02:06Z). The acceptance line of
    #1689 is 75 % of that cap, 22 min 30 s, for every drain leg.

    The cut is a Describe boundary, chosen on the per-Describe walls of
    that run (the sum of the test durations of each half, per lane; the
    per-Describe table is in the PR of #1689):

      claudish-drain.Tests.ps1        Describes  1-12   868 s / 876 s   this file
      claudish-drain-wait.Tests.ps1   Describes 13-27   716 s / 703 s   the other one

                                        (pwsh 7 / Windows PowerShell 5.1)

      - this file is THE GESTURE: the -Recreate guards, the twin shape and
        the rollback (#233), the compose-project target (#1411), the
        cascade guards (#141, #716), the image guard (#1395), the env-file
        targets (#372), the pre-gesture failover-events tick (#368),
        compose stderr and the deployed-image attestation (#257), the
        admission freeze (#306);
      - the other file is THE WAIT AND ITS READERS: the journal reader and
        its tail (#1230, #1278), -Detach (#312), the observe clamp (#925),
        the deferral and the wall clock (#1291, #1310), pendingRequests and
        the /health readers (#1262, #1265), the door list (#1295), the
        interrupted-run detector (#1299), -RequireZero (#1466, #1541).

    Nothing crosses the cut: outside BeforeAll, every $script: variable of
    the old file is set and read inside ONE Describe (checked name by
    name before the split), so the two halves share only the fixture block.
    The Its moved with their Describe and none was rewritten by the cut.

    THE FIXTURE BLOCK: scripts/tests/drain-harness.ps1 -- the sandbox, the
    docker.cmd shim and how it answers, the helpers.
#>

BeforeAll {
    # #1689 -- the fixture block (sandbox, docker.cmd shim, helpers) lives in
    # drain-harness.ps1, shared with claudish-drain-wait.Tests.ps1 and
    # claudish-drain-failover-lag.Tests.ps1.
    # Pester keeps a BeforeAll inside its own container, so each file
    # dot-sources it in its own.
    . (Join-Path $PSScriptRoot 'drain-harness.ps1')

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
}

AfterAll {
    $env:Path = $script:OldPath
    Remove-Item -LiteralPath $script:TestDir -Recurse -Force -ErrorAction SilentlyContinue
}

Describe 'Invoke-ClaudishDrainedRestart — -Recreate guards (#233)' {
    It 'refuses -Recreate without -EnvFile and writes a terminal OUTCOME line' {
        Reset-DrainFixture
        $r = Invoke-ClaudishDrainedRestart -Reason 'guard-test' -Url 'http://127.0.0.1:1' -Recreate
        $r | Should -BeFalse
        (Get-DrainLogText) | Should -Match 'OUTCOME refused'
        (Get-DrainLogText) | Should -Match 'requires -EnvFile'
        Get-CallsText | Should -Be ''   # nothing docker-shaped happened at all
    }

    It 'refuses when leftover twins exist — zero compose calls, exact removal command named' {
        Reset-DrainFixture
        # Target running + one Created twin. inspect answers PATH only, so the
        # armed-cascade guard sees 0 armed in the container and passes.
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'ps_out.txt'), "claudish-proxy running`nabc123def456_claudish-proxy created", (New-Object System.Text.ASCIIEncoding))
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'inspect_out.txt'), "PATH=/usr/bin", (New-Object System.Text.ASCIIEncoding))

        $r = Invoke-ClaudishDrainedRestart -Reason 'twin-refuse' -Url 'http://127.0.0.1:1' -Recreate -EnvFile $script:EnvFile
        $r | Should -BeFalse
        $log = Get-DrainLogText
        $log | Should -Match "leftover twin 'abc123def456_claudish-proxy' \(state=created\)"
        $log | Should -Match 'docker rm abc123def456_claudish-proxy'
        $log | Should -Match 'OUTCOME refused'
        # AC2: refuse BEFORE stopping anything. compose is where the stop
        # happens; it must never have been invoked.
        $calls = Get-CallsText
        Assert-NoComposeDeploy
        $calls | Should -Not -Match '(?m)^rm'
    }

    It 'positive control: the shim actually captured the ps call (a silent shim would pass every zero-call assertion)' {
        $calls = Get-CallsText
        $calls | Should -Match 'ps -a --filter'
        $calls | Should -Match 'inspect'
    }

    It '-RemoveCreatedTwins removes Created twins and proceeds to the recreate' {
        Reset-DrainFixture
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'ps_out.txt'), "claudish-proxy running`nabc123def456_claudish-proxy created", (New-Object System.Text.ASCIIEncoding))
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'inspect_out.txt'), "PATH=/usr/bin", (New-Object System.Text.ASCIIEncoding))

        $r = Invoke-ClaudishDrainedRestart -Reason 'twin-autorm' -Url 'http://127.0.0.1:1' -Recreate -EnvFile $script:EnvFile -RemoveCreatedTwins
        $r | Should -BeTrue
        $calls = Get-CallsText
        $calls | Should -Match '(?m)^rm abc123def456_claudish-proxy'
        $calls | Should -Match '(?m)^compose'
        (Get-DrainLogText) | Should -Match "removed Created-state twin 'abc123def456_claudish-proxy'"
        (Get-DrainLogText) | Should -Match 'OUTCOME success'
    }

    It '-RemoveCreatedTwins still refuses when a non-Created twin is present' {
        Reset-DrainFixture
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'ps_out.txt'), "claudish-proxy running`n0123456789ab_claudish-proxy created`nba9876543210_claudish-proxy exited", (New-Object System.Text.ASCIIEncoding))
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'inspect_out.txt'), "PATH=/usr/bin", (New-Object System.Text.ASCIIEncoding))

        $r = Invoke-ClaudishDrainedRestart -Reason 'twin-mixed' -Url 'http://127.0.0.1:1' -Recreate -EnvFile $script:EnvFile -RemoveCreatedTwins
        $r | Should -BeFalse
        $calls = Get-CallsText
        $calls | Should -Not -Match '(?m)^rm'
        Assert-NoComposeDeploy
        (Get-DrainLogText) | Should -Match 'only covers Created-state twins'
    }
}

Describe 'Invoke-ClaudishDrainedRestart — the recreate targets the container''s compose project (#1411)' {
    # The po-2026 shape, measured 03/12: the watchdog runs this script from one
    # clone while the container was created from another. `docker compose up -d`
    # is scoped to the directory it runs in, so the wrong one creates a SECOND
    # project (no local override, no that-project .env) instead of replacing
    # the running container — on that seat it would come back as a HUB with no
    # captures. The #141/#716 guards compare cascade SETS, which match here.
    It 'refuses when -ComposeDir is not the container''s compose project — both paths named, nothing stopped' {
        Reset-DrainFixture
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'ps_out.txt'), "claudish-proxy running", (New-Object System.Text.ASCIIEncoding))
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'workingdir_out.txt'), '{"com.docker.compose.project.working_dir":"C:\\dev\\claudish"}', (New-Object System.Text.ASCIIEncoding))

        $r = Invoke-ClaudishDrainedRestart -Reason 'wrong-dir' -Url 'http://127.0.0.1:1' -Recreate -EnvFile $script:EnvFile -ComposeDir 'D:\Dev\claudish'
        $r | Should -BeFalse
        $log = Get-DrainLogText
        $log | Should -Match 'RECREATE REFUSED'
        $log | Should -Match ([regex]::Escape("-ComposeDir 'D:\Dev\claudish'"))
        $log | Should -Match ([regex]::Escape("com.docker.compose.project.working_dir = 'C:\dev\claudish'"))
        $log | Should -Match 'SECOND compose project'
        $log | Should -Match 'OUTCOME refused'
        # Refused BEFORE the drain: no compose call ever left the shim.
        Get-CallsText | Should -Not -Match '(?m)^compose'
    }

    It 'refuses the DEFAULT -ComposeDir when the container lives in another clone (the po-2026 shape)' {
        # No -ComposeDir at all: the default is the clone this script sits in.
        # The container names a different one — exactly the shape that would
        # have recreated the seat from D: while it lives in C:.
        Reset-DrainFixture
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'ps_out.txt'), "claudish-proxy running", (New-Object System.Text.ASCIIEncoding))
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'workingdir_out.txt'), '{"com.docker.compose.project.working_dir":"C:\\dev\\claudish"}', (New-Object System.Text.ASCIIEncoding))

        $r = Invoke-ClaudishDrainedRestart -Reason 'default-dir' -Url 'http://127.0.0.1:1' -Recreate -EnvFile $script:EnvFile
        $r | Should -BeFalse
        (Get-DrainLogText) | Should -Match 'RECREATE REFUSED'
        Get-CallsText | Should -Not -Match '(?m)^compose'
    }

    It 'passes when -ComposeDir matches the label, case-insensitively and with a trailing separator' {
        # The directory is REAL (created here): since #1395 the image probe
        # asks compose in -ComposeDir exactly as the recreate does, so a path
        # that exists on no seat can no longer stand in for it. Measured
        # 04/12 with the former `c:\DEV\claudish\`: the project guard passed,
        # the image probe refused "does not exist" — on this seat and on every
        # one without that clone. The re-cased form is passed only where the
        # file system is case-insensitive: elsewhere the re-cased directory
        # does not exist, for the probe and for compose alike.
        Reset-DrainFixture
        $realDir = Join-Path $script:TestDir 'ComposeDir'
        New-Item -ItemType Directory -Path $realDir -Force | Out-Null
        $caseInsensitive = ([System.Environment]::OSVersion.Platform -eq [System.PlatformID]::Win32NT)
        $passedDir = $(if ($caseInsensitive) { $realDir.ToUpperInvariant() } else { $realDir })
        $passedDir = $passedDir + [System.IO.Path]::DirectorySeparatorChar
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'ps_out.txt'), "claudish-proxy running", (New-Object System.Text.ASCIIEncoding))
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'workingdir_out.txt'), ('{"com.docker.compose.project.working_dir":"' + ($realDir -replace '\\', '\\') + '"}'), (New-Object System.Text.ASCIIEncoding))

        $r = Invoke-ClaudishDrainedRestart -Reason 'right-dir' -Url 'http://127.0.0.1:1' -Recreate -EnvFile $script:EnvFile -ComposeDir $passedDir
        $r | Should -BeTrue -Because ((Get-DrainLogText) -replace "`n", ' | ')
        $log = Get-DrainLogText
        $log | Should -Not -Match 'RECREATE REFUSED'
        Get-CallsText | Should -Match '(?m)^compose'
        # The matched directory is the one the probe then worked in: the
        # positive control of the refusal below is a probe that DID run.
        (Get-CallsText) | Should -Match 'config --format json'
    }

    It 'an EMPTY label (a container compose did not create) leaves the guard out of the way' {
        Reset-DrainFixture
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'ps_out.txt'), "claudish-proxy running", (New-Object System.Text.ASCIIEncoding))
        # No workingdir_out.txt: the shim answers an empty line, as docker does
        # for a missing label.
        # The directory is real for the same reason as above: nothing is
        # compared against the label, but the image probe still reads compose
        # there, so the directory the recreate is pointed at must exist.
        $realDir = Join-Path $script:TestDir 'ComposeDirNoLabel'
        New-Item -ItemType Directory -Path $realDir -Force | Out-Null

        $r = Invoke-ClaudishDrainedRestart -Reason 'no-label' -Url 'http://127.0.0.1:1' -Recreate -EnvFile $script:EnvFile -ComposeDir $realDir
        $r | Should -BeTrue -Because ((Get-DrainLogText) -replace "`n", ' | ')
        (Get-DrainLogText) | Should -Not -Match 'RECREATE REFUSED'
        Get-CallsText | Should -Match '(?m)^compose'
    }

    It 'an UNPARSEABLE label block is refused — the same verdict as a failed inspect' {
        # #1411 measured 04/12: the first real recreate died here instead, on a
        # template PowerShell 5.1 had stripped of its quotes. Whatever the
        # label read returns, a value this guard cannot parse is "no signal",
        # never a silent no-op that recreates from an unverified directory.
        Reset-DrainFixture
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'ps_out.txt'), "claudish-proxy running", (New-Object System.Text.ASCIIEncoding))
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'workingdir_out.txt'), 'not-a-label-object', (New-Object System.Text.ASCIIEncoding))

        $r = Invoke-ClaudishDrainedRestart -Reason 'bad-label' -Url 'http://127.0.0.1:1' -Recreate -EnvFile $script:EnvFile -ComposeDir 'C:\dev\claudish'
        $r | Should -BeFalse
        (Get-DrainLogText) | Should -Match 'RECREATE REFUSED'
        (Get-DrainLogText) | Should -Match 'OUTCOME refused'
        Get-CallsText | Should -Not -Match '(?m)^compose'
    }

    It 'a FAILED label read (docker inspect exits non-zero) is refused — nothing stopped' {
        # The reviewer's branch: `$wdExit -ne 0`. A container named by the ps
        # listing but unreadable by inspect (removed in between, or a template
        # the interpreter mangled) is NO SIGNAL about the compose project, so
        # the recreate must refuse rather than run against an unverified dir.
        # Exit 64 is the value the 5.1 quote-stripping defect actually produced
        # on this seat (04/12): the shim reproduces the exit code, print nothing
        # on stdout and a docker-shaped stderr line, exactly as the CLI does.
        Reset-DrainFixture
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'ps_out.txt'), "claudish-proxy running", (New-Object System.Text.ASCIIEncoding))
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'workingdir_exit.txt'), '64', (New-Object System.Text.ASCIIEncoding))

        $r = Invoke-ClaudishDrainedRestart -Reason 'label-read-failed' -Url 'http://127.0.0.1:1' -Recreate -EnvFile $script:EnvFile -ComposeDir 'C:\dev\claudish'
        $r | Should -BeFalse
        $log = Get-DrainLogText
        $log | Should -Match 'RECREATE REFUSED'
        $log | Should -Match 'could not read the compose project label'
        $log | Should -Match '\(exit 64\)'
        $log | Should -Match 'nothing stopped \(#1411\)'
        $log | Should -Match 'OUTCOME refused'
        Get-CallsText | Should -Not -Match '(?m)^compose'
    }

    It 'the detached child is told the -ComposeDir — the forwarded argument list carries it' {
        # A -ComposeDir that only lives in the parent's scope dies with it: the
        # -Detach child re-binds its own defaults and would recreate from the
        # clone the script sits in.
        $parts = Get-DrainDetachForwardedArguments -ScriptPath 'C:\some where\claudish-drain.ps1' `
            -Reason 'deploy' -ContainerName 'claudish-proxy' -ProxyUrl 'http://localhost:3000' `
            -MaxWaitSec 600 -LogPath 'C:\home\drain.log' -ClaudishHome 'C:\home' `
            -EnvFile 'C:\dev\claudish\.env' -ComposeDir 'C:\dev\claudish' -Recreate
        $idx = [array]::IndexOf($parts, '-ComposeDir')
        ($idx -ge 0) | Should -BeTrue -Because 'the child must re-bind the compose dir explicitly'
        $parts[$idx + 1] | Should -Be 'C:\dev\claudish'
    }

    It 'the source pins the guard and the forwarding (mutation targets)' {
        # M1: delete the label read or the comparison — the two refusal tests
        # above go red (the recreate would pass). This pin additionally
        # catches a guard that survives in name only: the label read replaced
        # by a constant, or the comparison dropped while the refusal text
        # stays.
        # M2: drop -ComposeDir from the forwarded list or from the standalone
        # call — the detached child silently falls back to its own default,
        # and no fixture above can see it (the forwarding test binds the
        # parameter directly; this pin covers the two call sites).
        $lines = Get-Content -LiteralPath $script:DrainScript
        $labelReads = @($lines | Where-Object { $_ -match "docker inspect --format '\{\{json \.Config\.Labels\}\}'" })
        $labelReads.Count | Should -Be 1 -Because 'one inspect, one label: a second read would be a different guard'
        # M3 (measured 04/12): a template carrying an embedded double quote is
        # green under pwsh 7 and dead under 5.1 — PowerShell strips the quotes
        # before the exe sees them, docker answers `function "com" not defined`
        # (exit 64), and the guard then refuses EVERY recreate. No inspect
        # template in this script may carry one (the other inspects compare
        # against templates too, so the pin covers the class, not one line).
        @($lines | Where-Object { $_ -match 'docker inspect --format ''[^'']*"''' }).Count | Should -Be 0 -Because 'a quoted template dies under Windows PowerShell 5.1'
        @($lines | Where-Object { $_ -match 'if \(\$effDir -ne \$contDir\)' }).Count | Should -Be 1
        @($lines | Where-Object { $_ -match 'RECREATE REFUSED.*-ComposeDir' }).Count | Should -BeGreaterOrEqual 1
        @($lines | Where-Object { $_ -match 'parts \+= @\(''-ComposeDir'', \$ComposeDir\)' }).Count | Should -Be 1 -Because 'the -Detach child re-binds its own defaults'
        # M2 (#1411 x #1395): the source now carries `-ComposeDir $ComposeDir`
        # on FOUR lines -- the two RELAY sites below, and the two READS the
        # image probe makes (its own call, and the listing helper's). A bare
        # count of the pattern therefore no longer names the relays, and a
        # dropped relay would be hidden by a new reader. Each relay is pinned
        # by its own shape instead.
        @($lines | Where-Object { $_ -match '-EnvFile \$EnvFile -ComposeDir \$ComposeDir -Recreate:\$Recreate' }).Count | Should -Be 1 -Because 'the detach launch carries it'
        @($lines | Where-Object { $_ -match 'Invoke-ClaudishDrainedRestart -Reason \$Reason .*-ComposeDir \$ComposeDir' }).Count | Should -Be 1 -Because 'the standalone call carries it'

    }
}

Describe 'Invoke-ClaudishDrainedRestart — twin shape and return value (#233 review)' {
    It 'a container whose name merely CONTAINS the target is not a twin — never told to remove it' {
        Reset-DrainFixture
        # `docker ps --filter name=` is a substring match. Only compose's own
        # temporary shape, <12-hex id>_<name>, is a leftover twin; anything
        # else is somebody's container, and the refusal would print
        # `docker rm <it>` as the fix.
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'ps_out.txt'), "claudish-proxy running`nclaudish-proxy-e2e running", (New-Object System.Text.ASCIIEncoding))
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'inspect_out.txt'), "PATH=/usr/bin", (New-Object System.Text.ASCIIEncoding))

        $r = Invoke-ClaudishDrainedRestart -Reason 'substring' -Url 'http://127.0.0.1:1' -Recreate -EnvFile $script:EnvFile
        $r | Should -BeTrue
        (Get-DrainLogText) | Should -Not -Match 'docker rm claudish-proxy-e2e'
        Get-CallsText | Should -Match '(?m)^compose'
    }

    It '-RemoveCreatedTwins refuses when docker rm fails — compose never runs on a twin still present' {
        Reset-DrainFixture
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'ps_out.txt'), "claudish-proxy running`nabc123def456_claudish-proxy created", (New-Object System.Text.ASCIIEncoding))
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'inspect_out.txt'), "PATH=/usr/bin", (New-Object System.Text.ASCIIEncoding))
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'rm_exit.txt'), "1", (New-Object System.Text.ASCIIEncoding))

        $r = Invoke-ClaudishDrainedRestart -Reason 'rm-fails' -Url 'http://127.0.0.1:1' -Recreate -EnvFile $script:EnvFile -RemoveCreatedTwins
        $r | Should -BeFalse
        Assert-NoComposeDeploy
        $log = Get-DrainLogText
        $log | Should -Match "could not remove twin 'abc123def456_claudish-proxy'"
        $log | Should -Not -Match 'removed Created-state twin'
        $log | Should -Match 'OUTCOME refused'
    }

    It '-RemoveCreatedTwins then a failed compose returns exactly one $false — the twin name must not leak into the result' {
        Reset-DrainFixture
        # The standalone form turns this value into the exit code, and AC4
        # sends agent callers down exactly that detached path.
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'ps_out.txt'), "claudish-proxy running`nabc123def456_claudish-proxy created", (New-Object System.Text.ASCIIEncoding))
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'inspect_out.txt'), "false", (New-Object System.Text.ASCIIEncoding))
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'compose_exit.txt'), "1", (New-Object System.Text.ASCIIEncoding))

        $r = Invoke-ClaudishDrainedRestart -Reason 'rm-then-fail' -Url 'http://127.0.0.1:1' -Recreate -EnvFile $script:EnvFile -RemoveCreatedTwins
        @($r).Count | Should -Be 1
        $r | Should -BeFalse
        (Get-DrainLogText) | Should -Match 'OUTCOME failed'
    }

    It 'the rollback verdict is a single string even though docker start echoes the name' {
        Reset-DrainFixture
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'inspect_out.txt'), "false", (New-Object System.Text.ASCIIEncoding))
        $v = Invoke-DrainRollback -Reason 'shape' -Container 'claudish-proxy' -Url 'http://127.0.0.1:1'
        @($v).Count | Should -Be 1
        $v | Should -Be 'started'
    }

    It 'a plain (non-recreate) restart returns exactly one $true — docker restart echoes the name too' {
        Reset-DrainFixture
        $r = Invoke-ClaudishDrainedRestart -Reason 'plain' -Url 'http://127.0.0.1:1'
        @($r).Count | Should -Be 1
        $r | Should -BeTrue
        Get-CallsText | Should -Match '(?m)^restart -t 120 claudish-proxy'
    }
}

Describe 'Invoke-ClaudishDrainedRestart — rollback on compose failure (#233 AC1)' {
    It 'starts the stopped container again after compose fails — hub serving previous image' {
        Reset-DrainFixture
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'ps_out.txt'), "claudish-proxy running", (New-Object System.Text.ASCIIEncoding))
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'inspect_out.txt'), "false", (New-Object System.Text.ASCIIEncoding))
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'compose_exit.txt'), "1", (New-Object System.Text.ASCIIEncoding))

        $r = Invoke-ClaudishDrainedRestart -Reason 'rollback' -Url 'http://127.0.0.1:1' -Recreate -EnvFile $script:EnvFile
        $r | Should -BeFalse
        $calls = Get-CallsText
        $calls | Should -Match '(?m)^start claudish-proxy'
        $log = Get-DrainLogText
        $log | Should -Match 'ROLLBACK started claudish-proxy'
        $log | Should -Match 'OUTCOME failed'
        $log | Should -Match 'ROLLBACK started, hub serving previous image'
    }

    It 'does not start anything when compose failed but the container still runs' {
        Reset-DrainFixture
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'ps_out.txt'), "claudish-proxy running", (New-Object System.Text.ASCIIEncoding))
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'inspect_out.txt'), "true", (New-Object System.Text.ASCIIEncoding))
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'compose_exit.txt'), "1", (New-Object System.Text.ASCIIEncoding))

        $r = Invoke-ClaudishDrainedRestart -Reason 'norollback' -Url 'http://127.0.0.1:1' -Recreate -EnvFile $script:EnvFile
        $r | Should -BeFalse
        Get-CallsText | Should -Not -Match '(?m)^start'
        (Get-DrainLogText) | Should -Match 'still running'
    }
}

Describe 'Invoke-ClaudishDrainedRestart — terminal OUTCOME lines (#233 AC3)' {
    It 'success path writes OUTCOME success' {
        Reset-DrainFixture
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'ps_out.txt'), "claudish-proxy running", (New-Object System.Text.ASCIIEncoding))

        $r = Invoke-ClaudishDrainedRestart -Reason 'happy' -Url 'http://127.0.0.1:1' -Recreate -EnvFile $script:EnvFile
        $r | Should -BeTrue
        (Get-DrainLogText) | Should -Match 'OUTCOME success'
    }

    It 'a verb that left the container untouched is OUTCOME no-op, never success (2026-10-22)' {
        # `compose up -d` returns 0 without replacing the container when the
        # compose file did not change — and a config-only edit lives in a bind
        # mount compose never compares. Measured on the hub: OUTCOME success was
        # written while StartedAt stayed 7 h old and the new key 401'd.
        Reset-DrainFixture
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'ps_out.txt'), "claudish-proxy running", (New-Object System.Text.ASCIIEncoding))
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'startedat_out.txt'), "2026-09-01T00:00:00.000000000Z", (New-Object System.Text.ASCIIEncoding))

        $r = Invoke-ClaudishDrainedRestart -Reason 'noop' -Url 'http://127.0.0.1:1' -Recreate -EnvFile $script:EnvFile
        $r | Should -BeFalse
        $log = Get-DrainLogText
        $log | Should -Match 'NO-OP'
        $log | Should -Match 'OUTCOME no-op'
        $log | Should -Not -Match 'OUTCOME success'
    }

    It 'a container that restarted at the gesture is a success, not a no-op' {
        Reset-DrainFixture
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'ps_out.txt'), "claudish-proxy running", (New-Object System.Text.ASCIIEncoding))
        # Before the verb the container carries the OLD StartedAt; after it the
        # shim answers with the new run's timestamp (startedat2). The clock-free
        # verdict needs BOTH readings — a single static value can only ever
        # mean "untouched".
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'startedat_out.txt'), "2026-09-01T00:00:00.000000000Z", (New-Object System.Text.ASCIIEncoding))
        $fresh = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ss.000000000Z')
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'startedat2_out.txt'), $fresh, (New-Object System.Text.ASCIIEncoding))

        $r = Invoke-ClaudishDrainedRestart -Reason 'fresh' -Url 'http://127.0.0.1:1' -Recreate -EnvFile $script:EnvFile
        $r | Should -BeTrue
        $log = Get-DrainLogText
        $log | Should -Match 'OUTCOME success'
        $log | Should -Not -Match 'OUTCOME no-op'
    }

    It 'a previous RECREATE with no OUTCOME after it logs PREVIOUS RUN INTERRUPTED' {
        Reset-DrainFixture
        # The 09:35Z shape: a RECREATE line (compose output carries the same
        # prefix) and then nothing.
        [System.IO.File]::WriteAllText($script:TestLog, "[2026-09-23 11:35:54] RECREATE (manual): compose-stopping-old-container`n", (New-Object System.Text.UTF8Encoding($false)))

        $r = Invoke-ClaudishDrainedRestart -Reason 'after-crash' -Url 'http://127.0.0.1:1' -Recreate
        $r | Should -BeFalse
        (Get-DrainLogText) | Should -Match 'PREVIOUS RUN INTERRUPTED'
        (Get-DrainLogText) | Should -Match 'OUTCOME refused'
    }

    It 'previous-run detection stays silent when the last run reached an OUTCOME' {
        Reset-DrainFixture
        [System.IO.File]::WriteAllText($script:TestLog, "[2026-09-23 10:00:00] RECREATE (manual): started`n[2026-09-23 10:01:00] OUTCOME success (deploy)`n", (New-Object System.Text.UTF8Encoding($false)))

        $r = Invoke-ClaudishDrainedRestart -Reason 'after-clean' -Url 'http://127.0.0.1:1' -Recreate
        $r | Should -BeFalse
        (Get-DrainLogText) | Should -Not -Match 'PREVIOUS RUN INTERRUPTED'
    }
}

Describe 'armed-cascade guard counts CASCADES, not knobs (#141 x #304)' {
    It 'refuses when the env file carries only #304 knobs while the container holds an armed cascade' {
        Reset-DrainFixture
        # The #304 trap made real: the knobs are injected since the fix, so a
        # file can hold three non-empty CLAUDISH_FAILOVER_*/native lines and
        # ZERO cascades. Under the pre-#304 any-FAILOVER-name pattern this
        # counted as armed (2) and the gut-guard let the recreate through,
        # wiping the container's cascade. Only the four <ROLE> cascade names
        # are an armed state; a knob is runtime policy, not a cascade.
        $saved = [System.IO.File]::ReadAllText($script:EnvFile)
        try {
            [System.IO.File]::WriteAllText($script:EnvFile, "CLAUDISH_FAILOVER_ARM_AFTER=2`nCLAUDISH_FAILOVER_SESSION_DWELL_MS=600000`nCLAUDISH_NATIVE_MODEL_PIN=1`n", (New-Object System.Text.UTF8Encoding($false)))
            [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'ps_out.txt'), "claudish-proxy running", (New-Object System.Text.ASCIIEncoding))
            [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'inspect_out.txt'), "PATH=/usr/bin`nCLAUDISH_FAILOVER_SONNET=gc@glm-5.3`nCLAUDISH_FAILOVER_ARM_AFTER=2`n", (New-Object System.Text.ASCIIEncoding))

            $r = Invoke-ClaudishDrainedRestart -Reason 'knob-only' -Url 'http://127.0.0.1:1' -Recreate -EnvFile $script:EnvFile
            $r | Should -BeFalse
            $log = Get-DrainLogText
            $log | Should -Match 'RECREATE REFUSED'
            $log | Should -Match 'carries no armed'
            $log | Should -Match 'OUTCOME refused'
            # Refused BEFORE stopping anything: compose is where the stop
            # happens and must never have been invoked.
            Assert-NoComposeDeploy
        } finally {
            [System.IO.File]::WriteAllText($script:EnvFile, $saved, (New-Object System.Text.UTF8Encoding($false)))
        }
    }

    It 'a cascade line in the env file keeps the guard open (no false refuse)' {
        Reset-DrainFixture
        # Mirror of the refuse above: same armed container, and the file
        # carries the SAME cascade — nothing to lose, no refuse. (#716: the
        # guard now compares values too, so the fixture's value must match the
        # container's; a differing value is a rewrite and IS refused — see the
        # same-cardinality Describe below.) With clean fixtures the run then
        # proceeds all the way to OUTCOME success.
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'ps_out.txt'), "claudish-proxy running", (New-Object System.Text.ASCIIEncoding))
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'inspect_out.txt'), "PATH=/usr/bin`nCLAUDISH_FAILOVER_SONNET=example@model`n", (New-Object System.Text.ASCIIEncoding))

        $r = Invoke-ClaudishDrainedRestart -Reason 'cascade-present' -Url 'http://127.0.0.1:1' -Recreate -EnvFile $script:EnvFile
        $r | Should -BeTrue
        (Get-DrainLogText) | Should -Not -Match 'carries no armed'
        (Get-DrainLogText) | Should -Match 'OUTCOME success'
    }

    It 'a LAST_CAP knob differing between file and container is NOT a cascade rewrite (#1505)' {
        Reset-DrainFixture
        # #1505 adds a runtime-policy knob of the CLAUDISH_FAILOVER_* family.
        # It is not a cascade: the guard must neither count it as armed nor read
        # a changed value as a rewrite the operator did not intend. Same cascade
        # in both places, DIFFERENT cap values -> the run proceeds.
        $saved = [System.IO.File]::ReadAllText($script:EnvFile)
        try {
            [System.IO.File]::WriteAllText($script:EnvFile, "CLAUDISH_FAILOVER_SONNET=example@model`nCLAUDISH_FAILOVER_LAST_CAP=sonnet:example@model:6:1000`n", (New-Object System.Text.UTF8Encoding($false)))
            [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'ps_out.txt'), "claudish-proxy running", (New-Object System.Text.ASCIIEncoding))
            [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'inspect_out.txt'), "PATH=/usr/bin`nCLAUDISH_FAILOVER_SONNET=example@model`nCLAUDISH_FAILOVER_LAST_CAP=sonnet:example@model:12:30000`n", (New-Object System.Text.ASCIIEncoding))

            $r = Invoke-ClaudishDrainedRestart -Reason 'last-cap-knob' -Url 'http://127.0.0.1:1' -Recreate -EnvFile $script:EnvFile
            $r | Should -BeTrue
            (Get-DrainLogText) | Should -Not -Match 'RECREATE REFUSED'
            (Get-DrainLogText) | Should -Not -Match 'carries no armed'
            (Get-DrainLogText) | Should -Not -Match 'rewrites CLAUDISH_FAILOVER_LAST_CAP'
            (Get-DrainLogText) | Should -Match 'OUTCOME success'
        } finally {
            [System.IO.File]::WriteAllText($script:EnvFile, $saved, (New-Object System.Text.UTF8Encoding($false)))
        }
    }

    It 'drift pin: both scripts count armed with the same role-only pattern' {
        # Two copies of the armed-count exist (Get-ArmedCascadeCount in
        # install-sidecar.ps1, inline x2 in claudish-drain.ps1). Nothing
        # executes install-sidecar.ps1 in this suite, so the only pin against
        # the copies drifting apart is source-level: both must match this
        # exact role-only alternation, and neither may still count armed with
        # the pre-#304 any-FAILOVER-name pattern (Get-EnvLinesToPreserve's
        # broad carry-over pattern is a DIFFERENT, legitimate use and is
        # anchored on a bare `=` so it cannot match `.=`).
        $rolePattern = [regex]::Escape('^CLAUDISH_FAILOVER_(OPUS|SONNET|HAIKU|FABLE)=.+')
        $drainText = [System.IO.File]::ReadAllText($script:DrainScript)
        $installText = [System.IO.File]::ReadAllText((Join-Path $script:ScriptsRoot 'install-sidecar.ps1'))
        # (BeTrue rather than BeGreaterThanOrEqual: the numeric-operator
        # parameter set does not resolve under this suite's Pester binding.)
        (@([regex]::Matches($drainText, $rolePattern)).Count -ge 1) | Should -BeTrue
        (@([regex]::Matches($installText, $rolePattern)).Count -ge 1) | Should -BeTrue
        # Neither script may still count armed with the pre-#304 any-name
        # pattern — the exact text it used to carry, escaped. (The drain must
        # not count knobs as armed anymore; same for Get-ArmedCascadeCount.)
        $oldBroad = [regex]::Escape('^CLAUDISH_FAILOVER_[A-Z0-9_]+=.+')
        $drainText | Should -Not -Match $oldBroad
        $installText | Should -Not -Match $oldBroad
    }
}

Describe 'armed-cascade guard compares SETS, not cardinalities (#716)' {
    # A fixture pair with the SAME count and a DIFFERENT cascade is the shape
    # an operator hits while editing one cascade line. The pre-#716 guard
    # compared counts (file=1 container=1) and waved it through: the recreate
    # shipped a cascade nobody intended, and the log line read like a pass.
    BeforeEach {
        Reset-DrainFixture
        $script:SavedEnv = [System.IO.File]::ReadAllText($script:EnvFile)
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'ps_out.txt'), 'claudish-proxy running', (New-Object System.Text.ASCIIEncoding))
    }
    AfterEach {
        [System.IO.File]::WriteAllText($script:EnvFile, $script:SavedEnv, (New-Object System.Text.UTF8Encoding($false)))
    }

    It 'REFUSES a same-cardinality SWAP (file rewrites the value the container carries)' {
        [System.IO.File]::WriteAllText($script:EnvFile, "CLAUDISH_FAILOVER_SONNET=other@model`n", (New-Object System.Text.UTF8Encoding($false)))
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'inspect_out.txt'), "PATH=/usr/bin`nCLAUDISH_FAILOVER_SONNET=gc@glm-5.3`n", (New-Object System.Text.ASCIIEncoding))

        $r = Invoke-ClaudishDrainedRestart -Reason 'swap' -Url 'http://127.0.0.1:1' -Recreate -EnvFile $script:EnvFile
        $r | Should -BeFalse
        $log = Get-DrainLogText
        $log | Should -Match 'RECREATE REFUSED'
        $log | Should -Match 'rewrites CLAUDISH_FAILOVER_SONNET'
        $log | Should -Match 'same-cardinality swap'
        $log | Should -Match 'OUTCOME refused'
        Assert-NoComposeDeploy
    }

    It 'REFUSES a REMOVAL masked by an addition (container 2, file 2, one name lost)' {
        [System.IO.File]::WriteAllText($script:EnvFile, "CLAUDISH_FAILOVER_SONNET=gc@glm-5.3`nCLAUDISH_FAILOVER_HAIKU=vllm@swift`n", (New-Object System.Text.UTF8Encoding($false)))
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'inspect_out.txt'), "PATH=/usr/bin`nCLAUDISH_FAILOVER_SONNET=gc@glm-5.3`nCLAUDISH_FAILOVER_OPUS=cx@sol`n", (New-Object System.Text.ASCIIEncoding))

        $r = Invoke-ClaudishDrainedRestart -Reason 'masked-removal' -Url 'http://127.0.0.1:1' -Recreate -EnvFile $script:EnvFile
        $r | Should -BeFalse
        $log = Get-DrainLogText
        $log | Should -Match 'removes CLAUDISH_FAILOVER_OPUS'
        # The added name is not the reason to refuse — it is reported separately.
        $log | Should -Not -Match 'rewrites'
        Assert-NoComposeDeploy
    }

    It '-AllowCascadeChange lets the deliberate edit through and logs names ONLY (never a value)' {
        [System.IO.File]::WriteAllText($script:EnvFile, "CLAUDISH_FAILOVER_SONNET=other@model`n", (New-Object System.Text.UTF8Encoding($false)))
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'inspect_out.txt'), "PATH=/usr/bin`nCLAUDISH_FAILOVER_SONNET=gc@glm-5.3`n", (New-Object System.Text.ASCIIEncoding))

        $r = Invoke-ClaudishDrainedRestart -Reason 'deliberate' -Url 'http://127.0.0.1:1' -Recreate -EnvFile $script:EnvFile -AllowCascadeChange
        $r | Should -BeTrue
        $log = Get-DrainLogText
        $log | Should -Match 'AllowCascadeChange'
        $log | Should -Match 'rewrites CLAUDISH_FAILOVER_SONNET'
        $log | Should -Match 'OUTCOME success'
        # #716 ⚠ VALUES MUST NEVER BE LOGGED: CLAUDISH_FAILOVER_* carries model
        # ids today, but the same files hold CLAUDISH_PROXY_KEY. Neither side's
        # value may appear anywhere in the drain log.
        $log | Should -Not -Match ([regex]::Escape('gc@glm-5.3'))
        $log | Should -Not -Match ([regex]::Escape('other@model'))
    }

    It 'a pure ADDITION passes without the switch (widening a cascade is not a gutting)' {
        [System.IO.File]::WriteAllText($script:EnvFile, "CLAUDISH_FAILOVER_SONNET=gc@glm-5.3`nCLAUDISH_FAILOVER_HAIKU=vllm@swift`n", (New-Object System.Text.UTF8Encoding($false)))
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'inspect_out.txt'), "PATH=/usr/bin`nCLAUDISH_FAILOVER_SONNET=gc@glm-5.3`n", (New-Object System.Text.ASCIIEncoding))

        $r = Invoke-ClaudishDrainedRestart -Reason 'widen' -Url 'http://127.0.0.1:1' -Recreate -EnvFile $script:EnvFile
        $r | Should -BeTrue
        $log = Get-DrainLogText
        $log | Should -Match 'ADDS CLAUDISH_FAILOVER_HAIKU'
        $log | Should -Not -Match 'RECREATE REFUSED'
        $log | Should -Match 'OUTCOME success'
    }

    It 'a leading BOM on line 1 does not hide the first cascade from the guard (#762 shape)' {
        # U+FEFF is not whitespace to .NET's Trim(); an unhandled BOM made the
        # FIRST armed line invisible to the count — the exact fail-open #141
        # exists to prevent (file reads "0 armed", container has 1 -> refuse a
        # legitimate deploy, or worse on the other side of the comparison).
        [System.IO.File]::WriteAllText($script:EnvFile, ([char]0xFEFF + "CLAUDISH_FAILOVER_SONNET=gc@glm-5.3`n"), (New-Object System.Text.UTF8Encoding($false)))
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'inspect_out.txt'), "PATH=/usr/bin`nCLAUDISH_FAILOVER_SONNET=gc@glm-5.3`n", (New-Object System.Text.ASCIIEncoding))

        $r = Invoke-ClaudishDrainedRestart -Reason 'bom' -Url 'http://127.0.0.1:1' -Recreate -EnvFile $script:EnvFile
        $r | Should -BeTrue
        (Get-DrainLogText) | Should -Not -Match 'carries no armed'
        (Get-DrainLogText) | Should -Match 'OUTCOME success'
    }

    It 'drift pin: the parse helper and the count share ONE role-only literal' {
        $rolePattern = [regex]::Escape('^CLAUDISH_FAILOVER_(OPUS|SONNET|HAIKU|FABLE)=.+')
        $drainText = [System.IO.File]::ReadAllText($script:DrainScript)
        (@([regex]::Matches($drainText, $rolePattern)).Count) | Should -Be 1
        $drainText | Should -Match 'Get-ArmedCascadeMap'
    }
}

Describe 'the image guard: a recreate may not silently change the running image (#1395)' {
    # Hub, 03/12 14:21Z: a drained recreate deployed `claudish-claudish-proxy:latest`
    # (a 09/11 build) instead of the pinned image, because the pin lived only in
    # $env:COMPOSE_FILE and the shell that ran the recreate did not carry it.
    # Three weeks of server fixes left the hub, and NOTHING said so: the drain
    # logged a success and the container answered /health. The guard asks
    # compose itself what it WOULD deploy — in the same shell, the same compose
    # dir, the same environment — and refuses when that is not the image the
    # container runs.
    BeforeEach {
        Reset-DrainFixture
        $script:SavedEnv1387 = [System.IO.File]::ReadAllText($script:EnvFile)
        $utf8 = New-Object System.Text.UTF8Encoding($false)
        # The cascade guards must PASS first, so the image guard is the one
        # under test: the file and the container carry the SAME armed name.
        [System.IO.File]::WriteAllText($script:EnvFile, "CLAUDISH_FAILOVER_SONNET=gc@glm-5.3`n", $utf8)
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'ps_out.txt'), 'claudish-proxy running', (New-Object System.Text.ASCIIEncoding))
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'inspect_out.txt'), "PATH=/usr/bin`nCLAUDISH_FAILOVER_SONNET=gc@glm-5.3`n", (New-Object System.Text.ASCIIEncoding))
    }
    AfterEach {
        [System.IO.File]::WriteAllText($script:EnvFile, $script:SavedEnv1387, (New-Object System.Text.UTF8Encoding($false)))
    }

    It 'REFUSES when compose would deploy an image the container does not run' {
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'image_id_out.txt'), 'sha256:other-image', (New-Object System.Text.ASCIIEncoding))

        $r = Invoke-ClaudishDrainedRestart -Reason 'image-change' -Url 'http://127.0.0.1:1' -Recreate -EnvFile $script:EnvFile
        $r | Should -BeFalse
        $log = Get-DrainLogText
        $log | Should -Match 'RECREATE REFUSED'
        $log | Should -Match 'would change the running image'
        $log | Should -Match 'AllowImageChange'
        $log | Should -Match 'OUTCOME refused'
        # Refused BEFORE anything was stopped: no compose up, no restart.
        $calls = Get-CallsText
        Assert-NoComposeDeploy
        $calls | Should -Not -Match '(?m)^restart'
        # ...and the probe DID run: a refusal that never measured anything
        # would be a different defect, and the positive control pins it.
        $calls | Should -Match 'config --format json'
    }

    It 'REFUSES when the candidate image is not present locally (compose would pull it)' {
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'image_id_exit.txt'), '1', (New-Object System.Text.ASCIIEncoding))

        $r = Invoke-ClaudishDrainedRestart -Reason 'image-pull' -Url 'http://127.0.0.1:1' -Recreate -EnvFile $script:EnvFile
        $r | Should -BeFalse
        $log = Get-DrainLogText
        $log | Should -Match 'RECREATE REFUSED'
        $log | Should -Match 'not present locally'
        $log | Should -Match 'OUTCOME refused'
        Assert-NoComposeDeploy
        # The probe ran and MEASURED before refusing: a refusal without a
        # measurement would be a different defect.
        (Get-CallsText) | Should -Match 'config --format json'
    }

    It 'REFUSES when compose config cannot be read — an unmeasurable probe is not a pass' {
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'compose_config_exit.txt'), '1', (New-Object System.Text.ASCIIEncoding))

        $r = Invoke-ClaudishDrainedRestart -Reason 'image-unknown' -Url 'http://127.0.0.1:1' -Recreate -EnvFile $script:EnvFile
        $r | Should -BeFalse
        $log = Get-DrainLogText
        $log | Should -Match 'RECREATE REFUSED'
        $log | Should -Match 'docker compose config failed'
        $log | Should -Match 'OUTCOME refused'
        Assert-NoComposeDeploy
        (Get-CallsText) | Should -Match 'config --format json'
    }

    It 'REFUSES when the container carries no compose service label and the project declares several services' {
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'inspect_labels_out.txt'), '{}', (New-Object System.Text.ASCIIEncoding))
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'compose_config.json'), '{"services":{"claudish-proxy":{"image":"test-image:tag"},"other-svc":{"image":"other:1"}}}', (New-Object System.Text.ASCIIEncoding))

        $r = Invoke-ClaudishDrainedRestart -Reason 'image-nosvc' -Url 'http://127.0.0.1:1' -Recreate -EnvFile $script:EnvFile
        $r | Should -BeFalse
        $log = Get-DrainLogText
        $log | Should -Match 'RECREATE REFUSED'
        $log | Should -Match 'carries no compose service label'
        $log | Should -Match 'OUTCOME refused'
        Assert-NoComposeDeploy
        (Get-CallsText) | Should -Match 'config --format json'
    }

    It 'REFUSES when the image the container runs cannot be read' {
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'inspect_image_exit.txt'), '1', (New-Object System.Text.ASCIIEncoding))

        $r = Invoke-ClaudishDrainedRestart -Reason 'image-noread' -Url 'http://127.0.0.1:1' -Recreate -EnvFile $script:EnvFile
        $r | Should -BeFalse
        $log = Get-DrainLogText
        $log | Should -Match 'RECREATE REFUSED'
        $log | Should -Match 'could not read the image of container'
        $log | Should -Match 'OUTCOME refused'
        Assert-NoComposeDeploy
    }

    It 'a service that declares ONLY build: is measured through compose config --images, not refused on an unread JSON key (CR point 1)' {
        # Measured 04/12 on this repo's OWN compose file, read without the
        # override that carries the pin: `config --format json` has NO
        # 'image' key for claudish-proxy, and `config --images` names
        # claudish-claudish-proxy -- the very image the 03/12 recreate
        # deployed. Reading the JSON key alone refused EVERY recreate of such
        # a project on "names no image", having measured nothing, and the
        # only way through was -AllowImageChange, i.e. the guard switched off.
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'compose_config.json'), '{"name":"claudish","services":{"claudish-proxy":{"build":{"context":"."}}}}', (New-Object System.Text.ASCIIEncoding))
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'compose_images_by_service.txt'), "claudish-proxy=claudish-claudish-proxy`n", (New-Object System.Text.ASCIIEncoding))

        $r = Invoke-ClaudishDrainedRestart -Reason 'image-build-only' -Url 'http://127.0.0.1:1' -Recreate -EnvFile $script:EnvFile
        $r | Should -BeTrue -Because ((Get-DrainLogText) -replace "`n", ' | ')
        $log = Get-DrainLogText
        $log | Should -Match 'image unchanged'
        $log | Should -Match ([regex]::Escape("compose would deploy 'claudish-claudish-proxy'"))
        $log | Should -Not -Match 'RECREATE REFUSED'
        $calls = Get-CallsText
        # #1401 -- compose is asked for THE service. The old form paired two
        # listings by index and compose does not order them the same way
        # twice, so the whole-project listing is gone.
        $calls | Should -Match ([regex]::Escape('config --images claudish-proxy'))
        $calls | Should -Not -Match 'config --services'
        # The listing is read in the recreate's OWN project and env file --
        # the same shell, the same directory, the same interpolation.
        $listing = @(($calls -split "`n") | Where-Object { $_ -match 'config --images' })
        $listing.Count | Should -Be 1
        @($listing | Where-Object { $_ -notmatch [regex]::Escape($script:EnvFile) }).Count | Should -Be 0 -Because 'the listing must be read with the env file the recreate would use'
    }

    It 'a build-only service is resolved BY NAME: two services, the second one is the container''s' {
        # #1401 (ai-01 CR, 05/12) -- the OLD pin paired the two listings by
        # INDEX: the index of the service in `config --services` selected the
        # image in `config --images`. Compose does not order those two lists
        # the same way twice -- measured on the reviewer's own machine, 12
        # runs of ONE project gave 8 in one order and 4 in the other -- so
        # half the time the probe named the OTHER service's image and the
        # guard passed while measuring the wrong thing. Compose is now asked
        # for the ONE service: `config --images <service>`.
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'inspect_labels_out.txt'), '{"com.docker.compose.service":"claudish-proxy"}', (New-Object System.Text.ASCIIEncoding))
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'compose_config.json'), '{"services":{"sidecar":{"image":"side:1"},"claudish-proxy":{"build":{"context":"."}}}}', (New-Object System.Text.ASCIIEncoding))
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'compose_images_by_service.txt'), "sidecar=side:1`nclaudish-proxy=claudish-claudish-proxy`n", (New-Object System.Text.ASCIIEncoding))

        $r = Invoke-ClaudishDrainedRestart -Reason 'image-build-second' -Url 'http://127.0.0.1:1' -Recreate -EnvFile $script:EnvFile
        $r | Should -BeTrue -Because ((Get-DrainLogText) -replace "`n", ' | ')
        $log = Get-DrainLogText
        $log | Should -Match ([regex]::Escape("compose would deploy 'claudish-claudish-proxy'"))
        $log | Should -Not -Match ([regex]::Escape("'side:1'")) -Because 'the other service''s image must not be named'
        # The image was asked BY NAME, never selected by index.
        (Get-CallsText) | Should -Match ([regex]::Escape('config --images claudish-proxy'))
    }

    It 'the probe asks compose IN the compose dir -- the dir is pinned, not assumed' {
        # #1401 (ai-01 CR, 05/12): the mutant `Push-Location $ComposeDir` ->
        # `Push-Location "."` kept 15/15 green -- NOTHING asserted WHERE the
        # probe asked compose. The shim records the directory each compose
        # call was made in; every one of them must be the compose dir.
        $probeDir = Join-Path $script:TestDir 'compose-dir'
        New-Item -ItemType Directory -Path $probeDir -Force | Out-Null
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'inspect_labels_out.txt'), '{"com.docker.compose.service":"claudish-proxy"}', (New-Object System.Text.ASCIIEncoding))
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'compose_config.json'), '{"services":{"claudish-proxy":{"build":{"context":"."}}}}', (New-Object System.Text.ASCIIEncoding))
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'compose_images_by_service.txt'), "claudish-proxy=claudish-claudish-proxy`n", (New-Object System.Text.ASCIIEncoding))

        $r = Invoke-ClaudishDrainedRestart -Reason 'image-probe-dir' -Url 'http://127.0.0.1:1' -Recreate -EnvFile $script:EnvFile -ComposeDir $probeDir
        $r | Should -BeTrue -Because ((Get-DrainLogText) -replace "`n", ' | ')

        $cwdFile = Join-Path $script:ShimDir 'compose_cwd.txt'
        Test-Path -LiteralPath $cwdFile | Should -BeTrue -Because 'the probe must have asked compose'
        $expected = ([System.IO.Path]::GetFullPath($probeDir)).TrimEnd('\', '/')
        $cwds = @(Get-Content -LiteralPath $cwdFile | ForEach-Object { ([System.IO.Path]::GetFullPath($_.Trim())).TrimEnd('\', '/') })
        $cwds.Count | Should -BeGreaterThan 0
        @($cwds | Where-Object { $_ -ne $expected }).Count | Should -Be 0 -Because 'compose must be asked IN the compose dir, not in whatever directory the caller happened to be in'
    }

    It 'REFUSES when compose''s own answer disagrees with the project -- the two reads must describe one project' {
        # 'sidecar' DECLARES side:1 in the JSON; compose''s own answer for
        # that service is another name. The two reads then do not describe
        # one project, and the probe refuses rather than guesses.
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'inspect_labels_out.txt'), '{"com.docker.compose.service":"claudish-proxy"}', (New-Object System.Text.ASCIIEncoding))
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'compose_config.json'), '{"services":{"sidecar":{"image":"side:1"},"claudish-proxy":{"build":{"context":"."}}}}', (New-Object System.Text.ASCIIEncoding))
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'compose_images_by_service.txt'), "sidecar=side:OTHER`nclaudish-proxy=claudish-claudish-proxy`n", (New-Object System.Text.ASCIIEncoding))

        $r = Invoke-ClaudishDrainedRestart -Reason 'image-listing-mismatch' -Url 'http://127.0.0.1:1' -Recreate -EnvFile $script:EnvFile
        $r | Should -BeFalse
        $log = Get-DrainLogText
        $log | Should -Match 'RECREATE REFUSED'
        $log | Should -Match 'does not agree with the project'
        $log | Should -Match 'OUTCOME refused'
        Assert-NoComposeDeploy
    }

    It 'REFUSES with "names no image" when neither the project nor compose names the service''s image (CR point 2: the branch must be reachable, and measured)' {
        # ai-01 mutated this branch to `if ($false)` and 8/8 stayed green:
        # the refusal that would freeze every deploy was never exercised.
        # Here compose is asked for the service and names NO image for it.
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'compose_config.json'), '{"services":{"claudish-proxy":{"build":{"context":"."}}}}', (New-Object System.Text.ASCIIEncoding))
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'compose_images_by_service.txt'), "other=other:1`n", (New-Object System.Text.ASCIIEncoding))

        $r = Invoke-ClaudishDrainedRestart -Reason 'image-no-name' -Url 'http://127.0.0.1:1' -Recreate -EnvFile $script:EnvFile
        $r | Should -BeFalse
        $log = Get-DrainLogText
        $log | Should -Match 'RECREATE REFUSED'
        $log | Should -Match 'names no image'
        $log | Should -Match 'OUTCOME refused'
        Assert-NoComposeDeploy
        # Nothing was guessed: no name was ever resolved by id.
        (Get-CallsText) | Should -Not -Match 'image inspect'
    }

    It 'REFUSES a build-only service whose image is absent locally -- compose would BUILD it, not pull it' {
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'compose_config.json'), '{"services":{"claudish-proxy":{"build":{"context":"."}}}}', (New-Object System.Text.ASCIIEncoding))
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'compose_images_by_service.txt'), "claudish-proxy=claudish-claudish-proxy`n", (New-Object System.Text.ASCIIEncoding))
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'image_id_exit.txt'), '1', (New-Object System.Text.ASCIIEncoding))

        $r = Invoke-ClaudishDrainedRestart -Reason 'image-build-missing' -Url 'http://127.0.0.1:1' -Recreate -EnvFile $script:EnvFile
        $r | Should -BeFalse
        $log = Get-DrainLogText
        $log | Should -Match 'RECREATE REFUSED'
        $log | Should -Match 'not present locally'
        $log | Should -Match 'compose would build it'
        $log | Should -Not -Match 'compose would pull it'
        $log | Should -Match 'OUTCOME refused'
        Assert-NoComposeDeploy
    }

    It 'REFUSES when compose cannot name the service''s image -- an unmeasurable probe is not a pass' {
        # #1401: `config --images <service>` exits non-zero for a service
        # compose does not know ("no such service") and for a project it
        # cannot read. Both are a probe that measured nothing.
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'compose_config.json'), '{"services":{"claudish-proxy":{"build":{"context":"."}}}}', (New-Object System.Text.ASCIIEncoding))
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'compose_listing_exit.txt'), '1', (New-Object System.Text.ASCIIEncoding))

        $r = Invoke-ClaudishDrainedRestart -Reason 'image-listing-unread' -Url 'http://127.0.0.1:1' -Recreate -EnvFile $script:EnvFile
        $r | Should -BeFalse
        $log = Get-DrainLogText
        $log | Should -Match 'RECREATE REFUSED'
        $log | Should -Match 'could not list the project'
        $log | Should -Match 'OUTCOME refused'
        Assert-NoComposeDeploy
    }

    It 'the probe takes the service from the guard''s ONE label read -- no second read of the same block' {
        # #1411 x #1395: both guards need the container's labels. Two reads of
        # the same block would be two sources of truth for one value, and the
        # collision showed in the shim -- one argv, two fixtures. The first
        # assertion is #1411's own pin, repeated where it is load-bearing.
        $lines = Get-Content -LiteralPath $script:DrainScript
        @($lines | Where-Object { $_ -match "docker inspect --format '\{\{json \.Config\.Labels\}\}'" }).Count | Should -Be 1
        @($lines | Where-Object { $_ -match 'Get-DrainDeployImageProbe -Container \$Container .*-Service \$contService' }).Count | Should -Be 1 -Because 'a probe that stops receiving the service label silently falls back to "the project''s single service"'
        @($lines | Where-Object { $_ -match "PSObject.Properties\['com.docker.compose.service'\]" }).Count | Should -Be 1
    }

    It 'ALLOWS the recreate when the image is the one the container runs, and names it' {
        $r = Invoke-ClaudishDrainedRestart -Reason 'image-same' -Url 'http://127.0.0.1:1' -Recreate -EnvFile $script:EnvFile
        $r | Should -BeTrue
        $log = Get-DrainLogText
        $log | Should -Match 'image unchanged'
        $log | Should -Match 'test-image:tag'
        $log | Should -Not -Match 'RECREATE REFUSED'
        $log | Should -Match 'OUTCOME success'
    }

    It '-AllowImageChange lets the deliberate image change through, and says so' {
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'image_id_out.txt'), 'sha256:other-image', (New-Object System.Text.ASCIIEncoding))

        $r = Invoke-ClaudishDrainedRestart -Reason 'image-deliberate' -Url 'http://127.0.0.1:1' -Recreate -EnvFile $script:EnvFile -AllowImageChange
        $r | Should -BeTrue
        $log = Get-DrainLogText
        $log | Should -Match 'AllowImageChange'
        $log | Should -Not -Match 'image unchanged'
        $log | Should -Match 'OUTCOME success'
    }

    It 'forwards -AllowImageChange to the detached child (the guard runs THERE)' {
        $parts = Get-DrainDetachForwardedArguments -ScriptPath 'C:\some where\claudish-drain.ps1' `
            -Reason 'why not' -ContainerName 'claudish-proxy' -ProxyUrl 'http://localhost:3000' `
            -MaxWaitSec 600 -LogPath 'C:\logs with space\drain.log' -ClaudishHome 'C:\home dir' `
            -EnvFile 'D:\env dir\hub.env' -Recreate -AllowImageChange
        $parts | Should -Contain '-AllowImageChange'
        $without = Get-DrainDetachForwardedArguments -ScriptPath 'C:\some where\claudish-drain.ps1' `
            -Reason 'why not' -ContainerName 'claudish-proxy' -ProxyUrl 'http://localhost:3000' `
            -MaxWaitSec 600 -LogPath 'C:\logs with space\drain.log' -ClaudishHome 'C:\home dir' `
            -EnvFile 'D:\env dir\hub.env' -Recreate
        $without | Should -Not -Contain '-AllowImageChange'
    }
}

Describe 'drain targets derived from the env file (#372)' {
    BeforeAll {
        $utf8 = New-Object System.Text.UTF8Encoding($false)
        # The ai-01 sidecar shape: the file names the machine's real
        # container and host port, and still carries an armed cascade.
        $script:SidecarEnv = Join-Path $script:TestDir 'sidecar-372.env'
        [System.IO.File]::WriteAllText($script:SidecarEnv, "CLAUDISH_PROXY_KEY=x`nCLAUDISH_CONTAINER_NAME=claudish-sidecar`nCLAUDISH_HOST_PORT=3010`nCLAUDISH_FAILOVER_SONNET=gc@glm-5.3`n", $utf8)
        # The hub shape (positive control): cascade, no container/port lines.
        $script:HubEnv = Join-Path $script:TestDir 'hub-372.env'
        [System.IO.File]::WriteAllText($script:HubEnv, "CLAUDISH_PROXY_KEY=x`nCLAUDISH_FAILOVER_SONNET=gc@glm-5.3`n", $utf8)
    }

    It 'derives -ContainerName/-ProxyUrl from the file when neither was passed explicitly' {
        $r = Resolve-DrainTargetsFromEnvFile -EnvFilePath $script:SidecarEnv `
            -PassedContainerName 'claudish-proxy' -ContainerNameExplicit:$false `
            -PassedProxyUrl 'http://localhost:3000' -ProxyUrlExplicit:$false
        $r.ContainerName | Should -Be 'claudish-sidecar'
        $r.ProxyUrl | Should -Be 'http://localhost:3010'
        $r.Refusal | Should -BeNullOrEmpty
    }

    It 'agrees idempotently when the derived values come back explicitly (the detached child re-runs the check)' {
        # Get-DrainDetachForwardedArguments ALWAYS forwards -ContainerName and
        # -ProxyUrl, so the detached child always sees them as explicit — the
        # derivation must be a fixpoint after one hop or every detached run
        # would refuse its own parent's decision.
        $r = Resolve-DrainTargetsFromEnvFile -EnvFilePath $script:SidecarEnv `
            -PassedContainerName 'claudish-sidecar' -ContainerNameExplicit:$true `
            -PassedProxyUrl 'http://localhost:3010' -ProxyUrlExplicit:$true
        $r.ContainerName | Should -BeNullOrEmpty
        $r.ProxyUrl | Should -BeNullOrEmpty
        $r.Refusal | Should -BeNullOrEmpty
    }

    It 'refuses an explicit -ContainerName that disagrees with the file — naming both values' {
        $r = Resolve-DrainTargetsFromEnvFile -EnvFilePath $script:SidecarEnv `
            -PassedContainerName 'claudish-proxy' -ContainerNameExplicit:$true `
            -PassedProxyUrl 'http://localhost:3010' -ProxyUrlExplicit:$true
        $r.ContainerName | Should -BeNullOrEmpty
        $r.Refusal | Should -Not -BeNullOrEmpty
        $r.Refusal | Should -Match ([regex]::Escape("'claudish-proxy'"))
        $r.Refusal | Should -Match 'CLAUDISH_CONTAINER_NAME=claudish-sidecar'
        # The agreeing leg must not poison the refusing one.
        $r.Refusal | Should -Not -Match 'ProxyUrl'
    }

    It 'refuses an explicit -ProxyUrl whose PORT disagrees; a different host spelling agrees' {
        # The file names a port, the caller a URL: 'http://127.0.0.1:1' is a
        # different listener (refuse), 'http://127.0.0.1:3010' is the same
        # listener under another spelling (agree — a string compare would
        # false-refuse every 127.0.0.1 operator).
        $refuse = Resolve-DrainTargetsFromEnvFile -EnvFilePath $script:SidecarEnv `
            -PassedContainerName 'claudish-sidecar' -ContainerNameExplicit:$true `
            -PassedProxyUrl 'http://127.0.0.1:1' -ProxyUrlExplicit:$true
        $refuse.Refusal | Should -Match 'CLAUDISH_HOST_PORT=3010'
        $refuse.Refusal | Should -Match ([regex]::Escape("'http://127.0.0.1:1'"))

        $agree = Resolve-DrainTargetsFromEnvFile -EnvFilePath $script:SidecarEnv `
            -PassedContainerName 'claudish-sidecar' -ContainerNameExplicit:$true `
            -PassedProxyUrl 'http://127.0.0.1:3010' -ProxyUrlExplicit:$true
        $agree.Refusal | Should -BeNullOrEmpty
    }

    It 'hub positive control: a file without container/port lines derives nothing' {
        $r = Resolve-DrainTargetsFromEnvFile -EnvFilePath $script:HubEnv `
            -PassedContainerName 'claudish-proxy' -ContainerNameExplicit:$false `
            -PassedProxyUrl 'http://localhost:3000' -ProxyUrlExplicit:$false
        $r.ContainerName | Should -BeNullOrEmpty
        $r.ProxyUrl | Should -BeNullOrEmpty
        $r.Refusal | Should -BeNullOrEmpty
    }

    It 'empty values (compose placeholders) and a missing file derive nothing' {
        $empty = Join-Path $script:TestDir 'empty-372.env'
        [System.IO.File]::WriteAllText($empty, "CLAUDISH_CONTAINER_NAME=`nCLAUDISH_HOST_PORT=`n", $utf8)
        $r = Resolve-DrainTargetsFromEnvFile -EnvFilePath $empty `
            -PassedContainerName 'claudish-proxy' -ContainerNameExplicit:$false `
            -PassedProxyUrl 'http://localhost:3000' -ProxyUrlExplicit:$false
        $r.ContainerName | Should -BeNullOrEmpty
        $r.ProxyUrl | Should -BeNullOrEmpty
        $r.Refusal | Should -BeNullOrEmpty

        $miss = Resolve-DrainTargetsFromEnvFile -EnvFilePath (Join-Path $script:TestDir 'nope-372.env') `
            -PassedContainerName 'claudish-proxy' -ContainerNameExplicit:$false `
            -PassedProxyUrl 'http://localhost:3000' -ProxyUrlExplicit:$false
        $miss.ContainerName | Should -BeNullOrEmpty
        $miss.Refusal | Should -BeNullOrEmpty
    }

    It 'source pin: the entry derivation runs before both dispatch branches and outside the zero-actuator slice' {
        $text = [System.IO.File]::ReadAllText($script:DrainScript)
        $entryIdx = $text.IndexOf("if (`$MyInvocation.InvocationName -ne '.') {")
        $deriveIdx = $text.IndexOf('Resolve-DrainTargetsFromEnvFile -EnvFilePath $EnvFile')
        $sliceIdx = $text.IndexOf('# <drain-detach-entry>')
        $restartIdx = $text.IndexOf('$ok = Invoke-ClaudishDrainedRestart')
        ($entryIdx -ge 0 -and $deriveIdx -gt $entryIdx) | Should -BeTrue
        # OUTSIDE the guard-scanned slice: that slice must launch and read,
        # nothing else (adding the derivation inside it would fail the
        # zero-actuator Pester guard's contract).
        ($sliceIdx -gt $deriveIdx) | Should -BeTrue
        # Both dispatch branches sit after the mutation, so the derived
        # $ContainerName/$ProxyUrl reach the detach forwarder AND the
        # in-process wrapper call.
        ($restartIdx -gt $deriveIdx) | Should -BeTrue
    }

    It 'the #141 guard refuses when its inspect misses — an absent container is no signal, never "0 armed"' {
        Reset-DrainFixture
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'ps_out.txt'), 'claudish-sidecar running', (New-Object System.Text.ASCIIEncoding))
        # inspect_exit=1: `docker inspect` cannot produce the container —
        # the pre-#372 fail-open counted contArmed=0 and waved the recreate
        # through against a container the drain could not even see.
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'inspect_exit.txt'), '1', (New-Object System.Text.ASCIIEncoding))

        $r = Invoke-ClaudishDrainedRestart -Reason 'absent' -Url 'http://127.0.0.1:1' -Recreate -EnvFile $script:SidecarEnv
        $r | Should -BeFalse
        $log = Get-DrainLogText
        $log | Should -Match 'RECREATE REFUSED'
        $log | Should -Match ([regex]::Escape("container 'claudish-proxy' unreadable by inspect"))
        $log | Should -Match 'OUTCOME refused'
        Assert-NoComposeDeploy
    }

    It 'entry e2e: -EnvFile alone retargets the whole run — the guard inspects the FILE container, and a disagreeing explicit target exits 1 before any docker call' {
        Reset-DrainFixture
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'ps_out.txt'), 'claudish-sidecar running', (New-Object System.Text.ASCIIEncoding))
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'inspect_out.txt'), "PATH=/usr/bin`nCLAUDISH_FAILOVER_SONNET=gc@glm-5.3`n", (New-Object System.Text.ASCIIEncoding))
        $host_ = (Get-Process -Id $PID).Path
        $e2eLog = Join-Path $script:TestDir 'e2e-372.log'
        $e2eHome = Join-Path $script:TestDir 'e2e-372-home'
        New-Item -ItemType Directory -Path $e2eHome -Force | Out-Null

        # (a) derivation: no explicit targets, file names claudish-sidecar —
        # the run must inspect THAT container, complete, and never touch the
        # hub default. The URL is derived dead (:3010 has no listener here),
        # so the drain phase takes the existing no-signal fast path.
        Remove-Item -LiteralPath $e2eLog -Force -ErrorAction SilentlyContinue
        & $host_ -NoProfile -ExecutionPolicy Bypass -File $script:DrainScript -Reason 'e2e-derive' -Recreate -EnvFile $script:SidecarEnv -LogPath $e2eLog -ClaudishHome $e2eHome | Out-Null
        $rcDerive = $LASTEXITCODE
        $rcDerive | Should -Be 0
        $e2eText = if (Test-Path -LiteralPath $e2eLog) { [System.IO.File]::ReadAllText($e2eLog) } else { '' }
        $e2eText | Should -Match ([regex]::Escape('-ContainerName derived from -EnvFile'))
        $e2eText | Should -Match 'http://localhost:3010'
        $calls = Get-CallsText
        # Anchor on the #141 guard's exact inspect form ({{range .Config.Env}})
        # — the run also inspects images and rollback state under other
        # --format shapes, which are not the guard and must not swing either
        # side of this assert.
        $guardInspect = '(?m)^inspect .*\.Config\.Env.* claudish-'
        $calls | Should -Match ($guardInspect + 'sidecar')
        $calls | Should -Not -Match ($guardInspect + 'proxy')

        # (b) refusal: explicit container contradicting the file — exit 1
        # with a terminal OUTCOME, BEFORE any docker call (the derivation
        # block is the first executable of the entry).
        Remove-Item -LiteralPath $script:CallsLog -Force -ErrorAction SilentlyContinue
        Remove-Item -LiteralPath $e2eLog -Force -ErrorAction SilentlyContinue
        & $host_ -NoProfile -ExecutionPolicy Bypass -File $script:DrainScript -Reason 'e2e-refuse' -Recreate -EnvFile $script:SidecarEnv -ContainerName claudish-proxy -LogPath $e2eLog -ClaudishHome $e2eHome | Out-Null
        $LASTEXITCODE | Should -Be 1
        $refuseText = if (Test-Path -LiteralPath $e2eLog) { [System.IO.File]::ReadAllText($e2eLog) } else { '' }
        $refuseText | Should -Match 'RESTART REFUSED'
        $refuseText | Should -Match 'OUTCOME refused'
        (Get-CallsText) | Should -Be ''
    }
}

Describe 'pre-gesture failover-events tick (#368)' {
    BeforeAll {
        # Fixtures stand in for the collector; each accepts the arguments the
        # drain passes (-Container, -ClaudishHome, -HealthUrl, #422) — a
        # fixture without those params would die at BINDING and prove nothing
        # about the exit paths under test. The real collector takes all three.
        $utf8 = New-Object System.Text.UTF8Encoding($false)
        $tickDir = Join-Path $TestDrive 'tick'
        New-Item -ItemType Directory -Path $tickDir -Force | Out-Null

        $okBody = @'
param([string]$Container, [string]$ClaudishHome, [string]$HealthUrl)
Set-Content -LiteralPath (Join-Path $ClaudishHome 'tick-ok.marker') -Value "ran:$Container"
Set-Content -LiteralPath (Join-Path $ClaudishHome 'tick-ok.healthurl') -Value "$HealthUrl"
exit 0
'@
        [System.IO.File]::WriteAllText((Join-Path $tickDir 'tick-ok.ps1'), $okBody, $utf8)

        $exit1Body = @'
param([string]$Container, [string]$ClaudishHome, [string]$HealthUrl)
Write-Error 'not-measured (fixture)'
exit 1
'@
        [System.IO.File]::WriteAllText((Join-Path $tickDir 'tick-exit1.ps1'), $exit1Body, $utf8)

        # #1689 -- the wedged fixture keeps a clock of its OWN, which the pin
        # reads after the kill: it records its process (pid and start time,
        # so a reused pid is not mistaken for it), then a marker 10 s into
        # its clock, then sleeps on to 60 s. Killed at the bound (5 s), it
        # writes the first line and never the marker. The tail sits beyond
        # the ~26 s the drain still spends after the bound, so a collector
        # nobody killed is still there to be seen when the drain returns.
        $hangBody = @'
param([string]$Container, [string]$ClaudishHome, [string]$HealthUrl)
Set-Content -LiteralPath (Join-Path $ClaudishHome 'tick-hang.started') -Value ("{0}|{1}" -f $PID, (Get-Process -Id $PID).StartTime.Ticks)
Start-Sleep -Seconds 10
Set-Content -LiteralPath (Join-Path $ClaudishHome 'tick-hang.alive10') -Value 'alive 10 s into its own clock'
Start-Sleep -Seconds 50
'@
        [System.IO.File]::WriteAllText((Join-Path $tickDir 'tick-hang.ps1'), $hangBody, $utf8)

        $script:TickEnv = Join-Path $TestDrive 'tick.env'
        [System.IO.File]::WriteAllText($script:TickEnv, "CLAUDISH_FAILOVER_SONNET=example@model`n", $utf8)
        $script:TickHome = Join-Path $TestDrive 'tick-home'
        New-Item -ItemType Directory -Path $script:TickHome -Force | Out-Null

        # #1617 arbitration (09/12): the tick reads the collector state FIRST
        # and, without one, runs NOTHING (it writes `FAILOVER-TICK absent` —
        # pinned in claudish-drain-failover-lag.Tests.ps1, the #1617 gate's
        # own file since 10/12). These #368 pins are about the
        # RUN — launch, bound, exit codes, #422 forwarding — so each seeds a
        # fresh state right before its call: lag ~0, the measured `ok` path.
        function Write-TickFreshState {
            $wm = [DateTimeOffset]::UtcNow.ToString('yyyy-MM-ddTHH:mm:ss.fffZ', [System.Globalization.CultureInfo]::InvariantCulture)
            $json = "{`n  `"AtUtc`": `"$wm`",`n  `"SinceUtc`": `"$wm`",`n  `"SliceMinutes`": 30,`n  `"InstanceId`": `"abcdef123456`",`n  `"Seen`": []`n}"
            [System.IO.File]::WriteAllText((Join-Path $script:TickHome 'failover-events-state.json'), $json, (New-Object System.Text.UTF8Encoding($false)))
        }
    }

    It 'a normal tick persists the markers and the drain completes with a normal OUTCOME' {
        Reset-DrainFixture
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'ps_out.txt'), 'claudish-proxy running', (New-Object System.Text.ASCIIEncoding))
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'inspect_out.txt'), "PATH=/usr/bin`n", (New-Object System.Text.ASCIIEncoding))
        Write-TickFreshState
        $r = Invoke-ClaudishDrainedRestart -Reason 'tick-ok' -Url 'http://127.0.0.1:1' -Recreate -EnvFile $script:TickEnv `
            -FreezeClaudishHome $script:TickHome `
            -FailoverTickCollectorPath (Join-Path $tickDir 'tick-ok.ps1') -FailoverTickTimeoutSec 30
        $r | Should -BeTrue
        $log = Get-DrainLogText
        $log | Should -Match 'FAILOVER-TICK ok'
        $log | Should -Match 'OUTCOME success'
        Test-Path -LiteralPath (Join-Path $script:TickHome 'tick-ok.marker') | Should -BeTrue
        # The tick ran BEFORE the gesture. The interpolating RECREATE line is
        # logged in the early guard section (pre-drain), so the anchor is the
        # LAST RECREATE line — on a successful recreate that is always a
        # post-gesture line (compose output at :648 or the deployed-image
        # attestation), never the pre-drain guard one.
        $log.IndexOf('FAILOVER-TICK ok') | Should -BeLessThan $log.LastIndexOf('RECREATE (')
    }

    It 'a collector exit 1 (NOT MEASURED / held watermark) is swallowed — drain proceeds, normal OUTCOME' {
        Reset-DrainFixture
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'ps_out.txt'), 'claudish-proxy running', (New-Object System.Text.ASCIIEncoding))
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'inspect_out.txt'), "PATH=/usr/bin`n", (New-Object System.Text.ASCIIEncoding))
        Write-TickFreshState
        $r = Invoke-ClaudishDrainedRestart -Reason 'tick-exit1' -Url 'http://127.0.0.1:1' -Recreate -EnvFile $script:TickEnv `
            -FreezeClaudishHome $script:TickHome `
            -FailoverTickCollectorPath (Join-Path $tickDir 'tick-exit1.ps1') -FailoverTickTimeoutSec 30
        $r | Should -BeTrue
        $log = Get-DrainLogText
        $log | Should -Match 'FAILOVER-TICK collector exit 1'
        $log | Should -Match 'swallowed, drain proceeds'
        $log | Should -Match 'OUTCOME success'
    }

    It 'a WEDGED collector is killed at the bound — drain completes within it, normal OUTCOME' {
        Reset-DrainFixture
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'ps_out.txt'), 'claudish-proxy running', (New-Object System.Text.ASCIIEncoding))
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'inspect_out.txt'), "PATH=/usr/bin`n", (New-Object System.Text.ASCIIEncoding))
        # #1689 -- the bound is read off the FIXTURE's own clock, never off a
        # stopwatch around the run. The stopwatch (28.5-32.2 s measured against
        # a 30 s ceiling) priced the machine's load, not the bound: it went
        # red once under full-suite load. The fixture writes `started` (pid
        # and start time), then a marker 10 s into its own clock. Asked for
        # 5 s, the drain must leave exactly the first line.
        $startedFile = Join-Path $script:TickHome 'tick-hang.started'
        $alive10File = Join-Path $script:TickHome 'tick-hang.alive10'
        Remove-Item -LiteralPath $startedFile, $alive10File -Force -ErrorAction SilentlyContinue
        Write-TickFreshState
        $r = Invoke-ClaudishDrainedRestart -Reason 'tick-hang' -Url 'http://127.0.0.1:1' -Recreate -EnvFile $script:TickEnv `
            -FreezeClaudishHome $script:TickHome `
            -FailoverTickCollectorPath (Join-Path $tickDir 'tick-hang.ps1') -FailoverTickTimeoutSec 5
        $r | Should -BeTrue
        $log = Get-DrainLogText
        $log | Should -Match ([regex]::Escape('FAILOVER-TICK killed after 5s bound'))
        $log | Should -Match 'OUTCOME success'
        # (a) The fixture ran at all. Without its first line this pin proves
        # nothing (the collector was killed before it could start): an
        # inconclusive pin is a failure, never a pass.
        Test-Path -LiteralPath $startedFile | Should -BeTrue -Because 'the wedged fixture never wrote its first line: it was killed before it started, the pin is inconclusive'
        $parts = ((Get-Content -LiteralPath $startedFile -Raw).Trim()) -split '\|'
        $fixturePid = [int]$parts[0]
        $fixtureStart = [long]$parts[1]
        # (b) The recorded PROCESS is dead. The start time is compared too, so
        # a reused pid is not mistaken for the fixture, and a process this
        # host still lists is asked whether it has exited (measured 13/12: a
        # killed child is no longer listed 500 ms later, handle held or not).
        $deadline = [DateTime]::UtcNow.AddSeconds(5)
        do {
            $alive = $false
            $proc = Get-Process -Id $fixturePid -ErrorAction SilentlyContinue
            if ($proc) {
                try {
                    if ($proc.StartTime.Ticks -eq $fixtureStart -and -not $proc.HasExited) { $alive = $true }
                } catch { $alive = $false }
            }
            if (-not $alive) { break }
            Start-Sleep -Milliseconds 100
        } while ([DateTime]::UtcNow -lt $deadline)
        $alive | Should -BeFalse -Because 'the wedged collector process outlived the drain: nothing killed it at the bound'
        # (c) Dead inside its own first 10 s, twice the bound. A marker here
        # means the wait outlasted the bound (bound read late, or a default)
        # or that the collector was never killed at all.
        Test-Path -LiteralPath $alive10File | Should -BeFalse -Because 'the fixture was still alive 10 s into its own clock: the wait outlasted the 5 s bound'
    }

    It 'a THROWING launch (Start-Process fails) is swallowed — drain success, OUTCOME success, labeled tick failure' {
        # Review 09/10 (c6070969008): a Start-Process that throws escaped the
        # tick entirely and reached the wrapper as OUTCOME exception — a
        # collector failure BLOCKED the drain, the exact coupling #368 exists
        # to prevent. The three swallowed shapes (absent collector, exit != 0,
        # timeout) only cover a launch that SUCCEEDED. The mock is scoped to
        # the tick's own launch: this e2e path calls Start-Process exactly
        # once (the detach launcher at :1016 is a different entry branch).
        Reset-DrainFixture
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'ps_out.txt'), 'claudish-proxy running', (New-Object System.Text.ASCIIEncoding))
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'inspect_out.txt'), "PATH=/usr/bin`n", (New-Object System.Text.ASCIIEncoding))
        Mock Start-Process { throw [System.ComponentModel.Win32Exception]::new(2, 'mocked launch failure') } `
            -ParameterFilter { "$FilePath" -eq 'powershell.exe' }
        Write-TickFreshState
        $r = Invoke-ClaudishDrainedRestart -Reason 'tick-throw' -Url 'http://127.0.0.1:1' -Recreate -EnvFile $script:TickEnv `
            -FreezeClaudishHome $script:TickHome `
            -FailoverTickCollectorPath (Join-Path $tickDir 'tick-ok.ps1') -FailoverTickTimeoutSec 30
        $r | Should -BeTrue
        $log = Get-DrainLogText
        $log | Should -Match ([regex]::Escape('FAILOVER-TICK failed (Win32Exception'))
        $log | Should -Match 'swallowed, drain proceeds'
        $log | Should -Match 'OUTCOME success'
        $log | Should -Not -Match 'OUTCOME exception'
    }

    It 'a stale tick capture is pruned at launch, an in-window one survives (R2 retention)' {
        # R2 (file 09/10): the tick writes a capture pair per run and nothing
        # pruned them — two files per drain run, unbounded. The fix mirrors the
        # detach launcher's 7-day rule; this pin holds both halves so a mutation
        # that drops the cleanup (or one that over-prunes) is caught.
        Reset-DrainFixture
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'ps_out.txt'), 'claudish-proxy running', (New-Object System.Text.ASCIIEncoding))
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'inspect_out.txt'), "PATH=/usr/bin`n", (New-Object System.Text.ASCIIEncoding))
        $staleOut = Join-Path $script:TickHome 'drain-failover-tick-20200101-000000.out.log'
        $staleErr = Join-Path $script:TickHome 'drain-failover-tick-20200101-000000.err.log'
        $freshOut = Join-Path $script:TickHome 'drain-failover-tick-20261009-000000.out.log'
        foreach ($f in @($staleOut, $staleErr, $freshOut)) {
            [System.IO.File]::WriteAllText($f, 'capture', (New-Object System.Text.ASCIIEncoding))
        }
        (Get-Item -LiteralPath $staleOut).LastWriteTime = (Get-Date).AddDays(-30)
        (Get-Item -LiteralPath $staleErr).LastWriteTime = (Get-Date).AddDays(-30)
        Write-TickFreshState
        $r = Invoke-ClaudishDrainedRestart -Reason 'tick-retention' -Url 'http://127.0.0.1:1' -Recreate -EnvFile $script:TickEnv `
            -FreezeClaudishHome $script:TickHome `
            -FailoverTickCollectorPath (Join-Path $tickDir 'tick-ok.ps1') -FailoverTickTimeoutSec 30
        $r | Should -BeTrue
        # BOTH members of the stale pair are gone; the in-window file is untouched.
        Test-Path -LiteralPath $staleOut | Should -BeFalse
        Test-Path -LiteralPath $staleErr | Should -BeFalse
        Test-Path -LiteralPath $freshOut | Should -BeTrue
        # The pruning must not disturb the tick itself.
        $log = Get-DrainLogText
        $log | Should -Match 'FAILOVER-TICK ok'
        $log | Should -Match 'OUTCOME success'
    }

    It 'the DERIVED probe address reaches the collector — #422, never the hardcoded :3000' {
        # #422: the tick used to launch the collector with no -HealthUrl, so it
        # fell back to its own :3000 default on the one call path that already
        # knows the derived port. On a machine whose host port is not 3000 that
        # probe fails, the collector overwrites instanceId with '', and
        # InstanceChanged is disarmed for the very tick spanning the gesture.
        # The fixture records the bound -HealthUrl, so dropping the forwarding
        # (or reverting to the default) turns this red.
        Reset-DrainFixture
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'ps_out.txt'), 'claudish-proxy running', (New-Object System.Text.ASCIIEncoding))
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'inspect_out.txt'), "PATH=/usr/bin`n", (New-Object System.Text.ASCIIEncoding))
        Write-TickFreshState
        $r = Invoke-ClaudishDrainedRestart -Reason 'tick-healthurl' -Url 'http://127.0.0.1:19191' -Recreate -EnvFile $script:TickEnv `
            -FreezeClaudishHome $script:TickHome `
            -FailoverTickCollectorPath (Join-Path $tickDir 'tick-ok.ps1') -FailoverTickTimeoutSec 30
        $r | Should -BeTrue
        Get-DrainLogText | Should -Match 'FAILOVER-TICK ok'
        $recorded = Get-Content -LiteralPath (Join-Path $script:TickHome 'tick-ok.healthurl') -Raw
        $recorded.Trim() | Should -Be 'http://127.0.0.1:19191/health'
    }

    It 'a DERIVED localhost URL is normalized to 127.0.0.1 — #422 CR: the REAL :3000 no-op' {
        # #422 CR (ai-01): the collector's own default is
        # http://127.0.0.1:3000/health — NOT http://localhost:3000/health.
        # $Url derives as "http://localhost:$port" (the door list's first
        # host when no base-url.txt exists), so
        # forwarding it verbatim CHANGES the probe host on every :3000 seat,
        # and under PS 5.1 localhost may resolve ::1 first (the wslrelay
        # wedge shape: [::1] listens but is wedged while 127.0.0.1 serves) —
        # the very failure #422 fixes, reintroduced on the exempt port. This
        # test takes the DERIVED shape itself (localhost:3000) and asserts the
        # collector sees the 127.0.0.1 host; removing the -replace at the call
        # site turns it red. The It above pins the other half: an explicit
        # non-localhost -Url must pass through unchanged.
        Reset-DrainFixture
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'ps_out.txt'), 'claudish-proxy running', (New-Object System.Text.ASCIIEncoding))
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'inspect_out.txt'), "PATH=/usr/bin`n", (New-Object System.Text.ASCIIEncoding))
        Write-TickFreshState
        $r = Invoke-ClaudishDrainedRestart -Reason 'tick-healthurl-loopback' -Url 'http://localhost:3000' -Recreate -EnvFile $script:TickEnv `
            -FreezeClaudishHome $script:TickHome `
            -FailoverTickCollectorPath (Join-Path $tickDir 'tick-ok.ps1') -FailoverTickTimeoutSec 30
        $r | Should -BeTrue
        Get-DrainLogText | Should -Match 'FAILOVER-TICK ok'
        $recorded = Get-Content -LiteralPath (Join-Path $script:TickHome 'tick-ok.healthurl') -Raw
        $recorded.Trim() | Should -Be 'http://127.0.0.1:3000/health'
    }
}

Describe 'Invoke-ClaudishDrainedRestart — compose stderr and deployed-image attestation (#257)' {
    It 'compose stderr under EAP Stop completes with OUTCOME success — no terminating RemoteException' {
        Reset-DrainFixture
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'ps_out.txt'), "claudish-proxy running", (New-Object System.Text.ASCIIEncoding))
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'compose_stderr.txt'), "level=warning msg=a line compose writes to stderr", (New-Object System.Text.ASCIIEncoding))

        # Hub, twice on 2026-09-25: with EAP 'Stop' in scope, PS 5.1 turns the
        # 2>&1-redirected compose stderr into a terminating RemoteException
        # after a successful recreate — OUTCOME exception, /health attestation
        # lost. EAP here is the caller's scope, exactly as in production.
        $ErrorActionPreference = 'Stop'
        $r = Invoke-ClaudishDrainedRestart -Reason 'eap-stop' -Url 'http://127.0.0.1:1' -Recreate -EnvFile $script:EnvFile
        $r | Should -BeTrue
        $log = Get-DrainLogText
        $log | Should -Match 'OUTCOME success'
        $log | Should -Not -Match 'OUTCOME exception'
        $log | Should -Match 'level=warning'   # logged as data, not swallowed
    }

    It 'the RECREATE log names the deployed image and its build timestamp' {
        Reset-DrainFixture
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'ps_out.txt'), "claudish-proxy running", (New-Object System.Text.ASCIIEncoding))
        # #1395 — `docker inspect --format {{.Image}}` now answers from its own
        # fixture (the image guard reads the same value), and the candidate
        # side answers the SAME id: the guard must see "unchanged" and let the
        # recreate through, so the attestation below is reached.
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'inspect_image_out.txt'), "sha256:aaaabbbbccccdddd000011112222333344445555666677778888999aaabbbcccdd", (New-Object System.Text.ASCIIEncoding))
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'image_id_out.txt'), "sha256:aaaabbbbccccdddd000011112222333344445555666677778888999aaabbbcccdd", (New-Object System.Text.ASCIIEncoding))
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'image_out.txt'), "2026-09-24T22:47:44.000000000Z", (New-Object System.Text.ASCIIEncoding))

        $r = Invoke-ClaudishDrainedRestart -Reason 'image-log' -Url 'http://127.0.0.1:1' -Recreate -EnvFile $script:EnvFile
        $r | Should -BeTrue
        (Get-DrainLogText) | Should -Match 'deployed image aaaabbbbcccc created 2026-09-24T22:47:44'
    }

    It 'never reads $LASTEXITCODE right after piping docker into Select-Object -First' {
        # Hub, 2026-09-25: under 5.1, `docker inspect … | Select-Object -First 1`
        # stops the pipeline early and kills the process, so $LASTEXITCODE reads
        # -1 (measured live: original -1, capture-then-select 0; pwsh 7 reports 0
        # for both). The exit-code guard therefore dropped the attestation on
        # every recreate. A .cmd shim exits before PS reads its line and cannot
        # reproduce the kill (a slow-shim variant passed on the mutant), so the
        # pin is structural. Mutation-proven: restoring the original two lines
        # makes this fail on them.
        $lines = Get-Content -LiteralPath $script:DrainScript
        $offenders = @()
        for ($i = 0; $i -lt $lines.Count; $i++) {
            if ($lines[$i] -match 'docker\b.*\|\s*Select-Object\s+-First') {
                $next = ($lines[($i + 1)..([Math]::Min($i + 2, $lines.Count - 1))] -join "`n")
                if ($next -match '\$LASTEXITCODE') { $offenders += "line $($i + 1): $($lines[$i].Trim())" }
            }
        }
        $offenders | Should -BeNullOrEmpty
    }
}

Describe 'Invoke-ClaudishDrainedRestart — admission freeze around the gesture (#306)' {
    # Review 03/10: the FREEZE window line must attest what the PROXY saw, not
    # what the drain wrote. A tiny HttpListener job stands in for the proxy's
    # /health and answers whatever admissionFreeze the case needs — the same
    # JSON shape proxy-server now publishes. The helpers live in BeforeAll, not
    # in the Describe body: Pester runs that body at DISCOVERY and a function
    # declared there is gone by the time an It runs (engine.Tests documents the
    # same trap).
    BeforeAll {
        # #351 — the fixture used to bind a FIXED port (19937) and treat "any
        # 200 on /health" as readiness. Two consequences: a listener could
        # outlive its job (measured after a #344 review run — 19937 still
        # served a healthy body after Stop-Job/Remove-Job), and that stale
        # server then satisfied the NEXT fixture's readiness probe, so a
        # NO-CONSENT case read the PREVIOUS run's admissionFreeze body. Three
        # structural answers, none of which has to trust Stop-Job's timing:
        #   1. an EPHEMERAL port per fixture — two fixtures cannot collide;
        #   2. a per-instance NONCE echoed in every /health body, awaited by
        #      the readiness probe — a foreign 200 can never pass for ours;
        #   3. a COOPERATIVE stop through the listener ITSELF: the job blocks
        #      in GetContext — measured, the Begin/End variant NEVER serves in
        #      PowerShell (the async wait times out under 5.1 AND 7.x while
        #      the socket never answers) — so the stop is one more request the
        #      job answers (`/__stop`), after which ITS OWN finally runs
        #      ($l.Stop()/$l.Close()) and frees the socket; the teardown then
        #      ASSERTS the port is free before returning.
        function Get-FreeLoopbackPort {
            # Bind :0, read the assignment, release — the standard way to get a
            # port nobody holds at this instant.
            $probe = [System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::Loopback, 0)
            $probe.Start()
            $port = ([System.Net.IPEndPoint]$probe.LocalEndpoint).Port
            $probe.Stop()
            return $port
        }

        function Wait-FakeProxyHealth {
            # Readiness that proves it reached ITS OWN server: a 200 is not
            # enough, the body must echo this instance's nonce (#351).
            param([string]$Url, [string]$Nonce, [int]$TimeoutSec = 10)
            $deadline = (Get-Date).AddSeconds($TimeoutSec)
            while ((Get-Date) -lt $deadline) {
                try {
                    $resp = Invoke-WebRequest -Uri "$Url/health" -TimeoutSec 2 -UseBasicParsing
                    # The nonce is guid 'N' format (hex only) — no regex escaping.
                    if ("$($resp.Content)" -match $Nonce) { return $true }
                } catch { }
                Start-Sleep -Milliseconds 200
            }
            throw "fake proxy /health on $Url did not answer with nonce $Nonce within ${TimeoutSec}s (#351)"
        }

        function Assert-PortClosed {
            # The next fixture's whole problem is this port being free; check
            # that exact condition instead of trusting the teardown sequence.
            param([int]$Port, [int]$TimeoutSec = 5)
            $deadline = (Get-Date).AddSeconds($TimeoutSec)
            while ((Get-Date) -lt $deadline) {
                $open = $false
                try {
                    $t = [System.Net.Sockets.TcpClient]::new()
                    $t.Connect('127.0.0.1', $Port)
                    $t.Close()
                    $open = $true
                } catch { $open = $false }
                if (-not $open) { return }
                Start-Sleep -Milliseconds 200
            }
            throw "port $Port still answers ${TimeoutSec}s after fixture teardown — the next fixture would read a stale server (#351)"
        }

        function New-FakeProxyHealth {
            # AdmissionFreeze 'omit' serves the /health of a PRE-#306 image:
            # JSON answers, but no admissionFreeze field at all — the shape the
            # first freeze-capable -Recreate probes on every machine (review D3).
            param([string]$AdmissionFreeze)
            # The discovered port can be taken between release and the job's
            # bind (a small race, and this machine runs other lanes' monitors):
            # retry with a fresh port rather than reporting an environment race
            # as a suite failure. The nonce probe is what makes each retry safe
            # — a stale or foreign listener can never answer OUR nonce.
            $attempts = 3
            for ($attempt = 1; $attempt -le $attempts; $attempt++) {
                $port = Get-FreeLoopbackPort
                $nonce = [guid]::NewGuid().ToString('N')
                $url = "http://127.0.0.1:$port"
                $job = Start-Job -ScriptBlock {
                    param($state, $port, $nonce)
                    $l = [System.Net.HttpListener]::new()
                    $l.Prefixes.Add("http://127.0.0.1:$port/")
                    try {
                        $l.Start()
                    } catch {
                        Write-Output ("BIND-ERR: " + $_.Exception.Message)
                        return
                    }
                    try {
                        while ($true) {
                            # Blocking GetContext on purpose: the Begin/End form
                            # never serves here (measured under 5.1 and 7.x).
                            $ctx = $l.GetContext()
                            $isStop = ($ctx.Request.Url.AbsolutePath -eq '/__stop')
                            $body = if ($isStop) {
                                '{"stopping":true}'
                            } elseif ($state -eq 'omit') {
                                '{"status":"ok","activeStreams":0,"nonce":"' + $nonce + '"}'
                            } else {
                                '{"status":"ok","activeStreams":0,"admissionFreeze":"' + $state + '","nonce":"' + $nonce + '"}'
                            }
                            $buf = [System.Text.Encoding]::UTF8.GetBytes($body)
                            $ctx.Response.ContentType = 'application/json'
                            $ctx.Response.ContentLength64 = $buf.Length
                            $ctx.Response.OutputStream.Write($buf, 0, $buf.Length)
                            $ctx.Response.Close()
                            if ($isStop) { break }
                        }
                    } catch { } finally { try { $l.Stop(); $l.Close() } catch { } }
                } -ArgumentList $AdmissionFreeze, $port, $nonce
                try {
                    $null = Wait-FakeProxyHealth -Url $url -Nonce $nonce -TimeoutSec 10
                    return [pscustomobject]@{ Job = $job; Port = $port; Url = $url; Nonce = $nonce }
                } catch {
                    # Carry the job's own verdict into the failure: "no nonce"
                    # alone cannot distinguish a taken port from a dead job.
                    $jobSaid = @(Receive-Job -Job $job -ErrorAction SilentlyContinue 2>&1) -join ' | '
                    $state = $job.State
                    Stop-Job -Job $job -ErrorAction SilentlyContinue
                    Remove-Job -Job $job -Force -ErrorAction SilentlyContinue
                    if ($attempt -eq $attempts) {
                        throw "fake proxy /health on port $port did not answer with its nonce after $attempts attempts (job state=$state; job said: $jobSaid) (#351)"
                    }
                }
            }
        }

        function Remove-FakeProxyHealth($fake) {
            # Cooperative stop FIRST, through the listener itself: the job
            # answers /__stop, breaks out and runs its own finally. Stop-Job is
            # only the belt for a job that ignored it — never the primary
            # mechanism (#344 review measured Stop-Job returning while the
            # listener still answered).
            try { $null = Invoke-WebRequest -Uri "$($fake.Url)/__stop" -TimeoutSec 3 -UseBasicParsing } catch { }
            $null = Wait-Job -Job $fake.Job -Timeout 5
            Stop-Job -Job $fake.Job -ErrorAction SilentlyContinue
            Remove-Job -Job $fake.Job -Force -ErrorAction SilentlyContinue
            Assert-PortClosed -Port $fake.Port
        }
    }

    It 'with consent + proxy CONFIRMS (admissionFreeze=flag): armed line + window line + flag cleared' {
        Reset-DrainFixture
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'ps_out.txt'), "claudish-proxy running", [System.Text.Encoding]::ASCII)
        $freezeHome = Join-Path $TestDrive 'freeze-home'
        New-Item -ItemType Directory -Path $freezeHome -Force | Out-Null
        [System.IO.File]::WriteAllText((Join-Path $freezeHome 'drain-freeze.enabled'), 'enabled', (New-Object System.Text.UTF8Encoding($false)))
        $fake = New-FakeProxyHealth -AdmissionFreeze 'flag'
        try {
            $r = Invoke-ClaudishDrainedRestart -Reason 'freeze-ok' -Url $fake.Url -FreezeClaudishHome $freezeHome
            $r | Should -BeTrue
            Test-Path -LiteralPath (Join-Path $freezeHome 'drain-freeze') | Should -BeFalse
            $log = Get-DrainLogText
            $log | Should -Match 'FREEZE armed — proxy confirms'
            $log | Should -Match 'FREEZE \(freeze-ok\): admissions frozen .+ — flag cleared'
        } finally { Remove-FakeProxyHealth $fake }
    }

    It 'with consent but proxy reports NO-CONSENT (mount mismatch): NOT HONORED, no window line, gesture proceeds' {
        Reset-DrainFixture
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'ps_out.txt'), "claudish-proxy running", [System.Text.Encoding]::ASCII)
        $freezeHome = Join-Path $TestDrive 'mismatch-home'
        New-Item -ItemType Directory -Path $freezeHome -Force | Out-Null
        [System.IO.File]::WriteAllText((Join-Path $freezeHome 'drain-freeze.enabled'), 'enabled', (New-Object System.Text.UTF8Encoding($false)))
        $fake = New-FakeProxyHealth -AdmissionFreeze 'no-consent'
        try {
            $r = Invoke-ClaudishDrainedRestart -Reason 'freeze-mismatch' -Url $fake.Url -FreezeClaudishHome $freezeHome
            $r | Should -BeTrue
            Test-Path -LiteralPath (Join-Path $freezeHome 'drain-freeze') | Should -BeFalse
            $log = Get-DrainLogText
            $log | Should -Match 'FREEZE NOT HONORED \(proxy=no-consent\) — drain home and container mount differ\?'
            # The window line is reserved for a freeze the proxy confirmed —
            # the exact false-attestation the review rejected.
            $log | Should -Not -Match 'admissions frozen'
            $log | Should -Match 'OUTCOME success'
        } finally { Remove-FakeProxyHealth $fake }
    }

    It 'with consent but NO proxy answering (dead URL): NOT HONORED (no-signal), no window line' {
        Reset-DrainFixture
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'ps_out.txt'), "claudish-proxy running", [System.Text.Encoding]::ASCII)
        $freezeHome = Join-Path $TestDrive 'deaf-home'
        New-Item -ItemType Directory -Path $freezeHome -Force | Out-Null
        [System.IO.File]::WriteAllText((Join-Path $freezeHome 'drain-freeze.enabled'), 'enabled', (New-Object System.Text.UTF8Encoding($false)))

        $r = Invoke-ClaudishDrainedRestart -Reason 'freeze-deaf' -Url 'http://127.0.0.1:1' -FreezeClaudishHome $freezeHome
        $r | Should -BeTrue
        Test-Path -LiteralPath (Join-Path $freezeHome 'drain-freeze') | Should -BeFalse
        $log = Get-DrainLogText
        $log | Should -Match 'FREEZE NOT HONORED \(proxy=no-signal\)'
        $log | Should -Not -Match 'admissions frozen'
    }

    It 'proxy ANSWERS but carries no admissionFreeze field (pre-#306 image, first deploy): NOT HONORED (absent), no window line (review D3)' {
        Reset-DrainFixture
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'ps_out.txt'), "claudish-proxy running", [System.Text.Encoding]::ASCII)
        $freezeHome = Join-Path $TestDrive 'absent-home'
        New-Item -ItemType Directory -Path $freezeHome -Force | Out-Null
        [System.IO.File]::WriteAllText((Join-Path $freezeHome 'drain-freeze.enabled'), 'enabled', (New-Object System.Text.UTF8Encoding($false)))
        $fake = New-FakeProxyHealth -AdmissionFreeze 'omit'
        try {
            # The shape every machine meets exactly once: the -Recreate that
            # deploys #306 probes the container it is about to replace —
            # pre-#306 by definition, so /health answers WITHOUT the field.
            # Reading that absence as "flag" (mutation D3) would re-arm the
            # false attestation on the very first run an operator reads.
            $r = Invoke-ClaudishDrainedRestart -Reason 'freeze-absent' -Url $fake.Url -FreezeClaudishHome $freezeHome
            $r | Should -BeTrue
            Test-Path -LiteralPath (Join-Path $freezeHome 'drain-freeze') | Should -BeFalse
            $log = Get-DrainLogText
            $log | Should -Match 'FREEZE NOT HONORED \(proxy=absent\) — proxy predates #306 — freeze takes effect on the NEXT deploy'
            $log | Should -Not -Match 'FREEZE armed'
            $log | Should -Not -Match 'admissions frozen'
            $log | Should -Match 'OUTCOME success'
        } finally { Remove-FakeProxyHealth $fake }
    }

    It '#351: teardown ASSERTS the port is free — a still-open port makes it throw (mutation target: drop Assert-PortClosed)' {
        # Poisoned on purpose: a rogue listener holds the port, so the
        # teardown's contract is violated. Without Assert-PortClosed the
        # function returns silently and the next fixture would read the rogue
        # server — the exact #351 mechanism, caught here instead of one suite
        # run later.
        $rogue = [System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::Loopback, 0)
        $rogue.Start()
        $port = ([System.Net.IPEndPoint]$rogue.LocalEndpoint).Port
        $dead = Start-Job -ScriptBlock { }
        $null = Wait-Job -Job $dead -Timeout 5
        try {
            $poisoned = [pscustomobject]@{ Job = $dead; Port = $port; Url = "http://127.0.0.1:$port" }
            { Remove-FakeProxyHealth $poisoned } | Should -Throw '*still answers*'
        } finally {
            $rogue.Stop()
            Remove-Job -Job $dead -Force -ErrorAction SilentlyContinue
        }
    }

    It '#351: readiness refuses a foreign server answering 200 without OUR nonce (mutation target: drop the nonce check)' {
        # The foreign server answers 200 on /health with a proxy-shaped body
        # carrying someone else's nonce. The pre-#351 probe ("any 200 is up")
        # accepted it — which is how a NO-CONSENT case read the PREVIOUS
        # fixture's admissionFreeze body.
        $port = Get-FreeLoopbackPort
        $rogue = Start-Job -ScriptBlock {
            param($port)
            $l = [System.Net.HttpListener]::new()
            $l.Prefixes.Add("http://127.0.0.1:$port/")
            $l.Start()
            try {
                $ctx = $l.GetContext()
                $buf = [System.Text.Encoding]::UTF8.GetBytes('{"status":"ok","activeStreams":0,"nonce":"someone-elses"}')
                $ctx.Response.ContentType = 'application/json'
                $ctx.Response.ContentLength64 = $buf.Length
                $ctx.Response.OutputStream.Write($buf, 0, $buf.Length)
                $ctx.Response.Close()
            } catch { } finally { try { $l.Stop(); $l.Close() } catch { } }
        } -ArgumentList $port
        try {
            { Wait-FakeProxyHealth -Url "http://127.0.0.1:$port" -Nonce 'my-own-nonce' -TimeoutSec 2 } | Should -Throw '*did not answer with nonce*'
        } finally {
            Stop-Job -Job $rogue -ErrorAction SilentlyContinue
            Remove-Job -Job $rogue -Force -ErrorAction SilentlyContinue
        }
    }

    It 'without consent (the default everywhere): no flag, no FREEZE line, restart unaffected' {
        Reset-DrainFixture
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'ps_out.txt'), "claudish-proxy running", [System.Text.Encoding]::ASCII)
        $freezeHome = Join-Path $TestDrive 'noconsent-home'
        New-Item -ItemType Directory -Path $freezeHome -Force | Out-Null

        # Reason deliberately avoids the word "freeze": -Match is
        # case-insensitive, so a reason carrying it would self-match the
        # negative assertion below.
        $r = Invoke-ClaudishDrainedRestart -Reason 'plain-noconsent' -Url 'http://127.0.0.1:1' -FreezeClaudishHome $freezeHome
        $r | Should -BeTrue
        Test-Path -LiteralPath (Join-Path $freezeHome 'drain-freeze') | Should -BeFalse
        $log = Get-DrainLogText
        $log | Should -Not -Match 'admissions frozen'
        $log | Should -Not -Match 'FREEZE armed'
        $log | Should -Not -Match 'FREEZE NOT HONORED'
        $log | Should -Match 'OUTCOME success'
    }
}

# #1689 -- LAST in the file, on purpose: the pin writes one line into the
# sandbox log and no test of this file may inherit it. Each drain test file
# is its own process on CI, so "this file keeps the sandbox" is a test in
# the file (CLAUDE.md: dot-sourcing claudish-drain.ps1 clobbers
# $ClaudishHome, a sandboxed test must assert on the log path too).
Describe 'the sandbox of this file (#1689)' {
    It 'the drain log resolves to the sandbox and docker to the shim' {
        Assert-DrainSandbox
    }
}
