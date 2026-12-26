param(
    [Parameter(Mandatory = $true)] [string]$Makensis,
    [Parameter(Mandatory = $true)] [string]$NodeRuntime,
    [string]$Output,
    [string]$GatewayPayload
)

$ErrorActionPreference = 'Stop'
$version = '0.6.3'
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

$outputPath = [IO.Path]::GetFullPath($Output)
New-Item -ItemType Directory -Path (Split-Path -Parent $outputPath) -Force | Out-Null
$jobRoot = Join-Path ([IO.Path]::GetTempPath()) ('deskduo-package-' + [Guid]::NewGuid().ToString('N'))
$compile = Join-Path $jobRoot 'compile'
$stage = Join-Path $jobRoot 'payload'
$stageGateway = Join-Path $stage 'gateway'
$stageNode = Join-Path $stage 'runtime'
$stageScripts = Join-Path $stageGateway 'scripts'
New-Item -ItemType Directory -Path $compile,$stageGateway,$stageNode,$stageScripts -Force | Out-Null

if ($GatewayPayload) {
    # Windows-only releases can use the previously verified production build.
    $gateway = (Resolve-Path -LiteralPath $GatewayPayload).Path
    foreach ($required in @('dist\client\index.html','dist-server\server\index.js','node_modules\express\package.json')) {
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
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'managed-gateway.mjs') -Destination $stage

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
    Write-Host "Installer: $outputPath"
    Write-Host "Installer checksum: $manifest"
    Write-Host "Staging for verification: $stage"
} finally {
    Remove-Item Env:DESKDUO_WINDOWS_OUT, Env:DESKDUO_WINDOWS_STAGE -ErrorAction SilentlyContinue
}
