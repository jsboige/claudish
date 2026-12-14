<#
    Pester 5/6 suite for the split-brain / ghost-session scanner (jsboige/claudish#341, review #342).

    Run:  bun run test:scripts        (pwsh 7)
          bun run test:scripts:win51  (Windows PowerShell 5.1 — what the task runs)

    WHY THIS EXISTS
    ---------------
    The scanner is a READ-ONLY detector: it must be shown able to SEE each
    signature it claims to detect before its silence can mean anything, and it
    must never mistake an unreadable source for a clean machine (exit 2,
    INCOMPLETE). Every flag below is exercised against a fixture that carries
    exactly that signature, and every benign shape (0x800710E0 / 0x41301,
    sub-threshold spawn clusters, multi-trigger single launchers) is pinned so
    the scan does not cry wolf on a healthy host.

    Fixture mechanics (Pester 6 runs each It in a NEW script scope, measured
    here 2026-10-05 — twice): fixtures ride a GLOBAL reference bag read by the
    BeforeAll-defined mocks. Both a bare `$script:X = ...` inside an It AND a
    `$script:SharedBag.Prop = ...` write failed to reach the mocks — the It's
    script scope is isolated from the BeforeAll's, so the mock read a stale
    slot both times. Transcript roots are unique temp dirs removed in
    AfterEach — this machine's Pester 6.1 does NOT clean TestDrive between
    tests, and the previous test's files leaked into the next one's session
    count (first red run).
#>

BeforeAll {
    $script:ScanPath = Join-Path $PSScriptRoot '..\split-brain-scan.ps1'
    (Test-Path -LiteralPath $script:ScanPath) | Should -Be $true

    # Shared state bag — see header. Mocks read it at call time.
    $global:SBScanState = @{ Procs = @(); Tasks = @(); Results = @{}; Roots = @() }

    function New-ScanRoot {
        # Unique temp root per test (never TestDrive — no cross-test cleanup here)
        $dir = Join-Path $env:TEMP ("sb-scan-" + [guid]::NewGuid().ToString('N'))
        New-Item -ItemType Directory (Join-Path $dir 'projects') -Force | Out-Null
        $global:SBScanState.Roots += $dir
        return (Join-Path $dir 'projects')
    }

    function Invoke-Scan([string]$ProjectsRoot, [int]$ActiveMinutes = 30, [int]$StaleDays = 14, [string[]]$AliveRoles = @(), [string]$AsOf = '') {
        # -AsOf '' is the script's own default (the real clock), so passing it
        # always is the same call the pins without a frozen clock always made.
        $out = & $script:ScanPath -ProjectsRoot $ProjectsRoot -ActiveMinutes $ActiveMinutes -StaleDays $StaleDays -AliveRoles $AliveRoles -AsOf $AsOf 2>&1 | Out-String
        [pscustomobject]@{ Out = $out; Code = $LASTEXITCODE }
    }

    # #1639 — the same call WITH a state file: what the scheduled hook
    # (session-watch.ps1) runs. Unbounded unless a budget is given, so a pin
    # decides for itself how many runs its corpus takes.
    function Invoke-ScanState([string]$ProjectsRoot, [string]$StatePath, [long]$MaxBytesPerRun = 0, [long]$HistorySliceBytes = 0, [switch]$FullRescan, [string[]]$AliveRoles = @()) {
        $extra = @{ StatePath = $StatePath }
        if ($MaxBytesPerRun -gt 0) { $extra['MaxBytesPerRun'] = $MaxBytesPerRun }
        if ($HistorySliceBytes -gt 0) { $extra['HistorySliceBytes'] = $HistorySliceBytes }
        $out = & $script:ScanPath -ProjectsRoot $ProjectsRoot -AliveRoles $AliveRoles @extra -FullRescan:$FullRescan 2>&1 | Out-String
        [pscustomobject]@{ Out = $out; Code = $LASTEXITCODE }
    }

    # The scan's own one-line account of its reading ("  roster scan: …"),
    # and one integer field of it ("read 731 bytes" -> 731; -1 when absent).
    function Get-ScanLine([string]$text, [string]$prefix) {
        $l = @(($text -split "`r?`n") | Where-Object { $_.StartsWith($prefix) } | Select-Object -First 1)
        if ($l.Count -eq 0) { return '' }
        return $l[0]
    }
    function Get-ScanField([string]$line, [string]$name) {
        if ($line -match ('(?<![\w])' + [regex]::Escape($name) + '\s+(\d+)')) { return [long]$Matches[1] }
        return [long]-1
    }

    # The SESSION-ROSTER section without its "roster scan:" line (which
    # names the mode), the scan clock masked and the lines sorted (a
    # verdict's rank among its equals is not a fact): what an incremental
    # run and a forced full scan must print identically.
    function Get-RosterSection([string]$text) {
        $keep = @()
        $inside = $false
        foreach ($l in ($text -split "`r?`n")) {
            if ($l -match '=== SESSION-ROSTER') { $inside = $true; continue }
            if ($l -match '=== VERDICT') { break }
            if ($inside -and ($l -notmatch '^\s*roster scan:')) { $keep += (($l.TrimEnd() -replace 'roster clock .*$', 'roster clock <clock>')) }
        }
        return ((@($keep | Sort-Object)) -join "`n")
    }

    # A transcript written byte-exact: UTF-8 without BOM, LF only, every
    # line terminated, mtime $ageDays back (old: the live-session section
    # stays quiet and the roster alone drives the exit code).
    function Write-LfFile([string]$path, [string[]]$lines, [int]$ageDays = 5, [switch]$NoFinalLf) {
        $text = ($lines -join "`n")
        if (-not $NoFinalLf) { $text += "`n" }
        [System.IO.File]::WriteAllText($path, $text, (New-Object System.Text.UTF8Encoding($false)))
        [System.IO.File]::SetLastWriteTimeUtc($path, [datetime]::UtcNow.AddDays(-$ageDays))
    }

    # Append bytes to a transcript, every line terminated: the shape a live
    # session leaves between two runs.
    function Add-CronLines([string]$path, [string[]]$lines, [int]$ageDays = 4) {
        [System.IO.File]::AppendAllText($path, (($lines -join "`n") + "`n"), (New-Object System.Text.UTF8Encoding($false)))
        [System.IO.File]::SetLastWriteTimeUtc($path, [datetime]::UtcNow.AddDays(-$ageDays))
    }

    # A transcript line carrying NO cron trace and none of its markers.
    function New-PadLine([int]$n) {
        '{"type":"user","message":{"role":"user","content":"padding line ' + $n + ' with no cron trace in it, long enough to give the roster bytes to walk past"},"timestamp":"2026-12-01T10:00:' + ('{0:00}' -f ($n % 60)) + '.000Z"}'
    }

    # The two real lines of one arming, dated on the scan's own clock. The
    # result line says "recurring":true, so no one-shot retirement touches it.
    # A prose prompt with no "lane <token>" in it: its root is its first
    # three words ("sweep the pool"), which the pins below match on.
    function New-RosterLines([datetime]$ts, [string]$callId, [string]$cronId, [string]$cron = '17 */4', [string]$prompt = 'Sweep the pool myia-po-2026:claudish (cron).') {
        New-CronArmingLines ($ts.ToString("yyyy-MM-ddTHH:mm:ss") + 'Z') $callId $cronId $cron $prompt
    }

    # $lines padded, inside the text of their LAST line (a pad line), to a
    # transcript of EXACTLY $bytes bytes — the same length as another file.
    function Get-SizedLines([string[]]$lines, [long]$bytes) {
        $base = (($lines -join "`n") + "`n").Length
        $need = [int]($bytes - $base)
        if ($need -lt 0) { throw ('fixture: content is ' + $base + ' bytes, longer than the ' + $bytes + ' asked') }
        $last = $lines[$lines.Count - 1]
        $lines[$lines.Count - 1] = $last.Replace('with no cron trace', (('x' * $need) + 'with no cron trace'))
        return $lines
    }

    # The name of the state file's run lock, as the scanner derives it.
    function Get-StateLockId([string]$statePath) {
        $sha = [System.Security.Cryptography.SHA256]::Create()
        try { return (([System.BitConverter]::ToString($sha.ComputeHash([System.Text.Encoding]::UTF8.GetBytes($statePath.ToUpperInvariant())))) -replace '-', '').Substring(0, 16) } finally { $sha.Dispose() }
    }

    # An ISO instant read as the instant it names, Kind preserved (a bare
    # [datetime] cast would hand back the LOCAL reading of a "...Z" string).
    function New-Utc([string]$iso) {
        [datetime]::Parse($iso, [System.Globalization.CultureInfo]::InvariantCulture, [System.Globalization.DateTimeStyles]::RoundtripKind)
    }

    # ONE function lifted out of the scanner, its text unmodified, so a pin
    # can call it directly with an input the script never takes from a caller:
    # a seat clock that is not this host's (review of ai-01 on #1511 did this
    # by hand; the pin does it on every run).
    function Get-ScanFunction([string]$Name) {
        $tokens = $null; $errs = $null
        $ast = [System.Management.Automation.Language.Parser]::ParseFile($script:ScanPath, [ref]$tokens, [ref]$errs)
        $fn = $ast.Find({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq $Name }, $false)
        if (-not $fn) { throw ("function " + $Name + " not found in the scanner") }
        return $fn.Extent.Text
    }

    # #1664 - the text of ONE top-level assignment of the scanner ($Name
    # without its dollar), lifted the same way: a pin reads a pattern and its
    # markers where they live instead of copying them.
    function Get-ScanAssignment([string]$Name) {
        $tokens = $null; $errs = $null
        $ast = [System.Management.Automation.Language.Parser]::ParseFile($script:ScanPath, [ref]$tokens, [ref]$errs)
        $a = $ast.Find({ param($n) $n -is [System.Management.Automation.Language.AssignmentStatementAst] -and ($n.Left -is [System.Management.Automation.Language.VariableExpressionAst]) -and ($n.Left.VariablePath.UserPath -eq $Name) }, $false)
        if (-not $a) { throw ("assignment of " + $Name + " not found in the scanner") }
        return $a.Right.Extent.Text
    }

    # A seat clock at a FIXED offset — UTC+1, Paris in winter. Built from the
    # offset and not from a zone id: the pin must mean the same thing on a
    # seat, on a UTC runner, under either interpreter.
    function New-SeatClock([int]$offsetHours) {
        $off = [TimeSpan]::FromHours($offsetHours)
        [System.TimeZoneInfo]::CreateCustomTimeZone(('Seat' + $offsetHours), $off, ('Seat' + $offsetHours), ('Seat' + $offsetHours))
    }

    # A scan clock FROZEN on the seat's own clock: 14:01 local, eleven days
    # back, handed to the scan as -AsOf. Anchored on LOCAL time because a cron
    # expression names local minutes: the pins below build their expressions
    # from the same local fields, so a pin means the same on a UTC runner and
    # on a seat at any offset (a fixed UTC hour would put one of the instants
    # on the wrong side of the seat's midnight somewhere on earth). Eleven
    # days back: a scan that IGNORED -AsOf would read these groups as history,
    # older than 48h on the real clock, and the WARN they ask for would never
    # print — the 'roster clock … (-AsOf)' line is what says the clock was
    # frozen. 14:01 local is outside the 02:00-03:00 window in which the
    # fleet's clock (Paris) changes, and 14:01 - 61 min is the same local date.
    function Get-FrozenScan {
        $local = (Get-Date).Date.AddDays(-11).AddHours(14).AddMinutes(1)
        $utc = $local.ToUniversalTime()
        [pscustomobject]@{ Local = $local; Utc = $utc; Text = $utc.ToString("yyyy-MM-ddTHH:mm:ssZ") }
    }

    # One transcript line carrying exactly what the roster reads: a CronCreate
    # cron/prompt pair (compact JSON, adjacent keys — the measured transcript
    # shape, verified on the real ~/.claude/projects 2026-10-06) plus the
    # line-level timestamp that dates the arming.
    function New-CronLine([string]$tsIso, [string]$cron, [string]$prompt) {
        '{"parentUuid":null,"isSidechain":false,"toolUseInput":{"cron":"' + $cron + '","prompt":"' + $prompt + '"},"timestamp":"' + $tsIso + '"}'
    }

    # The REAL transcript lines of one arming (#1459), both measured on a live
    # transcript 2026-12-05: the assistant line — the CronCreate tool_use
    # block, its own "id" BEFORE the pair, then the line's wireToolInputs copy
    # of the same pair — and the RESULT line, where "tool_use_id" and
    # toolUseResult.id ("humanSchedule") sit together. The pair alone carries
    # NO cron id: New-CronLine (above) is the id-less shape.
    function New-CronArmingLines([string]$tsIso, [string]$callId, [string]$cronId, [string]$cron, [string]$prompt, [long]$NextFireAtMs = 0) {
        # -NextFireAtMs: the result line also carries the scheduler's next
        # fire instant. On this seat 2026-12-06, of 167 live result objects
        # 139 ended with it and 28 (the newer client) went on with
        # "maxAgeMs" — the reader must not need the brace right after the
        # number (see New-CronOneShotLines -MaxAgeMs).
        $result = '{"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"' + $callId + '","content":"Scheduled recurring job ' + $cronId + ' (Every 6 hours at :07)."}]},"timestamp":"' + $tsIso + '","toolUseResult":{"id":"' + $cronId + '","humanSchedule":"Every 6 hours at :07","recurring":true,"durable":false'
        if ($NextFireAtMs -gt 0) { $result += ',"nextFireAt":' + $NextFireAtMs.ToString([System.Globalization.CultureInfo]::InvariantCulture) }
        @(
            ('{"type":"assistant","message":{"role":"assistant","content":[{"type":"tool_use","id":"' + $callId + '","name":"CronCreate","input":{"cron":"' + $cron + '","prompt":"' + $prompt + '"}}]},"wireToolInputs":{"' + $callId + '":{"cron":"' + $cron + '","prompt":"' + $prompt + '"}},"timestamp":"' + $tsIso + '"}'),
            ($result + '}}')
        )
    }

    # The REAL transcript lines of a ONE-SHOT arming (#1507/#1511), measured
    # 2026-12-06 on two seats: the result text says "Scheduled one-shot task
    # <id> (<expression>)", humanSchedule holds the raw expression, and the
    # result object says "recurring":false and carries nextFireAt — the
    # instant the scheduler itself announced, UTC epoch ms.
    # -MaxAgeMs: one more key AFTER nextFireAt. Measured on the recurring
    # result lines of the newer client (28 of 167, same seat, same day); no
    # one-shot line of that client has been seen yet — the pin that passes it
    # guards the reader against needing the brace, it does not claim the shape.
    function New-CronOneShotLines([string]$tsIso, [string]$callId, [string]$cronId, [string]$cron, [string]$prompt, [long]$NextFireAtMs, [long]$MaxAgeMs = 0) {
        $tail = ''
        if ($MaxAgeMs -gt 0) { $tail = ',"maxAgeMs":' + $MaxAgeMs.ToString([System.Globalization.CultureInfo]::InvariantCulture) }
        @(
            ('{"type":"assistant","message":{"role":"assistant","content":[{"type":"tool_use","id":"' + $callId + '","name":"CronCreate","input":{"cron":"' + $cron + '","prompt":"' + $prompt + '"}}]},"wireToolInputs":{"' + $callId + '":{"cron":"' + $cron + '","prompt":"' + $prompt + '"}},"timestamp":"' + $tsIso + '"}'),
            ('{"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"' + $callId + '","content":"Scheduled one-shot task ' + $cronId + ' (' + $cron + ')."}]},"timestamp":"' + $tsIso + '","toolUseResult":{"id":"' + $cronId + '","humanSchedule":"' + $cron + '","recurring":false,"durable":false,"nextFireAt":' + $NextFireAtMs.ToString([System.Globalization.CultureInfo]::InvariantCulture) + $tail + '}}')
        )
    }

    # Epoch ms of an instant — what a result line's nextFireAt carries.
    function Get-EpochMs([datetime]$at) {
        ([System.DateTimeOffset]::new($at.ToUniversalTime())).ToUnixTimeMilliseconds()
    }

    # The session_cron_carry attachment (resume reinjection): the cron id sits
    # right before the pair. Same shape, same id as the arming it carries.
    function New-CronCarryLine([string]$tsIso, [string]$cronId, [string]$cron, [string]$prompt) {
        '{"type":"attachment","attachment":{"type":"session_cron_carry","tasks":[{"id":"' + $cronId + '","cron":"' + $cron + '","prompt":"' + $prompt + '"}]},"timestamp":"' + $tsIso + '"}'
    }

    # The CronDelete result — the ONLY trace a suppression leaves (a session
    # that dies takes its crons with it and writes nothing).
    function New-CronDeleteLine([string]$tsIso, [string]$callId, [string]$cronId) {
        '{"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"' + $callId + '","content":"Cancelled job ' + $cronId + '.\n\n"}]},"timestamp":"' + $tsIso + '"}'
    }

    # Fixture transcript: old mtime on purpose — the roster must read armings
    # NO transcript mtime window covers (a stale arming is by definition old),
    # and the live-session section must stay quiet so the roster drives the
    # exit code alone.
    function New-CronTranscript([string]$path, [string[]]$lines) {
        Set-Content -LiteralPath $path -Value ($lines -join "`n")
        (Get-Item -LiteralPath $path).LastWriteTime = (Get-Date).AddDays(-5)
    }

    function New-Proc([int]$procId, [int]$parentId, [string]$name, [datetime]$created, [string]$cmd = '', [switch]$noCmd) {
        # -NoCmd: a real Win32_Process row with an UNREADABLE command line
        # (access denied, non-elevated) — CommandLine is $null, not empty text.
        if ($noCmd) { $cmd = $null }
        elseif (-not $cmd) { $cmd = $name }
        [pscustomobject]@{ ProcessId = $procId; ParentProcessId = $parentId; Name = $name; CreationDate = $created; CommandLine = $cmd }
    }

    function New-Action([string]$execute, [string]$arguments, [string]$workdir = '') {
        [pscustomobject]@{ Execute = $execute; Arguments = $arguments; WorkingDirectory = $workdir }
    }

    function New-Task([string]$name, [string]$path, [string]$state, [int]$triggerCount, [object[]]$actions, [uint32]$lastResult = 0) {
        $global:SBScanState.Results[($path + $name)] = $lastResult
        [pscustomobject]@{
            TaskName = $name; TaskPath = $path; State = $state
            Triggers = @(1..[Math]::Max(1, $triggerCount) | ForEach-Object { , @{} })
            Actions  = $actions
        }
    }

    # A healthy process tree reused by several tests: explorer(900) <- Code(901)
    # <- node children spread over minutes (no burst).
    function New-HealthyTree([datetime]$base) {
        @(
            (New-Proc 900 899 'explorer.exe' $base.AddHours(-6))
            (New-Proc 901 900 'Code.exe' $base.AddHours(-3))
            (New-Proc 1101 901 'node.exe' $base.AddMinutes(-60))
            (New-Proc 1102 901 'node.exe' $base.AddMinutes(-59))
            (New-Proc 1103 901 'node.exe' $base.AddMinutes(-58))
        )
    }

    Mock Get-CimInstance {
        # The scan must walk ONE unfiltered snapshot. A -Filter reaching this
        # mock is the per-process-query regression review #342 removed.
        if ($Filter) { throw 'REGRESSION: per-process Win32_Process query — the scan must use the single snapshot' }
        $global:SBScanState.Procs
    }
    Mock Get-ScheduledTask { $global:SBScanState.Tasks }
    Mock Get-ScheduledTaskInfo {
        param($TaskName, $TaskPath)
        [pscustomobject]@{ LastTaskResult = $global:SBScanState.Results[($TaskPath + $TaskName)] }
    }
}

Describe 'split-brain-scan' {

    BeforeEach {
        $global:SBScanState.Procs = @()
        $global:SBScanState.Tasks = @()
        $global:SBScanState.Results = @{}
    }

    AfterEach {
        foreach ($root in @($global:SBScanState.Roots)) {
            if (Test-Path -LiteralPath $root) { Remove-Item -LiteralPath $root -Recurse -Force -ErrorAction SilentlyContinue }
        }
        $global:SBScanState.Roots = @()
    }

    Context 'sessions (transcripts)' {
        It 'lists a live session and exits 0 on a healthy host' {
            $root = New-ScanRoot
            New-Item -ItemType Directory (Join-Path $root 'proj-a'), (Join-Path $root 'proj-b') -Force | Out-Null
            Set-Content (Join-Path $root 'proj-a\sess-one.jsonl') 'x'
            Set-Content (Join-Path $root 'proj-b\sess-two.jsonl') 'x'
            foreach ($f in @('proj-a\sess-one.jsonl', 'proj-b\sess-two.jsonl')) {
                (Get-Item (Join-Path $root $f)).LastWriteTime = (Get-Date).AddMinutes(-5)
            }
            $global:SBScanState.Procs = New-HealthyTree (Get-Date)

            $r = Invoke-Scan $root
            $r.Out | Should -Match 'sess-one'
            $r.Out | Should -Match 'live sessions: 2\s+distinct ids: 2'
            # anti-vacuous: the process section must have SEEN its fixture
            # (3 of the tree's 5 processes are family: explorer/Code are filtered)
            $r.Out | Should -Match 'total: 3'
            $r.Out | Should -Match 'OK - none of the checked signatures'
            $r.Code | Should -Be 0
        }

        It 'flags DUPLICATE-SESSION: one id live in two transcript files, exit 1' {
            $root = New-ScanRoot
            New-Item -ItemType Directory (Join-Path $root 'proj-a'), (Join-Path $root 'proj-b') -Force | Out-Null
            Set-Content (Join-Path $root 'proj-a\same-id.jsonl') 'x'
            Set-Content (Join-Path $root 'proj-b\same-id.jsonl') 'x'
            foreach ($f in @('proj-a\same-id.jsonl', 'proj-b\same-id.jsonl')) {
                (Get-Item (Join-Path $root $f)).LastWriteTime = (Get-Date).AddMinutes(-5)
            }
            $r = Invoke-Scan $root
            $r.Out | Should -Match 'DUPLICATE-SESSION: session same-id is live in 2 transcript files: proj-a, proj-b'
            $r.Code | Should -Be 1
        }

        It 'ignores transcripts older than the window' {
            $root = New-ScanRoot
            New-Item -ItemType Directory (Join-Path $root 'proj-a') -Force | Out-Null
            Set-Content (Join-Path $root 'proj-a\stale.jsonl') 'x'
            (Get-Item (Join-Path $root 'proj-a\stale.jsonl')).LastWriteTime = (Get-Date).AddHours(-2)
            $r = Invoke-Scan $root
            $r.Out | Should -Match 'live sessions: 0\s+distinct ids: 0'
            $r.Out | Should -Not -Match 'DUPLICATE-SESSION'
            $r.Code | Should -Be 0
        }
    }

    Context 'process bursts (double-fire signature)' {
        It 'flags PROCESS-BURST on TWO identical commands under ONE parent, arguments kept in the flag' {
            $base = (Get-Date).AddMinutes(-1)
            $global:SBScanState.Procs = @(
                (New-Proc 900 899 'explorer.exe' $base.AddHours(-6) 'explorer')
                (New-Proc 901 900 'claude.exe' $base.AddSeconds(-60) 'claude.exe --resume sess-1 --print')
                (New-Proc 902 900 'claude.exe' $base.AddSeconds(-59.5) 'claude.exe --resume sess-1 --print')
            )
            $r = Invoke-Scan (New-ScanRoot)

            $r.Out | Should -Match 'PROCESS-BURST: 2 x identical claude\.exe command born within 3s under parent 900'
            # ISO 8601 UTC (review #342): machine-local drift must not survive into the flag
            $r.Out | Should -Match 'PROCESS-BURST: .*\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z'
            # arguments kept in output, as DIRECT does (review #342): the command
            # line IS the evidence a double-fire needs
            $r.Out | Should -Match ([regex]::Escape('claude.exe --resume sess-1 --print'))
            $r.Code | Should -Be 1
        }

        It 'does NOT flag a normal session start: 6 node.exe with DISTINCT commands in the window (ai-01 live shape, review #342)' {
            # Measured live 2026-10-05 21:06:27Z on ai-01: ONE Claude Code session
            # launching three MCP servers, launcher+server node.exe each — under the
            # OLD signature (same name, one root, threshold) this was a permanent
            # rc=1 alarm on a healthy machine. Distinct commands = no double-fire.
            $base = (Get-Date).AddMinutes(-1)
            $global:SBScanState.Procs = @(
                (New-Proc 900 899 'explorer.exe' $base.AddHours(-6) 'explorer')
                (New-Proc 901 900 'Code.exe' $base.AddHours(-3) 'Code.exe')
                (New-Proc 1101 901 'node.exe' $base.AddSeconds(-60.0) 'node roo-state-manager\mcp-wrapper.cjs')
                (New-Proc 1102 901 'node.exe' $base.AddSeconds(-59.9) 'node roo-state-manager\build\index.js')
                (New-Proc 1103 901 'node.exe' $base.AddSeconds(-59.8) 'npx -y @playwright/mcp')
                (New-Proc 1104 901 'node.exe' $base.AddSeconds(-59.7) 'node @playwright\mcp\cli.js')
                (New-Proc 1105 901 'node.exe' $base.AddSeconds(-59.6) 'npx -y mcp-searxng')
                (New-Proc 1106 901 'node.exe' $base.AddSeconds(-59.5) 'node mcp-searxng\dist\index.js')
            )
            $r = Invoke-Scan (New-ScanRoot)
            # anti-vacuous: all 6 family processes must have been SEEN
            $r.Out | Should -Match 'total: 6'
            $r.Out | Should -Match 'machine-wide max co-births within 3s \(all roots\): 6'
            $r.Out | Should -Not -Match 'PROCESS-BURST'
            $r.Code | Should -Be 0
        }

        It 'does NOT flag identical commands under DISTINCT parents — the VS Code window-restore shape (ai-01 live, review #342)' {
            # Measured 2026-10-05 20:40:17Z on ai-01 (host reboot 19:56Z + VS Code
            # update): ELEVEN restored windows each launched a Claude Code panel —
            # eleven claude.exe with the SAME 450-char command line (VS Code puts
            # no session id on it) under ELEVEN DISTINCT Code.exe parents. The
            # (Name, command) key flagged all of them (35 PROCESS-BURST, rc=1 at
            # both interpreters); (parent, Name, command) flags none. This is the
            # measured pair 11332/49208, born 7 ms apart.
            $t = (Get-Date).AddMinutes(-2)
            $cmd = 'claude.exe --output-format stream-json --verbose --print-logs'
            $global:SBScanState.Procs = @(
                (New-Proc 900 899 'explorer.exe' $t.AddHours(-6) 'explorer')
                (New-Proc 24844 900 'Code.exe' $t.AddHours(-3) 'Code.exe -w')
                (New-Proc 16308 900 'Code.exe' $t.AddHours(-3) 'Code.exe -w')
                (New-Proc 11332 24844 'claude.exe' $t $cmd)
                (New-Proc 49208 16308 'claude.exe' $t.AddMilliseconds(7) $cmd)
            )
            $r = Invoke-Scan (New-ScanRoot)
            $r.Out | Should -Match 'total: 2'   # anti-vacuous: both panels SEEN
            $r.Out | Should -Not -Match 'PROCESS-BURST'
            # the raw co-birth count keeps the shape VISIBLE, never flagged
            $r.Out | Should -Match 'machine-wide max co-births within 3s \(all roots\): 2'
            $r.Code | Should -Be 0
        }

        It 'flags two identical node.exe commands under ONE parent (one launcher fired the same server twice)' {
            # review #342 second pass: the demanded positive under the parent key —
            # a claude.exe launching ONE MCP server twice is the same-launcher
            # double-fire the signature exists for.
            $t = (Get-Date).AddMinutes(-2)
            $global:SBScanState.Procs = @(
                (New-Proc 900 899 'explorer.exe' $t.AddHours(-6) 'explorer')
                (New-Proc 901 900 'claude.exe' $t.AddMinutes(-5) 'claude.exe --resume x')
                (New-Proc 1101 901 'node.exe' $t 'node mcp-searxng\dist\index.js')
                (New-Proc 1102 901 'node.exe' $t.AddMilliseconds(500) 'node mcp-searxng\dist\index.js')
            )
            $r = Invoke-Scan (New-ScanRoot)
            $r.Out | Should -Match 'total: 3'   # anti-vacuous
            $r.Out | Should -Match 'PROCESS-BURST: 2 x identical node\.exe command born within 3s under parent 901'
            $r.Code | Should -Be 1
        }

        It 'does NOT group processes whose command line is UNREADABLE (two unknowns are not equal)' {
            # review #342 second pass: the flag once rendered both as
            # "(command line unavailable)" — a shared IDENTITY out of a shared
            # IGNORANCE. ai-01 carries 3 such processes (access denied,
            # non-elevated); nothing says their command lines are equal.
            $t = (Get-Date).AddMinutes(-2)
            $global:SBScanState.Procs = @(
                (New-Proc 900 899 'explorer.exe' $t.AddHours(-6) 'explorer')
                (New-Proc 1101 900 'node.exe' $t -NoCmd)
                (New-Proc 1102 900 'node.exe' $t.AddMilliseconds(200) -NoCmd)
            )
            $r = Invoke-Scan (New-ScanRoot)
            $r.Out | Should -Match 'total: 2'   # anti-vacuous: both SEEN, neither grouped
            $r.Out | Should -Not -Match 'PROCESS-BURST'
            $r.Code | Should -Be 0
        }

        It 'does NOT flag two identical commands OUTSIDE the window' {
            $t = (Get-Date).AddMinutes(-2)
            $global:SBScanState.Procs = @(
                (New-Proc 900 899 'explorer.exe' $t.AddHours(-6) 'explorer')
                (New-Proc 1101 900 'claude.exe' $t 'claude.exe -p --resume same-uuid')
                (New-Proc 1102 900 'claude.exe' $t.AddSeconds(7) 'claude.exe -p --resume same-uuid')
            )
            $r = Invoke-Scan (New-ScanRoot)
            $r.Out | Should -Match 'total: 2'   # anti-vacuous
            $r.Out | Should -Not -Match 'PROCESS-BURST'
            $r.Code | Should -Be 0
        }

        It 'flags THREE identical commands as ONE burst, not three' {
            $t = (Get-Date).AddMinutes(-2)
            $global:SBScanState.Procs = @(
                (New-Proc 900 899 'explorer.exe' $t.AddHours(-6) 'explorer')
                (New-Proc 1101 900 'claude.exe' $t 'claude.exe -p --resume triple')
                (New-Proc 1102 900 'claude.exe' $t.AddSeconds(1) 'claude.exe -p --resume triple')
                (New-Proc 1103 900 'claude.exe' $t.AddSeconds(2) 'claude.exe -p --resume triple')
            )
            $r = Invoke-Scan (New-ScanRoot)
            $r.Out | Should -Match 'total: 3'   # anti-vacuous
            $r.Out | Should -Match 'PROCESS-BURST: 3 x identical claude\.exe'
            ([regex]::Matches($r.Out, 'PROCESS-BURST')).Count | Should -Be 1
            $r.Code | Should -Be 1
        }

        It 'does NOT flag a routine VS Code load (3 children in 1s, distinct commands)' {
            $t = (Get-Date).AddSeconds(-30)
            $global:SBScanState.Procs = @(
                (New-Proc 900 899 'explorer.exe' $t.AddHours(-6) 'explorer')
                (New-Proc 901 900 'Code.exe' $t.AddHours(-3) 'Code.exe')
                (New-Proc 1101 901 'node.exe' $t 'node extension-host\main.js')
                (New-Proc 1102 901 'node.exe' $t.AddMilliseconds(200) 'node utility\search.js')
                (New-Proc 1103 901 'node.exe' $t.AddMilliseconds(400) 'node watcher.js')
            )
            $r = Invoke-Scan (New-ScanRoot)
            # anti-vacuous: the fixture must have been visible at all
            $r.Out | Should -Match 'total: 3'
            $r.Out | Should -Not -Match 'PROCESS-BURST'
            $r.Out | Should -Match 'machine-wide max co-births within 3s \(all roots\): 3'
            $r.Code | Should -Be 0
        }

        It 'names the topmost reachable ancestor when the parent is gone from the snapshot' {
            $t = (Get-Date).AddMinutes(-5)
            $global:SBScanState.Procs = @(
                (New-Proc 500 499 'node.exe' $t)   # parent 499 absent: gone or protected
            )
            $r = Invoke-Scan (New-ScanRoot)
            $r.Out | Should -Match 'total: 1'      # anti-vacuous
            $r.Out | Should -Match 'node\.exe\(500\)'
            $r.Code | Should -Be 0
        }

        It 'terminates on a parent cycle instead of looping' {
            $t = (Get-Date).AddMinutes(-5)
            $global:SBScanState.Procs = @(
                # distinct commands (and distinct parents): the pin exercises the
                # CYCLE, not the burst — two identical bare command lines under
                # one parent would (correctly) flag
                (New-Proc 1 2 'node.exe' $t 'node loop-a.js')
                (New-Proc 2 1 'node.exe' $t 'node loop-b.js')
            )
            $r = Invoke-Scan (New-ScanRoot)
            $r.Out | Should -Match 'total: 2'      # anti-vacuous
            $r.Out | Should -Match '\(cycle:'
            $r.Code | Should -Be 0
        }

        It 'uses ONE unfiltered Win32_Process snapshot (no per-process queries)' {
            # The Get-CimInstance mock throws on any -Filter call; a regression
            # to per-process parent lookups surfaces as a failed invocation.
            $global:SBScanState.Procs = New-HealthyTree (Get-Date)
            $r = Invoke-Scan (New-ScanRoot)
            $r.Out | Should -Match 'total: 3'      # anti-vacuous: snapshot really read (family-filtered)
            $r.Out | Should -Not -Match 'per-process Win32_Process query'
            $r.Code | Should -Be 0
        }
    }

    Context 'scheduled task launchers' {
        It 'flags DUPLICATE-TASK: two tasks sharing one action target' {
            $global:SBScanState.Tasks = @(
                (New-Task 'launcher-a' '\Claudish\' 'Ready' 1 @((New-Action 'wscript.exe' '"D:\ops\claude-hidden-launchers.vbs"')))
                (New-Task 'launcher-b' '\Claudish\' 'Ready' 1 @((New-Action 'wscript.exe' '"D:\ops\claude-hidden-launchers.vbs"')))
            )
            $r = Invoke-Scan (New-ScanRoot)
            $r.Out | Should -Match 'launcher-shaped actions visible: 2'   # anti-vacuous
            $r.Out | Should -Match 'DUPLICATE-TASK: 2 actions share one target'
            $r.Out | Should -Match 'launcher-a \| .*launcher-b'   # names carry their full \Claudish\ path
            $r.Code | Should -Be 1
        }

        It 'does NOT count triggers as duplicates (one task, three triggers, one action)' {
            $global:SBScanState.Tasks = @(
                (New-Task 'multi-trigger' '\Claudish\' 'Ready' 3 @((New-Action 'wscript.exe' '"D:\ops\claude-hidden-launchers.vbs"')))
            )
            $r = Invoke-Scan (New-ScanRoot)
            $r.Out | Should -Match 'launcher-shaped actions visible: 1'   # anti-vacuous
            $r.Out | Should -Not -Match 'DUPLICATE-TASK'
            $r.Code | Should -Be 0
        }

        It 'flags DIRECT-CLAUDE-TASK hidden as action #2 (every action inspected) and never echoes arguments' {
            $global:SBScanState.Tasks = @(
                (New-Task 'innocent-first' '\Claudish\' 'Ready' 1 @(
                    (New-Action 'wscript.exe' '"D:\ops\claude-hidden-launchers.vbs"'),
                    (New-Action 'C:\Users\jsboi\.local\bin\claude.exe' '-p --model opus --api-key SECRETARG')
                ))
            )
            $r = Invoke-Scan (New-ScanRoot)
            $r.Out | Should -Match 'launcher-shaped actions visible: 2'   # both actions inspected
            $r.Out | Should -Match ('DIRECT-CLAUDE-TASK: ' + [regex]::Escape('\Claudish\innocent-first') + ' launches the claude binary')
            $r.Out | Should -Match ([regex]::Escape('C:\Users\jsboi\.local\bin\claude.exe'))
            # credential-echo guard (review #342, the #192 healthcheck class):
            # the executable path identifies the repointing; arguments never print
            $r.Out | Should -Not -Match 'SECRETARG'
            $r.Code | Should -Be 1
        }

        It 'interprets 0x800710E0 (IgnoreNew refusal) and 0x41301 (still running) as benign' {
            $global:SBScanState.Tasks = @(
                (New-Task 'collector' '\Claudish\' 'Running' 1 @((New-Action 'wscript.exe' '"D:\ops\compress-captures.vbs"')) 2147946720)
                (New-Task 'longtick' '\Claudish\' 'Running' 1 @((New-Action 'wscript.exe' '"D:\ops\claude-hidden-launchers.vbs"')) 267009)
            )
            $r = Invoke-Scan (New-ScanRoot)
            $r.Out | Should -Match 'launcher-shaped actions visible: 2'   # anti-vacuous
            $r.Out | Should -Not -Match 'TASK-NONZERO-RESULT'
            $r.Code | Should -Be 0
        }

        It 'interprets the SCHED_S_* status family as benign; a never-run Ready task (0x41303) stays unflagged' {
            # review #342, measured on ai-01: 82 tasks carry 0x41303 — a freshly
            # registered task cried TASK-NONZERO-RESULT on a healthy machine
            # until its first run. Mutation proof (267011 removed from $benign):
            # only the never-ran assertion below fails — quoted in the PR thread.
            $global:SBScanState.Tasks = @(
                (New-Task 'never-ran' '\Claudish\' 'Ready' 1 @((New-Action 'wscript.exe' '"D:\ops\claude-hidden-launchers.vbs"')) 267011),
                (New-Task 'ready-tick' '\Claudish\' 'Ready' 1 @((New-Action 'wscript.exe' '"D:\ops\compress-captures.vbs"')) 267008),
                (New-Task 'disabled-tick' '\Claudish\' 'Disabled' 1 @((New-Action 'wscript.exe' '"D:\ops\compress-captures.vbs"')) 267010),
                (New-Task 'queued-tick' '\Claudish\' 'Ready' 1 @((New-Action 'wscript.exe' '"D:\ops\compress-captures.vbs"')) 267045),
                (New-Task 'terminated-tick' '\Claudish\' 'Ready' 1 @((New-Action 'wscript.exe' '"D:\ops\claude-hidden-launchers.vbs"')) 267014)
            )
            $r = Invoke-Scan (New-ScanRoot)
            $r.Out | Should -Match 'launcher-shaped actions visible: 5'   # anti-vacuous
            $r.Out | Should -Not -Match ('TASK-NONZERO-RESULT: ' + [regex]::Escape('\Claudish\never-ran'))
            $r.Out | Should -Not -Match ('TASK-NONZERO-RESULT: ' + [regex]::Escape('\Claudish\ready-tick'))
            $r.Out | Should -Not -Match ('TASK-NONZERO-RESULT: ' + [regex]::Escape('\Claudish\disabled-tick'))
            $r.Out | Should -Not -Match ('TASK-NONZERO-RESULT: ' + [regex]::Escape('\Claudish\queued-tick'))
            # 0x41306 TERMINATED deliberately stays a flag — a killed task is a signal
            $r.Out | Should -Match ('TASK-NONZERO-RESULT: ' + [regex]::Escape('\Claudish\terminated-tick') + ' State=Ready LastTaskResult=267014 \(0x00041306\)')
            $r.Code | Should -Be 1
        }

        It 'skips Disabled-state tasks entirely: a frozen non-benign result is history, not a live failure' {
            # #362 calibration, measured 15/10 fleet-wide: the machine-local
            # \WMI-Startup-Capture (State=Disabled, LastTaskResult=0xFFFD0000)
            # produced ~20 flags/day per machine and fed the 95-FLAG/24h volume
            # that blocks kill armement. The skip is STATE-scoped on purpose —
            # the same frozen code on a Ready task still flags, preserving
            # review #342's "any state" intent for tasks that can run.
            $global:SBScanState.Tasks = @(
                (New-Task 'WMI-Startup-Capture' '\' 'Disabled' 1 @((New-Action 'wscript.exe' '"D:\ops\capture.vbs"')) 4294770688),
                (New-Task 'ready-failing' '\Claudish\' 'Ready' 1 @((New-Action 'wscript.exe' '"D:\ops\claude-hidden-launchers.vbs"')) 4294770688)
            )
            $r = Invoke-Scan (New-ScanRoot)
            $r.Out | Should -Match 'launcher-shaped actions visible: 2'   # anti-vacuous
            $r.Out | Should -Not -Match ('TASK-NONZERO-RESULT: ' + [regex]::Escape('\WMI-Startup-Capture'))
            $r.Out | Should -Match ('TASK-NONZERO-RESULT: ' + [regex]::Escape('\Claudish\ready-failing') + ' State=Ready LastTaskResult=4294770688 \(0xFFFD0000\)')
            $r.Code | Should -Be 1
        }

        It 'flags a FAILING LastTaskResult even outside State=Running (ghost cron dying every tick)' {
            $global:SBScanState.Tasks = @(
                (New-Task 'zombie-tick' '\Claudish\' 'Ready' 1 @((New-Action 'wscript.exe' '"D:\ops\claude-hidden-launchers.vbs"')) 1)
            )
            $r = Invoke-Scan (New-ScanRoot)
            $r.Out | Should -Match ('TASK-NONZERO-RESULT: ' + [regex]::Escape('\Claudish\zombie-tick') + ' State=Ready LastTaskResult=1 \(0x00000001\)')
            $r.Code | Should -Be 1
        }
    }

    Context 'INCOMPLETE verdict (exit 2) — an unread source is a non-verdict' {
        It 'exit 2 when ProjectsRoot does not exist' {
            $global:SBScanState.Procs = New-HealthyTree (Get-Date)
            $r = Invoke-Scan (Join-Path (New-ScanRoot) 'no-such-root')
            $r.Out | Should -Match 'INCOMPLETE SOURCE\s+transcripts \(no ProjectsRoot'
            $r.Code | Should -Be 2
        }

        It 'exit 2 when the Win32_Process query fails' {
            Mock Get-CimInstance { throw 'rpc server unavailable' }
            $r = Invoke-Scan (New-ScanRoot)
            $r.Out | Should -Match 'Win32_Process query failed'
            $r.Out | Should -Match 'INCOMPLETE SOURCE\s+Win32_Process'
            $r.Code | Should -Be 2
        }

        It 'exit 2 when Get-ScheduledTask fails' {
            Mock Get-ScheduledTask { throw 'access denied' }
            $global:SBScanState.Procs = New-HealthyTree (Get-Date)
            $r = Invoke-Scan (New-ScanRoot)
            $r.Out | Should -Match 'Get-ScheduledTask failed'
            $r.Out | Should -Match 'INCOMPLETE SOURCE\s+Get-ScheduledTask'
            $r.Code | Should -Be 2
        }

        It 'exit 2 outranks exit 1: flags still print, but blindness is the verdict' {
            # absent root (incomplete) + a failing launcher task (flag)
            $global:SBScanState.Tasks = @(
                (New-Task 'zombie-tick' '\Claudish\' 'Ready' 1 @((New-Action 'wscript.exe' '"D:\ops\claude-hidden-launchers.vbs"')) 1)
            )
            $r = Invoke-Scan (Join-Path (New-ScanRoot) 'no-such-root')
            $r.Out | Should -Match 'TASK-NONZERO-RESULT'
            $r.Out | Should -Match 'INCOMPLETE SOURCE'
            $r.Code | Should -Be 2
        }
    }

    Context 'session roster (cron armings, #362)' {
        It 'flags DOUBLON: one prompt-root armed from two workspace dirs within 48h (exit 1)' {
            $root = New-ScanRoot
            New-Item -ItemType Directory (Join-Path $root 'ws-main'), (Join-Path $root 'ws-worktree-11703') -Force | Out-Null
            # two dirs, TWO DIFFERENT cadences for the same root — the measured
            # 2026-10-01 shape (each worktree armed its own /coordinate-adjoint)
            New-CronTranscript (Join-Path $root 'ws-main\sess-a.jsonl') @(
                (New-CronLine ((Get-Date).ToUniversalTime().AddHours(-48).ToString('o')) '17 * * * *' '/coordinate-adjoint cycle horaire du main'),
                (New-CronLine ((Get-Date).ToUniversalTime().AddHours(-2).ToString('o')) '17 * * * *' '/coordinate-adjoint cycle horaire du main')
            )
            New-CronTranscript (Join-Path $root 'ws-worktree-11703\sess-b.jsonl') @(
                (New-CronLine ((Get-Date).ToUniversalTime().AddHours(-3).ToString('o')) '33 * * * *' '/coordinate-adjoint adjoint du worktree')
            )
            $r = Invoke-Scan $root
            $r.Out | Should -Match 'WARN SESSION-ROSTER DOUBLON: prompt-root /coordinate-adjoint armed from 2 workspace dirs within 48h'
            $r.Out | Should -Match 'ws-main \(last '
            $r.Out | Should -Match 'ws-worktree-11703 \(last '
            # the flag is registered, not just printed — the verdict recaps it
            $r.Out | Should -Match 'FLAG\s+SESSION-ROSTER DOUBLON'
            $r.Code | Should -Be 1
        }

        It 'DOUBLON never echoes the prompt body — root and schedule only' {
            $root = New-ScanRoot
            New-Item -ItemType Directory (Join-Path $root 'ws-a'), (Join-Path $root 'ws-b') -Force | Out-Null
            $t = (Get-Date).ToUniversalTime().AddHours(-1).ToString('o')
            New-CronTranscript (Join-Path $root 'ws-a\s.jsonl') @((New-CronLine $t '17 * * * *' '/secret-role burn-baby-burn with live tokens'))
            New-CronTranscript (Join-Path $root 'ws-b\s.jsonl') @((New-CronLine $t '18 * * * *' '/secret-role other body'))
            $r = Invoke-Scan $root
            $r.Out | Should -Match 'WARN SESSION-ROSTER DOUBLON: prompt-root /secret-role'
            $r.Out | Should -Not -Match 'burn-baby-burn'
            $r.Out | Should -Not -Match 'other body'
        }

        It 'no DOUBLON when one dir re-arms the same root (session restarts are not a split brain)' {
            $root = New-ScanRoot
            New-Item -ItemType Directory (Join-Path $root 'ws-only') -Force | Out-Null
            New-CronTranscript (Join-Path $root 'ws-only\s.jsonl') @(
                (New-CronLine ((Get-Date).ToUniversalTime().AddDays(-3).ToString('o')) '41 */4 * * *' '/executor first arming'),
                (New-CronLine ((Get-Date).ToUniversalTime().AddHours(-1).ToString('o')) '41 */4 * * *' '/executor re-armed after restart')
            )
            $r = Invoke-Scan $root
            $r.Out | Should -Not -Match 'SESSION-ROSTER DOUBLON'
            $r.Code | Should -Be 0
        }

        It 'no DOUBLON when the sibling dir last armed outside the 48h window (history, not a live double)' {
            $root = New-ScanRoot
            New-Item -ItemType Directory (Join-Path $root 'ws-alive'), (Join-Path $root 'ws-dead-long-ago') -Force | Out-Null
            New-CronTranscript (Join-Path $root 'ws-alive\s.jsonl') @(
                (New-CronLine ((Get-Date).ToUniversalTime().AddHours(-1).ToString('o')) '17 * * * *' '/continue')
            )
            New-CronTranscript (Join-Path $root 'ws-dead-long-ago\s.jsonl') @(
                (New-CronLine ((Get-Date).ToUniversalTime().AddDays(-21).ToString('o')) '17 * * * *' '/continue')
            )
            $r = Invoke-Scan $root
            $r.Out | Should -Not -Match 'SESSION-ROSTER DOUBLON'
            $r.Code | Should -Be 0
        }

        It 'prints INFO STALE for a declared-alive root whose last arming exceeds the threshold (and never fails the scan)' {
            $root = New-ScanRoot
            New-Item -ItemType Directory (Join-Path $root 'ws-old') -Force | Out-Null
            New-CronTranscript (Join-Path $root 'ws-old\s.jsonl') @(
                # the measured secretary shape: /executor */30, last armed long ago
                (New-CronLine ((Get-Date).ToUniversalTime().AddDays(-30).ToString('o')) '*/30 * * * *' '/executor secrétaire CoursIA')
            )
            $r = Invoke-Scan $root -AliveRoles @('/executor') -StaleDays 14
            $r.Out | Should -Match 'INFO SESSION-ROSTER STALE: prompt-root /executor declared alive \(-AliveRoles\) but last arming'
            $r.Out | Should -Match '30 days ago, threshold 14 days'
            # INFO severity is pinned: a belief-vs-roster discrepancy advises,
            # it does not fail the host
            $r.Out | Should -Not -Match 'FLAG\s+SESSION-ROSTER STALE'
            $r.Code | Should -Be 0
        }

        It 'prints INFO STALE for a declared-alive root with NO arming found at all' {
            $root = New-ScanRoot
            New-Item -ItemType Directory (Join-Path $root 'ws-x') -Force | Out-Null
            New-CronTranscript (Join-Path $root 'ws-x\s.jsonl') @(
                (New-CronLine ((Get-Date).ToUniversalTime().AddHours(-1).ToString('o')) '17 * * * *' '/continue')
            )
            $r = Invoke-Scan $root -AliveRoles @('/executor')
            $r.Out | Should -Match 'INFO SESSION-ROSTER STALE: prompt-root /executor declared alive \(-AliveRoles\) but no CronCreate arming found'
            $r.Code | Should -Be 0
        }

        It 'no STALE at all without -AliveRoles (the class is opt-in)' {
            $root = New-ScanRoot
            New-Item -ItemType Directory (Join-Path $root 'ws-x') -Force | Out-Null
            New-CronTranscript (Join-Path $root 'ws-x\s.jsonl') @(
                (New-CronLine ((Get-Date).ToUniversalTime().AddDays(-30).ToString('o')) '*/30 * * * *' '/executor secrétaire')
            )
            $r = Invoke-Scan $root
            $r.Out | Should -Not -Match 'SESSION-ROSTER STALE'
            $r.Code | Should -Be 0
        }

        It 'no STALE when the declared-alive root is armed fresh (inside the threshold)' {
            $root = New-ScanRoot
            New-Item -ItemType Directory (Join-Path $root 'ws-x') -Force | Out-Null
            New-CronTranscript (Join-Path $root 'ws-x\s.jsonl') @(
                (New-CronLine ((Get-Date).ToUniversalTime().AddHours(-2).ToString('o')) '*/30 * * * *' '/executor secrétaire')
            )
            $r = Invoke-Scan $root -AliveRoles @('/executor')
            $r.Out | Should -Match 'roster: 1 distinct armings'   # anti-vacuous: the fixture was seen
            $r.Out | Should -Not -Match 'SESSION-ROSTER STALE'
            $r.Code | Should -Be 0
        }

        It 'prints the roster summary and a per-root table (anti-vacuous)' {
            $root = New-ScanRoot
            New-Item -ItemType Directory (Join-Path $root 'ws-a'), (Join-Path $root 'ws-b') -Force | Out-Null
            New-CronTranscript (Join-Path $root 'ws-a\s1.jsonl') @(
                (New-CronLine ((Get-Date).ToUniversalTime().AddHours(-1).ToString('o')) '7 * * * *' '/continue')
            )
            New-CronTranscript (Join-Path $root 'ws-b\s2.jsonl') @(
                (New-CronLine ((Get-Date).ToUniversalTime().AddHours(-2).ToString('o')) '17 * * * *' '/coordinate-adjoint adjoint')
            )
            $r = Invoke-Scan $root
            $r.Out | Should -Match 'roster: 2 distinct armings \| 2 workspace dirs \| 2 prompt roots \(stale threshold 14 days, alive roles declared: 0\)'
            $r.Out | Should -Match '/continue'
            $r.Out | Should -Match '/coordinate-adjoint'
            # no third root invented, no DOUBLON across DIFFERENT roots
            $r.Out | Should -Not -Match 'SESSION-ROSTER DOUBLON'
            $r.Code | Should -Be 0
        }

        # #1459 measured shape 1 (po-2025, 2026-12-05): "Cycle CONTINUE lane
        # myia-po-2025:CoursIA ..." and "Cycle ADJOINT lane myia-po-2025:
        # CoursIA-2 ..." are two DISTINCT lanes sharing the leading word. The
        # old first-token root made them collide at every scan (8 false
        # DOUBLON lines in session-watch.log between 05:04Z and 07:38Z).
        It 'no DOUBLON for two distinct lanes whose prompts share the leading word (#1459)' {
            $root = New-ScanRoot
            New-Item -ItemType Directory (Join-Path $root 'ws-coursia'), (Join-Path $root 'ws-coursia-2') -Force | Out-Null
            New-CronTranscript (Join-Path $root 'ws-coursia\s-3b.jsonl') (New-CronArmingLines ((Get-Date).ToUniversalTime().AddHours(-2).ToString('o')) 'call_00_aaa111' '6238a311' '11,41 * * * *' 'Cycle CONTINUE lane myia-po-2025:CoursIA surveille le hub')
            New-CronTranscript (Join-Path $root 'ws-coursia-2\s-41.jsonl') (New-CronArmingLines ((Get-Date).ToUniversalTime().AddHours(-1).ToString('o')) 'call_00_bbb222' 'e97c6ea1' '43 */2 * * *' 'Cycle ADJOINT lane myia-po-2025:CoursIA-2 relance les grains')
            $r = Invoke-Scan $root
            # anti-vacuous: both armings were read, and they made TWO roots
            $r.Out | Should -Match 'roster: 2 distinct armings \| 2 workspace dirs \| 2 prompt roots'
            $r.Out | Should -Not -Match 'SESSION-ROSTER DOUBLON'
            $r.Out | Should -Not -Match 'SESSION-ROSTER INTRA-DIR'
            # each root names ITS lane, lowercased — the token is the identity
            $r.Out | Should -Match 'lane myia-po-2025:coursia-2'
            $r.Out | Should -Match 'lane myia-po-2025:coursia\s'
            # the body is never echoed: at most three words of prose
            $r.Out | Should -Not -Match 'surveille le hub'
            $r.Out | Should -Not -Match 'relance les grains'
            $r.Code | Should -Be 0
        }

        It 'DOUBLON still fires when the SAME lane is armed from two dirs (the true positive is kept)' {
            $root = New-ScanRoot
            New-Item -ItemType Directory (Join-Path $root 'ws-lane'), (Join-Path $root 'ws-lane-wt') -Force | Out-Null
            New-CronTranscript (Join-Path $root 'ws-lane\s1.jsonl') (New-CronArmingLines ((Get-Date).ToUniversalTime().AddHours(-2).ToString('o')) 'call_00_ccc333' 'aaaaaaaa' '7 */6 * * *' 'Cycle worker claudish (lane myia-po-2023:claudish) premier')
            New-CronTranscript (Join-Path $root 'ws-lane-wt\s2.jsonl') (New-CronArmingLines ((Get-Date).ToUniversalTime().AddHours(-1).ToString('o')) 'call_00_ddd444' 'bbbbbbbb' '7 */6 * * *' 'Cycle adjoint lane myia-po-2023:claudish autre formulation')
            $r = Invoke-Scan $root
            $r.Out | Should -Match 'WARN SESSION-ROSTER DOUBLON: prompt-root lane myia-po-2023:claudish armed from 2 workspace dirs within 48h'
            $r.Out | Should -Match 'FLAG\s+SESSION-ROSTER DOUBLON'
            $r.Code | Should -Be 1
        }

        It 'a prose prompt roots on its first three words, lowercased (and separates on the third)' {
            $root = New-ScanRoot
            New-Item -ItemType Directory (Join-Path $root 'ws-p1'), (Join-Path $root 'ws-p2') -Force | Out-Null
            New-CronTranscript (Join-Path $root 'ws-p1\s1.jsonl') (New-CronArmingLines ((Get-Date).ToUniversalTime().AddHours(-2).ToString('o')) 'call_00_kkk111' '555555ee' '5 * * * *' 'Vigie EMBEDDINGS relance du service')
            New-CronTranscript (Join-Path $root 'ws-p2\s2.jsonl') (New-CronArmingLines ((Get-Date).ToUniversalTime().AddHours(-1).ToString('o')) 'call_00_lll222' '666666ff' '5 * * * *' 'vigie embeddings relance apres panne')
            $r = Invoke-Scan $root
            $r.Out | Should -Match 'WARN SESSION-ROSTER DOUBLON: prompt-root vigie embeddings relance armed from 2 workspace dirs'
            # only the root is printed, never the words behind it
            $r.Out | Should -Not -Match 'du service'
            $r.Out | Should -Not -Match 'apres panne'
        }

        It 'a differing third word is enough to keep two prose loops apart' {
            $root = New-ScanRoot
            New-Item -ItemType Directory (Join-Path $root 'ws-p1'), (Join-Path $root 'ws-p2') -Force | Out-Null
            New-CronTranscript (Join-Path $root 'ws-p1\s1.jsonl') (New-CronLine ((Get-Date).ToUniversalTime().AddHours(-2).ToString('o')) '5 * * * *' 'Vigie embeddings relance')
            New-CronTranscript (Join-Path $root 'ws-p2\s2.jsonl') (New-CronLine ((Get-Date).ToUniversalTime().AddHours(-1).ToString('o')) '5 * * * *' 'Vigie embeddings controle')
            $r = Invoke-Scan $root
            $r.Out | Should -Match 'roster: 2 distinct armings \| 2 workspace dirs \| 2 prompt roots'
            $r.Out | Should -Not -Match 'SESSION-ROSTER DOUBLON'
            $r.Code | Should -Be 0
        }

        # #1459 measured shape 2: CoursIA, 2026-12-05 — 6238a311 armed
        # 04:04:18Z in one session, d2dc094e armed 04:17:10Z in another, same
        # dir, same prompt, same expression. The lane fired twice per period
        # for 3h56 and the dir-counting DOUBLON never saw it.
        It 'flags INTRA-DIR: two distinct cron ids for one prompt-root inside ONE dir within 48h (exit 1)' {
            $root = New-ScanRoot
            New-Item -ItemType Directory (Join-Path $root 'ws-coursia') -Force | Out-Null
            $p = 'Cycle CONTINUE lane myia-po-2025:CoursIA surveille le hub'
            New-CronTranscript (Join-Path $root 'ws-coursia\s-3b.jsonl') (New-CronArmingLines ((Get-Date).ToUniversalTime().AddHours(-4).ToString('o')) 'call_00_eee555' '6238a311' '11,41 * * * *' $p)
            New-CronTranscript (Join-Path $root 'ws-coursia\s-41.jsonl') (New-CronArmingLines ((Get-Date).ToUniversalTime().AddHours(-2).ToString('o')) 'call_00_fff666' 'd2dc094e' '11,41 * * * *' $p)
            $r = Invoke-Scan $root
            $r.Out | Should -Match 'WARN SESSION-ROSTER INTRA-DIR: prompt-root lane myia-po-2025:coursia armed as 2 distinct cron ids in ONE workspace dir within 48h: ws-coursia:'
            $r.Out | Should -Match '6238a311 \(11,41 \* \* \* \*, last '
            $r.Out | Should -Match 'd2dc094e \(11,41 \* \* \* \*, last '
            # registered as a flag, not merely printed — the verdict recaps it
            $r.Out | Should -Match 'FLAG\s+SESSION-ROSTER INTRA-DIR'
            # one dir is never a DOUBLON: the two classes do not overlap
            $r.Out | Should -Not -Match 'SESSION-ROSTER DOUBLON'
            $r.Code | Should -Be 1
        }

        # #1507 — ai-01, 2026-12-06: five DATED one-shots of ONE lane
        # ("27 13 3 12 *", "17 17 3 12 *", …), all fired, all armed from one
        # session, printed as INTRA-DIR WARN + exit 1; lane-cron-roster read
        # them all `fired`, `armed` held none, and the CronList the WARN cost
        # could only answer "nothing armed". Each wake-up gets its own cron
        # id — the loop is not armed twice.
        # Rewritten on #1511 with the frozen clock and the seat's LOCAL
        # fields (Get-FrozenScan). As first written these two derived their
        # expressions from UTC fields on the real clock; measured 2026-12-06
        # by calling Test-FiredOneShot with fixed seat clocks (UTC-8 … UTC+12):
        # on those inputs the function reads right up to UTC+3 and wrong from
        # UTC+4 — a fired one-shot no longer retired (its candidate lands
        # before the arming and names next year), and at UTC+6 the due one
        # retired. On the local-field inputs below it reads right on all 9.
        It 'no INTRA-DIR for a lane''s dated one-shots already fired (#1507)' {
            $root = New-ScanRoot
            New-Item -ItemType Directory (Join-Path $root 'ws-oneshot') -Force | Out-Null
            $p = 'Cycle CONTINUE lane myia-ai-01:roo-extensions veille'
            $frozen = Get-FrozenScan
            $fire1 = $frozen.Local.AddHours(-20)
            $fire2 = $fire1.AddHours(6)
            $e1 = '{0} {1} {2} {3} *' -f $fire1.Minute, $fire1.Hour, $fire1.Day, $fire1.Month
            $e2 = '{0} {1} {2} {3} *' -f $fire2.Minute, $fire2.Hour, $fire2.Day, $fire2.Month
            # the carry shape: no instant on the trace, the expression alone
            # decides — this pin is the EXPRESSION path's "fired" boundary
            New-CronTranscript (Join-Path $root 'ws-oneshot\s1.jsonl') @(
                (New-CronCarryLine ($frozen.Utc.AddHours(-23).ToString('o')) 'a1b2c3d4' $e1 $p)
                (New-CronCarryLine ($frozen.Utc.AddHours(-17).ToString('o')) 'e5f6a7b8' $e2 $p)
            )
            $r = Invoke-Scan $root -AsOf $frozen.Text
            $r.Out | Should -Match ('roster clock ' + [regex]::Escape($frozen.Text) + ' \(-AsOf\)')
            $r.Out | Should -Match 'roster: 2 distinct armings \| 1 workspace dirs'   # anti-vacuous: both read
            $r.Out | Should -Not -Match 'SESSION-ROSTER INTRA-DIR'
            $r.Code | Should -Be 0
        }

        # #1507 boundary — a one-shot whose fire time is still AHEAD is an
        # armed wake-up, not history: it keeps counting toward INTRA-DIR.
        # Frozen clock and local fields too (#1511); the expression path's
        # "due" boundary.
        It 'a dated one-shot still DUE at scan time keeps counting (#1507 boundary)' {
            $root = New-ScanRoot
            New-Item -ItemType Directory (Join-Path $root 'ws-due') -Force | Out-Null
            $p = 'Cycle CONTINUE lane myia-ai-01:roo-extensions relance'
            $frozen = Get-FrozenScan
            $fire = $frozen.Local.AddHours(6)
            $e1 = '{0} {1} {2} {3} *' -f $fire.Minute, $fire.Hour, $fire.Day, $fire.Month
            New-CronTranscript (Join-Path $root 'ws-due\s1.jsonl') @(
                (New-CronCarryLine ($frozen.Utc.AddHours(-3).ToString('o')) 'c0ffee01' $e1 $p)
                (New-CronCarryLine ($frozen.Utc.AddHours(-2).ToString('o')) 'c0ffee02' '7 */6 * * *' $p)
            )
            $r = Invoke-Scan $root -AsOf $frozen.Text
            $r.Out | Should -Match ('roster clock ' + [regex]::Escape($frozen.Text) + ' \(-AsOf\)')
            $r.Out | Should -Match 'roster: 2 distinct armings \| 1 workspace dirs'
            # the WARN names BOTH ids: the one-shot still due and the loop
            $r.Out | Should -Match 'WARN SESSION-ROSTER INTRA-DIR: prompt-root lane myia-ai-01:roo-extensions armed as 2 distinct cron ids'
            $r.Out | Should -Match 'c0ffee01 \('
            $r.Out | Should -Match 'c0ffee02 \('
            $r.Code | Should -Be 1
        }

        # A wildcard month/day is a RECURRING loop ("0 0 * * *" = every day at
        # midnight), never a dated one-shot: two ids for it stay the #1459
        # shape. The clock is FROZEN (-AsOf, 02:10Z) over armings at 22:10Z
        # the day before and 00:10Z (review of ai-01 on #1511). There a mutant
        # that reads a wildcard as "today" (the scan's local date at midnight)
        # judges the first arming fired and drops its id — from UTC-2, where it
        # drops both, to UTC+14 — so the WARN goes and this pin goes red on it
        # on every seat east of UTC-2 whatever the hour of the run (derived
        # from the offsets of the two armings to local midnight; measured on
        # UTC+1, see the mutant table of the PR). West of UTC-2 this pin alone
        # lets it live: the direct-call pin below passes a UTC+1 seat clock
        # and kills it everywhere. On the real clock — the armings were now-4h
        # and now-2h when the pin was first written — the mutant died only
        # between 00:00Z and 04:00Z and survived the rest of the day.
        It 'no one-shot exemption for a wildcard month/day (a daily loop stays INTRA-DIR)' {
            $root = New-ScanRoot
            New-Item -ItemType Directory (Join-Path $root 'ws-daily') -Force | Out-Null
            $p = 'Cycle CONTINUE lane myia-po-2025:coursia quotidien'
            New-CronTranscript (Join-Path $root 'ws-daily\s1.jsonl') @(
                (New-CronArmingLines '2026-12-05T22:10:00.0000000Z' 'call_00_day111' 'd00dfeed' '0 0 * * *' $p)
                (New-CronArmingLines '2026-12-06T00:10:00.0000000Z' 'call_00_day222' 'beefcafe' '0 0 * * *' $p)
            )
            $r = Invoke-Scan $root -AsOf '2026-12-06T02:10:00Z'
            # anti-vacuous: the clock this pin froze is the one the roster used
            $r.Out | Should -Match 'roster clock 2026-12-06T02:10:00Z \(-AsOf\)'
            $r.Out | Should -Match 'WARN SESSION-ROSTER INTRA-DIR: prompt-root lane myia-po-2025:coursia armed as 2 distinct cron ids'
            $r.Code | Should -Be 1
        }

        # #1518 — THE 5th FIELD. "m h d mo 1" is a MONDAY recurrence, not a
        # dated one-shot: its four literal fields are in the past, so the
        # pre-#1518 check read it as FIRED and retired BOTH ids — a live
        # weekly loop vanished from the census, and the coordinator's CronList
        # then answered "nothing armed". The expression path no longer
        # adjudicates such a cron, and the candidate says so by name instead of
        # being silently read as a dated one-shot.
        It 'a day-of-week cron is NOT read as a dated one-shot: it keeps counting and is reported NOT CLASSIFIED (#1518)' {
            $root = New-ScanRoot
            New-Item -ItemType Directory (Join-Path $root 'ws-dow') -Force | Out-Null
            $p = 'Cycle CONTINUE lane myia-ai-01:roo-extensions hebdo'
            $frozen = Get-FrozenScan
            $fire1 = $frozen.Local.AddHours(-20)
            $fire2 = $fire1.AddHours(6)
            $e1 = '{0} {1} {2} {3} 1' -f $fire1.Minute, $fire1.Hour, $fire1.Day, $fire1.Month
            $e2 = '{0} {1} {2} {3} 1' -f $fire2.Minute, $fire2.Hour, $fire2.Day, $fire2.Month
            # the carry shape: no scheduler instant, the expression alone would decide
            New-CronTranscript (Join-Path $root 'ws-dow\s1.jsonl') @(
                (New-CronCarryLine ($frozen.Utc.AddHours(-23).ToString('o')) 'a1b2c3d4' $e1 $p)
                (New-CronCarryLine ($frozen.Utc.AddHours(-17).ToString('o')) 'e5f6a7b8' $e2 $p)
            )
            $r = Invoke-Scan $root -AsOf $frozen.Text
            $r.Out | Should -Match ('roster clock ' + [regex]::Escape($frozen.Text) + ' \(-AsOf\)')
            $r.Out | Should -Match 'roster: 2 distinct armings \| 1 workspace dirs'   # anti-vacuous: both read
            $r.Out | Should -Match 'WARN SESSION-ROSTER INTRA-DIR: prompt-root lane myia-ai-01:roo-extensions armed as 2 distinct cron ids'
            $r.Out | Should -Match 'NOT CLASSIFIED: day-of-week field "1" is not "\*"'
            $r.Code | Should -Be 1
        }

        # #1511 (review of ai-01 on #1507) — THE CLOCK OF AN EXPRESSION. A cron
        # names LOCAL wall-clock minutes; the first cut built the fire time in
        # UTC, so on a UTC+1 seat a one-shot fired 30 minutes earlier was
        # still "due" for an hour and this scan kept contradicting the roster
        # #1507 exists to agree with. The pins below freeze the scan clock
        # (Get-FrozenScan) and derive every expression from the seat's own
        # local fields, the way a lane really arms one — the first cut's pins
        # derived them from UTC fields, which is why its suite could not see
        # the hour. "distinct armings" counts roster rows, keyed on
        # dir | expression | prompt fingerprint: two ids on one expression are
        # ONE row, so the count an anti-vacuous line asks for is not the
        # number of ids.
        It 'a one-shot fired 30 minutes ago on the SEAT clock leaves INTRA-DIR when the trace carries no instant (#1511)' {
            $root = New-ScanRoot
            New-Item -ItemType Directory (Join-Path $root 'ws-clock') -Force | Out-Null
            $p = 'Cycle CONTINUE lane myia-ai-01:roo-extensions horloge'
            $frozen = Get-FrozenScan
            $asOf = $frozen.Utc
            $fireLocal = $frozen.Local.AddMinutes(-30)
            $e1 = '{0} {1} {2} {3} *' -f $fireLocal.Minute, $fireLocal.Hour, $fireLocal.Day, $fireLocal.Month
            # the session_cron_carry shape: a cron id and a pair, no result
            # line, so no fire instant — the expression alone decides
            New-CronTranscript (Join-Path $root 'ws-clock\s1.jsonl') @(
                (New-CronCarryLine ($asOf.AddMinutes(-61).ToString('o')) 'aaaa1111' $e1 $p)
                (New-CronCarryLine ($asOf.AddHours(-5).ToString('o')) 'bbbb2222' '23 */2 * * *' $p)
                (New-CronCarryLine ($asOf.AddHours(-3).ToString('o')) 'cccc3333' '23 */2 * * *' $p)
            )
            $r = Invoke-Scan $root -AsOf $frozen.Text
            # anti-vacuous: the frozen clock is the one the roster used, and
            # all three armings were read (one row per expression)
            $r.Out | Should -Match ('roster clock ' + [regex]::Escape($frozen.Text) + ' \(-AsOf\)')
            $r.Out | Should -Match 'roster: 2 distinct armings \| 1 workspace dirs'
            # the WARN names the two ids of the REAL recurring loop, and only them
            $r.Out | Should -Match 'WARN SESSION-ROSTER INTRA-DIR: prompt-root lane myia-ai-01:roo-extensions armed as 2 distinct cron ids in ONE workspace dir within 48h: ws-clock:'
            $r.Out | Should -Match 'WARN SESSION-ROSTER INTRA-DIR:[^\r\n]*bbbb2222 \(23 \*/2 \* \* \*, last '
            $r.Out | Should -Match 'WARN SESSION-ROSTER INTRA-DIR:[^\r\n]*cccc3333 \(23 \*/2 \* \* \*, last '
            $r.Out | Should -Not -Match 'WARN SESSION-ROSTER INTRA-DIR:[^\r\n]*aaaa1111'
            $r.Code | Should -Be 1
        }

        # The scheduler's own instant outranks the expression. The two are
        # made to disagree on purpose — the real one-shot shape, its result
        # line saying "recurring":false and carrying a nextFireAt 30 minutes
        # before the scan, while the expression names 04:01 local three days
        # later, ahead of the scan on the seat's own clock whatever its offset.
        # The result object carries one key after nextFireAt (maxAgeMs): the
        # reader must not need the closing brace right after the number.
        It 'the scheduler''s own nextFireAt retires a one-shot the expression still calls due (#1511)' {
            $root = New-ScanRoot
            New-Item -ItemType Directory (Join-Path $root 'ws-fire') -Force | Out-Null
            $p = 'Cycle CONTINUE lane myia-ai-01:roo-extensions instant'
            $frozen = Get-FrozenScan
            $asOf = $frozen.Utc
            $aheadLocal = $frozen.Local.AddDays(3).AddHours(-10)
            $e1 = '{0} {1} {2} {3} *' -f $aheadLocal.Minute, $aheadLocal.Hour, $aheadLocal.Day, $aheadLocal.Month
            New-CronTranscript (Join-Path $root 'ws-fire\s1.jsonl') @(
                (New-CronOneShotLines ($asOf.AddMinutes(-61).ToString('o')) 'call_00_fire11' 'dddd4444' $e1 $p (Get-EpochMs $asOf.AddMinutes(-30)) 2592000000)
                (New-CronArmingLines ($asOf.AddHours(-5).ToString('o')) 'call_00_rec555' 'eeee5555' '23 */2 * * *' $p)
                (New-CronArmingLines ($asOf.AddHours(-3).ToString('o')) 'call_00_rec666' 'ffff6666' '23 */2 * * *' $p)
            )
            $r = Invoke-Scan $root -AsOf $frozen.Text
            # anti-vacuous: frozen clock; the one-shot was read — two roster
            # rows means two expressions, its own and the recurring pair's —
            # so it is absent from the WARN because it was RETIRED, not
            # because it went unread
            $r.Out | Should -Match ('roster clock ' + [regex]::Escape($frozen.Text) + ' \(-AsOf\)')
            $r.Out | Should -Match 'roster: 2 distinct armings \| 1 workspace dirs'
            $r.Out | Should -Match 'WARN SESSION-ROSTER INTRA-DIR: prompt-root lane myia-ai-01:roo-extensions armed as 2 distinct cron ids in ONE workspace dir within 48h: ws-fire:'
            $r.Out | Should -Match 'WARN SESSION-ROSTER INTRA-DIR:[^\r\n]*eeee5555 \(23 \*/2 \* \* \*, last '
            $r.Out | Should -Match 'WARN SESSION-ROSTER INTRA-DIR:[^\r\n]*ffff6666 \(23 \*/2 \* \* \*, last '
            $r.Out | Should -Not -Match 'WARN SESSION-ROSTER INTRA-DIR:[^\r\n]*dddd4444'
            $r.Code | Should -Be 1
        }

        # A RECURRING job's nextFireAt passes all the time without the job
        # being over (a sleeping session, a late tick): the instant retires a
        # one-shot only — "recurring":false on the same result line.
        It 'a RECURRING job is never retired by a nextFireAt in the past (#1511)' {
            $root = New-ScanRoot
            New-Item -ItemType Directory (Join-Path $root 'ws-late') -Force | Out-Null
            $p = 'Cycle CONTINUE lane myia-ai-01:roo-extensions tardif'
            $frozen = Get-FrozenScan
            $asOf = $frozen.Utc
            New-CronTranscript (Join-Path $root 'ws-late\s1.jsonl') @(
                (New-CronArmingLines ($asOf.AddHours(-5).ToString('o')) 'call_00_late777' '121212aa' '23 */2 * * *' $p (Get-EpochMs $asOf.AddMinutes(-30)))
                (New-CronArmingLines ($asOf.AddHours(-3).ToString('o')) 'call_00_late888' '343434bb' '23 */2 * * *' $p (Get-EpochMs $asOf.AddMinutes(-20)))
            )
            $r = Invoke-Scan $root -AsOf $frozen.Text
            # anti-vacuous: frozen clock; two ids, one expression = ONE roster row
            $r.Out | Should -Match ('roster clock ' + [regex]::Escape($frozen.Text) + ' \(-AsOf\)')
            $r.Out | Should -Match 'roster: 1 distinct armings \| 1 workspace dirs'
            $r.Out | Should -Match 'WARN SESSION-ROSTER INTRA-DIR: prompt-root lane myia-ai-01:roo-extensions armed as 2 distinct cron ids in ONE workspace dir within 48h: ws-late:'
            $r.Out | Should -Match 'WARN SESSION-ROSTER INTRA-DIR:[^\r\n]*121212aa \(23 \*/2 \* \* \*, last '
            $r.Out | Should -Match 'WARN SESSION-ROSTER INTRA-DIR:[^\r\n]*343434bb \(23 \*/2 \* \* \*, last '
            $r.Code | Should -Be 1
        }

        # The real one-shot shape binds its cron id: the id is read on the
        # result line, where "toolUseResult":{"id":…,"humanSchedule" sit in
        # that order, and carried back to the arming through the tool_use id.
        # While its fire is still ahead the one-shot is an armed wake-up and
        # counts like any other id — the pin above cannot tell "retired by the
        # instant" from "never bound", this one can.
        It 'a one-shot in the REAL result shape binds its cron id and counts while its fire is still ahead (#1511)' {
            $root = New-ScanRoot
            New-Item -ItemType Directory (Join-Path $root 'ws-bound') -Force | Out-Null
            $p = 'Cycle CONTINUE lane myia-ai-01:roo-extensions lie'
            $frozen = Get-FrozenScan
            $asOf = $frozen.Utc
            $dueLocal = $frozen.Local.AddMinutes(30)
            $e1 = '{0} {1} {2} {3} *' -f $dueLocal.Minute, $dueLocal.Hour, $dueLocal.Day, $dueLocal.Month
            New-CronTranscript (Join-Path $root 'ws-bound\s1.jsonl') @(
                (New-CronOneShotLines ($asOf.AddMinutes(-61).ToString('o')) 'call_00_due333' '565656cc' $e1 $p (Get-EpochMs $asOf.AddMinutes(30)))
                (New-CronArmingLines ($asOf.AddHours(-3).ToString('o')) 'call_00_rec444' '787878dd' '23 */2 * * *' $p)
            )
            $r = Invoke-Scan $root -AsOf $frozen.Text
            $r.Out | Should -Match ('roster clock ' + [regex]::Escape($frozen.Text) + ' \(-AsOf\)')
            $r.Out | Should -Match 'WARN SESSION-ROSTER INTRA-DIR: prompt-root lane myia-ai-01:roo-extensions armed as 2 distinct cron ids in ONE workspace dir within 48h: ws-bound:'
            $r.Out | Should -Match ('WARN SESSION-ROSTER INTRA-DIR:[^\r\n]*565656cc \(' + [regex]::Escape($e1) + ', last ')
            $r.Out | Should -Match 'WARN SESSION-ROSTER INTRA-DIR:[^\r\n]*787878dd \(23 \*/2 \* \* \*, last '
            $r.Code | Should -Be 1
        }

        # The frozen clock is an INPUT: a value the scan cannot read is an
        # error, never a quiet "now" — the roster answers on the real clock
        # and the scan says which (exit 2, the non-verdict code).
        It 'an unreadable -AsOf is an input error: INCOMPLETE, exit 2 — never a silent "now"' {
            $root = New-ScanRoot
            New-Item -ItemType Directory (Join-Path $root 'ws-asof') -Force | Out-Null
            New-CronTranscript (Join-Path $root 'ws-asof\s1.jsonl') @(
                (New-CronArmingLines ((Get-Date).ToUniversalTime().AddHours(-3).ToString('o')) 'call_00_asof11' '0a0f0011' '7 */6 * * *' 'Cycle worker claudish (lane myia-po-2023:claudish) asof')
            )
            $r = Invoke-Scan $root -AsOf 'not-a-date'
            $r.Out | Should -Match 'INCOMPLETE SOURCE  -AsOf unreadable \(the session roster answered on the real clock\)'
            $r.Out | Should -Match 'roster: 1 distinct armings \| 1 workspace dirs'   # the roster still answered …
            $r.Out | Should -Match 'roster clock \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z \(now\)'   # … on the real clock, and names it
            $r.Code | Should -Be 2
        }

        # The function itself, called with a seat clock that is NOT this
        # host's — UTC+1, Paris in winter — so each verdict below means the
        # same on a seat, on a UTC runner and under either interpreter. An
        # end-to-end pin cannot tell UTC from local on a seat that sits on
        # Greenwich: that is what the direct call is for.
        It 'Test-FiredOneShot reads the expression on the seat clock: a fire 30 minutes ago is FIRED (UTC+1)' {
            Invoke-Expression (Get-ScanFunction 'Test-FiredOneShot')
            $clock = New-SeatClock 1
            # armed 14:00 local (13:00Z) for 14:31 local = 13:31Z; scanned 15:01 local
            (Test-FiredOneShot '31 14 6 12 *' (New-Utc '2026-12-06T13:00:00Z') (New-Utc '2026-12-06T14:01:00Z') ([datetime]::MinValue) $clock) | Should -Be $true
        }

        It 'Test-FiredOneShot: a time already passed when armed names NEXT YEAR — a wake-up still armed is not retired' {
            Invoke-Expression (Get-ScanFunction 'Test-FiredOneShot')
            $clock = New-SeatClock 1
            # armed 14:10 local (13:10Z) for "45 13 6 12 *" = 13:45 local = 12:45Z,
            # passed 25 minutes before the arming: its next occurrence is a
            # year out. Read as UTC the candidate is 13:45Z, "fired" at 14:01Z
            # — the opposite error, which retires a wake-up before it fires.
            (Test-FiredOneShot '45 13 6 12 *' (New-Utc '2026-12-06T13:10:00Z') (New-Utc '2026-12-06T14:01:00Z') ([datetime]::MinValue) $clock) | Should -Be $false
        }

        It 'Test-FiredOneShot: the scheduler''s instant outranks the expression, both ways' {
            Invoke-Expression (Get-ScanFunction 'Test-FiredOneShot')
            $clock = New-SeatClock 1
            $armed = New-Utc '2026-12-06T13:00:00Z'
            $scan = New-Utc '2026-12-06T14:01:00Z'
            # the expression says 16:01 (ahead); the trace says the fire was 13:31Z
            (Test-FiredOneShot '1 16 6 12 *' $armed $scan (New-Utc '2026-12-06T13:31:00Z') $clock) | Should -Be $true
            # the expression says 12:31 (passed); the trace says the fire is still ahead
            (Test-FiredOneShot '31 12 6 12 *' $armed $scan (New-Utc '2026-12-06T14:31:00Z') $clock) | Should -Be $false
        }

        It 'Test-FiredOneShot: an arming with no readable time is never retired, and a wildcard is never adjudicated' {
            Invoke-Expression (Get-ScanFunction 'Test-FiredOneShot')
            $clock = New-SeatClock 1
            $scan = New-Utc '2026-12-06T02:10:00Z'
            # no timestamp to anchor a fire time on: an unknown is not a fire
            (Test-FiredOneShot '0 0 6 12 *' ([datetime]::MinValue) $scan ([datetime]::MinValue) $clock) | Should -Be $false
            # "every day at midnight", armed the evening before and after
            # midnight: a mutant reading the wildcard as "today" (06/12 here)
            # judges the first one fired
            (Test-FiredOneShot '0 0 * * *' (New-Utc '2026-12-05T22:10:00Z') $scan ([datetime]::MinValue) $clock) | Should -Be $false
            (Test-FiredOneShot '0 0 * * *' (New-Utc '2026-12-06T00:10:00Z') $scan ([datetime]::MinValue) $clock) | Should -Be $false
        }

        # #1518 — the 5th field, at the function's own boundary. The first
        # four fields are literal and in the past, so the pre-#1518 reading
        # called this FIRED; "0 9 * * 1" fires every Monday, so retiring it
        # retires a live loop. The scheduler's instant is not an expression
        # reading and still decides on its own.
        It 'Test-FiredOneShot never adjudicates a non-"*" day-of-week field on the expression path (#1518)' {
            Invoke-Expression (Get-ScanFunction 'Test-FiredOneShot')
            $clock = New-SeatClock 1
            (Test-FiredOneShot '31 13 6 12 1' (New-Utc '2026-11-01T12:00:00Z') (New-Utc '2026-12-06T14:01:00Z') ([datetime]::MinValue) $clock) | Should -Be $false
            (Test-FiredOneShot '31 13 6 12 1' (New-Utc '2026-12-06T13:00:00Z') (New-Utc '2026-12-06T14:01:00Z') (New-Utc '2026-12-06T13:31:00Z') $clock) | Should -Be $true
        }

        # #1518 — the doc row must name the clock the CODE reads. #1511 wrote
        # "the clock of the seat that armed it"; the code converts with
        # TimeZoneInfo::Local, i.e. the seat RUNNING the scan, and its own
        # comment says a corpus copied from another zone is read on the wrong
        # clock. A reader trusting the row would look for the bug on the wrong
        # machine.
        It 'the traffic-analysis row names the clock the code reads: the seat running the scan (#1518)' {
            $doc = Join-Path $PSScriptRoot '..\..\docs\reference\traffic-analysis.md'
            (Test-Path -LiteralPath $doc) | Should -Be $true
            $text = Get-Content -Raw -LiteralPath $doc
            $text | Should -Match 'clock of the seat \*\*running the scan\*\*'
            $text | Should -Not -Match 'clock of the seat that armed it'
        }

        It 'no INTRA-DIR when the same cron id is re-armed and carried along (session restarts)' {
            $root = New-ScanRoot
            New-Item -ItemType Directory (Join-Path $root 'ws-one') -Force | Out-Null
            $p = 'Cycle worker claudish (lane myia-po-2023:claudish) suite'
            New-CronTranscript (Join-Path $root 'ws-one\s1.jsonl') @(
                (New-CronArmingLines ((Get-Date).ToUniversalTime().AddHours(-6).ToString('o')) 'call_00_ggg777' 'dafb5b13' '7 */6 * * *' $p)
                (New-CronCarryLine ((Get-Date).ToUniversalTime().AddHours(-1).ToString('o')) 'dafb5b13' '7 */6 * * *' $p)
            )
            $r = Invoke-Scan $root
            $r.Out | Should -Match 'roster: 1 distinct armings'   # anti-vacuous: the fixture was read
            $r.Out | Should -Not -Match 'SESSION-ROSTER INTRA-DIR'
            $r.Code | Should -Be 0
        }

        It 'no INTRA-DIR when the earlier id was cancelled AFTER its last arming (delete, then re-arm)' {
            $root = New-ScanRoot
            New-Item -ItemType Directory (Join-Path $root 'ws-re') -Force | Out-Null
            $p = 'Cycle worker claudish (lane myia-po-2023:claudish) relance'
            New-CronTranscript (Join-Path $root 'ws-re\s1.jsonl') @(
                (New-CronArmingLines ((Get-Date).ToUniversalTime().AddHours(-8).ToString('o')) 'call_00_hhh888' '111111aa' '7 */6 * * *' $p)
                (New-CronDeleteLine ((Get-Date).ToUniversalTime().AddHours(-5).ToString('o')) 'call_00_iii999' '111111aa')
                (New-CronArmingLines ((Get-Date).ToUniversalTime().AddHours(-4).ToString('o')) 'call_00_jjj000' '222222bb' '7 */6 * * *' $p)
            )
            $r = Invoke-Scan $root
            $r.Out | Should -Match 'roster: 1 distinct armings'   # anti-vacuous
            $r.Out | Should -Not -Match 'SESSION-ROSTER INTRA-DIR'
            $r.Code | Should -Be 0
        }

        It 'INTRA-DIR still fires when the deletion trace PRECEDES a later re-arm of that id' {
            $root = New-ScanRoot
            New-Item -ItemType Directory (Join-Path $root 'ws-re') -Force | Out-Null
            $p = 'Cycle worker claudish (lane myia-po-2023:claudish) reprise'
            New-CronTranscript (Join-Path $root 'ws-re\s1.jsonl') @(
                (New-CronArmingLines ((Get-Date).ToUniversalTime().AddHours(-9).ToString('o')) 'call_00_mmm111' '333333cc' '7 */6 * * *' $p)
                (New-CronDeleteLine ((Get-Date).ToUniversalTime().AddHours(-8).ToString('o')) 'call_00_nnn222' '333333cc')
                (New-CronArmingLines ((Get-Date).ToUniversalTime().AddHours(-4).ToString('o')) 'call_00_ooo333' '333333cc' '7 */6 * * *' $p)
                (New-CronArmingLines ((Get-Date).ToUniversalTime().AddHours(-3).ToString('o')) 'call_00_ppp444' '444444dd' '7 */6 * * *' $p)
            )
            $r = Invoke-Scan $root
            # retirement is judged against EACH id's LAST arming: deleted at
            # -8h, re-armed at -4h -> live candidate again
            $r.Out | Should -Match 'SESSION-ROSTER INTRA-DIR: prompt-root lane myia-po-2023:claudish armed as 2 distinct cron ids'
            $r.Code | Should -Be 1
        }

        It 'no INTRA-DIR when the two ids last armed more than 48h apart (history)' {
            $root = New-ScanRoot
            New-Item -ItemType Directory (Join-Path $root 'ws-hist') -Force | Out-Null
            $p = 'Cycle worker claudish (lane myia-po-2023:claudish) ancien'
            New-CronTranscript (Join-Path $root 'ws-hist\s1.jsonl') @(
                (New-CronArmingLines ((Get-Date).ToUniversalTime().AddHours(-72).ToString('o')) 'call_00_qqq555' '777777aa' '7 */6 * * *' $p)
                (New-CronArmingLines ((Get-Date).ToUniversalTime().AddHours(-2).ToString('o')) 'call_00_rrr666' '888888bb' '7 */6 * * *' $p)
            )
            $r = Invoke-Scan $root
            $r.Out | Should -Not -Match 'SESSION-ROSTER INTRA-DIR'
            $r.Code | Should -Be 0
        }

        It 'no INTRA-DIR for two DIFFERENT loops in one dir (a dir may hold several crons)' {
            $root = New-ScanRoot
            New-Item -ItemType Directory (Join-Path $root 'ws-two') -Force | Out-Null
            New-CronTranscript (Join-Path $root 'ws-two\s1.jsonl') @(
                (New-CronArmingLines ((Get-Date).ToUniversalTime().AddHours(-3).ToString('o')) 'call_00_sss777' '999999cc' '7 */6 * * *' 'Cycle worker claudish (lane myia-po-2023:claudish) a')
                (New-CronArmingLines ((Get-Date).ToUniversalTime().AddHours(-2).ToString('o')) 'call_00_ttt888' 'aaaaaa11' '5 * * * *' 'Cycle hub (lane myia-po-2023:vllm) b')
            )
            $r = Invoke-Scan $root
            $r.Out | Should -Match 'roster: 2 distinct armings'   # anti-vacuous
            $r.Out | Should -Not -Match 'SESSION-ROSTER INTRA-DIR'
            $r.Out | Should -Not -Match 'SESSION-ROSTER DOUBLON'
            $r.Code | Should -Be 0
        }

        It 'no INTRA-DIR when the pair carries no cron id (an unbound arming never counts)' {
            $root = New-ScanRoot
            New-Item -ItemType Directory (Join-Path $root 'ws-noid') -Force | Out-Null
            New-CronTranscript (Join-Path $root 'ws-noid\s1.jsonl') @(
                (New-CronLine ((Get-Date).ToUniversalTime().AddHours(-4).ToString('o')) '7 */6 * * *' 'Cycle worker claudish (lane myia-po-2023:claudish) x')
                (New-CronLine ((Get-Date).ToUniversalTime().AddHours(-2).ToString('o')) '7 */6 * * *' 'Cycle worker claudish (lane myia-po-2023:claudish) x')
            )
            $r = Invoke-Scan $root
            $r.Out | Should -Match 'roster: 1 distinct armings'   # anti-vacuous
            $r.Out | Should -Not -Match 'SESSION-ROSTER INTRA-DIR'
            $r.Code | Should -Be 0
        }

        It 'INTRA-DIR on a months-old pair is INFO (history), not WARN + FLAG (review 6205333469 point 2)' {
            $root = New-ScanRoot
            New-Item -ItemType Directory (Join-Path $root 'ws-old') -Force | Out-Null
            $p = 'Cycle worker claudish (lane myia-po-2023:claudish) vieux'
            New-CronTranscript (Join-Path $root 'ws-old\s1.jsonl') @(
                (New-CronArmingLines ((Get-Date).ToUniversalTime().AddDays(-60).ToString('o')) 'call_00_uuu999' 'bbbbbb22' '7 */6 * * *' $p)
                (New-CronArmingLines ((Get-Date).ToUniversalTime().AddDays(-60).AddHours(1).ToString('o')) 'call_00_vvv000' 'cccccc33' '7 */6 * * *' $p)
            )
            $r = Invoke-Scan $root
            # intra-48h of EACH OTHER, but the whole group is 60 days old
            $r.Out | Should -Match 'INFO SESSION-ROSTER INTRA-DIR \(history\)'
            $r.Out | Should -Not -Match 'WARN SESSION-ROSTER INTRA-DIR'
            $r.Out | Should -Not -Match 'FLAG\s+SESSION-ROSTER INTRA-DIR'
            $r.Code | Should -Be 0
        }

        It 'DOUBLON on a months-old pair is INFO (history), not WARN + FLAG (review 6205333469 point 2)' {
            $root = New-ScanRoot
            New-Item -ItemType Directory (Join-Path $root 'ws-o1'), (Join-Path $root 'ws-o2') -Force | Out-Null
            $t = (Get-Date).ToUniversalTime().AddDays(-45).ToString('o')
            New-CronTranscript (Join-Path $root 'ws-o1\s.jsonl') @((New-CronLine $t '17 * * * *' '/coordinate-adjoint vieux main'))
            New-CronTranscript (Join-Path $root 'ws-o2\s.jsonl') @((New-CronLine $t '33 * * * *' '/coordinate-adjoint vieux worktree'))
            $r = Invoke-Scan $root
            $r.Out | Should -Match 'INFO SESSION-ROSTER DOUBLON \(history\)'
            $r.Out | Should -Not -Match 'WARN SESSION-ROSTER DOUBLON'
            $r.Code | Should -Be 0
        }

        It 'rosters a prompt LONGER than 90 chars with no quote (review 6205333469 point 1)' {
            $root = New-ScanRoot
            New-Item -ItemType Directory (Join-Path $root 'ws-long-a'), (Join-Path $root 'ws-long-b') -Force | Out-Null
            # 133 chars, no quote: the old pattern required the closing quote
            # INSIDE the <=90 capture and skipped this arming without a word.
            $p = 'Cycle worker claudish lane myia-po-2025:claudish deroule le skill worker puis rends compte au dashboard workspace sans interruption'
            $t = (Get-Date).ToUniversalTime().AddHours(-1).ToString('o')
            New-CronTranscript (Join-Path $root 'ws-long-a\s.jsonl') @((New-CronLine $t '7 */2 * * *' $p))
            New-CronTranscript (Join-Path $root 'ws-long-b\s.jsonl') @((New-CronLine $t '7 */2 * * *' $p))
            $r = Invoke-Scan $root
            $r.Out | Should -Match 'roster: 2 distinct armings'   # anti-vacuous: both dirs seen, not skipped
            $r.Out | Should -Match 'WARN SESSION-ROSTER DOUBLON: prompt-root lane myia-po-2025:claudish armed from 2 workspace dirs'
            $r.Code | Should -Be 1
        }

        It 'two LONG prompts sharing their first 90 characters stay two armings (the key reads the whole prompt)' {
            $root = New-ScanRoot
            New-Item -ItemType Directory (Join-Path $root 'ws-key') -Force | Out-Null
            # one cadence, one dir, same first 90 characters (the whole $head
            # is longer than 90): only the tail differs, and the tail is what
            # a prefix-keyed roster would throw away (ai-01 review on #1479)
            $head = 'Cycle worker claudish lane myia-po-2025:claudish deroule le skill worker puis rends compte au dashboard workspace'
            $t = (Get-Date).ToUniversalTime().AddHours(-1).ToString('o')
            New-CronTranscript (Join-Path $root 'ws-key\s.jsonl') @(
                (New-CronLine $t '7 */2 * * *' ($head + ' sans interruption numero un'))
                (New-CronLine $t '7 */2 * * *' ($head + ' sans interruption numero deux'))
            )
            $r = Invoke-Scan $root
            $r.Out | Should -Match 'roster: 2 distinct armings \| 1 workspace dirs'
            $r.Code | Should -Be 0
        }

        It 'the lane token is matched case-insensitively and PRINTED in lower case (survived mutant, ai-01 review)' {
            $root = New-ScanRoot
            New-Item -ItemType Directory (Join-Path $root 'ws-case-a'), (Join-Path $root 'ws-case-b') -Force | Out-Null
            $t = (Get-Date).ToUniversalTime().AddHours(-1).ToString('o')
            # both dirs in upper case: whichever root the rollup names first
            # (hashtable order is not defined), an un-lower-cased root is
            # ALWAYS upper case here — the kill does not depend on order
            New-CronTranscript (Join-Path $root 'ws-case-a\s.jsonl') @((New-CronLine $t '11,41 * * * *' 'Cycle worker (lane Myia-Po-2025:CoursIA) du matin'))
            New-CronTranscript (Join-Path $root 'ws-case-b\s.jsonl') @((New-CronLine $t '11,41 * * * *' 'Cycle worker (lane MYIA-PO-2025:coursia) du soir'))
            $r = Invoke-Scan $root
            # -cmatch, not -match: a case-INsensitive assertion passes on the
            # upper-cased root too, which is exactly why this mutant survived
            $r.Out -cmatch 'WARN SESSION-ROSTER DOUBLON: prompt-root lane myia-po-2025:coursia armed from 2 workspace dirs' | Should -BeTrue
        }

        It 'a slash command is PRINTED as typed (survived mutant, ai-01 review)' {
            $root = New-ScanRoot
            New-Item -ItemType Directory (Join-Path $root 'ws-slash-a'), (Join-Path $root 'ws-slash-b') -Force | Out-Null
            $t = (Get-Date).ToUniversalTime().AddHours(-1).ToString('o')
            New-CronTranscript (Join-Path $root 'ws-slash-a\s.jsonl') @((New-CronLine $t '17 * * * *' '/Executor boucle du main'))
            New-CronTranscript (Join-Path $root 'ws-slash-b\s.jsonl') @((New-CronLine $t '33 * * * *' '/Executor boucle du worktree'))
            $r = Invoke-Scan $root
            $r.Out -cmatch 'WARN SESSION-ROSTER DOUBLON: prompt-root /Executor armed from 2 workspace dirs' | Should -BeTrue
        }

        It 'roots are COMPARED case-insensitively: /Executor and /executor are one loop (a detector over-merges, never misses)' {
            $root = New-ScanRoot
            New-Item -ItemType Directory (Join-Path $root 'ws-cmp-a'), (Join-Path $root 'ws-cmp-b') -Force | Out-Null
            $t = (Get-Date).ToUniversalTime().AddHours(-1).ToString('o')
            New-CronTranscript (Join-Path $root 'ws-cmp-a\s.jsonl') @((New-CronLine $t '17 * * * *' '/Executor boucle du main'))
            New-CronTranscript (Join-Path $root 'ws-cmp-b\s.jsonl') @((New-CronLine $t '33 * * * *' '/executor boucle en minuscules'))
            $r = Invoke-Scan $root
            $r.Out | Should -Match 'WARN SESSION-ROSTER DOUBLON: prompt-root /executor armed from 2 workspace dirs'
            $r.Code | Should -Be 1
        }

        It 'a session_cron_carry line rosters a LONG prompt as well (the second alternative, review point 1)' {
            $root = New-ScanRoot
            New-Item -ItemType Directory (Join-Path $root 'ws-carry-a'), (Join-Path $root 'ws-carry-b') -Force | Out-Null
            # 141 chars, no quote: the carry alternative had the same
            # terminator-inside-90 requirement as the arming one
            $p = 'Cycle worker claudish lane myia-po-2025:coursia deroule le skill worker puis rends compte au dashboard workspace sans interruption'
            $t = (Get-Date).ToUniversalTime().AddHours(-1).ToString('o')
            New-CronTranscript (Join-Path $root 'ws-carry-a\s.jsonl') @((New-CronCarryLine $t 'aaaaaa11' '7 */2 * * *' $p))
            New-CronTranscript (Join-Path $root 'ws-carry-b\s.jsonl') @((New-CronCarryLine $t 'bbbbbb22' '7 */2 * * *' $p))
            $r = Invoke-Scan $root
            $r.Out | Should -Match 'roster: 2 distinct armings'   # anti-vacuous
            $r.Out | Should -Match 'WARN SESSION-ROSTER DOUBLON: prompt-root lane myia-po-2025:coursia armed from 2 workspace dirs'
        }

        It 'INTRA-DIR still binds the cron id when the CARRY line carries a LONG prompt (the first alternative is the one that carries the id)' {
            $root = New-ScanRoot
            New-Item -ItemType Directory (Join-Path $root 'ws-carry1') -Force | Out-Null
            # one dir, two ids, the same 141-char prompt: only the first
            # alternative reads the id before the pair — if it demanded the
            # terminator inside 90 again, the pair would still be rostered by
            # the second alternative, UNBOUND, and INTRA-DIR would stay mute
            $p = 'Cycle worker claudish lane myia-po-2025:coursia deroule le skill worker puis rends compte au dashboard workspace sans interruption'
            $t = (Get-Date).ToUniversalTime().AddHours(-1).ToString('o')
            New-CronTranscript (Join-Path $root 'ws-carry1\s.jsonl') @(
                (New-CronCarryLine $t 'cccccc33' '7 */2 * * *' $p)
                (New-CronCarryLine $t 'dddddd44' '7 */2 * * *' $p)
            )
            $r = Invoke-Scan $root
            $r.Out | Should -Match 'WARN SESSION-ROSTER INTRA-DIR: prompt-root lane myia-po-2025:coursia armed as 2 distinct cron ids'
            $r.Out | Should -Match 'cccccc33'
            $r.Out | Should -Match 'dddddd44'
        }
    }

    Context 'ROSTER PATTERN AND ITS MARKERS (#1664)' {
        # The scanner finds a line by an ORDINAL search for three literal
        # markers and only then applies the pattern (INCREMENTAL CRON ROSTER,
        # in the scanner: 256 MiB walked at 90-495 MB/s against 16-37 for the
        # pattern alone). Its comment states the contract - a new shape in
        # the pattern needs its marker - and named a pin no test carried:
        # each marker dropped went red only through the roster's effect pins
        # (review of #1659). This is the pin, under the name the comment gives.

        It 'every shape of the roster pattern is reached through its marker: each alternative of the pattern carries one of the markers, and each marker serves one' {
            $pattern = [string](Invoke-Expression (Get-ScanAssignment 'rosterPattern'))
            $marks = @(Invoke-Expression (Get-ScanAssignment 'rosterMarks'))
            $marks.Count | Should -Be 3
            $alts = @($pattern -split '\|')      # the pattern alternates at its top level only
            $alts.Count | Should -Be 4
            foreach ($alt in $alts) {
                $plain = $alt -replace '\\(.)', '$1'      # the regex's own escapes undone: \{ is a literal brace
                (@($marks | Where-Object { $plain.Contains($_) })).Count | Should -BeGreaterOrEqual 1 -Because ('this shape is reached by no marker: ' + $alt)
            }
            foreach ($m in $marks) {
                $served = @($alts | Where-Object { ($_ -replace '\\(.)', '$1').Contains($m) })
                ($served.Count -gt 0) | Should -BeTrue -Because ('this marker reaches no shape of the pattern: ' + $m)
            }
        }
    }

    Context 'INCREMENTAL CRON ROSTER (#1639)' {
        # The roster keeps a per-file state and reads, per run, only what is
        # new. Every pin here is a way that promise can break silently: a
        # tail not read, a file believed unchanged, an open line taken for a
        # record, a backlog mistaken for a clean roster, a state that is not
        # the full scan's equal. Fixtures are byte-exact (Write-LfFile) so
        # "read N bytes" is an exact claim, and every state file lives in the
        # test's own temp root: the suite never touches the real one.

        It 'reads only the appended tail of a grown transcript: the bytes read are the bytes appended, and both armings are rostered' {
            $root = New-ScanRoot
            New-Item -ItemType Directory (Join-Path $root 'ws-a') -Force | Out-Null
            $p = Join-Path $root 'ws-a\sess-1.jsonl'
            $state = Join-Path (Split-Path -Parent $root) 'state.json'
            Write-LfFile $p (@(New-PadLine 1; New-PadLine 2) + (New-RosterLines ([datetime]::UtcNow.AddHours(-5)) 'call_aaaaaaaa' 'aaaaaaaa') + @(New-PadLine 3))
            $len1 = (Get-Item -LiteralPath $p).Length

            $r1 = Invoke-ScanState $root $state
            $l1 = Get-ScanLine $r1.Out '  roster scan:'
            $l1 | Should -Match 'roster scan: incremental \| files 1 \(new 1, grown 0, unchanged 0, reset 0, gone 0\)'
            (Get-ScanField $l1 'read') | Should -Be $len1
            $l1 | Should -Match '\| backlog 0 file\(s\), 0 bytes \|'
            $r1.Out | Should -Match 'roster: 1 distinct armings \| 1 workspace dirs \| 1 prompt roots'
            $r1.Code | Should -Be 0

            # a live session appends
            Add-CronLines $p (@(New-PadLine 4) + (New-RosterLines ([datetime]::UtcNow.AddHours(-2)) 'call_bbbbbbbb' 'bbbbbbbb' '23 */6' 'Harvest the pool beta:two (cron).'))
            $len2 = (Get-Item -LiteralPath $p).Length
            $r2 = Invoke-ScanState $root $state
            $l2 = Get-ScanLine $r2.Out '  roster scan:'
            $l2 | Should -Match 'roster scan: incremental \| files 1 \(new 0, grown 1, unchanged 0, reset 0, gone 0\)'
            (Get-ScanField $l2 'read') | Should -Be ($len2 - $len1)
            $r2.Out | Should -Match 'roster: 2 distinct armings \| 1 workspace dirs \| 2 prompt roots'
            $r2.Code | Should -Be 0
        }

        It 'reads NOTHING from an unchanged transcript and still answers STALE from the remembered arming' {
            $root = New-ScanRoot
            New-Item -ItemType Directory (Join-Path $root 'ws-a') -Force | Out-Null
            $p = Join-Path $root 'ws-a\sess-1.jsonl'
            $state = Join-Path (Split-Path -Parent $root) 'state.json'
            # five minutes past twenty days: "20 days ago" at {2:N0}
            $t = [datetime]::UtcNow.AddDays(-20).AddMinutes(-5)
            Write-LfFile $p (@(New-PadLine 1) + (New-RosterLines $t 'call_aaaaaaaa' 'aaaaaaaa' '17 */4' '/executor myia-po-2026:claudish daily sweep'))
            $stale = 'INFO SESSION-ROSTER STALE: prompt-root /executor declared alive \(-AliveRoles\) but last arming .*\(20 days ago, threshold 14 days\)'

            $r1 = Invoke-ScanState $root $state -AliveRoles '/executor'
            $r1.Out | Should -Match $stale
            $r1.Code | Should -Be 0

            # three more runs: the arming crosses the state file each time.
            # A remembered instant must come back as the instant it was —
            # pwsh 7's ConvertFrom-Json hands an ISO string back as a
            # DateTime whose [string] form has lost its kind, and the
            # arming drifted an hour per import before the state carried
            # ticks (measured 2026-12-11)
            $r2 = $null
            foreach ($k in 1..3) {
                $r2 = Invoke-ScanState $root $state -AliveRoles '/executor'
                $l = Get-ScanLine $r2.Out '  roster scan:'
                $l | Should -Match 'files 1 \(new 0, grown 0, unchanged 1, reset 0, gone 0\)'
                (Get-ScanField $l 'read') | Should -Be 0
                $r2.Out | Should -Match (([regex]::Escape('/executor')) + '\s+1\s+1 ' + ([regex]::Escape($t.ToString('yyyy-MM-ddTHH:mm'))))
            }
            $r2.Out | Should -Match $stale
            $r2.Out | Should -Match 'roster: 1 distinct armings \| 1 workspace dirs \| 1 prompt roots'
            $r2.Code | Should -Be 0
        }

        It 'reads a SHRUNK transcript, then an OLDER file of exactly the same length, in full again (reset) - and the roster forgets what the replaced file held' {
            $root = New-ScanRoot
            New-Item -ItemType Directory (Join-Path $root 'ws-a') -Force | Out-Null
            $p = Join-Path $root 'ws-a\sess-1.jsonl'
            $state = Join-Path (Split-Path -Parent $root) 'state.json'
            $now = [datetime]::UtcNow

            # 1. the file holds arming A and a long tail of plain lines
            Write-LfFile $p (@(1..8 | ForEach-Object { New-PadLine $_ }) + (New-RosterLines ($now.AddHours(-3)) 'call_aaaaaaaa' 'aaaaaaaa')) -ageDays 6
            $lenA = (Get-Item -LiteralPath $p).Length
            $r1 = Invoke-ScanState $root $state
            $r1.Out | Should -Match 'roster: 1 distinct armings \| 1 workspace dirs \| 1 prompt roots'
            $r1.Out | Should -Match 'sweep the pool'

            # 2. SHRANK (cut back), newer mtime, no arming left
            Write-LfFile $p @(1..5 | ForEach-Object { New-PadLine (10 + $_) }) -ageDays 5
            $lenS = (Get-Item -LiteralPath $p).Length
            ($lenS -lt $lenA) | Should -Be $true
            $r2 = Invoke-ScanState $root $state
            $l2 = Get-ScanLine $r2.Out '  roster scan:'
            $l2 | Should -Match 'files 1 \(new 0, grown 0, unchanged 0, reset 1, gone 0\)'
            (Get-ScanField $l2 'read') | Should -Be $lenS
            $r2.Out | Should -Match '\(no cron armings found in any transcript\)'
            $r2.Out | Should -Match 'roster: 0 distinct armings'
            $r2.Out | Should -Not -Match 'sweep the pool'

            # 3. an OLDER file of EXACTLY that length takes its place, holding arming B
            $linesB = (New-RosterLines ($now.AddHours(-2)) 'call_bbbbbbbb' 'bbbbbbbb' '23 */6' 'Harvest the pool beta:two (cron).') + @(New-PadLine 22)
            Write-LfFile $p (Get-SizedLines $linesB $lenS) -ageDays 9
            ((Get-Item -LiteralPath $p).Length) | Should -Be $lenS
            $r3 = Invoke-ScanState $root $state
            $l3 = Get-ScanLine $r3.Out '  roster scan:'
            $l3 | Should -Match 'files 1 \(new 0, grown 0, unchanged 0, reset 1, gone 0\)'
            (Get-ScanField $l3 'read') | Should -Be $lenS
            $r3.Out | Should -Match 'harvest the pool'
            $r3.Out | Should -Not -Match 'sweep the pool'
            $r3.Out | Should -Match 'roster: 1 distinct armings \| 1 workspace dirs \| 1 prompt roots'
            $r3.Code | Should -Be 0
        }

        It 'catches up over several budgeted runs: each one but the last exits 2 with CATCHING UP, the last answers the whole roster, equal to a forced full scan' {
            $root = New-ScanRoot
            $state = Join-Path (Split-Path -Parent $root) 'state.json'
            New-Item -ItemType Directory (Join-Path $root 'ws-a'), (Join-Path $root 'ws-b'), (Join-Path $root 'ws-c') -Force | Out-Null
            $pa = Join-Path $root 'ws-a\sess-a.jsonl'
            $pb = Join-Path $root 'ws-b\sess-b.jsonl'
            $pc = Join-Path $root 'ws-c\sess-c.jsonl'
            $now = [datetime]::UtcNow
            $pads = @(1..12 | ForEach-Object { New-PadLine $_ })
            # ws-b is written FIRST (the oldest mtime: read last) and its
            # arming sits at the START of its history: no run reaches it
            # before the catch-up is nearly over
            Write-LfFile $pb ((New-RosterLines ($now.AddHours(-5)) 'call_bbbbbbbb' 'bbbbbbbb' '23 */6' 'Harvest the pool beta:two (cron).') + $pads) -ageDays 6
            Write-LfFile $pa (@($pads[0..5]) + (New-RosterLines ($now.AddHours(-7)) 'call_aaaaaaaa' 'aaaaaaaa') + (New-RosterLines ($now.AddHours(-6)) 'call_aaaaaaab' 'aaaaaaab') + @($pads[6..11])) -ageDays 6
            Write-LfFile $pc (@($pads[0..3]) + (New-RosterLines ($now.AddHours(-4)) 'call_cccccccc' 'cccccccc' '5 */2' 'Watch the pool gamma:three (cron).') + @($pads[4..11])) -ageDays 6

            $runs = @()
            $appended = $false
            for ($i = 0; $i -lt 80; $i++) {
                $r = Invoke-ScanState $root $state -MaxBytesPerRun 1400 -HistorySliceBytes 300 -AliveRoles 'harvest the pool'
                $runs += $r
                if ($r.Out -notmatch 'CATCHING UP') { break }
                # a live session appends WHILE the catch-up is under way
                if (-not $appended -and $i -ge 1) {
                    Add-CronLines $pc (@(New-PadLine 99) + (New-RosterLines ($now.AddHours(-1)) 'call_cccccccd' 'cccccccd' '9 */3' 'Watch the pool gamma:three (cron).')) -ageDays 5
                    $appended = $true
                }
            }
            $runs.Count | Should -BeGreaterOrEqual 3
            foreach ($r in ($runs[0..($runs.Count - 2)])) {
                $r.Code | Should -Be 2
                $r.Out | Should -Match 'INCOMPLETE SOURCE\s+transcripts, cron roster \(catching up: \d+ file\(s\) not fully scanned, [\d.]+ MiB left\)'
            }
            # a partial roster never says "no arming found": STALE withholds
            # its verdict while bytes are still unread
            $runs[0].Out | Should -Match 'INFO SESSION-ROSTER STALE: prompt-root harvest the pool declared alive \(-AliveRoles\): no CronCreate arming found in the transcripts read so far - NOT CONCLUSIVE, the roster is catching up \(\d+ file\(s\) not fully scanned\)'

            $last = $runs[$runs.Count - 1]
            $last.Code | Should -Be 1    # INTRA-DIR: two ids, one root, one dir
            $last.Out | Should -Match 'WARN SESSION-ROSTER INTRA-DIR: prompt-root sweep the pool armed as 2 distinct cron ids in ONE workspace dir within 48h: ws-a: aaaaaaab \(17 \*/4, last [^)]+\); aaaaaaaa \(17 \*/4'
            $last.Out | Should -Not -Match 'CATCHING UP'
            $last.Out | Should -Not -Match 'SESSION-ROSTER STALE'
            (Get-ScanLine $last.Out '  roster scan:') | Should -Match '\| backlog 0 file\(s\), 0 bytes \|'
            $last.Out | Should -Match 'roster: 4 distinct armings \| 3 workspace dirs \| 3 prompt roots \(stale threshold 14 days, alive roles declared: 1\)'

            # the reference side: everything read in ONE unbounded run
            $full = Invoke-ScanState $root $state -FullRescan -AliveRoles 'harvest the pool'
            (Get-ScanLine $full.Out '  roster scan:') | Should -Match 'roster scan: forced full scan \(state rebuilt\) \| files 3 \(new 3, grown 0, unchanged 0, reset 0, gone 0\)'
            $full.Code | Should -Be 1
            (Get-RosterSection $full.Out) | Should -Be (Get-RosterSection $last.Out)
        }

        It 'a file a budget-ended run never reached is still NEW on the next run: the scan line never announces it as reset' {
            $root = New-ScanRoot
            $state = Join-Path (Split-Path -Parent $root) 'state.json'
            New-Item -ItemType Directory (Join-Path $root 'ws-a') -Force | Out-Null
            $pa = Join-Path $root 'ws-a\sess-a.jsonl'
            $pb = Join-Path $root 'ws-a\sess-b.jsonl'
            $pc = Join-Path $root 'ws-a\sess-c.jsonl'
            $now = [datetime]::UtcNow
            Write-LfFile $pa ((New-RosterLines ($now.AddHours(-4)) 'call_aaaaaaaa' 'aaaaaaaa') + @(New-PadLine 1)) -ageDays 6
            Write-LfFile $pb ((New-RosterLines ($now.AddHours(-3)) 'call_bbbbbbbb' 'bbbbbbbb') + @(New-PadLine 2)) -ageDays 6
            Write-LfFile $pc ((New-RosterLines ($now.AddHours(-2)) 'call_cccccccc' 'cccccccc') + @(New-PadLine 3)) -ageDays 6
            # read newest first: a, then b, then c (the mtimes say so)
            [System.IO.File]::SetLastWriteTimeUtc($pb, $now.AddDays(-7))
            [System.IO.File]::SetLastWriteTimeUtc($pc, $now.AddDays(-8))
            $sizeA = (Get-Item -LiteralPath $pa).Length

            # the budget is exactly the first file: the run stops right after it
            $r1 = Invoke-ScanState $root $state -MaxBytesPerRun $sizeA -HistorySliceBytes 65536
            $l1 = Get-ScanLine $r1.Out '  roster scan:'
            $l1 | Should -Match 'roster scan: incremental \| files 3 \(new 3, grown 0, unchanged 0, reset 0, gone 0\)'
            (Get-ScanField $l1 'read') | Should -Be $sizeA
            $r1.Out | Should -Match 'CATCHING UP - 2 file\(s\) not fully scanned yet'
            $r1.Code | Should -Be 2

            # the next run reads b and c: they were never read, so they are
            # new - "reset" is reserved for a file that was read and cannot be
            # read on (shrunk, or replaced by an older file)
            $r2 = Invoke-ScanState $root $state -MaxBytesPerRun 1048576 -HistorySliceBytes 65536
            (Get-ScanLine $r2.Out '  roster scan:') | Should -Match 'files 3 \(new 2, grown 0, unchanged 1, reset 0, gone 0\)'
            $r2.Out | Should -Not -Match 'CATCHING UP'
        }

        It 'still completes when the per-run budget is SMALLER than one history slice (no stall), with the full scan for its equal' {
            $root = New-ScanRoot
            $state = Join-Path (Split-Path -Parent $root) 'state.json'
            New-Item -ItemType Directory (Join-Path $root 'ws-a') -Force | Out-Null
            $p = Join-Path $root 'ws-a\sess-a.jsonl'
            $now = [datetime]::UtcNow
            Write-LfFile $p (@(1..8 | ForEach-Object { New-PadLine $_ }) + (New-RosterLines ($now.AddHours(-3)) 'call_aaaaaaaa' 'aaaaaaaa') + @(9..16 | ForEach-Object { New-PadLine $_ }))

            $last = $null
            for ($i = 0; $i -lt 60; $i++) {
                $last = Invoke-ScanState $root $state -MaxBytesPerRun 100 -HistorySliceBytes 300
                if ($last.Out -notmatch 'CATCHING UP') { break }
            }
            ($i + 1) | Should -BeLessThan 60
            $last.Code | Should -Be 0
            $last.Out | Should -Match 'roster: 1 distinct armings \| 1 workspace dirs \| 1 prompt roots'
            $full = Invoke-ScanState $root $state -FullRescan
            (Get-RosterSection $full.Out) | Should -Be (Get-RosterSection $last.Out)
        }

        It 'never reads an unterminated last line: it is no backlog and no "grown", and it is read once its line feed arrives' {
            $root = New-ScanRoot
            New-Item -ItemType Directory (Join-Path $root 'ws-a') -Force | Out-Null
            $p = Join-Path $root 'ws-a\sess-1.jsonl'
            $state = Join-Path (Split-Path -Parent $root) 'state.json'
            $now = [datetime]::UtcNow
            $done = New-RosterLines ($now.AddHours(-3)) 'call_aaaaaaaa' 'aaaaaaaa'
            $b = New-RosterLines ($now.AddHours(-2)) 'call_bbbbbbbb' 'bbbbbbbb' '23 */6' 'Harvest the pool beta:two (cron).'
            $open = $b[0]    # the assistant line, still being written: no line feed yet
            Write-LfFile $p (@(New-PadLine 1) + $done + @($open)) -NoFinalLf

            $r1 = Invoke-ScanState $root $state
            (Get-ScanLine $r1.Out '  roster scan:') | Should -Match '\| backlog 0 file\(s\), 0 bytes \|'
            $r1.Out | Should -Match 'roster: 1 distinct armings \| 1 workspace dirs \| 1 prompt roots'
            $r1.Out | Should -Not -Match 'harvest the pool'
            $r1.Code | Should -Be 0

            # nothing appended: the open line is not a backlog, and the open
            # bytes are not read again
            $r2 = Invoke-ScanState $root $state
            (Get-ScanLine $r2.Out '  roster scan:') | Should -Match 'files 1 \(new 0, grown 0, unchanged 1, reset 0, gone 0\).*\| read 0 bytes.*\| backlog 0 file\(s\), 0 bytes \|'
            $r2.Out | Should -Not -Match 'harvest the pool'
            $r2.Code | Should -Be 0

            # the line feed arrives
            Add-CronLines $p @()
            $r3 = Invoke-ScanState $root $state
            $l3 = Get-ScanLine $r3.Out '  roster scan:'
            $l3 | Should -Match 'files 1 \(new 0, grown 1, unchanged 0, reset 0, gone 0\)'
            (Get-ScanField $l3 'read') | Should -Be ($open.Length + 1)
            $r3.Out | Should -Match 'roster: 2 distinct armings \| 1 workspace dirs \| 2 prompt roots'
            $r3.Code | Should -Be 0
        }

        It 'a file that shrinks INSIDE its open last line is still a SHRUNK file: read in full again (reset), and what the replaced file held is forgotten (#1664)' {
            $root = New-ScanRoot
            New-Item -ItemType Directory (Join-Path $root 'ws-a') -Force | Out-Null
            $p = Join-Path $root 'ws-a\sess-1.jsonl'
            $state = Join-Path (Split-Path -Parent $root) 'state.json'
            $now = [datetime]::UtcNow
            $a = New-RosterLines ($now.AddHours(-3)) 'call_aaaaaaaa' 'aaaaaaaa'
            $b = New-RosterLines ($now.AddHours(-2)) 'call_bbbbbbbb' 'bbbbbbbb' '23 */6' 'Harvest the pool beta:two (cron).'
            $d = New-RosterLines ($now.AddHours(-1)) 'call_dddddddd' 'dddddddd' '23 */6' 'Watch the pool gamma:three (cron).'

            # 1. arming A is read; B's first line is being written (no feed yet)
            Write-LfFile $p (@(New-PadLine 1) + $a + @($b[0])) -NoFinalLf
            $len1 = (Get-Item -LiteralPath $p).Length
            $traceEnd = $len1 - $b[0].Length             # what the state saves: the offset right after A's last line
            $r1 = Invoke-ScanState $root $state
            (Get-ScanLine $r1.Out '  roster scan:') | Should -Match 'files 1 \(new 1, grown 0, unchanged 0, reset 0, gone 0\)'
            $r1.Out | Should -Match 'roster: 1 distinct armings \| 1 workspace dirs \| 1 prompt roots'
            $r1.Out | Should -Match 'sweep the pool'
            $r1.Code | Should -Be 0

            # 2. the file is REPLACED: A is gone, B is whole, D's first line is
            #    open and shorter than B's open line was. The file SHRANK and
            #    is still longer than its saved trace end - the arm of the
            #    reconcile that the SHRUNK fixture above never lets decide.
            $cut = $d[0].Substring(0, $d[0].Length - 1)
            Write-LfFile $p (@(New-PadLine 2) + $b + @($cut)) -NoFinalLf -ageDays 4
            $len2 = (Get-Item -LiteralPath $p).Length
            ($len2 -lt $len1) | Should -BeTrue -Because 'the fixture must SHRINK the file'
            ($len2 -ge $traceEnd) | Should -BeTrue -Because 'the fixture must leave the file longer than its saved trace end'

            $r2 = Invoke-ScanState $root $state
            $l2 = Get-ScanLine $r2.Out '  roster scan:'
            $l2 | Should -Match 'files 1 \(new 0, grown 0, unchanged 0, reset 1, gone 0\)'
            (Get-ScanField $l2 'read') | Should -Be $len2
            $r2.Out | Should -Match 'harvest the pool'       # the new content, read
            $r2.Out | Should -Not -Match 'sweep the pool'    # what the replaced file held
            $r2.Out | Should -Not -Match 'watch the pool'    # D is still an open line
            $r2.Out | Should -Match 'roster: 1 distinct armings \| 1 workspace dirs \| 1 prompt roots'
            $r2.Code | Should -Be 0

            # 3. the state the reset wrote is a sane one: D's line completes and is read
            Add-CronLines $p @($d[0].Substring($cut.Length), $d[1]) -ageDays 3
            $r3 = Invoke-ScanState $root $state
            (Get-ScanLine $r3.Out '  roster scan:') | Should -Match 'files 1 \(new 0, grown 1, unchanged 0, reset 0, gone 0\)'
            $r3.Out | Should -Match 'watch the pool'
            $r3.Out | Should -Match 'roster: 2 distinct armings \| 1 workspace dirs \| 2 prompt roots'
            $r3.Code | Should -Be 0
        }

        It 'forgets a deleted transcript (gone 1) and its armings with it; the state keeps a fingerprint of each prompt, never its text' {
            $root = New-ScanRoot
            New-Item -ItemType Directory (Join-Path $root 'ws-a') -Force | Out-Null
            $p1 = Join-Path $root 'ws-a\sess-1.jsonl'
            $p2 = Join-Path $root 'ws-a\sess-2.jsonl'
            $state = Join-Path (Split-Path -Parent $root) 'state.json'
            $now = [datetime]::UtcNow
            $promptA = 'Sweep the pool myia-po-2026:claudish (cron).'
            $promptB = 'Harvest the pool beta:two (cron).'
            Write-LfFile $p1 (@(New-PadLine 1) + (New-RosterLines ($now.AddHours(-3)) 'call_aaaaaaaa' 'aaaaaaaa' '17 */4' $promptA))
            Write-LfFile $p2 (@(New-PadLine 1) + (New-RosterLines ($now.AddHours(-3)) 'call_bbbbbbbb' 'bbbbbbbb' '23 */6' $promptB))
            $null = Invoke-ScanState $root $state

            Remove-Item -LiteralPath $p2
            $r2 = Invoke-ScanState $root $state
            (Get-ScanLine $r2.Out '  roster scan:') | Should -Match 'files 1 \(new 0, grown 0, unchanged 1, reset 0, gone 1\)'
            $r2.Out | Should -Match 'roster: 1 distinct armings \| 1 workspace dirs \| 1 prompt roots'
            $r2.Out | Should -Match 'sweep the pool'
            $r2.Out | Should -Not -Match 'harvest the pool'

            $saved = [System.IO.File]::ReadAllText($state)
            $o = ConvertFrom-Json -InputObject $saved
            @($o.files.PSObject.Properties).Count | Should -Be 1
            # The key is the path AS THE SCANNER ENUMERATED IT (the FullName
            # Get-ChildItem hands back), which need not be spelled like $root:
            # the GitHub runner's $env:TEMP is in 8.3 form (C:\Users\RUNNER~1\...)
            # while an enumerated child comes back long (...\runneradmin\...).
            # CI was red on both interpreters on 2026-12-11 with the pin joining
            # $root, green on every seat (no seat carries a short name here).
            # Derive the expectation the way the scanner derives its key:
            # project dir first, then the file under its enumerated FullName.
            $wsA = Get-ChildItem -LiteralPath $root -Directory | Where-Object { $_.Name -eq 'ws-a' } | Select-Object -First 1
            $key1 = (Get-ChildItem -LiteralPath $wsA.FullName -Filter 'sess-1.jsonl' -File).FullName
            @($o.files.PSObject.Properties.Name)[0] | Should -Be $key1
            # the prompt body is instruction text: it never enters the state
            $saved | Should -Not -Match ([regex]::Escape('myia-po-2026:claudish'))
            $saved | Should -Not -Match ([regex]::Escape('beta:two'))
            Invoke-Expression (Get-ScanFunction 'Get-PromptFp')
            $saved | Should -Match ('"' + (Get-PromptFp $promptA) + '"')
        }

        It 'finds the cron traces whatever the key case ("CRON", "TOOLUSERESULT":{"ID"), binds the id and counts INTRA-DIR' {
            $root = New-ScanRoot
            New-Item -ItemType Directory (Join-Path $root 'ws-a') -Force | Out-Null
            $p = Join-Path $root 'ws-a\sess-1.jsonl'
            $state = Join-Path (Split-Path -Parent $root) 'state.json'
            $now = [datetime]::UtcNow
            $lower = New-RosterLines ($now.AddHours(-4)) 'call_aaaaaaaa' 'aaaaaaaa'
            $upper = @(New-RosterLines ($now.AddHours(-3)) 'call_bbbbbbbb' 'bbbbbbbb' | ForEach-Object { $_.Replace('"cron":"', '"CRON":"').Replace('"toolUseResult":{"id":"', '"TOOLUSERESULT":{"ID":"') })
            Write-LfFile $p (@(New-PadLine 1) + $lower + $upper)

            $r = Invoke-ScanState $root $state
            $r.Out | Should -Match 'roster: 1 distinct armings \| 1 workspace dirs \| 1 prompt roots'
            $r.Out | Should -Match 'WARN SESSION-ROSTER INTRA-DIR: prompt-root sweep the pool armed as 2 distinct cron ids in ONE workspace dir within 48h: ws-a: bbbbbbbb \(17 \*/4, last [^)]+\); aaaaaaaa \(17 \*/4'
            $r.Code | Should -Be 1
        }

        It 'keeps reading the other transcripts when one cannot be opened, and never calls that a clean roster (exit 2)' {
            $root = New-ScanRoot
            New-Item -ItemType Directory (Join-Path $root 'ws-a') -Force | Out-Null
            $p1 = Join-Path $root 'ws-a\sess-1.jsonl'
            $p2 = Join-Path $root 'ws-a\sess-2.jsonl'
            $state = Join-Path (Split-Path -Parent $root) 'state.json'
            $now = [datetime]::UtcNow
            Write-LfFile $p1 (@(New-PadLine 1) + (New-RosterLines ($now.AddHours(-3)) 'call_aaaaaaaa' 'aaaaaaaa'))
            Write-LfFile $p2 (@(New-PadLine 1) + (New-RosterLines ($now.AddHours(-3)) 'call_bbbbbbbb' 'bbbbbbbb' '23 */6' 'Harvest the pool beta:two (cron).'))
            $held = [System.IO.File]::Open($p2, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::None)
            try {
                $r = Invoke-ScanState $root $state
                $r.Out | Should -Match 'roster: 1 transcript\(s\) could not be read \(first: '
                $r.Out | Should -Match 'INCOMPLETE SOURCE\s+transcripts, cron roster: 1 file\(s\) could not be read \(first: '
                $r.Out | Should -Match 'roster: 1 distinct armings \| 1 workspace dirs \| 1 prompt roots'
                $r.Out | Should -Match 'sweep the pool'
                $r.Code | Should -Be 2
            } finally { $held.Dispose() }
            $r2 = Invoke-ScanState $root $state
            $r2.Out | Should -Match 'roster: 2 distinct armings \| 1 workspace dirs \| 2 prompt roots'
            $r2.Code | Should -Be 0
        }

        It 'reads NOTHING and exits 2 while another process holds the state file; works again once it is released' {
            $root = New-ScanRoot
            New-Item -ItemType Directory (Join-Path $root 'ws-a') -Force | Out-Null
            $p = Join-Path $root 'ws-a\sess-1.jsonl'
            $state = Join-Path (Split-Path -Parent $root) 'state.json'
            Write-LfFile $p (@(New-PadLine 1) + (New-RosterLines ([datetime]::UtcNow.AddHours(-3)) 'call_aaaaaaaa' 'aaaaaaaa'))
            $null = Invoke-ScanState $root $state
            $before = [System.IO.File]::ReadAllText($state)

            # a second PROCESS takes the run lock and keeps it until told
            $held = $state + '.held'
            $release = $state + '.release'
            $child = (@{ held = $held; release = $release; name = ('Local\ClaudishSplitBrainScan-' + (Get-StateLockId $state)) } | ConvertTo-Json -Compress)
            $childText = '$c = ConvertFrom-Json -InputObject ([System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String(''' + [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($child)) + '''))); $m = New-Object System.Threading.Mutex($false, $c.name); $null = $m.WaitOne(10000); [System.IO.File]::WriteAllText($c.held, ''held''); $limit = [datetime]::UtcNow.AddSeconds(60); while (-not [System.IO.File]::Exists($c.release) -and [datetime]::UtcNow -lt $limit) { Start-Sleep -Milliseconds 50 }; try { $m.ReleaseMutex() } catch {}; $m.Dispose()'
            $proc = Start-Process -FilePath (Get-Process -Id $PID).Path -ArgumentList '-NoProfile', '-EncodedCommand', ([Convert]::ToBase64String([System.Text.Encoding]::Unicode.GetBytes($childText))) -WindowStyle Hidden -PassThru
            $limit = [datetime]::UtcNow.AddSeconds(30)
            while (-not (Test-Path -LiteralPath $held) -and [datetime]::UtcNow -lt $limit) { Start-Sleep -Milliseconds 50 }
            try {
                (Test-Path -LiteralPath $held) | Should -Be $true
                $r = Invoke-ScanState $root $state
                $r.Code | Should -Be 2
                $r.Out | Should -Match '\(skipped . another scan holds the state file; flagged INCOMPLETE below\)'
                $r.Out | Should -Match 'INCOMPLETE SOURCE\s+transcripts, cron roster \(another scan holds the state file'
                # a roster that did not read must not print "no arming found"
                $r.Out | Should -Match 'roster: NOT READ this run \(another scan holds the state file\)'
                $r.Out | Should -Not -Match 'no cron armings found'
                $r.Out | Should -Not -Match 'distinct armings'
                [System.IO.File]::ReadAllText($state) | Should -Be $before
            } finally {
                [System.IO.File]::WriteAllText($release, 'go')
                $null = $proc.WaitForExit(15000)
            }
            $r3 = Invoke-ScanState $root $state
            $r3.Out | Should -Match 'roster: 1 distinct armings \| 1 workspace dirs \| 1 prompt roots'
            $r3.Code | Should -Be 0
        }

        It 'stops on either limit of the run budget - bytes read, or wall clock (lifted Test-RosterBudget)' {
            Invoke-Expression (Get-ScanFunction 'Test-RosterBudget')
            $script:rosterLeft = [long]10; $script:rosterDeadline = [datetime]::MaxValue
            (Test-RosterBudget) | Should -Be $false
            $script:rosterLeft = [long]0
            (Test-RosterBudget) | Should -Be $true
            $script:rosterLeft = [long]10; $script:rosterDeadline = [datetime]::UtcNow.AddSeconds(-1)
            (Test-RosterBudget) | Should -Be $true
        }

        It 'rebuilds from zero when the state file is unreadable and says so; without a state file the scan is stateless and writes nothing' {
            $root = New-ScanRoot
            New-Item -ItemType Directory (Join-Path $root 'ws-a') -Force | Out-Null
            $p = Join-Path $root 'ws-a\sess-1.jsonl'
            $state = Join-Path (Split-Path -Parent $root) 'state.json'
            Write-LfFile $p (@(New-PadLine 1) + (New-RosterLines ([datetime]::UtcNow.AddHours(-3)) 'call_aaaaaaaa' 'aaaaaaaa'))
            [System.IO.File]::WriteAllText($state, '{this is not json')

            $r = Invoke-ScanState $root $state
            $r.Out | Should -Match 'roster state: state file unreadable: rebuilt from zero'
            (Get-ScanLine $r.Out '  roster scan:') | Should -Match 'files 1 \(new 1, grown 0, unchanged 0, reset 0, gone 0\)'
            $r.Out | Should -Match 'roster: 1 distinct armings \| 1 workspace dirs \| 1 prompt roots'
            $r.Code | Should -Be 0
            $null = ConvertFrom-Json -InputObject ([System.IO.File]::ReadAllText($state))    # replaced by a valid state

            # the call without -StatePath (every other pin of this suite):
            # everything read, nothing written
            $plain = Invoke-Scan $root
            (Get-ScanLine $plain.Out '  roster scan:') | Should -Match 'roster scan: stateless full scan \| files 1 \(new 1, grown 0, unchanged 0, reset 0, gone 0\).*\| state none$'
            $plain.Out | Should -Match 'roster: 1 distinct armings \| 1 workspace dirs \| 1 prompt roots'
            $plain.Code | Should -Be 0
        }

        It 'ignores a state file that belongs to another ProjectsRoot and leaves it byte-identical' {
            $rootA = New-ScanRoot
            $rootB = New-ScanRoot
            New-Item -ItemType Directory (Join-Path $rootA 'ws-a'), (Join-Path $rootB 'ws-b') -Force | Out-Null
            $now = [datetime]::UtcNow
            Write-LfFile (Join-Path $rootA 'ws-a\sess-1.jsonl') (@(New-PadLine 1) + (New-RosterLines ($now.AddHours(-3)) 'call_aaaaaaaa' 'aaaaaaaa'))
            Write-LfFile (Join-Path $rootB 'ws-b\sess-9.jsonl') (@(New-PadLine 1) + (New-RosterLines ($now.AddHours(-3)) 'call_bbbbbbbb' 'bbbbbbbb' '23 */6' 'Harvest the pool beta:two (cron).'))
            $state = Join-Path (Split-Path -Parent $rootA) 'shared-state.json'
            $null = Invoke-ScanState $rootA $state
            $before = [System.IO.File]::ReadAllText($state)

            $b = Invoke-ScanState $rootB $state
            $b.Out | Should -Match 'roster state: state file belongs to another ProjectsRoot: ignored and left untouched'
            (Get-ScanLine $b.Out '  roster scan:') | Should -Match 'roster scan: stateless full scan \| files 1 \(new 1, grown 0, unchanged 0, reset 0, gone 0\).*\| state none$'
            $b.Out | Should -Match 'harvest the pool'
            $b.Code | Should -Be 0
            [System.IO.File]::ReadAllText($state) | Should -Be $before

            # and root A still finds its own state there
            $a2 = Invoke-ScanState $rootA $state
            (Get-ScanLine $a2.Out '  roster scan:') | Should -Match 'roster scan: incremental \| files 1 \(new 0, grown 0, unchanged 1, reset 0, gone 0\)'
        }
    }
}

Describe 'the scanner contains no actuator' {
    # Same shape and reasoning as the docker-events collector's guard (#192):
    # detecting is not acting. A scanner that "helpfully" kills the ghost it
    # finds is the #173 teardown-without-rebuild shape.
    BeforeAll {
        function Get-ActuatorOffenders([System.Management.Automation.Language.Ast]$Ast) {
            $offenders = @()
            foreach ($n in $Ast.FindAll({ param($x) $x -is [System.Management.Automation.Language.CommandAst] }, $true)) {
                $name = $n.GetCommandName()
                if ($name -match '^(Restart|Stop|Start|Remove|Register|Unregister|Set|Suspend|Disable)-') {
                    $offenders += ('{0}: {1}' -f $n.Extent.StartLineNumber, $name)
                }
                if ($n.Extent.Text -match 'docker\s+(stop|restart|kill|rm)\b') { $offenders += ('{0}: docker stop/restart/kill/rm' -f $n.Extent.StartLineNumber) }
                if ($n.Extent.Text -match '\btaskkill\b') { $offenders += ('{0}: taskkill' -f $n.Extent.StartLineNumber) }
                if ($n.Extent.Text -match 'schtasks\s+/(change|create|delete|end|run)') { $offenders += ('{0}: schtasks actuator' -f $n.Extent.StartLineNumber) }
                if ($n.Extent.Text -match '-Verb\s+RunAs') { $offenders += ('{0}: -Verb RunAs' -f $n.Extent.StartLineNumber) }
            }
            return $offenders
        }
    }

    It 'no Restart-*/Stop-*/Remove-* cmdlet, no docker/taskkill/schtasks actuator, no -Verb RunAs' {
        $path = Join-Path $PSScriptRoot '..\split-brain-scan.ps1'
        (Test-Path -LiteralPath $path) | Should -Be $true
        $tokens = $null; $errs = $null
        $ast = [System.Management.Automation.Language.Parser]::ParseFile($path, [ref]$tokens, [ref]$errs)
        $errs.Count | Should -Be 0
        $offenders = Get-ActuatorOffenders $ast
        $offenders | Should -BeNullOrEmpty
    }

    It 'the actuator detector actually detects (positive control)' {
        $bad = @'
Restart-Service claudish
Stop-Process -Id 1234
Start-Process powershell -Verb RunAs
Remove-Item D:\claudish-captures -Recurse
Register-ScheduledTask evil
docker restart claudish-proxy
docker stop claudish-proxy
taskkill /pid 500
schtasks /change /tn X /ru SYSTEM
'@
        $tokens = $null; $errs = $null
        $ast = [System.Management.Automation.Language.Parser]::ParseInput($bad, [ref]$tokens, [ref]$errs)
        $offenders = @(Get-ActuatorOffenders $ast)
        # one per offending line: Restart-Service, Stop-Process, Start-Process
        # (x2: cmdlet + RunAs), Remove-Item, Register-ScheduledTask,
        # docker restart, docker stop, taskkill, schtasks
        $offenders.Count | Should -BeGreaterOrEqual 9
        ($offenders -match 'Restart-Service').Count | Should -Be 1
        ($offenders -match 'taskkill').Count | Should -Be 1
        ($offenders -match 'schtasks actuator').Count | Should -Be 1
    }
}
