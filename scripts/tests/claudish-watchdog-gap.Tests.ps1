<#
    #1242 - the watchdog's self-observation: a cycle that never wrote its
    header is named by the NEXT cycle, in one greppable line.

    On 28/11 01:02Z the cycle due on the hub seat left no line at all in
    watchdog.log, not even its header, with the machine up. Nothing on that
    seat can say why: the TaskScheduler Operational log is disabled there, so
    "the trigger never fired" and "the instance died before its first write"
    look the same. This file pins the half that needs no elevation - the
    decision, and the writing of the line.

    Run under BOTH interpreters (bun run test:scripts / test:scripts:win51):
    the date parsing and the number formatting are exactly where 5.1 and 7
    disagree, and the seat's own culture is fr-FR - the threshold must carry
    a DOT on every seat, not a comma.

    Every case dot-sources the real watchdog into a sandbox -ClaudishHome and
    asserts on the SANDBOX log path: a sandboxed run that logs to production
    is lying about its blast radius (the drain dot-source lesson,
    2026-09-20).
#>

BeforeAll {
    $script:ModulePath = Join-Path $PSScriptRoot '..\lib\claudish-engine.psm1'
    Import-Module $script:ModulePath -Force
    $script:WatchdogPath = (Resolve-Path (Join-Path $PSScriptRoot '..\claudish-watchdog.ps1')).Path

    # Fixed clock, LOCAL time: the log stamps are local (Write-Log formats
    # Get-Date), so the whole decision stays in local time.
    $script:Now = [datetime]::ParseExact('2026-11-28 02:17:04', 'yyyy-MM-dd HH:mm:ss', [System.Globalization.CultureInfo]::InvariantCulture)

    # A realistic cycle block: header, provenance, verdict.
    function New-Tail {
        param([string[]]$Stamps)
        $out = @()
        foreach ($s in $Stamps) {
            $out += "[$s] === Watchdog check ==="
            $out += "[$s] PROVENANCE: ref=main sha=47992d7 tree=clean in-origin/main=yes root=D:\Dev\claudish\scripts"
            $out += "[$s] OK (uptime=3.2h). stream OK (tool_use+end, 1831 bytes)"
        }
        return $out
    }

    # The 28/11 shape: the previous cycle wrote at 01:47:04, the cycle due at
    # 02:02Z never wrote its header, this one runs at 02:17:04.
    $script:PrevStamp = '2026-11-28 01:47:04'
    $script:HoleTail = New-Tail -Stamps @('2026-11-28 01:32:04', $script:PrevStamp)
}

Describe 'Get-WatchdogGapDecision (#1242: the pure half)' {
    It 'says nothing when the previous cycle is on cadence' {
        $d = Get-WatchdogGapDecision -LogTail (New-Tail -Stamps @('2026-11-28 02:02:04')) `
            -NowLocal $script:Now -CadenceMinutes 15
        $d.IsGap | Should -BeFalse
        $d.Line | Should -Be ''
        $d.PreviousHeader | Should -Be ([datetime]::ParseExact('2026-11-28 02:02:04', 'yyyy-MM-dd HH:mm:ss', [System.Globalization.CultureInfo]::InvariantCulture))
    }

    It 'names a 30-min hole in ONE line: previous header, threshold, missed cycle' {
        $d = Get-WatchdogGapDecision -LogTail $script:HoleTail -NowLocal $script:Now -CadenceMinutes 15
        $d.IsGap | Should -BeTrue
        $d.GapMinutes | Should -Be 30
        $d.CyclesMissed | Should -Be 1
        $d.Line | Should -Match '^GAP: previous header 2026-11-28 01:47:04, 30 min \(>= 22\.5\), cycles missed: 1, boot inside gap: unknown$'
    }

    It 'names a boot instant that falls inside the gap' {
        $d = Get-WatchdogGapDecision -LogTail $script:HoleTail -NowLocal $script:Now -CadenceMinutes 15 `
            -BootLocal ([datetime]::ParseExact('2026-11-28 02:08:04', 'yyyy-MM-dd HH:mm:ss', [System.Globalization.CultureInfo]::InvariantCulture))
        $d.BootKnown | Should -BeTrue
        $d.BootInGap | Should -BeTrue
        $d.Line | Should -Match 'boot inside gap: 2026-11-28 02:08:04$'
    }

    It 'writes "none" - never "the machine was up" - when no boot instant falls inside the gap' {
        # A boot instant before the previous header is not a boot inside the
        # gap. "none" is a fact about the boot instant and nothing more: a
        # sleep or a fast-startup shutdown leaves LastBootUpTime where it
        # was, so "machine up" would be a claim nobody measured.
        $d = Get-WatchdogGapDecision -LogTail $script:HoleTail -NowLocal $script:Now -CadenceMinutes 15 `
            -BootLocal ([datetime]::ParseExact('2026-11-28 00:30:00', 'yyyy-MM-dd HH:mm:ss', [System.Globalization.CultureInfo]::InvariantCulture))
        $d.BootKnown | Should -BeTrue
        $d.BootInGap | Should -BeFalse
        $d.Line | Should -Match 'boot inside gap: none$'
        $d.Line | Should -Not -Match 'machine up'
    }

    It 'writes "unknown" when the boot instant was not read - an unread boot is not an absent one' {
        $d = Get-WatchdogGapDecision -LogTail $script:HoleTail -NowLocal $script:Now -CadenceMinutes 15
        $d.BootKnown | Should -BeFalse
        $d.Line | Should -Match 'boot inside gap: unknown$'
        $d.Line | Should -Not -Match 'boot inside gap: none'
    }

    It 'counts from the LAST header in the tail, not the first' {
        $d = Get-WatchdogGapDecision -LogTail $script:HoleTail -NowLocal $script:Now -CadenceMinutes 15
        $d.PreviousHeader | Should -Be ([datetime]::ParseExact('2026-11-28 01:47:04', 'yyyy-MM-dd HH:mm:ss', [System.Globalization.CultureInfo]::InvariantCulture))
        $d.Line | Should -Match 'previous header 2026-11-28 01:47:04'
        $d.Line | Should -Not -Match 'previous header 2026-11-28 01:32:04'
    }

    It 'says nothing when the tail carries no header at all - an unknown is not a gap' {
        $tail = @('[2026-11-28 01:47:04] PROVENANCE: ref=main sha=47992d7 tree=clean', '[2026-11-28 01:47:06] OK (uptime=3.2h)')
        $d = Get-WatchdogGapDecision -LogTail $tail -NowLocal $script:Now -CadenceMinutes 15
        $d.IsGap | Should -BeFalse
        $d.Line | Should -Be ''
    }

    It 'says nothing on an empty tail' {
        $d = Get-WatchdogGapDecision -LogTail @() -NowLocal $script:Now -CadenceMinutes 15
        $d.IsGap | Should -BeFalse
        $d.Line | Should -Be ''
    }

    It 'reads a header that carries a BOM - the file start is the one BOM site' {
        # Write-Log uses -Encoding UTF8, and on 5.1 that writes a BOM: the very
        # first line of a young log can start with one. Without the TrimStart
        # the header is invisible, and a real hole at the file start is never
        # named - the case the line exists for.
        $bom = [char]0xFEFF
        $tail = @("${bom}[2026-11-28 01:47:04] === Watchdog check ===")
        $d = Get-WatchdogGapDecision -LogTail $tail -NowLocal $script:Now -CadenceMinutes 15
        $d.IsGap | Should -BeTrue
        $d.PreviousHeader | Should -Be ([datetime]::ParseExact('2026-11-28 01:47:04', 'yyyy-MM-dd HH:mm:ss', [System.Globalization.CultureInfo]::InvariantCulture))
        $d.CyclesMissed | Should -Be 1
    }

    It 'puts the threshold at 1.5 x the cadence: 22 min 29 s is on time, 22 min 30 s is a gap' {
        # 01:54:34 -> 02:17:04 is 22 min 30 s: the threshold itself.
        $d = Get-WatchdogGapDecision -LogTail (New-Tail -Stamps @('2026-11-28 01:54:34')) -NowLocal $script:Now -CadenceMinutes 15
        $d.ThresholdMinutes | Should -Be 22.5
        $d.IsGap | Should -BeTrue
        # One second later is not a gap.
        $d2 = Get-WatchdogGapDecision -LogTail (New-Tail -Stamps @('2026-11-28 01:54:35')) -NowLocal $script:Now -CadenceMinutes 15
        $d2.IsGap | Should -BeFalse
        $d2.GapMinutes | Should -Be 22.5
    }

    It 'honours a cadence that is not 15 min' {
        # A seat scheduled every 30 min must not be told about a 30-min hole.
        $d = Get-WatchdogGapDecision -LogTail $script:HoleTail -NowLocal $script:Now -CadenceMinutes 30
        $d.IsGap | Should -BeFalse
        $d.ThresholdMinutes | Should -Be 45
        # ... and at 60 min it is a gap with one missed cycle.
        $d2 = Get-WatchdogGapDecision -LogTail $script:HoleTail -NowLocal ([datetime]::ParseExact('2026-11-28 02:47:04', 'yyyy-MM-dd HH:mm:ss', [System.Globalization.CultureInfo]::InvariantCulture)) -CadenceMinutes 30
        $d2.IsGap | Should -BeTrue
        $d2.CyclesMissed | Should -Be 1
    }

    It 'counts the cycles of a long hole' {
        # A whole day of silence: 96 cycles were due, 95 of them did not run.
        $d = Get-WatchdogGapDecision -LogTail (New-Tail -Stamps @('2026-11-28 02:17:04')) `
            -NowLocal ([datetime]::ParseExact('2026-11-29 02:17:04', 'yyyy-MM-dd HH:mm:ss', [System.Globalization.CultureInfo]::InvariantCulture)) -CadenceMinutes 15
        $d.IsGap | Should -BeTrue
        $d.GapMinutes | Should -Be 1440
        $d.CyclesMissed | Should -Be 95
    }

    It 'counts the missing headers whatever the jitter: 29 min 54 s is one cycle, and so is 30 min 1 s' {
        # Measured on the po-2023 watchdog log: seven real holes of 23 to 30
        # min. A floor called every one of them "0 cycles missed" while a
        # cycle WAS missing; a ceil would call a cycle one second late a
        # second missing one.
        $cases = @(
            @{ Sec = 1350; Missed = 1 }    # 22 min 30 s: the threshold
            @{ Sec = 1452; Missed = 1 }    # 24 min 12 s
            @{ Sec = 1794; Missed = 1 }    # 29 min 54 s
            @{ Sec = 1801; Missed = 1 }    # 30 min 01 s: one second late
            @{ Sec = 2250; Missed = 2 }    # 37 min 30 s: the exact midpoint - AwayFromZero says 2, banker's rounding would say 1
            @{ Sec = 2694; Missed = 2 }    # 44 min 54 s
            @{ Sec = 2706; Missed = 2 }    # 45 min 06 s
            @{ Sec = 3594; Missed = 3 }    # 59 min 54 s
        )
        foreach ($c in $cases) {
            $prev = $script:Now.AddSeconds(-$c.Sec)
            $tail = New-Tail -Stamps @($prev.ToString('yyyy-MM-dd HH:mm:ss'))
            $d = Get-WatchdogGapDecision -LogTail $tail -NowLocal $script:Now -CadenceMinutes 15
            $d.IsGap | Should -BeTrue -Because "$($c.Sec) s is at or above the threshold"
            $d.CyclesMissed | Should -Be $c.Missed -Because "$($c.Sec) s on a 15-min cadence"
        }
    }

    It 'does not call a clock that went backwards a gap' {
        # A header AHEAD of now is a clock correction, not a missing cycle.
        $d = Get-WatchdogGapDecision -LogTail (New-Tail -Stamps @('2026-11-28 01:47:04')) `
            -NowLocal ([datetime]::ParseExact('2026-11-28 01:00:04', 'yyyy-MM-dd HH:mm:ss', [System.Globalization.CultureInfo]::InvariantCulture)) -CadenceMinutes 15
        $d.IsGap | Should -BeFalse
        $d.Line | Should -Be ''
    }

    It 'writes one line with no newline inside' {
        $d = Get-WatchdogGapDecision -LogTail $script:HoleTail -NowLocal $script:Now -CadenceMinutes 15
        $d.Line | Should -Not -Match "`r"
        $d.Line | Should -Not -Match "`n"
    }

    It 'prints the threshold with a DOT when the thread culture is fr-FR - forced INSIDE the pin' {
        # The seat is fr-FR, the CI runner is not. A pin that leans on the
        # runner's culture says nothing where the verdict is taken (ai-01's
        # review, 29/11: the current-culture mutant survived on CI). The
        # culture is forced here, restored in finally, and the canary below
        # proves the forcing actually took effect on THIS host - without it,
        # the two assertions after it would pass vacuously wherever the
        # assignment did nothing.
        $thread = [System.Threading.Thread]::CurrentThread
        $saved = $thread.CurrentCulture
        try {
            $thread.CurrentCulture = [System.Globalization.CultureInfo]::GetCultureInfo('fr-FR')
            ([double]22.5).ToString() | Should -Be '22,5'
            $d = Get-WatchdogGapDecision -LogTail $script:HoleTail -NowLocal $script:Now -CadenceMinutes 15
            $d.Line | Should -Match '\(>= 22\.5\)'
            $d.Line | Should -Not -Match '22,5'
        }
        finally {
            $thread.CurrentCulture = $saved
        }
    }
}

Describe 'Write-WatchdogGapNotice (#1242: the writing half)' {
    BeforeEach {
        $script:SandboxHome = Join-Path $TestDrive ([guid]::NewGuid().ToString('n'))
        New-Item -ItemType Directory -Path $script:SandboxHome -Force | Out-Null
        . $script:WatchdogPath -ClaudishHome $script:SandboxHome -CadenceMinutes 15
        $script:SandboxLog = Join-Path $script:SandboxHome 'watchdog.log'
    }

    It 'writes the gap line into the SANDBOX log' {
        Write-WatchdogGapNotice -LogTail $script:HoleTail -NowLocal $script:Now -BootProbe { $null }
        $log = Get-Content -LiteralPath $script:SandboxLog -Raw
        $log | Should -Match 'GAP: previous header 2026-11-28 01:47:04, 30 min \(>= 22\.5\), cycles missed: 1, boot inside gap: unknown'
        # The sandbox log is the one it wrote to.
        $script:SandboxLog | Should -Not -Be 'C:\Users\jsboi\.claudish\watchdog.log'
    }

    It 'writes nothing when the previous cycle is on cadence' {
        Write-WatchdogGapNotice -LogTail (New-Tail -Stamps @('2026-11-28 02:02:04')) -NowLocal $script:Now -BootProbe { $null }
        # No gap means no line at all: the sandbox log may not even exist.
        $log = if (Test-Path -LiteralPath $script:SandboxLog) { Get-Content -LiteralPath $script:SandboxLog -Raw } else { '' }
        $log | Should -Not -Match 'GAP:'
    }

    It 'does not read the boot instant when there is no gap to explain' {
        # A healthy cycle must not pay for a WMI call on a machine whose WMI
        # is one more thing that can hang.
        $script:Probes = 0
        Write-WatchdogGapNotice -LogTail (New-Tail -Stamps @('2026-11-28 02:02:04')) -NowLocal $script:Now `
            -BootProbe { $script:Probes++; return $null }
        $script:Probes | Should -Be 0
    }

    It 'reads the boot instant when there is a gap, and names it' {
        $script:Probes = 0
        Write-WatchdogGapNotice -LogTail $script:HoleTail -NowLocal $script:Now `
            -BootProbe { $script:Probes++; return [datetime]::ParseExact('2026-11-28 02:08:04', 'yyyy-MM-dd HH:mm:ss', [System.Globalization.CultureInfo]::InvariantCulture) }
        $script:Probes | Should -Be 1
        $log = Get-Content -LiteralPath $script:SandboxLog -Raw
        $log | Should -Match 'boot inside gap: 2026-11-28 02:08:04'
    }

    It 'survives a boot probe that throws: the line says unknown, the cycle is not killed' {
        Write-WatchdogGapNotice -LogTail $script:HoleTail -NowLocal $script:Now `
            -BootProbe { throw 'CIM is not answering' }
        $log = Get-Content -LiteralPath $script:SandboxLog -Raw
        $log | Should -Match 'GAP: previous header 2026-11-28 01:47:04'
        $log | Should -Match 'boot inside gap: unknown'
        $log | Should -Not -Match 'probe failed'
    }

    It 'survives a stamp that matches the regex but is not a date - the cycle is not killed' {
        # The outer catch is the promise the function's own comment makes: "a
        # watchdog that dies on its own gap line is strictly worse than one
        # that does not print it". The watchdog runs with
        # $ErrorActionPreference = "Stop", so a throw here ends the cycle
        # before its probes. The path is reachable: the regex accepts two
        # digits everywhere, then ParseExact rejects month 13.
        $bad = @('[2026-13-45 25:61:61] === Watchdog check ===')
        $err = $null
        try { Write-WatchdogGapNotice -LogTail $bad -NowLocal $script:Now -BootProbe { $null } }
        catch { $err = $_ }
        $err | Should -BeNullOrEmpty
        $log = if (Test-Path -LiteralPath $script:SandboxLog) { Get-Content -LiteralPath $script:SandboxLog -Raw } else { '' }
        # The prefix only: the exception text is localized, this seat is fr-FR.
        $log | Should -Match 'GAP: probe failed, ignored'
    }

    It 'the cycle reads the tail BEFORE its own header, and says the gap right after it' {
        # Source-order pin. The main block cannot be run by a test - it is a
        # real cycle, docker probes and restarts included - so what is pinned
        # is the order the words appear in. A tail read after the header would
        # hold the CURRENT cycle's header: no gap would ever be seen, and the
        # line would be perfect on a seat that never prints it.
        $src = Get-Content -LiteralPath $script:WatchdogPath -Raw
        $guard = $src.IndexOf("if (`$MyInvocation.InvocationName -eq '.') { return }")
        $guard | Should -BeGreaterThan 0
        $main = $src.Substring($guard)
        $read = $main.IndexOf('Get-Content -LiteralPath $LogPath -Tail $GapTailLines')
        $header = $main.IndexOf('Write-Log "=== Watchdog check ==="')
        $notice = $main.IndexOf('Write-WatchdogGapNotice -LogTail $previousLogTail')
        $read | Should -BeGreaterThan 0
        $header | Should -BeGreaterThan $read
        $notice | Should -BeGreaterThan $header
        # And exactly one call site: a second one would say every gap twice.
        ([regex]::Matches($src, 'Write-WatchdogGapNotice -LogTail')).Count | Should -Be 1
    }
}

Describe 'Get-WatchdogGapDecision with an injected extractor (#1242: the sidecar-host shape)' {
    # The sidecar-host-watchdog writes one ISO-8601 UTC line per cycle, no
    # header; it reuses the SAME decision via Write-WdGapNotice (pinned in
    # claudish-sidecar-host-watchdog.Tests.ps1). These pins exercise the
    # extractor seam on the real log shape, in the UTC frame.
    BeforeAll {
        $script:UtcNow = [datetime]::Parse('2026-12-03T00:35:05.6706060Z', [System.Globalization.CultureInfo]::InvariantCulture, [System.Globalization.DateTimeStyles]::RoundtripKind)
        $script:Extractor = {
            param([string]$Line)
            if ($Line -match '^(?<iso>\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))') {
                return [DateTimeOffset]::Parse($Matches['iso'], [System.Globalization.CultureInfo]::InvariantCulture).UtcDateTime
            }
            return $null
        }
        # The real tick shape of C:\Users\jsboi\.claudish\sidecar-host-watchdog.log.
        function New-IsoTail {
            param([string[]]$Stamps)
            $out = @()
            foreach ($s in $Stamps) { $out += "$s verdict=HEALTHY v6=True v4=True engine=up container=unknown curl= port=3000 pid=1111 copy_mtime=2026-11-21T14:19:18.58Z vmmem_gb=11.6 host_free_gb=12.1" }
            return $out
        }
        $script:HubTail = @(
            '[2026-11-28 01:32:04] === Watchdog check ==='
            '[2026-11-28 01:47:04] === Watchdog check ==='
        )
        $script:HubNow = [datetime]::ParseExact('2026-11-28 02:17:04', 'yyyy-MM-dd HH:mm:ss', [System.Globalization.CultureInfo]::InvariantCulture)
    }

    It 'names a 30-min hole on a 5-min cadence: previous cycle, threshold, missed cycles' {
        $d = Get-WatchdogGapDecision -LogTail (New-IsoTail -Stamps @('2026-12-03T00:05:05.1234567+00:00')) `
            -NowLocal $script:UtcNow -CadenceMinutes 5 -LineToStamp $script:Extractor -SubjectNoun 'cycle'
        $d.IsGap | Should -BeTrue
        $d.GapMinutes | Should -Be 30
        $d.CyclesMissed | Should -Be 5
        $d.PreviousHeader | Should -Be ([datetime]::Parse('2026-12-03T00:05:05.1234567Z', [System.Globalization.CultureInfo]::InvariantCulture, [System.Globalization.DateTimeStyles]::RoundtripKind))
        $d.Line | Should -Match '^GAP: previous cycle 2026-12-03 00:05:05, 30 min \(>= 7\.5\), cycles missed: 5, boot inside gap: unknown$'
    }

    It 'says nothing when the previous cycle is on cadence' {
        $d = Get-WatchdogGapDecision -LogTail (New-IsoTail -Stamps @('2026-12-03T00:31:05.1000000+00:00')) `
            -NowLocal $script:UtcNow -CadenceMinutes 5 -LineToStamp $script:Extractor -SubjectNoun 'cycle'
        $d.IsGap | Should -BeFalse
        $d.Line | Should -Be ''
    }

    It 'an offset stamp reads the SAME instant as its Z form' {
        $d = Get-WatchdogGapDecision -LogTail (New-IsoTail -Stamps @('2026-12-03T01:05:05.1234567+01:00')) `
            -NowLocal $script:UtcNow -CadenceMinutes 5 -LineToStamp $script:Extractor -SubjectNoun 'cycle'
        $d.IsGap | Should -BeTrue
        $d.Line | Should -Match 'previous cycle 2026-12-03 00:05:05'
    }

    It 'says nothing when the tail carries no stamped line at all - an unknown is not a gap' {
        $d = Get-WatchdogGapDecision -LogTail @('module_missing inert_exit candidates=', 'state_read_error inert_exit') `
            -NowLocal $script:UtcNow -CadenceMinutes 5 -LineToStamp $script:Extractor -SubjectNoun 'cycle'
        $d.IsGap | Should -BeFalse
        $d.Line | Should -Be ''
    }

    It 'counts from the LAST stamped line in the tail, not the first' {
        $d = Get-WatchdogGapDecision -LogTail (New-IsoTail -Stamps @('2026-12-02T23:50:05.1000000+00:00', '2026-12-03T00:25:05.1000000+00:00')) `
            -NowLocal $script:UtcNow -CadenceMinutes 5 -LineToStamp $script:Extractor -SubjectNoun 'cycle'
        $d.IsGap | Should -BeTrue
        $d.Line | Should -Match 'previous cycle 2026-12-03 00:25:05'
        $d.Line | Should -Not -Match 'previous cycle 2026-12-02'
        # 00:25:05 -> 00:35:05 is 10 min on a 5-min cadence: one missing cycle.
        $d.CyclesMissed | Should -Be 1
    }

    It 'a written GAP line is itself a stamp: the gap is said once, never repeated' {
        # Write-WdLog prefixes EVERY line with an ISO-8601 stamp - the GAP
        # line included. Read back on the next cycle it is the LAST stamp,
        # so the hole is named once and the GAP line becomes the watermark.
        # An extractor narrowed to verdict lines (`-match 'verdict='`) would
        # fall back to the hole line and say the same gap every cycle; this
        # pin kills that mutant.
        $gapLine = '2026-12-03T00:31:05.1000000+00:00 GAP: previous cycle 2026-12-03 00:05:05, 30 min (>= 7.5), cycles missed: 5, boot inside gap: unknown'
        $tail = @((New-IsoTail -Stamps @('2026-12-03T00:05:05.1234567+00:00'))[0], $gapLine)
        $d = Get-WatchdogGapDecision -LogTail $tail `
            -NowLocal $script:UtcNow -CadenceMinutes 5 -LineToStamp $script:Extractor -SubjectNoun 'cycle'
        $d.IsGap | Should -BeFalse
        $d.Line | Should -Be ''
        # The watermark is the GAP line's stamp, not the hole line's.
        $d.PreviousHeader | Should -Be ([datetime]::Parse('2026-12-03T00:31:05.1000000Z', [System.Globalization.CultureInfo]::InvariantCulture, [System.Globalization.DateTimeStyles]::RoundtripKind))
    }

    It 'reads a stamp that carries a BOM - the file start is the one BOM site' {
        $bom = [char]0xFEFF
        $d = Get-WatchdogGapDecision -LogTail @("${bom}2026-12-03T00:05:05.1234567+00:00 verdict=HEALTHY v6=True") `
            -NowLocal $script:UtcNow -CadenceMinutes 5 -LineToStamp $script:Extractor -SubjectNoun 'cycle'
        $d.IsGap | Should -BeTrue
        $d.CyclesMissed | Should -Be 5
    }

    It 'does not call a clock that went backwards a gap' {
        $d = Get-WatchdogGapDecision -LogTail (New-IsoTail -Stamps @('2026-12-03T01:35:05.1000000+00:00')) `
            -NowLocal $script:UtcNow -CadenceMinutes 5 -LineToStamp $script:Extractor -SubjectNoun 'cycle'
        $d.IsGap | Should -BeFalse
        $d.Line | Should -Be ''
    }

    It 'names a boot instant that falls inside the gap, in the UTC frame' {
        $boot = [datetime]::Parse('2026-12-03T00:20:00Z', [System.Globalization.CultureInfo]::InvariantCulture, [System.Globalization.DateTimeStyles]::RoundtripKind)
        $d = Get-WatchdogGapDecision -LogTail (New-IsoTail -Stamps @('2026-12-03T00:05:05.1234567+00:00')) `
            -NowLocal $script:UtcNow -CadenceMinutes 5 -LineToStamp $script:Extractor -SubjectNoun 'cycle' -BootLocal $boot
        $d.BootKnown | Should -BeTrue
        $d.BootInGap | Should -BeTrue
        $d.Line | Should -Match 'boot inside gap: 2026-12-03 00:20:00$'
    }

    It 'keeps the hub wording byte-identical when no extractor is given' {
        # Regression pin: the default path must not have drifted.
        $d = Get-WatchdogGapDecision -LogTail $script:HubTail -NowLocal $script:HubNow -CadenceMinutes 15
        $d.Line | Should -Match '^GAP: previous header 2026-11-28 01:47:04, 30 min \(>= 22\.5\), cycles missed: 1, boot inside gap: unknown$'
    }
}

Describe 'Get-WatchdogObservedCadence (#1242: the cadence the log itself shows)' {
    # A seat whose scheduled task does not pass -CadenceMinutes keeps the
    # 15-min default and is blind below 22.5 min. Measured on po-2026 (task
    # every 5 min, no -CadenceMinutes): 140 holes >= 10 min, 6 named, all
    # >= 32 min. The caller that did NOT declare a cadence asks the tail.
    It 'returns the median header spacing: 5 for a seat scheduled every 5 min' {
        $tail = New-Tail -Stamps @(
            '2026-12-15 08:00:04', '2026-12-15 08:05:04', '2026-12-15 08:10:04', '2026-12-15 08:15:04'
        )
        Get-WatchdogObservedCadence -LogTail $tail | Should -Be 5
    }

    It 'the median ignores an extra run and a late cycle (a mean would not)' {
        # Deltas: 1.4 (a manual run), 5, 5 (the cadence), 17 (two missed
        # passes). Median 5; mean 7.1 would round to 7.
        $tail = New-Tail -Stamps @(
            '2026-12-15 08:00:00', '2026-12-15 08:01:24', '2026-12-15 08:06:24',
            '2026-12-15 08:11:24', '2026-12-15 08:28:24'
        )
        Get-WatchdogObservedCadence -LogTail $tail | Should -Be 5
    }

    It 'returns 15 for a hub-shaped tail at the 15-min cadence' {
        $tail = New-Tail -Stamps @(
            '2026-12-15 08:00:04', '2026-12-15 08:15:04', '2026-12-15 08:30:04', '2026-12-15 08:45:04'
        )
        Get-WatchdogObservedCadence -LogTail $tail | Should -Be 15
    }

    It 'says nothing when the tail is too short: fewer than 3 positive deltas' {
        Get-WatchdogObservedCadence -LogTail @() | Should -BeNullOrEmpty
        Get-WatchdogObservedCadence -LogTail (New-Tail -Stamps @('2026-12-15 08:00:04')) | Should -BeNullOrEmpty
        Get-WatchdogObservedCadence -LogTail (New-Tail -Stamps @('2026-12-15 08:00:04', '2026-12-15 08:05:04')) | Should -BeNullOrEmpty
        Get-WatchdogObservedCadence -LogTail (New-Tail -Stamps @('2026-12-15 08:00:04', '2026-12-15 08:05:04', '2026-12-15 08:10:04')) | Should -BeNullOrEmpty
    }

    It 'a clock step backwards is not a spacing: two positive deltas and one negative stay unknown' {
        # Negative delta ignored leaves 2 positive deltas (< 3): unknown. If
        # the negative were kept as a spacing it would read 5.
        $tail = New-Tail -Stamps @(
            '2026-12-15 08:00:04', '2026-12-15 08:05:04', '2026-12-15 08:10:04', '2026-12-15 08:05:04'
        )
        Get-WatchdogObservedCadence -LogTail $tail | Should -BeNullOrEmpty
    }

    It 'ignores a malformed header stamp instead of throwing' {
        $tail = @('[2026-13-45 25:61:61] === Watchdog check ===')
        $err = $null
        $out = $null
        try { $out = Get-WatchdogObservedCadence -LogTail $tail } catch { $err = $_ }
        $err | Should -BeNullOrEmpty
        $out | Should -BeNullOrEmpty
    }
}

Describe 'Write-WatchdogGapNotice derives the cadence when the caller did not declare one (#1242: po-2026)' {
    # po-2026's ClaudishWatchdog task repeats every 5 min and its launcher
    # passes no -CadenceMinutes. Before this, the 15-min default set the
    # threshold at 22.5 min: one missed pass (10 min) left no line at all.
    BeforeEach {
        $script:AutoHome = Join-Path $TestDrive ([guid]::NewGuid().ToString('n'))
        New-Item -ItemType Directory -Path $script:AutoHome -Force | Out-Null
        . $script:WatchdogPath -ClaudishHome $script:AutoHome
        $script:AutoLog = Join-Path $script:AutoHome 'watchdog.log'
    }

    It 'names a 10-min hole on a 5-min tail: threshold 7.5 and one cycle missed' {
        $tail = New-Tail -Stamps @(
            '2026-12-15 09:00:04', '2026-12-15 09:05:04', '2026-12-15 09:10:04', '2026-12-15 09:15:04'
        )
        $now = [datetime]::ParseExact('2026-12-15 09:25:04', 'yyyy-MM-dd HH:mm:ss', [System.Globalization.CultureInfo]::InvariantCulture)
        Write-WatchdogGapNotice -LogTail $tail -NowLocal $now -BootProbe { $null }
        $log = Get-Content -LiteralPath $script:AutoLog -Raw
        $log | Should -Match 'GAP: previous header 2026-12-15 09:15:04, 10 min \(>= 7\.5\), cycles missed: 1, boot inside gap: unknown'
    }

    It 'is silent on an on-cadence 5-min tail (no line at all)' {
        $tail = New-Tail -Stamps @(
            '2026-12-15 09:00:04', '2026-12-15 09:05:04', '2026-12-15 09:10:04', '2026-12-15 09:15:04'
        )
        $now = [datetime]::ParseExact('2026-12-15 09:20:04', 'yyyy-MM-dd HH:mm:ss', [System.Globalization.CultureInfo]::InvariantCulture)
        Write-WatchdogGapNotice -LogTail $tail -NowLocal $now -BootProbe { $null }
        $log = if (Test-Path -LiteralPath $script:AutoLog) { Get-Content -LiteralPath $script:AutoLog -Raw } else { '' }
        $log | Should -Not -Match 'GAP:'
    }

    It 'a tail too short to tell keeps the declared default (15): threshold 22.5' {
        $tail = New-Tail -Stamps @('2026-12-15 09:00:04')
        $now = [datetime]::ParseExact('2026-12-15 09:25:04', 'yyyy-MM-dd HH:mm:ss', [System.Globalization.CultureInfo]::InvariantCulture)
        Write-WatchdogGapNotice -LogTail $tail -NowLocal $now -BootProbe { $null }
        $log = Get-Content -LiteralPath $script:AutoLog -Raw
        $log | Should -Match 'GAP: previous header 2026-12-15 09:00:04, 25 min \(>= 22\.5\), cycles missed: 1, boot inside gap: unknown'
    }

    It 'an EXPLICIT -CadenceMinutes still decides: 15 declared on a 5-min tail stays silent at 10 min' {
        $explicitHome = Join-Path $TestDrive ([guid]::NewGuid().ToString('n'))
        New-Item -ItemType Directory -Path $explicitHome -Force | Out-Null
        . $script:WatchdogPath -ClaudishHome $explicitHome -CadenceMinutes 15
        $tail = New-Tail -Stamps @(
            '2026-12-15 09:00:04', '2026-12-15 09:05:04', '2026-12-15 09:10:04', '2026-12-15 09:15:04'
        )
        $now = [datetime]::ParseExact('2026-12-15 09:25:04', 'yyyy-MM-dd HH:mm:ss', [System.Globalization.CultureInfo]::InvariantCulture)
        Write-WatchdogGapNotice -LogTail $tail -NowLocal $now -BootProbe { $null }
        $logPath = Join-Path $explicitHome 'watchdog.log'
        $log = if (Test-Path -LiteralPath $logPath) { Get-Content -LiteralPath $logPath -Raw } else { '' }
        $log | Should -Not -Match 'GAP:'
    }
}
