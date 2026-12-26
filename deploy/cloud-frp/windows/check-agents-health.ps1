[CmdletBinding()]
param([switch]$SaveBaseline)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$WarningPreference = 'SilentlyContinue'
$failures = [Collections.Generic.List[string]]::new()
function Test-HealthItem($Name, $Condition) {
    if (!$Condition) { $failures.Add($Name) }
}
function Read-LocalJson($Path) {
    try { [IO.File]::ReadAllText($Path) | ConvertFrom-Json } catch { $null }
}
function Read-Loopback($Uri) {
    try { Invoke-RestMethod $Uri -TimeoutSec 5 -MaximumRedirection 0 } catch { $null }
}
function Get-AgentTaskState($Name) {
    try {
        $state = [string](Get-ScheduledTask -TaskName $Name -ErrorAction Stop 2>$null).State
        if ($state -in 'Running','Ready','Disabled','Queued') { return $state }
    } catch {}
    return 'Unknown'
}
function Get-ClaudeVersion([switch]$Models) {
    $command = 'BIN=$(find "$HOME/.config/Claude/claude-code" -maxdepth 3 -type f -name claude 2>/dev/null | sort -V | tail -n 1); [ -n "$BIN" ] || BIN=$(command -v claude); "$BIN" --version 2>/dev/null'
    if ($Models) {
        $command = $command.Split(';')[0] + '; [ -n "$BIN" ] || BIN=$(command -v claude); LC_ALL=C grep -aoP "(?<![a-zA-Z0-9_.-])claude-(opus|sonnet|haiku|mythos|fable)-[0-9]+-[0-9]+(?![a-zA-Z0-9_.-])" "$BIN" 2>/dev/null | sort -u'
    }
    $wslDistro = if ($env:DESKDUO_CLAUDE_WSL_DISTRO) { $env:DESKDUO_CLAUDE_WSL_DISTRO } else { 'Decodo-WSL' }
    $wslUser = if ($env:DESKDUO_CLAUDE_WSL_USER) { $env:DESKDUO_CLAUDE_WSL_USER } elseif ($env:USERNAME) { $env:USERNAME } else { 'user' }
    $proc = New-Object System.Diagnostics.Process
    try {
        $proc.StartInfo.FileName = "$env:SystemRoot\System32\wsl.exe"
        $proc.StartInfo.Arguments = '-d ' + $wslDistro + ' -u ' + $wslUser + ' -e bash -lc "' + $command.Replace('"','\"') + '"'
        $proc.StartInfo.UseShellExecute = $false
        $proc.StartInfo.CreateNoWindow = $true
        $proc.StartInfo.RedirectStandardOutput = $true
        $proc.StartInfo.RedirectStandardError = $true
        [void]$proc.Start()
        $output = $proc.StandardOutput.ReadToEndAsync()
        [void]$proc.StandardError.ReadToEndAsync()
        if (!$proc.WaitForExit(15000)) { $proc.Kill(); return }
        if ($Models) {
            if (!$proc.ExitCode -and $output.Wait(1000)) {
                $output.Result -split '\r?\n' | Where-Object { $_ -cmatch '^claude-(opus|sonnet|haiku|mythos|fable)-\d+-\d+$' } |
                    Sort-Object @{ Expression = { [int]$_.Split('-')[2] }; Descending = $true },
                        @{ Expression = { [int]$_.Split('-')[3] }; Descending = $true }, @{ Expression = { $_ } } -Unique
            }
            return
        }
        if (!$proc.ExitCode -and $output.Wait(1000) -and $output.Result.Trim() -match '^(\d+\.\d+\.\d+)(?:\s|$)') {
            return $Matches[1]
        }
    } catch {} finally { $proc.Dispose() }
}

$root = Join-Path $env:LOCALAPPDATA 'DeskDuo'
$releaseDir = Join-Path $root 'releases'
$health = Read-Loopback 'http://127.0.0.1:4545/health'
$gateway = [ordered]@{
    ok = $health.ok -is [bool] -and $health.ok
    codex = switch ([string]$health.codex) { 'ready' {'ready'} 'starting' {'starting'} 'offline' {'offline'} 'restarting' {'restarting'} default {'unknown'} }
    transport = if ($health.transport -eq 'desktop') { 'desktop' } else { 'unknown' }
    AgentRelayGateway = Get-AgentTaskState 'AgentRelayGateway'
    AgentRelayFrpc = Get-AgentTaskState 'AgentRelayFrpc'
}
Test-HealthItem 'gateway.health' $gateway.ok
Test-HealthItem 'gateway.codex' ($gateway.codex -eq 'ready')
Test-HealthItem 'gateway.transport' ($gateway.transport -eq 'desktop')
foreach ($task in 'AgentRelayGateway','AgentRelayFrpc') { Test-HealthItem $task ($gateway[$task] -eq 'Running') }

$folder = $null
$pattern = '^OpenAI\.Codex_\d+\.\d+\.\d+\.\d+_(x64|arm64|x86)__[a-z0-9]{13}$'
try {
    $folder = Get-ChildItem "$env:ProgramFiles\WindowsApps" -Directory -Filter 'OpenAI.Codex_*' |
        Where-Object Name -Match $pattern |
        Sort-Object { [version]$_.Name.Split('_')[1] } -Descending | Select-Object -First 1 -ExpandProperty Name
} catch {}
if (!$folder) {
    try {
        $folder = Get-AppxPackage OpenAI.Codex -ErrorAction Stop 2>$null | Sort-Object Version -Descending |
            Where-Object PackageFullName -Match $pattern | Select-Object -First 1 -ExpandProperty PackageFullName
    } catch {}
}
$cdp = Read-Loopback 'http://127.0.0.1:9229/json/version'
$codex = @{ directory = $folder; version = if ($folder) { $folder.Split('_')[1] }; cdpOk = [bool]$cdp.Browser }
Test-HealthItem 'codex.version' $folder
Test-HealthItem 'codex.cdp' $codex.cdpOk

$bridge = Join-Path $root 'AntigravityBridge'
$beat = Read-LocalJson "$bridge\heartbeat.json"
$catalog = Read-LocalJson "$bridge\catalog.json"
$fresh = $false
try {
    $age = ([DateTimeOffset]::UtcNow - [DateTimeOffset]$beat.at).TotalSeconds
    $fresh = $age -ge 0 -and $age -le 60
} catch {}
$agVersion = $null
try {
    $exe = Get-Item -LiteralPath "$env:LOCALAPPDATA\Programs\Antigravity\Antigravity.exe"
    if ($exe.VersionInfo.ProductVersion -match '^(\d+\.\d+\.\d+(?:\.\d+)?)(?:\s|$|-)') { $agVersion = $Matches[1] }
} catch {}
function Test-ManagedSidecars {
    $pattern = '(?:^|\s)"?' + [regex]::Escape("$bridge\runtime\bridge.mjs") + '"?\s+"?sidecar"?(?:\s|$)'
    try {
        foreach ($child in (Get-CimInstance Win32_Process -Filter "Name = 'node.exe'")) {
            if ($child.CommandLine -notmatch $pattern) { continue }
            $parent = Get-CimInstance Win32_Process -Filter "ProcessId = $($child.ParentProcessId)"
            if ($parent.Name -notin 'language_server.exe','Antigravity.exe') { return $false }
        }
        return $true
    } catch { return $false }
}

function Invoke-NativeStateProbe {
    $brain = Join-Path $env:USERPROFILE '.gemini\antigravity\brain'
    foreach ($row in $catalog.items) {
        if ($row.archived -or $row.deleted -or $row.active -eq $false -or
            $row.id -notmatch '^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$') { continue }
        foreach ($name in 'transcript_full.jsonl','transcript.jsonl') {
            $file = [IO.FileInfo]::new("$brain\$($row.id)\.system_generated\logs\$name")
            if ($file.Exists -and $file.Length -gt $antigravity.nativeStateProbeTranscriptBytes) {
                $antigravity.nativeStateProbeConversation = $row.id
                $antigravity.nativeStateProbeTranscriptBytes = $file.Length
            }
        }
    }
    if (!$antigravity.nativeStateProbeConversation) { return }
    $id = [guid]::NewGuid().ToString()
    $request = "$bridge\requests\$id.json"
    $receiptPath = "$bridge\receipts\$id.json"
    $now = [DateTime]::UtcNow
    $body = @{
        opId = $id; revision = $id; conversationId = $antigravity.nativeStateProbeConversation
        mode = 'native_pending'; text = ''; healthProbe = $true
        createdAt = $now.ToString('o'); expiresAt = $now.AddSeconds(8).ToString('o')
    }
    try {
        [IO.File]::WriteAllText("$request.tmp", ($body | ConvertTo-Json -Compress), [Text.UTF8Encoding]::new($false))
        [IO.File]::Move("$request.tmp", $request)
        $timer = [Diagnostics.Stopwatch]::StartNew()
        while ($timer.ElapsedMilliseconds -lt 8000) {
            if ([IO.File]::Exists($receiptPath)) {
                $receipt = Read-LocalJson $receiptPath
                if ($receipt) {
                    $antigravity.nativeStateProbeOk = $receipt.status -eq 'applied'
                    return
                }
            }
            Start-Sleep -Milliseconds 100
        }
    } finally {
        foreach ($path in $request,"$bridge\claims\$id",$receiptPath,"$request.tmp") {
            try { [IO.File]::Delete($path) } catch { Test-HealthItem 'antigravity.probeCleanup' $false }
        }
    }
}
$lock = Get-Item -LiteralPath "$bridge\.bridge-lock" -Force -ErrorAction SilentlyContinue
$antigravity = @{
    managedSidecarsOnly = Test-ManagedSidecars
    bridgeLockStale = $lock.PSIsContainer -and $lock.LastWriteTimeUtc -lt [DateTime]::UtcNow.AddSeconds(-15)
    nativeStateProbeOk = $false
    nativeStateProbeConversation = $null
    nativeStateProbeTranscriptBytes = 0
    version = $agVersion
    heartbeatFresh = $fresh
    nativeControls = ($beat.nativeControls -is [int] -or $beat.nativeControls -is [long]) -and $beat.nativeControls -eq 1
    catalogCount = if ($catalog.items -is [array]) { $catalog.items.Count } else { $null }
}
Test-HealthItem 'antigravity.sidecars' $antigravity.managedSidecarsOnly
Test-HealthItem 'antigravity.bridgeLock' (!$antigravity.bridgeLockStale)
if ($antigravity.nativeControls) {
    try { Invoke-NativeStateProbe } catch { $antigravity.nativeStateProbeOk = $false }
    Test-HealthItem 'antigravity_native_state_probe' $antigravity.nativeStateProbeOk
}
Test-HealthItem 'antigravity.version' $agVersion
Test-HealthItem 'antigravity.heartbeat' $fresh
Test-HealthItem 'antigravity.nativeControls' $antigravity.nativeControls
Test-HealthItem 'antigravity.catalog' ($null -ne $antigravity.catalogCount)
$claudeVersion = Get-ClaudeVersion
$claude = @{ version = $claudeVersion; executable = [bool]$claudeVersion }
Test-HealthItem 'claude.executable' $claude.executable

$release = $null
if (Test-Path -LiteralPath "$releaseDir\release.json") {
    $r = Read-LocalJson "$releaseDir\release.json"
    if ([string]$r.versionName -match '^\d+\.\d+\.\d+$' -and [string]$r.versionCode -match '^[1-9]\d{0,8}$') {
        $release = @{ versionCode = [int]$r.versionCode; versionName = [string]$r.versionName }
    } else { $failures.Add('release.invalid') }
}
function Get-ModelCatalog {
    $file = Join-Path $releaseDir 'agent-models.json'
    $exists = Test-Path -LiteralPath $file
    $old = Read-LocalJson $file
    $live = @{ claude = @(Get-ClaudeVersion -Models); antigravity = @(); chatgpt = @() }
    $receipts = Join-Path $bridge 'receipts'
    if (Test-Path -LiteralPath $receipts) {
        foreach ($item in (Get-ChildItem -LiteralPath $receipts -Filter '*.json' -File -ErrorAction SilentlyContinue | Sort-Object LastWriteTimeUtc -Descending)) {
            if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { continue }
            $receipt = Read-LocalJson $item.FullName
            if ($receipt.result.models) { $live.antigravity = @($receipt.result.models); break }
        }
    }
    $info = Read-Loopback 'http://127.0.0.1:4545/api/providers/chatgpt/status'
    if ($info.models) { $live.chatgpt = @($info.models) }
    $counts = @{}
    $new = @{}
    $merged = [ordered]@{}
    $hasNew = $false
    foreach ($agent in 'claude','antigravity','chatgpt') {
        $seen = @{}
        $new[$agent] = @()
        $merged[$agent] = @(foreach ($entry in (@($old.$agent) + @($live[$agent]))) {
            $id = if ($entry -is [string]) { $entry } else { $entry.id }
            if ($id -isnot [string] -or $id -notmatch '^[a-z0-9][a-z0-9 ._()+/-]{0,79}$' -or $seen.ContainsKey($id)) { continue }
            if ($agent -eq 'claude' -and $id -cnotmatch '^claude-(opus|sonnet|haiku|mythos|fable)-\d+-\d+$') { continue }
            $label = if ($entry.label -is [string]) { $entry.label } else { $id }
            if ($agent -eq 'claude' -and $label -eq $id) {
                $parts = $id.Split('-')
                $label = 'Claude ' + (Get-Culture).TextInfo.ToTitleCase($parts[1]) + ' ' + $parts[2] + '.' + $parts[3]
            }
            if ($label -notmatch '^[\p{L}\p{N} ._()+/-]{1,100}$' -or "$id $label" -match '(?:\d{1,3}\.){3}\d{1,3}|(?:cookie|token|secret|api.key|bearer|sk-)') { continue }
            $seen[$id] = $true
            [ordered]@{ id = $id; label = $label }
        })
        $previousIds = @(foreach ($entry in $old.$agent) { if ($entry -is [string]) { $entry } else { $entry.id } })
        $new[$agent] = @($merged[$agent] | ForEach-Object { $_.id } | Where-Object { $_ -notin $previousIds })
        if ($new[$agent].Count) { $hasNew = $true }
        $counts[$agent] = $merged[$agent].Count
    }
    $written = $false
    if ($SaveBaseline) {
        $temp = "$file.$([guid]::NewGuid()).tmp"
        try {
            if ($exists -and !$old) { throw 'Invalid baseline' }
            [void][IO.Directory]::CreateDirectory($releaseDir)
            $json = ($merged | ConvertTo-Json -Depth 5) -replace '\r\n?', [char]10
            [IO.File]::WriteAllText($temp, ($json + [char]10), [Text.UTF8Encoding]::new($false))
            if ($exists) { [IO.File]::Replace($temp, $file, [System.Management.Automation.Language.NullString]::Value) } else { [IO.File]::Move($temp, $file) }
            $written = $true
        } catch { $failures.Add('modelCatalog.save') }
        finally { if (Test-Path -LiteralPath $temp) { Remove-Item -LiteralPath $temp -Force } }
    }
    return @{ exists = $exists; saved = $written; counts = $counts; newModelsDetected = $new; hasNewModels = $hasNew }
}
$modelCatalog = Get-ModelCatalog
$path = "$releaseDir\agent-versions.json"
$previous = Read-LocalJson $path
$versions = @{ codex = $codex.version; antigravity = $agVersion; claude = $claudeVersion }
$changed = @(foreach ($agent in 'codex','antigravity','claude') {
    if ($previous.$agent -and $versions[$agent] -and $previous.$agent -ne $versions[$agent]) { $agent }
})
if ((Test-Path -LiteralPath $path) -and (!$previous.codex -or !$previous.antigravity -or !$previous.claude)) {
    $failures.Add('versionBaseline.invalid')
}
$saved = $false
if ($SaveBaseline) {
    try {
        if (!$codex.version -or !$agVersion -or !$claudeVersion) { throw 'Unavailable' }
        [void][IO.Directory]::CreateDirectory($releaseDir)
        [IO.File]::WriteAllText($path, (($versions | ConvertTo-Json -Compress) + [char]10), [Text.UTF8Encoding]::new($false))
        $saved = $true
    } catch { $failures.Add('versionBaseline.save') }
}
[ordered]@{
    checkedAt = [DateTime]::UtcNow.ToString('yyyy-MM-ddTHH:mm:ss.fffZ')
    gateway = $gateway
    codex = $codex
    antigravity = $antigravity
    claude = $claude
    release = $release
    modelCatalog = $modelCatalog
    versionBaseline = @{ exists = [bool]$previous; saved = $saved; changedAgents = $changed }
    failingChecks = $failures.ToArray()
    overallHealthy = $failures.Count -eq 0
} | ConvertTo-Json -Depth 5
