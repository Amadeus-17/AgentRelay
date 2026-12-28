[CmdletBinding()]
param([Parameter(Mandatory = $true)][string]$Root)
$ErrorActionPreference = "Stop"
$task = Get-ScheduledTask -TaskName "CodexRemote" -ErrorAction SilentlyContinue
$entry = Join-Path $Root "dist-server\server\index.js"
$backend = @(Get-CimInstance Win32_Process -Filter "Name LIKE 'node%.exe'" |
  Where-Object { $_.CommandLine -and $_.CommandLine.Contains($entry) })
@{
  installed = [bool]$task
  running = [bool]($backend.Count -gt 0)
  enabled = [bool]($task -and $task.State -ne "Disabled")
  conflict = [bool]($task -and $task.Actions.WorkingDirectory -ne $Root)
} | ConvertTo-Json -Compress
