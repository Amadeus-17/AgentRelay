# Standalone developer build. Never writes to gateway/dist-server, mobile/dist or an installed app.
[CmdletBinding()]
param(
    [string] $AndroidSdk = $env:ANDROID_HOME,
    [string] $Jdk = $env:JAVA_HOME
)
$ErrorActionPreference = 'Stop'
$root = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$dest = Join-Path $env:TEMP ("AgentRelay-UsbLab-" + [guid]::NewGuid().ToString('N'))
$assets = Join-Path $dest 'assets'
$public = Join-Path $assets 'public'
$server = Join-Path $dest 'server-build'
[void](New-Item -ItemType Directory -Path $public -Force)
$oldAndroid = $env:ANDROID_HOME
$oldJava = $env:JAVA_HOME
Push-Location -LiteralPath $root
try {
    $env:ANDROID_HOME = $AndroidSdk
    $env:JAVA_HOME = $Jdk
    Set-Location -LiteralPath (Join-Path $root 'gateway')
    & .\node_modules\.bin\tsc.cmd -p tsconfig.server.json --outDir $server --sourceMap false
    if ($LASTEXITCODE -ne 0) { throw '实验服务编译失败。' }
    '{"type":"module"}' | Set-Content -LiteralPath "$server\package.json" -Encoding ascii
    Set-Location -LiteralPath (Join-Path $root 'mobile')
    & .\node_modules\.bin\tsc.cmd --noEmit
    if ($LASTEXITCODE -ne 0) { throw '手机端类型检查失败。' }
    & .\node_modules\.bin\vite.cmd build --config vite.desktop-lab.config.ts --outDir $public --logLevel error
    if ($LASTEXITCODE -ne 0) { throw '手机界面构建失败。' }
    Copy-Item -LiteralPath "$public\desktop-lab.html" -Destination "$public\index.html"
    '{"appId":"local.deskduo.app.desktoplab","appName":"AgentRelay Lab","webDir":"public"}' |
        Set-Content -LiteralPath "$assets\capacitor.config.json" -Encoding ascii
    '[]' | Set-Content -LiteralPath "$assets\capacitor.plugins.json" -Encoding ascii
    Set-Location -LiteralPath (Join-Path $root 'mobile\android')
    & .\gradlew.bat --no-daemon --max-workers 2 --console plain "-PdesktopLabAssets=$assets" :app:assembleDebug
    if ($LASTEXITCODE -ne 0) { throw '实验 APK 构建失败。' }
    Copy-Item -LiteralPath "$dest\android-build\outputs\apk\debug\app-debug.apk" -Destination "$dest\AgentRelay-DesktopLab.apk"
    Write-Output $dest
} finally {
    Pop-Location
    $env:ANDROID_HOME = $oldAndroid
    $env:JAVA_HOME = $oldJava
}
