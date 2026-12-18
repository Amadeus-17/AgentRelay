param(
    [Parameter(Mandatory = $true)] [string]$UnsignedApk,
    [string]$AndroidSdk = $env:ANDROID_HOME,
    [string]$SigningDirectory = (Join-Path $env:LOCALAPPDATA 'DeskDuo\AndroidSigning'),
    [string]$Output,
    [switch]$UsePasswordFile
)

# Sign an already-built release with the owner's existing key. Never generates a key.
$ErrorActionPreference = 'Stop'
if (-not $AndroidSdk) { $AndroidSdk = $env:ANDROID_SDK_ROOT }
if (-not $AndroidSdk -or -not $env:JAVA_HOME) { throw 'Set ANDROID_HOME and JAVA_HOME before signing.' }
if (-not $Output) {
    $gradleConfig = Get-Content -Raw -LiteralPath (Join-Path $PSScriptRoot 'android\app\build.gradle')
    $version = [regex]::Match($gradleConfig, '(?m)^\s*versionName\s+"([0-9]+\.[0-9]+\.[0-9]+)"').Groups[1].Value
    if (-not $version) { throw 'Cannot read Android versionName from app/build.gradle.' }
    $Output = Join-Path $PSScriptRoot "..\dist\AgentRelay-Android-$version.apk"
}
$inputApk = (Resolve-Path -LiteralPath $UnsignedApk).Path
$key = Join-Path $SigningDirectory 'DeskDuo.jks'
$passwordFile = Join-Path $SigningDirectory 'key-password.txt'
foreach ($required in @($inputApk, $key)) {
    if (-not (Test-Path -LiteralPath $required -PathType Leaf)) { throw "Missing signing input: $required" }
}
$candidates = @(Get-ChildItem -LiteralPath (Join-Path $AndroidSdk 'build-tools') -Directory | ForEach-Object {
    try {
        $version = [version]$_.Name
        if ($version -ge [version]'34.0.0' -and
            (Test-Path -LiteralPath (Join-Path $_.FullName 'apksigner.bat') -PathType Leaf) -and
            (Test-Path -LiteralPath (Join-Path $_.FullName 'zipalign.exe') -PathType Leaf)) {
            [pscustomobject]@{ Version = $version; Directory = $_.FullName }
        }
    } catch { }
} | Sort-Object Version -Descending)
if ($candidates.Count -eq 0) { throw 'Install Android SDK Build-Tools 34.0.0 or newer.' }
$signTool = Join-Path $candidates[0].Directory 'apksigner.bat'
$alignTool = Join-Path $candidates[0].Directory 'zipalign.exe'
$outputFull = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Output)
if (-not [String]::Equals([IO.Path]::GetExtension($outputFull), '.apk', [StringComparison]::OrdinalIgnoreCase)) {
    throw 'The signed output must have an .apk extension.'
}
foreach ($protected in @($key, $passwordFile)) {
    $protectedPath = if (Test-Path -LiteralPath $protected) { (Resolve-Path -LiteralPath $protected).Path } else { [IO.Path]::GetFullPath($protected) }
    if ([String]::Equals($protectedPath, $outputFull, [StringComparison]::OrdinalIgnoreCase)) {
        throw 'The signed output must not overwrite signing material.'
    }
}
if ([String]::Equals($inputApk, $outputFull, [StringComparison]::OrdinalIgnoreCase)) {
    throw 'Choose an output path different from the unsigned input.'
}
$outputDir = Split-Path -Parent $outputFull
New-Item -ItemType Directory -Path $outputDir -Force | Out-Null
$staging = Join-Path $outputDir ('.apk-sign-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $staging -Force | Out-Null
$aligned = Join-Path $staging 'aligned.apk'
$signed = Join-Path $staging 'signed.apk'
$previous = [Environment]::GetEnvironmentVariable('DESKDUO_ANDROID_SIGNING_PASSWORD', 'Process')
try {
    # Use an existing process secret or secure input. Legacy plaintext files
    # require the owner's explicit opt-in and are never created by this script.
    if ($UsePasswordFile) {
        if (-not (Test-Path -LiteralPath $passwordFile -PathType Leaf)) { throw 'The requested legacy password file does not exist.' }
        $env:DESKDUO_ANDROID_SIGNING_PASSWORD = ([string](Get-Content -LiteralPath $passwordFile -Raw)).Trim()
    } elseif (-not $previous) {
        $securePassword = Read-Host 'Existing Android signing key password' -AsSecureString
        $pointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($securePassword)
        try { $env:DESKDUO_ANDROID_SIGNING_PASSWORD = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($pointer) }
        finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($pointer); $securePassword.Dispose() }
    }
    if (-not $env:DESKDUO_ANDROID_SIGNING_PASSWORD) { throw 'The signing password must not be empty.' }
    & $alignTool -P 16 -f 4 $inputApk $aligned
    if ($LASTEXITCODE -ne 0) { throw 'APK alignment failed.' }
    & $signTool sign --ks $key --ks-key-alias deskduo --ks-pass env:DESKDUO_ANDROID_SIGNING_PASSWORD --v4-signing-enabled false --out $signed $aligned
    if ($LASTEXITCODE -ne 0) { throw 'Signing with the existing DeskDuo key failed.' }
    & $signTool verify --verbose --print-certs $signed
    if ($LASTEXITCODE -ne 0) { throw 'APK signature validation failed.' }
    Move-Item -LiteralPath $signed -Destination $outputFull -Force
    $digest = (Get-FileHash -LiteralPath $outputFull -Algorithm SHA256).Hash.ToLowerInvariant()
    [IO.File]::WriteAllText($outputFull + '.sha256', $digest + '  ' + [IO.Path]::GetFileName($outputFull) + "`r`n", [Text.Encoding]::ASCII)
    Write-Host "Signed APK: $outputFull"
    Write-Host 'Compare the displayed signer certificate with your installed app before upgrading.'
} finally {
    [Environment]::SetEnvironmentVariable('DESKDUO_ANDROID_SIGNING_PASSWORD', $previous, 'Process')
    foreach ($file in @($aligned, $signed)) {
        if (Test-Path -LiteralPath $file) { Remove-Item -LiteralPath $file }
    }
    if ((Test-Path -LiteralPath $staging) -and -not (Get-ChildItem -LiteralPath $staging -Force)) {
        Remove-Item -LiteralPath $staging -Force
    }
}
