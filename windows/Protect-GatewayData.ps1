[CmdletBinding()]
param([Parameter(Mandatory=$true)][string]$DataDirectory)

$ErrorActionPreference = 'Stop'

function Protect-AgentRelayData([string]$Directory) {
    if ($env:OS -ne 'Windows_NT') { throw 'Windows ACL protection requires Windows.' }
    if (-not ('AgentRelay.DataPackageIdentity' -as [type])) {
        Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
namespace AgentRelay {
    public static class DataPackageIdentity {
        [DllImport("kernel32.dll", CharSet=CharSet.Unicode)]
        private static extern int GetCurrentPackageFullName(ref uint length, IntPtr name);
        public static bool IsUnpackaged() {
            uint length = 0;
            return GetCurrentPackageFullName(ref length, IntPtr.Zero) == 15700;
        }
    }
}
'@
    }
    if (-not [AgentRelay.DataPackageIdentity]::IsUnpackaged()) {
        throw 'Run AgentRelay outside the MSIX application context; virtualized credential directories are not accepted.'
    }
    if ($Directory -notmatch '^[A-Za-z]:[\\/]') { throw 'The gateway profile must use a local Windows drive.' }
    $full = [IO.Path]::GetFullPath($Directory).TrimEnd([char]'\')
    $forbidden = @([IO.Path]::GetPathRoot($full).TrimEnd([char]'\'))
    foreach ($folder in @('UserProfile','LocalApplicationData','ApplicationData','MyDocuments','Windows','System','ProgramFiles')) {
        $value = [Environment]::GetFolderPath($folder)
        if ($value) { $forbidden += $value.TrimEnd([char]'\') }
    }
    if ($full -in $forbidden) { throw 'A dedicated gateway data directory is required; parent/user/system folders are forbidden.' }
    $cursor = $full
    while ($cursor) {
        if (Test-Path -LiteralPath $cursor) {
            $entry = Get-Item -LiteralPath $cursor -Force
            if ($entry.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'The gateway profile crosses a reparse point.' }
        }
        $cursor = [IO.Path]::GetDirectoryName($cursor)
    }

    $default = Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'DeskDuo\GatewayData'
    $marker = Join-Path $full 'agentrelay-private-data.json'
    if ((Test-Path -LiteralPath $full -PathType Container) -and $full -ine $default -and
        -not (Test-Path -LiteralPath $marker -PathType Leaf) -and
        -not ((Test-Path -LiteralPath (Join-Path $full 'auth.json') -PathType Leaf) -and
              (Test-Path -LiteralPath (Join-Path $full 'session-secret') -PathType Leaf)) -and
        @(Get-ChildItem -LiteralPath $full -Force | Select-Object -First 1).Count) {
        throw 'This nonempty directory is not an existing AgentRelay profile. Its permissions were not changed.'
    }
    [void][IO.Directory]::CreateDirectory($full)
    $user = [Security.Principal.WindowsIdentity]::GetCurrent().User
    $system = [Security.Principal.SecurityIdentifier]::new('S-1-5-18')
    $allowed = @($user.Value,$system.Value)
    $credentialNames = @('auth.json','session-secret','phone-lan-identity.json','agentrelay-private-data.json')
    foreach ($name in $credentialNames) {
        $file = Join-Path $full $name
        if (-not (Test-Path -LiteralPath $file)) { continue }
        $entry = Get-Item -LiteralPath $file -Force
        if ($entry.PSIsContainer -or ($entry.Attributes -band [IO.FileAttributes]::ReparsePoint) -or $entry.LinkType -eq 'HardLink') {
            throw 'A credential file is redirected or hard-linked; profile permissions were not changed.'
        }
    }
    $existing = Get-Acl -LiteralPath $full
    $existingRules = @($existing.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier]))
    $alreadyPrivate = $existing.AreAccessRulesProtected -and $existingRules.Count -eq 2 -and
        @($existingRules | ForEach-Object { $_.IdentityReference.Value } | Sort-Object -Unique).Count -eq 2 -and
        @($existingRules | Where-Object { $_.IdentityReference.Value -notin $allowed -or $_.AccessControlType -ne 'Allow' -or
            ($_.FileSystemRights -band [Security.AccessControl.FileSystemRights]::FullControl) -ne [Security.AccessControl.FileSystemRights]::FullControl -or
            [int]$_.InheritanceFlags -ne 3 -or $_.PropagationFlags -ne 'None' }).Count -eq 0
    if ($alreadyPrivate) {
        foreach ($name in $credentialNames) {
            $file = Join-Path $full $name
            if (-not (Test-Path -LiteralPath $file)) { continue }
            $rules = @((Get-Acl -LiteralPath $file).GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier]))
            if ($rules.Count -ne 2 -or @($rules | ForEach-Object { $_.IdentityReference.Value } | Sort-Object -Unique).Count -ne 2 -or @($rules | Where-Object { $_.IdentityReference.Value -notin $allowed -or $_.AccessControlType -ne 'Allow' -or ($_.FileSystemRights -band [Security.AccessControl.FileSystemRights]::FullControl) -ne [Security.AccessControl.FileSystemRights]::FullControl }).Count) {
                $alreadyPrivate = $false; break
            }
        }
        if ($alreadyPrivate) {
            if (-not (Test-Path -LiteralPath $marker)) { [IO.File]::WriteAllText($marker, '{"application":"AgentRelay","aclVersion":1}', [Text.UTF8Encoding]::new($false)) }
            return [ordered]@{ status='protected'; changed=$false }
        }
    }
    # Before the first inheritance change, perform a bounded read-only inventory
    # so Windows ACL propagation cannot escape through a child reparse/hard link.
    $pending = [Collections.Generic.Queue[string]]::new()
    $pending.Enqueue($full)
    $inspected = 0
    while ($pending.Count) {
        foreach ($entry in Get-ChildItem -LiteralPath $pending.Dequeue() -Force) {
            if (++$inspected -gt 50000) { throw 'Profile ACL migration is too large for automatic startup; no permissions were changed.' }
            if (($entry.Attributes -band [IO.FileAttributes]::ReparsePoint) -or $entry.LinkType -eq 'HardLink') {
                throw 'The profile contains redirected files. No permissions were changed.'
            }
            if ($entry.PSIsContainer) { $pending.Enqueue($entry.FullName) }
        }
    }
    $inherit = [Security.AccessControl.InheritanceFlags]::ContainerInherit -bor [Security.AccessControl.InheritanceFlags]::ObjectInherit
    $directoryAcl = [Security.AccessControl.DirectorySecurity]::new()
    $directoryAcl.SetOwner($user)
    $directoryAcl.SetAccessRuleProtection($true, $false)
    foreach ($identity in @($user,$system)) {
        $directoryAcl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($identity,
            [Security.AccessControl.FileSystemRights]::FullControl, $inherit,
            [Security.AccessControl.PropagationFlags]::None, [Security.AccessControl.AccessControlType]::Allow))
    }
    # Only this verified dedicated profile is changed. No /T operation or
    # traversal of arbitrary user projects / parents is performed.
    Set-Acl -LiteralPath $full -AclObject $directoryAcl

    foreach ($name in $credentialNames) {
        $file = Join-Path $full $name
        if (-not (Test-Path -LiteralPath $file)) { continue }
        $entry = Get-Item -LiteralPath $file -Force
        if ($entry.PSIsContainer -or ($entry.Attributes -band [IO.FileAttributes]::ReparsePoint) -or $entry.LinkType -eq 'HardLink') {
            throw 'A credential file is redirected or hard-linked; permissions were not applied to that file.'
        }
        $fileAcl = [Security.AccessControl.FileSecurity]::new()
        $fileAcl.SetOwner($user)
        $fileAcl.SetAccessRuleProtection($true, $false)
        foreach ($identity in @($user,$system)) {
            $fileAcl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($identity,
                [Security.AccessControl.FileSystemRights]::FullControl, [Security.AccessControl.AccessControlType]::Allow))
        }
        Set-Acl -LiteralPath $file -AclObject $fileAcl
    }
    if (-not (Test-Path -LiteralPath $marker)) {
        [IO.File]::WriteAllText($marker, '{"application":"AgentRelay","aclVersion":1}', [Text.UTF8Encoding]::new($false))
    }
    $actual = Get-Acl -LiteralPath $full
    $allowed = @($user.Value,$system.Value)
    $grants = @($actual.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier]))
    if (-not $actual.AreAccessRulesProtected -or $grants.Count -ne 2 -or
        @($grants | Where-Object { $_.IdentityReference.Value -notin $allowed -or $_.AccessControlType -ne 'Allow' }).Count) {
        throw 'Could not verify the private gateway profile ACL.'
    }
    foreach ($name in $credentialNames) {
        $file = Join-Path $full $name
        if (-not (Test-Path -LiteralPath $file)) { continue }
        $rules = @((Get-Acl -LiteralPath $file).GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier]))
        if ($rules.Count -ne 2 -or @($rules | ForEach-Object { $_.IdentityReference.Value } | Sort-Object -Unique).Count -ne 2 -or
            @($rules | Where-Object { $_.IdentityReference.Value -notin $allowed -or $_.AccessControlType -ne 'Allow' }).Count) {
            throw 'Could not verify a protected credential ACL.'
        }
    }
    return [ordered]@{ status='protected'; credentialFiles=@('auth.json','session-secret','phone-lan-identity.json') }
}

if ($MyInvocation.InvocationName -ne '.') {
    try { Protect-AgentRelayData $DataDirectory | ConvertTo-Json -Compress }
    catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }
}
