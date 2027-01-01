$ErrorActionPreference = 'Stop'
$script = Join-Path $PSScriptRoot 'sync-skills.ps1'
$utf8 = [Text.UTF8Encoding]::new($false)

function Assert-True([bool]$Cond, [string]$Msg) {
    if (-not $Cond) { throw "ASSERTION FAILED: $Msg" }
}

function Write-Skill([string]$Root, [string]$Name, [string]$Body) {
    $dir = Join-Path $Root $Name
    [void][IO.Directory]::CreateDirectory($dir)
    $md = "---`nname: $Name`ndescription: Test skill $Name`n---`n`n$Body`n"
    [IO.File]::WriteAllText((Join-Path $dir 'SKILL.md'), $md, $utf8)
}

$tmp = Join-Path ([IO.Path]::GetTempPath()) ("skill-sync-test-" + [guid]::NewGuid().ToString('N'))
[void][IO.Directory]::CreateDirectory($tmp)

try {
    $bare = Join-Path $tmp 'vps-skills.git'
    & git init --bare -b main $bare *> $null
    if ($LASTEXITCODE -ne 0) {
        & git init --bare $bare *> $null
        & git -C $bare symbolic-ref HEAD refs/heads/main *> $null
    }
    $remote = 'file:///' + ($bare.Replace('\', '/'))

    $pcA_ag = Join-Path $tmp 'pcA\ag'
    $pcA_agPlugins = Join-Path $tmp 'pcA\ag-plugins'
    $pcA_cx = Join-Path $tmp 'pcA\cx'
    $pcA_shared = Join-Path $tmp 'pcA\shared-agents'
    $pcA_cl = Join-Path $tmp 'pcA\cl'
    $pcA_clCmds = Join-Path $tmp 'pcA\cl-cmds'
    $pcA_clPlugins = Join-Path $tmp 'pcA\cl-plugins'
    $pcA_mirror = Join-Path $tmp 'pcA\mirror'
    $pcA_cfg = Join-Path $tmp 'pcA\config.json'

    Write-Skill $pcA_ag 'ag-one' 'Antigravity skill one'
    Write-Skill (Join-Path $pcA_agPlugins 'my-plugin\skills') 'ag-plugin-skill' 'Installed AGY plugin skill'
    Write-Skill $pcA_cx 'cx-alpha' 'Codex alpha'
    Write-Skill $pcA_cx 'cx-beta' 'Codex beta'
    Write-Skill $pcA_cx '.system' 'System internal should be ignored'
    Write-Skill $pcA_shared 'shared-community-skill' 'Downloaded shared agent skill'
    Write-Skill $pcA_cl 'cl-review' 'Claude review skill'
    Write-Skill (Join-Path $pcA_clPlugins 'installed-pack\skills') 'cl-plugin-skill' 'Installed Claude plugin skill'
    [void][IO.Directory]::CreateDirectory($pcA_clCmds)
    [IO.File]::WriteAllText((Join-Path $pcA_clCmds 'quick-audit.md'), "# Quick Audit Command`n", $utf8)

    # 1. Backup from PC-A to VPS bare repo (includes user + installed plugin skills + commands)
    & $script -Action backup -Remote $remote `
        -AntigravityDir $pcA_ag -AntigravityPluginsDir $pcA_agPlugins `
        -CodexDir $pcA_cx -AgentsSharedDir $pcA_shared `
        -ClaudeDir $pcA_cl -ClaudeCommandsDir $pcA_clCmds -ClaudePluginsDir $pcA_clPlugins `
        -MirrorDir $pcA_mirror -ConfigPath $pcA_cfg | Out-Null
    Assert-True ($LASTEXITCODE -eq 0) 'PC-A backup should succeed'
    Assert-True ([IO.File]::Exists((Join-Path $pcA_ag 'ag-one\SKILL.md'))) 'PC-A original skill stays in place'
    Assert-True ([IO.File]::Exists((Join-Path $pcA_mirror 'antigravity\ag-plugin-skill\SKILL.md'))) 'AGY plugin skill must be backed up'
    Assert-True ([IO.File]::Exists((Join-Path $pcA_mirror 'codex\shared-community-skill\SKILL.md'))) 'Shared .agents skill must be backed up under codex'
    Assert-True ([IO.File]::Exists((Join-Path $pcA_mirror 'claude\cl-plugin-skill\SKILL.md'))) 'Claude plugin skill must be backed up'
    Assert-True ([IO.File]::Exists((Join-Path $pcA_mirror 'claude\_commands\quick-audit.md'))) 'Claude custom command must be backed up'
    Assert-True (-not [IO.Directory]::Exists((Join-Path $pcA_mirror 'codex\.system'))) '.system directory must be excluded'

    # 2. Sensitive content guard blocks private keys
    $badSkill = Join-Path $pcA_ag 'bad-secret'
    Write-Skill $pcA_ag 'bad-secret' 'Normal body'
    $fakeHeader = '-----BEGIN ' + 'PRIVATE KEY-----'
    [IO.File]::WriteAllText((Join-Path $badSkill 'leak.txt'), "$fakeHeader`nFAKE`n", $utf8)
    $blocked = $false
    try {
        & $script -Action backup -Remote $remote `
            -AntigravityDir $pcA_ag -AntigravityPluginsDir $pcA_agPlugins `
            -CodexDir $pcA_cx -AgentsSharedDir $pcA_shared `
            -ClaudeDir $pcA_cl -ClaudeCommandsDir $pcA_clCmds -ClaudePluginsDir $pcA_clPlugins `
            -MirrorDir $pcA_mirror -ConfigPath $pcA_cfg | Out-Null
    } catch {
        $blocked = $_.Exception.Message -match 'Sensitive content guard'
    }
    Assert-True $blocked 'Sensitive content guard must block private key material'
    Remove-Item -LiteralPath $badSkill -Recurse -Force

    # 3. PC-B list + selective on-demand pull without touching existing PC-B skills
    $pcB_ag = Join-Path $tmp 'pcB\ag'
    $pcB_agPlugins = Join-Path $tmp 'pcB\ag-plugins'
    $pcB_cx = Join-Path $tmp 'pcB\cx'
    $pcB_shared = Join-Path $tmp 'pcB\shared-agents'
    $pcB_cl = Join-Path $tmp 'pcB\cl'
    $pcB_clCmds = Join-Path $tmp 'pcB\cl-cmds'
    $pcB_clPlugins = Join-Path $tmp 'pcB\cl-plugins'
    $pcB_mirror = Join-Path $tmp 'pcB\mirror'
    $pcB_cfg = Join-Path $tmp 'pcB\config.json'
    Write-Skill $pcB_cx 'local-only-skill' 'Already on PC-B'

    $listOut = (& $script -Action list -Remote $remote `
        -AntigravityDir $pcB_ag -AntigravityPluginsDir $pcB_agPlugins `
        -CodexDir $pcB_cx -AgentsSharedDir $pcB_shared `
        -ClaudeDir $pcB_cl -ClaudeCommandsDir $pcB_clCmds -ClaudePluginsDir $pcB_clPlugins `
        -MirrorDir $pcB_mirror -ConfigPath $pcB_cfg) -join "`n"
    Assert-True ($listOut -match 'ag-plugin-skill' -and $listOut -match 'shared-community-skill' -and $listOut -match 'cl-plugin-skill' -and $listOut -match 'cmd-quick-audit') 'PC-B list should show user, plugin skills, and Claude commands'

    # Dry-run must not write files
    & $script -Action pull -Agents codex -Skills cx-alpha -DryRun `
        -AntigravityDir $pcB_ag -AntigravityPluginsDir $pcB_agPlugins `
        -CodexDir $pcB_cx -AgentsSharedDir $pcB_shared `
        -ClaudeDir $pcB_cl -ClaudeCommandsDir $pcB_clCmds -ClaudePluginsDir $pcB_clPlugins `
        -MirrorDir $pcB_mirror -ConfigPath $pcB_cfg | Out-Null
    Assert-True (-not [IO.Directory]::Exists((Join-Path $pcB_cx 'cx-alpha'))) 'DryRun must not write skill folder'

    # Real selective pull of ONLY cx-alpha
    & $script -Action pull -Agents codex -Skills cx-alpha `
        -AntigravityDir $pcB_ag -AntigravityPluginsDir $pcB_agPlugins `
        -CodexDir $pcB_cx -AgentsSharedDir $pcB_shared `
        -ClaudeDir $pcB_cl -ClaudeCommandsDir $pcB_clCmds -ClaudePluginsDir $pcB_clPlugins `
        -MirrorDir $pcB_mirror -ConfigPath $pcB_cfg | Out-Null
    Assert-True ([IO.File]::Exists((Join-Path $pcB_cx 'cx-alpha\SKILL.md'))) 'Selective pull should copy cx-alpha'
    Assert-True (-not [IO.Directory]::Exists((Join-Path $pcB_cx 'cx-beta'))) 'Selective pull must not pull cx-beta'
    Assert-True ([IO.File]::Exists((Join-Path $pcB_cx 'local-only-skill\SKILL.md'))) 'Existing PC-B skill must stay intact'

    # Full pull on PC-B brings all 3 agents' skills + plugin skills + Claude commands
    & $script -Action pull -All `
        -AntigravityDir $pcB_ag -AntigravityPluginsDir $pcB_agPlugins `
        -CodexDir $pcB_cx -AgentsSharedDir $pcB_shared `
        -ClaudeDir $pcB_cl -ClaudeCommandsDir $pcB_clCmds -ClaudePluginsDir $pcB_clPlugins `
        -MirrorDir $pcB_mirror -ConfigPath $pcB_cfg | Out-Null
    Assert-True ([IO.File]::Exists((Join-Path $pcB_ag 'ag-plugin-skill\SKILL.md'))) 'Pull -All should copy AGY plugin skill'
    Assert-True ([IO.File]::Exists((Join-Path $pcB_cx 'shared-community-skill\SKILL.md'))) 'Pull -All should copy shared skill'
    Assert-True ([IO.File]::Exists((Join-Path $pcB_cl 'cl-plugin-skill\SKILL.md'))) 'Pull -All should copy Claude plugin skill'
    Assert-True ([IO.File]::Exists((Join-Path $pcB_clCmds 'quick-audit.md'))) 'Pull -All should copy Claude command'

    Write-Output 'ALL 10 SKILL-SYNC TESTS PASSED'
} finally {
    if ([IO.Directory]::Exists($tmp)) {
        Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
    }
}
