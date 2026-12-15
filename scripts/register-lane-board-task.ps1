# Prepare the hourly lane board task. Run -WhatIf before registering it.
[CmdletBinding(SupportsShouldProcess=$true)]
param(
    [string]$Python = 'C:\Users\jsboi\AppData\Local\Microsoft\WindowsApps\PythonSoftwareFoundation.Python.3.13_qbz5n2kfra8p0\python.exe',
    [string]$Script = 'D:\dev\claudish\scripts\lane-board.py',
    [string]$TaskName = 'ClaudishLaneBoard'
)
$ErrorActionPreference = 'Stop'
$start = (Get-Date).Date.AddHours((Get-Date).Hour).AddMinutes(23)
if ($start -le (Get-Date)) { $start = $start.AddHours(1) }
$ps = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$command = '& "' + $Python + '" "' + $Script + '"'
$arguments = '-NoProfile -NonInteractive -WindowStyle Hidden -Command "' + $command.Replace('"', '\"') + '"'
Write-Output "Task: $TaskName"
Write-Output "User: $env:USERDOMAIN\$env:USERNAME (Limited)"
Write-Output "Schedule: hourly at minute 23; first $($start.ToString('yyyy-MM-dd HH:mm:ss')) local"
Write-Output "Execute: $ps $arguments"
if ($PSCmdlet.ShouldProcess($TaskName, 'Register hourly lane board task')) {
    $action = New-ScheduledTaskAction -Execute $ps -Argument $arguments
    $trigger = New-ScheduledTaskTrigger -Once -At $start -RepetitionInterval (New-TimeSpan -Hours 1)
    $principal = New-ScheduledTaskPrincipal -UserId "$env:USERDOMAIN\$env:USERNAME" -LogonType Interactive -RunLevel Limited
    $settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -ExecutionTimeLimit (New-TimeSpan -Minutes 10)
    Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force
}
