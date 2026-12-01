<#
.SYNOPSIS
  Install or upgrade Manifold as a background service on Windows (a scheduled task that starts at
  boot and restarts Manifold when it stops). NOT TESTED ON WINDOWS: written and reviewed on Linux;
  try it on a test machine first.

.DESCRIPTION
  Run it from the unpacked release folder (manifold-<version>\), in PowerShell opened with
  "Run as administrator":

      Set-ExecutionPolicy -Scope Process Bypass
      .\service\windows\install.ps1

  It checks Node.js 20.19+ is installed; copies the app to C:\Program Files\Manifold; creates
  C:\ProgramData\Manifold\manifold.env with a freshly generated access token if that file does not
  exist yet (and prints the token once); registers the scheduled task "Manifold" that runs at boot
  as the built-in LOCAL SERVICE account (no password, few rights) and starts it; waits until
  Manifold answers on /ready; prints the address to open. Running it again upgrades the app and
  keeps the settings and the data.

  Why a scheduled task: Windows services must speak the Service Control Manager protocol, which
  Node.js does not, so sc.exe cannot run node.exe directly (it would fail with error 1053). A task
  needs nothing extra installed. If you prefer a real Windows service (graceful stop with Ctrl+C,
  visible in services.msc), use NSSM or WinSW, which you download yourself: see
  docs/wiki/Operations.md, "Windows".

  Files: app C:\Program Files\Manifold, settings C:\ProgramData\Manifold\manifold.env,
  data C:\ProgramData\Manifold\data, log C:\ProgramData\Manifold\logs\manifold.log.

.PARAMETER Port
  Port for the web page and the API when the settings file is created (default 5000).
#>
[CmdletBinding()]
param(
  [int]$Port = 5000
)

$ErrorActionPreference = 'Stop'
$TaskName = 'Manifold'
$AppDir = Join-Path $env:ProgramFiles 'Manifold'
$BaseDir = Join-Path $env:ProgramData 'Manifold'
$ConfigFile = Join-Path $BaseDir 'manifold.env'
$DataDir = Join-Path $BaseDir 'data'
$LogDir = Join-Path $BaseDir 'logs'
$SrcDir = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
# The built-in LOCAL SERVICE account, by SID (the name is translated on non-English Windows).
$ServiceSid = New-Object System.Security.Principal.SecurityIdentifier('S-1-5-19')
$ServiceAccount = $ServiceSid.Translate([System.Security.Principal.NTAccount]).Value

function Fail([string]$Message) { Write-Host "install.ps1: $Message" -ForegroundColor Red; exit 1 }

# ---- checks -----------------------------------------------------------------------------
$principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  Fail 'run me in PowerShell opened with "Run as administrator".'
}
foreach ($f in @('server\index.js', 'server\package.json', 'server\node_modules', 'service\windows\run-manifold.ps1')) {
  if (-not (Test-Path -LiteralPath (Join-Path $SrcDir $f))) { Fail "$SrcDir does not look like a Manifold release folder ($f is missing). Run me from the unpacked manifold-<version> folder." }
}
$nodeCmd = Get-Command node.exe -ErrorAction SilentlyContinue
if (-not $nodeCmd) { Fail 'Node.js was not found. Install Node.js 20.19 or newer (the LTS version from https://nodejs.org, "Windows Installer"), open a new PowerShell window, and run me again.' }
$NodeExe = $nodeCmd.Source
$nodeVersion = (& $NodeExe -p 'process.versions.node').Trim()
$parts = $nodeVersion.Split('.') | ForEach-Object { [int]$_ }
if ($parts[0] -lt 20 -or ($parts[0] -eq 20 -and $parts[1] -lt 19)) { Fail "Node.js $nodeVersion is too old: Manifold needs 20.19 or newer." }
if ($NodeExe -like "$env:USERPROFILE*") { Fail "Node.js is installed in your user profile ($NodeExe); the service account cannot use it there. Install it for all users (the nodejs.org installer does), then run me again." }
$Version = if (Test-Path -LiteralPath (Join-Path $SrcDir 'VERSION')) { (Get-Content -LiteralPath (Join-Path $SrcDir 'VERSION') -TotalCount 1).Trim() } else { (& $NodeExe -p "require('$($SrcDir -replace '\\', '/')/server/package.json').version").Trim() }
Write-Host "Node.js $nodeVersion at $NodeExe"
Write-Host "Installing Manifold $Version"

# ---- stop a running copy -----------------------------------------------------------------
$existing = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
if ($existing) {
  Write-Host 'Stopping the running Manifold'
  Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
}
Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" | Where-Object { $_.CommandLine -like "*$AppDir\server\index.js*" } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
Start-Sleep -Seconds 1

# ---- copy the app (new folder, then swap) -------------------------------------------------
$staging = "$AppDir.new"
if (Test-Path -LiteralPath $staging) { Remove-Item -LiteralPath $staging -Recurse -Force }
New-Item -ItemType Directory -Path $staging | Out-Null
foreach ($item in @('server', 'bin', 'service', 'VERSION', 'LICENSE', 'CHANGELOG.md', 'INSTALL.txt', 'manifold.env.example')) {
  $from = Join-Path $SrcDir $item
  if (Test-Path -LiteralPath $from) { Copy-Item -LiteralPath $from -Destination $staging -Recurse -Force }
}
if (Test-Path -LiteralPath (Join-Path $SrcDir 'client\dist')) {
  New-Item -ItemType Directory -Path (Join-Path $staging 'client') | Out-Null
  Copy-Item -LiteralPath (Join-Path $SrcDir 'client\dist') -Destination (Join-Path $staging 'client') -Recurse -Force
}
# A data folder from running bin\manifold.cmd by hand is not part of the app.
foreach ($d in @('server\data', 'data')) { $p = Join-Path $staging $d; if (Test-Path -LiteralPath $p) { Remove-Item -LiteralPath $p -Recurse -Force } }
if (Test-Path -LiteralPath $AppDir) { Remove-Item -LiteralPath $AppDir -Recurse -Force }
Move-Item -LiteralPath $staging -Destination $AppDir

# ---- settings, data and log folders --------------------------------------------------------
foreach ($d in @($BaseDir, $DataDir, $LogDir)) { New-Item -ItemType Directory -Force -Path $d | Out-Null }
$TokenCreated = $null
if (Test-Path -LiteralPath $ConfigFile) {
  Write-Host "Keeping the existing settings file $ConfigFile"
} else {
  $bytes = New-Object byte[] 32
  [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
  $TokenCreated = -join ($bytes | ForEach-Object { $_.ToString('x2') })
  $content = @(
    '# Manifold settings, read by the Manifold task at start. Change a value, then restart the task:',
    '#   Stop-ScheduledTask Manifold; Start-ScheduledTask Manifold',
    "# Created by install.ps1 on $((Get-Date).ToString('u')). Every setting: $AppDir\manifold.env.example",
    '',
    '# Access token: the web page asks for it once. Keep it secret.',
    "MANIFOLD_AUTH_TOKEN=$TokenCreated",
    '',
    '# Port of the web page and the API.',
    "PORT=$Port",
    '',
    '# Where Manifold keeps its configuration and data.',
    "MANIFOLD_DATA_DIR=$DataDir"
  )
  # ASCII, no byte-order mark: the server's own .env reader and the supervisor read it as plain text.
  [System.IO.File]::WriteAllLines($ConfigFile, $content, (New-Object System.Text.ASCIIEncoding))
}

# Permissions: the service account may read the settings and change the data and the log;
# only administrators and SYSTEM can read the settings file otherwise (it holds the token).
# SIDs: S-1-5-32-544 Administrators, S-1-5-18 SYSTEM, S-1-5-19 LOCAL SERVICE.
function Grant-Only([string]$Path, [string[]]$Grants) {
  & icacls.exe $Path /inheritance:r /grant:r @Grants | Out-Null
  if ($LASTEXITCODE -ne 0) { Fail "setting permissions on $Path with icacls failed (exit $LASTEXITCODE)." }
}
Grant-Only $ConfigFile @('*S-1-5-32-544:F', '*S-1-5-18:F', '*S-1-5-19:R')
foreach ($d in @($DataDir, $LogDir)) { Grant-Only $d @('*S-1-5-32-544:(OI)(CI)F', '*S-1-5-18:(OI)(CI)F', '*S-1-5-19:(OI)(CI)M') }
# The supervisor creates the log folder's files and reads the settings; the base folder must be listable.
& icacls.exe $BaseDir /grant '*S-1-5-19:RX' | Out-Null

# ---- the scheduled task ------------------------------------------------------------------
$runner = Join-Path $AppDir 'service\windows\run-manifold.ps1'
$psArgs = "-NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$runner`" -AppDir `"$AppDir`" -ConfigFile `"$ConfigFile`" -NodeExe `"$NodeExe`""
$action = New-ScheduledTaskAction -Execute "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe" -Argument $psArgs -WorkingDirectory $AppDir
$trigger = New-ScheduledTaskTrigger -AtStartup
$taskPrincipal = New-ScheduledTaskPrincipal -UserId $ServiceAccount -LogonType ServiceAccount -RunLevel Limited
# No time limit; if the supervisor itself ever stops, Task Scheduler starts it again every minute.
$settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 9999 -RestartInterval (New-TimeSpan -Minutes 1) `
  -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -MultipleInstances IgnoreNew
Register-ScheduledTask -TaskName $TaskName -Description 'Manifold industrial data server (service/windows/install.ps1)' `
  -Action $action -Trigger $trigger -Principal $taskPrincipal -Settings $settings -Force | Out-Null
Start-ScheduledTask -TaskName $TaskName

# ---- wait until it answers ---------------------------------------------------------------
$portInUse = $Port
foreach ($l in Get-Content -LiteralPath $ConfigFile) { if ($l -match '^\s*PORT\s*=\s*(\d+)') { $portInUse = [int]$Matches[1] } }
$ready = $false
for ($i = 0; $i -lt 60 -and -not $ready; $i++) {
  try {
    $r = Invoke-WebRequest -UseBasicParsing -Uri "http://127.0.0.1:$portInUse/ready" -TimeoutSec 2
    $ready = ($r.StatusCode -eq 200)
  } catch {
    Start-Sleep -Seconds 1
  }
}
if (-not $ready) {
  Write-Host ''
  Write-Host 'Manifold did not become ready. The end of its log:' -ForegroundColor Yellow
  if (Test-Path -LiteralPath (Join-Path $LogDir 'manifold.log')) { Get-Content -LiteralPath (Join-Path $LogDir 'manifold.log') -Tail 30 }
  Fail "see the log above (full log: $LogDir\manifold.log)."
}

$ip = (Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue | Where-Object { $_.IPAddress -notlike '127.*' -and $_.IPAddress -notlike '169.254.*' } | Select-Object -First 1).IPAddress
Write-Host ''
Write-Host "Manifold $Version is running (scheduled task '$TaskName', account $ServiceAccount)." -ForegroundColor Green
Write-Host "  Open:      http://$(if ($ip) { $ip } else { '<this computer>' }):$portInUse   (from this computer: http://localhost:$portInUse)"
if ($TokenCreated) {
  Write-Host "  Token:     $TokenCreated"
  Write-Host "             The web page asks for it once. It is stored in $ConfigFile (administrators only)"
  Write-Host '             and is not shown again: copy it now.'
} else {
  Write-Host "  Token:     unchanged, in $ConfigFile"
}
Write-Host "  Settings:  $ConfigFile   (then: Stop-ScheduledTask Manifold; Start-ScheduledTask Manifold)"
Write-Host "  Data:      $DataDir"
Write-Host "  Log:       $LogDir\manifold.log"
Write-Host "  Firewall:  to reach it from other computers, allow the port, for example:"
Write-Host "             New-NetFirewallRule -DisplayName 'Manifold' -Direction Inbound -Protocol TCP -LocalPort $portInUse -Action Allow"
