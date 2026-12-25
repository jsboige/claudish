# One source of truth for the CI suite partition (#1675).
#
# The `pester-scripts` matrix names a LEG (`suite: [drain, drain-wait,
# drain-lag, rest-1, rest-2]`); the files each leg runs live here, not in the
# workflow, so that two readers share them:
#   - scripts/tests/ci-pester.ps1 resolves -Suite through this table and runs
#     exactly those files (one hermetic runner invocation per file);
#   - scripts/tests/suite-partition.Tests.ps1 PROVES the partition: every
#     *.Tests.ps1 in this directory appears in exactly one leg and every name
#     listed exists. A new test file turns that guard red until it is placed
#     here - the next drift is a red guard, not a cancelled leg.
# The directory walk is shared too (Get-ClaudishPesterTestFiles, below): the
# runner and the guard list the same files, subdirectories included.
#
# The balance is measured, not alphabetical. Walls come from run 48968423536
# (12/12 11:24Z, green: pwsh 1652.0 s / win51 1626.5 s across the 43 files
# that were `rest` then). Files are spread longest-first on max(pwsh, win51),
# so both rest legs land near 835 s - about 46 % of the 30-minute job cap,
# under the 1080 s (60 %) line of #1675 with ~30 % headroom for drift.
#
# The drain legs are one-file legs by design:
#   - `drain-lag` (#1627): the #1617 lag-gate Describe lives in its own file,
#     which inside the drain file took both `drain` legs of run 48430998872
#     to the cap (10/12);
#   - `drain` and `drain-wait` (#1689): the drain file was one leg at 26 min
#     51 s (pwsh) and 26 min 57 s (Windows PowerShell 5.1) of the 30-minute
#     cap on main 594fca95 (run 49054573053, 13/12 02:06Z), about 90 % - a
#     cancelled leg away from a drain change with no Pester verdict. It is
#     now two files cut on a Describe boundary: `drain` is the gesture (the
#     -Recreate guards, the compose target, the cascade and image guards,
#     the #368 tick, the admission freeze), `drain-wait` the wait and its
#     readers (the journal reader, -Detach, the wall clock, the /health
#     readers, -RequireZero). The header of claudish-drain.Tests.ps1 says
#     which Describe is where; the walls of the first runs are cited in the
#     PR of #1689. The line to hold is 75 % of the cap, 22 min 30 s, for
#     every drain leg.
#
# First walls after the split (13/12, seat po-2027: the five legs through
# ci-pester.ps1 as the step runs them, both lanes at once on one machine - a
# seat figure, not a CI one; the CI walls are in the PR of #1689):
#
#   drain        1002 s / 1004 s    78 tests
#   drain-wait    846 s /  831 s   114 tests
#   drain-lag     486 s /  498 s    21 tests
#
# (pwsh 7 / Windows PowerShell 5.1, all green.)
#
# Placement rule: a new *.Tests.ps1 goes into exactly one rest leg, measured
# (a real CI run for the wall; `ci-pester.ps1 -ListOnly` only proves the
# wiring). A file could move from one leg to the other on wall drift; the
# guard stays green either way, the 60 % line is what the balance protects.
#
# Pure ASCII on purpose (no BOM needed, see encoding-bom.Tests.ps1).
function Get-ClaudishPesterSuites {
    return [ordered]@{
        'drain'  = @(
            'claudish-drain.Tests.ps1'
        )
        'drain-wait' = @(
            'claudish-drain-wait.Tests.ps1'
        )
        'drain-lag' = @(
            'claudish-drain-failover-lag.Tests.ps1'
        )
        'rest-1' = @(
            'autoheal-guard.Tests.ps1',
            'claudish-capture-archive.Tests.ps1',
            'claudish-docker-events.Tests.ps1',
            'claudish-engine.Tests.ps1',
            'claudish-eventloop-sampler.Tests.ps1',
            'claudish-failover-events.Tests.ps1',
            'claudish-mode-watch.Tests.ps1',
            'claudish-model-version-watch.Tests.ps1',
            'claudish-sidecar-host-watchdog.Tests.ps1',
            'claudish-watchdog-container-relaunch.Tests.ps1',
            'claudish-watchdog-gap.Tests.ps1',
            'claudish-watchdog-probe-verdicts.Tests.ps1',
            'claudish-watchdog-proactive-pause.Tests.ps1',
            'claudish-watchdog-relaunch.Tests.ps1',
            'claudish-watchdog-timeout-returns.Tests.ps1',
            'compress-captures-exit.Tests.ps1',
            'compress-captures-slot.Tests.ps1',
            # #1987: the 7-Zip WARNING path of the compaction (rc=1), run
            # end to end against a fake 7z. Measured on this seat, with the
            # three pins of 25/12: 28.2 s (pwsh 7) / 27.0 s (Windows
            # PowerShell 5.1) - the CI wall of this leg is to be read from
            # the run that follows.
            'compress-captures-warning.Tests.ps1',
            'fleet-matrix.Tests.ps1',
            'hidden-task-launcher-exitcode.Tests.ps1',
            'hidden-task-launcher-policy.Tests.ps1',
            'install-sidecar-eap.Tests.ps1',
            'seat-readiness-audit.Tests.ps1',
            'sidecar-vintage.Tests.ps1',
            'suite-partition.Tests.ps1',
            'task-recipe-noprofile.Tests.ps1',
            'wsl-loopback-mirror.Tests.ps1'
        )
        'rest-2' = @(
            'capture-preset-bench.Tests.ps1',
            'claudish-archive-readers.Tests.ps1',
            'claudish-engine-watchdog-decisions.Tests.ps1',
            'claudish-key-alignment.Tests.ps1',
            'claudish-reconcile-register.Tests.ps1',
            'claudish-split-brain-scan.Tests.ps1',
            'claudish-watchdog-fatal-streak.Tests.ps1',
            'claudish-watchdog-relay-seat.Tests.ps1',
            'claudish-watchdog-wedge.Tests.ps1',
            'compress-captures-priority.Tests.ps1',
            'encoding-bom.Tests.ps1',
            'hidden-task-launcher.Tests.ps1',
            'iis-pool-recycle-guard.Tests.ps1',
            'iis49-retention.Tests.ps1',
            'proactive-journal.Tests.ps1',
            'register-lane-board-task.Tests.ps1',
            'relay-autostart.Tests.ps1',
            'runner-hermetic.Tests.ps1',
            'session-watch.Tests.ps1',
            'test-powershell-noprofile.Tests.ps1',
            'traffic-anthropic.Tests.ps1',
            'traffic-live-session-loop.Tests.ps1',
            'watchdog-sidecar-native.Tests.ps1',
            # #1918: the readers of the Windows-only test manifest. In-memory
            # fixtures and $TestDrive only, no bun/pytest/network, so it costs
            # seconds and runs on both interpreters like any other rest file.
            'windows-only-manifest.Tests.ps1'
        )
    }
}

function Get-ClaudishPesterSuiteNames {
    return @((Get-ClaudishPesterSuites).Keys)
}

# $null for an unknown suite, so a caller can refuse loudly instead of
# running an empty selection.
function Get-ClaudishPesterSuiteFiles {
    param([string]$Suite)
    $t = Get-ClaudishPesterSuites
    if (-not $t.Contains($Suite)) { return $null }
    return @($t[$Suite])
}

# Every suite file under a tests directory: recursive, files only, sorted by
# name (the full path breaks a tie). ONE walk for the runner (ci-pester.ps1)
# and the guard (suite-partition.Tests.ps1). Until #1689 the guard listed
# the top directory alone while the runner walked the subdirectories, so a
# *.Tests.ps1 nested one level down was run on CI and invisible to the
# guard that is meant to place it.
function Get-ClaudishPesterTestFiles {
    param([Parameter(Mandatory = $true)][string]$TestsDir)
    return @(Get-ChildItem -Path $TestsDir -Recurse -Filter *.Tests.ps1 -File |
        Sort-Object Name, FullName)
}
