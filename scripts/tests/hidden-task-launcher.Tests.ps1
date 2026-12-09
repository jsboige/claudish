<#
    Pester 5/6 suite for scripts/New-HiddenTaskLauncher.ps1 +
    scripts/Set-HiddenTaskLauncher.ps1 (flicker campaign, 2026-12-03).

    Run:  bun run test:scripts        (pwsh 7)
          powershell -File scripts\tests\run-pester51.ps1 -Path <this file>

    WHY THIS EXISTS
    ---------------
    An interactive task running powershell.exe -WindowStyle Hidden flashes a
    console: the style applies after the console exists. Routing the action
    through wscript.exe removes the console, and three properties carry the
    value -- each one is a way the fix can silently break the guard instead:

      1. THE EXIT CODE SURVIVES. The launcher waits for the child
         (Run(..., True)) and quits with its code. Pinned by running the REAL
         wscript.exe on a guard that exits 7 and on one that throws.
      2. THE COMMAND IS CARRIED VERBATIM. A guard path with a space, and an
         argument holding quotes, a $variable and a backtick must reach the
         child unchanged and NOT be evaluated. Pinned on the child's own
         [Environment]::CommandLine, which is what the OS actually handed it --
         not on a re-parse of the quoting (MSVCRT rules would decide that, not
         the generator).
      3. THE DRY RUN WRITES NOTHING, and the real path removes its launcher
         again when the registration is refused -- a denied gesture must leave
         no orphan file and no task pointing at nothing.
      4. THE cmd.exe /c WRAPPER IS KEPT. The host watchdog is born as
         cmd.exe /c powershell.exe ... -File <script> ... 1>>task.out 2>&1:
         cmd.exe owns the %VAR% expansion and the redirect that keeps
         launch-time output (ops-scripts.md lesson (c)), so it stays the
         hidden child with its command tail verbatim. Pinned on the command
         embedded in the launcher, and on a REAL wscript.exe + cmd.exe run.

    Fixtures are per-It under TestDrive; the launcher runs as a CHILD process
    (wscript calls exit); the fixture guard records its parsed arguments and its
    command line into files, so "what did the guard get" is a file, not an
    interpretation. The Set- script is exercised against scheduler functions
    defined HERE: it never touches the machine's real task store. Pure ASCII.

    EXECUTION POLICY (#1531): every powershell.exe child this file starts
    carries -ExecutionPolicy Bypass, because a seat whose 5.1 has no policy
    (every scope Undefined => effective Restricted) refuses a bare -File child
    before it runs a line, and the two tests that read a successful run's
    output then go red under pwsh 7 only. Pinned by
    hidden-task-launcher-policy.Tests.ps1, which scans this file's text.
#>

BeforeAll {
    $script:GenPath = Join-Path $PSScriptRoot '..\New-HiddenTaskLauncher.ps1'
    $script:SetPath = Join-Path $PSScriptRoot '..\Set-HiddenTaskLauncher.ps1'
    (Test-Path -LiteralPath $script:GenPath) | Should -Be $true
    (Test-Path -LiteralPath $script:SetPath) | Should -Be $true

    $script:PS51 = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
    $script:Wscript = Join-Path $env:SystemRoot 'System32\wscript.exe'
    (Test-Path -LiteralPath $script:PS51) | Should -Be $true
    (Test-Path -LiteralPath $script:Wscript) | Should -Be $true

    function script:New-GuardFixture {
        param([string]$Name, [string]$Body)
        # a fresh directory per It: this machine's Pester does not clean
        # TestDrive between tests, and a leftover file would pass a pin against
        # an old run
        $dir = Join-Path $TestDrive $Name
        New-Item -ItemType Directory -Path $dir -Force | Out-Null
        $guard = Join-Path $dir 'fixture guard.ps1'
        $argvFile = Join-Path $dir 'argv.txt'
        $cmdFile = Join-Path $dir 'cmdline.txt'
        $text = @"
param(`$Port = 0, `$Label = '', `$Extra = '')
`$line = 'Port=' + `$Port + ';Label=' + `$Label + ';Extra=' + `$Extra
Add-Content -LiteralPath '$argvFile' -Value `$line
[System.IO.File]::WriteAllText('$cmdFile', [Environment]::CommandLine)
$Body
"@
        [System.IO.File]::WriteAllText($guard, $text, (New-Object System.Text.UTF8Encoding($false)))
        return @{ Dir = $dir; Guard = $guard; Argv = $argvFile; Cmd = $cmdFile; Launcher = (Join-Path $dir 'guard.vbs'); Log = (Join-Path $dir 'guard.launcher.log') }
    }

    function script:Invoke-Wscript {
        param([string]$Vbs, [int]$TimeoutMs = 90000)
        # .NET Process, not Start-Process -PassThru: on this fleet the latter
        # never returns an ExitCode (memory: ps51-startprocess-exitcode-null)
        $psi = New-Object System.Diagnostics.ProcessStartInfo
        $psi.FileName = $script:Wscript
        $psi.Arguments = '//B //Nologo "' + $Vbs + '"'
        $psi.UseShellExecute = $false
        $psi.CreateNoWindow = $true
        $psi.RedirectStandardOutput = $true
        $psi.RedirectStandardError = $true
        $p = [System.Diagnostics.Process]::Start($psi)
        $out = $p.StandardOutput.ReadToEnd()
        $err = $p.StandardError.ReadToEnd()
        $p.WaitForExit($TimeoutMs) | Out-Null
        return @{ Code = $p.ExitCode; Out = $out; Err = $err }
    }

    function script:Get-EmbeddedCommand([string]$Vbs) {
        # the command a generated launcher will run, read from the FILE: the
        # generator splits a long one over concatenated literals (rejoined
        # here) and escapes a quote by doubling it (undone here)
        $raw = Get-Content -LiteralPath $Vbs -Raw
        $block = [regex]::Match($raw, '(?s)command = (.*?)\r?\nOn Error Resume Next').Groups[1].Value
        $literal = $block -replace '"\s*&\s*_\s*"', ''
        return (($literal.Substring(1, $literal.Length - 2)) -replace '""', '"')
    }

    # ---- scheduler functions (never touch the machine's real task store) ----
    # global state: $script: inside a function resolves to the script scope of
    # the CALLING file when the call crosses a script boundary, and this mock is
    # invoked from Set-HiddenTaskLauncher.ps1 -- $global: has no such ambiguity.
    function script:New-MockTask {
        param([string]$Execute, [string]$Arguments, [string]$LogonType = 'Interactive', [string]$RunLevel = 'Limited', [string]$UserId = '', [int]$Triggers = 1, [string]$WorkingDirectory = '')
        $a = New-Object pscustomobject -Property @{ Execute = $Execute; Arguments = $Arguments; WorkingDirectory = $WorkingDirectory }
        $p = New-Object pscustomobject -Property @{ UserId = $UserId; LogonType = $LogonType; RunLevel = $RunLevel }
        # NOT `1..$Triggers`: in PowerShell `1..0` is @(1,0), so a drift that drops
        # the last trigger would silently produce TWO of them and the count check
        # could never fail (memory: ps-array-literal-subtraction-trap).
        $triggerList = @()
        for ($i = 0; $i -lt $Triggers; $i++) { $triggerList += 'trigger' }
        $t = New-Object pscustomobject -Property @{ TaskName = 'FixtureTask'; State = 'Ready'; Actions = @($a); Principal = $p; Triggers = $triggerList }
        return $t
    }
    function Get-ScheduledTask {
        [CmdletBinding()] param([string]$TaskName)
        if ($null -eq $global:Mock) { throw "no mock scheduler armed for '$TaskName'" }
        return $global:Mock.Current
    }
    function Set-ScheduledTask {
        [CmdletBinding()] param([string]$TaskName, $Action)
        if ($global:Mock.Refuse) { throw 'Access is denied (mock)' }
        $global:Mock.Registered = $Action
        # DRIFT (#1382 review): a mock that always rebuilds Current from the action
        # it was handed makes the read-back unfalsifiable -- the three refusals then
        # survive their mutants. With Drift set, the registration is accepted but
        # the task store keeps something else, exactly as a real scheduler can.
        $execute = $Action.Execute
        $arguments = $Action.Arguments
        $triggerCount = @($global:Mock.Current.Triggers).Count
        switch ([string]$global:Mock['Drift']) {
            'execute'   { $execute = $global:Mock.Current.Actions[0].Execute }
            'arguments' { $arguments = $arguments + ' -Drifted' }
            'triggers'  { $triggerCount = [Math]::Max(0, $triggerCount - 1) }
        }
        $global:Mock.Current = New-MockTask -Execute $execute -Arguments $arguments `
            -LogonType $global:Mock.Current.Principal.LogonType -RunLevel $global:Mock.Current.Principal.RunLevel `
            -UserId $global:Mock.Current.Principal.UserId -Triggers $triggerCount `
            -WorkingDirectory ([string]$Action.WorkingDirectory)
    }
}

Describe 'New-HiddenTaskLauncher' {
    It 'writes a pure-ASCII, BOM-less vbs that waits and hides (no -WindowStyle)' {
        $f = New-GuardFixture -Name 'gen-shape' -Body 'exit 0'
        $r = & $script:GenPath -LauncherPath $f.Launcher -Execute $script:PS51 -Arguments ('-NoProfile -ExecutionPolicy Bypass -File "' + $f.Guard + '" -Port 18182')
        (Test-Path -LiteralPath $r.Vbs) | Should -Be $true
        $vbs = Get-Content -LiteralPath $f.Launcher -Raw
        $vbs | Should -Match 'Wscript\.Shell'
        $vbs | Should -Match 'shell\.Run\(command, 0, True\)'
        $vbs | Should -Not -Match '-WindowStyle'
        $vbs | Should -Match 'launcher\.log'
        $r.TaskAction | Should -Match '^wscript\.exe //B //Nologo '
        $bytes = [System.IO.File]::ReadAllBytes($f.Launcher)
        ($bytes | Where-Object { $_ -gt 127 }).Count | Should -Be 0
        ($bytes[0..2] -join ',') | Should -Not -Be '239,187,191'
    }

    It 'propagates the guard exit code through the real wscript.exe' {
        $f = New-GuardFixture -Name 'gen-exit7' -Body 'exit 7'
        & $script:GenPath -LauncherPath $f.Launcher -Execute $script:PS51 -Arguments ('-NoProfile -ExecutionPolicy Bypass -File "' + $f.Guard + '" -Port 18182') | Out-Null
        $r = Invoke-Wscript -Vbs $f.Launcher
        $r.Code | Should -Be 7
        (Test-Path -LiteralPath $f.Argv) | Should -Be $true
        (Get-Content -LiteralPath $f.Argv -Raw) | Should -Match 'Port=18182'
        (Test-Path -LiteralPath $f.Log) | Should -Be $true
        (Get-Content -LiteralPath $f.Log -Raw) | Should -Match 'rc=7'
    }

    It 'delivers a spaced path and an unexpanded argument verbatim' {
        $f = New-GuardFixture -Name 'gen argv spaced' -Body 'exit 0'
        # single quotes in the generator call: the text below is what the child
        # must receive, character for character
        $raw = 'a "quoted" $HOME `x value'
        & $script:GenPath -LauncherPath $f.Launcher -Execute $script:PS51 -Arguments ('-NoProfile -ExecutionPolicy Bypass -File "' + $f.Guard + '" -Port 18182 -Label "hello world" -Extra ''' + $raw + '''') | Out-Null
        $r = Invoke-Wscript -Vbs $f.Launcher
        $r.Code | Should -Be 0
        $argv = Get-Content -LiteralPath $f.Argv -Raw
        $argv | Should -Match 'Port=18182'
        $argv | Should -Match 'Label=hello world'
        # the child's OWN command line: the spaced, quoted guard path is intact
        # and $HOME / the backtick were never evaluated by anyone
        $cmd = Get-Content -LiteralPath $f.Cmd -Raw
        $cmd | Should -Match ([regex]::Escape('-File "' + $f.Guard + '"'))
        $cmd | Should -Match ([regex]::Escape($raw))
    }

    It 'keeps a well-formed trailing-backslash argument intact' {
        $f = New-GuardFixture -Name 'gen-trailing-bs' -Body 'exit 0'
        # "\\\\" ends a quoted argument with one literal backslash, per the
        # CommandLineToArgvW rules every native command line follows
        & $script:GenPath -LauncherPath $f.Launcher -Execute $script:PS51 -Arguments ('-NoProfile -ExecutionPolicy Bypass -File "' + $f.Guard + '" -Label "C:\some dir\\"') | Out-Null
        $r = Invoke-Wscript -Vbs $f.Launcher
        $r.Code | Should -Be 0
        (Get-Content -LiteralPath $f.Argv -Raw) | Should -Match ([regex]::Escape('Label=C:\some dir\'))
    }

    It 'splits a command longer than a VBScript line (1023) and still runs it' {
        $f = New-GuardFixture -Name 'gen-long' -Body 'exit 0'
        $long = ('x' * 1400)
        & $script:GenPath -LauncherPath $f.Launcher -Execute $script:PS51 -Arguments ('-NoProfile -ExecutionPolicy Bypass -File "' + $f.Guard + '" -Extra "' + $long + '"') | Out-Null
        $vbs = Get-Content -LiteralPath $f.Launcher -Raw
        ($vbs -split "`n" | Where-Object { $_.Length -gt 1023 }).Count | Should -Be 0
        $r = Invoke-Wscript -Vbs $f.Launcher
        $r.Code | Should -Be 0
        (Get-Content -LiteralPath $f.Argv -Raw) | Should -Match ('Extra=' + $long)
    }

    It 'records a throw as a nonzero exit, not as a silent success' {
        $f = New-GuardFixture -Name 'gen-throw' -Body "throw 'guard exploded'"
        & $script:GenPath -LauncherPath $f.Launcher -Execute $script:PS51 -Arguments ('-NoProfile -ExecutionPolicy Bypass -File "' + $f.Guard + '"') | Out-Null
        $r = Invoke-Wscript -Vbs $f.Launcher
        $r.Code | Should -Not -Be 0
        (Get-Content -LiteralPath $f.Log -Raw) | Should -Match 'rc=-?\d+'
    }

    It 'refuses a non-ASCII command instead of letting wscript corrupt it' {
        $dir = Join-Path $TestDrive 'gen-nonascii'
        New-Item -ItemType Directory -Path $dir -Force | Out-Null
        $l = Join-Path $dir 'guard.vbs'
        { & $script:GenPath -LauncherPath $l -Execute $script:PS51 -Arguments ('-File "C:\d' + [char]233 + 'j' + [char]224 + '\g.ps1"') } | Should -Throw '*ASCII*'
        (Test-Path -LiteralPath $l) | Should -Be $false
    }
}

Describe 'Set-HiddenTaskLauncher (mocked scheduler)' {
    BeforeEach {
        $global:Mock = @{ Current = $null; Registered = $null; Refuse = $false; Drift = $null }
        $global:Mock.Current = New-MockTask -Execute $script:PS51 `
            -Arguments ('-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "C:\fake dir\guard.ps1" -Port 18182 -Label "a b"') `
            -UserId ([System.Security.Principal.WindowsIdentity]::GetCurrent().Name)
        $script:MockDir = Join-Path $TestDrive ('set-' + [guid]::NewGuid().ToString('N'))
        New-Item -ItemType Directory -Path $script:MockDir -Force | Out-Null
    }

    It 'dry run prints before/after and writes nothing' {
        $out = (& $script:SetPath -TaskName 'FixtureTask' -LauncherDir $script:MockDir -DryRun 2>&1) -join "`n"
        $out | Should -Match 'action BEFORE'
        $out | Should -Match 'wscript\.exe //B //Nologo'
        $out | Should -Match 'DRY-RUN'
        (Test-Path -LiteralPath (Join-Path $script:MockDir 'FixtureTask.vbs')) | Should -Be $false
    }

    It 'removes -WindowStyle and keeps every other argument verbatim' {
        $out = (& $script:SetPath -TaskName 'FixtureTask' -LauncherDir $script:MockDir -DryRun 2>&1) -join "`n"
        $out | Should -Match 'launcher command : .*-ExecutionPolicy Bypass -File "C:\\fake dir\\guard\.ps1" -Port 18182 -Label "a b"'
        $out | Should -Not -Match 'launcher command[^\r\n]*WindowStyle'
    }

    It 'real run: writes the launcher, registers wscript, read-back matches' {
        $out = (& $script:SetPath -TaskName 'FixtureTask' -LauncherDir $script:MockDir 2>&1) -join "`n"
        $out | Should -Match 'READ-BACK action\s+: .*wscript\.exe'
        $out | Should -Match 'OK -- the next trigger runs without allocating a console'
        (Test-Path -LiteralPath (Join-Path $script:MockDir 'FixtureTask.vbs')) | Should -Be $true
        $global:Mock.Registered.Execute | Should -Be (Join-Path $env:SystemRoot 'System32\wscript.exe')
        $global:Mock.Registered.Arguments | Should -Be ('//B //Nologo "{0}"' -f (Join-Path $script:MockDir 'FixtureTask.vbs'))
        # the guard arguments survive the gesture untouched -- the .vbs holds
        # them VBScript-escaped ("" for one quote), so undo that one rule and
        # read the command the child will receive
        $vbsText = Get-Content -LiteralPath (Join-Path $script:MockDir 'FixtureTask.vbs') -Raw
        ($vbsText -replace '""', '"') | Should -Match '-Label "a b"'
    }

    It 'preserves a non-empty working directory (and tolerates an empty one)' {
        # the previous It already ran with WorkingDirectory = '': the gesture
        # succeeded, so New-ScheduledTaskAction was never handed an empty value
        $global:Mock.Current = New-MockTask -Execute $script:PS51 `
            -Arguments '-NoProfile -ExecutionPolicy Bypass -File "C:\fake dir\guard.ps1"' -WorkingDirectory 'D:\Production\claudish-relay-po2025' `
            -UserId ([System.Security.Principal.WindowsIdentity]::GetCurrent().Name)
        $out = (& $script:SetPath -TaskName 'FixtureTask' -LauncherDir $script:MockDir 2>&1) -join "`n"
        $out | Should -Match 'OK -- the next trigger runs without allocating a console'
        $global:Mock.Registered.WorkingDirectory | Should -Be 'D:\Production\claudish-relay-po2025'
        $global:Mock.Current.Actions[0].WorkingDirectory | Should -Be 'D:\Production\claudish-relay-po2025'
    }

    It 'removes its launcher when the registration is refused' {        $global:Mock.Refuse = $true
        { & $script:SetPath -TaskName 'FixtureTask' -LauncherDir $script:MockDir } | Should -Throw '*registration refused*'
        (Test-Path -LiteralPath (Join-Path $script:MockDir 'FixtureTask.vbs')) | Should -Be $false
        $global:Mock.Registered | Should -BeNullOrEmpty
    }

    # ---- read-back controls: one It per check, each with the scheduler drifting ----
    # The refusal is what makes "OK" a measured claim rather than a hope. Deleting
    # any one of the three checks must turn exactly one of these red.
    It 'refuses when the scheduler still holds the OLD executable (drift: execute)' {
        $global:Mock.Drift = 'execute'
        { & $script:SetPath -TaskName 'FixtureTask' -LauncherDir $script:MockDir } | Should -Throw '*read-back mismatch*'
        # the launcher is KEPT: the scheduler may already point at it, so removing
        # the file would leave a task aimed at nothing
        (Test-Path -LiteralPath (Join-Path $script:MockDir 'FixtureTask.vbs')) | Should -Be $true
    }

    It 'refuses when the scheduler holds DIFFERENT arguments (drift: arguments)' {
        $global:Mock.Drift = 'arguments'
        { & $script:SetPath -TaskName 'FixtureTask' -LauncherDir $script:MockDir } | Should -Throw '*read-back mismatch*'
        (Test-Path -LiteralPath (Join-Path $script:MockDir 'FixtureTask.vbs')) | Should -Be $true
    }

    It 'refuses when the trigger count changed (drift: triggers)' {
        $global:Mock.Drift = 'triggers'
        { & $script:SetPath -TaskName 'FixtureTask' -LauncherDir $script:MockDir } | Should -Throw '*read-back mismatch*'
        # the drift really removed one: a mock that turned 1 into 2 would pass for
        # the wrong reason (the `1..0` trap this fixture now avoids)
        @($global:Mock.Current.Triggers).Count | Should -Be 0
    }

    It 'refuses a non-interactive principal (a service task draws no console)' {
        $global:Mock.Current = New-MockTask -Execute $script:PS51 -Arguments '-NoProfile -ExecutionPolicy Bypass -File "C:\x.ps1"' -LogonType 'ServiceAccount' -RunLevel 'Highest' -UserId 'SYSTEM'
        { & $script:SetPath -TaskName 'FixtureTask' -LauncherDir $script:MockDir -DryRun } | Should -Throw '*interactive LIMITED*'
    }

    It 'refuses another account''s task' {
        $global:Mock.Current = New-MockTask -Execute $script:PS51 -Arguments '-NoProfile -ExecutionPolicy Bypass -File "C:\x.ps1"' -UserId 'OTHER\someone'
        { & $script:SetPath -TaskName 'FixtureTask' -LauncherDir $script:MockDir -DryRun } | Should -Throw '*another account*'
    }

    It 'refuses an action it cannot parse' {
        $global:Mock.Current = New-MockTask -Execute $script:PS51 -Arguments '-NoProfile -Command "Get-Date"' -UserId ([System.Security.Principal.WindowsIdentity]::GetCurrent().Name)
        { & $script:SetPath -TaskName 'FixtureTask' -LauncherDir $script:MockDir -DryRun } | Should -Throw '*no -File*'
    }

    It 'refuses an action that is not a PowerShell host' {
        $global:Mock.Current = New-MockTask -Execute 'C:\Windows\System32\cmd.exe' -Arguments '/c echo hi' -UserId ([System.Security.Principal.WindowsIdentity]::GetCurrent().Name)
        { & $script:SetPath -TaskName 'FixtureTask' -LauncherDir $script:MockDir -DryRun } | Should -Throw '*not powershell*'
    }
}

Describe 'Set-HiddenTaskLauncher (cmd.exe /c wrapper)' {
    # Birth shape of claudish-sidecar-host-watchdog.ps1. The guard is a REAL
    # file reached through an environment variable, the way the live task
    # reaches %USERPROFILE%: the mock scheduler stands in for the task store
    # only, nothing here touches the machine's real tasks.
    BeforeEach {
        $global:Mock = @{ Current = $null; Registered = $null; Refuse = $false; Drift = $null }
        $script:WrapDir = Join-Path $TestDrive ('wrap-' + [guid]::NewGuid().ToString('N'))
        New-Item -ItemType Directory -Path $script:WrapDir -Force | Out-Null
        $env:HLTVAR = $script:WrapDir
        $guardText = "Write-Output 'GUARD-SPEAKS'`r`nexit 7`r`n"
        [System.IO.File]::WriteAllText((Join-Path $script:WrapDir 'guard.ps1'), $guardText, (New-Object System.Text.UTF8Encoding($false)))
        $script:WrapArgs = '/c powershell.exe -NoProfile -ExecutionPolicy Bypass -File %HLTVAR%\guard.ps1 -ContainerName claudish-proxy 1>>%HLTVAR%\guard.task.out 2>&1'
        # 'cmd.exe' unrooted: the shape the seat's task is registered with
        $global:Mock.Current = New-MockTask -Execute 'cmd.exe' -Arguments $script:WrapArgs `
            -UserId ([System.Security.Principal.WindowsIdentity]::GetCurrent().Name)
    }
    AfterEach {
        Remove-Item Env:\HLTVAR -ErrorAction SilentlyContinue
    }

    It 'dry run accepts the wrapper: cmd.exe stays the child, the tail is verbatim, the guard is found through %HLTVAR%' {
        # no -LauncherDir: the default is the guard's own directory, expanded
        $out = (& $script:SetPath -TaskName 'FixtureTask' -DryRun 2>&1) -join "`n"
        # the launcher command line is compared WHOLE: the BEFORE line carries
        # the registered arguments too, a substring match would pass on it
        $cmdLine = (($out -split "`n") | Where-Object { $_ -match 'launcher command :' }) -join ''
        $cmdLine | Should -Be ('launcher command : {0} {1}' -f (Join-Path $env:SystemRoot 'System32\cmd.exe'), $script:WrapArgs)
        $out | Should -Match 'guard script\s+: %HLTVAR%\\guard\.ps1\s+\(exists: True\)'
        $out | Should -Match ('files\s+: ' + [regex]::Escape((Join-Path $script:WrapDir 'FixtureTask.vbs')))
        $out | Should -Match 'DRY-RUN'
        (Test-Path -LiteralPath (Join-Path $script:WrapDir 'FixtureTask.vbs')) | Should -Be $false
        $global:Mock.Registered | Should -BeNullOrEmpty
    }

    It 'real run: embeds System32 cmd.exe and the UNEXPANDED tail, nothing written outside the guard directory' {
        $out = (& $script:SetPath -TaskName 'FixtureTask' 2>&1) -join "`n"
        $out | Should -Match 'OK -- the next trigger runs without allocating a console'
        $vbs = Join-Path $script:WrapDir 'FixtureTask.vbs'
        (Test-Path -LiteralPath $vbs) | Should -Be $true
        $global:Mock.Registered.Execute | Should -Be (Join-Path $env:SystemRoot 'System32\wscript.exe')
        $global:Mock.Registered.Arguments | Should -Be ('//B //Nologo "{0}"' -f $vbs)
        # read from the FILE, not from the dry-run line: the launcher is what
        # runs. The %VAR% expansion and the redirect are cmd.exe's job, at
        # trigger time, in the task's own environment: the caller's value must
        # not be baked in, or a task would follow the session that hardened it
        $embedded = Get-EmbeddedCommand $vbs
        $embedded | Should -Be ('"{0}" {1}' -f (Join-Path $env:SystemRoot 'System32\cmd.exe'), $script:WrapArgs)
        # the log path is the ONE thing legitimately expanded: it is the
        # launcher's own file, beside the guard
        $vbsRaw = Get-Content -LiteralPath $vbs -Raw
        $vbsRaw | Should -Match ([regex]::Escape('"' + (Join-Path $script:WrapDir 'FixtureTask.launcher.log') + '", 8, True'))
    }

    It 'REAL wscript.exe + cmd.exe: the exit code, the redirected output and the launcher trace all survive' {
        # what the SETTER decided (dry run) is exactly what is executed here
        $out = (& $script:SetPath -TaskName 'FixtureTask' -DryRun 2>&1) -join "`n"
        $m = [regex]::Match($out, 'launcher command : (\S+) (.*)')
        $m.Success | Should -Be $true
        $launcher = Join-Path $script:WrapDir 'real.vbs'
        & $script:GenPath -LauncherPath $launcher -Execute $m.Groups[1].Value -Arguments $m.Groups[2].Value.Trim() | Out-Null
        $r = Invoke-Wscript -Vbs $launcher
        # lesson (c): the redirect is owned by cmd.exe and still captures the
        # launch-time output -- the only thing naming a module that did not import
        $outFile = Join-Path $script:WrapDir 'guard.task.out'
        (Test-Path -LiteralPath $outFile) | Should -Be $true
        (Get-Content -LiteralPath $outFile -Raw) | Should -Match 'GUARD-SPEAKS'
        # the guard's own exit code still reaches the scheduler
        $r.Code | Should -Be 7
        (Get-Content -LiteralPath (Join-Path $script:WrapDir 'real.launcher.log') -Raw) | Should -Match 'rc=7'
    }

    It 'keeps a rooted cmd.exe exactly as registered, in the launcher itself' {
        $global:Mock.Current = New-MockTask -Execute 'D:\Tools\cmd.exe' -Arguments $script:WrapArgs `
            -UserId ([System.Security.Principal.WindowsIdentity]::GetCurrent().Name)
        $out = (& $script:SetPath -TaskName 'FixtureTask' 2>&1) -join "`n"
        $out | Should -Match 'OK -- the next trigger runs without allocating a console'
        (Get-EmbeddedCommand (Join-Path $script:WrapDir 'FixtureTask.vbs')) | Should -Be ('"D:\Tools\cmd.exe" {0}' -f $script:WrapArgs)
    }

    It 'refuses /k (the console would stay open) and any arguments that do not start with /c' {
        $global:Mock.Current = New-MockTask -Execute 'cmd.exe' -Arguments ($script:WrapArgs -replace '^/c ', '/k ') `
            -UserId ([System.Security.Principal.WindowsIdentity]::GetCurrent().Name)
        { & $script:SetPath -TaskName 'FixtureTask' -LauncherDir $script:WrapDir -DryRun } | Should -Throw '*do not start with /c*'
        $global:Mock.Current = New-MockTask -Execute 'cmd.exe' -Arguments '/d /c powershell.exe -NoProfile -ExecutionPolicy Bypass -File x.ps1' `
            -UserId ([System.Security.Principal.WindowsIdentity]::GetCurrent().Name)
        { & $script:SetPath -TaskName 'FixtureTask' -LauncherDir $script:WrapDir -DryRun } | Should -Throw '*do not start with /c*'
    }

    It 'refuses a /c command that is not a PowerShell host, quoted as a whole or not' {
        $global:Mock.Current = New-MockTask -Execute 'cmd.exe' -Arguments '/c cscript.exe //B %HLTVAR%\guard.ps1' `
            -UserId ([System.Security.Principal.WindowsIdentity]::GetCurrent().Name)
        { & $script:SetPath -TaskName 'FixtureTask' -LauncherDir $script:WrapDir -DryRun } | Should -Throw '*not powershell*'
        # a quote around a WHOLE command is cmd.exe's own syntax: not re-parsed
        # here, refused rather than guessed. A quoted token is a host PATH,
        # never a command line -- so this one, which merely ENDS with the
        # host's name and carries a -File, is refused too: without the
        # "starts with the host" rule it would be accepted and run verbatim.
        $global:Mock.Current = New-MockTask -Execute 'cmd.exe' -Arguments ('/c "powershell.exe -NoProfile -ExecutionPolicy Bypass -File %HLTVAR%\guard.ps1"') `
            -UserId ([System.Security.Principal.WindowsIdentity]::GetCurrent().Name)
        { & $script:SetPath -TaskName 'FixtureTask' -LauncherDir $script:WrapDir -DryRun } | Should -Throw '*not powershell*'
        $global:Mock.Current = New-MockTask -Execute 'cmd.exe' -Arguments '/c "copy -File a.ps1 powershell.exe"' `
            -UserId ([System.Security.Principal.WindowsIdentity]::GetCurrent().Name)
        { & $script:SetPath -TaskName 'FixtureTask' -LauncherDir $script:WrapDir -DryRun } | Should -Throw '*not powershell*'
    }

    It 'refuses the wrapper when no -File argument follows the host' {
        $global:Mock.Current = New-MockTask -Execute 'cmd.exe' -Arguments '/c powershell.exe -NoProfile -Command Get-Date' `
            -UserId ([System.Security.Principal.WindowsIdentity]::GetCurrent().Name)
        { & $script:SetPath -TaskName 'FixtureTask' -LauncherDir $script:WrapDir -DryRun } | Should -Throw '*no -File*'
    }

    It 'refuses an executable that is neither a PowerShell host nor cmd.exe' {
        # cmd.exe has its own branch now: the general gate must not have
        # become a dead letter for every OTHER executable
        $global:Mock.Current = New-MockTask -Execute 'C:\Windows\System32\cscript.exe' -Arguments '//B //Nologo %HLTVAR%\guard.ps1' `
            -UserId ([System.Security.Principal.WindowsIdentity]::GetCurrent().Name)
        { & $script:SetPath -TaskName 'FixtureTask' -LauncherDir $script:WrapDir -DryRun } | Should -Throw '*not powershell*'
    }

    It 'accepts a quoted host PATH with spaces, and a host written in mixed case' {
        # a quoted token is a PATH: 'C:\Program Files\PowerShell\7\pwsh.exe' is
        # a host even though it has spaces. Refusing it would refuse the
        # default install of PowerShell 7.
        $global:Mock.Current = New-MockTask -Execute 'cmd.exe' -Arguments '/c "C:\Program Files\PowerShell\7\pwsh.exe" -NoProfile -ExecutionPolicy Bypass -File %HLTVAR%\guard.ps1' `
            -UserId ([System.Security.Principal.WindowsIdentity]::GetCurrent().Name)
        $out = (& $script:SetPath -TaskName 'FixtureTask' -LauncherDir $script:WrapDir -DryRun 2>&1) -join "`n"
        $out | Should -Match 'launcher command : '
        $out | Should -Not -Match 'not powershell'
        $global:Mock.Current = New-MockTask -Execute 'cmd.exe' -Arguments '/c PowerShell.EXE -NoProfile -ExecutionPolicy Bypass -File %HLTVAR%\guard.ps1' `
            -UserId ([System.Security.Principal.WindowsIdentity]::GetCurrent().Name)
        $out = (& $script:SetPath -TaskName 'FixtureTask' -LauncherDir $script:WrapDir -DryRun 2>&1) -join "`n"
        $out | Should -Match 'launcher command : '
        $out | Should -Not -Match 'not powershell'
    }
}
