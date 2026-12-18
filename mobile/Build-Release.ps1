param(
    [string]$AndroidSdk = $env:ANDROID_HOME,
    [string]$SigningDirectory = (Join-Path $env:LOCALAPPDATA 'DeskDuo\AndroidSigning'),
    [string]$Output,
    [switch]$UsePasswordFile
)

$ErrorActionPreference = 'Stop'
if (-not $AndroidSdk) { $AndroidSdk = $env:ANDROID_SDK_ROOT }
if (-not $AndroidSdk -or -not $env:JAVA_HOME) { throw 'Set ANDROID_HOME and JAVA_HOME before building.' }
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
    & (Join-Path $PSScriptRoot 'Sign-Release.ps1') -UnsignedApk $unsigned -AndroidSdk $AndroidSdk `
        -SigningDirectory $SigningDirectory -Output $Output -UsePasswordFile:$UsePasswordFile
} finally { Pop-Location }
