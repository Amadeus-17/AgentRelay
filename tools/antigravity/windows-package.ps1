[CmdletBinding()]
param(
    [string]$Makensis,
    [string]$NodeRuntime,
    [string]$Output,
    [string]$GatewayPayload,
    [ValidatePattern('^\d+\.\d+\.\d+$')] [string]$Version = '0.6.11',
    [switch]$PrepareOnly
)

$ErrorActionPreference = 'Stop'
$repo = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..\..')).Path
$bundleFiles = @('bridge.mjs','catalog.mjs','native-metadata.mjs','conversation-service.mjs','desktop-controls.mjs','native-interactions.mjs',
    'native-models.mjs','MULTIGRAVITY-LICENSE.txt','windows-setup.ps1','README.md')
$utf8 = [Text.UTF8Encoding]::new($false)
$powershellEncoding = [Text.UTF8Encoding]::new($true)
$stagingParent = [IO.Path]::GetTempPath()
$staging = Join-Path $stagingParent ('deskduo-bridge-build-' + [guid]::NewGuid().ToString('N'))
if (-not $Output) { $Output = Join-Path $repo "dist\AgentRelay-Windows-$Version-x64.exe" }
$Output = [IO.Path]::GetFullPath($Output)

function Add-TextAfter([string]$Body, [string]$Anchor, [string]$Text) {
    $index = $Body.IndexOf($Anchor,[StringComparison]::Ordinal)
    if ($index -lt 0 -or $Body.LastIndexOf($Anchor,[StringComparison]::Ordinal) -ne $index) {
        throw 'The Windows installer source changed. Update the staged bridge integration point.'
    }
    return $Body.Insert($index+$Anchor.Length, [Environment]::NewLine + $Text)
}

$win = Join-Path $staging 'windows'
$gateway = Join-Path $staging 'gateway'
$support = Join-Path $staging 'tools\antigravity'
$brand = Join-Path $staging 'docs\brand'
foreach ($dir in @($win,$gateway,$support,$brand)) { [void][IO.Directory]::CreateDirectory($dir) }

try {
    foreach ($name in @('Build-Installer.ps1','DeskDuo.nsi','DeskDuoTray.cs','gateway-profile.nsh','brand-shortcuts.nsh','managed-gateway.mjs','AgentRelayUpdate.ps1',
        'CodexRecoveryTray.cs','CodexDesktop.ps1','CodexDesktopTasks.mjs')) {
        Copy-Item -LiteralPath (Join-Path $repo "windows\$name") -Destination $win
    }
    foreach ($name in $bundleFiles) { Copy-Item -LiteralPath (Join-Path $PSScriptRoot $name) -Destination $support }
    Copy-Item -LiteralPath (Join-Path $repo 'docs\brand\agentrelay.ico') -Destination $brand
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'AntigravityTray.cs') -Destination $win
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'AutoUpdateTray.cs') -Destination $win
    $trayPath = Join-Path $win 'DeskDuoTray.cs'
    $traySource = [IO.File]::ReadAllText($trayPath)
    $trayClass = 'internal sealed class TrayManager : ApplicationContext'
    if ([regex]::Matches($traySource,[regex]::Escape($trayClass)).Count -ne 1) {
        throw 'Cannot find the Windows tray integration point.'
    }
    $traySource = $traySource.Replace($trayClass,'internal sealed partial class TrayManager : ApplicationContext')
    $trayAnchor = '        menu.Items.AddRange(new ToolStripItem[] { status, tailscale, new ToolStripSeparator(), open, start, stop, new ToolStripSeparator(), exit });'
    $traySource = Add-TextAfter $traySource $trayAnchor '        AddAntigravityControl(menu);'
    $traySource = Add-TextAfter $traySource '        icon.DoubleClick += (sender, args) => { if (open.Enabled) OpenManager(); };' '        AddAutoUpdateControl(menu);'
    $traySource = Add-TextAfter $traySource '        AddAutoUpdateControl(menu);' '        AddCodexRecoveryControl(menu, loginStart);'
    $traySource = Add-TextAfter $traySource '                if (gateway.IsGateway && owned == null) status.Text += " · 使用已有网关";' '                UpdateCodexRecovery(gateway);'
    $traySource = Add-TextAfter $traySource '            timer.Dispose();' '            DisposeAutoUpdateControl();'
    [IO.File]::WriteAllText($trayPath,$traySource,$utf8)

    $buildPath = Join-Path $win 'Build-Installer.ps1'
    $source = [IO.File]::ReadAllText($buildPath)
    $source = Add-TextAfter $source '    (Join-Path $PSScriptRoot ''DeskDuoTray.cs'')' '    (Join-Path $PSScriptRoot ''AntigravityTray.cs'')'
    $source = Add-TextAfter $source '    (Join-Path $PSScriptRoot ''AntigravityTray.cs'')' '    (Join-Path $PSScriptRoot ''AutoUpdateTray.cs'')'
    $source = Add-TextAfter $source '    (Join-Path $PSScriptRoot ''AutoUpdateTray.cs'')' '    (Join-Path $PSScriptRoot ''CodexRecoveryTray.cs'')'
    $copyAnchor = 'Copy-Item -LiteralPath (Join-Path $PSScriptRoot ''managed-gateway.mjs'') -Destination $stage'
    $bridgePayload = @'
$bridgePayload = Join-Path $stage 'tools\antigravity'
[void][IO.Directory]::CreateDirectory($bridgePayload)
foreach ($entry in @('__DESKDUO_BRIDGE_PAYLOAD__')) {
    Copy-Item -LiteralPath (Join-Path $workspace ("tools\antigravity\" + $entry)) -Destination $bridgePayload
}
$updaterPayload = Join-Path $stage 'tools\windows'
[void][IO.Directory]::CreateDirectory($updaterPayload)
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'AgentRelayUpdate.ps1') -Destination $updaterPayload
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'CodexDesktop.ps1'),(Join-Path $PSScriptRoot 'CodexDesktopTasks.mjs') -Destination $updaterPayload
'@
    $payloadNames = $bundleFiles -join "','"
    $source = Add-TextAfter $source $copyAnchor ($bridgePayload.Replace('__DESKDUO_BRIDGE_PAYLOAD__',$payloadNames).TrimEnd())
    $oldVersion = [regex]::Matches($source,"(?m)^\s*\u0024version = '\d+\.\d+\.\d+'\s*$")
    if ($oldVersion.Count -ne 1) { throw 'Cannot identify the Windows installer version.' }
    $replace = '$version = ' + "'" + $Version + "'"
    $source = $source.Substring(0,$oldVersion[0].Index) + $replace + [Environment]::NewLine +
        $source.Substring($oldVersion[0].Index+$oldVersion[0].Length)
    [IO.File]::WriteAllText($buildPath,$source,$powershellEncoding)

    $nsiPath = Join-Path $win 'DeskDuo.nsi'
    $nsiSource = [IO.File]::ReadAllText($nsiPath)
    $revoke = @'
  IfFileExists "$INSTDIR\tools\antigravity\windows-setup.ps1" 0 antigravity_cleanup_done
  nsExec::Exec '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$INSTDIR\tools\antigravity\windows-setup.ps1" -Global -Action Disable'
  Pop $0
  StrCmp $0 "0" antigravity_cleanup_done
  MessageBox MB_OK|MB_ICONSTOP "Antigravity 连接尚未清理。请在 AgentRelay 托盘关闭连接并重试卸载。" /SD IDOK
  SetErrorLevel 2
  Abort
antigravity_cleanup_done:
'@
    $uninstall = 'Section "Uninstall"' + [Environment]::NewLine + '  SetShellVarContext current'
    $nsiSource = Add-TextAfter ($nsiSource -replace "\r?\n", [Environment]::NewLine) $uninstall ($revoke.TrimEnd())
    $commands = @($bundleFiles | ForEach-Object { '  Delete "$INSTDIR\tools\antigravity\' + $_ + '"' })
    $commands += '  Delete "$INSTDIR\tools\windows\AgentRelayUpdate.ps1"', '  Delete "$INSTDIR\tools\windows\CodexDesktop.ps1"',
        '  Delete "$INSTDIR\tools\windows\CodexDesktopTasks.mjs"', '  RMDir "$INSTDIR\tools\windows"',
        '  RMDir "$INSTDIR\tools\antigravity"', '  RMDir "$INSTDIR\tools"'
    $nsiSource = Add-TextAfter $nsiSource '  Delete "$INSTDIR\gateway-data.ini"' ($commands -join [Environment]::NewLine)
    [IO.File]::WriteAllText($nsiPath,$nsiSource,$utf8)

    if ($PrepareOnly) {
        [pscustomobject]@{ source = $staging; installer = $buildPath; script = $nsiPath; version = $Version }
        return
    }
    if (-not $Makensis -or -not $NodeRuntime) { throw 'Specify -Makensis and -NodeRuntime to build the Windows installer.' }

    $inputGateway = Join-Path $repo 'gateway'
    # Mirror only inputs that the existing build snapshots. Never copy gateway data.
    if (-not $GatewayPayload) {
        foreach ($name in @('src','scripts','public','package.json','package-lock.json','index.html','update.html',
            'tsconfig.json','tsconfig.server.json','tsconfig.client.json','vite.config.ts','LICENSE','THIRD_PARTY_NOTICES.md')) {
            Copy-Item -LiteralPath (Join-Path $inputGateway $name) -Destination $gateway -Recurse
        }
    }
    try {
        & $buildPath -Makensis $Makensis -NodeRuntime $NodeRuntime -Output $Output -GatewayPayload $GatewayPayload
        if (-not (Test-Path -LiteralPath $Output -PathType Leaf)) { throw 'The Windows installer was not generated.' }
    } finally {
        # The original installer uses process-local environment for NSIS only.
        Remove-Item Env:DESKDUO_WINDOWS_OUT, Env:DESKDUO_WINDOWS_STAGE -ErrorAction SilentlyContinue
    }
} finally {
    if (-not $PrepareOnly) {
        $target = (Resolve-Path -LiteralPath $staging).Path
        $safeParent = (Resolve-Path -LiteralPath $stagingParent).Path.TrimEnd([char]'\')
        if ((Split-Path -Parent $target) -ne $safeParent -or (Split-Path -Leaf $target) -notmatch '^deskduo-bridge-build-[0-9a-f]{32}$') {
            throw 'Refusing to remove an unexpected installer staging directory.'
        }
        Remove-Item -LiteralPath $target -Recurse -Force
    }
}

