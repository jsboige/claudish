<#
    jsboige/claudish#1788: the watchdog's elective (proactive) restart can be
    suspended on ONE seat, by ONE file, without losing what repairs it.

    That restart is a service cut - every client it cuts is an agent losing
    its model path (po-2026, 15-17/12/2026: 5, 1 and 0 clients) - and no
    setting suspended it alone: the uptime threshold and the quiet window are
    constants of the script, and the #1291 cap only bounds how many clients a
    restart may cut (a restart at true zero always goes).

    <ClaudishHome>\proactive-restart.paused, carrying 'enabled' like every
    other consent of claudish-engine.psm1, pauses it:

      - the module half (Test-ProactiveRestartPaused, its own file) is pinned
        in claudish-engine.Tests.ps1;
      - here the REAL branch of the main script is cut out of the source and
        run, on the scaffolding of proactive-journal.Tests.ps1: a COUNTED
        drain stub, a probe stub (no test calls a proxy), and the `exit` of a
        performed restart kept under $script:CycleExit. The slice starts at
        the pause state (one statement before the pause read) and ends after
        the closer of the pause/uptime chain, on the line before Step 4. The
        pause reader is the module's own, and one case holds a REAL lock on
        the file: a stub that throws proved nothing - the shared consent
        reader swallows the fault (review of #1789);
      - a structure guard reads the AST: the pause is ONE clause, ahead of
        the uptime clause, under its own try and through its own reader, and
        the whole scripts tree
        holds ONE reader;
      - positive controls run the same harness on mutants rebuilt from the
        slice, and name the pin that kills each.

    Every case runs in a sandbox home and asserts on the SANDBOX paths.
    Pure ASCII on purpose: the file carries no BOM (encoding-bom.Tests.ps1).
    Pester 6: a helper a It block calls lives in BeforeAll.
#>

BeforeAll {
    $script:WatchdogPath = (Resolve-Path (Join-Path $PSScriptRoot '..\claudish-watchdog.ps1')).Path
    $script:ScriptsRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
    Import-Module (Join-Path $script:ScriptsRoot 'lib\claudish-engine.psm1') -Force
    $script:JournalName = 'proactive-restarts.log'

    # Keyed on code, on purpose: a comment may be rewritten, a line may not.
    $script:PauseInitLine = '$proactivePaused = $false'
    $script:PauseReadLine = 'try { $proactivePaused = [bool](Test-ProactiveRestartPaused -ClaudishHome $ClaudishHome) }'
    $script:PauseIfLine = 'if ($proactivePaused -and $uptimeHours -ge $ProactiveRestartHours) {'
    $script:UptimeElseIfLine = '} elseif ($uptimeHours -ge $ProactiveRestartHours) {'
    $script:FaultLine = 'catch { $proactivePaused = $true; $pauseFault = "$($_.Exception.Message)" }'
    $script:ExitLine = 'exit $(if ($verdictOk) { 0 } else { 1 })'

    # Line endings are normalised at every read of the watchdog: the anchors
    # slice the source on LF, and a CRLF checkout never finds them.
    function Read-WatchdogSource([string]$Path) {
        (Get-Content -LiteralPath $Path -Raw) -replace "`r`n", "`n"
    }

    function Get-PauseSlice([string]$Source) {
        # Whatever line endings the caller read the source with, the slice is LF.
        $Source = $Source -replace "`r`n", "`n"
        $start = $Source.IndexOf($script:PauseInitLine)
        if ($start -lt 0) { throw 'the pause state was not found in claudish-watchdog.ps1' }
        # The slice ends AFTER the closer of the pause/uptime chain: that
        # closer is the column-0 brace on the line before Step 4. Step 3 sits
        # at the top level of the script - nothing is opened before the cut
        # and closed after it, so the brace belongs to the chain. Cut short
        # of it, the slice is one brace short and cannot run (measured
        # 17/12/2026: "missing closing }" raised at the elseif).
        $tail = [regex]::Match($Source.Substring($start), '(?m)^\}\r?\n\r?\n# Step 4: Real tool-call streaming test')
        if (-not $tail.Success) { throw 'the end of the proactive branch (before Step 4) was not found in claudish-watchdog.ps1' }
        $slice = $Source.Substring($start, $tail.Index + 1)
        # The `exit` would end the test host: its value is kept under
        # $script:CycleExit, and the slice returns where the script exits.
        if (([regex]::Matches($slice, [regex]::Escape($script:ExitLine))).Count -ne 1) {
            throw "the performed restart's exit line was not found exactly once in the slice - refusing to run it ($script:ExitLine)"
        }
        return $slice.Replace($script:ExitLine, '$script:CycleExit = $(if ($verdictOk) { 0 } else { 1 }); return') + "`n" + '$script:CycleWentOn = $true'
    }
    $script:PauseSlice = Get-PauseSlice (Read-WatchdogSource $script:WatchdogPath)

    function Get-MutantSlice {
        # An advanced function on purpose: a surplus argument (a `+` read in
        # command mode) is a binding error, never a silently dropped mutant.
        [CmdletBinding()]
        param([string]$From, [string]$To)
        # The real slice with ONE text changed: the anchor must be found
        # exactly once, or the mutant is not the one the control names.
        if (([regex]::Matches($script:PauseSlice, [regex]::Escape($From))).Count -ne 1) {
            throw "mutant anchor not found exactly once in the slice: $From"
        }
        return $script:PauseSlice.Replace($From, $To)
    }

    # Runs the REAL branch. The script is dot-sourced into this function's
    # own scope: the `Write-Log` and `Write-ProactiveJournal` the branch calls
    # are the script's own, pointed at the sandbox by its -ClaudishHome.
    function Invoke-PauseRun {
        param($SandboxHome, [double]$Uptime = 30.5, [string]$Slice = $script:PauseSlice, [switch]$ReadThrows, [switch]$SharedReader)
        # Kept under names no dot-sourced script assigns.
        $run = @{ Uptime = $Uptime; Slice = $Slice; ReadThrows = [bool]$ReadThrows; SharedReader = [bool]$SharedReader }
        . $script:WatchdogPath -ClaudishHome $SandboxHome
        if ($ClaudishHome -ne $SandboxHome -or $LogPath -ne (Join-Path $SandboxHome 'watchdog.log')) {
            throw 'the branch would run outside its sandbox - refused'
        }
        function Test-ProxyWithTools {
            # A test never calls a proxy.
            return [pscustomobject]@{ Ok = $true; Detail = 'stubbed probe - a test never calls a proxy' }
        }
        function Get-ProxySeatRole {
            return 'relay-nominal'
        }
        function Invoke-ClaudishDrainedRestart {
            # The gesture under test, COUNTED. It returns the wrapper's
            # success shape, so a restart that runs goes to its end.
            $script:DrainCalls = [int]$script:DrainCalls + 1
            $script:DrainDeferral = $null
            $script:DrainCutClients = 0
            $script:DrainPerformed = $true
            $script:DrainOutcome = 'success: docker restart returned'
            return $true
        }
        if ($run.ReadThrows) {
            # The module's reader, replaced by one that cannot read: what a
            # locked or unreadable consent file looks like from the branch.
            function Test-ProactiveRestartPaused { throw 'the pause file is locked' }
        }
        if ($run.SharedReader) {
            # The reader of the first head (99813eaa): the pause routed
            # through the shared consent reader, which answers $false for a
            # file it cannot read. Otherwise the module's real reader is in
            # place: the locked-file cases run it, unmocked.
            function Test-ProactiveRestartPaused {
                param($ClaudishHome)
                return (claudish-engine\Test-ClaudishOptIn -ClaudishHome $ClaudishHome -FileName 'proactive-restart.paused')
            }
        }
        # A previous call's state must never survive into this one.
        $script:DrainCalls = 0
        $script:CycleWentOn = $false
        $script:CycleExit = $null
        # What the main script computed before its pause read: the quiet
        # window is open, the threshold and the cap are the script's own.
        $inQuietWindow = $true
        $ProactiveRestartHours = 11
        $ProactiveMaxCut = [pscustomobject]@{ Value = 10; Source = 'test' }
        $uptimeHours = $run.Uptime
        $null = & ([scriptblock]::Create($run.Slice))
    }

    function Get-RunLogLines([string]$Log) {
        # Every line of the branch, and nothing the dot-sourced script wrote
        # before it.
        if (-not (Test-Path -LiteralPath $Log)) { return @() }
        return @((Get-Content -LiteralPath $Log) | Where-Object { $_ -match 'PROACTIVE' })
    }

    function Get-RunRecords([string]$Journal) {
        if (-not (Test-Path -LiteralPath $Journal)) { return @() }
        foreach ($line in Get-Content -LiteralPath $Journal -Encoding UTF8) {
            ,@($line.Split("`t"))
        }
    }

    function New-LockedPauseFile([string]$Path) {
        # The pause file, armed, then held with NO sharing by this process
        # until the caller disposes the handle it returns: a real lock on
        # both interpreters (IOException under pwsh 7.6.11 and 5.1.26100).
        Set-Content -Path $Path -Value 'enabled' -NoNewline
        return [System.IO.File]::Open($Path, [System.IO.FileMode]::Open, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::None)
    }

    function Get-PauseFile([string]$SandboxDir) {
        # No parameter and no variable here is ever named like the automatic
        # HOME variable: that one is read-only, and assigning it fails.
        return (Join-Path $SandboxDir (Get-ProactiveRestartPausedFileName))
    }
}

Describe 'Main wiring, run - the pause file suspends the elective restart (#1788)' {
    BeforeEach {
        $script:RunHome = Join-Path $TestDrive ([guid]::NewGuid().ToString('n'))
        New-Item -ItemType Directory -Path $script:RunHome -Force | Out-Null
        $script:RunJournal = Join-Path $script:RunHome $script:JournalName
        $script:RunLog = Join-Path $script:RunHome 'watchdog.log'
    }

    It 'the slice is the real branch: one pause read, one named line, one drain call' {
        $s = $script:PauseSlice
        $s.StartsWith($script:PauseInitLine) | Should -BeTrue
        ([regex]::Matches($s, [regex]::Escape('Test-ProactiveRestartPaused -ClaudishHome $ClaudishHome'))).Count | Should -Be 1
        ([regex]::Matches($s, 'PROACTIVE-PAUSED')).Count | Should -Be 1
        ([regex]::Matches($s, 'Invoke-ClaudishDrainedRestart')).Count | Should -Be 1
        $s.Contains('$script:CycleWentOn = $true') | Should -BeTrue
        # The chain's closer is IN the slice: cut short of it, nothing runs.
        $s.Contains('    }' + "`n}" + "`n" + '$script:CycleWentOn = $true') | Should -BeTrue
    }

    It 'no pause file: nothing changes - the restart runs, is journaled performed, and the cycle ends there' {
        Invoke-PauseRun -SandboxHome $script:RunHome
        $script:DrainCalls | Should -Be 1
        $records = @(Get-RunRecords $script:RunJournal)
        $records.Count | Should -Be 1
        $records[0][1] | Should -Be 'performed'
        (@(Get-RunLogLines $script:RunLog | Where-Object { $_ -match 'PROACTIVE-PAUSED' }).Count) | Should -Be 0
        $script:CycleWentOn | Should -BeFalse
    }

    It 'pause file armed: the drain is never called, one named line says why, nothing is journaled, and the cycle goes on' {
        Set-Content -Path (Get-PauseFile $script:RunHome) -Value 'enabled'
        Invoke-PauseRun -SandboxHome $script:RunHome
        $script:DrainCalls | Should -Be 0
        $lines = @(Get-RunLogLines $script:RunLog)
        $lines.Count | Should -Be 1
        # In the uptime the seat culture shows (30.5 or 30,5), as in the line
        # the main script has always logged.
        $lines[0] | Should -Match 'PROACTIVE-PAUSED: uptime 30[.,]5h >= 11h'
        $lines[0] | Should -Match ([regex]::Escape((Get-PauseFile $script:RunHome)) + ' is armed: no elective restart')
        $lines[0] | Should -Match 'the hang recovery, the dead-container relaunch and the engine relaunch stay armed'
        Test-Path -LiteralPath $script:RunJournal | Should -BeFalse
        # Hang detection still gets its turn: nothing ended the cycle.
        $script:CycleWentOn | Should -BeTrue
    }

    It 'pause file armed on a container younger than the threshold: quiet - no line, no restart, and the cycle goes on' {
        Set-Content -Path (Get-PauseFile $script:RunHome) -Value 'enabled'
        Invoke-PauseRun -SandboxHome $script:RunHome -Uptime 2.5
        $script:DrainCalls | Should -Be 0
        @(Get-RunLogLines $script:RunLog).Count | Should -Be 0
        $script:CycleWentOn | Should -BeTrue
    }

    It 'a stray empty file is not a pause: the restart runs (the token is required, as for every consent)' {
        Set-Content -Path (Get-PauseFile $script:RunHome) -Value '' -NoNewline
        Invoke-PauseRun -SandboxHome $script:RunHome
        $script:DrainCalls | Should -Be 1
        (@(Get-RunLogLines $script:RunLog | Where-Object { $_ -match 'PROACTIVE-PAUSED' }).Count) | Should -Be 0
    }

    It 'a pause read that throws is not "absent": no restart, the fault is said in the named line, and the cycle goes on' {
        Invoke-PauseRun -SandboxHome $script:RunHome -ReadThrows
        $script:DrainCalls | Should -Be 0
        $lines = @(Get-RunLogLines $script:RunLog)
        $lines.Count | Should -Be 1
        $lines[0] | Should -Match 'PROACTIVE-PAUSED: uptime 30[.,]5h >= 11h'
        $lines[0] | Should -Match 'its file could not be read \(the pause file is locked\) - read as paused: no elective restart'
        Test-Path -LiteralPath $script:RunJournal | Should -BeFalse
        $script:CycleWentOn | Should -BeTrue
    }

    It 'a pause file LOCKED by another process, with the real reader: no restart, the fault is said in the named line, and the cycle goes on' {
        $file = Get-PauseFile $script:RunHome
        $lock = New-LockedPauseFile $file
        try {
            Invoke-PauseRun -SandboxHome $script:RunHome
        } finally {
            $lock.Dispose()
        }
        # The watchdog leaves the pause where it is: only its owner lifts it.
        (Get-Content -LiteralPath $file -Raw) | Should -Be 'enabled'
        $script:DrainCalls | Should -Be 0
        $lines = @(Get-RunLogLines $script:RunLog)
        $lines.Count | Should -Be 1
        $lines[0] | Should -Match 'PROACTIVE-PAUSED: uptime 30[.,]5h >= 11h'
        # The fault itself is said, in the OS language - pinned on its place
        # in the line, and by the name of the file it names.
        $lines[0] | Should -Match 'its file could not be read \(.+\) - read as paused: no elective restart'
        $lines[0] | Should -Match ([regex]::Escape((Get-ProactiveRestartPausedFileName)))
        Test-Path -LiteralPath $script:RunJournal | Should -BeFalse
        $script:CycleWentOn | Should -BeTrue
    }

    It 'the pause ends with the file: once it is gone the next cycle restarts as before' {
        $file = Get-PauseFile $script:RunHome
        Set-Content -Path $file -Value 'enabled'
        Invoke-PauseRun -SandboxHome $script:RunHome
        $script:DrainCalls | Should -Be 0
        Remove-Item -LiteralPath $file -Force
        Invoke-PauseRun -SandboxHome $script:RunHome
        $script:DrainCalls | Should -Be 1
        @(Get-RunRecords $script:RunJournal).Count | Should -Be 1
    }
}

Describe 'Main wiring, structure - one reader, one clause, ahead of the restart (#1788)' {
    BeforeAll {
        $script:WdTokens = $null
        $script:WdErrors = $null
        $script:WdAst = [System.Management.Automation.Language.Parser]::ParseFile($script:WatchdogPath, [ref]$script:WdTokens, [ref]$script:WdErrors)

        function Get-CommandCalls([System.Management.Automation.Language.Ast]$Root, [string]$Name) {
            return @($Root.FindAll({ param($n) $n -is [System.Management.Automation.Language.CommandAst] -and $n.GetCommandName() -eq $Name }, $true))
        }

        function Test-PauseWiring([System.Management.Automation.Language.Ast]$Ast) {
            $problems = @()
            # 1. ONE read, through the module's reader.
            $reads = @(Get-CommandCalls $Ast 'Test-ProactiveRestartPaused')
            if ($reads.Count -ne 1) { $problems += "the pause is read $($reads.Count) time(s) (expected exactly one)" }

            # 1b. Through the module's reader, NEVER the shared consent one:
            #     it answers "not paused" for a file it cannot read, and the
            #     restart would run while the seat believes it paused. Keyed on
            #     the pause's own file name, so that another consent, read
            #     through the shared reader for its own reasons, is not this.
            $sharedPauseReads = @(Get-CommandCalls $Ast 'Test-ClaudishOptIn' | Where-Object {
                $_.Extent.Text -match 'proactive-restart\.paused|ProactiveRestartPausedFileName'
            })
            if ($sharedPauseReads.Count -ne 0) { $problems += "the pause is read through the shared consent reader $($sharedPauseReads.Count) time(s): a file that cannot be read would count as absent" }

            # 2. The pause clause: an if keyed on the pause AND the uptime
            #    threshold, with the uptime branch as its elseif.
            $pauseIfs = @($Ast.FindAll({ param($n)
                $n -is [System.Management.Automation.Language.IfStatementAst] -and
                $n.Clauses.Count -ge 1 -and $n.Clauses[0].Item1.Extent.Text -match '\$proactivePaused\b'
            }, $true))
            if ($pauseIfs.Count -ne 1) {
                $problems += "the pause clause is not in the expected shape: $($pauseIfs.Count) if statement(s) keyed on the pause (expected exactly one)"
                return $problems
            }
            $if = $pauseIfs[0]
            $first = $if.Clauses[0].Item1.Extent.Text
            if ($first -notmatch '\$uptimeHours -ge \$ProactiveRestartHours') {
                $problems += "the pause clause is not keyed on the uptime threshold: '$first'"
            }

            # 3. The paused branch: ONE named line, and NO restart under it.
            #    Keyed on the command and on the literal text of its argument:
            #    the line is an EXPANDABLE string (it carries the uptime), a
            #    class the AST keeps apart from the string constants.
            $pausedBody = $if.Clauses[0].Item2
            $named = @(Get-CommandCalls $pausedBody 'Write-Log' | Where-Object {
                $_.CommandElements.Count -ge 2 -and $_.CommandElements[1].Extent.Text -match 'PROACTIVE-PAUSED:'
            })
            if ($named.Count -ne 1) { $problems += "the paused branch writes the PROACTIVE-PAUSED line $($named.Count) time(s) (expected exactly one)" }
            $pausedDrains = @(Get-CommandCalls $pausedBody 'Invoke-ClaudishDrainedRestart')
            if ($pausedDrains.Count -ne 0) { $problems += "the paused branch restarts: $($pausedDrains.Count) drain call(s) under the pause clause" }

            # 4. The next clause is the uptime branch, and it holds the restart.
            if ($if.Clauses.Count -ne 2) {
                $problems += "the pause chain has $($if.Clauses.Count) clauses (expected exactly two: the pause, then the uptime)"
            } else {
                $second = $if.Clauses[1].Item1.Extent.Text
                if ($second -ne '$uptimeHours -ge $ProactiveRestartHours') {
                    $problems += "the clause after the pause is not the uptime branch: '$second'"
                }
                $restarts = @(Get-CommandCalls $if.Clauses[1].Item2 'Invoke-ClaudishDrainedRestart')
                if ($restarts.Count -ne 1) { $problems += "the uptime branch holds $($restarts.Count) drain call(s) (expected exactly one)" }
            }
            if ($null -ne $if.ElseClause) { $problems += 'the pause chain has an else clause: a seat that is neither paused nor due would take a branch' }

            # 5. Every read sits under its OWN try, and that try has a catch: a
            #    fault cannot end the cycle. The statement block the read is a
            #    statement of must be a try's body - under a try opened higher
            #    up, the cycle would still end, on that try's own terms.
            foreach ($read in $reads) {
                $node = $read
                while ($null -ne $node -and $node -isnot [System.Management.Automation.Language.StatementBlockAst]) { $node = $node.Parent }
                $ownTry = ($null -ne $node -and $node.Parent -is [System.Management.Automation.Language.TryStatementAst] -and
                    [object]::ReferenceEquals($node.Parent.Body, $node) -and @($node.Parent.CatchClauses).Count -gt 0)
                if (-not $ownTry) { $problems += 'the pause read is not under its own try: a file that cannot be read would end the cycle' }
            }
            return $problems
        }

        function Get-TextAst([string]$Source) {
            $t = $null
            $e = $null
            return [System.Management.Automation.Language.Parser]::ParseInput($Source, [ref]$t, [ref]$e)
        }
    }

    It 'the guard reads the real script and flags nothing' {
        @(Test-PauseWiring $script:WdAst).Count | Should -Be 0
    }

    It 'the watchdog never spells the file name: it goes through the module reader' {
        $src = Read-WatchdogSource $script:WatchdogPath
        ([regex]::Matches($src, [regex]::Escape('proactive-restart.paused'))).Count | Should -Be 0
        ([regex]::Matches($src, [regex]::Escape('Test-ProactiveRestartPaused'))).Count | Should -Be 1
    }

    It 'ONE reader in the whole scripts tree: no other script, the drain included, reads the pause' {
        # The repairs (hang recovery, dead-container relaunch, engine
        # relaunch) live in other functions and other scripts: none of them
        # may consult the pause, or a paused seat would lose them.
        $files = @(Get-ChildItem -Path $script:ScriptsRoot -Recurse -File | Where-Object {
            ($_.Extension -eq '.ps1' -or $_.Extension -eq '.psm1') -and $_.FullName -notmatch '\\tests\\'
        })
        $files.Count | Should -BeGreaterThan 5
        $readers = foreach ($f in $files) {
            $text = Get-Content -LiteralPath $f.FullName -Raw
            $count = ([regex]::Matches($text, 'Test-ProactiveRestartPaused')).Count
            if ($count -gt 0) { "{0}={1}" -f $f.Name, $count }
        }
        # The watchdog calls it once; the module defines it and exports it.
        $readers = @($readers)
        $readers.Count | Should -Be 2
        ($readers -contains 'claudish-watchdog.ps1=1') | Should -BeTrue
        ($readers -contains 'claudish-engine.psm1=2') | Should -BeTrue
    }

    It 'positive control: the pause and the restart made siblings (no elseif) - the line is written AND the restart runs' {
        $broken = Read-WatchdogSource $script:WatchdogPath
        $broken.Contains($script:UptimeElseIfLine) | Should -BeTrue
        $broken = $broken.Replace($script:UptimeElseIfLine, '}' + "`n" + 'if ($uptimeHours -ge $ProactiveRestartHours) {')
        $problems = @(Test-PauseWiring (Get-TextAst $broken))
        $problems.Count | Should -Be 1
        $problems[0] | Should -Match 'the pause chain has 1 clauses \(expected exactly two: the pause, then the uptime\)'
    }

    It 'positive control: a drain call under the pause clause is flagged' {
        $broken = Read-WatchdogSource $script:WatchdogPath
        $broken.Contains($script:PauseIfLine) | Should -BeTrue
        $broken = $broken.Replace($script:PauseIfLine, $script:PauseIfLine + "`n" + '    $null = Invoke-ClaudishDrainedRestart -Reason mutant -Container c -Url u -MaxWait 1')
        $problems = @(Test-PauseWiring (Get-TextAst $broken))
        $problems.Count | Should -Be 1
        $problems[0] | Should -Match 'the paused branch restarts: 1 drain call\(s\) under the pause clause'
    }

    It 'positive control: the paused branch without its named line is flagged' {
        $broken = Read-WatchdogSource $script:WatchdogPath
        $broken.Contains('Write-Log "PROACTIVE-PAUSED:') | Should -BeTrue
        $broken = $broken.Replace('Write-Log "PROACTIVE-PAUSED:', 'Write-Log "PAUSED:')
        $problems = @(Test-PauseWiring (Get-TextAst $broken))
        $problems.Count | Should -Be 1
        $problems[0] | Should -Match 'the paused branch writes the PROACTIVE-PAUSED line 0 time\(s\) \(expected exactly one\)'
    }

    It 'positive control: a pause clause that no longer waits for the uptime is flagged' {
        $broken = Read-WatchdogSource $script:WatchdogPath
        $broken = $broken.Replace($script:PauseIfLine, 'if ($proactivePaused) {')
        $problems = @(Test-PauseWiring (Get-TextAst $broken))
        # ONE finding: the clause lost its uptime key. The chain is otherwise
        # whole - its second clause still holds the restart.
        $problems.Count | Should -Be 1
        $problems[0] | Should -Match 'the pause clause is not keyed on the uptime threshold'
    }

    It 'positive control: a second reader anywhere in the script is flagged' {
        $broken = Read-WatchdogSource $script:WatchdogPath
        $broken = $broken.Replace($script:PauseInitLine, '$null = Test-ProactiveRestartPaused -ClaudishHome $ClaudishHome' + "`n" + $script:PauseInitLine)
        $problems = @(Test-PauseWiring (Get-TextAst $broken))
        $problems.Count | Should -Be 2
        ($problems -contains 'the pause is read 2 time(s) (expected exactly one)') | Should -BeTrue
        ($problems | Where-Object { $_ -match 'not under its own try' }).Count | Should -Be 1
    }

    It 'positive control: a read outside the pause try is flagged' {
        $broken = Read-WatchdogSource $script:WatchdogPath
        $broken.Contains($script:PauseReadLine) | Should -BeTrue
        # The try stays (a no-op) and the catch keeps its partner: only the read moves out.
        $broken = $broken.Replace($script:PauseReadLine, 'try { $null = $null }' + "`n" + '    $proactivePaused = [bool](Test-ProactiveRestartPaused -ClaudishHome $ClaudishHome)')
        $problems = @(Test-PauseWiring (Get-TextAst $broken))
        $problems.Count | Should -Be 1
        $problems[0] | Should -Match 'the pause read is not under its own try'
    }

    It 'positive control: the pause read through the shared consent reader is flagged' {
        $broken = Read-WatchdogSource $script:WatchdogPath
        $broken.Contains($script:PauseInitLine) | Should -BeTrue
        $broken = $broken.Replace($script:PauseInitLine, '$null = Test-ClaudishOptIn -ClaudishHome $ClaudishHome -FileName ''proactive-restart.paused''' + "`n" + $script:PauseInitLine)
        $problems = @(Test-PauseWiring (Get-TextAst $broken))
        $problems.Count | Should -Be 1
        $problems[0] | Should -Match 'the pause is read through the shared consent reader 1 time\(s\)'
    }
}

Describe 'Positive controls, run - each mutant is killed by a named pin (#1788)' {
    BeforeEach {
        $script:RunHome = Join-Path $TestDrive ([guid]::NewGuid().ToString('n'))
        New-Item -ItemType Directory -Path $script:RunHome -Force | Out-Null
        $script:RunJournal = Join-Path $script:RunHome $script:JournalName
        $script:RunLog = Join-Path $script:RunHome 'watchdog.log'
    }

    It 'M1 - the read dropped (never paused): with the file armed the restart RUNS - killed by "pause file armed: the drain is never called"' {
        Set-Content -Path (Get-PauseFile $script:RunHome) -Value 'enabled'
        # The whole read goes: the try AND its catch (a catch alone is no script).
        Invoke-PauseRun -SandboxHome $script:RunHome -Slice (Get-MutantSlice ($script:PauseReadLine + "`n" + $script:FaultLine) '$proactivePaused = $false')
        $script:DrainCalls | Should -Be 1
    }

    It 'M2 - a fault read as absent: with the read throwing the restart RUNS - killed by "a pause read that throws is not absent"' {
        Invoke-PauseRun -SandboxHome $script:RunHome -ReadThrows -Slice (Get-MutantSlice $script:FaultLine 'catch { $proactivePaused = $false; $pauseFault = "$($_.Exception.Message)" }')
        $script:DrainCalls | Should -Be 1
    }

    It 'M3 - the line no longer waits for the uptime: a young paused container speaks - killed by "younger than the threshold: quiet"' {
        Set-Content -Path (Get-PauseFile $script:RunHome) -Value 'enabled'
        Invoke-PauseRun -SandboxHome $script:RunHome -Uptime 2.5 -Slice (Get-MutantSlice $script:PauseIfLine 'if ($proactivePaused) {')
        $script:DrainCalls | Should -Be 0
        @(Get-RunLogLines $script:RunLog).Count | Should -Be 1
    }

    It 'M4 - the pause and the restart made siblings: the line is written AND the restart runs - killed by "pause file armed: the drain is never called"' {
        Set-Content -Path (Get-PauseFile $script:RunHome) -Value 'enabled'
        Invoke-PauseRun -SandboxHome $script:RunHome -Slice (Get-MutantSlice $script:UptimeElseIfLine ('}' + "`n" + 'if ($uptimeHours -ge $ProactiveRestartHours) {'))
        $script:DrainCalls | Should -Be 1
        (@(Get-RunLogLines $script:RunLog | Where-Object { $_ -match 'PROACTIVE-PAUSED' }).Count) | Should -Be 1
    }

    It 'M5 - the pause routed through the shared consent reader (the defect of the first head): with the file LOCKED the restart RUNS - killed by "pause file LOCKED by another process, with the real reader"' {
        $lock = New-LockedPauseFile (Get-PauseFile $script:RunHome)
        try {
            Invoke-PauseRun -SandboxHome $script:RunHome -SharedReader
        } finally {
            $lock.Dispose()
        }
        $script:DrainCalls | Should -Be 1
    }
}
