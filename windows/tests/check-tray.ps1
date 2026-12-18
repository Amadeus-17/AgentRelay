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
} finally {
    if (Test-Path -LiteralPath $temporary) { Remove-Item -LiteralPath $temporary -Recurse -Force }
}
