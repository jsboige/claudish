<#
    Pester 5 suite for scripts/lib/claudish-engine.psm1.

    Run:  pwsh -NoProfile -Command "Invoke-Pester ./scripts/tests -Output Detailed"

    These tests exist because the 2026-09-20 engine-recovery attempt shipped to
    the production hub with no way to exercise its logic except a real wedge.
    Every branch that mattered was reachable only in prod, so the one that threw
    was found by the host losing its container engine.

    The suite is deliberately heavy on REGRESSION tests, each named after the
    specific way a real instrument lied that day. A test named after a defect is
    worth more than a test named after a function.
#>

# A stand-in for the exception .NET raises on an HTTP error status: the thing
# that distinguishes "the server answered, with a status we did not want" from
# "nothing answered" is that the exception CARRIES a response object. Fabricating
# a real HttpWebResponse is not possible from script, and the property is all
# Test-HttpAlive looks at.
class ResponseBearingException : System.Exception {
    [object]$Response
    ResponseBearingException([string]$message, [object]$response) : base($message) {
        $this.Response = $response
    }
}

BeforeAll {
    $script:ModulePath = Join-Path $PSScriptRoot '..\lib\claudish-engine.psm1'
    Import-Module $script:ModulePath -Force
    $script:ScriptsRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path

    # Scripts a scheduled task runs unattended. Production invokes these with
    # `powershell` (Windows PowerShell 5.1), so they must parse there.
    $script:ScheduledTaskScripts = @(
        'claudish-watchdog.ps1',
        'claudish-drain.ps1',
        'docker-events-collect.ps1',
        'lib\claudish-engine.psm1'
    )

    # Files that deliberately use pwsh-7-only syntax. Interactive analysis
    # tools only — never a scheduled task. Kept honest by a test below.
    # EMPTY since #72 g2 removed CaptureUtils.psm1's `??` sites — the module
    # now parses under 5.1 and is asserted under BOTH interpreters below. The
    # list stays as the mechanism for any future pwsh-7-only interactive tool.
    $script:Pwsh7OnlyScripts = @()

    # --- AST predicates shared by the zombie actuator guard and its two
    # positive controls (#530 gap 1 review). Deciding on the call TEXT is how
    # mutation M6 survived: `-Name "Docker Desktop","com.docker.service"`
    # names the GUI in its text while also killing the service.

    # Forbidden actuator binaries, compared on the LEAF name so that
    # `taskkill`, `taskkill.exe` and `C:\Windows\System32\taskkill.exe` are one
    # entry. Mutation M8 was `taskkill /IM "Docker Desktop.exe" /F`, which sat
    # in NO forbidden set at all.
    function Test-ForbiddenActuatorName {
        param([string]$Name)
        if (-not $Name) { return $false }
        $leaf = ($Name -split '[\\/]')[-1]
        if ($leaf -match '(?i)\.exe$') { $leaf = $leaf.Substring(0, $leaf.Length - 4) }
        return (@('taskkill', 'wsl', 'kill') -contains $leaf.ToLowerInvariant())
    }

    # The ONE sanctioned actuator: Stop-Process whose -Name/-ProcessName carries
    # EXACTLY ONE argument, and that argument is the bare literal
    # 'Docker Desktop'. An array literal, a variable, a second value, or the
    # colon-form argument are all offenders: the contract is "the GUI, alone".
    function Test-ZombieGuiKillAst {
        param($Call)
        if ($Call.GetCommandName() -ne 'Stop-Process') { return $false }
        $elements = @($Call.CommandElements)
        $values = New-Object System.Collections.ArrayList
        $i = 0
        while ($i -lt $elements.Count) {
            $el = $elements[$i]
            if ($el -is [System.Management.Automation.Language.CommandParameterAst] -and
                ($el.ParameterName -eq 'Name' -or $el.ParameterName -eq 'ProcessName')) {
                if ($null -ne $el.Argument) {
                    [void]$values.Add($el.Argument)
                    $i++
                    continue
                }
                $i++
                while ($i -lt $elements.Count -and
                       $elements[$i] -isnot [System.Management.Automation.Language.CommandParameterAst]) {
                    [void]$values.Add($elements[$i])
                    $i++
                }
                continue
            }
            $i++
        }
        if ($values.Count -ne 1) { return $false }
        $arg = $values[0]
        if ($arg -isnot [System.Management.Automation.Language.StringConstantExpressionAst]) { return $false }
        return ($arg.Value -ceq 'Docker Desktop')
    }
}

Describe 'Get-ClaudishMachineName (#345: probes must not arrive header-less)' {
    # The producer half of the X-Claudish-Machine contract. verify-machine-header.py
    # is the reader half and rejects any name outside the canonical roster — so
    # these cases mirror detect_local_machine() in that script exactly. A producer
    # that disagrees with the reader would emit an "unknown machine" finding.

    It 'normalizes a real COMPUTERNAME to the canonical roster id' {
        Get-ClaudishMachineName 'MYIA-PO-2023' | Should -Be 'myia-po-2023'
    }

    It 'is case-insensitive' {
        Get-ClaudishMachineName 'myia-po-2023' | Should -Be 'myia-po-2023'
    }

    It 'does not double-prefix a name that already carries myia-' {
        Get-ClaudishMachineName 'myia-ai-01' | Should -Be 'myia-ai-01'
    }

    It 'prefixes a bare hostname' {
        Get-ClaudishMachineName 'WEB1' | Should -Be 'myia-web1'
    }

    It 'trims surrounding whitespace' {
        Get-ClaudishMachineName '  MYIA-PO-2025  ' | Should -Be 'myia-po-2025'
    }

    It 'returns $null for an absent or blank hostname — never a wrong id' {
        # A wrong value forks attribution, which is worse than no header at all:
        # the caller sends NOTHING when this is $null.
        Get-ClaudishMachineName $null     | Should -BeNullOrEmpty
        Get-ClaudishMachineName ''        | Should -BeNullOrEmpty
        Get-ClaudishMachineName '   '     | Should -BeNullOrEmpty
    }
}

Describe 'Get-ClaudishServingBase' {
    It 'returns $null when no base-url.txt exists (the fleet-wide default)' {
        Get-ClaudishServingBase -ClaudishHome $TestDrive | Should -BeNullOrEmpty
    }

    It 'returns $null for an empty file rather than an empty URL' {
        Set-Content -Path (Join-Path $TestDrive 'base-url.txt') -Value '' -NoNewline
        Get-ClaudishServingBase -ClaudishHome $TestDrive | Should -BeNullOrEmpty
    }

    It 'returns $null for content that is not an http(s) URL' {
        Set-Content -Path (Join-Path $TestDrive 'base-url.txt') -Value 'not-a-url'
        Get-ClaudishServingBase -ClaudishHome $TestDrive | Should -BeNullOrEmpty
    }

    It 'reads a valid URL and strips the trailing slash' {
        Set-Content -Path (Join-Path $TestDrive 'base-url.txt') -Value "http://192.168.0.50:3000/`n"
        Get-ClaudishServingBase -ClaudishHome $TestDrive | Should -Be 'http://192.168.0.50:3000'
    }

    It 'takes only the first line of a multi-line file' {
        Set-Content -Path (Join-Path $TestDrive 'base-url.txt') -Value "http://192.168.0.50:3000`n# a comment someone added"
        Get-ClaudishServingBase -ClaudishHome $TestDrive | Should -Be 'http://192.168.0.50:3000'
    }
}

Describe 'Resolve-ClaudishProbeUrl' {
    It 'falls back to localhost when nothing is configured (zero change by default)' {
        Resolve-ClaudishProbeUrl -ClaudishHome $TestDrive -Port 3000 | Should -Be 'http://localhost:3000'
    }

    It 'uses the configured host when base-url.txt is present' {
        Set-Content -Path (Join-Path $TestDrive 'base-url.txt') -Value 'http://192.168.0.50:3000'
        Resolve-ClaudishProbeUrl -ClaudishHome $TestDrive -Port 3000 | Should -Be 'http://192.168.0.50:3000'
    }

    It 'REGRESSION (#110): takes the PORT from the caller, never from the override' {
        # A machine-wide base URL carrying :3000 must not make a sidecar on
        # :3002 probe the hub's port. Resolving a URL once, globally, is what
        # made a dot-sourced drain probe the wrong container on ai-01.
        Set-Content -Path (Join-Path $TestDrive 'base-url.txt') -Value 'http://192.168.0.50:3000'
        Resolve-ClaudishProbeUrl -ClaudishHome $TestDrive -Port 3002 | Should -Be 'http://192.168.0.50:3002'
    }
}

Describe 'Get-ClaudishProbeCandidates' {
    It 'REGRESSION (27/10): keeps localhost FIRST and appends the LAN address as a fallback' {
        # The order is the whole safety argument: a machine whose loopback
        # answers keeps probing exactly what it probed before. Measured on
        # myia-po-2023, where wslrelay held BOTH loopback families and reset
        # them while the container served the wildcard (LAN) — the watchdog
        # read that as a hang and restarted a healthy container every ~30 min.
        $c = Get-ClaudishProbeCandidates -ClaudishHome $TestDrive -Port 3000 -HostEnumerator { param() @('192.168.0.46') }
        $c | Should -Be @('http://localhost:3000', 'http://192.168.0.46:3000')
    }

    It 'puts a base-url.txt override first and still takes the PORT from the caller (#110)' {
        Set-Content -Path (Join-Path $TestDrive 'base-url.txt') -Value 'http://192.168.0.50:3000'
        $c = Get-ClaudishProbeCandidates -ClaudishHome $TestDrive -Port 3002 -HostEnumerator { param() @('192.168.0.46') }
        $c | Should -Be @('http://192.168.0.50:3002', 'http://localhost:3002', 'http://192.168.0.46:3002')
    }

    It 'de-duplicates an enumerator that names a candidate already listed' {
        Set-Content -Path (Join-Path $TestDrive 'base-url.txt') -Value 'http://192.168.0.46:3000'
        $c = Get-ClaudishProbeCandidates -ClaudishHome $TestDrive -Port 3000 -HostEnumerator { param() @('192.168.0.46') }
        $c | Should -Be @('http://192.168.0.46:3000', 'http://localhost:3000')
    }

    It 'yields localhost alone when the host cannot be enumerated (the fleet default)' {
        # $TestDrive is NOT cleared between Its of the same Describe — an earlier
        # test here writes base-url.txt, so isolation has to be explicit. And the
        # variable cannot be called $home: PowerShell's $HOME is read-only, and an
        # assignment to it throws SessionStateUnauthorizedAccessException.
        $probeHome = Join-Path $TestDrive 'no-host'
        $null = New-Item -ItemType Directory -Path $probeHome -Force
        $c = Get-ClaudishProbeCandidates -ClaudishHome $probeHome -Port 3000 -HostEnumerator { param() @() }
        $c | Should -Be @('http://localhost:3000')
    }

    It 'never fails when the enumerator throws' {
        $probeHome = Join-Path $TestDrive 'throwing-host'
        $null = New-Item -ItemType Directory -Path $probeHome -Force
        $c = Get-ClaudishProbeCandidates -ClaudishHome $probeHome -Port 3000 -HostEnumerator { param() throw 'boom' }
        $c | Should -Be @('http://localhost:3000')
    }
}

Describe 'Select-ClaudishProbeUrl' {
    It 'picks the first candidate that answers /health with 200' {
        $url = Select-ClaudishProbeUrl -Candidates @('http://localhost:3000', 'http://192.168.0.46:3000') `
            -Probe { param($u, $t) $u -eq 'http://192.168.0.46:3000' }
        $url | Should -Be 'http://192.168.0.46:3000'
    }

    It 'keeps the first candidate when nothing answers, so the caller can still name it' {
        $url = Select-ClaudishProbeUrl -Candidates @('http://localhost:3000', 'http://192.168.0.46:3000') `
            -Probe { param($u, $t) $false }
        $url | Should -Be 'http://localhost:3000'
    }

    It 'never fails when the probe throws on one candidate' {
        $url = Select-ClaudishProbeUrl -Candidates @('http://localhost:3000', 'http://192.168.0.46:3000') `
            -Probe { param($u, $t) if ($u -eq 'http://localhost:3000') { throw 'boom' } else { $true } }
        $url | Should -Be 'http://192.168.0.46:3000'
    }

    It 'returns $null for an empty candidate list rather than inventing an address' {
        Select-ClaudishProbeUrl -Candidates @() -Probe { param($u, $t) $true } | Should -BeNullOrEmpty
    }
}

Describe 'Get-LoopbackProbeUrl' {
    It 'REGRESSION: names [::1] explicitly and never localhost' {
        # A localhost probe from pwsh 7 falls back IPv6 -> IPv4 fast enough to
        # answer 200 over 127.0.0.1 while ::1 is dead — blind to the exact
        # outage the probe exists to catch.
        $url = Get-LoopbackProbeUrl -Port 3000
        $url | Should -Be 'http://[::1]:3000'
        $url | Should -Not -Match 'localhost'
    }
}

Describe 'Test-LoopbackListener' {
    It 'is $true when the enumerator sees a [::1] listener' {
        Test-LoopbackListener -Port 3000 -Enumerator { param($p) @([PSCustomObject]@{ LocalAddress = '::1' }) } | Should -BeTrue
    }

    It 'is $false when nothing is listening on [::1]' {
        Test-LoopbackListener -Port 3000 -Enumerator { param($p) @() } | Should -BeFalse
    }

    It 'REGRESSION (mirrored trap): an enumerator that THROWS yields $false, not a verdict' {
        # Under networkingMode=mirrored the Windows TCP table cannot enumerate
        # the mirrored netns. "Not visible" must never be read as "not serving":
        # that misreading is what produced a published-then-retracted verdict.
        Test-LoopbackListener -Port 3000 -Enumerator { param($p) throw 'table not enumerable' } | Should -BeFalse
    }
}

Describe 'Test-HttpAlive' {
    It 'is $true on a clean response' {
        Test-HttpAlive -Url 'http://x/health' -Requester { param($u, $t) } | Should -BeTrue
    }

    It 'REGRESSION (5.1): an HTTP 400 counts as ALIVE, not as a wedge' {
        # Measured on the hub: Windows PowerShell 5.1 gets HTTP 400 from
        # http://[::1]:3000/health at the same moment pwsh 7 gets 200 from the
        # same address. A 400 is proof the forwarder carried the request and
        # brought an answer back. Requiring 200 turned a healthy machine into a
        # phantom wedge under the production interpreter — a defect that no
        # amount of testing under pwsh 7 could have found.
        #
        # The distinguishing fact is that the exception CARRIES a response
        # object, which is what both interpreters do on an HTTP error status.
        Test-HttpAlive -Url 'http://x/health' -Requester {
            param($u, $t)
            throw [ResponseBearingException]::new('(400) Bad Request', 'an HttpWebResponse')
        } | Should -BeTrue
    }

    It 'is $false only when NO response object came back (transport failure)' {
        Test-HttpAlive -Url 'http://x/health' -Requester { param($u, $t) throw 'connection refused' } |
            Should -BeFalse
    }
}

Describe 'Test-RelaunchPreflightOptIn (#188 review: its own consent, same semantics)' {
    It 'is off with no file, and off on an empty or wrong-content file' {
        Test-RelaunchPreflightOptIn -ClaudishHome $TestDrive | Should -BeFalse
        Set-Content -Path (Join-Path $TestDrive (Get-RelaunchPreflightOptInFileName)) -Value '' -NoNewline
        Test-RelaunchPreflightOptIn -ClaudishHome $TestDrive | Should -BeFalse
        Set-Content -Path (Join-Path $TestDrive (Get-RelaunchPreflightOptInFileName)) -Value 'yes please'
        Test-RelaunchPreflightOptIn -ClaudishHome $TestDrive | Should -BeFalse
    }

    It 'arms on the literal token, tolerating surrounding whitespace' {
        Set-Content -Path (Join-Path $TestDrive (Get-RelaunchPreflightOptInFileName)) -Value "  $(Get-ClaudishOptInToken)  `n"
        Test-RelaunchPreflightOptIn -ClaudishHome $TestDrive | Should -BeTrue
    }

    It 'REGRESSION: the preflight consent is NOT the wedge-watch consent' {
        # The whole point of the #188 review: one consent must not carry the
        # other. Written against the real files so a future "let's reuse the
        # wedge file" refactor goes red here.
        $drive = Join-Path $TestDrive ([guid]::NewGuid().ToString('n'))
        New-Item -ItemType Directory -Path $drive -Force | Out-Null

        Set-Content -Path (Join-Path $drive (Get-ClaudishOptInFileName)) -Value 'enabled'
        Test-RelaunchPreflightOptIn -ClaudishHome $drive | Should -BeFalse

        Remove-Item (Join-Path $drive (Get-ClaudishOptInFileName)) -Force
        Set-Content -Path (Join-Path $drive (Get-RelaunchPreflightOptInFileName)) -Value 'enabled'
        Test-WedgeWatchOptIn -ClaudishHome $drive | Should -BeFalse
        Test-RelaunchPreflightOptIn -ClaudishHome $drive | Should -BeTrue
    }
}

Describe 'Test-WedgeWatchOptIn' {
    It 'is $false on a machine with no opt-in file (the default everywhere)' {
        Test-WedgeWatchOptIn -ClaudishHome $TestDrive | Should -BeFalse
    }

    It 'REGRESSION: an EMPTY opt-in file does not arm a teardown' {
        # The previous guard armed on an accidental condition. An accidental
        # `New-Item` or stray redirect must not enable tearing down the host's
        # container engine.
        Set-Content -Path (Join-Path $TestDrive (Get-ClaudishOptInFileName)) -Value '' -NoNewline
        Test-WedgeWatchOptIn -ClaudishHome $TestDrive | Should -BeFalse
    }

    It 'is $false when the file exists with the wrong content' {
        Set-Content -Path (Join-Path $TestDrive (Get-ClaudishOptInFileName)) -Value 'yes please'
        Test-WedgeWatchOptIn -ClaudishHome $TestDrive | Should -BeFalse
    }

    It 'is $true only for the exact token, whitespace-tolerant' {
        Set-Content -Path (Join-Path $TestDrive (Get-ClaudishOptInFileName)) -Value "  $(Get-ClaudishOptInToken)  `n"
        Test-WedgeWatchOptIn -ClaudishHome $TestDrive | Should -BeTrue
    }
}

Describe 'Enable/Disable-DrainAdmissionFreeze (#306: the drain admission-freeze flag)' {
    It 'writes NO flag and returns $false without consent (default OFF everywhere)' {
        Enable-DrainAdmissionFreeze -ClaudishHome $TestDrive | Should -BeFalse
        Test-Path -LiteralPath (Join-Path $TestDrive 'drain-freeze') | Should -BeFalse
    }

    It 'writes NO flag on an empty or wrong-content consent file' {
        Set-Content -Path (Join-Path $TestDrive 'drain-freeze.enabled') -Value '' -NoNewline
        Enable-DrainAdmissionFreeze -ClaudishHome $TestDrive | Should -BeFalse
        Set-Content -Path (Join-Path $TestDrive 'drain-freeze.enabled') -Value 'yes please'
        Enable-DrainAdmissionFreeze -ClaudishHome $TestDrive | Should -BeFalse
        Test-Path -LiteralPath (Join-Path $TestDrive 'drain-freeze') | Should -BeFalse
    }

    It 'writes the flag on the literal token — content a human can read (timestamp)' {
        Set-Content -Path (Join-Path $TestDrive 'drain-freeze.enabled') -Value (Get-ClaudishOptInToken)
        Enable-DrainAdmissionFreeze -ClaudishHome $TestDrive | Should -BeTrue
        $flag = Join-Path $TestDrive 'drain-freeze'
        Test-Path -LiteralPath $flag | Should -BeTrue
        # The proxy reads the MTIME, not the bytes; the bytes are for the
        # operator reading the directory. ISO 8601 round-trips on both.
        [datetime]::Parse([System.IO.File]::ReadAllText($flag), [Globalization.CultureInfo]::InvariantCulture) |
            Should -BeOfType [datetime]
    }

    It 'Disable removes the flag and is idempotent when it is already gone' {
        Set-Content -Path (Join-Path $TestDrive 'drain-freeze.enabled') -Value (Get-ClaudishOptInToken)
        Enable-DrainAdmissionFreeze -ClaudishHome $TestDrive | Should -BeTrue
        Disable-DrainAdmissionFreeze -ClaudishHome $TestDrive
        Test-Path -LiteralPath (Join-Path $TestDrive 'drain-freeze') | Should -BeFalse
        { Disable-DrainAdmissionFreeze -ClaudishHome $TestDrive } | Should -Not -Throw
    }

    It 'REGRESSION: the freeze consent is NOT the wedge-watch consent nor the relaunch preflight one' {
        # #188 rule, third instance: three distinct gestures, three distinct
        # files — one consent must never silently carry another. Written
        # against the real file names so a "let's reuse wedge-watch.enabled"
        # refactor goes red here.
        $drive = Join-Path $TestDrive ([guid]::NewGuid().ToString('n'))
        New-Item -ItemType Directory -Path $drive -Force | Out-Null

        Set-Content -Path (Join-Path $drive (Get-ClaudishOptInFileName)) -Value 'enabled'
        Enable-DrainAdmissionFreeze -ClaudishHome $drive | Should -BeFalse
        Remove-Item (Join-Path $drive (Get-ClaudishOptInFileName)) -Force

        Set-Content -Path (Join-Path $drive (Get-RelaunchPreflightOptInFileName)) -Value 'enabled'
        Enable-DrainAdmissionFreeze -ClaudishHome $drive | Should -BeFalse
        Remove-Item (Join-Path $drive (Get-RelaunchPreflightOptInFileName)) -Force

        Set-Content -Path (Join-Path $drive 'drain-freeze.enabled') -Value 'enabled'
        Test-WedgeWatchOptIn -ClaudishHome $drive | Should -BeFalse
        Test-RelaunchPreflightOptIn -ClaudishHome $drive | Should -BeFalse
        Enable-DrainAdmissionFreeze -ClaudishHome $drive | Should -BeTrue
    }
}

Describe 'ConvertFrom-QuserOutput / Get-InteractiveUserId' {
    It 'REGRESSION (locale): parses the FRENCH quser output captured on the hub' {
        # Verbatim from po-2025, 2026-09-20. A parser keying on the word
        # "Active" finds nobody here — the headers and the state column are
        # localized. Only the session-name column ("console", "rdp-tcp#N") is
        # a stable literal.
        $fr = @"
 UTILISATEUR           SESSION            ID  ÉTAT    TEMPS INACT TEMPS SESSION
>jsboi                 rdp-tcp#1           2  Actif           2  20/09/2026 12:27
"@
        ConvertFrom-QuserOutput -QuserText $fr | Should -Be 'jsboi'
    }

    It 'parses English console output too' {
        $en = @"
 USERNAME              SESSIONNAME        ID  STATE   IDLE TIME  LOGON TIME
 operator              console             1  Active      none   9/20/2026 8:02 AM
"@
        ConvertFrom-QuserOutput -QuserText $en | Should -Be 'operator'
    }

    It 'returns $null on empty or header-only output' {
        ConvertFrom-QuserOutput -QuserText '' | Should -BeNullOrEmpty
        ConvertFrom-QuserOutput -QuserText 'No User exists for *' | Should -BeNullOrEmpty
    }

    It 'REGRESSION (RDP): falls through an EMPTY Win32_ComputerSystem.UserName to quser' {
        # Measured on the hub: that property reports the CONSOLE session only,
        # and the operator is on RDP, so it comes back empty. Believing it
        # would make the preflight fail forever and the recovery path dead code
        # on the one machine it was written for.
        $id = Get-InteractiveUserId -Probe { '' } -QuserProbe {
            " UTILISATEUR   SESSION      ID  ÉTAT`n>jsboi         rdp-tcp#1     2  Actif"
        }
        $id | Should -Be ("{0}\jsboi" -f $env:COMPUTERNAME)
    }

    It 'prefers the console-session answer when it is available' {
        Get-InteractiveUserId -Probe { 'MACHINE\someone' } -QuserProbe { 'should not be reached' } |
            Should -Be 'MACHINE\someone'
    }

    It 'falls all the way through to the process-owner probe' {
        Get-InteractiveUserId -Probe { '' } -QuserProbe { '' } -ProcessOwnerProbe { 'MACHINE\viaexplorer' } |
            Should -Be 'MACHINE\viaexplorer'
    }

    It 'returns $null when every probe fails or throws (fail-safe)' {
        Get-InteractiveUserId -Probe { throw 'wmi down' } -QuserProbe { throw 'no quser' } -ProcessOwnerProbe { throw 'denied' } |
            Should -BeNullOrEmpty
    }
}

Describe 'Test-EngineRelaunchReady (the no-teardown-without-a-proven-rebuild gate)' {
    BeforeAll {
        $script:okPath  = { param($p) $true }
        $script:okUser  = { 'MACHINE\operator' }   # a full resolver, not one probe
        $script:okReg   = { param($n, $exe, $u) }
        $script:okVerif = { param($n) $true }
        # #176/#205: stage 5 must not leak to the live machine. GUI-running is
        # the non-invoking branch since #205 inverted the execute condition,
        # so $true is what keeps this stub out of the scheduler. ($false would
        # now take the INVOKE path and reach a real Start-ScheduledTask — the
        # inversion silently swapped which value isolates.)
        $script:okDesktop = { $true }
    }

    It 'is Ready when every stage succeeds' {
        $r = Test-EngineRelaunchReady -TaskName 'T' -PathTest $okPath -UserResolver $okUser -Registrar $okReg -Verifier $okVerif -DesktopProbe $okDesktop
        $r.Ready | Should -BeTrue
        $r.Checks | Should -Contain 'register:OK'
        $r.Checks | Should -Contain 'verify:OK'
    }

    It 'refuses when the executable is missing' {
        $r = Test-EngineRelaunchReady -TaskName 'T' -PathTest { param($p) $false } -UserResolver $okUser -Registrar $okReg -Verifier $okVerif
        $r.Ready | Should -BeFalse
        $r.Reason | Should -Match 'executable'
    }

    It 'refuses when no interactive user can be resolved' {
        $r = Test-EngineRelaunchReady -TaskName 'T' -PathTest $okPath -UserResolver { $null } -Registrar $okReg -Verifier $okVerif
        $r.Ready | Should -BeFalse
        $r.Reason | Should -Match 'user'
    }

    It 'REGRESSION (13:18): a registration that THROWS yields Ready=$false, not an assumption' {
        # This is the exact failure that cost the host its engine:
        #   "Register-ScheduledTask: cannot find a parameter named LogonType"
        # thrown AFTER the teardown. Here it is thrown BEFORE, and it is fatal
        # to the decision instead of fatal to the machine.
        $r = Test-EngineRelaunchReady -TaskName 'T' -PathTest $okPath -UserResolver $okUser `
            -Registrar { param($n, $exe, $u) throw 'Cannot find a parameter named LogonType' } -Verifier $okVerif
        $r.Ready | Should -BeFalse
        $r.Checks | Should -Contain 'register:FAILED'
        $r.Reason | Should -Match 'LogonType'
    }

    It 'REGRESSION: a NON-TERMINATING registration error is not read as success' {
        # Found by running the preflight for real, unelevated, on the hub:
        # Register-ScheduledTask emits "Access denied" as a non-terminating
        # error, so the enclosing try/catch never fired and the preflight
        # recorded register:OK for a task that was never created. Only the
        # read-back caught it. A gate must not depend on its own backstop.
        $r = Test-EngineRelaunchReady -TaskName 'T' -PathTest $okPath -UserResolver $okUser `
            -Registrar { param($n, $exe, $u) Write-Error 'Access denied.' } -Verifier $okVerif
        $r.Ready | Should -BeFalse
        $r.Checks | Should -Contain 'register:FAILED'
        $r.Checks | Should -Not -Contain 'register:OK'
    }

    It 'refuses when the task cannot be read back after a "successful" registration' {
        $r = Test-EngineRelaunchReady -TaskName 'T' -PathTest $okPath -UserResolver $okUser -Registrar $okReg -Verifier { param($n) $false }
        $r.Ready | Should -BeFalse
        $r.Checks | Should -Contain 'verify:ABSENT'
    }

    It 'treats an exception from the verifier as not-ready' {
        $r = Test-EngineRelaunchReady -TaskName 'T' -PathTest $okPath -UserResolver $okUser -Registrar $okReg -Verifier { param($n) throw 'rpc down' }
        $r.Ready | Should -BeFalse
    }
}

Describe 'New-EngineRelaunchRegistration (cmdlet surface)' {
    It 'REGRESSION: Register-ScheduledTask has no -LogonType parameter' {
        # The fact the code on main got wrong, pinned directly against the
        # installed cmdlet rather than against a memory of it.
        (Get-Command Register-ScheduledTask).Parameters.Keys | Should -Not -Contain 'LogonType'
        (Get-Command Register-ScheduledTask).Parameters.Keys | Should -Contain 'Principal'
    }

    It 'builds an Interactive principal without admin rights (the corrected shape)' {
        $p = New-ScheduledTaskPrincipal -UserId 'MACHINE\operator' -LogonType Interactive -RunLevel Highest
        $p.LogonType | Should -Be 'Interactive'
    }

    It 'registers the task with Normal priority, no time limit and no battery condition (#1613)' {
        # The scheduler's defaults are priority 7 (BelowNormal, inherited by the
        # whole engine) and a 72 h limit (it would end the engine it relaunched).
        # The assertion reads what is REGISTERED, not what the helper builds: a
        # registration that forgets -Settings gets the defaults back.
        InModuleScope claudish-engine {
            $script:Registered = $null
            Mock Register-ScheduledTask { $script:Registered = $Settings }
            New-EngineRelaunchRegistration -TaskName 'T' -ExecutablePath 'C:\nowhere\x.exe' -UserId 'MACHINE\operator'
            $script:Registered | Should -Not -BeNullOrEmpty
            $script:Registered.Priority | Should -Be 5
            $script:Registered.ExecutionTimeLimit | Should -Be 'PT0S'
            $script:Registered.DisallowStartIfOnBatteries | Should -BeFalse
            $script:Registered.StopIfGoingOnBatteries | Should -BeFalse
        }
    }
}

Describe 'Test-EngineRelaunchReady execute probe (#176)' {
    BeforeAll {
        # A preflight whose first four stages are green by injection, with the
        # execute-probe seams as the only moving parts. Nothing here touches
        # the scheduler (dispatch bound: the logic is proven by injection this
        # cycle; the live exercise is a separate, announced step).
        # $script:InvokeCount witnesses WHETHER the task was invoked at all —
        # AC2's "never" is about the invocation, not just the verdict.
        function Invoke-ReadyPreflight {
            param(
                # Default = GUI ABSENT: since the #205 inversion this is the
                # branch that invokes and measures, which is what the execute
                # scenarios below exercise. GUI-running (the skip branch) is
                # passed explicitly by its own tests.
                [bool]$DesktopRunning = $false,
                # [long], NOT [int]: a real Windows failure code is an HRESULT
                # with the high bit set (2147946720), and an [int] parameter
                # would make this helper throw before the code under test ever
                # ran — the harness sharing the defect it exists to catch.
                [long]$TaskResult = 0,
                [string]$TaskState = 'Running',
                [switch]$StaleRunTime,
                [switch]$NoInfo,
                [switch]$InvokerThrows,
                [switch]$ReaderThrows,
                [switch]$ProbeThrows,
                [int]$TimeoutMs = 400
            )
            $script:InvokeCount = 0
            $runTime = if ($StaleRunTime) { [DateTime]::Now.AddDays(-1) } else { [DateTime]::Now }
            Test-EngineRelaunchReady -PathTest { param($p) $true } `
                -UserId 'PO-2025\jsboige' `
                -Registrar { param($n, $e, $u) 'registered' } `
                -Verifier { param($n) $true } `
                -DesktopProbe {
                    if ($ProbeThrows) { throw 'desktop probe dead' }
                    $DesktopRunning
                } `
                -TaskInvoker {
                    param($n)
                    if ($InvokerThrows) { throw 'scheduler refused' }
                    $script:InvokeCount++
                } `
                -TaskInfoReader {
                    param($n)
                    if ($ReaderThrows) { throw 'reader blew up' }
                    if ($NoInfo) { return $null }
                    [PSCustomObject]@{ LastTaskResult = $TaskResult; LastRunTime = $runTime }
                } `
                -TaskStateReader { param($n) $TaskState } `
                -ExecuteProbeTimeoutMs $TimeoutMs
        }
    }

    It 'AC1: invokes the registered task and reports execute:OK on a clean completion' {
        $r = Invoke-ReadyPreflight -TaskResult 0
        $r.Ready | Should -BeTrue
        $r.Checks | Should -Contain 'execute:OK(result=0)'
        $r.Reason | Should -Match 'executed'
        $script:InvokeCount | Should -Be 1
    }

    It 'AC1: LastTaskResult 267009 (action launched, still running) also counts as executed' {
        # A GUI exe that keeps running leaves 267009 behind: the action
        # demonstrably launched and is alive. That is execution, not failure.
        $r = Invoke-ReadyPreflight -TaskResult 267009
        $r.Ready | Should -BeTrue
        $r.Checks | Should -Contain 'execute:OK(result=267009)'
    }

    It '#205 AC1/AC2: GUI RUNNING => NEVER invokes; the honest SKIPPED verdict, no success claim' {
        # The inversion: invoking with the GUI up is a single-instance FORWARD —
        # it returns 0 having exercised nothing (the false green #205 exists
        # to remove) and spawns a resident renderer child. The guard skips
        # BEFORE the invocation, and the verdict takes the #199 form: Ready
        # (nothing failed) but explicitly not a proof.
        $r = Invoke-ReadyPreflight -DesktopRunning $true
        $r.Ready | Should -BeTrue
        $r.Checks | Should -Contain 'execute:SKIPPED(gui-running)'
        $r.Reason | Should -Match 'no fresh exercise performed'
        $r.Reason | Should -Match 'not re-proven'
        # The success wording is the NEGATED form only: "relaunch path proven"
        # (the definitive claim) must not appear — 'proven' alone can't be the
        # discriminator because "not re-proven" contains it.
        $r.Reason | Should -Not -Match 'relaunch path proven'
        $r.Checks | Should -Not -Contain 'execute:OK(result=0)'
        $script:InvokeCount | Should -Be 0 -Because 'the guard must fire before any invocation'
    }

    It '#205 AC3: the gui-running skip carries Skipped=$true so the caller cannot bill it as measured' {
        # The daily budget (relaunchProbeDate) is consumed by measured verdicts
        # only. The property is the seam the watchdog keys on — without it a
        # skip would consume the day and, on a GUI-autostart machine, certify a
        # daily probe that never measured anything.
        $r = Invoke-ReadyPreflight -DesktopRunning $true
        $r.PSObject.Properties['Skipped'] | Should -Not -BeNullOrEmpty
        [bool]$r.Skipped | Should -BeTrue
    }

    It '#205 AC4 (side 2): GUI ABSENT => the measured path still executes — the guard must not eat the only real measurement' {
        # Pinned from the other side: the guard exists to skip the false-green
        # branch, and the false-green branch only. If it ever skipped the
        # GUI-absent invocation too, this preflight could never measure
        # anything anywhere, and no test would notice.
        $r = Invoke-ReadyPreflight -DesktopRunning $false -TaskResult 0
        $r.Ready | Should -BeTrue
        $r.Checks | Should -Contain 'execute:OK(result=0)'
        $script:InvokeCount | Should -Be 1
        $r.PSObject.Properties['Skipped'] | Should -BeNullOrEmpty -Because 'a measured verdict is not a skip'
    }

    It '#205: a DesktopProbe that THROWS falls toward the MEASURING branch, not the skip' {
        # An unreadable process table must not become a reason to measure
        # nothing: the throw is read as GUI-absent, so the task is invoked and
        # the real behaviour is observed. (The pre-#205 shape skipped here.)
        $r = Invoke-ReadyPreflight -ProbeThrows -TaskResult 0
        $r.Ready | Should -BeTrue
        $r.Checks | Should -Contain 'execute:OK(result=0)'
        $script:InvokeCount | Should -Be 1
    }

    It 'AC3 POSITIVE CONTROL: a deliberately broken action (LastTaskResult=1) is REFUSED' {
        # exit 1 is exactly what a wrong executable path or a policy-blocked
        # action leaves in LastTaskResult. The whole point of #176: a task that
        # registers cleanly and fails on execution must not read as ready.
        $r = Invoke-ReadyPreflight -TaskResult 1
        $r.Ready | Should -BeFalse
        $r.Checks | Should -Contain 'execute:FAILED(result=1)'
        $r.Reason | Should -Match 'execute:'
    }

    It 'REGRESSION (live 2026-09-21): a high-bit failure code is READ, not thrown away' {
        # The first live exercise of #185 (po-2025, 11:02Z) read LastTaskResult
        # 2147946720 and the `[int]` cast THREW, so the check degraded to
        # `execute:ERROR` — "the instrument broke", which is not what the value
        # says. This pins the read against a different high-bit code so the
        # assertion cannot be satisfied by the already-running special case.
        # 0x80070002 = file not found: a real action failure, read as one.
        $r = Invoke-ReadyPreflight -TaskResult 2147942402 -TaskState 'Ready'
        $r.Ready | Should -BeFalse
        $r.Checks | Should -Contain 'execute:FAILED(result=2147942402)'
        $r.Checks | Should -Not -Contain 'execute:ERROR'
        $r.Reason | Should -Match '0x80070002'
    }

    It 'a refusal beside a LIVE instance is no-fresh-exercise, never a FAILED' {
        # 0x800710E0 with the task's instance still Running: the scheduler
        # refused a second start because the GUI the previous launch produced is
        # alive. Nothing was exercised and nothing failed — asserting Ready here
        # would claim a proof this run never performed, and FAILED would raise a
        # daily alarm on a healthy host.
        $r = Invoke-ReadyPreflight -TaskResult 2147946720 -TaskState 'Running'
        $r.Ready | Should -BeTrue
        $r.Checks | Should -Contain 'execute:SKIPPED(already-running)'
        $r.Reason | Should -Match 'no fresh exercise'
        $r.Reason | Should -Not -Match 'executed'
    }

    It 'the SAME code with no live instance is a FAILED — the mapping cannot swallow it' {
        # The state guard is the whole reason the special case above is safe: a
        # refusal we cannot attribute to an already-running instance is a real
        # refusal and must stay a failure.
        $r = Invoke-ReadyPreflight -TaskResult 2147946720 -TaskState 'Ready'
        $r.Ready | Should -BeFalse
        $r.Checks | Should -Contain 'execute:FAILED(result=2147946720)'
        $r.Checks | Should -Not -Contain 'execute:SKIPPED(already-running)'
    }

    It 'AC3: a task that never ran (stale LastRunTime) is refused, not assumed' {
        $r = Invoke-ReadyPreflight -StaleRunTime
        $r.Ready | Should -BeFalse
        $r.Checks | Should -Contain 'execute:STALE'
        $r.Reason | Should -Match 'STALE|never advanced'
    }

    It 'AC3: a reader that returns nothing is not-ready (NO-INFO), never a guess' {
        $r = Invoke-ReadyPreflight -NoInfo
        $r.Ready | Should -BeFalse
        $r.Checks | Should -Contain 'execute:NO-INFO'
    }

    It 'AC4 + fail-safe: an invoker that THROWS yields execute:ERROR, and the preflight never throws' {
        $r = Invoke-ReadyPreflight -InvokerThrows
        $r.Ready | Should -BeFalse
        $r.Checks | Should -Contain 'execute:ERROR'
        $r.Reason | Should -Match 'execute:'
    }

    It 'AC4 + fail-safe: a reader that THROWS is execute:ERROR, not a crash' {
        $r = Invoke-ReadyPreflight -ReaderThrows
        $r.Ready | Should -BeFalse
        $r.Checks | Should -Contain 'execute:ERROR'
    }
}

Describe 'Get-WedgeDecision (pure decision table)' {
    BeforeAll {
        # Shorthand: a fully-armed, three-probe call with only the interesting
        # inputs varying. Opt-in defaults to $true because the gate has its own
        # dedicated tests — leaving it implicit everywhere would mean every
        # other test passed for the same, uninteresting reason.
        #
        # It lives in BeforeAll, not directly in the Describe: Pester runs the
        # Describe body in its DISCOVERY phase, and a function declared there is
        # gone by the time an It runs.
        function Invoke-Decision {
            param($V6, $V4, $Serving, $Listening = $true, $Wedge = 0, $OptIn = $true)
            Get-WedgeDecision -LoopbackV6Healthy $V6 -LoopbackV4Healthy $V4 `
                -ServingHealthy $Serving -LoopbackListening $Listening `
                -ConsecutiveWedge $Wedge -OptIn $OptIn
        }
    }

    It 'AC5: the gate is off by default — a machine that did not opt in is not measured' {
        $d = Invoke-Decision -V6 $false -V4 $true -Serving $true -Wedge 5 -OptIn $false
        $d.Action | Should -Be 'none'
        $d.Signature | Should -Be 'disabled'
        $d.Reason | Should -Match 'not enabled'
    }

    It 'AC5: the gate is proven in the other direction too — opted in, the same inputs escalate' {
        # A gate tested in one direction only proves the code can say no.
        $d = Invoke-Decision -V6 $false -V4 $true -Serving $true -Wedge 5 -OptIn $true
        $d.Action | Should -Be 'escalate'
    }

    It 'does nothing and resets when [::1] answers' {
        $d = Invoke-Decision -V6 $true -V4 $true -Serving $true -Wedge 1
        $d.Action | Should -Be 'none'
        $d.Signature | Should -Be 'healthy'
        $d.Wedge | Should -Be 0
    }

    It 'DISCRIMINANT: [::1] dead while 127.0.0.1 answers is a WEDGE' {
        $d = Invoke-Decision -V6 $false -V4 $true -Serving $false -Wedge 1
        $d.Signature | Should -Be 'wedge'
        $d.Action | Should -Be 'escalate'
    }

    It 'DISCRIMINANT: [::1] dead while only the LAN answers is a WEDGE' {
        $d = Invoke-Decision -V6 $false -V4 $false -Serving $true -Wedge 1
        $d.Signature | Should -Be 'wedge'
    }

    It 'DISCRIMINANT: all three families dead is the HUB, not a wedge' {
        # The mirror image of the 2026-09-20 mistake. Calling this a wedge would
        # send an operator hunting the forwarder during an ordinary outage, and
        # the hang/restart path — which CAN fix it — would never run.
        $d = Invoke-Decision -V6 $false -V4 $false -Serving $false -Wedge 1
        $d.Action | Should -Be 'none'
        $d.Signature | Should -Be 'hub-down'
        $d.Reason | Should -Match 'hang path'
    }

    It 'fails safe when no [::1] listener is visible (mirrored: "not visible" is not "not serving")' {
        $d = Invoke-Decision -V6 $false -V4 $true -Serving $true -Listening $false -Wedge 5
        $d.Action | Should -Be 'none'
        $d.Signature | Should -Be 'inconclusive'
    }

    It 'arms on the first sighting without escalating (1 of 2)' {
        $d = Invoke-Decision -V6 $false -V4 $true -Serving $true -Wedge 0
        $d.Action | Should -Be 'arm'
        $d.Wedge | Should -Be 1
    }

    It 'CORE GUARD: the terminal verdict is escalate — no input produces an actuator' {
        # Exhaustive over every boolean combination and a range of counters.
        # There must be no reachable verdict past 'escalate': #172 AC4, and the
        # reason 13:18 happened at all. This is the test that must fail if
        # anyone ever adds a fifth action.
        foreach ($v6 in @($true, $false)) {
        foreach ($v4 in @($true, $false)) {
        foreach ($sv in @($true, $false)) {
        foreach ($li in @($true, $false)) {
        foreach ($oi in @($true, $false)) {
        foreach ($wc in @(0, 1, 2, 17)) {
            $d = Invoke-Decision -V6 $v6 -V4 $v4 -Serving $sv -Listening $li -Wedge $wc -OptIn $oi
            $d.Action | Should -BeIn @('none', 'arm', 'escalate')
            $d.Reason | Should -Not -BeNullOrEmpty
            $d.Signature | Should -BeIn @('disabled', 'healthy', 'hub-down', 'inconclusive', 'wedge')
        }}}}}}
    }

    It 'REGRESSION: a confirmed wedge says container restarts cannot fix it' {
        # The operative fact. 13 restarts were attempted because nothing told
        # the operator they were useless; the escalation must carry that.
        $d = Invoke-Decision -V6 $false -V4 $true -Serving $true -Wedge 1
        $d.Reason | Should -Match 'CANNOT fix'
        $d.Reason | Should -Match 'host reboot'
    }
}

Describe 'Test-GuiZombieKillOptIn (#530 gap 1: the kill consent, same semantics, its own file)' {
    It 'absent file, empty file and wrong token are all inert — only the exact token arms the kill' {
        Test-GuiZombieKillOptIn -ClaudishHome $TestDrive | Should -BeFalse
        Set-Content -Path (Join-Path $TestDrive (Get-GuiZombieKillOptInFileName)) -Value '' -NoNewline
        Test-GuiZombieKillOptIn -ClaudishHome $TestDrive | Should -BeFalse
        Set-Content -Path (Join-Path $TestDrive (Get-GuiZombieKillOptInFileName)) -Value 'yes please' -NoNewline
        Test-GuiZombieKillOptIn -ClaudishHome $TestDrive | Should -BeFalse
        Set-Content -Path (Join-Path $TestDrive (Get-GuiZombieKillOptInFileName)) -Value "  enabled `n"
        Test-GuiZombieKillOptIn -ClaudishHome $TestDrive | Should -BeTrue
    }

    It 'is a SEPARATE consent from the wedge watch and the relaunch preflight — one consent never carries another' {
        $drive = Join-Path $TestDrive ([guid]::NewGuid().ToString('n'))
        New-Item -ItemType Directory -Path $drive -Force | Out-Null
        # The preflight's token present: arms the preflight, NOT the kill.
        Set-Content -Path (Join-Path $drive (Get-RelaunchPreflightOptInFileName)) -Value 'enabled'
        Test-RelaunchPreflightOptIn -ClaudishHome $drive | Should -BeTrue
        Test-GuiZombieKillOptIn -ClaudishHome $drive | Should -BeFalse
        # And the kill's own file arms only the kill.
        Set-Content -Path (Join-Path $drive (Get-GuiZombieKillOptInFileName)) -Value 'enabled'
        Remove-Item (Join-Path $drive (Get-RelaunchPreflightOptInFileName)) -Force
        Test-RelaunchPreflightOptIn -ClaudishHome $drive | Should -BeFalse
        Test-GuiZombieKillOptIn -ClaudishHome $drive | Should -BeTrue
    }
}

Describe 'Test-ProactiveRestartPaused (#1788: the elective restart pause, same semantics, its own file)' {
    # One TestDrive for the WHOLE file, not one per It (measured on 6.1.0 and
    # 6.2.0): a pause file one It leaves behind is still there for the next,
    # and a directory cannot replace it. Every test here reads its OWN home.
    BeforeAll {
        function New-PauseHome([string]$Root) {
            $h = Join-Path $Root ([guid]::NewGuid().ToString('n'))
            New-Item -ItemType Directory -Path $h -Force | Out-Null
            return $h
        }
    }

    It 'absent file, empty file and wrong token are all inert — only the exact token pauses the restart' {
        $home2 = New-PauseHome -Root $TestDrive
        Test-ProactiveRestartPaused -ClaudishHome $home2 | Should -BeFalse
        Set-Content -Path (Join-Path $home2 (Get-ProactiveRestartPausedFileName)) -Value '' -NoNewline
        Test-ProactiveRestartPaused -ClaudishHome $home2 | Should -BeFalse
        # The file NAME says "paused": its content still carries the token.
        Set-Content -Path (Join-Path $home2 (Get-ProactiveRestartPausedFileName)) -Value 'paused' -NoNewline
        Test-ProactiveRestartPaused -ClaudishHome $home2 | Should -BeFalse
        Set-Content -Path (Join-Path $home2 (Get-ProactiveRestartPausedFileName)) -Value "  enabled `n"
        Test-ProactiveRestartPaused -ClaudishHome $home2 | Should -BeTrue
    }

    It 'is a SEPARATE consent from the three others — none of them pauses the restart, and it arms none of them' {
        $drive = New-PauseHome -Root $TestDrive
        Set-Content -Path (Join-Path $drive (Get-ClaudishOptInFileName)) -Value 'enabled'
        Set-Content -Path (Join-Path $drive (Get-RelaunchPreflightOptInFileName)) -Value 'enabled'
        Set-Content -Path (Join-Path $drive (Get-GuiZombieKillOptInFileName)) -Value 'enabled'
        Test-ProactiveRestartPaused -ClaudishHome $drive | Should -BeFalse
        # And the pause's own file pauses the restart ONLY.
        Set-Content -Path (Join-Path $drive (Get-ProactiveRestartPausedFileName)) -Value 'enabled'
        Test-ProactiveRestartPaused -ClaudishHome $drive | Should -BeTrue
        Remove-Item (Join-Path $drive (Get-ClaudishOptInFileName)) -Force
        Remove-Item (Join-Path $drive (Get-RelaunchPreflightOptInFileName)) -Force
        Remove-Item (Join-Path $drive (Get-GuiZombieKillOptInFileName)) -Force
        Test-WedgeWatchOptIn -ClaudishHome $drive | Should -BeFalse
        Test-RelaunchPreflightOptIn -ClaudishHome $drive | Should -BeFalse
        Test-GuiZombieKillOptIn -ClaudishHome $drive | Should -BeFalse
        Test-ProactiveRestartPaused -ClaudishHome $drive | Should -BeTrue
    }

    It 'names its own file: one declared name, distinct from the other three' {
        (Get-ProactiveRestartPausedFileName) | Should -Be 'proactive-restart.paused'
        # Every call in its own parentheses: 5.1 refuses a bare call followed by
        # a comma inside @( ) ("argument manquant dans la liste de parametres").
        $names = @((Get-ClaudishOptInFileName), (Get-RelaunchPreflightOptInFileName), (Get-GuiZombieKillOptInFileName), (Get-ProactiveRestartPausedFileName))
        @($names | Sort-Object -Unique).Count | Should -Be 4
    }

    It 'a pause file LOCKED by another process is not read as absent: the reader throws - a released one pauses again' {
        $home2 = New-PauseHome -Root $TestDrive
        $path = Join-Path $home2 (Get-ProactiveRestartPausedFileName)
        Set-Content -Path $path -Value 'enabled' -NoNewline
        # A REAL lock, held across the read (no sharing at all), and the
        # module's own reader: nothing is mocked here. Found in the review
        # of #1789 - the shared consent reader answers $false for this file.
        $lock = [System.IO.File]::Open($path, [System.IO.FileMode]::Open, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::None)
        try {
            { Test-ProactiveRestartPaused -ClaudishHome $home2 } | Should -Throw -ExceptionType ([System.IO.IOException])
        } finally {
            $lock.Dispose()
        }
        # The lock released, the same file pauses again: nothing was cached.
        Test-ProactiveRestartPaused -ClaudishHome $home2 | Should -BeTrue
    }

    It 'a directory where the pause file should be is not read as absent either' {
        $home2 = New-PauseHome -Root $TestDrive
        New-Item -ItemType Directory -Path (Join-Path $home2 (Get-ProactiveRestartPausedFileName)) -Force | Out-Null
        $thrown = $null
        try { $null = Test-ProactiveRestartPaused -ClaudishHome $home2 } catch { $thrown = $_.Exception }
        # Thrown, and NOT as "no such file": the only error the reader swallows.
        $null -eq $thrown | Should -BeFalse
        $thrown | Should -Not -BeOfType ([System.Management.Automation.ItemNotFoundException])
    }

    It 'the contrast that forces the own reader: the SHARED consent reader answers "not armed" for the same locked file - and is not changed' {
        # Right for a consent that arms a gesture, wrong for a file that
        # suspends one: this is the reader the pause must never go through.
        $home2 = New-PauseHome -Root $TestDrive
        $path = Join-Path $home2 (Get-ProactiveRestartPausedFileName)
        Set-Content -Path $path -Value 'enabled' -NoNewline
        $lock = [System.IO.File]::Open($path, [System.IO.FileMode]::Open, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::None)
        try {
            Test-ClaudishOptIn -ClaudishHome $home2 -FileName (Get-ProactiveRestartPausedFileName) | Should -BeFalse
        } finally {
            $lock.Dispose()
        }
        Test-ClaudishOptIn -ClaudishHome $home2 -FileName (Get-ProactiveRestartPausedFileName) | Should -BeTrue
    }

    It 'has its OWN reader: no route through the shared consent reader, and "no such file" is the only error it swallows' {
        $t = $null
        $e = $null
        $ast = [System.Management.Automation.Language.Parser]::ParseFile($script:ModulePath, [ref]$t, [ref]$e)
        $fn = @($ast.FindAll({ param($n)
            $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq 'Test-ProactiveRestartPaused'
        }, $true))
        $fn.Count | Should -Be 1
        $shared = @($fn[0].FindAll({ param($n)
            $n -is [System.Management.Automation.Language.CommandAst] -and $n.GetCommandName() -eq 'Test-ClaudishOptIn'
        }, $true))
        $shared.Count | Should -Be 0
        # One catch clause, one type: the error that means "absent". Every
        # other read failure leaves the function.
        $catches = @($fn[0].FindAll({ param($n) $n -is [System.Management.Automation.Language.CatchClauseAst] }, $true))
        $catches.Count | Should -Be 1
        $catches[0].CatchTypes.Count | Should -Be 1
        $catches[0].CatchTypes[0].TypeName.FullName | Should -Be 'System.Management.Automation.ItemNotFoundException'
    }
}

Describe 'Get-EngineZombieDecision (pure decision table, #530 gap 1)' {
    # Pure function: every input injected, no I/O. The wiring (probes, state
    # persistence, consent) is pinned in claudish-watchdog-relaunch.Tests.ps1;
    # this Describe pins the verdict table itself, same split as Get-WedgeDecision.
    It 'engine healthy: none, streak reset, never a kill' {
        $d = Get-EngineZombieDecision -EngineUp $true -GuiPresent $true -ConsecutiveZombie 2 -KillArmed $true
        $d.Action | Should -Be 'none'
        $d.Streak | Should -Be 0
        $d.Kill | Should -BeFalse
    }

    It 'engine down, GUI absent: none — the relaunch path owns it, not a zombie' {
        $d = Get-EngineZombieDecision -EngineUp $false -GuiPresent $false -ConsecutiveZombie 2 -KillArmed $true
        $d.Action | Should -Be 'none'
        $d.Streak | Should -Be 0
        $d.Kill | Should -BeFalse
        $d.Reason | Should -Match 'relaunch path owns'
    }

    It 'below threshold: arm, counted, no kill even with consent present' {
        $d = Get-EngineZombieDecision -EngineUp $false -GuiPresent $true -ConsecutiveZombie 1 -KillArmed $true
        $d.Action | Should -Be 'arm'
        $d.Streak | Should -Be 2
        $d.Kill | Should -BeFalse
        $d.Reason | Should -Match '2/3'
    }

    It 'at threshold without consent: escalate, Kill stays false — detection only' {
        $d = Get-EngineZombieDecision -EngineUp $false -GuiPresent $true -ConsecutiveZombie 2 -KillArmed $false
        $d.Action | Should -Be 'escalate'
        $d.Streak | Should -Be 3
        $d.Kill | Should -BeFalse
    }

    It 'at threshold with consent: escalate AND Kill true — the only branch that may act' {
        $d = Get-EngineZombieDecision -EngineUp $false -GuiPresent $true -ConsecutiveZombie 2 -KillArmed $true
        $d.Action | Should -Be 'escalate'
        $d.Streak | Should -Be 3
        $d.Kill | Should -BeTrue
    }

    It 'the threshold is a parameter, not a constant — the boundary belongs to the caller' {
        $d = Get-EngineZombieDecision -EngineUp $false -GuiPresent $true -ConsecutiveZombie 0 -ZombieThreshold 1
        $d.Action | Should -Be 'escalate'
        $d.Streak | Should -Be 1
    }
}

Describe 'Static guardrails over scripts/' {
    It 'REGRESSION: no script passes -LogonType to Register-ScheduledTask' {
        # Pins the defect tree-wide, not just in the module that fixed it.
        #
        # This walks the AST rather than grepping the text, deliberately. The
        # first draft of this test was a regex, and it reported three offenders:
        # the one real call plus this file and the module, which merely DISCUSS
        # the defect in prose. An instrument that cannot tell a call from a
        # comment about a call produces exactly the wrong-but-plausible number
        # this repo has been bitten by before (counting armed cascades by name,
        # reading an empty TCP table as a verdict). The AST sees commands.
        $offenders = @()
        Get-ChildItem -Path $script:ScriptsRoot -Filter '*.ps*1' -Recurse -File | ForEach-Object {
            $tokens = $null; $errs = $null
            $ast = [System.Management.Automation.Language.Parser]::ParseFile($_.FullName, [ref]$tokens, [ref]$errs)
            $calls = $ast.FindAll({
                param($n)
                $n -is [System.Management.Automation.Language.CommandAst] -and
                $n.GetCommandName() -eq 'Register-ScheduledTask'
            }, $true)
            foreach ($call in $calls) {
                $params = $call.CommandElements |
                    Where-Object { $_ -is [System.Management.Automation.Language.CommandParameterAst] } |
                    ForEach-Object { $_.ParameterName }
                if ($params -contains 'LogonType') { $offenders += ('{0}:{1}' -f $_.Name, $call.Extent.StartLineNumber) }
            }
        }
        $offenders | Should -BeNullOrEmpty
    }

    It 'the AST offender-detector actually detects (positive control)' {
        # A guard that matches nothing passes for the wrong reason. Same role as
        # the 24 controller.close() hits that prove the never-hang filter still
        # matches something.
        $tokens = $null; $errs = $null
        $bad = [System.Management.Automation.Language.Parser]::ParseInput(
            'Register-ScheduledTask -TaskName T -Action $a -User "x\y" -LogonType Interactive -Force',
            [ref]$tokens, [ref]$errs)
        $calls = $bad.FindAll({
            param($n)
            $n -is [System.Management.Automation.Language.CommandAst] -and
            $n.GetCommandName() -eq 'Register-ScheduledTask'
        }, $true)
        $calls.Count | Should -Be 1
        ($calls[0].CommandElements |
            Where-Object { $_ -is [System.Management.Automation.Language.CommandParameterAst] } |
            ForEach-Object { $_.ParameterName }) | Should -Contain 'LogonType'
    }

    It 'AC4: the wedge detection path contains no actuator' {
        # jsboige/claudish#172 AC4, made executable: "a reviewer must be able to
        # grep the diff and find no Restart-*, no Stop-*, no -Verb RunAs".
        #
        # Scoped to the wedge functions rather than the whole file, because the
        # watchdog legitimately restarts the CONTAINER on the hang path — that
        # predates all of this and is the correct remedy for a hang. What must
        # never appear is an actuator on the WEDGE path, where no restart helps.
        # The scope is stated so the number cannot go stale silently.
        $wdPath = Join-Path $script:ScriptsRoot 'claudish-watchdog.ps1'
        $tokens = $null; $errs = $null
        $ast = [System.Management.Automation.Language.Parser]::ParseFile($wdPath, [ref]$tokens, [ref]$errs)

        $wedgeFns = $ast.FindAll({
            param($n)
            $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and
            $n.Name -match 'Wedge'
        }, $true)
        $wedgeFns.Count | Should -BeGreaterThan 0 -Because 'the guard must have something to guard'

        $offenders = @()
        foreach ($fn in $wedgeFns) {
            foreach ($call in $fn.FindAll({
                param($n) $n -is [System.Management.Automation.Language.CommandAst]
            }, $true)) {
                $name = $call.GetCommandName()
                if ($name -and ($name -match '^(Restart-|Stop-)' -or $name -eq 'wsl.exe' -or $name -eq 'wsl')) {
                    $offenders += ('{0}:{1} {2}' -f $fn.Name, $call.Extent.StartLineNumber, $name)
                }
                $flags = $call.CommandElements |
                    Where-Object { $_ -is [System.Management.Automation.Language.CommandParameterAst] } |
                    ForEach-Object { $_.ParameterName }
                if ($flags -contains 'Verb') { $offenders += ('{0}:{1} -Verb' -f $fn.Name, $call.Extent.StartLineNumber) }
            }
            # `docker stop` is not a Stop-* cmdlet — it is an external command
            # whose actuator lives in its argument, which an AST command-name
            # check walks straight past.
            if ($fn.Extent.Text -match 'docker\s+(stop|restart|kill)') {
                $offenders += ('{0}: docker stop/restart/kill' -f $fn.Name)
            }
        }
        $offenders | Should -BeNullOrEmpty
    }

    It 'AC4: the actuator detector actually detects (positive control)' {
        # Without this, deleting the wedge functions would make the guard above
        # pass for the wrong reason.
        $tokens = $null; $errs = $null
        $bad = [System.Management.Automation.Language.Parser]::ParseInput(
            'function Invoke-WedgeThing { Stop-Service com.docker.service -Force; docker stop c }',
            [ref]$tokens, [ref]$errs)
        $fn = $bad.FindAll({
            param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst]
        }, $true)[0]

        $hits = @($fn.FindAll({
            param($n) $n -is [System.Management.Automation.Language.CommandAst]
        }, $true) | Where-Object { $_.GetCommandName() -match '^(Restart-|Stop-)' })
        $hits.Count | Should -BeGreaterThan 0
        $fn.Extent.Text | Should -Match 'docker\s+(stop|restart|kill)'
    }

    It 'AC3 (#185): the healthy-cycle relaunch-preflight path contains no actuator' {
        # jsboige/claudish#185 AC3, same rules as the wedge guard above, plus
        # the watchdog's own engine entry points: calling
        # Invoke-ClaudishDrainedRestart or Start-DockerEngine from the
        # preflight watch would be an engine action by indirection. The probe
        # deliberately MAY register and invoke the ClaudishEngineRelaunch task
        # (that is the measurement), which launches a GUI exe — a launch is
        # not a teardown and is not in the forbidden set.
        $wdPath = Join-Path $script:ScriptsRoot 'claudish-watchdog.ps1'
        $tokens = $null; $errs = $null
        $ast = [System.Management.Automation.Language.Parser]::ParseFile($wdPath, [ref]$tokens, [ref]$errs)

        $fns = $ast.FindAll({
            param($n)
            $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and
            $n.Name -match 'RelaunchPreflight'
        }, $true)
        $fns.Count | Should -BeGreaterThan 0 -Because 'the guard must have something to guard'

        $offenders = @()
        foreach ($fn in $fns) {
            foreach ($call in $fn.FindAll({
                param($n) $n -is [System.Management.Automation.Language.CommandAst]
            }, $true)) {
                $name = $call.GetCommandName()
                if ($name -and ($name -match '^(Restart-|Stop-)' -or $name -eq 'wsl.exe' -or $name -eq 'wsl' -or
                    $name -eq 'Invoke-ClaudishDrainedRestart' -or $name -eq 'Start-DockerEngine')) {
                    $offenders += ('{0}:{1} {2}' -f $fn.Name, $call.Extent.StartLineNumber, $name)
                }
                $flags = $call.CommandElements |
                    Where-Object { $_ -is [System.Management.Automation.Language.CommandParameterAst] } |
                    ForEach-Object { $_.ParameterName }
                if ($flags -contains 'Verb') { $offenders += ('{0}:{1} -Verb' -f $fn.Name, $call.Extent.StartLineNumber) }
            }
            if ($fn.Extent.Text -match 'docker\s+(stop|restart|kill)') {
                $offenders += ('{0}: docker stop/restart/kill' -f $fn.Name)
            }
        }
        $offenders | Should -BeNullOrEmpty
    }

    It 'AC3 (#185): the preflight actuator detector actually detects (positive control)' {
        # Without this, deleting the preflight watch would make the guard above
        # pass for the wrong reason — the same discipline as the wedge guard.
        $tokens = $null; $errs = $null
        $bad = [System.Management.Automation.Language.Parser]::ParseInput(
            'function Invoke-RelaunchPreflightBad { Invoke-ClaudishDrainedRestart -Reason x; Stop-Service com.docker.service -Force; docker stop c }',
            [ref]$tokens, [ref]$errs)
        $fn = $bad.FindAll({
            param($n)
            $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and
            $n.Name -match 'RelaunchPreflight'
        }, $true)[0]

        $hits = @($fn.FindAll({
            param($n) $n -is [System.Management.Automation.Language.CommandAst]
        }, $true) | Where-Object {
            $_.GetCommandName() -match '^(Restart-|Stop-)' -or $_.GetCommandName() -eq 'Invoke-ClaudishDrainedRestart'
        })
        $hits.Count | Should -BeGreaterThan 0
        $fn.Extent.Text | Should -Match 'docker\s+(stop|restart|kill)'
    }

    It 'AC4 (#530 gap 1): the zombie-watch path contains no actuator except the consent-gated GUI kill' {
        # The zombie DETECTION is detector-only like the wedge path. The KILL
        # half ships deliberately (#530): behind gui-zombie-kill.enabled
        # consent, Stop-Process on "Docker Desktop" ONLY — never the service,
        # never docker, never wsl, never a restart of anything. The guard
        # encodes exactly that contract: the wedge guard's whole forbidden set
        # stays forbidden across BOTH files (watchdog + psm1, since the
        # decision table lives in the module), and Stop-* is allowed only as
        # Stop-Process naming "Docker Desktop".
        $zombieFnCount = 0
        $offenders = @()
        foreach ($file in @(
            (Join-Path $script:ScriptsRoot 'claudish-watchdog.ps1'),
            (Join-Path $script:ScriptsRoot 'lib\claudish-engine.psm1')
        )) {
            $tokens = $null; $errs = $null
            $ast = [System.Management.Automation.Language.Parser]::ParseFile($file, [ref]$tokens, [ref]$errs)
            $fns = $ast.FindAll({
                param($n)
                $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and
                $n.Name -match 'Zombie'
            }, $true)
            $zombieFnCount += @($fns).Count
            foreach ($fn in $fns) {
                foreach ($call in $fn.FindAll({
                    param($n) $n -is [System.Management.Automation.Language.CommandAst]
                }, $true)) {
                    $name = $call.GetCommandName()
                    if (-not $name) { continue }
                    if ($name -match '^(Restart-|Stop-)' -or (Test-ForbiddenActuatorName $name) -or
                        $name -eq 'Invoke-ClaudishDrainedRestart' -or $name -eq 'Start-DockerEngine') {
                        # The one sanctioned exception: the consent-gated GUI kill.
                        if (Test-ZombieGuiKillAst $call) { continue }
                        $offenders += ('{0}:{1}:{2} {3}' -f (Split-Path $file -Leaf), $fn.Name, $call.Extent.StartLineNumber, $name)
                    }
                    $flags = $call.CommandElements |
                        Where-Object { $_ -is [System.Management.Automation.Language.CommandParameterAst] } |
                        ForEach-Object { $_.ParameterName }
                    if ($flags -contains 'Verb') {
                        $offenders += ('{0}:{1}:{2} -Verb' -f (Split-Path $file -Leaf), $fn.Name, $call.Extent.StartLineNumber)
                    }
                }
                if ($fn.Extent.Text -match 'docker\s+(stop|restart|kill)') {
                    $offenders += ('{0}:{1}: docker stop/restart/kill' -f (Split-Path $file -Leaf), $fn.Name)
                }
            }
        }
        $zombieFnCount | Should -BeGreaterThan 0 -Because 'the guard must have something to guard'
        $offenders | Should -BeNullOrEmpty
    }

    It 'the zombie actuator detector actually detects (positive control)' {
        # Without this, deleting the zombie functions would make the guard above
        # pass for the wrong reason — same discipline as the wedge/preflight
        # guards. Four offender shapes, one per way the contract can break, each
        # named after the review that found it: a Stop-Service (forbidden
        # outright), a Stop-Process on anything but the GUI, **M6** a -Name list
        # that names the GUI and the service together, and **M8** taskkill,
        # which sat in NO forbidden set at all.
        $tokens = $null; $errs = $null
        $bad = [System.Management.Automation.Language.Parser]::ParseInput(@'
function Invoke-ZombieBad {
    Stop-Service com.docker.service -Force
    Stop-Process -Name "com.docker.backend"
    Stop-Process -Name "Docker Desktop","com.docker.service"
    taskkill /IM "Docker Desktop.exe" /F
}
'@, [ref]$tokens, [ref]$errs)
        $fn = $bad.FindAll({
            param($n)
            $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and
            $n.Name -match 'Zombie'
        }, $true)[0]

        $hits = @($fn.FindAll({
            param($n) $n -is [System.Management.Automation.Language.CommandAst]
        }, $true) | Where-Object {
            $n = $_.GetCommandName()
            $n -and (($n -match '^(Restart-|Stop-)') -or (Test-ForbiddenActuatorName $n)) -and
            -not (Test-ZombieGuiKillAst $_)
        })
        $hits.Count | Should -Be 4
    }

    It 'the sanctioned GUI kill is ONE bare value — an array or a second name is an offender' {
        # The negative half of the pair above, and the exact reading of the
        # review: `-Name` must carry exactly one argument, a bare string
        # constant 'Docker Desktop'. A single-element array, a variable, or any
        # second value is refused — the contract is "the GUI, alone".
        $tokens = $null; $errs = $null
        $src = @'
function Invoke-ZombieShapes {
    Stop-Process -Name "Docker Desktop"
    Stop-Process -Name @("Docker Desktop")
    Stop-Process -Name $procName
    Stop-Process -Name "Docker Desktop","com.docker.service"
    stop-process -Name 'Docker Desktop'
}
'@
        $ast = [System.Management.Automation.Language.Parser]::ParseInput($src, [ref]$tokens, [ref]$errs)
        $fn = $ast.FindAll({
            param($n)
            $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and
            $n.Name -match 'Zombie'
        }, $true)[0]
        $calls = @($fn.FindAll({
            param($n) $n -is [System.Management.Automation.Language.CommandAst]
        }, $true))
        $calls.Count | Should -Be 5
        @($calls | Where-Object { Test-ZombieGuiKillAst $_ }).Count | Should -Be 2  # the two bare single-value forms
    }

    It 'AC1: no probe path names localhost' {
        # pwsh 7 falls back IPv6->IPv4 fast enough that a `localhost` probe
        # reports healthy straight through the wedge it exists to catch. The
        # probe and the client must see the same network.
        $wdPath = Join-Path $script:ScriptsRoot 'claudish-watchdog.ps1'
        $tokens = $null; $errs = $null
        $ast = [System.Management.Automation.Language.Parser]::ParseFile($wdPath, [ref]$tokens, [ref]$errs)
        $fn = $ast.FindAll({
            param($n)
            $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and
            $n.Name -eq 'Invoke-LoopbackWedgeWatch'
        }, $true)
        $fn.Count | Should -Be 1
        # Strip comments: the prose explains WHY localhost is forbidden, and an
        # instrument that cannot tell a call from a comment about a call is the
        # exact failure this suite already has a scar from.
        $code = ($fn[0].Extent.Text -split "`n" | Where-Object { $_ -notmatch '^\s*#' }) -join "`n"
        $code | Should -Not -Match 'localhost'
    }

    It 'the watchdog gates the wedge watch on the explicit opt-in helper, not on a string comparison' {
        $wd = Get-Content -LiteralPath (Join-Path $script:ScriptsRoot 'claudish-watchdog.ps1') -Raw
        if ($wd -match 'Get-WedgeDecision') {
            $wd | Should -Match 'Test-WedgeWatchOptIn'
            $wd | Should -Not -Match 'Invoke-EngineWedgeRecovery'
        }
    }

    It 'REGRESSION (5.1): every scheduled-task script parses under THIS interpreter' {
        # The scheduled tasks invoke `powershell -ExecutionPolicy Bypass -File`,
        # which is Windows PowerShell 5.1 — NOT pwsh 7. A pwsh-7-only construct
        # (`??`, `?.`, ternary) in any of these files is a parse failure that
        # occurs only in production, on a machine nobody is watching, and takes
        # the watchdog out entirely. It is the same shape of defect as the
        # HTTP 400 one: correct under the interpreter used for development,
        # broken under the interpreter used for the job. Run this suite under
        # BOTH interpreters — under 5.1 it is the assertion that matters.
        $errors = @()
        foreach ($rel in $script:ScheduledTaskScripts) {
            $path = Join-Path $script:ScriptsRoot $rel
            $path | Should -Exist
            $e = $null; $t = $null
            [System.Management.Automation.Language.Parser]::ParseFile($path, [ref]$t, [ref]$e) | Out-Null
            if ($e -and $e.Count -gt 0) { $errors += ('{0}: {1}' -f $rel, $e[0].Message) }
        }
        $errors | Should -BeNullOrEmpty
    }

    It 'every other script in scripts/ parses, except the documented pwsh-7-only ones' {
        # The pwsh-7-only list is EMPTY since #72 g2 (CaptureUtils.psm1's `??`
        # sites removed — the module parses under both interpreters). It stays
        # as the mechanism for a future interactive tool that genuinely needs
        # PS7 syntax, which is a supported choice — and a different thing from
        # an unattended scheduled task. The exclusion remains scoped to 5.1
        # only, so under pwsh 7 no file can ever hide from the assertion.
        $skip = if ($PSVersionTable.PSVersion.Major -lt 7) { $script:Pwsh7OnlyScripts } else { @() }
        $errors = @()
        Get-ChildItem -Path $script:ScriptsRoot -Filter '*.ps*1' -Recurse -File |
            Where-Object { $skip -notcontains $_.Name } | ForEach-Object {
                $e = $null; $t = $null
                [System.Management.Automation.Language.Parser]::ParseFile($_.FullName, [ref]$t, [ref]$e) | Out-Null
                if ($e -and $e.Count -gt 0) { $errors += ('{0}: {1}' -f $_.Name, $e[0].Message) }
            }
        $errors | Should -BeNullOrEmpty
    }

    It 'the pwsh-7-only list is accurate and not a dumping ground' {
        # A skip list nobody maintains grows until it covers the file that
        # actually broke. Under pwsh 7 every listed file must parse (proving the
        # entry is about interpreter version, not about a real syntax error),
        # and no scheduled-task script may ever appear on it.
        foreach ($name in $script:Pwsh7OnlyScripts) {
            $script:ScheduledTaskScripts | ForEach-Object { (Split-Path $_ -Leaf) | Should -Not -Be $name }
        }
        if ($PSVersionTable.PSVersion.Major -ge 7) {
            foreach ($name in $script:Pwsh7OnlyScripts) {
                $f = Get-ChildItem -Path $script:ScriptsRoot -Filter $name -Recurse -File | Select-Object -First 1
                $f | Should -Not -BeNullOrEmpty -Because "$name is listed as pwsh-7-only but does not exist"
                $e = $null; $t = $null
                [System.Management.Automation.Language.Parser]::ParseFile($f.FullName, [ref]$t, [ref]$e) | Out-Null
                $e | Should -BeNullOrEmpty -Because "$name must be valid pwsh 7, merely not 5.1"
            }
        }
    }
}

Describe 'Get-ScriptProvenance — name the artifact that is actually executing' {
    # Measured 2026-09-20 across the fleet: the scheduled tasks run these scripts
    # DIRECTLY from a git working tree, so an edit is in production at the next
    # tick, with no deployment step and no review gate. This is the
    # identification step only — no guard, no actuator. Every test drives the
    # injectable git seam, so none of them touches a real repository.

    BeforeAll {
        # A fake git: answers from a table keyed on the joined arguments, so each
        # failure shape is reachable without breaking a real tree.
        function New-FakeGit {
            param([hashtable]$Answers)
            return {
                param($a)
                $key = ($a -join ' ')
                if ($Answers.ContainsKey($key)) { return $Answers[$key] }
                return @{ Ok = $false; Out = ''; Reason = 'exit 128' }
            }.GetNewClosure()
        }
        $script:FullSha = 'de74d6c1111111111111111111111111111111111'
        $script:AncestorKey = "merge-base --is-ancestor $script:FullSha origin/main"
        $script:CleanTree = @{
            'rev-parse HEAD'              = @{ Ok = $true; Out = $script:FullSha; Reason = 'exit 0' }
            'rev-parse --abbrev-ref HEAD' = @{ Ok = $true; Out = 'main'; Reason = 'exit 0' }
            'status --porcelain'          = @{ Ok = $true; Out = ''; Reason = 'exit 0' }
        }
    }

    It 'a clean tree on main reports ref, short sha and clean' {
        $answers = $script:CleanTree.Clone()
        $answers[$script:AncestorKey] = @{ Ok = $true; Out = ''; Reason = 'exit 0' }
        $p = Get-ScriptProvenance -ScriptRoot 'D:\claudish\scripts' -GitInvoker (New-FakeGit $answers)
        $p.Versioned | Should -BeTrue
        $p.Ref | Should -Be 'main'
        $p.Sha | Should -Be 'de74d6c'
        $p.Dirty | Should -BeFalse
        $p.InOriginMain | Should -Be 'yes'
        $p.Summary | Should -Match 'PROVENANCE: ref=main sha=de74d6c tree=clean in-origin/main=yes'
    }

    It 'UNTRACKED-only dirt is reported as such — the executed files are still the committed ones' {
        # po-2025's measured state on 2026-09-20: 3 untracked entries, 0 tracked
        # modified. It matters because the sha still identifies the artifact.
        $answers = $script:CleanTree.Clone()
        $answers['rev-parse --abbrev-ref HEAD'] = @{ Ok = $true; Out = 'fix/watchdog-forwarder-wedge'; Reason = 'exit 0' }
        $answers['status --porcelain'] = @{ Ok = $true; Reason = 'exit 0'; Out = (@(
            '?? .env.rogue-relay-20260919'
            '?? .mcp.json'
            '?? .playwright-mcp/'
        ) -join "`n") }
        $p = Get-ScriptProvenance -ScriptRoot 'D:\Dev\claudish\scripts' -GitInvoker (New-FakeGit $answers)
        $p.TrackedDirty | Should -Be 0
        $p.UntrackedDirty | Should -Be 3
        $p.Dirty | Should -BeTrue
        $p.Summary | Should -Match 'tree=untracked-only\(3\)'
        # -CMatch, not -Match: PowerShell's -Match is CASE-INSENSITIVE, so
        # 'TRACKED' matches inside "unTRACKED-only" and this assertion failed
        # against correct code on the first run. The loud marker is the uppercase
        # one, so the assertion has to be case-sensitive to mean what it says.
        # Same family as `-split` being case-insensitive (`-csplit` exists for
        # the same reason).
        $p.Summary | Should -Not -CMatch 'TRACKED\('
    }

    It 'a modified TRACKED file is shouted, because then the running artifact exists in no commit' {
        $answers = $script:CleanTree.Clone()
        $answers['status --porcelain'] = @{ Ok = $true; Reason = 'exit 0'; Out = (@(
            ' M scripts/claudish-watchdog.ps1'
            'M  scripts/lib/claudish-engine.psm1'
            '?? notes.txt'
        ) -join "`n") }
        $p = Get-ScriptProvenance -ScriptRoot 'D:\Dev\claudish\scripts' -GitInvoker (New-FakeGit $answers)
        $p.TrackedDirty | Should -Be 2
        $p.UntrackedDirty | Should -Be 1
        $p.Summary | Should -Match 'tree=TRACKED\(2\)\+untracked\(1\)'
    }

    It 'POSITIVE CONTROL — the tracked/untracked split actually discriminates' {
        # Same function, two inputs differing ONLY in the porcelain prefix. If the
        # parser matched nothing (or everything), both would land in one bucket
        # and the distinction this line exists to carry would be silently fake.
        $a = $script:CleanTree.Clone()
        $a['status --porcelain'] = @{ Ok = $true; Out = '?? one'; Reason = 'exit 0' }
        $b = $script:CleanTree.Clone()
        $b['status --porcelain'] = @{ Ok = $true; Out = ' M one'; Reason = 'exit 0' }
        $pa = Get-ScriptProvenance -ScriptRoot 'X:\t' -GitInvoker (New-FakeGit $a)
        $pb = Get-ScriptProvenance -ScriptRoot 'X:\t' -GitInvoker (New-FakeGit $b)
        $pa.UntrackedDirty | Should -Be 1
        $pa.TrackedDirty   | Should -Be 0
        $pb.UntrackedDirty | Should -Be 0
        $pb.TrackedDirty   | Should -Be 1
    }

    It 'a detached HEAD is named, not reported as a branch' {
        $answers = $script:CleanTree.Clone()
        $answers['rev-parse --abbrev-ref HEAD'] = @{ Ok = $false; Out = ''; Reason = 'exit 128' }
        $p = Get-ScriptProvenance -ScriptRoot 'X:\t' -GitInvoker (New-FakeGit $answers)
        $p.Versioned | Should -BeTrue
        $p.Ref | Should -Be '(detached)'
        $p.Sha | Should -Be 'de74d6c'
    }

    It 'in-origin/main is a HINT with three states, never a silent boolean' {
        # `no` can mean "unreviewed" OR "origin/main not fetched recently" — this
        # function does no network git on purpose. Collapsing the third state into
        # `no` would turn a missing fetch into an accusation.
        $yes = $script:CleanTree.Clone()
        $yes[$script:AncestorKey] = @{ Ok = $true; Out = ''; Reason = 'exit 0' }
        $no = $script:CleanTree.Clone()
        $no[$script:AncestorKey] = @{ Ok = $false; Out = ''; Reason = 'exit 1' }
        (Get-ScriptProvenance -ScriptRoot 'X:\t' -GitInvoker (New-FakeGit $yes)).InOriginMain | Should -Be 'yes'
        (Get-ScriptProvenance -ScriptRoot 'X:\t' -GitInvoker (New-FakeGit $no)).InOriginMain  | Should -Be 'no'
        # No entry at all -> the fake returns exit 128 -> neither yes nor no.
        (Get-ScriptProvenance -ScriptRoot 'X:\t' -GitInvoker (New-FakeGit $script:CleanTree)).InOriginMain | Should -Be 'unknown'
    }

    It 'REGRESSION: git absent from PATH degrades to unversioned WITH a reason, and does not throw' {
        # The expected case under a SYSTEM principal, whose PATH is not the
        # operator's. A watchdog must survive it.
        $git = { param($a) return @{ Ok = $false; Out = ''; Reason = 'git not launchable' } }
        $p = Get-ScriptProvenance -ScriptRoot 'D:\claudish\scripts' -GitInvoker $git
        $p.Versioned | Should -BeFalse
        $p.Summary | Should -Match 'unversioned \(git not launchable\)'
        $p.Summary | Should -Match ([regex]::Escape('root=D:\claudish\scripts'))
    }

    It 'REGRESSION (mirrored trap): an invoker that THROWS yields unversioned, not an exception' {
        # Same shape as the quser regression: a probe fails by throwing as often
        # as by returning a bad value, and observability must not propagate it.
        $git = { param($a) throw 'access denied' }
        { Get-ScriptProvenance -ScriptRoot 'X:\t' -GitInvoker $git } | Should -Not -Throw
        (Get-ScriptProvenance -ScriptRoot 'X:\t' -GitInvoker $git).Versioned | Should -BeFalse
    }

    It 'an empty script root is unversioned, and says so' {
        $p = Get-ScriptProvenance -ScriptRoot '' -GitInvoker { param($a) throw 'never called' }
        $p.Versioned | Should -BeFalse
        $p.Summary | Should -Match 'no script root'
    }

    It 'the watchdog logs provenance once per cycle, inside a guard' {
        # The wiring, asserted statically: an unguarded observability call is the
        # one that turns a healthy cycle into a crash.
        $wd = Get-Content -LiteralPath (Join-Path $script:ScriptsRoot 'claudish-watchdog.ps1') -Raw
        $wd | Should -Match 'Get-ScriptProvenance'
        $wd | Should -Match 'PROVENANCE: unavailable'
        ([regex]::Matches($wd, 'Get-ScriptProvenance')).Count | Should -Be 1
    }
}

Describe 'Invoke-GitBounded — dubious ownership (SYSTEM vs operator tree)' {
    # Measured on po-2025, 2026-09-20: the watchdog task runs under SYSTEM, git
    # refuses the operator-owned tree (exit 128), and every PROVENANCE line
    # reads "unversioned" on the exact machine that motivated #177. These
    # tests use the REAL Invoke-GitBounded against a REAL scratch repository —
    # no injected git seam — under GIT_TEST_ASSUME_DIFFERENT_OWNER=1, which is
    # git's own switch for "behave as if the repo were owned by someone else".
    BeforeEach {
        $script:Repo = Join-Path $TestDrive 'repo'
        New-Item -ItemType Directory -Path $script:Repo -Force | Out-Null
        git -C $script:Repo init 2>&1 | Out-Null
        git -C $script:Repo -c user.name=t -c user.email=t@t commit --allow-empty -m x 2>&1 | Out-Null
        $script:PrevOwner = $env:GIT_TEST_ASSUME_DIFFERENT_OWNER
        $env:GIT_TEST_ASSUME_DIFFERENT_OWNER = '1'
    }
    AfterEach {
        if ($null -ne $script:PrevOwner) { $env:GIT_TEST_ASSUME_DIFFERENT_OWNER = $script:PrevOwner }
        else { Remove-Item Env:GIT_TEST_ASSUME_DIFFERENT_OWNER -ErrorAction SilentlyContinue }
    }

    It 'POSITIVE CONTROL: without the workaround, foreign ownership IS refused (exit 128)' {
        # If this ever passes, GIT_TEST_ASSUME_DIFFERENT_OWNER stopped being
        # honored and the regression below is vacuous — a dead instrument
        # pretending to guard. This control is what keeps it honest.
        # #1096 portability: on hosted runners the control fails as
        # "Expected 128, but got 0" (run 43802070885) — the image's protected
        # config carries a safe.directory grant that rescues ANY tree even
        # under GIT_TEST_ASSUME_DIFFERENT_OWNER=1. Measured 17/11 (po-2028):
        # a wildcard grant flips the refusal to exit 0; the EMPTY value on the
        # protected command line RESETS the list (exit 128 again), making the
        # refusal deterministic on seats and hosted images alike.
        $p = Start-Process -FilePath 'git' -ArgumentList @('-C', $script:Repo, '-c', 'safe.directory=', 'rev-parse', 'HEAD') `
            -NoNewWindow -PassThru -Wait
        $p.ExitCode | Should -Be 128
    }

    It 'REGRESSION (exit 128): Invoke-GitBounded succeeds on a tree it does not own' {
        $r = Invoke-GitBounded -WorkDir $script:Repo -GitArgs @('rev-parse', 'HEAD')
        $r.Ok | Should -BeTrue
        $r.Out | Should -Not -BeNullOrEmpty
    }

    It 'REGRESSION: Get-ScriptProvenance resolves Versioned on a foreign-owned tree' {
        $prov = Get-ScriptProvenance -ScriptRoot $script:Repo
        $prov.Versioned | Should -BeTrue
        $prov.Summary | Should -Not -Match 'exit 128'
    }

    It 'leaves GIT_CONFIG_GLOBAL exactly as it found it' {
        $null = Invoke-GitBounded -WorkDir $script:Repo -GitArgs @('rev-parse', 'HEAD')
        $env:GIT_CONFIG_GLOBAL | Should -BeNullOrEmpty

        $env:GIT_CONFIG_GLOBAL = 'some-pre-existing-value'
        $null = Invoke-GitBounded -WorkDir $script:Repo -GitArgs @('rev-parse', 'HEAD')
        $env:GIT_CONFIG_GLOBAL | Should -Be 'some-pre-existing-value'
        Remove-Item Env:GIT_CONFIG_GLOBAL -ErrorAction SilentlyContinue
    }

    # ------------------------------------------------------------------
    # #184 — the temp config ADDS to the operator's global config.
    #
    # Before #184 it REPLACED it, so core.excludesFile stopped applying to
    # these calls and the PROVENANCE line read untracked-only(2) where plain
    # git said 1: two numbers for the same tree, with nothing on the line
    # telling the reader which to believe. The fix routes through [include],
    # and the AC2 measurement (2026-09-21, scratch repo under
    # GIT_TEST_ASSUME_DIFFERENT_OWNER=1) is what makes it safe to do: git
    # still honors the [safe] grant that way (exit 0, where a no-route
    # control exits 128 on the same tree) AND the included ignore file still
    # applies. Without that measurement the honest close was to document the
    # divergence instead — a fix that silently failed to apply safe.directory
    # would regress #183 straight back to exit 128.
    # ------------------------------------------------------------------
    It 'CONTROL for the #184 pin: a globally-ignored file IS visible without the operator config' {
        # Otherwise the pin below could pass for the wrong reason (a local
        # .gitignore, a name git never reports). Same tree, no global config:
        # both untracked files must be counted.
        Set-Content -Path (Join-Path $script:Repo 'noise.globalignored') -Value 'n' -Encoding ascii
        Set-Content -Path (Join-Path $script:Repo 'real.txt') -Value 'r' -Encoding ascii
        $prov = Get-ScriptProvenance -ScriptRoot $script:Repo
        $prov.Versioned | Should -BeTrue
        $prov.UntrackedDirty | Should -Be 2
    }

    It 'REGRESSION (#184): the operator global config survives — untracked-only(1), not (2)' {
        $globalIgnore = Join-Path $TestDrive 'global-ignore'
        Set-Content -Path $globalIgnore -Value 'noise.globalignored' -Encoding ascii
        $operatorCfg = Join-Path $TestDrive 'operator.gitconfig'
        @('[core]', "`texcludesFile = $($globalIgnore.Replace('\', '/'))") -join "`n" |
            Set-Content -Path $operatorCfg -Encoding ascii

        Set-Content -Path (Join-Path $script:Repo 'noise.globalignored') -Value 'n' -Encoding ascii
        Set-Content -Path (Join-Path $script:Repo 'real.txt') -Value 'r' -Encoding ascii

        $prevCfg = $env:GIT_CONFIG_GLOBAL
        $env:GIT_CONFIG_GLOBAL = $operatorCfg
        try {
            $prov = Get-ScriptProvenance -ScriptRoot $script:Repo
            # The [safe] grant still lands through the include — this is the
            # half that would have been lost by a fix that switched routes
            # without measuring, and it fails as `unversioned (exit 128)`.
            $prov.Versioned | Should -BeTrue
            $prov.Summary | Should -Not -Match 'exit 128'
            # ...and the operator's global gitignore is back in force.
            $prov.Summary | Should -Match 'tree=untracked-only\(1\)'
            $prov.UntrackedDirty | Should -Be 1
        }
        finally {
            if ($null -ne $prevCfg) { $env:GIT_CONFIG_GLOBAL = $prevCfg }
            else { Remove-Item Env:GIT_CONFIG_GLOBAL -ErrorAction SilentlyContinue }
        }
    }

    It 'PIN (#196 review): the [safe] grant is emitted AFTER the include — an empty safe.directory in the operator config must not reset it' {
        # safe.directory is multi-valued, and an EMPTY value RESETS the whole
        # list. Measured 2026-09-21 (scratch repo, same shape as the AC2 probe):
        # with an included `[safe] directory =` (empty), include-then-grant
        # exits 0 while grant-then-include exits 128 — the grant is wiped by
        # the empty value that lands after it. The review of #196 found that
        # inverting the two blocks in the emitted config left the whole suite
        # at 148/0: the order is load-bearing and nothing pinned it. This test
        # is that pin — it fails the moment [safe] is emitted before [include].
        $emptySafeCfg = Join-Path $TestDrive 'operator-empty-safe.gitconfig'
        @('[safe]', "`tdirectory =") -join "`n" | Set-Content -Path $emptySafeCfg -Encoding ascii

        $prevCfg = $env:GIT_CONFIG_GLOBAL
        $env:GIT_CONFIG_GLOBAL = $emptySafeCfg
        try {
            $r = Invoke-GitBounded -WorkDir $script:Repo -GitArgs @('rev-parse', 'HEAD')
            $r.Ok | Should -BeTrue
            $r.Out | Should -Not -BeNullOrEmpty
        }
        finally {
            if ($null -ne $prevCfg) { $env:GIT_CONFIG_GLOBAL = $prevCfg }
            else { Remove-Item Env:GIT_CONFIG_GLOBAL -ErrorAction SilentlyContinue }
        }
    }
}

Describe 'Test-ClaudishRestartWasNoOp' {
    # Regression for the 2026-10-22 01:27Z hub run: `-Recreate` ran
    # `docker compose up -d`, compose returned 0 without replacing the
    # container (bind-mount-only change), and the drain wrote OUTCOME success
    # while the old config was still loaded.
    #
    # CLOCK-FREE (review 2026-10-22): the verdict compares StartedAt read
    # immediately before the verb with StartedAt read immediately after — both
    # from the Docker daemon's clock. No host clock, no tolerance window, no
    # time-zone conversion: a WSL2 VM clock lagging the host can no longer make
    # a genuine restart read as a no-op.

    It 'an untouched container (StartedAt equal before and after) is a no-op' {
        Test-ClaudishRestartWasNoOp -StartedAtBeforeRaw '2026-10-21T16:21:54.297089524Z' -StartedAtAfterRaw '2026-10-21T16:21:54.297089524Z' | Should -BeTrue
    }

    It 'a restarted container (StartedAt differs) is not a no-op, nanoseconds and all' {
        Test-ClaudishRestartWasNoOp -StartedAtBeforeRaw '2026-10-21T16:21:54.297089524Z' -StartedAtAfterRaw '2026-10-22T01:27:58.912677448Z' | Should -BeFalse
    }

    It 'a restart whose after-reading looks OLDER than wall-clock time is still a restart (VM skew)' {
        # The case the clock-free verdict exists for: Docker Desktop's WSL2 VM
        # clock can lag the host after a sleep. A genuine restart can then
        # stamp a StartedAt that looks "older than now" — equality with the
        # BEFORE reading is the only honest discriminant.
        Test-ClaudishRestartWasNoOp -StartedAtBeforeRaw '2026-10-22T01:20:00.000000000Z' -StartedAtAfterRaw '2026-10-22T01:15:00.000000000Z' | Should -BeFalse
    }

    It 'compares at second granularity (fractional-part spelling cannot fake a restart)' {
        Test-ClaudishRestartWasNoOp -StartedAtBeforeRaw '2026-10-21T16:21:54.297089524Z' -StartedAtAfterRaw '2026-10-21T16:21:54.000000000Z' | Should -BeTrue
    }

    It 'returns $null when EITHER side is unreadable rather than inventing a verdict' {
        Test-ClaudishRestartWasNoOp -StartedAtBeforeRaw 'true' -StartedAtAfterRaw '2026-10-22T01:27:58.000000000Z' | Should -BeNullOrEmpty
        Test-ClaudishRestartWasNoOp -StartedAtBeforeRaw '2026-10-21T16:21:54.000000000Z' -StartedAtAfterRaw 'true' | Should -BeNullOrEmpty
        Test-ClaudishRestartWasNoOp -StartedAtBeforeRaw '' -StartedAtAfterRaw '2026-10-22T01:27:58.000000000Z' | Should -BeNullOrEmpty
        Test-ClaudishRestartWasNoOp -StartedAtBeforeRaw '2026-10-21T16:21:54.000000000Z' -StartedAtAfterRaw '' | Should -BeNullOrEmpty
    }

    It 'reads Docker zero-time on the after side as never-started, therefore untouched' {
        Test-ClaudishRestartWasNoOp -StartedAtBeforeRaw '2026-10-21T16:21:54.000000000Z' -StartedAtAfterRaw '0001-01-01T00:00:00Z' | Should -BeTrue
    }
}

Describe 'Get-DockerEventsSilentWindowVerdict / EngineIdentity (#1399: a silent window is not automatically a quiet one)' {
    # Measured 2026-12-03 (po-2025): the hub relaunched at 17:55:47Z, the daemon
    # held the CLI connection but could not stream its event log, and the only
    # tick covering it recorded `events=0 ok=True` then advanced the watermark
    # past the restart. The pure decision is tested here; the collector is driven
    # end to end in claudish-docker-events.Tests.ps1.

    It 'reads a four-line started-at block, strips the name slash and truncates RFC3339Nano to what DateTime keeps' {
        $r = ConvertFrom-DockerStartedAtProbe -Lines @('9ca46ed2ba4f', '/claudish-proxy', '2026-12-03T17:55:47.123456789Z', '3')
        $r.Count | Should -Be 1
        $r[0].Id | Should -Be '9ca46ed2ba4f'
        $r[0].Name | Should -Be 'claudish-proxy'
        $r[0].StartedAtUtc | Should -Match '^2026-12-03T17:55:47\.123Z$'
        $r[0].RestartCount | Should -Be '3'
    }

    It 'reads several containers, four lines each' {
        $lines = @('aaaa', '/a', '2026-12-03T10:00:00.000000000Z', '0', 'bbbb', '/b', '2026-12-03T11:00:00.500000000Z', '7')
        $r = ConvertFrom-DockerStartedAtProbe -Lines $lines
        $r.Count | Should -Be 2
        $r[1].Name | Should -Be 'b'
    }

    It 'DROPS an incomplete trailing block instead of guessing it' {
        $lines = @('aaaa', '/a', '2026-12-03T10:00:00.000000000Z', '0', 'bbbb', '/b', '2026-12-03T11:00:00Z')
        (ConvertFrom-DockerStartedAtProbe -Lines $lines).Count | Should -Be 1
    }

    It 'reads docker zero-time as no start at all' {
        $r = ConvertFrom-DockerStartedAtProbe -Lines @('aaaa', '/a', '0001-01-01T00:00:00Z', '0')
        $r[0].StartedAtUtc | Should -BeNullOrEmpty
    }

    It 'returns an empty array on empty input rather than throwing' {
        @(ConvertFrom-DockerStartedAtProbe -Lines @()).Count | Should -Be 0
        @(ConvertFrom-DockerStartedAtProbe -Lines $null).Count | Should -Be 0
    }

    It 'an UNANSWERED probe is never a quiet engine: not read, hold the watermark' {
        $v = Get-DockerEventsSilentWindowVerdict -ProbeAnswered $false -ProbeReason 'timed out after 10s' -Readings @() -SinceUtc '2026-12-03T17:42:47.958Z' -WindowEndUtc '2026-12-03T18:09:50.000Z' -ExpectedCount 0
        $v.Ok | Should -BeFalse
        $v.Verdict | Should -Be 'unknown'
        $v.Reason | Should -Be 'silent-window-engine-unresponsive'
        $v.Note | Should -Match 'timed out after 10s'
    }

    It 'a start INSIDE the window is a hole: the event stream lost it' {
        $readings = @([PSCustomObject]@{ Id = '9ca46ed2ba4f'; Name = 'claudish-proxy'; StartedAtUtc = '2026-12-03T17:55:47.123Z'; RestartCount = '3' })
        $v = Get-DockerEventsSilentWindowVerdict -ProbeAnswered $true -Readings $readings -SinceUtc '2026-12-03T17:42:47.958Z' -WindowEndUtc '2026-12-03T18:09:50.000Z' -ExpectedCount 1
        $v.Ok | Should -BeFalse
        $v.Reason | Should -Be 'silent-window-but-container-restarted'
        $v.Holes.Count | Should -Be 1
        $v.Holes[0].Name | Should -Be 'claudish-proxy'
        $v.Note | Should -Match 'claudish-proxy'
    }

    It 'no start inside the window keeps the silence a measurement' {
        $readings = @(
            [PSCustomObject]@{ Id = 'aaaa'; Name = 'a'; StartedAtUtc = '2026-12-03T10:00:00.000Z'; RestartCount = '0' },
            [PSCustomObject]@{ Id = 'bbbb'; Name = 'b'; StartedAtUtc = '2026-12-03T17:00:00.000Z'; RestartCount = '2' }
        )
        $v = Get-DockerEventsSilentWindowVerdict -ProbeAnswered $true -Readings $readings -SinceUtc '2026-12-03T17:42:47.958Z' -WindowEndUtc '2026-12-03T18:09:50.000Z' -ExpectedCount 2
        $v.Ok | Should -BeTrue
        $v.Reason | Should -Be 'silent-window-consistent'
    }

    It 'a start EXACTLY at the watermark is not a hole (its event was seen)' {
        $readings = @([PSCustomObject]@{ Id = 'aaaa'; Name = 'a'; StartedAtUtc = '2026-12-03T17:42:47.958Z'; RestartCount = '0' })
        $v = Get-DockerEventsSilentWindowVerdict -ProbeAnswered $true -Readings $readings -SinceUtc '2026-12-03T17:42:47.958Z' -WindowEndUtc '2026-12-03T18:09:50.000Z' -ExpectedCount 1
        $v.Ok | Should -BeTrue
    }

    It 'a start EXACTLY at the window close is a hole (the window is closed on it)' {
        $readings = @([PSCustomObject]@{ Id = 'aaaa'; Name = 'a'; StartedAtUtc = '2026-12-03T18:09:50.000Z'; RestartCount = '0' })
        $v = Get-DockerEventsSilentWindowVerdict -ProbeAnswered $true -Readings $readings -SinceUtc '2026-12-03T17:42:47.958Z' -WindowEndUtc '2026-12-03T18:09:50.000Z' -ExpectedCount 1
        $v.Ok | Should -BeFalse
        $v.Holes.Count | Should -Be 1
    }

    It 'an unreadable window is never called consistent' {
        $v = Get-DockerEventsSilentWindowVerdict -ProbeAnswered $true -Readings @() -SinceUtc 'garbage' -WindowEndUtc '2026-12-03T18:09:50.000Z' -ExpectedCount 0
        $v.Ok | Should -BeFalse
        $v.Reason | Should -Be 'silent-window-window-unreadable'
    }

    It 'a container that never started (no readable StartedAt) is never a hole' {
        $readings = @([PSCustomObject]@{ Id = 'aaaa'; Name = 'a'; StartedAtUtc = $null; RestartCount = '0' })
        $v = Get-DockerEventsSilentWindowVerdict -ProbeAnswered $true -Readings $readings -SinceUtc '2026-12-03T17:42:47.958Z' -WindowEndUtc '2026-12-03T18:09:50.000Z' -ExpectedCount 1
        $v.Ok | Should -BeTrue
    }

    It 'a PARTIALLY answered probe is never called consistent (#1424 review)' {
        $readings = @([PSCustomObject]@{ Id = 'aaaa'; Name = 'a'; StartedAtUtc = '2026-12-03T10:00:00.000Z'; RestartCount = '0' })
        $v = Get-DockerEventsSilentWindowVerdict -ProbeAnswered $true -Readings $readings -SinceUtc '2026-12-03T17:42:47.958Z' -WindowEndUtc '2026-12-03T18:09:50.000Z' -ExpectedCount 2
        $v.Ok | Should -BeFalse
        $v.Reason | Should -Be 'silent-window-probe-incomplete'
        $v.Uncovered | Should -Be 1
        $v.Note | Should -Match '1 of 2'
    }

    It 'the expected count is MANDATORY: a caller cannot switch the gate off silently' {
        $p = (Get-Command Get-DockerEventsSilentWindowVerdict).Parameters['ExpectedCount']
        $p | Should -Not -BeNullOrEmpty
        $attrs = @($p.Attributes | Where-Object { $_ -is [System.Management.Automation.ParameterAttribute] })
        $attrs.Count | Should -Be 1
        $attrs[0].Mandatory | Should -BeTrue
    }

    It 'an empty host (0 containers asked) passes the gate' {
        $v = Get-DockerEventsSilentWindowVerdict -ProbeAnswered $true -Readings @() -SinceUtc '2026-12-03T17:42:47.958Z' -WindowEndUtc '2026-12-03T18:09:50.000Z' -ExpectedCount 0
        $v.Ok | Should -BeTrue
        $v.Uncovered | Should -Be 0
    }

    It 'a COMPLETE probe passes the gate, and a hole still outranks a short count' {
        $readings = @(
            [PSCustomObject]@{ Id = 'aaaa'; Name = 'a'; StartedAtUtc = '2026-12-03T10:00:00.000Z'; RestartCount = '0' },
            [PSCustomObject]@{ Id = 'bbbb'; Name = 'b'; StartedAtUtc = '2026-12-03T11:00:00.000Z'; RestartCount = '0' }
        )
        $v = Get-DockerEventsSilentWindowVerdict -ProbeAnswered $true -Readings $readings -SinceUtc '2026-12-03T17:42:47.958Z' -WindowEndUtc '2026-12-03T18:09:50.000Z' -ExpectedCount 2
        $v.Ok | Should -BeTrue
        $v.Note | Should -Match '2 container'

        $holeReadings = @([PSCustomObject]@{ Id = 'bbbb'; Name = 'b'; StartedAtUtc = '2026-12-03T17:55:47.123Z'; RestartCount = '1' })
        $h = Get-DockerEventsSilentWindowVerdict -ProbeAnswered $true -Readings $holeReadings -SinceUtc '2026-12-03T17:42:47.958Z' -WindowEndUtc '2026-12-03T18:09:50.000Z' -ExpectedCount 2
        $h.Ok | Should -BeFalse
        $h.Reason | Should -Be 'silent-window-but-container-restarted'
    }

    It 'a hole found does not hide a container the probe never read (#1784 review)' {
        # The hole branch used to answer `Uncovered = 0` by construction. One
        # proven hole said nothing about the container that never answered, and
        # a reader took that 0 for "the window was inspected".
        $readings = @([PSCustomObject]@{ Id = 'bbbb'; Name = 'b'; StartedAtUtc = '2026-12-03T17:55:47.123Z'; RestartCount = '1' })
        $h = Get-DockerEventsSilentWindowVerdict -ProbeAnswered $true -Readings $readings -SinceUtc '2026-12-03T17:42:47.958Z' -WindowEndUtc '2026-12-03T18:09:50.000Z' -ExpectedCount 2
        $h.Ok | Should -BeFalse
        $h.Reason | Should -Be 'silent-window-but-container-restarted'
        $h.Uncovered | Should -Be 1
    }

    It 'a hole found on a fully read window reports 0 uncovered: the count is true, not a literal' {
        $readings = @(
            [PSCustomObject]@{ Id = 'aaaa'; Name = 'a'; StartedAtUtc = '2026-12-03T10:00:00.000Z'; RestartCount = '0' },
            [PSCustomObject]@{ Id = 'bbbb'; Name = 'b'; StartedAtUtc = '2026-12-03T17:55:47.123Z'; RestartCount = '1' }
        )
        $h = Get-DockerEventsSilentWindowVerdict -ProbeAnswered $true -Readings $readings -SinceUtc '2026-12-03T17:42:47.958Z' -WindowEndUtc '2026-12-03T18:09:50.000Z' -ExpectedCount 2
        $h.Uncovered | Should -Be 0
    }

    It 'an engine identity change is a REPLACEMENT, and names both sides' {
        $v = Get-DockerEventsEngineIdentityVerdict -Identity 'new:29.10.1' -PreviousIdentity 'old:29.9.3'
        $v.Replaced | Should -BeTrue
        $v.Reason | Should -Match 'old:29\.9\.3'
        $v.Reason | Should -Match 'new:29\.10\.1'
    }

    It 'an unchanged identity is not a replacement' {
        (Get-DockerEventsEngineIdentityVerdict -Identity 'same:29.9.3' -PreviousIdentity 'same:29.9.3').Replaced | Should -BeFalse
    }

    It 'an unreadable identity never INFERS a replacement from silence' {
        $v = Get-DockerEventsEngineIdentityVerdict -Identity '' -PreviousIdentity 'old:29.9.3'
        $v.Known | Should -BeFalse
        $v.Replaced | Should -BeFalse
    }

    It 'the first tick records its identity without comparing' {
        $v = Get-DockerEventsEngineIdentityVerdict -Identity 'first:29.9.3' -PreviousIdentity ''
        $v.Known | Should -BeTrue
        $v.Replaced | Should -BeFalse
    }

    It 'UNCHANGED is proven only by an identity that was measured and equals the previous one (#1784 review)' {
        (Get-DockerEventsEngineIdentityVerdict -Identity 'same:29.9.3' -PreviousIdentity 'same:29.9.3').Unchanged | Should -BeTrue
        (Get-DockerEventsEngineIdentityVerdict -Identity '' -PreviousIdentity 'old:29.9.3').Unchanged | Should -BeFalse
        (Get-DockerEventsEngineIdentityVerdict -Identity 'first:29.9.3' -PreviousIdentity '').Unchanged | Should -BeFalse
        (Get-DockerEventsEngineIdentityVerdict -Identity 'new:29.10.1' -PreviousIdentity 'old:29.9.3').Unchanged | Should -BeFalse
    }

    It 'why Unchanged exists: `-not Replaced` is true for a mute probe AND for a first identity' {
        # The gate the first cut used. A mute probe measures nothing; a first
        # identity has nothing to compare with. Neither is a stable identity.
        $mute = Get-DockerEventsEngineIdentityVerdict -Identity '' -PreviousIdentity 'old:29.9.3'
        (-not $mute.Replaced) | Should -BeTrue
        $mute.Unchanged | Should -BeFalse
        $first = Get-DockerEventsEngineIdentityVerdict -Identity 'first:29.9.3' -PreviousIdentity ''
        (-not $first.Replaced) | Should -BeTrue
        $first.Known | Should -BeTrue -Because 'Known alone would not do either'
        $first.Unchanged | Should -BeFalse
    }
}

Describe 'Get-DockerEventsUnrecoverableDisposition (#1770 / #1784: a hole that is a start ALREADY WRITTEN releases the hold -- on the journal, not on the clock)' {
    # Measured po-2024, 2026-12-16 (#1770): after `engine-replaced`, the held
    # watermark outlives what the daemon ring can return -- rc=1 at every tick
    # until an unrelated lifecycle event moves it. In that incident the three
    # holes were the three starts the replacement tick had written (each event
    # logged 264 ms to 1.3 s after its StartedAt: 3 of 3 pairs, none before).
    #
    # The first cut (41ab9ad3) closed by TIME. The coordinator's review (#1784)
    # refused it three times; each refusal has its pin here, and the collector
    # is driven end to end on each in claudish-docker-events.Tests.ps1 (CASE 11
    # to 16). The instants and ids below are the journal's own.

    BeforeAll {
        $script:idA = 'd0858fb207c7'.PadRight(64, '0')
        $script:idB = '7f194034b765'.PadRight(64, '0')
        $script:rec = @(
            [PSCustomObject]@{ Id = $script:idA; At = '2026-12-16T11:34:41.961Z' },
            [PSCustomObject]@{ Id = $script:idB; At = '2026-12-16T11:34:41.978Z' }
        )
        $script:held = @([PSCustomObject]@{ Id = $script:idA; Name = 'claudish-sidecar'; StartedAtUtc = '2026-12-16T11:34:41.697Z'; RestartCount = '0' })
    }

    It 'CLOSES when the hole is a start on record: same 64-character Id, event instant at or after the StartedAt' {
        $d = Get-DockerEventsUnrecoverableDisposition -Holes $held -WrittenStarts $rec -IdentityStable $true -CoverageComplete $true
        $d.Close | Should -BeTrue
        $d.Reason | Should -Be 'all-starts-already-written'
        @($d.Released).Count | Should -Be 1
        @($d.Unexplained).Count | Should -Be 0
    }

    It 'rule O, exact: an event logged in the SAME millisecond as the StartedAt is at or after it' {
        $same = @([PSCustomObject]@{ Id = $idA; Name = 'a'; StartedAtUtc = '2026-12-16T11:34:41.961Z'; RestartCount = '0' })
        (Get-DockerEventsUnrecoverableDisposition -Holes $same -WrittenStarts $rec -IdentityStable $true -CoverageComplete $true).Close | Should -BeTrue
    }

    It 'rule O, no tolerance: an event logged BEFORE the StartedAt does not cover that start' {
        $early = @([PSCustomObject]@{ Id = $idA; Name = 'a'; StartedAtUtc = '2026-12-16T11:34:41.962Z'; RestartCount = '0' })
        $d = Get-DockerEventsUnrecoverableDisposition -Holes $early -WrittenStarts $rec -IdentityStable $true -CoverageComplete $true
        $d.Close | Should -BeFalse
        $d.Reason | Should -Be 'start-not-written'
    }

    It 'a LATER start of the same container is not covered by the record of the start before it' {
        # The probe reads the CURRENT StartedAt: a container that restarted again
        # after the written start shows its newest start, which nobody wrote.
        $again = @([PSCustomObject]@{ Id = $idA; Name = 'a'; StartedAtUtc = '2026-12-16T11:50:00.000Z'; RestartCount = '1' })
        $d = Get-DockerEventsUnrecoverableDisposition -Holes $again -WrittenStarts $rec -IdentityStable $true -CoverageComplete $true
        $d.Close | Should -BeFalse
        $d.Reason | Should -Be 'start-not-written'
    }

    It 'another container that started at the same instant is not covered: the Id must match, all 64 characters' {
        $twin = 'd0858fb207c7'.PadRight(64, '1')
        $h = @([PSCustomObject]@{ Id = $twin; Name = 'twin'; StartedAtUtc = '2026-12-16T11:34:41.697Z'; RestartCount = '0' })
        $d = Get-DockerEventsUnrecoverableDisposition -Holes $h -WrittenStarts $rec -IdentityStable $true -CoverageComplete $true
        $d.Close | Should -BeFalse
        @($d.Released).Count | Should -Be 0
        @($d.Unexplained).Count | Should -Be 1
    }

    It 'an Id differing only by case does not match (the comparison is exact)' {
        $h = @([PSCustomObject]@{ Id = $idA.ToUpperInvariant(); Name = 'a'; StartedAtUtc = '2026-12-16T11:34:41.697Z'; RestartCount = '0' })
        (Get-DockerEventsUnrecoverableDisposition -Holes $h -WrittenStarts $rec -IdentityStable $true -CoverageComplete $true).Close | Should -BeFalse
    }

    It 'MIXED holes hold: one start on record does not release the one that is not (#1784 review 1)' {
        $h = $held + @([PSCustomObject]@{ Id = ('5ab3c9e1f7d2'.PadRight(64, '0')); Name = 'late-comer'; StartedAtUtc = '2026-12-16T11:35:00.000Z'; RestartCount = '0' })
        $d = Get-DockerEventsUnrecoverableDisposition -Holes $h -WrittenStarts $rec -IdentityStable $true -CoverageComplete $true
        $d.Close | Should -BeFalse
        $d.Reason | Should -Be 'start-not-written'
        @($d.Released).Count | Should -Be 1
        @($d.Unexplained).Count | Should -Be 1
        @($d.Unexplained)[0].Name | Should -Be 'late-comer'
    }

    It 'HOLDS with nothing on record -- #1399 preserved (an engine never replaced, or a state older than the record)' {
        $d = Get-DockerEventsUnrecoverableDisposition -Holes $held -WrittenStarts @() -IdentityStable $true -CoverageComplete $true
        $d.Close | Should -BeFalse
        $d.Reason | Should -Be 'no-written-starts'
    }

    It 'an unreadable record entry is no evidence: dropped, never guessed' {
        $bad = @(
            [PSCustomObject]@{ Id = $idA; At = 'garbage' },
            [PSCustomObject]@{ Id = ''; At = '2026-12-16T11:34:41.961Z' }
        )
        $d = Get-DockerEventsUnrecoverableDisposition -Holes $held -WrittenStarts $bad -IdentityStable $true -CoverageComplete $true
        $d.Close | Should -BeFalse
        $d.Reason | Should -Be 'no-written-starts'
    }

    It 'HOLDS when the identity is not proven stable, every hole written (#1784 review 3)' {
        $d = Get-DockerEventsUnrecoverableDisposition -Holes $held -WrittenStarts $rec -IdentityStable $false -CoverageComplete $true
        $d.Close | Should -BeFalse
        $d.Reason | Should -Be 'identity-not-stable'
        @($d.Released).Count | Should -Be 1 -Because 'what is written is a journal fact: computed even when it is not enough'
    }

    It 'HOLDS when the window was not fully read, every hole written (#1784 review 2)' {
        $d = Get-DockerEventsUnrecoverableDisposition -Holes $held -WrittenStarts $rec -IdentityStable $true -CoverageComplete $false
        $d.Close | Should -BeFalse
        $d.Reason | Should -Be 'coverage-incomplete'
        @($d.Released).Count | Should -Be 1
    }

    It 'no holes is no decision: hold, whatever the proofs say' {
        $d = Get-DockerEventsUnrecoverableDisposition -Holes @() -WrittenStarts $rec -IdentityStable $true -CoverageComplete $true
        $d.Close | Should -BeFalse
        $d.Reason | Should -Be 'no-holes'
    }

    It 'the two proofs are MANDATORY: a caller cannot lift a hold by leaving one out' {
        $p = (Get-Command Get-DockerEventsUnrecoverableDisposition).Parameters
        foreach ($n in @('IdentityStable', 'CoverageComplete')) {
            $attrs = @($p[$n].Attributes | Where-Object { $_ -is [System.Management.Automation.ParameterAttribute] })
            $attrs.Count | Should -Be 1
            $attrs[0].Mandatory | Should -BeTrue
        }
    }
}

Describe 'Select-DockerEventsWrittenStarts (#1770: what a tick wrote, for the ticks that follow)' {
    BeforeAll {
        $script:idA = 'd0858fb207c7'.PadRight(64, '0')
        $script:idC = 'cd349a01b1d6'.PadRight(64, '0')
    }

    It 'one record per container start: the EVENT instant at the millisecond, read from timeNano in whole numbers' {
        $events = @(
            [PSCustomObject]@{ TimeNano = [int64]1797420881961114539; Action = 'start'; Type = 'container'; ContainerId = $idA; Name = 'claudish-sidecar'; Image = 'i'; ExitCode = '' },
            [PSCustomObject]@{ TimeNano = [int64]1797420882988656612; Action = 'start'; Type = 'container'; ContainerId = $idC; Name = 'tts-kokoro'; Image = 'i'; ExitCode = '' }
        )
        $r = Select-DockerEventsWrittenStarts -Events $events
        $r.Count | Should -Be 2
        $r[0].Id | Should -Be $idA
        $r[0].At | Should -Be '2026-12-16T11:34:41.961Z'
        $r[1].Id | Should -Be $idC
        $r[1].At | Should -Be '2026-12-16T11:34:42.988Z'
    }

    It 'whole-number arithmetic: an instant 63 ns short of the next millisecond stays in this one' {
        # Measured pwsh 7, 2026-12-17: [math]::Floor($tn / 1000000) answers
        # 1797420881963 for this timeNano, one millisecond late (the int64 does
        # not fit a double). Rule O compares `At >= StartedAt` with no
        # tolerance, so the instant on record must be the daemon's own.
        $events = @([PSCustomObject]@{ TimeNano = [int64]1797420881962999937; Action = 'start'; Type = 'container'; ContainerId = $idA; Name = 'a'; Image = 'i'; ExitCode = '' })
        $r = Select-DockerEventsWrittenStarts -Events $events
        @($r)[0].At | Should -Be '2026-12-16T11:34:41.962Z'
    }

    It 'only starts: a die, a stop and an exec are not starts on record' {
        $events = @(
            [PSCustomObject]@{ TimeNano = [int64]1797420881961114539; Action = 'die'; Type = 'container'; ContainerId = 'a'; Name = 'a'; Image = 'i'; ExitCode = '0' },
            [PSCustomObject]@{ TimeNano = [int64]1797420881961114539; Action = 'stop'; Type = 'container'; ContainerId = 'a'; Name = 'a'; Image = 'i'; ExitCode = '' },
            [PSCustomObject]@{ TimeNano = [int64]1797420881961114539; Action = 'exec_start: anything'; Type = 'container'; ContainerId = 'a'; Name = 'a'; Image = 'i'; ExitCode = '' },
            [PSCustomObject]@{ TimeNano = [int64]1797420881961114539; Action = 'start'; Type = 'container'; ContainerId = $idA; Name = 'a'; Image = 'i'; ExitCode = '' }
        )
        $r = Select-DockerEventsWrittenStarts -Events $events
        @($r).Count | Should -Be 1
        @($r)[0].Id | Should -Be $idA
    }

    It 'a start with no instant or no Id is not recorded: no evidence is no evidence' {
        $events = @(
            [PSCustomObject]@{ TimeNano = [int64]0; Action = 'start'; Type = 'container'; ContainerId = $idA; Name = 'a'; Image = 'i'; ExitCode = '' },
            [PSCustomObject]@{ TimeNano = [int64]1797420881961114539; Action = 'start'; Type = 'container'; ContainerId = ''; Name = 'a'; Image = 'i'; ExitCode = '' }
        )
        @(Select-DockerEventsWrittenStarts -Events $events).Count | Should -Be 0
    }

    It 'no start is NO output, so @() counts 0' {
        @(Select-DockerEventsWrittenStarts -Events @()).Count | Should -Be 0
        @(Select-DockerEventsWrittenStarts -Events $null).Count | Should -Be 0
    }
}

Describe 'Test-DockerEventsProbeCoverage (#1784 review 2: was every listed container actually read?)' {
    # `docker ps -aq` prints 12-character ids and the StartedAt probe's `.Id`
    # is the full 64 (measured po-2024, 2026-12-17): coverage is a prefix
    # question, never a count.
    BeforeAll {
        $script:a12 = 'd0858fb207c7'
        $script:e12 = '0f1e2d3c4b5a'
        $script:a64 = $script:a12.PadRight(64, '0')
        $script:e64 = $script:e12.PadRight(64, '0')
    }

    It 'complete when every SHORT listed id is the prefix of one reading' {
        $r = @(
            [PSCustomObject]@{ Id = $e64; Name = 'steady'; StartedAtUtc = '2026-12-16T11:00:00.000Z'; RestartCount = '0' },
            [PSCustomObject]@{ Id = $a64; Name = 'claudish-sidecar'; StartedAtUtc = '2026-12-16T11:34:41.697Z'; RestartCount = '0' }
        )
        $c = Test-DockerEventsProbeCoverage -Ids @($a12, $e12) -Readings $r
        $c.Complete | Should -BeTrue
        $c.Uncovered | Should -Be 0
    }

    It 'a listed container with no reading is uncovered -- the case that released a window it had never inspected' {
        $r = @([PSCustomObject]@{ Id = $a64; Name = 'claudish-sidecar'; StartedAtUtc = '2026-12-16T11:34:41.697Z'; RestartCount = '0' })
        $c = Test-DockerEventsProbeCoverage -Ids @($a12, $e12) -Readings $r
        $c.Complete | Should -BeFalse
        $c.Uncovered | Should -Be 1
        @($c.UncoveredIds)[0] | Should -Be $e12
    }

    It 'a COUNT would have lied: two readings for ONE listed container still leave one uncovered' {
        $r = @(
            [PSCustomObject]@{ Id = $a64; Name = 'claudish-sidecar'; StartedAtUtc = '2026-12-16T11:34:41.697Z'; RestartCount = '0' },
            [PSCustomObject]@{ Id = $a64; Name = 'claudish-sidecar'; StartedAtUtc = '2026-12-16T11:34:41.697Z'; RestartCount = '0' }
        )
        $c = Test-DockerEventsProbeCoverage -Ids @($a12, $e12) -Readings $r
        $c.Complete | Should -BeFalse
        $c.Uncovered | Should -Be 1
    }

    It 'no container listed is complete: a daemon that reports none has left none unread' {
        $c = Test-DockerEventsProbeCoverage -Ids @() -Readings @()
        $c.Complete | Should -BeTrue
        $c.Uncovered | Should -Be 0
    }

    It 'a reading with no readable Id covers nothing' {
        $r = @([PSCustomObject]@{ Id = ''; Name = 'x'; StartedAtUtc = $null; RestartCount = '0' })
        (Test-DockerEventsProbeCoverage -Ids @($a12) -Readings $r).Complete | Should -BeFalse
    }

    It 'the probe not answering at all covers nothing' {
        $c = Test-DockerEventsProbeCoverage -Ids @($a12, $e12) -Readings $null
        $c.Complete | Should -BeFalse
        $c.Uncovered | Should -Be 2
    }
}

Describe 'Select-DockerEventsKeptStarts (#1784 record: what stays on record for the ticks that follow)' {
    # The measured incident (#1770): the replacement tick wrote this start.
    # BeforeAll and $script:, with names of this Describe's own: a variable
    # assigned in the BODY of a Describe is not read inside its It blocks
    # (measured 17/12 under both interpreters: five pins below read $null
    # fixtures, and $a64 the previous Describe's). Two of the five would have
    # read green on the empty record a $null fixture makes.
    BeforeAll {
        $script:keepA = 'a' * 64
        $script:keepB = 'b' * 64
        $script:keepP = '0' * 63 + '1'
        $script:keepQ = '0' * 63 + '2'
        $script:keepR = '0' * 63 + '3'
        $script:keepS = '0' * 63 + '4'
        $script:keepX = '0' * 63 + '9'
        $script:keepRecA = [PSCustomObject]@{ Id = $keepA; At = '2026-12-16T11:34:41.961Z' }
        $script:keepRecB = [PSCustomObject]@{ Id = $keepB; At = '2026-12-16T11:34:42.988Z' }
    }

    It 'a start at-or-before the watermark is spent: it leaves the record' {
        $k = Select-DockerEventsKeptStarts -Carried @($keepRecA) -Tick @() -WatermarkUtc '2026-12-16T11:40:00.000Z'
        @($k.Kept).Count | Should -Be 0
        $k.FromTick | Should -Be 0
        # the control of the control: the same start, a watermark BEFORE it, is kept
        $k = Select-DockerEventsKeptStarts -Carried @($keepRecA) -Tick @() -WatermarkUtc '2026-12-16T11:30:00.000Z'
        @($k.Kept).Count | Should -Be 1
    }

    It 'at-or-before means the SAME instant too: a watermark exactly on the start has passed it' {
        $k = Select-DockerEventsKeptStarts -Carried @($keepRecA) -Tick @() -WatermarkUtc '2026-12-16T11:34:41.961Z'
        @($k.Kept).Count | Should -Be 0
    }

    It 'a start AHEAD of the watermark stays, carried or written by this tick, ordered by instant' {
        # the tick wrote B before A was carried: the record is still read oldest first
        $k = Select-DockerEventsKeptStarts -Carried @($keepRecA) -Tick @($keepRecB) -WatermarkUtc '2026-12-16T11:30:00.000Z'
        @($k.Kept).Count | Should -Be 2
        @($k.Kept)[0].Id | Should -Be $keepA
        @($k.Kept)[0].At | Should -Be '2026-12-16T11:34:41.961Z'
        @($k.Kept)[1].Id | Should -Be $keepB
        $k.FromTick | Should -Be 1
    }

    It 'the cap keeps the NEWEST by instant, whichever tick wrote them' {
        # ascending: P (11:31), Q (11:32), X carried (11:32:30), R (11:33), S (11:34)
        $carried = @([PSCustomObject]@{ Id = $keepX; At = '2026-12-16T11:32:30.000Z' })
        $tick = @(
            [PSCustomObject]@{ Id = $keepP; At = '2026-12-16T11:31:00.000Z' },
            [PSCustomObject]@{ Id = $keepQ; At = '2026-12-16T11:32:00.000Z' },
            [PSCustomObject]@{ Id = $keepR; At = '2026-12-16T11:33:00.000Z' },
            [PSCustomObject]@{ Id = $keepS; At = '2026-12-16T11:34:00.000Z' }
        )
        $k = Select-DockerEventsKeptStarts -Carried $carried -Tick $tick -Cap 4
        @($k.Kept | ForEach-Object { $_.Id }) | Should -Be @($keepQ, $keepX, $keepR, $keepS)
        $k.FromTick | Should -Be 3
    }

    It 'the count behind "STARTS ON RECORD" is the KEPT ones, never the written ones' {
        # an Ok tick advances the watermark past part of what it wrote
        $tick = @(
            [PSCustomObject]@{ Id = $keepP; At = '2026-12-16T11:31:00.000Z' },
            [PSCustomObject]@{ Id = $keepQ; At = '2026-12-16T11:39:00.000Z' }
        )
        $carried = @([PSCustomObject]@{ Id = $keepX; At = '2026-12-16T11:40:00.000Z' })
        $k = Select-DockerEventsKeptStarts -Carried $carried -Tick $tick -WatermarkUtc '2026-12-16T11:38:50.000Z'
        @($k.Kept | ForEach-Object { $_.Id }) | Should -Be @($keepQ, $keepX)
        $k.FromTick | Should -Be 1
    }

    It 'no watermark, or one that does not parse, prunes nothing' {
        $k = Select-DockerEventsKeptStarts -Carried @($keepRecA) -Tick @($keepRecB) -WatermarkUtc ''
        @($k.Kept).Count | Should -Be 2
        $k = Select-DockerEventsKeptStarts -Carried @($keepRecA) -Tick @($keepRecB) -WatermarkUtc 'not-a-date'
        @($k.Kept).Count | Should -Be 2
    }

    It 'an instant that does not parse is kept, and ages out first; a cap of 0 is no cap' {
        $carried = @(
            [PSCustomObject]@{ Id = $keepB; At = 'not-a-date' },
            $keepRecA
        )
        $k = Select-DockerEventsKeptStarts -Carried $carried -Tick @() -Cap 1
        @($k.Kept).Count | Should -Be 1
        @($k.Kept)[0].Id | Should -Be $keepA
        $k = Select-DockerEventsKeptStarts -Carried $carried -Tick @() -Cap 0
        @($k.Kept).Count | Should -Be 2
    }

    It 'nothing in is an empty record, not an error: the state can always carry it' {
        $k = Select-DockerEventsKeptStarts -Carried $null -Tick $null
        @($k.Kept).Count | Should -Be 0
        $k.FromTick | Should -Be 0
    }
}
