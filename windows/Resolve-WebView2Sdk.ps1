[CmdletBinding()]
param(
    [string]$SdkPath,
    [string]$ManifestPath = (Join-Path $PSScriptRoot 'webview2.manifest.json'),
    [switch]$AllowDownload,
    [string]$DownloadRoot
)

$ErrorActionPreference = 'Stop'

if (-not (Test-Path -LiteralPath $ManifestPath -PathType Leaf)) {
    throw "WebView2 SDK manifest not found: $ManifestPath"
}

$manifest = Get-Content -LiteralPath $ManifestPath -Raw -Encoding UTF8 | ConvertFrom-Json
if (-not $manifest -or -not $manifest.packageId -or -not $manifest.version -or -not $manifest.files) {
    throw "Invalid WebView2 SDK manifest: $ManifestPath"
}

$packageIdLower = ([string]$manifest.packageId).ToLowerInvariant()
$version = [string]$manifest.version
$requiredKeys = @('coreDll', 'winFormsDll', 'loaderDll', 'licenseFile', 'noticeFile')

foreach ($key in $requiredKeys) {
    $entry = $manifest.files.$key
    if (-not $entry -or -not $entry.relativePath -or -not $entry.sha256) {
        throw "WebView2 SDK manifest is missing required file entry '$key'."
    }
    if ([string]$entry.sha256 -notmatch '^[0-9A-Fa-f]{64}$') {
        throw "WebView2 SDK manifest has invalid SHA-256 for '$key'."
    }
}

function Resolve-PackageCandidate([string]$BasePath) {
    if ([string]::IsNullOrWhiteSpace($BasePath)) { return $null }
    $trimmed = $BasePath.Trim().Trim('"')
    if (-not (Test-Path -LiteralPath $trimmed -PathType Container)) { return $null }
    $resolved = (Resolve-Path -LiteralPath $trimmed).Path
    $directCore = Join-Path $resolved ([string]$manifest.files.coreDll.relativePath)
    if (Test-Path -LiteralPath $directCore -PathType Leaf) {
        return $resolved
    }
    $nestedVersion = Join-Path $resolved $version
    if (Test-Path -LiteralPath (Join-Path $nestedVersion ([string]$manifest.files.coreDll.relativePath)) -PathType Leaf) {
        return (Resolve-Path -LiteralPath $nestedVersion).Path
    }
    $nestedPackage = Join-Path (Join-Path $resolved $packageIdLower) $version
    if (Test-Path -LiteralPath (Join-Path $nestedPackage ([string]$manifest.files.coreDll.relativePath)) -PathType Leaf) {
        return (Resolve-Path -LiteralPath $nestedPackage).Path
    }
    return $resolved
}

function Test-SafePathUnderRoot([string]$RootDir, [string]$CandidatePath) {
    $rootFull = [IO.Path]::GetFullPath($RootDir).TrimEnd([char]'\', [char]'/') + [char]'\'
    $candidateFull = [IO.Path]::GetFullPath($CandidatePath)
    if (-not $candidateFull.StartsWith($rootFull, [StringComparison]::OrdinalIgnoreCase)) {
        return $false
    }
    $cursor = $candidateFull
    while ($cursor -and $cursor.Length -ge $rootFull.Length - 1) {
        if (Test-Path -LiteralPath $cursor) {
            $item = Get-Item -LiteralPath $cursor -Force
            if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) {
                return $false
            }
        }
        $parent = [IO.Path]::GetDirectoryName($cursor)
        if (-not $parent -or $parent -eq $cursor) { break }
        $cursor = $parent
    }
    return $true
}

function Expand-WebView2Package([string]$TargetRoot) {
    $url = [string]$manifest.nugetUrl
    if ([string]::IsNullOrWhiteSpace($url) -or -not $url.StartsWith('https://', [StringComparison]::OrdinalIgnoreCase)) {
        throw 'WebView2 manifest does not provide a valid HTTPS NuGet download URL.'
    }
    $destDir = Join-Path (Join-Path $TargetRoot $packageIdLower) $version
    New-Item -ItemType Directory -Path (Split-Path -Parent $destDir) -Force | Out-Null

    $tempRoot = Join-Path (Split-Path -Parent $destDir) ('.webview2-dl-' + [Guid]::NewGuid().ToString('N'))
    $nupkgPath = Join-Path $tempRoot ($packageIdLower + '.' + $version + '.nupkg')
    $extractDir = Join-Path $tempRoot 'extracted'
    New-Item -ItemType Directory -Path $extractDir -Force | Out-Null
    try {
        [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
        Invoke-WebRequest -Uri $url -OutFile $nupkgPath -UseBasicParsing
        Add-Type -AssemblyName System.IO.Compression.FileSystem
        $archive = [IO.Compression.ZipFile]::OpenRead($nupkgPath)
        try {
            $extractPrefix = [IO.Path]::GetFullPath($extractDir).TrimEnd([char]'\', [char]'/') + [char]'\'
            foreach ($entry in $archive.Entries) {
                if ([string]::IsNullOrEmpty($entry.Name)) { continue }
                $relative = $entry.FullName.Replace('/', '\').TrimStart('\')
                $outFile = [IO.Path]::GetFullPath((Join-Path $extractDir $relative))
                if (-not $outFile.StartsWith($extractPrefix, [StringComparison]::OrdinalIgnoreCase)) {
                    throw "Refusing unsafe archive path in NuGet package: $($entry.FullName)"
                }
                $outDir = Split-Path -Parent $outFile
                if (-not (Test-Path -LiteralPath $outDir -PathType Container)) {
                    New-Item -ItemType Directory -Path $outDir -Force | Out-Null
                }
                [IO.Compression.ZipFileExtensions]::ExtractToFile($entry, $outFile, $true)
            }
        } finally {
            $archive.Dispose()
        }
        if (Test-Path -LiteralPath $destDir -PathType Container) {
            Remove-Item -LiteralPath $destDir -Recurse -Force
        }
        Move-Item -LiteralPath $extractDir -Destination $destDir
        return (Resolve-Path -LiteralPath $destDir).Path
    } finally {
        if (Test-Path -LiteralPath $tempRoot -PathType Container) {
            Remove-Item -LiteralPath $tempRoot -Recurse -Force -ErrorAction SilentlyContinue
        }
    }
}

$resolvedRoot = $null
if (-not [string]::IsNullOrWhiteSpace($SdkPath)) {
    if (-not (Test-Path -LiteralPath $SdkPath -PathType Container)) {
        throw "Explicit WebView2 SDK path does not exist: $SdkPath"
    }
    $resolvedRoot = Resolve-PackageCandidate $SdkPath
} else {
    $searchCandidates = New-Object System.Collections.Generic.List[string]
    if (-not [string]::IsNullOrWhiteSpace($env:AGENTRELAY_WEBVIEW2_SDK)) {
        $searchCandidates.Add($env:AGENTRELAY_WEBVIEW2_SDK)
    }
    if (-not [string]::IsNullOrWhiteSpace($env:NUGET_PACKAGES)) {
        $searchCandidates.Add((Join-Path (Join-Path $env:NUGET_PACKAGES $packageIdLower) $version))
    }
    if (-not [string]::IsNullOrWhiteSpace($env:USERPROFILE)) {
        $searchCandidates.Add((Join-Path $env:USERPROFILE ".nuget\packages\$packageIdLower\$version"))
    }
    foreach ($candidate in $searchCandidates) {
        $found = Resolve-PackageCandidate $candidate
        if ($found -and (Test-Path -LiteralPath (Join-Path $found ([string]$manifest.files.coreDll.relativePath)) -PathType Leaf)) {
            $resolvedRoot = $found
            break
        }
    }
    if (-not $resolvedRoot -and $AllowDownload) {
        $targetCache = if (-not [string]::IsNullOrWhiteSpace($DownloadRoot)) {
            $DownloadRoot
        } elseif (-not [string]::IsNullOrWhiteSpace($env:NUGET_PACKAGES)) {
            $env:NUGET_PACKAGES
        } elseif (-not [string]::IsNullOrWhiteSpace($env:USERPROFILE)) {
            Join-Path $env:USERPROFILE '.nuget\packages'
        } else {
            throw 'Unable to determine a NuGet package directory for WebView2 SDK download. Pass -DownloadRoot.'
        }
        $resolvedRoot = Expand-WebView2Package $targetCache
    }
}

if (-not $resolvedRoot) {
    throw "Could not locate $($manifest.packageId) $version SDK. Supply -SdkPath, set AGENTRELAY_WEBVIEW2_SDK / NUGET_PACKAGES, restore into %USERPROFILE%\.nuget\packages\$packageIdLower\$version, or pass -AllowDownload."
}

$verified = [ordered]@{}
foreach ($key in $requiredKeys) {
    $entry = $manifest.files.$key
    $rel = [string]$entry.relativePath
    $expectedHash = ([string]$entry.sha256).ToUpperInvariant()
    $fullPath = [IO.Path]::GetFullPath((Join-Path $resolvedRoot $rel))
    if (-not (Test-SafePathUnderRoot $resolvedRoot $fullPath)) {
        throw "WebView2 SDK file failed path safety check (outside SDK root or reparse point): $fullPath"
    }
    if (-not (Test-Path -LiteralPath $fullPath -PathType Leaf)) {
        throw "Missing required WebView2 SDK file ($rel) under $resolvedRoot"
    }
    $actualHash = (Get-FileHash -LiteralPath $fullPath -Algorithm SHA256).Hash.ToUpperInvariant()
    if ($actualHash -cne $expectedHash) {
        throw "WebView2 SDK SHA-256 mismatch for '$rel': expected $expectedHash, actual $actualHash"
    }
    $verified[$key] = [pscustomobject]@{
        Key = $key
        RelativePath = $rel
        StageFileName = [string]$entry.stageFileName
        Path = $fullPath
        Sha256 = $actualHash
    }
}

[pscustomobject]@{
    PackageId = [string]$manifest.packageId
    Version = $version
    LicenseName = [string]$manifest.license.name
    LicenseUrl = [string]$manifest.license.url
    RuntimeDownloadUrl = [string]$manifest.runtimeDownloadUrl
    SdkRoot = $resolvedRoot
    CoreDll = $verified['coreDll'].Path
    WinFormsDll = $verified['winFormsDll'].Path
    LoaderDll = $verified['loaderDll'].Path
    LicenseFile = $verified['licenseFile'].Path
    NoticeFile = $verified['noticeFile'].Path
    Files = $verified
}
