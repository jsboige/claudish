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

    THE ENTRY POINT HAS ITS OWN PROCESS. Dot-sourcing exercises the functions
    and skips the entry point, so a dot-sourced suite is blind to it: measured
    on the reviewed head (71d435fb), the entry point NEUTRALISED left the suite
    19/19 green on both interpreters. The Describe "the script run as a CHILD
    process" therefore runs the script as a child (`-File`, the production
    shape) under the SAME interpreter as the suite.

    THE WRITE CONTRACT IS AN ALLOW-LIST, NOT A NEGATION. The first version
    pinned "never writes outside the config path" by refusing `Remove-Item` --
    a title stronger than its two assertions, and false on its own terms:
    `-Apply` DOES write two siblings of the config (a transient temp file and
    the backup). What is true is narrower and is now what is pinned: every
    write-capable call in the script is one of four enumerated statements, and
    each targets the config path or one of its two named siblings.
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

    It 'leaves exactly the config and ONE backup next to it, the backup named beside the config' {
        $path = New-ConfigFixture -Name 'apply-siblings' -Lines @('[wsl2]', 'memory=24GB')
        $dir = Split-Path -Parent $path
        $write = Set-WslLocalhostForwarding -Path $path -Apply
        $write.Backup | Should -Match ('^{0}\.bak-\d{{8}}-\d{{6}}$' -f [regex]::Escape($path))
        $names = @(Get-ChildItem -LiteralPath $dir -Force | ForEach-Object { $_.Name })
        $names.Count | Should -Be 2
        $names | Should -Contain '.wslconfig'
    }

    It 'is idempotent on a second apply: nothing is written, the file does not move' {
        # The title used to claim "the file does not move" while the code
        # rewrote it and took a second backup of an unchanged file (found while
        # pinning the sibling set, review #1419). What is pinned now is the
        # claim itself: no backup, no new write, the stamp unchanged.
        $path = New-ConfigFixture -Name 'apply-twice' -Lines @('[wsl2]', 'memory=24GB')
        $dir = Split-Path -Parent $path
        $first = Set-WslLocalhostForwarding -Path $path -Apply
        $stamp = (Get-Item -LiteralPath $path).LastWriteTimeUtc
        # the backup name has a one-second resolution: without this pause a
        # regression would overwrite the first backup and hide behind the count
        Start-Sleep -Milliseconds 1100
        $second = Set-WslLocalhostForwarding -Path $path -Apply
        $second.Changed | Should -Be $false
        $second.Backup | Should -BeNullOrEmpty
        [System.IO.File]::ReadAllText($path) | Should -Be $first.VariantText
        (Get-Item -LiteralPath $path).LastWriteTimeUtc | Should -Be $stamp
        @(Get-ChildItem -LiteralPath $dir -Force).Count | Should -Be 2
    }

    It 'leaves no temporary file behind' {
        $path = New-ConfigFixture -Name 'apply-clean' -Lines @('[wsl2]', 'memory=24GB')
        Set-WslLocalhostForwarding -Path $path -Apply | Out-Null
        $leftovers = @(Get-ChildItem -LiteralPath (Split-Path -Parent $path) -Filter '*.tmp-*' -ErrorAction SilentlyContinue)
        $leftovers.Count | Should -Be 0
    }
}

Describe 'the script run as a CHILD process (-File) -- the entry point, end to end' {

    # Dot-sourcing exercises the functions and skips the entry point; measured
    # on the reviewed head (71d435fb), the entry point neutralised
    # (`if ($false)`) left the suite 19/19 green on BOTH interpreters. So the
    # entry point gets its own process, in the PRODUCTION shape (no
    # -ListenRows): the child reads the host's TCP table, as the watchdog does.
    # Nothing below asserts on what it finds there -- only on the report's
    # shape and on the directory -- so no listener is needed.
    #
    # Same interpreter as the suite: the 5.1 lane gets a 5.1 child, the pwsh 7
    # lane a 7. The config path is always an explicit TestDrive path: the
    # default (%USERPROFILE%\.wslconfig) is never touched by a test.
    BeforeAll {
        $script:ChildExe = (Get-Process -Id $PID).Path
        $script:ChildScript = (Resolve-Path -LiteralPath $script:ScriptPath).ProviderPath

        function script:Invoke-MirrorChild {
            param(
                [string]$ConfigPath,
                [switch]$Apply
            )
            $childArgs = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $script:ChildScript, '-ConfigPath', $ConfigPath)
            if ($Apply) { $childArgs += '-Apply' }
            $out = & $script:ChildExe @childArgs 2>&1 | Out-String
            return [pscustomobject]@{ Out = $out; Code = $LASTEXITCODE }
        }

        function script:Get-DirNames {
            param([string]$Dir)
            return @(Get-ChildItem -LiteralPath $Dir -Force | ForEach-Object { $_.Name })
        }
    }

    It 'dry-run: exits 0, prints the report, and writes nothing at all' {
        $dir = Join-Path $TestDrive ('child-dry-' + [Guid]::NewGuid().ToString('N').Substring(0, 8))
        New-Item -ItemType Directory -Path $dir -Force | Out-Null
        $path = Join-Path $dir '.wslconfig'
        $run = Invoke-MirrorChild -ConfigPath $path
        $run.Code | Should -Be 0 -Because 'the child must complete, not crash'
        $run.Out | Should -Match '(?m)^port 3000 -- listeners:'
        $run.Out | Should -Match ('config {0} -- existed: False -- applied: False -- changed: True' -f [regex]::Escape($path))
        $run.Out | Should -Match 'dry-run: nothing was written; pass -Apply to write the variant'
        $run.Out | Should -Match '(?m)^\s+\| localhostForwarding=false'
        (Test-Path -LiteralPath $path) | Should -Be $false
        @(Get-DirNames -Dir $dir).Count | Should -Be 0
    }

    It '-Apply: exits 0, writes the config and its backup, and leaves nothing else in the directory' {
        $path = New-ConfigFixture -Name 'child-apply' -Lines @('[wsl2]', 'memory=24GB')
        $dir = Split-Path -Parent $path
        $original = [System.IO.File]::ReadAllText($path)
        $run = Invoke-MirrorChild -ConfigPath $path -Apply
        $run.Code | Should -Be 0 -Because 'the child must complete, not crash'
        $run.Out | Should -Match ('config {0} -- existed: True -- applied: True -- changed: True' -f [regex]::Escape($path))
        $run.Out | Should -Match ('backup: {0}\.bak-\d{{8}}-\d{{6}}' -f [regex]::Escape($path))
        $run.Out | Should -Not -Match 'dry-run: nothing was written'
        $text = [System.IO.File]::ReadAllText($path)
        $text | Should -Match '(?m)^localhostForwarding=false$'
        $text | Should -Match '(?m)^memory=24GB$'
        $names = @(Get-DirNames -Dir $dir)
        $names.Count | Should -Be 2
        $others = @($names | Where-Object { $_ -ne '.wslconfig' })
        $others.Count | Should -Be 1
        $others[0] | Should -Match '^\.wslconfig\.bak-\d{8}-\d{6}$'
        [System.IO.File]::ReadAllText((Join-Path $dir $others[0])) | Should -Be $original
    }

    It 'a second -Apply: exits 0, writes nothing -- no new backup, the file does not move' {
        $path = New-ConfigFixture -Name 'child-twice' -Lines @('[wsl2]', 'memory=24GB')
        $dir = Split-Path -Parent $path
        $first = Invoke-MirrorChild -ConfigPath $path -Apply
        $first.Code | Should -Be 0
        $stamp = (Get-Item -LiteralPath $path).LastWriteTimeUtc
        Start-Sleep -Milliseconds 1100
        $second = Invoke-MirrorChild -ConfigPath $path -Apply
        $second.Code | Should -Be 0
        $second.Out | Should -Match ('config {0} -- existed: True -- applied: True -- changed: False' -f [regex]::Escape($path))
        $second.Out | Should -Not -Match 'backup:'
        $second.Out | Should -Match 'already applied: the file already holds the variant'
        (Get-Item -LiteralPath $path).LastWriteTimeUtc | Should -Be $stamp
        @(Get-DirNames -Dir $dir).Count | Should -Be 2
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

        # Every call that can put bytes on the disk: the file cmdlets, the
        # transcripts and the .NET file/directory methods. `Write-Output` and
        # `New-Object` are NOT write sites (they touch no path), and neither is
        # `ReadAll*`.
        $script:WriteCapable = '(?i)\b(Remove-Item|Set-Item|Set-Content|Add-Content|Clear-Content|Out-File|New-Item|Copy-Item|Move-Item|Rename-Item|Export-\w+|Start-Transcript)\b|\[System\.IO\.(File|Directory)\]::(Write\w+|Append\w+|Create\w*|Copy\w*|Move\w*|Delete\w*|Replace\w*)'
    }

    It 'never runs a WSL or a Docker command' {
        $code = Get-ScriptCodeOnly -Text (Get-Content -LiteralPath $script:ScriptPath -Raw)
        $code | Should -Not -Match 'wsl\s+--shutdown'
        $code | Should -Not -Match 'wsl\s+--terminate'
        $code | Should -Not -Match '(?i)\bdocker\s+(restart|stop|start|rm|compose)\b'
    }

    It 'never deletes, never evaluates a string as code' {
        # The two assertions the old "never writes outside the config path"
        # pin carried; they are true, but they were NOT what its title said.
        $code = Get-ScriptCodeOnly -Text (Get-Content -LiteralPath $script:ScriptPath -Raw)
        $code | Should -Not -Match 'Remove-Item'
        $code | Should -Not -Match 'Invoke-Expression'
    }

    It 'writes only at four enumerated sites, each to the config path or its two named siblings' {
        # The truth about `-Apply`: it DOES write two siblings of the config
        # (a transient temp file, then the backup). What must never happen is
        # a FIFTH kind of write, anywhere. So the contract is an ALLOW-LIST of
        # the write-capable lines, compared literally: a new write site turns
        # this pin red until someone updates the list ON PURPOSE.
        $code = Get-ScriptCodeOnly -Text (Get-Content -LiteralPath $script:ScriptPath -Raw)
        $sites = @(($code -split "`n") | Where-Object { $_ -match $script:WriteCapable } | ForEach-Object { $_.Trim() })
        $expected = @(
            'if ($dir -and -not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }',
            '[System.IO.File]::Copy($Path, $backup, $true)',
            '[System.IO.File]::WriteAllText($tmp, $variant, $utf8)',
            'Move-Item -LiteralPath $tmp -Destination $Path -Force'
        )
        $sites.Count | Should -Be $expected.Count -Because 'a fifth write site is exactly what this pin exists to catch'
        for ($i = 0; $i -lt $expected.Count; $i++) {
            $sites[$i] | Should -Be $expected[$i]
        }
    }

    It 'names its two siblings: a transient tmp and a timestamped backup, both beside the config' {
        # The sibling NAMES are part of the contract (the backup is what the
        # rollback uses). A temp written anywhere else -- another directory, a
        # fixed name -- would still pass the behavioural pins, so the names are
        # pinned on the text.
        $code = Get-ScriptCodeOnly -Text (Get-Content -LiteralPath $script:ScriptPath -Raw)
        $code | Should -Match '(?m)^\s*\$backup = "\{0\}\.bak-\{1\}" -f \$Path,'
        $code | Should -Match '(?m)^\s*\$tmp = "\{0\}\.tmp-\{1\}" -f \$Path,'
    }

    It 'no variable collides with a param() name (the #338 shape)' {
        # A script-level variable that shadows a parameter silently changes the
        # parameter's meaning (PR #338: a $detach variable and a [switch]$Detach
        # parameter, 100% of real calls exited 4). The script under test has no
        # such collision, and the pin says so.
        $code = Get-ScriptCodeOnly -Text (Get-Content -LiteralPath $script:ScriptPath -Raw)
        $assigned = @()
        foreach ($l in ($code -split "`n")) {
            if ($l -match '^\s*\$(?<n>[A-Za-z_]\w*)\s*=') { $assigned += $Matches['n'].ToLowerInvariant() }
        }
        foreach ($p in @('port', 'configpath', 'apply', 'listenrows')) {
            $assigned | Should -Not -Contain $p
        }
    }
}
