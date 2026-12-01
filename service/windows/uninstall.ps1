<#
.SYNOPSIS
  Remove the Manifold scheduled task and app from Windows. NOT TESTED ON WINDOWS: written and
  reviewed on Linux; try it on a test machine first.

.DESCRIPTION
  In PowerShell opened with "Run as administrator":

      Set-ExecutionPolicy -Scope Process Bypass
      & 'C:\Program Files\Manifold\service\windows\uninstall.ps1'            # keeps settings and data
      & 'C:\Program Files\Manifold\service\windows\uninstall.ps1' -Purge     # also deletes them

  Without -Purge the settings and data in C:\ProgramData\Manifold stay; installing again picks them up.

.PARAMETER Purge
  Also delete C:\ProgramData\Manifold (settings, data, logs).
#>
[CmdletBinding()]
param(
  [switch]$Purge
)

$ErrorActionPreference = 'Stop'
$TaskName = 'Manifold'
$AppDir = Join-Path $env:ProgramFiles 'Manifold'
$BaseDir = Join-Path $env:ProgramData 'Manifold'

$principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  Write-Host 'uninstall.ps1: run me in PowerShell opened with "Run as administrator".' -ForegroundColor Red
  exit 1
}

if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) {
  Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
  Write-Host "Removed the scheduled task '$TaskName'."
}
# The supervisor's Node.js may outlive the task: stop any node.exe running this app's server.
Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" | Where-Object { $_.CommandLine -like "*$AppDir\server\index.js*" } | ForEach-Object {
  Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue
}
Start-Sleep -Seconds 1

# Run from inside the app folder? Step out of it so it can be deleted.
if ($PWD.Path -like "$AppDir*") { Set-Location $env:SystemRoot }
if (Test-Path -LiteralPath $AppDir) {
  Remove-Item -LiteralPath $AppDir -Recurse -Force
  Write-Host "Removed $AppDir."
}

if ($Purge) {
  if (Test-Path -LiteralPath $BaseDir) { Remove-Item -LiteralPath $BaseDir -Recurse -Force }
  Write-Host "Removed the settings, data and logs ($BaseDir)."
} else {
  Write-Host "Kept the settings, data and logs in $BaseDir; installing again picks them up. To delete them: uninstall.ps1 -Purge"
}
