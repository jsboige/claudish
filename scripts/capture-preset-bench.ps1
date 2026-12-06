#requires -Version 5.1
<#
.SYNOPSIS
  Measures the pack presets of compress-captures.ps1 on ONE set of capture files.

.DESCRIPTION
  Runs the `7z a` the nightly compaction runs - a raw Process whose working
  directory is the input directory, bare names in an @listfile, -bso0 -bsp0 -
  once per preset, and appends one CSV row per run: wall time, process CPU,
  peak memory, raw MB, archive MB, MB/s.

  The switches are NOT a second copy. `day` and `small` are read from
  Get-CapturePackPreset (lib\claudish-engine.psm1), so what is measured is
  what the nightly ships.

  Why it exists (#1403): a preset is chosen by measurement on real captures,
  and a seat's own corpus is the only place its late sets exist. A capture
  body never leaves the seat: the archive the bench writes is a temporary file
  beside the CSV, deleted after every run.

  Reading the columns:
    wall_s, cpu_s      stopwatch and the process's own processor time
    peak_private_mb    MAX of the private-bytes samples (one every 50 ms)
    peak_paged_mb      MAX of the OS peak-paged-memory samples
    raw_mb             the listed files, as they sit in InputDir
    archive_mb         the archive's size - with -BaseArchive, its GROWTH
    mb_per_s           raw_mb / wall_s

  Two traps measured 05/12 (po-2026), both closed here:
    - a .NET Process caches its property values: a sampler that does not call
      Refresh() before every read reports the first sample forever;
    - a run is bounded: past -TimeoutSec the process is killed and its row
      says timeout=True. The bench never waits for a wedged pack.

  Exit code: 0 when every row is rc=0 and no run timed out, 1 otherwise, 2
  when no 7z resolves.

.PARAMETER InputDir
  Directory holding the files (7z resolves the bare names there).

.PARAMETER ListFile
  The @listfile: bare file names, one per line, no BOM.

.PARAMETER OutCsv
  The CSV rows are appended to. The header is written when the file is new.

.PARAMETER Presets
  The presets to run, in order. Default: both, day first.

.PARAMETER Runs
  Runs per preset.

.PARAMETER TimeoutSec
  Per run. Default 4 h: a 33 GB day packs in about 2 h on the hub.

.PARAMETER SevenZip
  Path to 7z. Empty (the default) = the built-in candidate list (#214).

.PARAMETER BaseArchive
  A COPY of this archive is the run's starting archive, which measures an
  APPEND. The base itself is never touched.

.EXAMPLE
  .\capture-preset-bench.ps1 -InputDir D:\claudish-captures -ListFile .\late.lst -OutCsv .\late.csv
  Both presets on one set of loose captures.
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)][string]$InputDir,
  [Parameter(Mandatory = $true)][string]$ListFile,
  [Parameter(Mandatory = $true)][string]$OutCsv,
  [ValidateSet('day', 'small')][string[]]$Presets = @('day', 'small'),
  [ValidateRange(1, 20)][int]$Runs = 1,
  [ValidateRange(1, 43200)][int]$TimeoutSec = 14400,
  [string]$SevenZip = '',
  [string]$BaseArchive = ''
)

$ErrorActionPreference = 'Stop'
Import-Module (Join-Path $PSScriptRoot 'lib\claudish-engine.psm1') -Force -DisableNameChecking

# A decimal comma (fr-FR seat) would split one CSV column into two: every
# number is written in the invariant culture, whatever the host's.
$inv       = [System.Globalization.CultureInfo]::InvariantCulture
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
$header    = 'list,preset,switches,run,rc,timeout,wall_s,cpu_s,peak_private_mb,peak_paged_mb,raw_mb,archive_mb,mb_per_s,base_archive_mb'

function ConvertTo-CsvField([string]$Text) {
  if ($Text -match '[",\r\n]') { return '"' + ($Text -replace '"', '""') + '"' }
  return $Text
}

# One `7z a`. Answers the measurements; never throws once 7z has started.
function Invoke-PresetPack {
  param([string[]]$Switches, [string]$Archive, [string]$ListPath)
  $argv    = @('a', '-t7z') + $Switches + @('-bso0', '-bsp0', $Archive, "@$ListPath")
  $quoted  = $argv | ForEach-Object { if ($_ -match '\s') { '"{0}"' -f $_ } else { $_ } }
  $argString = $quoted -join ' '
  # A .cmd/.bat 7z (a stub, a test fake) goes through cmd.exe: PS 5.1 does not
  # start a bare .cmd from CreateProcess (same route as the nightly).
  $exe = $SevenZip
  if ($SevenZip -match '\.(cmd|bat)$') {
    $exe = $env:ComSpec
    if ($SevenZip -match '\s') { $SevenZip = '"{0}"' -f $SevenZip }
    $argString = '/c {0} {1}' -f $SevenZip, $argString
  }
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName         = $exe
  $psi.Arguments        = $argString
  $psi.WorkingDirectory = $InputDir
  $psi.UseShellExecute  = $false
  $psi.CreateNoWindow   = $true
  $peakPrivate = 0L; $peakPaged = 0L; $timedOut = $false
  $p  = [System.Diagnostics.Process]::Start($psi)
  $sw = [Diagnostics.Stopwatch]::StartNew()
  while (-not $p.HasExited) {
    Start-Sleep -Milliseconds 50
    try {
      $p.Refresh()
      if ($p.PrivateMemorySize64 -gt $peakPrivate) { $peakPrivate = $p.PrivateMemorySize64 }
      if ($p.PeakPagedMemorySize64 -gt $peakPaged) { $peakPaged = $p.PeakPagedMemorySize64 }
    } catch {}
    if ($sw.Elapsed.TotalSeconds -ge $TimeoutSec) { $timedOut = $true; $p.Kill(); break }
  }
  $p.WaitForExit()
  $wall = $sw.Elapsed.TotalSeconds
  $cpu = 0.0
  try { $cpu = $p.TotalProcessorTime.TotalSeconds } catch {}
  return [pscustomobject]@{
    Rc = $p.ExitCode; TimedOut = $timedOut; WallSec = $wall; CpuSec = $cpu
    PeakPrivateBytes = $peakPrivate; PeakPagedBytes = $peakPaged
  }
}

foreach ($required in @($InputDir, $ListFile)) {
  if (-not (Test-Path -LiteralPath $required -PathType Any)) { Write-Warning "not found: $required"; exit 2 }
}
$sevenZipResolved = Resolve-SevenZipPath -Explicit $SevenZip -Candidates (Get-SevenZipCandidates)
if (-not $sevenZipResolved.Path) { Write-Warning ("7z not found - tried: {0}" -f ($sevenZipResolved.Tried -join '; ')); exit 2 }
$SevenZip = $sevenZipResolved.Path

$names = @([System.IO.File]::ReadAllLines($ListFile) | Where-Object { $_ })
$rawBytes = 0L
foreach ($n in $names) {
  $item = Get-Item -LiteralPath (Join-Path $InputDir $n) -ErrorAction SilentlyContinue
  if ($item) { $rawBytes += $item.Length }
}
$baseBytes = 0L
if ($BaseArchive) {
  if (-not (Test-Path -LiteralPath $BaseArchive -PathType Leaf)) { Write-Warning "not found: $BaseArchive"; exit 2 }
  $baseBytes = (Get-Item -LiteralPath $BaseArchive).Length
}
if (-not (Test-Path -LiteralPath $OutCsv)) { [System.IO.File]::WriteAllText($OutCsv, $header + "`r`n", $utf8NoBom) }

# The temporary archive lives beside the CSV: never beside the captures, where
# a reader of the archive directory would take it for a day's.
$outDir = Split-Path -Parent $OutCsv
if (-not $outDir) { $outDir = (Get-Location).ProviderPath }
$workDir = Join-Path $outDir 'capture-preset-bench-work'
New-Item -ItemType Directory -Force -Path $workDir | Out-Null
$listField = ConvertTo-CsvField (Split-Path -Leaf $ListFile)
$failed = 0
foreach ($preset in $Presets) {
  # The shipped switches, read from the module: 'small' is what a set under any
  # positive ceiling gets, 'day' what a set under a ceiling of 0 gets.
  $switches = @((Get-CapturePackPreset -RawBytes 1 -SmallSetMaxMB $(if ($preset -eq 'small') { 1 } else { 0 })).Switches)
  for ($run = 1; $run -le $Runs; $run++) {
    $archive = Join-Path $workDir ("bench-{0}-{1}.7z" -f $preset, $run)
    try {
      if (Test-Path -LiteralPath $archive) { Remove-Item -LiteralPath $archive -Force }
      if ($BaseArchive) { Copy-Item -LiteralPath $BaseArchive -Destination $archive }
      $m = Invoke-PresetPack -Switches $switches -Archive $archive -ListPath $ListFile
      $archBytes = 0L
      if (Test-Path -LiteralPath $archive) { $archBytes = (Get-Item -LiteralPath $archive).Length - $baseBytes }
    } finally {
      if (Test-Path -LiteralPath $archive) { Remove-Item -LiteralPath $archive -Force }
    }
    $rawMb = $rawBytes / 1MB
    $line = [string]::Format($inv, '{0},{1},{2},{3},{4},{5},{6:0.0},{7:0.0},{8:0},{9:0},{10:0.00},{11:0.00},{12:0.000},{13:0.00}', @(
        $listField, $preset, (ConvertTo-CsvField ($switches -join ' ')), $run, $m.Rc, $m.TimedOut,
        $m.WallSec, $m.CpuSec, ($m.PeakPrivateBytes / 1MB), ($m.PeakPagedBytes / 1MB), $rawMb, ($archBytes / 1MB),
        $(if ($m.WallSec -gt 0) { $rawMb / $m.WallSec } else { 0 }), ($baseBytes / 1MB)))
    [System.IO.File]::AppendAllText($OutCsv, $line + "`r`n", $utf8NoBom)
    Write-Output $line
    if ($m.Rc -ne 0 -or $m.TimedOut) { $failed++ }
  }
}
if (-not (Get-ChildItem -LiteralPath $workDir -Force)) { Remove-Item -LiteralPath $workDir }
exit ([int]($failed -gt 0))
