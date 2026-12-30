[CmdletBinding()]
param(
    [ValidateSet('Check','Apply')] [string]$Action = 'Check',
    [string]$InstallRoot,
    # Folder watched for new AgentRelay-Windows-<version>-x64.exe installers and their .sha256 files.
    [string]$DistDirectory,
    [string]$ExpectedDataDir,
    [int]$TrayPid,
    [int]$GatewayPid
)

$ErrorActionPreference = 'Stop'
if (-not $DistDirectory) {
    $DistDirectory = Join-Path $env:LOCALAPPDATA 'AgentRelay\Updates'
}
$script:RelayRegKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\DeskDuo'
$script:Utf8NoBom = [Text.UTF8Encoding]::new($false)
# Allow the tray's 60 s data ACL check, process startup, and phone interface
# discovery. The same bounded budget applies when restoring the prior version.
$script:RelayStartupTimeoutSeconds = 120
$script:RelayVersionPattern = '(?:0|[1-9][0-9]{0,8})\.(?:0|[1-9][0-9]{0,8})\.(?:0|[1-9][0-9]{0,8})'

function Get-RelayPath ([string]$LiteralPath) {
    if ($LiteralPath -notmatch '^[A-Za-z]:[\\/]') { throw 'A local absolute Windows path is required.' }
    $full = [IO.Path]::GetFullPath($LiteralPath).TrimEnd([char]'\')
    if ($full.Length -lt 4) { throw 'A Windows drive root cannot be used for an update.' }
    $cursor = $full
    while ($cursor) {
        if (Test-Path -LiteralPath $cursor) {
            $entry = Get-Item -LiteralPath $cursor -Force
            if ($entry.Attributes -band [IO.FileAttributes]::ReparsePoint) {
                throw 'An update path contains a symbolic link or junction.'
            }
        }
        $cursor = [IO.Path]::GetDirectoryName($cursor)
    }
    return $full
}

function Test-RelayPrivatePath([string]$Path) {
    $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
    $acl = Get-Acl -LiteralPath (Get-RelayPath $Path)
    $trusted = @($sid.Value, 'S-1-5-18', 'S-1-5-32-544')
    if ($acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -notin $trusted) { return $false }
    $write = [Security.AccessControl.FileSystemRights]::Write -bor [Security.AccessControl.FileSystemRights]::Delete -bor
        [Security.AccessControl.FileSystemRights]::DeleteSubdirectoriesAndFiles -bor [Security.AccessControl.FileSystemRights]::ChangePermissions -bor
        [Security.AccessControl.FileSystemRights]::TakeOwnership
    foreach ($rule in $acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])) {
        if ($rule.AccessControlType -eq 'Allow' -and ($rule.FileSystemRights -band $write) -and $rule.IdentityReference.Value -notin $trusted) { return $false }
    }
    return $true
}

function Set-RelayPrivatePath([string]$Path, [switch]$Directory) {
    $Path = Get-RelayPath $Path
    $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
    if ($Directory) {
        [void][IO.Directory]::CreateDirectory($Path)
        $acl = [Security.AccessControl.DirectorySecurity]::new()
        $inherit = [Security.AccessControl.InheritanceFlags]::ContainerInherit -bor [Security.AccessControl.InheritanceFlags]::ObjectInherit
    } else {
        $acl = [Security.AccessControl.FileSecurity]::new()
        $inherit = [Security.AccessControl.InheritanceFlags]::None
    }
    $acl.SetAccessRuleProtection($true,$false)
    $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid,'FullControl',$inherit,'None','Allow'))
    $item = Get-Item -LiteralPath $Path -Force
    if ($PSVersionTable.PSEdition -eq 'Desktop') { $item.SetAccessControl($acl) }
    else { [IO.FileSystemAclExtensions]::SetAccessControl($item, $acl) }
    if (-not (Test-RelayPrivatePath $Path)) { throw 'The AgentRelay update inbox is not private to this user.' }
}

function Publish-RelayUpdate([string]$Installer, [string]$Manifest) {
    $directory = Get-RelayPath (Join-Path $env:LOCALAPPDATA 'AgentRelay\Updates')
    Set-RelayPrivatePath $directory -Directory
    $files = @($Installer,$Manifest)
    foreach($file in $files) {
        $source = Get-RelayPath $file
        $target = Join-Path $directory ([IO.Path]::GetFileName($source))
        if ($source -ieq $target) { Set-RelayPrivatePath $target; continue }
        $temporary = Join-Path $directory ('.release-' + [guid]::NewGuid().ToString('N'))
        try {
            [IO.File]::Copy($source,$temporary)
            Set-RelayPrivatePath $temporary
            if (Test-Path -LiteralPath $target) {
                $backup = $temporary + '.bak'
                try { [IO.File]::Replace($temporary,(Get-RelayPath $target),$backup); Set-RelayPrivatePath $target }
                finally { [IO.File]::Delete($backup) }
            } else { [IO.File]::Move($temporary,$target) }
        } finally { [IO.File]::Delete($temporary) }
    }
}

function Get-RelayVersion ([string]$Executable, [switch]$AllowLegacy) {
    $file = Get-Item -LiteralPath (Get-RelayPath $Executable)
    $legacyName = [string][char]0x53cc + [char]0x7a97 + ' DeskDuo'
    if ($file.PSIsContainer -or $file.VersionInfo.ProductVersion -notmatch ('^' + $script:RelayVersionPattern + '(?:\.0)?$') -or
        ($file.VersionInfo.ProductName -ne 'AgentRelay' -and
            (!$AllowLegacy -or $file.VersionInfo.ProductName -ne $legacyName))) {
        throw 'The executable does not contain the expected AgentRelay version.'
    }
    $value = [version]$file.VersionInfo.ProductVersion
    if ($file.VersionInfo.ProductName -eq $legacyName -and $value -ge [version]'0.6.3') {
        throw 'The executable does not contain the expected AgentRelay version.'
    }
    return [version]::new($value.Major, $value.Minor, $value.Build)
}

function Get-RelayProfile ([string]$Root, [string]$ExpectedPath) {
    $profileFile = Join-Path $Root 'gateway-data.ini'
    if (-not (Test-Path -LiteralPath $profileFile -PathType Leaf)) { throw 'The installed gateway data profile is missing.' }
    $profileFile = Get-RelayPath $profileFile
    $entries = @(Get-Content -LiteralPath $profileFile | Where-Object { $_ -match '^DataDir=' })
    if ($entries.Count -ne 1) { throw 'The installed gateway data profile is ambiguous.' }
    $dataDirectory = Get-RelayPath $entries[0].Substring(8)
    if ($ExpectedPath -and $dataDirectory -ine (Get-RelayPath $ExpectedPath)) {
        throw 'The gateway data directory differs from the explicitly approved path.'
    }
    if ($dataDirectory -ieq $Root -or $dataDirectory.StartsWith($Root + '\', [StringComparison]::OrdinalIgnoreCase)) {
        throw 'The gateway data directory must be separate from the installation to allow safe recovery.'
    }
    if (Get-Content -LiteralPath $profileFile | Where-Object { $_ -eq 'Existing=1' }) {
        foreach ($name in @('auth.json','session-secret')) {
            if (-not (Test-Path -LiteralPath (Join-Path $dataDirectory $name) -PathType Leaf)) {
                throw ('The existing gateway data file is missing: ' + $name)
            }
        }
    }
    return $dataDirectory
}

function Read-RelayManifest ([string]$Installer) {
    $file = Get-Item -LiteralPath (Get-RelayPath ($Installer + '.sha256'))
    if ($file.PSIsContainer -or $file.Length -gt 512) { throw 'Invalid build checksum manifest.' }
    $line = [IO.File]::ReadAllText($file.FullName)
    $match = [regex]::Match($line,'\A([0-9A-Fa-f]{64})  ([A-Za-z0-9.\-]+)(?:\r?\n)?\z')
    if (-not $match.Success -or $match.Groups[2].Value -cne [IO.Path]::GetFileName($Installer)) {
        throw 'The build checksum does not identify this installer.'
    }
    return $match.Groups[1].Value.ToLowerInvariant()
}

function Find-RelayUpdate ([string]$Directory, [version]$Current, $Previous) {
    $directoryPath = Get-RelayPath $Directory
    if (-not (Test-Path -LiteralPath $directoryPath -PathType Container)) { return }
    $candidates = foreach ($file in Get-ChildItem -LiteralPath $directoryPath -File -Filter 'AgentRelay-Windows-*-x64.exe') {
        $match = [regex]::Match($file.Name,'^AgentRelay-Windows-(' + $script:RelayVersionPattern + ')-x64\.exe$')
        if ($match.Success -and [version]$match.Groups[1].Value -gt $Current) {
            [pscustomobject]@{ Version = [version]$match.Groups[1].Value; Path = $file.FullName }
        }
    }
    foreach ($candidate in $candidates | Sort-Object Version -Descending) {
        try {
            if (-not (Test-RelayPrivatePath $candidate.Path) -or -not (Test-RelayPrivatePath ($candidate.Path + '.sha256'))) { continue }
            $hash = Read-RelayManifest $candidate.Path
            if ($Previous -and $Previous.status -in @('rolled_back','recovery_required') -and
                $Previous.attemptedVersion -eq [string]$candidate.Version -and $Previous.attemptedSha256 -eq $hash) { continue }
            if ((Get-FileHash -LiteralPath (Get-RelayPath $candidate.Path) -Algorithm SHA256).Hash -ine $hash -or
                (Get-RelayVersion $candidate.Path) -ne $candidate.Version) { continue }
            return [pscustomobject]@{ Version = $candidate.Version; Path = $candidate.Path; SHA256 = $hash }
        } catch { }
    }
}

function Write-RelayJson ([string]$Target, $Value) {
    $uniquePath = $Target + '.' + [guid]::NewGuid().ToString('N')
    $temp = $uniquePath + '.tmp'
    $backup = $uniquePath + '.bak'
    try {
        [IO.File]::WriteAllText($temp, ($Value | ConvertTo-Json -Depth 8 -Compress), $script:Utf8NoBom)
        if ([IO.File]::Exists($Target)) { [IO.File]::Replace($temp,$Target,$backup) }
        else { [IO.File]::Move($temp,$Target) }
    } finally {
        [IO.File]::Delete($temp)
        [IO.File]::Delete($backup)
    }
}

function Read-RelayStatus ([string]$File) {
    if ([IO.File]::Exists($File)) {
        try {
            if ((Get-Item -LiteralPath (Get-RelayPath $File)).Length -gt 16384) { return }
            return (Get-Content -LiteralPath $File -Raw | ConvertFrom-Json)
        } catch { }
    }
}

function Get-RelayListeners {
    return @(Get-NetTCPConnection -State Listen -LocalPort 4545,4546,4547 -ErrorAction SilentlyContinue)
}

function Read-RelayProcess ([int]$Id) {
    if ($Id -le 0) { return }
    return Get-CimInstance Win32_Process -Filter ('ProcessId = ' + $Id) -ErrorAction Stop
}

function Test-RelayManagedChild ([string]$Root, [int]$ManagerId, $Child) {
    $node = Join-Path $Root 'runtime\node.exe'
    $entry = Join-Path $Root 'managed-gateway.mjs'
    $childArgs = '^\s*"?'+[regex]::Escape($node)+'"?\s+"?'+[regex]::Escape($entry)+'"?\s*$'
    return $Child -and $Child.ParentProcessId -eq $ManagerId -and
        $Child.ExecutablePath -ieq $node -and $Child.CommandLine -match $childArgs
}

function Get-OwnedRelayProcesses ([string]$Root, [int]$ManagerId, [int]$ChildId) {
    $manager = Read-RelayProcess $ManagerId
    $child = Read-RelayProcess $ChildId
    if (-not $manager -or -not $child -or
        $manager.ExecutablePath -ine (Join-Path $Root 'DeskDuo.exe') -or
        -not (Test-RelayManagedChild $Root $ManagerId $child)) {
        throw 'The paired tray and gateway processes do not belong to this AgentRelay installation.'
    }
    $listeners = @(Get-RelayListeners)
    $loopback = @($listeners | Where-Object { $_.LocalPort -eq 4545 -and $_.LocalAddress -eq '127.0.0.1' })
    if (-not $loopback.Count -or @($listeners | Where-Object { $_.OwningProcess -ne $ChildId }).Count -gt 0) {
        throw 'The active gateway listeners do not belong to this AgentRelay tray.'
    }
    return [pscustomobject]@{ Manager = $manager; Child = $child; PhoneListeners = @(
        # Remember each enabled endpoint. A healthy loopback API or a Tailscale
        # listener alone says nothing about the LAN HTTPS entry point.
        $listeners | Where-Object { $_.LocalPort -in @(4546,4547) } | Select-Object LocalAddress, LocalPort
    ) }
}

function Stop-VerifiedRelayProcess ($Identity) {
    $p = Get-Process -Id $Identity.ProcessId -ErrorAction SilentlyContinue
    if (-not $p) { return }
    try {
        $null = $p.Handle
        $still = Read-RelayProcess $Identity.ProcessId
        if (-not $still -or $p.HasExited) { return }
        if ($still.CreationDate -ne $Identity.CreationDate -or $still.ExecutablePath -ine $Identity.ExecutablePath) {
            throw 'A process identity changed; the updater did not stop it.'
        }
        Stop-Process -InputObject $p -ErrorAction Stop
        if (-not $p.WaitForExit(5000)) { throw 'AgentRelay did not release its process handle in time.' }
    } finally { $p.Dispose() }
}

function Request-RelayGracefulStop ($Identity, [string]$Data, [guid]$Id) {
    $process = Get-Process -Id $Identity.ProcessId -ErrorAction Stop
    $marker = Get-RelayPath (Join-Path $Data ('.agentrelay-stop-' + $Identity.ProcessId + '.json'))
    try {
        $null = $process.Handle
        if ($process.HasExited -or $process.Path -ine $Identity.ExecutablePath -or
            [Math]::Abs(($process.StartTime - [datetime]$Identity.CreationDate).TotalSeconds) -gt 2) {
            throw 'The AgentRelay gateway identity changed before graceful shutdown.'
        }
        Write-RelayJson $marker @{ id=$Id.ToString(); pid=$Identity.ProcessId; at=[DateTime]::UtcNow.ToString('o') }
        if (-not $process.WaitForExit(18000)) { throw 'The gateway did not finish graceful shutdown; update deferred.' }
    } finally { [IO.File]::Delete($marker); $process.Dispose() }
}

function Get-RelayHealth {
    try {
        $request = [System.Net.HttpWebRequest]::Create('http://127.0.0.1:4545/health')
        $request.Proxy = $null
        $request.Timeout = 1500
        $request.ReadWriteTimeout = 1500
        $request.AllowAutoRedirect = $false
        $response = $request.GetResponse()
        try {
            $reader = [IO.StreamReader]::new($response.GetResponseStream())
            try { return $reader.ReadToEnd() | ConvertFrom-Json }
            finally { $reader.Dispose() }
        } finally { $response.Dispose() }
    } catch { }
}

function Start-RelayTray ([string]$Root) {
    # The interactive WinForms tray has no console and opens no window at launch.
    # SW_HIDE would hide the first dialog the user explicitly opens after updating.
    return Start-Process -FilePath (Join-Path $Root 'DeskDuo.exe') -WorkingDirectory $Root -WindowStyle Normal -PassThru
}

function Wait-RelayReady ([string]$Root, $Tray, [bool]$RequireCodex, [object[]]$PhoneListeners) {
    $startup = [Diagnostics.Stopwatch]::StartNew()
    do {
        if ($Tray.HasExited) { throw 'The installed AgentRelay tray exited during startup.' }
        $ports = @(Get-RelayListeners)
        $main = $ports | Where-Object { $_.LocalPort -eq 4545 -and $_.LocalAddress -eq '127.0.0.1' } | Select-Object -First 1
        if ($main) {
            $listener = Read-RelayProcess $main.OwningProcess
            if ($listener -and $listener.ParentProcessId -eq $Tray.Id -and
                $listener.ExecutablePath -ieq (Join-Path $Root 'runtime\node.exe')) {
                $healthy = Get-RelayHealth
                $ready = $healthy -and $healthy.ok -eq $true -and
                    (-not $RequireCodex -or ($healthy.codex -eq 'ready' -and $healthy.transport -eq 'desktop'))
                $missing = @($PhoneListeners | Where-Object {
                    $wanted = $_
                    -not ($ports | Where-Object {
                        $_.LocalPort -eq $wanted.LocalPort -and $_.LocalAddress -eq $wanted.LocalAddress -and
                        $_.OwningProcess -eq $main.OwningProcess
                    })
                })
                if ($ready -and -not $missing.Count) { return }
            }
        }
        Start-Sleep -Milliseconds 400
    } while ($startup.Elapsed.TotalSeconds -lt $script:RelayStartupTimeoutSeconds)
    throw 'AgentRelay did not restore the expected gateway listeners in time.'
}

function Remove-RelayTemporary ([string]$Temporary, [string]$Parent, [string]$LeafPattern) {
    if (-not (Test-Path -LiteralPath $Temporary)) { return }
    $trusted = Get-RelayPath $Temporary
    if ((Split-Path -Parent $trusted) -ine (Get-RelayPath $Parent) -or
        (Split-Path -Leaf $trusted) -notmatch $LeafPattern) { throw 'Unexpected temporary update directory.' }
    Remove-Item -LiteralPath $trusted -Recurse -Force
}

function Restore-RelayInstall ([string]$Root, [string]$Backup, [string]$Interrupted) {
    $parent = Split-Path -Parent (Get-RelayPath $Root)
    foreach ($target in @($Backup,$Interrupted)) {
        $trusted = Get-RelayPath $target
        if ((Split-Path -Parent $trusted) -ine $parent -or
            (Split-Path -Leaf $trusted) -notmatch '^\.agentrelay-(?:backup|interrupted)-[0-9a-f]{32}$') {
            throw 'An invalid rollback path was rejected.'
        }
    }
    if (Test-Path -LiteralPath $Root) { Move-Item -LiteralPath $Root -Destination $Interrupted }
    try { Move-Item -LiteralPath $Backup -Destination $Root }
    catch {
        if (-not (Test-Path -LiteralPath $Root) -and (Test-Path -LiteralPath $Interrupted)) {
            Move-Item -LiteralPath $Interrupted -Destination $Root
        }
        throw
    }
}

function Invoke-RelayUpdate {
    $privateDirectory = Get-RelayPath (Join-Path $env:LOCALAPPDATA 'AgentRelay\Updates')
    if ((Get-RelayPath $DistDirectory) -ine $privateDirectory) { throw 'Only the private AgentRelay Updates directory is trusted.' }
    $registered = Get-ItemProperty -LiteralPath $script:RelayRegKey
    $root = Get-RelayPath $InstallRoot
    if ($root -ine (Get-RelayPath $registered.InstallLocation)) { throw 'The installation is not the registered AgentRelay instance.' }
    $previousVersion = Get-RelayVersion (Join-Path $root 'DeskDuo.exe') -AllowLegacy
    if (-not (Test-Path -LiteralPath $privateDirectory -PathType Container)) {
        return [ordered]@{ status='current'; version=[string]$previousVersion }
    }
    if (-not (Test-RelayPrivatePath $privateDirectory)) { throw 'The AgentRelay update inbox is not private to this user.' }
    $stateRoot = Get-RelayPath (Join-Path $env:LOCALAPPDATA 'DeskDuo\Updates')
    $statusFile = Join-Path $stateRoot 'status.json'
    $prior = Read-RelayStatus $statusFile
    $candidate = Find-RelayUpdate $DistDirectory $previousVersion $prior
    if (-not $candidate) { return [ordered]@{ status='current'; version=[string]$previousVersion } }
    if ($Action -eq 'Check') { return [ordered]@{ status='available'; version=[string]$candidate.Version } }

    [void][IO.Directory]::CreateDirectory($stateRoot)
    $lock = [IO.File]::Open((Get-RelayPath (Join-Path $stateRoot 'update.lock')),
        [IO.FileMode]::OpenOrCreate,[IO.FileAccess]::ReadWrite,[IO.FileShare]::None)
    $uuid = [guid]::NewGuid()
    $suffix = $uuid.ToString('N')
    $temp = Join-Path $stateRoot ('work-' + $suffix)
    $parent = Split-Path -Parent $root
    $backup = Join-Path $parent ('.agentrelay-backup-' + $suffix)
    $interrupted = Join-Path $parent ('.agentrelay-interrupted-' + $suffix)
    $activated = $null
    $notice = $null
    $stopStarted = $false
    $installStarted = $false
    try {
        $prior = Read-RelayStatus $statusFile
        $currentNow = Get-RelayVersion (Join-Path $root 'DeskDuo.exe') -AllowLegacy
        $candidate = Find-RelayUpdate $DistDirectory $currentNow $prior
        if (-not $candidate) { return [ordered]@{ status='current'; version=[string]$currentNow } }
        $result = [ordered]@{
            status='error'; version=[string]$currentNow; attemptedVersion=[string]$candidate.Version
            attemptedSha256=$candidate.SHA256; updatedAt=[DateTime]::UtcNow.ToString('o')
            lastUpdatedAt=$prior.lastUpdatedAt; lastUpdatedVersion=$prior.lastUpdatedVersion
        }
        try {
            $dataDirectory = Get-RelayProfile $root $ExpectedDataDir
            $owner = Get-OwnedRelayProcesses $root $TrayPid $GatewayPid
            $health = Get-RelayHealth
            if (-not $health -or $health.ok -ne $true) { throw 'The existing gateway is not healthy; update deferred.' }
            $requireCodex = $health.codex -eq 'ready' -and $health.transport -eq 'desktop'

            [void][IO.Directory]::CreateDirectory($temp)
            $staged = Join-Path $temp ([IO.Path]::GetFileName($candidate.Path))
            Copy-Item -LiteralPath $candidate.Path -Destination $staged
            $verified = [IO.File]::Open($staged,[IO.FileMode]::Open,[IO.FileAccess]::Read,[IO.FileShare]::Read)
            try {
                $algorithm = [System.Security.Cryptography.SHA256]::Create()
                try { $sha = [BitConverter]::ToString($algorithm.ComputeHash($verified)).Replace('-','').ToLowerInvariant() }
                finally { $algorithm.Dispose() }
                if ($sha -cne $candidate.SHA256 -or (Get-RelayVersion $staged) -ne $candidate.Version) {
                    throw 'The staged installer no longer matches the published checksum and version.'
                }
                # Keep recovery on the installation volume and exclude reparse points and user data.
                [void][IO.Directory]::CreateDirectory($backup)
                & (Join-Path $env:WINDIR 'System32\robocopy.exe') $root $backup /E /XJ /COPY:DAT /R:0 /W:0 /NFL /NDL /NJH /NJS /NP | Out-Null
                if ($LASTEXITCODE -ge 8 -or (Get-RelayVersion (Join-Path $backup 'DeskDuo.exe') -AllowLegacy) -ne $currentNow -or
                    -not (Test-Path -LiteralPath (Join-Path $backup 'managed-gateway.mjs') -PathType Leaf) -or
                    (Get-RelayProfile $backup $dataDirectory) -ine $dataDirectory) {
                    throw 'Could not prepare a verified recovery copy of the existing installation.'
                }
                $notice = Get-RelayPath (Join-Path $dataDirectory 'gateway-restart-notice.json')
                Write-RelayJson $notice @{ id=$uuid.ToString(); at=[DateTime]::UtcNow.ToString('o'); version=[string]$candidate.Version }
                Start-Sleep -Seconds 3
                $confirmed = Get-OwnedRelayProcesses $root $TrayPid $GatewayPid
                if ($confirmed.Manager.CreationDate -ne $owner.Manager.CreationDate -or
                    $confirmed.Child.CreationDate -ne $owner.Child.CreationDate) { throw 'The gateway restarted before the updater could switch it.' }
                # A user may have changed the active routes during the backup.
                # Verify the last confirmed set for both upgrade and rollback.
                $owner = $confirmed
                if ($currentNow -ge [version]'0.6.41') {
                    $stopStarted = $true
                    Request-RelayGracefulStop $owner.Child $dataDirectory $uuid
                    Stop-VerifiedRelayProcess $owner.Manager
                } else {
                    $stopStarted = $true
                    Stop-VerifiedRelayProcess $owner.Manager
                    Stop-VerifiedRelayProcess $owner.Child
                }
                if (@(Get-RelayListeners).Count) { throw 'A gateway listener is still in use; the installer was not started.' }

                $installStarted = $true
                $install = Start-Process -FilePath $staged -ArgumentList @('/S',('/D=' + $root)) -WorkingDirectory $temp -WindowStyle Hidden -PassThru
                try {
                    if (-not $install.WaitForExit(90000)) {
                        $install.Kill()
                        if (-not $install.WaitForExit(5000)) { throw 'The installer timed out and did not exit for recovery.' }
                        throw 'The AgentRelay installer timed out.'
                    }
                    if ($install.ExitCode -ne 0) { throw ('The AgentRelay installer returned ' + $install.ExitCode + '.') }
                } finally { $install.Dispose() }
            } finally { $verified.Dispose() }

            if ((Get-RelayVersion (Join-Path $root 'DeskDuo.exe')) -ne $candidate.Version -or
                (Get-RelayProfile $root $dataDirectory) -ine $dataDirectory) { throw 'Installed version or gateway data profile did not match the update.' }
            $activated = Start-RelayTray $root
            Wait-RelayReady $root $activated $requireCodex $owner.PhoneListeners
            $result.status = 'updated'
            $result.version = [string]$candidate.Version
            $result.lastUpdatedAt = [DateTime]::UtcNow.ToString('o')
            $result.lastUpdatedVersion = [string]$candidate.Version
        } catch {
            $result.message = $_.Exception.Message
            if ($stopStarted) {
                try {
                    if ($activated -and -not $activated.HasExited) {
                        $newIdentity = Read-RelayProcess $activated.Id
                        if ($newIdentity -and $newIdentity.ExecutablePath -ieq (Join-Path $root 'DeskDuo.exe')) {
                            $newChildren = @(Get-CimInstance Win32_Process -Filter ('ParentProcessId = ' + $activated.Id) |
                                Where-Object { Test-RelayManagedChild $root $activated.Id $_ })
                            Stop-VerifiedRelayProcess $newIdentity
                            foreach ($newChild in $newChildren) { Stop-VerifiedRelayProcess $newChild }
                        }
                    }
                    if ($installStarted) {
                        Restore-RelayInstall $root $backup $interrupted
                        foreach ($key in @('DisplayName','DisplayIcon','DisplayVersion','UninstallString','InstallLocation','NoModify','NoRepair')) {
                            $field = $registered.PSObject.Properties[$key]
                            if ($field) { Set-ItemProperty -LiteralPath $script:RelayRegKey -Name $key -Value $field.Value }
                            else { Remove-ItemProperty -LiteralPath $script:RelayRegKey -Name $key -ErrorAction SilentlyContinue }
                        }
                    }
                    if ($installStarted -or -not (Get-RelayHealth).ok) {
                        if (!$installStarted) {
                            # The gateway may exit just after the graceful-stop timeout.
                            Stop-VerifiedRelayProcess $owner.Manager
                        }
                        $restored = Start-RelayTray $root
                        try { Wait-RelayReady $root $restored $requireCodex $owner.PhoneListeners }
                        finally { $restored.Dispose() }
                    }
                    $result.status = 'rolled_back'
                    $result.version = [string]$currentNow
                } catch {
                    $result.status = 'recovery_required'
                    $result.message += ' Recovery: ' + $_.Exception.Message
                }
            }
        } finally {
            if ($notice -and (Test-Path -LiteralPath $notice -PathType Leaf)) {
                try {
                    if ((Get-Content -LiteralPath $notice -Raw | ConvertFrom-Json).id -eq $uuid.ToString()) {
                        Remove-Item -LiteralPath $notice
                    }
                } catch { }
            }
            if ($activated) { $activated.Dispose() }
            if ($result.status -ne 'recovery_required') {
                try { Remove-RelayTemporary $backup $parent '^\.agentrelay-backup-[0-9a-f]{32}$' } catch { }
                try { Remove-RelayTemporary $interrupted $parent '^\.agentrelay-interrupted-[0-9a-f]{32}$' } catch { }
            } else {
                if (Test-Path -LiteralPath $backup) { $result.backup = $backup }
                if (Test-Path -LiteralPath $interrupted) { $result.interrupted = $interrupted }
            }
            $result.updatedAt = [DateTime]::UtcNow.ToString('o')
            Write-RelayJson $statusFile $result
        }
        return $result
    } finally {
        try { Remove-RelayTemporary $temp $stateRoot '^work-[0-9a-f]{32}$' } catch { }
        $lock.Dispose()
    }
}

if ($MyInvocation.InvocationName -ne '.') {
    [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
    try {
        $update = Invoke-RelayUpdate
        $update | ConvertTo-Json -Compress -Depth 8
        if ($update.status -in @('error','recovery_required')) { exit 1 }
    } catch {
        @{ status='error'; message=$_.Exception.Message } | ConvertTo-Json -Compress
        exit 1
    }
}

