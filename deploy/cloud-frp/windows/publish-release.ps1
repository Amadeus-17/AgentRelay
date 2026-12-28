[CmdletBinding()]
param(
    # Unicode code points keep the default readable by Windows PowerShell 5.1 without a BOM.
    [string]$Notes = (-join [char[]](0x5e38,0x89c4,0x66f4,0x65b0,0x4e0e,0x4fee,0x590d)),
    [switch]$BumpVersion,
    [switch]$SkipTests,
    [string]$WorkDir = 'D:\codex_use\paper2ppt\agentrelay-claude-relay',
    [string]$SyncDir = 'D:\ANTIGRAVITY-USE\agentrelay-claude-relay',
    [string]$ReleaseDir = "$env:LOCALAPPDATA\DeskDuo\releases",
    [string]$SigningProps = 'D:\ANTIGRAVITY-USE\agentrelay-signing\signing.properties',
    [string]$AndroidToolsDir = 'D:\ANTIGRAVITY-USE\android-build-tools'
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$utf8 = [Text.UTF8Encoding]::new($false)
function Write-ReleaseText($Path, $Text) {
    [IO.File]::WriteAllText($Path, ($Text -replace '\r\n?', [char]10), $utf8)
}
function Invoke-BuildStep($Directory, $Command, [string[]]$Arguments) {
    Push-Location -LiteralPath $Directory
    try {
        $commandPath = (Get-Command $Command -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
        $ErrorActionPreference = 'Continue'
        $global:LASTEXITCODE = 0
        & $commandPath @Arguments *> $null
        if ($LASTEXITCODE -ne 0) { throw "Build failed (exit $LASTEXITCODE)" }
    } finally { Pop-Location }
}
function Set-AtomicFile($Source, $Destination) {
    if ([IO.File]::Exists($Destination)) {
        [IO.File]::Replace($Source, $Destination, [NullString]::Value)
    } else { [IO.File]::Move($Source, $Destination) }
}

function Sync-AntigravityRuntime {
    $state = Join-Path $env:LOCALAPPDATA 'DeskDuo\AntigravityBridge'
    $runtime = Join-Path $state 'runtime'
    $bridge = Join-Path $runtime 'bridge.mjs'
    $config = Join-Path $state 'config.json'
    $heartbeat = Join-Path $state 'heartbeat.json'
    [void][IO.Directory]::CreateDirectory($runtime)
    $changed = $false
    foreach ($file in (Get-ChildItem -LiteralPath "$WorkDir\tools\antigravity" -File -Filter '*.mjs' -Force)) {
        if ($file.Name -like '*.test.mjs') { continue }
        $target = Join-Path $runtime $file.Name
        if (![IO.File]::Exists($target) -or
            (Get-FileHash -LiteralPath $file.FullName -Algorithm SHA256).Hash -ne (Get-FileHash -LiteralPath $target -Algorithm SHA256).Hash) {
            Copy-Item -LiteralPath $file.FullName -Destination $target -Force
            $changed = $true
        }
    }

    $stopped = $false
    $managedRunning = $false
    $pattern = '(?:^|\s)"?' + [regex]::Escape($bridge) + '"?\s+"?sidecar"?(?:\s|$)'
    foreach ($child in (Get-CimInstance Win32_Process -Filter "Name = 'node.exe'")) {
        if ($child.CommandLine -notmatch $pattern) { continue }
        $parent = Get-CimInstance Win32_Process -Filter "ProcessId = $($child.ParentProcessId)"
        if (!$changed -and $parent.Name -in 'language_server.exe','Antigravity.exe') {
            $managedRunning = $true
            continue
        }
        $process = Get-Process -Id $child.ProcessId -ErrorAction SilentlyContinue
        if ($process) {
            Stop-Process -InputObject $process -Force
            if (!$process.WaitForExit(5000)) { throw 'Sidecar stop timeout' }
            $stopped = $true
        }
    }
    $lock = Get-Item -LiteralPath "$state\.bridge-lock" -Force -ErrorAction SilentlyContinue
    if ($lock.PSIsContainer -and !($lock.Attributes -band [IO.FileAttributes]::ReparsePoint) -and
        ($stopped -or $lock.LastWriteTimeUtc -lt [DateTime]::UtcNow.AddSeconds(-15))) {
        # Give a surviving managed worker or hook time to release its own lock.
        if ($managedRunning) { Start-Sleep -Milliseconds 1000 }
        if ([IO.Directory]::Exists($lock.FullName) -and [IO.Directory]::GetLastWriteTimeUtc($lock.FullName) -eq $lock.LastWriteTimeUtc) {
            try { [IO.Directory]::Delete($lock.FullName, $false) } catch [IO.DirectoryNotFoundException] {}
        }
    }
    if (!$changed -and !$stopped -and $managedRunning) { return }
    if (![IO.File]::Exists($config) -or ![IO.File]::Exists((Join-Path $state 'permit.json'))) { return }

    # Only the Desktop host can restart the worker with its native RPC credentials.
    $previous = [IO.File]::GetLastWriteTimeUtc($heartbeat)
    $timer = [Diagnostics.Stopwatch]::StartNew()
    while ($timer.ElapsedMilliseconds -lt 20000) {
        if ([IO.File]::GetLastWriteTimeUtc($heartbeat) -gt $previous) {
            try {
                $beat = [IO.File]::ReadAllText($heartbeat) | ConvertFrom-Json
                if ($beat.nativeControls -eq 1 -and [DateTimeOffset]$beat.at -gt $previous) { return }
            } catch {}
        }
        Start-Sleep -Milliseconds 100
    }
    throw 'Sidecar did not respawn with nativeControls=1; please wait or reload Antigravity'
}

$stage = 'preflight'
$android = "$WorkDir\mobile\android"
$local = "$android\local.properties"
$envKeys = 'JAVA_HOME','ANDROID_HOME','ANDROID_SDK_ROOT','GRADLE_USER_HOME','AGENTRELAY_SIGNING_PROPS'
$original = @{}
foreach ($key in $envKeys) { $original[$key] = [Environment]::GetEnvironmentVariable($key) }
$tempFiles = @()
try {
    if (!(Test-Path -LiteralPath $SigningProps -PathType Leaf)) { throw 'Missing signing properties' }
    $SigningProps = (Resolve-Path -LiteralPath $SigningProps).Path
    $gradleFile = "$android\app\build.gradle"
    $source = [IO.File]::ReadAllText($gradleFile)
    $codePattern = '(?m)^([ \t]*versionCode\s+)(\d+)\s*?$'
    $namePattern = '(?m)^([ \t]*versionName\s+")(\d+\.\d+\.)(\d+)"[ \t]*\r?$'
    if ($source -notmatch $codePattern) { throw 'Invalid code' }
    $code = [int]$Matches[2]
    if ($source -notmatch $namePattern) { throw 'Invalid name' }
    $prefix = $Matches[2]
    $patch = [int]$Matches[3]
    if (!$SkipTests) {
        $stage = 'Antigravity bridge tests'
        Invoke-BuildStep $WorkDir 'node.exe' @('--test','tools/antigravity/*.test.mjs')
        $stage = 'Antigravity gateway tests'
        Invoke-BuildStep "$WorkDir\gateway" 'npx.cmd' @('vitest','run','src/server/providers/antigravity/')
        $stage = 'mobile tests'
        Invoke-BuildStep "$WorkDir\mobile" '..\gateway\node_modules\.bin\vitest.cmd' @('run','--config','vitest.config.ts')
    }
    if ($BumpVersion) {
        $code++
        $patch++
        $source = [regex]::Replace($source, $codePattern, { param($m) $m.Groups[1].Value + $code })
        $source = [regex]::Replace($source, $namePattern, { param($m) $m.Groups[1].Value + $prefix + $patch + '"' })
        Write-ReleaseText $gradleFile $source
    }
    $version = "$prefix$patch"
    $name = "AgentRelay-v$version-b$code.apk"
    $stage = 'gateway build'
    Invoke-BuildStep "$WorkDir\gateway" 'npm.cmd' @('run','build')
    $stage = 'mobile build'
    Invoke-BuildStep "$WorkDir\mobile" 'npm.cmd' @('run','build')
    $stage = 'capacitor sync'
    Invoke-BuildStep "$WorkDir\mobile" 'npx.cmd' @('cap','sync','android')

    $stage = 'Android tool discovery'
    $jdk = Get-ChildItem "$AndroidToolsDir\jdk21" -Recurse -Filter javac.exe |
        Where-Object { (Get-Content -LiteralPath "$($_.Directory.Parent.FullName)\release" -Raw) -match '(?m)^JAVA_VERSION="21[."]' } |
        Select-Object -First 1
    $sdk = "$AndroidToolsDir\sdk"
    $signer = Get-ChildItem "$sdk\build-tools" -Filter apksigner.bat -Recurse |
        Sort-Object FullName -Descending | Select-Object -First 1
    $wrapper = [IO.File]::ReadAllText("$android\gradle\wrapper\gradle-wrapper.properties")
    if ($wrapper -notmatch 'gradle-([\d.]+)-(?:bin|all)\.zip') { throw 'Missing Gradle version' }
    $gradleVersion = $Matches[1]
    $env:GRADLE_USER_HOME = "$AndroidToolsDir\gradle-home"
    $gradleBat = Get-ChildItem "$env:GRADLE_USER_HOME\wrapper\dists" -Filter gradle.bat -Recurse |
        Where-Object { $_.Directory.Parent.Name -eq "gradle-$gradleVersion" } | Select-Object -First 1 -ExpandProperty FullName
    if (!$jdk -or !$signer -or !$gradleBat) { throw 'Missing tools' }
    $env:JAVA_HOME = $jdk.Directory.Parent.FullName
    $env:ANDROID_HOME = $sdk
    $env:ANDROID_SDK_ROOT = $sdk
    $env:AGENTRELAY_SIGNING_PROPS = $SigningProps
    $stage = 'signed release build'
    $apk = "$android\app\build\outputs\apk\release\app-release.apk"
    $hadLocal = [IO.File]::Exists($local)
    if ($hadLocal) { $backup = [IO.File]::ReadAllBytes($local) }
    try {
        Write-ReleaseText $local ("sdk.dir=" + $sdk.Replace('\','/') + [char]10)
        # A previous signed output must never mask an unsigned build.
        if ([IO.File]::Exists($apk)) { Remove-Item -LiteralPath $apk }
        Invoke-BuildStep $android $gradleBat @(':app:assembleRelease','--no-daemon','--console=plain')
        $stage = 'APK signature verification'
        Invoke-BuildStep $android $signer.FullName @('verify',$apk)
    } finally {
        if ($hadLocal) { [IO.File]::WriteAllBytes($local, $backup) }
        elseif ([IO.File]::Exists($local)) { Remove-Item -LiteralPath $local }
    }
    $stage = 'staging'
    $hash = (Get-FileHash -LiteralPath $apk -Algorithm SHA256).Hash.ToLowerInvariant()
    $size = (Get-Item -LiteralPath $apk).Length
    [void][IO.Directory]::CreateDirectory($ReleaseDir)
    $id = [guid]::NewGuid().ToString('N')
    $pending = "$ReleaseDir\$id.tmp"
    $manifest = "$ReleaseDir\$id.json.tmp"
    $tempFiles = @($pending, $manifest)
    Copy-Item -LiteralPath $apk -Destination $pending
    if ((Get-FileHash -LiteralPath $pending -Algorithm SHA256).Hash -ne $hash) { throw 'Copy failed' }
    $release = [ordered]@{
        versionCode = $code
        versionName = $version
        sha256 = $hash
        size = $size
        file = $name
        notes = $Notes
        publishedAt = [DateTime]::UtcNow.ToString('yyyy-MM-ddTHH:mm:ss.fffZ')
    }
    Write-ReleaseText $manifest (($release | ConvertTo-Json) + [char]10)
    if ((Get-Item -LiteralPath $manifest).Length -gt 65536) { throw 'Notes too long' }
    $stage = 'artifact sync'
    foreach ($dir in 'gateway\dist','gateway\dist-server','mobile\dist') {
        [void][IO.Directory]::CreateDirectory("$SyncDir\$dir")
        Copy-Item -Path "$WorkDir\$dir\*" -Destination "$SyncDir\$dir" -Recurse -Force
    }
    Copy-Item -LiteralPath $apk -Destination "$SyncDir\AgentRelay-release.apk" -Force
    $stage = 'gateway restart'
    Stop-ScheduledTask -TaskName AgentRelayGateway -ErrorAction SilentlyContinue | Out-Null
    $portPids = (Get-NetTCPConnection -LocalPort 4545,4546 -State Listen -ErrorAction SilentlyContinue | Select-Object -ExpandProperty OwningProcess -Unique)
    foreach ($portPid in $portPids) {
        $procInfo = Get-CimInstance Win32_Process -Filter "ProcessId = $portPid" -ErrorAction SilentlyContinue
        if ($procInfo -and $procInfo.Name -eq 'node.exe' -and $procInfo.CommandLine -match '(?:dist-server|agentrelay|deskduo)') {
            Stop-Process -Id $portPid -Force -ErrorAction SilentlyContinue
        } elseif ($procInfo) {
            throw "Refusing to stop unexpected process on port 4545/4546: PID=$portPid ($($procInfo.Name))"
        }
    }
    for ($i = 0; $i -lt 20 -and (Get-ScheduledTask -TaskName AgentRelayGateway).State -eq 'Running'; $i++) {
        Start-Sleep -Milliseconds 500
    }
    if ((Get-ScheduledTask -TaskName AgentRelayGateway).State -eq 'Running') { throw 'Stop timeout' }
    Start-ScheduledTask -TaskName AgentRelayGateway | Out-Null
    $stage = 'gateway health'
    $healthy = $false
    for ($i = 0; $i -lt 30 -and !$healthy; $i++) {
        Start-Sleep -Seconds 1
        try {
            $health = Invoke-RestMethod 'http://127.0.0.1:4545/health' -MaximumRedirection 0 -TimeoutSec 2
            $healthy = $health.ok -is [bool] -and $health.ok
        } catch {}
    }
    if (!$healthy) { throw 'Health timeout' }
    $stage = 'Antigravity sidecar restart'
    Sync-AntigravityRuntime
    # Publish release.json and prune old APKs ONLY after Gateway & Sidecar health checks pass.
    $stage = 'publish'
    Set-AtomicFile $pending "$ReleaseDir\$name"
    Set-AtomicFile $manifest "$ReleaseDir\release.json"
    Get-ChildItem -LiteralPath $ReleaseDir -File | Where-Object {
        $_.Name -match '^AgentRelay-v\d+\.\d+\.\d+-b\d+\.apk$' -and $_.Name -ne $name
    } | ForEach-Object { Remove-Item -LiteralPath $_.FullName }
    [ordered]@{ versionCode = $code; versionName = $version; file = $name; size = $size
        sha256 = $hash; publishedAt = $release.publishedAt; gatewayHealthy = $healthy } | ConvertTo-Json
} catch {
    if ($stage -eq 'Antigravity sidecar restart') { throw }
    throw "Release failed during $stage."
} finally {
    foreach ($key in $envKeys) { [Environment]::SetEnvironmentVariable($key, $original[$key]) }
    foreach ($temp in $tempFiles) {
        if ([IO.File]::Exists($temp)) { Remove-Item -LiteralPath $temp -ErrorAction SilentlyContinue }
    }
}

