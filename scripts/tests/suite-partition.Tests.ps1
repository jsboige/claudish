# Guard for #1675: the CI suite partition must cover every Pester file once.
#
# The matrix legs (`suite: [drain, drain-wait, drain-lag, rest-1, rest-2]`)
# resolve their file lists from scripts/tests/ci-suites.ps1 - the same table
# ci-pester.ps1 runs from, through the same directory walk
# (Get-ClaudishPesterTestFiles).
# This file proves the table against the DIRECTORY, so the failure modes
# a matrix cannot catch are red here, under both interpreters, on every leg
# that runs it:
#   - a new *.Tests.ps1 that no leg runs (silently never executed on CI);
#   - a file listed twice (two legs paying for it) or listed after a rename;
#   - a *.Tests.ps1 in a SUBDIRECTORY (#1689): the guard used to list the top
#     directory alone while the runner walked the subdirectories, so a nested
#     file was run on CI and invisible here;
#   - two test files with the same name (#1689): the table is keyed by NAME,
#     so a twin would run in one leg and be indistinguishable in this guard;
#   - a drain leg that grew a second file (#1689): the drain legs are
#     one-file legs because the drain file alone sat at 90 % of the job cap.
# It is itself a *.Tests.ps1, so the table must carry it too - the guard eats
# its own dog food, and a green run proves it does.
#
# Pure ASCII on purpose (no BOM needed, see encoding-bom.Tests.ps1).
Describe 'Pester suite partition (#1675)' {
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

    It 'declares the drain, drain-wait and drain-lag legs and at least two rest legs' {
        ($script:SuiteNames -contains 'drain') | Should -BeTrue
        ($script:SuiteNames -contains 'drain-wait') | Should -BeTrue
        ($script:SuiteNames -contains 'drain-lag') | Should -BeTrue
        @($script:SuiteNames | Where-Object { $_ -like 'rest-*' }).Count | Should -BeGreaterOrEqual 2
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

    It 'keeps every drain leg a one-file leg (#1689)' {
        $drainLegs = @($script:SuiteNames | Where-Object { $_ -like 'drain*' })
        $drainLegs.Count | Should -BeGreaterOrEqual 3
        foreach ($s in $drainLegs) {
            $files = @(Get-ClaudishPesterSuiteFiles $s)
            $files.Count | Should -Be 1 -Because ("leg '{0}': one file per drain leg is the split of #1689, it carries {1}" -f $s, ($files -join ', '))
        }
    }

    It 'walks subdirectories, the way the runner does (#1689)' {
        $walk = Join-Path $TestDrive 'partition-walk'
        $nested = Join-Path $walk 'nested'
        New-Item -ItemType Directory -Path $nested -Force | Out-Null
        Set-Content -LiteralPath (Join-Path $walk 'top.Tests.ps1') -Value ''
        Set-Content -LiteralPath (Join-Path $nested 'deep.Tests.ps1') -Value ''
        Set-Content -LiteralPath (Join-Path $nested 'not-a-suite.ps1') -Value ''
        $names = @(Get-ClaudishPesterTestFiles -TestsDir $walk | ForEach-Object { $_.Name })
        $names | Should -Be @('deep.Tests.ps1', 'top.Tests.ps1')
    }

    It 'has no two test files with the same name (#1689)' {
        $twins = @($script:OnDisk | Group-Object | Where-Object { $_.Count -gt 1 } |
            ForEach-Object { $_.Name })
        $twins | Should -Be @()
    }
}
