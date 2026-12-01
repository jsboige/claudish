# Requires -Modules Pester
<#
fleet-matrix tests (#291 implementation). Discipline shared with the seat
audit suite: no credential value ever enters an assertion (FAKE names on
purpose), and docker is faked by a FUNCTION - Pester cannot mock across the
process boundary, and the script under test ends in `exit N`, so it must run
in a child (the interpreter running the suite, `$ChildExe` - pwsh 7 or
Windows PowerShell 5.1) for its exit code to be observable at all.

Mechanics: BeforeAll writes a generic wrapper to TestDrive. The wrapper
defines `function docker` (functions shadow native commands at the `& docker`
call site) whose answers come from FM_* env vars, then invokes the real
script. The child inherits FM_* from the test process; the script's `exit N`
terminates the child, so $LASTEXITCODE in the test IS the script's verdict.

The suite pins the three classes this fleet keeps paying for:
- arming counted BY VALUE, never by name (every container shows ~23 failover
  names whether armed or not - #711/#730);
- single-container seats (PowerShell unrolls one-element arrays: the measured
  "name [c], every cell ?" regression);
- UNKNOWN rendered as '?', never as a blank that reads as "ok" - including
  the docker-unreachable row, which must NOT render as "no container";
- LAN hub reachability (#291 grain 6): ok against a live listener, a measured
  `unreachable` that keeps exit 0, and '?' only for a malformed target;
- healthcheck form and autoheal scope (#1273 point 2): the probe form read
  from the RUNNING container (liveness / 200-only / none), the host's autoheal
  agent and its scope - `all` with a claudish container in it is the amplifier
  that restarted ai-01's sidecar undrained (#1263) - "no agent here" as a
  MEASURED none, and '?' only for a read that gave no signal.
#>

BeforeAll {
    $script:MatrixPath = (Resolve-Path (Join-Path $PSScriptRoot '..\fleet-matrix.ps1')).Path
    $script:Drive = $TestDrive
    $script:WrapperPath = Join-Path $script:Drive 'fm-wrapper.ps1'
    $wrapper = @'
# Generic scaffold: answers from FM_* env vars, then run the real script.
# -HealthPort 1 keeps /health deterministic (nothing listens there -> the
# cell under test is the RENDERING, not this machine's live sidecar).
function script:docker {
    param([Parameter(ValueFromRemainingArguments = $true)]$DockerArgs)
    $a = @($DockerArgs) -join ' '
    if ($env:FM_DOCKER_DOWN) { $global:LASTEXITCODE = 1; return @() }
    if ($a -match '^ps\b') {
        # The LABEL listing: a second ps, with a format that carries one label
        # per container. Which label is decided by the autoheal agent's scope
        # key, so the fixture names it.
        if ($a -match 'Label') {
            if (-not $env:FM_PS_LABELS) { return @() }
            return @($env:FM_PS_LABELS -split '@@')
        }
        if (-not $env:FM_PS) { return @() }
        return @($env:FM_PS -split '@@')
    }
    if ($a -match '^image\b') {
        # The image-created pin: distinct from the container's own Created.
        # Falls back to FM_CREATED so every pre-existing pin keeps its date.
        if ($env:FM_IMAGE_CREATED) { return @($env:FM_IMAGE_CREATED) }
        if (-not $env:FM_CREATED) { return @() }
        return @($env:FM_CREATED)
    }
    if ($a -match '^inspect\b') {
        # The targeted autoheal read: ONE env key, printed server-side. The
        # real docker prints one line per container (its name) plus the
        # matching env line when the container carries it. The absence of an
        # agent is therefore a MEASURED absence, not an unknown.
        if ($a -match 'AUTOHEAL_CONTAINER_LABEL') {
            if ($env:FM_AUTOHEAL_DOWN) { return @() }
            if ($env:FM_AUTOHEAL_AGENTS) { return @($env:FM_AUTOHEAL_AGENTS -split '@@') }
            return @($env:FM_PS -split '@@' | ForEach-Object { ($_ -split '\|')[0] })
        }
        if ($a -match 'Config\.Env') { if (-not $env:FM_ENV) { return @() }; return @($env:FM_ENV -split '@@') }
        # The healthcheck read: the container's probe + its live status. An
        # EMPTY FM_ENV means the container's own inspect gave nothing (the
        # container is gone), so this read gives nothing too.
        if ($a -match 'Healthcheck') {
            if (-not $env:FM_ENV) { return @() }
            # A SECOND claudish container answers from FM_HEALTHCHECK2, so a pin
            # can prove every container of the row is read (review c.7270824909).
            if ($a -match 'claudish-hub' -and $env:FM_HEALTHCHECK2) { return @($env:FM_HEALTHCHECK2 -split '@@') }
            if (-not $env:FM_HEALTHCHECK) { return @() }
            return @($env:FM_HEALTHCHECK -split '@@')
        }
        if ($a -match '\.Image') { return @('sha256:9e280fb3a939a37d829c5363fa561be4fdc3d4990c063ed8581bbc4066f7c92c') }
        if ($a -match '\.Created') { if (-not $env:FM_CREATED) { return @() }; return @($env:FM_CREATED) }
        if ($a -match 'PortBindings') { if (-not $env:FM_PORTS) { return @() }; return @($env:FM_PORTS) }
        # Host bounds (#291 grain 7): "<Memory>|<MemorySwap>|<PidsLimit>".
        # Empty FM_BOUNDS = the read gave no signal (the '?' class).
        if ($a -match 'HostConfig\.Memory') { if (-not $env:FM_BOUNDS) { return @() }; return @($env:FM_BOUNDS) }
        return @()
    }
    if ($a -match '^logs\b') {
        if (-not $env:FM_LOGS) { return @() }
        return @($env:FM_LOGS -split '@@')
    }
    return @()
}
# Hashtable splat, not an array of '-Name' strings: array splatting passes
# elements POSITIONALLY (measured here: the settings path landed in
# -HealthPort and every pin failed on an Int32 conversion).
# -LanHub is passed only when FM_LAN_HUB is set: binding an empty string
# would replace the script's default with a malformed target ('?') and turn
# every pre-existing pin red for the wrong reason.
$fmSplat = @{ SettingsPath = $env:FM_SETTINGS_PATH; HealthPort = 1 }
if ($env:FM_LAN_HUB) { $fmSplat.LanHub = $env:FM_LAN_HUB }
& $env:FM_TARGET @fmSplat
# The script's `exit N` ends only the SCRIPT when it is &-invoked from here -
# without this line the wrapper would finish normally and the child would
# always report 0 (measured: every exit-code pin vacuously green).
exit $LASTEXITCODE
'@
    [System.IO.File]::WriteAllText($script:WrapperPath, $wrapper, (New-Object System.Text.UTF8Encoding($false)))

    # The interpreter of the CHILD: the one running this suite (same pattern as
    # autoheal-guard.Tests.ps1). Hardcoding `pwsh` left the win51 lane testing
    # the harness alone - the script itself never ran under the interpreter the
    # scheduled tasks use (review c.7270824909). Read once, in BeforeAll
    # (Pester 6 runs each It in a fresh script scope).
    $script:ChildExe = if ($PSVersionTable.PSVersion.Major -ge 6) { 'pwsh' } else { 'powershell' }

    # Defined in BeforeAll: Pester 6 runs each It in a fresh script scope, so
    # a root-level helper is invisible to the tests (measured: CommandNotFound
    # on every It).
    function Invoke-Matrix {
        param(
            # Defaults model a REAL container: env always carries at least PATH
            # and logs always carry something. An empty dump is "no signal" to
            # the script (by design), so scenarios that WANT that pass
            # -EnvLines @() explicitly.
            [string]$Ps = 'claudish-sidecar|claudish-claudish-proxy|Up 2 hours (healthy)',
            [string[]]$EnvLines = @('PATH=/usr/bin'),
            [string]$Created = '2026-10-27T17:49:52.123456789Z',
            [string]$ImageCreated = '',
            [string]$Ports = '{"3000/tcp":[{"HostIp":"","HostPort":"3000"}]}',
            # Host bounds (#291 grain 7), in HostConfig's raw bytes. The default
            # is the shape this seat's sidecar actually runs (1g/1g/512); ''
            # models "the read gave no signal" - a different finding than 0.
            [string]$Bounds = '1073741824|1073741824|512',
            [string[]]$Logs = @('2026-10-28T23:09:14.145886697Z [Relay] NOMINAL after 3 OK heartbeats'),
            # Loopback port 1 refuses in microseconds: the LAN cell is a
            # measured 'unreachable' in every pre-existing scenario, so no pin
            # depends on the CI runner's LAN and no test waits 2 s.
            [string]$LanHub = '127.0.0.1:1',
            # The healthcheck of the container under test, as the inspect
            # prints it: the probe as JSON, '#', the live status. The default
            # is the #1267 liveness probe.
            [string]$Healthcheck = '{"Test":["CMD","bun","run","packages/cli/src/fork/server/healthcheck-liveness.ts"],"Interval":30000000000,"Timeout":5000000000,"Retries":3,"StartPeriod":10000000000}#healthy',
            # The probe of a SECOND claudish container (name matched: claudish-hub).
            # '' = it answers like the first one.
            [string]$Healthcheck2 = '',
            # The autoheal agent(s) of the host: the exact lines the targeted
            # inspect prints (a container name, then its matching env line).
            # '' = no container carries the key: a MEASURED "no agent here".
            [string]$AutohealAgents = '',
            # The label listing, "name|<label value>" per line. Read only
            # when an agent's scope names a label key instead of `all`.
            [string]$PsLabels = '',
            [switch]$AutohealDown,
            [switch]$NoSettings
        )
        $env:FM_TARGET = $script:MatrixPath
        $env:FM_LAN_HUB = $LanHub
        $env:FM_PS = $Ps
        $env:FM_ENV = ($EnvLines -join '@@')
        $env:FM_CREATED = $Created
        $env:FM_IMAGE_CREATED = $ImageCreated
        $env:FM_PORTS = $Ports
        $env:FM_BOUNDS = $Bounds
        $env:FM_LOGS = ($Logs -join '@@')
        $env:FM_HEALTHCHECK = $Healthcheck
        $env:FM_HEALTHCHECK2 = $Healthcheck2
        $env:FM_AUTOHEAL_AGENTS = $AutohealAgents
        $env:FM_PS_LABELS = $PsLabels
        $env:FM_AUTOHEAL_DOWN = ''
        if ($AutohealDown) { $env:FM_AUTOHEAL_DOWN = '1' }
        $env:FM_DOCKER_DOWN = ''
        $settingsPath = Join-Path $script:Drive ('settings-' + [guid]::NewGuid().ToString('N').Substring(0, 8) + '.json')
        if ($NoSettings) {
            $settingsPath = Join-Path $script:Drive 'definitely-absent-settings.json'
        } else {
            $json = @{ env = @{ ANTHROPIC_BASE_URL = 'http://localhost:3000' } } | ConvertTo-Json -Depth 4
            [System.IO.File]::WriteAllText($settingsPath, $json, (New-Object System.Text.UTF8Encoding($false)))
        }
        $env:FM_SETTINGS_PATH = $settingsPath
        $out = & $script:ChildExe -NoProfile -File $script:WrapperPath 2>&1 | Out-String
        [pscustomobject]@{ Out = $out; Code = $LASTEXITCODE }
    }
}

Describe 'fleet-matrix' {
    AfterEach {
        # Pester 6 refuses ROOT-level teardowns, so the FM_* scaffold env vars
        # are cleared here, inside the Describe.
        Remove-Item Env:FM_PS, Env:FM_ENV, Env:FM_CREATED, Env:FM_IMAGE_CREATED, Env:FM_PORTS,
            Env:FM_BOUNDS, Env:FM_LOGS, Env:FM_DOCKER_DOWN, Env:FM_SETTINGS_PATH, Env:FM_TARGET,
            Env:FM_LAN_HUB, Env:FM_HEALTHCHECK, Env:FM_HEALTHCHECK2, Env:FM_AUTOHEAL_AGENTS, Env:FM_PS_LABELS,
            Env:FM_AUTOHEAL_DOWN -ErrorAction SilentlyContinue
    }

    Context 'the full row, measured from live objects' {
        It 'renders every cell and exits 0 on a fully measured row' {
            $r = Invoke-Matrix -EnvLines @(
                'PATH=/usr/bin',
                'CLAUDISH_RELAY_UPSTREAM=https://models.myia.io',
                'CLAUDISH_FAILOVER_SONNET=zai@glm-4.5-air>ds@fake-payg',
                'CLAUDISH_FAILOVER_ACTIVE=sonnet',
                'CLAUDISH_FAILOVER_HAIKU='
            ) -Logs @('2026-10-28T23:09:14.145886697Z [Relay] NOMINAL after 3 OK heartbeats')
            # ACTIVE carries a value too - the fleet regex counts it, on purpose.
            # The row is anchored to its END: 13 cells, the LAN cell last, the
            # two #1273 cells (healthcheck form, autoheal scope) just before it.
            $r.Out | Should -Match '\| MYIA-[A-Z0-9-]+ \| claudish-sidecar \| 3000 \| 2026-10-27 \| https://models\.myia\.io \| unreachable \| http://localhost:3000 \| 2 names / 1 role cascade\(s\) \| 1g/1g/512 \| 1 in tail, last 2026-10-28T23:09:14\.145886697Z \| liveness \(healthy\) \| none \| unreachable( \(timeout\))? \|\s*$'
            $r.Code | Should -Be 0
        }

        It 'renders a HUB seat (no upstream var) as a measured state, not an unknown' {
            $r = Invoke-Matrix -EnvLines @('PATH=/usr/bin')
            $r.Out | Should -Match '\(unset - local\)'
            $r.Code | Should -Be 0
        }

        It 'prints the IMAGE created date, never the container one (measured 29/10 po-2023)' {
            # Live defect this pins: a seat recreated this morning read
            # "2026-10-29" while serving an image built 2026-10-10, because the
            # cell took the container's {{.Created}}. Fix reads {{.Image}} then
            # the image's own Created; the two must be observably distinct here.
            $r = Invoke-Matrix -Created '2026-10-29T09:01:00.000000000Z' -ImageCreated '2026-10-10T15:54:25.145147155Z'
            $r.Out | Should -Match '\| 2026-10-10 \|'
            $r.Out | Should -Not -Match '\| 2026-10-29 \|'
            $r.Code | Should -Be 0
        }
    }

    Context 'armed by VALUE, never by name (#711/#730)' {
        It 'counts zero armed when every failover NAME is present but empty' {
            $r = Invoke-Matrix -EnvLines @(
                'CLAUDISH_FAILOVER_OPUS=',
                'CLAUDISH_FAILOVER_SONNET=',
                'CLAUDISH_FAILOVER_HAIKU=',
                'CLAUDISH_FAILOVER_FABLE=',
                'CLAUDISH_FAILOVER_ACTIVE=',
                'CLAUDISH_FAILOVER_DIRECTION=',
                'PATH=/usr/bin'
            )
            $r.Out | Should -Match '0 names / 0 role cascade\(s\)'
        }

        It 'counts only the non-empty values when names and values are mixed' {
            $r = Invoke-Matrix -EnvLines @(
                'CLAUDISH_FAILOVER_OPUS=',
                'CLAUDISH_FAILOVER_HAIKU=',
                'CLAUDISH_FAILOVER_HAIKU_LABEL=',
                'CLAUDISH_FAILOVER_SONNET=zai@glm-4.5-air',
                'PATH=/usr/bin'
            )
            $r.Out | Should -Match '1 names / 1 role cascade\(s\)'
        }
    }

    Context 'single-container seats (the PS unrolling regression)' {
        It 'renders the whole container name, not its first character' {
            $r = Invoke-Matrix
            $r.Out | Should -Match '\| claudish-sidecar \| 3000 \|'
            $r.Out | Should -Not -Match '\| c \||\| claudish \|'
            $r.Code | Should -Be 0
        }

        It 'joins multiple containers with +' {
            $r = Invoke-Matrix -Ps 'claudish-sidecar|claudish-claudish-proxy|Up 2 hours@@claudish-hub|claudish-claudish-proxy|Up 3 weeks'
            $r.Out | Should -Match 'claudish-sidecar \+ claudish-hub'
        }
    }

    Context 'UNKNOWN is a first-class value' {
        It 'renders the docker-unreachable row as ?, not as "no container"' {
            $env:FM_TARGET = $script:MatrixPath
            $env:FM_PS = ''; $env:FM_ENV = ''; $env:FM_CREATED = ''; $env:FM_PORTS = ''; $env:FM_LOGS = ''
            $env:FM_DOCKER_DOWN = '1'; $env:FM_LAN_HUB = '127.0.0.1:1'
            $settingsPath = Join-Path $script:Drive 's-down.json'
            $json = @{ env = @{ ANTHROPIC_BASE_URL = 'http://localhost:3000' } } | ConvertTo-Json -Depth 4
            [System.IO.File]::WriteAllText($settingsPath, $json, (New-Object System.Text.UTF8Encoding($false)))
            $env:FM_SETTINGS_PATH = $settingsPath
            $out = & $script:ChildExe -NoProfile -File $script:WrapperPath 2>&1 | Out-String
            $out | Should -Match '\| \? \| \? \| \? \| \? \| \? \| http://localhost:3000 \| \? \| \? \| \? \| \? \| \? \|'
            $out | Should -Match 'docker unreachable'
            $LASTEXITCODE | Should -Be 2
            Remove-Item Env:FM_PS, Env:FM_ENV, Env:FM_CREATED, Env:FM_PORTS, Env:FM_LOGS,
                Env:FM_DOCKER_DOWN, Env:FM_SETTINGS_PATH, Env:FM_TARGET, Env:FM_LAN_HUB -ErrorAction SilentlyContinue
        }

        It 'renders "none" when docker is up but holds no claudish container' {
            $r = Invoke-Matrix -Ps 'nginx|nginx:latest|Up 3 days'
            # The healthcheck cell has no container to read ('-'), but the
            # autoheal cell is HOST-level and stays measured: 'none'.
            $r.Out | Should -Match '\| none \| - \| - \| - \| - \| http://localhost:3000 \| - \| - \| - \| - \| none \|'
            $r.Code | Should -Be 0
        }

        It 'flags exit 1 when the client settings file is unreadable (client cell ?)' {
            $r = Invoke-Matrix -NoSettings
            $r.Out | Should -Match '\| unreachable \| \? \| 0 names / 0 role cascade\(s\) \|'
            $r.Code | Should -Be 1
        }

        It 'flags exit 1 when inspect finds nothing for the first container' {
            # ps lists a container, inspect answers nothing: cells read ?, not blank.
            # /health stays measured (-HealthPort 1 is operator input, not docker).
            # The healthcheck is a container read too -> '?'; the autoheal cell
            # is a HOST read -> it stays measured ('none').
            $r = Invoke-Matrix -EnvLines @() -Created '' -Ports ''
            $r.Out | Should -Match '\| claudish-sidecar \| \? \| \? \| \? \| unreachable \| http://localhost:3000 \| \? \| \? \| 1 in tail, last [^|]+ \| \? \| none \|'
            $r.Code | Should -Be 1
        }
    }

    Context 'container bounds (#291 grain 7)' {
        It 'prints the bounds column in the header' {
            $r = Invoke-Matrix
            $r.Out | Should -Match '\| bounds \(mem/swap/pids\) \|'
        }

        It 'renders the live HostConfig limits as mem/swap/pids, exit 0' {
            # A 'docker update' bound dies at the next recreate, so the compose
            # file cannot answer this cell - the column reads the container.
            $r = Invoke-Matrix
            $r.Out | Should -Match '\| 1g/1g/512 \|'
            $r.Code | Should -Be 0
        }

        It 'renders an unbounded container as a measured none, not an unknown' {
            # 0 in HostConfig = genuinely unlimited. That is a FINDING (this
            # container can eat the host), so the row stays fully measured.
            $r = Invoke-Matrix -Bounds '0|0|0'
            $r.Out | Should -Match '\| none/none/none \|'
            $r.Code | Should -Be 0
        }

        It 'renders a nil PidsLimit as none beside real memory bounds' {
            $r = Invoke-Matrix -Bounds '2147483648|2147483648|<no value>'
            $r.Out | Should -Match '\| 2g/2g/none \|'
            $r.Code | Should -Be 0
        }

        It 'renders ? and exit 1 when the bounds read gives no signal' {
            # Empty inspect output is the '?' class, never 'none': an unreadable
            # limit must not read as "unlimited", the same silence the cascade
            # column refuses for "0 armed".
            $r = Invoke-Matrix -Bounds ''
            $r.Out | Should -Match '\| \? \| 1 in tail'
            $r.Code | Should -Be 1
        }

        It 'renders the whole cell ? when only part of the bound is readable' {
            $r = Invoke-Matrix -Bounds '1073741824|garbage|512'
            $r.Out | Should -Match '\| \? \| 1 in tail'
            $r.Code | Should -Be 1
        }

        # It NAME carries no angle brackets on purpose: Pester expands
        # <token> in It names as a TestCases template, and '<no value>'
        # became $($no value) -> ParseException before the body ever ran.
        It 'renders a no-value memory token as ?, not none (review c.6891742489)' {
            # Memory / MemorySwap are plain int64 in Docker - a real read never
            # produces <no value> or <nil>. If one appears anyway, the read
            # gave NO signal: '?' and exit 1, never 'none', which would say
            # "this container can eat the host" off an unmeasured field.
            # Measured under PS 5.1: the deleted line 89 rendered none/1g/512.
            $r = Invoke-Matrix -Bounds '<no value>|1073741824|512'
            $r.Out | Should -Match '\| \? \| 1 in tail'
            $r.Out | Should -Not -Match 'none/1g'
            $r.Code | Should -Be 1
            $r = Invoke-Matrix -Bounds '1073741824|<nil>|512'
            $r.Out | Should -Match '\| \? \| 1 in tail'
            $r.Code | Should -Be 1
        }
    }

    Context 'healthcheck form, read from the RUNNING container (#1273 point 2)' {
        It 'prints both new columns in the header, before the LAN column' {
            $r = Invoke-Matrix
            $r.Out | Should -Match '\| relay transitions \| healthcheck \(live\) \| autoheal \(live\) \| LAN hub reachability \|'
        }

        It 'renders the #1267 liveness probe as liveness, with the live status' {
            $r = Invoke-Matrix
            $r.Out | Should -Match '\| 1 in tail, last [^|]+ \| liveness \(healthy\) \| none \|'
            $r.Code | Should -Be 0
        }

        It 'renders the old wget probe as 200-only, never as liveness (po-2027, measured 29/11)' {
            # The compose on disk asked for the liveness probe while the
            # image in service still ran `wget`: the cell must say what the
            # CONTAINER has, which is the finding.
            $r = Invoke-Matrix -Healthcheck '{"Test":["CMD","wget","-qO-","http://0.0.0.0:3000/health"],"Interval":30000000000}#healthy'
            $r.Out | Should -Match '\| 200-only \(healthy\) \| none \|'
            $r.Out | Should -Not -Match 'liveness'
            $r.Code | Should -Be 0
        }

        It 'carries the live unhealthy status beside the form' {
            $r = Invoke-Matrix -Healthcheck '{"Test":["CMD","wget","-qO-","http://0.0.0.0:3000/health"]}#unhealthy'
            $r.Out | Should -Match '\| 200-only \(unhealthy\) \|'
        }

        It 'renders a container without a healthcheck as a measured none' {
            # 'null' is what the template prints for a nil Healthcheck.
            $r = Invoke-Matrix -Healthcheck 'null#none'
            $r.Out | Should -Match '\| 1 in tail, last [^|]+ \| none \| none \|'
            $r.Code | Should -Be 0
        }

        It 'renders a disabled probe (Test NONE) as a measured none' {
            $r = Invoke-Matrix -Healthcheck '{"Test":["NONE"]}#none'
            $r.Out | Should -Match '\| 1 in tail, last [^|]+ \| none \| none \|'
            $r.Code | Should -Be 0
        }

        It 'renders an unknown probe shape as other, never as one of the known forms' {
            $r = Invoke-Matrix -Healthcheck '{"Test":["CMD-SHELL","curl -f http://localhost:3000/health || exit 1"]}#healthy'
            $r.Out | Should -Match '\| other \(healthy\) \|'
            $r.Code | Should -Be 0
        }

        It 'renders ? and exit 1 when the healthcheck read gives no signal' {
            # An unreadable probe must never read as one of the known forms.
            $r = Invoke-Matrix -Healthcheck ''
            $r.Out | Should -Match '\| 1 in tail, last [^|]+ \| \? \| none \|'
            $r.Out | Should -Not -Match 'liveness|200-only'
            $r.Code | Should -Be 1
        }

        It 'renders ? and exit 1 on a payload it cannot parse' {
            $r = Invoke-Matrix -Healthcheck 'not-json#healthy'
            $r.Out | Should -Match '\| 1 in tail, last [^|]+ \| \? \| none \|'
            $r.Code | Should -Be 1
        }

        It 'reads EVERY claudish container of the seat, not only the first (review c.7270824909)' {
            # A seat running two claudish containers: printing one probe for
            # both would claim a form never measured for the second.
            $r = Invoke-Matrix -Ps 'claudish-sidecar|Up@@claudish-hub|Up' `
                -Healthcheck '{"Test":["CMD","bun","run","healthcheck-liveness.ts"]}#healthy' `
                -Healthcheck2 '{"Test":["CMD","wget","-qO-","http://0.0.0.0:3000/health"]}#healthy'
            $r.Out | Should -Match '\| liveness \(healthy\); 200-only \(healthy\) \|'
            $r.Code | Should -Be 0
        }

        It 'renders ? when the SECOND container''s probe gives no signal, instead of hiding it behind the first' {
            # The partial-answer trap: reading only the first container would
            # render a green cell while one probe was never measured.
            $r = Invoke-Matrix -Ps 'claudish-sidecar|Up@@claudish-hub|Up' `
                -Healthcheck '{"Test":["CMD","bun","run","healthcheck-liveness.ts"]}#healthy' `
                -Healthcheck2 'not-json#healthy'
            $r.Out | Should -Match '\| \? \| none \|'
            $r.Out | Should -Not -Match 'liveness \(healthy\) \|'
            $r.Code | Should -Be 1
        }
    }

    Context 'autoheal scope, read from the HOST (#1273 points 1 and 2)' {
        It 'renders none when no container on the host runs an autoheal agent (measured, not unknown)' {
            $r = Invoke-Matrix
            $r.Out | Should -Match '\| liveness \(healthy\) \| none \|'
            $r.Code | Should -Be 0
        }

        It 'names the amplifier: an agent with scope all, a claudish container in scope (#1263)' {
            # willfarrell/autoheal semantics: AUTOHEAL_CONTAINER_LABEL=all
            # watches EVERY container on the host, labelled or not.
            $r = Invoke-Matrix -Ps 'claudish-sidecar|claudish-claudish-proxy|Up 2 hours@@qdrant_autoheal|willfarrell/autoheal:latest|Up 3 weeks' `
                -AutohealAgents '/qdrant_autoheal AUTOHEAL_CONTAINER_LABEL=all'
            $r.Out | Should -Match '\| liveness \(healthy\) \| all \(agent=qdrant_autoheal\) in-scope=claudish-sidecar \|'
            $r.Code | Should -Be 0
        }

        It 'says in-scope=none when an all-scope agent runs but the seat holds no claudish container' {
            $r = Invoke-Matrix -Ps 'qdrant_autoheal|willfarrell/autoheal:latest|Up 3 weeks' `
                -AutohealAgents '/qdrant_autoheal AUTOHEAL_CONTAINER_LABEL=all'
            $r.Out | Should -Match '\| none \| - \| - \| - \| - \| http://localhost:3000 \| - \| - \| - \| - \| all \(agent=qdrant_autoheal\) in-scope=none \|'
            $r.Code | Should -Be 0
        }

        It 'reads a scoped agent against the label its scope names, and finds no claudish container' {
            $r = Invoke-Matrix -Ps 'claudish-sidecar|claudish-claudish-proxy|Up 2 hours@@qdrant_autoheal|willfarrell/autoheal:latest|Up 3 weeks' `
                -AutohealAgents '/qdrant_autoheal AUTOHEAL_CONTAINER_LABEL=autoheal' `
                -PsLabels 'claudish-sidecar|@@qdrant_autoheal|'
            $r.Out | Should -Match '\| label=autoheal \(agent=qdrant_autoheal\) in-scope=none \|'
            $r.Code | Should -Be 0
        }

        It 'reads a scoped agent against the label its scope names, and finds the claudish container that carries it' {
            $r = Invoke-Matrix -Ps 'claudish-sidecar|claudish-claudish-proxy|Up 2 hours@@qdrant_autoheal|willfarrell/autoheal:latest|Up 3 weeks' `
                -AutohealAgents '/qdrant_autoheal AUTOHEAL_CONTAINER_LABEL=autoheal' `
                -PsLabels 'claudish-sidecar|true@@nginx|'
            $r.Out | Should -Match '\| label=autoheal \(agent=qdrant_autoheal\) in-scope=claudish-sidecar \|'
            $r.Code | Should -Be 0
        }

        It 'renders ? and exit 1 when the agent read gives no signal' {
            $r = Invoke-Matrix -AutohealDown
            $r.Out | Should -Match '\| liveness \(healthy\) \| \? \|'
            $r.Code | Should -Be 1
        }

        It 'renders ? and exit 1 when the agent declares an EMPTY scope (mutant B6)' {
            # The image treats an empty label as its default, which heals
            # everything - and that default is not measurable from here, so the
            # cell is UNKNOWN, never 'none'. Mutant B6 flipped this branch and
            # survived; it is pinned by the verdict, not by the wording.
            $r = Invoke-Matrix -Ps 'claudish-sidecar|Up@@qdrant_autoheal|willfarrell/autoheal:latest|Up 3 weeks' `
                -AutohealAgents '/qdrant_autoheal AUTOHEAL_CONTAINER_LABEL='
            $r.Out | Should -Match '\| liveness \(healthy\) \| \? \|'
            $r.Code | Should -Be 1
        }

        It 'renders ? for a scope that is not a label-key shape, and never reaches a template (mutant B7)' {
            # FM_PS_LABELS is NOT empty on purpose: without the shape check the
            # quoted key would be sent to docker, the fake would answer, and the
            # cell would claim in-scope=claudish-sidecar. The verdict is what
            # discriminates the guard from the mutant.
            $r = Invoke-Matrix -Ps 'claudish-sidecar|Up@@qdrant_autoheal|willfarrell/autoheal:latest|Up 3 weeks' `
                -AutohealAgents '/qdrant_autoheal AUTOHEAL_CONTAINER_LABEL=bad"key' `
                -PsLabels 'claudish-sidecar|true'
            $r.Out | Should -Match '\| liveness \(healthy\) \| \? \|'
            $r.Out | Should -Not -Match 'in-scope=claudish-sidecar'
            $r.Code | Should -Be 1
        }

        It 'reads a label at value false as OUT of scope - autoheal filters on =true (review c.7270824909)' {
            # A container labelled autoheal=false is NOT healed by the agent;
            # rendering it in-scope was a false alarm on ai-01.
            $r = Invoke-Matrix -Ps 'claudish-sidecar|Up@@qdrant_autoheal|willfarrell/autoheal:latest|Up 3 weeks' `
                -AutohealAgents '/qdrant_autoheal AUTOHEAL_CONTAINER_LABEL=autoheal' `
                -PsLabels 'claudish-sidecar|false'
            $r.Out | Should -Match '\| label=autoheal \(agent=qdrant_autoheal\) in-scope=none \|'
            $r.Code | Should -Be 0
        }

        It 'never prints an env value other than the one key it targets' {
            # The cluster x-proxy-key lives in the same env as the agent's
            # key. The read is server-side and prints ONE key: the script
            # never holds the rest, so it cannot leak it. FAKE values on
            # purpose - the discipline of the whole suite.
            $r = Invoke-Matrix -Ps 'claudish-sidecar|claudish-claudish-proxy|Up 2 hours@@qdrant_autoheal|willfarrell/autoheal:latest|Up 3 weeks' `
                -AutohealAgents '/qdrant_autoheal AUTOHEAL_CONTAINER_LABEL=all@@X_PROXY_KEY=FAKE-NOT-A-REAL-KEY'
            $r.Out | Should -Match 'in-scope=claudish-sidecar'
            $r.Out | Should -Not -Match 'FAKE-NOT-A-REAL-KEY'
        }
    }

    Context 'LAN hub reachability (#291 grain 6)' {
        It 'renders ok against a live listener' {
            $listener = [System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::Loopback, 0)
            $listener.Start()
            try {
                $port = ([System.Net.IPEndPoint]$listener.LocalEndpoint).Port
                $r = Invoke-Matrix -LanHub ("127.0.0.1:{0}" -f $port)
                $r.Out | Should -Match '\| ok \(\d+ ms\) \|'
                $r.Code | Should -Be 0
            } finally { $listener.Stop() }
        }

        It 'renders a refused connect as a measured unreachable, exit 0' {
            # A port the OS just handed us and we released: connect is refused.
            # The column is a measurement either way - an unreachable LAN path
            # is a finding, not an unknown, so the exit code must stay 0.
            $listener = [System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::Loopback, 0)
            $listener.Start()
            $port = ([System.Net.IPEndPoint]$listener.LocalEndpoint).Port
            $listener.Stop()
            $r = Invoke-Matrix -LanHub ("127.0.0.1:{0}" -f $port)
            # Anchor at end of row: the LAN cell is the LAST column, while the
            # /health cell also renders 'unreachable' under -HealthPort 1 and
            # would satisfy an unanchored match (vacant pin found in review).
            # Both measured forms are accepted: a released loopback port
            # refuses fast on some hosts ('unreachable') and sits out the 2 s
            # bound on others ('unreachable (timeout)') - measured po-2027.
            $r.Out | Should -Match '\| unreachable( \(timeout\))? \|\s*$'
            $r.Code | Should -Be 0
        }

        It 'renders ? and exit 1 for a malformed target (instrument fault)' {
            $r = Invoke-Matrix -LanHub 'not-a-host-port'
            $r.Out | Should -Match '\| \? \|\s*$'
            $r.Code | Should -Be 1
        }
    }
}
