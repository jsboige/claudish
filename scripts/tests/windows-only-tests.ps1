# The Windows-only test manifest of the repo, and the readers of its verdicts
# (#1918). One source of truth, shared by two readers:
#   - scripts/tests/ci-windows-only.ps1: the CI leg and the seat runner;
#   - scripts/tests/windows-only-manifest.Tests.ps1: the Pester gate, both
#     interpreters, which pins the readers against real and broken fixtures.
#
# WHY a manifest at all: every CI suite except `pester-scripts.yml` runs on
# ubuntu-latest, so a test gated on the Windows platform was collected and
# SKIPPED there and executed nowhere. The one-time review sweep of main
# 956657bc9 found a third group, invisible to the first marker net (#1949):
#   - scripts/tests/test_iis49_hold_probe.py :: WindowsOnlyTests (9 tests),
#   - packages/cli/src/channel/child-env.test.ts :: win32Only (2 tests),
#   - packages/cli/src/team-failure-details.test.ts :: itWin32 (1 test).
# The list below is the running answer; the guard in the runner reads the tree,
# so a NEW group cannot be skipped in silence again.
#
# Shape of an entry:
#   Kind    'pytest' | 'bun'
#   File    repository-relative path, forward slashes
#   Group   the class name (pytest) / the alias name (bun)
#   Titles  bun only: every describe title the alias is called with, OR the
#           titles of every direct file-level describe when Scope is 'file'.
#           The latter runs the whole file because a ternary-gated it has no
#           describe title of its own; its per-test verdict must also be read.
#   Scope   bun only, optional: 'file' reads all direct describes of the file.
#           The report names a suite by its title, so this is the group's
#           identity on the wire; written ASCII here, compared by shape (below)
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
        [ordered]@{
            Kind   = 'bun'
            File   = 'packages/cli/src/team-failure-details.test.ts'
            Group  = 'itWin32'
            Scope  = 'file'
            Titles = @('#538 failureDetails', '#538 formatTeamResult renders failure details', '#538 runModels settles with true values before publishing', '#646 win32 executable resolution')
            Reason = 'a Windows seat with no claudish on PATH refuses naming every executable form the resolver looked for (#646); the alias gates its test through a win32 ternary'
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
# multi-line call, a wrapper function around the primitive) is not seen by
# this net; the manifest is the record.
#
# Bun also has a ternary form (#1949), in BOTH arm orders:
#   const itWin32 = process.platform === "win32" ? it : it.skip;
#   const itWin32 = process.platform !== "win32" ? it.skip : it;
# The second one was the blind spot the review of #1949 (24/12) named: the
# skip arm is the YES arm, so the condition has to be read the other way
# round - the rule is ONE, whichever arm carries .skip:
#     Windows-only = skipped wherever this is NOT Windows.
# A positive condition with the skip on the YES arm is skipped ON Windows
# (and must stay unlisted), and the NEGATED positive-order ternary
# (`!== "win32" ? it : it.skip`, POSIX-only) stays unlisted too.
# The operator is on ONE source line (the marker net is line based), and the
# two arms must be the same Bun primitive. Local condition and callee aliases
# are resolved in the file, bounded to eight indirections: no import or remote
# lookup. An arm that is an IMPORT alias (`import { it as itOnly }`) is not
# resolvable here: the line net flags it, no manifest entry can make it live,
# and the remedy is to name the primitive - the guard stays red on purpose.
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
            ('\.(?:skipIf|excludesIf)\(\s*(?=[^,\n]*' + $negated + ')[^,\n]*(?i:win)'),
            # #1949: `cond ? it : it.skip`, including a local alias. The
            # complete assignment is matched below, not by the line net alone.
            # The file-wide resolver reads BOTH arm orders, so this net has to
            # name a platform comparison anywhere in the condition - even a
            # negated one - or the reversed spelling never reaches the file.
            ('(?:const|let|var)\s+[A-Za-z_$][\w$]*\s*=\s*(?=[^?\n]*(?i:win32))[^?\n]*\?\s*[A-Za-z_$][\w$]*(?:\.skip)?\s*:\s*[A-Za-z_$][\w$]*\.skip\b')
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

function Get-ClaudishDeclarationLine {
    param([string]$Text, [string]$Name)
    $pattern = '(?:const|let|var)\s+(?<name>[A-Za-z_$][\w$]*)\s*=\s*(?<line>[^;\n]*)'
    foreach ($m in [regex]::Matches($Text, $pattern)) {
        if ($m.Groups['name'].Value -ceq $Name) { return $m.Groups['line'].Value.TrimEnd() }
    }
    return $null
}

# The marker net is regexes on one line, except a ternary whose platform flag
# has a name that does not spell "win": resolve that name in the file instead
# of demanding the word on the declaration line.
function Find-ClaudishWindowsOnlyMarker {
    param([string]$Kind, [string]$Text)
    foreach ($pat in (Get-ClaudishWindowsOnlyMarkers)[$Kind]) {
        # A bun ternary only CANDIDATES here: the file-wide resolver below is
        # the single reader of its direction (it resolves the local flag and
        # knows which arm carries .skip). Returning the line pattern would
        # accept a negated positive-order ternary - POSIX-only - without ever
        # asking the resolver, and would turn a liveness check green on a gate
        # that does not name Windows at all.
        $isTernary = $Kind -eq 'bun' -and $pat -match '\(\?:const\|let\|var\)'
        if ($Text -match $pat) {
            if ($isTernary) {
                # The line net found a candidate; the resolver must agree.
                $id = '[A-Za-z_$][\w$]*'
                $decl = [regex]::Match($Text, '(?:const|let|var)\s+(?<name>' + $id + ')\s*=\s*(?<rhs>[^;\n]*)')
                if ($decl.Success -and (Test-ClaudishBunTernary -Text $Text -Name $decl.Groups['name'].Value)) {
                    return "bun ternary alias " + $decl.Groups['name'].Value
                }
                # Not a Windows-only ternary: keep scanning.
                continue
            }
            return $pat
        }
    }
    if ($Kind -eq 'bun') {
        $id = '[A-Za-z_$][\w$]*'
        $rhs = '\?\s*' + $id + '(?:\.skip)?\s*:\s*' + $id + '(?:\.skip)?\b'
        $pattern = '(?:const|let|var)\s+(?<name>' + $id + ')\s*=\s*(?<rhs>[^;\n]*)'
        foreach ($m in [regex]::Matches($Text, $pattern)) {
            if ($m.Groups['rhs'].Value -notmatch $rhs) { continue }
            $name = $m.Groups['name'].Value
            if (Test-ClaudishBunTernary -Text $Text -Name $name) { return "bun ternary alias $name" }
        }
    }
    return $null
}

function Test-ClaudishBunTernary {
    param([string]$Text, [string]$Name)
    $id = '[A-Za-z_$][\w$]*'
    $wanted = $Name
    $fromBranch = $false
    # A chain of aliases ends at the Bun primitives it, test or describe. A
    # bound makes a cycle or a generated file fail closed instead of hanging.
    for ($depth = 0; $depth -le 8; $depth++) {
        $line = Get-ClaudishDeclarationLine -Text $Text -Name $wanted
        if ($null -eq $line) { return $false }
        $aliasOnly = [regex]::Match($line, '^(?<alias>' + $id + ')\s*;?\s*$')
        if ($aliasOnly.Success) {
            $alias = $aliasOnly.Groups['alias'].Value
            if (@('it', 'test', 'describe') -ccontains $alias) { return $fromBranch }
            $wanted = $alias
            continue
        }
        # Either arm can carry .skip. The rule is ONE, whichever arm it is:
        # Windows-only = skipped wherever this is NOT Windows. That gives
        #   skip on NO  + condition NOT negated   (platform === "win32" ? it : it.skip)
        #   skip on YES + condition IS negated    (platform !== "win32" ? it.skip : it)
        # The two mirror cases are skipped ON Windows and must NOT be listed.
        $arm = '(?<yes>' + $id + ')(?<yesSkip>\.skip)?\s*:\s*(?<no>' + $id + ')(?<noSkip>\.skip)?'
        $ternary = [regex]::Match($line, '^(?<condition>[^?]*)\?\s*' + $arm + '\s*;?\s*$')
        if (-not $ternary.Success) { return $false }
        $yesSkip = $ternary.Groups['yesSkip'].Success
        $noSkip = $ternary.Groups['noSkip'].Success
        # Exactly ONE arm carries .skip: both = always skipped, none = never.
        if ($yesSkip -eq $noSkip) { return $false }
        $condition = $ternary.Groups['condition'].Value.Trim()
        # A platform flag defined in this file is followed, bounded. Its
        # right-hand side is the expression that names the platform.
        for ($hop = 0; $hop -le 8 -and $condition -match ('^' + $id + '$'); $hop++) {
            $resolved = Get-ClaudishDeclarationLine -Text $Text -Name $condition
            if ($null -eq $resolved) { return $false }
            $condition = $resolved -replace ';\s*$', ''
        }
        if ($condition -notmatch '(?i:win32)') { return $false }
        $negated = $condition -match (Get-ClaudishNegationPattern)
        # skip on YES + NOT negated  => skipped ON Windows (not Windows-only).
        # skip on NO  + negated      => skipped ON Windows (not Windows-only).
        if ($yesSkip -and -not $negated) { return $false }
        if ($noSkip -and $negated) { return $false }
        $yes = $ternary.Groups['yes'].Value
        $no = $ternary.Groups['no'].Value
        # The two arms must name the SAME primitive (it / test / describe), or
        # the same local alias; a mixed it/test pair is a different test count.
        if ($yes -cne $no) { return $false }
        if (@('it', 'test', 'describe') -ccontains $yes) { return $true }
        $fromBranch = $true
        $wanted = $yes
    }
    return $false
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
    if (-not $decl.Success) { return $false }
    $gated = $false
    $declLine = $decl.Groups['line'].Value
    # A ternary gate is adjudicated by the file-wide resolver, never by the
    # line net: the resolver resolves the local flag and reads which arm
    # carries .skip. The line net's job is only to FIND candidate ternaries.
    if ($declLine -match '\?\s*[A-Za-z_$][\w$]*(?:\.skip)?\s*:\s*[A-Za-z_$][\w$]*(?:\.skip)?') {
        $gated = Test-ClaudishBunTernary -Text $Text -Name $Entry.Group
    } else {
        foreach ($pat in $markers.bun) {
            # The marker begins with the METHOD (.skipIf / .runIf ...); the
            # declaration captures only the right-hand side of "=", so the
            # method is the start of that line, not something preceded by a
            # callee name.
            if ($declLine -match ('^(?:describe|test|it|suite)' + $pat)) { $gated = $true }
        }
    }
    if (-not $gated) { return $false }
    # NOT anchored at the line start: a describe title is written after the
    # alias with indentation, and two titles may sit on one line in a compact
    # fixture - the report compares the SET of titles, never their layout.
    $called = @([regex]::Matches($Text, [regex]::Escape($Entry.Group) + '\s*\(\s*(["''])(.*?)\1') |
        ForEach-Object { ConvertTo-ClaudishTitleShape $_.Groups[2].Value } | Sort-Object -Unique)
    $declared = @(@($Entry.Titles) | ForEach-Object { ConvertTo-ClaudishTitleShape $_ } | Sort-Object -Unique)
    # A ternary-gated it runs INSIDE ordinary describes, so its entry opts into
    # the whole file: the report reads every direct file-level suite, while
    # this check proves the alias has at least one call. A ternary describe
    # keeps the ordinary exact-title rule.
    if ($Entry.Scope -eq 'file') {
        if ($called.Count -eq 0 -or $declared.Count -eq 0) { return $false }
        $fileSuites = @([regex]::Matches($Text, '(?m)^\s*describe\s*\(\s*(["''])(.*?)\1') |
            ForEach-Object { ConvertTo-ClaudishTitleShape $_.Groups[2].Value } | Sort-Object -Unique)
        return ($fileSuites.Count -gt 0 -and @(Compare-Object $fileSuites $declared).Count -eq 0)
    }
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
    param([string]$XmlPath, [string[]]$Titles, [string]$Scope, [string]$File)
    if (-not $XmlPath -or -not (Test-Path -LiteralPath $XmlPath)) {
        return @{ Passed = 0; Skipped = 0; Failed = 0; Group = @(); Other = @('WINDOWS-ONLY-GROUP: no JUnit report was written - the run produced no verdict') }
    }
    [xml]$doc = [System.IO.File]::ReadAllText($XmlPath)
    $wanted = @($Titles | ForEach-Object { ConvertTo-ClaudishTitleShape $_ })
    $passed = 0; $skipped = 0; $failed = 0; $verdictLines = @()
    $fileKey = ([string]$File).Replace('/', '\')
    if ($Scope -eq 'file') {
        # Match the file suite by NAME only: bun repeats the file attribute on
        # every nested describe, so matching it too would count tests twice.
        $roots = @($doc.SelectNodes('//testsuite') | Where-Object {
            (([string]$_.name).Replace('/', '\')) -eq $fileKey
        })
        # Bun nests a file's describes in its file suite. Read ALL descendants:
        # counting direct testcase children alone would hide the gated test.
        $cases = @($roots | ForEach-Object { @($_.SelectNodes('.//testcase')) })
        foreach ($tc in $cases) {
            $name = [string]$tc.name
            if ($tc.SelectSingleNode('failure') -or $tc.SelectSingleNode('error')) { $failed++; $v = 'FAILED' }
            elseif ($tc.SelectSingleNode('skipped')) { $skipped++; $v = 'SKIPPED' }
            else { $passed++; $v = 'PASSED' }
            $verdictLines += ('{0} {1} :: {2}' -f $v, $tc.classname, $name)
        }
        return @{ Passed = $passed; Skipped = $skipped; Failed = $failed; Group = $verdictLines; Other = @() }
    }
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
