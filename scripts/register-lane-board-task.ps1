# Prepare a repeating hidden Python task: the hourly lane board by default.
# The saturation organ (#1887) takes the same recipe on its own interval:
#   -Script D:\dev\claudish\scripts\lane-saturation.py -TaskName ClaudishLaneSaturation
#   -EveryMinutes 10 -AtMinute 8
# A script that needs options takes them as one string, written after its path
# exactly as given (#1769, docs/reference/traffic-analysis.md):
#   -ScriptArguments:'--db D:\store.sqlite --dir "D:\a folder" --retain-days 90'
# Keep the colon: under pwsh -File, a separate value that starts with -- is read
# as a parameter name and the run stops on "missing argument".
# Run -WhatIf before registering any of them.
[CmdletBinding(SupportsShouldProcess=$true)]
param(
    [string]$Python = 'C:\Users\jsboi\AppData\Local\Microsoft\WindowsApps\PythonSoftwareFoundation.Python.3.13_qbz5n2kfra8p0\python.exe',
    [string]$Script = 'D:\dev\claudish\scripts\lane-board.py',
    [string]$TaskName = 'ClaudishLaneBoard',
    [ValidateRange(1, 1440)][int]$EveryMinutes = 60,
    [ValidateRange(0, 59)][int]$AtMinute = 23,
    # Empty = <profile>\.claudish\<script name>\<task name>.vbs, one launcher per task.
    [string]$Launcher = '',
    # Empty = the script runs bare. Printable ASCII only: the launcher refuses the rest.
    [string]$ScriptArguments = ''
)
$ErrorActionPreference = 'Stop'
$now = Get-Date
$start = $now.Date.AddHours($now.Hour).AddMinutes($AtMinute)
while ($start -le $now) { $start = $start.AddMinutes($EveryMinutes) }
if (-not $Launcher) {
    $folder = [IO.Path]::GetFileNameWithoutExtension($Script)
    $Launcher = Join-Path $env:USERPROFILE ".claudish\$folder\$TaskName.vbs"
}
$arguments = '"' + $Script + '"'
if ($ScriptArguments) { $arguments += ' ' + $ScriptArguments }
$taskArguments = '//B //Nologo "' + $Launcher + '"'
Write-Output "Task: $TaskName"
Write-Output "User: $env:USERDOMAIN\$env:USERNAME (Limited)"
Write-Output "Schedule: every $EveryMinutes min from minute $AtMinute; first $($start.ToString('yyyy-MM-dd HH:mm:ss')) local"
Write-Output "Launcher: $Launcher"
Write-Output "Launcher Execute: $Python"
Write-Output "Launcher Arguments: $arguments"
Write-Output "Task action: wscript.exe $taskArguments"
if ($PSCmdlet.ShouldProcess($TaskName, "Register a task every $EveryMinutes min")) {
    $dir = Split-Path -Parent $Launcher
    if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir | Out-Null }
    & (Join-Path $PSScriptRoot 'New-HiddenTaskLauncher.ps1') -LauncherPath $Launcher -Execute $Python -Arguments $arguments | Out-Null
    $action = New-ScheduledTaskAction -Execute 'wscript.exe' -Argument $taskArguments
    # No RepetitionDuration: empty repeats indefinitely; MaxValue is rejected.
    # See install-relay-autostart.ps1:69.
    $trigger = New-ScheduledTaskTrigger -Once -At $start -RepetitionInterval (New-TimeSpan -Minutes $EveryMinutes)
    $principal = New-ScheduledTaskPrincipal -UserId "$env:USERDOMAIN\$env:USERNAME" -LogonType Interactive -RunLevel Limited
    # 5 = normal. The default, 7, is below normal: on a loaded machine the task can keep a store's
    # write lock long enough for the other readers of that store to time out.
    $settings = New-ScheduledTaskSettingsSet -Priority 5 -StartWhenAvailable -ExecutionTimeLimit (New-TimeSpan -Minutes 10) -MultipleInstances IgnoreNew
    Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force
}
