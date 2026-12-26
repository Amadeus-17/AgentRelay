[CmdletBinding()]
param(
    [string]$GatewayDir = "$PSScriptRoot\..\..\..\gateway",
    [string]$RelayDir = "$env:LOCALAPPDATA\DeskDuo\relay",
    [switch]$Run
)
$ErrorActionPreference = 'Stop'
$GatewayDir = (Resolve-Path -LiteralPath $GatewayDir).Path
$RelayDir = (Resolve-Path -LiteralPath $RelayDir).Path
$envFile = Join-Path $RelayDir 'relay.env'
if (!(Test-Path -LiteralPath $envFile)) { throw 'Run setup-pc-frpc.ps1 first.' }
if (!(Test-Path -LiteralPath (Join-Path $GatewayDir 'dist-server\server\index.js'))) { throw 'Build gateway first.' }
$node = (Get-Command node.exe).Source
if ($Run) {
    foreach ($line in [IO.File]::ReadAllLines($envFile)) {
        if ($line -match '^(RELAY_(?:ORIGIN|TLS_HOST|TLS_PORT|TLS_CERT_FILE|TLS_KEY_FILE|CERT_SHA256))=(.+)$') {
            [Environment]::SetEnvironmentVariable($Matches[1], $Matches[2], 'Process')
        }
    }
    $logs = Join-Path $env:LOCALAPPDATA 'DeskDuo\logs'
    $null = [IO.Directory]::CreateDirectory($logs)
    $log = Join-Path $logs 'gateway-autostart.log'
    Set-Location -LiteralPath $GatewayDir
    $ErrorActionPreference = 'Continue'
    & $node dist-server/server/index.js 2>&1 | ForEach-Object {
        [IO.File]::AppendAllText($log, "$_" + [char]10, [Text.UTF8Encoding]::new($false))
    }
    exit $LASTEXITCODE
}
$task = 'AgentRelayGateway'
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$runner = '-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "{0}" -Run -GatewayDir "{1}" -RelayDir "{2}"' -f $PSCommandPath, $GatewayDir, $RelayDir
$action = New-ScheduledTaskAction -Execute "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe" -Argument $runner -WorkingDirectory $GatewayDir
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $identity.Name
$settings = New-ScheduledTaskSettingsSet -Hidden -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable
$principal = New-ScheduledTaskPrincipal -UserId $identity.Name -LogonType Interactive -RunLevel Limited
$null = Register-ScheduledTask -TaskName $task -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force
Start-ScheduledTask -TaskName $task
