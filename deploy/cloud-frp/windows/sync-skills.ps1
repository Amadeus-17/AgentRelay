[CmdletBinding()]
param(
    [ValidateSet('backup', 'list', 'pull', 'status')]
    [string]$Action = 'status',
    [string]$Remote = '',
    [string[]]$Agents = @('antigravity', 'codex', 'claude'),
    [string[]]$Skills = @(),
    [switch]$All,
    [switch]$DryRun,
    [switch]$AllowSensitive,
    [string]$Message = '',
    [string]$WslDistro = 'Decodo-WSL',
    [string]$WslUser = '',
    [string]$AntigravityDir = '',
    [string]$CodexDir = '',
    [string]$ClaudeDir = '',
    [string]$MirrorDir = '',
    [string]$ConfigPath = ''
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$utf8NoBom = [Text.UTF8Encoding]::new($false)

function Write-Utf8NoBom([string]$Path, [string]$Text) {
    $parent = Split-Path -Parent $Path
    if ($parent -and -not [IO.Directory]::Exists($parent)) {
        [void][IO.Directory]::CreateDirectory($parent)
    }
    [IO.File]::WriteAllText($Path, ($Text -replace "`r`n?", "`n"), $utf8NoBom)
}

function Invoke-Git([string]$WorkTree, [string[]]$GitArgs, [switch]$AllowFail) {
    $cmdArgs = @()
    if ($WorkTree) { $cmdArgs += @('-C', $WorkTree) }
    $cmdArgs += $GitArgs
    $prev = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    $output = & git @cmdArgs 2>&1
    $code = $LASTEXITCODE
    $ErrorActionPreference = $prev
    if ($code -ne 0 -and -not $AllowFail) {
        $text = ($output | ForEach-Object { "$_" }) -join "`n"
        throw "git $($GitArgs -join ' ') failed (exit $code): $text"
    }
    return [pscustomobject]@{
        ExitCode = $code
        Output = ($output | ForEach-Object { "$_" }) -join "`n"
    }
}

function Normalize-List([string[]]$Values) {
    $result = New-Object System.Collections.Generic.List[string]
    foreach ($entry in $Values) {
        if (-not $entry) { continue }
        foreach ($part in ($entry -split ',')) {
            $trimmed = $part.Trim()
            if ($trimmed -and -not $result.Contains($trimmed)) {
                $result.Add($trimmed)
            }
        }
    }
    return @($result)
}

function Resolve-AgentRoots {
    $ag = if ($AntigravityDir) { $AntigravityDir } else { Join-Path $env:USERPROFILE '.gemini\config\skills' }
    $cx = if ($CodexDir) { $CodexDir } else { Join-Path $env:USERPROFILE '.codex\skills' }
    $cl = $ClaudeDir
    if (-not $cl -and $WslDistro) {
        $user = $WslUser
        if (-not $user) {
            try {
                $prev = $ErrorActionPreference
                $ErrorActionPreference = 'Continue'
                $detected = & wsl.exe -d $WslDistro -e id -un 2>$null
                $code = $LASTEXITCODE
                $ErrorActionPreference = $prev
                if ($code -eq 0 -and $detected) {
                    $user = ($detected | Select-Object -First 1).Trim()
                }
            } catch {}
        }
        if ($user -and $user -match '^[A-Za-z0-9._-]+$') {
            $cl = "\\wsl.localhost\$WslDistro\home\$user\.claude\skills"
        }
    }
    return @{
        antigravity = $ag
        codex = $cx
        claude = $cl
    }
}

function Resolve-RemoteUrl([string]$CfgPath) {
    if ($Remote.Trim()) {
        $val = $Remote.Trim()
        Write-Utf8NoBom $CfgPath (($([ordered]@{ remote = $val } | ConvertTo-Json)) + "`n")
        return $val
    }
    if ($env:AGENTRELAY_SKILLS_REMOTE) {
        return $env:AGENTRELAY_SKILLS_REMOTE.Trim()
    }
    if ([IO.File]::Exists($CfgPath)) {
        $cfg = Get-Content -LiteralPath $CfgPath -Raw -Encoding UTF8 | ConvertFrom-Json
        if ($cfg.remote) { return ([string]$cfg.remote).Trim() }
    }
    throw "No remote configured. Pass -Remote 'ssh://<user>@<vps>/srv/agent-skills.git' once or set AGENTRELAY_SKILLS_REMOTE."
}

function Ensure-Mirror([string]$RepoPath, [string]$RemoteUrl) {
    if (-not [IO.Directory]::Exists($RepoPath)) {
        [void][IO.Directory]::CreateDirectory($RepoPath)
    }
    if (-not [IO.Directory]::Exists((Join-Path $RepoPath '.git'))) {
        [void](Invoke-Git $RepoPath @('init', '-b', 'main'))
        [void](Invoke-Git $RepoPath @('config', 'user.name', 'AgentRelay Skill Sync'))
        [void](Invoke-Git $RepoPath @('config', 'user.email', 'skill-sync@local'))
        [void](Invoke-Git $RepoPath @('remote', 'add', 'origin', $RemoteUrl))
    } else {
        $cur = Invoke-Git $RepoPath @('remote', 'get-url', 'origin') -AllowFail
        if ($cur.ExitCode -ne 0) {
            [void](Invoke-Git $RepoPath @('remote', 'add', 'origin', $RemoteUrl))
        } elseif ($cur.Output.Trim() -ne $RemoteUrl) {
            [void](Invoke-Git $RepoPath @('remote', 'set-url', 'origin', $RemoteUrl))
        }
    }
    $fetch = Invoke-Git $RepoPath @('fetch', 'origin') -AllowFail
    if ($fetch.ExitCode -ne 0) {
        throw "Failed to connect to cloud skill repo ($RemoteUrl): $($fetch.Output)"
    }
    $hasOriginMain = (Invoke-Git $RepoPath @('rev-parse', '--verify', 'refs/remotes/origin/main') -AllowFail).ExitCode -eq 0
    if ($hasOriginMain) {
        [void](Invoke-Git $RepoPath @('checkout', '-B', 'main', 'origin/main'))
    }
}

function Test-ExcludedPath([string]$RelPath) {
    $norm = $RelPath.Replace('\', '/')
    if ($norm -match '(^|/)(__pycache__|\.git|node_modules|\.venv|\.DS_Store)(/|$)') { return $true }
    if ($norm -match '\.(pyc|pyo|tmp|bak|log)$') { return $true }
    return $false
}

function Test-SensitiveFile([string]$FullPath, [string]$RelPath) {
    $name = Split-Path -Leaf $RelPath
    if ($name -match '^\.env(\.|$)' -or $name -match '\.(pem|key|p12|pfx|jks|keystore)$') {
        return "blocked secret filename: $RelPath"
    }
    $info = Get-Item -LiteralPath $FullPath
    if ($info.Length -gt 2097152) { return $null }
    $bytes = [IO.File]::ReadAllBytes($FullPath)
    if ($bytes.Length -eq 0) { return $null }
    $sampleLen = [Math]::Min($bytes.Length, 4096)
    for ($i = 0; $i -lt $sampleLen; $i++) {
        if ($bytes[$i] -eq 0) { return $null }
    }
    $text = [Text.Encoding]::UTF8.GetString($bytes)
    if ($text -match '-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----') {
        return "private key header in: $RelPath"
    }
    if ($text -match '(?i)\b(ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9]{20,})\b') {
        return "API token pattern in: $RelPath"
    }
    return $null
}

function Copy-SkillFolder([string]$SourceDir, [string]$DestDir) {
    if ([IO.Directory]::Exists($DestDir)) {
        Remove-Item -LiteralPath $DestDir -Recurse -Force
    }
    [void][IO.Directory]::CreateDirectory($DestDir)
    $srcRoot = $SourceDir.TrimEnd('\', '/')
    $files = Get-ChildItem -LiteralPath $SourceDir -Recurse -File -Force -ErrorAction SilentlyContinue
    foreach ($file in $files) {
        $rel = $file.FullName.Substring($srcRoot.Length).TrimStart('\', '/')
        if (Test-ExcludedPath $rel) { continue }
        if (-not $AllowSensitive) {
            $issue = Test-SensitiveFile $file.FullName $rel
            if ($issue) {
                throw "Sensitive content guard tripped ($issue). Remove it or re-run with -AllowSensitive."
            }
        }
        $target = Join-Path $DestDir $rel
        $targetParent = Split-Path -Parent $target
        if (-not [IO.Directory]::Exists($targetParent)) {
            [void][IO.Directory]::CreateDirectory($targetParent)
        }
        Copy-Item -LiteralPath $file.FullName -Destination $target -Force
    }
}

function Get-SkillDirs([string]$RootDir) {
    if (-not $RootDir -or -not [IO.Directory]::Exists($RootDir)) { return @() }
    return @(Get-ChildItem -LiteralPath $RootDir -Directory -Force | Where-Object {
        -not $_.Name.StartsWith('.') -and [IO.File]::Exists((Join-Path $_.FullName 'SKILL.md'))
    } | Sort-Object Name)
}

function Read-SkillSummary([string]$SkillDir) {
    $skillMd = Join-Path $SkillDir 'SKILL.md'
    if (-not [IO.File]::Exists($skillMd)) { return '' }
    $lines = Get-Content -LiteralPath $skillMd -TotalCount 30 -Encoding UTF8 -ErrorAction SilentlyContinue
    foreach ($line in $lines) {
        if ($line -match '^description:\s*(.+)$') {
            $desc = $Matches[1].Trim().Trim('"', "'")
            if ($desc -and $desc -notmatch '^[>|][+-]?$') {
                return ($desc.Substring(0, [Math]::Min(72, $desc.Length)))
            }
        }
    }
    return ''
}

$validAgents = @('antigravity', 'codex', 'claude')
$selectedAgents = Normalize-List $Agents
foreach ($a in $selectedAgents) {
    if ($validAgents -notcontains $a) {
        throw "Unsupported agent '$a'. Expected one of: antigravity, codex, claude."
    }
}
$selectedSkills = Normalize-List $Skills

$baseData = Join-Path $env:LOCALAPPDATA 'DeskDuo'
$repoPath = if ($MirrorDir) { $MirrorDir } else { Join-Path $baseData 'skill-sync-repo' }
$cfgFile = if ($ConfigPath) { $ConfigPath } else { Join-Path $baseData 'skill-sync-config.json' }
$roots = Resolve-AgentRoots
$remoteUrl = Resolve-RemoteUrl $cfgFile

Ensure-Mirror $repoPath $remoteUrl

if ($Action -eq 'backup') {
    $ignoreText = @(
        '__pycache__/'
        '*.pyc'
        '*.tmp'
        '*.bak'
        '*.log'
        '.env'
        '.env.*'
        '*.pem'
        '*.key'
        '*.p12'
        '*.jks'
    ) -join "`n"
    Write-Utf8NoBom (Join-Path $repoPath '.gitignore') ($ignoreText + "`n")

    $counts = [ordered]@{}
    foreach ($agent in $selectedAgents) {
        $srcRoot = $roots[$agent]
        if (-not $srcRoot -or -not [IO.Directory]::Exists($srcRoot)) {
            Write-Output "[$agent] skipped (local directory not found: $srcRoot)"
            continue
        }
        $skillDirs = Get-SkillDirs $srcRoot
        if ($selectedSkills.Count -gt 0) {
            $skillDirs = @($skillDirs | Where-Object { $selectedSkills -contains $_.Name })
        }
        $agentMirror = Join-Path $repoPath $agent
        if ($selectedSkills.Count -eq 0 -and [IO.Directory]::Exists($agentMirror)) {
            foreach ($existing in (Get-ChildItem -LiteralPath $agentMirror -Directory)) {
                if ($skillDirs.Name -notcontains $existing.Name) {
                    if (-not $DryRun) {
                        Remove-Item -LiteralPath $existing.FullName -Recurse -Force
                    }
                }
            }
        }
        if (-not $DryRun -and -not [IO.Directory]::Exists($agentMirror)) {
            [void][IO.Directory]::CreateDirectory($agentMirror)
        }
        foreach ($dir in $skillDirs) {
            $dest = Join-Path $agentMirror $dir.Name
            if ($DryRun) {
                Write-Output "[dry-run] backup $agent/$($dir.Name)"
            } else {
                Copy-SkillFolder $dir.FullName $dest
            }
        }
        $counts[$agent] = $skillDirs.Count
        Write-Output "[$agent] staged $($skillDirs.Count) skill(s) from $srcRoot (original folder untouched)"
    }

    if ($DryRun) {
        Write-Output 'Dry-run complete. No commit or push performed.'
        exit 0
    }

    [void](Invoke-Git $repoPath @('add', '-A'))
    $st = (Invoke-Git $repoPath @('status', '--porcelain')).Output.Trim()
    if (-not $st) {
        Write-Output 'Cloud backup is already up to date (0 changes).'
        exit 0
    }
    $commitMsg = if ($Message.Trim()) { $Message.Trim() } else {
        $hostLabel = $env:COMPUTERNAME
        "backup skills from $hostLabel ($([DateTime]::UtcNow.ToString('yyyy-MM-ddTHH:mm:ssZ')))"
    }
    [void](Invoke-Git $repoPath @('commit', '-m', $commitMsg))
    [void](Invoke-Git $repoPath @('push', '-u', 'origin', 'main'))
    Write-Output "Backup pushed to $remoteUrl successfully."
    exit 0
}

if ($Action -eq 'list') {
    $total = 0
    foreach ($agent in $selectedAgents) {
        $agentMirror = Join-Path $repoPath $agent
        $dirs = Get-SkillDirs $agentMirror
        Write-Output "=== $agent ($($dirs.Count)) ==="
        foreach ($d in $dirs) {
            $total++
            $summary = Read-SkillSummary $d.FullName
            if ($summary) {
                Write-Output "  - $($d.Name) : $summary"
            } else {
                Write-Output "  - $($d.Name)"
            }
        }
    }
    Write-Output "Total cloud skills listed: $total"
    exit 0
}

if ($Action -eq 'pull') {
    if (-not $All -and $selectedSkills.Count -eq 0) {
        throw "Specify -Skills 'name1,name2' for selective pull, or pass -All to pull all cloud skills."
    }
    $pulled = 0
    foreach ($agent in $selectedAgents) {
        $agentMirror = Join-Path $repoPath $agent
        $cloudDirs = Get-SkillDirs $agentMirror
        if ($selectedSkills.Count -gt 0) {
            $cloudDirs = @($cloudDirs | Where-Object { $selectedSkills -contains $_.Name })
        }
        if ($cloudDirs.Count -eq 0) { continue }
        $destRoot = $roots[$agent]
        if (-not $destRoot) {
            Write-Output "[$agent] skipped (target directory unavailable on this machine)"
            continue
        }
        if (-not $DryRun -and -not [IO.Directory]::Exists($destRoot)) {
            [void][IO.Directory]::CreateDirectory($destRoot)
        }
        foreach ($dir in $cloudDirs) {
            $target = Join-Path $destRoot $dir.Name
            if ($DryRun) {
                Write-Output "[dry-run] pull $agent/$($dir.Name) -> $target"
            } else {
                Copy-SkillFolder $dir.FullName $target
                Write-Output "[pulled] $agent/$($dir.Name) -> $target"
            }
            $pulled++
        }
    }
    if ($pulled -eq 0) {
        throw "No matching cloud skills found for agents=($($selectedAgents -join ',')) skills=($($selectedSkills -join ','))."
    }
    Write-Output "Pull complete: $pulled skill(s)."
    exit 0
}

# Action: status
Write-Output "Remote : $remoteUrl"
Write-Output "Mirror : $repoPath"
foreach ($agent in $selectedAgents) {
    $localDirs = @(Get-SkillDirs $roots[$agent] | ForEach-Object { $_.Name })
    $cloudDirs = @(Get-SkillDirs (Join-Path $repoPath $agent) | ForEach-Object { $_.Name })
    $localOnly = @($localDirs | Where-Object { $cloudDirs -notcontains $_ })
    $cloudOnly = @($cloudDirs | Where-Object { $localDirs -notcontains $_ })
    Write-Output "[$agent] local=$($localDirs.Count) cloud=$($cloudDirs.Count) localOnly=$($localOnly.Count) cloudOnly=$($cloudOnly.Count)"
    if ($localOnly.Count -gt 0) { Write-Output "  localOnly : $($localOnly -join ', ')" }
    if ($cloudOnly.Count -gt 0) { Write-Output "  cloudOnly : $($cloudOnly -join ', ')" }
}
