<#
    jsboige/claudish#1321: the watchdog's elective restart leaves a record the
    worker cycle can relay, because a SYSTEM task holds no dashboard key.

    Three halves, one journal (~/.claudish/proactive-restarts.log):

      1. the writer - Write-ProactiveJournal appends one line per outcome,
         never stops the watchdog when the write fails, and the main script
         calls it for each outcome of the proactive restart: an AST guard AND
         a behavioural pin that runs the real branch - the wiring is the
         feature. `performed` is written only while the drain's success flag is
         set; a restart that neither happened nor deferred is `failed`, with
         the drain's terminal line as its cause (CR of the first head: a
         refused restart was journaled "performed");
      2. the drain - exposes what the gesture cut at its decision instant
         (pinned in claudish-drain-wait.Tests.ps1, #1291 Describe);
      3. the relay - scripts/relay-journal.ps1 reads from a byte watermark,
         never truncates, restarts from 0 on a journal smaller than its
         watermark instead of skipping, and moves the watermark only under
         -CommitWatermark -Through <offset>.<id>, the token its read printed
         after the records (a cycle whose post failed reads its records again;
         a record written between the read and the commit is read next cycle,
         never lost - the review's reproduction is pinned below).

    Every case runs the real functions in a sandbox home and asserts on the
    SANDBOX paths. Pester 6: a helper a It block calls lives in BeforeAll.
#>

BeforeAll {
    $script:WatchdogPath = (Resolve-Path (Join-Path $PSScriptRoot '..\claudish-watchdog.ps1')).Path
    $script:RelayPath = (Resolve-Path (Join-Path $PSScriptRoot '..\relay-journal.ps1')).Path
    $script:JournalName = 'proactive-restarts.log'

    # Line endings are normalised at every read of the watchdog: the anchors
    # below slice the source on LF, and a CRLF checkout (a Windows CI runner)
    # never finds them. Head 4f82ac642 in CI: 44 passed / 3 failed, the three
    # tests that rebuild the first head; the same three on a CRLF copy here.
    function Read-WatchdogSource([string]$Path) {
        (Get-Content -LiteralPath $Path -Raw) -replace "`r`n", "`n"
    }

    # #1321 CR - the first head of the PR, REBUILT from the current script: the
    # "performed" branch keyed on "no deferral" alone, and no "failed" branch.
    # Two controls run it (the AST guard and the behavioural pin): each must go
    # red on it, or it could not have caught the defect the review measured.
    # Keyed on code, on purpose: a comment may be rewritten, a branch may not.
    function Get-FirstHeadSource([string]$Source) {
        # Whatever line endings the caller read the source with, the anchors are LF.
        $Source = $Source -replace "`r`n", "`n"
        $head = '        } elseif ($script:DrainPerformed) {'
        $call = $Source.IndexOf('            Write-ProactiveJournal -Outcome "failed"')
        $branchElse = "`n        } else {`n"
        $chainEnd = "`n        }`n    }`n}"
        $headAt = $Source.IndexOf($head)
        # The failed branch: from the `} else {` that opens it (the last one
        # before its journal call) to the closers that end the whole chain.
        $from = $Source.LastIndexOf($branchElse, $call)
        $to = $Source.IndexOf($chainEnd, $call)
        if (-not ($headAt -gt 0 -and $headAt -lt $from -and $from -lt $call -and $call -lt $to)) {
            throw 'the proactive branch is not in the shape the first-head control expects (claudish-watchdog.ps1)'
        }
        $body = $Source.Substring($headAt + $head.Length, $from - ($headAt + $head.Length))
        return $Source.Substring(0, $headAt) + '        } else {' + $body + $chainEnd.Substring(1) + $Source.Substring($to + $chainEnd.Length)
    }
}

Describe 'Write-ProactiveJournal - the writer half (#1321)' {
    BeforeEach {
        $script:SandboxHome = Join-Path $TestDrive ([guid]::NewGuid().ToString('n'))
        New-Item -ItemType Directory -Path $script:SandboxHome -Force | Out-Null
        . $script:WatchdogPath -ClaudishHome $script:SandboxHome
        $script:JournalPath = Join-Path $script:SandboxHome $script:JournalName
        $script:WatchdogLog = Join-Path $script:SandboxHome 'watchdog.log'
    }

    It 'the sandbox is real: the record lands under the sandbox home, and a successful write logs nothing' {
        # $LogPath is the dot-sourced script's own variable. Without this the
        # assertions below could be reading production.
        $LogPath | Should -Be (Join-Path $script:SandboxHome 'watchdog.log')
        Write-ProactiveJournal -Outcome performed -Reason 'unit probe' -UptimeHours 12.5 -Detail 'clients_cut=0; cap=10'
        $script:JournalPath | Should -Be (Join-Path $script:SandboxHome $script:JournalName)
        Test-Path -LiteralPath $script:JournalPath | Should -BeTrue
        Test-Path -LiteralPath $script:WatchdogLog | Should -BeFalse
    }

    It 'a performed record carries the fields the DoD names, tab-separated' {
        $before = [DateTime]::UtcNow.AddSeconds(-2)
        Write-ProactiveJournal -Outcome performed -Reason 'proactive uptime 12.5h' -UptimeHours 12.5 -Detail 'clients_cut=0; cap=10'
        $f = @(Get-Content -LiteralPath $script:JournalPath -Encoding UTF8)[0].Split("`t")
        $f.Count | Should -Be 5
        $f[0] | Should -Match '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$'
        $stamp = [DateTime]::Parse($f[0], [System.Globalization.CultureInfo]::InvariantCulture)
        ($stamp.ToUniversalTime() -ge $before) | Should -BeTrue
        $f[1] | Should -Be 'performed'
        $f[2] | Should -Be 'uptime_h=12.5'
        $f[3] | Should -Be 'clients_cut=0; cap=10'
        $f[4] | Should -Be 'reason=proactive uptime 12.5h'
    }

    It 'the uptime is written in the invariant culture, whatever the seat culture (12.5, never 12,5)' {
        $culture = [System.Threading.Thread]::CurrentThread.CurrentCulture
        try {
            [System.Threading.Thread]::CurrentThread.CurrentCulture = [System.Globalization.CultureInfo]::GetCultureInfo('fr-FR')
            Write-ProactiveJournal -Outcome performed -Reason 'culture probe' -UptimeHours 12.5 -Detail 'clients_cut=0'
        } finally {
            [System.Threading.Thread]::CurrentThread.CurrentCulture = $culture
        }
        $f = @(Get-Content -LiteralPath $script:JournalPath -Encoding UTF8)[0].Split("`t")
        $f[2] | Should -Be 'uptime_h=12.5'
    }

    It 'a deferred record says so, with the cap it deferred above' {
        Write-ProactiveJournal -Outcome deferred -Reason 'proactive uptime 30.2h' -UptimeHours 30.2 -Detail 'deferred above cap 10; would_cut=14; waited_s=300'
        $f = @(Get-Content -LiteralPath $script:JournalPath -Encoding UTF8)[0].Split("`t")
        $f.Count | Should -Be 5
        $f[1] | Should -Be 'deferred'
        $f[2] | Should -Be 'uptime_h=30.2'
        $f[3] | Should -Be 'deferred above cap 10; would_cut=14; waited_s=300'
        $f[4] | Should -Be 'reason=proactive uptime 30.2h'
    }

    It 'a failed record says so, with the cause the drain named' {
        Write-ProactiveJournal -Outcome failed -Reason 'proactive uptime 30.2h' -UptimeHours 30.2 -Detail 'failed: docker restart exit 1'
        $f = @(Get-Content -LiteralPath $script:JournalPath -Encoding UTF8)[0].Split("`t")
        $f.Count | Should -Be 5
        $f[1] | Should -Be 'failed'
        $f[2] | Should -Be 'uptime_h=30.2'
        $f[3] | Should -Be 'failed: docker restart exit 1'
        $f[4] | Should -Be 'reason=proactive uptime 30.2h'
    }

    It 'the journal is append-only: a second record leaves the first byte-identical' {
        Write-ProactiveJournal -Outcome deferred -Reason 'cycle 1' -UptimeHours 24 -Detail 'deferred above cap 10; would_cut=3; waited_s=300'
        $first = [System.IO.File]::ReadAllText($script:JournalPath)
        Write-ProactiveJournal -Outcome performed -Reason 'cycle 2' -UptimeHours 24.3 -Detail 'clients_cut=0; cap=10'
        $after = [System.IO.File]::ReadAllText($script:JournalPath)
        $after.StartsWith($first) | Should -BeTrue
        @(Get-Content -LiteralPath $script:JournalPath -Encoding UTF8).Count | Should -Be 2
    }

    It 'an outcome outside the three names is refused, nothing is written' {
        { Write-ProactiveJournal -Outcome maybe -Reason 'x' -UptimeHours 1 } | Should -Throw
        Test-Path -LiteralPath $script:JournalPath | Should -BeFalse
    }

    It 'a write failure never stops the watchdog: one named line, and the caller goes on' {
        # A directory where the journal should be: every append fails.
        New-Item -ItemType Directory -Path $script:JournalPath -Force | Out-Null
        $continued = $false
        { Write-ProactiveJournal -Outcome performed -Reason 'x' -UptimeHours 1 -Detail 'clients_cut=0' } | Should -Not -Throw
        $continued = $true
        $continued | Should -BeTrue
        $log = Get-Content -LiteralPath $script:WatchdogLog -Raw
        $log | Should -Match 'PROACTIVE-JOURNAL: write failed \([A-Za-z.]+\)'
        (@($log -split "`n" | Where-Object { $_ -match 'PROACTIVE-JOURNAL' }).Count) | Should -Be 1
    }

    It 'the watchdog only writes: the journal name appears in the writer and nowhere that reads it' {
        $src = Get-Content -LiteralPath $script:WatchdogPath -Raw
        (@([regex]::Matches($src, 'proactive-restarts\.log')).Count) | Should -Be 1
        $src | Should -Not -Match 'Get-Content[^\r\n]*proactive-restarts'
        $src | Should -Not -Match 'Remove-Item[^\r\n]*proactive-restarts'
    }
}

Describe 'Write-PauseJournal - the pause episode in the journal (#1792)' {
    BeforeEach {
        $script:SandboxHome = Join-Path $TestDrive ([guid]::NewGuid().ToString('n'))
        New-Item -ItemType Directory -Path $script:SandboxHome -Force | Out-Null
        . $script:WatchdogPath -ClaudishHome $script:SandboxHome
        $script:JournalPath = Join-Path $script:SandboxHome $script:JournalName
        $script:WatchdogLog = Join-Path $script:SandboxHome 'watchdog.log'
    }

    It 'a pause-started record carries the five fields of the other outcomes: the pause in its detail, the file in its reason' {
        $before = [DateTime]::UtcNow.AddSeconds(-2)
        $landed = Write-PauseJournal -Outcome pause-started -Reason 'C:\Users\op\.claudish\proactive-restart.paused is armed' -UptimeHours 30.5 -Detail 'pause=armed'
        $landed | Should -BeTrue
        $LogPath | Should -Be (Join-Path $script:SandboxHome 'watchdog.log')
        $f = @(Get-Content -LiteralPath $script:JournalPath -Encoding UTF8)[0].Split("`t")
        $f.Count | Should -Be 5
        $f[0] | Should -Match '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$'
        $stamp = [DateTime]::Parse($f[0], [System.Globalization.CultureInfo]::InvariantCulture)
        ($stamp.ToUniversalTime() -ge $before) | Should -BeTrue
        $f[1] | Should -Be 'pause-started'
        $f[2] | Should -Be 'uptime_h=30.5'
        $f[3] | Should -Be 'pause=armed'
        $f[4] | Should -Be 'reason=C:\Users\op\.claudish\proactive-restart.paused is armed'
    }

    It 'a pause-ended record: the same fields, with restart_due in its detail' {
        Write-PauseJournal -Outcome pause-ended -Reason 'proactive-restart.paused no longer pauses the elective restart' -UptimeHours 12.25 -Detail 'restart_due=0' | Should -BeTrue
        $f = @(Get-Content -LiteralPath $script:JournalPath -Encoding UTF8)[0].Split("`t")
        $f.Count | Should -Be 5
        $f[1] | Should -Be 'pause-ended'
        $f[2] | Should -Be 'uptime_h=12.25'
        $f[3] | Should -Be 'restart_due=0'
        $f[4] | Should -Be 'reason=proactive-restart.paused no longer pauses the elective restart'
    }

    It 'the uptime is written in the invariant culture, whatever the seat culture (30,5 never)' {
        $culture = [System.Threading.Thread]::CurrentThread.CurrentCulture
        try {
            [System.Threading.Thread]::CurrentThread.CurrentCulture = [System.Globalization.CultureInfo]::GetCultureInfo('fr-FR')
            Write-PauseJournal -Outcome pause-started -Reason 'culture probe' -UptimeHours 30.5 -Detail 'pause=armed' | Should -BeTrue
        } finally {
            [System.Threading.Thread]::CurrentThread.CurrentCulture = $culture
        }
        $f = @(Get-Content -LiteralPath $script:JournalPath -Encoding UTF8)[0].Split("`t")
        $f[2] | Should -Be 'uptime_h=30.5'
    }

    It 'an outcome outside the two pause names is refused, nothing is written' {
        { Write-PauseJournal -Outcome paused -Reason 'x' -UptimeHours 1 } | Should -Throw
        Test-Path -LiteralPath $script:JournalPath | Should -BeFalse
    }

    It 'a write failure answers $false, logs ONE PAUSE-JOURNAL line, and never throws: the episode stays where it was' {
        # A directory where the journal should be: every append fails.
        New-Item -ItemType Directory -Path $script:JournalPath -Force | Out-Null
        $landed = 'not answered'
        try { $landed = Write-PauseJournal -Outcome pause-started -Reason 'x' -UptimeHours 1 -Detail 'pause=armed' } catch { $landed = "threw: $($_.Exception.Message)" }
        ($landed -is [bool]) | Should -BeTrue
        $landed | Should -BeFalse
        $log = Get-Content -LiteralPath $script:WatchdogLog -Raw
        $log | Should -Match 'PAUSE-JOURNAL: write failed \([A-Za-z.]+\)'
        (@($log -split "`n" | Where-Object { $_ -match 'PAUSE-JOURNAL' }).Count) | Should -Be 1
    }

    It 'the other writers still answer nothing: the elective and the hang records put no value on the pipeline' {
        $elective = @(Write-ProactiveJournal -Outcome performed -Reason 'x' -UptimeHours 1 -Detail 'clients_cut=0')
        $elective.Count | Should -Be 0
        $hang = @(Write-HangJournal -Outcome upstream-slow -Reason 'x' -UptimeHours 1 -Detail 'streak=1')
        $hang.Count | Should -Be 0
        (@(Get-Content -LiteralPath $script:JournalPath -Encoding UTF8)).Count | Should -Be 2
    }
}

Describe 'Main wiring AST guard - the proactive restart journals all three outcomes (#1321)' {
    BeforeAll {
        $script:WdTokens = $null
        $script:WdErrors = $null
        $script:WdAst = [System.Management.Automation.Language.Parser]::ParseFile($script:WatchdogPath, [ref]$script:WdTokens, [ref]$script:WdErrors)

        function Find-ProactiveJournalCalls([System.Management.Automation.Language.Ast]$Root) {
            $found = @()
            foreach ($cmd in $Root.FindAll({ param($n) $n -is [System.Management.Automation.Language.CommandAst] }, $true)) {
                if ($cmd.GetCommandName() -ne 'Write-ProactiveJournal') { continue }
                # On a parsed file a parameter's argument is the NEXT element
                # (.Argument is filled at binding, not at parse).
                $elements = @($cmd.CommandElements)
                $outcome = $null
                for ($i = 0; $i -lt $elements.Count - 1; $i++) {
                    if ($elements[$i] -is [System.Management.Automation.Language.CommandParameterAst] -and $elements[$i].ParameterName -eq 'Outcome') {
                        $outcome = $elements[$i + 1].Extent.Text.Trim("'", '"')
                    }
                }
                # then = inside the `if ($script:DrainDeferral)` block, elseif =
                # inside a later clause of that if, else = inside its else,
                # neither = anywhere else. Condition = the text of the clause the
                # call sits under ($null for else).
                $branch = 'neither'
                $condition = $null
                $node = $cmd.Parent
                while ($null -ne $node -and $node -isnot [System.Management.Automation.Language.IfStatementAst]) {
                    if ($node -is [System.Management.Automation.Language.StatementBlockAst] -and
                        $node.Parent -is [System.Management.Automation.Language.IfStatementAst]) {
                        $if = $node.Parent
                        if ($if.ElseClause -eq $node) {
                            $branch = 'else'
                        } else {
                            for ($c = 0; $c -lt $if.Clauses.Count; $c++) {
                                if ($if.Clauses[$c].Item2 -eq $node) {
                                    $branch = if ($c -eq 0) { 'then' } else { 'elseif' }
                                    $condition = $if.Clauses[$c].Item1.Extent.Text
                                }
                            }
                        }
                        if ($branch -ne 'neither') { break }
                    }
                    $node = $node.Parent
                }
                $found += [pscustomobject]@{ Outcome = $outcome; Branch = $branch; Condition = $condition; Extent = $cmd.Extent.Text; Line = $cmd.Extent.StartLineNumber }
            }
            return $found
        }

        function Test-ProactiveJournalWiring([System.Management.Automation.Language.Ast]$Ast) {
            $problems = @()
            $calls = @(Find-ProactiveJournalCalls $Ast)
            $then = @($calls | Where-Object { $_.Branch -eq 'then' -and $_.Outcome -eq 'deferred' })
            $performed = @($calls | Where-Object { $_.Branch -eq 'elseif' -and $_.Outcome -eq 'performed' })
            $else = @($calls | Where-Object { $_.Branch -eq 'else' -and $_.Outcome -eq 'failed' })
            if ($then.Count -ne 1) { $problems += "the deferral branch journals 'deferred' $($then.Count) time(s) (expected exactly one)" }
            if ($performed.Count -ne 1) { $problems += "the restart-happened branch journals 'performed' $($performed.Count) time(s) (expected exactly one)" }
            if ($else.Count -ne 1) { $problems += "the neither-deferred-nor-performed branch journals 'failed' $($else.Count) time(s) (expected exactly one)" }
            # The restart-happened branch is keyed on the drain's SUCCESS FLAG.
            # "No deferral" alone is what journaled a refused restart "performed".
            foreach ($call in $performed) {
                if ($call.Condition -notmatch '\$script:DrainPerformed\b') {
                    $problems += "the 'performed' branch (line $($call.Line)) is not conditioned on `$script:DrainPerformed: its condition reads '$($call.Condition)'"
                }
            }
            # EVERY other call is a finding, wherever it sits: a call counted
            # nowhere is a call nobody flagged.
            foreach ($call in $calls) {
                if ($then -contains $call -or $performed -contains $call -or $else -contains $call) { continue }
                $problems += "unexpected journal call ($($call.Outcome), branch $($call.Branch), line $($call.Line)): $($call.Extent)"
            }
            return $problems
        }

        function Remove-JournalCall([string]$Outcome) {
            # The real script minus the journal call of ONE outcome (it spans
            # two lines: the call and its -Detail continuation).
            $src = Read-WatchdogSource $script:WatchdogPath
            $needle = "            Write-ProactiveJournal -Outcome `"$Outcome`""
            $start = $src.IndexOf($needle)
            if ($start -lt 0) { throw "call not found for $Outcome" }
            $end = $src.IndexOf("`n", $src.IndexOf("`n", $start) + 1)
            return $src.Substring(0, $start) + $src.Substring($end + 1)
        }

        function Parse-Source([string]$Source) {
            $t = $null
            $e = $null
            return [System.Management.Automation.Language.Parser]::ParseInput($Source, [ref]$t, [ref]$e)
        }
    }

    It 'the guard sees all three calls on the real script, and flags nothing' {
        $calls = @(Find-ProactiveJournalCalls $script:WdAst)
        $calls.Count | Should -Be 3
        (@($calls | Where-Object { $_.Outcome -eq 'deferred' -and $_.Branch -eq 'then' }).Count) | Should -Be 1
        (@($calls | Where-Object { $_.Outcome -eq 'performed' -and $_.Branch -eq 'elseif' }).Count) | Should -Be 1
        (@($calls | Where-Object { $_.Outcome -eq 'failed' -and $_.Branch -eq 'else' }).Count) | Should -Be 1
        $performed = $calls | Where-Object { $_.Outcome -eq 'performed' }
        $performed.Condition | Should -Match '\$script:DrainPerformed\b'
        @(Test-ProactiveJournalWiring $script:WdAst).Count | Should -Be 0
    }

    It 'positive control: a deferral branch without its journal call is flagged' {
        $problems = @(Test-ProactiveJournalWiring (Parse-Source (Remove-JournalCall 'deferred')))
        $problems.Count | Should -Be 1
        $problems[0] | Should -Match "journals 'deferred' 0 time"
    }

    It 'positive control: a restart-happened branch without its journal call is flagged' {
        $problems = @(Test-ProactiveJournalWiring (Parse-Source (Remove-JournalCall 'performed')))
        $problems.Count | Should -Be 1
        $problems[0] | Should -Match "journals 'performed' 0 time"
    }

    It 'positive control: a journal call placed outside the deferral test is flagged' {
        $src = Read-WatchdogSource $script:WatchdogPath
        $at = $src.IndexOf('        if ($script:DrainDeferral) {')
        $at | Should -BeGreaterThan 0
        # Placed in the enclosing else (the quiet-window branch), where a
        # first version of this guard counted it nowhere and flagged nothing.
        $broken = $src.Substring(0, $at) + '        Write-ProactiveJournal -Outcome "deferred" -Reason r -UptimeHours 1' + "`n" + $src.Substring($at)
        $problems = @(Test-ProactiveJournalWiring (Parse-Source $broken))
        $problems.Count | Should -Be 1
        $problems[0] | Should -Match 'unexpected journal call \(deferred, branch (else|neither), line \d+\)'
    }

    It 'positive control: the outcomes swapped are flagged' {
        $src = Read-WatchdogSource $script:WatchdogPath
        $a = $src.IndexOf('            Write-ProactiveJournal -Outcome "deferred"')
        $b = $src.IndexOf('            Write-ProactiveJournal -Outcome "performed"')
        $c = $src.IndexOf('            Write-ProactiveJournal -Outcome "failed"')
        $a | Should -BeGreaterThan 0
        $b | Should -BeGreaterThan $a
        $c | Should -BeGreaterThan $b
        $swapped = $src.Substring(0, $a)
        $swapped += $src.Substring($a, $b - $a).Replace('-Outcome "deferred"', '-Outcome "performed"')
        $swapped += $src.Substring($b, $c - $b).Replace('-Outcome "performed"', '-Outcome "deferred"')
        $swapped += $src.Substring($c)
        $problems = @(Test-ProactiveJournalWiring (Parse-Source $swapped))
        # Four findings: each branch lacks its call, AND each misplaced call
        # is reported as unexpected (nobody's finding would be nobody's flag).
        $problems.Count | Should -Be 4
        (@($problems | Where-Object { $_ -match "^unexpected journal call" }).Count) | Should -Be 2
    }

    It 'positive control: the performed branch NOT keyed on the success flag is flagged (the first-head defect)' {
        $src = Read-WatchdogSource $script:WatchdogPath
        $head = '        } elseif ($script:DrainPerformed) {'
        $src.Contains($head) | Should -BeTrue
        # The condition is dropped: the branch fires on "no deferral" again.
        $broken = $src.Replace($head, '        } elseif ($true) {')
        $problems = @(Test-ProactiveJournalWiring (Parse-Source $broken))
        $problems.Count | Should -Be 1
        # Single-quoted: the pattern names $script:DrainPerformed and $true, it
        # must not expand them.
        $problems[0] | Should -Match 'the .performed. branch \(line \d+\) is not conditioned on \$script:DrainPerformed: its condition reads .\$true.'
    }

    It 'positive control: the first head itself, rebuilt (performed on no deferral alone, no failed branch) is flagged' {
        $firstHead = Get-FirstHeadSource (Read-WatchdogSource $script:WatchdogPath)
        $calls = @(Find-ProactiveJournalCalls (Parse-Source $firstHead))
        (@($calls | Where-Object { $_.Outcome -eq 'performed' }).Count) | Should -Be 1
        $problems = @(Test-ProactiveJournalWiring (Parse-Source $firstHead))
        $problems.Count | Should -Be 3
        ($problems -contains "the restart-happened branch journals 'performed' 0 time(s) (expected exactly one)") | Should -BeTrue
        ($problems -contains "the neither-deferred-nor-performed branch journals 'failed' 0 time(s) (expected exactly one)") | Should -BeTrue
        (@($problems | Where-Object { $_ -match '^unexpected journal call \(performed, branch else, line \d+\)' }).Count) | Should -Be 1
    }

    It 'positive control: the failed branch without its journal call is flagged' {
        $problems = @(Test-ProactiveJournalWiring (Parse-Source (Remove-JournalCall 'failed')))
        $problems.Count | Should -Be 1
        $problems[0] | Should -Match "journals 'failed' 0 time"
    }

    It 'the journal names the same restart as the drain: one reason string, used by the call and the records' {
        $src = Read-WatchdogSource $script:WatchdogPath
        ([regex]::Matches($src, [regex]::Escape('"proactive uptime ${uptimeHours}h"'))).Count | Should -Be 2   # the assignment, and the call the #1291 pin reads
        $assign = $src.IndexOf('$proactiveReason = "proactive uptime ${uptimeHours}h"')
        $call = $src.IndexOf('-Reason "proactive uptime ${uptimeHours}h"')
        $assign | Should -BeGreaterThan 0
        $call | Should -BeGreaterThan $assign
        ([regex]::Matches($src, [regex]::Escape('-Reason $proactiveReason'))).Count | Should -Be 3
    }

    It 'a deferral line keeps a quietest of 0 (a reading is not "no reading" - the #1298 merge nit)' {
        $src = Read-WatchdogSource $script:WatchdogPath
        $old = [regex]::Matches($src, 'if \(\$d\.Quietest\)').Count
        if ($old -gt 0) {
            # The pre-#1321 form, evaluated on the two readings it confuses.
            $q0 = 0; $qN = $null
            $from0 = if ($q0) { $q0 } else { 'none (no signal)' }
            $fromN = if ($qN) { $qN } else { 'none (no signal)' }
            $from0 | Should -Be 'none (no signal)'   # the defect
            $fromN | Should -Be 'none (no signal)'
        }
        $src | Should -Not -Match 'if \(\$d\.Quietest\)'
        $src | Should -Match '\$quietest = if \(\$null -ne \$d\.Quietest\) \{ "\$\(\$d\.Quietest\)" \} else \{ "none \(no signal\)" \}'
        $q = 0
        $text = if ($null -ne $q) { "$($q)" } else { "none (no signal)" }
        $text | Should -Be '0'
        $q = $null
        $text = if ($null -ne $q) { "$($q)" } else { "none (no signal)" }
        $text | Should -Be 'none (no signal)'
    }
}

Describe 'Main wiring, run - a refused restart is journaled failed, never performed (#1321 CR)' {
    <#
        The coordinator's probe of the first head (c.7311053796): `docker restart`
        exit 1 on a drained restart -> the watchdog journaled "performed ... with
        a /health signal, clients_cut=0" for a restart that never took place.

        The REAL proactive branch of the main script is cut out of the source
        and executed, on three pieces of scaffolding, each one counted or
        guarded so a drift of the source fails here instead of going unseen:
          - the drain is a stub that keeps the wrapper's contract (#1321 CR):
            every entry clears the three states, then the run sets what it set;
          - the post-restart probe is a stub: no test calls a proxy. #1722: its
            verdict is a parameter, and so is what /health answers - the
            classifier the branch consults (Test-UpstreamSlow) is the script's
            own, real one;
          - the performed restart's `exit` (it would end the test host) becomes
            a `return` from the slice, its value kept under $script:CycleExit.
            A statement placed after the branch then tells which outcomes end
            the cycle and which go on.
        Write-Log and Write-ProactiveJournal are the real ones. The helper
        dot-sources the script into ITS OWN scope and checks the sandbox before
        anything runs.

        The last test runs the SAME stub on the first head, rebuilt
        (Get-FirstHeadSource): there the refused restart IS journaled
        "performed". Paired with the first test, it proves the pin is not vacuous.
    #>
    BeforeAll {
        $script:WdRunPath = (Resolve-Path (Join-Path $PSScriptRoot '..\claudish-watchdog.ps1')).Path

        function Get-ProactiveSlice([string]$Source) {
            # Whatever line endings the caller read the source with, the slice is LF.
            $Source = $Source -replace "`r`n", "`n"
            $start = $Source.IndexOf('        $cutNote = if ($ProactiveMaxCut.Value -gt 0)')
            if ($start -lt 0) { throw 'the proactive branch (its $cutNote line) was not found in claudish-watchdog.ps1' }
            # The branch ends where Step 4 begins. Its last two closers shut
            # blocks opened BEFORE the cut (the quiet window's else, the uptime
            # if) and stay out of it: cut this way, the chain is balanced.
            $tail = [regex]::Match($Source.Substring($start), '(?m)^    \}\r?\n\}\r?\n\r?\n# Step 4: Real tool-call streaming test')
            if (-not $tail.Success) { throw 'the end of the proactive branch (before Step 4) was not found in claudish-watchdog.ps1' }
            $slice = $Source.Substring($start, $tail.Index)
            # #1722 - the cycle ends on its verdict, read through the #1591
            # classifier: an upstream that is slow is not a failed cycle.
            $exitExpr = 'if ($verdictOk) { 0 } else { 1 }'
            $exitLine = 'exit $(' + $exitExpr + ')'
            if (([regex]::Matches($slice, [regex]::Escape($exitLine))).Count -ne 1) {
                throw "the performed restart's exit line was not found exactly once in the branch - refusing to run it ($exitLine)"
            }
            # The `exit` would end the test host: its value is kept under
            # $script:CycleExit, and the slice returns where the script exits.
            return $slice.Replace($exitLine, ('$script:CycleExit = $(' + $exitExpr + '); return')) + "`n" + '$script:CycleWentOn = $true'
        }
        $script:ProactiveSlice = Get-ProactiveSlice (Read-WatchdogSource $script:WdRunPath)

        # Runs the REAL branch. The script is dot-sourced into this function's
        # own scope: the `Write-Log` and `Write-ProactiveJournal` the branch
        # calls are the script's own, pointed at the sandbox by its -ClaudishHome.
        function Invoke-ProactiveRun {
            param($SandboxHome, $Deferral, [bool]$Performed, $Outcome, $Cut, [object]$CutCount = 12, [string]$Slice = $script:ProactiveSlice, $Probe, $Seat)
            # Kept under names no dot-sourced script assigns.
            $run = @{ Deferral = $Deferral; Performed = $Performed; Outcome = $Outcome; Cut = $Cut; CutCount = $CutCount; Slice = $Slice; Probe = $Probe; Seat = $Seat }
            . $script:WdRunPath -ClaudishHome $SandboxHome
            if ($ClaudishHome -ne $SandboxHome -or $LogPath -ne (Join-Path $SandboxHome 'watchdog.log')) {
                throw 'the branch would run outside its sandbox - refused'
            }
            function Test-ProxyWithTools {
                # #1722 - the probe's verdict is a parameter: by default the one
                # every test had (a stream that answered), else a shape the real
                # function returns for the case under test. Never a call.
                if ($null -eq $run.Probe) { return [pscustomobject]@{ Ok = $true; Detail = 'stubbed probe - a test never calls a proxy' } }
                return $run.Probe
            }
            function Get-ProxySeatRole {
                # #1722 - what /health would say, without a call. The classifier
                # (Test-UpstreamSlow) is the script's REAL one; this is its one
                # door to the network, and every call is counted.
                $script:SeatRoleCalls = [int]$script:SeatRoleCalls + 1
                return $run.Seat
            }
            function Invoke-ClaudishDrainedRestart {
                # The wrapper, in miniature (#1321 CR): the three states are
                # cleared on every entry, then set by the run and by nothing else.
                $script:DrainDeferral = $null
                $script:DrainCutClients = $null
                $script:DrainPerformed = $false
                $script:DrainOutcome = $null
                if ($null -ne $run.Deferral) {
                    $script:DrainDeferral = $run.Deferral
                    return $false
                }
                if ($run.Performed) {
                    $script:DrainCutClients = $run.Cut
                    $script:DrainPerformed = $true
                    $script:DrainOutcome = 'success: docker restart returned'
                    return $true
                }
                # A refused restart. By default the decision instant was
                # reached, so the count is set - and is no proof of a restart.
                # Without a /health signal (cap off) it never was: $null.
                $script:DrainCutClients = $run.CutCount
                $script:DrainOutcome = $run.Outcome
                return $false
            }
            # A previous call's state must never survive into this one: the
            # stub clears it, as the real wrapper does (claudish-drain-wait.Tests.ps1).
            $script:DrainDeferral = 'stale - a previous call'
            $script:DrainCutClients = 99
            $script:DrainPerformed = $true
            $script:DrainOutcome = 'success: stale'
            $script:CycleWentOn = $false
            # #1722 - the readings of THIS run, never a previous one's.
            $script:CycleExit = $null
            $script:SeatRoleCalls = 0
            # What the main script computed before its proactive branch.
            $ProactiveMaxCut = [pscustomobject]@{ Value = 10; Source = 'test' }
            $uptimeHours = 30.5
            $null = & ([scriptblock]::Create($run.Slice))
        }

        function Get-RunRecords([string]$Journal) {
            if (-not (Test-Path -LiteralPath $Journal)) { return @() }
            foreach ($line in Get-Content -LiteralPath $Journal -Encoding UTF8) {
                ,@($line.Split("`t"))
            }
        }
    }

    BeforeEach {
        $script:RunHome = Join-Path $TestDrive ([guid]::NewGuid().ToString('n'))
        New-Item -ItemType Directory -Path $script:RunHome -Force | Out-Null
        $script:RunJournal = Join-Path $script:RunHome $script:JournalName
        $script:RunLog = Join-Path $script:RunHome 'watchdog.log'
    }

    It 'a restart the CLI refused: one failed record naming the cause, no performed record - and the cycle goes on' {
        Invoke-ProactiveRun -SandboxHome $script:RunHome -Outcome 'failed: docker restart exit 1'
        $records = @(Get-RunRecords $script:RunJournal)
        $records.Count | Should -Be 1
        $records[0].Count | Should -Be 5
        $records[0][1] | Should -Be 'failed'
        $records[0][2] | Should -Be 'uptime_h=30.5'
        $records[0][3] | Should -Be 'failed: docker restart exit 1'
        # In the reason the uptime follows the seat culture, as in the line the
        # main script has always logged (30.5 or 30,5); uptime_h never does.
        $records[0][4] | Should -Match '^reason=proactive uptime 30[.,]5h$'
        # ... and the cycle's own log names it, for the seat that reads watchdog.log.
        $log = Get-Content -LiteralPath $script:RunLog -Raw
        $log | Should -Match 'PROACTIVE-FAILED: uptime 30[.,]5h - the restart neither happened nor was deferred \(failed: docker restart exit 1\)'
        (@($log -split "`n" | Where-Object { $_ -match 'PROACTIVE-FAILED' }).Count) | Should -Be 1
        # Hang detection still gets its turn: nothing ended the cycle.
        $script:CycleWentOn | Should -BeTrue
    }

    It 'the decision instant was reached and counted 12: still failed - the count is not proof of a restart' {
        # The worse half of the defect: with a /health signal the first head
        # wrote "performed ... clients_cut=12" for a restart that failed.
        Invoke-ProactiveRun -SandboxHome $script:RunHome -Outcome 'failed: docker restart exit 1'
        $records = @(Get-RunRecords $script:RunJournal)
        $records.Count | Should -Be 1
        $records[0][1] | Should -Be 'failed'
        $records[0][3] | Should -Not -Match 'clients_cut'
    }

    It 'the shape the review measured - no /health signal, the CLI refuses: failed with the cause, never read as a missing signal' {
        Invoke-ProactiveRun -SandboxHome $script:RunHome -Outcome 'failed: docker restart exit 1' -CutCount $null
        $records = @(Get-RunRecords $script:RunJournal)
        $records.Count | Should -Be 1
        $records[0][1] | Should -Be 'failed'
        $records[0][3] | Should -Be 'failed: docker restart exit 1'
        # On the first head this state read "performed ... unknown (no /health
        # signal)" for a restart that did not happen.
        (@($records | Where-Object { $_[1] -eq 'performed' }).Count) | Should -Be 0
        $records[0][3] | Should -Not -Match 'no /health signal'
    }

    It 'an exception before the decision instant: failed, named by the exception - not as a missing signal' {
        Invoke-ProactiveRun -SandboxHome $script:RunHome -Outcome 'exception: RuntimeException' -CutCount $null
        $records = @(Get-RunRecords $script:RunJournal)
        $records.Count | Should -Be 1
        $records[0][1] | Should -Be 'failed'
        $records[0][3] | Should -Be 'exception: RuntimeException'
    }

    It 'whatever the drain calls its terminal line - refused, no-op, exception - the outcome is failed and the cause is that line' {
        foreach ($kind in 'refused', 'no-op', 'exception') {
            Invoke-ProactiveRun -SandboxHome $script:RunHome -Outcome ("${kind}: the drain's own words")
            $records = @(Get-RunRecords $script:RunJournal)
            $records[-1][1] | Should -Be 'failed' -Because "terminal kind '$kind'"
            $records[-1][3] | Should -Be "${kind}: the drain's own words"
            $script:CycleWentOn | Should -BeTrue -Because "terminal kind '$kind'"
        }
        $records.Count | Should -Be 3
    }

    It 'no terminal line at all: the record says so instead of inventing a cause' {
        Invoke-ProactiveRun -SandboxHome $script:RunHome -Outcome $null
        $records = @(Get-RunRecords $script:RunJournal)
        $records.Count | Should -Be 1
        $records[0][1] | Should -Be 'failed'
        $records[0][3] | Should -Be 'no OUTCOME line from the drain'
    }

    It 'a cause carrying a tab or a newline is flattened: the record keeps its five fields' {
        Invoke-ProactiveRun -SandboxHome $script:RunHome -Outcome ("failed: a`tb" + "`n" + 'c')
        $records = @(Get-RunRecords $script:RunJournal)
        $records.Count | Should -Be 1
        $records[0].Count | Should -Be 5
        $records[0][3] | Should -Be 'failed: a b c'
    }

    It 'a restart that happened: one performed record with the clients cut at the decision instant, and the cycle ends there' {
        Invoke-ProactiveRun -SandboxHome $script:RunHome -Performed $true -Cut 0
        $records = @(Get-RunRecords $script:RunJournal)
        $records.Count | Should -Be 1
        $records[0][1] | Should -Be 'performed'
        $records[0][2] | Should -Be 'uptime_h=30.5'
        $records[0][3] | Should -Be 'clients_cut=0; cap=10'
        # The probe that follows the record ran (the exit it ends on is the
        # replaced line): the cycle ends on its verdict, as before #1321.
        $log = Get-Content -LiteralPath $script:RunLog -Raw
        $log | Should -Match 'After proactive restart: stubbed probe'
        $log | Should -Not -Match 'PROACTIVE-FAILED'
        $script:CycleWentOn | Should -BeFalse
    }

    It 'a restart that happened without a /health signal: performed, the count said unknown' {
        Invoke-ProactiveRun -SandboxHome $script:RunHome -Performed $true -Cut $null
        $records = @(Get-RunRecords $script:RunJournal)
        $records.Count | Should -Be 1
        $records[0][1] | Should -Be 'performed'
        $records[0][3] | Should -Be 'clients_cut=unknown (no /health signal); cap=10'
    }

    It 'a probe that times out after a proactive restart on a relay-nominal seat whose /health answers: UPSTREAM-SLOW, never "stream hung", and no exit 1 (#1722)' {
        # The line two seats read on 13/12 and 14/12, and what the next
        # ordinary tick called the same state. The classifier is the script's
        # real one; /health is the stub.
        $timeout = @{ Ok = $false; Hang = $true; TimedOut = $true; Detail = 'TIMEOUT after 60s - stream hung' }
        $seat = [pscustomobject]@{ Answers = $true; Role = 'relay-nominal'; Detail = 'HTTP 200' }
        Invoke-ProactiveRun -SandboxHome $script:RunHome -Performed $true -Cut 4 -Probe $timeout -Seat $seat
        $log = Get-Content -LiteralPath $script:RunLog -Raw
        $log | Should -Match 'After proactive restart: UPSTREAM-SLOW - probe unanswered after 60s; /health answers role=relay-nominal \(HTTP 200\) - the relay is alive and waiting on its hub, not hung'
        $log | Should -Not -Match 'stream hung'
        (@($log -split "`n" | Where-Object { $_ -match 'After proactive restart' }).Count) | Should -Be 1
        $script:SeatRoleCalls | Should -Be 1
        # A relay that is alive and waiting on its hub is not a failed cycle.
        $script:CycleExit | Should -Be 0
        $script:CycleWentOn | Should -BeFalse
        # Nothing else moves: the one journal record is still the performed
        # restart, and the next cycle numbers its own streak.
        $records = @(Get-RunRecords $script:RunJournal)
        $records.Count | Should -Be 1
        $records[0][1] | Should -Be 'performed'
        $records[0][3] | Should -Be 'clients_cut=4; cap=10'
        $state = Get-Content -LiteralPath (Join-Path $script:RunHome 'watchdog-state.json') -Raw | ConvertFrom-Json
        [int]$state.consecutiveUpstreamSlow | Should -Be 0
        [int]$state.consecutiveHangs | Should -Be 0
    }

    It 'a probe that fails for any other reason after a proactive restart keeps its verdict and its exit 1 (#1722)' {
        # Everything that is NOT the #1591 class, each one alone: /health
        # silent, another role, or a stream that came back incomplete on a
        # relay-nominal seat. The hang rule keeps the reading it always had.
        $cases = @(
            @{ Name = '/health silent'; TimedOut = $true; Answers = $false; Role = 'none'; Detail = 'no answer' }
            @{ Name = 'a hub seat'; TimedOut = $true; Answers = $true; Role = 'hub'; Detail = 'HTTP 200' }
            @{ Name = 'a relay in AUTONOMOUS'; TimedOut = $true; Answers = $true; Role = 'relay-autonomous'; Detail = 'HTTP 200' }
            @{ Name = 'an incomplete stream on a relay-nominal seat'; TimedOut = $false; Answers = $true; Role = 'relay-nominal'; Detail = 'HTTP 200' }
        )
        foreach ($c in $cases) {
            # A fresh sandbox per case: Write-Log appends, and a shared home
            # would count the previous case's verdict line.
            $caseHome = Join-Path $script:RunHome ('case-' + [guid]::NewGuid().ToString('n'))
            New-Item -ItemType Directory -Path $caseHome -Force | Out-Null
            $verdict = if ($c.TimedOut) { @{ Ok = $false; Hang = $true; TimedOut = $true; Detail = 'TIMEOUT after 60s - stream hung' } } else { @{ Ok = $false; Hang = $true; TimedOut = $false; Detail = 'stream incomplete (240 bytes, no message_stop)' } }
            $seat = [pscustomobject]@{ Answers = $c.Answers; Role = $c.Role; Detail = $c.Detail }
            Invoke-ProactiveRun -SandboxHome $caseHome -Performed $true -Cut 0 -Probe $verdict -Seat $seat
            $log = Get-Content -LiteralPath (Join-Path $caseHome 'watchdog.log') -Raw
            $lines = @($log -split "`n" | Where-Object { $_ -match 'After proactive restart' })
            $lines.Count | Should -Be 1 -Because $c.Name
            $lines[0] | Should -Match ('After proactive restart: ' + [regex]::Escape($verdict.Detail) + '\r?$') -Because $c.Name
            $log | Should -Not -Match 'UPSTREAM-SLOW' -Because $c.Name
            $script:CycleExit | Should -Be 1 -Because $c.Name
            $script:CycleWentOn | Should -BeFalse -Because $c.Name
        }
    }

    It 'a probe that answers after a proactive restart: the verdict line as before, exit 0, and /health is not asked (#1722)' {
        Invoke-ProactiveRun -SandboxHome $script:RunHome -Performed $true -Cut 0 -Seat ([pscustomobject]@{ Answers = $true; Role = 'relay-nominal'; Detail = 'HTTP 200' })
        $log = Get-Content -LiteralPath $script:RunLog -Raw
        $log | Should -Match 'After proactive restart: stubbed probe'
        $log | Should -Not -Match 'UPSTREAM-SLOW'
        $script:CycleExit | Should -Be 0
        # One /health call a cycle that needs none is a cost with no reading.
        # (The classifier's own early return already makes a call on an Ok
        # verdict free - the mutation bench's M3 survives for that reason,
        # named as equivalent in the PR; this pin holds the /health cost.)
        $script:SeatRoleCalls | Should -Be 0
    }

    It 'a deferral above the cap: one deferred record, never performed nor failed - and the cycle goes on' {
        $d = [pscustomobject]@{ NoSignal = $false; Streams = 14; Pending = 0; Quietest = 14; Cap = 10; Waited = 300 }
        Invoke-ProactiveRun -SandboxHome $script:RunHome -Deferral $d
        $records = @(Get-RunRecords $script:RunJournal)
        $records.Count | Should -Be 1
        $records[0][1] | Should -Be 'deferred'
        $records[0][3] | Should -Be 'deferred above cap 10; would_cut=14; waited_s=300'
        $log = Get-Content -LiteralPath $script:RunLog -Raw
        $log | Should -Match 'PROACTIVE-DEFERRED: uptime 30[.,]5h'
        $log | Should -Not -Match 'PROACTIVE-FAILED'
        $script:CycleWentOn | Should -BeTrue
    }

    It 'control: on the first head, rebuilt from the current script, the same refused restart IS journaled performed - the defect the review measured' {
        # This one asserts the DEFECT, on the mutant: the same stub, the same
        # run, two sources, two records. Should it ever fail, the pin above
        # has stopped discriminating - or the rebuilt first head is no longer
        # the first head (Get-FirstHeadSource throws before that can be silent).
        $firstHead = Get-FirstHeadSource (Read-WatchdogSource $script:WdRunPath)
        Invoke-ProactiveRun -SandboxHome $script:RunHome -Outcome 'failed: docker restart exit 1' -Slice (Get-ProactiveSlice $firstHead)
        $records = @(Get-RunRecords $script:RunJournal)
        $records.Count | Should -Be 1
        $records[0][1] | Should -Be 'performed'
        $records[0][3] | Should -Be 'clients_cut=12; cap=10'
        $log = Get-Content -LiteralPath $script:RunLog -Raw
        $log | Should -Not -Match 'PROACTIVE-FAILED'
    }

    It 'control: on the first head, the shape the review measured (no /health signal, restart refused) reads performed - unknown (no /health signal)' {
        # The defect again, on the mutant: the review's own reading, rebuilt.
        $firstHead = Get-FirstHeadSource (Read-WatchdogSource $script:WdRunPath)
        Invoke-ProactiveRun -SandboxHome $script:RunHome -Outcome 'failed: docker restart exit 1' -CutCount $null -Slice (Get-ProactiveSlice $firstHead)
        $records = @(Get-RunRecords $script:RunJournal)
        $records.Count | Should -Be 1
        $records[0][1] | Should -Be 'performed'
        $records[0][3] | Should -Be 'clients_cut=unknown (no /health signal); cap=10'
        $log = Get-Content -LiteralPath $script:RunLog -Raw
        $log | Should -Not -Match 'PROACTIVE-FAILED'
    }

    It 'line endings: a CRLF checkout of the watchdog (a Windows CI runner) rebuilds the same first head and cuts the same slice as the LF one' {
        # Read-WatchdogSource gives every test the LF shape; this one hands the
        # raw CRLF shape to both readers, as a caller that skipped it would.
        $lf = Read-WatchdogSource $script:WdRunPath
        $crlf = $lf -replace '(?<!\r)\n', "`r`n"
        $lf.Contains("`r") | Should -BeFalse
        $crlf.Contains("`r`n") | Should -BeTrue
        [string]::Equals((Get-FirstHeadSource $crlf), (Get-FirstHeadSource $lf), [StringComparison]::Ordinal) | Should -BeTrue
        [string]::Equals((Get-ProactiveSlice $crlf), (Get-ProactiveSlice $lf), [StringComparison]::Ordinal) | Should -BeTrue
    }
}

Describe 'relay-journal.ps1 - the relay half (#1321)' {
    # The helpers take the paths as PARAMETERS: a BeforeAll function does not
    # see the paths a BeforeEach of the block assigns (Pester 6 scopes).
    BeforeAll {
        $script:R1 = "2026-12-02T02:15:00Z`tperformed`tuptime_h=24.3`tclients_cut=0; cap=10`treason=proactive uptime 24.3h"
        $script:R2 = "2026-12-03T02:15:00Z`tdeferred`tuptime_h=48.1`tdeferred above cap 10; would_cut=14; waited_s=300`treason=proactive uptime 48.1h"
        # R2 with another content and the SAME length.
        $script:R3 = $script:R2.Replace('48.1', '48.2')

        function Add-Records([string]$Journal, [string[]]$Lines) {
            $text = ''
            foreach ($line in $Lines) { $text += $line + "`n" }
            $enc = New-Object System.Text.UTF8Encoding($false)
            if (Test-Path -LiteralPath $Journal) {
                [System.IO.File]::AppendAllText($Journal, $text, $enc)
            } else {
                [System.IO.File]::WriteAllText($Journal, $text, $enc)
            }
        }

        # The recipe's two runs. A READ prints its records, then one END line
        # that is not a record. Unless -NoCommit, the COMMIT follows with the
        # token that read printed. Returns the read's lines without its END
        # line, then the commit's lines without its receipt; the raw lines of
        # the last commit stay in $script:LastCommit. -ExitCode receives the
        # commit's code, or the read's when there was nothing to commit.
        function Invoke-Relay([string]$Journal, [string]$Watermark, [switch]$NoCommit, [ref]$ExitCode) {
            $read = @(Invoke-RelayRead $Journal $Watermark)
            $readExit = $LASTEXITCODE
            $token = Get-RelayToken $read
            $records = @($read | Where-Object { -not (Test-RelayEndLine $_) })
            if ($NoCommit -or $null -eq $token) {
                if ($null -ne $ExitCode) { $ExitCode.Value = $readExit }
                return $records
            }
            $script:LastCommit = @(Invoke-RelayCommit $Journal $Watermark $token)
            if ($null -ne $ExitCode) { $ExitCode.Value = $LASTEXITCODE }
            return (@($records) + @($script:LastCommit | Where-Object { $_ -notmatch '^RELAY-JOURNAL-COMMITTED\t' }))
        }

        # The two runs on their own, exactly as the recipe calls the script.
        function Invoke-RelayRead([string]$Journal, [string]$Watermark) {
            return @(& $script:RelayPath -Path $Journal -WatermarkPath $Watermark -TagField *>&1 | ForEach-Object { "$_" })
        }

        function Invoke-RelayCommit([string]$Journal, [string]$Watermark, [string]$Token) {
            return @(& $script:RelayPath -Path $Journal -WatermarkPath $Watermark -CommitWatermark -Through $Token *>&1 | ForEach-Object { "$_" })
        }

        function Test-RelayEndLine([string]$Line) {
            return ($Line -match '^RELAY-JOURNAL-END\t')
        }

        # The token of the one END line a read prints: <offset>.<id>.
        function Get-RelayToken([string[]]$Lines) {
            $ends = @($Lines | Where-Object { Test-RelayEndLine $_ })
            if ($ends.Count -ne 1) { return $null }
            return ($ends[0] -replace '^RELAY-JOURNAL-END\t', '')
        }

        function Get-Watermark([string]$Watermark) {
            if (Test-Path -LiteralPath $Watermark -PathType Leaf) {
                return [int]([System.IO.File]::ReadAllText($Watermark).Trim())
            }
            return -1
        }

        function Get-Length([string]$File) {
            return ([System.IO.FileInfo]::new($File)).Length
        }

        function Write-Utf8([string]$File, [string]$Text, [switch]$Bom) {
            [System.IO.File]::WriteAllText($File, $Text, (New-Object System.Text.UTF8Encoding([bool]$Bom)))
        }
    }

    BeforeEach {
        $J = Join-Path $TestDrive ("j-" + [guid]::NewGuid().ToString('n') + '.log')
        $WM = Join-Path $TestDrive ("wm-" + [guid]::NewGuid().ToString('n') + '.ts')
        $exit = -99
    }

    It 'an absent journal relays nothing, moves no watermark, exits 0' {
        $out = @(Invoke-Relay $J $WM -ExitCode ([ref]$exit))
        $out.Count | Should -Be 0
        (Get-Watermark $WM) | Should -Be -1
        $exit | Should -Be 0
    }

    It 'no watermark: every record is relayed, tagged INFO for performed and WARN for deferred, and the watermark is the journal length' {
        Add-Records $J @($script:R1, $script:R2)
        $out = @(Invoke-Relay $J $WM -ExitCode ([ref]$exit))
        $out.Count | Should -Be 2
        $out[0] | Should -Be ("INFO`t" + $script:R1)
        $out[1] | Should -Be ("WARN`t" + $script:R2)
        (Get-Watermark $WM) | Should -Be (Get-Length $J)
    }

    It 'the watermark advances only when asked: without -CommitWatermark the same records print again' {
        Add-Records $J @($script:R1)
        $out = @(Invoke-Relay $J $WM -NoCommit)
        $out.Count | Should -Be 1
        (Get-Watermark $WM) | Should -Be -1
        $out = @(Invoke-Relay $J $WM -NoCommit)
        $out.Count | Should -Be 1
        $out[0] | Should -Be ("INFO`t" + $script:R1)
    }

    It 'a failed post loses nothing: an uncommitted read is read again, and the commit names the read that was posted' {
        # Cycle 1 reads without committing; its post fails.
        Add-Records $J @($script:R1)
        $null = Invoke-Relay $J $WM -NoCommit
        # Cycle 2: a new record. The uncommitted read prints both; the post
        # succeeds; the commit that follows moves the watermark to the END
        # token of THAT read, past both.
        Add-Records $J @($script:R2)
        $second = @(Invoke-RelayRead $J $WM)
        $second.Count | Should -Be 3
        (Get-Watermark $WM) | Should -Be -1
        $null = Invoke-RelayCommit $J $WM (Get-RelayToken $second)
        (Get-Watermark $WM) | Should -Be (Get-Length $J)
        @(Invoke-Relay $J $WM).Count | Should -Be 0
    }

    It 'a read ends with ONE END line - the offset after its last complete record and the journal id - and it is not a record' {
        Add-Records $J @($script:R1, $script:R2)
        $out = @(Invoke-RelayRead $J $WM)
        $out.Count | Should -Be 3
        $out[0] | Should -Be ("INFO`t" + $script:R1)
        $out[1] | Should -Be ("WARN`t" + $script:R2)
        $out[2] | Should -Match ('^RELAY-JOURNAL-END\t' + (Get-Length $J) + '\.[0-9a-f]{16}$')
        (Get-RelayToken $out) | Should -Be ((Get-Length $J).ToString() + '.' + ($out[2] -replace '^RELAY-JOURNAL-END\t\d+\.', ''))
    }

    It 'a read with nothing new still prints its END token at the watermark, and committing it moves nothing' {
        Add-Records $J @($script:R1)
        $null = Invoke-Relay $J $WM
        $before = Get-Watermark $WM
        $out = @(Invoke-RelayRead $J $WM)
        $out.Count | Should -Be 1
        ((Get-RelayToken $out) -replace '\.[0-9a-f]+$', '') | Should -Be $before.ToString()
        $LASTEXITCODE | Should -Be 0
        $null = Invoke-RelayCommit $J $WM (Get-RelayToken $out)
        (Get-Watermark $WM) | Should -Be $before
        @(Invoke-RelayRead $J $WM).Count | Should -Be 1
    }

    It 'the commit prints one receipt and no record' {
        Add-Records $J @($script:R1, $script:R2)
        $token = Get-RelayToken @(Invoke-RelayRead $J $WM)
        $out = @(Invoke-RelayCommit $J $WM $token)
        $LASTEXITCODE | Should -Be 0
        $out.Count | Should -Be 1
        $out[0] | Should -Be ("RELAY-JOURNAL-COMMITTED`t" + (Get-Length $J))
        (Get-Watermark $WM) | Should -Be (Get-Length $J)
    }

    It 'CR: a record written between the read and the commit is relayed by the NEXT read - never printed only by a run nobody posts' {
        # The review's reproduction: the journal holds t1; the read prints it
        # and the cycle posts it; the watchdog appends t2; the commit runs.
        Add-Records $J @($script:R1)
        $first = @(Invoke-RelayRead $J $WM)
        $len1 = Get-Length $J
        Add-Records $J @($script:R2)
        (Get-Length $J) | Should -BeGreaterThan $len1
        $commit = @(Invoke-RelayCommit $J $WM (Get-RelayToken $first))
        $LASTEXITCODE | Should -Be 0
        $commit.Count | Should -Be 1
        $commit[0] | Should -Be ("RELAY-JOURNAL-COMMITTED`t" + $len1)
        # The watermark stops where the posted records stopped...
        (Get-Watermark $WM) | Should -Be $len1
        # ...so t2 is still to relay: once, and not before its own read.
        $next = @(Invoke-Relay $J $WM)
        $next.Count | Should -Be 1
        $next[0] | Should -Be ("WARN`t" + $script:R2)
        (Get-Watermark $WM) | Should -Be (Get-Length $J)
        @(Invoke-Relay $J $WM).Count | Should -Be 0
    }

    It 'the commit refuses -CommitWatermark without a token: exit 2, no watermark, the record still to relay' {
        Add-Records $J @($script:R1)
        $out = @(& $script:RelayPath -Path $J -WatermarkPath $WM -CommitWatermark *>&1 | ForEach-Object { "$_" })
        $LASTEXITCODE | Should -Be 2
        (Get-Watermark $WM) | Should -Be -1
        (@($out | Where-Object { $_ -match 'needs -Through' }).Count) | Should -Be 1
        @(Invoke-Relay $J $WM -NoCommit).Count | Should -Be 1
    }

    It 'the commit refuses a token that is not <offset>.<id>: exit 2, no watermark' {
        Add-Records $J @($script:R1)
        foreach ($bad in @('', '17', 'abc', ('17.' + ('0' * 15)), ('17.' + ('g' * 16)), ('-1.' + ('0' * 16)), (('9' * 10) + '.' + ('0' * 16)))) {
            $out = @(Invoke-RelayCommit $J $WM $bad)
            $LASTEXITCODE | Should -Be 2 -Because "token '$bad'"
            (Get-Watermark $WM) | Should -Be -1 -Because "token '$bad'"
        }
        (@($out | Where-Object { $_ -match 'is not <offset>\.<id>' }).Count) | Should -Be 1
    }

    It 'the commit refuses an offset past the end of the journal: exit 2, the watermark as it was' {
        Add-Records $J @($script:R1)
        $token = Get-RelayToken @(Invoke-RelayRead $J $WM)
        # The journal's real id, an offset it never reached: only the offset
        # can refuse this one.
        $past = ((Get-Length $J) + 10).ToString() + '.' + ($token -replace '^[0-9]+\.', '')
        $out = @(Invoke-RelayCommit $J $WM $past)
        $LASTEXITCODE | Should -Be 2
        (Get-Watermark $WM) | Should -Be -1
        (@($out | Where-Object { $_ -match 'past the end' }).Count) | Should -Be 1
    }

    It 'the commit refuses an offset that is not on a record boundary: exit 2, no half record skipped' {
        Add-Records $J @($script:R1)
        $id = ((Get-RelayToken @(Invoke-RelayRead $J $WM)) -replace '^[0-9]+\.', '')
        $out = @(Invoke-RelayCommit $J $WM ('17.' + $id)) # 17 bytes in: mid-record
        $LASTEXITCODE | Should -Be 2
        (Get-Watermark $WM) | Should -Be -1
        (@($out | Where-Object { $_ -match 'record boundary' }).Count) | Should -Be 1
        @(Invoke-Relay $J $WM -NoCommit).Count | Should -Be 1
    }

    It 'the commit refuses the token of another journal: one recreated since the read, same length, boundary aligned' {
        Add-Records $J @($script:R1, $script:R2)
        $token = Get-RelayToken @(Invoke-RelayRead $J $WM)
        # Recreated with the same two records the other way round: the same
        # length, an LF where the token points, another first record. An
        # offset alone could not tell the two journals apart, and would skip
        # every record of the new one.
        Write-Utf8 $J ($script:R2 + "`n" + $script:R1 + "`n")
        $out = @(Invoke-RelayCommit $J $WM $token)
        $LASTEXITCODE | Should -Be 2
        (Get-Watermark $WM) | Should -Be -1
        (@($out | Where-Object { $_ -match 'not the journal' }).Count) | Should -Be 1
        $next = @(Invoke-Relay $J $WM -NoCommit)
        $next.Count | Should -Be 2
        (@($next | Where-Object { $_ -eq ("INFO`t" + $script:R1) }).Count) | Should -Be 1
        (@($next | Where-Object { $_ -eq ("WARN`t" + $script:R2) }).Count) | Should -Be 1
    }

    It 'the commit is refused when the journal is gone: exit 2, the watermark as it was' {
        Add-Records $J @($script:R1)
        $token = Get-RelayToken @(Invoke-RelayRead $J $WM)
        Remove-Item -LiteralPath $J
        $out = @(Invoke-RelayCommit $J $WM $token)
        $LASTEXITCODE | Should -Be 2
        (Get-Watermark $WM) | Should -Be -1
        (@($out | Where-Object { $_ -match 'journal is absent' }).Count) | Should -Be 1
    }

    It 'the journal id is computed over the bytes through the offset: two journals with the same length and different heads do not share a token' {
        Add-Records $J @($script:R1, $script:R2)
        $a = Get-RelayToken @(Invoke-RelayRead $J $WM)
        Write-Utf8 $J ($script:R2 + "`n" + $script:R1 + "`n")
        $b = Get-RelayToken @(Invoke-RelayRead $J $WM)
        ($a -replace '^[0-9]+\.', '') | Should -Not -Be ($b -replace '^[0-9]+\.', '')
        ($a -replace '\.[0-9a-f]+$', '') | Should -Be ($b -replace '\.[0-9a-f]+$', '')
    }

    It 'the id is a SHA-256 of the bytes read: an empty journal prints the hash of nothing, and its token commits' {
        Write-Utf8 $J ''
        $out = @(Invoke-RelayRead $J $WM)
        $out.Count | Should -Be 1
        (Get-RelayToken $out) | Should -Be '0.e3b0c44298fc1c14'
        $null = Invoke-RelayCommit $J $WM (Get-RelayToken $out)
        $LASTEXITCODE | Should -Be 0
        (Get-Watermark $WM) | Should -Be 0
    }

    It 'the token covers every byte through the offset: a journal rewritten with the SAME first record and another second one is refused' {
        Add-Records $J @($script:R1)
        $null = Invoke-Relay $J $WM
        $afterR1 = Get-Watermark $WM
        Add-Records $J @($script:R2)
        $token = Get-RelayToken @(Invoke-RelayRead $J $WM)
        # Rewritten in place: R1 kept, R2 replaced by a record of the same
        # length. Same length, an LF at the token's offset, the same first
        # record: only the bytes through the offset can tell it is another
        # journal - an offset alone would skip the new record for good.
        Write-Utf8 $J ($script:R1 + "`n" + $script:R3 + "`n")
        (Get-Length $J) | Should -Be ([long]($token -replace '\.[0-9a-f]+$', ''))
        $out = @(Invoke-RelayCommit $J $WM $token)
        $LASTEXITCODE | Should -Be 2
        (@($out | Where-Object { $_ -match 'not the journal' }).Count) | Should -Be 1
        (Get-Watermark $WM) | Should -Be $afterR1
        $next = @(Invoke-Relay $J $WM)
        $next.Count | Should -Be 1
        $next[0] | Should -Be ("WARN`t" + $script:R3)
    }

    It 'a journal that grows between two reads: only the new records, once' {
        Add-Records $J @($script:R1)
        $null = Invoke-Relay $J $WM
        $len1 = Get-Length $J
        Add-Records $J @($script:R2)
        $out = @(Invoke-Relay $J $WM)
        $out.Count | Should -Be 1
        $out[0] | Should -Be ("WARN`t" + $script:R2)
        (Get-Watermark $WM) | Should -BeGreaterThan $len1
        @(Invoke-Relay $J $WM).Count | Should -Be 0
    }

    It 'the relay never truncates: the journal is byte-identical after two reads' {
        Add-Records $J @($script:R1, $script:R2)
        $before = [System.IO.File]::ReadAllBytes($J)
        $null = Invoke-Relay $J $WM
        $null = Invoke-Relay $J $WM
        $after = [System.IO.File]::ReadAllBytes($J)
        $after.Length | Should -Be $before.Length
        [System.Linq.Enumerable]::SequenceEqual([byte[]]$before, [byte[]]$after) | Should -BeTrue
    }

    It 'a journal smaller than its watermark (rotated or recreated) is relayed from 0, and says so' {
        Add-Records $J @($script:R1, $script:R2)
        $null = Invoke-Relay $J $WM
        $old = Get-Watermark $WM
        # A recreated journal: one record, far fewer bytes.
        Write-Utf8 $J ($script:R1 + "`n")
        (Get-Length $J) | Should -BeLessThan $old
        $out = @(Invoke-Relay $J $WM)
        $out.Count | Should -Be 2
        (@($out | Where-Object { $_ -match '^NOTE: the journal is smaller than its watermark' }).Count) | Should -Be 1
        (@($out | Where-Object { $_ -eq ("INFO`t" + $script:R1) }).Count) | Should -Be 1
        (Get-Watermark $WM) | Should -Be (Get-Length $J)
    }

    It 'an unreadable or garbled watermark relays from 0 rather than skipping' {
        Add-Records $J @($script:R1, $script:R2)
        foreach ($bad in @('not-a-number', '-5', '')) {
            Write-Utf8 $WM ($bad + "`n")
            $out = @(Invoke-Relay $J $WM -NoCommit)
            $out.Count | Should -Be 2 -Because "watermark '$bad'"
        }
    }

    It 'a watermark that does not sit on a record boundary relays from 0, never a half record' {
        Add-Records $J @($script:R1)
        Write-Utf8 $WM "17`n"
        $out = @(Invoke-Relay $J $WM)
        $out.Count | Should -Be 2
        ($out -join "`n") | Should -Match 'record boundary'
        (@($out | Where-Object { $_ -eq ("INFO`t" + $script:R1) }).Count) | Should -Be 1
    }

    It 'an unterminated last record is held back, then relayed exactly once when closed' {
        Write-Utf8 $J ($script:R1 + "`n" + $script:R2)
        $out = @(Invoke-Relay $J $WM)
        $out.Count | Should -Be 1
        $out[0] | Should -Be ("INFO`t" + $script:R1)
        (Get-Watermark $WM) | Should -Be ($script:R1.Length + 1)
        $closed = [System.IO.File]::ReadAllText($J) + "`n"
        Write-Utf8 $J $closed
        $out = @(Invoke-Relay $J $WM)
        $out.Count | Should -Be 1
        $out[0] | Should -Be ("WARN`t" + $script:R2)
        @(Invoke-Relay $J $WM).Count | Should -Be 0
    }

    It 'a held-back record, closed between its read and its commit, is still relayed by the NEXT read' {
        # The read printed nothing of that record, so its token must name the
        # offset BEFORE it. The file end is not a boundary while the record is
        # open; once the writer closes it, it becomes one, and a commit through
        # a token that named it would skip a record no run ever printed.
        Write-Utf8 $J ($script:R1 + "`n")
        $null = Invoke-Relay $J $WM
        $before = Get-Watermark $WM
        $before | Should -Be ($script:R1.Length + 1)
        # the writer starts a record and has not closed it yet
        Write-Utf8 $J ($script:R1 + "`n" + $script:R2)
        $first = @(Invoke-RelayRead $J $WM)
        $first.Count | Should -Be 1
        $first[0] | Should -Match '^RELAY-JOURNAL-END\t'
        $token = Get-RelayToken $first
        # the writer closes the record and starts another one
        Write-Utf8 $J ($script:R1 + "`n" + $script:R2 + "`n" + $script:R3 + "`n")
        $null = Invoke-RelayCommit $J $WM $token
        $LASTEXITCODE | Should -Be 0
        (Get-Watermark $WM) | Should -Be $before
        $next = @(Invoke-Relay $J $WM)
        $next.Count | Should -Be 2
        $next[0] | Should -Be ("WARN`t" + $script:R2)
        $next[1] | Should -Be ("WARN`t" + $script:R3)
        (Get-Watermark $WM) | Should -Be (Get-Length $J)
    }

    It 'a journal Windows PowerShell 5.1 created (UTF-8 BOM) is read from its first record' {
        Write-Utf8 $J ($script:R1 + "`r`n") -Bom
        $out = @(Invoke-Relay $J $WM)
        $out.Count | Should -Be 1
        $out[0] | Should -Be ("INFO`t" + $script:R1)
    }

    It 'a failed record is relayed under WARN - the one outcome a seat most wants relayed (#1321 CR)' {
        $record = "2026-12-01T03:10:00Z`tfailed`tuptime_h=30.5`tfailed: docker restart exit 1`treason=proactive uptime 30.5h"
        Add-Records $J @($record)
        $lines = @(Invoke-Relay $J $WM)
        $lines.Count | Should -Be 1
        $lines[0] | Should -Be ("WARN`t" + $record)
    }

    It 'a record with an outcome that is neither name is relayed under WARN, not dropped' {
        Add-Records $J @("2026-12-02T02:15:00Z`tsomething`tuptime_h=1`tx`treason=y")
        $out = @(Invoke-Relay $J $WM)
        $out.Count | Should -Be 1
        $out[0] | Should -Match "^WARN`t"
    }

    It 'a pause episode is relayed (#1792): pause-started under WARN, pause-ended under INFO, and the watermark recipe commits through both' {
        $start = "2026-12-18T21:15:00Z`tpause-started`tuptime_h=30.5`tpause=armed`treason=C:\Users\op\.claudish\proactive-restart.paused is armed"
        $end = "2026-12-19T02:15:00Z`tpause-ended`tuptime_h=35.5`trestart_due=1`treason=proactive-restart.paused no longer pauses the elective restart"
        $after = $script:R1.Replace('24.3', '24.4')
        # Cycle 1: an ordinary record, then the seat pauses. Read, post.
        Add-Records $J @($script:R1, $start)
        $out = @(Invoke-Relay $J $WM -ExitCode ([ref]$exit))
        $out.Count | Should -Be 2
        $out[0] | Should -Be ("INFO`t" + $script:R1)
        $out[1] | Should -Be ("WARN`t" + $start)
        $exit | Should -Be 0
        $wm1 = Get-Watermark $WM
        $wm1 | Should -Be (Get-Length $J)
        # Cycle 2: the pause is lifted and the restart runs - the end record
        # comes first in the journal, as the watchdog writes it.
        Add-Records $J @($end, $after)
        $out = @(Invoke-Relay $J $WM -ExitCode ([ref]$exit))
        $out.Count | Should -Be 2
        $out[0] | Should -Be ("INFO`t" + $end)
        $out[1] | Should -Be ("INFO`t" + $after)
        $exit | Should -Be 0
        (Get-Watermark $WM) | Should -Be (Get-Length $J)
        # Nothing is relayed twice.
        $again = @(Invoke-Relay $J $WM -NoCommit)
        $again.Count | Should -Be 0
    }

    It 'a watermark that cannot be written exits 0 when nothing asked to write it' {
        Add-Records $J @($script:R1)
        New-Item -ItemType Directory -Path $WM -Force | Out-Null
        $out = @(Invoke-Relay $J $WM -NoCommit -ExitCode ([ref]$exit))
        $exit | Should -Be 0
        $out.Count | Should -Be 1
    }

    It 'a watermark that cannot be written under -CommitWatermark exits 2, after printing the records' {
        Add-Records $J @($script:R1)
        New-Item -ItemType Directory -Path $WM -Force | Out-Null
        $out = @(Invoke-Relay $J $WM -ExitCode ([ref]$exit))
        $exit | Should -Be 2
        $out.Count | Should -Be 2
        (@($out | Where-Object { $_ -eq ("INFO`t" + $script:R1) }).Count) | Should -Be 1
        ($out -join "`n") | Should -Match 'watermark not written'
    }

    It 'a commit that cannot write its watermark moves nothing: the old offset stays, the new record is read again' {
        Add-Records $J @($script:R1)
        $null = Invoke-Relay $J $WM
        $old = Get-Watermark $WM
        Add-Records $J @($script:R2)
        (Get-Item -LiteralPath $WM).IsReadOnly = $true
        try {
            $out = @(Invoke-RelayCommit $J $WM (Get-RelayToken @(Invoke-RelayRead $J $WM)))
            $LASTEXITCODE | Should -Be 2
            (@($out | Where-Object { $_ -match 'watermark not written' }).Count) | Should -Be 1
        } finally {
            (Get-Item -LiteralPath $WM).IsReadOnly = $false
        }
        (Get-Watermark $WM) | Should -Be $old
        $again = @(Invoke-Relay $J $WM)
        $again.Count | Should -Be 1
        $again[0] | Should -Be ("WARN`t" + $script:R2)
        (Get-Watermark $WM) | Should -Be (Get-Length $J)
    }

    It 'a CRLF journal is relayed without the carriage return' {
        Write-Utf8 $J ($script:R1 + "`r`n")
        $out = @(Invoke-Relay $J $WM)
        $out.Count | Should -Be 1
        $out[0] | Should -Be ("INFO`t" + $script:R1)
    }
}
