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

    # PC-A local skill directories (must remain untouched, no symlinks/moves)
    $pcA_ag = Join-Path $tmp 'pcA\ag'
    $pcA_cx = Join-Path $tmp 'pcA\cx'
    $pcA_cl = Join-Path $tmp 'pcA\cl'
    $pcA_mirror = Join-Path $tmp 'pcA\mirror'
    $pcA_cfg = Join-Path $tmp 'pcA\config.json'

    Write-Skill $pcA_ag 'ag-one' 'Antigravity skill one'
    Write-Skill $pcA_cx 'cx-alpha' 'Codex alpha'
    Write-Skill $pcA_cx 'cx-beta' 'Codex beta'
    Write-Skill $pcA_cx '.system' 'System internal should be ignored'
    Write-Skill $pcA_cl 'cl-review' 'Claude review skill'

    # 1. Backup from PC-A to VPS bare repo
    & $script -Action backup -Remote $remote `
        -AntigravityDir $pcA_ag -CodexDir $pcA_cx -ClaudeDir $pcA_cl `
        -MirrorDir $pcA_mirror -ConfigPath $pcA_cfg | Out-Null
    Assert-True ($LASTEXITCODE -eq 0) 'PC-A backup should succeed'
    Assert-True ([IO.File]::Exists((Join-Path $pcA_ag 'ag-one\SKILL.md'))) 'PC-A original skill stays in place'
    Assert-True (-not [IO.Directory]::Exists((Join-Path $pcA_mirror 'codex\.system'))) '.system directory must be excluded'

    # 2. Sensitive content guard blocks private keys
    $badSkill = Join-Path $pcA_ag 'bad-secret'
    Write-Skill $pcA_ag 'bad-secret' 'Normal body'
    $fakeHeader = '-----BEGIN ' + 'PRIVATE KEY-----'
    [IO.File]::WriteAllText((Join-Path $badSkill 'leak.txt'), "$fakeHeader`nFAKE`n", $utf8)
    $blocked = $false
    try {
        & $script -Action backup -Remote $remote `
            -AntigravityDir $pcA_ag -CodexDir $pcA_cx -ClaudeDir $pcA_cl `
            -MirrorDir $pcA_mirror -ConfigPath $pcA_cfg | Out-Null
    } catch {
        $blocked = $_.Exception.Message -match 'Sensitive content guard'
    }
    Assert-True $blocked 'Sensitive content guard must block private key material'
    Remove-Item -LiteralPath $badSkill -Recurse -Force

    # 3. PC-B list + selective on-demand pull without touching existing PC-B skills
    $pcB_ag = Join-Path $tmp 'pcB\ag'
    $pcB_cx = Join-Path $tmp 'pcB\cx'
    $pcB_cl = Join-Path $tmp 'pcB\cl'
    $pcB_mirror = Join-Path $tmp 'pcB\mirror'
    $pcB_cfg = Join-Path $tmp 'pcB\config.json'
    Write-Skill $pcB_cx 'local-only-skill' 'Already on PC-B'

    $listOut = (& $script -Action list -Remote $remote `
        -AntigravityDir $pcB_ag -CodexDir $pcB_cx -ClaudeDir $pcB_cl `
        -MirrorDir $pcB_mirror -ConfigPath $pcB_cfg) -join "`n"
    Assert-True ($listOut -match 'ag-one' -and $listOut -match 'cx-alpha' -and $listOut -match 'cl-review') 'PC-B list should show all 3 agents'

    # Dry-run must not write files
    & $script -Action pull -Agents codex -Skills cx-alpha -DryRun `
        -AntigravityDir $pcB_ag -CodexDir $pcB_cx -ClaudeDir $pcB_cl `
        -MirrorDir $pcB_mirror -ConfigPath $pcB_cfg | Out-Null
    Assert-True (-not [IO.Directory]::Exists((Join-Path $pcB_cx 'cx-alpha'))) 'DryRun must not write skill folder'

    # Real selective pull of ONLY cx-alpha
    & $script -Action pull -Agents codex -Skills cx-alpha `
        -AntigravityDir $pcB_ag -CodexDir $pcB_cx -ClaudeDir $pcB_cl `
        -MirrorDir $pcB_mirror -ConfigPath $pcB_cfg | Out-Null
    Assert-True ([IO.File]::Exists((Join-Path $pcB_cx 'cx-alpha\SKILL.md'))) 'Selective pull should copy cx-alpha'
    Assert-True (-not [IO.Directory]::Exists((Join-Path $pcB_cx 'cx-beta'))) 'Selective pull must not pull cx-beta'
    Assert-True ([IO.File]::Exists((Join-Path $pcB_cx 'local-only-skill\SKILL.md'))) 'Existing PC-B skill must stay intact'

    # Full pull on PC-B brings all 3 agents
    & $script -Action pull -All `
        -AntigravityDir $pcB_ag -CodexDir $pcB_cx -ClaudeDir $pcB_cl `
        -MirrorDir $pcB_mirror -ConfigPath $pcB_cfg | Out-Null
    Assert-True ([IO.File]::Exists((Join-Path $pcB_ag 'ag-one\SKILL.md'))) 'Pull -All should copy antigravity'
    Assert-True ([IO.File]::Exists((Join-Path $pcB_cx 'cx-beta\SKILL.md'))) 'Pull -All should copy codex'
    Assert-True ([IO.File]::Exists((Join-Path $pcB_cl 'cl-review\SKILL.md'))) 'Pull -All should copy claude'

    Write-Output 'ALL 6 SKILL-SYNC TESTS PASSED'
} finally {
    if ([IO.Directory]::Exists($tmp)) {
        Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
    }
}
