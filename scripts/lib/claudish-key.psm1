<#
.SYNOPSIS
  Pure helpers for the seat's proxy-key alignment (the client header vs the container's key).

.DESCRIPTION
  The cluster key has three carriers on a seat (incident 2026-12-04: a rotation that
  touched only the container put every Claude Code of the seat in 401 for six hours):
    1. the container's environment (CLAUDISH_PROXY_KEY, plus the accepted
       CLAUDISH_PROXY_KEY_PREVIOUS window);
    2. the compose env file the next recreate would deploy;
    3. the client's ~/.claude/settings.json, env.ANTHROPIC_CUSTOM_HEADERS,
       the line `x-proxy-key: <value>` -- a static file nobody rotates.
  Carrier 3 is the one that goes stale on its own. The functions here parse the
  header block, parse a container env dump, and name the alignment verdict.
  They never print or return more than a fingerprint of a key value, and they
  do not invent one: an absent line stays distinguishable from an empty one.

  A header block is a string of `Name: value` lines separated by "\n" (the
  install-sidecar convention) -- possibly "\r\n" on a hand-edited file. A
  rewrite keeps the separator the block carries ("\r\n" as soon as it has one,
  so a block that mixes both is re-joined with "\r\n") and every line but the
  rewritten one: that one keeps its name and takes the form `Name: value`.
#>

Set-StrictMode -Version 2.0

function Get-KeyFingerprint {
    <#
    .SYNOPSIS
      sha256 of a secret, first 8 hex digits, upper case. Null/empty -> $null.
    #>
    [CmdletBinding()]
    param(
        [Parameter(Position = 0)][AllowNull()][AllowEmptyString()][string]$Value
    )
    if ($null -eq $Value -or $Value -eq '') { return $null }
    $sha = [System.Security.Cryptography.SHA256]::Create()
    try {
        $bytes = [System.Text.Encoding]::UTF8.GetBytes($Value)
        $hash = $sha.ComputeHash($bytes)
        $out = ''
        for ($i = 0; $i -lt 4; $i++) { $out += $hash[$i].ToString('X2') }
        return $out
    }
    finally { $sha.Dispose() }
}

function Get-HeaderSeparator {
    <#
    .SYNOPSIS
      The line separator a header block uses: "\r\n" when it carries one, "\n" otherwise.
    #>
    [CmdletBinding()]
    param(
        [Parameter(Position = 0)][AllowNull()][AllowEmptyString()][string]$Block
    )
    if ($null -ne $Block -and $Block.Contains("`r`n")) { return "`r`n" }
    return "`n"
}

function Get-HeaderLines {
    <#
    .SYNOPSIS
      Splits a header block into lines, keeping an empty trailing line if the block ends with a separator.
    #>
    [CmdletBinding()]
    param(
        [Parameter(Position = 0)][AllowNull()][AllowEmptyString()][string]$Block
    )
    if ($null -eq $Block -or $Block -eq '') { return @() }
    return @($Block -split "(?:\r\n|\n)")
}

function Join-HeaderLines {
    <#
    .SYNOPSIS
      Joins header lines back with the separator that was read from the block.
    #>
    [CmdletBinding()]
    param(
        [Parameter(Position = 0)][AllowEmptyCollection()][string[]]$Lines,
        [Parameter(Position = 1)][string]$Separator = "`n"
    )
    if ($null -eq $Lines -or $Lines.Count -eq 0) { return '' }
    return ($Lines -join $Separator)
}

function Get-HeaderEntries {
    <#
    .SYNOPSIS
      Every header line of that name (case-insensitive), in order. None when the name is absent.
    .DESCRIPTION
      A block can carry a header twice (a hand edit on a block that already had the
      line). The client sends the LAST occurrence, so a reader that stops at the
      first one certifies a value the client never sends. A caller that must not
      choose between them counts these.
    #>
    [CmdletBinding()]
    param(
        [Parameter(Position = 0)][AllowEmptyCollection()][string[]]$Lines,
        [Parameter(Position = 1)][string]$Name
    )
    $found = @()
    if ($null -eq $Lines) { return $found }
    for ($i = 0; $i -lt $Lines.Count; $i++) {
        $line = $Lines[$i]
        if ($null -eq $line) { continue }
        $colon = $line.IndexOf(':')
        if ($colon -lt 0) { continue }
        if ($line.Substring(0, $colon).Trim() -ine $Name) { continue }
        $start = $colon + 1
        while ($start -lt $line.Length -and $line[$start] -eq ' ') { $start++ }
        $value = ''
        if ($start -lt $line.Length) { $value = $line.Substring($start) }
        $found += [pscustomobject]@{
            Index      = $i
            Value      = $value
            ValueStart = $start
            Raw        = $line
        }
    }
    return $found
}

function Get-HeaderEntry {
    <#
    .SYNOPSIS
      The FIRST header line of that name (case-insensitive). Returns Index, Value, ValueStart and Raw, or $null.
    .DESCRIPTION
      A line "x-proxy-key:" with nothing after the colon yields Value = '' and a
      non-null entry: 'the line is there but empty' is not 'the line is missing'.
      A matching name must be followed by a colon; a line that merely contains
      the name is not a header. A block that carries the name more than once is
      not decided here: a caller that must not choose counts Get-HeaderEntries.
    #>
    [CmdletBinding()]
    param(
        [Parameter(Position = 0)][AllowEmptyCollection()][string[]]$Lines,
        [Parameter(Position = 1)][string]$Name
    )
    $all = @(Get-HeaderEntries -Lines $Lines -Name $Name)
    if ($all.Count -eq 0) { return $null }
    return $all[0]
}

function Set-HeaderValue {
    <#
    .SYNOPSIS
      Returns the header lines with one value replaced (or the line appended when it is missing).
    .DESCRIPTION
      The rewritten line keeps its name as it was written and takes the colon-space
      form "Name: value": the whitespace that stood around the old value (a tab,
      several spaces, none) is not kept -- it is not part of the value, as the
      client reads it. Other lines are untouched, in order.
      An appended line goes after the last non-empty line: the empty line(s) a
      trailing separator leaves are removed, so no empty line ends up between two
      headers. An empty line that is NOT trailing is content and stays where it is.
      A header the block carries more than once throws: this function rewrites
      one line and does not choose between two.
    #>
    [CmdletBinding()]
    param(
        [Parameter(Position = 0)][AllowEmptyCollection()][string[]]$Lines,
        [Parameter(Position = 1)][string]$Name,
        [Parameter(Position = 2)][AllowEmptyString()][string]$Value
    )
    $entries = @(Get-HeaderEntries -Lines $Lines -Name $Name)
    if ($entries.Count -gt 1) {
        throw ("The header '{0}' occurs {1} times: this function rewrites one line and does not choose between them." -f $Name, $entries.Count)
    }
    $entry = $null
    if ($entries.Count -eq 1) { $entry = $entries[0] }
    $newLines = @()
    if ($null -eq $Lines) { $newLines = @() } else { $newLines = @($Lines) }
    if ($null -ne $entry) {
        $line = $newLines[$entry.Index]
        # The rewritten line takes the colon-space form, "Name: value" -- the form
        # install-sidecar writes and the wiring guard greps for (^x-proxy-key: <value>).
        # The name stays as it was written; the whitespace that stood around the old
        # value (a tab, several spaces, none) is not kept: it is not part of the value.
        $newLines[$entry.Index] = $line.Substring(0, $line.IndexOf(':') + 1) + ' ' + $Value
    }
    else {
        # A block that ends with its separator keeps empty last line(s) (Get-HeaderLines).
        # The new header takes their place: never a place AFTER an empty line.
        while ($newLines.Count -gt 0 -and $newLines[$newLines.Count - 1] -ceq '') {
            if ($newLines.Count -eq 1) { $newLines = @() }
            else { $newLines = @($newLines[0..($newLines.Count - 2)]) }
        }
        $newLines = @($newLines + ("{0}: {1}" -f $Name, $Value))
    }
    return $newLines
}

function Get-EnvValue {
    <#
    .SYNOPSIS
      Reads NAME=value from an env dump or a .env file. Case-sensitive name, split on the FIRST '='.
    .DESCRIPTION
      Returns $null when the name is absent. Surrounding single or double quotes
      are stripped (a .env may quote a value); nothing else is interpreted.
    #>
    [CmdletBinding()]
    param(
        [Parameter(Position = 0)][AllowEmptyCollection()][string[]]$Lines,
        [Parameter(Position = 1)][string]$Name
    )
    if ($null -eq $Lines) { return $null }
    foreach ($line in $Lines) {
        if ($null -eq $line) { continue }
        $trimmed = $line.Trim()
        if ($trimmed -eq '' -or $trimmed.StartsWith('#')) { continue }
        $eq = $trimmed.IndexOf('=')
        if ($eq -lt 0) { continue }
        if ($trimmed.Substring(0, $eq) -cne $Name) { continue }
        $value = $trimmed.Substring($eq + 1)
        if ($value.Length -ge 2) {
            $first = $value[0]
            $last = $value[$value.Length - 1]
            if (($first -eq '"' -and $last -eq '"') -or ($first -eq "'" -and $last -eq "'")) {
                $value = $value.Substring(1, $value.Length - 2)
            }
        }
        return $value
    }
    return $null
}

function Get-KeyAlignmentVerdict {
    <#
    .SYNOPSIS
      Names the alignment state of the client's key against the container's.
    .OUTPUTS
      'container-key-unreadable'   the reference itself is unknown -- nothing can be concluded
      'client-env-missing'         settings.json has no env block (or no header string) -- out of this tool's scope
      'client-header-missing'      the env block has no x-proxy-key line -- the 04/12 shape, repairable
      'client-header-duplicated'   the env block carries the x-proxy-key line more than once (a hand edit):
                                   the client sends the LAST one; this tool rewrites one line and does not
                                   choose -- repair by hand
      'client-value-empty'         the line is there, its value is empty -- repairable
      'aligned'                    the client presents the container's current key
      'aligned-with-previous'      the client presents the key the container still accepts as PREVIOUS:
                                   it works today, and stops working when that window closes -- repair now
      'divergent'                  the client presents a key the container does not accept
    #>
    [CmdletBinding()]
    param(
        [Parameter(Position = 0)][AllowNull()][AllowEmptyString()][string]$ClientValue,
        [Parameter(Position = 1)][AllowNull()][AllowEmptyString()][string]$ContainerValue,
        [Parameter(Position = 2)][AllowNull()][AllowEmptyString()][string]$PreviousValue,
        [Parameter(Position = 3)][bool]$ClientLinePresent = $true,
        [Parameter(Position = 4)][bool]$ClientEnvPresent = $true,
        [Parameter(Position = 5)][int]$ClientLineCount = 1
    )
    if (-not $ClientEnvPresent) { return 'client-env-missing' }
    if ($null -eq $ContainerValue -or $ContainerValue -eq '') { return 'container-key-unreadable' }
    if ($ClientLineCount -gt 1) { return 'client-header-duplicated' }
    if (-not $ClientLinePresent) { return 'client-header-missing' }
    if ($null -eq $ClientValue -or $ClientValue -eq '') { return 'client-value-empty' }
    if ($ClientValue -ceq $ContainerValue) { return 'aligned' }
    if ($null -ne $PreviousValue -and $PreviousValue -ne '' -and $ClientValue -ceq $PreviousValue) {
        return 'aligned-with-previous'
    }
    return 'divergent'
}

function Test-KeyAlignmentActionable {
    <#
    .SYNOPSIS
      True when the verdict is repairable by writing the container's key into the client file.
    #>
    [CmdletBinding()]
    param([Parameter(Position = 0)][string]$Verdict)
    return @('client-header-missing', 'client-value-empty', 'aligned-with-previous', 'divergent') -contains $Verdict
}

Export-ModuleMember -Function Get-KeyFingerprint, Get-HeaderSeparator, Get-HeaderLines, Join-HeaderLines,
    Get-HeaderEntries, Get-HeaderEntry, Set-HeaderValue, Get-EnvValue, Get-KeyAlignmentVerdict, Test-KeyAlignmentActionable
