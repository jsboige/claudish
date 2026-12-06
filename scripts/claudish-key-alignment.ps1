#Requires -Version 5.1
<#
.SYNOPSIS
  Seat proxy-key alignment: reports the cluster key on its three carriers and, with -Apply,
  puts the container's key back into the client settings file.

.DESCRIPTION
  The cluster key (x-proxy-key) lives in three places on a seat:
    1. the container's environment -- CLAUDISH_PROXY_KEY, plus the accepted
       CLAUDISH_PROXY_KEY_PREVIOUS window;
    2. the compose env file the next recreate would deploy (-EnvFile, optional);
    3. the client's ~/.claude/settings.json -- env.ANTHROPIC_CUSTOM_HEADERS,
       the line "x-proxy-key: <value>".
  Carrier 3 is a static file nobody rotates. On 2026-12-04 a rotation reached the
  container and not this file: every Claude Code of the seat answered 401 for six
  hours. This tool exists so that the client carrier is checked and repaired
  without touching a key by hand (user arbitration 2026-12-06, Q-po2026-7 option e).

  Default mode is a REPORT: it reads and prints fingerprints (sha256, first 8 hex
  digits). No key value is ever printed -- not the value, not a prefix of it.
  -Apply writes the container's key into the client file, with a timestamped
  backup next to it, and re-reads the file to verify the write. The write is
  atomic (a temporary file replaces the settings file): a program of the seat
  reads the old file or the new one, never an empty one.

  Exit codes:
    0  aligned (report mode), or applied and verified (-Apply)
    1  unreadable -- the container env, the settings file or its JSON could not be
       read, or this tool would have to create the env block (out of its scope)
    2  -Apply refused or failed (nothing written; the backup is intact)
    3  the client key needs attention (report mode; -Apply repairs every verdict
       but client-header-duplicated, which it refuses)

.PARAMETER Container
  Container name to read the reference key from. Default: claudish-proxy.

.PARAMETER SettingsPath
  Client settings file. Default: ~/.claude/settings.json.

.PARAMETER EnvFile
  Optional compose env file. When given, its CLAUDISH_PROXY_KEY is reported as an
  informational carrier: a value different from the container's means the next
  recreate would change the running key.

.PARAMETER ContainerEnvDump
  Read the container environment from this file (one NAME=value per line) instead
  of docker inspect. Used by the suite; also useful on a seat without docker access.

.PARAMETER Apply
  Write the container's key into the client file (backup first, verify after).

.PARAMETER HeaderName
  Header carrying the key. Default: x-proxy-key.

.EXAMPLE
  pwsh -NoProfile -File scripts/claudish-key-alignment.ps1
.EXAMPLE
  powershell -NoProfile -File scripts/claudish-key-alignment.ps1 -Apply

.NOTES
  Never a value: the report carries fingerprints only. The rewrite changes one
  header value and nothing else -- the file is edited as text (one verbatim
  replacement of the JSON-encoded header block), its BOM state and line endings
  are preserved, and the backup is a byte-for-byte copy of the original.
  Before writing, the tool proves it on bytes: outside the encoded block, every
  byte of the new file is a byte of the old one. A file that is not valid UTF-8
  is reported with a WARN line and never rewritten.
  An absent header line is appended after the last non-empty line of the block.
  The value is read trimmed (spaces or a tab around it are not part of it, as
  the client reads it). A block that carries the header more than once is
  refused by name, in the report and under -Apply: the client sends the LAST
  line, this tool rewrites one line, and it does not choose between two.
  Inside the block the lines are re-joined with the separator the block carries
  ("\r\n" as soon as it has one), so a block mixing both is re-joined with "\r\n".
#>
[CmdletBinding()]
param(
    [string]$Container = 'claudish-proxy',
    [string]$SettingsPath = '',
    [string]$EnvFile = '',
    [string]$ContainerEnvDump = '',
    [switch]$Apply,
    [string]$HeaderName = 'x-proxy-key',
    [string]$ContainerKeyName = 'CLAUDISH_PROXY_KEY',
    [string]$PreviousKeyName = 'CLAUDISH_PROXY_KEY_PREVIOUS'
)

$ErrorActionPreference = 'Continue'

Import-Module (Join-Path $PSScriptRoot 'lib\claudish-key.psm1') -Force

if (-not $SettingsPath) { $SettingsPath = Join-Path $HOME '.claude\settings.json' }

function Stop-Unreadable {
    param([string]$Message)
    Write-Output ("UNREADABLE - " + $Message)
    exit 1
}

function Get-BytePrefixIsBom {
    param([byte[]]$Bytes)
    if ($null -eq $Bytes -or $Bytes.Length -lt 3) { return $false }
    return ($Bytes[0] -eq 0xEF -and $Bytes[1] -eq 0xBB -and $Bytes[2] -eq 0xBF)
}

function Get-ByteRangeHex {
    # Hex of a byte range, as one string: two ranges are equal iff their strings are.
    # An empty range is '' (BitConverter.ToString refuses a zero length at the end).
    param([byte[]]$Bytes, [int]$Start, [int]$Length)
    if ($Length -le 0) { return '' }
    return [System.BitConverter]::ToString($Bytes, $Start, $Length)
}

# ---------------------------------------------------------------- container side
$containerEnv = $null
if ($ContainerEnvDump) {
    if (-not (Test-Path -LiteralPath $ContainerEnvDump)) {
        Stop-Unreadable ("container env dump not found: " + $ContainerEnvDump)
    }
    $containerEnv = @(Get-Content -LiteralPath $ContainerEnvDump)
    $containerSource = "dump " + $ContainerEnvDump
}
else {
    $containerEnv = @(& docker inspect --format '{{range .Config.Env}}{{println .}}{{end}}' $Container 2>$null)
    if ($LASTEXITCODE -ne 0 -or $containerEnv.Count -eq 0) {
        Stop-Unreadable ("cannot read the environment of container '" + $Container + "' (docker inspect exit " + $LASTEXITCODE + ")")
    }
    $containerSource = "container " + $Container
}
$containerKey = Get-EnvValue -Lines $containerEnv -Name $ContainerKeyName
$containerPrevious = Get-EnvValue -Lines $containerEnv -Name $PreviousKeyName

# ---------------------------------------------------------------- client side
if (-not (Test-Path -LiteralPath $SettingsPath)) {
    Stop-Unreadable ("settings file not found: " + $SettingsPath)
}
$originalBytes = [System.IO.File]::ReadAllBytes($SettingsPath)
$hasBom = Get-BytePrefixIsBom $originalBytes
$offset = 0
if ($hasBom) { $offset = 3 }
$utf8 = New-Object System.Text.UTF8Encoding($false)
$text = $utf8.GetString($originalBytes, $offset, $originalBytes.Length - $offset)
# That decode is lenient -- a byte that is not UTF-8 reads as U+FFFD -- so the
# report still answers. -Apply refuses such a file: re-encoding it would change a
# byte outside the header block.
$validUtf8 = $true
try {
    $strictUtf8 = New-Object System.Text.UTF8Encoding($false, $true)
    $null = $strictUtf8.GetString($originalBytes, $offset, $originalBytes.Length - $offset)
}
catch { $validUtf8 = $false }

$obj = $null
try { $obj = $text | ConvertFrom-Json }
catch { Stop-Unreadable ("settings file is not valid JSON: " + $SettingsPath) }

$envProp = $obj.PSObject.Properties['env']
$envPresent = ($null -ne $envProp -and $null -ne $envProp.Value)
$block = $null
$headerPresent = $false
if ($envPresent) {
    $headerProp = $envProp.Value.PSObject.Properties['ANTHROPIC_CUSTOM_HEADERS']
    if ($null -ne $headerProp -and $headerProp.Value -is [string]) {
        $block = [string]$headerProp.Value
        $headerPresent = $true
    }
}

$separator = Get-HeaderSeparator $block
$lines = @(Get-HeaderLines $block)
# Every line of the header: a block can carry it twice (a hand edit on a block
# that already had it), and the client sends the LAST one. This tool rewrites
# one line and does not choose, so it counts them.
$entries = @()
if ($headerPresent) { $entries = @(Get-HeaderEntries -Lines $lines -Name $HeaderName) }
$entry = $null
if ($entries.Count -gt 0) { $entry = $entries[0] }
$clientKey = $null
if ($null -ne $entry) {
    # Trimmed, as the client reads it: spaces or a tab around the value are not part of it.
    $clientKey = $entry.Value.Trim()
}

$verdict = Get-KeyAlignmentVerdict -ClientValue $clientKey -ContainerValue $containerKey `
    -PreviousValue $containerPrevious -ClientLinePresent ($entries.Count -gt 0) -ClientEnvPresent $headerPresent `
    -ClientLineCount $entries.Count

# ---------------------------------------------------------------- report
$bomLabel = 'no BOM'
if ($hasBom) { $bomLabel = 'UTF-8 BOM' }
$sepLabel = '\n'
if ($separator -eq "`r`n") { $sepLabel = '\r\n' }

Write-Output 'claudish key alignment'
Write-Output ("  settings  : {0} ({1} bytes, {2}, separator '{3}', {4} header line(s))" -f `
        $SettingsPath, $originalBytes.Length, $bomLabel, $sepLabel, $lines.Count)
if (-not $validUtf8) {
    Write-Output '               WARN: the file is not valid UTF-8 -- -Apply will refuse to rewrite it'
}
Write-Output ("  reference : {0}" -f $containerSource)
if ($EnvFile) { Write-Output ("  env file  : {0}" -f $EnvFile) }
Write-Output ''

$report = @()
$report += [pscustomobject]@{ Carrier = ("container " + $ContainerKeyName); Fp = (Get-KeyFingerprint $containerKey); Reading = 'reference' }
$previousFp = Get-KeyFingerprint $containerPrevious
$previousReading = 'accepted window'
if ($null -eq $previousFp) { $previousFp = 'ABSENT'; $previousReading = 'no accepted window' }
$report += [pscustomobject]@{ Carrier = ("container " + $PreviousKeyName); Fp = $previousFp; Reading = $previousReading }
if ($entries.Count -gt 1) {
    # One row per line: the report does not choose either.
    for ($i = 0; $i -lt $entries.Count; $i++) {
        $report += [pscustomobject]@{
            Carrier = ("client {0}, line {1} of {2}" -f $HeaderName, ($i + 1), $entries.Count)
            Fp      = (Get-KeyFingerprint $entries[$i].Value.Trim())
            Reading = 'duplicated line'
        }
    }
}
else {
    $clientFp = Get-KeyFingerprint $clientKey
    $clientReading = $verdict
    if (-not $headerPresent) { $clientFp = 'ABSENT'; $clientReading = 'no header block' }
    elseif ($null -eq $entry) { $clientFp = 'ABSENT'; $clientReading = 'no ' + $HeaderName + ' line' }
    elseif ($null -eq $clientFp) { $clientFp = 'EMPTY'; $clientReading = 'empty value' }
    $report += [pscustomobject]@{ Carrier = ("client " + $HeaderName); Fp = $clientFp; Reading = $clientReading }
}

if ($EnvFile) {
    $envFp = 'ABSENT'
    $envReading = 'informational: no ' + $ContainerKeyName + ' in the file'
    if (Test-Path -LiteralPath $EnvFile) {
        $envKey = Get-EnvValue -Lines @(Get-Content -LiteralPath $EnvFile) -Name $ContainerKeyName
        $fp = Get-KeyFingerprint $envKey
        if ($null -ne $fp) {
            $envFp = $fp
            if ($null -ne $containerKey -and $envKey -ceq $containerKey) {
                $envReading = 'informational: equal to the container'
            }
            else {
                $envReading = 'WARN informational: differs from the container - the next recreate would change the running key'
            }
        }
    }
    $report += [pscustomobject]@{ Carrier = ("env-file " + $ContainerKeyName); Fp = $envFp; Reading = $envReading }
}

$report | Format-Table -AutoSize | Out-String -Width 200 | Write-Output
Write-Output ''

# ---------------------------------------------------------------- verdict
switch ($verdict) {
    'container-key-unreadable' {
        Write-Output ("UNREADABLE - no " + $ContainerKeyName + " on the reference side; nothing can be concluded")
        exit 1
    }
    'client-env-missing' {
        Write-Output 'UNREADABLE - the settings file has no env.ANTHROPIC_CUSTOM_HEADERS string; this tool does not create it'
        exit 1
    }
    'aligned' {
        Write-Output 'VERDICT aligned - the client presents the container key'
        exit 0
    }
    default {
        $message = 'VERDICT ' + $verdict + ' - the client key needs alignment'
        if ($verdict -eq 'aligned-with-previous') {
            $message = 'VERDICT aligned-with-previous - the client presents the PREVIOUS key; it works only while that window is open'
        }
        elseif ($verdict -eq 'divergent') {
            $message = 'VERDICT divergent - the client presents a key the container does not accept (401 on every non-native lane)'
        }
        elseif ($verdict -eq 'client-header-missing') {
            $message = 'VERDICT client-header-missing - ANTHROPIC_CUSTOM_HEADERS carries no ' + $HeaderName + ' line'
        }
        elseif ($verdict -eq 'client-value-empty') {
            $message = 'VERDICT client-value-empty - the ' + $HeaderName + ' line has no value'
        }
        elseif ($verdict -eq 'client-header-duplicated') {
            $message = ("VERDICT client-header-duplicated - '{0}' occurs {1} times in ANTHROPIC_CUSTOM_HEADERS; the client sends the LAST one, so only that line counts; remove the other(s) by hand - this tool rewrites one line and does not choose" -f $HeaderName, $entries.Count)
        }
        if ($verdict -eq 'client-header-duplicated') {
            # Never repaired here: choosing a line is the operator's call.
            if ($Apply) {
                Write-Output ("APPLY REFUSED - '{0}' occurs {1} times in the header block: this tool rewrites one line and does not choose between them; nothing written" -f $HeaderName, $entries.Count)
                exit 2
            }
            Write-Output $message
            exit 3
        }
        if (-not $Apply) {
            Write-Output ($message + '; run with -Apply to set it to the container key')
            exit 3
        }

        # ------------------------------------------------------------ apply
        if ($block -ceq '') {
            Write-Output ("APPLY REFUSED - the header block is empty: an empty string cannot be told from any other in the file; add the '{0}: <value>' line by hand; nothing written" -f $HeaderName)
            exit 2
        }

        $newLines = @(Set-HeaderValue -Lines $lines -Name $HeaderName -Value $containerKey)
        $newBlock = Join-HeaderLines -Lines $newLines -Separator $separator

        if ($null -eq $entry) {
            # Appended: the new line takes the place of the empty line(s) a trailing
            # separator leaves, so no other line of the block moves.
            $kept = $lines.Count
            while ($kept -gt 0 -and $lines[$kept - 1] -ceq '') { $kept-- }
            $holds = ($newLines.Count -eq $kept + 1)
            for ($i = 0; $holds -and $i -lt $kept; $i++) {
                if ($newLines[$i] -cne $lines[$i]) { $holds = $false }
            }
            if ($holds -and $newLines[$kept] -cne ("{0}: {1}" -f $HeaderName, $containerKey)) { $holds = $false }
            if (-not $holds) {
                Write-Output 'APPLY REFUSED - the appended line would not be the only change in the header block; nothing written'
                exit 2
            }
        }
        else {
            $changed = @()
            $max = [math]::Max($lines.Count, $newLines.Count)
            for ($i = 0; $i -lt $max; $i++) {
                $a = '<absent>'
                $b = '<absent>'
                if ($i -lt $lines.Count) { $a = $lines[$i] }
                if ($i -lt $newLines.Count) { $b = $newLines[$i] }
                if ($a -cne $b) { $changed += $i }
            }
            if ($changed.Count -ne 1) {
                Write-Output ("APPLY REFUSED - the rewrite would change {0} header line(s), expected exactly 1; nothing written" -f $changed.Count)
                exit 2
            }
            if ($entry.Index -ne $changed[0]) {
                Write-Output 'APPLY REFUSED - the changed line is not the one that was read; nothing written'
                exit 2
            }
        }

        $oldBlockEncoded = ConvertTo-Json $block -Compress
        $newBlockEncoded = ConvertTo-Json $newBlock -Compress
        # Ordinal: "verbatim" is an exact claim, not a cultural equivalence.
        $at = $text.IndexOf($oldBlockEncoded, [System.StringComparison]::Ordinal)
        if ($at -lt 0) {
            Write-Output 'APPLY REFUSED - the header block is not found verbatim in the file (unexpected JSON escaping); nothing written'
            exit 2
        }
        if ($text.IndexOf($oldBlockEncoded, $at + 1, [System.StringComparison]::Ordinal) -ge 0) {
            Write-Output 'APPLY REFUSED - the header block occurs more than once in the file; nothing written'
            exit 2
        }
        $newText = $text.Substring(0, $at) + $newBlockEncoded + $text.Substring($at + $oldBlockEncoded.Length)

        # Byte-exact: outside the encoded block, the new file is the old file.
        $bodyBytes = $utf8.GetBytes($newText)
        $prefixBytes = $utf8.GetByteCount($text.Substring(0, $at))
        $oldBlockBytes = $utf8.GetByteCount($oldBlockEncoded)
        $newBlockBytes = $utf8.GetByteCount($newBlockEncoded)
        $suffixBytes = $originalBytes.Length - $offset - $prefixBytes - $oldBlockBytes
        $holds = ($suffixBytes -ge 0 -and $bodyBytes.Length -eq $prefixBytes + $newBlockBytes + $suffixBytes)
        if ($holds) {
            $holds = ((Get-ByteRangeHex $originalBytes $offset $prefixBytes) -ceq (Get-ByteRangeHex $bodyBytes 0 $prefixBytes)) -and
                ((Get-ByteRangeHex $originalBytes ($offset + $prefixBytes + $oldBlockBytes) $suffixBytes) -ceq (Get-ByteRangeHex $bodyBytes ($prefixBytes + $newBlockBytes) $suffixBytes))
        }
        if (-not $holds) {
            $cause = 'the block is not where it was read'
            if (-not $validUtf8) { $cause = 'the file is not valid UTF-8' }
            Write-Output ('APPLY REFUSED - rewriting would change a byte outside the header block (' + $cause + '); nothing written')
            exit 2
        }

        $afterObj = $null
        try { $afterObj = $newText | ConvertFrom-Json }
        catch {
            Write-Output 'APPLY REFUSED - the rewritten text is not valid JSON; nothing written'
            exit 2
        }
        $afterBlock = [string]$afterObj.PSObject.Properties['env'].Value.PSObject.Properties['ANTHROPIC_CUSTOM_HEADERS'].Value
        if ($afterBlock -cne $newBlock) {
            Write-Output 'APPLY REFUSED - the rewritten header block does not read back as expected; nothing written'
            exit 2
        }

        $outBytes = $null
        if ($hasBom) {
            $outBytes = New-Object byte[] ($bodyBytes.Length + 3)
            $outBytes[0] = 0xEF
            $outBytes[1] = 0xBB
            $outBytes[2] = 0xBF
            [System.Array]::Copy($bodyBytes, 0, $outBytes, 3, $bodyBytes.Length)
        }
        else { $outBytes = $bodyBytes }

        # Atomic: the new content goes to a temporary file next to the settings file,
        # then replaces it. A reader sees the old file or the new one, never an empty
        # one. A program that holds the file open without sharing delete refuses the
        # replace for as long as it holds it: a few short retries, then a failure
        # that leaves the file as it was.
        $stamp = [DateTime]::UtcNow.ToString('yyyyMMddTHHmmssZ')
        $backup = $SettingsPath + '.bak-' + $stamp
        $temp = Join-Path (Split-Path -Parent $SettingsPath) ('.claudish-key-align-' + [guid]::NewGuid().ToString('N') + '.tmp')
        $replaced = $false
        $failure = ''
        try {
            [System.IO.File]::WriteAllBytes($backup, $originalBytes)
            $backupBytes = [System.IO.File]::ReadAllBytes($backup)
            if ((Get-ByteRangeHex $backupBytes 0 $backupBytes.Length) -cne (Get-ByteRangeHex $originalBytes 0 $originalBytes.Length)) {
                throw ('backup ' + $backup + ' is not a byte-for-byte copy of the original')
            }
            [System.IO.File]::WriteAllBytes($temp, $outBytes)
            for ($attempt = 1; $attempt -le 6; $attempt++) {
                try {
                    [System.IO.File]::Replace($temp, $SettingsPath, [NullString]::Value)
                    $replaced = $true
                    break
                }
                catch [System.IO.IOException] {
                    if ($attempt -eq 6) { throw }
                    Start-Sleep -Milliseconds 150
                }
            }
        }
        catch { $failure = $_.Exception.Message }
        if (Test-Path -LiteralPath $temp) { Remove-Item -LiteralPath $temp -Force -ErrorAction SilentlyContinue }
        if (-not $replaced) {
            if (Test-Path -LiteralPath $SettingsPath) {
                Write-Output ('APPLY FAILED - ' + $failure + '; the settings file was not touched; the backup is')
                Write-Output ('  ' + $backup)
            }
            else {
                # ReplaceFile's documented partial failure: the replaced file is gone
                # and the replacement still sits under its temporary name.
                try {
                    [System.IO.File]::Copy($backup, $SettingsPath)
                    Write-Output ('APPLY FAILED - ' + $failure + '; the settings file was missing after the failed replace and was put back from its backup')
                }
                catch {
                    Write-Output ('APPLY FAILED - ' + $failure + '; THE SETTINGS FILE IS MISSING -- restore it from')
                }
                Write-Output ('  ' + $backup)
            }
            exit 2
        }

        $readBack = [System.IO.File]::ReadAllBytes($SettingsPath)
        $readOffset = 0
        if (Get-BytePrefixIsBom $readBack) { $readOffset = 3 }
        $readText = $utf8.GetString($readBack, $readOffset, $readBack.Length - $readOffset)
        $readObj = $null
        try { $readObj = $readText | ConvertFrom-Json }
        catch { Write-Output 'APPLY FAILED - the written file does not parse; restore from ' ; Write-Output ('  ' + $backup); exit 2 }
        $readBlock = [string]$readObj.PSObject.Properties['env'].Value.PSObject.Properties['ANTHROPIC_CUSTOM_HEADERS'].Value
        $readEntry = Get-HeaderEntry -Lines @(Get-HeaderLines $readBlock) -Name $HeaderName
        $readKey = $null
        if ($null -ne $readEntry) { $readKey = $readEntry.Value }
        if ($readKey -cne $containerKey) {
            Write-Output 'APPLY FAILED - the client key does not read back as the container key; restore from'
            Write-Output ('  ' + $backup)
            exit 2
        }

        Write-Output ('APPLY - wrote {0} (backup {1})' -f $SettingsPath, $backup)
        Write-Output ('APPLIED - client {0} fingerprint {1} -> {2}; container {3}; verified by re-reading the file' -f `
                $HeaderName, (Get-KeyFingerprint $clientKey), (Get-KeyFingerprint $readKey), (Get-KeyFingerprint $containerKey))
        exit 0
    }
}
