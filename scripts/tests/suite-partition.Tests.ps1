# Guard for #1675: the CI suite partition must cover every Pester file once.
#
# The matrix legs (`suite: [drain, drain-lag, rest-1, rest-2]`) resolve their
# file lists from scripts/tests/ci-suites.ps1 - the same table ci-pester.ps1
# runs from.
# This file proves the table against the DIRECTORY, so the two failure modes
# a matrix cannot catch are red here, under both interpreters, on every leg
# that runs it:
#   - a new *.Tests.ps1 that no leg runs (silently never executed on CI);
#   - a file listed twice (two legs paying for it) or listed after a rename.
# It is itself a *.Tests.ps1, so the table must carry it too - the guard eats
# its own dog food, and a green run proves it does.
#
# Pure ASCII on purpose (no BOM needed, see encoding-bom.Tests.ps1).
Describe 'Pester suite partition (#1675)' {
    BeforeAll {
        . (Join-Path $PSScriptRoot 'ci-suites.ps1')
        $script:SuiteNames = Get-ClaudishPesterSuiteNames
        $script:OnDisk = @(Get-ChildItem -Path $PSScriptRoot -Filter *.Tests.ps1 -File |
            ForEach-Object { $_.Name } | Sort-Object)
        $script:Listed = @()
        foreach ($s in $script:SuiteNames) {
            foreach ($n in (Get-ClaudishPesterSuiteFiles $s)) { $script:Listed += $n }
        }
    }

    It 'declares the drain and drain-lag legs and at least two rest legs' {
        ($script:SuiteNames -contains 'drain') | Should -BeTrue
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
}