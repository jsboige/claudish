# The readers of #1918, pinned against real and broken fixtures (#1918).
#
# The CI leg (scripts/tests/ci-windows-only.ps1) is only useful if its three
# instruments are themselves under test:
#   - the MARKER net: it decides what "a Windows-only group" is, so the
#     DIRECTION of a skip is the whole question - a group skipped ON Windows
#     runs on every other CI lane and must never be listed;
#   - the GROUP liveness check: a manifest entry that points at a renamed
#     class or alias selects nothing, and a zero reads as coverage;
#   - the VERDICT readers: a short (-q) run prints no per-test line, and a
#     JUnit report names a suite by its describe title - both must read as
#     "not seen", never as "passed".
#
# Everything runs from in-memory fixtures or $TestDrive: no bun, no pytest and
# no network are needed, and nothing here touches a live service, so the file
# belongs in a rest leg on BOTH interpreters (ci-suites.ps1).
#
# Pure ASCII on purpose (no BOM needed, see encoding-bom.Tests.ps1).
Describe 'Windows-only test manifest - markers and group liveness (#1918)' {
    BeforeAll {
        . (Join-Path $PSScriptRoot 'windows-only-tests.ps1')
        $script:Markers = Get-ClaudishWindowsOnlyMarkers
        $script:Entries = @(Get-ClaudishWindowsOnlyTests)
        $script:RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot '../..')).Path
        $script:RealPy = [System.IO.File]::ReadAllText(
            (Join-Path $script:RepoRoot 'scripts/tests/test_iis49_hold_probe.py'))
        $script:RealTs = [System.IO.File]::ReadAllText(
            (Join-Path $script:RepoRoot 'packages/cli/src/channel/child-env.test.ts'))
        $script:RealTernary = [System.IO.File]::ReadAllText(
            (Join-Path $script:RepoRoot 'packages/cli/src/team-failure-details.test.ts'))
        # A function, not a scriptblock variable: Pester runs a BeforeAll and
        # its It in different scopes, and a helper kept in a local function
        # disappears between them (measured 17/12, #1784) - script: scope.
        $script:HitsMarker = {
            param([string]$Kind, [string]$Text)
            return ($null -ne (Find-ClaudishWindowsOnlyMarker -Kind $Kind -Text $Text))
        }
    }

    It 'declares one pytest entry and two bun entries, each with a reason' {
        @($script:Entries | Where-Object { $_.Kind -eq 'pytest' }).Count | Should -Be 1
        @($script:Entries | Where-Object { $_.Kind -eq 'bun' }).Count | Should -Be 2
        foreach ($e in $script:Entries) {
            $e.Reason | Should -Not -BeNullOrEmpty
            $e.File | Should -Not -BeNullOrEmpty
            $e.Group | Should -Not -BeNullOrEmpty
            Test-Path -LiteralPath (Join-Path $script:RepoRoot $e.File) | Should -BeTrue
        }
    }

    It 'excludes its own instrument files from the scan' {
        $self = @(Get-ClaudishWindowsOnlyInstrumentFiles)
        ($self -contains 'scripts/tests/windows-only-tests.ps1') | Should -BeTrue
        # The one that matches a scan filter today: a *.py under scripts/.
        ($self -contains 'scripts/tests/test_windows_only_manifest.py') | Should -BeTrue
        foreach ($f in $self) {
            Test-Path -LiteralPath (Join-Path $script:RepoRoot $f) | Should -BeTrue -Because "an exclusion that names no file hides nothing ($f)"
        }
    }

    It 'sees a pytest group skipped unless Windows <Text>' -TestCases @(
        @{ Text = '@unittest.skipUnless(IS_WIN, "kernel32")' }
        @{ Text = '@unittest.skipUnless(sys.platform == "win32", "w")' }
        @{ Text = '@unittest.skipIf(not IS_WIN, "w")' }
        @{ Text = '@unittest.skipIf(!IS_WIN, "w")' }
        @{ Text = '@pytest.mark.skipif(sys.platform != "win32", reason="w")' }
        @{ Text = '@pytest.mark.skipif(sys.platform <> "nt", reason="w")' }
    ) {
        (& $script:HitsMarker 'pytest' $Text) | Should -BeTrue
    }

    # The DIRECTION pins: each of these runs on ubuntu-latest already, so
    # listing it would make the Windows leg run a POSIX group and would name
    # it "Windows-only" in the manifest - the exact drift the guard forbids.
    It 'ignores a pytest group that is skipped ON Windows <Text>' -TestCases @(
        @{ Text = '@unittest.skipIf(IS_WIN, "posix only")' }
        @{ Text = '@unittest.skipIf(sys.platform == "win32", "posix only")' }
        @{ Text = '@unittest.skipUnless(IS_POSIX, "posix only")' }
        @{ Text = '@unittest.skipUnless(sys.platform != "win32", "w")' }
        @{ Text = '@unittest.skipIf(IS_POSIX, "not on linux or win32")' }
    ) {
        (& $script:HitsMarker 'pytest' $Text) | Should -BeFalse
    }

    It 'sees a bun group gated to run on Windows only <Text>' -TestCases @(
        @{ Text = 'const win32Only = describe.skipIf(process.platform !== "win32");' }
        @{ Text = 'const win32Only = describe.skipIf(process.platform != "win32");' }
        @{ Text = 'const win32Only = describe.skipIf(!isWindows);' }
        @{ Text = 'describe.runIf(isWindows)' }
        @{ Text = 'const itWin32 = process.platform === "win32" ? it : it.skip;' }
        @{ Text = 'const testWin32 = process.platform === "win32" ? test : test.skip;' }
        @{ Text = 'const describeWin32 = process.platform === "win32" ? describe : describe.skip;' }
        @{ Text = 'const itWin32 = isWindows ? it : it.skip; const isWindows = process.platform === "win32";' }
        @{ Text = 'const localIt = it; const itWin32 = process.platform === "win32" ? localIt : localIt.skip;' }
        @{ Text = 'const flag = process.platform === "win32"; const itWin32 = flag ? it : it.skip;' }
        @{ Text = 'const flag = process.platform === "win32"; const localIt = it; const itWin32 = flag ? localIt : localIt.skip;' }
        # The .skip on the YES arm: Windows-only when the condition is NOT
        # Windows (blind until the review of #1949, 24/12).
        @{ Text = 'const itWin32 = process.platform !== "win32" ? it.skip : it;' }
        @{ Text = 'const testWin32 = process.platform != "win32" ? test.skip : test;' }
        @{ Text = 'const notWin32 = process.platform !== "win32"; const itWin32 = notWin32 ? it.skip : it;' }
        @{ Text = 'const localIt = it; const notWin32 = process.platform !== "win32"; const itWin32 = notWin32 ? localIt.skip : localIt;' }
    ) {
        (& $script:HitsMarker 'bun' $Text) | Should -BeTrue
    }

    It 'ignores a bun group that is skipped ON Windows <Text>' -TestCases @(
        @{ Text = 'const posixOnly = describe.skipIf(process.platform === "win32");' }
        @{ Text = 'const posixOnly = describe.skipIf(isWindows);' }
        @{ Text = 'describe.runIf(!isWindows)' }
        @{ Text = 'describe.runIf(process.platform !== "win32")' }
        @{ Text = 'const posixOnly = process.platform !== "win32" ? it : it.skip;' }
        @{ Text = 'const posixOnly = process.platform === "win32" ? it.skip : it;' }
        @{ Text = 'const unrelated = isEnabled ? it : it.skip;' }
        # The same reversed spelling, read the other way round: a POSITIVE
        # condition on the YES arm's .skip skips ON Windows.
        @{ Text = 'const isWin32 = process.platform === "win32"; const posixOnly = isWin32 ? it.skip : it;' }
        @{ Text = 'const posixOnly = process.platform !== "win32" ? it.skip : test;' }
        @{ Text = 'const linuxOnly = process.platform !== "linux" ? it.skip : it;' }
    ) {
        (& $script:HitsMarker 'bun' $Text) | Should -BeFalse
    }

    It 'reads all three live groups of this tree as declared through a marker' {
        $py = @($script:Entries | Where-Object { $_.Kind -eq 'pytest' })[0]
        $bun = @($script:Entries | Where-Object { $_.Group -eq 'win32Only' })[0]
        $ternary = @($script:Entries | Where-Object { $_.Group -eq 'itWin32' })[0]
        (Test-ClaudishWindowsOnlyGroup -Entry $py -Text $script:RealPy) | Should -BeTrue
        (Test-ClaudishWindowsOnlyGroup -Entry $bun -Text $script:RealTs) | Should -BeTrue
        (Test-ClaudishWindowsOnlyGroup -Entry $ternary -Text $script:RealTernary) | Should -BeTrue
    }

    It 'pins the real team-failure-details file, not only a fabricated ternary' {
        $script:RealTernary | Should -Match 'const itWin32 = process\.platform === "win32" \? it : it\.skip;'
        $script:RealTernary | Should -Match 'itWin32\("no claudish anywhere on PATH'
        $script:Entries.File | Should -Contain 'packages/cli/src/team-failure-details.test.ts'
    }

    It 'accepts it, test and describe ternaries, through a local alias' {
        $cases = @(
            @{ Name = 'itWin32'; Text = 'const itWin32 = process.platform === "win32" ? it : it.skip;' }
            @{ Name = 'testWin32'; Text = 'const testWin32 = process.platform === "win32" ? test : test.skip;' }
            @{ Name = 'describeWin32'; Text = 'const describeWin32 = process.platform === "win32" ? describe : describe.skip;' }
            @{ Name = 'itWin32'; Text = 'const isWindows = process.platform === "win32"; const itWin32 = isWindows ? it : it.skip;' }
            @{ Name = 'itWin32'; Text = 'const isWindows = process.platform === "win32"; const base = it; const alias = base; const itWin32 = isWindows ? alias : alias.skip;' }
            @{ Name = 'itWin32'; Text = 'const flag = process.platform === "win32"; const itWin32 = flag ? it : it.skip;' }
        )
        foreach ($case in $cases) {
            (Test-ClaudishBunTernary -Text $case.Text -Name $case.Name) | Should -BeTrue -Because $case.Text
        }
    }

    It 'refuses an undefined, reversed, negated or mismatched ternary' {
        $cases = @(
            'const itWin32 = isWindows ? missing : missing.skip;',
            'const itWin32 = isWindows ? it.skip : it;',
            'const itWin32 = !isWindows ? it : it.skip;',
            'const itWin32 = process.platform !== "win32" ? it : it.skip;',
            'const itWin32 = isWindows ? it : test.skip;',
            'const itWin32 = isEnabled ? it : it.skip;'
        )
        foreach ($text in $cases) {
            (Test-ClaudishBunTernary -Text $text -Name 'itWin32') | Should -BeFalse -Because $text
        }
    }

    It 'reads a ternary whose skip arm is the YES arm by its condition, not by its spelling' {
        # Review of #1949 (24/12): `!== "win32" ? it.skip : it` is Windows-only
        # and was invisible - the resolver accepted the .skip on the NO arm
        # only. Windows-only = skipped wherever this is NOT Windows.
        $cases = @(
            @{ Name = 'itWin32'; Text = 'const itWin32 = process.platform !== "win32" ? it.skip : it;'; Wanted = $true }
            @{ Name = 'itWin32'; Text = 'const notWin32 = process.platform !== "win32"; const itWin32 = notWin32 ? it.skip : it;'; Wanted = $true }
            @{ Name = 'itWin32'; Text = 'const localIt = it; const notWin32 = process.platform !== "win32"; const itWin32 = notWin32 ? localIt.skip : localIt;'; Wanted = $true }
            @{ Name = 'itWin32'; Text = 'const isWin32 = process.platform === "win32"; const itWin32 = isWin32 ? it.skip : it;'; Wanted = $false }
            @{ Name = 'itWin32'; Text = 'const itWin32 = process.platform === "win32" ? it.skip : it;'; Wanted = $false }
        )
        foreach ($case in $cases) {
            (Test-ClaudishBunTernary -Text $case.Text -Name $case.Name) | Should -Be $case.Wanted -Because $case.Text
        }
    }

    It 'refuses a renamed pytest class' {
        $py = @($script:Entries | Where-Object { $_.Kind -eq 'pytest' })[0]
        $mutant = $script:RealPy -replace 'class WindowsOnlyTests\b', 'class RenamedTests'
        (Test-ClaudishWindowsOnlyGroup -Entry $py -Text $mutant) | Should -BeFalse
    }

    It 'refuses a pytest class whose decorator is gone' {
        $py = @($script:Entries | Where-Object { $_.Kind -eq 'pytest' })[0]
        $mutant = $script:RealPy -replace '@unittest\.skipUnless\(IS_WIN, [^\n]*', 'class Holder(object):'
        $mutant | Should -Not -Be $script:RealPy
        (Test-ClaudishWindowsOnlyGroup -Entry $py -Text $mutant) | Should -BeFalse
    }

    It 'refuses a renamed bun alias' {
        $bun = @($script:Entries | Where-Object { $_.Group -eq 'win32Only' })[0]
        $mutant = $script:RealTs -replace 'const win32Only =', 'const otherName ='
        (Test-ClaudishWindowsOnlyGroup -Entry $bun -Text $mutant) | Should -BeFalse
    }

    It 'refuses a bun alias whose platform gate was removed' {
        $bun = @($script:Entries | Where-Object { $_.Group -eq 'win32Only' })[0]
        $mutant = $script:RealTs -replace 'describe\.skipIf\(process\.platform !== "win32"\)', 'describe'
        $mutant | Should -Not -Be $script:RealTs
        (Test-ClaudishWindowsOnlyGroup -Entry $bun -Text $mutant) | Should -BeFalse
    }

    It 'refuses a changed describe title, and an extra title under the same alias' {
        $bun = @($script:Entries | Where-Object { $_.Group -eq 'win32Only' })[0]
        $changed = $script:RealTs -replace 'shim is reached by bare name', 'shim was reached by bare name'
        (Test-ClaudishWindowsOnlyGroup -Entry $bun -Text $changed) | Should -BeFalse
        $extra = $script:RealTs + "`nwin32Only(`"a second title`", () => {});`n"
        (Test-ClaudishWindowsOnlyGroup -Entry $bun -Text $extra) | Should -BeFalse
    }

    It 'compares titles by shape, so an ASCII manifest matches an em-dash report' {
        $bun = @($script:Entries | Where-Object { $_.Group -eq 'win32Only' })[0]
        $manifest = ConvertTo-ClaudishTitleShape $bun.Titles[0]
        $report = ConvertTo-ClaudishTitleShape ("childEnv $([char]0x2014) a ``.cmd`` shim is reached by bare name")
        $manifest | Should -Be $report
        # The manifest file itself must stay ASCII: a byte that needs decoding
        # would be read as cp1252 by Windows PowerShell 5.1 (#519).
        $manifest | Should -Match '^[\x20-\x7e]+$'
    }
}

Describe 'Windows-only test manifest - verdict readers (#1918)' {
    BeforeAll {
        . (Join-Path $PSScriptRoot 'windows-only-tests.ps1')
        $script:PyTitles = @()
        $script:BunEntry = @(@(Get-ClaudishWindowsOnlyTests) | Where-Object { $_.Group -eq 'win32Only' })[0]
        $script:TernaryEntry = @(@(Get-ClaudishWindowsOnlyTests) | Where-Object { $_.Group -eq 'itWin32' })[0]
        $script:PyLines = @(
            'scripts/tests/test_iis49_hold_probe.py::WindowsOnlyTests::test_a PASSED       [ 50%]',
            'scripts/tests/test_iis49_hold_probe.py::WindowsOnlyTests::test_b FAILED       [100%]',
            'scripts/tests/test_iis49_hold_probe.py::LazyLoadTests::test_c SKIPPED (POSIX)',
            'FAILED scripts/tests/test_iis49_hold_probe.py::WindowsOnlyTests::test_b - AssertionError: nope',
            '======================== 1 failed, 1 passed in 7.8s ========================'
        )
    }

    It 'counts the pytest group once per test, ignoring the other groups' {
        $v = Read-ClaudishPytestGroup -Lines $script:PyLines -Group 'WindowsOnlyTests'
        $v.Passed | Should -Be 1
        $v.Failed | Should -Be 1
        $v.Skipped | Should -Be 0
        @($v.Group).Count | Should -Be 2
    }

    It 'does not count a summary repeat of the same test twice' {
        $v = Read-ClaudishPytestGroup -Lines $script:PyLines -Group 'WindowsOnlyTests'
        @($v.Group | Where-Object { $_ -like '*test_b*' }).Count | Should -Be 1
    }

    It 'names the group on each per-test line, not a mangled accumulator' {
        # The measured bug: a local named $group IS the parameter $Group
        # (PowerShell names are case-insensitive), so the printed lines lost
        # the class name and grew into one run-on string (23/12).
        $v = Read-ClaudishPytestGroup -Lines $script:PyLines -Group 'WindowsOnlyTests'
        @($v.Group)[0] | Should -Match '^PASSED WindowsOnlyTests::test_a$'
    }

    It 'reads a short (-q) run as no verdict at all, never as a green group' {
        $v = Read-ClaudishPytestGroup -Lines @('9 passed in 7.8s') -Group 'WindowsOnlyTests'
        $v.Passed | Should -Be 0
        $v.Failed | Should -Be 0
        $v.Skipped | Should -Be 0
    }

    It 'counts a skipped test of the group as skipped, not as passed' {
        $v = Read-ClaudishPytestGroup -Lines @(
            'f.py::WindowsOnlyTests::test_a PASSED [ 50%]',
            'f.py::WindowsOnlyTests::test_b SKIPPED [100%]',
            'SKIPPED [1] f.py:12: kernel32 only'
        ) -Group 'WindowsOnlyTests'
        $v.Passed | Should -Be 1
        $v.Skipped | Should -Be 1
    }

    It 'reads only the suites named by the manifest, once per test' {
        $bun = $script:BunEntry
        # Single quotes: in a double-quoted string a backtick is the escape
        # character, and this title carries two of them in the source.
        $title = 'childEnv - a `.cmd` shim is reached by bare name'
        $xml = @"
<testsuites name="bun test" tests="4" failures="0" skipped="1">
  <testsuite name="packages\cli\src\channel\child-env.test.ts" tests="4">
    <testcase name="through a variable spelled Path" classname="$title" />
    <testcase name="through a variable spelled PATH" classname="$title" />
    <testcase name="a test of another group" classname="childEnv - the path reaches the child" />
    <testcase name="a fourth test" classname="childEnv - the path reaches the child" />
  </testsuite>
  <testsuite name="$title" tests="2" failures="0" skipped="1">
    <testcase name="through a variable spelled Path" classname="$title" />
    <testcase name="through a variable spelled PATH" classname="$title"><skipped /></testcase>
  </testsuite>
  <testsuite name="childEnv - the path reaches the child" tests="2">
    <testcase name="a test of another group" classname="childEnv - the path reaches the child" />
    <testcase name="a fourth test" classname="childEnv - the path reaches the child" />
  </testsuite>
</testsuites>
"@
        $path = Join-Path $TestDrive 'junit.xml'
        # WriteAllText: Set-Content adds a BOM under 5.1, which is not what
        # bun writes and would test a reader against a file bun never made.
        [System.IO.File]::WriteAllText($path, $xml, [System.Text.UTF8Encoding]::new($false))
        $v = Read-ClaudishBunGroup -XmlPath $path -Titles @($bun.Titles)
        $v.Passed | Should -Be 1
        $v.Skipped | Should -Be 1
        $v.Failed | Should -Be 0
        @($v.Group).Count | Should -Be 2
    }

    It 'reads a failure element as a failed test' {
        $title = 'childEnv - a `.cmd` shim is reached by bare name'
        $xml = @"
<testsuites><testsuite name="$title" tests="1" failures="1">
  <testcase name="through a variable spelled PATH" classname="$title"><failure message="boom" /></testcase>
</testsuite></testsuites>
"@
        $path = Join-Path $TestDrive 'junit-fail.xml'
        [System.IO.File]::WriteAllText($path, $xml, [System.Text.UTF8Encoding]::new($false))
        $v = Read-ClaudishBunGroup -XmlPath $path -Titles @($script:BunEntry.Titles)
        $v.Passed | Should -Be 0
        $v.Failed | Should -Be 1
    }

    It 'reads a whole ternary-gated file, including its nested gated test' {
        $xml = @'
<testsuites name="bun test" tests="12" failures="0" skipped="0">
  <testsuite name="packages\cli\src\team-failure-details.test.ts" file="packages/cli/src/team-failure-details.test.ts" tests="12">
    <testsuite name="#538 failureDetails" tests="3">
      <testcase name="first" classname="#538 failureDetails" />
      <testcase name="second" classname="#538 failureDetails" />
      <testcase name="third" classname="#538 failureDetails" />
    </testsuite>
    <testsuite name="#538 formatTeamResult renders failure details" tests="5">
      <testcase name="five unit cases" classname="#538 formatTeamResult renders failure details" />
    </testsuite>
    <testsuite name="#538 runModels settles with true values before publishing" tests="3">
      <testcase name="three spawn cases" classname="#538 runModels settles with true values before publishing" />
    </testsuite>
    <testsuite name="#646 win32 executable resolution" tests="1">
      <testcase name="no claudish anywhere on PATH" classname="#646 win32 executable resolution" />
    </testsuite>
  </testsuite>
</testsuites>
'@
        $path = Join-Path $TestDrive 'junit-ternary-file.xml'
        [System.IO.File]::WriteAllText($path, $xml, [System.Text.UTF8Encoding]::new($false))
        $v = Read-ClaudishBunGroup -XmlPath $path -Titles @($script:TernaryEntry.Titles) -Scope 'file' -File $script:TernaryEntry.File
        $v.Passed | Should -Be 6
        $v.Skipped | Should -Be 0
        @($v.Group | Where-Object { $_ -like '*no claudish anywhere on PATH*' }).Count | Should -Be 1
    }

    It 'a file-scoped reader reports a skipped gated test as skipped, not green' {
        $xml = @'
<testsuites><testsuite name="packages\cli\src\team-failure-details.test.ts" file="packages/cli/src/team-failure-details.test.ts">
  <testsuite name="#646 win32 executable resolution"><testcase name="gated" classname="#646 win32 executable resolution"><skipped /></testcase></testsuite>
</testsuite></testsuites>
'@
        $path = Join-Path $TestDrive 'junit-ternary-skipped.xml'
        [System.IO.File]::WriteAllText($path, $xml, [System.Text.UTF8Encoding]::new($false))
        $v = Read-ClaudishBunGroup -XmlPath $path -Titles @($script:TernaryEntry.Titles) -Scope 'file' -File $script:TernaryEntry.File
        $v.Passed | Should -Be 0
        $v.Skipped | Should -Be 1
    }

    It 'reads a missing report as no verdict, with a reason printed' {
        $v = Read-ClaudishBunGroup -XmlPath (Join-Path $TestDrive 'no-such-report.xml') -Titles @($script:BunEntry.Titles)
        $v.Passed | Should -Be 0
        @($v.Other).Count | Should -BeGreaterOrEqual 1
        @($v.Other)[0] | Should -Match 'no JUnit report'
    }
}

Describe 'Windows-only test manifest - the runner, from a child interpreter (#1918)' {
    BeforeAll {
        $script:RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot '../..')).Path
        $script:Runner = Join-Path $script:RepoRoot 'scripts/tests/ci-windows-only.ps1'
        $script:Exe = (Get-Process -Id $PID).Path
        # One scratch root per test, with the two files the manifest names
        # copied in: the guard reads the TREE, so a scratch root is the only
        # way to make it red without touching the checkout - and a copy that
        # carries exactly the listed groups must stay GREEN, which is the
        # control that tells a red witness from a guard that is always red.
        $script:NewScratch = {
            param([string]$Name)
            $root = Join-Path $TestDrive $Name
            foreach ($rel in @('scripts/tests', 'packages/cli/src/channel', 'packages/cli/src')) {
                New-Item -ItemType Directory -Path (Join-Path $root $rel) -Force | Out-Null
            }
            foreach ($rel in @('scripts/tests/test_iis49_hold_probe.py', 'packages/cli/src/channel/child-env.test.ts', 'packages/cli/src/team-failure-details.test.ts')) {
                Copy-Item -LiteralPath (Join-Path $script:RepoRoot $rel) -Destination (Join-Path $root $rel)
            }
            # The runner loads its manifest beside itself: each scratch root
            # needs its own copy before a test mutates the manifest.
            Copy-Item -LiteralPath $script:Runner -Destination (Join-Path $root 'scripts/tests/ci-windows-only.ps1')
            Copy-Item -LiteralPath (Join-Path $script:RepoRoot 'scripts/tests/windows-only-tests.ps1') -Destination (Join-Path $root 'scripts/tests/windows-only-tests.ps1')
            return $root
        }
        $script:InvokeRunner = {
            param([string]$Root, [string[]]$Extra)
            # Continue, locally: a child's stderr line is an ErrorRecord under
            # 2>&1, and a Stop preference would turn a RED witness into a
            # thrown error before its exit code is read.
            $runner = Join-Path $Root 'scripts/tests/ci-windows-only.ps1'
            if (-not (Test-Path -LiteralPath $runner)) { $runner = $script:Runner }
            $ErrorActionPreference = 'Continue'
            $out = & $script:Exe -NoProfile -ExecutionPolicy Bypass -File $runner -Root $Root @Extra 2>&1 |
                ForEach-Object { "$_" }
            return @{ Code = $LASTEXITCODE; Text = ($out -join "`n") }
        }
    }

    It 'lists all three entries from the real tree, under the interpreter that runs this suite' {
        $r = & $script:InvokeRunner $script:RepoRoot @('-ListOnly')
        $r.Code | Should -Be 0 -Because $r.Text
        $r.Text | Should -Match 'test_iis49_hold_probe\.py'
        $r.Text | Should -Match 'child-env\.test\.ts'
        $r.Text | Should -Match 'team-failure-details\.test\.ts'
    }

    It 'is green on the real tree and prints how much it scanned' {
        $r = & $script:InvokeRunner $script:RepoRoot @('-CheckOnly')
        $r.Code | Should -Be 0 -Because $r.Text
        $r.Text | Should -Match 'WINDOWS-ONLY-GUARD: OK'
        $m = [regex]::Match($r.Text, '(\d+) file\(s\) scanned')
        $m.Success | Should -BeTrue -Because 'a guard that prints no scan size cannot be told from a blind one'
        [int]$m.Groups[1].Value | Should -BeGreaterThan 0
    }

    It 'is green on a scratch tree that carries exactly the three listed groups (the control of the red witnesses)' {
        $root = & $script:NewScratch 'control'
        $r = & $script:InvokeRunner $root @('-CheckOnly')
        $r.Code | Should -Be 0 -Because $r.Text
        $r.Text | Should -Match 'WINDOWS-ONLY-GUARD: OK'
        $r.Text | Should -Match '3 file\(s\) with a Windows-only marker'
    }

    It 'goes red when the real ternary group is copied but left out of the manifest' {
        $root = & $script:NewScratch 'unlisted-ternary'
        # Remove the entry through its exact anchors, preserving the other two.
        $source = ([System.IO.File]::ReadAllText((Join-Path $script:RepoRoot 'scripts/tests/windows-only-tests.ps1'))) -replace "`r`n", "`n"
        $lines = @($source -split "`n")
        $start = -1; $end = -1
        for ($i = 0; $i -lt $lines.Count; $i++) {
            if ($lines[$i].Contains("File   = 'packages/cli/src/team-failure-details.test.ts'")) {
                $start = $i - 2
                for ($j = $i; $j -lt $lines.Count; $j++) {
                    if ($lines[$j] -match '^        \}\s*$') { $end = $j; break }
                }
                break
            }
        }
        ($start -ge 0 -and $end -gt $start) | Should -BeTrue -Because 'the mutation must really remove the entry'
        $mutant = ((@($lines[0..($start - 1)]) + @($lines[($end + 1)..($lines.Count - 1)])) -join "`n")
        [System.IO.File]::WriteAllText((Join-Path $root 'scripts/tests/windows-only-tests.ps1'), $mutant, [System.Text.UTF8Encoding]::new($false))
        $r = & $script:InvokeRunner $root @('-CheckOnly')
        $r.Code | Should -Be 1 -Because $r.Text
        $r.Text | Should -Match 'UNLISTED Windows-only group in packages/cli/src/team-failure-details\.test\.ts'
    }

    It 'goes red on a stale ternary entry when its gate is removed' {
        $root = & $script:NewScratch 'stale-ternary'
        $f = Join-Path $root 'packages/cli/src/team-failure-details.test.ts'
        $text = [System.IO.File]::ReadAllText($f) -replace 'const itWin32 = process\.platform === "win32" \? it : it\.skip;', 'const itWin32 = it;'
        [System.IO.File]::WriteAllText($f, $text, [System.Text.UTF8Encoding]::new($false))
        $r = & $script:InvokeRunner $root @('-CheckOnly')
        $r.Code | Should -Be 1 -Because $r.Text
        $r.Text | Should -Match 'STALE entry packages/cli/src/team-failure-details\.test\.ts'
    }

    It 'goes red on a scratch tree carrying the negated reversed ternary, unlisted <Form>' -TestCases @(
        @{ Form = 'inline'; Gate = 'const itWin = process.platform !== "win32" ? it.skip : it;' }
        @{ Form = 'through a local flag'; Gate = 'const notWin32 = process.platform !== "win32"; const itWin = notWin32 ? it.skip : it;' }
    ) {
        $root = & $script:NewScratch ('reversed-' + ($Form -replace '[^a-z]', '-'))
        $f = Join-Path $root 'packages/cli/src/team-reversed-gate.test.ts'
        # A plain describe around the gated call: the shape a real file has.
        [System.IO.File]::WriteAllText($f, ("import { describe, it } from 'bun:test';`n" + $Gate + "`n" +
                "describe(`"a plain describe`", () => {`n  itWin(`"a gated test`", () => {});`n});`n"),
            [System.Text.UTF8Encoding]::new($false))
        $r = & $script:InvokeRunner $root @('-CheckOnly')
        $r.Code | Should -Be 1 -Because $r.Text
        $r.Text | Should -Match 'UNLISTED Windows-only group in packages/cli/src/team-reversed-gate\.test\.ts'
    }

    It 'stays green when the listed ternary group is rewritten to the reversed spelling' {
        # Seen by the scan is one thing; LIVE under its entry is another: the
        # entry itWin32 must not turn STALE under `notWin32 ? it.skip : it`.
        $root = & $script:NewScratch 'reversed-live'
        $f = Join-Path $root 'packages/cli/src/team-failure-details.test.ts'
        $before = [System.IO.File]::ReadAllText($f)
        $text = $before -replace 'const itWin32 = process\.platform === "win32" \? it : it\.skip;',
            'const notWin32 = process.platform !== "win32"; const itWin32 = notWin32 ? it.skip : it;'
        $text | Should -Not -Be $before -Because 'the rewrite must really change the gate'
        [System.IO.File]::WriteAllText($f, $text, [System.Text.UTF8Encoding]::new($false))
        $r = & $script:InvokeRunner $root @('-CheckOnly')
        $r.Code | Should -Be 0 -Because $r.Text
        $r.Text | Should -Match 'WINDOWS-ONLY-GUARD: OK'
    }

    It 'stays green on a scratch tree carrying a reversed ternary that is skipped ON Windows' {
        # The control of the two red witnesses above: the same arm order with
        # a POSITIVE condition is not a Windows-only group.
        $root = & $script:NewScratch 'reversed-posix'
        $f = Join-Path $root 'packages/cli/src/team-reversed-posix.test.ts'
        [System.IO.File]::WriteAllText($f, ("import { describe, it } from 'bun:test';`n" +
                "const posixOnly = process.platform === `"win32`" ? it.skip : it;`n" +
                "describe(`"a plain describe`", () => {`n  posixOnly(`"a gated test`", () => {});`n});`n"),
            [System.Text.UTF8Encoding]::new($false))
        $r = & $script:InvokeRunner $root @('-CheckOnly')
        $r.Code | Should -Be 0 -Because $r.Text
        $r.Text | Should -Match 'WINDOWS-ONLY-GUARD: OK'
        $r.Text | Should -Match '3 file\(s\) with a Windows-only marker'
    }

    It 'goes red on a scratch tree carrying an unlisted Windows-only group, and on nothing else' {
        $root = & $script:NewScratch 'unlisted'
        $extra = Join-Path $root 'scripts/tests/test_unlisted_win_group.py'
        [System.IO.File]::WriteAllText($extra, (
                "import sys`nimport unittest`n`nIS_WIN = sys.platform == 'win32'`n`n" +
                "@unittest.skipUnless(IS_WIN, 'Windows only')`n" +
                "class UnlistedTests(unittest.TestCase):`n" +
                "    def test_nothing(self):`n        self.assertTrue(True)`n"),
            [System.Text.UTF8Encoding]::new($false))
        $r = & $script:InvokeRunner $root @('-CheckOnly')
        $r.Code | Should -Be 1 -Because $r.Text
        $r.Text | Should -Match 'UNLISTED Windows-only group in scripts/tests/test_unlisted_win_group\.py'
        $r.Text | Should -Match 'Get-ClaudishWindowsOnlyTests'
        # One guard failure, not a pile: the two listed entries stay green.
        @([regex]::Matches($r.Text, 'WINDOWS-ONLY-GUARD: ')).Count | Should -Be 1
    }

    It 'goes red on a scratch tree whose entry lost its marker, and on nothing else' {
        $root = & $script:NewScratch 'stale'
        $f = Join-Path $root 'scripts/tests/test_iis49_hold_probe.py'
        [System.IO.File]::WriteAllText($f, "def test_plain():`n    assert True`n", [System.Text.UTF8Encoding]::new($false))
        $r = & $script:InvokeRunner $root @('-CheckOnly')
        $r.Code | Should -Be 1 -Because $r.Text
        $r.Text | Should -Match 'STALE entry scripts/tests/test_iis49_hold_probe\.py'
        @([regex]::Matches($r.Text, 'WINDOWS-ONLY-GUARD: ')).Count | Should -Be 1
    }

    It 'goes red on a scratch tree whose listed class was renamed (marker kept, group gone)' {
        $root = & $script:NewScratch 'renamed'
        $f = Join-Path $root 'scripts/tests/test_iis49_hold_probe.py'
        $text = [System.IO.File]::ReadAllText($f) -replace 'class WindowsOnlyTests\b', 'class RenamedTests'
        [System.IO.File]::WriteAllText($f, $text, [System.Text.UTF8Encoding]::new($false))
        $r = & $script:InvokeRunner $root @('-CheckOnly')
        $r.Code | Should -Be 1 -Because $r.Text
        $r.Text | Should -Match "no longer declared through a Windows-only marker"
        @([regex]::Matches($r.Text, 'WINDOWS-ONLY-GUARD: ')).Count | Should -Be 1
    }

    It 'refuses an empty root instead of reporting a green guard' {
        $root = Join-Path $TestDrive 'empty-root'
        New-Item -ItemType Directory -Path $root -Force | Out-Null
        $r = & $script:InvokeRunner $root @('-CheckOnly')
        $r.Code | Should -Not -Be 0 -Because $r.Text
    }
}
