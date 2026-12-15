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
$launcher = Join-Path $env:USERPROFILE '.claudish\lane-board\ClaudishLaneBoard.vbs'
$arguments = '"' + $Script + '"'
$taskArguments = '//B //Nologo "' + $launcher + '"'
Write-Output "Task: $TaskName"
Write-Output "User: $env:USERDOMAIN\$env:USERNAME (Limited)"
Write-Output "Schedule: hourly at minute 23; first $($start.ToString('yyyy-MM-dd HH:mm:ss')) local"
Write-Output "Launcher: $launcher"
Write-Output "Launcher Execute: $Python"
Write-Output "Launcher Arguments: $arguments"
Write-Output "Task action: wscript.exe $taskArguments"
if ($PSCmdlet.ShouldProcess($TaskName, 'Register hourly lane board task')) {
    $dir = Split-Path -Parent $launcher
    if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir | Out-Null }
    & (Join-Path $PSScriptRoot 'New-HiddenTaskLauncher.ps1') -LauncherPath $launcher -Execute $Python -Arguments $arguments | Out-Null
    $action = New-ScheduledTaskAction -Execute 'wscript.exe' -Argument $taskArguments
    # No RepetitionDuration: empty repeats indefinitely; MaxValue is rejected.
    # See install-relay-autostart.ps1:69.
    $trigger = New-ScheduledTaskTrigger -Once -At $start -RepetitionInterval (New-TimeSpan -Hours 1)
    $principal = New-ScheduledTaskPrincipal -UserId "$env:USERDOMAIN\$env:USERNAME" -LogonType Interactive -RunLevel Limited
    $settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -ExecutionTimeLimit (New-TimeSpan -Minutes 10) -MultipleInstances IgnoreNew
    Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force
}
