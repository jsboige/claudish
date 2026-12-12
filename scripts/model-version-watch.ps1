# claudish — model version watch (runner)
#
# Watches the model versions the providers actually offer and keeps the hub's
# PINNED MODEL IDS on the latest MINOR of each family, automatically — for
# EVERY provider this seat can list (#1513; the Codex lane alone until then):
#   - minor bump available + acceptance probe on the provider's OWN wire (a
#     200 that carries a completed answer — a 200 alone can carry an in-stream
#     failure, #65 class) -> ONE surgical repin of every routing target and
#     profile role model that pins the older id ON THAT PROVIDER. The config
#     is edited in place (the on-disk diff is limited to those values), a
#     timestamped backup is taken first, and the result is round-trip checked.
#   - the probe is the ONLY budgeted call this organ makes, so it is bounded
#     twice (#1533): a candidate (family, from, to, provider) already REFUSED
#     within 24 h is NOT re-probed — the same listed-but-not-serving id would
#     otherwise be paid on every tick, forever; and one tick sends at most
#     -MaxProbesPerTick acceptance probes, the rest DEFERRED to the next tick.
#     Both skips are logged and land in the summary's still-behind list, so a
#     skipped probe is never read as "up to date". Old-id reload probes are
#     outside the ceiling: they run once, after an edit has been applied.
#   - reload: DEFERRED to the daily drained restart while the old id still
#     serves; immediate detached drained restart only when the old id fails
#     its own probe (the minor was retired upstream — every request on the
#     in-memory config fails until reload). The minor-applied event names
#     which of the two happened.
#   - major bump available -> NO edit; event 'major-available', re-emitted at
#     most once a day per fact until it is resolved (the worker relays ASK on
#     the dashboard + registers the user question — the user arbitrates). A
#     major of the PARENT family counts for an entry pinned on a tier of the
#     previous major (MiniMax-M4 for MiniMax-M3.1-Flash).
#   - cascade env steps (CLAUDISH_FAILOVER_*) are READ and REPORTED with the
#     exact step to change, never edited: they live in the container record and
#     need a drained recreate. A step behind is a 'still-behind' fact, daily.
#   - routing CURRENT but CLAUDISH_FAILOVER_ROLE_MODELS missing a pattern for a
#     family it already tracks -> event 'role-alias-ask' (report-only). This is
#     the hole the routing repin leaves behind: parseRoleAliases matches a
#     lowercased SUBSTRING, so 'gpt-6-sol' does not cover 'gpt-6.1-sol' and a
#     client naming the current id loses the cascade entirely. The check runs
#     BEFORE the network phase (it needs only config + env) and dedupes its
#     asks by (id, suggested alias) against the events log — one ask per hole,
#     not two every 6 hours (CR #344).
#   - EVERY tick ends with ONE summary line — applied / majors pending /
#     still-behind / blind providers — written to the state file
#     <ClaudishHome>\model-version-summary.json and to the events log as
#     'summary'. A provider the watch could not list is named there with the
#     reason, so "no event" is never read as "up to date". The line is
#     emitted from a `finally`: no exit INSIDE the tick silences it, and a
#     config parse failure — the one exit that sits before the `finally`
#     because nothing can be compared without it — writes its own (#1533).
#     A tick that never enrolled, or whose module fails to load, has no state
#     to summarise and says so on stdout only.
#
# The diff and edit logic is provider-agnostic (scripts/lib/claudish-model-
# version.psm1); each provider is judged against ITS OWN catalogue, and an id
# listed by one backend is never written under another.
#
# Cascades (CLAUDISH_FAILOVER_*, container env) are NAMED on every run (roles,
# steps, prefixes, arms — never a raw env value) and their prefixes join the
# probe targets, so a provider reached only through a cascade is not
# invisible.
#
# Gated OFF by default: <ClaudishHome>\model-version-watch.enabled must contain
# 'enabled' (Test-ClaudishOptIn). Every unknown fails safe: no file, no probe,
# no edit, no restart.
#
# Usage (scheduled task, every 6h):
#   powershell -ExecutionPolicy Bypass -File scripts\model-version-watch.ps1
# Optional: -DryRun (print the decisions and the summary line, write nothing)
#           · -ConfigPath · -ClaudishHome · -MaxProbesPerTick (default 20)
#
# Task account: non-elevated jsboi (InteractiveToken / Limited) — the armed
# ClaudishModelVersionWatch task. The drained restart it launches targets the
# HUB by default: the drain resolves container claudish-proxy and probe URL
# localhost:3000 from -ClaudishHome. This watch is hub-only today (its config
# and env paths live under D:\claudish-shadow); on a SIDECAR those drain
# defaults point at the wrong container (#372) — pass the drain explicit
# -ContainerName/-ProxyUrl before ever copying this there.
#
# Targets PowerShell 5.1.

param(
    [string]$ConfigPath = 'D:\claudish-shadow\config\config.json',
    [string]$ClaudishHome = 'C:\Users\jsboi\.claudish',
    [string]$OAuthPath = 'D:\claudish-shadow\config\codex-oauth.json',
    [string]$DrainScript = 'D:\dev\claudish\scripts\claudish-drain.ps1',
    # Hub env file — read for the CLAUDISH_FAILOVER_* lines ONLY (ROLE_MODELS,
    # the four cascades, ACTIVE, AUTO), by NAME, never enumerated: the file
    # also holds CLAUDISH_PROXY_KEY and must never be dumped. Cascade values
    # are printed as parsed step NAMES, never as the raw value.
    [string]$EnvFile = 'D:\claudish-shadow\.env',
    # #1533: acceptance probes SENT per tick — a listing that returns more
    # candidates than this is drained over the following ticks, never in one
    # burst. The default is above every listing this fleet has produced.
    [int]$MaxProbesPerTick = 20,
    [switch]$DryRun
)

$ErrorActionPreference = 'Continue'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

# Write-HOST, not Write-Output (#1513): every apply/reload line is emitted from
# inside a function whose CALLER discards the success stream (`$null =
# Invoke-MinorApply ...`), so Write-Output swallowed them — the log showed
# "applying" and never "DRYRUN would repin" or "MINOR applied". The host stream
# is still captured by the task's `*> file` and by the sandbox.
$logTs = { param($m) Write-Host ("[{0}] {1}" -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $m) }
$eventsPath = Join-Path $ClaudishHome 'model-version-events.log'
$summaryPath = Join-Path $ClaudishHome 'model-version-summary.json'
# The re-report cadence of an UNRESOLVED fact (#1513): at most one event per
# fact per 24 h — bounded, and seen again every day until someone acts on it.
$dayAgo = (Get-Date).ToUniversalTime().AddHours(-24)
# The tick's probe ceiling (#1533): written ONLY by Invoke-MinorApply, read
# there too — a script-scope counter so a provider listing and the Codex lane
# share ONE pool instead of one each.
$script:probeBudget = $MaxProbesPerTick

try {
    Import-Module (Join-Path $PSScriptRoot 'lib\claudish-model-version.psm1') -Force
} catch {
    & $logTs "FATAL module load: $($_.Exception.Message)"
    exit 1
}

if (-not (Test-ClaudishOptIn -ClaudishHome $ClaudishHome -Token 'enabled')) {
    & $logTs "opt-in file absent/disabled — doing nothing (expected on machines that never enrolled)"
    exit 0
}

# --- 1. Config (needed by BOTH the alias check and the routing diff) --------

if (-not (Test-Path -LiteralPath $ConfigPath)) { & $logTs "no config at $ConfigPath"; exit 0 }
try { $config = [System.IO.File]::ReadAllText($ConfigPath) | ConvertFrom-Json } catch {
    # #1533 B3: under 5.1 ConvertFrom-Json's message EMBEDS the whole input —
    # this file holds every provider key. Type and size only, never the message.
    $cfgLen = 'unknown'
    try { $cfgLen = (Get-Item -LiteralPath $ConfigPath).Length } catch {}
    & $logTs ("FATAL config parse: {0} at {1} ({2} bytes) — the message is not logged: 5.1 embeds the file" -f $_.Exception.GetType().Name, $ConfigPath, $cfgLen)
    Write-VersionEvent -EventsPath $eventsPath -Kind error -Family config -Detail "config parse failed — refusing to touch anything"
    # A failed config is exactly the tick worth summarising: this exit is
    # BEFORE the main try (it needs the config to do anything), so it writes
    # its own one-line summary instead of inheriting the `finally` (#1533).
    $cs = New-WatchSummary
    $cs.Blind += ("config: unparseable at {0} — nothing compared" -f $ConfigPath)
    if (-not $DryRun) { & $logTs (Write-WatchSummary -Summary $cs -SummaryPath $summaryPath -EventsPath $eventsPath) }
    exit 1
}

# --- Functions ---------------------------------------------------------------

# Decisions are HASHTABLES. Below, every grouping of them is keyed by a
# SCRIPTBLOCK that reads the family, never by a property NAME: under
# PowerShell 5.1 a group keyed `-Property Family` sees no property on a
# hashtable and returns ONE group with an EMPTY name — the family passed to
# every mandatory -Family parameter is then '' (refused by the binder), so
# nothing is applied and nothing is evented. Measured 07/12 in the hermetic
# sandbox on the pre-#1513 runner: pwsh 7 applies the minor, 5.1 is inert on
# the same fixture. Production runs 5.1.

function Write-DailyEvent {
    # An UNRESOLVED fact (#1513): written now, unless the same (kind, family,
    # from, to, provider) was already written in the last 24 h. The run LOG
    # still prints every observation; only the EVENT is paced. Returns $true
    # when an event was written.
    param(
        [string]$Kind, [string]$Family, [string]$From, [string]$To, [string]$Provider, [string]$Detail
    )
    if ($DryRun) { return $false }
    if (Test-VersionEventEmitted -EventsPath $eventsPath -Kind $Kind -Family $Family -From $From -To $To -Provider $Provider -SinceUtc $dayAgo) { return $false }
    Write-VersionEvent -EventsPath $eventsPath -Kind $Kind -Family $Family -From $From -To $To -Provider $Provider -Detail $Detail
    return $true
}

function Invoke-ModelProbe {
    # Networking ONLY, on the Codex wire: returns the raw HTTP status +
    # accumulated body. The ACCEPTANCE / RETIREMENT decisions are the pure
    # Test-ProbeAccepted and Test-ModelRetired in the module (review #307 B3)
    # — a guard in glue can be deleted silently. Probe constraints measured
    # 2026-10-02: stream must be true, max_output_tokens must be absent.
    param([Parameter(Mandatory = $true)][string]$Id, [Parameter(Mandatory = $true)]$Headers)
    $probe = @{ StatusCode = 0; Content = '' }
    try {
        $body = @{
            model = $Id
            instructions = 'Reply with exactly: ok'
            input = @(@{ role = 'user'; content = @(@{ type = 'input_text'; text = 'say ok' }) })
            stream = $true
            store = $false
        } | ConvertTo-Json -Depth 8
        $resp = Invoke-WebRequest -Uri 'https://chatgpt.com/backend-api/codex/responses' `
            -Headers $Headers -Method Post -ContentType 'application/json' -Body $body -TimeoutSec 90 -UseBasicParsing
        $probe.StatusCode = [int]$resp.StatusCode
        # The stream comes back as a byte[] (the endpoint sends no Content-Type
        # header, measured 2026-12-12): decode it, never cast it.
        $probe.Content = ConvertTo-ProbeText -Content $resp.Content
    } catch {
        # Non-2xx throws: capture the status, and the body when the interpreter
        # exposes it (5.1 HttpWebResponse.GetResponseStream, pwsh 7
        # HttpResponseMessage.Content) so a 4xx naming the model is read.
        $r = $_.Exception.Response
        if ($r) {
            try { $probe.StatusCode = [int]$r.StatusCode } catch {}
            try {
                if ($r.GetResponseStream) {
                    $sr = New-Object System.IO.StreamReader($r.GetResponseStream())
                    $probe.Content = $sr.ReadToEnd()
                } elseif ($r.Content) {
                    $probe.Content = $r.Content.ReadAsStringAsync().GetAwaiter().GetResult()
                }
            } catch {}
        }
    }
    return $probe
}

function Invoke-MinorApply {
    # One FAMILY on one provider group (#1513): acceptance probe on the lane's
    # OWN wire, ONE surgical edit carrying every routing and profile entry,
    # the reload decision, the events. Returns $true when a repin was written.
    # $Decisions are the minor decisions of the family on that provider; each
    # carries Surface, Spelling, CurrentId, Provider, LatestId and NewTarget.
    param(
        [Parameter(Mandatory = $true)][string]$Family,
        [Parameter(Mandatory = $true)][AllowEmptyCollection()][object[]]$Decisions,
        # 'codex' = the Codex backend through its OAuth probe; 'provider' = a
        # probed provider through its own wire ($Target carries url + wire).
        [Parameter(Mandatory = $true)][string]$ProbeKind,
        $Target = $null
    )
    $list = @($Decisions)
    $latestId = $list[0].LatestId
    $prefixes = @($list | ForEach-Object { $_.Provider } | Where-Object { $_ } | Select-Object -Unique)
    $lane = 'codex'
    $wire = ''
    if ($ProbeKind -eq 'provider') {
        $lane = ($prefixes -join ',')
        if ($null -ne $Target -and $null -ne $Target.PSObject.Properties['Wire']) { $wire = [string]$Target.Wire }
    }
    $fromIds = (@($list | ForEach-Object { $_.CurrentId } | Select-Object -Unique) -join ',')
    $entries = (@($list | ForEach-Object { "$($_.Surface) $($_.Spelling)=$($_.CurrentId)" }) -join ',')

    # Every input travels as an ARGUMENT. (A first draft bound the script's
    # $apiKeys through GetNewClosure: a closure's module sees the GLOBAL scope,
    # not the script's — the catalogue probe found the credential and the
    # acceptance probe, one call later, did not. Measured in the sandbox run.)
    $probeOne = {
        param($id, $kind, $target, $keys, $lookup)
        if ($kind -eq 'provider') { return (Invoke-AcceptanceProbe -Target $target -Id $id -ApiKeys $keys -EnvLookup $lookup) }
        return (Invoke-ModelProbe -Id $id -Headers $headers)
    }
    $acceptOne = {
        param($p, $kind, $probeWire)
        if ($kind -eq 'provider') { return (Test-ChatProbeAccepted -StatusCode $p.StatusCode -Content $p.Content -Wire $probeWire) }
        return (Test-ProbeAccepted -StatusCode $p.StatusCode -Content $p.Content)
    }

    # The new id gets its own routing key. It takes a provider-qualified
    # target when any entry carries one; bare spellings repin bare (D1).
    $newTarget = ''
    foreach ($d in $list) { if ($d.Provider) { $newTarget = $d.NewTarget } }
    if (-not $newTarget) { $newTarget = $latestId }

    if ($DryRun) {
        # A dry run prints what WOULD happen and sends no completion: the
        # acceptance probes are the only budgeted calls this organ makes.
        & $logTs ("DRYRUN would repin {0} on {1}: {2} + register {3} -> {4} (after an acceptance probe)" -f $Family, $lane, $entries, $latestId, $newTarget)
        return $false
    }

    # #1533 — the probe is paid ONCE per candidate, not once per tick. A
    # candidate this same (family, from, to, provider) already refused in the
    # last 24 h is not re-sent: the daily still-behind event paces the RECORD,
    # but until #1533 the PROBE ran unconditionally, so a listed-but-not-
    # serving id cost a completion every 6 h for as long as it stayed listed.
    # A NEWER candidate (/another from/to/provider) has no matching refusal and
    # is probed normally; 24 h is the re-try window.
    if (Test-VersionEventEmitted -EventsPath $eventsPath -Kind still-behind -Family $Family -From $fromIds -To $latestId -Provider $lane -SinceUtc $dayAgo) {
        & $logTs "probe SKIPPED for $latestId on $lane — the same candidate was refused within 24 h; not re-paid this tick"
        $script:watch.Behind += ("{0} on {1}: {2}->{3} (refused within 24 h, probe not re-sent)" -f $Family, $lane, $fromIds, $latestId)
        return $false
    }
    # ... and ONE tick sends at most $MaxProbesPerTick acceptance probes. The
    # rest is DEFERRED, not dropped: a listing that suddenly doubles is drained
    # over the following ticks instead of in a burst.
    if ($script:probeBudget -le 0) {
        & $logTs "probe DEFERRED for $latestId on $lane — the tick's ceiling of $MaxProbesPerTick acceptance probes is spent; the next tick takes it"
        $script:watch.Behind += ("{0} on {1}: {2}->{3} (deferred: probe ceiling {4}/tick)" -f $Family, $lane, $fromIds, $latestId, $MaxProbesPerTick)
        return $false
    }
    $script:probeBudget = $script:probeBudget - 1

    # Acceptance probe BEFORE any edit — a listed id that does not serve never
    # enters the config (deepseek lesson: probe before trusting either
    # direction).
    $accept = & $probeOne $latestId $ProbeKind $Target $apiKeys $envLookup
    if (-not (& $acceptOne $accept $ProbeKind $wire)) {
        $why = "HTTP $($accept.StatusCode)"
        if ($accept.Sent -eq $false) { $why = $accept.Reason }
        & $logTs "probe REFUSED for $latestId on $lane ($why) — no edit (listed but not serving, or probe shape drifted)"
        $script:watch.Behind += ("{0} on {1}: {2}->{3} (acceptance probe refused: {4})" -f $Family, $lane, $fromIds, $latestId, $why)
        $null = Write-DailyEvent -Kind still-behind -Family $Family -From $fromIds -To $latestId -Provider $lane `
            -Detail "acceptance probe did not complete for $latestId on $lane ($why) — listed but not serving; entries: $entries"
        return $false
    }

    $repins = @{}
    $profileRepins = @{}
    foreach ($d in $list) {
        if ($d.Surface -eq 'profile') { $profileRepins[$d.Spelling] = $d.NewTarget }
        else { $repins[$d.Spelling] = $d.NewTarget }
    }
    # -ProviderPrefixes is the decisions' OWN providers: an entry is eligible
    # only because it sits on a provider this run listed, and the edit is
    # bound to exactly those (B1).
    $r = Edit-ConfigForMinor -ConfigPath $ConfigPath -Family $Family -Repins $repins -ProfileRepins $profileRepins `
        -NewSpelling $latestId -NewSpellingTarget $newTarget -ProviderPrefixes $prefixes
    if ($r.Status -eq 'no-diff') {
        & $logTs "no diff for ${Family}: every targeted entry already holds the value — nothing written"
        return $false
    }
    if ($r.Status -ne 'applied') {
        & $logTs "edit REFUSED for ${Family} ($($r.Reason)) — no restart"
        Write-VersionEvent -EventsPath $eventsPath -Kind error -Family $Family -Provider $lane `
            -Detail "Edit-ConfigForMinor refused: $($r.Reason); entries: $entries"
        $script:watch.Behind += ("{0} on {1}: {2}->{3} (edit refused: {4})" -f $Family, $lane, $fromIds, $latestId, $r.Reason)
        return $false
    }

    # Reload decision (D4): the config on disk has moved; whether the hub
    # reloads NOW or at the daily drained restart depends on whether the OLD
    # id still serves. All old ids still answering = nothing is broken by
    # serving from the in-memory config one more day — defer. An old id that
    # fails its own probe = the minor was retired upstream = every request
    # routed to it fails until reload — restart now, detached, drained.
    # Only an old id CONFIRMED retired (a 4xx naming the model) forces an
    # immediate restart — a restart is a stream killer, so a 429/5xx/timeout
    # on the old id is 'status unknown' and defers.
    $deadOld = @()
    $unknownOld = @()
    foreach ($oldId in @($list | ForEach-Object { $_.CurrentId } | Select-Object -Unique)) {
        $op = & $probeOne $oldId $ProbeKind $Target $apiKeys $envLookup
        if (& $acceptOne $op $ProbeKind $wire) { continue }   # still serves
        if (Test-ModelRetired -StatusCode $op.StatusCode -ModelId $oldId -Content $op.Content) {
            $deadOld += $oldId
        } else {
            $unknownOld += "$oldId(HTTP $($op.StatusCode))"
        }
    }
    $reloadMode = Get-ReloadMode -DeadOldIds $deadOld
    $reloadDetail = 'deferred-to-daily-restart'
    if ($reloadMode -eq 'restart-now') {
        $script:restartNow = $true
        $script:restartWhy += ("{0}: old id(s) retired: {1}" -f $Family, ($deadOld -join ','))
        $reloadDetail = "restart-now (old id(s) $($deadOld -join ',') retired)"
    } elseif ($unknownOld.Count -gt 0) {
        $reloadDetail = "deferred-to-daily-restart (old id status unknown: $($unknownOld -join ','))"
    }

    # #1533 B2: any target of the new-spelling key that was NOT ours to move
    # (another provider, another family) is named here — left in place, never
    # replaced by a single value.
    $leftNote = ''
    if (@($r.Left).Count -gt 0) { $leftNote = "; left untouched: $(@($r.Left) -join ',')" }
    Write-VersionEvent -EventsPath $eventsPath -Kind minor-applied -Family $Family -From $fromIds -To $latestId -Provider $lane `
        -Detail "entries repinned: $(@($r.Touched) -join ',')$leftNote; reload: $reloadDetail; backup: $($r.Backup); cascade env steps untouched (operator act)"
    & $logTs "MINOR applied: $Family $fromIds -> $latestId on $lane (entries: $(@($r.Touched) -join ',')$leftNote; reload: $reloadDetail; backup $($r.Backup))"
    $script:watch.Applied += ("{0} {1}->{2} on {3}" -f $Family, $fromIds, $latestId, $lane)
    return $true
}

# --- The tick's ledger --------------------------------------------------------
#
# Every phase adds what it observes; the `finally` at the end turns it into
# the one summary line, whatever exit the phases took (#1513 AC 3).
$watch = New-WatchSummary
$restartNow = $false
$restartWhy = @()
$probeOutcomes = @()
# Why the Codex lane could not be listed this run ('' = it was). A blind
# OAuth prefix is reported with THIS reason, never with the generic one.
$codexNote = 'not reached this run'
$cascadeEnvUnknown = $false
$apiKeys = $null
if ($null -ne $config -and $null -ne $config.PSObject.Properties['apiKeys']) { $apiKeys = $config.apiKeys }
$envLookup = { param($name) [Environment]::GetEnvironmentVariable($name) }

try {

# --- 2a-bis. Cascade visibility (#635 AC 3) ---------------------------------
#
# (unchanged since #635: the steps are READ and NAMED here; #1513 adds the
# comparison to the listings in section 2b.)
#
# NAMES ONLY, hard rule: the raw env value is never printed. The parsed steps
# are; anything unparseable is reported by POSITION (`bare-step #k` /
# `unknown-role #k` / `unnamed-step #k`) because an unparseable value is
# whatever an operator pasted, and this log travels to a public repo. Same file
# as ROLE_MODELS — one reader (Read-EnvFileValues), never an enumeration of it
# (it also carries CLAUDISH_PROXY_KEY).
$cascadeValues = @{}
$envNames = @('CLAUDISH_FAILOVER_ACTIVE', 'CLAUDISH_FAILOVER_AUTO')
foreach ($r in @('fable', 'opus', 'sonnet', 'haiku')) { $envNames += "CLAUDISH_FAILOVER_$($r.ToUpper())" }
$envVals = Read-EnvFileValues -EnvFile $EnvFile -Names $envNames
if ($null -eq $envVals) {
    # The file exists but could not be read (lock, ACL): $null, not @{}. The
    # coverage line is NOT emitted — "none declared" would be a claim made on
    # a blind eye, and "we could not read the file" is a different statement.
    & $logTs "cascades: env file unreadable at $EnvFile — cascade coverage is unknown, not 'none'"
    $cascades = @()
    $cascadeEnvUnknown = $true
} else {
    foreach ($r in @('fable', 'opus', 'sonnet', 'haiku')) {
        $k = "CLAUDISH_FAILOVER_$($r.ToUpper())"
        if ($envVals.ContainsKey($k)) { $cascadeValues[$r] = $envVals[$k] }
    }
    $cascades = @(ConvertFrom-FailoverCascadeEnv -Values $cascadeValues)
    $armedEnv = ''
    if ($envVals.ContainsKey('CLAUDISH_FAILOVER_ACTIVE')) { $armedEnv = [string]$envVals['CLAUDISH_FAILOVER_ACTIVE'] }
    $autoEnv = ''
    if ($envVals.ContainsKey('CLAUDISH_FAILOVER_AUTO')) { $autoEnv = [string]$envVals['CLAUDISH_FAILOVER_AUTO'] }
    & $logTs (Format-CascadeCoverageLine -Cascades $cascades -ArmedEnv $armedEnv -AutoEnv $autoEnv)
    if (-not (Test-Path -LiteralPath $EnvFile)) {
        # Absent is its own statement, distinct from unreadable above.
        & $logTs "cascades: no env file at $EnvFile — cascade coverage is unknown, not 'none'"
        $cascadeEnvUnknown = $true
    }
}
$cascadePrefixes = @($cascades | ForEach-Object { $_.Prefixes } | Where-Object { $_ } | Select-Object -Unique)

# --- 2b. What this seat can probe and see (#635 AC 1 + AC 2) -----------------
#
# Every provider prefix the routing actually uses, classified by whether this
# seat can probe it and why not when it cannot. Pure: config in, targets out.
# A prefix probed here is WATCHED: since #1513 a minor it lists is applied,
# not only reported.
$probeTargets = Get-ProviderProbeTargets -Routing $config.routing -CustomEndpoints $config.customEndpoints -OAuthProviders @('cx@', 'codex@') -CascadePrefixes $cascadePrefixes

# The coverage line is printed as early as the config allows, BEFORE every
# network path and every other exit: a run whose provider listing fails (no
# credential, 5xx, shape drift — all of them exit 0 later) still states how
# much of the routing this organ could see. A provider is watched when this
# seat can PROBE it — the prefixes the Codex path lists plus the probeable
# targets — no longer only when it is Codex. The line names its UNIT —
# targets vs entries — because this hub's routing is 25 keys but 29 targets,
# and a fraction quoted without its unit reads as a different claim.
$watchedProviders = @('cx@', 'codex@')
$coveredProviders = @($watchedProviders) + @($probeTargets | Where-Object { $_.Probeable } | ForEach-Object { $_.Prefix })
$coverage = Get-RoutingCoverage -Routing $config.routing -WatchedProviders $coveredProviders
& $logTs (Format-RoutingCoverageLine -Coverage $coverage)

# REPORT what could not be probed, then APPLY what could (#1513). A 401, a
# timeout, a missing credential or a 200 with no entries all read "not
# probed" and never "current".
$probeOutcomes = @(Invoke-ProviderCatalogProbe -Targets $probeTargets -ApiKeys $apiKeys -EnvLookup $envLookup)
& $logTs (Format-ProviderProbeLine -Outcomes $probeOutcomes)
foreach ($o in @($probeOutcomes | Where-Object { $_.Status -eq 'probed' })) {
    & $logTs ("[probe] {0} lists {1} ids: {2}" -f $o.Prefix, @($o.Ids).Count, ((@($o.Ids) | Sort-Object) -join ', '))
    $watch.Probed += $o.Prefix
}

# Decisions per provider, against that provider's OWN catalogue, over the
# routing targets AND the profile role models (`Surface` on each decision).
# The two paths cannot double-ask for one family: probe targets exclude the
# OAuth prefixes by construction.
$probeSplit = Split-ProbeDecisions -Decisions @(Compare-ProbedProviderToFamilies -Routing $config.routing -Outcomes $probeOutcomes -Profiles $config.profiles)

# A major on a probed provider is an ASK, exactly as on the Codex path: no
# edit, one 'major-available' event per (family, provider, to) a DAY until it
# is resolved — the same fact re-observed every 6 h is not re-emitted 4 times
# a day (#1513 AC 2).
foreach ($fam in @($probeSplit.Majors | Group-Object { $_.Family }, { $_.Provider })) {
    $d0 = @($fam.Group)[0]
    $fromIds = @($fam.Group | ForEach-Object { "$($_.Surface) $($_.Spelling)=$($_.CurrentId)" }) -join ','
    $askFrom = (@($fam.Group | ForEach-Object { $_.CurrentId } | Select-Object -Unique) -join ',')
    & $logTs ("[probe] MAJOR available: {0} {1} -> {2} on {3} — NOT applied, user arbitrates" -f $d0.Family, $fromIds, $d0.LatestId, $d0.Provider)
    $watch.Majors += ("{0} on {1}: {2}->{3}" -f $d0.Family, $d0.Provider, $askFrom, $d0.LatestId)
    $null = Write-DailyEvent -Kind major-available -Family $d0.Family -From $askFrom -To $d0.LatestId -Provider $d0.Provider `
        -Detail "probed on $($d0.Provider) — entries: $fromIds. NOT applied: a major is the user's arbitration."
}

# A MAJOR of the parent family is news for an entry pinned on a tier of the
# previous major (`MiniMax-M4` listed, `MiniMax-M3.1-Flash` pinned): not the
# same family, so the ordinary diff never sees it.
$generation = @()
foreach ($o in @($probeOutcomes | Where-Object { $_.Status -eq 'probed' })) {
    $generation += @(Get-GenerationMajorAsks -Routing $config.routing -AvailableIds @($o.Ids) -WatchedProviders @($o.Prefix) -Profiles $config.profiles)
}
foreach ($fam in @($generation | Group-Object { $_.Family }, { $_.Provider }, { $_.LatestId })) {
    $g0 = @($fam.Group)[0]
    $askFrom = (@($fam.Group | ForEach-Object { $_.CurrentId } | Select-Object -Unique) -join ',')
    & $logTs ("[probe] MAJOR generation available: {0} on {1}; {2} pins {3} (its {4} tier) — NOT applied, user arbitrates" -f $g0.LatestId, $g0.Provider, $g0.Family, $askFrom, $g0.Tier)
    $watch.Majors += ("{0} on {1}: {2}->{3}" -f $g0.Family, $g0.Provider, $askFrom, $g0.LatestId)
    $null = Write-DailyEvent -Kind major-available -Family $g0.Family -From $askFrom -To $g0.LatestId -Provider $g0.Provider `
        -Detail "a major of the parent family $($g0.Parent) is listed on $($g0.Provider); the entry pins its $($g0.Tier) tier of the previous major. NOT applied: a major is the user's arbitration."
}

# A minor on a probed provider is APPLIED (#1513 AC 1) — the rule the Codex
# lane has followed since #307, now for every provider: acceptance probe on
# that provider's own wire, one surgical edit, the reload decision.
foreach ($fam in @($probeSplit.Minors | Group-Object { $_.Family }, { $_.Provider }, { $_.LatestId })) {
    $d0 = @($fam.Group)[0]
    & $logTs ("[probe] minor available: {0} {1} -> {2} on {3} — applying" -f $d0.Family, (@($fam.Group | ForEach-Object { "$($_.Surface) $($_.Spelling)=$($_.CurrentId)" }) -join ','), $d0.LatestId, $d0.Provider)
    $target = @($probeTargets | Where-Object { $_.Prefix -eq $d0.Provider })[0]
    $null = Invoke-MinorApply -Family $d0.Family -Decisions @($fam.Group) -ProbeKind provider -Target $target
}

# Cascade env steps: REPORTED with the exact step to change, never edited —
# they live in the container's env and need a drained recreate (#1513 AC 4).
# A step is judged only against the listing of its own provider; a provider
# that was not probed leaves its steps out (it is a blind spot, named in the
# summary).
foreach ($s in @(Compare-CascadeStepsToListings -Cascades $cascades -Outcomes $probeOutcomes)) {
    $envName = "CLAUDISH_FAILOVER_$($s.Role.ToUpper())"
    $from = "$envName#$($s.Index)=$($s.Step)"
    $how = "to change it: set $envName step #$($s.Index) to '$($s.Suggested)', then a drained recreate — never edited by the watch."
    if ($s.Action -eq 'major') {
        & $logTs ("CASCADE-STEP MAJOR: {0} step #{1}: {2} -> {3} ({4} listed by {5}) — operator act, never edited here" -f $envName, $s.Index, $s.Step, $s.Suggested, $s.Action, $s.Provider)
        $watch.Majors += ("{0} on {1}: {2}->{3}" -f $s.Family, $s.Provider, $s.Step, $s.Suggested)
        $null = Write-DailyEvent -Kind major-available -Family $s.Family -From $from -To $s.Suggested -Provider $s.Provider -Detail "cascade step pins a major behind. $how"
    } else {
        & $logTs ("CASCADE-STEP BEHIND: {0} step #{1}: {2} -> {3} ({4} listed by {5}) — operator act, never edited here" -f $envName, $s.Index, $s.Step, $s.Suggested, $s.Action, $s.Provider)
        $watch.Behind += ("{0} on {1}: {2}->{3}" -f $s.Family, $s.Provider, $s.Step, $s.Suggested)
        $null = Write-DailyEvent -Kind still-behind -Family $s.Family -From $from -To $s.Suggested -Provider $s.Provider -Detail "cascade step pins an older minor. $how"
    }
}

# --- 2. Role-alias drift (needs NO network — runs before every network exit) -
#
# PLACEMENT IS LOAD-BEARING TWICE: the drift is the STEADY STATE (routing
# already current, alias table left behind by an earlier bump — measured
# 2026-10-05: gpt-6.1-sol repinned 02/10, ROLE_MODELS stale for three days),
# AND the check needs only config + env — an expired OAuth token or a
# chatgpt.com outage must not disable it (CR #344: six early exits used to sit
# in front of it, so a network hiccup silently skipped the check).
#
# REPORT-ONLY, deliberately: ROLE_MODELS lives in the hub's env, and changing
# it needs a drained recreate — an operator act, exactly like the cascades.
# The detector reads the ENV FILE, not the live container: after an edit
# without recreate it reports no drift while the running proxy still has the
# hole — the #141 drain guard owns that comparison at the next recreate.
# ONE reader for the file (Read-EnvFileValues — the same it uses for the
# cascades in 2a-bis): quoting, `export ` and first-declaration-wins are the
# module's rules, not a second parser's. The file also holds the proxy key, so
# it is asked for a KEY by name and never enumerated.
$roleModels = ''
$roleVals = Read-EnvFileValues -EnvFile $EnvFile -Names @('CLAUDISH_FAILOVER_ROLE_MODELS')
if ($null -eq $roleVals) {
    # Same claim discipline as the cascades: unreadable is not "none declared".
    & $logTs "role aliases: env file unreadable at $EnvFile — ROLE_MODELS coverage is unknown, not 'none'"
    $roleVals = @{}
}
if ($roleVals.ContainsKey('CLAUDISH_FAILOVER_ROLE_MODELS')) { $roleModels = [string]$roleVals['CLAUDISH_FAILOVER_ROLE_MODELS'] }
if ($roleModels) {
    $drift = @(Compare-RoleModelsToRouting -Routing $config.routing -RoleModels $roleModels)
    if ($drift.Count -eq 0) {
        & $logTs "role aliases: no drift — every tracked-family name a client can send resolves to a role"
    } else {
        foreach ($r in $drift) {
            & $logTs "ROLE-ALIAS DRIFT: a client naming '$($r.Id)' resolves to NO role (no keyword, no alias pattern covers it) and gets no cascade — suggest '$($r.Suggested)'"
            if (-not $DryRun) {
                if (Test-RoleAliasAskEmitted -EventsPath $eventsPath -Id $r.Id -Suggested $r.Suggested) {
                    & $logTs "role-alias-ask for '$($r.Id)' already emitted with the same suggestion — not re-asking (events log is the dedupe state)"
                } else {
                    Write-VersionEvent -EventsPath $eventsPath -Kind role-alias-ask -Family $r.Family `
                        -From $r.Suggested -To $r.Id `
                        -Detail "CLAUDISH_FAILOVER_ROLE_MODELS has no pattern covering the client-nameable id '$($r.Id)': roleFromModelName falls through keywords and aliases to null, so a client naming it loses the cascade entirely. Suggested addition: $($r.Suggested) — env change + drained recreate, operator act."
                }
            }
        }
    }
} else {
    & $logTs "role aliases: no CLAUDISH_FAILOVER_ROLE_MODELS line in $EnvFile (absent or unreadable) — drift check skipped"
}

# --- 2c. The reload decision, callable from ANY exit after the provider phase
#        (#1533 B1) ----------------------------------------------------------
#
# The provider phase (2b) runs BEFORE the Codex phase and can already have
# decided restart-now: a repin landed and its old id answered 404 naming the
# model. The Codex phase has five failure exits of its own (no OAuth file,
# unparsable OAuth, no access_token, models list failed, 0 ids) — each used to
# `exit` past section 6, so the repin stayed on disk while the hub kept
# serving a retired id until the nightly restart, and the NEXT tick could not
# recover it (the config already holds the new id, so there is no gap left to
# see). Every one of those exits now goes through this function first.
function Invoke-ReloadIfNeeded {
    if ($DryRun -or -not $restartNow) { return }
    if (-not (Test-Path -LiteralPath $DrainScript)) {
        & $logTs "old id retired but drain script not found at $DrainScript — reload deferred, escalate"
        Write-VersionEvent -EventsPath $eventsPath -Kind error -Family reload `
            -Detail "restart-now decided ($($restartWhy -join '; ')) but drain script absent — routing repinned, hub still on old id"
        return
    }
    # Through the drain's OWN -Detach path (#352): the previous inline
    # Start-Process passed -Reason unquoted in -ArgumentList, the child
    # died at parameter binding, and the log still said "launching" —
    # the restart never happened. -Detach quotes every forwarded argument
    # itself and hands back a countable exit code; the OUTCOME is logged
    # and evented, never just the attempt. -ClaudishHome/-LogPath are
    # forwarded EXPLICITLY (CR #377): the drain otherwise resolves its
    # home from $env:USERPROFILE, which under this task's account is a
    # different directory — the probe URL, the freeze consent, drain.log
    # and the detach captures would all land where nobody reads them.
    $null = Invoke-DrainDetachedRestart -DrainScript $DrainScript `
        -Reason ("model-version-watch minor repin (old id retired): " + ($restartWhy -join '; ')) `
        -ClaudishHome $ClaudishHome `
        -LogPath (Join-Path $ClaudishHome 'drain.log') `
        -Log $logTs `
        -WriteEvent { param($kind, $family, $detail)
            Write-VersionEvent -EventsPath $eventsPath -Kind $kind -Family $family -Detail $detail }
}

# --- 3. Available versions (Codex backend, OAuth; token never logged) -------

if (-not (Test-Path -LiteralPath $OAuthPath)) {
    & $logTs "no OAuth file at $OAuthPath — provider skipped, nothing to compare"
    $codexNote = "no OAuth file at $OAuthPath"
    Invoke-ReloadIfNeeded   # #1533 B1: a provider repin's restart-now must not die here
    exit 0
}
try { $oauth = [System.IO.File]::ReadAllText($OAuthPath) | ConvertFrom-Json } catch {
    # #1533 B3: under 5.1 ConvertFrom-Json's message EMBEDS the whole input —
    # this file carries the Codex OAuth token, so the type and the size are
    # logged, never the message (measured by po-2025 on two synthetic files).
    $oauthLen = 'unknown'
    try { $oauthLen = (Get-Item -LiteralPath $OAuthPath).Length } catch {}
    & $logTs ("FATAL oauth parse: {0} at {1} ({2} bytes) — the message is not logged: 5.1 embeds the file" -f $_.Exception.GetType().Name, $OAuthPath, $oauthLen)
    Write-VersionEvent -EventsPath $eventsPath -Kind error -Family codex -Detail "oauth parse failed"
    $codexNote = 'oauth file unparseable'
    Invoke-ReloadIfNeeded   # #1533 B1
    exit 1
}
$token = $null; $accountId = $null
if ($oauth.tokens -and $oauth.tokens.access_token) { $token = $oauth.tokens.access_token }
elseif ($oauth.access_token) { $token = $oauth.access_token }
if ($oauth.account_id) { $accountId = $oauth.account_id }
elseif ($oauth.tokens -and $oauth.tokens.account_id) { $accountId = $oauth.tokens.account_id }
if (-not $token) {
    & $logTs "oauth file holds no access_token (keys: $($oauth.PSObject.Properties.Name -join ','))"
    $codexNote = 'oauth file holds no access_token'
    Invoke-ReloadIfNeeded   # #1533 B1
    exit 0
}

$headers = @{ Authorization = "Bearer $token" }
if ($accountId) { $headers['chatgpt-account-id'] = $accountId }

try {
    $resp = Invoke-RestMethod -Uri 'https://chatgpt.com/backend-api/codex/models?client_version=1.0.0' `
        -Headers $headers -Method Get -TimeoutSec 30
} catch {
    & $logTs "models list failed: $($_.Exception.Message)"
    Write-VersionEvent -EventsPath $eventsPath -Kind error -Family codex -Detail "models list: $($_.Exception.Message)"
    $codexNote = "models list failed: $($_.Exception.Message)"
    Invoke-ReloadIfNeeded   # #1533 B1
    exit 0   # a failed watch is a no-op, never an incident
}
# Unwrap the listing (measured shape: a wrapper object — unwrap .data/.models
# like the live bun probe does — never enumerate the wrapper itself, which
# yields zero ids and a silent no-op).
$list = $resp
if ($resp -is [pscustomobject] -and $resp.PSObject.Properties['data']) { $list = $resp.data }
elseif ($resp -is [pscustomobject] -and $resp.PSObject.Properties['models']) { $list = $resp.models }
$available = @($list | ForEach-Object { if ($_ -is [string]) { $_ } elseif ($_.id) { $_.id } elseif ($_.slug) { $_.slug } })
if ($available.Count -eq 0) {
    & $logTs "models listing parsed to 0 ids — treating as no-signal, no-op"
    Write-VersionEvent -EventsPath $eventsPath -Kind error -Family codex -Detail "models listing parsed to 0 ids (shape drifted?)"
    $codexNote = 'models listing parsed to 0 ids'
    Invoke-ReloadIfNeeded   # #1533 B1
    exit 0
}
& $logTs "provider lists $($available.Count) ids: $($available -join ', ')"
$codexNote = ''
$watch.Probed += 'cx@'

# --- 4. Diff against the pinned ids -----------------------------------------

# $watchedProviders is defined once, in section 2b — the coverage line and this
# diff must never disagree about what "watched" means.
$decisions = @(Compare-RoutingToFamilies -Routing $config.routing -AvailableIds $available -WatchedProviders $watchedProviders)
foreach ($d in $decisions) { $d['Surface'] = 'routing' }
$profileRouting = Get-ProfileEntriesRouting -Profiles $config.profiles
if ($null -ne $profileRouting) {
    # The profile role models are judged by the SAME diff, on the same
    # listing (#1513): a role model pinning an older minor of a tracked family
    # moves with the routing entries.
    foreach ($d in @(Compare-RoutingToFamilies -Routing $profileRouting -AvailableIds $available -WatchedProviders $watchedProviders)) {
        $d['Surface'] = 'profile'
        $decisions += $d
    }
}
$pending = @($decisions | Where-Object { $_.Action -ne 'current' })
& $logTs ("decisions: " + (($decisions | ForEach-Object { "$($_.Surface) $($_.Family)/$($_.Action)[$($_.Spelling): $($_.CurrentId)->$($_.LatestId)]" }) -join ' ; '))

$codexLane = ($watchedProviders -join ',')
foreach ($fam in @(@(Get-GenerationMajorAsks -Routing $config.routing -AvailableIds $available -WatchedProviders $watchedProviders -Profiles $config.profiles) | Group-Object { $_.Family }, { $_.LatestId })) {
    $g0 = @($fam.Group)[0]
    $askFrom = (@($fam.Group | ForEach-Object { $_.CurrentId } | Select-Object -Unique) -join ',')
    & $logTs "MAJOR generation available: $($g0.LatestId) ($($g0.Parent)); $askFrom pins its $($g0.Tier) tier — NOT applied, user arbitrates"
    $watch.Majors += ("{0} on {1}: {2}->{3}" -f $g0.Family, $codexLane, $askFrom, $g0.LatestId)
    $null = Write-DailyEvent -Kind major-available -Family $g0.Family -From $askFrom -To $g0.LatestId -Provider $codexLane `
        -Detail "a major of the parent family $($g0.Parent) is listed by the Codex backend; the entry pins its $($g0.Tier) tier of the previous major. NOT applied: a major is the user's arbitration."
}

# NOT an early exit: the reload decision (#1513) may already have been taken
# on the PROVIDER path of section 2b, before this Codex diff produced anything.
# Exiting here when the Codex lane has nothing pending would skip section 6 and
# leave the hub serving a retired id — measured in the sandbox: the provider
# repin applied, the old id 404ed, and no drain was ever launched.

# Report-only (B1): a member of a tracked family on a provider this runner does
# NOT list/probe (or bare, whose chain the module cannot resolve) is never
# edited — repinning it to an id probed elsewhere would enter routing an
# unprobeable target. Reported so the omission is visible.
foreach ($d in @($pending | Where-Object { -not $_.Eligible })) {
    $shown = 'bare (default chain)'
    if ($d.Provider) { $shown = $d.Provider }
    & $logTs "REPORT-ONLY $($d.Surface) $($d.Family) [provider $shown]: $($d.Spelling) $($d.CurrentId) -> $($d.LatestId) — not probed, not touched"
    # Same (kind, family, from, to, provider) dedup as the probe path: an
    # ineligible family is the same fact every 6h run until the operator
    # arbitrates — but the SAME family on several providers is several facts
    # (#665 r1: the provider-less key swallowed all but the first on run one).
    if (-not $DryRun -and -not (Test-VersionEventEmitted -EventsPath $eventsPath -Kind info -Family $d.Family -From $d.CurrentId -To $d.LatestId -Provider $shown)) {
        Write-VersionEvent -EventsPath $eventsPath -Kind info -Family $d.Family `
            -From $d.CurrentId -To $d.LatestId -Provider $shown `
            -Detail "$($d.Surface) entry '$($d.Spelling)' of the same family on provider '$shown'; not probed, not touched — eligibility is scoped to the provider that lists the id"
    }
}
# Same reason as above: an empty Codex apply list must still reach section 6,
# where a PROVIDER-path repin's restart-now decision is launched.
$actionable = @($pending | Where-Object { $_.Eligible })

# --- 5. Apply policy ---------------------------------------------------------
#
# Decisions are PER SPELLING (review #307 D2/D3): a family whose spellings sit
# on different majors yields minor for the on-latest-major spelling AND
# major-ask for the older one, in the same pass. Applied per FAMILY: one
# acceptance probe per family (all minor spellings of a family share the same
# LatestId), then one surgical edit carrying every spelling's own target.
#
# Only ELIGIBLE members are acted on (review #307 B1): eligibility is scoped to
# the provider this runner lists/probes. A member of a tracked family on any
# other provider (or bare) is report-only — an info event, never edited — so an
# id probed only on the Codex backend never enters routing under oai@/bare.

$majors = @($actionable | Where-Object Action -eq 'major')
foreach ($fam in @($majors | Group-Object { $_.Family })) {
    $d0 = @($fam.Group)[0]
    $fromIds = @($fam.Group | ForEach-Object { "$($_.Surface) $($_.Spelling)=$($_.CurrentId)" }) -join ','
    $askFrom = (@($fam.Group | ForEach-Object { $_.CurrentId } | Select-Object -Unique) -join ',')
    & $logTs "MAJOR available: $($fam.Name) $($fromIds) -> $($d0.LatestId) — NOT applied, user arbitrates"
    $watch.Majors += ("{0} on {1}: {2}->{3}" -f $d0.Family, $codexLane, $askFrom, $d0.LatestId)
    $null = Write-DailyEvent -Kind major-available -Family $fam.Name -From $askFrom -To $d0.LatestId -Provider $codexLane `
        -Detail "entries: $fromIds. NOT applied: a major is the user's arbitration."
}

$minors = @($actionable | Where-Object Action -eq 'minor')
foreach ($fam in @($minors | Group-Object { $_.Family })) {
    $null = Invoke-MinorApply -Family $fam.Name -Decisions @($fam.Group) -ProbeKind codex
}

# --- 6. Reload (config.json is bind-mounted: a drained docker RESTART re-reads
#        it; env is preserved, so cascades are safe — measured 2026-09-15) ----
#
# Since #1533 B1 the body lives in Invoke-ReloadIfNeeded (section 2c) so the
# Codex phase's own failure exits cannot swallow a provider repin's decision.
Invoke-ReloadIfNeeded

} finally {
    # --- 7. The tick's one summary line (#1513 AC 3) --------------------------
    #
    # Emitted from `finally`: every `exit` above still lands here, so a tick
    # that died on an OAuth file, a listing or a parse still says what it saw
    # and what it could NOT see. Names, model ids and refusal reasons only.
    foreach ($o in @($probeOutcomes)) {
        if ($o.Status -eq 'probed') { continue }
        $reason = [string]$o.Reason
        if ($o.Kind -eq 'oauth') {
            # The OAuth prefixes are blind exactly when the Codex path was.
            if ([string]::IsNullOrWhiteSpace($codexNote)) { continue }
            $reason = $codexNote
        }
        if ([string]::IsNullOrWhiteSpace($reason)) { continue }
        $watch.Blind += ("{0}: {1}" -f $o.Prefix, $reason)
    }
    if ($cascadeEnvUnknown) { $watch.Blind += ("cascades: env file absent or unreadable at {0}" -f $EnvFile) }
    $sinkState = ''
    $sinkEvents = ''
    if (-not $DryRun) { $sinkState = $summaryPath; $sinkEvents = $eventsPath }
    & $logTs (Write-WatchSummary -Summary $watch -SummaryPath $sinkState -EventsPath $sinkEvents)
}
exit 0
