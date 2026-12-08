# Guard for #1531: every powershell.exe child started from
# hidden-task-launcher.Tests.ps1 must carry -ExecutionPolicy Bypass.
#
# WHY THIS EXISTS
# ---------------
# The launcher suite runs its fixture guard as a REAL child process
# (wscript.exe -> powershell.exe -File <guard>). On a seat whose 5.1 has no
# execution policy set (every scope Undefined, so the effective policy is
# Restricted) a child started without -ExecutionPolicy Bypass exits 1 before
# running a line: "running scripts is disabled on this system". The two tests
# that assert on the OUTPUT of a successful run then go red under the pwsh 7
# runner only -- the 5.1 runner starts with -ExecutionPolicy Bypass and the
# flag reaches its children through PSExecutionPolicyPreference (measured on
# myia-po-2027, 07/12: pwsh 7 1488 passed / 2 failed, 5.1 1490 passed /
# 0 failed). CI cannot see it: its runners carry a policy.
#
# The flag is per child process: no registry write, no UAC, nothing shared.
# The scan reads that file's TEXT, hence this separate file -- a pin cannot
# scan its own lines. Pure ASCII (#519).
Describe 'hidden-task-launcher child policy (#1531)' {
    BeforeAll {
        $script:LauncherTests = Join-Path $PSScriptRoot 'hidden-task-launcher.Tests.ps1'
    }

    It 'starts every powershell.exe child with an explicit -ExecutionPolicy Bypass' {
        (Test-Path -LiteralPath $script:LauncherTests) | Should -Be $true
        $text = Get-Content -LiteralPath $script:LauncherTests -Raw

        # The offending shape: -NoProfile and -File adjacent, i.e. a child that
        # inherits whatever process policy the runner happens to carry. Quoted
        # with context so a regression names its own line.
        $bare = @([regex]::Matches($text, '-NoProfile\s+-File') | ForEach-Object {
                $start = [Math]::Max(0, $_.Index - 20)
                ($text.Substring($start, [Math]::Min(60, $text.Length - $start)) -replace '\r?\n', ' ')
            })
        ($bare -join ' || ') | Should -Be ''

        # Non-vacuity: the fixtures that start a child must still be there, flag
        # included. Six is the number of `& $script:GenPath` calls in that file
        # (five of them executed through wscript.exe, one only inspected).
        $guarded = [regex]::Matches($text, '-NoProfile -ExecutionPolicy Bypass')
        $guarded.Count | Should -BeGreaterOrEqual 6
    }
}
