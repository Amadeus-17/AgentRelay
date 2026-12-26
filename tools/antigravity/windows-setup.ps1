[CmdletBinding()]
param(
    [ValidateSet('Plan','Enable','Disable','Status','Refresh')] [string]$Action = 'Plan',
    [string]$ProjectId, [string]$Workspace, [string]$NodePath, [switch]$Global
)

$script:HookKey = 'deskduo-antigravity'
$script:UidPattern = '(?i)^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
$script:Utf8 = [Text.UTF8Encoding]::new($false, $true)

function ConvertTo-BridgeTree($Object) {
    if ($Object -is [Management.Automation.PSCustomObject]) {
        $fields = [ordered]@{}
        foreach ($property in $Object.PSObject.Properties) { $fields[$property.Name] = ConvertTo-BridgeTree $property.Value }
        return $fields
    }
    if ($Object -is [Array]) { return ,@($Object | ForEach-Object { ConvertTo-BridgeTree $_ }) }
    return $Object
}

function Read-BridgeObject([byte[]]$Bytes) {
    try {
        $text = $script:Utf8.GetString($Bytes).TrimStart([char]0xfeff)
        if ($text -notmatch '^\s*\{') { throw 'Invalid JSON root' }
        return ConvertTo-BridgeTree (ConvertFrom-Json -InputObject $text -ErrorAction Stop)
    } catch { throw 'An Antigravity or AgentRelay configuration file is not a UTF-8 JSON object.' }
}

function Bridge-Json($Value) { return ConvertTo-Json -InputObject $Value -Depth 64 -Compress }

function Bridge-Path([string]$Path) {
    if ($Path -notmatch '^[A-Za-z]:[\\/]') { throw 'Use an absolute path on a local Windows drive.' }
    $full = [IO.Path]::GetFullPath($Path)
    $next = $full
    while ($next) {
        if (Test-Path -LiteralPath $next) {
            $item = Get-Item -LiteralPath $next -Force -ErrorAction Stop
            if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'A configured path crosses a symbolic link or junction.' }
        }
        $next = [IO.Path]::GetDirectoryName($next)
    }
    return $full
}

function Bridge-Separate([string]$First, [string]$Second) {
    $a = (Bridge-Path $First).TrimEnd([char]'\') + '\'
    $b = (Bridge-Path $Second).TrimEnd([char]'\') + '\'
    return -not ($a.StartsWith($b, [StringComparison]::OrdinalIgnoreCase) -or $b.StartsWith($a, [StringComparison]::OrdinalIgnoreCase))
}

function Bridge-Open([string]$Path, [IO.FileMode]$Mode) {
    $Path = Bridge-Path $Path
    for ($attempt = 0; $attempt -lt 30; $attempt++) {
        try { return [IO.File]::Open($Path, $Mode, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None) }
        catch [IO.IOException] {
            if (($_.Exception.HResult -band 0xffff) -notin 32,33 -or $attempt -eq 29) { throw }
            Start-Sleep -Milliseconds 100
        }
    }
}

function Bridge-Read([string]$Path) {
    $item = Get-Item -LiteralPath (Bridge-Path $Path) -ErrorAction Stop
    if ($item -isnot [IO.FileInfo] -or $item.Length -gt 4194304) { throw 'Invalid configuration file.' }
    return Read-BridgeObject ([IO.File]::ReadAllBytes($item.FullName))
}

function Write-BridgeLocked([IO.FileStream]$File, [byte[]]$Bytes) {
    $File.Position = 0
    $File.Write($Bytes, 0, $Bytes.Length)
    $File.SetLength($Bytes.Length)
    $File.Flush($true)
}

function Bridge-Update([string]$Path, [IO.FileMode]$Mode, [scriptblock]$Change) {
    $file = Bridge-Open $Path $Mode
    try {
        if ($file.Length -gt 4194304) { throw 'Configuration file is too large.' }
        $buffer = [IO.MemoryStream]::new()
        try { $file.CopyTo($buffer); $before = $buffer.ToArray() } finally { $buffer.Dispose() }
        $doc = if ($before.Length -eq 0 -and $Mode -eq [IO.FileMode]::OpenOrCreate) { [ordered]@{} } else { Read-BridgeObject $before }
        if (& $Change $doc) {
            $after = $script:Utf8.GetBytes((Bridge-Json $doc) + [Environment]::NewLine)
            try { Write-BridgeLocked $file $after } catch { Write-BridgeLocked $file $before; throw }
        }
    } finally { $file.Dispose() }
}

function Bridge-Add([string]$Path, $Object) {
    $Path = Bridge-Path $Path
    $temp = Join-Path (Split-Path -Parent $Path) ('.deskduo-' + [guid]::NewGuid().ToString('N'))
    try {
        [IO.File]::WriteAllBytes($temp, $script:Utf8.GetBytes((Bridge-Json $Object) + [Environment]::NewLine))
        [IO.File]::Move($temp, $Path)
    } finally { [IO.File]::Delete($temp) }
}

function Bridge-Project([string]$AppRoot, [string]$Id, [string]$Folder) {
    if ($Id -notmatch $script:UidPattern) { throw 'Provide the existing Antigravity desktop project UUID.' }
    $canonical = Bridge-Path $Folder
    if (-not (Test-Path -LiteralPath $canonical -PathType Container)) { throw 'Workspace folder does not exist.' }
    $project = Bridge-Read (Join-Path $AppRoot ('projects\' + $Id.ToLowerInvariant() + '.json'))
    $roots = @($project['projectResources']['resources'])
    $uri = if ($roots.Count -eq 1 -and $roots[0] -is [Collections.IDictionary]) { $roots[0]['folderUri'] }
    if ($project['id'] -ine $Id -or $project['name'] -isnot [string] -or -not $project['name'].Trim() -or
        $uri -isnot [string] -or $uri -notmatch '(?i)^file:///([^?#]+)$') {
        throw 'Use an existing single-folder local Antigravity project.'
    }
    $registered = Bridge-Path ([Uri]::UnescapeDataString($Matches[1]).Replace('/', '\'))
    if ($canonical.TrimEnd([char]'\') -ine $registered.TrimEnd([char]'\')) {
        throw 'The supplied workspace does not match the selected Antigravity project.'
    }
    return [ordered]@{ id = $Id.ToLowerInvariant(); name = $project['name']; workspace = $registered }
}

function Bridge-HookEncodedCommand([string]$Node, [string]$Worker, [string]$Config, [string]$Event) {
    if ($Event -notin @('PreInvocation','PreToolUse','Stop')) { throw 'Invalid Hook event.' }
    # Paths are data encoded as ASCII. Neither ASCII nor Unicode smart quotes,
    # cmd metacharacters or newlines can become PowerShell source code.
    $encoded = @($Node,$Worker,$Config) | ForEach-Object { [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($_)) }
    $script = '$p=@(' + (($encoded | ForEach-Object { "[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('" + $_ + "'))" }) -join ',') + '); & $p[0] --disable-warning=ExperimentalWarning $p[1] hook $p[2] ' + $Event + "`n" + 'exit $LASTEXITCODE'
    return [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($script))
}

function Bridge-Hooks([string]$Node, [string]$Worker, [string]$Config) {
    $powershell = Join-Path ([Environment]::GetFolderPath('System')) 'WindowsPowerShell\v1.0\powershell.exe'
    if ($powershell -notmatch '^[A-Za-z]:\\[A-Za-z0-9_.\\-]+$' -or
        -not (Test-Path -LiteralPath $powershell -PathType Leaf)) {
        throw 'The system PowerShell executable is unavailable or requires shell quoting.'
    }
    $hooks = [ordered]@{}
    foreach ($event in @('PreInvocation','PreToolUse','Stop')) {
        $argument = Bridge-HookEncodedCommand $Node $Worker $Config $event
        $handler = [ordered]@{ type = 'command'; timeout = 10; command = ($powershell + ' -NoLogo -NoProfile -NonInteractive -EncodedCommand ' + $argument) }
        if ($event -eq 'PreToolUse') { $hooks[$event] = @([ordered]@{ matcher = '*'; hooks = @($handler) }) }
        else { $hooks[$event] = @($handler) }
    }
    return $hooks
}

function Test-BridgePackagedProcess {
    if (-not ('AgentRelay.PackageIdentity' -as [type])) {
        Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
namespace AgentRelay {
    public static class PackageIdentity {
        [DllImport("kernel32.dll", CharSet=CharSet.Unicode)]
        private static extern int GetCurrentPackageFullName(ref uint length, IntPtr name);
        public static bool IsPackaged() {
            uint length = 0;
            int code = GetCurrentPackageFullName(ref length, IntPtr.Zero);
            if (code == 15700) return false;
            if (code == 122 || code == 0) return true;
            throw new InvalidOperationException("Cannot verify Windows package identity.");
        }
    }
}
'@
    }
    return [AgentRelay.PackageIdentity]::IsPackaged()
}

function Enter-BridgeDispatchLock([string]$Node,[string]$Source,[string]$State) {
    $helper = Bridge-Path (Join-Path (Split-Path -Parent $Source) 'bridge-lock.mjs')
    $info = [Diagnostics.ProcessStartInfo]::new($Node)
    $info.Arguments = '--disable-warning=ExperimentalWarning "' + $helper + '" hold "' + $State + '"'
    $info.UseShellExecute = $false
    $info.CreateNoWindow = $true
    $info.RedirectStandardInput = $true
    $info.RedirectStandardOutput = $true
    $info.RedirectStandardError = $true
    $process = [Diagnostics.Process]::Start($info)
    try {
        $errors = $process.StandardError.ReadToEndAsync()
        $ready = $process.StandardOutput.ReadLineAsync()
        if (-not $ready.Wait(6500) -or $ready.Result -cne 'locked') { throw 'Bridge is busy or its lock database needs local inspection.' }
        return $process
    } catch {
        if (-not $process.HasExited) { $process.Kill(); [void]$process.WaitForExit(2000) }
        $process.Dispose()
        throw
    }
}

function Exit-BridgeDispatchLock($Process) {
    if (-not $Process) { return }
    try {
        $Process.StandardInput.Close()
        if (-not $Process.WaitForExit(2000)) { $Process.Kill(); [void]$Process.WaitForExit(2000) }
    } finally { $Process.Dispose() }
}

function Update-BridgeHooks([string]$AppRoot,[string]$State,[string]$Node,$Status) {
    $ownerPath = Join-Path $State 'registration.json'
    $owner = Bridge-Read $ownerPath
    $hookPath = Join-Path $AppRoot 'hooks.json'
    if (-not (Test-Path -LiteralPath $hookPath -PathType Leaf)) { return $Status }
    $worker = Join-Path $State 'runtime\bridge.mjs'
    $config = Join-Path $State 'config.json'
    $expected = Bridge-Hooks $Node $worker $config
    $previousJson = Bridge-Json $owner['hooks']
    $expectedJson = Bridge-Json $expected
    if ($previousJson -ceq $expectedJson) { return $Status }
    Bridge-Update $hookPath Open {
        param($doc)
        if ((Bridge-Json $doc[$script:HookKey]) -cne $previousJson) { return $false }
        $doc[$script:HookKey] = $expected
        return $true
    }
    # Recover an interrupted migration too, but never replace a user-edited group.
    if ((Bridge-Json ((Bridge-Read $hookPath)[$script:HookKey])) -ceq $expectedJson) {
        Bridge-Update $ownerPath Open {
            param($doc)
            $doc['hooks'] = $expected
            return $true
        }
        $Status['changed'] = $true
    }
    return $Status
}

function Bridge-Remove([string]$AppRoot, [string]$State, $Owner, [switch]$Rollback) {
    $id = $Owner['installationId']
    $project = $Owner['projectId']
    $sidecar = $Owner['sidecar']
    $folder = $Owner['workspace']
    $isGlobal = $Owner['scope'] -ceq 'global'
    if ($id -notmatch $script:UidPattern -or $sidecar -cne ('deskduo-bridge-' + $id.Replace('-',''))) {
        throw 'Invalid enrollment ownership record.'
    }
    if (($isGlobal -and ($project -or $folder)) -or (-not $isGlobal -and ($project -notmatch $script:UidPattern -or
        -not (Bridge-Separate $State $folder) -or -not (Bridge-Separate $AppRoot $folder)))) { throw 'Invalid enrollment scope.' }
    foreach ($name in @('permit.json','heartbeat.json')) { [IO.File]::Delete((Bridge-Path (Join-Path $State $name))) }

    $manifestPath = Join-Path $AppRoot ('sidecars\' + $sidecar + '\sidecar.json')
    $hostConfig = Join-Path $AppRoot 'config.json'
    if (Test-Path -LiteralPath $hostConfig -PathType Leaf) {
        Bridge-Update $hostConfig Open {
            param($doc)
            $sidecars = $doc['sidecars']
            if ($null -eq $sidecars) { return $false }
            if ($sidecars -isnot [Collections.IDictionary]) { throw 'Invalid Antigravity Sidecar settings.' }
            if (-not $sidecars.Contains($sidecar)) { return $false }
            $entry = $sidecars[$sidecar]
            # Antigravity can add its current project and a schema version to an
            # unscoped entry. Accept that rewrite only for our unchanged manifest.
            $normalizedGlobal = $isGlobal -and $entry -is [Collections.IDictionary] -and
                $entry.Count -eq 3 -and $entry['enabled'] -is [bool] -and $entry['schemaVersion'] -eq 1 -and
                $entry['projectId'] -match $script:UidPattern -and
                (Test-Path -LiteralPath $manifestPath -PathType Leaf) -and
                ((Bridge-Json (Bridge-Read $manifestPath)) -ceq (Bridge-Json $Owner['manifest']))
            if ($entry -isnot [Collections.IDictionary] -or
                ($isGlobal -and $entry['projectId'] -and -not $normalizedGlobal) -or
                (-not $isGlobal -and $entry['projectId'] -cne $project)) {
                if ($Rollback) { return $false }
                throw 'The Sidecar was rebound. Its entry was preserved.'
            }
            $sidecars.Remove($sidecar)
            return $true
        }
    }
    $hookPath = if ($isGlobal) { Join-Path $AppRoot 'hooks.json' } else { Join-Path $folder '.agents\hooks.json' }
    if (Test-Path -LiteralPath $hookPath -PathType Leaf) {
        Bridge-Update $hookPath Open {
            param($doc)
            if (-not $doc.Contains($script:HookKey)) { return $false }
            if ((Bridge-Json $doc[$script:HookKey]) -cne (Bridge-Json $Owner['hooks'])) {
                if ($Rollback) { return $false }
                throw 'The enrolled Hook was edited. Its value was preserved.'
            }
            $doc.Remove($script:HookKey)
            return $true
        }
    }
    if (Test-Path -LiteralPath $manifestPath -PathType Leaf) {
        if ((Bridge-Json (Bridge-Read $manifestPath)) -ceq (Bridge-Json $Owner['manifest'])) {
            [IO.File]::Delete((Bridge-Path $manifestPath))
        } elseif (-not $Rollback) { throw 'The enrolled manifest changed. Its value was preserved.' }
    }
    $directory = Bridge-Path (Split-Path -Parent $manifestPath)
    if (Test-Path -LiteralPath $directory -PathType Container) {
        # An empty Sidecar directory can remain open briefly after revoking the permit.
        try { [IO.Directory]::Delete($directory) } catch [IO.IOException] { }
    }
    $manifest = $Owner['manifest']
    $workerArgs = @($manifest['args'])
    if ($workerArgs.Count -eq 3 -and $workerArgs[1] -ceq 'sidecar') {
        $running = Find-BridgeSidecar $manifest['command'] $workerArgs[0] $workerArgs[2]
        if ($running) {
            $process = Get-Process -Id $running.ProcessId -ErrorAction SilentlyContinue
            if ($process) {
                try {
                    $null = $process.Handle
                    if (-not $process.WaitForExit(35000)) {
                        $again = Find-BridgeSidecar $manifest['command'] $workerArgs[0] $workerArgs[2]
                        if (-not $again -or $again.ProcessId -ne $running.ProcessId -or $again.CreationDate -ne $running.CreationDate) {
                            throw 'Sidecar identity changed during shutdown; no unrelated process was stopped.'
                        }
                        $process.Kill()
                        if (-not $process.WaitForExit(3000)) { throw 'The registered Sidecar did not exit.' }
                    }
                } finally { $process.Dispose() }
            }
        }
    }
    foreach ($name in @('config.json','registration.json')) { [IO.File]::Delete((Bridge-Path (Join-Path $State $name))) }
}

function Bridge-Status([string]$State) {
    $config = Join-Path $State 'config.json'
    $registration = Join-Path $State 'registration.json'
    $permit = Join-Path $State 'permit.json'
    $owner = if (Test-Path -LiteralPath $registration -PathType Leaf) { Bridge-Read $registration }
    $scope = if ($null -ne $owner) { if ($owner['scope'] -ceq 'global') { 'global' } else { 'project' } }
    $enabled = $false
    if ($null -ne $owner -and (Test-Path -LiteralPath $config -PathType Leaf) -and
        (Test-Path -LiteralPath $permit -PathType Leaf)) {
        $current = Bridge-Read $config
        $grant = Bridge-Read $permit
        $enabled = $current['mode'] -ceq 'installed' -and $owner['installationId'] -match $script:UidPattern -and
            $current['installationId'] -ceq $owner['installationId'] -and $grant['installationId'] -ceq $owner['installationId'] -and
            $current['enabledAt'] -ceq $grant['enabledAt'] -and $(if ($scope -eq 'global') {
                $current['scope'] -ceq 'global' -and $grant['scope'] -ceq 'global'
            } else { $current['project']['id'] -ceq $owner['projectId'] -and $grant['projectId'] -ceq $owner['projectId'] })
    }
    return [ordered]@{ config = $config; registered = ($null -ne $owner); enabled = $enabled; scope = $scope }
}

function Find-BridgeSidecar([string]$Node,[string]$Worker,[string]$Config) {
    $parts = @($Node,$Worker,'sidecar',$Config) | ForEach-Object {
        $escaped = [regex]::Escape($_)
        if ($_ -match '\s') { '"' + $escaped + '"' } else { '(?:"' + $escaped + '"|' + $escaped + ')' }
    }
    $command = '^\s*' + ($parts -join '\s+') + '\s*$'
    $processes = @(Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" -ErrorAction Stop |
        Where-Object { $_.ExecutablePath -ieq $Node -and $_.CommandLine -match $command })
    if ($processes.Count -gt 1) { throw 'More than one process matches the registered Sidecar.' }
    if ($processes.Count -eq 0) { return }
    $process = $processes[0]
    $parent = Get-CimInstance Win32_Process -Filter ('ProcessId = ' + $process.ParentProcessId) -ErrorAction Stop
    $allowedHosts = @($env:LOCALAPPDATA,$env:ProgramFiles,${env:ProgramFiles(x86)}) | Where-Object { $_ } | ForEach-Object {
        if ($_ -ieq $env:LOCALAPPDATA) { Join-Path $_ 'Programs\antigravity\resources\bin\language_server.exe' }
        else { Join-Path $_ 'antigravity\resources\bin\language_server.exe' }
    }
    if ($parent.ExecutablePath -notin $allowedHosts -or $parent.CreationDate -gt $process.CreationDate) {
        throw 'Cannot verify the Antigravity Sidecar parent process.'
    }
    return $process
}

function Restart-BridgeSidecar([string]$Node,[string]$Worker,[string]$Config) {
    $running = Find-BridgeSidecar $Node $Worker $Config
    if (-not $running) { return }
    $process = Get-Process -Id $running.ProcessId -ErrorAction SilentlyContinue
    if (-not $process) { return }
    try {
        # Hold the kernel handle and check the full identity again before asking
        # the official restart-on-failure supervisor to replace this worker.
        $null = $process.Handle
        $again = Find-BridgeSidecar $Node $Worker $Config
        if (-not $again) { return }
        if ($again.ProcessId -ne $running.ProcessId -or $again.CreationDate -ne $running.CreationDate) {
            throw 'The Antigravity Sidecar changed during refresh.'
        }
        if (-not $process.HasExited) { $process.Kill() }
    } finally { $process.Dispose() }
}

function Update-BridgeRuntime([string]$AppRoot,[string]$State,[string]$Node,[string]$Source,$Status) {
    $owner = Bridge-Read (Join-Path $State 'registration.json')
    $config = Join-Path $State 'config.json'
    $runtime = Bridge-Path (Join-Path $State 'runtime')
    $worker = Bridge-Path (Join-Path $runtime 'bridge.mjs')
    $sidecar = 'deskduo-bridge-' + $owner['installationId'].Replace('-','')
    $manifest = $owner['manifest']
    $registered = Bridge-Read (Join-Path $AppRoot ('sidecars\' + $sidecar + '\sidecar.json'))
    $argsForWorker = @($manifest['args'])
    if ($owner['sidecar'] -cne $sidecar -or $manifest['command'] -ine $Node -or
        $manifest['restart_policy'] -cne 'on-failure' -or $argsForWorker.Count -ne 3 -or
        $argsForWorker[0] -ine $worker -or $argsForWorker[1] -cne 'sidecar' -or $argsForWorker[2] -ine $config -or
        (Bridge-Json $registered) -cne (Bridge-Json $manifest)) { throw 'The registered Sidecar does not match this installation.' }

    # Hot-upgrading across incompatible lock protocols is unsafe: the old
    # process would not participate in the new SQLite mutex. A controlled
    # Disable/Enable revokes its permit and waits for the owned worker to exit.
    $currentCode = [IO.File]::ReadAllText($worker)
    $releaseMatch = [regex]::Match($currentCode, "\./(release-[0-9a-f]{64})/bridge\.mjs")
    if ($releaseMatch.Success) {
        $currentCode = [IO.File]::ReadAllText((Bridge-Path (Join-Path $runtime ($releaseMatch.Groups[1].Value + '\bridge.mjs'))))
    }
    if ($currentCode -notmatch 'withBridgeLock') {
        $Status['pending'] = $true
        $Status['reason'] = 'legacy_runtime_requires_reenrollment'
        $Status['message'] = 'Disable and re-enable the Antigravity connection once to migrate the old lock protocol safely.'
        return $Status
    }

    $sources = [ordered]@{ 'bridge.mjs'=$Source }
    foreach ($name in @('native-metadata.mjs','catalog.mjs','conversation-service.mjs','desktop-controls.mjs','native-interactions.mjs','native-models.mjs','native-queue.mjs','loopback-fetch.mjs','bridge-lock.mjs')) {
        $sources[$name] = Bridge-Path (Join-Path (Split-Path -Parent $Source) $name)
    }
    # Fresh Enable already copied this exact runtime; avoid an unnecessary
    # 10-second-later worker restart just to wrap it in a release directory.
    $flatCurrent = $true
    foreach ($name in $sources.Keys) {
        $installed = Join-Path $runtime $name
        if (-not (Test-Path -LiteralPath $installed -PathType Leaf) -or
            (Get-FileHash -LiteralPath (Bridge-Path $installed) -Algorithm SHA256).Hash -cne
            (Get-FileHash -LiteralPath $sources[$name] -Algorithm SHA256).Hash) { $flatCurrent = $false; break }
    }
    if ($flatCurrent) { return $Status }
    $hashText = ($sources.Values | ForEach-Object { (Get-FileHash -LiteralPath $_ -Algorithm SHA256).Hash }) -join ''
    $sha = [Security.Cryptography.SHA256]::Create()
    try { $release = 'release-' + ([BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::ASCII.GetBytes($hashText)))).Replace('-','').ToLowerInvariant() }
    finally { $sha.Dispose() }
    $launcher = "import { fileURLToPath } from 'node:url';`nconst worker = new URL('./$release/bridge.mjs', import.meta.url);`nprocess.argv[1] = fileURLToPath(worker);`nawait import(worker.href);`n"
    if ([IO.File]::ReadAllText($worker) -ceq $launcher) { return $Status }
    $releasePath = Bridge-Path (Join-Path $runtime $release)
    $stage = Join-Path $runtime ('.deskduo-release-' + [guid]::NewGuid().ToString('N'))
    try {
        if (-not (Test-Path -LiteralPath $releasePath -PathType Container)) {
            [void][IO.Directory]::CreateDirectory($stage)
            foreach ($name in $sources.Keys) { [IO.File]::Copy($sources[$name],(Join-Path $stage $name)) }
            [IO.Directory]::Move($stage,$releasePath)
        }
        $installedHash = ($sources.Keys | ForEach-Object {
            (Get-FileHash -LiteralPath (Bridge-Path (Join-Path $releasePath $_)) -Algorithm SHA256).Hash
        }) -join ''
        if ($installedHash -cne $hashText) { throw 'Antigravity runtime files failed verification.' }
    } finally {
        if ([IO.Directory]::Exists($stage)) {
            foreach ($name in $sources.Keys) { [IO.File]::Delete((Join-Path $stage $name)) }
            [IO.Directory]::Delete($stage)
        }
    }

    # Do slow process discovery before taking the dispatch lock. A legacy mkdir
    # lock is retained as evidence; the new OS lock does not inherit its deadlock.
    $running = Find-BridgeSidecar $Node $worker $config
    $workerProcess = $null
    if ($running) {
        $workerProcess = Get-Process -Id $running.ProcessId -ErrorAction Stop
        $null = $workerProcess.Handle
        $started = $workerProcess.StartTime.ToUniversalTime().Ticks
        $recorded = ([datetime]$running.CreationDate).ToUniversalTime().Ticks
        if ($workerProcess.Path -ine $running.ExecutablePath -or ($started - ($started % 10)) -ne ($recorded - ($recorded % 10))) {
            $workerProcess.Dispose()
            throw 'The registered Sidecar changed before refresh.'
        }
    }
    $dispatchLock = $null
    try { $dispatchLock = Enter-BridgeDispatchLock $Node $Source $State }
    catch { if ($workerProcess) { $workerProcess.Dispose() }; throw }
    try {
        # A claim is made inside this lock, but native dispatch and its receipt
        # are outside it. Leave recent unresolved writes to the previous worker.
        $receipts = Join-Path $State 'receipts'
        $recent = [DateTime]::UtcNow.AddSeconds(-45)
        $inFlight = Get-ChildItem -LiteralPath (Join-Path $State 'claims') -File | Where-Object {
            $_.Name -match $script:UidPattern -and $_.LastWriteTimeUtc -gt $recent -and
                -not (Test-Path -LiteralPath (Join-Path $receipts ($_.Name + '.json')) -PathType Leaf)
        } | Select-Object -First 1
        if ($inFlight) { $Status['pending'] = $true; return $Status }
        $temporary = Join-Path $runtime ('.deskduo-launcher-' + [guid]::NewGuid().ToString('N'))
        $backup = $temporary + '.bak'
        try {
            [IO.File]::WriteAllText($temporary,$launcher,$script:Utf8)
            [IO.File]::Replace($temporary,$worker,$backup)
            # Identity discovery is finished before acquiring SQLite. Terminate
            # only the retained kernel handle; no WMI is performed under lock.
            try {
                if ($workerProcess -and -not $workerProcess.HasExited) {
                    $workerProcess.Kill()
                    if (-not $workerProcess.WaitForExit(2000)) { throw 'The Sidecar did not release its process handle.' }
                }
            }
            catch {
                $failed = $temporary + '.failed'
                try { [IO.File]::Replace($backup,$worker,$failed) }
                finally { [IO.File]::Delete($failed) }
                throw
            }
            $Status['changed'] = $true
        } finally { [IO.File]::Delete($temporary); [IO.File]::Delete($backup) }
    } finally { Exit-BridgeDispatchLock $dispatchLock; if ($workerProcess) { $workerProcess.Dispose() } }
    return $Status
}

function Invoke-DeskDuoBridge(
    [string]$Mode, [string]$AppRoot, [string]$State,
    [string]$Id, [string]$Folder, [string]$Node,
    [string]$Source = (Join-Path $PSScriptRoot 'bridge.mjs'), [switch]$GlobalScope
) {
    $AppRoot = Bridge-Path $AppRoot
    $State = Bridge-Path $State
    if (-not (Bridge-Separate $AppRoot $State)) { throw 'Keep AgentRelay state separate from Antigravity settings.' }
    $config = Join-Path $State 'config.json'
    $registration = Join-Path $State 'registration.json'
    $permit = Join-Path $State 'permit.json'
    if ($Mode -eq 'Status') { return Bridge-Status $State }
    if ($GlobalScope -and ($Id -or $Folder)) { throw 'Global enrollment does not accept a project or workspace.' }
    if ($Mode -eq 'Refresh' -and -not $GlobalScope) { throw 'Runtime refresh requires global enrollment.' }
    $project = if ($Mode -notin @('Disable','Refresh') -and -not $GlobalScope) { Bridge-Project $AppRoot $Id $Folder }
    if ($Mode -eq 'Plan') {
        if ($GlobalScope) {
            [void](Bridge-Read (Join-Path $AppRoot 'config.json'))
            return [ordered]@{ config = $config; scope = 'global'; hook = (Join-Path $AppRoot 'hooks.json'); changed = $false }
        }
        return [ordered]@{ config = $config; project = $project; changed = $false }
    }
    if ($Mode -eq 'Disable' -and -not (Test-Path -LiteralPath $registration -PathType Leaf)) {
        $status = Bridge-Status $State
        $status['changed'] = $false
        return $status
    }
    if ($Mode -eq 'Refresh' -and -not (Test-Path -LiteralPath $registration -PathType Leaf)) {
        return Bridge-Status $State
    }
    [void][IO.Directory]::CreateDirectory($State)
    $lock = Bridge-Open (Join-Path $State 'registration.lock') OpenOrCreate
    try {
        if ($Mode -eq 'Disable') {
            $changed = Test-Path -LiteralPath $registration -PathType Leaf
            if ($changed) { Bridge-Remove $AppRoot $State (Bridge-Read $registration) }
            $status = Bridge-Status $State
            $status['changed'] = $changed
            return $status
        }
        if (-not $GlobalScope -and (-not (Bridge-Separate $project['workspace'] $State) -or -not (Bridge-Separate $project['workspace'] $AppRoot))) {
            throw 'The approved workspace must be separate from Antigravity and AgentRelay data folders.'
        }
        $Node = Bridge-Path $Node
        if ([IO.Path]::GetFileName($Node) -ine 'node.exe' -or -not (Test-Path -LiteralPath $Node -PathType Leaf)) {
            throw 'Supply the AgentRelay Node.js runtime or an installed node.exe.'
        }
        $Source = Bridge-Path $Source
        if ($Mode -eq 'Refresh') {
            $status = Bridge-Status $State
            $status['changed'] = $false
            if ($status['scope'] -ne 'global' -or -not $status['enabled']) { return $status }
            $status = Update-BridgeRuntime $AppRoot $State $Node $Source $status
            if ($status['pending']) { return $status }
            return Update-BridgeHooks $AppRoot $State $Node $status
        }
        if ($GlobalScope) {
            [void](Bridge-Read (Join-Path $AppRoot 'config.json'))
            $status = Bridge-Status $State
            if ($status['scope'] -eq 'global' -and $status['enabled']) {
                $status['changed'] = $false
                return $status
            }
            if ($status['registered']) { Bridge-Remove $AppRoot $State (Bridge-Read $registration) }
        }
        foreach ($name in @($registration,$config,$permit)) {
            if (Test-Path -LiteralPath $name) { throw 'Disable the existing enrollment before enabling another.' }
        }
        $bound = Join-Path $State 'project.json'
        if (-not $GlobalScope) {
            if (Test-Path -LiteralPath $bound) {
                $prior = Bridge-Read $bound
                if ($prior['projectId'] -cne $project['id'] -or $prior['workspace'] -ine $project['workspace']) {
                    throw 'The state folder contains another project. Preserve it separately before switching.'
                }
            } else { Bridge-Add $bound ([ordered]@{ projectId = $project['id']; workspace = $project['workspace'] }) }
        }

        foreach ($name in @('runtime','requests','claims','receipts')) {
            [void][IO.Directory]::CreateDirectory((Bridge-Path (Join-Path $State $name)))
        }
        $worker = Bridge-Path (Join-Path $State 'runtime\bridge.mjs')
        [IO.File]::Copy($Source, $worker, $true)
        foreach ($dependency in @('native-metadata.mjs','catalog.mjs','conversation-service.mjs','desktop-controls.mjs','native-interactions.mjs','native-models.mjs','native-queue.mjs','loopback-fetch.mjs','bridge-lock.mjs')) {
            $original = Bridge-Path (Join-Path (Split-Path -Parent $Source) $dependency)
            $target = Bridge-Path (Join-Path $State ('runtime\' + $dependency))
            [IO.File]::Copy($original, $target, $true)
        }
        $hooks = Bridge-Hooks $Node $worker $config
        $id = [guid]::NewGuid().ToString('D')
        $sidecar = 'deskduo-bridge-' + $id.Replace('-','')
        $manifest = [ordered]@{ display_name = 'AgentRelay Antigravity Bridge'; command = $Node
            args = @($worker,'sidecar',$config); restart_policy = 'on-failure' }
        $owner = [ordered]@{ installationId = $id; sidecar = $sidecar; manifest = $manifest; hooks = $hooks }
        $enabledAt = [DateTime]::UtcNow.ToString('yyyy-MM-ddTHH:mm:ss.fffZ')
        $current = [ordered]@{ mode = 'installed'; installationId = $id; enabledAt = $enabledAt }
        $grant = [ordered]@{ installationId = $id; enabledAt = $enabledAt }
        $sidecarEntry = [ordered]@{ enabled = $true }
        if ($GlobalScope) {
            foreach ($record in @($owner,$current,$grant)) { $record['scope'] = 'global' }
            $hookPath = Join-Path $AppRoot 'hooks.json'
        } else {
            $owner['projectId'] = $grant['projectId'] = $sidecarEntry['projectId'] = $project['id']
            $owner['workspace'] = $project['workspace']
            $current['project'] = $project
            $hookPath = Join-Path $project['workspace'] '.agents\hooks.json'
        }
        Bridge-Add $registration $owner
        try {
            [void][IO.Directory]::CreateDirectory((Bridge-Path (Split-Path -Parent $hookPath)))
            Bridge-Update $hookPath OpenOrCreate {
                param($doc)
                if ($doc.Contains($script:HookKey)) { throw 'The workspace already has an AgentRelay Hook.' }
                $doc[$script:HookKey] = $hooks
                return $true
            }
            $manifestDir = Bridge-Path (Join-Path $AppRoot ('sidecars\' + $sidecar))
            [void][IO.Directory]::CreateDirectory($manifestDir)
            Bridge-Add (Join-Path $manifestDir 'sidecar.json') $manifest
            Bridge-Add $config $current
            Bridge-Add $permit $grant
            Bridge-Update (Join-Path $AppRoot 'config.json') Open {
                param($doc)
                if (-not $doc.Contains('sidecars')) { $doc['sidecars'] = [ordered]@{} }
                $sidecars = $doc['sidecars']
                if ($sidecars -isnot [Collections.IDictionary] -or $sidecars.Contains($sidecar)) { throw 'Invalid Antigravity Sidecar settings.' }
                $sidecars[$sidecar] = $sidecarEntry
                return $true
            }
        } catch {
            try { Bridge-Remove $AppRoot $State $owner -Rollback } catch {
                [Console]::Error.WriteLine('The enrollment permit has been revoked. Run Disable to retry remaining cleanup.')
            }
            throw
        }
        $status = Bridge-Status $State
        $status['changed'] = $true
        if ($project) { $status['project'] = $project }
        return $status
    } finally { $lock.Dispose() }
}

if ($MyInvocation.InvocationName -ne '.') {
    $ErrorActionPreference = 'Stop'
    if ($env:OS -ne 'Windows_NT' -or -not $env:LOCALAPPDATA -or -not $env:USERPROFILE) { throw 'Windows is required.' }
    $packaged = Test-BridgePackagedProcess
    if ($packaged -and $Action -in @('Enable','Disable','Refresh')) {
        throw 'This PowerShell inherits an MSIX package identity. Run AgentRelay or this script from ordinary Windows PowerShell outside Codex Desktop; packaged writes can be virtualized.'
    }
    if ($Action -in @('Enable','Refresh') -and -not $NodePath) {
        $bundled = Join-Path $PSScriptRoot '..\..\runtime\node.exe'
        $NodePath = if (Test-Path -LiteralPath $bundled -PathType Leaf) {
            (Get-Item -LiteralPath $bundled).FullName
        } else { (Get-Command node.exe -ErrorAction Stop).Source }
    }
    $appRoot = Join-Path $env:USERPROFILE '.gemini\config'
    $bridgeRoot = Join-Path $env:LOCALAPPDATA 'DeskDuo\AntigravityBridge'
    $result = Invoke-DeskDuoBridge $Action $appRoot $bridgeRoot $ProjectId $Workspace $NodePath -GlobalScope:$Global
    $result['packagedProcess'] = $packaged
    $result['expectedHostState'] = Join-Path ([Environment]::GetFolderPath('UserProfile')) 'AppData\Local\DeskDuo\AntigravityBridge'
    Bridge-Json $result
}

