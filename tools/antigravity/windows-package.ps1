[CmdletBinding()]
param(
    [string]$Makensis,
    [string]$NodeRuntime,
    [string]$WslNodeRuntime,
    [string]$Output,
    [string]$GatewayPayload,
    [ValidatePattern('^\d+\.\d+\.\d+$')] [string]$Version = '0.6.40',
    [switch]$PrepareOnly
)

# Compatibility entry point. All providers are now compiled by the canonical
# Windows builder; source text is no longer patched during packaging.
$ErrorActionPreference = 'Stop'
$repo = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..\..')).Path
if ($PrepareOnly) {
    $staging = Join-Path ([IO.Path]::GetTempPath()) ('deskduo-bridge-build-' + [guid]::NewGuid().ToString('N'))
    [void][IO.Directory]::CreateDirectory($staging)
    foreach ($name in @('windows','tools','docs')) {
        Copy-Item -LiteralPath (Join-Path $repo $name) -Destination $staging -Recurse
    }
    # Preserve the old inspection layout for callers without changing sources.
    foreach ($name in @('AntigravityTray.cs','AutoUpdateTray.cs')) {
        Copy-Item -LiteralPath (Join-Path $PSScriptRoot $name) -Destination (Join-Path $staging 'windows')
    }
    [pscustomobject]@{
        source = $staging
        installer = Join-Path $staging 'windows\Build-Installer.ps1'
        script = Join-Path $staging 'windows\DeskDuo.nsi'
        version = $Version
    }
    return
}
if (-not $Makensis -or -not $NodeRuntime) { throw 'Specify -Makensis and -NodeRuntime to build the Windows installer.' }
$arguments = @{ Makensis = $Makensis; NodeRuntime = $NodeRuntime; Version = $Version }
if ($WslNodeRuntime) { $arguments.WslNodeRuntime = $WslNodeRuntime }
if ($Output) { $arguments.Output = $Output }
if ($GatewayPayload) { $arguments.GatewayPayload = $GatewayPayload }
& (Join-Path $repo 'windows\Build-Installer.ps1') @arguments
