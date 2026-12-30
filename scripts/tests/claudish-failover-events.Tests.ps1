<#
    Pester 5/6 suite for the failover-events collector (jsboige/claudish#347).

    Run:  bun run test:scripts        (pwsh 7)
          bun run test:scripts:win51  (Windows PowerShell 5.1 — what the task runs)

    WHY THIS EXISTS
    ---------------
    The hub's [Failover] markers (ARMED / DISARMED / walled / DWELL / CLOSED)
    die with the next recreate — docker log and process memory both. The
    collector persists them; these pins prove it can SEE them before its
    silence can mean anything, and prove the two properties that make the file
    trustworthy:

      - ALLOWLIST (the #192 lesson, applied BEFORE an incident this time): a
        docker-logs window contains request lines, body previews and
        Authorization-looking strings — none of it may ever reach the file;
      - WATERMARK HELD on a failed invocation (AC3): a collector that advances
        over a window it did not read silently writes off the unread range.

    The allowlist and watermark logic live as pure functions in
    scripts/lib/claudish-engine.psm1; the glue (docker call, state file,
    rotation) is failover-events-collect.ps1, guarded below by an AST walk
    with a positive control — collecting is not acting (#173).
#>

BeforeAll {
    $script:ModulePath = Join-Path $PSScriptRoot '..\lib\claudish-engine.psm1'
    Import-Module $script:ModulePath -Force
    $script:ScriptsRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path

    # Real shapes. The [Failover] lines are the hub's own markers (CLAUDE.md
    # failover section spells them); the nano timestamps are what
    # `docker logs --timestamps` prefixes.
    $script:FailoverArmed = '2026-10-05T19:20:31.123456789Z [Failover] ARMED bucket glm-coding (sonnet nominal) ttl=10min'
    $script:FailoverDwell = '2026-10-05T19:21:02.987654321Z [Failover] DWELL sonnet session 8f2c…9a yielded — nominal recovered 74s ago'
    $script:RequestLine   = '2026-10-05T19:20:32.000000000Z [Request] pid=1 reqN=4188 model=glm-5.3 msgs=12 bytes=45678 ttft=812ms'
    $script:BodyPreview   = '2026-10-05T19:20:33.000000000Z [msg:0] "…user asks about D:\dev\claudish routing…"'
    $script:AuthLooking   = '2026-10-05T19:20:34.000000000Z authorization: Bearer sk-ant-api03-EXAMPLENOTAREALKEY0000000000000000'
    $script:DockerOwnErr  = 'Error response from daemon: No such container: claudish-proxy'

    # #1619 a: the suite's OWN reading of a process's I/O priority - a second
    # P/Invoke, sharing no code with the module under test (the verifier is
    # not the producer). The module pins compare against it; the end-to-end
    # pins use it to start the collector at I/O Low, the state the scheduled
    # task gives it. C# 5: the 5.1 lane compiles this with the Framework
    # compiler.
    if (-not ('FeIoOracle' -as [type])) {
        Add-Type -ErrorAction Stop -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class FeIoOracle {
    [DllImport("kernel32.dll")] private static extern IntPtr GetCurrentProcess();
    [DllImport("ntdll.dll")] private static extern int NtQueryInformationProcess(IntPtr h, int cls, out int info, int len, out int retLen);
    [DllImport("ntdll.dll")] private static extern int NtSetInformationProcess(IntPtr h, int cls, ref int info, int len);
    public static int Get() { int v; int rl; int s = NtQueryInformationProcess(GetCurrentProcess(), 0x21, out v, 4, out rl); if (s != 0) { throw new InvalidOperationException("NtQueryInformationProcess refused 0x" + s.ToString("X8")); } return v; }
    public static int Set(int priority) { return NtSetInformationProcess(GetCurrentProcess(), 0x21, ref priority, 4); }
}
'@
    }

    # #1775: the e2e block's stale-scratch sweep lives here so its pins can
    # call it. Each scratch is `.tmp\pester-failover-events-<PID>`, named after
    # the run that made it. Rules, each pinned below:
    #   - a LIVE owner's scratch (its PID still exists) is left alone -- a
    #     concurrent run of this file keeps its directory;
    #   - the removal is -Recurse -Force -Confirm:$false, so it can never ASK
    #     (a hidden runner with no console hung 33 min on the prompt, 16/12);
    #   - a directory that still cannot be emptied is left alone, its NAME is
    #     returned, and the call returns (the caller warns);
    #   - ONLY `pester-failover-events-<PID>` is a scratch. The filter is a
    #     wildcard and admits more; an entry the runner could not have named
    #     is refused -- left alone, its name returned, never recursed into.
    #     Measured on the first cut of #1778 (2ddddab4): a directory that only
    #     the wildcard admitted was removed recursively, and a name whose
    #     number does not fit a PID made the sweep THROW (coordinator review);
    #   - a reparse point is refused the same way: a junction, a symlink or a
    #     mount point is not a directory of this runner, whatever its name.
    #     Measured on 2ddddab4: the link was removed on both interpreters (the
    #     target's file survived on this seat, 17/12).
    function Remove-FeStaleScratch {
        param([string]$TmpRoot, [string]$OwnName)
        $left = New-Object System.Collections.ArrayList
        foreach ($dir in @(Get-ChildItem -LiteralPath $TmpRoot -Filter 'pester-failover-events-*' -Directory -ErrorAction SilentlyContinue)) {
            if ($dir.Name -eq $OwnName) { continue }
            # A reparse point is never a directory of this runner: refused before
            # anything looks at its name, so no removal is aimed at where it points.
            if (($dir.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) { [void]$left.Add($dir.Name); continue }
            # The owner is the PID the runner printed: digits, no leading zero, no
            # sign, within Int32. Anything else is not a scratch -- `$owner` must not
            # fall back to 0, the value that let a foreign directory through.
            $owner = 0
            if (-not ($dir.Name -cmatch '^pester-failover-events-([1-9][0-9]*)$' -and [int]::TryParse($Matches[1], [ref]$owner))) { [void]$left.Add($dir.Name); continue }
            if (@(Get-Process -Id $owner -ErrorAction SilentlyContinue).Count -gt 0) { continue }
            try { Remove-Item -LiteralPath $dir.FullName -Recurse -Force -Confirm:$false -ErrorAction Stop } catch { }
            if (Test-Path -LiteralPath $dir.FullName) { [void]$left.Add($dir.Name) }
        }
        return @($left)
    }

    # A PRESERVED fixture root for the sweep's pins: under the repo's gitignored
    # `.tmp/`, one per running test process, never the real scratch corpus
    # (`.tmp\pester-failover-events-*`). Every entry a pin sweeps is built by
    # the pin, in a root of its own, and the entries outlive the run as the
    # proof. Out of Pester's TestDrive on purpose: its teardown removes the
    # drive recursively, and a junction fixture must not sit in a tree
    # something else recurses through.
    function New-FeSweepFixtureRoot {
        param([string]$Case)
        $repo = Split-Path -Parent $script:ScriptsRoot
        $root = Join-Path $repo ('.tmp\pester-sweep-fixtures-{0}\{1}' -f $PID, $Case)
        New-Item -ItemType Directory -Path $root -Force | Out-Null
        return $root
    }
}

Describe 'stale-scratch sweep of the e2e block (#1775)' {
    # The e2e block's BeforeAll sweeps `.tmp\pester-failover-events-*` left by
    # earlier runs, each scratch named after the run that made it
    # (`pester-failover-events-<PID>`). Until #1775 it called Remove-Item on
    # the directory with neither -Recurse nor -Confirm:$false: a directory
    # that still held a file (a live collector's redirected output, an
    # orphaned `ping` holding inherited handles) made the cmdlet ASK — and a
    # hidden runner has no console to answer, so it waited forever (measured
    # 16/12: 33 min at the #1771 gates). It also swept the scratch of a
    # CONCURRENT run of the same file. The sweep is Remove-FeStaleScratch
    # (file-level BeforeAll): it leaves a live owner's scratch alone, never
    # prompts, sweeps only what the runner named, and returns the name of
    # every entry it did not remove (could not empty, or refused).

    It 'leaves a LIVE owner''s scratch alone (its PID is still running) and sweeps a dead owner''s' {
        $deadPid = 200000
        while (Get-Process -Id $deadPid -ErrorAction SilentlyContinue) { $deadPid++ }
        $root = Join-Path $TestDrive 'sweep-live'
        $live = Join-Path $root ('pester-failover-events-{0}' -f $PID)
        $dead = Join-Path $root ('pester-failover-events-{0}' -f $deadPid)
        New-Item -ItemType Directory -Path $live | Out-Null
        New-Item -ItemType Directory -Path (Join-Path $dead 'sub') | Out-Null
        [System.IO.File]::WriteAllText((Join-Path $live 'fe-ok.out.log'), 'live')
        [System.IO.File]::WriteAllText((Join-Path $dead 'sub\fe-ok.out.log'), 'dead')
        try {
            $left = @(Remove-FeStaleScratch -TmpRoot $root -OwnName 'pester-failover-events-owner')
            @($left).Count | Should -Be 0
            Test-Path -LiteralPath $live | Should -Be $true
            Test-Path -LiteralPath (Join-Path $live 'fe-ok.out.log') | Should -Be $true
            Test-Path -LiteralPath $dead | Should -Be $false
        } finally {
            Remove-Item -LiteralPath $live -Recurse -Force -Confirm:$false -ErrorAction SilentlyContinue
            if (Test-Path -LiteralPath $dead) { Remove-Item -LiteralPath $dead -Recurse -Force -Confirm:$false -ErrorAction SilentlyContinue }
        }
    }

    It 'never asks: a directory that cannot be emptied is left alone, returned by name, and the call returns' {
        $deadPid = 200000
        while (Get-Process -Id $deadPid -ErrorAction SilentlyContinue) { $deadPid++ }
        $root = Join-Path $TestDrive 'sweep-locked'
        $name = 'pester-failover-events-{0}' -f $deadPid
        $d = Join-Path $root $name
        New-Item -ItemType Directory -Path $d | Out-Null
        $locked = Join-Path $d 'held.log'
        [System.IO.File]::WriteAllText($locked, 'held')
        $fs = [System.IO.File]::Open($locked, [System.IO.FileMode]::Open, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::None)
        try {
            $sw = [System.Diagnostics.Stopwatch]::StartNew()
            $left = @(Remove-FeStaleScratch -TmpRoot $root -OwnName 'pester-failover-events-owner')
            $sw.Stop()
            $sw.Elapsed.TotalSeconds | Should -BeLessThan 20
            @($left) | Should -Contain $name
            Test-Path -LiteralPath $d | Should -Be $true
        } finally {
            $fs.Dispose()
            Remove-Item -LiteralPath $d -Recurse -Force -Confirm:$false -ErrorAction SilentlyContinue
        }
    }

    # Coordinator review of 2ddddab4: the filter `pester-failover-events-*`
    # admitted more than the runner names, and a name the parser did not
    # recognise left `$owner` at 0 - the entry went to the recursive removal
    # all the same. Only `pester-failover-events-<PID>` is a scratch. The
    # fixtures below are PRESERVED: built in a root of their own, never the
    # real corpus, and read back after the sweep.

    It 'refuses a name the runner never gives: what only the wildcard admits is left intact, read back, and named' {
        $deadPid = 200000
        while (Get-Process -Id $deadPid -ErrorAction SilentlyContinue) { $deadPid++ }
        $root = Join-Path (New-FeSweepFixtureRoot 'nonconforming') 'tmp'
        # three entries the wildcard admits and the runner never names: a word,
        # a dead PID with a leading zero (the runner prints $PID bare), a number
        # no PID is
        $kept = @('pester-failover-events-preserved-corpus', ('pester-failover-events-0{0}' -f $deadPid), 'pester-failover-events-99999999999999999999')
        foreach ($n in $kept) {
            New-Item -ItemType Directory -Path (Join-Path $root "$n\keep") -Force | Out-Null
            [System.IO.File]::WriteAllText((Join-Path $root "$n\keep\sentinel.txt"), 'kept')
        }
        # positive control in the same root: a runner scratch of a dead owner IS swept
        $dead = Join-Path $root ('pester-failover-events-{0}' -f $deadPid)
        New-Item -ItemType Directory -Path (Join-Path $dead 'sub') -Force | Out-Null
        [System.IO.File]::WriteAllText((Join-Path $dead 'sub\fe-ok.out.log'), 'dead')
        # the capture is a hashtable on purpose: the scriptblock runs in a child scope
        $capture = @{}
        { $capture['left'] = @(Remove-FeStaleScratch -TmpRoot $root -OwnName 'pester-failover-events-owner') } | Should -Not -Throw
        $left = @($capture['left'])
        foreach ($n in $kept) {
            Test-Path -LiteralPath (Join-Path $root "$n\keep") | Should -Be $true
            Get-Content -LiteralPath (Join-Path $root "$n\keep\sentinel.txt") -Raw | Should -Be 'kept'
            @($left) | Should -Contain $n
        }
        Test-Path -LiteralPath $dead | Should -Be $false
        Write-Host ('  preserved fixtures (kept, never swept): {0}' -f $root)
    }

    It 'refuses a reparse point: a junction named like a dead owner''s scratch is neither followed nor unlinked, its target read back intact, and named' {
        $deadPid = 200000
        while (Get-Process -Id $deadPid -ErrorAction SilentlyContinue) { $deadPid++ }
        $root = Join-Path (New-FeSweepFixtureRoot 'reparse') 'tmp'
        $target = Join-Path $root 'target'
        New-Item -ItemType Directory -Path (Join-Path $target 'keep') -Force | Out-Null
        $sentinel = Join-Path $target 'keep\sentinel.txt'
        [System.IO.File]::WriteAllText($sentinel, 'kept')
        $name = 'pester-failover-events-{0}' -f $deadPid
        $link = Join-Path $root $name
        New-Item -ItemType Junction -Path $link -Target $target -ErrorAction Stop | Out-Null
        try {
            # the fixture proves itself first: a junction, or the pin has measured nothing
            $reparse = [System.IO.FileAttributes]::ReparsePoint
            ((Get-Item -LiteralPath $link -Force).Attributes -band $reparse) | Should -Be $reparse
            $left = @(Remove-FeStaleScratch -TmpRoot $root -OwnName 'pester-failover-events-owner')
            Test-Path -LiteralPath $link | Should -Be $true
            ((Get-Item -LiteralPath $link -Force).Attributes -band $reparse) | Should -Be $reparse
            Get-Content -LiteralPath $sentinel -Raw | Should -Be 'kept'
            @($left) | Should -Contain $name
            Write-Host ('  preserved fixture (target kept, never followed): {0}' -f $target)
        } finally {
            # Unlink the junction itself, never its target: the non-recursive
            # delete of a reparse point removes the link only. The target and
            # its sentinel stay as the preserved fixture.
            if (Test-Path -LiteralPath $link) { [System.IO.Directory]::Delete($link, $false) }
        }
    }

    It 'the e2e block sweeps through Remove-FeStaleScratch and no Remove-Item targets a stale scratch' {
        $tk = $null; $pe = $null
        $ast = [System.Management.Automation.Language.Parser]::ParseFile($PSCommandPath, [ref]$tk, [ref]$pe)
        $sweep = @($ast.FindAll({ param($x) $x -is [System.Management.Automation.Language.CommandAst] -and $x.GetCommandName() -eq 'Remove-FeStaleScratch' }, $true))
        $call = @($sweep | Where-Object { @($_.CommandElements | Where-Object { $_.Extent.Text -like '*FeScratch*' }).Count -gt 0 })
        $call.Count | Should -Be 1
        $bare = @($ast.FindAll({ param($x) $x -is [System.Management.Automation.Language.CommandAst] -and $x.GetCommandName() -eq 'Remove-Item' -and @($x.CommandElements | Where-Object { $_.Extent.Text -like '*stale*' }).Count -gt 0 }, $true))
        $bare.Count | Should -Be 0
    }
}

Describe 'ConvertFrom-DockerLogLine' {
    It 'splits a real --timestamps line into instant + text' {
        $e = ConvertFrom-DockerLogLine -Line $script:FailoverArmed
        $e.Ts | Should -Be '2026-10-05T19:20:31.123456789Z'
        $e.Rest | Should -Be '[Failover] ARMED bucket glm-coding (sonnet nominal) ttl=10min'
    }

    It 'accepts second-resolution instants too (docker renders both)' {
        $e = ConvertFrom-DockerLogLine -Line '2026-10-05T19:20:31Z hello'
        $e.Ts | Should -Be '2026-10-05T19:20:31Z'
        $e.Rest | Should -Be 'hello'
    }

    It 'yields $null for docker-owned noise and blanks — never a sink candidate' {
        foreach ($bad in @($script:DockerOwnErr, '', '   ', 'no prefix at all')) {
            ConvertFrom-DockerLogLine -Line $bad | Should -BeNullOrEmpty
        }
    }
}

Describe 'Select-FailoverLines (allowlist sink guard)' {
    It 'keeps ONLY the [Failover] lines from a mixed window — the #192 property' {
        $mixed = @(
            (ConvertFrom-DockerLogLine -Line $script:FailoverArmed)
            (ConvertFrom-DockerLogLine -Line $script:RequestLine)
            (ConvertFrom-DockerLogLine -Line $script:BodyPreview)
            (ConvertFrom-DockerLogLine -Line $script:AuthLooking)
            (ConvertFrom-DockerLogLine -Line $script:FailoverDwell)
        )
        $sel = Select-FailoverLines -Events $mixed
        @($sel.Kept).Count | Should -Be 2
        $sel.Dropped | Should -Be 3
        # positive control: what is kept really is the marker pair, ts intact
        @($sel.Kept)[0].Ts | Should -Be '2026-10-05T19:20:31.123456789Z'
        (@($sel.Kept)[1].Rest -match '\[Failover\] DWELL') | Should -Be $true
    }

    It 'an Authorization-looking string NEVER reaches the kept set' {
        $sel = Select-FailoverLines -Events @((ConvertFrom-DockerLogLine -Line $script:AuthLooking))
        @($sel.Kept).Count | Should -Be 0
        $sel.Dropped | Should -Be 1
    }

    It 'a body preview mentioning [Failover] in QUOTED prose is kept only if the marker is in the line text itself — the allowlist is a token, not semantics' {
        # Documented edge: the token test is textual by design. A prose echo
        # that literally contains "[Failover]" would be kept — the marker is
        # greppable in conversation text. That is accepted and counted here,
        # because the alternative (semantic filtering) cannot be a pure
        # function; the Dropped counter keeps the ratio visible in the state.
        $echo = '2026-10-05T19:22:00.000000000Z [msg:3] "as the rule says, a [Failover] ARMED line names its bucket"'
        $sel = Select-FailoverLines -Events @((ConvertFrom-DockerLogLine -Line $echo))
        @($sel.Kept).Count | Should -Be 1
    }
}

Describe 'Select-NewFailoverLines (window-boundary dedup)' {
    It 'drops a line already seen in a previous overlapping window' {
        $a = ConvertFrom-DockerLogLine -Line $script:FailoverArmed
        $first = Select-NewFailoverLines -Events @($a) -Seen @() -SeenCap 10
        @($first.Kept).Count | Should -Be 1
        # the SAME (ts, line) re-requested next window: skipped, not doubled
        $second = Select-NewFailoverLines -Events @($a) -Seen @($first.Seen) -SeenCap 10
        @($second.Kept).Count | Should -Be 0
        @($second.Skipped).Count | Should -Be 1
    }

    It 'keeps a DIFFERENT line at the same instant (fingerprint is ts AND line)' {
        $a = ConvertFrom-DockerLogLine -Line $script:FailoverArmed
        $b = ConvertFrom-DockerLogLine -Line $script:FailoverDwell
        $r = Select-NewFailoverLines -Events @($a, $b) -Seen @() -SeenCap 10
        @($r.Kept).Count | Should -Be 2
    }

    It 'bounds the fingerprint ring it carries forward' {
        $events = @()
        for ($i = 0; $i -lt 12; $i++) {
            # 19:30:00..19:41:00 — VALID HH:MM:SS; a malformed instant parses
            # to $null and the binding would throw (the glue filters nulls).
            $events += ConvertFrom-DockerLogLine -Line ("2026-10-05T19:{0:d2}:00.000000000Z [Failover] DISARMED bucket glm-coding -> probing nominals, tick {1}" -f (30 + $i), $i)
        }
        $r = Select-NewFailoverLines -Events $events -Seen @() -SeenCap 5
        @($r.Seen).Count | Should -Be 5
        # and the newest fingerprints are the ones kept
        @($r.Seen)[-1] | Should -Match 'tick 11'
    }
}

Describe 'Get-FailoverNextSince (watermark)' {
    It 'a successful window advances to the WINDOW START, not a later instant' {
        # Regression for the live hole of 05/10: the watermark is the instant
        # the window was OPENED (before the docker call), because the call
        # snapshots the log at that moment but only RETURNS seconds later. A
        # return-instant watermark excludes every line written in between —
        # absent from this snapshot, earlier than the watermark: read by
        # neither window, ever (measured: 22 markers lost at 15:57:18-25Z).
        $w = Get-FailoverNextSince -InvocationOk $true -WindowStartUtc '2026-10-05T19:30:00.000Z' -PreviousSinceUtc '2026-10-05T19:15:00.000Z'
        $w.SinceUtc | Should -Be '2026-10-05T19:30:00.000Z'
        $w.Reason | Should -Be 'window-start'
    }

    It 'AC3: a FAILED invocation HOLDS the watermark — the window stays unread' {
        $w = Get-FailoverNextSince -InvocationOk $false -WindowStartUtc '2026-10-05T19:30:00.000Z' -PreviousSinceUtc '2026-10-05T19:15:00.000Z'
        $w.SinceUtc | Should -Be '2026-10-05T19:15:00.000Z'
        $w.Reason | Should -Be 'held-not-measured'
    }

    It 'never moves backwards (clock skew between host and state writer)' {
        $w = Get-FailoverNextSince -InvocationOk $true -WindowStartUtc '2026-10-05T19:10:00.000Z' -PreviousSinceUtc '2026-10-05T19:15:00.000Z'
        $w.SinceUtc | Should -Be '2026-10-05T19:15:00.000Z'
        $w.Reason | Should -Be 'held-never-backwards'
    }

    It 'a success with no window start holds (defensive)' {
        $w = Get-FailoverNextSince -InvocationOk $true -WindowStartUtc '' -PreviousSinceUtc '2026-10-05T19:15:00.000Z'
        $w.SinceUtc | Should -Be '2026-10-05T19:15:00.000Z'
        $w.Reason | Should -Be 'held-no-window-start'
    }

    It 'a STALE coherence verdict holds the watermark under its OWN distinct reason — and beats the Ok window' {
        # The verdict outranks a successful invocation AND an otherwise-valid
        # window start: certifying a window served from the pre-rotation
        # segment is strictly worse than holding.
        $w = Get-FailoverNextSince -InvocationOk $true -WindowStartUtc '2026-10-05T19:30:00.000Z' -PreviousSinceUtc '2026-10-05T19:15:00.000Z' -CoherenceVerdict 'stale'
        $w.SinceUtc | Should -Be '2026-10-05T19:15:00.000Z'
        $w.Reason | Should -Be 'held-since-served-stale-segment'
        ($w.Reason -ne 'held-not-measured') | Should -Be $true
    }

    It 'an untested or coherent verdict changes nothing to the legacy reasons' {
        foreach ($v in @('untested', 'coherent', 'coherent-silent')) {
            $w = Get-FailoverNextSince -InvocationOk $true -WindowStartUtc '2026-10-05T19:30:00.000Z' -PreviousSinceUtc '2026-10-05T19:15:00.000Z' -CoherenceVerdict $v
            $w.SinceUtc | Should -Be '2026-10-05T19:30:00.000Z'
            $w.Reason | Should -Be 'window-start'
        }
    }

    It '#1619 b: a MEASURED quiet slice whose close lies before the retained log''s first line JUMPS the watermark to the log''s start less the margin, under its own reason, and names the range that was never readable' {
        # The hub, 09/12 11:44Z: a watermark 25 h behind a log one hour old.
        # A tick moves it 30 minutes while 15 minutes of new log arrive, so
        # the lag closes at a net 15 minutes per tick: about 100 ticks (25 h)
        # before the collector would have read the live log's first line -
        # and a second recreate inside that time would have taken the new log
        # unread.
        $w = Get-FailoverNextSince -InvocationOk $true -WindowStartUtc '2026-12-08T11:14:00.000Z' -PreviousSinceUtc '2026-12-08T10:44:00.000Z' -CoherenceVerdict 'coherent-silent' -RetainedStartUtc '2026-12-09T10:44:00.000Z'
        $w.SinceUtc | Should -Be '2026-12-09T10:43:00.000Z'
        $w.Reason | Should -Be 'retained-log-start'
        # #1701: the range no read could reach starts at the WINDOW's own start
        # (the watermark that tick began from), not at its close - the 14/12
        # 10:44-11:14 slice was readable and wrongly recorded as skipped.
        $w.SkippedFromUtc | Should -Be '2026-12-08T10:44:00.000Z'
        $w.SkippedToUtc | Should -Be '2026-12-09T10:44:00.000Z'
        # the margin is the caller's
        $w = Get-FailoverNextSince -InvocationOk $true -WindowStartUtc '2026-12-08T11:14:00.000Z' -PreviousSinceUtc '2026-12-08T10:44:00.000Z' -CoherenceVerdict 'coherent-silent' -RetainedStartUtc '2026-12-09T10:44:00.000Z' -RetainedStartMarginSec 300
        $w.SinceUtc | Should -Be '2026-12-09T10:39:00.000Z'
        $w.Reason | Should -Be 'retained-log-start'
    }

    It '#1619 b: the holds come FIRST - a stale segment or a tick not measured never jumps, whatever it is told about the log' {
        $w = Get-FailoverNextSince -InvocationOk $false -WindowStartUtc '2026-12-08T11:14:00.000Z' -PreviousSinceUtc '2026-12-08T10:44:00.000Z' -CoherenceVerdict 'untested' -RetainedStartUtc '2026-12-09T10:44:00.000Z'
        $w.SinceUtc | Should -Be '2026-12-08T10:44:00.000Z'
        $w.Reason | Should -Be 'held-not-measured'
        ($w.Keys -contains 'SkippedToUtc') | Should -Be $false
        $w = Get-FailoverNextSince -InvocationOk $true -WindowStartUtc '2026-12-08T11:14:00.000Z' -PreviousSinceUtc '2026-12-08T10:44:00.000Z' -CoherenceVerdict 'stale' -RetainedStartUtc '2026-12-09T10:44:00.000Z'
        $w.SinceUtc | Should -Be '2026-12-08T10:44:00.000Z'
        $w.Reason | Should -Be 'held-since-served-stale-segment'
    }

    It '#1619 b: a log that COVERS the slice, or no word of where it begins, keeps the ordinary answer - the close, and no skipped range' {
        $w = Get-FailoverNextSince -InvocationOk $true -WindowStartUtc '2026-12-08T11:14:00.000Z' -PreviousSinceUtc '2026-12-08T10:44:00.000Z' -CoherenceVerdict 'coherent-silent' -RetainedStartUtc '2026-12-08T11:00:00.000Z'
        $w.SinceUtc | Should -Be '2026-12-08T11:14:00.000Z'
        $w.Reason | Should -Be 'window-start'
        ($w.Keys -contains 'SkippedToUtc') | Should -Be $false
        $w = Get-FailoverNextSince -InvocationOk $true -WindowStartUtc '2026-12-08T11:14:00.000Z' -PreviousSinceUtc '2026-12-08T10:44:00.000Z' -CoherenceVerdict 'coherent-silent'
        $w.SinceUtc | Should -Be '2026-12-08T11:14:00.000Z'
        $w.Reason | Should -Be 'window-start'
    }
}

Describe 'Get-FailoverRetainedLogJump (#1619 b — a slice older than the retained log jumps the watermark to the log)' {
    # Pure decision, sitting behind the holds of Get-FailoverNextSince. The
    # numbers are the hub's own of 09/12 11:44Z: a watermark 25 h behind a
    # log one hour old.
    BeforeAll {
        $script:OldClose = '2026-12-08T11:14:00.000Z'      # the close of the slice read: watermark + one 30 min slice
        $script:OldPrev = '2026-12-08T10:44:00.000Z'       # the watermark
        $script:LogStart = '2026-12-09T10:44:00.000Z'      # the recreated container's first line
    }

    It 'JUMPS: the retained log starts AFTER the close => the log''s start less the margin, under its own reason, with the range that was never readable' {
        $j = Get-FailoverRetainedLogJump -CloseUtc $script:OldClose -RetainedStartUtc $script:LogStart -PreviousSinceUtc $script:OldPrev -CoherenceVerdict 'coherent-silent'
        $j | Should -Not -BeNullOrEmpty
        $j.SinceUtc | Should -Be '2026-12-09T10:43:00.000Z'
        $j.Reason | Should -Be 'retained-log-start'
        $j.RetainedStartUtc | Should -Be $script:LogStart
        # #1701: the skipped range starts at the window's own start (the
        # previous watermark), never at its close.
        $j.SkippedFromUtc | Should -Be $script:OldPrev
        $j.SkippedToUtc | Should -Be $script:LogStart
    }

    It 'the margin is -MarginSec seconds BEFORE the first line (0 lands on it; the default is 60), never past it' {
        (Get-FailoverRetainedLogJump -CloseUtc $script:OldClose -RetainedStartUtc $script:LogStart -CoherenceVerdict 'coherent-silent' -MarginSec 300).SinceUtc | Should -Be '2026-12-09T10:39:00.000Z'
        (Get-FailoverRetainedLogJump -CloseUtc $script:OldClose -RetainedStartUtc $script:LogStart -CoherenceVerdict 'coherent-silent' -MarginSec 0).SinceUtc | Should -Be $script:LogStart
        (Get-FailoverRetainedLogJump -CloseUtc $script:OldClose -RetainedStartUtc $script:LogStart -CoherenceVerdict 'coherent-silent' -MarginSec -60).SinceUtc | Should -Be '2026-12-09T10:43:00.000Z'
    }

    It 'NEVER jumps on a verdict that is not the depth-0 quiet one: stale, untested, coherent - and not on the default, which is untested' {
        foreach ($v in @('stale', 'untested', 'coherent')) {
            $j = Get-FailoverRetainedLogJump -CloseUtc $script:OldClose -RetainedStartUtc $script:LogStart -PreviousSinceUtc $script:OldPrev -CoherenceVerdict $v
            $j | Should -BeNullOrEmpty -Because ('the verdict {0} did not prove a quiet slice' -f $v)
        }
        (Get-FailoverRetainedLogJump -CloseUtc $script:OldClose -RetainedStartUtc $script:LogStart -PreviousSinceUtc $script:OldPrev) | Should -BeNullOrEmpty
    }

    It 'NEVER jumps when the log COVERS the slice: a start at-or-before the close is a genuinely quiet slice (the boundary is on the covered side)' {
        (Get-FailoverRetainedLogJump -CloseUtc $script:OldClose -RetainedStartUtc $script:OldClose -CoherenceVerdict 'coherent-silent') | Should -BeNullOrEmpty
        (Get-FailoverRetainedLogJump -CloseUtc $script:OldClose -RetainedStartUtc '2026-12-08T11:13:59.999Z' -CoherenceVerdict 'coherent-silent') | Should -BeNullOrEmpty
    }

    It 'NEVER jumps on an unknown or unparseable start or close' {
        (Get-FailoverRetainedLogJump -CloseUtc $script:OldClose -RetainedStartUtc '' -CoherenceVerdict 'coherent-silent') | Should -BeNullOrEmpty
        (Get-FailoverRetainedLogJump -CloseUtc '' -RetainedStartUtc $script:LogStart -CoherenceVerdict 'coherent-silent') | Should -BeNullOrEmpty
        (Get-FailoverRetainedLogJump -CloseUtc $script:OldClose -RetainedStartUtc 'not-a-date' -CoherenceVerdict 'coherent-silent') | Should -BeNullOrEmpty
        (Get-FailoverRetainedLogJump -CloseUtc 'garbage' -RetainedStartUtc $script:LogStart -CoherenceVerdict 'coherent-silent') | Should -BeNullOrEmpty
    }

    It 'NEVER BACKWARDS, by clamping: a previous watermark inside the margin is kept, and the answer never lands past the log''s first line' {
        # 20 s before the first line: the 60 s margin would land before the watermark
        $j = Get-FailoverRetainedLogJump -CloseUtc $script:OldClose -RetainedStartUtc $script:LogStart -PreviousSinceUtc '2026-12-09T10:43:40.000Z' -CoherenceVerdict 'coherent-silent'
        $j.SinceUtc | Should -Be '2026-12-09T10:43:40.000Z'
        $j.Reason | Should -Be 'retained-log-start'
        $j.SkippedToUtc | Should -Be $script:LogStart
        # a previous watermark that does not parse does not block the jump
        (Get-FailoverRetainedLogJump -CloseUtc $script:OldClose -RetainedStartUtc $script:LogStart -PreviousSinceUtc 'garbage' -CoherenceVerdict 'coherent-silent').SinceUtc | Should -Be '2026-12-09T10:43:00.000Z'
        # a previous watermark at-or-past the first line cannot come from the
        # collector (it is the slice's own --since); should it, the answer
        # still opens BEFORE the first line - no existing line is skipped
        (Get-FailoverRetainedLogJump -CloseUtc $script:OldClose -RetainedStartUtc $script:LogStart -PreviousSinceUtc $script:LogStart -CoherenceVerdict 'coherent-silent').SinceUtc | Should -Be '2026-12-09T10:43:00.000Z'
        (Get-FailoverRetainedLogJump -CloseUtc $script:OldClose -RetainedStartUtc $script:LogStart -PreviousSinceUtc '2026-12-09T10:45:00.000Z' -CoherenceVerdict 'coherent-silent').SinceUtc | Should -Be '2026-12-09T10:43:00.000Z'
    }
}

Describe 'process I/O priority (#1619 a — the collector raises its OWN, and the answer is what the kernel reads back)' {
    # Measured on the hub, 09/12 13:45Z: one and the same `docker logs` read
    # took 0.6 s interactively, 10.4 s at I/O priority Low, and 56 to 62 s
    # under the scheduled task - which starts its process at Low (priority
    # 7), and `docker.exe` inherits it. Raising needs no privilege: Low ->
    # Normal answers 0x00000000 under an account that is not an
    # administrator, High is refused 0xC0000061 (measured on po-2026, both
    # interpreters). The verifier is FeIoOracle (the file's BeforeAll): it
    # shares no code with the module.

    It 'Get-ClaudishProcessIoPriority answers what the kernel holds for THIS process - 0..3, the oracle''s own reading' {
        (Test-ClaudishIoPriorityNative) | Should -Be $true
        (Test-ClaudishIoPriorityNative) | Should -Be $true
        $v = Get-ClaudishProcessIoPriority
        $v | Should -BeIn 0, 1, 2, 3
        $v | Should -Be ([FeIoOracle]::Get())
    }

    It 'to Normal: the kernel holds the new value (read by the ORACLE), and the answer carries before and after as the kernel had them' {
        $before = [FeIoOracle]::Get()
        $r = Set-ClaudishProcessIoPriority -Priority 2
        $r | Should -Not -BeNullOrEmpty
        $r.Ok | Should -Be $true
        $r.Requested | Should -Be 2
        $r.Before | Should -Be $before
        $r.After | Should -Be 2
        $r.Reason | Should -Be 'set and read back'
        [FeIoOracle]::Get() | Should -Be 2
    }

    It 'from LOW - lowered by the oracle, so the starting point is measured: before=1 after=2, and a child of this process would inherit 2' {
        # High cannot be given back by this test (it needs a privilege), so
        # the starting point is Normalised first when some parent left 3.
        $cur = [FeIoOracle]::Get()
        if ($cur -eq 3) { [void][FeIoOracle]::Set(2); $cur = 2 }
        [FeIoOracle]::Set(1) | Should -Be 0
        try {
            [FeIoOracle]::Get() | Should -Be 1
            $r = Set-ClaudishProcessIoPriority -Priority 2
            $r.Ok | Should -Be $true
            $r.Before | Should -Be 1
            $r.After | Should -Be 2
            $r.Status | Should -Be 0
            # THE measurement: the oracle, not the module, reads the kernel
            [FeIoOracle]::Get() | Should -Be 2
        } finally {
            [void][FeIoOracle]::Set($cur)
        }
        [FeIoOracle]::Get() | Should -Be $cur
    }

    It 'Lowering is allowed too (VeryLow 0, Low 1): the answer follows the kernel' {
        foreach ($p in @(0, 1, 2)) {
            $r = Set-ClaudishProcessIoPriority -Priority $p
            $r.Ok | Should -Be $true
            [FeIoOracle]::Get() | Should -Be $p
        }
    }

    It 'High is never CLAIMED: either the kernel holds 3 afterwards, or Ok is $false with the refusal and the unchanged value - and nothing throws' {
        { Set-ClaudishProcessIoPriority -Priority 3 } | Should -Not -Throw
        $r = Set-ClaudishProcessIoPriority -Priority 3
        if ($r.Ok) {
            [FeIoOracle]::Get() | Should -Be 3
        } else {
            # measured on po-2026, 09/12, under an account that is not an
            # administrator: 0xC0000061 STATUS_PRIVILEGE_NOT_HELD
            $r.After | Should -Be ([FeIoOracle]::Get())
            $r.Reason | Should -Match 'refused 0x[0-9A-F]{8}'
        }
        # back to Normal whatever happened (lowering needs no privilege)
        [void][FeIoOracle]::Set(2)
    }

    It 'the native calls are about THIS process alone: the pseudo-handle of the calling process, never a handle to another one' {
        $src = Get-Content -LiteralPath $script:ModulePath -Raw
        $i = $src.IndexOf('namespace Claudish')
        $i | Should -BeGreaterOrEqual 0
        $native = $src.Substring($i, [Math]::Min(2500, $src.Length - $i))
        $native | Should -Match 'NtSetInformationProcess\(GetCurrentProcess\(\)'
        $native | Should -Match 'NtQueryInformationProcess\(GetCurrentProcess\(\)'
        $native | Should -Not -Match 'OpenProcess|Pid|ProcessId'
    }
}

Describe 'Test-DockerLogsSinceCoherence (stale-segment probe)' {
    # The CR of PR #357 (2026-10-06): on the json-file driver after a rotation,
    # `docker logs --since` can serve the PREVIOUS segment instead of the
    # current one — no error, no warning (measured on ai-01 and po-2025 on
    # 06-07/09, three epochs, three times; reproduced on .46 on 04/10; po-203
    # does not have the defect; traffic-live.ps1 GOTCHA #2 carries a tail-depth
    # fallback against the same signature). The collector then receives old
    # lines or nothing, the bounded invocation renders Ok, an open-instant
    # watermark ADVANCES, and the tick certifies a window nobody read. The
    # discriminator is the one traffic-live.ps1 measured reliable: a SHORT
    # tail probe (`--tail 1 --timestamps`). Everything below runs on INJECTED
    # docker outputs — the verdict is pure logic, testable with no daemon.

    It 'BLOCKING CASE: window older than the tail-1 line => stale, watermark held under its own reason' {
        # The exact signature: the --since window (a stale segment) holds
        # lines whose newest is BEFORE --since, while the container's real
        # newest line (the tail probe) is at-or-after --since.
        $since = '2026-10-05T19:30:00.000Z'
        $staleWindow = @(
            '2026-10-05T19:14:02.000000000Z [Failover] ARMED bucket glm-coding (sonnet nominal) ttl=10min'
            '2026-10-05T19:14:59.000000000Z [Failover] DISARMED bucket glm-coding -> probing nominals'
        )
        $tailProbe = @{ Exited = $true; Code = 0; Lines = @('2026-10-05T19:31:07.000000000Z [Request] pid=1 reqN=5001 model=glm-5.3 msgs=9 bytes=12345 ttft=900ms'); ErrorText = '' }

        $c = Test-DockerLogsSinceCoherence -TailProbe $tailProbe -WindowLines $staleWindow -SinceUtc $since
        $c.Verdict | Should -Be 'stale'

        $w = Get-FailoverNextSince -InvocationOk $true -WindowStartUtc '2026-10-05T19:31:00.000Z' -PreviousSinceUtc $since -CoherenceVerdict $c.Verdict
        $w.SinceUtc | Should -Be $since
        $w.Reason | Should -Be 'held-since-served-stale-segment'
    }

    It 'stale ALSO fires on an EMPTY window whose tail line is inside the range — the photographed "quiet proxy" lie' {
        $since = '2026-10-05T19:30:00.000Z'
        $tailProbe = @{ Exited = $true; Code = 0; Lines = @('2026-10-05T19:32:40.000000000Z [Request] pid=1 reqN=5002 model=glm-5.3 msgs=4 bytes=6789 ttft=400ms'); ErrorText = '' }
        $c = Test-DockerLogsSinceCoherence -TailProbe $tailProbe -WindowLines @() -SinceUtc $since
        $c.Verdict | Should -Be 'stale'
    }

    It 'a tail probe whose single line lands on the container STDERR is adjudicated by the EXIT CODE, not the events-verdict Ok (the permanent-wedge guard)' {
        # `docker logs` demuxes container stderr to the CLI's stderr — and the
        # hub's [Failover] markers ARE stderr-class. A verdict-Ok gate would
        # read this healthy probe as "docker refused" on every tick, hold the
        # watermark forever, and kill the collector by wedge. Exit 0 + the
        # merged streams is the transport truth.
        $since = '2026-10-05T19:30:00.000Z'
        $tailProbe = @{ Exited = $true; Code = 0; Lines = @(); ErrorText = '2026-10-05T19:31:07.000000000Z [Failover] ARMED bucket glm-coding (sonnet nominal) ttl=10min' }
        $c = Test-DockerLogsSinceCoherence -TailProbe $tailProbe -WindowLines @() -SinceUtc $since
        $c.Verdict | Should -Be 'stale'
    }

    It 'the tail adjudication takes the NEWEST parseable instant across both probe streams' {
        # stdout holds an older timestamped line, stderr a newer one; --since
        # sits between them and the window is empty. Reading the OLDER would
        # say coherent-silent (missed stale); the newest says stale.
        $since = '2026-10-05T19:30:00.000Z'
        $tailProbe = @{
            Exited    = $true
            Code      = 0
            Lines     = @('2026-10-05T19:11:00.000000000Z [Request] pid=1 reqN=4998 model=glm-5.3 msgs=2 bytes=2222 ttft=150ms')
            ErrorText = '2026-10-05T19:33:12.000000000Z [Failover] DWELL sonnet session 8f2c…9a yielded — nominal recovered 74s ago'
        }
        $c = Test-DockerLogsSinceCoherence -TailProbe $tailProbe -WindowLines @() -SinceUtc $since
        $c.Verdict | Should -Be 'stale'
    }

    It 'a genuinely quiet window is coherent-silent, NOT stale (the false-positive guard traffic-live measured)' {
        # traffic-live 2026-08-30: `--since 1h` returning 0 lines against a
        # newest line 4.5 h old is the RIGHT answer, not a defect — the
        # container truly emitted nothing in the window.
        $since = '2026-10-05T19:30:00.000Z'
        $tailProbe = @{ Exited = $true; Code = 0; Lines = @('2026-10-05T19:14:59.000000000Z [Failover] DISARMED bucket glm-coding -> probing nominals'); ErrorText = '' }
        $c = Test-DockerLogsSinceCoherence -TailProbe $tailProbe -WindowLines @() -SinceUtc $since
        $c.Verdict | Should -Be 'coherent-silent'
        $w = Get-FailoverNextSince -InvocationOk $true -WindowStartUtc '2026-10-05T19:45:00.000Z' -PreviousSinceUtc $since -CoherenceVerdict $c.Verdict
        $w.SinceUtc | Should -Be '2026-10-05T19:45:00.000Z'
    }

    It 'a window that itself holds a line at-or-after --since is coherent — the segment is the current one' {
        $since = '2026-10-05T19:30:00.000Z'
        $window = @(
            '2026-10-05T19:29:10.000000000Z [Request] pid=1 reqN=5000 model=glm-5.3 msgs=3 bytes=1111 ttft=200ms'
            '2026-10-05T19:30:41.000000000Z [Failover] ARMED bucket glm-coding (sonnet nominal) ttl=20min'
        )
        $tailProbe = @{ Exited = $true; Code = 0; Lines = @('2026-10-05T19:31:07.000000000Z [Request] pid=1 reqN=5001 model=glm-5.3 msgs=9 bytes=12345 ttft=900ms'); ErrorText = '' }
        $c = Test-DockerLogsSinceCoherence -TailProbe $tailProbe -WindowLines $window -SinceUtc $since
        $c.Verdict | Should -Be 'coherent'
    }

    It 'the tolerance absorbs a boundary line slightly BEFORE --since (photograph skew)' {
        $since = '2026-10-05T19:30:00.000Z'
        $window = @('2026-10-05T19:29:58.500000000Z [Request] pid=1 reqN=5000 model=glm-5.3 msgs=3 bytes=1111 ttft=200ms')
        $tailProbe = @{ Exited = $true; Code = 0; Lines = @('2026-10-05T19:31:07.000000000Z [Request] pid=1 reqN=5001 model=glm-5.3 msgs=9 bytes=12345 ttft=900ms'); ErrorText = '' }
        $c = Test-DockerLogsSinceCoherence -TailProbe $tailProbe -WindowLines $window -SinceUtc $since
        $c.Verdict | Should -Be 'coherent'
    }

    It 'a REFUSED tail probe (non-zero exit) is untested, and untested never downgrades a coherent window — but the GLUE holds on it' {
        $since = '2026-10-05T19:30:00.000Z'
        $window = @('2026-10-05T19:30:41.000000000Z [Failover] ARMED bucket glm-coding (sonnet nominal) ttl=20min')
        $tailProbe = @{ Exited = $true; Code = 1; Lines = @(); ErrorText = 'Error response from daemon: No such container: claudish-proxy' }
        $c = Test-DockerLogsSinceCoherence -TailProbe $tailProbe -WindowLines $window -SinceUtc $since
        $c.Verdict | Should -Be 'untested'
        # pure function: only 'stale' forces a hold
        $w = Get-FailoverNextSince -InvocationOk $true -WindowStartUtc '2026-10-05T19:45:00.000Z' -PreviousSinceUtc $since -CoherenceVerdict $c.Verdict
        $w.SinceUtc | Should -Be '2026-10-05T19:45:00.000Z'
    }

    It 'a timed-out tail probe (killed at the bound, no exit) is untested — the glue holds the watermark on it' {
        $since = '2026-10-05T19:30:00.000Z'
        $tailProbe = @{ Exited = $false; Code = -1; Lines = @(); ErrorText = '' }
        $c = Test-DockerLogsSinceCoherence -TailProbe $tailProbe -WindowLines @() -SinceUtc $since
        $c.Verdict | Should -Be 'untested'
    }

    It 'an unparseable tail line is untested, not coherent' {
        $since = '2026-10-05T19:30:00.000Z'
        $tailProbe = @{ Exited = $true; Code = 0; Lines = @('no timestamp on this line at all'); ErrorText = '' }
        $c = Test-DockerLogsSinceCoherence -TailProbe $tailProbe -WindowLines @() -SinceUtc $since
        $c.Verdict | Should -Be 'untested'
    }

    It 'an unparseable --since instant is untested, not stale' {
        $tailProbe = @{ Exited = $true; Code = 0; Lines = @('2026-10-05T19:31:07.000000000Z [Request] pid=1 reqN=5001 model=glm-5.3'); ErrorText = '' }
        $c = Test-DockerLogsSinceCoherence -TailProbe $tailProbe -WindowLines @() -SinceUtc 'not-a-date'
        $c.Verdict | Should -Be 'untested'
    }

    It 'CLOSED WINDOW (#1454): an empty slice whose newest line is at-or-after --until => untested + DepthProbeNeeded, NOT stale — a quiet slice and a stale segment read the same' {
        # Review of #1446, round 2. Without -UntilUtc this exact input reads
        # 'stale' (the pin above, "stale ALSO fires on an EMPTY window…").
        # Closed, an empty slice is THE slice, re-read for as long as the
        # verdict says stale: on a quiet slice that is a watermark held for
        # good, on a seat that has no stale-segment defect at all. The newest
        # line lies AFTER the slice here; it says nothing about the slice.
        $since = '2026-10-05T19:30:00.000Z'
        $until = '2026-10-05T19:45:00.000Z'
        $tailProbe = @{ Exited = $true; Code = 0; Lines = @('2026-10-05T20:32:40.000000000Z [Request] pid=1 reqN=5002 model=glm-5.3 msgs=4 bytes=6789 ttft=400ms'); ErrorText = '' }
        $c = Test-DockerLogsSinceCoherence -TailProbe $tailProbe -WindowLines @() -SinceUtc $since -UntilUtc $until
        $c.Verdict | Should -Be 'untested'
        ($c['DepthProbeNeeded']) | Should -Be $true
        $c.Reason | Should -Match ([regex]::Escape('--until 2026-10-05T19:45:00.000Z'))
    }

    It 'CLOSED WINDOW: a newest line exactly AT the close is already past the slice — the depth probe decides, never stale on proof' {
        $tailProbe = @{ Exited = $true; Code = 0; Lines = @('2026-10-05T19:45:00.000000000Z [Request] pid=1 reqN=5002 model=glm-5.3'); ErrorText = '' }
        $c = Test-DockerLogsSinceCoherence -TailProbe $tailProbe -WindowLines @() -SinceUtc '2026-10-05T19:30:00.000Z' -UntilUtc '2026-10-05T19:45:00.000Z'
        $c.Verdict | Should -Be 'untested'
        ($c['DepthProbeNeeded']) | Should -Be $true
    }

    It 'CLOSED WINDOW: the newest line INSIDE the slice is stale on PROOF, watermark held — the detection the probe exists for stays armed' {
        # SinceUtc <= newest < UntilUtc and the --since window holds none of
        # it: the tail path sees a line of the slice that --since does not.
        $since = '2026-10-05T19:30:00.000Z'
        $until = '2026-10-05T19:45:00.000Z'
        $tailProbe = @{ Exited = $true; Code = 0; Lines = @('2026-10-05T19:32:40.000000000Z [Request] pid=1 reqN=5002 model=glm-5.3 msgs=4 bytes=6789 ttft=400ms'); ErrorText = '' }
        $c = Test-DockerLogsSinceCoherence -TailProbe $tailProbe -WindowLines @() -SinceUtc $since -UntilUtc $until
        $c.Verdict | Should -Be 'stale'
        ($c.Keys -contains 'DepthProbeNeeded') | Should -Be $false
        $c.Reason | Should -Match ([regex]::Escape('lies inside [--since 2026-10-05T19:30:00.000Z, --until 2026-10-05T19:45:00.000Z)'))
        $w = Get-FailoverNextSince -InvocationOk $true -WindowStartUtc $until -PreviousSinceUtc $since -CoherenceVerdict $c.Verdict
        $w.SinceUtc | Should -Be $since
        $w.Reason | Should -Be 'held-since-served-stale-segment'
    }

    It 'CLOSED WINDOW: that proof holds when the tail line lands on the container STDERR (exit code + merged streams)' {
        $tailProbe = @{ Exited = $true; Code = 0; Lines = @(); ErrorText = '2026-10-05T19:32:40.000000000Z [Failover] ARMED bucket glm-coding (sonnet nominal) ttl=10min' }
        $c = Test-DockerLogsSinceCoherence -TailProbe $tailProbe -WindowLines @() -SinceUtc '2026-10-05T19:30:00.000Z' -UntilUtc '2026-10-05T19:45:00.000Z'
        $c.Verdict | Should -Be 'stale'
    }

    It 'CLOSED WINDOW: a newest line BEFORE --since is still coherent-silent, a window holding a line is still coherent — the close changes neither' {
        $quiet = @{ Exited = $true; Code = 0; Lines = @('2026-10-05T19:14:59.000000000Z [Failover] DISARMED bucket glm-coding -> probing nominals'); ErrorText = '' }
        (Test-DockerLogsSinceCoherence -TailProbe $quiet -WindowLines @() -SinceUtc '2026-10-05T19:30:00.000Z' -UntilUtc '2026-10-05T19:45:00.000Z').Verdict | Should -Be 'coherent-silent'
        $busy = @{ Exited = $true; Code = 0; Lines = @('2026-10-05T20:32:40.000000000Z [Request] pid=1 reqN=5002 model=glm-5.3'); ErrorText = '' }
        $window = @('2026-10-05T19:30:41.000000000Z [Failover] ARMED bucket glm-coding (sonnet nominal) ttl=20min')
        (Test-DockerLogsSinceCoherence -TailProbe $busy -WindowLines $window -SinceUtc '2026-10-05T19:30:00.000Z' -UntilUtc '2026-10-05T19:45:00.000Z').Verdict | Should -Be 'coherent'
    }

    It 'no -UntilUtc keeps the open-window rule, and an unparseable close falls back to it: the same input reads stale (closed-window behaviour is opt-in)' {
        $tailProbe = @{ Exited = $true; Code = 0; Lines = @('2026-10-05T20:32:40.000000000Z [Request] pid=1 reqN=5002 model=glm-5.3'); ErrorText = '' }
        $open = Test-DockerLogsSinceCoherence -TailProbe $tailProbe -WindowLines @() -SinceUtc '2026-10-05T19:30:00.000Z'
        $open.Verdict | Should -Be 'stale'
        ($open.Keys -contains 'DepthProbeNeeded') | Should -Be $false
        (Test-DockerLogsSinceCoherence -TailProbe $tailProbe -WindowLines @() -SinceUtc '2026-10-05T19:30:00.000Z' -UntilUtc 'not-a-date').Verdict | Should -Be 'stale'
    }

    It 'the glue CONSULTS the probe on every read window and CARRIES the verdict into the watermark decision (red if the probe is unwired)' {
        # The pure pins above stay green if someone deletes the glue's probe
        # call — this static pin is what goes red. Same discipline as the
        # zero-actuator AST guard: parse the file, assert the wiring.
        $path = Join-Path $script:ScriptsRoot 'failover-events-collect.ps1'
        $tokens = $null; $errs = $null
        $ast = [System.Management.Automation.Language.Parser]::ParseFile($path, [ref]$tokens, [ref]$errs)
        $errs.Count | Should -Be 0

        $probeCalls = @($ast.FindAll({ param($x) $x -is [System.Management.Automation.Language.CommandAst] -and $x.GetCommandName() -eq 'Test-DockerLogsSinceCoherence' }, $true))
        $probeCalls.Count | Should -Be 1
        # #1454: the verdict is given the window's CLOSE — without it the
        # closed-window rule above never runs and a quiet slice reads stale.
        $givenUntil = $false
        foreach ($el in $probeCalls[0].CommandElements) {
            if ($el -is [System.Management.Automation.Language.CommandParameterAst] -and $el.ParameterName -eq 'UntilUtc') { $givenUntil = $true }
        }
        $givenUntil | Should -Be $true

        $nextCalls = @($ast.FindAll({ param($x) $x -is [System.Management.Automation.Language.CommandAst] -and $x.GetCommandName() -eq 'Get-FailoverNextSince' }, $true))
        $nextCalls.Count | Should -Be 1
        $carriesVerdict = $false
        foreach ($el in $nextCalls[0].CommandElements) {
            if ($el -is [System.Management.Automation.Language.CommandParameterAst] -and $el.ParameterName -eq 'CoherenceVerdict') { $carriesVerdict = $true }
        }
        $carriesVerdict | Should -Be $true

        # And the tick-exit gate keys on $measured (the probe verdict), not on
        # the docker verdict alone.
        $text = [System.IO.File]::ReadAllText($path)
        ($text -match '\$measured\s*=\s*\$res\.Ok\s*-and') | Should -Be $true
    }
}

Describe 'Test-DockerLogsEmptySlice (an empty closed slice adjudicated through the tail path, #1454)' {
    # Review of #1446, round 2 — the discriminator the re-review asked for.
    # `docker logs --tail K` takes its depth BEFORE the time filter (measured
    # po-2023, 05/12), so a tail-bounded slice read answers "no line in the
    # slice" twice: for a quiet slice, and for a K that does not reach back
    # to it. A depth probe (the oldest line of the newest K) tells the two
    # apart. Everything here is injected data: the verdict is pure.
    BeforeAll {
        $script:SliceSince = '2026-10-05T19:30:00.000Z'
        $script:SliceUntil = '2026-10-05T19:45:00.000Z'
        $script:SliceArmed = '2026-10-05T19:31:02.000000000Z [Failover] ARMED bucket glm-coding (sonnet nominal) ttl=10min'
    }

    It 'QUIET HALF: the depth reaches the close and the tail-path slice read is empty => coherent-silent, and the watermark ADVANCES to the close' {
        # The reviewer's blocking case: before, this tick read stale and the
        # same empty slice was re-read and held forever.
        $oldest = @{ Ok = $true; FirstTs = '2026-10-05T19:44:10.000000000Z'; Depth = 100; Reason = 'first line' }
        $slice = @{ Exited = $true; Code = 0; Lines = @(); ErrorText = '' }
        $c = Test-DockerLogsEmptySlice -TailOldest $oldest -SliceProbe $slice -SinceUtc $script:SliceSince -UntilUtc $script:SliceUntil
        $c.Verdict | Should -Be 'coherent-silent'
        $c.Depth | Should -Be 100
        $w = Get-FailoverNextSince -InvocationOk $true -WindowStartUtc $script:SliceUntil -PreviousSinceUtc $script:SliceSince -CoherenceVerdict $c.Verdict
        $w.SinceUtc | Should -Be $script:SliceUntil
        $w.Reason | Should -Be 'window-start'
    }

    It 'STALE HALF: the depth reaches the close and the tail path holds lines of the slice that the --since read lacks => stale, watermark held under its own reason' {
        $oldest = @{ Ok = $true; FirstTs = '2026-10-05T19:44:10.000000000Z'; Depth = 100; Reason = 'first line' }
        $slice = @{ Exited = $true; Code = 0; Lines = @($script:SliceArmed); ErrorText = '' }
        $c = Test-DockerLogsEmptySlice -TailOldest $oldest -SliceProbe $slice -SinceUtc $script:SliceSince -UntilUtc $script:SliceUntil
        $c.Verdict | Should -Be 'stale'
        ($c.Keys -contains 'DepthProbeNeeded') | Should -Be $false
        $c.Reason | Should -Match '1 line\(s\)'
        $w = Get-FailoverNextSince -InvocationOk $true -WindowStartUtc $script:SliceUntil -PreviousSinceUtc $script:SliceSince -CoherenceVerdict $c.Verdict
        $w.SinceUtc | Should -Be $script:SliceSince
        $w.Reason | Should -Be 'held-since-served-stale-segment'
    }

    It 'STALE HALF: a slice line that lands on the container STDERR counts — the exit code is the transport truth, both streams are merged' {
        $oldest = @{ Ok = $true; FirstTs = '2026-10-05T19:44:10.000000000Z'; Depth = 100; Reason = 'first line' }
        $slice = @{ Exited = $true; Code = 0; Lines = @(); ErrorText = $script:SliceArmed }
        $c = Test-DockerLogsEmptySlice -TailOldest $oldest -SliceProbe $slice -SinceUtc $script:SliceSince -UntilUtc $script:SliceUntil
        $c.Verdict | Should -Be 'stale'
    }

    It 'a depth that does not reach the close (the oldest of its newest lines is AFTER --until) => untested + DepthProbeNeeded: the slice read was empty because it read too shallow' {
        $oldest = @{ Ok = $true; FirstTs = '2026-10-05T19:46:00.000000000Z'; Depth = 100; Reason = 'first line' }
        $slice = @{ Exited = $true; Code = 0; Lines = @(); ErrorText = '' }
        $c = Test-DockerLogsEmptySlice -TailOldest $oldest -SliceProbe $slice -SinceUtc $script:SliceSince -UntilUtc $script:SliceUntil
        $c.Verdict | Should -Be 'untested'
        ($c['DepthProbeNeeded']) | Should -Be $true
        $c.Depth | Should -Be 100
        $c.Reason | Should -Match 'depth 100 does not reach'
    }

    It 'the boundary is on the covered side: an oldest line exactly AT the close reaches the slice' {
        $oldest = @{ Ok = $true; FirstTs = '2026-10-05T19:45:00.000000000Z'; Depth = 100; Reason = 'first line' }
        $slice = @{ Exited = $true; Code = 0; Lines = @(); ErrorText = '' }
        (Test-DockerLogsEmptySlice -TailOldest $oldest -SliceProbe $slice -SinceUtc $script:SliceSince -UntilUtc $script:SliceUntil).Verdict | Should -Be 'coherent-silent'
    }

    It 'a quiet answer requires BOTH reads: at a covering depth, a slice read that is absent, killed, refused or unparseable is untested' {
        $oldest = @{ Ok = $true; FirstTs = '2026-10-05T19:44:10.000000000Z'; Depth = 100; Reason = 'first line' }
        $bad = @(
            @{ Name = 'absent'; Probe = $null }
            @{ Name = 'killed at its bound'; Probe = @{ Exited = $false; Code = -1; Lines = @(); ErrorText = '' } }
            @{ Name = 'refused'; Probe = @{ Exited = $true; Code = 1; Lines = @(); ErrorText = 'Error response from daemon: No such container: claudish-proxy' } }
            @{ Name = 'lines that do not parse'; Probe = @{ Exited = $true; Code = 0; Lines = @('no timestamp on this line'); ErrorText = '' } }
        )
        foreach ($b in $bad) {
            $c = Test-DockerLogsEmptySlice -TailOldest $oldest -SliceProbe $b.Probe -SinceUtc $script:SliceSince -UntilUtc $script:SliceUntil
            $c.Verdict | Should -Be 'untested' -Because ('a slice read {0} is not a measurement' -f $b.Name)
        }
    }

    It 'a depth probe that gave no answer is untested WITHOUT DepthProbeNeeded — the ladder stops, nothing deeper is asked on a silent docker' {
        $oldest = @{ Ok = $false; FirstTs = ''; Depth = 100; Reason = 'no stamped line before the 3s bound' }
        $slice = @{ Exited = $true; Code = 0; Lines = @(); ErrorText = '' }
        $c = Test-DockerLogsEmptySlice -TailOldest $oldest -SliceProbe $slice -SinceUtc $script:SliceSince -UntilUtc $script:SliceUntil
        $c.Verdict | Should -Be 'untested'
        ($c.Keys -contains 'DepthProbeNeeded') | Should -Be $false
        $c.Reason | Should -Match ([regex]::Escape('no stamped line before the 3s bound'))
        (Test-DockerLogsEmptySlice -TailOldest $null -SliceProbe $slice -SinceUtc $script:SliceSince -UntilUtc $script:SliceUntil).Verdict | Should -Be 'untested'
    }

    It 'whole retained log (depth 0): its oldest line is AFTER the close => quiet — nothing at-or-before the close exists any more (a recreated container)' {
        $oldest = @{ Ok = $true; FirstTs = '2026-10-05T19:50:00.000000000Z'; Depth = 0; Reason = 'first line' }
        $c = Test-DockerLogsEmptySlice -TailOldest $oldest -SliceProbe $null -SinceUtc $script:SliceSince -UntilUtc $script:SliceUntil
        $c.Verdict | Should -Be 'coherent-silent'
        $c.Depth | Should -Be 0
        $c.Reason | Should -Match 'retained log starts at 2026-10-05T19:50:00\.000000000Z, after --until 2026-10-05T19:45:00\.000Z'
    }

    It '#1619 b: WHERE the log begins is said by the depth-0 quiet answer ALONE, at millisecond width - no rung, no stale, no untested verdict carries it' {
        $quiet = @{ Exited = $true; Code = 0; Lines = @(); ErrorText = '' }
        $stale = @{ Exited = $true; Code = 0; Lines = @($script:SliceArmed); ErrorText = '' }
        $wholeAfter = @{ Ok = $true; FirstTs = '2026-10-05T19:50:00.000000000Z'; Depth = 0; Reason = 'first line' }
        (Test-DockerLogsEmptySlice -TailOldest $wholeAfter -SliceProbe $null -SinceUtc $script:SliceSince -UntilUtc $script:SliceUntil)['RetainedStartUtc'] | Should -Be '2026-10-05T19:50:00.000Z'
        # every other answer: no such key. A depth that does not reach the
        # close knows nothing about where the log begins, and a verdict that
        # is not a measurement has no business moving anything.
        $others = @(
            @{ Name = 'a rung that does not reach the close'; Oldest = @{ Ok = $true; FirstTs = '2026-10-05T19:46:00.000000000Z'; Depth = 100; Reason = 'first line' }; Slice = $quiet }
            @{ Name = 'a rung that covers a quiet slice'; Oldest = @{ Ok = $true; FirstTs = '2026-10-05T19:44:10.000000000Z'; Depth = 100; Reason = 'first line' }; Slice = $quiet }
            @{ Name = 'a rung that covers a stale slice'; Oldest = @{ Ok = $true; FirstTs = '2026-10-05T19:44:10.000000000Z'; Depth = 100; Reason = 'first line' }; Slice = $stale }
            @{ Name = 'the whole log, deeper than the ladder'; Oldest = @{ Ok = $true; FirstTs = '2026-10-05T19:00:00.000000000Z'; Depth = 0; Reason = 'first line' }; Slice = $null }
            @{ Name = 'the whole log, a probe that gave no answer'; Oldest = @{ Ok = $false; FirstTs = ''; Depth = 0; Reason = 'no stamped line before the 3s bound' }; Slice = $null }
            @{ Name = 'the whole log, absent'; Oldest = $null; Slice = $null }
        )
        foreach ($o in $others) {
            $c = Test-DockerLogsEmptySlice -TailOldest $o.Oldest -SliceProbe $o.Slice -SinceUtc $script:SliceSince -UntilUtc $script:SliceUntil
            ($c.Keys -contains 'RetainedStartUtc') | Should -Be $false -Because $o.Name
        }
    }

    It 'whole retained log (depth 0): oldest line at-or-before the close and no rung covered it => untested, NOT quiet — deeper than the ladder is not an answer' {
        $oldest = @{ Ok = $true; FirstTs = '2026-10-05T19:00:00.000000000Z'; Depth = 0; Reason = 'first line' }
        $c = Test-DockerLogsEmptySlice -TailOldest $oldest -SliceProbe $null -SinceUtc $script:SliceSince -UntilUtc $script:SliceUntil
        $c.Verdict | Should -Be 'untested'
        ($c.Keys -contains 'DepthProbeNeeded') | Should -Be $false
        $c.Reason | Should -Match 'deeper than the ladder'
        # #1701: the module marks this outcome as the exhausted ladder - the
        # collector's adjudication gate keys on it (and on nothing else).
        $c['LadderExhausted'] | Should -Be $true
    }

    It 'an unparseable since, until or probe instant is untested' {
        $oldest = @{ Ok = $true; FirstTs = '2026-10-05T19:44:10.000000000Z'; Depth = 100; Reason = 'first line' }
        $slice = @{ Exited = $true; Code = 0; Lines = @(); ErrorText = '' }
        (Test-DockerLogsEmptySlice -TailOldest $oldest -SliceProbe $slice -SinceUtc 'not-a-date' -UntilUtc $script:SliceUntil).Verdict | Should -Be 'untested'
        (Test-DockerLogsEmptySlice -TailOldest $oldest -SliceProbe $slice -SinceUtc $script:SliceSince -UntilUtc 'not-a-date').Verdict | Should -Be 'untested'
        $badOldest = @{ Ok = $true; FirstTs = 'garbage'; Depth = 100; Reason = 'first line' }
        (Test-DockerLogsEmptySlice -TailOldest $badOldest -SliceProbe $slice -SinceUtc $script:SliceSince -UntilUtc $script:SliceUntil).Verdict | Should -Be 'untested'
    }

    It 'a probe object that carries no Depth is a rung, never the whole log ([int]$null is 0 on both interpreters)' {
        # Depth 0 means "the whole retained log" and changes the verdict
        # (uncovered => quiet). An absent Depth cast to int would read 0.
        $oldest = @{ Ok = $true; FirstTs = '2026-10-05T19:46:00.000000000Z'; Reason = 'first line' }
        $slice = @{ Exited = $true; Code = 0; Lines = @(); ErrorText = '' }
        $c = Test-DockerLogsEmptySlice -TailOldest $oldest -SliceProbe $slice -SinceUtc $script:SliceSince -UntilUtc $script:SliceUntil
        $c.Verdict | Should -Be 'untested'
        ($c['DepthProbeNeeded']) | Should -Be $true
    }
}

Describe 'Get-FailoverInstanceAttribution (#782 — the journal survives its own restarts)' {
    # Measured in the 30/10 hub incident (#779 §3): lines time-stamped
    # 09:18-09:58Z were attributed to ca6c14b5…, an instance that only
    # STARTED at 10:32:01Z. The collect-time id is the wrong id exactly across
    # a restart — the one place the journal exists to date. These pins hold
    # the StartedAt split and the never-guess degradation.

    BeforeAll {
        $script:PrevInstance    = 'f4e2d1c0-9b8a-4c7d-8e6f-1a2b3c4d5e6f'
        $script:CurrentInstance = 'c0ba8264-1111-4222-8333-444455556666'
    }

    It 'AC1 fake restart: strictly before StartedAt keeps the PREVIOUS id, at-or-after takes the new one' {
        $events = @(
            (ConvertFrom-DockerLogLine -Line '2026-10-05T09:18:04.000000000Z [Failover] ARMED bucket glm-coding (sonnet nominal) ttl=10min')
            (ConvertFrom-DockerLogLine -Line '2026-10-05T10:32:01.500000000Z [Failover] step-skip busy: mmc@MiniMax-M3.1-Flash — plan concurrency, not a failure')
            (ConvertFrom-DockerLogLine -Line '2026-10-05T10:45:12.000000000Z [Failover] DISARMED bucket glm-coding -> probing nominals')
        )
        # StartedAt rendered at tenth-of-a-second width, the boundary line at
        # nano width: same instant, two renderings — AT the boundary => new id.
        $a = @(Get-FailoverInstanceAttribution -Events $events -CurrentInstanceId $script:CurrentInstance -PreviousInstanceId $script:PrevInstance -InstanceChanged $true -StartedAtUtc '2026-10-05T10:32:01.5Z')
        $a.Count | Should -Be 3
        $a[0].Id | Should -Be $script:PrevInstance
        $a[0].Source | Should -Be 'started-at'
        $a[1].Id | Should -Be $script:CurrentInstance
        $a[1].Source | Should -Be 'started-at'
        $a[2].Id | Should -Be $script:CurrentInstance
    }

    It 'REPLAY 31/10: hub restart StartedAt 05:35:57Z — outage-window markers keep the dead instance, post-boot markers take the new one' {
        # The dispatch asked this exact departure replayed: the hub's WSL came
        # back at 05:35:57Z on 31/10 and the container with it, so the tick
        # that discovered the new instanceId ingested BOTH sides of the boot.
        $events = @(
            (ConvertFrom-DockerLogLine -Line '2026-10-31T05:13:27.100000000Z [Failover] ARMED bucket minimax-plan (haiku nominal) ttl=10min')
            (ConvertFrom-DockerLogLine -Line '2026-10-31T05:35:57.361538999Z [Failover] step-skip busy: mmc@MiniMax-M3.1-Flash — plan concurrency, not a failure')
            (ConvertFrom-DockerLogLine -Line '2026-10-31T05:36:41.000000000Z [Failover] CLOSED bucket glm-coding — nominal healthy again')
        )
        # inspect renders StartedAt at microsecond width here, the log lines
        # are nanosecond width — the split must compare chronologically.
        $a = @(Get-FailoverInstanceAttribution -Events $events -CurrentInstanceId $script:CurrentInstance -PreviousInstanceId $script:PrevInstance -InstanceChanged $true -StartedAtUtc '2026-10-31T05:35:57.361538Z')
        $a[0].Id | Should -Be $script:PrevInstance
        $a[1].Id | Should -Be $script:CurrentInstance   # .361538999 is AFTER .361538000
        $a[2].Id | Should -Be $script:CurrentInstance
    }

    It 'mixed fraction widths compare CHRONOLOGICALLY, not lexicographically (.1Z vs .11Z — plain -lt on strings gets this wrong)' {
        $events = @(
            (ConvertFrom-DockerLogLine -Line '2026-10-05T10:32:01.09Z [Failover] DISARMED bucket glm-coding -> probing nominals')
            (ConvertFrom-DockerLogLine -Line '2026-10-05T10:32:01.11Z [Failover] ARMED bucket glm-coding (sonnet nominal) ttl=10min')
        )
        $a = @(Get-FailoverInstanceAttribution -Events $events -CurrentInstanceId $script:CurrentInstance -PreviousInstanceId $script:PrevInstance -InstanceChanged $true -StartedAtUtc '2026-10-05T10:32:01.1Z')
        $a[0].Id | Should -Be $script:PrevInstance      # 0.09s < 0.10s
        $a[1].Id | Should -Be $script:CurrentInstance    # 0.11s > 0.10s
    }

    It 'AC2a StartedAt UNREADABLE (docker refused — empty string): NO id is fabricated' {
        $events = @((ConvertFrom-DockerLogLine -Line '2026-10-05T09:18:04.000000000Z [Failover] ARMED bucket glm-coding (sonnet nominal) ttl=10min'))
        $a = @(Get-FailoverInstanceAttribution -Events $events -CurrentInstanceId $script:CurrentInstance -PreviousInstanceId $script:PrevInstance -InstanceChanged $true -StartedAtUtc '')
        $a[0].Id | Should -Be ''
        $a[0].Source | Should -Be 'unattributed'
    }

    It 'AC2b StartedAt MALFORMED (not an RFC3339 instant): same refusal, no guess' {
        $events = @((ConvertFrom-DockerLogLine -Line '2026-10-05T09:18:04.000000000Z [Failover] ARMED bucket glm-coding (sonnet nominal) ttl=10min'))
        $a = @(Get-FailoverInstanceAttribution -Events $events -CurrentInstanceId $script:CurrentInstance -PreviousInstanceId $script:PrevInstance -InstanceChanged $true -StartedAtUtc 'not-a-date')
        $a[0].Id | Should -Be ''
        $a[0].Source | Should -Be 'unattributed'
    }

    It 'a line whose own ts cannot be normalized is unattributed too (defensive — the split never fabricates)' {
        $events = @(@{ Ts = 'garbage'; Rest = '[Failover] ARMED bucket glm-coding (sonnet nominal) ttl=10min' })
        $a = @(Get-FailoverInstanceAttribution -Events $events -CurrentInstanceId $script:CurrentInstance -PreviousInstanceId $script:PrevInstance -InstanceChanged $true -StartedAtUtc '2026-10-05T10:32:01.5Z')
        $a[0].Id | Should -Be ''
        $a[0].Source | Should -Be 'unattributed'
    }

    It 'a STABLE tick attributes every line to the current instance, source collect-instant (the trivially-true case)' {
        $events = @(
            (ConvertFrom-DockerLogLine -Line '2026-10-05T19:20:31.123456789Z [Failover] ARMED bucket glm-coding (sonnet nominal) ttl=10min')
            (ConvertFrom-DockerLogLine -Line '2026-10-05T19:21:02.987654321Z [Failover] DWELL sonnet session 8f2c…9a yielded — nominal recovered 74s ago')
        )
        $a = @(Get-FailoverInstanceAttribution -Events $events -CurrentInstanceId $script:CurrentInstance -PreviousInstanceId $script:PrevInstance -InstanceChanged $false -StartedAtUtc '')
        $a.Count | Should -Be 2
        foreach ($x in $a) {
            $x.Id | Should -Be $script:CurrentInstance
            $x.Source | Should -Be 'collect-instant'
        }
    }

    It 'ConvertTo-Rfc3339NanoKey: pads, truncates and refuses — $null for anything not an RFC3339 UTC instant' {
        ConvertTo-Rfc3339NanoKey -Value '2026-10-05T10:32:01.5Z' | Should -Be '2026-10-05T10:32:01.500000000Z'
        ConvertTo-Rfc3339NanoKey -Value '2026-10-05T10:32:01Z' | Should -Be '2026-10-05T10:32:01.000000000Z'
        ConvertTo-Rfc3339NanoKey -Value '2026-10-05T10:32:01.123456789123Z' | Should -Be '2026-10-05T10:32:01.123456789Z'
        ConvertTo-Rfc3339NanoKey -Value 'not-a-date' | Should -BeNullOrEmpty
        ConvertTo-Rfc3339NanoKey -Value '' | Should -BeNullOrEmpty
        ConvertTo-Rfc3339NanoKey -Value '2026-10-05T10:32:01.5+01:00' | Should -BeNullOrEmpty
    }

    It 'the GLUE consults the attribution on every write, stamps instanceIdSource, and pays for inspect ONLY on a change tick (red if the wiring is deleted)' {
        $path = Join-Path $script:ScriptsRoot 'failover-events-collect.ps1'
        $text = [System.IO.File]::ReadAllText($path)
        ($text -match 'Get-FailoverInstanceAttribution') | Should -Be $true
        ($text -match 'instanceIdSource') | Should -Be $true
        ($text -match [regex]::Escape('{{.State.StartedAt}}')) | Should -Be $true
        # #1247: the inspect is ALSO gated on the budget left — still never on a
        # stable tick whose start is known. #1701: $bootWanted is the instance
        # change OR a pending boot start that no tick has read yet.
        # #1816 AC2: the tick's 'inspect' phase mark opens between the gate and
        # the call — the gate still opens on the call itself.
        ($text -match 'if \(\$bootWanted -and \$inspectBound\.Run\)\s*\{\s*\r?\n\s*(?:\$phaseMarks = @\(Add-CollectorPhaseMark -Marks \$phaseMarks -Phase ''inspect'' -ElapsedSec \(Get-CollectorElapsedSec\)\)\s*\r?\n\s*)?\$ins = Invoke-DockerEventsBounded') | Should -Be $true
        ($text -match '\$bootWanted\s*=\s*\(\$instanceChanged -or \(\$null -ne \$pendingBoot -and \$bootPendingStart -eq ''''\)\)') | Should -Be $true
    }
}

Describe 'the collector bounds itself and says where it is (#1247)' {
    # The drain of 28/11 killed the collector at its 120 s bound: both output
    # files 0 bytes, the state file untouched, nothing to say WHERE it was. The
    # collector chained a 5 s health probe and three docker calls of 60 s each
    # (worst case 185 s > 120 s), wrote only at the very end, and read a
    # `docker logs` killed at its bound as a complete window. These pins hold
    # the four answers: bounds derived from -BudgetSec, a start line and one
    # step line per step on stdout as they happen, a killed `docker logs` that
    # is NOT a measurement, and a watermark that only moves on a measured tick.
    BeforeAll {
        $script:CollectorPath = Join-Path $script:ScriptsRoot 'failover-events-collect.ps1'
        $tk = $null; $pe = $null
        $script:CollectorAst = [System.Management.Automation.Language.Parser]::ParseFile($script:CollectorPath, [ref]$tk, [ref]$pe)
        $script:CollectorParseErrorCount = @($pe).Count
        # The two pure helpers are lifted from the collector's own text, so the
        # pins below exercise the code that runs, not a copy of it.
        foreach ($fnName in @('Get-CollectorCallBound', 'Format-CollectorStepLine', 'Get-CollectorIoPriorityResult', 'Format-CollectorIoPriorityDetail', 'Add-CollectorPhaseMark', 'Get-CollectorPhaseMarks', 'Get-CollectorPhaseDurations', 'Get-CollectorPhaseSpan', 'Get-CollectorPhaseSeconds')) {
            $fn = $script:CollectorAst.Find({ param($x) $x -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $x.Name -eq $fnName }, $true)
            if ($null -eq $fn) { throw ("collector function '{0}' not found - the #1247 pins below would test nothing" -f $fnName) }
            . ([scriptblock]::Create($fn.Extent.Text))
        }

        function Get-CollectorCommands([string]$Name) {
            return @($script:CollectorAst.FindAll({ param($x) $x -is [System.Management.Automation.Language.CommandAst] -and $x.GetCommandName() -eq $Name }, $true))
        }
        function Get-ArgumentAfter($Command, [string]$Parameter) {
            $els = $Command.CommandElements
            for ($i = 0; $i -lt $els.Count; $i++) {
                if ($els[$i] -is [System.Management.Automation.Language.CommandParameterAst] -and $els[$i].ParameterName -eq $Parameter) {
                    if ($null -ne $els[$i].Argument) { return $els[$i].Argument.Extent.Text }
                    if ($i + 1 -lt $els.Count) { return $els[$i + 1].Extent.Text }
                }
            }
            return $null
        }
        function Test-InsideFunction($Node) {
            $p = $Node.Parent
            while ($null -ne $p) {
                if ($p -is [System.Management.Automation.Language.FunctionDefinitionAst]) { return $true }
                $p = $p.Parent
            }
            return $false
        }
    }

    It 'a call bound is min(cap, budget left): the cap while there is room, the remainder once there is not' {
        $b = Get-CollectorCallBound -BudgetSec 100 -ElapsedSec 1 -CapSec 60
        $b.Run | Should -Be $true
        $b.TimeoutSec | Should -Be 60
        $b = Get-CollectorCallBound -BudgetSec 100 -ElapsedSec 70 -CapSec 60
        $b.Run | Should -Be $true
        $b.TimeoutSec | Should -Be 30
        $b = Get-CollectorCallBound -BudgetSec 100 -ElapsedSec 98 -CapSec 60
        $b.Run | Should -Be $true
        $b.TimeoutSec | Should -Be 2
    }

    It 'below the floor the call is NOT made: a 0 s bound would be a kill on arrival' {
        $b = Get-CollectorCallBound -BudgetSec 100 -ElapsedSec 98.5 -CapSec 60
        $b.Run | Should -Be $false
        $b.TimeoutSec | Should -Be 0
        $b = Get-CollectorCallBound -BudgetSec 100 -ElapsedSec 130 -CapSec 60
        $b.Run | Should -Be $false
        $b.RemainingSec | Should -Be 0
    }

    It 'the worst case of EVERY bounded call, each burning its whole bound, still fits the budget — whatever their number (it was 185 s)' {
        # #1454: the empty-slice ladder took the bounded calls from four to
        # eleven. The caps are read from the collector's own AST so the pin
        # does not depend on knowing the count: a call added without a
        # literal cap turns it red instead of staying uncounted.
        $caps = @()
        # The ladder (#1454) passes -CapSec $DockerTimeoutSec rather than a
        # literal: resolve that parameter's own default from the collector's
        # text, so the count stays honest instead of skipping three calls.
        $dockerCap = $null
        $dp = @($script:CollectorAst.ParamBlock.Parameters | Where-Object { $_.Name.VariablePath.UserPath -eq 'DockerTimeoutSec' })
        if ($dp.Count -eq 1) { $dockerCap = [int]$dp[0].DefaultValue.Value }
        foreach ($c in @(Get-CollectorCommands 'Get-CollectorCallBound')) {
            $raw = Get-ArgumentAfter $c 'CapSec'
            $raw | Should -Not -BeNullOrEmpty
            if ($raw -eq '$DockerTimeoutSec') {
                $dockerCap | Should -Not -BeNullOrEmpty
                $caps += $dockerCap
            } else {
                $raw | Should -Match '^\d+$'
                $caps += [int]$raw
            }
        }
        $caps.Count | Should -BeGreaterOrEqual 4
        $elapsed = 0.0
        foreach ($cap in $caps) {
            $b = Get-CollectorCallBound -BudgetSec 100 -ElapsedSec $elapsed -CapSec $cap
            if ($b.Run) { $elapsed += $b.TimeoutSec }
        }
        $elapsed | Should -BeLessOrEqual 100
    }

    It 'the default budget sits UNDER the drain tick bound, at every site the drain declares that bound' {
        $p = @($script:CollectorAst.ParamBlock.Parameters | Where-Object { $_.Name.VariablePath.UserPath -eq 'BudgetSec' })
        $p.Count | Should -Be 1
        $budget = [int]$p[0].DefaultValue.Value
        $drainPath = Join-Path $script:ScriptsRoot 'claudish-drain.ps1'
        $tk = $null; $pe = $null
        $drainAst = [System.Management.Automation.Language.Parser]::ParseFile($drainPath, [ref]$tk, [ref]$pe)
        $bounds = @($drainAst.FindAll({ param($x) $x -is [System.Management.Automation.Language.ParameterAst] -and $x.Name.VariablePath.UserPath -eq 'FailoverTickTimeoutSec' }, $true))
        $bounds.Count | Should -BeGreaterOrEqual 1
        foreach ($b in $bounds) { [int]$b.DefaultValue.Value | Should -BeGreaterThan $budget }
    }

    # ---- #1816 AC2: the phase seconds of a tick --------------------------------
    # The hub's 30-minute ticks died at the tail ladder (#1816) and the record
    # could not say which call was costly: it held the door-1 read's seconds
    # and the whole tick's, nothing between. The marks below are taken at the
    # phases' own edges; these pins hold the arithmetic and the rule that a
    # phase that never opened reads -1 (NOT MEASURED), never 0.

    It '#1816 AC2: a phase lasts from its own mark to the next one, the last one to the end - rounded to 0.1 s, and a phase that never opened is ABSENT from the table, not zero' {
        $m = @()
        $m = @(Add-CollectorPhaseMark -Marks $m -Phase 'setup' -ElapsedSec 0.0)
        $m = @(Add-CollectorPhaseMark -Marks $m -Phase 'door1' -ElapsedSec 0.44)
        $m = @(Add-CollectorPhaseMark -Marks $m -Phase 'ladder' -ElapsedSec 2.0)
        $m = @(Add-CollectorPhaseMark -Marks $m -Phase 'attribution' -ElapsedSec 96.26)
        $d = Get-CollectorPhaseDurations -Marks $m -TotalSec 100.04
        $d.Contains('setup') | Should -Be $true
        $d['setup'] | Should -Be 0.4
        $d['door1'] | Should -Be 1.6          # 2.0 - 0.44 = 1.56 -> 1.6
        $d['ladder'] | Should -Be 94.3         # 96.26 - 2.0 = 94.26 -> 94.3
        $d['attribution'] | Should -Be 3.8     # 100.04 - 96.26 = 3.78 -> 3.8
        # never opened: ABSENT, and Get-CollectorPhaseSeconds says -1
        $d.Contains('post') | Should -Be $false
        Get-CollectorPhaseSeconds -Marks $m -Phase 'post' -TotalSec 100.04 | Should -Be ([double]-1)
        Get-CollectorPhaseSeconds -Marks $m -Phase 'ladder' -TotalSec 100.04 | Should -Be 94.3
        # the table is ORDERED: the keys come back in the order the marks were taken
        (@($d.Keys) -join ',') | Should -Be 'setup,door1,ladder,attribution'
        # no second is invented and none is dropped: the durations add up to
        # the tick's length, to within one rounding per phase
        $sum = 0.0
        foreach ($k in @($d.Keys)) { $sum += [double]$d[$k] }
        [Math]::Abs($sum - 100.04) | Should -BeLessOrEqual 0.25
        # a measured ZERO exists: two boundaries taken at the same instant
        $z = @()
        $z = @(Add-CollectorPhaseMark -Marks $z -Phase 'a' -ElapsedSec 5.0)
        $z = @(Add-CollectorPhaseMark -Marks $z -Phase 'b' -ElapsedSec 5.0)
        $dz = Get-CollectorPhaseDurations -Marks $z -TotalSec 5.0
        $dz['a'] | Should -Be 0.0
        $dz['b'] | Should -Be 0.0
        # an empty ledger is an empty table
        (Get-CollectorPhaseDurations -Marks @() -TotalSec 10.0).Count | Should -Be 0
    }

    It '#1816 AC2: a malformed mark is dropped, never fatal - null, blank name, negative or unparsable instant - and an instant that contradicts the order of the marks is not trusted' {
        $good = [PSCustomObject]@{ Phase = 'setup'; AtSec = 0.5 }
        $bad = @(
            $null,
            [PSCustomObject]@{ Phase = ''; AtSec = 1.0 },
            [PSCustomObject]@{ Phase = '   '; AtSec = 1.0 },
            [PSCustomObject]@{ Phase = 'neg'; AtSec = -0.01 },
            [PSCustomObject]@{ Phase = 'junk'; AtSec = 'abc' },
            'not-a-mark'
        )
        $kept = @(Get-CollectorPhaseMarks -Marks (@($good) + $bad))
        $kept.Count | Should -Be 1
        $kept[0]['Phase'] | Should -Be 'setup'
        # the same marks, as the durations read them
        $d = Get-CollectorPhaseDurations -Marks (@($good) + $bad) -TotalSec 2.5
        $d.Contains('setup') | Should -Be $true
        $d['setup'] | Should -Be 2.0
        foreach ($n in @('', '   ', 'neg', 'junk')) { $d.Contains($n) | Should -Be $false }
        # a mark whose instant is EARLIER than the one taken before it
        # contradicts the clock: the order of the marks is what is known, so
        # that instant is dropped and the phase stays absent
        $rev = @()
        $rev = @(Add-CollectorPhaseMark -Marks $rev -Phase 'a' -ElapsedSec 5.0)
        $rev = @(Add-CollectorPhaseMark -Marks $rev -Phase 'b' -ElapsedSec 3.0)
        $rev = @(Add-CollectorPhaseMark -Marks $rev -Phase 'c' -ElapsedSec 8.0)
        $dr = Get-CollectorPhaseDurations -Marks $rev -TotalSec 9.0
        $dr.Contains('b') | Should -Be $false
        $dr['a'] | Should -Be 3.0
        $dr['c'] | Should -Be 1.0
        Get-CollectorPhaseSeconds -Marks $rev -Phase 'b' -TotalSec 9.0 | Should -Be ([double]-1)
    }

    It '#1816 AC2: a span is measured between two boundaries that were both taken, in order - else -1; a repeated phase name adds' {
        $m = @()
        $m = @(Add-CollectorPhaseMark -Marks $m -Phase 'ladder' -ElapsedSec 2.0)
        $m = @(Add-CollectorPhaseMark -Marks $m -Phase 'rung-judge@100' -ElapsedSec 2.5)
        $m = @(Add-CollectorPhaseMark -Marks $m -Phase 'attribution' -ElapsedSec 96.0)
        $m = @(Add-CollectorPhaseMark -Marks $m -Phase 'post' -ElapsedSec 99.5)
        # ladder -> attribution
        (Get-CollectorPhaseSpan -Marks $m -FromPhase 'ladder' -ToPhase 'attribution') | Should -Be 94.0
        # attribution -> the end
        (Get-CollectorPhaseSpan -Marks $m -FromPhase 'attribution' -TotalSec 100.0) | Should -Be 4.0
        # a boundary that was never taken: NOT MEASURED
        (Get-CollectorPhaseSpan -Marks $m -FromPhase 'nope' -ToPhase 'attribution') | Should -Be ([double]-1)
        (Get-CollectorPhaseSpan -Marks $m -FromPhase 'ladder' -ToPhase 'nope') | Should -Be ([double]-1)
        (Get-CollectorPhaseSpan -Marks $m -FromPhase 'attribution') | Should -Be ([double]-1)
        # the end named before the phase opens is not a measurement either
        (Get-CollectorPhaseSpan -Marks $m -FromPhase 'post' -TotalSec 90.0) | Should -Be ([double]-1)
        # a -ToPhase taken BEFORE -FromPhase does not close the span
        $sw = @()
        $sw = @(Add-CollectorPhaseMark -Marks $sw -Phase 'attribution' -ElapsedSec 1.0)
        $sw = @(Add-CollectorPhaseMark -Marks $sw -Phase 'ladder' -ElapsedSec 5.0)
        (Get-CollectorPhaseSpan -Marks $sw -FromPhase 'ladder' -ToPhase 'attribution') | Should -Be ([double]-1)
        # repeated name: the seconds add
        $r = @()
        $r = @(Add-CollectorPhaseMark -Marks $r -Phase 'x' -ElapsedSec 1.0)
        $r = @(Add-CollectorPhaseMark -Marks $r -Phase 'y' -ElapsedSec 2.0)
        $r = @(Add-CollectorPhaseMark -Marks $r -Phase 'x' -ElapsedSec 4.0)
        $dd = Get-CollectorPhaseDurations -Marks $r -TotalSec 6.0
        $dd['x'] | Should -Be 3.0   # (2-1) + (6-4)
        $dd['y'] | Should -Be 2.0
    }

    It '#1816 AC2: the ordered table survives the state file round-trip (ConvertTo-Json -Depth 6, re-parsed) with its keys and its order' {
        $m = @()
        $m = @(Add-CollectorPhaseMark -Marks $m -Phase 'setup' -ElapsedSec 0.1)
        $m = @(Add-CollectorPhaseMark -Marks $m -Phase 'door1' -ElapsedSec 0.9)
        $m = @(Add-CollectorPhaseMark -Marks $m -Phase 'rung-judge@100' -ElapsedSec 1.2)
        $d = Get-CollectorPhaseDurations -Marks $m -TotalSec 95.3
        $record = [PSCustomObject]@{ ElapsedSec = 95.3; PhasesSec = $d }
        $state = [PSCustomObject]@{ Last = $record; History = @($record) }
        $json = $state | ConvertTo-Json -Depth 6
        $json | Should -Match '"PhasesSec"\s*:\s*\{'
        $back = $json | ConvertFrom-Json
        $names = @($back.Last.PhasesSec.PSObject.Properties.Name)
        ($names -join ',') | Should -Be 'setup,door1,rung-judge@100'
        $back.Last.PhasesSec.setup | Should -Be 0.8
        $back.Last.PhasesSec.'rung-judge@100' | Should -Be 94.1
        # and a History entry, one level deeper, carries it too
        $h = @($back.History)
        $h.Count | Should -Be 1
        ($h[0].PhasesSec.PSObject.Properties.Name -join ',') | Should -Be 'setup,door1,rung-judge@100'
    }

    It '#1816 AC2: the phase helpers are PURE - no cmdlet, no file, no sleep, no clock of their own: the instrument cannot own the tick it measures' {
        foreach ($fnName in @('Add-CollectorPhaseMark', 'Get-CollectorPhaseMarks', 'Get-CollectorPhaseDurations', 'Get-CollectorPhaseSpan', 'Get-CollectorPhaseSeconds')) {
            $fn = $script:CollectorAst.Find({ param($x) $x -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $x.Name -eq $fnName }, $true)
            $fn | Should -Not -Be $null
            (Test-InsideFunction $fn) | Should -Be $false
            $cmds = @($fn.FindAll({ param($x) $x -is [System.Management.Automation.Language.CommandAst] }, $true))
            # the helpers call each other (Get-CollectorPhaseMarks, -Durations) and nothing else
            $foreign = @($cmds | Where-Object { $_.GetCommandName() -notin @('Get-CollectorPhaseMarks', 'Get-CollectorPhaseDurations') })
            ($foreign.Count -eq 0) | Should -Be $true
            # no member call either: no [System.IO.File], no [System.Threading.Thread]::Sleep, no Stopwatch
            $static = @($fn.FindAll({ param($x) $x -is [System.Management.Automation.Language.InvokeMemberExpressionAst] -and $x.Static }, $true) | ForEach-Object { $_.Expression.Extent.Text })
            $foreignMembers = @($static | Where-Object { $_ -notin @('[string]', '[Math]') })
            ($foreignMembers.Count -eq 0) | Should -Be $true
        }
    }

    It '#1816 AC2: the marks are taken on the tick clock, at script level, each with a named phase - and the clock helper reads the one stopwatch' {
        $calls = @(Get-CollectorCommands 'Add-CollectorPhaseMark')
        $calls.Count | Should -Be 22
        # every mark reads the clock, never a derived figure or a constant
        foreach ($c in $calls) {
            (Get-ArgumentAfter $c 'ElapsedSec') | Should -Be '(Get-CollectorElapsedSec)'
            $ph = Get-ArgumentAfter $c 'Phase'
            $ph | Should -Not -Be $null
            # a literal name, or ('<prefix>@{0}' -f <a depth>): never a variable
            ($ph -match "^'[a-z0-9@-]+'$" -or $ph -match "^\('[a-z-]+@\{0\}m?' -f \`$(depth|fitK|reachDepth|spanMin|reachFitDepth)\)$") | Should -Be $true
            # the mark does not steal the tick's output: it is assigned to the
            # ledger, and to nothing else (a bare call would print its mark
            # on stdout, between two step lines). A PipelineAst IS a
            # StatementAst, so the walk goes up to the assignment itself.
            $stmt = $c.Parent
            while ($null -ne $stmt -and $stmt -isnot [System.Management.Automation.Language.AssignmentStatementAst]) { $stmt = $stmt.Parent }
            $stmt | Should -BeOfType [System.Management.Automation.Language.AssignmentStatementAst]
            $stmt.Left.VariablePath.UserPath | Should -Be 'phaseMarks'
            $inner = @($stmt.FindAll({ param($x) $x -is [System.Management.Automation.Language.CommandAst] }, $true))
            (@($inner | Where-Object { $_.GetCommandName() -eq 'Add-CollectorPhaseMark' })).Count | Should -Be 1
            # its clock reading is the ONLY other command in that statement
            (@($inner | Where-Object { $_.GetCommandName() -notin @('Add-CollectorPhaseMark', 'Get-CollectorElapsedSec') })).Count | Should -Be 0
            (Test-InsideFunction $c) | Should -Be $false
        }
        # the fixed boundaries of the tick, in the order the tick takes them
        $static = @($calls | ForEach-Object { Get-ArgumentAfter $_ 'Phase' } | Where-Object { $_ -match "^'" } | ForEach-Object { $_.Trim("'") })
        ($static -join ',') | Should -Be 'setup,door1,tail-probe,ladder,whole-log,attribution,parse,health,inspect,probes,cross,post'
        # the per-depth boundaries: the prefix names the call, the suffix the depth
        $dynamic = @($calls | ForEach-Object { Get-ArgumentAfter $_ 'Phase' } | Where-Object { $_ -match ' -f ' })
        $wantDynamic = @(
            '(''rung-slice@{0}'' -f $depth)',
            '(''rung-depth@{0}'' -f $depth)',
            '(''rung-judge@{0}'' -f $depth)',
            '(''fit-slice@{0}'' -f $fitK)',
            '(''fit-depth@{0}'' -f $fitK)',
            '(''fit-judge@{0}'' -f $fitK)',
            '(''reach@{0}'' -f $reachDepth)',
            '(''since-after@{0}'' -f $spanMin)',
            '(''reach-fit@{0}'' -f $reachFitDepth)',
            '(''since-before@{0}m'' -f $spanMin)'
        )
        ($dynamic -join '|') | Should -Be ($wantDynamic -join '|')
        # the clock is the one the budget is spent on
        $fn = $script:CollectorAst.Find({ param($x) $x -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $x.Name -eq 'Get-CollectorElapsedSec' }, $true)
        $fn.Body.Extent.Text.Trim() | Should -Be '{ return $TickClock.Elapsed.TotalSeconds }'
    }

    It '#1816 AC2: every mark sits at the edge of the call it times - a phase OPENS just before its bounded call, the adjudication CLOSES just after its probe - and the ledger is totalled once, before the record' {
        function Get-FeMarkStatement($MarkCall) {
            $s = $MarkCall.Parent
            while ($null -ne $s -and $s -isnot [System.Management.Automation.Language.AssignmentStatementAst]) { $s = $s.Parent }
            return $s
        }
        function Get-FeNeighbor($MarkCall, [int]$Step) {
            # the statement $Step places away from the mark's, in the same block
            $s = Get-FeMarkStatement $MarkCall
            $list = @($s.Parent.Statements)
            for ($k = 0; $k -lt $list.Count; $k++) {
                if ([object]::ReferenceEquals($list[$k], $s)) {
                    if ($k + $Step -lt 0 -or $k + $Step -ge $list.Count) { return $null }
                    return $list[$k + $Step]
                }
            }
            return $null
        }
        function Test-FeStatementCalls($Statement, [string]$Command) {
            if ($null -eq $Statement) { return $false }
            return (@($Statement.FindAll({ param($x) $x -is [System.Management.Automation.Language.CommandAst] -and $x.GetCommandName() -eq $Command }, $true)).Count -gt 0)
        }
        $calls = @(Get-CollectorCommands 'Add-CollectorPhaseMark')
        foreach ($row in @(
                @('door1', 1, 'Get-CollectorCallBound'),
                @('rung-slice@', 1, 'Invoke-DockerEventsBounded'),
                @('rung-depth@', 1, 'Get-DockerTailOldestLine'),
                @('rung-judge@', -1, 'Get-DockerTailOldestLine'),
                @('fit-slice@', 1, 'Invoke-DockerEventsBounded'),
                @('fit-depth@', 1, 'Get-DockerTailOldestLine'),
                @('fit-judge@', -1, 'Get-DockerTailOldestLine'),
                @('whole-log', 1, 'Get-CollectorCallBound'),
                @('parse', 1, 'ConvertFrom-DockerLogLine'),
                @('health', 1, 'Get-InstanceId'),
                @('inspect', 1, 'Invoke-DockerEventsBounded'),
                @('reach@', 1, 'Get-CollectorCallBound'),
                @('since-after@', 1, 'Get-CollectorCallBound'),
                @('reach-fit@', 1, 'Get-CollectorCallBound'),
                @('since-before@', 1, 'Get-CollectorCallBound'),
                @('cross', 1, 'Get-CollectorCallBound'))) {
            $hit = @($calls | Where-Object { $ph = Get-ArgumentAfter $_ 'Phase'; $ph.StartsWith("'" + $row[0]) -or $ph.StartsWith("('" + $row[0]) })
            $hit.Count | Should -Be 1 -Because ("one mark names the phase '{0}'" -f $row[0])
            $where = 'right after'
            if ($row[1] -gt 0) { $where = 'right before' }
            (Test-FeStatementCalls (Get-FeNeighbor $hit[0] $row[1]) $row[2]) | Should -Be $true -Because ("the mark '{0}' must sit {1} the statement that calls {2}" -f $row[0], $where, $row[2])
        }
        # setup opens after the clock and BEFORE the module import (the import
        # is part of the tick); door1 is the first bounded call of the read
        $all = [System.IO.File]::ReadAllText($script:CollectorPath)
        $setupAt = $all.IndexOf("`$phaseMarks = @(Add-CollectorPhaseMark -Marks `$phaseMarks -Phase 'setup'")
        $importAt = $all.IndexOf('Import-Module (Join-Path $PSScriptRoot')
        $clockAt = $all.IndexOf('$TickClock = [System.Diagnostics.Stopwatch]::StartNew()')
        $door1At = $all.IndexOf("`$phaseMarks = @(Add-CollectorPhaseMark -Marks `$phaseMarks -Phase 'door1'")
        foreach ($o in @($clockAt, $setupAt, $importAt, $door1At)) { $o | Should -BeGreaterThan -1 }
        ($clockAt -lt $setupAt) | Should -Be $true
        ($setupAt -lt $importAt) | Should -Be $true
        ($importAt -lt $door1At) | Should -Be $true
        # the ladder mark is the FIRST statement of the block that consults
        # it, so the ladder's own work is inside its span
        $ladder = @($calls | Where-Object { (Get-ArgumentAfter $_ 'Phase') -eq "'ladder'" })
        $ladder.Count | Should -Be 1
        $ls = Get-FeMarkStatement $ladder[0]
        ([object]::ReferenceEquals(@($ls.Parent.Statements)[0], $ls)) | Should -Be $true
        $ls.Parent.Parent | Should -BeOfType [System.Management.Automation.Language.IfStatementAst]
        ([object]::ReferenceEquals($ls.Parent.Parent.Clauses[0].Item2, $ls.Parent)) | Should -Be $true
        ($ls.Parent.Parent.Clauses[0].Item1.Extent.Text -match 'DepthProbeNeeded') | Should -Be $true
        # ONE reading of the clock totalled ONCE, each after the last mark and
        # before the record; the record itself before the state is built
        $nowAssigns = @($script:CollectorAst.FindAll({ param($x) $x -is [System.Management.Automation.Language.AssignmentStatementAst] -and $x.Left -is [System.Management.Automation.Language.VariableExpressionAst] -and $x.Left.VariablePath.UserPath -eq 'tickPhaseNow' }, $true))
        $nowAssigns.Count | Should -Be 1
        $durCalls = @(Get-CollectorCommands 'Get-CollectorPhaseDurations' | Where-Object { -not (Test-InsideFunction $_) })
        $durCalls.Count | Should -Be 1
        # the mark helper is never called from inside a function
        $fnCalls = @(Get-CollectorCommands 'Add-CollectorPhaseMark' | Where-Object { Test-InsideFunction $_ })
        $fnCalls.Count | Should -Be 0
        $recAssigns = @($script:CollectorAst.FindAll({ param($x) $x -is [System.Management.Automation.Language.AssignmentStatementAst] -and $x.Left -is [System.Management.Automation.Language.VariableExpressionAst] -and $x.Left.VariablePath.UserPath -eq 'record' }, $true))
        $recAssigns.Count | Should -Be 1
        $tickCalls = @(Get-CollectorCommands 'Add-DockerEventsTickRecord')
        $tickCalls.Count | Should -Be 1
        $lastMark = 0
        foreach ($c in $calls) { if ($c.Extent.EndOffset -gt $lastMark) { $lastMark = $c.Extent.EndOffset } }
        ($nowAssigns[0].Extent.StartOffset) | Should -BeGreaterThan $lastMark
        ($durCalls[0].Extent.StartOffset) | Should -BeGreaterThan $nowAssigns[0].Extent.EndOffset
        ($recAssigns[0].Extent.StartOffset) | Should -BeGreaterThan $durCalls[0].Extent.EndOffset
        ($tickCalls[0].Extent.StartOffset) | Should -BeGreaterThan $recAssigns[0].Extent.EndOffset
        # the post phase ends at that reading: its mark is the last of all
        $post = @($calls | Where-Object { (Get-ArgumentAfter $_ 'Phase') -eq "'post'" })
        $post.Count | Should -Be 1
        $post[0].Extent.EndOffset | Should -Be $lastMark
        $after = Get-FeNeighbor $post[0] 1
        $after | Should -BeOfType [System.Management.Automation.Language.AssignmentStatementAst]
        $after.Left.VariablePath.UserPath | Should -Be 'budgetExhaustedAfterRead'
    }

    It '#1816 AC2: the record carries the phase figures from ONE ledger and ONE clock reading - and nothing in the collector DECIDES on them' {
        $recAssigns = @($script:CollectorAst.FindAll({ param($x) $x -is [System.Management.Automation.Language.AssignmentStatementAst] -and $x.Left -is [System.Management.Automation.Language.VariableExpressionAst] -and $x.Left.VariablePath.UserPath -eq 'record' }, $true))
        $recAssigns.Count | Should -Be 1
        $right = $recAssigns[0].Right
        if ($right -is [System.Management.Automation.Language.PipelineAst]) { $right = @($right.PipelineElements)[0] }
        if ($right -is [System.Management.Automation.Language.CommandExpressionAst]) { $right = $right.Expression }
        $right | Should -BeOfType [System.Management.Automation.Language.ConvertExpressionAst]
        $ht = $right.Child
        $ht | Should -BeOfType [System.Management.Automation.Language.HashtableAst]
        $kv = @{}
        foreach ($pair in $ht.KeyValuePairs) {
            $v = $pair.Item2
            if ($v -is [System.Management.Automation.Language.PipelineAst]) { $v = @($v.PipelineElements)[0] }
            if ($v -is [System.Management.Automation.Language.CommandExpressionAst]) { $v = $v.Expression }
            $kv[$pair.Item1.Extent.Text] = $v.Extent.Text.Trim()
        }
        $kv['SetupSec'] | Should -Be "Get-CollectorPhaseSeconds -Marks `$phaseMarks -Phase 'setup' -TotalSec `$tickPhaseNow"
        $kv['Door1Sec'] | Should -Be "Get-CollectorPhaseSeconds -Marks `$phaseMarks -Phase 'door1' -TotalSec `$tickPhaseNow"
        $kv['TailProbeSec'] | Should -Be "Get-CollectorPhaseSeconds -Marks `$phaseMarks -Phase 'tail-probe' -TotalSec `$tickPhaseNow"
        $kv['LadderSec'] | Should -Be "Get-CollectorPhaseSpan -Marks `$phaseMarks -FromPhase 'ladder' -ToPhase 'attribution'"
        $kv['AfterLadderSec'] | Should -Be "Get-CollectorPhaseSpan -Marks `$phaseMarks -FromPhase 'attribution' -TotalSec `$tickPhaseNow"
        $kv['PhasesSec'] | Should -Be '$phaseDurations'
        # the total is the same clock, read after every figure above: no
        # phase can exceed its tick
        $kv['ElapsedSec'] | Should -Be '[Math]::Round((Get-CollectorElapsedSec), 1)'
        # each clock reading and each ledger is referenced exactly where the
        # pin above put it: nowhere else
        $refs = @($script:CollectorAst.FindAll({ param($x) $x -is [System.Management.Automation.Language.VariableExpressionAst] -and $x.VariablePath.UserPath -eq 'tickPhaseNow' }, $true))
        $refs.Count | Should -Be 6      # 1 assignment + 1 durations call + 4 fields (LadderSec is a span of two marks)
        $refs = @($script:CollectorAst.FindAll({ param($x) $x -is [System.Management.Automation.Language.VariableExpressionAst] -and $x.VariablePath.UserPath -eq 'phaseDurations' }, $true))
        $refs.Count | Should -Be 2      # 1 assignment + the PhasesSec field
        # no decision reads a figure: the six names are keys of the record
        # and are read NOWHERE in the collector (no `$record.LadderSec`, no
        # `$phaseDurations['...']` under an if)
        # Read through the AST, not through the text: a record COMMENT that
        # names a field ('LogsReadSec times the call alone') must not read as
        # a member access, and a state-file reader in another script is not a
        # decision of the tick.
        $reads = @($script:CollectorAst.FindAll({ param($x) $x -is [System.Management.Automation.Language.MemberExpressionAst] -and $x.Member -is [System.Management.Automation.Language.StringConstantExpressionAst] -and @('SetupSec', 'Door1Sec', 'TailProbeSec', 'LadderSec', 'AfterLadderSec', 'PhasesSec') -contains $x.Member.Value }, $true))
        $reads.Count | Should -Be 0 -Because 'a phase figure is to be READ in a state file, never an input of the tick'
        # the ledger is never indexed under a decision either: no if / loop
        # condition mentions it
        $conds = @($script:CollectorAst.FindAll({ param($x) $x -is [System.Management.Automation.Language.IfStatementAst] -or $x -is [System.Management.Automation.Language.LoopStatementAst] }, $true))
        foreach ($c in $conds) {
            $t = $c.Extent.Text
            # only the condition(s), not the body of an if
            $condText = ''
            if ($c -is [System.Management.Automation.Language.IfStatementAst]) {
                foreach ($cl in $c.Clauses) { $condText += ' ' + $cl.Item1.Extent.Text }
            } elseif ($c -is [System.Management.Automation.Language.LoopStatementAst] -and $null -ne $c.Condition) { $condText = $c.Condition.Extent.Text }
            ($condText -match 'phaseMarks|tickPhaseNow|phaseDurations') | Should -Be $false
        }
    }

    It '#1816 AC3: the record carries the ANSWERING rungs from ONE list the ladder fills, after the degenerate guard - and nothing in the collector DECIDES on them' {
        # the list: declared empty, and filled at exactly ONE place - inside the
        # ladder's foreach, after a degenerate rung was turned away (a rung
        # that answers from a smaller set is not a reach)
        $listAssigns = @($script:CollectorAst.FindAll({ param($x) $x -is [System.Management.Automation.Language.AssignmentStatementAst] -and $x.Left -is [System.Management.Automation.Language.VariableExpressionAst] -and $x.Left.VariablePath.UserPath -eq 'answeredRungs' }, $true))
        $listAssigns.Count | Should -Be 2
        ($listAssigns[0].Right.Extent.Text) | Should -Be '@()'
        ($listAssigns[1].Right.Extent.Text) | Should -Be '@($answeredRungs) + @($depth)'
        $add = $listAssigns[1]
        # the addition is guarded by the rung having an oldest line, and that
        # guard is the statement that holds it
        $ifClause = $add
        while ($null -ne $ifClause -and $ifClause -isnot [System.Management.Automation.Language.IfStatementAst]) { $ifClause = $ifClause.Parent }
        $ifClause | Should -BeOfType [System.Management.Automation.Language.IfStatementAst]
        ($ifClause.Clauses[0].Item1.Extent.Text -match '\$rungOldest -ne') | Should -Be $true
        $loop = $add
        while ($null -ne $loop -and $loop -isnot [System.Management.Automation.Language.ForEachStatementAst]) { $loop = $loop.Parent }
        $loop | Should -BeOfType [System.Management.Automation.Language.ForEachStatementAst]
        ($loop.Variable.Extent.Text) | Should -Be '$depth'
        $degen = @($script:CollectorAst.FindAll({ param($x) $x -is [System.Management.Automation.Language.CommandAst] -and $x.GetCommandName() -eq 'Test-DockerTailRungDegenerate' -and $x.Extent.StartOffset -ge $loop.Extent.StartOffset -and $x.Extent.EndOffset -le $loop.Extent.EndOffset }, $true))
        $degen.Count | Should -Be 1
        ($add.Extent.StartOffset) | Should -BeGreaterThan $degen[0].Extent.EndOffset
        # the deepest answering rung is the MAXIMUM of that list, taken by one
        # comparison loop - never an input of a decision of the tick
        $depthAssigns = @($script:CollectorAst.FindAll({ param($x) $x -is [System.Management.Automation.Language.AssignmentStatementAst] -and $x.Left -is [System.Management.Automation.Language.VariableExpressionAst] -and $x.Left.VariablePath.UserPath -eq 'answeredDepth' }, $true))
        $depthAssigns.Count | Should -Be 2
        ($depthAssigns[0].Right.Extent.Text) | Should -Be '0'
        ($depthAssigns[1].Extent.Text) | Should -Be '$answeredDepth = [int]$answeredRungDepth'
        $recAssigns = @($script:CollectorAst.FindAll({ param($x) $x -is [System.Management.Automation.Language.AssignmentStatementAst] -and $x.Left -is [System.Management.Automation.Language.VariableExpressionAst] -and $x.Left.VariablePath.UserPath -eq 'record' }, $true))
        $recAssigns.Count | Should -Be 1
        ($depthAssigns[1].Extent.EndOffset) | Should -BeLessThan $recAssigns[0].Extent.StartOffset
        # the record is ONE hashtable literal: the two new keys sit beside
        # SpanDepth, and they carry the list and its maximum
        $table = $null
        foreach ($t in @($script:CollectorAst.FindAll({ param($x) $x -is [System.Management.Automation.Language.HashtableAst] }, $true))) {
            $keys = @($t.KeyValuePairs | ForEach-Object { $_.Item1.Extent.Text })
            if ($keys -contains 'SpanDepth') { $table = $t }
        }
        $table | Should -Not -BeNullOrEmpty
        $kv = @{}
        foreach ($pair in $table.KeyValuePairs) {
            $v = $pair.Item2
            if ($v -is [System.Management.Automation.Language.PipelineAst]) { $v = @($v.PipelineElements)[0] }
            if ($v -is [System.Management.Automation.Language.CommandExpressionAst]) { $v = $v.Expression }
            $kv[$pair.Item1.Extent.Text] = $v.Extent.Text.Trim()
        }
        $kv['AnsweredRungs'] | Should -Be '@($answeredRungs)'
        $kv['AnsweredDepth'] | Should -Be '$answeredDepth'
        # no decision reads either: the two names are keys of the record and
        # are read NOWHERE in the collector
        $reads = @($script:CollectorAst.FindAll({ param($x) $x -is [System.Management.Automation.Language.MemberExpressionAst] -and $x.Member -is [System.Management.Automation.Language.StringConstantExpressionAst] -and @('AnsweredRungs', 'AnsweredDepth') -contains $x.Member.Value }, $true))
        $reads.Count | Should -Be 0 -Because 'the answering rungs are to be READ in a state file, never an input of the tick'
        # the ONLY loop that names them is the maximum's own; the ONLY if that
        # may name them is the comparison inside it
        $loops = @($script:CollectorAst.FindAll({ param($x) $x -is [System.Management.Automation.Language.LoopStatementAst] -and $null -ne $x.Condition -and $x.Condition.Extent.Text -match 'answeredRungs|answeredDepth' }, $true))
        $loops.Count | Should -Be 1
        $maxLoop = $loops[0]
        $maxLoop | Should -BeOfType [System.Management.Automation.Language.ForEachStatementAst]
        ($maxLoop.Variable.Extent.Text) | Should -Be '$answeredRungDepth'
        $inMax = @($script:CollectorAst.FindAll({ param($x) $x -is [System.Management.Automation.Language.AssignmentStatementAst] -and $x.Left -is [System.Management.Automation.Language.VariableExpressionAst] -and $x.Left.VariablePath.UserPath -eq 'answeredDepth' -and $x.Extent.StartOffset -ge $maxLoop.Extent.StartOffset -and $x.Extent.EndOffset -le $maxLoop.Extent.EndOffset }, $true))
        $inMax.Count | Should -Be 1
        $ifs = @($script:CollectorAst.FindAll({ param($x) $x -is [System.Management.Automation.Language.IfStatementAst] }, $true))
        foreach ($i in $ifs) {
            $condText = ''
            foreach ($cl in $i.Clauses) { $condText += ' ' + $cl.Item1.Extent.Text }
            if ($condText -match 'answeredRungs|answeredDepth|AnsweredRungs|AnsweredDepth') {
                ($i.Extent.StartOffset -ge $maxLoop.Extent.StartOffset -and $i.Extent.EndOffset -le $maxLoop.Extent.EndOffset) | Should -Be $true -Because 'the maximum is compared, never decided on'
            }
        }
    }

    It 'a step line is greppable and culture-proof: t=<s.s>s with an invariant dot, detail only when given' {
        $saved = [System.Threading.Thread]::CurrentThread.CurrentCulture
        try {
            [System.Threading.Thread]::CurrentThread.CurrentCulture = [System.Globalization.CultureInfo]::GetCultureInfo('fr-FR')
            Format-CollectorStepLine -Step 'parse' -ElapsedSec 1.54 -Detail 'lines=3 coherence=coherent' | Should -Be '[failover-events] step parse t=1.5s lines=3 coherence=coherent'
            Format-CollectorStepLine -Step 'health' -ElapsedSec 0 | Should -Be '[failover-events] step health t=0.0s'
        } finally {
            [System.Threading.Thread]::CurrentThread.CurrentCulture = $saved
        }
    }

    It 'the START line is written at script level before any work: before the module import and the first docker call' {
        $script:CollectorParseErrorCount | Should -Be 0
        $start = @(Get-CollectorCommands 'Write-Output' | Where-Object { $_.Extent.Text -match '\[failover-events\] start ' })
        $start.Count | Should -Be 1
        (Test-InsideFunction $start[0]) | Should -Be $false
        $import = @(Get-CollectorCommands 'Import-Module')
        $docker = @(Get-CollectorCommands 'Invoke-DockerEventsBounded' | Sort-Object { $_.Extent.StartOffset })
        $start[0].Extent.StartOffset | Should -BeLessThan $import[0].Extent.StartOffset
        $start[0].Extent.StartOffset | Should -BeLessThan $docker[0].Extent.StartOffset
    }

    It 'every external call takes a bound derived from the budget left, never the raw cap (red if one goes back to $DockerTimeoutSec)' {
        $calls = @(Get-CollectorCommands 'Invoke-DockerEventsBounded')
        # #1763 adds the fitted band-search slice read, bounded as $fitSliceBound.
        $calls.Count | Should -Be 8
        $used = @()
        foreach ($c in $calls) {
            $arg = Get-ArgumentAfter $c 'TimeoutSec'
            $arg | Should -Match '^\$(logs|tail|slice|cross|after|before|inspect|fitSlice)Bound\.TimeoutSec$'
            $used += $arg
        }
        @($used | Sort-Object -Unique).Count | Should -Be 8
        $health = @(Get-CollectorCommands 'Get-InstanceId')
        $health.Count | Should -Be 1
        (Get-ArgumentAfter $health[0] 'TimeoutSec') | Should -Be '$healthBound.TimeoutSec'
        # since, tail, slice, depth, whole, reach, forward, cross, health,
        # inspect — one bound per call site (#1701: ONE forward read replaces
        # the separate after/before probes; #1763 adds two derivations: the
        # fitted band-search slice read and its depth probe ($fitSliceBound,
        # $fitDepthBound); review 16/12, B1: the reach-fit probe has its own).
        @(Get-CollectorCommands 'Get-CollectorCallBound').Count | Should -Be 14
        # #1454 + #1701: the depth probes (one per rung, one for the whole
        # retained log, one per reach rung, one per reach-fit probe, one for
        # the fitted band-search) are bounded the same way — a wedged docker
        # CLI is killed at a bound derived from what is left, never read as
        # an answer. (#1701 review: the cross-read of the bracket replaced
        # the fourth probe, so it is a bounded read above, in $crossBound.)
        $probes = @(Get-CollectorCommands 'Get-DockerTailOldestLine')
        $probes.Count | Should -Be 5
        $probeBounds = @()
        foreach ($probe in $probes) {
            $arg = Get-ArgumentAfter $probe 'TimeoutSec'
            $arg | Should -Match '^\$(depth|whole|reach|fitDepth|reachFit)Bound\.TimeoutSec$'
            $probeBounds += $arg
        }
        @($probeBounds | Sort-Object -Unique).Count | Should -Be 5
    }

    It '#1617: the state is read as UTF-8 BY NAME at its two sites - the collector and the drain each read what the collector writes (red if -Encoding UTF8 goes)' {
        $read = @(Get-CollectorCommands 'Get-Content' | Where-Object { $_.Extent.Text.Contains('$StatePath') })
        $read.Count | Should -Be 1
        $read[0].Extent.Text | Should -Match '-Encoding UTF8'
        # The module's docker read: docker writes UTF-8, 5.1 reads ANSI when
        # no encoding is named.
        $moduleText = [System.IO.File]::ReadAllText((Join-Path $script:ScriptsRoot 'lib\claudish-engine.psm1'))
        $eventsFn = $moduleText.IndexOf('function Invoke-DockerEventsBounded')
        $probeFn = $moduleText.IndexOf('function Invoke-DockerProbeBounded')
        $eventsFn | Should -BeGreaterThan 0
        $probeFn | Should -BeGreaterThan $eventsFn
        $body = $moduleText.Substring($eventsFn, $probeFn - $eventsFn)
        ([regex]::Matches($body, 'Get-Content -LiteralPath \$(outFile|errFile)[^\r\n]*-Encoding UTF8')).Count | Should -Be 2
        ([regex]::Matches($body, 'Get-Content -LiteralPath \$(outFile|errFile)(?![^\r\n]*-Encoding)')).Count | Should -Be 0
        $drainText = [System.IO.File]::ReadAllText((Join-Path $script:ScriptsRoot 'claudish-drain.ps1'))
        $drainText | Should -Match 'Get-Content -LiteralPath \$path -Raw -Encoding UTF8 -ErrorAction Stop\r?\n\s+if \(-not \[string\]::IsNullOrWhiteSpace\(\$raw\)\) \{ \$state = \$raw \| ConvertFrom-Json \}'
    }

    It '#1454: the ORDER of a rung is pinned — the tail-path slice read runs BEFORE the depth probe of the same depth' {
        # The newest-K set only moves forward (lines are appended, the oldest
        # are rotated away), so "covered after the read" implies "covered at
        # the read": in this order an empty slice read is exact. Swapped, the
        # lines that arrive between the two calls can push the set past the
        # close and a non-quiet slice reads as empty.
        $sliceReads = @(Get-CollectorCommands 'Invoke-DockerEventsBounded' | Where-Object { $_.Extent.Text.Contains('"$depth"') -and $_.Extent.Text.Contains("'--since'") })
        $sliceReads.Count | Should -Be 1
        $depthProbes = @(Get-CollectorCommands 'Get-DockerTailOldestLine' | Where-Object { $_.Extent.Text.Contains('-Depth $depth ') })
        $depthProbes.Count | Should -Be 1
        $loopOf = {
            param($node)
            $p = $node.Parent
            while ($null -ne $p -and $p -isnot [System.Management.Automation.Language.ForEachStatementAst]) { $p = $p.Parent }
            return $p
        }
        $sliceLoop = & $loopOf $sliceReads[0]
        $probeLoop = & $loopOf $depthProbes[0]
        $sliceLoop | Should -Not -BeNullOrEmpty
        $probeLoop | Should -Be $sliceLoop
        ($sliceLoop.Variable.Extent.Text) | Should -Be '$depth'
        $sliceReads[0].Extent.StartOffset | Should -BeLessThan $depthProbes[0].Extent.StartOffset
        # The slice read carries the rung's depth on BOTH ends: the tail that
        # bounds it and the close that names the slice.
        $tailArgs = '@(''logs'', $Container, ''--tail'', "$depth", ''--since'', $sinceUtc, ''--until'', $untilUtc, ''--timestamps'')'
        $sliceReads[0].Extent.Text.Contains($tailArgs) | Should -Be $true
    }

    It '#1641: a rung whose probe EXITED with nothing keeps the ladder alive (the whole-log probe and the #1619 jump depend on it)' {
        # Test-DockerLogsEmptySlice answers 'untested' WITHOUT DepthProbeNeeded
        # when the probe answered nothing. The loop breaks only on a SET flag,
        # so without this guard a SILENT ANSWER (measured on ai-01, 10/12:
        # `docker logs --tail 500000` -> 0 lines, exit 0, empty stderr, on a
        # `local` driver) exhausts the ladder and the depth-0 probe never runs:
        # the tick reports the probe's transport note instead of the ladder's
        # verdict, and RetainedStartUtc - the fact the #1619 jump is built on -
        # is never produced. The shape is part of the contract: a probe KILLED
        # at its bound is a wedged CLI and still stops the ladder (#1454's own
        # pin), so the guard tests the exit code, never "Ok is false" alone.
        $loops = @($script:CollectorAst.Find({ param($x)
                $x -is [System.Management.Automation.Language.ForEachStatementAst] -and
                $x.Extent.Text.Contains('Get-DockerTailOldestLine') -and
                $x.Extent.Text.Contains('Test-DockerLogsEmptySlice')
            }, $true))
        $loops.Count | Should -Be 1
        $loop = $loops[0]
        $guards = @($loop.FindAll({ param($x)
                    $x -is [System.Management.Automation.Language.IfStatementAst] -and
                    $x.Clauses[0].Item1.Extent.Text -match '\$tailOldest\.Ok' -and
                    $x.Clauses[0].Item1.Extent.Text -match '\$tailOldest\.Code' -and
                    $x.Clauses[0].Item2.Extent.Text -match 'DepthProbeNeeded'
                }, $true))
        $guards.Count | Should -Be 1
        # AFTER the adjudication it protects: before it, the flag would be
        # overwritten by the very verdict it exists to escape.
        $adjudications = @($loop.FindAll({ param($x)
                    $x -is [System.Management.Automation.Language.CommandAst] -and
                    $x.GetCommandName() -eq 'Test-DockerLogsEmptySlice'
                }, $true))
        $adjudications.Count | Should -Be 1
        $guards[0].Extent.StartOffset | Should -BeGreaterThan $adjudications[0].Extent.StartOffset
    }

    It 'one step line per step, at script level and on the output stream (inside an assigned function it would be captured, never flushed)' {
        $names = @()
        foreach ($s in @(Get-CollectorCommands 'Format-CollectorStepLine')) {
            (Test-InsideFunction $s) | Should -Be $false
            $p = $s.Parent; $onOutput = $false
            while ($null -ne $p) {
                if ($p -is [System.Management.Automation.Language.CommandAst] -and $p.GetCommandName() -eq 'Write-Output') { $onOutput = $true; break }
                $p = $p.Parent
            }
            $onOutput | Should -Be $true
            $names += (Get-ArgumentAfter $s 'Step').Trim("'")
        }
        foreach ($n in @('io-priority', 'docker-logs-since', 'docker-logs-tail', 'docker-logs-tail-slice', 'docker-logs-tail-depth', 'docker-logs-tail-cross', 'docker-logs-tail-reach', 'docker-logs-since-after', 'docker-logs-since-before', 'parse', 'health', 'docker-inspect', 'state-write')) { $names | Should -Contain $n }
    }

    It 'the watermark only moves on a MEASURED tick: Get-FailoverNextSince takes -InvocationOk $measured (red if it goes back to $res.Ok)' {
        $c = @(Get-CollectorCommands 'Get-FailoverNextSince')
        $c.Count | Should -Be 1
        (Get-ArgumentAfter $c[0] 'InvocationOk') | Should -Be '$measured'
    }

    It '#1619 a: the I/O priority is raised ONCE, at script level, after the START line and the module import, and BEFORE the first docker read' {
        $raise = @(Get-CollectorCommands 'Get-CollectorIoPriorityResult')
        $raise.Count | Should -Be 1
        (Test-InsideFunction $raise[0]) | Should -Be $false
        (Get-ArgumentAfter $raise[0] 'Priority') | Should -Be '$IoPriority'
        # its value is ASSIGNED - a call made inside a condition would be a
        # decision, and #1619 makes none
        $assignment = $raise[0].Parent
        while ($null -ne $assignment -and $assignment -isnot [System.Management.Automation.Language.AssignmentStatementAst]) { $assignment = $assignment.Parent }
        $assignment | Should -Not -BeNullOrEmpty
        $assignment.Left.Extent.Text | Should -Be '$ioResult'
        $start = @(Get-CollectorCommands 'Write-Output' | Where-Object { $_.Extent.Text -match '\[failover-events\] start ' })[0]
        $import = @(Get-CollectorCommands 'Import-Module')[0]
        $ioStep = @(Get-CollectorCommands 'Format-CollectorStepLine' | Where-Object { (Get-ArgumentAfter $_ 'Step') -eq "'io-priority'" })
        $ioStep.Count | Should -Be 1
        # ... and UNCONDITIONALLY: the raise and its line are direct statements
        # of the script body, inside no if, switch, loop or try. The line moved
        # into the window read's own `if ($logsBound.Run)` is still at script
        # level and still precedes the first docker read - and goes missing on
        # the tick that skips that read (bench 09/12: that mutant survived
        # every pin until this one).
        foreach ($n in @($raise[0], $ioStep[0])) {
            $enclosing = $null
            $p = $n.Parent
            while ($null -ne $p) {
                if ($p -is [System.Management.Automation.Language.IfStatementAst] -or $p -is [System.Management.Automation.Language.SwitchStatementAst] -or $p -is [System.Management.Automation.Language.LoopStatementAst] -or $p -is [System.Management.Automation.Language.TryStatementAst]) { $enclosing = $p.GetType().Name; break }
                $p = $p.Parent
            }
            $enclosing | Should -BeNullOrEmpty
        }
        $firstDockerStep = @(Get-CollectorCommands 'Format-CollectorStepLine' | Where-Object { (Get-ArgumentAfter $_ 'Step') -eq "'docker-logs-since'" })[0]
        $firstDocker = @(Get-CollectorCommands 'Invoke-DockerEventsBounded' | Sort-Object { $_.Extent.StartOffset })[0]
        $start.Extent.StartOffset | Should -BeLessThan $import.Extent.StartOffset
        $import.Extent.StartOffset | Should -BeLessThan $raise[0].Extent.StartOffset
        $raise[0].Extent.StartOffset | Should -BeLessThan $ioStep[0].Extent.StartOffset
        $ioStep[0].Extent.StartOffset | Should -BeLessThan $firstDockerStep.Extent.StartOffset
        $firstDockerStep.Extent.StartOffset | Should -BeLessThan $firstDocker.Extent.StartOffset
        # the native call is the module's, and this is its only site
        $native = @(Get-CollectorCommands 'Set-ClaudishProcessIoPriority')
        $native.Count | Should -Be 1
        (Get-ArgumentAfter $native[0] 'Priority') | Should -Be '$Priority'
    }

    It '#1619 a: nothing ACTS on the outcome - the result feeds the step line and the tick record, and no condition, loop, throw or exit reads it' {
        $refs = @($script:CollectorAst.FindAll({ param($x) $x -is [System.Management.Automation.Language.VariableExpressionAst] -and $x.VariablePath.UserPath -eq 'ioResult' }, $true))
        # the assignment, the step line's argument, three record fields
        $refs.Count | Should -Be 5
        $verdicts = @()
        foreach ($r in $refs) {
            $p = $r.Parent
            $verdict = ''
            while ($null -ne $p) {
                $n = $p.GetType().Name
                if ($n -in @('IfStatementAst', 'SwitchStatementAst', 'CatchClauseAst', 'TrapStatementAst', 'ThrowStatementAst', 'ExitStatementAst', 'WhileStatementAst', 'DoWhileStatementAst', 'DoUntilStatementAst', 'ForStatementAst', 'ForEachStatementAst', 'ReturnStatementAst')) { $verdict = 'inside a ' + $n; break }
                if ($n -eq 'CommandAst') { $verdict = 'argument of ' + $p.GetCommandName(); break }
                if ($n -eq 'AssignmentStatementAst') { $verdict = 'assignment'; break }
                if ($n -eq 'HashtableAst') { $verdict = 'record field'; break }
                $p = $p.Parent
            }
            $verdict | Should -Not -Be '' -Because ('$ioResult at offset {0} is used in a shape this pin does not know' -f $r.Extent.StartOffset)
            $verdicts += $verdict
        }
        @($verdicts | Where-Object { $_ -eq 'assignment' }).Count | Should -Be 1
        @($verdicts | Where-Object { $_ -eq 'argument of Format-CollectorIoPriorityDetail' }).Count | Should -Be 1
        @($verdicts | Where-Object { $_ -eq 'record field' }).Count | Should -Be 3
    }

    It '#1619 a: the io-priority step line prints the value read BACK from the kernel - never the one asked for - and a refusal is a WARN on the same line' {
        Format-CollectorIoPriorityDetail -Result @{ Attempted = $true; Requested = 2; Before = 1; After = 2; Ok = $true; Warning = '' } | Should -Be 'requested=2 before=1 after=2'
        # refused (High, to a process without the privilege): asked 3, held 2
        Format-CollectorIoPriorityDetail -Result @{ Attempted = $true; Requested = 3; Before = 2; After = 2; Ok = $false; Warning = 'NtSetInformationProcess(ProcessIoPriority) refused 0xC0000061' } | Should -Be 'WARN requested=3 before=2 after=2: NtSetInformationProcess(ProcessIoPriority) refused 0xC0000061'
        # the kill switch, and a value out of range
        Format-CollectorIoPriorityDetail -Result @{ Attempted = $false; Requested = -1; Before = -1; After = -1; Ok = $false; Warning = '' } | Should -Be 'skipped: -IoPriority -1 leaves the inherited priority alone'
        Format-CollectorIoPriorityDetail -Result @{ Attempted = $false; Requested = 9; Before = -1; After = -1; Ok = $false; Warning = '-IoPriority 9 is outside 0..3: the inherited priority was left alone' } | Should -Be 'WARN -IoPriority 9 is outside 0..3: the inherited priority was left alone'
    }

    It '#1619 a: the kill switch attempts nothing, and a value out of range is a WARN, not an exception' {
        $r = Get-CollectorIoPriorityResult -Priority -1
        $r.Attempted | Should -Be $false
        $r.Warning | Should -Be ''
        $r.Ok | Should -Be $false
        $r.Before | Should -Be -1
        $r.After | Should -Be -1
        $r = Get-CollectorIoPriorityResult -Priority 9
        $r.Attempted | Should -Be $false
        $r.Warning | Should -Match 'outside 0\.\.3'
    }

    It '#1619 a: a REFUSED raise is carried as a warning with the values read - and a setter that THROWS is swallowed: never a missed tick' {
        # The refusal is injected here: the setter is shadowed by one that
        # answers like the kernel does for High without the privilege. (The
        # real refusal is taken from the kernel by the end-to-end pins.) The
        # shadows live in child scopes, so the module's own function is the
        # one the last block meets.
        & {
            function Set-ClaudishProcessIoPriority { param($Priority) return [PSCustomObject]@{ Ok = $false; Requested = $Priority; Before = 1; After = 1; Status = -1073741727; Reason = 'NtSetInformationProcess(ProcessIoPriority) refused 0xC0000061' } }
            { Get-CollectorIoPriorityResult -Priority 2 } | Should -Not -Throw
            $r = Get-CollectorIoPriorityResult -Priority 2
            $r.Attempted | Should -Be $true
            $r.Ok | Should -Be $false
            $r.Before | Should -Be 1
            $r.After | Should -Be 1
            $r.Warning | Should -Be 'NtSetInformationProcess(ProcessIoPriority) refused 0xC0000061'
            (Format-CollectorIoPriorityDetail -Result $r) | Should -Be 'WARN requested=2 before=1 after=1: NtSetInformationProcess(ProcessIoPriority) refused 0xC0000061'
        }
        # ... and so is one that throws
        & {
            function Set-ClaudishProcessIoPriority { param($Priority) throw 'the native calls blew up' }
            { Get-CollectorIoPriorityResult -Priority 2 } | Should -Not -Throw
            $r = Get-CollectorIoPriorityResult -Priority 2
            $r.Attempted | Should -Be $true
            $r.Ok | Should -Be $false
            $r.Warning | Should -Be 'the native calls blew up'
        }
        # the honoured path, through the same function, against the real kernel
        $r = Get-CollectorIoPriorityResult -Priority 2
        $r.Attempted | Should -Be $true
        $r.Ok | Should -Be $true
        $r.After | Should -Be 2
        $r.Warning | Should -Be ''
    }

    It '#1619 b: the watermark decision is TOLD where the retained log begins - the depth-0 answer''s own key; nothing is re-decided here' {
        $c = @(Get-CollectorCommands 'Get-FailoverNextSince')
        $c.Count | Should -Be 1
        (Get-ArgumentAfter $c[0] 'RetainedStartUtc') | Should -Be '$retainedStartUtc'
        (Get-ArgumentAfter $c[0] 'RetainedStartMarginSec') | Should -Be '$RetainedStartMarginSec'
        @(Get-CollectorCommands 'Get-FailoverRetainedLogJump').Count | Should -Be 0
        # nor is the I/O priority read or compiled by the collector itself
        @(Get-CollectorCommands 'Test-ClaudishIoPriorityNative').Count | Should -Be 0
        @(Get-CollectorCommands 'Get-ClaudishProcessIoPriority').Count | Should -Be 0
    }

    Context 'end to end: the collector launched the way the drain launches it, against a docker shim' {
        BeforeAll {
            $script:FeShimDir = Join-Path $TestDrive 'fe-shim'
            $script:FeHome = Join-Path $TestDrive 'fe-home'
            New-Item -ItemType Directory -Path $script:FeShimDir | Out-Null
            New-Item -ItemType Directory -Path $script:FeHome | Out-Null
            # The child's redirected files live in the repo's gitignored
            # `.tmp/`, NOT in TestDrive, and on purpose: a collector killed in
            # flight can leave the docker shim's `cmd.exe` holding the handles
            # for ~20 s (measured), and Pester's TestDrive teardown then fails
            # the whole FILE on a file in use. Scratch nobody has to delete
            # today cannot fail a run; stale runs are swept below, tolerantly.
            $script:FeRepoRoot = (Resolve-Path (Join-Path $script:ScriptsRoot '..')).Path
            $script:FeScratch = Join-Path $script:FeRepoRoot ('.tmp\pester-failover-events-{0}' -f $PID)
            New-Item -ItemType Directory -Path $script:FeScratch -Force | Out-Null
            $tmpRoot = Join-Path $script:FeRepoRoot '.tmp'
            # #1775: never prompts, leaves a live run's scratch alone, names what it could not sweep
            foreach ($left in @(Remove-FeStaleScratch -TmpRoot $tmpRoot -OwnName (Split-Path -Leaf $script:FeScratch))) {
                Write-Warning ("#1775: stale scratch left alone - still held, or refused (not a scratch of this runner): {0}" -f $left)
            }
            $script:FeLaunched = New-Object System.Collections.ArrayList
            # Fixture files in the shim dir drive the answers:
            #   since_out.txt    what `docker logs --since` prints
            #   since_hang.flag  present = `docker logs --since` then hangs ~7 s
            #                    (LONGER than the bound the suite gives it: a
            #                    hang shorter than its bound would just be a
            #                    slow call, not a kill)
            #   since_slow.flag  present = `docker logs --since` answers, then
            #                    takes ~4 s to exit: a SLOW read that still
            #                    fits its bound (#1605 - neither instant, nor a
            #                    kill)
            #   tail_out.txt / tail_err.txt / tail_exit.txt   the `--tail 1` probe
            #   tail_slow.flag   present = the `--tail 1` probe answers, then
            #                    takes ~4 s to exit (#1796: a tick whose window
            #                    read COMPLETED and whose budget is then spent
            #                    before the tail-path slice read)
            #   tail_hold.flag   #2005: the same slow probe, ANCHORED and not
            #   slept - it calls fe_hold.ps1, which releases at a fixed point of
            #   the COLLECTOR's own clock (the tick's start line + 4.2 s). For
            #   the #1796 pin ONLY: a tick that makes TWO slow calls (#1816)
            #   keeps the plain sleep, because the second call would start
            #   after the one release point and hold nothing (CI 30/12: tick
            #   7.3 s where the pin needs more than 7.5). A `ping -n 5` costs
            #   4 s of wall clock PLUS the whole spawn chain of the shim
            #   (cmd.exe + ping.exe): on a loaded seat that chain stretches
            #   past a second, and the #1796 pin's knife edge (the probe must
            #   answer inside its bound, which shrinks as the tick's elapsed
            #   grows) breaks - the probe is killed instead, and the pin reads
            #   the OTHER shape (measured ai-01 30/12: the chain alone was the
            #   whole margin).
            #   slice_out.txt / slice_err.txt / slice_exit.txt / slice_hang.flag
            #                    the tail-path slice read `--tail K --since S
            #                    --until U` (#1454); slice_argv.txt records it
            #   depth_<K>_out.txt, or depth_out.txt for any depth without its
            #                    own file, + depth_err.txt / depth_hang.flag
            #                    the depth probe `--tail K` (#1454)
            #   depth_<K>_hang.flag  present = the depth probe of rung K ALONE
            #                    hangs ~7 s (#1641 control: one rung killed at
            #                    its bound while the others answer). A rung with
            #                    neither file prints NOTHING and exits 0 - the
            #                    silent answer of a `local` driver above its tail
            #                    ceiling
            #   depth_island.txt   present = the tail path answers from a
            #                    SMALLER set above a ceiling (review 16/12,
            #                    blocking B1). The file holds "<L> <C>": a
            #                    depth ABOVE L and up to C answers
            #                    depth_island_out.txt (the live file plus the
            #                    after-hole region), a depth above C answers
            #                    depth_island_above_out.txt when that file
            #                    exists (the live file ONLY), a depth up to L
            #                    falls through to the files above. The cross-read
            #                    of a depth inside that band answers
            #                    cross_island_out.txt when that file exists
            #   whole_out.txt / whole_err.txt / whole_hang.flag
            #                    the whole retained log `logs <c> --timestamps`
            #   (#1701) cross_argv.txt / cross_out.txt / cross_silent.flag
            #                    the door-2 cross-read `--tail K --until U
            #                    --since S`; cross_<K>_out.txt overrides
            #                    cross_out.txt for the cross-read of depth K
            #                    alone (a door 2 that answers only that depth)
            #   after_argv.txt / after_out.txt / after_hang.flag   the forward
            #                    read `--timestamps --since A --until B`;
            #                    after_until_floor.txt holds an instant: a
            #                    forward read whose --until is BELOW it answers
            #                    nothing (the time filter stops at the hole)
            #   before_argv.txt / before_out.txt   the backward read
            #   whole_argv.txt   records the whole-log read;
            #   inspect_out.txt / inspect_refused.flag   `docker inspect` start;
            #                    refused = non-zero exit with no output
            #   ioprio.flag + ioprio.ps1 => ioprio.txt   (#1619 a) present =
            #                    every docker call first launches a
            #                    powershell.exe of its own - a DESCENDANT of
            #                    the collector - which prints the I/O priority
            #                    it inherited, `io=<0..3> ps=<5|7>`
            #   (#1763) fit.flag + fit_ceil.txt / fit_span.txt / fit_reach.txt /
            #                    fit_shallow_out.txt / fit_span_out.txt /
            #                    fit_inner_out.txt / fit_inner_probe_out.txt /
            #                    fit_full_out.txt / fit_full_err.txt /
            #                    fit_argv.txt / fit_sleep.flag /
            #                    fit_<K>_hang.flag / fit_<K>_sleep.flag
            #                    a HOLED log whose tail path answers inside a
            #                    band of DEPTHS (see the shim's own note)
            # A depth of 100000000 answers the same way as any other: the
            # shim has no log to position in, the files say what docker
            # "holds" at each rung.
            # Labels, not parenthesized blocks: %TE% inside an `if (...)` block
            # expands before `set /p` runs (same trap as the drain suite's shim).
            $shim = @'
@echo off
if exist "%FE_SHIM_DIR%\ioprio.flag" powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%FE_SHIM_DIR%\ioprio.ps1" >>"%FE_SHIM_DIR%\ioprio.txt" 2>&1
if "%1"=="logs" goto :logs
if "%1"=="inspect" goto :inspect
exit /b 0
:logs
if "%3"=="--tail" goto :tail
if "%4"=="--since" goto :after
if "%4"=="--until" goto :before
if "%3"=="--timestamps" goto :whole
if exist "%FE_SHIM_DIR%\argv.txt" >>"%FE_SHIM_DIR%\argv.txt" echo %*
if exist "%FE_SHIM_DIR%\since_out.txt" type "%FE_SHIM_DIR%\since_out.txt"
if exist "%FE_SHIM_DIR%\since_hang.flag" ping -n 9 127.0.0.1 >nul 2>&1
if exist "%FE_SHIM_DIR%\since_slow.flag" ping -n 5 127.0.0.1 >nul 2>&1
exit /b 0
:tail
if "%5"=="--until" goto :cross
if "%5"=="--since" goto :slice
if not "%4"=="1" goto :depth
:: #1796: a --tail 1 probe that answers, then takes ~4 s to exit
if exist "%FE_SHIM_DIR%\tail_slow.flag" ping -n 5 127.0.0.1 >nul 2>&1
:: #2005: the same probe, ANCHORED on the collector's clock (#1796 pin only)
if exist "%FE_SHIM_DIR%\tail_hold.flag" powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%FE_SHIM_DIR%\fe_hold.ps1"
if exist "%FE_SHIM_DIR%\tail_err.txt" type "%FE_SHIM_DIR%\tail_err.txt" 1>&2
if exist "%FE_SHIM_DIR%\tail_out.txt" type "%FE_SHIM_DIR%\tail_out.txt"
if not exist "%FE_SHIM_DIR%\tail_exit.txt" exit /b 0
set /p TE=<"%FE_SHIM_DIR%\tail_exit.txt"
exit /b %TE%
:slice
if exist "%FE_SHIM_DIR%\fit.flag" goto :fitslice
if exist "%FE_SHIM_DIR%\slice_argv.txt" >>"%FE_SHIM_DIR%\slice_argv.txt" echo %*
if exist "%FE_SHIM_DIR%\slice_hang.flag" ping -n 9 127.0.0.1 >nul 2>&1
if exist "%FE_SHIM_DIR%\slice_err.txt" type "%FE_SHIM_DIR%\slice_err.txt" 1>&2
:: #1701: a healthy door 2 answers the window's own lines (no slice file) --
:: the time filter applies to the newest-K set, which holds them all.
if exist "%FE_SHIM_DIR%\slice_out.txt" goto :slicefile
if exist "%FE_SHIM_DIR%\since_out.txt" type "%FE_SHIM_DIR%\since_out.txt"
exit /b 0
:slicefile
type "%FE_SHIM_DIR%\slice_out.txt"
if not exist "%FE_SHIM_DIR%\slice_exit.txt" exit /b 0
set /p SE=<"%FE_SHIM_DIR%\slice_exit.txt"
exit /b %SE%
:depth
if exist "%FE_SHIM_DIR%\fit.flag" goto :fitdepth
:: #1701 B1: a tail path that answers from a smaller set above a ceiling.
if not exist "%FE_SHIM_DIR%\depth_island.txt" goto :depthfiles
set /p DI=<"%FE_SHIM_DIR%\depth_island.txt"
for /f "tokens=1,2" %%A in ("%DI%") do set "DIL=%%A" & set "DIC=%%B"
if %4 LEQ %DIL% goto :depthfiles
if %4 GTR %DIC% goto :depthabove
if exist "%FE_SHIM_DIR%\depth_island_out.txt" type "%FE_SHIM_DIR%\depth_island_out.txt"
exit /b 0
:depthabove
if exist "%FE_SHIM_DIR%\depth_island_above_out.txt" type "%FE_SHIM_DIR%\depth_island_above_out.txt"
exit /b 0
:depthfiles
set "DF=%FE_SHIM_DIR%\depth_out.txt"
if exist "%FE_SHIM_DIR%\depth_%4_out.txt" set "DF=%FE_SHIM_DIR%\depth_%4_out.txt"
if exist "%FE_SHIM_DIR%\depth_hang.flag" ping -n 9 127.0.0.1 >nul 2>&1
if exist "%FE_SHIM_DIR%\depth_%4_hang.flag" ping -n 9 127.0.0.1 >nul 2>&1
if exist "%FE_SHIM_DIR%\depth_err.txt" type "%FE_SHIM_DIR%\depth_err.txt" 1>&2
if exist "%DF%" type "%DF%"
exit /b 0
:: #1763: a HOLED `local` log answers the tail path inside a BAND of depths
:: only (fit.flag). The band is a matter of DEPTH, never of the window asked:
:: fit_ceil.txt = the first SILENT depth (absent = no depth is silent). At or
:: above it the tail path prints nothing, exit 0, empty stderr. Below it a
:: depth probe answers:
::   fit_span_out.txt   from fit_span.txt on - the oldest line of that
::                      newest-K set, at-or-before --since of the fit pins;
::   fit_inner_out.txt  from fit_reach.txt on - the set starts INSIDE the
::                      window (fit_inner_probe_out.txt is its probe line);
::   fit_shallow_out.txt below both - a line of the window's end or after.
:: The slice read of a SPANNING depth answers fit_full_out.txt on stdout and
:: fit_full_err.txt on stderr; of a set that starts inside the window,
:: fit_inner_out.txt. fit_argv.txt records every tail-path slice read while
:: the file exists. The fit path serves the ladder's rungs too, and its knobs
:: are per depth: fit_<K>_hang.flag and fit_<K>_sleep.flag hang (~8 s) / slow
:: (~4 s) every read at depth K; fit_sleep.flag slows (~1 s) every read.
:fitslice
if exist "%FE_SHIM_DIR%\fit_argv.txt" >>"%FE_SHIM_DIR%\fit_argv.txt" echo %*
if exist "%FE_SHIM_DIR%\fit_sleep.flag" ping -n 2 127.0.0.1 >nul 2>&1
if exist "%FE_SHIM_DIR%\fit_%4_hang.flag" ping -n 9 127.0.0.1 >nul 2>&1
if exist "%FE_SHIM_DIR%\fit_%4_sleep.flag" ping -n 5 127.0.0.1 >nul 2>&1
:: An absent edge file is an edge no depth reaches. Every variable is set
:: BEFORE `set /p`: an empty one expands to nothing and the comparison
:: after it does not parse (measured: exit 255, no line, on the first rung).
set "FC=999999999"
if exist "%FE_SHIM_DIR%\fit_ceil.txt" set /p FC=<"%FE_SHIM_DIR%\fit_ceil.txt"
if %4 GEQ %FC% exit /b 0
set "FS=999999999"
if exist "%FE_SHIM_DIR%\fit_span.txt" set /p FS=<"%FE_SHIM_DIR%\fit_span.txt"
if %4 GEQ %FS% goto :fitspan
set "FR=999999999"
if exist "%FE_SHIM_DIR%\fit_reach.txt" set /p FR=<"%FE_SHIM_DIR%\fit_reach.txt"
if %4 GEQ %FR% if exist "%FE_SHIM_DIR%\fit_inner_out.txt" type "%FE_SHIM_DIR%\fit_inner_out.txt"
exit /b 0
:fitspan
if exist "%FE_SHIM_DIR%\fit_full_err.txt" type "%FE_SHIM_DIR%\fit_full_err.txt" 1>&2
if exist "%FE_SHIM_DIR%\fit_full_out.txt" type "%FE_SHIM_DIR%\fit_full_out.txt"
exit /b 0
:fitdepth
set "FC=999999999"
set "FS=999999999"
if exist "%FE_SHIM_DIR%\fit_ceil.txt" set /p FC=<"%FE_SHIM_DIR%\fit_ceil.txt"
if %4 GEQ %FC% exit /b 0
if "%4"=="0" goto :fitdepthspan
if exist "%FE_SHIM_DIR%\fit_sleep.flag" ping -n 2 127.0.0.1 >nul 2>&1
if exist "%FE_SHIM_DIR%\fit_%4_hang.flag" ping -n 9 127.0.0.1 >nul 2>&1
if exist "%FE_SHIM_DIR%\fit_%4_sleep.flag" ping -n 5 127.0.0.1 >nul 2>&1
if exist "%FE_SHIM_DIR%\fit_span.txt" set /p FS=<"%FE_SHIM_DIR%\fit_span.txt"
if %4 GEQ %FS% goto :fitdepthspan
set "FR=999999999"
if exist "%FE_SHIM_DIR%\fit_reach.txt" set /p FR=<"%FE_SHIM_DIR%\fit_reach.txt"
if %4 GEQ %FR% goto :fitdepthinner
if exist "%FE_SHIM_DIR%\fit_shallow_out.txt" type "%FE_SHIM_DIR%\fit_shallow_out.txt"
exit /b 0
:fitdepthspan
if exist "%FE_SHIM_DIR%\fit_span_out.txt" type "%FE_SHIM_DIR%\fit_span_out.txt"
exit /b 0
:fitdepthinner
if exist "%FE_SHIM_DIR%\fit_inner_probe_out.txt" type "%FE_SHIM_DIR%\fit_inner_probe_out.txt"
if not exist "%FE_SHIM_DIR%\fit_inner_probe_out.txt" if exist "%FE_SHIM_DIR%\fit_span_out.txt" type "%FE_SHIM_DIR%\fit_span_out.txt"
exit /b 0
:whole
if exist "%FE_SHIM_DIR%\whole_argv.txt" >>"%FE_SHIM_DIR%\whole_argv.txt" echo %*
if exist "%FE_SHIM_DIR%\whole_hang.flag" ping -n 9 127.0.0.1 >nul 2>&1
if exist "%FE_SHIM_DIR%\whole_err.txt" type "%FE_SHIM_DIR%\whole_err.txt" 1>&2
if exist "%FE_SHIM_DIR%\whole_out.txt" type "%FE_SHIM_DIR%\whole_out.txt"
exit /b 0
:: #1701 door-2 cross-read: --tail K --until U --since <last> --timestamps
:cross
if exist "%FE_SHIM_DIR%\cross_argv.txt" >>"%FE_SHIM_DIR%\cross_argv.txt" echo %*
if exist "%FE_SHIM_DIR%\cross_silent.flag" exit /b 0
if not exist "%FE_SHIM_DIR%\depth_island.txt" goto :crossplain
set /p DI=<"%FE_SHIM_DIR%\depth_island.txt"
for /f "tokens=1,2" %%A in ("%DI%") do set "DIL=%%A" & set "DIC=%%B"
if %4 LEQ %DIL% goto :crossplain
if %4 GTR %DIC% goto :crossplain
if exist "%FE_SHIM_DIR%\cross_island_out.txt" type "%FE_SHIM_DIR%\cross_island_out.txt"
exit /b 0
:crossplain
if exist "%FE_SHIM_DIR%\cross_%4_out.txt" goto :crossdepth
if exist "%FE_SHIM_DIR%\cross_out.txt" goto :crossfile
if exist "%FE_SHIM_DIR%\since_out.txt" goto :crossdefault
exit /b 0
:crossfile
type "%FE_SHIM_DIR%\cross_out.txt"
exit /b 0
:crossdefault
for /f "usebackq delims=" %%L in ("%FE_SHIM_DIR%\since_out.txt") do set "CL=%%L"
echo %CL%
exit /b 0
:crossdepth
type "%FE_SHIM_DIR%\cross_%4_out.txt"
exit /b 0
:: #1701 forward probe: --timestamps --since A --until B
:after
if exist "%FE_SHIM_DIR%\after_argv.txt" >>"%FE_SHIM_DIR%\after_argv.txt" echo %*
:: #1701: a forward read bounded BEFORE the floor (--until below it) answers nothing.
if exist "%FE_SHIM_DIR%\after_until_floor.txt" set /p AUF=<"%FE_SHIM_DIR%\after_until_floor.txt"
if defined AUF if "%7" LSS "%AUF%" exit /b 0
if exist "%FE_SHIM_DIR%\after_hang.flag" ping -n 9 127.0.0.1 >nul 2>&1
if exist "%FE_SHIM_DIR%\after_out.txt" type "%FE_SHIM_DIR%\after_out.txt"
exit /b 0
:: #1701 backward probe: --timestamps --until B --since A
:before
if exist "%FE_SHIM_DIR%\before_argv.txt" >>"%FE_SHIM_DIR%\before_argv.txt" echo %*
if exist "%FE_SHIM_DIR%\before_out.txt" type "%FE_SHIM_DIR%\before_out.txt"
exit /b 0
:inspect
:: #1701: a life change's start is the pin's to place (inspect_out.txt), and
:: a refused inspect is a real shape (inspect_refused.flag).
if exist "%FE_SHIM_DIR%\inspect_refused.flag" exit /b 1
set "INS=2026-11-28T00:00:00.000000000Z"
if exist "%FE_SHIM_DIR%\inspect_out.txt" set /p INS=<"%FE_SHIM_DIR%\inspect_out.txt"
echo %INS%
exit /b 0
'@
            # CRLF or cmd.exe's `goto :label` fails (measured in the drain suite).
            $shim = $shim -replace "`r?`n", "`r`n"
            [System.IO.File]::WriteAllText((Join-Path $script:FeShimDir 'docker.cmd'), $shim, (New-Object System.Text.ASCIIEncoding))
            # #2005 - the ANCHORED hold. The #1796 pin's slow probe calls this
            # helper instead of sleeping: it releases at a fixed point of the
            # COLLECTOR's own clock - the tick's start line + 4.2 s - so what
            # the collector measures is the HOLD and not this seat's
            # process-startup latency. Measured ai-01 30/12: the sleeping
            # probe is 4.09 s idle with an outlier at 5.55 s - the whole
            # 0.9 s margin to the probe's 5 s bound - and the outlier alone
            # turns the #1796 pin into the OTHER shape.
            #
            # The anchor is ABSOLUTE, not relative to the probe's own start:
            # the probe's bound shrinks as the tick's elapsed grows
            # (TimeoutSec = floor(6 - elapsed)), so a hold measured from the
            # probe's start answers too late on a slow seat (the collector
            # reached the probe at 2.2 s -> the bound is 3 s -> the probe is
            # killed at 5.2 s) and the pin sees the OTHER shape.
            $script:FeHoldScript = @'
$ErrorActionPreference = 'SilentlyContinue'
$shimDir = $env:FE_SHIM_DIR
# the collector's clock: the tick's start + this many seconds
$holdSec = 4.2
# The fallback, when the collector's own start line cannot be read (a jammed
# seat can hold the redirected stdout in its buffer for seconds): the
# COLLECTOR's process start + this many seconds. The collector prints its
# tick 0.4-0.8 s after its process starts (PowerShell's own startup plus the
# script's prologue, measured on ai-01 30/12), so 4.9 here is the same point
# as 4.2 from the tick, within 0.4 s.
$fallbackSec = 4.9
$started = (Get-Date).ToUniversalTime()
$anchor = $null
$outPath = ''
try { $outPath = [string](Get-Content -LiteralPath (Join-Path $shimDir 'collector_out.txt') -Raw).Trim() } catch { $outPath = '' }
# the collector's own process start, WITHOUT the CIM walk. Start-Process
# creates the stdout file AT THE SPAWN, so its birth IS that instant:
# measured ai-01 30/12, 1.6-5.9 ms before the child's StartTime, idle and
# under 16 burners alike. The CIM walk that found it the hard way failed
# twice under 16 burners on the 5.1 seat (measured 30/12): it cost 2.2-2.8
# s, which is past the probe's own bound - the probe was killed and the pin
# read the OTHER shape ('tail probe failed') - and in one run it did not
# find the collector at all ('how=shim-start', the probe's own start). The
# walk stays below as the last resort.
$collectorStart = $null
try { $collectorStart = (Get-Item -LiteralPath $outPath).CreationTimeUtc } catch { $collectorStart = $null }
if ($null -ne $collectorStart -and ((Get-Date).ToUniversalTime() - $collectorStart).TotalSeconds -gt 60) { $collectorStart = $null }
if ($null -eq $collectorStart) {
    # the parent of the shim's cmd.exe
    try {
        $me = Get-CimInstance Win32_Process -Filter ('ProcessId={0}' -f $PID)
        $shimProc = Get-CimInstance Win32_Process -Filter ('ProcessId={0}' -f $me.ParentProcessId)
        $collectorProc = Get-CimInstance Win32_Process -Filter ('ProcessId={0}' -f $shimProc.ParentProcessId)
        if ($collectorProc.Name -match '^(powershell|pwsh)') {
            $collectorStart = (Get-Process -Id $collectorProc.ProcessId).StartTime.ToUniversalTime()
        }
    } catch { $collectorStart = $null }
}
$candidate = $null
if ($null -ne $collectorStart) { $candidate = $collectorStart.AddSeconds($fallbackSec) }
$release = $candidate
$how = 'collector-start'
if ($null -ne $candidate) {
    $deadline = $candidate.AddSeconds(-0.15)
    while ((Get-Date).ToUniversalTime() -lt $deadline) {
        $txt = ''
        if ($outPath -ne '') { $txt = [string](Get-Content -LiteralPath $outPath -Raw -ErrorAction SilentlyContinue) }
        if ($txt -ne '') {
            $start = [regex]::Match($txt, '\[failover-events\] start .*at=(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d+)Z')
            if ($start.Success) {
                $tick = [datetime]::SpecifyKind([datetime]::ParseExact($start.Groups[1].Value, 'yyyy-MM-ddTHH:mm:ss.fff', [System.Globalization.CultureInfo]::InvariantCulture), [System.DateTimeKind]::Utc)
                $fromTick = $tick.AddSeconds($holdSec)
                if ($fromTick -gt (Get-Date).ToUniversalTime()) { $release = $fromTick; $how = 'tick'; $anchor = $tick; break }
            }
        }
        Start-Sleep -Milliseconds 20
    }
}
if ($null -eq $release) {
    # no collector process found: the probe's own start (the cmd.exe the
    # collector launched) + the same hold.
    $how = 'shim-start'
    $fallback = $null
    try {
        $me = Get-CimInstance Win32_Process -Filter ('ProcessId={0}' -f $PID)
        $fallback = (Get-Process -Id $me.ParentProcessId).StartTime.ToUniversalTime()
    } catch { $fallback = $null }
    if ($null -eq $fallback) { $fallback = (Get-Date).ToUniversalTime() }
    $release = $fallback.AddSeconds($fallbackSec)
}
# #2005: what this hold actually did, for the next reader of a failure. The
# log lands beside the collector's own output, so it survives the test drive.
try {
    $logPath = Join-Path (Split-Path -Parent $outPath) 'fe_hold.log'
    $line = 'hold start={0:o} anchor={1:o} how={2} release={3:o} collector={4:o}' -f $started, $(if ($null -ne $anchor) { $anchor } else { [datetime]::MinValue }), $how, $release, $(if ($null -ne $collectorStart) { $collectorStart } else { [datetime]::MinValue })
    [System.IO.File]::AppendAllText($logPath, $line + "`r`n", (New-Object System.Text.UTF8Encoding($false)))
} catch { }
while ((Get-Date).ToUniversalTime() -lt $release) { Start-Sleep -Milliseconds 20 }
try {
    $line = 'hold woke  {0:o} late={1:0.000}' -f (Get-Date).ToUniversalTime(), ((Get-Date).ToUniversalTime() - $release).TotalSeconds
    [System.IO.File]::AppendAllText($logPath, $line + "`r`n", (New-Object System.Text.UTF8Encoding($false)))
} catch { }
'@
            $script:FeOldPath = $env:Path
            $script:FeOldShimDir = $env:FE_SHIM_DIR
            $env:FE_SHIM_DIR = $script:FeShimDir
            $env:Path = "$script:FeShimDir;$env:Path"
            # The child inherits this PATH. If docker does not resolve to the
            # shim, the runs below would read a REAL container.
            $dockerCmd = Get-Command docker -ErrorAction SilentlyContinue
            if (-not $dockerCmd -or $dockerCmd.Source -notlike "$script:FeShimDir*") {
                throw "docker resolves to '$($dockerCmd.Source)' - expected the suite's shim in $script:FeShimDir. Aborting before any run can read a real container."
            }

            function Clear-FeShimFiles {
                # Every fixture file but the shim itself.
                foreach ($f in @(Get-ChildItem -LiteralPath $script:FeShimDir -File -ErrorAction SilentlyContinue | Where-Object { $_.Name -ne 'docker.cmd' })) {
                    Remove-Item -LiteralPath $f.FullName -Force -ErrorAction SilentlyContinue
                }
                # #2005 - the anchored hold is a fixture file too: written
                # again with the fixture, so a run never meets a stale one.
                [System.IO.File]::WriteAllText((Join-Path $script:FeShimDir 'fe_hold.ps1'), ($script:FeHoldScript -replace "`r?`n", "`r`n"), (New-Object System.Text.ASCIIEncoding))
            }

            function Initialize-FeFixture([string]$Mode) {
                Clear-FeShimFiles
                foreach ($f in @('failover-events-state.json', 'failover-events.log')) {
                    Remove-Item -LiteralPath (Join-Path $script:FeHome $f) -Force -ErrorAction SilentlyContinue
                }
                $inv = [System.Globalization.CultureInfo]::InvariantCulture
                $now = (Get-Date).ToUniversalTime()
                $since = $now.AddMinutes(-10).ToString('yyyy-MM-ddTHH:mm:ss.fffZ', $inv)
                $state = '{"SinceUtc":"' + $since + '","Seen":[],"InstanceId":"","History":[]}'
                [System.IO.File]::WriteAllText((Join-Path $script:FeHome 'failover-events-state.json'), $state, (New-Object System.Text.UTF8Encoding($false)))
                $armed = $now.AddMinutes(-5).ToString('yyyy-MM-ddTHH:mm:ss.fffffff', $inv) + '00Z [Failover] ARMED bucket test (sonnet nominal) ttl=10min'
                $req = $now.AddMinutes(-4).ToString('yyyy-MM-ddTHH:mm:ss.fffffff', $inv) + '00Z [Request] pid=1 reqN=7 model=x'
                $tail = $now.AddMinutes(-1).ToString('yyyy-MM-ddTHH:mm:ss.fffffff', $inv) + '00Z [Request] pid=1 reqN=9 model=x'
                [System.IO.File]::WriteAllText((Join-Path $script:FeShimDir 'since_out.txt'), "$armed`r`n$req`r`n")
                if ($Mode -eq 'tailfail') {
                    [System.IO.File]::WriteAllText((Join-Path $script:FeShimDir 'tail_exit.txt'), '1')
                    [System.IO.File]::WriteAllText((Join-Path $script:FeShimDir 'tail_err.txt'), 'Error response from daemon: probe refused')
                } else {
                    [System.IO.File]::WriteAllText((Join-Path $script:FeShimDir 'tail_out.txt'), "$tail`r`n")
                }
                if ($Mode -eq 'hang') { [System.IO.File]::WriteAllText((Join-Path $script:FeShimDir 'since_hang.flag'), 'x') }
                # #1701: a healthy seat's door 2 SPANS the window. Every depth
                # probe answers a line a day old — at-or-before --since for
                # every window this fixture opens, a lookback included — so the
                # first rung's newest-K set holds the whole window
                # (Test-DockerRungSpans) and the slice read answers the
                # window's lines (the shim default). A line merely INSIDE the
                # window would leave the window NOT MEASURED: the pins of
                # #1454 round 2 below say so with their own rungs.
                # The empty-slice ladder fixtures remove it again: their rungs
                # answer only what each pin says.
                [System.IO.File]::WriteAllText((Join-Path $script:FeShimDir 'depth_out.txt'), ((Get-FeStamp ($now.AddHours(-24))) + " [Request] pid=1 reqN=1 model=x`r`n"), (New-Object System.Text.UTF8Encoding($false)))
                return [PSCustomObject]@{ Since = $since; StateText = $state }
            }

            function Start-FeCollector([string]$Tag, [int]$BudgetSec = 0, [string]$HealthUrl = 'http://127.0.0.1:1/health', [int]$DockerTimeoutSec = 0, [int]$IoPriority = -99, [int]$StateMaxBytes = 0, [string]$TailDepths = '', [int]$ReachFitMaxProbes = -99, [int]$SettleSeconds = -99) {
                $out = Join-Path $script:FeScratch ('fe-{0}.out.log' -f $Tag)
                $err = Join-Path $script:FeScratch ('fe-{0}.err.log' -f $Tag)
                # #2005: the shim's ANCHORED hold reads this path: it releases
                # on the collector's own clock (its start line's wall clock +
                # 4.2 s), so the #1796 pin does not depend on how fast this
                # seat starts a process.
                [System.IO.File]::WriteAllText((Join-Path $script:FeShimDir 'collector_out.txt'), $out, (New-Object System.Text.UTF8Encoding($false)))
                [void]$script:FeLaunched.Add($out)
                [void]$script:FeLaunched.Add($err)
                # The drain's own shape: powershell.exe -File, hidden window,
                # both streams redirected. Under 5.1 Start-Process quotes
                # nothing, so the argument line is one string, every argument
                # quoted.
                $a = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $script:CollectorPath,
                    '-Container', 'claudish-proxy', '-ClaudishHome', $script:FeHome,
                    '-HealthUrl', $HealthUrl)
                if ($BudgetSec -gt 0) { $a += @('-BudgetSec', "$BudgetSec") }
                if ($DockerTimeoutSec -gt 0) { $a += @('-DockerTimeoutSec', "$DockerTimeoutSec") }
                # -99 = "not passed": 0 (VeryLow) and -1 (the kill switch) are
                # real values of the collector's parameter (#1619 a).
                if ($IoPriority -ne -99) { $a += @('-IoPriority', "$IoPriority") }
                if ($StateMaxBytes -gt 0) { $a += @('-StateMaxBytes', "$StateMaxBytes") }
                if ($TailDepths -ne '') { $a += @('-TailDepths', $TailDepths) }
                # #1701 B1: -99 = "not passed" (0 = the search is off).
                if ($ReachFitMaxProbes -ne -99) { $a += @('-ReachFitMaxProbes', "$ReachFitMaxProbes") }
                # #1807: -99 = "not passed" (0 = no settle, the pre-#1807 shape).
                if ($SettleSeconds -ne -99) { $a += @('-SettleSeconds', "$SettleSeconds") }
                $argLine =(@($a | ForEach-Object { '"' + $_ + '"' })) -join ' '
                $p = Start-Process -FilePath 'powershell.exe' -ArgumentList $argLine -WindowStyle Hidden `
                    -WorkingDirectory $script:ScriptsRoot -RedirectStandardOutput $out -RedirectStandardError $err -PassThru
                $null = $p.Handle
                return [PSCustomObject]@{ Process = $p; Out = $out; Err = $err; Clock = [System.Diagnostics.Stopwatch]::StartNew() }
            }

            function Start-FeCollectorCommand([string]$Tag, [switch]$EmptyTailDepths) {
                # #1701 review N1 (16/12): an EMPTY -TailDepths cannot be bound
                # through -File. Measured under 5.1 and under pwsh 7:
                # `-TailDepths ""` is a binding error ("" is no Int32) and a
                # bare `-TailDepths` lacks its argument. Only a -Command call
                # binds it (`-TailDepths @()`, Count 0 on both). The drain
                # launches the collector with -File, so this is the one shape
                # that reaches the collector's empty-ladder guard.
                $out = Join-Path $script:FeScratch ('fe-{0}.out.log' -f $Tag)
                $err = Join-Path $script:FeScratch ('fe-{0}.err.log' -f $Tag)
                [void]$script:FeLaunched.Add($out)
                [void]$script:FeLaunched.Add($err)
                $tailArg = ''
                if ($EmptyTailDepths) { $tailArg = ' -TailDepths @()' }
                $command = "& '" + $script:CollectorPath + "' -Container claudish-proxy -ClaudishHome '" + $script:FeHome + "' -HealthUrl 'http://127.0.0.1:1/health'" + $tailArg
                $argLine = '-NoProfile -ExecutionPolicy Bypass -Command "' + $command + '"'
                $p = Start-Process -FilePath 'powershell.exe' -ArgumentList $argLine -WindowStyle Hidden `
                    -WorkingDirectory $script:ScriptsRoot -RedirectStandardOutput $out -RedirectStandardError $err -PassThru
                $null = $p.Handle
                return [PSCustomObject]@{ Process = $p; Out = $out; Err = $err; Clock = [System.Diagnostics.Stopwatch]::StartNew() }
            }

            # ---- helpers of the empty-slice pins (#1454) ----------------------
            # All instants are UTC, rendered the way the collector and docker
            # render theirs: the watermark at millisecond width, a container
            # line at nanosecond width.
            function Get-FeStamp([datetime]$AtUtc) {
                return $AtUtc.ToString('yyyy-MM-ddTHH:mm:ss.fffffff', [System.Globalization.CultureInfo]::InvariantCulture) + '00Z'
            }
            function Write-FeShimLines([string]$Name, [object[]]$Lines) {
                $path = Join-Path $script:FeShimDir $Name
                Remove-Item -LiteralPath $path -Force -ErrorAction SilentlyContinue
                if (@($Lines).Count -gt 0) {
                    [System.IO.File]::WriteAllText($path, ((@($Lines) | ForEach-Object { [string]$_ }) -join "`r`n") + "`r`n", (New-Object System.Text.UTF8Encoding($false)))
                }
            }
            function Set-FeWatermark([datetime]$SinceUtc) {
                $state = '{"SinceUtc":"' + $SinceUtc.ToString('yyyy-MM-ddTHH:mm:ss.fffZ', [System.Globalization.CultureInfo]::InvariantCulture) + '","Seen":[],"InstanceId":"","History":[]}'
                [System.IO.File]::WriteAllText((Join-Path $script:FeHome 'failover-events-state.json'), $state, (New-Object System.Text.UTF8Encoding($false)))
            }
            function Read-FeState {
                return ((Read-FeShared (Join-Path $script:FeHome 'failover-events-state.json')) | ConvertFrom-Json)
            }
            function Initialize-FeBacklogFixture([int]$BacklogMinutes, [object[]]$SliceLines, [object[]]$TailLines = @()) {
                # A watermark $BacklogMinutes deep, an EMPTY --since window,
                # and a newest container line one minute ago: the --since read
                # says nothing about the first slice, the tail-1 line is past
                # its close — the ambiguous case the ladder exists for.
                # NOTE `= @()` on TailLines: an omitted array parameter is
                # $null, and @($null).Count is 1 — the old guard then wrote an
                # EMPTY tail line and every pin below read 'tail probe line not
                # parseable' for the wrong reason (measured, first run of this
                # suite: seven e2e pins red on that single line).
                $null = Initialize-FeFixture -Mode 'ok'
                $now = (Get-Date).ToUniversalTime()
                Set-FeWatermark ($now.AddMinutes(-1 * $BacklogMinutes))
                Write-FeShimLines 'since_out.txt' @()
                # The ladder's rungs answer only what the pin says (#1454).
                Write-FeShimLines 'depth_out.txt' @()
                if ($TailLines.Count -eq 0) { $TailLines = @((Get-FeStamp ($now.AddMinutes(-1))) + ' [Request] pid=1 reqN=9 model=x') }
                Write-FeShimLines 'tail_out.txt' $TailLines
                Write-FeShimLines 'slice_out.txt' $SliceLines
                return $now
            }
            function Initialize-FeSlowReadFixture([int]$SliceMinutes = 15) {
                # A watermark 60 min deep, a state that ALREADY carries a
                # reduced slice, and a window read that answers but takes ~4 s
                # to exit (since_slow.flag): slow, and not a kill.
                $null = Initialize-FeFixture -Mode 'ok'
                $inv = [System.Globalization.CultureInfo]::InvariantCulture
                $now = (Get-Date).ToUniversalTime()
                $sinceText = $now.AddMinutes(-60).ToString('yyyy-MM-ddTHH:mm:ss.fffZ', $inv)
                $state = '{"SinceUtc":"' + $sinceText + '","Seen":[],"InstanceId":"","History":[],"SliceMinutes":' + $SliceMinutes + '}'
                [System.IO.File]::WriteAllText((Join-Path $script:FeHome 'failover-events-state.json'), $state, (New-Object System.Text.UTF8Encoding($false)))
                Write-FeShimLines 'since_out.txt' @((Get-FeStamp ($now.AddMinutes(-50))) + ' [Failover] ARMED bucket backlog (sonnet nominal) ttl=10min')
                # #1701: door 2 spans this 60-minute window too.
                Write-FeShimLines 'depth_out.txt' @((Get-FeStamp ($now.AddMinutes(-61))) + ' [Request] pid=1 reqN=1 model=x')
                Write-FeShimLines 'tail_out.txt' @((Get-FeStamp ($now.AddMinutes(-46))) + ' [Request] pid=1 reqN=9 model=x')
                [System.IO.File]::WriteAllText((Join-Path $script:FeShimDir 'since_slow.flag'), 'x')
                return $now
            }
            function Initialize-FeHoleFitFixture([int]$SliceMinutes = 15, [int]$Ceiling = 6203, [int]$SpanDepth = 0, [int]$ReachDepth = 0, $Hints = $null) {
                # #1763: a HOLED `local` log. The watermark sits 60 minutes deep
                # and the state already carries a $SliceMinutes slice, so the
                # window is [now - 60 min, now - 60 min + $SliceMinutes). Door
                # 1 (the time filter) answers NOTHING for it; the tail path
                # answers inside a band of DEPTHS: silent from $Ceiling on,
                # spanning from $SpanDepth on (0 = no depth spans: from
                # $ReachDepth on every answering depth starts INSIDE the
                # window, below it the newest line of the log answers).
                # $Hints = @{ Fit; Ceiling } pre-seeds the two edges a former
                # tick recorded. Returns the window's bounds: every line a pin
                # writes must lie inside them, with a margin for the clock.
                $null = Initialize-FeFixture -Mode 'ok'
                $inv = [System.Globalization.CultureInfo]::InvariantCulture
                $now = (Get-Date).ToUniversalTime()
                $since = $now.AddMinutes(-60)
                $until = $since.AddMinutes($SliceMinutes)
                $state = '{"SinceUtc":"' + $since.ToString('yyyy-MM-ddTHH:mm:ss.fffZ', $inv) + '","Seen":[],"InstanceId":"","History":[]'
                if ($null -ne $Hints) { $state += ',"TailFitDepth":' + [int]$Hints.Fit + ',"TailCeiling":' + [int]$Hints.Ceiling }
                $state = $state + ',"SliceMinutes":' + $SliceMinutes + '}'
                [System.IO.File]::WriteAllText((Join-Path $script:FeHome 'failover-events-state.json'), $state, (New-Object System.Text.UTF8Encoding($false)))
                Write-FeShimLines 'since_out.txt' @()
                Write-FeShimLines 'depth_out.txt' @()
                $newest = (Get-FeStamp ($now.AddMinutes(-1))) + ' [Request] pid=1 reqN=9 model=x'
                Write-FeShimLines 'tail_out.txt' @($newest)
                Write-FeShimLines 'fit.flag' @('x')
                # The shim appends to fit_argv.txt only while the file EXISTS:
                # created empty here, it records this tick's reads alone.
                [System.IO.File]::WriteAllText((Join-Path $script:FeShimDir 'fit_argv.txt'), '')
                Write-FeShimLines 'fit_shallow_out.txt' @($newest)
                if ($Ceiling -gt 0) { Write-FeShimLines 'fit_ceil.txt' @("$Ceiling") }
                if ($SpanDepth -gt 0) {
                    Write-FeShimLines 'fit_span.txt' @("$SpanDepth")
                    Write-FeShimLines 'fit_span_out.txt' @((Get-FeStamp ($since.AddMinutes(-1))) + ' [Request] pid=1 reqN=1 model=x')
                }
                if ($ReachDepth -gt 0) { Write-FeShimLines 'fit_reach.txt' @("$ReachDepth") }
                return [PSCustomObject]@{ Now = $now; Since = $since; Until = $until; SinceText = ($since.ToString('yyyy-MM-ddTHH:mm:ss.fffZ', $inv)); UntilText = ($until.ToString('yyyy-MM-ddTHH:mm:ss.fffZ', $inv)) }
            }
            function Get-FeTailDepths([string]$ArgvText) {
                # The depths of every tail-path SLICE read the fit shim
                # recorded, in order (fit_argv.txt: `logs <c> --tail K --since
                # S --until U --timestamps`, one per line).
                return ,@(@($ArgvText -split "`r?`n" | Where-Object { $_ }) | ForEach-Object { [int](($_ -split ' ')[3]) })
            }

            function Enable-FeIoDescendantProbe {
                # #1619 a. While ioprio.flag exists, every docker call of the
                # shim first launches a powershell.exe of its own - a
                # DESCENDANT of the collector - that prints the I/O priority
                # it inherited. Its P/Invoke is the suite's own: it shares no
                # code with the module under test. Read the answers with
                # Read-FeIoDescendantReadings.
                $probe = @'
$src = 'using System; using System.Runtime.InteropServices; public static class FeIoDescendant { [DllImport("kernel32.dll")] private static extern IntPtr GetCurrentProcess(); [DllImport("ntdll.dll")] private static extern int NtQueryInformationProcess(IntPtr h, int cls, out int info, int len, out int retLen); public static int Io() { int v; int rl; int s = NtQueryInformationProcess(GetCurrentProcess(), 0x21, out v, 4, out rl); if (s != 0) { return -1; } return v; } }'
Add-Type -TypeDefinition $src
Write-Output ('io={0} ps={1}' -f [FeIoDescendant]::Io(), $PSVersionTable.PSVersion.Major)
'@
                [System.IO.File]::WriteAllText((Join-Path $script:FeShimDir 'ioprio.ps1'), ($probe -replace "`r?`n", "`r`n"), (New-Object System.Text.ASCIIEncoding))
                [System.IO.File]::WriteAllText((Join-Path $script:FeShimDir 'ioprio.flag'), 'x')
            }
            function Read-FeIoDescendantReadings {
                $text = Read-FeShared (Join-Path $script:FeShimDir 'ioprio.txt')
                return ,@($text -split "`r?`n" | Where-Object { -not [string]::IsNullOrWhiteSpace($_) })
            }

            # ---- helpers of the life-change pins (#1701, criterion vii) -----
            function Start-FeHealthListener([string]$InstanceId) {
                # A real /health answer on a loopback port of the OS's own
                # choosing: the collector's probe is served by THIS test
                # process, one HTTP/1.1 200 per call. `Served` counts the
                # answers - a pin of two ticks reads two.
                $listener = New-Object System.Net.Sockets.TcpListener([System.Net.IPAddress]::Loopback, 0)
                $listener.Start(5)
                $port = ([System.Net.IPEndPoint]$listener.LocalEndpoint).Port
                $body = '{"instanceId":"' + $InstanceId + '"}'
                return [PSCustomObject]@{ Listener = $listener; Url = ("http://127.0.0.1:{0}/health" -f $port); Body = $body; Served = 0 }
            }
            function Wait-FeHealthServed($Health, $Run) {
                # Answers every /health call of ONE collector run until that
                # run exits (a 90 s bound). The caller asserts on the exit.
                $deadline = [DateTime]::UtcNow.AddSeconds(90)
                while (-not $Run.Process.HasExited -and [DateTime]::UtcNow -lt $deadline) {
                    if ($Health.Listener.Pending()) {
                        $client = $Health.Listener.AcceptTcpClient()
                        try {
                            $stream = $client.GetStream()
                            $stream.ReadTimeout = 2000
                            $req = ''
                            $buf = New-Object byte[] 1024
                            while ($req -notmatch "`r`n`r`n") {
                                $n = $stream.Read($buf, 0, $buf.Length)
                                if ($n -le 0) { break }
                                $req += [System.Text.Encoding]::ASCII.GetString($buf, 0, $n)
                            }
                            $resp = "HTTP/1.1 200 OK`r`nContent-Type: application/json`r`nContent-Length: $($Health.Body.Length)`r`nConnection: close`r`n`r`n$($Health.Body)"
                            $bytes = [System.Text.Encoding]::ASCII.GetBytes($resp)
                            $stream.Write($bytes, 0, $bytes.Length)
                            $stream.Flush()
                            $Health.Served = [int]$Health.Served + 1
                        } catch { } finally { $client.Close() }
                    } else {
                        Start-Sleep -Milliseconds 25
                    }
                }
            }
            function Get-FeUtc([string]$Iso) {
                # A UTC instant read from an ISO string, under both interpreters.
                $styles = [System.Globalization.DateTimeStyles]::AssumeUniversal -bor [System.Globalization.DateTimeStyles]::AdjustToUniversal
                return [datetime]::Parse($Iso, [System.Globalization.CultureInfo]::InvariantCulture, $styles)
            }
            function Initialize-FeBootFixture {
                # A CLOSED window [2026-11-27T23:50Z, 2026-11-28T00:20Z) that
                # holds a life change: the state's instance is
                # `previous-instance...`, /health answers `new-instance...`
                # (Start-FeHealthListener), and the shim's inspect answers
                # 2026-11-28T00:00Z - INSIDE the window. Every instant is
                # fixed before the tick: no clock skew moves a line across a
                # bound.
                #   door 1 (the --since read): one line at 23:51 - the window
                #                                as the time filter serves it;
                #   door 2: every rung's newest-K set reaches back only to
                #           00:30 (AFTER the change), and its slice read of the
                #           window holds nothing;
                #   the forward read:          23:40 | 23:51 | 00:25 - it
                #           brackets the window on both sides and holds no
                #           [Failover] line.
                # No reading reaches the new life's first lines (00:00 .. 00:30):
                # a closure would rest on door 1 alone.
                $null = Initialize-FeFixture -Mode 'ok'
                $since = Get-FeUtc '2026-11-27T23:50:00.000Z'
                $state = '{"SinceUtc":"2026-11-27T23:50:00.000Z","Seen":[],"InstanceId":"previous-instance-000000000000000000","History":[],"SliceMinutes":30}'
                [System.IO.File]::WriteAllText((Join-Path $script:FeHome 'failover-events-state.json'), $state, (New-Object System.Text.UTF8Encoding($false)))
                $w0 = (Get-FeStamp ($since.AddMinutes(-10))) + ' [Request] pid=1 reqN=2 model=x'
                $l1 = (Get-FeStamp ($since.AddMinutes(1))) + ' [Request] pid=1 reqN=7 model=x'
                $r = (Get-FeStamp ($since.AddMinutes(40))) + ' [Request] pid=1 reqN=8 model=x'
                $y = (Get-FeStamp ($since.AddMinutes(35))) + ' [Request] pid=1 reqN=9 model=x'
                $n = (Get-FeStamp ($since.AddMinutes(70))) + ' [Request] pid=1 reqN=10 model=x'
                Write-FeShimLines 'since_out.txt' @($l1)
                Write-FeShimLines 'tail_out.txt' @($n)
                Write-FeShimLines 'depth_out.txt' @($r)
                Write-FeShimLines 'whole_out.txt' @($w0)
                Write-FeShimLines 'after_out.txt' @($w0, $l1, $y)
                # Door 2's slice read of the window answers ONE BLANK LINE: the
                # shim's `slice_out.txt` branch (no file = the healthy default,
                # the window's own lines).
                Write-FeShimLines 'slice_out.txt' @('')
                return [PSCustomObject]@{ Since = $since; W0 = $w0; L1 = $l1; R = $r; Y = $y; N = $n }
            }
            function Initialize-FeBootAheadFixture([object[]]$Door1 = @()) {
                # #1771 (N3): a life change whose START LIES AHEAD of the
                # windows a backlog is still closing. The watermark sits at
                # 2026-11-27T23:20Z, slices are 30 minutes, the state's
                # instance is `previous-instance...`, /health answers
                # `new-instance...` (Start-FeHealthListener) and the shim's
                # inspect answers 2026-11-28T00:40Z:
                #   tick 1 reads [23:20, 23:50) and tick 2 [23:50, 00:20) -
                #                              both END BEFORE the start;
                #   tick 3 reads [00:20, 00:50) - it HOLDS the start.
                # $Door1 = the lines the time filter serves the window being
                # read (the pin's to write again before each tick). Door 2:
                # every rung's newest-K set reaches back only to 01:00 (after
                # every window), and its slice read of a window holds nothing.
                # The forward read: 23:10 | 23:30 | 00:05 | 00:55 - it
                # brackets every window on both sides. No reading reaches the
                # new life's first lines (00:40 .. 01:00).
                $null = Initialize-FeFixture -Mode 'ok'
                [System.IO.File]::WriteAllText((Join-Path $script:FeHome 'failover-events-state.json'), '{"SinceUtc":"2026-11-27T23:20:00.000Z","Seen":[],"InstanceId":"previous-instance-000000000000000000","History":[],"SliceMinutes":30}', (New-Object System.Text.UTF8Encoding($false)))
                [System.IO.File]::WriteAllText((Join-Path $script:FeShimDir 'inspect_out.txt'), '2026-11-28T00:40:00.000000000Z')
                $s = Get-FeUtc '2026-11-27T23:20:00.000Z'
                $w = (Get-FeStamp ($s.AddMinutes(-10))) + ' [Request] pid=1 reqN=2 model=x'
                $a = (Get-FeStamp ($s.AddMinutes(10))) + ' [Request] pid=1 reqN=7 model=x'
                $b = (Get-FeStamp ($s.AddMinutes(45))) + ' [Request] pid=1 reqN=8 model=x'
                $y = (Get-FeStamp ($s.AddMinutes(95))) + ' [Request] pid=1 reqN=9 model=x'
                $r = (Get-FeStamp ($s.AddMinutes(100))) + ' [Request] pid=1 reqN=10 model=x'
                $n = (Get-FeStamp ($s.AddMinutes(130))) + ' [Request] pid=1 reqN=11 model=x'
                Write-FeShimLines 'tail_out.txt' @($n)
                Write-FeShimLines 'depth_out.txt' @($r)
                Write-FeShimLines 'whole_out.txt' @($w)
                Write-FeShimLines 'after_out.txt' @($w, $a, $b, $y)
                Write-FeShimLines 'slice_out.txt' @('')
                Write-FeShimLines 'since_out.txt' $Door1
                return [PSCustomObject]@{ Since = $s; W = $w; A = $a; B = $b; Y = $y; R = $r; N = $n }
            }
            function Initialize-FeConfirmFixture([int[]]$SilentDepths = @()) {
                # #1771 (N7): ai-01's probe R4b, depth for depth. The CONTROL
                # ladder of the reach-fit pins (rungs 100 / 10000 / 100000000,
                # watermark 20 days deep, an EMPTY window), where every
                # bisection depth answers the REACH'S OWN LINE: Hi halves from
                # the top rung down to Lo + 1 (10001) in 26 probes, and the
                # confirm phase looks 16, 8, 4, 2 and 1 above it (10017,
                # 10009, 10005, 10003, 10002). No depth_island file: every
                # bisection depth carries its own answer file, so a depth in
                # $SilentDepths can answer NOTHING (an EMPTY file, exit 0) -
                # the measured shape of a silent answer (#1641). Returns the
                # window's bounds the way the collector renders them.
                $inv = [System.Globalization.CultureInfo]::InvariantCulture
                $styles = [System.Globalization.DateTimeStyles]::AssumeUniversal -bor [System.Globalization.DateTimeStyles]::AdjustToUniversal
                $fmt = 'yyyy-MM-ddTHH:mm:ss.fffZ'
                $now = Initialize-FeBacklogFixture -BacklogMinutes (20 * 24 * 60) -SliceLines @()
                $sinceText = $now.AddMinutes(-1 * 20 * 24 * 60).ToString($fmt, $inv)
                $since = [datetime]::Parse($sinceText, $inv, $styles)
                $until = $since.AddMinutes(30)
                $live = $until.AddHours(3)
                $x = $since.AddMinutes(-30)
                $inside = $until.AddHours(5)
                Write-FeShimLines 'depth_out.txt' @((Get-FeStamp $inside) + ' [Request] live')
                $reachLine = (Get-FeStamp $live) + ' [Request] live-first'
                Write-FeShimLines 'depth_100000000_out.txt' @($reachLine)
                # the reach's own line (the measured sequence: Lo + (Hi - Lo) / 2,
                # floored, Hi taking every answer)
                $bisect = @(50005000, 25007500, 12508750, 6259375, 3134687, 1572343, 791171, 400585, 205292, 107646, 58823, 34411, 22205, 16102, 13051, 11525, 10762, 10381, 10190, 10095, 10047, 10023, 10011, 10005, 10002, 10001)
                foreach ($d in $bisect) { Write-FeShimLines ('depth_{0}_out.txt' -f $d) @($reachLine) }
                foreach ($d in @('10017', '10009', '10005', '10003', '10002')) { Write-FeShimLines ('depth_{0}_out.txt' -f $d) @($reachLine) }
                foreach ($d in $SilentDepths) {
                    [System.IO.File]::WriteAllText((Join-Path $script:FeShimDir ('depth_{0}_out.txt' -f $d)), '')
                }
                Write-FeShimLines 'whole_out.txt' @((Get-FeStamp ($since.AddHours(-24))) + ' [Request] oldest')
                Write-FeShimLines 'after_out.txt' @(
                    ((Get-FeStamp $x) + ' [Request] before'),
                    ((Get-FeStamp $live) + ' [Request] after')
                )
                foreach ($rec in @('after_argv.txt', 'before_argv.txt', 'cross_argv.txt')) {
                    [System.IO.File]::WriteAllText((Join-Path $script:FeShimDir $rec), '')
                }
                return [PSCustomObject]@{ SinceText = $sinceText; UntilText = ($until.ToString($fmt, $inv)); Live = (Get-FeStamp $live) }
            }
            # The child's output file may still be held by the shim's orphaned
            # `ping` (handles are inherited): read it with full sharing.
            function Read-FeShared([string]$Path) {
                if (-not (Test-Path -LiteralPath $Path)) { return '' }
                $fs = [System.IO.File]::Open($Path, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, ([System.IO.FileShare]::ReadWrite -bor [System.IO.FileShare]::Delete))
                try {
                    $sr = New-Object System.IO.StreamReader($fs)
                    return $sr.ReadToEnd()
                } finally {
                    $fs.Dispose()
                }
            }
        }

        AfterAll {
            # Best effort: a hung shim leaves its `ping` orphaned for a few
            # seconds, holding the inherited handles. Nothing downstream needs
            # these files back (they are scratch), so this only shortens the
            # wait for the next reader — a still-held file is not a failure.
            $sw = [System.Diagnostics.Stopwatch]::StartNew()
            foreach ($f in @($script:FeLaunched)) {
                if (-not (Test-Path -LiteralPath $f)) { continue }
                while ($sw.Elapsed.TotalSeconds -lt 20) {
                    try {
                        $fs = [System.IO.File]::Open($f, [System.IO.FileMode]::Open, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::None)
                        $fs.Dispose()
                        break
                    } catch {
                        Start-Sleep -Milliseconds 250
                    }
                }
            }
            $env:Path = $script:FeOldPath
            $env:FE_SHIM_DIR = $script:FeOldShimDir
        }

        It 'AC3: a successful tick writes the start line, one line per step, the ok line with its cost, and its STATE' {
            $fx = Initialize-FeFixture -Mode 'ok'
            $run = Start-FeCollector -Tag 'ok'
            $run.Process.WaitForExit(60000) | Should -Be $true
            $run.Process.ExitCode | Should -Be 0
            $out = Read-FeShared $run.Out
            $out | Should -Match '\[failover-events\] start pid=\d+ container=claudish-proxy budget=100s docker-cap=60s'
            foreach ($s in @('docker-logs-since', 'docker-logs-tail', 'parse', 'health', 'state-write')) {
                $out | Should -Match ('\[failover-events\] step {0} t=\d+\.\ds' -f [regex]::Escape($s))
            }
            $out | Should -Match '\[failover-events\] ok since=.* t=\d+\.\ds budget-exhausted=False'
            $out.IndexOf('[failover-events] start') | Should -BeLessThan $out.IndexOf('step docker-logs-since')
            $out.IndexOf('step state-write') | Should -BeLessThan $out.IndexOf('[failover-events] ok ')
            # #1619 a: the first step of the tick says the I/O priority as the
            # kernel read it back (this child inherits the test's own), and
            # the tick record carries it
            $out | Should -Match '\[failover-events\] step io-priority t=\d+\.\ds requested=2 before=\d after=2'
            $out.IndexOf('[failover-events] start') | Should -BeLessThan $out.IndexOf('step io-priority')
            $out.IndexOf('step io-priority') | Should -BeLessThan $out.IndexOf('step docker-logs-since')
            $st = (Read-FeShared (Join-Path $script:FeHome 'failover-events-state.json')) | ConvertFrom-Json
            $st.WatermarkReason | Should -Be 'window-start'
            (ConvertTo-DockerSinceInstant $st.SinceUtc) | Should -BeGreaterThan (ConvertTo-DockerSinceInstant $fx.Since)
            $st.Last.BudgetSec | Should -Be 100
            $st.Last.BudgetExhausted | Should -Be $false
            ([double]$st.Last.ElapsedSec) | Should -BeGreaterThan 0
            # #1619: and the tick record carries what the step line said
            $st.Last.IoPriority | Should -Be 2
            $st.Last.IoPriorityWarning | Should -Be ''
            $st.Last.WatermarkReason | Should -Be 'window-start'
            $st.Last.SkippedFromUtc | Should -Be ''
            $st.Last.SkippedToUtc | Should -Be ''
            # #1816 AC2: the tick record says WHERE its seconds went. On this
            # healthy tick every door was read and the ladder ran, so the five
            # coarse figures are all measured (>= 0, never -1) and the ordered
            # table survives the state file's JSON round-trip.
            $st.Last.SetupSec | Should -BeGreaterOrEqual 0
            $st.Last.Door1Sec | Should -BeGreaterOrEqual 0
            $st.Last.TailProbeSec | Should -BeGreaterOrEqual 0
            $st.Last.LadderSec | Should -BeGreaterOrEqual 0
            $st.Last.AfterLadderSec | Should -BeGreaterOrEqual 0
            $st.Last.PhasesSec | Should -Not -BeNullOrEmpty
            $st.Last.PhasesSec.setup | Should -Not -BeNullOrEmpty
            $st.Last.PhasesSec.door1 | Should -Not -BeNullOrEmpty
            $st.Last.PhasesSec.PSObject.Properties.Name | Should -Contain 'ladder'
            $st.Last.PhasesSec.PSObject.Properties.Name | Should -Contain 'post'
            # the five coarse fields partition the tick: their sum is the
            # recorded ElapsedSec, to within the 0.1 s rounding of each field.
            $partSum = [double]$st.Last.SetupSec + [double]$st.Last.Door1Sec + [double]$st.Last.TailProbeSec + [double]$st.Last.LadderSec + [double]$st.Last.AfterLadderSec
            [Math]::Abs($partSum - [double]$st.Last.ElapsedSec) | Should -BeLessOrEqual 0.5
            (Read-FeShared (Join-Path $script:FeHome 'failover-events.log')) | Should -Match '\[Failover\] ARMED bucket test'
        }

        It '#1816 AC2 e2e: a phase that never opened reads -1 (NOT MEASURED), never 0 - and the seconds of a not-measured tick are still accounted for' {
            # A REFUSED tail probe does not ask for the ladder: the tail path
            # is never entered, so LadderSec has no measurement to report. A
            # 0 there would say "the tail path took no time" of a path that
            # never ran - the same lie as a killed read counted as a window.
            $fx = Initialize-FeFixture -Mode 'tailfail'
            $run = Start-FeCollector -Tag '1816-ac2-not-consulted'
            $run.Process.WaitForExit(60000) | Should -Be $true
            $st = Read-FeState
            $st.Last.Ok | Should -Be $false
            $st.Last.Coherence | Should -Be 'untested'
            $st.Last.LadderSec | Should -Be -1
            # the phases that DID open are measured
            $st.Last.SetupSec | Should -BeGreaterOrEqual 0
            $st.Last.Door1Sec | Should -BeGreaterOrEqual 0
            $st.Last.TailProbeSec | Should -BeGreaterOrEqual 0
            $st.Last.AfterLadderSec | Should -BeGreaterOrEqual 0
            # and no boundary of the tail path is in the ordered table
            $names = @($st.Last.PhasesSec.PSObject.Properties.Name)
            ($names -contains 'ladder') | Should -Be $false
            (@($names | Where-Object { $_ -match '^(rung-|fit-|whole-log)' })).Count | Should -Be 0
            # the table never holds a negative: an absent phase is absent
            foreach ($p in $st.Last.PhasesSec.PSObject.Properties) { ([double]$p.Value) | Should -BeGreaterOrEqual 0 -Because ("phase '{0}'" -f $p.Name) }
            # what WAS measured adds up to the tick: a not-measured tick
            # loses no second either
            $partSum = [double]$st.Last.SetupSec + [double]$st.Last.Door1Sec + [double]$st.Last.TailProbeSec + [double]$st.Last.AfterLadderSec
            [Math]::Abs($partSum - [double]$st.Last.ElapsedSec) | Should -BeLessOrEqual 0.5
        }

        It '#1816 AC2 e2e: an EMPTY ladder enters the tail path and reads no rung - the path is measured (it ran), the rungs are absent, and TailDepth still says -1' {
            # The ladder block is entered on a coherent probe even when
            # -TailDepths is empty: that is a measurement of the path (it
            # cost what it cost, here under the rounding), not an absence.
            # The absence is in the table: no rung boundary was ever taken.
            $fx = Initialize-FeFixture -Mode 'ok'
            $run = Start-FeCollectorCommand -Tag '1816-ac2-empty-ladder' -EmptyTailDepths
            $run.Process.WaitForExit(90000) | Should -Be $true
            $out = Read-FeShared $run.Out
            $out | Should -Not -Match 'step docker-logs-tail-slice'
            $st = Read-FeState
            $st.Last.Ok | Should -Be $false
            $st.Last.Coherence | Should -Be 'untested'
            $st.Last.TailDepth | Should -Be -1
            $st.Last.LadderSec | Should -BeGreaterOrEqual 0
            $names = @($st.Last.PhasesSec.PSObject.Properties.Name)
            ($names -contains 'ladder') | Should -Be $true
            (@($names | Where-Object { $_ -match '^(rung-|fit-|whole-log)' })).Count | Should -Be 0
            $partSum = [double]$st.Last.SetupSec + [double]$st.Last.Door1Sec + [double]$st.Last.TailProbeSec + [double]$st.Last.LadderSec + [double]$st.Last.AfterLadderSec
            [Math]::Abs($partSum - [double]$st.Last.ElapsedSec) | Should -BeLessOrEqual 0.5
        }

        It '#1816 AC3 e2e: a rung that ANSWERS without spanning the window is named in the record - read and paid, and not the one that closed it' {
            # #1816 AC3: the tick must say WHICH rungs it read. A rung whose
            # newest-K set starts INSIDE the window answered (its oldest line
            # was read) but did NOT span: it was paid for, in full, and the
            # window stayed open until a deeper rung closed it. That pair -
            # the answering rungs and the closing one - is what a rule that
            # stops paying for rungs that cannot span would weigh.
            $fx = Initialize-FeFixture -Mode 'ok'
            $now = (Get-Date).ToUniversalTime()
            Write-FeShimLines 'depth_100_out.txt' @((Get-FeStamp ($now.AddMinutes(-5))) + ' [Request] pid=1 reqN=1 model=x')
            $run = Start-FeCollector -Tag '1816-ac3-answered-rungs'
            $run.Process.WaitForExit(90000) | Should -Be $true
            $st = Read-FeState
            # the shallow rung answered, the deep one answered, and the deep
            # one is the one that closed the window
            @($st.Last.AnsweredRungs) | Should -Be @(100, 10000)
            $st.Last.AnsweredDepth | Should -Be 10000
            $st.Last.SpanDepth | Should -Be 10000
            # both rungs were paid: their three boundaries are in the ledger
            $names = @($st.Last.PhasesSec.PSObject.Properties.Name)
            foreach ($rung in @(100, 10000)) {
                ($names -contains ('rung-slice@{0}' -f $rung)) | Should -Be $true
                ($names -contains ('rung-depth@{0}' -f $rung)) | Should -Be $true
                ($names -contains ('rung-judge@{0}' -f $rung)) | Should -Be $true
            }
            # the rung that closed it was never read: the ladder stopped there
            ($names -contains 'rung-slice@100000000') | Should -Be $false
        }

        It '#1816 AC3 e2e: on a tick the FIRST rung answers AND closes, the record names that rung alone - the rungs that were never read are absent' {
            # The measurement is of what was READ: a rung the ladder never
            # asked must not appear in the list, and the deepest answering
            # rung is the one that closed the window.
            $fx = Initialize-FeFixture -Mode 'ok'
            $run = Start-FeCollector -Tag '1816-ac3-first-rung-closes'
            $run.Process.WaitForExit(90000) | Should -Be $true
            $st = Read-FeState
            @($st.Last.AnsweredRungs) | Should -Be @(100)
            $st.Last.AnsweredDepth | Should -Be 100
            $st.Last.SpanDepth | Should -Be 100
        }

        It '#1816 AC3 e2e: a tick that never consults the ladder records NO answering rung - an empty list and 0, never a missing field' {
            # A refused tail probe never opens the ladder: the record must say
            # so (an empty list, a zero) instead of leaving the fields out -
            # a field that does not exist reads as "not measured" later.
            $fx = Initialize-FeFixture -Mode 'tailfail'
            $run = Start-FeCollector -Tag '1816-ac3-no-ladder'
            $run.Process.WaitForExit(60000) | Should -Be $true
            $st = Read-FeState
            $st.Last.Ok | Should -Be $false
            $st.Last.LadderSec | Should -Be -1
            @($st.Last.AnsweredRungs).Count | Should -Be 0
            $st.Last.AnsweredDepth | Should -Be 0
        }

        It 'AC1: a WEDGED docker logs ends inside the budget, NOT MEASURED, watermark held, nothing written (a kill at the bound is not a window)' {
            $fx = Initialize-FeFixture -Mode 'hang'
            $run = Start-FeCollector -Tag 'hang' -BudgetSec 6
            $run.Process.WaitForExit(45000) | Should -Be $true
            $run.Clock.Elapsed.TotalSeconds | Should -BeLessThan 40
            $run.Process.ExitCode | Should -Be 1
            $out = Read-FeShared $run.Out
            $out | Should -Match 'step docker-logs-since t=\d+\.\ds timeout=\d+s'
            $out | Should -Match 'step health t=\d+\.\ds skipped: budget exhausted'
            $out | Should -Not -Match 'step docker-logs-tail'
            $out | Should -Match 'NOT MEASURED'
            $out | Should -Match 'killed at its \d+s bound'
            $out | Should -Match 'budget-exhausted=True'
            $st = (Read-FeShared (Join-Path $script:FeHome 'failover-events-state.json')) | ConvertFrom-Json
            $st.WatermarkReason | Should -Be 'held-not-measured'
            (ConvertTo-DockerSinceInstant $st.SinceUtc) | Should -Be (ConvertTo-DockerSinceInstant $fx.Since)
            (Test-Path -LiteralPath (Join-Path $script:FeHome 'failover-events.log')) | Should -Be $false
        }

        It 'a REFUSED tail probe is NOT MEASURED and HOLDS the watermark (it used to move it over a window nothing was written from)' {
            $fx = Initialize-FeFixture -Mode 'tailfail'
            $run = Start-FeCollector -Tag 'tailfail'
            $run.Process.WaitForExit(60000) | Should -Be $true
            $run.Process.ExitCode | Should -Be 1
            $out = Read-FeShared $run.Out
            $out | Should -Match 'step docker-logs-tail t=\d+\.\ds'
            $out | Should -Match 'coherence=untested'
            $out | Should -Match 'NOT MEASURED'
            $st = (Read-FeShared (Join-Path $script:FeHome 'failover-events-state.json')) | ConvertFrom-Json
            $st.WatermarkReason | Should -Be 'held-not-measured'
            (ConvertTo-DockerSinceInstant $st.SinceUtc) | Should -Be (ConvertTo-DockerSinceInstant $fx.Since)
        }

        It 'AC2: a collector KILLED in flight leaves its start line and the step it was in, and touches no state' {
            # The wedge is the /health probe pointed at a listener that accepts
            # but never answers: the collector blocks INSIDE its own process,
            # with no docker shim involved — so killing it leaves no orphan
            # grandchild holding anyone's handles (measured: a wedged docker
            # shim leaves an inherited-handle `cmd.exe` behind for ~20 s).
            $fx = Initialize-FeFixture -Mode 'ok'
            $listener = New-Object System.Net.Sockets.TcpListener([System.Net.IPAddress]::Loopback, 0)
            $listener.Start(5)
            $port = ([System.Net.IPEndPoint]$listener.LocalEndpoint).Port
            try {
                $run = Start-FeCollector -Tag 'killed' -HealthUrl ("http://127.0.0.1:{0}/health" -f $port)
                $seen = $false
                while ($run.Clock.Elapsed.TotalSeconds -lt 30 -and -not $run.Process.HasExited) {
                    if ((Read-FeShared $run.Out) -match 'step health') { $seen = $true; break }
                    Start-Sleep -Milliseconds 100
                }
                # The drain's own gesture at its bound.
                if (-not $run.Process.HasExited) { $run.Process.Kill(); $null = $run.Process.WaitForExit(10000) }
            } finally {
                $listener.Stop()
            }
            $seen | Should -Be $true
            $out = Read-FeShared $run.Out
            $out | Should -Match '\[failover-events\] start pid=\d+'
            foreach ($s in @('docker-logs-since', 'docker-logs-tail', 'parse', 'health')) {
                $out | Should -Match ('\[failover-events\] step {0} t=\d+\.\ds' -f [regex]::Escape($s))
            }
            $out | Should -Not -Match 'step docker-inspect'
            $out | Should -Not -Match 'NOT MEASURED'
            $out | Should -Not -Match '\[failover-events\] ok '
            (Read-FeShared (Join-Path $script:FeHome 'failover-events-state.json')) | Should -Be $fx.StateText
        }

        It '#1446: a read killed at its bound costs ONE SLICE — the next tick closes its window at since+slice, not at now' {
            # The spiral this pins: the window used to be open-ended (`--since`
            # alone), so a tick killed at its docker bound did not shrink the
            # next window — it GREW it, and the collector stayed in a burst
            # until a lucky fast read swallowed the backlog (04/12: 46 of 96
            # ticks not measured, four bursts up to 25, catch-ups of 287 895
            # lines). Red against that script, in two places: the shim receives
            # no `--until`, and the watermark jumps from the held instant to
            # now instead of advancing one slice.
            $null = Initialize-FeFixture -Mode 'hang'
            $now = (Get-Date).ToUniversalTime()
            $inv = [System.Globalization.CultureInfo]::InvariantCulture
            $fmt = 'yyyy-MM-ddTHH:mm:ss.fffZ'
            $backlogSince = $now.AddMinutes(-60).ToString($fmt, $inv)
            $state = '{"SinceUtc":"' + $backlogSince + '","Seen":[],"InstanceId":"","History":[]}'
            [System.IO.File]::WriteAllText((Join-Path $script:FeHome 'failover-events-state.json'), $state, (New-Object System.Text.UTF8Encoding($false)))

            # Tick 1: the docker CLI hangs past its 6 s bound and is killed.
            $run1 = Start-FeCollector -Tag 'spiral-killed' -BudgetSec 6
            $run1.Process.WaitForExit(45000) | Should -Be $true
            $run1.Process.ExitCode | Should -Be 1
            $st1 = (Read-FeShared (Join-Path $script:FeHome 'failover-events-state.json')) | ConvertFrom-Json
            $st1.WatermarkReason | Should -Be 'held-not-measured'
            (ConvertTo-DockerSinceInstant $st1.SinceUtc) | Should -Be (ConvertTo-DockerSinceInstant $backlogSince)

            # Tick 2: docker answers again, the backlog is still 60 min deep and
            # both lines sit inside the FIRST slice (so the coherence probe sees
            # the current segment).
            Remove-Item -LiteralPath (Join-Path $script:FeShimDir 'since_hang.flag') -Force
            $w = $now.AddMinutes(-50).ToString('yyyy-MM-ddTHH:mm:ss.fffffff', $inv) + '00Z'
            $t = $now.AddMinutes(-46).ToString('yyyy-MM-ddTHH:mm:ss.fffffff', $inv) + '00Z'
            [System.IO.File]::WriteAllText((Join-Path $script:FeShimDir 'since_out.txt'), ('{0} [Failover] ARMED bucket backlog (sonnet nominal) ttl=10min' -f $w) + "`r`n")
            [System.IO.File]::WriteAllText((Join-Path $script:FeShimDir 'tail_out.txt'), ('{0} [Request] pid=1 reqN=9 model=x' -f $t) + "`r`n")
            [System.IO.File]::WriteAllText((Join-Path $script:FeShimDir 'argv.txt'), '')

            $run2 = Start-FeCollector -Tag 'spiral-bounded'
            $run2.Process.WaitForExit(60000) | Should -Be $true
            $run2.Process.ExitCode | Should -Be 0
            $out2 = Read-FeShared $run2.Out
            $out2 | Should -Match 'until='

            $argv = Read-FeShared (Join-Path $script:FeShimDir 'argv.txt')
            $argv | Should -Match '--until'
            $m = [regex]::Match($argv, '--until\s+(\S+)')
            $m.Success | Should -Be $true
            $untilText = $m.Groups[1].Value.Trim('"')
            $sinceDt = [datetime]::Parse($backlogSince, $inv, ([System.Globalization.DateTimeStyles]::AssumeUniversal -bor [System.Globalization.DateTimeStyles]::AdjustToUniversal))
            # The slice is the collector's own ADAPTIVE value: tick 1 was
            # killed at its bound, so tick 2 asks for HALF the default (#1605).
            # The default is read from the collector's text, and it is strictly
            # more than one schedule period (the header's /mo N), so this one
            # measured tick of a 60-min backlog still leaves LESS than 60 min
            # behind: the backlog shrinks instead of being read whole.
            $collectorText = [System.IO.File]::ReadAllText($script:CollectorPath)
            $mo = [int][regex]::Match($collectorText, '/sc minute /mo (\d+)').Groups[1].Value
            $sliceMin = [int][regex]::Match($collectorText, '\[int\]\$SliceMinutes\s*=\s*(\d+)').Groups[1].Value
            $sliceMin | Should -BeGreaterThan $mo
            $sliceMin | Should -BeLessThan 60
            $st1 | Should -Not -BeNullOrEmpty
            $st1.SliceMinutes | Should -Be ([int][Math]::Floor($sliceMin / 2))
            $expectedUntil = $sinceDt.AddMinutes([int][Math]::Floor($sliceMin / 2)).ToString($fmt, $inv)
            # Half a slice, not the backlog: the close is well before now, and
            # the watermark still advances by it.
            $untilText | Should -Be $expectedUntil
            [string]::CompareOrdinal($untilText, $now.ToString($fmt, $inv)) | Should -BeLessThan 0

            $st2 = (Read-FeShared (Join-Path $script:FeHome 'failover-events-state.json')) | ConvertFrom-Json
            $st2.WatermarkReason | Should -Be 'window-start'
            (ConvertTo-DockerSinceInstant $st2.SinceUtc) | Should -Be (ConvertTo-DockerSinceInstant $untilText)
            # ConvertFrom-Json hands back a [datetime]: render both sides the
            # way the collector does, never compare the object to its text.
            (ConvertTo-DockerSinceInstant $st2.Last.UntilUtc) | Should -Be (ConvertTo-DockerSinceInstant $untilText)
            $st2.Last.SliceSaturated | Should -Be $true
            (Read-FeShared (Join-Path $script:FeHome 'failover-events.log')) | Should -Match '\[Failover\] ARMED bucket backlog'
        }

        # ---- #1605: progress under a slow read ------------------------------
        # The hub signature: the shim emits its lines and then sleeps past the
        # bound, so the window is killed. What the fix changes is the window
        # the NEXT tick asks for - before it, the same slice was re-read for
        # good (31 ticks, 7.5 h); after, half a slice closes and the watermark
        # moves.

        It '#1605: a tick killed at its bound HALVES the slice; the next clean tick reads that half and makes PROGRESS' {
            $inv = [System.Globalization.CultureInfo]::InvariantCulture
            $fmt = 'yyyy-MM-ddTHH:mm:ss.fffZ'
            $null = Initialize-FeFixture -Mode 'hang'
            $now = (Get-Date).ToUniversalTime()
            $backlogSince = $now.AddMinutes(-60).ToString($fmt, $inv)
            Set-FeWatermark $now.AddMinutes(-60)
            [System.IO.File]::WriteAllText((Join-Path $script:FeShimDir 'argv.txt'), '')

            # Tick 1: the CLI emits its lines, then sleeps past its bound (the
            # tick's 6 s budget, less its start-up).
            $run1 = Start-FeCollector -Tag 'adaptive-killed' -BudgetSec 6
            $run1.Process.WaitForExit(45000) | Should -Be $true
            $run1.Process.ExitCode | Should -Be 1
            $out1 = Read-FeShared $run1.Out
            $out1 | Should -Match 'killed at its \d+s bound'
            $out1 | Should -Match 'slice=30m->15m read=\d+\.\ds'
            $out1 | Should -Match 'step docker-logs-since t=\d+\.\ds timeout=\d+s slice=30m'
            $st1 = Read-FeState
            $st1.WatermarkReason | Should -Be 'held-not-measured'
            (ConvertTo-DockerSinceInstant $st1.SinceUtc) | Should -Be (ConvertTo-DockerSinceInstant $backlogSince)
            $st1.SliceMinutes | Should -Be 15
            $st1.Last.SliceMinutes | Should -Be 30
            $st1.Last.NextSliceMinutes | Should -Be 15
            $st1.Last.NextSliceReason | Should -Be 'halved-after-killed-read'
            # the read ran to its bound, and the record says so: the bound is
            # read from the step line (the budget less the start-up, never
            # assumed), and the kill lands on it - not before, not a second after
            $bound = [int]([regex]::Match($out1, 'step docker-logs-since t=\d+\.\ds timeout=(\d+)s')).Groups[1].Value
            $bound | Should -BeGreaterThan 0
            $st1.Last.LogsReadSec | Should -BeGreaterOrEqual ($bound - 0.3)
            $st1.Last.LogsReadSec | Should -BeLessThan ($bound + 1)

            # Tick 2: docker answers. The window asked for is HALF a slice, and
            # it is measured - the watermark finally moves, by 15 minutes.
            # argv.txt is cleared so the line read below is tick 2's own.
            Remove-Item -LiteralPath (Join-Path $script:FeShimDir 'since_hang.flag') -Force
            [System.IO.File]::WriteAllText((Join-Path $script:FeShimDir 'argv.txt'), '')
            Write-FeShimLines 'since_out.txt' @((Get-FeStamp ($now.AddMinutes(-50))) + ' [Failover] ARMED bucket backlog (sonnet nominal) ttl=10min')
            Write-FeShimLines 'tail_out.txt' @((Get-FeStamp ($now.AddMinutes(-46))) + ' [Request] pid=1 reqN=9 model=x')

            $run2 = Start-FeCollector -Tag 'adaptive-progress'
            $run2.Process.WaitForExit(60000) | Should -Be $true
            $run2.Process.ExitCode | Should -Be 0
            $out2 = Read-FeShared $run2.Out
            $argv = Read-FeShared (Join-Path $script:FeShimDir 'argv.txt')
            $untilText = ([regex]::Match($argv, '--until\s+(\S+)')).Groups[1].Value.Trim('"')
            $untilText | Should -Be ($now.AddMinutes(-45).ToString($fmt, $inv))
            $st2 = Read-FeState
            $st2.WatermarkReason | Should -Be 'window-start'
            (ConvertTo-DockerSinceInstant $st2.SinceUtc) | Should -Be (ConvertTo-DockerSinceInstant $untilText)
            $st2.Last.SliceMinutes | Should -Be 15
            # clean, still saturated, and INSTANT (far inside half its bound):
            # the ladder climbs back one rung
            $st2.Last.NextSliceMinutes | Should -Be 30
            $st2.Last.NextSliceReason | Should -Be 'grown-after-clean-slice'
            $st2.SliceMinutes | Should -Be 30
            $out2 | Should -Match 'slice=15m->30m read=\d+\.\ds'
            (Read-FeShared (Join-Path $script:FeHome 'failover-events.log')) | Should -Match '\[Failover\] ARMED bucket backlog'
        }

        It '#1605: a tick NOT MEASURED for another reason leaves the slice ALONE (a refused probe does not get faster with a smaller window)' {
            $null = Initialize-FeFixture -Mode 'tailfail'
            $run = Start-FeCollector -Tag 'adaptive-refused'
            $run.Process.WaitForExit(60000) | Should -Be $true
            $run.Process.ExitCode | Should -Be 1
            $out = Read-FeShared $run.Out
            $out | Should -Match 'coherence=untested'
            $out | Should -Match 'slice=30m->30m'
            $st = Read-FeState
            $st.SliceMinutes | Should -Be 30
            $st.Last.NextSliceMinutes | Should -Be 30
            $st.Last.NextSliceReason | Should -Be 'unchanged-not-a-killed-read'
        }

        # ---- #1605: the growth needs ROOM -----------------------------------
        # Doubling on every clean saturated tick reads as "the read rate
        # recovered", and one clean read says no such thing when half a slice
        # fits and the whole one does not - the measured night's own regime
        # (the slice needed 227 lines/s, half of it 113, the reads ran at 15
        # to 185). There it is a ping-pong: 30 killed, 15 clean, 30 killed -
        # one tick in two not measured, the backlog growing 7.5 min per tick
        # where holding at 15 breaks even. The slice grows only when the read
        # that just happened finished in at most HALF its bound.

        It '#1605: a clean saturated tick whose read used more than HALF its bound HOLDS the slice - half fitting while the whole does not is not a ping-pong' {
            $null = Initialize-FeSlowReadFixture -SliceMinutes 15

            # ~4 s read under a 7 s bound: it fits, its double does not.
            $run = Start-FeCollector -Tag 'adaptive-slow-hold' -DockerTimeoutSec 7
            $run.Process.WaitForExit(60000) | Should -Be $true
            $run.Process.ExitCode | Should -Be 0
            $out = Read-FeShared $run.Out
            $out | Should -Not -Match 'killed at its'
            $out | Should -Match '\[failover-events\] ok '
            $out | Should -Match 'slice=15m->15m'
            $st = Read-FeState
            # measured, so the watermark DID move (by one 15-minute slice)
            $st.WatermarkReason | Should -Be 'window-start'
            $st.Last.SliceSaturated | Should -Be $true
            $st.Last.SliceMinutes | Should -Be 15
            $st.Last.NextSliceMinutes | Should -Be 15
            $st.Last.NextSliceReason | Should -Be 'held-no-room-to-double'
            $st.SliceMinutes | Should -Be 15
            # the read is timed, and the record carries the number the
            # decision was made on
            $st.Last.LogsReadSec | Should -BeGreaterThan 3.5
            $st.Last.LogsReadSec | Should -BeLessThan 7
        }

        It '#1605: the SAME slow read under a WIDE bound has room and climbs one rung - holding is a judgement on the bound, not on slowness' {
            $null = Initialize-FeSlowReadFixture -SliceMinutes 15

            # ~4 s read under a 20 s bound: twice it still fits.
            $run = Start-FeCollector -Tag 'adaptive-slow-room' -DockerTimeoutSec 20
            $run.Process.WaitForExit(60000) | Should -Be $true
            $run.Process.ExitCode | Should -Be 0
            $out = Read-FeShared $run.Out
            $out | Should -Match 'slice=15m->30m'
            $st = Read-FeState
            $st.Last.SliceMinutes | Should -Be 15
            $st.Last.NextSliceMinutes | Should -Be 30
            $st.Last.NextSliceReason | Should -Be 'grown-after-clean-slice'
            $st.SliceMinutes | Should -Be 30
        }

        # ---- #1796: the budget spent AFTER a completed read ------------------
        # Measured on the hub (myia-po-2025), 18/12 07:16-09:31Z: ten ticks
        # re-read the same 30-minute window of 20 149-20 204 lines. The docker
        # read finished in 1.8-2.6 s and was NOT killed; the tick spent
        # 118-212 s of its 100 s budget processing it, skipped the tail-path
        # slice read (and the health probe) for budget and ended `untested`.
        # The slice stayed at 30 min - the decision only shrank after a
        # KILLED read - and the next tick re-read the same window forever.
        # The shim replays the shape: the window read answers at once, the
        # `--tail 1` probe takes ~4 s (tail_hold.flag) and eats the 6 s
        # budget, so the tail-path slice read is the call skipped for budget.
        # #2005: that ~4 s is ANCHORED on the collector's own clock
        # (fe_hold.ps1), so the tick's elapsed lands in the band this shape
        # needs whatever the seat's speed is: the pin below asserts the band,
        # so a probe killed at its bound (the OTHER shape, the one po-2028
        # saw) cannot pass as this one.

        It '#1796: a tick whose budget ran out BEFORE the tail-path slice read HALVES the next slice (read OK, slice 30 -> 15) - the hub livelock' {
            $null = Initialize-FeSlowReadFixture -SliceMinutes 30
            Remove-Item -LiteralPath (Join-Path $script:FeShimDir 'since_slow.flag') -Force
            [System.IO.File]::WriteAllText((Join-Path $script:FeShimDir 'tail_hold.flag'), 'x')

            $run = Start-FeCollector -Tag '1796-budget-halve' -BudgetSec 6 -DockerTimeoutSec 20
            $run.Process.WaitForExit(60000) | Should -Be $true
            $run.Process.ExitCode | Should -Be 1
            $out = Read-FeShared $run.Out
            # the window read COMPLETED: nothing was killed, the probe ran
            $out | Should -Not -Match 'killed at its'
            $out | Should -Match 'step docker-logs-tail-slice t=\d+\.\ds depth=100 skipped: budget exhausted'
            $out | Should -Match 'NOT MEASURED'
            $out | Should -Match 'budget-exhausted=True; slice=30m->15m'
            # #2005: the tick's elapsed at the skipped slice read is inside the
            # band where THIS shape is the only possible reading: the budget
            # was spent (> 4 s of a 6 s budget, so the slice read was refused)
            # and the probe still answered inside its bound (the bound is
            # floor(6 - elapsed), so a probe that started at 0.5 s is killed
            # at 5.5 s; the 'killed at its' line above is what says it was
            # NOT killed). The anchored hold lands it at ~4.3 s, whatever the
            # seat's speed: it releases on the collector's own clock. The
            # upper bound is 6 s - the last instant of the budget - and not
            # 5 s: a jammed seat can wake the hold more than a second late
            # (measured ai-01 30/12 under 16 CPU burners: the hold woke
            # 1.15-1.44 s past its release, the answer at 5.1-5.7 s, the
            # shape still the right one).
            $sliceT = [double]([regex]::Match($out, 'step docker-logs-tail-slice t=(\d+\.\d+)s').Groups[1].Value)
            $sliceT | Should -BeGreaterThan 4.0
            $sliceT | Should -BeLessThan 6.0
            $st = Read-FeState
            # the watermark rule is untouched: a held tick still holds
            $st.WatermarkReason | Should -Be 'held-not-measured'
            $st.Last.Ok | Should -Be $false
            $st.Last.Coherence | Should -Be 'untested'
            $st.Last.CoherenceReason | Should -Be 'budget exhausted before the tail-path slice read'
            $st.Last.BudgetExhausted | Should -Be $true
            $st.Last.SliceMinutes | Should -Be 30
            $st.Last.NextSliceMinutes | Should -Be 15
            $st.Last.NextSliceReason | Should -Be 'halved-after-budget-exhausted'
            $st.SliceMinutes | Should -Be 15
        }

        It '#2005: the #1796 probe is released on the COLLECTOR''s clock - the hold ran, and it anchored on the collector, never on the probe''s own start' {
            # The #1796 pin above cannot say whether the ANCHOR was used: its
            # band (4.0 s, 6.0 s) is reached by a fast seat even with the
            # plain sleep, and the anchor is what makes it hold on a loaded
            # one. The hold writes its own trace, so the trace says it: the
            # anchor is the collector's tick line ('how=tick') or the
            # collector's process start behind it ('how=collector-start') -
            # and NEVER the probe's own start ('how=shim-start'), which is
            # the seat's latency all over again. A fixture that went back to
            # the plain sleep leaves no trace for that tick at all: that
            # mutant dies here, on every seat.
            $inv = [System.Globalization.CultureInfo]::InvariantCulture
            $styles = [System.Globalization.DateTimeStyles]::AdjustToUniversal -bor [System.Globalization.DateTimeStyles]::AssumeUniversal
            $tickText = [regex]::Match((Read-FeShared (Join-Path $script:FeScratch 'fe-1796-budget-halve.out.log')), '\[failover-events\] start .*at=(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d+)Z').Groups[1].Value
            $tickText | Should -Not -Be ''
            $tick = [datetime]::Parse($tickText, $inv, $styles)
            $holds = @()
            foreach ($l in ((Read-FeShared (Join-Path $script:FeScratch 'fe_hold.log')) -split "`r?`n")) {
                if ($l -match '^hold start=(\S+) anchor=(\S+) how=(\S+) release=(\S+) collector=(\S+)') {
                    $holds += [PSCustomObject]@{
                        Start = [datetime]::Parse($Matches[1], $inv, $styles)
                        Anchor = $Matches[2]
                        How = $Matches[3]
                        Release = [datetime]::Parse($Matches[4], $inv, $styles)
                        Collector = $Matches[5]
                    }
                }
            }
            # the holds that ran inside THAT tick. The window is wide on
            # purpose: what the hold waits for before it starts is the seat's
            # own process-startup latency (the shim's cmd.exe + the helper's
            # powershell.exe), measured 1-3 s here, more on a slow runner - and
            # this pin is read RIGHT AFTER the #1796 pin, so nothing else can
            # have written a hold inside that window.
            $mine = @($holds | Where-Object { $_.Start -ge $tick.AddSeconds(-2) -and $_.Start -le $tick.AddSeconds(30) })
            $mine.Count | Should -Be 1
            $h = $mine[0]
            # the anchor is on the COLLECTOR's clock, never on the probe's own
            ($h.How -eq 'tick' -or $h.How -eq 'collector-start') | Should -Be $true
            if ($h.How -eq 'tick') {
                # the collector's own start line, to the millisecond
                ([datetime]::Parse($h.Anchor, $inv, $styles)) | Should -Be $tick
                ($h.Release - $tick).TotalSeconds | Should -BeGreaterThan 4.19
                ($h.Release - $tick).TotalSeconds | Should -BeLessThan 4.21
            } else {
                # the collector's process start, one hold later
                $coll = [datetime]::Parse($h.Collector, $inv, $styles)
                ($h.Release - $coll).TotalSeconds | Should -BeGreaterThan 4.89
                ($h.Release - $coll).TotalSeconds | Should -BeLessThan 4.91
                # and that this run's collector is the one that printed the tick:
                # its spawn PRECEDES its tick line, and it is not a stale file.
                # The lower bound is loose ON PURPOSE. What sits between the
                # spawn and the tick line is the collector's own startup
                # (PowerShell's startup plus the script's prologue): measured
                # 0.44-0.77 s on ai-01 30/12, and SEAT LATENCY is not what
                # this pin is about - a tight bound would redden this pin on a
                # slow seat (the CI's 2-vCPU runner) for a reason that is not a
                # defect. The band the collector MEASURES is the e2e pin's
                # business (the time of the slice read itself), and the
                # constant that puts the hold on the collector's clock is
                # pinned exactly, just above.
                $coll | Should -BeGreaterThan $tick.AddSeconds(-30)
                $coll | Should -BeLessThan $tick.AddSeconds(1)
            }
        }

        It '#1796 control: the same held tick with NOTHING running out keeps its slice (a refused probe, no budget spent)' {
            $null = Initialize-FeFixture -Mode 'tailfail'
            $inv = [System.Globalization.CultureInfo]::InvariantCulture
            $sinceText = (Get-Date).ToUniversalTime().AddMinutes(-60).ToString('yyyy-MM-ddTHH:mm:ss.fffZ', $inv)
            $state = '{"SinceUtc":"' + $sinceText + '","Seen":[],"InstanceId":"","History":[],"SliceMinutes":15}'
            [System.IO.File]::WriteAllText((Join-Path $script:FeHome 'failover-events-state.json'), $state, (New-Object System.Text.UTF8Encoding($false)))

            $run = Start-FeCollector -Tag '1796-no-runout'
            $run.Process.WaitForExit(60000) | Should -Be $true
            $run.Process.ExitCode | Should -Be 1
            $out = Read-FeShared $run.Out
            $out | Should -Match 'NOT MEASURED'
            $out | Should -Match 'slice=15m->15m'
            $st = Read-FeState
            $st.WatermarkReason | Should -Be 'held-not-measured'
            $st.Last.BudgetExhausted | Should -Be $false
            $st.Last.SliceMinutes | Should -Be 15
            $st.Last.NextSliceMinutes | Should -Be 15
            $st.Last.NextSliceReason | Should -Be 'unchanged-not-a-killed-read'
            $st.SliceMinutes | Should -Be 15
        }

        It '#1796 control: budget exhausted BEFORE the docker read even ran leaves the slice alone (a read that never ran is not a width)' {
            $null = Initialize-FeSlowReadFixture -SliceMinutes 15
            Remove-Item -LiteralPath (Join-Path $script:FeShimDir 'since_slow.flag') -Force

            # a 1 s budget is below the 2 s floor of the very first call
            $run = Start-FeCollector -Tag '1796-never-ran' -BudgetSec 1
            $run.Process.WaitForExit(60000) | Should -Be $true
            $run.Process.ExitCode | Should -Be 1
            $out = Read-FeShared $run.Out
            $out | Should -Match 'step docker-logs-since t=\d+\.\ds skipped: budget exhausted'
            $out | Should -Match 'slice=15m->15m'
            $st = Read-FeState
            $st.WatermarkReason | Should -Be 'held-not-measured'
            $st.Last.BudgetExhausted | Should -Be $true
            $st.Last.SliceMinutes | Should -Be 15
            $st.Last.NextSliceMinutes | Should -Be 15
            $st.Last.NextSliceReason | Should -Be 'unchanged-not-a-killed-read'
            $st.SliceMinutes | Should -Be 15
        }

        # ---- #1816: the tick must have room to double ------------------------
        # Measured on the hub, 19/12 05:16:04Z: a 15-minute tick closed its
        # window on a 1.0 s door-1 read (room under any bound), skipped no
        # call, and spent 96.1 s of its 100 s budget in the tail ladder - and
        # doubled the slice on the read alone. The shim replays the shape with
        # what it has: the window read answers, then takes ~4 s to exit
        # (since_slow.flag - slow, and it has room under its bound), the
        # `--tail 1` probe does the same (tail_slow.flag), and the tick lands
        # around 9 s. Against a 15 s budget that is over half of it; against
        # 40 s it is under a quarter.

        It '#1816: a tick whose READ had room but which spent more than HALF its budget HOLDS the slice - no call skipped, the window closed, the reason names the tick' {
            $null = Initialize-FeSlowReadFixture -SliceMinutes 15
            [System.IO.File]::WriteAllText((Join-Path $script:FeShimDir 'tail_slow.flag'), 'x')

            $run = Start-FeCollector -Tag '1816-tick-hold' -BudgetSec 15
            $run.Process.WaitForExit(60000) | Should -Be $true
            $run.Process.ExitCode | Should -Be 0
            $out = Read-FeShared $run.Out
            $out | Should -Not -Match 'killed at its'
            $out | Should -Not -Match 'skipped: budget exhausted'
            $out | Should -Match '\[failover-events\] ok '
            $out | Should -Match 'slice=15m->15m'
            $st = Read-FeState
            # measured, so the watermark DID move (by one 15-minute slice)
            $st.WatermarkReason | Should -Be 'window-start'
            $st.Last.SliceSaturated | Should -Be $true
            $st.Last.BudgetExhausted | Should -Be $false
            $st.Last.SliceMinutes | Should -Be 15
            $st.Last.NextSliceMinutes | Should -Be 15
            $st.Last.NextSliceReason | Should -Be 'held-tick-too-long-to-double'
            $st.SliceMinutes | Should -Be 15
            # the read had room (twice it fits the bound it was given); the
            # tick did not (twice its length does not fit the budget). The two
            # slow calls are ~4 s each: the tick is over 7.5 s on that alone,
            # and no call is skipped below 13 s.
            $st.Last.LogsReadSec | Should -BeGreaterThan 3.5
            $st.Last.ElapsedSec | Should -BeGreaterThan 7.5
            $st.Last.ElapsedSec | Should -BeLessThan 13
        }

        It '#2005: the #1816 tick pays its TWO holds in plain sleeps - the anchored hold is not spent twice on one tick' {
            # A tick that makes two slow calls in a row needs two holds: ONE
            # release point pays one of them (measured 30/12 on the CI seat:
            # the tick landed at 7.3 s under a 15 s budget, where the pin
            # needs more than 7.5, and the slice grew instead of holding).
            # So the #1816 pair keeps the plain sleep, and the ANCHORED hold
            # is not called at all for that tick - the trace says so: no hold
            # inside its window.
            $inv = [System.Globalization.CultureInfo]::InvariantCulture
            $styles = [System.Globalization.DateTimeStyles]::AdjustToUniversal -bor [System.Globalization.DateTimeStyles]::AssumeUniversal
            $tickText = [regex]::Match((Read-FeShared (Join-Path $script:FeScratch 'fe-1816-tick-hold.out.log')), '\[failover-events\] start .*at=(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d+)Z').Groups[1].Value
            $tickText | Should -Not -Be ''
            $tick = [datetime]::Parse($tickText, $inv, $styles)
            $starts = @()
            foreach ($l in ((Read-FeShared (Join-Path $script:FeScratch 'fe_hold.log')) -split "`r?`n")) {
                if ($l -match '^hold start=(\S+)') { $starts += [datetime]::Parse($Matches[1], $inv, $styles) }
            }
            @($starts | Where-Object { $_ -ge $tick.AddSeconds(-2) -and $_ -le $tick.AddSeconds(15) }).Count | Should -Be 0
        }

        It '#1816 control: the SAME slow tick under a budget it uses about a quarter of still climbs one rung - the hold is a judgement on the budget, not on the slowness of the calls' {
            $null = Initialize-FeSlowReadFixture -SliceMinutes 15
            [System.IO.File]::WriteAllText((Join-Path $script:FeShimDir 'tail_slow.flag'), 'x')

            $run = Start-FeCollector -Tag '1816-tick-room' -BudgetSec 40
            $run.Process.WaitForExit(60000) | Should -Be $true
            $run.Process.ExitCode | Should -Be 0
            $out = Read-FeShared $run.Out
            $out | Should -Not -Match 'skipped: budget exhausted'
            $out | Should -Match 'slice=15m->30m'
            $st = Read-FeState
            $st.WatermarkReason | Should -Be 'window-start'
            $st.Last.BudgetExhausted | Should -Be $false
            $st.Last.SliceMinutes | Should -Be 15
            $st.Last.NextSliceMinutes | Should -Be 30
            $st.Last.NextSliceReason | Should -Be 'grown-after-clean-slice'
            $st.SliceMinutes | Should -Be 30
        }

        # ---- #1605: the stored slice is read through the CALLER's bounds ----
        # Get-FailoverNextSlice clamps an out-of-range stored value, but that
        # clamp governs the NEXT slice only. The slice THIS tick closes its
        # window with is read at the glue, and Get-FailoverWindowUntil does
        # not clamp its caller: a stored 120 under a default of 30 would read
        # a 120-minute window - four times the bound the operator set, the
        # #1446 kill this PR exists to avoid - and a stored 3 under a floor
        # of 5 would read below the floor the parameter promises. The glue's
        # own comment says "an absent or out-of-range value reads as the
        # default": both pins hold THAT reading, asserted on the width
        # actually asked for (the step line and the stubbed --until), not on
        # the record's SliceMinutes alone.

        It '#1605: a state whose stored slice is ABOVE the default reads as the DEFAULT - the window asked for is the default width, never the stored one' {
            $inv = [System.Globalization.CultureInfo]::InvariantCulture
            $fmt = 'yyyy-MM-ddTHH:mm:ss.fffZ'
            # The two bounds the glue reads through, taken from the collector's
            # own text so a future default change moves the pin with them.
            $collectorText = [System.IO.File]::ReadAllText($script:CollectorPath)
            $sliceMin = [int][regex]::Match($collectorText, '\[int\]\$SliceMinutes\s*=\s*(\d+)').Groups[1].Value
            $floorMin = [int][regex]::Match($collectorText, '\[int\]\$MinSliceMinutes\s*=\s*(\d+)').Groups[1].Value
            $sliceMin | Should -BeGreaterThan $floorMin
            $now = Initialize-FeSlowReadFixture -SliceMinutes ($sliceMin * 4)
            # The width is the behaviour at stake, not the read speed: drop
            # the slow flag the fixture arms.
            Remove-Item -LiteralPath (Join-Path $script:FeShimDir 'since_slow.flag') -Force
            [System.IO.File]::WriteAllText((Join-Path $script:FeShimDir 'argv.txt'), '')

            $run = Start-FeCollector -Tag 'adaptive-state-above'
            $run.Process.WaitForExit(60000) | Should -Be $true
            $run.Process.ExitCode | Should -Be 0
            $out = Read-FeShared $run.Out
            # The step line asks for the default, and nowhere does the run say
            # the stored four-times width.
            $out | Should -Match ('step docker-logs-since t=\d+\.\ds timeout=\d+s slice={0}m since=' -f $sliceMin)
            $out | Should -Not -Match ('slice={0}m' -f ($sliceMin * 4))
            # The stub was handed a default-width window: the watermark is 60
            # minutes deep, so the close sits one default before now - not the
            # 4x close (the window start), not anything narrower.
            $argv = Read-FeShared (Join-Path $script:FeShimDir 'argv.txt')
            $untilText = ([regex]::Match($argv, '--until\s+(\S+)')).Groups[1].Value.Trim('"')
            $untilText | Should -Be ($now.AddMinutes(-1 * $sliceMin).ToString($fmt, $inv))
            # The record agrees - the tick itself was measured on that width.
            $st = Read-FeState
            $st.Last.SliceMinutes | Should -Be $sliceMin
            $st.Last.SliceSaturated | Should -Be $true
            $st.WatermarkReason | Should -Be 'window-start'
            (ConvertTo-DockerSinceInstant $st.SinceUtc) | Should -Be (ConvertTo-DockerSinceInstant $untilText)
        }

        It '#1605: a state whose stored slice is BELOW the floor reads as the DEFAULT - never the stored width, never a clamp to the floor' {
            $inv = [System.Globalization.CultureInfo]::InvariantCulture
            $fmt = 'yyyy-MM-ddTHH:mm:ss.fffZ'
            $collectorText = [System.IO.File]::ReadAllText($script:CollectorPath)
            $sliceMin = [int][regex]::Match($collectorText, '\[int\]\$SliceMinutes\s*=\s*(\d+)').Groups[1].Value
            $floorMin = [int][regex]::Match($collectorText, '\[int\]\$MinSliceMinutes\s*=\s*(\d+)').Groups[1].Value
            $sliceMin | Should -BeGreaterThan $floorMin
            $below = [Math]::Max(1, $floorMin - 2)
            $below | Should -BeLessThan $floorMin
            $now = Initialize-FeSlowReadFixture -SliceMinutes $below
            Remove-Item -LiteralPath (Join-Path $script:FeShimDir 'since_slow.flag') -Force
            [System.IO.File]::WriteAllText((Join-Path $script:FeShimDir 'argv.txt'), '')

            $run = Start-FeCollector -Tag 'adaptive-state-below'
            $run.Process.WaitForExit(60000) | Should -Be $true
            $run.Process.ExitCode | Should -Be 0
            $out = Read-FeShared $run.Out
            # The default: neither the stored below-floor width nor a clamp to
            # the floor itself ("reads as the default", the glue's comment).
            $out | Should -Match ('step docker-logs-since t=\d+\.\ds timeout=\d+s slice={0}m since=' -f $sliceMin)
            $out | Should -Not -Match ('slice={0}m|slice={1}m' -f $below, $floorMin)
            $argv = Read-FeShared (Join-Path $script:FeShimDir 'argv.txt')
            $untilText = ([regex]::Match($argv, '--until\s+(\S+)')).Groups[1].Value.Trim('"')
            $untilText | Should -Be ($now.AddMinutes(-1 * $sliceMin).ToString($fmt, $inv))
            $st = Read-FeState
            $st.Last.SliceMinutes | Should -Be $sliceMin
            $st.Last.SliceSaturated | Should -Be $true
            $st.WatermarkReason | Should -Be 'window-start'
            (ConvertTo-DockerSinceInstant $st.SinceUtc) | Should -Be (ConvertTo-DockerSinceInstant $untilText)
        }

        # ---- #1454 round 2: an empty slice is adjudicated, not assumed -------
        # Every pin below is the ambiguous case: the --since window is EMPTY
        # while the container's newest line is past the slice's close. On the
        # real container (po-2023, 05/12, which has no stale-segment defect)
        # the pre-round collector read exactly this input 'stale' on two
        # consecutive ticks and held the watermark both times.

        It '#1454 QUIET HALF: an empty slice inside a backlog ADVANCES to its close — the tail path proves it quiet (it read stale, and held for good, before)' {
            $inv = [System.Globalization.CultureInfo]::InvariantCulture
            $now = Initialize-FeBacklogFixture -BacklogMinutes 90 -SliceLines @()
            # The newest 100 lines reach back five minutes before the OPEN of
            # the first slice ([now-90, now-60)): rung 100 SPANS it. #1701
            # (criterion ii): reaching the close alone proved nothing — the
            # next pin is the same seat with a rung that stops short of the
            # open, and is NOT MEASURED.
            Write-FeShimLines 'depth_out.txt' @((Get-FeStamp ($now.AddMinutes(-95))) + ' [Request] pid=1 reqN=8 model=x')
            [System.IO.File]::WriteAllText((Join-Path $script:FeShimDir 'slice_argv.txt'), '')

            $run = Start-FeCollector -Tag 'quiet-slice'
            $run.Process.WaitForExit(60000) | Should -Be $true
            $run.Process.ExitCode | Should -Be 0
            $out = Read-FeShared $run.Out
            $out | Should -Match '\[failover-events\] ok since=.* coherence=coherent-silent'
            $out | Should -Not -Match 'NOT MEASURED'
            $out | Should -Match 'step docker-logs-tail-slice t=\d+\.\ds timeout=\d+s depth=100'
            $out | Should -Match 'step docker-logs-tail-depth t=\d+\.\ds timeout=\d+s depth=100'
            # the slice read ran BEFORE the depth probe, and one rung decided
            $out.IndexOf('step docker-logs-tail-slice') | Should -BeLessThan $out.IndexOf('step docker-logs-tail-depth')
            ([regex]::Matches($out, 'step docker-logs-tail-slice ')).Count | Should -Be 1
            ([regex]::Matches($out, 'step docker-logs-tail-depth ')).Count | Should -Be 1
            # the slice read went through the tail path, bounded by the close
            $sinceText = $now.AddMinutes(-90).ToString('yyyy-MM-ddTHH:mm:ss.fffZ', $inv)
            $untilText = $now.AddMinutes(-60).ToString('yyyy-MM-ddTHH:mm:ss.fffZ', $inv)
            $argv = (Read-FeShared (Join-Path $script:FeShimDir 'slice_argv.txt')).Trim()
            $argv | Should -Be ('logs claudish-proxy --tail 100 --since {0} --until {1} --timestamps' -f $sinceText, $untilText)

            $st = Read-FeState
            $st.WatermarkReason | Should -Be 'window-start'
            (ConvertTo-DockerSinceInstant $st.SinceUtc) | Should -Be (ConvertTo-DockerSinceInstant $untilText)
            $st.Last.Coherence | Should -Be 'coherent-silent'
            $st.Last.CoherenceReason | Should -Match 'newest 100 lines reach back'
            $st.Last.TailDepth | Should -Be 100
            $st.Last.SliceSaturated | Should -Be $true
            # quiet: nothing to write, and nothing was
            (Test-Path -LiteralPath (Join-Path $script:FeHome 'failover-events.log')) | Should -Be $false
        }

        It '#1454 STALE HALF, #1785: a rung that reaches --until WITHOUT spanning the window no longer ends the ladder — it goes on to its edge, finds no spanning read, and the tick still ends stale, exit 1, watermark held' {
            # #1785: the rung that read 1 line of the slice (1 line, both
            # reaches named) reached --until with its oldest line INSIDE the
            # window (-61 is after --since -90): it does not span it, so it
            # proves nothing (#1701's guard, given to the stale half). The
            # ladder reads all three rungs, then the whole log; no read spans
            # the window, so the stale evidence stands, both reaches named.
            $inv = [System.Globalization.CultureInfo]::InvariantCulture
            $t0 = (Get-Date).ToUniversalTime()
            $now = Initialize-FeBacklogFixture -BacklogMinutes 90 -SliceLines @((Get-FeStamp ($t0.AddMinutes(-70))) + ' [Failover] ARMED bucket glm-coding (sonnet nominal) ttl=10min')
            Write-FeShimLines 'depth_out.txt' @((Get-FeStamp ($now.AddMinutes(-61))) + ' [Request] pid=1 reqN=8 model=x')

            $run = Start-FeCollector -Tag 'stale-slice'
            $run.Process.WaitForExit(60000) | Should -Be $true
            $run.Process.ExitCode | Should -Be 1
            $out = Read-FeShared $run.Out
            $out | Should -Match 'NOT MEASURED'
            $out | Should -Match 'coherence=stale'
            $out | Should -Match 'step docker-logs-tail-slice t=\d+\.\ds timeout=\d+s depth=100(?!\d)'
            $out | Should -Match 'step docker-logs-tail-slice t=\d+\.\ds timeout=\d+s depth=10000(?!\d)'
            $out | Should -Match 'step docker-logs-tail-slice t=\d+\.\ds timeout=\d+s depth=100000000(?!\d)'
            ([regex]::Matches($out, 'step docker-logs-tail-slice ')).Count | Should -Be 3
            $out | Should -Match 'step docker-logs-tail-depth t=\d+\.\ds timeout=\d+s depth=0 \(whole retained log\)'

            $st = Read-FeState
            $st.WatermarkReason | Should -Be 'held-since-served-stale-segment'
            (ConvertTo-DockerSinceInstant $st.SinceUtc) | Should -Be (ConvertTo-DockerSinceInstant ($now.AddMinutes(-90).ToString('yyyy-MM-ddTHH:mm:ss.fffZ', $inv)))
            $st.Last.Coherence | Should -Be 'stale'
            $st.Last.CoherenceReason | Should -Match 'tail path holds 1 line'
            $st.Last.CoherenceReason | Should -Match 'the time filter stopped at \(no line in the window\), the tail path reaches back to'
            # the deepest rung that read the stale evidence names the record
            $st.Last.TailDepth | Should -Be 100000000
            $st.Last.Door2Depth | Should -Be 100000000
            $st.Last.Door2StartUtc | Should -Be (Get-FeStamp ($now.AddMinutes(-61)))
            # the line the tail path saw is NOT written off a window nobody
            # certified — the tick is held, the next one re-reads
            (Test-Path -LiteralPath (Join-Path $script:FeHome 'failover-events.log')) | Should -Be $false
        }

        It '#1454 STALE HALF, proof without the ladder: the newest line lies INSIDE the empty slice => stale on the spot, no depth read' {
            $inv = [System.Globalization.CultureInfo]::InvariantCulture
            $t0 = (Get-Date).ToUniversalTime()
            $now = Initialize-FeBacklogFixture -BacklogMinutes 90 -SliceLines @() -TailLines @((Get-FeStamp ($t0.AddMinutes(-70))) + ' [Request] pid=1 reqN=7 model=x')

            $run = Start-FeCollector -Tag 'stale-proof'
            $run.Process.WaitForExit(60000) | Should -Be $true
            $run.Process.ExitCode | Should -Be 1
            $out = Read-FeShared $run.Out
            $out | Should -Match 'NOT MEASURED'
            $out | Should -Match 'coherence=stale'
            $out | Should -Not -Match 'step docker-logs-tail-slice'
            $out | Should -Not -Match 'step docker-logs-tail-depth'

            $st = Read-FeState
            $st.WatermarkReason | Should -Be 'held-since-served-stale-segment'
            $st.Last.Coherence | Should -Be 'stale'
            $st.Last.TailDepth | Should -Be -1
        }

        It '#1454: a line logged DURING the tick (newest just past the close, watermark up to date) is a quiet tick that ADVANCES — the second way the old rule held a healthy seat' {
            $null = Initialize-FeFixture -Mode 'ok'
            $t0 = (Get-Date).ToUniversalTime()
            Set-FeWatermark ($t0.AddMinutes(-10))
            Write-FeShimLines 'since_out.txt' @()
            # the line arrives between the window read and the tail-1 probe:
            # its instant is past the pre-invocation close. #1701: rung 100
            # reaches back BEHIND the window's open (the watermark, -10), not
            # merely behind its close — a rung that stopped at -5 would leave
            # the window NOT MEASURED.
            Write-FeShimLines 'tail_out.txt' @((Get-FeStamp ($t0.AddMinutes(5))) + ' [Request] pid=1 reqN=9 model=x')
            Write-FeShimLines 'slice_out.txt' @()
            Write-FeShimLines 'depth_out.txt' @((Get-FeStamp ($t0.AddMinutes(-15))) + ' [Request] pid=1 reqN=8 model=x')

            $run = Start-FeCollector -Tag 'gap'
            $run.Process.WaitForExit(60000) | Should -Be $true
            $run.Process.ExitCode | Should -Be 0
            $out = Read-FeShared $run.Out
            $out | Should -Match '\[failover-events\] ok since=.* coherence=coherent-silent'
            $st = Read-FeState
            $st.WatermarkReason | Should -Be 'window-start'
            # #1807: the close is no longer the tick's start but the SETTLED
            # edge - its start held back by the settle it ran with. The tick
            # still ADVANCES, from -10 min to a settle behind now, and says
            # it read its own window.
            $feStyles = [System.Globalization.DateTimeStyles]::AssumeUniversal -bor [System.Globalization.DateTimeStyles]::AdjustToUniversal
            $feInv = [System.Globalization.CultureInfo]::InvariantCulture
            $feAt = [datetime]::Parse((ConvertTo-DockerSinceInstant $st.Last.AtUtc), $feInv, $feStyles)
            $feSince = [datetime]::Parse((ConvertTo-DockerSinceInstant $st.SinceUtc), $feInv, $feStyles)
            $feSince | Should -BeGreaterThan ($t0.AddMinutes(-2))
            ([Math]::Abs(($feAt - $feSince).TotalSeconds - $st.Last.SettleSeconds) -lt 1) | Should -Be $true -Because ('the watermark must land the settle behind the tick start; got {0:c} s for a settle of {1}' -f ($feAt - $feSince), $st.Last.SettleSeconds)
            $st.Last.SliceSaturated | Should -Be $false
            $st.Last.TailDepth | Should -Be 100
        }

        It '#1619 b: a watermark older than a RECREATED container''s first line — no rung reaches the close, the whole retained log starts after it => quiet, and the watermark JUMPS to the log instead of walking up to it slice by slice' {
            $inv = [System.Globalization.CultureInfo]::InvariantCulture
            $now = Initialize-FeBacklogFixture -BacklogMinutes 90 -SliceLines @()
            # the new container's log starts five minutes ago: at every depth,
            # and at depth 0
            Write-FeShimLines 'depth_out.txt' @((Get-FeStamp ($now.AddMinutes(-5))) + ' [Request] pid=1 reqN=1 model=x')
            Write-FeShimLines 'whole_out.txt' @((Get-FeStamp ($now.AddMinutes(-5))) + ' [claudish] proxy listening')
            [System.IO.File]::WriteAllText((Join-Path $script:FeShimDir 'whole_argv.txt'), '')

            $run = Start-FeCollector -Tag 'recreated'
            $run.Process.WaitForExit(60000) | Should -Be $true
            $run.Process.ExitCode | Should -Be 0
            $out = Read-FeShared $run.Out
            $out | Should -Match '\[failover-events\] ok since=.* coherence=coherent-silent'
            # the whole ladder, then the retained log: three rungs of two
            # reads, one whole-log read
            ([regex]::Matches($out, 'step docker-logs-tail-slice ')).Count | Should -Be 3
            ([regex]::Matches($out, 'step docker-logs-tail-depth ')).Count | Should -Be 4
            $out | Should -Match 'step docker-logs-tail-slice t=\d+\.\ds timeout=\d+s depth=100000000'
            $out | Should -Match 'step docker-logs-tail-depth t=\d+\.\ds timeout=\d+s depth=0 \(whole retained log\)'
            $wholeArgv = (Read-FeShared (Join-Path $script:FeShimDir 'whole_argv.txt')).Trim()
            $wholeArgv | Should -Be 'logs claudish-proxy --timestamps'

            $st = Read-FeState
            # NOT the close of the slice read (90 - 30 = 60 min back): the
            # log's first line less the 60 s default margin, five minutes
            # back less one. Before #1619 the watermark moved 30 min per
            # tick over a range in which nothing could exist - a net 15 min
            # per tick, about 100 ticks (25 h) on the hub.
            $st.WatermarkReason | Should -Be 'retained-log-start'
            $expected = $now.AddMinutes(-5).AddSeconds(-60).ToString('yyyy-MM-ddTHH:mm:ss.fffZ', $inv)
            (ConvertTo-DockerSinceInstant $st.SinceUtc) | Should -Be (ConvertTo-DockerSinceInstant $expected)
            (ConvertTo-DockerSinceInstant $st.SinceUtc) | Should -Not -Be (ConvertTo-DockerSinceInstant ($now.AddMinutes(-60).ToString('yyyy-MM-ddTHH:mm:ss.fffZ', $inv)))
            $st.Last.Ok | Should -Be $true
            $st.Last.TailDepth | Should -Be 0
            $st.Last.CoherenceReason | Should -Match 'retained log starts at'
            # the record names the range no read could ever have reached:
            # #1701 — from the WINDOW's own start (the watermark this tick
            # began from, 90 min back), not from the close of the slice read.
            $st.Last.WatermarkReason | Should -Be 'retained-log-start'
            $st.Last.SkippedFromUtc | Should -Be $st.Last.SinceUtc
            (ConvertTo-DockerSinceInstant $st.Last.SkippedFromUtc) | Should -Be (ConvertTo-DockerSinceInstant ($now.AddMinutes(-90).ToString('yyyy-MM-ddTHH:mm:ss.fffZ', $inv)))
            (ConvertTo-DockerSinceInstant $st.Last.SkippedToUtc) | Should -Be (ConvertTo-DockerSinceInstant ($now.AddMinutes(-5).ToString('yyyy-MM-ddTHH:mm:ss.fffZ', $inv)))
            # ... and says it on both lines, for the one who reads only the
            # log. The record's instants come back from JSON as [datetime]:
            # render them the collector's own way, never through the culture.
            $skipNote = 'watermark=retained-log-start skipped={0}..{1}' -f (ConvertTo-DockerSinceInstant $st.Last.SkippedFromUtc), (ConvertTo-DockerSinceInstant $st.Last.SkippedToUtc)
            $out | Should -Match ('\[failover-events\] ok since=.* coherence=coherent-silent .*read=[\d.]+s ' + [regex]::Escape($skipNote) + '\r?\n')
            $out | Should -Match ('step state-write t=[\d.]+s measured=True ' + [regex]::Escape($skipNote) + '\r?\n')
        }

        It '#1619 b: the tick AFTER the jump opens on the log''s beginning - an ordinary window, no second jump' {
            $inv = [System.Globalization.CultureInfo]::InvariantCulture
            $now = Initialize-FeBacklogFixture -BacklogMinutes 90 -SliceLines @()
            Write-FeShimLines 'depth_out.txt' @((Get-FeStamp ($now.AddMinutes(-5))) + ' [Request] pid=1 reqN=1 model=x')
            Write-FeShimLines 'whole_out.txt' @((Get-FeStamp ($now.AddMinutes(-5))) + ' [claudish] proxy listening')
            [System.IO.File]::WriteAllText((Join-Path $script:FeShimDir 'argv.txt'), '')

            $run1 = Start-FeCollector -Tag 'jump-1'
            $run1.Process.WaitForExit(60000) | Should -Be $true
            $run1.Process.ExitCode | Should -Be 0
            $st1 = Read-FeState
            $st1.WatermarkReason | Should -Be 'retained-log-start'
            $jumped = (ConvertTo-DockerSinceInstant $st1.SinceUtc)
            $jumped | Should -Be (ConvertTo-DockerSinceInstant ($now.AddMinutes(-5).AddSeconds(-60).ToString('yyyy-MM-ddTHH:mm:ss.fffZ', $inv)))

            # the log now holds a line INSIDE the next window, past its first line
            $t1 = (Get-Date).ToUniversalTime()
            Write-FeShimLines 'since_out.txt' @((Get-FeStamp ($t1.AddMinutes(-2))) + ' [Request] pid=1 reqN=3 model=x')
            Write-FeShimLines 'tail_out.txt' @((Get-FeStamp ($t1.AddMinutes(-1))) + ' [Request] pid=1 reqN=4 model=x')
            $run2 = Start-FeCollector -Tag 'jump-2'
            $run2.Process.WaitForExit(60000) | Should -Be $true
            $run2.Process.ExitCode | Should -Be 0
            $out2 = Read-FeShared $run2.Out
            $out2 | Should -Match '\[failover-events\] ok since='
            # what docker was ASKED, both ticks: the 90-minute-old watermark,
            # then the jump's landing point
            $argv = @((Read-FeShared (Join-Path $script:FeShimDir 'argv.txt')) -split "`r?`n" | Where-Object { $_ })
            $argv.Count | Should -Be 2
            $argv[0] | Should -Match ('^logs claudish-proxy --since {0} ' -f [regex]::Escape((ConvertTo-DockerSinceInstant ($now.AddMinutes(-90).ToString('yyyy-MM-ddTHH:mm:ss.fffZ', $inv)))))
            $argv[1] | Should -Match ('^logs claudish-proxy --since {0} --until .+ --timestamps$' -f [regex]::Escape($jumped))
            $st2 = Read-FeState
            $st2.WatermarkReason | Should -Be 'window-start'
            $st2.Last.SinceUtc | Should -Be $st1.SinceUtc
            $st2.Last.Coherence | Should -Be 'coherent'
            $st2.Last.SkippedFromUtc | Should -Be ''
            $st2.Last.SkippedToUtc | Should -Be ''
            $out2 | Should -Not -Match 'retained-log-start'
        }

        It '#1619 a KILLING PIN: started at I/O Low - the state the scheduled task gives, reproduced from this test process - the collector raises ITSELF to Normal before the first docker read: before=1 after=2 on its step line, and a process it spawns AFTER that inherits 2' {
            $fx = Initialize-FeFixture -Mode 'ok'
            Enable-FeIoDescendantProbe
            $orig = [FeIoOracle]::Get()
            $run = $null
            try {
                # A child inherits its parent's I/O priority at creation. The
                # collector is created while THIS process is at Low - lowered
                # through the suite's own call, so the starting point is a
                # measurement, not an assumption.
                [FeIoOracle]::Set(1) | Should -Be 0
                [FeIoOracle]::Get() | Should -Be 1
                $run = Start-FeCollector -Tag 'io-low'
            } finally {
                [void][FeIoOracle]::Set($orig)
            }
            $run.Process.WaitForExit(60000) | Should -Be $true
            [FeIoOracle]::Get() | Should -Be $orig
            $run.Process.ExitCode | Should -Be 0
            $out = Read-FeShared $run.Out
            $out | Should -Match '\[failover-events\] step io-priority t=\d+\.\ds requested=2 before=1 after=2'
            $out.IndexOf('[failover-events] start') | Should -BeLessThan $out.IndexOf('step io-priority')
            $out.IndexOf('step io-priority') | Should -BeLessThan $out.IndexOf('step docker-logs-since')
            # THE measurement: what the collector's own descendants (the
            # docker shim, then a powershell.exe of ITS own) inherited. Two
            # docker calls in this tick: the window read, the tail probe, and
            # since #1701 door 2's slice read and depth probe at the first
            # rung (a non-empty window is closed by that rung alone).
            $readings = Read-FeIoDescendantReadings
            $readings.Count | Should -Be 4
            $readings | Should -Match '^io=2 ps=5$'
            $st = Read-FeState
            $st.Last.Ok | Should -Be $true
            $st.Last.IoPriority | Should -Be 2
            $st.Last.IoPriorityBefore | Should -Be 1
            $st.Last.IoPriorityWarning | Should -Be ''
        }

        It '#1619 a: the kill switch leaves the inherited priority alone - "skipped" on its step line, -1 in the record, and the collector''s children still inherit Low' {
            $fx = Initialize-FeFixture -Mode 'ok'
            Enable-FeIoDescendantProbe
            $orig = [FeIoOracle]::Get()
            $run = $null
            try {
                [FeIoOracle]::Set(1) | Should -Be 0
                [FeIoOracle]::Get() | Should -Be 1
                $run = Start-FeCollector -Tag 'io-skip' -IoPriority -1
            } finally {
                [void][FeIoOracle]::Set($orig)
            }
            $run.Process.WaitForExit(60000) | Should -Be $true
            $run.Process.ExitCode | Should -Be 0
            $out = Read-FeShared $run.Out
            $out | Should -Match '\[failover-events\] step io-priority t=\d+\.\ds skipped: -IoPriority -1 leaves the inherited priority alone'
            $out | Should -Not -Match 'step io-priority [^\r\n]*requested='
            $readings = Read-FeIoDescendantReadings
            $readings.Count | Should -Be 4
            $readings | Should -Match '^io=1 ps=5$'
            $st = Read-FeState
            $st.Last.Ok | Should -Be $true
            $st.Last.IoPriority | Should -Be -1
            $st.Last.IoPriorityBefore | Should -Be -1
            $st.Last.IoPriorityWarning | Should -Be ''
        }

        It '#1619 a: a value out of range is a WARN on the step line, never a missed tick - the window is read, measured, and its line written' {
            $fx = Initialize-FeFixture -Mode 'ok'
            $run = Start-FeCollector -Tag 'io-misuse' -IoPriority 9
            $run.Process.WaitForExit(60000) | Should -Be $true
            $run.Process.ExitCode | Should -Be 0
            $out = Read-FeShared $run.Out
            $out | Should -Match '\[failover-events\] step io-priority t=\d+\.\ds WARN -IoPriority 9 is outside 0\.\.3: the inherited priority was left alone'
            $out | Should -Match '\[failover-events\] ok since='
            $st = Read-FeState
            $st.Last.Ok | Should -Be $true
            $st.Last.IoPriority | Should -Be -1
            $st.Last.IoPriorityBefore | Should -Be -1
            $st.Last.IoPriorityWarning | Should -Match 'outside 0\.\.3'
            (Read-FeShared (Join-Path $script:FeHome 'failover-events.log')) | Should -Match '\[Failover\] ARMED bucket test'
        }

        It '#1619 a: HIGH is asked for - either answer is honest: granted (after=3) or refused (WARN, the unchanged value), the tick is measured, and High is never CLAIMED' {
            $fx = Initialize-FeFixture -Mode 'ok'
            $run = Start-FeCollector -Tag 'io-high' -IoPriority 3
            $run.Process.WaitForExit(60000) | Should -Be $true
            $run.Process.ExitCode | Should -Be 0
            $out = Read-FeShared $run.Out
            $out | Should -Match '\[failover-events\] ok since='
            $st = Read-FeState
            $st.Last.Ok | Should -Be $true
            # The pin follows the kernel's ANSWER, not the role: a token that
            # holds the privilege may be granted High, but sitting in the
            # Administrators group predicts nothing (CI runner 09/12: role
            # $true, the raise still refused 0xC0000061). Either way the tick
            # is measured and nothing throws; High is never CLAIMED.
            if ($out -match '\[failover-events\] step io-priority t=\d+\.\ds WARN requested=3 before=(\d) after=\1: NtSetInformationProcess\(ProcessIoPriority\) refused 0x[0-9A-F]{8}') {
                $st.Last.IoPriority | Should -Be $st.Last.IoPriorityBefore
                $st.Last.IoPriorityWarning | Should -Match 'refused 0x[0-9A-F]{8}'
            } else {
                $out | Should -Match '\[failover-events\] step io-priority t=\d+\.\ds requested=3 before=\d after=3'
                $st.Last.IoPriority | Should -Be 3
            }
        }

        It '#1454/#1701: deeper than the ladder is NOT a quiet — the whole retained log reaches the close and no rung covered it: the doors disagree, both reaches named, NOT MEASURED, watermark held' {
            $now = Initialize-FeBacklogFixture -BacklogMinutes 90 -SliceLines @()
            # every rung starts after the close, but the retained log does reach it
            Write-FeShimLines 'depth_out.txt' @((Get-FeStamp ($now.AddMinutes(-59))) + ' [Request] pid=1 reqN=1 model=x')
            Write-FeShimLines 'whole_out.txt' @((Get-FeStamp ($now.AddMinutes(-100))) + ' [claudish] proxy listening')

            $run = Start-FeCollector -Tag 'deeper'
            $run.Process.WaitForExit(60000) | Should -Be $true
            $run.Process.ExitCode | Should -Be 1
            $out = Read-FeShared $run.Out
            $out | Should -Match 'NOT MEASURED'
            # #1701: no longer a bare `deeper than the ladder`: door 1 holds no
            # line at-or-after the close while door 2's newest line is real —
            # the two doors disagree, so the tick is held under its own reason.
            $out | Should -Match 'coherence=doors-disagree'
            $st = Read-FeState
            $st.WatermarkReason | Should -Be 'held-doors-disagree'
            $st.Last.Coherence | Should -Be 'doors-disagree'
            $st.Last.TailDepth | Should -Be 0
            $st.Last.CoherenceReason | Should -Not -Match 'deeper than the ladder'
            $st.Last.Door1StopUtc | Should -Be ''
            $st.Last.Door2StartUtc | Should -Be (Get-FeStamp ($now.AddMinutes(-59)))
            # #1619 b: a held tick never jumps, and names no skipped range
            $st.Last.SkippedFromUtc | Should -Be ''
            $st.Last.SkippedToUtc | Should -Be ''
        }

        It '#1617: a ring entry written as UTF-8 is read back UNCHANGED - the state no longer doubles on every tick (5.1 read it as ANSI: 301 bytes to 5 239 506 in 16 cycles, po-2028)' {
            # The collector is launched as powershell.exe -File, so this runs
            # under Windows PowerShell 5.1 on both legs of the suite.
            $utf8 = New-Object System.Text.UTF8Encoding($false)
            $fx = Initialize-FeFixture -Mode 'ok'
            $ring = '2026-12-12T05:58:06.528000000Z|[Failover] WALK sonnet one-shot (HTTP 429 on nominal claude-sonnet-5-5) ' + [string][char]0x2192 + ' glm-coding'
            $stateJson = '{"SinceUtc":"' + $fx.Since + '","Seen":["' + $ring + '"],"InstanceId":"","History":[]}'
            [System.IO.File]::WriteAllText((Join-Path $script:FeHome 'failover-events-state.json'), $stateJson, $utf8)

            $run = Start-FeCollector -Tag 'utf8-state'
            $run.Process.WaitForExit(60000) | Should -Be $true
            $run.Process.ExitCode | Should -Be 0
            $text = [System.IO.File]::ReadAllText((Join-Path $script:FeHome 'failover-events-state.json'), $utf8)
            # the old entry is carried by the ring, character for character...
            $text.Contains($ring) | Should -Be $true
            # ...and nowhere its cp1252 reading of the arrow's three UTF-8
            # bytes (a-circumflex, dagger, quotation single): the doubling
            $text.Contains(([string][char]0x00E2 + [string][char]0x2020 + [string][char]0x2019)) | Should -Be $false
            (Get-Item (Join-Path $script:FeHome 'failover-events-state.json')).Length | Should -BeLessThan 20000
        }

        It '#1617: a state ABOVE the cap is not parsed - the top-level watermark is salvaged from its head and the tick runs on it, never on a lookback over the backlog' {
            $utf8 = New-Object System.Text.UTF8Encoding($false)
            $inv = [System.Globalization.CultureInfo]::InvariantCulture
            $now = Initialize-FeBacklogFixture -BacklogMinutes 90 -SliceLines @()
            $sinceText = $now.AddMinutes(-90).ToString('yyyy-MM-ddTHH:mm:ss.fffZ', $inv)
            # the shape the collector writes: Last, History, then the
            # top-level watermark right before WatermarkReason, then the
            # ring. The last tick's own open is a slice EARLIER than the
            # watermark, so a salvage that took the first "SinceUtc" in the
            # file would land one slice too early - and skip one.
            $olderText = $now.AddMinutes(-120).ToString('yyyy-MM-ddTHH:mm:ss.fffZ', $inv)
            $pad = ('x' * 4000)
            $stateJson = '{"Last": {"AtUtc": "' + $sinceText + '", "SinceUtc": "' + $olderText + '"}, "History": [{"AtUtc": "' + $sinceText + '", "Note": "' + $pad + '"}], "SinceUtc": "' + $sinceText + '", "WatermarkReason": "held-not-measured", "SliceMinutes": 30, "Seen": ["' + $pad + '"], "InstanceId": ""}'
            [System.IO.File]::WriteAllText((Join-Path $script:FeHome 'failover-events-state.json'), $stateJson, $utf8)

            $run = Start-FeCollector -Tag 'state-cap' -StateMaxBytes 2048
            $run.Process.WaitForExit(60000) | Should -Be $true
            $out = Read-FeShared $run.Out
            $out | Should -Match ('\[failover-events\] WARN state is \d+ bytes, above the 2048-byte cap: watermark salvaged \(' + [regex]::Escape($sinceText) + '\), ring and history dropped')
            $out | Should -Match ('step docker-logs-since t=\d+\.\ds timeout=\d+s slice=30m since=' + [regex]::Escape($sinceText) + '\(watermark\)')
            $st = Read-FeState
            $st.Last.SinceSource | Should -Be 'watermark'
            # the shim answers nothing at any depth, at depth 0, nor on the
            # forward read, while its newest line is past the close: the two
            # doors disagree (#1701), so the tick is held - on the SAME
            # watermark, which the rewritten (small) state carries
            $st.WatermarkReason | Should -Be 'held-doors-disagree'
            (ConvertTo-DockerSinceInstant $st.SinceUtc) | Should -Be (ConvertTo-DockerSinceInstant $sinceText)
        }

        It '#1617: a state above the cap whose head carries no top-level watermark is read as ABSENT, and says so' {
            $utf8 = New-Object System.Text.UTF8Encoding($false)
            $inv = [System.Globalization.CultureInfo]::InvariantCulture
            $now = Initialize-FeBacklogFixture -BacklogMinutes 90 -SliceLines @()
            $pad = ('x' * 4000)
            $stateJson = '{"Last": {"AtUtc": "2026-12-12T05:58:06.528Z"}, "History": [{"Note": "' + $pad + '"}]}'
            [System.IO.File]::WriteAllText((Join-Path $script:FeHome 'failover-events-state.json'), $stateJson, $utf8)

            $run = Start-FeCollector -Tag 'state-cap-absent' -StateMaxBytes 2048
            $run.Process.WaitForExit(60000) | Should -Be $true
            $out = Read-FeShared $run.Out
            $out | Should -Match '\[failover-events\] WARN state is \d+ bytes, above the 2048-byte cap, and its head carries no top-level watermark: read as absent \(one lookback window\)'
            $st = Read-FeState
            $st.Last.SinceSource | Should -Be 'lookback'
        }

        It '#1617: a state above the cap whose head CANNOT BE READ (the file held open, FileShare.None) is read as ABSENT with its WARN - a failed salvage never stops the tick (property 6 of #1728)' {
            # Mutant M10 of ai-01's bench on #1729 (comment 7698574498): a
            # `catch` that RETHROWS survived the whole suite - no fixture
            # opened a state the collector could not read, so the salvage
            # guard was defence in depth that nothing proved. Here THIS
            # process holds the state with FileShare.None for the whole tick:
            # Test-Path and Get-Item answer (attributes, no handle), so the
            # size is read and the cap branch is taken; OpenRead raises a
            # sharing violation; the catch renders the state absent and the
            # tick runs on a lookback window.
            $utf8 = New-Object System.Text.UTF8Encoding($false)
            $inv = [System.Globalization.CultureInfo]::InvariantCulture
            $null = Initialize-FeFixture -Mode 'ok'
            # A head that DOES carry the top-level watermark (the shape of the
            # salvage pin above): the salvage fails on the read alone.
            $sinceText = (Get-Date).ToUniversalTime().AddMinutes(-90).ToString('yyyy-MM-ddTHH:mm:ss.fffZ', $inv)
            $pad = ('x' * 4000)
            $stateJson = '{"History": [{"Note": "' + $pad + '"}], "SinceUtc": "' + $sinceText + '", "WatermarkReason": "held-not-measured", "SliceMinutes": 30, "Seen": ["' + $pad + '"], "InstanceId": ""}'
            $statePath = Join-Path $script:FeHome 'failover-events-state.json'
            [System.IO.File]::WriteAllText($statePath, $stateJson, $utf8)

            $held = [System.IO.File]::Open($statePath, [System.IO.FileMode]::Open, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::None)
            try {
                $run = Start-FeCollector -Tag 'state-cap-unreadable' -StateMaxBytes 2048
                $run.Process.WaitForExit(60000) | Should -Be $true
                $exitCode = $run.Process.ExitCode
                $out = Read-FeShared $run.Out
            } finally {
                $held.Dispose()
            }
            # absent, and said so
            $out | Should -Match '\[failover-events\] WARN state is \d+ bytes, above the 2048-byte cap, and its head carries no top-level watermark: read as absent \(one lookback window\)'
            # the tick ran on: its window, then its verdict (a rethrow ends
            # the script before either line)
            $out | Should -Match 'step docker-logs-since t=\d+\.\ds timeout=\d+s slice=\d+m since=[^ ]+\(lookback\)'
            $out | Should -Match '\[failover-events\] ok since=[^ ]+\(lookback\)'
            $exitCode | Should -Be 0
            # The handle is held for the WHOLE tick, so the state write at its
            # end is refused by this fixture itself: said here, not asserted
            # beyond the tick reaching that step.
            $out | Should -Match 'step state-write t=\d+\.\ds measured=True'
        }

        It '#1454: a WEDGED depth probe is not a measurement — killed at its bound, the tick ends inside its budget, NOT MEASURED, watermark held' {
            $inv = [System.Globalization.CultureInfo]::InvariantCulture
            $now = Initialize-FeBacklogFixture -BacklogMinutes 90 -SliceLines @()
            # no depth answer at all, and the CLI does not return
            Write-FeShimLines 'depth_hang.flag' @('x')

            $run = Start-FeCollector -Tag 'wedged-depth' -DockerTimeoutSec 3
            $run.Process.WaitForExit(60000) | Should -Be $true
            $run.Clock.Elapsed.TotalSeconds | Should -BeLessThan 30
            $run.Process.ExitCode | Should -Be 1
            $out = Read-FeShared $run.Out
            $out | Should -Match 'NOT MEASURED'
            $out | Should -Match 'coherence=untested'
            $out | Should -Match 'budget-exhausted=False'
            # one rung only: a silent docker stops the ladder, nothing deeper is asked
            ([regex]::Matches($out, 'step docker-logs-tail-depth ')).Count | Should -Be 1
            $st = Read-FeState
            $st.WatermarkReason | Should -Be 'held-not-measured'
            (ConvertTo-DockerSinceInstant $st.SinceUtc) | Should -Be (ConvertTo-DockerSinceInstant ($now.AddMinutes(-90).ToString('yyyy-MM-ddTHH:mm:ss.fffZ', $inv)))
            $st.Last.TailDepth | Should -Be 100
            $st.Last.CoherenceReason | Should -Match 'no stamped line before the 3s bound'
            ([double]$st.Last.ElapsedSec) | Should -BeLessThan 15
        }

        It '#1641: a SILENT ANSWER at the last bounded depth (exit 0, no stamped line) does not end the ladder - depth 0 is asked, says where the log begins, and the watermark JUMPS there' {
            # Measured on myia-ai-01, 10/12: above a silent ceiling of the
            # `local` driver, `docker logs --tail K` answers 0 lines with exit 0
            # and an empty stderr. Through the loop that is a rung whose probe
            # gives no stamped line but DOES exit: Test-DockerLogsEmptySlice
            # answers 'untested' WITHOUT DepthProbeNeeded, so the ladder used
            # to stop there and the depth-0 probe - the only source of
            # RetainedStartUtc, hence of the #1619 jump - never ran. The AST
            # pin above reads the guard's SHAPE; this one reads its EFFECT,
            # which is what an inverted exit-code test keeps while losing the
            # fix: with `Code -ne 0` every other pin of this file stays green
            # (cross-review, myia-po-2025:claudish, 10/12).
            $inv = [System.Globalization.CultureInfo]::InvariantCulture
            $now = Initialize-FeBacklogFixture -BacklogMinutes 90 -SliceLines @()
            # the two rungs that CAN answer do, and neither reaches the close
            # (60 min back): the ladder walks on
            Write-FeShimLines 'depth_100_out.txt' @((Get-FeStamp ($now.AddMinutes(-2))) + ' [Request] pid=1 reqN=1 model=x')
            Write-FeShimLines 'depth_10000_out.txt' @((Get-FeStamp ($now.AddMinutes(-40))) + ' [Request] pid=1 reqN=2 model=x')
            # the LAST bounded rung of the default ladder (100000000) gets no
            # file at all: the shim prints nothing and exits 0 - the silent
            # answer (no depth_out.txt stands in for it either)
            # the whole retained log begins five minutes ago: after the
            # close, so nothing at-or-before the close exists any more
            Write-FeShimLines 'whole_out.txt' @((Get-FeStamp ($now.AddMinutes(-5))) + ' [claudish] proxy listening')
            [System.IO.File]::WriteAllText((Join-Path $script:FeShimDir 'whole_argv.txt'), '')

            $run = Start-FeCollector -Tag 'silent-rung'
            $run.Process.WaitForExit(60000) | Should -Be $true
            $run.Process.ExitCode | Should -Be 0
            $out = Read-FeShared $run.Out
            $out | Should -Match '\[failover-events\] ok since=.* coherence=coherent-silent'
            # every rung was walked - its slice read, then its depth probe...
            ([regex]::Matches($out, 'step docker-logs-tail-slice ')).Count | Should -Be 3
            $out | Should -Match 'step docker-logs-tail-depth t=\d+\.\ds timeout=\d+s depth=100\r?\n'
            $out | Should -Match 'step docker-logs-tail-depth t=\d+\.\ds timeout=\d+s depth=10000\r?\n'
            $out | Should -Match 'step docker-logs-tail-depth t=\d+\.\ds timeout=\d+s depth=100000000\r?\n'
            # ... and the silent one did not end it: the whole retained log
            # was asked, exactly once
            ([regex]::Matches($out, 'step docker-logs-tail-depth ')).Count | Should -Be 4
            $out | Should -Match 'step docker-logs-tail-depth t=\d+\.\ds timeout=\d+s depth=0 \(whole retained log\)'
            $wholeArgv = @((Read-FeShared (Join-Path $script:FeShimDir 'whole_argv.txt')) -split "`r?`n" | Where-Object { $_ })
            $wholeArgv.Count | Should -Be 1
            $wholeArgv[0] | Should -Be 'logs claudish-proxy --timestamps'

            $st = Read-FeState
            $st.Last.Ok | Should -Be $true
            $st.Last.Coherence | Should -Be 'coherent-silent'
            $st.Last.TailDepth | Should -Be 0
            $st.Last.CoherenceReason | Should -Match 'retained log starts at'
            # the watermark lands on the log's first line less the 60 s
            # default margin - not held on the probe's transport note, and not
            # the close of the slice just read (60 min back)
            $st.WatermarkReason | Should -Be 'retained-log-start'
            $expected = $now.AddMinutes(-5).AddSeconds(-60).ToString('yyyy-MM-ddTHH:mm:ss.fffZ', $inv)
            (ConvertTo-DockerSinceInstant $st.SinceUtc) | Should -Be (ConvertTo-DockerSinceInstant $expected)
            (ConvertTo-DockerSinceInstant $st.SinceUtc) | Should -Not -Be (ConvertTo-DockerSinceInstant ($now.AddMinutes(-60).ToString('yyyy-MM-ddTHH:mm:ss.fffZ', $inv)))
            # #1701: the skipped range starts at the window's own start.
            $st.Last.SkippedFromUtc | Should -Be $st.Last.SinceUtc
        }

        It '#1641 CONTROL: the SAME last rung KILLED at its bound (no exit code) still ends the ladder - a wedged CLI is not asked deeper: depth 0 is NOT called, NOT MEASURED, watermark held' {
            # The other half of the guard's contract, at the rung where the
            # silent answer is pinned: a probe KILLED at its bound was already
            # given its time, asking deeper would only spend the budget. Red
            # if the guard ever stops telling "exited with nothing" (Code 0)
            # from "never returned" (Code $null - which [int] casts to 0).
            $inv = [System.Globalization.CultureInfo]::InvariantCulture
            $now = Initialize-FeBacklogFixture -BacklogMinutes 90 -SliceLines @()
            Write-FeShimLines 'depth_100_out.txt' @((Get-FeStamp ($now.AddMinutes(-2))) + ' [Request] pid=1 reqN=1 model=x')
            Write-FeShimLines 'depth_10000_out.txt' @((Get-FeStamp ($now.AddMinutes(-40))) + ' [Request] pid=1 reqN=2 model=x')
            # the last bounded rung never answers and never returns...
            Write-FeShimLines 'depth_100000000_hang.flag' @('x')
            # ... and had depth 0 been asked, it would have answered
            Write-FeShimLines 'whole_out.txt' @((Get-FeStamp ($now.AddMinutes(-5))) + ' [claudish] proxy listening')
            [System.IO.File]::WriteAllText((Join-Path $script:FeShimDir 'whole_argv.txt'), '')

            $run = Start-FeCollector -Tag 'silent-rung-killed' -DockerTimeoutSec 3
            $run.Process.WaitForExit(60000) | Should -Be $true
            $run.Clock.Elapsed.TotalSeconds | Should -BeLessThan 30
            $run.Process.ExitCode | Should -Be 1
            $out = Read-FeShared $run.Out
            $out | Should -Match 'NOT MEASURED'
            $out | Should -Match 'coherence=untested'
            ([regex]::Matches($out, 'step docker-logs-tail-depth ')).Count | Should -Be 3
            $out | Should -Not -Match 'depth=0 \(whole retained log\)'
            # docker was never asked for the whole retained log
            (Read-FeShared (Join-Path $script:FeShimDir 'whole_argv.txt')).Trim() | Should -Be ''
            $st = Read-FeState
            $st.WatermarkReason | Should -Be 'held-not-measured'
            (ConvertTo-DockerSinceInstant $st.SinceUtc) | Should -Be (ConvertTo-DockerSinceInstant ($now.AddMinutes(-90).ToString('yyyy-MM-ddTHH:mm:ss.fffZ', $inv)))
            $st.Last.TailDepth | Should -Be 100000000
            $st.Last.CoherenceReason | Should -Match 'no stamped line before the 3s bound'
        }

        It '#1454: a KILLED slice read is not a measurement, even where the depth covers the slice' {
            $now = Initialize-FeBacklogFixture -BacklogMinutes 90 -SliceLines @()
            Write-FeShimLines 'depth_out.txt' @((Get-FeStamp ($now.AddMinutes(-61))) + ' [Request] pid=1 reqN=8 model=x')
            Write-FeShimLines 'slice_hang.flag' @('x')

            $run = Start-FeCollector -Tag 'killed-slice' -DockerTimeoutSec 3
            $run.Process.WaitForExit(60000) | Should -Be $true
            $run.Process.ExitCode | Should -Be 1
            $out = Read-FeShared $run.Out
            $out | Should -Match 'NOT MEASURED'
            $out | Should -Match 'coherence=untested'
            $st = Read-FeState
            $st.WatermarkReason | Should -Be 'held-not-measured'
            $st.Last.CoherenceReason | Should -Match 'slice read failed'
        }

        It '#1454: a backlog goes DOWN over successive ticks — one slice per tick, 90 min are gone in three (at slice == schedule it never shrank)' {
            # The reviewer's second blocking point, end to end: every tick
            # below is the quiet-slice case, measured through the ladder.
            $inv = [System.Globalization.CultureInfo]::InvariantCulture
            $styles = [System.Globalization.DateTimeStyles]::AssumeUniversal -bor [System.Globalization.DateTimeStyles]::AdjustToUniversal
            $now = Initialize-FeBacklogFixture -BacklogMinutes 90 -SliceLines @()
            # every depth reaches back before the whole backlog
            Write-FeShimLines 'depth_out.txt' @((Get-FeStamp ($now.AddMinutes(-91))) + ' [Request] pid=1 reqN=0 model=x')
            # The tail-1 line is FIXED while the slices move: keep it past
            # every close this walk produces (a line logged during the tick),
            # so each tick takes the ladder instead of a proof that belongs to
            # an earlier slice — a mid-slice tail line would be correctly
            # stale on the third tick.
            Write-FeShimLines 'tail_out.txt' @((Get-FeStamp ($now.AddMinutes(60))) + ' [Request] pid=1 reqN=99 model=x')
            # #1807: this walk is pinned in the shape BEFORE the right edge
            # settled - `-SettleSeconds 0` is "today's behaviour", and the
            # four ticks below are that claim's end-to-end proof. Under the
            # DEFAULT settle the same walk ends one tick sooner: the next test.
            $settle = @{ SettleSeconds = 0 }

            $remaining = @()
            for ($tick = 1; $tick -le 5; $tick++) {
                $run = Start-FeCollector -Tag ('catchup-{0}' -f $tick) @settle
                $run.Process.WaitForExit(60000) | Should -Be $true
                $run.Process.ExitCode | Should -Be 0
                $st = Read-FeState
                $st.WatermarkReason | Should -Be 'window-start'
                # #1619 b: the log covers every one of these slices - a quiet
                # backlog is still walked, never jumped over
                $st.Last.SkippedToUtc | Should -Be ''
                $out = Read-FeShared $run.Out
                $out | Should -Not -Match 'retained-log-start'
                $at = [datetime]::Parse((ConvertTo-DockerSinceInstant $st.Last.AtUtc), $inv, $styles)
                $until = [datetime]::Parse((ConvertTo-DockerSinceInstant $st.Last.UntilUtc), $inv, $styles)
                $remaining += ($at - $until).TotalMinutes
                if (-not $st.Last.SliceSaturated) { break }
            }
            # 90 -> 60 -> 30 -> 0: three saturated ticks, then the fourth
            # reads its own window.
            $remaining.Count | Should -Be 4
            $remaining[0] | Should -BeGreaterThan 59
            $remaining[0] | Should -BeLessOrEqual 60.5
            for ($i = 1; $i -lt $remaining.Count; $i++) {
                ($remaining[$i] -lt $remaining[$i - 1]) | Should -Be $true -Because ('tick {0} did not shrink the backlog' -f ($i + 1))
            }
            # nothing meaningful left: the tick's own start and its window
            # start are two readings of the same instant, milliseconds apart
            # (measured: -36 ms — the start line is written first)
            [Math]::Abs($remaining[-1]) | Should -BeLessThan 0.01
        }

        It '#1807: the SAME walk under the DEFAULT settle - the first two slices are read whole, then what is left is inside the settle band and the walk is over' {
            # The settle moves ONE thing in a catch-up: the last slice's close
            # can fall inside the settle band, less than SettleSeconds before
            # the tick. What is left is then at most the settle - the next
            # window could not reach further than the settled edge anyway -
            # so the tick says it read its own window instead of "backlog left
            # behind", and the slice is not held for a walk that is over.
            $inv = [System.Globalization.CultureInfo]::InvariantCulture
            $styles = [System.Globalization.DateTimeStyles]::AssumeUniversal -bor [System.Globalization.DateTimeStyles]::AdjustToUniversal
            $now = Initialize-FeBacklogFixture -BacklogMinutes 90 -SliceLines @()
            Write-FeShimLines 'depth_out.txt' @((Get-FeStamp ($now.AddMinutes(-91))) + ' [Request] pid=1 reqN=0 model=x')
            Write-FeShimLines 'tail_out.txt' @((Get-FeStamp ($now.AddMinutes(60))) + ' [Request] pid=1 reqN=99 model=x')

            $remaining = @()
            $saturated = @()
            $settleSeen = @()
            for ($tick = 1; $tick -le 5; $tick++) {
                $run = Start-FeCollector -Tag ('settle-catchup-{0}' -f $tick)
                $run.Process.WaitForExit(60000) | Should -Be $true
                $run.Process.ExitCode | Should -Be 0
                $st = Read-FeState
                $st.WatermarkReason | Should -Be 'window-start'
                $st.Last.SettleSeconds | Should -BeGreaterThan 0
                $settleSeen += $st.Last.SettleSeconds
                $at = [datetime]::Parse((ConvertTo-DockerSinceInstant $st.Last.AtUtc), $inv, $styles)
                $until = [datetime]::Parse((ConvertTo-DockerSinceInstant $st.Last.UntilUtc), $inv, $styles)
                $remaining += ($at - $until).TotalMinutes
                $saturated += [bool]$st.Last.SliceSaturated
                if (-not $st.Last.SliceSaturated -and $remaining[-1] -le ($st.Last.SettleSeconds / 60.0)) { break }
            }
            # the same settle on every tick of the walk
            @($settleSeen | Select-Object -Unique).Count | Should -Be 1
            # 90 -> 60 -> 30: the first two slices are read WHOLE, one per
            # tick, exactly as without a settle
            $saturated[0] | Should -Be $true
            $saturated[1] | Should -Be $true
            $remaining[0] | Should -BeGreaterThan 59
            $remaining[0] | Should -BeLessOrEqual 60.5
            $remaining[1] | Should -BeGreaterThan 29
            $remaining[1] | Should -BeLessOrEqual 30.5
            # by the fourth tick the walk is over, and what is left is inside
            # the settle band
            $remaining.Count | Should -BeLessOrEqual 4
            $saturated[-1] | Should -Be $false
            $remaining[-1] | Should -BeLessOrEqual ($settleSeen[-1] / 60.0)
            for ($i = 1; $i -lt $remaining.Count; $i++) {
                ($remaining[$i] -le $remaining[$i - 1]) | Should -Be $true -Because ('tick {0} grew the backlog' -f ($i + 1))
            }
        }

        It '#1807: an ordinary up-to-date tick closes its window at the SETTLED edge and records the settle it ran with' {
            $inv = [System.Globalization.CultureInfo]::InvariantCulture
            $styles = [System.Globalization.DateTimeStyles]::AssumeUniversal -bor [System.Globalization.DateTimeStyles]::AdjustToUniversal
            $null = Initialize-FeFixture -Mode 'ok'
            $declared = [int][regex]::Match((Get-Content -LiteralPath $script:CollectorPath -Raw), '\[int\]\$SettleSeconds\s*=\s*(\d+)').Groups[1].Value

            $run = Start-FeCollector -Tag 'settle-default'
            $run.Process.WaitForExit(60000) | Should -Be $true
            $run.Process.ExitCode | Should -Be 0
            $out = Read-FeShared $run.Out
            $out | Should -Match '\[failover-events\] ok since=.* coherence=coherent'
            $st = Read-FeState
            # by VALUE: the tick says which settle it ran with
            $st.Last.SettleSeconds | Should -Be $declared
            $st.Last.SettleSeconds | Should -BeGreaterThan 0
            $st.Last.SliceSaturated | Should -Be $false
            $at = [datetime]::Parse((ConvertTo-DockerSinceInstant $st.Last.AtUtc), $inv, $styles)
            $until = [datetime]::Parse((ConvertTo-DockerSinceInstant $st.Last.UntilUtc), $inv, $styles)
            ([Math]::Abs(($at - $until).TotalSeconds - $declared) -lt 1) | Should -Be $true -Because ('the close must sit the settle behind the tick start; got {0:c} s for a settle of {1}' -f ($at - $until), $declared)
            # and the watermark sits on that close
            (ConvertTo-DockerSinceInstant $st.SinceUtc) | Should -Be (ConvertTo-DockerSinceInstant $st.Last.UntilUtc)
        }

        It '#1807: the kill switch is the OLD close end to end - `-SettleSeconds 0` closes at the tick start and records 0' {
            $inv = [System.Globalization.CultureInfo]::InvariantCulture
            $styles = [System.Globalization.DateTimeStyles]::AssumeUniversal -bor [System.Globalization.DateTimeStyles]::AdjustToUniversal
            $null = Initialize-FeFixture -Mode 'ok'

            $run = Start-FeCollector -Tag 'settle-off' -SettleSeconds 0
            $run.Process.WaitForExit(60000) | Should -Be $true
            $run.Process.ExitCode | Should -Be 0
            $out = Read-FeShared $run.Out
            $out | Should -Match '\[failover-events\] ok since=.* coherence=coherent'
            $st = Read-FeState
            $st.Last.SettleSeconds | Should -Be 0
            $st.Last.SliceSaturated | Should -Be $false
            $at = [datetime]::Parse((ConvertTo-DockerSinceInstant $st.Last.AtUtc), $inv, $styles)
            $until = [datetime]::Parse((ConvertTo-DockerSinceInstant $st.Last.UntilUtc), $inv, $styles)
            # two readings of the same instant, milliseconds apart (measured
            # -36 ms - the start line is written first)
            [Math]::Abs(($at - $until).TotalSeconds) | Should -BeLessThan 1
            ($at - $until).TotalSeconds | Should -BeGreaterThan -0.5
        }

        It 'Get-DockerTailOldestLine answers the OLDEST line across both streams, whatever the depth (first line, then the CLI is killed)' {
            $now = (Get-Date).ToUniversalTime()
            Write-FeShimLines 'depth_1000_out.txt' @(
                (Get-FeStamp ($now.AddMinutes(-3))) + ' [Request] pid=1 reqN=1 model=x'
                (Get-FeStamp ($now.AddMinutes(-2))) + ' [Request] pid=1 reqN=2 model=x'
                (Get-FeStamp ($now.AddMinutes(-1))) + ' [Request] pid=1 reqN=3 model=x'
            )
            # a stderr line OLDER than stdout's first: docker gives no
            # cross-stream ordering, the oldest instant wins
            Write-FeShimLines 'depth_err.txt' @((Get-FeStamp ($now.AddMinutes(-4))) + ' [Failover] DWELL sonnet session 8f2c…9a yielded')

            $r = Get-DockerTailOldestLine -Container 'claudish-proxy' -Depth 1000 -TimeoutSec 20
            $r.Ok | Should -Be $true
            $r.FirstTs | Should -Be (Get-FeStamp ($now.AddMinutes(-4)))
            $r.Depth | Should -Be 1000
            $r.Reason | Should -Be 'first line'
            $r.ElapsedMs | Should -BeLessThan 15000
        }

        It 'Get-DockerTailOldestLine at depth 0 reads the whole retained log: no --tail on the command line' {
            $now = (Get-Date).ToUniversalTime()
            Write-FeShimLines 'depth_1000_out.txt' @((Get-FeStamp ($now.AddMinutes(-3))) + ' [Request] pid=1 reqN=1 model=x')
            Write-FeShimLines 'depth_err.txt' @()
            Write-FeShimLines 'whole_out.txt' @((Get-FeStamp ($now.AddMinutes(-300))) + ' [claudish] proxy listening')
            [System.IO.File]::WriteAllText((Join-Path $script:FeShimDir 'whole_argv.txt'), '')

            $r = Get-DockerTailOldestLine -Container 'claudish-proxy' -Depth 0 -TimeoutSec 20
            $r.Ok | Should -Be $true
            $r.FirstTs | Should -Be (Get-FeStamp ($now.AddMinutes(-300)))
            $r.Depth | Should -Be 0
            ((Read-FeShared (Join-Path $script:FeShimDir 'whole_argv.txt')).Trim()) | Should -Be 'logs claudish-proxy --timestamps'
        }

        It 'Get-DockerTailOldestLine: a docker that exits WITHOUT a stamped line gave no answer — Ok false, the exit code in the reason' {
            # every depth file, the fallback included: a line left by an earlier
            # pin would be this pin's "stupidly true" positive control
            Write-FeShimLines 'depth_1000_out.txt' @()
            Write-FeShimLines 'depth_out.txt' @()
            Write-FeShimLines 'depth_err.txt' @('Error response from daemon: No such container: claudish-proxy')
            $r = Get-DockerTailOldestLine -Container 'claudish-proxy' -Depth 1000 -TimeoutSec 20
            $r.Ok | Should -Be $false
            $r.FirstTs | Should -Be ''
            $r.Reason | Should -Match 'no stamped line in the answer \(docker exit 0\)'
        }

        It 'Get-DockerTailOldestLine: a WEDGED docker is killed at its bound and gave no answer — never a line guessed' {
            Write-FeShimLines 'depth_1000_out.txt' @()
            Write-FeShimLines 'depth_out.txt' @()
            Write-FeShimLines 'depth_err.txt' @()
            Write-FeShimLines 'depth_hang.flag' @('x')
            $clock = [System.Diagnostics.Stopwatch]::StartNew()
            $r = Get-DockerTailOldestLine -Container 'claudish-proxy' -Depth 1000 -TimeoutSec 2
            $clock.Elapsed.TotalSeconds | Should -BeLessThan 10
            $r.Ok | Should -Be $false
            $r.FirstTs | Should -Be ''
            $r.Reason | Should -Match 'no stamped line before the 2s bound'
        }
        It '#1701 (vi): a NON-EMPTY window whose slice read holds after-hole lines the window lacks is doors-disagree — both reaches named, watermark held, NO forward read, NO cross-read (the 14/12 false closure)' {
            # Measured po-2024, tick 2026-12-14T22:31:53.746Z: the window held
            # 33 lines all at-or-before the hole and was certified coherent;
            # the raw file holds 60, the after-hole ones including the 4
            # [Failover] lines of the new life's start banner. Under the
            # spanning rule (review 15/12, blocking item 1) the FIRST rung
            # settles it: door 2's slice read holds 2 lines door 1 lacks ->
            # doors-disagree naming T1 (door 1's last line) and T2 (the
            # rung's own reach). The ladder ends there: no bracket probe, no
            # cross-read, no reach walk - a hole is named, never crossed.
            $inv = [System.Globalization.CultureInfo]::InvariantCulture
            $now = (Get-Date).ToUniversalTime()
            $since = $now.AddMinutes(-16)
            $sinceText = $since.ToString('yyyy-MM-ddTHH:mm:ss.fffZ', $inv)
            $t1 = $since.AddMinutes(5)
            $started = $since.AddMinutes(9)
            $rungTs = Get-FeStamp ($since.AddHours(-2))
            $rung = $rungTs + ' [Request] pid=1 reqN=1 model=x'
            $null = Initialize-FeFixture -Mode 'ok'
            Set-FeWatermark $since
            [System.IO.File]::WriteAllText((Join-Path $script:FeShimDir 'cross_argv.txt'), '')
            [System.IO.File]::WriteAllText((Join-Path $script:FeShimDir 'after_argv.txt'), '')
            [System.IO.File]::WriteAllText((Join-Path $script:FeShimDir 'slice_argv.txt'), '')
            Write-FeShimLines 'since_out.txt' @(
                ((Get-FeStamp ($since.AddSeconds(10))) + ' [Failover] ARMED bucket a (sonnet nominal) ttl=10min'),
                ((Get-FeStamp $t1) + ' [Request] pid=1 reqN=10 model=x')
            )
            # door 2's newest line is AFTER door 1's last one: a healthy tail
            # path sees past the hole the time filter stopped at.
            Write-FeShimLines 'tail_out.txt' @((Get-FeStamp ($started.AddSeconds(1))) + ' [Request] pid=1 reqN=99 model=x')
            # every rung reaches back at-or-before --since (spans): the
            # disagreement is what the slice read HOLDS, not what it reaches.
            Write-FeShimLines 'depth_out.txt' @($rung)
            Write-FeShimLines 'slice_out.txt' @(
                ((Get-FeStamp ($since.AddSeconds(10))) + ' [Failover] ARMED bucket a (sonnet nominal) ttl=10min'),
                ((Get-FeStamp $t1) + ' [Request] pid=1 reqN=10 model=x'),
                ((Get-FeStamp $started) + ' [Failover] configured=4 auto=on'),
                ((Get-FeStamp ($started.AddSeconds(1))) + ' [Failover] ARMED bucket b (sonnet nominal) ttl=10min')
            )
            $run = Start-FeCollector -Tag '1701-f1'
            $run.Process.WaitForExit(90000) | Should -Be $true
            $run.Process.ExitCode | Should -Be 1
            $out = Read-FeShared $run.Out
            $out | Should -Match 'step docker-logs-tail-slice t=\d+\.\ds timeout=\d+s depth=100'
            $out | Should -Match 'step docker-logs-tail-depth t=\d+\.\ds timeout=\d+s depth=100'
            $out | Should -Not -Match 'step docker-logs-since-after'
            $out | Should -Not -Match 'step docker-logs-tail-cross'
            $out | Should -Not -Match 'step docker-logs-tail-reach'
            $out | Should -Match 'coherence=doors-disagree'
            $out | Should -Match ('doors: coherence=doors-disagree door1-stop={0} door2-reach-start={1} door2-depth=100' -f [regex]::Escape((Get-FeStamp $t1)), [regex]::Escape($rungTs))
            $st = Read-FeState
            $st.Last.Ok | Should -Be $false
            $st.Last.Coherence | Should -Be 'doors-disagree'
            $st.Last.WatermarkReason | Should -Be 'held-doors-disagree'
            $st.Last.Closure | Should -Be ''
            $st.Last.Door1StopUtc | Should -Be (Get-FeStamp $t1)
            $st.Last.Door2StartUtc | Should -Be $rungTs
            $st.Last.Door2Depth | Should -Be 100
            (ConvertTo-DockerSinceInstant $st.SinceUtc) | Should -Be (ConvertTo-DockerSinceInstant $sinceText)
            (Test-Path -LiteralPath (Join-Path $script:FeHome 'failover-events.log')) | Should -Be $false
            # The slice read carries the argv contract of the shim (the order
            # of --tail/--since/--until is part of the contract); the two
            # doors that must NOT run left their argv files empty.
            $argv = @((Read-FeShared (Join-Path $script:FeShimDir 'slice_argv.txt')) -split "`r?`n" | Where-Object { $_ })
            $argv.Count | Should -Be 1
            $argv[0] | Should -Match ('^logs claudish-proxy --tail 100 --since {0} --until \S+ --timestamps$' -f [regex]::Escape($sinceText))
            ((Read-FeShared (Join-Path $script:FeShimDir 'cross_argv.txt')).Trim()) | Should -Be ''
            ((Read-FeShared (Join-Path $script:FeShimDir 'after_argv.txt')).Trim()) | Should -Be ''
        }

        It '#1701 (vi): a healthy non-empty window is closed by the SPANNING tail read of the first rung - slice read then depth probe, no cross-read, no forward read, no whole-log probe' {
            # The cost the issue accepts for the guarantee: a healthy
            # up-to-date seat pays TWO extra docker calls (the slice read and
            # the depth probe at depth 100) and the window is closed by
            # door 2 alone. The closure is closed-by-tail-span-read - NOT
            # retained-log-start (review 15/12, fix item 6: `$null -ne ''`
            # used to relabel every such closure).
            $inv = [System.Globalization.CultureInfo]::InvariantCulture
            $now = (Get-Date).ToUniversalTime()
            $since = $now.AddMinutes(-10)
            $sinceText = $since.ToString('yyyy-MM-ddTHH:mm:ss.fffZ', $inv)
            $reachTs = Get-FeStamp ($since.AddHours(-24))
            $reach = $reachTs + ' [Request] pid=1 reqN=1 model=x'
            $null = Initialize-FeFixture -Mode 'ok'
            Write-FeShimLines 'depth_out.txt' @($reach)
            [System.IO.File]::WriteAllText((Join-Path $script:FeShimDir 'cross_argv.txt'), '')
            [System.IO.File]::WriteAllText((Join-Path $script:FeShimDir 'after_argv.txt'), '')
            [System.IO.File]::WriteAllText((Join-Path $script:FeShimDir 'slice_argv.txt'), '')
            $run = Start-FeCollector -Tag '1701-ok'
            $run.Process.WaitForExit(90000) | Should -Be $true
            $run.Process.ExitCode | Should -Be 0
            $out = Read-FeShared $run.Out
            $out | Should -Match 'step docker-logs-tail-slice t=\d+\.\ds timeout=\d+s depth=100'
            $out | Should -Match 'step docker-logs-tail-depth t=\d+\.\ds timeout=\d+s depth=100'
            $out | Should -Not -Match 'step docker-logs-tail-depth t=\d+\.\ds timeout=\d+s depth=0'
            $out | Should -Not -Match 'step docker-logs-since-after'
            $out | Should -Not -Match 'step docker-logs-tail-cross'
            $out | Should -Not -Match 'step docker-logs-tail-reach'
            $out | Should -Match '\[failover-events\] ok since=\S+\(\S+\) .*coherence=coherent -> next='
            $st = Read-FeState
            # the window the collector opened (the fixture's own watermark,
            # read back rather than recomputed: the two clocks differ by the
            # milliseconds the fixture took to build)
            $winSince = [string](ConvertTo-DockerSinceInstant $st.Last.SinceUtc)
            $st.Last.Ok | Should -Be $true
            $st.Last.Coherence | Should -Be 'coherent'
            $st.Last.Closure | Should -Be 'closed-by-tail-span-read'
            $st.Last.Door2StartUtc | Should -Be $reachTs
            $st.Last.Door2Depth | Should -Be 100
            $st.Last.SpanDepth | Should -Be 100
            $st.Last.TailDepth | Should -Be 100
            $st.Last.CrossReadLines | Should -Be 0
            $st.Last.BootPending | Should -Be $false
            $st.WatermarkReason | Should -Be 'window-start'
            # The watermark moved to the window's own close (the tick start on
            # an up-to-date collector), never past it.
            $st.SinceUtc | Should -Be $st.Last.UntilUtc
            (ConvertTo-DockerSinceInstant $st.SinceUtc) | Should -BeGreaterThan (ConvertTo-DockerSinceInstant $winSince)
            # The window's [Failover] line WAS written (the ring and the
            # watermark advanced together).
            $logLines = @((Read-FeShared (Join-Path $script:FeHome 'failover-events.log')) -split "`r?`n" | Where-Object { $_ })
            $logLines.Count | Should -Be 1
            $logLines[0] | Should -Match '\[Failover\] ARMED'
            $argv = @((Read-FeShared (Join-Path $script:FeShimDir 'slice_argv.txt')) -split "`r?`n" | Where-Object { $_ })
            $argv.Count | Should -Be 1
            $argv[0] | Should -Match ('^logs claudish-proxy --tail 100 --since {0} --until \S+ --timestamps$' -f [regex]::Escape($winSince))
            ((Read-FeShared (Join-Path $script:FeShimDir 'cross_argv.txt')).Trim()) | Should -Be ''
            ((Read-FeShared (Join-Path $script:FeShimDir 'after_argv.txt')).Trim()) | Should -Be ''
        }
        It '#1701 (ii) closed-by-forward-read WITH door 2 inside the bracket: ONE spanning forward read, then the cross-read of the bracket in the argv contract - closure measured' {
            # The ai-01 two-file shape closure (review 15/12, blocking item
            # 3): no rung spans the window (its newest-K set starts inside
            # it), so door 1's ONE forward read (no tail filter) must hold a
            # line at-or-before --since AND its next line at-or-after --until.
            # Door 2 reaches INTO that bracket [X, Y), so it is asked to read
            # it too (`--tail K --until Y --since X --timestamps`); its
            # reading holds no line the forward read lacks -> measured.
            $inv = [System.Globalization.CultureInfo]::InvariantCulture
            $now = (Get-Date).ToUniversalTime()
            $since = $now.AddMinutes(-16)
            $a = (Get-FeStamp ($since.AddSeconds(10))) + ' [Failover] ARMED bucket a (sonnet nominal) ttl=10min'
            $b = (Get-FeStamp ($since.AddMinutes(5))) + ' [Request] pid=1 reqN=12 model=x'
            $d = (Get-FeStamp ($since.AddSeconds(5))) + ' [Request] pid=1 reqN=5 model=x'
            $x = (Get-FeStamp ($since.AddMinutes(-30))) + ' [Request] pid=1 reqN=2 model=x'
            $y = (Get-FeStamp ($now.AddHours(2))) + ' [Request] pid=1 reqN=99 model=x'
            $w0 = (Get-FeStamp ($since.AddHours(-2))) + ' [Request] oldest'
            $null = Initialize-FeFixture -Mode 'ok'
            Set-FeWatermark $since
            [System.IO.File]::WriteAllText((Join-Path $script:FeShimDir 'cross_argv.txt'), '')
            [System.IO.File]::WriteAllText((Join-Path $script:FeShimDir 'after_argv.txt'), '')
            Write-FeShimLines 'since_out.txt' @($a, $b)
            Write-FeShimLines 'tail_out.txt' @($y)
            Write-FeShimLines 'depth_out.txt' @($d)
            Write-FeShimLines 'whole_out.txt' @($w0)
            Write-FeShimLines 'after_out.txt' @($x, $a, $b, $y)
            Write-FeShimLines 'cross_out.txt' @($a, $b, $y)
            $run = Start-FeCollector -Tag '1701-fwd-cross'
            $run.Process.WaitForExit(90000) | Should -Be $true
            $run.Process.ExitCode | Should -Be 0
            $out = Read-FeShared $run.Out
            ([regex]::Matches($out, 'step docker-logs-since-after ')).Count | Should -Be 1
            $out | Should -Match ('step docker-logs-tail-cross t=\d+\.\ds timeout=\d+s depth=100000000 since={0} until={1}' -f [regex]::Escape($x.Split(' ')[0]), [regex]::Escape($y.Split(' ')[0]))
            $st = Read-FeState
            $st.Last.Ok | Should -Be $true
            $st.Last.Coherence | Should -Be 'coherent'
            $st.Last.Closure | Should -Be 'closed-by-forward-read'
            $st.Last.Door1StopUtc | Should -Be $b.Split(' ')[0]
            $st.Last.Door2StartUtc | Should -Be $d.Split(' ')[0]
            $st.Last.Door2Depth | Should -Be 100000000
            $st.Last.SpanDepth | Should -Be 0
            $st.Last.CrossReadLines | Should -Be 3
            $st.Last.TailDepth | Should -Be 0
            $st.WatermarkReason | Should -Be 'window-start'
            $st.SinceUtc | Should -Be $st.Last.UntilUtc
            @((Read-FeShared (Join-Path $script:FeHome 'failover-events.log')) -split "`r?`n" | Where-Object { $_ }).Count | Should -Be 1
            # ARGV ORDER is part of the contract: --tail K, --until Y, --since X, --timestamps.
            $crossArgv = @((Read-FeShared (Join-Path $script:FeShimDir 'cross_argv.txt')) -split "`r?`n" | Where-Object { $_ })
            $crossArgv.Count | Should -Be 1
            $crossArgv[0] | Should -Be ('logs claudish-proxy --tail 100000000 --until {0} --since {1} --timestamps' -f $y.Split(' ')[0], $x.Split(' ')[0])
        }

        It '#1701 (ii) NAMED MUTANT "the forward read closes alone": a cross-read that holds one line the forward read lacks => doors-disagree naming both reaches, watermark held' {
            # The counter-proof of the pin above: door 1's spanning forward
            # read is NOT a closure on its own where door 2 reaches into the
            # bracket. A line door 2's cross-read holds there and the forward
            # read lacks is a hole between the two reaches.
            $inv = [System.Globalization.CultureInfo]::InvariantCulture
            $now = (Get-Date).ToUniversalTime()
            $since = $now.AddMinutes(-16)
            $a = (Get-FeStamp ($since.AddSeconds(10))) + ' [Failover] ARMED bucket a (sonnet nominal) ttl=10min'
            $b = (Get-FeStamp ($since.AddMinutes(5))) + ' [Request] pid=1 reqN=12 model=x'
            $d = (Get-FeStamp ($since.AddSeconds(5))) + ' [Request] pid=1 reqN=5 model=x'
            $x = (Get-FeStamp ($since.AddMinutes(-30))) + ' [Request] pid=1 reqN=2 model=x'
            $y = (Get-FeStamp ($now.AddHours(2))) + ' [Request] pid=1 reqN=99 model=x'
            $w0 = (Get-FeStamp ($since.AddHours(-2))) + ' [Request] oldest'
            $hole = (Get-FeStamp ($since.AddMinutes(7))) + ' [Failover] configured=4 auto=on'
            $null = Initialize-FeFixture -Mode 'ok'
            Set-FeWatermark $since
            [System.IO.File]::WriteAllText((Join-Path $script:FeShimDir 'cross_argv.txt'), '')
            Write-FeShimLines 'since_out.txt' @($a, $b)
            Write-FeShimLines 'tail_out.txt' @($y)
            Write-FeShimLines 'depth_out.txt' @($d)
            Write-FeShimLines 'whole_out.txt' @($w0)
            Write-FeShimLines 'after_out.txt' @($x, $a, $b, $y)
            Write-FeShimLines 'cross_out.txt' @($a, $b, $hole, $y)
            $run = Start-FeCollector -Tag '1701-fwd-cross-mut'
            $run.Process.WaitForExit(90000) | Should -Be $true
            $run.Process.ExitCode | Should -Be 1
            $out = Read-FeShared $run.Out
            $out | Should -Match 'coherence=doors-disagree'
            $out | Should -Match 'holds 1 line\(s\) the forward read lacks'
            $st = Read-FeState
            $st.Last.Ok | Should -Be $false
            $st.Last.Coherence | Should -Be 'doors-disagree'
            $st.Last.Closure | Should -Be ''
            $st.Last.WatermarkReason | Should -Be 'held-doors-disagree'
            $st.Last.Door1StopUtc | Should -Be $b.Split(' ')[0]
            $st.Last.Door2StartUtc | Should -Be $d.Split(' ')[0]
            (ConvertTo-DockerSinceInstant $st.SinceUtc) | Should -Be (ConvertTo-DockerSinceInstant $since.ToString('yyyy-MM-ddTHH:mm:ss.fffZ', $inv))
            (Test-Path -LiteralPath (Join-Path $script:FeHome 'failover-events.log')) | Should -Be $false
        }

        It '#1701 (ii) closed-by-end-of-log: both doors end inside the window on the SAME line (stamp AND text) and the forward read holds a line at-or-before --since => measured' {
            # Review 15/12, blocking item 2: the log that stopped writing is
            # closed only when door 1's forward read and door 2's newest line
            # NAME THE SAME LINE - never by the window's last stamp alone.
            $inv = [System.Globalization.CultureInfo]::InvariantCulture
            $now = (Get-Date).ToUniversalTime()
            $since = $now.AddMinutes(-16)
            $a = (Get-FeStamp ($since.AddSeconds(10))) + ' [Failover] ARMED bucket a (sonnet nominal) ttl=10min'
            $b = (Get-FeStamp ($since.AddMinutes(5))) + ' [Request] pid=1 reqN=12 model=x'
            $d = (Get-FeStamp ($since.AddSeconds(5))) + ' [Request] pid=1 reqN=5 model=x'
            $x = (Get-FeStamp ($since.AddMinutes(-30))) + ' [Request] pid=1 reqN=2 model=x'
            $w0 = (Get-FeStamp ($since.AddHours(-2))) + ' [Request] oldest'
            $null = Initialize-FeFixture -Mode 'ok'
            Set-FeWatermark $since
            [System.IO.File]::WriteAllText((Join-Path $script:FeShimDir 'cross_argv.txt'), '')
            [System.IO.File]::WriteAllText((Join-Path $script:FeShimDir 'after_argv.txt'), '')
            Write-FeShimLines 'since_out.txt' @($a, $b)
            Write-FeShimLines 'tail_out.txt' @($b)
            Write-FeShimLines 'depth_out.txt' @($d)
            Write-FeShimLines 'whole_out.txt' @($w0)
            Write-FeShimLines 'after_out.txt' @($x, $a, $b)
            $run = Start-FeCollector -Tag '1701-endlog'
            $run.Process.WaitForExit(90000) | Should -Be $true
            $run.Process.ExitCode | Should -Be 0
            $out = Read-FeShared $run.Out
            ([regex]::Matches($out, 'step docker-logs-since-after ')).Count | Should -Be 1
            $out | Should -Not -Match 'step docker-logs-tail-cross'
            $st = Read-FeState
            $st.Last.Ok | Should -Be $true
            $st.Last.Coherence | Should -Be 'coherent'
            $st.Last.Closure | Should -Be 'closed-by-end-of-log'
            $st.Last.Door1StopUtc | Should -Be $b.Split(' ')[0]
            $st.Last.Door2StartUtc | Should -Be $d.Split(' ')[0]
            $st.Last.CrossReadLines | Should -Be 0
            $st.WatermarkReason | Should -Be 'window-start'
            $st.SinceUtc | Should -Be $st.Last.UntilUtc
            @((Read-FeShared (Join-Path $script:FeHome 'failover-events.log')) -split "`r?`n" | Where-Object { $_ }).Count | Should -Be 1
            ((Read-FeShared (Join-Path $script:FeShimDir 'cross_argv.txt')).Trim()) | Should -Be ''
        }

        It '#1701 (ii) NAMED MUTANT "the window last stamp alone closes" (review 15/12, blocking item 2): door 2 names another line - a newer line, or the same stamp over another text - => doors-disagree' {
            # The measured 14/12 shape: door 1 stopped at T1, an after-hole
            # line T2 lies AFTER T1 and BEFORE the close. Both doors end
            # before --until, but not on the same line -> never closed. The
            # second variant is review item 8 at the end-of-log rule: the
            # same STAMP over another text is not the same line.
            $inv = [System.Globalization.CultureInfo]::InvariantCulture
            $now = (Get-Date).ToUniversalTime()
            $since = $now.AddMinutes(-16)
            $a = (Get-FeStamp ($since.AddSeconds(10))) + ' [Failover] ARMED bucket a (sonnet nominal) ttl=10min'
            $b = (Get-FeStamp ($since.AddMinutes(5))) + ' [Request] pid=1 reqN=12 model=x'
            $d = (Get-FeStamp ($since.AddSeconds(5))) + ' [Request] pid=1 reqN=5 model=x'
            $x = (Get-FeStamp ($since.AddMinutes(-30))) + ' [Request] pid=1 reqN=2 model=x'
            $w0 = (Get-FeStamp ($since.AddHours(-2))) + ' [Request] oldest'
            $variants = @(
                @{ Name = 'a newer after-hole line'; Tail = ((Get-FeStamp ($since.AddMinutes(7))) + ' [Request] pid=1 reqN=99 model=x'); Named = 'is ' + (Get-FeStamp ($since.AddMinutes(7))) },
                @{ Name = 'the same stamp over another text'; Tail = ((Get-FeStamp ($since.AddMinutes(5))) + ' [Request] pid=1 reqN=13 model=x'); Named = 'is ' + (Get-FeStamp ($since.AddMinutes(5))) }
            )
            foreach ($v in $variants) {
                $null = Initialize-FeFixture -Mode 'ok'
                Set-FeWatermark $since
                Write-FeShimLines 'since_out.txt' @($a, $b)
                Write-FeShimLines 'tail_out.txt' @($v.Tail)
                Write-FeShimLines 'depth_out.txt' @($d)
                Write-FeShimLines 'whole_out.txt' @($w0)
                Write-FeShimLines 'after_out.txt' @($x, $a, $b)
                $run = Start-FeCollector -Tag ('1701-endlog-mut-' + ($v.Name -replace '[^a-z]', ''))
                $run.Process.WaitForExit(90000) | Should -Be $true
                $run.Process.ExitCode | Should -Be 1 -Because $v.Name
                $out = Read-FeShared $run.Out
                $out | Should -Match 'coherence=doors-disagree' -Because $v.Name
                $out | Should -Match 'not on the same line' -Because $v.Name
                $st = Read-FeState
                $st.Last.Ok | Should -Be $false -Because $v.Name
                $st.Last.Coherence | Should -Be 'doors-disagree' -Because $v.Name
                $st.Last.Closure | Should -Be '' -Because $v.Name
                $st.Last.WatermarkReason | Should -Be 'held-doors-disagree' -Because $v.Name
                $st.Last.Door1StopUtc | Should -Be $b.Split(' ')[0] -Because $v.Name
                $st.Last.Door2StartUtc | Should -Be $d.Split(' ')[0] -Because $v.Name
                (ConvertTo-DockerSinceInstant $st.SinceUtc) | Should -Be (ConvertTo-DockerSinceInstant $since.ToString('yyyy-MM-ddTHH:mm:ss.fffZ', $inv)) -Because $v.Name
                (Test-Path -LiteralPath (Join-Path $script:FeHome 'failover-events.log')) | Should -Be $false -Because $v.Name
            }
        }
        It '#1701 (i) an empty window beyond the tail reach whose forward reads answer NOTHING at any width => doors-disagree, door 2 reach named, watermark held' {
            # po-2024 after the hole, seen from the time filter: the window
            # read returns nothing, every rung of the ladder does not reach,
            # the whole retained log starts before the close, and door 1 is
            # blind at every width of the bracket (60 min, 1 d, 30 d, 10
            # years - review 15/12 "also reported": the search no longer
            # stops at 32 days). Door 2's newest line lies past them all, so
            # the range between the two reaches was not read. T1 is '' -
            # door 1 holds no line to name - and the backward naming probes
            # do not run: no bracket was read.
            $inv = [System.Globalization.CultureInfo]::InvariantCulture
            $styles = [System.Globalization.DateTimeStyles]::AssumeUniversal -bor [System.Globalization.DateTimeStyles]::AdjustToUniversal
            $fmt = 'yyyy-MM-ddTHH:mm:ss.fffZ'
            $now = Initialize-FeBacklogFixture -BacklogMinutes (20 * 24 * 60) -SliceLines @()
            $sinceText = $now.AddMinutes(-1 * 20 * 24 * 60).ToString($fmt, $inv)
            $since = [datetime]::Parse($sinceText, $inv, $styles)
            $until = $since.AddMinutes(30)
            $t2 = $until.AddMinutes(30)
            # ladder rungs: each deeper one reaches further back, none to the close.
            Write-FeShimLines 'depth_100_out.txt' @((Get-FeStamp ($until.AddHours(2))) + ' [Request] pre')
            Write-FeShimLines 'depth_10000_out.txt' @((Get-FeStamp ($until.AddHours(1))) + ' [Request] pre')
            Write-FeShimLines 'depth_100000000_out.txt' @((Get-FeStamp $t2) + ' [Request] pre')
            Write-FeShimLines 'whole_out.txt' @((Get-FeStamp ($since.AddHours(-1))) + ' [Request] oldest')
            # after_out absent: the forward reads answer nothing, exit 0
            Write-FeShimLines 'after_out.txt' @()
            Write-FeShimLines 'before_out.txt' @()
            foreach ($rec in @('after_argv.txt', 'before_argv.txt', 'cross_argv.txt')) {
                [System.IO.File]::WriteAllText((Join-Path $script:FeShimDir $rec), '')
            }
            $run = Start-FeCollector -Tag '1701-doors'
            $run.Process.WaitForExit(90000) | Should -Be $true
            $run.Process.ExitCode | Should -Be 1
            $out = Read-FeShared $run.Out
            $out | Should -Match 'step docker-logs-tail-depth t=\d+\.\ds timeout=\d+s depth=0 \(whole retained log\)'
            ([regex]::Matches($out, 'step docker-logs-since-after ')).Count | Should -Be 4
            # The ladder's deepest answering rung (100000000) is deeper than
            # every -ReachDepths: no reach probe is asked.
            $out | Should -Not -Match 'step docker-logs-tail-reach'
            $out | Should -Not -Match 'step docker-logs-since-before'
            $out | Should -Not -Match 'step docker-logs-tail-cross'
            $out | Should -Not -Match 'deeper than the ladder'
            $out | Should -Match 'coherence=doors-disagree'
            $out | Should -Match ('doors: coherence=doors-disagree door1-stop= door2-reach-start={0} door2-depth=100000000 ' -f [regex]::Escape((Get-FeStamp $t2)))
            $st = Read-FeState
            $st.Last.Ok | Should -Be $false
            $st.Last.Coherence | Should -Be 'doors-disagree'
            $st.Last.Closure | Should -Be ''
            $st.Last.WatermarkReason | Should -Be 'held-doors-disagree'
            $st.Last.Door1StopUtc | Should -Be ''
            $st.Last.Door2StartUtc | Should -Be (Get-FeStamp $t2)
            $st.Last.Door2Depth | Should -Be 100000000
            $st.Last.TailDepth | Should -Be 0
            $st.Last.CrossReadLines | Should -Be 0
            (ConvertTo-DockerSinceInstant $st.SinceUtc) | Should -Be (ConvertTo-DockerSinceInstant $sinceText)
            (Test-Path -LiteralPath (Join-Path $script:FeHome 'failover-events.log')) | Should -Be $false
            # The forward reads carry the argv contract - and the widths:
            # 60 min, then 1 d, 30 d, 10 years around the window.
            $afterArgv = @((Read-FeShared (Join-Path $script:FeShimDir 'after_argv.txt')) -split "`r?`n" | Where-Object { $_ })
            $afterArgv.Count | Should -Be 4
            $afterArgv[0] | Should -Be ('logs claudish-proxy --timestamps --since {0} --until {1}' -f $since.AddMinutes(-60).ToString($fmt, $inv), $until.AddMinutes(60).ToString($fmt, $inv))
            $afterArgv[1] | Should -Be ('logs claudish-proxy --timestamps --since {0} --until {1}' -f $since.AddMinutes(-1440).ToString($fmt, $inv), $until.AddMinutes(1440).ToString($fmt, $inv))
            $afterArgv[2] | Should -Be ('logs claudish-proxy --timestamps --since {0} --until {1}' -f $since.AddMinutes(-43200).ToString($fmt, $inv), $until.AddMinutes(43200).ToString($fmt, $inv))
            $afterArgv[3] | Should -Be ('logs claudish-proxy --timestamps --since {0} --until {1}' -f $since.AddMinutes(-5256000).ToString($fmt, $inv), $until.AddMinutes(5256000).ToString($fmt, $inv))
            ((Read-FeShared (Join-Path $script:FeShimDir 'before_argv.txt')).Trim()) | Should -Be ''
            ((Read-FeShared (Join-Path $script:FeShimDir 'cross_argv.txt')).Trim()) | Should -Be ''
        }

        It '#1701 (ii) an empty window closed by ONE forward read that holds a line at-or-before --since AND its next line at-or-after --until, with the tail reach at-or-after that line => closed-by-forward-read, ONE forward read, no cross-read' {
            # The 01/12 slice of ai-01: a genuine silence. No rung covers, the
            # whole log starts before the close, and door 1's single forward
            # read brackets the slice from BOTH sides (review 15/12,
            # blocking item 3) while door 2's reach lies past its after-line.
            $inv = [System.Globalization.CultureInfo]::InvariantCulture
            $styles = [System.Globalization.DateTimeStyles]::AssumeUniversal -bor [System.Globalization.DateTimeStyles]::AdjustToUniversal
            $fmt = 'yyyy-MM-ddTHH:mm:ss.fffZ'
            $now = Initialize-FeBacklogFixture -BacklogMinutes (20 * 24 * 60) -SliceLines @()
            $sinceText = $now.AddMinutes(-1 * 20 * 24 * 60).ToString($fmt, $inv)
            $since = [datetime]::Parse($sinceText, $inv, $styles)
            $until = $since.AddMinutes(30)
            $untilText = $until.ToString($fmt, $inv)
            $reach = $until.AddHours(3)
            $q = $until.AddMinutes(45)
            Write-FeShimLines 'depth_100_out.txt' @((Get-FeStamp ($until.AddHours(6))) + ' [Request] pre')
            Write-FeShimLines 'depth_10000_out.txt' @((Get-FeStamp ($until.AddHours(5))) + ' [Request] pre')
            Write-FeShimLines 'depth_100000000_out.txt' @((Get-FeStamp $reach) + ' [Request] pre')
            # Every depth BETWEEN the rungs answers the reach's own line: a
            # NESTED tail (#1701 B1 - the reach fit probes those depths before
            # rule 7 may close; a depth answering nothing there is not
            # measured, see the (B1) pins).
            Write-FeShimLines 'depth_out.txt' @((Get-FeStamp $reach) + ' [Request] pre')
            Write-FeShimLines 'whole_out.txt' @((Get-FeStamp ($since.AddHours(-1))) + ' [Request] oldest')
            Write-FeShimLines 'after_out.txt' @(
                ((Get-FeStamp ($since.AddMinutes(-30))) + ' [Request] before'),
                ((Get-FeStamp $q) + ' [Request] after')
            )
            foreach ($rec in @('after_argv.txt', 'before_argv.txt', 'cross_argv.txt')) {
                [System.IO.File]::WriteAllText((Join-Path $script:FeShimDir $rec), '')
            }
            $run = Start-FeCollector -Tag '1701-silent'
            $run.Process.WaitForExit(90000) | Should -Be $true
            $run.Process.ExitCode | Should -Be 0
            $out = Read-FeShared $run.Out
            ([regex]::Matches($out, 'step docker-logs-since-after ')).Count | Should -Be 1
            $out | Should -Not -Match 'step docker-logs-tail-cross'
            $out | Should -Not -Match 'step docker-logs-since-before'
            $st = Read-FeState
            $st.Last.Ok | Should -Be $true
            $st.Last.Coherence | Should -Be 'coherent-silent'
            $st.Last.Closure | Should -Be 'closed-by-forward-read'
            $st.Last.Door2StartUtc | Should -Be (Get-FeStamp $reach)
            $st.Last.Door2Depth | Should -Be 100000000
            $st.Last.CrossReadLines | Should -Be 0
            $st.WatermarkReason | Should -Be 'window-start'
            $st.SinceUtc | Should -Be $st.Last.UntilUtc
            (ConvertTo-DockerSinceInstant $st.SinceUtc) | Should -Be (ConvertTo-DockerSinceInstant $untilText)
            $afterArgv = @((Read-FeShared (Join-Path $script:FeShimDir 'after_argv.txt')) -split "`r?`n" | Where-Object { $_ })
            $afterArgv.Count | Should -Be 1
            $afterArgv[0] | Should -Be ('logs claudish-proxy --timestamps --since {0} --until {1}' -f $since.AddMinutes(-60).ToString($fmt, $inv), $until.AddMinutes(60).ToString($fmt, $inv))
            ((Read-FeShared (Join-Path $script:FeShimDir 'cross_argv.txt')).Trim()) | Should -Be ''
        }

        It '#1701 (ii) the bracket WIDENS until one read holds both sides: the 60-minute read holds no line at-or-before --since, the one-day read does => TWO forward reads, closed by the second' {
            $inv = [System.Globalization.CultureInfo]::InvariantCulture
            $styles = [System.Globalization.DateTimeStyles]::AssumeUniversal -bor [System.Globalization.DateTimeStyles]::AdjustToUniversal
            $fmt = 'yyyy-MM-ddTHH:mm:ss.fffZ'
            $now = Initialize-FeBacklogFixture -BacklogMinutes (20 * 24 * 60) -SliceLines @()
            $sinceText = $now.AddMinutes(-1 * 20 * 24 * 60).ToString($fmt, $inv)
            $since = [datetime]::Parse($sinceText, $inv, $styles)
            $until = $since.AddMinutes(30)
            $reach = $until.AddHours(3)
            Write-FeShimLines 'depth_100_out.txt' @((Get-FeStamp ($until.AddHours(6))) + ' [Request] pre')
            Write-FeShimLines 'depth_10000_out.txt' @((Get-FeStamp ($until.AddHours(5))) + ' [Request] pre')
            Write-FeShimLines 'depth_100000000_out.txt' @((Get-FeStamp $reach) + ' [Request] pre')
            # a NESTED tail: every depth between the rungs answers the reach's line
            Write-FeShimLines 'depth_out.txt' @((Get-FeStamp $reach) + ' [Request] pre')
            Write-FeShimLines 'whole_out.txt' @((Get-FeStamp ($since.AddHours(-1))) + ' [Request] oldest')
            # the log's line before the slice is THREE hours older than
            # --since: a read one hour wide cannot hold it
            Write-FeShimLines 'after_out.txt' @(
                ((Get-FeStamp ($since.AddHours(-3))) + ' [Request] before'),
                ((Get-FeStamp ($until.AddMinutes(45))) + ' [Request] after')
            )
            # the shim answers a forward read only while its --until reaches
            # the one-day width (a narrower read is blind to both lines)
            Write-FeShimLines 'after_until_floor.txt' @($until.AddMinutes(1440).ToString($fmt, $inv))
            [System.IO.File]::WriteAllText((Join-Path $script:FeShimDir 'after_argv.txt'), '')
            $run = Start-FeCollector -Tag '1701-widen'
            $run.Process.WaitForExit(90000) | Should -Be $true
            $run.Process.ExitCode | Should -Be 0
            $st = Read-FeState
            $st.Last.Ok | Should -Be $true
            $st.Last.Coherence | Should -Be 'coherent-silent'
            $st.Last.Closure | Should -Be 'closed-by-forward-read'
            $st.WatermarkReason | Should -Be 'window-start'
            $afterArgv = @((Read-FeShared (Join-Path $script:FeShimDir 'after_argv.txt')) -split "`r?`n" | Where-Object { $_ })
            $afterArgv.Count | Should -Be 2
            $afterArgv[0] | Should -Be ('logs claudish-proxy --timestamps --since {0} --until {1}' -f $since.AddMinutes(-60).ToString($fmt, $inv), $until.AddMinutes(60).ToString($fmt, $inv))
            $afterArgv[1] | Should -Be ('logs claudish-proxy --timestamps --since {0} --until {1}' -f $since.AddMinutes(-1440).ToString($fmt, $inv), $until.AddMinutes(1440).ToString($fmt, $inv))
        }

        It '#1701 (ii) NAMED MUTANT "a read from the close alone": the forward read holds a line at-or-after --until at every width but NO line at-or-before --since => NOT MEASURED, never doors-disagree, never closed' {
            # The fixture the FIRST version of this PR closed (its forward
            # probe started AT --until). One read must reach BOTH sides of
            # the slice; without the at-or-before line the window stays
            # unread - untested, its watermark held under the tick's own
            # reason - and the record says so in so many words.
            $inv = [System.Globalization.CultureInfo]::InvariantCulture
            $styles = [System.Globalization.DateTimeStyles]::AssumeUniversal -bor [System.Globalization.DateTimeStyles]::AdjustToUniversal
            $fmt = 'yyyy-MM-ddTHH:mm:ss.fffZ'
            $now = Initialize-FeBacklogFixture -BacklogMinutes (20 * 24 * 60) -SliceLines @()
            $sinceText = $now.AddMinutes(-1 * 20 * 24 * 60).ToString($fmt, $inv)
            $since = [datetime]::Parse($sinceText, $inv, $styles)
            $until = $since.AddMinutes(30)
            $reach = $until.AddHours(3)
            Write-FeShimLines 'depth_100_out.txt' @((Get-FeStamp ($until.AddHours(6))) + ' [Request] pre')
            Write-FeShimLines 'depth_10000_out.txt' @((Get-FeStamp ($until.AddHours(5))) + ' [Request] pre')
            Write-FeShimLines 'depth_100000000_out.txt' @((Get-FeStamp $reach) + ' [Request] pre')
            Write-FeShimLines 'whole_out.txt' @((Get-FeStamp ($since.AddHours(-1))) + ' [Request] oldest')
            Write-FeShimLines 'after_out.txt' @(((Get-FeStamp ($until.AddMinutes(45))) + ' [Request] after'))
            [System.IO.File]::WriteAllText((Join-Path $script:FeShimDir 'after_argv.txt'), '')
            $run = Start-FeCollector -Tag '1701-fwd-alone'
            $run.Process.WaitForExit(90000) | Should -Be $true
            $run.Process.ExitCode | Should -Be 1
            $out = Read-FeShared $run.Out
            ([regex]::Matches($out, 'step docker-logs-since-after ')).Count | Should -Be 4
            $out | Should -Match 'doors: coherence=untested door1-stop= door2-reach-start=\S+ door2-depth=100000000 degenerate= cross-lines=0 span-depth=0 closure= since='
            $out | Should -Not -Match '\[failover-events\] ok '
            $st = Read-FeState
            $st.Last.Ok | Should -Be $false
            $st.Last.Coherence | Should -Be 'untested'
            $st.Last.Closure | Should -Be ''
            $st.Last.CoherenceReason | Should -Match 'NO line at-or-before --since'
            $st.Last.WatermarkReason | Should -Be 'held-not-measured'
            (ConvertTo-DockerSinceInstant $st.SinceUtc) | Should -Be (ConvertTo-DockerSinceInstant $sinceText)
            (Test-Path -LiteralPath (Join-Path $script:FeHome 'failover-events.log')) | Should -Be $false
        }
        It '#1701 (vii) a life change inside the window whose start banner is in NO reading => boot-unread, watermark held, the change handed to the state - and the NEXT tick judges the same window again, with no second inspect (review 15/12, blocking item 5)' {
            # Measured po-2024, tick 2026-12-14T22:31:53.746Z: InstanceChanged
            # True, StartedAtUtc inside the window, FailoverLines 0, verdict
            # coherent. The proxy prints `[Failover] configured=...` at every
            # process start, so a window that holds the change and no such
            # line at-or-after the start did not read the new life's
            # beginning. Without the carry the SECOND tick compares the
            # instance with the one the FIRST tick recorded, reads
            # `changed=false`, and closes the held window on door 1 alone -
            # the control pin below shows exactly that closure.
            $fx = Initialize-FeBootFixture
            $health = Start-FeHealthListener -InstanceId 'new-instance-000000000000000000'
            $run1 = $null
            $run2 = $null
            try {
                # ---- tick 1: the change is SEEN ----
                $run1 = Start-FeCollector -Tag '1701-boot-1' -HealthUrl $health.Url
                Wait-FeHealthServed -Health $health -Run $run1
                $run1.Process.ExitCode | Should -Be 1
                $out1 = Read-FeShared $run1.Out
                $out1 | Should -Match 'step docker-inspect t=\d+\.\ds timeout=\d+s \(instance changed\)'
                $out1 | Should -Match ('doors: coherence=boot-unread door1-stop={0} door2-reach-start={1} door2-depth=100000000 degenerate= cross-lines=0 span-depth=0 closure= since=2026-11-27T23:50:00.000Z until=2026-11-28T00:20:00.000Z' -f [regex]::Escape($fx.L1.Split(' ')[0]), [regex]::Escape($fx.R.Split(' ')[0]))
                $out1 | Should -Not -Match '\[failover-events\] ok '
                $st1 = Read-FeState
                $st1.Last.Ok | Should -Be $false
                $st1.Last.Coherence | Should -Be 'boot-unread'
                $st1.Last.CoherenceReason | Should -Match 'the instance changed inside the window'
                $st1.Last.Closure | Should -Be ''
                $st1.Last.InstanceChanged | Should -Be $true
                (ConvertTo-DockerSinceInstant $st1.Last.StartedAtUtc) | Should -Be '2026-11-28T00:00:00.000Z'
                (ConvertTo-DockerSinceInstant $st1.Last.BootBoundaryUtc) | Should -Be '2026-11-28T00:00:00.000Z'
                $st1.Last.BootStartUnknown | Should -Be $false
                $st1.Last.BootPending | Should -Be $true
                $st1.Last.Door1StopUtc | Should -Be $fx.L1.Split(' ')[0]
                $st1.Last.Door2StartUtc | Should -Be $fx.R.Split(' ')[0]
                $st1.Last.TailDepth | Should -Be 0
                $st1.Last.CrossReadLines | Should -Be 0
                $st1.Last.WatermarkReason | Should -Be 'held-boot-unread'
                (ConvertTo-DockerSinceInstant $st1.SinceUtc) | Should -Be '2026-11-27T23:50:00.000Z'
                $st1.Last.SinceUtc | Should -Not -Be $st1.Last.UntilUtc
                # the life change travels WITH the state while the window
                # stays unread: the wait for the next tick.
                $st1.InstanceId | Should -Be 'new-instance-000000000000000000'
                $st1.PendingBoot | Should -Not -Be $null
                $st1.PendingBoot.InstanceId | Should -Be 'new-instance-000000000000000000'
                (ConvertTo-DockerSinceInstant $st1.PendingBoot.StartedAtUtc) | Should -Be '2026-11-28T00:00:00.000Z'
                (ConvertTo-DockerSinceInstant $st1.PendingBoot.SinceUtc) | Should -Be '2026-11-27T23:50:00.000Z'
                (Test-Path -LiteralPath (Join-Path $script:FeHome 'failover-events.log')) | Should -Be $false

                # ---- tick 2: the same instance answers, the window is still held ----
                $run2 = Start-FeCollector -Tag '1701-boot-2' -HealthUrl $health.Url
                Wait-FeHealthServed -Health $health -Run $run2
            } finally {
                $health.Listener.Stop()
            }
            $run2.Process.ExitCode | Should -Be 1
            $out2 = Read-FeShared $run2.Out
            # NO second inspect: the start was read on tick 1 and is read back
            # from the state.
            $out2 | Should -Not -Match 'step docker-inspect'
            $out2 | Should -Match 'coherence=boot-unread'
            $out2 | Should -Not -Match '\[failover-events\] ok '
            $st2 = Read-FeState
            @($st2.History).Count | Should -Be 2
            $st2.Last.Ok | Should -Be $false
            $st2.Last.Coherence | Should -Be 'boot-unread'
            $st2.Last.InstanceChanged | Should -Be $false
            $st2.Last.StartedAtUtc | Should -Be ''
            (ConvertTo-DockerSinceInstant $st2.Last.BootBoundaryUtc) | Should -Be '2026-11-28T00:00:00.000Z'
            $st2.Last.BootStartUnknown | Should -Be $false
            $st2.Last.BootPending | Should -Be $true
            $st2.Last.WatermarkReason | Should -Be 'held-boot-unread'
            (ConvertTo-DockerSinceInstant $st2.SinceUtc) | Should -Be '2026-11-27T23:50:00.000Z'
            $st2.PendingBoot | Should -Not -Be $null
            $health.Served | Should -BeGreaterOrEqual 2
        }

        It '#1701 (vii) NAMED MUTANT "the life change is not carried": the second tick on a state WITHOUT PendingBoot closes the held window on door 1 alone - measured, watermark advanced (the CONTROL of the pin above: the failure review item 5 names)' {
            # The state a collector without the carry would have written after
            # tick 1: same fixture, same instance, same watermark - only the
            # carried change is absent. This is the closure that used to be
            # certified over the unread window.
            $fx = Initialize-FeBootFixture
            $health = Start-FeHealthListener -InstanceId 'new-instance-000000000000000000'
            $run = $null
            try {
                $ctl = '{"SinceUtc":"2026-11-27T23:50:00.000Z","Seen":[],"InstanceId":"new-instance-000000000000000000","History":[],"SliceMinutes":30}'
                [System.IO.File]::WriteAllText((Join-Path $script:FeHome 'failover-events-state.json'), $ctl, (New-Object System.Text.UTF8Encoding($false)))
                $run = Start-FeCollector -Tag '1701-boot-ctl' -HealthUrl $health.Url
                Wait-FeHealthServed -Health $health -Run $run
            } finally {
                $health.Listener.Stop()
            }
            $run.Process.ExitCode | Should -Be 0
            $out = Read-FeShared $run.Out
            $out | Should -Not -Match 'step docker-inspect'
            $out | Should -Match 'coherence=coherent'
            $st = Read-FeState
            $st.Last.Ok | Should -Be $true
            $st.Last.Coherence | Should -Be 'coherent'
            $st.Last.Closure | Should -Be 'closed-by-forward-read'
            $st.Last.InstanceChanged | Should -Be $false
            $st.Last.BootBoundaryUtc | Should -Be ''
            $st.Last.BootPending | Should -Be $false
            $st.Last.WatermarkReason | Should -Be 'window-start'
            (ConvertTo-DockerSinceInstant $st.SinceUtc) | Should -Be '2026-11-28T00:20:00.000Z'
            $st.PSObject.Properties['PendingBoot'] | Should -Be $null
        }

        It '#1701 (vii) the start of a life change that docker inspect REFUSED to read is never guessed: boot-unread, the change carried with an EMPTY start, and the next tick asks inspect again' {
            # A refused inspect costs the attribution, never a guess: the
            # tick cannot know where the new life began, so no closure that
            # rests on door 1 alone may stand (the last word, bootStartUnknown).
            # The carry keeps the start EMPTY - the next tick asks for it
            # ["pending boot: start not read yet"] instead of comparing
            # instances and reading `changed=false`.
            $fx = Initialize-FeBootFixture
            Write-FeShimLines 'inspect_refused.flag' @('x')
            $health = Start-FeHealthListener -InstanceId 'new-instance-000000000000000000'
            $run1 = $null
            $run2 = $null
            try {
                $run1 = Start-FeCollector -Tag '1701-boot-noread-1' -HealthUrl $health.Url
                Wait-FeHealthServed -Health $health -Run $run1
                $run1.Process.ExitCode | Should -Be 1
                $out1 = Read-FeShared $run1.Out
                $out1 | Should -Match 'step docker-inspect t=\d+\.\ds timeout=\d+s \(instance changed\)'
                $out1 | Should -Match 'coherence=boot-unread'
                $st1 = Read-FeState
                $st1.Last.Ok | Should -Be $false
                $st1.Last.Coherence | Should -Be 'boot-unread'
                $st1.Last.CoherenceReason | Should -Match 'the container start was not read'
                $st1.Last.Closure | Should -Be ''
                $st1.Last.InstanceChanged | Should -Be $true
                $st1.Last.StartedAtUtc | Should -Be ''
                $st1.Last.BootBoundaryUtc | Should -Be ''
                $st1.Last.BootStartUnknown | Should -Be $true
                $st1.Last.BootPending | Should -Be $true
                $st1.Last.Door1StopUtc | Should -Be $fx.L1.Split(' ')[0]
                $st1.Last.WatermarkReason | Should -Be 'held-boot-unread'
                (ConvertTo-DockerSinceInstant $st1.SinceUtc) | Should -Be '2026-11-27T23:50:00.000Z'
                $st1.PendingBoot | Should -Not -Be $null
                $st1.PendingBoot.StartedAtUtc | Should -Be ''

                # tick 2: inspect answers again - the tick ASKS for the start
                Write-FeShimLines 'inspect_refused.flag' @()
                $run2 = Start-FeCollector -Tag '1701-boot-noread-2' -HealthUrl $health.Url
                Wait-FeHealthServed -Health $health -Run $run2
            } finally {
                $health.Listener.Stop()
            }
            $run2.Process.ExitCode | Should -Be 1
            $out2 = Read-FeShared $run2.Out
            $out2 | Should -Match 'step docker-inspect t=\d+\.\ds timeout=\d+s \(pending boot: start not read yet\)'
            $out2 | Should -Match 'coherence=boot-unread'
            $st2 = Read-FeState
            $st2.Last.Ok | Should -Be $false
            $st2.Last.Coherence | Should -Be 'boot-unread'
            $st2.Last.InstanceChanged | Should -Be $false
            $st2.Last.StartedAtUtc | Should -Be ''
            (ConvertTo-DockerSinceInstant $st2.Last.BootBoundaryUtc) | Should -Be '2026-11-28T00:00:00.000Z'
            $st2.Last.BootStartUnknown | Should -Be $false
            $st2.Last.BootPending | Should -Be $true
            $st2.Last.WatermarkReason | Should -Be 'held-boot-unread'
            (ConvertTo-DockerSinceInstant $st2.SinceUtc) | Should -Be '2026-11-27T23:50:00.000Z'
            (ConvertTo-DockerSinceInstant $st2.PendingBoot.StartedAtUtc) | Should -Be '2026-11-28T00:00:00.000Z'
        }

        It '#1701 (vii) NAMED MUTANT "a carried life change forbids every closure": once door 2 SPANS the window and its slice read holds exactly the window lines, the window is measured and the carry is DROPPED' {
            # Door 2's proof stands on its own: the newest-K set reaches back
            # at-or-before --since, its slice read holds the window line for
            # line, and no line of it at-or-after the new life's start is a
            # [Failover] one - that start printed none (initFailover prints
            # the banner only when a cascade, an arm or a wall exists). A
            # carry that outlived the window it was seen in would hold such a
            # seat's watermark for good.
            $fx = Initialize-FeBootFixture
            $health = Start-FeHealthListener -InstanceId 'new-instance-000000000000000000'
            $run1 = $null
            $run2 = $null
            try {
                # tick 1: boot-unread, the change is carried
                $run1 = Start-FeCollector -Tag '1701-boot-span-1' -HealthUrl $health.Url
                Wait-FeHealthServed -Health $health -Run $run1
                $run1.Process.ExitCode | Should -Be 1
                # door 2 now reaches back THROUGH the whole window [23:40],
                # and its slice read answers the window's own line (the shim's
                # healthy default: no slice file)
                Write-FeShimLines 'depth_out.txt' @($fx.W0)
                Write-FeShimLines 'slice_out.txt' @()
                # tick 2: the same instance, the carried change still in the state
                $run2 = Start-FeCollector -Tag '1701-boot-span-2' -HealthUrl $health.Url
                Wait-FeHealthServed -Health $health -Run $run2
            } finally {
                $health.Listener.Stop()
            }
            $run2.Process.ExitCode | Should -Be 0
            $out2 = Read-FeShared $run2.Out
            $out2 | Should -Not -Match 'step docker-inspect'
            $out2 | Should -Not -Match 'step docker-logs-since-after'
            $out2 | Should -Match ('\[failover-events\] ok since=2026-11-27T23:50:00\.000Z\(\S+\) .*coherence=coherent -> next=2026-11-28T00:20:00\.000Z')
            $st = Read-FeState
            @($st.History).Count | Should -Be 2
            $st.History[1].Coherence | Should -Be 'boot-unread'
            $st.History[1].BootPending | Should -Be $true
            $st.Last.Ok | Should -Be $true
            $st.Last.Coherence | Should -Be 'coherent'
            $st.Last.Closure | Should -Be 'closed-by-tail-span-read'
            $st.Last.SpanDepth | Should -Be 100
            $st.Last.TailDepth | Should -Be 100
            $st.Last.Door2Depth | Should -Be 100
            $st.Last.Door2StartUtc | Should -Be $fx.W0.Split(' ')[0]
            $st.Last.CrossReadLines | Should -Be 0
            $st.Last.InstanceChanged | Should -Be $false
            (ConvertTo-DockerSinceInstant $st.Last.BootBoundaryUtc) | Should -Be '2026-11-28T00:00:00.000Z'
            $st.Last.BootPending | Should -Be $false
            $st.Last.WatermarkReason | Should -Be 'window-start'
            (ConvertTo-DockerSinceInstant $st.SinceUtc) | Should -Be '2026-11-28T00:20:00.000Z'
            $st.PSObject.Properties['PendingBoot'] | Should -Be $null
            (Test-Path -LiteralPath (Join-Path $script:FeHome 'failover-events.log')) | Should -Be $false
        }

        It '#1771 N8 a tick whose /health probe RAN AND FAILED keeps the remembered instance: the next tick, served a new id, reads the change and asks inspect for its start - boot-unread, watermark held' {
            # Measured po-2024, 16/12 (host reboot 11:28:31Z, the collector's
            # own state history): the 11:30:02Z tick could not reach the
            # docker API, /health answered nothing, and the state was written
            # with InstanceId = ''. The 11:45:02Z tick then compared the new
            # id with that empty string - InstanceChanged = false - and no
            # later tick flagged the change either: no StartedAt read, no
            # #782 split, no criterion-vii judgement. The budget-SKIPPED
            # probe already kept the previous id (the #422 failure shape);
            # the FAILED probe did not. A probe that answered nothing is not
            # an observation.
            $fx = Initialize-FeBootFixture
            $health = $null
            $run2 = $null
            try {
                # ---- tick 1: nobody serves /health (the dead port) and docker
                # refuses the tail probe: the window is NOT MEASURED.
                Write-FeShimLines 'tail_out.txt' @()
                [System.IO.File]::WriteAllText((Join-Path $script:FeShimDir 'tail_exit.txt'), '1')
                [System.IO.File]::WriteAllText((Join-Path $script:FeShimDir 'tail_err.txt'), 'Error response from daemon: probe refused')
                $run1 = Start-FeCollector -Tag '1771-n8-1'
                $run1.Process.WaitForExit(90000) | Should -Be $true
                $out1 = Read-FeShared $run1.Out
                $out1 | Should -Match 'step health t=\d+\.\ds timeout=\d+s'
                $out1 | Should -Match 'coherence=untested'
                $st1 = Read-FeState
                $st1.Last.Ok | Should -Be $false
                $st1.Last.Coherence | Should -Be 'untested'
                $st1.WatermarkReason | Should -Be 'held-not-measured'
                # the RECORD says what the probe read: nothing
                $st1.Last.InstanceId | Should -Be ''
                $st1.Last.InstanceChanged | Should -Be $false
                $st1.Last.StartedAtUtc | Should -Be ''
                $st1.Last.BootPending | Should -Be $false
                # the STATE keeps the id it remembered
                $st1.InstanceId | Should -Be 'previous-instance-000000000000000000'
                $st1.PSObject.Properties['PendingBoot'] | Should -Be $null

                # ---- tick 2: /health answers a NEW id
                Write-FeShimLines 'tail_out.txt' @($fx.N)
                Write-FeShimLines 'tail_exit.txt' @()
                Write-FeShimLines 'tail_err.txt' @()
                $health = Start-FeHealthListener -InstanceId 'new-instance-000000000000000000'
                $run2 = Start-FeCollector -Tag '1771-n8-2' -HealthUrl $health.Url
                Wait-FeHealthServed -Health $health -Run $run2
            } finally {
                if ($null -ne $health) { $health.Listener.Stop() }
            }
            $run2.Process.ExitCode | Should -Be 1
            $out2 = Read-FeShared $run2.Out
            $out2 | Should -Match 'step docker-inspect t=\d+\.\ds timeout=\d+s \(instance changed\)'
            $out2 | Should -Match 'coherence=boot-unread'
            $out2 | Should -Not -Match '\[failover-events\] ok '
            $st2 = Read-FeState
            @($st2.History).Count | Should -Be 2
            $st2.History[1].Coherence | Should -Be 'untested'
            $st2.Last.Ok | Should -Be $false
            $st2.Last.Coherence | Should -Be 'boot-unread'
            $st2.Last.Closure | Should -Be ''
            $st2.Last.InstanceChanged | Should -Be $true
            (ConvertTo-DockerSinceInstant $st2.Last.StartedAtUtc) | Should -Be '2026-11-28T00:00:00.000Z'
            (ConvertTo-DockerSinceInstant $st2.Last.BootBoundaryUtc) | Should -Be '2026-11-28T00:00:00.000Z'
            $st2.Last.BootPending | Should -Be $true
            $st2.Last.WatermarkReason | Should -Be 'held-boot-unread'
            (ConvertTo-DockerSinceInstant $st2.SinceUtc) | Should -Be '2026-11-27T23:50:00.000Z'
            $st2.InstanceId | Should -Be 'new-instance-000000000000000000'
            $st2.PendingBoot | Should -Not -Be $null
            $st2.PendingBoot.InstanceId | Should -Be 'new-instance-000000000000000000'
            $health.Served | Should -BeGreaterOrEqual 1
            (Test-Path -LiteralPath (Join-Path $script:FeHome 'failover-events.log')) | Should -Be $false
        }

        It '#1771 N3 a life change first seen by a window that closes BEFORE its start stays PENDING: the two backlog windows ahead of it close measured, and the third - the one that holds the start, whose banner no reading shows - is judged boot-unread, never closed on door 1 alone' {
            # ai-01's second review of #1746, thread 4 (established there by
            # reading; executed here on the suite's shim): the boot boundary
            # was set only for a start INSIDE the window read, and PendingBoot
            # written only for a NOT MEASURED tick. A change seen by a tick
            # whose window ends before the start - a backlog, or the seconds
            # between a window's close and its /health call - was consumed:
            # the state took the new id, and the later ticks, the ones whose
            # window holds the boot, read instanceChanged = false with
            # nothing pending.
            $fx = Initialize-FeBootAheadFixture -Door1 @()
            $health = $null
            $run3 = $null
            try {
                $health = Start-FeHealthListener -InstanceId 'new-instance-000000000000000000'
                # ---- tick 1: [23:20, 23:50) - the change is SEEN; its start
                # (00:40) lies AHEAD of the window
                Write-FeShimLines 'since_out.txt' @($fx.A)
                $run1 = Start-FeCollector -Tag '1771-n3-1' -HealthUrl $health.Url
                Wait-FeHealthServed -Health $health -Run $run1
                # ---- tick 2: [23:50, 00:20) - still ahead of the start
                Write-FeShimLines 'since_out.txt' @($fx.B)
                $run2 = Start-FeCollector -Tag '1771-n3-2' -HealthUrl $health.Url
                Wait-FeHealthServed -Health $health -Run $run2
                # ---- tick 3: [00:20, 00:50) - the window HOLDS the start,
                # and the time filter serves nothing of it
                Write-FeShimLines 'since_out.txt' @()
                $run3 = Start-FeCollector -Tag '1771-n3-3' -HealthUrl $health.Url
                Wait-FeHealthServed -Health $health -Run $run3
            } finally {
                if ($null -ne $health) { $health.Listener.Stop() }
            }
            # THE THIRD TICK JUDGES THE BOOT
            $run3.Process.ExitCode | Should -Be 1 -Because 'the window that holds the start must not close while no reading shows the new life beginning'
            $out3 = Read-FeShared $run3.Out
            $out3 | Should -Not -Match 'step docker-inspect'
            $out3 | Should -Match 'coherence=boot-unread'
            $out3 | Should -Not -Match '\[failover-events\] ok '
            $st = Read-FeState
            @($st.History).Count | Should -Be 3
            $st.Last.Ok | Should -Be $false
            $st.Last.Coherence | Should -Be 'boot-unread'
            $st.Last.Closure | Should -Be ''
            $st.Last.InstanceChanged | Should -Be $false
            $st.Last.StartedAtUtc | Should -Be ''
            (ConvertTo-DockerSinceInstant $st.Last.BootBoundaryUtc) | Should -Be '2026-11-28T00:40:00.000Z'
            $st.Last.BootStartUnknown | Should -Be $false
            $st.Last.BootPending | Should -Be $true
            $st.Last.WatermarkReason | Should -Be 'held-boot-unread'
            (ConvertTo-DockerSinceInstant $st.SinceUtc) | Should -Be '2026-11-28T00:20:00.000Z'
            # the two windows ahead of the start closed measured, and each
            # handed the change on
            $t1 = $st.History[2]
            $t1.Ok | Should -Be $true
            $t1.Closure | Should -Be 'closed-by-forward-read'
            $t1.InstanceChanged | Should -Be $true
            (ConvertTo-DockerSinceInstant $t1.StartedAtUtc) | Should -Be '2026-11-28T00:40:00.000Z'
            $t1.BootBoundaryUtc | Should -Be ''
            $t1.BootPending | Should -Be $true
            (ConvertTo-DockerSinceInstant $t1.UntilUtc) | Should -Be '2026-11-27T23:50:00.000Z'
            $t2 = $st.History[1]
            $t2.Ok | Should -Be $true
            $t2.Closure | Should -Be 'closed-by-forward-read'
            $t2.InstanceChanged | Should -Be $false
            $t2.StartedAtUtc | Should -Be ''
            $t2.BootBoundaryUtc | Should -Be ''
            $t2.BootPending | Should -Be $true
            (ConvertTo-DockerSinceInstant $t2.UntilUtc) | Should -Be '2026-11-28T00:20:00.000Z'
            $st.InstanceId | Should -Be 'new-instance-000000000000000000'
            $st.PendingBoot | Should -Not -Be $null
            $st.PendingBoot.InstanceId | Should -Be 'new-instance-000000000000000000'
            (ConvertTo-DockerSinceInstant $st.PendingBoot.StartedAtUtc) | Should -Be '2026-11-28T00:40:00.000Z'
            $health.Served | Should -BeGreaterOrEqual 3
            (Test-Path -LiteralPath (Join-Path $script:FeHome 'failover-events.log')) | Should -Be $false
        }

        It '#1701 (iv) NAMED MUTANT "the reach takes a regressing rung": a reach probe whose oldest line is NEWER than the reach so far is REJECTED - reported in DegenerateDepths and ReachRejectedDepth, never used, and nothing deeper is asked (review 15/12, blocking item 4)' {
            # Measured ai-01: above K about 370000 the tail path answers from
            # the live file ONLY - a deeper read that reaches LESS far back.
            # A one-rung ladder (-TailDepths 100) leaves the reach walk to
            # -ReachDepths: 100000 reaches further back than the ladder and
            # is trusted; 1000000 answers a NEWER oldest line - rejected,
            # named, walk ends (10000000 is never asked). Under the mutant
            # the reach start would be the rejected line: door 2 would reach
            # INTO the forward read's bracket, its cross-read of that bracket
            # (which holds a line the forward read lacks) would run at depth
            # 1000000 and turn the verdict into doors-disagree.
            $inv = [System.Globalization.CultureInfo]::InvariantCulture
            $styles = [System.Globalization.DateTimeStyles]::AssumeUniversal -bor [System.Globalization.DateTimeStyles]::AdjustToUniversal
            $fmt = 'yyyy-MM-ddTHH:mm:ss.fffZ'
            $now = Initialize-FeBacklogFixture -BacklogMinutes (20 * 24 * 60) -SliceLines @()
            $sinceText = $now.AddMinutes(-1 * 20 * 24 * 60).ToString($fmt, $inv)
            $since = [datetime]::Parse($sinceText, $inv, $styles)
            $until = $since.AddMinutes(30)
            $rung = $until.AddHours(2)
            $trusted = $since.AddDays(-2)
            $rejected = $until.AddMinutes(45)
            $x = $since.AddMinutes(-30)
            # Y lies INSIDE the first forward read's own bounds (the window
            # widened by one hour on each side), and BEYOND the rejected line
            # $hole: the one line the cross-read at the rejected depth holds
            # and the forward read lacks
            $y = $until.AddMinutes(50)
            $hole = $until.AddMinutes(47)
            # the ladder's only rung does not reach the close (the whole log
            # starts before it: the ladder is exhausted, door 2's reach is
            # what the reach walk measures)
            Write-FeShimLines 'depth_100_out.txt' @((Get-FeStamp $rung) + ' [Request] rung')
            Write-FeShimLines 'whole_out.txt' @((Get-FeStamp ($since.AddHours(-1))) + ' [Request] oldest')
            Write-FeShimLines 'depth_100000_out.txt' @((Get-FeStamp $trusted) + ' [Request] reach')
            Write-FeShimLines 'depth_1000000_out.txt' @((Get-FeStamp $rejected) + ' [Request] regressed')
            Write-FeShimLines 'after_out.txt' @(
                ((Get-FeStamp $x) + ' [Request] before'),
                ((Get-FeStamp $y) + ' [Request] after')
            )
            # door 2's cross-read of the bracket: nothing new at the trusted
            # depth, one extra line at the rejected one
            Write-FeShimLines 'cross_out.txt' @(
                ((Get-FeStamp $x) + ' [Request] before'),
                ((Get-FeStamp $y) + ' [Request] after')
            )
            Write-FeShimLines 'cross_1000000_out.txt' @(
                ((Get-FeStamp $x) + ' [Request] before'),
                ((Get-FeStamp $hole) + ' [Failover] configured=4 auto=on'),
                ((Get-FeStamp $y) + ' [Request] after')
            )
            [System.IO.File]::WriteAllText((Join-Path $script:FeShimDir 'cross_argv.txt'), '')
            $run = Start-FeCollector -Tag '1701-reach-regressed' -TailDepths '100'
            $run.Process.WaitForExit(90000) | Should -Be $true
            $run.Process.ExitCode | Should -Be 0
            $out = Read-FeShared $run.Out
            $out | Should -Match 'step docker-logs-tail-reach t=\d+\.\ds timeout=\d+s depth=100000'
            $out | Should -Match ('step docker-logs-tail-reach t=\d+\.\ds depth=1000000 regressed: its oldest line {0} is NEWER than the reach {1} - rejected' -f [regex]::Escape((Get-FeStamp $rejected)), [regex]::Escape((Get-FeStamp $trusted)))
            $out | Should -Not -Match 'depth=10000000'
            $out | Should -Match 'step docker-logs-tail-cross t=\d+\.\ds timeout=\d+s depth=100000 since='
            $out | Should -Match '\[failover-events\] ok since=\S+\(\S+\) .*coherence=coherent-silent -> next='
            $st = Read-FeState
            $st.Last.Ok | Should -Be $true
            $st.Last.Coherence | Should -Be 'coherent-silent'
            $st.Last.Closure | Should -Be 'closed-by-forward-read'
            $st.Last.Door2StartUtc | Should -Be (Get-FeStamp $trusted)
            $st.Last.Door2Depth | Should -Be 100000
            $st.Last.ReachRejectedDepth | Should -Be 1000000
            (@($st.Last.DegenerateDepths) -join ',') | Should -Be '1000000'
            $st.Last.CrossReadLines | Should -Be 2
            $st.Last.WatermarkReason | Should -Be 'window-start'
            (ConvertTo-DockerSinceInstant $st.SinceUtc) | Should -Be (ConvertTo-DockerSinceInstant $until.ToString($fmt, $inv))
            # the cross-read ran at the TRUSTED depth only
            $crossArgv = @((Read-FeShared (Join-Path $script:FeShimDir 'cross_argv.txt')) -split "`r?`n" | Where-Object { $_ })
            $crossArgv.Count | Should -Be 1
            $crossArgv[0] | Should -Be ('logs claudish-proxy --tail 100000 --until {0} --since {1} --timestamps' -f (Get-FeStamp $y), (Get-FeStamp $x))
        }

        It '#1701 (i) a reach probe that answers NOTHING ends the reach walk: reported as degenerate, the reach stays the trusted rung before it, and no deeper probe is asked' {
            # The silent rung shape of the reach walk: a probe with no line
            # (docker exit 0) covers nothing. It is named in DegenerateDepths
            # and ends the walk - the reach is what the rungs before it saw,
            # never a guess from a deeper read.
            $inv = [System.Globalization.CultureInfo]::InvariantCulture
            $styles = [System.Globalization.DateTimeStyles]::AssumeUniversal -bor [System.Globalization.DateTimeStyles]::AdjustToUniversal
            $fmt = 'yyyy-MM-ddTHH:mm:ss.fffZ'
            $now = Initialize-FeBacklogFixture -BacklogMinutes (20 * 24 * 60) -SliceLines @()
            $sinceText = $now.AddMinutes(-1 * 20 * 24 * 60).ToString($fmt, $inv)
            $since = [datetime]::Parse($sinceText, $inv, $styles)
            $until = $since.AddMinutes(30)
            # the trusted rung's oldest line IS the forward read's own line
            # at-or-after --until: no door-2 read reaches inside the bracket
            $rung = $until.AddMinutes(50)
            $x = $since.AddMinutes(-30)
            $y = $until.AddMinutes(50)
            Write-FeShimLines 'depth_100_out.txt' @((Get-FeStamp $rung) + ' [Request] rung')
            Write-FeShimLines 'whole_out.txt' @((Get-FeStamp ($since.AddHours(-1))) + ' [Request] oldest')
            # depth_100000_out.txt ABSENT: the probe prints nothing, exit 0
            Write-FeShimLines 'after_out.txt' @(
                ((Get-FeStamp $x) + ' [Request] before'),
                ((Get-FeStamp $y) + ' [Request] after')
            )
            $run = Start-FeCollector -Tag '1701-reach-silent' -TailDepths '100'
            $run.Process.WaitForExit(90000) | Should -Be $true
            $run.Process.ExitCode | Should -Be 0
            $out = Read-FeShared $run.Out
            $out | Should -Match 'step docker-logs-tail-reach t=\d+\.\ds timeout=\d+s depth=100000'
            $out | Should -Match 'step docker-logs-tail-reach t=\d+\.\ds depth=100000 answered nothing: the reach is what the rungs before it saw'
            $out | Should -Not -Match 'depth=1000000'
            $st = Read-FeState
            $st.Last.Ok | Should -Be $true
            $st.Last.Coherence | Should -Be 'coherent-silent'
            $st.Last.Closure | Should -Be 'closed-by-forward-read'
            $st.Last.Door2StartUtc | Should -Be (Get-FeStamp $rung)
            $st.Last.Door2Depth | Should -Be 100
            $st.Last.ReachRejectedDepth | Should -Be 0
            (@($st.Last.DegenerateDepths) -join ',') | Should -Be '100000'
            $st.Last.CrossReadLines | Should -Be 0
            $st.Last.WatermarkReason | Should -Be 'window-start'
            (ConvertTo-DockerSinceInstant $st.SinceUtc) | Should -Be (ConvertTo-DockerSinceInstant $until.ToString($fmt, $inv))
        }


        It '#1701 (B1) NAMED SHAPE "the ai-01 two-file log, empty window": the ladder takes the live file first line for the reach while a shallower depth reaches the after-hole region => the reach is re-measured between the two answering rungs, the cross-read holds the hidden line, doors-disagree, watermark held' {
            # Review 16/12, blocking B1. Measured ai-01: `--tail K` answers
            # the live file plus the after-hole region up to K about 370000,
            # and the live file ONLY above it (76862 lines). Rungs 100 and
            # 10000 sit inside the live file; rung 100000000 answers the live
            # file alone. Its first line is OLDER than rung 10000's, so the
            # ladder's degeneracy test names nothing, every -ReachDepths
            # entry lies at or below the top rung, and the reach took the
            # live file's first line - which is also the forward read's
            # after-line Y. Rule 7 then closed the window as a silence while
            # the after-hole region's [Failover] line lay inside it.
            # The search asks between rung 10000 and rung 100000000: every
            # midpoint above the ceiling answers the reach's own line, the
            # ninth (205292) answers OLDER - the top rung answers from a
            # smaller set - and its double (410584) is back to the live file:
            # rejected, the reach stays at 205292.
            $inv = [System.Globalization.CultureInfo]::InvariantCulture
            $styles = [System.Globalization.DateTimeStyles]::AssumeUniversal -bor [System.Globalization.DateTimeStyles]::AdjustToUniversal
            $fmt = 'yyyy-MM-ddTHH:mm:ss.fffZ'
            $now = Initialize-FeBacklogFixture -BacklogMinutes (20 * 24 * 60) -SliceLines @()
            $sinceText = $now.AddMinutes(-1 * 20 * 24 * 60).ToString($fmt, $inv)
            $since = [datetime]::Parse($sinceText, $inv, $styles)
            $until = $since.AddMinutes(30)
            $live = $until.AddHours(3)
            $x = $since.AddMinutes(-30)
            $old = $since.AddHours(-2)
            $hole = $until.AddMinutes(10)
            Write-FeShimLines 'depth_100_out.txt' @((Get-FeStamp ($until.AddHours(6))) + ' [Request] live')
            Write-FeShimLines 'depth_10000_out.txt' @((Get-FeStamp ($until.AddHours(5))) + ' [Request] live')
            Write-FeShimLines 'depth_100000000_out.txt' @((Get-FeStamp $live) + ' [Request] live-first')
            Write-FeShimLines 'depth_island.txt' @('76862 370000')
            Write-FeShimLines 'depth_island_out.txt' @((Get-FeStamp $old) + ' [Request] after-hole')
            Write-FeShimLines 'depth_island_above_out.txt' @((Get-FeStamp $live) + ' [Request] live-first')
            Write-FeShimLines 'whole_out.txt' @((Get-FeStamp ($since.AddHours(-24))) + ' [Request] oldest')
            Write-FeShimLines 'after_out.txt' @(
                ((Get-FeStamp $x) + ' [Request] before'),
                ((Get-FeStamp $live) + ' [Request] after')
            )
            Write-FeShimLines 'cross_island_out.txt' @((Get-FeStamp $hole) + ' [Failover] configured=4 auto=on')
            foreach ($rec in @('after_argv.txt', 'before_argv.txt', 'cross_argv.txt')) {
                [System.IO.File]::WriteAllText((Join-Path $script:FeShimDir $rec), '')
            }
            $run = Start-FeCollector -Tag '1701-b1-two-files'
            $run.Process.WaitForExit(90000) | Should -Be $true
            $run.Process.ExitCode | Should -Be 1
            $out = Read-FeShared $run.Out
            $out | Should -Match 'step docker-logs-tail-regress t=\d+\.\ds timeout=\d+s depth=50005000 phase=bisect probe=1/40 band=10000..100000000'
            $out | Should -Match ('step docker-logs-tail-regress t=\d+\.\ds timeout=\d+s depth=205292 phase=bisect probe=9/40 band=10000..100000000 oldest={0}' -f [regex]::Escape((Get-FeStamp $old)))
            $out | Should -Match ('step docker-logs-tail-regress t=\d+\.\ds timeout=\d+s depth=410584 phase=climb probe=10/40 band=10000..100000000 oldest={0}' -f [regex]::Escape((Get-FeStamp $live)))
            $out | Should -Match 'step docker-logs-tail-regress t=\d+\.\ds result=island reach=205292 probes=10'
            ([regex]::Matches($out, 'step docker-logs-tail-regress t=\d+\.\ds timeout')).Count | Should -Be 10
            # every -ReachDepths entry lies at or below the ladder's top rung: that walk is still not asked
            $out | Should -Not -Match 'step docker-logs-tail-reach'
            $out | Should -Match ('step docker-logs-tail-cross t=\d+\.\ds timeout=\d+s depth=205292 since={0} until={1}' -f [regex]::Escape((Get-FeStamp $x)), [regex]::Escape((Get-FeStamp $live)))
            $out | Should -Match 'coherence=doors-disagree'
            $out | Should -Match 'holds 1 line\(s\) the forward read lacks'
            $out | Should -Not -Match '\[failover-events\] ok '
            $out | Should -Match ('doors: coherence=doors-disagree door1-stop={0} door2-reach-start={1} door2-depth=205292 degenerate=100000000,410584 cross-lines=1 span-depth=0 closure= ' -f [regex]::Escape((Get-FeStamp $x)), [regex]::Escape((Get-FeStamp $old)))
            $st = Read-FeState
            $st.Last.Ok | Should -Be $false
            $st.Last.Coherence | Should -Be 'doors-disagree'
            $st.Last.Closure | Should -Be ''
            $st.Last.WatermarkReason | Should -Be 'held-doors-disagree'
            $st.Last.Door1StopUtc | Should -Be (Get-FeStamp $x)
            $st.Last.Door2StartUtc | Should -Be (Get-FeStamp $old)
            $st.Last.Door2Depth | Should -Be 205292
            $st.Last.ReachRejectedDepth | Should -Be 100000000
            (@($st.Last.DegenerateDepths) -join ',') | Should -Be '100000000,410584'
            $st.Last.ReachFitProbes | Should -Be 10
            $st.Last.ReachFitStop | Should -Be 'island'
            $st.Last.CrossReadLines | Should -Be 1
            (ConvertTo-DockerSinceInstant $st.SinceUtc) | Should -Be (ConvertTo-DockerSinceInstant $sinceText)
            (Test-Path -LiteralPath (Join-Path $script:FeHome 'failover-events.log')) | Should -Be $false
            # the cross-read ran ONCE, at the re-measured reach
            $crossArgv = @((Read-FeShared (Join-Path $script:FeShimDir 'cross_argv.txt')) -split "`r?`n" | Where-Object { $_ })
            $crossArgv.Count | Should -Be 1
            $crossArgv[0] | Should -Be ('logs claudish-proxy --tail 205292 --until {0} --since {1} --timestamps' -f (Get-FeStamp $live), (Get-FeStamp $x))
        }

        It '#1701 (B1) the same two-file log behind a window the time filter serves a PREFIX of: 2 lines seen, none a [Failover] line, the hidden one in the after-hole region => doors-disagree, watermark held' {
            # Review 16/12, blocking B1, second measured shape: ai-01 P5.
            # The window read holds two lines from before the hole, no rung's
            # slice read holds them (their newest-K sets start after the
            # window), the whole-log probe does not make the top rung span,
            # and the same search re-measures the reach.
            $inv = [System.Globalization.CultureInfo]::InvariantCulture
            $styles = [System.Globalization.DateTimeStyles]::AssumeUniversal -bor [System.Globalization.DateTimeStyles]::AdjustToUniversal
            $fmt = 'yyyy-MM-ddTHH:mm:ss.fffZ'
            $now = Initialize-FeBacklogFixture -BacklogMinutes (20 * 24 * 60) -SliceLines @()
            $sinceText = $now.AddMinutes(-1 * 20 * 24 * 60).ToString($fmt, $inv)
            $since = [datetime]::Parse($sinceText, $inv, $styles)
            $until = $since.AddMinutes(30)
            $live = $until.AddHours(3)
            $x = $since.AddMinutes(-30)
            $old = $since.AddHours(-2)
            $hole = $until.AddMinutes(10)
            Write-FeShimLines 'since_out.txt' @(
                ((Get-FeStamp ($since.AddMinutes(5))) + ' [Request] pid=1 reqN=3 model=x'),
                ((Get-FeStamp ($since.AddMinutes(7))) + ' [Request] pid=1 reqN=4 model=x')
            )
            # every rung's slice read holds nothing: their sets start after the window
            [System.IO.File]::WriteAllText((Join-Path $script:FeShimDir 'slice_out.txt'), '')
            Write-FeShimLines 'depth_100_out.txt' @((Get-FeStamp ($until.AddHours(6))) + ' [Request] live')
            Write-FeShimLines 'depth_10000_out.txt' @((Get-FeStamp ($until.AddHours(5))) + ' [Request] live')
            Write-FeShimLines 'depth_100000000_out.txt' @((Get-FeStamp $live) + ' [Request] live-first')
            Write-FeShimLines 'depth_island.txt' @('76862 370000')
            Write-FeShimLines 'depth_island_out.txt' @((Get-FeStamp $old) + ' [Request] after-hole')
            Write-FeShimLines 'depth_island_above_out.txt' @((Get-FeStamp $live) + ' [Request] live-first')
            Write-FeShimLines 'whole_out.txt' @((Get-FeStamp ($since.AddHours(-24))) + ' [Request] oldest')
            # the forward read serves the window's two lines as a PREFIX (it
            # holds them line for line - the window read is not short) and
            # then its next line at-or-after --until: the reach's own line.
            Write-FeShimLines 'after_out.txt' @(
                ((Get-FeStamp $x) + ' [Request] before'),
                ((Get-FeStamp ($since.AddMinutes(5))) + ' [Request] pid=1 reqN=3 model=x'),
                ((Get-FeStamp ($since.AddMinutes(7))) + ' [Request] pid=1 reqN=4 model=x'),
                ((Get-FeStamp $live) + ' [Request] after')
            )
            Write-FeShimLines 'cross_island_out.txt' @((Get-FeStamp $hole) + ' [Failover] configured=4 auto=on')
            foreach ($rec in @('after_argv.txt', 'before_argv.txt', 'cross_argv.txt')) {
                [System.IO.File]::WriteAllText((Join-Path $script:FeShimDir $rec), '')
            }
            $run = Start-FeCollector -Tag '1701-b1-two-files-prefix'
            $run.Process.WaitForExit(90000) | Should -Be $true
            $run.Process.ExitCode | Should -Be 1
            $out = Read-FeShared $run.Out
            $out | Should -Match 'step docker-logs-tail-regress t=\d+\.\ds result=island reach=205292 probes=10'
            $out | Should -Match ('step docker-logs-tail-cross t=\d+\.\ds timeout=\d+s depth=205292 since=')
            $out | Should -Match 'coherence=doors-disagree'
            $out | Should -Not -Match '\[failover-events\] ok '
            $st = Read-FeState
            $st.Last.Ok | Should -Be $false
            $st.Last.Coherence | Should -Be 'doors-disagree'
            $st.Last.Closure | Should -Be ''
            $st.Last.LinesSeen | Should -Be 2
            $st.Last.FailoverLines | Should -Be 0
            $st.Last.WatermarkReason | Should -Be 'held-doors-disagree'
            $st.Last.Door2Depth | Should -Be 205292
            $st.Last.ReachFitStop | Should -Be 'island'
            (ConvertTo-DockerSinceInstant $st.SinceUtc) | Should -Be (ConvertTo-DockerSinceInstant $sinceText)
            (Test-Path -LiteralPath (Join-Path $script:FeHome 'failover-events.log')) | Should -Be $false
        }

        It '#1701 (B1) NAMED MUTANT "the search is not asked" (-ReachFitMaxProbes 0): the same two-file log closes by the forward read again - the closure B1 forbids, on demand only' {
            # The kill switch gives back the pre-B1 behaviour: no probe, the
            # reach is the top rung's word, rule 7 closes, the watermark moves
            # over the after-hole region. Pinned so that the switch is a
            # measured choice, never a silent default.
            $inv = [System.Globalization.CultureInfo]::InvariantCulture
            $styles = [System.Globalization.DateTimeStyles]::AssumeUniversal -bor [System.Globalization.DateTimeStyles]::AdjustToUniversal
            $fmt = 'yyyy-MM-ddTHH:mm:ss.fffZ'
            $now = Initialize-FeBacklogFixture -BacklogMinutes (20 * 24 * 60) -SliceLines @()
            $sinceText = $now.AddMinutes(-1 * 20 * 24 * 60).ToString($fmt, $inv)
            $since = [datetime]::Parse($sinceText, $inv, $styles)
            $until = $since.AddMinutes(30)
            $live = $until.AddHours(3)
            $x = $since.AddMinutes(-30)
            $old = $since.AddHours(-2)
            Write-FeShimLines 'depth_100_out.txt' @((Get-FeStamp ($until.AddHours(6))) + ' [Request] live')
            Write-FeShimLines 'depth_10000_out.txt' @((Get-FeStamp ($until.AddHours(5))) + ' [Request] live')
            Write-FeShimLines 'depth_100000000_out.txt' @((Get-FeStamp $live) + ' [Request] live-first')
            Write-FeShimLines 'depth_island.txt' @('76862 370000')
            Write-FeShimLines 'depth_island_out.txt' @((Get-FeStamp $old) + ' [Request] after-hole')
            Write-FeShimLines 'depth_island_above_out.txt' @((Get-FeStamp $live) + ' [Request] live-first')
            Write-FeShimLines 'whole_out.txt' @((Get-FeStamp ($since.AddHours(-24))) + ' [Request] oldest')
            Write-FeShimLines 'after_out.txt' @(
                ((Get-FeStamp $x) + ' [Request] before'),
                ((Get-FeStamp $live) + ' [Request] after')
            )
            Write-FeShimLines 'cross_island_out.txt' @((Get-FeStamp ($until.AddMinutes(10))) + ' [Failover] configured=4 auto=on')
            foreach ($rec in @('after_argv.txt', 'before_argv.txt', 'cross_argv.txt')) {
                [System.IO.File]::WriteAllText((Join-Path $script:FeShimDir $rec), '')
            }
            $run = Start-FeCollector -Tag '1701-b1-off' -ReachFitMaxProbes 0
            $run.Process.WaitForExit(90000) | Should -Be $true
            $run.Process.ExitCode | Should -Be 0
            $out = Read-FeShared $run.Out
            $out | Should -Not -Match 'step docker-logs-tail-regress'
            $out | Should -Match '\[failover-events\] ok '
            $st = Read-FeState
            $st.Last.Ok | Should -Be $true
            $st.Last.Coherence | Should -Be 'coherent-silent'
            $st.Last.Closure | Should -Be 'closed-by-forward-read'
            $st.Last.Door2StartUtc | Should -Be (Get-FeStamp $live)
            $st.Last.Door2Depth | Should -Be 100000000
            $st.Last.ReachFitProbes | Should -Be 0
            $st.Last.ReachFitStop | Should -Be ''
            @($st.Last.DegenerateDepths).Count | Should -Be 0
            $st.WatermarkReason | Should -Be 'window-start'
            (ConvertTo-DockerSinceInstant $st.SinceUtc) | Should -Be (ConvertTo-DockerSinceInstant $until.ToString($fmt, $inv))
        }

        It '#1701 (B1) CONTROL "no shallower depth reaches further back": the search converges on the live file size, its confirm probes answer the reach own line, and the closure rule 7 makes stands - closed-by-forward-read, nothing degenerate' {
            # The counter-proof of the two pins above: the same ladder answers,
            # but above the live file (76862 lines) every depth answers the
            # reach's own line - the log keeps nothing the top rung lacks.
            # 26 bisection probes narrow 10000..100000000 to 76862..76863, 5
            # confirm probes look 1, 2, 4, 8 and 16 above it: all answer the
            # reach's own line. No truncation: the reach is NOT moved, the
            # closure and the watermark are those of the pin "(ii) an empty
            # window closed by ONE forward read".
            $inv = [System.Globalization.CultureInfo]::InvariantCulture
            $styles = [System.Globalization.DateTimeStyles]::AssumeUniversal -bor [System.Globalization.DateTimeStyles]::AdjustToUniversal
            $fmt = 'yyyy-MM-ddTHH:mm:ss.fffZ'
            $now = Initialize-FeBacklogFixture -BacklogMinutes (20 * 24 * 60) -SliceLines @()
            $sinceText = $now.AddMinutes(-1 * 20 * 24 * 60).ToString($fmt, $inv)
            $since = [datetime]::Parse($sinceText, $inv, $styles)
            $until = $since.AddMinutes(30)
            $live = $until.AddHours(3)
            $x = $since.AddMinutes(-30)
            $inside = $until.AddHours(5)
            Write-FeShimLines 'depth_out.txt' @((Get-FeStamp $inside) + ' [Request] live')
            Write-FeShimLines 'depth_100000000_out.txt' @((Get-FeStamp $live) + ' [Request] live-first')
            Write-FeShimLines 'depth_island.txt' @('76862 76862')
            Write-FeShimLines 'depth_island_above_out.txt' @((Get-FeStamp $live) + ' [Request] live-first')
            Write-FeShimLines 'whole_out.txt' @((Get-FeStamp ($since.AddHours(-24))) + ' [Request] oldest')
            Write-FeShimLines 'after_out.txt' @(
                ((Get-FeStamp $x) + ' [Request] before'),
                ((Get-FeStamp $live) + ' [Request] after')
            )
            foreach ($rec in @('after_argv.txt', 'before_argv.txt', 'cross_argv.txt')) {
                [System.IO.File]::WriteAllText((Join-Path $script:FeShimDir $rec), '')
            }
            $run = Start-FeCollector -Tag '1701-b1-control'
            $run.Process.WaitForExit(90000) | Should -Be $true
            $run.Process.ExitCode | Should -Be 0
            $out = Read-FeShared $run.Out
            $out | Should -Match 'step docker-logs-tail-regress t=\d+\.\ds timeout=\d+s depth=76863 phase=bisect probe=26/40 band=10000..100000000'
            $out | Should -Match 'step docker-logs-tail-regress t=\d+\.\ds timeout=\d+s depth=76879 phase=confirm probe=27/40 band=10000..100000000'
            $out | Should -Match 'step docker-logs-tail-regress t=\d+\.\ds timeout=\d+s depth=76864 phase=confirm probe=31/40 band=10000..100000000'
            $out | Should -Match 'step docker-logs-tail-regress t=\d+\.\ds result=no-island reach=0 probes=31'
            ([regex]::Matches($out, 'step docker-logs-tail-regress t=\d+\.\ds timeout')).Count | Should -Be 31
            $out | Should -Not -Match 'phase=climb'
            $out | Should -Not -Match 'step docker-logs-tail-cross'
            $out | Should -Match '\[failover-events\] ok '
            $st = Read-FeState
            $st.Last.Ok | Should -Be $true
            $st.Last.Coherence | Should -Be 'coherent-silent'
            $st.Last.Closure | Should -Be 'closed-by-forward-read'
            $st.Last.Door2StartUtc | Should -Be (Get-FeStamp $live)
            $st.Last.Door2Depth | Should -Be 100000000
            $st.Last.ReachRejectedDepth | Should -Be 0
            @($st.Last.DegenerateDepths).Count | Should -Be 0
            $st.Last.ReachFitProbes | Should -Be 31
            $st.Last.ReachFitStop | Should -Be 'no-island'
            $st.Last.CrossReadLines | Should -Be 0
            $st.WatermarkReason | Should -Be 'window-start'
            (ConvertTo-DockerSinceInstant $st.SinceUtc) | Should -Be (ConvertTo-DockerSinceInstant $until.ToString($fmt, $inv))
        }

        It '#1701 (B1) NAMED SHAPE "a fit probe answers NOTHING between two answering depths": the tail path answered LESS as the depth grew, the search has no verdict => NOT MEASURED, rule 7 does not close, watermark held' {
            # A depth that answers nothing while a shallower and a deeper one
            # both answer is not "no island": the newest-K sets are not nested
            # there (criterion iii), so the word of the deepest rung cannot
            # close the window. Measured shape of a silent answer: ai-01,
            # 10/12, `docker logs --tail 500000` -> 0 lines, exit 0 (#1641).
            # Every rung but the top answers the SAME newer line, the top rung
            # the reach's line (every -ReachDepths entry lies at or below the
            # top rung: that walk is not asked); the first probe of the band
            # lies silent.
            $inv = [System.Globalization.CultureInfo]::InvariantCulture
            $styles = [System.Globalization.DateTimeStyles]::AssumeUniversal -bor [System.Globalization.DateTimeStyles]::AdjustToUniversal
            $fmt = 'yyyy-MM-ddTHH:mm:ss.fffZ'
            $now = Initialize-FeBacklogFixture -BacklogMinutes (20 * 24 * 60) -SliceLines @()
            $sinceText = $now.AddMinutes(-1 * 20 * 24 * 60).ToString($fmt, $inv)
            $since = [datetime]::Parse($sinceText, $inv, $styles)
            $until = $since.AddMinutes(30)
            $live = $until.AddHours(3)
            $x = $since.AddMinutes(-30)
            $inside = $until.AddHours(5)
            Write-FeShimLines 'depth_out.txt' @((Get-FeStamp $inside) + ' [Request] live')
            Write-FeShimLines 'depth_100000000_out.txt' @((Get-FeStamp $live) + ' [Request] live-first')
            # An EMPTY file: that depth answers nothing and exits 0. (The
            # helper REMOVES the file on an empty list, which would make the
            # depth fall back to depth_out.txt and answer.)
            [System.IO.File]::WriteAllText((Join-Path $script:FeShimDir 'depth_50005000_out.txt'), '')
            Write-FeShimLines 'whole_out.txt' @((Get-FeStamp ($since.AddHours(-24))) + ' [Request] oldest')
            Write-FeShimLines 'after_out.txt' @(
                ((Get-FeStamp $x) + ' [Request] before'),
                ((Get-FeStamp $live) + ' [Request] after')
            )
            foreach ($rec in @('after_argv.txt', 'before_argv.txt', 'cross_argv.txt')) {
                [System.IO.File]::WriteAllText((Join-Path $script:FeShimDir $rec), '')
            }
            $run = Start-FeCollector -Tag '1701-b1-silent-probe'
            $run.Process.WaitForExit(90000) | Should -Be $true
            $run.Process.ExitCode | Should -Be 1
            $out = Read-FeShared $run.Out
            $out | Should -Match 'step docker-logs-tail-regress t=\d+\.\ds timeout=\d+s depth=50005000 phase=bisect probe=1/40 band=10000..100000000 oldest= why=no stamped line in the answer \(docker exit 0\)'
            $out | Should -Match 'step docker-logs-tail-regress t=\d+\.\ds result=refused reach=0 probes=1'
            ([regex]::Matches($out, 'step docker-logs-tail-regress t=\d+\.\ds timeout')).Count | Should -Be 1
            $out | Should -Not -Match 'step docker-logs-tail-cross'
            $out | Should -Not -Match '\[failover-events\] ok '
            $out | Should -Match 'NOT MEASURED'
            $out | Should -Match 'coherence=untested'
            $out | Should -Match 'the reach fit stopped refused at depth 50005000 without a verdict'
            $st = Read-FeState
            $st.Last.Ok | Should -Be $false
            $st.Last.Coherence | Should -Be 'untested'
            $st.Last.Closure | Should -Be ''
            $st.Last.ReachFitProbes | Should -Be 1
            $st.Last.ReachFitStop | Should -Be 'refused'
            $st.Last.CoherenceReason | Should -Match 'the reach fit stopped refused at depth 50005000 without a verdict \(no stamped line in the answer \(docker exit 0\)\)'
            $st.WatermarkReason | Should -Be 'held-not-measured'
            (ConvertTo-DockerSinceInstant $st.SinceUtc) | Should -Be (ConvertTo-DockerSinceInstant $sinceText)
            (Test-Path -LiteralPath (Join-Path $script:FeHome 'failover-events.log')) | Should -Be $false
        }

        It '#1701 (B1) the same probe KILLED at its bound: a wedged CLI is not "no island" either => NOT MEASURED, watermark held' {
            $inv = [System.Globalization.CultureInfo]::InvariantCulture
            $styles = [System.Globalization.DateTimeStyles]::AssumeUniversal -bor [System.Globalization.DateTimeStyles]::AdjustToUniversal
            $fmt = 'yyyy-MM-ddTHH:mm:ss.fffZ'
            $now = Initialize-FeBacklogFixture -BacklogMinutes (20 * 24 * 60) -SliceLines @()
            $sinceText = $now.AddMinutes(-1 * 20 * 24 * 60).ToString($fmt, $inv)
            $since = [datetime]::Parse($sinceText, $inv, $styles)
            $until = $since.AddMinutes(30)
            $live = $until.AddHours(3)
            $x = $since.AddMinutes(-30)
            $inside = $until.AddHours(5)
            Write-FeShimLines 'depth_out.txt' @((Get-FeStamp $inside) + ' [Request] live')
            Write-FeShimLines 'depth_100000000_out.txt' @((Get-FeStamp $live) + ' [Request] live-first')
            Write-FeShimLines 'depth_50005000_hang.flag' @('x')
            Write-FeShimLines 'whole_out.txt' @((Get-FeStamp ($since.AddHours(-24))) + ' [Request] oldest')
            Write-FeShimLines 'after_out.txt' @(
                ((Get-FeStamp $x) + ' [Request] before'),
                ((Get-FeStamp $live) + ' [Request] after')
            )
            foreach ($rec in @('after_argv.txt', 'before_argv.txt', 'cross_argv.txt')) {
                [System.IO.File]::WriteAllText((Join-Path $script:FeShimDir $rec), '')
            }
            $run = Start-FeCollector -Tag '1701-b1-killed-probe' -DockerTimeoutSec 2
            $run.Process.WaitForExit(90000) | Should -Be $true
            $run.Process.ExitCode | Should -Be 1
            $out = Read-FeShared $run.Out
            $out | Should -Match 'step docker-logs-tail-regress t=\d+\.\ds timeout=2s depth=50005000 phase=bisect probe=1/40 band=10000..100000000 oldest= why=no stamped line before the 2s bound'
            $out | Should -Match 'step docker-logs-tail-regress t=\d+\.\ds result=refused reach=0 probes=1'
            $out | Should -Not -Match 'step docker-logs-tail-cross'
            $out | Should -Not -Match '\[failover-events\] ok '
            $out | Should -Match 'NOT MEASURED'
            $out | Should -Match 'coherence=untested'
            $st = Read-FeState
            $st.Last.Coherence | Should -Be 'untested'
            $st.Last.Closure | Should -Be ''
            $st.Last.ReachFitProbes | Should -Be 1
            $st.Last.ReachFitStop | Should -Be 'refused'
            $st.WatermarkReason | Should -Be 'held-not-measured'
            (ConvertTo-DockerSinceInstant $st.SinceUtc) | Should -Be (ConvertTo-DockerSinceInstant $sinceText)
        }

        It '#1701 (B1) the probe cap coming BEFORE a verdict: cap => NOT MEASURED, watermark held (an operator who lowers -ReachFitMaxProbes below what the band needs buys no closure)' {
            # The CONTROL log (every depth answers the reach's line) under a
            # cap of 3: three SAME answers, no verdict, no island.
            $inv = [System.Globalization.CultureInfo]::InvariantCulture
            $styles = [System.Globalization.DateTimeStyles]::AssumeUniversal -bor [System.Globalization.DateTimeStyles]::AdjustToUniversal
            $fmt = 'yyyy-MM-ddTHH:mm:ss.fffZ'
            $now = Initialize-FeBacklogFixture -BacklogMinutes (20 * 24 * 60) -SliceLines @()
            $sinceText = $now.AddMinutes(-1 * 20 * 24 * 60).ToString($fmt, $inv)
            $since = [datetime]::Parse($sinceText, $inv, $styles)
            $until = $since.AddMinutes(30)
            $live = $until.AddHours(3)
            $x = $since.AddMinutes(-30)
            $inside = $until.AddHours(5)
            Write-FeShimLines 'depth_out.txt' @((Get-FeStamp $inside) + ' [Request] live')
            Write-FeShimLines 'depth_100000000_out.txt' @((Get-FeStamp $live) + ' [Request] live-first')
            Write-FeShimLines 'depth_island.txt' @('76862 76862')
            Write-FeShimLines 'depth_island_above_out.txt' @((Get-FeStamp $live) + ' [Request] live-first')
            Write-FeShimLines 'whole_out.txt' @((Get-FeStamp ($since.AddHours(-24))) + ' [Request] oldest')
            Write-FeShimLines 'after_out.txt' @(
                ((Get-FeStamp $x) + ' [Request] before'),
                ((Get-FeStamp $live) + ' [Request] after')
            )
            foreach ($rec in @('after_argv.txt', 'before_argv.txt', 'cross_argv.txt')) {
                [System.IO.File]::WriteAllText((Join-Path $script:FeShimDir $rec), '')
            }
            $run = Start-FeCollector -Tag '1701-b1-cap' -ReachFitMaxProbes 3
            $run.Process.WaitForExit(90000) | Should -Be $true
            $run.Process.ExitCode | Should -Be 1
            $out = Read-FeShared $run.Out
            $out | Should -Match 'step docker-logs-tail-regress t=\d+\.\ds timeout=\d+s depth=50005000 phase=bisect probe=1/3 band=10000..100000000'
            $out | Should -Match 'step docker-logs-tail-regress t=\d+\.\ds timeout=\d+s depth=12508750 phase=bisect probe=3/3 band=10000..100000000'
            $out | Should -Match 'step docker-logs-tail-regress t=\d+\.\ds result=cap reach=0 probes=3'
            ([regex]::Matches($out, 'step docker-logs-tail-regress t=\d+\.\ds timeout')).Count | Should -Be 3
            $out | Should -Not -Match 'step docker-logs-tail-cross'
            $out | Should -Not -Match '\[failover-events\] ok '
            $out | Should -Match 'NOT MEASURED'
            $out | Should -Match 'coherence=untested'
            $st = Read-FeState
            $st.Last.Coherence | Should -Be 'untested'
            $st.Last.Closure | Should -Be ''
            $st.Last.ReachFitProbes | Should -Be 3
            $st.Last.ReachFitStop | Should -Be 'cap'
            $st.Last.CoherenceReason | Should -Match 'the reach fit stopped cap at depth 12508750 without a verdict'
            $st.WatermarkReason | Should -Be 'held-not-measured'
            (ConvertTo-DockerSinceInstant $st.SinceUtc) | Should -Be (ConvertTo-DockerSinceInstant $sinceText)
        }

        It '#1771 N7 CONTROL "every confirm candidate answers": on ai-01''s R4b ladder the confirm phase runs its five candidates to no-island, and the closure rule 7 makes stands - closed-by-forward-read, watermark advanced' {
            # The counter-proof of the pin below: the SAME fixture, no silent
            # depth. 26 bisection probes (all the reach's own line), five
            # confirm candidates (10017, 10009, 10005, 10003, 10002): 31.
            $fx = Initialize-FeConfirmFixture
            $run = Start-FeCollector -Tag '1771-n7-control'
            $run.Process.WaitForExit(90000) | Should -Be $true
            $run.Process.ExitCode | Should -Be 0
            $out = Read-FeShared $run.Out
            $out | Should -Match 'step docker-logs-tail-regress t=\d+\.\ds timeout=\d+s depth=10001 phase=bisect probe=26/40 band=10000..100000000'
            $out | Should -Match 'step docker-logs-tail-regress t=\d+\.\ds timeout=\d+s depth=10017 phase=confirm probe=27/40 band=10000..100000000'
            $out | Should -Match 'step docker-logs-tail-regress t=\d+\.\ds timeout=\d+s depth=10002 phase=confirm probe=31/40 band=10000..100000000'
            $out | Should -Match 'step docker-logs-tail-regress t=\d+\.\ds result=no-island reach=0 probes=31'
            ([regex]::Matches($out, 'step docker-logs-tail-regress t=\d+\.\ds timeout')).Count | Should -Be 31
            $out | Should -Not -Match 'why='
            $out | Should -Match '\[failover-events\] ok '
            $st = Read-FeState
            $st.Last.Ok | Should -Be $true
            $st.Last.Coherence | Should -Be 'coherent-silent'
            $st.Last.Closure | Should -Be 'closed-by-forward-read'
            $st.Last.ReachFitProbes | Should -Be 31
            $st.Last.ReachFitStop | Should -Be 'no-island'
            $st.WatermarkReason | Should -Be 'window-start'
            (ConvertTo-DockerSinceInstant $st.SinceUtc) | Should -Be (ConvertTo-DockerSinceInstant $fx.UntilText)
        }

        It '#1771 N7 NAMED SHAPE "a CONFIRM probe answers nothing" (ai-01 probe R4b): the candidates 10017 and 10009 are silent => no verdict, NOT MEASURED - never no-island, never a closure on it; watermark held' {
            # Measured by ai-01 (#1746 re-review, probe R4b): the bisection
            # converges and the confirm candidates above the boundary answer
            # NOTHING - `result=no-island reach=0 probes=31`, coherent-silent,
            # closed-by-forward-read, watermark advanced. The confirm phase
            # read a silent probe as "not older" and halved on. The same
            # silence in the bisect phase stops 'no-answer' => refused /
            # untested / held (the pin "a fit probe answers NOTHING between
            # two answering depths" above). A probe that answered nothing
            # proves nothing about the nesting, in any phase.
            $fx = Initialize-FeConfirmFixture -SilentDepths @(10017, 10009)
            $run = Start-FeCollector -Tag '1771-n7-confirm-silent'
            $run.Process.WaitForExit(90000) | Should -Be $true
            $run.Process.ExitCode | Should -Be 1
            $out = Read-FeShared $run.Out
            $out | Should -Match 'step docker-logs-tail-regress t=\d+\.\ds timeout=\d+s depth=10017 phase=confirm probe=27/40 band=10000..100000000 oldest= why=no stamped line in the answer \(docker exit 0\)'
            $out | Should -Match 'step docker-logs-tail-regress t=\d+\.\ds result=refused reach=0 probes=27'
            ([regex]::Matches($out, 'step docker-logs-tail-regress t=\d+\.\ds timeout')).Count | Should -Be 27
            $out | Should -Not -Match 'depth=10009 '
            $out | Should -Not -Match 'phase=climb'
            $out | Should -Not -Match 'step docker-logs-tail-cross'
            $out | Should -Not -Match '\[failover-events\] ok '
            $out | Should -Match 'NOT MEASURED'
            $out | Should -Match 'coherence=untested'
            $st = Read-FeState
            $st.Last.Ok | Should -Be $false
            $st.Last.Coherence | Should -Be 'untested'
            $st.Last.Closure | Should -Be ''
            $st.Last.ReachFitProbes | Should -Be 27
            $st.Last.ReachFitStop | Should -Be 'refused'
            $st.Last.CoherenceReason | Should -Match 'the reach fit stopped refused at depth 10017 without a verdict \(no stamped line in the answer \(docker exit 0\)\)'
            $st.Last.CrossReadLines | Should -Be 0
            $st.WatermarkReason | Should -Be 'held-not-measured'
            (ConvertTo-DockerSinceInstant $st.SinceUtc) | Should -Be (ConvertTo-DockerSinceInstant $fx.SinceText)
            (Test-Path -LiteralPath (Join-Path $script:FeHome 'failover-events.log')) | Should -Be $false
        }

        It '#1701 (N2) NAMED MUTANT "an empty window is closed by a rung that does not reach --since": rung 100 is COVERED (its oldest line lies inside the window) with an empty slice read => not a closure; rung 10000 reaches at-or-before --since and closes at ITS depth' {
            # Review 16/12, N2. The empty-window branch: a covered and empty
            # rung is a closure only when its newest-K set reaches at-or-before
            # --since. Here rung 100's tail path reaches INSIDE the window
            # while its slice read stays empty (the hole shape: a line the time
            # filter is blind to). Closing on that rung would say door 2 read
            # the part of the window before the rung's own oldest line - it
            # did not. The next rung reaches back and closes.
            $inv = [System.Globalization.CultureInfo]::InvariantCulture
            $styles = [System.Globalization.DateTimeStyles]::AssumeUniversal -bor [System.Globalization.DateTimeStyles]::AdjustToUniversal
            $fmt = 'yyyy-MM-ddTHH:mm:ss.fffZ'
            $now = Initialize-FeBacklogFixture -BacklogMinutes 60 -SliceLines @()
            $sinceText = $now.AddMinutes(-60).ToString($fmt, $inv)
            $since = [datetime]::Parse($sinceText, $inv, $styles)
            $until = $since.AddMinutes(30)
            $inside = $since.AddMinutes(10)
            $reached = $since.AddHours(-1)
            Write-FeShimLines 'depth_100_out.txt' @((Get-FeStamp $inside) + ' [Request] rung')
            Write-FeShimLines 'depth_10000_out.txt' @((Get-FeStamp $reached) + ' [Request] rung')
            $run = Start-FeCollector -Tag '1701-n2-covered-not-spanning'
            $run.Process.WaitForExit(90000) | Should -Be $true
            $run.Process.ExitCode | Should -Be 0
            $out = Read-FeShared $run.Out
            # the deeper rung WAS asked, the ladder stopped at it
            $out | Should -Match 'step docker-logs-tail-depth t=\d+\.\ds timeout=\d+s depth=10000'
            $out | Should -Not -Match 'step docker-logs-tail-depth t=\d+\.\ds timeout=\d+s depth=100000000'
            $out | Should -Match '\[failover-events\] ok since=\S+\(\S+\) .*coherence=coherent-silent -> next='
            $st = Read-FeState
            $st.Last.Ok | Should -Be $true
            $st.Last.Coherence | Should -Be 'coherent-silent'
            $st.Last.Closure | Should -Be 'closed-by-tail-span-read'
            # NAMED MUTANT "the span test is skipped": rung 100 closes there,
            # with the line inside the window for reach start and depth 100.
            $st.Last.Door2Depth | Should -Be 10000
            $st.Last.Door2StartUtc | Should -Be (Get-FeStamp $reached)
            $st.Last.SpanDepth | Should -Be 10000
            $st.Last.CoherenceReason | Should -Match 'door 2 read the whole slice'
            $st.WatermarkReason | Should -Be 'window-start'
            (ConvertTo-DockerSinceInstant $st.SinceUtc) | Should -Be (ConvertTo-DockerSinceInstant $until.ToString($fmt, $inv))
        }

        It '#1701 (N1) NAMED MUTANT "an empty ladder still certifies a window": -TailDepths bound EMPTY reads NO door-2 rung => NOT MEASURED, watermark held, nothing relayed' {
            # Review 16/12, N1. The guard is reachable through -Command only
            # (Start-FeCollectorCommand says why). Without it the verdict stays
            # the window read's own `coherent`: door 1 ALONE would close the
            # window - the assumption #1701 removes.
            $fx = Initialize-FeFixture -Mode 'ok'
            $run = Start-FeCollectorCommand -Tag '1701-n1-empty-ladder' -EmptyTailDepths
            $run.Process.WaitForExit(90000) | Should -Be $true
            $run.Process.ExitCode | Should -Be 1
            $out = Read-FeShared $run.Out
            $out | Should -Not -Match 'step docker-logs-tail-slice'
            $out | Should -Not -Match 'step docker-logs-tail-depth'
            $out | Should -Match 'no tail rung read the window \(-TailDepths is empty\) - not measured'
            $out | Should -Match 'coherence=untested'
            $out | Should -Not -Match '\[failover-events\] ok '
            $out | Should -Match 'NOT MEASURED'
            $st = Read-FeState
            $st.Last.Ok | Should -Be $false
            $st.Last.Coherence | Should -Be 'untested'
            $st.Last.Closure | Should -Be ''
            $st.Last.CoherenceReason | Should -Be 'no tail rung read the window (-TailDepths is empty) - not measured'
            $st.WatermarkReason | Should -Be 'held-not-measured'
            (ConvertTo-DockerSinceInstant $st.SinceUtc) | Should -Be (ConvertTo-DockerSinceInstant $fx.Since)
            (Test-Path -LiteralPath (Join-Path $script:FeHome 'failover-events.log')) | Should -Be $false
        }

        It '#1701: a forward probe KILLED at its bound refuses the silence => untested, watermark held' {
            # A killed probe is not "no line": the forward door did not answer
            # and the silence is not proven (criterion ii). -DockerTimeoutSec 2
            # bounds the hung forward probe; the rest of the tick is quick.
            $inv = [System.Globalization.CultureInfo]::InvariantCulture
            $styles = [System.Globalization.DateTimeStyles]::AssumeUniversal -bor [System.Globalization.DateTimeStyles]::AdjustToUniversal
            $now = Initialize-FeBacklogFixture -BacklogMinutes (20 * 24 * 60) -SliceLines @()
            $sinceText = $now.AddMinutes(-1 * 20 * 24 * 60).ToString('yyyy-MM-ddTHH:mm:ss.fffZ', $inv)
            $since = [datetime]::Parse($sinceText, $inv, $styles)
            $until = $since.AddMinutes(30)
            Write-FeShimLines 'depth_100_out.txt' @(((Get-FeStamp ($until.AddHours(2))) + ' [Request] pre'))
            Write-FeShimLines 'depth_10000_out.txt' @(((Get-FeStamp ($until.AddHours(1))) + ' [Request] pre'))
            Write-FeShimLines 'depth_100000000_out.txt' @(((Get-FeStamp ($until.AddMinutes(30))) + ' [Request] pre'))
            Write-FeShimLines 'whole_out.txt' @(((Get-FeStamp ($since.AddHours(-1))) + ' [Request] oldest'))
            Write-FeShimLines 'after_hang.flag' @('x')
            $run = Start-FeCollector -Tag '1701-fwdkill' -DockerTimeoutSec 2
            $run.Process.WaitForExit(90000) | Should -Be $true
            $run.Process.ExitCode | Should -Be 1
            $out = Read-FeShared $run.Out
            $out | Should -Match 'step docker-logs-since-after'
            $out | Should -Match 'coherence=untested'
            $st = Read-FeState
            $st.Last.Ok | Should -Be $false
            $st.Last.Coherence | Should -Be 'untested'
            (ConvertTo-DockerSinceInstant $st.SinceUtc) | Should -Be (ConvertTo-DockerSinceInstant $sinceText)
            (Test-Path -LiteralPath (Join-Path $script:FeHome 'failover-events.log')) | Should -Be $false
        }

        It '#1701: the retained-log-start tick carries the new wording and a skipped range that starts at the window own start (the #1619 jump itself is unchanged)' {
            $inv = [System.Globalization.CultureInfo]::InvariantCulture
            $now = Initialize-FeBacklogFixture -BacklogMinutes 60 -SliceLines @()
            # every rung answers older than the close (no rung reaches it) and
            # the whole retained log begins AFTER the close (the new container's
            # log). Prior refresh-4 shape: the jump goes to the log's start.
            Write-FeShimLines 'depth_out.txt' @((Get-FeStamp ($now.AddMinutes(-5))) + ' [Request] pid=1 reqN=1 model=x')
            Write-FeShimLines 'whole_out.txt' @((Get-FeStamp ($now.AddMinutes(-5))) + ' [claudish] proxy listening')
            $run = Start-FeCollector -Tag '1701-retained'
            $run.Process.WaitForExit(90000) | Should -Be $true
            $run.Process.ExitCode | Should -Be 0
            $st = Read-FeState
            $st.Last.WatermarkReason | Should -Be 'retained-log-start'
            $st.Last.Closure | Should -Be 'retained-log-start'
            $st.Last.CoherenceReason | Should -Not -Match 'quiet slice'
            # SkippedFrom is the window's own start (the watermark before the
            # tick), not its close; SkippedTo is the log's first line.
            $sinceBefore = $now.AddMinutes(-60).ToString('yyyy-MM-ddTHH:mm:ss.fffZ', $inv)
            (ConvertTo-DockerSinceInstant $st.Last.SkippedFromUtc) | Should -Be (ConvertTo-DockerSinceInstant $sinceBefore)
            (ConvertTo-DockerSinceInstant $st.Last.SkippedToUtc) | Should -BeGreaterThan (ConvertTo-DockerSinceInstant $st.Last.SkippedFromUtc)
        }

        # ---- the band search of a holed log (#1763) -------------------------
        # Measured po-2024, Docker 29.10.1, 15/12 22:14:52Z, window
        # [15:45:02.371Z, 16:15:02.371Z) on the log holed at 15:36Z: door 1
        # (the time filter) answers NOTHING; `--tail K` answers up to K = 6202
        # (565 lines, 52 [Failover] markers, equal to the raw file) and goes
        # SILENT from 6203 on (exit 0, no line, empty stderr). The shim's band
        # is that shape at a smaller scale, and its edges are DEPTHS -
        # independent of the window the collector asks for.

        It '#1763 (a) (c): a holed log closes its held window by the FITTED tail read - the deepest answering depth, bisected between the ladder answering rung and its silent one; both edges recorded; the next tick starts from them' {
            $w = Initialize-FeHoleFitFixture -SpanDepth 6000
            $now = $w.Now
            Write-FeShimLines 'fit_full_out.txt' @(
                ((Get-FeStamp ($now.AddMinutes(-58))) + ' [Request] pid=1 reqN=9 model=x'),
                ((Get-FeStamp ($now.AddMinutes(-57))) + ' [Failover] ARMED bucket fit-a (sonnet nominal) ttl=10min'),
                ((Get-FeStamp ($now.AddMinutes(-56))) + ' [Request] pid=1 reqN=10 model=x'),
                ((Get-FeStamp ($now.AddMinutes(-55))) + ' [Request] pid=1 reqN=11 model=x')
            )
            $run = Start-FeCollector -Tag '1763-fit-close'
            $run.Process.WaitForExit(90000) | Should -Be $true
            $run.Process.ExitCode | Should -Be 0
            $out = Read-FeShared $run.Out
            $steps = @($out -split "`r?`n" | Where-Object { $_ })
            # The ladder MET the band: 100 answers without reaching the
            # window, 10000 and 100000000 are silent. Nothing past the ladder
            # is asked: the fitted read is the window.
            @($steps | Where-Object { $_ -match 'step docker-logs-tail-depth t=\S+ timeout=\S+s depth=100$' }).Count | Should -Be 1
            @($steps | Where-Object { $_ -match 'step docker-logs-tail-depth t=\S+ timeout=\S+s depth=10000$' }).Count | Should -Be 1
            $out | Should -Not -Match 'step docker-logs-since-after'
            $out | Should -Not -Match 'step docker-logs-tail-reach'
            $out | Should -Not -Match 'step docker-logs-tail-cross'
            $out | Should -Not -Match 'step docker-logs-tail-depth t=\S+ timeout=\S+s depth=0 '
            # The search, candidate by candidate: 14 (the cap), each one a
            # slice read then the depth probe of the SAME depth. An EMPTY
            # slice read under an ANSWERING probe is read once more before it
            # counts (the ceiling moves while the search runs): 5050, 5668 and
            # 5977 are confirmed; 6132 is the first depth that spans.
            $fitLines = @($steps | Where-Object { $_ -match 'step docker-logs-tail-fit t=' })
            @($fitLines | Where-Object { $_ -match ' depth=5050 probe=1/14 band=100\.\.10000$' }).Count | Should -Be 1
            @($fitLines | Where-Object { $_ -match ' depth=5050 probe=1/14 band=100\.\.10000 confirm$' }).Count | Should -Be 1
            @($fitLines | Where-Object { $_ -match ' depth=6132 probe=6/14 band=5977\.\.6287$' }).Count | Should -Be 1
            @($fitLines | Where-Object { $_ -match ' depth=6203 probe=14/14 band=6202\.\.6204$' }).Count | Should -Be 1
            @($fitLines | Where-Object { $_ -match ' confirm$' }).Count | Should -Be 3
            @($steps | Where-Object { $_ -match 'step docker-logs-tail-fit-result t=\S+s served=6202 deepest-answering=6202 ceiling=6203 probes=14 stop=none$' }).Count | Should -Be 1
            # Every tail-path slice read of the tick, in order: the three
            # rungs, then the candidates. Each one carries the window's own
            # --since and --until (the argv order is part of the contract).
            $argv = @((Read-FeShared (Join-Path $script:FeShimDir 'fit_argv.txt')) -split "`r?`n" | Where-Object { $_ })
            $depths = Get-FeTailDepths ($argv -join "`n")
            ($depths -join ',') | Should -Be '100,10000,100000000,5050,5050,7525,6287,5668,5668,5977,5977,6132,6209,6170,6189,6199,6204,6201,6202,6203'
            $argvShape = '^logs claudish-proxy --tail \d+ --since {0} --until {1} --timestamps$' -f [regex]::Escape($w.SinceText), [regex]::Escape($w.UntilText)
            @($argv | Where-Object { $_ -notmatch $argvShape }).Count | Should -Be 0
            $out | Should -Match ('ok since={0}\(watermark\) lines=4 failover=1 dropped=3 written=1 skipped=0 instance= changed=False coherence=coherent -> next={1} t=' -f [regex]::Escape($w.SinceText), [regex]::Escape($w.UntilText))
            $st = Read-FeState
            $st.Last.Ok | Should -Be $true
            $st.Last.Coherence | Should -Be 'coherent'
            $st.Last.CoherenceReason | Should -Match '^closed by the fitted tail read: the newest-K set reaches back to \S+, at-or-before --since'
            $st.Last.Closure | Should -Be 'closed-by-tail-span-read'
            $st.Last.WatermarkReason | Should -Be 'window-start'
            (ConvertTo-DockerSinceInstant $st.SinceUtc) | Should -Be (ConvertTo-DockerSinceInstant $w.UntilText)
            # (c) the record: the depth that served, both edges of the band,
            # what it cost, what the time filter served (nothing).
            $st.Last.SpanDepth | Should -Be 6202
            $st.Last.TailDepth | Should -Be 6202
            $st.Last.Door2Depth | Should -Be 6202
            $st.Last.Door2StartUtc | Should -Be (Get-FeStamp ($now.AddMinutes(-61)))
            $st.Last.TailCeiling | Should -Be 6203
            $st.Last.FitDepth | Should -Be 6202
            $st.Last.FitProbes | Should -Be 14
            $st.Last.FitStop | Should -Be ''
            $st.Last.Door1Lines | Should -Be 0
            $st.Last.LinesSeen | Should -Be 4
            $st.Last.FailoverLines | Should -Be 1
            $st.Last.Dropped | Should -Be 3
            $st.Last.Written | Should -Be 1
            $logLines = @((Read-FeShared (Join-Path $script:FeHome 'failover-events.log')) -split "`r?`n" | Where-Object { $_ })
            $logLines.Count | Should -Be 1
            $logLines[0] | Should -Match '\[Failover\] ARMED bucket fit-a'
            # The state carries the two edges as a HINT for the next tick.
            $st.TailFitDepth | Should -Be 6202
            $st.TailCeiling | Should -Be 6203
            # ---- the next tick: the hint chooses the FIRST candidate. The
            # band did not move, so 6202 spans at once; the search then only
            # narrows the ceiling back down to it.
            [System.IO.File]::WriteAllText((Join-Path $script:FeShimDir 'fit_argv.txt'), '')
            Write-FeShimLines 'fit_full_out.txt' @(
                ((Get-FeStamp ($now.AddMinutes(-40))) + ' [Request] pid=1 reqN=12 model=x'),
                ((Get-FeStamp ($now.AddMinutes(-39))) + ' [Failover] ARMED bucket fit-b (sonnet nominal) ttl=10min'),
                ((Get-FeStamp ($now.AddMinutes(-38))) + ' [Request] pid=1 reqN=13 model=x')
            )
            $run2 = Start-FeCollector -Tag '1763-fit-hint'
            $run2.Process.WaitForExit(90000) | Should -Be $true
            $run2.Process.ExitCode | Should -Be 0
            $out2 = Read-FeShared $run2.Out
            $steps2 = @($out2 -split "`r?`n" | Where-Object { $_ })
            @($steps2 | Where-Object { $_ -match 'step docker-logs-tail-fit t=\S+ timeout=\S+s depth=6202 probe=1/14 band=100\.\.10000$' }).Count | Should -Be 1
            @($steps2 | Where-Object { $_ -match 'step docker-logs-tail-fit-result t=\S+s served=6202 deepest-answering=6202 ceiling=6203 probes=12 stop=none$' }).Count | Should -Be 1
            $depths2 = Get-FeTailDepths (Read-FeShared (Join-Path $script:FeShimDir 'fit_argv.txt'))
            ($depths2 -join ',') | Should -Be '100,10000,100000000,6202,8101,7151,6676,6439,6320,6261,6231,6216,6209,6205,6203'
            $out2 | Should -Match 'lines=3 failover=1 dropped=2 written=1 skipped=0'
            $st2 = Read-FeState
            $st2.Last.Ok | Should -Be $true
            $st2.Last.Closure | Should -Be 'closed-by-tail-span-read'
            $st2.Last.SpanDepth | Should -Be 6202
            $st2.Last.TailCeiling | Should -Be 6203
            $st2.Last.FitProbes | Should -Be 12
            $st2.Last.FitStop | Should -Be ''
            $logLines = @((Read-FeShared (Join-Path $script:FeHome 'failover-events.log')) -split "`r?`n" | Where-Object { $_ })
            $logLines.Count | Should -Be 2
            $logLines[1] | Should -Match '\[Failover\] ARMED bucket fit-b'
        }

        It '#1763 (b) (c): NAMED MUTANT "all the markers are there" - no depth of the band reaches --since while every read holds all the markers: NOT MEASURED, watermark held, nothing written; the doors line names both edges of the search' {
            # Measured on the same seat: K = 5000 holds all 52 markers of the
            # 565-line window while 97 of its lines are missing - its oldest
            # line lies INSIDE the window. A collector closing on the markers
            # - or because the search "found a read" - journals the markers
            # and advances over the missing lines: this pin is red on exactly
            # that. The window as the raw file holds it: 6 lines, 2 markers;
            # every depth that reaches into the window lacks the 2 oldest.
            $w = Initialize-FeHoleFitFixture -ReachDepth 6000
            $now = $w.Now
            $all = @(
                ((Get-FeStamp ($now.AddMinutes(-58))) + ' [Request] pid=1 reqN=9 model=x'),
                ((Get-FeStamp ($now.AddMinutes(-57))) + ' [Request] pid=1 reqN=10 model=x'),
                ((Get-FeStamp ($now.AddMinutes(-56))) + ' [Failover] ARMED bucket fit-a (sonnet nominal) ttl=10min'),
                ((Get-FeStamp ($now.AddMinutes(-55))) + ' [Request] pid=1 reqN=11 model=x'),
                ((Get-FeStamp ($now.AddMinutes(-54))) + ' [Request] pid=1 reqN=12 model=x'),
                ((Get-FeStamp ($now.AddMinutes(-53))) + ' [Failover] configured=4 auto=on')
            )
            Write-FeShimLines 'fit_inner_out.txt' @($all[2], $all[3], $all[4], $all[5])
            Write-FeShimLines 'fit_inner_probe_out.txt' @($all[2])
            $run = Start-FeCollector -Tag '1763-fit-markers'
            $run.Process.WaitForExit(90000) | Should -Be $true
            $run.Process.ExitCode | Should -Be 1
            $out = Read-FeShared $run.Out
            $steps = @($out -split "`r?`n" | Where-Object { $_ })
            @($steps | Where-Object { $_ -match 'step docker-logs-tail-fit t=\S+ timeout=\S+s depth=6202 probe=13/14 band=6201\.\.6204$' }).Count | Should -Be 1
            @($steps | Where-Object { $_ -match 'step docker-logs-tail-fit-result t=\S+s served=0 deepest-answering=6202 ceiling=6203 probes=14 stop=none$' }).Count | Should -Be 1
            # (c) the band's two edges close the doors line.
            @($steps | Where-Object { $_ -match '^\[failover-events\] doors: coherence=.+ span-depth=0 closure= since=.+ ceiling=6203 fit-depth=6202 fit-probes=14$' }).Count | Should -Be 1
            $out | Should -Match '\[failover-events\] NOT MEASURED'
            $st = Read-FeState
            $st.Last.Ok | Should -Be $false
            $st.Last.Closure | Should -Be ''
            $st.Last.SpanDepth | Should -Be 0
            $st.Last.TailCeiling | Should -Be 6203
            $st.Last.FitDepth | Should -Be 6202
            $st.Last.FitProbes | Should -Be 14
            $st.Last.FitStop | Should -Be ''
            $st.Last.Door1Lines | Should -Be 0
            (ConvertTo-DockerSinceInstant $st.SinceUtc) | Should -Be (ConvertTo-DockerSinceInstant $w.SinceText)
            (Test-Path -LiteralPath (Join-Path $script:FeHome 'failover-events.log')) | Should -Be $false
        }

        It '#1763 (d): the fitted read takes the window from BOTH streams - markers docker prints on stderr are read and journalled like the stdout ones' {
            # Measured on the same seat: the 565 lines of the window came 504
            # on stdout and 61 on stderr.
            $w = Initialize-FeHoleFitFixture -SpanDepth 6000
            $now = $w.Now
            # fit_full_out.txt ABSENT: the whole window arrives on stderr.
            Write-FeShimLines 'fit_full_err.txt' @(
                ((Get-FeStamp ($now.AddMinutes(-58))) + ' [Failover] ARMED bucket fit-d (sonnet nominal) ttl=10min'),
                ((Get-FeStamp ($now.AddMinutes(-57))) + ' [Request] pid=1 reqN=9 model=x'),
                ((Get-FeStamp ($now.AddMinutes(-56))) + ' [Failover] configured=4 auto=on')
            )
            $run = Start-FeCollector -Tag '1763-fit-stderr'
            $run.Process.WaitForExit(90000) | Should -Be $true
            $run.Process.ExitCode | Should -Be 0
            $out = Read-FeShared $run.Out
            $out | Should -Match ('ok since={0}\(watermark\) lines=3 failover=2 dropped=1 written=2 skipped=0 instance= changed=False coherence=coherent -> next={1} t=' -f [regex]::Escape($w.SinceText), [regex]::Escape($w.UntilText))
            $st = Read-FeState
            $st.Last.Ok | Should -Be $true
            $st.Last.Closure | Should -Be 'closed-by-tail-span-read'
            $st.Last.LinesSeen | Should -Be 3
            $st.Last.FailoverLines | Should -Be 2
            $st.Last.Written | Should -Be 2
            $logLines = @((Read-FeShared (Join-Path $script:FeHome 'failover-events.log')) -split "`r?`n" | Where-Object { $_ })
            $logLines.Count | Should -Be 2
            $logLines[0] | Should -Match '\[Failover\] ARMED bucket fit-d'
            $logLines[1] | Should -Match '\[Failover\] configured=4 auto=on'
        }

        It '#1763 (e): the tick budget running out INSIDE the band search stops it - the read is not made, NOT MEASURED, watermark held, nothing written' {
            # fit_sleep.flag: every read of the tail path (the ladder's rungs
            # included) takes ~1 s. The search needs about thirty such reads
            # to narrow this band, so a 14 s budget always runs out INSIDE it
            # - whichever candidate is current when it does. A read runs only
            # on at least 2 s of budget, and 1 s fits inside that: nothing is
            # killed, the candidate is simply not read.
            $w = Initialize-FeHoleFitFixture -SpanDepth 6000
            Write-FeShimLines 'fit_sleep.flag' @('x')
            $run = Start-FeCollector -Tag '1763-fit-budget' -BudgetSec 14
            $run.Process.WaitForExit(90000) | Should -Be $true
            $run.Process.ExitCode | Should -Be 1
            $out = Read-FeShared $run.Out
            $steps = @($out -split "`r?`n" | Where-Object { $_ })
            $skipped = @($steps | Where-Object { $_ -match '^\[failover-events\] step docker-logs-tail-fit(-depth)? t=\S+s depth=(\d+) skipped: budget exhausted$' })
            $skipped.Count | Should -Be 1
            $skippedRead = if ($skipped[0] -match 'step docker-logs-tail-fit-depth ') { 'depth probe' } else { 'slice read' }
            $skippedDepth = [int]([regex]::Match($skipped[0], 'depth=(\d+) skipped').Groups[1].Value)
            # the budget ran out inside the SEARCH, past its first candidate
            @($steps | Where-Object { $_ -match 'step docker-logs-tail-fit t=\S+ timeout=\d+s depth=\d+ probe=1/14 band=100\.\.10000$' }).Count | Should -Be 1
            # nothing was read after the skipped read: it is the search's last
            $fitReads = @($steps | Where-Object { $_ -match 'step docker-logs-tail-fit(-depth)? t=' })
            $fitReads[$fitReads.Count - 1] | Should -Be $skipped[0]
            @($steps | Where-Object { $_ -match 'step docker-logs-tail-fit-result t=\S+s served=0 deepest-answering=\d+ ceiling=\d+ probes=\d+ stop=budget$' }).Count | Should -Be 1
            # every read the search DID make completed: none was killed
            $out | Should -Not -Match 'killed at its bound'
            $out | Should -Not -Match 'ok since='
            $out | Should -Not -Match 'step docker-logs-since-after'
            @($steps | Where-Object { $_ -match '^\[failover-events\] doors: coherence=untested .+ span-depth=0 closure= .+ ceiling=\d+ fit-depth=\d+ fit-probes=\d+$' }).Count | Should -Be 1
            $st = Read-FeState
            $st.Last.Ok | Should -Be $false
            $st.Last.Coherence | Should -Be 'untested'
            $st.Last.CoherenceReason | Should -Be ('budget exhausted before the tail band search {0} at depth {1} - not measured' -f $skippedRead, $skippedDepth)
            $st.Last.BudgetExhausted | Should -Be $true
            $st.Last.SpanDepth | Should -Be 0
            $st.Last.Closure | Should -Be ''
            $st.Last.FitStop | Should -Be 'budget'
            $st.Last.FitProbes | Should -BeGreaterThan 0
            $st.Last.Door1Lines | Should -Be 0
            (ConvertTo-DockerSinceInstant $st.SinceUtc) | Should -Be (ConvertTo-DockerSinceInstant $w.SinceText)
            (Test-Path -LiteralPath (Join-Path $script:FeHome 'failover-events.log')) | Should -Be $false
        }

        It '#1763 (e): a band-search read KILLED at its bound is never adjudicated - no spanning read in hand, so NOT MEASURED, watermark held, nothing written, and no probe asked after it' {
            $w = Initialize-FeHoleFitFixture -SpanDepth 6000
            $now = $w.Now
            Write-FeShimLines 'fit_full_out.txt' @((Get-FeStamp ($now.AddMinutes(-58))) + ' [Failover] ARMED bucket fit-a (sonnet nominal) ttl=10min')
            # The ladder reads normally; every read of the search's FIRST
            # candidate hangs ~8 s, and the collector bounds each at 2 s.
            Write-FeShimLines 'fit_5050_hang.flag' @('x')
            $run = Start-FeCollector -Tag '1763-fit-killed' -DockerTimeoutSec 2
            $run.Process.WaitForExit(90000) | Should -Be $true
            $run.Process.ExitCode | Should -Be 1
            $out = Read-FeShared $run.Out
            $steps = @($out -split "`r?`n" | Where-Object { $_ })
            @($steps | Where-Object { $_ -match 'step docker-logs-tail-fit t=\S+s timeout=2s depth=5050 probe=1/14 band=100\.\.10000$' }).Count | Should -Be 1
            # the pair's second read never ran
            $out | Should -Not -Match 'step docker-logs-tail-fit-depth'
            @($steps | Where-Object { $_ -match 'step docker-logs-tail-fit-result t=\S+s served=0 deepest-answering=0 ceiling=10000 probes=1 stop=refused$' }).Count | Should -Be 1
            $st = Read-FeState
            $st.Last.Ok | Should -Be $false
            $st.Last.Coherence | Should -Be 'untested'
            $st.Last.CoherenceReason | Should -Be 'the tail band search slice read at depth 5050 did not complete (killed at its bound or non-zero exit) - not measured'
            $st.Last.FitProbes | Should -Be 1
            $st.Last.FitStop | Should -Be 'refused'
            $st.Last.SpanDepth | Should -Be 0
            $st.Last.TailCeiling | Should -Be 10000
            (ConvertTo-DockerSinceInstant $st.SinceUtc) | Should -Be (ConvertTo-DockerSinceInstant $w.SinceText)
            (Test-Path -LiteralPath (Join-Path $script:FeHome 'failover-events.log')) | Should -Be $false
        }

        It '#1763 (e): a read killed AFTER a spanning read was measured does not waste it - the window closes on that read, the ceiling stays coarser, the record says what stopped the search' {
            # The served read was MEASURED (both its reads completed, its set
            # spans, the pure closure agreed) before the next candidate hung.
            # Holding the window here would hold it for as long as one depth
            # of the band is slow: a seat whose search never completes would
            # never close, tick after tick, on a read it holds.
            $w = Initialize-FeHoleFitFixture -SpanDepth 6000
            $now = $w.Now
            Write-FeShimLines 'fit_full_out.txt' @(
                ((Get-FeStamp ($now.AddMinutes(-58))) + ' [Request] pid=1 reqN=9 model=x'),
                ((Get-FeStamp ($now.AddMinutes(-57))) + ' [Failover] ARMED bucket fit-a (sonnet nominal) ttl=10min')
            )
            # 6209 is the 7th candidate, right after the first spanning one (6132)
            Write-FeShimLines 'fit_6209_hang.flag' @('x')
            $run = Start-FeCollector -Tag '1763-fit-killed-late' -DockerTimeoutSec 2
            $run.Process.WaitForExit(90000) | Should -Be $true
            $run.Process.ExitCode | Should -Be 0
            $out = Read-FeShared $run.Out
            $steps = @($out -split "`r?`n" | Where-Object { $_ })
            @($steps | Where-Object { $_ -match 'step docker-logs-tail-fit t=\S+ timeout=2s depth=6132 probe=6/14 band=5977\.\.6287$' }).Count | Should -Be 1
            @($steps | Where-Object { $_ -match 'step docker-logs-tail-fit t=\S+ timeout=2s depth=6209 probe=7/14 band=6132\.\.6287$' }).Count | Should -Be 1
            @($steps | Where-Object { $_ -match 'step docker-logs-tail-fit-result t=\S+s served=6132 deepest-answering=6132 ceiling=6287 probes=7 stop=refused$' }).Count | Should -Be 1
            $out | Should -Match 'lines=2 failover=1 dropped=1 written=1 skipped=0'
            $st = Read-FeState
            $st.Last.Ok | Should -Be $true
            $st.Last.Coherence | Should -Be 'coherent'
            $st.Last.Closure | Should -Be 'closed-by-tail-span-read'
            $st.Last.WatermarkReason | Should -Be 'window-start'
            $st.Last.SpanDepth | Should -Be 6132
            $st.Last.TailCeiling | Should -Be 6287
            $st.Last.FitDepth | Should -Be 6132
            $st.Last.FitProbes | Should -Be 7
            $st.Last.FitStop | Should -Be 'refused'
            (ConvertTo-DockerSinceInstant $st.SinceUtc) | Should -Be (ConvertTo-DockerSinceInstant $w.UntilText)
            $logLines = @((Read-FeShared (Join-Path $script:FeHome 'failover-events.log')) -split "`r?`n" | Where-Object { $_ })
            $logLines.Count | Should -Be 1
        }

        It '#1763: a recorded ceiling alone still chooses the first candidate - a former fit depth below the ladder answering rung is no hint' {
            $w = Initialize-FeHoleFitFixture -SpanDepth 6000 -Hints @{ Fit = 50; Ceiling = 6203 }
            $run = Start-FeCollector -Tag '1763-fit-ceiling-hint'
            $run.Process.WaitForExit(90000) | Should -Be $true
            $run.Process.ExitCode | Should -Be 0
            $out = Read-FeShared $run.Out
            @($out -split "`r?`n" | Where-Object { $_ -match 'step docker-logs-tail-fit t=\S+ timeout=\S+s depth=6202 probe=1/14 band=100\.\.10000$' }).Count | Should -Be 1
            $depths = Get-FeTailDepths (Read-FeShared (Join-Path $script:FeShimDir 'fit_argv.txt'))
            ($depths[0..3] -join ',') | Should -Be '100,10000,100000000,6202'
        }

        It '#1763: a band that is GONE is not searched, and clears the hints; a tick that probed no rung carries them' {
            # No depth is silent any more (fit_ceil.txt absent) and every
            # depth spans: the first rung covers the quiet window, the ladder
            # closes as on any healthy seat - the search has no band to fit.
            $w = Initialize-FeHoleFitFixture -SpanDepth 1 -Ceiling 0 -Hints @{ Fit = 6202; Ceiling = 6203 }
            $run = Start-FeCollector -Tag '1763-fit-band-gone'
            $run.Process.WaitForExit(90000) | Should -Be $true
            $run.Process.ExitCode | Should -Be 0
            $out = Read-FeShared $run.Out
            $out | Should -Match 'coherence=coherent-silent'
            $out | Should -Not -Match 'step docker-logs-tail-fit'
            $st = Read-FeState
            $st.Last.Ok | Should -Be $true
            $st.Last.Closure | Should -Be 'closed-by-tail-span-read'
            $st.Last.SpanDepth | Should -Be 100
            $st.Last.TailCeiling | Should -Be 0
            $st.Last.FitDepth | Should -Be 0
            $st.Last.FitProbes | Should -Be 0
            # the ladder closed the window at its first rung: the search was
            # never started, and the record says so
            $st.Last.FitStop | Should -Be 'not-run'
            $st.TailFitDepth | Should -Be 0
            $st.TailCeiling | Should -Be 0
            # ---- no rung probed at all (the `--tail 1` probe is refused on
            # a non-empty window): the previous hints are the tick's own, and
            # the search's account is zeros and 'not-run', never empty.
            $w = Initialize-FeHoleFitFixture -SpanDepth 6000 -Hints @{ Fit = 6202; Ceiling = 6203 }
            Write-FeShimLines 'tail_out.txt' @()
            Write-FeShimLines 'since_out.txt' @(((Get-FeStamp ($w.Now.AddMinutes(-58))) + ' [Failover] ARMED bucket fit-a (sonnet nominal) ttl=10min'))
            [System.IO.File]::WriteAllText((Join-Path $script:FeShimDir 'tail_exit.txt'), '1')
            [System.IO.File]::WriteAllText((Join-Path $script:FeShimDir 'tail_err.txt'), 'Error response from daemon: probe refused')
            $run = Start-FeCollector -Tag '1763-fit-no-rung'
            $run.Process.WaitForExit(90000) | Should -Be $true
            $run.Process.ExitCode | Should -Be 1
            $out = Read-FeShared $run.Out
            $out | Should -Not -Match 'step docker-logs-tail-slice'
            $out | Should -Not -Match 'step docker-logs-tail-fit '
            @($out -split "`r?`n" | Where-Object { $_ -match '^\[failover-events\] doors: coherence=untested .+ ceiling=0 fit-depth=0 fit-probes=0$' }).Count | Should -Be 1
            $st = Read-FeState
            $st.Last.Ok | Should -Be $false
            # -1 = the ladder was not consulted; door 1's line was read, never journalled
            $st.Last.Door1Lines | Should -Be -1
            $st.Last.LinesSeen | Should -Be 1
            $st.Last.Written | Should -Be 0
            $st.Last.TailCeiling | Should -Be 0
            $st.Last.FitDepth | Should -Be 0
            $st.Last.FitProbes | Should -Be 0
            $st.Last.FitStop | Should -Be 'not-run'
            $st.TailFitDepth | Should -Be 6202
            $st.TailCeiling | Should -Be 6203
            (Test-Path -LiteralPath (Join-Path $script:FeHome 'failover-events.log')) | Should -Be $false
        }

        # ---- #1785: the STALE half of the empty-window ladder -----------------
        # Measured po-2024, 17/12: from 09:30:03Z on, door 1 (the time filter)
        # answered NOTHING for the window; the tail path's rung 10000 reached
        # --until with its oldest line INSIDE the window (it does not span it)
        # and its slice read held lines of the window. The ladder stopped on
        # that rung's `stale` verdict (Test-DockerLogsEmptySlice), $lastAnswer
        # was never recorded and the #1763 band search never opened: 29 of 97
        # ticks were held stale, the longest run 4 h 45 min. At 14:15:01Z the
        # same window closed by a fitted rung at depth 34411. #1785 gives the
        # stale half the quiet half's #1701 guard: a rung that covers the
        # window without spanning it proves nothing, so the ladder goes on; a
        # spanning read closes the window on its lines (as the fitted read
        # did), and when NO read spans, the stale evidence stands (both
        # reaches named, the tick held, exit 1).

        It '#1785 THE 09:30:03Z SHAPE: a stale rung that does not span is recorded and the ladder goes on to its silent edge; the #1763 band search then finds the spanning depth and closes the window on its lines' {
            $w = Initialize-FeHoleFitFixture -SpanDepth 30000 -Ceiling 40000 -ReachDepth 10000
            $now = $w.Now
            # ladder rung 100: a line after the window (does not reach --until).
            # ladder rung 10000: its slice read holds lines of the window door 1
            # lacks, and its depth probe starts INSIDE the window (-58 > --since
            # -60): the stale verdict, converted to "keep looking".
            Write-FeShimLines 'fit_inner_probe_out.txt' @((Get-FeStamp ($now.AddMinutes(-58))) + ' [Request] pid=1 reqN=6 model=x')
            Write-FeShimLines 'fit_inner_out.txt' @(
                ((Get-FeStamp ($now.AddMinutes(-58))) + ' [Request] pid=1 reqN=6 model=x'),
                ((Get-FeStamp ($now.AddMinutes(-57))) + ' [Failover] ARMED bucket 1785-a (sonnet nominal) ttl=10min')
            )
            # the band that spans the window: probe line before --since, slice
            # read = every line of the window
            Write-FeShimLines 'fit_span_out.txt' @((Get-FeStamp ($now.AddMinutes(-61))) + ' [Request] pid=1 reqN=1 model=x')
            Write-FeShimLines 'fit_full_out.txt' @(
                ((Get-FeStamp ($now.AddMinutes(-58))) + ' [Request] pid=1 reqN=6 model=x'),
                ((Get-FeStamp ($now.AddMinutes(-57))) + ' [Failover] ARMED bucket 1785-a (sonnet nominal) ttl=10min'),
                ((Get-FeStamp ($now.AddMinutes(-56))) + ' [Request] pid=1 reqN=7 model=x')
            )
            $run = Start-FeCollector -Tag '1785-0930-shape'
            $run.Process.WaitForExit(90000) | Should -Be $true
            $run.Process.ExitCode | Should -Be 0
            $out = Read-FeShared $run.Out
            $out | Should -Not -Match 'NOT MEASURED'
            $out | Should -Match ' coherence=coherent '
            # the ladder did not stop at the stale rung: it read its rung and
            # went on to its silent edge (100000000), and the band search ran
            $depths = Get-FeTailDepths (Read-FeShared (Join-Path $script:FeShimDir 'fit_argv.txt'))
            ($depths[0..2] -join ',') | Should -Be '100,10000,100000000'
            @($depths | Where-Object { $_ -eq 10000 }).Count | Should -Be 1
            $out | Should -Match 'step docker-logs-tail-fit-result t=\S+s served=34411 deepest-answering=34411 ceiling=40514 probes=14 stop=none(?!\w)'
            $st = Read-FeState
            $st.Last.Ok | Should -Be $true
            $st.Last.Coherence | Should -Be 'coherent'
            $st.Last.CoherenceReason | Should -Match '^closed by the fitted tail read: the newest-K set reaches back to \S+, at-or-before --since'
            $st.Last.Closure | Should -Be 'closed-by-tail-span-read'
            $st.Last.WatermarkReason | Should -Be 'window-start'
            (ConvertTo-DockerSinceInstant $st.SinceUtc) | Should -Be (ConvertTo-DockerSinceInstant $w.UntilText)
            $st.Last.SpanDepth | Should -Be 34411
            $st.Last.TailDepth | Should -Be 34411
            $st.Last.Door2Depth | Should -Be 34411
            $st.Last.Door2StartUtc | Should -Be (Get-FeStamp ($now.AddMinutes(-61)))
            $st.Last.TailCeiling | Should -Be 40514
            $st.Last.FitDepth | Should -Be 34411
            $st.Last.FitProbes | Should -Be 14
            $st.Last.FitStop | Should -Be ''
            $st.Last.Door1Lines | Should -Be 0
            $st.Last.LinesSeen | Should -Be 3
            $st.Last.FailoverLines | Should -Be 1
            $st.Last.Dropped | Should -Be 2
            $st.Last.Written | Should -Be 1
            $logLines = @((Read-FeShared (Join-Path $script:FeHome 'failover-events.log')) -split "`r?`n" | Where-Object { $_ })
            $logLines.Count | Should -Be 1
            $logLines[0] | Should -Match '\[Failover\] ARMED bucket 1785-a'
        }

        It '#1785 SPANNING SHAPE: a stale rung whose newest-K set SPANS the window and whose slice read holds lines of the window closes the window on that read (closed-by-tail-span-read), its lines counted, watermark advanced' {
            # Same window kind as #1454 STALE HALF, but the rung spans: its
            # oldest line (-95) is at-or-before --since (-90). Its slice read
            # holds the 2 lines of the window that door 1 lacks: door 2 read
            # the whole window, so the read IS the window.
            $inv = [System.Globalization.CultureInfo]::InvariantCulture
            $t0 = (Get-Date).ToUniversalTime()
            $now = Initialize-FeBacklogFixture -BacklogMinutes 90 -SliceLines @(
                ((Get-FeStamp ($t0.AddMinutes(-70))) + ' [Failover] ARMED bucket glm-coding (sonnet nominal) ttl=10min'),
                ((Get-FeStamp ($t0.AddMinutes(-69))) + ' [Request] pid=1 reqN=8 model=x')
            )
            Write-FeShimLines 'depth_out.txt' @((Get-FeStamp ($now.AddMinutes(-95))) + ' [Request] pid=1 reqN=7 model=x')

            $run = Start-FeCollector -Tag '1785-span'
            $run.Process.WaitForExit(60000) | Should -Be $true
            $run.Process.ExitCode | Should -Be 0
            $out = Read-FeShared $run.Out
            $out | Should -Not -Match 'NOT MEASURED'
            $out | Should -Match ' coherence=coherent '
            ([regex]::Matches($out, 'step docker-logs-tail-slice ')).Count | Should -Be 1
            $out | Should -Not -Match 'step docker-logs-tail-depth t=\S+ timeout=\S+s depth=0 '
            $out | Should -Match 'step parse t=\S+s lines=2 coherence=coherent'

            $st = Read-FeState
            $st.Last.Ok | Should -Be $true
            $st.Last.Coherence | Should -Be 'coherent'
            $st.Last.CoherenceReason | Should -Match '^closed by the fitted tail read: the newest-K set reaches back to \S+, at-or-before --since'
            $st.Last.Closure | Should -Be 'closed-by-tail-span-read'
            $st.Last.WatermarkReason | Should -Be 'window-start'
            (ConvertTo-DockerSinceInstant $st.SinceUtc) | Should -Be (ConvertTo-DockerSinceInstant ($now.AddMinutes(-60).ToString('yyyy-MM-ddTHH:mm:ss.fffZ', $inv)))
            $st.Last.TailDepth | Should -Be 100
            $st.Last.SpanDepth | Should -Be 100
            $st.Last.Door2Depth | Should -Be 100
            $st.Last.Door2StartUtc | Should -Be (Get-FeStamp ($now.AddMinutes(-95)))
            $st.Last.Door1Lines | Should -Be 0
            $st.Last.LinesSeen | Should -Be 2
            $st.Last.FailoverLines | Should -Be 1
            $st.Last.Dropped | Should -Be 1
            $st.Last.Written | Should -Be 1
            $logLines = @((Read-FeShared (Join-Path $script:FeHome 'failover-events.log')) -split "`r?`n" | Where-Object { $_ })
            $logLines.Count | Should -Be 1
            $logLines[0] | Should -Match '\[Failover\] ARMED bucket glm-coding'
        }

        It '#1785 NO SPANNING READ: the band search runs to its cap and concludes, the whole-log probe finds nothing spanning — the stale evidence of the rung that read the window is restored, both reaches named, exit 1, watermark held' {
            # Every answering depth starts INSIDE the window (the window lies
            # deeper than the tail path reaches): the ladder's stale rung is
            # recorded, the search runs 14 probes and fits nothing, the whole
            # retained log answers nothing. The tick must still end STALE on
            # the rung's evidence - never untested, never a closure.
            $w = Initialize-FeHoleFitFixture -Ceiling 40000 -ReachDepth 10000
            $now = $w.Now
            Write-FeShimLines 'fit_inner_probe_out.txt' @((Get-FeStamp ($now.AddMinutes(-58))) + ' [Request] pid=1 reqN=6 model=x')
            Write-FeShimLines 'fit_inner_out.txt' @(
                ((Get-FeStamp ($now.AddMinutes(-58))) + ' [Request] pid=1 reqN=6 model=x'),
                ((Get-FeStamp ($now.AddMinutes(-57))) + ' [Failover] ARMED bucket 1785-b (sonnet nominal) ttl=10min')
            )
            $run = Start-FeCollector -Tag '1785-no-span'
            $run.Process.WaitForExit(90000) | Should -Be $true
            $run.Process.ExitCode | Should -Be 1
            $out = Read-FeShared $run.Out
            $out | Should -Match 'NOT MEASURED'
            $out | Should -Match 'coherence=stale'
            $out | Should -Match 'step docker-logs-tail-fit-result t=\S+s served=0 deepest-answering=34411 ceiling=40514 probes=14 stop=none(?!\w)'
            $out | Should -Match 'step docker-logs-tail-depth t=\S+ timeout=\S+s depth=0 \(whole retained log\)'

            $st = Read-FeState
            $st.WatermarkReason | Should -Be 'held-since-served-stale-segment'
            (ConvertTo-DockerSinceInstant $st.SinceUtc) | Should -Be (ConvertTo-DockerSinceInstant $w.SinceText)
            $st.Last.Ok | Should -Be $false
            $st.Last.Coherence | Should -Be 'stale'
            $st.Last.CoherenceReason | Should -Match 'tail path holds 2 line\(s\)'
            $st.Last.CoherenceReason | Should -Match 'the time filter stopped at \(no line in the window\), the tail path reaches back to'
            $st.Last.TailDepth | Should -Be 10000
            $st.Last.Door2Depth | Should -Be 10000
            $st.Last.Door2StartUtc | Should -Be (Get-FeStamp ($now.AddMinutes(-58)))
            $st.Last.FitProbes | Should -Be 14
            $st.Last.FitStop | Should -Be ''
            (Test-Path -LiteralPath (Join-Path $script:FeHome 'failover-events.log')) | Should -Be $false
        }

    }
}

Describe 'the docker-logs window is bounded to one slice (#1446)' {
    # An open-ended `--since` window turns one slow (killed) read into a burst:
    # the next window is bigger, not smaller, and only a lucky fast read ends
    # the burst (04/12: 46 of 96 ticks not measured). The close is
    # `until = min(window start, since + SliceMinutes)`; a measured tick moves
    # the watermark to that close, so a backlog catches up one slice per tick.
    BeforeAll {
        $script:BoundCollectorPath = Join-Path $script:ScriptsRoot 'failover-events-collect.ps1'
        $tk = $null; $pe = $null
        $script:BoundAst = [System.Management.Automation.Language.Parser]::ParseFile($script:BoundCollectorPath, [ref]$tk, [ref]$pe)
        $script:BoundParseErrors = @($pe).Count
    }

    It 'until = since + slice when the backlog is deeper than a slice' {
        (Get-FailoverWindowUntil -SinceUtc '2026-12-04T20:00:00.000Z' -WindowStartUtc '2026-12-04T22:00:00.000Z' -SliceMinutes 15) | Should -Be '2026-12-04T20:15:00.000Z'
    }

    It 'an up-to-date collector keeps the old window shape: until IS the pre-invocation instant' {
        (Get-FailoverWindowUntil -SinceUtc '2026-12-04T21:50:00.000Z' -WindowStartUtc '2026-12-04T22:00:00.000Z' -SliceMinutes 15) | Should -Be '2026-12-04T22:00:00.000Z'
    }

    It 'the boundary is inclusive-safe: since + slice == start still closes at the start' {
        (Get-FailoverWindowUntil -SinceUtc '2026-12-04T21:45:00.000Z' -WindowStartUtc '2026-12-04T22:00:00.000Z' -SliceMinutes 15) | Should -Be '2026-12-04T22:00:00.000Z'
    }

    It 'an unreadable since, a future since or a non-positive slice never invents an earlier close' {
        (Get-FailoverWindowUntil -SinceUtc 'not-a-date' -WindowStartUtc '2026-12-04T22:00:00.000Z' -SliceMinutes 15) | Should -Be '2026-12-04T22:00:00.000Z'
        (Get-FailoverWindowUntil -SinceUtc '2026-12-05T23:00:00.000Z' -WindowStartUtc '2026-12-04T22:00:00.000Z' -SliceMinutes 15) | Should -Be '2026-12-04T22:00:00.000Z'
        (Get-FailoverWindowUntil -SinceUtc '2026-12-04T20:00:00.000Z' -WindowStartUtc '2026-12-04T22:00:00.000Z' -SliceMinutes 0) | Should -Be '2026-12-04T22:00:00.000Z'
    }

    It 'the window start is returned AS GIVEN, not re-rendered (non-canonical start, boundary input)' {
        # since + slice == start exactly, and the start is written in a form
        # ToString() would not produce: the close must come back as the
        # caller's own string, or an up-to-date collector's watermark is
        # silently re-rendered behind its back. A `-le` mutant on the boundary
        # comparison SURVIVES every canonical pin above; this input is what
        # kills it (the mutant answers 2026-12-04T22:00:00.000Z).
        (Get-FailoverWindowUntil -SinceUtc '2026-12-04T21:45:00Z' -WindowStartUtc '2026-12-04T22:00:00Z' -SliceMinutes 15) | Should -Be '2026-12-04T22:00:00Z'
    }

    It 'the slice default is STRICTLY above the schedule the header registers (/mo N) -- collector AND module, a whole multiple' {
        # At slice == schedule a backlog never closes: every tick adds one
        # cadence of new lines and takes one slice (#1454 review, 05/12). The
        # old pin here read "equal to /mo N", and it was the pin OF the defect.
        # The default stays a whole multiple of the schedule, so an on-time
        # tick keeps landing on the cadence grid.
        $collectorText = Get-Content -LiteralPath $script:BoundCollectorPath -Raw
        $moduleText = Get-Content -LiteralPath (Join-Path $script:ScriptsRoot 'lib\claudish-engine.psm1') -Raw
        $mo = [int][regex]::Match($collectorText, '/sc minute /mo (\d+)').Groups[1].Value
        $mo | Should -BeGreaterThan 0
        $collectorSlice = [int][regex]::Match($collectorText, '\[int\]\$SliceMinutes\s*=\s*(\d+)').Groups[1].Value
        $moduleSlice = [int][regex]::Match($moduleText, '\[int\]\$SliceMinutes\s*=\s*(\d+)').Groups[1].Value
        $collectorSlice | Should -Be $moduleSlice
        $collectorSlice | Should -BeGreaterThan $mo
        ($collectorSlice % $mo) | Should -Be 0
    }

    It 'a backlog goes DOWN tick after tick at the DEFAULT slice (at slice == schedule it never moves)' {
        # Pure walk of the watermark, one tick = one call: every tick reads
        # [since, until) and moves to the close. Six hours behind, on time.
        $inv = [System.Globalization.CultureInfo]::InvariantCulture
        $styles = [System.Globalization.DateTimeStyles]::AssumeUniversal -bor [System.Globalization.DateTimeStyles]::AdjustToUniversal
        $scheduleMin = [int][regex]::Match((Get-Content -LiteralPath $script:BoundCollectorPath -Raw), '/sc minute /mo (\d+)').Groups[1].Value
        $t0 = [datetime]::Parse('2026-12-05T00:00:00.000Z', $inv, $styles)
        $since = $t0.AddHours(-6).ToString('yyyy-MM-ddTHH:mm:ss.fffZ', $inv)
        $remaining = @()
        for ($tick = 1; $tick -le 40; $tick++) {
            $start = $t0.AddMinutes($scheduleMin * $tick)
            $until = Get-FailoverWindowUntil -SinceUtc $since -WindowStartUtc ($start.ToString('yyyy-MM-ddTHH:mm:ss.fffZ', $inv))
            $remaining += ($start - [datetime]::Parse($until, $inv, $styles)).TotalMinutes
            $since = $until
        }
        # one cadence net per tick while there is a backlog
        $remaining[0] | Should -Be (360 - $scheduleMin)
        for ($i = 1; $i -lt $remaining.Count; $i++) {
            if ($remaining[$i - 1] -gt 0) { ($remaining[$i] -lt $remaining[$i - 1]) | Should -Be $true -Because ('tick {0} left {1} min, the tick before left {2}' -f ($i + 1), $remaining[$i], $remaining[$i - 1]) }
        }
        # caught up in 360 / schedule ticks, and it stays caught up
        @($remaining | Where-Object { $_ -gt 0.001 }).Count | Should -Be ((360 / $scheduleMin) - 1)
    }

    It 'the collector CLOSES its window with --until and moves the watermark to that close (red if --until goes away)' {
        $script:BoundParseErrors | Should -Be 0
        $withSince = @($script:BoundAst.FindAll({ param($x) $x -is [System.Management.Automation.Language.CommandAst] -and $x.GetCommandName() -eq 'Invoke-DockerEventsBounded' }, $true) |
            Where-Object { $_.Extent.Text -match "'--since'" })
        # the window read, the tail-path slice read of #1454, the #1701 door-2
        # cross-read and the forward probe, plus the #1763 fitted band-search
        # slice read: ALL closed
        $withSince.Count | Should -Be 5
        foreach ($c in $withSince) {
            $c.Extent.Text | Should -Match '--until.,\s*(\$(untilUtc|probeUntil)|\[string\]\$bracket\.AfterUtc)'
        }
        $logs = @($withSince | Where-Object { $_.Extent.Text -notmatch "'--tail'" -and $_.Extent.Text -match "'--since',\s*\`$sinceUtc" })
        $logs.Count | Should -Be 1
        $w = @($script:BoundAst.FindAll({ param($x) $x -is [System.Management.Automation.Language.CommandAst] -and $x.GetCommandName() -eq 'Get-FailoverNextSince' }, $true))
        $w.Count | Should -Be 1
        $w[0].Extent.Text | Should -Match '-WindowStartUtc\s+\$untilUtc'
    }

    It 'the window close uses the ADAPTIVE slice, not the raw parameter (#1605 - red if the state value is bypassed)' {
        $calls = @($script:BoundAst.FindAll({ param($x) $x -is [System.Management.Automation.Language.CommandAst] -and $x.GetCommandName() -eq 'Get-FailoverWindowUntil' }, $true))
        $calls.Count | Should -Be 1
        $calls[0].Extent.Text | Should -Match '-SliceMinutes\s+\$currentSlice'
    }

    It 'the glue feeds the kill flag, the verdict, the saturation and the ROOM into the slice decision and PERSISTS it (#1605)' {
        $calls = @($script:BoundAst.FindAll({ param($x) $x -is [System.Management.Automation.Language.CommandAst] -and $x.GetCommandName() -eq 'Get-FailoverNextSlice' }, $true))
        $calls.Count | Should -Be 1
        foreach ($p in @('CurrentSlice', 'DefaultSlice', 'MinSlice', 'LogsKilled', 'Measured', 'SliceSaturated', 'RoomToDouble', 'BudgetExhausted', 'BudgetExhaustedAfterRead')) {
            $calls[0].Extent.Text | Should -Match ('-' + $p + '\s+\$')
        }
        $text = [System.IO.File]::ReadAllText($script:BoundCollectorPath)
        # the state carries it across runs, and the record names both integers
        ($text -match 'Add-Member NoteProperty SliceMinutes') | Should -Be $true
        ($text -match 'NextSliceMinutes') | Should -Be $true
        # the room to double is judged on TWICE the read's own duration against
        # the bound that read WAS GIVEN (never the cap: a short remaining budget
        # must not lend room it does not have), and on nothing else: exactly
        # two assignment sites, the initial value and that one expression
        ([regex]::Matches($text, [regex]::Escape('$roomToDouble = $false'))).Count | Should -Be 1
        ([regex]::Matches($text, [regex]::Escape('$roomToDouble = ((2 * $logsReadSec) -le $logsBound.TimeoutSec)'))).Count | Should -Be 1
        ([regex]::Matches($text, '\$roomToDouble\s*=[^=]')).Count | Should -Be 2
        # ONLY the killed-read site sets the flag: a refused docker or an
        # inconclusive probe must not shrink the window (one occurrence).
        ([regex]::Matches($text, '\$logsKilled = \$true')).Count | Should -Be 1
        ($text -match '\$res\.Ok = \$false\s*\r?\n\s*\$logsKilled = \$true') | Should -Be $true
        # #1796: the two budget inputs are wired by VALUE, not to a constant -
        # the loose '-Param\s+\$' above would accept '-BudgetExhausted $false'
        $calls[0].Extent.Text | Should -Match '-BudgetExhausted\s+\$budgetExhausted\b'
        $calls[0].Extent.Text | Should -Match '-BudgetExhaustedAfterRead\s+\$budgetExhaustedAfterRead\b'
        # and the after-read flag is the conjunction of its two terms, assigned
        # at ONE site: a read that never ran ($res.Ok false) is not a width,
        # and a tick that never ran out of budget is not one either
        ([regex]::Matches($text, '\$budgetExhaustedAfterRead\s*=[^=]')).Count | Should -Be 1
        ([regex]::Matches($text, [regex]::Escape('$budgetExhaustedAfterRead = ($res.Ok -and $budgetExhausted)'))).Count | Should -Be 1
    }

    It 'the glue feeds the slice decision the width of the window it read, taken from the module and computed nowhere else (#1614)' {
        # The width computed at the call site IS the fix. A reversed
        # subtraction, or a parse that always lands in its catch, reverts to
        # the legacy halving with every behavioural pin green - so the shape
        # of the call is pinned, bound by bound.
        $decision = { param($x) $x -is [System.Management.Automation.Language.CommandAst] -and $x.GetCommandName() -eq 'Get-FailoverNextSlice' }
        $widthOf = { param($x) $x -is [System.Management.Automation.Language.CommandAst] -and $x.GetCommandName() -eq 'Get-FailoverWindowMinutes' }
        $calls = @($script:BoundAst.FindAll($decision, $true))
        $calls.Count | Should -Be 1
        $calls[0].Extent.Text | Should -Match '-EffectiveMinutes\s+\(\s*Get-FailoverWindowMinutes\s+-SinceUtc\s+\$sinceUtc\s+-UntilUtc\s+\$untilUtc\s*\)\s*$'
        @($calls[0].FindAll($widthOf, $true)).Count | Should -Be 1
        # ONE site in the whole glue: no second computation of the same width
        @($script:BoundAst.FindAll($widthOf, $true)).Count | Should -Be 1
        # and no instant subtracted from another for that decision
        $subtract = { param($x) $x -is [System.Management.Automation.Language.BinaryExpressionAst] -and $x.Operator -eq [System.Management.Automation.Language.TokenKind]::Minus -and $x.Left.Extent.Text -match '::Parse\(' -and $x.Right.Extent.Text -match '::Parse\(' }
        @($script:BoundAst.FindAll($subtract, $true)).Count | Should -Be 0
    }
}

Describe 'the right edge of an up-to-date window settles (#1807)' {
    # On the hub, 18/12 15:46-20:01Z, every up-to-date tick closed its window
    # AT its own start and ended `doors-disagree`: door 2, read seconds later,
    # held 1 to 20 lines of the window that door 1 lacked. Eight ticks of
    # twenty wrote nothing; every window bounded in the past closed. The
    # close is now held SettleSeconds behind the window start, and the
    # saturation of the slice is read against that SAME edge - against the
    # raw start every up-to-date tick would say it left backlog behind.
    BeforeAll {
        $script:SettleCollectorPath = Join-Path $script:ScriptsRoot 'failover-events-collect.ps1'
        $script:SettleText = Get-Content -LiteralPath $script:SettleCollectorPath -Raw
        $settleTk = $null; $settlePe = $null
        $script:SettleAst = [System.Management.Automation.Language.Parser]::ParseFile($script:SettleCollectorPath, [ref]$settleTk, [ref]$settlePe)
    }

    It 'an up-to-date window is closed SettleSeconds BEFORE its window start' {
        # The hub's own shape: since = the previous tick's start (:31:02),
        # the tick starts at :01:03. The old close was :01:02, a second old.
        (Get-FailoverWindowUntil -SinceUtc '2026-12-18T15:31:02.000Z' -WindowStartUtc '2026-12-18T16:01:03.000Z' -SliceMinutes 30 -SettleSeconds 60) | Should -Be '2026-12-18T16:00:03.000Z'
    }

    It 'a backlog window is unchanged: its close is a slice old already' {
        # 1 h 45 min in the past
        (Get-FailoverWindowUntil -SinceUtc '2026-12-04T20:00:00.000Z' -WindowStartUtc '2026-12-04T22:00:00.000Z' -SliceMinutes 15 -SettleSeconds 60) | Should -Be '2026-12-04T20:15:00.000Z'
        # 61 s in the past: more than the settle, unchanged
        (Get-FailoverWindowUntil -SinceUtc '2026-12-04T21:43:59.000Z' -WindowStartUtc '2026-12-04T22:00:00.000Z' -SliceMinutes 15 -SettleSeconds 60) | Should -Be '2026-12-04T21:58:59.000Z'
    }

    It 'a slice close that falls INSIDE the settle band is pulled back to the settled edge' {
        # since + slice is 30 s before the window start
        (Get-FailoverWindowUntil -SinceUtc '2026-12-04T21:44:30.000Z' -WindowStartUtc '2026-12-04T22:00:00.000Z' -SliceMinutes 15 -SettleSeconds 60) | Should -Be '2026-12-04T21:59:00.000Z'
        # exactly on the settled edge: the same instant, whichever bound names it
        (Get-FailoverWindowUntil -SinceUtc '2026-12-04T21:44:00.000Z' -WindowStartUtc '2026-12-04T22:00:00.000Z' -SliceMinutes 15 -SettleSeconds 60) | Should -Be '2026-12-04T21:59:00.000Z'
    }

    It 'the close never moves before the watermark: a window narrower than the settle is closed untrimmed' {
        # 30 s of window under a 60 s settle - trimmed, the close would land
        # before --since. It is closed as before, at the window start as given.
        (Get-FailoverWindowUntil -SinceUtc '2026-12-04T21:59:30.000Z' -WindowStartUtc '2026-12-04T22:00:00.000Z' -SliceMinutes 15 -SettleSeconds 60) | Should -Be '2026-12-04T22:00:00.000Z'
    }

    It 'no settle is the OLD close, byte for byte (0, a negative value, the parameter left out)' {
        foreach ($s in @(0, -60)) {
            (Get-FailoverWindowUntil -SinceUtc '2026-12-04T21:50:00.000Z' -WindowStartUtc '2026-12-04T22:00:00.000Z' -SliceMinutes 15 -SettleSeconds $s) | Should -Be '2026-12-04T22:00:00.000Z'
            (Get-FailoverWindowUntil -SinceUtc '2026-12-04T21:45:00Z' -WindowStartUtc '2026-12-04T22:00:00Z' -SliceMinutes 15 -SettleSeconds $s) | Should -Be '2026-12-04T22:00:00Z'
            (Get-FailoverWindowUntil -SinceUtc '2026-12-04T20:00:00.000Z' -WindowStartUtc '2026-12-04T22:00:00.000Z' -SliceMinutes 15 -SettleSeconds $s) | Should -Be '2026-12-04T20:15:00.000Z'
        }
        (Get-FailoverWindowUntil -SinceUtc '2026-12-04T21:50:00.000Z' -WindowStartUtc '2026-12-04T22:00:00.000Z' -SliceMinutes 15) | Should -Be '2026-12-04T22:00:00.000Z'
    }

    It 'with a settle the fallbacks are the old ones: the window start as given' {
        (Get-FailoverWindowUntil -SinceUtc 'not-a-date' -WindowStartUtc '2026-12-04T22:00:00.000Z' -SliceMinutes 15 -SettleSeconds 60) | Should -Be '2026-12-04T22:00:00.000Z'
        (Get-FailoverWindowUntil -SinceUtc '2026-12-05T23:00:00.000Z' -WindowStartUtc '2026-12-04T22:00:00.000Z' -SliceMinutes 15 -SettleSeconds 60) | Should -Be '2026-12-04T22:00:00.000Z'
        (Get-FailoverWindowUntil -SinceUtc '2026-12-04T20:00:00.000Z' -WindowStartUtc '2026-12-04T22:00:00.000Z' -SliceMinutes 0 -SettleSeconds 60) | Should -Be '2026-12-04T22:00:00.000Z'
    }

    It 'an up-to-date tick closed by the settle is NOT a saturated slice; a backlog tick still is' {
        $start = '2026-12-18T16:01:03.000Z'
        $upToDate = Get-FailoverWindowUntil -SinceUtc '2026-12-18T15:31:02.000Z' -WindowStartUtc $start -SliceMinutes 30 -SettleSeconds 60
        $upToDate | Should -Be '2026-12-18T16:00:03.000Z'
        (Test-FailoverSliceSaturated -UntilUtc $upToDate -WindowStartUtc $start -SettleSeconds 60) | Should -Be $false
        $backlog = Get-FailoverWindowUntil -SinceUtc '2026-12-18T13:31:02.000Z' -WindowStartUtc $start -SliceMinutes 30 -SettleSeconds 60
        $backlog | Should -Be '2026-12-18T14:01:02.000Z'
        (Test-FailoverSliceSaturated -UntilUtc $backlog -WindowStartUtc $start -SettleSeconds 60) | Should -Be $true
    }

    It 'a close exactly on the settled edge is not a saturation (the slice did not close it)' {
        $until = Get-FailoverWindowUntil -SinceUtc '2026-12-04T21:44:00.000Z' -WindowStartUtc '2026-12-04T22:00:00.000Z' -SliceMinutes 15 -SettleSeconds 60
        $until | Should -Be '2026-12-04T21:59:00.000Z'
        (Test-FailoverSliceSaturated -UntilUtc $until -WindowStartUtc '2026-12-04T22:00:00.000Z' -SettleSeconds 60) | Should -Be $false
    }

    It 'without a settle the saturation is the OLD comparison, on the same strings' {
        (Test-FailoverSliceSaturated -UntilUtc '2026-12-04T22:00:00Z' -WindowStartUtc '2026-12-04T22:00:00Z') | Should -Be $false
        (Test-FailoverSliceSaturated -UntilUtc '2026-12-04T20:15:00.000Z' -WindowStartUtc '2026-12-04T22:00:00.000Z') | Should -Be $true
        # a close 60 s before the start IS a slice close when nothing settles
        (Test-FailoverSliceSaturated -UntilUtc '2026-12-04T21:59:00.000Z' -WindowStartUtc '2026-12-04T22:00:00.000Z' -SettleSeconds 0) | Should -Be $true
        (Test-FailoverSliceSaturated -UntilUtc '2026-12-04T21:59:00.000Z' -WindowStartUtc '2026-12-04T22:00:00.000Z' -SettleSeconds -60) | Should -Be $true
    }

    It 'a window start that cannot be parsed compares against the start as given; an empty one is never saturated' {
        $until = Get-FailoverWindowUntil -SinceUtc '2026-12-04T21:50:00.000Z' -WindowStartUtc 'not-a-date' -SliceMinutes 15 -SettleSeconds 60
        $until | Should -Be 'not-a-date'
        (Test-FailoverSliceSaturated -UntilUtc $until -WindowStartUtc 'not-a-date' -SettleSeconds 60) | Should -Be $false
        (Test-FailoverSliceSaturated -UntilUtc '' -WindowStartUtc '' -SettleSeconds 60) | Should -Be $false
    }

    It 'through the slice decision: the up-to-date tick RESETS the slice, the backlog tick holds or grows it' {
        # The trap this guard exists for: read against the raw window start,
        # the settled close says "backlog left behind" on every up-to-date
        # tick, Get-FailoverNextSlice never takes its reset branch, and a
        # seat on a 10-minute rung stays there - 5 minutes further behind
        # per tick.
        $start = '2026-12-18T16:01:03.000Z'
        $cases = @(
            @{ Name = 'up-to-date'; Since = '2026-12-18T15:31:02.000Z'; Room = $false; Expect = 'reset-to-default'; Next = 30 },
            @{ Name = 'up-to-date, with room'; Since = '2026-12-18T15:31:02.000Z'; Room = $true; Expect = 'reset-to-default'; Next = 30 },
            @{ Name = 'backlog'; Since = '2026-12-18T15:00:00.000Z'; Room = $false; Expect = 'held-no-room-to-double'; Next = 10 },
            @{ Name = 'backlog, with room'; Since = '2026-12-18T15:00:00.000Z'; Room = $true; Expect = 'grown-after-clean-slice'; Next = 20 }
        )
        foreach ($case in $cases) {
            $until = Get-FailoverWindowUntil -SinceUtc $case.Since -WindowStartUtc $start -SliceMinutes 30 -SettleSeconds 60
            $sat = Test-FailoverSliceSaturated -UntilUtc $until -WindowStartUtc $start -SettleSeconds 60
            $next = Get-FailoverNextSlice -CurrentSlice 10 -DefaultSlice 30 -MinSlice 5 -Measured $true -SliceSaturated $sat -RoomToDouble $case.Room
            $next.Reason | Should -Be $case.Expect -Because ('{0}: until {1}' -f $case.Name, $until)
            $next.SliceMinutes | Should -Be $case.Next -Because $case.Name
        }
    }

    It 'a pure walk of the watermark with the settle: the catch-up costs nothing, then the watermark rides exactly the settle behind' {
        # Six hours behind, on time, 40 ticks. Ticks 1-23 are backlog ticks
        # and must close EXACTLY as they do without a settle (the settle must
        # not slow a catch-up down); from then on each tick leaves the settle
        # and only the settle - no hole: every window starts where the
        # previous one closed.
        $inv = [System.Globalization.CultureInfo]::InvariantCulture
        $styles = [System.Globalization.DateTimeStyles]::AssumeUniversal -bor [System.Globalization.DateTimeStyles]::AdjustToUniversal
        $scheduleMin = [int][regex]::Match($script:SettleText, '/sc minute /mo (\d+)').Groups[1].Value
        $t0 = [datetime]::Parse('2026-12-05T00:00:00.000Z', $inv, $styles)
        $sincePlain = $t0.AddHours(-6).ToString('yyyy-MM-ddTHH:mm:ss.fffZ', $inv)
        $sinceSettled = $sincePlain
        $behind = @()
        $sameUntil = 0
        for ($tick = 1; $tick -le 40; $tick++) {
            $startText = $t0.AddMinutes($scheduleMin * $tick).ToString('yyyy-MM-ddTHH:mm:ss.fffZ', $inv)
            $plain = Get-FailoverWindowUntil -SinceUtc $sincePlain -WindowStartUtc $startText
            $settled = Get-FailoverWindowUntil -SinceUtc $sinceSettled -WindowStartUtc $startText -SettleSeconds 60
            $behind += [Math]::Round(($t0.AddMinutes($scheduleMin * $tick) - [datetime]::Parse($settled, $inv, $styles)).TotalMinutes, 3)
            if ($behind[-1] -gt 1) { if ($settled -eq $plain) { $sameUntil++ } }
            $sincePlain = $plain
            $sinceSettled = $settled
        }
        # every backlog tick closed as without the settle
        $sameUntil | Should -Be ((360 / $scheduleMin) - 1)
        # caught up in the same number of ticks, and then exactly the settle
        @($behind | Where-Object { $_ -gt 1.001 }).Count | Should -Be ((360 / $scheduleMin) - 1)
        # the first tick starts one cadence after t0 and reads a whole slice
        $behind[0] | Should -Be ((360 - 30) + $scheduleMin)
        for ($i = $behind.Count - 16; $i -lt $behind.Count; $i++) { $behind[$i] | Should -Be 1 }
    }

    It 'the glue hands the knob to the close and reads the saturation off the module - nowhere else (#1807)' {
        # Bound by bound. `-SettleSeconds 0`, a literal, or the parameter
        # left out at either call silently reverts one half of the fix; the
        # inline comparison of the raw window start is the other trap.
        $closeCalls = @($script:SettleAst.FindAll({ param($x) $x -is [System.Management.Automation.Language.CommandAst] -and $x.GetCommandName() -eq 'Get-FailoverWindowUntil' }, $true))
        $closeCalls.Count | Should -Be 1
        $closeCalls[0].Extent.Text | Should -Match '-SettleSeconds\s+\$SettleSeconds\s*$'
        $satCalls = @($script:SettleAst.FindAll({ param($x) $x -is [System.Management.Automation.Language.CommandAst] -and $x.GetCommandName() -eq 'Test-FailoverSliceSaturated' }, $true))
        $satCalls.Count | Should -Be 1
        # bound by bound, and ASSIGNED to the variable the slice decision reads
        $satCalls[0].Extent.Text | Should -Be 'Test-FailoverSliceSaturated -UntilUtc $untilUtc -WindowStartUtc $windowStartUtc -SettleSeconds $SettleSeconds'
        $satAssign = $satCalls[0].Parent
        while ($satAssign -and $satAssign -isnot [System.Management.Automation.Language.AssignmentStatementAst]) { $satAssign = $satAssign.Parent }
        ($satAssign -is [System.Management.Automation.Language.AssignmentStatementAst]) | Should -Be $true
        ([string]$satAssign.Operator) | Should -Be 'Equals'
        $satAssign.Left.Extent.Text | Should -Be '$sliceSaturated'
        ([regex]::Matches($script:SettleText, '\$sliceSaturated\s*=[^=]')).Count | Should -Be 1
        ([regex]::Matches($script:SettleText, [regex]::Escape('CompareOrdinal($untilUtc, $windowStartUtc)'))).Count | Should -Be 0
    }

    It 'each tick record carries the settle it ran with (a seat reads the value by VALUE)' {
        ([regex]::Matches($script:SettleText, '(?m)^\s+SettleSeconds\s*=\s*\$SettleSeconds\s*\r?$')).Count | Should -Be 1
    }

    It 'the collector default is ON and far below one cadence; both module functions default to the old shape' {
        $mo = [int][regex]::Match($script:SettleText, '/sc minute /mo (\d+)').Groups[1].Value
        $mo | Should -BeGreaterThan 0
        $default = [int][regex]::Match($script:SettleText, '\[int\]\$SettleSeconds\s*=\s*(\d+)').Groups[1].Value
        # off by default = the defect back; a whole cadence = no up-to-date
        # window ever wider than the settle, so never trimmed: the defect too
        $default | Should -BeGreaterThan 0
        ($default -lt ($mo * 60)) | Should -Be $true
        $moduleText = Get-Content -LiteralPath $script:ModulePath -Raw
        @([regex]::Matches($moduleText, '\[int\]\$SettleSeconds\s*=\s*(\d+)') | ForEach-Object { $_.Groups[1].Value }) | Should -Be @('0', '0')
    }
}

Describe 'Get-FailoverWindowMinutes (the width a read was actually given, #1614)' {
    # An up-to-date collector closes its window at the window start, shorter
    # than the slice. This is the one place the width of THAT window is
    # computed, so that a killed short window shrinks the next one by its own
    # width; -1 tells the slice decision to keep the legacy halving.
    It 'returns the width in minutes, and -1 for any width it cannot trust' {
        (Get-FailoverWindowMinutes -SinceUtc '2026-12-11T08:00:00.000Z' -UntilUtc '2026-12-11T08:12:00.000Z') | Should -Be 12
        (Get-FailoverWindowMinutes -SinceUtc '2026-12-11T08:00:00.000Z' -UntilUtc '2026-12-11T10:00:00.000Z') | Should -Be 120
        (Get-FailoverWindowMinutes -SinceUtc '2026-12-11T08:00:00.000Z' -UntilUtc '2026-12-11T08:00:15.000Z') | Should -Be 0.25
        # both bounds at the same instant: a real width of zero, not the sentinel
        (Get-FailoverWindowMinutes -SinceUtc '2026-12-11T08:00:00.000Z' -UntilUtc '2026-12-11T08:00:00.000Z') | Should -Be 0
    }

    It 'reads the bounds invariant: the seat locale does not move them' {
        $wide = Get-FailoverWindowMinutes -SinceUtc '2026-12-11T23:30:00.000Z' -UntilUtc '2026-12-12T00:15:00.000Z'
        $wide | Should -Be 45
        $prev = [System.Threading.Thread]::CurrentThread.CurrentCulture
        try {
            [System.Threading.Thread]::CurrentThread.CurrentCulture = [System.Globalization.CultureInfo]::GetCultureInfo('fr-FR')
            (Get-FailoverWindowMinutes -SinceUtc '2026-12-11T23:30:00.000Z' -UntilUtc '2026-12-12T00:15:00.000Z') | Should -Be 45
        } finally {
            [System.Threading.Thread]::CurrentThread.CurrentCulture = $prev
        }
    }

    It 'an unparsable bound is no width at all: -1, never 0 and never a throw' {
        (Get-FailoverWindowMinutes -SinceUtc '2026-12-11T08:00:00.000Z' -UntilUtc 'not-a-date') | Should -Be -1
        (Get-FailoverWindowMinutes -SinceUtc '2026-12-11T08:00:00.000Z' -UntilUtc '') | Should -Be -1
        (Get-FailoverWindowMinutes -SinceUtc '' -UntilUtc '2026-12-11T08:12:00.000Z') | Should -Be -1
        (Get-FailoverWindowMinutes -SinceUtc '' -UntilUtc '') | Should -Be -1
    }

    It 'an upper bound before the lower one is no width either: -1' {
        (Get-FailoverWindowMinutes -SinceUtc '2026-12-11T08:12:00.000Z' -UntilUtc '2026-12-11T08:00:00.000Z') | Should -Be -1
    }
}

Describe 'Get-FailoverNextSlice (the slice adapts to the read rate, #1605)' {
    # Measured on the hub, 09/12 03:44Z: 31 consecutive ticks on ONE 30-minute
    # slice, each killed at its 60 s bound (895 to 11 102 of 13 608 lines
    # delivered, 15 to 185 lines/s). A killed read holds the watermark, so the
    # same window was re-read for 7.5 h. The slice is now a state: halved after
    # a kill, doubled back only by a clean saturated read that finished with
    # room to spare, reset once the collector reads its own window - and left
    # alone by every other not-measured verdict. Pure, so each decision has
    # its own pin.

    It 'a killed short window shrinks the next actual window in one tick (#1614)' {
        $since = '2026-12-11T08:00:00.000Z'
        $until = '2026-12-11T08:12:00.000Z'
        # the width comes from the module, the same call the glue makes
        $width = Get-FailoverWindowMinutes -SinceUtc $since -UntilUtc $until
        $width | Should -Be 12
        $next = Get-FailoverNextSlice -CurrentSlice 30 -DefaultSlice 30 -MinSlice 5 -LogsKilled $true -Measured $false -EffectiveMinutes $width
        $next.SliceMinutes | Should -Be 6
        $nextUntil = Get-FailoverWindowUntil -SinceUtc $since -WindowStartUtc '2026-12-11T08:27:00.000Z' -SliceMinutes $next.SliceMinutes
        $nextUntil | Should -Be '2026-12-11T08:06:00.000Z'
        (Get-FailoverNextSlice -CurrentSlice 30 -MinSlice 5 -LogsKilled $true -EffectiveMinutes 3).SliceMinutes | Should -Be 5
        (Get-FailoverNextSlice -CurrentSlice 30 -MinSlice 5 -LogsKilled $true -EffectiveMinutes 60).SliceMinutes | Should -Be 15
    }

    It 'a kill on a window of ZERO width goes to the floor: an already empty window has nothing left to halve (#1614)' {
        (Get-FailoverNextSlice -CurrentSlice 30 -MinSlice 5 -LogsKilled $true -EffectiveMinutes 0).SliceMinutes | Should -Be 5
    }

    It 'a read KILLED at its bound halves the slice: 30 -> 15 -> 7 -> the ladder floors, it never rounds up' {
        $r = Get-FailoverNextSlice -CurrentSlice 30 -DefaultSlice 30 -MinSlice 5 -LogsKilled $true -Measured $false -SliceSaturated $true
        $r.SliceMinutes | Should -Be 15
        $r.Reason | Should -Be 'halved-after-killed-read'
        (Get-FailoverNextSlice -CurrentSlice 15 -DefaultSlice 30 -MinSlice 5 -LogsKilled $true -Measured $false).SliceMinutes | Should -Be 7
    }

    It 'halving stops at the floor: 7 -> 5 (not 3), and 5 stays 5 under its own reason' {
        (Get-FailoverNextSlice -CurrentSlice 7 -DefaultSlice 30 -MinSlice 5 -LogsKilled $true -Measured $false).SliceMinutes | Should -Be 5
        $r = Get-FailoverNextSlice -CurrentSlice 5 -DefaultSlice 30 -MinSlice 5 -LogsKilled $true -Measured $false
        $r.SliceMinutes | Should -Be 5
        $r.Reason | Should -Be 'held-at-floor-after-killed-read'
    }

    It 'a CLEAN saturated tick with ROOM doubles it back, never above the default: 5 -> 10 -> 20 -> 30 -> 30' {
        $s = 5
        foreach ($expected in @(10, 20, 30, 30)) {
            $r = Get-FailoverNextSlice -CurrentSlice $s -DefaultSlice 30 -MinSlice 5 -LogsKilled $false -Measured $true -SliceSaturated $true -RoomToDouble $true
            $r.SliceMinutes | Should -Be $expected
            $s = $r.SliceMinutes
        }
        (Get-FailoverNextSlice -CurrentSlice 30 -DefaultSlice 30 -MinSlice 5 -Measured $true -SliceSaturated $true -RoomToDouble $true).Reason | Should -Be 'held-at-default'
    }

    It 'a CLEAN saturated tick with NO room HOLDS - and room is not the default' {
        $r = Get-FailoverNextSlice -CurrentSlice 15 -DefaultSlice 30 -MinSlice 5 -LogsKilled $false -Measured $true -SliceSaturated $true -RoomToDouble $false
        $r.SliceMinutes | Should -Be 15
        $r.Reason | Should -Be 'held-no-room-to-double'
        (Get-FailoverNextSlice -CurrentSlice 15 -DefaultSlice 30 -MinSlice 5 -Measured $true -SliceSaturated $true).SliceMinutes | Should -Be 15
        # every rung of the ladder: no room, no climb
        (Get-FailoverNextSlice -CurrentSlice 10 -DefaultSlice 30 -MinSlice 5 -Measured $true -SliceSaturated $true -RoomToDouble $false).SliceMinutes | Should -Be 10
    }

    It 'the measured night, tick by tick: 30 killed, 15 clean but slow - and 15 STAYS (no ping-pong) until a read shows room' {
        # Doubling on any clean saturated tick walks 30 -> 15 -> 30 -> 15...:
        # one tick in two not measured, the backlog growing 7.5 min per tick
        # where holding at 15 breaks even.
        $s = 30
        $path = @()
        $r = Get-FailoverNextSlice -CurrentSlice $s -DefaultSlice 30 -MinSlice 5 -LogsKilled $true -Measured $false
        $s = $r.SliceMinutes; $path += $s
        foreach ($i in 1..4) {
            $r = Get-FailoverNextSlice -CurrentSlice $s -DefaultSlice 30 -MinSlice 5 -LogsKilled $false -Measured $true -SliceSaturated $true -RoomToDouble $false
            $s = $r.SliceMinutes; $path += $s
        }
        ($path -join ',') | Should -Be '15,15,15,15,15'
        # the rate recovers: the half-slice read now finishes in a quarter of
        # its bound, the whole one is projected to fit, and it is re-entered
        $r = Get-FailoverNextSlice -CurrentSlice 15 -DefaultSlice 30 -MinSlice 5 -LogsKilled $false -Measured $true -SliceSaturated $true -RoomToDouble $true
        $r.SliceMinutes | Should -Be 30
        $r.Reason | Should -Be 'grown-after-clean-slice'
    }

    It 'a clean tick that read its own window RESETS the slice to the default - the degraded episode is over' {
        $r = Get-FailoverNextSlice -CurrentSlice 5 -DefaultSlice 30 -MinSlice 5 -Measured $true -SliceSaturated $false
        $r.SliceMinutes | Should -Be 30
        $r.Reason | Should -Be 'reset-to-default'
    }

    It 'a NOT MEASURED tick that was NOT a killed read leaves the slice alone (refused docker, stale segment, untested probe)' {
        $r = Get-FailoverNextSlice -CurrentSlice 15 -DefaultSlice 30 -MinSlice 5 -LogsKilled $false -Measured $false -SliceSaturated $true
        $r.SliceMinutes | Should -Be 15
        $r.Reason | Should -Be 'unchanged-not-a-killed-read'
    }

    It 'an ABSENT stored slice (0 — an older state file has no field) reads as the DEFAULT, never as the floor' {
        (Get-FailoverNextSlice -CurrentSlice 0 -DefaultSlice 30 -MinSlice 5 -Measured $true -SliceSaturated $true).SliceMinutes | Should -Be 30
        (Get-FailoverNextSlice -CurrentSlice 0 -DefaultSlice 30 -MinSlice 5 -Measured $false).SliceMinutes | Should -Be 30
    }

    It 'an out-of-range stored slice is clamped into [floor, default]' {
        (Get-FailoverNextSlice -CurrentSlice 120 -DefaultSlice 30 -MinSlice 5 -Measured $false).SliceMinutes | Should -Be 30
        (Get-FailoverNextSlice -CurrentSlice 3 -DefaultSlice 30 -MinSlice 5 -Measured $false).SliceMinutes | Should -Be 5
    }

    It 'a floor above the default is clamped TO it: there is no floor above the ceiling' {
        (Get-FailoverNextSlice -CurrentSlice 10 -DefaultSlice 10 -MinSlice 30 -Measured $false).SliceMinutes | Should -Be 10
        (Get-FailoverNextSlice -CurrentSlice 10 -DefaultSlice 10 -MinSlice 30 -LogsKilled $true -Measured $false).SliceMinutes | Should -Be 10
    }

    # ---- #1796: the budget spent AFTER a completed read ----------------------
    # Measured on the hub, 18/12 07:16-09:31Z: a tick whose window read
    # completed (Ok, not killed) and which still ran out of budget before
    # closing the window ended `untested`; the slice kept its 30 min because
    # only a KILLED read shrank it, and the next tick re-read the same 20 k
    # lines. Second point (09:46Z -> 10:01Z): a clean 10-min slice that had
    # exhausted its budget grew the next one to 20 min, which then failed.

    It '#1796: a budget exhausted after a COMPLETED read halves the slice from the width paid for, under its own reason (30 -> 15)' {
        $r = Get-FailoverNextSlice -CurrentSlice 30 -DefaultSlice 30 -MinSlice 5 -LogsKilled $false -Measured $false -SliceSaturated $true -BudgetExhaustedAfterRead $true
        $r.SliceMinutes | Should -Be 15
        $r.Reason | Should -Be 'halved-after-budget-exhausted'
        (Get-FailoverNextSlice -CurrentSlice 15 -DefaultSlice 30 -MinSlice 5 -Measured $false -BudgetExhaustedAfterRead $true).SliceMinutes | Should -Be 7
        # the width comes from the window that was paid for, as for a killed read (#1614)
        $next = Get-FailoverNextSlice -CurrentSlice 30 -DefaultSlice 30 -MinSlice 5 -Measured $false -BudgetExhaustedAfterRead $true -EffectiveMinutes 12
        $next.SliceMinutes | Should -Be 6
        $next.Reason | Should -Be 'halved-after-budget-exhausted'
        (Get-FailoverNextSlice -CurrentSlice 30 -MinSlice 5 -Measured $false -BudgetExhaustedAfterRead $true -EffectiveMinutes 0).SliceMinutes | Should -Be 5
        # negative = no usable width: legacy halving of the slice
        (Get-FailoverNextSlice -CurrentSlice 30 -MinSlice 5 -Measured $false -BudgetExhaustedAfterRead $true -EffectiveMinutes -1).SliceMinutes | Should -Be 15
    }

    It '#1796: halving on the budget exhaustion stops at the floor too (7 -> 5, 5 stays 5 under its own reason)' {
        (Get-FailoverNextSlice -CurrentSlice 7 -DefaultSlice 30 -MinSlice 5 -Measured $false -BudgetExhaustedAfterRead $true).SliceMinutes | Should -Be 5
        $r = Get-FailoverNextSlice -CurrentSlice 5 -DefaultSlice 30 -MinSlice 5 -Measured $false -BudgetExhaustedAfterRead $true
        $r.SliceMinutes | Should -Be 5
        $r.Reason | Should -Be 'held-at-floor-after-budget-exhausted'
    }

    It '#1796: a held tick whose budget did NOT run out keeps its slice (refused probe, doors-disagree, stale segment, and a read that never ran)' {
        $r = Get-FailoverNextSlice -CurrentSlice 15 -DefaultSlice 30 -MinSlice 5 -LogsKilled $false -Measured $false -SliceSaturated $true
        $r.SliceMinutes | Should -Be 15
        $r.Reason | Should -Be 'unchanged-not-a-killed-read'
        $r = Get-FailoverNextSlice -CurrentSlice 15 -DefaultSlice 30 -MinSlice 5 -LogsKilled $false -Measured $false -SliceSaturated $true -BudgetExhausted $true -BudgetExhaustedAfterRead $false
        $r.SliceMinutes | Should -Be 15
        $r.Reason | Should -Be 'unchanged-not-a-killed-read'
    }

    It '#1796: a CLEAN saturated tick that exhausted its budget HOLDS instead of growing (the 10 -> 20 growth of the hub, 18/12 09:46Z)' {
        # the measured shape: clean, saturated, the read had room to double,
        # and the tick still spent its whole budget (151 s of 100 s)
        $r = Get-FailoverNextSlice -CurrentSlice 10 -DefaultSlice 30 -MinSlice 5 -LogsKilled $false -Measured $true -SliceSaturated $true -RoomToDouble $true -BudgetExhausted $true
        $r.SliceMinutes | Should -Be 10
        $r.Reason | Should -Be 'held-budget-exhausted'
        # the caller's own expression on that tick also sets the "after read"
        # input (the read completed): a MEASURED tick is never shrunk on it
        $r = Get-FailoverNextSlice -CurrentSlice 10 -DefaultSlice 30 -MinSlice 5 -LogsKilled $false -Measured $true -SliceSaturated $true -RoomToDouble $true -BudgetExhausted $true -BudgetExhaustedAfterRead $true
        $r.SliceMinutes | Should -Be 10
        $r.Reason | Should -Be 'held-budget-exhausted'
        # at the default there is nothing to grow: the value is held anyway
        $r = Get-FailoverNextSlice -CurrentSlice 30 -DefaultSlice 30 -MinSlice 5 -Measured $true -SliceSaturated $true -RoomToDouble $true -BudgetExhausted $true
        $r.SliceMinutes | Should -Be 30
        $r.Reason | Should -Be 'held-budget-exhausted'
    }

    It '#1796: a clean saturated tick INSIDE its budget still climbs one rung (the budget flag is the only difference)' {
        $r = Get-FailoverNextSlice -CurrentSlice 10 -DefaultSlice 30 -MinSlice 5 -LogsKilled $false -Measured $true -SliceSaturated $true -RoomToDouble $true -BudgetExhausted $false
        $r.SliceMinutes | Should -Be 20
        $r.Reason | Should -Be 'grown-after-clean-slice'
    }

    It '#1796: the chain of the hub, tick by tick: a clean 10-min slice that exhausted its budget HOLDS at 10, and the 10-min tick that then ends untested halves to 5' {
        $s = 10
        $r1 = Get-FailoverNextSlice -CurrentSlice $s -DefaultSlice 30 -MinSlice 5 -LogsKilled $false -Measured $true -SliceSaturated $true -RoomToDouble $true -BudgetExhausted $true
        $r1.SliceMinutes | Should -Be 10
        $r1.Reason | Should -Be 'held-budget-exhausted'
        $r2 = Get-FailoverNextSlice -CurrentSlice $r1.SliceMinutes -DefaultSlice 30 -MinSlice 5 -LogsKilled $false -Measured $false -SliceSaturated $true -BudgetExhausted $true -BudgetExhaustedAfterRead $true
        $r2.SliceMinutes | Should -Be 5
        $r2.Reason | Should -Be 'halved-after-budget-exhausted'
    }

    It '#1796: an up-to-date measured tick that exhausted its budget still RESETS to the default - a reset is not a growth (it leaves the sub-cadence rungs)' {
        $r = Get-FailoverNextSlice -CurrentSlice 10 -DefaultSlice 30 -MinSlice 5 -Measured $true -SliceSaturated $false -BudgetExhausted $true -BudgetExhaustedAfterRead $true
        $r.SliceMinutes | Should -Be 30
        $r.Reason | Should -Be 'reset-to-default'
    }

    # ---- #1816: the TICK must have room to double ----------------------------
    # Measured on the hub, 19/12 02:24Z -> 05:31Z: every window a window of a
    # 1 h 45 to 2 h 28 backlog. The read was 0.4 to 2.0 s on 12 of the 14
    # ticks, and the TICK 9.9 to 201.5 s of a 100 s budget. At 05:16:04Z: door
    # 1 took 1.0 s of a 60 s bound (room), no bounded call was skipped (the
    # flag of #1796 stays false), and the tick spent 96.1 s in the tail ladder
    # - and doubled the slice on the read alone.

    It '#1816: a clean saturated tick whose READ had room but whose TICK spent more than half its budget HOLDS the slice, under its own reason (the 05:16:04 tick of the hub: 1.0 s read, 96.1 s of 100 s, 15 -> 15)' {
        $r = Get-FailoverNextSlice -CurrentSlice 15 -DefaultSlice 30 -MinSlice 5 -LogsKilled $false -Measured $true -SliceSaturated $true -RoomToDouble $true -BudgetExhausted $false -TickElapsedSec 96.1 -TickBudgetSec 100
        $r.SliceMinutes | Should -Be 15
        $r.Reason | Should -Be 'held-tick-too-long-to-double'
        # every rung below the default holds the same way
        $r = Get-FailoverNextSlice -CurrentSlice 10 -DefaultSlice 30 -MinSlice 5 -Measured $true -SliceSaturated $true -RoomToDouble $true -TickElapsedSec 96.1 -TickBudgetSec 100
        $r.SliceMinutes | Should -Be 10
        $r.Reason | Should -Be 'held-tick-too-long-to-double'
        # without the tick measure the same flags grow it: the decision of
        # #1605, the one the hub recorded that night
        $r = Get-FailoverNextSlice -CurrentSlice 15 -DefaultSlice 30 -MinSlice 5 -LogsKilled $false -Measured $true -SliceSaturated $true -RoomToDouble $true -BudgetExhausted $false
        $r.SliceMinutes | Should -Be 30
        $r.Reason | Should -Be 'grown-after-clean-slice'
    }

    It '#1816: the room of the tick is TWICE its length against ITS budget - exactly half has room, a hundredth of a second more has none; a tick at a quarter still climbs' {
        $grow = { param($e, $b) Get-FailoverNextSlice -CurrentSlice 15 -DefaultSlice 30 -MinSlice 5 -Measured $true -SliceSaturated $true -RoomToDouble $true -TickElapsedSec $e -TickBudgetSec $b }
        (& $grow 50.0 100).Reason | Should -Be 'grown-after-clean-slice'
        (& $grow 50.01 100).Reason | Should -Be 'held-tick-too-long-to-double'
        (& $grow 25.0 100).SliceMinutes | Should -Be 30
        (& $grow 16.3 100).Reason | Should -Be 'grown-after-clean-slice'
        (& $grow 0.0 100).Reason | Should -Be 'grown-after-clean-slice'
        # the budget is the caller's, never a constant of the module: the same
        # 96.1 s tick has room under 200 s, and a 9.9 s tick has none under 16
        (& $grow 96.1 200).Reason | Should -Be 'grown-after-clean-slice'
        (& $grow 9.9 16).Reason | Should -Be 'held-tick-too-long-to-double'
    }

    It '#1816: without a measure of the tick the governor decides as before - a caller that passes neither input, a negative length or a null budget keeps every decision of #1605 and #1796' {
        $grow = { param($e, $b) Get-FailoverNextSlice -CurrentSlice 15 -DefaultSlice 30 -MinSlice 5 -LogsKilled $false -Measured $true -SliceSaturated $true -RoomToDouble $true -BudgetExhausted $false -TickElapsedSec $e -TickBudgetSec $b }
        (& $grow -99 -99).Reason | Should -Be 'grown-after-clean-slice'
        (& $grow 96.1 -99).Reason | Should -Be 'grown-after-clean-slice'
        (& $grow 96.1 0).Reason | Should -Be 'grown-after-clean-slice'
        (& $grow -1 100).Reason | Should -Be 'grown-after-clean-slice'
        ((& { Get-FailoverNextSlice -CurrentSlice 15 -DefaultSlice 30 -MinSlice 5 -LogsKilled $false -Measured $true -SliceSaturated $true -RoomToDouble $true }).Reason) | Should -Be 'grown-after-clean-slice'
        # a killed read still halves, with or without the measure
        (Get-FailoverNextSlice -CurrentSlice 30 -DefaultSlice 30 -MinSlice 5 -LogsKilled $true -Measured $false -TickElapsedSec 60.0 -TickBudgetSec 100).Reason | Should -Be 'halved-after-killed-read'
    }

    It '#1816: the guard sits where the record says - a skipped call keeps its reason, a read without room keeps its own, and neither a reset nor a halving is a growth' {
        # the flag of a skipped call is read first (05:01:05: 98.8 s, a call skipped)
        $r = Get-FailoverNextSlice -CurrentSlice 15 -DefaultSlice 30 -MinSlice 5 -Measured $true -SliceSaturated $true -RoomToDouble $true -BudgetExhausted $true -TickElapsedSec 98.8 -TickBudgetSec 100
        $r.SliceMinutes | Should -Be 15
        $r.Reason | Should -Be 'held-budget-exhausted'
        # the read's room is judged first (#1605)
        $r = Get-FailoverNextSlice -CurrentSlice 15 -DefaultSlice 30 -MinSlice 5 -Measured $true -SliceSaturated $true -RoomToDouble $false -TickElapsedSec 96.1 -TickBudgetSec 100
        $r.Reason | Should -Be 'held-no-room-to-double'
        # an up-to-date tick near its budget still resets to the default (not a growth, #1796)
        $r = Get-FailoverNextSlice -CurrentSlice 15 -DefaultSlice 30 -MinSlice 5 -Measured $true -SliceSaturated $false -RoomToDouble $true -BudgetExhausted $true -TickElapsedSec 121.7 -TickBudgetSec 100
        $r.SliceMinutes | Should -Be 30
        $r.Reason | Should -Be 'reset-to-default'
        # a not-measured tick halves on the budget it spent after its read, whatever its length
        $r = Get-FailoverNextSlice -CurrentSlice 30 -DefaultSlice 30 -MinSlice 5 -Measured $false -SliceSaturated $true -BudgetExhausted $true -BudgetExhaustedAfterRead $true -TickElapsedSec 201.5 -TickBudgetSec 100
        $r.SliceMinutes | Should -Be 15
        $r.Reason | Should -Be 'halved-after-budget-exhausted'
        # at the default the value is held either way (03:31:05: 39.9 s of 100 s)
        (Get-FailoverNextSlice -CurrentSlice 30 -DefaultSlice 30 -MinSlice 5 -Measured $true -SliceSaturated $true -RoomToDouble $true -TickElapsedSec 39.9 -TickBudgetSec 100).Reason | Should -Be 'held-at-default'
    }
}

Describe 'the hub ticks of 19/12 replayed through the slice governor (#1816)' {
    # Measured on the hub (myia-po-2025), 19/12 02:24:13Z -> 05:31:04Z, and read
    # from its state file by the coordinator at 05:35Z: the 14 tick records
    # below, every window a window of a 1 h 45 to 2 h 28 backlog. The slice
    # went 30 -> 15 -> 30 -> 15 -> 30 -> 15 -> 30: three 30-minute ticks died
    # at rung 10000 of the tail ladder (the budget ran out before the
    # tail-path slice read), and each growth back to 30 came one or two ticks
    # after a halving.
    #
    # This block feeds the governor the FLAGS the records carry and pins the
    # decisions it returns: the ping-pong is the rule working on those inputs,
    # not a rule that misfires.
    #
    # What no record carries, and the replay takes as given: the bound door 1
    # was GIVEN - min(-DockerTimeoutSec, the budget left before door 1) - from
    # which the glue derives the room to double. Every growth below was
    # decided on a read of at most 1.0 s, which had room under any bound door
    # 1 can be given (2 s or more), so the 60 s cap stands for it. The seconds
    # of the other calls are in no record; the length of a whole tick is on
    # every record, and was no input of the governor.
    #
    # Two chains, one governor. THE RECORD: the inputs the hub's code gave on
    # 19/12 - no measure of the tick - replay the 14 decisions, ping-pong
    # included. THE FIX (#1816): the same flags and the tick's own length
    # against its 100 s budget. The recorded ElapsedSec is read at the END of
    # a tick, an upper bound of what the governor sees at its decision; no
    # decision of the 14 sits close enough to the line for that to matter
    # (the growths were decided at 16.3 s and 9.9 s, the hold at 96.1 s).
    BeforeAll {
        # Fields as the state file carries them. ReadSec = door 1 only.
        # ElapsedSec = the whole tick. Next / Reason = the governor's decision.
        $script:HubTicks = @(
            @{ At = '2026-12-19T02:24:13.151Z'; Slice = 30; Ok = $false; Saturated = $true; Exhausted = $true; ReadSec = 0.0; ElapsedSec = 198.5; Since = '2026-12-19T00:33:31.030Z'; Until = '2026-12-19T01:03:31.030Z'; Next = 30; Reason = 'unchanged-not-a-killed-read' }
            @{ At = '2026-12-19T02:32:06.302Z'; Slice = 30; Ok = $false; Saturated = $true; Exhausted = $true; ReadSec = 0.0; ElapsedSec = 105.5; Since = '2026-12-19T00:33:31.030Z'; Until = '2026-12-19T01:03:31.030Z'; Next = 30; Reason = 'unchanged-not-a-killed-read' }
            @{ At = '2026-12-19T02:46:13.259Z'; Slice = 30; Ok = $false; Saturated = $true; Exhausted = $true; ReadSec = 2.0; ElapsedSec = 201.5; Since = '2026-12-19T00:33:31.030Z'; Until = '2026-12-19T01:03:31.030Z'; Next = 15; Reason = 'halved-after-budget-exhausted' }
            @{ At = '2026-12-19T03:01:05.081Z'; Slice = 15; Ok = $true; Saturated = $true; Exhausted = $true; ReadSec = 1.0; ElapsedSec = 166.6; Since = '2026-12-19T00:33:31.030Z'; Until = '2026-12-19T00:48:31.030Z'; Next = 15; Reason = 'held-budget-exhausted' }
            @{ At = '2026-12-19T03:16:05.771Z'; Slice = 15; Ok = $true; Saturated = $true; Exhausted = $false; ReadSec = 0.5; ElapsedSec = 16.3; Since = '2026-12-19T00:48:31.030Z'; Until = '2026-12-19T01:03:31.030Z'; Next = 30; Reason = 'grown-after-clean-slice' }
            @{ At = '2026-12-19T03:31:05.006Z'; Slice = 30; Ok = $true; Saturated = $true; Exhausted = $false; ReadSec = 0.6; ElapsedSec = 39.9; Since = '2026-12-19T01:03:31.030Z'; Until = '2026-12-19T01:33:31.030Z'; Next = 30; Reason = 'held-at-default' }
            @{ At = '2026-12-19T03:46:04.532Z'; Slice = 30; Ok = $true; Saturated = $true; Exhausted = $false; ReadSec = 0.5; ElapsedSec = 31.0; Since = '2026-12-19T01:33:31.030Z'; Until = '2026-12-19T02:03:31.030Z'; Next = 30; Reason = 'held-at-default' }
            @{ At = '2026-12-19T04:01:04.707Z'; Slice = 30; Ok = $false; Saturated = $true; Exhausted = $true; ReadSec = 52.8; ElapsedSec = 124.6; Since = '2026-12-19T02:03:31.030Z'; Until = '2026-12-19T02:33:31.030Z'; Next = 15; Reason = 'halved-after-budget-exhausted' }
            @{ At = '2026-12-19T04:16:04.552Z'; Slice = 15; Ok = $true; Saturated = $true; Exhausted = $false; ReadSec = 0.4; ElapsedSec = 9.9; Since = '2026-12-19T02:03:31.030Z'; Until = '2026-12-19T02:18:31.030Z'; Next = 30; Reason = 'grown-after-clean-slice' }
            @{ At = '2026-12-19T04:31:04.467Z'; Slice = 30; Ok = $true; Saturated = $true; Exhausted = $false; ReadSec = 0.8; ElapsedSec = 48.0; Since = '2026-12-19T02:18:31.030Z'; Until = '2026-12-19T02:48:31.030Z'; Next = 30; Reason = 'held-at-default' }
            @{ At = '2026-12-19T04:46:04.678Z'; Slice = 30; Ok = $false; Saturated = $true; Exhausted = $true; ReadSec = 1.9; ElapsedSec = 140.6; Since = '2026-12-19T02:48:31.030Z'; Until = '2026-12-19T03:18:31.030Z'; Next = 15; Reason = 'halved-after-budget-exhausted' }
            @{ At = '2026-12-19T05:01:05.802Z'; Slice = 15; Ok = $true; Saturated = $true; Exhausted = $true; ReadSec = 0.9; ElapsedSec = 98.8; Since = '2026-12-19T02:48:31.030Z'; Until = '2026-12-19T03:03:31.030Z'; Next = 15; Reason = 'held-budget-exhausted' }
            @{ At = '2026-12-19T05:16:04.817Z'; Slice = 15; Ok = $true; Saturated = $true; Exhausted = $false; ReadSec = 1.0; ElapsedSec = 96.1; Since = '2026-12-19T03:03:31.030Z'; Until = '2026-12-19T03:18:31.030Z'; Next = 30; Reason = 'grown-after-clean-slice' }
            @{ At = '2026-12-19T05:31:04.991Z'; Slice = 30; Ok = $true; Saturated = $true; Exhausted = $true; ReadSec = 1.3; ElapsedSec = 121.7; Since = '2026-12-19T03:18:31.030Z'; Until = '2026-12-19T03:48:31.030Z'; Next = 30; Reason = 'held-budget-exhausted' }
        )

        # ONE recorded tick through the governor, the way the glue calls it
        # (failover-events-collect.ps1, THE NEXT TICK'S SLICE): -Measured is
        # the tick's own Ok (it closed its window), -BudgetExhausted is the
        # tick's flag, and -BudgetExhaustedAfterRead is the glue's own
        # expression, `$res.Ok -and $budgetExhausted`: the door-1 read
        # COMPLETED (ReadSec above 0: the two ticks that died before door 1
        # read nothing, so they shrink nothing) and a call was then skipped.
        function Invoke-HubTickGovernor {
            param($Tick, [int]$CurrentSlice = -1, [int]$RoomToDouble = -1, [int]$BudgetExhausted = -1, [double]$TickElapsedSec = -99, [double]$TickBudgetSec = -1)
            if ($CurrentSlice -lt 0) { $CurrentSlice = [int]$Tick.Slice }
            # the glue: 2 x the door-1 read against the bound door 1 was given
            if ($RoomToDouble -lt 0) { $RoomToDouble = [int]((2 * $Tick.ReadSec) -le 60) }
            if ($BudgetExhausted -lt 0) { $BudgetExhausted = [int]$Tick.Exhausted }
            $afterRead = (([double]$Tick.ReadSec -gt 0) -and $BudgetExhausted)
            # #1816: the tick's length against the budget of the hub's task
            # (100 s: the script's default - the task passes no argument).
            # -1 is "no measure of the tick": the inputs the hub's code of
            # 19/12 gave, which the governor still accepts unchanged.
            if ($TickElapsedSec -lt -1) { $TickElapsedSec = [double]$Tick.ElapsedSec }
            if ($TickBudgetSec -lt 0) { $TickBudgetSec = 100 }
            Get-FailoverNextSlice -CurrentSlice $CurrentSlice -DefaultSlice 30 -MinSlice 5 -LogsKilled $false -Measured $Tick.Ok -SliceSaturated $Tick.Saturated -RoomToDouble ([bool]$RoomToDouble) -BudgetExhausted ([bool]$BudgetExhausted) -BudgetExhaustedAfterRead $afterRead -TickElapsedSec $TickElapsedSec -TickBudgetSec $TickBudgetSec -EffectiveMinutes (Get-FailoverWindowMinutes -SinceUtc $Tick.Since -UntilUtc $Tick.Until)
        }

        # The chain: the slice each tick ENTERS with is the decision of the tick
        # before it, from the first tick's own slice. The recorded Next is
        # never fed back - a replay that reads its answers off the record
        # would replay nothing.
        function Get-HubChain([switch]$WithoutTheTick) {
            $chain = @()
            $given = [int]$script:HubTicks[0].Slice
            foreach ($t in $script:HubTicks) {
                if ($WithoutTheTick) { $r = Invoke-HubTickGovernor -Tick $t -CurrentSlice $given -TickElapsedSec -1 }
                else { $r = Invoke-HubTickGovernor -Tick $t -CurrentSlice $given }
                $chain += [PSCustomObject]@{
                    At = $t.At
                    Given = $given
                    RecordedSlice = [int]$t.Slice
                    Slice = [int]$r.SliceMinutes
                    Reason = [string]$r.Reason
                    RecordedNext = [int]$t.Next
                    RecordedReason = [string]$t.Reason
                }
                $given = [int]$r.SliceMinutes
            }
            return ,$chain
        }
        $script:HubChain = Get-HubChain -WithoutTheTick
        $script:HubChainFixed = Get-HubChain
    }

    It 'THE RECORD: without a measure of the tick - the inputs the hub gave on 19/12 - fed the flags of each record and the slice the decision before it returned, the governor returns the slice and the reason the hub recorded, 14 times out of 14' {
        $script:HubTicks.Count | Should -Be 14
        $wrong = @()
        foreach ($d in $script:HubChain) {
            if ($d.Given -ne $d.RecordedSlice) { $wrong += ('{0}: enters at {1} min, recorded {2}' -f $d.At, $d.Given, $d.RecordedSlice) }
            if ($d.Slice -ne $d.RecordedNext) { $wrong += ('{0}: decides {1} min, recorded {2}' -f $d.At, $d.Slice, $d.RecordedNext) }
            if ($d.Reason -ne $d.RecordedReason) { $wrong += ('{0}: decides {1}, recorded {2}' -f $d.At, $d.Reason, $d.RecordedReason) }
        }
        $wrong.Count | Should -Be 0 -Because ($wrong -join ' | ')
    }

    It 'is a ping-pong: 30,30,15,15,30,30,30,15,30,30,15,15,30,30 - three halvings, three growths, every growth one or two ticks after a halving, and no decision ever holds for want of room' {
        ($script:HubChain.Slice -join ',') | Should -Be '30,30,15,15,30,30,30,15,30,30,15,15,30,30'
        ($script:HubChain.Reason -join ',') | Should -Be 'unchanged-not-a-killed-read,unchanged-not-a-killed-read,halved-after-budget-exhausted,held-budget-exhausted,grown-after-clean-slice,held-at-default,held-at-default,halved-after-budget-exhausted,grown-after-clean-slice,held-at-default,halved-after-budget-exhausted,held-budget-exhausted,grown-after-clean-slice,held-budget-exhausted'
        $halvings = @(for ($i = 0; $i -lt $script:HubChain.Count; $i++) { if ($script:HubChain[$i].Reason -eq 'halved-after-budget-exhausted') { $i } })
        $growths = @(for ($i = 0; $i -lt $script:HubChain.Count; $i++) { if ($script:HubChain[$i].Reason -eq 'grown-after-clean-slice') { $i } })
        ($halvings -join ',') | Should -Be '2,7,10'
        ($growths -join ',') | Should -Be '4,8,12'
        # the tick before each growth is the halving itself or the one right after it
        foreach ($g in $growths) {
            $script:HubChain[$g - 1].Reason | Should -BeIn @('halved-after-budget-exhausted', 'held-budget-exhausted')
        }
        # the hold the rule has for a slow slice is never reached on this trace
        (@($script:HubChain | Where-Object { $_.Reason -eq 'held-no-room-to-double' }).Count) | Should -Be 0
    }

    It 'counted on the records: five ticks closed nothing, all five of 30 minutes - two ran out of budget BEFORE door 1, three AFTER it (door 1 took 2.0 s, 52.8 s and 1.9 s) - and every 15-minute tick closed its window' {
        $dead = @($script:HubTicks | Where-Object { -not $_.Ok })
        $dead.Count | Should -Be 5
        # invariant on purpose: the seat is fr-FR, where -f writes a decimal comma
        $inv = [System.Globalization.CultureInfo]::InvariantCulture
        ([string]::Join(',', @($dead | ForEach-Object { [string]::Format($inv, '{0:0.0}', $_.ReadSec) }))) | Should -Be '0.0,0.0,2.0,52.8,1.9'
        ([string]::Join(',', @($dead | ForEach-Object { '{0}' -f $_.Slice }))) | Should -Be '30,30,30,30,30'
        $thirty = @($script:HubTicks | Where-Object { $_.Slice -eq 30 })
        $thirty.Count | Should -Be 9
        (@($thirty | Where-Object { $_.Ok }).Count) | Should -Be 4
        $fifteen = @($script:HubTicks | Where-Object { $_.Slice -eq 15 })
        $fifteen.Count | Should -Be 5
        (@($fifteen | Where-Object { $_.Ok }).Count) | Should -Be 5
    }

    It 'why 15 did not stay on the hub: WITHOUT a measure of the tick, the 05:16:04 tick grows on its 1.0 s read - though it spent 96.1 of its 100 s; the hold of #1796 needs the flag of a skipped call, and the room of #1605 is the read alone' {
        $t = @($script:HubTicks | Where-Object { $_.At -eq '2026-12-19T05:16:04.817Z' })[0]
        $t.Slice | Should -Be 15
        $t.ElapsedSec | Should -Be 96.1
        $t.Exhausted | Should -Be $false
        $t.ReadSec | Should -Be 1.0
        $r = Invoke-HubTickGovernor -Tick $t -TickElapsedSec -1
        $r.SliceMinutes | Should -Be 30
        $r.Reason | Should -Be 'grown-after-clean-slice'

        # the same tick, flagged as 05:01:05 was (a call skipped for budget): #1796 holds it
        $r = Invoke-HubTickGovernor -Tick $t -BudgetExhausted 1 -TickElapsedSec -1
        $r.SliceMinutes | Should -Be 15
        $r.Reason | Should -Be 'held-budget-exhausted'

        # the same tick, the room of the read withdrawn: #1605 holds it too
        $r = Invoke-HubTickGovernor -Tick $t -RoomToDouble 0 -TickElapsedSec -1
        $r.SliceMinutes | Should -Be 15
        $r.Reason | Should -Be 'held-no-room-to-double'
    }

    It 'THE FIX (#1816): the same tick, MEASURED against its budget, holds at 15 - twice 96.1 s does not fit 100 s - so the slice stops growing when the tick consumes its budget' {
        $t = @($script:HubTicks | Where-Object { $_.At -eq '2026-12-19T05:16:04.817Z' })[0]
        $r = Invoke-HubTickGovernor -Tick $t
        $r.SliceMinutes | Should -Be 15
        $r.Reason | Should -Be 'held-tick-too-long-to-double'

        # it is the length of the tick against ITS budget, and nothing else:
        # under a 200 s budget the same tick has room, and a tick that skipped
        # a call keeps the reason of its flag
        $r = Invoke-HubTickGovernor -Tick $t -TickBudgetSec 200
        $r.SliceMinutes | Should -Be 30
        $r.Reason | Should -Be 'grown-after-clean-slice'
        $r = Invoke-HubTickGovernor -Tick $t -BudgetExhausted 1
        $r.SliceMinutes | Should -Be 15
        $r.Reason | Should -Be 'held-budget-exhausted'

        # the other two growths of the record had room on the tick as well
        # (16.3 s and 9.9 s of 100 s): the guard leaves them standing
        foreach ($at in @('2026-12-19T03:16:05.771Z', '2026-12-19T04:16:04.552Z')) {
            $g = @($script:HubTicks | Where-Object { $_.At -eq $at })[0]
            $r = Invoke-HubTickGovernor -Tick $g
            $r.SliceMinutes | Should -Be 30 -Because $at
            $r.Reason | Should -Be 'grown-after-clean-slice' -Because $at
        }
    }

    It 'THE FIX (#1816), the chain: 30,30,15,15,30,30,30,15,30,30,15,15,15,15 - 13 decisions are those of the record and the third growth is gone; the three halvings stay, each a 30-minute tick that died where the governor sees nothing' {
        $fixed = $script:HubChainFixed
        $fixed.Count | Should -Be 14
        ($fixed.Slice -join ',') | Should -Be '30,30,15,15,30,30,30,15,30,30,15,15,15,15'
        ($fixed.Reason -join ',') | Should -Be 'unchanged-not-a-killed-read,unchanged-not-a-killed-read,halved-after-budget-exhausted,held-budget-exhausted,grown-after-clean-slice,held-at-default,held-at-default,halved-after-budget-exhausted,grown-after-clean-slice,held-at-default,halved-after-budget-exhausted,held-budget-exhausted,held-tick-too-long-to-double,held-budget-exhausted'
        ($fixed.Given -join ',') | Should -Be '30,30,30,15,15,30,30,30,15,30,30,15,15,15'

        # where the fixed chain leaves the record: the decision of the 13th
        # tick (index 12) is the one the fix changes, and the 14th (index 13)
        # is the same reason at the narrower width it now enters with
        $diff = @(for ($i = 0; $i -lt $fixed.Count; $i++) { if (($fixed[$i].Slice -ne $fixed[$i].RecordedNext) -or ($fixed[$i].Reason -ne $fixed[$i].RecordedReason)) { $i } })
        ($diff -join ',') | Should -Be '12,13'
        $fixed[12].At | Should -Be '2026-12-19T05:16:04.817Z'
        $fixed[12].Slice | Should -Be 15
        $fixed[12].RecordedNext | Should -Be 30
        $fixed[13].Given | Should -Be 15
        $fixed[13].RecordedSlice | Should -Be 30
        $fixed[13].Reason | Should -Be $fixed[13].RecordedReason

        # two growths are left (03:16:05, 04:16:04), each after a halving or
        # the hold that follows one; three halvings (02:46:13, 04:01:04,
        # 04:46:04)
        $growths = @(for ($i = 0; $i -lt $fixed.Count; $i++) { if ($fixed[$i].Reason -eq 'grown-after-clean-slice') { $i } })
        ($growths -join ',') | Should -Be '4,8'
        $halvings = @(for ($i = 0; $i -lt $fixed.Count; $i++) { if ($fixed[$i].Reason -eq 'halved-after-budget-exhausted') { $i } })
        ($halvings -join ',') | Should -Be '2,7,10'

        # what the fix does NOT reach on this trace, said with its numbers:
        # the deaths of 04:01:04 and 04:46:04 came one tick after 30-minute
        # ticks that closed in 48.0 s and 31.0 s - inside half the budget -
        # and no input of the governor moves between the two. The last tick
        # (05:31:04) is replayed at 15 minutes, a width the record never ran:
        # at 30 it closed 30 minutes in 121.7 s. The rule is a guard on the
        # growth, not the end of the halvings.
        $before = @{ '2026-12-19T04:01:04.707Z' = '2026-12-19T03:46:04.532Z'; '2026-12-19T04:46:04.678Z' = '2026-12-19T04:31:04.467Z' }
        foreach ($k in @('2026-12-19T04:01:04.707Z', '2026-12-19T04:46:04.678Z')) {
            $dead = @($script:HubTicks | Where-Object { $_.At -eq $k })[0]
            $dead.Ok | Should -Be $false
            $alive = @($script:HubTicks | Where-Object { $_.At -eq $before[$k] })[0]
            $alive.Ok | Should -Be $true
            ($alive.ElapsedSec * 2) | Should -BeLessThan 100
            $alive.Slice | Should -Be 30
        }
        $last = $script:HubTicks[13]
        $last.Slice | Should -Be 30
        $last.Ok | Should -Be $true
        $last.ElapsedSec | Should -Be 121.7
    }

    It 'the price, under the window rule of the collector: the 9 closed windows are the 9 recorded ones - 195.0 min of log closed in 188.9 min of clock, the lag 6 642 s before the first tick and 6 276 s after the last' {
        $inv = [System.Globalization.CultureInfo]::InvariantCulture
        $styles = [System.Globalization.DateTimeStyles]::AssumeUniversal -bor [System.Globalization.DateTimeStyles]::AdjustToUniversal
        $ticks = $script:HubTicks
        $w = [datetime]::Parse($ticks[0].Since, $inv, $styles)
        $w0 = $w
        $closed = 0.0
        $closedCount = 0
        foreach ($t in $ticks) {
            $until = Get-FailoverWindowUntil -SinceUtc $w.ToString('yyyy-MM-ddTHH:mm:ss.fffZ', $inv) -WindowStartUtc $t.At -SliceMinutes $t.Slice -SettleSeconds 60
            if ($t.Ok) {
                $until | Should -Be $t.Until
                $u = [datetime]::Parse($until, $inv, $styles)
                $closed += ($u - $w).TotalMinutes
                $w = $u
                $closedCount++
            }
        }
        $closedCount | Should -Be 9
        [Math]::Round($closed, 3) | Should -Be 195
        $start = [datetime]::Parse($ticks[0].At, $inv, $styles)
        $end = [datetime]::Parse($ticks[$ticks.Count - 1].At, $inv, $styles).AddSeconds([double]$ticks[$ticks.Count - 1].ElapsedSec)
        [Math]::Round(($end - $start).TotalMinutes, 1) | Should -Be 188.9
        [Math]::Round(($start - $w0).TotalSeconds) | Should -Be 6642
        [Math]::Round(($end - $w).TotalSeconds) | Should -Be 6276
    }

    It 'the wiring both chains assume, pinned in the glue: ONE decision of the room to double, still taken on the door-1 read alone - and ONE call to the governor, which now carries the tick (the clock of the collector against the budget parameter, by value: red if the measure is dropped, frozen, or read off the door-1 read)' {
        $path = Join-Path $script:ScriptsRoot 'failover-events-collect.ps1'
        $tokens = $null; $errs = $null
        $ast = [System.Management.Automation.Language.Parser]::ParseFile($path, [ref]$tokens, [ref]$errs)
        $errs.Count | Should -Be 0

        # exactly two assignments to $roomToDouble: the reset, then ONE decision
        $assigns = @($ast.FindAll({ param($x)
                $x -is [System.Management.Automation.Language.AssignmentStatementAst] -and
                $x.Left -is [System.Management.Automation.Language.VariableExpressionAst] -and
                $x.Left.VariablePath.UserPath -eq 'roomToDouble'
            }, $true))
        $assigns.Count | Should -Be 2
        $decisions = @($assigns | Where-Object { $_.Right.Extent.Text -ne '$false' })
        $decisions.Count | Should -Be 1
        $decisions[0].Right.Extent.Text | Should -Be '((2 * $logsReadSec) -le $logsBound.TimeoutSec)'
        ($decisions[0].Extent.Text -match 'Get-CollectorElapsedSec|ElapsedSec') | Should -Be $false

        # ONE call to the governor: fed that decision and the tick's budget flag ...
        $calls = @($ast.FindAll({ param($x) $x -is [System.Management.Automation.Language.CommandAst] -and $x.GetCommandName() -eq 'Get-FailoverNextSlice' }, $true))
        $calls.Count | Should -Be 1
        $text = $calls[0].Extent.Text
        foreach ($arg in @('-RoomToDouble\s+\$roomToDouble(\s|$)', '-BudgetExhausted\s+\$budgetExhausted(\s|$)', '-BudgetExhaustedAfterRead\s+\$budgetExhaustedAfterRead(\s|$)', '-SliceSaturated\s+\$sliceSaturated(\s|$)', '-Measured\s+\$measured(\s|$)')) {
            ($text -match $arg) | Should -Be $true
        }

        # ... and (#1816) the LENGTH of the tick, read on the clock the bounded
        # calls are budgeted on, against the budget parameter itself - each
        # once, by value, and neither off the door-1 read or its bound
        ([regex]::Matches($text, '-TickElapsedSec\s+\(Get-CollectorElapsedSec\)(\s|$)')).Count | Should -Be 1
        ([regex]::Matches($text, '-TickBudgetSec\s+\$BudgetSec(\s|$)')).Count | Should -Be 1
        ([regex]::Matches($text, '-TickElapsedSec\b')).Count | Should -Be 1
        ([regex]::Matches($text, '-TickBudgetSec\b')).Count | Should -Be 1
        ($text -match '-TickElapsedSec\s+\$logsReadSec') | Should -Be $false
        ($text -match '-Tick(Elapsed|Budget)Sec\s+\d') | Should -Be $false

        # the clock is the one the budget is spent on: the same expression
        # feeds the bound of every call (Get-CollectorCallBound), and it is
        # the whole tick (started before the module is imported, stopped by
        # nobody: the record's ElapsedSec reads it again at the end)
        $text2 = [System.IO.File]::ReadAllText($path)
        ([regex]::Matches($text2, [regex]::Escape('$TickClock = [System.Diagnostics.Stopwatch]::StartNew()'))).Count | Should -Be 1
        ([regex]::Matches($text2, [regex]::Escape('$logsBound = Get-CollectorCallBound -BudgetSec $BudgetSec -ElapsedSec (Get-CollectorElapsedSec) -CapSec $DockerTimeoutSec'))).Count | Should -Be 1
        ([regex]::Matches($text2, [regex]::Escape('ElapsedSec (Get-CollectorElapsedSec) -CapSec $DockerTimeoutSec'))).Count | Should -BeGreaterThan 1
        ([regex]::Matches($text2, [regex]::Escape('ElapsedSec       = [Math]::Round((Get-CollectorElapsedSec), 1)'))).Count | Should -Be 1
        # the record still carries the same clock read at the END, which is
        # why the replay takes the recorded ElapsedSec as an upper bound
        ([regex]::Matches($text2, 'ElapsedSec\s*=\s*\[Math\]::Round\(\(Get-CollectorElapsedSec\), 1\)')).Count | Should -Be 1
    }
}

Describe 'The two doors of a holed docker log (#1701)' {
    # The pure adjudication of the two doors, on the instants of the measured
    # cases. `docker logs` has two ways into one log. DOOR 1 is the time filter
    # (`--since S --until U`, forward): on a damaged log it serves a prefix of
    # each file and stops at the hole. DOOR 2 is the tail path (`--tail K`,
    # the newest K lines, then the time filter): it jumps over the hole, but
    # only the part of a window its own K-set reaches. Measured:
    #   - po-2024, tick 2026-12-14T22:31:53.746Z: 33 window lines all
    #     at-or-before the hole (T1), certified `coherent`; the raw file holds
    #     60, the 27 after-hole ones include the new life's start banner
    #     (StartedAt inside the window, InstanceChanged = True);
    #   - ai-01: 323 NOT MEASURED ticks on a 73-minute silence one forward
    #     read proves (01/12), and a tail path reaching back into the range
    #     the filter skipped (02/12 03:00Z).
    # Every function here is PURE and returns counts and instants only.
    BeforeAll {
        function FeUtc([string]$Text) {
            return [datetime]::Parse($Text, [System.Globalization.CultureInfo]::InvariantCulture, ([System.Globalization.DateTimeStyles]::AssumeUniversal -bor [System.Globalization.DateTimeStyles]::AdjustToUniversal))
        }
        function FeLine([datetime]$At, [string]$Text) {
            return $At.ToString('yyyy-MM-ddTHH:mm:ss.fffffff', [System.Globalization.CultureInfo]::InvariantCulture) + '00Z ' + $Text
        }
        function FeStampOf([string]$Line) { return $Line.Substring(0, 30) }
        # Get-DockerTailOldestLine's answer for a rung whose oldest line is $FirstTs.
        function FeProbe([string]$FirstTs) { return @{ Ok = $true; FirstTs = $FirstTs; Depth = 100; Code = 0 } }
        $inv = [System.Globalization.CultureInfo]::InvariantCulture
        $script:Since = FeUtc '2026-12-14T22:15:05.3580000Z'
        $script:T1 = FeUtc '2026-12-14T22:20:49.7967320Z'
        $script:StartedAt = FeUtc '2026-12-14T22:24:27.5520000Z'
        $script:Until = FeUtc '2026-12-14T22:31:54.0620000Z'
        $script:Newest = FeUtc '2026-12-15T05:00:00.0000000Z'
        $script:SinceText = $script:Since.ToString('yyyy-MM-ddTHH:mm:ss.fffZ', $inv)
        $script:UntilText = $script:Until.ToString('yyyy-MM-ddTHH:mm:ss.fffZ', $inv)
        $script:StartStamp = FeStampOf (FeLine $script:StartedAt 'x')
        # Door 1's window: two lines of the old life, ending at T1.
        $script:Window = @((FeLine $script:Since.AddSeconds(1) '[Request] pid=1 reqN=9 model=x'), (FeLine $script:T1 '[Request] pid=1 reqN=10 model=x'))
        $script:PreHole = @($script:Window[1])
        $script:AfterHole = @(
            (FeLine $script:StartedAt '[Failover] configured=4 auto=on'),
            (FeLine $script:StartedAt.AddSeconds(2) '[Failover] ARMED bucket sonnet'),
            (FeLine $script:StartedAt.AddSeconds(3) '[Request] pid=1 reqN=11 model=x')
        )
        # The oldest line of a rung whose newest-K set spans the window.
        $script:KOldest = FeStampOf (FeLine $script:Since.AddMinutes(-5) '[Request] pid=1 reqN=1 model=x')
        # Door 1's ONE forward read of a complete bracket: X at-or-before
        # --since, Y at-or-after --until, and the newest line after it.
        $script:X = FeLine $script:Since.AddMinutes(-5) '[Request] pid=1 reqN=1 model=x'
        $script:Y = FeLine $script:Until.AddMinutes(1) '[Request] pid=1 reqN=12 model=x'
        $script:LastText = '[Request] pid=1 reqN=13 model=x'
        $script:Last = FeLine $script:Newest $script:LastText
        # A reach start INSIDE the bracket [X, Y), before the window.
        $script:T2In = FeStampOf (FeLine $script:Since.AddMinutes(-2) '[Request] pid=1 reqN=5 model=x')
        # A reach start at-or-after Y: no door-2 read reaches into the bracket.
        $script:T2Out = FeStampOf (FeLine $script:Until.AddMinutes(2) '[Request] pid=1 reqN=30 model=x')
    }

    # ---- line identity and extents -----------------------------------------

    It '(review 15/12, fix 8) a line identity is its stamp AND its text, occurrence counts kept - red if identity were the stamp alone' {
        $a = FeLine $script:T1 '[Request] pid=1 reqN=10 model=x'
        $b = FeLine $script:T1 '[Failover] configured=4 auto=on'
        $same = Compare-DockerLineSets -Left @($a) -Right @($a)
        $same.Same | Should -Be 1
        $same.LeftOnly | Should -Be 0
        $same.RightOnly | Should -Be 0
        # NAMED MUTANT "identity by stamp alone": the same instant over another
        # text is ONE line there - here it is two.
        $other = Compare-DockerLineSets -Left @($a) -Right @($b)
        $other.Same | Should -Be 0
        $other.LeftOnly | Should -Be 1
        $other.RightOnly | Should -Be 1
        # a line printed twice is two lines
        $twice = Compare-DockerLineSets -Left @($a, $a) -Right @($a)
        $twice.Same | Should -Be 1
        $twice.LeftOnly | Should -Be 1
        $twice.RightOnly | Should -Be 0
        # the first and the last line only the left group holds
        $d = Compare-DockerLineSets -Left (@($script:AfterHole) + @($script:PreHole)) -Right @()
        $d.LeftOnly | Should -Be 4
        $d.LeftOnlyFirstTs | Should -Be (FeStampOf $script:PreHole[0])
        $d.LeftOnlyLastTs | Should -Be (FeStampOf $script:AfterHole[2])
        $d.RightOnlyFirstTs | Should -Be ''
    }

    It '(review 16/12, N4) Compare-DockerLineSets names the OLDEST right-only line by ordinal key, never the first array slot' {
        # The right group is a probe pool: stdout first, stderr after it. Given
        # out of time order, "first at" in three doors-disagree reasons named
        # a slot (measured ai-01: 10:05 where the earlier instant is 10:02).
        $late = FeLine $script:StartedAt.AddSeconds(3) '[Request] pid=1 reqN=11 model=x'
        $early = FeLine $script:T1 '[Request] pid=1 reqN=10 model=x'
        $d = Compare-DockerLineSets -Left @() -Right @($late, $early)
        $d.Same | Should -Be 0
        $d.LeftOnly | Should -Be 0
        $d.RightOnly | Should -Be 2
        # NAMED MUTANT "first right-only line = first array slot": the order
        # above answers the NEWER line as first.
        $d.RightOnlyFirstTs | Should -Be (FeStampOf $early)
        # the same two lines, the other way round: one answer
        $r = Compare-DockerLineSets -Left @() -Right @($early, $late)
        $r.RightOnly | Should -Be 2
        $r.RightOnlyFirstTs | Should -Be (FeStampOf $early)
        # a line the left group holds is not right-only, wherever it sits
        $m = Compare-DockerLineSets -Left @($early) -Right @($late, $early)
        $m.Same | Should -Be 1
        $m.RightOnly | Should -Be 1
        $m.RightOnlyFirstTs | Should -Be (FeStampOf $late)
    }

    It '(review 15/12, fix 7) the extent names the oldest and the newest line by ordinal key, never by array slot' {
        # A merged probe pool carries stdout first and stderr after it.
        $e = Get-DockerLinesExtent -Lines (@($script:AfterHole) + @($script:PreHole))
        $e.Count | Should -Be 4
        $e.FirstTs | Should -Be (FeStampOf $script:PreHole[0])
        $e.LastTs | Should -Be (FeStampOf $script:AfterHole[2])
        # NAMED MUTANT "first and last = first and last slot": the order above
        # answers the newest line as First.
        # docker pads the fraction to 9 digits on logs and to 6 on inspect:
        # plain string order across widths is not time order.
        $short = '2026-12-14T22:25:00.500000Z a'
        $long = '2026-12-14T22:25:00.500000001Z b'
        $w = Get-DockerLinesExtent -Lines @($short, $long)
        $w.Count | Should -Be 2
        $w.FirstTs | Should -Be '2026-12-14T22:25:00.500000Z'
        $w.LastTs | Should -Be '2026-12-14T22:25:00.500000001Z'
        # bounds are ordinal on the key too: FromKey inclusive, ToKey exclusive
        $k1 = ConvertTo-Rfc3339NanoKey -Value '2026-12-14T22:25:00.500000Z'
        $b = Get-DockerLinesExtent -Lines @($short, $long) -FromKey $k1 -ToKey (ConvertTo-Rfc3339NanoKey -Value '2026-12-14T22:25:00.500000001Z')
        $b.Count | Should -Be 1
        $b.FirstTs | Should -Be '2026-12-14T22:25:00.500000Z'
    }

    # ---- does a rung span the window (criterion ii) -------------------------

    It '(ii) a rung spans a window only when its newest-K set reaches at-or-before --since, or holds the whole retained log' {
        $old = FeProbe $script:KOldest
        $s = Test-DockerRungSpans -TailOldest $old -SinceUtc $script:SinceText
        $s.Spans | Should -Be $true
        $s.OldestTs | Should -Be $script:KOldest
        $s.Reason | Should -Match 'at-or-before --since'
        # NAMED MUTANT "reaching the close is enough" (the pre-review rule): a
        # K-set that starts INSIDE the window would span it.
        $insideTs = FeStampOf (FeLine $script:Since.AddMinutes(3) 'x')
        $i = Test-DockerRungSpans -TailOldest (FeProbe $insideTs) -SinceUtc $script:SinceText
        $i.Spans | Should -Be $false
        $i.OldestTs | Should -Be $insideTs
        $i.Reason | Should -Match 'INSIDE the window'
        # the one exception: the rung's oldest line IS the retained log's first
        $r = Test-DockerRungSpans -TailOldest (FeProbe $insideTs) -SinceUtc $script:SinceText -RetainedStartUtc $insideTs
        $r.Spans | Should -Be $true
        $r.Reason | Should -Match 'first line of the retained log'
        # a retained start OLDER than the rung's own oldest line is no exception
        $older = FeStampOf (FeLine $script:Since.AddMinutes(-9) 'x')
        (Test-DockerRungSpans -TailOldest (FeProbe $insideTs) -SinceUtc $script:SinceText -RetainedStartUtc $older).Spans | Should -Be $false
        # a probe that gave no line spans nothing
        $none = Test-DockerRungSpans -TailOldest @{ Ok = $false; FirstTs = ''; Depth = 100; Code = 0 } -SinceUtc $script:SinceText
        $none.Spans | Should -Be $false
        $none.Reason | Should -Be 'the rung depth probe gave no line'
    }

    # ---- a non-empty window through door 2 ---------------------------------

    It '(i) (vi) the 14/12 false closure: the tail slice read holds window lines the time filter lacks => doors-disagree, both reaches named' {
        $v = Test-DockerWindowTailSpan -WindowLines $script:Window -SliceOk $true -SliceLines (@($script:Window) + $script:AfterHole) -TailOldest (FeProbe $script:KOldest) -SinceUtc $script:SinceText
        $v.Verdict | Should -Be 'doors-disagree'
        $v.Same | Should -Be 2
        $v.New | Should -Be 3
        $v.Lacked | Should -Be 0
        # T1 = where door 1 stopped (22:20:49.7967320Z), T2 = where door 2 reaches
        $v.Door1StopUtc | Should -Be (FeStampOf $script:Window[1])
        $v.Door1StopUtc | Should -Be '2026-12-14T22:20:49.796732000Z'
        $v.Door2StartUtc | Should -Be $script:KOldest
        $v.Reason | Should -Match ('time filter stopped at {0} while the tail path reaches back to {1}' -f [regex]::Escape($v.Door1StopUtc), [regex]::Escape($script:KOldest))
    }

    It '(ii) a healthy non-empty window: the rung spans it and its slice read holds exactly the window lines => closed' {
        $v = Test-DockerWindowTailSpan -WindowLines $script:Window -SliceOk $true -SliceLines $script:Window -TailOldest (FeProbe $script:KOldest) -SinceUtc $script:SinceText
        $v.Verdict | Should -Be 'closed'
        $v.Spans | Should -Be $true
        $v.Same | Should -Be 2
        $v.Door2StartUtc | Should -Be $script:KOldest
        $v.Reason | Should -Match 'closed by the tail span read'
    }

    It '(ii) NAMED MUTANT "a rung that covers without spanning" (review 15/12, blocking item 3): the same lines, a newest-K set that starts inside the window => untested, never closed' {
        $insideTs = FeStampOf (FeLine $script:Since.AddMinutes(3) 'x')
        $v = Test-DockerWindowTailSpan -WindowLines $script:Window -SliceOk $true -SliceLines $script:Window -TailOldest (FeProbe $insideTs) -SinceUtc $script:SinceText
        $v.Verdict | Should -Be 'untested'
        $v.Spans | Should -Be $false
        $v.Same | Should -Be 2
        $v.New | Should -Be 0
        $v.Lacked | Should -Be 0
        $v.Reason | Should -Match 'holds exactly the 2 window line\(s\), but .*INSIDE the window'
    }

    It 'a slice read that did not complete, or a rung whose depth probe gave no line, compares nothing => untested' {
        $k = Test-DockerWindowTailSpan -WindowLines $script:Window -SliceOk $false -SliceLines $script:Window -TailOldest (FeProbe $script:KOldest) -SinceUtc $script:SinceText
        $k.Verdict | Should -Be 'untested'
        $k.Reason | Should -Match 'did not complete'
        $n = Test-DockerWindowTailSpan -WindowLines $script:Window -SliceOk $true -SliceLines @($script:Window[0]) -TailOldest $null -SinceUtc $script:SinceText
        $n.Verdict | Should -Be 'untested'
        $n.Lacked | Should -Be 1
        $n.Reason | Should -Match 'depth probe gave no line - not measured'
    }

    It 'door 1 holds a line INSIDE the newest-K set that door 2 lacks => doors-disagree: the tail path missed lines that exist' {
        $v = Test-DockerWindowTailSpan -WindowLines $script:Window -SliceOk $true -SliceLines @($script:Window[0]) -TailOldest (FeProbe $script:KOldest) -SinceUtc $script:SinceText
        $v.Verdict | Should -Be 'doors-disagree'
        $v.Lacked | Should -Be 1
        $v.Reason | Should -Match 'tail path missed lines that exist'
    }

    It 'door 1 lines all OLDER than the newest-K set are consistent so far => untested, a deeper rung decides' {
        $insideTs = FeStampOf (FeLine $script:Since.AddMinutes(3) 'x')
        $v = Test-DockerWindowTailSpan -WindowLines @($script:Window[0]) -SliceOk $true -SliceLines @() -TailOldest (FeProbe $insideTs) -SinceUtc $script:SinceText
        $v.Verdict | Should -Be 'untested'
        $v.Lacked | Should -Be 1
        $v.Reason | Should -Match 'all OLDER than the newest-K set'
    }

    It '(fix 8, through the rung) the same stamp over another text is not the window line: door 2 holds a line door 1 lacks' {
        $w = FeLine $script:Since.AddMinutes(2) '[Request] pid=1 reqN=10 model=x'
        $other = FeLine $script:Since.AddMinutes(2) '[Failover] configured=4 auto=on'
        $v = Test-DockerWindowTailSpan -WindowLines @($w) -SliceOk $true -SliceLines @($other) -TailOldest (FeProbe $script:KOldest) -SinceUtc $script:SinceText
        $v.Verdict | Should -Be 'doors-disagree'
        $v.Same | Should -Be 0
        $v.New | Should -Be 1
        $v.Lacked | Should -Be 1
    }

    # ---- where ONE forward read brackets the window (criterion ii) ----------

    It 'the forward read names its bracket: X at-or-before --since, Y at-or-after --until, door 1 stop, and whether door 2 names the same newest line' {
        $span = @($script:X) + $script:Window + @($script:Y, $script:Last)
        $b = Get-DockerSpanBracket -WindowLines $script:Window -SpanLines $span -SinceUtc $script:SinceText -UntilUtc $script:UntilText -TailNewestTs (FeStampOf $script:Last) -TailNewestText $script:LastText
        $b.SpanLines | Should -Be 5
        $b.HasBefore | Should -Be $true
        $b.BeforeUtc | Should -Be (FeStampOf $script:X)
        $b.HasAfter | Should -Be $true
        $b.AfterUtc | Should -Be (FeStampOf $script:Y)
        $b.StopUtc | Should -Be (FeStampOf $script:Window[1])
        $b.LastUtc | Should -Be (FeStampOf $script:Last)
        $b.NewestAgrees | Should -Be $true
        $b.WindowSame | Should -Be 2
        $b.WindowLacked | Should -Be 0
        $b.WindowNew | Should -Be 0
        # the newest line of door 2 at the same instant, another text: NOT the same line
        $o = Get-DockerSpanBracket -WindowLines $script:Window -SpanLines $span -SinceUtc $script:SinceText -UntilUtc $script:UntilText -TailNewestTs (FeStampOf $script:Last) -TailNewestText '[Request] pid=1 reqN=99 model=y'
        $o.NewestAgrees | Should -Be $false
        # a line AT --since is door 1 side of the slice, a line AT --until the other
        $atS = FeLine $script:Since '[Request] pid=1 reqN=3 model=x'
        $atU = FeLine $script:Until '[Request] pid=1 reqN=4 model=x'
        $c = Get-DockerSpanBracket -WindowLines @() -SpanLines @($atS, $atU) -SinceUtc $script:SinceText -UntilUtc $script:UntilText
        $c.HasBefore | Should -Be $true
        $c.BeforeUtc | Should -Be (FeStampOf $atS)
        $c.HasAfter | Should -Be $true
        $c.AfterUtc | Should -Be (FeStampOf $atU)
        # door 1's newest line before the close is the line at --since itself
        $c.StopUtc | Should -Be (FeStampOf $atS)
        $c.NewestAgrees | Should -Be $false
    }

    # ---- the last word: Test-DockerForwardSpan ------------------------------

    It 'closed-by-end-of-log: both doors end inside the window on the SAME line, and the forward read reaches at-or-before --since' {
        $w = FeLine $script:Since.AddMinutes(2) '[Request] pid=1 reqN=20 model=x'
        $v = Test-DockerForwardSpan -WindowLines @($w) -SinceUtc $script:SinceText -UntilUtc $script:UntilText -TailNewestTs (FeStampOf $w) -TailNewestText '[Request] pid=1 reqN=20 model=x' -ReachStartUtc $script:KOldest -ReachDepth 100 -SpanOk $true -SpanLines @($script:X, $w)
        $v.Verdict | Should -Be 'coherent'
        $v.Closure | Should -Be 'closed-by-end-of-log'
        $v.Reason | Should -Match 'closed by the end of the log'
        # the retained log starting inside the window is door 1's own side too
        $first = FeLine $script:Since.AddMinutes(1) '[claudish] proxy listening'
        $r = Test-DockerForwardSpan -WindowLines @($first, $w) -SinceUtc $script:SinceText -UntilUtc $script:UntilText -TailNewestTs (FeStampOf $w) -TailNewestText '[Request] pid=1 reqN=20 model=x' -ReachStartUtc (FeStampOf $first) -ReachDepth 100 -RetainedStartUtc (FeStampOf $first) -SpanOk $true -SpanLines @($first, $w)
        $r.Closure | Should -Be 'closed-by-end-of-log'
    }

    It '(review 15/12, blocking item 2) NAMED MUTANT "the window last stamp alone closes": door 2 names another line => doors-disagree' {
        $w = FeLine $script:Since.AddMinutes(2) '[Request] pid=1 reqN=20 model=x'
        # same instant, another text
        $v = Test-DockerForwardSpan -WindowLines @($w) -SinceUtc $script:SinceText -UntilUtc $script:UntilText -TailNewestTs (FeStampOf $w) -TailNewestText '[Request] pid=1 reqN=21 model=y' -ReachStartUtc $script:KOldest -ReachDepth 100 -SpanOk $true -SpanLines @($script:X, $w)
        $v.Verdict | Should -Be 'doors-disagree'
        $v.Closure | Should -Be ''
        $v.Reason | Should -Match 'not on the same line'
        # door 2's newest line is later than door 1's, and before --until
        $later = FeLine $script:Since.AddMinutes(4) '[Request] pid=1 reqN=22 model=x'
        $l = Test-DockerForwardSpan -WindowLines @($w) -SinceUtc $script:SinceText -UntilUtc $script:UntilText -TailNewestTs (FeStampOf $later) -TailNewestText '[Request] pid=1 reqN=22 model=x' -ReachStartUtc $script:KOldest -ReachDepth 100 -SpanOk $true -SpanLines @($script:X, $w)
        $l.Verdict | Should -Be 'doors-disagree'
        $l.Closure | Should -Be ''
        # both end before --until on the same line, but the forward read holds
        # no line at-or-before --since and the retained start is not inside
        $n = Test-DockerForwardSpan -WindowLines @($w) -SinceUtc $script:SinceText -UntilUtc $script:UntilText -TailNewestTs (FeStampOf $w) -TailNewestText '[Request] pid=1 reqN=20 model=x' -ReachStartUtc $script:KOldest -ReachDepth 100 -SpanOk $true -SpanLines @($w)
        $n.Verdict | Should -Be 'untested'
        $n.Reason | Should -Match 'holds no line at-or-before --since'
    }

    It 'door 2 newest line lies BEYOND the forward read own upper bound: door 1 was never asked about it => untested, never doors-disagree' {
        $span = @($script:X) + $script:Window
        # the read stopped one minute past --until; door 2's newest line is
        # fifteen hours later.
        $bound = $script:Until.AddMinutes(1).ToString('yyyy-MM-ddTHH:mm:ss.fffZ', $inv)
        $v = Test-DockerForwardSpan -WindowLines $script:Window -SinceUtc $script:SinceText -UntilUtc $script:UntilText -TailNewestTs (FeStampOf $script:Last) -TailNewestText $script:LastText -ReachStartUtc $script:KOldest -ReachDepth 100 -SpanOk $true -SpanLines $span -SpanUntilUtc $bound
        $v.Verdict | Should -Be 'untested'
        $v.Closure | Should -Be ''
        $v.Reason | Should -Match ('door 2 newest line {0} lies at-or-after the forward read own upper bound {1}' -f [regex]::Escape((FeStampOf $script:Last)), [regex]::Escape($bound))
        # NAMED MUTANT "a line door 1 was never asked about is a line door 1
        # lacks": inside the read's bound, the SAME shape is a disagreement.
        $wide = $script:Newest.AddMinutes(1).ToString('yyyy-MM-ddTHH:mm:ss.fffZ', $inv)
        $d = Test-DockerForwardSpan -WindowLines $script:Window -SinceUtc $script:SinceText -UntilUtc $script:UntilText -TailNewestTs (FeStampOf $script:Last) -TailNewestText $script:LastText -ReachStartUtc $script:KOldest -ReachDepth 100 -SpanOk $true -SpanLines $span -SpanUntilUtc $wide
        $d.Verdict | Should -Be 'doors-disagree'
        $d.Reason | Should -Match ('door 1 holds NO line at-or-after --until {0}' -f [regex]::Escape($script:UntilText))
        # an unknown bound ('') reads as unbounded: the same disagreement
        (Test-DockerForwardSpan -WindowLines $script:Window -SinceUtc $script:SinceText -UntilUtc $script:UntilText -TailNewestTs (FeStampOf $script:Last) -TailNewestText $script:LastText -ReachStartUtc $script:KOldest -ReachDepth 100 -SpanOk $true -SpanLines $span).Verdict | Should -Be 'doors-disagree'
    }

    It '(ii) ai-01 01/12: ONE forward read brackets a silent slice and no door-2 read reaches inside the bracket => closed-by-forward-read' {
        $t2Line = FeLine $script:Until.AddMinutes(2) '[Request] pid=1 reqN=30 model=x'
        $span = @($script:X, $script:Y, $t2Line, $script:Last)
        $v = Test-DockerForwardSpan -WindowLines @() -SinceUtc $script:SinceText -UntilUtc $script:UntilText -TailNewestTs (FeStampOf $script:Last) -TailNewestText $script:LastText -ReachStartUtc $script:T2Out -ReachDepth 100000 -SpanOk $true -SpanLines $span
        $v.Verdict | Should -Be 'coherent-silent'
        $v.Closure | Should -Be 'closed-by-forward-read'
        $v.Reason | Should -Match 'ONE read holds its line at-or-before --since'
        $v.Reason | Should -Match 'no door-2 read reaches inside that bracket'
        # with window lines the same closure reads them: coherent
        $w = FeLine $script:Since.AddMinutes(2) '[Failover] ARMED bucket q (sonnet nominal) ttl=10min'
        $c = Test-DockerForwardSpan -WindowLines @($w) -SinceUtc $script:SinceText -UntilUtc $script:UntilText -TailNewestTs (FeStampOf $script:Last) -TailNewestText $script:LastText -ReachStartUtc $script:T2Out -ReachDepth 100000 -SpanOk $true -SpanLines (@($script:X, $w) + @($script:Y, $t2Line, $script:Last))
        $c.Verdict | Should -Be 'coherent'
        $c.Closure | Should -Be 'closed-by-forward-read'
        # the retained log starting inside the window is the left side
        $first = FeLine $script:Since.AddMinutes(1) '[claudish] proxy listening'
        # (that first line lies inside the window, so door 1's own read holds
        # it: a window read without it is a log that moved, refused below)
        $r = Test-DockerForwardSpan -WindowLines @($first) -SinceUtc $script:SinceText -UntilUtc $script:UntilText -TailNewestTs (FeStampOf $script:Last) -TailNewestText $script:LastText -ReachStartUtc $script:T2Out -ReachDepth 100000 -RetainedStartUtc (FeStampOf $first) -SpanOk $true -SpanLines @($first, $script:Y, $script:Last)
        $r.Verdict | Should -Be 'coherent'
        $r.Closure | Should -Be 'closed-by-forward-read'
        $r.Reason | Should -Match 'ONE read holds the first line of the retained log'
        $moved = Test-DockerForwardSpan -WindowLines @() -SinceUtc $script:SinceText -UntilUtc $script:UntilText -TailNewestTs (FeStampOf $script:Last) -TailNewestText $script:LastText -ReachStartUtc $script:T2Out -ReachDepth 100000 -RetainedStartUtc (FeStampOf $first) -SpanOk $true -SpanLines @($first, $script:Y, $script:Last)
        $moved.Verdict | Should -Be 'untested'
        $moved.Reason | Should -Match 'the log moved under the collector'
    }

    It '(i) ai-01 02/12 03:00Z: door 2 reaches INTO the bracket and its cross-read holds a line the forward read lacks => doors-disagree, naming T1 and T2' {
        $hole = FeLine $script:Since.AddMinutes(-1) '[Request] pid=1 reqN=31 model=x'
        # `--until` keeps the line AT Y: it is the forward read's own side
        # of the bracket, never a line door 1 lacks.
        $cross = @($hole, $script:Y)
        $v = Test-DockerForwardSpan -WindowLines @() -SinceUtc $script:SinceText -UntilUtc $script:UntilText -TailNewestTs (FeStampOf $script:Last) -TailNewestText $script:LastText -ReachStartUtc $script:T2In -ReachDepth 10000 -SpanOk $true -SpanLines @($script:X, $script:Y, $script:Last) -BracketOk $true -BracketLines $cross
        $v.Verdict | Should -Be 'doors-disagree'
        $v.Closure | Should -Be ''
        $v.Reason | Should -Match ('the tail cross-read of the bracket \[{0}, {1}\) holds 1 line\(s\) the forward read lacks, first at {2}' -f [regex]::Escape((FeStampOf $script:X)), [regex]::Escape((FeStampOf $script:Y)), [regex]::Escape((FeStampOf $hole)))
        # the line AT Y alone is not a disagreement
        (Test-DockerForwardSpan -WindowLines @() -SinceUtc $script:SinceText -UntilUtc $script:UntilText -TailNewestTs (FeStampOf $script:Last) -TailNewestText $script:LastText -ReachStartUtc $script:T2In -ReachDepth 10000 -SpanOk $true -SpanLines @($script:X, $script:Y, $script:Last) -BracketOk $true -BracketLines @($script:Y)).Closure | Should -Be 'closed-by-forward-read'
    }

    It 'door 2 reaches into the bracket and its cross-read must hold there every line the forward read holds at-or-after its reach - the tail path missing lines that exist is a disagreement too' {
        # one line inside the window, at-or-after T2 (T2 = --since less 2 min)
        $pre = FeLine $script:Since.AddMinutes(1) '[Failover] ARMED bucket q (sonnet nominal) ttl=10min'
        $span = @($script:X, $pre, $script:Y, $script:Last)
        $common = @{ WindowLines = @($pre); SinceUtc = $script:SinceText; UntilUtc = $script:UntilText; TailNewestTs = (FeStampOf $script:Last); TailNewestText = $script:LastText; SpanOk = $true; SpanLines = $span; BracketOk = $true }
        # the cross-read holds it: closed, the window is coherent
        $ok = Test-DockerForwardSpan @common -ReachStartUtc $script:T2In -ReachDepth 10000 -BracketLines @($pre, $script:Y)
        $ok.Verdict | Should -Be 'coherent'
        $ok.Closure | Should -Be 'closed-by-forward-read'
        $ok.Reason | Should -Match 'its cross-read of that bracket holds no line the forward read lacks'
        # it lacks it, although the newest-K set reaches back to T2In:
        # NAMED MUTANT "only lines door 2 adds count"
        $lack = Test-DockerForwardSpan @common -ReachStartUtc $script:T2In -ReachDepth 10000 -BracketLines @($script:Y)
        $lack.Verdict | Should -Be 'doors-disagree'
        $lack.Reason | Should -Match ('lacks 1 of the line\(s\) the forward read holds at-or-after it, last at {0}' -f [regex]::Escape((FeStampOf $pre)))
        # the newest-K set spans the WHOLE bracket: a lacked line is the
        # first rule, not this one
        $deep = FeStampOf (FeLine $script:Since.AddMinutes(-9) 'x')
        $whole = Test-DockerForwardSpan @common -ReachStartUtc $deep -ReachDepth 1000000 -BracketLines @($script:Y)
        $whole.Verdict | Should -Be 'doors-disagree'
        # (X and the line before the window: two)
        $whole.Reason | Should -Match 'the newest-K set spans the bracket .* but the tail cross-read lacks 2 of its line'
    }

    It 'refusal is the default: an incomplete read, an unknown reach or newest line, a moved log, or a cross-read that did not complete => untested' {
        $w = FeLine $script:Since.AddMinutes(2) '[Request] pid=1 reqN=20 model=x'
        $base = @{ WindowLines = @($w); SinceUtc = $script:SinceText; UntilUtc = $script:UntilText; TailNewestTs = (FeStampOf $script:Last); TailNewestText = $script:LastText; ReachStartUtc = $script:T2In; ReachDepth = 10000; SpanLines = @($script:X, $w, $script:Y, $script:Last) }
        (Test-DockerForwardSpan @base -SpanOk $false).Reason | Should -Match 'forward read of the bracket did not complete'
        # a key bound by the splat AND by name is a binding error under Windows PowerShell 5.1 (pwsh 7 tolerates it): the override rides a copy
        $noNewest = $base.Clone(); $noNewest['TailNewestTs'] = ''
        (Test-DockerForwardSpan @noNewest -SpanOk $true).Reason | Should -Match 'door 2 held no newest line'
        $moved = $base.Clone(); $moved['SpanLines'] = @($script:X, $script:Y, $script:Last)
        $nb = Test-DockerForwardSpan @moved -SpanOk $true
        $nb.Verdict | Should -Be 'untested'
        $nb.Reason | Should -Match 'the log moved under the collector'
        # T2 lies inside the bracket and no rung depth is known to cross-read it
        $noDepth = $base.Clone(); $noDepth['ReachDepth'] = 0
        (Test-DockerForwardSpan @noDepth -SpanOk $true).Reason | Should -Match 'no rung depth is known to cross-read it'
        (Test-DockerForwardSpan @base -SpanOk $true -BracketOk $false).Reason | Should -Match 'cross-read of the bracket .* did not complete'
        # no rung answered: the forward read alone cannot close
        $noRung = $base.Clone(); $noRung['ReachStartUtc'] = ''
        $nr = Test-DockerForwardSpan @noRung -SpanOk $true
        $nr.Verdict | Should -Be 'untested'
        $nr.Reason | Should -Match 'no tail rung answered'
        # the forward read has a line at-or-after --until but none at-or-before
        # --since: ONE read does not reach both sides of the slice
        $one = Test-DockerForwardSpan -WindowLines @() -SinceUtc $script:SinceText -UntilUtc $script:UntilText -TailNewestTs (FeStampOf $script:Last) -TailNewestText $script:LastText -ReachStartUtc $script:T2Out -ReachDepth 100000 -SpanOk $true -SpanLines @($script:Y, $script:Last)
        $one.Verdict | Should -Be 'untested'
        $one.Reason | Should -Match 'one read does not reach both sides of the slice'
        # door 2's own reading of the WINDOW holds a line door 1 lacks: named
        # before any bracket is judged
        $d2 = Test-DockerForwardSpan -WindowLines @($w) -SinceUtc $script:SinceText -UntilUtc $script:UntilText -TailNewestTs (FeStampOf $script:Last) -TailNewestText $script:LastText -ReachStartUtc $script:KOldest -ReachDepth 100 -Door2Lines @(, @($w, $script:AfterHole[2])) -SpanOk $true -SpanLines @($script:X, $w, $script:Y, $script:Last)
        $d2.Verdict | Should -Be 'doors-disagree'
        $d2.Reason | Should -Match 'door 2 reading 1 holds 1 line\(s\) inside the window that the --since read lacks'
    }

    It '(vii) a life change inside the window whose banner no reading holds forbids a door-1 closure: boot-unread' {
        $v = Test-DockerForwardSpan -WindowLines @() -SinceUtc $script:SinceText -UntilUtc $script:UntilText -TailNewestTs (FeStampOf $script:Last) -TailNewestText $script:LastText -ReachStartUtc $script:T2Out -ReachDepth 100000 -SpanOk $true -SpanLines @($script:X, $script:Y) -BootContradiction $true -StartedAtUtc $script:StartStamp -Door1StopUtc (FeStampOf $script:Window[1])
        $v.Verdict | Should -Be 'boot-unread'
        $v.Closure | Should -Be ''
        $v.Reason | Should -Match ('the instance changed inside the window \(started {0}\) and no reading holds a \[Failover\] line at-or-after that start' -f [regex]::Escape($script:StartStamp))
        $v.Reason | Should -Match ('door 1 stop {0}, door 2 reach start {1}' -f [regex]::Escape((FeStampOf $script:Window[1])), [regex]::Escape($script:T2Out))
        # the closure is forbidden whatever door 2 reaches: a reach that would
        # have closed the slice (rule 7) closes nothing here
        (Test-DockerForwardSpan -WindowLines @() -SinceUtc $script:SinceText -UntilUtc $script:UntilText -TailNewestTs (FeStampOf $script:Last) -TailNewestText $script:LastText -ReachStartUtc $script:KOldest -ReachDepth 100 -SpanOk $true -SpanLines @($script:X, $script:Y) -BootContradiction $true -StartedAtUtc $script:StartStamp).Verdict | Should -Be 'boot-unread'
        # no door-1 stop known: the reason says so
        $n = Test-DockerForwardSpan -WindowLines @() -SinceUtc $script:SinceText -UntilUtc $script:UntilText -TailNewestTs (FeStampOf $script:Last) -TailNewestText $script:LastText -ReachStartUtc '' -SpanOk $true -SpanLines @() -BootContradiction $true -StartedAtUtc $script:StartStamp
        $n.Verdict | Should -Be 'boot-unread'
        $n.Reason | Should -Match 'door 1 stop \(not read\), door 2 reach start \(not measured\)'
    }

    # ---- the boot contradiction (criterion vii) -----------------------------

    It '(vii) a life change inside the window with no [Failover] line at-or-after its start, in ANY reading, is a contradiction whose reason names every reading searched' {
        $c = Test-DockerBootContradiction -InstanceChanged $true -StartedAtUtc $script:StartStamp -SinceUtc $script:SinceText -UntilUtc $script:UntilText -WindowLines $script:Window -OtherLines @(, @($script:PreHole))
        $c.Contradiction | Should -Be $true
        $c.Readings | Should -Be 2
        $c.Reason | Should -Match ('the instance changed inside the window \(new life started {0}, within \[--since {1}, --until {2}\)\)' -f [regex]::Escape($script:StartStamp), [regex]::Escape($script:SinceText), [regex]::Escape($script:UntilText))
        # NAMED MUTANT "a nameless verdict": each reading is in the reason,
        # with the count of stamped lines it was judged on.
        $c.Reason | Should -Match 'the --since window \(door 1\): 2 line\(s\)'
        $c.Reason | Should -Match 'door 2 reading 1: 1 line\(s\)'
        $c.Reason | Should -Match 'the new life beginning was not read'
        # two door-2 readings: both named
        $two = Test-DockerBootContradiction -InstanceChanged $true -StartedAtUtc $script:StartStamp -SinceUtc $script:SinceText -UntilUtc $script:UntilText -WindowLines $script:Window -OtherLines (@(, @($script:PreHole)) + @(, @()))
        $two.Contradiction | Should -Be $true
        $two.Readings | Should -Be 3
        $two.Reason | Should -Match 'door 2 reading 2: 0 line\(s\)'
    }

    It 'no life change, a start outside the window, or a banner at-or-after the start in any reading => no contradiction' {
        $common = @{ StartedAtUtc = $script:StartStamp; SinceUtc = $script:SinceText; UntilUtc = $script:UntilText; WindowLines = $script:Window }
        (Test-DockerBootContradiction -InstanceChanged $false @common).Contradiction | Should -Be $false
        (Test-DockerBootContradiction -InstanceChanged $true -StartedAtUtc (FeStampOf (FeLine $script:Since.AddMinutes(-1) 'x')) -SinceUtc $script:SinceText -UntilUtc $script:UntilText -WindowLines $script:Window).Contradiction | Should -Be $false
        (Test-DockerBootContradiction -InstanceChanged $true -StartedAtUtc (FeStampOf (FeLine $script:Until 'x')) -SinceUtc $script:SinceText -UntilUtc $script:UntilText -WindowLines $script:Window).Contradiction | Should -Be $false
        # the banner is in door 1's window
        $bannerInWindow = $common.Clone(); $bannerInWindow['WindowLines'] = (@($script:Window) + @($script:AfterHole[0]))
        (Test-DockerBootContradiction -InstanceChanged $true @bannerInWindow).Contradiction | Should -Be $false
        # the banner is in a door-2 reading only
        (Test-DockerBootContradiction -InstanceChanged $true @common -OtherLines @(, @($script:AfterHole))).Contradiction | Should -Be $false
        # a [Failover] line BEFORE the start is not the new life's banner
        $old = FeLine $script:StartedAt.AddSeconds(-1) '[Failover] ARMED bucket old (sonnet nominal) ttl=10min'
        $oldBanner = $common.Clone(); $oldBanner['WindowLines'] = @($old)
        (Test-DockerBootContradiction -InstanceChanged $true @oldBanner -OtherLines @(, @($old))).Contradiction | Should -Be $true
        # an unparsable start is no boundary
        (Test-DockerBootContradiction -InstanceChanged $true -StartedAtUtc 'not-a-stamp' -SinceUtc $script:SinceText -UntilUtc $script:UntilText -WindowLines $script:Window).Contradiction | Should -Be $false
    }

    It '(vii) the contradiction dissolves when the new life lines WERE read: a door-2 reach start at-or-before the start, or a whole-retained-log read' {
        $common = @{ InstanceChanged = $true; StartedAtUtc = $script:StartStamp; SinceUtc = $script:SinceText; UntilUtc = $script:UntilText; WindowLines = $script:Window }
        $after = FeStampOf (FeLine $script:StartedAt.AddMinutes(1) 'x')
        (Test-DockerBootContradiction @common -ReachStartUtc $after).Contradiction | Should -Be $true
        $reach = Test-DockerBootContradiction @common -ReachStartUtc $script:StartStamp
        $reach.Contradiction | Should -Be $false
        $reach.Reason | Should -Match ('no contradiction: door 2 reaches back to {0}, at-or-before the new life start' -f [regex]::Escape($script:StartStamp))
        $whole = Test-DockerBootContradiction @common -ReachStartUtc $after -Door2WholeLog $true
        $whole.Contradiction | Should -Be $false
        $whole.Reason | Should -Match 'door 2 read the whole retained log'
        # a reach start that does not parse is no reach
        (Test-DockerBootContradiction @common -ReachStartUtc 'not-a-stamp').Contradiction | Should -Be $true
    }

    # ---- how far door 2 provably reaches (criterion i) ---------------------

    It '(i) the reach is the oldest line of the deepest answering rung, in depth order whatever the order given' {
        $a = FeStampOf (FeLine $script:Since.AddHours(-1) 'a')
        $b = FeStampOf (FeLine $script:Since.AddHours(-2) 'b')
        $c = FeStampOf (FeLine $script:Since.AddHours(-3) 'c')
        $r = Get-DockerTailReachStart -Rungs @(@{ Depth = 100000; OldestTs = $b }, @{ Depth = 100; OldestTs = $a }, @{ Depth = 1000000; OldestTs = $c })
        $r.StartUtc | Should -Be $c
        $r.Depth | Should -Be 1000000
        $r.Count | Should -Be 3
        @($r.DegenerateDepths).Count | Should -Be 0
        $r.RejectedDepth | Should -Be 0
    }

    It 'a SILENT rung ends the answer: nothing deeper than it was read, so the reach is what the rungs before it saw' {
        $a = FeStampOf (FeLine $script:Since.AddHours(-1) 'a')
        $c = FeStampOf (FeLine $script:Since.AddHours(-3) 'c')
        $r = Get-DockerTailReachStart -Rungs @(@{ Depth = 100; OldestTs = $a }, @{ Depth = 1000; OldestTs = '' }, @{ Depth = 10000; OldestTs = $c })
        $r.StartUtc | Should -Be $a
        $r.Depth | Should -Be 100
        $r.Count | Should -Be 1
        (@($r.DegenerateDepths) -join ',') | Should -Be '1000'
        # an unparsable oldest line is a silent rung
        $u = Get-DockerTailReachStart -Rungs @(@{ Depth = 100; OldestTs = $a }, @{ Depth = 1000; OldestTs = 'not-a-stamp' }, @{ Depth = 10000; OldestTs = $c })
        $u.StartUtc | Should -Be $a
        (@($u.DegenerateDepths) -join ',') | Should -Be '1000'
    }

    It '(review 15/12, blocking item 4) NAMED MUTANT "a regressing rung is taken for the reach": a deeper rung whose oldest line is NEWER is rejected, reported, and ends the walk' {
        $a = FeStampOf (FeLine $script:Since.AddHours(-2) 'a')
        $b = FeStampOf (FeLine $script:Since.AddHours(-1) 'b')
        $c = FeStampOf (FeLine $script:Since.AddHours(-3) 'c')
        $r = Get-DockerTailReachStart -Rungs @(@{ Depth = 100; OldestTs = $a }, @{ Depth = 1000; OldestTs = $b }, @{ Depth = 10000; OldestTs = $c })
        $r.StartUtc | Should -Be $a
        $r.Depth | Should -Be 100
        $r.Count | Should -Be 1
        (@($r.DegenerateDepths) -join ',') | Should -Be '1000'
        $r.RejectedDepth | Should -Be 1000
    }

    It 'no rung, or only silent rungs: the reach is NOT measured' {
        $e = Get-DockerTailReachStart -Rungs @()
        $e.StartUtc | Should -Be ''
        $e.Depth | Should -Be 0
        $e.Count | Should -Be 0
        $s = Get-DockerTailReachStart -Rungs @(@{ Depth = 100; OldestTs = '' })
        $s.StartUtc | Should -Be ''
        (@($s.DegenerateDepths) -join ',') | Should -Be '100'
    }

    # ---- the reach fit (#1701 review 16/12, blocking B1) -------------------

    It '(B1) the fit is WANTED when a shallower answering rung answers strictly NEWER than the reach and rule 7 is about to close: Lo = the deepest such rung, Hi = the reach own depth' {
        $x = FeLine $script:Since.AddMinutes(-30) '[Request] pid=1 reqN=1 model=x'
        $y = FeLine $script:Until.AddHours(3) '[Request] pid=1 reqN=2 model=x'
        $br = Get-DockerSpanBracket -WindowLines @() -SpanLines @($x, $y) -SinceUtc $script:SinceText -UntilUtc $script:UntilText -TailNewestTs (FeStampOf $y) -TailNewestText '[Request] pid=1 reqN=2 model=x'
        $r100 = FeStampOf (FeLine $script:Until.AddHours(6) 'a')
        $r10k = FeStampOf (FeLine $script:Until.AddHours(5) 'a')
        $w = Test-DockerReachFitWanted -Rungs @(@{ Depth = 100; OldestTs = $r100 }, @{ Depth = 10000; OldestTs = $r10k }, @{ Depth = 100000000; OldestTs = (FeStampOf $y) }) -ReachDepth 100000000 -ReachStartUtc (FeStampOf $y) -SpanOk $true -Bracket $br
        $w.Wanted | Should -Be $true
        $w.LoDepth | Should -Be 10000
        $w.LoTs | Should -Be $r10k
        $w.HiDepth | Should -Be 100000000
    }

    It '(B1) NAMED MUTANT "the search is asked on a closure rule 7 does not make": not wanted when the reach lies inside the bracket, the read is incomplete, the window moved, the left side is missing, or no shallower rung answers newer' {
        $x = FeLine $script:Since.AddMinutes(-30) '[Request] pid=1 reqN=1 model=x'
        $y = FeLine $script:Until.AddHours(3) '[Request] pid=1 reqN=2 model=x'
        $yText = (FeStampOf $y)
        $yBody = '[Request] pid=1 reqN=2 model=x'
        $br = Get-DockerSpanBracket -WindowLines @() -SpanLines @($x, $y) -SinceUtc $script:SinceText -UntilUtc $script:UntilText -TailNewestTs $yText -TailNewestText $yBody
        $newer = FeStampOf (FeLine $script:Until.AddHours(5) 'a')
        $rungs = @(@{ Depth = 10000; OldestTs = $newer }, @{ Depth = 100000000; OldestTs = $yText })
        # the healthy shape: every rung answers the reach's own line
        (Test-DockerReachFitWanted -Rungs @(@{ Depth = 10000; OldestTs = $yText }, @{ Depth = 100000000; OldestTs = $yText }) -ReachDepth 100000000 -ReachStartUtc $yText -SpanOk $true -Bracket $br).Wanted | Should -Be $false
        # the reach lies INSIDE the bracket (older than the after-line): the
        # cross-read governs
        $inside = FeLine $script:Until.AddMinutes(45) '[Request] pid=1 reqN=2 model=x'
        $brIn = Get-DockerSpanBracket -WindowLines @() -SpanLines @($x, $inside) -SinceUtc $script:SinceText -UntilUtc $script:UntilText -TailNewestTs (FeStampOf $inside) -TailNewestText $yBody
        (Test-DockerReachFitWanted -Rungs $rungs -ReachDepth 100000000 -ReachStartUtc (FeStampOf (FeLine $script:Since.AddMinutes(10) 'in')) -SpanOk $true -Bracket $brIn).Wanted | Should -Be $false
        # the forward read did not complete
        (Test-DockerReachFitWanted -Rungs $rungs -ReachDepth 100000000 -ReachStartUtc $yText -SpanOk $false -Bracket $br).Wanted | Should -Be $false
        # no line at-or-after --until
        $brNoAfter = Get-DockerSpanBracket -WindowLines @() -SpanLines @($x) -SinceUtc $script:SinceText -UntilUtc $script:UntilText -TailNewestTs $yText -TailNewestText $yBody
        (Test-DockerReachFitWanted -Rungs $rungs -ReachDepth 100000000 -ReachStartUtc $yText -SpanOk $true -Bracket $brNoAfter).Wanted | Should -Be $false
        # the window read held a line the forward read lacked: the log moved
        $wline = FeLine $script:Since.AddMinutes(5) '[Request] pid=1 reqN=3 model=x'
        $brMoved = Get-DockerSpanBracket -WindowLines @($wline) -SpanLines @($x, $y) -SinceUtc $script:SinceText -UntilUtc $script:UntilText -TailNewestTs $yText -TailNewestText $yBody
        (Test-DockerReachFitWanted -Rungs $rungs -ReachDepth 100000000 -ReachStartUtc $yText -SpanOk $true -Bracket $brMoved).Wanted | Should -Be $false
        # no left side: no line at-or-before --since, retained log not inside
        $y2 = FeLine $script:Until.AddHours(3) '[Request] pid=1 reqN=2 model=x'
        $brNoLeft = Get-DockerSpanBracket -WindowLines @() -SpanLines @($y2) -SinceUtc $script:SinceText -UntilUtc $script:UntilText -TailNewestTs $yText -TailNewestText $yBody
        (Test-DockerReachFitWanted -Rungs $rungs -ReachDepth 100000000 -ReachStartUtc $yText -SpanOk $true -Bracket $brNoLeft).Wanted | Should -Be $false
        # the retained log starts inside the window: its first line IS the left side
        (Test-DockerReachFitWanted -Rungs $rungs -ReachDepth 100000000 -ReachStartUtc $yText -SpanOk $true -Bracket $brNoLeft -RetainedInside $true).Wanted | Should -Be $true
        # no shallower rung answers newer: the same line as the reach
        (Test-DockerReachFitWanted -Rungs @(@{ Depth = 10000; OldestTs = $yText }, @{ Depth = 100000000; OldestTs = $yText }) -ReachDepth 100000000 -ReachStartUtc $yText -SpanOk $true -Bracket $br).Wanted | Should -Be $false
        # a silent rung is ignored: no Lo -> not wanted
        (Test-DockerReachFitWanted -Rungs @(@{ Depth = 10000; OldestTs = '' }, @{ Depth = 100000000; OldestTs = $yText }) -ReachDepth 100000000 -ReachStartUtc $yText -SpanOk $true -Bracket $br).Wanted | Should -Be $false
    }

    It '(B1) the search: bisect narrows on SAME (Hi) and NEWER (Lo), an OLDER answer opens the climb, the climb rejects the first depth that is not older, and the state given to Step is never modified' {
        $start = FeStampOf (FeLine $script:Until.AddHours(3) 'live')
        $f0 = New-DockerReachFit -LoDepth 10000 -HiDepth 100000000 -StartTs $start -MaxProbes 40 -Confirm 16
        $f0.Phase | Should -Be 'bisect'
        $f0.Next | Should -Be 50005000
        $f0.Probes | Should -Be 0
        # SAME as Start -> Hi = depth
        $f1 = Step-DockerReachFit -Fit $f0 -OldestTs $start
        $f1.Hi | Should -Be 50005000
        $f1.Lo | Should -Be 10000
        $f1.Phase | Should -Be 'bisect'
        $f1.Probes | Should -Be 1
        $f1.Next | Should -Be 25007500
        $f1.Reach | Should -Be 0
        # the state given is untouched
        $f0.Probes | Should -Be 0
        $f0.Next | Should -Be 50005000
        $f0.Hi | Should -Be 100000000
        # NEWER than Start -> Lo = depth
        $newer = FeStampOf (FeLine $script:Until.AddHours(5) 'live')
        $f2 = Step-DockerReachFit -Fit $f1 -OldestTs $newer
        $f2.Lo | Should -Be 25007500
        $f2.Hi | Should -Be 50005000
        $f2.Next | Should -Be 37506250
        # OLDER than Start -> island found, the climb starts at 2 x depth
        $older = FeStampOf (FeLine $script:Since.AddHours(-2) 'after-hole')
        $atIsland = @{ Lo = 10000; Hi = 400585; Top = 100000000; Start = (ConvertTo-Rfc3339NanoKey -Value $start); MaxProbes = 40; Confirm = 16; ConfirmStep = 16; Probes = 8; Phase = 'bisect'; Next = 205292; Island = 0; Reach = 0; ReachTs = ''; Stop = ''; Rejected = @() }
        $f3 = Step-DockerReachFit -Fit $atIsland -OldestTs $older
        $f3.Reach | Should -Be 205292
        $f3.ReachTs | Should -Be $older
        $f3.Island | Should -Be 205292
        $f3.Phase | Should -Be 'climb'
        $f3.Next | Should -Be 410584
        $f3.Probes | Should -Be 9
        # the climb left the island: the depth is rejected, the reach stays
        $f4 = Step-DockerReachFit -Fit $f3 -OldestTs $start
        $f4.Reach | Should -Be 205292
        $f4.ReachTs | Should -Be $older
        $f4.Stop | Should -Be 'island'
        $f4.Next | Should -Be 0
        $f4.Probes | Should -Be 10
        (@($f4.Rejected) -join ',') | Should -Be '410584'
        # the climb goes on while a deeper depth still answers older
        $older2 = FeStampOf (FeLine $script:Since.AddHours(-3) 'after-hole')
        $f5 = Step-DockerReachFit -Fit $f3 -OldestTs $older2
        $f5.Reach | Should -Be 410584
        $f5.ReachTs | Should -Be $older2
        $f5.Phase | Should -Be 'climb'
        $f5.Next | Should -Be 821168
        # and stops at the top of the band: an island at 60000000 would double past Top
        $atTop = @{ Lo = 10000; Hi = 100000000; Top = 100000000; Start = (ConvertTo-Rfc3339NanoKey -Value $start); MaxProbes = 40; Confirm = 16; ConfirmStep = 16; Probes = 9; Phase = 'bisect'; Next = 60000000; Island = 0; Reach = 0; ReachTs = ''; Stop = ''; Rejected = @() }
        $fEdge = Step-DockerReachFit -Fit $atTop -OldestTs $older
        $fEdge.Reach | Should -Be 60000000
        $fEdge.Stop | Should -Be 'island-edge'
        $fEdge.Next | Should -Be 0
    }

    It '(B1) NAMED MUTANT "a same answer is a truncation": an answer equal to the reach line narrows the deep side, it is never an island' {
        $start = FeStampOf (FeLine $script:Until.AddHours(3) 'live')
        $f0 = New-DockerReachFit -LoDepth 10000 -HiDepth 100000000 -StartTs $start -MaxProbes 40 -Confirm 16
        $f1 = Step-DockerReachFit -Fit $f0 -OldestTs $start
        $f1.Island | Should -Be 0
        $f1.Reach | Should -Be 0
        $f1.Phase | Should -Be 'bisect'
        $f1.Hi | Should -Be 50005000
    }

    It '(B1) NAMED MUTANT "the confirm is skipped": a bisection that converged without an island looks ABOVE the boundary (Hi + Confirm, halved to 1) before it says no-island' {
        $start = FeStampOf (FeLine $script:Until.AddHours(3) 'live')
        $atEdge = @{ Lo = 76862; Hi = 76865; Top = 100000000; Start = (ConvertTo-Rfc3339NanoKey -Value $start); MaxProbes = 40; Confirm = 16; ConfirmStep = 16; Probes = 25; Phase = 'bisect'; Next = 76863; Island = 0; Reach = 0; ReachTs = ''; Stop = ''; Rejected = @() }
        $f1 = Step-DockerReachFit -Fit $atEdge -OldestTs $start
        $f1.Hi | Should -Be 76863
        $f1.Phase | Should -Be 'confirm'
        $f1.ConfirmStep | Should -Be 16
        $f1.Next | Should -Be 76879
        $f1.Stop | Should -Be ''
        # a confirm answer equal to the reach narrows the candidates: 8, 4, 2, 1, then no-island
        $g = $f1
        $seen = @()
        for ($i = 0; $i -lt 5; $i++) {
            $seen += [int]$g.Next
            $g = Step-DockerReachFit -Fit $g -OldestTs $start
        }
        ($seen -join ',') | Should -Be '76879,76871,76867,76865,76864'
        $g.Stop | Should -Be 'no-island'
        $g.Next | Should -Be 0
        $g.Reach | Should -Be 0
        $g.Probes | Should -Be 31
        # The same transition from the ENTRY is vacuous: adjacent bounds open
        # with Top = Hi, so no confirm candidate lies below Top - the search
        # says no-island at once, no probe spent, the reach untouched. A
        # mutant skipping the transition THERE changes no observable value:
        # it is equivalent, and is classified so on the record (16/12).
        $adjacent = New-DockerReachFit -LoDepth 76862 -HiDepth 76863 -StartTs $start -MaxProbes 40 -Confirm 16
        $adjacent.Stop | Should -Be 'no-island'
        $adjacent.Next | Should -Be 0
        $adjacent.Probes | Should -Be 0
        $adjacent.Reach | Should -Be 0
    }

    It '(B1) NAMED MUTANT "the search runs without the reach having the last word": the probe cap closes it (cap / island-cap), MaxProbes 0 disables it, and a probe that answers nothing stops the search without moving the reach' {
        $start = FeStampOf (FeLine $script:Until.AddHours(3) 'live')
        $none = New-DockerReachFit -LoDepth 10000 -HiDepth 100000000 -StartTs $start -MaxProbes 0
        $none.Stop | Should -Be 'cap'
        $none.Next | Should -Be 0
        $f = New-DockerReachFit -LoDepth 10000 -HiDepth 100000000 -StartTs $start -MaxProbes 2 -Confirm 16
        $f = Step-DockerReachFit -Fit $f -OldestTs $start
        $f = Step-DockerReachFit -Fit $f -OldestTs $start
        $f.Stop | Should -Be 'cap'
        $f.Next | Should -Be 0
        $f.Probes | Should -Be 2
        $f.Reach | Should -Be 0
        # the same cap after an island still reports the island for the re-measure
        $older = FeStampOf (FeLine $script:Since.AddHours(-2) 'after-hole')
        $f = New-DockerReachFit -LoDepth 10000 -HiDepth 100000000 -StartTs $start -MaxProbes 1 -Confirm 16
        $f = Step-DockerReachFit -Fit $f -OldestTs $older
        $f.Stop | Should -Be 'island-cap'
        $f.Next | Should -Be 0
        $f.Reach | Should -Be 50005000
        # no answer in the bisect: stop, reach untouched
        $f = New-DockerReachFit -LoDepth 10000 -HiDepth 100000000 -StartTs $start -MaxProbes 40 -Confirm 16
        $f = Step-DockerReachFit -Fit $f -OldestTs ''
        $f.Stop | Should -Be 'no-answer'
        $f.Next | Should -Be 0
        $f.Reach | Should -Be 0
    }

    It '#1771 N7 NAMED MUTANT "a silent confirm probe reads as not older": a confirm probe that answers NOTHING stops the search without a verdict - confirm-no-answer, the reach untouched, no further candidate asked' {
        # ai-01 probe R4b: the confirm phase took a silent probe for "not
        # older" and halved on to no-island. The boundary the bisection of
        # the CONTROL converged on (Lo 10000, Hi 10001), the first confirm
        # candidate due.
        $start = FeStampOf (FeLine $script:Until.AddHours(3) 'live')
        $atEdge = @{ Lo = 10000; Hi = 10001; Top = 100000000; Start = (ConvertTo-Rfc3339NanoKey -Value $start); MaxProbes = 40; Confirm = 16; ConfirmStep = 16; Probes = 26; Phase = 'confirm'; Next = 10017; Island = 0; Reach = 0; ReachTs = ''; Stop = ''; Rejected = @() }
        $f = Step-DockerReachFit -Fit $atEdge -OldestTs ''
        $f.Stop | Should -Be 'confirm-no-answer'
        $f.Next | Should -Be 0
        $f.Reach | Should -Be 0
        $f.Island | Should -Be 0
        $f.Probes | Should -Be 27
        $f.Phase | Should -Be 'confirm'
        $f.ConfirmStep | Should -Be 16
        # a stopped search is closed: one more answer changes nothing
        $g = Step-DockerReachFit -Fit $f -OldestTs $start
        $g.Stop | Should -Be 'confirm-no-answer'
        $g.Next | Should -Be 0
        $g.Probes | Should -Be 27
        # the state given is never modified
        $atEdge.Probes | Should -Be 26
        $atEdge.Stop | Should -Be ''
        $atEdge.Next | Should -Be 10017
        # an ANSWER equal to the reach line is "not older", but an answer:
        # the confirm halves on (16 -> 8)
        $h = Step-DockerReachFit -Fit $atEdge -OldestTs $start
        $h.Stop | Should -Be ''
        $h.Next | Should -Be 10009
        $h.ConfirmStep | Should -Be 8
        # a KILLED probe reaches Step the same way ('' = it answered
        # nothing): same stop
        $k = Step-DockerReachFit -Fit $atEdge -OldestTs ''
        $k.Stop | Should -Be 'confirm-no-answer'
        # the bisect and the climb keep their own names
        $inBisect = @{ Lo = 10000; Hi = 100000000; Top = 100000000; Start = (ConvertTo-Rfc3339NanoKey -Value $start); MaxProbes = 40; Confirm = 16; ConfirmStep = 16; Probes = 0; Phase = 'bisect'; Next = 50005000; Island = 0; Reach = 0; ReachTs = ''; Stop = ''; Rejected = @() }
        (Step-DockerReachFit -Fit $inBisect -OldestTs '').Stop | Should -Be 'no-answer'
        $inClimb = @{ Lo = 10000; Hi = 100000000; Top = 100000000; Start = (ConvertTo-Rfc3339NanoKey -Value $start); MaxProbes = 40; Confirm = 16; ConfirmStep = 16; Probes = 8; Phase = 'climb'; Next = 100010000; Island = 50005000; Reach = 50005000; ReachTs = $start; Stop = ''; Rejected = @() }
        (Step-DockerReachFit -Fit $inClimb -OldestTs '').Stop | Should -Be 'island-no-answer'
    }
}

Describe 'A tail rung fitted to the hole (#1763)' {
    # The pure closure of the band search, on the instants of the measured
    # case (po-2024, Docker 29.10.1, 15/12 22:14:52Z). Window
    # [15:45:02.371Z, 16:15:02.371Z): the time filter (door 1) answers
    # NOTHING; the raw file holds 565 lines, 52 of them [Failover] markers.
    # The tail path (door 2) answers `--tail K` for K at or below 6202 - the
    # oldest line of that set is the first one written after the hole, well
    # before the window - and goes SILENT from 6203 on (exit 0, no line).
    # Measured too: K = 5000 holds all 52 markers while 97 lines of the
    # window are missing. The search bisects the band between the ladder's
    # answering rung and its silent one, and hands its deepest SPANNING depth
    # to Test-DockerFittedRungSpan with the two reads of the tick (the slice
    # read of the window, then the depth probe of the same K). The window
    # below is that shape at the scale of a pin: 6 lines, 2 markers. PURE:
    # counts and instants only.
    BeforeAll {
        function FeFitUtc([string]$Text) {
            return [datetime]::Parse($Text, [System.Globalization.CultureInfo]::InvariantCulture, ([System.Globalization.DateTimeStyles]::AssumeUniversal -bor [System.Globalization.DateTimeStyles]::AdjustToUniversal))
        }
        function FeFitLine([datetime]$At, [string]$Text) {
            return $At.ToString('yyyy-MM-ddTHH:mm:ss.fffffff', [System.Globalization.CultureInfo]::InvariantCulture) + '00Z ' + $Text
        }
        function FeFitStampOf([string]$Line) { return $Line.Substring(0, 30) }
        # Get-DockerTailOldestLine's answer for depth $Depth whose newest-K
        # set starts at $FirstTs.
        function FeFitProbe([string]$FirstTs, [int]$Depth) { return @{ Ok = $true; FirstTs = $FirstTs; Depth = $Depth; Code = 0 } }
        $inv = [System.Globalization.CultureInfo]::InvariantCulture
        $script:FeFitSince = FeFitUtc '2026-12-15T15:45:02.3710000Z'
        $script:FeFitUntil = FeFitUtc '2026-12-15T16:15:02.3710000Z'
        $script:FeFitSinceText = $script:FeFitSince.ToString('yyyy-MM-ddTHH:mm:ss.fffZ', $inv)
        $script:FeFitUntilText = $script:FeFitUntil.ToString('yyyy-MM-ddTHH:mm:ss.fffZ', $inv)
        # The window as the raw file holds it: 6 lines, the 2 markers among them.
        $script:FeFitRaw = @(
            (FeFitLine $script:FeFitSince.AddMinutes(2) '[Request] pid=1 reqN=1 model=x'),
            (FeFitLine $script:FeFitSince.AddMinutes(10) '[Request] pid=1 reqN=2 model=x'),
            (FeFitLine $script:FeFitSince.AddMinutes(12) '[Failover] ARMED bucket sonnet (sonnet nominal) ttl=10min'),
            (FeFitLine $script:FeFitSince.AddMinutes(20) '[Request] pid=1 reqN=3 model=x'),
            (FeFitLine $script:FeFitSince.AddMinutes(25) '[Failover] configured=4 auto=on'),
            (FeFitLine $script:FeFitSince.AddMinutes(29) '[Request] pid=1 reqN=4 model=x')
        )
        # The oldest line of the newest-6202 set: before the window.
        $script:FeFitKOldest = FeFitStampOf (FeFitLine $script:FeFitSince.AddMinutes(-40) '[Request] pid=1 reqN=0 model=x')
        # The oldest line of the newest-5000 set: INSIDE the window. That set
        # holds both markers and lacks the 2 oldest lines of the window.
        $script:FeFitInside = FeFitStampOf $script:FeFitRaw[2]
    }

    It '(a) (b) the measured hole: door 1 holds NOTHING, the fitted depth holds the window and its newest-K set spans it => closed - door 2 read IS the window' {
        $v = Test-DockerFittedRungSpan -WindowLines @() -SliceOk $true -SliceLines $script:FeFitRaw -TailOldest (FeFitProbe $script:FeFitKOldest 6202) -SinceUtc $script:FeFitSinceText -UntilUtc $script:FeFitUntilText
        $v.Verdict | Should -Be 'closed'
        $v.Spans | Should -Be $true
        $v.Silent | Should -Be $false
        $v.OldestTs | Should -Be $script:FeFitKOldest
        $v.Same | Should -Be 0
        $v.New | Should -Be 6
        $v.Lacked | Should -Be 0
        $v.Outside | Should -Be 0
        $v.Reason | Should -Be ('closed by the fitted tail read: the newest-K set reaches back to {0}, at-or-before --since {1}; its slice read of the window holds the 0 line(s) of the --since read and 6 more the time filter did not serve' -f $script:FeFitKOldest, $script:FeFitSinceText)
    }

    It 'a time filter that serves a PREFIX of the window (the 14/12 shape): every line it holds is in the fitted read => closed, the missing lines are read' {
        $v = Test-DockerFittedRungSpan -WindowLines @($script:FeFitRaw[0], $script:FeFitRaw[1]) -SliceOk $true -SliceLines $script:FeFitRaw -TailOldest (FeFitProbe $script:FeFitKOldest 6202) -SinceUtc $script:FeFitSinceText -UntilUtc $script:FeFitUntilText
        $v.Verdict | Should -Be 'closed'
        $v.Same | Should -Be 2
        $v.New | Should -Be 4
        $v.Lacked | Should -Be 0
        $v.Reason | Should -Match 'holds the 2 line\(s\) of the --since read and 4 more'
    }

    It 'a covering and EMPTY fitted read (a quiet window): both doors hold nothing => closed, and says it is silent' {
        $v = Test-DockerFittedRungSpan -WindowLines @() -SliceOk $true -SliceLines @() -TailOldest (FeFitProbe $script:FeFitKOldest 6202) -SinceUtc $script:FeFitSinceText -UntilUtc $script:FeFitUntilText
        $v.Verdict | Should -Be 'closed'
        $v.Silent | Should -Be $true
        $v.Same | Should -Be 0
        $v.New | Should -Be 0
        $v.Lacked | Should -Be 0
    }

    It '(b) NAMED MUTANT "all the markers are there": a depth whose newest-K set starts INSIDE the window holds both markers and lacks the 2 oldest lines => untested, Spans false - never closed, whatever the read holds' {
        # A collector closing on the markers - or because the search "found
        # a read" - journals the markers and advances over the missing lines.
        $v = Test-DockerFittedRungSpan -WindowLines @() -SliceOk $true -SliceLines @($script:FeFitRaw[2], $script:FeFitRaw[3], $script:FeFitRaw[4], $script:FeFitRaw[5]) -TailOldest (FeFitProbe $script:FeFitInside 5000) -SinceUtc $script:FeFitSinceText -UntilUtc $script:FeFitUntilText
        $v.Verdict | Should -Be 'untested'
        $v.Spans | Should -Be $false
        $v.Silent | Should -Be $false
        $v.OldestTs | Should -Be $script:FeFitInside
        $v.Same | Should -Be 0
        $v.New | Should -Be 0
        $v.Lacked | Should -Be 0
        $v.Reason | Should -Be ('the fitted read starts after --since: the newest-K set reaches back only to {0}, INSIDE the window: the part before it was not read by door 2 - a read that starts inside the window never closes it, whatever it holds' -f $script:FeFitInside)
        # the same non-spanning set under an EMPTY read is not a quiet window either
        $e = Test-DockerFittedRungSpan -WindowLines @() -SliceOk $true -SliceLines @() -TailOldest (FeFitProbe $script:FeFitInside 5000) -SinceUtc $script:FeFitSinceText -UntilUtc $script:FeFitUntilText
        $e.Verdict | Should -Be 'untested'
        $e.Silent | Should -Be $false
    }

    It 'NAMED MUTANT "door 2 said so": a line door 1 holds that the SPANNING fitted read lacks => doors-disagree - the tail path missed lines that exist, the window is never closed on it' {
        $v = Test-DockerFittedRungSpan -WindowLines $script:FeFitRaw -SliceOk $true -SliceLines @($script:FeFitRaw[1], $script:FeFitRaw[2], $script:FeFitRaw[3], $script:FeFitRaw[4], $script:FeFitRaw[5]) -TailOldest (FeFitProbe $script:FeFitKOldest 6202) -SinceUtc $script:FeFitSinceText -UntilUtc $script:FeFitUntilText
        $v.Verdict | Should -Be 'doors-disagree'
        $v.Spans | Should -Be $true
        $v.Same | Should -Be 5
        $v.New | Should -Be 0
        $v.Lacked | Should -Be 1
        $v.Reason | Should -Be ('the --since window holds 1 line(s) the fitted read lacks while its newest-K set spans the window (it reaches back to {0}) - the tail path missed lines that exist' -f $script:FeFitKOldest)
        # the same stamp over another text is not the window line (fix 8, through the fitted read)
        $w = @($script:FeFitRaw[2])
        $other = (FeFitStampOf $script:FeFitRaw[2]) + ' [Failover] configured=9 auto=off'
        $o = Test-DockerFittedRungSpan -WindowLines $w -SliceOk $true -SliceLines @($script:FeFitRaw[3], $other) -TailOldest (FeFitProbe $script:FeFitKOldest 6202) -SinceUtc $script:FeFitSinceText -UntilUtc $script:FeFitUntilText
        $o.Verdict | Should -Be 'doors-disagree'
        $o.Same | Should -Be 0
        $o.New | Should -Be 2
        $o.Lacked | Should -Be 1
    }

    It 'a slice read that did not complete, or a depth probe that gave no line, adjudicates nothing => untested' {
        $k = Test-DockerFittedRungSpan -WindowLines @() -SliceOk $false -SliceLines $script:FeFitRaw -TailOldest (FeFitProbe $script:FeFitKOldest 6202) -SinceUtc $script:FeFitSinceText -UntilUtc $script:FeFitUntilText
        $k.Verdict | Should -Be 'untested'
        $k.Reason | Should -Be 'the fitted slice read did not complete (not exited or non-zero) - not measured'
        $n = Test-DockerFittedRungSpan -WindowLines @() -SliceOk $true -SliceLines $script:FeFitRaw -TailOldest $null -SinceUtc $script:FeFitSinceText -UntilUtc $script:FeFitUntilText
        $n.Verdict | Should -Be 'untested'
        $n.Reason | Should -Be 'the depth probe of the fitted depth gave no line - not measured'
        # a probe KILLED at its bound (not exited) is no line either
        $x = Test-DockerFittedRungSpan -WindowLines @() -SliceOk $true -SliceLines $script:FeFitRaw -TailOldest @{ Ok = $false; FirstTs = ''; Depth = 6202; Code = $null } -SinceUtc $script:FeFitSinceText -UntilUtc $script:FeFitUntilText
        $x.Verdict | Should -Be 'untested'
    }

    It 'NAMED MUTANT "a timestamp is a detail": a stamped line of the fitted read outside [--since, --until) => untested, never closed; the bounds are inclusive / exclusive' {
        # A slice read is asked for the window alone: a line it serves from
        # outside it is a shape this closure does not adjudicate.
        $before = FeFitLine $script:FeFitSince.AddSeconds(-1) '[Request] pid=1 reqN=0 model=x'
        $b = Test-DockerFittedRungSpan -WindowLines @() -SliceOk $true -SliceLines (@($before) + $script:FeFitRaw) -TailOldest (FeFitProbe $script:FeFitKOldest 6202) -SinceUtc $script:FeFitSinceText -UntilUtc $script:FeFitUntilText
        $b.Verdict | Should -Be 'untested'
        $b.Outside | Should -Be 1
        $b.Silent | Should -Be $false
        $b.Reason | Should -Be ('the fitted read holds 1 line(s) outside the window [{0}, {1}) - a shape this probe does not adjudicate, not measured' -f $script:FeFitSinceText, $script:FeFitUntilText)
        # at --until exactly: outside (the close is exclusive)
        $atClose = FeFitLine $script:FeFitUntil '[Request] pid=1 reqN=5 model=x'
        (Test-DockerFittedRungSpan -WindowLines @() -SliceOk $true -SliceLines (@($script:FeFitRaw) + @($atClose)) -TailOldest (FeFitProbe $script:FeFitKOldest 6202) -SinceUtc $script:FeFitSinceText -UntilUtc $script:FeFitUntilText).Verdict | Should -Be 'untested'
        # at --since exactly: inside
        $atSince = FeFitLine $script:FeFitSince '[Request] pid=1 reqN=0 model=x'
        $i = Test-DockerFittedRungSpan -WindowLines @() -SliceOk $true -SliceLines (@($atSince) + $script:FeFitRaw) -TailOldest (FeFitProbe $script:FeFitKOldest 6202) -SinceUtc $script:FeFitSinceText -UntilUtc $script:FeFitUntilText
        $i.Verdict | Should -Be 'closed'
        $i.Outside | Should -Be 0
        $i.New | Should -Be 7
    }

    It 'a line that carries no stamp is ignored on both sides, as everywhere in the collector' {
        $v = Test-DockerFittedRungSpan -WindowLines @('', 'not a docker line') -SliceOk $true -SliceLines (@($script:FeFitRaw[2], '', 'not a docker line')) -TailOldest (FeFitProbe $script:FeFitKOldest 6202) -SinceUtc $script:FeFitSinceText -UntilUtc $script:FeFitUntilText
        $v.Verdict | Should -Be 'closed'
        $v.Outside | Should -Be 0
        $v.Same | Should -Be 0
        $v.New | Should -Be 1
        $v.Lacked | Should -Be 0
    }

    It 'a --since or --until that does not parse adjudicates nothing => untested, never closed (review 16/12, #1766 item 4)' {
        # The guard is reached after a spanning depth probe: removing it, an
        # empty slice over an empty window would read closed (the null close
        # bound lets every stamped line fall outside, none here).
        $u = Test-DockerFittedRungSpan -WindowLines @() -SliceOk $true -SliceLines @() -TailOldest (FeFitProbe $script:FeFitKOldest 6202) -SinceUtc $script:FeFitSinceText -UntilUtc 'not-a-time'
        $u.Verdict | Should -Be 'untested'
        $u.Spans | Should -Be $true
        $u.Reason | Should -Be '--since or --until does not parse - not measured'
        # an unparseable --since never reaches that guard: the span test
        # already refuses it (Spans = $false), whatever the counterexample.
        $w = Test-DockerFittedRungSpan -WindowLines @() -SliceOk $true -SliceLines @() -TailOldest (FeFitProbe $script:FeFitKOldest 6202) -SinceUtc 'not-a-time' -UntilUtc $script:FeFitUntilText
        $w.Verdict | Should -Be 'untested'
        $w.Spans | Should -Be $false
    }
}

Describe 'the window is indexed ONCE per tick (#1816 AC3)' {
    # The ladder adjudicates the SAME window at every rung: only the rung's
    # slice changes. So the window's line identities and its extent are
    # computed ONCE per tick (New-DockerLineSetIndex) and handed to every
    # adjudication - instead of being parsed again at each rung, which made a
    # rung's cost a function of the WINDOW's size rather than of the rung's
    # depth. Measured on the hub (23-24/12, 96 ticks, read by the coordinator
    # from the hub's own History): `rung-judge@100` cost as much as
    # `rung-judge@100000000` - 905 s and 915 s of the same 2 300 s of
    # adjudication, on windows of 15 000-19 000 lines. Measured on po-2024
    # (24/12, synthetic corpora, this seat): a 20 000-line window cost 6.6 s
    # of adjudication at a non-spanning rung under pwsh 7 and 19.6 s under
    # Windows PowerShell 5.1 - of which the sort of the identities the window
    # lacks was 4.3 s and 12.0 s.
    # These pins prove the index answers EXACTLY what the parsing path
    # answered, that the index is not shared mutable state between two rungs,
    # and that the collector really hands it over.
    BeforeAll {
        function FeIxLine([string]$Stamp, [string]$Text) { return ($Stamp + ' ' + $Text) }
        function FeIxProbe([string]$FirstTs) { return @{ Ok = $true; FirstTs = $FirstTs; Depth = 100; Code = 0 } }
        # THE REFERENCE: the shape Compare-DockerLineSets had BEFORE the index
        # (the left group parsed here, the lacking identities collected and
        # sorted). The index must answer the same, field for field.
        function Get-FeIxReferenceCompare($Left, $Right) {
            $out = @{ Same = 0; LeftOnly = 0; LeftOnlyFirstTs = ''; LeftOnlyLastTs = ''; RightOnly = 0; RightOnlyFirstTs = '' }
            $counts = New-Object System.Collections.Hashtable ([System.StringComparer]::Ordinal)
            $stampOf = New-Object System.Collections.Hashtable ([System.StringComparer]::Ordinal)
            $rightFirstKey = ''
            foreach ($l in @($Left)) {
                if ([string]::IsNullOrWhiteSpace([string]$l)) { continue }
                $p = ConvertFrom-DockerLogLine -Line ([string]$l)
                $k = $null
                try { $k = ConvertTo-Rfc3339NanoKey -Value ([string]$p.Ts) } catch { $k = $null }
                if ($null -eq $p -or $null -eq $k) { continue }
                $id = $k + '|' + [string]$p.Rest
                $counts[$id] = [int]$counts[$id] + 1
                if (-not $stampOf.ContainsKey($id)) { $stampOf[$id] = [string]$p.Ts }
            }
            foreach ($l in @($Right)) {
                if ([string]::IsNullOrWhiteSpace([string]$l)) { continue }
                $p = ConvertFrom-DockerLogLine -Line ([string]$l)
                $k = $null
                try { $k = ConvertTo-Rfc3339NanoKey -Value ([string]$p.Ts) } catch { $k = $null }
                if ($null -eq $p -or $null -eq $k) { continue }
                $id = $k + '|' + [string]$p.Rest
                if ([int]$counts[$id] -gt 0) {
                    $counts[$id] = [int]$counts[$id] - 1
                    $out.Same = [int]$out.Same + 1
                    continue
                }
                $out.RightOnly = [int]$out.RightOnly + 1
                if ($rightFirstKey -eq '' -or [string]::CompareOrdinal($k, $rightFirstKey) -lt 0) { $rightFirstKey = $k; $out.RightOnlyFirstTs = [string]$p.Ts }
            }
            $lacked = @()
            foreach ($id in @($counts.Keys)) {
                if ([int]$counts[$id] -gt 0) {
                    $out.LeftOnly = [int]$out.LeftOnly + [int]$counts[$id]
                    $lacked += , @($id, [string]$stampOf[$id])
                }
            }
            if ($lacked.Count -gt 0) {
                $sorted = @($lacked | Sort-Object -Property @{ Expression = { [string]$_[0] } })
                $out.LeftOnlyFirstTs = [string]$sorted[0][1]
                $out.LeftOnlyLastTs = [string]$sorted[$sorted.Count - 1][1]
            }
            return $out
        }
        function Get-FeIxCollectorCommands([System.Management.Automation.Language.Ast]$Ast, [string]$Name) {
            return @($Ast.FindAll({ param($x) $x -is [System.Management.Automation.Language.CommandAst] -and $x.GetCommandName() -eq $Name }, $true))
        }
        function Get-FeIxArgumentAfter($Command, [string]$Parameter) {
            $els = $Command.CommandElements
            for ($i = 0; $i -lt $els.Count; $i++) {
                if ($els[$i] -is [System.Management.Automation.Language.CommandParameterAst] -and $els[$i].ParameterName -eq $Parameter) {
                    if ($null -ne $els[$i].Argument) { return $els[$i].Argument.Extent.Text }
                    if ($i + 1 -lt $els.Count) { return $els[$i + 1].Extent.Text }
                }
            }
            return $null
        }
        # The window: two lines over the SAME instant with different texts (the
        # tie the ordinal scan breaks), a line printed twice, a line with no
        # stamp, a blank line, a line whose text starts with a space, and a
        # line whose stamp is rendered at SIX digits - the key and the raw
        # stamp differ there, so a stamp that answers the key answers a
        # different instant.
        $script:FeIxWindow = @(
            (FeIxLine '2026-12-24T05:00:00.000000000Z' '[Request] pid=1 reqN=1 model=x'),
            (FeIxLine '2026-12-24T05:00:00.000000000Z' '[Request] pid=1 reqN=1 model=X'),
            (FeIxLine '2026-12-24T05:00:01.000000000Z' '[Request] pid=1 reqN=2 model=x'),
            (FeIxLine '2026-12-24T05:00:01.000000000Z' '[Request] pid=1 reqN=2 model=x'),
            (FeIxLine '2026-12-24T05:00:02.500000000Z' '[Failover] ARMED bucket sonnet'),
            'not a docker line',
            '',
            (FeIxLine '2026-12-24T05:00:03.000000000Z' ' [Request] pid=1 reqN=3 model=x'),
            (FeIxLine '2026-12-24T05:00:04.500000Z' '[Failover] DWELL sonnet')
        )
        $script:FeIxSlice = @($script:FeIxWindow[0], $script:FeIxWindow[2], $script:FeIxWindow[2], $script:FeIxWindow[3], $script:FeIxWindow[4], $script:FeIxWindow[7])
        $script:FeIxSliceOther = @($script:FeIxWindow[5], $script:FeIxWindow[6], $script:FeIxWindow[7])
        $script:FeIxSince = '2026-12-24T05:00:00.000Z'
        $script:FeIxUntil = '2026-12-24T05:00:10.000Z'
        $script:FeIxProbeInside = FeIxProbe '2026-12-24T05:00:02.500000000Z'
        $script:FeIxProbeSpan = FeIxProbe '2026-12-24T04:59:00.000000000Z'
    }

    It 'the index carries the same extent as Get-DockerLinesExtent, and one entry per identity' {
        $idx = New-DockerLineSetIndex -Lines $script:FeIxWindow
        $ext = Get-DockerLinesExtent -Lines $script:FeIxWindow
        $idx.Count | Should -Be $ext.Count
        $idx.RawLines | Should -Be $ext.RawLines
        $idx.Unstamped | Should -Be $ext.Unstamped
        $idx.FirstTs | Should -Be $ext.FirstTs
        $idx.LastTs | Should -Be $ext.LastTs
        $idx.FirstKey | Should -Be $ext.FirstKey
        $idx.LastKey | Should -Be $ext.LastKey
        # The identities: one entry per DISTINCT identity, the counts kept.
        $idx.Counts.Count | Should -Be 6
        $sum = 0
        foreach ($k in @($idx.Counts.Keys)) { $sum = $sum + [int]$idx.Counts[$k] }
        $sum | Should -Be $idx.Count
        # The stamped lines are 7 of the 9 read (one has no stamp, one is blank)
        $idx.Count | Should -Be 7
        $idx.Unstamped | Should -Be 1
        $idx.RawLines | Should -Be 8
        # The instants are the RAW stamps, the keys the normalised ones: the
        # last line renders its fraction at six digits.
        # NAMED MUTANT "the index answers a key where a stamp is due".
        $idx.LastTs | Should -Be '2026-12-24T05:00:04.500000Z'
        $idx.LastKey | Should -Be '2026-12-24T05:00:04.500000000Z'
    }

    It 'the indexed comparison answers EXACTLY what the parsing comparison answered' {
        $cases = @(
            @{ Left = $script:FeIxWindow; Right = $script:FeIxSlice },
            @{ Left = $script:FeIxWindow; Right = $script:FeIxSliceOther },
            @{ Left = $script:FeIxSlice; Right = $script:FeIxWindow },
            @{ Left = $script:FeIxWindow; Right = @() },
            @{ Left = @(); Right = $script:FeIxWindow },
            @{ Left = @(); Right = @() }
        )
        foreach ($case in $cases) {
            $left = @($case.Left); $right = @($case.Right)
            $ref = Get-FeIxReferenceCompare $left $right
            $now = Compare-DockerLineSets -Left $left -Right $right
            $idx = Compare-DockerLineSets -Left $left -Right $right -LeftIndex (New-DockerLineSetIndex -Lines $left)
            foreach ($field in @('Same', 'LeftOnly', 'LeftOnlyFirstTs', 'LeftOnlyLastTs', 'RightOnly', 'RightOnlyFirstTs')) {
                $now[$field] | Should -Be $ref[$field] -Because ('the parsing path answers ' + $field)
                $idx[$field] | Should -Be $ref[$field] -Because ('the indexed path answers ' + $field)
            }
        }
    }

    It 'the index is not shared mutable state: the next rung sees the window as it was' {
        $idx = New-DockerLineSetIndex -Lines $script:FeIxWindow
        $before = @{}
        foreach ($k in @($idx.Counts.Keys)) { $before[$k] = [int]$idx.Counts[$k] }
        $first = Compare-DockerLineSets -Left $script:FeIxWindow -Right $script:FeIxSlice -LeftIndex $idx
        foreach ($k in @($idx.Counts.Keys)) { [int]$idx.Counts[$k] | Should -Be $before[$k] -Because ('the index keeps its count for ' + $k) }
        # A second rung, with another slice, on the SAME index: the answer is
        # the one a fresh index gives (a decremented index would answer less).
        $second = Compare-DockerLineSets -Left $script:FeIxWindow -Right $script:FeIxSliceOther -LeftIndex $idx
        $fresh = Compare-DockerLineSets -Left $script:FeIxWindow -Right $script:FeIxSliceOther -LeftIndex (New-DockerLineSetIndex -Lines $script:FeIxWindow)
        foreach ($field in @('Same', 'LeftOnly', 'LeftOnlyFirstTs', 'LeftOnlyLastTs', 'RightOnly', 'RightOnlyFirstTs')) {
            $second[$field] | Should -Be $fresh[$field] -Because ('the second rung answers ' + $field)
        }
        # NAMED MUTANT "the index is decremented in place": the second rung
        # would then answer as if the first rung's slice had been consumed
        # (Same 0, RightOnly 1, LeftOnly 1 - only the other text of the first
        # instant would be left).
        $first.Same | Should -Be 5
        $first.LeftOnly | Should -Be 2
        $first.RightOnly | Should -Be 1
        $second.Same | Should -Be 1
        $second.LeftOnly | Should -Be 6
        $second.RightOnly | Should -Be 0
    }

    It 'the indexed span adjudication answers EXACTLY what the parsing one answered' {
        foreach ($probe in @($script:FeIxProbeInside, $script:FeIxProbeSpan)) {
            foreach ($slice in @($script:FeIxSlice, $script:FeIxSliceOther, @())) {
                $parsed = Test-DockerWindowTailSpan -WindowLines $script:FeIxWindow -SliceOk $true -SliceLines $slice -TailOldest $probe -SinceUtc $script:FeIxSince
                $indexed = Test-DockerWindowTailSpan -WindowLines $script:FeIxWindow -SliceOk $true -SliceLines $slice -TailOldest $probe -SinceUtc $script:FeIxSince -WindowIndex (New-DockerLineSetIndex -Lines $script:FeIxWindow)
                foreach ($field in @('Verdict', 'Reason', 'Spans', 'Same', 'Lacked', 'New', 'Door1StopUtc', 'Door2StartUtc')) {
                    $indexed[$field] | Should -Be $parsed[$field] -Because ('the indexed span answers ' + $field)
                }
            }
        }
    }

    It 'the indexed fitted adjudication answers EXACTLY what the parsing one answered' {
        foreach ($slice in @($script:FeIxSlice, $script:FeIxSliceOther, @())) {
            $parsed = Test-DockerFittedRungSpan -WindowLines $script:FeIxWindow -SliceOk $true -SliceLines $slice -TailOldest $script:FeIxProbeSpan -SinceUtc $script:FeIxSince -UntilUtc $script:FeIxUntil
            $indexed = Test-DockerFittedRungSpan -WindowLines $script:FeIxWindow -SliceOk $true -SliceLines $slice -TailOldest $script:FeIxProbeSpan -SinceUtc $script:FeIxSince -UntilUtc $script:FeIxUntil -WindowIndex (New-DockerLineSetIndex -Lines $script:FeIxWindow)
            foreach ($field in @('Verdict', 'Reason', 'Spans', 'OldestTs', 'Silent', 'Same', 'Lacked', 'New', 'Outside')) {
                $indexed[$field] | Should -Be $parsed[$field] -Because ('the indexed fitted adjudication answers ' + $field)
            }
        }
    }

    It 'the lacking identities are found by ONE scan: the module does not sort them any more' {
        # The shape that cost a tick its budget: an array of every lacking
        # identity, grown one element at a time, then sorted (measured
        # po-2024, 24/12: 12.0 s of that alone under Windows PowerShell 5.1 on
        # a 20 000-line window). The scan is the guard against its return.
        $moduleText = [System.IO.File]::ReadAllText((Join-Path $script:ScriptsRoot 'lib\claudish-engine.psm1'))
        $tokens = $null; $errs = $null
        $ast = [System.Management.Automation.Language.Parser]::ParseInput($moduleText, [ref]$tokens, [ref]$errs)
        $errs.Count | Should -Be 0
        $fn = @($ast.FindAll({ param($x) $x -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $x.Name -eq 'Compare-DockerLineSets' }, $true))
        $fn.Count | Should -Be 1
        $body = $fn[0].Body.Extent.Text
        $body | Should -Not -Match 'Sort-Object'
        $body | Should -Not -Match '\$lacked'
        # NAMED MUTANT "the lacking identities are collected and sorted again":
        # the sort is back, and the scan is not the only pass.
        $body | Should -Match 'CompareOrdinal\(\$id, \$lastId\)'
    }

    It 'the collector indexes the window ONCE and hands it to every adjudication of the ladder' {
        $path = Join-Path $script:ScriptsRoot 'failover-events-collect.ps1'
        $tokens = $null; $errs = $null
        $ast = [System.Management.Automation.Language.Parser]::ParseFile($path, [ref]$tokens, [ref]$errs)
        $errs.Count | Should -Be 0
        # ONE index per tick.
        @(Get-FeIxCollectorCommands $ast 'New-DockerLineSetIndex').Count | Should -Be 1
        # and it is the window's: the pool of door 1.
        $idxCall = @(Get-FeIxCollectorCommands $ast 'New-DockerLineSetIndex')[0]
        (Get-FeIxArgumentAfter $idxCall 'Lines') | Should -Be '$pool'
        # EVERY adjudication of the ladder carries it.
        foreach ($name in @('Test-DockerWindowTailSpan', 'Test-DockerFittedRungSpan')) {
            $calls = @(Get-FeIxCollectorCommands $ast $name)
            $calls.Count | Should -BeGreaterThan 0
            foreach ($c in $calls) {
                (Get-FeIxArgumentAfter $c 'WindowIndex') | Should -Be '$windowIndex' -Because ($name + ' is handed the index')
            }
        }
        # The window's extent comes from the index, not from a second read of
        # the pool.
        @(Get-FeIxCollectorCommands $ast 'Get-DockerLinesExtent').Count | Should -Be 1
        # The index is DROPPED when the pool becomes a door-2 read: it does not
        # describe it any more. Read through the AST: the assignments of the
        # index, in order, are declared empty, built, then dropped after EACH
        # of the two replacements of the pool.
        $assigns = @($ast.FindAll({ param($x) $x -is [System.Management.Automation.Language.AssignmentStatementAst] }, $true))
        $idxAssigns = @($assigns | Where-Object { $_.Left -is [System.Management.Automation.Language.VariableExpressionAst] -and $_.Left.VariablePath.UserPath -eq 'windowIndex' } | Sort-Object { $_.Extent.StartOffset })
        $idxAssigns.Count | Should -Be 4
        $idxAssigns[0].Right.Extent.Text | Should -Be '$null'
        $idxAssigns[1].Right.Extent.Text | Should -Be '$winExtent'
        $poolReplaces = @($assigns | Where-Object { $_.Left -is [System.Management.Automation.Language.VariableExpressionAst] -and $_.Left.VariablePath.UserPath -eq 'pool' -and $_.Right.Extent.Text -match '@\(\$(slicePool|fitted\.Pool)\)' } | Sort-Object { $_.Extent.StartOffset })
        $poolReplaces.Count | Should -Be 2
        foreach ($r in $poolReplaces) {
            $next = @($idxAssigns | Where-Object { $_.Extent.StartOffset -gt $r.Extent.StartOffset })[0]
            $null -ne $next | Should -Be $true
            $next.Right.Extent.Text | Should -Be '$null' -Because 'the pool is a door-2 read from here on'
        }
        # NAMED MUTANT "the index outlives the pool": a replacement of the pool
        # that keeps the window's index would hand a stale one to the next
        # adjudication.
    }
}

Describe 'the collector contains no actuator' {
    # Same shape and reasoning as the docker-events guard (#192): collecting
    # is not acting (#173). Note: Remove-Item is deliberately NOT in the
    # forbidden set — rotation deletes the collector's OWN rotated files
    # (failover-events-*.log), filtered by name; that is housekeeping of its
    # own outputs, not an actuator. #1619 a added ONE named exception to the
    # verb rule, Set-ClaudishProcessIoPriority: the I/O priority of the
    # collector's own process. It is spelled out in Get-ActuatorOffenders
    # and pinned below - by exact name, nothing else.

    # Pester 6: a function defined in the Describe BODY dies at discovery
    # (each It runs in a new script scope) — define it in BeforeAll.
    BeforeAll {
        function Get-ActuatorOffenders([System.Management.Automation.Language.Ast]$Ast) {
            # #1619 a: the ONE command the verb rule lets through, by exact
            # name. It changes the I/O priority of the collector's OWN process
            # - the thing doing the collecting, nothing collected from - as
            # the rotation's Remove-Item touches only the collector's own
            # outputs. Acting (#173) is acting on the proxy, its container, a
            # task or a service; nothing of that kind is exempted, and a
            # module pin holds that the native call takes no process handle
            # but the calling process's own.
            $ownProcess = @('Set-ClaudishProcessIoPriority')
            $offenders = @()
            foreach ($n in $Ast.FindAll({ param($x) $x -is [System.Management.Automation.Language.CommandAst] }, $true)) {
                $name = $n.GetCommandName()
                if ($name -match '^(Restart|Stop|Start|Register|Unregister|Set|Suspend|Disable)-' -and $ownProcess -notcontains $name) {
                    $offenders += ('{0}: {1}' -f $n.Extent.StartLineNumber, $name)
                }
                if ($n.Extent.Text -match 'docker\s+(stop|restart|kill|rm|compose)\b') { $offenders += ('{0}: docker stop/restart/kill/rm/compose' -f $n.Extent.StartLineNumber) }
                if ($n.Extent.Text -match '\btaskkill\b') { $offenders += ('{0}: taskkill' -f $n.Extent.StartLineNumber) }
                if ($n.Extent.Text -match 'schtasks\s+/(change|create|delete|end|run)') { $offenders += ('{0}: schtasks actuator' -f $n.Extent.StartLineNumber) }
                if ($n.Extent.Text -match '-Verb\s+RunAs') { $offenders += ('{0}: -Verb RunAs' -f $n.Extent.StartLineNumber) }
            }
            return $offenders
        }
    }

    It 'no Restart-*/Stop-*/Start-* cmdlet, no docker actuator, no -Verb RunAs' {
        $path = Join-Path $script:ScriptsRoot 'failover-events-collect.ps1'
        (Test-Path -LiteralPath $path) | Should -Be $true
        $tokens = $null; $errs = $null
        $ast = [System.Management.Automation.Language.Parser]::ParseFile($path, [ref]$tokens, [ref]$errs)
        $errs.Count | Should -Be 0
        $offenders = Get-ActuatorOffenders $ast
        $offenders | Should -BeNullOrEmpty
    }

    It 'AC8: the collector parses under 5.1 — no ?? / ?. / ternary (a production-only parse failure)' {
        # The scheduled task runs Windows PowerShell 5.1, which cannot parse
        # `??`, `?.` or a ternary — under 5.1 the ParseFile above already fails
        # (errs.Count), but under pwsh 7 those forms parse fine and the guard
        # would be a green line. So scan the TOKENS here too: it bites in both
        # interpreter runs, which is what makes it a guard and not a decoration.
        $path = Join-Path $script:ScriptsRoot 'failover-events-collect.ps1'
        $tokens = $null; $errs = $null
        [System.Management.Automation.Language.Parser]::ParseFile($path, [ref]$tokens, [ref]$errs) | Out-Null
        $errs.Count | Should -Be 0
        $bad = @($tokens | Where-Object {
                $_.Kind -in @('QuestionQuestion', 'QuestionDot') -or
                ($_.Kind -eq 'Question' -and $_.Text -eq '?')
            })
        $bad | Should -BeNullOrEmpty
    }

    It 'the actuator detector actually detects (positive control)' {
        $bad = @'
Restart-Service claudish
Stop-Process -Id 1
Start-Process powershell -Verb RunAs
Register-ScheduledTask evil
docker restart claudish-proxy
docker compose up -d
docker rm claudish-proxy
taskkill /pid 7
schtasks /run /tn X
'@
        $tokens = $null; $errs = $null
        $ast = [System.Management.Automation.Language.Parser]::ParseInput($bad, [ref]$tokens, [ref]$errs)
        $offenders = @(Get-ActuatorOffenders $ast)
        $offenders.Count | Should -BeGreaterOrEqual 9
        ($offenders -match 'docker stop/restart/kill/rm/compose').Count | Should -Be 3
        ($offenders -match 'schtasks actuator').Count | Should -Be 1
        ($offenders -match '-Verb RunAs').Count | Should -Be 1
    }

    It '#1619 a: the one exception of the verb rule is the collector''s own I/O priority and NOTHING ELSE - every other Set-* is still an actuator' {
        $tokens = $null; $errs = $null
        $ast = [System.Management.Automation.Language.Parser]::ParseInput('Set-ClaudishProcessIoPriority -Priority 2', [ref]$tokens, [ref]$errs)
        @(Get-ActuatorOffenders $ast) | Should -BeNullOrEmpty
        # command names ignore case in PowerShell: the exception does too
        $ast = [System.Management.Automation.Language.Parser]::ParseInput('set-claudishprocessiopriority -Priority 2', [ref]$tokens, [ref]$errs)
        @(Get-ActuatorOffenders $ast) | Should -BeNullOrEmpty
        foreach ($stillAnActuator in @(
                'Set-Service claudish -StartupType Disabled',
                'Set-ItemProperty HKLM:\SOFTWARE\X -Name Y -Value Z',
                'Set-ClaudishProcessIoPriorityExtra -Priority 2',
                'Set-ClaudishProcessPriority -Id 4',
                'Set-ClaudishServiceIoPriority -Priority 2',
                'Set-ClaudishProcessIoPriority; Stop-Service claudish')) {
            $ast = [System.Management.Automation.Language.Parser]::ParseInput($stillAnActuator, [ref]$tokens, [ref]$errs)
            @(Get-ActuatorOffenders $ast).Count | Should -Be 1 -Because $stillAnActuator
        }
    }
}
