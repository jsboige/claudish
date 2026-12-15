# #1239 -- the watchdog's probe names itself, and a MARKED 5xx is never a hang.
#
# Two halves of one contract, both pinned here against the REAL
# Test-ProxyWithTools (extracted from the source by AST: dot-sourcing the
# watchdog would pull drain.ps1 and the seat's probe candidates into the test):
#
#  1. the probe carries `x-claudish-probe: 1`, the header the hub keys on to
#     answer it at once instead of inside its ~305 s overload patience;
#  2. a 5xx carrying `x-claudish-upstream-error: 1` (#1213) reads as "the proxy
#     answered, its provider is busy" -- Hang = $false, no restart. Before
#     this, only the bare 529 was read that way and a marked 5xx counted as a
#     hang.
#
# Measured incident (myia-po-2026, 2026-12-06 00:21Z): two probes in a row
# expired at 90 s while the local process was healthy -- the hub's patience
# answers a busy provider only after ~305 s -- and the 2/2 confirmation
# restarted a healthy container, cutting eight clients.
#
# The fake is an HttpListener job answering (status | marker header, or a
# healthy SSE turn) read from a control file before each request, with a
# cooperative /__stop (Stop-Job alone costs ~120 s on a job parked in
# GetContext) and a /__seen that returns the LAST probe's header NAMES -- never
# a header value: on a seat the real deployment key is read by the function
# under test and travels to this loopback listener, so nothing here may print
# it, and no assertion below touches it.
#
# Mutation proof -- each red below: delete the `$headers["x-claudish-probe"]`
# line; delete the marked branch; read the marker on a 4xx status; accept a
# foreign marker value.

# The paths AND the helper function are defined INSIDE BeforeAll: neither a
# variable nor a function set at the file's top level reaches the blocks
# (measured on the pwsh 7 lane, Pester 6.1.0 -- and Pester reports that as "a
# break escaped your code", not as the unknown name it is).

Describe 'Test-ProxyWithTools -- the liveness probe contract (#1239)' {
    BeforeAll {
        $script:WatchdogPath = Join-Path $PSScriptRoot '..\claudish-watchdog.ps1'
        $script:EngineModule = Join-Path $PSScriptRoot '..\lib\claudish-engine.psm1'
        # Get-ClaudishMachineName lives in the engine module; the function under
        # test calls it.
        Import-Module $script:EngineModule -Force

        $tokens = $null
        $errs = $null
        $ast = [System.Management.Automation.Language.Parser]::ParseFile($script:WatchdogPath, [ref]$tokens, [ref]$errs)
        $fn = $ast.Find({
            param($n)
            $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq 'Test-ProxyWithTools'
        }, $true)
        if (-not $fn) { throw 'Test-ProxyWithTools not found in the watchdog source' }
        . ([scriptblock]::Create($fn.Extent.Text))

        # One listener for the whole Describe: one port, one job, one control file.
        $script:SpecPath = Join-Path $TestDrive 'probe-spec.txt'
        function Set-ProbeSpec {
            param([string]$Spec)
            [System.IO.File]::WriteAllText($script:SpecPath, $Spec)
        }
        $reserve = [System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::Loopback, 0)
        $reserve.Start()
        $port = ([System.Net.IPEndPoint]$reserve.LocalEndpoint).Port
        $reserve.Stop()

        $job = Start-Job -ArgumentList $port, $script:SpecPath -ScriptBlock {
            param($listenerPort, $specPath)
            $listener = [System.Net.HttpListener]::new()
            $listener.Prefixes.Add("http://127.0.0.1:$listenerPort/")
            try { $listener.Start() } catch { return }
            $last = $null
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
                        $marker = $null
                        if ($isStop) {
                            $text = '{"stopping":true}'
                        }
                        elseif ($path -eq '/__seen') {
                            # Header NAMES of the last probe only -- never a value.
                            $names = @()
                            $probe = $null
                            if ($null -ne $last) {
                                $names = @($last.Names)
                                $probe = $last.Probe
                            }
                            $text = (@{ names = $names; probe = $probe } | ConvertTo-Json -Compress)
                        }
                        else {
                            $names = @($ctx.Request.Headers.AllKeys)
                            $last = @{ Names = $names; Probe = [string]$ctx.Request.Headers['x-claudish-probe'] }
                            $spec = ([System.IO.File]::ReadAllText($specPath)).Trim()
                            $parts = $spec.Split('|')
                            $code = [int]$parts[0]
                            $kind = '-'
                            if ($parts.Length -gt 1) { $kind = $parts[1] }
                            if ($kind -eq 'ok') {
                                $contentType = 'text/event-stream'
                                $text = "event: message_start`ndata: {`"type`":`"message_start`"}`n`nevent: message_stop`ndata: {`"type`":`"message_stop`"}`n`n"
                            }
                            else {
                                $text = '{"type":"error","error":{"type":"api_error","message":"fake provider failure"}}'
                                if ($kind -ne '-') { $marker = $kind }
                            }
                        }
                        $buffer = [System.Text.Encoding]::UTF8.GetBytes($text)
                        $ctx.Response.StatusCode = $code
                        $ctx.Response.ContentType = $contentType
                        if ($null -ne $marker) { $ctx.Response.Headers['x-claudish-upstream-error'] = $marker }
                        $ctx.Response.ContentLength64 = $buffer.Length
                        $ctx.Response.OutputStream.Write($buffer, 0, $buffer.Length)
                        $ctx.Response.Close()
                    } catch { }
                    if ($isStop) { break }
                }
            } catch { } finally { try { $listener.Stop(); $listener.Close() } catch { } }
        }

        # Readiness on a raw TCP connect: it proves the listener accepts WITHOUT
        # spending a scripted answer.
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
            throw 'the probe fake never accepted a connection'
        }
        $script:FakeJob = $job
        $script:ProbeUrl = "http://127.0.0.1:$port"
        Set-ProbeSpec '502|-'
    }

    AfterAll {
        if ($script:FakeJob) {
            try { $null = Invoke-WebRequest -Uri "$($script:ProbeUrl)/__stop" -TimeoutSec 3 -UseBasicParsing } catch { }
            $null = Wait-Job -Job $script:FakeJob -Timeout 5
            Stop-Job -Job $script:FakeJob -ErrorAction SilentlyContinue
            Remove-Job -Job $script:FakeJob -Force -ErrorAction SilentlyContinue
            $script:FakeJob = $null
        }
    }

    Context 'the probe names itself (half 1)' {
        It 'carries x-claudish-probe with the exact value the hub keys on' {
            Set-ProbeSpec '200|ok'
            $null = Test-ProxyWithTools -Url $script:ProbeUrl -TimeoutSec 20

            $seen = (Invoke-WebRequest -Uri "$($script:ProbeUrl)/__seen" -TimeoutSec 5 -UseBasicParsing).Content | ConvertFrom-Json
            (@($seen.names) -contains 'x-claudish-probe') | Should -BeTrue
            $seen.probe | Should -Be '1'
        }

        It 'a healthy SSE turn is still OK -- the header changes nothing on a healthy proxy' {
            Set-ProbeSpec '200|ok'
            $result = Test-ProxyWithTools -Url $script:ProbeUrl -TimeoutSec 20

            $result.Ok | Should -BeTrue
            $result.Hang | Should -BeFalse
            $result.Detail | Should -Match '^stream OK'
        }
    }

    Context 'a MARKED 5xx is the proxy answering, never a hang (half 2)' {
        It '502 carrying the exact marker -> not a hang (the verdict before this was Hang = $true)' {
            Set-ProbeSpec '502|1'
            $result = Test-ProxyWithTools -Url $script:ProbeUrl -TimeoutSec 20

            $result.Hang | Should -BeFalse
            $result.Ok | Should -BeFalse
            $result.Detail | Should -Match 'upstream error HTTP 502 \(marked\).*not a hang, no restart'
        }

        It '500, 503 and 504 carrying the marker -> not a hang either' {
            foreach ($status in @(500, 503, 504)) {
                Set-ProbeSpec "$status|1"
                $result = Test-ProxyWithTools -Url $script:ProbeUrl -TimeoutSec 20

                $result.Hang | Should -BeFalse
                $result.Detail | Should -Match "upstream error HTTP $status \(marked\)"
            }
        }

        It '502 WITHOUT the marker -> still a hang: nobody said an upstream answered' {
            Set-ProbeSpec '502|-'
            $result = Test-ProxyWithTools -Url $script:ProbeUrl -TimeoutSec 20

            $result.Hang | Should -BeTrue
            $result.Detail | Should -Be 'HTTP error 502'
        }

        It 'a FOREIGN marker value is ignored -> still a hang (the exact value only, like the relay)' {
            Set-ProbeSpec '502|forged'
            $result = Test-ProxyWithTools -Url $script:ProbeUrl -TimeoutSec 20

            $result.Hang | Should -BeTrue
            $result.Detail | Should -Be 'HTTP error 502'
        }

        It 'the bare 529 keeps its upstream-wall verdict, marked or not' {
            foreach ($spec in @('529|-', '529|1')) {
                Set-ProbeSpec $spec
                $result = Test-ProxyWithTools -Url $script:ProbeUrl -TimeoutSec 20

                $result.Hang | Should -BeFalse
                $result.Detail | Should -Be 'upstream wall HTTP 529 - not a hang, no restart'
            }
        }

        It 'the marker is read on a 5xx ALONE: a marked 4xx keeps its client/wiring verdict' {
            # #1637: with a key SENT -- a keyless 401/403 is PROBE BLIND now,
            # pinned in its own Describe below.
            $keyed = Join-Path $TestDrive 'keyed-403.env'
            [System.IO.File]::WriteAllText($keyed, "CLAUDISH_PROXY_KEY=test-only-not-a-key`n")
            Set-ProbeSpec '403|1'
            $result = Test-ProxyWithTools -Url $script:ProbeUrl -TimeoutSec 20 -KeyPaths @($keyed)

            $result.Hang | Should -BeFalse
            $result.Detail | Should -Be 'client/wiring error HTTP 403 - a restart would not fix it'
        }

        It 'a marked 429 keeps its upstream-wall verdict' {
            Set-ProbeSpec '429|1'
            $result = Test-ProxyWithTools -Url $script:ProbeUrl -TimeoutSec 20

            $result.Hang | Should -BeFalse
            $result.Detail | Should -Be 'upstream wall HTTP 429 - not a hang, no restart'
        }
    }

    # #1637 -- where the key comes from, and what a keyless refusal means.
    # Every env file here lives in $TestDrive and carries a fake value; the
    # fake listener returns header NAMES only, so no assertion touches a value.
    #
    # Mutation proof -- each red below: drop the legacy fallback (read the
    # first path only); swap the order (prefer the legacy path); keep reading
    # past an existing file that lacks the line; fold BLIND back into the
    # wiring verdict (delete the `-and -not $proxyKey` branch); return BLIND on
    # a 401 received WITH a key (drop `-not $proxyKey`).
    Context 'the key: first existing env file decides, legacy path as fallback (#1637)' {
        BeforeAll {
            function Get-SeenNames {
                $seen = (Invoke-WebRequest -Uri "$($script:ProbeUrl)/__seen" -TimeoutSec 5 -UseBasicParsing).Content | ConvertFrom-Json
                return @($seen.names | ForEach-Object { "$_".ToLowerInvariant() })
            }
            $script:Shadow = Join-Path $TestDrive 'shadow.env'
            $script:Legacy = Join-Path $TestDrive 'legacy.env'
            $script:Missing = Join-Path $TestDrive 'does-not-exist.env'
        }
        AfterEach {
            foreach ($p in @($script:Shadow, $script:Legacy)) {
                if (Test-Path -LiteralPath $p) { Remove-Item -LiteralPath $p -Force }
            }
        }

        It 'reads the key from the first path when it exists' {
            [System.IO.File]::WriteAllText($script:Shadow, "OTHER=1`nCLAUDISH_PROXY_KEY=test-only-shadow`n")
            Set-ProbeSpec '200|ok'
            $result = Test-ProxyWithTools -Url $script:ProbeUrl -TimeoutSec 20 -KeyPaths @($script:Shadow, $script:Legacy)

            $result.Ok | Should -BeTrue
            (Get-SeenNames) -contains 'x-proxy-key' | Should -BeTrue
        }

        It 'falls back to the legacy path when the first file does not exist' {
            [System.IO.File]::WriteAllText($script:Legacy, "CLAUDISH_PROXY_KEY=test-only-legacy`n")
            Set-ProbeSpec '401|-'
            $result = Test-ProxyWithTools -Url $script:ProbeUrl -TimeoutSec 20 -KeyPaths @($script:Missing, $script:Legacy)

            (Get-SeenNames) -contains 'x-proxy-key' | Should -BeTrue
            # A key was sent, so a 401 is a real wiring fault, not blindness.
            $result.Blind | Should -Not -BeTrue
            $result.Detail | Should -Be 'client/wiring error HTTP 401 - a restart would not fix it'
        }

        It 'an existing first file WITHOUT the line decides: no key, the legacy file is not read' {
            [System.IO.File]::WriteAllText($script:Shadow, "OTHER=1`n")
            [System.IO.File]::WriteAllText($script:Legacy, "CLAUDISH_PROXY_KEY=test-only-legacy`n")
            Set-ProbeSpec '401|-'
            $result = Test-ProxyWithTools -Url $script:ProbeUrl -TimeoutSec 20 -KeyPaths @($script:Shadow, $script:Legacy)

            (Get-SeenNames) -contains 'x-proxy-key' | Should -BeFalse
            $result.Blind | Should -BeTrue
        }

        It 'when both exist, the first one wins (order pinned on a 200 whose header is checked by NAME, and on the fallback test above)' {
            [System.IO.File]::WriteAllText($script:Shadow, "CLAUDISH_PROXY_KEY=test-only-shadow`n")
            [System.IO.File]::WriteAllText($script:Legacy, "OTHER=1`n")
            Set-ProbeSpec '401|-'
            $result = Test-ProxyWithTools -Url $script:ProbeUrl -TimeoutSec 20 -KeyPaths @($script:Shadow, $script:Legacy)

            # Swapped order would read the keyless legacy file and go BLIND.
            (Get-SeenNames) -contains 'x-proxy-key' | Should -BeTrue
            $result.Blind | Should -Not -BeTrue
        }
    }

    Context 'no key at all: PROBE BLIND, never the wiring verdict (#1637)' {
        It 'no file anywhere + 401 -> Blind, no x-proxy-key header, the paths tried are named' {
            $a = Join-Path $TestDrive 'none-a.env'
            $b = Join-Path $TestDrive 'none-b.env'
            Set-ProbeSpec '401|-'
            $result = Test-ProxyWithTools -Url $script:ProbeUrl -TimeoutSec 20 -KeyPaths @($a, $b)

            $seen = (Invoke-WebRequest -Uri "$($script:ProbeUrl)/__seen" -TimeoutSec 5 -UseBasicParsing).Content | ConvertFrom-Json
            (@($seen.names | ForEach-Object { "$_".ToLowerInvariant() }) -contains 'x-proxy-key') | Should -BeFalse
            $result.Ok | Should -BeFalse
            $result.Hang | Should -BeFalse
            $result.Blind | Should -BeTrue
            $result.Detail | Should -Match '^PROBE BLIND: no CLAUDISH_PROXY_KEY in '
            $result.Detail | Should -Match ([regex]::Escape($a))
            $result.Detail | Should -Match ([regex]::Escape($b))
            $result.Detail | Should -Not -Match 'client/wiring'
        }

        It 'a keyless 403 is blind too' {
            Set-ProbeSpec '403|-'
            $result = Test-ProxyWithTools -Url $script:ProbeUrl -TimeoutSec 20 -KeyPaths @((Join-Path $TestDrive 'none.env'))

            $result.Blind | Should -BeTrue
            $result.Hang | Should -BeFalse
        }

        It 'a keyless probe that is ANSWERED is not blind: a seat without inbound auth still gets its verdict' {
            Set-ProbeSpec '200|ok'
            $result = Test-ProxyWithTools -Url $script:ProbeUrl -TimeoutSec 20 -KeyPaths @((Join-Path $TestDrive 'none.env'))

            $result.Ok | Should -BeTrue
            $result.Blind | Should -Not -BeTrue
        }

        It 'a keyless 404 keeps the wiring verdict: only 401/403 answer a missing key' {
            Set-ProbeSpec '404|-'
            $result = Test-ProxyWithTools -Url $script:ProbeUrl -TimeoutSec 20 -KeyPaths @((Join-Path $TestDrive 'none.env'))

            $result.Blind | Should -Not -BeTrue
            $result.Detail | Should -Be 'client/wiring error HTTP 404 - a restart would not fix it'
        }

        It 'with no -KeyPaths and no script list, the probe reads no file and says so' {
            Set-ProbeSpec '401|-'
            $result = Test-ProxyWithTools -Url $script:ProbeUrl -TimeoutSec 20

            $result.Blind | Should -BeTrue
            $result.Detail | Should -Match '\(no path given\)'
        }
    }
}

# #1637 -- the main flow: a blind cycle restarts nothing, counts no hang, and
# journals the ENTRY into the state once. Read on the source, like the #1591
# Step 4 pins: running the whole watchdog would need docker and a seat.
Describe 'The watchdog main flow on a blind probe (#1637)' {
    BeforeAll {
        $script:WatchdogSrc = [System.IO.File]::ReadAllText((Join-Path $PSScriptRoot '..\claudish-watchdog.ps1'))
        $step4 = $script:WatchdogSrc.IndexOf('# Step 4: Real tool-call streaming test')
        if ($step4 -lt 0) { throw 'Step 4 marker not found' }
        $okBranch = $script:WatchdogSrc.IndexOf('if ($result.Ok) {', $step4)
        $script:BlindBlock = $script:WatchdogSrc.Substring($step4, $okBranch - $step4)
    }

    It 'the blind branch sits between the Step 4 probe and the OK / DEGRADED / hang branches' {
        $script:BlindBlock | Should -Match 'if \(\$result\.Blind\) \{'
    }

    It 'it exits 0 without touching the hang path, and resets the hang counter' {
        $blind = [regex]::Match($script:BlindBlock, '(?s)if \(\$result\.Blind\) \{.*?\n\}').Value
        $blind | Should -Match 'exit 0'
        $blind | Should -Match 'Set-State -ConsecutiveHangs 0 -ConsecutiveUpstreamSlow 0 -ProbeBlind 1'
        $blind | Should -Not -Match 'Invoke-ClaudishDrain|docker'
    }

    It 'the journal record is gated on ENTERING the state (wasBlind read before the branch)' {
        $blind = [regex]::Match($script:BlindBlock, '(?s)if \(\$result\.Blind\) \{.*?\n\}').Value
        $blind | Should -Match '(?s)if \(-not \$wasBlind\) \{\s*Write-ProbeJournal -Outcome "probe-blind"'
        $script:BlindBlock | Should -Match '\$wasBlind = \(\[int\]\(Get-StateField \$state ''probeBlind'' 0\)\) -ne 0'
    }

    It 'a sighted cycle clears the flag, so the next blind episode journals again' {
        $script:BlindBlock | Should -Match '(?s)if \(\$wasBlind\) \{[^}]*Set-State -ProbeBlind 0'
    }

    It 'the blind branch closes an open upstream-slow episode before it resets the streak (#1321 (b))' {
        $blind = [regex]::Match($script:BlindBlock, '(?s)if \(\$result\.Blind\) \{.*?\n\}').Value
        $blind | Should -Match '(?s)Complete-UpstreamSlowEpisode -State \$state -UptimeHours \$uptimeHours -Verdict "probe-blind".*Set-State -ConsecutiveHangs 0 -ConsecutiveUpstreamSlow 0 -ProbeBlind 1'
    }

    It 'every reset of the upstream-slow streak after Step 4 has its closing call: one each' {
        # The rebase onto #1713 added a fifth reset site (this branch); the
        # invariant is that no site resets the streak without closing it.
        $step4 = $script:WatchdogSrc.IndexOf('# Step 4: Real tool-call streaming test')
        $flow = $script:WatchdogSrc.Substring($step4)
        $resets = [regex]::Matches($flow, 'Set-State\b[^\r\n]*-ConsecutiveUpstreamSlow 0\b').Count
        $closes = [regex]::Matches($flow, 'Complete-UpstreamSlowEpisode -State \$state\b').Count
        $resets | Should -Be 5
        $closes | Should -Be $resets
    }

    It 'probe-blind is the only probe-journal outcome, and it is written after Step 4 alone' {
        $calls = [regex]::Matches($script:WatchdogSrc, 'Write-ProbeJournal -Outcome "([a-z-]+)"')
        $calls.Count | Should -Be 1
        $calls[0].Groups[1].Value | Should -Be 'probe-blind'
        $calls[0].Index | Should -BeGreaterThan $script:WatchdogSrc.IndexOf('# Step 4: Real tool-call streaming test')
    }
}
