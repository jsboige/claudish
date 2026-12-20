<#
    State round-trip pins for claudish-sidecar-host-watchdog.ps1.

    Measured on myia-po-2028, 2026-10-24 (episode: engine hang 12:20Z, R3 at
    13:40Z): the old read cast the stored timestamp with a bare [datetime],
    which is Kind-broken on PowerShell 5.1 in BOTH directions - "...Z" is
    converted to local wall time, "+02:00" has its offset stripped unapplied.
    The downstream subtraction is Kind-blind, so the last engine action read
    2 h off and the 30-minute cooldown gate behaved as ~150 min
    (since_last_action_min printed -44..-81 against a past action).

    These tests dot-source the script (its guard makes that a no-op beyond
    defining functions) and pin that every ISO form round-trips to the same
    INSTANT, that the file always carries the "...Z" form, and that a missing
    state file yields the documented defaults.
#>

BeforeAll {
    $script:ScriptPath = (Resolve-Path (Join-Path $PSScriptRoot '..\claudish-sidecar-host-watchdog.ps1')).Path
    # Read/Write-WdState delegate to the pure codec in the module; the
    # dot-source guard stops the script before ITS import, so the suite
    # imports it here.
    Import-Module (Join-Path $PSScriptRoot '..\lib\claudish-engine.psm1') -Force
}

Describe 'sidecar-host-watchdog state round-trip' {
    BeforeEach {
        $script:SandboxHome = Join-Path $TestDrive ([guid]::NewGuid().ToString('n'))
        New-Item -ItemType Directory -Path $script:SandboxHome -Force | Out-Null
        # Dot-source into this scope: defines the functions, runs nothing
        # (the guard returns before any exit-bearing block).
        . $script:ScriptPath -ClaudishHome $script:SandboxHome
        $script:StatePath = Join-Path $script:SandboxHome 'sidecar-host-watchdog.state.json'
    }

    It 'parses the "...Z" form to the exact instant (the -44 min episode shape)' {
        # 11:09:12.5Z is the exact form of the hand reset that produced
        # since_last_action_min=-44 at 12:25Z on 2026-10-24.
        @{ engineFailures = 1; lastEngineActionUtc = '2026-10-24T11:09:12.5000000Z'; engineActionsSinceDown = 0 } |
            ConvertTo-Json | Set-Content -Path $script:StatePath
        $s = Read-WdState
        $expected = [DateTimeOffset]::Parse('2026-10-24T11:09:12.5000000Z', [System.Globalization.CultureInfo]::InvariantCulture).UtcDateTime
        $s.LastEngineActionUtc | Should -Be $expected
        $s.LastEngineActionUtc.Kind | Should -Be 'Utc'
        $s.EngineFailures | Should -Be 1
        $s.EngineActionsSinceDown | Should -Be 0
    }

    It 'parses the "+02:00" offset form to the SAME instant (the -81 min episode shape)' {
        # 13:09:12.5+02:00 IS 11:09:12.5Z. The old cast stripped the offset
        # and read 13:09 literal - on the 15:40+02:00 write of that episode
        # the subtraction printed -81 min.
        @{ engineFailures = 2; lastEngineActionUtc = '2026-10-24T13:09:12.5000000+02:00'; engineActionsSinceDown = 1 } |
            ConvertTo-Json | Set-Content -Path $script:StatePath
        $s = Read-WdState
        $expected = [DateTimeOffset]::Parse('2026-10-24T11:09:12.5000000Z', [System.Globalization.CultureInfo]::InvariantCulture).UtcDateTime
        $s.LastEngineActionUtc | Should -Be $expected
    }

    It 'a missing or empty timestamp yields the MinValue default, never a cast of $null' {
        Set-Content -Path $script:StatePath -Value '{"engineFailures":0,"lastEngineActionUtc":null,"engineActionsSinceDown":0}'
        $s = Read-WdState
        $s.LastEngineActionUtc | Should -Be ([datetime]::MinValue)
        $s.EngineFailures | Should -Be 0
    }

    It 'no state file at all yields the documented defaults' {
        $s = Read-WdState
        $s.EngineFailures | Should -Be 0
        $s.LastEngineActionUtc | Should -Be ([datetime]::MinValue)
        $s.EngineActionsSinceDown | Should -Be 0
    }

    It 'an UNREADABLE state file yields $null, never silent defaults (review #639 point 1)' {
        # The old silent catch reset every counter on every run: R2/R3 were
        # unreachable on a fresh host, and a corrupted file would have re-armed
        # R2 inside an episode it already acted on. $null is the contract the
        # main block turns into state_read_error + an inert exit.
        Set-Content -Path $script:StatePath -Value '{"engineFailures":'
        $s = Read-WdState
        $s | Should -BeNullOrEmpty
    }

    It 'Write-WdState always emits the "...Z" form so any seat and any hand reset round-trips' {
        Write-WdState @{ EngineFailures = 3; LastEngineActionUtc = ([DateTimeOffset]::UtcNow).UtcDateTime; EngineActionsSinceDown = 1 }
        # Assert on the FILE TEXT: under pwsh 7, ConvertFrom-Json turns the stamp
        # into a DateTime, whose string form carries no "Z" whatever the file says.
        $text = Get-Content $script:StatePath -Raw
        $text | Should -Match '"lastEngineActionUtc"\s*:\s*"[^"]+Z"'
        # And the written form reads back to the same instant (write+read loop).
        $s = Read-WdState
        [Math]::Abs((([DateTimeOffset]::UtcNow).UtcDateTime - $s.LastEngineActionUtc).TotalSeconds) | Should -BeLessThan 120
    }

    It 'the dot-source guard ran no main cycle: no log line was written for this sandbox' {
        # The guard must return before ANY exit-bearing or machine-touching
        # block; the dot-source above proves it by this test still running.
        (Test-Path (Join-Path $script:SandboxHome 'sidecar-host-watchdog.log')) | Should -BeFalse
    }
}

Describe 'memory witness (2026-10-27 01:06Z wedge)' {
    # The wedge left no memory trace: the tick line recorded none, so the
    # "vmmemWSL at the 24 GB cap" hypothesis is untestable after the fact.
    # These pins keep the reading cheap, greppable, and incapable of failing
    # a tick.
    BeforeEach {
        $script:SandboxHome = Join-Path $TestDrive ([guid]::NewGuid().ToString('n'))
        New-Item -ItemType Directory -Path $script:SandboxHome -Force | Out-Null
        . $script:ScriptPath -ClaudishHome $script:SandboxHome
    }

    It 'renders both readings on one greppable fragment' {
        (Get-MemoryWitness) | Should -Match '^ vmmem_gb=\S+ host_free_gb=\S+$'
    }

    It 'degrades to n/a per counter, never to an exception' {
        Mock Get-Process { $null } -ParameterFilter { $Name -eq 'vmmemWSL' }
        # The production call is POSITIONAL (Get-CimInstance Win32_OperatingSystem),
        # so the bound parameter name decides whether the filter sees the value:
        # Windows PowerShell 5.1's Pester binds the alias ($Class), pwsh 7's binds
        # the real name ($ClassName) - a one-name filter silently misses on the
        # other seat and the REAL CIM query runs (host_free_gb=10.1 instead of
        # n/a, measured 09/11 on this seat). Accept both bound forms.
        Mock Get-CimInstance { $null } -ParameterFilter {
            ($Class -eq 'Win32_OperatingSystem') -or ($ClassName -eq 'Win32_OperatingSystem')
        }
        (Get-MemoryWitness) | Should -Be ' vmmem_gb=n/a host_free_gb=n/a'
    }

    It 'a throwing counter is absorbed (the verdict must be written regardless)' {
        Mock Get-Process { throw 'boom' } -ParameterFilter { $Name -eq 'vmmemWSL' }
        { Get-MemoryWitness } | Should -Not -Throw
    }

    It 'the tick line actually carries the witness (a green function nobody calls proves nothing)' {
        (Get-Content $script:ScriptPath -Raw) | Should -Match 'copy_mtime=\$copyMtime"\s*\+\s*\(Get-MemoryWitness\)'
    }
}

Describe 'Write-WdGapNotice (#1242: a missing cycle is named by the next one)' {
    BeforeEach {
        $script:SandboxHome = Join-Path $TestDrive ([guid]::NewGuid().ToString('n'))
        New-Item -ItemType Directory -Path $script:SandboxHome -Force | Out-Null
        . $script:ScriptPath -ClaudishHome $script:SandboxHome
        $script:SandboxLog = Join-Path $script:SandboxHome 'sidecar-host-watchdog.log'
        # Fixed UTC clock: this log stamps in UTC (Write-WdLog), so the whole
        # decision stays in the UTC frame.
        $script:UtcNow = [datetime]::Parse('2026-12-03T00:35:05Z', [System.Globalization.CultureInfo]::InvariantCulture, [System.Globalization.DateTimeStyles]::RoundtripKind)
        $script:YoungTail = @('2026-12-03T00:31:05.1000000+00:00 verdict=HEALTHY v6=True v4=True engine=up container=unknown curl= port=3000 pid=1 copy_mtime=2026-11-21T14:19:18.58Z vmmem_gb=11.6 host_free_gb=12.1')
        $script:HoleTail = @('2026-12-03T00:05:05.1234567+00:00 verdict=HEALTHY v6=True v4=True engine=up container=unknown curl= port=3000 pid=1 copy_mtime=2026-11-21T14:19:18.58Z vmmem_gb=11.6 host_free_gb=12.1')
    }

    It 'writes the gap line into the SANDBOX log' {
        Write-WdGapNotice -LogTail $script:HoleTail -NowUtc $script:UtcNow -CadenceMinutes 5 -BootProbe { $null }
        $log = Get-Content -LiteralPath $script:SandboxLog -Raw
        $log | Should -Match 'GAP: previous cycle 2026-12-03 00:05:05, 30 min \(>= 7\.5\), cycles missed: 5, boot inside gap: unknown'
    }

    It 'writes nothing when the previous cycle is on cadence' {
        Write-WdGapNotice -LogTail $script:YoungTail -NowUtc $script:UtcNow -CadenceMinutes 5 -BootProbe { $null }
        $log = if (Test-Path -LiteralPath $script:SandboxLog) { Get-Content -LiteralPath $script:SandboxLog -Raw } else { '' }
        $log | Should -Not -Match 'GAP:'
    }

    It 'does not repeat a GAP it already said: the GAP line is the next watermark' {
        # Non-repetition, end to end. A prior cycle said the 00:05 hole at
        # 00:31; the next cycle (00:35) reads that GAP line back - it is
        # stamped like every line Write-WdLog writes - and stays quiet. An
        # extractor that skipped non-verdict lines would fall back to 00:05
        # and say the same gap again, for ever.
        $gapWritten = '2026-12-03T00:31:05.1000000+00:00 GAP: previous cycle 2026-12-03 00:05:05, 30 min (>= 7.5), cycles missed: 5, boot inside gap: unknown'
        Write-WdGapNotice -LogTail @($script:HoleTail[0], $gapWritten) -NowUtc $script:UtcNow -CadenceMinutes 5 -BootProbe { $null }
        # A repeated GAP would have created the log. Nothing written = quiet.
        Test-Path -LiteralPath $script:SandboxLog | Should -BeFalse
    }

    It 'says nothing on an empty or null tail - an unknown is not a gap' {
        Write-WdGapNotice -LogTail @() -NowUtc $script:UtcNow -CadenceMinutes 5 -BootProbe { $null }
        Write-WdGapNotice -LogTail $null -NowUtc $script:UtcNow -CadenceMinutes 5 -BootProbe { $null }
        Test-Path -LiteralPath $script:SandboxLog | Should -BeFalse
    }

    It 'does not read the boot instant when there is no gap to explain' {
        # A healthy cycle pays one tail read and zero WMI calls: WMI is one
        # more thing that can hang. $script: is the one scope a probe the
        # wrapper invokes reaches back into (same form as the hub suite).
        $script:Probes = 0
        Write-WdGapNotice -LogTail $script:YoungTail -NowUtc $script:UtcNow -CadenceMinutes 5 -BootProbe { $script:Probes++; return $null }
        $script:Probes | Should -Be 0
    }

    It 'reads the boot instant when there is a gap, and names it in the UTC frame' {
        $script:Probes = 0
        # The instant is a LITERAL inside the probe: a bare variable from the
        # It body does not resolve through the wrapper's invocation (measured
        # under Pester 6 - the probe returned $null and the line said
        # "unknown" while the counter, written via $script:, said 1).
        Write-WdGapNotice -LogTail $script:HoleTail -NowUtc $script:UtcNow -CadenceMinutes 5 -BootProbe {
            $script:Probes++
            return [datetime]::Parse('2026-12-03T00:20:00Z', [System.Globalization.CultureInfo]::InvariantCulture, [System.Globalization.DateTimeStyles]::RoundtripKind)
        }
        $script:Probes | Should -Be 1
        $log = Get-Content -LiteralPath $script:SandboxLog -Raw
        $log | Should -Match 'boot inside gap: 2026-12-03 00:20:00'
    }

    It 'survives a boot probe that throws: the line says unknown, the cycle is not killed' {
        Write-WdGapNotice -LogTail $script:HoleTail -NowUtc $script:UtcNow -CadenceMinutes 5 -BootProbe { throw 'CIM is not answering' }
        $log = Get-Content -LiteralPath $script:SandboxLog -Raw
        $log | Should -Match 'boot inside gap: unknown'
        $log | Should -Not -Match 'probe failed'
    }

    It 'survives a stamp that matches the regex but is not a date - the extractor answers null' {
        # The default extractor catches its own parse failure: no stamp, no
        # gap, no line. The cycle is not killed.
        Write-WdGapNotice -LogTail @('2026-13-45T25:61:61.9999999Z verdict=HEALTHY') -NowUtc $script:UtcNow -CadenceMinutes 5 -BootProbe { $null }
        $log = if (Test-Path -LiteralPath $script:SandboxLog) { Get-Content -LiteralPath $script:SandboxLog -Raw } else { '' }
        $log | Should -Not -Match 'GAP:'
    }

    It 'survives an extractor that throws: one ignored line, the cycle is not killed' {
        # The outer catch is the promise the function's own comment makes.
        Write-WdGapNotice -LogTail @('anything') -NowUtc $script:UtcNow -CadenceMinutes 5 -LineToStamp { throw 'boom' } -BootProbe { $null }
        $log = Get-Content -LiteralPath $script:SandboxLog -Raw
        $log | Should -Match 'GAP: probe failed, ignored \(boom\)'
    }

    It 'the cycle reads the tail BEFORE its own verdict line, and says the gap once' {
        # Source-order pin. A tail read after the verdict would hold the
        # CURRENT cycle's line: no gap would ever be seen. Exactly one call
        # site: a second one would say every gap twice.
        $src = Get-Content -LiteralPath $script:ScriptPath -Raw
        $guard = $src.IndexOf("if (`$MyInvocation.InvocationName -eq '.') { return }")
        $guard | Should -BeGreaterThan 0
        $main = $src.Substring($guard)
        $read = $main.IndexOf('Get-Content -LiteralPath $LogPath -Tail 500')
        $notice = $main.IndexOf('Write-WdGapNotice -LogTail $previousLogTail')
        $verdict = $main.IndexOf('Write-WdLog ("verdict=')
        $read | Should -BeGreaterThan 0
        $notice | Should -BeGreaterThan $read
        $verdict | Should -BeGreaterThan 0
        $notice | Should -BeLessThan $verdict
        ([regex]::Matches($src, 'Write-WdGapNotice -LogTail')).Count | Should -Be 1
    }
}

Describe 'the START of a cycle is the watermark (#1242: started= on the verdict line)' {
    # The task runs under MultipleInstances=IgnoreNew: a cycle still running
    # at the next trigger makes the scheduler drop that launch, and the
    # dropped cycle writes nothing. Write-WdLog dates a line at its END, so
    # the hole the next-next cycle saw was shortened by the length of the
    # cycle before it - under the 7.5-min threshold for every cycle longer
    # than 150 s (the five rows of the proposal on issue #1242, played on
    # the deployed function on 19/12). The verdict line now ends with
    # started=<ISO-8601 UTC> and the DEFAULT extractor of Write-WdGapNotice
    # dates such a line by that instant.
    #
    # T = the predecessor's trigger; a 5-minute cadence; the notice of a
    # cycle runs about 3 s after its own trigger (the module import).
    BeforeAll {
        $script:WdInv = [System.Globalization.CultureInfo]::InvariantCulture
        $script:WdT = [DateTimeOffset]::Parse('2026-12-03T00:00:00Z', $script:WdInv)
        # The exact form Write-WdLog prints: the 'o' format of a UTC DateTimeOffset.
        $script:WdStamp = { param([int]$Seconds) $script:WdT.AddSeconds($Seconds).ToString('o') }
        # A verdict line as the script writes it: written at $Written, and
        # dated by $Started when it carries the field.
        $script:WdVerdict = {
            param([int]$Written, [int]$Started = -1)
            $line = (& $script:WdStamp $Written) + ' verdict=HEALTHY v6=True v4=True engine=up container=unknown curl= port=3000 pid=1 copy_mtime=2026-11-21T14:19:18.58Z vmmem_gb=11.6 host_free_gb=12.1'
            if ($Started -ge 0) { $line += ' started=' + (& $script:WdStamp $Started) }
            return $line
        }
        $script:WdClock = { param([int]$Seconds) $script:WdT.AddSeconds($Seconds).UtcDateTime }
        # The default extractor of Write-WdGapNotice, read from the script by
        # AST: the parameter's own default value, never a copy of it.
        $tokens = $null; $errs = $null
        $ast = [System.Management.Automation.Language.Parser]::ParseFile($script:ScriptPath, [ref]$tokens, [ref]$errs)
        $fn = $ast.Find({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq 'Write-WdGapNotice' }, $true)
        $p = @($fn.Body.ParamBlock.Parameters | Where-Object { $_.Name.VariablePath.UserPath -eq 'LineToStamp' })[0]
        $script:WdDefaultExtractor = $p.DefaultValue.ScriptBlock.GetScriptBlock()
    }
    BeforeEach {
        $script:WdSandboxHome = Join-Path $TestDrive ([guid]::NewGuid().ToString('n'))
        New-Item -ItemType Directory -Path $script:WdSandboxHome -Force | Out-Null
        . $script:ScriptPath -ClaudishHome $script:WdSandboxHome
        $script:WdSandboxLog = Join-Path $script:WdSandboxHome 'sidecar-host-watchdog.log'
    }

    It 'row 1 - the predecessor ran 350 s and the next launch was dropped: the next-next cycle names ONE missing cycle, dated by the START of the predecessor' {
        Write-WdGapNotice -LogTail @(& $script:WdVerdict 353 3) -NowUtc (& $script:WdClock 603) -CadenceMinutes 5 -BootProbe { $null }
        $log = Get-Content -LiteralPath $script:WdSandboxLog -Raw
        $log | Should -Match 'GAP: previous cycle 2026-12-03 00:00:03, 10 min \(>= 7\.5\), cycles missed: 1, boot inside gap: unknown'
    }

    It 'row 2 - a slow predecessor that dropped nothing is not a hole: the next cycle, on time, says nothing' {
        Write-WdGapNotice -LogTail @(& $script:WdVerdict 153 3) -NowUtc (& $script:WdClock 303) -CadenceMinutes 5 -BootProbe { $null }
        Test-Path -LiteralPath $script:WdSandboxLog | Should -BeFalse
    }

    It 'row 3 - an ordinary cycle is not a hole' {
        Write-WdGapNotice -LogTail @(& $script:WdVerdict 4 3) -NowUtc (& $script:WdClock 303) -CadenceMinutes 5 -BootProbe { $null }
        Test-Path -LiteralPath $script:WdSandboxLog | Should -BeFalse
    }

    It 'row 4 - a line WITHOUT the field, the shape of every line written before this change, still names the cycle that never launched: as today' {
        Write-WdGapNotice -LogTail @(& $script:WdVerdict 4) -NowUtc (& $script:WdClock 603) -CadenceMinutes 5 -BootProbe { $null }
        $log = Get-Content -LiteralPath $script:WdSandboxLog -Raw
        $log | Should -Match 'GAP: previous cycle 2026-12-03 00:00:04, 10 min \(>= 7\.5\), cycles missed: 1, boot inside gap: unknown'
    }

    It 'row 5, the table as proposed - a predecessor launched 150 s late and a next launch that never came: WITH the field the hole reaches the threshold and is named; WITHOUT it, today, the same journal says nothing' {
        # 450 s from the START of the predecessor to the clock: the threshold
        # itself. 447 s from its line: under it. The proposal's table said
        # "no gap - as today" for this row; measured, the field names it.
        Write-WdGapNotice -LogTail @(& $script:WdVerdict 156 153) -NowUtc (& $script:WdClock 603) -CadenceMinutes 5 -BootProbe { $null }
        $log = Get-Content -LiteralPath $script:WdSandboxLog -Raw
        $log | Should -Match 'GAP: previous cycle 2026-12-03 00:02:33, 7\.5 min \(>= 7\.5\), cycles missed: 1, boot inside gap: unknown'
    }

    It 'row 5, the control of the same journal without the field: 447 s, under the threshold, no line' {
        Write-WdGapNotice -LogTail @(& $script:WdVerdict 156) -NowUtc (& $script:WdClock 603) -CadenceMinutes 5 -BootProbe { $null }
        Test-Path -LiteralPath $script:WdSandboxLog | Should -BeFalse
    }

    It 'row 5, the lateness alone - a predecessor launched 150 s late and a next cycle on time: no line, with or without the field' {
        Write-WdGapNotice -LogTail @(& $script:WdVerdict 156 153) -NowUtc (& $script:WdClock 303) -CadenceMinutes 5 -BootProbe { $null }
        Test-Path -LiteralPath $script:WdSandboxLog | Should -BeFalse
        Write-WdGapNotice -LogTail @(& $script:WdVerdict 156) -NowUtc (& $script:WdClock 303) -CadenceMinutes 5 -BootProbe { $null }
        Test-Path -LiteralPath $script:WdSandboxLog | Should -BeFalse
    }

    It 'a GAP is said once: the GAP line, not the started= of the line before it, is the next watermark' {
        $gapLine = (& $script:WdStamp 603) + ' GAP: previous cycle 2026-12-03 00:00:03, 10 min (>= 7.5), cycles missed: 1, boot inside gap: unknown'
        Write-WdGapNotice -LogTail @((& $script:WdVerdict 353 3), $gapLine) -NowUtc (& $script:WdClock 903) -CadenceMinutes 5 -BootProbe { $null }
        Test-Path -LiteralPath $script:WdSandboxLog | Should -BeFalse
    }

    It 'the default extractor: started= as the LAST field dates the line; a started= that is not a date, or does not sit last, leaves the line the instant it was written at' {
        (& $script:WdDefaultExtractor (& $script:WdVerdict 353 3)) | Should -Be ($script:WdT.AddSeconds(3).UtcDateTime)
        (& $script:WdDefaultExtractor (& $script:WdVerdict 353 3)).Kind | Should -Be 'Utc'
        (& $script:WdDefaultExtractor (& $script:WdVerdict 353)) | Should -Be ($script:WdT.AddSeconds(353).UtcDateTime)
        (& $script:WdDefaultExtractor ((& $script:WdVerdict 353) + ' started=2026-13-45T25:61:61.9999999Z')) | Should -Be ($script:WdT.AddSeconds(353).UtcDateTime)
        (& $script:WdDefaultExtractor ((& $script:WdVerdict 353 3) + ' actions=R1')) | Should -Be ($script:WdT.AddSeconds(353).UtcDateTime)
        (& $script:WdDefaultExtractor 'anything') | Should -BeNullOrEmpty
    }

    It 'the glue and the extractor agree by VALUE: the verdict line the script builds is dated by its started= field' {
        # The argument of the verdict's Write-WdLog, exactly as the source
        # holds it, run here with the main block's variables set by hand: the
        # main block itself never runs under Pester (the dot-source guard).
        $tokens = $null; $errs = $null
        $ast = [System.Management.Automation.Language.Parser]::ParseFile($script:ScriptPath, [ref]$tokens, [ref]$errs)
        $cmd = $ast.Find({ param($n) $n -is [System.Management.Automation.Language.CommandAst] -and $n.GetCommandName() -eq 'Write-WdLog' -and $n.Extent.Text.StartsWith('Write-WdLog ("verdict=') }, $true)
        $cmd | Should -Not -BeNullOrEmpty
        $expr = $cmd.CommandElements[1].Extent.Text
        $verdict = 'HEALTHY'; $ipv6Alive = $true; $v4Alive = $true; $engine = 'up'; $containerState = 'running'; $curlHttp = '200'; $Port = 3000
        $copyMtime = '2026-11-21T14:19:18.58Z'; $detail = ''
        $WdStartedUtc = $script:WdT.AddSeconds(3)
        function Get-MemoryWitness { return ' vmmem_gb=n/a host_free_gb=n/a' }
        $line = Invoke-Expression $expr
        $line | Should -Match ' started=2026-12-03T00:00:03\.0000000\+00:00$'
        (& $script:WdDefaultExtractor $line) | Should -Be ($script:WdT.AddSeconds(3).UtcDateTime)
    }

    It 'the start is read once, as the first statement of the script, before any function is defined' {
        $src = Get-Content -LiteralPath $script:ScriptPath -Raw
        ([regex]::Matches($src, [regex]::Escape('$WdStartedUtc = [DateTimeOffset]::UtcNow'))).Count | Should -Be 1
        $start = $src.IndexOf('$WdStartedUtc = [DateTimeOffset]::UtcNow')
        $start | Should -BeGreaterThan $src.IndexOf('$ErrorActionPreference = ')
        $start | Should -BeLessThan $src.IndexOf('function Write-WdLog {')
    }
}
