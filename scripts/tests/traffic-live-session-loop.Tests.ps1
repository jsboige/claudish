# Requires -Modules Pester
<#
traffic-live.ps1 Session Loop Check on a NOMINAL relay sidecar (founder
measured 25/11; the counter fix is #1194, `6de2fb0bc`, merged 2026-11-27).

Founder: the relay branch returns before logRequest, so nothing advances the
per-process request counter and EVERY relayed [ttft] line carried the same
frozen reqN. Measured on po-2024's sidecar (NOMINAL, 6 h): 2 311 [ttft] lines
under one reqN. The Session Loop Check reads a reqN repeated >= 6 as a stuck
loop, so on any image built from a commit before #1194 it rendered a FALSE loop
verdict for a perfectly healthy relay seat, and an operator chasing it would find
nothing. #1194 gives each relayed request its own number; until every seat runs
a build that carries it, the CHECK itself must name what it is looking at.

Residual scope (measured 27/11, -Hours 6): the key is ZERO [Request] lines, so
an older build whose window mixes relayed traffic with ANY local serving still
gets the loop verdict - ai-01's and po-2024's sidecars print the same five false
rows on main and with this fix. That case is documented in the script, not
pinned here.

Mechanics: same discipline as fleet-matrix.Tests.ps1 - docker is faked by a
FUNCTION in a wrapper script (Pester cannot mock across a process boundary)
and the real script runs in a child pwsh, because the script under test ends
in `exit N` on two paths and would otherwise end the test run with it.

Three shapes, one per branch of the check:
- relay, frozen counter (0 [Request] lines, one reqN repeated on the [ttft]
  lines) -> the FROZEN reading, never "review for loop"; the fixture keeps
  three DISTINCT counts so its volume is pinned: suspect group 8, [ttft] lines
  11 (a younger counter = a restart inside the window), every line 13;
- locally served loop (a [Request] corpus with the same reqN repeated) -> the
  loop verdict stays;
- fixed relay image (0 [Request] lines, distinct reqN per [ttft]) -> no
  suspects at all.

And the consumer side of #1566 (grain 1), on the FROZEN branch - the one
place this script calls [ttft] lines "relayed":
- a [ttft] line that ends ` sync` is a `stream:false` answer BUFFERED by the
  seat's own pipeline (a LOCAL serving, never a relay) -> left out of the
  relayed volume and named on a line of its own;
- a `sync` that is not the trailing flag (inside a model id) -> still relayed.
#>

BeforeAll {
    $script:TrafficLive = (Resolve-Path (Join-Path $PSScriptRoot '..\traffic-live.ps1')).Path
    $script:WrapperPath = Join-Path $TestDrive 'tl-wrapper.ps1'
    $wrapper = @'
# Generic scaffold: log lines come from TL_LOGS (@@-separated), then the real
# script runs. The stub sets LASTEXITCODE explicitly - the script gates on it.
function script:docker {
    param([Parameter(ValueFromRemainingArguments = $true)]$DockerArgs)
    $a = @($DockerArgs) -join ' '
    $global:LASTEXITCODE = 0
    if ($a -match '^logs\b') { if (-not $env:TL_LOGS) { return @() }; return @($env:TL_LOGS -split '@@') }
    return @()
}
$global:LASTEXITCODE = 0
& $env:TL_TARGET -Hours 6 -Container fake-container
exit $LASTEXITCODE
'@
    [System.IO.File]::WriteAllText($script:WrapperPath, $wrapper, (New-Object System.Text.UTF8Encoding($false)))

    # Defined in BeforeAll: Pester runs each It in a fresh script scope.
    function Invoke-TrafficLive {
        param([string[]]$Logs)
        $env:TL_TARGET = $script:TrafficLive
        $env:TL_LOGS = ($Logs -join '@@')
        $out = & pwsh -NoProfile -File $script:WrapperPath 2>&1 | Out-String
        [pscustomobject]@{ Out = $out; Code = $LASTEXITCODE }
    }

    # One line shape per branch. The script only keeps lines matching an ISO
    # timestamp prefix, so every synthetic line carries one.
    function New-Line {
        param([int]$Hour, [string]$Body)
        "2026-11-25T0{0}:00:00.000000000Z {1}" -f $Hour, $Body
    }
}

Describe 'traffic-live Session Loop Check - relay sidecar vs locally served' {
    AfterEach {
        Remove-Item Env:TL_TARGET, Env:TL_LOGS -ErrorAction SilentlyContinue
    }

    It 'names the FROZEN counter instead of a loop when the window has zero [Request] lines' {
        # Three counts that must not be confused: the suspect group (8), every
        # [ttft] line (11 = 8 frozen + 3 under a younger counter, i.e. a
        # restart inside the window), every line (13 = 11 + 2 non-[ttft] relay
        # lines). With 8 lines all of them were 8, so a mutant that took the
        # volume from either other count stayed green (#1201 review).
        $frozen = @(1..8 | ForEach-Object { New-Line -Hour ($_ - 1) -Body '[ttft] model=claude-sonnet-5-5 reqN=74 pid=1' })
        $younger = @(1..3 | ForEach-Object { New-Line -Hour ($_ - 1) -Body '[ttft] model=claude-sonnet-5-5 reqN=75 pid=1' })
        $other = @(
            (New-Line -Hour 0 -Body '[relay] forward ok upstream=hub path=/v1/messages'),
            (New-Line -Hour 1 -Body '[relay] repipe done bytes_out=1024')
        )
        $r = Invoke-TrafficLive -Logs @($frozen + $younger + $other)
        $r.Code | Should -Be 0
        $r.Out | Should -Match 'reqN=74 x8 - FROZEN request counter, NOT a loop'
        $r.Out | Should -Match 'all 11 relayed \[ttft\] lines'
        $r.Out | Should -Not -Match 'review for loop'
    }

    It 'leaves the [ttft] lines that end `sync` (#1566) out of the relayed volume and names them' {
        # 8 frozen relayed lines under reqN=74, then 2 lines flagged `sync`,
        # each under its own number (a local serving takes one). Three counts
        # that must not be confused: the suspect group (8), every [ttft] line
        # (10), the relayed ones (8). The flag is written by ttftMarkerLine in
        # the producer repo; the producer-built line is the one pinned in
        # packages/cli/__fixtures__/traffic-format/ttft-lines.txt.
        $frozen = @(1..8 | ForEach-Object { New-Line -Hour ($_ - 1) -Body '[ttft] model=claude-sonnet-5-5 reqN=74 pid=1' })
        $sync = @(
            (New-Line -Hour 0 -Body '[ttft] anthropic model=glm-5.4 reqN=75 headers=42117ms firstEvent=12ms total=42129ms sync'),
            (New-Line -Hour 1 -Body '[ttft] openai model=glm-5.4 reqN=76 headers=10ms firstEvent=12ms total=22ms sync')
        )
        $r = Invoke-TrafficLive -Logs @($frozen + $sync)
        $r.Code | Should -Be 0
        $r.Out | Should -Match 'reqN=74 x8 - FROZEN request counter, NOT a loop'
        $r.Out | Should -Match 'all 8 relayed \[ttft\] lines'
        $r.Out | Should -Not -Match 'all 10 relayed'
        $r.Out | Should -Match '2 \[ttft\] line\(s\) end `sync`'
        $r.Out | Should -Match 'not relays, left out of the 8 relayed lines'
        # Two local servings were buffered: "nothing was served locally" would
        # be a stronger claim than the corpus supports.
        $r.Out | Should -Not -Match 'nothing was served locally'
        $r.Out | Should -Not -Match 'review for loop'
    }

    It 'still counts a [ttft] line as relayed when `sync` is not its trailing flag' {
        # `sync` inside a model id is a name, not the flag: the matcher is
        # anchored on the end of the line, never on the word.
        $frozen = @(1..8 | ForEach-Object { New-Line -Hour ($_ - 1) -Body '[ttft] model=sync-1.5-27b reqN=74 pid=1' })
        $r = Invoke-TrafficLive -Logs $frozen
        $r.Code | Should -Be 0
        $r.Out | Should -Match 'all 8 relayed \[ttft\] lines'
        $r.Out | Should -Not -Match 'end `sync`'
        $r.Out | Should -Match 'nothing was served locally'
    }

    It 'keeps the loop verdict when requests were served locally (a [Request] corpus)' {
        $logs = @(1..8 | ForEach-Object { New-Line -Hour ($_ - 1) -Body '[Request] model=gpt-4o reqN=42 pid=1' })
        $r = Invoke-TrafficLive -Logs $logs
        $r.Code | Should -Be 0
        $r.Out | Should -Match 'review for loop'
        $r.Out | Should -Not -Match 'FROZEN'
    }

    It 'reports no loop pattern on a fixed relay image (distinct reqN per relayed line)' {
        $logs = @(1..8 | ForEach-Object { New-Line -Hour ($_ - 1) -Body ('[ttft] model=claude-sonnet-5-5 reqN={0} pid=1' -f $_) })
        $r = Invoke-TrafficLive -Logs $logs
        $r.Code | Should -Be 0
        $r.Out | Should -Match 'No reqN repeated'
        $r.Out | Should -Not -Match 'FROZEN'
    }
}