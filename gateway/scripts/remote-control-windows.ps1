[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)]
  [ValidateSet("Start", "Stop", "Status")]
  [string]$Action,
  [switch]$NoBrowser,
  [switch]$Json
)

$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent $PSScriptRoot
$ServerTaskName = "CodexRemote"

function Get-RemoteTask {
  param([string]$Name)
  $task = Get-ScheduledTask -TaskName $Name -ErrorAction SilentlyContinue
  if ($task -and $task.Actions.WorkingDirectory -ne $Root) {
    throw "Scheduled task $Name belongs to another checkout: $($task.Actions.WorkingDirectory)"
  }
  return $task
}

function Get-RemoteProcesses {
  $entry = Join-Path $Root "dist-server\server\index.js"
  $background = Join-Path $Root "scripts\background-task-windows.mjs"
  $hidden = Join-Path $Root "scripts\run-hidden-windows.vbs"
  Get-CimInstance Win32_Process -Filter "Name LIKE 'node%.exe' OR Name = 'wscript.exe'" |
    Where-Object {
      $cmd = $_.CommandLine
      $cmd -and (
        ($_.Name -like "node*.exe" -and $cmd.Contains($entry)) -or
        ($_.Name -like "node*.exe" -and $cmd.Contains($background) -and $cmd -match '(?:^|\s)"?server"?(?:\s|$)') -or
        ($_.Name -eq "wscript.exe" -and $cmd.Contains($hidden) -and $cmd -match '(?:^|\s)"?server"?(?:\s|$)'))
    }
}

function Wait-HttpReady {
  param([string]$Url, [int]$Seconds = 30)
  $deadline = [DateTime]::UtcNow.AddSeconds($Seconds)
  do {
    try {
      $response = Invoke-WebRequest -Uri $Url -UseBasicParsing -TimeoutSec 2
      if ($response.StatusCode -eq 200) { return }
    } catch { }
    Start-Sleep -Milliseconds 500
  } while ([DateTime]::UtcNow -lt $deadline)
  throw "Local server readiness check timed out: $Url. Check the scheduled task and server logs."
}

$port = if ($env:PORT) { $env:PORT } else { "4545" }
$envPath = Join-Path $Root ".env"
if (Test-Path -LiteralPath $envPath) {
  foreach ($line in [System.IO.File]::ReadAllLines($envPath, [System.Text.Encoding]::UTF8)) {
    if (-not $env:PORT -and $line -match '^\s*PORT\s*=\s*["'']?(\d+)') { $port = $Matches[1] }
  }
}
$localUrl = "http://127.0.0.1:$port"

if ($Action -eq "Status") {
  if ($Json) {
    $task = Get-ScheduledTask -TaskName $ServerTaskName -ErrorAction SilentlyContinue
    $conflict = $task -and $task.Actions.WorkingDirectory -ne $Root
    $processes = @(Get-RemoteProcesses)
    $entry = Join-Path $Root "dist-server\server\index.js"
    $backend = @($processes | Where-Object { $_.Name -like "node*.exe" -and $_.CommandLine.Contains($entry) })
    @{
      installed = [bool]$task
      running = [bool]($backend.Count -gt 0)
      enabled = [bool]($task -and $task.State -ne "Disabled")
      conflict = [bool]$conflict
    } | ConvertTo-Json -Compress
    return
  }
  $task = Get-RemoteTask $ServerTaskName
  if ($task) { Write-Host "$ServerTaskName : $($task.State)" }
  else { Write-Host "$ServerTaskName : not installed" }
  Get-RemoteProcesses | Select-Object Name, ProcessId
  try {
    $health = Invoke-RestMethod -Uri "$localUrl/health" -TimeoutSec 2
    Write-Host "Backend: $($health.codex); transport: $($health.transport)."
  } catch {
    Write-Warning "The local backend is not reachable: $localUrl/health"
  }
  return
}

if ($Action -eq "Stop") {
  $task = Get-RemoteTask $ServerTaskName
  if ($task) {
    Disable-ScheduledTask -TaskName $ServerTaskName | Out-Null
    Stop-ScheduledTask -TaskName $ServerTaskName
  }
  # A task termination can leave its child alive on some Task Scheduler versions.
  Get-RemoteProcesses | ForEach-Object { Stop-Process -Id $_.ProcessId -ErrorAction SilentlyContinue }
  $deadline = [DateTime]::UtcNow.AddSeconds(15)
  do {
    $remaining = @(Get-RemoteProcesses)
    if ($remaining.Count -eq 0) { break }
    Start-Sleep -Milliseconds 300
  } while ([DateTime]::UtcNow -lt $deadline)
  if ($remaining.Count -gt 0) {
    throw "A Remote process is still running. PID: $($remaining.ProcessId -join ', ')"
  }
  Write-Host "Local server stopped. Logon startup disabled."
  return
}

if (-not (Test-Path -LiteralPath (Join-Path $Root "dist-server\server\index.js"))) {
  throw "Build output is missing. Run npm run build in $Root first."
}
$serverTask = Get-RemoteTask $ServerTaskName
$nodeRuntimeRoot = Join-Path $env:ProgramData "CodexRemoteNode"
$nodeRuntimePrefix = $nodeRuntimeRoot.TrimEnd('\') + '\'
$hiddenLauncher = Join-Path $PSScriptRoot "run-hidden-windows.vbs"
$wscript = Join-Path $env:WINDIR "System32\wscript.exe"
$serverActionValid = $serverTask -and
  [string]::Equals($serverTask.Actions.Execute, $wscript, [StringComparison]::OrdinalIgnoreCase) -and
  $serverTask.Actions.Arguments.Contains($hiddenLauncher) -and
  $serverTask.Actions.Arguments.Contains($nodeRuntimePrefix) -and
  $serverTask.Actions.Arguments.Contains("background-task-windows.mjs")
$needsMigration = $serverTask -and -not $serverActionValid
if ($needsMigration) {
  & $PSCommandPath -Action Stop -NoBrowser
}
if (-not $serverTask -or $needsMigration) {
  & (Join-Path $PSScriptRoot "install-task-windows.ps1") -NoStart
}
Enable-ScheduledTask -TaskName $ServerTaskName | Out-Null
if ((Get-RemoteTask $ServerTaskName).State -ne "Running") {
  Start-ScheduledTask -TaskName $ServerTaskName
}
Wait-HttpReady "$localUrl/health"
$health = Invoke-RestMethod -Uri "$localUrl/health" -TimeoutSec 3
Write-Host "Codex Remote is ON. Backend: $($health.codex); transport: $($health.transport)."
if ($health.transport -ne "desktop") {
  Write-Warning "Desktop synchronization is unavailable. Open Codex Desktop with its debug endpoint enabled."
}
$openUrl = $localUrl
Write-Host "Open: $openUrl"
if (-not $NoBrowser) { Start-Process $openUrl -WindowStyle Hidden }
