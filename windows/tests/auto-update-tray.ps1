$ErrorActionPreference = 'Stop'
if ($env:OS -ne 'Windows_NT') { Write-Output 'SKIP: updater tray subprocess integration requires Windows PowerShell and .NET Framework.'; exit 0 }
$repo = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..\..')).Path
$temp = (Resolve-Path -LiteralPath ([IO.Path]::GetTempPath())).Path.TrimEnd([char]'\')
$fixture = Join-Path $temp ('agentrelay-update-tray-' + [Guid]::NewGuid().ToString('N'))
$install = Join-Path $fixture 'fake install'
$tools = Join-Path $install 'tools\windows'
[void][IO.Directory]::CreateDirectory($tools)
$utf8 = [Text.UTF8Encoding]::new($false)
$compiler = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
$framework = Split-Path -Parent $compiler

try {
    [IO.File]::WriteAllText((Join-Path $fixture 'Probe.cs'), @'
using System;
using System.Diagnostics;
using System.IO;
using System.Reflection;

internal static class Probe {
    private static void Need(bool value, string label) { if (!value) throw new Exception(label); }

    private static int Main(string[] args) {
        var root = args[0] + Path.DirectorySeparatorChar;
        var data = Path.Combine(args[0], "foreign data folder") + Path.DirectorySeparatorChar;
        var preference = typeof(TrayManager).GetMethod("ReadUpdatePreference", BindingFlags.Static | BindingFlags.NonPublic);
        Need((bool)preference.Invoke(null, new object[] { root }), "automatic update defaults on");
        File.WriteAllText(Path.Combine(root, "settings.json"), "{\"enabled\":false}");
        Need(!(bool)preference.Invoke(null, new object[] { root }), "explicit opt-out is preserved");
        var check = TrayManager.UpdateProcessInfo(root, "Check", 0, 0, null);
        Need(check != null && !check.UseShellExecute && check.CreateNoWindow, "check uses hidden direct PowerShell");
        Need(check.RedirectStandardOutput && check.RedirectStandardError, "check captures result");
        var probe = typeof(TrayManager).GetMethod("UpdateAvailable", BindingFlags.Static | BindingFlags.NonPublic);
        Need((bool)probe.Invoke(null, new object[] { root }), "tray accepts a validated update");
        Need(File.Exists(Path.Combine(args[0], "check-fixture-ok")), "hidden Check reaches the synthetic receiver");
        // The following checks only argv construction against a fake receiver.
        // They do not invoke the production installer.
        var apply = TrayManager.UpdateProcessInfo(root, "Apply", 1024, 2048, data);
        Need(apply != null && !apply.UseShellExecute && apply.CreateNoWindow, "apply uses hidden direct PowerShell");
        Need(!apply.WorkingDirectory.StartsWith(args[0], StringComparison.OrdinalIgnoreCase), "updater can replace install tree");
        Need(apply.Arguments.Contains("-TrayPid 1024 -GatewayPid 2048"), "only captured owned pids forwarded");
        using (var child = Process.Start(apply)) {
            Need(child.WaitForExit(10000) && child.ExitCode == 0, "hidden Apply passes settings");
        }
        Need(File.Exists(Path.Combine(args[0], "apply-fixture-ok")), "Apply arguments validated by receiver");
        Console.WriteLine("Windows tray default-on, explicit opt-out and synthetic updater arguments passed.");
        return 0;
    }
}
'@, $utf8)
    [IO.File]::WriteAllText((Join-Path $tools 'AgentRelayUpdate.ps1'), @'
param([string]$Action, [string]$InstallRoot, [string]$ExpectedDataDir, [int]$TrayPid, [int]$GatewayPid)
$root = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..\..')).Path
if ($InstallRoot -ne $root) { exit 2 }
if ($Action -eq 'Check') {
    [IO.File]::WriteAllText((Join-Path $root 'check-fixture-ok'), 'ok')
    Write-Output '{"status":"available","version":"0.6.42"}'
    exit 0
}
if ($Action -ne 'Apply' -or $ExpectedDataDir -ne (Join-Path $root 'foreign data folder') -or
    $TrayPid -ne 1024 -or $GatewayPid -ne 2048) { exit 3 }
[IO.File]::WriteAllText((Join-Path $root 'apply-fixture-ok'), 'ok')
'@, $utf8)
    $out = Join-Path $fixture 'probe.exe'
    $compilerArgs = @(
        '/nologo', '/codepage:65001', '/target:exe', '/platform:x64', '/main:Probe', "/out:$out"
        "/reference:$(Join-Path $framework 'System.Windows.Forms.dll')"
        "/reference:$(Join-Path $framework 'System.Drawing.dll')"
        "/reference:$(Join-Path $framework 'System.Web.Extensions.dll')"
        (Join-Path $repo 'windows\DeskDuoTray.cs'), (Join-Path $fixture 'Probe.cs')
        (Join-Path $repo 'windows\CodexRecoveryTray.cs')
        (Join-Path $repo 'windows\ClaudeConfig.cs')
        (Join-Path $repo 'windows\ClaudeTray.cs')
        (Join-Path $repo 'tools\antigravity\AntigravityTray.cs')
        (Join-Path $repo 'tools\antigravity\AutoUpdateTray.cs')
    )
    & $compiler @compilerArgs
    if ($LASTEXITCODE -ne 0) { throw 'Tray mock compilation failed.' }
    & $out $install
    if ($LASTEXITCODE -ne 0) { throw 'Tray mock failed.' }
} finally {
    $path = (Resolve-Path -LiteralPath $fixture).Path
    if ((Split-Path -Parent $path) -ne $temp -or (Split-Path -Leaf $path) -notmatch '^agentrelay-update-tray-[a-f0-9]{32}$') {
        throw 'Unexpected test path.'
    }
    Remove-Item -LiteralPath $path -Recurse -Force
}

