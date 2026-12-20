# Guard for #1531: every powershell.exe child started from
# hidden-task-launcher.Tests.ps1 and from hidden-task-launcher-exitcode.Tests.ps1
# must carry -ExecutionPolicy Bypass.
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
# The scan reads those files' TEXT, hence this separate file -- a pin cannot
# scan its own lines. Pure ASCII (#519).
#
# WHAT COUNTS AS OFFENDING (#1597 review)
# ---------------------------------------
# A bounded -File parameter ((?<![\w-])-File\b, so Out-File and -FilePath do
# not match) on a line that names no -ExecutionPolicy / -ep / -ex BEFORE it.
# The policy must precede -File: everything after -File is the script's own
# arguments. The first version of this pin required -NoProfile and -File to be
# adjacent and used a case-sensitive [regex]::Matches, so three spellings
# survived it -- '-NoProfile -NonInteractive -File', '-File' alone and
# '-noprofile -file' (PowerShell parameters are case-insensitive). Each was a
# real regression on a Restricted seat, measured with the reviewer's method.
#
# Comment lines are not code: a match inside the <# ... #> header, or on a
# line whose first non-space character is #, is skipped. Every remaining
# policy-less -File site is exempted BY LINE, with its reason, so the next
# reader does not take it for a forgotten one. Each exemption is narrow: a
# fixture that lost its policy would NOT match any of them.
Describe 'hidden-task-launcher child policy (#1531)' {
    BeforeAll {
        $script:LauncherTests = Join-Path $PSScriptRoot 'hidden-task-launcher.Tests.ps1'
        # #1404: the exit-code file starts a -File child too (the throwaway
        # task's birth action), so the same scan reads it -- one file per It
        # below, so a red line names the file
        $script:ExitCodeTests = Join-Path $PSScriptRoot 'hidden-task-launcher-exitcode.Tests.ps1'
        # Case-insensitive: PowerShell parameters are, and a case-sensitive
        # regex let '-noprofile -file' through (E4). The lookbehind keeps a
        # hyphen glued to a word character out (the switch must stand alone,
        # as in '... .*-ExecutionPolicy Bypass -File ...' where the character
        # before it is a dot).
        $script:PolicyBefore = '(?i)(?<![\w])-(ExecutionPolicy|ep|ex)\b'
        $script:FileToken = '(?i)(?<![\w-])-File\b'
        # Sites that legitimately carry a policy-less -File, each named with
        # its reason and matched against the WHOLE line.
        $script:Exempt = @(
            @{ Line = '\[regex\]::Escape\(''-File "'''; Reason = 'an assertion on the child''s OWN command line (an Escape() of what the executed fixture starts), not a child start' }
            @{ Line = '-Arguments \(''-File "C:\\d'; Reason = 'ASCII-refusal fixture: the generator refuses this command before any execution policy exists -- the assertion IS the refusal' }
            @{ Line = 'Should -Throw ''\*no -File\*'''; Reason = 'the expected error text of a refusal (no -File), not a command line' }
            @{ Line = '-Arguments ''/c "copy -File a\.ps1 powershell\.exe"'''; Reason = 'decoy for "a quoted token is a PATH, not a command line": copy is not a PowerShell host and is refused as such' }
            @{ Line = 'It ''refuses the wrapper when no -File argument follows the host'''; Reason = 'a test title naming the concept, not a command line' }
        )

        function script:Get-PolicyLessFileSites {
            # every policy-less -File site of one test file's text, one line each
            param([string]$Text)

            # The <# ... #> header is documentation: mask it by index, not by line
            # number, so the guard survives an edit above it.
            $commented = @([regex]::Matches($Text, '(?s)<#.*?#>') | ForEach-Object {
                    New-Object psobject -Property @{ Start = $_.Index; Stop = $_.Index + $_.Length }
                })

            $offending = @()
            foreach ($m in [regex]::Matches($Text, $script:FileToken)) {
                $inHeader = @($commented | Where-Object { $m.Index -ge $_.Start -and $m.Index -lt $_.Stop }).Count -gt 0
                if ($inHeader) { continue }
                $lineStart = $Text.LastIndexOf("`n", [Math]::Max(0, $m.Index - 1)) + 1
                $line = ($Text.Substring($lineStart) -split "\r?\n")[0]
                # a full-line comment is not code (a policy-less -File may be named
                # there while explaining the guard)
                if ($line.TrimStart().StartsWith('#')) { continue }

                $before = $Text.Substring($lineStart, $m.Index - $lineStart)
                if ($before -match $script:PolicyBefore) { continue }

                $exempt = @($script:Exempt | Where-Object { $line -match $_.Line }).Count -gt 0
                if ($exempt) { continue }

                $offending += $line.Trim()
            }
            return $offending
        }
    }

    It 'names the execution policy before every -File the launcher file starts' {
        (Test-Path -LiteralPath $script:LauncherTests) | Should -Be $true
        $text = Get-Content -LiteralPath $script:LauncherTests -Raw
        (@(Get-PolicyLessFileSites -Text $text) -join ' || ') | Should -Be ''
    }

    It 'names the execution policy before every -File the exit-code file starts' {
        (Test-Path -LiteralPath $script:ExitCodeTests) | Should -Be $true
        $text = Get-Content -LiteralPath $script:ExitCodeTests -Raw
        (@(Get-PolicyLessFileSites -Text $text) -join ' || ') | Should -Be ''
    }

    It 'reads the exit-code file for what runs there: a birth action that lost its policy is reported, naming its line' {
        $text = Get-Content -LiteralPath $script:ExitCodeTests -Raw
        # the witness is applied to a COPY in memory, and its application is
        # checked: a replace that found nothing would leave the scan above
        # green without ever having met a policy-less line
        $armed = '-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File'
        $witness = $text.Replace($armed, '-NoProfile -WindowStyle Hidden -File')
        ($witness -eq $text) | Should -Be $false -Because 'the birth action no longer reads as armed: this control lost its target'
        $sites = @(Get-PolicyLessFileSites -Text $witness)
        $sites.Count | Should -Be 1
        $sites[0] | Should -Match '\$script:BirthArguments = '
    }

    It 'still starts the fixtures it claims to guard (non-vacuity, tied to what runs)' {
        $text = Get-Content -LiteralPath $script:LauncherTests -Raw
        # The `& $script:GenPath ... -File` calls are the fixtures that start a
        # child -- six of them as this file stands (the seventh GenPath call
        # replays a captured tail and names no -File). A site deleted outright,
        # or a call whose arguments stopped naming a policy, fails here too:
        # the same predicate as the It above.
        $calls = [regex]::Matches($text, '(?i)& \$script:GenPath[^\r\n]*-File\b')
        $guarded = @($calls | Where-Object { $_.Value -match $script:PolicyBefore })
        $guarded.Count | Should -BeGreaterOrEqual 6

        $wrap = [regex]::Match($text, '(?i)\$script:WrapArgs\s*=[^\r\n]*')
        $wrap.Success | Should -Be $true
        $wrap.Value | Should -Match $script:PolicyBefore
    }
}
