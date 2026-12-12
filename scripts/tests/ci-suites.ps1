# One source of truth for the CI suite partition (#1675).
#
# The `pester-scripts` matrix names a LEG (`suite: [drain, drain-lag,
# rest-1, rest-2]`); the files each leg runs live here, not in the workflow,
# so that two readers share them:
#   - scripts/tests/ci-pester.ps1 resolves -Suite through this table and runs
#     exactly those files (one hermetic runner invocation per file);
#   - scripts/tests/suite-partition.Tests.ps1 PROVES the partition: every
#     *.Tests.ps1 in this directory appears in exactly one leg and every name
#     listed exists. A new test file turns that guard red until it is placed
#     here - the next drift is a red guard, not a cancelled leg.
#
# The balance is measured, not alphabetical. Walls come from run 48968423536
# (12/12 11:24Z, green: pwsh 1652.0 s / win51 1626.5 s across the 43 files
# that were `rest` then). Files are spread longest-first on max(pwsh, win51),
# so both rest legs land near 835 s - about 46 % of the 30-minute job cap,
# under the 1080 s (60 %) line of #1675 with ~30 % headroom for drift.
# `drain` stays a one-file leg by design (#1320), and `drain-lag` likewise
# (#1627): the #1617 lag-gate Describe lives in its own file, which inside
# the drain file took both `drain` legs of run 48430998872 to the cap (10/12).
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
            'claudish-watchdog-relaunch.Tests.ps1',
            'claudish-watchdog-timeout-returns.Tests.ps1',
            'compress-captures-exit.Tests.ps1',
            'compress-captures-slot.Tests.ps1',
            'fleet-matrix.Tests.ps1',
            'hidden-task-launcher-policy.Tests.ps1',
            'install-sidecar-eap.Tests.ps1',
            'seat-readiness-audit.Tests.ps1',
            'sidecar-vintage.Tests.ps1',
            'suite-partition.Tests.ps1',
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
            'relay-autostart.Tests.ps1',
            'runner-hermetic.Tests.ps1',
            'session-watch.Tests.ps1',
            'traffic-anthropic.Tests.ps1',
            'traffic-live-session-loop.Tests.ps1',
            'watchdog-sidecar-native.Tests.ps1'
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