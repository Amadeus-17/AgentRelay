param(
  [Parameter(Mandatory = $true)][string]$Root,
  [Parameter(Mandatory = $true)][ValidateSet("Server")][string]$Target
)
$ErrorActionPreference = "Stop"
$Root = (Resolve-Path -LiteralPath $Root).Path.TrimEnd('\')
$taskName = "CodexRemote"
$role = "server"
$task = Get-ScheduledTask -TaskName $taskName
if ([IO.Path]::GetFullPath($task.Actions.WorkingDirectory).TrimEnd('\') -ne $Root) { throw "Service belongs to another installation." }
if ($task.State -eq "Disabled") { throw "Service is explicitly disabled. Start Remote first." }
$entry = Join-Path $Root "dist-server\server\index.js"
$background = Join-Path $Root "scripts\background-task-windows.mjs"
function Get-OwnedProcesses {
  Get-CimInstance Win32_Process -Filter "Name LIKE 'node%.exe'" |
    Where-Object {
      $line = $_.CommandLine
      $line -and (
        ($_.Name -like "node*.exe" -and $line.Contains($background) -and $line -match "(?:^|\s)`"?$role`"?(?:\s|$)") -or
        ($_.Name -like "node*.exe" -and $line.Contains($entry))
      )
    }
}
$owned = @(Get-OwnedProcesses)
Stop-ScheduledTask -TaskName $taskName
foreach ($item in $owned) {
  $current = Get-CimInstance Win32_Process -Filter "ProcessId = $($item.ProcessId)"
  if ($current -and $current.CommandLine -eq $item.CommandLine) { Stop-Process -Id $item.ProcessId -ErrorAction SilentlyContinue }
}
$deadline = [DateTime]::UtcNow.AddSeconds(15)
do {
  $remaining = @(Get-OwnedProcesses)
  if (-not $remaining) { break }
  Start-Sleep -Milliseconds 300
} while ([DateTime]::UtcNow -lt $deadline)
if ($remaining) { throw "Owned service process is still exiting." }
& (Join-Path $Root "scripts\remote-control-windows.ps1") -Action Start -NoBrowser
