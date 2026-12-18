[CmdletBinding()]
param([Parameter(Mandatory=$true)] [string]$Makensis)

$ErrorActionPreference = 'Stop'
$temp = (Resolve-Path -LiteralPath ([IO.Path]::GetTempPath())).Path.TrimEnd([char]'\')
$test = Join-Path $temp ('deskduo-tray-test-' + [guid]::NewGuid().ToString('N'))
[void][IO.Directory]::CreateDirectory($test)
$prepared = $null
$oldOut = $env:DESKDUO_WINDOWS_OUT
$oldStage = $env:DESKDUO_WINDOWS_STAGE
$utf8 = [Text.UTF8Encoding]::new($false)

try {
    $prepared = & (Join-Path $PSScriptRoot 'windows-package.ps1') -PrepareOnly
    $win = Join-Path $prepared.source 'windows'
    $program = Join-Path $test 'DeskDuo tray regression.exe'
    $fixture = Join-Path $test 'test install'
    $support = Join-Path $fixture 'tools\antigravity'
    [void][IO.Directory]::CreateDirectory($support)
    @'
param([switch]$Global, [ValidateSet('Status','Enable','Disable')] [string]$Action)
if (-not $Global) { exit 4 }
$marker = Join-Path $PSScriptRoot 'synthetic-state'
if ($Action -eq 'Enable') { [IO.File]::WriteAllText($marker,'yes') }
if ($Action -eq 'Disable' -and [IO.File]::Exists($marker)) { [IO.File]::Delete($marker) }
$active = [IO.File]::Exists($marker)
$scope = if ($active) { 'global' } else { $null }
@{enabled=$active;registered=$active;scope=$scope;config='mock'} | ConvertTo-Json -Compress
'@ | Set-Content -LiteralPath (Join-Path $support 'windows-setup.ps1') -Encoding ASCII
    $entry = Join-Path $test 'Regression.cs'
    @'
using System;
using System.Windows.Forms;
internal static class Regression
{
    private static void Expect(TrayManager.AntigravitySwitchState state, CheckState check, string action)
    {
        if (state == null || state.CheckState != check || state.NextAction != action)
            throw new Exception("unexpected Antigravity switch state");
    }
    public static int Main(string[] args)
    {
        string fixture = args[0];
        if (TrayManager.ParseAntigravityState("{\"enabled\":\"yes\"}") != null)
            throw new Exception("invalid status accepted");
        Expect(TrayManager.ParseAntigravityState("{\"enabled\":true,\"registered\":true,\"scope\":\"project\"}"), CheckState.Unchecked, "Enable");
        Expect(TrayManager.ParseAntigravityState("{\"enabled\":false,\"registered\":true,\"scope\":\"global\"}"), CheckState.Indeterminate, "Disable");
        Expect(TrayManager.GetAntigravityState(fixture), CheckState.Unchecked, "Enable");
        if (TrayManager.RunAntigravitySetup(fixture, "Enable") == null) throw new Exception("mock enable failed");
        Expect(TrayManager.GetAntigravityState(fixture), CheckState.Checked, "Disable");
        if (TrayManager.RunAntigravitySetup(fixture, "Disable") == null) throw new Exception("mock disable failed");
        Expect(TrayManager.GetAntigravityState(fixture), CheckState.Unchecked, "Enable");
        Console.WriteLine("Staged C# tray compiles and the global switch controls the synthetic script via native PowerShell.");
        return 0;
    }
}
'@ | Set-Content -LiteralPath $entry -Encoding ASCII
    $net = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319'
    $compiler = Join-Path $net 'csc.exe'
    $argsForCompiler = @('/nologo','/codepage:65001','/target:exe','/platform:x64','/main:Regression',"/out:$program"
        "/win32icon:$(Join-Path $prepared.source 'docs\brand\agentrelay.ico')"
        "/reference:$(Join-Path $net 'System.Windows.Forms.dll')"
        "/reference:$(Join-Path $net 'System.Drawing.dll')"
        "/reference:$(Join-Path $net 'System.Web.Extensions.dll')"
        (Join-Path $win 'DeskDuoTray.cs')
        (Join-Path $win 'AntigravityTray.cs')
        (Join-Path $win 'AutoUpdateTray.cs')
        (Join-Path $win 'CodexRecoveryTray.cs')
        (Join-Path $win 'ClaudeConfig.cs')
        (Join-Path $win 'ClaudeTray.cs')
        $entry)
    & $compiler @argsForCompiler
    if ($LASTEXITCODE -ne 0) { throw 'Failed to compile the staged tray regression.' }
    & $program $fixture
    if ($LASTEXITCODE -ne 0) { throw 'Failed the staged tray regression.' }

    [void][IO.Directory]::CreateDirectory((Join-Path $fixture 'runtime'))
    Copy-Item -LiteralPath (Get-Command node.exe -ErrorAction Stop).Source -Destination (Join-Path $fixture 'runtime\node.exe')
    Copy-Item -LiteralPath $program -Destination (Join-Path $fixture 'DeskDuo.exe')
    $env:DESKDUO_WINDOWS_OUT = Join-Path $test 'Staged installer.exe'
    $env:DESKDUO_WINDOWS_STAGE = $fixture
    & $Makensis /V2 /INPUTCHARSET UTF8 "/DDESKDUO_VERSION=$($prepared.version)" $prepared.script
    if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $env:DESKDUO_WINDOWS_OUT -PathType Leaf)) {
        throw 'Failed to compile the staged NSIS uninstaller.'
    }
    $nsis = [IO.File]::ReadAllText($prepared.script,$utf8)
    $run = $nsis.IndexOf('-Global -Action Disable')
    $remove = $nsis.IndexOf('  Delete "$INSTDIR\tools\antigravity\windows-setup.ps1"')
    if ($run -lt 0 -or $remove -lt 0 -or $run -ge $remove) { throw 'Uninstall must revoke the global switch before removing it.' }
    Write-Host 'Staged NSIS compiles and revokes the global switch before removing its tooling.'

    $shortcutFixture = Join-Path $test 'Shortcut upgrade fixture.exe'
    $shortcutScript = Join-Path $PSScriptRoot '..\..\windows\tests\brand-shortcuts.nsi'
    & $Makensis /V2 /INPUTCHARSET UTF8 "/DTEST_EXE=$shortcutFixture" $shortcutScript
    if ($LASTEXITCODE -ne 0) { throw 'Failed to compile the shortcut upgrade fixture.' }
    $shortcutTest = Start-Process -FilePath $shortcutFixture -ArgumentList '/S' -Wait -PassThru -WindowStyle Hidden
    if ($shortcutTest.ExitCode -ne 0) { throw 'Failed to replace and remove the shortcuts in the upgrade fixture.' }
    Write-Host 'Upgrade replaces the old shortcut once, leaves unrelated shortcuts and cleans up on uninstall.'
} finally {
    $env:DESKDUO_WINDOWS_OUT = $oldOut
    $env:DESKDUO_WINDOWS_STAGE = $oldStage
    foreach ($folder in @($test, $prepared.source)) {
        if (-not $folder -or -not (Test-Path -LiteralPath $folder)) { continue }
        $resolved = (Resolve-Path -LiteralPath $folder).Path
        if ((Split-Path -Parent $resolved) -ne $temp -or
            (Split-Path -Leaf $resolved) -notmatch '^deskduo-(tray-test|bridge-build)-[0-9a-f]{32}$') {
            throw 'Refusing to remove an unexpected test directory.'
        }
        Remove-Item -LiteralPath $resolved -Recurse -Force
    }
}
