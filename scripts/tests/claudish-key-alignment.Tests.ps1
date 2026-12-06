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
        param([string]$Settings, [string]$Dump, [switch]$Apply, [string]$EnvFile = '')
        $bound = @{ SettingsPath = $Settings; ContainerEnvDump = $Dump }
        if ($Apply) { $bound['Apply'] = $true }
        if ($EnvFile) { $bound['EnvFile'] = $EnvFile }
        $output = (& $script:ScriptPath @bound 2>&1) -join "`n"
        return [pscustomobject]@{ Exit = $LASTEXITCODE; Output = $output }
    }
}

AfterAll {
    # Named files first (backups included), then the GUID directory itself: no recursive delete.
    if (Test-Path -LiteralPath $script:TempRoot) {
        $leftovers = @(Get-ChildItem -LiteralPath $script:TempRoot -Force)
        foreach ($item in $leftovers) {
            if (-not $item.PSIsContainer) { Remove-Item -LiteralPath $item.FullName -Force }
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
        }
        It 'marks exactly the repairable verdicts actionable' {
            Test-KeyAlignmentActionable 'aligned' | Should -BeFalse
            Test-KeyAlignmentActionable 'container-key-unreadable' | Should -BeFalse
            Test-KeyAlignmentActionable 'client-env-missing' | Should -BeFalse
            Test-KeyAlignmentActionable 'divergent' | Should -BeTrue
            Test-KeyAlignmentActionable 'aligned-with-previous' | Should -BeTrue
            Test-KeyAlignmentActionable 'client-header-missing' | Should -BeTrue
            Test-KeyAlignmentActionable 'client-value-empty' | Should -BeTrue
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
    }
}
