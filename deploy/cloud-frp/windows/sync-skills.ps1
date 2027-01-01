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
    [string]$AntigravityPluginsDir = '',
    [string]$CodexDir = '',
    [string]$AgentsSharedDir = '',
    [string]$ClaudeDir = '',
    [string]$ClaudeCommandsDir = '',
    [string]$ClaudePluginsDir = '',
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
    $agPlugins = if ($AntigravityPluginsDir) { $AntigravityPluginsDir } else { Join-Path $env:USERPROFILE '.gemini\config\plugins' }
    $cx = if ($CodexDir) { $CodexDir } else { Join-Path $env:USERPROFILE '.codex\skills' }
    $shared = if ($AgentsSharedDir) { $AgentsSharedDir } else { Join-Path $env:USERPROFILE '.agents\skills' }
    $cl = $ClaudeDir
    $clCmds = $ClaudeCommandsDir
    $clPlugins = $ClaudePluginsDir
    if ((-not $cl -or -not $clCmds -or -not $clPlugins) -and $WslDistro) {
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
            $wslClaude = "\\wsl.localhost\$WslDistro\home\$user\.claude"
            if (-not $cl) { $cl = Join-Path $wslClaude 'skills' }
            if (-not $clCmds) { $clCmds = Join-Path $wslClaude 'commands' }
            if (-not $clPlugins) { $clPlugins = Join-Path $wslClaude 'plugins' }
        }
    }
    return @{
        antigravity = @{ primary = $ag; plugins = $agPlugins }
        codex = @{ primary = $cx; shared = $shared }
        claude = @{ primary = $cl; commands = $clCmds; plugins = $clPlugins }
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
    if ($norm -match '(^|/)(__pycache__|\.git|node_modules|\.venv|\.DS_Store|_backup)(/|$)') { return $true }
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

function Get-DirectSkillDirs([string]$RootDir) {
    if (-not $RootDir -or -not [IO.Directory]::Exists($RootDir)) { return @() }
    return @(Get-ChildItem -LiteralPath $RootDir -Directory -Force -ErrorAction SilentlyContinue | Where-Object {
        -not $_.Name.StartsWith('.') -and -not $_.Name.StartsWith('_') -and [IO.File]::Exists((Join-Path $_.FullName 'SKILL.md'))
    } | Sort-Object Name)
}

function Get-PluginSkillDirs([string]$PluginsRoot) {
    if (-not $PluginsRoot -or -not [IO.Directory]::Exists($PluginsRoot)) { return @() }
    $found = New-Object System.Collections.Generic.List[object]
    $seen = @{}
    $pluginDirs = Get-ChildItem -LiteralPath $PluginsRoot -Directory -Force -ErrorAction SilentlyContinue | Where-Object {
        -not $_.Name.StartsWith('.') -and -not $_.Name.StartsWith('_') -and $_.Name -notin @('marketplaces', 'tmp', 'temp')
    } | Sort-Object Name
    foreach ($plugin in $pluginDirs) {
        $skillsDir = Join-Path $plugin.FullName 'skills'
        foreach ($sd in (Get-DirectSkillDirs $skillsDir)) {
            if (-not $seen.ContainsKey($sd.Name)) {
                $seen[$sd.Name] = $true
                $found.Add([pscustomobject]@{ Name = $sd.Name; FullName = $sd.FullName; Source = "plugin:$($plugin.Name)" })
            }
        }
    }
    $cacheDir = Join-Path $PluginsRoot 'cache'
    if ([IO.Directory]::Exists($cacheDir)) {
        $skillFiles = Get-ChildItem -LiteralPath $cacheDir -Recurse -File -Filter 'SKILL.md' -ErrorAction SilentlyContinue
        foreach ($sf in $skillFiles) {
            $dir = Split-Path -Parent $sf.FullName
            if ($dir -match '(\\|/)(_backup|\.git|node_modules|tmp)(\\|/)') { continue }
            $name = Split-Path -Leaf $dir
            if ($name.StartsWith('.') -or $seen.ContainsKey($name)) { continue }
            $seen[$name] = $true
            $found.Add([pscustomobject]@{ Name = $name; FullName = $dir; Source = 'plugin-cache' })
        }
    }
    return @($found | Sort-Object Name)
}

function Discover-LocalAgentSkills([string]$Agent, [hashtable]$AgentCfg) {
    $items = New-Object System.Collections.Generic.List[object]
    $seen = @{}
    foreach ($sd in (Get-DirectSkillDirs $AgentCfg.primary)) {
        $seen[$sd.Name] = $true
        $items.Add([pscustomobject]@{ Name = $sd.Name; FullName = $sd.FullName; Kind = 'skill'; Source = 'local' })
    }
    if ($Agent -eq 'antigravity' -and $AgentCfg.plugins) {
        foreach ($ps in (Get-PluginSkillDirs $AgentCfg.plugins)) {
            if (-not $seen.ContainsKey($ps.Name)) {
                $seen[$ps.Name] = $true
                $items.Add([pscustomobject]@{ Name = $ps.Name; FullName = $ps.FullName; Kind = 'skill'; Source = $ps.Source })
            }
        }
    }
    if ($Agent -eq 'codex' -and $AgentCfg.shared) {
        foreach ($sd in (Get-DirectSkillDirs $AgentCfg.shared)) {
            if (-not $seen.ContainsKey($sd.Name)) {
                $seen[$sd.Name] = $true
                $items.Add([pscustomobject]@{ Name = $sd.Name; FullName = $sd.FullName; Kind = 'skill'; Source = 'agents-shared' })
            }
        }
    }
    if ($Agent -eq 'claude') {
        if ($AgentCfg.plugins) {
            foreach ($ps in (Get-PluginSkillDirs $AgentCfg.plugins)) {
                if (-not $seen.ContainsKey($ps.Name)) {
                    $seen[$ps.Name] = $true
                    $items.Add([pscustomobject]@{ Name = $ps.Name; FullName = $ps.FullName; Kind = 'skill'; Source = $ps.Source })
                }
            }
        }
        if ($AgentCfg.commands -and [IO.Directory]::Exists($AgentCfg.commands)) {
            $cmdFiles = Get-ChildItem -LiteralPath $AgentCfg.commands -File -Filter '*.md' -ErrorAction SilentlyContinue | Sort-Object Name
            foreach ($cf in $cmdFiles) {
                $cmdName = 'cmd-' + [IO.Path]::GetFileNameWithoutExtension($cf.Name)
                if (-not $seen.ContainsKey($cmdName)) {
                    $seen[$cmdName] = $true
                    $items.Add([pscustomobject]@{ Name = $cmdName; FullName = $cf.FullName; Kind = 'command'; Source = 'claude-command' })
                }
            }
        }
    }
    return @($items | Sort-Object Name)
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

    foreach ($agent in $selectedAgents) {
        $agentCfg = $roots[$agent]
        $discovered = Discover-LocalAgentSkills $agent $agentCfg
        if ($selectedSkills.Count -gt 0) {
            $discovered = @($discovered | Where-Object { $selectedSkills -contains $_.Name })
        }
        $skillItems = @($discovered | Where-Object { $_.Kind -eq 'skill' })
        $cmdItems = @($discovered | Where-Object { $_.Kind -eq 'command' })
        $agentMirror = Join-Path $repoPath $agent

        if ($selectedSkills.Count -eq 0 -and [IO.Directory]::Exists($agentMirror)) {
            foreach ($existing in (Get-ChildItem -LiteralPath $agentMirror -Directory)) {
                if ($existing.Name -eq '_commands') { continue }
                if ($skillItems.Name -notcontains $existing.Name) {
                    if (-not $DryRun) { Remove-Item -LiteralPath $existing.FullName -Recurse -Force }
                }
            }
        }
        if (-not $DryRun -and -not [IO.Directory]::Exists($agentMirror)) {
            [void][IO.Directory]::CreateDirectory($agentMirror)
        }
        foreach ($item in $skillItems) {
            $dest = Join-Path $agentMirror $item.Name
            if ($DryRun) {
                Write-Output "[dry-run] backup $agent/$($item.Name) ($($item.Source))"
            } else {
                Copy-SkillFolder $item.FullName $dest
            }
        }
        if ($agent -eq 'claude' -and $cmdItems.Count -gt 0) {
            $cmdMirror = Join-Path $agentMirror '_commands'
            if (-not $DryRun) {
                if ([IO.Directory]::Exists($cmdMirror) -and $selectedSkills.Count -eq 0) {
                    Remove-Item -LiteralPath $cmdMirror -Recurse -Force
                }
                [void][IO.Directory]::CreateDirectory($cmdMirror)
            }
            foreach ($cmd in $cmdItems) {
                $leaf = Split-Path -Leaf $cmd.FullName
                if (-not $AllowSensitive) {
                    $issue = Test-SensitiveFile $cmd.FullName "claude/_commands/$leaf"
                    if ($issue) { throw "Sensitive content guard tripped ($issue)." }
                }
                if ($DryRun) {
                    Write-Output "[dry-run] backup claude/_commands/$leaf"
                } else {
                    Copy-Item -LiteralPath $cmd.FullName -Destination (Join-Path $cmdMirror $leaf) -Force
                }
            }
        }
        Write-Output "[$agent] staged $($skillItems.Count) skill(s) + $($cmdItems.Count) command(s) (original folders untouched)"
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
        "backup skills from $($env:COMPUTERNAME) ($([DateTime]::UtcNow.ToString('yyyy-MM-ddTHH:mm:ssZ')))"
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
        $dirs = Get-DirectSkillDirs $agentMirror
        $cmdMirror = Join-Path $agentMirror '_commands'
        $cmds = if ([IO.Directory]::Exists($cmdMirror)) { @(Get-ChildItem -LiteralPath $cmdMirror -File -Filter '*.md' | Sort-Object Name) } else { @() }
        Write-Output "=== $agent ($($dirs.Count) skills, $($cmds.Count) commands) ==="
        foreach ($d in $dirs) {
            $total++
            $summary = Read-SkillSummary $d.FullName
            if ($summary) { Write-Output "  - $($d.Name) : $summary" }
            else { Write-Output "  - $($d.Name)" }
        }
        foreach ($c in $cmds) {
            $total++
            Write-Output "  - cmd-$([IO.Path]::GetFileNameWithoutExtension($c.Name)) [claude command]"
        }
    }
    Write-Output "Total cloud items listed: $total"
    exit 0
}

if ($Action -eq 'pull') {
    if (-not $All -and $selectedSkills.Count -eq 0) {
        throw "Specify -Skills 'name1,name2' for selective pull, or pass -All to pull all cloud skills."
    }
    $pulled = 0
    foreach ($agent in $selectedAgents) {
        $agentMirror = Join-Path $repoPath $agent
        $cloudDirs = Get-DirectSkillDirs $agentMirror
        if ($selectedSkills.Count -gt 0) {
            $cloudDirs = @($cloudDirs | Where-Object { $selectedSkills -contains $_.Name })
        }
        $destRoot = $roots[$agent].primary
        if ($cloudDirs.Count -gt 0) {
            if (-not $destRoot) {
                Write-Output "[$agent] skipped (target directory unavailable on this machine)"
            } else {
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
        }
        if ($agent -eq 'claude') {
            $cmdMirror = Join-Path $agentMirror '_commands'
            $destCmds = $roots.claude.commands
            if ([IO.Directory]::Exists($cmdMirror) -and $destCmds) {
                $cmds = @(Get-ChildItem -LiteralPath $cmdMirror -File -Filter '*.md' | Sort-Object Name)
                if ($selectedSkills.Count -gt 0) {
                    $cmds = @($cmds | Where-Object { $selectedSkills -contains ('cmd-' + [IO.Path]::GetFileNameWithoutExtension($_.Name)) })
                }
                if ($cmds.Count -gt 0) {
                    if (-not $DryRun -and -not [IO.Directory]::Exists($destCmds)) {
                        [void][IO.Directory]::CreateDirectory($destCmds)
                    }
                    foreach ($c in $cmds) {
                        $target = Join-Path $destCmds $c.Name
                        if ($DryRun) { Write-Output "[dry-run] pull claude command $($c.Name) -> $target" }
                        else { Copy-Item -LiteralPath $c.FullName -Destination $target -Force; Write-Output "[pulled] claude command $($c.Name) -> $target" }
                        $pulled++
                    }
                }
            }
        }
    }
    if ($pulled -eq 0) {
        throw "No matching cloud skills found for agents=($($selectedAgents -join ',')) skills=($($selectedSkills -join ','))."
    }
    Write-Output "Pull complete: $pulled item(s)."
    exit 0
}

# Action: status
Write-Output "Remote : $remoteUrl"
Write-Output "Mirror : $repoPath"
foreach ($agent in $selectedAgents) {
    $localItems = @(Discover-LocalAgentSkills $agent $roots[$agent] | Where-Object { $_.Kind -eq 'skill' } | ForEach-Object { $_.Name })
    $cloudItems = @(Get-DirectSkillDirs (Join-Path $repoPath $agent) | ForEach-Object { $_.Name })
    $localOnly = @($localItems | Where-Object { $cloudItems -notcontains $_ })
    $cloudOnly = @($cloudItems | Where-Object { $localItems -notcontains $_ })
    Write-Output "[$agent] local=$($localItems.Count) cloud=$($cloudItems.Count) localOnly=$($localOnly.Count) cloudOnly=$($cloudOnly.Count)"
    if ($localOnly.Count -gt 0) { Write-Output "  localOnly : $($localOnly -join ', ')" }
    if ($cloudOnly.Count -gt 0) { Write-Output "  cloudOnly : $($cloudOnly -join ', ')" }
}
