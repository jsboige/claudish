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
# belongs in a rest leg on BOTH interpreters (run-pester.ps1 and
# run-pester51.ps1 take the whole scripts/tests directory).
#
# Ported to replatform/v15 (#1949, #1975): the instrument is main's; this
# tree needed two reads more than main, both pinned below -
#   - a LINE NET names Windows by its TOKENS, on the gate's own CONDITION:
#     eight files of v15 are gated on darwin, and the letters `win` matched
#     inside `darwin` (UNLISTED on the tree before the port);
#   - Scope = 'test' reads a conditional TEST written AT ITS CALL (no
#     alias), which is how both Windows-only tests of this tree are written.
# The alias and ternary readers stay in the library for the day such a group
# lands here: their pins run on fixtures of main's shapes.
#
# Pure ASCII on purpose (no BOM needed, see encoding-bom.Tests.ps1).
Describe 'Windows-only test manifest - markers and group liveness (#1918)' {
    BeforeAll {
        . (Join-Path $PSScriptRoot 'windows-only-tests.ps1')
        $script:Markers = Get-ClaudishWindowsOnlyMarkers
        $script:Entries = @(Get-ClaudishWindowsOnlyTests)
        $script:RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot '../..')).Path
        # The two real gates of this tree (the manifest's own), and the alias
        # and ternary shapes of main as fixtures: v15 has neither file.
        $script:RealTs = [System.IO.File]::ReadAllText(
            (Join-Path $script:RepoRoot 'packages/cli/src/cwd-env-control.test.ts'))
        $script:RealTs2 = [System.IO.File]::ReadAllText(
            (Join-Path $script:RepoRoot 'packages/cli/src/launch-env.test.ts'))
        $script:AliasTs = @'
import { describe, it } from "bun:test";

const win32Only = describe.skipIf(process.platform !== "win32");

win32Only("childEnv - a `.cmd` shim is reached by bare name", () => {
  it("through a variable spelled Path", () => {});
  it("through a variable spelled PATH", () => {});
});
'@
        $script:TernaryTs = @'
import { describe, it } from "bun:test";

const itWin32 = process.platform === "win32" ? it : it.skip;

describe("#538 failureDetails", () => { it("a", () => {}); });
describe("#538 formatTeamResult renders failure details", () => { it("b", () => {}); });
describe("#538 runModels settles with true values before publishing", () => { it("c", () => {}); });
describe("#646 win32 executable resolution", () => {
  itWin32("no claudish anywhere on PATH", () => {});
});
'@
        $script:AliasEntry = [pscustomobject]@{
            Kind = 'bun'; Group = 'win32Only'; Titles = @('childEnv - a `.cmd` shim is reached by bare name')
        }
        $script:FileEntry = [pscustomobject]@{
            Kind = 'bun'; Group = 'itWin32'; Scope = 'file'
            Titles = @('#538 failureDetails', '#538 formatTeamResult renders failure details', '#538 runModels settles with true values before publishing', '#646 win32 executable resolution')
        }
        # A function, not a scriptblock variable: Pester runs a BeforeAll and
        # its It in different scopes, and a helper kept in a local function
        # disappears between them (measured 17/12, #1784) - script: scope.
        $script:HitsMarker = {
            param([string]$Kind, [string]$Text)
            return ($null -ne (Find-ClaudishWindowsOnlyMarker -Kind $Kind -Text $Text))
        }
    }

    It 'declares two bun entries, each with a reason, a scope and its titles' {
        @($script:Entries).Count | Should -Be 2
        @($script:Entries | Where-Object { $_.Kind -ne 'bun' }).Count | Should -Be 0
        foreach ($e in $script:Entries) {
            $e.Reason | Should -Not -BeNullOrEmpty
            $e.File | Should -Not -BeNullOrEmpty
            $e.Group | Should -Not -BeNullOrEmpty
            $e.Scope | Should -Be 'test'
            @($e.Titles).Count | Should -Be 1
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
        # The two spellings of a LOCAL flag. The first row is the pin as it
        # stands on main: isWindows is NOT declared in the text, so the flag
        # is unresolvable and the scanner fails closed on it (review of
        # #1975, 24/12: declaring it here in the same commit masked a
        # regression - the scanner had gone quiet on this exact row).
        @{ Text = 'const itWin32 = isWindows ? it : it.skip;' }
        @{ Text = 'const isWindows = process.platform === "win32"; const itWin32 = isWindows ? it : it.skip;' }
        @{ Text = 'const localIt = it; const itWin32 = process.platform === "win32" ? localIt : localIt.skip;' }
        @{ Text = 'const flag = process.platform === "win32"; const itWin32 = flag ? it : it.skip;' }
        @{ Text = 'const flag = process.platform === "win32"; const localIt = it; const itWin32 = flag ? localIt : localIt.skip;' }
        # The .skip on the YES arm: Windows-only when the condition is NOT
        # Windows (blind until the review of #1949, 24/12).
        @{ Text = 'const itWin32 = process.platform !== "win32" ? it.skip : it;' }
        @{ Text = 'const testWin32 = process.platform != "win32" ? test.skip : test;' }
        @{ Text = 'const notWin32 = process.platform !== "win32"; const itWin32 = notWin32 ? it.skip : it;' }
        @{ Text = 'const localIt = it; const notWin32 = process.platform !== "win32"; const itWin32 = notWin32 ? localIt.skip : localIt;' }
        # The review of #1975 (25/12): a NAME declared twice, in two describes
        # with opposite conditions. The second declaration is a Windows-only
        # gate and the file must say so - the reader used to be given the
        # name and read the FIRST declaration twice.
        @{ Text = 'describe("a", () => { const maybe = process.platform !== "win32" ? it : it.skip; }); describe("b", () => { const maybe = process.platform === "win32" ? it : it.skip; });' }
        # A ternary the reader cannot PARSE is surfaced, not dropped: the
        # right-hand side matched the net, and main's line net reported it.
        @{ Text = 'const maybe = process.platform === "win32" ? it : it.skip as typeof it;' }
        @{ Text = 'const maybe = (process.platform === "win32" ? it : it.skip);' }
        # A NEGATED flag, declared in the file: the flag's own text says what
        # it means, and the `!` in front of it is the opposite sense.
        @{ Text = 'const isWindows = process.platform === "win32"; const itWin32 = !isWindows ? it.skip : it;' }
        @{ Text = 'const isPosix = process.platform !== "win32"; const itWin32 = !isPosix ? it : it.skip;' }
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
        # NOT here: `process.platform !== "win32" ? it.skip : test` runs on
        # Windows and skips everywhere else - its .skip arm is the one taken
        # OFF Windows. Two different callees, so it is never one live group,
        # but nothing withdraws it: see 'reads the direction before judging
        # the arm names', where this exact row is pinned as surfaced.
        @{ Text = 'const linuxOnly = process.platform !== "linux" ? it.skip : it;' }
        # A NEGATED flag, declared in the file: this one is skipped ON Windows
        # (the `!` in front of the flag is the opposite sense), so it is
        # withdrawn - main withdrew it too, by not reading the flag at all.
        @{ Text = 'const isWindows = process.platform === "win32"; const posixOnly = !isWindows ? it : it.skip;' }
        # Another platform is not Windows: "win" matched INSIDE "darwin"
        # (review of #1975, 25/12), and a gate skipped on macOS was surfaced
        # as a Windows gate main never reported.
        @{ Text = 'const macOnly = process.platform === "darwin" ? it.skip : it;' }
        @{ Text = 'const macOnly = process.platform !== "darwin" ? it : it.skip;' }
        @{ Text = 'const isDarwin = process.platform === "darwin"; const itWin32 = isDarwin ? it : it.skip;' }
        @{ Text = 'const IS_DARWIN = process.platform === "darwin"; const itWin32 = IS_DARWIN ? it : it.skip;' }
        @{ Text = 'const cygwin = process.platform === "cygwin"; const itWin32 = cygwin ? it : it.skip;' }
    ) {
        (& $script:HitsMarker 'bun' $Text) | Should -BeFalse
    }

    It 'names Windows by its tokens on the LINE NET too, reading the condition <Kind>: <Text>' -TestCases @(
        # The shapes of this tree that main's net reported (27/12, eight
        # files UNLISTED on replatform/v15 dc635235f): macOS-only gates. The
        # regexes only ever required the letters `win`, and `darwin` has them.
        @{ Kind = 'bun'; Text = 'describe.skipIf(process.platform !== "darwin")("Antigravity default shared-store reads", () => {'; Wanted = $false }
        @{ Kind = 'bun'; Text = 'test.skipIf(process.platform !== "darwin")("reads the shared store", () => {'; Wanted = $false }
        @{ Kind = 'bun'; Text = 'test.skipIf(process.platform !== "darwin" || !existsSync("/usr/bin/sandbox-exec"))("sandbox", () => {'; Wanted = $false }
        @{ Kind = 'bun'; Text = 'it.skipIf(isDarwin)("macOS only", () => {})'; Wanted = $false }
        @{ Kind = 'bun'; Text = 'it.skipIf(!IS_DARWIN)("macOS only", () => {})'; Wanted = $false }
        @{ Kind = 'bun'; Text = 'test.skipIf(process.platform === "cygwin")("not under cygwin", () => {})'; Wanted = $false }
        # A describe skipped ON Windows: not a Windows-only gate, whatever
        # else the file says.
        @{ Kind = 'bun'; Text = 'describe.skipIf(process.platform === "win32")("REQ-5: harness gateway CLI launches", () => {'; Wanted = $false }
        # The CONDITION is what is read, never the title: a darwin gate whose
        # title names Windows stays out, and a Windows gate whose title
        # names darwin stays in.
        @{ Kind = 'bun'; Text = 'test.skipIf(process.platform !== "darwin")("win32 is not read here", () => {})'; Wanted = $false }
        @{ Kind = 'bun'; Text = 'test.skipIf(process.platform !== "win32")("darwin-shaped paths stay out on win32", () => {})'; Wanted = $true }
        # The tokens of Windows, in every spelling main's net accepted.
        @{ Kind = 'bun'; Text = 'it.skipIf(process.platform !== "win32")('; Wanted = $true }
        @{ Kind = 'bun'; Text = 'it.skipIf(!isWin)("x", () => {})'; Wanted = $true }
        @{ Kind = 'bun'; Text = 'it.skipIf(!IS_WIN)("x", () => {})'; Wanted = $true }
        @{ Kind = 'bun'; Text = 'it.skipIf(!winOnly)("x", () => {})'; Wanted = $true }
        @{ Kind = 'bun'; Text = 'test.runIf(process.platform === "win32")("x", () => {})'; Wanted = $true }
        @{ Kind = 'bun'; Text = 'test.runIf(isWindows)("x", () => {})'; Wanted = $true }
        # Windows next to something else is not parsed: surfaced.
        @{ Kind = 'bun'; Text = 'test.skipIf(process.platform !== "darwin" && !isWindows)("x", () => {})'; Wanted = $true }
        # A call that never closes is not read: surfaced, never withdrawn.
        @{ Kind = 'bun'; Text = '// it.skipIf(process.platform !== "darwin" is how the mac suite used to gate'; Wanted = $true }
        # The pytest net, same rule: the first argument is the condition, a
        # reason string is not. And `nt` is a Windows token there: Python
        # reports sys.platform "nt" on Windows (main's regex accepted it; the
        # token rule alone retired the pin of main - measured 27/12).
        @{ Kind = 'pytest'; Text = '@pytest.mark.skipif(sys.platform != "darwin", reason="macOS only")'; Wanted = $false }
        @{ Kind = 'pytest'; Text = '@unittest.skipUnless(IS_DARWIN, "macOS only")'; Wanted = $false }
        @{ Kind = 'pytest'; Text = '@pytest.mark.skipif(sys.platform != "darwin", reason="needs win32 elsewhere")'; Wanted = $false }
        @{ Kind = 'pytest'; Text = '@unittest.skipUnless(IS_WIN, "kernel32")'; Wanted = $true }
        @{ Kind = 'pytest'; Text = '@pytest.mark.skipif(sys.platform != "win32", reason="w")'; Wanted = $true }
        @{ Kind = 'pytest'; Text = '@pytest.mark.skipif(sys.platform <> "nt", reason="w")'; Wanted = $true }
        @{ Kind = 'pytest'; Text = '@pytest.mark.skipif(sys.platform != "darwin" and not IS_DARWIN, reason="w")'; Wanted = $false }
        @{ Kind = 'pytest'; Text = '@pytest.mark.skipif(sys.platform != "win32" and not IS_WIN, reason="w")'; Wanted = $true }
    ) {
        (& $script:HitsMarker $Kind $Text) | Should -Be $Wanted -Because $Text
    }

    It 'reads the gate call up to its first argument, quotes and nesting included' {
        foreach ($t in @('skipIf(process.platform !== "win32")(', 'skipIf(a, b) x')) {
            $r = Read-ClaudishGateCall -Text $t -OpenParenIndex $t.IndexOf('(')
            $r | Should -Not -BeNullOrEmpty -Because $t
        }
        $one = Read-ClaudishGateCall -Text 'skipIf(process.platform !== "win32")(' -OpenParenIndex 6
        $one.Condition | Should -Be 'process.platform !== "win32"'
        $one.End | Should -Be 36
        # pytest: the condition is the FIRST argument, the reason is not.
        $py = 'skipIf(f(a, b), reason="w, x") end'
        $r = Read-ClaudishGateCall -Text $py -OpenParenIndex 6
        $r.Condition | Should -Be 'f(a, b)'
        $py[$r.End] | Should -Be ' '
        # A separator inside a literal is text.
        $lit = Read-ClaudishGateCall -Text 'skipIf("a, b") and more' -OpenParenIndex 6
        $lit.Condition | Should -Be '"a, b"'
        # Never closed: not read.
        (Read-ClaudishGateCall -Text 'skipIf(never closed' -OpenParenIndex 6) | Should -BeNullOrEmpty
    }

    It 'reads the two live groups of this tree as declared through a marker' {
        $a = @($script:Entries | Where-Object { $_.File -eq 'packages/cli/src/cwd-env-control.test.ts' })[0]
        $b = @($script:Entries | Where-Object { $_.File -eq 'packages/cli/src/launch-env.test.ts' })[0]
        (& $script:HitsMarker 'bun' $script:RealTs) | Should -BeTrue
        (& $script:HitsMarker 'bun' $script:RealTs2) | Should -BeTrue
        (Test-ClaudishWindowsOnlyGroup -Entry $a -Text $script:RealTs) | Should -BeTrue
        (Test-ClaudishWindowsOnlyGroup -Entry $b -Text $script:RealTs2) | Should -BeTrue
    }

    It 'pins the real gates of this tree, not only fabricated shapes' {
        # Both are written at the call, no alias (da718cf20, #1909): that is
        # the shape the Scope = 'test' reader exists for.
        $script:RealTs | Should -Match 'it\.skipIf\(process\.platform !== "win32"\)\(\r?\n\s*"control: on win32 a home given as HOME alone is not the one the child reads"'
        $script:RealTs2 | Should -Match 'test\.skipIf\(process\.platform !== "win32"\)\(\r?\n\s*"a name taken out for the probe comes back under this process''s own spelling"'
        $script:Entries.File | Should -Contain 'packages/cli/src/cwd-env-control.test.ts'
        $script:Entries.File | Should -Contain 'packages/cli/src/launch-env.test.ts'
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

    It 'fails closed on an unresolvable Windows flag, exactly as the original main pin reads' {
        # Review of #1949 (24/12): the ORIGINAL fixture of this gate on main is
        # `const itWin32 = isWindows ? it : it.skip;` with isWindows NOT
        # declared in the file. An earlier revision added a local
        # `const isWindows = process.platform === "win32";` in the same commit
        # and MASKED the regression: an unresolvable identifier made the
        # scanner go quiet where main's line net reported the marker.
        # The original pin is restored verbatim below, WITHOUT the local flag.
        # The SCANNER must find the marker (as main did); the LIVENESS resolver
        # must stay $false, so the entry reads STALE - the safe, reviewable side.
        $originalMain = 'const itWin32 = isWindows ? it : it.skip;'
        (& $script:HitsMarker 'bun' $originalMain) | Should -BeTrue -Because 'the scanner must report it, as main did'
        (Test-ClaudishBunTernary -Text $originalMain -Name 'itWin32') | Should -BeFalse -Because 'liveness cannot prove an unresolved gate'
        # An IMPORTED flag is the same case (second row of the review table):
        # the identifier is named in an import, not declared in the file.
        $imported = "import { isWindows } from './platform.js'; const itWin32 = isWindows ? it : it.skip;"
        (& $script:HitsMarker 'bun' $imported) | Should -BeTrue -Because $imported
        (Test-ClaudishBunTernary -Text $imported -Name 'itWin32') | Should -BeFalse -Because $imported
        # The RESOLVED alias stays a separate case: here isWindows IS declared,
        # so both the scanner AND liveness agree it is Windows-only.
        $resolved = 'const isWindows = process.platform === "win32"; const itWin32 = isWindows ? it : it.skip;'
        (& $script:HitsMarker 'bun' $resolved) | Should -BeTrue -Because $resolved
        (Test-ClaudishBunTernary -Text $resolved -Name 'itWin32') | Should -BeTrue -Because $resolved
        # A non-Windows unresolvable name proves nothing and stays out.
        $nonWin = 'const itWin32 = isEnabled ? it : it.skip;'
        (& $script:HitsMarker 'bun' $nonWin) | Should -BeFalse -Because $nonWin
        # An unresolved win flag with .skip on the YES arm: main's line net
        # did not see this spelling, and its polarity cannot be established
        # from an unresolvable name. The polarity is NOT guessed: the gate is
        # surfaced as unread (UNLISTED, the remedy is to declare the flag),
        # and liveness stays $false - a surfaced gate is never live.
        $skipYes = 'const itWin32 = isWindows ? it.skip : it;'
        (& $script:HitsMarker 'bun' $skipYes) | Should -BeTrue -Because 'an unread polarity is surfaced, never dropped'
        (Test-ClaudishBunTernary -Text $skipYes -Name 'itWin32') | Should -BeFalse -Because $skipYes
    }

    It 'surfaces what the file cannot read instead of dropping it' {
        # The general rule behind the pins above: a reader withdraws a
        # candidate only on a READ exclusion (two different callees, a
        # condition that reads "skipped on Windows"). An IMPORTED arm, a
        # COMPOUND condition, a NEGATED unresolved flag: not read, so
        # reported, and never live. The differential harness over 1092
        # candidates is what caught these families - pins hold them here.
        $cases = @(
            # An imported CALLEE alias: the arm is not declared in the file.
            @{ Text = "import { it as itOnly } from 'bun:test'; const itWin32 = isWindows ? itOnly : itOnly.skip;"; Live = $false }
            # A COMPOUND condition is not parsed, whatever its polarity.
            @{ Text = 'const itWin32 = isWindows && hasKernel32 ? it : it.skip;'; Live = $false }
            # A RESOLVED compound condition whose skip arm is taken off
            # Windows: read, and live. `=== "win32" && hasKernel32` runs the
            # group on Windows alone, so listing it is right. The part that
            # is not read is the `&& false` simplification, not the gate.
            @{ Text = 'const itWin32 = process.platform === "win32" && hasKernel32 ? it : it.skip;'; Live = $true }
            # A NEGATED unresolved flag: `!isWindows` cannot be read either.
            @{ Text = 'const itWin32 = !isWindows ? it.skip : it;'; Live = $false }
            # The false alarm the review accepted, named as such: a compound
            # condition is not parsed, so `&& false` is not simplified and
            # this reads Windows-only although `it` always runs. It is even
            # LIVE here (the condition resolves, is negated, the skip is on
            # the YES arm). The safe side: a gate to review, not a blind spot.
            @{ Text = 'const itWin32 = process.platform !== "win32" && false ? it.skip : it;'; Live = $true }
        )
        foreach ($case in $cases) {
            (& $script:HitsMarker 'bun' $case.Text) | Should -BeTrue -Because $case.Text
            (Test-ClaudishBunTernary -Text $case.Text -Name 'itWin32') | Should -Be $case.Live -Because $case.Text
        }
    }

    It 'reads the direction before judging the arm names' {
        # Second family of the same regression, found by the differential
        # corpus: the arms are two DIFFERENT callees, so `it : test.skip` is
        # not one group and can never be live. But its .skip arm is taken OFF
        # Windows, so main's line net reported it - an exclusion decided on
        # the arm names alone would silence it, which is what #1975 did on
        # the unresolved flag. The direction is read first.
        $cases = @(
            @{ Name = 'itWin32'; Text = 'const itWin32 = process.platform === "win32" ? it : test.skip;'; Seen = $true }
            @{ Name = 'itWin32'; Text = 'const itWin32 = isWindows ? it : test.skip;'; Seen = $true }
            # Read exclusion: this one runs everywhere except Windows.
            @{ Name = 'posixOnly'; Text = 'const posixOnly = process.platform !== "win32" ? it : test.skip;'; Seen = $false }
            # The SAME verdict, with the .skip on the YES arm: this row used
            # to sit in 'ignores a bun group that is skipped ON Windows' and
            # went red the moment the direction was read before the arm
            # names. Its .skip is the branch taken OFF Windows, so it is
            # surfaced - the arm names are what keeps it from being live.
            @{ Name = 'posixOnly'; Text = 'const posixOnly = process.platform !== "win32" ? it.skip : test;'; Seen = $true }
            # And the same spelling with one callee in both arms, to show
            # what changes when the names agree: now it IS Windows-only, and
            # this is the only row of the table that is live.
            @{ Name = 'posixOnly'; Text = 'const posixOnly = process.platform !== "win32" ? it.skip : it;'; Seen = $true; Live = $true }
        )
        foreach ($case in $cases) {
            $live = $case.ContainsKey('Live') -and $case.Live
            (& $script:HitsMarker 'bun' $case.Text) | Should -Be $case.Seen -Because $case.Text
            (Test-ClaudishBunTernary -Text $case.Text -Name $case.Name) |
                Should -Be $live -Because 'two different callees are never one live group'
        }
    }

    It 'resolves the gated name through a bare alias chain' {
        # The gated NAME itself can be a local alias: the reader must follow
        # it before looking at the ternary, not only the condition's aliases.
        $text = 'const isWindows = process.platform === "win32"; const inner = isWindows ? it : it.skip; const itWin32 = inner;'
        (& $script:HitsMarker 'bun' $text) | Should -BeTrue -Because $text
        (Test-ClaudishBunTernary -Text $text -Name 'itWin32') | Should -BeTrue -Because $text
    }

    It 'requires exactly one arm to carry .skip' {
        # Review of #1949 (24/12): removing the exactly-one-arm rule left the
        # suite green (72/72) - the rule had no pin. Two fixtures hold it:
        # none carries .skip (never skipped), both carry it (always skipped).
        $noSkip = 'const itWin32 = process.platform === "win32" ? it : it;'
        (Test-ClaudishBunTernary -Text $noSkip -Name 'itWin32') | Should -BeFalse -Because 'no .skip arm: never skipped'
        $bothSkip = 'const itWin32 = process.platform === "win32" ? it.skip : it.skip;'
        (Test-ClaudishBunTernary -Text $bothSkip -Name 'itWin32') | Should -BeFalse -Because 'both .skip arms: always skipped'
        # The SCANNER side of the same rule (mutant campaign 24/12: removing
        # the "none carries .skip" half left 79/79 green). Liveness alone did
        # not pin it. The line net never proposes a gate without a .skip arm;
        # what reaches the reader without it is the file-wide scan, which
        # reads every ternary. The half acts where the CONDITION is not read:
        # an unresolved flag naming win is surfaced when exactly one arm
        # carries .skip, and must not be when no arm is ever skipped - the
        # group runs everywhere, there is no gate to list.
        $noSkipCases = @(
            # RESOLVED conditions: the control. The direction rule withdraws
            # these on its own, with or without the half - skip on NO under a
            # positive flag, or on YES under a negated one, is skipped ON
            # Windows; neither arm is skipped off Windows.
            @{ Text = 'const itWin32 = process.platform === "win32" ? it : it;' }
            @{ Text = 'const itWin32 = process.platform !== "win32" ? it : it;' }
            @{ Text = 'const isWindows = process.platform === "win32"; const itWin32 = isWindows ? it : it;' }
            @{ Text = 'const notWin32 = process.platform !== "win32"; const itWin32 = notWin32 ? it : it;' }
            # NOT READ conditions: here the half is the only withdrawal.
            # Unresolved, declared nowhere; imported; compound.
            @{ Text = 'const itWin32 = isWindows ? it : it;' }
            @{ Text = "import { isWindows } from './platform.js'; const itWin32 = isWindows ? it : it;" }
            @{ Text = 'const itWin32 = isWindows && hasKernel32 ? it : it;' }
        )
        foreach ($case in $noSkipCases) {
            (& $script:HitsMarker 'bun' $case.Text) | Should -BeFalse -Because ('no arm carries .skip: the group runs everywhere, nothing to list - ' + $case.Text)
            (Test-ClaudishBunTernary -Text $case.Text -Name 'itWin32') | Should -BeFalse -Because $case.Text
        }
        # The other half, scanner side too: a gate skipped on both arms is
        # not a Windows-only gate, whatever the reader makes of its direction.
        (& $script:HitsMarker 'bun' $bothSkip) | Should -BeFalse -Because 'both .skip arms: always skipped, not a Windows-only gate'
    }

    It 'surfaces a gate whose arm is not a Bun primitive, and never makes it live' {
        # Mutant campaign 24/12: two mutants survived 79/79 - dropping an arm
        # that is not it/test/describe instead of surfacing it, and accepting
        # ANY arm name as a primitive. Both are the same missing pin: a
        # RESOLVED condition whose arms are one callee that is not a Bun
        # primitive. The .skip arm is taken off Windows, so nothing withdraws
        # the gate: it is surfaced, and a surfaced gate is never live. The
        # unresolved-flag row of 'refuses an undefined...' only ever pinned
        # liveness, never the scanner.
        $cases = @(
            # The arm is declared nowhere in the file.
            @{ Text = 'const itWin32 = process.platform === "win32" ? missing : missing.skip;' }
            # Same, .skip on the YES arm: the direction still reads off Windows.
            @{ Text = 'const itWin32 = process.platform !== "win32" ? missing.skip : missing;' }
            # The arm IS declared - as something that is not a Bun primitive.
            @{ Text = 'const local = foo(); const itWin32 = process.platform === "win32" ? local : local.skip;' }
            # An IMPORTED callee alias behind a RESOLVED condition: the file
            # cannot resolve the arm, but the direction is read, so surfaced.
            @{ Text = "import { it as itOnly } from 'bun:test'; const itWin32 = process.platform === `"win32`" ? itOnly : itOnly.skip;" }
            # An unresolved flag on top of an unresolvable arm: both unread.
            @{ Text = "import { it as itOnly } from 'bun:test'; const itWin32 = isWindows ? itOnly : itOnly.skip;" }
        )
        foreach ($case in $cases) {
            (& $script:HitsMarker 'bun' $case.Text) | Should -BeTrue -Because ('a gate the file cannot read is surfaced, not dropped - ' + $case.Text)
            (Test-ClaudishBunTernary -Text $case.Text -Name 'itWin32') | Should -BeFalse -Because ('an arm that is not it, test or describe is never live - ' + $case.Text)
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

    It 'reads each ternary declaration on its own text, not the name it shares' {
        # Review of #1975 (25/12), hole 1: the scanner passed the NAME to the
        # reader, and the reader looked the name up and read the FIRST
        # declaration. A name declared twice with opposite conditions was
        # then read twice as the first one, and the second - a Windows-only
        # gate - never reached the scan, where main's line net reported it.
        $second = 'describe("a", () => { const maybe = process.platform !== "win32" ? it : it.skip; });' +
            'describe("b", () => { const maybe = process.platform === "win32" ? it : it.skip; });'
        (& $script:HitsMarker 'bun' $second) | Should -BeTrue -Because 'the second declaration is a Windows-only gate'
        $first = 'describe("a", () => { const maybe = process.platform === "win32" ? it : it.skip; });' +
            'describe("b", () => { const maybe = process.platform !== "win32" ? it : it.skip; });'
        (& $script:HitsMarker 'bun' $first) | Should -BeTrue -Because 'the first declaration is a Windows-only gate'
        # Neither of the two is a Windows gate: both are skipped ON Windows.
        $none = 'describe("a", () => { const maybe = process.platform !== "win32" ? it : it.skip; });' +
            'describe("b", () => { const maybe = process.platform !== "win32" ? it : it.skip; });'
        (& $script:HitsMarker 'bun' $none) | Should -BeFalse -Because $none
        # The LIVENESS of a manifest entry reads the FIRST declaration of the
        # name - the limit is written next to the reader, and pinned here so
        # it cannot change silently.
        (Test-ClaudishBunTernary -Text $second -Name 'maybe') | Should -BeFalse -Because 'liveness reads the first declaration of the name'
        (Test-ClaudishBunTernary -Text $first -Name 'maybe') | Should -BeTrue -Because 'liveness reads the first declaration of the name'
    }

    It 'surfaces a ternary it cannot parse instead of dropping it' {
        # Review of #1975 (25/12), hole 2: the right-hand side matched the
        # ternary net, the reader could not parse it, and it answered "no
        # gate" - a withdrawal. main's line net reported both spellings, so
        # the head stayed green where main was red.
        $cases = @(
            'const maybe = process.platform === "win32" ? it : it.skip as typeof it;',
            'const maybe = (process.platform === "win32" ? it : it.skip);'
        )
        foreach ($text in $cases) {
            (& $script:HitsMarker 'bun' $text) | Should -BeTrue -Because ('a gate that is not parsed is surfaced, never dropped - ' + $text)
            (Test-ClaudishBunTernary -Text $text -Name 'maybe') | Should -BeFalse -Because ('and never live - ' + $text)
        }
        # The other side: a ternary that cannot be parsed and names NO
        # Windows is not a candidate at all. The real tree is full of them
        # (`typeof input === "string" ? input : String(input.url)`), and the
        # first revision of this rule reported 51 of them.
        $others = @(
            'const url = typeof input === "string" ? input : String(input?.url ?? "");',
            'const url = input instanceof URL ? input.href : typeof input === "string" ? input : String(input.url);',
            'const r = typeof raw === "string" ? raw : JSON.stringify(raw);'
        )
        foreach ($text in $others) {
            (& $script:HitsMarker 'bun' $text) | Should -BeFalse -Because ('a ternary that names no Windows is not a candidate - ' + $text)
        }
    }

    It 'does not report a ternary that skips nothing' {
        # Review of #1975 (25/12): the branch that could not parse a
        # right-hand side reported EVERY ternary that named the platform,
        # `.skip` or not. A ternary with no `.skip` on either arm runs
        # everywhere - it is not a gate - and main's line net never
        # reported it: the head was red where main was green, on a shape
        # with no remedy on the code.
        $notGates = @(
            'const p = process.platform === "win32" ? winPath : join(home, name);',
            'const p = process.platform === "win32" ? winPath : otherPath;',
            'const p = (process.platform === "win32" ? winPath : join(home, name));'
        )
        foreach ($text in $notGates) {
            (& $script:HitsMarker 'bun' $text) | Should -BeFalse -Because ('a ternary that skips nothing is not a gate - ' + $text)
        }
        # The control: the same shape WITH a `.skip` is a gate, and stays a
        # candidate. And a gate the reader cannot parse is surfaced, never
        # live - the two sides of the same branch.
        $gates = @(
            'const p = process.platform === "win32" ? it : it.skip;',
            'const p = process.platform === "win32" ? it : it.skip as typeof it;'
        )
        foreach ($text in $gates) {
            (& $script:HitsMarker 'bun' $text) | Should -BeTrue -Because ('a gate is a candidate - ' + $text)
        }
        (Test-ClaudishBunTernary -Text $gates[0] -Name 'p') | Should -BeTrue -Because $gates[0]
        (Test-ClaudishBunTernary -Text $gates[1] -Name 'p') | Should -BeFalse -Because ('a gate that is not parsed is never live - ' + $gates[1])
    }

    It 'reads a flag through its first declaration, even a commented-out one' {
        # The limit is written next to the reader, and pinned here so it
        # cannot change silently: a flag is looked up by NAME, and the first
        # text that reads as its declaration is the one read - a
        # commented-out line included. Measured 25/12 on both interpreters:
        # a gate behind such a flag is reported by NEITHER the scan nor the
        # liveness of a manifest entry.
        $commented = '// const isWindows = false;' + "`n" +
            'const isWindows = process.platform === "win32";' + "`n" +
            'const check = isWindows ? it : it.skip;'
        (& $script:HitsMarker 'bun' $commented) | Should -BeFalse -Because 'a commented-out declaration shadows the flag'
        (Test-ClaudishBunTernary -Text $commented -Name 'check') | Should -BeFalse -Because 'and the gate behind it is not live'
        # The same shadow, not commented out: the first declaration wins.
        $twice = 'const isWindows = false;' + "`n" +
            'const isWindows = process.platform === "win32";' + "`n" +
            'const check = isWindows ? it : it.skip;'
        (& $script:HitsMarker 'bun' $twice) | Should -BeFalse -Because 'the first declaration of the name is the one read'
        # The control: without the shadow, the same gate is a Windows-only
        # gate - reported and live.
        $clean = 'const isWindows = process.platform === "win32";' + "`n" +
            'const check = isWindows ? it : it.skip;'
        (& $script:HitsMarker 'bun' $clean) | Should -BeTrue -Because 'the same gate, no shadow'
        (Test-ClaudishBunTernary -Text $clean -Name 'check') | Should -BeTrue -Because 'the same gate, no shadow'
    }

    It 'names Windows by its tokens, not by the letters it contains' {
        # The surfacing rule is "the text names Windows". The line net only
        # ever required `win`, so "darwin" - another platform - was taken for
        # Windows (review of #1975, 25/12), and a gate skipped on macOS was
        # surfaced as a Windows gate main never reported.
        $notWindows = @(
            'const macOnly = process.platform === "darwin" ? it.skip : it;',
            'const isDarwin = process.platform === "darwin"; const itWin32 = isDarwin ? it : it.skip;',
            'const IS_DARWIN = process.platform === "darwin"; const itWin32 = IS_DARWIN ? it : it.skip;',
            'const cygwin = process.platform === "cygwin"; const itWin32 = cygwin ? it : it.skip;',
            'const twin = process.platform === "twin"; const itWin32 = twin ? it : it.skip;'
        )
        foreach ($text in $notWindows) {
            (& $script:HitsMarker 'bun' $text) | Should -BeFalse -Because ('another platform is a read exclusion - ' + $text)
        }
        # The other side of the same rule: an unresolved flag whose name says
        # Windows is SURFACED (fail closed), in every spelling.
        $windows = @(
            'const itWin32 = IS_WIN ? it : it.skip;',
            'const itWin32 = isWin ? it : it.skip;',
            'const itWin32 = winOnly ? it : it.skip;',
            'const itWin32 = notWin ? it : it.skip;'
        )
        foreach ($text in $windows) {
            (& $script:HitsMarker 'bun' $text) | Should -BeTrue -Because ('a flag that names Windows is surfaced until it is read - ' + $text)
            (Test-ClaudishBunTernary -Text $text -Name 'itWin32') | Should -BeFalse -Because ('an unresolved flag is never live - ' + $text)
        }
    }

    It 'reads a negated flag through its declaration' {
        # Review of #1975 (25/12): `!isWindows ? it : it.skip` with the flag
        # DECLARED in the file was surfaced - the `!` stopped the chain, so
        # the reader never reached the comparison and took the gate for
        # unread. The flag's own text says what it means, and the `!` in
        # front of it is the opposite sense.
        $onWindows = 'const isWindows = process.platform === "win32"; const posixOnly = !isWindows ? it : it.skip;'
        (& $script:HitsMarker 'bun' $onWindows) | Should -BeFalse -Because 'skipped ON Windows is not a Windows-only gate'
        (Test-ClaudishBunTernary -Text $onWindows -Name 'posixOnly') | Should -BeFalse -Because $onWindows
        # The same flag, .skip on the YES arm: skipped OFF Windows, so live.
        $offWindows = 'const isWindows = process.platform === "win32"; const itWin32 = !isWindows ? it.skip : it;'
        (& $script:HitsMarker 'bun' $offWindows) | Should -BeTrue -Because $offWindows
        (Test-ClaudishBunTernary -Text $offWindows -Name 'itWin32') | Should -BeTrue -Because $offWindows
        # Two negations: a negated flag behind a `!` is a positive comparison.
        $twice = 'const isPosix = process.platform !== "win32"; const itWin32 = !isPosix ? it : it.skip;'
        (& $script:HitsMarker 'bun' $twice) | Should -BeTrue -Because $twice
        (Test-ClaudishBunTernary -Text $twice -Name 'itWin32') | Should -BeTrue -Because $twice
    }

    It 'never makes an unresolved flag live, whatever its name' {
        # Review of #1975 (25/12): the `-not $unresolved` guard of the READ
        # branch had no pin, and a flag whose NAME contains win32 matches
        # that branch's comparison test by its name alone. Without the guard
        # an IMPORTED flag would be read as a resolved comparison and made
        # live: a gate nobody declared, green in the manifest.
        $imported = "import { isWin32 } from './platform.js'; const itWin32 = isWin32 ? it : it.skip;"
        (& $script:HitsMarker 'bun' $imported) | Should -BeTrue -Because 'an unread gate is surfaced'
        (Test-ClaudishBunTernary -Text $imported -Name 'itWin32') | Should -BeFalse -Because 'an imported flag is never live'
        $bare = 'const itWin32 = isWin32 ? it : it.skip;'
        (& $script:HitsMarker 'bun' $bare) | Should -BeTrue -Because $bare
        (Test-ClaudishBunTernary -Text $bare -Name 'itWin32') | Should -BeFalse -Because $bare
        # A flag NAMED win32 and declared, on a comparison that is not win32:
        # it is the DECLARATION that is read, not the name.
        $misnamed = 'const isWin32 = process.platform === "linux"; const itWin32 = isWin32 ? it : it.skip;'
        (Test-ClaudishBunTernary -Text $misnamed -Name 'itWin32') | Should -BeFalse -Because $misnamed
    }

    It 'routes a group declaration by its code, not by a comment on the line' {
        # Review of #1975 (25/12): `describe.skipIf(process.platform !==
        # "win32"); // why? kernel32: only there` read STALE - the `?` and the
        # colon of the COMMENT matched the ternary shape, so the declaration
        # was handed to the ternary reader instead of the line net.
        $entry = [pscustomobject]@{ Kind = 'bun'; Group = 'win32Only'; Titles = @('a windows only group') }
        $call = "`n" + 'win32Only("a windows only group", () => {});'
        $withComment = 'const win32Only = describe.skipIf(process.platform !== "win32"); // why? kernel32: only there' + $call
        (Test-ClaudishWindowsOnlyGroup -Entry $entry -Text $withComment) | Should -BeTrue -Because 'a comment does not change what the code says'
        $without = 'const win32Only = describe.skipIf(process.platform !== "win32");' + $call
        (Test-ClaudishWindowsOnlyGroup -Entry $entry -Text $without) | Should -BeTrue -Because 'control: the same declaration, no comment'
        # The comment must not MAKE a gate live either: this one is skipped
        # ON Windows, and its comment carries the tokens of a Windows gate.
        $onWindows = 'const win32Only = describe.skipIf(process.platform === "win32"); // why? !== "win32"' + $call
        (Test-ClaudishWindowsOnlyGroup -Entry $entry -Text $onWindows) | Should -BeFalse -Because $onWindows
        # A ternary gate with a trailing comment still takes the ternary route.
        $fileEntry = [pscustomobject]@{ Kind = 'bun'; Group = 'itWin32'; Scope = 'file'; Titles = @('a windows only group') }
        $gated = 'const itWin32 = process.platform === "win32" ? it : it.skip; // kernel32' + "`n" +
            'describe("a windows only group", () => { itWin32("a windows only group", () => {}); });'
        (Test-ClaudishWindowsOnlyGroup -Entry $fileEntry -Text $gated) | Should -BeTrue -Because $gated
        # And a ternary gate that is skipped ON Windows is not live.
        $ungated = 'const itWin32 = process.platform !== "win32" ? it : it.skip;' + "`n" +
            'describe("a windows only group", () => { itWin32("a windows only group", () => {}); });'
        (Test-ClaudishWindowsOnlyGroup -Entry $fileEntry -Text $ungated) | Should -BeFalse -Because $ungated
        # And a gate on another platform whose COMMENT names Windows is not
        # live either: the comment is stripped before the condition is read.
        $mac = 'const win32Only = describe.skipIf(process.platform !== "darwin"); // why? win32 is not the gate' + $call
        (Test-ClaudishWindowsOnlyGroup -Entry $entry -Text $mac) | Should -BeFalse -Because $mac
    }

    It 'refuses a pytest class that was renamed, lost its decorator, or is gated on another platform' {
        # v15 lists no pytest group: the class of main's entry
        # (test_iis49_hold_probe.py :: WindowsOnlyTests), as a fixture.
        $py = [pscustomobject]@{ Kind = 'pytest'; Group = 'WindowsOnlyTests'; Titles = @() }
        $live = "import sys`nimport unittest`n`nIS_WIN = sys.platform == 'win32'`n`n" +
            "@unittest.skipUnless(IS_WIN, 'Windows only')`n" +
            "class WindowsOnlyTests(unittest.TestCase):`n    def test_nothing(self):`n        self.assertTrue(True)`n"
        (Test-ClaudishWindowsOnlyGroup -Entry $py -Text $live) | Should -BeTrue -Because 'control: the class is live under its marker'
        $mutant = $live -replace 'class WindowsOnlyTests\b', 'class RenamedTests'
        (Test-ClaudishWindowsOnlyGroup -Entry $py -Text $mutant) | Should -BeFalse
        $gone = $live -replace '@unittest\.skipUnless\(IS_WIN, [^\n]*', 'class Holder(object):'
        $gone | Should -Not -Be $live
        (Test-ClaudishWindowsOnlyGroup -Entry $py -Text $gone) | Should -BeFalse
        # A decorator that belongs to ANOTHER class, right above: the class
        # of the entry is not declared through it.
        $other = $live -replace "class WindowsOnlyTests\b", "class OtherTests(unittest.TestCase):`n    def test_other(self):`n        self.assertTrue(True)`n`nclass WindowsOnlyTests"
        $other | Should -Not -Be $live
        (Test-ClaudishWindowsOnlyGroup -Entry $py -Text $other) | Should -BeFalse
        # The same class gated on macOS is not a Windows-only group: the
        # condition is read by the same token rule as the scan.
        $mac = ($live -replace "== 'win32'", "== 'darwin'") -replace 'IS_WIN', 'IS_MAC'
        $mac | Should -Not -Be $live
        (Test-ClaudishWindowsOnlyGroup -Entry $py -Text $mac) | Should -BeFalse
    }

    It 'refuses a renamed bun alias' {
        $bun = $script:AliasEntry
        $mutant = $script:AliasTs -replace 'const win32Only =', 'const otherName ='
        $mutant | Should -Not -Be $script:AliasTs
        (Test-ClaudishWindowsOnlyGroup -Entry $bun -Text $mutant) | Should -BeFalse
    }

    It 'refuses a bun alias whose platform gate was removed, or now names another platform' {
        $bun = $script:AliasEntry
        $mutant = $script:AliasTs -replace 'describe\.skipIf\(process\.platform !== "win32"\)', 'describe'
        $mutant | Should -Not -Be $script:AliasTs
        (Test-ClaudishWindowsOnlyGroup -Entry $bun -Text $mutant) | Should -BeFalse
        # An alias gated on darwin is not a Windows-only group either: before
        # the port the letters `win` of `darwin` made it one.
        $mac = $script:AliasTs -replace '!== "win32"', '!== "darwin"'
        $mac | Should -Not -Be $script:AliasTs
        (Test-ClaudishWindowsOnlyGroup -Entry $bun -Text $mac) | Should -BeFalse
    }

    It 'refuses a changed describe title, and an extra title under the same alias' {
        $bun = $script:AliasEntry
        $changed = $script:AliasTs -replace 'shim is reached by bare name', 'shim was reached by bare name'
        (Test-ClaudishWindowsOnlyGroup -Entry $bun -Text $changed) | Should -BeFalse
        $extra = $script:AliasTs + "`nwin32Only(`"a second title`", () => {});`n"
        (Test-ClaudishWindowsOnlyGroup -Entry $bun -Text $extra) | Should -BeFalse
    }

    It 'reads a ternary-gated FILE entry on a fixture: live under either spelling, stale when it stops gating' {
        # main pins this on its real team-failure-details.test.ts; the fixture
        # above carries the same gate and the same four describes.
        (Test-ClaudishWindowsOnlyGroup -Entry $script:FileEntry -Text $script:TernaryTs) | Should -BeTrue
        $reversed = $script:TernaryTs -replace 'const itWin32 = process\.platform === "win32" \? it : it\.skip;',
            'const notWin32 = process.platform !== "win32"; const itWin32 = notWin32 ? it.skip : it;'
        $reversed | Should -Not -Be $script:TernaryTs
        (Test-ClaudishWindowsOnlyGroup -Entry $script:FileEntry -Text $reversed) | Should -BeTrue
        $ungated = $script:TernaryTs -replace 'const itWin32 = process\.platform === "win32" \? it : it\.skip;', 'const itWin32 = it;'
        (Test-ClaudishWindowsOnlyGroup -Entry $script:FileEntry -Text $ungated) | Should -BeFalse
        # A file entry whose titles drift from the file's describes is stale.
        $drifted = [pscustomobject]@{ Kind = 'bun'; Group = 'itWin32'; Scope = 'file'; Titles = @($script:FileEntry.Titles[0..2]) }
        (Test-ClaudishWindowsOnlyGroup -Entry $drifted -Text $script:TernaryTs) | Should -BeFalse
    }

    It 'compares titles by shape, so an ASCII manifest matches an em-dash report' {
        $bun = $script:AliasEntry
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
        # The suites the fixtures below name: main's alias describe and its
        # ternary-gated file, neither of which this tree lists (so neither is
        # read from the manifest, as on main), and this tree's own first
        # entry, for the Scope = 'test' reader.
        $script:BunEntry = [pscustomobject]@{
            Kind = 'bun'; Group = 'win32Only'; Titles = @('childEnv - a `.cmd` shim is reached by bare name')
        }
        $script:TernaryEntry = [pscustomobject]@{
            Kind = 'bun'; Group = 'itWin32'; Scope = 'file'; File = 'packages/cli/src/team-failure-details.test.ts'
            Titles = @('#538 failureDetails', '#538 formatTeamResult renders failure details', '#538 runModels settles with true values before publishing', '#646 win32 executable resolution')
        }
        $script:TestEntry = @(@(Get-ClaudishWindowsOnlyTests) | Where-Object { $_.File -eq 'packages/cli/src/cwd-env-control.test.ts' })[0]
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

    It 'a test-scoped reader reads the gated test by name, wherever it sits, and nothing else' {
        # The shape bun 1.4.2 wrote for this very file on a seat (27/12): a
        # describe is a nested suite, a testcase is one node under its own.
        # An inline conditional test has NO suite of its own, so the two
        # readers above (suites named by the manifest, the whole file) cannot
        # read it: it is read by NAME.
        $title = $script:TestEntry.Titles[0]
        $xml = @"
<testsuites name="bun test" tests="3" failures="1" skipped="0">
  <testsuite name="packages\cli\src\cwd-env-control.test.ts" file="packages/cli/src/cwd-env-control.test.ts" tests="3">
    <testsuite name="a checkout's env files cannot choose the config hooks load from" tests="3">
      <testcase name="the npm launcher: one stderr line names the variable it ignored" classname="a checkout's env files cannot choose the config hooks load from"><failure message="boom" /></testcase>
      <testcase name="$title" classname="a checkout's env files cannot choose the config hooks load from" />
      <testcase name="control: the same config named by the real environment is imported" classname="a checkout's env files cannot choose the config hooks load from" />
    </testsuite>
  </testsuite>
</testsuites>
"@
        $path = Join-Path $TestDrive 'junit-test-scope.xml'
        [System.IO.File]::WriteAllText($path, $xml, [System.Text.UTF8Encoding]::new($false))
        $v = Read-ClaudishBunGroup -XmlPath $path -Titles @($script:TestEntry.Titles) -Scope 'test' -File $script:TestEntry.File
        $v.Passed | Should -Be 1
        $v.Skipped | Should -Be 0
        # A failing test that is not the group is not the group's verdict
        # (the run's exit code says red for it, never this reader).
        $v.Failed | Should -Be 0
        @($v.Group).Count | Should -Be 1
        @($v.Group)[0] | Should -Match ('^PASSED .+ :: ' + [regex]::Escape($title) + '$')
    }

    It 'a test-scoped reader reports the gated test as skipped, as failed, or absent' {
        $title = $script:TestEntry.Titles[0]
        $skipped = '<testsuites><testsuite name="packages\cli\src\cwd-env-control.test.ts"><testsuite name="an ordinary describe">' +
            '<testcase name="' + $title + '" classname="an ordinary describe"><skipped /></testcase>' +
            '<testcase name="an ordinary test" classname="an ordinary describe" /></testsuite></testsuite></testsuites>'
        $failed = $skipped.Replace('<skipped />', '<failure message="boom" />')
        # A near-title is another test: the reader must not reach for it.
        $absent = $skipped.Replace($title, ($title + ' and more'))
        $n = 0
        foreach ($case in @(@{ Xml = $skipped; P = 0; S = 1; F = 0 }, @{ Xml = $failed; P = 0; S = 0; F = 1 }, @{ Xml = $absent; P = 0; S = 0; F = 0 })) {
            $n++
            $path = Join-Path $TestDrive "junit-test-scope-$n.xml"
            [System.IO.File]::WriteAllText($path, $case.Xml, [System.Text.UTF8Encoding]::new($false))
            $v = Read-ClaudishBunGroup -XmlPath $path -Titles @($script:TestEntry.Titles) -Scope 'test' -File $script:TestEntry.File
            $v.Passed | Should -Be $case.P -Because ('passed, case ' + $n)
            $v.Skipped | Should -Be $case.S -Because ('skipped, case ' + $n)
            $v.Failed | Should -Be $case.F -Because ('failed, case ' + $n)
        }
    }

    It 'a test-scoped reader counts a repeated name once per node: a skipped twin is read' {
        # Two testcases of one name: reading "the first" could hide the one
        # that was skipped. Every node is counted, the failing side closed.
        $title = $script:TestEntry.Titles[0]
        $xml = '<testsuites><testsuite name="packages\cli\src\cwd-env-control.test.ts">' +
            '<testsuite name="one"><testcase name="' + $title + '" classname="one" /></testsuite>' +
            '<testsuite name="two"><testcase name="' + $title + '" classname="two"><skipped /></testcase></testsuite>' +
            '</testsuite></testsuites>'
        $path = Join-Path $TestDrive 'junit-test-scope-twins.xml'
        [System.IO.File]::WriteAllText($path, $xml, [System.Text.UTF8Encoding]::new($false))
        $v = Read-ClaudishBunGroup -XmlPath $path -Titles @($script:TestEntry.Titles) -Scope 'test' -File $script:TestEntry.File
        $v.Passed | Should -Be 1
        $v.Skipped | Should -Be 1
        @($v.Group).Count | Should -Be 2
    }
}

Describe 'Windows-only test manifest - a conditional test written at its call (Scope = test) (#1918)' {
    BeforeAll {
        . (Join-Path $PSScriptRoot 'windows-only-tests.ps1')
        $script:RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot '../..')).Path
        $script:RealA = [System.IO.File]::ReadAllText(
            (Join-Path $script:RepoRoot 'packages/cli/src/cwd-env-control.test.ts'))
        $script:RealB = [System.IO.File]::ReadAllText(
            (Join-Path $script:RepoRoot 'packages/cli/src/launch-env.test.ts'))
        $script:EntryA = @(@(Get-ClaudishWindowsOnlyTests) | Where-Object { $_.File -eq 'packages/cli/src/cwd-env-control.test.ts' })[0]
        $script:EntryB = @(@(Get-ClaudishWindowsOnlyTests) | Where-Object { $_.File -eq 'packages/cli/src/launch-env.test.ts' })[0]
        $script:Live = {
            param($Entry, [string]$Text)
            return (Test-ClaudishWindowsOnlyGroup -Entry $Entry -Text $Text)
        }
        $script:HitsMarker = {
            param([string]$Kind, [string]$Text)
            return ($null -ne (Find-ClaudishWindowsOnlyMarker -Kind $Kind -Text $Text))
        }
    }

    It 'is live on both real files' {
        (& $script:Live $script:EntryA $script:RealA) | Should -BeTrue
        (& $script:Live $script:EntryB $script:RealB) | Should -BeTrue
    }

    It 'goes STALE on the real file when its gate changes <Name>' -TestCases @(
        @{ Name = 'removed'; Pattern = '\.skipIf\(process\.platform !== "win32"\)'; Replacement = '' }
        @{ Name = 'to skip ON Windows'; Pattern = '\.skipIf\(process\.platform !== "win32"\)'; Replacement = '.skipIf(process.platform === "win32")' }
        @{ Name = 'to another platform'; Pattern = '\.skipIf\(process\.platform !== "win32"\)'; Replacement = '.skipIf(process.platform !== "darwin")' }
    ) {
        foreach ($pair in @(@($script:EntryA, $script:RealA), @($script:EntryB, $script:RealB))) {
            $mutant = $pair[1] -replace $Pattern, $Replacement
            ($mutant -cne $pair[1]) | Should -BeTrue -Because ('the mutation must really change the file - ' + $Name)
            (& $script:Live $pair[0] $mutant) | Should -BeFalse -Because ($Name + ': ' + $pair[0].File)
        }
    }

    It 'stays live behind a flag the file does not declare: this route reads the condition, the leg reads the test' {
        # A line-net route (the pytest net reads an undeclared IS_WIN the same
        # way): the gate is adjudicated by the tokens of its own condition,
        # `!isWindows` says Windows and is surfaced by the scan - UNLISTED
        # while nobody lists it. Listed, the entry stays live, and it is safe:
        # the entry names the TEST, the Windows leg runs that test and reads
        # its verdict, so a gate that skips ON Windows is red there. The
        # ternary route is the one that refuses an unresolved flag: it names
        # a describe, and resolves its flag to read the direction.
        foreach ($pair in @(@($script:EntryA, $script:RealA), @($script:EntryB, $script:RealB))) {
            $mutant = $pair[1] -replace '\.skipIf\(process\.platform !== "win32"\)', '.skipIf(!isWindows)'
            ($mutant -cne $pair[1]) | Should -BeTrue -Because 'the mutation must really change the file'
            (& $script:HitsMarker 'bun' $mutant) | Should -BeTrue -Because 'surfaced by the scan'
            (& $script:Live $pair[0] $mutant) | Should -BeTrue -Because $pair[0].File
        }
    }

    It 'goes STALE when a listed title changes, and when one is missing or extra' {
        $changed = $script:RealA -replace 'a home given as HOME alone', 'a home given as HOME'
        ($changed -cne $script:RealA) | Should -BeTrue
        (& $script:Live $script:EntryA $changed) | Should -BeFalse
        $noTitles = [pscustomobject]@{ Kind = 'bun'; Group = 'skipIf'; Scope = 'test'; Titles = @() }
        (& $script:Live $noTitles $script:RealA) | Should -BeFalse -Because 'an entry with no title selects nothing, and a zero reads as coverage'
        $extra = [pscustomobject]@{ Kind = 'bun'; Group = 'skipIf'; Scope = 'test'; Titles = @($script:EntryA.Titles) + 'a title no test carries' }
        (& $script:Live $extra $script:RealA) | Should -BeFalse
        $other = [pscustomobject]@{ Kind = 'bun'; Group = 'skipIf'; Scope = 'test'; Titles = @($script:EntryB.Titles) }
        (& $script:Live $other $script:RealA) | Should -BeFalse -Because 'the title of another file is not this file''s gated test'
    }

    It 'goes STALE when the entry forgets its scope, or names another chain' {
        $noScope = [pscustomobject]@{ Kind = 'bun'; Group = 'skipIf'; Titles = @($script:EntryA.Titles) }
        (& $script:Live $noScope $script:RealA) | Should -BeFalse -Because 'without Scope the entry is an alias entry, and no alias is declared'
        $runIf = [pscustomobject]@{ Kind = 'bun'; Group = 'runIf'; Scope = 'test'; Titles = @($script:EntryA.Titles) }
        (& $script:Live $runIf $script:RealA) | Should -BeFalse -Because 'the gate is written through .skipIf, not .runIf'
    }

    It 'stays live when the file gains tests that are not Windows-only <Name>' -TestCases @(
        @{ Name = 'an ordinary test'; Line = '  it("an ordinary test", () => {});' }
        @{ Name = 'a macOS-only test'; Line = '  test.skipIf(process.platform !== "darwin")("macOS only", () => {});' }
        @{ Name = 'a test skipped ON Windows'; Line = '  test.skipIf(process.platform === "win32")("skipped on Windows", () => {});' }
        @{ Name = 'a test that is always skipped'; Line = '  it.skip("always skipped", () => {});' }
    ) {
        $grown = $script:RealA + "`n" + $Line + "`n"
        (& $script:Live $script:EntryA $grown) | Should -BeTrue -Because $Name
    }

    It 'goes STALE when a listed file gains a Windows-only test that is not listed <Name>' -TestCases @(
        @{ Name = 'through the same chain'; Line = '  it.skipIf(process.platform !== "win32")("a second gated test", () => {});' }
        @{ Name = 'through another chain'; Line = '  test.runIf(process.platform === "win32")("a second gated test", () => {});' }
        @{ Name = 'behind an undeclared flag'; Line = '  it.skipIf(!isWindows)("a second gated test", () => {});' }
    ) {
        $grown = $script:RealA + "`n" + $Line + "`n"
        (& $script:HitsMarker 'bun' $grown) | Should -BeTrue -Because ('the scan sees the file - ' + $Name)
        (& $script:Live $script:EntryA $grown) | Should -BeFalse -Because ('a Windows-only test nobody lists - ' + $Name)
        (& $script:Live $script:EntryB $script:RealB) | Should -BeTrue -Because 'the other entry is not touched'
    }

    It 'finds every inline Windows-only test of a file, with its chain and its title' {
        $text = @'
import { describe, it, test } from "bun:test";
describe("a plain describe", () => {
  it.skipIf(process.platform !== "win32")(
    "a title on the line after the gate",
    () => {}
  );
  test.skipIf(process.platform !== "win32")("second, \"quoted\"", () => {});
  it("not gated", () => {});
  it.skipIf(process.platform !== "darwin")("macOS only", () => {});
  it.skipIf(process.platform === "win32")("skipped on Windows", () => {});
  it.skip("always skipped", () => {});
  it.skipIf(!isWin)("through a flag", () => {});
  it.only("focused", () => {});
  describe.skipIf(process.platform !== "darwin")("a mac describe", () => {});
});
'@
        $g = @(Find-ClaudishInlineGatedTests -Text $text)
        $g.Count | Should -Be 3
        @($g | ForEach-Object { $_.Chain } | Sort-Object -Unique) | Should -Be @('.skipIf')
        # The title is the literal AS THE SOURCE SPELLS IT, escapes included
        # (measured 27/12): nothing is unescaped here, because liveness
        # compares shapes - and both spellings of a quote have one.
        @($g | ForEach-Object { $_.Title }) | Should -Be @('a title on the line after the gate', 'second, \"quoted\"', 'through a flag')
        @($g | ForEach-Object { $_.Gate } | Sort-Object -Unique).Count | Should -Be 1
        (ConvertTo-ClaudishTitleShape $g[1].Title) | Should -Be (ConvertTo-ClaudishTitleShape 'second, "quoted"')
    }

    It 'reads the runIf chain for what it is: gated on the positive comparison' {
        $text = @'
import { it, test } from "bun:test";
test.runIf(process.platform === "win32")("runs on Windows only", () => {});
test.runIf(process.platform !== "win32")("runs everywhere else", () => {});
it.includesIf(isWindows)("included on Windows", () => {});
it.excludesIf(!isWindows)("excluded off Windows", () => {});
'@
        $g = @(Find-ClaudishInlineGatedTests -Text $text)
        @($g | ForEach-Object { $_.Chain + ' ' + $_.Title }) | Should -Be @('.runIf runs on Windows only', '.includesIf included on Windows', '.excludesIf excluded off Windows')
    }

    It 'never makes live a gated test whose title is not read' {
        $variable = 'import { it } from "bun:test";' + "`n" +
            'it.skipIf(process.platform !== "win32")(titleFromVariable, () => {});' + "`n"
        (& $script:HitsMarker 'bun' $variable) | Should -BeTrue -Because 'the scan sees the gate'
        $g = @(Find-ClaudishInlineGatedTests -Text $variable)
        $g.Count | Should -Be 1
        $g[0].Title | Should -BeNullOrEmpty
        $entry = [pscustomobject]@{ Kind = 'bun'; Group = 'skipIf'; Scope = 'test'; Titles = @('titleFromVariable') }
        (Test-ClaudishWindowsOnlyGroup -Entry $entry -Text $variable) | Should -BeFalse -Because 'a title the file does not spell out cannot be told from a renamed one'
    }

    It 'surfaces a gate written through .each, and never makes it live' {
        # One modifier segment is read. `test.each(rows).skipIf(...)` is seen
        # by the scan - the file goes UNLISTED, which is the safe side - and
        # by no reader: the remedy is local, write the gate at the test.
        $each = 'import { test } from "bun:test";' + "`n" +
            'test.each([1, 2]).skipIf(process.platform !== "win32")("through each %d", (n) => {});' + "`n"
        (& $script:HitsMarker 'bun' $each) | Should -BeTrue -Because 'the scan must not drop it'
        @(Find-ClaudishInlineGatedTests -Text $each).Count | Should -Be 0
    }

    It 'reads a comment as a comment: a darwin gate stays out, a Windows gate is surfaced' {
        $mac = '// it.skipIf(process.platform !== "darwin")("an old mac test", () => {});' + "`n"
        (& $script:HitsMarker 'bun' $mac) | Should -BeFalse
        @(Find-ClaudishInlineGatedTests -Text $mac).Count | Should -Be 0
        # The scan surfaces a commented-out Windows gate, as main's net did;
        # and liveness counts its title as a call, so the entry goes STALE
        # until the dead line is deleted - the same rule as an alias entry.
        $win = $script:RealA + "`n" + '// it.skipIf(process.platform !== "win32")("an old windows test", () => {});' + "`n"
        (& $script:HitsMarker 'bun' $win) | Should -BeTrue
        (& $script:Live $script:EntryA $win) | Should -BeFalse
    }
}

Describe 'Windows-only test manifest - the runner, from a child interpreter (#1918)' {
    BeforeAll {
        $script:RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot '../..')).Path
        $script:Runner = Join-Path $script:RepoRoot 'scripts/tests/ci-windows-only.ps1'
        $script:Exe = (Get-Process -Id $PID).Path
        # The two files the manifest names: the anchors of every mutation
        # below, spelled once.
        $script:FileA = 'packages/cli/src/cwd-env-control.test.ts'
        $script:FileB = 'packages/cli/src/launch-env.test.ts'
        # One scratch root per test, with the two files the manifest names
        # copied in: the guard reads the TREE, so a scratch root is the only
        # way to make it red without touching the checkout - and a copy that
        # carries exactly the listed groups must stay GREEN, which is the
        # control that tells a red witness from a guard that is always red.
        $script:NewScratch = {
            param([string]$Name)
            $root = Join-Path $TestDrive $Name
            foreach ($rel in @('scripts/tests', 'packages/cli/src')) {
                New-Item -ItemType Directory -Path (Join-Path $root $rel) -Force | Out-Null
            }
            foreach ($rel in @($script:FileA, $script:FileB)) {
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
        # The manifest of a scratch root, read and rewritten by the tests
        # that mutate the ENTRIES (a scope, a duplicate, a pytest entry).
        $script:ReadScratchTable = {
            param([string]$Root)
            return [System.IO.File]::ReadAllText((Join-Path $Root 'scripts/tests/windows-only-tests.ps1'))
        }
        # The block of the entry that names a file: from its `[ordered]@{`
        # line to its closing brace line, newlines of either kind.
        $script:EntryBlock = {
            param([string]$Text, [string]$File)
            $pattern = "(?ms)^        \[ordered\]@\{\r?\n(?:(?!^        \}).)*?File   = '" + [regex]::Escape($File) + "'(?:(?!^        \}).)*?^        \}\r?\n"
            return [regex]::Match($Text, $pattern)
        }
        # A scratch test file of one describe, with the lines it is given.
        $script:TestFile = {
            param([string[]]$Lines)
            return ("import { describe, it, test } from `"bun:test`";`n" +
                "describe(`"a plain describe`", () => {`n" + (($Lines | ForEach-Object { '  ' + $_ + "`n" }) -join '') + "});`n")
        }
    }

    It 'lists both entries from the real tree, with their scope, under the interpreter that runs this suite' {
        $r = & $script:InvokeRunner $script:RepoRoot @('-ListOnly')
        $r.Code | Should -Be 0 -Because $r.Text
        $r.Text | Should -Match ('bun: ' + [regex]::Escape($script:FileA) + ' \[skipIf\] scope=test')
        $r.Text | Should -Match ('bun: ' + [regex]::Escape($script:FileB) + ' \[skipIf\] scope=test')
    }

    It 'is green on the real tree and prints how much it scanned' {
        $r = & $script:InvokeRunner $script:RepoRoot @('-CheckOnly')
        $r.Code | Should -Be 0 -Because $r.Text
        $r.Text | Should -Match 'WINDOWS-ONLY-GUARD: OK'
        $m = [regex]::Match($r.Text, '(\d+) file\(s\) scanned')
        $m.Success | Should -BeTrue -Because 'a guard that prints no scan size cannot be told from a blind one'
        [int]$m.Groups[1].Value | Should -BeGreaterThan 0
        # On the real tree the files that carry a Windows-only marker are the
        # manifest's own, and no other: the macOS-only suites of this tree
        # are not Windows-only groups.
        @([regex]::Matches($r.Text, '(?m)^\s+manifest: bun: (\S+)')).Count | Should -Be 2
        $r.Text | Should -Match '2 file\(s\) with a Windows-only marker'
    }

    It 'is green on a scratch tree that carries exactly the two listed groups (the control of the red witnesses)' {
        $root = & $script:NewScratch 'control'
        $r = & $script:InvokeRunner $root @('-CheckOnly')
        $r.Code | Should -Be 0 -Because $r.Text
        $r.Text | Should -Match 'WINDOWS-ONLY-GUARD: OK'
        $r.Text | Should -Match '2 file\(s\) with a Windows-only marker'
    }

    It 'stays green on a scratch tree carrying macOS-only gates: another platform is not a Windows-only group' {
        # The witness of this port (27/12): under the net of main this tree
        # read RED - eight files of replatform/v15 dc635235f were reported
        # UNLISTED on gates like these, and no listing was the remedy.
        $root = & $script:NewScratch 'mac-only'
        $f = Join-Path $root 'packages/cli/src/auth-antigravity.test.ts'
        [System.IO.File]::WriteAllText($f, (& $script:TestFile @(
                'describe.skipIf(process.platform !== "darwin")("Antigravity default shared-store reads", () => {});',
                'test.skipIf(process.platform !== "darwin" || !existsSync("/usr/bin/sandbox-exec"))("sandbox", () => {});',
                'it.skipIf(!IS_DARWIN)("macOS only", () => {});',
                'describe.skipIf(process.platform === "win32")("REQ-5: skipped on Windows", () => {});'
            )), [System.Text.UTF8Encoding]::new($false))
        $f2 = Join-Path $root 'scripts/test-macos-shape.test.ts'
        [System.IO.File]::WriteAllText($f2, (& $script:TestFile @('test.skipIf(process.platform !== "darwin")("reads the keychain", () => {});')),
            [System.Text.UTF8Encoding]::new($false))
        $r = & $script:InvokeRunner $root @('-CheckOnly')
        $r.Code | Should -Be 0 -Because $r.Text
        $r.Text | Should -Match 'WINDOWS-ONLY-GUARD: OK'
        $r.Text | Should -Match '2 file\(s\) with a Windows-only marker'
    }

    It 'goes red when a real file is copied but left out of the manifest <File>' -TestCases @(
        @{ File = 'packages/cli/src/cwd-env-control.test.ts' }
        @{ File = 'packages/cli/src/launch-env.test.ts' }
    ) {
        $root = & $script:NewScratch ('unlisted-' + [System.IO.Path]::GetFileNameWithoutExtension($File))
        # Remove the entry through its exact anchors, preserving the other.
        $table = & $script:ReadScratchTable $root
        $block = & $script:EntryBlock $table $File
        $block.Success | Should -BeTrue -Because 'the mutation must really find the entry'
        [System.IO.File]::WriteAllText((Join-Path $root 'scripts/tests/windows-only-tests.ps1'), $table.Remove($block.Index, $block.Length),
            [System.Text.UTF8Encoding]::new($false))
        $r = & $script:InvokeRunner $root @('-CheckOnly')
        $r.Code | Should -Be 1 -Because $r.Text
        $r.Text | Should -Match ('UNLISTED Windows-only group in ' + [regex]::Escape($File))
        # One guard failure: the other entry stays green.
        @([regex]::Matches($r.Text, 'WINDOWS-ONLY-GUARD: ')).Count | Should -Be 1
    }

    It 'goes red on a stale entry when its gate changes <Name>' -TestCases @(
        @{ Name = 'is removed'; File = 'packages/cli/src/cwd-env-control.test.ts'; Pattern = '\.skipIf\(process\.platform !== "win32"\)'; Replacement = '' }
        @{ Name = 'is removed'; File = 'packages/cli/src/launch-env.test.ts'; Pattern = '\.skipIf\(process\.platform !== "win32"\)'; Replacement = '' }
        @{ Name = 'skips ON Windows'; File = 'packages/cli/src/cwd-env-control.test.ts'; Pattern = '\.skipIf\(process\.platform !== "win32"\)'; Replacement = '.skipIf(process.platform === "win32")' }
        @{ Name = 'moves to another platform'; File = 'packages/cli/src/launch-env.test.ts'; Pattern = '\.skipIf\(process\.platform !== "win32"\)'; Replacement = '.skipIf(process.platform !== "darwin")' }
        @{ Name = 'is not spelled by its title any more'; File = 'packages/cli/src/cwd-env-control.test.ts'; Pattern = 'a home given as HOME alone'; Replacement = 'a home given as HOME' }
    ) {
        $root = & $script:NewScratch ('stale-' + ($File -replace '[^a-z]', '-'))
        $f = Join-Path $root $File
        $before = [System.IO.File]::ReadAllText($f)
        $text = $before -replace $Pattern, $Replacement
        $text | Should -Not -Be $before -Because ('the mutation must really change the file - ' + $Name)
        [System.IO.File]::WriteAllText($f, $text, [System.Text.UTF8Encoding]::new($false))
        $r = & $script:InvokeRunner $root @('-CheckOnly')
        $r.Code | Should -Be 1 -Because $r.Text
        $r.Text | Should -Match ('STALE entry ' + [regex]::Escape($File))
        # One guard failure, not a pile: the other entry stays green.
        @([regex]::Matches($r.Text, 'WINDOWS-ONLY-GUARD: ')).Count | Should -Be 1
    }

    It 'goes red on a stale entry when a listed file gains an unlisted Windows-only test <Name>' -TestCases @(
        @{ Name = 'through the same chain'; Line = '  it.skipIf(process.platform !== "win32")("a second gated test", () => {});' }
        @{ Name = 'through another chain'; Line = '  test.runIf(process.platform === "win32")("a second gated test", () => {});' }
    ) {
        $root = & $script:NewScratch ('stale-second-' + ($Name -replace '[^a-z]', '-'))
        $f = Join-Path $root $script:FileA
        $text = [System.IO.File]::ReadAllText($f)
        [System.IO.File]::WriteAllText($f, ($text + "`n" + $Line + "`n"), [System.Text.UTF8Encoding]::new($false))
        $r = & $script:InvokeRunner $root @('-CheckOnly')
        $r.Code | Should -Be 1 -Because $r.Text
        $r.Text | Should -Match ('STALE entry ' + [regex]::Escape($script:FileA))
        @([regex]::Matches($r.Text, 'WINDOWS-ONLY-GUARD: ')).Count | Should -Be 1
    }

    It 'stays green when a listed file gains tests that are not Windows-only' {
        $root = & $script:NewScratch 'grows-quietly'
        $f = Join-Path $root $script:FileA
        $text = [System.IO.File]::ReadAllText($f)
        [System.IO.File]::WriteAllText($f, ($text + "`n" +
            '  it("an ordinary test", () => {});' + "`n" +
            '  test.skipIf(process.platform !== "darwin")("macOS only", () => {});' + "`n" +
            '  test.skipIf(process.platform === "win32")("skipped on Windows", () => {});' + "`n"),
            [System.Text.UTF8Encoding]::new($false))
        $r = & $script:InvokeRunner $root @('-CheckOnly')
        $r.Code | Should -Be 0 -Because $r.Text
        $r.Text | Should -Match 'WINDOWS-ONLY-GUARD: OK'
    }

    It 'goes red on a scratch tree carrying an unlisted inline Windows-only test <Gate>' -TestCases @(
        @{ Gate = 'it.skipIf(process.platform !== "win32")' }
        @{ Gate = 'test.runIf(process.platform === "win32")' }
        @{ Gate = 'it.skipIf(!isWin)' }
        @{ Gate = 'it.skipIf(process.platform !== "darwin" || !isWindows)' }
    ) {
        $root = & $script:NewScratch ('unlisted-inline-' + ($Gate -replace '[^a-z]', '-'))
        $f = Join-Path $root 'packages/cli/src/team-inline-gate.test.ts'
        [System.IO.File]::WriteAllText($f, (& $script:TestFile @($Gate + '("a gated test", () => {});')),
            [System.Text.UTF8Encoding]::new($false))
        $r = & $script:InvokeRunner $root @('-CheckOnly')
        $r.Code | Should -Be 1 -Because $r.Text
        $r.Text | Should -Match 'UNLISTED Windows-only group in packages/cli/src/team-inline-gate\.test\.ts'
        @([regex]::Matches($r.Text, 'WINDOWS-ONLY-GUARD: ')).Count | Should -Be 1
    }

    It 'goes red on a scratch tree carrying a gated test written through .each, unlisted' {
        # Seen by the scan, by no reader: surfaced is the safe side.
        $root = & $script:NewScratch 'unlisted-each'
        $f = Join-Path $root 'packages/cli/src/team-each-gate.test.ts'
        [System.IO.File]::WriteAllText($f, ("import { test } from `"bun:test`";`n" +
            'test.each([1, 2]).skipIf(process.platform !== "win32")("through each %d", (n) => {});' + "`n"),
            [System.Text.UTF8Encoding]::new($false))
        $r = & $script:InvokeRunner $root @('-CheckOnly')
        $r.Code | Should -Be 1 -Because $r.Text
        $r.Text | Should -Match 'UNLISTED Windows-only group in packages/cli/src/team-each-gate\.test\.ts'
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

    It 'goes red on a scratch tree carrying an unlisted gate whose flag is only imported <Form>' -TestCases @(
        @{ Form = 'bare flag'; Import = ''; Gate = 'const itWin = isWindows ? it : it.skip;' }
        @{ Form = 'imported flag'; Import = "import { isWindows } from './platform.js';`n"; Gate = 'const itWin = isWindows ? it : it.skip;' }
    ) {
        # The review's blocking regression, as a RUNNER witness (#1949, 24/12):
        # main's line net reported these; this PR made the scanner defer to the
        # resolver, which cannot resolve an undeclared flag and went quiet - an
        # unlisted Windows-only group that no job runs. The scanner now fails
        # closed on an unresolved win flag with .skip on the NO arm.
        $root = & $script:NewScratch ('unresolved-' + ($Form -replace '[^a-z]', '-'))
        $f = Join-Path $root 'packages/cli/src/team-imported-gate.test.ts'
        [System.IO.File]::WriteAllText($f, ("import { describe, it } from 'bun:test';`n" + $Import + $Gate + "`n" +
                "describe(`"a plain describe`", () => {`n  itWin(`"a gated test`", () => {});`n});`n"),
            [System.Text.UTF8Encoding]::new($false))
        $r = & $script:InvokeRunner $root @('-CheckOnly')
        $r.Code | Should -Be 1 -Because $r.Text
        $r.Text | Should -Match 'UNLISTED Windows-only group in packages/cli/src/team-imported-gate\.test\.ts'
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

    It 'stays green on a scratch tree carrying a pytest class gated on another platform' {
        $root = & $script:NewScratch 'pytest-mac'
        $extra = Join-Path $root 'scripts/tests/test_mac_only_group.py'
        [System.IO.File]::WriteAllText($extra, (
                "import sys`nimport unittest`n`nIS_MAC = sys.platform == 'darwin'`n`n" +
                "@unittest.skipUnless(IS_MAC, 'macOS only')`n" +
                "class MacOnlyTests(unittest.TestCase):`n" +
                "    def test_keychain(self):`n        self.assertTrue(True)`n"),
            [System.Text.UTF8Encoding]::new($false))
        $r = & $script:InvokeRunner $root @('-CheckOnly')
        $r.Code | Should -Be 0 -Because $r.Text
        $r.Text | Should -Match 'WINDOWS-ONLY-GUARD: OK'
        $r.Text | Should -Match '2 file\(s\) with a Windows-only marker'
    }

    It 'reads a pytest entry through the guard: live, then STALE without its marker, and STALE on a renamed class' {
        # This tree lists no pytest group (main's test_iis49_hold_probe.py is
        # not in it); the pytest half of the guard must still work the day
        # one lands, so the entry is added to a SCRATCH copy of the manifest.
        $root = & $script:NewScratch 'pytest-entry'
        $py = Join-Path $root 'scripts/tests/test_win_group.py'
        $live = "import sys`nimport unittest`n`nIS_WIN = sys.platform == 'win32'`n`n" +
            "@unittest.skipUnless(IS_WIN, 'Windows only')`n" +
            "class WindowsOnlyTests(unittest.TestCase):`n    def test_nothing(self):`n        self.assertTrue(True)`n"
        [System.IO.File]::WriteAllText($py, $live, [System.Text.UTF8Encoding]::new($false))
        $table = & $script:ReadScratchTable $root
        $m = [regex]::Match($table, '(    return @\()(?<nl>\r?\n)')
        $m.Success | Should -BeTrue -Because 'the mutation must find the head of the manifest'
        $nl = $m.Groups['nl'].Value
        $entry = '        [ordered]@{' + $nl +
            "            Kind   = 'pytest'" + $nl +
            "            File   = 'scripts/tests/test_win_group.py'" + $nl +
            "            Group  = 'WindowsOnlyTests'" + $nl +
            '            Titles = @()' + $nl +
            "            Reason = 'pinned by the self-test'" + $nl +
            '        }' + $nl
        $tablePath = Join-Path $root 'scripts/tests/windows-only-tests.ps1'
        [System.IO.File]::WriteAllText($tablePath, $table.Insert($m.Index + $m.Length, $entry), [System.Text.UTF8Encoding]::new($false))
        $r = & $script:InvokeRunner $root @('-CheckOnly')
        $r.Code | Should -Be 0 -Because $r.Text
        $r.Text | Should -Match 'WINDOWS-ONLY-GUARD: OK'
        $r.Text | Should -Match '3 file\(s\) with a Windows-only marker'
        # A scope on a pytest entry is read nowhere: refused by name.
        [System.IO.File]::WriteAllText($tablePath, $table.Insert($m.Index + $m.Length, ($entry -replace 'Titles = @\(\)', "Scope  = 'file'")),
            [System.Text.UTF8Encoding]::new($false))
        $r = & $script:InvokeRunner $root @('-CheckOnly')
        $r.Code | Should -Be 1 -Because $r.Text
        $r.Text | Should -Match 'SCOPE on a pytest entry'
        [System.IO.File]::WriteAllText($tablePath, $table.Insert($m.Index + $m.Length, $entry), [System.Text.UTF8Encoding]::new($false))
        # The marker gone: STALE.
        [System.IO.File]::WriteAllText($py, "def test_plain():`n    assert True`n", [System.Text.UTF8Encoding]::new($false))
        $r = & $script:InvokeRunner $root @('-CheckOnly')
        $r.Code | Should -Be 1 -Because $r.Text
        $r.Text | Should -Match 'STALE entry scripts/tests/test_win_group\.py'
        @([regex]::Matches($r.Text, 'WINDOWS-ONLY-GUARD: ')).Count | Should -Be 1
        # The class renamed under its marker: STALE, said in the group's terms.
        $renamed = $live -replace 'class WindowsOnlyTests\b', 'class RenamedTests'
        ($renamed -cne $live) | Should -BeTrue
        [System.IO.File]::WriteAllText($py, $renamed, [System.Text.UTF8Encoding]::new($false))
        $r = & $script:InvokeRunner $root @('-CheckOnly')
        $r.Code | Should -Be 1 -Because $r.Text
        $r.Text | Should -Match 'STALE entry scripts/tests/test_win_group\.py'
        $r.Text | Should -Match 'no longer declared through a Windows-only marker'
    }

    It 'refuses a scope nothing reads <Name>' -TestCases @(
        @{ Name = 'an unknown one'; Pattern = "(?m)^            Scope  = 'test'"; Replacement = "            Scope  = 'tests'"; Why = "UNKNOWN scope 'tests' for the bun entry" }
        @{ Name = 'none, on an entry whose file writes no alias'; Pattern = "(?m)^            Scope  = 'test'\r?\n"; Replacement = ''; Why = 'STALE entry packages/cli/src/cwd-env-control\.test\.ts' }
    ) {
        $root = & $script:NewScratch ('scope-' + ($Name -replace '[^a-z]', '-'))
        $table = & $script:ReadScratchTable $root
        $mutant = $table -replace $Pattern, $Replacement
        ($mutant -cne $table) | Should -BeTrue -Because 'the mutation must really change the manifest'
        [System.IO.File]::WriteAllText((Join-Path $root 'scripts/tests/windows-only-tests.ps1'), $mutant, [System.Text.UTF8Encoding]::new($false))
        $r = & $script:InvokeRunner $root @('-CheckOnly')
        $r.Code | Should -Be 1 -Because $r.Text
        $r.Text | Should -Match $Why
    }

    It 'refuses two entries for one file: one entry per file is what makes one chain per file' {
        $root = & $script:NewScratch 'duplicate'
        $table = & $script:ReadScratchTable $root
        $block = & $script:EntryBlock $table $script:FileA
        $block.Success | Should -BeTrue
        [System.IO.File]::WriteAllText((Join-Path $root 'scripts/tests/windows-only-tests.ps1'), $table.Insert($block.Index + $block.Length, $block.Value),
            [System.Text.UTF8Encoding]::new($false))
        $r = & $script:InvokeRunner $root @('-CheckOnly')
        $r.Code | Should -Be 1 -Because $r.Text
        $r.Text | Should -Match ('DUPLICATE entry ' + [regex]::Escape($script:FileA))
    }

    It 'refuses an empty root instead of reporting a green guard' {
        $root = Join-Path $TestDrive 'empty-root'
        New-Item -ItemType Directory -Path $root -Force | Out-Null
        $r = & $script:InvokeRunner $root @('-CheckOnly')
        $r.Code | Should -Not -Be 0 -Because $r.Text
    }

    It 'prints the bun it runs and the bun the repo pins, before the first group' {
        $r = & $script:InvokeRunner $script:RepoRoot @('-CheckOnly')
        $r.Code | Should -Be 0 -Because $r.Text
        $r.Text | Should -Match 'WINDOWS-ONLY-BUN: bun \S+, pin \S+'
        $pin = (Get-Content -LiteralPath (Join-Path $script:RepoRoot '.bun-version') -Raw).Trim()
        $pin | Should -Not -BeNullOrEmpty
        $r.Text | Should -Match ('WINDOWS-ONLY-BUN: bun \S+, pin ' + [regex]::Escape($pin))
    }

    It 'is strict in the guard and continues on a native error in the run' {
        # The guard section stays strict: a failure there must be a failure,
        # not a line of text.
        $text = [System.IO.File]::ReadAllText($script:Runner)
        $stop = $text.IndexOf("`$ErrorActionPreference = 'Stop'")
        $stop | Should -BeGreaterThan -1 -Because 'the runner sets a preference at all'
        # The run section does not: under Windows PowerShell 5.1 a native
        # command's stderr line is an ErrorRecord under 2>&1, and a Stop
        # preference turns the FIRST one into a thrown error - bun and pytest
        # write their whole log there (measured 27/12: NativeCommandError
        # before any verdict was read). The verdict is read from the exit
        # code and the report, never from a throw that hides them.
        $run = $text.IndexOf('# ---- run each entry')
        $run | Should -BeGreaterThan 0 -Because 'the run section is the one the preference applies to'
        $stop | Should -BeLessThan $run -Because 'the guard is strict'
        $pref = $text.IndexOf("`$ErrorActionPreference = 'Continue'")
        $pref | Should -BeGreaterThan $run -Because 'the preference must be set in the run section'
        $pref | Should -BeLessThan ($text.IndexOf('foreach ($e in $entries)', $run)) -Because 'the preference must be set BEFORE the first group runs'
    }
}

Describe 'Windows-only test manifest - the bun version line (#1949)' {
    BeforeAll {
        . (Join-Path $PSScriptRoot 'windows-only-tests.ps1')
        $script:RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot '../..')).Path
    }

    It 'prints the bun that runs and the bun the repo pins' {
        $line = Get-ClaudishBunVersionLine -Root $script:RepoRoot
        $line | Should -Match '^bun \S+, pin \S+'
        $pin = (Get-Content -LiteralPath (Join-Path $script:RepoRoot '.bun-version') -Raw).Trim()
        $pin | Should -Not -BeNullOrEmpty
        $line | Should -Match ('^bun \S+, pin ' + [regex]::Escape($pin) + '($| )')
    }

    It 'says so when the bun that runs is not the pinned one' {
        $root = Join-Path $TestDrive 'wrong-pin'
        New-Item -ItemType Directory -Path $root -Force | Out-Null
        [System.IO.File]::WriteAllText((Join-Path $root '.bun-version'), "0.0.0-not-a-real-bun`n", [System.Text.UTF8Encoding]::new($false))
        $line = Get-ClaudishBunVersionLine -Root $root
        $line | Should -Match 'pin 0\.0\.0-not-a-real-bun'
        $line | Should -Match 'THEY DIFFER'
    }
}
