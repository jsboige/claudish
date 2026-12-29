# CI loop over the Pester suites, ONE FILE PER INVOCATION (#1320).
#
# Why this exists: the two hermetic runners (run-pester.ps1, run-pester51.ps1)
# take a directory and hand it to one Invoke-Pester, so a job only ever
# learned its total duration, 30 minutes too late. This script calls a runner
# once per *.Tests.ps1 file, times each call, and prints one line per file:
#
#   FILE-DURATION pwsh claudish-drain.Tests.ps1 1031.7s
#
# then a table sorted longest first, and the sum. The next drift is readable
# before it reaches the job timeout.
#
# The runners are NOT modified: their body is pinned by
# runner-hermetic.Tests.ps1, and a file invoked with `&` that ends in
# `exit N` (what Invoke-Pester -CI does on a red) returns here with
# $LASTEXITCODE set, so the loop survives a red file and runs the rest.
#
# One process per file is a stricter isolation than one process for the
# directory: nothing a file leaves in module state can reach the next one.
#
# A file whose name ends in `.Tests.ps1` is a suite; this file does not, on
# purpose, so it is never collected as one.
param(
    # pwsh = run-pester.ps1 under pwsh 7; win51 = run-pester51.ps1 under
    # Windows PowerShell 5.1. The interpreter is named by the CALLER's step
    # (`shell:` is a literal there), this switch only picks the runner.
    [ValidateSet('pwsh', 'win51')]
    [string]$Lane = 'pwsh',
    # One or more file names run by THIS job (suite axis of the matrix).
    [string[]]$Only = @(),
    # File names left to the other job of the matrix.
    [string[]]$Skip = @(),
    # #1675: the matrix axis names a LEG; the files of that leg live in
    # scripts/tests/ci-suites.ps1, one table shared with the partition guard
    # (suite-partition.Tests.ps1). Mutually exclusive with -Only / -Skip.
    [string]$Suite = '',
    # #1675: print what the selection resolves to and stop - proves the
    # matrix wiring on a seat without paying a real run.
    [switch]$ListOnly,
    # Tags excluded on hosted runners (#1096). Forwarded as is.
    [string[]]$ExcludeTagFilter = @(),
    [string]$TestsDir = './scripts/tests'
)

$ErrorActionPreference = 'Continue'

# One number format whatever the runner's culture (a French seat prints `7,9`).
$inv = [System.Globalization.CultureInfo]::InvariantCulture
function Fmt([double]$v) { return $v.ToString('N1', $inv) }

# Under `powershell -File`, a comma list arrives as ONE string ("a,b"): split it.
function Split-Names([string[]]$v) {
    return @($v | ForEach-Object { $_ -split ',' } | ForEach-Object { $_.Trim() } | Where-Object { $_ })
}
$Only = Split-Names $Only
$Skip = Split-Names $Skip
$ExcludeTagFilter = Split-Names $ExcludeTagFilter

# The suite table and the directory walk live in ONE file (#1675, #1689):
# dot-sourced whatever the selection, so -Only / -Skip and -Suite list the
# directory the same way the partition guard does.
$suitesPath = Join-Path $PSScriptRoot 'ci-suites.ps1'
if (-not (Test-Path -LiteralPath $suitesPath)) {
    Write-Host "CI-PESTER: suite table not found: $suitesPath"
    exit 2
}
. $suitesPath

if ($Suite) {
    if ($Only -and $Only.Count) { Write-Host 'CI-PESTER: -Suite and -Only are mutually exclusive'; exit 2 }
    if ($Skip -and $Skip.Count) { Write-Host 'CI-PESTER: -Suite and -Skip are mutually exclusive'; exit 2 }
    $suiteFiles = Get-ClaudishPesterSuiteFiles $Suite
    if ($null -eq $suiteFiles) {
        Write-Host ("CI-PESTER: unknown suite '{0}' (known: {1})" -f $Suite, ((Get-ClaudishPesterSuiteNames) -join ', '))
        exit 2
    }
    $Only = @($suiteFiles)
}

$files = Get-ClaudishPesterTestFiles -TestsDir $TestsDir
if ($Only -and $Only.Count) { $files = $files | Where-Object { $Only -contains $_.Name } }
if ($Skip -and $Skip.Count) { $files = $files | Where-Object { $Skip -notcontains $_.Name } }
if (-not $files) {
    Write-Host 'CI-PESTER: no test file selected - the matrix axis names nothing'
    exit 2
}
if ($ListOnly) {
    Write-Host ("CI-PESTER: -ListOnly lane={0} suite={1} files={2}" -f $Lane, $Suite, $files.Count)
    $files | ForEach-Object { Write-Host ('  ' + $_.Name) }
    exit 0
}

$runner = if ($Lane -eq 'pwsh') { 'run-pester.ps1' } else { 'run-pester51.ps1' }
$runnerPath = Join-Path $TestsDir $runner
if (-not (Test-Path -LiteralPath $runnerPath)) {
    Write-Host "CI-PESTER: runner not found: $runnerPath"
    exit 2
}
$exe = if ($Lane -eq 'pwsh') { 'pwsh' } else { 'powershell' }
$exeArgs = if ($Lane -eq 'pwsh') { @('-NoProfile', '-File') } else { @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File') }

Write-Host "CI-PESTER: lane=$Lane runner=$runner files=$($files.Count) excludeTag=$($ExcludeTagFilter -join ',')"
$rows = @()
$failed = @()
$job = [System.Diagnostics.Stopwatch]::StartNew()
foreach ($f in $files) {
    $sw = [System.Diagnostics.Stopwatch]::StartNew()
    $a = @($exeArgs) + @($runnerPath, '-Path', $f.FullName)
    if ($ExcludeTagFilter -and $ExcludeTagFilter.Count) { $a += @('-ExcludeTagFilter', ($ExcludeTagFilter -join ',')) }
    & $exe @a
    $rc = $LASTEXITCODE
    $sw.Stop()
    $rows += [pscustomobject]@{ File = $f.Name; Seconds = [math]::Round($sw.Elapsed.TotalSeconds, 1); Exit = $rc }
    if ($rc -ne 0) { $failed += $f.Name }
    Write-Host ("FILE-DURATION {0} {1} {2}s exit={3}" -f $Lane, $f.Name, (Fmt $rows[-1].Seconds), $rc)
}
$job.Stop()

# The table, longest file first: what to split or to trim is its first line.
Write-Host ''
Write-Host "FILE-DURATION-TABLE $Lane (wall clock per file, process start included)"
$rows | Sort-Object Seconds -Descending | ForEach-Object {
    Write-Host ("  {0,9}s  exit={1,-3} {2}" -f (Fmt $_.Seconds).PadLeft(9), $_.Exit, $_.File)
}
$sum = ($rows | Measure-Object Seconds -Sum).Sum
Write-Host ("  {0,9}s  sum of files" -f (Fmt $sum).PadLeft(9))
Write-Host ("JOB-DURATION {0} {1}s files={2} failed={3}" -f $Lane, (Fmt $job.Elapsed.TotalSeconds), $rows.Count, $failed.Count)
if ($failed.Count) {
    Write-Host ("CI-PESTER: FAILED files: " + ($failed -join ', '))
    exit 1
}
Write-Host 'CI-PESTER: all files green'
exit 0
