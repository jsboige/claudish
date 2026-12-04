<#
.SYNOPSIS
    Prepare (and, on explicit request, write) the host-side remedy for the WSL2
    loopback MIRROR of a published Docker port, and report the bind ownership.

.DESCRIPTION
    WHAT THIS IS. On a WSL2 host, a container published on a wildcard port is
    mirrored by `wslrelay` onto the loopback families: `127.0.0.1:<port>` and
    `[::1]:<port>` are owned by `wslrelay.exe` while `<address>:<port>` (the
    wildcard) stays owned by `com.docker.backend`. Measured on myia-po-2023
    (04/12/2026 07:4xZ): `127.0.0.1:3000` and `[::1]:3000` -> pid 25800
    (`wslrelay`), `[::]:3000` -> pid 23856 (`com.docker.backend`). The mirror is
    a HOST artefact: the container never published those two addresses, and the
    published (LAN) leg does not depend on it.

    THE REMEDY. `%USERPROFILE%\.wslconfig`, under `[wsl2]`:
        localhostForwarding=false
    WSL2 reads that file ONLY when the WSL VM starts. Writing it is therefore
    INERT until the VM dies -- which is what makes it safe to prepare before a
    window: preparing the setting performs no gesture on a live host.

    WHAT THIS SCRIPT DOES NOT DO -- the contract, and it is pinned by the test
    suite:
      * it never runs `wsl --shutdown`, `wsl --terminate`, `docker` or any
        container command -- the VM-restart window belongs to the seat's
        Maintenance runbook, not to a script;
      * it never touches a container, an image or an engine;
      * the DEFAULT is a dry-run that WRITES NOTHING;
      * under -Apply it writes the config path it is given and NOTHING ELSE,
        except the two siblings that write needs: a transient `<name>.tmp-<8
        hex>` and the backup `<name>.bak-<timestamp>`. An apply that would
        change nothing writes nothing at all.

.PARAMETER Port
    The published port to inspect (default 3000, the claudish sidecar port).

.PARAMETER ConfigPath
    The `.wslconfig` to read, and to write when `-Apply` is given.
    Default: `%USERPROFILE%\.wslconfig`.

.PARAMETER Apply
    Write the variant. Without it, the script only previews it. An apply that
    finds the variant already in the file writes nothing -- no file, no backup.

.PARAMETER ListenRows
    Inject listener rows instead of reading the host's TCP table. Each row is a
    hashtable/PSCustomObject with `LocalAddress`, `LocalPort`,
    `OwningProcess` and (optional) `OwnerName`. This is the seam the test
    suite uses so that no pin ever needs a real listener.

.EXAMPLE
    pwsh -NoProfile -File scripts/wsl-loopback-mirror.ps1 -Port 3000
    Preview only: prints the bind ownership and the `.wslconfig` variant.

.EXAMPLE
    pwsh -NoProfile -File scripts/wsl-loopback-mirror.ps1 -Port 3000 -Apply
    Writes the variant (backup first). Still does NOT restart the WSL VM: the
    setting stays inert until the VM dies.
#>
[CmdletBinding()]
param(
    [int]$Port = 3000,
    [string]$ConfigPath = (Join-Path $env:USERPROFILE '.wslconfig'),
    [switch]$Apply,
    [object[]]$ListenRows
)

$ErrorActionPreference = 'Stop'

function Get-LoopbackBindState {
    <#
    .SYNOPSIS
        Classify the listeners of a published port: is the loopback MIRRORED?

    .DESCRIPTION
        Reads the host's TCP table by default, or the injected rows. Three
        verdicts matter, and they are three different questions:
          * `LoopbackOwned`  - a loopback family (127.0.0.1 / ::1) is owned by
            the WSL relay (`wslrelay`): the mirror leg is present.
          * `DoubleBind`     - a wildcard AND a specific listener coexist on the
            same port: the double bind that the mirror produces.
          * `WildcardOnly`   - only the wildcard is held: the mirror is gone.
        `ContainerLeg` says whether the wildcard is held by the container
        backend (`com.docker.backend`), which is the leg that actually serves.
    #>
    [CmdletBinding()]
    param(
        [int]$Port,
        [object[]]$ListenRows
    )

    $rows = @()
    # An INJECTED row set is authoritative, even when it is EMPTY: "no
    # listener" is a state the caller can assert on. Only an UNBOUND
    # -ListenRows means "read the host".
    if ($PSBoundParameters.ContainsKey('ListenRows') -and $null -ne $ListenRows) {
        $rows = @($ListenRows)
    }
    else {
        $raw = @(Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue)
        foreach ($r in $raw) {
            $name = ''
            try { $name = (Get-Process -Id $r.OwningProcess -ErrorAction Stop).ProcessName } catch { $name = '' }
            $rows += [pscustomobject]@{
                LocalAddress  = $r.LocalAddress
                LocalPort     = $r.LocalPort
                OwningProcess = $r.OwningProcess
                OwnerName     = $name
            }
        }
    }

    $isLoopback = { param($a) ($a -eq '127.0.0.1' -or $a -eq '::1') }
    $isWildcard = { param($a) ($a -eq '0.0.0.0' -or $a -eq '::' -or $a -eq '*') }

    $loopbackRows = @($rows | Where-Object { & $isLoopback $_.LocalAddress })
    $wildcardRows = @($rows | Where-Object { & $isWildcard $_.LocalAddress })

    # The mirror leg is the one the WSL RELAY holds. A loopback listener owned
    # by anything else is not the mirror: naming the owner is the whole point.
    $relayRows = @($loopbackRows | Where-Object { $_.OwnerName -match 'wslrelay' })
    $backendRows = @($wildcardRows | Where-Object { $_.OwnerName -match 'docker' })

    [pscustomobject]@{
        Port          = $Port
        Rows          = $rows
        LoopbackRows  = $loopbackRows
        WildcardRows  = $wildcardRows
        LoopbackOwned = ($relayRows.Count -gt 0)
        DoubleBind    = ($loopbackRows.Count -gt 0 -and $wildcardRows.Count -gt 0)
        ContainerLeg  = ($backendRows.Count -gt 0)
        Owners        = (@($rows | ForEach-Object { "{0}:{1} pid={2} {3}" -f $_.LocalAddress, $_.LocalPort, $_.OwningProcess, $_.OwnerName }))
    }
}

function Get-WslConfigVariant {
    <#
    .SYNOPSIS
        The `.wslconfig` text with `localhostForwarding=false` under `[wsl2]`.

    .DESCRIPTION
        Line-preserving: every line that is not the key is copied VERBATIM
        (comments, spacing, other sections, other keys). The key is added at
        the end of the `[wsl2]` section, or replaced in place when it already
        exists (keeping its indentation and its trailing comment). When there
        is no `[wsl2]` section, the section is appended.

        Line endings and BOM follow the original file; a file created from
        nothing gets LF and no BOM (the WSL INI parser reads both, and no BOM
        is the shape every current `.wslconfig` on the fleet has).
    #>
    [CmdletBinding()]
    param(
        [string]$Text = '',
        [string]$LineEnding = "`n"
    )

    $hadBom = $false
    if ($Text.Length -gt 0 -and $Text[0] -eq [char]0xFEFF) { $hadBom = $true; $Text = $Text.Substring(1) }

    $lines = New-Object 'System.Collections.Generic.List[string]'
    if ($Text.Length -gt 0) {
        foreach ($l in ($Text -split "`r?`n")) { $lines.Add($l) }
    }

    $key = 'localhostForwarding'
    $value = 'false'

    # locate the [wsl2] section
    $sectionStart = -1
    $sectionEnd = $lines.Count
    for ($i = 0; $i -lt $lines.Count; $i++) {
        if ($lines[$i] -match '^\s*\[\s*wsl2\s*\]\s*$') {
            $sectionStart = $i
            for ($j = $i + 1; $j -lt $lines.Count; $j++) {
                if ($lines[$j] -match '^\s*\[') { $sectionEnd = $j; break }
            }
            break
        }
    }

    if ($sectionStart -lt 0) {
        # no [wsl2]: append the section (keeping one blank line separator)
        if ($lines.Count -gt 0 -and $lines[$lines.Count - 1].Trim() -ne '') { $lines.Add('') }
        $lines.Add('[wsl2]')
        $lines.Add("$key=$value")
    }
    else {
        # inside [wsl2]: replace the key in place, else append at the section end
        $keyLine = -1
        for ($i = $sectionStart + 1; $i -lt $sectionEnd; $i++) {
            if ($lines[$i] -match ('^\s*' + [regex]::Escape($key) + '\s*=')) { $keyLine = $i; break }
        }
        if ($keyLine -ge 0) {
            # Only the VALUE token is replaced: the indentation, the spacing
            # after '=' and the trailing comment stay byte-identical.
            $existing = $lines[$keyLine]
            $lines[$keyLine] = [regex]::Replace($existing, '(^\s*localhostForwarding\s*=\s*)\S+', ('${1}' + $value))
        }
        else {
            $insert = $sectionEnd
            while ($insert -gt ($sectionStart + 1) -and $lines[$insert - 1].Trim() -eq '') { $insert-- }
            $lines.Insert($insert, "$key=$value")
        }
    }

    $out = [string]::Join($LineEnding, $lines.ToArray())
    if ($hadBom) { $out = [string][char]0xFEFF + $out }
    return $out
}

function Get-WslConfigText {
    <#
    .SYNOPSIS
        Read the `.wslconfig` text, KEEPING a leading BOM in the returned
        string (so the variant can preserve it) and reporting the BOM
        separately.

    .DESCRIPTION
        `[System.IO.File]::ReadAllText` strips the BOM silently; that would
        make "the variant follows the original's BOM" an unverifiable claim.
        The bytes are read instead, and the BOM is decoded as U+FEFF.
    #>
    [CmdletBinding()]
    param([string]$Path)

    if (-not (Test-Path -LiteralPath $Path)) {
        return [pscustomobject]@{ Text = ''; HasBom = $false }
    }
    $bytes = [System.IO.File]::ReadAllBytes($Path)
    $hasBom = ($bytes.Length -ge 3 -and $bytes[0] -eq 0xEF -and $bytes[1] -eq 0xBB -and $bytes[2] -eq 0xBF)
    # The BOM is KEPT in the text (as U+FEFF): the variant strips it before
    # splitting the lines and puts it back, so "the variant follows the
    # original's BOM" is a fact and not a claim.
    $text = [System.Text.Encoding]::UTF8.GetString($bytes)
    return [pscustomobject]@{ Text = $text; HasBom = $hasBom }
}

function Set-WslLocalhostForwarding {
    <#
    .SYNOPSIS
        Write the `.wslconfig` variant -- or preview it, which is the default.

    .DESCRIPTION
        The dry-run WRITES NOTHING (a pinned property). With `-Apply`, the
        variant is written to a temporary file in the same directory and moved
        over the target, and the previous content is kept next to it as
        `<name>.bak-<timestamp>`. An apply that finds the file ALREADY holding
        the variant writes NOTHING -- not the file, not a backup: a no-op apply
        leaves the directory exactly as it found it (the backup name carries a
        one-second resolution, so a repeated apply would otherwise pile up
        copies of an unchanged file). The WSL VM is NOT restarted: the setting
        is read only when the VM starts, so an applied variant stays inert until
        the seat's Maintenance window.
    #>
    [CmdletBinding()]
    param(
        [string]$Path,
        [switch]$Apply
    )

    $existed = Test-Path -LiteralPath $Path
    $read = Get-WslConfigText -Path $Path
    $original = $read.Text
    $lineEnding = "`n"
    if ($original -match "`r`n") { $lineEnding = "`r`n" }
    $variant = Get-WslConfigVariant -Text $original -LineEnding $lineEnding

    $backup = ''
    $changed = ($original -ne $variant)
    if ($Apply -and $changed) {
        $dir = Split-Path -Parent $Path
        if ($dir -and -not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
        if ($existed) {
            $backup = "{0}.bak-{1}" -f $Path, (Get-Date -Format 'yyyyMMdd-HHmmss')
            [System.IO.File]::Copy($Path, $backup, $true)
        }
        $tmp = "{0}.tmp-{1}" -f $Path, ([Guid]::NewGuid().ToString('N').Substring(0, 8))
        # The variant text already carries the BOM as U+FEFF when the original
        # had one: writing it as UTF-8 WITHOUT a BOM keeps exactly one.
        $utf8 = New-Object System.Text.UTF8Encoding($false)
        [System.IO.File]::WriteAllText($tmp, $variant, $utf8)
        Move-Item -LiteralPath $tmp -Destination $Path -Force
    }

    [pscustomobject]@{
        Path          = $Path
        Existed       = $existed
        Applied       = [bool]$Apply
        Backup        = $backup
        OriginalText  = $original
        VariantText   = $variant
        Changed       = $changed
    }
}

# ---------------------------------------------------------------- entry point
# Dot-sourcing this file (`. .\wsl-loopback-mirror.ps1`) defines the functions
# WITHOUT running the entry point -- that is the seam the test suite uses, so
# no pin ever needs a real listener, a real `.wslconfig` or a real container.
if ($MyInvocation.InvocationName -ne '.') {
    $state = Get-LoopbackBindState -Port $Port -ListenRows $ListenRows

    Write-Output ("port {0} -- listeners:" -f $Port)
    foreach ($o in $state.Owners) { Write-Output ("  " + $o) }
    Write-Output ("  loopback owned by the WSL relay : {0}" -f $state.LoopbackOwned)
    Write-Output ("  double bind (wildcard + specific): {0}" -f $state.DoubleBind)
    Write-Output ("  container leg (wildcard owner)   : {0}" -f $state.ContainerLeg)

    $write = Set-WslLocalhostForwarding -Path $ConfigPath -Apply:$Apply
    Write-Output ("")
    Write-Output ("config {0} -- existed: {1} -- applied: {2} -- changed: {3}" -f $write.Path, $write.Existed, $write.Applied, $write.Changed)
    if ($write.Backup) { Write-Output ("  backup: " + $write.Backup) }
    if (-not $write.Applied) {
        Write-Output "  (dry-run: nothing was written; pass -Apply to write the variant)"
    }
    else {
        if (-not $write.Changed) {
            Write-Output "  (already applied: the file already holds the variant -- nothing written, no backup taken)"
        }
        Write-Output "  the setting is INERT until the WSL VM restarts: it is read at VM start only."
        Write-Output "  the VM-restart window belongs to the seat's Maintenance runbook; this script performs none of it."
    }
    Write-Output ("  variant preview:")
    foreach ($l in ($write.VariantText -split "`r?`n")) { Write-Output ("  | " + $l) }
}
