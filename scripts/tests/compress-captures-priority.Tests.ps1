#requires -Version 5.1
<#
    compress-captures.ps1 -- pack priority, heartbeat detail, purge progress (#1613).

    Founder (09/12, hub night): the nightly 7z inherited the scheduled task's
    BelowNormal and read 0.52-0.91 MB/s on 0.38-0.42 cores while three of its
    threads sat READY (runnable, not running); the same process raised to
    Normal read 6.09 MB/s on 2.45 cores. The fix is a bounded parameter
    (-PackPriority, default Normal) applied to the 7z child, a heartbeat line
    that carries the archive size (the issue offered bytes read OR archive
    size; the read counter cost a ~3 s WMI call inside the heartbeat loop),
    and a purge progress line.

    These pins run the REAL script end to end against a fake 7z, as the #1138
    pins do: no real binary is needed on the seat. The priority pins force the
    run's own priority first ((Get-Process -Id $PID).PriorityClass): Normal,
    so the CHILD's inherited class is deterministic on any host, whatever the
    scheduler started this suite at -- and BelowNormal for the night-transition
    pin, the hub's own starting class. The class itself is read twice: from the
    journal, and from the child (the fake writes its own class to a file). Every fixture pins -GDriveDir to a temp
    directory: a seat with CLAUDISH_GDRIVE_ROOT set would otherwise send these
    6-byte archives into the real shared off-site namespace.
#>

BeforeAll {
    $script:RepoRoot = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
    $script:CompactionScript = Join-Path $script:RepoRoot 'scripts\compress-captures.ps1'
    $script:Host_ = (Get-Process -Id $PID).Path
    $script:PrioDir = New-Item -ItemType Directory -Path (Join-Path ([System.IO.Path]::GetTempPath()) ("cc-prio-" + [guid]::NewGuid().ToString('N')))
    $script:Prio7z = Join-Path $script:PrioDir 'fake7z.cmd'
    # Sleeps ~2 s on 'a' AND on 't' (ping stops after ~2 s). The add branch
    # writes the archive BEFORE sleeping (like a real 7z, which grows it
    # progressively), so both heartbeats can report its size; after the sleep
    # it writes its OWN priority class to '<archive>.prio' -- the one reading
    # of the class that comes from outside the script's journal.
    $body = @(
        '@echo off'
        'setlocal EnableDelayedExpansion'
        'set "MODE=%~1"'
        'set "TARGET="'
        'set "LAST="'
        'for %%F in (%*) do ('
        '  if /i "%%~xF"==".7z" set "TARGET=%%~fF"'
        '  set "LAST=%%~F"'
        ')'
        'set "AT=!LAST:~0,1!"'
        'if "!AT!"=="@" ('
        '  set "LF=!LAST:~1!"'
        '  if not exist "!LF!" exit /b 3'
        '  for /f "usebackq delims=" %%N in ("!LF!") do ('
        '    if not exist "%%~N" exit /b 2'
        '  )'
        ')'
        'if /i "!MODE!"=="a" goto add'
        'if /i "!MODE!"=="t" goto test'
        'exit /b 1'
        ':add'
        'if not defined TARGET exit /b 1'
        'echo partial> "!TARGET!"'
        'ping -n 3 127.0.0.1 >nul'
        'powershell -NoProfile -ExecutionPolicy Bypass -Command "(Get-Process -Id $PID).PriorityClass" > "!TARGET!.prio"'
        'echo fake>> "!TARGET!"'
        'exit /b 0'
        ':test'
        'if not defined TARGET exit /b 2'
        'if not exist "!TARGET!" exit /b 2'
        'ping -n 3 127.0.0.1 >nul'
        'exit /b 0'
        ''
    ) -join "`r`n"
    [System.IO.File]::WriteAllText($script:Prio7z, $body, (New-Object System.Text.ASCIIEncoding))

    function New-PrioFixture([int]$FileCount) {
        $tmp = New-Item -ItemType Directory -Path (Join-Path ([System.IO.Path]::GetTempPath()) ("cc-prio-run-" + [guid]::NewGuid().ToString('N')))
        $cap = Join-Path $tmp 'captures'; $arch = Join-Path $tmp 'arch'; $g = Join-Path $tmp 'offsite'
        New-Item -ItemType Directory -Force -Path $cap, $arch, $g | Out-Null
        for ($i = 1; $i -le $FileCount; $i++) {
            $name = 'req-{0}-1-2026-11-01T00-00-00-000Z-pin.json' -f $i
            [System.IO.File]::WriteAllText((Join-Path $cap $name), '{}', (New-Object System.Text.UTF8Encoding($false)))
        }
        return @{ Tmp = $tmp; Cap = $cap; Arch = $arch; G = $g; Out = (Join-Path $tmp 'run.out') }
    }

    # -File route: a fresh pwsh, the script as the top-level file (its own
    # `exit $errors` becomes the process exit code).
    function Invoke-PrioFile([hashtable]$F, [string[]]$Extra = @()) {
        $argv = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $script:CompactionScript,
                  '-CaptureDir', $F.Cap, '-ArchiveDir', $F.Arch, '-GDriveDir', $F.G, '-MachineTag', 'pintest',
                  '-KeepDays', '1', '-ShaCheckCount', '0', '-SevenZip', $script:Prio7z) + $Extra
        & $script:Host_ @argv *> $F.Out
        return $LASTEXITCODE
    }

    # -Command route: the run's own priority is forced to $OwnClass, then the
    # script is invoked in-process (a .ps1 called with & shares $PID), so the
    # 7z child starts from a KNOWN class on every host, whatever the scheduler
    # started this suite at.
    function Invoke-PrioCommand([hashtable]$F, [string]$Extra, [string]$OwnClass = 'Normal') {
        $cmd = "(Get-Process -Id `$PID).PriorityClass = '$OwnClass'; " +
               "& '$($script:CompactionScript)' -CaptureDir '$($F.Cap)' -ArchiveDir '$($F.Arch)' " +
               "-GDriveDir '$($F.G)' -MachineTag 'pintest' -KeepDays 1 -ShaCheckCount 0 " +
               "-SevenZip '$($script:Prio7z)' $Extra"
        & $script:Host_ -NoProfile -ExecutionPolicy Bypass -Command $cmd *> $F.Out
        return $LASTEXITCODE
    }
}
AfterAll {
    Remove-Item -Recurse -Force $script:PrioDir -ErrorAction SilentlyContinue
}

Describe 'compress-captures pack priority (#1613)' {
    It 'raises the 7z child to the requested class, and the journal shows the class READ BACK' {
        $f = New-PrioFixture 1
        try {
            $rc = Invoke-PrioCommand $f "-ProgressHeartbeatSec 0 -PackPriority BelowNormal"
            $log = Get-Content -LiteralPath $f.Out -Raw
            # The transition proves the assignment actually happened: the child
            # started at Normal (forced above) and was re-classed. A mutant that
            # drops the assignment logs "already Normal" and dies here.
            $log | Should -Match 'PRIORITY 7z pack 2026-11-01: Normal -> BelowNormal \(#1613\)'
            $log | Should -Not -Match 'WARN  PRIORITY'
            $log | Should -Match 'OK  2026-11-01: 1 files'
            $rc | Should -Be 0
        }
        finally { Remove-Item -Recurse -Force $f.Tmp -ErrorAction SilentlyContinue }
    }

    It 'defaults to Normal: with no -PackPriority the child is left already Normal' {
        $f = New-PrioFixture 1
        try {
            $rc = Invoke-PrioCommand $f "-ProgressHeartbeatSec 0"
            $log = Get-Content -LiteralPath $f.Out -Raw
            $log | Should -Match 'PRIORITY 7z pack 2026-11-01: already Normal'
            $rc | Should -Be 0
        }
        finally { Remove-Item -Recurse -Force $f.Tmp -ErrorAction SilentlyContinue }
    }

    It 'refuses an unbounded class (High) at parameter binding, before any pack' {
        $f = New-PrioFixture 1
        try {
            $rc = Invoke-PrioFile $f @('-PackPriority', 'High')
            $log = Get-Content -LiteralPath $f.Out -Raw
            $rc | Should -Not -Be 0
            $log | Should -Match 'PackPriority'
            $log | Should -Not -Match 'PROGRESS pack'
        }
        finally { Remove-Item -Recurse -Force $f.Tmp -ErrorAction SilentlyContinue }
    }

    It 'the CHILD really runs at BelowNormal: its own class, read from outside the journal' {
        $f = New-PrioFixture 1
        try {
            $rc = Invoke-PrioCommand $f "-ProgressHeartbeatSec 0 -PackPriority BelowNormal"
            $rc | Should -Be 0
            # The fake 7z writes its OWN (inherited) class after the sleep. A
            # mutant that drops the assignment and builds $after from the
            # intent still prints "Normal -> BelowNormal"; only this file says
            # the child never left Normal.
            $prio = @(Get-ChildItem -LiteralPath $f.Arch -Filter '*.prio' -ErrorAction SilentlyContinue)
            $prio.Count | Should -Be 1
            (Get-Content -LiteralPath $prio[0].FullName -Raw).Trim() | Should -Be 'BelowNormal'
        }
        finally { Remove-Item -Recurse -Force $f.Tmp -ErrorAction SilentlyContinue }
    }

    It 'defaults to Normal: the child runs at Normal, its own class read from outside the journal' {
        $f = New-PrioFixture 1
        try {
            $rc = Invoke-PrioCommand $f "-ProgressHeartbeatSec 0"
            $rc | Should -Be 0
            $prio = @(Get-ChildItem -LiteralPath $f.Arch -Filter '*.prio' -ErrorAction SilentlyContinue)
            $prio.Count | Should -Be 1
            (Get-Content -LiteralPath $prio[0].FullName -Raw).Trim() | Should -Be 'Normal'
        }
        finally { Remove-Item -Recurse -Force $f.Tmp -ErrorAction SilentlyContinue }
    }

    It 'the NIGHT transition: a BelowNormal run raises the child to Normal; the journal names the class it LEFT' {
        $f = New-PrioFixture 1
        try {
            # The hub's own shape: the scheduled task starts the script at
            # BelowNormal (priority 7), and the pack must leave it. This is the
            # direction the fix exists for -- the pins above walk the reverse.
            $rc = Invoke-PrioCommand $f "-ProgressHeartbeatSec 0 -PackPriority Normal" -OwnClass 'BelowNormal'
            $log = Get-Content -LiteralPath $f.Out -Raw
            # Both ends of the transition are read from the process. A journal
            # that hardcodes the starting class prints the true line on a
            # Normal seat and a false one on the hub.
            $log | Should -Match 'PRIORITY 7z pack 2026-11-01: BelowNormal -> Normal \(#1613\)'
            $prio = @(Get-ChildItem -LiteralPath $f.Arch -Filter '*.prio' -ErrorAction SilentlyContinue)
            $prio.Count | Should -Be 1
            (Get-Content -LiteralPath $prio[0].FullName -Raw).Trim() | Should -Be 'Normal'
            $rc | Should -Be 0
        }
        finally { Remove-Item -Recurse -Force $f.Tmp -ErrorAction SilentlyContinue }
    }
}

Describe 'compress-captures PROGRESS detail (#1613)' {
    It 'the pack heartbeat carries the archive size, and so does the verify one' {
        $f = New-PrioFixture 1
        try {
            $rc = Invoke-PrioFile $f @('-ProgressHeartbeatSec', '1')
            $log = Get-Content -LiteralPath $f.Out -Raw
            $rc | Should -Be 0
            # The fake creates its output BEFORE sleeping, so a heartbeat inside
            # the pack must report it -- like a real 7z, which grows the archive
            # progressively.
            $log | Should -Match 'PROGRESS pack 2026-11-01: still running \(\d+ s elapsed, archive [\d,.]+ MB\)'
            $log | Should -Match 'PROGRESS verify 2026-11-01: still running \(\d+ s elapsed, archive [\d,.]+ MB\)'
        }
        finally { Remove-Item -Recurse -Force $f.Tmp -ErrorAction SilentlyContinue }
    }

    It 'the loose purge reports its progress every N deletions' {
        $f = New-PrioFixture 5
        try {
            $rc = Invoke-PrioFile $f @('-ProgressHeartbeatSec', '0', '-LooseProgressEvery', '2')
            $log = Get-Content -LiteralPath $f.Out -Raw
            $rc | Should -Be 0
            $log | Should -Match 'PROGRESS loose 2026-11-01: 2/5 deleted'
            $log | Should -Match 'PROGRESS loose 2026-11-01: 4/5 deleted'
            $log | Should -Match 'LOOSE 2026-11-01: 5 file\(s\) deleted'
        }
        finally { Remove-Item -Recurse -Force $f.Tmp -ErrorAction SilentlyContinue }
    }

    It 'LooseProgressEvery 0 keeps the purge silent' {
        $f = New-PrioFixture 3
        try {
            $rc = Invoke-PrioFile $f @('-ProgressHeartbeatSec', '0', '-LooseProgressEvery', '0')
            $log = Get-Content -LiteralPath $f.Out -Raw
            $rc | Should -Be 0
            $log | Should -Not -Match 'PROGRESS loose'
            $log | Should -Match 'LOOSE 2026-11-01: 3 file\(s\) deleted'
        }
        finally { Remove-Item -Recurse -Force $f.Tmp -ErrorAction SilentlyContinue }
    }
}
