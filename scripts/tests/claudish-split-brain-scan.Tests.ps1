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

    function Invoke-Scan([string]$ProjectsRoot, [int]$ActiveMinutes = 30, [int]$StaleDays = 14, [string[]]$AliveRoles = @()) {
        $out = & $script:ScanPath -ProjectsRoot $ProjectsRoot -ActiveMinutes $ActiveMinutes -StaleDays $StaleDays -AliveRoles $AliveRoles 2>&1 | Out-String
        [pscustomobject]@{ Out = $out; Code = $LASTEXITCODE }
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
    function New-CronArmingLines([string]$tsIso, [string]$callId, [string]$cronId, [string]$cron, [string]$prompt) {
        @(
            ('{"type":"assistant","message":{"role":"assistant","content":[{"type":"tool_use","id":"' + $callId + '","name":"CronCreate","input":{"cron":"' + $cron + '","prompt":"' + $prompt + '"}}]},"wireToolInputs":{"' + $callId + '":{"cron":"' + $cron + '","prompt":"' + $prompt + '"}},"timestamp":"' + $tsIso + '"}'),
            ('{"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"' + $callId + '","content":"Scheduled recurring job ' + $cronId + ' (Every 6 hours at :07)."}]},"timestamp":"' + $tsIso + '","toolUseResult":{"id":"' + $cronId + '","humanSchedule":"Every 6 hours at :07","recurring":true,"durable":false}}')
        )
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
        It 'no INTRA-DIR for a lane''s dated one-shots already fired (#1507)' {
            $root = New-ScanRoot
            New-Item -ItemType Directory (Join-Path $root 'ws-oneshot') -Force | Out-Null
            $p = 'Cycle CONTINUE lane myia-ai-01:roo-extensions veille'
            $fire1 = (Get-Date).ToUniversalTime().AddHours(-20)
            $fire2 = $fire1.AddHours(6)
            $e1 = '{0} {1} {2} {3} *' -f $fire1.Minute, $fire1.Hour, $fire1.Day, $fire1.Month
            $e2 = '{0} {1} {2} {3} *' -f $fire2.Minute, $fire2.Hour, $fire2.Day, $fire2.Month
            New-CronTranscript (Join-Path $root 'ws-oneshot\s1.jsonl') @(
                (New-CronArmingLines ($fire1.AddHours(-3).ToString('o')) 'call_00_one111' 'a1b2c3d4' $e1 $p)
                (New-CronArmingLines ($fire2.AddHours(-3).ToString('o')) 'call_00_one222' 'e5f6a7b8' $e2 $p)
            )
            $r = Invoke-Scan $root
            $r.Out | Should -Match 'roster: 2 distinct armings'   # anti-vacuous: both read
            $r.Out | Should -Not -Match 'SESSION-ROSTER INTRA-DIR'
            $r.Code | Should -Be 0
        }

        # #1507 boundary — a one-shot whose fire time is still AHEAD is an
        # armed wake-up, not history: it keeps counting toward INTRA-DIR.
        It 'a dated one-shot still DUE at scan time keeps counting (#1507 boundary)' {
            $root = New-ScanRoot
            New-Item -ItemType Directory (Join-Path $root 'ws-due') -Force | Out-Null
            $p = 'Cycle CONTINUE lane myia-ai-01:roo-extensions relance'
            $fire = (Get-Date).ToUniversalTime().AddHours(6)
            $e1 = '{0} {1} {2} {3} *' -f $fire.Minute, $fire.Hour, $fire.Day, $fire.Month
            New-CronTranscript (Join-Path $root 'ws-due\s1.jsonl') @(
                (New-CronArmingLines ((Get-Date).ToUniversalTime().AddHours(-1).ToString('o')) 'call_00_due111' 'c0ffee01' $e1 $p)
                (New-CronArmingLines ((Get-Date).ToUniversalTime().AddHours(-2).ToString('o')) 'call_00_rec222' 'c0ffee02' '7 */6 * * *' $p)
            )
            $r = Invoke-Scan $root
            $r.Out | Should -Match 'WARN SESSION-ROSTER INTRA-DIR: prompt-root lane myia-ai-01:roo-extensions armed as 2 distinct cron ids'
            $r.Out | Should -Match 'c0ffee01 \('
            $r.Code | Should -Be 1
        }

        # A wildcard month/day is a RECURRING loop ("0 0 * * *" = every day at
        # midnight), never a dated one-shot: two ids for it stay the #1459
        # shape. The clock is fixed at midnight so a mutant that reads a
        # wildcard as "today" excludes the group at ANY run hour.
        It 'no one-shot exemption for a wildcard month/day (a daily loop stays INTRA-DIR)' {
            $root = New-ScanRoot
            New-Item -ItemType Directory (Join-Path $root 'ws-daily') -Force | Out-Null
            $p = 'Cycle CONTINUE lane myia-po-2025:coursia quotidien'
            New-CronTranscript (Join-Path $root 'ws-daily\s1.jsonl') @(
                (New-CronArmingLines ((Get-Date).ToUniversalTime().AddHours(-4).ToString('o')) 'call_00_day111' 'd00dfeed' '0 0 * * *' $p)
                (New-CronArmingLines ((Get-Date).ToUniversalTime().AddHours(-2).ToString('o')) 'call_00_day222' 'beefcafe' '0 0 * * *' $p)
            )
            $r = Invoke-Scan $root
            $r.Out | Should -Match 'WARN SESSION-ROSTER INTRA-DIR: prompt-root lane myia-po-2025:coursia armed as 2 distinct cron ids'
            $r.Code | Should -Be 1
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
