# model-version-watch-sandbox.ps1 — ONE hermetic run of the REAL watch runner
# (#1513), off the wire.
#
#   <interpreter> -NoProfile -ExecutionPolicy Bypass -File model-version-watch-sandbox.ps1 -Sandbox <dir> [-DryRun]
#
# The test builds the sandbox and asserts on it; this script only makes the
# run possible without a network, a credential or a container:
#
#   - both cmdlets the watch can reach the network with (Invoke-WebRequest,
#     Invoke-RestMethod) are shadowed by GLOBAL functions for the whole run,
#     so nothing leaves the process whatever the seat's environment holds;
#   - world.json in the sandbox is the fake internet, keyed by HOST:
#       { "models":  { "<host>": [ ids the host lists ] },
#         "serving": { "<host>": [ ids that answer a completion ] } }
#     an id absent from `serving` answers 404 naming the model (retired);
#   - every seat variable naming a provider credential is cleared in THIS
#     process only, so "no credential" is a deterministic outcome;
#   - every call is recorded in http.log: method, host, path, the model id
#     and max_tokens read from a POST body, and the status answered — never a
#     header (which is where the credential travels).
#
# Prints one JSON object: @{ exit = <the runner's exit code> }. The runner's
# own output (all streams) lands in run.log; the test reads that.

param(
    [Parameter(Mandatory = $true)][string]$Sandbox,
    # #1533: forwarded to the runner's probe ceiling. 0 = the runner's default.
    [int]$MaxProbes = 0,
    [switch]$DryRun
)

$ErrorActionPreference = 'Continue'
# 5.1 does not load System.Net.Http by default; the fake failure below carries
# a StringContent so Get-FailedHttpStatus reads the body on BOTH interpreters
# (unloaded, New-FakeHttpFailure itself threw and every probe read HTTP 0).
Add-Type -AssemblyName System.Net.Http -ErrorAction SilentlyContinue
$world = [System.IO.File]::ReadAllText((Join-Path $Sandbox 'world.json')) | ConvertFrom-Json
$httpLog = Join-Path $Sandbox 'http.log'
$utf8 = New-Object System.Text.UTF8Encoding($false)

foreach ($v in @(Get-ChildItem env: | Where-Object { $_.Name -match '_API_KEY$|_TOKEN$|^OPENROUTER_API_KEY$' })) {
    Remove-Item -LiteralPath ("Env:" + $v.Name) -ErrorAction SilentlyContinue
}

function Get-WorldIds {
    param($Table, [string]$HostName)
    if ($null -eq $Table) { return @() }
    $p = $Table.PSObject.Properties[$HostName]
    if ($null -eq $p) { return @() }
    return @(@($p.Value) | ForEach-Object { [string]$_ })
}

function Export-HttpCall {
    param([string]$Method, [string]$Url, [string]$Model, [int]$Status, [string]$MaxTokens = '')
    $hostName = ''
    $path = ''
    try { $u = [uri]$Url; $hostName = $u.Host; $path = $u.AbsolutePath } catch {}
    $entry = @{ method = $Method; host = $hostName; path = $path; model = $Model; status = $Status; max_tokens = $MaxTokens } | ConvertTo-Json -Compress
    [System.IO.File]::AppendAllText($httpLog, $entry + "`n", $utf8)
}

function New-FakeHttpFailure {
    # What a cmdlet throws on a non-2xx, in the shape BOTH interpreters read
    # (5.1: .Response.GetResponseStream / pwsh 7: .Response.Content) — the
    # watch's Get-FailedHttpStatus and the runner's Codex probe accept it.
    param([int]$Code, [string]$Body)
    $response = [pscustomobject]@{ StatusCode = [System.Net.HttpStatusCode]$Code }
    $response | Add-Member -MemberType NoteProperty -Name Content -Value (New-Object System.Net.Http.StringContent($Body, [System.Text.Encoding]::UTF8, 'application/json'))
    $ex = New-Object System.Exception("sandbox HTTP $Code")
    $ex | Add-Member -MemberType NoteProperty -Name Response -Value $response
    return $ex
}

function Get-SandboxModels {
    param([string]$Url)
    $hostName = ([uri]$Url).Host
    $ids = @(Get-WorldIds -Table $world.models -HostName $hostName)
    Export-HttpCall -Method GET -Url $Url -Model '' -Status 200
    $payload = @{ data = @($ids | ForEach-Object { @{ id = $_ } }) } | ConvertTo-Json -Depth 6 -Compress
    return [pscustomobject]@{ StatusCode = 200; Content = $payload }
}

function Invoke-SandboxCompletion {
    param([string]$Url, [string]$Body)
    $u = [uri]$Url
    $path = $u.AbsolutePath
    $model = ''
    $maxTokens = ''
    try {
        $parsedBody = $Body | ConvertFrom-Json
        $model = [string]$parsedBody.model
        if ($null -ne $parsedBody.PSObject.Properties['max_tokens']) { $maxTokens = [string]$parsedBody.max_tokens }
    } catch {}
    $serving = @(Get-WorldIds -Table $world.serving -HostName $u.Host)
    if ($serving -notcontains $model) {
        Export-HttpCall -Method POST -Url $Url -Model $model -Status 404 -MaxTokens $maxTokens
        $notFound = @{ error = @{ message = ("The model '{0}' does not exist or you do not have access to it." -f $model); type = 'invalid_request_error'; code = 'model_not_found' } } | ConvertTo-Json -Depth 6 -Compress
        throw (New-FakeHttpFailure -Code 404 -Body $notFound)
    }
    Export-HttpCall -Method POST -Url $Url -Model $model -Status 200 -MaxTokens $maxTokens
    if ($path -match '/responses$') {
        # The Codex wire: an SSE stream ending in the terminal completed event,
        # handed back the way the real cmdlet hands it back - as a byte[]
        # (the real endpoint sends no Content-Type header, and without one both
        # 5.1 and pwsh 7 return bytes; measured 2026-12-12). A string here hid
        # that the runner cast the bytes and could never accept a Codex minor.
        $sse = 'data: {"type":"response.created"}' + "`n`n" + 'data: {"type":"response.completed"}' + "`n`n"
        return [pscustomobject]@{ StatusCode = 200; Content = [System.Text.Encoding]::UTF8.GetBytes($sse) }
    }
    if ($path -match '/messages$') {
        $content = @{ type = 'message'; role = 'assistant'; model = $model; content = @(@{ type = 'text'; text = 'ok' }); stop_reason = 'end_turn' } | ConvertTo-Json -Depth 6 -Compress
    } else {
        $content = @{ object = 'chat.completion'; model = $model; choices = @(@{ index = 0; message = @{ role = 'assistant'; content = 'ok' }; finish_reason = 'stop' }) } | ConvertTo-Json -Depth 6 -Compress
    }
    return [pscustomobject]@{ StatusCode = 200; Content = $content }
}

function global:Invoke-WebRequest {
    param($Uri, $Headers, $Method = 'Get', $ContentType, $Body, $TimeoutSec, [switch]$UseBasicParsing, $OutFile)
    if ("$Method" -eq 'Get') { return (Get-SandboxModels -Url "$Uri") }
    return (Invoke-SandboxCompletion -Url "$Uri" -Body "$Body")
}

function global:Invoke-RestMethod {
    param($Uri, $Headers, $Method = 'Get', $ContentType, $Body, $TimeoutSec)
    # The watch only GETs through this one (the Codex listing).
    $r = Get-SandboxModels -Url "$Uri"
    return ($r.Content | ConvertFrom-Json)
}

$runner = Join-Path $PSScriptRoot '..\model-version-watch.ps1'
$params = @{
    ConfigPath   = (Join-Path $Sandbox 'config.json')
    ClaudishHome = (Join-Path $Sandbox 'home')
    OAuthPath    = (Join-Path $Sandbox 'codex-oauth.json')
    EnvFile      = (Join-Path $Sandbox 'hub.env')
    DrainScript  = (Join-Path $Sandbox 'drain-fixture.ps1')
}
if ($DryRun) { $params.DryRun = $true }
if ($MaxProbes -gt 0) { $params.MaxProbesPerTick = $MaxProbes }
# Captured as ONE string then written UTF-8 no BOM: the `*>` form writes
# UTF-16LE under 5.1, and the suite reads these logs back as text.
# -Width: Out-String wraps at the console width by default (~100), which cut
# the summary line into "blind 2 of 5" / "providers" and broke every regex pin.
$runOutput = & $runner @params *>&1 | Out-String -Width 4096
[System.IO.File]::WriteAllText((Join-Path $Sandbox 'run.log'), $runOutput, $utf8)
$code = $LASTEXITCODE
Write-Output ((@{ exit = $code } | ConvertTo-Json -Compress))
