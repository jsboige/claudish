# #1239 -- the watchdog's probe names itself, and a MARKED 5xx is never a hang.
#
# Two halves of one contract, both pinned here against the REAL
# Test-ProxyWithTools (extracted from the source by AST: dot-sourcing the
# watchdog would pull drain.ps1 and the seat's probe candidates into the test):
#
#  1. the probe carries `x-claudish-probe: 1`, the header the hub keys on to
#     answer it at once instead of waiting on a busy provider;
#  2. a 5xx carrying `x-claudish-upstream-error: 1` (#1213) reads as "the proxy
#     answered, its provider is busy" -- Hang = $false, no restart. Before
#     this, only the bare 529 was read that way and a marked 5xx counted as a
#     hang.
#
# Measured incident (myia-po-2026, 2026-12-06 00:21Z): two probes in a row
# expired at 90 s while the local process was healthy, and the 2/2
# confirmation restarted a healthy container, cutting eight clients. On this
# base the waits a probe forgoes are the concurrency queue (#1636 -- a probe is
# refused at once instead of queueing), the transport's 429 ladder, and the
# route's recovery walk; the RULE is what travels, not the ladder's length.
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
            Set-ProbeSpec '403|1'
            $result = Test-ProxyWithTools -Url $script:ProbeUrl -TimeoutSec 20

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
}
