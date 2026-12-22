# Guard: every scheduled-task recipe of this repo starts PowerShell with
# -NoProfile.
#
# WHY (22/12, hub host). The one-minute event-loop sampler was installed from a
# recipe without the flag. Each tick then loaded the user profile, whose conda
# block starts conda.exe and python.exe. Under CPU pressure a tick outlived its
# period; ExecutionTimeLimit ended the wscript.exe launcher only, never the
# PowerShell child, so IgnoreNew saw a free slot and the next tick stacked on
# top: 10 live instances and no line written for 25 minutes.
#
# WHAT COUNTS AS A RECIPE: a PowerShell command line quoted after `/tr`
# (schtasks) or written after "action" in backticks (the Register-ScheduledTask
# form of the docs). A hand-run example is not one: a person's shell may keep
# its profile. Only what precedes -File is read, since the rest belongs to the
# script. Pure ASCII (#519).
Describe 'scheduled-task recipes carry -NoProfile' {
    BeforeAll {
        $script:Root = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
        $script:Recipe = '(?i)(?:/tr\s+"|action\s+`)(?<cmd>(?:powershell|pwsh)(?:\.exe)?\b[^"`]*?)(?<![\w-])-File\b'

        function Get-RecipeSite([string]$Text) {
            foreach ($m in [regex]::Matches($Text, $script:Recipe)) { $m.Groups['cmd'].Value }
        }
        function Test-HasNoProfile([string]$Command) {
            return ($Command -match '(?i)(?<![\w-])-(NoProfile|nop)\b')
        }

        $script:Sites = @()
        $files = @(Get-ChildItem -LiteralPath (Join-Path $script:Root 'scripts') -Filter '*.ps1' -File)
        $files += @(Get-ChildItem -LiteralPath (Join-Path $script:Root 'docs') -Filter '*.md' -File -Recurse)
        foreach ($f in $files) {
            $text = [System.IO.File]::ReadAllText($f.FullName)
            foreach ($cmd in @(Get-RecipeSite $text)) {
                $script:Sites += [pscustomobject]@{ File = $f.Name; Command = $cmd }
            }
        }
    }

    It 'reads the two recipe forms and tells a bare one from a flagged one' {
        $bare = @(Get-RecipeSite 'schtasks /create /tn X /tr "powershell -ExecutionPolicy Bypass -File a.ps1" /sc minute')
        $bare.Count | Should -Be 1
        Test-HasNoProfile $bare[0] | Should -BeFalse

        $doc = @(Get-RecipeSite 'Register-ScheduledTask - action `powershell.exe -noprofile -File a.ps1`')
        $doc.Count | Should -Be 1
        Test-HasNoProfile $doc[0] | Should -BeTrue

        # after -File the flag is the script's own argument, not the host's
        $late = @(Get-RecipeSite '/tr "powershell -File a.ps1 -NoProfile"')
        Test-HasNoProfile $late[0] | Should -BeFalse
    }

    It 'finds the recipes it is meant to guard' {
        # an empty scan would make the next test green for nothing
        foreach ($name in 'claudish-watchdog.ps1', 'docker-events-collect.ps1', 'failover-events-collect.ps1', 'watchdog-sidecar-native.ps1', 'ops-scripts.md') {
            @($script:Sites | Where-Object { $_.File -eq $name }).Count | Should -BeGreaterThan 0 -Because "$name documents a scheduled task"
        }
    }

    It 'has no recipe that loads the user profile' {
        $bad = @($script:Sites | Where-Object { -not (Test-HasNoProfile $_.Command) } | ForEach-Object { '{0}: {1}' -f $_.File, $_.Command })
        ($bad -join "`n") | Should -BeNullOrEmpty
    }
}
