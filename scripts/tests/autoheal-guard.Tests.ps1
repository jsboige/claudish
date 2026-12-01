# Requires -Modules Pester
<#
autoheal-guard tests (#1273 point 1). Same discipline as fleet-matrix.Tests.ps1:
no credential value ever enters an assertion (FAKE names on purpose), and
docker is faked by a FUNCTION in a child pwsh, because the script under test
ends in `exit N`, so it must run in a child for its exit code to be observable.

Mechanics: BeforeAll writes a generic wrapper to TestDrive. The wrapper
defines `function docker` (functions shadow native commands at the `& docker`
call site) whose answers come from AG_* env vars, records EVERY docker call
it answers into a log, then invokes the real script.

The child runs under the SAME interpreter as the test process: under the 5.1
lane (run-pester51.ps1) the guard itself is exercised by 5.1, not only the
test file. A child hardcoded to `pwsh` would leave the "win51" lane testing
the harness alone - a scheduled task runs this guard through powershell.exe.

The suite pins the classes this fleet keeps paying for:
- the verdict IS the exit code (0 OK / 2 AMPLIFIER / 1 UNKNOWN), so a cycle
  can gate on it without parsing;
- "no agent here" is a MEASURED OK, derived from a listing that answered -
  and a listing that answered nothing is UNKNOWN, never OK (#1263's amplifier
  must not be waved through on a mute read);
- scope `all` with a claudish container on the host is the amplifier, and a
  scoped agent only reaches a claudish container that carries its label;
- the guard is READ-ONLY: not one mutating docker verb is ever issued, and
  the recommendation it prints is never applied;
- no env value other than the one targeted key ever reaches the output.
#>

BeforeAll {
    $script:GuardPath = (Resolve-Path (Join-Path $PSScriptRoot '..\autoheal-guard.ps1')).Path
    $script:Drive = $TestDrive
    $script:WrapperPath = Join-Path $script:Drive 'ag-wrapper.ps1'
    $wrapper = @'
# Generic scaffold: answers from AG_* env vars, then run the real script.
function script:docker {
    param([Parameter(ValueFromRemainingArguments = $true)]$DockerArgs)
    $a = @($DockerArgs) -join ' '
    # Every call is logged: the read-only pin reads this file, not the
    # script's source (a guard that only LOOKS read-only is not a guard).
    Add-Content -Path $env:AG_CALLS -Value $a
    if ($env:AG_DOCKER_DOWN) { $global:LASTEXITCODE = 1; return @() }
    if ($a -match '^ps\b') {
        # The listing asks for ONE label key. The key is EXTRACTED from the
        # template instead of being matched literally: the script sends the
        # key inside a Go RAW STRING (backquotes, no double quote - the 5.1
        # command-line class), and a literal match on the quoted form would
        # silently stop answering.
        $labelKey = $null
        if ($a -match 'Label\s+[`"]([^`"]+)[`"]') { $labelKey = $Matches[1] }
        if ($labelKey -eq 'autoheal') {
            if (-not $env:AG_PS) { return @() }
            return @($env:AG_PS -split '@@')
        }
        if ($labelKey) {
            if (-not $env:AG_PS_LABELS) { return @() }
            return @($env:AG_PS_LABELS -split '@@')
        }
        return @()
    }
    if ($a -match 'Healthcheck') {
        # #1311: the healthcheck-form read of the RUNNING container. The Test
        # array is rendered as JSON, as the real docker prints it.
        if ($env:AG_HC_DOWN) { return @() }
        # Per-call: the REAL docker answers one line, about the ONE container
        # this inspect names. A fake that returns every line to every call
        # feeds the guard the wrong container's form (measured: the first
        # in-scope container's liveness masked a sibling's 200-only).
        $asked = $null
        if ($a -match '^inspect\s+/?([^\s]+)') { $asked = $Matches[1] }
        if (-not $asked) { return @() }
        $form = $env:AG_HC
        $override = @($env:AG_HC_MAP -split '@@' | Where-Object { $_ -match ('^' + [regex]::Escape($asked) + '\|') })
        if ($override.Count) { $form = ($override[0] -split '\|', 2)[1] }
        if (-not $form) { return @() }
        $json = 'null'
        if ($form -ne 'none') { $json = '{"Test":' + (ConvertTo-Json -Compress -InputObject @($form -split '\|')) + '}' }
        return @('/' + $asked + '#' + $json)
    }
    if ($a -match '^inspect\b') {
        # The targeted read: ONE env key, printed server-side. The real
        # docker prints one line per container (its name) plus the matching
        # env line when the container carries it, so "no agent" is measured.
        if ($env:AG_AGENT_DOWN) { return @() }
        if ($env:AG_AGENTS) { return @($env:AG_AGENTS -split '@@') }
        return @($env:AG_PS -split '@@' | ForEach-Object { ($_ -split '\|')[0] })
    }
    return @()
}
$agSplat = @{}
if ($env:AG_PATTERN) { $agSplat.ContainerPattern = $env:AG_PATTERN }
& $env:AG_TARGET @agSplat
# The script's `exit N` ends only the SCRIPT when it is &-invoked from here -
# without this line the wrapper would finish normally and the child would
# always report 0 (measured on the fleet-matrix suite: every exit-code pin
# vacuously green).
exit $LASTEXITCODE
'@
    [System.IO.File]::WriteAllText($script:WrapperPath, $wrapper, (New-Object System.Text.UTF8Encoding($false)))

    # The interpreter of the CHILD: the one running this suite. Read once, in
    # BeforeAll (Pester 6 runs each It in a fresh script scope).
    $script:ChildExe = if ($PSVersionTable.PSVersion.Major -ge 6) { 'pwsh' } else { 'powershell' }

    function Invoke-Guard {
        param(
            # The full listing: "name|<autoheal label>" per container.
            [string]$Ps = 'claudish-sidecar|',
            # The exact lines the targeted inspect prints: a container name,
            # then its matching env line when it carries the key. '' = no
            # container on the host carries the key.
            [string]$Agents = '',
            # The label listing for a scope key other than 'autoheal'.
            [string]$PsLabels = '',
            [string]$Pattern = '',
            # The healthcheck Test of the in-scope containers ('|'-separated
            # elements, 'none' = no healthcheck); per-name overrides ride
            # -HealthMap as 'name|elements' entries joined by '@@'.
            [string]$Health = 'CMD-SHELL|wget -qO-|http://0.0.0.0:3000/health',
            [string]$HealthMap = '',
            [switch]$DockerDown,
            [switch]$AgentDown,
            [switch]$HealthDown
        )
        $env:AG_TARGET = $script:GuardPath
        $env:AG_HC = $Health
        $env:AG_HC_MAP = $HealthMap
        $env:AG_HC_DOWN = ''
        if ($HealthDown) { $env:AG_HC_DOWN = '1' }
        $env:AG_PS = $Ps
        $env:AG_AGENTS = $Agents
        $env:AG_PS_LABELS = $PsLabels
        $env:AG_PATTERN = $Pattern
        $env:AG_DOCKER_DOWN = ''
        $env:AG_AGENT_DOWN = ''
        if ($DockerDown) { $env:AG_DOCKER_DOWN = '1' }
        if ($AgentDown) { $env:AG_AGENT_DOWN = '1' }
        $env:AG_CALLS = Join-Path $script:Drive ('calls-' + [guid]::NewGuid().ToString('N').Substring(0, 8) + '.log')
        $out = & $script:ChildExe -NoProfile -File $script:WrapperPath 2>&1 | Out-String
        [pscustomobject]@{
            Out   = $out
            Code  = $LASTEXITCODE
            Calls = @(if (Test-Path $env:AG_CALLS) { Get-Content $env:AG_CALLS })
        }
    }

    # The mutating docker verbs. The guard must issue NONE of them, ever.
    $script:MutatingVerb = '^(run|create|start|stop|restart|kill|rm|rmi|update|rename|pause|unpause|wait|exec|compose|build|commit|cp)\b'
}

Describe 'autoheal-guard' {
    AfterEach {
        Remove-Item Env:AG_PS, Env:AG_PS_LABELS, Env:AG_AGENTS, Env:AG_DOCKER_DOWN, Env:AG_AGENT_DOWN,
            Env:AG_TARGET, Env:AG_PATTERN, Env:AG_CALLS, Env:AG_HC, Env:AG_HC_MAP, Env:AG_HC_DOWN -ErrorAction SilentlyContinue
    }

    Context 'the verdict is the exit code' {
        It 'says OK and exits 0 when no container on the host carries the agent key (measured, not assumed)' {
            # po-2027's own seat, measured 29/11 and 30/11: one claudish
            # container, no autoheal agent.
            $r = Invoke-Guard
            $r.Out | Should -Match '(?m)^\s*verdict\s+:\s+OK\b'
            $r.Out | Should -Match 'agent\s+:\s+none'
            $r.Code | Should -Be 0
        }

        It 'says AMPLIFIER and exits 2 when an all-scope agent shares the host with a claudish container (#1263)' {
            # ai-01's seat on 29/11 03:27:54Z: qdrant_autoheal with
            # AUTOHEAL_CONTAINER_LABEL=all restarted the sidecar undrained.
            $r = Invoke-Guard -Ps 'claudish-sidecar|@@qdrant_autoheal|' `
                -Agents '/claudish-sidecar@@/qdrant_autoheal AUTOHEAL_CONTAINER_LABEL=all'
            $r.Out | Should -Match '(?m)^\s*verdict\s+:\s+AMPLIFIER\b'
            $r.Out | Should -Match 'agent\s+:\s+qdrant_autoheal \(scope=all\)'
            $r.Out | Should -Match 'in scope\s+:\s+claudish-sidecar'
            $r.Code | Should -Be 2
        }

        It 'says UNKNOWN and exits 1 - never OK - when the listing answers nothing' {
            # A mute listing is not a host without containers.
            $r = Invoke-Guard -DockerDown
            $r.Out | Should -Match '(?m)^\s*verdict\s+:\s+UNKNOWN\b'
            $r.Out | Should -Not -Match 'verdict\s+:\s+OK'
            $r.Code | Should -Be 1
        }
    }

    Context 'scope all watches every container, labelled or not' {
        It 'says OK and exits 0 when an all-scope agent runs but the host holds no claudish container' {
            $r = Invoke-Guard -Ps 'qdrant_autoheal|' -Agents '/qdrant_autoheal AUTOHEAL_CONTAINER_LABEL=all'
            $r.Out | Should -Match '(?m)^\s*verdict\s+:\s+OK\b'
            $r.Out | Should -Match 'in scope\s+:\s+none'
            $r.Code | Should -Be 0
        }

        It 'names every claudish container of the host, not only the first' {
            $r = Invoke-Guard -Ps 'claudish-sidecar|@@claudish-hub|@@qdrant_autoheal|' `
                -Agents '/claudish-sidecar@@/claudish-hub@@/qdrant_autoheal AUTOHEAL_CONTAINER_LABEL=all'
            $r.Out | Should -Match 'in scope\s+:\s+claudish-sidecar, claudish-hub'
            $r.Code | Should -Be 2
        }
    }

    Context 'a scoped agent reaches only what carries its label' {
        It 'says AMPLIFIER when the claudish container carries the scoped label' {
            $r = Invoke-Guard -Ps 'claudish-sidecar|true@@qdrant_autoheal|' `
                -Agents '/claudish-sidecar@@/qdrant_autoheal AUTOHEAL_CONTAINER_LABEL=autoheal'
            $r.Out | Should -Match '(?m)^\s*verdict\s+:\s+AMPLIFIER\b'
            $r.Code | Should -Be 2
        }

        It 'says OK when another container carries the label and the claudish one does not' {
            $r = Invoke-Guard -Ps 'claudish-sidecar|@@qdrant|true@@qdrant_autoheal|' `
                -Agents '/claudish-sidecar@@/qdrant@@/qdrant_autoheal AUTOHEAL_CONTAINER_LABEL=autoheal'
            $r.Out | Should -Match '(?m)^\s*verdict\s+:\s+OK\b'
            $r.Code | Should -Be 0
        }

        It 'reads the label of the scope key the agent declares, never the default key' {
            # Scope 'heal-me': the claudish container carries the DEFAULT key
            # 'autoheal' but not 'heal-me' - it is out of scope. A guard that
            # assumed the default key would raise a false alarm here.
            $r = Invoke-Guard -Ps 'claudish-sidecar|true@@qdrant_autoheal|' `
                -Agents '/claudish-sidecar@@/qdrant_autoheal AUTOHEAL_CONTAINER_LABEL=heal-me' `
                -PsLabels 'claudish-sidecar|@@nginx|true'
            $r.Out | Should -Match 'agent\s+:\s+qdrant_autoheal \(scope=heal-me\)'
            $r.Out | Should -Match '(?m)^\s*verdict\s+:\s+OK\b'
            $r.Code | Should -Be 0
        }

        It 'says OK when the claudish container carries the scoped KEY with a value other than true' {
            # Upstream autoheal filters on `label=<key>=true`: a container
            # carrying `<key>=false` is NOT healed by it. Measured by the
            # coordinator on ai-01 (30/11): reading the value-`false` label as
            # in scope produced a FALSE AMPLIFIER, and the verdict IS the exit
            # code - a false 2 stops a cycle for nothing.
            $r = Invoke-Guard -Ps 'claudish-sidecar|false@@qdrant_autoheal|' `
                -Agents '/claudish-sidecar@@/qdrant_autoheal AUTOHEAL_CONTAINER_LABEL=autoheal'
            $r.Out | Should -Match 'in scope\s+:\s+none'
            $r.Out | Should -Match '(?m)^\s*verdict\s+:\s+OK\b'
            $r.Code | Should -Be 0
        }

        It 'says UNKNOWN and exits 1 when the label read gives no signal' {
            $r = Invoke-Guard -Ps 'claudish-sidecar|@@qdrant_autoheal|' `
                -Agents '/claudish-sidecar@@/qdrant_autoheal AUTOHEAL_CONTAINER_LABEL=heal-me'
            $r.Out | Should -Match '(?m)^\s*verdict\s+:\s+UNKNOWN\b'
            $r.Out | Should -Not -Match 'verdict\s+:\s+OK'
            $r.Code | Should -Be 1
        }
    }

    Context 'the verdict follows the healthcheck FORM of the in-scope container (#1311)' {
        It 'says OK and exits 0 when the in-scope container runs the liveness probe - scope alone is not the amplifier' {
            # ai-01's seat, 30/11: sidecar liveness since 07:00Z, and the guard
            # printed AMPLIFIER (exit 2) there all the same. The mutant that
            # drops the form read gives 2 here.
            $r = Invoke-Guard -Ps 'claudish-sidecar|@@qdrant_autoheal|' `
                -Agents '/claudish-sidecar@@/qdrant_autoheal AUTOHEAL_CONTAINER_LABEL=all' `
                -Health 'CMD-SHELL|bun run packages/cli/src/fork/server/healthcheck-liveness.ts'
            $r.Out | Should -Match 'healthcheck: claudish-sidecar = liveness'
            $r.Out | Should -Match 'in scope\s+:\s+claudish-sidecar'
            $r.Out | Should -Match '(?m)^\s*verdict\s+:\s+OK\b'
            $r.Out | Should -Not -Match 'AMPLIFIER'
            $r.Code | Should -Be 0
        }

        It 'says OK and exits 0 when the in-scope container has no healthcheck - it can never be unhealthy' {
            $r = Invoke-Guard -Ps 'claudish-sidecar|@@qdrant_autoheal|' `
                -Agents '/claudish-sidecar@@/qdrant_autoheal AUTOHEAL_CONTAINER_LABEL=all' -Health 'none'
            $r.Out | Should -Match 'healthcheck: claudish-sidecar = none'
            $r.Code | Should -Be 0
        }

        It 'says AMPLIFIER and exits 2 when the in-scope container still runs the 200-only probe' {
            $r = Invoke-Guard -Ps 'claudish-sidecar|@@qdrant_autoheal|' `
                -Agents '/claudish-sidecar@@/qdrant_autoheal AUTOHEAL_CONTAINER_LABEL=all'
            $r.Out | Should -Match 'healthcheck: claudish-sidecar = 200-only'
            $r.Out | Should -Match '(?m)^\s*verdict\s+:\s+AMPLIFIER\b'
            $r.Code | Should -Be 2
        }

        It 'says AMPLIFIER when ONE of two in-scope containers is 200-only and the other liveness' {
            $r = Invoke-Guard -Ps 'claudish-a|@@claudish-b|@@qdrant_autoheal|' `
                -Agents '/claudish-a@@/claudish-b@@/qdrant_autoheal AUTOHEAL_CONTAINER_LABEL=all' `
                -Health 'CMD-SHELL|bun run packages/cli/src/fork/server/healthcheck-liveness.ts' `
                -HealthMap 'claudish-b|CMD-SHELL|wget -qO-|http://0.0.0.0:3000/health'
            # The agent restarts the one container that CAN go unhealthy on a
            # stall; a liveness sibling does not disarm it.
            $r.Out | Should -Match 'healthcheck: claudish-a = liveness'
            $r.Out | Should -Match 'healthcheck: claudish-b = 200-only'
            $r.Out | Should -Match 'AMPLIFIER.*200-only healthcheck: claudish-b'
            $r.Code | Should -Be 2
        }

        It 'says UNKNOWN and exits 1 when the form read gives no signal - never OK' {
            $r = Invoke-Guard -Ps 'claudish-sidecar|@@qdrant_autoheal|' `
                -Agents '/claudish-sidecar@@/qdrant_autoheal AUTOHEAL_CONTAINER_LABEL=all' -HealthDown
            $r.Out | Should -Match '(?m)^\s*verdict\s+:\s+UNKNOWN\b'
            $r.Out | Should -Not -Match 'verdict\s+:\s+(OK|AMPLIFIER)'
            $r.Code | Should -Be 1
        }

        It 'says UNKNOWN and exits 1 when the probe is of a form this guard does not know' {
            $r = Invoke-Guard -Ps 'claudish-sidecar|@@qdrant_autoheal|' `
                -Agents '/claudish-sidecar@@/qdrant_autoheal AUTOHEAL_CONTAINER_LABEL=all' `
                -Health 'CMD-SHELL|curl -f http://0.0.0.0:3000/health'
            $r.Out | Should -Match 'healthcheck: claudish-sidecar = other'
            $r.Code | Should -Be 1
        }

        It 'reads the form of the RUNNING container, with no double quote in the template' {
            $r = Invoke-Guard -Ps 'claudish-sidecar|@@qdrant_autoheal|' `
                -Agents '/claudish-sidecar@@/qdrant_autoheal AUTOHEAL_CONTAINER_LABEL=all'
            $hc = @($r.Calls | Where-Object { $_ -match 'Healthcheck' })
            $hc.Count | Should -Be 1
            $hc[0] | Should -Match '\.Config\.Healthcheck'
            $hc[0] | Should -Not -Match '"'
        }

        It 'asks nothing about the form when no claudish container is in scope' {
            $r = Invoke-Guard -Ps 'claudish-sidecar|@@qdrant_autoheal|' `
                -Agents '/claudish-sidecar@@/qdrant_autoheal AUTOHEAL_CONTAINER_LABEL=heal-me' -PsLabels 'nginx|true'
            @($r.Calls | Where-Object { $_ -match 'Healthcheck' }).Count | Should -Be 0
            $r.Code | Should -Be 0
        }
    }

    Context 'UNKNOWN is never waved through' {
        It 'says UNKNOWN and exits 1 when the agent read gives no signal' {
            $r = Invoke-Guard -AgentDown
            $r.Out | Should -Match '(?m)^\s*verdict\s+:\s+UNKNOWN\b'
            $r.Out | Should -Not -Match 'verdict\s+:\s+OK'
            $r.Code | Should -Be 1
        }

        It 'prints that an unmeasured host is not a disarmed host' {
            $r = Invoke-Guard -AgentDown
            $r.Out | Should -Match 'NOT .OK.'
        }

        It 'says UNKNOWN and exits 1 when the agent declares an EMPTY scope - never OK' {
            # Mutant A2 of the coordinator's review (30/11): flipping this
            # branch to OK survived 20/20. An empty scope is the image's
            # client-side default, and that default heals everything - but it
            # is not measurable from here, so the honest verdict is UNKNOWN.
            $r = Invoke-Guard -Ps 'claudish-sidecar|@@qdrant_autoheal|' `
                -Agents '/qdrant_autoheal AUTOHEAL_CONTAINER_LABEL='
            $r.Out | Should -Match '(?m)^\s*verdict\s+:\s+UNKNOWN\b'
            $r.Out | Should -Not -Match 'verdict\s+:\s+OK'
            $r.Out | Should -Match 'EMPTY scope'
            $r.Code | Should -Be 1
        }

        It 'says UNKNOWN when the declared scope is not a label-key shape, and never sends it to docker' {
            # Mutant A6 of the coordinator's review: removing Test-ScopeKey
            # survived (safe direction, still to be pinned). A scope carrying a
            # quote or a backtick would break - or inject into - the Go
            # template, so it is not measurable from here.
            $r = Invoke-Guard -Ps 'claudish-sidecar|@@qdrant_autoheal|' `
                -Agents '/qdrant_autoheal AUTOHEAL_CONTAINER_LABEL=bad"key'
            $r.Out | Should -Match '(?m)^\s*verdict\s+:\s+UNKNOWN\b'
            $r.Out | Should -Match 'label-key shape'
            $r.Code | Should -Be 1
            @($r.Calls | Where-Object { $_ -match 'bad' }).Count | Should -Be 0
        }
    }

    Context 'read-only, and no env value but the one key' {
        It 'issues only listing and inspect verbs' {
            $r = Invoke-Guard -Ps 'claudish-sidecar|@@qdrant_autoheal|' `
                -Agents '/claudish-sidecar@@/qdrant_autoheal AUTOHEAL_CONTAINER_LABEL=all'
            @($r.Calls).Count | Should -BeGreaterThan 0
            @($r.Calls | Where-Object { $_ -match $script:MutatingVerb }).Count | Should -Be 0
        }

        It 'issues no docker call at all after a mute listing' {
            # UNKNOWN is decided on the first read: nothing else is asked of a
            # docker that did not answer.
            $r = Invoke-Guard -DockerDown
            @($r.Calls).Count | Should -Be 1
            $r.Code | Should -Be 1
        }

        It 'reads the agent key with a template that prints that key alone, and without a double quote' {
            $r = Invoke-Guard -Ps 'claudish-sidecar|@@qdrant_autoheal|' `
                -Agents '/claudish-sidecar@@/qdrant_autoheal AUTOHEAL_CONTAINER_LABEL=all'
            $inspect = @($r.Calls | Where-Object { $_ -match '^inspect\b' -and $_ -notmatch 'Healthcheck' })
            $inspect.Count | Should -Be 1
            $inspect[0] | Should -Match 'AUTOHEAL_CONTAINER_LABEL'
            # The template must FILTER server-side: a bare env dump would put
            # every value of that env into this process.
            $inspect[0] | Should -Match 'if eq \(index \(split \. `=`\) 0\) `AUTOHEAL_CONTAINER_LABEL`'
            # ... and it must carry NO DOUBLE QUOTE. Windows PowerShell 5.1
            # rebuilds the command line of a native command and DROPS the
            # quotes of an argument: a quoted Go template reaches docker
            # broken ('function autoheal not defined' on stderr - a
            # TERMINATING error under $ErrorActionPreference='Stop').
            # Measured 30/11 po-2027: the guard answered UNKNOWN under 5.1 and
            # OK under pwsh 7, same host, same second. Go's raw strings
            # (backquotes) carry the same meaning with no quote character.
            $inspect[0] | Should -Not -Match '"'
        }

        It 'passes no double quote to any docker template (the 5.1 command-line class)' {
            # Source-level: the loss happens in the COMMAND LINE, between
            # PowerShell and the native process, so a fake docker (a
            # PowerShell FUNCTION) can never see it. The pin reads the
            # script's own text.
            $src = Get-Content -Raw $script:GuardPath
            $templateLines = @($src -split '\r?\n' | Where-Object { $_ -match '--format' })
            $templateLines.Count | Should -BeGreaterThan 0
            foreach ($l in $templateLines) { $l | Should -Not -Match '"' }
        }

        It 'never prints an env value other than the one key it targets' {
            # The cluster x-proxy-key lives in the same env as the agent's
            # key. FAKE value on purpose - the discipline of the whole suite.
            $r = Invoke-Guard -Ps 'claudish-sidecar|@@qdrant_autoheal|' `
                -Agents '/claudish-sidecar@@/qdrant_autoheal AUTOHEAL_CONTAINER_LABEL=all@@X_PROXY_KEY=FAKE-NOT-A-REAL-KEY'
            $r.Out | Should -Match 'AMPLIFIER'
            $r.Out | Should -Not -Match 'FAKE-NOT-A-REAL-KEY'
        }
    }

    Context 'the recommendation names the change and never applies it' {
        It 'prints the host change and the drain as the only restart path, on an AMPLIFIER verdict' {
            $r = Invoke-Guard -Ps 'claudish-sidecar|@@qdrant_autoheal|' `
                -Agents '/claudish-sidecar@@/qdrant_autoheal AUTOHEAL_CONTAINER_LABEL=all'
            $r.Out | Should -Match 'NOT applied here'
            $r.Out | Should -Match 'AUTOHEAL_CONTAINER_LABEL=<key>'
            $r.Out | Should -Match 'claudish-drain\.ps1'
            $r.Out | Should -Match 'rollback'
            # And the verb log stays clean (see the read-only Context).
            @($r.Calls | Where-Object { $_ -match $script:MutatingVerb }).Count | Should -Be 0
        }

        It 'names the agent that actually reaches a claudish container, not the first one read' {
            # Coordinator's review (30/11): a fixed index ($agents[0]) names the
            # wrong agent whenever the harmless one is read first - and the host
            # change would go to the wrong place. Here 'harmless' is first in
            # the listing; only 'qdrant_autoheal' (scope all) reaches anything.
            $r = Invoke-Guard -Ps 'claudish-sidecar|@@nginx|true@@harmless|@@qdrant_autoheal|' `
                -Agents '/harmless AUTOHEAL_CONTAINER_LABEL=autoheal@@/qdrant_autoheal AUTOHEAL_CONTAINER_LABEL=all'
            $r.Out | Should -Match "amplified by: 'qdrant_autoheal' \(scope all\)"
            $r.Out | Should -Not -Match "amplified by: 'harmless'"
            $r.Code | Should -Be 2
        }

        It 'prints no recommendation on an OK verdict - nothing to change' {
            $r = Invoke-Guard
            $r.Out | Should -Not -Match 'recommended'
            $r.Code | Should -Be 0
        }
    }

    Context 'the protected set is a name pattern, not a hardcoded name' {
        It 'honours -ContainerPattern' {
            $r = Invoke-Guard -Ps 'other-thing|@@qdrant_autoheal|' `
                -Agents '/other-thing@@/qdrant_autoheal AUTOHEAL_CONTAINER_LABEL=all' -Pattern '^other-thing$'
            $r.Out | Should -Match '(?m)^\s*verdict\s+:\s+AMPLIFIER\b'
            $r.Code | Should -Be 2
        }
    }

    Context 'the real host, with the real docker' -Tag HostBound {
        It 'reaches a verdict while docker answers - never UNKNOWN' {
            # The fake docker cannot see the 5.1 command-line class: the loss
            # of a quote happens between PowerShell and the native process.
            # This is the test that saw it: the guard answered UNKNOWN under
            # Windows PowerShell 5.1 and OK under pwsh 7, on the same host,
            # with the same docker (measured 30/11 po-2027). HostBound: it
            # reads THIS host's docker, so CI (no docker) skips it.
            if (-not (Get-Command docker -ErrorAction Ignore)) {
                Set-ItResult -Skipped -Because 'no docker on this host'
                return
            }
            $probe = @(& docker ps -a --format '{{.Names}}' 2>$null)
            if ($probe.Count -eq 0) {
                Set-ItResult -Skipped -Because 'docker answers nothing on this host'
                return
            }
            $out = & $script:ChildExe -NoProfile -File $script:GuardPath 2>&1 | Out-String
            $code = $LASTEXITCODE
            $out | Should -Not -Match '(?m)^\s*verdict\s+:\s+UNKNOWN\b'
            $code | Should -BeIn @(0, 2)
        }
    }
}
