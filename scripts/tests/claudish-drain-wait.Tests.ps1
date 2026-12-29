<#
    Pester 5 suite for claudish-drain.ps1 -- part 2 of 2: the wait and its
    readers (#1689).

    Run:  bun run test:scripts        (pwsh 7)
          bun run test:scripts:win51  (Windows PowerShell 5.1 — what the task runs)

    ITS OWN FILE (#1689)
    -------------------
    The second half of the file that was claudish-drain.Tests.ps1 on this
    branch until the port: Describes 11-17 of 17, cut on a Describe
    boundary -- main's boundary, so the two branches hold the same
    halves. The header of claudish-drain.Tests.ps1 says which Describe is
    where and why the cut sits where it does.

    Nothing moved but by the cut: the Describes below are the old file's
    lines, and no test was removed or skipped -- run with that file, the
    two hold the same 93 Its, plus the sandbox pin that each of the two
    files now carries last.

    THE FIXTURE BLOCK: scripts/tests/drain-harness.ps1 -- the sandbox, the
    docker.cmd shim and how it answers, the helpers -- dot-sourced inside
    BeforeAll as in the first half. Pester keeps a BeforeAll inside its
    own container, so a second file needs its own call.
#>

BeforeAll {
    # #1689 -- the fixture block (sandbox, docker.cmd shim, helpers) lives in
    # drain-harness.ps1, shared with claudish-drain-wait.Tests.ps1.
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
