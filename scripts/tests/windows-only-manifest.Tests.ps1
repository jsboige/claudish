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
        # A function, not a scriptblock variable: Pester runs a BeforeAll and
        # its It in different scopes, and a helper kept in a local function
        # disappears between them (measured 17/12, #1784) - script: scope.
        $script:HitsMarker = {
            param([string]$Kind, [string]$Text)
            foreach ($p in $script:Markers[$Kind]) { if ($Text -match $p) { return $true } }
            return $false
        }
    }

    It 'declares one pytest entry and one bun entry, each with a reason' {
        @($script:Entries | Where-Object { $_.Kind -eq 'pytest' }).Count | Should -Be 1
        @($script:Entries | Where-Object { $_.Kind -eq 'bun' }).Count | Should -Be 1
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
    ) {
        (& $script:HitsMarker 'bun' $Text) | Should -BeTrue
    }

    It 'ignores a bun group that is skipped ON Windows <Text>' -TestCases @(
        @{ Text = 'const posixOnly = describe.skipIf(process.platform === "win32");' }
        @{ Text = 'const posixOnly = describe.skipIf(isWindows);' }
        @{ Text = 'describe.runIf(!isWindows)' }
        @{ Text = 'describe.runIf(process.platform !== "win32")' }
    ) {
        (& $script:HitsMarker 'bun' $Text) | Should -BeFalse
    }

    It 'reads the two live groups of this tree as declared through a marker' {
        $py = @($script:Entries | Where-Object { $_.Kind -eq 'pytest' })[0]
        $bun = @($script:Entries | Where-Object { $_.Kind -eq 'bun' })[0]
        (Test-ClaudishWindowsOnlyGroup -Entry $py -Text $script:RealPy) | Should -BeTrue
        (Test-ClaudishWindowsOnlyGroup -Entry $bun -Text $script:RealTs) | Should -BeTrue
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
        $bun = @($script:Entries | Where-Object { $_.Kind -eq 'bun' })[0]
        $mutant = $script:RealTs -replace 'const win32Only =', 'const otherName ='
        (Test-ClaudishWindowsOnlyGroup -Entry $bun -Text $mutant) | Should -BeFalse
    }

    It 'refuses a bun alias whose platform gate was removed' {
        $bun = @($script:Entries | Where-Object { $_.Kind -eq 'bun' })[0]
        $mutant = $script:RealTs -replace 'describe\.skipIf\(process\.platform !== "win32"\)', 'describe'
        $mutant | Should -Not -Be $script:RealTs
        (Test-ClaudishWindowsOnlyGroup -Entry $bun -Text $mutant) | Should -BeFalse
    }

    It 'refuses a changed describe title, and an extra title under the same alias' {
        $bun = @($script:Entries | Where-Object { $_.Kind -eq 'bun' })[0]
        $changed = $script:RealTs -replace 'shim is reached by bare name', 'shim was reached by bare name'
        (Test-ClaudishWindowsOnlyGroup -Entry $bun -Text $changed) | Should -BeFalse
        $extra = $script:RealTs + "`nwin32Only(`"a second title`", () => {});`n"
        (Test-ClaudishWindowsOnlyGroup -Entry $bun -Text $extra) | Should -BeFalse
    }

    It 'compares titles by shape, so an ASCII manifest matches an em-dash report' {
        $bun = @($script:Entries | Where-Object { $_.Kind -eq 'bun' })[0]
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
        $script:BunEntry = @(@(Get-ClaudishWindowsOnlyTests) | Where-Object { $_.Kind -eq 'bun' })[0]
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
            foreach ($rel in @('scripts/tests', 'packages/cli/src/channel')) {
                New-Item -ItemType Directory -Path (Join-Path $root $rel) -Force | Out-Null
            }
            foreach ($rel in @('scripts/tests/test_iis49_hold_probe.py', 'packages/cli/src/channel/child-env.test.ts')) {
                Copy-Item -LiteralPath (Join-Path $script:RepoRoot $rel) -Destination (Join-Path $root $rel)
            }
            return $root
        }
        $script:InvokeRunner = {
            param([string]$Root, [string[]]$Extra)
            # Continue, locally: a child's stderr line is an ErrorRecord under
            # 2>&1, and a Stop preference would turn a RED witness into a
            # thrown error before its exit code is read.
            $ErrorActionPreference = 'Continue'
            $out = & $script:Exe -NoProfile -ExecutionPolicy Bypass -File $script:Runner -Root $Root @Extra 2>&1 |
                ForEach-Object { "$_" }
            return @{ Code = $LASTEXITCODE; Text = ($out -join "`n") }
        }
    }

    It 'lists both entries from the real tree, under the interpreter that runs this suite' {
        $r = & $script:InvokeRunner $script:RepoRoot @('-ListOnly')
        $r.Code | Should -Be 0 -Because $r.Text
        $r.Text | Should -Match 'test_iis49_hold_probe\.py'
        $r.Text | Should -Match 'child-env\.test\.ts'
    }

    It 'is green on the real tree and prints how much it scanned' {
        $r = & $script:InvokeRunner $script:RepoRoot @('-CheckOnly')
        $r.Code | Should -Be 0 -Because $r.Text
        $r.Text | Should -Match 'WINDOWS-ONLY-GUARD: OK'
        $m = [regex]::Match($r.Text, '(\d+) file\(s\) scanned')
        $m.Success | Should -BeTrue -Because 'a guard that prints no scan size cannot be told from a blind one'
        [int]$m.Groups[1].Value | Should -BeGreaterThan 0
    }

    It 'is green on a scratch tree that carries exactly the two listed groups (the control of the red witnesses)' {
        $root = & $script:NewScratch 'control'
        $r = & $script:InvokeRunner $root @('-CheckOnly')
        $r.Code | Should -Be 0 -Because $r.Text
        $r.Text | Should -Match 'WINDOWS-ONLY-GUARD: OK'
        $r.Text | Should -Match '2 file\(s\) with a Windows-only marker'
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
