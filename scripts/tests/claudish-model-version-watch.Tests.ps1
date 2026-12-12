# claudish-model-version-watch.Tests.ps1 — pins for the version-watch organ
#
# Run under BOTH interpreters (bun run test:scripts / test:scripts:win51) —
# production runs 5.1. The module pins are pure; the RUNNER is exercised end
# to end (#1513) through scripts/tests/model-version-watch-sandbox.ps1, which
# shadows both HTTP cmdlets the watch can reach with and fakes the internet
# keyed by host: no network leaves the process, no credential is read, no
# container is touched. Backups, refusals and reloads are asserted on DISK.
#
# Pester 5/6 structure: fixtures live in BeforeAll ($script: scope) — a
# Describe-level plain variable is NOT visible inside It blocks, which is
# exactly the failure shape the first draft had (empty $ids -> "expected X,
# got $null" everywhere while the functions were correct).

BeforeAll {
    Import-Module (Join-Path $PSScriptRoot '..\lib\claudish-model-version.psm1') -Force
}

Describe 'ConvertTo-ModelVersion parsing' {
    It 'parses minor-versioned family ids' {
        $v = ConvertTo-ModelVersion -Id 'gpt-6.1-sol'
        $v.Family | Should -Be 'gpt-sol'
        $v.Major | Should -Be 6
        $v.Minor | Should -Be 1
    }
    It 'treats a version without minor as .0' {
        $v = ConvertTo-ModelVersion -Id 'gpt-6-sol'
        $v.Family | Should -Be 'gpt-sol'
        $v.Minor | Should -Be 0
    }
    It 'keeps older-major spellings in the same family (alias precedent)' {
        (ConvertTo-ModelVersion -Id 'gpt-5.6-sol').Family | Should -Be 'gpt-sol'
    }
    It 'parses v-prefixed and suffix families' {
        $v = ConvertTo-ModelVersion -Id 'deepseek-v4.1-flash'
        $v.Family | Should -Be 'deepseek-flash'
        $v.Major | Should -Be 4
        $v.Minor | Should -Be 1
    }
    It 'parses dashless version schemes (qwen3.8-max)' {
        $v = ConvertTo-ModelVersion -Id 'qwen3.8-max'
        $v.Family | Should -Be 'qwen-max'
        $v.Major | Should -Be 3
        $v.Minor | Should -Be 8
    }
    It 'parses bare versioned families (glm-5.3)' {
        $v = ConvertTo-ModelVersion -Id 'glm-5.3'
        $v.Family | Should -Be 'glm'
        $v.Major | Should -Be 5
        $v.Minor | Should -Be 3
    }
    It 'parses the MiniMax M shape: the M is a SERIES that stays in the family (#1513)' {
        # Before #1513 this whole lane did not parse — `MiniMax-M3` was pinned
        # unversioned here — so a MiniMax bump produced not one event.
        $v = ConvertTo-ModelVersion -Id 'MiniMax-M3.1-Flash'
        $v.Family | Should -Be 'MiniMax-M-Flash'
        $v.Parent | Should -Be 'MiniMax-M'
        $v.Tier | Should -Be '-Flash'
        $v.Major | Should -Be 3
        $v.Minor | Should -Be 1
        $m4 = ConvertTo-ModelVersion -Id 'MiniMax-M4'
        $m4.Family | Should -Be 'MiniMax-M'
        [string]::IsNullOrEmpty($m4.Tier) | Should -Be $true
        $m4.Minor | Should -Be 0
        (ConvertTo-ModelVersion -Id 'MiniMax-M3').Major | Should -Be 3
    }
    It 'keeps `v` a version MARKER, never a series: deepseek-v4.1-flash stays deepseek-flash' {
        $v = ConvertTo-ModelVersion -Id 'deepseek-v4.1-flash'
        $v.Family | Should -Be 'deepseek-flash'
        $v.Parent | Should -Be 'deepseek'
    }
    It 'never compares two series of one base: M and N are different families' {
        (ConvertTo-ModelVersion -Id 'MiniMax-N3').Family | Should -Be 'MiniMax-N'
        (ConvertTo-ModelVersion -Id 'MiniMax-N3').Family | Should -Not -Be (ConvertTo-ModelVersion -Id 'MiniMax-M3').Family
    }
    It 'names the parent and the tier of every versioned id' {
        $v = ConvertTo-ModelVersion -Id 'gpt-6.1-sol'
        $v.Parent | Should -Be 'gpt'
        $v.Tier | Should -Be '-sol'
        $g = ConvertTo-ModelVersion -Id 'glm-5.4'
        $g.Parent | Should -Be 'glm'
        [string]::IsNullOrEmpty($g.Tier) | Should -Be $true
    }
    It 'Get-LatestFamilyVersion reads the MiniMax shape: a newer minor of the TIER family, never the next major' {
        $ids = @('MiniMax-M4', 'MiniMax-M3.1-Flash', 'MiniMax-M3.2-Flash')
        (Get-LatestFamilyVersion -Family 'MiniMax-M-Flash' -AvailableIds $ids).Id | Should -Be 'MiniMax-M3.2-Flash'
        (Get-LatestFamilyVersion -Family 'MiniMax-M' -AvailableIds $ids).Id | Should -Be 'MiniMax-M4'
    }
    It 'returns null for rolling/unversioned ids' {
        foreach ($id in @('gpt-reserve', 'kimi-for-coding', 'mistral-medium-latest', 'deepseek-flash', 'codex-auto-review')) {
            (ConvertTo-ModelVersion -Id $id) | Should -BeNullOrEmpty
        }
    }
    It 'treats a second variant as a DIFFERENT family (astra is not sol)' {
        (ConvertTo-ModelVersion -Id 'gpt-6-astra').Family | Should -Be 'gpt-astra'
    }
}

Describe 'Get-LatestFamilyVersion' {
    BeforeAll {
        $script:ids = @('gpt-6.1-sol', 'gpt-6-sol', 'gpt-5.6-sol', 'gpt-6-astra', 'gpt-6-luna', 'gpt-reserve')
    }
    It 'picks the highest minor within one family' {
        (Get-LatestFamilyVersion -Family 'gpt-sol' -AvailableIds $script:ids).Id | Should -Be 'gpt-6.1-sol'
    }
    It 'ignores other families and unparseable ids' {
        (Get-LatestFamilyVersion -Family 'gpt-luna' -AvailableIds $script:ids).Id | Should -Be 'gpt-6-luna'
        (Get-LatestFamilyVersion -Family 'gpt-terra' -AvailableIds $script:ids) | Should -BeNullOrEmpty
    }
}

Describe 'Compare-RoutingToFamilies decisions' {
    BeforeAll {
        $script:routing = [pscustomobject]@{
            'gpt-6-sol'   = @('cx@gpt-6-sol')
            'gpt-5.6-sol' = @('cx@gpt-5.6-sol')
            'gpt-6.1-sol' = @('cx@gpt-6.1-sol')
            'gpt-6-astra' = @('cx@gpt-6-astra')
            'glm-5.3'     = @('gc@glm-5.3')
        }
        $script:available = @('gpt-6.1-sol', 'gpt-6-sol', 'gpt-6-astra', 'glm-5.3')
    }
    It 'yields ONE decision PER SPELLING, each judged on its own version' {
        $d = @(Compare-RoutingToFamilies -Routing $script:routing -AvailableIds $script:available)
        $sol = @($d | Where-Object Family -eq 'gpt-sol')
        $sol.Count | Should -Be 3   # three spellings, three decisions — not one per family
        (@($sol | Where-Object Spelling -eq 'gpt-6-sol')[0].Action) | Should -Be 'minor'     # 6.0 -> 6.1
        (@($sol | Where-Object Spelling -eq 'gpt-5.6-sol')[0].Action) | Should -Be 'major'   # 5.6 -> 6
        (@($sol | Where-Object Spelling -eq 'gpt-6.1-sol')[0].Action) | Should -Be 'current'
    }
    It 'is order-independent: same entries in any key order give the same decision set (D2)' {
        $a = [pscustomobject][ordered]@{ 'stale' = @('cx@gpt-6-sol'); 'fresh' = @('cx@gpt-6.1-sol') }
        $b = [pscustomobject][ordered]@{ 'fresh' = @('cx@gpt-6.1-sol'); 'stale' = @('cx@gpt-6-sol') }
        $avail = @('gpt-6.1-sol', 'gpt-6-sol')
        # Compare as spelling->action maps, never as ordered lists: the test
        # must be order-agnostic by construction. (A first draft compared
        # Sort-Object output — under 5.1 Sort-Object does not see hashtable
        # properties, sorted on a null key and flipped one of the two orders.)
        $mapA = @{}; foreach ($d in @(Compare-RoutingToFamilies -Routing $a -AvailableIds $avail)) { $mapA[$d.Spelling] = $d.Action }
        $mapB = @{}; foreach ($d in @(Compare-RoutingToFamilies -Routing $b -AvailableIds $avail)) { $mapB[$d.Spelling] = $d.Action }
        $mapA.Count | Should -Be 2
        $mapB.Count | Should -Be 2
        # The defect this pins: first-seen-family keyed 'fresh' as stale when
        # 'stale' came first — 'fresh' must be CURRENT in BOTH orders.
        $mapA['fresh'] | Should -Be 'current'
        $mapB['fresh'] | Should -Be 'current'
        $mapA['stale'] | Should -Be 'minor'
        $mapB['stale'] | Should -Be 'minor'
    }
    It 'mixed majors in one family: minor for the on-major spelling, major for the older (D3)' {
        $r = [pscustomobject]@{ 'a' = @('cx@gpt-6-sol'); 'b' = @('cx@gpt-5.6-sol') }
        $d = Compare-RoutingToFamilies -Routing $r -AvailableIds @('gpt-6.1-sol', 'gpt-6-sol', 'gpt-5.6-sol')
        (@($d | Where-Object Spelling -eq 'a')[0].Action) | Should -Be 'minor'
        (@($d | Where-Object Spelling -eq 'b')[0].Action) | Should -Be 'major'
    }
    It 'keeps the provider prefix ONLY from a value that has one (D1)' {
        $r = [pscustomobject]@{ 'qualified' = @('cx@gpt-6-sol'); 'bare' = @('gpt-6-sol') }
        $d = Compare-RoutingToFamilies -Routing $r -AvailableIds @('gpt-6.1-sol', 'gpt-6-sol')
        (@($d | Where-Object Spelling -eq 'qualified')[0].NewTarget) | Should -Be 'cx@gpt-6.1-sol'
        # The defect this pins: bare values used to fabricate 'gpt-6-sol@gpt-6.1-sol'.
        (@($d | Where-Object Spelling -eq 'bare')[0].NewTarget) | Should -Be 'gpt-6.1-sol'
        (@($d | Where-Object Spelling -eq 'bare')[0].Provider) | Should -Be ''
        (@($d | Where-Object Spelling -eq 'qualified')[0].Eligible) | Should -Be $true    # cx@ is watched
        (@($d | Where-Object Spelling -eq 'bare')[0].Eligible) | Should -Be $false        # bare is report-only
    }
    It 'scopes eligibility to the watched provider (B1): cx@ eligible, oai@/bare report-only' {
        $r = [pscustomobject][ordered]@{
            'via-codex'      = @('cx@gpt-6-sol')
            'via-openai-api' = @('oai@gpt-6-sol')
            'bare'           = @('gpt-6-sol')
        }
        $d = Compare-RoutingToFamilies -Routing $r -AvailableIds @('gpt-6.1-sol', 'gpt-6-sol') -WatchedProviders @('cx@', 'codex@')
        (@($d | Where-Object Spelling -eq 'via-codex')[0].Eligible)      | Should -Be $true
        (@($d | Where-Object Spelling -eq 'via-openai-api')[0].Eligible) | Should -Be $false
        (@($d | Where-Object Spelling -eq 'bare')[0].Eligible)           | Should -Be $false
        # eligibility gates the EDIT, not the computation: all three still read 'minor'
        (@($d | Where-Object Spelling -eq 'via-openai-api')[0].Action)   | Should -Be 'minor'
    }
    It 'reports current when routing already points at the latest' {
        $d = Compare-RoutingToFamilies -Routing $script:routing -AvailableIds $script:available
        (@($d | Where-Object Family -eq 'gpt-astra')[0].Action) | Should -Be 'current'
        (@($d | Where-Object Family -eq 'glm')[0].Action) | Should -Be 'current'
    }
    It 'never proposes a downgrade (routing ahead of the listing stays current)' {
        $r = [pscustomobject]@{ 'ahead' = @('cx@gpt-6.2-sol') }
        $d = Compare-RoutingToFamilies -Routing $r -AvailableIds @('gpt-6.1-sol')
        (@($d | Where-Object Spelling -eq 'ahead')[0].Action) | Should -Be 'current'
    }
}

Describe 'Edit-ConfigForMinor surgery (#1513 - every pinned value, on disk, in place)' {
    # Replaces Edit-RoutingForMinor (#307), which re-serialized the WHOLE
    # config.json — the on-disk diff was every line of the file (indent and key
    # order rewritten) — and never reached the profile role models. The edit
    # now replaces the string tokens where they sit: this block keeps the #307
    # pins (as a result object instead of a bare backup path) and adds what the
    # in-place edit and the profile surface demand.
    BeforeAll {
        $script:tmp = Join-Path ([System.IO.Path]::GetTempPath()) ("mvw-{0}.json" -f ([guid]::NewGuid().ToString('N').Substring(0, 8)))
        $script:config = @{
            apiKeys  = @{ DEMO_KEY = 'value-that-must-survive' }
            routing  = @{
                'gpt-6-sol' = @('cx@gpt-6-sol')
                'gpt-5.6-sol' = @('cx@gpt-5.6-sol')
                'glm-5.3'   = @('gc@glm-5.3')
            }
            profiles = @{ default = @{ models = @{ sonnet = 'glm-5.3' } } }
        }
        $script:noBom = New-Object System.Text.UTF8Encoding($false)
        $script:withBom = New-Object System.Text.UTF8Encoding($true)
    }
    BeforeEach {
        [System.IO.File]::WriteAllText($script:tmp, ($script:config | ConvertTo-Json -Depth 16), $script:noBom)
    }
    AfterAll {
        if (Test-Path $script:tmp) { Remove-Item $script:tmp -Force }
        Get-ChildItem "$($script:tmp).bak-*" -ErrorAction SilentlyContinue | Remove-Item -Force
    }

    It 'repins each spelling to its OWN target and registers the new spelling' {
        $r = Edit-ConfigForMinor -ConfigPath $script:tmp -Family 'gpt-sol' `
            -Repins @{ 'gpt-6-sol' = 'cx@gpt-6.1-sol'; 'gpt-5.6-sol' = 'cx@gpt-6.1-sol' } `
            -NewSpelling 'gpt-6.1-sol' -NewSpellingTarget 'cx@gpt-6.1-sol' -ProviderPrefixes @('cx@')
        $r.Status | Should -Be 'applied'
        $r.Backup | Should -Not -BeNullOrEmpty
        (Test-Path -LiteralPath $r.Backup) | Should -Be $true
        $r.Registered | Should -Be 'gpt-6.1-sol'
        $after = [System.IO.File]::ReadAllText($script:tmp) | ConvertFrom-Json
        $after.routing.'gpt-6-sol' | Should -Be 'cx@gpt-6.1-sol'
        $after.routing.'gpt-5.6-sol' | Should -Be 'cx@gpt-6.1-sol'
        $after.routing.'gpt-6.1-sol' | Should -Be 'cx@gpt-6.1-sol'
    }
    It 'the backup holds the PRE-edit file, byte for byte' {
        $before = [System.IO.File]::ReadAllText($script:tmp)
        $r = Edit-ConfigForMinor -ConfigPath $script:tmp -Family 'gpt-sol' `
            -Repins @{ 'gpt-6-sol' = 'cx@gpt-6.1-sol' } -NewSpelling 'gpt-6.1-sol' -NewSpellingTarget 'cx@gpt-6.1-sol' -ProviderPrefixes @('cx@')
        [System.IO.File]::ReadAllText($r.Backup) | Should -BeExactly $before
    }
    It 'LEAVES a bare member in place - report-only, never edited (B1)' {
        # A bare value resolves through the default chain, which this runner
        # does not list/probe; editing it would enter an unprobeable target.
        $routing = @{ routing = @{ 'gpt-6-sol' = @('gpt-6-sol') } }
        [System.IO.File]::WriteAllText($script:tmp, ($routing | ConvertTo-Json -Depth 16), $script:noBom)
        $r = Edit-ConfigForMinor -ConfigPath $script:tmp -Family 'gpt-sol' `
            -Repins @{ 'gpt-6-sol' = 'gpt-6.1-sol' } -NewSpelling 'gpt-6.1-sol' -NewSpellingTarget 'gpt-6.1-sol' `
            -ProviderPrefixes @('cx@')
        $after = [System.IO.File]::ReadAllText($script:tmp) | ConvertFrom-Json
        $after.routing.'gpt-6-sol' | Should -Be 'gpt-6-sol'   # untouched
        @($r.Touched) -notcontains 'routing.gpt-6-sol' | Should -Be $true
    }
    It 'moves ONLY the watched-provider member of a same-family chain; the other stays in place (B2)' {
        # The #307 defect this keeps: a single target per spelling was written
        # into EVERY member of the family, duplicating the survivor and deleting
        # the oai@ lane (cx@gpt-6-sol, oai@gpt-6-sol -> oai@gpt-6.1-sol x2).
        $routing = @{ routing = @{ 'sonnet' = @('cx@gpt-6-sol', 'oai@gpt-6-sol') } }
        [System.IO.File]::WriteAllText($script:tmp, ($routing | ConvertTo-Json -Depth 16), $script:noBom)
        $r = Edit-ConfigForMinor -ConfigPath $script:tmp -Family 'gpt-sol' `
            -Repins @{ 'sonnet' = 'cx@gpt-6.1-sol' } -NewSpelling 'gpt-6.1-sol' -NewSpellingTarget 'cx@gpt-6.1-sol' `
            -ProviderPrefixes @('cx@')
        $after = [System.IO.File]::ReadAllText($script:tmp) | ConvertFrom-Json
        @($after.routing.sonnet).Count | Should -Be 2
        @($after.routing.sonnet)[0] | Should -Be 'cx@gpt-6.1-sol'   # cx@ member moved
        @($after.routing.sonnet)[1] | Should -Be 'oai@gpt-6-sol'    # oai@ member untouched, in place
        @($r.Touched) | Should -Contain 'routing.sonnet[0]'
        @($r.Touched) -notcontains 'routing.sonnet[1]' | Should -Be $true
    }
    It 'keeps the member OWN prefix when it differs from the repin (codex@ stays codex@)' {
        $routing = @{ routing = @{ 'gpt-6-sol' = @('codex@gpt-6-sol') } }
        [System.IO.File]::WriteAllText($script:tmp, ($routing | ConvertTo-Json -Depth 16), $script:noBom)
        $null = Edit-ConfigForMinor -ConfigPath $script:tmp -Family 'gpt-sol' `
            -Repins @{ 'gpt-6-sol' = 'cx@gpt-6.1-sol' } -NewSpelling 'gpt-6.1-sol' -NewSpellingTarget 'cx@gpt-6.1-sol' `
            -ProviderPrefixes @('cx@', 'codex@')
        $after = [System.IO.File]::ReadAllText($script:tmp) | ConvertFrom-Json
        $after.routing.'gpt-6-sol' | Should -Be 'codex@gpt-6.1-sol'
    }
    It 'preserves the OTHER-family member of a multi-target spelling' {
        $routing = @{ routing = @{ 'sonnet' = @('cx@gpt-6-sol', 'gc@glm-5.3') } }
        [System.IO.File]::WriteAllText($script:tmp, ($routing | ConvertTo-Json -Depth 16), $script:noBom)
        $null = Edit-ConfigForMinor -ConfigPath $script:tmp -Family 'gpt-sol' `
            -Repins @{ 'sonnet' = 'cx@gpt-6.1-sol' } -NewSpelling 'gpt-6.1-sol' -NewSpellingTarget 'cx@gpt-6.1-sol' -ProviderPrefixes @('cx@')
        $after = [System.IO.File]::ReadAllText($script:tmp) | ConvertFrom-Json
        @($after.routing.sonnet).Count | Should -Be 2
        @($after.routing.sonnet)[0] | Should -Be 'cx@gpt-6.1-sol'   # gpt-sol member moved
        @($after.routing.sonnet)[1] | Should -Be 'gc@glm-5.3'       # glm member preserved in place
    }
    It 'leaves other families, apiKeys and profiles intact in value' {
        $null = Edit-ConfigForMinor -ConfigPath $script:tmp -Family 'gpt-sol' `
            -Repins @{ 'gpt-6-sol' = 'cx@gpt-6.1-sol' } -NewSpelling 'gpt-6.1-sol' -NewSpellingTarget 'cx@gpt-6.1-sol' -ProviderPrefixes @('cx@')
        $after = [System.IO.File]::ReadAllText($script:tmp) | ConvertFrom-Json
        $after.routing.'glm-5.3' | Should -Be 'gc@glm-5.3'
        $after.apiKeys.DEMO_KEY | Should -Be 'value-that-must-survive'
        $after.profiles.default.models.sonnet | Should -Be 'glm-5.3'   # bare: never eligible
    }
    It 'repins a PROFILE role model on the probed provider, by its key (z.ai glm-5.N on gc@)' {
        $cfg = @{
            routing  = @{ 'glm-5.3' = @('gc@glm-5.3') }
            profiles = @{ hub = @{ models = @{ sonnet = 'gc@glm-5.3'; haiku = 'mmc@MiniMax-M3.1-Flash' } } }
        }
        [System.IO.File]::WriteAllText($script:tmp, ($cfg | ConvertTo-Json -Depth 16), $script:noBom)
        $r = Edit-ConfigForMinor -ConfigPath $script:tmp -Family 'glm' `
            -Repins @{ 'glm-5.3' = 'gc@glm-5.4' } `
            -ProfileRepins @{ 'profiles.hub.models.sonnet' = 'gc@glm-5.4' } `
            -NewSpelling 'glm-5.4' -NewSpellingTarget 'gc@glm-5.4' -ProviderPrefixes @('gc@')
        $r.Status | Should -Be 'applied'
        @($r.Touched) | Should -Contain 'profiles.hub.models.sonnet'
        $after = [System.IO.File]::ReadAllText($script:tmp) | ConvertFrom-Json
        $after.profiles.hub.models.sonnet | Should -Be 'gc@glm-5.4'
        $after.profiles.hub.models.haiku | Should -Be 'mmc@MiniMax-M3.1-Flash'   # other family, other provider
    }
    It 'the MiniMax M3.1 shape: routing and profile move together, the M stays in the family' {
        $cfg = @{
            routing  = @{ 'mini' = @('mmc@MiniMax-M3.1-Flash') }
            profiles = @{ hub = @{ models = @{ haiku = 'mmc@MiniMax-M3.1-Flash' } } }
        }
        [System.IO.File]::WriteAllText($script:tmp, ($cfg | ConvertTo-Json -Depth 16), $script:noBom)
        $null = Edit-ConfigForMinor -ConfigPath $script:tmp -Family 'MiniMax-M-Flash' `
            -Repins @{ 'mini' = 'mmc@MiniMax-M3.2-Flash' } `
            -ProfileRepins @{ 'profiles.hub.models.haiku' = 'mmc@MiniMax-M3.2-Flash' } `
            -NewSpelling 'MiniMax-M3.2-Flash' -NewSpellingTarget 'mmc@MiniMax-M3.2-Flash' -ProviderPrefixes @('mmc@')
        $after = [System.IO.File]::ReadAllText($script:tmp) | ConvertFrom-Json
        $after.routing.mini | Should -Be 'mmc@MiniMax-M3.2-Flash'
        $after.profiles.hub.models.haiku | Should -Be 'mmc@MiniMax-M3.2-Flash'
        $after.routing.'MiniMax-M3.2-Flash' | Should -Be 'mmc@MiniMax-M3.2-Flash'
    }
    It 'a profile entry on ANOTHER provider is never moved, even when listed in -ProfileRepins' {
        $cfg = @{
            routing  = @{ 'glm-5.3' = @('gc@glm-5.3') }
            profiles = @{ hub = @{ models = @{ opus = 'zai@glm-5.3' } } }
        }
        [System.IO.File]::WriteAllText($script:tmp, ($cfg | ConvertTo-Json -Depth 16), $script:noBom)
        $r = Edit-ConfigForMinor -ConfigPath $script:tmp -Family 'glm' `
            -Repins @{ 'glm-5.3' = 'gc@glm-5.4' } `
            -ProfileRepins @{ 'profiles.hub.models.opus' = 'gc@glm-5.4' } `
            -NewSpelling 'glm-5.4' -NewSpellingTarget 'gc@glm-5.4' -ProviderPrefixes @('gc@')
        $after = [System.IO.File]::ReadAllText($script:tmp) | ConvertFrom-Json
        $after.profiles.hub.models.opus | Should -Be 'zai@glm-5.3'
        @($r.Touched) -notcontains 'profiles.hub.models.opus' | Should -Be $true
    }
    It 'an existing new-spelling key that already serves the new model through ANOTHER provider is left alone' {
        # The fix a first draft needed: the key exists (registered by another
        # provider on an earlier tick) and already holds the new model.
        $cfg = @{ routing = @{ 'glm-5.3' = @('gc@glm-5.3'); 'glm-5.4' = @('mistral@glm-5.4') } }
        [System.IO.File]::WriteAllText($script:tmp, ($cfg | ConvertTo-Json -Depth 16), $script:noBom)
        $r = Edit-ConfigForMinor -ConfigPath $script:tmp -Family 'glm' `
            -Repins @{ 'glm-5.3' = 'gc@glm-5.4' } -NewSpelling 'glm-5.4' -NewSpellingTarget 'gc@glm-5.4' -ProviderPrefixes @('gc@')
        $r.Status | Should -Be 'applied'
        $r.Registered | Should -Be ''                                   # not overwritten
        @($r.Touched) -notcontains 'routing.glm-5.4' | Should -Be $true
        $after = [System.IO.File]::ReadAllText($script:tmp) | ConvertFrom-Json
        $after.routing.'glm-5.4' | Should -Be 'mistral@glm-5.4'
    }
    It 'an existing new-spelling key that does NOT hold the new model is corrected' {
        $cfg = @{ routing = @{ 'gpt-6-sol' = @('cx@gpt-6-sol'); 'gpt-6.1-sol' = @('cx@gpt-6-sol') } }
        [System.IO.File]::WriteAllText($script:tmp, ($cfg | ConvertTo-Json -Depth 16), $script:noBom)
        $r = Edit-ConfigForMinor -ConfigPath $script:tmp -Family 'gpt-sol' `
            -Repins @{ 'gpt-6-sol' = 'cx@gpt-6.1-sol' } -NewSpelling 'gpt-6.1-sol' -NewSpellingTarget 'cx@gpt-6.1-sol' -ProviderPrefixes @('cx@')
        $r.Registered | Should -Be 'gpt-6.1-sol'
        $after = [System.IO.File]::ReadAllText($script:tmp) | ConvertFrom-Json
        $after.routing.'gpt-6.1-sol' | Should -Be 'cx@gpt-6.1-sol'
    }
    It 'an existing new-spelling key NEVER shrinks: the eligible member moves, another provider''s target survives (#1533 B2)' {
        # The defect: the whole value used to be replaced by the single target,
        # silently dropping the other provider's fallback, and the round-trip
        # check could not see it because the loss was in $expected too.
        $cfg = @{ routing = @{
            'gpt-6-sol'   = @('cx@gpt-6-sol')
            'gpt-6.1-sol' = @('cx@gpt-6-sol', 'or@openai/gpt-6-sol')
        } }
        [System.IO.File]::WriteAllText($script:tmp, ($cfg | ConvertTo-Json -Depth 16), $script:noBom)
        $r = Edit-ConfigForMinor -ConfigPath $script:tmp -Family 'gpt-sol' `
            -Repins @{ 'gpt-6-sol' = 'cx@gpt-6.1-sol' } -NewSpelling 'gpt-6.1-sol' -NewSpellingTarget 'cx@gpt-6.1-sol' -ProviderPrefixes @('cx@')
        $r.Status | Should -Be 'applied'
        $after = [System.IO.File]::ReadAllText($script:tmp) | ConvertFrom-Json
        @($after.routing.'gpt-6.1-sol').Count | Should -Be 2                                  # not shrunk
        (@($after.routing.'gpt-6.1-sol') -contains 'cx@gpt-6.1-sol') | Should -Be $true       # ours moved
        (@($after.routing.'gpt-6.1-sol') -contains 'or@openai/gpt-6-sol') | Should -Be $true  # theirs untouched
        @($r.Left) -contains 'or@openai/gpt-6-sol' | Should -Be $true                          # and NAMED
    }
    It 'a vendor-path target of the same model counts as holding it — the list is left alone (#1533 B2)' {
        # po-2025's exact case: `openai/gpt-6.1-sol` differs from `gpt-6.1-sol`
        # only by the vendor prefix, and that was enough to wipe the list.
        $cfg = @{ routing = @{
            'gpt-6-sol'   = @('cx@gpt-6-sol')
            'gpt-6.1-sol' = @('cx@gpt-6.1-sol', 'or@openai/gpt-6.1-sol')
        } }
        [System.IO.File]::WriteAllText($script:tmp, ($cfg | ConvertTo-Json -Depth 16), $script:noBom)
        $r = Edit-ConfigForMinor -ConfigPath $script:tmp -Family 'gpt-sol' `
            -Repins @{ 'gpt-6-sol' = 'cx@gpt-6.1-sol' } -NewSpelling 'gpt-6.1-sol' -NewSpellingTarget 'cx@gpt-6.1-sol' -ProviderPrefixes @('cx@')
        $after = [System.IO.File]::ReadAllText($script:tmp) | ConvertFrom-Json
        @($after.routing.'gpt-6.1-sol').Count | Should -Be 2
        (@($after.routing.'gpt-6.1-sol') -contains 'or@openai/gpt-6.1-sol') | Should -Be $true
        @($r.Touched) -notcontains 'routing.gpt-6.1-sol[0]' | Should -Be $true     # nothing to move
        @($r.Touched) -notcontains 'routing.gpt-6.1-sol[1]' | Should -Be $true
    }
    It 'the on-disk diff is limited to the targeted values: every other byte of the file survives (indent, a compact array, key order, BOM, line endings)' {
        $before = @'
{
    "apiKeys": {
        "DEMO_KEY": "value-that-must-survive"
    },
    "routing": {
        "gpt-6-sol": "cx@gpt-6-sol",
        "chain": ["cx@gpt-6-sol", "oai@gpt-6-sol"],
        "gpt-6-astra": "cx@gpt-6-astra"
    },
    "meta": {
        "since": "2026-10-05T00:00:00Z",
        "label": "café"
    },
    "profiles": {
        "default": {
            "models": {
                "sonnet": "cx@gpt-6-sol",
                "haiku": "gc@glm-5.3"
            }
        }
    }
}
'@ -replace "`r`n", "`n"
        $expected = @'
{
    "apiKeys": {
        "DEMO_KEY": "value-that-must-survive"
    },
    "routing": {
        "gpt-6-sol": "cx@gpt-6.1-sol",
        "chain": ["cx@gpt-6.1-sol", "oai@gpt-6-sol"],
        "gpt-6-astra": "cx@gpt-6-astra",
        "gpt-6.1-sol": "cx@gpt-6.1-sol"
    },
    "meta": {
        "since": "2026-10-05T00:00:00Z",
        "label": "café"
    },
    "profiles": {
        "default": {
            "models": {
                "sonnet": "cx@gpt-6.1-sol",
                "haiku": "gc@glm-5.3"
            }
        }
    }
}
'@ -replace "`r`n", "`n"
        [System.IO.File]::WriteAllText($script:tmp, $before, $script:withBom)
        $r = Edit-ConfigForMinor -ConfigPath $script:tmp -Family 'gpt-sol' `
            -Repins @{ 'gpt-6-sol' = 'cx@gpt-6.1-sol'; 'chain' = 'cx@gpt-6.1-sol' } `
            -ProfileRepins @{ 'profiles.default.models.sonnet' = 'cx@gpt-6.1-sol' } `
            -NewSpelling 'gpt-6.1-sol' -NewSpellingTarget 'cx@gpt-6.1-sol' -ProviderPrefixes @('cx@')
        $r.Status | Should -Be 'applied'
        $after = [System.IO.File]::ReadAllText($script:tmp)
        $after | Should -BeExactly $expected
        # and the two readers agree on the bytes: the BOM is still there
        $bytes = [System.IO.File]::ReadAllBytes($script:tmp)
        ($bytes[0] -eq 0xEF -and $bytes[1] -eq 0xBB -and $bytes[2] -eq 0xBF) | Should -Be $true
    }
    It 'a one-element array stays an array (the old surgery turned it into a scalar)' {
        $cfg = @{ routing = @{ 'one' = @('cx@gpt-6-sol') } }
        [System.IO.File]::WriteAllText($script:tmp, ($cfg | ConvertTo-Json -Depth 16), $script:noBom)
        $text = [System.IO.File]::ReadAllText($script:tmp)
        # ConvertTo-Json writes `"one": [ "cx@gpt-6-sol" ]` on several lines in
        # pwsh 7 and on one line in 5.1: normalise through the array shape only.
        $null = Edit-ConfigForMinor -ConfigPath $script:tmp -Family 'gpt-sol' `
            -Repins @{ 'one' = 'cx@gpt-6.1-sol' } -NewSpelling 'gpt-6.1-sol' -NewSpellingTarget 'cx@gpt-6.1-sol' -ProviderPrefixes @('cx@')
        $after = [System.IO.File]::ReadAllText($script:tmp) | ConvertFrom-Json
        ($after.routing.one -is [System.Array]) | Should -Be $true
        @($after.routing.one).Count | Should -Be 1
        @($after.routing.one)[0] | Should -Be 'cx@gpt-6.1-sol'
    }
    It 'an empty routing object receives its first member' {
        [System.IO.File]::WriteAllText($script:tmp, '{"routing": {}}', $script:noBom)
        $r = Edit-ConfigForMinor -ConfigPath $script:tmp -Family 'gpt-sol' -Repins @{} `
            -NewSpelling 'gpt-6.1-sol' -NewSpellingTarget 'cx@gpt-6.1-sol' -ProviderPrefixes @('cx@')
        $r.Status | Should -Be 'applied'
        $after = [System.IO.File]::ReadAllText($script:tmp) | ConvertFrom-Json
        $after.routing.'gpt-6.1-sol' | Should -Be 'cx@gpt-6.1-sol'
    }
    It 'is idempotent when every target already holds the value (no diff, no backup)' {
        $null = Edit-ConfigForMinor -ConfigPath $script:tmp -Family 'gpt-sol' `
            -Repins @{ 'gpt-6-sol' = 'cx@gpt-6.1-sol' } -NewSpelling 'gpt-6.1-sol' -NewSpellingTarget 'cx@gpt-6.1-sol' -ProviderPrefixes @('cx@')
        $b1 = @(Get-ChildItem "$($script:tmp).bak-*").Count
        $r2 = Edit-ConfigForMinor -ConfigPath $script:tmp -Family 'gpt-sol' `
            -Repins @{ 'gpt-6-sol' = 'cx@gpt-6.1-sol' } -NewSpelling 'gpt-6.1-sol' -NewSpellingTarget 'cx@gpt-6.1-sol' -ProviderPrefixes @('cx@')
        $r2.Status | Should -Be 'no-diff'
        $r2.Backup | Should -Be ''
        @(Get-ChildItem "$($script:tmp).bak-*").Count | Should -Be $b1
    }
    It 'two families repinned within the SAME SECOND keep TWO backups, and the first holds the pre-run file' {
        # Measured in the sandbox 07/12: a backup name stamped to the second
        # was overwritten by the second family's backup and the pre-run file
        # was lost — the common case on the first tick after arming.
        $before = [System.IO.File]::ReadAllText($script:tmp)
        $r1 = Edit-ConfigForMinor -ConfigPath $script:tmp -Family 'gpt-sol' `
            -Repins @{ 'gpt-6-sol' = 'cx@gpt-6.1-sol' } -NewSpelling 'gpt-6.1-sol' -NewSpellingTarget 'cx@gpt-6.1-sol' -ProviderPrefixes @('cx@')
        $mid = [System.IO.File]::ReadAllText($script:tmp)
        $r2 = Edit-ConfigForMinor -ConfigPath $script:tmp -Family 'glm' `
            -Repins @{ 'glm-5.3' = 'gc@glm-5.4' } -NewSpelling 'glm-5.4' -NewSpellingTarget 'gc@glm-5.4' -ProviderPrefixes @('gc@')
        $r1.Status | Should -Be 'applied'
        $r2.Status | Should -Be 'applied'
        $r1.Backup | Should -Not -Be $r2.Backup
        [System.IO.File]::ReadAllText($r1.Backup) | Should -BeExactly $before
        [System.IO.File]::ReadAllText($r2.Backup) | Should -BeExactly $mid
    }
    It 'refuses on unparseable config - nothing written, and the reason carries no config content' {
        [System.IO.File]::WriteAllText($script:tmp, 'this is not json {{{ "apiKeys": "SECRET-IN-CONFIG"', $script:noBom)
        $before = [System.IO.File]::ReadAllText($script:tmp)
        $r = Edit-ConfigForMinor -ConfigPath $script:tmp -Family 'gpt-sol' `
            -Repins @{ 'gpt-6-sol' = 'cx@gpt-6.1-sol' } -NewSpelling 'gpt-6.1-sol' -NewSpellingTarget 'cx@gpt-6.1-sol' -ProviderPrefixes @('cx@')
        $r.Status | Should -Be 'refused'
        $r.Reason | Should -Match 'unparseable'
        $r.Reason | Should -Not -Match 'SECRET-IN-CONFIG'
        [System.IO.File]::ReadAllText($script:tmp) | Should -BeExactly $before
    }
    It 'refuses on a missing file' {
        $r = Edit-ConfigForMinor -ConfigPath "$($script:tmp)-absent" -Family 'gpt-sol' `
            -Repins @{ 'gpt-6-sol' = 'cx@gpt-6.1-sol' } -NewSpelling 'gpt-6.1-sol' -NewSpellingTarget 'cx@gpt-6.1-sol' -ProviderPrefixes @('cx@')
        $r.Status | Should -Be 'refused'
        $r.Reason | Should -Be 'config file absent'
    }
    It 'refuses when the text map cannot be built (a JSON comment: pwsh 7 parses it, 5.1 does not) - nothing written either way' {
        [System.IO.File]::WriteAllText($script:tmp, '{ "routing": { "a": "cx@gpt-6-sol" } // note' + "`n}", $script:noBom)
        $before = [System.IO.File]::ReadAllText($script:tmp)
        $r = Edit-ConfigForMinor -ConfigPath $script:tmp -Family 'gpt-sol' `
            -Repins @{ 'a' = 'cx@gpt-6.1-sol' } -NewSpelling 'gpt-6.1-sol' -NewSpellingTarget 'cx@gpt-6.1-sol' -ProviderPrefixes @('cx@')
        $r.Status | Should -Be 'refused'
        $r.Reason | Should -Match 'unparseable|not well-formed JSON for the text map'
        [System.IO.File]::ReadAllText($script:tmp) | Should -BeExactly $before
    }
    It 'a config without a routing object is refused, not half-edited' {
        [System.IO.File]::WriteAllText($script:tmp, '{"profiles": {"a": {"models": {"x": "gc@glm-5.3"}}}}', $script:noBom)
        $before = [System.IO.File]::ReadAllText($script:tmp)
        $r = Edit-ConfigForMinor -ConfigPath $script:tmp -Family 'glm' -Repins @{} `
            -NewSpelling 'glm-5.4' -NewSpellingTarget 'gc@glm-5.4' -ProviderPrefixes @('gc@')
        $r.Status | Should -Be 'refused'
        $r.Reason | Should -Be 'no routing object'
        [System.IO.File]::ReadAllText($script:tmp) | Should -BeExactly $before
    }
    It 'the config is written ATOMICALLY: a temp file beside it, swapped in (#1533 NB)' {
        # config.json is bind-mounted into the hub: a truncating WriteAllText
        # that dies mid-way leaves a partial JSON and a dead hub until someone
        # restores the backup. Structural pin — a fault cannot be injected.
        $m = [System.IO.File]::ReadAllText((Join-Path $PSScriptRoot '..\lib\claudish-model-version.psm1'))
        $m | Should -Match '\[System\.IO\.File\]::Replace\(\$tmp, \$ConfigPath'
        $m | Should -Match 'NullString'
        $m | Should -Not -Match '\[System\.IO\.File\]::WriteAllText\(\$ConfigPath'
    }
}


Describe 'Test-ProbeAccepted (B3/D5 acceptance gate, extracted from the runner)' {
    It 'refuses a 200 whose body has no terminal response.completed (in-stream error, #65 class)' {
        # The defect this pins: the runner accepted on StatusCode alone, so a
        # 200 carrying an in-stream failure passed the gate before an edit.
        (Test-ProbeAccepted -StatusCode 200 -Content '{"type":"error","error":{"message":"invalid_prompt"}}') | Should -Be $false
    }
    It 'accepts only a 200 carrying a terminal response.completed' {
        (Test-ProbeAccepted -StatusCode 200 -Content 'data: {"type":"response.completed"}') | Should -Be $true
    }
    It 'refuses any non-200 even with the marker present' {
        (Test-ProbeAccepted -StatusCode 429 -Content 'response.completed') | Should -Be $false
        (Test-ProbeAccepted -StatusCode 0 -Content 'response.completed') | Should -Be $false
    }
}

Describe 'ConvertTo-ProbeText (the Codex stream arrives as a byte[], 2026-12-12)' {
    BeforeAll {
        $script:sse = 'data: {"type":"response.created"}' + "`n`n" + 'data: {"type":"response.completed"}' + "`n`n"
        $script:bytes = [System.Text.Encoding]::UTF8.GetBytes($script:sse)
    }
    It 'decodes a byte[] body as UTF-8, so the acceptance gate sees the terminal event' {
        (ConvertTo-ProbeText -Content $script:bytes) | Should -Be $script:sse
        (Test-ProbeAccepted -StatusCode 200 -Content (ConvertTo-ProbeText -Content $script:bytes)) | Should -Be $true
    }
    It 'pins the defect: a [string] cast of the same bytes is a list of decimals the gate refuses' {
        (Test-ProbeAccepted -StatusCode 200 -Content ([string]$script:bytes)) | Should -Be $false
    }
    It 'passes a string through unchanged and maps $null to an empty string' {
        (ConvertTo-ProbeText -Content 'data: x') | Should -Be 'data: x'
        (ConvertTo-ProbeText -Content $null) | Should -Be ''
    }
}

Describe 'Test-ModelRetired + Get-ReloadMode (B3/D4 reload decision, extracted)' {
    It 'a 4xx naming the model is retired' {
        (Test-ModelRetired -StatusCode 404 -ModelId 'gpt-6-sol' -Content '{"detail":"model gpt-6-sol not found"}') | Should -Be $true
    }
    It 'a 4xx that says unknown/not-found/unretired-marker is retired' {
        (Test-ModelRetired -StatusCode 400 -ModelId 'gpt-6-sol' -Content '{"error":"unknown model"}') | Should -Be $true
    }
    It 'a 429 is NOT retired — status unknown, no restart (stream killer)' {
        (Test-ModelRetired -StatusCode 429 -ModelId 'gpt-6-sol' -Content 'rate limit exceeded for gpt-6-sol') | Should -Be $false
    }
    It 'a 5xx is NOT retired' {
        (Test-ModelRetired -StatusCode 503 -ModelId 'gpt-6-sol' -Content 'gpt-6-sol unavailable') | Should -Be $false
    }
    It 'auth/timeout 4xx are NOT retired even when the body names the model (401/403/408/429 excluded)' {
        (Test-ModelRetired -StatusCode 403 -ModelId 'gpt-6-sol' -Content '{"detail":"forbidden: gpt-6-sol"}') | Should -Be $false
        (Test-ModelRetired -StatusCode 408 -ModelId 'gpt-6-sol' -Content 'timeout waiting for gpt-6-sol') | Should -Be $false
    }
    It 'a 4xx neither naming the model nor using a retirement marker is NOT retired' {
        (Test-ModelRetired -StatusCode 400 -ModelId 'gpt-6-sol' -Content '{"error":"malformed request"}') | Should -Be $false
    }
    It 'Get-ReloadMode: empty -> deferred, any confirmed-dead id -> restart-now' {
        (Get-ReloadMode -DeadOldIds @()) | Should -Be 'deferred'
        (Get-ReloadMode -DeadOldIds @('gpt-6-sol')) | Should -Be 'restart-now'
    }
}

Describe 'model-version-watch.ps1 runner wiring (B1/B3)' {
    BeforeAll { $script:RunnerPath = Join-Path $PSScriptRoot '..\model-version-watch.ps1' }
    It 'parses under this interpreter (production runs 5.1)' {
        $errors = $null
        [void][System.Management.Automation.Language.Parser]::ParseFile($script:RunnerPath, [ref]$null, [ref]$errors)
        @($errors).Count | Should -Be 0
    }
    It 'consults the PURE guards, never re-implements them in glue (B3)' {
        $text = Get-Content -LiteralPath $script:RunnerPath -Raw
        $text | Should -Match 'Test-ProbeAccepted'
        $text | Should -Match 'Test-ModelRetired'
        $text | Should -Match 'Get-ReloadMode'
        # the old status-only acceptance glue must be gone
        $text | Should -Not -Match '\$resp\.Content -notmatch'
    }
    It 'scopes eligibility to the watched providers and binds the edit to the decisions'' OWN providers (B1)' {
        $text = Get-Content -LiteralPath $script:RunnerPath -Raw
        $text | Should -Match '-WatchedProviders \$watchedProviders'
        # #1513: a PROBED provider is watched too, so the edit is bound to the
        # providers the decisions were carried on — never to a list of its own.
        $text | Should -Match '\$prefixes = @\(\$list \| ForEach-Object \{ \$_\.Provider \}'
        $text | Should -Match '-ProviderPrefixes \$prefixes'
        $text | Should -Not -Match '-ProviderPrefixes \$watchedProviders'
        $text | Should -Match 'REPORT-ONLY'
    }
    It 'never groups a decision by property NAME - under 5.1 that is ONE group with an EMPTY family' {
        # The pre-#1513 shape, measured inert on the 5.1 lane: Group-Object
        # -Property Family over hashtables yields one group named '' and every
        # mandatory -Family binding refuses. All six sites key by SCRIPTBLOCK.
        $text = Get-Content -LiteralPath $script:RunnerPath -Raw
        $text | Should -Not -Match 'Group-Object\s+[A-Za-z]'
        ([regex]::Matches($text, 'Group-Object \{ \$_\.Family \}')).Count | Should -Be 6
    }
    It 'role-alias drift check runs BEFORE the first OAuth early-exit - checked on every run (CR c.6005492851 M1)' {
        # The check needs only config + env. If its call sat after the OAuth /
        # probe / pending exits, an expired Codex OAuth or a chatgpt.com outage
        # would silently disable a check that needs neither network nor token
        # (CR #344 "checked on every run"). Textual order pin: the call must
        # precede the first OAuthPath TEST — red under the M1 mutation that
        # moves the block past the pending exit.
        $text = Get-Content -LiteralPath $script:RunnerPath -Raw
        $callIdx = $text.IndexOf('Compare-RoleModelsToRouting -Routing')
        $oauthTestIdx = $text.IndexOf('Test-Path -LiteralPath $OAuthPath')
        ($callIdx -ge 0) | Should -Be $true
        ($oauthTestIdx -ge 0) | Should -Be $true
        ($oauthTestIdx -gt $callIdx) | Should -Be $true
    }
}

Describe 'Write-VersionEvent / Test-ClaudishOptIn' {
    BeforeAll {
        $script:dir = Join-Path ([System.IO.Path]::GetTempPath()) ("mvw-{0}" -f ([guid]::NewGuid().ToString('N').Substring(0, 8)))
        New-Item -ItemType Directory -Path $script:dir | Out-Null
        $script:evts = Join-Path $script:dir 'events.log'
    }
    AfterAll { Remove-Item $script:dir -Recurse -Force -ErrorAction SilentlyContinue }

    It 'appends one parseable NDJSON line per event, no BOM' {
        Write-VersionEvent -EventsPath $script:evts -Kind minor-applied -Family gpt-sol -From gpt-6-sol -To gpt-6.1-sol -Detail test
        Write-VersionEvent -EventsPath $script:evts -Kind major-ask -Family gpt-sol -From gpt-6-sol -To gpt-7-sol
        $lines = @(Get-Content $script:evts)
        $lines.Count | Should -Be 2
        ($lines[0] | ConvertFrom-Json).kind | Should -Be 'minor-applied'
        ($lines[1] | ConvertFrom-Json).to | Should -Be 'gpt-7-sol'
        $bytes = [System.IO.File]::ReadAllBytes($script:evts)
        ($bytes[0] -eq 0xEF) | Should -Be $false
    }
    It 'opt-in gate: absent file, empty file and wrong word all refuse; only the exact token arms' {
        (Test-ClaudishOptIn -ClaudishHome $script:dir -Token 'enabled') | Should -Be $false
        Set-Content (Join-Path $script:dir 'model-version-watch.enabled') ''
        (Test-ClaudishOptIn -ClaudishHome $script:dir -Token 'enabled') | Should -Be $false
        Set-Content (Join-Path $script:dir 'model-version-watch.enabled') 'yes'
        (Test-ClaudishOptIn -ClaudishHome $script:dir -Token 'enabled') | Should -Be $false
        Set-Content (Join-Path $script:dir 'model-version-watch.enabled') 'enabled'
        (Test-ClaudishOptIn -ClaudishHome $script:dir -Token 'enabled') | Should -Be $true
    }
}

Describe 'Test-VersionEventEmitted (#661 b - one event per fact, not one per 6h run)' {
    # Generalizes Test-RoleAliasAskEmitted to the report-only event kinds: a
    # 6h cadence re-observes the SAME pending fact every run (major-ask,
    # probe would-repin info, ineligible info) and would re-emit it forever.
    # The identifying tuple is the TRANSITION (kind, family, from, to): once
    # the operator arbitrates, the tuple changes and the new fact emits.
    BeforeAll {
        $script:dedupDir = Join-Path ([System.IO.Path]::GetTempPath()) ("mvwdedup-" + [guid]::NewGuid().ToString('N'))
        New-Item -ItemType Directory -Path $script:dedupDir -Force | Out-Null
        $script:dedupEv = Join-Path $script:dedupDir 'events.log'
        Write-VersionEvent -EventsPath $script:dedupEv -Kind major-ask -Family gpt-sol -From 'gpt-6-sol' -To 'gpt-7-sol' -Detail 'spellings: gpt-6-sol=gpt-6-sol'
        Write-VersionEvent -EventsPath $script:dedupEv -Kind info -Family swift -From 'swift-1.5' -To 'swift-1.6' -Detail 'probe would-repin'
    }
    AfterAll { Remove-Item $script:dedupDir -Recurse -Force -ErrorAction SilentlyContinue }

    It 'the same (kind, family, from, to) is a re-observation - suppressed' {
        (Test-VersionEventEmitted -EventsPath $script:dedupEv -Kind major-ask -Family gpt-sol -From 'gpt-6-sol' -To 'gpt-7-sol') | Should -Be $true
        (Test-VersionEventEmitted -EventsPath $script:dedupEv -Kind info -Family swift -From 'swift-1.5' -To 'swift-1.6') | Should -Be $true
    }
    It 'a changed tuple is a new fact - emitted' {
        (Test-VersionEventEmitted -EventsPath $script:dedupEv -Kind major-ask -Family gpt-sol -From 'gpt-6.1-sol' -To 'gpt-7-sol') | Should -Be $false
        (Test-VersionEventEmitted -EventsPath $script:dedupEv -Kind major-ask -Family gpt-sol -From 'gpt-6-sol' -To 'gpt-7.1-sol') | Should -Be $false
        (Test-VersionEventEmitted -EventsPath $script:dedupEv -Kind info -Family gpt-sol -From 'gpt-6-sol' -To 'gpt-7-sol') | Should -Be $false
    }
    It 'a missing log or a garbage line never claims a duplicate' {
        (Test-VersionEventEmitted -EventsPath (Join-Path $script:dedupDir 'nope.log') -Kind major-ask -Family gpt-sol -From 'gpt-6-sol' -To 'gpt-7-sol') | Should -Be $false
        $garb = Join-Path $script:dedupDir 'garbage.log'
        [System.IO.File]::WriteAllText($garb, "not json`n" + '{"kind":"major-ask","family":"gpt-sol","from":"gpt-6-sol","to":"gpt-7-sol"}' + "`n")
        (Test-VersionEventEmitted -EventsPath $garb -Kind major-ask -Family gpt-sol -From 'gpt-6-sol' -To 'gpt-7-sol') | Should -Be $true
    }
    It '#665 r1: two same-tuple facts on two providers are two facts — both emit on run one, neither on the rerun' {
        # The r1 finding, restated as a pin: the provider-less key swallowed the
        # SECOND provider's fact before it had ever been emitted once. Here both
        # facts share (kind, family, from, to) and differ only by provider.
        $two = Join-Path $script:dedupDir 'two-providers.log'
        $d1 = @{ EventsPath = $two; Kind = 'info'; Family = 'glm'; From = 'glm-5.3'; To = 'glm-5.3.1'; Provider = 'zai' }
        $d2 = @{ EventsPath = $two; Kind = 'info'; Family = 'glm'; From = 'glm-5.3'; To = 'glm-5.3.1'; Provider = 'glm-coding' }
        # Empty log: BOTH facts are new — 2 events on the first run.
        (Test-VersionEventEmitted @d1) | Should -Be $false
        (Test-VersionEventEmitted @d2) | Should -Be $false
        Write-VersionEvent -EventsPath $two -Kind info -Family glm -From 'glm-5.3' -To 'glm-5.3.1' -Provider 'zai' -Detail 'probe would-repin spelling zai@glm-5.3 on zai'
        Write-VersionEvent -EventsPath $two -Kind info -Family glm -From 'glm-5.3' -To 'glm-5.3.1' -Provider 'glm-coding' -Detail 'probe would-repin spelling glm-coding@glm-5.3 on glm-coding'
        # Rerun: both are now known facts — 0 new events. And each fact does
        # NOT dedup the other's provider.
        (Test-VersionEventEmitted @d1) | Should -Be $true
        (Test-VersionEventEmitted @d2) | Should -Be $true
    }
    It 'legacy lines written before the provider field existed stay facts, and never satisfy a provider-scoped query' {
        $legacy = Join-Path $script:dedupDir 'legacy.log'
        [System.IO.File]::WriteAllText($legacy, '{"ts":"2026-10-24T00:00:00.0000000Z","kind":"info","family":"glm","from":"glm-5.3","to":"glm-5.3.1","detail":"pre-#665 line"}' + "`n")
        # Same tuple, no provider in the query → the legacy fact dedups (same key: '').
        (Test-VersionEventEmitted -EventsPath $legacy -Kind info -Family glm -From 'glm-5.3' -To 'glm-5.3.1') | Should -Be $true
        # A provider-scoped query is a DIFFERENT fact — never satisfied by a legacy line.
        (Test-VersionEventEmitted -EventsPath $legacy -Kind info -Family glm -From 'glm-5.3' -To 'glm-5.3.1' -Provider 'zai') | Should -Be $false
    }
}

Describe 'Compare-RoleModelsToRouting (role-alias drift, 2026-10-05, reworked CR c.5993885265)' {
    # The drift this hunts: routing repinned to a newer MINOR while
    # CLAUDE_FAILOVER_ROLE_MODELS kept the older spelling. parseRoleAliases
    # matches a lowercased SUBSTRING, so the old pattern does NOT cover the new
    # id and a client naming the current id gets no cascade at all.
    #
    # CRITICAL (CR #344): the proxy derives the role from the CLIENT-REQUESTED
    # name (keywords first, then aliases, first match wins, invalid-role
    # entries skipped at parse). The pre-CR detector iterated routing TARGETS
    # instead; every C-case below was replayed by the coordinator against the
    # real module next to a TS port of the resolution, and each is pinned here.
    BeforeAll {
        $script:routing = [pscustomobject]@{
            'gpt-6-sol'   = @('cx@gpt-6.1-sol')   # spelling old, served id NEW
            'gpt-5.6-sol' = @('cx@gpt-6.1-sol')
            'gpt-6.1-sol' = @('cx@gpt-6.1-sol')
            'gpt-6-astra' = @('cx@gpt-6-astra')
            'glm-5.3'     = @('gc@glm-5.3')
        }
        # The live hub value on 2026-10-05, BEFORE the fix.
        $script:staleRoles = 'glm-5.2:sonnet,glm-5.3:sonnet,minimax-m3:haiku,gpt-6-sol:opus,gpt-5.6-sol:opus,gpt-6-astra:fable'
        $script:aliasDir = Join-Path ([System.IO.Path]::GetTempPath()) ("mvalias-" + [guid]::NewGuid().ToString('N'))
        New-Item -ItemType Directory -Path $script:aliasDir -Force | Out-Null
        # Build the file path HERE, not inside the It: under Pester 6 a
        # Describe's BeforeAll and its It blocks do not share the same script
        # scope for a variable first assigned inside an It, so a path made in
        # the It reached Write-VersionEvent as $null and the assert then read an
        # empty file (measured; the file header warns about exactly this shape
        # for fixtures, it applies to paths too).
        $script:aliasEv = Join-Path $script:aliasDir 'evt-alias.log'
    }
    It 'THE INCIDENT: gpt-6-sol does not cover gpt-6.1-sol (substring semantics) - drift reported with a concrete suggestion' {
        $d = @(Compare-RoleModelsToRouting -Routing $script:routing -RoleModels $script:staleRoles)
        $ids = @($d | ForEach-Object { $_.Id })
        ($ids -contains 'gpt-6.1-sol') | Should -Be $true
        $row = @($d | Where-Object { $_.Id -eq 'gpt-6.1-sol' })[0]
        $row.Family | Should -Be 'gpt-sol'
        # Role inherited from the family's existing alias (gpt-6-sol:opus)
        $row.Suggested | Should -Be 'gpt-6.1-sol:opus'
    }
    It 'POSITIVE CONTROL: adding the exact suggested alias silences it' {
        $fixed = $script:staleRoles + ',gpt-6.1-sol:opus'
        $d = @(Compare-RoleModelsToRouting -Routing $script:routing -RoleModels $fixed)
        (@($d | Where-Object { $_.Id -eq 'gpt-6.1-sol' }).Count) | Should -Be 0
    }
    It 'C1: an alias with an INVALID role does not exist for the proxy either - the drift is still reported' {
        # 'gpt-6.1-sol:opsu' is skipped at parse (role not in opus/sonnet/haiku/
        # fable), exactly like parseRoleAliases logs-and-skips, so the key is
        # uncovered and the family (gpt-6-sol:opus) suggests the fix.
        $r = [pscustomobject]@{ 'gpt-6.1-sol' = @('cx@gpt-6.1-sol') }
        $d = @(Compare-RoleModelsToRouting -Routing $r -RoleModels 'gpt-6-sol:opus,gpt-6.1-sol:opsu')
        (@($d | Where-Object { $_.Id -eq 'gpt-6.1-sol' }).Count) | Should -Be 1
        (@($d | Where-Object { $_.Id -eq 'gpt-6.1-sol' })[0].Suggested) | Should -Be 'gpt-6.1-sol:opus'
    }
    It 'C2: coverage of the routing TARGET never covers the requested NAME (drift behind a remap)' {
        # Key gpt-6.1-sol remapped to cx@gpt-6-sol; the alias covers only the
        # target spelling. A client naming the KEY still resolves to null.
        $r = [pscustomobject]@{ 'gpt-6.1-sol' = @('cx@gpt-6-sol') }
        $d = @(Compare-RoleModelsToRouting -Routing $r -RoleModels 'gpt-6-sol:opus')
        (@($d | Where-Object { $_.Id -eq 'gpt-6.1-sol' }).Count) | Should -Be 1
    }
    It 'C3: a keyword-bearing NAME has a role regardless of where it routes - never a drift, never the wrong suggestion' {
        # claude-haiku-4-5 aimed at gc@glm-4.7: roleFromModelName says haiku by
        # keyword. The pre-CR detector suggested glm-4.7:sonnet from the target.
        $r = [pscustomobject]@{ 'claude-haiku-4-5' = @('gc@glm-4.7') }
        (@(Compare-RoleModelsToRouting -Routing $r -RoleModels 'glm-5.3:sonnet').Count) | Should -Be 0
    }
    It 'C4: a provider-only routing entry (value with no model) is judged on its KEY' {
        $r = [pscustomobject]@{ 'glm-5.1' = @('gc') }
        $d = @(Compare-RoleModelsToRouting -Routing $r -RoleModels 'glm-5.3:sonnet')
        (@($d | Where-Object { $_.Id -eq 'glm-5.1' }).Count) | Should -Be 1
        (@($d | Where-Object { $_.Id -eq 'glm-5.1' })[0].Suggested) | Should -Be 'glm-5.1:sonnet'
    }
    It 'C6: the suggested role comes from the FIRST family alias in ROLE_MODELS order - deterministic under both interpreters' {
        # gpt-6-sol:opus first, gpt-5.6-sol:sonnet second: same family, the
        # suggestion must be opus whatever the hashtable iteration order does.
        $r = [pscustomobject]@{ 'gpt-6.1-sol' = @('cx@gpt-6.1-sol') }
        $d = @(Compare-RoleModelsToRouting -Routing $r -RoleModels 'gpt-6-sol:opus,gpt-5.6-sol:sonnet')
        $d[0].Suggested | Should -Be 'gpt-6.1-sol:opus'
    }
    It 'C7: a provider-prefixed pattern matches only a provider-prefixed name - no drift either way' {
        # The proxy resolves a client naming cx@gpt-6.1-sol to opus via the
        # prefixed pattern; a client naming the bare id resolves to null and
        # gets the family suggestion. Both halves pinned.
        $r = [pscustomobject]@{
            'cx@gpt-6.1-sol' = @('cx@gpt-6.1-sol')
            'gpt-6.1-sol'    = @('cx@gpt-6.1-sol')
        }
        $d = @(Compare-RoleModelsToRouting -Routing $r -RoleModels 'cx@gpt-6.1-sol:opus')
        (@($d | ForEach-Object { $_.Id }) -join ',') | Should -Be 'gpt-6.1-sol'
        $d[0].Suggested | Should -Be 'gpt-6.1-sol:opus'
    }
    It 'duplicate pattern keeps the FIRST entry (roleFromModelName returns on first match)' {
        # glm-5.2 twice with different roles: the family suggestion for a new
        # member must come from the first (sonnet), not the last (haiku).
        $r = [pscustomobject]@{ 'glm-9.9' = @('gc@glm-9.9') }
        $d = @(Compare-RoleModelsToRouting -Routing $r -RoleModels 'glm-5.2:sonnet,glm-5.2:haiku')
        $d[0].Suggested | Should -Be 'glm-9.9:sonnet'
    }
    It 'says nothing about families the alias table does not track (no invented work)' {
        # Untracked AND versioned (llama): silent even though it is a real
        # family shape - the table does not intend to cover it.
        $r = [pscustomobject]@{ 'llama-4.9' = @('ll@llama-4.9') }
        (@(Compare-RoleModelsToRouting -Routing $r -RoleModels $script:staleRoles).Count) | Should -Be 0
        # Unversioned alias shape (mistral-*-latest): silent, never a crash.
        $r2 = [pscustomobject]@{ 'mistral-medium-latest' = @('mm@mistral-medium-latest') }
        (@(Compare-RoleModelsToRouting -Routing $r2 -RoleModels $script:staleRoles).Count) | Should -Be 0
    }
    It 'substring coverage: a pattern covers LONGER names that contain it (glm-5.3 covers glm-5.3-flash)' {
        # The live routing has glm-5.3-flash as its own key; the proxy covers it
        # through the glm-5.3 pattern. An exact-equality or reversed-inclusion
        # rewrite of the match would report a false drift here (CR M2/M3).
        $r = [pscustomobject]@{ 'glm-5.3-flash' = @('gc@glm-5.3-flash') }
        (@(Compare-RoleModelsToRouting -Routing $r -RoleModels 'glm-5.3:sonnet').Count) | Should -Be 0
    }
    It 'keyword precedence holds even when the keyword-bearing family IS tracked (no false drift)' {
        # Keywords win BEFORE aliases (roleFromModelName), so a name carrying
        # 'sonnet' has a role whatever the family alias says — silent. The
        # family here IS tracked (pattern glm-5.2-sonnet versions to the same
        # glm-sonnet family as the key), so removing the keyword block turns
        # this into a FALSE drift row (CR C3) — the pin is not vacuous.
        $r = [pscustomobject]@{ 'glm-5.3-sonnet' = @('gc@glm-5.3-sonnet') }
        (@(Compare-RoleModelsToRouting -Routing $r -RoleModels 'glm-5.2-sonnet:haiku').Count) | Should -Be 0
    }
    It 'matching is case-insensitive on both sides (MiniMax-M3 key vs minimax-m3 pattern)' {
        # parseRoleAliases lowercases the pattern and roleFromModelName the
        # requested name; the live routing key is spelled MiniMax-M3 (CR M5).
        $r = [pscustomobject]@{ 'MiniMax-M3' = @('mmc@MiniMax-M3') }
        (@(Compare-RoleModelsToRouting -Routing $r -RoleModels 'minimax-m3:haiku').Count) | Should -Be 0
    }
    It 'CR c.6005492851 M2: a pattern that is a substring WITHOUT the family prefix still covers the name (substring, not equality)' {
        # The two fixtures the re-review refuted as "non-constructible". The
        # proxy covers gpt-6.1-sol here via requested.toLowerCase().includes
        # ('6.1-sol'). Under the equality mutant ($low -eq $a.Pattern) neither
        # 'gpt-6-sol' nor '6.1-sol' EQUALS the key, the family guard does not
        # save it (gpt-sol is tracked by gpt-6-sol) and a FALSE drift row gets
        # through — replayed by the coordinator on both interpreters.
        $r = [pscustomobject]@{ 'gpt-6.1-sol' = @('cx@gpt-6.1-sol') }
        (@(Compare-RoleModelsToRouting -Routing $r -RoleModels 'gpt-6-sol:opus,6.1-sol:opus').Count) | Should -Be 0
    }
    It 'CR c.6005492851 M5: an UPPERCASE routing key is covered by the lowercase alias (the key is lowercased BEFORE matching)' {
        # Under the no-lowercase mutant ($low = $key) the .Contains comparisons
        # turn case-sensitive, 'GPT-6.1-SOL' matches neither alias pattern, and
        # the tracked family lets a FALSE drift ('GPT-6.1-SOL:opus') through.
        $r = [pscustomobject]@{ 'GPT-6.1-SOL' = @('cx@gpt-6.1-sol') }
        (@(Compare-RoleModelsToRouting -Routing $r -RoleModels 'gpt-6-sol:opus,gpt-6.1-sol:opus').Count) | Should -Be 0
    }
    It 'reports once per family member, not once per spelling (3 spellings of one id -> 1 row)' {
        $d = @(Compare-RoleModelsToRouting -Routing $script:routing -RoleModels $script:staleRoles)
        (@($d | Where-Object { $_.Id -eq 'gpt-6.1-sol' }).Count) | Should -Be 1
    }
    It 'unreadable/empty alias string is not a drift signal (fail safe, never a false report)' {
        (@(Compare-RoleModelsToRouting -Routing $script:routing -RoleModels '').Count) | Should -Be 0
        (@(Compare-RoleModelsToRouting -Routing $script:routing -RoleModels ',:,:bogus,').Count) | Should -Be 0
    }
    It 'a pattern covering an unrelated id does not silence a gap (each id judged on its own substring)' {
        # 'glm-5.3:sonnet' must not be read as covering anything but glm-5.3.
        $r = [pscustomobject]@{ 'glm-5.4' = @('gc@glm-5.4') }
        $roles = 'glm-5.3:sonnet'
        (@(Compare-RoleModelsToRouting -Routing $r -RoleModels $roles).Count) | Should -Be 1
    }
    It 'role-alias-ask is an accepted event kind (consumer parity with major-ask)' {
        Write-VersionEvent -EventsPath $script:aliasEv -Kind role-alias-ask -Family gpt-sol -From 'gpt-6.1-sol:opus' -To 'gpt-6.1-sol' -Detail 'suggest gpt-6.1-sol:opus'
        # @() is load-bearing: Get-Content on a ONE-LINE file returns a STRING,
        # and indexing a string yields its first character ('{'), which
        # ConvertFrom-Json reports as "Unexpected end when reading JSON" - a
        # misleading failure that costs a debug cycle. The sibling block gets
        # away with (Get-Content ...)[0] only because it writes TWO lines.
        (@(Get-Content $script:aliasEv)[0] | ConvertFrom-Json).kind | Should -Be 'role-alias-ask'
    }
    It 'Test-RoleAliasAskEmitted dedupes by (id, suggested) - one ask per hole, not two per 6h run' {
        (Test-RoleAliasAskEmitted -EventsPath $script:aliasEv -Id 'gpt-6.1-sol' -Suggested 'gpt-6.1-sol:opus') | Should -Be $true
        # A DIFFERENT suggestion for the same id is a new question.
        (Test-RoleAliasAskEmitted -EventsPath $script:aliasEv -Id 'gpt-6.1-sol' -Suggested 'gpt-6.1-sol:sonnet') | Should -Be $false
        # Another id is a different hole.
        (Test-RoleAliasAskEmitted -EventsPath $script:aliasEv -Id 'glm-5.1' -Suggested 'glm-5.1:sonnet') | Should -Be $false
        # Absent log: nothing emitted yet.
        (Test-RoleAliasAskEmitted -EventsPath (Join-Path $script:aliasDir 'nope.log') -Id 'x' -Suggested 'x:opus') | Should -Be $false
    }
}

Describe 'Invoke-DrainDetachedRestart (#352) — the drain child is launched through the drain''s own -Detach, and the OUTCOME is logged' {
    # The defect was BETWEEN Start-Process and the child's parameter binding:
    # an unquoted -Reason value split at the first space, every further word
    # bound positionally, `(old` failed to convert for [int]$MaxWaitSec and
    # the child died at binding with stderr uncaptured — the log said
    # "launching" while no restart ever ran. A unit test of the argument list
    # cannot see that; these fixtures run the REAL chain (powershell.exe ->
    # module function -> powershell.exe fixture drain), each fixture carrying
    # the REAL drain param() block (bounded subset — copy-only fidelity, so a
    # pin would go red if the module function name or invocation form moved).
    # CR #377 adds the home question to the same chain: the fixture's
    # -ClaudishHome/-LogPath defaults are EMPTY, so a module that stops
    # forwarding either is caught by value, not by presence.
    BeforeAll {
        $script:detachFixDir = Join-Path ([System.IO.Path]::GetTempPath()) ("mvw-detach-{0}" -f ([guid]::NewGuid().ToString('N').Substring(0, 8)))
        New-Item -ItemType Directory $script:detachFixDir -Force | Out-Null
        $global:MVWDetach = @{ Log = @(); Events = @() }
        # The PRODUCTION Reason (runner line: prefix + restartWhy joined by
        # ';', each family 'name: old id(s) retired: id,id') — colons, commas,
        # semicolons, TWO families and TWO ids, the shapes that died at
        # binding pre-#352 and that a bare-prefix pin would never exercise.
        $script:prodReason = 'model-version-watch minor repin (old id retired): openai: old id(s) retired: gpt-6-sol,gpt-6-astra; glm: old id(s) retired: glm-5.2'
        # Sentinel home — deliberately NOT any real profile dir: the fixture
        # compares by VALUE, so a dropped forward fails even though the real
        # drain would have happily resolved $env:USERPROFILE\.claudish.
        $script:detachHome = 'C:\MVWWatchHome'
        $script:detachLog = 'C:\MVWWatchHome\drain.log'
        # The drain's real param(), trimmed to the params the watch can reach,
        # with EXACTLY those names/types — the binding defect the pins
        # reproduce lives there (fix fixtures are prefixed SB- to never
        # collide with the module's imported function names).
        $script:drainParamSubset = @'
param(
    [string]$ContainerName = "claudish-proxy",
    [int]$MaxWaitSec = 600,
    [string]$Reason = "manual",
    [string]$ClaudishHome = "",
    [string]$LogPath = "",
    [switch]$Detach
)
'@
        Set-Content -LiteralPath (Join-Path $script:detachFixDir 'fixture-drain.ps1') -Encoding UTF8 -Value @"
$script:drainParamSubset
# fixture: exits 0 only when -Detach reached us, the Reason is the PRODUCTION
# form, and BOTH home params carry the caller's values (unquoted, the binding
# above DIES before any of this runs - that WAS #352)
if (-not `$Detach) { Write-Error 'FIXTURE: -Detach missing' ; exit 7 }
if (`$Reason -ne '$($script:prodReason)') { Write-Error "FIXTURE: mangled Reason: <`$Reason>" ; exit 8 }
if (`$ClaudishHome -ne '$($script:detachHome)') { Write-Error "FIXTURE: ClaudishHome not forwarded: <`$ClaudishHome>" ; exit 9 }
if (`$LogPath -ne '$($script:detachLog)') { Write-Error "FIXTURE: LogPath not forwarded: <`$LogPath>" ; exit 9 }
'[DrainDetach] child PID 4242 alive — START pid 4242 line present in fixture.log'
exit 0
"@
        Set-Content -LiteralPath (Join-Path $script:detachFixDir 'fixture-drain-exit3.ps1') -Encoding UTF8 -Value @"
$script:drainParamSubset
# fixture: simulate a launch failure INSIDE -Detach (rc=3, relaunch safe)
'[DrainDetach] child PID 4243 EXITED rc=1 — launch FAILED — stderr evidence: fixture.err'
exit 3
"@
        Set-Content -LiteralPath (Join-Path $script:detachFixDir 'fixture-drain-exit4.ps1') -Encoding UTF8 -Value @"
$script:drainParamSubset
# fixture: simulate the mute-child window (rc=4, do NOT relaunch)
'[DrainDetach] child PID 4244 still running but wrote no START line within 45s — do NOT relaunch'
exit 4
"@
    }
    BeforeEach {
        $global:MVWDetach.Log = @()
        $global:MVWDetach.Events = @()
    }
    AfterAll {
        Remove-Item -LiteralPath $script:detachFixDir -Recurse -Force -ErrorAction SilentlyContinue
        Remove-Variable -Name MVWDetach -Scope Global -ErrorAction SilentlyContinue
    }

    It 'the real entry point: -Detach forwarded, PRODUCTION Reason (two families, two ids, colons/commas/semicolons) SURVIVES binding, exit 0 -> info event' {
        $drain = Join-Path $script:detachFixDir 'fixture-drain.ps1'
        $rc = Invoke-DrainDetachedRestart -DrainScript $drain `
            -Reason $script:prodReason `
            -ClaudishHome $script:detachHome `
            -LogPath $script:detachLog `
            -Log { param($m) $global:MVWDetach.Log += $m } `
            -WriteEvent { param($k, $f, $d) $global:MVWDetach.Events += (@{ kind = $k; family = $f; detail = $d }) }
        $rc | Should -Be 0
        ($global:MVWDetach.Events.Count) | Should -Be 1
        ($global:MVWDetach.Events[0].kind) | Should -Be 'info'
        ($global:MVWDetach.Events[0].family) | Should -Be 'reload'
        ($global:MVWDetach.Events[0].detail) | Should -Match 'exit 0'
        # the info event NAMES the drain.log the operator must poll (CR #377:
        # under another account that file is not $env:USERPROFILE's)
        ($global:MVWDetach.Events[0].detail) | Should -Match ([regex]::Escape($script:detachLog))
        # the outcome was LOGGED, not just attempted (issue #352's demand)
        (@($global:MVWDetach.Log) -match 'child alive').Count | Should -Be 1
        # the drain's own output was relayed to the caller's log
        (@($global:MVWDetach.Log) -match '\[drain-detach\]').Count | Should -BeGreaterOrEqual 1
    }

    It 'the drain runs in the WATCH home, not its own $env:USERPROFILE default (CR #377): both home params forwarded BY VALUE' {
        # Distinct sentinel values: if the module ever drops -ClaudishHome or
        # -LogPath from the invocation, the fixture's own EMPTY defaults see
        # something else and it exits 9 — rc lands in the default branch, the
        # event is an error, and this pin goes red. (The real drain resolves
        # `$env:USERPROFILE\.claudish` when not told otherwise — under a
        # SYSTEM task that is a different directory, and probe URL, freeze
        # consent, drain.log and detach captures all follow it there.)
        $drain = Join-Path $script:detachFixDir 'fixture-drain.ps1'
        $rc = Invoke-DrainDetachedRestart -DrainScript $drain `
            -Reason $script:prodReason `
            -ClaudishHome $script:detachHome `
            -LogPath $script:detachLog `
            -Log { param($m) $global:MVWDetach.Log += $m } `
            -WriteEvent { param($k, $f, $d) $global:MVWDetach.Events += (@{ kind = $k; family = $f; detail = $d }) }
        $rc | Should -Be 0
        ($global:MVWDetach.Events[0].kind) | Should -Be 'info'
        (@($global:MVWDetach.Log) -match 'not forwarded').Count | Should -Be 0
        (@($global:MVWDetach.Log) -match 'unexpected exit code').Count | Should -Be 0
    }

    It 'exit 3 (launch failed) -> ERROR event naming the failure and that a relaunch is safe' {
        $drain = Join-Path $script:detachFixDir 'fixture-drain-exit3.ps1'
        $rc = Invoke-DrainDetachedRestart -DrainScript $drain `
            -Reason $script:prodReason `
            -ClaudishHome $script:detachHome `
            -LogPath $script:detachLog `
            -Log { param($m) $global:MVWDetach.Log += $m } `
            -WriteEvent { param($k, $f, $d) $global:MVWDetach.Events += (@{ kind = $k; family = $f; detail = $d }) }
        $rc | Should -Be 3
        ($global:MVWDetach.Events[0].kind) | Should -Be 'error'
        ($global:MVWDetach.Events[0].detail) | Should -Match 'FAILED.*exit 3'
        ($global:MVWDetach.Events[0].detail) | Should -Match 'relaunch safe'
        (@($global:MVWDetach.Log) -match 'launch FAILED .*exit 3').Count | Should -Be 1
    }

    It 'exit 4 (mute child) -> ERROR event forbidding a relaunch' {
        $drain = Join-Path $script:detachFixDir 'fixture-drain-exit4.ps1'
        $rc = Invoke-DrainDetachedRestart -DrainScript $drain `
            -Reason $script:prodReason `
            -ClaudishHome $script:detachHome `
            -LogPath $script:detachLog `
            -Log { param($m) $global:MVWDetach.Log += $m } `
            -WriteEvent { param($k, $f, $d) $global:MVWDetach.Events += (@{ kind = $k; family = $f; detail = $d }) }
        $rc | Should -Be 4
        ($global:MVWDetach.Events[0].kind) | Should -Be 'error'
        ($global:MVWDetach.Events[0].detail) | Should -Match 'do NOT relaunch'
        (@($global:MVWDetach.Log) -match 'MUTE').Count | Should -Be 1
    }

    It 'runner wiring: the inline unquoted Start-Process launch is GONE, -Detach invoked through the module function WITH both home params' {
        $text = Get-Content -LiteralPath $script:RunnerPath -Raw
        $text | Should -Not -Match 'Start-Process powershell'
        $text | Should -Match 'Invoke-DrainDetachedRestart -DrainScript \$DrainScript'
        # no bare -Reason array element left behind by the old call
        $text | Should -Not -Match "'-Reason', 'model-version-watch minor repin \(old id retired\)'"
        # the runner forwards its OWN $ClaudishHome and derives LogPath from
        # it — never lets the drain fall back to $env:USERPROFILE (CR #377)
        $text | Should -Match '-ClaudishHome \$ClaudishHome'
        $text | Should -Match '-LogPath \(Join-Path \$ClaudishHome ''drain\.log''\)'
    }
}

Describe 'Get-RoutingCoverage (#635 AC 1 — the watch states what it cannot see)' {
    BeforeAll {
        # Fixture chosen to DISCRIMINATE units: cx@ carries 3 targets across 2
        # keys, so counting keys instead of targets yields 2 instead of 3 and
        # the pins go red. A one-target-per-key fixture would pass both ways.
        $script:covRouting = [pscustomobject]@{}
        Add-Member -InputObject $script:covRouting -NotePropertyName 'a' -NotePropertyValue @('cx@gpt-6.1-sol', 'cx@gpt-6-sol')
        Add-Member -InputObject $script:covRouting -NotePropertyName 'b' -NotePropertyValue @('cx@gpt-6.1-sol', 'gc@glm-5.3')
        Add-Member -InputObject $script:covRouting -NotePropertyName 'c' -NotePropertyValue @('gc@glm-5.3')
        Add-Member -InputObject $script:covRouting -NotePropertyName 'd' -NotePropertyValue @('gpt-6.1-sol')
        Add-Member -InputObject $script:covRouting -NotePropertyName 'e' -NotePropertyValue @('frognano')
        Add-Member -InputObject $script:covRouting -NotePropertyName 'f' -NotePropertyValue @('@broken')
        $script:cov = Get-RoutingCoverage -Routing $script:covRouting -WatchedProviders @('cx@', 'codex@')
    }

    It 'counts entries (keys) and targets separately — 6 keys, 8 targets here' {
        $script:cov.Entries | Should -Be 6
        $script:cov.Targets | Should -Be 8
    }

    It 'counts a watched provider per TARGET, not per key (cx@ = 3 targets over 2 keys)' {
        $script:cov.WatchedRoutes | Should -Be 3
        $script:cov.WatchedPrefixes | Should -Be 1
    }

    It 'reports the invisible remainder against the target count' {
        $script:cov.InvisibleRoutes | Should -Be 5
    }

    It 'buckets every prefix with its own target count' {
        $gc = @($script:cov.ByPrefix | Where-Object { $_.Prefix -eq 'gc@' })[0]
        $gc.Routes | Should -Be 2
        $gc.Watched | Should -Be $false
    }

    It 'buckets a no-@ target as (unprefixed) — bare id and provider-only are NOT told apart on purpose' {
        $un = @($script:cov.ByPrefix | Where-Object { $_.Prefix -eq '(unprefixed)' })[0]
        $un.Routes | Should -Be 2
        $un.Watched | Should -Be $false
    }

    It 'counts a malformed @target in Targets but assigns it no prefix' {
        $assigned = 0
        foreach ($p in @($script:cov.ByPrefix)) { $assigned += $p.Routes }
        $assigned | Should -Be 7          # 8 targets minus the malformed one
        $script:cov.Targets | Should -Be 8
    }

    It 'degrades to zeros on a null routing — never throws' {
        $empty = Get-RoutingCoverage -Routing $null
        $empty.Entries | Should -Be 0
        $empty.Targets | Should -Be 0
        $empty.WatchedRoutes | Should -Be 0
        $empty.InvisibleRoutes | Should -Be 0
        (@($empty.ByPrefix).Count) | Should -Be 0
    }

    It 'formats a line that NAMES its unit and lists the invisible prefixes with their counts' {
        $line = Format-RoutingCoverageLine -Coverage $script:cov
        $line | Should -Match '^\[coverage\] version watch sees 1/3 providers'
        $line | Should -Match '3/8 routing targets'
        $line | Should -Match '6 entries'
        $line | Should -Match 'gc@ 2'
        $line | Should -Match '\(unprefixed\) 2'
    }

    It 'says "none" when every prefix in use is watched (no empty tail)' {
        $all = Get-RoutingCoverage -Routing $script:covRouting -WatchedProviders @('cx@', 'gc@', '(unprefixed)')
        $line = Format-RoutingCoverageLine -Coverage $all
        $line | Should -Match '3/3 providers'
        $line | Should -Match 'invisible: none'
    }

    It 'runner wiring: the coverage line is emitted before every network exit' {
        $text = Get-Content -LiteralPath $script:RunnerPath -Raw
        $text | Should -Match 'Get-RoutingCoverage -Routing \$config\.routing'
        $text | Should -Match 'Format-RoutingCoverageLine'
        # positioned ahead of the section that owns the network calls and its
        # three `exit 0` paths
        $covAt = $text.IndexOf('Format-RoutingCoverageLine')
        $netAt = $text.IndexOf('--- 3. Available versions')
        $covAt | Should -BeGreaterThan 0
        $netAt | Should -BeGreaterThan 0
        $covAt | Should -BeLessThan $netAt
        # one definition only — the diff and the line must not drift apart
        ([regex]::Matches($text, "(?m)^\`$watchedProviders = @\(")).Count | Should -Be 1
    }
}

Describe 'Get-BuiltinProbeSurfaces (#892 - the authored table, read by both the CLI and this module)' {
    It 'reads the shipped table: gc/ds/mmc with the URLs the CLI itself uses' {
        $t = Get-BuiltinProbeSurfaces
        $t.Count | Should -Be 3
        @($t.Keys) -contains 'gc' | Should -BeTrue
        @($t.Keys) -contains 'ds' | Should -BeTrue
        @($t.Keys) -contains 'mmc' | Should -BeTrue
        $t['ds'].BaseUrl | Should -Be 'https://api.deepseek.com'
        $t['ds'].ApiPath | Should -Be '/v1/chat/completions'
        $t['gc'].BaseUrl | Should -Be 'https://api.z.ai'
        @($t['gc'].KeyEnvAliases) -contains 'ZAI_CODING_API_KEY' | Should -BeTrue
    }

    It 'a missing file is an empty table, not a throw — the report degrades, never dies' {
        $t = Get-BuiltinProbeSurfaces -Path 'C:\definitely\not\here\builtin-probe-surfaces.json'
        $t.Count | Should -Be 0
    }

    It 'a garbage file is an empty table too (never an incident on a scheduled watch)' {
        $junk = Join-Path $TestDrive 'junk.json'
        Set-Content -LiteralPath $junk -Value '{ this is not json'
        $t = Get-BuiltinProbeSurfaces -Path $junk
        $t.Count | Should -Be 0
    }
}

Describe 'Get-ModelsUrl / Get-ProviderProbeTargets (#635 AC 2 - what this seat can probe)' {
    BeforeAll {
        # A routing surface shaped like the hub's, plus the two custom-endpoint
        # shapes the config actually carries (simple url + ${VAR}, complex
        # baseUrl + apiPath).
        $script:routing = [pscustomobject]@{
            'glm-5.3'           = @('gc@glm-5.3')
            'deepseek-v4-flash' = @('ds@deepseek-v4-flash', 'qwen-token-plan@deepseek-v4.1-flash')
            'swift-1.5-27b'     = @('vllm-myia@swift-1.5-27b')
            'MiniMax-M3'        = @('mmc@MiniMax-M3')
            'gpt-6.1-sol'       = @('cx@gpt-6.1-sol')
            'bare-model'        = @('bare-model')
        }
        $script:endpoints = [pscustomobject]@{
            'vllm-myia'       = [pscustomobject]@{ kind = 'simple'; url = 'http://h:5002/v1'; apiKey = '${VLLM_API_KEY}' }
            'qwen-token-plan' = [pscustomobject]@{
                kind = 'complex'; baseUrl = 'https://qwen.example'; apiPath = '/v1/messages'
                apiKey = '${QWEN_TOKEN_PLAN_API_KEY}'; authScheme = 'x-api-key'
            }
        }
    }

    It 'derives the catalogue URL the same way the proxy does' {
        Get-ModelsUrl -BaseUrl 'http://127.0.0.1:5002/v1' -ApiPath '/chat/completions' | Should -Be 'http://127.0.0.1:5002/v1/models'
        Get-ModelsUrl -BaseUrl 'http://h:8000/' -ApiPath '/v1/chat/completions' | Should -Be 'http://h:8000/v1/models'
        Get-ModelsUrl -BaseUrl 'https://qwen.example' -ApiPath '/v1/messages' | Should -Be 'https://qwen.example/v1/models'
        # No recognisable terminal segment: the OpenAI convention, never a guess
        Get-ModelsUrl -BaseUrl 'http://host/api' -ApiPath '/custom/chat' | Should -Be 'http://host/api/v1/models'
    }

    It 'classifies every prefix in routing exactly once, and never invents a builtin URL' {
        # #892 — with NO builtin table passed, the builtins keep today's blind
        # spot. The table is opt-in per call, so a seat without the authored
        # file behaves exactly as before (and says so).
        $t = Get-ProviderProbeTargets -Routing $script:routing -CustomEndpoints $script:endpoints -BuiltinSurfaces @{}
        @($t).Count | Should -Be 6   # gc@ ds@ qwen-token-plan@ vllm-myia@ mmc@ cx@  (bare model ignored)
        @($t | Where-Object { $_.Prefix -eq 'vllm-myia@' })[0].Probeable | Should -BeTrue
        @($t | Where-Object { $_.Prefix -eq 'qwen-token-plan@' })[0].Url | Should -Be 'https://qwen.example/v1/models'
        @($t | Where-Object { $_.Prefix -eq 'qwen-token-plan@' })[0].KeyName | Should -Be 'QWEN_TOKEN_PLAN_API_KEY'
        # cx@ is the OAuth path - reported as such, not as a gap
        @($t | Where-Object { $_.Prefix -eq 'cx@' })[0].Kind | Should -Be 'oauth'
        # gc@/ds@/mmc@ have no surface in this config: reported, never given a URL
        foreach ($p in @('gc@', 'ds@', 'mmc@')) {
            $one = @($t | Where-Object { $_.Prefix -eq $p })[0]
            $one.Probeable | Should -BeFalse
            $one.Url | Should -BeNullOrEmpty
            $one.Reason | Should -Match 'no probe surface'
        }
    }

    It 'probes a builtin prefix when the authored table names it (#892)' {
        # gc@/ds@/mmc@ are no longer a blind spot: the ONE authored table
        # (packages/cli/src/providers/builtin-probe-surfaces.json, read by the
        # CLI too) gives the watcher a real catalogue URL.
        $surfaces = @{
            'gc' = @{ BaseUrl = 'https://api.z.ai'; ApiPath = '/api/coding/paas/v4/chat/completions'; AuthScheme = 'bearer'; KeyEnv = 'GLM_CODING_API_KEY'; KeyEnvAliases = @('ZAI_CODING_API_KEY') }
            'ds' = @{ BaseUrl = 'https://api.deepseek.com'; ApiPath = '/v1/chat/completions'; AuthScheme = 'bearer'; KeyEnv = 'DEEPSEEK_API_KEY'; KeyEnvAliases = @() }
        }
        $t = @(Get-ProviderProbeTargets -Routing $script:routing -CustomEndpoints $script:endpoints -BuiltinSurfaces $surfaces)
        $byP = @{}
        foreach ($x in $t) { $byP[$x.Prefix] = $x }
        $byP['gc@'].Probeable | Should -BeTrue
        $byP['gc@'].Kind | Should -Be 'builtin'
        $byP['gc@'].Url | Should -Be 'https://api.z.ai/api/coding/paas/v4/models'
        $byP['gc@'].KeyName | Should -Be 'GLM_CODING_API_KEY'
        @($byP['gc@'].KeyNames).Count | Should -Be 2
        $byP['ds@'].Url | Should -Be 'https://api.deepseek.com/v1/models'
        # mmc@ is absent from the table: it keeps the honest reason
        $byP['mmc@'].Probeable | Should -BeFalse
        $byP['mmc@'].Reason | Should -Match 'no probe surface'
    }

    It 'carries the auth scheme and extra headers the proxy transport would use (#661 a)' {
        # Defaults mirror custom-endpoints-loader.ts: the WIRE decides — openai
        # 'bearer' (hardcoded there), anthropic 'x-api-key' — and an explicit
        # authScheme always wins. Only complex entries may carry headers.
        $rt = [pscustomobject]@{
            'm1' = @('simple-oai@m1')
            'm2' = @('simple-ant@m2')
            'm3' = @('complex-oai@m3')
            'm4' = @('complex-ant-default@m4')
            'm5' = @('complex-explicit@m5')
        }
        $eps = [pscustomobject]@{
            'simple-oai'          = [pscustomobject]@{ kind = 'simple'; url = 'http://a/v1'; apiKey = '${A}' }
            'simple-ant'          = [pscustomobject]@{ kind = 'simple'; url = 'http://b/v1'; apiKey = '${B}'; format = 'anthropic' }
            'complex-oai'         = [pscustomobject]@{ kind = 'complex'; baseUrl = 'http://c'; apiPath = '/v1/chat/completions'; apiKey = '${C}'; transport = 'openai'; headers = [pscustomobject]@{ 'X-Org' = 'org1' } }
            'complex-ant-default' = [pscustomobject]@{ kind = 'complex'; baseUrl = 'http://d'; apiPath = '/v1/messages'; apiKey = '${D}'; transport = 'anthropic' }
            'complex-explicit'    = [pscustomobject]@{ kind = 'complex'; baseUrl = 'http://e'; apiPath = '/v1/messages'; apiKey = '${E}'; transport = 'anthropic'; authScheme = 'bearer' }
        }
        $t = Get-ProviderProbeTargets -Routing $rt -CustomEndpoints $eps
        $byP = @{}
        foreach ($x in @($t)) { $byP[$x.Prefix] = $x }
        $byP['simple-oai@'].AuthScheme | Should -Be 'bearer'            # no format declared: openai default
        $byP['simple-ant@'].AuthScheme | Should -Be 'x-api-key'        # format anthropic
        $byP['complex-oai@'].AuthScheme | Should -Be 'bearer'          # transport openai
        $byP['complex-oai@'].ExtraHeaders.'X-Org' | Should -Be 'org1'
        $byP['complex-ant-default@'].AuthScheme | Should -Be 'x-api-key'   # transport anthropic, nothing explicit
        $byP['complex-ant-default@'].ExtraHeaders | Should -BeNullOrEmpty  # no headers declared
        $byP['complex-explicit@'].AuthScheme | Should -Be 'bearer'         # explicit beats the wire default
        $byP['simple-oai@'].ExtraHeaders | Should -BeNullOrEmpty           # simple entries carry no headers
    }

    It 'a prefix reached ONLY through a cascade becomes a target, with its source named (#635 AC 3)' {
        # `kc@` lives in the live sonnet cascade and nowhere in `routing` — the
        # exact provider the watch never saw (kc@k3 -> kc@k3.1-pro, 24/10).
        # `mistral@` is a declared custom endpoint, so it becomes PROBEABLE.
        $eps = [pscustomobject]@{
            'mistral' = [pscustomobject]@{ kind = 'complex'; baseUrl = 'https://api.mistral.ai'; apiPath = '/v1/chat/completions'; apiKey = '${MISTRAL_API_KEY}' }
        }
        $rt = [pscustomobject]@{ 'deepseek-v4-flash' = @('ds@deepseek-v4-flash') }
        $t = @(Get-ProviderProbeTargets -Routing $rt -CustomEndpoints $eps -CascadePrefixes @('kc@', 'mistral@', 'ds@'))
        $byP = @{}
        foreach ($x in $t) { $byP[$x.Prefix] = $x }
        @($t).Count | Should -Be 3
        $byP['kc@'].Source | Should -Be 'cascade'
        $byP['kc@'].Probeable | Should -BeFalse
        $byP['kc@'].Reason | Should -Match 'reached only from a CLAUDISH_FAILOVER'
        $byP['mistral@'].Source | Should -Be 'cascade'
        $byP['mistral@'].Probeable | Should -BeTrue
        $byP['mistral@'].Url | Should -Be 'https://api.mistral.ai/v1/models'
        $byP['ds@'].Source | Should -Be 'both'
        # without the new parameter the surface is exactly what it was
        $t0 = @(Get-ProviderProbeTargets -Routing $rt -CustomEndpoints $eps)
        @($t0).Count | Should -Be 1
        $t0[0].Source | Should -Be 'routing'
    }
}

Describe 'Get-ProbeHeaders (#661 a - the probe authenticates like the transport it stands in for)' {
    # Header contract mirrors anthropic-compat.ts getHeaders: auth header from
    # the scheme, extras applied AFTER it (Object.assign order — an extra may
    # override auth). Pure, so every shape pins without touching the wire.
    It 'bearer by default (and on an empty scheme), x-api-key when declared' {
        $h = Get-ProbeHeaders -Key 'k1'
        $h['Authorization'] | Should -Be 'Bearer k1'
        ($h.ContainsKey('x-api-key')) | Should -Be $false
        # a target built without AuthScheme arrives as '' — same wire as bearer
        $hEmpty = Get-ProbeHeaders -Key 'k1' -AuthScheme ''
        $hEmpty['Authorization'] | Should -Be 'Bearer k1'
        $h2 = Get-ProbeHeaders -Key 'k2' -AuthScheme 'x-api-key'
        $h2['x-api-key'] | Should -Be 'k2'
        ($h2.ContainsKey('Authorization')) | Should -Be $false
    }
    It 'an empty key sends no auth header at all (Accept stays)' {
        $h = Get-ProbeHeaders -Key ''
        ($h.ContainsKey('Authorization')) | Should -Be $false
        ($h.ContainsKey('x-api-key')) | Should -Be $false
        $h['Accept'] | Should -Be 'application/json'
    }
    It 'extra headers apply AFTER the auth header and may override it' {
        $h = Get-ProbeHeaders -Key 'k' -AuthScheme 'bearer' -ExtraHeaders ([pscustomobject]@{ Authorization = 'Basic z'; 'X-Org' = 'o1' })
        $h['Authorization'] | Should -Be 'Basic z'
        $h['X-Org'] | Should -Be 'o1'
        $h['Accept'] | Should -Be 'application/json'
    }
}

Describe 'Read-EnvFileValues (#635 AC 3 - ONE reader, asked by key name)' {
    BeforeAll {
        $script:envDir = Join-Path ([System.IO.Path]::GetTempPath()) ("mvwenv-" + [guid]::NewGuid().ToString('N'))
        New-Item -ItemType Directory -Path $script:envDir -Force | Out-Null
        $script:envPath = Join-Path $script:envDir '.env'
        $body = @(
            'CLAUDISH_PROXY_KEY=pk-should-never-be-returned',
            'export CLAUDISH_FAILOVER_SONNET="mistral@zai-glm-5-3>kc@k3.1-pro"',
            "CLAUDISH_FAILOVER_OPUS='cx@gpt-6.1-sol>role:sonnet'",
            'CLAUDISH_FAILOVER_SONNET_RESET=>>>',
            'CLAUDISH_FAILOVER_SONNET=second-declaration-loses'
        ) -join "`n"
        [System.IO.File]::WriteAllText($script:envPath, $body)
    }
    AfterAll { Remove-Item $script:envDir -Recurse -Force -ErrorAction SilentlyContinue }

    It 'returns only the requested keys, with export and one layer of quotes stripped' {
        $v = Read-EnvFileValues -EnvFile $script:envPath -Names @('CLAUDISH_FAILOVER_SONNET', 'CLAUDISH_FAILOVER_OPUS')
        @($v.Keys).Count | Should -Be 2
        $v['CLAUDISH_FAILOVER_SONNET'] | Should -Be 'mistral@zai-glm-5-3>kc@k3.1-pro'
        $v['CLAUDISH_FAILOVER_OPUS'] | Should -Be 'cx@gpt-6.1-sol>role:sonnet'
    }
    It 'never returns a key nobody asked for - the file also carries the proxy key' {
        $v = Read-EnvFileValues -EnvFile $script:envPath -Names @('CLAUDISH_FAILOVER_SONNET')
        ($v.ContainsKey('CLAUDISH_PROXY_KEY')) | Should -Be $false
        (($v.Values -join ' ') -match 'pk-should') | Should -Be $false
    }
    It 'a value with its own = signs survives (only the FIRST = splits)' {
        $v = Read-EnvFileValues -EnvFile $script:envPath -Names @('CLAUDISH_FAILOVER_SONNET_RESET')
        $v['CLAUDISH_FAILOVER_SONNET_RESET'] | Should -Be '>>>'
    }
    It 'first declaration wins; an absent file yields nothing (not an error)' {
        $v = Read-EnvFileValues -EnvFile $script:envPath -Names @('CLAUDISH_FAILOVER_SONNET')
        $v['CLAUDISH_FAILOVER_SONNET'] | Should -Be 'mistral@zai-glm-5-3>kc@k3.1-pro'
        $none = Read-EnvFileValues -EnvFile (Join-Path $script:envDir 'absent.env') -Names @('X')
        @($none.Keys).Count | Should -Be 0
    }
}

Describe 'ConvertFrom-FailoverCascadeEnv (#635 AC 3 - cascades by NAMES, never a raw value)' {
    BeforeAll {
        # The live hub's cascades, verbatim (2026-10-24) — the shape the watch
        # must report: two of these prefixes (kc@, mistral@) appear nowhere in
        # `routing`.
        $script:live = @{
            sonnet = 'mistral@zai-glm-5-3>kc@k3.1-pro>qwen-token-plan@deepseek-v4.1-flash-1017>ds@deepseek-flash'
            opus   = 'cx@gpt-6.1-sol>role:sonnet>ds@deepseek-flash'
            haiku  = 'vllm-myia@swift-1.5-27b!own>role:sonnet>ds@deepseek-flash'
        }
    }

    It 'parses the live sonnet cascade into four named steps and its prefixes' {
        $c = @(ConvertFrom-FailoverCascadeEnv -Values $script:live)
        $sonnet = @($c | Where-Object { $_.Role -eq 'sonnet' })[0]
        @($sonnet.Steps).Count | Should -Be 4
        $sonnet.Steps[0] | Should -Be 'mistral@zai-glm-5-3'
        $sonnet.Steps[1] | Should -Be 'kc@k3.1-pro'
        ($sonnet.Prefixes -join ',') | Should -Be 'mistral@,kc@,qwen-token-plan@,ds@'
        $sonnet.Unparsed | Should -Be 0
    }
    It 'a role: step is a delegation, not a model, and a bare step keeps its position only' {
        $c = @(ConvertFrom-FailoverCascadeEnv -Values $script:live)
        $opus = @($c | Where-Object { $_.Role -eq 'opus' })[0]
        $opus.Steps[1] | Should -Be 'role:sonnet'
        ($opus.Delegations -join ',') | Should -Be 'sonnet'
        ($opus.Prefixes -join ',') | Should -Be 'cx@,ds@'
        # `role:SONNET` is the same delegation (the proxy lowercases it)
        $c2 = @(ConvertFrom-FailoverCascadeEnv -Values @{ opus = 'role:SONNET' })
        $c2[0].Steps[0] | Should -Be 'role:sonnet'
        # a bare model is legal on the wire but indistinguishable from a pasted
        # token: reported by POSITION, never echoed
        $c3 = @(ConvertFrom-FailoverCascadeEnv -Values @{ sonnet = 'gpt-4o' })
        $c3[0].Steps[0] | Should -Be 'bare-step #1'
        $c3[0].Unparsed | Should -Be 1
        @($c3[0].Prefixes).Count | Should -Be 0
    }
    It 'keeps a known step class for display; an unknown one is stripped' {
        $c = @(ConvertFrom-FailoverCascadeEnv -Values $script:live)
        $haiku = @($c | Where-Object { $_.Role -eq 'haiku' })[0]
        $haiku.Steps[0] | Should -Be 'vllm-myia@swift-1.5-27b!own'
        $haiku.Prefixes[0] | Should -Be 'vllm-myia@'
        $c2 = @(ConvertFrom-FailoverCascadeEnv -Values @{ sonnet = 'gc@glm-5.3!fast' })
        $c2[0].Steps[0] | Should -Be 'gc@glm-5.3'
    }
    It 'an unparseable step is counted and NEVER echoed - the log is public' {
        # A bare step is legal on the wire but indistinguishable from a pasted
        # token; `role:nonsense` names something that is not one of the four
        # roles. Both are reported by POSITION, never by text.
        $c = @(ConvertFrom-FailoverCascadeEnv -Values @{ sonnet = 'gc@glm-5.3>sk-live-SECRETVALUE>role:nonsense' })
        $c[0].Steps[1] | Should -Be 'bare-step #2'
        $c[0].Steps[2] | Should -Be 'unknown-role #3'
        $c[0].Unparsed | Should -Be 2
        (($c[0].Steps -join ' ') -match 'SECRETVALUE') | Should -Be $false
        # and inside a multi-step value that would otherwise be echoed
        $c2 = @(ConvertFrom-FailoverCascadeEnv -Values @{ haiku = 'ds@deepseek-flash>sk-live-SECRETVALUE' })
        (($c2[0] | ConvertTo-Json -Compress) -match 'SECRETVALUE') | Should -Be $false
    }
    It 'an absent or blank role is not reported at all' {
        $c = @(ConvertFrom-FailoverCascadeEnv -Values @{ sonnet = '   '; opus = 'cx@gpt-6.1-sol' })
        @($c).Count | Should -Be 1
        $c[0].Role | Should -Be 'opus'
        @(ConvertFrom-FailoverCascadeEnv -Values @{}).Count | Should -Be 0
    }
}

Describe 'Format-CascadeCoverageLine (#635 AC 3 - one line, names only)' {
    It 'states the unguarded case explicitly when nothing is declared' {
        (Format-CascadeCoverageLine -Cascades @()) | Should -Match 'none declared'
        (Format-CascadeCoverageLine -Cascades @()) | Should -Match 'no role has a failover step'
    }
    It 'names roles, steps, prefixes and arms - and no raw value' {
        $cascades = @(ConvertFrom-FailoverCascadeEnv -Values @{
                sonnet = 'mistral@zai-glm-5-3>kc@k3.1-pro>ds@deepseek-flash'
                haiku  = 'vllm-myia@swift-1.5-27b!own>role:sonnet>ds@deepseek-flash'
            })
        $line = Format-CascadeCoverageLine -Cascades $cascades `
            -ArmedEnv 'haiku@myia-po-2027,haiku@myia-po-2023' -AutoEnv '1'
        $line | Should -Match '2 roles, 6 steps'
        $line | Should -Match 'prefixes ds@,kc@,mistral@,vllm-myia@'
        $line | Should -Match 'sonnet: mistral@zai-glm-5-3 > kc@k3.1-pro > ds@deepseek-flash'
        $line | Should -Match 'haiku: vllm-myia@swift-1.5-27b!own > role:sonnet > ds@deepseek-flash'
        $line | Should -Match 'armed: haiku@myia-po-2027,haiku@myia-po-2023'
        $line | Should -Match 'auto=on'
    }
    It 'a malformed arm is counted, never echoed' {
        $cascades = @(ConvertFrom-FailoverCascadeEnv -Values @{ sonnet = 'ds@deepseek-flash' })
        $line = Format-CascadeCoverageLine -Cascades $cascades -ArmedEnv 'haiku@myia-po-2027,sk-live-SECRETARM' -AutoEnv '0'
        $line | Should -Match 'ignored-arm #2'
        $line | Should -Match 'auto=off'
        ($line -match 'SECRETARM') | Should -Be $false
    }
    It 'the arm grammar mirrors the proxy (#666 r1): one pin per divergence' {
        # Each row is a shape where the first version of this line disagreed
        # with fork/failover.ts (review r1) — every pin holds the proxy's read.
        $c = @(ConvertFrom-FailoverCascadeEnv -Values @{ sonnet = 'ds@deepseek-flash' })

        # bare role (whole-role arm) — the strongest arm the fleet has; it
        # diverts every machine, so it is NAMED, not anonymized.
        $bare = Format-CascadeCoverageLine -Cascades $c -ArmedEnv 'haiku' -AutoEnv '1'
        $bare | Should -Match 'armed: haiku \(all machines\)'
        $bare | Should -Match 'auto=on'

        # space-separated pieces — the proxy splits on [,\s]+, not ','
        $sp = Format-CascadeCoverageLine -Cascades $c -ArmedEnv 'haiku@myia-po-2027 haiku@myia-po-2023' -AutoEnv '1'
        $sp | Should -Match 'haiku@myia-po-2027,haiku@myia-po-2023'
        ($sp -match 'ignored-arm|unnamed-arm') | Should -Be $false

        # `none` arms nothing — it is the proxy's explicit off word, not a malformation
        $none = Format-CascadeCoverageLine -Cascades $c -ArmedEnv 'none' -AutoEnv '0'
        $none | Should -Match 'armed: none'
        ($none -match 'ignored-arm|unnamed-arm') | Should -Be $false

        # an unknown role is IGNORED by the proxy — shown by position, never live
        $typo = Format-CascadeCoverageLine -Cascades $c -ArmedEnv 'hiaku@myia-po-2027' -AutoEnv '1'
        $typo | Should -Match 'ignored-arm #1'
        ($typo -match 'hiaku') | Should -Be $false

        # AUTO accepts 1/true/yes/on, any case — `AUTO=true` must not read "off"
        $auto = Format-CascadeCoverageLine -Cascades $c -ArmedEnv 'haiku@myia-po-2027' -AutoEnv 'true'
        $auto | Should -Match 'auto=on'
        $autoYes = Format-CascadeCoverageLine -Cascades $c -ArmedEnv 'haiku@myia-po-2027' -AutoEnv 'YES'
        $autoYes | Should -Match 'auto=on'
    }
    It 'the arm grammar mirrors the proxy: the other two flaw shapes (#666 r1)' {
        # `haiku@` (empty machine) and `haiku@m1@m2` (malformed machine) are
        # discarded by failover.ts with a warning — the line counts them the
        # same way and never renders them as live arms.
        $c = @(ConvertFrom-FailoverCascadeEnv -Values @{ sonnet = 'ds@deepseek-flash' })
        $empty = Format-CascadeCoverageLine -Cascades $c -ArmedEnv 'haiku@' -AutoEnv '1'
        $empty | Should -Match 'ignored-arm #1'
        ($empty -match 'haiku@[,)]|haiku \(all') | Should -Be $false
        $double = Format-CascadeCoverageLine -Cascades $c -ArmedEnv 'haiku@m1@m2,sonnet@myia-po-2027' -AutoEnv '1'
        $double | Should -Match 'ignored-arm #1'
        $double | Should -Match 'sonnet@myia-po-2027'
    }
    It 'an unreadable env file returns null, an absent one an empty table (#666 r1)' {
        # "Unreadable" and "absent" are different claims: the runner must be
        # able to say which one it is instead of printing "none declared"
        # on a blind eye.
        $dir = Join-Path ([System.IO.Path]::GetTempPath()) ("mvwenv-" + [guid]::NewGuid().ToString('N'))
        New-Item -ItemType Directory -Path $dir -Force | Out-Null
        try {
            $absent = Read-EnvFileValues -EnvFile (Join-Path $dir 'nope.env') -Names @('A')
            ($null -eq $absent) | Should -Be $false
            @($absent.Keys).Count | Should -Be 0

            # an ACL is the realistic unreadable shape; a directory read as a
            # FILE achieves the same exception without needing privileges.
            $blocked = Join-Path $dir 'blocked.env'
            New-Item -ItemType Directory -Path $blocked -Force | Out-Null
            $r = Read-EnvFileValues -EnvFile $blocked -Names @('A')
            ($null -eq $r) | Should -Be $true
        } finally {
            Remove-Item $dir -Recurse -Force -ErrorAction SilentlyContinue
        }
    }
}

Describe 'Invoke-ProviderCatalogProbe (#635 AC 2 - "not probed" is never "current")' {
    BeforeAll {
        $script:targets = @(
            @{ Prefix = 'vllm-myia@'; Probeable = $true; Kind = 'custom'; Url = 'http://v1/models'; KeyName = 'VLLM_API_KEY'; KeyInline = ''; Reason = '' },
            @{ Prefix = 'qwen-token-plan@'; Probeable = $true; Kind = 'custom'; Url = 'http://q/models'; KeyName = 'QWEN_TOKEN_PLAN_API_KEY'; KeyInline = ''; Reason = '' },
            @{ Prefix = 'gc@'; Probeable = $false; Kind = 'unknown'; Url = ''; KeyName = ''; KeyInline = ''; Reason = 'no probe surface declared in config (builtin provider URL lives in the CLI, not here)' }
        )
        $script:keys = @{ VLLM_API_KEY = 'k-vllm'; QWEN_TOKEN_PLAN_API_KEY = 'k-qwen' }
        $script:noEnv = { param($n) '' }
    }

    It 'a 200 with ids is the ONLY shape that counts as probed' {
        $f = { param($u, $k, $t) @{ Status = 200; Body = '{"data":[{"id":"swift-1.5-27b"},{"id":"qwen3.6-35b-a3b"}]}' } }
        $o = @(Invoke-ProviderCatalogProbe -Targets @($script:targets[0]) -ApiKeys $script:keys -EnvLookup $script:noEnv -Fetcher $f)
        $o[0].Status | Should -Be 'probed'
        @($o[0].Ids).Count | Should -Be 2
    }

    It 'a 401 says "credential refused" and NEVER reads as current' {
        # BOTH transport shapes: a returned 401 and a thrown one. Pinning only
        # the thrown shape leaves the status branch free to call a refusal
        # "probed" (measured: the first mutant survived this pin exactly so).
        $fReturned = { param($u, $k, $t) @{ Status = 401; Body = '{"error":"unauthorized"}' } }
        $oRet = @(Invoke-ProviderCatalogProbe -Targets @($script:targets[1]) -ApiKeys $script:keys -EnvLookup $script:noEnv -Fetcher $fReturned)
        $oRet[0].Status | Should -Be 'not probed'
        $oRet[0].Reason | Should -Match 'credential refused'

        $f = { param($u, $k, $t) throw 'Response status code does not indicate success: 401 (Unauthorized).' }
        $o = @(Invoke-ProviderCatalogProbe -Targets @($script:targets[1]) -ApiKeys $script:keys -EnvLookup $script:noEnv -Fetcher $f)
        $o[0].Status | Should -Be 'not probed'
        $o[0].Reason | Should -Match '401'
        # the killed mutant: any status other than a 2xx-with-ids must not claim coverage
        $o[0].Status | Should -Not -Be 'probed'
        $o[0].Status | Should -Not -Be 'current'
    }

    It 'a 403 is the same refusal class; a plain 500 is a bare status' {
        $f403 = { param($u, $k, $t) @{ Status = 403; Body = '{}' } }
        $o = @(Invoke-ProviderCatalogProbe -Targets @($script:targets[1]) -ApiKeys $script:keys -EnvLookup $script:noEnv -Fetcher $f403)
        $o[0].Status | Should -Be 'not probed'
        $o[0].Reason | Should -Match 'credential refused'

        $f500 = { param($u, $k, $t) @{ Status = 500; Body = '{}' } }
        $o2 = @(Invoke-ProviderCatalogProbe -Targets @($script:targets[1]) -ApiKeys $script:keys -EnvLookup $script:noEnv -Fetcher $f500)
        $o2[0].Status | Should -Be 'not probed'
        $o2[0].Reason | Should -Be 'HTTP 500'
    }

    It 'a 200 with no ids is no-signal, not coverage' {
        $f = { param($u, $k, $t) @{ Status = 200; Body = '{"object":"list","data":[]}' } }
        $o = @(Invoke-ProviderCatalogProbe -Targets @($script:targets[0]) -ApiKeys $script:keys -EnvLookup $script:noEnv -Fetcher $f)
        $o[0].Status | Should -Be 'not probed'
        $o[0].Reason | Should -Match 'no model entries'
    }

    It 'a missing credential is reported by NAME - the probe is never sent unauthenticated' {
        $script:sent = 0
        $f = { param($u, $k, $t) $script:sent++; @{ Status = 200; Body = '{"data":[{"id":"x"}]}' } }
        $o = @(Invoke-ProviderCatalogProbe -Targets @($script:targets[0]) -ApiKeys @{} -EnvLookup $script:noEnv -Fetcher $f)
        $o[0].Status | Should -Be 'not probed'
        $o[0].Reason | Should -Match 'VLLM_API_KEY'
        $script:sent | Should -Be 0
    }

    It 'a credential may come from the environment when config.apiKeys lacks it' {
        $envHit = { param($n) if ($n -eq 'VLLM_API_KEY') { 'k-from-env' } else { '' } }
        $script:seenKey = ''
        $f = { param($u, $k, $t) $script:seenKey = $k; @{ Status = 200; Body = '{"models":[{"slug":"m"}]}' } }
        $o = @(Invoke-ProviderCatalogProbe -Targets @($script:targets[0]) -ApiKeys @{} -EnvLookup $envHit -Fetcher $f)
        $o[0].Status | Should -Be 'probed'
        $script:seenKey | Should -Be 'k-from-env'
    }

    It 'reads a credential from a PSCustomObject - the shape ConvertFrom-Json actually produces' {
        # MEASURED 24/10 on the live config (PS 5.1): `$ApiKeys[$name]` on the
        # object ConvertFrom-Json returns throws "Cannot index an object of type
        # PSObject". Every pin here used a hashtable, so the suite was green on
        # a shape the shipping runner never has.
        $cfgKeys = '{"QWEN_TOKEN_PLAN_API_KEY":"k-json","VLLM_API_KEY":"k2"}' | ConvertFrom-Json
        Get-ApiKeyValue -ApiKeys $cfgKeys -Name 'QWEN_TOKEN_PLAN_API_KEY' | Should -Be 'k-json'
        $script:seenKey = ''
        $f = { param($u, $k, $t) $script:seenKey = $k; @{ Status = 200; Body = '{"data":[{"id":"m"}]}' } }
        $o = @(Invoke-ProviderCatalogProbe -Targets @($script:targets[1]) -ApiKeys $cfgKeys -EnvLookup $script:noEnv -Fetcher $f)
        $o[0].Status | Should -Be 'probed'
        $script:seenKey | Should -Be 'k-json'
        # the same function still serves the hashtable shape used everywhere else
        Get-ApiKeyValue -ApiKeys $script:keys -Name 'QWEN_TOKEN_PLAN_API_KEY' | Should -Be 'k-qwen'
    }

    It 'a timeout/connection error is a reason, not a throw' {
        $f = { param($u, $k, $t) throw 'The operation has timed out.' }
        $o = @(Invoke-ProviderCatalogProbe -Targets @($script:targets[0]) -ApiKeys $script:keys -EnvLookup $script:noEnv -Fetcher $f)
        $o[0].Status | Should -Be 'not probed'
        $o[0].Reason | Should -Match 'timed out'
    }

    It 'a TimeoutException is normalised to English, not passed through in the platform language' {
        # MEASURED 24/10 on this seat (PS 5.1, French locale): the live probe
        # logged `vllm-myia@ (Le délai de l'opération a expiré.)` into a run log
        # the fleet greps in English.
        $f = { param($u, $k, $t) throw (New-Object System.TimeoutException 'Le délai de l''opération a expiré.') }
        $o = @(Invoke-ProviderCatalogProbe -Targets @($script:targets[0]) -ApiKeys $script:keys -EnvLookup $script:noEnv -Fetcher $f -TimeoutSec 7)
        $o[0].Status | Should -Be 'not probed'
        $o[0].Reason | Should -Be 'timed out after 7s'
    }

    It 'a non-probeable target is reported without any wire call' {
        $f = { param($u, $k, $t) throw 'must not be called' }
        $o = @(Invoke-ProviderCatalogProbe -Targets @($script:targets[2]) -ApiKeys $script:keys -EnvLookup $script:noEnv -Fetcher $f)
        $o[0].Status | Should -Be 'not probed'
        $o[0].Reason | Should -Match 'no probe surface'
    }

    It 'resolves a credential through its ALIASES, in order (#892)' {
        # gc@ answers to GLM_CODING_API_KEY or ZAI_CODING_API_KEY. A seat that
        # holds only the alias must still be probed; the FIRST name that
        # resolves wins, and the key itself never leaves this scope.
        $script:seenAliasKey = ''
        $f = { param($u, $k, $t) $script:seenAliasKey = $k; @{ Status = 200; Body = '{"data":[{"id":"glm-5.3"}]}' } }
        $tgt = @{
            Prefix = 'gc@'; Probeable = $true; Kind = 'builtin'
            Url = 'https://api.z.ai/api/coding/paas/v4/models'
            KeyName = 'GLM_CODING_API_KEY'; KeyNames = @('GLM_CODING_API_KEY', 'ZAI_CODING_API_KEY')
            KeyInline = ''; AuthScheme = 'bearer'; ExtraHeaders = $null; Reason = ''
        }
        $o = @(Invoke-ProviderCatalogProbe -Targets @($tgt) -ApiKeys @{} -EnvLookup $script:noEnv -Fetcher $f)
        $o[0].Status | Should -Be 'not probed'
        $o[0].Reason | Should -Match 'no credential'
        $o[0].Reason | Should -Match 'GLM_CODING_API_KEY'
        $o[0].Reason | Should -Match 'ZAI_CODING_API_KEY'

        $aliasOnly = { param($n) if ($n -eq 'ZAI_CODING_API_KEY') { 'k-alias' } else { '' } }
        $o2 = @(Invoke-ProviderCatalogProbe -Targets @($tgt) -ApiKeys @{} -EnvLookup $aliasOnly -Fetcher $f)
        $o2[0].Status | Should -Be 'probed'
        $script:seenAliasKey | Should -Be 'k-alias'
    }

    It 'one failing provider does not stop the next one' {
        $f = { param($u, $k, $t)
            if ($u -like '*v*') { throw 'HTTP 401 - nope' }
            @{ Status = 200; Body = '{"data":[{"id":"qq"}]}' }
        }
        $o = @(Invoke-ProviderCatalogProbe -Targets @($script:targets[0], $script:targets[1]) -ApiKeys $script:keys -EnvLookup $script:noEnv -Fetcher $f)
        $o[0].Status | Should -Be 'not probed'
        $o[1].Status | Should -Be 'probed'
    }

    It 'threads the target auth scheme and extra headers to the fetcher (#661 a)' {
        # The threading is the part that can silently break: Get-ProbeHeaders
        # could be perfect and the call site still drop the two new values.
        $script:seenFetch = $null
        $f = { param($u, $k, $t, $s, $h)
            $script:seenFetch = @{ Url = $u; Key = $k; Scheme = "$s"; Extras = $h }
            @{ Status = 200; Body = '{"data":[{"id":"x"}]}' }
        }
        $tgt = @{ Prefix = 'p@'; Probeable = $true; Kind = 'custom'; Url = 'http://p/models'; KeyName = 'P_KEY'; KeyInline = ''; AuthScheme = 'x-api-key'; ExtraHeaders = [pscustomobject]@{ 'X-Org' = 'o9' }; Reason = '' }
        $o = @(Invoke-ProviderCatalogProbe -Targets @($tgt) -ApiKeys @{ P_KEY = 'pk' } -EnvLookup $script:noEnv -Fetcher $f)
        $o[0].Status | Should -Be 'probed'
        $script:seenFetch.Scheme | Should -Be 'x-api-key'
        $script:seenFetch.Extras.'X-Org' | Should -Be 'o9'
        # a target built WITHOUT the fields (pre-#661 shape) reads as empty
        # scheme (bearer on the wire), never as a break
        $tgtOld = @{ Prefix = 'q@'; Probeable = $true; Kind = 'custom'; Url = 'http://q/models'; KeyName = 'P_KEY'; KeyInline = ''; Reason = '' }
        $o2 = @(Invoke-ProviderCatalogProbe -Targets @($tgtOld) -ApiKeys @{ P_KEY = 'pk' } -EnvLookup $script:noEnv -Fetcher $f)
        $o2[0].Status | Should -Be 'probed'
        $script:seenFetch.Scheme | Should -Be ''
        $null | Should -Be $script:seenFetch.Extras
    }
}

Describe 'Format-ProviderProbeLine (#635 AC 2 - the line names every prefix, and no secret)' {
    It 'accounts for every provider and names each reason' {
        $o = @(
            @{ Prefix = 'vllm-myia@'; Status = 'probed'; Ids = @('a', 'b'); Reason = '' },
            @{ Prefix = 'ds@'; Status = 'not probed'; Ids = @(); Reason = 'HTTP 401 - credential refused (not probed, NOT current)' },
            @{ Prefix = 'gc@'; Status = 'not probed'; Ids = @(); Reason = 'no probe surface declared in config' }
        )
        $line = Format-ProviderProbeLine -Outcomes $o
        $line | Should -Match 'providers probed 1/3'
        $line | Should -Match 'ids 2'
        $line | Should -Match 'ds@ \(HTTP 401'
        $line | Should -Match 'gc@ \(no probe surface'
        # the vocabulary rule: a failed provider never joins the probed count and
        # the line never claims full coverage ('current' may appear only inside a
        # refusal reason that says NOT current)
        $line | Should -Not -Match 'not probed: none'
        $line | Should -Not -Match '\(ids \d+\) — not probed: none'
    }

    It 'says "none" when everything was probed, and refuses to invent a prefix' {
        $o = @(@{ Prefix = 'vllm-myia@'; Status = 'probed'; Ids = @('a'); Reason = '' })
        (Format-ProviderProbeLine -Outcomes $o) | Should -Match 'not probed: none'
        (Format-ProviderProbeLine -Outcomes @()) | Should -Match 'nothing to probe'
    }

    It 'never formats a credential - only names and counts cross this function' {
        $o = @(@{ Prefix = 'ds@'; Status = 'not probed'; Ids = @(); Reason = 'no credential (DEEPSEEK_API_KEY is neither in config.apiKeys nor in the environment)' })
        $line = Format-ProviderProbeLine -Outcomes $o
        $line | Should -Match 'DEEPSEEK_API_KEY'   # the NAME is the useful part
        $line | Should -Not -Match 'sk-'
    }
}

Describe 'Compare-ProbedProviderToFamilies (#635 AC 2 - binding is structural)' {
    BeforeAll {
        $script:routing2 = [pscustomobject]@{
            'deepseek-v4-flash' = @('qwen-token-plan@deepseek-v4-flash')
            'other'             = @('ds@deepseek-v4-flash')
        }
    }

    It 'a newer minor on a probed provider yields a minor decision bound to THAT provider' {
        $o = @(@{ Prefix = 'qwen-token-plan@'; Status = 'probed'; Ids = @('deepseek-v4.1-flash'); Reason = '' })
        $d = @(Compare-ProbedProviderToFamilies -Routing $script:routing2 -Outcomes $o)
        @($d).Count | Should -Be 1
        $d[0].Provider | Should -Be 'qwen-token-plan@'
        $d[0].Action | Should -Be 'minor'
        $d[0].NewTarget | Should -Be 'qwen-token-plan@deepseek-v4.1-flash'
    }

    It 'an id listed by one backend is NEVER proposed under another' {
        # TWO backends probed at once, with disjoint catalogues - the only shape
        # that can tell a per-provider diff from one merged diff. ds@ lists the
        # newer id; qwen-token-plan@ lists only the pinned one. Its routing key
        # must stay put: a merged diff would repin it to ds@'s id, entering
        # routing a target the qwen backend never listed.
        $o = @(
            @{ Prefix = 'qwen-token-plan@'; Status = 'probed'; Ids = @('deepseek-v4-flash'); Reason = '' },
            @{ Prefix = 'ds@'; Status = 'probed'; Ids = @('deepseek-v4.1-flash'); Reason = '' }
        )
        $d = @(Compare-ProbedProviderToFamilies -Routing $script:routing2 -Outcomes $o)
        @($d).Count | Should -Be 2
        $qwen = @($d | Where-Object { $_.Provider -eq 'qwen-token-plan@' })[0]
        $qwen.Action | Should -Be 'current'
        $qwen.NewTarget | Should -Be 'qwen-token-plan@deepseek-v4-flash'
        $ds = @($d | Where-Object { $_.Provider -eq 'ds@' })[0]
        $ds.Action | Should -Be 'minor'
        $ds.NewTarget | Should -Be 'ds@deepseek-v4.1-flash'
    }

    It 'a "not probed" outcome contributes no decision at all' {
        $o = @(@{ Prefix = 'qwen-token-plan@'; Status = 'not probed'; Ids = @('deepseek-v4.1-flash'); Reason = 'HTTP 401' })
        @(Compare-ProbedProviderToFamilies -Routing $script:routing2 -Outcomes $o).Count | Should -Be 0
    }
}

Describe 'Split-ProbeDecisions (#635 AC 2 - minor is a report, major is an ASK)' {
    BeforeAll {
        $script:routing3 = [pscustomobject]@{
            'gpt-6-sol'   = @('vllm-myia@gpt-6-sol')
            'gpt-5.6-sol' = @('vllm-myia@gpt-5.6-sol')
        }
        $script:outcome3 = @(@{ Prefix = 'vllm-myia@'; Status = 'probed'; Ids = @('gpt-6.1-sol', 'gpt-6-sol', 'gpt-5.6-sol'); Reason = '' })
        $script:split3 = Split-ProbeDecisions -Decisions @(Compare-ProbedProviderToFamilies -Routing $script:routing3 -Outcomes $script:outcome3)
    }

    It 'a newer minor lands in Minors, an older major in Majors' {
        @($script:split3.Minors).Count | Should -Be 1
        (@($script:split3.Minors)[0].Spelling) | Should -Be 'gpt-6-sol'
        @($script:split3.Majors).Count | Should -Be 1
        (@($script:split3.Majors)[0].Spelling) | Should -Be 'gpt-5.6-sol'
        (@($script:split3.Majors)[0].Action) | Should -Be 'major'
    }

    It 'a current spelling goes to neither bucket' {
        # gpt-6.1-sol is the family latest; a routing key sitting on it must
        # produce no bucket entry at all (no would-repin, no ask)
        $r = [pscustomobject]@{ 'pinned' = @('vllm-myia@gpt-6.1-sol') }
        $s = Split-ProbeDecisions -Decisions @(Compare-ProbedProviderToFamilies -Routing $r -Outcomes $script:outcome3)
        @($s.Minors).Count | Should -Be 0
        @($s.Majors).Count | Should -Be 0
    }

    It 'nothing to decide yields two empty buckets, never $null' {
        $s = Split-ProbeDecisions -Decisions @()
        $null -eq $s.Minors | Should -BeFalse
        $null -eq $s.Majors | Should -BeFalse
        @($s.Minors).Count | Should -Be 0
        @($s.Majors).Count | Should -Be 0
    }
}

Describe 'Get-JsonLayout (#1513 - the text map a text-level edit needs)' {
    BeforeAll {
        # `\\` and `\"` are JSON escapes; `é` is é. Single-quoted on
        # purpose: PowerShell must not touch a character of it.
        $script:j = '{"routing": {"sol": "cx@gpt-6-sol", "chain": ["a\"b", "c\\d", "e\nf", "été"], "n": 4, "on": true, "none": null}, "profiles": {"hub": {"models": {}}}}'
        $script:layout = Get-JsonLayout -Text $script:j
        $script:eacute = [string][char]0x00e9
    }
    It 'lists every string VALUE by path, in document order, and never the property names' {
        $paths = @($script:layout.Strings | ForEach-Object { (@($_.Path) | ForEach-Object { [string]$_ }) -join '|' })
        $paths.Count | Should -Be 5
        ($paths -join ';') | Should -Be 'routing|sol;routing|chain|0;routing|chain|1;routing|chain|2;routing|chain|3'
    }
    It 'gives each token WITH its quotes, so replacing the span replaces exactly the token' {
        foreach ($s in $script:layout.Strings) {
            $raw = $script:j.Substring($s.Start, $s.End - $s.Start)
            $raw.StartsWith('"') | Should -Be $true
            $raw.EndsWith('"') | Should -Be $true
            ($raw -match '[{},]') | Should -Be $false
        }
    }
    It 'decodes the escapes the way a JSON reader does' {
        $vals = @($script:layout.Strings | ForEach-Object { $_.Value })
        $vals[1] | Should -Be 'a"b'
        $vals[2] | Should -Be 'c\d'
        $vals[3] | Should -Be ("e" + [char]10 + "f")
        $vals[4] | Should -Be ($script:eacute + 't' + $script:eacute)
    }
    It 'records every container with its member count and the spans of its LAST member' {
        $routing = Find-JsonSpan -Layout $script:layout -Want @('routing')
        ($null -eq $routing) | Should -Be $false
        $routing.Members | Should -Be 5
        $script:j.Substring($routing.LastKeyStart, $routing.LastKeyEnd - $routing.LastKeyStart) | Should -Be '"none"'
        $script:j.Substring($routing.LastValueStart, $routing.LastValueEnd - $routing.LastValueStart) | Should -Be 'null'
        $script:j[$routing.Open] | Should -Be '{'
        $script:j[$routing.Close - 1] | Should -Be '}'
        (Find-JsonSpan -Layout $script:layout -Want @('profiles', 'hub', 'models')).Members | Should -Be 0
        (Find-JsonSpan -Layout $script:layout -Want @('routing', 'chain')).Members | Should -Be 4
    }
    It 'throws on anything that is not well-formed JSON - the caller refuses instead of guessing' {
        foreach ($bad in @('{ "a": }', '{"a":"b",}', '[1,2', '{"a":"unterminated', '{"a":1} trailing', '{"a" 1}', '{"a":1 "b":2}')) {
            { Get-JsonLayout -Text $bad } | Should -Throw
        }
    }
    It 'Test-JsonPathEqual is case-sensitive on names and exact on indexes; Find-JsonSpan returns $null for an absent path' {
        (Test-JsonPathEqual -Path @('routing', 'A') -Want @('routing', 'a')) | Should -Be $false
        (Test-JsonPathEqual -Path @('routing', 'chain', 0) -Want @('routing', 'chain', '0')) | Should -Be $true
        (Test-JsonPathEqual -Path @('routing', 'chain', 0) -Want @('routing', 'chain')) | Should -Be $false
        ($null -eq (Find-JsonSpan -Layout $script:layout -Want @('routing', 'nope'))) | Should -Be $true
        (Find-JsonSpan -Layout $script:layout -Want @('routing', 'chain', 3)).Value | Should -Be ($script:eacute + 't' + $script:eacute)
    }
    It 'Get-CanonicalJson: the same document parsed twice is equal; a changed value is not' {
        $a = '{"x":1,"y":["p","q"],"z":"s"}' | ConvertFrom-Json
        $b = '{"x":1,"y":["p","q"],"z":"s"}' | ConvertFrom-Json
        (Get-CanonicalJson -Object $a) | Should -BeExactly (Get-CanonicalJson -Object $b)
        $c = '{"x":1,"y":["q","p"],"z":"s"}' | ConvertFrom-Json
        (Get-CanonicalJson -Object $a) | Should -Not -BeExactly (Get-CanonicalJson -Object $c)
    }
    It 'ConvertTo-JsonStringLiteral escapes only what JSON requires' {
        (ConvertTo-JsonStringLiteral -Value 'a"b\c') | Should -BeExactly '"a\"b\\c"'
        (ConvertTo-JsonStringLiteral -Value ("x" + [char]9 + "y")) | Should -BeExactly '"x\ty"'
        (ConvertTo-JsonStringLiteral -Value '') | Should -BeExactly '""'
        (ConvertTo-JsonStringLiteral -Value ('caf' + [char]0x00e9)) | Should -BeExactly ('"caf' + [char]0x00e9 + '"')
    }
}

Describe 'Get-GenerationMajorAsks (#1513 - a major of the PARENT family is news for a tier entry)' {
    BeforeAll {
        $script:gpinned = [pscustomobject]@{
            'mini'       = 'mmc@MiniMax-M3.1-Flash'
            'gpt'        = 'cx@gpt-6-sol'
            'other-pref' = 'zai@MiniMax-M3.1-Flash'
        }
        $script:gprofs = [pscustomobject]@{ hub = [pscustomobject]@{ models = [pscustomobject]@{ haiku = 'mmc@MiniMax-M3.1-Flash' } } }
    }
    It 'MiniMax-M4 listed, MiniMax-M3.1-Flash pinned (routing AND profile): one row per entry, never an apply' {
        $rows = @(Get-GenerationMajorAsks -Routing $script:gpinned -AvailableIds @('MiniMax-M4', 'MiniMax-M3.1-Flash') -WatchedProviders @('cx@', 'mmc@') -Profiles $script:gprofs)
        $rows.Count | Should -Be 2
        foreach ($r in $rows) {
            $r.Family | Should -Be 'MiniMax-M-Flash'
            $r.Parent | Should -Be 'MiniMax-M'
            $r.Tier | Should -Be '-Flash'
            $r.CurrentId | Should -Be 'MiniMax-M3.1-Flash'
            $r.LatestId | Should -Be 'MiniMax-M4'
            $r.Provider | Should -Be 'mmc@'
        }
        (@($rows | Where-Object { $_.Surface -eq 'profile' })).Count | Should -Be 1
        (@($rows | Where-Object { $_.Surface -eq 'profile' })[0].Spelling) | Should -Be 'profiles.hub.models.haiku'
        (@($rows | Where-Object { $_.Surface -eq 'routing' })[0].Spelling) | Should -Be 'mini'
    }
    It 'nothing is asked when the parent has no newer major (a minor of the tier family is the ordinary diff''s job)' {
        @(Get-GenerationMajorAsks -Routing $script:gpinned -AvailableIds @('MiniMax-M3.2-Flash', 'MiniMax-M3.1-Flash') -WatchedProviders @('mmc@') -Profiles $script:gprofs).Count | Should -Be 0
    }
    It 'an entry whose OWN family already has a newer major is left to the ordinary major decision' {
        # MiniMax-M4-Flash is the same family (MiniMax-M-Flash), one major up.
        @(Get-GenerationMajorAsks -Routing $script:gpinned -AvailableIds @('MiniMax-M4-Flash', 'MiniMax-M4') -WatchedProviders @('mmc@')).Count | Should -Be 0
    }
    It 'an entry without a tier is an ordinary family entry: M3 -> M4 is the ordinary major, not a generation ask' {
        $r = [pscustomobject]@{ 'plain' = 'mmc@MiniMax-M3' }
        @(Get-GenerationMajorAsks -Routing $r -AvailableIds @('MiniMax-M4') -WatchedProviders @('mmc@')).Count | Should -Be 0
        (@(Compare-RoutingToFamilies -Routing $r -AvailableIds @('MiniMax-M4') -WatchedProviders @('mmc@'))[0].Action) | Should -Be 'major'
    }
    It 'an id listed by ANOTHER provider is not news: only the entry''s own provider counts' {
        @(Get-GenerationMajorAsks -Routing $script:gpinned -AvailableIds @('MiniMax-M4') -WatchedProviders @('gc@') -Profiles $script:gprofs).Count | Should -Be 0
    }
}

Describe 'Compare-CascadeStepsToListings (#1513 AC 4 - the exact step to change, never an edit)' {
    BeforeAll {
        $script:casc = @(ConvertFrom-FailoverCascadeEnv -Values @{ haiku = 'vllm-myia@swift-1.5-27b!own > gc@glm-5.3:2 > mmc@MiniMax-M3.1 > role:sonnet' })
    }
    It 'names the step by its position, keeps the concurrency limit and the class: the suggestion is the exact step to write' {
        $outcomes = @(
            @{ Prefix = 'gc@'; Status = 'probed'; Ids = @('glm-5.4', 'glm-5.3'); Reason = '' },
            @{ Prefix = 'vllm-myia@'; Status = 'probed'; Ids = @('swift-1.5-27b', 'swift-1.6-27b'); Reason = '' }
        )
        $rows = @(Compare-CascadeStepsToListings -Cascades $script:casc -Outcomes $outcomes)
        $rows.Count | Should -Be 2
        $glm = @($rows | Where-Object { $_.Provider -eq 'gc@' })[0]
        $glm.Role | Should -Be 'haiku'
        $glm.Index | Should -Be 2
        $glm.Step | Should -Be 'gc@glm-5.3:2'
        $glm.Suggested | Should -Be 'gc@glm-5.4:2'
        $glm.Action | Should -Be 'minor'
        $glm.Family | Should -Be 'glm'
        $swift = @($rows | Where-Object { $_.Provider -eq 'vllm-myia@' })[0]
        $swift.Step | Should -Be 'vllm-myia@swift-1.5-27b!own'
        $swift.Suggested | Should -Be 'vllm-myia@swift-1.6-27b!own'
        $swift.Action | Should -Be 'minor'
    }
    It 'a MAJOR on a step is a major row - suggested, never applied' {
        $outcomes = @(@{ Prefix = 'mmc@'; Status = 'probed'; Ids = @('MiniMax-M4', 'MiniMax-M3.1', 'MiniMax-M3.1-Flash'); Reason = '' })
        $rows = @(Compare-CascadeStepsToListings -Cascades $script:casc -Outcomes $outcomes)
        $rows.Count | Should -Be 1
        $rows[0].Action | Should -Be 'major'
        $rows[0].CurrentId | Should -Be 'MiniMax-M3.1'
        $rows[0].Suggested | Should -Be 'mmc@MiniMax-M4'
    }
    It 'a step whose provider was NOT probed yields no row - a blind spot, never read as "current"' {
        @(Compare-CascadeStepsToListings -Cascades $script:casc -Outcomes @(@{ Prefix = 'gc@'; Status = 'not probed'; Ids = @(); Reason = 'HTTP 401' })).Count | Should -Be 0
    }
}

Describe 'acceptance probe on a provider''s OWN wire (#1513)' {
    BeforeAll {
        # 5.1 does not have System.Net.Http loaded by default; the
        # failure-shape fixture below builds a StringContent to mimic the
        # pwsh-7 exception shape.
        Add-Type -AssemblyName System.Net.Http -ErrorAction SilentlyContinue
        $script:gcT = [pscustomobject]@{ Prefix = 'gc@'; ChatUrl = 'https://api.z.ai/api/coding/paas/v4/chat/completions'; Wire = 'openai'; AuthScheme = 'bearer'; ExtraHeaders = $null; KeyName = 'GLM_CODING_API_KEY' }
        $script:mmcT = [pscustomobject]@{ Prefix = 'mmc@'; ChatUrl = 'https://api.minimax.io/anthropic/v1/messages'; Wire = 'anthropic'; AuthScheme = 'bearer'; ExtraHeaders = $null; KeyName = 'MINIMAX_CODING_API_KEY' }
        $script:okOpenAi = '{"choices":[{"message":{"role":"assistant","content":"ok"},"finish_reason":"stop"}]}'
        $script:okAnthropic = '{"type":"message","content":[{"type":"text","text":"ok"}]}'
    }
    It 'Get-ChatProbeUrl: a simple endpoint, a complex one, a builtin apiPath, no base' {
        (Get-ChatProbeUrl -BaseUrl 'http://h:8000/v1/' -Simple) | Should -Be 'http://h:8000/v1/chat/completions'
        (Get-ChatProbeUrl -BaseUrl 'https://h') | Should -Be 'https://h/v1/chat/completions'
        (Get-ChatProbeUrl -BaseUrl 'https://h' -ApiPath '/v1/chat/completions') | Should -Be 'https://h/v1/chat/completions'
        (Get-ChatProbeUrl -BaseUrl 'https://h' -ApiPath 'v1/chat/completions') | Should -Be 'https://h/v1/chat/completions'
        (Get-ChatProbeUrl -BaseUrl 'https://api.z.ai' -ApiPath '/api/coding/paas/v4/chat/completions') | Should -Be 'https://api.z.ai/api/coding/paas/v4/chat/completions'
        (Get-ChatProbeUrl -BaseUrl '') | Should -Be ''
    }
    It 'Get-ProbeWire: anthropic by transport or by a /messages path, openai otherwise' {
        (Get-ProbeWire -Transport 'anthropic') | Should -Be 'anthropic'
        (Get-ProbeWire -ApiPath '/anthropic/v1/messages') | Should -Be 'anthropic'
        (Get-ProbeWire -ApiPath '/anthropic/v1/messages/') | Should -Be 'anthropic'
        (Get-ProbeWire -ApiPath '/v1/chat/completions') | Should -Be 'openai'
        (Get-ProbeWire) | Should -Be 'openai'
    }
    It 'the request is the SMALLEST that proves the id serves: 16 tokens at most, no thinking control, the key in the HEADER only' {
        $r = Get-AcceptanceProbeRequest -Target $script:gcT -Key 'SECRET-KEY-VALUE' -Id 'glm-5.4'
        $r.Url | Should -Be 'https://api.z.ai/api/coding/paas/v4/chat/completions'
        $r.Headers['Authorization'] | Should -Be 'Bearer SECRET-KEY-VALUE'
        $r.Headers['Content-Type'] | Should -Be 'application/json'
        $body = $r.Body | ConvertFrom-Json
        $body.model | Should -Be 'glm-5.4'
        $body.max_tokens | Should -Be 16
        $body.stream | Should -Be $false
        @($body.messages).Count | Should -Be 1
        $r.Body | Should -Not -Match 'thinking'      # M3.1-Flash refuses `thinking.type: disabled` (400/2013)
        $r.Body | Should -Not -Match 'SECRET-KEY-VALUE'
        $a = Get-AcceptanceProbeRequest -Target $script:mmcT -Key 'SECRET-KEY-VALUE' -Id 'MiniMax-M3.1-Flash' -Wire 'anthropic'
        $a.Headers['anthropic-version'] | Should -Be '2023-06-01'
        $ab = $a.Body | ConvertFrom-Json
        $ab.max_tokens | Should -Be 16
        $ab.model | Should -Be 'MiniMax-M3.1-Flash'
        $a.Body | Should -Not -Match 'thinking'
    }
    It 'Get-ProbeCredential: the inline literal, then config .apiKeys, then the environment - and the reason of a miss is a NAME' {
        $inline = [pscustomobject]@{ KeyInline = 'LITERAL' }
        (Get-ProbeCredential -Target $inline -ApiKeys $null).Key | Should -Be 'LITERAL'
        $named = [pscustomobject]@{ KeyName = 'GLM_CODING_API_KEY' }
        (Get-ProbeCredential -Target $named -ApiKeys @{ GLM_CODING_API_KEY = 'FROM-CONFIG' }).Key | Should -Be 'FROM-CONFIG'
        $envLookup = { param($n) if ($n -eq 'GLM_CODING_API_KEY') { 'FROM-ENV' } else { '' } }
        (Get-ProbeCredential -Target $named -ApiKeys @{} -EnvLookup $envLookup).Key | Should -Be 'FROM-ENV'
        $miss = Get-ProbeCredential -Target $named -ApiKeys @{ OTHER = 'SECRET-OTHER' }
        $miss.Key | Should -Be ''
        $miss.Missing | Should -Be 'no credential (GLM_CODING_API_KEY is neither in config.apiKeys nor in the environment)'
        $open = Get-ProbeCredential -Target ([pscustomobject]@{}) -ApiKeys $null
        $open.Key | Should -Be ''
        $open.Missing | Should -Be ''
    }
    It 'Test-ChatProbeAccepted: a 200 is accepted only when the body is a COMPLETED answer of THAT wire' {
        (Test-ChatProbeAccepted -StatusCode 200 -Content $script:okOpenAi) | Should -Be $true
        (Test-ChatProbeAccepted -StatusCode 200 -Content $script:okAnthropic -Wire 'anthropic') | Should -Be $true
    }
    It 'refuses a 200 carrying an error (#65 class), an empty answer, a non-JSON body, or any other status' {
        (Test-ChatProbeAccepted -StatusCode 200 -Content '{"error":{"message":"model not found"}}') | Should -Be $false
        # An error object ALONGSIDE a plausible answer: the answer shape alone
        # would pass, so this is what makes the error check load-bearing.
        (Test-ChatProbeAccepted -StatusCode 200 -Content '{"error":{"message":"partial"},"choices":[{"message":{"role":"assistant","content":"ok"},"finish_reason":"stop"}]}') | Should -Be $false
        (Test-ChatProbeAccepted -StatusCode 200 -Content '{"error":{"message":"partial"},"type":"message","content":[{"type":"text","text":"ok"}]}' -Wire 'anthropic') | Should -Be $false
        (Test-ChatProbeAccepted -StatusCode 200 -Content '{"choices":[]}') | Should -Be $false
        (Test-ChatProbeAccepted -StatusCode 200 -Content '{"object":"list"}') | Should -Be $false
        (Test-ChatProbeAccepted -StatusCode 200 -Content '<html>gateway</html>') | Should -Be $false
        (Test-ChatProbeAccepted -StatusCode 200 -Content '') | Should -Be $false
        (Test-ChatProbeAccepted -StatusCode 429 -Content $script:okOpenAi) | Should -Be $false
        (Test-ChatProbeAccepted -StatusCode 0 -Content $script:okOpenAi) | Should -Be $false
        (Test-ChatProbeAccepted -StatusCode 200 -Content '{"type":"message"}' -Wire 'anthropic') | Should -Be $false
        (Test-ChatProbeAccepted -StatusCode 200 -Content '{"type":"error","error":{"message":"x"}}' -Wire 'anthropic') | Should -Be $false
    }
    It 'Invoke-AcceptanceProbe sends the pure request through the transport it is given' {
        $script:seen = @{}
        $fetch = { param($u, $h, $b, $t) $script:seen.Url = $u; $script:seen.Auth = $h['Authorization']; $script:seen.Body = $b; $script:seen.Timeout = $t; return @{ Status = 200; Body = $script:okOpenAi } }
        $r = Invoke-AcceptanceProbe -Target $script:gcT -Id 'glm-5.4' -ApiKeys @{ GLM_CODING_API_KEY = 'K-FROM-CONFIG' } -Fetcher $fetch
        $r.StatusCode | Should -Be 200
        $r.Sent | Should -Be $true
        $script:seen.Url | Should -Be 'https://api.z.ai/api/coding/paas/v4/chat/completions'
        $script:seen.Auth | Should -Be 'Bearer K-FROM-CONFIG'
        ($script:seen.Body | ConvertFrom-Json).model | Should -Be 'glm-5.4'
        $script:seen.Timeout | Should -Be 30
    }
    It 'never sends, and never names a value, when the credential is missing: the reason carries the key NAME only' {
        $script:calledFlag = @{ Called = $false }
        $fetch = { param($u, $h, $b, $t) $script:calledFlag.Called = $true; return @{ Status = 200; Body = $script:okOpenAi } }
        $r = Invoke-AcceptanceProbe -Target $script:gcT -Id 'glm-5.4' -ApiKeys @{ OTHER_KEY = 'SECRET-OTHER-VALUE' } -Fetcher $fetch
        $r.Sent | Should -Be $false
        $r.StatusCode | Should -Be 0
        $r.Reason | Should -Match 'no credential \(GLM_CODING_API_KEY'
        $r.Reason | Should -Not -Match 'SECRET-OTHER-VALUE'
        $script:calledFlag.Called | Should -Be $false
    }
    It 'never sends when no chat surface is declared' {
        $r = Invoke-AcceptanceProbe -Target ([pscustomobject]@{ Prefix = 'x@' }) -Id 'x-1' -ApiKeys @{ K = 'v' }
        $r.Sent | Should -Be $false
        $r.Reason | Should -Be 'no chat surface declared'
    }
    It 'reads the status and the body of a transport failure (both interpreter shapes) and never throws' {
        $script:r7 = New-Object System.Exception('The response status code does not indicate success: 404.')
        $resp = [pscustomobject]@{ StatusCode = [System.Net.HttpStatusCode]404 }
        $resp | Add-Member -MemberType NoteProperty -Name Content -Value (New-Object System.Net.Http.StringContent('{"error":{"message":"no such surface"}}'))
        $script:r7 | Add-Member -MemberType NoteProperty -Name Response -Value $resp
        $p7 = Invoke-AcceptanceProbe -Target $script:gcT -Id 'glm-5.4' -ApiKeys @{ GLM_CODING_API_KEY = 'K' } -Fetcher { param($u, $h, $b, $t) throw $script:r7 }
        $p7.Sent | Should -Be $true
        $p7.StatusCode | Should -Be 404
        $p7.Content | Should -Be '{"error":{"message":"no such surface"}}'
        (Test-ModelRetired -StatusCode $p7.StatusCode -ModelId 'glm-5.4' -Content $p7.Content) | Should -Be $false

        $script:r5 = New-Object System.Exception('The remote server returned an error: (404) Not Found.')
        $resp5 = [pscustomobject]@{ StatusCode = [System.Net.HttpStatusCode]404 }
        $resp5 | Add-Member -MemberType ScriptMethod -Name GetResponseStream -Value { $bytes = [System.Text.Encoding]::UTF8.GetBytes('{"detail":"model glm-5.4 not found"}'); return (New-Object System.IO.MemoryStream -ArgumentList (, $bytes)) }
        $script:r5 | Add-Member -MemberType NoteProperty -Name Response -Value $resp5
        $p5 = Invoke-AcceptanceProbe -Target $script:gcT -Id 'glm-5.4' -ApiKeys @{ GLM_CODING_API_KEY = 'K' } -Fetcher { param($u, $h, $b, $t) throw $script:r5 }
        $p5.StatusCode | Should -Be 404
        (Test-ModelRetired -StatusCode $p5.StatusCode -ModelId 'glm-5.4' -Content $p5.Content) | Should -Be $true

        $p0 = Invoke-AcceptanceProbe -Target $script:gcT -Id 'glm-5.4' -ApiKeys @{ GLM_CODING_API_KEY = 'K' } -Fetcher { param($u, $h, $b, $t) throw (New-Object System.Net.WebException('The operation has timed out')) }
        $p0.Sent | Should -Be $true
        $p0.StatusCode | Should -Be 0
        $p0.Reason | Should -Match 'request failed'
    }
}

Describe 'profiles in the per-provider diff (#1513 AC 1 - every entry that pins the older id)' {
    BeforeAll {
        $script:pr = [pscustomobject]@{ hub = [pscustomobject]@{ models = [pscustomobject]@{ sonnet = 'gc@glm-5.3'; haiku = 'mmc@MiniMax-M3.1-Flash'; opus = 'cx@gpt-6-sol'; bare = 'glm-5.2' }; apiKey = 'SECRET-PROFILE-KEY' } }
        $script:rt = [pscustomobject]@{ 'glm-5.3' = 'gc@glm-5.3' }
        $script:none = [pscustomobject]@{ 'none' = 'ds@x' }
    }
    It 'Get-ProfileEntriesRouting gives the role models as routing-shaped entries keyed by their path - and nothing else' {
        $p = Get-ProfileEntriesRouting -Profiles $script:pr
        (@($p.PSObject.Properties.Name) -join ',') | Should -Be 'profiles.hub.models.sonnet,profiles.hub.models.haiku,profiles.hub.models.opus,profiles.hub.models.bare'
        $p.'profiles.hub.models.haiku' | Should -Be 'mmc@MiniMax-M3.1-Flash'
        # the config-chrome fields (a credential among them) never enter the map
        @($p.PSObject.Properties | Where-Object { [string]$_.Value -match 'SECRET-PROFILE-KEY' }).Count | Should -Be 0
        ($null -eq (Get-ProfileEntriesRouting -Profiles $null)) | Should -Be $true
    }
    It 'a newer minor on the probed provider yields a decision for the routing entry AND the profile role model, each tagged with its surface' {
        $o = @(@{ Prefix = 'gc@'; Status = 'probed'; Ids = @('glm-5.4', 'glm-5.3'); Reason = '' })
        $d = @(Compare-ProbedProviderToFamilies -Routing $script:rt -Outcomes $o -Profiles $script:pr)
        $d.Count | Should -Be 2
        $prof = @($d | Where-Object { $_.Surface -eq 'profile' })[0]
        $prof.Spelling | Should -Be 'profiles.hub.models.sonnet'
        $prof.Action | Should -Be 'minor'
        $prof.NewTarget | Should -Be 'gc@glm-5.4'
        $prof.Eligible | Should -Be $true
        (@($d | Where-Object { $_.Surface -eq 'routing' })).Count | Should -Be 1
    }
    It 'the MiniMax M3.1 shape on mmc@: a minor of the tier family is a minor decision' {
        $o = @(@{ Prefix = 'mmc@'; Status = 'probed'; Ids = @('MiniMax-M3.2-Flash', 'MiniMax-M3.1-Flash'); Reason = '' })
        $d = @(Compare-ProbedProviderToFamilies -Routing $script:none -Outcomes $o -Profiles $script:pr)
        $d.Count | Should -Be 1
        $d[0].Spelling | Should -Be 'profiles.hub.models.haiku'
        $d[0].NewTarget | Should -Be 'mmc@MiniMax-M3.2-Flash'
    }
    It 'a bare profile value and a value on an UNPROBED provider are never eligible - no decision at all' {
        $o = @(@{ Prefix = 'gc@'; Status = 'probed'; Ids = @('glm-5.4', 'glm-5.3', 'glm-5.2'); Reason = '' })
        $d = @(Compare-ProbedProviderToFamilies -Routing $script:none -Outcomes $o -Profiles $script:pr)
        @($d | Where-Object { $_.Spelling -eq 'profiles.hub.models.bare' }).Count | Should -Be 0
        @($d | Where-Object { $_.Spelling -eq 'profiles.hub.models.opus' }).Count | Should -Be 0
    }
}

Describe 'Test-VersionEventEmitted -SinceUtc (#1513 AC 2 - an unresolved fact is re-reported daily, not once forever)' {
    BeforeAll {
        $script:dd = Join-Path ([System.IO.Path]::GetTempPath()) ("mvwsince-" + [guid]::NewGuid().ToString('N'))
        New-Item -ItemType Directory -Path $script:dd -Force | Out-Null
        $script:sinceEv = Join-Path $script:dd 'events.log'
        $script:sinceQ = @{ EventsPath = $script:sinceEv; Kind = 'major-available'; Family = 'MiniMax-M-Flash'; From = 'MiniMax-M3.1-Flash'; To = 'MiniMax-M4'; Provider = 'mmc@' }
        $script:dayAgo = [datetimeoffset]::Parse('2026-12-07T05:00:00Z').AddHours(-24)
        $script:writeAt = { param([string]$ts)
            $line = @{ ts = $ts; kind = 'major-available'; family = 'MiniMax-M-Flash'; from = 'MiniMax-M3.1-Flash'; to = 'MiniMax-M4'; provider = 'mmc@'; detail = 'x' } | ConvertTo-Json -Compress
            [System.IO.File]::AppendAllText($script:sinceEv, $line + "`n", (New-Object System.Text.UTF8Encoding($false))) }
    }
    AfterAll { Remove-Item $script:dd -Recurse -Force -ErrorAction SilentlyContinue }
    It 'a fact written inside the window is suppressed; the SAME fact written before it is re-emitted' {
        [System.IO.File]::WriteAllText($script:sinceEv, '')
        & $script:writeAt '2026-12-07T04:30:00.0000000Z'
        (Test-VersionEventEmitted @script:sinceQ -SinceUtc $script:dayAgo) | Should -Be $true
        [System.IO.File]::WriteAllText($script:sinceEv, '')
        & $script:writeAt '2026-12-05T04:00:00.0000000Z'
        (Test-VersionEventEmitted @script:sinceQ -SinceUtc $script:dayAgo) | Should -Be $false
        # without a cutoff, the old rule stands: once written, a known fact
        (Test-VersionEventEmitted @script:sinceQ) | Should -Be $true
    }
    It 'a line whose ts cannot be read is an OLD fact - it never keeps a new one silent' {
        [System.IO.File]::WriteAllText($script:sinceEv, '{"kind":"major-available","family":"MiniMax-M-Flash","from":"MiniMax-M3.1-Flash","to":"MiniMax-M4","provider":"mmc@"}' + "`n" + '{"ts":"not-a-date","kind":"major-available","family":"MiniMax-M-Flash","from":"MiniMax-M3.1-Flash","to":"MiniMax-M4","provider":"mmc@"}' + "`n")
        (Test-VersionEventEmitted @script:sinceQ -SinceUtc $script:dayAgo) | Should -Be $false
    }
    It 'a different fact of the same kind is never silenced by a fresh one' {
        [System.IO.File]::WriteAllText($script:sinceEv, '')
        & $script:writeAt '2026-12-07T04:30:00.0000000Z'
        $q2 = @{ EventsPath = $script:sinceEv; Kind = 'major-available'; Family = 'MiniMax-M-Flash'; From = 'MiniMax-M3.1-Flash'; To = 'MiniMax-M5'; Provider = 'mmc@' }
        (Test-VersionEventEmitted @q2 -SinceUtc $script:dayAgo) | Should -Be $false
    }
}

Describe 'the tick summary (#1513 AC 3 - one line per tick, to the coordinator''s sink)' {
    BeforeAll {
        $script:sd = Join-Path ([System.IO.Path]::GetTempPath()) ("mvwsum-" + [guid]::NewGuid().ToString('N'))
        New-Item -ItemType Directory -Path $script:sd -Force | Out-Null
        $script:emptyLine = '[summary] model versions — applied 0 / majors pending 0 / still-behind 0 / blind 0 of 0 providers'
    }
    AfterAll { Remove-Item $script:sd -Recurse -Force -ErrorAction SilentlyContinue }
    It 'states the four counts with their items, and the blind providers as a share of every provider SEEN' {
        $s = New-WatchSummary
        $s.Applied = @('glm glm-5.3->5.4 on gc@')
        $s.Majors = @('MiniMax-M-Flash on mmc@: MiniMax-M3.1-Flash->MiniMax-M4')
        $s.Behind = @('glm on gc@: gc@glm-5.3->gc@glm-5.4')
        $s.Blind = @('ds@: no credential (DEEPSEEK_API_KEY ...)', 'kc@: no probe surface')
        $s.Probed = @('gc@', 'mmc@', 'cx@')
        $line = Format-WatchSummaryLine -Summary $s
        $line | Should -Match '^\[summary\] model versions'
        $line | Should -Match 'applied 1 \(glm glm-5\.3->5\.4 on gc@\)'
        $line | Should -Match 'majors pending 1 \(MiniMax-M-Flash on mmc@'
        $line | Should -Match 'still-behind 1 \(glm on gc@'
        $line | Should -Match 'blind 2 of 5 providers \(ds@: no credential'
    }
    It 'an empty ledger is four zeros and an empty share - still one line' {
        (Format-WatchSummaryLine -Summary (New-WatchSummary)) | Should -BeExactly $script:emptyLine
    }
    It 'more than five items are summarised as +N more' {
        (Format-CountTail -Items @('a', 'b', 'c', 'd', 'e', 'f', 'g')) | Should -BeExactly ' (a; b; c; d; e; +2 more)'
        (Format-CountTail -Items @()) | Should -BeExactly ''
    }
    It 'Write-WatchSummary rewrites the state file, appends ONE summary event and returns the line' {
        $state = Join-Path $script:sd 'summary.json'
        $evts = Join-Path $script:sd 'events.log'
        $s = New-WatchSummary
        $s.Applied = @('glm 5.3->5.4 on gc@')
        $line = Write-WatchSummary -Summary $s -SummaryPath $state -EventsPath $evts
        $line | Should -BeExactly (Format-WatchSummaryLine -Summary $s)
        $onDisk = [System.IO.File]::ReadAllText($state) | ConvertFrom-Json
        @($onDisk.applied).Count | Should -Be 1
        $onDisk.applied[0] | Should -Be 'glm 5.3->5.4 on gc@'
        (@($onDisk.PSObject.Properties.Name) -join ',') | Should -Be 'ts,applied,majors_pending,still_behind,blind,probed'
        $lines = @(Get-Content $evts)
        $lines.Count | Should -Be 1
        ($lines[0] | ConvertFrom-Json).kind | Should -Be 'summary'
        # a second tick REPLACES the state - it is the current state, not a journal
        $s2 = New-WatchSummary
        $null = Write-WatchSummary -Summary $s2 -SummaryPath $state -EventsPath $evts
        @(([System.IO.File]::ReadAllText($state) | ConvertFrom-Json).applied).Count | Should -Be 0
        @(Get-Content $evts).Count | Should -Be 2
    }
    It 'writes nothing when no sink is given, and no event under -NoEvent' {
        $state = Join-Path $script:sd 'noevent.json'
        $evts = Join-Path $script:sd 'noevent.log'
        $null = Write-WatchSummary -Summary (New-WatchSummary) -SummaryPath $state -EventsPath $evts -NoEvent
        (Test-Path -LiteralPath $evts) | Should -Be $false
        (Test-Path -LiteralPath $state) | Should -Be $true
        (Write-WatchSummary -Summary (New-WatchSummary)) | Should -BeExactly $script:emptyLine
    }
}


Describe 'model-version-watch.ps1 - probe/apply topology, daily gate, one summary (#1513)' {
    BeforeAll { $script:text = [System.IO.File]::ReadAllText((Join-Path $PSScriptRoot '..\model-version-watch.ps1')) }

    It 'probes and APPLIES on the probe path, BEFORE the Codex network phase; the Codex lane edits after its own listing' {
        $probeAt = $script:text.IndexOf('Format-ProviderProbeLine')
        $netAt = $script:text.IndexOf('--- 3. Available versions')
        $probeAt | Should -BeGreaterThan 0
        $netAt | Should -BeGreaterThan 0
        $probeAt | Should -BeLessThan $netAt
        # #1513: the probe path no longer only reports — it applies, before the
        # Codex phase (whose own exit may never be reached).
        $providerApplyAt = $script:text.IndexOf('-ProbeKind provider')
        $providerApplyAt | Should -BeGreaterThan $probeAt
        $providerApplyAt | Should -BeLessThan $netAt
        $codexApplyAt = $script:text.IndexOf('-ProbeKind codex')
        $codexApplyAt | Should -BeGreaterThan $netAt
        # the edit is per family, carrying that family's decisions, once
        ([regex]::Matches($script:text, 'Invoke-MinorApply -Family')).Count | Should -Be 2
        $script:text | Should -Match 'DRYRUN would repin'
    }

    It 'a Codex lane with nothing pending still reaches the reload: no exit between the Codex diff and section 6' {
        # The defect the sandbox found: a provider-path repin decided restart-now,
        # the Codex lane had nothing pending, and the runner exited at the old
        # `$pending.Count -eq 0` guard — section 6 never launched the drain, so
        # the hub kept serving a retired id.
        $pendingAt = $script:text.IndexOf('$pending = @($decisions')
        $reloadAt = $script:text.IndexOf('Invoke-ReloadIfNeeded', $pendingAt)
        $pendingAt | Should -BeGreaterThan 0
        $reloadAt | Should -BeGreaterThan $pendingAt
        $between = $script:text.Substring($pendingAt, $reloadAt - $pendingAt)
        $between | Should -Not -Match '(?m)^\s*exit '
        $script:text | Should -Not -Match 'if \(\$pending\.Count -eq 0\) \{ exit 0 \}'
        $script:text | Should -Not -Match 'if \(\$actionable\.Count -eq 0\) \{ exit 0 \}'
    }

    It 'every exit inside the try lands in the ONE summary emitted from the finally' {
        $finallyAt = $script:text.IndexOf('} finally {')
        $finallyAt | Should -BeGreaterThan 0
        $tail = $script:text.Substring($finallyAt)
        $tail | Should -Match 'Write-WatchSummary'
        ([regex]::Matches($tail, '(?m)^\s*exit ')).Count | Should -Be 1
        # the try holds early exits (OAuth, listing, pending) — that is the point
        $head = $script:text.Substring(0, $finallyAt)
        ([regex]::Matches($head, '(?m)^\s*exit ')).Count | Should -BeGreaterThan 4
        $script:text | Should -Match '\(\$restartWhy -join ''; ''\)'
    }

    It 'an unresolved fact goes through ONE daily gate — never a Write-VersionEvent on every tick' {
        $script:text | Should -Match 'function Write-DailyEvent'
        $script:text | Should -Match 'Test-VersionEventEmitted -EventsPath \$eventsPath -Kind \$Kind'
        $script:text | Should -Match '-SinceUtc \$dayAgo'
        # the facts that stay true: 5 major-available sites, 2 still-behind
        # WRITES + the probe gate's READ of the same fact (#1533 — the gate
        # asks whether this candidate was already refused)
        ([regex]::Matches($script:text, '-Kind major-available')).Count | Should -Be 5
        ([regex]::Matches($script:text, '-Kind still-behind')).Count | Should -Be 3
        # the kind #1513 retired: a major is 'major-available' now
        $script:text | Should -Not -Match "-Kind major-ask"
        # the report-only info event stays a direct write (dedup on the old rule)
        ([regex]::Matches($script:text, 'Write-VersionEvent[^\n]*-Kind info')).Count | Should -Be 1
    }

    It 'a dry run returns BEFORE the acceptance probe: no completion is paid for a preview' {
        $dryAt = $script:text.IndexOf('DRYRUN would repin')
        $probeAt = $script:text.IndexOf('$accept = & $probeOne')
        $dryAt | Should -BeGreaterThan 0
        $probeAt | Should -BeGreaterThan $dryAt
        # and the reload is under the same -DryRun guard (the guard moved into
        # Invoke-ReloadIfNeeded so the Codex failure exits share it, #1533 B1)
        $script:text | Should -Match 'function Invoke-ReloadIfNeeded \{'
        $script:text | Should -Match 'if \(\$DryRun -or -not \$restartNow\) \{ return \}'
    }

    It 'every Codex failure exit calls Invoke-ReloadIfNeeded first (#1533 B1)' {
        # Five failure exits sit between the provider apply and section 6: no
        # OAuth file, unparseable OAuth, no access_token, models list failed,
        # 0 ids. Each must run the reload before leaving, or a provider repin
        # whose old id was retired leaves the hub on a dead id until the
        # nightly restart — and the next tick cannot see it any more.
        $guarded = 0
        foreach ($m in [regex]::Matches($script:text, '(?m)^\s*exit [01]\b')) {
            $start = [Math]::Max(0, $m.Index - 260)
            $window = $script:text.Substring($start, $m.Index - $start)
            if ($window -match 'Invoke-ReloadIfNeeded') { $guarded++ }
        }
        $guarded | Should -Be 5
    }

    It 'the config is never printed: no log or event line interpolates it (#1513 AC)' {
        ([regex]::Matches($script:text, '(?s)& \$logTs[^\n]*\$config')).Count | Should -Be 0
        ([regex]::Matches($script:text, '(?s)-Detail[^\n]*\$config')).Count | Should -Be 0
        $script:text | Should -Not -Match 'ConvertTo-Json[^\n]*\$config'
    }
}

Describe 'model-version-watch.ps1 - end to end, hermetic sandbox (#1513)' {
    BeforeAll {
        $script:sandboxScript = Join-Path $PSScriptRoot 'model-version-watch-sandbox.ps1'
        $script:hostExe = (Get-Process -Id $PID).Path
        $script:cfgSentinelKeys = @('SENTINEL-GLM-KEY', 'SENTINEL-MMAX-KEY', 'SENTINEL-OAUTH-TOKEN')
        $script:e2eRoots = @()

        function script:Write-E2eText {
            param([string]$Path, [string]$Text)
            [System.IO.File]::WriteAllText($Path, $Text, (New-Object System.Text.UTF8Encoding($false)))
        }

        function script:Set-E2eConfig {
            # Hand-written on purpose: 4-space indent and a COMPACT chain array
            # are the formatting the surgical edit must preserve byte for byte.
            param([string]$Root, [switch]$NoCodexPending)
            $text = @'
{
    "apiKeys": {
        "GLM_CODING_API_KEY": "SENTINEL-GLM-KEY",
        "MINIMAX_CODING_API_KEY": "SENTINEL-MMAX-KEY"
    },
    "routing": {
        "glm-5.3": "gc@glm-5.3",
        "sol": ["cx@gpt-6-sol", "oai@gpt-6-sol"],
        "sol-legacy": "cx@gpt-5.6-sol",
        "mini": "mmc@MiniMax-M3.1-Flash",
        "astra": "cx@gpt-6-astra"
    },
    "profiles": {
        "hub": {
            "models": {
                "sonnet": "gc@glm-5.3",
                "haiku": "mmc@MiniMax-M3.1-Flash",
                "opus": "cx@gpt-6-sol"
            }
        }
    }
}
'@
            $text = $text -replace "`r`n", "`n"
            if ($NoCodexPending) {
                # Nothing the Codex diff could act on: the reload test must be
                # decided by the PROVIDER path alone (mutation M2 depends on it).
                $text = $text.Replace("        `"sol-legacy`": `"cx@gpt-5.6-sol`",`n", "")
            }
            Write-E2eText -Path (Join-Path $Root 'config.json') -Text $text
        }

        function script:Set-E2eWorld {
            # The fake internet, keyed by HOST. `serving` is what answers a
            # completion: an id listed but not serving answers 404 naming the
            # model — the retirement shape.
            param([string]$Root, [switch]$RetireGlmOld, [switch]$NothingNewer, [switch]$RefuseGlmNew)
            $glm = @('glm-5.4', 'glm-5.3')
            $glmServe = @('glm-5.4', 'glm-5.3')
            $mm = @('MiniMax-M4', 'MiniMax-M3.1-Flash')
            $mmServe = @('MiniMax-M3.1-Flash')
            $gpt = @('gpt-6.1-sol', 'gpt-6-sol', 'gpt-6-astra')
            $gptServe = @('gpt-6.1-sol', 'gpt-6-sol', 'gpt-6-astra')
            if ($RefuseGlmNew) {
                # #1533: LISTED but not serving — the refusal the probe gate
                # must remember instead of re-paying every tick.
                $glmServe = @('glm-5.3')
                $gpt = @('gpt-6-sol', 'gpt-6-astra')
                $gptServe = @('gpt-6-sol', 'gpt-6-astra')
            }
            if ($RetireGlmOld) {
                $glmServe = @('glm-5.4')
                $gpt = @('gpt-6-sol', 'gpt-6-astra')
                $gptServe = @('gpt-6-sol', 'gpt-6-astra')
            }
            if ($NothingNewer) {
                $glm = @('glm-5.3'); $glmServe = @('glm-5.3')
                $mm = @('MiniMax-M3.1-Flash'); $mmServe = @('MiniMax-M3.1-Flash')
                $gpt = @('gpt-6-sol', 'gpt-6-astra'); $gptServe = @('gpt-6-sol', 'gpt-6-astra')
            }
            $world = [ordered]@{
                models  = [ordered]@{ 'api.z.ai' = $glm; 'api.minimax.io' = $mm; 'chatgpt.com' = $gpt }
                serving = [ordered]@{ 'api.z.ai' = $glmServe; 'api.minimax.io' = $mmServe; 'chatgpt.com' = $gptServe }
            }
            Write-E2eText -Path (Join-Path $Root 'world.json') -Text ($world | ConvertTo-Json -Depth 6)
        }

        function script:New-E2eSandbox {
            param([string]$Tag, [switch]$NoOAuth, [switch]$NothingNewer, [switch]$NoCodexPending)
            $root = Join-Path ([System.IO.Path]::GetTempPath()) ("mvwe2e-$Tag-" + [guid]::NewGuid().ToString('N').Substring(0, 8))
            New-Item -ItemType Directory -Path $root -Force | Out-Null
            New-Item -ItemType Directory -Path (Join-Path $root 'home') -Force | Out-Null
            Write-E2eText -Path (Join-Path $root 'home\model-version-watch.enabled') -Text 'enabled'
            Set-E2eConfig -Root $root -NoCodexPending:$NoCodexPending
            Set-E2eWorld -Root $root -NothingNewer:$NothingNewer
            if (-not $NoOAuth) {
                Write-E2eText -Path (Join-Path $root 'codex-oauth.json') -Text '{"tokens":{"access_token":"SENTINEL-OAUTH-TOKEN"},"account_id":"acct-1"}'
            }
            # NAMES only ever leave this file in production; the fixture values
            # here are what the acceptance probe must send from CONFIG.
            $envText = @'
CLAUDISH_FAILOVER_HAIKU=vllm-myia@swift-1.5-27b!own > mmc@MiniMax-M3.1-Flash > gc@glm-5.3:2
CLAUDISH_FAILOVER_ROLE_MODELS=gpt-6-sol:sonnet,gpt-6-astra:sonnet
CLAUDISH_FAILOVER_ACTIVE=
CLAUDISH_FAILOVER_AUTO=1
'@
            Write-E2eText -Path (Join-Path $root 'hub.env') -Text ($envText -replace "`r`n", "`n")
            # The drain fixture: accepts the -Detach contract and EXITS 0 only
            # when every forwarded argument arrived intact — the #352 shape.
            $drain = @'
param(
    [switch]$Detach,
    [string]$Reason = '',
    [string]$ClaudishHome = '',
    [string]$LogPath = ''
)
$ok = ($Detach -and $Reason -and $ClaudishHome -and $LogPath)
$record = [ordered]@{ ok = $ok; detach = [bool]$Detach; reason = $Reason; claudishHome = $ClaudishHome; logPath = $LogPath } | ConvertTo-Json -Compress
[System.IO.File]::WriteAllText((Join-Path $PSScriptRoot 'drain-args.json'), $record, (New-Object System.Text.UTF8Encoding($false)))
if (-not $ok) { Write-Output 'FIXTURE: an argument did not arrive'; exit 3 }
Write-Output 'START model-version-watch drain fixture'
exit 0
'@
            Write-E2eText -Path (Join-Path $root 'drain-fixture.ps1') -Text ($drain -replace "`r`n", "`n")
            $script:e2eRoots += $root
            return $root
        }

        function script:Invoke-E2eRun {
            # Off the wire: the sandbox shadows BOTH cmdlets the watch can reach
            # with, and clears every provider credential in the child process.
            param([string]$Root, [switch]$DryRun, [int]$MaxProbes = 0)
            $psi = New-Object System.Diagnostics.ProcessStartInfo
            $psi.FileName = $script:hostExe
            $psi.Arguments = "-NoProfile -ExecutionPolicy Bypass -File `"$($script:sandboxScript)`" -Sandbox `"$Root`""
            if ($DryRun) { $psi.Arguments += ' -DryRun' }
            if ($MaxProbes -gt 0) { $psi.Arguments += " -MaxProbes $MaxProbes" }
            $psi.UseShellExecute = $false
            $psi.CreateNoWindow = $true
            $psi.RedirectStandardOutput = $true
            $psi.RedirectStandardError = $true
            $p = [System.Diagnostics.Process]::Start($psi)
            $o = $p.StandardOutput.ReadToEndAsync()
            $e = $p.StandardError.ReadToEndAsync()
            if (-not $p.WaitForExit(240000)) {
                try { $p.Kill() } catch { }
                throw "sandbox run under $($script:hostExe) timed out"
            }
            $out = $o.GetAwaiter().GetResult()
            $err = $e.GetAwaiter().GetResult()
            $log = Join-Path $Root 'run.log'
            $existing = ''
            if (Test-Path -LiteralPath $log) { $existing = [System.IO.File]::ReadAllText($log) }
            Write-E2eText -Path $log -Text ($existing + $out + $err)
            if (-not $out.Trim()) { throw "sandbox printed no exit code; stderr: $err" }
            return [int](($out.Trim() | ConvertFrom-Json).exit)
        }

        function script:Get-E2eText {
            param([string]$Root, [string]$Name)
            $p = Join-Path $Root $Name
            if (-not (Test-Path -LiteralPath $p)) { return '' }
            # BOM-aware: a 5.1 redirection writes UTF-16LE, and a log read as
            # UTF-8 then interleaves NULs and matches nothing.
            $bytes = [System.IO.File]::ReadAllBytes($p)
            if ($bytes.Length -ge 2 -and $bytes[0] -eq 0xFF -and $bytes[1] -eq 0xFE) {
                return [System.Text.Encoding]::Unicode.GetString($bytes, 2, $bytes.Length - 2)
            }
            if ($bytes.Length -ge 3 -and $bytes[0] -eq 0xEF -and $bytes[1] -eq 0xBB -and $bytes[2] -eq 0xBF) {
                return [System.Text.Encoding]::UTF8.GetString($bytes, 3, $bytes.Length - 3)
            }
            return [System.Text.Encoding]::UTF8.GetString($bytes)
        }

        function script:Get-E2eEvents {
            param([string]$Root)
            $p = Join-Path $Root 'home\model-version-events.log'
            if (-not (Test-Path -LiteralPath $p)) { return @() }
            return @([System.IO.File]::ReadAllLines($p) | Where-Object { $_.Trim() } | ForEach-Object { $_ | ConvertFrom-Json })
        }

        function script:Get-E2eHttp {
            param([string]$Root)
            $p = Join-Path $Root 'http.log'
            if (-not (Test-Path -LiteralPath $p)) { return @() }
            return @([System.IO.File]::ReadAllLines($p) | Where-Object { $_.Trim() } | ForEach-Object { $_ | ConvertFrom-Json })
        }

        function script:Get-E2eSummary {
            param([string]$Root)
            $p = Join-Path $Root 'home\model-version-summary.json'
            if (-not (Test-Path -LiteralPath $p)) { return $null }
            return ([System.IO.File]::ReadAllText($p) | ConvertFrom-Json)
        }

        function script:Assert-E2eNoSentinel {
            param([string]$Root)
            $forbidden = @('SENTINEL-GLM-KEY', 'SENTINEL-MMAX-KEY', 'SENTINEL-OAUTH-TOKEN')
            foreach ($name in @('run.log', 'home\model-version-events.log', 'home\model-version-summary.json')) {
                $t = Get-E2eText -Root $Root -Name $name
                foreach ($s in $forbidden) {
                    ($t.Contains($s)) | Should -Be $false
                }
            }
        }
    }

    AfterAll {
        foreach ($r in @($script:e2eRoots)) {
            if ($r -and (Test-Path -LiteralPath $r)) { Remove-Item -LiteralPath $r -Recurse -Force -ErrorAction SilentlyContinue }
        }
    }

    It 'tick 1: applies the minor on the probed provider AND the Codex lane, asks for majors, never edits a cascade step' {
        $script:A = New-E2eSandbox -Tag 'a'
        $cfgBefore = Get-E2eText -Root $script:A -Name 'config.json'
        $code = Invoke-E2eRun -Root $script:A
        $code | Should -Be 0
        $log = Get-E2eText -Root $script:A -Name 'run.log'
        $cfg = Get-E2eText -Root $script:A -Name 'config.json'

        # --- routing and profile, on disk, in place ---
        $cfg | Should -Match '"glm-5\.3": "gc@glm-5\.4"'
        $cfg | Should -Match '"glm-5\.4": "gc@glm-5\.4"'
        $cfg | Should -Match '"sonnet": "gc@glm-5\.4"'
        # the oai@ member of the chain stays put; the cx@ member moved; the
        # COMPACT single-line array survived the edit
        $cfg | Should -Match '\["cx@gpt-6\.1-sol", "oai@gpt-6-sol"\]'
        $cfg | Should -Match '"gpt-6\.1-sol": "cx@gpt-6\.1-sol"'
        # a major on the Codex lane is an ASK: never edited
        $cfg | Should -Match '"sol-legacy": "cx@gpt-5\.6-sol"'
        # untouched neighbours, byte-level formatting intact
        $cfg | Should -Match '"haiku": "mmc@MiniMax-M3\.1-Flash"'
        $cfg | Should -Match '"astra": "cx@gpt-6-astra"'
        $cfg | Should -Match '"GLM_CODING_API_KEY": "SENTINEL-GLM-KEY"'
        ($cfg -split "`n").Count | Should -Be (($cfgBefore -split "`n").Count + 2)   # two new-spelling keys
        $cfg | Should -Match '(?m)^    "profiles": \{'

        # --- a backup holds the PRE-edit file ---
        $backups = @(Get-ChildItem -LiteralPath $script:A -Filter 'config.json.bak-*' -ErrorAction SilentlyContinue)
        $backups.Count | Should -BeGreaterThan 0
        ([System.IO.File]::ReadAllText($backups[0].FullName)) | Should -Match '"glm-5\.3": "gc@glm-5\.3"'

        # --- events ---
        $evts = Get-E2eEvents -Root $script:A
        @($evts | Where-Object { $_.kind -eq 'minor-applied' }).Count | Should -Be 2
        @($evts | Where-Object { $_.kind -eq 'minor-applied' -and $_.family -eq 'glm' -and $_.provider -eq 'gc@' }).Count | Should -Be 1
        @($evts | Where-Object { $_.kind -eq 'minor-applied' -and $_.family -eq 'gpt-sol' }).Count | Should -Be 1
        @($evts | Where-Object { $_.kind -eq 'major-available' }).Count | Should -Be 2
        @($evts | Where-Object { $_.kind -eq 'major-available' -and $_.family -eq 'MiniMax-M-Flash' }).Count | Should -Be 1
        @($evts | Where-Object { $_.kind -eq 'still-behind' -and $_.family -eq 'glm' }).Count | Should -Be 1
        @($evts | Where-Object { $_.kind -eq 'summary' }).Count | Should -Be 1
        @($evts | Where-Object { $_.kind -eq 'major-ask' }).Count | Should -Be 0

        # --- the cascade step is NAMED, never edited ---
        # the step number counts EVERY step of the role (vllm #1, mmc #2, gc #3)
        $log | Should -Match 'CASCADE-STEP BEHIND: CLAUDISH_FAILOVER_HAIKU step #3: gc@glm-5\.3:2 -> gc@glm-5\.4:2'
        $log | Should -Match 'operator act, never edited here'
        $envAfter = Get-E2eText -Root $script:A -Name 'hub.env'
        $envAfter | Should -Match 'gc@glm-5\.3:2'   # the env still pins the old step

        # --- the budgeted calls: 16 tokens, majors never probed ---
        $http = Get-E2eHttp -Root $script:A
        $posts = @($http | Where-Object { $_.method -eq 'POST' })
        $postModels = @($posts | ForEach-Object { [string]$_.model })
        ($postModels -contains 'glm-5.4') | Should -Be $true
        ($postModels -contains 'gpt-6.1-sol') | Should -Be $true
        ($postModels -contains 'MiniMax-M4') | Should -Be $false      # a major is never probed
        ($postModels -contains 'glm-5.3') | Should -Be $true         # the old id's reload probe
        ($postModels -contains 'gpt-6-sol') | Should -Be $true
        # the provider wire carries the 16-token cap (the Codex wire takes no
        # token cap — its probe sends stream=true and no max_output_tokens)
        foreach ($p in @($posts | Where-Object { $_.model -eq 'glm-5.4' })) {
            [string]$p.max_tokens | Should -Be '16'
        }
        @($http | Where-Object { $_.method -eq 'GET' -and $_.host -eq 'api.z.ai' }).Count | Should -BeGreaterThan 0
        @($http | Where-Object { $_.method -eq 'GET' -and $_.host -eq 'api.minimax.io' }).Count | Should -BeGreaterThan 0
        @($http | Where-Object { $_.method -eq 'GET' -and $_.host -eq 'chatgpt.com' }).Count | Should -BeGreaterThan 0

        # --- one summary line, to the state file ---
        $log | Should -Match '\[summary\] model versions — applied 2'
        $log | Should -Match 'majors pending 2'
        $log | Should -Match 'still-behind 1'
        $log | Should -Match 'blind 2 of 5 providers'
        $log | Should -Match 'oai@: no probe surface'
        $log | Should -Match 'vllm-myia@: no probe surface'
        $sum = Get-E2eSummary -Root $script:A
        $null -eq $sum | Should -Be $false
        @($sum.applied).Count | Should -Be 2
        @($sum.majors_pending).Count | Should -Be 2
        @($sum.still_behind).Count | Should -Be 1
        @($sum.blind).Count | Should -Be 2

        Assert-E2eNoSentinel -Root $script:A
    }

    It 'tick 2 on the same sandbox: nothing re-applied, no daily fact re-emitted, the repin''s own alias hole asked once' {
        $cfgAfterTick1 = Get-E2eText -Root $script:A -Name 'config.json'
        $code = Invoke-E2eRun -Root $script:A
        $code | Should -Be 0
        # no edit: the file is byte-identical
        (Get-E2eText -Root $script:A -Name 'config.json') | Should -BeExactly $cfgAfterTick1
        $evts = Get-E2eEvents -Root $script:A
        # the unresolved facts were re-OBSERVED (the log says so) but not re-EMITTED
        @($evts | Where-Object { $_.kind -eq 'minor-applied' }).Count | Should -Be 2
        @($evts | Where-Object { $_.kind -eq 'major-available' }).Count | Should -Be 2
        @($evts | Where-Object { $_.kind -eq 'still-behind' }).Count | Should -Be 1
        # the new spelling the repin registered is a client-nameable id the alias
        # table does not cover: exactly one ask, and a summary per tick
        @($evts | Where-Object { $_.kind -eq 'role-alias-ask' -and $_.to -eq 'gpt-6.1-sol' }).Count | Should -Be 1
        @($evts | Where-Object { $_.kind -eq 'summary' }).Count | Should -Be 2
        $log = Get-E2eText -Root $script:A -Name 'run.log'
        $log | Should -Match 'ROLE-ALIAS DRIFT: a client naming ''gpt-6\.1-sol'''
        $sum = Get-E2eSummary -Root $script:A
        @($sum.applied).Count | Should -Be 0
        @($sum.majors_pending).Count | Should -Be 2
    }

    It 'an old id that stopped serving: the drained restart is launched through -Detach, with the production reason' {
        # -NoCodexPending: the Codex diff has NOTHING to act on, so the restart
        # can only be reached because the reload is not gated on it (M2 pin).
        $b = New-E2eSandbox -Tag 'b' -NoCodexPending
        Set-E2eWorld -Root $b -RetireGlmOld
        $code = Invoke-E2eRun -Root $b
        $code | Should -Be 0
        $log = Get-E2eText -Root $b -Name 'run.log'
        $log | Should -Match 'drain -Detach: child alive'
        $args = (Get-E2eText -Root $b -Name 'drain-args.json') | ConvertFrom-Json
        $args.ok | Should -Be $true
        $args.detach | Should -Be $true
        $args.reason | Should -Be 'model-version-watch minor repin (old id retired): glm: old id(s) retired: glm-5.3'
        $args.claudishHome | Should -Be (Join-Path $b 'home')
        $args.logPath | Should -Be (Join-Path $b 'home\drain.log')
        $sum = Get-E2eSummary -Root $b
        @($sum.applied).Count | Should -Be 1
        Assert-E2eNoSentinel -Root $b
    }

    It 'a dry run sends no completion, edits nothing, writes no event - and still prints the summary' {
        $c = New-E2eSandbox -Tag 'c'
        $cfgBefore = Get-E2eText -Root $c -Name 'config.json'
        $code = Invoke-E2eRun -Root $c -DryRun
        $code | Should -Be 0
        $log = Get-E2eText -Root $c -Name 'run.log'
        $log | Should -Match 'DRYRUN would repin glm'
        $log | Should -Match 'DRYRUN would repin gpt-sol'
        $log | Should -Match '\[summary\] model versions — applied 0'
        (Get-E2eText -Root $c -Name 'config.json') | Should -BeExactly $cfgBefore
        @(Get-E2eHttp -Root $c | Where-Object { $_.method -eq 'POST' }).Count | Should -Be 0
        (Test-Path -LiteralPath (Join-Path $c 'home\model-version-events.log')) | Should -Be $false
        (Test-Path -LiteralPath (Join-Path $c 'home\model-version-summary.json')) | Should -Be $false
    }

    It 'no OAuth file: the early exit still emits the summary and names the blind prefix with its reason' {
        $d = New-E2eSandbox -Tag 'd' -NoOAuth -NothingNewer
        $cfgBefore = Get-E2eText -Root $d -Name 'config.json'
        $code = Invoke-E2eRun -Root $d
        $code | Should -Be 0
        $log = Get-E2eText -Root $d -Name 'run.log'
        $log | Should -Match 'no OAuth file'
        $log | Should -Match '\[summary\] model versions'
        $log | Should -Match 'cx@: no OAuth file at '
        (Get-E2eText -Root $d -Name 'config.json') | Should -BeExactly $cfgBefore
        $sum = Get-E2eSummary -Root $d
        $null -eq $sum | Should -Be $false
        @($sum.blind).Count | Should -BeGreaterThan 0
    }

    It 'a REFUSED candidate is probed once, not every tick — a NEWER one is still probed (#1533)' {
        # po-2025's criterion: an acceptance probe is paid for a NEW candidate
        # id, not at every tick. The daily still-behind event only paced the
        # RECORD; before #1533 the probe itself ran unconditionally, so a
        # listed-but-not-serving id cost one completion every 6 h, forever.
        $e = New-E2eSandbox -Tag 'e'
        Set-E2eWorld -Root $e -RefuseGlmNew
        $code = Invoke-E2eRun -Root $e
        $code | Should -Be 0
        $log = Get-E2eText -Root $e -Name 'run.log'
        $http = Get-E2eHttp -Root $e
        @($http | Where-Object { $_.method -eq 'POST' -and $_.model -eq 'glm-5.4' }).Count | Should -Be 1
        $log | Should -Match 'probe REFUSED for glm-5\.4 on gc@'
        (Get-E2eText -Root $e -Name 'config.json') | Should -Match '"glm-5\.3": "gc@glm-5\.3"'
        $evts = Get-E2eEvents -Root $e
        @($evts | Where-Object { $_.kind -eq 'still-behind' -and $_.family -eq 'glm' -and $_.to -eq 'glm-5.4' }).Count | Should -Be 1
        $postsAfterTick1 = @($http | Where-Object { $_.method -eq 'POST' }).Count

        # tick 2, same world: the same candidate must NOT be paid again.
        # (The sandbox REWRITES run.log per run rather than appending, so a
        # tick-2 line is read off the whole log — tick 1 never emits SKIPPED.)
        $code = Invoke-E2eRun -Root $e
        $code | Should -Be 0
        $tick2 = Get-E2eText -Root $e -Name 'run.log'
        $tick2 | Should -Match 'probe SKIPPED for glm-5\.4 on gc@ — the same candidate was refused within 24 h'
        @((Get-E2eHttp -Root $e) | Where-Object { $_.method -eq 'POST' }).Count | Should -Be $postsAfterTick1
        # the fact is still reported (re-observed, never re-paid)
        $sum = Get-E2eSummary -Root $e
        @($sum.still_behind | Where-Object { $_ -match 'refused within 24 h, probe not re-sent' }).Count | Should -Be 1

        # tick 3, a NEWER candidate: no matching refusal, so it is probed
        $world = [ordered]@{
            models  = [ordered]@{
                'api.z.ai' = @('glm-5.5', 'glm-5.4', 'glm-5.3'); 'api.minimax.io' = @('MiniMax-M3.1-Flash')
                'chatgpt.com' = @('gpt-6-sol', 'gpt-6-astra')
            }
            serving = [ordered]@{
                'api.z.ai' = @('glm-5.5', 'glm-5.3'); 'api.minimax.io' = @('MiniMax-M3.1-Flash')
                'chatgpt.com' = @('gpt-6-sol', 'gpt-6-astra')
            }
        }
        Write-E2eText -Path (Join-Path $e 'world.json') -Text ($world | ConvertTo-Json -Depth 6)
        $code = Invoke-E2eRun -Root $e
        $code | Should -Be 0
        @((Get-E2eHttp -Root $e) | Where-Object { $_.method -eq 'POST' -and $_.model -eq 'glm-5.5' }).Count | Should -Be 1
        (Get-E2eText -Root $e -Name 'config.json') | Should -Match '"glm-5\.5": "gc@glm-5\.5"'
        Assert-E2eNoSentinel -Root $e
    }

    It 'one tick never sends more acceptance probes than -MaxProbesPerTick; the rest is DEFERRED, not dropped (#1533)' {
        $f = New-E2eSandbox -Tag 'f'
        $code = Invoke-E2eRun -Root $f -MaxProbes 1
        $code | Should -Be 0
        $log = Get-E2eText -Root $f -Name 'run.log'
        $http = Get-E2eHttp -Root $f
        # the ONE paid acceptance probe went to the provider lane (it runs
        # before the Codex lane); the old-id reload probe is outside the
        # ceiling — it only exists because that one apply succeeded
        $newProbes = @($http | Where-Object { $_.method -eq 'POST' -and ($_.model -eq 'glm-5.4' -or $_.model -eq 'gpt-6.1-sol') } | ForEach-Object { [string]$_.model })
        $newProbes.Count | Should -Be 1
        $newProbes[0] | Should -Be 'glm-5.4'
        $log | Should -Match 'probe DEFERRED for gpt-6\.1-sol on codex — the tick''s ceiling of 1 acceptance probes is spent'
        (Get-E2eText -Root $f -Name 'config.json') | Should -Match '"sol": \["cx@gpt-6-sol", "oai@gpt-6-sol"\]'
        $sum = Get-E2eSummary -Root $f
        @($sum.still_behind | Where-Object { $_ -match 'deferred: probe ceiling 1/tick' }).Count | Should -Be 1

        # tick 2: the ceiling is per tick — the deferred candidate is taken
        $code = Invoke-E2eRun -Root $f
        $code | Should -Be 0
        @((Get-E2eHttp -Root $f) | Where-Object { $_.method -eq 'POST' -and $_.model -eq 'gpt-6.1-sol' }).Count | Should -Be 1
        (Get-E2eText -Root $f -Name 'config.json') | Should -Match '"gpt-6\.1-sol": "cx@gpt-6\.1-sol"'
        Assert-E2eNoSentinel -Root $f
    }

    It 'a provider repin whose old id is retired still launches the drain when the Codex phase then fails (#1533 B1)' {
        # The five Codex failure exits used to `exit` past section 6. Here the
        # provider phase applies the minor, the old id 404s (restart-now), and
        # the Codex phase dies at its FIRST check — no OAuth file.
        $g = New-E2eSandbox -Tag 'g' -NoOAuth
        Set-E2eWorld -Root $g -RetireGlmOld
        $code = Invoke-E2eRun -Root $g
        $code | Should -Be 0
        $log = Get-E2eText -Root $g -Name 'run.log'
        $log | Should -Match 'no OAuth file at '
        $log | Should -Match 'drain -Detach: child alive'
        $args = (Get-E2eText -Root $g -Name 'drain-args.json') | ConvertFrom-Json
        $args.ok | Should -Be $true
        $args.detach | Should -Be $true
        $args.reason | Should -Be 'model-version-watch minor repin (old id retired): glm: old id(s) retired: glm-5.3'
        Assert-E2eNoSentinel -Root $g
    }

    It 'a malformed config or OAuth file leaves no trace of its content (#1533 B3)' {
        # Measured by po-2025 under 5.1: ConvertFrom-Json's message EMBEDS the
        # whole input, i.e. every provider key / the OAuth token.
        $h = New-E2eSandbox -Tag 'h'
        Write-E2eText -Path (Join-Path $h 'config.json') -Text '{"apiKeys": {"GLM_CODING_API_KEY": "SENTINEL-GLM-KEY"'
        $code = Invoke-E2eRun -Root $h
        $code | Should -Be 1
        $log = Get-E2eText -Root $h -Name 'run.log'
        $log | Should -Match 'FATAL config parse: .* \([0-9]+ bytes\) — the message is not logged'
        $log.Contains('SENTINEL-GLM-KEY') | Should -Be $false
        # the exit is BEFORE the main try: it writes its own summary
        $log | Should -Match '\[summary\] model versions'
        $sum = Get-E2eSummary -Root $h
        @($sum.blind | Where-Object { $_ -match 'config: unparseable' }).Count | Should -Be 1

        $i2 = New-E2eSandbox -Tag 'i'
        Write-E2eText -Path (Join-Path $i2 'codex-oauth.json') -Text '{"tokens": {"access_token": "SENTINEL-OAUTH-TOKEN"'
        $code = Invoke-E2eRun -Root $i2
        $code | Should -Be 1
        $log2 = Get-E2eText -Root $i2 -Name 'run.log'
        $log2 | Should -Match 'FATAL oauth parse: .* \([0-9]+ bytes\) — the message is not logged'
        $log2.Contains('SENTINEL-OAUTH-TOKEN') | Should -Be $false
        Assert-E2eNoSentinel -Root $i2
    }
}

