[CmdletBinding()]
param()
$ErrorActionPreference = 'Stop'
if ($env:OS -ne 'Windows_NT') { Write-Output 'SKIP: full tray regression script requires the Windows .NET Framework compiler.'; exit 0 }
$repo = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..\..')).Path
$net = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319'
$compiler = Join-Path $net 'csc.exe'
$temporary = Join-Path ([IO.Path]::GetTempPath()) ('agentrelay-full-tray-' + [guid]::NewGuid().ToString('N'))
[void][IO.Directory]::CreateDirectory($temporary)
try {
    $program = Join-Path $temporary 'ConfigRegression.exe'
    $sources = @(
        'windows\DeskDuoTray.cs','windows\CodexRecoveryTray.cs','windows\ClaudeConfig.cs','windows\ClaudeTray.cs',
        'tools\antigravity\AntigravityTray.cs','tools\antigravity\AutoUpdateTray.cs','windows\tests\claude-config.test.cs'
    ) | ForEach-Object { Join-Path $repo $_ }
    $arguments = @('/nologo','/codepage:65001','/target:exe','/platform:x64','/main:ClaudeConfigRegression',"/out:$program",
        "/reference:$(Join-Path $net 'System.Windows.Forms.dll')", "/reference:$(Join-Path $net 'System.Drawing.dll')",
        "/reference:$(Join-Path $net 'System.Web.Extensions.dll')") + $sources
    & $compiler @arguments
    if ($LASTEXITCODE -ne 0) { throw 'Full Windows tray compilation failed.' }
    & $program
    if ($LASTEXITCODE -ne 0) { throw 'Claude local configuration regression failed.' }
    $recovery = Join-Path $temporary 'RecoveryRegression.exe'
    $recoverySources = @($sources | Where-Object { $_ -notmatch 'claude-config\.test\.cs$' }) + (Join-Path $repo 'windows\tests\codex-recovery.test.cs')
    $recoveryArgs = @('/nologo','/codepage:65001','/target:exe','/platform:x64','/main:CodexRecoveryRegression',"/out:$recovery",
        "/reference:$(Join-Path $net 'System.Windows.Forms.dll')", "/reference:$(Join-Path $net 'System.Drawing.dll')",
        "/reference:$(Join-Path $net 'System.Web.Extensions.dll')") + $recoverySources
    & $compiler @recoveryArgs
    if ($LASTEXITCODE -ne 0) { throw 'Recovery regression compilation failed.' }
    & $recovery
    if ($LASTEXITCODE -ne 0) { throw 'Recovery regression failed.' }

    $first = Join-Path $temporary 'RecoveryFirstWindow.exe'
    $detail = Join-Path $temporary 'recovery-error.txt'
    $firstArgs = @('/nologo','/codepage:65001','/target:winexe','/platform:x64','/main:CodexRecoveryRegression',"/out:$first",
        "/reference:$(Join-Path $net 'System.Windows.Forms.dll')", "/reference:$(Join-Path $net 'System.Drawing.dll')",
        "/reference:$(Join-Path $net 'System.Web.Extensions.dll')") + $recoverySources
    & $compiler @firstArgs
    if ($LASTEXITCODE -ne 0) { throw 'First-window regression compilation failed.' }
    $run = Start-Process -FilePath $first -WindowStyle Hidden -ArgumentList ('"' + $detail + '"') -PassThru -Wait
    if ($run.ExitCode -ne 0) {
        if (Test-Path -LiteralPath $detail) { Get-Content -LiteralPath $detail }
        throw 'Codex recovery native window is not visible.'
    }
    Write-Output 'PASS: native visibility under hidden startup and reopening without a second task check.'
} finally {
    if (Test-Path -LiteralPath $temporary) { Remove-Item -LiteralPath $temporary -Recurse -Force }
}
