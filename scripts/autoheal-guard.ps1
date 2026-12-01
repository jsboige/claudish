<#
.SYNOPSIS
Read-only guard: would an autoheal agent on THIS host restart a claudish
container, without a drain?

.DESCRIPTION
#1263 (29/11 03:27:54Z): /health answered 503 'stalled' while 6 streams were
in flight, the compose healthcheck (a 200-only `wget`) failed on that status,
the container went 'unhealthy', and a HOST-side autoheal agent
(qdrant_autoheal, AUTOHEAL_CONTAINER_LABEL=all) restarted the sidecar
WITHOUT a drain: 6 streams cut.

The amplifier is the SCOPE of that agent. 'all' means every container on the
host, labelled or not - so any unhealthy container here is restarted by a
process that knows nothing about our drain. Changing that scope is a HOST
change, and the host is not ours to change: this guard only says, per cycle,
whether the amplifier is armed here.

Verdicts (exit code):
  0  OK        no autoheal agent on this host, or none whose scope reaches a
               claudish container
  2  AMPLIFIER an agent whose scope DOES reach a claudish container whose
               healthcheck is 200-only: a stalled 503 marks it unhealthy and
               it is restarted here, undrained. The scope alone is not enough
               (#1311): the form of the RUNNING container's healthcheck
               decides - liveness or none => 0, other/unreadable => 1
  1  UNKNOWN   a read gave no signal. Never 'OK': an unmeasured amplifier is
               not a disarmed one.

Read-only: nothing is started, stopped, labelled or restarted. The
recommended change is PRINTED, never applied - the host belongs to the lane
that owns it, and a guard that applied its own advice would be an outage.

Runs under Windows PowerShell 5.1 (the interpreter the scheduled tasks use)
and under pwsh 7, with the SAME verdict on both. That is not a detail: a
docker Go template carrying a double quote loses it on the 5.1 command line
(`{{.Label "autoheal"}}` reaches docker as `{{.Label autoheal}}`, and docker
answers 'function autoheal not defined' on stderr - a TERMINATING error under
$ErrorActionPreference='Stop'). Measured 30/11 po-2027: the guard answered
UNKNOWN under 5.1 and OK under pwsh 7, same host, same second. Every template
here therefore uses Go's RAW STRINGS (backquotes) - no quote character in a
native argument - and every key that reaches a template is shape-checked
first.

This is the sibling instrument of the 'autoheal (live)' cell of
scripts/fleet-matrix.ps1 (the fleet inventory, #1273 point 2): same facts,
different job - this one answers a yes/no and carries an exit code, and it
runs on a host that has no matrix.

.EXAMPLE
pwsh -NoProfile -File scripts/autoheal-guard.ps1
#>
[CmdletBinding()]
param(
    # Which containers must not be restarted undrained: a REGEX on the
    # container name. Default: every container whose name contains 'claud'.
    [string]$ContainerPattern = 'claud'
)

$ErrorActionPreference = 'Stop'
$script:GuardExitCode = 0

function Get-DockerLines([string[]]$Arguments) {
    # Output-based: $LASTEXITCODE is not set by Pester mocks. No output = no
    # signal - an empty pipeline reaches the caller as $null, which is exactly
    # the "docker unreachable" semantics wanted here.
    try { return @(& docker @Arguments 2>$null) } catch { return $null }
}

function Get-HostContainers {
    # The FULL listing, names + the autoheal label, one read. The filter comes
    # AFTER the read: a filtered listing that renders nothing is
    # indistinguishable from an unreachable docker (PowerShell unrolls an empty
    # array into $null at the caller), so "nothing here" must be derived from
    # a listing that DID answer.
    $lines = Get-DockerLines @('ps', '-a', '--format', '{{.Names}}|{{.Label `autoheal`}}')
    if ($null -eq $lines) { return $null }
    $out = @()
    foreach ($l in $lines) {
        $p = $l -split '\|', 2
        $out += [pscustomobject]@{
            Name          = $p[0]
            AutohealLabel = $(if ($p.Count -eq 2) { $p[1] } else { '' })
        }
    }
    # Comma-wrap: an empty result must stay an empty ARRAY, not become $null
    # (the unrolling trap, in the direction that invents an outage).
    return , $out
}

function Get-AutohealAgents([string[]]$Names) {
    # The agent is identified by its OWN env key (AUTOHEAL_CONTAINER_LABEL) -
    # never by image name, never by a label convention: that key is the only
    # thing that says "this container heals others".
    # The env is read KEY BY KEY, server-side: the template prints the ONE
    # line it matches, so no other value of that env (the cluster
    # x-proxy-key lives there) ever reaches this process, let alone the output.
    #
    # TWO template rules, both measured on 30/11 po-2027:
    #
    # 1. NO DOUBLE QUOTE in the template. Windows PowerShell 5.1 rebuilds the
    #    command line of a native command and DROPS the quotes of an
    #    argument: `{{.Label "autoheal"}}` reaches docker as
    #    `{{.Label autoheal}}`, and docker answers 'function autoheal not
    #    defined' on stderr - which under $ErrorActionPreference='Stop' is a
    #    TERMINATING error, not a warning. Measured: the guard said UNKNOWN
    #    under 5.1 and OK under pwsh 7, on the same host, same second. Go's
    #    raw strings (backquotes) carry the same meaning with no quote
    #    character in the argument.
    # 2. The agent line carries ITS OWN name. A parse that attaches an env
    #    line to "the name above it" depends on the ORDER, and docker's own
    #    trailing newline puts an empty line between two containers (the
    #    measured shape is name, blank, name) - an order-dependent parse can
    #    silently lose the agent and report OK. Order-independent: an agent
    #    line is self-contained.
    if ($Names.Count -eq 0) { return , @() }
    $argList = @('inspect') + $Names + @('--format',
        '{{range .Config.Env}}{{if eq (index (split . `=`) 0) `AUTOHEAL_CONTAINER_LABEL`}}{{println (printf `%s %s` $.Name .)}}{{end}}{{end}}{{println .Name}}')
    $lines = Get-DockerLines $argList
    if ($null -eq $lines) { return $null }
    $agents = @()
    foreach ($l in $lines) {
        if ($l -match '^(?<n>\S+) AUTOHEAL_CONTAINER_LABEL=(?<s>.*)$') {
            $agents += [pscustomobject]@{ Name = ($Matches['n'] -replace '^/', ''); Scope = $Matches['s'] }
        }
    }
    return , $agents
}

function Test-ScopeKey([string]$Scope) {
    # A label key that can be put in a Go template without quoting: letters,
    # digits, dot, dash, underscore, slash. Anything else - a quote, a
    # backtick, a brace - would break the template or inject into it, so the
    # scope is then NOT measurable from here.
    return ($Scope -match '^[A-Za-z0-9._/-]+$')
}

function Get-LabeledContainers([string]$Key) {
    # The containers carrying a given label key, with its value. One read; the
    # key comes from the agent's own scope, so it is never guessed.
    $lines = Get-DockerLines @('ps', '-a', '--format', ('{{.Names}}|{{.Label `{0}`}}' -f $Key))
    if ($null -eq $lines) { return $null }
    $out = @()
    foreach ($l in $lines) {
        $p = $l -split '\|', 2
        # The VALUE must be 'true'. Upstream autoheal filters on
        # `label=<key>=true`; a container labelled `<key>=false` is NOT healed
        # by it. Measured by the coordinator on ai-01 (30/11): a value-`false`
        # label read as in scope produced a FALSE AMPLIFIER - and since the
        # verdict IS the exit code, a false 2 stops a cycle for nothing.
        if ($p.Count -eq 2 -and $p[1] -eq 'true') { $out += $p[0] }
    }
    return , $out
}

function Get-HealthcheckForm([string]$Name) {
    # #1311: scope alone over-reports. An autoheal agent restarts a container
    # only once docker marks it UNHEALTHY, and that verdict depends on the form
    # of the container's OWN healthcheck, read from the RUNNING container:
    #   liveness    -> the #1263 probe: a 503 'stalled' is an answer, so a
    #                  busy sidecar stays healthy - the agent reaches it but a
    #                  stall cannot trigger the restart
    #   200-only    -> the old `wget` probe: a 503 'stalled' reads as a
    #                  failure, and the agent restarts the sidecar undrained
    #                  (the #1263 incident)
    #   none        -> no healthcheck: the container can never be 'unhealthy'
    #   other / ?   -> not measurable from here
    # Measured 30/11: ai-01's sidecar has been liveness since 07:00Z and this
    # guard still printed AMPLIFIER there. Same reader as the 'autoheal
    # (live)' cell of fleet-matrix.ps1; RAW STRING template, no double quote.
    $lines = Get-DockerLines @('inspect', $Name, '--format', '{{.Name}}#{{json .Config.Healthcheck}}')
    if ($null -eq $lines -or $lines.Count -eq 0) { return '?' }
    $line = @($lines)[0]
    if ($line -notmatch '#') { return '?' }
    $json = ($line -split '#', 2)[1]
    try {
        $hc = $json | ConvertFrom-Json
        if (-not $hc -or -not $hc.Test) { return 'none' }
        $test = (@($hc.Test) -join ' ')
        if ($test -match 'healthcheck-liveness\.ts') { return 'liveness' }
        if ($test -match 'wget') { return '200-only' }
        if ($test -match '^\s*NONE\s*$') { return 'none' }
    } catch { return '?' }
    return 'other'
}

function Write-Recommendation($Amplifiers) {
    # The agents named here are the ones the loop FOUND reaching a claudish
    # container, never $agents[0]: on a host whose first agent is harmless and
    # whose second is the amplifier, a fixed index names the wrong agent and
    # the host change goes to the wrong place (coordinator's review, 30/11).
    $named = @(@($Amplifiers) | ForEach-Object { "'" + $_.Name + "' (scope " + $_.Scope + ")" }) -join ', '
    Write-Output ""
    Write-Output ("  amplified by: {0}" -f $named)
    Write-Output "  recommended (a HOST change - NOT applied here, the host belongs to its owner lane):"
    Write-Output "    - narrow the agent's scope from its current key to a dedicated label key"
    Write-Output "      (AUTOHEAL_CONTAINER_LABEL=<key>), and label ONLY the containers that may"
    Write-Output "      be healed that way. A claudish sidecar must NOT carry that label:"
    Write-Output "      its restart path is scripts/claudish-drain.ps1 (drain to a true zero, then"
    Write-Output "      restart), never an external heal that does not know about in-flight work."
    Write-Output "    - rollback: restore the agent's previous AUTOHEAL_CONTAINER_LABEL and recreate"
    Write-Output "      the agent; the claudish container is never touched by this change."
}

$machine = ("MYIA-" + $env:COMPUTERNAME).ToUpper() -replace 'MYIA-MYIA-', 'MYIA-'
Write-Output "autoheal-guard (read-only) - $machine"

$containers = Get-HostContainers
if ($null -eq $containers) {
    Write-Output "  containers : ?"
    Write-Output "  verdict    : UNKNOWN - docker gave no signal (the listing answered nothing)"
    Write-Output ""
    Write-Output "  An unmeasured host is not a disarmed host: this verdict is NOT 'OK'."
    exit 1
}

$claudish = @($containers | Where-Object { $_.Name -match $ContainerPattern } | ForEach-Object { $_.Name })
Write-Output ("  containers : {0} (claudish: {1})" -f $containers.Count, $(if ($claudish.Count) { $claudish -join ', ' } else { 'none' }))

$names = @($containers | ForEach-Object { $_.Name })
$agents = Get-AutohealAgents $names
if ($null -eq $agents) {
    Write-Output "  agent      : ?"
    Write-Output "  verdict    : UNKNOWN - the agent read gave no signal"
    Write-Output ""
    Write-Output "  An unmeasured host is not a disarmed host: this verdict is NOT 'OK'."
    exit 1
}

# MEASURED LIMIT of the branch below, stated so nobody reads 'OK' as more than
# it is: the agent is found only through AUTOHEAL_CONTAINER_LABEL in its own
# env. A build that DROPPED that key would be invisible here, and this branch
# would print OK. On the official image it cannot happen - `docker image
# inspect willfarrell/autoheal` on ai-01 shows the image's own ENV carries
# AUTOHEAL_CONTAINER_LABEL=autoheal, so every container from it has the key
# (coordinator's measurement, 30/11). An EMPTY value is a different case and is
# handled one branch below: UNKNOWN, never OK.
if ($agents.Count -eq 0) {
    Write-Output "  agent      : none (no container on this host carries AUTOHEAL_CONTAINER_LABEL)"
    Write-Output "  verdict    : OK - no autoheal agent on this host, so nothing can restart the sidecar undrained"
    exit 0
}

$amplifiers = @()
$forms = @{}
foreach ($ag in $agents) {
    Write-Output ("  agent      : {0} (scope={1})" -f $ag.Name, $ag.Scope)
    if ([string]::IsNullOrWhiteSpace($ag.Scope)) {
        # An EMPTY scope is not a scope: the autoheal image treats an unset or
        # empty label as its default, and that default is the amplifier. The
        # default is NOT measured from here, so the honest verdict is
        # UNKNOWN - never OK.
        Write-Output "  in scope   : ?"
        Write-Output "  verdict    : UNKNOWN - the agent declares an EMPTY scope (the image's default is not measurable from here)"
        Write-Output ""
        Write-Output "  An unmeasured host is not a disarmed host: this verdict is NOT 'OK'."
        exit 1
    }
    if ($ag.Scope -eq 'all') {
        # Scope 'all' = every container on the host is watched, labels or not.
        $inScope = $claudish
    } else {
        if (-not (Test-ScopeKey $ag.Scope)) {
            Write-Output "  in scope   : ?"
            Write-Output "  verdict    : UNKNOWN - the scope key cannot be read safely (it does not match the label-key shape)"
            Write-Output ""
            Write-Output "  An unmeasured host is not a disarmed host: this verdict is NOT 'OK'."
            exit 1
        }
        $labeled = Get-LabeledContainers $ag.Scope
        if ($null -eq $labeled) {
            Write-Output "  in scope   : ?"
            Write-Output "  verdict    : UNKNOWN - the label read gave no signal"
            Write-Output ""
            Write-Output "  An unmeasured host is not a disarmed host: this verdict is NOT 'OK'."
            exit 1
        }
        $inScope = @($labeled | Where-Object { $claudish -contains $_ })
    }
    if ($inScope.Count -gt 0) {
        # The form is read ONLY here (#1311): a host whose agent reaches
        # nothing asks nothing more of docker. One read per in-scope container.
        foreach ($c in $inScope) {
            if (-not $forms.ContainsKey($c)) {
                $form = Get-HealthcheckForm $c
                $forms[$c] = $form
                $why = switch ($form) {
                    '200-only' { "a 503 'stalled' reads as unhealthy - the #1263 path" }
                    'liveness' { 'any answer is alive - a stall does not mark it unhealthy' }
                    'none'     { 'no healthcheck - it can never be unhealthy' }
                    default    { 'not measurable from here' }
                }
                Write-Output ("  healthcheck: {0} = {1} ({2})" -f $c, $form, $why)
            }
        }
        $amplifiers += [pscustomobject]@{ Name = $ag.Name; Scope = $ag.Scope }
        Write-Output ("  in scope   : {0} <- an unhealthy one is restarted by the agent, undrained" -f ($inScope -join ', '))
    } else {
        Write-Output "  in scope   : none"
    }
}

if ($amplifiers.Count -gt 0) {
    # #1311: the verdict follows the FORM of the healthcheck the agent would
    # act on. '200-only' is the amplifier. 'liveness'/'none' keep the scope
    # line and drop to OK - a narrower verdict, not a claim that the agent is
    # gone. Anything not measured is UNKNOWN, never OK.
    $unmeasured = @($forms.Keys | Where-Object { $forms[$_] -notin @('liveness', 'none', '200-only') })
    if ($unmeasured.Count -gt 0) {
        Write-Output ("  form       : ? ({0})" -f ($unmeasured -join ', '))
        Write-Output "  verdict    : UNKNOWN - the healthcheck form of an in-scope container gave no signal"
        Write-Output ""
        Write-Output "  An unmeasured host is not a disarmed host: this verdict is NOT 'OK'."
        exit 1
    }
    $sharp = @($forms.Keys | Where-Object { $forms[$_] -eq '200-only' })
    if ($sharp.Count -gt 0) {
        Write-Output ("  verdict    : AMPLIFIER - an autoheal agent on this host can restart a claudish container without a drain (200-only healthcheck: {0})" -f ($sharp -join ', '))
        Write-Recommendation $amplifiers
        exit 2
    }
    Write-Output "  verdict    : OK - the agent reaches a claudish container, but its healthcheck answers liveness (or there is none): a stalled 503 cannot mark it unhealthy"
    Write-Output "  note       : the SCOPE is unchanged and stays printed above - a container that stops answering is still restarted undrained"
    exit 0
}

Write-Output "  verdict    : OK - an autoheal agent runs here, but no claudish container is in its scope"
exit 0
