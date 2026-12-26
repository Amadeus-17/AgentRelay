[CmdletBinding()]
param(
    [string]$VoiceDir = $env:DESKDUO_VOICE_DIR,
    [string]$Python = 'python',
    [switch]$CheckOnly,
    [switch]$SkipBase
)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

if (-not $VoiceDir) { $VoiceDir = Join-Path $env:LOCALAPPDATA 'DeskDuo\voice' }
$VoiceDir = [IO.Path]::GetFullPath($VoiceDir)
$bin = Join-Path $VoiceDir 'bin'
$models = Join-Path $VoiceDir 'models'
$sense = Join-Path $models 'sensevoice-small-int8'
$venv = Join-Path $VoiceDir 'venv'
$runtimePython = Join-Path $venv 'Scripts\python.exe'
$worker = Join-Path $bin 'asr-worker.py'
$server = Join-Path $bin 'llama-server.exe'
$baseName = 'qwen2.5-1.5b-instruct-q4_k_m.gguf'
$base = Join-Path $models $baseName
$personal = Join-Path $models 'qwen2.5-1.5b-personal-style-q4_k_m.gguf'
$baseHash = '6a1a2eb6d15622bf3c96857206351ba97e1af16c30d7a74ee38970e434e9407e'

function Test-VoiceFile([string]$File) {
    return ((Test-Path -LiteralPath $File -PathType Leaf) -and (Get-Item -LiteralPath $File).Length -gt 0)
}

function Get-VoiceInventory {
    $pythonReady = $false
    if (Test-VoiceFile $runtimePython) {
        try {
            & $runtimePython -B -c 'import sherpa_onnx, numpy' 2>$null
            $pythonReady = $LASTEXITCODE -eq 0
        } catch { $pythonReady = $false }
    }
    $onnxReady = (Test-VoiceFile (Join-Path $sense 'model.int8.onnx')) -and (Test-VoiceFile (Join-Path $sense 'tokens.txt'))
    $serverReady = Test-VoiceFile $server
    $personalReady = Test-VoiceFile $personal
    $baseReady = Test-VoiceFile $base
    [pscustomobject]@{
        PythonReady = $pythonReady
        AsrReady = $pythonReady -and $onnxReady -and (Test-VoiceFile $worker)
        LlamaServerReady = $serverReady
        BaseReady = $baseReady
        PersonalReady = $personalReady
        StyleReady = $serverReady -and ($personalReady -or $baseReady)
        Examples = Test-VoiceFile (Join-Path $VoiceDir 'style_examples.json')
    }
}

if ($CheckOnly) { Get-VoiceInventory; return }

function Receive-VoiceArtifact([string]$Uri, [string]$Destination, [string]$Sha256) {
    $partial = "$Destination.partial"
    try {
        Invoke-WebRequest -UseBasicParsing -Uri $Uri -OutFile $partial
    } catch { throw "Download failed: $([IO.Path]::GetFileName($Destination))" }
    if (-not (Test-VoiceFile $partial)) { throw 'Empty download.' }
    if ($Sha256 -and (Get-FileHash -LiteralPath $partial -Algorithm SHA256).Hash -ne $Sha256) {
        throw "Checksum mismatch: $([IO.Path]::GetFileName($Destination))"
    }
    Move-Item -LiteralPath $partial -Destination $Destination -Force
}

function Install-VoiceAsr {
    if (-not (Test-VoiceFile $runtimePython)) {
        & $Python -m venv $venv
        if ($LASTEXITCODE) { throw 'Python 3.10-3.12 x64 with venv is required.' }
    }
    & $runtimePython -m pip install --disable-pip-version-check 'sherpa-onnx>=1.12,<2' numpy
    if ($LASTEXITCODE) { throw 'Python package installation failed.' }
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'asr-worker.py') -Destination $worker -Force
    if ((Test-VoiceFile (Join-Path $sense 'model.int8.onnx')) -and (Test-VoiceFile (Join-Path $sense 'tokens.txt'))) { return }
    $name = 'sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2024-07-17'
    $archive = Join-Path $stage 'sensevoice.tar.bz2'
    Receive-VoiceArtifact "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/$name.tar.bz2" $archive ''
    & tar.exe -xf $archive -C $stage "$name/model.int8.onnx" "$name/tokens.txt" "$name/LICENSE"
    if ($LASTEXITCODE) { throw 'Failed to unpack SenseVoice.' }
    foreach ($file in @('model.int8.onnx', 'tokens.txt', 'LICENSE')) {
        Copy-Item -LiteralPath (Join-Path $stage "$name\$file") -Destination $sense -Force
    }
}

function Install-VoiceLlama {
    if (Test-VoiceFile $server) { return }
    # x64 CPU builds ship the AVX2 backend and runtime CPU dispatch DLLs.
    $releases = Invoke-RestMethod -Uri 'https://api.github.com/repos/ggml-org/llama.cpp/releases?per_page=10'
    $asset = $null
    foreach ($release in $releases) {
        $candidate = $release.assets | Where-Object { $_.name -match '^llama-(b\d+-)?bin-win-(cpu-x64|avx2-x64|avx2-x86_64)\.zip$' -and $_.digest -match '^sha256:[0-9a-f]{64}$' } |
            Select-Object -First 1
        if ($candidate) { $asset = $candidate; break }
    }
    if (-not $asset) { throw 'No verified llama.cpp Windows x64 CPU build found.' }
    $zip = Join-Path $stage 'llama.zip'
    Receive-VoiceArtifact $asset.browser_download_url $zip ($asset.digest.Substring(7))
    $unpacked = Join-Path $stage 'llama'
    Expand-Archive -LiteralPath $zip -DestinationPath $unpacked
    $exe = Get-ChildItem -LiteralPath $unpacked -File -Recurse -Filter 'llama-server.exe' | Select-Object -First 1
    if (-not $exe) { throw 'The package has no llama-server.exe.' }
    Get-ChildItem -LiteralPath $exe.DirectoryName -File -Filter '*.dll' | Copy-Item -Destination $bin -Force
    Copy-Item -LiteralPath $exe.FullName -Destination $server -Force
}

if (-not [Environment]::Is64BitOperatingSystem) { throw 'Windows x64 required.' }
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$stage = Join-Path $VoiceDir ('install-' + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Force -Path $stage, $bin, $sense | Out-Null
try {
    try {
        $cores = (Get-CimInstance Win32_Processor | Measure-Object -Property NumberOfCores -Sum).Sum
    } catch { $cores = [Environment]::ProcessorCount }
    Set-Content -LiteralPath (Join-Path $VoiceDir 'physical-cores.txt') -Value ([int]$cores) -Encoding ascii
    Write-Host '[1/3] Python and SenseVoice Small int8'
    Install-VoiceAsr
    Write-Host '[2/3] llama.cpp CPU server'
    Install-VoiceLlama
    Write-Host '[3/3] Qwen2.5 Instruct Q4_K_M'
    if ($SkipBase -or (Test-VoiceFile $personal)) {
        Write-Host 'Skipping base Qwen2.5 download (personal model present or -SkipBase set).'
    } elseif (-not (Test-VoiceFile $base) -or (Get-FileHash -LiteralPath $base -Algorithm SHA256).Hash -ne $baseHash) {
        Receive-VoiceArtifact "https://huggingface.co/Qwen/Qwen2.5-1.5B-Instruct-GGUF/resolve/main/$baseName" $base $baseHash
    }
    $examples = Join-Path $PSScriptRoot '..\..\..\tools\voice-style-train\data\style_examples.json'
    if (Test-VoiceFile $examples) { Copy-Item -LiteralPath $examples -Destination $VoiceDir -Force }
    $result = Get-VoiceInventory
    $result
    if (-not $result.AsrReady -or (-not $SkipBase -and -not $result.StyleReady) -or ($SkipBase -and -not $result.LlamaServerReady)) { throw 'Voice runtime check failed.' }
} finally {
    $resolved = (Resolve-Path -LiteralPath $stage).ProviderPath
    if ((Split-Path -Parent $resolved) -eq (Resolve-Path -LiteralPath $VoiceDir).ProviderPath -and
        (Split-Path -Leaf $resolved) -match '^install-[a-f0-9]{32}$') {
        Remove-Item -LiteralPath $resolved -Force -Recurse
    }
}
