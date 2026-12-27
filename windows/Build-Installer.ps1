param(
    [Parameter(Mandatory = $true)] [string]$Makensis,
    [Parameter(Mandatory = $true)] [string]$NodeRuntime,
    [string]$WslNodeRuntime,
    [string]$Output,
    [string]$GatewayPayload,
    [switch]$KeepStaging,
    [switch]$StageOnly,
    [ValidatePattern('^\d+\.\d+\.\d+$')] [string]$Version = '0.7.5'
)

$ErrorActionPreference = 'Stop'
$version = $Version
if (-not $Output) { $Output = Join-Path $PSScriptRoot "..\dist\AgentRelay-Windows-$version-x64.exe" }
$workspace = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
$gateway = Join-Path $workspace 'gateway'
$brandIcon = Join-Path $workspace 'docs\brand\agentrelay.ico'
$compiler = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
$framework = Split-Path $compiler -Parent
$nodeDir = (Resolve-Path -LiteralPath $NodeRuntime).Path
$node = Join-Path $nodeDir 'node.exe'
$license = Join-Path $nodeDir 'LICENSE'
$nsis = (Resolve-Path -LiteralPath $Makensis).Path
foreach ($tool in @($compiler, $nsis, $node, $license, $brandIcon)) {
    if (-not (Test-Path -LiteralPath $tool -PathType Leaf)) { throw "Missing installer input: $tool" }
}
$wslNode = $null
if ($WslNodeRuntime) {
    $wslNodeDir = (Resolve-Path -LiteralPath $WslNodeRuntime).Path
    $wslNode = Join-Path $wslNodeDir 'bin\node'
    $wslLicense = Join-Path $wslNodeDir 'LICENSE'
    foreach ($tool in @($wslNode, $wslLicense)) {
        if (-not (Test-Path -LiteralPath $tool -PathType Leaf)) { throw "Missing WSL Node input: $tool" }
    }
    $stream = [IO.File]::OpenRead($wslNode)
    try {
        $header = New-Object byte[] 20
        if ($stream.Read($header, 0, 20) -ne 20 -or $header[0] -ne 127 -or $header[1] -ne 69 -or
            $header[2] -ne 76 -or $header[3] -ne 70 -or $header[4] -ne 2 -or $header[5] -ne 1 -or
            $header[18] -ne 62 -or $header[19] -ne 0) { throw 'WSL Node must be the official Linux x64 executable.' }
    } finally { $stream.Dispose() }
}

$outputPath = [IO.Path]::GetFullPath($Output)
New-Item -ItemType Directory -Path (Split-Path -Parent $outputPath) -Force | Out-Null
$jobRoot = Join-Path ([IO.Path]::GetTempPath()) ('deskduo-package-' + [Guid]::NewGuid().ToString('N'))
$compile = Join-Path $jobRoot 'compile'
$stage = Join-Path $jobRoot 'payload'
$stageGateway = Join-Path $stage 'gateway'
$stageNode = Join-Path $stage 'runtime'
$stageScripts = Join-Path $stageGateway 'scripts'
try {
New-Item -ItemType Directory -Path $compile,$stageGateway,$stageNode,$stageScripts -Force | Out-Null

if ($GatewayPayload) {
    # Windows-only releases can use the previously verified production build.
    $gateway = (Resolve-Path -LiteralPath $GatewayPayload).Path
    foreach ($required in @('dist\client\index.html','dist\desktop-relay\app-server.js','dist-server\server\index.js','dist-server\server\providers\claude\index.js','dist-server\server\providers\claude\wsl-worker.js','dist-server\server\providers\claude\login.js','node_modules\express\package.json')) {
        if (-not (Test-Path -LiteralPath (Join-Path $gateway $required) -PathType Leaf)) { throw "Missing gateway payload: $required" }
    }
    foreach ($item in @('dist','dist-server','node_modules')) {
        Copy-Item -LiteralPath (Join-Path $gateway $item) -Destination $stageGateway -Recurse
    }
} else {
    foreach ($item in @('src','scripts','public','package.json','package-lock.json','index.html','update.html','tsconfig.json','tsconfig.server.json','tsconfig.client.json','vite.config.ts')) {
        Copy-Item -LiteralPath (Join-Path $gateway $item) -Destination $compile -Recurse
    }
    Push-Location -LiteralPath $compile
    try {
        & npm.cmd ci --no-audit --no-fund
        if ($LASTEXITCODE -ne 0) { throw 'Gateway build dependencies failed to install.' }
        & npm.cmd run build
        if ($LASTEXITCODE -ne 0) { throw 'Gateway build failed.' }
    } finally { Pop-Location }
    foreach ($item in @('dist','dist-server')) {
        Copy-Item -LiteralPath (Join-Path $compile $item) -Destination $stageGateway -Recurse
    }
}
foreach ($item in @('package.json','package-lock.json','LICENSE','THIRD_PARTY_NOTICES.md')) {
    Copy-Item -LiteralPath (Join-Path $gateway $item) -Destination $stageGateway -Recurse
}
foreach ($script in @('prepare-terminal.mjs','rotating-log.mjs','terminal-job-windows.ps1')) {
    Copy-Item -LiteralPath (Join-Path $gateway ('scripts\' + $script)) -Destination $stageScripts
}
Copy-Item -LiteralPath $node,$license -Destination $stageNode
if ($wslNode) {
    $stageWsl = Join-Path $stageNode 'wsl'
    New-Item -ItemType Directory -Path $stageWsl -Force | Out-Null
    Copy-Item -LiteralPath $wslNode,$wslLicense -Destination $stageWsl
}
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'managed-gateway.mjs') -Destination $stage
$bridgePayload = Join-Path $stage 'tools\antigravity'
$windowsPayload = Join-Path $stage 'tools\windows'
$claudePayload = Join-Path $stage 'tools\claude'
New-Item -ItemType Directory -Path $bridgePayload,$windowsPayload,$claudePayload -Force | Out-Null
foreach ($entry in @('bridge.mjs','catalog.mjs','native-metadata.mjs','conversation-service.mjs','desktop-controls.mjs','native-interactions.mjs',
    'native-models.mjs','native-queue.mjs','loopback-fetch.mjs','bridge-lock.mjs','MULTIGRAVITY-LICENSE.txt','windows-setup.ps1','README.md')) {
    Copy-Item -LiteralPath (Join-Path $workspace ("tools\antigravity\" + $entry)) -Destination $bridgePayload
}
foreach ($entry in @('AgentRelayUpdate.ps1','CodexDesktop.ps1','CodexDesktopTasks.mjs','Protect-GatewayData.ps1')) {
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot $entry) -Destination $windowsPayload
}
foreach ($entry in @('configure.mjs','check-wsl.mjs','README.md','desktop-presence.mjs',
    'desktop-control.mjs','desktop-control-hook.py','desktop-loopback-peer.py')) {
    Copy-Item -LiteralPath (Join-Path $workspace ("tools\claude\" + $entry)) -Destination $claudePayload
}

if (-not $GatewayPayload) {
    Push-Location -LiteralPath $stageGateway
    try {
        & npm.cmd ci --omit=dev --no-audit --no-fund
        if ($LASTEXITCODE -ne 0) { throw 'Gateway runtime dependencies failed to install.' }
    } finally { Pop-Location }
}

$program = Join-Path $stage 'DeskDuo.exe'
$versionSource = Join-Path $compile 'WindowsVersion.cs'
[IO.File]::WriteAllText($versionSource, @"
using System.Reflection;
[assembly: AssemblyTitle("AgentRelay")]
[assembly: AssemblyProduct("AgentRelay")]
[assembly: AssemblyVersion("$version.0")]
[assembly: AssemblyFileVersion("$version.0")]
[assembly: AssemblyInformationalVersion("$version")]
"@)
$compilerArgs = @(
    '/nologo', '/codepage:65001', '/target:winexe', '/platform:x64', "/out:$program"
    "/win32icon:$brandIcon"
    "/reference:$(Join-Path $framework 'System.Windows.Forms.dll')"
    "/reference:$(Join-Path $framework 'System.Drawing.dll')"
    "/reference:$(Join-Path $framework 'System.Web.Extensions.dll')"
    (Join-Path $PSScriptRoot 'DeskDuoTray.cs')
    (Join-Path $PSScriptRoot 'CodexRecoveryTray.cs')
    (Join-Path $PSScriptRoot 'ClaudeConfig.cs')
    (Join-Path $PSScriptRoot 'ClaudeTray.cs')
    (Join-Path $workspace 'tools\antigravity\AntigravityTray.cs')
    (Join-Path $workspace 'tools\antigravity\AutoUpdateTray.cs')
    $versionSource
)
& $compiler @compilerArgs
if ($LASTEXITCODE -ne 0) { throw 'Windows tray compiler failed.' }

$check = Start-Process -FilePath $program -ArgumentList '--check' -WindowStyle Hidden -Wait -PassThru
if ($check.ExitCode -ne 0) { throw 'Tray runtime files failed validation.' }

$packed = Join-Path $jobRoot 'DeskDuo-installer.exe'
$env:DESKDUO_WINDOWS_OUT = $packed
$env:DESKDUO_WINDOWS_STAGE = $stage
try {
    & $nsis /V2 /INPUTCHARSET UTF8 "/DDESKDUO_VERSION=$version" (Join-Path $PSScriptRoot 'DeskDuo.nsi')
    if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $packed -PathType Leaf)) {
        throw 'Windows installer compile failed.'
    }
    Move-Item -LiteralPath $packed -Destination $outputPath -Force
    $digest = (Get-FileHash -LiteralPath $outputPath -Algorithm SHA256).Hash.ToLowerInvariant()
    $manifest = $outputPath + '.sha256'
    $temporaryManifest = $manifest + '.' + [Guid]::NewGuid().ToString('N') + '.tmp'
    try {
        [IO.File]::WriteAllText($temporaryManifest, ($digest + '  ' + [IO.Path]::GetFileName($outputPath) + "`r`n"), [Text.Encoding]::ASCII)
        Move-Item -LiteralPath $temporaryManifest -Destination $manifest -Force
    } finally {
        if (Test-Path -LiteralPath $temporaryManifest -PathType Leaf) { Remove-Item -LiteralPath $temporaryManifest -Force }
    }
    if (-not $StageOnly) {
        . (Join-Path $PSScriptRoot 'AgentRelayUpdate.ps1')
        Publish-RelayUpdate $outputPath $manifest
    }
    Write-Host "Installer: $outputPath"
    Write-Host "Installer checksum: $manifest"
    if ($KeepStaging) { Write-Host "Staging for verification: $stage" }
} finally {
    Remove-Item Env:DESKDUO_WINDOWS_OUT, Env:DESKDUO_WINDOWS_STAGE -ErrorAction SilentlyContinue
}

} finally {
    if (-not $KeepStaging -and (Test-Path -LiteralPath $jobRoot -PathType Container)) {
        Remove-Item -LiteralPath $jobRoot -Recurse -Force
    }
}
