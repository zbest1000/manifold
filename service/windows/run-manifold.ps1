<#
  Manifold supervisor for Windows: started by the "Manifold" scheduled task at boot (see install.ps1).
  NOT TESTED ON WINDOWS: written and reviewed on Linux; try it on a test machine first.

  It loads the settings file, starts Node.js with the server, and starts it again whenever it exits
  (a crash, or a failed start), waiting 2 s, then longer (up to 60 s) while it keeps failing. It
  never gives up. Node's output goes to <ProgramData>\Manifold\logs\manifold.log (rotated at 10 MB
  between runs, three old files kept).

  Stopping the scheduled task ends this script; the Node.js process it started may keep running,
  so the next start of this script first stops a Node.js left over from the previous one (its pid is
  in logs\manifold.pid). There is no graceful shutdown on Windows (no SIGTERM): Manifold's files are
  written to survive exactly that (docs/wiki/Operations.md, "What happens when it crashes"), so
  nothing that was saved is lost; historian points still in memory can be.

  Parameters (install.ps1 passes them): -AppDir, -ConfigFile, -NodeExe.
#>
param(
  [string]$AppDir = (Split-Path -Parent (Split-Path -Parent $PSScriptRoot)),
  [string]$ConfigFile = (Join-Path $env:ProgramData 'Manifold\manifold.env'),
  [string]$NodeExe = 'node.exe'
)

$ErrorActionPreference = 'Stop'

# ---- settings file: KEY=VALUE lines, '#' comments; nothing is executed ----------------------
function Import-EnvFile([string]$Path) {
  if (-not (Test-Path -LiteralPath $Path)) { return }
  foreach ($raw in Get-Content -LiteralPath $Path) {
    $line = $raw.Trim()
    if ($line -eq '' -or $line.StartsWith('#')) { continue }
    if ($line.StartsWith('export ')) { $line = $line.Substring(7).Trim() }
    $eq = $line.IndexOf('=')
    if ($eq -lt 1) { continue }
    $key = $line.Substring(0, $eq).Trim()
    $value = $line.Substring($eq + 1).Trim()
    if ($key -notmatch '^[A-Za-z_][A-Za-z0-9_]*$') { continue }
    if ($value.Length -ge 2 -and (($value.StartsWith('"') -and $value.EndsWith('"')) -or ($value.StartsWith("'") -and $value.EndsWith("'")))) {
      $value = $value.Substring(1, $value.Length - 2)
    }
    [Environment]::SetEnvironmentVariable($key, $value, 'Process')
  }
}

Import-EnvFile $ConfigFile
if (-not $env:MANIFOLD_DATA_DIR) { $env:MANIFOLD_DATA_DIR = Join-Path $env:ProgramData 'Manifold\data' }
$env:NODE_ENV = 'production'

$logDir = Join-Path $env:ProgramData 'Manifold\logs'
New-Item -ItemType Directory -Force -Path $logDir | Out-Null
$log = Join-Path $logDir 'manifold.log'
$pidFile = Join-Path $logDir 'manifold.pid'
$server = Join-Path $AppDir 'server\index.js'

function Write-Log([string]$Message) {
  $stamp = (Get-Date).ToString('yyyy-MM-ddTHH:mm:ssK')
  Add-Content -LiteralPath $log -Value "$stamp [supervisor] $Message"
}

function Invoke-Rotate {
  if ((Test-Path -LiteralPath $log) -and (Get-Item -LiteralPath $log).Length -gt 10MB) {
    for ($i = 2; $i -ge 1; $i--) {
      $from = "$log.$i"
      if (Test-Path -LiteralPath $from) { Move-Item -LiteralPath $from -Destination "$log.$($i + 1)" -Force }
    }
    Move-Item -LiteralPath $log -Destination "$log.1" -Force
  }
}

# Stop a node.exe left running by a previous run of this script (only if it is running OUR server).
function Stop-Leftover {
  if (-not (Test-Path -LiteralPath $pidFile)) { return }
  $old = (Get-Content -LiteralPath $pidFile -ErrorAction SilentlyContinue | Select-Object -First 1)
  if ($old -match '^\d+$') {
    $p = Get-CimInstance Win32_Process -Filter "ProcessId = $old" -ErrorAction SilentlyContinue
    if ($p -and $p.Name -eq 'node.exe' -and $p.CommandLine -like "*$server*") {
      Write-Log "stopping Node.js $old left over from the previous run"
      Stop-Process -Id $old -Force -ErrorAction SilentlyContinue
      Start-Sleep -Seconds 1
    }
  }
  Remove-Item -LiteralPath $pidFile -Force -ErrorAction SilentlyContinue
}

Stop-Leftover
$delay = 2
while ($true) {
  Invoke-Rotate
  Write-Log "starting: $NodeExe $server"
  $started = Get-Date
  # cmd.exe appends Node's stdout and stderr to the log as they are written.
  $line = '/d /s /c ""{0}" "{1}" >> "{2}" 2>&1"' -f $NodeExe, $server, $log
  $proc = Start-Process -FilePath "$env:SystemRoot\System32\cmd.exe" -ArgumentList $line -WorkingDirectory (Join-Path $AppDir 'server') -WindowStyle Hidden -PassThru
  Start-Sleep -Milliseconds 500
  $node = Get-CimInstance Win32_Process -Filter "ParentProcessId = $($proc.Id) AND Name = 'node.exe'" -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($node) { Set-Content -LiteralPath $pidFile -Value $node.ProcessId }
  $proc.WaitForExit()
  $code = $proc.ExitCode
  Remove-Item -LiteralPath $pidFile -Force -ErrorAction SilentlyContinue
  $ranFor = ((Get-Date) - $started).TotalSeconds
  # A run that lasted 5 minutes was healthy: start again quickly. Otherwise back off, up to 60 s.
  if ($ranFor -gt 300) { $delay = 2 } else { $delay = [Math]::Min($delay * 2, 60) }
  Write-Log "Manifold exited with code $code after $([int]$ranFor) s; starting again in $delay s (exit codes: docs/wiki/Operations.md)"
  Start-Sleep -Seconds $delay
}
