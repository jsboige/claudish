# claudish-model-version.psm1 — model version watch (pure logic, no network, no
# docker — the ONE exception is Invoke-DrainDetachedRestart, which runs the
# drain's own -Detach parent synchronously; every path it touches is passed in)
#
# Mandate (user, 2026-10-02): an organ that watches the versions each provider
# actually offers, auto-repins ROUTING on MINOR bumps (same major), escalates
# MAJOR bumps for user arbitration, and notifies in every case.
#
# Scope (#1513): EVERY provider this seat can list. The watch keeps the
# pinned model ids — routing targets and profile role models — on the latest
# minor of each family, each provider judged against its OWN catalogue and
# probed on its OWN wire. Cascades (container env) stay REPORT-ONLY: they are
# reported with the exact step to change and never edited, because repinning
# one needs a drained recreate and stays an operator act.
#
# Safety rules encoded (each one is load-bearing):
#   - Only the targeted values of config.json are ever rewritten — routing
#     targets and profile role models — IN PLACE: apiKeys and every other
#     byte of the file round-trip untouched. A backup is taken before the
#     write, a second reader checks the edited text against the intended
#     document, and the file written is read back and compared (#1513).
#   - A new id is repinned ONLY after an acceptance probe answered 200 — a
#     listed-but-unprobeable id never enters routing (deepseek lesson: probe
#     before trusting either direction).
#   - Unparseable config = refuse, never guess.
#   - Kill switch: <ClaudishHome>\model-version-watch.enabled must contain
#     'enabled' before anything runs (same consent-file discipline as
#     wedge-watch — a missing file means "do nothing", not "arm by default").
#
# Targets PowerShell 5.1 (scheduled tasks run powershell, not pwsh): no ??,
# no ?., no ternary.

Set-StrictMode -Version 2

# --- Id parsing -------------------------------------------------------------

function ConvertTo-ModelVersion {
    # 'gpt-6.1-sol' -> @{ Family='gpt-sol'; Parent='gpt'; Tier='-sol'; Major=6; Minor=1; Id='gpt-6.1-sol' }
    # 'gpt-6-sol'   -> gpt-sol 6.0   'glm-5.3' -> glm 5.3
    # 'deepseek-v4.1-flash' -> deepseek-flash 4.1   'qwen3.8-max' -> qwen-max 3.8
    # 'MiniMax-M3.1-Flash' -> MiniMax-M-Flash 3.1   'MiniMax-M4' -> MiniMax-M 4.0
    # Non-versioned ids (gpt-reserve, kimi-for-coding, mistral-medium-latest,
    # the rolling deepseek-flash alias) -> $null: no family, no bump policy. A
    # rolling alias is already "latest" by construction.
    #
    # A version MARKER is the single letter some vendors put between the base
    # and the number. `v` only says "version" and is dropped from the family
    # (deepseek-v4.1-flash stays deepseek-flash, as pinned since #307); any
    # other letter names a SERIES and stays in it — the `M` of MiniMax (#1513).
    # Before this the M shape did not parse at all: the whole MiniMax lane was
    # invisible to the watch, and `MiniMax-M4` produced not one event. Two
    # series of one base are never compared with each other.
    #
    # Tier and Parent (#1513): what follows the number is the TIER (`-Flash`,
    # `-sol`); the family without it is the PARENT (`MiniMax-M`, `gpt`). A
    # minor is applied inside a family. A MAJOR of the parent family is news
    # for an entry pinned on a tier of the previous major — `MiniMax-M4` for
    # `MiniMax-M3.1-Flash` — and is asked about (Get-GenerationMajorAsks).
    param([Parameter(Mandatory = $true)][string]$Id)

    if ($Id -match '^(?<base>[a-z]+)-?(?:(?<mark>v)|(?<mark>[a-z]))?(?<maj>\d+)(?:\.(?<min>\d+))?(?<suffix>-[a-z0-9.-]+)?$') {
        $series = $Matches['base']
        if ($Matches.ContainsKey('mark') -and $Matches['mark'] -and $Matches['mark'] -ne 'v') {
            $series = $series + '-' + $Matches['mark']
        }
        $suffix = ''
        if ($Matches['suffix']) { $suffix = $Matches['suffix'] }
        $minor = 0
        if ($Matches['min']) { $minor = [int]$Matches['min'] }
        return @{
            Family = $series + $suffix
            Parent = $series
            Tier   = $suffix
            Major  = [int]$Matches['maj']
            Minor  = $minor
            Id     = $Id
        }
    }
    return $null
}

function Get-LatestFamilyVersion {
    # Highest (Major, Minor) among the parseable ids of one family.
    # Returns the version object of the winner, or $null.
    param([Parameter(Mandatory = $true)][string]$Family, [string[]]$AvailableIds)

    $best = $null
    foreach ($id in $AvailableIds) {
        $v = ConvertTo-ModelVersion -Id $id
        if ($null -eq $v -or $v.Family -ne $Family) { continue }
        if ($null -eq $best -or $v.Major -gt $best.Major -or
            ($v.Major -eq $best.Major -and $v.Minor -gt $best.Minor)) {
            $best = $v
        }
    }
    return $best
}

# --- Routing diff -----------------------------------------------------------

function Compare-RoutingToFamilies {
    # One decision per (spelling, family) PAIR — never per family (review #307
    # D2/D3): a family-level decision keyed on the FIRST target seen made the
    # answer depend on key order (a-old/b-new both-repinned vs a-old-stuck
    # forever on the same two entries), and an older-major spelling masked the
    # minor bump of its newer sibling (5.6 pinned + 6.0 pinned + 6.1 available
    # => 'major', 6.0->6.1 never applied). Per spelling, each entry is compared
    # to the family latest on its own version: same major + lower minor =>
    # 'minor' (auto), older major => 'major' (ask), at or ahead of latest =>
    # 'current' (never downgrade). Order-independent by construction.
    #
    # Each decision also carries NewTarget (D1): the provider prefix is kept
    # ONLY from a value that actually contains '@' — deriving it from a bare
    # value fabricated 'gpt-6-sol@gpt-6.1-sol', an invalid target the
    # acceptance probe (which names only the id) cannot catch. A bare spelling
    # repins to the bare id.
    #   @{ Family; Spelling; CurrentId; Provider; Eligible; LatestId; NewTarget; Action }
    # Eligible (B1): the member's provider is one the runner actually lists and
    # probes. Only eligible members may ever be edited — an oai@/bare member of
    # a tracked family is REPORT-ONLY (the runner emits an info event), because
    # repinning it to an id probed on the Codex backend would enter routing an
    # unprobeable target, breaking the "listed-but-unprobeable never enters
    # routing" rule.
    # $Routing is the parsed routing object (requested-spelling -> target[]).
    param(
        [Parameter(Mandatory = $true)]$Routing,
        [Parameter(Mandatory = $true)][AllowEmptyCollection()][string[]]$AvailableIds,
        # Phase 1 watches the Codex backend; other providers join as their
        # /models surfaces are probed (cx@/codex@ are the two spellings of it).
        [string[]]$WatchedProviders = @('cx@', 'codex@')
    )

    $decisions = @()
    $latestCache = @{}
    foreach ($prop in $Routing.PSObject.Properties) {
        foreach ($target in @($prop.Value)) {
            $model = ($target -split '@')[-1]
            $v = ConvertTo-ModelVersion -Id $model
            if ($null -eq $v) { continue }
            if (-not $latestCache.ContainsKey($v.Family)) {
                $latestCache[$v.Family] = Get-LatestFamilyVersion -Family $v.Family -AvailableIds $AvailableIds
            }
            $latest = $latestCache[$v.Family]
            if ($null -eq $latest) { continue }
            $action = 'current'
            if ($latest.Major -gt $v.Major) { $action = 'major' }
            elseif ($latest.Major -eq $v.Major -and $latest.Minor -gt $v.Minor) { $action = 'minor' }
            $provider = ''
            $at = ([string]$target).IndexOf('@')
            if ($at -gt 0) { $provider = ([string]$target).Substring(0, $at + 1) }
            $decisions += @{
                Family    = $v.Family
                Spelling  = $prop.Name
                CurrentId = $model
                Provider  = $provider
                Eligible  = ($WatchedProviders -contains $provider)
                LatestId  = $latest.Id
                NewTarget = $provider + $latest.Id
                Action    = $action
            }
        }
    }
    return $decisions
}

function Compare-RoleModelsToRouting {
    # CLAUDISH_FAILOVER_ROLE_MODELS maps a REQUESTING-model pattern to a role so
    # a client that names the nominal model (instead of a role keyword) still
    # gets cascade protection. Measured 2026-10-05: routing was repinned to
    # gpt-6.1-sol while ROLE_MODELS still carried the older spellings, so every
    # client naming the CURRENT id resolved to no role and had NO cascade.
    #
    # CRITICAL (CR #344, c.5993885265): the proxy derives the role from what
    # the CLIENT asked for — roleFromModelName (failover.ts) checks the role
    # KEYWORDS first ('opus','sonnet','haiku','fable' as substrings, lowercased)
    # and only then the alias patterns, FIRST match wins, invalid-role entries
    # skipped at parse (parseRoleAliases). This detector therefore reasons on
    # the CLIENT-NAMEABLE names — the routing KEYS — in that exact order:
    #
    #   keyword in name  -> covered (a keyword-bearing name needs no alias);
    #   alias pattern is a substring of the name -> covered;
    #   otherwise       -> drift, but ONLY when the alias table already tracks
    #                       the name's family (an untracked family is not work
    #                       this check may invent).
    #
    # The pre-CR shape iterated the routing TARGETS instead, which missed a
    # drift behind a remap (C2: key gpt-6.1-sol -> cx@gpt-6-sol, alias covers
    # only the target spelling), invented one behind a keyword key (C3: a
    # claude-haiku-* key aimed at an unrelated model suggested the wrong
    # role), missed provider-only entries (C4: value 'gc' with no model), and
    # picked its suggested role by hashtable iteration order — interpreter-
    # dependent under PS 5.1 (C6). Duplicate patterns keep the FIRST entry,
    # like roleFromModelName; a provider-prefixed pattern ('cx@gpt-6.1-sol')
    # is a legitimate pattern that only ever matches an equally prefixed name
    # (C7) — exactly what the proxy does with it.
    #   @{ Spelling; Id; Family; Suggested }  — one row per uncovered key.
    param(
        [Parameter(Mandatory = $true)]$Routing,
        [AllowEmptyString()][string]$RoleModels = ''
    )

    # Parse aliases IN ORDER, mirroring parseRoleAliases: split ',', trim, drop
    # empties, split ':' once, lowercase both sides, skip anything malformed —
    # including a role outside opus/sonnet/haiku/fable (C1: the entry does not
    # exist for the proxy either). FIRST occurrence of a pattern wins.
    $keywords = @('opus', 'sonnet', 'haiku', 'fable')
    $aliases = @()
    $seenPat = @{}
    foreach ($piece in @($RoleModels -split ',')) {
        $p = ([string]$piece).Trim()
        if (-not $p) { continue }
        $parts = $p -split ':', 2
        if ($parts.Count -lt 2) { continue }
        $pat = $parts[0].Trim().ToLower()
        $role = $parts[1].Trim().ToLower()
        if (-not $pat -or -not $role) { continue }
        if ($keywords -notcontains $role) { continue }
        if ($seenPat.ContainsKey($pat)) { continue }
        $seenPat[$pat] = $true
        $aliases += , @{ Pattern = $pat; Role = $role }
    }

    # Family -> role from the FIRST alias of that family in ROLE_MODELS order
    # (deterministic under both interpreters; a hashtable key order is not).
    # A provider-prefixed pattern ('cx@gpt-6.1-sol') tracks the family of its
    # MODEL portion — the pattern only ever matches prefixed names, but the
    # family intent is the same, and the bare key needs it to get a suggestion.
    $familyRole = @{}
    foreach ($a in $aliases) {
        $candidate = $a.Pattern
        if ($candidate.Contains('@')) { $candidate = ($candidate -split '@', 2)[1] }
        $v = ConvertTo-ModelVersion -Id $candidate
        if ($null -eq $v) { continue }
        if (-not $familyRole.ContainsKey($v.Family)) { $familyRole[$v.Family] = $a.Role }
    }

    $rows = @()
    foreach ($key in @($Routing.PSObject.Properties.Name)) {
        $low = $key.ToLower()
        # 1. role keywords, in roleFromModelName order.
        $hasKeyword = $false
        foreach ($kw in $keywords) {
            if ($low.Contains($kw)) { $hasKeyword = $true; break }
        }
        if ($hasKeyword) { continue }
        # 2. alias patterns, substring, first wins.
        $covered = $false
        foreach ($a in $aliases) {
            if ($low.Contains($a.Pattern)) { $covered = $true; break }
        }
        if ($covered) { continue }
        # 3. no role at all: a drift iff the family is tracked.
        $v = ConvertTo-ModelVersion -Id $key
        if ($null -eq $v) { continue }
        if (-not $familyRole.ContainsKey($v.Family)) { continue }
        $rows += @{
            Spelling  = $key
            Id        = $key
            Family    = $v.Family
            Suggested = ($key + ':' + $familyRole[$v.Family])
        }
    }
    return $rows
}

function Test-RoleAliasAskEmitted {
    # Dedupe state for the 6h ask cadence: the events log itself. Without this,
    # every run re-emits one role-alias-ask per uncovered id and the worker
    # relays it — 2 asks every 6 hours, forever, for a hole the operator has
    # already seen (CR #344). One ask per (id, suggested alias) until the log
    # is cleared; a DIFFERENT suggestion for the same id (family role edited)
    # is a new question and does ask again.
    param(
        [Parameter(Mandatory = $true)][string]$EventsPath,
        [Parameter(Mandatory = $true)][string]$Id,
        [Parameter(Mandatory = $true)][string]$Suggested
    )
    if (-not (Test-Path -LiteralPath $EventsPath)) { return $false }
    foreach ($line in @([System.IO.File]::ReadAllLines($EventsPath))) {
        $t = $line.Trim()
        if (-not $t) { continue }
        try { $evt = $t | ConvertFrom-Json } catch { continue }
        if ($evt.kind -eq 'role-alias-ask' -and $evt.to -eq $Id -and $evt.from -eq $Suggested) {
            return $true
        }
    }
    return $false
}

# --- Config surgery ---------------------------------------------------------

function ConvertTo-JsonStringLiteral {
    # A JSON string literal for one value — only the escapes JSON REQUIRES:
    # quote, backslash and control characters. A model id or target is ASCII;
    # anything else is written as itself (the file is UTF-8).
    param([Parameter(Mandatory = $true)][AllowEmptyString()][string]$Value)
    $sb = New-Object System.Text.StringBuilder
    [void]$sb.Append('"')
    foreach ($ch in $Value.ToCharArray()) {
        $code = [int]$ch
        if ($ch -eq '"') { [void]$sb.Append('\"') }
        elseif ($ch -eq '\') { [void]$sb.Append('\\') }
        elseif ($code -eq 10) { [void]$sb.Append('\n') }
        elseif ($code -eq 13) { [void]$sb.Append('\r') }
        elseif ($code -eq 9) { [void]$sb.Append('\t') }
        elseif ($code -lt 0x20) { [void]$sb.Append('\u{0:x4}' -f $code) }
        else { [void]$sb.Append($ch) }
    }
    [void]$sb.Append('"')
    return $sb.ToString()
}

function Get-JsonLayout {
    # WHERE every value of a JSON text sits, by PATH — the map a text-level
    # edit needs (#1513). Two lists:
    #   Strings    : every string VALUE token —
    #               @{ Path = @(<segments>); Start; End; Value }
    #               (a segment is a property name, or the index inside an
    #               array; [Start, End) is the token WITH its quotes)
    #   Containers : every object and array —
    #               @{ Path; Open; Close; Members; LastSepAfter; LastKeyStart;
    #                  LastKeyEnd; LastValueStart; LastValueEnd }
    # Replacing one token leaves every OTHER character of the file untouched.
    # Throws on anything that is not well-formed JSON: the caller refuses on a
    # throw and never guesses. Property NAMES are read and skipped, not listed.
    #
    # Why a second reader next to ConvertFrom-Json: that one re-serializes the
    # WHOLE document (and, under pwsh 7, turns date-shaped strings into
    # dates), so "only the targeted keys differ" could not be true on disk.
    # This one edits the text in place; ConvertFrom-Json then CHECKS the
    # result (Edit-ConfigForMinor) — two readers, one writer.
    param([Parameter(Mandatory = $true)][string]$Text)
    $strings = New-Object System.Collections.Generic.List[object]
    $containers = New-Object System.Collections.Generic.List[object]
    $n = $Text.Length
    $state = @{ Pos = 0 }
    $opt = [System.Text.RegularExpressions.RegexOptions]::Compiled
    $rxWs = New-Object System.Text.RegularExpressions.Regex('\G[ \t\r\n]*', $opt)
    $rxNum = New-Object System.Text.RegularExpressions.Regex('\G-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][-+]?[0-9]+)?', $opt)
    $rxLit = New-Object System.Text.RegularExpressions.Regex('\G(?:true|false|null)', $opt)
    $rxEsc = New-Object System.Text.RegularExpressions.Regex('\\(u[0-9a-fA-F]{4}|.)', $opt)

    function Skip-Ws {
        $m = $rxWs.Match($Text, $state.Pos)
        $state.Pos = $m.Index + $m.Length
    }

    function Read-StringToken {
        # $state.Pos is ON the opening quote. Returns the decoded value and
        # leaves $state.Pos just after the closing quote — the first quote not
        # preceded by an odd number of backslashes.
        $i = $state.Pos + 1
        while ($true) {
            $j = $Text.IndexOf([char]'"', $i)
            if ($j -lt 0) { throw 'unterminated string' }
            $backslashes = 0
            $k = $j - 1
            while ($k -ge $i -and $Text[$k] -eq '\') { $backslashes++; $k-- }
            if (($backslashes % 2) -eq 0) { break }
            $i = $j + 1
        }
        $raw = $Text.Substring($state.Pos + 1, $j - $state.Pos - 1)
        $state.Pos = $j + 1
        if (-not $raw.Contains('\')) { return $raw }
        return $rxEsc.Replace($raw, {
            param($m)
            $e = $m.Groups[1].Value
            if ($e.StartsWith('u')) { return [string][char][System.Convert]::ToInt32($e.Substring(1), 16) }
            if ($e -eq 'n') { return "`n" }
            if ($e -eq 'r') { return "`r" }
            if ($e -eq 't') { return "`t" }
            if ($e -eq 'b') { return [string][char]8 }
            if ($e -eq 'f') { return [string][char]12 }
            # A single-character escape (`\"`, `\\`, `\/`): group 1 IS the
            # character. Substring(1) stripped it to '' — `a\"b` decoded as
            # `ab` (found by the suite).
            return $e
        })
    }

    function Read-Value {
        param($Path)
        Skip-Ws
        if ($state.Pos -ge $n) { throw 'unexpected end of JSON' }
        $c = $Text[$state.Pos]
        if ($c -eq '"') {
            $start = $state.Pos
            $value = Read-StringToken
            $strings.Add(@{ Path = @($Path); Start = $start; End = $state.Pos; Value = $value })
            return
        }
        if ($c -eq '{') { Read-Object -Path $Path; return }
        if ($c -eq '[') { Read-Array -Path $Path; return }
        $m = $rxNum.Match($Text, $state.Pos)
        if ($m.Success) { $state.Pos = $state.Pos + $m.Length; return }
        $m = $rxLit.Match($Text, $state.Pos)
        if ($m.Success) { $state.Pos = $state.Pos + $m.Length; return }
        throw 'unexpected character'
    }

    function Read-Object {
        param($Path)
        $open = $state.Pos
        $state.Pos++
        Skip-Ws
        if ($state.Pos -lt $n -and $Text[$state.Pos] -eq '}') {
            $state.Pos++
            $containers.Add(@{ Path = @($Path); Open = $open; Close = $open + 1; Members = 0; LastSepAfter = 0; LastKeyStart = 0; LastKeyEnd = 0; LastValueStart = 0; LastValueEnd = 0 })
            return
        }
        $count = 0
        $lastSepAfter = $open + 1
        $lastKeyStart = 0
        $lastKeyEnd = 0
        $lastValueStart = 0
        $lastValueEnd = 0
        while ($true) {
            Skip-Ws
            if ($state.Pos -ge $n -or $Text[$state.Pos] -ne '"') { throw 'property name expected' }
            $lastKeyStart = $state.Pos
            $name = Read-StringToken
            $lastKeyEnd = $state.Pos
            Skip-Ws
            if ($state.Pos -ge $n -or $Text[$state.Pos] -ne ':') { throw "':' expected" }
            $state.Pos++
            Skip-Ws
            $lastValueStart = $state.Pos
            Read-Value -Path ($Path + @($name))
            $count++
            $lastValueEnd = $state.Pos
            Skip-Ws
            if ($state.Pos -ge $n) { throw 'unterminated object' }
            if ($Text[$state.Pos] -eq ',') { $state.Pos++; $lastSepAfter = $state.Pos; continue }
            if ($Text[$state.Pos] -eq '}') { $state.Pos++; break }
            throw "',' or '}' expected"
        }
        $containers.Add(@{ Path = @($Path); Open = $open; Close = $state.Pos; Members = $count; LastSepAfter = $lastSepAfter; LastKeyStart = $lastKeyStart; LastKeyEnd = $lastKeyEnd; LastValueStart = $lastValueStart; LastValueEnd = $lastValueEnd })
    }

    function Read-Array {
        param($Path)
        $open = $state.Pos
        $state.Pos++
        Skip-Ws
        if ($state.Pos -lt $n -and $Text[$state.Pos] -eq ']') {
            $state.Pos++
            $containers.Add(@{ Path = @($Path); Open = $open; Close = $open + 1; Members = 0; LastSepAfter = 0; LastKeyStart = 0; LastKeyEnd = 0; LastValueStart = 0; LastValueEnd = 0 })
            return
        }
        $i = 0
        while ($true) {
            Read-Value -Path ($Path + @($i))
            $i++
            Skip-Ws
            if ($state.Pos -ge $n) { throw 'unterminated array' }
            if ($Text[$state.Pos] -eq ',') { $state.Pos++; continue }
            if ($Text[$state.Pos] -eq ']') { $state.Pos++; break }
            throw "',' or ']' expected"
        }
        $containers.Add(@{ Path = @($Path); Open = $open; Close = $state.Pos; Members = $i; LastSepAfter = 0; LastKeyStart = 0; LastKeyEnd = 0; LastValueStart = 0; LastValueEnd = 0 })
    }

    Read-Value -Path @()
    Skip-Ws
    if ($state.Pos -ne $n) { throw 'trailing content after the JSON value' }
    return @{ Strings = $strings; Containers = $containers }
}

function Test-JsonPathEqual {
    # Two JSON paths (arrays of segments) are the same path — case-SENSITIVE
    # on names, exact on indexes.
    param($Path, $Want)
    $a = @($Path)
    $b = @($Want)
    if ($a.Count -ne $b.Count) { return $false }
    for ($i = 0; $i -lt $a.Count; $i++) {
        if ("$($a[$i])" -cne "$($b[$i])") { return $false }
    }
    return $true
}

function Find-JsonSpan {
    # The string token, or the container, sitting at EXACTLY this path.
    param($Layout, $Want)
    foreach ($s in $Layout.Strings) {
        if (Test-JsonPathEqual -Path $s.Path -Want $Want) { return $s }
    }
    foreach ($c in $Layout.Containers) {
        if (Test-JsonPathEqual -Path $c.Path -Want $Want) { return $c }
    }
    return $null
}

function Get-CanonicalJson {
    # One serialized form for one parsed document, whatever interpreter parsed
    # it: parse, serialize, parse again, serialize. Two documents are equal in
    # VALUE when their canonical forms are equal byte for byte.
    param($Object)
    try {
        $once = ConvertFrom-Json -InputObject (ConvertTo-Json -InputObject $Object -Depth 64)
        return (ConvertTo-Json -InputObject $once -Depth 64)
    } catch {
        return $null
    }
}

function Edit-ConfigForMinor {
    <#
        .SYNOPSIS
        Repin ONE family's older minor, on ONE set of providers, everywhere
        the config pins it — routing targets and profile role models — by
        editing the file's TEXT in place.

        .DESCRIPTION
        Routing (per spelling, review #307): $Repins maps each requested
        spelling of the family to its own new target. Within a spelling that
        holds SEVERAL targets, only the members whose model id parses to
        $Family move; the other families' members stay in place. A member moves
        only when its family matches AND its provider prefix is in
        $ProviderPrefixes (B1/B2), and it keeps its OWN prefix (a codex@
        member keeps codex@). The new id is registered as its own spelling —
        a client naming the current id resolves it.

        Profiles (#1513): $ProfileRepins maps 'profiles.<name>.models.<role>'
        to its new target, under the same family + prefix test.

        Three guarantees, in order:
          - the on-disk diff is limited to the targeted values: a string token
            is replaced where it sits, a key is inserted where the routing
            object ends — indentation, key order and every other byte survive;
          - a backup is taken before the write, and a SECOND reader
            (ConvertFrom-Json) checks that the edited text equals the intended
            document and nothing else — a mismatch refuses, nothing is written;
          - after the write the file is read back and compared character by
            character; a difference restores the backup.

        Returns @{ Status = 'applied' | 'no-diff' | 'refused'; Backup; Reason;
        Touched (the key paths that moved); Registered (the new spelling);
        Left (targets of an existing new-spelling key deliberately left
        untouched — another provider's, or another family's, #1533 B2) }.
        No value of the config is ever printed or placed in $Reason — only key
        paths and model ids.
    #>
    param(
        [Parameter(Mandatory = $true)][string]$ConfigPath,
        [Parameter(Mandatory = $true)][string]$Family,
        [Parameter(Mandatory = $true)][System.Collections.IDictionary]$Repins,      # routing spelling -> new target
        [Parameter(Mandatory = $true)][string]$NewSpelling,                        # e.g. 'gpt-6.1-sol'
        [Parameter(Mandatory = $true)][string]$NewSpellingTarget,                  # target for the new entry
        [Parameter(Mandatory = $true)][string[]]$ProviderPrefixes,                 # e.g. @('cx@','codex@')
        [System.Collections.IDictionary]$ProfileRepins = @{}                       # profiles.<name>.models.<role> -> new target
    )
    $touched = New-Object System.Collections.Generic.List[string]
    # Declared HERE, not in the registration branch: every refusal path returns
    # it, and StrictMode raises on an undefined variable (#1533 B2).
    $left = New-Object System.Collections.Generic.List[string]
    $refused = {
        param($why)
        return @{ Status = 'refused'; Backup = ''; Reason = $why; Touched = @($touched); Registered = ''; Left = @($left) }
    }

    if (-not (Test-Path -LiteralPath $ConfigPath)) { return (& $refused 'config file absent') }
    $hasBom = $false
    $raw = ''
    try {
        $bytes = [System.IO.File]::ReadAllBytes($ConfigPath)
        if ($bytes.Length -ge 3 -and $bytes[0] -eq 0xEF -and $bytes[1] -eq 0xBB -and $bytes[2] -eq 0xBF) { $hasBom = $true }
        $raw = [System.Text.Encoding]::UTF8.GetString($bytes)
    } catch { return (& $refused 'config file unreadable') }
    if ($hasBom) { $raw = $raw.Substring(1) }
    try { $config = $raw | ConvertFrom-Json } catch { return (& $refused 'config unparseable') }
    if ($null -eq $config -or $null -eq $config.PSObject.Properties['routing']) { return (& $refused 'no routing object') }
    try { $layout = Get-JsonLayout -Text $raw } catch { return (& $refused 'config is not well-formed JSON for the text map') }

    # $expected = the document AFTER the edit, computed in memory the way the
    # watch always did. It is the reference the edited text is checked against.
    try { $expected = ConvertFrom-Json -InputObject (ConvertTo-Json -InputObject $config -Depth 64) }
    catch { return (& $refused 'config does not round-trip under this interpreter') }

    $edits = New-Object System.Collections.Generic.List[object]   # @{ Kind = 'replace' | 'insert'; Path; Old; New; Label }
    $changed = $false

    # --- routing targets ------------------------------------------------------
    foreach ($sp in @($Repins.Keys)) {
        if ($expected.routing.PSObject.Properties.Name -notcontains $sp) { continue }
        $newModel = (([string]$Repins[$sp]) -split '@')[-1]   # model id, prefix-free
        $isArray = ($expected.routing.PSObject.Properties[$sp].Value -is [System.Array])
        $vals = @($expected.routing.$sp)
        for ($i = 0; $i -lt $vals.Count; $i++) {
            $member = [string]$vals[$i]
            $memberModel = ($member -split '@')[-1]
            $memberPrefix = ''
            $at = $member.IndexOf('@')
            if ($at -gt 0) { $memberPrefix = $member.Substring(0, $at + 1) }
            $mv = ConvertTo-ModelVersion -Id $memberModel
            if ($null -ne $mv -and $mv.Family -eq $Family -and
                ($ProviderPrefixes -contains $memberPrefix)) {
                $want = $memberPrefix + $newModel
                if ($member -ne $want) {
                    $vals[$i] = $want
                    $changed = $true
                    # The shape on disk is preserved: an array stays an array
                    # (one token moves), a scalar stays a scalar.
                    $path = @('routing', $sp)
                    $label = "routing.$sp"
                    if ($isArray) { $path = @('routing', $sp, $i); $label = "routing.$sp[$i]" }
                    $edits.Add(@{ Kind = 'replace'; Path = $path; Old = $member; New = $want; Label = $label })
                    $touched.Add($label)
                }
            }
        }
        if ($isArray) { $expected.routing.$sp = $vals } else { $expected.routing.$sp = $vals[0] }
    }

    # --- profile role models --------------------------------------------------
    foreach ($key in @($ProfileRepins.Keys)) {
        if (([string]$key) -notmatch '^profiles\.(.+)\.models\.([A-Za-z0-9_-]+)$') { continue }
        $parts = @($Matches[1], $Matches[2])
        $node = $expected.PSObject.Properties['profiles']
        if ($null -eq $node) { continue }
        $node = $node.Value.PSObject.Properties[$parts[0]]
        if ($null -eq $node) { continue }
        $node = $node.Value.PSObject.Properties['models']
        if ($null -eq $node) { continue }
        $node = $node.Value.PSObject.Properties[$parts[1]]
        if ($null -eq $node -or $node.Value -is [System.Array]) { continue }
        $cur = [string]$node.Value
        $curModel = ($cur -split '@')[-1]
        $curPrefix = ''
        $at = $cur.IndexOf('@')
        if ($at -gt 0) { $curPrefix = $cur.Substring(0, $at + 1) }
        $mv = ConvertTo-ModelVersion -Id $curModel
        if ($null -ne $mv -and $mv.Family -eq $Family -and ($ProviderPrefixes -contains $curPrefix)) {
            $want = $curPrefix + (([string]$ProfileRepins[$key]) -split '@')[-1]
            if ($cur -ne $want) {
                $node.Value = $want
                $changed = $true
                $label = "profiles.$($parts[0]).models.$($parts[1])"
                $edits.Add(@{ Kind = 'replace'; Path = @('profiles', $parts[0], 'models', $parts[1]); Old = $cur; New = $want; Label = $label })
                $touched.Add($label)
            }
        }
    }

    # --- the new id gets its own routing key ----------------------------------
    $registered = ''
    $existing = $expected.routing.PSObject.Properties[$NewSpelling]
    if ($null -ne $existing) {
        # Already registered — possibly through ANOTHER provider that lists
        # the same id. #1533 B2: NEVER SHRINK THE LIST. The pre-#1533 code
        # compared each target's model to the new one, and on any mismatch
        # replaced the WHOLE value by the single $NewSpellingTarget — silently
        # dropping another provider's fallback (`["cx@gpt-6.2",
        # "or@openai/gpt-6.2"]` became `cx@gpt-6.2`; the round-trip check
        # could not see the loss because it was written into $expected too).
        # Now: a target that already serves the new model is left byte-for-
        # byte alone (a vendor-path id such as `openai/gpt-6.2` IS that model
        # — same leaf after the last '/'); a target still on the OLD minor of
        # this family, on a prefix this run repinned, is moved in place; any
        # other target is LEFT AS IS and named in the result, never removed.
        $newModelOfTarget = ($NewSpellingTarget -split '@')[-1]
        $isArr = ($existing.Value -is [System.Array])
        $vals = @($existing.Value)
        for ($i = 0; $i -lt $vals.Count; $i++) {
            $member = [string]$vals[$i]
            $memberModel = ($member -split '@')[-1]
            $memberLeaf = ($memberModel -split '/')[-1]
            if ($memberLeaf -ceq $newModelOfTarget) { continue }   # already the new model
            $memberPrefix = ''
            $at = $member.IndexOf('@')
            if ($at -gt 0) { $memberPrefix = $member.Substring(0, $at + 1) }
            $mv = ConvertTo-ModelVersion -Id $memberLeaf
            if ($null -ne $mv -and $mv.Family -eq $Family -and ($ProviderPrefixes -contains $memberPrefix)) {
                $vendorPath = $memberModel.Substring(0, $memberModel.Length - $memberLeaf.Length)
                $want = $memberPrefix + $vendorPath + $newModelOfTarget
                if ($member -cne $want) {
                    $vals[$i] = $want
                    $changed = $true
                    $registered = $NewSpelling
                    if ($isArr) {
                        $edits.Add(@{ Kind = 'replace'; Path = @('routing', $NewSpelling, $i); Old = $member; New = $want; Label = "routing.$NewSpelling[$i]" })
                        $touched.Add("routing.$NewSpelling[$i]")
                    } else {
                        $edits.Add(@{ Kind = 'replace'; Path = @('routing', $NewSpelling); Old = $member; New = $want; Label = "routing.$NewSpelling" })
                        $touched.Add("routing.$NewSpelling")
                    }
                }
                continue
            }
            # Another provider's target, or another family: not ours to move.
            $left.Add($member)
        }
        if ($changed) {
            if ($isArr) { $expected.routing.$NewSpelling = $vals } else { $expected.routing.$NewSpelling = $vals[0] }
        }
    } else {
        $expected.routing | Add-Member -MemberType NoteProperty -Name $NewSpelling -Value $NewSpellingTarget
        $changed = $true
        $registered = $NewSpelling
        $edits.Add(@{ Kind = 'insert'; Path = @('routing', $NewSpelling); Old = ''; New = $NewSpellingTarget; Label = "routing.$NewSpelling" })
        $touched.Add("routing.$NewSpelling")
    }
    if (-not $changed) { return @{ Status = 'no-diff'; Backup = ''; Reason = ''; Touched = @($touched); Registered = ''; Left = @($left) } }

    # --- place the edits on the text ------------------------------------------
    $pieces = New-Object System.Collections.Generic.List[object]   # @{ At; End (-1 = pure insertion); Text }
    $newText = $null
    try {
        foreach ($e in $edits) {
            if ($e.Kind -eq 'insert') {
                # Appended as the LAST member of the routing object, on the
                # layout of the member before it (same indent, same ':').
                $obj = Find-JsonSpan -Layout $layout -Want @('routing')
                if ($null -eq $obj -or -not $obj.Contains('Open')) { throw 'no routing object in the text' }
                $keyLiteral = ConvertTo-JsonStringLiteral -Value $NewSpelling
                $valueLiteral = ConvertTo-JsonStringLiteral -Value $NewSpellingTarget
                if ($obj.Members -gt 0) {
                    $lead = $raw.Substring($obj.LastSepAfter, $obj.LastKeyStart - $obj.LastSepAfter)
                    $sep = $raw.Substring($obj.LastKeyEnd, $obj.LastValueStart - $obj.LastKeyEnd)
                    $pieces.Add(@{ At = $obj.LastValueEnd; End = -1; Text = (',' + $lead + $keyLiteral + $sep + $valueLiteral) })
                } else {
                    $pieces.Add(@{ At = ($obj.Open + 1); End = -1; Text = ($keyLiteral + ': ' + $valueLiteral) })
                }
                continue
            }
            $span = Find-JsonSpan -Layout $layout -Want $e.Path
            # No 'replace-whole' kind any more (#1533 B2): a whole value is
            # never replaced by a single target — that is how a key's other
            # targets got dropped. Every edit is one array ELEMENT or one
            # scalar, checked against the old bytes.
            if ($null -eq $span -or -not $span.Contains('Start')) { throw "no string value at $($e.Label)" }
            if ($span.Value -cne $e.Old) { throw "the value at $($e.Label) is no longer the one the decision saw" }
            $pieces.Add(@{ At = $span.Start; End = $span.End; Text = (ConvertTo-JsonStringLiteral -Value $e.New) })
        }
        # From the end of the file backwards: the offsets before an edit stay valid.
        $ordered = @($pieces | Sort-Object -Property @{ Expression = { $_.At } }, @{ Expression = { $_.End } } -Descending)
        $text = $raw
        foreach ($p in $ordered) {
            if ($p.End -lt 0) { $text = $text.Substring(0, $p.At) + $p.Text + $text.Substring($p.At) }
            else { $text = $text.Substring(0, $p.At) + $p.Text + $text.Substring($p.End) }
        }
        $newText = $text
    } catch { return (& $refused "the text edit could not be placed: $($_.Exception.Message)") }

    # --- check 1: the edited text IS the intended document, and nothing else ---
    try { $parsed = $newText | ConvertFrom-Json } catch { return (& $refused 'the edited text does not parse — nothing written') }
    $canonText = Get-CanonicalJson -Object $parsed
    $canonExpected = Get-CanonicalJson -Object $expected
    if ($null -eq $canonText -or $null -eq $canonExpected -or $canonText -cne $canonExpected) {
        return (& $refused 'round-trip check failed before the write: a non-targeted value would differ — nothing written')
    }

    # --- backup, write, check 2: what is on disk is what was meant ------------
    # Two families can be repinned in ONE tick, within the same second: a
    # name stamped to the second was overwritten by the second family's
    # backup and the PRE-RUN file was lost (measured in the sandbox run —
    # the common case on the first run after arming, when several families
    # are behind at once). Milliseconds, then a suffix while the name is
    # taken; an existing backup is never overwritten (no -Force).
    $backupBase = "$ConfigPath.bak-$(Get-Date -Format 'yyyyMMdd-HHmmss-fff')"
    $backup = $backupBase
    $taken = 0
    while (Test-Path -LiteralPath $backup) { $taken++; $backup = "$backupBase-$taken" }
    try { Copy-Item -LiteralPath $ConfigPath -Destination $backup } catch { return (& $refused 'backup could not be written — nothing written') }
    # #1533 NB: the write is ATOMIC. A truncating WriteAllText on the LIVE
    # file leaves a partial JSON if the write dies mid-way (config.json is
    # bind-mounted into the hub: a partial file is a dead hub until the
    # backup is restored). Written beside, then swapped in on the same volume.
    $tmp = "$ConfigPath.tmp-$PID-" + [guid]::NewGuid().ToString('N').Substring(0, 8)
    try {
        [System.IO.File]::WriteAllText($tmp, $newText, (New-Object System.Text.UTF8Encoding($hasBom)))
        # [NullString]::Value, not $null: PowerShell binds $null to '' for a
        # [string] parameter and File.Replace then throws "the path is empty"
        # (measured on both interpreters). We keep our own backup, so no
        # destination-backup file is asked for.
        [System.IO.File]::Replace($tmp, $ConfigPath, [System.Management.Automation.Language.NullString]::Value)
    } catch {
        try { if (Test-Path -LiteralPath $tmp) { Remove-Item -LiteralPath $tmp -Force } } catch {}
        $restored = $false
        try { Copy-Item -LiteralPath $backup -Destination $ConfigPath -Force; $restored = $true } catch {}
        if ($restored) { return (& $refused "atomic write failed ($($_.Exception.GetType().Name)) — the live file was restored from the backup") }
        return (& $refused "atomic write failed ($($_.Exception.GetType().Name)) AND the restore failed — the backup $backup is the only intact copy")
    }
    $back = ''
    try { $back = [System.IO.File]::ReadAllText($ConfigPath) } catch { $back = '' }
    if ($back -cne $newText) {
        # #1533 NB: never claim a restore that did not happen.
        $restored = $false
        try { Copy-Item -LiteralPath $backup -Destination $ConfigPath -Force; $restored = $true } catch {}
        if ($restored) { return (& $refused 'the written file did not read back identical — restored from the backup') }
        return (& $refused "the written file did not read back identical AND the restore failed — the backup $backup is the only intact copy")
    }
    return @{ Status = 'applied'; Backup = $backup; Reason = ''; Touched = @($touched); Registered = $registered; Left = @($left) }
}

# --- Events & state ---------------------------------------------------------

function Write-VersionEvent {
    # NDJSON append, no BOM (5.1 Add-Content -Encoding UTF8 writes one).
    # Consumed by the worker cycle, which relays pending events to the
    # workspace dashboard — a scheduled task cannot call the MCP itself.
    # `provider` (#665 r1) is part of the fact's identity for the per-provider
    # report-only kinds: the same transition on two providers is TWO facts.
    # Family-grouped sites (Codex major-ask) leave it ''.
    #
    # Kinds written since #1513: minor-applied (a repin was written),
    # major-available and still-behind (facts that stay true until someone
    # acts — re-emitted at most once a day each, see Test-VersionEventEmitted
    # -SinceUtc) and summary (one per tick). `major-ask` and `probe-fail` are
    # no longer written; they stay accepted so the lines already in the log
    # remain readable facts.
    param(
        [Parameter(Mandatory = $true)][string]$EventsPath,
        [Parameter(Mandatory = $true)][ValidateSet('minor-applied', 'major-ask', 'major-available', 'still-behind', 'role-alias-ask', 'probe-fail', 'error', 'info', 'summary')][string]$Kind,
        [Parameter(Mandatory = $true)][AllowEmptyString()][string]$Family,
        [string]$From = '',
        [string]$To = '',
        [string]$Provider = '',
        [string]$Detail = ''
    )
    $evt = @{
        ts      = (Get-Date).ToUniversalTime().ToString('o')
        kind    = $Kind
        family  = $Family
        from    = $From
        to      = $To
        provider = $Provider
        detail  = $Detail
    } | ConvertTo-Json -Compress
    [System.IO.File]::AppendAllText($EventsPath, $evt + "`n", (New-Object System.Text.UTF8Encoding($false)))
}

function Test-VersionEventEmitted {
    # Dedup for the 6h cadence, the Test-RoleAliasAskEmitted model generalized:
    # an event already in the log with the same (kind, family, from, to,
    # provider) is the SAME FACT re-observed — report-only decisions never
    # change the state they describe, so re-emitting them every run floods the
    # relay channel forever. The run LOG still prints every observation; only
    # the EVENT is suppressed. The identifying tuple is the transition
    # (from -> to) PLUS the provider it was observed on: two providers carrying
    # the same transition are two facts, and #665 r1 measured the provider-less
    # key swallowing the second one on its very FIRST run. Family-grouped sites
    # (Codex major-ask) dedup at the family level with provider ''.
    # Legacy lines written before the field existed read as provider '' via the
    # guarded property access — a missing property must not throw under
    # Set-StrictMode, and a legacy fact stays a fact.
    #
    # -SinceUtc (#1513): an UNRESOLVED fact is re-reported at a bounded
    # cadence, not once forever. With a cutoff, only a matching event written
    # at or after it counts — the runner passes "24 h ago" for the facts that
    # stay true until someone acts (a major, an entry still behind). A line
    # whose ts cannot be read is an old fact: it never counts as fresh.
    param(
        [Parameter(Mandatory = $true)][string]$EventsPath,
        [Parameter(Mandatory = $true)][string]$Kind,
        [Parameter(Mandatory = $true)][string]$Family,
        [string]$From = '',
        [string]$To = '',
        [string]$Provider = '',
        $SinceUtc = $null
    )
    $since = $null
    if ($null -ne $SinceUtc) {
        try { $since = [datetimeoffset]$SinceUtc } catch { $since = $null }
    }
    if (-not (Test-Path -LiteralPath $EventsPath)) { return $false }
    foreach ($line in @([System.IO.File]::ReadAllLines($EventsPath))) {
        $t = $line.Trim()
        if (-not $t) { continue }
        try { $evt = $t | ConvertFrom-Json } catch { continue }
        if ($null -eq $evt) { continue }
        $evtProvider = ''
        $prop = $evt.PSObject.Properties['provider']
        if ($null -ne $prop) { $evtProvider = "$($prop.Value)" }
        if ("$($evt.kind)" -eq $Kind -and "$($evt.family)" -eq $Family -and "$($evt.from)" -eq $From -and "$($evt.to)" -eq $To -and $evtProvider -eq $Provider) {
            if ($null -ne $since) {
                $tsProp = $evt.PSObject.Properties['ts']
                if ($null -eq $tsProp) { continue }
                $written = [datetimeoffset]::MinValue
                try { $written = [datetimeoffset]::Parse([string]$tsProp.Value, [System.Globalization.CultureInfo]::InvariantCulture) } catch { continue }
                if ($written -lt $since) { continue }
            }
            return $true
        }
    }
    return $false
}

function Invoke-DrainDetachedRestart {
    <#
        .SYNOPSIS
        Launch the drained restart through claudish-drain.ps1's OWN -Detach
        path (#352) and report the OUTCOME, never just the attempt.

        .DESCRIPTION
        The previous inline launch was a raw `Start-Process -ArgumentList`
        with an unquoted -Reason VALUE: Start-Process joins the array with
        spaces and does not quote (the same class claudish-engine's
        Invoke-DockerBounded documents), so the child received `-Reason
        model-version-watch minor repin (old id retired)`, every word after
        the first bound positionally, `(old` failed to convert for the
        drain's [int]$MaxWaitSec, and the child died at parameter binding
        with stderr uncaptured — the log said "launching" while no restart
        ever ran (#352, same silent-death shape as #312).

        This function runs the drain's OWN -Detach parent SYNCHRONOUSLY: that
        path quotes every forwarded argument itself, captures the child's
        stdout+stderr, and returns on the child's proof of life, handing us a
        countable exit code to branch on:
          0 = child alive (its START line was seen) — restart in flight;
          3 = launch failed — no drain is running, relaunching is safe;
          4 = mute child — do NOT relaunch, a second drain would race the
              first.
        The -Detach parent itself exits within its startup window (default
        45 s); the hidden drain child keeps running independently, so the
        synchronous wait here is bounded and cheap. $Log receives one line
        per message (the watch's $logTs contract); $WriteEvent receives
        (kind, family, detail) and is expected to call Write-VersionEvent.
        Both callbacks run in the CALLER's scope (scriptblocks bind to where
        they were defined), so $eventsPath and friends stay visible.

        -ClaudishHome and -LogPath are MANDATORY and forwarded verbatim
        (CR #377): left to its own defaults the drain resolves everything
        from $env:USERPROFILE\.claudish — under an account other than the
        watch's that is a DIFFERENT home, and four things silently follow it
        there: the probe URL (base-url.txt), the drain-freeze consent file,
        drain.log (whose START line the -Detach handshake reads) and the
        drain-detach capture files. The outcome would then be written where
        nobody looks for it — the same "exists but invisible" class as #352
        itself. ops-scripts.md's rule for -Detach applies here too: pass
        both, always.
    #>
    param(
        [Parameter(Mandatory = $true)][string]$DrainScript,
        [Parameter(Mandatory = $true)][string]$Reason,
        [Parameter(Mandatory = $true)][string]$ClaudishHome,
        [Parameter(Mandatory = $true)][string]$LogPath,
        [Parameter(Mandatory = $true)][scriptblock]$Log,
        [Parameter(Mandatory = $true)][scriptblock]$WriteEvent
    )
    & $Log ("launching detached drained restart via -Detach: " + $Reason)
    $out = @(& powershell -NoProfile -ExecutionPolicy Bypass -File $DrainScript -Detach -Reason $Reason -ClaudishHome $ClaudishHome -LogPath $LogPath 2>&1)
    $rc = $LASTEXITCODE
    foreach ($line in $out) { & $Log ("  [drain-detach] " + $line) }
    switch ($rc) {
        0 {
            & $Log "drain -Detach: child alive (START line seen) — restart in flight"
            & $WriteEvent 'info' 'reload' ("drain -Detach launched (exit 0) — poll '" + $LogPath + "' for the first OUTCOME after this run's START; reason: " + $Reason)
        }
        3 {
            & $Log "drain -Detach: launch FAILED (exit 3 — child died at launch/binding, or start failed) — relaunching is safe"
            & $WriteEvent 'error' 'reload' ("drain -Detach FAILED (exit 3 — child died at launch or binding) — routing repinned, hub still on the old id; relaunch safe; reason: " + $Reason)
        }
        4 {
            & $Log "drain -Detach: child MUTE within the startup window (exit 4) — do NOT relaunch"
            & $WriteEvent 'error' 'reload' ("drain -Detach mute (exit 4 — no START line, child may still run) — do NOT relaunch, a second drain would race the first; reason: " + $Reason)
        }
        default {
            & $Log ("drain -Detach: unexpected exit code " + $rc)
            & $WriteEvent 'error' 'reload' ("drain -Detach unexpected exit code " + $rc + "; reason: " + $Reason)
        }
    }
    return $rc
}

function Test-ClaudishOptIn {
    # Consent gate, shared semantics with wedge-watch: the file must exist and
    # contain 'enabled'. Anything else — missing, empty, wrong word — means
    # "do nothing". A guard that arms on accidental content is not a guard.
    param([Parameter(Mandatory = $true)][string]$ClaudishHome, [Parameter(Mandatory = $true)][string]$Token)
    $p = Join-Path $ClaudishHome 'model-version-watch.enabled'
    if (-not (Test-Path -LiteralPath $p)) { return $false }
    $content = ''
    try { $content = ([System.IO.File]::ReadAllText($p)).Trim() } catch { return $false }
    return ($content -eq $Token)
}

# --- Probe verdicts (pure) --------------------------------------------------
# Extracted from the runner's glue (review #307 B3): both guards decide
# something expensive — one gates an automatic edit of the hub's shared config,
# the other decides whether the hub gets a restart (a stream killer). A guard
# that lives only in a runner the suite does not load can be deleted silently.

function Test-ProbeAccepted {
    # Acceptance for a NEW id before any edit. A 200 alone is NOT acceptance
    # (review #307 D5): this wire answers 200 with an in-stream error body
    # (#65 class), so the accumulated body must carry a terminal
    # 'response.completed' event.
    param(
        [Parameter(Mandatory = $true)][int]$StatusCode,
        [AllowEmptyString()][string]$Content = ''
    )
    if ($StatusCode -ne 200) { return $false }
    if ($Content -notmatch 'response\.completed') { return $false }
    return $true
}

function ConvertTo-ProbeText {
    # An Invoke-WebRequest .Content as TEXT. Both 5.1 and pwsh 7 hand back a
    # byte[] when the response carries NO Content-Type header - which is what
    # the Codex endpoint answers (header names read 2026-12-12: none of them is
    # Content-Type) - and a [string] cast of a byte[] is the space-separated
    # decimal list of the bytes, which never matches 'response.completed'.
    # Measured 2026-12-12 on po-2025 against the real endpoint (gpt-6.3-astra,
    # both interpreters: Byte[], cast False, UTF-8 decode True) and pinned on a
    # local server: the same SSE body WITH text/event-stream comes back as a
    # String, WITHOUT a Content-Type as a Byte[], under both interpreters.
    # The helper does not depend on the trigger: any byte[] is decoded. Until
    # it existed no Codex minor could ever pass acceptance.
    param($Content)
    if ($null -eq $Content) { return '' }
    if ($Content -is [byte[]]) { return [System.Text.Encoding]::UTF8.GetString($Content) }
    return [string]$Content
}

function Test-ModelRetired {
    # Did an OLD id really disappear upstream? (review #307 non-blocking: a
    # restart is a stream killer, so only a 4xx that NAMES the model — or says
    # it is unknown/not-found/retired — counts as retired. A 429, a 5xx or a
    # timeout is 'status unknown' and must NOT trigger a restart.)
    param(
        [Parameter(Mandatory = $true)][int]$StatusCode,
        [Parameter(Mandatory = $true)][string]$ModelId,
        [AllowEmptyString()][string]$Content = ''
    )
    if ($StatusCode -lt 400 -or $StatusCode -ge 500) { return $false }
    # Auth (401/403), timeout (408) and rate-limit (429) are transient or
    # credential states, not model retirement — the model's status is UNKNOWN
    # and a restart must not be triggered even when the body names the model.
    if (@(401, 403, 408, 429) -contains $StatusCode) { return $false }
    if ($Content -match [regex]::Escape($ModelId)) { return $true }
    if ($Content -match '(?i)(unknown\s+model|model[^\n]{0,40}not\s+found|does\s+not\s+exist|invalid\s+model|unsupported\s+model|retired)') { return $true }
    return $false
}

function Get-ReloadMode {
    # 'restart-now' only when at least one old id is CONFIRMED retired, else
    # 'deferred' — the daily drained restart reloads the edited config (review
    # #307 B3/D4). The caller passes only ids it has classified retired.
    param([AllowEmptyCollection()][string[]]$DeadOldIds = @())
    if (@($DeadOldIds).Count -gt 0) { return 'restart-now' }
    return 'deferred'
}

# --- Routing coverage (#635 AC 1) -------------------------------------------

function Get-RoutingCoverage {
    # How much of the live routing surface this watch can actually see.
    # Pure: it parses the routing object and nothing else.
    #
    # Units are counted SEPARATELY and deliberately (#635): the hub's routing
    # is 25 KEYS but 29 TARGETS (4 keys carry several targets), so a fraction
    # quoted without its unit reads as a different claim — '21/25 routes' and
    # '25/29 targets' are both true and are not the same number. Coverage is
    # reported on TARGETS (the thing a watch can repin) with the entry count
    # carried alongside, never instead.
    #
    # A target with no '@' lands in '(unprefixed)' — a bare model id (no
    # backend to bind to) and a provider-only value ('gc') are NOT told apart
    # on purpose: the watcher can bind neither, and guessing which is which is
    # how an instrument starts inventing. A malformed '@model' is counted in
    # Targets but assigned no prefix.
    param(
        $Routing,
        [string[]]$WatchedProviders = @('cx@', 'codex@')
    )
    $entries = 0
    $targets = 0
    $byPrefix = @{}
    if ($null -ne $Routing) {
        foreach ($prop in $Routing.PSObject.Properties) {
            $entries++
            foreach ($target in @($prop.Value)) {
                $targets++
                $s = [string]$target
                $at = $s.IndexOf('@')
                if ($s.Length -eq 0 -or $at -eq 0) { continue }
                $prefix = '(unprefixed)'
                if ($at -gt 0) { $prefix = $s.Substring(0, $at + 1) }
                if (-not $byPrefix.ContainsKey($prefix)) {
                    $byPrefix[$prefix] = @{
                        Prefix  = $prefix
                        Routes  = 0
                        Watched = ($WatchedProviders -contains $prefix)
                    }
                }
                $byPrefix[$prefix].Routes++
            }
        }
    }
    $watchedRoutes = 0
    $watchedPrefixes = 0
    foreach ($k in @($byPrefix.Keys)) {
        if ($byPrefix[$k].Watched) {
            $watchedRoutes += $byPrefix[$k].Routes
            $watchedPrefixes++
        }
    }
    return @{
        Entries         = $entries
        Targets         = $targets
        ByPrefix        = @($byPrefix.Values | Sort-Object -Property @{ Expression = { $_.Routes }; Descending = $true }, @{ Expression = { $_.Prefix } })
        WatchedPrefixes = $watchedPrefixes
        WatchedRoutes   = $watchedRoutes
        InvisibleRoutes = ($targets - $watchedRoutes)
    }
}

function Format-RoutingCoverageLine {
    # The run-log line (#635 AC 1 — 'a run prints its coverage'). Pinned by a
    # test because the contract is on the TEXT: the numbers must name their
    # unit, and the invisible prefixes must carry their own counts, otherwise
    # the next reader re-derives a fraction from the wrong denominator.
    param([Parameter(Mandatory = $true)]$Coverage)
    $all = @($Coverage.ByPrefix)
    $invisible = @($all | Where-Object { -not $_.Watched } | ForEach-Object { "$($_.Prefix) $($_.Routes)" })
    $tail = 'none'
    if ($invisible.Count -gt 0) { $tail = ($invisible -join ', ') }
    return ("[coverage] version watch sees {0}/{1} providers, {2}/{3} routing targets ({4} entries) — invisible: {5}" -f `
            $Coverage.WatchedPrefixes, $all.Count, $Coverage.WatchedRoutes, $Coverage.Targets, `
            $Coverage.Entries, $tail)
}

# --- Cascade visibility (#635 AC 3) ------------------------------------------
#
# The watch read `routing` only, so every armed cascade was invisible — and
# both manual re-pins of that week happened inside that blind spot (`kc@k3` ->
# `kc@k3.1-pro` in the sonnet cascade, 24/10; the Aliyun lane, 20/10). Cascades
# stay OPERATOR acts (they live in the env; changing one needs a recreate) —
# this layer only makes them visible, by NAMES.
#
# Names only is a hard rule, not a style: a step that does not parse as
# `provider@model` / `role:<r>` is counted at its POSITION and its text is
# never echoed. An unparseable cascade value is whatever an operator pasted —
# and this log travels to a public repo.

function Read-EnvFileValues {
    # The ONE reader for an env file. Callers ask for KEYS by name and never
    # enumerate the file into a log: on the hub it also carries
    # CLAUDISH_PROXY_KEY. Returns a hashtable of the requested names that are
    # PRESENT (an absent key is absent from the result, not ''). A file that
    # exists but cannot be read (lock, ACL) returns $null: "unreadable" and
    # "absent" are different claims, and an empty hashtable would let a caller
    # print "none declared" on a blind eye.
    #
    # Handles both `KEY=value` and `export KEY=value`, and strips ONE layer of
    # matching single or double quotes — the same rules the inline ROLE_MODELS
    # reader used before this function existed (a value like `>>>` keeps its
    # own '=' signs: only the FIRST '=' splits).
    param(
        [Parameter(Mandatory = $true)][string]$EnvFile,
        [Parameter(Mandatory = $true)][string[]]$Names
    )
    $out = @{}
    if (-not (Test-Path -LiteralPath $EnvFile)) { return $out }
    $wanted = @{}
    foreach ($n in $Names) { $wanted[$n] = $true }
    try { $lines = [System.IO.File]::ReadAllLines($EnvFile) } catch { return $null }
    foreach ($line in $lines) {
        $t = $line.Trim()
        if ($t -like 'export *') { $t = $t.Substring(7).Trim() }
        $eq = $t.IndexOf('=')
        if ($eq -le 0) { continue }
        $key = $t.Substring(0, $eq).Trim()
        if (-not $wanted.ContainsKey($key)) { continue }
        if ($out.ContainsKey($key)) { continue }   # first declaration wins
        $val = $t.Substring($eq + 1).Trim()
        if ($val.Length -ge 2 -and $val[0] -eq $val[$val.Length - 1] -and ($val[0] -eq '"' -or $val[0] -eq "'")) {
            $val = $val.Substring(1, $val.Length - 2)
        }
        $out[$key] = $val
    }
    return $out
}

function ConvertFrom-FailoverCascadeEnv {
    # Each declared role's cascade, as NAMES. The grammar is the proxy's own
    # (packages/cli/src/fork/failover.ts), mirrored here rather than guessed:
    #   value split on '>', trimmed, empties dropped; a trailing `!<class>` is
    #   stripped BEFORE the grammar parses (`!own` is kept for display, an
    #   unknown class is stripped and counted — the proxy's rule); then
    #   `role:<r>` (a delegation, #274) or `provider@model[:concurrency]`.
    #
    # A BARE step (no '@', not a role:) is legal on the proxy wire but is
    # indistinguishable from a pasted secret, so it is reported as
    # `bare-step #k` — its position, never its text. A `role:` form naming
    # something outside the four roles is `unknown-role #k` (the operator meant
    # a delegation — the most confusable mistake), anything else
    # `unnamed-step #k`.
    #
    # #1513: each `provider@model` step is also returned as DATA (`Models`):
    # its position, its provider prefix, its model id without the concurrency
    # limit, so Compare-CascadeStepsToListings can name the exact step to
    # change. A value that does not parse is still never echoed.
    param($Values)   # role -> raw cascade value (the caller read the env)
    $roles = @('fable', 'opus', 'sonnet', 'haiku')
    $out = @()
    foreach ($role in $roles) {
        $raw = ''
        if ($Values -is [System.Collections.IDictionary]) {
            if ($Values.Contains($role)) { $raw = [string]$Values[$role] }
        } elseif ($null -ne $Values) {
            $p = $Values.PSObject.Properties[$role]
            if ($null -ne $p) { $raw = [string]$p.Value }
        }
        if ([string]::IsNullOrWhiteSpace($raw)) { continue }

        $steps = @()
        $prefixes = @()
        $delegations = @()
        $unparsed = 0
        $models = @()
        $k = 0
        foreach ($piece in ($raw -split '>')) {
            $t = $piece.Trim()
            if (-not $t) { continue }
            $k++
            $class = ''
            $mClass = [regex]::Match($t, '^(.*?)!([A-Za-z0-9_-]+)$')
            if ($mClass.Success) {
                $t = $mClass.Groups[1].Value.Trim()
                if ($mClass.Groups[2].Value -eq 'own') { $class = '!own' }
            }
            if ($t -match '^role\s*:\s*(?<r>[A-Za-z]+)$') {
                $r = $Matches['r'].ToLower()
                if ($roles -contains $r) {
                    $steps += "role:$r"
                    $delegations += $r
                    continue
                }
                # A `role:` form naming something that is not one of the four
                # roles. Reported as its own shape: `bare-step` would hide that
                # the operator MEANT a delegation, the most confusable mistake.
                $steps += ("unknown-role #{0}" -f $k)
                $unparsed++
                continue
            }
            if ($t -match '^(?<p>[A-Za-z0-9._-]+)@(?<m>[A-Za-z0-9._:/-]+)$') {
                $p = $Matches['p'] + '@'
                $model = $Matches['m']
                $steps += ("{0}{1}{2}" -f $p, $model, $class)
                $prefixes += $p
                # A trailing `:<n>` is the concurrency limit, not part of the
                # id; the class (`!own`) is kept, so a suggested step is the
                # exact one to write.
                $bare = $model
                $concurrency = ''
                if ($model -match '^(?<m>.+):(?<n>[0-9]+)$') {
                    $bare = $Matches['m']
                    $concurrency = ':' + $Matches['n']
                }
                $models += , @{ Index = $k; Prefix = $p; Model = $bare; Concurrency = $concurrency; Class = $class }
                continue
            }
            if ($t -match '^[A-Za-z0-9._:/-]+$') {
                $steps += ("bare-step #{0}" -f $k)
                $unparsed++
                continue
            }
            $steps += ("unnamed-step #{0}" -f $k)
            $unparsed++
        }
        $out += @{
            Role        = $role
            Steps       = @($steps)
            Prefixes    = @($prefixes | Select-Object -Unique)
            Delegations = @($delegations | Select-Object -Unique)
            Unparsed    = $unparsed
            Models      = @($models)
        }
    }
    return $out
}

function Format-CascadeCoverageLine {
    # One line, NAMES only: which role diverts through which prefixes/models,
    # and which arms are live. The raw env values are never printed — the
    # arms are re-rendered from their `role@machine` pieces, and anything that
    # does not match that shape is counted (`unnamed-arm #k`).
    param(
        $Cascades,
        [string]$ArmedEnv = '',
        [string]$AutoEnv = ''
    )
    $list = @($Cascades)
    if ($list.Count -eq 0) {
        return '[coverage] cascades (env file): none declared in the env file — no role has a failover step to divert to'
    }
    $stepCount = 0
    foreach ($c in $list) { $stepCount += @($c.Steps).Count }
    $prefixes = @($list | ForEach-Object { $_.Prefixes } | Where-Object { $_ } | Select-Object -Unique | Sort-Object)
    $parts = foreach ($c in $list) { "{0}: {1}" -f $c.Role, ((@($c.Steps)) -join ' > ') }
    # "(env file)" is load-bearing: the line reads the FILE, not the running
    # container — after an edit without a recreate it shows the next state.
    $rendered = "[coverage] cascades (env file): {0} roles, {1} steps, prefixes {2} — {3}" -f `
        $list.Count, $stepCount, ($(if ($prefixes.Count -gt 0) { $prefixes -join ',' } else { 'none' })), ($parts -join ' | ')

    $arms = @()
    $k = 0
    # Mirrors the proxy's CLAUDE_FAILOVER_ACTIVE parse exactly
    # (fork/failover.ts): lower-cased whole, `none` arms nothing, split on
    # [,\s]+, and a piece the proxy would DISCARD (unknown role, empty or
    # malformed machine) is reported by position and never echoed.
    $activeRaw = ([string]$ArmedEnv).Trim().ToLowerInvariant()
    if ($activeRaw -and $activeRaw -ne 'none') {
        foreach ($piece in ($activeRaw -split '[,\s]+')) {
            if (-not $piece) { continue }
            $k++
            $at = $piece.IndexOf('@')
            $role = if ($at -ge 0) { $piece.Substring(0, $at) } else { $piece }
            $machine = if ($at -ge 0) { $piece.Substring($at + 1) } else { $null }
            $flaw = if ($role -notin @('opus', 'sonnet', 'haiku', 'fable')) { 'unknown role' }
            elseif ($machine -eq '') { 'empty machine' }
            elseif ($null -ne $machine -and $machine.Contains('@')) { 'malformed machine' }
            else { $null }
            if ($flaw) {
                # The proxy logs and ignores this piece; so does the line, by
                # position — a role word is not secret-shaped, but a discarded
                # piece may be anything, so it is never echoed.
                $arms += ("ignored-arm #{0}" -f $k)
                continue
            }
            if ($null -ne $machine) { $arms += ("{0}@{1}" -f $role, $machine) }
            else { $arms += ("{0} (all machines)" -f $role) }
        }
    }
    if ($arms.Count -gt 0) { $rendered += ' — armed: ' + ($arms -join ',') } else { $rendered += ' — armed: none' }
    if (-not [string]::IsNullOrWhiteSpace($AutoEnv)) {
        # Same regex the proxy uses for CLAUDE_FAILOVER_AUTO (failover.ts): only
        # 1/true/yes/on (any case) is on — `AUTO=true` must not read "off".
        if ($AutoEnv.Trim() -match '^(1|true|yes|on)$') { $rendered += ' (auto=on)' } else { $rendered += ' (auto=off)' }
    }
    return $rendered
}

function Compare-CascadeStepsToListings {
    # Which cascade env steps pin an id that the provider they call lists a
    # newer version of. REPORT-ONLY by construction: this function returns
    # rows and edits nothing — a cascade step lives in the container's env and
    # needs a drained recreate, an operator act (#1513 AC 4). Each row names
    # the EXACT step to write instead.
    #   @{ Role; Index; Step (as declared, class included); Suggested;
    #      Family; CurrentId; LatestId; Provider; Action = 'minor' | 'major' }
    # A step is judged only against the listing of ITS OWN provider, and only
    # when that provider was probed: an unprobed one is a blind spot — named
    # as such in the summary, never read as "up to date".
    param($Cascades, $Outcomes)
    $rows = @()
    $listings = @{}
    foreach ($o in @($Outcomes)) {
        if ($null -ne $o -and $o.Status -eq 'probed') { $listings[$o.Prefix] = @($o.Ids) }
    }
    foreach ($c in @($Cascades)) {
        if ($null -eq $c -or -not ($c -is [System.Collections.IDictionary]) -or -not $c.Contains('Models')) { continue }
        foreach ($m in @($c.Models)) {
            if (-not $listings.ContainsKey($m.Prefix)) { continue }
            $v = ConvertTo-ModelVersion -Id $m.Model
            if ($null -eq $v) { continue }
            $latest = Get-LatestFamilyVersion -Family $v.Family -AvailableIds $listings[$m.Prefix]
            if ($null -eq $latest) { continue }
            $action = 'current'
            if ($latest.Major -gt $v.Major) { $action = 'major' }
            elseif ($latest.Major -eq $v.Major -and $latest.Minor -gt $v.Minor) { $action = 'minor' }
            if ($action -eq 'current') { continue }
            $rows += @{
                Role      = $c.Role
                Index     = $m.Index
                Action    = $action
                Family    = $v.Family
                Step      = $m.Prefix + $m.Model + $m.Concurrency + $m.Class
                Suggested = $m.Prefix + $latest.Id + $m.Concurrency + $m.Class
                CurrentId = $m.Model
                LatestId  = $latest.Id
                Provider  = $m.Prefix
            }
        }
    }
    return $rows
}

# --- Provider probe layer (#635 AC 2) ---------------------------------------
#
# The Codex OAuth path above can only enumerate chatgpt.com. Every other family
# lives behind a provider whose `/models` surface has to be probed with that
# provider's OWN credential — and an id listed by backend A must never enter
# routing under backend B.
#
# Three rules are structural here, not conventions:
#   1. A probe outcome is 'probed' or 'not probed'. There is no third value and
#      no 'current': a 401, a timeout and a missing credential all mean "we did
#      not see this catalogue", which must never read as "this catalogue is
#      up to date" (issue #635, AC 2).
#   2. Targets come from what the CONFIG declares (custom endpoints carry their
#      own url + key reference). A prefix with no declared surface is reported
#      as such — this module never invents a base URL for a builtin provider.
#   3. Decisions are computed per provider, over that provider's OWN ids
#      (`Compare-ProbedProviderToFamilies`). `Compare-RoutingToFamilies` already
#      gates on the target prefix, so a decision can only exist when the routing
#      target and the listing backend are the same one.

function Get-ModelsUrl {
    # `<base>/v1` + `/chat/completions` (simple) or a bare base + the full
    # `/v1/chat/completions` path (complex) — same rule the proxy uses in
    # providers/context-limit-derivation.ts, so the watch and the proxy cannot
    # disagree about where a catalogue lives.
    param([string]$BaseUrl, [string]$ApiPath)
    if ([string]::IsNullOrWhiteSpace($BaseUrl)) { return '' }
    $base = $BaseUrl.TrimEnd('/')
    $path = '/chat/completions'
    if (-not [string]::IsNullOrWhiteSpace($ApiPath)) { $path = $ApiPath.TrimEnd('/') }
    foreach ($suffix in @('/chat/completions', '/messages')) {
        if ($path.EndsWith($suffix)) { return $base + $path.Substring(0, $path.Length - $suffix.Length) + '/models' }
    }
    return $base + '/v1/models'
}

function Get-BuiltinProbeSurfaces {
    # #892 — the builtin providers' probe surface, read from the ONE authored
    # table the CLI also imports (packages/cli/src/providers/builtin-probe-
    # surfaces.json). Before this, a builtin prefix reached the probe as
    # 'no probe surface declared in config' and was never probed at all, so
    # gc@/ds@/mmc@ freshness rode entirely on the disk cache.
    #
    # Never throws. A missing file (no repo checkout on this seat) or an
    # unparsable one returns an EMPTY table, and the caller then keeps today's
    # honest reason: a report must not become an incident because a path moved.
    param([string]$Path = '')
    $result = @{}
    if ([string]::IsNullOrWhiteSpace($Path)) {
        $Path = Join-Path $PSScriptRoot '..\..\packages\cli\src\providers\builtin-probe-surfaces.json'
    }
    try {
        if (-not (Test-Path -LiteralPath $Path)) { return $result }
        $raw = Get-Content -LiteralPath $Path -Raw -ErrorAction Stop
        $parsed = $raw | ConvertFrom-Json
        if ($null -eq $parsed) { return $result }
        if ($null -eq $parsed.PSObject.Properties['providers']) { return $result }
        foreach ($p in @($parsed.providers.PSObject.Properties)) {
            $v = $p.Value
            if ($null -eq $v) { continue }
            $baseUrl = ''
            if ($null -ne $v.PSObject.Properties['baseUrl']) { $baseUrl = [string]$v.baseUrl }
            if ([string]::IsNullOrWhiteSpace($baseUrl)) { continue }
            $apiPath = ''
            if ($null -ne $v.PSObject.Properties['apiPath']) { $apiPath = [string]$v.apiPath }
            $authScheme = ''
            if ($null -ne $v.PSObject.Properties['authScheme']) { $authScheme = [string]$v.authScheme }
            $keyEnv = ''
            if ($null -ne $v.PSObject.Properties['keyEnv']) { $keyEnv = [string]$v.keyEnv }
            $aliases = @()
            if ($null -ne $v.PSObject.Properties['keyEnvAliases']) {
                foreach ($a in @($v.keyEnvAliases)) {
                    $s = [string]$a
                    if (-not [string]::IsNullOrWhiteSpace($s)) { $aliases += $s }
                }
            }
            $result[[string]$p.Name] = @{
                BaseUrl       = $baseUrl
                ApiPath       = $apiPath
                AuthScheme    = $authScheme
                KeyEnv        = $keyEnv
                KeyEnvAliases = $aliases
            }
        }
    } catch {
        return @{}
    }
    return $result
}

function Get-ProviderProbeTargets {
    # Every provider prefix the routing actually uses, classified by whether
    # this seat can probe it and why not when it cannot. Pure: config in,
    # targets out — no network, no env read (credential NAME only here).
    param(
        $Routing,
        $CustomEndpoints,
        [string[]]$OAuthProviders = @('cx@', 'codex@'),
        # #635 AC 3: prefixes reached ONLY through an armed cascade
        # (`CLAUDISH_FAILOVER_*`). A cascade is how the fleet actually diverts
        # when a plan walls, so a provider that appears there and nowhere in
        # `routing` is exactly the one nobody watches (`kc@` was re-pinned by
        # hand for that reason, 24/10).
        [string[]]$CascadePrefixes = @(),
        # #892 — prefix name without '@' -> probe surface, as returned by
        # Get-BuiltinProbeSurfaces. Passed in (not read here) so the suite can
        # pin every shape without touching the repo; $null means "read it from
        # the authored table", an empty table means "none available".
        $BuiltinSurfaces = $null
    )
    $byPrefix = @{}
    $routingSet = @{}
    if ($null -ne $Routing) {
        foreach ($prop in $Routing.PSObject.Properties) {
            foreach ($target in @($prop.Value)) {
                $s = [string]$target
                $at = $s.IndexOf('@')
                if ($at -le 0) { continue }
                $prefix = $s.Substring(0, $at + 1)
                if (-not $byPrefix.ContainsKey($prefix)) { $byPrefix[$prefix] = $null }
                $routingSet[$prefix] = $true
            }
        }
    }
    $cascadeSet = @{}
    foreach ($p in @($CascadePrefixes)) {
        $q = [string]$p
        if ([string]::IsNullOrWhiteSpace($q)) { continue }
        if (-not $q.EndsWith('@')) { $q += '@' }
        $cascadeSet[$q] = $true
        if (-not $byPrefix.ContainsKey($q)) { $byPrefix[$q] = $null }
    }

    $targets = @()
    foreach ($prefix in @($byPrefix.Keys | Sort-Object)) {
        $name = $prefix.TrimEnd('@')
        $inRouting = $routingSet.ContainsKey($prefix)
        $inCascade = $cascadeSet.ContainsKey($prefix)
        $source = 'routing'
        if ($inCascade -and -not $inRouting) { $source = 'cascade' }
        elseif ($inCascade -and $inRouting) { $source = 'both' }
        if ($OAuthProviders -contains $prefix) {
            $targets += @{
                Prefix    = $prefix
                Probeable = $false
                Kind      = 'oauth'
                Url       = ''
                KeyName   = ''
                KeyInline = ''
                Source    = $source
                Reason    = 'listed by the Codex OAuth path, not by this probe'
            }
            continue
        }

        $entry = $null
        if ($null -ne $CustomEndpoints -and $CustomEndpoints.PSObject.Properties[$name]) {
            $entry = $CustomEndpoints.PSObject.Properties[$name].Value
        }
        if ($null -eq $entry) {
            # #892 — a builtin provider is now probed instead of reported as a
            # blind spot, but ONLY when the authored table names it. An unknown
            # prefix keeps the honest reason below.
            $table = $BuiltinSurfaces
            if ($null -eq $table) { $table = Get-BuiltinProbeSurfaces }
            $builtin = $null
            if ($null -ne $table -and $table.ContainsKey($name)) { $builtin = $table[$name] }
            if ($null -ne $builtin) {
                $keyNames = @()
                if (-not [string]::IsNullOrWhiteSpace([string]$builtin.KeyEnv)) { $keyNames += [string]$builtin.KeyEnv }
                foreach ($a in @($builtin.KeyEnvAliases)) {
                    $s = [string]$a
                    if (-not [string]::IsNullOrWhiteSpace($s) -and $keyNames -notcontains $s) { $keyNames += $s }
                }
                $firstKey = ''
                if ($keyNames.Count -gt 0) { $firstKey = $keyNames[0] }
                $targets += @{
                    Prefix       = $prefix
                    Probeable    = $true
                    Kind         = 'builtin'
                    Url          = (Get-ModelsUrl -BaseUrl $builtin.BaseUrl -ApiPath $builtin.ApiPath)
                    KeyName      = $firstKey
                    KeyNames     = $keyNames
                    KeyInline    = ''
                    AuthScheme   = $builtin.AuthScheme
                    ExtraHeaders = $null
                    Source       = $source
                    Reason       = ''
                    ChatUrl      = (Get-ChatProbeUrl -BaseUrl $builtin.BaseUrl -ApiPath $builtin.ApiPath)
                    Wire         = (Get-ProbeWire -ApiPath $builtin.ApiPath)
                }
                continue
            }
            $reason = 'no probe surface declared in config (builtin provider URL lives in the CLI, not here)'
            if ($source -eq 'cascade') { $reason += '; reached only from a CLAUDISH_FAILOVER_* cascade' }
            $targets += @{
                Prefix    = $prefix
                Probeable = $false
                Kind      = 'unknown'
                Url       = ''
                KeyName   = ''
                KeyInline = ''
                Source    = $source
                Reason    = $reason
            }
            continue
        }

        $baseUrl = ''
        $apiPath = ''
        if ($entry.PSObject.Properties['url']) { $baseUrl = [string]$entry.url }
        elseif ($entry.PSObject.Properties['baseUrl']) { $baseUrl = [string]$entry.baseUrl }
        if ($entry.PSObject.Properties['apiPath']) { $apiPath = [string]$entry.apiPath }

        # Wire detection mirrors the loader's: simple entries key on `format`,
        # complex on `transport`. The wire decides the auth-header DEFAULT —
        # an explicit authScheme always wins. This mirrors the
        # complex-anthropic and openai-bearer paths the live config uses, NOT
        # every transport shape: an OpenAI-transport endpoint is always served
        # Bearer regardless of authScheme (OpenAIProviderTransport.getHeaders
        # ignores the field), and simple endpoints are hard-coded bearer in
        # buildProviderDefinition — neither shape exists on the hub today; if
        # one appears, align the probe with the TRANSPORT, not the config.
        $wire = ''
        $isSimple = ($null -ne $entry.PSObject.Properties['format'])
        if ($entry.PSObject.Properties['format']) { $wire = [string]$entry.format }
        elseif ($entry.PSObject.Properties['transport']) { $wire = [string]$entry.transport }
        $authScheme = ''
        if ($entry.PSObject.Properties['authScheme']) { $authScheme = [string]$entry.authScheme }
        if ([string]::IsNullOrWhiteSpace($authScheme)) {
            if ($wire -eq 'anthropic') { $authScheme = 'x-api-key' } else { $authScheme = 'bearer' }
        }
        # Only complex endpoints may carry `headers` (extra request headers,
        # applied AFTER the auth header — the transports merge in that order).
        $extraHeaders = $null
        if ($null -ne $entry.PSObject.Properties['headers'] -and $null -ne $entry.headers) {
            $extraHeaders = $entry.headers
        }

        # `${VAR}` is a reference; anything else is the literal key. The literal
        # is carried for the probe and NEVER logged (see Format-ProviderProbeLine).
        $keyName = ''
        $keyInline = ''
        $apiKey = ''
        if ($entry.PSObject.Properties['apiKey']) { $apiKey = [string]$entry.apiKey }
        if ($apiKey -match '^\$\{([A-Za-z0-9_]+)\}$') { $keyName = $Matches[1] }
        elseif ($apiKey.Length -gt 0) { $keyInline = $apiKey }

        $targets += @{
            Prefix       = $prefix
            Probeable    = $true
            Kind         = 'custom'
            Url          = (Get-ModelsUrl -BaseUrl $baseUrl -ApiPath $apiPath)
            KeyName      = $keyName
            KeyInline    = $keyInline
            AuthScheme   = $authScheme
            ExtraHeaders = $extraHeaders
            Source       = $source
            Reason       = ''
            ChatUrl      = (Get-ChatProbeUrl -BaseUrl $baseUrl -ApiPath $apiPath -Simple:$isSimple)
            Wire         = (Get-ProbeWire -Transport $wire -ApiPath $apiPath)
        }
    }
    return $targets
}

function Get-ProbeHeaders {
    # Pure header build, mirroring the transports the proxy itself uses
    # (anthropic-compat.ts getHeaders): the auth header comes from
    # $AuthScheme — 'bearer' -> Authorization: Bearer, anything else ->
    # x-api-key — and $ExtraHeaders apply AFTER it (Object.assign order: an
    # extra header may legitimately override the auth header). Pure so the
    # suite can pin every shape without touching the wire.
    param(
        [string]$Key,
        [string]$AuthScheme = 'bearer',
        $ExtraHeaders = $null
    )
    $headers = @{ Accept = 'application/json' }
    if ($Key.Length -gt 0) {
        if ($AuthScheme -eq 'x-api-key') { $headers['x-api-key'] = $Key }
        else { $headers['Authorization'] = "Bearer $Key" }
    }
    if ($null -ne $ExtraHeaders) {
        foreach ($p in @($ExtraHeaders.PSObject.Properties)) {
            $headers[[string]$p.Name] = [string]$p.Value
        }
    }
    return $headers
}

function Invoke-ProbeHttpGet {
    # Default transport. Separated so the suite can inject a fake and stay off
    # the wire (production: 5.1, hence -UseBasicParsing). Header contract:
    # Get-ProbeHeaders (authScheme + extra headers, same as the proxy).
    param(
        [string]$Url,
        [string]$Key,
        [int]$TimeoutSec = 15,
        [string]$AuthScheme = 'bearer',
        $ExtraHeaders = $null
    )
    $headers = Get-ProbeHeaders -Key $Key -AuthScheme $AuthScheme -ExtraHeaders $ExtraHeaders
    $resp = Invoke-WebRequest -Uri $Url -Headers $headers -Method Get -TimeoutSec $TimeoutSec -UseBasicParsing
    return @{ Status = [int]$resp.StatusCode; Body = (ConvertTo-ProbeText -Content $resp.Content) }
}

function Get-ProbeIds {
    # Accepts the shapes actually served: `{data:[…]}`, `{models:[…]}` and a
    # bare array; each item may be a string or an object with id/slug.
    param($Body)
    $parsed = $null
    try { $parsed = $Body | ConvertFrom-Json } catch { return @() }
    $list = $parsed
    if ($parsed -is [pscustomobject] -and $parsed.PSObject.Properties['data']) { $list = $parsed.data }
    elseif ($parsed -is [pscustomobject] -and $parsed.PSObject.Properties['models']) { $list = $parsed.models }
    $ids = @()
    foreach ($item in @($list)) {
        if ($item -is [string]) { $ids += $item }
        elseif ($null -ne $item -and $item.PSObject.Properties['id']) { $ids += [string]$item.id }
        elseif ($null -ne $item -and $item.PSObject.Properties['slug']) { $ids += [string]$item.slug }
    }
    return @($ids | Where-Object { -not [string]::IsNullOrWhiteSpace($_) })
}

function Get-ApiKeyValue {
    # A credential by NAME, from whatever shape the config arrived in: a
    # hashtable (tests, callers that build one) or a PSCustomObject (what
    # ConvertFrom-Json actually hands the runner). Measured 24/10 on the live
    # config under PS 5.1: `$ApiKeys[$name]` on a PSObject fails with
    # "Cannot index an object of type PSObject" — the probe would have thrown on
    # the FIRST provider that carries a credential name, on the seat it ships to.
    param($ApiKeys, [string]$Name)
    if ($null -eq $ApiKeys -or [string]::IsNullOrEmpty($Name)) { return '' }
    if ($ApiKeys -is [System.Collections.IDictionary]) {
        if ($ApiKeys.Contains($Name)) { return [string]$ApiKeys[$Name] }
        return ''
    }
    $prop = $ApiKeys.PSObject.Properties[$Name]
    if ($null -ne $prop -and $null -ne $prop.Value) { return [string]$prop.Value }
    return ''
}

function Invoke-ProviderCatalogProbe {
    # One outcome per probeable target. Never throws: a probe failure is a
    # reported "not probed", never an incident and never an edit.
    #
    # $ApiKeys is config.apiKeys (name -> value); $EnvApiKeys is a lookup
    # scriptblock for names absent from that table (production: process env).
    param(
        $Targets,
        $ApiKeys,
        [scriptblock]$EnvLookup = $null,
        [scriptblock]$Fetcher = $null,
        [int]$TimeoutSec = 15
    )
    if ($null -eq $Fetcher) { $Fetcher = { param($u, $k, $t, $s, $h) Invoke-ProbeHttpGet -Url $u -Key $k -TimeoutSec $t -AuthScheme $s -ExtraHeaders $h } }
    $outcomes = @()
    foreach ($t in @($Targets)) {
        if (-not $t.Probeable) {
            $outcomes += @{ Prefix = $t.Prefix; Status = 'not probed'; Ids = @(); Reason = $t.Reason; Kind = $t.Kind }
            continue
        }

        $cred = Get-ProbeCredential -Target $t -ApiKeys $ApiKeys -EnvLookup $EnvLookup
        $key = $cred.Key
        if ([string]::IsNullOrEmpty($key) -and -not [string]::IsNullOrEmpty($cred.Missing)) {
            $outcomes += @{
                Prefix = $t.Prefix; Status = 'not probed'; Ids = @(); Kind = $t.Kind
                Reason = $cred.Missing
            }
            continue
        }

        try {
            # AuthScheme/ExtraHeaders are read shape-safely: a target built
            # before #661 (or by a fixture) lacks the keys, and under strict
            # mode a bare $t.AuthScheme throws on a missing key — the probe
            # would read "request failed" instead of authenticating.
            $scheme = ''
            $extras = $null
            if ($t -is [System.Collections.IDictionary]) {
                if ($t.Contains('AuthScheme')) { $scheme = [string]$t['AuthScheme'] }
                if ($t.Contains('ExtraHeaders')) { $extras = $t['ExtraHeaders'] }
            } else {
                $sp = $t.PSObject.Properties['AuthScheme']
                if ($null -ne $sp) { $scheme = [string]$sp.Value }
                $hp = $t.PSObject.Properties['ExtraHeaders']
                if ($null -ne $hp) { $extras = $hp.Value }
            }
            $r = & $Fetcher $t.Url $key $TimeoutSec $scheme $extras
            $status = 0
            if ($null -ne $r -and $null -ne $r.Status) { $status = [int]$r.Status }
            if ($status -eq 401 -or $status -eq 403) {
                $outcomes += @{
                    Prefix = $t.Prefix; Status = 'not probed'; Ids = @(); Kind = $t.Kind
                    Reason = "HTTP $status — credential refused (not probed, NOT current)"
                }
                continue
            }
            if ($status -lt 200 -or $status -ge 300) {
                $outcomes += @{ Prefix = $t.Prefix; Status = 'not probed'; Ids = @(); Kind = $t.Kind; Reason = "HTTP $status" }
                continue
            }
            $ids = @(Get-ProbeIds -Body $r.Body)
            if ($ids.Count -eq 0) {
                $outcomes += @{
                    Prefix = $t.Prefix; Status = 'not probed'; Ids = @(); Kind = $t.Kind
                    Reason = 'HTTP 200 but no model entries (shape drifted? — no-signal, not "current")'
                }
                continue
            }
            $outcomes += @{ Prefix = $t.Prefix; Status = 'probed'; Ids = $ids; Kind = $t.Kind; Reason = '' }
        } catch {
            # The transport may throw a plain RuntimeException (timeout, DNS) or
            # a WebException/HttpRequestException carrying a response. Probing
            # for the property instead of reading it is what keeps this block
            # from turning a network failure into a second, unrelated crash —
            # and it is the same code path under 5.1 and 7 (measured: the naive
            # `$_.Exception.Response.StatusCode` throws PropertyNotFound under
            # StrictMode for the plain shape).
            $msg = $_.Exception.Message
            $code = 0
            if ($null -ne $_.Exception) {
                $responseProp = $_.Exception.PSObject.Properties['Response']
                if ($null -ne $responseProp -and $null -ne $responseProp.Value) {
                    $resp = $responseProp.Value
                    if ($null -ne $resp.PSObject.Properties['StatusCode']) { $code = [int]$resp.StatusCode }
                }
            }
            if ($code -eq 401 -or $code -eq 403) { $msg = "HTTP $code — credential refused (not probed, NOT current)" }
            elseif ($code -gt 0) { $msg = "HTTP $code" }
            else {
                # No HTTP status: a transport failure. Normalise the two shapes
                # that carry meaning into a stable English token, because the
                # platform message is LOCALISED — measured 24/10 on this seat,
                # PS 5.1: `vllm-myia@ (Le délai de l'opération a expiré.)` in a
                # run log otherwise written in English. The corpus is grepped by
                # the fleet; a French line is invisible to an English filter.
                $timedOut = $false
                if ($_.Exception -is [System.TimeoutException]) { $timedOut = $true }
                else {
                    $statusProp = $_.Exception.PSObject.Properties['Status']
                    if ($null -ne $statusProp -and "$($statusProp.Value)" -eq 'Timeout') { $timedOut = $true }
                }
                if ($timedOut) { $msg = "timed out after ${TimeoutSec}s" }
                else { $msg = "request failed: $($_.Exception.Message)" }
            }
            $outcomes += @{ Prefix = $t.Prefix; Status = 'not probed'; Ids = @(); Kind = $t.Kind; Reason = $msg }
        }
    }
    return $outcomes
}

function Get-Field {
    # One named field of a hashtable or an object, or $null — the shape-safe
    # read under Set-StrictMode for values a fixture may legitimately lack.
    param($Object, [Parameter(Mandatory = $true)][string]$Name)
    if ($null -eq $Object) { return $null }
    if ($Object -is [System.Collections.IDictionary]) {
        if ($Object.Contains($Name)) { return $Object[$Name] }
        return $null
    }
    $p = $Object.PSObject.Properties[$Name]
    if ($null -ne $p) { return $p.Value }
    return $null
}

function Get-ProbeCredential {
    # The credential a probe target authenticates with: the literal the
    # endpoint carries, or the first of its key NAMES that resolves (config
    # .apiKeys, then the environment). NEVER logged — only returned. $Missing
    # is the refusal reason when a declared name resolves nowhere; a surface
    # that declares no name is probed unauthenticated, as it always was.
    # One resolver for the catalogue probe and the acceptance probe (#1513).
    param($Target, $ApiKeys, [scriptblock]$EnvLookup = $null)
    $out = @{ Key = ''; Missing = '' }
    $inline = [string](Get-Field -Object $Target -Name 'KeyInline')
    if (-not [string]::IsNullOrEmpty($inline)) { $out.Key = $inline; return $out }

    $keyNames = @()
    foreach ($n in @((Get-Field -Object $Target -Name 'KeyName'), (Get-Field -Object $Target -Name 'KeyNames'))) {
        foreach ($one in @($n)) {
            $s = [string]$one
            if (-not [string]::IsNullOrWhiteSpace($s) -and $keyNames -notcontains $s) { $keyNames += $s }
        }
    }
    foreach ($n in $keyNames) {
        $key = ''
        if ($null -ne $ApiKeys) { $key = Get-ApiKeyValue -ApiKeys $ApiKeys -Name $n }
        if ([string]::IsNullOrEmpty($key) -and $null -ne $EnvLookup) { $key = [string](& $EnvLookup $n) }
        if (-not [string]::IsNullOrEmpty($key)) { $out.Key = $key; return $out }
    }
    if ($keyNames.Count -gt 0) {
        $out.Missing = "no credential ($($keyNames -join ' / ') is neither in config.apiKeys nor in the environment)"
    }
    return $out
}

function Get-ChatProbeUrl {
    # Where ONE completion goes — the URL the proxy itself sends to, read the
    # way custom-endpoints-loader.ts builds it: a SIMPLE endpoint is
    # `<url>/chat/completions`; a complex one carries its own `apiPath`
    # (`/v1/chat/completions` when it declares none); a builtin carries the
    # apiPath of the authored table. Never a guess beyond those three.
    param([string]$BaseUrl, [string]$ApiPath, [switch]$Simple)
    if ([string]::IsNullOrWhiteSpace($BaseUrl)) { return '' }
    $base = $BaseUrl.TrimEnd('/')
    if ($Simple) { return $base + '/chat/completions' }
    if (-not [string]::IsNullOrWhiteSpace($ApiPath)) {
        $path = $ApiPath.Trim()
        if (-not $path.StartsWith('/')) { $path = '/' + $path }
        return $base + $path
    }
    return $base + '/v1/chat/completions'
}

function Get-ProbeWire {
    # The request shape a provider takes: 'anthropic' (`/v1/messages`) or
    # 'openai' (`/chat/completions`). Declared by the transport/format, or by
    # a chat path that ends in /messages.
    param([string]$Transport = '', [string]$ApiPath = '')
    if ($Transport -eq 'anthropic') { return 'anthropic' }
    if (-not [string]::IsNullOrWhiteSpace($ApiPath) -and $ApiPath.TrimEnd('/').EndsWith('/messages')) { return 'anthropic' }
    return 'openai'
}

function Get-AcceptanceProbeRequest {
    # The SMALLEST request that proves an id serves on its own wire (pure, so
    # the suite pins it off the wire): 16 output tokens at most, no thinking
    # control — a control one provider rejects (M3.1-Flash refuses
    # `thinking.type: disabled` with 400/2013) would read as "not serving".
    # Headers are the transport's own (Get-ProbeHeaders): the auth scheme and
    # the endpoint's extra headers.
    param(
        $Target,
        [Parameter(Mandatory = $true)][string]$Key,
        [Parameter(Mandatory = $true)][string]$Id,
        [string]$Wire = 'openai',
        [int]$MaxTokens = 16
    )
    $headers = Get-ProbeHeaders -Key $Key -AuthScheme ([string](Get-Field -Object $Target -Name 'AuthScheme')) -ExtraHeaders (Get-Field -Object $Target -Name 'ExtraHeaders')
    $headers['Content-Type'] = 'application/json'
    $prompt = 'Reply with exactly: ok'
    if ($Wire -eq 'anthropic') {
        $headers['anthropic-version'] = '2023-06-01'
        $body = @{ model = $Id; max_tokens = $MaxTokens; messages = @(@{ role = 'user'; content = $prompt }) } | ConvertTo-Json -Depth 8 -Compress
    } else {
        $body = @{ model = $Id; messages = @(@{ role = 'user'; content = $prompt }); max_tokens = $MaxTokens; stream = $false } | ConvertTo-Json -Depth 8 -Compress
    }
    return @{ Url = ([string](Get-Field -Object $Target -Name 'ChatUrl')); Headers = $headers; Body = $body; Wire = $Wire }
}

function Test-ChatProbeAccepted {
    # Acceptance for a NEW id on a provider's own wire (#1513) — the sibling
    # of Test-ProbeAccepted (Codex). A 200 alone is not acceptance: the body
    # must be a COMPLETED answer of that wire — a non-empty `choices` array on
    # the OpenAI wire, a `message` carrying a `content` array on the Anthropic
    # one. A 200 whose body is an error object is refused (#65 class).
    param(
        [Parameter(Mandatory = $true)][int]$StatusCode,
        [AllowEmptyString()][string]$Content = '',
        [string]$Wire = 'openai'
    )
    if ($StatusCode -ne 200) { return $false }
    if ([string]::IsNullOrWhiteSpace($Content)) { return $false }
    try { $parsed = $Content | ConvertFrom-Json } catch { return $false }
    if ($null -eq $parsed) { return $false }
    if ($null -ne $parsed.PSObject.Properties['error']) { return $false }
    if ($Wire -eq 'anthropic') {
        if ("$($parsed.type)" -ne 'message') { return $false }
        # NOT `$content`: that is the PARAMETER (a [string]) — assigning a
        # PSPropertyInfo to it converts the object ToString() and the next
        # `.Value` read throws PropertyNotFound (caught only because the
        # module runs with Continue), so the acceptance silently passed on
        # shape drift. Found by the suite; name it for what it is.
        $contentProp = $parsed.PSObject.Properties['content']
        if ($null -eq $contentProp -or $contentProp.Value -isnot [System.Array]) { return $false }
        return $true
    }
    $choices = $parsed.PSObject.Properties['choices']
    if ($null -eq $choices -or $choices.Value -isnot [System.Array]) { return $false }
    return (@($choices.Value).Count -gt 0)
}

function Get-FailedHttpStatus {
    # What an Invoke-WebRequest failure carries: the HTTP status and the body
    # when the interpreter exposes them (5.1 HttpWebResponse.GetResponseStream,
    # pwsh 7 HttpResponseMessage.Content) — so a 4xx naming the model is read.
    # A plain transport failure (timeout, DNS) yields @{ Status = 0 }.
    param($ErrorRecord)
    $out = @{ Status = 0; Content = '' }
    $r = $null
    if ($null -ne $ErrorRecord -and $null -ne $ErrorRecord.Exception) {
        $responseProp = $ErrorRecord.Exception.PSObject.Properties['Response']
        if ($null -ne $responseProp -and $null -ne $responseProp.Value) { $r = $responseProp.Value }
    }
    if ($null -eq $r) { return $out }
    try { $out.Status = [int]$r.StatusCode } catch {}
    try {
        if ($null -ne $r.PSObject.Methods['GetResponseStream']) {
            $sr = New-Object System.IO.StreamReader($r.GetResponseStream())
            $out.Content = $sr.ReadToEnd()
        } elseif ($null -ne $r.PSObject.Properties['Content'] -and $null -ne $r.Content) {
            $out.Content = $r.Content.ReadAsStringAsync().GetAwaiter().GetResult()
        }
    } catch {}
    return $out
}

function Invoke-ProbeHttpPost {
    # Default transport of the acceptance probe. Separated so the suite can
    # inject a fake and stay off the wire (production: 5.1, hence
    # -UseBasicParsing). Throws on any non-2xx — the caller reads the status
    # from the failure.
    param(
        [string]$Url,
        $Headers,
        [string]$Body,
        [int]$TimeoutSec = 30
    )
    $resp = Invoke-WebRequest -Uri $Url -Headers $Headers -Method Post -ContentType 'application/json' -Body $Body -TimeoutSec $TimeoutSec -UseBasicParsing
    return @{ Status = [int]$resp.StatusCode; Body = (ConvertTo-ProbeText -Content $resp.Content) }
}

function Invoke-AcceptanceProbe {
    # One acceptance completion for ONE id on ONE provider's own wire (#1513).
    # Never throws: a failed probe is @{ StatusCode = 0 }, which no
    # acceptance predicate accepts — listed but not serving is never repinned.
    #   @{ StatusCode; Content; Sent; Reason }
    # Sent = $false: nothing went out (no chat surface, or no credential —
    # Reason says which, by NAME).
    param(
        $Target,
        [Parameter(Mandatory = $true)][string]$Id,
        $ApiKeys,
        [scriptblock]$EnvLookup = $null,
        [scriptblock]$Fetcher = $null,
        [int]$TimeoutSec = 30
    )
    $probe = @{ StatusCode = 0; Content = ''; Sent = $false; Reason = '' }
    $url = [string](Get-Field -Object $Target -Name 'ChatUrl')
    if ([string]::IsNullOrWhiteSpace($url)) { $probe.Reason = 'no chat surface declared'; return $probe }
    $cred = Get-ProbeCredential -Target $Target -ApiKeys $ApiKeys -EnvLookup $EnvLookup
    if ([string]::IsNullOrEmpty($cred.Key) -and -not [string]::IsNullOrEmpty($cred.Missing)) {
        $probe.Reason = $cred.Missing
        return $probe
    }
    $req = Get-AcceptanceProbeRequest -Target $Target -Key $cred.Key -Id $Id -Wire ([string](Get-Field -Object $Target -Name 'Wire'))
    if ($null -eq $Fetcher) {
        $Fetcher = { param($u, $h, $b, $t) Invoke-ProbeHttpPost -Url $u -Headers $h -Body $b -TimeoutSec $t }
    }
    try {
        $r = & $Fetcher $req.Url $req.Headers $req.Body $TimeoutSec
        $probe.Sent = $true
        $probe.StatusCode = [int](Get-Field -Object $r -Name 'Status')
        $probe.Content = [string](Get-Field -Object $r -Name 'Body')
    } catch {
        $probe.Sent = $true
        $f = Get-FailedHttpStatus -ErrorRecord $_
        $probe.StatusCode = [int]$f.Status
        $probe.Content = [string]$f.Content
        if ($f.Status -eq 0) { $probe.Reason = "request failed: $($_.Exception.Message)" }
    }
    return $probe
}

function Format-ProviderProbeLine {
    # The run-log line (#635 AC 2). Contract is on the TEXT: every prefix is
    # accounted for, a failure names its reason in the refusal vocabulary, and
    # no credential can appear (only names and counts are formatted).
    param($Outcomes)
    $all = @($Outcomes)
    if ($all.Count -eq 0) { return '[probe] no provider prefix in routing — nothing to probe' }
    $probed = @($all | Where-Object { $_.Status -eq 'probed' })
    $idCount = 0
    foreach ($p in $probed) { $idCount += @($p.Ids).Count }
    $missing = @($all | Where-Object { $_.Status -ne 'probed' } | ForEach-Object { "$($_.Prefix) ($($_.Reason))" })
    $tail = 'none'
    if ($missing.Count -gt 0) { $tail = ($missing -join ', ') }
    return ("[probe] providers probed {0}/{1} (ids {2}) — not probed: {3}" -f `
            $probed.Count, $all.Count, $idCount, $tail)
}

function Get-ProfileEntriesRouting {
    # The profile role models (`profiles.<name>.models.<role>` -> a full
    # model spec) as a routing-shaped object, so the SAME per-entry diff
    # judges them (#1513). Key: 'profiles.<name>.models.<role>' — the key
    # Edit-ConfigForMinor takes. $null when the config declares none.
    param($Profiles)
    $out = $null
    if ($null -eq $Profiles) { return $null }
    $pairs = @()   # @( name, role, value )
    if ($Profiles -is [System.Collections.IDictionary]) {
        foreach ($name in @($Profiles.Keys)) {
            $models = Get-Field -Object $Profiles[$name] -Name 'models'
            if ($null -eq $models) { continue }
            if ($models -is [System.Collections.IDictionary]) {
                foreach ($role in @($models.Keys)) { $pairs += , @($name, $role, $models[$role]) }
            } else {
                foreach ($r in @($models.PSObject.Properties)) { $pairs += , @($name, $r.Name, $r.Value) }
            }
        }
    } else {
        foreach ($p in @($Profiles.PSObject.Properties)) {
            if ($null -eq $p.Value) { continue }
            $models = Get-Field -Object $p.Value -Name 'models'
            if ($null -eq $models) { continue }
            foreach ($r in @($models.PSObject.Properties)) { $pairs += , @($p.Name, $r.Name, $r.Value) }
        }
    }
    foreach ($trip in $pairs) {
        if ($null -eq $trip[2]) { continue }
        if ($null -eq $out) { $out = New-Object pscustomobject }
        $out | Add-Member -MemberType NoteProperty -Name ("profiles.{0}.models.{1}" -f $trip[0], $trip[1]) -Value $trip[2]
    }
    return $out
}

function Compare-ProbedProviderToFamilies {
    # Decisions from a set of probe outcomes, each provider judged against ITS
    # OWN catalogue only. This is where "an id probed on one backend is never
    # written under another" stops being a rule and becomes impossible: the
    # only ids handed to the diff are the ones that provider just listed, and
    # the diff itself drops members whose prefix differs (`Eligible`).
    #
    # Two surfaces since #1513: the routing targets AND the profile role
    # models (-Profiles), each decision carrying `Surface` = 'routing' |
    # 'profile'. A bare profile value (no provider to bind to) is report-only
    # like a bare routing member: never eligible, never edited.
    param($Routing, $Outcomes, $Profiles = $null)
    $decisions = @()
    $profileRouting = Get-ProfileEntriesRouting -Profiles $Profiles
    foreach ($o in @($Outcomes)) {
        if ($null -eq $o -or $o.Status -ne 'probed') { continue }
        $ids = @($o.Ids)
        if ($ids.Count -eq 0) { continue }
        $d = Compare-RoutingToFamilies -Routing $Routing -AvailableIds $ids -WatchedProviders @($o.Prefix)
        foreach ($x in @($d | Where-Object { $_.Eligible })) {
            $x['Surface'] = 'routing'
            $decisions += $x
        }
        if ($null -ne $profileRouting) {
            $pd = Compare-RoutingToFamilies -Routing $profileRouting -AvailableIds $ids -WatchedProviders @($o.Prefix)
            foreach ($x in @($pd | Where-Object { $_.Eligible })) {
                $x['Surface'] = 'profile'
                $decisions += $x
            }
        }
    }
    return $decisions
}

function Get-PinnedEntries {
    # Every place the config PINS a model id — the routing targets and the
    # profile role models — flattened: @{ Surface; Spelling; Target }, one
    # row per value.
    param($Routing, $Profiles = $null)
    $rows = @()
    foreach ($pair in @(@('routing', $Routing), @('profile', (Get-ProfileEntriesRouting -Profiles $Profiles)))) {
        if ($null -eq $pair[1]) { continue }
        foreach ($prop in @($pair[1].PSObject.Properties)) {
            foreach ($target in @($prop.Value)) {
                if ($null -eq $target -or [string]::IsNullOrWhiteSpace([string]$target)) { continue }
                $rows += @{ Surface = $pair[0]; Spelling = $prop.Name; Target = [string]$target }
            }
        }
    }
    return $rows
}

function Get-GenerationMajorAsks {
    # A MAJOR of the PARENT family is news for an entry pinned on one of the
    # previous major's tiers (#1513): `MiniMax-M4` is listed and the config
    # pins `MiniMax-M3.1-Flash`. Not the same family — the minor rule would
    # never see it — so it gets its own row, and it is a major: reported,
    # never applied.
    #   @{ Family (the entry's own); Parent; Spelling; Surface; CurrentId;
    #      Provider; LatestId }
    # An entry whose OWN family already has a newer major is left out: the
    # ordinary major decision asks for it. Judged against ONE provider's
    # listing, for that provider's entries only — an id listed by backend A
    # is never news for an entry served by backend B.
    param(
        $Routing,
        [AllowEmptyCollection()][string[]]$AvailableIds = @(),
        [string[]]$WatchedProviders = @('cx@', 'codex@'),
        $Profiles = $null
    )
    $rows = @()
    $latestByFamily = @{}
    foreach ($e in (Get-PinnedEntries -Routing $Routing -Profiles $Profiles)) {
        $prefix = ''
        $at = $e.Target.IndexOf('@')
        if ($at -gt 0) { $prefix = $e.Target.Substring(0, $at + 1) }
        if ($WatchedProviders -notcontains $prefix) { continue }
        $model = ($e.Target -split '@')[-1]
        $v = ConvertTo-ModelVersion -Id $model
        if ($null -eq $v -or -not $v.Tier) { continue }
        foreach ($fam in @($v.Family, $v.Parent)) {
            if (-not $latestByFamily.ContainsKey($fam)) {
                $latestByFamily[$fam] = Get-LatestFamilyVersion -Family $fam -AvailableIds $AvailableIds
            }
        }
        $own = $latestByFamily[$v.Family]
        if ($null -ne $own -and $own.Major -gt $v.Major) { continue }
        $parent = $latestByFamily[$v.Parent]
        if ($null -eq $parent -or $parent.Major -le $v.Major) { continue }
        $rows += @{ Family = $v.Family; Parent = $v.Parent; Tier = $v.Tier; Spelling = $e.Spelling; Surface = $e.Surface; CurrentId = $model; Provider = $prefix; LatestId = $parent.Id }
    }
    return $rows
}

function Split-ProbeDecisions {
    # The SAME policy the Codex path applies, stated once for the probe: a
    # minor is APPLIED after its acceptance probe (#1513 — report-only until
    # then), a major becomes an ASK ('major-available') because a major bump
    # is never auto-applied, and 'current' yields nothing at all. Keeping the split here
    # — rather than as a Where-Object inline in the runner — is what lets it be
    # pinned: a runner-shaped filter can only be grepped, never exercised.
    #
    # The two paths cannot double-ask for one family: probe targets exclude the
    # OAuth prefixes by construction (they are reported with Kind 'oauth' and an
    # outcome of 'not probed', so no decision is ever produced for them).
    param($Decisions)
    $minors = @()
    $majors = @()
    foreach ($d in @($Decisions)) {
        if ($null -eq $d) { continue }
        if ($d.Action -eq 'minor') { $minors += $d }
        elseif ($d.Action -eq 'major') { $majors += $d }
    }
    return @{ Minors = $minors; Majors = $majors }
}

function New-WatchSummary {
    # The tick's ledger (#1513 AC 3). The runner fills it as it goes and
    # closes it in its `finally`: whatever the phases found is in it even when
    # a later phase exits early.
    return @{
        Ts      = (Get-Date).ToUniversalTime().ToString('o')
        Applied = @()   # 'glm 5.3->5.4 on gc@'
        Majors  = @()   # 'MiniMax-M-Flash on mmc@: MiniMax-M3.1-Flash->MiniMax-M4'
        Behind  = @()   # a newer minor is listed and something still pins the old one
        Blind   = @()   # 'kc@: no probe surface declared ...'
        Probed  = @()   # the prefixes whose catalogue was read this tick
    }
}

function Format-CountTail {
    # '' for an empty list; ' (a; b; +N more)' otherwise — the first five
    # items inline, so a non-zero count says what it is about on the same
    # line.
    param([AllowEmptyCollection()][object[]]$Items = @())
    $all = @($Items)
    if ($all.Count -eq 0) { return '' }
    $shown = @($all | Select-Object -First 5)
    $tail = ''
    if ($all.Count -gt 5) { $tail = ("; +{0} more" -f ($all.Count - 5)) }
    return (' (' + (($shown | ForEach-Object { [string]$_ }) -join '; ') + $tail + ')')
}

function Format-WatchSummaryLine {
    # ONE line: the coordinator's reading of the tick. Four counts, each
    # followed by its items. Provider names, model ids and refusal reasons
    # only — a provider the watch could not list is named with WHY, so "no
    # event" is never read as "up to date". No value of the config and no
    # credential can appear: the ledger only ever receives names.
    param([Parameter(Mandatory = $true)]$Summary)
    $applied = @($Summary.Applied)
    $majors = @($Summary.Majors)
    $behind = @($Summary.Behind)
    $blind = @($Summary.Blind)
    $probed = @($Summary.Probed)
    $providers = @(@($probed) + @($blind) | Select-Object -Unique).Count
    return ("[summary] model versions — applied {0}{1} / majors pending {2}{3} / still-behind {4}{5} / blind {6} of {7} providers{8}" -f `
        $applied.Count, (Format-CountTail -Items $applied), `
        $majors.Count, (Format-CountTail -Items $majors), `
        $behind.Count, (Format-CountTail -Items $behind), `
        $blind.Count, $providers, (Format-CountTail -Items $blind))
}

function Write-WatchSummary {
    # The coordinator's sink (#1513 AC 3): the state file — REWRITTEN, it is
    # the current state, not a journal — and one 'summary' event the worker
    # cycle relays like any other. Both from the same ledger, in one call.
    # Returns the line.
    param(
        [Parameter(Mandatory = $true)]$Summary,
        [string]$SummaryPath = '',
        [string]$EventsPath = '',
        [switch]$NoEvent
    )
    $line = Format-WatchSummaryLine -Summary $Summary
    if (-not [string]::IsNullOrWhiteSpace($SummaryPath)) {
        $state = [ordered]@{
            ts             = $Summary.Ts
            applied        = @($Summary.Applied)
            majors_pending = @($Summary.Majors)
            still_behind   = @($Summary.Behind)
            blind          = @($Summary.Blind)
            probed         = @($Summary.Probed)
        }
        try {
            $tmp = "$SummaryPath.tmp"
            [System.IO.File]::WriteAllText($tmp, (ConvertTo-Json -InputObject $state -Depth 4), (New-Object System.Text.UTF8Encoding($false)))
            Move-Item -LiteralPath $tmp -Destination $SummaryPath -Force
        } catch {
            # A sink that cannot be written is a lost line, never an incident
            # on a scheduled watch: the event below still carries it.
        }
    }
    if (-not $NoEvent -and -not [string]::IsNullOrWhiteSpace($EventsPath)) {
        Write-VersionEvent -EventsPath $EventsPath -Kind summary -Family '' -Detail $line
    }
    return $line
}

Export-ModuleMember -Function `
    ConvertTo-ModelVersion, Get-LatestFamilyVersion, Compare-RoutingToFamilies, `
    Compare-RoleModelsToRouting, Test-RoleAliasAskEmitted, `
    Edit-ConfigForMinor, Get-JsonLayout, Find-JsonSpan, Test-JsonPathEqual, ConvertTo-JsonStringLiteral, Get-CanonicalJson, `
    Write-VersionEvent, Test-ClaudishOptIn, `
    Test-ProbeAccepted, ConvertTo-ProbeText, Test-ModelRetired, Get-ReloadMode, `
    Get-RoutingCoverage, Format-RoutingCoverageLine, `
    Get-ModelsUrl, Get-ProviderProbeTargets, Invoke-ProviderCatalogProbe, `
    Format-ProviderProbeLine, Compare-ProbedProviderToFamilies, Get-ProbeIds, `
    Split-ProbeDecisions, Get-ApiKeyValue, `
    Get-ProbeHeaders, Test-VersionEventEmitted, `
    Read-EnvFileValues, ConvertFrom-FailoverCascadeEnv, Format-CascadeCoverageLine, `
    Compare-CascadeStepsToListings, `
    Get-BuiltinProbeSurfaces, `
    Get-ProbeCredential, Get-ChatProbeUrl, Get-ProbeWire, Get-AcceptanceProbeRequest, `
    Test-ChatProbeAccepted, Get-FailedHttpStatus, Invoke-ProbeHttpPost, Invoke-AcceptanceProbe, `
    Get-ProfileEntriesRouting, Get-PinnedEntries, Get-GenerationMajorAsks, `
    New-WatchSummary, Format-WatchSummaryLine, Format-CountTail, Write-WatchSummary, `
    Invoke-DrainDetachedRestart
