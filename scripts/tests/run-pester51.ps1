# Hermetic Pester runner for the 5.1 lane (#959).
#
# `bun run test:scripts:win51` spawns powershell.exe through Bun Shell, which
# passes the parent's PSModulePath through VERBATIM (measured 10/11: the
# bun-spawned child's path is byte-identical to the pwsh 7 parent's). A pwsh 7
# parent therefore hands the 5.1 child Documents\PowerShell\Modules - the pwsh-7
# user module dir - and the child auto-loads Pester 6.1.0 from there while its
# own Documents\WindowsPowerShell\Modules (Pester 6.2.0) never enters the path.
# The skewed harness dropped built-in cmdlets mid-suite (Get-FileHash at
# Add-OffsiteEvidence) and reddened 14 tests, byte-identical on origin/main.
#
# A direct powershell.exe invocation rebuilds its own module path and is immune;
# only the bun-spawned lane needs this reset. The reset must NOT be inlined in
# package.json: Bun Shell expands $-vars inside the double-quoted -Command
# before powershell.exe parses it (measured: `$m` arrived as the empty string).
#
# The 5.1 user module dir is derived from the MyDocuments known folder - it is
# in NO registry scope on this fleet (Machine holds the two system dirs, User is
# unset), so a registry-only recompute would drop it and fall back to the
# machine-wide Pester 3.4.0.
param(
    [string]$Path = './scripts/tests',
    # CI-only (#1096): tags to EXCLUDE from the run. Seats call this runner with no
    # value and run everything; the hosted Pester workflow passes 'HostBound' so the
    # host-divergent tests are skipped there while staying green-required on seats.
    [string[]]$ExcludeTagFilter = @()
)
# NO `$ErrorActionPreference = 'Stop'` here: it would outlive this file and
# leak into Invoke-Pester's test session, where every child-process stderr
# write becomes a terminating RemoteException (measured: 9 reds that the old
# inline form, which ran under the default 'Continue', never showed).

$m = [Environment]::GetEnvironmentVariable('PSModulePath', 'Machine')
$u = [Environment]::GetEnvironmentVariable('PSModulePath', 'User')
$d = [Environment]::GetFolderPath('MyDocuments')
if ($d) { $d = Join-Path $d 'WindowsPowerShell\Modules' }
# ORDER is load-bearing: module resolution walks PSModulePath entries in order
# and the FIRST dir holding the module wins - machine-first would resolve the
# machine-wide Pester 3.4.0 over the user's 6.2.0 (measured). 5.1's own native
# construction puts the user dir first; mirror it.
$env:PSModulePath = (@($u, $d, $m) | Where-Object { $_ }) -join ';'

# #1166: the seat-env reset, same contract as run-pester.ps1 (the 7.x wrapper)
# — a script under test resolves its off-site dir from CLAUDISH_GDRIVE_ROOT
# when -GDriveDir is not passed (measured by ai-01, c.7083536044); per-suite
# isolation covers only the suites that remembered it. Restore in finally:
# this file is dot-called by the CI leg, a leak would outlive the run.
# #1337: CLAUDISH_LANE_SERIES_STORE arms compress-captures' lane-series
# ingestion -- on the hub seat a suite would write sandbox days into the REAL
# store.
$seatEnv = @('CLAUDISH_GDRIVE_ROOT', 'CLAUDISH_SESSION_WATCH_EXEMPT_PATTERN', 'CLAUDISH_LANE_SERIES_STORE')
$backup = @{}
foreach ($n in $seatEnv) {
    $backup[$n] = [Environment]::GetEnvironmentVariable($n)
    Remove-Item "Env:$n" -ErrorAction SilentlyContinue
}
try {
    if ($ExcludeTagFilter -and $ExcludeTagFilter.Count) {
        Invoke-Pester $Path -Output Detailed -CI -ExcludeTagFilter $ExcludeTagFilter
    } else {
        Invoke-Pester $Path -Output Detailed -CI
    }
}
finally {
    foreach ($n in $seatEnv) {
        if ($null -ne $backup[$n]) { Set-Item "Env:$n" $backup[$n] }
        else { Remove-Item "Env:$n" -ErrorAction SilentlyContinue }
    }
}
