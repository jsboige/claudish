<#
    Pester 5 suite for claudish-drain.ps1 -- part 2 of 2: the wait and its
    readers (#1689).

    Run:  bun run test:scripts        (pwsh 7)
          bun run test:scripts:win51  (Windows PowerShell 5.1 -- what the task runs)

    ITS OWN FILE (#1689)
    -------------------
    The second half of the file that was claudish-drain.Tests.ps1 until
    #1689: Describes 13-27 of 27, cut on a Describe boundary at 716 s (pwsh
    7) / 703 s (Windows PowerShell 5.1) of summed test durations against
    868 s / 876 s for the first half, on run 49054573053. The header of
    claudish-drain.Tests.ps1 says which Describe is where and why the cut
    sits where it does.

    Nothing moved but by the cut: the Describes below are the old file's
    lines, and no test was removed or skipped -- run with that file, the
    two hold the same 190 Its (claudish-drain-failover-lag.Tests.ps1 keeps
    the #1617 Describe it received on 10/12), plus the sandbox pin that
    each of the three files now carries last.

    #1709 came after the cut and added a Describe of its own at the end of
    this file, before the sandbox pin: 7 Its on the third zero, asked right
    before the verb. It calls nothing from the first half (checked name by
    name when it moved here), which #1709 leaves as #1689 cut it.

    THE FIXTURE BLOCK: scripts/tests/drain-harness.ps1 -- the sandbox, the
    docker.cmd shim and how it answers, the helpers -- dot-sourced inside
    BeforeAll as in the first half. Pester keeps a BeforeAll inside its
    own container, so a second file needs its own call.
#>

BeforeAll {
    # #1689 -- the fixture block (sandbox, docker.cmd shim, helpers) lives in
    # drain-harness.ps1, shared with claudish-drain.Tests.ps1 and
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

Describe 'Write-DrainLog — a reader that refuses the append (#1230)' {
    # The CI red of 27/11 (#1230): the detached child ended with START alone in
    # drain.log. Nothing between START and RECREATE REFUSED does any work, so
    # both missing lines were APPENDS that never landed. A concurrent reader
    # opened without FileShare.Write (a scan-on-close, a poller holding the
    # handle) refuses every append while it holds the log — measured in BOTH
    # lanes: System.IO.IOException, HResult 0x80070020 (win32 32), no inner
    # exception, one refused attempt costing 1-5 ms. The old retry budget
    # (3 tries, ~100 ms) is shorter than one scan, and the loss was announced
    # only in the child's stdout capture — which CI never read.
    #
    # The holder below is released from a SECOND runspace: the test thread is
    # inside the retry loop when the handle has to go, so no callback on the
    # same thread can do it.
    BeforeAll {
        function Invoke-WithLogHeld {
            param([string]$Path, [int]$HoldMs, [scriptblock]$Body)
            $holder = [System.IO.File]::Open($Path, [System.IO.FileMode]::Open, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::Read)
            $releaser = [powershell]::Create()
            $null = $releaser.AddScript('param($h, $ms) Start-Sleep -Milliseconds $ms; $h.Dispose()').AddArgument($holder).AddArgument($HoldMs)
            $pending = $releaser.BeginInvoke()
            try {
                # 6>&1: Write-Host rides the information stream; the loud line
                # a lost append must still produce is the point of the caller.
                & $Body 6>&1
            } finally {
                $null = $pending.AsyncWaitHandle.WaitOne(30000)
                $releaser.EndInvoke($pending) | Out-Null
                $releaser.Dispose()
                $holder.Dispose()
            }
        }
    }

    It 'lands once a refusing reader lets go inside the budget — the lost-append class (#1230)' {
        Reset-DrainFixture
        [System.IO.File]::WriteAllText($script:TestLog, '', (New-Object System.Text.UTF8Encoding($false)))
        # 400 ms is 4x the whole old retry budget, and 5x inside the product's.
        $sw = [System.Diagnostics.Stopwatch]::StartNew()
        $out = Invoke-WithLogHeld -Path $script:TestLog -HoldMs 400 -Body { Write-DrainLog 'HELD-PROBE-A' }
        $heldMs = $sw.ElapsedMilliseconds
        Get-DrainLogText | Should -Match 'HELD-PROBE-A' -Because ('the append must retry past a 400 ms refusal; elapsed {0} ms' -f $heldMs)
        ($out -join "`n") | Should -Not -Match 'drain log write failed' -Because 'nothing was lost, so nothing is reported lost'
    }

    It 'a refusal outlasting the budget keeps the line OUT and says so LOUDLY (#1230)' {
        Reset-DrainFixture
        [System.IO.File]::WriteAllText($script:TestLog, '', (New-Object System.Text.UTF8Encoding($false)))
        # Shadows the product default for this test only (no script: write, so
        # nothing leaks to the other tests).
        $DrainLogRetryBudgetMs = 0
        $sw = [System.Diagnostics.Stopwatch]::StartNew()
        $out = Invoke-WithLogHeld -Path $script:TestLog -HoldMs 300 -Body { Write-DrainLog 'HELD-PROBE-C' }
        $lostMs = $sw.ElapsedMilliseconds
        Get-DrainLogText | Should -Not -Match 'HELD-PROBE-C' -Because 'the budget was zero, the reader held the file'
        ($out -join "`n") | Should -Match 'drain log write failed after \d+ tries over \d+ ms \(refused by another handle\): .+' -Because 'a lost line is reported, never silent'
        $lostMs | Should -BeLessThan 1500 -Because 'a bounded budget returns, it never waits for the holder'
    }

    It 'a permanent failure keeps the short 3-try path — the budget is for refusals (#1230)' {
        Reset-DrainFixture
        # A DIRECTORY where the log file should be. Measured in both lanes: 7
        # -> InvalidOperationException (0x80131509), 5.1 -> UnauthorizedAccess
        # (0x80070005) — neither is a sharing violation, so the long budget
        # must not apply: a dead log path costs ~100 ms per line, not 2 s.
        $LogPath = $script:TestDir
        $sw = [System.Diagnostics.Stopwatch]::StartNew()
        $out = Write-DrainLog 'PERMANENT-PROBE' 6>&1
        $ms = $sw.ElapsedMilliseconds
        ($out -join "`n") | Should -Match 'drain log write failed after 3 tries over \d+ ms \(permanent error\): .+'
        $ms | Should -BeLessThan 1500 -Because 'the refusal budget must not stretch a dead path'
    }
}

Describe 'Write-DrainLog - a following tail on the journal (#1278)' {
    # 29/11, po-2024: a drained recreate SUCCEEDED and its journal says it was
    # killed mid-compose. The caller had put `tail -n +N -F` on drain.log to
    # wait for the OUTCOME; from then on 11 of the child's 13 lines were
    # refused (0x80070020), so the journal ends on the RECREATE line.
    #
    # Measured 30/11 under a LIVE tail -F (GNU coreutils 8.32, Git for Windows;
    # readiness polled, never slept), Windows PowerShell 5.1:
    #   Add-Content, 5 forms                0/10   0x80070020
    #   Out-File -Append                    10/10
    #   AppendText / AppendAllText          10/10
    #   StreamWriter(path, append, UTF8)    10/10
    #   FileStream Append/Write/ReadWrite   10/10
    # and under pwsh 7 Add-Content lands 10/10. That tail shares read AND
    # write: every legitimate open shape lands under it in both lanes. So the
    # refusal is the 5.1 cmdlet's, not the log's, and the drain runs on 5.1.
    #
    # The reader of these pins is the real tail when the runner has it (Git
    # for Windows does; a Windows runner without it skips with a reason). A
    # hand-built handle would only reproduce what I believe tail does, and
    # the first reading of the issue was already wrong about that.
    BeforeAll {
        $script:TailCandidates = @(
            (Join-Path $env:ProgramFiles 'Git\usr\bin\tail.exe'),
            'C:\Program Files (x86)\Git\usr\bin\tail.exe'
        )
        $script:TailExe = $script:TailCandidates | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1
        $script:TailProc = $null

        function Get-Win32Code {
            # The Win32 code of the INNERMOST exception. A .NET method that
            # fails inside a PowerShell try hands over a WRAPPER (measured in
            # both lanes: HResult 0x80131501 on the caught exception, the
            # sharing violation one level down). My first readiness probe
            # read the wrapper, saw no 32, and declared that tail never took
            # the file while it was holding it all along.
            param($ErrorRecord)
            $ex = if ($ErrorRecord) { $ErrorRecord.Exception } else { $null }
            while ($ex.InnerException) { $ex = $ex.InnerException }
            if (-not $ex) { return -1 }
            return ($ex.HResult -band 0xFFFF)
        }

        function Test-LogHeldByAnotherHandle {
            # An exclusive open refused with a sharing violation (Win32 32/33).
            # Read by code: a MISSING file throws too, and is not "held".
            param([string]$Path)
            try {
                $fs = New-Object System.IO.FileStream($Path, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::None)
                $fs.Dispose()
                return $false
            } catch {
                $code = Get-Win32Code $_
                return ($code -eq 32 -or $code -eq 33)
            }
        }

        function Start-TailOnLog {
            # Returns $null when the runner has no tail. The caller decides.
            param([string]$Path, [string]$CaptureDir)
            if (-not $script:TailExe) { return $null }
            $tag = [guid]::NewGuid().ToString('N')
            $script:TailErrPath = Join-Path $CaptureDir "tail-$tag.err.log"
            $script:TailProc = Start-Process -FilePath $script:TailExe -ArgumentList @('-n', '+1', '-F', $Path) -WindowStyle Hidden -PassThru `
                -RedirectStandardOutput (Join-Path $CaptureDir "tail-$tag.out.log") -RedirectStandardError $script:TailErrPath
            return $script:TailProc
        }

        function Get-TailWhyNotHeld {
            # For the inconclusive reason: what tail said, never a guess.
            $p = $script:TailProc
            $err = if ($script:TailErrPath -and (Test-Path -LiteralPath $script:TailErrPath)) { (Get-Content -LiteralPath $script:TailErrPath -Raw -ErrorAction SilentlyContinue) } else { '' }
            $state = if ($p) { if ($p.HasExited) { "exited rc=$($p.ExitCode)" } else { 'still running' } } else { 'no process' }
            return ("tail: {0}; stderr: [{1}]" -f $state, $err).Trim()
        }

        function Stop-TailOnLog {
            if ($script:TailProc) {
                if (-not $script:TailProc.HasExited) { Stop-Process -Id $script:TailProc.Id -Force -ErrorAction SilentlyContinue }
                Start-Sleep -Milliseconds 300
                $script:TailProc = $null
            }
        }
    }
    AfterEach { Stop-TailOnLog }

    It 'every line lands under a live tail -F, and the journal keeps its byte shape (#1278)' {
        Reset-DrainFixture
        [System.IO.File]::WriteAllText($script:TestLog, '', (New-Object System.Text.UTF8Encoding($false)))
        $proc = Start-TailOnLog -Path $script:TestLog -CaptureDir $script:TestDir
        if (-not $proc) { Set-ItResult -Skipped -Because 'no tail.exe on this runner: the real reader of the 29/11 run cannot be started here'; return }
        $deadline = (Get-Date).AddSeconds(10)
        while ((Get-Date) -lt $deadline -and -not (Test-LogHeldByAnotherHandle -Path $script:TestLog)) { Start-Sleep -Milliseconds 20 }
        if (-not (Test-LogHeldByAnotherHandle -Path $script:TestLog)) { Set-ItResult -Inconclusive -Because ('tail -F was started but never took the file: nothing here proves the writer survives a reader (' + (Get-TailWhyNotHeld) + ')'); return }

        # Positive control: the reader on this file IS of the refusing class.
        # Under 5.1 the old writer shape must be refused by it, or the pin
        # below would be green on a reader that refuses nothing. pwsh 7's
        # Add-Content is not refused by that tail (measured 10/10), so there
        # is nothing to control: the end-to-end pin below runs a 5.1 child
        # on both lanes for exactly that reason.
        if ($PSVersionTable.PSVersion.Major -lt 7) {
            $control = try { Add-Content -Path $script:TestLog -Value 'CONTROL' -Encoding UTF8 -ErrorAction Stop; 'landed' } catch { ('win32 {0}' -f (Get-Win32Code $_)) }
            if ($control -ne 'win32 32') { Set-ItResult -Inconclusive -Because ("under 5.1 Add-Content was not refused by the live tail on this runner (got '$control'): the refusal of the 29/11 run does not reproduce here"); return }
        }

        $out = @()
        foreach ($i in 1..5) { $out += Write-DrainLog "TAIL-PROBE-$i" 6>&1 }
        $journal = @(Get-Content -LiteralPath $script:TestLog)
        $landed = @($journal | Where-Object { $_ -match 'TAIL-PROBE-\d' } | ForEach-Object { if ($_ -match 'TAIL-PROBE-(\d)') { $Matches[1] } })
        ($landed -join '') | Should -Be '12345' -Because 'five lines written while tail -F holds the journal, in order'
        ($out -join "`n") | Should -Not -Match 'drain log write failed|DRAINLOG-FALLBACK' -Because 'nothing was refused, so nothing is reported'
        # Byte shape: BOM once, at offset 0; CRLF terminators; never a second BOM.
        $bytes = [System.IO.File]::ReadAllBytes($script:TestLog)
        ('{0:X2}{1:X2}{2:X2}' -f $bytes[0], $bytes[1], $bytes[2]) | Should -Be 'EFBBBF' -Because 'the journal is a UTF-8 file WITH a BOM (the seat log of 29/11: EF BB BF)'
        $text = [System.Text.Encoding]::UTF8.GetString($bytes)
        [regex]::Matches($text, "(?<!`r)`n").Count | Should -Be 0 -Because 'CRLF terminators, as before'
        $boms = 0
        for ($i = 0; $i -lt $bytes.Length - 2; $i++) { if ($bytes[$i] -eq 0xEF -and $bytes[$i + 1] -eq 0xBB -and $bytes[$i + 2] -eq 0xBF) { $boms++ } }
        $boms | Should -Be 1 -Because 'one BOM on creation, never one per line'
    }

    It 'end to end: a detached 5.1 child writes its journal THROUGH a live tail -F, so its OUTCOME lands (#1278)' {
        Reset-DrainFixture
        [System.IO.File]::WriteAllText($script:TestLog, '', (New-Object System.Text.UTF8Encoding($false)))
        # The writer of the 29/11 run, on the interpreter the scheduled tasks
        # use, with the capture redirect Start-DrainDetached gives it. Always
        # powershell.exe: this is the one pin that is red on the old writer in
        # BOTH lanes, pwsh 7 parent included.
        $fixture = Join-Path $script:TestDir 'detach-writer-1278.ps1'
        $body = @'
param([string]$DrainScript, [string]$WatchLog)
. $DrainScript
$LogPath = $WatchLog
Write-DrainLog ("START pid {0} - writer fixture" -f $PID)
Start-Sleep -Milliseconds 300
Write-DrainOutcome success 'writer fixture'
'@
        [System.IO.File]::WriteAllText($fixture, $body, (New-Object System.Text.UTF8Encoding($true)))
        $proc = Start-TailOnLog -Path $script:TestLog -CaptureDir $script:TestDir
        if (-not $proc) { Set-ItResult -Skipped -Because 'no tail.exe on this runner: the real reader of the 29/11 run cannot be started here'; return }
        $deadline = (Get-Date).AddSeconds(10)
        while ((Get-Date) -lt $deadline -and -not (Test-LogHeldByAnotherHandle -Path $script:TestLog)) { Start-Sleep -Milliseconds 20 }
        if (-not (Test-LogHeldByAnotherHandle -Path $script:TestLog)) { Set-ItResult -Inconclusive -Because ('tail -F was started but never took the file (' + (Get-TailWhyNotHeld) + ')'); return }
        $cap = Join-Path $script:TestDir 'detach-writer-1278.out.log'
        $errCap = Join-Path $script:TestDir 'detach-writer-1278.err.log'
        # Every element quoted (#312): Start-Process joins the array with
        # spaces, and a checkout path with a space would split the argument.
        $childArgs = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ('"{0}"' -f $fixture), '-DrainScript', ('"{0}"' -f $script:DrainScript), '-WatchLog', ('"{0}"' -f $script:TestLog))
        $child = Start-Process -FilePath 'powershell.exe' -ArgumentList $childArgs `
            -WindowStyle Hidden -PassThru -RedirectStandardOutput $cap -RedirectStandardError $errCap
        try {
            if (-not $child.WaitForExit(60000)) { Stop-Process -Id $child.Id -Force -ErrorAction SilentlyContinue; throw 'the writer fixture child did not exit within 60 s' }
        } finally { Stop-TailOnLog }
        $text = Get-DrainLogText
        $text | Should -Match 'START pid \d+ - writer fixture' -Because 'the START line is the handshake the -Detach parent waits for'
        $text | Should -Match 'OUTCOME success \(writer fixture\)' -Because 'the terminal line of the run must reach the journal even while tail -F follows it'
        $capture = if (Test-Path -LiteralPath $cap) { Get-Content -LiteralPath $cap -Raw } else { '' }
        $capture | Should -Not -Match 'DRAINLOG-FALLBACK' -Because 'the journal took every line; the capture is a copy, not the only witness'
        # By LENGTH: Get-Content -Raw on an empty file answers $null, not ''.
        $errLen = if (Test-Path -LiteralPath $errCap) { (Get-Item -LiteralPath $errCap).Length } else { 0 }
        $errLen | Should -Be 0 -Because ('the child wrote to stderr: ' + [string](Get-Content -LiteralPath $errCap -Raw -ErrorAction SilentlyContinue))
    }

    It 'a refusal that outlasts the budget hands the line to the process own stdout, MARKED (#1278)' {
        Reset-DrainFixture
        [System.IO.File]::WriteAllText($script:TestLog, '', (New-Object System.Text.UTF8Encoding($false)))
        # A holder that refuses any write handle, held for the whole call:
        # the class #1230 was built for. Budget zero = the mutation that
        # removes the retry.
        $DrainLogRetryBudgetMs = 0
        $holder = [System.IO.File]::Open($script:TestLog, [System.IO.FileMode]::Open, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::Read)
        $sw = [System.Diagnostics.Stopwatch]::StartNew()
        try { $out = @(Write-DrainLog 'FALLBACK-PROBE' 6>&1) } finally { $holder.Dispose() }
        $ms = $sw.ElapsedMilliseconds
        Get-DrainLogText | Should -Not -Match 'FALLBACK-PROBE' -Because 'the budget was zero and the holder never let go'
        $text = $out -join "`n"
        $text | Should -Match 'DRAINLOG-FALLBACK \[\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\] FALLBACK-PROBE' -Because 'the lost line is handed over with a mark a grep finds, never only as an echo indistinguishable from a line that landed'
        [regex]::Matches($text, 'DRAINLOG-FALLBACK ').Count | Should -Be 1 -Because 'one lost line, one marked copy'
        $text | Should -Match 'drain log write failed after \d+ tries over \d+ ms \(refused by another handle\): .+' -Because 'the cause is still said (#1230)'
        $ms | Should -BeLessThan 1500 -Because 'a bounded budget returns'
    }
}

Describe 'drain -Detach — quoted detached launch (#312)' {
    BeforeAll {
        # Real powershell.exe children, zero docker anywhere (AC3: the child
        # command is injected — these fixtures, not the drain). Three shapes:
        #   child-ok.ps1     binds a spaced argument, writes it to the watch
        #                    log (the "first drain.log line" proxy)
        #   child-exit7.ps1  dies immediately with stderr noise (AC3c)
        #   child-bindfail   dies during PARAMETER BINDING — the AC2 evidence
        #                    class: nothing in the watch log, error in stderr
        $script:DetachDir = Join-Path $script:TestDir 'detach'
        New-Item -ItemType Directory -Path $script:DetachDir -Force | Out-Null
        # #519: these fixtures are parsed by powershell.exe 5.1 (child
        # processes), and one body carries an em-dash — no-BOM breaks the
        # child's parse on CP1252 seats exactly like the engine module did.
        # .ps1 fixtures get the BOM; data files elsewhere stay no-BOM.
        $utf8 = New-Object System.Text.UTF8Encoding($true)

        # #338 review B2: the real child's contract is a `START pid <pid>`
        # handshake line BEFORE anything else — fixtures write it too, so the
        # alive path is proven through the pid match, not through any growth.
        $okBody = @'
param([string]$SpacedValue, [string]$WatchLog)
Add-Content -LiteralPath $WatchLog -Value ("START pid {0}" -f $PID)
Add-Content -LiteralPath $WatchLog -Value "bound:[$SpacedValue]"
'@
        [System.IO.File]::WriteAllText((Join-Path $script:DetachDir 'child-ok.ps1'), $okBody, $utf8)

        # B3: binds the nastiest real-world values and reports what the
        # child's OWN parameter binding reassembled — the only oracle that
        # can see a broken quoting rule (a textual assert on the joined
        # string passes on both broken forms; review of #338).
        $dumpBody = @'
param([string]$Reason, [string]$EnvFile, [switch]$Recreate, [string]$HomeDir, [string]$WatchLog)
Add-Content -LiteralPath $WatchLog -Value ("START pid {0}" -f $PID)
Add-Content -LiteralPath $WatchLog -Value ("reason=[$Reason] env=[$EnvFile] recreate=[$Recreate] home=[$HomeDir]")
'@
        [System.IO.File]::WriteAllText((Join-Path $script:DetachDir 'child-dump-params.ps1'), $dumpBody, $utf8)

        # B2: a child that stays alive but writes NOTHING — the review's
        # measured case (busy proxy: no drain.log line for the whole observe
        # window while the child works).
        $silentBody = @'
param([int]$SleepSec)
Start-Sleep -Seconds $SleepSec
'@
        [System.IO.File]::WriteAllText((Join-Path $script:DetachDir 'child-silent.ps1'), $silentBody, $utf8)

        # B2: an unrelated drain.log writer — writes a START line for a pid
        # that is NOT the watched child (the 04:00 task / watchdog shape).
        $polluteBody = @'
param([string]$WatchLog)
Start-Sleep -Milliseconds 800
Add-Content -LiteralPath $WatchLog -Value "START pid 999999 — someone else entirely"
Start-Sleep -Seconds 20
'@
        [System.IO.File]::WriteAllText((Join-Path $script:DetachDir 'child-pollute.ps1'), $polluteBody, $utf8)

        $exitBody = @'
param([string]$WatchLog)
Write-Error 'detach-child-boom'
exit 7
'@
        [System.IO.File]::WriteAllText((Join-Path $script:DetachDir 'child-exit7.ps1'), $exitBody, $utf8)

        $bindBody = @'
param([int]$MustBeInt, [string]$WatchLog)
Add-Content -LiteralPath $WatchLog -Value "bound:[$MustBeInt]"
'@
        [System.IO.File]::WriteAllText((Join-Path $script:DetachDir 'child-bindfail.ps1'), $bindBody, $utf8)

        # The detach functions live in the dot-sourced drain script.
        function New-DetachArgumentString {
            param([string]$Fixture, [string[]]$ExtraArgs)
            $parts = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $Fixture) + $ExtraArgs
            Join-DrainDetachArguments $parts
        }

        # Write-friendly read for the e2e wait loops: a plain Get-Content -Raw
        # poll can hold the log in a state that makes the CHILD's Add-Content
        # fail once with a sharing violation (measured under 5.1: log ended on
        # RECREATE REFUSED, no OUTCOME, 20 s wait) — read with FileShare
        # Read|Write so the poller never blocks the writer.
        function Read-LenientRaw {
            param([string]$Path)
            if (-not (Test-Path -LiteralPath $Path)) { return $null }
            $fs = $null
            try {
                $fs = [System.IO.File]::Open($Path, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::ReadWrite)
                $sr = New-Object System.IO.StreamReader($fs)
                return $sr.ReadToEnd()
            } catch {
                return $null
            } finally {
                if ($fs) { $fs.Dispose() }
            }
        }

        # #1230: the evidence a failed e2e detach pin must carry. The child
        # captures its own stdout+stderr under the home (drain-detach-*.log)
        # and a lost drain.log write announces itself THERE ("drain log write
        # failed after 3 tries") - the log only shows the lines that landed.
        # A CI runner is destroyed after the run, so the evidence travels
        # inside the failure message, nowhere else.
        function Get-DetachChildEvidence {
            param([string]$HomeDir, [string]$LogPath, [int]$ChildPid, [string]$ExitNote)
            $sb = New-Object System.Text.StringBuilder
            [void]$sb.AppendLine('')
            [void]$sb.AppendLine(('#1230 evidence - child pid {0}; {1}' -f $ChildPid, $ExitNote))
            [void]$sb.AppendLine('--- drain.log ---')
            [void]$sb.AppendLine([string](Read-LenientRaw -Path $LogPath))
            $captures = @(Get-ChildItem -LiteralPath $HomeDir -Filter 'drain-detach-*.log' -File -ErrorAction SilentlyContinue |
                Sort-Object LastWriteTime -Descending | Select-Object -First 2)
            foreach ($f in $captures) {
                [void]$sb.AppendLine(('--- {0} ---' -f $f.Name))
                [void]$sb.AppendLine([string](Read-LenientRaw -Path $f.FullName))
            }
            return $sb.ToString()
        }
    }

    It 'a spaced argument binds through the detached path (AC1/AC3a)' {
        $watch = Join-Path $script:DetachDir 'watch-ok.log'
        $argStr = New-DetachArgumentString -Fixture (Join-Path $script:DetachDir 'child-ok.ps1') `
            -ExtraArgs @('-SpacedValue', 'a value with  spaces', '-WatchLog', $watch)
        $r = Start-DrainDetached -ArgumentString $argStr -ClaudishHomeDir $script:DetachDir -WatchLogPath $watch -TimeoutSec 25
        $r.Ok | Should -BeTrue
        $r.Status | Should -Be 'alive'
        $r.ChildPid | Should -BeGreaterThan 0
        # Double space inside the value: a broken join cannot reassemble it.
        # NB the pattern is precomputed: a bare [regex]::Escape('…') as a
        # Should argument is parsed in ARGUMENT mode and splits at the spaces
        # inside the value — the suite then matches the literal text
        # "[regex]::Escape" (first run of this test, measured).
        $expectedSpaced = [regex]::Escape('a value with  spaces')
        # #428 — wait for the dump line (the child's SECOND append); a single
        # read here is the read-before-write race.
        $raw = Wait-WatchLogMatch -Path $watch -Pattern 'bound:\['
        $raw | Should -Match $expectedSpaced
        # B2: alive is proven by the pid handshake, and the pid in the file
        # IS the pid the parent reports — not just any growth.
        $raw | Should -Match ('START pid {0}\b' -f $r.ChildPid)
        # Evidence files exist under the Claudish home, per-run named (AC1).
        (Get-ChildItem -LiteralPath $script:DetachDir -Filter 'drain-detach-*.out.log' | Measure-Object).Count | Should -BeGreaterOrEqual 1
    }

    It 'a live but silent child is a bounded timeout, never a false alive (review B2)' {
        # The review's measured case: busy proxy, child alive and working,
        # no drain.log line for the whole observe window. The parent must
        # return timeout (not-Ok) WITH the pid — the caller is told the child
        # may still be running, and must not relaunch.
        $watch = Join-Path $script:DetachDir 'watch-silent.log'
        $argStr = New-DetachArgumentString -Fixture (Join-Path $script:DetachDir 'child-silent.ps1') `
            -ExtraArgs @('-SleepSec', '25')
        try {
            $r = Start-DrainDetached -ArgumentString $argStr -ClaudishHomeDir $script:DetachDir -WatchLogPath $watch -TimeoutSec 3 -PollMs 200
            $r.Ok | Should -BeFalse
            $r.Status | Should -Be 'timeout'
            $r.ChildPid | Should -BeGreaterThan 0
            # The distinction the review asked for: timeout is NOT exited.
            $r.ExitCode | Should -BeNullOrEmpty
            Test-Path -LiteralPath $watch | Should -BeFalse
        } finally {
            if ($r -and $r.ChildPid) { Stop-Process -Id $r.ChildPid -Force -ErrorAction SilentlyContinue }
        }
    }

    It 'a foreign drain.log writer is never taken for the child (review B2)' {
        # Another writer (04:00 task, watchdog) drops a START line for a
        # DIFFERENT pid inside the window while the watched child stays
        # silent: growth alone would read alive — the pid match must not.
        $watch = Join-Path $script:DetachDir 'watch-foreign.log'
        $polluter = Start-Process -FilePath 'powershell.exe' `
            -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', (Join-Path $script:DetachDir 'child-pollute.ps1'), '-WatchLog', $watch) `
            -WindowStyle Hidden -PassThru
        try {
            $argStr = New-DetachArgumentString -Fixture (Join-Path $script:DetachDir 'child-silent.ps1') `
                -ExtraArgs @('-SleepSec', '25')
            $r = Start-DrainDetached -ArgumentString $argStr -ClaudishHomeDir $script:DetachDir -WatchLogPath $watch -TimeoutSec 4 -PollMs 200
            $r.Ok | Should -BeFalse
            $r.Status | Should -Be 'timeout'
            # The foreign line IS in the file (growth happened) — proving the
            # red would fire on the old any-growth rule.
            (Get-Content -LiteralPath $watch -Raw) | Should -Match 'START pid 999999'
        } finally {
            if ($r -and $r.ChildPid) { Stop-Process -Id $r.ChildPid -Force -ErrorAction SilentlyContinue }
            if ($polluter) { Stop-Process -Id $polluter.Id -Force -ErrorAction SilentlyContinue }
        }
    }

    It 'a trailing backslash before the closing quote survives the join (review B3)' {
        # Review's case 1: `-ClaudishHome '…\home sp\'` — the trailing
        # backslash merges with the closing quote, the child loses the NEXT
        # parameter. Real 5.1 child, oracle = the child's own binding.
        $watch = Join-Path $script:DetachDir 'watch-b3a.log'
        $homeVal = Join-Path $script:DetachDir 'home sp\'
        $argStr = New-DetachArgumentString -Fixture (Join-Path $script:DetachDir 'child-dump-params.ps1') `
            -ExtraArgs @('-Reason', 'b3a', '-EnvFile', 'D:\claudish shadow\.env', '-HomeDir', $homeVal, '-WatchLog', $watch)
        $r = Start-DrainDetached -ArgumentString $argStr -ClaudishHomeDir $script:DetachDir -WatchLogPath $watch -TimeoutSec 25
        $r.Ok | Should -BeTrue
        # #428 — the dump is the child's second append; poll, never race it.
        $raw = Wait-WatchLogMatch -Path $watch -Pattern 'reason='
        # All four bound: the backslash case kills the parameters AFTER it.
        $raw | Should -Match ('home=\[{0}\]' -f [regex]::Escape($homeVal))
        $raw | Should -Match ([regex]::Escape('env=[D:\claudish shadow\.env]'))
    }

    It 'an embedded double quote in -Reason does not swallow the rest (review B3)' {
        # Review's case 2: `-Reason 'deploy "v2" now'` — the unescaped quote
        # made the child bind Recreate=false and a garbled ContainerName.
        # Real 5.1 child, oracle = the child's own binding.
        $watch = Join-Path $script:DetachDir 'watch-b3b.log'
        $argStr = New-DetachArgumentString -Fixture (Join-Path $script:DetachDir 'child-dump-params.ps1') `
            -ExtraArgs @('-Reason', 'deploy "v2" now', '-EnvFile', 'D:\claudish shadow\.env', '-Recreate', '-WatchLog', $watch)
        $r = Start-DrainDetached -ArgumentString $argStr -ClaudishHomeDir $script:DetachDir -WatchLogPath $watch -TimeoutSec 25
        $r.Ok | Should -BeTrue
        # #428 — poll the dump append instead of racing it.
        $raw = Wait-WatchLogMatch -Path $watch -Pattern 'reason='
        $raw | Should -Match ([regex]::Escape('reason=[deploy "v2" now]'))
        $raw | Should -Match ([regex]::Escape('env=[D:\claudish shadow\.env]'))
        $raw | Should -Match 'recreate=\[True\]'
    }

    It 'the real entry point: -Detach exits 0 with the child PID on the docker-free refuse path (review B1)' {
        # The functions were green while the entry block was broken (B1: the
        # $detach/[switch]$Detach collision made EVERY real launch exit 4).
        # This test goes through the actual operator entry point: -Recreate
        # without -EnvFile refuses BEFORE any docker call, so the run is
        # docker-free end to end, and the child's START handshake is the
        # proof the parent's exit 0 leans on.
        $e2eHome = Join-Path $script:DetachDir 'e2e-home'
        New-Item -ItemType Directory -Path $e2eHome -Force | Out-Null
        $log = Join-Path $e2eHome 'drain.log'
        $out = & powershell.exe -NoProfile -ExecutionPolicy Bypass `
            -File $script:DrainScript -Detach -Reason 'pester-e2e' `
            -ClaudishHome $e2eHome -LogPath $log -ProxyUrl 'http://127.0.0.1:59999' `
            -MaxWaitSec 5 -Recreate 2>&1
        $rc = $LASTEXITCODE
        $text = $out -join "`n"
        $rc | Should -Be 0
        $m = [regex]::Match($text, 'child PID (\d+) alive')
        $m.Success | Should -BeTrue
        $childPid = [int]$m.Groups[1].Value
        # #1230 — what drain.log must hold when this call returns, and why.
        # The parent PROCESS exits on the START handshake ("child PID N alive");
        # the `&` CALL does not return with it: the detached child inherits the
        # redirection handles, so the call returns once the child is gone.
        # Measured twice: an 8 s child made the call return at 11.56 s, and in
        # the 60-run loop (30 under each parent interpreter) the call lasted
        # 1.5-3.5 s while the first poll after it found drain.log COMPLETE and
        # the child gone, 60/60. Hence:
        #  - a poll window after the call waits for something that has already
        #    either happened or been lost: the old 20 s loop never waited for
        #    anything. On CI (27/11) it spent 20 s after a child that had
        #    already ended with START alone in drain.log -> 21.36 s total;
        #  - nothing between START and RECREATE REFUSED does work (one
        #    Test-Path, one Get-Content, two appends), so a START-only log
        #    means the APPENDS were lost, not that the child stalled;
        #  - that loss was announced only in the child's stdout capture, which
        #    this pin never read. It does now, through Get-DetachChildEvidence.
        # The child's liveness at return is EVIDENCE, never an assertion of its
        # own: normally it is already gone. A child that hangs inside the call
        # hangs the suite the way any native call does - the workflow's
        # timeout-minutes is that bound, no poll loop can replace it.
        $childNote = 'gone when the call returned'
        $child = $null
        try {
            $child = [System.Diagnostics.Process]::GetProcessById($childPid)
            # Touch .Handle while the child is young: 5.1's object does not
            # retain it (same quirk as in Start-DrainDetached).
            $null = $child.Handle
        } catch {
            $childNote = 'gone when the call returned (GetProcessById found no such pid)'
        }
        if ($child) {
            $exitWatch = [System.Diagnostics.Stopwatch]::StartNew()
            if ($child.WaitForExit(120000)) {
                $childNote = ('exited {0} ms after the call returned, rc {1}' -f $exitWatch.ElapsedMilliseconds, $child.ExitCode)
            } else {
                $childNote = ('STILL RUNNING 120 s after the call returned (name {0}, started {1})' -f $child.ProcessName, $child.StartTime.ToString('HH:mm:ss'))
            }
            $child.Dispose()
        }
        $logRaw = [string](Read-LenientRaw -Path $log)
        $evidence = Get-DetachChildEvidence -HomeDir $e2eHome -LogPath $log -ChildPid $childPid -ExitNote $childNote
        # The alive claim is backed by THAT child's own START line.
        $logRaw | Should -Match ('START pid {0}\b' -f $childPid) -Because $evidence
        # The child really ran the refuse path (docker-free) and terminated.
        $logRaw | Should -Match 'RECREATE REFUSED' -Because $evidence
        $logRaw | Should -Match 'OUTCOME ' -Because $evidence
    }

    It 'the real entry point: a child mute within the startup window returns exit 4 + PID + do-NOT-relaunch (re-review, bloquant 2)' {
        # The exit-4 contract existed only in prose: a mutation at the entry
        # block (timeout -> exit 3, PID and notice stripped) left the file at
        # 37/0. -DetachStartupTimeoutSec 0 gives a degenerate-but-
        # deterministic window: the loop never runs, the single post-loop
        # check fires within ~100 ms of the launch, and the child's
        # powershell.exe cold start cannot have written START yet.
        $e2eHome = Join-Path $script:DetachDir 'e2e-timeout-home'
        New-Item -ItemType Directory -Path $e2eHome -Force | Out-Null
        $log = Join-Path $e2eHome 'drain.log'
        $out = & powershell.exe -NoProfile -ExecutionPolicy Bypass `
            -File $script:DrainScript -Detach -Reason 'pester-e2e-to' `
            -ClaudishHome $e2eHome -LogPath $log -ProxyUrl 'http://127.0.0.1:59999' `
            -MaxWaitSec 5 -Recreate -DetachStartupTimeoutSec 0 2>&1
        $rc = $LASTEXITCODE
        $text = $out -join "`n"
        $rc | Should -Be 4
        $text | Should -Match 'do NOT relaunch'
        $text | Should -Match 'PID \d+ still running but wrote no START line'
        # Exit 4 means the child may STILL be running, and here it really is:
        # the same detached child eventually writes its own handshake and the
        # refuse-path OUTCOME — the caller was told to wait, not to relaunch.
        $deadline = (Get-Date).AddSeconds(20)
        while ((Get-Date) -lt $deadline) {
            if ((Read-LenientRaw -Path $log) -match 'OUTCOME ') { break }
            Start-Sleep -Milliseconds 250
        }
        (Read-LenientRaw -Path $log) | Should -Match 'OUTCOME '
    }

    It 'the handshake read matches only bytes appended after the offset (unit, fixed pid — re-review round 4)' {
        # Deterministic on any machine: no child, no pid lottery, no band
        # coverage question. A stale `START pid 4242` line sits ENTIRELY
        # before the offset; this is the pin that carries the bloquant-1
        # guard on every run, whatever pid space the host draws from
        # (Windows pids exceed 65535 — measured 69440…86348 on ai-01).
        $watch = Join-Path $script:DetachDir 'watch-unit-offset.log'
        Remove-Item -LiteralPath $watch -Force -ErrorAction SilentlyContinue
        '[2026-10-05 00:00:00] START pid 4242 — drained restart begins (reason: old run)' |
            Set-Content -LiteralPath $watch
        $offset = (Get-Item -LiteralPath $watch).Length
        # Nothing appended after the offset: the addition is empty — the
        # stale line naming the SAME pid is invisible. A whole-file read
        # (mutation M-C1) reddens HERE, every run, not by pid luck.
        (Get-WatchLogAddition -WatchLogPath $watch -OffsetBytes $offset) | Should -Be ''
        # Positive control: a line appended AFTER the offset IS the signal —
        # even when it names the same pid as the stale one.
        Add-Content -LiteralPath $watch -Value '[2026-10-06 00:00:00] START pid 4242 — drained restart begins (reason: this run)'
        $added = Get-WatchLogAddition -WatchLogPath $watch -OffsetBytes $offset
        $added | Should -Match 'START pid 4242'
        $added | Should -Not -Match 'reason: old run'
        # Documented truncation branch: a file SHORTER than the offset
        # (replaced/truncated watch log) is read from 0 — toward the signal.
        (Get-WatchLogAddition -WatchLogPath $watch -OffsetBytes ($offset + 4096)) | Should -Match 'reason: old run'
        # A missing file is '' — a pure read, never a throw.
        (Get-WatchLogAddition -WatchLogPath (Join-Path $script:DetachDir 'watch-no-such-file.log') -OffsetBytes 0) | Should -Be ''
        Remove-Item -LiteralPath $watch -Force -ErrorAction SilentlyContinue
    }

    It 'the offset is taken before the launch and every handshake read is offset-bounded (AST, bloquant 1)' {
        # Structural pin of Start-DrainDetached: whatever pid the host draws,
        # the SOURCE guarantees (a) $baseline is assigned BEFORE Start-Process
        # — the whole fix rests on the offset predating the child's first
        # possible byte; an offset taken after the launch reintroduces the
        # stale-line window (mutation M-D2 reddens here); (b) both handshake
        # reads (loop + post-loop re-check) go through Get-WatchLogAddition
        # with -OffsetBytes $baseline; (c) the watch log is never read whole.
        $tokens = $null; $errors = $null
        $ast = [System.Management.Automation.Language.Parser]::ParseFile($script:DrainScript, [ref]$tokens, [ref]$errors)
        $fn = @($ast.FindAll({ param($n)
                    $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq 'Start-DrainDetached'
                }, $true))
        $fn.Count | Should -Be 1   # a filter matching nothing would prove nothing
        $text = $fn[0].Extent.Text
        # (a) ordering, by Extent position — drift-proof against line moves.
        $baselinePos = $text.IndexOf('$baseline')
        $launchPos = $text.IndexOf('Start-Process -FilePath')
        $baselinePos | Should -BeGreaterOrEqual 0
        $launchPos | Should -BeGreaterOrEqual 0
        $baselinePos | Should -BeLessThan $launchPos
        # (b) both reads are offset-bounded through the helper — no inline
        # re-implementation can slip in beside them.
        ([regex]::Matches($text, [regex]::Escape('Get-WatchLogAddition -WatchLogPath $WatchLogPath -OffsetBytes $baseline'))).Count | Should -Be 2
        # (c) no whole-file read of the WATCH log. Line-level conjunction: a
        # line reads the watch log AND uses Get-Content/ReadAll* — the
        # capture tails on $errPath/$outPath legitimately use Get-Content
        # and stay invisible to this guard.
        foreach ($line in ($text -split '\r?\n')) {
            if ($line -match 'Get-Content|ReadAll(Text|Lines|Bytes)') {
                $line | Should -Not -Match '\$WatchLogPath\b'
            }
        }
        # Positive controls — each primitive must be able to fire.
        $good = '$baseline = 1' + "`n" + 'Start-Process -FilePath x'
        $bad = 'Start-Process -FilePath x' + "`n" + '$baseline = 1'
        ($good.IndexOf('$baseline') -lt $good.IndexOf('Start-Process -FilePath')) | Should -BeTrue
        ($bad.IndexOf('$baseline') -lt $bad.IndexOf('Start-Process -FilePath')) | Should -BeFalse
        ([regex]::Matches('one Get-WatchLogAddition -WatchLogPath $WatchLogPath -OffsetBytes $baseline call', [regex]::Escape('Get-WatchLogAddition -WatchLogPath $WatchLogPath -OffsetBytes $baseline'))).Count | Should -Be 1
        'Get-Content -LiteralPath $WatchLogPath -Raw' | Should -Match 'Get-Content|ReadAll(Text|Lines|Bytes)'
        'Get-Content -LiteralPath $WatchLogPath -Raw' | Should -Match '\$WatchLogPath\b'
    }

    It 'an OLD START line naming the child pid cannot fake life (re-review, bloquant 1)' {
        # drain.log is never rotated and gains a START line per launch, and
        # Windows reuses pids: with a whole-file scan, an old line naming the
        # CURRENT child's pid reports a binding-death child as alive. The fix
        # reads only bytes appended after the launch. The pin needs the old
        # line to carry exactly the child's pid — unknowable before launch
        # and not derivable after — so pre-fill a pid BAND with stale lines.
        # The band's ceiling is DERIVED FROM THE HOST, not fixed: a constant
        # 4..65535 left ai-01 permanently Inconclusive because Windows draws
        # children from free slots in the live range AND new high slots
        # (measured children at 69440…86348 on ai-01, 31716 on po-2026 —
        # both at or below their host's max-in-use). Covering the host's
        # highest pid in use plus headroom for the slots the launch will
        # allocate names the child on any machine. The Inconclusive stays as
        # an honest fallback for the residual case, never a false verdict —
        # while the unit pin (offset read, fixed pid) and the AST pin (offset
        # before launch) carry the guarantee on every run regardless. The
        # child dies at binding; its only trace is the binding error in stderr.
        $watch = Join-Path $script:DetachDir 'watch-collide.log'
        $hostCeiling = [int]((Get-Process -ErrorAction SilentlyContinue |
                Measure-Object -Property Id -Maximum).Maximum) + 65536
        # Cost bound: never build an absurd band if a host reports a huge pid.
        if ($hostCeiling -gt 1048576) { $hostCeiling = 1048576 }
        $band = for ($n = 4; $n -le $hostCeiling; $n++) {
            "[2026-10-05 00:00:00] START pid $n — drained restart begins (reason: old run)"
        }
        Set-Content -LiteralPath $watch -Value $band
        $argStr = New-DetachArgumentString -Fixture (Join-Path $script:DetachDir 'child-bindfail.ps1') `
            -ExtraArgs @('-MustBeInt', 'not an int', '-WatchLog', $watch)
        $r = Start-DrainDetached -ArgumentString $argStr -ClaudishHomeDir $script:DetachDir -WatchLogPath $watch -TimeoutSec 25
        # Coverage, not a lottery: a child outside the derived band would make
        # this e2e prove nothing — visible Inconclusive, never a false red or
        # green. With the host-derived ceiling this is the rare residual case.
        if ($r.ChildPid -lt 4 -or $r.ChildPid -gt $hostCeiling) {
            Remove-Item -LiteralPath $watch -Force -ErrorAction SilentlyContinue
            Set-ItResult -Inconclusive -Because ("child pid {0} fell outside the host-derived 4..{1} band — the unit and AST pins carry the guard" -f $r.ChildPid, $hostCeiling)
        }
        # With the offset-bounded read, the stale space is invisible and the
        # verdict is exited — never a falsified alive.
        $r.Ok | Should -BeFalse
        $r.Status | Should -Be 'exited'
        ($r.StderrTail -join "`n") | Should -Match 'ParameterArgumentTransformationError'
        Remove-Item -LiteralPath $watch -Force -ErrorAction SilentlyContinue
    }

    It 'a backslash run before an embedded quote round-trips exactly (re-review B3 residue)' {
        # The two-pass escape double-escaped `\"` (`a\\"b` became garbage or
        # a binding death): the one-pass rule must carry mixed
        # backslash+quote values through a REAL 5.1 child byte-for-byte.
        $watch = Join-Path $script:DetachDir 'watch-b3c.log'
        $reasonVal = 'a\\"b "still quoted"'      # 2-backslash run + quote, then a bare quote pair
        $argStr = New-DetachArgumentString -Fixture (Join-Path $script:DetachDir 'child-dump-params.ps1') `
            -ExtraArgs @('-Reason', $reasonVal, '-EnvFile', 'D:\claudish shadow\.env', '-WatchLog', $watch)
        $r = Start-DrainDetached -ArgumentString $argStr -ClaudishHomeDir $script:DetachDir -WatchLogPath $watch -TimeoutSec 25
        $r.Ok | Should -BeTrue
        # #428 — this is the pin that reddened 1 full run in N: it read the
        # watch log straight after Start-DrainDetached returned, so a fast run
        # observed only the handshake line. Poll for the dump append instead.
        $raw = Wait-WatchLogMatch -Path $watch -Pattern 'reason='
        $raw | Should -Match ('reason=\[{0}\]' -f [regex]::Escape($reasonVal))
        $raw | Should -Match ([regex]::Escape('env=[D:\claudish shadow\.env]'))
    }

    It 'old drain-detach captures are pruned, fresh ones kept (review retention)' {
        $retHome = Join-Path $script:DetachDir 'retention'
        New-Item -ItemType Directory -Path $retHome -Force | Out-Null
        $oldOut = Join-Path $retHome 'drain-detach-20200101-000000-1.out.log'
        $oldErr = Join-Path $retHome 'drain-detach-20200101-000000-1.err.log'
        'x' | Set-Content -LiteralPath $oldOut
        'x' | Set-Content -LiteralPath $oldErr
        (Get-Item -LiteralPath $oldOut).LastWriteTime = (Get-Date).AddDays(-10)
        (Get-Item -LiteralPath $oldErr).LastWriteTime = (Get-Date).AddDays(-10)
        $watch = Join-Path $script:DetachDir 'watch-retention.log'
        $argStr = New-DetachArgumentString -Fixture (Join-Path $script:DetachDir 'child-ok.ps1') `
            -ExtraArgs @('-SpacedValue', 'v', '-WatchLog', $watch)
        $r = Start-DrainDetached -ArgumentString $argStr -ClaudishHomeDir $retHome -WatchLogPath $watch -TimeoutSec 25
        $r.Ok | Should -BeTrue
        Test-Path -LiteralPath $oldOut | Should -BeFalse
        Test-Path -LiteralPath $oldErr | Should -BeFalse
        (Get-ChildItem -LiteralPath $retHome -Filter 'drain-detach-*.out.log' | Measure-Object).Count | Should -BeGreaterOrEqual 1
    }

    It 'an immediately-exiting child returns not-Ok with its stderr tail (AC1b/AC3c)' {
        $watch = Join-Path $script:DetachDir 'watch-exit.log'
        $argStr = New-DetachArgumentString -Fixture (Join-Path $script:DetachDir 'child-exit7.ps1') `
            -ExtraArgs @('-WatchLog', $watch)
        $r = Start-DrainDetached -ArgumentString $argStr -ClaudishHomeDir $script:DetachDir -WatchLogPath $watch -TimeoutSec 25
        $r.Ok | Should -BeFalse
        $r.Status | Should -Be 'exited'
        $r.ExitCode | Should -Be 7
        ($r.StderrTail -join "`n") | Should -Match 'detach-child-boom'
        Test-Path -LiteralPath $r.StderrPath | Should -BeTrue
        # The child never wrote its line — the watch log must stay absent.
        Test-Path -LiteralPath $watch | Should -BeFalse
    }

    It 'a parameter-binding failure leaves its error in the stderr file (AC2)' {
        $watch = Join-Path $script:DetachDir 'watch-bind.log'
        $argStr = New-DetachArgumentString -Fixture (Join-Path $script:DetachDir 'child-bindfail.ps1') `
            -ExtraArgs @('-MustBeInt', 'not an int', '-WatchLog', $watch)
        $r = Start-DrainDetached -ArgumentString $argStr -ClaudishHomeDir $script:DetachDir -WatchLogPath $watch -TimeoutSec 25
        $r.Ok | Should -BeFalse
        # Binding dies BEFORE the script body: no watch-log line ever.
        Test-Path -LiteralPath $watch | Should -BeFalse
        # Locale-proof pin: the message text is localized (this machine's 5.1
        # says «Impossible de convertir…», not "Cannot convert") but the
        # FullyQualifiedErrorId is stable — it must appear in the evidence
        # file for the AC2 case to be tellable apart from a silent death.
        ($r.StderrTail -join "`n") | Should -Match 'ParameterArgumentTransformationError'
        Test-Path -LiteralPath $r.StderrPath | Should -BeTrue
    }

    It 'forwarded arguments are complete and the join quotes every element (AC1)' {
        $parts = Get-DrainDetachForwardedArguments -ScriptPath 'C:\some where\claudish-drain.ps1' `
            -Reason 'why not' -ContainerName 'claudish-proxy' -ProxyUrl 'http://localhost:3000' `
            -MaxWaitSec 600 -LogPath 'C:\logs with space\drain.log' -ClaudishHome 'C:\home dir' `
            -EnvFile 'D:\env dir\hub.env' -Recreate -RemoveCreatedTwins
        $parts[-1] | Should -Be '-RemoveCreatedTwins'
        $parts | Should -Not -Contain '-Detach'   # no recursion: the child is a plain drain run
        $joined = Join-DrainDetachArguments $parts
        # Every element — names AND values — carries its own quotes: the 5.1
        # -ArgumentList join adds none, so ours must be visible per element.
        foreach ($p in $parts) {
            $joined | Should -Match ('"' + [regex]::Escape($p) + '"')
        }
    }

    It 'zero-actuator: the detach functions AND entry branch launch no docker/Restart/Stop of their own (AC5 + review)' {
        $tokens = $null; $errors = $null
        $ast = [System.Management.Automation.Language.Parser]::ParseFile($script:DrainScript, [ref]$tokens, [ref]$errors)
        $names = @('Join-DrainDetachArguments', 'Start-DrainDetached', 'Get-DrainDetachForwardedArguments', 'Get-WatchLogAddition')
        $bodies = @($ast.FindAll({ param($n)
                $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $names -contains $n.Name
            }, $true))
        # A filter that matched nothing would prove nothing: all four must be found.
        $bodies.Count | Should -Be 4
        # Review of #338: \bdocker\b, not just docker stop|restart|kill — AC5
        # says NO container-engine call at all, of any verb.
        $forbidden = 'Restart-\w|Stop-\w|\bdocker\b|-Verb\s+RunAs'
        foreach ($b in $bodies) {
            $b.Extent.Text | Should -Not -Match $forbidden
        }
        # The operator-facing if ($Detach) branch too (review: the guard
        # covered only the functions, never the entry block). The branch is
        # delimited by markers; a missing marker fails the test rather than
        # silently scanning nothing.
        function Get-MarkedSliceText {
            # Same extraction the assertion uses, factored out so the
            # positive control exercises the EXTRACTION, not just the regex.
            param([string]$Text, [string]$BeginMarker, [string]$EndMarker)
            $b = $Text.IndexOf($BeginMarker)
            $e = $Text.IndexOf($EndMarker)
            if ($b -lt 0 -or $e -le $b) { return $null }
            return $Text.Substring($b, $e - $b)
        }
        $raw = [System.IO.File]::ReadAllText($script:DrainScript)
        $slice = Get-MarkedSliceText -Text $raw -BeginMarker '# <drain-detach-entry>' -EndMarker '# </drain-detach-entry>'
        $slice | Should -Not -BeNullOrEmpty   # markers missing -> guard scanned nothing
        $slice | Should -Not -Match $forbidden
        # Positive controls. The regex fires on actuators of every class —
        # and the EXTRACTION itself is proven by a doctored text: an actuator
        # INSIDE the markers must surface in the slice, one OUTSIDE must not
        # (the slice boundary is what the control checks).
        'function f { Stop-Service -Name x }' | Should -Match $forbidden
        'if ($Detach) { docker ps }' | Should -Match $forbidden
        $doctored = 'pre # <drain-detach-entry> harmless # </drain-detach-entry> post docker ps'
        $doctoredSlice = Get-MarkedSliceText -Text $doctored -BeginMarker '# <drain-detach-entry>' -EndMarker '# </drain-detach-entry>'
        $doctoredSlice | Should -Not -Match $forbidden                 # outside the slice -> invisible
        $doctored2 = 'pre # <drain-detach-entry> docker ps # </drain-detach-entry> post'
        (Get-MarkedSliceText -Text $doctored2 -BeginMarker '# <drain-detach-entry>' -EndMarker '# </drain-detach-entry>') | Should -Match $forbidden   # inside -> caught
    }
}

<#
    #925 — the quietest-moment phase never ran on the proactive path.

    The drain loop sets its relax target on the poll where waited reaches
    ObserveSec. When ObserveSec >= MaxWait (the watchdog's proactive call:
    MaxWait 300, ObserveSec default 300) that poll is the LAST one the loop
    condition allows — the fix (clamping ObserveSec to MaxWait/2, logged)
    lives in claudish-drain.ps1 right before the first stream probe.

    HOW THE STREAM STUB WORKS: the suite dot-sourced the drain script, so
    Get-ClaudishProxyHealth is a session function this Describe shadows
    for its lifetime (#1265: ONE reader, both counters from one body --
    before it, the stub shadowed Get-ClaudishActiveStreams). It is
    captured and restored in AfterAll — the REST of the suite relies on the
    real one returning $null against unroutable URLs, a leaked
    number-returning stub would break every "no signal" path.
    The stub pops values from a script-scoped series: first call = the
    pre-loop sample, then one per poll, then the decision->action probe;
    an exhausted series answers $null ("no signal"), which every consumer
    already handles. Each It re-arms its own series. The popped value is
    the stream count; the pending count is 0 (the old two-reader stub
    never served a pending count either).
#>
Describe 'Invoke-ClaudishDrainedRestart — observe clamp, the quietest phase gets a window (#925)' {
    BeforeAll {
        # #1265 — the loop now reads ONE function (Get-ClaudishProxyHealth:
        # one /health call, both counters from the same body), so this stub
        # shadows THAT one. The series is consumed exactly as before: one
        # value per read (initial, one per poll, the decision->action probe,
        # the post-restart probe).
        $script:OrigHealthProbe = (Get-Command Get-ClaudishProxyHealth).ScriptBlock
        $script:StreamSeries = @()
        function Get-ClaudishProxyHealth {
            param([string]$Url = $ProxyUrl)
            if ($script:StreamSeries.Count -gt 0) {
                $v = $script:StreamSeries[0]
                if ($script:StreamSeries.Count -gt 1) {
                    $script:StreamSeries = $script:StreamSeries[1..($script:StreamSeries.Count - 1)]
                } else {
                    $script:StreamSeries = @()
                }
                return [pscustomobject]@{ ActiveStreams = $v; PendingRequests = 0; Status = 'ok' }
            }
            return $null
        }
        function Reset-DrainFixture925 {
            Reset-DrainFixture
            [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'ps_out.txt'), "claudish-proxy running", (New-Object System.Text.ASCIIEncoding))
        }
    }
    AfterAll {
        Set-Item -Path Function:\Get-ClaudishProxyHealth -Value $script:OrigHealthProbe
    }

    It 'MaxWait == ObserveSec: the clamp fires, and the restart lands on the post-observe DIP, not at the cap (AC2)' {
        Reset-DrainFixture925
        # w0=6 initial; observe polls w1..w6 = 5,7,7,7,7,7 (seenMin 5, current 7);
        # clamped observe boundary 6 -> target 5 "quietest was 5"; adaptive w7..w9
        # = 8,8,3 -> the 3 is a moment at-or-below target -> break. Trailing 6s
        # feed the decision->action and post-verb probes (and the un-clamped
        # mutation path, which needs polls past w9 to reach ITS boundary at 12).
        $script:StreamSeries = @(6, 5, 7, 7, 7, 7, 7, 8, 8, 3, 6, 6, 6, 6, 6)

        $r = Invoke-ClaudishDrainedRestart -Reason 'pin-925-dip' -Url 'http://127.0.0.1:1' -MaxWait 12 -ObserveSec 12 -RelaxSec 4 -PollSec 1
        $r | Should -BeTrue
        $log = Get-DrainLogText
        # The clamp is LOUD: a silent retune is undebuggable from drain.log.
        $log | Should -Match 'clamping observe to 6s'
        # The zero-wait gave up at the CLAMPED boundary with the pre-dip minimum.
        $log | Should -Match 'no zero within 6s .*quietest was 5 stream'
        $log | Should -Not -Match 'quietest was 3'   # dip must be POST-boundary
        # The restart fired at the dip (3), not at the cap (6-8) — and not at
        # the un-clamped boundary either.
        $log | Should -Match 'restarting at 3 in flight \(quietest seen: 3\)'
        $log | Should -Not -Match 'restarting at [4-9] in flight'
        $log | Should -Match 'OUTCOME success'
    }

    It 'default ObserveSec 300 with a small MaxWait (the hang-path shape): clamped, restart never waits past MaxWait (AC3)' {
        Reset-DrainFixture925
        # Constant 7 with MaxWait 8: clamp 300->4, target 7 at w4, the very
        # next top-of-loop check fires at-or-below -> restart at waited=4.
        # Scaled proxy for the hang call (MaxWait 120, clamp -> 60): the
        # change can only make a bounded wait fire EARLIER at a chosen
        # moment; $MaxWait still gates the loop, so 120 stays 120-capped.
        $script:StreamSeries = @(7, 7, 7, 7, 7, 7, 7, 7, 7, 7)

        $r = Invoke-ClaudishDrainedRestart -Reason 'pin-925-hang-shape' -Url 'http://127.0.0.1:1' -MaxWait 8 -ObserveSec 300 -RelaxSec 4 -PollSec 1
        $r | Should -BeTrue
        $log = Get-DrainLogText
        $log | Should -Match 'clamping observe to 4s'
        $log | Should -Match 'no zero within 4s .*quietest was 7 stream'
        if ($log -match 'waited (\d+)s, restarting at') {
            [int]$Matches[1] | Should -BeLessOrEqual 8   # never past MaxWait
        } else {
            throw "no 'waited Ns, restarting at' line found in drain.log — timing pin cannot assert"
        }
        $log | Should -Match 'OUTCOME success'
    }

    It 'control: ObserveSec < MaxWait is untouched — no clamp line, boundary at the passed value (surgical fix)' {
        Reset-DrainFixture925
        # The default call shape (600/300) and any sane caller keep their
        # observe boundary verbatim; only the degenerate >= shape clamps.
        $script:StreamSeries = @(6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6)

        $r = Invoke-ClaudishDrainedRestart -Reason 'pin-925-control' -Url 'http://127.0.0.1:1' -MaxWait 12 -ObserveSec 6 -RelaxSec 4 -PollSec 1
        $r | Should -BeTrue
        $log = Get-DrainLogText
        $log | Should -Not -Match 'clamping observe'
        $log | Should -Match 'no zero within 6s .*quietest was 6 stream'
        # Current == quietest is a legal at-or-below moment: fires at the boundary.
        $log | Should -Match 'restarting at 6 in flight'
        $log | Should -Match 'OUTCOME success'
    }
}

<#
    #1291 - the elective restart cut 134 streams on a healthy hub.

    The drain's give-up rule ("restart at or below the quietest moment seen,
    whatever that number is") is right for a hang - the proxy is serving
    nobody - and wrong for the watchdog's proactive restart, which is
    elective. -MaxCut caps what such a restart may cut; above it the drain
    DEFERS: no docker call, one DEFERRED line, one OUTCOME, the detail in
    $script:DrainDeferral. MaxCut 0 (the default) is the kill switch and the
    pre-#1291 behaviour for every caller that does not pass it.

    STUB: same shape as #925, but a series item may be an object carrying
    both counters (#1262: a client awaiting its first byte is a client the
    restart cuts).
#>
Describe 'Invoke-ClaudishDrainedRestart - an elective restart defers above its cap (#1291)' {
    BeforeAll {
        $script:OrigHealthProbe1291 = (Get-Command Get-ClaudishProxyHealth).ScriptBlock
        $script:HealthSeries = @()
        function Get-ClaudishProxyHealth {
            param([string]$Url = $ProxyUrl)
            # #1321 CR: a series whose first item is this string makes the read
            # itself throw - an exception before the decision instant.
            if ($script:HealthSeries.Count -gt 0 -and $script:HealthSeries[0] -is [string]) {
                throw [System.InvalidOperationException]::new('probe exploded')
            }
            if ($script:HealthSeries.Count -gt 0) {
                $v = $script:HealthSeries[0]
                if ($script:HealthSeries.Count -gt 1) {
                    $script:HealthSeries = $script:HealthSeries[1..($script:HealthSeries.Count - 1)]
                } else {
                    $script:HealthSeries = @()
                }
                if ($v -is [int]) {
                    return [pscustomobject]@{ ActiveStreams = $v; PendingRequests = 0; Status = 'ok' }
                }
                return [pscustomobject]@{ ActiveStreams = [int]$v.A; PendingRequests = [int]$v.P; Status = 'ok' }
            }
            return $null
        }
        function Reset-DrainFixture1291 {
            Reset-DrainFixture
            [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'ps_out.txt'), "claudish-proxy running", (New-Object System.Text.ASCIIEncoding))
            $script:HealthSeries = @()
            # #1295 - a probe home without base-url.txt, so the seat's real door
            # list never steers the order: one stub value is one read.
            $script:ProbeHome1291 = Join-Path $script:ShimDir 'probe-home-1291'
            $null = New-Item -ItemType Directory -Force -Path $script:ProbeHome1291
        }
        # 12 streams, constant. Observe 4s of a 6s budget: the give-up rule
        # fires at waited=4 and the next poll is at-or-below -> decision at 4s.
        function Set-Series1291Twelve { $script:HealthSeries = @(12, 12, 12, 12, 12, 12, 12, 12) }
    }
    AfterAll {
        Set-Item -Path Function:\Get-ClaudishProxyHealth -Value $script:OrigHealthProbe1291
    }

    It 'quietest above the cap: no docker call, one DEFERRED line, one OUTCOME, the detail named (pin 1)' {
        Reset-DrainFixture1291
        Set-Series1291Twelve

        $r = Invoke-ClaudishDrainedRestart -Reason 'pin-1291-above' -ProbeClaudishHome $script:ProbeHome1291 -Url 'http://127.0.0.1:1' -MaxWait 6 -ObserveSec 4 -RelaxSec 4 -PollSec 1 -MaxCut 10
        $r | Should -BeFalse
        Get-CallsText | Should -Not -Match '(?m)^(?!port )\S'   # reads only (#1295 added `docker port` per drain)   # nothing docker-shaped happened at all
        $log = Get-DrainLogText
        ([regex]::Matches($log, 'RESTART DEFERRED')).Count | Should -Be 1
        ([regex]::Matches($log, 'OUTCOME')).Count | Should -Be 1
        $log | Should -Match 'RESTART DEFERRED \(pin-1291-above\): waited 4s, 12 stream\(s\) in flight - above the cap of 10'
        $log | Should -Match 'nothing restarted \(quietest seen: 12\)'
        $log | Should -Match 'OUTCOME deferred \(pin-1291-above: would cut 12 client\(s\), cap 10 - nothing restarted\)'
        $log | Should -Not -Match 'restarting at'
        $log | Should -Not -Match 'decision->action'
        $log | Should -Not -Match 'FREEZE'
        $script:DrainDeferral.NoSignal | Should -BeFalse
        $script:DrainDeferral.Streams | Should -Be 12
        $script:DrainDeferral.Pending | Should -Be 0
        $script:DrainDeferral.Quietest | Should -Be 12
        $script:DrainDeferral.Cap | Should -Be 10
        $script:DrainDeferral.Waited | Should -Be 4
        # #1321: nothing was cut, so the count the watchdog journals stays unset
        $script:DrainCutClients | Should -BeNullOrEmpty
        # #1321 (CR): nothing restarted, so the success flag the watchdog keys
        # "performed" on is not set
        $script:DrainPerformed | Should -BeFalse
    }

    It 'quietest AT the cap: the path of today, the restart fires (pin 2)' {
        Reset-DrainFixture1291
        Set-Series1291Twelve

        $r = Invoke-ClaudishDrainedRestart -Reason 'pin-1291-at-cap' -ProbeClaudishHome $script:ProbeHome1291 -Url 'http://127.0.0.1:1' -MaxWait 6 -ObserveSec 4 -RelaxSec 4 -PollSec 1 -MaxCut 12
        $r | Should -BeTrue
        Get-CallsText | Should -Match '(?m)^restart -t 120 claudish-proxy'
        $log = Get-DrainLogText
        $log | Should -Not -Match 'DEFERRED'
        $log | Should -Match 'restarting at 12 in flight'
        $log | Should -Match 'OUTCOME success'
        $script:DrainDeferral | Should -BeNullOrEmpty
        # #1321: the count is taken at the DECISION INSTANT (12 here), for the
        # watchdog's journal - never at the restart, by which time it may differ
        $script:DrainCutClients | Should -Be 12
        # #1321 (CR): the restart happened - the one state the watchdog journals
        # as "performed"
        $script:DrainPerformed | Should -BeTrue
        # ... and the record is the drain's own terminal line, kept whole.
        $m = [regex]::Match($log, '(?m)^.*OUTCOME (\w+) \((.*)\)\s*$')
        $m.Success | Should -BeTrue
        $script:DrainOutcome | Should -Be ("{0}: {1}" -f $m.Groups[1].Value, $m.Groups[2].Value)
    }

    It 'a client awaiting its first byte is a client the restart would cut: streams under the cap, total above it -> deferred (#1262 carried over)' {
        Reset-DrainFixture1291
        $script:HealthSeries = @(1..8 | ForEach-Object { [pscustomobject]@{ A = 3; P = 8 } })

        $r = Invoke-ClaudishDrainedRestart -Reason 'pin-1291-pending' -ProbeClaudishHome $script:ProbeHome1291 -Url 'http://127.0.0.1:1' -MaxWait 6 -ObserveSec 4 -RelaxSec 4 -PollSec 1 -MaxCut 10
        $r | Should -BeFalse
        Get-CallsText | Should -Not -Match '(?m)^(?!port )\S'   # reads only (#1295 added `docker port` per drain)
        $log = Get-DrainLogText
        $log | Should -Match 'RESTART DEFERRED \(pin-1291-pending\): waited 4s, 3 stream\(s\) \+ 8 client\(s\) awaiting their first byte in flight - above the cap of 10'
        $log | Should -Match 'OUTCOME deferred \(pin-1291-pending: would cut 11 client\(s\), cap 10 - nothing restarted\)'
        $script:DrainDeferral.Streams | Should -Be 3
        $script:DrainDeferral.Pending | Should -Be 8
    }

    It 'the cap reads the DECISION INSTANT, not the quietest sample: a relaxed target above the cap defers' {
        Reset-DrainFixture1291
        # w0=6 initial; w1=2 (the quietest sample), w2..w6=6. Target 2 at w4,
        # relaxed once per poll (RelaxSec 1): never reached inside the 6s
        # budget -> decision at 6 in flight, quietest seen 2.
        $script:HealthSeries = @(6, 2, 6, 6, 6, 6, 6, 6)

        $r = Invoke-ClaudishDrainedRestart -Reason 'pin-1291-decision-instant' -ProbeClaudishHome $script:ProbeHome1291 -Url 'http://127.0.0.1:1' -MaxWait 6 -ObserveSec 4 -RelaxSec 1 -PollSec 1 -MaxCut 5
        $r | Should -BeFalse
        Get-CallsText | Should -Not -Match '(?m)^(?!port )\S'   # reads only (#1295 added `docker port` per drain)
        $log = Get-DrainLogText
        $log | Should -Match 'waited 6s, 6 stream\(s\) in flight - above the cap of 5'
        $log | Should -Match 'quietest seen: 2'
        $script:DrainDeferral.Quietest | Should -Be 2
        $script:DrainDeferral.Streams | Should -Be 6
    }

    It 'kill switch: MaxCut 0 is the behaviour before #1291 - the same 12 streams restart (pin 4)' {
        Reset-DrainFixture1291
        Set-Series1291Twelve

        $r = Invoke-ClaudishDrainedRestart -Reason 'pin-1291-kill-switch' -ProbeClaudishHome $script:ProbeHome1291 -Url 'http://127.0.0.1:1' -MaxWait 6 -ObserveSec 4 -RelaxSec 4 -PollSec 1 -MaxCut 0
        $r | Should -BeTrue
        Get-CallsText | Should -Match '(?m)^restart -t 120 claudish-proxy'
        $log = Get-DrainLogText
        $log | Should -Not -Match 'DEFERRED'
        $log | Should -Match 'restarting at 12 in flight'
        $script:DrainDeferral | Should -BeNullOrEmpty
    }

    It 'no -MaxCut at all (every other caller, the hang path included): no cap' {
        Reset-DrainFixture1291
        Set-Series1291Twelve

        $r = Invoke-ClaudishDrainedRestart -Reason 'pin-1291-uncapped' -ProbeClaudishHome $script:ProbeHome1291 -Url 'http://127.0.0.1:1' -MaxWait 6 -ObserveSec 4 -RelaxSec 4 -PollSec 1
        $r | Should -BeTrue
        (Get-DrainLogText) | Should -Not -Match 'DEFERRED'
        Get-CallsText | Should -Match '(?m)^restart -t 120 claudish-proxy'
    }

    It 'no /health signal at the first read: capped defers, uncapped still restarts without drain' {
        Reset-DrainFixture1291

        $r = Invoke-ClaudishDrainedRestart -Reason 'pin-1291-nosignal-capped' -ProbeClaudishHome $script:ProbeHome1291 -Url 'http://127.0.0.1:1' -MaxWait 6 -ObserveSec 4 -PollSec 1 -MaxCut 10
        $r | Should -BeFalse
        Get-CallsText | Should -Not -Match '(?m)^(?!port )\S'   # reads only (#1295 added `docker port` per drain)
        $log = Get-DrainLogText
        $log | Should -Match 'RESTART DEFERRED \(pin-1291-nosignal-capped\): no activeStreams signal'
        $log | Should -Match 'cap 10, #1291\) - nothing restarted'
        $script:DrainDeferral.NoSignal | Should -BeTrue
        $script:DrainDeferral.Cap | Should -Be 10

        Reset-DrainFixture1291
        $r2 = Invoke-ClaudishDrainedRestart -Reason 'pin-1291-nosignal-uncapped' -ProbeClaudishHome $script:ProbeHome1291 -Url 'http://127.0.0.1:1' -MaxWait 6 -ObserveSec 4 -PollSec 1
        $r2 | Should -BeTrue
        (Get-DrainLogText) | Should -Match 'restarting without drain'
        Get-CallsText | Should -Match '(?m)^restart -t 120 claudish-proxy'
    }

    It 'signal lost mid-drain: capped defers and nothing is restarted' {
        Reset-DrainFixture1291
        $script:HealthSeries = @(12, 12, 12)

        $r = Invoke-ClaudishDrainedRestart -Reason 'pin-1291-lost-capped' -ProbeClaudishHome $script:ProbeHome1291 -Url 'http://127.0.0.1:1' -MaxWait 6 -ObserveSec 4 -PollSec 1 -MaxCut 10
        $r | Should -BeFalse
        Get-CallsText | Should -Not -Match '(?m)^(?!port )\S'   # reads only (#1295 added `docker port` per drain)
        $log = Get-DrainLogText
        $log | Should -Match 'RESTART DEFERRED \(pin-1291-lost-capped\): lost the activeStreams signal after 3s'
        $script:DrainDeferral.NoSignal | Should -BeTrue
        $script:DrainDeferral.Quietest | Should -Be 12
    }

    It 'a deferral never outlives its call: the wrapper clears the marker on entry' {
        Reset-DrainFixture1291
        Set-Series1291Twelve
        $script:DrainDeferral = 'stale - a previous call'

        $r = Invoke-ClaudishDrainedRestart -Reason 'pin-1291-stale' -ProbeClaudishHome $script:ProbeHome1291 -Url 'http://127.0.0.1:1' -MaxWait 6 -ObserveSec 4 -RelaxSec 4 -PollSec 1 -MaxCut 12
        $r | Should -BeTrue
        $script:DrainDeferral | Should -BeNullOrEmpty
    }

    It 'a restart the CLI refuses: no deferral, the success flag stays unset, and the terminal line names the cause (#1321 CR)' {
        # The coordinator's probe of the #1332 first head: `docker restart` exit
        # 1 on a plain restart. The watchdog used to journal this "performed" -
        # its branch was keyed on "no deferral" alone.
        Reset-DrainFixture1291
        Set-Series1291Twelve
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'restart_exit.txt'), "1", (New-Object System.Text.ASCIIEncoding))
        $script:DrainPerformed = 'stale - a previous call'
        $script:DrainOutcome = 'stale - a previous call'

        $r = Invoke-ClaudishDrainedRestart -Reason 'pin-1321-refused' -ProbeClaudishHome $script:ProbeHome1291 -Url 'http://127.0.0.1:1' -MaxWait 6 -ObserveSec 4 -RelaxSec 4 -PollSec 1 -MaxCut 12
        $r | Should -BeFalse
        Get-CallsText | Should -Match '(?m)^restart -t 120 claudish-proxy'
        $log = Get-DrainLogText
        ([regex]::Matches($log, 'OUTCOME')).Count | Should -Be 1
        $log | Should -Match 'OUTCOME failed \(pin-1321-refused'
        # Not a deferral: the decision WAS taken, the gesture is what failed.
        $script:DrainDeferral | Should -BeNullOrEmpty
        # The count is still the decision instant's - the watchdog must not read
        # it as a clean restart that never took place.
        $script:DrainCutClients | Should -Be 12
        # #1321 (CR): cleared on entry, never set by a failed run.
        $script:DrainPerformed | Should -BeFalse
        # ... and the cause is the drain's own terminal line, kept whole.
        $m = [regex]::Match($log, '(?m)^.*OUTCOME (\w+) \((.*)\)\s*$')
        $m.Success | Should -BeTrue
        $m.Groups[1].Value | Should -Be 'failed'
        $script:DrainOutcome | Should -Be ("{0}: {1}" -f $m.Groups[1].Value, $m.Groups[2].Value)
        $script:DrainOutcome | Should -Match 'docker restart exit 1'
    }

    It 'the shape the review measured: no /health signal, cap off, the CLI refuses - failed with its cause, no count, no deferral (#1321 CR)' {
        Reset-DrainFixture1291
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'restart_exit.txt'), "1", (New-Object System.Text.ASCIIEncoding))

        $r = Invoke-ClaudishDrainedRestart -Reason 'pin-1321-probe' -ProbeClaudishHome $script:ProbeHome1291 -Url 'http://127.0.0.1:1' -MaxWait 6 -ObserveSec 4 -PollSec 1
        $r | Should -BeFalse
        Get-CallsText | Should -Match '(?m)^restart -t 120 claudish-proxy'
        (Get-DrainLogText) | Should -Match 'OUTCOME failed \(pin-1321-probe: docker restart exit 1\)'
        # The review's own readings: deferral=NULL, cutClients=NULL. On the
        # first head the watchdog turned exactly this state into "performed ...
        # clients_cut=unknown (no /health signal)".
        $script:DrainDeferral | Should -BeNullOrEmpty
        $script:DrainCutClients | Should -BeNullOrEmpty
        $script:DrainPerformed | Should -BeFalse
        $script:DrainOutcome | Should -Be 'failed: pin-1321-probe: docker restart exit 1'
    }

    It 'an exception before the decision instant: failed by name, the success flag unset, no count (#1321 CR)' {
        Reset-DrainFixture1291
        $script:HealthSeries = @('throw')

        $r = Invoke-ClaudishDrainedRestart -Reason 'pin-1321-explodes' -ProbeClaudishHome $script:ProbeHome1291 -Url 'http://127.0.0.1:1' -MaxWait 6 -ObserveSec 4 -PollSec 1
        $r | Should -BeFalse
        Get-CallsText | Should -Not -Match '(?m)^restart'
        $log = Get-DrainLogText
        ([regex]::Matches($log, 'OUTCOME')).Count | Should -Be 1
        $log | Should -Match 'OUTCOME exception \(pin-1321-explodes: InvalidOperationException\)'
        $script:DrainDeferral | Should -BeNullOrEmpty
        $script:DrainCutClients | Should -BeNullOrEmpty
        $script:DrainPerformed | Should -BeFalse
        $script:DrainOutcome | Should -Be 'exception: pin-1321-explodes: InvalidOperationException'
    }

    It 'the three caller-facing states are cleared on EVERY entry, so no caller reads a previous run (#1321 CR)' {
        Reset-DrainFixture1291
        Set-Series1291Twelve
        $script:DrainPerformed = $true
        $script:DrainOutcome = 'success: stale'
        $script:DrainCutClients = 99

        $r = Invoke-ClaudishDrainedRestart -Reason 'pin-1321-stale2' -ProbeClaudishHome $script:ProbeHome1291 -Url 'http://127.0.0.1:1' -MaxWait 6 -ObserveSec 4 -RelaxSec 4 -PollSec 1 -MaxCut 10
        $r | Should -BeFalse
        $script:DrainPerformed | Should -BeFalse
        $script:DrainCutClients | Should -BeNullOrEmpty
        # A deferral writes a terminal line too: the cause follows the run.
        $script:DrainOutcome | Should -Match '^deferred: pin-1321-stale2'
    }
}

Describe 'Invoke-ClaudishDrainedRestart - the wait is bounded by WALL time, not by a poll count (#1310 point 2)' {
    BeforeAll {
        $script:OrigHealthProbe1310 = (Get-Command Get-ClaudishProxyHealth).ScriptBlock
        $script:ProbeCalls1310 = 0
        function Get-ClaudishProxyHealth {
            param([string]$Url = $ProxyUrl)
            # #1310 point 2 - a SLOW door. On a real seat a blackholed door
            # costs up to 5 s per read (measured on po-2023: two blackholed
            # doors = 10 068 ms per read). Here every read costs 2 s, so the
            # poll count UNDER-counts the wall time: the old loop runs
            # MaxWait/PollSec polls whatever each read costs.
            $script:ProbeCalls1310++
            Start-Sleep -Milliseconds 2000
            # The count GROWS, so the quietest-moment target is never reached
            # and the wait can only end on the budget or on the clock.
            $v = 11 + $script:ProbeCalls1310
            return [pscustomobject]@{ ActiveStreams = $v; PendingRequests = 0; Status = 'ok' }
        }
        function Reset-DrainFixture1310 {
            Reset-DrainFixture
            [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'ps_out.txt'), "claudish-proxy running", (New-Object System.Text.ASCIIEncoding))
            $script:ProbeCalls1310 = 0
            # A probe home without base-url.txt (#1295): the seat's real door
            # list never steers the order, one stub value is one read.
            $script:ProbeHome1310 = Join-Path $script:ShimDir 'probe-home-1310'
            $null = New-Item -ItemType Directory -Force -Path $script:ProbeHome1310
        }
    }
    AfterAll {
        Set-Item -Path Function:\Get-ClaudishProxyHealth -Value $script:OrigHealthProbe1310
    }

    It 'a slow door cannot stretch the wait past the budget: the clock ends it, not the poll count (pin)' {
        Reset-DrainFixture1310

        $sw = [System.Diagnostics.Stopwatch]::StartNew()
        $r = Invoke-ClaudishDrainedRestart -Reason 'pin-1310-wall' -ProbeClaudishHome $script:ProbeHome1310 -Url 'http://127.0.0.1:1' -MaxWait 8 -ObserveSec 4 -RelaxSec 4 -PollSec 1 -MaxCut 10
        $sw.Stop()

        $r | Should -BeFalse
        Get-CallsText | Should -Not -Match '(?m)^(?!port )\S'   # reads only: nothing was restarted
        $log = Get-DrainLogText
        # THE PIN: the nominal poll budget was NOT exhausted - the clock ended
        # the wait. On the unfixed code the loop runs MaxWait/PollSec polls
        # whatever each read costs, so Waited reaches the budget (8s) here.
        $script:DrainDeferral.Waited | Should -BeLessThan 8
        $log | Should -Match 'wall-clock budget reached at \d+s \(\d+ nominal poll\(s\) of 8\)'
        $log | Should -Match 'RESTART DEFERRED \(pin-1310-wall\): waited \d+s, \d+ stream\(s\) in flight - above the cap of 10'
        $log | Should -Match 'nothing restarted \(quietest seen: 12\) \(wall \d+s\)'
        $log | Should -Match 'OUTCOME deferred \(pin-1310-wall: would cut \d+ client\(s\), cap 10 - nothing restarted\)'
        # The wall clock bounded the wait: the budget plus one poll plus one
        # read timeout. The unfixed loop needs 8 polls x (1 s + 2 s) = 24 s.
        $sw.Elapsed.TotalSeconds | Should -BeLessThan 20
        # POSITIVE CONTROL: the slow door was really exercised. Without this
        # the elapsed assertion above would pass on a machine that never paid
        # the read cost - the pin would be green on the unfixed code too.
        $script:ProbeCalls1310 | Should -BeGreaterThan 2
        $sw.Elapsed.TotalSeconds | Should -BeGreaterThan 10
        $script:DrainDeferral.Quietest | Should -Be 12
        $script:DrainDeferral.Cap | Should -Be 10
    }
}

Describe 'Get-ProactiveMaxCut (#1291: the cap, from CLAUDISH_PROACTIVE_MAX_CUT)' {
    It 'unset or blank: the default, said as default' {
        (Get-ProactiveMaxCut).Value | Should -Be 10
        (Get-ProactiveMaxCut).Source | Should -Be 'default'
        (Get-ProactiveMaxCut -Raw '').Source | Should -Be 'default'
        (Get-ProactiveMaxCut -Raw '   ').Source | Should -Be 'default'
        (Get-ProactiveMaxCut -Raw $null -Default 4).Value | Should -Be 4
    }

    It '0 is a VALUE (the kill switch), never "unset"' {
        $c = Get-ProactiveMaxCut -Raw '0'
        $c.Value | Should -Be 0
        $c.Source | Should -Be 'env'
    }

    It 'a non-negative integer is read as written, whitespace tolerated' {
        $c = Get-ProactiveMaxCut -Raw ' 25 '
        $c.Value | Should -Be 25
        $c.Source | Should -Be 'env'
    }

    It 'anything else is the default, said as invalid - a typo must not raise or lower what a night may cut' {
        foreach ($bad in '1O', '-3', 'ten', '1.5', '10 streams') {
            $c = Get-ProactiveMaxCut -Raw $bad
            $c.Value | Should -Be 10 -Because "'$bad' is not a cap"
            $c.Source | Should -Be 'invalid' -Because "'$bad' must be reported, not guessed"
        }
    }
}

Describe 'claudish-watchdog.ps1 - only the proactive call carries the cap (#1291)' {
    BeforeAll {
        $wd = Join-Path (Split-Path -Parent $PSScriptRoot) 'claudish-watchdog.ps1'
        # Line endings are normalised here: the #1291 CR test below slices the
        # source on LF, and a CRLF checkout (a Windows CI runner) never finds
        # the closing brace it looks for. 4/4 drain jobs on main, 01/12 01:13Z.
        $script:WdSource = (Get-Content -LiteralPath $wd -Raw) -replace "`r`n", "`n"
    }

    It 'the proactive call passes -MaxCut; the hang call does not; exactly one capped call site' {
        $src = $script:WdSource
        $capCall = '-MaxCut $ProactiveMaxCut.Value'
        ([regex]::Matches($src, [regex]::Escape($capCall))).Count | Should -Be 1
        $proactive = $src.IndexOf('-Reason "proactive uptime ${uptimeHours}h"')
        $hang = $src.IndexOf('-Reason "confirmed hang"')
        $withCap = $src.IndexOf($capCall)
        $proactive | Should -BeGreaterThan 0
        $hang | Should -BeGreaterThan 0
        # The cap sits on the proactive call line (same statement, < 200 chars apart).
        ($withCap - $proactive) | Should -BeGreaterThan 0
        ($withCap - $proactive) | Should -BeLessThan 200
        $hangLine = $src.Substring($hang, [Math]::Min(200, $src.Length - $hang))
        $hangLine | Should -Not -Match 'MaxCut'
    }

    It 'the cap is resolved AFTER the drain script is dot-sourced AND after the log paths are re-pinned (#1291 CR)' {
        $src = $script:WdSource
        $dot = $src.IndexOf('. "$PSScriptRoot\claudish-drain.ps1"')
        $resolve = $src.IndexOf('$ProactiveMaxCut = Get-ProactiveMaxCut -Raw $ProactiveMaxCutRaw')
        $repin = $src.IndexOf('$StateFile = "$ClaudishHome\watchdog-state.json"', $dot)
        $dot | Should -BeGreaterThan 0
        $resolve | Should -BeGreaterThan $dot
        # An unreadable value is reported through Write-Log: after the re-pin only.
        $repin | Should -BeGreaterThan $dot
        $resolve | Should -BeGreaterThan $repin
        ([regex]::Matches($src, [regex]::Escape('$ProactiveMaxCut = Get-ProactiveMaxCut -Raw'))).Count | Should -Be 1
        # Read before the first use.
        $firstUse = $src.IndexOf('$ProactiveMaxCut.Value')
        $firstUse | Should -BeGreaterThan $resolve
    }

    It 'the raw cap is read from the CLAUDISH_PROACTIVE_MAX_CUT environment variable (pin for the name)' {
        $src = $script:WdSource
        $m = [regex]::Match($src, '(?m)^\$ProactiveMaxCutRaw = \$env:(\w+)\r?$')
        $m.Success | Should -BeTrue
        $name = $m.Groups[1].Value
        $name | Should -Be 'CLAUDISH_PROACTIVE_MAX_CUT'
        $orig = [Environment]::GetEnvironmentVariable($name)
        try {
            $raw = $null
            foreach ($val in @('7', '0', 'ten', '', $null)) {
                [Environment]::SetEnvironmentVariable($name, $val)
                $raw = & ([scriptblock]::Create('$env:' + $name))
                $r = Get-ProactiveMaxCut -Raw $raw
                if ($val -eq '7') { $r.Value | Should -Be 7; $r.Source | Should -Be 'env' }
                if ($val -eq '0') { $r.Value | Should -Be 0; $r.Source | Should -Be 'env' }
                if ($val -eq 'ten') { $r.Source | Should -Be 'invalid' }
                if ([string]::IsNullOrEmpty($val)) { $r.Value | Should -Be 10; $r.Source | Should -Not -Be 'env' }
            }
        } finally {
            [Environment]::SetEnvironmentVariable($name, $orig)
        }
    }

    It 'an unreadable cap is reported through Write-Log, and through nothing else (#1291 CR)' {
        $src = $script:WdSource
        $start = $src.IndexOf('$ProactiveMaxCut = Get-ProactiveMaxCut -Raw $ProactiveMaxCutRaw')
        $end = $src.IndexOf("`n}`n", $start)
        $start | Should -BeGreaterThan 0
        $end | Should -BeGreaterThan $start
        $slice = $src.Substring($start, $end - $start + 3)
        ($slice -split "`n").Count | Should -BeLessThan 12
        $sandbox = Join-Path $TestDrive 'cr1291-home'
        $null = New-Item -ItemType Directory -Force -Path $sandbox
        $script:Cr1291Log = @()
        function Write-Log($msg) { $script:Cr1291Log += [string]$msg }
        function Write-DrainLog { throw 'the drain journal must not be reached from this block' }
        $origRaw = $env:CLAUDISH_PROACTIVE_MAX_CUT
        $origLog = $LogPath
        try {
            $env:CLAUDISH_PROACTIVE_MAX_CUT = 'ten'
            $LogPath = Join-Path $sandbox 'watchdog.log'
            foreach ($val in @('ten', '4', $null)) {
                $env:CLAUDISH_PROACTIVE_MAX_CUT = $val
                $ProactiveMaxCutRaw = $env:CLAUDISH_PROACTIVE_MAX_CUT
                $script:Cr1291Log = @()
                $null = & ([scriptblock]::Create($slice))
                if ($val -eq 'ten') {
                    $script:Cr1291Log.Count | Should -Be 1
                    $script:Cr1291Log[0] | Should -Match '^PROACTIVE-MAX-CUT: unreadable CLAUDISH_PROACTIVE_MAX_CUT - using the default of 10$'
                } else {
                    $script:Cr1291Log.Count | Should -Be 0
                }
            }
        } finally {
            [Environment]::SetEnvironmentVariable('CLAUDISH_PROACTIVE_MAX_CUT', $origRaw)
            $LogPath = $origLog
        }
    }

    It 'a deferral without a signal says so instead of an empty quietest moment (#1291 CR)' {
        $src = $script:WdSource
        # #1321 carried the form from `$quietest` (a 0 sample is a reading):
        # no signal still says so, and 0 no longer says "none".
        $src | Should -Match 'quietest seen \$quietest\)'
        $src | Should -Match '\$quietest = if \(\$null -ne \$d\.Quietest\)'
        $src | Should -Match "else \{ `"none \(no signal\)`" \}"
        $src | Should -Not -Match 'if \(\$d\.Quietest\)'
    }

    It 'a deferral is named on the cycle that deferred, before the hang path' {
        $src = $script:WdSource
        $guard = $src.IndexOf('if ($script:DrainDeferral) {')
        $line = $src.IndexOf('Write-Log "PROACTIVE-DEFERRED:')
        $hang = $src.IndexOf('-Reason "confirmed hang"')
        $guard | Should -BeGreaterThan 0
        $line | Should -BeGreaterThan $guard
        $line | Should -BeLessThan $hang
        ([regex]::Matches($src, 'Write-Log "PROACTIVE-DEFERRED:')).Count | Should -Be 1
    }
}

<#
    #1262 — the drain's "zero" was not a zero.

    /health publishes TWO counters: activeStreams (responses that already
    exist) and pendingRequests (requests admitted, handler chain running, NO
    SSE response yet). A pending request is INVISIBLE in activeStreams: a
    drain that breaks on "activeStreams == 0" restarts while a client waits
    for its FIRST byte, and that client sees "Connection lost" with nothing
    ever served.

    The pins:
      A. activeStreams 0 + pendingRequests 1 -> the drain must NOT claim
         "0 in flight"; the client awaiting its first byte is NAMED, and the
         restart still completes.
      B. the strict phase HOLDS the zero until the pending count drains: a
         pending request that ends is a true zero again.
      C. the REAL reader against a fake /health: a proxy that carries NO
         pendingRequests field (a pre-counter image) reads 0 -- the absent
         field is 0, so an old image behaves exactly as before.
      D. the REAL reader against a fake /health carrying pendingRequests: it
         reads the count; a proxy that cannot answer reads $null (no signal).

    Pins A and B use STUBBED probes (the #925 pattern: session functions
    shadow the dot-sourced ones for the lifetime of the Describe, restored
    in AfterAll -- the REST of the suite relies on the real ones returning
    $null against unroutable URLs). Pins C and D run the REAL readers
    against a fake /health, because the absent field is a property of the
    reader, not of a stub.
#>
Describe 'the drain reads pendingRequests: the true zero is both counters (#1262)' {
    BeforeAll {
        # #1265 — one reader for both counters: the stub shadows
        # Get-ClaudishProxyHealth and answers with BOTH counters, the way a
        # real /health body does. The two series keep their own pop order.
        $script:OrigHealthProbe1262 = (Get-Command Get-ClaudishProxyHealth).ScriptBlock
        $script:ActiveConst1262 = 0
        $script:ActiveSeries1262 = @()
        $script:PendingConst1262 = 0
        $script:PendingSeries1262 = @()

        function Get-ClaudishProxyHealth {
            param([string]$Url = $ProxyUrl)
            $a = $script:ActiveConst1262
            if ($script:ActiveSeries1262.Count -gt 0) {
                $a = $script:ActiveSeries1262[0]
                if ($script:ActiveSeries1262.Count -gt 1) {
                    $script:ActiveSeries1262 = $script:ActiveSeries1262[1..($script:ActiveSeries1262.Count - 1)]
                } else {
                    $script:ActiveSeries1262 = @()
                }
            }
            $p = $script:PendingConst1262
            if ($script:PendingSeries1262.Count -gt 0) {
                $p = $script:PendingSeries1262[0]
                if ($script:PendingSeries1262.Count -gt 1) {
                    $script:PendingSeries1262 = $script:PendingSeries1262[1..($script:PendingSeries1262.Count - 1)]
                } else {
                    $script:PendingSeries1262 = @()
                }
            }
            return [pscustomobject]@{ ActiveStreams = $a; PendingRequests = $p; Status = 'ok' }
        }
        function Reset-PendingFixture1262 {
            Reset-DrainFixture
            [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'ps_out.txt'), 'claudish-proxy running', (New-Object System.Text.ASCIIEncoding))
        }
    }
    AfterAll {
        Set-Item -Path Function:\Get-ClaudishProxyHealth -Value $script:OrigHealthProbe1262
    }

    It 'activeStreams 0 + pendingRequests 1: no "0 in flight" claim, the waiting client is named (AC1)' {
        Reset-PendingFixture1262
        $script:ActiveConst1262 = 0
        $script:ActiveSeries1262 = @()
        $script:PendingConst1262 = 1
        $script:PendingSeries1262 = @()

        $r = Invoke-ClaudishDrainedRestart -Reason 'pin-1262-pending' -Url 'http://127.0.0.1:1' -MaxWait 8 -ObserveSec 2 -RelaxSec 1 -PollSec 1
        $r | Should -BeTrue
        $log = Get-DrainLogText
        # The true zero was NEVER reached: the drain must not claim it.
        $log | Should -Not -Match 'no client interrupted'
        # The cut client is NAMED, not silent.
        $log | Should -Match '0 stream\(s\) but 1 client\(s\) awaiting their first byte'
        # The give-up phase says it out loud too.
        $log | Should -Match 'no zero within 2s .*1 client\(s\) still awaiting their first byte'
        $log | Should -Match 'OUTCOME success'
    }

    It 'the strict phase HOLDS the zero until the pending count drains (AC2)' {
        Reset-PendingFixture1262
        $script:ActiveConst1262 = 0
        $script:ActiveSeries1262 = @()
        # Two polls with a client waiting, then it ends: the drain must wait
        # for it instead of restarting on a zero it had not reached.
        $script:PendingSeries1262 = @(1, 1, 0)
        $script:PendingConst1262 = 0

        $r = Invoke-ClaudishDrainedRestart -Reason 'pin-1262-hold' -Url 'http://127.0.0.1:1' -MaxWait 10 -ObserveSec 30 -RelaxSec 1 -PollSec 1
        $r | Should -BeTrue
        $log = Get-DrainLogText
        $log | Should -Match 'no client interrupted'
        $log | Should -Not -Match 'awaiting their first byte'
        # It waited for the pending client to end: at least one poll.
        $log | Should -Match 'waited [1-9][0-9]*s, 0 in flight'
        $log | Should -Match 'OUTCOME success'
    }
}

Describe 'Get-ClaudishPendingRequests — the reader; an old image is not a regression (#1262)' {
    BeforeAll {
        function Get-FreePort1262 {
            $l = [System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::Loopback, 0)
            $l.Start()
            $port = ([System.Net.IPEndPoint]$l.LocalEndpoint).Port
            $l.Stop()
            return $port
        }
        function New-FakeHealth1262 {
            param([string]$Body)
            $port = Get-FreePort1262
            $job = Start-Job -ScriptBlock {
                param($body, $port)
                $l = [System.Net.HttpListener]::new()
                $l.Prefixes.Add("http://127.0.0.1:$port/")
                try { $l.Start() } catch { return }
                try {
                    while ($true) {
                        $ctx = $l.GetContext()
                        # The COOPERATIVE stop: the listener answers /__stop and
                        # the job leaves its own loop. Stop-Job alone costs ~120 s
                        # here (the job is parked in GetContext and the stop
                        # waits for it) -- the same trap the #306 fixture
                        # already paid (#344).
                        $isStop = ($ctx.Request.Url.AbsolutePath -eq '/__stop')
                        $buf = [System.Text.Encoding]::UTF8.GetBytes($(if ($isStop) { '{"stopping":true}' } else { $body }))
                        $ctx.Response.ContentType = 'application/json'
                        $ctx.Response.ContentLength64 = $buf.Length
                        $ctx.Response.OutputStream.Write($buf, 0, $buf.Length)
                        $ctx.Response.Close()
                        if ($isStop) { break }
                    }
                } catch { } finally { try { $l.Stop(); $l.Close() } catch { } }
            } -ArgumentList $Body, $port
            $url = "http://127.0.0.1:$port"
            for ($i = 0; $i -lt 60; $i++) {
                try { $null = Invoke-WebRequest -Uri "$url/health" -TimeoutSec 2 -UseBasicParsing; break } catch { Start-Sleep -Milliseconds 100 }
            }
            return [pscustomobject]@{ Job = $job; Url = $url; Port = $port }
        }
        function Remove-FakeHealth1262($fake) {
            try { $null = Invoke-WebRequest -Uri "$($fake.Url)/__stop" -TimeoutSec 3 -UseBasicParsing } catch { }
            $null = Wait-Job -Job $fake.Job -Timeout 5
            Stop-Job -Job $fake.Job -ErrorAction SilentlyContinue
            Remove-Job -Job $fake.Job -Force -ErrorAction SilentlyContinue
        }
        function Reset-PendingFixture1262 {
            Reset-DrainFixture
            [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'ps_out.txt'), 'claudish-proxy running', (New-Object System.Text.ASCIIEncoding))
        }
    }

    It 'a proxy carrying NO pendingRequests field reads 0 (pre-counter image, unchanged behaviour) (AC3)' {
        $fake = New-FakeHealth1262 -Body '{"status":"ok","activeStreams":0}'
        try {
            $n = Get-ClaudishPendingRequests -Url $fake.Url
            $n | Should -Be 0
            # And the drain on that image behaves EXACTLY as before: the
            # absent field is 0, so the true zero is reached at once.
            Reset-PendingFixture1262
            $r = Invoke-ClaudishDrainedRestart -Reason 'pin-1262-absent' -Url $fake.Url -MaxWait 8 -ObserveSec 4 -PollSec 1
            $r | Should -BeTrue
            $log = Get-DrainLogText
            $log | Should -Match 'no client interrupted'
            $log | Should -Match 'OUTCOME success'
        } finally {
            Remove-FakeHealth1262 $fake
        }
    }

    It 'a proxy carrying pendingRequests reads the count (AC4)' {
        $fake = New-FakeHealth1262 -Body '{"status":"ok","activeStreams":0,"pendingRequests":3}'
        try {
            $n = Get-ClaudishPendingRequests -Url $fake.Url
            $n | Should -Be 3
        } finally {
            Remove-FakeHealth1262 $fake
        }
    }

    It 'a proxy that cannot answer reads $null (no signal) (AC5)' {
        $n = Get-ClaudishPendingRequests -Url 'http://127.0.0.1:1'
        $n | Should -BeNullOrEmpty
    }
}

<#
    #1265 -- the drain took a 503 "stalled" for a dead proxy.

    /health answers 503 with status "stalled" when a stream is in flight
    without progress for the stall threshold, and that body carries
    activeStreams and pendingRequests. Invoke-WebRequest THROWS on every
    non-2xx status, so both old readers returned $null ("no signal") and
    the drain logged "no activeStreams signal ... restarting without
    drain": it restarted UNDRAINED at the one moment streams were KNOWN to
    be in flight (#1263: a host autoheal cut 6 streams on that same 503).
    A 503 stalled is ordinary on a NOMINAL relay (TTFT 238 s measured on
    29/11 against a 180 s stall threshold), not an edge case.

    WHERE THE 503 BODY LIVES -- measured 29/11 on a stub answering 503 +
    JSON, under pwsh 7.6.10 and Windows PowerShell 5.1.26100, with the
    order of reading ruled out:
      $_.ErrorDetails.Message                  = the body, on BOTH interpreters
      $_.Exception.Response.Content            = DISPOSED on pwsh 7 (reading it throws)
      $_.Exception.Response.GetResponseStream() = EMPTY on 5.1
    So ONE code path, no branch per interpreter. The obvious fix -- read
    .Response, one branch per interpreter -- is measured wrong; it is the
    mutant M2 of this grain.

    THE FAKE: a /health answering from a SCRIPTED queue of (status, body)
    pairs, in order, the last one repeating. Its request counter
    (/__count) is what pins "ONE /health call per turn".
#>
Describe 'Get-ClaudishProxyHealth -- one reader, on 200 and on 503 alike (#1265)' {
    BeforeAll {
        function Get-FreePort1265 {
            $l = [System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::Loopback, 0)
            $l.Start()
            $port = ([System.Net.IPEndPoint]$l.LocalEndpoint).Port
            $l.Stop()
            return $port
        }
        # $Pairs is a FLAT list (status, body, status, body, ...): an array
        # literal flattens @(@(503,'a'),@(200,'b')) into one flat array, and
        # a top-level JSON array is unrolled by ConvertFrom-Json on pwsh 7.
        # So the pairs are rebuilt here and travel wrapped in an object --
        # {"q":[[status,body],...]} -- whose .q is an array of arrays on both
        # interpreters.
        function ConvertTo-QueueJson1265 {
            param([object[]]$Pairs)
            $q = @()
            for ($i = 0; $i -lt $Pairs.Count; $i += 2) {
                $q += , @([int]$Pairs[$i], [string]$Pairs[$i + 1])
            }
            return ('{"q":' + (ConvertTo-Json -InputObject $q -Compress -Depth 5) + '}')
        }
        function New-FakeHealth1265 {
            param([string]$QueueJson)
            $port = Get-FreePort1265
            $job = Start-Job -ScriptBlock {
                param($queueJson, $port)
                $queue = $null
                try { $queue = (ConvertFrom-Json -InputObject $queueJson).q } catch { return }
                if ($null -eq $queue -or $queue.Count -lt 1) { return }
                $l = [System.Net.HttpListener]::new()
                $l.Prefixes.Add("http://127.0.0.1:$port/")
                try { $l.Start() } catch { return }
                $count = 0
                try {
                    while ($true) {
                        $ctx = $l.GetContext()
                        $isStop = $false
                        # The try is INSIDE the loop: one failed answer must
                        # not take the listener down for the next request.
                        try {
                            $path = $ctx.Request.Url.AbsolutePath
                            $isStop = ($path -eq '/__stop')
                            if ($isStop) {
                                $text = '{"stopping":true}'
                            } elseif ($path -eq '/__count') {
                                $text = [string]$count
                            } else {
                                $i = $count
                                if ($i -ge $queue.Count) { $i = $queue.Count - 1 }
                                $pair = $queue[$i]
                                $count++
                                $ctx.Response.StatusCode = [int]$pair[0]
                                $text = [string]$pair[1]
                            }
                            $buf = [System.Text.Encoding]::UTF8.GetBytes($text)
                            $ctx.Response.ContentType = 'application/json'
                            $ctx.Response.ContentLength64 = $buf.Length
                            $ctx.Response.OutputStream.Write($buf, 0, $buf.Length)
                            $ctx.Response.Close()
                        } catch { }
                        if ($isStop) { break }
                    }
                } catch { } finally { try { $l.Stop(); $l.Close() } catch { } }
            } -ArgumentList $QueueJson, $port
            $url = "http://127.0.0.1:$port"
            # Readiness on /__count: it answers 200 with every queue shape
            # (waiting on /health would loop forever on a 503-only queue).
            $ready = $false
            for ($i = 0; $i -lt 60; $i++) {
                try {
                    $null = Invoke-WebRequest -Uri "$url/__count" -TimeoutSec 2 -UseBasicParsing
                    $ready = $true
                    break
                } catch { Start-Sleep -Milliseconds 100 }
            }
            return [pscustomobject]@{ Job = $job; Url = $url; Port = $port; Ready = $ready }
        }
        function Remove-FakeHealth1265($fake) {
            # The COOPERATIVE stop, as in the #306 and #1262 fixtures:
            # Stop-Job alone costs ~120 s on a job parked in GetContext.
            try { $null = Invoke-WebRequest -Uri "$($fake.Url)/__stop" -TimeoutSec 3 -UseBasicParsing } catch { }
            $null = Wait-Job -Job $fake.Job -Timeout 5
            Stop-Job -Job $fake.Job -ErrorAction SilentlyContinue
            Remove-Job -Job $fake.Job -Force -ErrorAction SilentlyContinue
        }
        function Get-HealthCount1265($fake) {
            return [int](Invoke-WebRequest -Uri "$($fake.Url)/__count" -TimeoutSec 5 -UseBasicParsing).Content
        }
        function Reset-DrainFixture1265 {
            Reset-DrainFixture
            [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'ps_out.txt'), 'claudish-proxy running', (New-Object System.Text.ASCIIEncoding))
        }
    }

    It 'A. the reader under test is the script own, not a stub left behind' {
        (Get-Command Get-ClaudishProxyHealth).ScriptBlock.ToString() | Should -Match 'ErrorDetails'
    }

    It 'B. a 503 stalled carries both counters: they are READ, not swallowed (AC2)' {
        $fake = New-FakeHealth1265 -QueueJson (ConvertTo-QueueJson1265 @(503, '{"status":"stalled","activeStreams":2,"pendingRequests":3}'))
        try {
            $fake.Ready | Should -BeTrue
            $h = Get-ClaudishProxyHealth -Url $fake.Url
            $h | Should -Not -BeNullOrEmpty
            $h.ActiveStreams | Should -Be 2
            $h.PendingRequests | Should -Be 3
            $h.Status | Should -Be 'stalled'
            # The two thin wrappers answer from the same reader.
            Get-ClaudishActiveStreams -Url $fake.Url | Should -Be 2
            Get-ClaudishPendingRequests -Url $fake.Url | Should -Be 3
            # One /health call per read, whichever wrapper asks.
            (Get-HealthCount1265 $fake) | Should -Be 3
        } finally {
            Remove-FakeHealth1265 $fake
        }
    }

    It 'C. a 503 whose body is not JSON is no signal, and no exception escapes (AC4)' {
        $fake = New-FakeHealth1265 -QueueJson (ConvertTo-QueueJson1265 @(503, '<html><head><title>503 Service Unavailable</title></head><body>Service Unavailable</body></html>'))
        try {
            $fake.Ready | Should -BeTrue
            { Get-ClaudishProxyHealth -Url $fake.Url } | Should -Not -Throw
            Get-ClaudishProxyHealth -Url $fake.Url | Should -BeNullOrEmpty
            Get-ClaudishActiveStreams -Url $fake.Url | Should -BeNullOrEmpty
            Get-ClaudishPendingRequests -Url $fake.Url | Should -BeNullOrEmpty
        } finally {
            Remove-FakeHealth1265 $fake
        }
    }

    It 'D. a proxy that cannot answer is no signal (AC5)' {
        { Get-ClaudishProxyHealth -Url 'http://127.0.0.1:1' } | Should -Not -Throw
        Get-ClaudishProxyHealth -Url 'http://127.0.0.1:1' | Should -BeNullOrEmpty
    }

    It 'E. activeStreams ABSENT or null is no signal; pendingRequests ABSENT or null is 0 (AC6)' {
        $fake = New-FakeHealth1265 -QueueJson (ConvertTo-QueueJson1265 @(200, '{"status":"ok"}'))
        try {
            $fake.Ready | Should -BeTrue
            Get-ClaudishProxyHealth -Url $fake.Url | Should -BeNullOrEmpty
            Get-ClaudishActiveStreams -Url $fake.Url | Should -BeNullOrEmpty
        } finally {
            Remove-FakeHealth1265 $fake
        }
        $fake = New-FakeHealth1265 -QueueJson (ConvertTo-QueueJson1265 @(200, '{"status":"stalled","activeStreams":null}'))
        try {
            $fake.Ready | Should -BeTrue
            Get-ClaudishProxyHealth -Url $fake.Url | Should -BeNullOrEmpty
        } finally {
            Remove-FakeHealth1265 $fake
        }
        $fake = New-FakeHealth1265 -QueueJson (ConvertTo-QueueJson1265 @(200, '{"status":"ok","activeStreams":0}'))
        try {
            $fake.Ready | Should -BeTrue
            $h = Get-ClaudishProxyHealth -Url $fake.Url
            $h | Should -Not -BeNullOrEmpty
            $h.ActiveStreams | Should -Be 0
            $h.PendingRequests | Should -Be 0
            Get-ClaudishPendingRequests -Url $fake.Url | Should -Be 0
        } finally {
            Remove-FakeHealth1265 $fake
        }
        # The same two answers on a 503: the status is not what decides.
        $fake = New-FakeHealth1265 -QueueJson (ConvertTo-QueueJson1265 @(503, '{"status":"stalled","activeStreams":3,"pendingRequests":null}'))
        try {
            $fake.Ready | Should -BeTrue
            $h = Get-ClaudishProxyHealth -Url $fake.Url
            $h | Should -Not -BeNullOrEmpty
            $h.ActiveStreams | Should -Be 3
            $h.PendingRequests | Should -Be 0
        } finally {
            Remove-FakeHealth1265 $fake
        }
    }

    It 'F. a 200 answer reads both counters, as before (control)' {
        $fake = New-FakeHealth1265 -QueueJson (ConvertTo-QueueJson1265 @(200, '{"status":"ok","activeStreams":4,"pendingRequests":5}'))
        try {
            $fake.Ready | Should -BeTrue
            $h = Get-ClaudishProxyHealth -Url $fake.Url
            $h.ActiveStreams | Should -Be 4
            $h.PendingRequests | Should -Be 5
            $h.Status | Should -Be 'ok'
        } finally {
            Remove-FakeHealth1265 $fake
        }
    }

    It 'G. on a stalled proxy the drain WAITS for the true zero; it says the stall, never "without drain" (AC3)' {
        $fake = New-FakeHealth1265 -QueueJson (ConvertTo-QueueJson1265 @(
            503, '{"status":"stalled","activeStreams":2,"pendingRequests":3}',
            503, '{"status":"stalled","activeStreams":2,"pendingRequests":3}',
            200, '{"status":"ok","activeStreams":0,"pendingRequests":0}'))
        try {
            $fake.Ready | Should -BeTrue
            Reset-DrainFixture1265
            $r = Invoke-ClaudishDrainedRestart -Reason 'pin-1265-stalled' -Url $fake.Url -MaxWait 12 -ObserveSec 30 -PollSec 1
            $r | Should -BeTrue
            $log = Get-DrainLogText
            # The stall is SAID, with both counters.
            $log | Should -Match 'status=stalled \(activeStreams=2, pendingRequests=3\)'
            # Said once per drain, not once per poll.
            ([regex]::Matches($log, 'status=stalled')).Count | Should -Be 1
            # The 503 was not taken for a dead proxy.
            $log | Should -Not -Match 'restarting without drain'
            $log | Should -Not -Match 'no activeStreams signal'
            $log | Should -Not -Match 'lost the activeStreams signal'
            # It started from the stalled count and waited for the TRUE zero.
            $log | Should -Match 'started at 2 stream\(s\), waited [1-9][0-9]*s, 0 in flight'
            $log | Should -Match 'no client interrupted'
            $log | Should -Not -Match 'giving up the zero wait'
            $log | Should -Match 'OUTCOME success'
        } finally {
            Remove-FakeHealth1265 $fake
        }
    }

    It 'H. the drain reads /health ONCE per turn: both counters leave the same body (AC1)' {
        $fake = New-FakeHealth1265 -QueueJson (ConvertTo-QueueJson1265 @(200, '{"status":"ok","activeStreams":1,"pendingRequests":0}'))
        try {
            $fake.Ready | Should -BeTrue
            Reset-DrainFixture1265
            $r = Invoke-ClaudishDrainedRestart -Reason 'pin-1265-one-read' -Url $fake.Url -MaxWait 4 -ObserveSec 8 -PollSec 1
            $r | Should -BeTrue
            $log = Get-DrainLogText
            # One stream that never ends: 1 (initial) + 2 polls (observe
            # clamped to 2s, the break comes at the top of the third turn)
            # + 1 decision->action + 1 post-restart = 5 /health calls. With
            # two readers it was 8: the initial read and every poll paid two
            # calls, one per counter.
            (Get-HealthCount1265 $fake) | Should -Be 5
            $log | Should -Match 'clamping observe to 2s'
            $log | Should -Match 'restarting at 1 in flight \(quietest seen: 1\)'
            $log | Should -Match 'OUTCOME success'
        } finally {
            Remove-FakeHealth1265 $fake
        }
    }

    It 'I. a proxy that cannot answer still restarts undrained, exactly as before' {
        Reset-DrainFixture1265
        $r = Invoke-ClaudishDrainedRestart -Reason 'pin-1265-dead' -Url 'http://127.0.0.1:1' -MaxWait 4 -ObserveSec 8 -PollSec 1
        $r | Should -BeTrue
        $log = Get-DrainLogText
        $log | Should -Match 'no activeStreams signal .* restarting without drain'
        # No wait at all: the fix did not turn a dead proxy into a long one.
        $log | Should -Not -Match 'waited [0-9]+s'
        $log | Should -Not -Match 'status=stalled'
        $log | Should -Match 'OUTCOME success'
    }

    It 'J. a 503 that carries no JSON mid-drain is "signal lost, proceeding": said, never dressed as a drained restart' {
        $fake = New-FakeHealth1265 -QueueJson (ConvertTo-QueueJson1265 @(
            200, '{"status":"ok","activeStreams":2,"pendingRequests":0}',
            503, '<html><body>Service Unavailable</body></html>'))
        try {
            $fake.Ready | Should -BeTrue
            Reset-DrainFixture1265
            $r = Invoke-ClaudishDrainedRestart -Reason 'pin-1265-lost' -Url $fake.Url -MaxWait 12 -ObserveSec 30 -PollSec 1
            $r | Should -BeTrue
            $log = Get-DrainLogText
            $log | Should -Match 'lost the activeStreams signal after 1s'
            $log | Should -Not -Match 'no client interrupted'
            $log | Should -Not -Match 'quietest seen'
            $log | Should -Not -Match 'restarting without drain'
            $log | Should -Match 'OUTCOME success'
        } finally {
            Remove-FakeHealth1265 $fake
        }
    }
}

<#
    #1295 -- the drain read activeStreams through ONE door.

    The watchdog probes a container through a LIST (Get-ClaudishProbeCandidates:
    base-url.txt or localhost, then the host's LAN IPv4, #720). The drain read
    ONE address (base-url.txt else localhost). On a seat whose loopback
    forwarder is wedged the two disagree: the watchdog's LAN door still sees
    the container, the drain reads $null -- "no signal" -- and restarts
    UNDRAINED. Measured on po-2023 27/10 (#720) and again on po-2026 30/11
    (#1239): 5 restarts, 4 without a signal, one with a stream in flight.

    WHAT THIS PINS
      A  the door list IS the watchdog's: order, de-duplication, base-url
         first, and the one-door fallback when docker cannot name the port;
         plus the explicit-URL gate (same port expands, another port never
         mixes -- the #110 trap).
      B  (AC1a) a dead first door does not lose the signal: the first door
         that ANSWERS wins, and the answer names it.
      C  (AC1b) every door silent -> $null, and the drain takes the existing
         undrained path -- the log names the doors it tried.
      D  (AC1c) a first door that answers costs exactly ONE probe (the fake's
         /__count), plus the end-to-end derived run whose count line names
         the door.
      E  (AC1d) a 503 "stalled" body is an answer from whichever door carries
         it (#1263/#1265 liveness semantics).
      F  (AC1a end to end) the derived list survives a dead first door and
         the drain DRAINS instead of restarting blind.

    THE FAKE is the #1265 one, copied per Describe (Pester keeps a BeforeAll
    function inside its own container): a /health answering from a scripted
    queue of (status, body) pairs, with /__count as the call counter and a
    cooperative /__stop. The door list is driven by the docker shim's
    port_out.txt fixture, and base-url.txt by a sandbox -ProbeClaudishHome.
#>
Describe 'Get-ClaudishProxyHealthFromDoors -- the drain walks the watchdog door list (#1295)' {
    BeforeAll {
        function Get-FreePort1295 {
            $l = [System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::Loopback, 0)
            $l.Start()
            $port = ([System.Net.IPEndPoint]$l.LocalEndpoint).Port
            $l.Stop()
            return $port
        }
        function ConvertTo-QueueJson1295 {
            param([object[]]$Pairs)
            $q = @()
            for ($i = 0; $i -lt $Pairs.Count; $i += 2) {
                $q += , @([int]$Pairs[$i], [string]$Pairs[$i + 1])
            }
            return ('{"q":' + (ConvertTo-Json -InputObject $q -Compress -Depth 5) + '}')
        }
        function New-FakeHealth1295 {
            param([string]$QueueJson)
            $port = Get-FreePort1295
            $job = Start-Job -ScriptBlock {
                param($queueJson, $port)
                $queue = $null
                try { $queue = (ConvertFrom-Json -InputObject $queueJson).q } catch { return }
                if ($null -eq $queue -or $queue.Count -lt 1) { return }
                $l = [System.Net.HttpListener]::new()
                $l.Prefixes.Add("http://127.0.0.1:$port/")
                try { $l.Start() } catch { return }
                $count = 0
                try {
                    while ($true) {
                        $ctx = $l.GetContext()
                        $isStop = $false
                        try {
                            $path = $ctx.Request.Url.AbsolutePath
                            $isStop = ($path -eq '/__stop')
                            if ($isStop) {
                                $text = '{"stopping":true}'
                            } elseif ($path -eq '/__count') {
                                $text = [string]$count
                            } else {
                                $i = $count
                                if ($i -ge $queue.Count) { $i = $queue.Count - 1 }
                                $pair = $queue[$i]
                                $count++
                                $ctx.Response.StatusCode = [int]$pair[0]
                                $text = [string]$pair[1]
                            }
                            $buf = [System.Text.Encoding]::UTF8.GetBytes($text)
                            $ctx.Response.ContentType = 'application/json'
                            $ctx.Response.ContentLength64 = $buf.Length
                            $ctx.Response.OutputStream.Write($buf, 0, $buf.Length)
                            $ctx.Response.Close()
                        } catch { }
                        if ($isStop) { break }
                    }
                } catch { } finally { try { $l.Stop(); $l.Close() } catch { } }
            } -ArgumentList $QueueJson, $port
            $url = "http://127.0.0.1:$port"
            $ready = $false
            for ($i = 0; $i -lt 60; $i++) {
                try {
                    $null = Invoke-WebRequest -Uri "$url/__count" -TimeoutSec 2 -UseBasicParsing
                    $ready = $true
                    break
                } catch { Start-Sleep -Milliseconds 100 }
            }
            return [pscustomobject]@{ Job = $job; Url = $url; Port = $port; Ready = $ready }
        }
        function Remove-FakeHealth1295($fake) {
            try { $null = Invoke-WebRequest -Uri "$($fake.Url)/__stop" -TimeoutSec 3 -UseBasicParsing } catch { }
            $null = Wait-Job -Job $fake.Job -Timeout 5
            Stop-Job -Job $fake.Job -ErrorAction SilentlyContinue
            Remove-Job -Job $fake.Job -Force -ErrorAction SilentlyContinue
        }
        function Get-HealthCount1295($fake) {
            return [int](Invoke-WebRequest -Uri "$($fake.Url)/__count" -TimeoutSec 5 -UseBasicParsing).Content
        }
        function Reset-DrainFixture1295 {
            Reset-DrainFixture
            [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'ps_out.txt'), 'claudish-proxy running', (New-Object System.Text.ASCIIEncoding))
        }
        function Set-PortFixture1295([int]$Port) {
            [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'port_out.txt'), "0.0.0.0:$Port", (New-Object System.Text.ASCIIEncoding))
        }
        # A sandbox home per test: the seat's real base-url.txt must never
        # steer a suite (a wedged seat would otherwise change the door order).
        function New-SandboxHome1295([string]$Name, [string]$BaseUrl) {
            $probeHome = Join-Path $script:TestDir $Name
            New-Item -ItemType Directory -Path $probeHome -Force | Out-Null
            $f = Join-Path $probeHome 'base-url.txt'
            if ($BaseUrl) {
                [System.IO.File]::WriteAllText($f, "$BaseUrl`n", (New-Object System.Text.ASCIIEncoding))
            } elseif (Test-Path -LiteralPath $f) {
                Remove-Item -LiteralPath $f -Force
            }
            return $probeHome
        }
    }
    AfterAll {
        Remove-Item -LiteralPath (Join-Path $script:ShimDir 'port_out.txt') -Force -ErrorAction SilentlyContinue
    }

    It 'A. the door list is the watchdog order, de-duplicated, with a one-door fallback (unit)' {
        $probeHome = New-SandboxHome1295 'home-1295-order' ''
        Set-PortFixture1295 19191
        try {
            # base-url absent: localhost first, then the enumerated LAN host,
            # and a host the enumerator repeats is never a second door.
            $doors = @(Get-ClaudishProbeDoors -Container 'claudish-proxy' -FallbackUrl 'http://localhost:3000' -ProbeHome $probeHome `
                    -HostEnumerator { param() @('192.168.0.46', 'localhost') })
            ($doors -join '|') | Should -Be 'http://localhost:19191|http://192.168.0.46:19191'

            # base-url.txt becomes the FIRST door, and the port stays the
            # container's own -- never the override's (#110).
            $probeHome = New-SandboxHome1295 'home-1295-order' 'http://10.20.30.40'
            $doors = @(Get-ClaudishProbeDoors -Container 'claudish-proxy' -FallbackUrl 'http://localhost:3000' -ProbeHome $probeHome `
                    -HostEnumerator { param() @('10.20.30.40') })
            ($doors -join '|') | Should -Be 'http://10.20.30.40:19191|http://localhost:19191'

            # An explicit URL on THIS container's port is expanded into the
            # list and kept LAST: a start-up-resolved door can be stale hours
            # later, and must not be the only one tried.
            $doors = @(Get-ClaudishProbeDoors -Container 'claudish-proxy' -ExplicitUrl 'http://192.168.0.99:19191' `
                    -FallbackUrl 'http://localhost:19191' -ProbeHome $probeHome -HostEnumerator { param() @() })
            ($doors -join '|') | Should -Be 'http://10.20.30.40:19191|http://localhost:19191|http://192.168.0.99:19191'

            # An explicit URL on ANOTHER port describes another container: it
            # stays the only door (the #110 trap -- a sidecar drained through
            # the hub's :3000 would read the hub's counters).
            $doors = @(Get-ClaudishProbeDoors -Container 'claudish-proxy' -ExplicitUrl 'http://192.168.0.99:3000' `
                    -FallbackUrl 'http://192.168.0.99:3000' -ProbeHome $probeHome -HostEnumerator { param() @() })
            ($doors -join '|') | Should -Be 'http://192.168.0.99:3000'

            # docker cannot name the port: exactly one door, the caller's URL
            # -- the pre-#1295 behaviour, not an empty list.
            Remove-Item -LiteralPath (Join-Path $script:ShimDir 'port_out.txt') -Force
            $doors = @(Get-ClaudishProbeDoors -Container 'claudish-proxy' -FallbackUrl 'http://localhost:3000' -ProbeHome $probeHome)
            ($doors -join '|') | Should -Be 'http://localhost:3000'
        } finally {
            Remove-Item -LiteralPath (Join-Path $script:ShimDir 'port_out.txt') -Force -ErrorAction SilentlyContinue
        }
    }

    It 'B. a dead first door does not lose the signal: the first door that ANSWERS wins (AC1a)' {
        $fake = New-FakeHealth1295 -QueueJson (ConvertTo-QueueJson1295 @(200, '{"status":"ok","activeStreams":2,"pendingRequests":0}'))
        try {
            $fake.Ready | Should -BeTrue
            $h = Get-ClaudishProxyHealthFromDoors -Doors @('http://127.0.0.1:1', $fake.Url)
            $h | Should -Not -BeNullOrEmpty
            $h.ActiveStreams | Should -Be 2
            $h.Door | Should -Be $fake.Url
            (Get-HealthCount1295 $fake) | Should -Be 1
        } finally {
            Remove-FakeHealth1295 $fake
        }
    }

    It 'C. every door silent is $null, and the undrained path names what it tried (AC1b)' {
        Get-ClaudishProxyHealthFromDoors -Doors @('http://127.0.0.1:1', 'http://127.0.0.2:1') | Should -BeNullOrEmpty

        $deadPort = Get-FreePort1295
        $probeHome = New-SandboxHome1295 'home-1295-alledead' 'http://no-such-host.invalid'
        Reset-DrainFixture1295
        Set-PortFixture1295 $deadPort
        try {
            $r = Invoke-ClaudishDrainedRestart -Reason 'pin-1295-alledead' -ProbeClaudishHome $probeHome -MaxWait 4 -ObserveSec 8 -PollSec 1
            $r | Should -BeTrue
            $log = Get-DrainLogText
            $log | Should -Match "probe doors for container 'claudish-proxy' .*http://no-such-host\.invalid:$deadPort"
            $log | Should -Match 'no activeStreams signal from any door \(http://no-such-host\.invalid'
            $log | Should -Match 'restarting without drain'
            # No wait: a silent list must not become a long one.
            $log | Should -Not -Match 'waited [0-9]+s'
        } finally {
            Remove-Item -LiteralPath (Join-Path $script:ShimDir 'port_out.txt') -Force -ErrorAction SilentlyContinue
        }
    }

    It 'D. a first door that answers costs exactly one probe, and drain.log names it (AC1c)' {
        $fake = New-FakeHealth1295 -QueueJson (ConvertTo-QueueJson1295 @(200, '{"status":"ok","activeStreams":1,"pendingRequests":0}'))
        try {
            $fake.Ready | Should -BeTrue
            $h = Get-ClaudishProxyHealthFromDoors -Doors @($fake.Url, 'http://127.0.0.1:1', 'http://127.0.0.2:1')
            $h.ActiveStreams | Should -Be 1
            $h.Door | Should -Be $fake.Url
            (Get-HealthCount1295 $fake) | Should -Be 1

            # End to end on the DERIVED list: base-url.txt names the host that
            # answers, so the drain reads the count and says which door served.
            $probeHome = New-SandboxHome1295 'home-1295-first' 'http://127.0.0.1'
            Reset-DrainFixture1295
            Set-PortFixture1295 $fake.Port
            $r = Invoke-ClaudishDrainedRestart -Reason 'pin-1295-first' -ProbeClaudishHome $probeHome -MaxWait 4 -ObserveSec 8 -PollSec 1
            $r | Should -BeTrue
            $log = Get-DrainLogText
            $log | Should -Match "probe doors for container 'claudish-proxy' .*http://127\.0\.0\.1:$($fake.Port)"
            $log | Should -Match "restarting at 1 in flight \(quietest seen: 1\) via http://127\.0\.0\.1:$($fake.Port)"
            $log | Should -Not -Match 'restarting without drain'
            $log | Should -Match 'OUTCOME success'
        } finally {
            Remove-FakeHealth1295 $fake
        }
    }

    It 'E. a 503 stalled body is an answer from whichever door carries it (AC1d)' {
        $fake = New-FakeHealth1295 -QueueJson (ConvertTo-QueueJson1295 @(503, '{"status":"stalled","activeStreams":2,"pendingRequests":3}'))
        try {
            $fake.Ready | Should -BeTrue
            $h = Get-ClaudishProxyHealthFromDoors -Doors @('http://127.0.0.1:1', $fake.Url)
            $h | Should -Not -BeNullOrEmpty
            $h.Status | Should -Be 'stalled'
            $h.ActiveStreams | Should -Be 2
            $h.PendingRequests | Should -Be 3
            $h.Door | Should -Be $fake.Url
        } finally {
            Remove-FakeHealth1295 $fake
        }
    }

    It 'F. end to end: a dead first door no longer means an undrained restart (AC1a)' {
        $fake = New-FakeHealth1295 -QueueJson (ConvertTo-QueueJson1295 @(200, '{"status":"ok","activeStreams":1,"pendingRequests":0}'))
        try {
            $fake.Ready | Should -BeTrue
            $probeHome = New-SandboxHome1295 'home-1295-door2' 'http://no-such-host.invalid'
            Reset-DrainFixture1295
            Set-PortFixture1295 $fake.Port
            $r = Invoke-ClaudishDrainedRestart -Reason 'pin-1295-door2' -ProbeClaudishHome $probeHome -MaxWait 4 -ObserveSec 8 -PollSec 1
            $r | Should -BeTrue
            $log = Get-DrainLogText
            $log | Should -Match "probe doors for container 'claudish-proxy' .*http://no-such-host\.invalid:$($fake.Port)"
            $log | Should -Not -Match 'restarting without drain'
            # The count line names the door that answered -- never the dead one.
            $log | Should -Match "started at 1 stream\(s\).* via http://(?!no-such-host)"
            $log | Should -Match "via http://[^ ]+:$($fake.Port)"
            $log | Should -Match 'OUTCOME success'
        } finally {
            Remove-FakeHealth1295 $fake
        }
    }

    # ---------------------------------------------------------------- #1310
    Context 'the three other drain paths walk the door list (#1310 point 1)' {
        It 'A. the freeze state is read from the first door that answers' {
            $fake = New-FakeHealth1295 -QueueJson (ConvertTo-QueueJson1295 @(200, '{"status":"ok","admissionFreeze":"flag","activeStreams":0,"pendingRequests":0}'))
            try {
                $fake.Ready | Should -BeTrue
                (Get-DrainFreezeProxyState -Doors @('http://127.0.0.1:1')) | Should -BeNullOrEmpty
                (Get-DrainFreezeProxyState -Url 'http://127.0.0.1:1' -Doors @('http://127.0.0.1:1', $fake.Url)) | Should -Be 'flag'
            } finally {
                Remove-FakeHealth1295 $fake
            }
        }

        It 'B. the rollback probe reads the door list, not one address' {
            $script:RollbackDoors1310 = $null
            $orig = (Get-Command Get-ClaudishProxyHealthFromDoors).ScriptBlock
            try {
                Set-Item -Path Function:\Get-ClaudishProxyHealthFromDoors -Value {
                    param($Doors)
                    $script:RollbackDoors1310 = @($Doors)
                    return [pscustomobject]@{ ActiveStreams = 4; PendingRequests = 0; Status = 'ok' }
                }
                $prev = $ErrorActionPreference
                $ErrorActionPreference = 'Continue'
                Reset-DrainFixture1295
                [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'inspect_out.txt'), "false", (New-Object System.Text.ASCIIEncoding))
                $r = Invoke-DrainRollback -Reason 'pin-1310-rollback' -Container 'claudish-proxy' -Url 'http://127.0.0.1:1' -Doors @('http://127.0.0.1:1', 'http://192.0.2.7:3000')
                $ErrorActionPreference = $prev
                $r | Should -Be 'started'
                ($script:RollbackDoors1310 -join ',') | Should -Be 'http://127.0.0.1:1,http://192.0.2.7:3000'
                (Get-DrainLogText) | Should -Match 'ROLLBACK started claudish-proxy — health ok \(activeStreams=4\)'
            } finally {
                Set-Item -Path Function:\Get-ClaudishProxyHealthFromDoors -Value $orig
            }
        }

        It 'C. end to end: the tick gets the door that answers, not the dead first one' {
            $fake = New-FakeHealth1295 -QueueJson (ConvertTo-QueueJson1295 @(200, '{"status":"ok","activeStreams":1,"pendingRequests":0}'))
            $script:TickHealthUrl1310 = $null
            $origTick = (Get-Command Invoke-DrainFailoverEventsTick).ScriptBlock
            try {
                $fake.Ready | Should -BeTrue
                Set-Item -Path Function:\Invoke-DrainFailoverEventsTick -Value {
                    param($CollectorPath, $Container, $ClaudishHome, $TimeoutSec, $HealthUrl)
                    $script:TickHealthUrl1310 = [string]$HealthUrl
                }
                $probeHome = New-SandboxHome1295 'home-1310-tick' 'http://no-such-host.invalid'
                Reset-DrainFixture1295
                Set-PortFixture1295 $fake.Port
                $r = Invoke-ClaudishDrainedRestart -Reason 'pin-1310-tick' -ProbeClaudishHome $probeHome -MaxWait 4 -ObserveSec 8 -PollSec 1 -FailoverTickCollectorPath (Join-Path $script:ShimDir 'no-collector')
                $r | Should -BeTrue
                (Get-DrainLogText) | Should -Match 'OUTCOME success'
                $script:TickHealthUrl1310 | Should -Not -BeNullOrEmpty
                $script:TickHealthUrl1310 | Should -Not -Match 'no-such-host'
                $script:TickHealthUrl1310 | Should -Match ":$($fake.Port)/health$"
            } finally {
                Set-Item -Path Function:\Invoke-DrainFailoverEventsTick -Value $origTick
                Remove-FakeHealth1295 $fake
            }
        }
    }
}

Describe 'the interrupted-run detector reads the detached capture (#1299)' {
    # #1299 — the 29/11 shape. A holder that refuses write handles sat on
    # drain.log for the whole run: 11 of the child's 13 lines were refused
    # (0x80070020), so the journal ends on RECREATE with no OUTCOME, and the
    # next -Recreate declared a HEALTHY run "killed mid-compose". The run's
    # own capture (drain-detach-<stamp>-<pid>.out.log) carried the verdict:
    # `OUTCOME success` at 23:14:55. The detector now reads it before
    # declaring an interruption.
    #
    # The capture is matched BY CONTENT, never by file name: the name holds
    # the LAUNCHER's pid (the parent) while the `START pid N` line inside it
    # holds the CHILD's. Measured on the 29/11 run: file
    # `drain-detach-20261129-230852-45368.out.log`, line `START pid 13904`.
    # The link between journal and capture is the RECREATE LINE ITSELF: the
    # capture must carry this journal's last RECREATE message, message for
    # message (the timestamp and the DRAINLOG-FALLBACK prefix are dressing).

    BeforeAll {
        $script:Cap1299 = Join-Path $script:TestDir 'capture-1299'
        New-Item -ItemType Directory -Path $script:Cap1299 -Force | Out-Null
        # The suite's detector must read the SANDBOX captures, never the
        # production ones under ~/.claudish (same discipline as $LogPath).
        $script:SaveCaptureDir = $DrainCaptureDir
        $DrainCaptureDir = $script:Cap1299

        function Write-Capture1299 {
            # A capture file, named like the real ones (the name's pid is the
            # LAUNCHER's — deliberately NOT the child's).
            param([string]$Name, [string[]]$Lines)
            $path = Join-Path $script:Cap1299 $Name
            [System.IO.File]::WriteAllText($path, (($Lines -join "`n") + "`n"), (New-Object System.Text.UTF8Encoding($false)))
            return $path
        }

        function Reset-Capture1299 {
            Get-ChildItem -LiteralPath $script:Cap1299 -File -ErrorAction SilentlyContinue | Remove-Item -Force -ErrorAction SilentlyContinue
        }
    }
    AfterAll { $DrainCaptureDir = $script:SaveCaptureDir }
    BeforeEach { Reset-Capture1299 }

    It 'a journal that lost its OUTCOME line is read as COMPLETED, not interrupted (AC1)' {
        # The journal of the 29/11 run, in the shape the refusing holder left
        # it: START, RECREATE, then nothing. No OUTCOME.
        $recreate = "RECREATE (deploy de7dcd83 rebuild): Container claudish-sidecar Recreated"
        [System.IO.File]::WriteAllText($script:TestLog, (
            "[2026-11-29 23:08:53] START pid 13904 - drained restart begins`n" +
            "[2026-11-29 23:08:53] $recreate`n"), (New-Object System.Text.UTF8Encoding($false)))
        # The capture of the SAME run: its own RECREATE line, then the
        # OUTCOME the journal never received.
        Write-Capture1299 -Name 'drain-detach-20261129-230852-45368.out.log' -Lines @(
            '[2026-11-29 23:08:53] START pid 13904 - drained restart begins (reason: deploy)',
            "[2026-11-29 23:08:53] $recreate",
            'drain log write failed after 33 tries over 2034 ms (refused by another handle): cannot access the file',
            '[2026-11-29 23:14:55] OUTCOME success (deploy: compose up -d returned; /health answering)')

        $r = Invoke-ClaudishDrainedRestart -Reason 'pin-1299-completed' -Url 'http://127.0.0.1:1' -Recreate
        $r | Should -BeFalse
        $log = Get-DrainLogText
        $log | Should -Match 'PREVIOUS RUN COMPLETED' -Because 'the capture carries the OUTCOME the journal lost: the run finished'
        $log | Should -Not -Match 'PREVIOUS RUN INTERRUPTED' -Because 'a completed run is NOT a killed run'
        $log | Should -Match 'OUTCOME success' -Because 'the capture says the run succeeded, and the verdict is said'
    }

    It 'the DRAINLOG-FALLBACK form of the OUTCOME also rescues the verdict (AC1)' {
        # The refused line reaches the capture MARKED, with the prefix. The
        # detector must read that form too — it is the form the 29/11 run
        # actually produced.
        $recreate = "RECREATE (deploy): Container claudish-sidecar Started"
        [System.IO.File]::WriteAllText($script:TestLog, (
            "[2026-11-29 23:14:26] START pid 777 - drained restart begins`n" +
            "[2026-11-29 23:14:26] $recreate`n"), (New-Object System.Text.UTF8Encoding($false)))
        Write-Capture1299 -Name 'drain-detach-20261129-231426-9001.out.log' -Lines @(
            '[2026-11-29 23:14:26] START pid 777 - drained restart begins (reason: deploy)',
            "[2026-11-29 23:14:26] $recreate",
            'DRAINLOG-FALLBACK [2026-11-29 23:14:55] OUTCOME success (deploy: compose up -d returned)')

        $r = Invoke-ClaudishDrainedRestart -Reason 'pin-1299-fallback' -Url 'http://127.0.0.1:1' -Recreate
        $r | Should -BeFalse
        $log = Get-DrainLogText
        $log | Should -Match 'PREVIOUS RUN COMPLETED' -Because 'the marked fallback copy of the OUTCOME is the same verdict'
        $log | Should -Not -Match 'PREVIOUS RUN INTERRUPTED'
    }

    It 'a capture WITHOUT an OUTCOME leaves the interruption verdict standing (AC1, the control)' {
        # The 09:35Z shape: the run was really killed mid-compose. Its capture
        # exists and carries the RECREATE, but no OUTCOME — because there
        # was none. The rescue must NOT fire.
        $recreate = "RECREATE (manual): compose-stopping-old-container"
        [System.IO.File]::WriteAllText($script:TestLog, (
            "[2026-09-23 11:35:54] START pid 4242 - drained restart begins`n" +
            "[2026-09-23 11:35:54] $recreate`n"), (New-Object System.Text.UTF8Encoding($false)))
        Write-Capture1299 -Name 'drain-detach-20260923-113500-111.out.log' -Lines @(
            '[2026-09-23 11:35:54] START pid 4242 - drained restart begins (reason: manual)',
            "[2026-09-23 11:35:54] $recreate")

        $r = Invoke-ClaudishDrainedRestart -Reason 'pin-1299-killed' -Url 'http://127.0.0.1:1' -Recreate
        $r | Should -BeFalse
        $log = Get-DrainLogText
        $log | Should -Match 'PREVIOUS RUN INTERRUPTED' -Because 'no OUTCOME anywhere: the run really was killed'
        $log | Should -Not -Match 'PREVIOUS RUN COMPLETED'
    }

    It 'a STALE capture of an EARLIER run cannot rescue this one (the link is the RECREATE line)' {
        # The trap a name-based lookup would fall into: an old capture is
        # still on disk and carries an OUTCOME, but of an EARLIER run (its own
        # RECREATE line, a different message). Rescuing this run with it would
        # be inventing a verdict.
        [System.IO.File]::WriteAllText($script:TestLog, (
            "[2026-11-29 23:20:00] START pid 555 - drained restart begins`n" +
            "[2026-11-29 23:20:00] RECREATE (deploy NEW): Container claudish-sidecar Recreated`n"), (New-Object System.Text.UTF8Encoding($false)))
        Write-Capture1299 -Name 'drain-detach-20261129-230852-45368.out.log' -Lines @(
            '[2026-11-29 23:08:53] START pid 13904 - drained restart begins (reason: deploy)',
            '[2026-11-29 23:08:53] RECREATE (deploy OLD): Container claudish-sidecar Recreated',
            '[2026-11-29 23:14:55] OUTCOME success (deploy OLD: compose up -d returned)')

        $r = Invoke-ClaudishDrainedRestart -Reason 'pin-1299-stale' -Url 'http://127.0.0.1:1' -Recreate
        $r | Should -BeFalse
        $log = Get-DrainLogText
        $log | Should -Match 'PREVIOUS RUN INTERRUPTED' -Because 'the capture belongs to another run'
        $log | Should -Not -Match 'PREVIOUS RUN COMPLETED'
    }

    It 'a capture of another CHILD is not this run s capture, even with the same RECREATE message' {
        # The pid constraint: two runs can carry the same RECREATE message
        # (the compose line is the same text). The capture must also be the
        # CHILD the journal names.
        $recreate = "RECREATE (deploy): Container claudish-sidecar Recreated"
        [System.IO.File]::WriteAllText($script:TestLog, (
            "[2026-11-29 23:08:53] START pid 13904 - drained restart begins`n" +
            "[2026-11-29 23:08:53] $recreate`n"), (New-Object System.Text.UTF8Encoding($false)))
        Write-Capture1299 -Name 'drain-detach-20261129-230852-45368.out.log' -Lines @(
            '[2026-11-29 23:08:53] START pid 8888 - a DIFFERENT child',
            "[2026-11-29 23:08:53] $recreate",
            '[2026-11-29 23:14:55] OUTCOME success (someone else s run)')

        $r = Invoke-ClaudishDrainedRestart -Reason 'pin-1299-otherchild' -Url 'http://127.0.0.1:1' -Recreate
        $r | Should -BeFalse
        $log = Get-DrainLogText
        $log | Should -Match 'PREVIOUS RUN INTERRUPTED' -Because 'the capture belongs to another child'
        $log | Should -Not -Match 'PREVIOUS RUN COMPLETED'
    }

    It 'several RECREATE lines: the capture is matched on the journal s LAST one' {
        # A real recreate writes SEVERAL RECREATE lines — compose echoes one
        # per container event (Recreating, Recreated, Starting, Started).
        # The journal keeps only the ones that landed, and the detector asks
        # about the LAST of them; the capture keeps them all. So a journal
        # whose last RECREATE is the run's 4th line must still be rescued
        # (the message is what identifies the line; the earlier RECREATE
        # lines of the same run must not be mistaken for it).
        $recreate = "RECREATE (deploy): Container claudish-sidecar Started"
        [System.IO.File]::WriteAllText($script:TestLog, (
            "[2026-11-29 23:14:26] START pid 13904 - drained restart begins`n" +
            "[2026-11-29 23:14:26] RECREATE (deploy): Container claudish-sidecar Recreating`n" +
            "[2026-11-29 23:14:26] $recreate`n"), (New-Object System.Text.UTF8Encoding($false)))
        Write-Capture1299 -Name 'drain-detach-20261129-231426-45368.out.log' -Lines @(
            '[2026-11-29 23:14:26] START pid 13904 - drained restart begins (reason: deploy)',
            '[2026-11-29 23:14:26] RECREATE (deploy): Container claudish-sidecar Recreating',
            "[2026-11-29 23:14:26] $recreate",
            '[2026-11-29 23:14:55] OUTCOME success (deploy: compose up -d returned)')

        $r = Invoke-ClaudishDrainedRestart -Reason 'pin-1299-several' -Url 'http://127.0.0.1:1' -Recreate
        $r | Should -BeFalse
        $log = Get-DrainLogText
        $log | Should -Match 'PREVIOUS RUN COMPLETED' -Because 'the capture carries the OUTCOME after the journal last RECREATE'
        $log | Should -Not -Match 'PREVIOUS RUN INTERRUPTED'
    }

    It 'two captures with the same RECREATE text: the anchored one commits to its answer, no fall-through to an older run' {
        # CR #1307: `return $null` after an anchored capture that has no
        # OUTCOME is what stops the walk. Mutated to `continue`, the walk
        # falls through to an OLDER capture of an earlier run that happens
        # to carry the same RECREATE text and an OUTCOME, and a killed run
        # would be rescued by somebody else's verdict. Captures are walked
        # newest first, so this run's capture is anchored, and it commits.
        # The older run carries the SAME child pid: pids are reused, and a
        # capture is kept 7 days. Without that, the pid constraint would
        # stop the fall-through on its own and the commit would stay unpinned
        # (measured: `continue` was green until the pids were made equal).
        $recreate = "RECREATE (deploy): Container claudish-sidecar Started"
        [System.IO.File]::WriteAllText($script:TestLog, (
            "[2026-11-30 10:00:00] START pid 222 - drained restart begins`n" +
            "[2026-11-30 10:00:00] $recreate`n"), (New-Object System.Text.UTF8Encoding($false)))
        # The EARLIER run's capture: same RECREATE text, and it finished.
        $older = Write-Capture1299 -Name 'drain-detach-20261129-090000-111.out.log' -Lines @(
            '[2026-11-29 09:00:00] START pid 222 - drained restart begins (reason: deploy)',
            "[2026-11-29 09:00:00] $recreate",
            '[2026-11-29 09:05:00] OUTCOME success (deploy: compose up -d returned)')
        # THIS run's capture, newest: same text, and it never reached an OUTCOME.
        $newer = Write-Capture1299 -Name 'drain-detach-20261130-100000-333.out.log' -Lines @(
            '[2026-11-30 10:00:00] START pid 222 - drained restart begins (reason: deploy)',
            "[2026-11-30 10:00:00] $recreate")
        # The walk order is by LastWriteTime: state it, do not hope for it.
        [System.IO.File]::SetLastWriteTime($older, [datetime]'2026-11-29T09:05:00')
        [System.IO.File]::SetLastWriteTime($newer, [datetime]'2026-11-30T10:00:30')

        $r = Invoke-ClaudishDrainedRestart -Reason 'pin-1299-commit' -Url 'http://127.0.0.1:1' -Recreate
        $r | Should -BeFalse
        $log = Get-DrainLogText
        $log | Should -Match 'PREVIOUS RUN INTERRUPTED' -Because 'the anchored capture is this run s, and it has no OUTCOME'
        $log | Should -Not -Match 'PREVIOUS RUN COMPLETED' -Because 'an older run s OUTCOME must not stand in for this one'
    }

    It 'a journal that lost its START line too is still rescued: no pid to check, the RECREATE line alone links' {
        # CR #1307: `if ($ChildPid -gt 0)` — the branch where the journal
        # carries NO `START pid N` before its last RECREATE (that line was
        # refused as well). The pid constraint is skipped; the RECREATE link
        # is the whole link.
        $recreate = "RECREATE (deploy): Container claudish-sidecar Started"
        [System.IO.File]::WriteAllText($script:TestLog, (
            "[2026-11-30 11:00:00] $recreate`n"), (New-Object System.Text.UTF8Encoding($false)))
        Write-Capture1299 -Name 'drain-detach-20261130-110000-444.out.log' -Lines @(
            "[2026-11-30 11:00:00] $recreate",
            '[2026-11-30 11:04:00] OUTCOME success (deploy: compose up -d returned)')

        $r = Invoke-ClaudishDrainedRestart -Reason 'pin-1299-nopid' -Url 'http://127.0.0.1:1' -Recreate
        $r | Should -BeFalse
        $log = Get-DrainLogText
        $log | Should -Match 'PREVIOUS RUN COMPLETED' -Because 'with no pid in the journal the RECREATE line is the link, and the capture carries it then an OUTCOME'
        $log | Should -Not -Match 'PREVIOUS RUN INTERRUPTED'
    }

    It 'a journal with no START line and a capture of ANOTHER run is not rescued (ChildPid 0, the control)' {
        # The other half of the `ChildPid -gt 0` branch: without a pid the
        # RECREATE line is the only link, so a capture that does not carry
        # THIS journal's RECREATE text cannot rescue it.
        [System.IO.File]::WriteAllText($script:TestLog, (
            "[2026-11-30 11:00:00] RECREATE (deploy): Container claudish-sidecar Stopped`n"), (New-Object System.Text.UTF8Encoding($false)))
        Write-Capture1299 -Name 'drain-detach-20261130-110000-444.out.log' -Lines @(
            '[2026-11-30 10:59:00] START pid 444 - drained restart begins (reason: deploy)',
            '[2026-11-30 11:00:00] RECREATE (deploy): Container claudish-sidecar Started',
            '[2026-11-30 11:04:00] OUTCOME success (deploy: compose up -d returned)')

        $r = Invoke-ClaudishDrainedRestart -Reason 'pin-1299-nopid-ctl' -Url 'http://127.0.0.1:1' -Recreate
        $r | Should -BeFalse
        $log = Get-DrainLogText
        $log | Should -Match 'PREVIOUS RUN INTERRUPTED'
        $log | Should -Not -Match 'PREVIOUS RUN COMPLETED'
    }

    It 'no capture at all leaves the interruption verdict standing (AC1, the no-evidence control)' {        # Nothing on disk to read: the verdict is the legacy one. The rescue
        # is additive, never a replacement.
        [System.IO.File]::WriteAllText($script:TestLog, (
            "[2026-09-23 11:35:54] START pid 4242 - drained restart begins`n" +
            "[2026-09-23 11:35:54] RECREATE (manual): compose-stopping-old-container`n"), (New-Object System.Text.UTF8Encoding($false)))

        $r = Invoke-ClaudishDrainedRestart -Reason 'pin-1299-nocapture' -Url 'http://127.0.0.1:1' -Recreate
        $r | Should -BeFalse
        $log = Get-DrainLogText
        $log | Should -Match 'PREVIOUS RUN INTERRUPTED'
        $log | Should -Not -Match 'PREVIOUS RUN COMPLETED'
    }

    It 'the journal itself carrying an OUTCOME still means no interruption, and no capture is consulted (AC1)' {
        # The pre-#1299 behaviour, unchanged: a journal that DID receive its
        # OUTCOME is quiet. The rescue only fires on the lost-line shape.
        [System.IO.File]::WriteAllText($script:TestLog, (
            "[2026-09-23 10:00:00] START pid 31337 - drained restart begins`n" +
            "[2026-09-23 10:00:00] RECREATE (manual): started`n" +
            "[2026-09-23 10:01:00] OUTCOME success (deploy)`n"), (New-Object System.Text.UTF8Encoding($false)))

        $r = Invoke-ClaudishDrainedRestart -Reason 'pin-1299-journalok' -Url 'http://127.0.0.1:1' -Recreate
        $r | Should -BeFalse
        $log = Get-DrainLogText
        $log | Should -Not -Match 'PREVIOUS RUN INTERRUPTED'
        $log | Should -Not -Match 'PREVIOUS RUN COMPLETED'
    }

    It 'the writer still shares WRITE with another drain: two journals, one file (the #1299 coverage item)' {
        # The rationale pinned: FileShare.ReadWrite lets a SECOND writer
        # open the journal. The 04:00 scheduled drain and the watchdog's own
        # drained restart can overlap on a seat, and a journal that refused
        # the second writer would lose a whole run's lines to a sharing
        # violation it caused itself.
        # The mutant to kill: FileShare.ReadWrite -> FileShare.Read.
        $path = Join-Path $script:TestDir 'journal-share-mode.log'
        [System.IO.File]::WriteAllText($path, '', (New-Object System.Text.UTF8Encoding($false)))
        # Writer #1 opens the journal the way Add-DrainLogLine does, and
        # KEEPS it open — the window in which writer #2 tries.
        $first = New-Object System.IO.FileStream($path, [System.IO.FileMode]::Append, [System.IO.FileAccess]::Write, [System.IO.FileShare]::ReadWrite)
        try {
            $second = $null
            $refused = $false
            try {
                $second = New-Object System.IO.FileStream($path, [System.IO.FileMode]::Append, [System.IO.FileAccess]::Write, [System.IO.FileShare]::ReadWrite)
            } catch {
                $refused = $true
            } finally {
                if ($second) { $second.Dispose() }
            }
            $refused | Should -BeFalse -Because 'a second drain on the same seat must be able to write the same journal'
        } finally {
            $first.Dispose()
        }
        # Positive control: the reader direction is already pinned by the
        # #1278 Describe (a following tail). Here the OTHER side of the
        # share mode is what is at stake, so the control is that the SAME
        # two handles are refused when the share mode forbids writing.
        $first2 = New-Object System.IO.FileStream($path, [System.IO.FileMode]::Append, [System.IO.FileAccess]::Write, [System.IO.FileShare]::Read)
        try {
            $second2 = $null
            $refused2 = $false
            try {
                $second2 = New-Object System.IO.FileStream($path, [System.IO.FileMode]::Append, [System.IO.FileAccess]::Write, [System.IO.FileShare]::ReadWrite)
            } catch {
                $refused2 = $true
            } finally {
                if ($second2) { $second2.Dispose() }
            }
            $refused2 | Should -BeTrue -Because 'FileShare.Read forbids a second writer — that is WHY the writer shares ReadWrite'
        } finally {
            $first2.Dispose()
        }
        # And the source pins the share mode, so a mutation of the literal
        # in the script is caught by the suite, not only by this shape.
        # Anchored on the WRITER's open (FileAccess]::Write), not on
        # FileShare]::ReadWrite alone: the script carries two ReadWrite
        # opens (the writer here, a reader in Get-WatchLogAddition), so an
        # unanchored match would stay green on a writer mutated to Read.
        $writerOpen = @(Get-Content -LiteralPath $script:DrainScript |
            Where-Object { $_ -match 'FileStream\(' -and $_ -match 'FileAccess\]::Write' })
        $writerOpen.Count | Should -Be 1 -Because 'the journal writer opens the file once'
        $writerOpen[0] | Should -Match ([regex]::Escape('[System.IO.FileShare]::ReadWrite')) -Because 'a second drain on the same seat must be able to write the same journal'
        $writerOpen[0] | Should -Not -Match ([regex]::Escape('[System.IO.FileShare]::Read]')) -Because 'FileShare.Read forbids the second writer — the literal must be ReadWrite'
    }

    It 'AC2: a REAL detached child, its capture redirected, feeds the verdict' {
        # AC2 — #1294's It3 proved the information stream only (that a line
        # reaches stdout). Here the whole path is exercised: a REAL child,
        # launched through Start-DrainDetached, whose stdout is REDIRECTED to
        # a per-run `drain-detach-<stamp>-<pid>.out.log`, whose journal
        # loses the OUTCOME line to a refusing holder, and whose capture
        # carries it. The next -Recreate must read that capture and call the
        # run COMPLETED.
        #
        # The child is a fixture, not the drain (zero docker, as everywhere
        # in this suite). It writes the same lines the drain writes — START,
        # RECREATE, OUTCOME — and it ECHOES each of them, because
        # Write-DrainLog echoes every line it writes (that echo is what
        # fills the capture). The OUTCOME append is REFUSED by a holder
        # open FileShare.Read: the line survives only in stdout, marked
        # DRAINLOG-FALLBACK — the 29/11 shape, reproduced.
        [System.IO.File]::WriteAllText($script:TestLog, '', (New-Object System.Text.UTF8Encoding($false)))
        $fixture = Join-Path $script:TestDir 'child-1299.ps1'
        $body = @'
param([string]$WatchLog)
function Say([string]$Msg) {
    # The drain's writer shape: append to the journal, then echo the line
    # (the echo is what fills the per-run capture).
    Add-Content -LiteralPath $WatchLog -Value $Msg
    Write-Host $Msg
}
$ts = Get-Date -Format 'yyyy-MM-dd HH:mm:ss'
Say ("[{0}] START pid {1} - drained restart begins (reason: pin-1299)" -f $ts, $PID)
Say ("[{0}] RECREATE (pin-1299): Container claudish-sidecar Recreated" -f $ts)
# Now take the journal with a share mode that refuses every writer: the
# OUTCOME append that follows is refused, exactly like the 29/11 run.
$hold = [System.IO.File]::Open($WatchLog, [System.IO.FileMode]::Open, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::Read)
try {
    $outcome = ("[{0}] OUTCOME success (pin-1299: compose up -d returned)" -f $ts)
    try { Add-Content -LiteralPath $WatchLog -Value $outcome -ErrorAction Stop } catch { }
    # The refused line is handed over to stdout, MARKED (#1278).
    Write-Host ("DRAINLOG-FALLBACK {0}" -f $outcome)
} finally {
    $hold.Dispose()
}
'@
        [System.IO.File]::WriteAllText($fixture, $body, (New-Object System.Text.UTF8Encoding($true)))

        # The child's journal is the SUITE's journal (the detector reads it),
        # and its capture lands where the detector looks (the sandbox home
        # the BeforeAll bound).
        $argStr = Join-DrainDetachArguments (@('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $fixture, '-WatchLog', $script:TestLog))
        $r = Start-DrainDetached -ArgumentString $argStr -ClaudishHomeDir $script:Cap1299 -WatchLogPath $script:TestLog -TimeoutSec 25
        $r.Ok | Should -BeTrue -Because 'the child proved life with its START line'
        # The child is short-lived; wait for it so its capture is complete.
        $deadline = (Get-Date).AddSeconds(20)
        while ((Get-Date) -lt $deadline) {
            if (-not (Get-Process -Id $r.ChildPid -ErrorAction SilentlyContinue)) { break }
            Start-Sleep -Milliseconds 100
        }
        $capture = $r.StdoutPath
        (Test-Path -LiteralPath $capture) | Should -BeTrue -Because 'Start-DrainDetached redirects the child stdout to a per-run capture'
        $capText = Get-Content -LiteralPath $capture -Raw
        $capText | Should -Match 'OUTCOME success' -Because 'the refused journal line survives in the capture'
        $capText | Should -Match 'RECREATE \(pin-1299\)' -Because 'the capture carries the RECREATE line the detector anchors on'

        # The journal: START + RECREATE, and NO OUTCOME (the holder refused
        # it). That is the #1299 shape, produced by a real child.
        $journal = Get-Content -LiteralPath $script:TestLog -Raw
        $journal | Should -Match 'RECREATE \(pin-1299\)' -Because 'the journal saw the gesture'
        $journal | Should -Not -Match 'OUTCOME success' -Because 'the holder refused the OUTCOME append: the journal does not have it'

        $r2 = Invoke-ClaudishDrainedRestart -Reason 'pin-1299-realchild' -Url 'http://127.0.0.1:1' -Recreate
        $r2 | Should -BeFalse
        $log = Get-DrainLogText
        $log | Should -Match 'PREVIOUS RUN COMPLETED' -Because 'the REAL child capture, redirected by Start-DrainDetached, carries the OUTCOME'
        $log | Should -Not -Match 'PREVIOUS RUN INTERRUPTED'
    }
}

<#
    #1466 — "only on a zero": a conditional ACK can be honoured.

    The default drain always lands: a true-zero wait, then the quietest
    moment it can find. That is right for the nightly restart (a busy night
    must not keep the old process up) and wrong for a gesture whose consent
    is "only on a zero". Measured po-2024, 06/12 20:24-20:31Z (drain.log,
    run 711-canon-0612-minimax-first): no zero within 300 s, quietest 1
    stream with 2 clients still awaiting their first byte, the adaptive
    phase landed at 334 s with 1 stream in flight, and the terminal line
    read OUTCOME success — nothing said the condition had been missed.

    -RequireZero: the WHOLE budget is the zero wait, and a run that sees no
    true zero performs no gesture at all — not one docker call, no freeze —
    one `OUTCOME aborted` line, and the standalone form exits 2.

    HOW THE STUB WORKS: the #1291 shape (Get-ClaudishProxyHealth is the one
    reader, #1265). A series is popped one value per read; an int is a
    stream count with nothing pending, an object carries both counters
    (#1262), an exhausted series answers $null ("no signal"). Each It
    re-arms its own.

    The REAL children (the exit code, -Detach) cannot have the reader
    shadowed across a process boundary: they get a real HTTP listener that
    answers a constant busy document, so their wait can never find a zero.
#>
Describe 'Invoke-ClaudishDrainedRestart — -RequireZero, the gesture only on a true zero (#1466)' {
    BeforeAll {
        $script:OrigHealthProbe1466 = (Get-Command Get-ClaudishProxyHealth).ScriptBlock
        $script:HealthSeries1466 = @()
        function Get-ClaudishProxyHealth {
            param([string]$Url = $ProxyUrl)
            # #1466 — while a wait is on, every read also watches the #306
            # flag: an aborted run must never have taken the freeze, not
            # even between two polls, where an end-state assertion cannot
            # look. Inert unless an It names the flag it watches.
            if ($script:WatchFreezeFlag1466 -and (Test-Path -LiteralPath $script:WatchFreezeFlag1466)) { $script:FlagSeenDuringWait1466 = $true }
            if ($script:HealthSeries1466.Count -gt 0) {
                $v = $script:HealthSeries1466[0]
                if ($script:HealthSeries1466.Count -gt 1) {
                    $script:HealthSeries1466 = $script:HealthSeries1466[1..($script:HealthSeries1466.Count - 1)]
                } else {
                    $script:HealthSeries1466 = @()
                }
                if ($v -is [int]) {
                    return [pscustomobject]@{ ActiveStreams = $v; PendingRequests = 0; Status = 'ok' }
                }
                return [pscustomobject]@{ ActiveStreams = [int]$v.A; PendingRequests = [int]$v.P; Status = 'ok' }
            }
            return $null
        }
        function Reset-DrainFixture1466 {
            Reset-DrainFixture
            [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'ps_out.txt'), "claudish-proxy running", (New-Object System.Text.ASCIIEncoding))
            $script:HealthSeries1466 = @()
            # #1295 - a probe home without base-url.txt, so the seat's real
            # door list never steers the order: one stub value is one read.
            $script:ProbeHome1466 = Join-Path $script:ShimDir 'probe-home-1466'
            $null = New-Item -ItemType Directory -Force -Path $script:ProbeHome1466
        }
        function New-ConsentHome1466 {
            # #306 consent: with this file present the drain TAKES the freeze
            # for a gesture. Nothing is opted in without it.
            param([string]$Name)
            $home1466 = Join-Path $TestDrive $Name
            $null = New-Item -ItemType Directory -Force -Path $home1466
            [System.IO.File]::WriteAllText((Join-Path $home1466 'drain-freeze.enabled'), 'enabled', (New-Object System.Text.UTF8Encoding($false)))
            return $home1466
        }
        # The two reads the real-child pins do while a child may still be
        # appending: FileShare ReadWrite, so the poller never refuses the
        # writer (#1230's measured shape).
        function Read-SharedRaw1466 {
            param([string]$Path)
            if (-not (Test-Path -LiteralPath $Path)) { return '' }
            $fs = $null
            try {
                $fs = [System.IO.File]::Open($Path, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::ReadWrite)
                $sr = New-Object System.IO.StreamReader($fs)
                return $sr.ReadToEnd()
            } catch {
                return ''
            } finally {
                if ($fs) { $fs.Dispose() }
            }
        }
        # A real /health for the REAL children: a constant busy document.
        function New-FakeBusyProxy1466 {
            param([int]$ActiveStreams = 3)
            $attempts = 3
            for ($attempt = 1; $attempt -le $attempts; $attempt++) {
                # An EPHEMERAL port per fixture plus a per-instance NONCE
                # echoed by /__nonce: readiness proves it reached ITS OWN
                # listener (#351) - a foreign 200 can never pass for ours.
                $probe = [System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::Loopback, 0)
                $probe.Start()
                $port = ([System.Net.IPEndPoint]$probe.LocalEndpoint).Port
                $probe.Stop()
                $nonce = [guid]::NewGuid().ToString('N')
                $url = "http://127.0.0.1:$port"
                $job = Start-Job -ScriptBlock {
                    param($streams, $port, $nonce)
                    $l = [System.Net.HttpListener]::new()
                    $l.Prefixes.Add("http://127.0.0.1:$port/")
                    try { $l.Start() } catch { Write-Output ("BIND-ERR: " + $_.Exception.Message); return }
                    try {
                        while ($true) {
                            # Blocking GetContext on purpose: the Begin/End
                            # form never serves here (measured, #351).
                            $ctx = $l.GetContext()
                            $path = $ctx.Request.Url.AbsolutePath
                            if ($path -eq '/__stop') { $text = '{"stopping":true}' }
                            elseif ($path -eq '/__nonce') { $text = $nonce }
                            else { $text = '{"status":"ok","activeStreams":' + $streams + ',"pendingRequests":0}' }
                            $buf = [System.Text.Encoding]::UTF8.GetBytes($text)
                            $ctx.Response.ContentType = 'application/json'
                            $ctx.Response.ContentLength64 = $buf.Length
                            $ctx.Response.OutputStream.Write($buf, 0, $buf.Length)
                            $ctx.Response.Close()
                            if ($path -eq '/__stop') { break }
                        }
                    } catch { } finally { try { $l.Stop(); $l.Close() } catch { } }
                } -ArgumentList $ActiveStreams, $port, $nonce
                $ready = $false
                for ($i = 0; $i -lt 60; $i++) {
                    try {
                        $resp = Invoke-WebRequest -Uri "$url/__nonce" -TimeoutSec 2 -UseBasicParsing
                        if ("$($resp.Content)" -match $nonce) { $ready = $true; break }
                    } catch { }
                    Start-Sleep -Milliseconds 200
                }
                if ($ready) { return [pscustomobject]@{ Job = $job; Port = $port; Url = $url; Nonce = $nonce } }
                Stop-Job -Job $job -ErrorAction SilentlyContinue
                Remove-Job -Job $job -Force -ErrorAction SilentlyContinue
            }
            throw "fake busy proxy never answered its own nonce after $attempts attempts (#1466)"
        }
        # A COOPERATIVE stop through the listener ITSELF (#351): the job
        # answers /__stop, breaks out and runs its own finally.
        function Remove-FakeBusyProxy1466($fake) {
            if (-not $fake) { return }
            try { $null = Invoke-WebRequest -Uri "$($fake.Url)/__stop" -TimeoutSec 3 -UseBasicParsing } catch { }
            $null = Wait-Job -Job $fake.Job -Timeout 5
            Stop-Job -Job $fake.Job -ErrorAction SilentlyContinue
            Remove-Job -Job $fake.Job -Force -ErrorAction SilentlyContinue
        }
        function New-ChildHome1466 {
            param([string]$Name)
            $home1466 = Join-Path $script:TestDir $Name
            $null = New-Item -ItemType Directory -Force -Path $home1466
            return $home1466
        }
        # A sandboxed real child ALWAYS names both: -ClaudishHome alone
        # leaves the journal at $USERPROFILE\.claudish\drain.log, i.e.
        # PRODUCTION (header note of the script).
        function Invoke-RealChild1466 {
            param([string[]]$ChildArgs)
            $out = & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $script:DrainScript @ChildArgs 2>&1
            return [pscustomobject]@{ ExitCode = $LASTEXITCODE; Text = (@($out) -join "`n") }
        }
    }
    AfterAll {
        Set-Item -Path Function:\Get-ClaudishProxyHealth -Value $script:OrigHealthProbe1466
    }

    It 'never a zero + -RequireZero: no docker call, one OUTCOME aborted naming the window and the quietest sample, $false (AC1)' {
        Reset-DrainFixture1466
        # The seat's 06/12 shape, scaled: busy from the first sample to the
        # last. Default ObserveSec (300) against a 5 s budget is the shape
        # #925 clamps — here nothing may be clamped, the budget is all zero
        # wait.
        $script:HealthSeries1466 = @(6, 6, 6, 6, 6, 6, 6, 6)
        # Consent is GIVEN: an aborted run must still leave no freeze behind.
        $freezeHome = New-ConsentHome1466 -Name 'rq-abort-home'
        # Every /health read of the wait watches the flag: the freeze must
        # not be taken even BETWEEN two polls, where the end-state
        # assertions below cannot look.
        $script:WatchFreezeFlag1466 = Join-Path $freezeHome 'drain-freeze'
        $script:FlagSeenDuringWait1466 = $false

        $r = Invoke-ClaudishDrainedRestart -Reason 'pin-1466-abort' -ProbeClaudishHome $script:ProbeHome1466 -Url 'http://127.0.0.1:1' -MaxWait 5 -PollSec 1 -RequireZero -FreezeClaudishHome $freezeHome
        $r | Should -BeFalse
        $script:FlagSeenDuringWait1466 | Should -BeFalse -Because 'consent was given and the flag was on disk during a read of an aborted wait'
        # reads only (#1295 added `docker port` per drain): nothing was stopped or restarted
        Get-CallsText | Should -Not -Match '(?m)^(?!port )\S'
        $log = Get-DrainLogText
        ([regex]::Matches($log, 'OUTCOME')).Count | Should -Be 1
        $log | Should -Match 'RESTART ABORTED \(pin-1466-abort\): started at 6 stream\(s\), waited 5s, no true zero — quietest was 6 stream\(s\) — nothing restarted \(-RequireZero, #1466\)'
        $log | Should -Match 'OUTCOME aborted \(pin-1466-abort: no zero within 5s, quietest was 6 stream\(s\) — nothing restarted\)'
        # The whole record, for a caller that journals its cycle (#1321).
        $script:DrainOutcome | Should -Be 'aborted: pin-1466-abort: no zero within 5s, quietest was 6 stream(s) — nothing restarted'
        # No quietest-moment phase, no clamp: the zero wait had the whole budget.
        $log | Should -Not -Match 'giving up the zero wait'
        $log | Should -Not -Match 'clamping observe'
        $log | Should -Not -Match 'restarting at'
        $log | Should -Not -Match 'decision->action'
        # The freeze (#306) is taken AFTER the wait: an aborted run never
        # takes one, so nothing is left to release.
        $log | Should -Not -Match 'FREEZE'
        Test-Path -LiteralPath (Join-Path $freezeHome 'drain-freeze') | Should -BeFalse
        $script:DrainFreezeArmed | Should -BeFalse
        $script:DrainPerformed | Should -BeFalse
        $script:DrainCutClients | Should -BeNullOrEmpty
        $script:DrainDeferral | Should -BeNullOrEmpty
        # POSITIVE CONTROL of the watcher: with a flag on disk, the very
        # same read sees it — so the assertion above measured something.
        [System.IO.File]::WriteAllText($script:WatchFreezeFlag1466, 'enabled', (New-Object System.Text.UTF8Encoding($false)))
        $script:FlagSeenDuringWait1466 = $false
        $script:HealthSeries1466 = @(1)
        $null = Get-ClaudishProxyHealth
        $script:FlagSeenDuringWait1466 | Should -BeTrue
        $script:WatchFreezeFlag1466 = $null
        Remove-Item -LiteralPath (Join-Path $freezeHome 'drain-freeze') -Force
    }

    It 'control: the same busy stub WITHOUT the switch still restarts — the nightly drain keeps landing (AC1 regression pin)' {
        Reset-DrainFixture1466
        $script:HealthSeries1466 = @(6, 6, 6, 6, 6, 6, 6, 6, 6, 6)

        $r = Invoke-ClaudishDrainedRestart -Reason 'pin-1466-default' -ProbeClaudishHome $script:ProbeHome1466 -Url 'http://127.0.0.1:1' -MaxWait 6 -PollSec 1
        $r | Should -BeTrue
        Get-CallsText | Should -Match '(?m)^restart -t 120 claudish-proxy'
        $log = Get-DrainLogText
        # The default path is byte-for-byte its old self: the #925 clamp,
        # the give-up, the restart at the quietest sample.
        $log | Should -Match 'clamping observe to 3s'
        $log | Should -Match 'giving up the zero wait, quietest was 6 stream'
        $log | Should -Match 'restarting at 6 in flight'
        $log | Should -Match 'OUTCOME success'
        $log | Should -Not -Match 'OUTCOME aborted'
        $script:DrainOutcome | Should -BeLike 'success:*'
        $script:DrainPerformed | Should -BeTrue
    }

    It '$ObserveSec plays no part: a 3s observe window that would give the zero up at 3s does not, the wait runs its whole budget' {
        Reset-DrainFixture1466
        $script:HealthSeries1466 = @(6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6)

        $r = Invoke-ClaudishDrainedRestart -Reason 'pin-1466-observe' -ProbeClaudishHome $script:ProbeHome1466 -Url 'http://127.0.0.1:1' -MaxWait 8 -ObserveSec 3 -RelaxSec 4 -PollSec 1 -RequireZero
        $r | Should -BeFalse
        Get-CallsText | Should -Not -Match '(?m)^(?!port )\S'
        $log = Get-DrainLogText
        $log | Should -Not -Match 'giving up the zero wait'
        $log | Should -Not -Match 'clamping observe'
        $log | Should -Not -Match 'restarting at'
        $log | Should -Match 'OUTCOME aborted \(pin-1466-observe: no zero within 8s, quietest was 6 stream\(s\) — nothing restarted\)'
        $script:DrainOutcome | Should -BeLike 'aborted: pin-1466-observe:*'
    }

    It '0 streams but a client awaiting its first byte is NOT a zero: the wait holds, and the abort names that client (#1262)' {
        Reset-DrainFixture1466
        # activeStreams 0 on every sample: a counter-blind drain would have
        # found its "zero" on the first poll and cut the waiting client.
        $script:HealthSeries1466 = @(1..8 | ForEach-Object { [pscustomobject]@{ A = 0; P = 1 } })

        $r = Invoke-ClaudishDrainedRestart -Reason 'pin-1466-pending' -ProbeClaudishHome $script:ProbeHome1466 -Url 'http://127.0.0.1:1' -MaxWait 5 -PollSec 1 -RequireZero
        $r | Should -BeFalse
        Get-CallsText | Should -Not -Match '(?m)^(?!port )\S'
        $log = Get-DrainLogText
        $log | Should -Match 'no true zero — quietest was 0 stream\(s\) \+ 1 client\(s\) awaiting their first byte — nothing restarted'
        $log | Should -Match 'OUTCOME aborted \(pin-1466-pending: no zero within 5s, quietest was 0 stream\(s\) — nothing restarted\)'
        $log | Should -Not -Match 'restarting at'
    }

    It 'the signal lost mid-wait: the same abort — a zero nobody can see is not a zero' {
        Reset-DrainFixture1466
        # w0 = the initial sample, then one value per poll: w1 and w2 answer
        # 6, the poll at w3 finds every door silent.
        $script:HealthSeries1466 = @(6, 6, 6)

        $r = Invoke-ClaudishDrainedRestart -Reason 'pin-1466-lost' -ProbeClaudishHome $script:ProbeHome1466 -Url 'http://127.0.0.1:1' -MaxWait 8 -PollSec 1 -RequireZero
        $r | Should -BeFalse
        Get-CallsText | Should -Not -Match '(?m)^(?!port )\S'
        $log = Get-DrainLogText
        $log | Should -Match 'RESTART ABORTED \(pin-1466-lost\): lost the activeStreams signal after 3s'
        $log | Should -Match 'OUTCOME aborted \(pin-1466-lost: /health signal lost after 3s — no zero observed, nothing restarted\)'
        # The default path PROCEEDS undrained on a lost signal; this one does not.
        $log | Should -Not -Match 'proceeding'
        $log | Should -Not -Match 'restarting at'
    }

    It 'no signal at all on the first read: no undrained restart, the same abort' {
        Reset-DrainFixture1466

        $r = Invoke-ClaudishDrainedRestart -Reason 'pin-1466-deaf' -ProbeClaudishHome $script:ProbeHome1466 -Url 'http://127.0.0.1:1' -MaxWait 5 -PollSec 1 -RequireZero
        $r | Should -BeFalse
        Get-CallsText | Should -Not -Match '(?m)^(?!port )\S'
        $log = Get-DrainLogText
        $log | Should -Match 'RESTART ABORTED \(pin-1466-deaf\): no activeStreams signal from any door'
        $log | Should -Match 'OUTCOME aborted \(pin-1466-deaf: no /health signal from any door — no zero observed, nothing restarted\)'
        $log | Should -Not -Match 'restarting without drain'
        $log | Should -Not -Match 'restarting at'
    }

    It 'MaxWait 0 on a busy first sample: no poll at all, still the abort — the verdict reads the SAMPLE, never a poll count' {
        Reset-DrainFixture1466
        $script:HealthSeries1466 = @(6, 6)

        $r = Invoke-ClaudishDrainedRestart -Reason 'pin-1466-nowait' -ProbeClaudishHome $script:ProbeHome1466 -Url 'http://127.0.0.1:1' -MaxWait 0 -PollSec 1 -RequireZero
        $r | Should -BeFalse
        Get-CallsText | Should -Not -Match '(?m)^(?!port )\S'
        (Get-DrainLogText) | Should -Match 'OUTCOME aborted \(pin-1466-nowait: no zero within 0s, quietest was 6 stream\(s\) — nothing restarted\)'
    }

    It 'a true zero on the LAST poll of the budget counts: the gesture lands, OUTCOME success — and the freeze it took is released (AC2)' {
        Reset-DrainFixture1466
        $freezeHome = New-ConsentHome1466 -Name 'rq-zero-home'
        # w0 = the initial sample (4); the polls w1..w9 read 4 — that is
        # nine values after the first; the poll at w10 — the budget's very
        # last — reads the true zero. Two trailing values feed the
        # decision->action and post-verb probes. (A first head wrote nine
        # 4s in all and measured the zero at w9: the initial sample counts.)
        # The decision->action sample reads the zero AGAIN: since #1541 a
        # stream at that sample is an abort of its own (the #1541 block
        # pins that series), not this success.
        # #1709 — re-pinned on purpose: a THIRD trailing zero feeds the
        # pre-verb sample, read right before the verb. A stream there is an
        # abort of its own too (the #1709 block pins that series), so this
        # success now carries three zeros where it carried two.
        $script:HealthSeries1466 = @(4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 0, 0, 0, 6)

        $r = Invoke-ClaudishDrainedRestart -Reason 'pin-1466-last-poll' -ProbeClaudishHome $script:ProbeHome1466 -Url 'http://127.0.0.1:1' -MaxWait 10 -PollSec 1 -RequireZero -FreezeClaudishHome $freezeHome
        $r | Should -BeTrue
        Get-CallsText | Should -Match '(?m)^restart -t 120 claudish-proxy'
        $log = Get-DrainLogText
        # The claim line, written since #1709 only after the pre-verb zero.
        $log | Should -Match 'waited 10s, 0 in flight'
        $log | Should -Match 'action->verb \d+ms; streams at decision 0, at action 0, right before the verb 0'
        $log | Should -Match 'OUTCOME success'
        $log | Should -Not -Match 'OUTCOME aborted'
        $script:DrainOutcome | Should -BeLike 'success:*'
        $script:DrainPerformed | Should -BeTrue
        $script:DrainCutClients | Should -Be 0
        # POSITIVE CONTROL of the freeze: on a run that DOES take the
        # gesture, consent makes the drain arm the flag. The NOT HONORED
        # line is written only inside the armed branch (the stub publishes
        # no admissionFreeze and nothing listens on :1), so it proves the
        # arming; the absent flag proves the release. This is the pin that
        # goes red when the wrapper's release is deleted — the abort path
        # itself never arms, so it has no release to delete.
        $log | Should -Match 'FREEZE NOT HONORED \(proxy=no-signal\)'
        Test-Path -LiteralPath (Join-Path $freezeHome 'drain-freeze') | Should -BeFalse
        $script:DrainFreezeArmed | Should -BeFalse
    }

    It '-MaxCut keeps its own contract when both are passed and the signal is missing: deferred, as before (#1291 unchanged)' {
        Reset-DrainFixture1466

        $r = Invoke-ClaudishDrainedRestart -Reason 'pin-1466-capped' -ProbeClaudishHome $script:ProbeHome1466 -Url 'http://127.0.0.1:1' -MaxWait 5 -PollSec 1 -RequireZero -MaxCut 10
        $r | Should -BeFalse
        Get-CallsText | Should -Not -Match '(?m)^(?!port )\S'
        (Get-DrainLogText) | Should -Match 'OUTCOME deferred \(pin-1466-capped: no /health signal, cap 10 - nothing restarted\)'
        $script:DrainOutcome | Should -BeLike 'deferred:*'
        $script:DrainDeferral.NoSignal | Should -BeTrue
    }

    It 'the switch is forwarded to the -Detach child, and only when it is set' {
        $common = @{
            ScriptPath   = 'C:\some where\claudish-drain.ps1'
            Reason       = 'ack only on a zero'
            ContainerName = 'claudish-proxy'
            ProxyUrl     = 'http://localhost:3000'
            MaxWaitSec   = 600
            LogPath      = 'C:\logs with space\drain.log'
            ClaudishHome = 'C:\home dir'
            EnvFile      = ''
        }
        $with = Get-DrainDetachForwardedArguments @common -RequireZero
        ([regex]::Matches(($with -join ' '), '-RequireZero')).Count | Should -Be 1
        $without = Get-DrainDetachForwardedArguments @common
        $without | Should -Not -Contain '-RequireZero'
    }

    It 'the real entry point: -RequireZero with no zero exits 2, a code of its own — not the failure code (AC1)' {
        Reset-DrainFixture1466
        # The reader cannot be shadowed across a process boundary: a real
        # listener answers a constant busy document to the real 5.1 child.
        # Budget 4 s, poll 2 s: the initial sample and two polls read 3.
        $fake = New-FakeBusyProxy1466 -ActiveStreams 3
        try {
            $childHome = New-ChildHome1466 -Name 'rq-exit-home'
            $log = Join-Path $childHome 'drain.log'
            $res = Invoke-RealChild1466 -ChildArgs @('-Reason', 'pin-1466-exit', '-ClaudishHome', $childHome, '-LogPath', $log,
                '-ProxyUrl', $fake.Url, '-MaxWaitSec', 4, '-RequireZero')
            $res.ExitCode | Should -Be 2 -Because $res.Text
            $raw = [string](Read-SharedRaw1466 -Path $log)
            $raw | Should -Match 'OUTCOME aborted \(pin-1466-exit: no zero within 4s, quietest was 3 stream\(s\) — nothing restarted\)' -Because $res.Text
            # The shim is on the child's PATH too: nothing was restarted.
            Get-CallsText | Should -Not -Match '(?m)^(?!port )\S'
        } finally { Remove-FakeBusyProxy1466 $fake }
    }

    It 'the real entry point, -Detach + -RequireZero: the child aborts, and the poller reads its OUTCOME aborted as a completed run (AC3)' {
        Reset-DrainFixture1466
        $fake = New-FakeBusyProxy1466 -ActiveStreams 3
        try {
            $childHome = New-ChildHome1466 -Name 'rq-detach-home'
            $log = Join-Path $childHome 'drain.log'
            $res = Invoke-RealChild1466 -ChildArgs @('-Detach', '-Reason', 'pin-1466-detach', '-ClaudishHome', $childHome, '-LogPath', $log,
                '-ProxyUrl', $fake.Url, '-MaxWaitSec', 4, '-RequireZero')
            # The LAUNCHER's verdict: the child is alive (exit 0), proven by
            # its own START line.
            $res.ExitCode | Should -Be 0 -Because $res.Text
            $res.Text | Should -Match 'child PID (\d+) alive'
            $m = [regex]::Match($res.Text, 'child PID (\d+) alive')
            $childPid = [int]$m.Groups[1].Value
            # The poller's own read (#312): an UNANCHORED match for the
            # first OUTCOME after that START, bounded.
            $deadline = (Get-Date).AddSeconds(60)
            $raw = ''
            do {
                $raw = [string](Read-SharedRaw1466 -Path $log)
                if ($raw -match 'OUTCOME ') { break }
                Start-Sleep -Milliseconds 250
            } while ((Get-Date) -lt $deadline)
            $captures = @(Get-ChildItem -LiteralPath $childHome -Filter 'drain-detach-*.log' -File -ErrorAction SilentlyContinue)
            $evidence = "journal:`n$raw`nlauncher said: $($res.Text)`ncaptures: $($captures.Name -join ', ')"
            $raw | Should -Match ('START pid {0} — drained restart begins \(reason: pin-1466-detach\)' -f $childPid) -Because $evidence
            $raw | Should -Match 'OUTCOME aborted \(pin-1466-detach: no zero within 4s, quietest was 3 stream\(s\) — nothing restarted\)' -Because $evidence
            # A run that lost its switch in the child lands the gesture
            # instead: the docker call is the proof it did not.
            Get-CallsText | Should -Not -Match '(?m)^(?!port )\S' -Because $evidence
            # The child's own capture — the file a reader of the journal can
            # never block — carries the same terminal line.
            $out = @($captures | Where-Object { $_.Name -like '*.out.log' } | Sort-Object LastWriteTime -Descending | Select-Object -First 1)
            $out.Count | Should -Be 1 -Because $evidence
            ([string](Read-SharedRaw1466 -Path $out[0].FullName)) | Should -Match 'OUTCOME aborted' -Because $evidence
        } finally { Remove-FakeBusyProxy1466 $fake }
    }

    It '-MaxCut keeps precedence on a signal lost MID-wait too: deferred, never aborted (#1291 unchanged)' {
        Reset-DrainFixture1466
        # w0 = the initial sample; w1 and w2 answer 6; the poll at w3 finds
        # every door silent. The first-read half is pinned above; this is the
        # other site of the same ordering.
        $script:HealthSeries1466 = @(6, 6, 6)

        $r = Invoke-ClaudishDrainedRestart -Reason 'pin-1466-capped-lost' -ProbeClaudishHome $script:ProbeHome1466 -Url 'http://127.0.0.1:1' -MaxWait 8 -PollSec 1 -RequireZero -MaxCut 10
        $r | Should -BeFalse
        Get-CallsText | Should -Not -Match '(?m)^(?!port )\S'
        $log = Get-DrainLogText
        $log | Should -Match 'OUTCOME deferred \(pin-1466-capped-lost: /health signal lost after 3s, cap 10 - nothing restarted\)'
        $log | Should -Not -Match 'OUTCOME aborted'
        $script:DrainOutcome | Should -BeLike 'deferred:*'
        $script:DrainDeferral.NoSignal | Should -BeTrue
    }

    It 'the real entry point: -RequireZero on a run REFUSED for another cause still exits 1 - code 2 is the abort alone' {
        Reset-DrainFixture1466
        # -Recreate without -EnvFile refuses at the impl's first guard: no
        # network read, no verb. A caller that branches on 2 ("nothing was
        # attempted, relaunch when quieter") must never read a refusal - or a
        # FAILED recreate - as that.
        $childHome = New-ChildHome1466 -Name 'rq-refused-home'
        $log = Join-Path $childHome 'drain.log'
        $res = Invoke-RealChild1466 -ChildArgs @('-Reason', 'pin-1466-refused', '-ClaudishHome', $childHome, '-LogPath', $log,
            '-ProxyUrl', 'http://127.0.0.1:1', '-MaxWaitSec', 2, '-RequireZero', '-Recreate')
        $res.ExitCode | Should -Be 1 -Because $res.Text
        $raw = [string](Read-SharedRaw1466 -Path $log)
        $raw | Should -Match 'OUTCOME refused \(pin-1466-refused: -Recreate without -EnvFile'
        (Get-CallsText) | Should -Be ''
    }
    # #1548 - the exit contract on the other non-abort outcomes. A caller
    # branches on 2 ("nothing was attempted, relaunch when quieter"): a
    # FAILED gesture, a NO-OP and an EXCEPTION must never be read as one.
    # Each pin drives the REAL entry point to its verb under -RequireZero;
    # widening the whitelist at the script tail (the mutant) turns it red.
    # ('deferred' has no entry-point switch: every producer is gated on
    # -MaxCut, a function parameter only - reported, not forced.)
    It 'the real entry point: a FAILED docker restart under -RequireZero exits 1, never 2 (#1548)' {
        Reset-DrainFixture1466
        # A true zero on the first sample: the gesture is reached at once,
        # and the shim's docker restart fails (exit 1) underneath it.
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'restart_exit.txt'), "1", (New-Object System.Text.ASCIIEncoding))
        $fake = New-FakeBusyProxy1466 -ActiveStreams 0
        try {
            $childHome = New-ChildHome1466 -Name 'rq-failed-home'
            $log = Join-Path $childHome 'drain.log'
            $res = Invoke-RealChild1466 -ChildArgs @('-Reason', 'pin-1548-failed', '-ClaudishHome', $childHome, '-LogPath', $log,
                '-ProxyUrl', $fake.Url, '-MaxWaitSec', 4, '-RequireZero')
            $res.ExitCode | Should -Be 1 -Because $res.Text
            $raw = [string](Read-SharedRaw1466 -Path $log)
            $raw | Should -Match 'OUTCOME failed \(pin-1548-failed: docker restart exit 1\)' -Because $res.Text
            Get-CallsText | Should -Match '(?m)^restart -t 120 claudish-proxy'
        } finally { Remove-FakeBusyProxy1466 $fake }
    }

    It 'the real entry point: a NO-OP recreate under -RequireZero exits 1, never 2 (#1548)' {
        Reset-DrainFixture1466
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'ps_out.txt'), "claudish-proxy running", (New-Object System.Text.ASCIIEncoding))
        # No startedat2 file: the shim answers the SAME StartedAt before and
        # after a `compose up -d` that returned 0 - the container was never
        # replaced, which is the no-op verdict (2026-10-22 shape).
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'startedat_out.txt'), "2026-09-01T00:00:00.000000000Z", (New-Object System.Text.ASCIIEncoding))
        $fake = New-FakeBusyProxy1466 -ActiveStreams 0
        try {
            $childHome = New-ChildHome1466 -Name 'rq-noop-home'
            $log = Join-Path $childHome 'drain.log'
            $res = Invoke-RealChild1466 -ChildArgs @('-Reason', 'pin-1548-noop', '-ClaudishHome', $childHome, '-LogPath', $log,
                '-ProxyUrl', $fake.Url, '-MaxWaitSec', 4, '-RequireZero', '-Recreate', '-EnvFile', $script:EnvFile)
            $res.ExitCode | Should -Be 1 -Because $res.Text
            $raw = [string](Read-SharedRaw1466 -Path $log)
            $raw | Should -Match 'OUTCOME no-op \(pin-1548-noop: docker compose up -d left the container untouched' -Because $res.Text
        } finally { Remove-FakeBusyProxy1466 $fake }
    }

    It 'the real entry point: an EXCEPTION under -RequireZero exits 1, never 2 (#1548)' {
        Reset-DrainFixture1466
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'ps_out.txt'), "claudish-proxy running", (New-Object System.Text.ASCIIEncoding))
        # #1411 reads the container's compose label from the shim; an ILLEGAL
        # character in -ComposeDir then makes its GetFullPath throw INSIDE the
        # impl (5.1: "Illegal characters in path") - after the guards, before
        # any verb. The wrapper's OUTCOME exception path is what the exit code
        # must carry: 1, never the abort's 2.
        [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'workingdir_out.txt'), '{"com.docker.compose.project.working_dir":"C:\\dev\\claudish"}', (New-Object System.Text.ASCIIEncoding))
        $fake = New-FakeBusyProxy1466 -ActiveStreams 0
        try {
            $childHome = New-ChildHome1466 -Name 'rq-exc-home'
            $log = Join-Path $childHome 'drain.log'
            $res = Invoke-RealChild1466 -ChildArgs @('-Reason', 'pin-1548-exception', '-ClaudishHome', $childHome, '-LogPath', $log,
                '-ProxyUrl', $fake.Url, '-MaxWaitSec', 4, '-RequireZero', '-Recreate', '-EnvFile', $script:EnvFile,
                '-ComposeDir', 'C:\bad|dir')
            $res.ExitCode | Should -Be 1 -Because $res.Text
            $raw = [string](Read-SharedRaw1466 -Path $log)
            $raw | Should -Match 'OUTCOME exception \(pin-1548-exception: ' -Because $res.Text
            Get-CallsText | Should -Not -Match '(?m)^(compose|restart)'
        } finally { Remove-FakeBusyProxy1466 $fake }
    }
}

<#
    #1541 — the zero is asked TWICE, and the terminal line names the real wait.

    Part 1 (po-2026's note 1 on PR #1528, measured with T8's series): the drain
    reads a sample at the ACTION instant and logs it — `decision->action <ms>;
    streams at decision 0, at action 6` — but decided on the wait's sample
    only. Under -RequireZero the wait could end on a true zero and the gesture
    still land with 6 streams at the verb: exactly what a consent of "only on
    a zero" exists to refuse. Since #1541 that second sample is a gate of its
    own: a stream OR a client awaiting its first byte at the action instant is
    the #1466 abort — the same OUTCOME kind, the standalone form exits 2 on
    it — and so is a door that answers nothing at that instant (the wait's
    own rule: a dead door is not a zero). Written BEFORE the admission freeze
    is taken, so there is none to release.

    Part 2 (note 3, measured on po-2026: a door answering in 3 s under a 6 s
    budget — `wall-clock budget reached at 12s (3 nominal poll(s) of 6)`, the
    RESTART ABORTED line carrying `(wall 12s)`, the OUTCOME line saying
    `no zero within 3s`): a reader of the OUTCOME line alone under-read the
    wait fourfold. Every OUTCOME line that names the NOMINAL wait now ends
    with the wall tag its RESTART line already carried. The tag goes after
    the closing paren: the record ($script:DrainOutcome, "Kind: Detail") and
    the #1321 invariant it is pinned by are untouched, and so is the text the
    #1466 and #1291 pins assert inside the parens.

    HOW THE STUB WORKS: the #1466 shape (a series popped one value per read;
    an int = streams with nothing pending, an object = both counters, an
    exhausted series = "no signal"), plus $ReadDelayMs1541 — the cost of ONE
    read, for the slow door of part 2 — and $Reads1541, its counter.

    The real child (the exit code) cannot have the reader shadowed across a
    process boundary: a real listener answers a true zero to its FIRST
    /health request (the initial sample) and 6 streams to every later one
    (the decision->action sample).
#>
Describe 'Invoke-ClaudishDrainedRestart — -RequireZero: the action sample is a gate of its own, and OUTCOME names the wall-clock wait (#1541)' {
    BeforeAll {
        $script:OrigHealthProbe1541 = (Get-Command Get-ClaudishProxyHealth).ScriptBlock
        $script:HealthSeries1541 = @()
        $script:ReadDelayMs1541 = 0
        $script:Reads1541 = 0
        $script:WatchFreezeFlag1541 = $null
        $script:FlagSeen1541 = $false
        function Get-ClaudishProxyHealth {
            param([string]$Url = $ProxyUrl)
            # The door's cost, paid before the answer, as a slow door pays it.
            if ($script:ReadDelayMs1541 -gt 0) { Start-Sleep -Milliseconds $script:ReadDelayMs1541 }
            $script:Reads1541++
            # #1466 — while a wait is on, every read also watches the #306
            # flag: an aborted run must never have taken the freeze, not
            # even between two reads, where an end-state assertion cannot
            # look. Inert unless an It names the flag it watches.
            if ($script:WatchFreezeFlag1541 -and (Test-Path -LiteralPath $script:WatchFreezeFlag1541)) { $script:FlagSeen1541 = $true }
            if ($script:HealthSeries1541.Count -gt 0) {
                $v = $script:HealthSeries1541[0]
                if ($script:HealthSeries1541.Count -gt 1) {
                    $script:HealthSeries1541 = $script:HealthSeries1541[1..($script:HealthSeries1541.Count - 1)]
                } else {
                    $script:HealthSeries1541 = @()
                }
                if ($v -is [int]) {
                    return [pscustomobject]@{ ActiveStreams = $v; PendingRequests = 0; Status = 'ok' }
                }
                return [pscustomobject]@{ ActiveStreams = [int]$v.A; PendingRequests = [int]$v.P; Status = 'ok' }
            }
            return $null
        }
        function Reset-DrainFixture1541 {
            Reset-DrainFixture
            [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'ps_out.txt'), "claudish-proxy running", (New-Object System.Text.ASCIIEncoding))
            $script:HealthSeries1541 = @()
            $script:ReadDelayMs1541 = 0
            $script:Reads1541 = 0
            $script:WatchFreezeFlag1541 = $null
            $script:FlagSeen1541 = $false
            # #1295 - a probe home without base-url.txt, so the seat's real
            # door list never steers the order: one stub value is one read.
            $script:ProbeHome1541 = Join-Path $script:ShimDir 'probe-home-1541'
            $null = New-Item -ItemType Directory -Force -Path $script:ProbeHome1541
        }
        function New-ConsentHome1541 {
            # #306 consent: with this file present the drain TAKES the freeze
            # for a gesture. Nothing is opted in without it.
            param([string]$Name)
            $consentHome = Join-Path $TestDrive $Name
            $null = New-Item -ItemType Directory -Force -Path $consentHome
            [System.IO.File]::WriteAllText((Join-Path $consentHome 'drain-freeze.enabled'), 'enabled', (New-Object System.Text.UTF8Encoding($false)))
            return $consentHome
        }
        # The two reads the real-child pin does while a child may still be
        # appending: FileShare ReadWrite, so the reader never refuses the
        # writer (#1230's measured shape).
        function Read-SharedRaw1541 {
            param([string]$Path)
            if (-not (Test-Path -LiteralPath $Path)) { return '' }
            $fs = $null
            try {
                $fs = [System.IO.File]::Open($Path, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::ReadWrite)
                $sr = New-Object System.IO.StreamReader($fs)
                return $sr.ReadToEnd()
            } catch {
                return ''
            } finally {
                if ($fs) { $fs.Dispose() }
            }
        }
        # A real /health for the REAL child, by COUNT: a true zero to the
        # first /health request (the initial sample), 6 streams to every
        # later one (the decision->action sample) — the measured shape.
        function New-FakeZeroThenBusyProxy1541 {
            $attempts = 3
            for ($attempt = 1; $attempt -le $attempts; $attempt++) {
                # An EPHEMERAL port per fixture plus a per-instance NONCE
                # echoed by /__nonce: readiness proves it reached ITS OWN
                # listener (#351) - a foreign 200 can never pass for ours.
                $probe = [System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::Loopback, 0)
                $probe.Start()
                $port = ([System.Net.IPEndPoint]$probe.LocalEndpoint).Port
                $probe.Stop()
                $nonce = [guid]::NewGuid().ToString('N')
                $url = "http://127.0.0.1:$port"
                $job = Start-Job -ScriptBlock {
                    param($streams, $port, $nonce)
                    $l = [System.Net.HttpListener]::new()
                    $l.Prefixes.Add("http://127.0.0.1:$port/")
                    try { $l.Start() } catch { Write-Output ("BIND-ERR: " + $_.Exception.Message); return }
                    $healthServed = 0
                    try {
                        while ($true) {
                            # Blocking GetContext on purpose: the Begin/End
                            # form never serves here (measured, #351).
                            $ctx = $l.GetContext()
                            $path = $ctx.Request.Url.AbsolutePath
                            if ($path -eq '/__stop') { $text = '{"stopping":true}' }
                            elseif ($path -eq '/__nonce') { $text = $nonce }
                            else {
                                $healthServed++
                                $text = '{"status":"ok","activeStreams":0,"pendingRequests":0}'
                                if ($healthServed -gt 1) { $text = '{"status":"ok","activeStreams":' + $streams + ',"pendingRequests":0}' }
                            }
                            $buf = [System.Text.Encoding]::UTF8.GetBytes($text)
                            $ctx.Response.ContentType = 'application/json'
                            $ctx.Response.ContentLength64 = $buf.Length
                            $ctx.Response.OutputStream.Write($buf, 0, $buf.Length)
                            $ctx.Response.Close()
                            if ($path -eq '/__stop') { break }
                        }
                    } catch { } finally { try { $l.Stop(); $l.Close() } catch { } }
                } -ArgumentList 6, $port, $nonce
                $ready = $false
                for ($i = 0; $i -lt 60; $i++) {
                    try {
                        $resp = Invoke-WebRequest -Uri "$url/__nonce" -TimeoutSec 2 -UseBasicParsing
                        if ("$($resp.Content)" -match $nonce) { $ready = $true; break }
                    } catch { }
                    Start-Sleep -Milliseconds 200
                }
                if ($ready) { return [pscustomobject]@{ Job = $job; Port = $port; Url = $url; Nonce = $nonce } }
                Stop-Job -Job $job -ErrorAction SilentlyContinue
                Remove-Job -Job $job -Force -ErrorAction SilentlyContinue
            }
            throw "fake zero-then-busy proxy never answered its own nonce after $attempts attempts (#1541)"
        }
        # A COOPERATIVE stop through the listener ITSELF (#351): the job
        # answers /__stop, breaks out and runs its own finally.
        function Remove-FakeZeroThenBusyProxy1541($fake) {
            if (-not $fake) { return }
            try { $null = Invoke-WebRequest -Uri "$($fake.Url)/__stop" -TimeoutSec 3 -UseBasicParsing } catch { }
            $null = Wait-Job -Job $fake.Job -Timeout 5
            Stop-Job -Job $fake.Job -ErrorAction SilentlyContinue
            Remove-Job -Job $fake.Job -Force -ErrorAction SilentlyContinue
        }
        function New-ChildHome1541 {
            param([string]$Name)
            $childHome = Join-Path $script:TestDir $Name
            $null = New-Item -ItemType Directory -Force -Path $childHome
            return $childHome
        }
        # A sandboxed real child ALWAYS names both: -ClaudishHome alone
        # leaves the journal at $USERPROFILE\.claudish\drain.log, i.e.
        # PRODUCTION (header note of the script).
        function Invoke-RealChild1541 {
            param([string[]]$ChildArgs)
            $out = & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $script:DrainScript @ChildArgs 2>&1
            return [pscustomobject]@{ ExitCode = $LASTEXITCODE; Text = (@($out) -join "`n") }
        }
    }
    AfterAll {
        Set-Item -Path Function:\Get-ClaudishProxyHealth -Value $script:OrigHealthProbe1541
    }

    It 'zero at the decision, 6 streams at the action sample: the same abort as #1466 — no verb, no freeze, returns false, one OUTCOME aborted (AC1)' {
        Reset-DrainFixture1541
        # w0 = the initial sample (6). The poll at 1 s reads 6; the poll at
        # 2 s reads the TRUE ZERO and the wait ends on it. The next read is
        # the decision->action sample — po-2026's shape: 0 at the decision,
        # 6 at the action. What follows is spare.
        $script:HealthSeries1541 = @(6, 6, 0, 6, 6, 6, 6, 6)
        # Consent is GIVEN: an aborted run must leave no freeze behind.
        $freezeHome = New-ConsentHome1541 -Name 'rq1541-abort-home'
        # Every /health read watches the flag: the freeze must not be taken
        # even between two reads, where the end-state assertions cannot look.
        $script:WatchFreezeFlag1541 = Join-Path $freezeHome 'drain-freeze'

        $r = Invoke-ClaudishDrainedRestart -Reason 'pin-1541-abort' -ProbeClaudishHome $script:ProbeHome1541 -Url 'http://127.0.0.1:1' -MaxWait 4 -ObserveSec 3 -PollSec 1 -RequireZero -FreezeClaudishHome $freezeHome
        $r | Should -BeFalse
        $script:FlagSeen1541 | Should -BeFalse -Because 'consent was given: the flag was never on disk during a read'
        # reads only: nothing was stopped or restarted
        Get-CallsText | Should -Not -Match '(?m)^(?!port )\S'
        $log = Get-DrainLogText
        ([regex]::Matches($log, 'OUTCOME')).Count | Should -Be 1
        # The wait ended on a true zero, as asked — the abort line below is
        # what says so. RE-PINNED on purpose (#1709): the line
        # `RESTART (…): started at …, 0 in flight — no client interrupted`
        # is no longer written at the decision instant under the switch; it
        # is written only once the pre-verb sample is a zero too. This run
        # had no gesture, so its journal never claims one.
        $log | Should -Not -Match 'no client interrupted'
        $log | Should -Not -Match 'RESTART \(pin-1541-abort\): started at'
        # The sample was always logged. Since #1541 it decides.
        $log | Should -Match 'decision->action \d+ms; streams at decision 0, at action 6'
        $log | Should -Match 'RESTART ABORTED \(pin-1541-abort\): waited 2s for a true zero, read 0 at decision — the action sample read 6 stream\(s\) — nothing restarted \(-RequireZero, #1541\) \(wall \d+s\)'
        $log | Should -Match 'OUTCOME aborted \(pin-1541-abort: zero at decision, 6 stream\(s\) at action — nothing restarted\) \(wall \d+s\)'
        # A zero WAS observed: never the #1466 "no zero" wording.
        $log | Should -Not -Match 'no zero within'
        # The whole record, for a caller that journals its cycle (#1321). Its
        # readers test the kind — the standalone entry exits 2 on "aborted:".
        $script:DrainOutcome | Should -Be 'aborted: pin-1541-abort: zero at decision, 6 stream(s) at action — nothing restarted'
        # The freeze (#306) is taken AFTER this gate, so this abort never
        # arms one: no FREEZE line (armed OR not honored — either would name
        # an arming), no flag, nothing armed. A gate moved below the arming
        # writes one of those lines here, and goes red on it.
        $log | Should -Not -Match 'FREEZE'
        Test-Path -LiteralPath (Join-Path $freezeHome 'drain-freeze') | Should -BeFalse
        $script:DrainFreezeArmed | Should -BeFalse
        $script:DrainFreezeConfirmed | Should -BeFalse
        $script:DrainPerformed | Should -BeFalse
        # Nothing was cut: the count a performed gesture journals stays unset.
        $script:DrainCutClients | Should -BeNullOrEmpty
        $script:DrainDeferral | Should -BeNullOrEmpty
        # POSITIVE CONTROL of the watcher: with a flag on disk, the very
        # same read sees it — so the assertion above measured something.
        [System.IO.File]::WriteAllText($script:WatchFreezeFlag1541, 'enabled', (New-Object System.Text.UTF8Encoding($false)))
        $script:FlagSeen1541 = $false
        $script:HealthSeries1541 = @(1)
        $null = Get-ClaudishProxyHealth
        $script:FlagSeen1541 | Should -BeTrue
        $script:WatchFreezeFlag1541 = $null
        Remove-Item -LiteralPath (Join-Path $freezeHome 'drain-freeze') -Force
    }

    It 'zero at the decision, a client awaiting its first byte at the action sample: the same abort — the predicate is the wait own one, both counters (#1262)' {
        Reset-DrainFixture1541
        # Busy, busy, the true zero at 2 s, then a stream count of 0 with ONE
        # client waiting for its first byte: not a zero (#1262).
        $script:HealthSeries1541 = @(
            @{ A = 6; P = 0 }, @{ A = 6; P = 0 }, @{ A = 0; P = 0 }, @{ A = 0; P = 1 },
            @{ A = 0; P = 1 }, @{ A = 0; P = 1 }, @{ A = 0; P = 1 }, @{ A = 0; P = 1 }
        )

        $r = Invoke-ClaudishDrainedRestart -Reason 'pin-1541-pending' -ProbeClaudishHome $script:ProbeHome1541 -Url 'http://127.0.0.1:1' -MaxWait 4 -ObserveSec 3 -PollSec 1 -RequireZero
        $r | Should -BeFalse
        Get-CallsText | Should -Not -Match '(?m)^(?!port )\S'
        $log = Get-DrainLogText
        ([regex]::Matches($log, 'OUTCOME')).Count | Should -Be 1
        $log | Should -Match 'decision->action \d+ms; streams at decision 0, at action 0'
        $log | Should -Match 'RESTART ABORTED \(pin-1541-pending\): waited 2s for a true zero, read 0 at decision — the action sample read 0 stream\(s\) \+ 1 client\(s\) awaiting their first byte — nothing restarted \(-RequireZero, #1541\) \(wall \d+s\)'
        $log | Should -Match 'OUTCOME aborted \(pin-1541-pending: zero at decision, 0 stream\(s\) at action \+ 1 client\(s\) awaiting their first byte — nothing restarted\) \(wall \d+s\)'
        $script:DrainOutcome | Should -Be 'aborted: pin-1541-pending: zero at decision, 0 stream(s) at action + 1 client(s) awaiting their first byte — nothing restarted'
        $script:DrainCutClients | Should -BeNullOrEmpty
        $script:DrainPerformed | Should -BeFalse
    }

    It 'control: the SAME series WITHOUT the switch still lands — the nightly drain is untouched (AC1 control)' {
        Reset-DrainFixture1541
        $script:HealthSeries1541 = @(6, 6, 0, 6, 6, 6, 6, 6)

        # The abort pin call, minus the switch. ObserveSec 3 under MaxWait 4
        # keeps the #925 clamp out of the way, and the zero read at 2 s ends
        # the strict phase: the decision is the same true zero.
        $r = Invoke-ClaudishDrainedRestart -Reason 'pin-1541-default' -ProbeClaudishHome $script:ProbeHome1541 -Url 'http://127.0.0.1:1' -MaxWait 4 -ObserveSec 3 -PollSec 1
        $r | Should -BeTrue
        Get-CallsText | Should -Match '(?m)^restart -t 120 claudish-proxy'
        $log = Get-DrainLogText
        $log | Should -Match 'waited 2s, 0 in flight'
        # Still measured, still logged — and no longer anything the default
        # path acts on.
        $log | Should -Match 'decision->action \d+ms; streams at decision 0, at action 6'
        $log | Should -Match 'OUTCOME success'
        $log | Should -Not -Match 'OUTCOME aborted'
        $log | Should -Not -Match '#1541'
        $script:DrainOutcome | Should -BeLike 'success:*'
        $script:DrainPerformed | Should -BeTrue
        # Read at the decision instant (#1321): the zero that was seen there.
        $script:DrainCutClients | Should -Be 0
    }

    It 'a slow door: the OUTCOME line of a #1466 abort names the wall-clock wait, the same one its RESTART ABORTED line carries (AC2)' {
        Reset-DrainFixture1541
        # Every read costs 1 s, on top of the 1 s poll: the initial sample
        # plus three nominal polls of a 3 s budget are 7 s of clock, under
        # the 9 s wall bound (#1310: budget + one poll + one read timeout).
        # Busy from start to end, so the budget ends the wait and the #1466
        # abort is what writes OUTCOME.
        $script:ReadDelayMs1541 = 1000
        $script:HealthSeries1541 = @(6, 6, 6, 6, 6, 6, 6, 6)

        $r = Invoke-ClaudishDrainedRestart -Reason 'pin-1541-wall' -ProbeClaudishHome $script:ProbeHome1541 -Url 'http://127.0.0.1:1' -MaxWait 3 -PollSec 1 -RequireZero
        $r | Should -BeFalse
        Get-CallsText | Should -Not -Match '(?m)^(?!port )\S'
        $log = Get-DrainLogText
        # POSITIVE CONTROL of the slow door: the initial sample plus one read
        # per nominal poll, each one paid for.
        $script:Reads1541 | Should -Be 4
        # The text the #1466 pins assert, and then — LAST on the line — the
        # wall tag. (?m): the line is matched on its own, wherever it sits in
        # the journal.
        $outcomePattern = '(?m)OUTCOME aborted \(pin-1541-wall: no zero within (\d+)s, quietest was 6 stream\(s\) — nothing restarted\) \(wall (\d+)s\)\r?$'
        $log | Should -Match $outcomePattern
        $m = [regex]::Match($log, $outcomePattern)
        $nominal = [int]$m.Groups[1].Value
        $wall = [int]$m.Groups[2].Value
        # Three polls, or two on a machine slow enough to hit the wall bound
        # (which then says so on a DRAIN line): either way well under half
        # the clock.
        $nominal | Should -BeLessOrEqual 3
        # At least twice the nominal count: the tag is a CLOCK, not the poll
        # count repeated under another name.
        $wall | Should -BeGreaterOrEqual (2 * $nominal)
        # One reading for both lines of the run.
        $abortedPattern = '(?m)RESTART ABORTED \(pin-1541-wall\): [^\r\n]*\(wall (\d+)s\)\r?$'
        $log | Should -Match $abortedPattern
        $m2 = [regex]::Match($log, $abortedPattern)
        [int]$m2.Groups[1].Value | Should -Be $wall
        # The record is unchanged: "Kind: Detail" (#1321).
        $script:DrainOutcome | Should -BeLike "aborted: pin-1541-wall: no zero within ${nominal}s, quietest was 6 stream(s) — nothing restarted"
        # The tag itself is absent — the reason's own name is no proof either way.
        $script:DrainOutcome | Should -Not -Match '\(wall \d+s\)'
    }

    It 'a slow door: the OUTCOME line of the mid-wait #1466 abort names the wall-clock wait too' {
        Reset-DrainFixture1541
        # Every read costs 1.5 s. Busy at the initial sample and at the first
        # poll, then the series runs out: the signal is lost on the second
        # poll — 2 s nominal, and three reads of 1.5 s plus two sleeps of 1 s
        # are 6.5 s of clock.
        $script:ReadDelayMs1541 = 1500
        $script:HealthSeries1541 = @(12, 12)

        $r = Invoke-ClaudishDrainedRestart -Reason 'pin-1541-lost' -ProbeClaudishHome $script:ProbeHome1541 -Url 'http://127.0.0.1:1' -MaxWait 6 -ObserveSec 4 -PollSec 1 -RequireZero
        $r | Should -BeFalse
        Get-CallsText | Should -Not -Match '(?m)^(?!port )\S'
        $log = Get-DrainLogText
        # POSITIVE CONTROL of the slow door: the initial sample plus one read
        # per nominal poll, each one paid for.
        $script:Reads1541 | Should -Be 3
        $outcomePattern = '(?m)OUTCOME aborted \(pin-1541-lost: /health signal lost after (\d+)s — no zero observed, nothing restarted\) \(wall (\d+)s\)\r?$'
        $log | Should -Match $outcomePattern
        $m = [regex]::Match($log, $outcomePattern)
        $nominal = [int]$m.Groups[1].Value
        $wall = [int]$m.Groups[2].Value
        $nominal | Should -Be 2
        $wall | Should -BeGreaterOrEqual 5
        # One reading for both lines of the run.
        $log | Should -Match ('RESTART ABORTED \(pin-1541-lost\): lost the activeStreams signal after 2s — every door silent \(http://127\.0\.0\.1:1\) — no true zero was observed, nothing restarted \(-RequireZero, #1466\) \(wall {0}s\)' -f $wall)
    }

    It 'a slow door: the OUTCOME line of the #1291 mid-wait deferral names the wall-clock wait — both lines fixed, neither alone' {
        Reset-DrainFixture1541
        # The run above, with the cap and without the switch: the #1291
        # deferral takes precedence over the abort when the signal goes
        # missing on a capped run. Same door, same series, same clock.
        $script:ReadDelayMs1541 = 1500
        $script:HealthSeries1541 = @(12, 12)

        $r = Invoke-ClaudishDrainedRestart -Reason 'pin-1541-lostcap' -ProbeClaudishHome $script:ProbeHome1541 -Url 'http://127.0.0.1:1' -MaxWait 6 -ObserveSec 4 -PollSec 1 -MaxCut 10
        $r | Should -BeFalse
        Get-CallsText | Should -Not -Match '(?m)^(?!port )\S'
        $log = Get-DrainLogText
        $script:Reads1541 | Should -Be 3
        $outcomePattern = '(?m)OUTCOME deferred \(pin-1541-lostcap: /health signal lost after (\d+)s, cap 10 - nothing restarted\) \(wall (\d+)s\)\r?$'
        $log | Should -Match $outcomePattern
        $m = [regex]::Match($log, $outcomePattern)
        $nominal = [int]$m.Groups[1].Value
        $wall = [int]$m.Groups[2].Value
        $nominal | Should -Be 2
        $wall | Should -BeGreaterOrEqual 5
        $log | Should -Match ('RESTART DEFERRED \(pin-1541-lostcap\): lost the activeStreams signal after 2s - an elective restart does not cut an unknown number of clients \(cap 10, #1291\) - nothing restarted \(wall {0}s\)' -f $wall)
        # The deferral record the watchdog reads (#1291), untouched.
        $script:DrainDeferral.NoSignal | Should -BeTrue
        $script:DrainOutcome | Should -Be 'deferred: pin-1541-lostcap: /health signal lost after 2s, cap 10 - nothing restarted'
        $script:DrainOutcome | Should -Not -Match '\(wall \d+s\)'
    }

    It 'a door silent at the action instant: the same abort — one zero was read, the second ask got no answer (#1466 rule)' {
        Reset-DrainFixture1541
        # The initial sample IS the true zero (the wait ends at once) and the
        # series is exhausted for the action read: every door silent at the
        # instant the gesture is about to happen. The wait's own lost-signal
        # branch (#1466) does not read a dead door as a zero; the second ask
        # follows the same rule.
        $script:HealthSeries1541 = @(0)
        $freezeHome = New-ConsentHome1541 -Name 'freeze1541-silent'

        $r = Invoke-ClaudishDrainedRestart -Reason 'pin-1541-silent' -ProbeClaudishHome $script:ProbeHome1541 -Url 'http://127.0.0.1:1' -MaxWait 4 -ObserveSec 3 -PollSec 1 -RequireZero -FreezeClaudishHome $freezeHome
        $r | Should -BeFalse
        Get-CallsText | Should -Not -Match '(?m)^(?!port )\S'
        $log = Get-DrainLogText
        # POSITIVE CONTROL: the zero, then the silent action sample — the
        # second read happened and it is what the abort answers.
        $script:Reads1541 | Should -Be 2
        ([regex]::Matches($log, '(?m)OUTCOME ')).Count | Should -Be 1
        $abortedPattern = '(?m)RESTART ABORTED \(pin-1541-silent\): waited 0s for a true zero, read 0 at decision — the action sample came back silent \(no door answered: http://127\.0\.0\.1:1\) — nothing restarted \(-RequireZero, #1541\) \(wall \d+s\)\r?$'
        $log | Should -Match $abortedPattern
        $outcomePattern = '(?m)OUTCOME aborted \(pin-1541-silent: zero at decision, no /health signal at action — nothing restarted\) \(wall \d+s\)\r?$'
        $log | Should -Match $outcomePattern
        $log | Should -Not -Match 'FREEZE'
        # Nothing was armed, so nothing had to be released — and the consent
        # file was present, so an arming moved earlier would have shown.
        Test-Path -LiteralPath (Join-Path $freezeHome 'drain-freeze.enabled') | Should -BeTrue
        $script:DrainFreezeArmed | Should -BeFalse
        $script:DrainFreezeConfirmed | Should -BeFalse
        $script:DrainPerformed | Should -BeFalse
        # No gesture, no count.
        $script:DrainCutClients | Should -BeNullOrEmpty
        $script:DrainDeferral | Should -BeNullOrEmpty
        # The record is "Kind: Detail" (#1321), the wall tag on the log line only.
        $script:DrainOutcome | Should -Be 'aborted: pin-1541-silent: zero at decision, no /health signal at action — nothing restarted'
    }

    It 'the real entry point: zero at the decision, 6 streams at the action sample — exit 2, no verb (AC1)' {
        Reset-DrainFixture1541
        # The reader cannot be shadowed across a process boundary: a real
        # listener answers a true zero to the child's first /health request
        # and 6 streams to the next one, so the wait ends at once and the
        # action sample is the gate that speaks.
        $fake = New-FakeZeroThenBusyProxy1541
        try {
            $childHome = New-ChildHome1541 -Name 'rq1541-exit-home'
            $log = Join-Path $childHome 'drain.log'
            $res = Invoke-RealChild1541 -ChildArgs @('-Reason', 'pin-1541-exit', '-ClaudishHome', $childHome, '-LogPath', $log,
                '-ProxyUrl', $fake.Url, '-MaxWaitSec', 4, '-RequireZero')
            $raw = [string](Read-SharedRaw1541 -Path $log)
            $evidence = "exit $($res.ExitCode)`njournal:`n$raw`nchild said: $($res.Text)"
            $res.ExitCode | Should -Be 2 -Because $evidence
            $raw | Should -Match 'decision->action \d+ms; streams at decision 0, at action 6' -Because $evidence
            $raw | Should -Match 'OUTCOME aborted \(pin-1541-exit: zero at decision, 6 stream\(s\) at action — nothing restarted\) \(wall \d+s\)' -Because $evidence
            # The shim is on the child's PATH too: nothing was restarted.
            Get-CallsText | Should -Not -Match '(?m)^(?!port )\S' -Because $evidence
        } finally { Remove-FakeZeroThenBusyProxy1541 $fake }
    }

    It 'both switches, -RequireZero -MaxCut: the abort wins over the cap - one OUTCOME aborted, no deferral record, no verb (#1555)' {
        Reset-DrainFixture1541
        # po-2026's shape: 6 at the initial sample and at the 1 s poll, the
        # TRUE ZERO at 2 s ends the wait, and the decision->action sample
        # reads 6 again. -MaxCut is set and does not swallow the gate: the cap
        # is weighed at the DECISION instant (0 streams there, so nothing to
        # defer on), and the action sample aborts exactly as #1541 asks. A cap
        # that took precedence would write a deferral and leave the gate mute.
        $script:HealthSeries1541 = @(6, 6, 0, 6, 6, 6, 6, 6)
        # Consent is GIVEN (#306), exactly as in the #1541 abort pin: the
        # home is passed to the drain, so a freeze taken before the gate - or
        # by a cap path that spoke first - would leave a FREEZE line or the
        # flag behind. Without -FreezeClaudishHome the drain reads its default
        # home, which never consented, and the freeze assertions below would
        # hold whatever the ordering.
        $freezeHome = New-ConsentHome1541 -Name 'rq1555-both-home'
        # Every /health read watches the flag: the freeze must not be taken
        # even between two reads, where the end-state assertions cannot look.
        $script:WatchFreezeFlag1541 = Join-Path $freezeHome 'drain-freeze'

        $r = Invoke-ClaudishDrainedRestart -Reason 'pin-1555-both' -ProbeClaudishHome $script:ProbeHome1541 -Url 'http://127.0.0.1:1' -MaxWait 4 -ObserveSec 3 -PollSec 1 -RequireZero -MaxCut 10 -FreezeClaudishHome $freezeHome
        $r | Should -BeFalse
        $script:FlagSeen1541 | Should -BeFalse -Because 'consent was given: the flag was never on disk during a read'
        # reads only: nothing was stopped or restarted
        Get-CallsText | Should -Not -Match '(?m)^(?!port )\S'
        $log = Get-DrainLogText
        ([regex]::Matches($log, '(?m)OUTCOME ')).Count | Should -Be 1
        $log | Should -Match 'OUTCOME aborted \(pin-1555-both: zero at decision, 6 stream\(s\) at action[^)]*nothing restarted\)'
        # The cap's own record stays empty: this run is not a deferral.
        $script:DrainDeferral | Should -BeNullOrEmpty
        $script:DrainPerformed | Should -BeFalse
        $script:DrainCutClients | Should -BeNullOrEmpty
        $log | Should -Not -Match 'RESTART DEFERRED'
        # The consent WAS offered (its file is still there), so the freeze
        # assertions measured something: no arming line (armed OR not honored
        # - either names an arming), no flag left at the end.
        Test-Path -LiteralPath (Join-Path $freezeHome 'drain-freeze.enabled') | Should -BeTrue
        $log | Should -Not -Match 'FREEZE'
        Test-Path -LiteralPath (Join-Path $freezeHome 'drain-freeze') | Should -BeFalse
        $log | Should -Not -Match 'no zero within'
    }

    It 'both switches, the action sample read ABOVE the cap: still the abort, never the deferral (#1555)' {
        Reset-DrainFixture1541
        # Same series with -MaxCut 3: the 6 streams of the action instant are
        # above the cap, so a cap that spoke there would defer. It is weighed
        # at the decision (0 there), so it does not - the abort is what both
        # the log and the record carry.
        $script:HealthSeries1541 = @(6, 6, 0, 6, 6, 6, 6, 6)

        $r = Invoke-ClaudishDrainedRestart -Reason 'pin-1555-above' -ProbeClaudishHome $script:ProbeHome1541 -Url 'http://127.0.0.1:1' -MaxWait 4 -ObserveSec 3 -PollSec 1 -RequireZero -MaxCut 3
        $r | Should -BeFalse
        Get-CallsText | Should -Not -Match '(?m)^(?!port )\S'
        $log = Get-DrainLogText
        ([regex]::Matches($log, '(?m)OUTCOME ')).Count | Should -Be 1
        $log | Should -Match 'OUTCOME aborted \(pin-1555-above: zero at decision, 6 stream\(s\) at action[^)]*nothing restarted\)'
        $script:DrainDeferral | Should -BeNullOrEmpty
        $script:DrainPerformed | Should -BeFalse
        $log | Should -Not -Match 'RESTART DEFERRED'
    }
}

<#
    #1709 — under -RequireZero the zero is asked a THIRD time, right before
    the verb.

    The window #1541 left open on purpose, measured 13/12 on ai-01 (a
    sidecar without the admission freeze): a -RequireZero drain read 0 at
    the decision and 0 at the action sample, a client was admitted 1.4 s
    later — during the pre-gesture #368 tick — and `docker restart` landed
    4 s after that. Its stream was cut 33 s in, under a journal line reading
    `0 in flight — no client interrupted`.

    Since #1709 the drain reads /health once more after the tick and the
    #1617 lag refusal, right before the verb — after the no-op bracket's
    StartedAt reading, so that only the verb's own invocation separates the
    sample from the gesture (measured on po-2026: `docker inspect` costs
    about 200 ms, which the cut window must not carry). Same predicate as
    #1541: a stream OR a client awaiting its first byte is not a zero
    (#1262), and a SILENT sample aborts. Same abort family — OUTCOME
    aborted, exit 2 for the standalone form. The sentence "no client
    interrupted" is written only once that third sample is a zero too
    (AC3). What stays open is the milliseconds between the sample and the
    verb: a /health read cost 80-182 ms on the same seat.

    #1265 (ONE read per turn) is carried on purpose, not slipped past: the
    default drain pays no pre-verb read — pin H of the #1265 block (5 reads)
    is untouched, and the control below counts the same 5 — while under
    -RequireZero the gesture costs ONE read more than before, counted here.

    HOW THE STUB WORKS: a series is popped one value per read while it lasts
    (the #1466 shape: an int = streams with nothing pending, an object =
    both counters). Once the series is exhausted the door answers what is IN
    FLIGHT ($script:InFlight1709) — the geometry of the measured instance: a
    client arrives while the drain is busy elsewhere, and the door simply
    reports it at the next ask. $script:DoorDead1709 makes the door answer
    nothing. Every read and every tick appends to $script:Trace1709, so a
    pin asserts the ORDER (the action sample BEFORE the admission, the
    pre-verb sample AFTER it), and the stub notes at which read the no-op
    bracket's `docker inspect` was already in the calls log
    ($script:InspectSeenAtRead1709).

    The #368 tick is shadowed in the in-process pins: it never touches
    /health, and what they need from it is that it ran between the two gates
    and what it "admitted". The real-child pins do NOT run the real tick's
    collector: the standalone entry binds no collector path (a real child
    always runs the real one, `failover-events-collect.ps1`), so there the
    door is flipped by request count instead, and the tick's place between
    the two gates stays the in-process pins' trace.

    MUTANTS (po-2026, 14/12, pwsh 7; the source mutated on the bytes in a
    scratch copy and restored, sha256 compared after each): eight, all
    killed, each on pins whose subject is the mutation. The gate disabled:
    K1 K2 K3 K6. A silent sample read as a zero: K2. The claim line written
    at the decision instant again: K1 K2 K3 K4 K6 K7. The pre-verb read paid
    without the switch: K5. The cut count left set on the abort: K1 K2 K3.
    The abort recorded as a refusal (exit 1): K1 K3 K6. The sample read
    before the StartedAt reading: K1 K4 K6. The claim line never written:
    K4 K7. K1-K7 are the It titles of this Describe, in file order. The
    table is in the PR (#1709).
#>
Describe 'Invoke-ClaudishDrainedRestart — -RequireZero: the zero is asked a third time, right before the verb (#1709)' {
    BeforeAll {
        $script:OrigHealthProbe1709 = (Get-Command Get-ClaudishProxyHealth).ScriptBlock
        $script:OrigTick1709 = (Get-Command Invoke-DrainFailoverEventsTick).ScriptBlock
        function Get-ClaudishProxyHealth {
            param([string]$Url = $ProxyUrl)
            $script:Reads1709++
            # The freeze (#306) is armed between the action sample and the
            # pre-verb one: every read watches the flag, so a pin can say it
            # was on disk at the pre-verb read. Inert unless an It names it.
            if ($script:WatchFreezeFlag1709 -and (Test-Path -LiteralPath $script:WatchFreezeFlag1709)) { $script:FlagSeen1709 = $true }
            # The first read at which the no-op bracket's StartedAt read is
            # already in the calls log (the calls log is this suite's own
            # assertion surface, the docker shim's).
            if ($null -eq $script:InspectSeenAtRead1709 -and ((Get-CallsText) -match 'StartedAt')) { $script:InspectSeenAtRead1709 = $script:Reads1709 }
            $v = $null
            if ($script:Series1709.Count -gt 0) {
                $v = $script:Series1709[0]
                if ($script:Series1709.Count -gt 1) {
                    $script:Series1709 = $script:Series1709[1..($script:Series1709.Count - 1)]
                } else {
                    $script:Series1709 = @()
                }
            } elseif (-not $script:DoorDead1709) {
                $v = $script:InFlight1709
            }
            if ($null -eq $v) {
                $null = $script:Trace1709.Add('read=silent')
                return $null
            }
            if ($v -is [int]) {
                $null = $script:Trace1709.Add("read=$v")
                return [pscustomobject]@{ ActiveStreams = $v; PendingRequests = 0; Status = 'ok' }
            }
            $null = $script:Trace1709.Add("read=$($v.A)+$($v.P)")
            return [pscustomobject]@{ ActiveStreams = [int]$v.A; PendingRequests = [int]$v.P; Status = 'ok' }
        }
        function Invoke-DrainFailoverEventsTick {
            # The stand-in of the #368 tick: it ran (the trace says so), and
            # it admits what the It named — $script:AdmittedByTick1709, an
            # int or an object like a series value. No real work.
            $null = $script:Trace1709.Add('tick')
            if ($null -ne $script:AdmittedByTick1709) {
                $script:InFlight1709 = $script:AdmittedByTick1709
                $script:DoorDead1709 = [bool]$script:DeadAfterTick1709
            }
        }
        function Reset-DrainFixture1709 {
            Reset-DrainFixture
            [System.IO.File]::WriteAllText((Join-Path $script:ShimDir 'ps_out.txt'), "claudish-proxy running", (New-Object System.Text.ASCIIEncoding))
            $script:Series1709 = @()
            $script:InFlight1709 = 0
            $script:DoorDead1709 = $false
            $script:AdmittedByTick1709 = $null
            $script:DeadAfterTick1709 = $false
            $script:Reads1709 = 0
            $script:Trace1709 = New-Object System.Collections.ArrayList
            $script:InspectSeenAtRead1709 = $null
            $script:WatchFreezeFlag1709 = $null
            $script:FlagSeen1709 = $false
            # #1295 - a probe home without base-url.txt, so the seat's real
            # door list never steers the order: one stub value is one read.
            $script:ProbeHome1709 = Join-Path $script:ShimDir 'probe-home-1709'
            $null = New-Item -ItemType Directory -Force -Path $script:ProbeHome1709
        }
        function New-ConsentHome1709 {
            # #306 consent: with this file present the drain TAKES the freeze
            # for a gesture. Nothing is opted in without it.
            param([string]$Name)
            $consentHome = Join-Path $TestDrive $Name
            $null = New-Item -ItemType Directory -Force -Path $consentHome
            [System.IO.File]::WriteAllText((Join-Path $consentHome 'drain-freeze.enabled'), 'enabled', (New-Object System.Text.UTF8Encoding($false)))
            return $consentHome
        }
        # A real /health for the REAL children: a true zero to every request
        # until the Nth ($BusyFromRequest, 1-based — 0 = never), then 1
        # stream. In a real child with no collector state the reads are, in
        # order: the initial sample (a zero ends the wait at once), the
        # action sample, the pre-verb sample, the post-restart one — so N = 3
        # is "a client is in flight at the ask right before the verb". The
        # journal lines the pins assert name each read, so a miscount shows.
        function New-FakeDoorProxy1709 {
            param([int]$BusyFromRequest = 0)
            $attempts = 3
            for ($attempt = 1; $attempt -le $attempts; $attempt++) {
                # An EPHEMERAL port per fixture plus a per-instance NONCE
                # echoed by /__nonce: readiness proves it reached ITS OWN
                # listener (#351) - a foreign 200 can never pass for ours.
                $probe = [System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::Loopback, 0)
                $probe.Start()
                $port = ([System.Net.IPEndPoint]$probe.LocalEndpoint).Port
                $probe.Stop()
                $nonce = [guid]::NewGuid().ToString('N')
                $url = "http://127.0.0.1:$port"
                $job = Start-Job -ScriptBlock {
                    param($port, $nonce, $busyFrom)
                    $served = 0
                    $l = [System.Net.HttpListener]::new()
                    $l.Prefixes.Add("http://127.0.0.1:$port/")
                    try { $l.Start() } catch { Write-Output ("BIND-ERR: " + $_.Exception.Message); return }
                    try {
                        while ($true) {
                            # Blocking GetContext on purpose: the Begin/End
                            # form never serves here (measured, #351).
                            $ctx = $l.GetContext()
                            $path = $ctx.Request.Url.AbsolutePath
                            if ($path -eq '/__stop') { $text = '{"stopping":true}' }
                            elseif ($path -eq '/__nonce') { $text = $nonce }
                            else {
                                $served++
                                $streams = 0
                                if ($busyFrom -gt 0 -and $served -ge $busyFrom) { $streams = 1 }
                                $text = '{"status":"ok","activeStreams":' + $streams + ',"pendingRequests":0}'
                            }
                            $buf = [System.Text.Encoding]::UTF8.GetBytes($text)
                            $ctx.Response.ContentType = 'application/json'
                            $ctx.Response.ContentLength64 = $buf.Length
                            $ctx.Response.OutputStream.Write($buf, 0, $buf.Length)
                            $ctx.Response.Close()
                            if ($path -eq '/__stop') { break }
                        }
                    } catch { } finally { try { $l.Stop(); $l.Close() } catch { } }
                } -ArgumentList $port, $nonce, $BusyFromRequest
                $ready = $false
                for ($i = 0; $i -lt 60; $i++) {
                    try {
                        $resp = Invoke-WebRequest -Uri "$url/__nonce" -TimeoutSec 2 -UseBasicParsing
                        if ("$($resp.Content)" -match $nonce) { $ready = $true; break }
                    } catch { }
                    Start-Sleep -Milliseconds 200
                }
                if ($ready) { return [pscustomobject]@{ Job = $job; Port = $port; Url = $url; Nonce = $nonce; Ready = $ready } }
                Stop-Job -Job $job -ErrorAction SilentlyContinue
                Remove-Job -Job $job -Force -ErrorAction SilentlyContinue
            }
            throw "fake door proxy never answered its own nonce after $attempts attempts (#1709)"
        }
        # A COOPERATIVE stop through the listener ITSELF (#351): the job
        # answers /__stop, breaks out and runs its own finally.
        function Remove-FakeDoorProxy1709($fake) {
            if (-not $fake) { return }
            try { $null = Invoke-WebRequest -Uri "$($fake.Url)/__stop" -TimeoutSec 3 -UseBasicParsing } catch { }
            $null = Wait-Job -Job $fake.Job -Timeout 5
            Stop-Job -Job $fake.Job -ErrorAction SilentlyContinue
            Remove-Job -Job $fake.Job -Force -ErrorAction SilentlyContinue
        }
        function New-ChildHome1709 {
            param([string]$Name)
            $childHome = Join-Path $script:TestDir $Name
            $null = New-Item -ItemType Directory -Force -Path $childHome
            return $childHome
        }
        # The two reads the real-child pins do while a child may still be
        # appending: FileShare ReadWrite, so the reader never refuses the
        # writer (#1230's measured shape).
        function Read-SharedRaw1709 {
            param([string]$Path)
            if (-not (Test-Path -LiteralPath $Path)) { return '' }
            $fs = $null
            try {
                $fs = [System.IO.File]::Open($Path, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::ReadWrite)
                $sr = New-Object System.IO.StreamReader($fs)
                return $sr.ReadToEnd()
            } catch {
                return ''
            } finally {
                if ($fs) { $fs.Dispose() }
            }
        }
        # A sandboxed real child ALWAYS names both: -ClaudishHome alone
        # leaves the journal at $USERPROFILE\.claudish\drain.log, i.e.
        # PRODUCTION (header note of the script).
        function Invoke-RealChild1709 {
            param([string[]]$ChildArgs)
            $out = & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $script:DrainScript @ChildArgs 2>&1
            return [pscustomobject]@{ ExitCode = $LASTEXITCODE; Text = (@($out) -join "`n") }
        }
    }
    AfterAll {
        Set-Item -Path Function:\Get-ClaudishProxyHealth -Value $script:OrigHealthProbe1709
        Set-Item -Path Function:\Invoke-DrainFailoverEventsTick -Value $script:OrigTick1709
    }

    It 'a stream admitted after the action sample, during the #368 tick: the pre-verb sample aborts — no verb, one OUTCOME aborted, the freeze it took released (AC1)' {
        Reset-DrainFixture1709
        # Busy at the initial sample and at the 1 s poll; the poll at 2 s
        # reads the TRUE ZERO (the decision). From there the door answers
        # what is in flight: nothing at the action sample — then the tick
        # admits one client, and the next ask is the pre-verb sample.
        $script:Series1709 = @(6, 6, 0)
        $script:AdmittedByTick1709 = 1
        # Consent is GIVEN: the freeze IS taken before the tick, on this
        # gate's watch — so this pin is also the one that sees it released.
        $freezeHome = New-ConsentHome1709 -Name 'rq1709-admit-home'
        $script:WatchFreezeFlag1709 = Join-Path $freezeHome 'drain-freeze'

        $r = Invoke-ClaudishDrainedRestart -Reason 'pin-1709-admit' -ProbeClaudishHome $script:ProbeHome1709 -Url 'http://127.0.0.1:1' -MaxWait 4 -ObserveSec 3 -PollSec 1 -RequireZero -FreezeClaudishHome $freezeHome
        $r | Should -BeFalse
        $log = Get-DrainLogText
        # THE ORDER, read off the door: the action sample answered 0, THEN
        # the tick ran and admitted, THEN the pre-verb sample read 1.
        ($script:Trace1709 -join ',') | Should -Be 'read=6,read=6,read=0,read=0,tick,read=1'
        # Initial, poll, decision, action, pre-verb — and nothing after.
        $script:Reads1709 | Should -Be 5
        # The no-op bracket's StartedAt read was already logged when the
        # pre-verb sample was read (the 5th read): only the verb separates
        # the sample from the gesture.
        $script:InspectSeenAtRead1709 | Should -Be 5
        ([regex]::Matches($log, 'OUTCOME')).Count | Should -Be 1
        $log | Should -Match 'decision->action \d+ms; streams at decision 0, at action 0'
        $log | Should -Match 'action->verb \d+ms; streams at decision 0, at action 0, right before the verb 1'
        $log | Should -Match 'RESTART ABORTED \(pin-1709-admit\): waited 2s for a true zero, read 0 at decision and 0 at action — the pre-verb sample read 1 stream\(s\) — nothing restarted \(-RequireZero, #1709\) \(wall \d+s\)'
        $log | Should -Match 'OUTCOME aborted \(pin-1709-admit: zero at decision and at action, 1 stream\(s\) right before the verb — nothing restarted\) \(wall \d+s\)'
        # Not the action-sample abort: that gate passed.
        $log | Should -Not -Match 'action sample read'
        # AC3 — no gesture, so no sentence claiming one.
        $log | Should -Not -Match 'no client interrupted'
        $log | Should -Not -Match 'RESTART \(pin-1709-admit\): started at'
        # No verb. The only docker calls are reads: the door probe, and the
        # no-op bracket's StartedAt.
        $calls = Get-CallsText
        $calls | Should -Not -Match '(?m)^(restart|compose|stop|rm|start|kill)\b'
        $calls | Should -Match '(?m)^inspect .*State\.StartedAt'
        # The freeze: consented, so TAKEN before the tick (the NOT HONORED
        # line is written only inside the armed branch), on disk at the
        # pre-verb read, and released by the wrapper when the abort
        # returned — as it is for the #1617 refusal.
        $log | Should -Match 'FREEZE NOT HONORED \(proxy=no-signal\)'
        $script:FlagSeen1709 | Should -BeTrue
        Test-Path -LiteralPath (Join-Path $freezeHome 'drain-freeze') | Should -BeFalse
        $script:DrainFreezeArmed | Should -BeFalse
        $script:DrainFreezeConfirmed | Should -BeFalse
        # The whole record, for a caller that journals its cycle (#1321):
        # "Kind: Detail", the wall tag on the log line only.
        $script:DrainOutcome | Should -Be 'aborted: pin-1709-admit: zero at decision and at action, 1 stream(s) right before the verb — nothing restarted'
        $script:DrainCutClients | Should -BeNullOrEmpty
        $script:DrainPerformed | Should -BeFalse
        $script:DrainDeferral | Should -BeNullOrEmpty
        $script:WatchFreezeFlag1709 = $null
    }

    It 'a door that went dead during the tick: the pre-verb sample came back silent — the same abort, no verb (AC2)' {
        Reset-DrainFixture1709
        $script:Series1709 = @(6, 6, 0)
        $script:AdmittedByTick1709 = 0
        $script:DeadAfterTick1709 = $true

        $r = Invoke-ClaudishDrainedRestart -Reason 'pin-1709-silent' -ProbeClaudishHome $script:ProbeHome1709 -Url 'http://127.0.0.1:1' -MaxWait 4 -ObserveSec 3 -PollSec 1 -RequireZero
        $r | Should -BeFalse
        $log = Get-DrainLogText
        ($script:Trace1709 -join ',') | Should -Be 'read=6,read=6,read=0,read=0,tick,read=silent'
        $script:Reads1709 | Should -Be 5
        ([regex]::Matches($log, 'OUTCOME')).Count | Should -Be 1
        $log | Should -Match 'action->verb \d+ms; streams at decision 0, at action 0, right before the verb no-signal'
        $log | Should -Match 'RESTART ABORTED \(pin-1709-silent\): waited 2s for a true zero, read 0 at decision and 0 at action — the pre-verb sample came back silent \(no door answered: http://127\.0\.0\.1:1\) — nothing restarted \(-RequireZero, #1709\) \(wall \d+s\)'
        $log | Should -Match 'OUTCOME aborted \(pin-1709-silent: zero at decision and at action, no /health signal right before the verb — nothing restarted\) \(wall \d+s\)'
        $script:DrainOutcome | Should -Be 'aborted: pin-1709-silent: zero at decision and at action, no /health signal right before the verb — nothing restarted'
        $log | Should -Not -Match 'action sample read'
        $log | Should -Not -Match 'no client interrupted'
        Get-CallsText | Should -Not -Match '(?m)^(restart|compose|stop|rm|start|kill)\b'
        $script:DrainCutClients | Should -BeNullOrEmpty
        $script:DrainPerformed | Should -BeFalse
    }

    It 'a client awaiting its first byte right before the verb is not a zero either — the abort names it (#1262)' {
        Reset-DrainFixture1709
        $script:Series1709 = @(6, 6, 0)
        $script:AdmittedByTick1709 = [pscustomobject]@{ A = 0; P = 1 }

        $r = Invoke-ClaudishDrainedRestart -Reason 'pin-1709-pending' -ProbeClaudishHome $script:ProbeHome1709 -Url 'http://127.0.0.1:1' -MaxWait 4 -ObserveSec 3 -PollSec 1 -RequireZero
        $r | Should -BeFalse
        $log = Get-DrainLogText
        ($script:Trace1709 -join ',') | Should -Be 'read=6,read=6,read=0,read=0,tick,read=0+1'
        ([regex]::Matches($log, 'OUTCOME')).Count | Should -Be 1
        $log | Should -Match 'action->verb \d+ms; streams at decision 0, at action 0, right before the verb 0'
        $log | Should -Match 'RESTART ABORTED \(pin-1709-pending\): waited 2s for a true zero, read 0 at decision and 0 at action — the pre-verb sample read 0 stream\(s\) \+ 1 client\(s\) awaiting their first byte — nothing restarted \(-RequireZero, #1709\) \(wall \d+s\)'
        $log | Should -Match 'OUTCOME aborted \(pin-1709-pending: zero at decision and at action, 0 stream\(s\) right before the verb \+ 1 client\(s\) awaiting their first byte — nothing restarted\) \(wall \d+s\)'
        $script:DrainOutcome | Should -Be 'aborted: pin-1709-pending: zero at decision and at action, 0 stream(s) right before the verb + 1 client(s) awaiting their first byte — nothing restarted'
        $log | Should -Not -Match 'no client interrupted'
        Get-CallsText | Should -Not -Match '(?m)^(restart|compose|stop|rm|start|kill)\b'
        $script:DrainCutClients | Should -BeNullOrEmpty
        $script:DrainPerformed | Should -BeFalse
    }

    It 'zero at all three asks: the gesture lands, the claim line is written once and AFTER the third reading, the freeze is released — one read more than before, counted (AC3, #1265)' {
        Reset-DrainFixture1709
        $script:Series1709 = @(6, 6, 0)
        # The tick ran and nobody came.
        $script:AdmittedByTick1709 = 0
        $freezeHome = New-ConsentHome1709 -Name 'rq1709-lands-home'
        $script:WatchFreezeFlag1709 = Join-Path $freezeHome 'drain-freeze'

        $r = Invoke-ClaudishDrainedRestart -Reason 'pin-1709-lands' -ProbeClaudishHome $script:ProbeHome1709 -Url 'http://127.0.0.1:1' -MaxWait 4 -ObserveSec 3 -PollSec 1 -RequireZero -FreezeClaudishHome $freezeHome
        $r | Should -BeTrue
        Get-CallsText | Should -Match '(?m)^restart -t 120 claudish-proxy'
        $log = Get-DrainLogText
        ($script:Trace1709 -join ',') | Should -Be 'read=6,read=6,read=0,read=0,tick,read=0,read=0'
        # #1265, ON PURPOSE: initial + poll + decision + action + PRE-VERB
        # + post-restart = 6. The default drain's 5 (pin H, and the control
        # below) gained nothing.
        $script:Reads1709 | Should -Be 6
        $script:InspectSeenAtRead1709 | Should -Be 5
        $log | Should -Match 'action->verb \d+ms; streams at decision 0, at action 0, right before the verb 0'
        # AC3: the claim, once, and only after the third reading.
        ([regex]::Matches($log, 'no client interrupted')).Count | Should -Be 1
        $log.IndexOf('action->verb') | Should -BeLessThan $log.IndexOf('no client interrupted')
        $log | Should -Match 'RESTART \(pin-1709-lands\): started at 6 stream\(s\), waited 2s, 0 in flight(?: via \S+)? — no client interrupted'
        $log | Should -Match 'OUTCOME success'
        $log | Should -Not -Match 'OUTCOME aborted'
        $script:DrainOutcome | Should -BeLike 'success:*'
        $script:DrainPerformed | Should -BeTrue
        $script:DrainCutClients | Should -Be 0
        # POSITIVE CONTROL of the freeze: taken (the armed branch's own
        # line) and released.
        $log | Should -Match 'FREEZE NOT HONORED \(proxy=no-signal\)'
        $script:FlagSeen1709 | Should -BeTrue
        Test-Path -LiteralPath (Join-Path $freezeHome 'drain-freeze') | Should -BeFalse
        $script:DrainFreezeArmed | Should -BeFalse
        $script:WatchFreezeFlag1709 = $null
    }

    It 'control: the SAME door WITHOUT the switch lands as before — no pre-verb read, the claim line where it always stood (the nightly drain untouched, #1265)' {
        Reset-DrainFixture1709
        $script:Series1709 = @(6, 6, 0)
        $script:AdmittedByTick1709 = 0

        $r = Invoke-ClaudishDrainedRestart -Reason 'pin-1709-default' -ProbeClaudishHome $script:ProbeHome1709 -Url 'http://127.0.0.1:1' -MaxWait 4 -ObserveSec 3 -PollSec 1
        $r | Should -BeTrue
        Get-CallsText | Should -Match '(?m)^restart -t 120 claudish-proxy'
        $log = Get-DrainLogText
        ($script:Trace1709 -join ',') | Should -Be 'read=6,read=6,read=0,read=0,tick,read=0'
        # #1265: 5 reads — initial, poll, decision, action, post-restart.
        # The pre-verb read belongs to the switch alone.
        $script:Reads1709 | Should -Be 5
        $log | Should -Not -Match 'action->verb'
        $log | Should -Not -Match '#1709'
        $log | Should -Match 'decision->action \d+ms; streams at decision 0, at action 0'
        # The wait's own summary, at the decision instant — before the
        # decision->action line, as it always was.
        ([regex]::Matches($log, 'no client interrupted')).Count | Should -Be 1
        $log.IndexOf('no client interrupted') | Should -BeLessThan $log.IndexOf('decision->action')
        $log | Should -Match 'OUTCOME success'
        $script:DrainOutcome | Should -BeLike 'success:*'
    }

    It 'the real entry point: a stream at the ask right before the verb — exit 2, no verb (AC1, a real 5.1 child)' {
        Reset-DrainFixture1709
        # Zero to the initial sample (the wait ends at once) and to the
        # action sample; 1 stream from the third /health request on — the
        # pre-verb sample. No collector state in the child's home: the tick
        # writes `FAILOVER-TICK absent` and runs nothing.
        $childHome = New-ChildHome1709 -Name 'rq1709-exit-home'
        $fake = New-FakeDoorProxy1709 -BusyFromRequest 3
        try {
            $fake.Ready | Should -BeTrue
            $log = Join-Path $childHome 'drain.log'
            $res = Invoke-RealChild1709 -ChildArgs @('-Reason', 'pin-1709-exit', '-ClaudishHome', $childHome, '-LogPath', $log,
                '-ProxyUrl', $fake.Url, '-MaxWaitSec', 4, '-RequireZero')
            $raw = [string](Read-SharedRaw1709 -Path $log)
            $evidence = "exit $($res.ExitCode)`njournal:`n$raw`nchild said: $($res.Text)"
            $res.ExitCode | Should -Be 2 -Because $evidence
            # The journal's order is the measured instance's, to the abort:
            # zero at the action sample, a stream before the verb.
            $raw | Should -Match 'decision->action \d+ms; streams at decision 0, at action 0' -Because $evidence
            $raw.IndexOf('decision->action') | Should -BeLessThan $raw.IndexOf('action->verb')
            $raw | Should -Match 'action->verb \d+ms; streams at decision 0, at action 0, right before the verb 1' -Because $evidence
            $raw | Should -Match 'OUTCOME aborted \(pin-1709-exit: zero at decision and at action, 1 stream\(s\) right before the verb — nothing restarted\) \(wall \d+s\)' -Because $evidence
            $raw | Should -Not -Match 'no client interrupted' -Because $evidence
            # The shim is on the child's PATH too: no verb was issued — the
            # reads alone, the no-op bracket's StartedAt among them.
            $calls = Get-CallsText
            $calls | Should -Not -Match '(?m)^(restart|compose|stop|rm|start|kill)\b' -Because $evidence
            $calls | Should -Match '(?m)^inspect .*State\.StartedAt' -Because $evidence
        } finally { Remove-FakeDoorProxy1709 $fake }
    }

    It 'the real entry point: a door still zero right before the verb — the gesture lands, exit 0, the claim line once after the third reading (AC3)' {
        Reset-DrainFixture1709
        $childHome = New-ChildHome1709 -Name 'rq1709-land-home'
        $fake = New-FakeDoorProxy1709
        try {
            $fake.Ready | Should -BeTrue
            $log = Join-Path $childHome 'drain.log'
            $res = Invoke-RealChild1709 -ChildArgs @('-Reason', 'pin-1709-child-lands', '-ClaudishHome', $childHome, '-LogPath', $log,
                '-ProxyUrl', $fake.Url, '-MaxWaitSec', 4, '-RequireZero')
            $raw = [string](Read-SharedRaw1709 -Path $log)
            $evidence = "exit $($res.ExitCode)`njournal:`n$raw`nchild said: $($res.Text)"
            $res.ExitCode | Should -Be 0 -Because $evidence
            $raw | Should -Match 'action->verb \d+ms; streams at decision 0, at action 0, right before the verb 0' -Because $evidence
            $raw | Should -Match 'OUTCOME success' -Because $evidence
            ([regex]::Matches($raw, 'no client interrupted')).Count | Should -Be 1 -Because $evidence
            $raw.IndexOf('action->verb') | Should -BeLessThan $raw.IndexOf('no client interrupted')
            Get-CallsText | Should -Match '(?m)^restart -t 120 claudish-proxy' -Because $evidence
        } finally { Remove-FakeDoorProxy1709 $fake }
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
