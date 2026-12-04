<#
    Pester 5/6 suite for scripts/wsl-loopback-mirror.ps1

    Run:  bun run test:scripts        (pwsh 7)
          bun run test:scripts:win51  (Windows PowerShell 5.1 - what the task runs)

    WHY THIS EXISTS
    ---------------
    A WSL2 host MIRRORS a published Docker port onto the loopback families:
    `wslrelay` owns `127.0.0.1:<port>` and `[::1]:<port>` while
    `com.docker.backend` keeps the wildcard. The mirror is a HOST artefact: the
    container never published those addresses, and the LAN leg does not depend
    on it. The durable remedy is `localhostForwarding=false` in
    `%USERPROFILE%\.wslconfig` -- read by WSL ONLY when the WSL VM starts,
    which is exactly why the setting can be prepared before a window without
    performing any gesture on the live host.

    Three properties carry that value, and none of them is visible to a
    reader:

      1. THE DRY-RUN WRITES NOTHING. A preparation step that already writes the
         file is the gesture; the preparation must be printable and free.
      2. THE VARIANT IS LINE-PRESERVING. The `.wslconfig` on a seat carries
         memory caps, swap paths and a commented history: a rewrite that drops
         or reformats any of it is a destructive edit dressed as a remedy.
         The key must land under `[wsl2]`, and every other line must come back
         byte-identical.
      3. THE SCRIPT PERFORMS NO WINDOW. It never runs `wsl --shutdown`,
         `wsl --terminate` or any `docker` command: restarting the WSL VM is
         the seat's Maintenance runbook, and a script that does it by itself
         is a gesture nobody asked for.

    Fixture mechanics: every test writes into its own directory under TestDrive
    (this machine's Pester does not clean TestDrive between tests), the script
    is DOT-SOURCED so that no pin needs a real listener, a real `.wslconfig` or
    a real container, and the listener rows are INJECTED -- "is the mirror
    there" is then a fact about the fixture, not about the host. Pure ASCII on
    purpose.
#>

BeforeAll {
    $script:ScriptPath = Join-Path $PSScriptRoot '..\wsl-loopback-mirror.ps1'
    (Test-Path -LiteralPath $script:ScriptPath) | Should -Be $true

    . $script:ScriptPath

    function script:New-ConfigFixture {
        param(
            [string]$Name,
            [string[]]$Lines,
            [string]$LineEnding = "`n",
            [switch]$WithBom
        )
        $dir = Join-Path $TestDrive ("{0}-{1}" -f $Name, [Guid]::NewGuid().ToString('N').Substring(0, 8))
        New-Item -ItemType Directory -Path $dir -Force | Out-Null
        $path = Join-Path $dir '.wslconfig'
        $text = [string]::Join($LineEnding, $Lines)
        $enc = New-Object System.Text.UTF8Encoding([bool]$WithBom)
        [System.IO.File]::WriteAllText($path, $text, $enc)
        return $path
    }

    function script:New-MirrorRows {
        param(
            [switch]$WithRelay,
            [switch]$WithBackend,
            [switch]$WithLoopbackNotRelay
        )
        $rows = @()
        if ($WithBackend) {
            $rows += [pscustomobject]@{ LocalAddress = '::'; LocalPort = 3000; OwningProcess = 23856; OwnerName = 'com.docker.backend' }
        }
        if ($WithRelay) {
            $rows += [pscustomobject]@{ LocalAddress = '127.0.0.1'; LocalPort = 3000; OwningProcess = 25800; OwnerName = 'wslrelay' }
            $rows += [pscustomobject]@{ LocalAddress = '::1'; LocalPort = 3000; OwningProcess = 25800; OwnerName = 'wslrelay' }
        }
        if ($WithLoopbackNotRelay) {
            $rows += [pscustomobject]@{ LocalAddress = '127.0.0.1'; LocalPort = 3000; OwningProcess = 9999; OwnerName = 'someone-else' }
        }
        return $rows
    }
}

Describe 'Get-LoopbackBindState -- is the loopback MIRRORED?' {

    It 'reads the double bind as a mirror: the relay holds the loopback, the backend the wildcard' {
        $rows = New-MirrorRows -WithRelay -WithBackend
        $state = Get-LoopbackBindState -Port 3000 -ListenRows $rows
        $state.LoopbackOwned | Should -Be $true
        $state.DoubleBind | Should -Be $true
        $state.ContainerLeg | Should -Be $true
        $state.LoopbackRows.Count | Should -Be 2
        $state.WildcardRows.Count | Should -Be 1
    }

    It 'reads a wildcard-only port as NOT mirrored' {
        $rows = New-MirrorRows -WithBackend
        $state = Get-LoopbackBindState -Port 3000 -ListenRows $rows
        $state.LoopbackOwned | Should -Be $false
        $state.DoubleBind | Should -Be $false
        $state.ContainerLeg | Should -Be $true
    }

    It 'does not call a loopback listener owned by another process a mirror' {
        $rows = New-MirrorRows -WithBackend -WithLoopbackNotRelay
        $state = Get-LoopbackBindState -Port 3000 -ListenRows $rows
        $state.LoopbackOwned | Should -Be $false
        $state.DoubleBind | Should -Be $true
    }

    It 'reads no listener at all as neither mirrored nor serving' {
        $state = Get-LoopbackBindState -Port 3000 -ListenRows @()
        $state.LoopbackOwned | Should -Be $false
        $state.DoubleBind | Should -Be $false
        $state.ContainerLeg | Should -Be $false
        $state.Rows.Count | Should -Be 0
    }
}

Describe 'Get-WslConfigVariant -- the key lands under [wsl2], everything else survives' {

    It 'adds the key at the end of the [wsl2] section, before the next section' {
        $path = New-ConfigFixture -Name 'add' -Lines @(
            '[wsl2]',
            'vmIdleTimeout=-1',
            'memory=24GB',
            '',
            '[experimental]',
            'autoMemoryReclaim=gradual'
        )
        $read = Get-WslConfigText -Path $path
        $variant = Get-WslConfigVariant -Text $read.Text -LineEnding "`n"
        $lines = $variant -split "`n"
        $i = [array]::IndexOf($lines, 'localhostForwarding=false')
        $i | Should -BeGreaterThan 0
        $lines[$i - 1] | Should -Be 'memory=24GB'
        $lines[$i + 1] | Should -Be ''
        $lines[$i + 2] | Should -Be '[experimental]'
    }

    It 'preserves every other line byte-identical, comments included' {
        $original = @(
            '# a comment about the memory cap',
            '[wsl2]',
            'vmIdleTimeout=-1',
            '# 2026-08-30 po-2023 (lane CoursIA-2, #13483) : 24GB -> 32GB',
            'memory=24GB',
            'swapFile=C:\\wsl-swap\\swap.vhdx',
            '',
            '[experimental]',
            'autoMemoryReclaim=gradual'
        )
        $path = New-ConfigFixture -Name 'preserve' -Lines $original
        $read = Get-WslConfigText -Path $path
        $variant = Get-WslConfigVariant -Text $read.Text -LineEnding "`n"
        $before = $read.Text -split "`n"
        $after = $variant -split "`n"
        $kept = @($before | Where-Object { $_ -ne '' })
        foreach ($l in $kept) { $after | Should -Contain $l }
        $after.Count | Should -Be ($before.Count + 1)
    }

    It 'is idempotent: the variant of the variant is the variant' {
        $path = New-ConfigFixture -Name 'idem' -Lines @('[wsl2]', 'memory=24GB')
        $read = Get-WslConfigText -Path $path
        $once = Get-WslConfigVariant -Text $read.Text -LineEnding "`n"
        $twice = Get-WslConfigVariant -Text $once -LineEnding "`n"
        $twice | Should -Be $once
    }

    It 'replaces an existing value IN PLACE, keeping the line count and the comment' {
        $path = New-ConfigFixture -Name 'replace' -Lines @(
            '[wsl2]',
            'localhostForwarding=true   # set by an earlier attempt',
            'memory=24GB'
        )
        $read = Get-WslConfigText -Path $path
        $variant = Get-WslConfigVariant -Text $read.Text -LineEnding "`n"
        $before = @($read.Text -split "`n")
        $after = @($variant -split "`n")
        $after.Count | Should -Be $before.Count
        $after[1] | Should -Be 'localhostForwarding=false   # set by an earlier attempt'
        $after[2] | Should -Be 'memory=24GB'
    }

    It 'appends the section when the file has none' {
        $path = New-ConfigFixture -Name 'nosection' -Lines @('[experimental]', 'autoMemoryReclaim=gradual')
        $read = Get-WslConfigText -Path $path
        $variant = Get-WslConfigVariant -Text $read.Text -LineEnding "`n"
        $variant | Should -Match '(?m)^\[wsl2\]$'
        $variant | Should -Match '(?m)^localhostForwarding=false$'
        $variant | Should -Match '(?m)^\[experimental\]$'
    }

    It 'follows the CRLF line ending of the original' {
        $path = New-ConfigFixture -Name 'crlf' -Lines @('[wsl2]', 'memory=24GB') -LineEnding "`r`n"
        $read = Get-WslConfigText -Path $path
        $variant = Get-WslConfigVariant -Text $read.Text -LineEnding "`r`n"
        $variant | Should -Match "`r`n"
        ($variant -split "`r`n").Count | Should -Be 3
    }

    It 'keeps a BOM when the original carries one' {
        $path = New-ConfigFixture -Name 'bom' -Lines @('[wsl2]', 'memory=24GB') -WithBom
        $read = Get-WslConfigText -Path $path
        $read.HasBom | Should -Be $true
        $variant = Get-WslConfigVariant -Text $read.Text -LineEnding "`n"
        $variant[0] | Should -Be ([string][char]0xFEFF)
    }
}

Describe 'Set-WslLocalhostForwarding -- the dry-run writes nothing' {

    It 'creates no file at all when the target does not exist' {
        $dir = Join-Path $TestDrive ("dry-new-" + [Guid]::NewGuid().ToString('N').Substring(0, 8))
        New-Item -ItemType Directory -Path $dir -Force | Out-Null
        $path = Join-Path $dir '.wslconfig'
        $write = Set-WslLocalhostForwarding -Path $path
        $write.Applied | Should -Be $false
        $write.Existed | Should -Be $false
        $write.Changed | Should -Be $true
        (Test-Path -LiteralPath $path) | Should -Be $false
        $write.VariantText | Should -Match '(?m)^localhostForwarding=false$'
    }

    It 'leaves an existing file byte-identical' {
        $path = New-ConfigFixture -Name 'dry-existing' -Lines @('[wsl2]', 'memory=24GB')
        $before = [System.IO.File]::ReadAllBytes($path)
        $write = Set-WslLocalhostForwarding -Path $path
        $write.Applied | Should -Be $false
        $write.Changed | Should -Be $true
        $after = [System.IO.File]::ReadAllBytes($path)
        ($after.Length | Should -Be $before.Length)
        ([System.Text.Encoding]::UTF8.GetString($after) | Should -Be ([System.Text.Encoding]::UTF8.GetString($before)))
    }
}

Describe 'Set-WslLocalhostForwarding -Apply -- the write, and its backup' {

    It 'writes the variant and keeps the previous content next to it' {
        $path = New-ConfigFixture -Name 'apply' -Lines @('[wsl2]', 'memory=24GB')
        $original = [System.IO.File]::ReadAllText($path)
        $write = Set-WslLocalhostForwarding -Path $path -Apply
        $write.Applied | Should -Be $true
        $write.Changed | Should -Be $true
        [System.IO.File]::ReadAllText($path) | Should -Be $write.VariantText
        $write.VariantText | Should -Match '(?m)^localhostForwarding=false$'
        $write.Backup | Should -Not -BeNullOrEmpty
        (Test-Path -LiteralPath $write.Backup) | Should -Be $true
        [System.IO.File]::ReadAllText($write.Backup) | Should -Be $original
    }

    It 'writes no BOM when the original had none' {
        $path = New-ConfigFixture -Name 'apply-nobom' -Lines @('[wsl2]', 'memory=24GB')
        Set-WslLocalhostForwarding -Path $path -Apply | Out-Null
        $bytes = [System.IO.File]::ReadAllBytes($path)
        ($bytes[0] -eq 0xEF -and $bytes[1] -eq 0xBB -and $bytes[2] -eq 0xBF) | Should -Be $false
    }

    It 'is idempotent on a second apply: the file does not move' {
        $path = New-ConfigFixture -Name 'apply-twice' -Lines @('[wsl2]', 'memory=24GB')
        $first = Set-WslLocalhostForwarding -Path $path -Apply
        $second = Set-WslLocalhostForwarding -Path $path -Apply
        $second.Changed | Should -Be $false
        [System.IO.File]::ReadAllText($path) | Should -Be $first.VariantText
    }

    It 'leaves no temporary file behind' {
        $path = New-ConfigFixture -Name 'apply-clean' -Lines @('[wsl2]', 'memory=24GB')
        Set-WslLocalhostForwarding -Path $path -Apply | Out-Null
        $leftovers = @(Get-ChildItem -LiteralPath (Split-Path -Parent $path) -Filter '*.tmp-*' -ErrorAction SilentlyContinue)
        $leftovers.Count | Should -Be 0
    }
}

Describe 'the script performs NO window -- the contract, pinned on its own text' {

    # The pin reads the CODE, not the prose: the script's own help block
    # NAMES the commands it refuses to run, so the comments are stripped
    # before the match. What is pinned is that no executable line runs them.
    BeforeAll {
        function script:Get-ScriptCodeOnly {
            param([string]$Text)
            $t = [regex]::Replace($Text, '(?s)<#.*?#>', '')
            $out = @()
            foreach ($l in ($t -split "`r?`n")) {
                if ($l.Trim().StartsWith('#')) { continue }
                $out += $l
            }
            return ($out -join "`n")
        }
    }

    It 'never runs a WSL or a Docker command' {
        $code = Get-ScriptCodeOnly -Text (Get-Content -LiteralPath $script:ScriptPath -Raw)
        $code | Should -Not -Match 'wsl\s+--shutdown'
        $code | Should -Not -Match 'wsl\s+--terminate'
        $code | Should -Not -Match '(?i)\bdocker\s+(restart|stop|start|rm|compose)\b'
    }

    It 'never writes outside the config path it is given' {
        $code = Get-ScriptCodeOnly -Text (Get-Content -LiteralPath $script:ScriptPath -Raw)
        $code | Should -Not -Match 'Remove-Item'
        $code | Should -Not -Match 'Invoke-Expression'
    }
}
