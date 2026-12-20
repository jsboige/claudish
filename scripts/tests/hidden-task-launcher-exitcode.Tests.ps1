<#
    Pester 5/6 suite for the LAST hop of a hidden launcher's exit code (#1404):
    Task Scheduler -> wscript.exe //B //Nologo <launcher>.vbs -> <host> -File
    <script> -> exit N -> LastTaskResult.

    Run:  bun run test:scripts        (pwsh 7)
          powershell -File scripts\tests\run-pester51.ps1 -Path <this file>

    WHY THIS EXISTS
    ---------------
    hidden-task-launcher.Tests.ps1 pins the launcher with the REAL wscript.exe,
    but it starts that wscript.exe from the test process and answers every
    scheduler cmdlet from a mock. The hop neither can see is the one an
    operator reads: what the Task Scheduler itself records as LastTaskResult
    once the registered action is the launcher. The hub's
    ClaudishCaptureCompaction was born as a bare statement,

        CreateObject("WScript.Shell").Run "<command>", 0, True

    which discards the child's exit code: a night closing on END (errors=5)
    still read LastTaskResult 0 (#1404). The repository generator
    (New-HiddenTaskLauncher.ps1) captures the code in rc and quits with it;
    this file proves the code comes out of the real scheduler.

    HOW
    ---
    ONE throwaway task per run, registered the way the compaction task is
    born (compress-captures.ps1: the caller as an interactive LIMITED
    principal, a direct host action with a hidden window), then the
    PRODUCTION gesture on it: scripts\Set-HiddenTaskLauncher.ps1 against the
    machine's real task store. The fake script exits 3.

      1. CONTROL -- the direct action carries 3 into LastTaskResult. Without
         it, a scheduler that cannot run a task at all would look like a pass.
      2. The setter's dry run changes nothing in the real store.
      3. The real run re-points the task and nothing else (read back from the
         store).
      4. Through the launcher, LastTaskResult is 3 again.

    BEFORE the task of the run, two tasks of the same name shape, never
    started: one stamped two hours back, one stamped now. The orphan sweep
    must take the first and leave the second, both read back from the store.

    Two readings are load-bearing:

      FRESHNESS. LastTaskResult is the result of the last COMPLETED run. The
      control run leaves a 3 there; a second reading taken before the
      launcher's own run has completed would echo that 3 and pass for a
      swallowing launcher. The second reading is taken only after LastRunTime
      has moved past the control run's, and two witnesses written by that run
      are read beside it: the launcher's own trace line (rc=3) and the
      child's run marker.

      THE HOST IS THE INTERPRETER RUNNING THIS FILE ((Get-Process -Id $PID)
      .Path): pwsh.exe under the pwsh 7 lane, powershell.exe under the 5.1
      lane. "Under both interpreters", with no optional install.

    WHAT THIS FILE TOUCHES ON THE MACHINE
    ------------------------------------
    Only tasks named Claudish-Pester-ExitCode-<8 hex>, in the root folder,
    with NO trigger: one cannot fire by itself. The last It unregisters the
    task of its run; AfterAll is the safety net for a run that dies in
    between, and it fails the file if the task is still there. A task of that
    name registered more than one hour ago is the orphan of a killed process:
    the next run sweeps it. A younger one is never touched, so two lanes run
    side by side on a seat keep each other's task.

    The age is not the store's: MSFT_ScheduledTask .Date reads EMPTY on
    po-2024 (measured 19/12, after a sweep built on it had swept nothing), and
    neither does the task's XML carry a Date. The registration therefore
    writes its own UTC instant into the task's Description, the sweep reads it
    there, and a task without the stamp is never swept. No other task is
    read, changed or started.

    HostBound (#1096): the file needs a logon session and this host's Task
    Scheduler, so CI excludes it and seats run it. It never SKIPS: a seat
    whose scheduler cannot register, start or report a task fails here,
    because the compaction task needs exactly that scheduler.

    EXECUTION POLICY (#1531): the one -File child this file starts carries
    -ExecutionPolicy Bypass; hidden-task-launcher-policy.Tests.ps1 scans this
    file's text. Pure ASCII (#519).
#>

Describe 'Hidden launcher: the exit code reaches LastTaskResult through the real Task Scheduler (#1404)' -Tag HostBound {
    BeforeAll {
        $script:SetPath = Join-Path $PSScriptRoot '..\Set-HiddenTaskLauncher.ps1'
        (Test-Path -LiteralPath $script:SetPath) | Should -Be $true
        $script:Wscript = Join-Path $env:SystemRoot 'System32\wscript.exe'
        (Test-Path -LiteralPath $script:Wscript) | Should -Be $true

        $script:HostExe = (Get-Process -Id $PID).Path
        (Test-Path -LiteralPath $script:HostExe) | Should -Be $true
        $script:Me = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name

        function script:Sweep-ExitCodeOrphans {
            # The names removed: this file's tasks registered over an hour
            # ago, the orphans of processes killed mid-run (AfterAll never
            # ran). The age is the stamp the registration wrote into the
            # task's Description (see the header); no stamp, no sweep.
            $cutoff = [datetime]::UtcNow.AddHours(-1)
            foreach ($task in @(Get-ScheduledTask -TaskName 'Claudish-Pester-ExitCode-*' -TaskPath '\' -ErrorAction SilentlyContinue)) {
                $registered = Get-ExitCodeRegistered $task
                if ($null -eq $registered -or $registered -ge $cutoff) { continue }
                Unregister-ScheduledTask -TaskName $task.TaskName -TaskPath $task.TaskPath -Confirm:$false -ErrorAction SilentlyContinue
                if (@(Get-ScheduledTask -TaskName $task.TaskName -ErrorAction SilentlyContinue).Count -eq 0) {
                    Write-Host ("sweeping the orphan of a killed run: {0} (registered {1:u})" -f $task.TaskName, $registered)
                    $task.TaskName
                }
            }
        }

        $script:Dir = Join-Path $TestDrive 'exitcode'
        New-Item -ItemType Directory -Path $script:Dir -Force | Out-Null
        $script:Fake = Join-Path $script:Dir 'exit3.ps1'
        $script:Runs = Join-Path $script:Dir 'runs.txt'
        $script:TaskName = ''
        $script:Launcher = ''
        $script:LauncherLog = ''
        $script:Description = ''
        $script:OwnerAsRegistered = ''
        $script:Control = $null
        $fakeText = @'
# fixture of hidden-task-launcher-exitcode.Tests.ps1
Add-Content -LiteralPath (Join-Path $PSScriptRoot 'runs.txt') -Value ('run under ' + $PSVersionTable.PSVersion.ToString())
exit 3
'@
        [System.IO.File]::WriteAllText($script:Fake, $fakeText, (New-Object System.Text.UTF8Encoding($false)))
        $script:BirthArguments = '-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "{0}"' -f $script:Fake

        # The stamp: a UTC instant the task carries in its Description, since
        # the task store holds no registration date.
        $script:Marker = 'hidden-task-launcher-exitcode.Tests.ps1 throwaway; registered='
        function script:Get-ExitCodeStamp {
            param([datetime]$At)
            return $At.ToUniversalTime().ToString("yyyyMMdd\THHmmss\Z", [System.Globalization.CultureInfo]::InvariantCulture)
        }
        function script:Get-ExitCodeRegistered {
            # When the task was registered (UTC), or $null when it carries no
            # stamp. ParseExact hands the instant back as a LOCAL DateTime
            # under both hosts (measured 19/12): compared with a UTC one it is
            # a whole offset off, so it leaves here as UTC.
            param($Task)
            $m = [regex]::Match([string]$Task.Description, 'registered=(\d{8}T\d{6}Z)')
            if (-not $m.Success) { return $null }
            $parsed = [datetime]::ParseExact($m.Groups[1].Value, "yyyyMMdd\THHmmss\Z",
                [System.Globalization.CultureInfo]::InvariantCulture, [System.Globalization.DateTimeStyles]::AssumeUniversal)
            return $parsed.ToUniversalTime()
        }
        function script:Register-ExitCodeTask {
            param([string]$Name, [string]$Description)
            # the birth shape of the compaction task (compress-captures.ps1):
            # the caller as an interactive LIMITED principal, a direct host
            # action with a hidden window, no trigger
            $action = New-ScheduledTaskAction -Execute $script:HostExe -Argument $script:BirthArguments
            $principal = New-ScheduledTaskPrincipal -UserId $script:Me -LogonType Interactive -RunLevel Limited
            $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
                -ExecutionTimeLimit (New-TimeSpan -Minutes 2) -MultipleInstances IgnoreNew
            # no -Force: an existing task is never overwritten
            Register-ScheduledTask -TaskName $Name -Action $action -Principal $principal -Settings $settings `
                -Description $Description -ErrorAction Stop | Out-Null
        }

        function script:Get-ExitCodeTask {
            # exactly one task: the name carries no wildcard character
            return @(Get-ScheduledTask -TaskName $script:TaskName -ErrorAction Stop)[0]
        }
        function script:Get-ExitCodeInfo {
            return @(Get-ScheduledTaskInfo -TaskName $script:TaskName -ErrorAction Stop)[0]
        }
        function script:Get-TriggerCount {
            # A triggerless task reads back with Triggers = $null (its XML holds
            # <Triggers />), and @($null) counts 1 -- measured 19/12 on po-2024,
            # both lanes of the first run red on it. Count what is there.
            param($Task)
            return @($Task.Triggers | Where-Object { $null -ne $_ }).Count
        }
        function script:Wait-ExitCodeRun {
            # The info of a run that STARTED after $NotBefore and has COMPLETED.
            # LastTaskResult is the last completed run's: reading it before
            # this returns would echo the previous run (see FRESHNESS above).
            # 267009 (0x41301) is what the scheduler reports while running.
            param([datetime]$NotBefore, [int]$TimeoutSec = 60)
            $sw = [System.Diagnostics.Stopwatch]::StartNew()
            do {
                $state = [string](Get-ExitCodeTask).State
                $info = Get-ExitCodeInfo
                if ($info.LastRunTime -gt $NotBefore -and $state -ne 'Running' -and $state -ne 'Queued' -and $info.LastTaskResult -ne 267009) {
                    return $info
                }
                Start-Sleep -Milliseconds 200
            } while ($sw.Elapsed.TotalSeconds -lt $TimeoutSec)
            throw ("the task did not complete within {0}s: state={1} lastRun={2:yyyy-MM-dd HH:mm:ss} lastResult={3}" -f $TimeoutSec, $state, $info.LastRunTime, $info.LastTaskResult)
        }
    }

    It 'the orphan sweep removes a task registered over an hour ago and leaves a younger one' {
        # two tasks of this file's name shape, NEVER started
        $old = 'Claudish-Pester-ExitCode-' + [guid]::NewGuid().ToString('N').Substring(0, 8)
        $young = 'Claudish-Pester-ExitCode-' + [guid]::NewGuid().ToString('N').Substring(0, 8)
        $mine = @()
        try {
            Register-ExitCodeTask -Name $old -Description ($script:Marker + (Get-ExitCodeStamp ([datetime]::UtcNow.AddHours(-2))))
            $mine += $old
            Register-ExitCodeTask -Name $young -Description ($script:Marker + (Get-ExitCodeStamp ([datetime]::UtcNow)))
            $mine += $young
            $swept = @(Sweep-ExitCodeOrphans)
            $swept | Should -Contain $old -Because 'a task of this file registered over an hour ago is the orphan of a killed run'
            $swept | Should -Not -Contain $young -Because 'a younger task is a run in progress, this lane''s or another''s'
            (Get-ScheduledTask -TaskName $old -ErrorAction SilentlyContinue) | Should -BeNullOrEmpty
            @(Get-ScheduledTask -TaskName $young -ErrorAction Stop).Count | Should -Be 1
        } finally {
            foreach ($name in $mine) {
                Unregister-ScheduledTask -TaskName $name -Confirm:$false -ErrorAction SilentlyContinue
            }
        }
        foreach ($name in $mine) {
            (Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue) | Should -BeNullOrEmpty
        }
    }

    It 'registers the throwaway task the way the compaction task is born: a direct host action, interactive LIMITED, no trigger' {
        $script:TaskName = 'Claudish-Pester-ExitCode-' + [guid]::NewGuid().ToString('N').Substring(0, 8)
        $script:Launcher = Join-Path $script:Dir ($script:TaskName + '.vbs')
        $script:LauncherLog = [System.IO.Path]::ChangeExtension($script:Launcher, '.launcher.log')
        $script:Description = $script:Marker + (Get-ExitCodeStamp ([datetime]::UtcNow))
        Register-ExitCodeTask -Name $script:TaskName -Description $script:Description

        $stored = Get-ExitCodeTask
        ([string]$stored.Actions[0].Execute) | Should -Be $script:HostExe
        ([string]$stored.Actions[0].Arguments) | Should -Be $script:BirthArguments
        ([string]$stored.Description) | Should -Be $script:Description -Because 'the stamp the sweep reads as the registration instant lives in the store'
        # The store holds the principal's SID and reads back a name: the SHORT
        # one on po-2024 (registered as MACHINE\user, measured 19/12). The
        # account is accepted in either spelling, and the It on the real run
        # requires the setter to leave this reading as it is.
        $script:OwnerAsRegistered = [string]$stored.Principal.UserId
        $script:OwnerAsRegistered | Should -BeIn @($script:Me, ($script:Me -split '\\')[-1])
        ([string]$stored.Principal.LogonType) | Should -Be 'Interactive'
        ([string]$stored.Principal.RunLevel) | Should -Be 'Limited'
        (Get-TriggerCount $stored) | Should -Be 0 -Because 'a task with no trigger can only be started on demand: this one must never fire by itself'
    }

    It 'CONTROL: the direct action carries exit 3 into LastTaskResult (this seat''s scheduler does report a child code)' {
        $notBefore = (Get-Date).AddSeconds(-2)
        Start-ScheduledTask -TaskName $script:TaskName -ErrorAction Stop
        $script:Control = Wait-ExitCodeRun -NotBefore $notBefore
        $script:Control.LastTaskResult | Should -Be 3 -Because 'without a 3 here the launcher pin below would measure a scheduler that cannot run a task'
        @(Get-Content -LiteralPath $script:Runs).Count | Should -Be 1
    }

    It 'the setter''s dry run changes nothing in the real task store' {
        $out = (& $script:SetPath -TaskName $script:TaskName -LauncherDir $script:Dir -DryRun 2>&1) -join "`n"
        $out | Should -Match 'DRY-RUN -- nothing written, nothing registered'
        $out | Should -Match ('action AFTER\s+: .*wscript\.exe //B //Nologo "{0}"' -f [regex]::Escape($script:Launcher))
        (Test-Path -LiteralPath $script:Launcher) | Should -Be $false
        $stored = Get-ExitCodeTask
        ([string]$stored.Actions[0].Execute) | Should -Be $script:HostExe
        ([string]$stored.Actions[0].Arguments) | Should -Be $script:BirthArguments
    }

    It 'the real run re-points the task at wscript.exe and nothing else (read back from the store)' {
        $out = (& $script:SetPath -TaskName $script:TaskName -LauncherDir $script:Dir 2>&1) -join "`n"
        $out | Should -Match 'OK -- the next trigger runs without allocating a console'
        (Test-Path -LiteralPath $script:Launcher) | Should -Be $true
        $stored = Get-ExitCodeTask
        @($stored.Actions).Count | Should -Be 1
        ([string]$stored.Actions[0].Execute) | Should -Be $script:Wscript
        ([string]$stored.Actions[0].Arguments) | Should -Be ('//B //Nologo "{0}"' -f $script:Launcher)
        # "only the action changes" (the setter's header), read on the real store
        ([string]$stored.Principal.UserId) | Should -Be $script:OwnerAsRegistered
        ([string]$stored.Principal.LogonType) | Should -Be 'Interactive'
        ([string]$stored.Principal.RunLevel) | Should -Be 'Limited'
        ([string]$stored.Description) | Should -Be $script:Description
        (Get-TriggerCount $stored) | Should -Be 0
        ([string]$stored.Settings.ExecutionTimeLimit) | Should -Be 'PT2M'
        ([string]$stored.Settings.MultipleInstances) | Should -Be 'IgnoreNew'
    }

    It 'the launcher carries exit 3 into LastTaskResult (a run of its own, not the control run''s echo)' {
        # LastRunTime has a one-second resolution: the second run starts at
        # least two seconds after the control run STARTED, so its time can
        # only read greater, whatever the fractions of a second
        while ((Get-Date) -lt $script:Control.LastRunTime.AddSeconds(2.5)) { Start-Sleep -Milliseconds 100 }
        Start-ScheduledTask -TaskName $script:TaskName -ErrorAction Stop
        $info = Wait-ExitCodeRun -NotBefore $script:Control.LastRunTime
        $info.LastRunTime | Should -BeGreaterThan $script:Control.LastRunTime
        $info.LastTaskResult | Should -Be 3 -Because 'the launcher waits for the child and quits with its code; a 0 here is the swallowing launcher of #1404'
        # two witnesses written by that run itself
        (Get-Content -LiteralPath $script:LauncherLog -Raw) | Should -Match '(?m) local rc=3\r?$'
        @(Get-Content -LiteralPath $script:Runs).Count | Should -Be 2
    }

    It 'leaves no task behind' {
        Unregister-ScheduledTask -TaskName $script:TaskName -Confirm:$false -ErrorAction Stop
        (Get-ScheduledTask -TaskName $script:TaskName -ErrorAction SilentlyContinue) | Should -BeNullOrEmpty
    }

    AfterAll {
        # the safety net of a run that died between the registration and the
        # last It: the task is removed, and a task that stays fails the file
        if (-not $script:TaskName) { return }
        if (@(Get-ScheduledTask -TaskName $script:TaskName -ErrorAction SilentlyContinue).Count -eq 0) { return }
        Unregister-ScheduledTask -TaskName $script:TaskName -Confirm:$false -ErrorAction SilentlyContinue
        if (@(Get-ScheduledTask -TaskName $script:TaskName -ErrorAction SilentlyContinue).Count -ne 0) {
            throw ("the throwaway task is still registered after the run: {0} -- remove it by that name" -f $script:TaskName)
        }
    }
}
