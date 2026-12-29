# Guard for #2089 (the port of #1675): the CI suite partition must cover
# every Pester file of this branch once.
#
# The matrix legs resolve their file lists from scripts/tests/ci-suites.ps1 -
# the same table ci-pester.ps1 runs from, through the same directory walk
# (Get-ClaudishPesterTestFiles). This file proves the table against the
# DIRECTORY, so the failure modes a matrix cannot catch are red here, under
# both interpreters, on every leg that runs it:
#   - a new *.Tests.ps1 that no leg runs (silently never executed on CI);
#   - a file listed twice (two legs paying for it) or listed after a rename;
#   - a *.Tests.ps1 in a SUBDIRECTORY: the guard must walk the way the runner
#     walks, or a nested file is run on CI and invisible here;
#   - two test files with the same name: the table is keyed by NAME, so a twin
#     would run in one leg and be indistinguishable here.
# It is itself a *.Tests.ps1, so the table must carry it too - the guard eats
# its own dog food, and a green run proves it does.
#
# The leg-SHAPE assertions (which legs exist, how many rest legs, the one-file
# drain legs of #1689) belong to the ports that shape the legs; this file
# proves the partition itself, and is true of every one of them.
#
# Pure ASCII on purpose (no BOM needed, see encoding-bom.Tests.ps1).
Describe 'Pester suite partition (#2089)' {
    BeforeAll {
        . (Join-Path $PSScriptRoot 'ci-suites.ps1')
        $script:SuiteNames = Get-ClaudishPesterSuiteNames
        # The runner's own walk (ci-pester.ps1), so the two cannot disagree.
        $script:OnDisk = @(Get-ClaudishPesterTestFiles -TestsDir $PSScriptRoot |
            ForEach-Object { $_.Name } | Sort-Object)
        $script:Listed = @()
        foreach ($s in $script:SuiteNames) {
            foreach ($n in (Get-ClaudishPesterSuiteFiles $s)) { $script:Listed += $n }
        }
    }

    It 'declares a drain leg and at least one rest leg' {
        ($script:SuiteNames -contains 'drain') | Should -BeTrue
        @($script:SuiteNames | Where-Object { $_ -like 'rest*' }).Count | Should -BeGreaterOrEqual 1
    }

    It 'lists only files that exist in this directory' {
        $missing = @($script:Listed | Where-Object { $script:OnDisk -notcontains $_ })
        $missing | Should -Be @()
    }

    It 'runs every *.Tests.ps1 in exactly one leg' {
        $dupes = @($script:Listed | Group-Object | Where-Object { $_.Count -gt 1 } |
            ForEach-Object { $_.Name })
        $dupes | Should -Be @()
        $uncovered = @($script:OnDisk | Where-Object { $script:Listed -notcontains $_ })
        $uncovered | Should -Be @()
    }

    It 'names no leg twice' {
        @($script:SuiteNames | Group-Object | Where-Object { $_.Count -gt 1 }).Count | Should -Be 0
    }

    It 'walks subdirectories, the way the runner does' {
        $walk = Join-Path $TestDrive 'partition-walk'
        $nested = Join-Path $walk 'nested'
        New-Item -ItemType Directory -Path $nested -Force | Out-Null
        Set-Content -LiteralPath (Join-Path $walk 'top.Tests.ps1') -Value ''
        Set-Content -LiteralPath (Join-Path $nested 'deep.Tests.ps1') -Value ''
        Set-Content -LiteralPath (Join-Path $nested 'not-a-suite.ps1') -Value ''
        $names = @(Get-ClaudishPesterTestFiles -TestsDir $walk | ForEach-Object { $_.Name })
        $names | Should -Be @('deep.Tests.ps1', 'top.Tests.ps1')
    }

    It 'has no two test files with the same name' {
        $twins = @($script:OnDisk | Group-Object | Where-Object { $_.Count -gt 1 } |
            ForEach-Object { $_.Name })
        $twins | Should -Be @()
    }
}
