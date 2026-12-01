<#
    .SYNOPSIS
    Relay the new records of an append-only journal, from a byte watermark.

    .DESCRIPTION
    #1321. A SYSTEM scheduled task holds no RooSync key, so it writes what
    happened into a journal under ~/.claudish/ and the worker cycle posts it.
    This reader prints the records that appeared since its last run and moves
    the watermark. It NEVER truncates, rewrites or deletes the journal.

    Watermark = the file's byte offset after the last record relayed, one
    number in a one-line file. Absent or unreadable watermark = relay from 0.

    By default the watermark is NOT advanced: the records are printed and the
    same records print again on the next run. Advance it with -CommitWatermark
    ONLY after they are posted - a reader that advances first loses the records
    of a cycle whose post failed.

    A journal smaller than its watermark was rotated or recreated: the read
    restarts from 0 and says so on stderr. Nothing is skipped silently.

    The last record is relayed only once it is complete: an unterminated final
    line is held back until the writer closes it.

    For ~/.claudish/proactive-restarts.log, one record per elective restart:
        <UTC timestamp>  <performed|deferred|failed>  uptime_h=<n>  <detail>  reason=<text>
    printed as  <tag><TAB><record>, tag INFO for performed, WARN for deferred
    and for failed. With -TagField the tag is derived from any journal whose
    second tab-separated field is performed/deferred/failed; without it, lines
    are printed as written under INFO.

    The records go to the OUTPUT stream and the NOTE lines to the host, so a
    caller captures them (`$lines = & scripts/relay-journal.ps1 ...`). A write
    straight to the console is NOT capturable: measured, an empty result.

    Exit 0 in every case where the journal was read (including: nothing new,
    journal absent). Exit 2 only when a watermark ASKED FOR could not be
    written - the records were printed, and they print again next run.

    .PARAMETER Path
    The journal. Read-only here.

    .PARAMETER WatermarkPath
    The one-line file holding the offset. The only file this script writes,
    and only under -CommitWatermark.

    .PARAMETER CommitWatermark
    Move the watermark to the end of what was printed. Do it after the post.

    .EXAMPLE
    pwsh scripts/relay-journal.ps1 -Path "$HOME\.claudish\proactive-restarts.log" -WatermarkPath "$HOME\.claudish\proactive-restarts-relay.ts" -TagField
    # ... post what it printed, THEN, and only then:
    pwsh scripts/relay-journal.ps1 -Path <same> -WatermarkPath <same> -TagField -CommitWatermark
#>
param(
    [Parameter(Mandatory = $true)][string]$Path,
    [Parameter(Mandatory = $true)][string]$WatermarkPath,
    [switch]$TagField,
    [switch]$CommitWatermark
)

$ErrorActionPreference = "Stop"

function Get-RelayTag([string]$Record) {
    if (-not $TagField) { return "INFO" }
    $fields = $Record.Split("`t")
    if ($fields.Count -lt 2) { return "WARN" }
    switch ($fields[1].Trim()) {
        "performed" { return "INFO" }
        "deferred" { return "WARN" }
        "failed" { return "WARN" }
        default { return "WARN" }
    }
}

function Save-RelayWatermark([int]$Offset) {
    if (-not $CommitWatermark) { return $true }
    try {
        [System.IO.File]::WriteAllText($WatermarkPath, "$Offset`n", (New-Object System.Text.UTF8Encoding($false)))
        return $true
    } catch {
        Write-Host "RELAY-JOURNAL: watermark not written ($($_.Exception.GetType().Name)) - the same records will be relayed again"
        return $false
    }
}

if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) {
    # Nothing to relay. The watermark is left as it is: a journal that comes
    # back is read by the same rule as one that never left.
    exit 0
}

$bytes = [System.IO.File]::ReadAllBytes($Path)
$offset = 0
if (Test-Path -LiteralPath $WatermarkPath -PathType Leaf) {
    $raw = ""
    try { $raw = [System.IO.File]::ReadAllText($WatermarkPath).Trim() } catch { $raw = "" }
    $parsed = 0
    if ([int]::TryParse($raw, [ref]$parsed) -and $parsed -ge 0) { $offset = $parsed }
}
if ($offset -gt $bytes.Length) {
    Write-Host "NOTE: the journal is smaller than its watermark ($($bytes.Length) < $offset bytes) - it was rotated or recreated; relaying from 0"
    $offset = 0
}
if ($offset -eq $bytes.Length) {
    if (-not (Save-RelayWatermark $offset)) { exit 2 }
    exit 0
}

# An offset in the middle of a line (a watermark that is not ours) would
# print a half record: start from 0 instead.
if ($offset -gt 0 -and $bytes[$offset - 1] -ne 10) {
    Write-Host "NOTE: the watermark does not sit on a record boundary - relaying from 0"
    $offset = 0
}

# Only complete records: the last one is held back until it is terminated.
$end = $bytes.Length
while ($end -gt $offset -and $bytes[$end - 1] -ne 10) { $end-- }
if ($end -le $offset) { exit 0 }  # a held-back record moves nothing

$utf8 = New-Object System.Text.UTF8Encoding($false, $true)
$slice = New-Object byte[] ($end - $offset)
[Array]::Copy($bytes, $offset, $slice, 0, $slice.Length)
$text = $utf8.GetString($slice)
if ($text.Length -gt 0 -and $text[0] -eq [char]0xFEFF) { $text = $text.Substring(1) }

foreach ($record in ($text -split "`n")) {
    $record = $record.TrimEnd("`r")
    if ($record.Length -eq 0) { continue }
    $tag = Get-RelayTag $record
    Write-Output ("{0}`t{1}" -f $tag, $record)
}
if (-not (Save-RelayWatermark $end)) { exit 2 }
exit 0
