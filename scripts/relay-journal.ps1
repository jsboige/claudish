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

    The commit names what the read printed (#1321 review). Two runs:
      1. the READ prints the records since the watermark, then ONE last line
         that is not a record:
             RELAY-JOURNAL-END<TAB><offset>.<id>
         <offset> is the byte offset just after the last complete record it
         printed. <id> identifies WHAT WAS READ: 16 hex chars of the SHA-256
         of the journal's first <offset> bytes. An append-only journal keeps
         that prefix for its whole life; a rotated or recreated one does not,
         even where it keeps its first record.
      2. the COMMIT, after the post:
             -CommitWatermark -Through <offset>.<id>
         writes exactly that offset, prints one receipt
         (RELAY-JOURNAL-COMMITTED<TAB><offset>) and no record.
    A record the writer appends between the two runs is neither printed by the
    commit nor covered by the watermark: the next read relays it. The first
    head of this script committed the journal's CURRENT end, so that record
    printed once, in a run whose output the recipe never posts, and was lost.

    A journal smaller than its watermark was rotated or recreated: the read
    restarts from 0 and says so on stderr. Nothing is skipped silently.

    The last record is relayed only once it is complete: an unterminated final
    line is held back until the writer closes it.

    For ~/.claudish/proactive-restarts.log, one record per restart verdict:
        <UTC timestamp>  <outcome>  uptime_h=<n>  <detail>  reason=<text>
    printed as  <tag><TAB><record>. The elective restart's outcomes (#1321):
    INFO for performed, WARN for deferred and for failed. The hang path's
    (#1591): WARN for hang-restarted, hang-deferred, hang-failed and
    upstream-slow - each one names a container that was restarted on a hang
    verdict, or a relay left alone because its hub was slow, and a seat wants
    to see every one of them. INFO for upstream-answered, which closes one
    such episode on the first cycle that finds the streak over (#1321 (b)):
    an episode is one upstream-slow record and at most one upstream-answered
    one. The probe's own failure (#1637): WARN for probe-blind - the watchdog
    found no proxy key and its keyless probe was refused, so hang detection
    is off on that seat. The pause of the elective restart (#1788, #1792):
    WARN for pause-started - one record per episode, on the first due cycle
    the seat read as paused, its reason naming the pause file or the fault
    that read as one; INFO for pause-ended, which closes the episode on the
    first cycle that finds the pause gone (restart_due= says whether the
    elective restart was due again on that very cycle). With -TagField the
    tag is derived from any journal whose second tab-separated field is one
    of these names; without it, lines are printed as written under INFO.

    The records go to the OUTPUT stream and the NOTE lines to the host, so a
    caller captures them (`$lines = & scripts/relay-journal.ps1 ...`). A write
    straight to the console is NOT capturable: measured, an empty result.

    Exit 0 in every case where the journal was read (including: nothing new,
    journal absent). Exit 2 when the watermark could not be written or the
    commit was refused - nothing was written in either case:
      - -CommitWatermark without -Through;
      - a -Through that is not <offset>.<id>, that names an offset past the end
        of the journal, or one that is not on a record boundary;
      - a journal that is absent, or whose first <offset> bytes are not the
        ones the token was read from.

    .PARAMETER Path
    The journal. Read-only here.

    .PARAMETER WatermarkPath
    The one-line file holding the offset. The only file this script writes,
    and only under -CommitWatermark.

    .PARAMETER CommitWatermark
    Move the watermark to the offset -Through names. Do it after the post.

    .PARAMETER Through
    The token the read printed after the records that were posted:
    <offset>.<id>. Nothing else is committed.

    .EXAMPLE
    pwsh scripts/relay-journal.ps1 -Path "$HOME\.claudish\proactive-restarts.log" -WatermarkPath "$HOME\.claudish\proactive-restarts-relay.ts" -TagField
    # ... post what it printed; its last line is RELAY-JOURNAL-END<TAB><offset>.<id>.
    # THEN, and only then:
    pwsh scripts/relay-journal.ps1 -Path <same> -WatermarkPath <same> -CommitWatermark -Through <offset>.<id>
#>
param(
    [Parameter(Mandatory = $true)][string]$Path,
    [Parameter(Mandatory = $true)][string]$WatermarkPath,
    [switch]$TagField,
    [switch]$CommitWatermark,
    [string]$Through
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
        # #1591 - the hang path's names, spelled out so the contract is read
        # here and not inferred from the default below.
        "hang-restarted" { return "WARN" }
        "hang-deferred" { return "WARN" }
        "hang-failed" { return "WARN" }
        "upstream-slow" { return "WARN" }
        # #1321 (b) - the record that closes an upstream-slow episode: good
        # news, and the episode's duration rides its streak= field. Spelled
        # out here for the same reason the WARN names are: the default below
        # would tag it WARN.
        "upstream-answered" { return "INFO" }
        # #1792 - the pause of the elective restart, one record per episode.
        # pause-started is WARN: the seat asked not to be restarted
        # electively, and from outside the seat that pause was silence.
        # pause-ended closes the episode - good news, like upstream-answered.
        "pause-started" { return "WARN" }
        "pause-ended" { return "INFO" }
        # #1637 - the watchdog's own blindness, one record per episode.
        "probe-blind" { return "WARN" }
        default { return "WARN" }
    }
}

function Get-RelayJournalId([byte[]]$Bytes, [long]$Length) {
    # Bind the token to all bytes through the posted offset. A replacement
    # with the same first record but different later records must not pass.
    $sha = [System.Security.Cryptography.SHA256]::Create()
    try {
        $hash = $sha.ComputeHash($Bytes, 0, [int]$Length)
    } finally {
        $sha.Dispose()
    }
    return ([BitConverter]::ToString($hash) -replace "-", "").Substring(0, 16).ToLowerInvariant()
}

function Save-RelayWatermark([long]$Offset) {
    try {
        [System.IO.File]::WriteAllText($WatermarkPath, "$Offset`n", (New-Object System.Text.UTF8Encoding($false)))
        return $true
    } catch {
        Write-Host "RELAY-JOURNAL: watermark not written ($($_.Exception.GetType().Name)) - the same records will be relayed again"
        return $false
    }
}

function Stop-RelayCommit([string]$Why) {
    Write-Host "RELAY-JOURNAL: commit refused - $Why. Nothing was written; the watermark is as it was"
    exit 2
}

if ($CommitWatermark) {
    # Nothing is read into records here: what was posted is what the token
    # names, and the next read starts after it.
    if (-not $Through) {
        Stop-RelayCommit "-CommitWatermark needs -Through <offset>.<id>, the RELAY-JOURNAL-END line of the read that was posted"
    }
    if ($Through -notmatch '^([0-9]{1,9})\.([0-9a-fA-F]{16})$') {
        Stop-RelayCommit "'$Through' is not <offset>.<id>"
    }
    $to = [long]$Matches[1]
    $id = $Matches[2]
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) {
        Stop-RelayCommit "the journal is absent"
    }
    $bytes = [System.IO.File]::ReadAllBytes($Path)
    if ($to -gt $bytes.Length) {
        Stop-RelayCommit "offset $to is past the end of the journal ($($bytes.Length) bytes) - rotated or recreated since the read?"
    }
    if ($to -gt 0 -and $bytes[$to - 1] -ne 10) {
        Stop-RelayCommit "offset $to does not sit on a record boundary"
    }
    if ((Get-RelayJournalId $bytes $to) -ne $id) {
        Stop-RelayCommit "this is not the journal the token was read from - rotated or recreated since the read?"
    }
    if (-not (Save-RelayWatermark $to)) { exit 2 }
    Write-Output ("RELAY-JOURNAL-COMMITTED`t{0}" -f $to)
    exit 0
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
    Write-Output ("RELAY-JOURNAL-END`t{0}.{1}" -f $offset, (Get-RelayJournalId $bytes $offset))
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
if ($end -le $offset) {
    # a held-back record moves nothing
    Write-Output ("RELAY-JOURNAL-END`t{0}.{1}" -f $offset, (Get-RelayJournalId $bytes $offset))
    exit 0
}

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
Write-Output ("RELAY-JOURNAL-END`t{0}.{1}" -f $end, (Get-RelayJournalId $bytes $end))
exit 0
