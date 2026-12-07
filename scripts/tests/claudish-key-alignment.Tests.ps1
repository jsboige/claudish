#Requires -Version 5.1
<#
  Suite for scripts/claudish-key-alignment.ps1 and scripts/lib/claudish-key.psm1.
  No docker and no real key: every key below is a 64-character dummy, and one
  test asserts the tool never prints any of them. Runs on pwsh 7 (Pester 6.1.0)
  and Windows PowerShell 5.1 (Pester 6.2.0).
#>

BeforeDiscovery {
    $script:RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
}

BeforeAll {
    $script:RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
    $script:ScriptPath = Join-Path $script:RepoRoot 'scripts\claudish-key-alignment.ps1'
    $script:ModulePath = Join-Path $script:RepoRoot 'scripts\lib\claudish-key.psm1'
    Import-Module $script:ModulePath -Force

    $script:KeyOld = ('a' * 64)
    $script:KeyCurrent = ('b' * 64)
    $script:KeyPrevious = ('c' * 64)
    $script:KeyOther = ('d' * 64)

    $script:TempRoot = Join-Path ([System.IO.Path]::GetTempPath()) ('claudish-key-' + [guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Path $script:TempRoot | Out-Null
    $script:CreatedFiles = @()

    $script:Utf8NoBom = New-Object System.Text.UTF8Encoding($false)
    $script:Utf8Bom = New-Object System.Text.UTF8Encoding($true)

    function New-Block {
        param(
            [string]$Key = $script:KeyCurrent,
            [string]$Separator = "`n",
            [switch]$NoKeyLine,
            [switch]$EmptyKeyValue
        )
        $lines = @('X-Claudish-Machine: test-seat')
        if (-not $NoKeyLine) {
            if ($EmptyKeyValue) { $lines += 'x-proxy-key:' } else { $lines += ('x-proxy-key: ' + $Key) }
        }
        return ($lines -join $Separator)
    }

    function Write-TestSettings {
        param(
            [string]$Name,
            [string]$Block,
            [switch]$NoEnvBlock,
            [switch]$UseBom,
            [string]$ExtraEnvName = '',
            [string]$ExtraEnvValue = '',
            [string]$RawText = ''
        )
        $path = Join-Path $script:TempRoot $Name
        if ($RawText) {
            $text = $RawText
        }
        else {
            $envOrdered = [ordered]@{
                ANTHROPIC_BASE_URL       = 'http://127.0.0.1:3000'
                ANTHROPIC_CUSTOM_HEADERS = $Block
            }
            if ($ExtraEnvName) { $envOrdered[$ExtraEnvName] = $ExtraEnvValue }
            $settings = [ordered]@{
                cleanupPeriodDays = 30
                env               = $envOrdered
                model             = 'sonnet'
                permissions       = [ordered]@{ allow = @() }
            }
            if ($NoEnvBlock) {
                $settings = [ordered]@{ cleanupPeriodDays = 30; model = 'sonnet' }
            }
            $text = $settings | ConvertTo-Json -Depth 10
        }
        $encoding = $script:Utf8NoBom
        if ($UseBom) { $encoding = $script:Utf8Bom }
        [System.IO.File]::WriteAllText($path, $text, $encoding)
        $script:CreatedFiles += $path
        return $path
    }

    function Write-TestDump {
        param(
            [string]$Name = 'env.txt',
            [string]$Key = $script:KeyCurrent,
            [string]$Previous = $script:KeyPrevious,
            [switch]$NoKey
        )
        $lines = @('PATH=/usr/local/bin', 'CLAUDISH_MACHINE=test-seat')
        if (-not $NoKey) { $lines += ('CLAUDISH_PROXY_KEY=' + $Key) }
        if ($Previous) { $lines += ('CLAUDISH_PROXY_KEY_PREVIOUS=' + $Previous) }
        $path = Join-Path $script:TempRoot $Name
        [System.IO.File]::WriteAllText($path, ($lines -join "`n"), $script:Utf8NoBom)
        $script:CreatedFiles += $path
        return $path
    }

    function Invoke-Tool {
        # Named binding only: an ARRAY splat binds positionally (a trailing '-Apply'
        # lands in the next positional parameter), a hashtable splat binds by name.
        param([string]$Settings, [string]$Dump, [switch]$Apply, [string]$EnvFile = '', [string]$ToolPath = '')
        $bound = @{ SettingsPath = $Settings; ContainerEnvDump = $Dump }
        if ($Apply) { $bound['Apply'] = $true }
        if ($EnvFile) { $bound['EnvFile'] = $EnvFile }
        if (-not $ToolPath) { $ToolPath = $script:ScriptPath }
        $output = (& $ToolPath @bound 2>&1) -join "`n"
        return [pscustomobject]@{ Exit = $LASTEXITCODE; Output = $output }
    }

    function New-SandboxTool {
        # A copy of the tool ONE exact edit away from the delivered one: a fault put
        # there on purpose, to see a guard refuse it. By default the edit is in the
        # copy's MODULE, the one it imports, under the module's own name --
        # Restore-DeliveredModule puts the delivered one back on top afterwards.
        # -InScript puts the edit in the copy's SCRIPT instead, its module being the
        # delivered one: for a guard that lives in the script and has nothing to
        # refuse unless the script itself is at fault.
        # It fails loudly when the anchor is not found exactly once: a fault that
        # lands elsewhere is not the fault the test is about.
        param([string]$Name, [string]$Anchor, [string]$With, [switch]$InScript)
        $sandbox = Join-Path $script:TempRoot $Name
        $lib = Join-Path $sandbox 'lib'
        New-Item -ItemType Directory -Path $lib | Out-Null
        $module = [System.IO.File]::ReadAllText($script:ModulePath)
        $tool = Join-Path $sandbox 'claudish-key-alignment.ps1'
        if ($InScript) {
            # Decoded with its BOM, if it has one, as a first character: written back
            # without one, it comes out as the same three bytes.
            $source = [System.Text.Encoding]::UTF8.GetString([System.IO.File]::ReadAllBytes($script:ScriptPath))
            $target = 'script'
        }
        else {
            $source = $module
            $target = 'module'
        }
        $found = ([regex]::Matches($source, [regex]::Escape($Anchor))).Count
        if ($found -ne 1) {
            throw ("the anchor is found {0} time(s) in the {1}, expected exactly 1: {2}" -f $found, $target, $Anchor.Trim())
        }
        if ($InScript) {
            [System.IO.File]::WriteAllText((Join-Path $lib 'claudish-key.psm1'), $module, $script:Utf8NoBom)
            [System.IO.File]::WriteAllText($tool, $source.Replace($Anchor, $With), $script:Utf8NoBom)
        }
        else {
            [System.IO.File]::WriteAllText((Join-Path $lib 'claudish-key.psm1'), $source.Replace($Anchor, $With), $script:Utf8NoBom)
            Copy-Item -LiteralPath $script:ScriptPath -Destination $tool
        }
        return $tool
    }

    function Restore-DeliveredModule {
        # Measured 06/12 on pwsh 7.6 and Windows PowerShell 5.1: once a tool copy has
        # run in this session, both modules are loaded and the copy's is the one
        # Set-HeaderValue resolves to. The copy's is removed, the delivered one is
        # imported again.
        Get-Module -Name 'claudish-key' | Where-Object { $_.Path -ne $script:ModulePath } | Remove-Module -Force
        Import-Module $script:ModulePath -Force
    }

    function Remove-TreeByLiteralPath {
        # Empties a directory OF THIS SUITE from its leaves up: its subdirectories,
        # then its files, then the directory itself, each addressed by its literal
        # path -- no wildcard, no -Recurse, and nothing outside the suite's own GUID
        # directory.
        param([string]$Path)
        $root = $script:TempRoot.TrimEnd('\') + '\'
        if (-not $Path.StartsWith($root, [System.StringComparison]::OrdinalIgnoreCase)) {
            throw ('refusing to remove anything outside ' + $root + ': ' + $Path)
        }
        foreach ($dir in @(Get-ChildItem -LiteralPath $Path -Directory -Force)) { Remove-TreeByLiteralPath -Path $dir.FullName }
        foreach ($file in @(Get-ChildItem -LiteralPath $Path -File -Force)) { Remove-Item -LiteralPath $file.FullName -Force }
        Remove-Item -LiteralPath $Path -Force
    }
}

AfterAll {
    # Named files first (backups included), then a tool copy's directory (its
    # files, then itself, by literal path), then the GUID directory itself: no
    # recursive delete.
    if (Test-Path -LiteralPath $script:TempRoot) {
        $leftovers = @(Get-ChildItem -LiteralPath $script:TempRoot -Force)
        foreach ($item in $leftovers) {
            if (-not $item.PSIsContainer) { Remove-Item -LiteralPath $item.FullName -Force }
            else { Remove-TreeByLiteralPath -Path $item.FullName }
        }
        Remove-Item -LiteralPath $script:TempRoot -Force
    }
}

Describe 'claudish-key module' {

    Context 'fingerprint' {
        It 'is the first 8 sha256 hex digits, upper case (known vector sha256("abc"))' {
            Get-KeyFingerprint 'abc' | Should -Be 'BA7816BF'
        }
        It 'is null for null and for the empty string' {
            $null -eq (Get-KeyFingerprint $null) | Should -BeTrue
            $null -eq (Get-KeyFingerprint '') | Should -BeTrue
        }
        It 'is stable for one value and distinct for two' {
            (Get-KeyFingerprint $script:KeyOld) | Should -Be (Get-KeyFingerprint $script:KeyOld)
            (Get-KeyFingerprint $script:KeyOld) | Should -Not -Be (Get-KeyFingerprint $script:KeyCurrent)
            (Get-KeyFingerprint $script:KeyOld).Length | Should -Be 8
        }
    }

    Context 'header block' {
        It 'reads the separator the block uses' {
            (Get-HeaderSeparator "a`nb") | Should -Be "`n"
            (Get-HeaderSeparator "a`r`nb") | Should -Be "`r`n"
            (Get-HeaderSeparator '') | Should -Be "`n"
        }
        It 'splits a block into its lines and an empty block into none' {
            @(Get-HeaderLines "a`nb`nc").Count | Should -Be 3
            @(Get-HeaderLines 'a').Count | Should -Be 1
            @(Get-HeaderLines '').Count | Should -Be 0
            @(Get-HeaderLines $null).Count | Should -Be 0
        }
        It 'joins lines back with the separator' {
            (Join-HeaderLines -Lines @('a', 'b') -Separator "`r`n") | Should -Be "a`r`nb"
            (Join-HeaderLines -Lines @() -Separator "`n") | Should -Be ''
        }
        It 'finds a header value by name, case-insensitively' {
            # Parentheses matter: in an array literal the comma binds TIGHTER than '+',
            # so @('a', 'b' + $k) is three elements ('a', 'b', $k) -- and the key line
            # would read as empty.
            $lines = @('X-Claudish-Machine: seat', ('x-proxy-key: ' + $script:KeyOld))
            $entry = Get-HeaderEntry -Lines $lines -Name 'X-Proxy-Key'
            $entry.Value | Should -Be $script:KeyOld
            $entry.Index | Should -Be 1
            $entry.ValueStart | Should -Be 13
        }
        It 'tells an absent line from an empty one' {
            $null -eq (Get-HeaderEntry -Lines @('X-Claudish-Machine: seat') -Name 'x-proxy-key') | Should -BeTrue
            $entry = Get-HeaderEntry -Lines @('x-proxy-key:') -Name 'x-proxy-key'
            $null -eq $entry | Should -BeFalse
            $entry.Value | Should -Be ''
        }
        It 'does not take a line that merely contains the name' {
            $null -eq (Get-HeaderEntry -Lines @('note: x-proxy-key lives elsewhere') -Name 'x-proxy-key') | Should -BeTrue
        }
        It 'replaces one value and keeps every other character' {
            $lines = @('X-Claudish-Machine: seat', ('x-proxy-key: ' + $script:KeyOld))
            $new = @(Set-HeaderValue -Lines $lines -Name 'x-proxy-key' -Value $script:KeyCurrent)
            $new.Count | Should -Be 2
            $new[0] | Should -Be 'X-Claudish-Machine: seat'
            $new[1] | Should -Be ('x-proxy-key: ' + $script:KeyCurrent)
        }
        It 'fills an empty value in place and appends a missing line' {
            $new = @(Set-HeaderValue -Lines @('x-proxy-key:') -Name 'x-proxy-key' -Value $script:KeyCurrent)
            $new[0] | Should -Be ('x-proxy-key: ' + $script:KeyCurrent)
            $new = @(Set-HeaderValue -Lines @('X-Claudish-Machine: seat') -Name 'x-proxy-key' -Value $script:KeyCurrent)
            $new.Count | Should -Be 2
            $new[1] | Should -Be ('x-proxy-key: ' + $script:KeyCurrent)
        }
        It 'writes the rewritten line in the colon-space form, whatever stood around the old value' {
            # The name stays as written; the whitespace around the old value is not kept:
            # it is not part of the value, and "^x-proxy-key: <value>" is the form the
            # wiring guard greps for.
            $current = $script:KeyCurrent
            $cases = @(
                @{ Line = ('x-proxy-key: ' + $script:KeyOld); Expected = ('x-proxy-key: ' + $current) },
                @{ Line = ('x-proxy-key:  ' + $script:KeyOld); Expected = ('x-proxy-key: ' + $current) },
                @{ Line = ('x-proxy-key:' + $script:KeyOld); Expected = ('x-proxy-key: ' + $current) },
                @{ Line = ("x-proxy-key:`t" + $script:KeyOld); Expected = ('x-proxy-key: ' + $current) },
                @{ Line = ('x-proxy-key: ' + $script:KeyOld + '  '); Expected = ('x-proxy-key: ' + $current) },
                @{ Line = 'x-proxy-key:'; Expected = ('x-proxy-key: ' + $current) },
                @{ Line = 'x-proxy-key:   '; Expected = ('x-proxy-key: ' + $current) },
                @{ Line = "x-proxy-key:`t"; Expected = ('x-proxy-key: ' + $current) },
                @{ Line = ('X-Proxy-Key: ' + $script:KeyOld); Expected = ('X-Proxy-Key: ' + $current) }
            )
            foreach ($case in $cases) {
                $new = @(Set-HeaderValue -Lines @('X-Claudish-Machine: seat', $case.Line) -Name 'x-proxy-key' -Value $current)
                ($new -join '|') | Should -Be ('X-Claudish-Machine: seat|' + $case.Expected) -Because ('the line as written is ' + $case.Line.Length + ' characters long')
            }
        }
        It 'appends a missing line in the place of the empty line(s) a trailing separator leaves' {
            # Get-HeaderLines keeps an empty last line when a block ends with its
            # separator: a header appended after it would sit behind an empty line.
            $keyLine = 'x-proxy-key: ' + $script:KeyCurrent
            $new = @(Set-HeaderValue -Lines @('X-Claudish-Machine: seat', '') -Name 'x-proxy-key' -Value $script:KeyCurrent)
            ($new -join '|') | Should -Be ('X-Claudish-Machine: seat|' + $keyLine)
            $new = @(Set-HeaderValue -Lines @('X-Claudish-Machine: seat', '', '') -Name 'x-proxy-key' -Value $script:KeyCurrent)
            ($new -join '|') | Should -Be ('X-Claudish-Machine: seat|' + $keyLine)
            $new = @(Set-HeaderValue -Lines @('', '') -Name 'x-proxy-key' -Value $script:KeyCurrent)
            ($new -join '|') | Should -Be $keyLine
            # An empty line that is not trailing is content: it stays where it is.
            $new = @(Set-HeaderValue -Lines @('A: b', '', 'C: d') -Name 'x-proxy-key' -Value $script:KeyCurrent)
            ($new -join '|') | Should -Be ('A: b||C: d|' + $keyLine)
        }
        It 'lists every line of a name: a block can carry a header twice' {
            $lines = @(('x-proxy-key: ' + $script:KeyCurrent), ('X-Proxy-Key: ' + $script:KeyOther), 'X-Claudish-Machine: seat')
            $all = @(Get-HeaderEntries -Lines $lines -Name 'x-proxy-key')
            $all.Count | Should -Be 2
            $all[0].Index | Should -Be 0
            $all[0].Value | Should -Be $script:KeyCurrent
            $all[1].Index | Should -Be 1
            $all[1].Value | Should -Be $script:KeyOther
            @(Get-HeaderEntries -Lines @('X-Claudish-Machine: seat') -Name 'x-proxy-key').Count | Should -Be 0
            (Get-HeaderEntry -Lines $lines -Name 'x-proxy-key').Index | Should -Be 0
        }
        It 'refuses to rewrite a header the block carries twice' {
            $lines = @(('x-proxy-key: ' + $script:KeyOld), ('x-proxy-key: ' + $script:KeyOther))
            { Set-HeaderValue -Lines $lines -Name 'x-proxy-key' -Value $script:KeyCurrent } | Should -Throw -ExpectedMessage '*occurs 2 times*'
            $lines[0] | Should -Be ('x-proxy-key: ' + $script:KeyOld)
        }
        It 'preserves a CRLF separator through split and join' {
            $block = "X-Claudish-Machine: seat`r`nx-proxy-key: " + $script:KeyOld
            $sep = Get-HeaderSeparator $block
            $lines = @(Get-HeaderLines $block)
            $new = @(Set-HeaderValue -Lines $lines -Name 'x-proxy-key' -Value $script:KeyCurrent)
            $rebuilt = Join-HeaderLines -Lines $new -Separator $sep
            $rebuilt | Should -Be ("X-Claudish-Machine: seat`r`nx-proxy-key: " + $script:KeyCurrent)
        }
    }

    Context 'environment' {
        It 'reads a name and splits on the first equals only' {
            $lines = @('A=1', ('CLAUDISH_PROXY_KEY=' + $script:KeyOld), 'B=x=y')
            (Get-EnvValue -Lines $lines -Name 'CLAUDISH_PROXY_KEY') | Should -Be $script:KeyOld
            (Get-EnvValue -Lines $lines -Name 'B') | Should -Be 'x=y'
        }
        It 'ignores comments and blank lines, and is case-sensitive' {
            $lines = @('', '#CLAUDISH_PROXY_KEY=commented', ' claudish_proxy_key=lower')
            $null -eq (Get-EnvValue -Lines $lines -Name 'CLAUDISH_PROXY_KEY') | Should -BeTrue
        }
        It 'strips surrounding quotes' {
            (Get-EnvValue -Lines @('K="value"') -Name 'K') | Should -Be 'value'
            (Get-EnvValue -Lines @("K='value'") -Name 'K') | Should -Be 'value'
        }
        It 'returns null for an absent name' {
            $null -eq (Get-EnvValue -Lines @('A=1') -Name 'CLAUDISH_PROXY_KEY') | Should -BeTrue
        }
    }

    Context 'verdict' {
        It 'names each state' {
            (Get-KeyAlignmentVerdict -ClientValue $script:KeyCurrent -ContainerValue $script:KeyCurrent -PreviousValue $script:KeyPrevious) | Should -Be 'aligned'
            (Get-KeyAlignmentVerdict -ClientValue $script:KeyPrevious -ContainerValue $script:KeyCurrent -PreviousValue $script:KeyPrevious) | Should -Be 'aligned-with-previous'
            (Get-KeyAlignmentVerdict -ClientValue $script:KeyOld -ContainerValue $script:KeyCurrent -PreviousValue $script:KeyPrevious) | Should -Be 'divergent'
            (Get-KeyAlignmentVerdict -ClientValue $null -ContainerValue $script:KeyCurrent -PreviousValue $script:KeyPrevious -ClientLinePresent $false) | Should -Be 'client-header-missing'
            (Get-KeyAlignmentVerdict -ClientValue '' -ContainerValue $script:KeyCurrent -PreviousValue $script:KeyPrevious -ClientLinePresent $true) | Should -Be 'client-value-empty'
            (Get-KeyAlignmentVerdict -ClientValue $script:KeyCurrent -ContainerValue '' -PreviousValue '' ) | Should -Be 'container-key-unreadable'
            (Get-KeyAlignmentVerdict -ClientValue $null -ContainerValue $script:KeyCurrent -ClientEnvPresent $false) | Should -Be 'client-env-missing'
            # Whatever the first line holds, a header carried twice is named, not read.
            (Get-KeyAlignmentVerdict -ClientValue $script:KeyCurrent -ContainerValue $script:KeyCurrent -PreviousValue $script:KeyPrevious -ClientLineCount 2) | Should -Be 'client-header-duplicated'
        }
        It 'marks exactly the repairable verdicts actionable' {
            Test-KeyAlignmentActionable 'aligned' | Should -BeFalse
            Test-KeyAlignmentActionable 'container-key-unreadable' | Should -BeFalse
            Test-KeyAlignmentActionable 'client-env-missing' | Should -BeFalse
            Test-KeyAlignmentActionable 'divergent' | Should -BeTrue
            Test-KeyAlignmentActionable 'aligned-with-previous' | Should -BeTrue
            Test-KeyAlignmentActionable 'client-header-missing' | Should -BeTrue
            Test-KeyAlignmentActionable 'client-value-empty' | Should -BeTrue
            Test-KeyAlignmentActionable 'client-header-duplicated' | Should -BeFalse
        }
    }
}

Describe 'claudish-key-alignment.ps1' {

    Context 'report mode' {
        It 'exits 0 and writes nothing when the client carries the container key' {
            $settings = Write-TestSettings -Name 'aligned.json' -Block (New-Block $script:KeyCurrent)
            $dump = Write-TestDump -Name 'aligned.env'
            $before = [System.IO.File]::ReadAllBytes($settings)
            $r = Invoke-Tool -Settings $settings -Dump $dump
            $r.Exit | Should -Be 0
            $r.Output | Should -Match 'VERDICT aligned'
            ([System.IO.File]::ReadAllBytes($settings).Length) | Should -Be $before.Length
        }
        It 'exits 3 on a divergent client key' {
            $settings = Write-TestSettings -Name 'divergent.json' -Block (New-Block $script:KeyOld)
            $dump = Write-TestDump -Name 'divergent.env'
            $r = Invoke-Tool -Settings $settings -Dump $dump
            $r.Exit | Should -Be 3
            $r.Output | Should -Match 'VERDICT divergent'
            $r.Output | Should -Match 'run with -Apply'
        }
        It 'exits 3 when the client still rides the accepted PREVIOUS window' {
            $settings = Write-TestSettings -Name 'previous.json' -Block (New-Block $script:KeyPrevious)
            $dump = Write-TestDump -Name 'previous.env'
            $r = Invoke-Tool -Settings $settings -Dump $dump
            $r.Exit | Should -Be 3
            $r.Output | Should -Match 'VERDICT aligned-with-previous'
            $r.Output | Should -Match 'only while that window is open'
        }
        It 'exits 3 when the header block has no key line' {
            $settings = Write-TestSettings -Name 'noline.json' -Block (New-Block -NoKeyLine)
            $dump = Write-TestDump -Name 'noline.env'
            $r = Invoke-Tool -Settings $settings -Dump $dump
            $r.Exit | Should -Be 3
            $r.Output | Should -Match 'VERDICT client-header-missing'
        }
        It 'exits 1 when the settings file has no env block' {
            $settings = Write-TestSettings -Name 'noenv.json' -Block '' -NoEnvBlock
            $dump = Write-TestDump -Name 'noenv.env'
            $r = Invoke-Tool -Settings $settings -Dump $dump
            $r.Exit | Should -Be 1
            $r.Output | Should -Match 'UNREADABLE'
        }
        It 'exits 1 when the reference key is absent' {
            $settings = Write-TestSettings -Name 'noref.json' -Block (New-Block $script:KeyCurrent)
            $dump = Write-TestDump -Name 'noref.env' -NoKey
            $r = Invoke-Tool -Settings $settings -Dump $dump
            $r.Exit | Should -Be 1
            $r.Output | Should -Match 'container-key-unreadable|nothing can be concluded'
        }
        It 'exits 1 when the settings file is not valid JSON' {
            $settings = Write-TestSettings -Name 'badjson.json' -Block '' -RawText '{ "env": '
            $dump = Write-TestDump -Name 'badjson.env'
            $r = Invoke-Tool -Settings $settings -Dump $dump
            $r.Exit | Should -Be 1
            $r.Output | Should -Match 'not valid JSON'
        }
        It 'never prints a key value, on any verdict' {
            $dumps = @()
            $dumps += , @((Write-TestSettings -Name 'leak-a.json' -Block (New-Block $script:KeyOld)), (Write-TestDump -Name 'leak-a.env'))
            $dumps += , @((Write-TestSettings -Name 'leak-b.json' -Block (New-Block $script:KeyCurrent)), (Write-TestDump -Name 'leak-b.env'))
            $dumps += , @((Write-TestSettings -Name 'leak-c.json' -Block (New-Block -NoKeyLine)), (Write-TestDump -Name 'leak-c.env'))
            foreach ($pair in $dumps) {
                $r = Invoke-Tool -Settings $pair[0] -Dump $pair[1]
                $r.Output.Contains($script:KeyOld) | Should -BeFalse
                $r.Output.Contains($script:KeyCurrent) | Should -BeFalse
                $r.Output.Contains($script:KeyPrevious) | Should -BeFalse
            }
        }
        It 'reports the env file as informational, equal or differs' {
            $settings = Write-TestSettings -Name 'envfile.json' -Block (New-Block $script:KeyCurrent)
            $dump = Write-TestDump -Name 'envfile.env'
            $same = Join-Path $script:TempRoot 'same.env'
            [System.IO.File]::WriteAllText($same, ('CLAUDISH_PROXY_KEY=' + $script:KeyCurrent + "`n"), $script:Utf8NoBom)
            $script:CreatedFiles += $same
            $r = Invoke-Tool -Settings $settings -Dump $dump -EnvFile $same
            $r.Exit | Should -Be 0
            $r.Output | Should -Match 'equal to the container'
            $other = Join-Path $script:TempRoot 'other.env'
            [System.IO.File]::WriteAllText($other, ('CLAUDISH_PROXY_KEY=' + $script:KeyOther + "`n"), $script:Utf8NoBom)
            $script:CreatedFiles += $other
            $r = Invoke-Tool -Settings $settings -Dump $dump -EnvFile $other
            $r.Exit | Should -Be 0
            $r.Output | Should -Match 'the next recreate would change the running key'
        }
    }

    Context '-Apply' {
        It 'repairs a divergent client, writes a backup, and changes nothing else' {
            $settings = Write-TestSettings -Name 'apply-divergent.json' -Block (New-Block $script:KeyOld)
            $dump = Write-TestDump -Name 'apply-divergent.env'
            $originalText = [System.IO.File]::ReadAllText($settings)
            $r = Invoke-Tool -Settings $settings -Dump $dump -Apply
            $r.Exit | Should -Be 0
            $r.Output | Should -Match 'APPLIED'
            $newText = [System.IO.File]::ReadAllText($settings)
            -not ($newText -ceq $originalText) | Should -BeTrue
            $restored = $newText.Replace($script:KeyCurrent, $script:KeyOld)
            $restored -ceq $originalText | Should -BeTrue
            $backups = @(Get-ChildItem -LiteralPath $script:TempRoot -Filter 'apply-divergent.json.bak-*')
            $backups.Count | Should -Be 1
            ([System.IO.File]::ReadAllText($backups[0].FullName)) -ceq $originalText | Should -BeTrue
            $script:CreatedFiles += $backups[0].FullName
            $r = Invoke-Tool -Settings $settings -Dump $dump
            $r.Exit | Should -Be 0
            $r.Output | Should -Match 'VERDICT aligned'
        }
        It 'adds a missing key line and keeps the other header line first' {
            $settings = Write-TestSettings -Name 'apply-noline.json' -Block (New-Block -NoKeyLine)
            $dump = Write-TestDump -Name 'apply-noline.env'
            $r = Invoke-Tool -Settings $settings -Dump $dump -Apply
            $r.Exit | Should -Be 0
            $obj = [System.IO.File]::ReadAllText($settings) | ConvertFrom-Json
            $block = [string]$obj.env.ANTHROPIC_CUSTOM_HEADERS
            $lines = @(Get-HeaderLines $block)
            $lines[0] | Should -Be 'X-Claudish-Machine: test-seat'
            $lines[1] | Should -Be ('x-proxy-key: ' + $script:KeyCurrent)
        }
        It 'writes nothing when already aligned' {
            $settings = Write-TestSettings -Name 'apply-aligned.json' -Block (New-Block $script:KeyCurrent)
            $dump = Write-TestDump -Name 'apply-aligned.env'
            $r = Invoke-Tool -Settings $settings -Dump $dump -Apply
            $r.Exit | Should -Be 0
            $r.Output | Should -Match 'VERDICT aligned'
            @(Get-ChildItem -LiteralPath $script:TempRoot -Filter 'apply-aligned.json.bak-*').Count | Should -Be 0
        }
        It 'preserves a UTF-8 BOM' {
            $settings = Write-TestSettings -Name 'apply-bom.json' -Block (New-Block $script:KeyOld) -UseBom
            $dump = Write-TestDump -Name 'apply-bom.env'
            $r = Invoke-Tool -Settings $settings -Dump $dump -Apply
            $r.Exit | Should -Be 0
            $bytes = [System.IO.File]::ReadAllBytes($settings)
            $bytes[0] | Should -Be 0xEF
            $bytes[1] | Should -Be 0xBB
            $bytes[2] | Should -Be 0xBF
            $backups = @(Get-ChildItem -LiteralPath $script:TempRoot -Filter 'apply-bom.json.bak-*')
            $script:CreatedFiles += $backups[0].FullName
        }
        It 'preserves a CRLF separator inside the header block' {
            $block = New-Block -Key $script:KeyOld -Separator "`r`n"
            $settings = Write-TestSettings -Name 'apply-crlf.json' -Block $block
            $dump = Write-TestDump -Name 'apply-crlf.env'
            $r = Invoke-Tool -Settings $settings -Dump $dump -Apply
            $r.Exit | Should -Be 0
            $obj = [System.IO.File]::ReadAllText($settings) | ConvertFrom-Json
            ([string]$obj.env.ANTHROPIC_CUSTOM_HEADERS).Contains("`r`n") | Should -BeTrue
            $backups = @(Get-ChildItem -LiteralPath $script:TempRoot -Filter 'apply-crlf.json.bak-*')
            $script:CreatedFiles += $backups[0].FullName
        }
        It 'refuses when the header block occurs twice' {
            $dup = New-Block $script:KeyOld
            $settings = Write-TestSettings -Name 'apply-dup.json' -Block $dup -ExtraEnvName 'X_COPY' -ExtraEnvValue $dup
            $dump = Write-TestDump -Name 'apply-dup.env'
            $before = [System.IO.File]::ReadAllText($settings)
            $r = Invoke-Tool -Settings $settings -Dump $dump -Apply
            $r.Exit | Should -Be 2
            $r.Output | Should -Match 'more than once'
            ([System.IO.File]::ReadAllText($settings)) -ceq $before | Should -BeTrue
        }
        It 'writes nothing on an unreadable settings file' {
            $settings = Write-TestSettings -Name 'apply-bad.json' -Block '' -RawText 'not json at all'
            $dump = Write-TestDump -Name 'apply-bad.env'
            $before = [System.IO.File]::ReadAllText($settings)
            $r = Invoke-Tool -Settings $settings -Dump $dump -Apply
            $r.Exit | Should -Be 1
            ([System.IO.File]::ReadAllText($settings)) -ceq $before | Should -BeTrue
            @(Get-ChildItem -LiteralPath $script:TempRoot -Filter 'apply-bad.json.bak-*').Count | Should -Be 0
        }
        It 'adds the missing line in the place of the empty line a trailing separator leaves (\n, then \r\n)' {
            $index = 0
            foreach ($separator in @("`n", "`r`n")) {
                $name = 'apply-trail-' + $index + '.json'
                $settings = Write-TestSettings -Name $name -Block ((New-Block -NoKeyLine) + $separator)
                $dump = Write-TestDump -Name 'apply-trail.env'
                $originalText = [System.IO.File]::ReadAllText($settings)
                $r = Invoke-Tool -Settings $settings -Dump $dump -Apply
                $r.Exit | Should -Be 0
                $r.Output | Should -Match 'APPLIED'
                # Exactly two lines: no empty one between the two headers.
                $lines = @(Get-HeaderLines ([string]([System.IO.File]::ReadAllText($settings) | ConvertFrom-Json).env.ANTHROPIC_CUSTOM_HEADERS))
                ($lines -join '|') | Should -Be ('X-Claudish-Machine: test-seat|x-proxy-key: ' + $script:KeyCurrent)
                $backups = @(Get-ChildItem -LiteralPath $script:TempRoot -Filter ($name + '.bak-*'))
                $backups.Count | Should -Be 1
                ([System.IO.File]::ReadAllText($backups[0].FullName)) -ceq $originalText | Should -BeTrue
                $script:CreatedFiles += $backups[0].FullName
                $index++
            }
        }
        It 'does the same behind two trailing separators' {
            $settings = Write-TestSettings -Name 'apply-trail2.json' -Block ((New-Block -NoKeyLine) + "`n`n")
            $dump = Write-TestDump -Name 'apply-trail2.env'
            $r = Invoke-Tool -Settings $settings -Dump $dump -Apply
            $r.Exit | Should -Be 0
            $lines = @(Get-HeaderLines ([string]([System.IO.File]::ReadAllText($settings) | ConvertFrom-Json).env.ANTHROPIC_CUSTOM_HEADERS))
            ($lines -join '|') | Should -Be ('X-Claudish-Machine: test-seat|x-proxy-key: ' + $script:KeyCurrent)
            $script:CreatedFiles += @(Get-ChildItem -LiteralPath $script:TempRoot -Filter 'apply-trail2.json.bak-*' | ForEach-Object { $_.FullName })
        }
        It 'fills an empty key line in place, in the colon-space form' {
            $settings = Write-TestSettings -Name 'apply-emptyvalue.json' -Block (New-Block -EmptyKeyValue)
            $dump = Write-TestDump -Name 'apply-emptyvalue.env'
            $originalText = [System.IO.File]::ReadAllText($settings)
            $r = Invoke-Tool -Settings $settings -Dump $dump -Apply
            $r.Exit | Should -Be 0
            # The report names the shape it repaired (an apply prints no VERDICT line).
            $r.Output | Should -Match 'empty value'
            $lines = @(Get-HeaderLines ([string]([System.IO.File]::ReadAllText($settings) | ConvertFrom-Json).env.ANTHROPIC_CUSTOM_HEADERS))
            ($lines -join '|') | Should -Be ('X-Claudish-Machine: test-seat|x-proxy-key: ' + $script:KeyCurrent)
            # The old text in place of the new value gives the original file back.
            ([System.IO.File]::ReadAllText($settings).Replace('x-proxy-key: ' + $script:KeyCurrent, 'x-proxy-key:')) -ceq $originalText | Should -BeTrue
            $script:CreatedFiles += @(Get-ChildItem -LiteralPath $script:TempRoot -Filter 'apply-emptyvalue.json.bak-*' | ForEach-Object { $_.FullName })
        }
        It 'refuses, writing nothing, when the file escapes a character the running PowerShell does not' {
            # 5.1 writes < and ' as backslash-u escapes; 7 writes them as they are. A
            # file written by the other engine holds a form this one does not reproduce.
            $tail = 'x-proxy-key: ' + $script:KeyOld
            $escape = [string][char]0x5C
            $asSeven = '"X-Claudish-Machine: test<b''c\n' + $tail + '"'
            $asFiveOne = '"X-Claudish-Machine: test' + $escape + 'u003cb' + $escape + 'u0027c\n' + $tail + '"'
            $mine = ConvertTo-Json ("X-Claudish-Machine: test<b'c" + "`n" + $tail) -Compress
            $other = @($asSeven, $asFiveOne) | Where-Object { $_ -cne $mine } | Select-Object -First 1
            $dump = Write-TestDump -Name 'apply-escape.env'
            $settings = Write-TestSettings -Name 'apply-escape.json' -RawText ('{"env": {"ANTHROPIC_CUSTOM_HEADERS": ' + $other + '}, "model": "sonnet"}')
            $before = [System.IO.File]::ReadAllBytes($settings)
            $r = Invoke-Tool -Settings $settings -Dump $dump -Apply
            $r.Exit | Should -Be 2
            $r.Output | Should -Match 'not found verbatim'
            ([System.BitConverter]::ToString([System.IO.File]::ReadAllBytes($settings))) -ceq ([System.BitConverter]::ToString($before)) | Should -BeTrue
            @(Get-ChildItem -LiteralPath $script:TempRoot -Filter 'apply-escape.json.bak-*').Count | Should -Be 0
            # Control: the same block in the form this engine writes is repaired.
            $own = Write-TestSettings -Name 'apply-escape-own.json' -RawText ('{"env": {"ANTHROPIC_CUSTOM_HEADERS": ' + $mine + '}, "model": "sonnet"}')
            $r = Invoke-Tool -Settings $own -Dump $dump -Apply
            $r.Exit | Should -Be 0
            $r.Output | Should -Match 'APPLIED'
            $script:CreatedFiles += @(Get-ChildItem -LiteralPath $script:TempRoot -Filter 'apply-escape-own.json.bak-*' | ForEach-Object { $_.FullName })
        }
        It 'refuses an empty header block by name: an empty string cannot be told from any other in the file' {
            $settings = Write-TestSettings -Name 'apply-emptyblock.json' -RawText '{"a": "", "env": {"ANTHROPIC_CUSTOM_HEADERS": ""}, "model": "sonnet"}'
            $dump = Write-TestDump -Name 'apply-emptyblock.env'
            $before = [System.IO.File]::ReadAllText($settings)
            $r = Invoke-Tool -Settings $settings -Dump $dump -Apply
            $r.Exit | Should -Be 2
            $r.Output | Should -Match 'header block is empty'
            ([System.IO.File]::ReadAllText($settings)) -ceq $before | Should -BeTrue
            @(Get-ChildItem -LiteralPath $script:TempRoot -Filter 'apply-emptyblock.json.bak-*').Count | Should -Be 0
        }
        It 'reports a file that is not valid UTF-8, and refuses to rewrite it' {
            # Outside the header block, a byte that is not UTF-8. A lenient decode
            # reads it as U+FFFD; writing that back would change the file elsewhere.
            $path = Join-Path $script:TempRoot 'apply-latin1.json'
            $bytes = [byte[]]([System.Text.Encoding]::ASCII.GetBytes('{"note": "caf') + [byte]0xE9 + [System.Text.Encoding]::ASCII.GetBytes('", "env": {"ANTHROPIC_CUSTOM_HEADERS": "X-Claudish-Machine: test-seat\nx-proxy-key: ' + $script:KeyOld + '"}, "model": "sonnet"}'))
            [System.IO.File]::WriteAllBytes($path, $bytes)
            $script:CreatedFiles += $path
            $dump = Write-TestDump -Name 'apply-latin1.env'
            $r = Invoke-Tool -Settings $path -Dump $dump
            $r.Exit | Should -Be 3
            $r.Output | Should -Match 'VERDICT divergent'
            $r.Output | Should -Match 'not valid UTF-8'
            $r = Invoke-Tool -Settings $path -Dump $dump -Apply
            $r.Exit | Should -Be 2
            $r.Output | Should -Match 'a byte outside the header block \(the file is not valid UTF-8\)'
            ([System.BitConverter]::ToString([System.IO.File]::ReadAllBytes($path))) -ceq ([System.BitConverter]::ToString($bytes)) | Should -BeTrue
            @(Get-ChildItem -LiteralPath $script:TempRoot -Filter 'apply-latin1.json.bak-*').Count | Should -Be 0
        }
        It 'writes atomically: a reader that holds the file without sharing delete refuses the write, and the file is untouched' {
            $settings = Write-TestSettings -Name 'apply-held.json' -Block (New-Block $script:KeyOld)
            $dump = Write-TestDump -Name 'apply-held.env'
            $before = [System.IO.File]::ReadAllBytes($settings)
            # An in-place write would go through this reader; a replace cannot.
            $held = [System.IO.File]::Open($settings, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::ReadWrite)
            try {
                $r = Invoke-Tool -Settings $settings -Dump $dump -Apply
                $r.Exit | Should -Be 2
                $r.Output | Should -Match 'APPLY FAILED'
                $r.Output | Should -Match 'was not touched'
            }
            finally { $held.Dispose() }
            ([System.BitConverter]::ToString([System.IO.File]::ReadAllBytes($settings))) -ceq ([System.BitConverter]::ToString($before)) | Should -BeTrue
            @(Get-ChildItem -LiteralPath $script:TempRoot -Force -Filter '.claudish-key-align-*.tmp').Count | Should -Be 0
            # The reader gone, the same command goes through and leaves no temporary file.
            $r = Invoke-Tool -Settings $settings -Dump $dump -Apply
            $r.Exit | Should -Be 0
            $r.Output | Should -Match 'APPLIED'
            @(Get-ChildItem -LiteralPath $script:TempRoot -Force -Filter '.claudish-key-align-*.tmp').Count | Should -Be 0
            $script:CreatedFiles += @(Get-ChildItem -LiteralPath $script:TempRoot -Filter 'apply-held.json.bak-*' | ForEach-Object { $_.FullName })
        }
        It 'finds the block verbatim: a look-alike with a soft hyphen in another property is not the header block' {
            # A culture-sensitive search reads "a<soft hyphen>bc" as "abc": the block
            # would be found twice and refused. An ordinal one finds the header only.
            $lookalike = '"X-Claudish-Machine' + [char]0x00AD + ': test-seat\nx-proxy-key: ' + $script:KeyOld + '"'
            $settings = Write-TestSettings -Name 'apply-shy.json' -RawText ('{"lookalike": ' + $lookalike + ', "env": {"ANTHROPIC_CUSTOM_HEADERS": ' + (ConvertTo-Json (New-Block $script:KeyOld) -Compress) + '}, "model": "sonnet"}')
            $dump = Write-TestDump -Name 'apply-shy.env'
            $r = Invoke-Tool -Settings $settings -Dump $dump -Apply
            $r.Exit | Should -Be 0
            $r.Output | Should -Match 'APPLIED'
            $obj = [System.IO.File]::ReadAllText($settings) | ConvertFrom-Json
            ([string]$obj.lookalike).IndexOf([char]0x00AD) | Should -BeGreaterOrEqual 0
            ([string]$obj.lookalike).EndsWith($script:KeyOld) | Should -BeTrue
            $script:CreatedFiles += @(Get-ChildItem -LiteralPath $script:TempRoot -Filter 'apply-shy.json.bak-*' | ForEach-Object { $_.FullName })
        }
        It 're-joins a block that mixes separators with the one it carries (\r\n here): said, and pinned as it is' {
            $settings = Write-TestSettings -Name 'apply-mixed.json' -Block ("X-Claudish-Machine: test-seat`r`nx-proxy-key: " + $script:KeyOld + "`nX-Extra: 1")
            $dump = Write-TestDump -Name 'apply-mixed.env'
            $r = Invoke-Tool -Settings $settings -Dump $dump -Apply
            $r.Exit | Should -Be 0
            $newBlock = [string]([System.IO.File]::ReadAllText($settings) | ConvertFrom-Json).env.ANTHROPIC_CUSTOM_HEADERS
            ([regex]::Matches($newBlock, "`r`n")).Count | Should -Be 2
            (($newBlock -replace "`r`n", '').Contains("`n")) | Should -BeFalse
            ($newBlock -split "`r`n")[1] | Should -Be ('x-proxy-key: ' + $script:KeyCurrent)
            $script:CreatedFiles += @(Get-ChildItem -LiteralPath $script:TempRoot -Filter 'apply-mixed.json.bak-*' | ForEach-Object { $_.FullName })
        }
        It 'prints fingerprints only on a successful -Apply: no key value, no run of 32 or more hex digits' {
            # Every successful apply reaches the APPLIED line. The test directory's own
            # name carries a GUID (32 hex digits), masked out here.
            $dump = Write-TestDump -Name 'leak-apply.env'
            $index = 0
            $blocks = @((New-Block $script:KeyOld), (New-Block -NoKeyLine), (New-Block -EmptyKeyValue), ((New-Block -NoKeyLine) + "`n"))
            foreach ($block in $blocks) {
                $name = 'leak-apply-' + $index + '.json'
                $settings = Write-TestSettings -Name $name -Block $block
                $r = Invoke-Tool -Settings $settings -Dump $dump -Apply
                $r.Exit | Should -Be 0
                $r.Output | Should -Match 'APPLIED'
                $screened = $r.Output.Replace($script:TempRoot, '<tmp>')
                foreach ($key in @($script:KeyOld, $script:KeyCurrent, $script:KeyPrevious, $script:KeyOther)) {
                    $screened.Contains($key) | Should -BeFalse
                }
                ($screened -match '[0-9A-Fa-f]{32,}') | Should -BeFalse
                $script:CreatedFiles += @(Get-ChildItem -LiteralPath $script:TempRoot -Filter ($name + '.bak-*') | ForEach-Object { $_.FullName })
                $index++
            }
        }
    }

    Context 'a header carried twice' {
        It 'is refused by name whatever the two lines hold: report exit 3 without inviting -Apply, -Apply exit 2, the file untouched' {
            # The client sends the LAST line (measured 06/12 on client 2.1.283): a reader
            # that stops at the first one certifies a key the client never sends.
            $dump = Write-TestDump -Name 'twice.env'
            $shapes = @(
                @{ Name = 'current-then-foreign'; First = $script:KeyCurrent; Second = $script:KeyOther },
                @{ Name = 'stale-then-foreign'; First = $script:KeyOld; Second = $script:KeyOther },
                @{ Name = 'same-twice'; First = $script:KeyCurrent; Second = $script:KeyCurrent }
            )
            foreach ($shape in $shapes) {
                $name = 'twice-' + $shape.Name + '.json'
                $block = 'X-Claudish-Machine: test-seat' + "`n" + 'x-proxy-key: ' + $shape.First + "`n" + 'x-proxy-key: ' + $shape.Second
                $settings = Write-TestSettings -Name $name -Block $block
                $before = [System.BitConverter]::ToString([System.IO.File]::ReadAllBytes($settings))
                $r = Invoke-Tool -Settings $settings -Dump $dump
                $r.Exit | Should -Be 3
                $r.Output | Should -Match 'VERDICT client-header-duplicated'
                # One row per line, and neither value chosen.
                $r.Output | Should -Match 'line 1 of 2'
                $r.Output | Should -Match 'line 2 of 2'
                $r.Output.Contains((Get-KeyFingerprint $shape.First)) | Should -BeTrue
                $r.Output.Contains((Get-KeyFingerprint $shape.Second)) | Should -BeTrue
                # It does not send the operator to a command that will refuse.
                $r.Output.Contains('run with -Apply') | Should -BeFalse
                # And it prints the two lines as fingerprints, like everything else.
                foreach ($key in @($script:KeyOld, $script:KeyCurrent, $script:KeyPrevious, $script:KeyOther)) {
                    $r.Output.Contains($key) | Should -BeFalse
                }
                $r = Invoke-Tool -Settings $settings -Dump $dump -Apply
                $r.Exit | Should -Be 2
                $r.Output | Should -Match 'APPLY REFUSED'
                $r.Output | Should -Match 'occurs 2 times'
                foreach ($key in @($script:KeyOld, $script:KeyCurrent, $script:KeyPrevious, $script:KeyOther)) {
                    $r.Output.Contains($key) | Should -BeFalse
                }
                ([System.BitConverter]::ToString([System.IO.File]::ReadAllBytes($settings))) -ceq $before | Should -BeTrue
                @(Get-ChildItem -LiteralPath $script:TempRoot -Filter ($name + '.bak-*')).Count | Should -Be 0
            }
        }
        It 'counts the two lines whatever their case' {
            $dump = Write-TestDump -Name 'twice-case.env'
            $settings = Write-TestSettings -Name 'twice-case.json' -Block ('X-Proxy-Key: ' + $script:KeyCurrent + "`n" + 'x-proxy-key: ' + $script:KeyOther)
            $r = Invoke-Tool -Settings $settings -Dump $dump
            $r.Exit | Should -Be 3
            $r.Output | Should -Match 'VERDICT client-header-duplicated'
        }
        It 'counts two lines that are not neighbours: an unrelated header between them hides nothing' {
            # Same danger as above, easier to miss: the first line can read "aligned"
            # while the LAST one -- the one the client sends -- is a foreign key.
            $dump = Write-TestDump -Name 'twice-apart.env'
            $shapes = @(
                @{ Name = 'twice-apart-current-then-foreign'; First = ('x-proxy-key: ' + $script:KeyCurrent); Second = ('x-proxy-key: ' + $script:KeyOther); FirstKey = $script:KeyCurrent; SecondKey = $script:KeyOther },
                @{ Name = 'twice-apart-foreign-then-stale'; First = ('x-proxy-key: ' + $script:KeyOther); Second = ('x-proxy-key: ' + $script:KeyOld); FirstKey = $script:KeyOther; SecondKey = $script:KeyOld },
                @{ Name = 'twice-apart-case-apart'; First = ('x-proxy-key: ' + $script:KeyCurrent); Second = ('X-Proxy-Key: ' + $script:KeyOther); FirstKey = $script:KeyCurrent; SecondKey = $script:KeyOther }
            )
            foreach ($shape in $shapes) {
                $name = $shape.Name + '.json'
                $block = 'X-Claudish-Machine: test-seat' + "`n" + $shape.First + "`n" + 'X-Extra: 1' + "`n" + $shape.Second
                $settings = Write-TestSettings -Name $name -Block $block
                $before = [System.BitConverter]::ToString([System.IO.File]::ReadAllBytes($settings))
                $r = Invoke-Tool -Settings $settings -Dump $dump
                $r.Exit | Should -Be 3
                $r.Output | Should -Match 'VERDICT client-header-duplicated'
                $r.Output | Should -Match 'occurs 2 times'
                $r.Output | Should -Match 'line 1 of 2'
                $r.Output | Should -Match 'line 2 of 2'
                $r.Output.Contains((Get-KeyFingerprint $shape.FirstKey)) | Should -BeTrue
                $r.Output.Contains((Get-KeyFingerprint $shape.SecondKey)) | Should -BeTrue
                $r.Output.Contains('run with -Apply') | Should -BeFalse
                foreach ($key in @($script:KeyOld, $script:KeyCurrent, $script:KeyPrevious, $script:KeyOther)) {
                    $r.Output.Contains($key) | Should -BeFalse
                }
                $r = Invoke-Tool -Settings $settings -Dump $dump -Apply
                $r.Exit | Should -Be 2
                $r.Output | Should -Match 'APPLY REFUSED'
                $r.Output | Should -Match 'occurs 2 times'
                foreach ($key in @($script:KeyOld, $script:KeyCurrent, $script:KeyPrevious, $script:KeyOther)) {
                    $r.Output.Contains($key) | Should -BeFalse
                }
                ([System.BitConverter]::ToString([System.IO.File]::ReadAllBytes($settings))) -ceq $before | Should -BeTrue
                @(Get-ChildItem -LiteralPath $script:TempRoot -Filter ($name + '.bak-*')).Count | Should -Be 0
            }
        }
    }

    Context 'a fault put in the module on purpose' {
        # The delivered module rewrites exactly the line it read, so with it the two
        # guards below never refuse. Each is exercised against a copy of the tool
        # whose module is one edit away: a guard must hold because it is written,
        # not because nothing is wrong.
        BeforeAll {
            $faultAnchor = '        $newLines[$entry.Index] = $line.Substring(0, $line.IndexOf('':'') + 1) + '' '' + $Value'
            # The key line (stale) first, and a line after it that carries trailing
            # spaces: a fault has exactly one other line to touch.
            $faultBlock = 'x-proxy-key: ' + $script:KeyOld + "`n" + 'X-Claudish-Machine: test-seat   '
        }

        It 'is not the file that refuses: on the delivered module the same file is rewritten on its key line only' {
            $dump = Write-TestDump -Name 'fault-control.env'
            $settings = Write-TestSettings -Name 'fault-control.json' -Block $faultBlock
            $r = Invoke-Tool -Settings $settings -Dump $dump -Apply
            $r.Exit | Should -Be 0
            $r.Output | Should -Match 'APPLIED'
            $lines = @(Get-HeaderLines ([string]([System.IO.File]::ReadAllText($settings) | ConvertFrom-Json).env.ANTHROPIC_CUSTOM_HEADERS))
            # The line that was not read keeps its bytes, trailing spaces included.
            ($lines -join '|') | Should -Be ('x-proxy-key: ' + $script:KeyCurrent + '|X-Claudish-Machine: test-seat   ')
            $script:CreatedFiles += @(Get-ChildItem -LiteralPath $script:TempRoot -Filter 'fault-control.json.bak-*' | ForEach-Object { $_.FullName })
        }
        It 'refuses a rewrite that would change two header lines, and writes nothing' {
            $dump = Write-TestDump -Name 'fault-two.env'
            # The key line is rewritten AND the last line is trimmed: two changed lines.
            $fault = $faultAnchor + "`n" + '        $newLines[$newLines.Count - 1] = $newLines[$newLines.Count - 1].TrimEnd()'
            $copy = New-SandboxTool -Name 'fault-two' -Anchor $faultAnchor -With $fault
            try {
                $settings = Write-TestSettings -Name 'fault-two.json' -Block $faultBlock
                $before = [System.BitConverter]::ToString([System.IO.File]::ReadAllBytes($settings))
                $r = Invoke-Tool -Settings $settings -Dump $dump -Apply -ToolPath $copy
                $r.Exit | Should -Be 2
                $r.Output | Should -Match 'APPLY REFUSED - the rewrite would change 2 header line\(s\), expected exactly 1; nothing written'
                ([System.BitConverter]::ToString([System.IO.File]::ReadAllBytes($settings))) -ceq $before | Should -BeTrue
                @(Get-ChildItem -LiteralPath $script:TempRoot -Filter 'fault-two.json.bak-*').Count | Should -Be 0
                foreach ($key in @($script:KeyOld, $script:KeyCurrent, $script:KeyPrevious, $script:KeyOther)) {
                    $r.Output.Contains($key) | Should -BeFalse
                }
            }
            finally { Restore-DeliveredModule }
            # The copy's module does not outlive the test.
            (Get-Command Set-HeaderValue).Module.Path | Should -Be $script:ModulePath
        }
        It 'refuses a rewrite that changes another line than the one it read, and writes nothing' {
            $dump = Write-TestDump -Name 'fault-other.env'
            # The key line is left as it was (stale) and the last line is trimmed:
            # ONE changed line, and not the one that was read.
            $fault = '        $newLines[$newLines.Count - 1] = $newLines[$newLines.Count - 1].TrimEnd()'
            $copy = New-SandboxTool -Name 'fault-other' -Anchor $faultAnchor -With $fault
            try {
                $settings = Write-TestSettings -Name 'fault-other.json' -Block $faultBlock
                $before = [System.BitConverter]::ToString([System.IO.File]::ReadAllBytes($settings))
                $r = Invoke-Tool -Settings $settings -Dump $dump -Apply -ToolPath $copy
                $r.Exit | Should -Be 2
                $r.Output | Should -Match 'APPLY REFUSED - the changed line is not the one that was read; nothing written'
                ([System.BitConverter]::ToString([System.IO.File]::ReadAllBytes($settings))) -ceq $before | Should -BeTrue
                @(Get-ChildItem -LiteralPath $script:TempRoot -Filter 'fault-other.json.bak-*').Count | Should -Be 0
                foreach ($key in @($script:KeyOld, $script:KeyCurrent, $script:KeyPrevious, $script:KeyOther)) {
                    $r.Output.Contains($key) | Should -BeFalse
                }
            }
            finally { Restore-DeliveredModule }
            # Without this guard the file would be written (and only the read-back
            # would catch it, after the fact, with a backup left behind).
            (Get-Command Set-HeaderValue).Module.Path | Should -Be $script:ModulePath
        }
    }

    Context 'a fault put in the module on purpose, when the key line is appended' {
        # The append branch's guard: the new line must be the only change in the
        # header block. The delivered module appends exactly the line it was asked
        # for and touches nothing else, so with it the guard never refuses. It is
        # exercised once per condition -- the count of lines, the other lines, the
        # appended line itself -- against a copy whose module is one edit away.
        # Without the guard the file is written, and only the read-back catches it
        # afterwards, with a backup left behind; for the first fault the file then
        # holds a key the container refuses.
        BeforeAll {
            # The append branch's last statement: the new line goes after the last
            # kept one.
            $appendAnchor = '$newLines = @($newLines + ("{0}: {1}" -f $Name, $Value))'
            # No key line, and trailing spaces on the other header: a fault has
            # exactly one other line to touch.
            $appendBlock = 'X-Claudish-Machine: test-seat   '
        }

        It 'is not the file that refuses: on the delivered module the same file gets its key line appended, and the other line keeps its bytes' {
            $dump = Write-TestDump -Name 'append-control.env'
            $settings = Write-TestSettings -Name 'append-control.json' -Block $appendBlock
            $r = Invoke-Tool -Settings $settings -Dump $dump -Apply
            $r.Exit | Should -Be 0
            $r.Output | Should -Match 'APPLIED'
            $lines = @(Get-HeaderLines ([string]([System.IO.File]::ReadAllText($settings) | ConvertFrom-Json).env.ANTHROPIC_CUSTOM_HEADERS))
            ($lines -join '|') | Should -Be ('X-Claudish-Machine: test-seat   |x-proxy-key: ' + $script:KeyCurrent)
            $script:CreatedFiles += @(Get-ChildItem -LiteralPath $script:TempRoot -Filter 'append-control.json.bak-*' | ForEach-Object { $_.FullName })
        }
        It 'refuses an appended line that is not the container key, and writes nothing' {
            $dump = Write-TestDump -Name 'append-key.env'
            # The line is appended in the key's upper-case form: one line more, the
            # other line intact -- and not the key that was asked for.
            $fault = '$newLines = @($newLines + ("{0}: {1}" -f $Name, $Value.ToUpperInvariant()))'
            $copy = New-SandboxTool -Name 'append-key' -Anchor $appendAnchor -With $fault
            try {
                $settings = Write-TestSettings -Name 'append-key.json' -Block $appendBlock
                $before = [System.BitConverter]::ToString([System.IO.File]::ReadAllBytes($settings))
                $r = Invoke-Tool -Settings $settings -Dump $dump -Apply -ToolPath $copy
                $r.Exit | Should -Be 2
                $r.Output | Should -Match 'APPLY REFUSED - the appended line would not be the only change in the header block; nothing written'
                ([System.BitConverter]::ToString([System.IO.File]::ReadAllBytes($settings))) -ceq $before | Should -BeTrue
                @(Get-ChildItem -LiteralPath $script:TempRoot -Filter 'append-key.json.bak-*').Count | Should -Be 0
                foreach ($key in @($script:KeyOld, $script:KeyCurrent, $script:KeyPrevious, $script:KeyOther, $script:KeyCurrent.ToUpperInvariant())) {
                    $r.Output.Contains($key) | Should -BeFalse
                }
            }
            finally { Restore-DeliveredModule }
            # The copy's module does not outlive the test.
            (Get-Command Set-HeaderValue).Module.Path | Should -Be $script:ModulePath
        }
        It 'refuses an append that changes another line of the block, and writes nothing' {
            $dump = Write-TestDump -Name 'append-other.env'
            # The line is appended as asked AND the other header is trimmed: its
            # trailing spaces are gone.
            $fault = $appendAnchor + "`n" + '        $newLines[0] = $newLines[0].TrimEnd()'
            $copy = New-SandboxTool -Name 'append-other' -Anchor $appendAnchor -With $fault
            try {
                $settings = Write-TestSettings -Name 'append-other.json' -Block $appendBlock
                $before = [System.BitConverter]::ToString([System.IO.File]::ReadAllBytes($settings))
                $r = Invoke-Tool -Settings $settings -Dump $dump -Apply -ToolPath $copy
                $r.Exit | Should -Be 2
                $r.Output | Should -Match 'APPLY REFUSED - the appended line would not be the only change in the header block; nothing written'
                ([System.BitConverter]::ToString([System.IO.File]::ReadAllBytes($settings))) -ceq $before | Should -BeTrue
                @(Get-ChildItem -LiteralPath $script:TempRoot -Filter 'append-other.json.bak-*').Count | Should -Be 0
                foreach ($key in @($script:KeyOld, $script:KeyCurrent, $script:KeyPrevious, $script:KeyOther)) {
                    $r.Output.Contains($key) | Should -BeFalse
                }
            }
            finally { Restore-DeliveredModule }
            (Get-Command Set-HeaderValue).Module.Path | Should -Be $script:ModulePath
        }
        It 'refuses an append that brings one line too many, and writes nothing' {
            $dump = Write-TestDump -Name 'append-extra.env'
            # The line is appended as asked, the other line intact -- and an empty
            # line follows it: the block gains two lines, not one.
            $fault = '$newLines = @($newLines + ("{0}: {1}" -f $Name, $Value), '''')'
            $copy = New-SandboxTool -Name 'append-extra' -Anchor $appendAnchor -With $fault
            try {
                $settings = Write-TestSettings -Name 'append-extra.json' -Block $appendBlock
                $before = [System.BitConverter]::ToString([System.IO.File]::ReadAllBytes($settings))
                $r = Invoke-Tool -Settings $settings -Dump $dump -Apply -ToolPath $copy
                $r.Exit | Should -Be 2
                $r.Output | Should -Match 'APPLY REFUSED - the appended line would not be the only change in the header block; nothing written'
                ([System.BitConverter]::ToString([System.IO.File]::ReadAllBytes($settings))) -ceq $before | Should -BeTrue
                @(Get-ChildItem -LiteralPath $script:TempRoot -Filter 'append-extra.json.bak-*').Count | Should -Be 0
                foreach ($key in @($script:KeyOld, $script:KeyCurrent, $script:KeyPrevious, $script:KeyOther)) {
                    $r.Output.Contains($key) | Should -BeFalse
                }
            }
            finally { Restore-DeliveredModule }
            (Get-Command Set-HeaderValue).Module.Path | Should -Be $script:ModulePath
        }
    }

    Context 'a fault put in the script on purpose' {
        # Five guards live in the script and have nothing to refuse unless the script
        # itself is at fault. Two read the rewritten text before the first write: it
        # must parse, and the block it decodes to must be the block that was meant.
        # One checks the backup before the replace: a byte-for-byte copy of the
        # original, or nothing is written. Two read the file back after the write:
        # it must parse, and it must hold the container key. Each is exercised
        # against a copy of the tool whose SCRIPT is one edit away; the module of
        # that copy is the delivered one.
        BeforeAll {
            # The one line that encodes the block about to be written.
            $encodeAnchor = '$newBlockEncoded = ConvertTo-Json $newBlock -Compress'
            # The one line that writes the original to its backup.
            $backupAnchor = '[System.IO.File]::WriteAllBytes($backup, $originalBytes)'
            # The one line that writes the new content to the temporary file.
            $writeAnchor = '[System.IO.File]::WriteAllBytes($temp, $outBytes)'
        }

        It 'refuses a rewritten text that does not parse, and writes nothing' {
            $dump = Write-TestDump -Name 'fault-parse.env'
            # A quote too many in front of the encoded block: every length still adds
            # up, so the proof on bytes passes -- and the text is no longer JSON.
            $fault = '$newBlockEncoded = ''"'' + (ConvertTo-Json $newBlock -Compress)'
            $copy = New-SandboxTool -Name 'fault-parse' -Anchor $encodeAnchor -With $fault -InScript
            try {
                $settings = Write-TestSettings -Name 'fault-parse.json' -Block (New-Block $script:KeyOld)
                $before = [System.BitConverter]::ToString([System.IO.File]::ReadAllBytes($settings))
                $r = Invoke-Tool -Settings $settings -Dump $dump -Apply -ToolPath $copy
                $r.Exit | Should -Be 2
                $r.Output | Should -Match 'APPLY REFUSED - the rewritten text is not valid JSON; nothing written'
                ([System.BitConverter]::ToString([System.IO.File]::ReadAllBytes($settings))) -ceq $before | Should -BeTrue
                @(Get-ChildItem -LiteralPath $script:TempRoot -Filter 'fault-parse.json.bak-*').Count | Should -Be 0
                foreach ($key in @($script:KeyOld, $script:KeyCurrent, $script:KeyPrevious, $script:KeyOther)) {
                    $r.Output.Contains($key) | Should -BeFalse
                }
            }
            finally { Restore-DeliveredModule }
            (Get-Command Set-HeaderValue).Module.Path | Should -Be $script:ModulePath
        }
        It 'refuses a block that does not decode back to the one that was meant, and writes nothing' {
            $dump = Write-TestDump -Name 'fault-decode.env'
            # The block is encoded with a space where it carried a hyphen: the text
            # parses, and no longer says what the tool meant to write. Without the
            # guard the file is written that way, and the read-back does not see it:
            # the key line is intact.
            $fault = '$newBlockEncoded = (ConvertTo-Json $newBlock -Compress).Replace(''test-seat'', ''test seat'')'
            $copy = New-SandboxTool -Name 'fault-decode' -Anchor $encodeAnchor -With $fault -InScript
            try {
                $settings = Write-TestSettings -Name 'fault-decode.json' -Block (New-Block $script:KeyOld)
                $before = [System.BitConverter]::ToString([System.IO.File]::ReadAllBytes($settings))
                $r = Invoke-Tool -Settings $settings -Dump $dump -Apply -ToolPath $copy
                $r.Exit | Should -Be 2
                $r.Output | Should -Match 'APPLY REFUSED - the rewritten header block does not read back as expected; nothing written'
                ([System.BitConverter]::ToString([System.IO.File]::ReadAllBytes($settings))) -ceq $before | Should -BeTrue
                @(Get-ChildItem -LiteralPath $script:TempRoot -Filter 'fault-decode.json.bak-*').Count | Should -Be 0
                foreach ($key in @($script:KeyOld, $script:KeyCurrent, $script:KeyPrevious, $script:KeyOther)) {
                    $r.Output.Contains($key) | Should -BeFalse
                }
            }
            finally { Restore-DeliveredModule }
            (Get-Command Set-HeaderValue).Module.Path | Should -Be $script:ModulePath
        }
        It 'says FAILED, and names the backup, when the backup is not a copy of the original, and the settings file is untouched' {
            $dump = Write-TestDump -Name 'fault-backup.env'
            # The backup gets the NEW content where the original was meant to go. It is
            # read back and compared before the replace: without the comparison the
            # replace goes through on a backup that holds no original.
            $fault = '[System.IO.File]::WriteAllBytes($backup, $outBytes)'
            $copy = New-SandboxTool -Name 'fault-backup' -Anchor $backupAnchor -With $fault -InScript
            try {
                $settings = Write-TestSettings -Name 'fault-backup.json' -Block (New-Block $script:KeyOld)
                $before = [System.BitConverter]::ToString([System.IO.File]::ReadAllBytes($settings))
                $r = Invoke-Tool -Settings $settings -Dump $dump -Apply -ToolPath $copy
                $r.Exit | Should -Be 2
                $r.Output | Should -Match 'APPLY FAILED - backup .* is not a byte-for-byte copy of the original; the settings file was not touched; the backup is'
                $r.Output.Contains('APPLIED') | Should -BeFalse
                ([System.BitConverter]::ToString([System.IO.File]::ReadAllBytes($settings))) -ceq $before | Should -BeTrue
                $backups = @(Get-ChildItem -LiteralPath $script:TempRoot -Filter 'fault-backup.json.bak-*')
                $backups.Count | Should -Be 1
                # The fault was in place: what the backup holds is not the original.
                ([System.BitConverter]::ToString([System.IO.File]::ReadAllBytes($backups[0].FullName))) -cne $before | Should -BeTrue
                $r.Output.Contains($backups[0].FullName) | Should -BeTrue
                $script:CreatedFiles += $backups[0].FullName
                foreach ($key in @($script:KeyOld, $script:KeyCurrent, $script:KeyPrevious, $script:KeyOther)) {
                    $r.Output.Contains($key) | Should -BeFalse
                }
            }
            finally { Restore-DeliveredModule }
            (Get-Command Set-HeaderValue).Module.Path | Should -Be $script:ModulePath
        }
        It 'says FAILED, and names the backup, when the written file does not parse' {
            $dump = Write-TestDump -Name 'fault-written-parse.env'
            # The temporary file gets a brace where the new content was meant to go.
            $fault = '[System.IO.File]::WriteAllBytes($temp, $utf8.GetBytes(''{''))'
            $copy = New-SandboxTool -Name 'fault-written-parse' -Anchor $writeAnchor -With $fault -InScript
            try {
                $settings = Write-TestSettings -Name 'fault-written-parse.json' -Block (New-Block $script:KeyOld)
                $before = [System.BitConverter]::ToString([System.IO.File]::ReadAllBytes($settings))
                $r = Invoke-Tool -Settings $settings -Dump $dump -Apply -ToolPath $copy
                $r.Exit | Should -Be 2
                $r.Output | Should -Match 'APPLY FAILED - the written file does not parse; restore from'
                $r.Output.Contains('APPLIED') | Should -BeFalse
                # The backup is where the guard says: a byte-for-byte copy of the original.
                $backups = @(Get-ChildItem -LiteralPath $script:TempRoot -Filter 'fault-written-parse.json.bak-*')
                $backups.Count | Should -Be 1
                ([System.BitConverter]::ToString([System.IO.File]::ReadAllBytes($backups[0].FullName))) -ceq $before | Should -BeTrue
                $r.Output.Contains($backups[0].FullName) | Should -BeTrue
                $script:CreatedFiles += $backups[0].FullName
                foreach ($key in @($script:KeyOld, $script:KeyCurrent, $script:KeyPrevious, $script:KeyOther)) {
                    $r.Output.Contains($key) | Should -BeFalse
                }
            }
            finally { Restore-DeliveredModule }
            (Get-Command Set-HeaderValue).Module.Path | Should -Be $script:ModulePath
        }
        It 'says FAILED, not APPLIED, when the file does not read back as the container key, and leaves the backup' {
            $dump = Write-TestDump -Name 'fault-written-key.env'
            # The temporary file gets the ORIGINAL content: the replace goes through,
            # and the file still holds the stale key.
            $fault = '[System.IO.File]::WriteAllBytes($temp, $originalBytes)'
            $copy = New-SandboxTool -Name 'fault-written-key' -Anchor $writeAnchor -With $fault -InScript
            try {
                $settings = Write-TestSettings -Name 'fault-written-key.json' -Block (New-Block $script:KeyOld)
                $before = [System.BitConverter]::ToString([System.IO.File]::ReadAllBytes($settings))
                $r = Invoke-Tool -Settings $settings -Dump $dump -Apply -ToolPath $copy
                $r.Exit | Should -Be 2
                $r.Output | Should -Match 'APPLY FAILED - the client key does not read back as the container key; restore from'
                $r.Output.Contains('APPLIED') | Should -BeFalse
                ([System.BitConverter]::ToString([System.IO.File]::ReadAllBytes($settings))) -ceq $before | Should -BeTrue
                $backups = @(Get-ChildItem -LiteralPath $script:TempRoot -Filter 'fault-written-key.json.bak-*')
                $backups.Count | Should -Be 1
                ([System.BitConverter]::ToString([System.IO.File]::ReadAllBytes($backups[0].FullName))) -ceq $before | Should -BeTrue
                $r.Output.Contains($backups[0].FullName) | Should -BeTrue
                $script:CreatedFiles += $backups[0].FullName
                foreach ($key in @($script:KeyOld, $script:KeyCurrent, $script:KeyPrevious, $script:KeyOther)) {
                    $r.Output.Contains($key) | Should -BeFalse
                }
            }
            finally { Restore-DeliveredModule }
            (Get-Command Set-HeaderValue).Module.Path | Should -Be $script:ModulePath
        }
    }

    Context 'whitespace around the value' {
        It 'reads the value trimmed, as the client does: trailing spaces or a tab do not make a working file divergent' {
            # Measured by the reviewer on client 2.1.283: it trims what stands around the value.
            $dump = Write-TestDump -Name 'ws-aligned.env'
            $index = 0
            foreach ($line in @(('x-proxy-key: ' + $script:KeyCurrent + '   '), ("x-proxy-key:`t" + $script:KeyCurrent))) {
                $name = 'ws-aligned-' + $index + '.json'
                $settings = Write-TestSettings -Name $name -Block ('X-Claudish-Machine: test-seat' + "`n" + $line)
                $before = [System.BitConverter]::ToString([System.IO.File]::ReadAllBytes($settings))
                $r = Invoke-Tool -Settings $settings -Dump $dump
                $r.Exit | Should -Be 0
                $r.Output | Should -Match 'VERDICT aligned'
                # Under -Apply too: a working file is left exactly as it is.
                $r = Invoke-Tool -Settings $settings -Dump $dump -Apply
                $r.Exit | Should -Be 0
                ([System.BitConverter]::ToString([System.IO.File]::ReadAllBytes($settings))) -ceq $before | Should -BeTrue
                @(Get-ChildItem -LiteralPath $script:TempRoot -Filter ($name + '.bak-*')).Count | Should -Be 0
                $index++
            }
        }
        It 'names a whitespace-only value as empty, and fills it in the colon-space form' {
            $dump = Write-TestDump -Name 'ws-empty.env'
            $index = 0
            foreach ($line in @('x-proxy-key:   ', "x-proxy-key:`t")) {
                $name = 'ws-empty-' + $index + '.json'
                $settings = Write-TestSettings -Name $name -Block ("X-Claudish-Machine: test-seat`n" + $line)
                $r = Invoke-Tool -Settings $settings -Dump $dump
                $r.Exit | Should -Be 3
                $r.Output | Should -Match 'VERDICT client-value-empty'
                $r = Invoke-Tool -Settings $settings -Dump $dump -Apply
                $r.Exit | Should -Be 0
                $lines = @(Get-HeaderLines ([string]([System.IO.File]::ReadAllText($settings) | ConvertFrom-Json).env.ANTHROPIC_CUSTOM_HEADERS))
                ($lines -join '|') | Should -Be ('X-Claudish-Machine: test-seat|x-proxy-key: ' + $script:KeyCurrent)
                $script:CreatedFiles += @(Get-ChildItem -LiteralPath $script:TempRoot -Filter ($name + '.bak-*') | ForEach-Object { $_.FullName })
                $index++
            }
        }
        It 'writes the colon-space form when it rewrites a stale value that stood behind a tab or left spaces behind' {
            $dump = Write-TestDump -Name 'ws-stale.env'
            $index = 0
            foreach ($line in @(("x-proxy-key:`t" + $script:KeyOld), ('x-proxy-key: ' + $script:KeyOld + '  '))) {
                $name = 'ws-stale-' + $index + '.json'
                $settings = Write-TestSettings -Name $name -Block ('X-Claudish-Machine: test-seat' + "`n" + $line)
                $r = Invoke-Tool -Settings $settings -Dump $dump
                $r.Exit | Should -Be 3
                $r.Output | Should -Match 'VERDICT divergent'
                $r = Invoke-Tool -Settings $settings -Dump $dump -Apply
                $r.Exit | Should -Be 0
                $lines = @(Get-HeaderLines ([string]([System.IO.File]::ReadAllText($settings) | ConvertFrom-Json).env.ANTHROPIC_CUSTOM_HEADERS))
                ($lines -join '|') | Should -Be ('X-Claudish-Machine: test-seat|x-proxy-key: ' + $script:KeyCurrent)
                $script:CreatedFiles += @(Get-ChildItem -LiteralPath $script:TempRoot -Filter ($name + '.bak-*') | ForEach-Object { $_.FullName })
                $index++
            }
        }
    }
}
