# The Windows-only test manifest of the repo, and the readers of its verdicts
# (#1918). One source of truth, shared by two readers:
#   - scripts/tests/ci-windows-only.ps1: the CI leg and the seat runner;
#   - scripts/tests/windows-only-manifest.Tests.ps1: the Pester gate, both
#     interpreters, which pins the readers against real and broken fixtures.
#
# WHY a manifest at all: every CI suite except `pester-scripts.yml` runs on
# ubuntu-latest, so a test gated on the Windows platform was collected and
# SKIPPED there and executed nowhere. On main 2bb5c255b (23/12) exactly two
# groups lived like that:
#   - scripts/tests/test_iis49_hold_probe.py :: WindowsOnlyTests (9 tests),
#   - packages/cli/src/channel/child-env.test.ts :: win32Only (2 tests).
# The list below is the running answer; the guard in the runner reads the tree,
# so a NEW group cannot be skipped in silence again.
#
# Shape of an entry:
#   Kind    'pytest' | 'bun'
#   File    repository-relative path, forward slashes
#   Group   the class name (pytest) / the alias name (bun)
#   Titles  bun only: every describe title the alias is called with. The
#           report names a suite by its title, so this is the group's identity
#           on the wire; written ASCII here, compared by shape (below)
#   Reason  mandatory; the runner prints it, so the job log says why
#
# A file that carries a Windows-only marker and is NOT listed goes red. A file
# that is listed without a live marker and a live group goes red too.
#
# Pure ASCII on purpose (no BOM needed, see encoding-bom.Tests.ps1).

function Get-ClaudishWindowsOnlyTests {
    return @(
        [ordered]@{
            Kind   = 'pytest'
            File   = 'scripts/tests/test_iis49_hold_probe.py'
            Group  = 'WindowsOnlyTests'
            Titles = @()
            Reason = 'kernel32 / ntdll / iphlpapi / pdh readers of the IIS hold probe: libraries loaded once, process snapshot, TCP table, system times, layout check, working-set trim, census, one bounded main() run'
        }
        [ordered]@{
            Kind   = 'bun'
            File   = 'packages/cli/src/channel/child-env.test.ts'
            Group  = 'win32Only'
            Titles = @('childEnv - a `.cmd` shim is reached by bare name')
            Reason = 'a .cmd shim resolved by bare name once the child env spells the path variable PATH (#1684 signature 2, Bun 1.3.14 on a seat whose variable is spelled Path)'
        }
    )
}

# Discovery markers, by kind: matched on the file TEXT, one line each. A file
# matching one of these declares a Windows-only group and must be listed above.
#
# DIRECTION matters. The same decorator serves both ways, and a group that is
# skipped ON Windows (it runs everywhere else) is not a Windows-only group:
#   @unittest.skipIf(IS_WIN, "posix only")                   <- NOT listed
#   describe.skipIf(process.platform === "win32")            <- NOT listed
# So each shape reads the CONDITION, not just the word "win":
#   - the condition is the text up to the first comma, so a reason that says
#     "not on linux" after it is never read as part of it;
#   - "negated" = it carries !=, <>, the word not, or a ! that is not !=.
#   pytest, skipUnless(cond) / bun, runIf(cond): skipped when cond is FALSE,
#     so Windows-only when cond names win32 and is NOT negated -
#       @unittest.skipUnless(IS_WIN, ...)
#       @unittest.skipUnless(sys.platform == "win32", ...)
#       describe.runIf(isWindows)
#   pytest, skipIf(cond) / bun, skipIf(cond): skipped when cond is TRUE, so
#     Windows-only when cond is negated and names win32 or "nt" -
#       @pytest.mark.skipif(sys.platform != "win32", ...)
#       @unittest.skipIf(not IS_WIN, ...)
#       describe.skipIf(process.platform !== "win32")
# A condition spelled otherwise (a bare boolean defined far away, a
# multi-line call) is not seen by this net; the manifest is the record.
#
# One normalizer for a skip/runIf CONDITION, shared by the scanner and the
# group liveness check. A condition is "negated" when it compares against
# win32 or negates a Windows flag:
#     !==, !=, <>          a comparison (platform !== "win32")
#     not X, ! X           a logical negation (not IS_WIN, !isWindows)
# The traps this shape exists to defeat (named pins in
# windows-only-manifest.Tests.ps1):
#   - the "not" inside the IDENTIFIER "platform" read as a logical negation,
#     so "!==" was seen as NOT negated and the net accepted a group that is
#     skipped ON Windows - \bnot\b is right-anchored, (?<![\w$])! is not;
#   - the negative lookahead fired at the "=" of "!==" before "!=" was tried,
#     so a negation-first shape never matched anything.
# Alternation order matters: the longest comparison first, then the negations.
function Get-ClaudishNegationPattern {
    # (?x): whitespace is layout only, so the shape reads as it is meant.
    return '(?x) (?: !== | != | <> | \bnot\b | (?<![\w$])!(?!=) )'
}

function Get-ClaudishWindowsOnlyMarkers {
    $negated = Get-ClaudishNegationPattern
    return [ordered]@{
        pytest = @(
            ('@unittest\.skipUnless\(\s*(?![^,\n]*' + $negated + ')[^,\n]*(?i:win)'),
            ('@(?:unittest\.skipIf|pytest\.mark\.skipif)\(\s*(?=[^,\n]*' + $negated + ')[^,\n]*(?i:win|["'']nt["''])')
        )
        bun = @(
            ('\.(?:runIf|includesIf)\(\s*(?![^,\n]*' + $negated + ')[^,\n]*(?i:win)'),
            ('\.(?:skipIf|excludesIf)\(\s*(?=[^,\n]*' + $negated + ')[^,\n]*(?i:win)')
        )
    }
}

# Files the scanner must never read as a test file. Today only the third one
# matches the scan filters: the self-test builds an unlisted fixture whose
# marker is a string, and read as a test file it turned the guard red on the
# guard's own instrument (measured 23/12, first run). The two .ps1 are listed
# for the day the scan widens to them: this table holds the marker regexes as
# text, so it carries every marker by construction.
function Get-ClaudishWindowsOnlyInstrumentFiles {
    return @(
        'scripts/tests/windows-only-tests.ps1',
        'scripts/tests/ci-windows-only.ps1',
        'scripts/tests/test_windows_only_manifest.py'
    )
}

# The shape of a title: lowercase, every run of non-alphanumerics become one
# space. The source writes "childEnv - a `.cmd` shim ..." with an em dash and
# backticks; this file stays ASCII. Comparing shapes is what lets both be the
# same title without a non-ASCII byte here.
function ConvertTo-ClaudishTitleShape {
    param([string]$Text)
    return ((($Text -replace '[^\p{L}\p{Nd}]+', ' ').Trim()).ToLowerInvariant())
}

# The group of an entry must be declared THROUGH a Windows-only marker, and
# (bun) the titles the manifest names must be exactly the ones the alias is
# called with. A class or alias that is only mentioned elsewhere is not live:
# a renamed group selects nothing, and a zero would read as coverage.
function Test-ClaudishWindowsOnlyGroup {
    param($Entry, [string]$Text)
    $markers = Get-ClaudishWindowsOnlyMarkers
    if ($Entry.Kind -eq 'pytest') {
        # <decorator line> then the class line, adjacent: a decorator that
        # belongs to ANOTHER class of the file does not make the entry live.
        $class = '[^\n]*\r?\n\s*class\s+' + [regex]::Escape($Entry.Group) + '\b'
        foreach ($pat in $markers.pytest) {
            if ($Text -match ($pat + $class)) { return $true }
        }
        return $false
    }
    # bun: the alias must be a platform-gated describe (its declaration line
    # is read by the same markers as the scan, direction included), and the
    # manifest's titles must be exactly the ones the alias is called with.
    $decl = [regex]::Match($Text, '(?:const|let|var)\s+' + [regex]::Escape($Entry.Group) +
        '\s*=\s*(?<line>[^\n]*)')
    if (-not $decl.Success) { return $false }    $gated = $false
    foreach ($pat in $markers.bun) {
        # The marker begins with the METHOD (.skipIf / .runIf ...); the
        # declaration captures only the right-hand side of "=", so the method
        # is the start of that line, not something preceded by a callee name.
        if ($decl.Groups['line'].Value -match ('^(?:describe|test|it|suite)' + $pat)) { $gated = $true }
    }
    if (-not $gated) { return $false }
    # NOT anchored at the line start: a describe title is written after the
    # alias with indentation, and two titles may sit on one line in a compact
    # fixture - the report compares the SET of titles, never their layout.
    $called = @([regex]::Matches($Text, [regex]::Escape($Entry.Group) + '\s*\(\s*(["''])(.*?)\1') |
        ForEach-Object { ConvertTo-ClaudishTitleShape $_.Groups[2].Value } | Sort-Object -Unique)
    $declared = @(@($Entry.Titles) | ForEach-Object { ConvertTo-ClaudishTitleShape $_ } | Sort-Object -Unique)
    if ($called.Count -eq 0 -or $declared.Count -eq 0) { return $false }
    return (@(Compare-Object $called $declared).Count -eq 0)
}

# ---- verdict readers -------------------------------------------------------
# Both return Passed / Skipped / Failed / Group (one line per test of the
# group) / Other (the run's lines that are not a per-test verdict). The rule
# they serve is the issue's "done when": the group shows as PASSED, not
# skipped. A green exit with nothing read is never reported as a green group -
# the caller fails on Passed -lt 1.

function Read-ClaudishPytestGroup {
    param([string[]]$Lines, [string]$Group)
    # verbose line: <file>::<Group>::<name> PASSED [ 11%]
    # short summary: FAILED <file>::<Group>::<name> - <reason>
    # The verdict is a whole WORD, so a name that ends in "PASSED" or a path
    # that repeats the class name cannot be mistaken for the verdict.
    $perTest = '^.*::' + [regex]::Escape($Group) + '::(?<name>\S+)\s+(?<verdict>PASSED|FAILED|ERROR|SKIPPED)\b'
    $byName = [ordered]@{}
    $other = @()
    foreach ($l in $Lines) {
        if ($l -match $perTest) {
            # The short test summary repeats a FAILED/SKIPPED line: the last
            # word wins, so a test is counted once whatever the phase said.
            $byName[$Matches['name']] = $Matches['verdict']
        }
        else { $other += $l }
    }
    # NOT a local named $group: PowerShell variable names are case-insensitive,
    # so that local IS the parameter. Measured 23/12 - it overwrote the class
    # name and the per-test lines printed "PASSED ::<name>", counts still right.
    $passed = 0; $skipped = 0; $failed = 0; $verdictLines = @()
    foreach ($name in $byName.Keys) {
        $v = $byName[$name]
        if ($v -eq 'PASSED') { $passed++ }
        elseif ($v -eq 'SKIPPED') { $skipped++ }
        else { $failed++ }
        $verdictLines += ('{0} {1}::{2}' -f $v, $Group, $name)
    }
    return @{ Passed = $passed; Skipped = $skipped; Failed = $failed; Group = $verdictLines; Other = $other }
}

function Read-ClaudishBunGroup {
    param([string]$XmlPath, [string[]]$Titles)
    if (-not $XmlPath -or -not (Test-Path -LiteralPath $XmlPath)) {
        return @{ Passed = 0; Skipped = 0; Failed = 0; Group = @(); Other = @('WINDOWS-ONLY-GROUP: no JUnit report was written - the run produced no verdict') }
    }
    [xml]$doc = [System.IO.File]::ReadAllText($XmlPath)
    $wanted = @($Titles | ForEach-Object { ConvertTo-ClaudishTitleShape $_ })
    $passed = 0; $skipped = 0; $failed = 0; $verdictLines = @()
    # A testcase sits in every suite that contains it (file suite, describe
    # suite): reading the DIRECT children of the suites named by the manifest
    # counts each test once, and only the group's.
    foreach ($suite in @($doc.SelectNodes('//testsuite'))) {
        if ($wanted -notcontains (ConvertTo-ClaudishTitleShape ([string]$suite.name))) { continue }
        foreach ($tc in @($suite.SelectNodes('testcase'))) {
            $name = [string]$tc.name
            if ($tc.SelectSingleNode('failure') -or $tc.SelectSingleNode('error')) { $failed++; $v = 'FAILED' }
            elseif ($tc.SelectSingleNode('skipped')) { $skipped++; $v = 'SKIPPED' }
            else { $passed++; $v = 'PASSED' }
            $verdictLines += ('{0} {1} :: {2}' -f $v, $suite.name, $name)
        }
    }
    return @{ Passed = $passed; Skipped = $skipped; Failed = $failed; Group = $verdictLines; Other = @() }
}
