[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$ServerIp,
    [ValidateRange(1,65535)][int]$FrpPort = 17000,
    [Parameter(Mandatory)][ValidatePattern('^[0-9a-fA-F]{64}$')][string]$Token,
    [Parameter(Mandatory)][string]$FrpsCaCertPath,
    [ValidateRange(1,65535)][int]$LocalPort = 4546,
    [ValidateRange(1,65535)][int]$RemotePort = 18443,
    [string]$InstallDir = "$env:LOCALAPPDATA\DeskDuo\relay",
    [string]$FrpcPath
)

$ErrorActionPreference = 'Stop'
$address = [Net.IPAddress]::Parse($ServerIp)
if ($address.AddressFamily -ne 'InterNetwork' -or $address.ToString() -ne $ServerIp) { throw 'Expected an IPv4 address.' }
$InstallDir = [IO.Path]::GetFullPath($InstallDir)
if ($InstallDir.TrimEnd('\') -eq [IO.Path]::GetPathRoot($InstallDir).TrimEnd('\')) { throw 'Use a dedicated install directory.' }
$null = [IO.Directory]::CreateDirectory($InstallDir)
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
& icacls.exe $InstallDir /inheritance:r /grant:r "$($identity.Name):(OI)(CI)F" "SYSTEM:(OI)(CI)F" "Administrators:(OI)(CI)F" | Out-Null
if ($LASTEXITCODE -ne 0) { throw 'Failed to restrict install directory ACL.' }
$ca = Join-Path $InstallDir 'frps-ca.crt'
$source = (Resolve-Path -LiteralPath $FrpsCaCertPath).Path
if ($source -ne $ca) { Copy-Item -LiteralPath $source -Destination $ca -Force }
$cert = Join-Path $InstallDir 'relay-cert.pem'
$key = Join-Path $InstallDir 'relay-key.pem'
$openssl = (Get-Command openssl.exe -ErrorAction SilentlyContinue).Source
if (!$openssl) {
    $git = (Get-Command git.exe).Source
    $openssl = Join-Path (Split-Path (Split-Path $git)) 'usr\bin\openssl.exe'
}
if (!(Test-Path -LiteralPath $cert) -and !(Test-Path -LiteralPath $key)) {
    & $openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -days 3650 -nodes -subj '/CN=AgentRelay' -addext "subjectAltName=IP:$ServerIp" -keyout $key -out $cert
    if ($LASTEXITCODE) { throw 'Failed to generate relay certificate.' }
}
if (!(Test-Path -LiteralPath $key)) { throw 'Missing relay private key.' }
$check = & $openssl x509 -in $cert -noout -checkip $ServerIp
if ($LASTEXITCODE -or $check -notmatch 'does match') { throw 'Check relay certificate SAN before rotating keys.' }
$hash = & $openssl x509 -in $cert -noout -fingerprint -sha256
$pin = (($hash -split '=')[-1] -replace ':','').ToLowerInvariant()
if ($pin -notmatch '^[a-f0-9]{64}$') { throw 'Invalid certificate fingerprint.' }
$envFile = Join-Path $InstallDir 'relay.env'
$relay = @(
    "RELAY_ORIGIN=https://$($ServerIp):$RemotePort"
    'RELAY_TLS_HOST=127.0.0.1'
    "RELAY_TLS_PORT=$LocalPort"
    "RELAY_TLS_CERT_FILE=$cert"
    "RELAY_TLS_KEY_FILE=$key"
    "RELAY_CERT_SHA256=$pin"
)
[IO.File]::WriteAllText($envFile, ($relay -join [char]10) + [char]10, [Text.UTF8Encoding]::new($false))
Write-Host "RELAY_CERT_SHA256=$pin"
$exe = Join-Path $InstallDir 'frpc.exe'
$config = Join-Path $InstallDir 'frpc.toml'
$log = Join-Path $InstallDir 'frpc.log'
$task = 'AgentRelayFrpc'
if ($FrpcPath) {
    $FrpcPath = (Resolve-Path -LiteralPath $FrpcPath).Path
} elseif (-not (Test-Path -LiteralPath $exe)) {
    $package = 'frp_0.61.1_windows_amd64'
    $zip = Join-Path $InstallDir "$package.zip"
    Invoke-WebRequest -UseBasicParsing -Uri "https://github.com/fatedier/frp/releases/download/v0.61.1/$package.zip" -OutFile $zip
    Expand-Archive -LiteralPath $zip -DestinationPath $InstallDir -Force
    $FrpcPath = Join-Path $InstallDir "$package\frpc.exe"
}
if (Get-ScheduledTask -TaskName $task -TaskPath '\' -ErrorAction SilentlyContinue) {
    Stop-ScheduledTask -TaskName $task -TaskPath '\'
    Start-Sleep -Seconds 1
}
if ($FrpcPath -and $FrpcPath -ne $exe) { Copy-Item -LiteralPath $FrpcPath -Destination $exe -Force }
$toml = @"
serverAddr = "$ServerIp"
serverPort = $FrpPort
auth.method = "token"
auth.token = "$Token"
transport.tls.enable = true
transport.tls.trustedCaFile = "./frps-ca.crt"
transport.tls.serverName = "$ServerIp"
loginFailExit = false
log.to = "./frpc.log"
log.level = "info"
log.maxDays = 3

[[proxies]]
name = "agentrelay"
type = "tcp"
localIP = "127.0.0.1"
localPort = $LocalPort
remotePort = $RemotePort
"@
[IO.File]::WriteAllText($config, $toml.Replace("`r`n", "`n") + "`n", [Text.UTF8Encoding]::new($false))
Push-Location -LiteralPath $InstallDir
try { & $exe verify -c $config } finally { Pop-Location }
if ($LASTEXITCODE -ne 0) { throw 'frpc configuration check failed.' }
$action = New-ScheduledTaskAction -Execute $exe -Argument '-c .\frpc.toml' -WorkingDirectory $InstallDir
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $identity.Name
$settings = New-ScheduledTaskSettingsSet -Hidden -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable
$principal = New-ScheduledTaskPrincipal -UserId $identity.Name -LogonType Interactive -RunLevel Limited
$null = Register-ScheduledTask -TaskName $task -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force
$offset = if (Test-Path -LiteralPath $log) { (Get-Item -LiteralPath $log).Length } else { 0 }
Start-ScheduledTask -TaskName $task
foreach ($attempt in 1..20) {
    Start-Sleep -Seconds 1
    if ((Get-ScheduledTask -TaskName $task).State -ne 'Running') { throw "Task stopped. Check $log" }
    if (Test-Path -LiteralPath $log) {
        $stream = [IO.File]::Open($log, 'Open', 'Read', 'ReadWrite')
        try {
            if ($stream.Length -ge $offset) { $stream.Position = $offset }
            $reader = [IO.StreamReader]::new($stream)
            if ($reader.ReadToEnd() -match '\[agentrelay\] start proxy success') {
                Write-Host 'AgentRelayFrpc is running and the proxy is registered.'
                return
            }
        } finally { $stream.Dispose() }
    }
}
throw "Proxy registration not confirmed. Check $log and the server firewall."
