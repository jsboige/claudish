# #1591 -- a relay that is alive and waiting on its hub is not a hang.
#
# What happened (08/12/2026). The hub held every glm-* request about 150 s, by
# design (its bounded 1302 patience, #1545). On a relay-nominal seat the
# watchdog's 90 s probe (60 s after a restart) expired inside that wait, the
# 2/2 confirmation restarted a container that was forwarding all along, and
# the 60 s check that followed called it CRITICAL. po-2023: 14 hang verdicts,
# 14 answers its relay recorded AFTER the verdict, 3 restarts. po-2026:
# 6 verdicts, 2 restarts, 14 clients awaiting their first byte cut.
#
# What is pinned, against the real functions and the REAL Step 4 of the main
# script (cut out of the source and run, its `exit` replaced):
#
#  1. Test-ProxyWithTools names a TIMEOUT (TimedOut = $true) -- the only kind
#     of hang that can be a relay waiting on its hub;
#  2. Get-ProxySeatRole reads the role /health publishes: any status code is
#     an answer, no answer inside the bound is no answer;
#  3. Test-UpstreamSlow classifies on three facts together, and on nothing less;
#  4. Step 4, run: that class is logged UPSTREAM-SLOW and never counted, never
#     restarted; the same after a restart (no CRITICAL, no exit 1); every
#     other verdict keeps the hang path it had; the journal carries the hang
#     path's records.
#
# The corpora. The 08/12 verdicts of both seats are replayed through the real
# Step 4, one run per cycle, /health relay-nominal throughout as it was read:
# 0 restart. Each corpus pin has its CONTROL: the same verdicts on the
# pre-#1591 flow -- REBUILT from the current script by removing the two
# classification blocks -- give the signals, confirmations, restarts and
# CRITICAL the issue measured. The pin is not vacuous.
#
# Mutation proof -- each red below: drop TimedOut from a TIMEOUT return; read
# a 503 as "no answer"; drop the relay-nominal test (the hub-seat and the
# AUTONOMOUS cases); classify a hang that is not a timeout; move the
# classification below the hang count (the corpus controls); journal the
# gesture from "no deferral" alone (the hang-failed cases).
#
# The listener fake is the one of claudish-watchdog-probe-verdicts.Tests.ps1:
# an HttpListener job answering from two control files. No test here prints a
# header value: on a real seat the function under test reads the deployment
# key and sends it to this loopback listener.
#
# Paths and helpers are defined INSIDE BeforeAll: neither a variable nor a
# function set at the file's top level reaches the blocks (Pester 6).

Describe 'The reading: Test-ProxyWithTools, Get-ProxySeatRole, Test-UpstreamSlow (#1591)' {
    BeforeAll {
        $script:WatchdogPath = (Resolve-Path (Join-Path $PSScriptRoot '..\claudish-watchdog.ps1')).Path
        Import-Module (Join-Path $PSScriptRoot '..\lib\claudish-engine.psm1') -Force

        # Extracted by AST and dot-sourced into this scope: dot-sourcing the
        # watchdog would pull drain.ps1 and the seat's probe candidates into
        # the test. The script-level default of Get-ProxySeatRole's bound is
        # set here for the same reason.
        $SeatRoleTimeoutSec = 10
        $tokens = $null
        $errs = $null
        $ast = [System.Management.Automation.Language.Parser]::ParseFile($script:WatchdogPath, [ref]$tokens, [ref]$errs)
        foreach ($name in @('Test-ProxyWithTools', 'Get-ProxySeatRole', 'Test-UpstreamSlow')) {
            $fn = $ast.Find({
                param($n)
                $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq $name
            }, $true)
            if (-not $fn) { throw "$name not found in the watchdog source" }
            . ([scriptblock]::Create($fn.Extent.Text))
        }

        $script:ProbeSpecPath = Join-Path $TestDrive 'relay-seat-probe-spec.txt'
        $script:HealthSpecPath = Join-Path $TestDrive 'relay-seat-health-spec.txt'
        function Set-ProbeSpec([string]$Spec) { [System.IO.File]::WriteAllText($script:ProbeSpecPath, $Spec) }
        function Set-HealthSpec([string]$Spec) { [System.IO.File]::WriteAllText($script:HealthSpecPath, $Spec) }

        $reserve = [System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::Loopback, 0)
        $reserve.Start()
        $port = ([System.Net.IPEndPoint]$reserve.LocalEndpoint).Port
        $reserve.Stop()

        $job = Start-Job -ArgumentList $port, $script:ProbeSpecPath, $script:HealthSpecPath -ScriptBlock {
            param($listenerPort, $probeSpecPath, $healthSpecPath)
            $listener = [System.Net.HttpListener]::new()
            $listener.Prefixes.Add("http://127.0.0.1:$listenerPort/")
            try { $listener.Start() } catch { return }
            try {
                while ($true) {
                    $ctx = $listener.GetContext()
                    $path = $ctx.Request.Url.AbsolutePath
                    $isStop = ($path -eq '/__stop')
                    # try INSIDE the loop: one failed answer must not take the
                    # listener down for the next request.
                    try {
                        $code = 200
                        $contentType = 'application/json'
                        $text = '{}'
                        if ($isStop) {
                            $text = '{"stopping":true}'
                        }
                        elseif ($path -eq '/health') {
                            # <status>|<role>  -- role: relay-nominal, hub,
                            # relay-autonomous, none (no role in the body),
                            # garbage (not JSON), hang (answers too late).
                            $parts = ([System.IO.File]::ReadAllText($healthSpecPath)).Trim().Split('|')
                            $code = [int]$parts[0]
                            $kind = $parts[1]
                            if ($kind -eq 'hang') { Start-Sleep -Seconds 4 }
                            if ($kind -eq 'garbage') { $text = 'not json at all' }
                            elseif ($kind -eq 'none') { $text = '{"status":"ok","activeStreams":0}' }
                            else { $text = '{"status":"ok","activeStreams":0,"role":"' + $kind + '"}' }
                        }
                        else {
                            # <status>|<kind>  -- kind: ok (a healthy SSE turn),
                            # incomplete (data, no message_stop), hang (headers
                            # too late: what a relay waiting on its hub looks
                            # like from the probe's side).
                            $parts = ([System.IO.File]::ReadAllText($probeSpecPath)).Trim().Split('|')
                            $code = [int]$parts[0]
                            $kind = $parts[1]
                            if ($kind -eq 'hang') {
                                Start-Sleep -Seconds 4
                                $text = 'late'
                            }
                            elseif ($kind -eq 'ok') {
                                $contentType = 'text/event-stream'
                                $text = "event: message_start`ndata: {`"type`":`"message_start`"}`n`nevent: message_stop`ndata: {`"type`":`"message_stop`"}`n`n"
                            }
                            elseif ($kind -eq 'incomplete') {
                                $contentType = 'text/event-stream'
                                $text = 'data: ' + ('x' * 200)
                            }
                            else {
                                $text = '{"type":"error","error":{"type":"api_error","message":"fake"}}'
                            }
                        }
                        $buffer = [System.Text.Encoding]::UTF8.GetBytes($text)
                        $ctx.Response.StatusCode = $code
                        $ctx.Response.ContentType = $contentType
                        $ctx.Response.ContentLength64 = $buffer.Length
                        $ctx.Response.OutputStream.Write($buffer, 0, $buffer.Length)
                        $ctx.Response.Close()
                    } catch { }
                    if ($isStop) { break }
                }
            } catch { } finally { try { $listener.Stop(); $listener.Close() } catch { } }
        }

        # Readiness on a raw TCP connect: it proves the listener accepts
        # WITHOUT spending a scripted answer.
        $ready = $false
        $attempts = 0
        while (-not $ready -and $attempts -lt 150) {
            $client = [System.Net.Sockets.TcpClient]::new()
            try {
                $client.Connect('127.0.0.1', $port)
                $ready = $true
            } catch { Start-Sleep -Milliseconds 100 } finally { try { $client.Close() } catch { } }
            $attempts++
        }
        if (-not $ready) {
            try { Stop-Job -Job $job -ErrorAction SilentlyContinue; Remove-Job -Job $job -Force -ErrorAction SilentlyContinue } catch { }
            throw 'the fake never accepted a connection'
        }
        $script:FakeJob = $job
        $script:FakeUrl = "http://127.0.0.1:$port"
        Set-ProbeSpec '200|ok'
        Set-HealthSpec '200|relay-nominal'

        function New-TimeoutVerdict([int]$BudgetSec) {
            return @{ Ok = $false; Hang = $true; TimedOut = $true; Detail = "TIMEOUT after ${BudgetSec}s - stream hung" }
        }
    }

    AfterAll {
        if ($script:FakeJob) {
            try { $null = Invoke-WebRequest -Uri "$($script:FakeUrl)/__stop" -TimeoutSec 3 -UseBasicParsing } catch { }
            $null = Wait-Job -Job $script:FakeJob -Timeout 8
            Stop-Job -Job $script:FakeJob -ErrorAction SilentlyContinue
            Remove-Job -Job $script:FakeJob -Force -ErrorAction SilentlyContinue
            $script:FakeJob = $null
        }
    }

    Context 'a TIMEOUT names itself -- only it can be a relay waiting on its hub' {
        It 'a probe unanswered at its budget returns TimedOut = $true, still a hang' {
            Set-ProbeSpec '200|hang'
            $result = Test-ProxyWithTools -Url $script:FakeUrl -TimeoutSec 2

            $result.Ok | Should -BeFalse
            $result.Hang | Should -BeTrue
            $result.TimedOut | Should -BeTrue
            $result.Detail | Should -Match '^TIMEOUT after 2s'
        }

        It 'a stream that came back incomplete is a hang and NOT a timeout' {
            Set-ProbeSpec '200|incomplete'
            $result = Test-ProxyWithTools -Url $script:FakeUrl -TimeoutSec 20

            $result.Hang | Should -BeTrue
            $result.Detail | Should -Match '^stream incomplete'
            [bool]$result.TimedOut | Should -BeFalse
        }

        It 'an unmarked 5xx is a hang and NOT a timeout' {
            Set-ProbeSpec '502|-'
            $result = Test-ProxyWithTools -Url $script:FakeUrl -TimeoutSec 20

            $result.Hang | Should -BeTrue
            $result.Detail | Should -Be 'HTTP error 502'
            [bool]$result.TimedOut | Should -BeFalse
        }

        It 'a healthy turn is not a timeout' {
            Set-ProbeSpec '200|ok'
            $result = Test-ProxyWithTools -Url $script:FakeUrl -TimeoutSec 20

            $result.Ok | Should -BeTrue
            [bool]$result.TimedOut | Should -BeFalse
        }
    }

    Context 'Get-ProxySeatRole reads the role /health publishes' {
        It 'a relay in NOMINAL mode' {
            Set-HealthSpec '200|relay-nominal'
            $seat = Get-ProxySeatRole -Url $script:FakeUrl

            $seat.Answers | Should -BeTrue
            $seat.Role | Should -Be 'relay-nominal'
            $seat.Detail | Should -Be 'HTTP 200'
        }

        It 'a 503 "stalled" is an answer too (#1263): the fact wanted is that the process answered' {
            Set-HealthSpec '503|relay-nominal'
            $seat = Get-ProxySeatRole -Url $script:FakeUrl

            $seat.Answers | Should -BeTrue
            $seat.Role | Should -Be 'relay-nominal'
        }

        It 'a hub seat' {
            Set-HealthSpec '200|hub'
            $seat = Get-ProxySeatRole -Url $script:FakeUrl

            $seat.Answers | Should -BeTrue
            $seat.Role | Should -Be 'hub'
        }

        It 'a relay in AUTONOMOUS mode' {
            Set-HealthSpec '200|relay-autonomous'
            $seat = Get-ProxySeatRole -Url $script:FakeUrl

            $seat.Answers | Should -BeTrue
            $seat.Role | Should -Be 'relay-autonomous'
        }

        It 'a body without a role (a proxy older than #157): an answer, and no role' {
            Set-HealthSpec '200|none'
            $seat = Get-ProxySeatRole -Url $script:FakeUrl

            $seat.Answers | Should -BeTrue
            $seat.Role | Should -Be ''
            $seat.Detail | Should -Be 'HTTP 200, no role in the body'
        }

        It 'a body that is not JSON: an answer, and no role' {
            Set-HealthSpec '200|garbage'
            $seat = Get-ProxySeatRole -Url $script:FakeUrl

            $seat.Answers | Should -BeTrue
            $seat.Role | Should -Be ''
            $seat.Detail | Should -Be 'HTTP 200, no role in the body'
        }

        It 'no answer inside the bound is no answer' {
            Set-HealthSpec '200|hang'
            $seat = Get-ProxySeatRole -Url $script:FakeUrl -TimeoutSec 2

            $seat.Answers | Should -BeFalse
            $seat.Role | Should -Be ''
        }

        It 'a refused port is no answer, and never throws' {
            $seat = Get-ProxySeatRole -Url 'http://127.0.0.1:9' -TimeoutSec 5

            $seat.Answers | Should -BeFalse
            $seat.Role | Should -Be ''
        }
    }

    Context 'Test-UpstreamSlow classifies on three facts together' {
        It 'a TIMEOUT, /health answering, role relay-nominal: the class, with the reading' {
            Set-HealthSpec '200|relay-nominal'
            $slow = Test-UpstreamSlow -Result (New-TimeoutVerdict 90) -Url $script:FakeUrl -BudgetSec 90

            [bool]$slow | Should -BeTrue
            $slow.IsSlow | Should -BeTrue
            $slow.Line | Should -Be 'probe unanswered after 90s; /health answers role=relay-nominal (HTTP 200) - the relay is alive and waiting on its hub, not hung'
        }

        It 'a 503 "stalled" carrying relay-nominal is the class too (the process answered)' {
            Set-HealthSpec '503|relay-nominal'
            $slow = Test-UpstreamSlow -Result (New-TimeoutVerdict 90) -Url $script:FakeUrl -BudgetSec 90

            [bool]$slow | Should -BeTrue
        }

        It 'the three REAL functions end to end: a probe unanswered on a listener whose /health says relay-nominal' {
            Set-ProbeSpec '200|hang'
            Set-HealthSpec '200|relay-nominal'
            $verdict = Test-ProxyWithTools -Url $script:FakeUrl -TimeoutSec 2
            $slow = Test-UpstreamSlow -Result $verdict -Url $script:FakeUrl -BudgetSec 2

            $verdict.TimedOut | Should -BeTrue
            [bool]$slow | Should -BeTrue
        }

        It 'a HUB seat that times out is not the class: its pipeline is local, the hang rule is its' {
            Set-HealthSpec '200|hub'
            Test-UpstreamSlow -Result (New-TimeoutVerdict 90) -Url $script:FakeUrl -BudgetSec 90 | Should -BeNullOrEmpty
        }

        It 'a relay in AUTONOMOUS is not the class: then it is serving locally too' {
            Set-HealthSpec '200|relay-autonomous'
            Test-UpstreamSlow -Result (New-TimeoutVerdict 90) -Url $script:FakeUrl -BudgetSec 90 | Should -BeNullOrEmpty
        }

        It 'a /health without a role is not the class' {
            Set-HealthSpec '200|none'
            Test-UpstreamSlow -Result (New-TimeoutVerdict 90) -Url $script:FakeUrl -BudgetSec 90 | Should -BeNullOrEmpty
        }

        It 'a /health that does not answer is not the class: the hang path keeps that one' {
            Set-HealthSpec '200|hang'
            Test-UpstreamSlow -Result (New-TimeoutVerdict 90) -Url $script:FakeUrl -BudgetSec 90 | Should -BeNullOrEmpty
        }

        It 'a hang that is not a timeout is not the class, whatever /health says' {
            Set-HealthSpec '200|relay-nominal'
            Test-UpstreamSlow -Result @{ Ok = $false; Hang = $true; Detail = 'stream incomplete (240 bytes, no message_stop)' } -Url $script:FakeUrl -BudgetSec 90 | Should -BeNullOrEmpty
        }

        It 'a healthy verdict is not the class' {
            Set-HealthSpec '200|relay-nominal'
            Test-UpstreamSlow -Result @{ Ok = $true; Hang = $false; TimedOut = $false; Detail = 'stream OK' } -Url $script:FakeUrl -BudgetSec 90 | Should -BeNullOrEmpty
        }

        It 'no verdict at all is not the class' {
            Test-UpstreamSlow -Result $null -Url $script:FakeUrl -BudgetSec 90 | Should -BeNullOrEmpty
        }
    }
}

Describe 'Step 4, run: a relay that is alive and waiting on its hub is not a hang (#1591)' {
    <#
        The REAL Step 4 of the main script is cut out of the source and
        executed, on four pieces of scaffolding, each one counted so a drift of
        the source fails here instead of going unseen:
          - the probe is a stub that returns the verdicts of a queue, and
            records the budget it was asked for;
          - the seat reading is a stub: the role /health would publish, or no
            answer (one reading, or one per ask);
          - the drain is a stub that keeps the wrapper's contract (#1321 CR):
            every entry clears the states, then the run sets what it set;
          - every `exit N` (it would end the test host) becomes the cycle's
            recorded exit code and a return from the slice.
        Write-Log, Set-State, Get-State, Test-UpstreamSlow and the journal are
        the real ones. The helper dot-sources the script into ITS OWN scope
        and checks the sandbox before anything runs.
    #>
    BeforeAll {
        $script:WatchdogPath = (Resolve-Path (Join-Path $PSScriptRoot '..\claudish-watchdog.ps1')).Path
        $script:JournalName = 'proactive-restarts.log'

        function Read-WatchdogSource([string]$Path) {
            (Get-Content -LiteralPath $Path -Raw) -replace "`r`n", "`n"
        }

        function Get-Step4Slice([string]$Source) {
            # Whatever line endings the caller read the source with, the slice is LF.
            $Source = $Source -replace "`r`n", "`n"
            $start = $Source.IndexOf('# Step 4: Real tool-call streaming test')
            if ($start -lt 0) { throw 'Step 4 (its header comment) was not found in claudish-watchdog.ps1' }
            $slice = $Source.Substring($start)
            $exitPattern = '(?m)^([ \t]*)exit ([0-9]+)[ \t]*$'
            if (([regex]::Matches($slice, $exitPattern)).Count -lt 1) {
                throw 'no exit statement found in Step 4 - the slice boundary moved'
            }
            $slice = [regex]::Replace($slice, $exitPattern, {
                param($m)
                $m.Groups[1].Value + '$script:CycleExit = ' + $m.Groups[2].Value + '; return'
            })
            # A statement placed after the last branch tells which outcomes
            # end the cycle by an exit and which run to the end.
            return $slice + "`n" + '$script:CycleWentOn = $true'
        }
        $script:Step4Slice = Get-Step4Slice (Read-WatchdogSource $script:WatchdogPath)

        function Get-PreFixSlice([string]$Slice) {
            # The flow before #1591, REBUILT from the current script: both
            # classification blocks removed, everything else as it is. Keyed
            # on code, on purpose. The corpus controls run it: each must
            # restart where the issue measured a restart, or it could not
            # prove anything about the pin it is paired with.
            $first = [regex]::Replace($Slice, '(?s)\$slow = Test-UpstreamSlow -Result \$result -Url \$ProxyUrl -BudgetSec \$StreamTimeoutSec\nif \(\$slow\) \{.*?\n\}\n', '')
            if ($first -eq $Slice) { throw 'the pre-hang classification block was not found in the shape the control expects' }
            # The inner if/else goes whole: its head, its else line AND its
            # closing brace (a brace left behind is a slice that cannot parse).
            # Group 1 = the CRITICAL branch the inner else held.
            $both = [regex]::Replace($first, '(?s)\$slow2 = Test-UpstreamSlow -Result \$result2 -Url \$ProxyUrl -BudgetSec 60\n[ ]+if \(\$slow2\) \{.*?\n[ ]+\} else \{\n(.*?)\n[ ]+\}\n', {
                param($m)
                if ($m.Groups[1].Value -notmatch 'CRITICAL: Still broken after restart') {
                    throw 'the rebuilt flow lost its CRITICAL branch: the control would prove nothing'
                }
                $m.Groups[1].Value + "`n"
            })
            if ($both -eq $first) { throw 'the post-restart classification block was not found in the shape the control expects' }
            return $both
        }
        $script:PreFixSlice = Get-PreFixSlice $script:Step4Slice

        function New-TimeoutVerdict([int]$BudgetSec) {
            return @{ Ok = $false; Hang = $true; TimedOut = $true; Detail = "TIMEOUT after ${BudgetSec}s - stream hung" }
        }
        $script:T = New-TimeoutVerdict 90
        $script:T60 = New-TimeoutVerdict 60
        $script:OK = @{ Ok = $true; Hang = $false; TimedOut = $false; Detail = 'stream OK (tool_use+end, 1834 bytes)' }
        # No TimedOut field, like every verdict of the real function that is not a timeout.
        $script:Incomplete = @{ Ok = $false; Hang = $true; Detail = 'stream incomplete (240 bytes, no message_stop)' }
        $script:Http502 = @{ Ok = $false; Hang = $true; Detail = 'HTTP error 502' }

        # One watchdog cycle: the probe verdicts its queue holds (the first is
        # the cycle's probe, the second the one after a restart, if any), and
        # what /health publishes (one reading, or one per ask).
        function New-Cycle {
            param([object[]]$Verdicts, [object]$Health = 'relay-nominal')
            return @{ Verdicts = @($Verdicts); Health = $Health }
        }

        # Runs the REAL Step 4 once per cycle, in one sandbox, on the real state
        # file (a threshold that cannot survive a cycle can never confirm
        # anything). $Drain: performed | performed:unknown-cut | deferred |
        # failed:<terminal line> | failed:none (no terminal line at all).
        function Invoke-Cycles {
            param([string]$SandboxHome, [object[]]$Cycles, [string]$Drain = 'performed', [string]$Slice = $script:Step4Slice)
            # Kept under a name no dot-sourced script assigns.
            $run = @{ Cycles = $Cycles; Cycle = $Cycles[0]; Drain = $Drain; Slice = $Slice }
            . $script:WatchdogPath -ClaudishHome $SandboxHome
            if ($ClaudishHome -ne $SandboxHome -or $LogPath -ne (Join-Path $SandboxHome 'watchdog.log')) {
                throw 'Step 4 would run outside its sandbox - refused'
            }
            function Test-ProxyWithTools {
                param([string]$Url, [int]$TimeoutSec)
                $i = $script:ProbeIndex
                $script:ProbeIndex = $i + 1
                $script:ProbeBudgets += $TimeoutSec
                $queue = @($run.Cycle.Verdicts)
                return $queue[[Math]::Min($i, $queue.Count - 1)]
            }
            function Get-ProxySeatRole {
                param([string]$Url, [int]$TimeoutSec = 10)
                $i = $script:HealthIndex
                $script:HealthIndex = $i + 1
                $script:HealthAsks = $script:HealthAsks + 1
                $modes = @($run.Cycle.Health)
                $mode = [string]$modes[[Math]::Min($i, $modes.Count - 1)]
                switch ($mode) {
                    'relay-nominal'    { return @{ Answers = $true; Role = 'relay-nominal'; Detail = 'HTTP 200' } }
                    'relay-autonomous' { return @{ Answers = $true; Role = 'relay-autonomous'; Detail = 'HTTP 200' } }
                    'hub'              { return @{ Answers = $true; Role = 'hub'; Detail = 'HTTP 200' } }
                    'norole'           { return @{ Answers = $true; Role = ''; Detail = 'HTTP 200, no role in the body' } }
                    default            { return @{ Answers = $false; Role = ''; Detail = 'error: refused' } }
                }
            }
            function Invoke-ClaudishDrainedRestart {
                param($Reason, $Container, $Url, $MaxWait)
                $script:RestartCalls = $script:RestartCalls + 1
                $script:RestartReasons += $Reason
                $script:DrainDeferral = $null
                $script:DrainCutClients = $null
                $script:DrainPerformed = $false
                $script:DrainOutcome = $null
                $d = [string]$run.Drain
                if ($d -eq 'performed' -or $d -eq 'performed:unknown-cut') {
                    # A hang-path drain that restarts without a /health signal
                    # counts nothing: the cut stays unknown.
                    $script:DrainPerformed = $true
                    $script:DrainOutcome = 'success: docker restart returned'
                    if ($d -eq 'performed') { $script:DrainCutClients = 4 }
                } elseif ($d -eq 'deferred') {
                    $script:DrainDeferral = [pscustomobject]@{ NoSignal = $true; Streams = 0; Pending = 0; Quietest = $null; Cap = 0; Waited = 0 }
                } elseif ($d -eq 'failed:none') {
                    # No terminal line at all.
                } else {
                    $script:DrainOutcome = $d.Substring(7)
                }
            }
            function Write-DiagLine { param($Tag) $script:DiagTags += $Tag }
            function Invoke-LoopbackWedgeWatch { param($ServingHealthy) }
            function Invoke-RelaunchPreflightWatch { }
            # What the main script computed before Step 4.
            $ProxyUrl = 'http://127.0.0.1:3000'
            $ContainerName = 'claudish-proxy'
            $StreamTimeoutSec = 90
            $DrainMaxWaitHangSec = 120
            $uptimeHours = 13.8
            $script:RestartCalls = 0
            $script:RestartReasons = @()
            $script:DiagTags = @()
            $script:ProbeBudgets = @()
            $script:HealthAsks = 0
            $script:Exits = @()
            foreach ($cycle in $Cycles) {
                $run.Cycle = $cycle
                $script:ProbeIndex = 0
                $script:HealthIndex = 0
                $script:CycleExit = $null
                $script:CycleWentOn = $false
                $null = & ([scriptblock]::Create($run.Slice))
                $script:Exits += $script:CycleExit
            }
        }

        function Get-RunLog([string]$SandboxHome) {
            return (Get-Content -LiteralPath (Join-Path $SandboxHome 'watchdog.log') -Raw) -replace "`r`n", "`n"
        }

        function Get-LogCount([string]$Log, [string]$Pattern) {
            return @($Log -split "`n" | Where-Object { $_ -match $Pattern }).Count
        }

        function Get-RunRecords([string]$SandboxHome) {
            $journal = Join-Path $SandboxHome $script:JournalName
            if (-not (Test-Path -LiteralPath $journal -PathType Leaf)) { return @() }
            foreach ($line in Get-Content -LiteralPath $journal -Encoding UTF8) {
                if ($line.Length -gt 0) { , @($line.Split("`t")) }
            }
        }

        function Get-RunState([string]$SandboxHome) {
            return (Get-Content -LiteralPath (Join-Path $SandboxHome 'watchdog-state.json') -Raw) | ConvertFrom-Json
        }

        function Expand-Verdicts([object[]]$Cycles) {
            # Every verdict of a corpus as ONE cycle's probe -- the post-restart
            # ones included: the classification must hold for each of them,
            # whatever tick it landed on. The first line of the issue's DoD is
            # read that way ("14 verdicts to 0 restart").
            $out = @()
            foreach ($cycle in $Cycles) {
                foreach ($verdict in $cycle.Verdicts) { $out += (New-Cycle @($verdict)) }
            }
            return $out
        }

        # The 08/12/2026 log of po-2023, from the issue's table (UTC), cycle by
        # cycle as it unfolded: a probe unanswered on a relay-nominal seat
        # reads HANG; the second verdict of a cycle is the 60 s check that
        # followed its restart. A healthy cycle sits between two "1/2" signals
        # by necessity (the second could not read 1/2 otherwise) and is not in
        # the table: rows 4-5 and 11-12 are consecutive.
        $script:LogPo2023 = @(
            (New-Cycle @($script:T))                                   #  1. 07:25:08 HANG SIGNAL 1/2
            (New-Cycle @($script:OK))
            (New-Cycle @($script:T))                                   #  2. 11:55:06 HANG SIGNAL 1/2
            (New-Cycle @($script:OK))
            (New-Cycle @($script:T))                                   #  3. 12:40:05 HANG SIGNAL 1/2
            (New-Cycle @($script:OK))
            (New-Cycle @($script:T))                                   #  4. 13:10:05 HANG SIGNAL 1/2
            (New-Cycle @($script:T, $script:T60))                      #  5. 13:25:07 CONFIRMED -> restart #1; 13:28:05 unanswered at 60 s
            (New-Cycle @($script:OK))
            (New-Cycle @($script:T))                                   #  7. 14:25:05 HANG SIGNAL 1/2
            (New-Cycle @($script:T, $script:T60))                      #  8. 14:40:08 CONFIRMED -> restart #2; 14:43:03
            (New-Cycle @($script:OK))
            (New-Cycle @($script:T))                                   # 10. 14:55:06 HANG SIGNAL 1/2
            (New-Cycle @($script:OK)), (New-Cycle @($script:OK)), (New-Cycle @($script:OK)), (New-Cycle @($script:OK))
            (New-Cycle @($script:T))                                   # 11. 16:10:06 HANG SIGNAL 1/2 (the hub answered at 268 s)
            (New-Cycle @($script:T, $script:T60))                      # 12. 16:25:07 CONFIRMED -> restart #3; 16:28:00
            (New-Cycle @($script:OK))
            (New-Cycle @($script:T))                                   # 14. 17:10:08 HANG SIGNAL 1/2
        )
        $script:VerdictsPo2023 = @(Expand-Verdicts $script:LogPo2023)

        # The 08/12/2026 log of po-2026: 2 signals, 2 confirmations, 2 hang
        # restarts, 2 CRITICAL between 16:05:35Z and 16:23:32Z. The counts are
        # that seat's; the healthy cycles between them are the ones the 1/2
        # labels imply (this lane did not read that seat's ticks).
        $script:LogPo2026 = @(
            (New-Cycle @($script:T))                     # HANG SIGNAL 1/2
            (New-Cycle @($script:T, $script:T60))        # CONFIRMED -> restart #1; unanswered at 60 s
            (New-Cycle @($script:OK))
            (New-Cycle @($script:T))                     # HANG SIGNAL 1/2
            (New-Cycle @($script:T, $script:T60))        # CONFIRMED -> restart #2; unanswered at 60 s
            (New-Cycle @($script:OK))
        )
        $script:VerdictsPo2026 = @(Expand-Verdicts $script:LogPo2026)
    }

    BeforeEach {
        $script:RunHome = Join-Path $TestDrive ([guid]::NewGuid().ToString('n'))
        New-Item -ItemType Directory -Path $script:RunHome -Force | Out-Null
    }

    Context 'the corpora of 08/12/2026: a probe unanswered on a relay-nominal seat' {
        It 'po-2023, the log cycle by cycle: 0 restart, no hang counted, no CRITICAL' {
            $null = Invoke-Cycles -SandboxHome $script:RunHome -Cycles $script:LogPo2023
            $log = Get-RunLog $script:RunHome

            $script:RestartCalls | Should -Be 0
            # 11 probes, 11 verdicts: the three 60 s checks never happen, no restart preceding them.
            (Get-LogCount $log 'UPSTREAM-SLOW \(uptime=') | Should -Be 11
            (Get-LogCount $log 'HANG SIGNAL') | Should -Be 0
            (Get-LogCount $log 'HANG CONFIRMED') | Should -Be 0
            (Get-LogCount $log 'CRITICAL') | Should -Be 0
            (Get-LogCount $log 'RECOVERED') | Should -Be 0
            # 21 probes, every one at the main budget: no 60 s check, so no restart.
            $script:ProbeBudgets.Count | Should -Be 21
            (@($script:ProbeBudgets | Where-Object { $_ -ne 90 })).Count | Should -Be 0
            (@($script:Exits | Where-Object { $_ -ne 0 })).Count | Should -Be 0
            # #1321 (b): the journal opens an episode when the streak leaves
            # zero and closes it on the first cycle that finds it over - 8
            # starts and 7 ends over this log, never one record per tick.
            $recs = @(Get-RunRecords $script:RunHome)
            $recs.Count | Should -Be 15
            (@($recs | Where-Object { $_[1] -eq 'upstream-slow' })).Count | Should -Be 8
            (@($recs | Where-Object { $_[1] -eq 'upstream-answered' })).Count | Should -Be 7
            $state = Get-RunState $script:RunHome
            $state.consecutiveHangs | Should -Be 0
            $state.consecutiveUpstreamSlow | Should -Be 1
        }

        It 'po-2023, the 14 verdicts of the issue each as a cycle probe (the first line of the DoD): 14 UPSTREAM-SLOW, 0 restart' {
            $script:VerdictsPo2023.Count | Should -Be 24
            $null = Invoke-Cycles -SandboxHome $script:RunHome -Cycles $script:VerdictsPo2023
            $log = Get-RunLog $script:RunHome
            $records = @(Get-RunRecords $script:RunHome)

            $script:RestartCalls | Should -Be 0
            (Get-LogCount $log 'UPSTREAM-SLOW \(uptime=') | Should -Be 14
            (Get-LogCount $log 'HANG SIGNAL') | Should -Be 0
            (Get-LogCount $log 'HANG CONFIRMED') | Should -Be 0
            (Get-LogCount $log 'CRITICAL') | Should -Be 0
            (@($script:Exits | Where-Object { $_ -ne 0 })).Count | Should -Be 0
            # One start record per episode and one end record per episode
            # closed (#1321 (b)): 8 of one and 7 of the other over this corpus
            # (it ends on a T, which opens one), never 14 ticks.
            $records.Count | Should -Be 15
            (@($records | Where-Object { $_[1] -eq 'upstream-slow' })).Count | Should -Be 8
            (@($records | Where-Object { $_[1] -eq 'upstream-answered' })).Count | Should -Be 7
            (@($records | Where-Object { $_[1] -eq 'upstream-slow' -and $_[3] -notmatch '^streak=\d+; health=HTTP 200 role=relay-nominal$' })).Count | Should -Be 0
            (@($records | Where-Object { $_[1] -eq 'upstream-answered' -and $_[3] -notmatch '^streak=\d+; verdict=ok$' })).Count | Should -Be 0
            $state = Get-RunState $script:RunHome
            $state.consecutiveHangs | Should -Be 0
        }

        It 'po-2026, the 6 verdicts each as a cycle probe: 6 UPSTREAM-SLOW, 0 restart' {
            $null = Invoke-Cycles -SandboxHome $script:RunHome -Cycles $script:VerdictsPo2026
            $log = Get-RunLog $script:RunHome

            $script:RestartCalls | Should -Be 0
            (Get-LogCount $log 'UPSTREAM-SLOW \(uptime=') | Should -Be 6
            (Get-LogCount $log 'HANG') | Should -Be 0
            (Get-LogCount $log 'CRITICAL') | Should -Be 0
        }

        It 'control: on the pre-#1591 flow, rebuilt from the current script, the log of po-2023 gives the 8 signals, 3 confirmations, 3 restarts and 3 CRITICAL the issue measured' {
            # This one asserts the DEFECT, on the mutant: the same log, the
            # same run, two sources. Should it ever fail, the pins above have
            # stopped discriminating -- or the rebuilt flow is no longer the
            # flow of 08/12 (Get-PreFixSlice throws before that can be silent).
            $null = Invoke-Cycles -SandboxHome $script:RunHome -Slice $script:PreFixSlice -Cycles $script:LogPo2023
            $log = Get-RunLog $script:RunHome

            (Get-LogCount $log 'HANG SIGNAL 1/2') | Should -Be 8
            (Get-LogCount $log 'HANG CONFIRMED 2/2') | Should -Be 3
            $script:RestartCalls | Should -Be 3
            (Get-LogCount $log 'CRITICAL: Still broken after restart') | Should -Be 3
            (@($script:Exits | Where-Object { $_ -eq 1 })).Count | Should -Be 3
            ($script:ProbeBudgets -join ',') | Should -Be '90,90,90,90,90,90,90,90,60,90,90,90,60,90,90,90,90,90,90,90,90,60,90,90'
            (Get-LogCount $log 'UPSTREAM-SLOW') | Should -Be 0
            # The rebuilt flow keeps the journal of the gesture: three restarts, three records, and no slow verdict among them.
            $records = @(Get-RunRecords $script:RunHome)
            $records.Count | Should -Be 3
            (@($records | Where-Object { $_[1] -ne 'hang-restarted' })).Count | Should -Be 0
        }

        It 'control: on the pre-#1591 flow, the 14 verdicts each as a cycle probe restart 3 times and print CRITICAL 3 times' {
            $null = Invoke-Cycles -SandboxHome $script:RunHome -Slice $script:PreFixSlice -Cycles $script:VerdictsPo2023
            $log = Get-RunLog $script:RunHome

            $script:RestartCalls | Should -Be 3
            (Get-LogCount $log 'CRITICAL: Still broken after restart') | Should -Be 3
            (@($script:Exits | Where-Object { $_ -eq 1 })).Count | Should -Be 3
            (Get-LogCount $log 'UPSTREAM-SLOW') | Should -Be 0
        }

        It 'control: on the pre-#1591 flow, the log of po-2026 restarts twice and prints CRITICAL twice' {
            $null = Invoke-Cycles -SandboxHome $script:RunHome -Slice $script:PreFixSlice -Cycles $script:LogPo2026
            $log = Get-RunLog $script:RunHome

            (Get-LogCount $log 'HANG SIGNAL 1/2') | Should -Be 2
            (Get-LogCount $log 'HANG CONFIRMED 2/2') | Should -Be 2
            $script:RestartCalls | Should -Be 2
            (Get-LogCount $log 'CRITICAL: Still broken after restart') | Should -Be 2
            (@($script:Exits | Where-Object { $_ -eq 1 })).Count | Should -Be 2
        }
    }

    Context 'a real stall keeps the hang path it had (the third line of the DoD)' {
        It '/health not answering: signal, confirmation, restart - and CRITICAL with exit 1 while it still does not answer' {
            $null = Invoke-Cycles -SandboxHome $script:RunHome -Cycles @(
                (New-Cycle @($script:T) 'none'),
                (New-Cycle @($script:T, $script:T60) 'none')
            )
            $log = Get-RunLog $script:RunHome

            (Get-LogCount $log 'HANG SIGNAL 1/2') | Should -Be 1
            (Get-LogCount $log 'HANG CONFIRMED 2/2') | Should -Be 1
            $script:RestartCalls | Should -Be 1
            ($script:RestartReasons -join ',') | Should -Be 'confirmed hang'
            (Get-LogCount $log 'CRITICAL: Still broken after restart') | Should -Be 1
            ($script:DiagTags -join ',') | Should -Be 'hang-signal,hang-confirmed,post-restart-fail'
            ($script:Exits -join ',') | Should -Be '0,1'
            (Get-LogCount $log 'UPSTREAM-SLOW') | Should -Be 0
        }

        It 'a HUB seat keeps the hang rule: its pipeline is local' {
            $null = Invoke-Cycles -SandboxHome $script:RunHome -Cycles @(
                (New-Cycle @($script:T, $script:OK) 'hub'),
                (New-Cycle @($script:T, $script:OK) 'hub')
            )
            $log = Get-RunLog $script:RunHome

            (Get-LogCount $log 'HANG CONFIRMED 2/2') | Should -Be 1
            $script:RestartCalls | Should -Be 1
            (Get-LogCount $log 'UPSTREAM-SLOW') | Should -Be 0
        }

        It 'a relay in AUTONOMOUS keeps the hang rule: it is serving locally' {
            $null = Invoke-Cycles -SandboxHome $script:RunHome -Cycles @(
                (New-Cycle @($script:T, $script:OK) 'relay-autonomous'),
                (New-Cycle @($script:T, $script:OK) 'relay-autonomous')
            )
            $log = Get-RunLog $script:RunHome

            $script:RestartCalls | Should -Be 1
            (Get-LogCount $log 'UPSTREAM-SLOW') | Should -Be 0
        }

        It 'a /health that answers without a role keeps the hang rule' {
            $null = Invoke-Cycles -SandboxHome $script:RunHome -Cycles @(
                (New-Cycle @($script:T, $script:OK) 'norole'),
                (New-Cycle @($script:T, $script:OK) 'norole')
            )
            $log = Get-RunLog $script:RunHome

            $script:RestartCalls | Should -Be 1
            (Get-LogCount $log 'UPSTREAM-SLOW') | Should -Be 0
        }

        It 'a hang that is not a timeout is not the class: an incomplete stream on a relay-nominal seat still confirms and restarts, and /health is never asked' {
            $null = Invoke-Cycles -SandboxHome $script:RunHome -Cycles @(
                (New-Cycle @($script:Incomplete, $script:OK)),
                (New-Cycle @($script:Incomplete, $script:OK))
            )
            $log = Get-RunLog $script:RunHome

            (Get-LogCount $log 'HANG SIGNAL 1/2') | Should -Be 1
            $script:RestartCalls | Should -Be 1
            (Get-LogCount $log 'UPSTREAM-SLOW') | Should -Be 0
            $script:HealthAsks | Should -Be 0
        }

        It 'an unmarked 5xx is not the class either' {
            $null = Invoke-Cycles -SandboxHome $script:RunHome -Cycles @(
                (New-Cycle @($script:Http502, $script:OK)),
                (New-Cycle @($script:Http502, $script:OK))
            )
            $log = Get-RunLog $script:RunHome

            $script:RestartCalls | Should -Be 1
            (Get-LogCount $log 'UPSTREAM-SLOW') | Should -Be 0
            $script:HealthAsks | Should -Be 0
        }

        It 'consecutive means consecutive: a slow verdict cancels a pending hang signal' {
            $null = Invoke-Cycles -SandboxHome $script:RunHome -Cycles @(
                (New-Cycle @($script:Incomplete)),   # HANG SIGNAL 1/2
                (New-Cycle @($script:T)),            # UPSTREAM-SLOW: not a confirmation of the signal before it
                (New-Cycle @($script:T))             # UPSTREAM-SLOW again: two non-consecutive signals never confirm
            )
            $log = Get-RunLog $script:RunHome

            $script:RestartCalls | Should -Be 0
            (Get-LogCount $log 'HANG SIGNAL 1/2') | Should -Be 1
            (Get-LogCount $log 'HANG CONFIRMED') | Should -Be 0
            (Get-LogCount $log 'UPSTREAM-SLOW \(uptime=') | Should -Be 2
            (Get-RunState $script:RunHome).consecutiveHangs | Should -Be 0
        }
    }

    Context 'the same classification after a restart (the second line of the DoD)' {
        It 'a post-restart probe unanswered on a relay-nominal seat whose /health answers: UPSTREAM-SLOW, no CRITICAL, no exit 1' {
            # The stall was real when it was confirmed (/health was not
            # answering), the restart happened, and the hub is now slow.
            $null = Invoke-Cycles -SandboxHome $script:RunHome -Cycles @(
                (New-Cycle @($script:T) @('none', 'relay-nominal')),
                (New-Cycle @($script:T, $script:T60) @('none', 'relay-nominal'))
            )
            $log = Get-RunLog $script:RunHome

            $script:RestartCalls | Should -Be 1
            ($script:ProbeBudgets -join ',') | Should -Be '90,90,60'
            (Get-LogCount $log 'UPSTREAM-SLOW after restart: probe unanswered after 60s') | Should -Be 1
            (Get-LogCount $log 'CRITICAL') | Should -Be 0
            ($script:DiagTags -join ',') | Should -Be 'hang-signal,hang-confirmed'
            $script:Exits.Count | Should -Be 2
            (@($script:Exits | Where-Object { $_ -eq 1 })).Count | Should -Be 0
            $records = @(Get-RunRecords $script:RunHome)
            $records.Count | Should -Be 2
            $records[0][1] | Should -Be 'hang-restarted'
            $records[1][1] | Should -Be 'upstream-slow'
            $records[1][2] | Should -Be 'uptime_h=0'
            $records[1][3] | Should -Be 'after=hang-restart; health=HTTP 200 role=relay-nominal'
        }

        It 'control: /health still not answering after the restart is still CRITICAL, with exit 1' {
            $null = Invoke-Cycles -SandboxHome $script:RunHome -Cycles @(
                (New-Cycle @($script:T) 'none'),
                (New-Cycle @($script:T, $script:T60) 'none')
            )
            $log = Get-RunLog $script:RunHome

            (Get-LogCount $log 'CRITICAL: Still broken after restart') | Should -Be 1
            ($script:DiagTags -join ',') | Should -Be 'hang-signal,hang-confirmed,post-restart-fail'
            ($script:Exits -join ',') | Should -Be '0,1'
        }

        It 'control: on the pre-#1591 flow, the same two cycles print CRITICAL and exit 1' {
            $null = Invoke-Cycles -SandboxHome $script:RunHome -Slice $script:PreFixSlice -Cycles @(
                (New-Cycle @($script:T) @('none', 'relay-nominal')),
                (New-Cycle @($script:T, $script:T60) @('none', 'relay-nominal'))
            )
            $log = Get-RunLog $script:RunHome

            (Get-LogCount $log 'CRITICAL: Still broken after restart') | Should -Be 1
            ($script:Exits -join ',') | Should -Be '0,1'
        }

        It 'a healthy probe after the restart is still RECOVERED' {
            $null = Invoke-Cycles -SandboxHome $script:RunHome -Cycles @(
                (New-Cycle @($script:T) 'none'),
                (New-Cycle @($script:T, $script:OK) @('none', 'relay-nominal'))
            )
            $log = Get-RunLog $script:RunHome

            (Get-LogCount $log 'RECOVERED: stream OK') | Should -Be 1
            (Get-LogCount $log 'UPSTREAM-SLOW') | Should -Be 0
            $script:Exits.Count | Should -Be 2
            (@($script:Exits | Where-Object { $_ -eq 1 })).Count | Should -Be 0
        }
    }

    Context 'the streak: a reading for the log and the journal, never a threshold' {
        It 'it counts the consecutive slow cycles and is written in the log line and the journal record' {
            $null = Invoke-Cycles -SandboxHome $script:RunHome -Cycles @(
                (New-Cycle @($script:T)), (New-Cycle @($script:T)), (New-Cycle @($script:T))
            )
            $log = Get-RunLog $script:RunHome
            $records = @(Get-RunRecords $script:RunHome)

            (Get-LogCount $log 'UPSTREAM-SLOW .*streak 1\)$') | Should -Be 1
            (Get-LogCount $log 'UPSTREAM-SLOW .*streak 2\)$') | Should -Be 1
            (Get-LogCount $log 'UPSTREAM-SLOW .*streak 3\)$') | Should -Be 1
            # #1321 (b): the log ticks every cycle, the journal opens once.
            $records.Count | Should -Be 1
            $records[0][1] | Should -Be 'upstream-slow'
            $records[0][3] | Should -Be 'streak=1; health=HTTP 200 role=relay-nominal'
            $records[0][2] | Should -Be 'uptime_h=13.8'
            $records[0][4] | Should -Be 'reason=probe unanswered after 90s on a relay-nominal seat'
        }

        It 'a healthy cycle ends it' {
            $null = Invoke-Cycles -SandboxHome $script:RunHome -Cycles @(
                (New-Cycle @($script:T)), (New-Cycle @($script:T)), (New-Cycle @($script:OK)), (New-Cycle @($script:T))
            )
            $log = Get-RunLog $script:RunHome

            (Get-LogCount $log 'UPSTREAM-SLOW .*streak 2\)$') | Should -Be 1
            (Get-LogCount $log 'UPSTREAM-SLOW .*streak 1\)$') | Should -Be 2
            (Get-RunState $script:RunHome).consecutiveUpstreamSlow | Should -Be 1
            # #1321 (b): start, close, start again - the healthy cycle in the
            # middle closes the episode with its final streak.
            $records = @(Get-RunRecords $script:RunHome)
            $records.Count | Should -Be 3
            $records[0][1] | Should -Be 'upstream-slow'
            $records[1][1] | Should -Be 'upstream-answered'
            $records[1][3] | Should -Be 'streak=2; verdict=ok'
            $records[2][1] | Should -Be 'upstream-slow'
            $records[2][3] | Should -Be 'streak=1; health=HTTP 200 role=relay-nominal'
        }

        It 'a degraded or hang-signal cycle closes the episode too, with its own verdict' {
            # A real failure with the wrong remedy (not a timeout, not a hang):
            # the DEGRADED branch is the second way an episode can end.
            $degraded = @{ Ok = $false; Hang = $false; Detail = 'HTTP error 429' }
            $null = Invoke-Cycles -SandboxHome $script:RunHome -Cycles @(
                (New-Cycle @($script:T)), (New-Cycle @($script:T)), (New-Cycle @($degraded)),
                (New-Cycle @($script:T)), (New-Cycle @($script:Incomplete))
            )
            $log = Get-RunLog $script:RunHome
            $records = @(Get-RunRecords $script:RunHome)

            (Get-LogCount $log 'DEGRADED') | Should -Be 1
            (Get-LogCount $log 'HANG SIGNAL 1/2') | Should -Be 1
            $records.Count | Should -Be 4
            $records[1][1] | Should -Be 'upstream-answered'
            $records[1][3] | Should -Be 'streak=2; verdict=degraded'
            $records[3][1] | Should -Be 'upstream-answered'
            $records[3][3] | Should -Be 'streak=1; verdict=hang-signal'
        }

        It 'a blind cycle closes the episode too, before the blind record, and only once (#1637)' {
            $blind = @{ Ok = $false; Hang = $false; Blind = $true; KeyTried = 'D:\sandbox\.env'
                Detail = 'PROBE BLIND: no CLAUDISH_PROXY_KEY in D:\sandbox\.env' }
            $null = Invoke-Cycles -SandboxHome $script:RunHome -Cycles @(
                (New-Cycle @($script:T)), (New-Cycle @($script:T)), (New-Cycle @($blind)), (New-Cycle @($blind))
            )
            $records = @(Get-RunRecords $script:RunHome)

            $records.Count | Should -Be 3
            $records[0][1] | Should -Be 'upstream-slow'
            $records[1][1] | Should -Be 'upstream-answered'
            $records[1][3] | Should -Be 'streak=2; verdict=probe-blind'
            $records[2][1] | Should -Be 'probe-blind'
            (Get-RunState $script:RunHome).consecutiveUpstreamSlow | Should -Be 0
            $script:RestartCalls | Should -Be 0
        }

        It 'a seat that was never slow journals nothing about slowness' {
            $null = Invoke-Cycles -SandboxHome $script:RunHome -Cycles @(
                (New-Cycle @($script:OK)), (New-Cycle @($script:OK)), (New-Cycle @($script:OK))
            )
            $log = Get-RunLog $script:RunHome

            (Get-LogCount $log 'OK \(uptime=') | Should -Be 3
            (@(Get-RunRecords $script:RunHome)).Count | Should -Be 0
        }

        It 'a long streak restarts nothing, however long: 24 cycles (six hours) leave the container alone' {
            $cycles = @()
            foreach ($i in 1..24) { $cycles += (New-Cycle @($script:T)) }
            $null = Invoke-Cycles -SandboxHome $script:RunHome -Cycles $cycles
            $log = Get-RunLog $script:RunHome

            $script:RestartCalls | Should -Be 0
            (Get-LogCount $log 'UPSTREAM-SLOW .*streak 24\)$') | Should -Be 1
            (@(Get-RunRecords $script:RunHome)).Count | Should -Be 1
        }

        It 'the slow counter never erases the others, and they never erase it' {
            . $script:WatchdogPath -ClaudishHome $script:RunHome
            if ($ClaudishHome -ne $script:RunHome) { throw 'refused: outside the sandbox' }
            Set-State -ConsecutiveWedge 3
            Set-State -ConsecutiveUpstreamSlow 5
            Set-State -ConsecutiveHangs 0
            $state = Get-RunState $script:RunHome

            $state.consecutiveUpstreamSlow | Should -Be 5
            $state.consecutiveWedge | Should -Be 3
            $state.consecutiveHangs | Should -Be 0
            Set-State -ConsecutiveUpstreamSlow 0
            (Get-RunState $script:RunHome).consecutiveWedge | Should -Be 3
        }
    }

    Context 'the journal: the hang path leaves a record the cycle relays (#1321 journal, (c) of the issue)' {
        It 'a restart that happened: hang-restarted, with what the drain cut, and the confirming verdict as its reason' {
            $null = Invoke-Cycles -SandboxHome $script:RunHome -Cycles @(
                (New-Cycle @($script:Incomplete, $script:OK)),
                (New-Cycle @($script:Incomplete, $script:OK))
            )
            $records = @(Get-RunRecords $script:RunHome)

            $records.Count | Should -Be 1
            $records[0].Count | Should -Be 5
            $records[0][0] | Should -Match '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$'
            $records[0][1] | Should -Be 'hang-restarted'
            $records[0][2] | Should -Be 'uptime_h=13.8'
            $records[0][3] | Should -Be 'clients_cut=4'
            $records[0][4] | Should -Be 'reason=confirmed hang: stream incomplete (240 bytes, no message_stop)'
        }

        It 'a cut the drain could not count is written as unknown, never as zero' {
            $null = Invoke-Cycles -SandboxHome $script:RunHome -Drain 'performed:unknown-cut' -Cycles @(
                (New-Cycle @($script:Incomplete, $script:OK)),
                (New-Cycle @($script:Incomplete, $script:OK))
            )
            $records = @(Get-RunRecords $script:RunHome)

            $records[0][1] | Should -Be 'hang-restarted'
            $records[0][3] | Should -Be 'clients_cut=unknown (no /health signal)'
        }

        It 'a restart the CLI refused: hang-failed with the drain terminal line as the cause - never hang-restarted' {
            $null = Invoke-Cycles -SandboxHome $script:RunHome -Drain 'failed:failed: docker restart exit 1' -Cycles @(
                (New-Cycle @($script:Incomplete, $script:OK)),
                (New-Cycle @($script:Incomplete, $script:OK))
            )
            $records = @(Get-RunRecords $script:RunHome)

            $records.Count | Should -Be 1
            $records[0][1] | Should -Be 'hang-failed'
            $records[0][3] | Should -Be 'failed: docker restart exit 1'
            (@($records | Where-Object { $_[1] -eq 'hang-restarted' })).Count | Should -Be 0
        }

        It 'no terminal line at all: the record says so instead of inventing a cause' {
            $null = Invoke-Cycles -SandboxHome $script:RunHome -Drain 'failed:none' -Cycles @(
                (New-Cycle @($script:Incomplete, $script:OK)),
                (New-Cycle @($script:Incomplete, $script:OK))
            )
            $records = @(Get-RunRecords $script:RunHome)

            $records[0][1] | Should -Be 'hang-failed'
            $records[0][3] | Should -Be 'no OUTCOME line from the drain'
        }

        It 'a deferral is hang-deferred: nothing was restarted, and nothing says otherwise' {
            $null = Invoke-Cycles -SandboxHome $script:RunHome -Drain 'deferred' -Cycles @(
                (New-Cycle @($script:Incomplete, $script:OK)),
                (New-Cycle @($script:Incomplete, $script:OK))
            )
            $records = @(Get-RunRecords $script:RunHome)

            $records[0][1] | Should -Be 'hang-deferred'
            $records[0][3] | Should -Be 'deferred: no /health signal; waited_s=0'
        }

        It 'a cause carrying a tab or a newline is flattened: the record keeps its five fields' {
            $null = Invoke-Cycles -SandboxHome $script:RunHome -Drain ("failed:failed: a`tb" + "`n" + 'c') -Cycles @(
                (New-Cycle @($script:Incomplete, $script:OK)),
                (New-Cycle @($script:Incomplete, $script:OK))
            )
            $records = @(Get-RunRecords $script:RunHome)

            $records.Count | Should -Be 1
            $records[0].Count | Should -Be 5
            $records[0][3] | Should -Be 'failed: a b c'
        }

        It 'a write failure never stops the cycle: one named line, and the verdicts are the same' {
            # A directory where the journal should be: every append fails.
            New-Item -ItemType Directory -Path (Join-Path $script:RunHome $script:JournalName) -Force | Out-Null
            $null = Invoke-Cycles -SandboxHome $script:RunHome -Cycles @(
                (New-Cycle @($script:Incomplete, $script:OK)),
                (New-Cycle @($script:Incomplete, $script:OK))
            )
            $log = Get-RunLog $script:RunHome

            $script:RestartCalls | Should -Be 1
            (Get-LogCount $log 'RECOVERED: stream OK') | Should -Be 1
            (Get-LogCount $log 'HANG-JOURNAL: write failed \([A-Za-z.]+\)') | Should -Be 1
            (@($log -split "`n" | Where-Object { $_ -match 'JOURNAL' })).Count | Should -Be 1
            $script:Exits.Count | Should -Be 2
        }

        It 'a slow verdict whose journal cannot be written is still UPSTREAM-SLOW and still exits 0' {
            New-Item -ItemType Directory -Path (Join-Path $script:RunHome $script:JournalName) -Force | Out-Null
            $null = Invoke-Cycles -SandboxHome $script:RunHome -Cycles @((New-Cycle @($script:T)))
            $log = Get-RunLog $script:RunHome

            (Get-LogCount $log 'UPSTREAM-SLOW \(uptime=') | Should -Be 1
            (Get-LogCount $log 'HANG-JOURNAL: write failed \([A-Za-z.]+\)') | Should -Be 1
            $script:RestartCalls | Should -Be 0
            ($script:Exits -join ',') | Should -Be '0'
        }

        It 'the uptime of a hang record is written in the invariant culture, whatever the seat culture' {
            $culture = [System.Threading.Thread]::CurrentThread.CurrentCulture
            try {
                [System.Threading.Thread]::CurrentThread.CurrentCulture = [System.Globalization.CultureInfo]::GetCultureInfo('fr-FR')
                $null = Invoke-Cycles -SandboxHome $script:RunHome -Cycles @(
                    (New-Cycle @($script:Incomplete, $script:OK)),
                    (New-Cycle @($script:Incomplete, $script:OK))
                )
            } finally {
                [System.Threading.Thread]::CurrentThread.CurrentCulture = $culture
            }
            $records = @(Get-RunRecords $script:RunHome)

            $records[0][2] | Should -Be 'uptime_h=13.8'
        }

        It 'the elective outcomes are written by the elective writer alone, and the hang outcomes by theirs' {
            . $script:WatchdogPath -ClaudishHome $script:RunHome
            $journal = Join-Path $script:RunHome $script:JournalName

            { Write-ProactiveJournal -Outcome 'hang-restarted' -Reason 'x' -UptimeHours 1 } | Should -Throw
            { Write-HangJournal -Outcome 'performed' -Reason 'x' -UptimeHours 1 } | Should -Throw
            Test-Path -LiteralPath $journal | Should -BeFalse
            Write-HangJournal -Outcome 'hang-failed' -Reason 'x' -UptimeHours 1 -Detail 'failed: y'
            Write-ProactiveJournal -Outcome 'performed' -Reason 'x' -UptimeHours 1 -Detail 'clients_cut=0'
            $records = @(Get-RunRecords $script:RunHome)

            $records.Count | Should -Be 2
            $records[0][1] | Should -Be 'hang-failed'
            $records[1][1] | Should -Be 'performed'
        }

        It 'an elective write failure still says PROACTIVE-JOURNAL, and nothing else (#1321, unchanged)' {
            New-Item -ItemType Directory -Path (Join-Path $script:RunHome $script:JournalName) -Force | Out-Null
            . $script:WatchdogPath -ClaudishHome $script:RunHome
            { Write-ProactiveJournal -Outcome 'performed' -Reason 'x' -UptimeHours 1 -Detail 'clients_cut=0' } | Should -Not -Throw

            $log = Get-RunLog $script:RunHome
            (Get-LogCount $log 'PROACTIVE-JOURNAL: write failed \([A-Za-z.]+\)') | Should -Be 1
            (Get-LogCount $log 'HANG-JOURNAL') | Should -Be 0
        }
    }

    Context 'source order and call sites' {
        It 'the classification is asked BEFORE the hang is counted: after the DEGRADED branch, before the first HANG SIGNAL' {
            $src = Read-WatchdogSource $script:WatchdogPath
            $degraded = $src.IndexOf('Write-Log "DEGRADED (uptime=')
            $classify = $src.IndexOf('$slow = Test-UpstreamSlow -Result $result -Url $ProxyUrl -BudgetSec $StreamTimeoutSec')
            $count = $src.IndexOf('$consecutive = $consecutive + 1')
            $degraded | Should -BeGreaterThan 0
            $classify | Should -BeGreaterThan $degraded
            $count | Should -BeGreaterThan $classify
        }

        It 'the post-restart classification is asked BEFORE the CRITICAL line' {
            $src = Read-WatchdogSource $script:WatchdogPath
            $classify = $src.IndexOf('$slow2 = Test-UpstreamSlow -Result $result2 -Url $ProxyUrl -BudgetSec 60')
            $critical = $src.IndexOf('Write-Log "CRITICAL: Still broken after restart')
            $classify | Should -BeGreaterThan 0
            $critical | Should -BeGreaterThan $classify
        }

        It 'the hang gesture is journaled BEFORE the probe that follows it' {
            $src = Read-WatchdogSource $script:WatchdogPath
            $restart = $src.IndexOf('Invoke-ClaudishDrainedRestart -Reason "confirmed hang"')
            $journaled = $src.IndexOf('Write-HangJournal -Outcome "hang-restarted"')
            $probe = $src.IndexOf('$result2 = Test-ProxyWithTools -Url $ProxyUrl -TimeoutSec 60')
            $restart | Should -BeGreaterThan 0
            $journaled | Should -BeGreaterThan $restart
            $probe | Should -BeGreaterThan $journaled
        }

        It 'the elective branch keeps its three journal calls and nothing of the hang path: Write-ProactiveJournal is called 3 times, all before Step 4' {
            # The #1321 AST guard (proactive-journal.Tests.ps1) reads any other
            # call as a finding. This is its source-level twin, so a call
            # moved past Step 4 fails here by name and not only over there.
            $src = Read-WatchdogSource $script:WatchdogPath
            $step4 = $src.IndexOf('# Step 4: Real tool-call streaming test')
            $calls = [regex]::Matches($src, 'Write-ProactiveJournal -Outcome "([a-z-]+)"')
            $calls.Count | Should -Be 3
            foreach ($call in $calls) { $call.Index | Should -BeLessThan $step4 }
            (@($calls | ForEach-Object { $_.Groups[1].Value } | Sort-Object) -join ',') | Should -Be 'deferred,failed,performed'
        }

        It 'the hang path journals its five outcomes from Step 4 alone' {
            $src = Read-WatchdogSource $script:WatchdogPath
            $step4 = $src.IndexOf('# Step 4: Real tool-call streaming test')
            $calls = [regex]::Matches($src, 'Write-HangJournal -Outcome "([a-z-]+)"')
            # #1321 (b): six literal calls - the five Step 4 sites, plus the
            # one inside Complete-UpstreamSlowEpisode, which is defined above
            # Step 4 and only ever called from it.
            $calls.Count | Should -Be 6
            $before = @($calls | Where-Object { $_.Index -lt $step4 })
            $after = @($calls | Where-Object { $_.Index -gt $step4 })
            (@($before | ForEach-Object { $_.Groups[1].Value }) -join ',') | Should -Be 'upstream-answered'
            (@($after | ForEach-Object { $_.Groups[1].Value } | Sort-Object) -join ',') | Should -Be 'hang-deferred,hang-failed,hang-restarted,upstream-slow,upstream-slow'
            (@($calls | ForEach-Object { $_.Groups[1].Value } | Sort-Object -Unique) -join ',') | Should -Be 'hang-deferred,hang-failed,hang-restarted,upstream-answered,upstream-slow'
        }

        It 'the journal is named once, in the one writer, and nothing in the watchdog reads it' {
            $src = Read-WatchdogSource $script:WatchdogPath
            ([regex]::Matches($src, 'proactive-restarts\.log')).Count | Should -Be 1
            $src | Should -Not -Match 'Get-Content[^\n]*proactive-restarts'
            $src | Should -Not -Match 'Remove-Item[^\n]*proactive-restarts'
        }

        It 'the class restarts nothing: neither function that reads the seat calls anything but a read' {
            $tokens = $null
            $errs = $null
            $ast = [System.Management.Automation.Language.Parser]::ParseFile($script:WatchdogPath, [ref]$tokens, [ref]$errs)
            foreach ($name in @('Get-ProxySeatRole', 'Test-UpstreamSlow')) {
                $fn = $ast.Find({
                    param($n)
                    $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq $name
                }, $true)
                $fn | Should -Not -BeNull -Because "$name must exist"
                foreach ($command in $fn.FindAll({ param($n) $n -is [System.Management.Automation.Language.CommandAst] }, $true)) {
                    $command.GetCommandName() | Should -BeIn @('Add-Type', 'ConvertFrom-Json', 'Get-ProxySeatRole') -Because "$name must only read, never act ($($command.Extent.Text))"
                }
            }
        }
    }
}

Describe 'relay-journal.ps1 relays the hang path records under WARN (#1591)' {
    # The helpers take the paths as PARAMETERS: a BeforeAll function does not
    # see the paths a BeforeEach of the block assigns (Pester 6 scopes).
    BeforeAll {
        $script:WatchdogPath = (Resolve-Path (Join-Path $PSScriptRoot '..\claudish-watchdog.ps1')).Path
        $script:RelayPath = (Resolve-Path (Join-Path $PSScriptRoot '..\relay-journal.ps1')).Path

        function Add-Records([string]$Journal, [string[]]$Lines) {
            $text = ''
            foreach ($line in $Lines) { $text += $line + "`n" }
            [System.IO.File]::WriteAllText($Journal, $text, (New-Object System.Text.UTF8Encoding($false)))
        }

        function Get-RelayLines([string]$Journal, [string]$Watermark) {
            return @(& $script:RelayPath -Path $Journal -WatermarkPath $Watermark -TagField *>&1 | ForEach-Object { "$_" })
        }
    }

    BeforeEach {
        $script:RJ = Join-Path $TestDrive ("rj-" + [guid]::NewGuid().ToString('n') + '.log')
        $script:RWM = Join-Path $TestDrive ("rwm-" + [guid]::NewGuid().ToString('n') + '.ts')
    }

    It 'each hang-path outcome is relayed under WARN, spelled out in the relay and not left to its default' {
        $lines = @(
            "2026-12-08T13:27:44Z`thang-restarted`tuptime_h=13.8`tclients_cut=1`treason=confirmed hang: TIMEOUT after 90s - stream hung",
            "2026-12-08T13:29:04Z`tupstream-slow`tuptime_h=0`tafter=hang-restart; health=HTTP 200 role=relay-nominal`treason=probe unanswered after 60s after a hang restart, on a relay-nominal seat",
            "2026-12-08T14:42:42Z`thang-deferred`tuptime_h=14.5`tdeferred: no /health signal; waited_s=0`treason=confirmed hang: x",
            "2026-12-08T16:27:40Z`thang-failed`tuptime_h=16.1`tfailed: docker restart exit 1`treason=confirmed hang: y"
        )
        Add-Records $script:RJ $lines
        $out = Get-RelayLines $script:RJ $script:RWM
        $records = @($out | Where-Object { $_ -match '^(INFO|WARN)' })

        $records.Count | Should -Be 4
        foreach ($i in 0..3) { $records[$i] | Should -Be ("WARN`t" + $lines[$i]) }
    }

    It 'the closing record of an upstream-slow episode is relayed under INFO (#1321 b)' {
        $lines = @(
            "2026-12-13T21:00:39Z`tupstream-slow`tuptime_h=19`tstreak=1; health=HTTP 200 role=relay-nominal`treason=probe unanswered after 90s on a relay-nominal seat",
            "2026-12-13T21:55:39Z`tupstream-answered`tuptime_h=19.9`tstreak=11; verdict=ok`treason=the probe answered again after an upstream-slow episode"
        )
        Add-Records $script:RJ $lines
        $out = Get-RelayLines $script:RJ $script:RWM
        $records = @($out | Where-Object { $_ -match '^(INFO|WARN)' })

        $records.Count | Should -Be 2
        $records[0] | Should -Be ("WARN`t" + $lines[0])
        $records[1] | Should -Be ("INFO`t" + $lines[1])
    }

    It 'an elective record keeps its tag: performed INFO, deferred and failed WARN' {
        $lines = @(
            "2026-12-02T02:15:00Z`tperformed`tuptime_h=24.3`tclients_cut=0; cap=10`treason=proactive uptime 24.3h",
            "2026-12-03T02:15:00Z`tdeferred`tuptime_h=48.1`tdeferred above cap 10; would_cut=14; waited_s=300`treason=proactive uptime 48.1h",
            "2026-12-04T02:15:00Z`tfailed`tuptime_h=48.2`tfailed: docker restart exit 1`treason=proactive uptime 48.2h"
        )
        Add-Records $script:RJ $lines
        $out = Get-RelayLines $script:RJ $script:RWM
        $records = @($out | Where-Object { $_ -match '^(INFO|WARN)' })

        $records.Count | Should -Be 3
        $records[0] | Should -Be ("INFO`t" + $lines[0])
        $records[1] | Should -Be ("WARN`t" + $lines[1])
        $records[2] | Should -Be ("WARN`t" + $lines[2])
    }

    It 'end to end: a record the real Write-HangJournal writes is relayed, and the relay leaves the journal byte-identical' {
        $home2 = Join-Path $TestDrive ("h-" + [guid]::NewGuid().ToString('n'))
        New-Item -ItemType Directory -Path $home2 -Force | Out-Null
        . $script:WatchdogPath -ClaudishHome $home2
        $journal = Join-Path $home2 'proactive-restarts.log'
        Write-HangJournal -Outcome 'upstream-slow' -Reason 'probe unanswered after 90s on a relay-nominal seat' -UptimeHours 13.8 -Detail 'streak=1; health=HTTP 200 role=relay-nominal'
        $before = [System.Convert]::ToBase64String([System.IO.File]::ReadAllBytes($journal))

        $out = Get-RelayLines $journal $script:RWM
        $records = @($out | Where-Object { $_ -match '^(INFO|WARN)' })

        $records.Count | Should -Be 1
        $records[0] | Should -Match "^WARN`t\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z`tupstream-slow`tuptime_h=13.8`tstreak=1; health=HTTP 200 role=relay-nominal`treason=probe unanswered after 90s on a relay-nominal seat$"
        [System.Convert]::ToBase64String([System.IO.File]::ReadAllBytes($journal)) | Should -Be $before
    }

    # #1637: the watchdog's own blindness reaches the dashboard as a WARN --
    # the 05/12-13/12 hub seat ran blind and only its log knew. The relay's
    # "probe-blind" arm spells the contract out; deleting it alone changes
    # nothing (the switch default is WARN, an equivalent mutant), so this pins
    # the end-to-end tag whichever arm yields it.
    # Mutation proof: map "probe-blind" to INFO in Get-RelayTag -> red.
    It 'end to end: the probe-blind record the real Write-ProbeJournal writes is relayed under WARN' {
        $home3 = Join-Path $TestDrive ("h-" + [guid]::NewGuid().ToString('n'))
        New-Item -ItemType Directory -Path $home3 -Force | Out-Null
        . $script:WatchdogPath -ClaudishHome $home3
        $journal = Join-Path $home3 'proactive-restarts.log'
        Write-ProbeJournal -Outcome 'probe-blind' -Reason 'no CLAUDISH_PROXY_KEY - the stream probe cannot authenticate, hang detection is off' -UptimeHours 2.5 -Detail 'tried=X:\a.env, X:\b.env'

        $out = Get-RelayLines $journal $script:RWM
        $records = @($out | Where-Object { $_ -match '^(INFO|WARN)' })

        $records.Count | Should -Be 1
        $records[0] | Should -Match "^WARN`t\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z`tprobe-blind`tuptime_h=2.5`ttried=X:\\a\.env, X:\\b\.env`treason=no CLAUDISH_PROXY_KEY"
    }
}

# #1637: -EnvFile names the file the probe reads its key from FIRST; the legacy
# checkout .env stays a fallback only when the two differ. Dot-sourced from a
# wrapper SCRIPT, the watchdog's top level lands in that wrapper's script scope
# -- the scope Test-ProxyWithTools' default reads, as in a scheduled run -- so
# the wrapper evaluates the default's own source text there.
# Mutation proofs: drop the fallback line -> the default case is red; swap the
# order -> red; a case-sensitive -cne -> the lowercase case is red; a default
# other than $script:ProxyKeyPaths -> every case is red.
Describe 'The key paths the probe reads follow -EnvFile (#1637)' {
    BeforeAll {
        $script:KpWatchdog = (Resolve-Path (Join-Path $PSScriptRoot '..\claudish-watchdog.ps1')).Path
        $script:KpWrapper = Join-Path $TestDrive 'keypaths-wrapper.ps1'
        $wrapperText = @'
param([string]$Watchdog, [string]$HomeDir, [string]$EnvFile)
if ($EnvFile) { . $Watchdog -ClaudishHome $HomeDir -EnvFile $EnvFile } else { . $Watchdog -ClaudishHome $HomeDir }
$p = (Get-Command Test-ProxyWithTools).ScriptBlock.Ast.Body.ParamBlock.Parameters | Where-Object { $_.Name.VariablePath.UserPath -eq 'KeyPaths' }
$default = $p.DefaultValue.Extent.Text
"default=$default"
"paths=" + ((@(Invoke-Expression $default)) -join '|')
'@
        [System.IO.File]::WriteAllText($script:KpWrapper, $wrapperText, (New-Object System.Text.UTF8Encoding($false)))

        function Get-KeyPathsReport([string]$EnvFile) {
            $homeDir = Join-Path $TestDrive ("kp-" + [guid]::NewGuid().ToString('n'))
            New-Item -ItemType Directory -Path $homeDir -Force | Out-Null
            return @(& $script:KpWrapper -Watchdog $script:KpWatchdog -HomeDir $homeDir -EnvFile $EnvFile | ForEach-Object { "$_" })
        }
    }

    It 'the default reads the shadow env first, then the checkout .env' {
        $report = Get-KeyPathsReport ''
        $report | Should -Contain 'default=$script:ProxyKeyPaths'
        $report | Should -Contain 'paths=D:\claudish-shadow\.env|D:\Dev\claudish\.env'
    }

    It 'a seat -EnvFile comes first and the checkout .env stays its fallback' {
        $report = Get-KeyPathsReport 'X:\seat\.env'
        $report | Should -Contain 'paths=X:\seat\.env|D:\Dev\claudish\.env'
    }

    It '-EnvFile naming the checkout .env reads it once, whatever its case' {
        (Get-KeyPathsReport 'D:\Dev\claudish\.env') | Should -Contain 'paths=D:\Dev\claudish\.env'
        (Get-KeyPathsReport 'd:\dev\claudish\.env') | Should -Contain 'paths=d:\dev\claudish\.env'
    }
}
