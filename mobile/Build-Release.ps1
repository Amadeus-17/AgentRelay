param(
    [string]$AndroidSdk = $env:ANDROID_HOME,
    [string]$SigningDirectory = (Join-Path $env:LOCALAPPDATA 'DeskDuo\AndroidSigning'),
    [string]$Output = (Join-Path $PSScriptRoot '..\dist\AgentRelay-Android-0.6.22.apk')
)

$ErrorActionPreference = 'Stop'
if (-not $AndroidSdk) { $AndroidSdk = $env:ANDROID_SDK_ROOT }
if (-not $AndroidSdk -or -not $env:JAVA_HOME) { throw 'Set ANDROID_HOME and JAVA_HOME before building.' }

$buildTools = Join-Path $AndroidSdk 'build-tools\35.0.0'
$signTool = Join-Path $buildTools 'apksigner.bat'
$alignTool = Join-Path $buildTools 'zipalign.exe'
$key = Join-Path $SigningDirectory 'DeskDuo.jks'
$passwordFile = Join-Path $SigningDirectory 'key-password.txt'
foreach ($required in @($signTool, $alignTool, $key, $passwordFile)) {
    if (-not (Test-Path -LiteralPath $required -PathType Leaf)) { throw "Missing build input: $required" }
}
$outputFull = [IO.Path]::GetFullPath($Output)
$outputDir = Split-Path -Parent $outputFull
New-Item -ItemType Directory -Path $outputDir -Force | Out-Null
$staging = Join-Path $outputDir ('.apk-' + [guid]::NewGuid().ToString('N'))
$null = New-Item -ItemType Directory -Path $staging
$aligned = Join-Path $staging 'aligned.apk'
$signed = Join-Path $staging 'signed.apk'
$previous = [Environment]::GetEnvironmentVariable('DESKDUO_ANDROID_SIGNING_PASSWORD', 'Process')
Push-Location -LiteralPath $PSScriptRoot
try {
    $env:ANDROID_HOME = $AndroidSdk
    & npm.cmd run sync:android
    if ($LASTEXITCODE -ne 0) { throw 'Android web assets did not build.' }
    Push-Location -LiteralPath android
    try {
        & .\gradlew.bat --no-daemon --max-workers 3 --console plain :app:assembleRelease
        if ($LASTEXITCODE -ne 0) { throw 'Android release build failed.' }
    } finally { Pop-Location }

    $unsigned = Join-Path $PSScriptRoot 'android\app\build\outputs\apk\release\app-release-unsigned.apk'
    & $alignTool -P 16 -f 4 $unsigned $aligned
    if ($LASTEXITCODE -ne 0) { throw 'APK alignment failed.' }
    $env:DESKDUO_ANDROID_SIGNING_PASSWORD = (Get-Content -LiteralPath $passwordFile -Raw).Trim()
    & $signTool sign --ks $key --ks-key-alias deskduo --ks-pass env:DESKDUO_ANDROID_SIGNING_PASSWORD --v4-signing-enabled false --out $signed $aligned
    if ($LASTEXITCODE -ne 0) { throw 'Signing with the existing DeskDuo key failed.' }
    & $signTool verify --verbose $signed
    if ($LASTEXITCODE -ne 0) { throw 'APK signature validation failed.' }
    Move-Item -LiteralPath $signed -Destination $outputFull -Force
    Write-Host $outputFull
} finally {
    [Environment]::SetEnvironmentVariable('DESKDUO_ANDROID_SIGNING_PASSWORD', $previous, 'Process')
    Pop-Location
    foreach ($file in @($aligned, $signed)) {
        if (Test-Path -LiteralPath $file) { Remove-Item -LiteralPath $file }
    }
    if ((Test-Path -LiteralPath $staging) -and -not (Get-ChildItem -LiteralPath $staging -Force)) {
        Remove-Item -LiteralPath $staging
    }
}
