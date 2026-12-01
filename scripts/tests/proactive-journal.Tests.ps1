<#
    jsboige/claudish#1321: the watchdog's elective restart leaves a record the
    worker cycle can relay, because a SYSTEM task holds no dashboard key.

    Three halves, one journal (~/.claudish/proactive-restarts.log):

      1. the writer - Write-ProactiveJournal appends one line per outcome,
         never stops the watchdog when the write fails, and the main script
         calls it from BOTH outcomes of the proactive restart (an AST guard:
         the wiring is the feature);
      2. the drain - exposes what the gesture cut at its decision instant
         (pinned in claudish-drain.Tests.ps1, #1291 Describe);
      3. the relay - scripts/relay-journal.ps1 reads from a byte watermark,
         never truncates, restarts from 0 on a journal smaller than its
         watermark instead of skipping, and moves the watermark only under
         -CommitWatermark (a cycle whose post failed reads its records again).

    Every case runs the real functions in a sandbox home and asserts on the
    SANDBOX paths. Pester 6: a helper a It block calls lives in BeforeAll.
#>

BeforeAll {
    $script:WatchdogPath = (Resolve-Path (Join-Path $PSScriptRoot '..\claudish-watchdog.ps1')).Path
    $script:RelayPath = (Resolve-Path (Join-Path $PSScriptRoot '..\relay-journal.ps1')).Path
    $script:JournalName = 'proactive-restarts.log'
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

    It 'the journal is append-only: a second record leaves the first byte-identical' {
        Write-ProactiveJournal -Outcome deferred -Reason 'cycle 1' -UptimeHours 24 -Detail 'deferred above cap 10; would_cut=3; waited_s=300'
        $first = [System.IO.File]::ReadAllText($script:JournalPath)
        Write-ProactiveJournal -Outcome performed -Reason 'cycle 2' -UptimeHours 24.3 -Detail 'clients_cut=0; cap=10'
        $after = [System.IO.File]::ReadAllText($script:JournalPath)
        $after.StartsWith($first) | Should -BeTrue
        @(Get-Content -LiteralPath $script:JournalPath -Encoding UTF8).Count | Should -Be 2
    }

    It 'an outcome outside the two names is refused, nothing is written' {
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

Describe 'Main wiring AST guard - the proactive restart journals BOTH outcomes (#1321)' {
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
                # then = inside the `if ($script:DrainDeferral)` block,
                # else = inside its else, neither = anywhere else.
                $branch = 'neither'
                $node = $cmd.Parent
                while ($null -ne $node -and $node -isnot [System.Management.Automation.Language.IfStatementAst]) {
                    if ($node -is [System.Management.Automation.Language.StatementBlockAst] -and
                        $node.Parent -is [System.Management.Automation.Language.IfStatementAst] -and
                        $node.Parent.ElseClause -eq $node) { $branch = 'else'; break }
                    if ($node -is [System.Management.Automation.Language.StatementBlockAst] -and
                        $node.Parent -is [System.Management.Automation.Language.IfStatementAst] -and
                        $node.Parent.Clauses[0].Item2 -eq $node) { $branch = 'then'; break }
                    $node = $node.Parent
                }
                $found += [pscustomobject]@{ Outcome = $outcome; Branch = $branch; Extent = $cmd.Extent.Text; Line = $cmd.Extent.StartLineNumber }
            }
            return $found
        }

        function Test-ProactiveJournalWiring([System.Management.Automation.Language.Ast]$Ast) {
            $problems = @()
            $calls = @(Find-ProactiveJournalCalls $Ast)
            $then = @($calls | Where-Object { $_.Branch -eq 'then' -and $_.Outcome -eq 'deferred' })
            $else = @($calls | Where-Object { $_.Branch -eq 'else' -and $_.Outcome -eq 'performed' })
            if ($then.Count -ne 1) { $problems += "the deferral branch journals 'deferred' $($then.Count) time(s) (expected exactly one)" }
            if ($else.Count -ne 1) { $problems += "the restart-happened branch journals 'performed' $($else.Count) time(s) (expected exactly one)" }
            # EVERY other call is a finding, wherever it sits: a call counted
            # nowhere is a call nobody flagged.
            foreach ($call in $calls) {
                if ($then -contains $call -or $else -contains $call) { continue }
                $problems += "unexpected journal call ($($call.Outcome), branch $($call.Branch), line $($call.Line)): $($call.Extent)"
            }
            return $problems
        }

        function Remove-JournalCall([string]$Outcome) {
            # The real script minus the journal call of ONE outcome (it spans
            # two lines: the call and its -Detail continuation).
            $src = Get-Content -LiteralPath $script:WatchdogPath -Raw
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

    It 'the guard sees both calls on the real script, and flags nothing' {
        $calls = @(Find-ProactiveJournalCalls $script:WdAst)
        $calls.Count | Should -Be 2
        (@($calls | Where-Object { $_.Outcome -eq 'deferred' -and $_.Branch -eq 'then' }).Count) | Should -Be 1
        (@($calls | Where-Object { $_.Outcome -eq 'performed' -and $_.Branch -eq 'else' }).Count) | Should -Be 1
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
        $src = Get-Content -LiteralPath $script:WatchdogPath -Raw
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
        $src = Get-Content -LiteralPath $script:WatchdogPath -Raw
        $a = $src.IndexOf('            Write-ProactiveJournal -Outcome "deferred"')
        $b = $src.IndexOf('            Write-ProactiveJournal -Outcome "performed"')
        $a | Should -BeGreaterThan 0
        $b | Should -BeGreaterThan $a
        $swapped = $src.Substring(0, $a)
        $swapped += $src.Substring($a, $b - $a).Replace('-Outcome "deferred"', '-Outcome "performed"')
        $swapped += $src.Substring($b).Replace('-Outcome "performed"', '-Outcome "deferred"')
        $problems = @(Test-ProactiveJournalWiring (Parse-Source $swapped))
        # Four findings: each branch lacks its call, AND each misplaced call
        # is reported as unexpected (nobody's finding would be nobody's flag).
        $problems.Count | Should -Be 4
        (@($problems | Where-Object { $_ -match "^unexpected journal call" }).Count) | Should -Be 2
    }

    It 'the journal names the same restart as the drain: one reason string, used by the call and the records' {
        $src = Get-Content -LiteralPath $script:WatchdogPath -Raw
        ([regex]::Matches($src, [regex]::Escape('"proactive uptime ${uptimeHours}h"'))).Count | Should -Be 2   # the assignment, and the call the #1291 pin reads
        $assign = $src.IndexOf('$proactiveReason = "proactive uptime ${uptimeHours}h"')
        $call = $src.IndexOf('-Reason "proactive uptime ${uptimeHours}h"')
        $assign | Should -BeGreaterThan 0
        $call | Should -BeGreaterThan $assign
        ([regex]::Matches($src, [regex]::Escape('-Reason $proactiveReason'))).Count | Should -Be 2
    }

    It 'a deferral line keeps a quietest of 0 (a reading is not "no reading" - the #1298 merge nit)' {
        $src = Get-Content -LiteralPath $script:WatchdogPath -Raw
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

Describe 'relay-journal.ps1 - the relay half (#1321)' {
    # The helpers take the paths as PARAMETERS: a BeforeAll function does not
    # see the paths a BeforeEach of the block assigns (Pester 6 scopes).
    BeforeAll {
        $script:R1 = "2026-12-02T02:15:00Z`tperformed`tuptime_h=24.3`tclients_cut=0; cap=10`treason=proactive uptime 24.3h"
        $script:R2 = "2026-12-03T02:15:00Z`tdeferred`tuptime_h=48.1`tdeferred above cap 10; would_cut=14; waited_s=300`treason=proactive uptime 48.1h"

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

        # Returns the printed lines. -ExitCode receives the script's exit code.
        function Invoke-Relay([string]$Journal, [string]$Watermark, [switch]$NoCommit, [ref]$ExitCode) {
            # A switch is splatted from a hashtable, never from an array.
            $commit = @{ CommitWatermark = $true }
            if ($NoCommit) { $commit = @{} }
            $out = @(& $script:RelayPath -Path $Journal -WatermarkPath $Watermark -TagField @commit *>&1 | ForEach-Object { "$_" })
            if ($null -ne $ExitCode) { $ExitCode.Value = $LASTEXITCODE }
            return $out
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

    It 'a failed post loses nothing: an uncommitted read is read again, and the commit follows the good post' {
        # Cycle 1 reads without committing; its post fails.
        Add-Records $J @($script:R1)
        $null = Invoke-Relay $J $WM -NoCommit
        # Cycle 2: a new record. The uncommitted read prints both; the post
        # succeeds; the commit that follows moves the watermark past both.
        Add-Records $J @($script:R2)
        $null = Invoke-Relay $J $WM -NoCommit
        (Get-Watermark $WM) | Should -Be -1
        $out = @(Invoke-Relay $J $WM)
        $out.Count | Should -Be 2
        $out[0] | Should -Be ("INFO`t" + $script:R1)
        $out[1] | Should -Be ("WARN`t" + $script:R2)
        @(Invoke-Relay $J $WM).Count | Should -Be 0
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

    It 'a journal Windows PowerShell 5.1 created (UTF-8 BOM) is read from its first record' {
        Write-Utf8 $J ($script:R1 + "`r`n") -Bom
        $out = @(Invoke-Relay $J $WM)
        $out.Count | Should -Be 1
        $out[0] | Should -Be ("INFO`t" + $script:R1)
    }

    It 'a record with an outcome that is neither name is relayed under WARN, not dropped' {
        Add-Records $J @("2026-12-02T02:15:00Z`tsomething`tuptime_h=1`tx`treason=y")
        $out = @(Invoke-Relay $J $WM)
        $out.Count | Should -Be 1
        $out[0] | Should -Match "^WARN`t"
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

    It 'a CRLF journal is relayed without the carriage return' {
        Write-Utf8 $J ($script:R1 + "`r`n")
        $out = @(Invoke-Relay $J $WM)
        $out.Count | Should -Be 1
        $out[0] | Should -Be ("INFO`t" + $script:R1)
    }
}
