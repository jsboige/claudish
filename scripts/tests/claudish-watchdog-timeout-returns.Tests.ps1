# #1591, follow-up -- every TIMEOUT return of Test-ProxyWithTools names itself.
#
# Why a pin by structure. The review of PR #1595 (issuecomment-7532504202)
# mutated the probe one guard at a time. Dropping TimedOut from the catch-path
# TIMEOUT return went red (M10): a behavioural test drives that path. Dropping
# it from the hard-ceiling return stayed green (M11): no test drives that
# path, which runs only when HttpClient's own timer fails to fire. The stake
# is the same on both paths. Test-UpstreamSlow returns $null on a result that
# has no TimedOut, so such a TIMEOUT is read as a plain hang, and on a relay
# seat the watchdog restarts a container that is forwarding all along (#1591).
#
# What is pinned, on the function AS WRITTEN (parsed, never executed):
#
#  1. a TIMEOUT return is a return whose Detail opens with the word TIMEOUT --
#     the convention of both sites. Every one of them carries Ok = $false,
#     Hang = $true and TimedOut = $true: the three fields "a TIMEOUT names
#     itself" reads on the catch path (claudish-watchdog-relay-seat.Tests.ps1),
#     required of every path alike;
#  2. the pin is not vacuous. The function has both TIMEOUT returns (the hard
#     ceiling and the catch path), and the review's gesture -- drop
#     "TimedOut = $true; " from one of them -- goes red on each (M11, M10).
#
# What this pin does NOT see: a timeout worded without the opening word
# TIMEOUT, and the behaviour of the hard-ceiling path itself, which is still
# untested (it needs a stream whose client timer fails to fire).
#
# Scope: Test-ProxyWithTools alone. Invoke-DockerBounded returns TimedOut
# fields of its own; they are another function's contract.
#
# Paths and helpers are defined INSIDE BeforeAll: neither a variable nor a
# function set at the file's top level reaches the blocks (Pester 6). This
# file is pure ASCII on purpose: a BOM-less .ps1 must stay so, and Windows
# PowerShell 5.1 is the interpreter the scheduled task uses.

Describe 'Every TIMEOUT return of Test-ProxyWithTools names itself (#1591, the M11 pin)' {
    BeforeAll {
        $script:WatchdogPath = (Resolve-Path (Join-Path $PSScriptRoot '..\claudish-watchdog.ps1')).Path
        $script:Source = [System.IO.File]::ReadAllText($script:WatchdogPath)
        $script:Required = [ordered]@{ Ok = '$false'; Hang = '$true'; TimedOut = '$true' }

        # One record per return statement of Test-ProxyWithTools whose returned
        # hashtable has a Detail that opens with TIMEOUT. Searched with the
        # nested flag: FindAll without it stops at the function's own body and
        # reads nothing (measured: 11 returns with, 0 without). So a return
        # nested in a script block or an inner function is read as well: the
        # pin errs on the wide side, and the function has none today.
        function Get-TimeoutReturn([string]$Source) {
            $tokens = $null
            $errs = $null
            $ast = [System.Management.Automation.Language.Parser]::ParseInput($Source, [ref]$tokens, [ref]$errs)
            if ($errs.Count -gt 0) { throw "the watchdog source does not parse: $($errs[0].Message)" }
            $fn = $ast.Find({
                param($n)
                $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq 'Test-ProxyWithTools'
            }, $true)
            if (-not $fn) { throw 'Test-ProxyWithTools not found in the watchdog source' }

            foreach ($ret in $fn.FindAll({
                param($n)
                $n -is [System.Management.Automation.Language.ReturnStatementAst]
            }, $true)) {
                foreach ($table in $ret.FindAll({
                    param($n)
                    $n -is [System.Management.Automation.Language.HashtableAst]
                }, $true)) {
                    $fields = @{}
                    foreach ($pair in $table.KeyValuePairs) {
                        $fields[$pair.Item1.Extent.Text] = $pair.Item2.Extent.Text
                    }
                    if (-not $fields.ContainsKey('Detail')) { continue }
                    if ($fields['Detail'] -match '^\s*["'']timeout\b') {
                        [pscustomobject]@{
                            Line   = $ret.Extent.StartLineNumber
                            Detail = $fields['Detail']
                            Fields = $fields
                        }
                    }
                }
            }
        }

        # The TIMEOUT returns that do not carry the three required fields, as
        # literal source text: a missing field, or one that is not the literal.
        function Get-UnnamedTimeoutReturn([string]$Source) {
            foreach ($ret in (Get-TimeoutReturn -Source $Source)) {
                foreach ($name in $script:Required.Keys) {
                    if (-not $ret.Fields.ContainsKey($name)) { $ret; break }
                    if ($ret.Fields[$name].Trim() -ine $script:Required[$name]) { $ret; break }
                }
            }
        }

        # The review's gesture, on the return that starts at LineNumber: the
        # field literal is removed from that line. Refuses (throws) when the
        # line does not carry the literal, so a mutant that was not applied
        # can never read as a pass.
        function Remove-ReturnField([string]$Source, [int]$LineNumber, [string]$Field) {
            $lines = $Source -split "`n"
            $i = $LineNumber - 1
            if ($i -lt 0 -or $i -ge $lines.Count -or -not $lines[$i].Contains($Field)) {
                throw "line $LineNumber does not carry the literal '$Field' -- the gesture was not applied"
            }
            $lines[$i] = $lines[$i].Replace($Field, '')
            $lines -join "`n"
        }

        function Get-CeilingReturn { $script:Returns | Where-Object { $_.Detail -match 'hard ceiling' } }
        function Get-CatchReturn { $script:Returns | Where-Object { $_.Detail -notmatch 'hard ceiling' } }

        $script:Returns = @(Get-TimeoutReturn -Source $script:Source)
        if ($script:Returns.Count -eq 0) {
            # Every It below reads this list: an empty one would pass most of
            # them for the wrong reason.
            throw "no TIMEOUT return read in Test-ProxyWithTools: the pin no longer reads the code"
        }
    }

    Context 'the function as written' {
        It 'has two TIMEOUT returns: the hard ceiling and the catch path' {
            $script:Returns.Count | Should -Be 2
            @(Get-CeilingReturn).Count | Should -Be 1
            @(Get-CatchReturn).Count | Should -Be 1
        }

        It 'every TIMEOUT return carries Ok = $false, Hang = $true and TimedOut = $true' {
            $unnamed = @(Get-UnnamedTimeoutReturn -Source $script:Source)

            $unnamed.Count | Should -Be 0 -Because (($unnamed | ForEach-Object { "l.$($_.Line): $($_.Detail)" }) -join '; ')
        }
    }

    Context "the review's gesture on each TIMEOUT return goes red" {
        It 'M11: TimedOut dropped from the hard-ceiling return (l. 300 at the review)' {
            $ret = Get-CeilingReturn
            $mutant = Remove-ReturnField -Source $script:Source -LineNumber $ret.Line -Field 'TimedOut = $true; '

            $unnamed = @(Get-UnnamedTimeoutReturn -Source $mutant)
            $unnamed.Count | Should -Be 1
            $unnamed[0].Detail | Should -Match 'hard ceiling'
        }

        It 'M10: TimedOut dropped from the catch-path return (l. 379 at the review)' {
            $ret = Get-CatchReturn
            $mutant = Remove-ReturnField -Source $script:Source -LineNumber $ret.Line -Field 'TimedOut = $true; '

            $unnamed = @(Get-UnnamedTimeoutReturn -Source $mutant)
            $unnamed.Count | Should -Be 1
            $unnamed[0].Detail | Should -Not -Match 'hard ceiling'
        }

        It 'the two other fields are required on both paths: Ok or Hang dropped from either return' {
            foreach ($ret in $script:Returns) {
                foreach ($field in 'Ok = $false; ', 'Hang = $true; ') {
                    $mutant = Remove-ReturnField -Source $script:Source -LineNumber $ret.Line -Field $field

                    $unnamed = @(Get-UnnamedTimeoutReturn -Source $mutant)
                    $unnamed.Count | Should -Be 1 -Because "'$field' dropped at l.$($ret.Line)"
                }
            }
        }

        It 'a hang that is not a timeout is not read as one (the limit, with its control)' {
            # The empty-response and the incomplete-stream returns are hangs
            # without the opening word TIMEOUT: they stay out of the list. The
            # other side of that limit is stated in the header: a TIMEOUT
            # reworded without the word would stay out too.
            ($script:Returns.Detail -join ' ') | Should -Not -Match 'EMPTY'
            ($script:Returns.Detail -join ' ') | Should -Not -Match 'stream incomplete'
        }
    }
}
