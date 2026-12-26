[CmdletBinding()]
param(
    [string]$TargetDir = "$env:LOCALAPPDATA\DeskDuo\butler\live2d"
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

[void][IO.Directory]::CreateDirectory($TargetDir)

# 1. Live2D Cubism 5 Core runtime for WebGL rendering
$corePath = Join-Path $TargetDir 'live2dcubismcore.min.js'
if (!(Test-Path -LiteralPath $corePath)) {
    Write-Host 'Downloading Live2D Cubism Core...'
    Invoke-WebRequest -Uri 'https://cubism.live2d.com/sdk-web/cubismcore/live2dcubismcore.min.js' -OutFile $corePath -TimeoutSec 60
}

# 2. Classic open-source Makise Kurisu Live2D fan model (Linaqruf/kurisu-04, non-commercial fan license, credit @linaqruf_)
$modelDir = Join-Path $TargetDir 'kurisu-04'
$modelJson = Join-Path $modelDir 'Kurisu04.model3.json'
if (!(Test-Path -LiteralPath $modelJson)) {
    $tmp = Join-Path $TargetDir '_kurisu04_repo'
    if (Test-Path -LiteralPath $tmp) { Remove-Item -LiteralPath $tmp -Recurse -Force }
    Write-Host 'Cloning Linaqruf/kurisu-04 (model/Kurisu04 only)...'
    git clone --depth 1 --filter=blob:none --sparse 'https://github.com/Linaqruf/kurisu-04.git' $tmp
    Push-Location $tmp
    try {
        git sparse-checkout set 'model/Kurisu04'
    } finally {
        Pop-Location
    }
    if (Test-Path -LiteralPath $modelDir) { Remove-Item -LiteralPath $modelDir -Recurse -Force }
    [void][IO.Directory]::CreateDirectory($modelDir)
    Copy-Item -Path "$tmp\model\Kurisu04\*" -Destination $modelDir -Recurse -Force
    if (Test-Path -LiteralPath "$tmp\LICENSE.md") {
        Copy-Item -LiteralPath "$tmp\LICENSE.md" -Destination "$modelDir\LICENSE.md" -Force
    }
    Remove-Item -LiteralPath $tmp -Recurse -Force
}

$files = Get-ChildItem -LiteralPath $TargetDir -Recurse -File
$mb = [Math]::Round((($files | Measure-Object -Property Length -Sum).Sum / 1MB), 2)
Write-Host "Amadeus Live2D assets ready in $TargetDir ($($files.Count) files, $mb MB)."
