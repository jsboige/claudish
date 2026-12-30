# register-lane-board-task.ps1 carries two tasks since #1887: the hourly lane
# board (its defaults) and the ten-minute saturation organ. A default that
# moved would reschedule the board at its next registration, and an interval
# that never reached the trigger would register an hourly organ that prints
# "every 10 min". Register-ScheduledTask is replaced by a recorder: nothing
# here touches the Task Scheduler. Pure ASCII (#519).
Describe 'register-lane-board-task (#1887)' {
    BeforeAll {
        $script:Recipe = Join-Path (Split-Path -Parent $PSScriptRoot) 'register-lane-board-task.ps1'
        # A function wins over the cmdlet of the same name for the child script.
        # It writes into a shared hashtable: inside it, $script: would name the
        # recipe's own scope.
        $Recorder = @{ Seen = $null }
        function Register-ScheduledTask {
            param($TaskName, $Action, $Trigger, $Principal, $Settings, [switch]$Force)
            $Recorder.Seen = [pscustomobject]@{ Name = $TaskName; Action = $Action; Trigger = $Trigger; Principal = $Principal; Settings = $Settings }
        }
        # Proved from a child script BEFORE anything runs the recipe for real: a
        # recorder that did not win would register a live task. Keep this probe ahead
        # of every call to the recipe, here and in the tests below.
        $probe = Join-Path $TestDrive 'which.ps1'
        Set-Content -LiteralPath $probe -Value '(Get-Command Register-ScheduledTask).CommandType' -Encoding ASCII
        if ("$(& $probe)" -ne 'Function') { throw 'the Register-ScheduledTask recorder does not reach a child script' }
        function Get-Line([object[]]$Output, [string]$Label) {
            $hit = @($Output | Where-Object { "$_".StartsWith("${Label}: ") })
            $hit.Count | Should -Be 1
            return "$($hit[0])".Substring($Label.Length + 2)
        }
        function Get-First([object[]]$Output) {
            $text = (Get-Line $Output 'Schedule') -replace '^.*first (.+) local$', '$1'
            return [datetime]::ParseExact($text, 'yyyy-MM-dd HH:mm:ss', [Globalization.CultureInfo]::InvariantCulture)
        }
        $script:Organ = @{ Script = 'D:\dev\claudish\scripts\lane-saturation.py'; TaskName = 'ClaudishLaneSaturation'; EveryMinutes = 10; AtMinute = 8 }
    }

    BeforeEach { $Recorder.Seen = $null }

    It 'keeps the lane board where it was: hourly at :23, same launcher' {
        $before = Get-Date
        $out = @(& $script:Recipe -WhatIf)
        $Recorder.Seen | Should -BeNullOrEmpty
        Get-Line $out 'Task' | Should -Be 'ClaudishLaneBoard'
        Get-Line $out 'Schedule' | Should -BeLike 'every 60 min from minute 23; first *'
        Get-Line $out 'Launcher' | Should -Be (Join-Path $env:USERPROFILE '.claudish\lane-board\ClaudishLaneBoard.vbs')
        $first = Get-First $out
        $first.Minute | Should -Be 23
        $first | Should -BeGreaterThan $before
        ($first - $before).TotalMinutes | Should -BeLessOrEqual 61
    }

    It 'gives the organ its own launcher and the next ten-minute slot' {
        $before = Get-Date
        $organ = $script:Organ
        $out = @(& $script:Recipe @organ -WhatIf)
        $Recorder.Seen | Should -BeNullOrEmpty
        Get-Line $out 'Launcher' | Should -Be (Join-Path $env:USERPROFILE '.claudish\lane-saturation\ClaudishLaneSaturation.vbs')
        $first = Get-First $out
        ($first.Minute % 10) | Should -Be 8
        $first | Should -BeGreaterThan $before
        # 11 = the interval plus the second the script itself takes.
        ($first - $before).TotalMinutes | Should -BeLessOrEqual 11
    }

    It 'registers the interval it printed, under the operator account' {
        $vbs = Join-Path $TestDrive 'organ\ClaudishLaneSaturation.vbs'
        $organ = $script:Organ
        $out = @(& $script:Recipe @organ -Launcher $vbs -Confirm:$false)
        Get-Line $out 'Schedule' | Should -BeLike 'every 10 min from minute 8; first *'
        $Recorder.Seen.Name | Should -Be 'ClaudishLaneSaturation'
        $Recorder.Seen.Trigger.Repetition.Interval | Should -Be 'PT10M'
        $Recorder.Seen.Trigger.Repetition.Duration | Should -BeNullOrEmpty
        "$($Recorder.Seen.Principal.RunLevel)" | Should -Be 'Limited'
        # Normal, not the scheduler's below-normal default of 7.
        $Recorder.Seen.Settings.Priority | Should -Be 5
        $Recorder.Seen.Action.Execute | Should -Be 'wscript.exe'
        $Recorder.Seen.Action.Arguments | Should -BeLike "*$vbs*"
        Get-Content -LiteralPath $vbs -Raw | Should -BeLike '*lane-saturation.py*'
    }

    It 'registers the board hourly when nothing is asked' {
        $vbs = Join-Path $TestDrive 'board\ClaudishLaneBoard.vbs'
        & $script:Recipe -Launcher $vbs -Confirm:$false | Out-Null
        $Recorder.Seen.Name | Should -Be 'ClaudishLaneBoard'
        $Recorder.Seen.Trigger.Repetition.Interval | Should -Be 'PT1H'
        Get-Content -LiteralPath $vbs -Raw | Should -BeLike '*lane-board.py*'
    }

    It 'leaves the command as it was when no script argument is given' {
        $out = @(& $script:Recipe -Script 'D:\job.py' -WhatIf)
        Get-Line $out 'Launcher Arguments' | Should -Be '"D:\job.py"'
    }

    It 'writes the script arguments after the script, as given, into the launcher' {
        $vbs = Join-Path $TestDrive 'job\ClaudishJob.vbs'
        $extra = '--db D:\s.sqlite --dir "D:\a folder" --retain-days 90'
        $out = @(& $script:Recipe -Python 'C:\py\python.exe' -Script 'D:\job.py' -TaskName 'ClaudishJob' -ScriptArguments $extra -Launcher $vbs -Confirm:$false)
        Get-Line $out 'Launcher Arguments' | Should -Be ('"D:\job.py" ' + $extra)
        # The launcher splits the command over several lines and doubles its quotes
        # for VBScript. Put the pieces back together and read what will run.
        $text = Get-Content -LiteralPath $vbs -Raw
        $block = [regex]::Match($text, '(?s)\ncommand = (.*?)\nOn Error Resume Next').Groups[1].Value
        $pieces = @([regex]::Matches($block, '"((?:[^"]|"")*)"') |
            ForEach-Object { $_.Groups[1].Value.Replace('""', '"') })
        $pieces.Count | Should -BeGreaterThan 0
        ($pieces -join '') | Should -Be ('"C:\py\python.exe" "D:\job.py" ' + $extra)
    }

    It 'binds the documented colon form from a -File command line' {
        # A child process has no recorder: -WhatIf is what keeps this run dry.
        $exe = (Get-Process -Id $PID).Path
        $vbs = Join-Path $TestDrive 'never\Never.vbs'
        $out = @(& $exe -NoProfile -ExecutionPolicy Bypass -File $script:Recipe -Script 'D:\job.py' -TaskName 'ClaudishNeverRegistered' -Launcher $vbs '-ScriptArguments:--db D:\s.sqlite --retain-days 90' -WhatIf)
        Get-Line $out 'Launcher Arguments' | Should -Be '"D:\job.py" --db D:\s.sqlite --retain-days 90'
        Test-Path -LiteralPath $vbs | Should -BeFalse
    }

    It 'refuses an interval or a minute outside the clock' {
        { & $script:Recipe -EveryMinutes 0 -WhatIf } | Should -Throw
        { & $script:Recipe -AtMinute 60 -WhatIf } | Should -Throw
    }
}
