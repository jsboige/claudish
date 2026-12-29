# One source of truth for the CI suite partition on replatform/v15 (#2089).
#
# The `pester-scripts` matrix names a LEG; the files each leg runs live here,
# not in the workflow, so that two readers share them:
#   - scripts/tests/ci-pester.ps1 resolves -Suite through this table and runs
#     exactly those files (one hermetic runner invocation per file);
#   - scripts/tests/suite-partition.Tests.ps1 PROVES the partition: every
#     *.Tests.ps1 in this directory appears in exactly one leg and every name
#     listed exists. A new test file turns that guard red until it is placed
#     here - the next drift is a red guard, not a cancelled leg.
# The directory walk is shared too (Get-ClaudishPesterTestFiles, below): the
# runner and the guard list the same files, subdirectories included.
#
# WHY A LEG AXIS AT ALL: without it each job runs the WHOLE scripts/tests
# directory. The two jobs of this branch were measured at 1620 s and 1641 s
# (run 51758320641, 25/12) and 1640 s and 1650 s (run 51385799956, 23/12) of
# the 1800 s cap - about 90 % of it. A leg that crosses the cap is CANCELLED,
# not failed: it returns no Pester verdict at all (#1320's founding incident:
# cancelled on main on 30/11 at 12:56Z). The legs grow with every new test
# file, and each one eats the 150-180 s that are left.
#
# The balance is MEASURED, not alphabetical - and measured WHERE THE LEG RUNS.
# The walls below are the FILE-DURATION lines of the CI run of this port
# (run 52439018338, 29/12; pwsh 7 / Windows PowerShell 5.1), the runner
# calling one file per invocation:
#
#   claudish-drain.Tests.ps1   960.6 s / 962.4 s   (one file then; #1689 cut it in two)
#   fleet-matrix             137.4 s / 136.6 s
#   watchdog-wedge           132.9 s / 131.0 s
#   watchdog-relaunch        127.2 s / 116.1 s
#   watchdog-fatal-streak     89.3 s /  83.0 s
#   capture-archive           51.5 s /  57.2 s
#   watchdog-gap              50.2 s /  49.1 s
#   windows-only-manifest     30.7 s /  52.0 s
#   the 28 other files       2.3 s .. 22.0 s
#
# A SEAT WALL DOES NOT ALWAYS TRANSFER. The first table of this port was
# balanced on the seat (po-2027) and landed at 555.3 s / 526.5 s against
# 286.9 s / 315.5 s on the runner: claudish-watchdog-wedge takes 33.7 s on the
# seat and about 130 s on CI, and watchdog-relaunch and watchdog-fatal-streak
# rise the same way - on BOTH interpreters of that run.
# The rest files are spread longest-first on max(pwsh, 5.1) of the CI walls,
# which lands the two rest legs at 443.8 s and 446.1 s of CI test time.
#
# Placement rule: a new *.Tests.ps1 goes into exactly one rest leg, measured
# on CI. A file can move from one leg to the other on wall drift; the guard
# stays green either way, the 60 % line (1080 s) is what the balance protects.
#
# The drain legs are ONE-FILE legs, each on its own file (#1689, the port of
# this branch):
#   - `drain` is THE GESTURE (the -Recreate guards, the cascade guards, the
#     #368 tick, the admission freeze). As one file with the wait half it was
#     the heaviest leg of the run above, 960.6 s / 962.4 s against 555.3 s
#     for the next leg, and it grows with every drain change.
#   - `drain-wait` is THE WAIT AND ITS READERS (the journal reader, -Detach,
#     the observe clamp, the /health readers): the other half of that file,
#     cut on a Describe boundary. The cut is main's, so the two branches hold
#     the same two halves; the header of claudish-drain.Tests.ps1 says which
#     Describe is where.
#
# The cut, MEASURED on the CI of this port (run 52454076871, 29/12; pwsh 7 /
# Windows PowerShell 5.1) - the JOB-DURATION of each leg, the runner calling
# one file per invocation, against the 960.6 s / 962.4 s of the single file:
#
#   leg          pwsh       5.1     files   tests
#   drain        692.2 s    695.6 s     1      54
#   drain-wait   273.1 s    267.6 s     1      41
#   rest-1       369.8 s    423.6 s    17     437
#   rest-2       366.1 s    435.1 s    18     655
#
# The heaviest leg of the run is the drain gesture at 695.6 s - 51 % of the
# line to hold, where the single file stood at 71 % of it.
# The line to hold is 75 % of the cap (1350 s) for every drain leg. This
# branch has no `drain-lag` leg: the lag-gate Describe of main (#1617) is
# not ported here.
#
# Pure ASCII on purpose (no BOM needed, see encoding-bom.Tests.ps1).
function Get-ClaudishPesterSuites {
    return [ordered]@{
        'drain' = @(
            'claudish-drain.Tests.ps1'
        )
        'drain-wait' = @(
            'claudish-drain-wait.Tests.ps1'
        )
        'rest-1' = @(
            'fleet-matrix.Tests.ps1',
            'claudish-watchdog-fatal-streak.Tests.ps1',
            'claudish-capture-archive.Tests.ps1',
            'claudish-watchdog-gap.Tests.ps1',
            'watchdog-sidecar-native.Tests.ps1',
            'runner-hermetic.Tests.ps1',
            'iis-pool-recycle-guard.Tests.ps1',
            'claudish-eventloop-sampler.Tests.ps1',
            'sidecar-vintage.Tests.ps1',
            'claudish-docker-events.Tests.ps1',
            'claudish-split-brain-scan.Tests.ps1',
            'claudish-watchdog-probe-verdicts.Tests.ps1',
            'traffic-anthropic.Tests.ps1',
            'claudish-engine-watchdog-decisions.Tests.ps1',
            'claudish-watchdog-container-relaunch.Tests.ps1',
            'claudish-sidecar-host-watchdog.Tests.ps1',
            'claudish-reconcile-register.Tests.ps1'
        )
        'rest-2' = @(
            'claudish-watchdog-wedge.Tests.ps1',
            'claudish-watchdog-relaunch.Tests.ps1',
            'windows-only-manifest.Tests.ps1',
            'claudish-failover-events.Tests.ps1',
            'claudish-engine.Tests.ps1',
            'compress-captures-exit.Tests.ps1',
            'relay-autostart.Tests.ps1',
            'session-watch.Tests.ps1',
            'iis49-retention.Tests.ps1',
            'claudish-model-version-watch.Tests.ps1',
            'compress-captures-slot.Tests.ps1',
            'seat-readiness-audit.Tests.ps1',
            'claudish-mode-watch.Tests.ps1',
            'traffic-live-session-loop.Tests.ps1',
            'install-sidecar-eap.Tests.ps1',
            'claudish-archive-readers.Tests.ps1',
            'encoding-bom.Tests.ps1',
            'suite-partition.Tests.ps1'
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
# and the guard (suite-partition.Tests.ps1).
function Get-ClaudishPesterTestFiles {
    param([Parameter(Mandatory = $true)][string]$TestsDir)
    return @(Get-ChildItem -Path $TestsDir -Recurse -Filter *.Tests.ps1 -File |
        Sort-Object Name, FullName)
}
