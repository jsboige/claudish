<#
    Pester 5/6 suite for the session-watch organ (jsboige/claudish#362, CR 07/10 B1/B2).

    Run:  bun run test:scripts        (pwsh 7)
          bun run test:scripts:win51  (Windows PowerShell 5.1 — what the task runs)

    WHY THIS EXISTS
    ---------------
    The organ can KILL processes. Before its silence or its journal can mean anything,
    the two load-bearing guards must be pinned (CR B2):

      (a) consent file absent -> 'kill-blocked-no-consent', ZERO Stop-Process calls —
          the detector-first default is the safety property of the whole organ;
      (b) B1: a session_id-less line with consent PRESENT and -DryRun ABSENT must
          journal 'skip-unattributed' and kill NOTHING. Pre-B1 this was the latent
          kill-everything path: [regex]::Escape('') matches every CommandLine, so the
          relecteur's fixture bound BOTH fixture PIDs;
      (c) the rogue-schtasks detector journals the task NAME only — a /TR carrying a
          credential-shaped secret never enters the journal (docker-events #192 class);
      (d) the PS 5.1 array unroll (7694ed55): an UNCHANGED 8-id catalog must yield
          new=0 gone=0 (the pre-fix shape was new-model x8 + model-gone x1), with a
          positive control so the pin cannot pass vacuously (a 9th id MUST surface);
      (e) #1639 (10/12: 54 piled-up ticks and 11 GB on po-2025): ONE tick at a time —
          a tick that finds the run mutex held journals 'skipped' and does nothing,
          a tick that takes an ABANDONED mutex journals 'run-recovered'; and every
          external step is BOUNDED — a step still running at its limit is killed
          with its whole process tree and journaled 'timeout', the tick goes on and
          closes with one 'tick-duration' line (timeouts=N). The pile-up had two
          independent causes and both are pinned: the unbounded wait, and the
          overlap.
      (f) #1639, found by the first red pin and measured 2026-12-11: a bounded
          child gets NO stdin. cmd.exe started without /C never runs the batch
          file it is given: it opens an interactive prompt and sits there for
          as long as the pipe stays open — the first draft held that stand-in
          to its 120 s limit (0.16 s once the pipe is closed on the tick's
          side). The stand-in was wrong for a scan as well, so the other pins
          of the real path run a real interpreter.
      (g) #1664 (the review of #1659): guards that HELD on the head and that
          no test killed. A step that ends on a non-zero exit - the schtasks
          body, the scan child behind the real bounded path - must leave an
          'error' line naming that code: without it a failed detector reads
          as "nothing found". And a tick started on its own code page gets a
          native command's output decoded on THAT page (Get-SeamCommand's
          prelude): an accented task name reaches the journal intact.

    INVOCATION SHAPE
    -----------------
    The script ends with `exit 0`, so each pin runs it as a CHILD process — the same
    shape the scheduled task uses — under the SAME interpreter as the suite (5.1 suite
    tests 5.1 behavior). All injectable seams (-RunScan/-GetProcesses/-StopProcess/
    -GetSchTasks/-FetchCatalog, CR B2) are passed as literal scriptblock text through
    -Command; the fixtures themselves ride files under $env:WATCH_SB (the sandbox home
    the child inherits), so no per-test quoting is involved anywhere.
#>

BeforeAll {
    $script:WatchPath = Join-Path $PSScriptRoot '..\session-watch.ps1'
    (Test-Path -LiteralPath $script:WatchPath) | Should -Be $true

    # Same interpreter as the suite (5.1 suite -> 5.1 child — the divergence under pin).
    $script:ChildExe = (Get-Process -Id $PID).Path
    # cmd.exe stands behind the REAL bounded scan path for ONE pin (#1639):
    # started without /C it opens an interactive prompt and never runs the
    # batch file it is given (measured 11/12 under both interpreters) — the
    # shape of a child that waits on its input.
    $script:CmdExe = Join-Path $env:SystemRoot 'System32\cmd.exe'
    # A real interpreter for the other pins of that path (#1639): the suite's
    # own PowerShell stands for python, a .ps1 for the scan script.
    $script:ScanExe = $script:ChildExe

    # Constant fixture-seam scriptblocks: they only read files under $env:WATCH_SB.
    # NO double quotes anywhere in these (or in $inner): a 5.1 PARENT re-quotes native
    # arguments and silently EATS embedded " chars on the way to the child — measured
    # 07/10 ("stops.log" reached the child as bare stops.log, parse error at col 729;
    # the same string from a pwsh 7 parent passed clean). Single quotes + [char]10 are
    # invisible to the native command-line parser under BOTH parents.
    $script:SeamScan      = "{ param(`$p,`$s,`$h) Get-Content -Raw (Join-Path `$env:WATCH_SB 'scan-output.json') }"
    $script:SeamProcs     = "{ @(Get-Content -Raw (Join-Path `$env:WATCH_SB 'procs.json') | ConvertFrom-Json) }"
    $script:SeamStop      = "{ param(`$ProcessId) [IO.File]::AppendAllText((Join-Path `$env:WATCH_SB 'stops.log'), (`$ProcessId + [char]10)) }"
    $script:SeamSchTasks  = "{ Get-Content (Join-Path `$env:WATCH_SB 'schtasks.csv') }"
    $script:SeamCatalog   = "{ param(`$u,`$k) Get-Content -Raw (Join-Path `$env:WATCH_SB 'catalog.json') | ConvertFrom-Json }"
    # #1639. A step body that never returns until a file tells it to (the
    # first tick of the mutex pin holds the run through it).
    $script:SeamHoldUntilReleased = "{ [IO.File]::WriteAllText((Join-Path `$env:WATCH_SB 'entered'), '1'); while (-not (Test-Path (Join-Path `$env:WATCH_SB 'release'))) { Start-Sleep -Milliseconds 100 } }"
    # A step body that hangs AND leaves a grandchild behind (its pid in
    # GC.PID, replaced per step): the hang is killed tree-wide or not at all.
    $script:SeamHangGrandchild  = "{ `$g = Start-Process -FilePath (Get-Process -Id `$PID).Path -ArgumentList '-NoProfile','-Command','Start-Sleep -Seconds 600' -PassThru -WindowStyle Hidden; [IO.File]::WriteAllText((Join-Path `$env:WATCH_SB 'GC.PID'), ('' + `$g.Id)); Start-Sleep -Seconds 600 }"
    $script:SeamFiveLines       = "{ 'line one'; 'line two'; 'line three'; 'line four'; 'line five' }"

    function New-WatchSandbox {
        $dir = Join-Path $env:TEMP ("sw-test-" + [guid]::NewGuid().ToString('N'))
        New-Item -ItemType Directory $dir -Force | Out-Null
        return $dir
    }

    function Write-SandboxFile([string]$Sandbox, [string]$Name, [string]$Content) {
        [IO.File]::WriteAllText((Join-Path $Sandbox $Name), $Content, (New-Object System.Text.UTF8Encoding($false)))
    }

    # The scan script stand-in (#1639): the tick hands it --hours N --top 12
    # --json the way it hands them to python's script; the body ignores them.
    # Single quotes only in $Body (a 5.1 parent eats double quotes, see above).
    function Write-ScanStandIn([string]$Sandbox, [string]$Body) {
        Write-SandboxFile $Sandbox 'scan.ps1' ("param([Parameter(ValueFromRemainingArguments = `$true)] `$Rest)`r`n" + $Body + "`r`n")
    }

    function New-ScanSession([string]$Sid, [int]$Sol, [int]$Sonnet, [int]$Total, [string[]]$ExtraFlags = @(), [string]$SonnetId = 'claude-sonnet-5') {
        $flags = @('OPENAI-SHAPED') + $ExtraFlags
        $models = [ordered]@{ 'gpt-6-sol' = $Sol }
        $models[$SonnetId] = $Sonnet
        [ordered]@{
            session_id = $Sid
            machine    = $env:COMPUTERNAME.ToLower()
            requests   = $Total
            last       = (Get-Date).ToUniversalTime().ToString('o')
            models     = $models
            flags      = $flags
        }
    }

    function ScanJson([object[]]$Sessions) {
        @{ sessions = @($Sessions) } | ConvertTo-Json -Depth 6 -Compress
    }

    # The command a tick runs as (the SAME text for the synchronous
    # Invoke-Watch and the background Start-Watch of the mutex pins).
    function Get-WatchInner([string]$Sandbox, [string]$HubConfig = '', [string]$ProjectsRoot = '', [switch]$NoScanSeam,
                            [string]$ExemptProjectPattern = '^d--dev-alpha-lane(--|$)', [string]$Extra = '',
                            [string]$SchTasksSeam = '', [string]$SplitBrainSeam = '',
                            [string]$ScanScript = '', [string]$PythonExe = '', [string]$RepoScripts = '') {
        # Child = production shape (task runs powershell.exe -File); seams + sandbox
        # ride -Command / the inherited environment. -RepoScripts points at an empty
        # dir (split-brain hook off), -HubConfig at a non-existent path (catalog skip,
        # except the catalog pin which provides its own fixture home).
        # -ProjectsRoot plants workspace identity in the sandbox (B3); -NoScanSeam
        # omits the -RunScan injection so the real scan-skip path is exercised (N2).
        # -ExemptProjectPattern is ALWAYS passed (Q85: seat config, synthetic here) —
        # explicit '' pins the unset frontier (kill unreachable), the default
        # synthetic frontier covers the exempt fixtures without ever naming a real
        # workspace folder in this repo.
        # #1639: -SchTasksSeam/-SplitBrainSeam REPLACE/ADD a step body (a seam may
        # hang on purpose), -ScanScript/-PythonExe stand a fake interpreter and
        # script behind the REAL bounded scan path (-NoScanSeam), -Extra carries the
        # three -...TimeoutSec bounds, -RepoScripts a stand-in split-brain-scan.ps1
        # behind the REAL bounded hook.
        if (-not $HubConfig) { $HubConfig = "$Sandbox\no-hub-config.json" }
        if (-not $ScanScript) { $ScanScript = "$Sandbox\scan.py" }
        if (-not $SchTasksSeam) { $SchTasksSeam = $script:SeamSchTasks }
        if (-not $RepoScripts) { $RepoScripts = $Sandbox }
        $inner = "& '$($script:WatchPath)' -ClaudishHome '$Sandbox'" +
            " -ScanScript '$ScanScript'"
        if ($PythonExe) { $inner += " -PythonExe '$PythonExe'" }
        $inner += " -HubConfig '$HubConfig'"
        if (-not $NoScanSeam) { $inner += " -RunScan $script:SeamScan" }
        if ($ProjectsRoot) { $inner += " -ProjectsRoot '$ProjectsRoot'" }
        $inner += " -ExemptProjectPattern '$ExemptProjectPattern'"
        $inner += " -RepoScripts '$RepoScripts' -GetProcesses $script:SeamProcs" +
            " -StopProcess $script:SeamStop -GetSchTasks $SchTasksSeam -FetchCatalog $script:SeamCatalog"
        if ($SplitBrainSeam) { $inner += " -RunSplitBrain $SplitBrainSeam" }
        if ($Extra) { $inner += ' ' + $Extra }
        return $inner
    }

    function Invoke-Watch([string]$Sandbox, [string]$HubConfig = '', [string]$ProjectsRoot = '', [switch]$NoScanSeam,
                          [string]$ExemptProjectPattern = '^d--dev-alpha-lane(--|$)', [string]$Extra = '',
                          [string]$SchTasksSeam = '', [string]$SplitBrainSeam = '',
                          [string]$ScanScript = '', [string]$PythonExe = '', [string]$RepoScripts = '') {
        $inner = Get-WatchInner $Sandbox $HubConfig $ProjectsRoot -NoScanSeam:$NoScanSeam -ExemptProjectPattern $ExemptProjectPattern -Extra $Extra -SchTasksSeam $SchTasksSeam -SplitBrainSeam $SplitBrainSeam -ScanScript $ScanScript -PythonExe $PythonExe -RepoScripts $RepoScripts
        $prev = $env:WATCH_SB
        $env:WATCH_SB = $Sandbox
        try {
            $out = & $script:ChildExe -NoProfile -ExecutionPolicy Bypass -Command $inner 2>&1 | Out-String
        } finally {
            if ($null -ne $prev) { $env:WATCH_SB = $prev } else { Remove-Item Env:WATCH_SB -ErrorAction SilentlyContinue }
        }
        [pscustomobject]@{ Out = $out; Code = $LASTEXITCODE }
    }

    # A tick started in the BACKGROUND (#1639 mutex pins: a second tick must
    # arrive while the first still runs). -EncodedCommand: the command text
    # reaches the child untouched, whatever quotes it carries.
    function Start-Watch([string]$Sandbox, [string]$Inner) {
        $prev = $env:WATCH_SB
        $env:WATCH_SB = $Sandbox
        try {
            $enc = [Convert]::ToBase64String([System.Text.Encoding]::Unicode.GetBytes($Inner))
            $p = Start-Process -FilePath $script:ChildExe -ArgumentList '-NoProfile', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', $enc -PassThru -WindowStyle Hidden
            $null = $p.Handle    # kept, so the exit code is readable once it ends
        } finally {
            if ($null -ne $prev) { $env:WATCH_SB = $prev } else { Remove-Item Env:WATCH_SB -ErrorAction SilentlyContinue }
        }
        return $p
    }

    # A tick on its OWN console, put on a given code page before it starts
    # (#1639): the stand-in for a seat whose console is not UTF-8. Waits for it.
    function Invoke-WatchOnCodePage([string]$Sandbox, [string]$Inner, [int]$CodePage, [int]$TimeoutSec = 120) {
        $prev = $env:WATCH_SB
        $env:WATCH_SB = $Sandbox
        try {
            $text = '[Console]::OutputEncoding = [System.Text.Encoding]::GetEncoding(' + $CodePage + '); ' + $Inner
            $enc = [Convert]::ToBase64String([System.Text.Encoding]::Unicode.GetBytes($text))
            $p = Start-Process -FilePath $script:ChildExe -ArgumentList '-NoProfile', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', $enc -PassThru -WindowStyle Hidden
        } finally {
            if ($null -ne $prev) { $env:WATCH_SB = $prev } else { Remove-Item Env:WATCH_SB -ErrorAction SilentlyContinue }
        }
        $null = $p.WaitForExit($TimeoutSec * 1000)
        $code = -1
        if ($p.HasExited) { $code = $p.ExitCode }
        return [pscustomobject]@{ Exited = $p.HasExited; Code = $code }
    }

    # B3 (CR 08/10): plant one transcript <sid8>-session.jsonl under a project dir
    # inside a sandbox projects root, so workspace identity is establishable without
    # touching the real ~/.claude\projects.
    function New-ProjectTranscript([string]$ProjectsRoot, [string]$ProjectDir, [string]$Sid8) {
        $dir = Join-Path $ProjectsRoot $ProjectDir
        New-Item -ItemType Directory $dir -Force | Out-Null
        New-Item -ItemType File (Join-Path $dir ($Sid8 + '-session.jsonl')) -Force | Out-Null
    }

    # B3 (CR 08/10): the most kill-permissive state the organ can be in — sol-dominant
    # session, consent file present, dry-run off, one positively-bound process —
    # parameterized by whether/where a transcript plants the workspace identity.
    # (Defined HERE, not in the Describe: Pester 6 runs each It in a new scope.)
    function New-ArmedSandbox([string]$Sid, [string]$ProjectDir) {
        $sb = New-WatchSandbox; $script:Sandboxes += $sb
        Initialize-BenignFixtures $sb
        Write-SandboxFile $sb 'scan-output.json' (ScanJson @(New-ScanSession $Sid 90 10 100))
        Write-SandboxFile $sb 'procs.json' (@(@{ ProcessId = 4242; CommandLine = 'claude.exe --session ' + $Sid.Substring(0, 8) }) | ConvertTo-Json -Compress)
        New-Item -ItemType File (Join-Path $sb 'session-watch.kill.enabled') -Force | Out-Null
        $pr = Join-Path $sb 'projects'
        New-Item -ItemType Directory $pr -Force | Out-Null
        if ($ProjectDir) { New-ProjectTranscript $pr $ProjectDir $Sid.Substring(0, 8) }
        return @{ Sb = $sb; Pr = $pr }
    }

    function Get-Journal([string]$Sandbox) {
        $jp = Join-Path $Sandbox 'session-watch.log'
        if (-not (Test-Path $jp)) { return @() }
        # NDJSON: one JSON object per line — parse per line (a -Raw multi-doc blob
        # throws "Additional text encountered"; the ForEach unroll keeps 5.1 flat).
        @((Get-Content $jp) | Where-Object { $_ -match '\S' } | ForEach-Object { $_ | ConvertFrom-Json })
    }

    function Get-StopCount([string]$Sandbox) {
        $sp = Join-Path $Sandbox 'stops.log'
        if (-not (Test-Path $sp)) { return 0 }
        @((Get-Content $sp) | Where-Object { $_ -match '\S' }).Count
    }

    # Benign defaults so every pin shares one harness: empty scan, no processes,
    # only the CSV header (no rogue task), empty catalog.
    function Initialize-BenignFixtures([string]$Sandbox) {
        Write-SandboxFile $Sandbox 'scan-output.json' (ScanJson @())
        Write-SandboxFile $Sandbox 'procs.json' '[]'
        Write-SandboxFile $Sandbox 'schtasks.csv' '"HostName","TaskName"'
        Write-SandboxFile $Sandbox 'catalog.json' '{"data":[]}'
    }

    $script:Sandboxes = @()
    AfterAll {
        foreach ($d in $script:Sandboxes) { Remove-Item $d -Recurse -Force -ErrorAction SilentlyContinue }
    }
}

Describe 'session-watch consent guard (CR B2-a)' {
    It 'consent absent -> kill-blocked-no-consent, zero Stop-Process (a qualified target never dies on a detector-only tick)' {
        $sb = New-WatchSandbox; $script:Sandboxes += $sb
        Initialize-BenignFixtures $sb
        Write-SandboxFile $sb 'scan-output.json' (ScanJson @(New-ScanSession 'a1b2c3d4-0000-0000-0000-000000000000' 90 10 100))
        # one live-looking claude.exe the kill path WOULD have bound
        Write-SandboxFile $sb 'procs.json' (@(@{ ProcessId = 4242; CommandLine = 'claude.exe --session a1b2c3d4' }) | ConvertTo-Json -Compress)
        # consent file deliberately ABSENT
        # B3: identity must be ESTABLISHABLE to reach the consent branch at all —
        # an unknown-identity session short-circuits to no-workspace-identity before it.
        $pr = Join-Path $sb 'projects'
        New-ProjectTranscript $pr 'd--dev-rogue-lane' 'a1b2c3d4'

        $r = Invoke-Watch $sb -ProjectsRoot $pr
        $r.Code | Should -Be 0 -Because "child must exit clean; child output was: [$($r.Out)]"
        $kinds = @(Get-Journal $sb | ForEach-Object { $_.kind })
        $kinds | Should -Contain 'kill-blocked-no-consent'
        $kinds | Should -Not -Contain 'killed'
        $kinds | Should -Not -Contain 'dryrun-kill'
        Get-StopCount $sb | Should -Be 0
    }
}

Describe 'session-watch unattributed guard (CR B1)' {
    It 'session_id empty, consent PRESENT, -DryRun absent -> skip-unattributed, zero kills even with bound-looking processes' {
        $sb = New-WatchSandbox; $script:Sandboxes += $sb
        Initialize-BenignFixtures $sb
        Write-SandboxFile $sb 'scan-output.json' (ScanJson @(New-ScanSession '' 90 10 100))
        # the pre-B1 trap: two PIDs, an empty regex "binds" both
        Write-SandboxFile $sb 'procs.json' (@(
            @{ ProcessId = 111; CommandLine = 'claude.exe --print' },
            @{ ProcessId = 222; CommandLine = 'claude.exe --continue' }
        ) | ConvertTo-Json -Compress)
        New-Item -ItemType File (Join-Path $sb 'session-watch.kill.enabled') -Force | Out-Null

        $r = Invoke-Watch $sb
        $r.Code | Should -Be 0 -Because "child must exit clean; child output was: [$($r.Out)]"
        $kinds = @(Get-Journal $sb | ForEach-Object { $_.kind })
        $kinds | Should -Contain 'skip-unattributed'
        $kinds | Should -Not -Contain 'killed'
        $kinds | Should -Not -Contain 'dryrun-kill'
        $kinds | Should -Not -Contain 'kill-blocked-no-consent'   # never reached the consent path
        Get-StopCount $sb | Should -Be 0
    }

    It 'session_id 7 chars (below the 8-char floor) -> same refusal' {
        $sb = New-WatchSandbox; $script:Sandboxes += $sb
        Initialize-BenignFixtures $sb
        Write-SandboxFile $sb 'scan-output.json' (ScanJson @(New-ScanSession 'abc1234' 90 10 100))
        New-Item -ItemType File (Join-Path $sb 'session-watch.kill.enabled') -Force | Out-Null

        $r = Invoke-Watch $sb
        $r.Code | Should -Be 0 -Because "child must exit clean; child output was: [$($r.Out)]"
        $kinds = @(Get-Journal $sb | ForEach-Object { $_.kind })
        $kinds | Should -Contain 'skip-unattributed'
        Get-StopCount $sb | Should -Be 0
    }
}

Describe 'session-watch rogue-schtasks name-only journal (CR B2-c)' {
    It 'a rogue action journals task=NAME only — a credential-shaped /TR secret never enters the journal' {
        $sb = New-WatchSandbox; $script:Sandboxes += $sb
        Initialize-BenignFixtures $sb
        $secret = 'sk-ant-PESTER-SECRET-DO-NOT-JOURNAL'
        # CSV /V: HostName first, TaskName second; the action column carries claude.exe,
        # the "Task To Run" column carries the secret (the exact #192 leak shape).
        Write-SandboxFile $sb 'schtasks.csv' (
            '"HostName","TaskName"' + "`n" +
            '"' + $env:COMPUTERNAME + '","\Microsoft\Windows\FakeCare","claude.exe /coordinate","","N/A"' + "`n" +
            '"' + $env:COMPUTERNAME + '","\RogueAgent","powershell.exe -Command claude.exe --print /continue","' + $secret + '","N/A"'
        )

        $r = Invoke-Watch $sb
        $r.Code | Should -Be 0 -Because "child must exit clean; child output was: [$($r.Out)]"
        $rogue = @(Get-Journal $sb | Where-Object { $_.kind -eq 'rogue-schtasks' })
        $rogue.Count | Should -Be 1
        $rogue[0].detail | Should -BeLike '*task=\RogueAgent*'
        $rogue[0].detail | Should -Not -BeLike '*Microsoft*'      # the \Microsoft\ row stays excluded
        (Get-Content (Join-Path $sb 'session-watch.log') -Raw) | Should -Not -BeLike "*$secret*"
    }
}

Describe 'session-watch catalog unroll (CR B2-d, PS 5.1 vs 7)' {
    It 'unchanged 8-id catalog -> new=0 gone=0 (the pre-7694ed55 shape was new x8 + gone x1)' {
        $sb = New-WatchSandbox; $script:Sandboxes += $sb
        Initialize-BenignFixtures $sb
        $ids = 1..8 | ForEach-Object { 'MiniMax-M{0}' -f $_ }
        $catalog = @{ data = @($ids | ForEach-Object { @{ id = $_ } }) } | ConvertTo-Json -Depth 4 -Compress
        Write-SandboxFile $sb 'catalog.json' $catalog
        # seed the baseline with the SAME 8 ids (written the way the organ writes it)
        Write-SandboxFile $sb 'session-watch-models.baseline.json' ($ids | ConvertTo-Json -Compress)
        # the catalog pin needs a real HubConfig shape: apiKeys.MINIMAX_CODING_API_KEY present
        Write-SandboxFile $sb 'hub-config.json' '{"apiKeys":{"MINIMAX_CODING_API_KEY":"test-key"}}'

        $r = Invoke-Watch $sb -HubConfig "$sb\hub-config.json"
        $r.Code | Should -Be 0 -Because "child must exit clean; child output was: [$($r.Out)]"
        $kinds = @(Get-Journal $sb | ForEach-Object { $_.kind })
        $kinds | Should -Not -Contain 'new-model'
        $kinds | Should -Not -Contain 'model-gone'
    }

    It 'positive control: a 9th id MUST surface as new-model (the pin can detect, not just pass)' {
        $sb = New-WatchSandbox; $script:Sandboxes += $sb
        Initialize-BenignFixtures $sb
        $ids = 1..8 | ForEach-Object { 'MiniMax-M{0}' -f $_ }
        Write-SandboxFile $sb 'session-watch-models.baseline.json' ($ids | ConvertTo-Json -Compress)
        $catalogIds = $ids + 'MiniMax-M3.1-Flash'
        Write-SandboxFile $sb 'catalog.json' (@{ data = @($catalogIds | ForEach-Object { @{ id = $_ } }) } | ConvertTo-Json -Depth 4 -Compress)
        Write-SandboxFile $sb 'hub-config.json' '{"apiKeys":{"MINIMAX_CODING_API_KEY":"test-key"}}'

        $r = Invoke-Watch $sb -HubConfig "$sb\hub-config.json"
        $r.Code | Should -Be 0 -Because "child must exit clean; child output was: [$($r.Out)]"
        $new = @(Get-Journal $sb | Where-Object { $_.kind -eq 'new-model' })
        $new.Count | Should -Be 1
        $new[0].detail | Should -BeLike '*MiniMax-M3.1-Flash*'
    }
}

Describe 'session-watch workspace frontier (CR B3)' {
    # The reviewer's pin list, on synthetic folder names (Q85): main checkout,
    # worktree, and unknown identity — each with consent PRESENT and a process
    # positively bound — must yield ZERO StopProcess; a session outside the
    # protected scope under the same conditions is the positive control (it
    # MUST die). The exempt frontier itself is seat config, passed by
    # Invoke-Watch as '^d--dev-alpha-lane(--|$)'.
    # (New-ArmedSandbox lives in the BeforeAll — Pester 6 scope isolation.)

    It 'MAIN exempt checkout: consent present, process positively bound -> exempt, ZERO StopProcess' {
        $f = New-ArmedSandbox 'aaaac2d4-0000-0000-0000-000000000001' 'd--dev-alpha-lane'
        $r = Invoke-Watch $f.Sb -ProjectsRoot $f.Pr
        $r.Code | Should -Be 0 -Because "child must exit clean; child output was: [$($r.Out)]"
        $kinds = @(Get-Journal $f.Sb | ForEach-Object { $_.kind })
        $kinds | Should -Contain 'exempt'
        $kinds | Should -Not -Contain 'killed'
        $kinds | Should -Not -Contain 'dryrun-kill'
        $kinds | Should -Not -Contain 'no-workspace-identity'
        Get-StopCount $f.Sb | Should -Be 0
    }

    It 'EXEMPT WORKTREE (capital-D project dir, the reviewer-named shape): same exemption, ZERO StopProcess' {
        $f = New-ArmedSandbox 'bbbac2d4-0000-0000-0000-000000000002' 'D--dev-alpha-lane--claude-worktrees-smartgrid-risk-17083'
        $r = Invoke-Watch $f.Sb -ProjectsRoot $f.Pr
        $r.Code | Should -Be 0 -Because "child must exit clean; child output was: [$($r.Out)]"
        $kinds = @(Get-Journal $f.Sb | ForEach-Object { $_.kind })
        $kinds | Should -Contain 'exempt'
        Get-StopCount $f.Sb | Should -Be 0
        (Get-Journal $f.Sb | Where-Object kind -eq 'exempt')[0].detail | Should -BeLike '*smartgrid-risk-17083*'
    }

    It 'near-miss repo d--dev-alpha-lane0 (shares the prefix, is NOT the exempt workspace): positive control — consent + binding DO kill' {
        $f = New-ArmedSandbox 'cccc42d4-0000-0000-0000-000000000003' 'd--dev-alpha-lane0'
        $r = Invoke-Watch $f.Sb -ProjectsRoot $f.Pr
        $r.Code | Should -Be 0 -Because "child must exit clean; child output was: [$($r.Out)]"
        $kinds = @(Get-Journal $f.Sb | ForEach-Object { $_.kind })
        $kinds | Should -Not -Contain 'exempt'      # a permissive contains would have exempted it
        $kinds | Should -Contain 'killed'
        Get-StopCount $f.Sb | Should -Be 1
    }

    It 'exempt pattern UNSET: identity-established session never reaches ANY dominance branch — exempt-pattern-unset, ZERO StopProcess (Q85 safe default)' {
        $f = New-ArmedSandbox 'e555c2d4-0000-0000-0000-000000000005' 'd--dev-alpha-lane'
        $r = Invoke-Watch $f.Sb -ProjectsRoot $f.Pr -ExemptProjectPattern ''
        $r.Code | Should -Be 0 -Because "child must exit clean; child output was: [$($r.Out)]"
        $kinds = @(Get-Journal $f.Sb | ForEach-Object { $_.kind })
        $kinds | Should -Contain 'exempt-pattern-unset'
        $kinds | Should -Not -Contain 'exempt'
        $kinds | Should -Not -Contain 'killed'
        $kinds | Should -Not -Contain 'sol-majority'
        Get-StopCount $f.Sb | Should -Be 0
    }

    It 'workspace identity UNESTABLISHED (transcript under no project dir): consent present, process positively bound -> no-workspace-identity, ZERO StopProcess' {
        $f = New-ArmedSandbox 'dddd72d4-0000-0000-0000-000000000004' ''   # no transcript planted
        $r = Invoke-Watch $f.Sb -ProjectsRoot $f.Pr
        $r.Code | Should -Be 0 -Because "child must exit clean; child output was: [$($r.Out)]"
        $kinds = @(Get-Journal $f.Sb | ForEach-Object { $_.kind })
        $kinds | Should -Contain 'no-workspace-identity'
        $kinds | Should -Not -Contain 'killed'
        $kinds | Should -Not -Contain 'dryrun-kill'
        $kinds | Should -Not -Contain 'kill-blocked-no-consent'   # consent was present — refusal came from identity, not the file
        Get-StopCount $f.Sb | Should -Be 0
    }
}

Describe 'session-watch scan-skip reachable (CR N2)' {
    It 'NO -RunScan injection + absent scan script -> scan-skip journaled (not error): the dead wiring is live' {
        $sb = New-WatchSandbox; $script:Sandboxes += $sb
        Initialize-BenignFixtures $sb
        # scan.py is deliberately NOT written — only scan-output.json is, and the
        # seam that reads it is omitted, so the child must take the real path.
        $r = Invoke-Watch $sb -NoScanSeam
        $r.Code | Should -Be 0 -Because "child must exit clean; child output was: [$($r.Out)]"
        $kinds = @(Get-Journal $sb | ForEach-Object { $_.kind })
        $kinds | Should -Contain 'scan-skip'
        $kinds | Should -Not -Contain 'error'      # the pre-N2 shape: default installer made scan-skip unreachable
    }
}

Describe 'session-watch sonnet count keys on the role, not the claude- prefix (#555)' {
    # Since #555 the fleet's settings name bare roles: a session's requested ids
    # read `sonnet`, not `claude-sonnet-*`. Both spellings must land in the same
    # verdict. Consent is absent (detector only), identity is established.
    # Mutation: restore the `-like 'claude-sonnet*'` test => the bare case journals
    # 'sol-minority' instead and goes red.
    It '<SonnetId> x60 of 100 -> sonnet-majority, zero kills' -ForEach @(
        @{ SonnetId = 'sonnet'; Sid = 'eeee5551-0000-0000-0000-000000000001' }
        @{ SonnetId = 'claude-sonnet-5-5'; Sid = 'eeee5552-0000-0000-0000-000000000002' }
    ) {
        $sb = New-WatchSandbox; $script:Sandboxes += $sb
        Initialize-BenignFixtures $sb
        Write-SandboxFile $sb 'scan-output.json' (ScanJson @(New-ScanSession $Sid 40 60 100 -SonnetId $SonnetId))
        $pr = Join-Path $sb 'projects'
        New-ProjectTranscript $pr 'd--dev-some-lane' $Sid.Substring(0, 8)

        $r = Invoke-Watch $sb -ProjectsRoot $pr
        $r.Code | Should -Be 0 -Because "child must exit clean; child output was: [$($r.Out)]"
        $kinds = @(Get-Journal $sb | ForEach-Object { $_.kind })
        $kinds | Should -Contain 'sonnet-majority'
        $kinds | Should -Not -Contain 'sol-minority'
        Get-StopCount $sb | Should -Be 0
    }
}

Describe 'session-watch exit discipline' {
    It 'scan fixture absent seams still exit 0 (a crashed tick is worse than a skipped one)' {
        $sb = New-WatchSandbox; $script:Sandboxes += $sb
        Initialize-BenignFixtures $sb
        $r = Invoke-Watch $sb
        $r.Code | Should -Be 0 -Because "child must exit clean; child output was: [$($r.Out)]"
    }
}

Describe 'session-watch one run at a time, bounded steps (#1639)' {
    # The two causes of the 10/12 pile-up (54 ticks and 11 GB on po-2025),
    # each behind a pin. Times are real: a limit is killed at its limit, a
    # held mutex is held by a tick that is still running. Nothing here waits
    # longer than the limit it pins, plus the children's start-up. The
    # tree-kill pin alone gives its bodies 8 s: they must have started a
    # grandchild before the limit falls, and 2 s did not hold when the two
    # interpreters ran in parallel on one seat (measured 11/12).

    It 'a second tick that finds the run mutex held journals skipped and does NOTHING (no tick-duration); the release is proven by a tick that runs again' {
        $sb = New-WatchSandbox; $script:Sandboxes += $sb
        Initialize-BenignFixtures $sb
        # tick A holds the run inside its split-brain step until a file says go
        $a = Start-Watch $sb (Get-WatchInner $sb -SplitBrainSeam $script:SeamHoldUntilReleased -Extra '-SplitBrainTimeoutSec 90')
        try {
            $entered = Join-Path $sb 'entered'
            $limit = [datetime]::UtcNow.AddSeconds(60)
            while (-not (Test-Path $entered) -and [datetime]::UtcNow -lt $limit) { Start-Sleep -Milliseconds 100 }
            (Test-Path $entered) | Should -Be $true

            # tick B arrives while A holds the mutex — and comes back AT ONCE.
            # A tick that WAITS for the previous one is the pile-up under
            # another name: without this bound a `WaitOne(45000)` survived the
            # bench (11/12). A wait shorter than the bound is not the pile-up.
            $swB = [System.Diagnostics.Stopwatch]::StartNew()
            $b = Invoke-Watch $sb
            $swB.Stop()
            $b.Code | Should -Be 0 -Because "child must exit clean; child output was: [$($b.Out)]"
            $swB.Elapsed.TotalSeconds | Should -BeLessThan 20
            $kb = @(Get-Journal $sb)
            (@($kb | Where-Object { $_.kind -eq 'skipped' })).Count | Should -Be 1
            (@($kb | Where-Object { $_.kind -eq 'tick-duration' })).Count | Should -Be 0    # A has not closed, B did not run
            (@($kb | Where-Object { $_.kind -eq 'catalog-skip' })).Count | Should -Be 1     # A's own steps only
            (@($kb | Where-Object { $_.kind -eq 'skipped' })[0].detail) | Should -BeLike 'previous run active: the run mutex is held, this tick did nothing*'

            [IO.File]::WriteAllText((Join-Path $sb 'release'), 'go')
            $null = $a.WaitForExit(60000)
            $a.HasExited | Should -Be $true
        } finally {
            if (-not $a.HasExited) {
                [IO.File]::WriteAllText((Join-Path $sb 'release'), 'go')
                $null = $a.WaitForExit(30000)
            }
        }
        $kinds = @(Get-Journal $sb | ForEach-Object { $_.kind })
        (@($kinds | Where-Object { $_ -eq 'skipped' })).Count | Should -Be 1
        (@($kinds | Where-Object { $_ -eq 'tick-duration' })).Count | Should -Be 1

        # the mutex went back with A: a third tick runs
        $c = Invoke-Watch $sb
        $c.Code | Should -Be 0 -Because "child must exit clean; child output was: [$($c.Out)]"
        $kinds = @(Get-Journal $sb | ForEach-Object { $_.kind })
        (@($kinds | Where-Object { $_ -eq 'skipped' })).Count | Should -Be 1
        (@($kinds | Where-Object { $_ -eq 'tick-duration' })).Count | Should -Be 2
    }

    It 'a marker left by an interrupted tick journals run-recovered, then is removed on normal completion' {
        $sb = New-WatchSandbox; $script:Sandboxes += $sb
        Initialize-BenignFixtures $sb
        Write-SandboxFile $sb 'session-watch.running.json' '{"pid":4242,"started":"2026-12-10T12:00:00Z"}'
        $r = Invoke-Watch $sb
        $r.Code | Should -Be 0 -Because "child must exit clean; child output was: [$($r.Out)]"
        $kinds = @(Get-Journal $sb | ForEach-Object { $_.kind })
        $kinds | Should -Contain 'run-recovered'
        (Test-Path (Join-Path $sb 'session-watch.running.json')) | Should -Be $false
        $kinds | Should -Not -Contain 'skipped'
        (@($kinds | Where-Object { $_ -eq 'tick-duration' })).Count | Should -Be 1
    }

    It 'a hanging step is killed AT ITS LIMIT, its whole process tree with it: timeout lines for split-brain and schtasks, both grandchildren gone, timeouts=2, exit 0' {
        $sb = New-WatchSandbox; $script:Sandboxes += $sb
        Initialize-BenignFixtures $sb
        # 8 s, not 2: the body must have STARTED its grandchild when the limit
        # falls. With 2 s, two interpreters run in parallel on one seat killed a
        # body before it had written the pid (measured 11/12, both interpreters).
        $sw = [System.Diagnostics.Stopwatch]::StartNew()
        $r = Invoke-Watch $sb -SplitBrainSeam ($script:SeamHangGrandchild.Replace('GC.PID', 'split-gc.pid')) -SchTasksSeam ($script:SeamHangGrandchild.Replace('GC.PID', 'tasks-gc.pid')) -Extra '-SplitBrainTimeoutSec 8 -SchTasksTimeoutSec 8'
        $sw.Stop()
        $r.Code | Should -Be 0 -Because "child must exit clean; child output was: [$($r.Out)]"
        $sw.Elapsed.TotalSeconds | Should -BeLessThan 60
        $sw.Elapsed.TotalSeconds | Should -BeGreaterOrEqual 16    # each step was held to ITS limit, neither was cut short

        $j = @(Get-Journal $sb)
        $to = @($j | Where-Object { $_.kind -eq 'timeout' })
        $to.Count | Should -Be 2
        $to[0].detail | Should -Match '^split-brain: no answer after 8 s \(limit -SplitBrainTimeoutSec\) - process tree \d+ killed; the step was skipped this tick$'
        $to[1].detail | Should -Match '^schtasks: no answer after 8 s \(limit -SchTasksTimeoutSec\) - process tree \d+ killed; the rogue-task detector was blind this tick$'
        $d = @($j | Where-Object { $_.kind -eq 'tick-duration' })
        $d.Count | Should -Be 1
        $d[0].detail | Should -Match 'timeouts=2$'
        (@($j)[-1].kind) | Should -Be 'tick-duration'    # the tick closed, the steps after the hang ran

        # the GRANDCHILDREN (a sleeper under each step's child) died with the tree
        foreach ($f in 'split-gc.pid', 'tasks-gc.pid') {
            (Test-Path (Join-Path $sb $f)) | Should -Be $true
            $gpid = [int]([IO.File]::ReadAllText((Join-Path $sb $f)).Trim())
            $limit = [datetime]::UtcNow.AddSeconds(30)
            while ((Get-Process -Id $gpid -ErrorAction SilentlyContinue) -and [datetime]::UtcNow -lt $limit) { Start-Sleep -Milliseconds 100 }
            (Get-Process -Id $gpid -ErrorAction SilentlyContinue) | Should -Be $null -Because "the grandchild started by $f must not outlive the killed step"
        }
    }

    It 'one tick-duration line closes a tick that ran (total, the five step times, timeouts=0), and a split-brain step output is digested as before' {
        $sb = New-WatchSandbox; $script:Sandboxes += $sb
        Initialize-BenignFixtures $sb
        $r = Invoke-Watch $sb -SplitBrainSeam $script:SeamFiveLines
        $r.Code | Should -Be 0 -Because "child must exit clean; child output was: [$($r.Out)]"
        $j = @(Get-Journal $sb)
        $d = @($j | Where-Object { $_.kind -eq 'tick-duration' })
        $d.Count | Should -Be 1
        $d[0].detail | Should -Match '^total_s=\d+\.\d scan_s=\d+\.\d catalog_s=\d+\.\d split_brain_s=\d+\.\d schtasks_s=\d+\.\d timeouts=0$'
        (@($j)[-1].kind) | Should -Be 'tick-duration'
        [double]($d[0].detail -replace '^total_s=(\d+\.\d).*$', '$1') | Should -BeLessThan 40
        # the digest reads the step's LAST 3 lines through the child pipe: unchanged format
        $s = @($j | Where-Object { $_.kind -eq 'split-brain' })
        $s.Count | Should -Be 1
        $s[0].detail | Should -Be 'line three | line four | line five'
    }

    It 'the REAL scan path is a bounded child: a scan that never answers is killed at -ScanTimeoutSec (timeout line, timeouts=1, exit 0)' {
        $sb = New-WatchSandbox; $script:Sandboxes += $sb
        Initialize-BenignFixtures $sb
        # the stand-in scan sleeps whatever it is asked
        Write-ScanStandIn $sb 'Start-Sleep -Seconds 60'
        $sw = [System.Diagnostics.Stopwatch]::StartNew()
        $r = Invoke-Watch $sb -NoScanSeam -ScanScript "$sb\scan.ps1" -PythonExe $script:ScanExe -Extra '-ScanTimeoutSec 2'
        $sw.Stop()
        $r.Code | Should -Be 0 -Because "child must exit clean; child output was: [$($r.Out)]"
        $sw.Elapsed.TotalSeconds | Should -BeLessThan 40
        $j = @(Get-Journal $sb)
        $to = @($j | Where-Object { $_.kind -eq 'timeout' })
        $to.Count | Should -Be 1
        $to[0].detail | Should -Match '^scan: no answer after 2 s \(limit -ScanTimeoutSec\) - process tree \d+ killed; the step was skipped this tick$'
        (@($j | Where-Object { $_.kind -eq 'tick-duration' })[0].detail) | Should -Match 'timeouts=1$'
    }

    It 'a bounded child gets NO stdin: a stand-in that opens an interactive prompt comes back long before its limit (cmd.exe without /C)' {
        $sb = New-WatchSandbox; $script:Sandboxes += $sb
        Initialize-BenignFixtures $sb
        # Measured 2026-12-11 under both interpreters: this stand-in prints its
        # banner, never runs its batch file, and sits at its prompt for as long
        # as the pipe is open. The tick rightly refuses the banner as scan
        # output (one 'error' line); what this pin holds is the WAIT.
        # A SHORT limit: the pin fails in 30 s if the tick ever feeds its child again.
        Write-SandboxFile $sb 'scan.cmd' "@echo off`r`necho {}`r`n"
        $sw = [System.Diagnostics.Stopwatch]::StartNew()
        $r = Invoke-Watch $sb -NoScanSeam -ScanScript "$sb\scan.cmd" -PythonExe $script:CmdExe -Extra '-ScanTimeoutSec 30'
        $sw.Stop()
        $r.Code | Should -Be 0 -Because "child must exit clean; child output was: [$($r.Out)]"
        $sw.Elapsed.TotalSeconds | Should -BeLessThan 30    # it came back; it was not held to the limit
        $j = @(Get-Journal $sb)
        $kinds = @($j | ForEach-Object { $_.kind })
        $kinds | Should -Not -Contain 'timeout'
        $d = @($j | Where-Object { $_.kind -eq 'tick-duration' })
        $d.Count | Should -Be 1
        $d[0].detail | Should -Match 'timeouts=0$'
    }

    It 'the REAL scan path consumes what its child printed: a stand-in scan answering the tripwire JSON gets its session judged' {
        $sb = New-WatchSandbox; $script:Sandboxes += $sb
        $sid = 'ffff1639-0000-0000-0000-000000000001'
        # a real interpreter and script (the suite's PowerShell), launched the
        # way the tick launches python's: file, script path, arguments
        Write-SandboxFile $sb 'scan-output.json' (ScanJson @(New-ScanSession $sid 90 10 100))
        Write-ScanStandIn $sb "[Console]::Out.Write([IO.File]::ReadAllText((Join-Path `$env:WATCH_SB 'scan-output.json')))"
        $pr = Join-Path $sb 'projects'
        New-ProjectTranscript $pr 'd--dev-beta-lane' $sid.Substring(0, 8)

        # a SHORT limit: a stand-in held to it fails in 30 s, not in 120
        $r = Invoke-Watch $sb -NoScanSeam -ScanScript "$sb\scan.ps1" -PythonExe $script:ScanExe -ProjectsRoot $pr -Extra '-ScanTimeoutSec 30'
        $r.Code | Should -Be 0 -Because "child must exit clean; child output was: [$($r.Out)]"
        $j = @(Get-Journal $sb)
        $kinds = @($j | ForEach-Object { $_.kind })
        $kinds | Should -Not -Contain 'timeout'
        $kinds | Should -Not -Contain 'error'
        $kinds | Should -Contain 'kill-blocked-no-consent'    # sol-dominant, identity established, consent absent
        (@($j | Where-Object { $_.kind -eq 'kill-blocked-no-consent' })[0].detail) | Should -BeLike ('*sol=90 total=100 project=d--dev-beta-lane*')
    }

    # #1664 (review of #1659): the exit-code guards of the bounded path. On
    # the head a step that ends non-zero leaves an 'error' line naming the
    # code; the two mutants that drop it (the seam's `exit 0`, the scan's
    # throw replaced by an assignment) left this suite green.

    It 'a schtasks body that ends on a non-zero exit is an error line naming that code - never a clean, empty query (#1664)' {
        $sb = New-WatchSandbox; $script:Sandboxes += $sb
        Initialize-BenignFixtures $sb
        # the body's last native exit code is the child's own (Get-SeamCommand)
        $r = Invoke-Watch $sb -SchTasksSeam '{ cmd /c exit 2 }'
        $r.Code | Should -Be 0 -Because "a failed step must not crash the tick; child output was: [$($r.Out)]"
        $j = @(Get-Journal $sb)
        $e = @($j | Where-Object { $_.kind -eq 'error' })
        $e.Count | Should -Be 1
        $e[0].detail | Should -BeLike 'schtasks detector failed: the query exited 2:*'
        (@($j | Where-Object { $_.kind -eq 'timeout' })).Count | Should -Be 0
        (@($j | Where-Object { $_.kind -eq 'rogue-schtasks' })).Count | Should -Be 0
        (@($j | Where-Object { $_.kind -eq 'tick-duration' })[0].detail) | Should -Match 'timeouts=0$'
    }

    It 'a scan that ends on a non-zero exit behind the REAL bounded path is an error line naming that code (#1664)' {
        $sb = New-WatchSandbox; $script:Sandboxes += $sb
        Initialize-BenignFixtures $sb
        # one word on stderr, then the code: the shape of a python traceback.
        # The process's own exit, not the script's `exit 3`: launched this way
        # (a script path as the host's command) the 5.1 host answers 1 for
        # `exit 3` - measured 14/12 under both interpreters, 3 then 1 - and
        # [Environment]::Exit is the process code under both.
        Write-ScanStandIn $sb "[Console]::Error.WriteLine('boom'); [Environment]::Exit(3)"
        $r = Invoke-Watch $sb -NoScanSeam -ScanScript "$sb\scan.ps1" -PythonExe $script:ScanExe -Extra '-ScanTimeoutSec 30'
        $r.Code | Should -Be 0 -Because "a failed step must not crash the tick; child output was: [$($r.Out)]"
        $j = @(Get-Journal $sb)
        $e = @($j | Where-Object { $_.kind -eq 'error' })
        $e.Count | Should -Be 1
        $e[0].detail | Should -BeLike 'scan failed: python exited 3: boom*'
        (@($j | Where-Object { $_.kind -eq 'timeout' })).Count | Should -Be 0
        (@($j | Where-Object { $_.kind -eq 'tick-duration' })[0].detail) | Should -Match 'timeouts=0$'
    }

    It 'a tick started on its own code page gets a native schtasks output decoded on THAT page: an accented task name reaches the journal intact (#1664)' {
        $sb = New-WatchSandbox; $script:Sandboxes += $sb
        Initialize-BenignFixtures $sb
        # The bounded child gets a console on the seat's own OEM page; the
        # prelude of Get-SeamCommand puts it on the TICK's page first. The pin
        # starts the tick on ANOTHER page and hands its schtasks body the
        # bytes of that page: byte 0xE9 is a letter on both pages (U+0398 on
        # 437, U+00DA on 850) and NOT the same one.
        $oemCp = [int](Get-ItemProperty -LiteralPath 'HKLM:\SYSTEM\CurrentControlSet\Control\Nls\CodePage' -Name OEMCP).OEMCP
        $cp = if ($oemCp -eq 437) { 850 } else { 437 }
        $enc = [System.Text.Encoding]::GetEncoding($cp)
        $glyph = $enc.GetString([byte[]]@(0xE9))
        $name = '\T' + $glyph + 'che'
        $rows = @('@echo off', 'echo "HostName","TaskName"', ('echo "' + $env:COMPUTERNAME + '","' + $name + '","claude.exe --print","N/A"'))
        [System.IO.File]::WriteAllBytes((Join-Path $sb 'schtasks-cp.cmd'), $enc.GetBytes((($rows -join "`r`n") + "`r`n")))

        # a native command, the way the real body calls schtasks.exe; the
        # command text reaches the tick through -EncodedCommand (quotes intact)
        $seam = '{ & (Join-Path $env:WATCH_SB ''schtasks-cp.cmd'') }'
        $r = Invoke-WatchOnCodePage $sb (Get-WatchInner $sb -SchTasksSeam $seam) $cp
        $r.Exited | Should -BeTrue -Because 'the tick did not come back'
        $r.Code | Should -Be 0
        # the journal is UTF-8 without BOM: read it as that, whatever the interpreter's default
        $raw = [System.IO.File]::ReadAllText((Join-Path $sb 'session-watch.log'), [System.Text.Encoding]::UTF8)
        $j = @(($raw -split "`r?`n") | Where-Object { $_ -match '\S' } | ForEach-Object { $_ | ConvertFrom-Json })
        $rogue = @($j | Where-Object { $_.kind -eq 'rogue-schtasks' })
        $rogue.Count | Should -Be 1
        $rogue[0].detail | Should -BeLike ('*task=' + $name + '*')
        (@($j | Where-Object { $_.kind -eq 'error' })).Count | Should -Be 0
    }
}
