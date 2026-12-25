#requires -Version 5.1
<#
    compress-captures.ps1 - a 7-Zip WARNING code (#1987).

    7-Zip's exit code 1 is a WARNING, not a failure: the archive is written
    and `7z t` verifies it, but something was skipped (a file that vanished
    between the enumeration and the pack, a file held open). The night of
    24/12 threw away a COMPLETE archive of 150 325 entries on that code
    (42.7 GB of loose captures stayed on D:) because the script read rc=1 as
    a failure - and the journal kept the return code and dropped the MESSAGE,
    so nobody could tell which path had raised the warning.

    The pins below run the REAL script end to end with a FAKE 7z (the harness
    pattern of compress-captures-slot.Tests.ps1). The fake is a .cmd shim over
    a small PowerShell: it reads the @listfile 7z was given, writes an index
    sidecar, answers `t`, and answers `l -ba` with that index - so the script
    decides on the archive's OWN listing, as it must.

      1. rc=0 (the control)      - nothing changes: the archive is kept, the
                                    loose files are deleted, no ACCEPT/REFUSE;
      2. a VANISHED file          - accepted: the archive is kept, the warning
                                    is in compaction.log, the vanished name is
                                    named, the other loose files are reclaimed;
      3. a LOCKED file (on disk)  - refused: the archive is quarantined, the
                                    loose files are kept;
      4. the same name, ANOTHER size - refused, the same way;
      5. rc=2                     - refused, the pre-existing behaviour, and
                                    never decided on the evidence rule;
      6. a SOLID listing          - accepted: the "Compressed" column is
                                    blank from the second entry on, and every
                                    entry is read all the same;
      7. rc=1 and `7z t` FAILING  - refused: nothing is decided on the
                                    evidence rule, the loose files are kept;
      8. rc=0 and `7z t` FAILING  - refused, the same way.

The fake answers `l -ba` in the shape of a SOLID archive (point 6): the first
entry carries a packed size, the next ones leave that column EMPTY.

    The two guards of the evidence rule are pinned separately (the issue's
    "one mutation per guard"): removing the presence comparison and removing
    the size comparison each turn a test red.
#>

BeforeAll {
    $script:RepoRoot = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
    $script:CompactionScript = Join-Path $script:RepoRoot 'scripts\compress-captures.ps1'

    # --- the fake 7z: a .cmd shim over a small PowerShell --------------------
    # The shim, because the script routes a .cmd 7z through cmd.exe /c; the
    # PowerShell inside, because the variants (a vanished file, a wrong size)
    # are far clearer here than in batch.
    $script:FakeDir = New-Item -ItemType Directory -Path (Join-Path ([System.IO.Path]::GetTempPath()) ("cc-warn-" + [guid]::NewGuid().ToString('N')))
    $script:Fake7zCmd = Join-Path $script:FakeDir 'fake7z.cmd'
    $script:Fake7zPs1 = Join-Path $script:FakeDir 'fake7z.ps1'
    [System.IO.File]::WriteAllText($script:Fake7zCmd,
        "@echo off`r`npowershell.exe -NoProfile -ExecutionPolicy Bypass -File `"%~dp0fake7z.ps1`" %*`r`nexit /b %ERRORLEVEL%`r`n",
        (New-Object System.Text.ASCIIEncoding))

    $fakePs1 = @'
param([Parameter(ValueFromRemainingArguments = $true)][string[]]$Rest)
$ErrorActionPreference = 'Continue'
$mode = ''
$target = ''
$last = ''
foreach ($a in $Rest) {
  if ($a -match '(?i)\.7z$') { $target = $a }
  $last = $a
}
if ($Rest.Count -gt 0) { $mode = $Rest[0].ToLower() }
$variant = $env:FAKE7Z_VARIANT
$here = (Get-Location).ProviderPath
if ($mode -eq 't') {
  # #1987: the verification is part of the acceptance. The variants that
  # fail it answer 2 here, whatever the archive holds on disk.
  if ($variant -like '*testfail*') { exit 2 }
  if ($target -and (Test-Path -LiteralPath $target)) { exit 0 }
  exit 2
}
if ($mode -eq 'l') {
  $idx = "$target.idx"
  if (-not (Test-Path -LiteralPath $idx)) { exit 2 }
  $now = Get-Date
  $n = 0
  foreach ($line in [System.IO.File]::ReadAllLines($idx)) {
    $parts = $line -split "`t"
    if ($parts.Count -lt 2) { continue }
    $size = [long]$parts[1]
    # A SOLID archive leaves the "Compressed" column EMPTY from the second
    # entry on: 7-Zip charges the whole block to its first file. The fake
    # writes that shape, so the parser is read against the listing a real
    # solid archive produces and not against one that never happens.
    if ($n -eq 0) {
      Write-Output ("{0} {1} ....A          {2}            {3}  {4}" -f $now.ToString('yyyy-MM-dd'), $now.ToString('HH:mm:ss'), $size, [long][Math]::Floor($size / 2), $parts[0])
    } else {
      Write-Output ("{0} {1} ....A          {2}                {3}" -f $now.ToString('yyyy-MM-dd'), $now.ToString('HH:mm:ss'), $size, $parts[0])
    }
    $n++
  }
  exit 0
}
if ($mode -ne 'a') { exit 1 }
# --- the pack ---------------------------------------------------------------
$listPath = ''
if ($last -and $last.StartsWith('@')) { $listPath = $last.Substring(1) }
if (-not $listPath -or -not (Test-Path -LiteralPath $listPath)) { exit 3 }
$names = @([System.IO.File]::ReadAllLines($listPath) | Where-Object { $_ })
if ($variant -eq 'rc2') {
  # A PARTIAL archive, then a fatal code: the archive exists on disk, so the
  # pre-existing path quarantines it.
  [System.IO.File]::WriteAllText($target, 'partial-archive')
  [Console]::Error.WriteLine('ERROR: Can not open output file')
  exit 2
}
$skip = $null
if ($variant -eq 'vanish' -or $variant -eq 'locked') { $skip = $names[$names.Count - 1] }
$entries = @()
foreach ($n in $names) {
  if ($n -eq $skip) { continue }
  $p = Join-Path $here $n
  $size = 0L
  if (Test-Path -LiteralPath $p) { $size = [long](Get-Item -LiteralPath $p).Length }
  if ($variant -eq 'sizediff' -and $n -eq $names[0]) { $size = $size + 1 }
  $entries += ("{0}`t{1}" -f $n, $size)
}
[System.IO.File]::WriteAllLines("$target.idx", $entries, (New-Object System.Text.UTF8Encoding($false)))
[System.IO.File]::WriteAllText($target, 'fake-archive')
if ($variant -eq 'vanish') {
  # The file is gone from the disk BEFORE 7z would have packed it.
  Remove-Item -LiteralPath (Join-Path $here $skip) -Force -ErrorAction SilentlyContinue
}
if ($variant -eq 'vanish' -or $variant -eq 'locked' -or $variant -eq 'sizediff' -or $variant -eq 'rc1-testfail') {
  [Console]::Error.WriteLine('WARNING: The system cannot find the file specified.')
  exit 1
}
exit 0
'@
    [System.IO.File]::WriteAllText($script:Fake7zPs1, $fakePs1, (New-Object System.Text.UTF8Encoding($false)))

    function Invoke-Compaction {
        param(
            [string]$CapDir, [string]$ArchDir, [string]$GdDir,
            [string]$SevenZip, [string]$Variant = 'ok', [int]$KeepDays = 3
        )
        $shell = (Get-Process -Id $PID).Path
        $args_ = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $script:CompactionScript,
                   '-CaptureDir', $CapDir, '-ArchiveDir', $ArchDir,
                   '-SevenZip', $SevenZip, '-ProgressHeartbeatSec', 0,
                   '-MachineTag', 'testtag', '-GDriveDir', $GdDir,
                   '-KeepDays', $KeepDays, '-KeepLocalDays', '-1')
        # Hermetic (the pattern of compress-captures-slot.Tests.ps1): without a
        # cleared root, a seat where CLAUDISH_GDRIVE_ROOT is set would resolve
        # the off-site store to the REAL one and the test would deposit there.
        $savedRoot = $env:CLAUDISH_GDRIVE_ROOT
        $savedVariant = $env:FAKE7Z_VARIANT
        $env:CLAUDISH_GDRIVE_ROOT = $null
        $env:FAKE7Z_VARIANT = $Variant
        try {
            $out = & $shell @args_ 2>&1 | ForEach-Object { "$_" }
            return @{ Code = $LASTEXITCODE; Text = ($out -join "`n") }
        }
        finally {
            $env:CLAUDISH_GDRIVE_ROOT = $savedRoot
            $env:FAKE7Z_VARIANT = $savedVariant
        }
    }

    function New-CaptureFixture {
        param([string]$Dir, [string]$Ts, [string]$Tag = 'a', [string]$Body = '{"stub":true}')
        # The tag keeps the names apart: two fixtures of the same ts would be
        # the SAME file, and the pack would hold one entry, not two.
        $fn = "req-1-1-$Ts-$Tag.json"
        $p = Join-Path $Dir $fn
        [System.IO.File]::WriteAllText($p, $Body, (New-Object System.Text.UTF8Encoding($false)))
        return $p
    }
}
AfterAll {
    if ($script:FakeDir) { Remove-Item -Recurse -Force $script:FakeDir -ErrorAction SilentlyContinue }
}

Describe 'compress-captures: a 7-Zip warning code (#1987)' {
    BeforeEach {
        $tmp = New-Item -ItemType Directory -Path (Join-Path ([System.IO.Path]::GetTempPath()) ("cc-warn-run-" + [guid]::NewGuid().ToString('N')))
        $script:Cap = Join-Path $tmp 'captures'; $script:Arch = Join-Path $tmp 'arch'; $script:Gd = Join-Path $tmp 'gdrive'
        New-Item -ItemType Directory -Force -Path $script:Cap, $script:Arch, $script:Gd | Out-Null
        # A day the NIGHTLY path packs: older than the cutoff (today - KeepDays
        # + 1). Three days back with -KeepDays 3 puts it strictly before.
        $script:Day = (Get-Date).ToUniversalTime().Date.AddDays(-3).ToString('yyyy-MM-dd')
        $script:Ts = "$($script:Day)T18-40-00-000Z"
        $script:Log = Join-Path $script:Cap 'compaction.log'
    }
    AfterEach {
        Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue
    }

    It 'keeps the rc=0 path exactly as it was (the control)' {
        $a = New-CaptureFixture -Dir $script:Cap -Ts $script:Ts
        $b = New-CaptureFixture -Dir $script:Cap -Ts $script:Ts -Tag 'b' -Body '{"other":true}'

        $r = Invoke-Compaction -CapDir $script:Cap -ArchDir $script:Arch -GdDir $script:Gd -SevenZip $script:Fake7zCmd -Variant 'ok'
        $r.Code | Should -Be 0 -Because 'a healthy night ends with no error'

        @(Get-ChildItem -LiteralPath $script:Arch -Filter "captures-$($script:Day)*.7z" -File).Count | Should -Be 1
        @(Get-ChildItem -LiteralPath $script:Arch -Filter '*.partial-*' -File).Count | Should -Be 0
        # The loose originals are reclaimed (the pre-existing behaviour).
        (Test-Path -LiteralPath $a) | Should -BeFalse
        (Test-Path -LiteralPath $b) | Should -BeFalse
        # No decision line at all: rc=0 is not a warning, it is a pack.
        $log = [System.IO.File]::ReadAllText($script:Log)
        $log | Should -Not -Match 'ACCEPT '
        $log | Should -Not -Match 'REFUSE '
        $log | Should -Not -Match 'warning line\(s\) from 7z'
    }

    It 'ACCEPTS a warning when the file vanished from the disk, and names it' {
        $a = New-CaptureFixture -Dir $script:Cap -Ts $script:Ts
        $b = New-CaptureFixture -Dir $script:Cap -Ts $script:Ts -Tag 'b' -Body '{"other":true}'
        $vanishedName = Split-Path $b -Leaf

        $r = Invoke-Compaction -CapDir $script:Cap -ArchDir $script:Arch -GdDir $script:Gd -SevenZip $script:Fake7zCmd -Variant 'vanish'
        $r.Code | Should -Be 0 -Because 'the accepted archive is not an error: the night ends with no error'

        # The archive is KEPT under its canonical name: nothing is quarantined.
        @(Get-ChildItem -LiteralPath $script:Arch -Filter "captures-$($script:Day)*.7z" -File).Count | Should -Be 1
        @(Get-ChildItem -LiteralPath $script:Arch -Filter '*.partial-*' -File).Count | Should -Be 0
        # It went off-site: the accepted path goes on to upload.
        @(Get-ChildItem -LiteralPath $script:Gd -Filter "captures-$($script:Day)*.7z" -File).Count | Should -Be 1
        # The warning is in compaction.log - the reason the night of 24/12 lost.
        $log = [System.IO.File]::ReadAllText($script:Log)
        $log | Should -Match 'warning line\(s\) from 7z'
        $log | Should -Match 'The system cannot find the file specified'
        $log | Should -Match 'ACCEPT '
        # The vanished name is named, and the file that IS in the archive is
        # reclaimed.
        $log | Should -Match ([regex]::Escape($vanishedName))
        (Test-Path -LiteralPath $a) | Should -BeFalse
    }

    It 'REFUSES a warning when a file still on disk is NOT in the archive (locked)' {
        $a = New-CaptureFixture -Dir $script:Cap -Ts $script:Ts
        $b = New-CaptureFixture -Dir $script:Cap -Ts $script:Ts -Tag 'b' -Body '{"other":true}'
        $lockedName = Split-Path $b -Leaf

        $r = Invoke-Compaction -CapDir $script:Cap -ArchDir $script:Arch -GdDir $script:Gd -SevenZip $script:Fake7zCmd -Variant 'locked'
        $r.Code | Should -BeGreaterThan 0 -Because 'a refused archive is counted as an error, as before'

        # Quarantined, exactly as before: the canonical name is gone and a
        # partial carries the archive.
        @(Get-ChildItem -LiteralPath $script:Arch -Filter "captures-$($script:Day)*.7z" -File).Count | Should -Be 0
        @(Get-ChildItem -LiteralPath $script:Arch -Filter '*.partial-*' -File).Count | Should -Be 1
        # The loose files are KEPT: nothing is deleted for a refused archive.
        (Test-Path -LiteralPath $a) | Should -BeTrue
        (Test-Path -LiteralPath $b) | Should -BeTrue
        $log = [System.IO.File]::ReadAllText($script:Log)
        $log | Should -Match 'REFUSE '
        # The FAULT is named as a MISSING file (the guard the presence
        # comparison holds): removing that comparison would report it as a
        # size difference instead, and this line would go red.
        $log | Should -Match '1 missing, 0 held at another size'
        $log | Should -Match ([regex]::Escape($lockedName))
    }

    It 'REFUSES a warning when the archive holds the same name at ANOTHER size' {
        $a = New-CaptureFixture -Dir $script:Cap -Ts $script:Ts
        $b = New-CaptureFixture -Dir $script:Cap -Ts $script:Ts -Tag 'b' -Body '{"other":true}'

        $r = Invoke-Compaction -CapDir $script:Cap -ArchDir $script:Arch -GdDir $script:Gd -SevenZip $script:Fake7zCmd -Variant 'sizediff'
        $r.Code | Should -BeGreaterThan 0 -Because 'a refused archive is counted as an error, as before'

        @(Get-ChildItem -LiteralPath $script:Arch -Filter "captures-$($script:Day)*.7z" -File).Count | Should -Be 0
        @(Get-ChildItem -LiteralPath $script:Arch -Filter '*.partial-*' -File).Count | Should -Be 1
        (Test-Path -LiteralPath $a) | Should -BeTrue
        (Test-Path -LiteralPath $b) | Should -BeTrue
        $log = [System.IO.File]::ReadAllText($script:Log)
        $log | Should -Match 'REFUSE '
        # The size comparison is the guard here: removing it would ACCEPT the
        # archive, and these two lines would go red.
        $log | Should -Match '0 missing, 1 held at another size'
        $log | Should -Match ([regex]::Escape((Split-Path $a -Leaf)))
    }

    It 'reads every entry of a SOLID archive listing (the compressed column is blank after the first)' {
        # #1987 (25/12): 7-Zip charges a solid block to its FIRST file, so
        # the "Compressed" column of the listing is EMPTY from the second
        # entry on. A parser that requires that column reads ONE entry out of
        # five (measured with the real 7-Zip) and the day goes to quarantine.
        # The fake writes the solid shape: the second entry carries NO packed
        # size at all.
        $a = New-CaptureFixture -Dir $script:Cap -Ts $script:Ts -Tag 'a'
        $b = New-CaptureFixture -Dir $script:Cap -Ts $script:Ts -Tag 'b' -Body '{"other":true}'
        $c = New-CaptureFixture -Dir $script:Cap -Ts $script:Ts -Tag 'c' -Body '{"third":true}'

        $r = Invoke-Compaction -CapDir $script:Cap -ArchDir $script:Arch -GdDir $script:Gd -SevenZip $script:Fake7zCmd -Variant 'vanish'
        $r.Code | Should -Be 0 -Because 'the archive holds every file still on disk'

        # BOTH entries were read: the archive holds three files, one of them
        # vanished from the disk before the pack, so the listing carries two.
        $log = [System.IO.File]::ReadAllText($script:Log)
        $log | Should -Match 'LISTING .*: 2 entr'
        $log | Should -Match 'ACCEPT '
        # And only the files the archive holds are reclaimed: the vanished one
        # is gone already, the other two are deleted.
        (Test-Path -LiteralPath $a) | Should -BeFalse
        (Test-Path -LiteralPath $b) | Should -BeFalse
        $log | Should -Match '2 of 3 loose file\(s\) are held by the archive at the same size'
    }

    It 'REFUSES a warning when 7z t fails (an unverified archive is never accepted)' {
        # The verification is part of the acceptance: 7-Zip wrote the archive
        # and `7z t` says it does not hold. Nothing is decided on the
        # evidence rule - the archive is quarantined and the loose files are
        # KEPT. A reader that accepts it deletes the only copy of a capture.
        $a = New-CaptureFixture -Dir $script:Cap -Ts $script:Ts
        $b = New-CaptureFixture -Dir $script:Cap -Ts $script:Ts -Tag 'b' -Body '{"other":true}'

        $r = Invoke-Compaction -CapDir $script:Cap -ArchDir $script:Arch -GdDir $script:Gd -SevenZip $script:Fake7zCmd -Variant 'rc1-testfail'
        $r.Code | Should -BeGreaterThan 0 -Because 'an unverified archive is an error'

        @(Get-ChildItem -LiteralPath $script:Arch -Filter "captures-$($script:Day)*.7z" -File).Count | Should -Be 0
        @(Get-ChildItem -LiteralPath $script:Arch -Filter '*.partial-*' -File).Count | Should -Be 1
        (Test-Path -LiteralPath $a) | Should -BeTrue
        (Test-Path -LiteralPath $b) | Should -BeTrue
        $log = [System.IO.File]::ReadAllText($script:Log)
        $log | Should -Match 'KEEPING loose files'
        # The warning is still in the journal (the night of 24/12 lost the
        # message), but nothing is accepted and nothing is decided on the
        # evidence rule.
        $log | Should -Match 'warning line\(s\) from 7z'
        $log | Should -Not -Match 'ACCEPT '
        $log | Should -Not -Match 'REFUSE '
    }

    It 'REFUSES a healthy pack when 7z t fails (the verification is part of the acceptance)' {
        # The same, on the rc=0 path: a pack 7-Zip called successful, an
        # archive `7z t` does not confirm. The loose files stay on disk.
        $a = New-CaptureFixture -Dir $script:Cap -Ts $script:Ts

        $r = Invoke-Compaction -CapDir $script:Cap -ArchDir $script:Arch -GdDir $script:Gd -SevenZip $script:Fake7zCmd -Variant 'rc0-testfail'
        $r.Code | Should -BeGreaterThan 0 -Because 'an unverified archive is an error'

        @(Get-ChildItem -LiteralPath $script:Arch -Filter "captures-$($script:Day)*.7z" -File).Count | Should -Be 0
        @(Get-ChildItem -LiteralPath $script:Arch -Filter '*.partial-*' -File).Count | Should -Be 1
        (Test-Path -LiteralPath $a) | Should -BeTrue
        $log = [System.IO.File]::ReadAllText($script:Log)
        $log | Should -Match 'KEEPING loose files'
        $log | Should -Not -Match 'ACCEPT '
    }

    It 'REFUSES rc=2 exactly as before (the fatal code is unchanged)' {
        $a = New-CaptureFixture -Dir $script:Cap -Ts $script:Ts

        $r = Invoke-Compaction -CapDir $script:Cap -ArchDir $script:Arch -GdDir $script:Gd -SevenZip $script:Fake7zCmd -Variant 'rc2'
        $r.Code | Should -BeGreaterThan 0 -Because 'a fatal code is counted as an error, as before'

        @(Get-ChildItem -LiteralPath $script:Arch -Filter "captures-$($script:Day)*.7z" -File).Count | Should -Be 0
        @(Get-ChildItem -LiteralPath $script:Arch -Filter '*.partial-*' -File).Count | Should -Be 1
        (Test-Path -LiteralPath $a) | Should -BeTrue
        $log = [System.IO.File]::ReadAllText($script:Log)
        $log | Should -Match 'KEEPING loose files'
        # A fatal code is never decided on evidence: no ACCEPT, no REFUSE.
        # The REFUSE is the evidence rule's own wording - a reader that lets
        # rc>=2 through it would decide a fatal pack on the listing, and the
        # loose files of that day would be reclaimed on the strength of it.
        $log | Should -Not -Match 'ACCEPT '
        $log | Should -Not -Match 'REFUSE '
    }
}
