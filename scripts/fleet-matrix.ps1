<#
.SYNOPSIS
Generate this machine's row of the #291 relay+sidecar control matrix, from
live objects only - never from intent, never from a hand-maintained table.

.DESCRIPTION
Issue #291's defect is not missing rows; it is that every row was hand-read
once and nothing regenerates it (po-2023's cadrage: "generate, don't
maintain"). This script emits one machine's row where EVERY cell is one
read-only command away, reusing the audit v2 skeleton (container state, env
BY VALUE, config-home provenance) and adding the two cells it lacks: the
client's live ANTHROPIC_BASE_URL and the container's live
CLAUDISH_RELAY_UPSTREAM.

#1273 point 2 adds the two cells that decide whether an incident on this
seat can cut a stream:
- **healthcheck (live)** - the FORM of the probe the RUNNING container
  actually has, next to its live status. #1263: a 200-only probe reads a 503
  'stalled' as a failure, and an external autoheal then restarts the sidecar
  without a drain (6 streams cut, 29/11 03:27:54Z). The compose file says
  what the probe SHOULD be; only the container says what it IS - measured
  po-2027: the compose asked for the liveness probe (#1267) while the image
  in service still ran `wget` (a 200-only probe), because `compose up -d`
  without `--build` does not rebuild the image.
- **autoheal (live)** - the HOST's autoheal amplifier: which agent runs
  here, the scope it watches (`all` = every container on the host), and
  whether a CLAUDISH container is in that scope. An agent with scope `all`
  restarts our sidecar on a 503, undrained.

Cells that cannot be measured render '?' - UNKNOWN is a first-class value
(a blank would read as "ok", the exact error the matrix exists to prevent).

Read-only: no container is touched, restarted or drained. URLs and counts
are printed; credential VALUES never are (key NAMES only where a cell needs
existence, and there is no such cell today).

.PARAMETER SettingsPath
The Claude Code settings file whose env.ANTHROPIC_BASE_URL is the client
cell. Default $env:USERPROFILE\.claude\settings.json.

.PARAMETER HealthPort
Port for the /health probe when it cannot be derived from the container's
published port map. Default: derived.

.PARAMETER LanHub
The LAN hub entry (host:port) the on-LAN machines must reach. The matrix has
always shown the client's base_url without saying whether that path answers;
the column added for grain 6 of #291 (po-2027's 29/10 proposal: LAN False
while the WAN returned 200) closes that. A TCP refusal and an HTTP error are
different findings, so the probe is a TCP connect - bounded at 2 s, because a
matrix row must never hang a cycle on a dead path.

.OUTPUTS
A detail block then one markdown table row (the #291 shape, subset
measurable from this seat). Exit 0 on a fully measured row, 1 when at least
one cell read '?', 2 when docker is unreachable (the whole row is '?' then).

.EXAMPLE
pwsh -NoProfile -File scripts/fleet-matrix.ps1
#>
[CmdletBinding()]
param(
    [string]$SettingsPath = (Join-Path $env:USERPROFILE '.claude\settings.json'),
    [int]$HealthPort = 0,
    [string]$LanHub = '192.168.0.50:3000'
)

$ErrorActionPreference = 'Stop'
$script:MatrixExitCode = 0

function Get-DockerLines([string[]]$Arguments) {
    # Output-based, like the audit: $LASTEXITCODE is not set by Pester mocks.
    # No output = no signal: PowerShell delivers an empty pipeline to the
    # caller as $null - exactly the "docker unreachable" semantics we want,
    # for free (the same unrolling trap the comma-wrap in Get-ClaudishContainers
    # guards against, working FOR us here). A live container's ps/inspect/logs
    # never emit zero lines, so $null never masks a measured empty set.
    try { return @(& docker @Arguments 2>$null) } catch { return $null }
}

function Get-ClaudishContainers {
    # Names of every claudish container, running or not: a stopped sidecar is
    # a finding, not noise.
    $lines = Get-DockerLines @('ps', '-a', '--format', '{{.Names}}|{{.Image}}|{{.Status}}')
    if ($null -eq $lines) { return $null }
    # Comma-wrap the filtered result: a function that emits an EMPTY array
    # delivers $null to the caller (empty pipelines emit nothing), which made
    # a claud-less seat render as "docker unreachable" - a finding about the
    # instrument where the finding is about the fleet (caught by the "none"
    # pin). $null stays reserved for "docker gave no signal".
    return , @($lines | Where-Object { $_ -match 'claud' })
}

function Format-ByteLimit([string]$Raw) {
    # HostConfig.Memory / MemorySwap, in bytes. THREE outcomes, and they are not
    # the same finding:
    #   'none'  -> the container is genuinely unbounded (0). A measured state.
    #   '1g'    -> bounded, rendered in the largest exact unit.
    #   $null   -> no signal (empty, <nil>, <no value>, garbage): the caller
    #              renders '?'. An unreadable limit must never read as 'none',
    #              exactly like a blank cascade cell never reads as "0 armed".
    if ([string]::IsNullOrWhiteSpace($Raw)) { return $null }
    $t = $Raw.Trim()
    # '<no value>' / '<nil>' fall through to TryParse and fail -> $null ('?'):
    # Memory and MemorySwap are plain int64 in Docker, so a real read never
    # produces either form — if one appears, the read gave NO signal, and the
    # matrix must say '?' (exit 1), never 'none' ("can eat the host" off an
    # unmeasured field). Measured under PS 5.1 by review c.6891742489.
    $n = [long]0
    if (-not [long]::TryParse($t, [ref]$n)) { return $null }
    if ($n -le 0) { return 'none' }
    if ($n % 1GB -eq 0) { return ('{0}g' -f [long]($n / 1GB)) }
    if ($n % 1MB -eq 0) { return ('{0}m' -f [long]($n / 1MB)) }
    return ('{0}b' -f $n)
}

function Format-ContainerBounds([string]$Raw) {
    # One inspect line, three fields: "<Memory>|<MemorySwap>|<PidsLimit>".
    # Rendered "mem/swap/pids" (e.g. 1g/1g/512). The whole cell is '?' when any
    # of the three cannot be read: a partially rendered bound would be read as
    # "this is the bound", which is the class of quiet lie the matrix exists for.
    # PidsLimit is a nil-able int in Docker: nil / 0 = unlimited.
    if ([string]::IsNullOrWhiteSpace($Raw)) { return $null }
    $parts = $Raw.Trim() -split '\|'
    if ($parts.Count -ne 3) { return $null }
    $mem = Format-ByteLimit $parts[0]
    $swap = Format-ByteLimit $parts[1]
    $pRaw = $parts[2].Trim()
    $pids = $null
    if ($pRaw -eq '<no value>' -or $pRaw -eq '<nil>' -or $pRaw -eq '') {
        $pids = 'none'
    } else {
        $p = [long]0
        if ([long]::TryParse($pRaw, [ref]$p)) { $pids = if ($p -le 0) { 'none' } else { "$p" } }
    }
    if ($null -eq $mem -or $null -eq $swap -or $null -eq $pids) { return $null }
    return ('{0}/{1}/{2}' -f $mem, $swap, $pids)
}

function Get-ContainerFacts([string]$Name) {
    # upstream, published host port, image created date, armed-by-value count,
    # role-cascade count - all from ONE inspect env dump + one created read.
    $env = Get-DockerLines @('inspect', $Name, '--format', '{{range .Config.Env}}{{println .}}{{end}}')
    if ($null -eq $env -or $env.Count -eq 0) { return $null }
    $upstream = $null
    foreach ($line in $env) {
        if ($line -like 'CLAUDISH_RELAY_UPSTREAM=*') { $upstream = $line.Substring('CLAUDISH_RELAY_UPSTREAM='.Length) }
    }
    # Armed BY VALUE, never by name: every container shows ~23+ failover NAMES
    # whether armed or not - the blindness this fleet keeps paying for (#711,
    # #730). A name with an empty value is NOT arming.
    $armedByValue = @($env | Where-Object { $_ -match '^CLAUDISH_FAILOVER_[A-Z0-9_]+=.+' }).Count
    $roleCascades = @($env | Where-Object { $_ -match '^CLAUDISH_FAILOVER_(OPUS|SONNET|HAIKU|FABLE)=.+' }).Count
    # The column is the IMAGE's created date, not the container's: a seat that
    # recreated this morning would otherwise read as "image built today" while
    # serving an image from three weeks ago (measured 29/10 on po-2023 —
    # container created 2026-10-29, image 9e280fb3a939 created 2026-10-10).
    $imageId = (Get-DockerLines @('inspect', $Name, '--format', '{{.Image}}') | Select-Object -First 1)
    $created = if ($imageId) {
        Get-DockerLines @('image', 'inspect', $imageId, '--format', '{{.Created}}') | Select-Object -First 1
    } else { $null }
    $ports = (Get-DockerLines @('inspect', $Name, '--format', '{{json .HostConfig.PortBindings}}') | Select-Object -First 1)
    # Host bounds (#303 / #917): the compose sets mem_limit, memswap_limit and
    # pids_limit; a `docker update` bound dies at the next recreate, so the LIVE
    # HostConfig is the only place that says what is actually enforced. One read.
    $bounds = Format-ContainerBounds (Get-DockerLines @('inspect', $Name, '--format',
            '{{.HostConfig.Memory}}|{{.HostConfig.MemorySwap}}|{{.HostConfig.PidsLimit}}') | Select-Object -First 1)
    # JSON form: {"3000/tcp":[{"HostIp":"","HostPort":"3000"}]} - the KEY is
    # the container port; the host port lives in HostPort. Match HostPort
    # first, else a 1:1 mapping silently reports the container port as host.
    $hostPort = $null
    if ($ports -match '"HostPort":"(\d+)"') { $hostPort = $Matches[1] }
    [pscustomobject]@{
        Upstream      = $upstream
        ArmedByValue  = $armedByValue
        RoleCascades  = $roleCascades
        ImageCreated  = $created
        HostPort      = $hostPort
        Bounds        = $bounds
    }
}

function Get-HealthcheckForm([string]$Name) {
    # The healthcheck FORM - what command answers - and the LIVE status, both
    # read from the RUNNING container, never from the compose file. The
    # probe's Test array comes back as JSON ('null' when the container has no
    # healthcheck at all); the status comes from the same inspect, so the
    # form and the verdict can never come from two different reads.
    #   liveness    -> the #1267 probe: ANY answer is alive (a 503 is an
    #                  answer, not a failure)
    #   200-only    -> the old `wget` probe: a 503 'stalled' reads as a
    #                  failure, and an external autoheal then restarts the
    #                  sidecar WITHOUT a drain (#1263, 6 streams cut)
    #   none        -> no healthcheck configured: measured, not unknown
    #   '?'         -> the read gave no signal (unknown, never a blank)
    $raw = Get-DockerLines @('inspect', $Name, '--format',
        '{{json .Config.Healthcheck}}#{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}')
    if ($null -eq $raw -or $raw.Count -eq 0) { return $null }
    $line = ($raw | Select-Object -First 1)
    # '#' separates the JSON from the status, and the split takes the FIRST
    # one. A '#' CAN appear inside a CMD-SHELL probe's JSON (a shell command
    # may contain one); when it does, the payload is truncated, ConvertFrom-Json
    # throws and the read returns $null -> '?'. That is the point: a broken
    # split fails loudly instead of rendering a plausible cell (review
    # c.7270824909 corrected an earlier comment that claimed '#' was
    # impossible there).
    if ($line -notmatch '#') { return $null }
    $parts = $line -split '#', 2
    $json = $parts[0]
    $status = $parts[1]
    $form = 'none'
    try {
        $hc = $json | ConvertFrom-Json
        if ($hc -and $hc.Test) {
            $test = (@($hc.Test) -join ' ')
            if ($test -match 'healthcheck-liveness\.ts') { $form = 'liveness' }
            elseif ($test -match 'wget') { $form = '200-only' }
            # A disabled probe is declared as Test ["NONE"]: no probe at all.
            elseif ($test -match '^\s*NONE\s*$') { $form = 'none' }
            else { $form = 'other' }
        }
    } catch { return $null }
    # No probe: a measured state, rendered bare - there is no status to print
    # beside it, and 'none (none)' would read as a doubled unknown.
    if ($form -eq 'none') { return 'none' }
    if ([string]::IsNullOrWhiteSpace($status)) { $status = 'none' }
    return ('{0} ({1})' -f $form, $status)
}

function Get-AutohealScope([string[]]$ClaudishNames) {
    # HOST-level: does an autoheal agent run on this host, what scope does it
    # watch, and would it restart a CLAUDISH container here?
    # The agent is identified by its OWN env key (AUTOHEAL_CONTAINER_LABEL) -
    # never by image name, never by a label convention: that key is the only
    # thing that says "this container heals others".
    # The env is read KEY BY KEY, server-side: the docker template prints the
    # ONE line it matches and nothing else, so no other value of that env
    # (the cluster x-proxy-key lives there) ever reaches this process, let
    # alone the output.
    # The full listing comes FIRST and the filters come after it: a filtered
    # listing that renders nothing is indistinguishable from an unreachable
    # docker (PowerShell unrolls an empty array into $null at the caller),
    # so "no autoheal here" must be derived from a listing that DID answer.
    $names = Get-DockerLines @('ps', '-a', '--format', '{{.Names}}')
    # No output at all reaches us as $null (PowerShell unrolls an empty array
    # at the caller), so the empty listing is already handled here: there is no
    # separate 'zero containers' branch below (review c.7270824909: the one
    # that used to exist was unreachable).
    if ($null -eq $names) { return $null }
    $all = @($names | ForEach-Object { ($_ -split '\|')[0] } | Where-Object { $_ })
    $argList = @('inspect') + $all + @('--format',
        '{{range .Config.Env}}{{if eq (index (split . `=`) 0) `AUTOHEAL_CONTAINER_LABEL`}}{{println (printf `%s %s` $.Name .)}}{{end}}{{end}}{{println .Name}}')
    $agentLines = Get-DockerLines $argList
    if ($null -eq $agentLines) { return $null }
    # The agent line carries ITS OWN name: a parse that attached an env line
    # to "the name above it" would depend on the ORDER, and docker's own
    # trailing newline puts an empty line between two containers (the
    # measured shape is name, blank, name). Order-independent: an agent line
    # is self-contained, so a stray blank line cannot lose it.
    # NO DOUBLE QUOTE in the template: Windows PowerShell 5.1 rebuilds the
    # command line of a native command and drops the quotes of an argument,
    # so a quoted template reaches docker broken ('function autoheal not
    # defined' on stderr - a TERMINATING error under
    # $ErrorActionPreference='Stop'). Go's raw strings (backquotes) carry
    # the same meaning with no quote character in the argument.
    $agents = @()
    foreach ($l in $agentLines) {
        if ($l -match '^(?<n>\S+) AUTOHEAL_CONTAINER_LABEL=(?<s>.*)$') {
            $agents += [pscustomobject]@{ Name = ($Matches['n'] -replace '^/', ''); Scope = $Matches['s'] }
        }
    }
    # MEASURED LIMIT, stated so nobody reads 'none' as more than it is: the
    # agent is found only through AUTOHEAL_CONTAINER_LABEL in its own env. An
    # agent whose build DROPPED that key would be invisible here and the cell
    # would render 'none'. On the official image it cannot happen - `docker
    # image inspect willfarrell/autoheal` on ai-01 shows the image's own ENV
    # carries AUTOHEAL_CONTAINER_LABEL=autoheal, so every container from it has
    # the key (review c.7270824909). An EMPTY value is a different case and is
    # handled below: '?', never 'none'.
    if ($agents.Count -eq 0) { return 'none' }
    if ($null -eq $ClaudishNames) { $claudish = @() } else { $claudish = @($ClaudishNames) }
    $rendered = @()
    foreach ($ag in $agents) {
        if ([string]::IsNullOrWhiteSpace($ag.Scope)) {
            # An empty scope is not a scope: the image's default is not
            # measurable from here, so the cell is UNKNOWN, never a 'none'.
            return $null
        }
        if ($ag.Scope -eq 'all') {
            # Scope 'all' = every container on the host is watched, labels or
            # not. A claudish container on this host is therefore in scope.
            $scope = 'all'
            $inScope = $claudish
        } else {
            # A key that reaches a template is shape-checked first: a quote, a
            # backtick or a brace in it would break the template.
            if ($ag.Scope -notmatch '^[A-Za-z0-9._/-]+$') { return $null }
            $scope = ('label={0}' -f $ag.Scope)
            $labels = Get-DockerLines @('ps', '-a', '--format', ('{{.Names}}|{{.Label `{0}`}}' -f $ag.Scope))
            if ($null -eq $labels) { return $null }
            $inScope = @($labels | ForEach-Object {
                    $p = $_ -split '\|', 2
                    # The VALUE must be 'true': upstream autoheal filters on
                    # `label=<key>=true`, so a container labelled `<key>=false`
                    # is NOT healed by it - reading it as in scope renders a
                    # FALSE alarm in the cell (review c.7270824909, measured on
                    # ai-01). Same predicate as scripts/autoheal-guard.ps1.
                    if ($p.Count -eq 2 -and $p[1] -eq 'true') { $p[0] }
                } | Where-Object { $claudish -contains $_ })
        }
        $scopeNames = if ($inScope.Count -gt 0) { ($inScope -join ',') } else { 'none' }
        $rendered += ('{0} (agent={1}) in-scope={2}' -f $scope, $ag.Name, $scopeNames)
    }
    return ($rendered -join '; ')
}

function Get-HealthRole([int]$Port) {
    if ($Port -le 0) { return $null }
    try {
        $h = Invoke-RestMethod -Uri ("http://localhost:{0}/health" -f $Port) -TimeoutSec 5
        if ($h.role) { return "$($h.role)" }
        return 'reachable'
    } catch { return 'unreachable' }
}

function Get-LanHubReachability([string]$Target) {
    # TCP connect only: the column answers "does the LAN path answer at all"
    # (the 29/10 finding: LAN False while the WAN returned 200), and a TCP
    # refusal must not be confused with an HTTP error. A target that cannot
    # be parsed is '?' - an instrument fault, never a silent 'unreachable'.
    if ([string]::IsNullOrWhiteSpace($Target)) { return '?' }
    $i = $Target.LastIndexOf(':')
    $port = 0
    if ($i -le 0 -or -not [int]::TryParse($Target.Substring($i + 1), [ref]$port)) { return '?' }
    $hostName = $Target.Substring(0, $i)
    $sw = [System.Diagnostics.Stopwatch]::StartNew()
    $client = $null
    try {
        $client = [System.Net.Sockets.TcpClient]::new()
        # Wait(ms) throws on a faulted task (refused DNS name, refused port):
        # both mean "no path from here" and render the same measured value.
        $task = $client.ConnectAsync($hostName, $port)
        if (-not $task.Wait(2000)) { return 'unreachable (timeout)' }
        if ($client.Connected) { return ("ok ({0} ms)" -f $sw.ElapsedMilliseconds) }
        return 'unreachable'
    } catch { return 'unreachable' }
    finally { if ($client) { $client.Dispose() } }
}

function Get-ClientBaseUrl([string]$Path) {
    if (-not (Test-Path $Path)) { return '?' }
    try {
        $j = Get-Content -Raw $Path | ConvertFrom-Json
        $v = $j.env.ANTHROPIC_BASE_URL
        if ($v) { return "$v" }
        return '(unset)'
    } catch { return '?' }
}

function Get-RelayTransitions([string]$Name) {
    $logs = Get-DockerLines @('logs', $Name, '--tail', '800', '--timestamps')
    if ($null -eq $logs) { return $null }
    $t = @($logs | Where-Object { $_ -match '\[Relay\].*(AUTONOMOUS|NOMINAL)' })
    if ($t.Count -eq 0) { return '0 in tail' }
    $last = ($t[-1] -replace '^([0-9T:.Z-]+).*', '$1')
    return ("{0} in tail, last {1}" -f $t.Count, $last)
}

function Render-Row([string]$Machine, $Containers, [string]$LanCell, [string]$AutohealCell) {
    $cells = [System.Collections.Generic.List[string]]::new()
    $cells.Add($Machine)
    $client = Get-ClientBaseUrl $SettingsPath
    if ($client -eq '?') { $script:MatrixExitCode = [Math]::Max($script:MatrixExitCode, 1) }
    if ($null -eq $Containers) {
        # Docker gave NO signal: every docker-read cell is UNKNOWN and the
        # whole row is. The client cell does not depend on docker - it stays
        # measured (one honest cell beats a uniform '?'). The LAN cell is
        # docker-independent too and renders whatever the probe measured.
        $cells.AddRange([string[]]@('?', '?', '?', '?', '?', $client, '?', '?', '?'))
        $cells.Add('?')
        $cells.Add($AutohealCell)
        $cells.Add($LanCell)
        $script:MatrixExitCode = 2
        return ($cells -join ' | ')
    }
    # Re-array at the boundary, AFTER the null check: @($null) is a ONE-element
    # array, so re-arming first would make the null branch unreachable and a
    # dead docker would render as a phantom container. PowerShell also unrolls
    # a one-element array on return, so a single-container seat arrives as a
    # STRING and $Containers[0] would index its first CHARACTER (measured:
    # name "c", every inspect cell "?").
    $Containers = @($Containers)
    if ($Containers.Count -eq 0) {
        # No claudish container: a real, sayable state - not a blank. The
        # healthcheck cell has no container to read ('-'), but the autoheal
        # cell is host-level and stays measured: "an autoheal agent runs
        # here, and no claudish container is in its scope" is a finding.
        $cells.AddRange([string[]]@('none', '-', '-', '-', '-', $client, '-', '-', '-'))
        $cells.Add('-')
        $cells.Add($AutohealCell)
        $cells.Add($LanCell)
        if ($AutohealCell -eq '?') { $script:MatrixExitCode = [Math]::Max($script:MatrixExitCode, 1) }
        return ($cells -join ' | ')
    }
    $unknown = $false
    $cells.Add((@($Containers | ForEach-Object { ($_ -split '\|')[0] }) -join ' + '))
    # Bind the name FIRST: in argument mode `($x -split '\|')[0]` does not
    # index - the [0] would start a new token and the function would receive
    # garbage (measured: every inspect cell read '?').
    $firstName = ($Containers[0] -split '\|')[0]
    $facts0 = Get-ContainerFacts $firstName
    if ($null -eq $facts0) {
        # inspect gave nothing (container gone between ps and inspect): the
        # docker-derived cells are UNKNOWN, never blank - a blank reads "ok".
        $unknown = $true
        $cells.AddRange([string[]]@('?', '?', '?'))
    } else {
        if ($null -eq $facts0.HostPort) { $unknown = $true; $cells.Add('?') } else { $cells.Add($facts0.HostPort) }
        if ($facts0.ImageCreated) { $cells.Add(($facts0.ImageCreated -replace '^(\d{4}-\d{2}-\d{2}).*', '$1')) } else { $unknown = $true; $cells.Add('?') }
        # No upstream var = a measured HUB seat - a state, not an unknown.
        if ($null -eq $facts0.Upstream) { $cells.Add('(unset - local)') } else { $cells.Add($facts0.Upstream) }
    }
    $port = if ($HealthPort -gt 0) { $HealthPort } elseif ($null -ne $facts0 -and $null -ne $facts0.HostPort) { [int]$facts0.HostPort } else { 0 }
    $health = Get-HealthRole $port
    if ($null -eq $health) { $unknown = $true; $cells.Add('?') } else { $cells.Add($health) }
    $cells.Add($client)
    if ($null -eq $facts0) { $unknown = $true; $cells.Add('?') } else {
        $cells.Add(("{0} names / {1} role cascade(s)" -f $facts0.ArmedByValue, $facts0.RoleCascades))
    }
    # Bounds (#291 grain 7): from the container's LIVE HostConfig, never from the
    # compose file - a `docker update` bound and a compose bound look identical
    # in the file and differently in the container. '?' when the read gave nothing.
    if ($null -eq $facts0 -or $null -eq $facts0.Bounds) { $unknown = $true; $cells.Add('?') } else { $cells.Add($facts0.Bounds) }
    $transitions = Get-RelayTransitions $firstName
    if ($null -eq $transitions) { $unknown = $true; $cells.Add('?') } else { $cells.Add($transitions) }
    # Healthcheck form (#1273 point 2): from the RUNNING container. EVERY
    # claudish container of the row is read, not only the first: printing one
    # probe for two containers would claim a form that was never measured for
    # the second (review c.7270824909). Two containers render as
    # 'form (status); form (status)', in the row's own order.
    # '?' and exit 1 when ANY read gives no signal - an unreadable probe must
    # never read as one of the known forms, and a partial answer would hide it.
    $forms = @()
    $hcUnknown = $false
    foreach ($hcName in @($Containers | ForEach-Object { ($_ -split '\|')[0] })) {
        $f = Get-HealthcheckForm $hcName
        if ($null -eq $f) { $hcUnknown = $true } else { $forms += $f }
    }
    if ($hcUnknown -or $forms.Count -eq 0) { $unknown = $true; $cells.Add('?') } else { $cells.Add(($forms -join '; ')) }
    if ($AutohealCell -eq '?') { $unknown = $true }
    $cells.Add($AutohealCell)
    $cells.Add($LanCell)
    if ($unknown) { $script:MatrixExitCode = [Math]::Max($script:MatrixExitCode, 1) }
    return ($cells -join ' | ')
}

$machine = ("MYIA-" + $env:COMPUTERNAME).ToUpper() -replace 'MYIA-MYIA-', 'MYIA-'
$containers = Get-ClaudishContainers
$containerSummary = 'docker unreachable'
if ($null -ne $containers) {
    if ($containers.Count -eq 0) { $containerSummary = 'none' }
    else { $containerSummary = ($containers -join ' ; ') }
}
Write-Output "fleet-matrix (read-only) - $machine"
Write-Output ("  containers : {0}" -f $containerSummary)
Write-Output ""
$lanCell = Get-LanHubReachability $LanHub
if ($lanCell -eq '?') { $script:MatrixExitCode = [Math]::Max($script:MatrixExitCode, 1) }
# Autoheal is a HOST-level cell (like the LAN cell): computed once, from the
# full container listing. The claudish names come from the listing that
# already answered; when docker gave no signal the cell reads '?'.
$claudishNames = @()
if ($null -ne $containers) { $claudishNames = @($containers | ForEach-Object { ($_ -split '\|')[0] }) }
$autohealCell = Get-AutohealScope $claudishNames
if ($null -eq $autohealCell) { $autohealCell = '?' }
Write-Output "| machine | container(s) | host port | image | upstream (live) | /health role | client base_url (live) | cascade by value | bounds (mem/swap/pids) | relay transitions | healthcheck (live) | autoheal (live) | LAN hub reachability |"
Write-Output "|---|---|---|---|---|---|---|---|---|---|---|---|---|"
Write-Output ("| " + (Render-Row $machine $containers $lanCell $autohealCell) + " |")
exit $script:MatrixExitCode
