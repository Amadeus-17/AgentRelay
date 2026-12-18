[CmdletBinding()]
param(
    [ValidateSet('Inspect','LaunchIfAbsent','Restart')] [string]$Action = 'Inspect',
    [ValidatePattern('^[0-9a-f]{64}$')] [string]$ExpectedInstance
)

$ErrorActionPreference = 'Stop'
$script:CodexDesktopFamily = 'OpenAI.Codex_2p2nqsd0c76g0'
$script:CodexDebugPort = 9229

function Resolve-DesktopPath([string]$Path) {
    if (-not $Path -or -not [IO.Path]::IsPathRooted($Path)) { return }
    $full = [IO.Path]::GetFullPath(($Path -replace '^\\\\\?\\',''))
    $cursor = $full
    while ($cursor) {
        if (Test-Path -LiteralPath $cursor) {
            if ((Get-Item -LiteralPath $cursor -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) { return }
        }
        $cursor = [IO.Path]::GetDirectoryName($cursor)
    }
    return $full
}

function Test-OpenAIDesktopSignature([string]$Path) {
    if (-not (Resolve-DesktopPath $Path)) { return $false }
    $signature = Get-AuthenticodeSignature -LiteralPath $Path
    $organization = $signature.SignerCertificate.Subject -match '(?:^|,\s*)O=(?:"OpenAI(?: OpCo)?, (?:L\.L\.C\.|LLC)"|OpenAI)(?:,|$)'
    $codeSigning = @($signature.SignerCertificate.Extensions | Where-Object { $_.Oid.Value -eq '2.5.29.37' } | ForEach-Object { $_.EnhancedKeyUsages } | Where-Object Value -eq '1.3.6.1.5.5.7.3.3').Count -gt 0
    return $signature.Status -eq 'Valid' -and $null -ne $signature.SignerCertificate -and $organization -and $codeSigning -and
        $signature.SignerCertificate.GetNameInfo([Security.Cryptography.X509Certificates.X509NameType]::SimpleName,$false) -in @('OpenAI','OpenAI, L.L.C.','OpenAI OpCo, LLC')
}

function Get-CodexDesktopApplications {
    $seen = @{}
    $packages = @(Get-AppxPackage -Name 'OpenAI.Codex' | Where-Object {
        $_.PackageFamilyName -eq $script:CodexDesktopFamily -and $_.Status -eq 'Ok' -and
        $_.SignatureKind -in @('Store','System')
    } | Sort-Object { [version]$_.Version } -Descending)
    foreach ($package in $packages) {
        $manifest = Get-AppxPackageManifest -Package $package.PackageFullName
        foreach ($application in $manifest.Package.Applications.Application) {
            if ($application.Id -ne 'App' -or $application.EntryPoint -ne 'Windows.FullTrustApplication' -or
                $application.Executable -notmatch '^app[\\/](?:Codex|ChatGPT)\.exe$') { continue }
            $exe = Resolve-DesktopPath (Join-Path $package.InstallLocation $application.Executable)
            if (-not $exe -or $seen.ContainsKey($exe) -or -not (Test-Path -LiteralPath $exe -PathType Leaf)) { continue }
            $seen[$exe] = $true
            [pscustomobject]@{ Executable=$exe; Launch=$exe; Aumid=($package.PackageFamilyName + '!' + $application.Id) }
        }
    }

    $locations = @()
    if ($env:ProgramFiles) { $locations += Join-Path $env:ProgramFiles 'OpenAI' }
    if (${env:ProgramFiles(x86)}) { $locations += Join-Path ${env:ProgramFiles(x86)} 'OpenAI' }
    if ($env:LOCALAPPDATA) {
        $locations += Join-Path $env:LOCALAPPDATA 'Programs'
        $locations += Join-Path $env:LOCALAPPDATA 'Programs\OpenAI'
    }
    foreach ($location in $locations) {
        foreach ($name in @('Codex\Codex.exe','Codex\ChatGPT.exe')) {
            $exe = Resolve-DesktopPath (Join-Path $location $name)
            if (-not $exe -or $seen.ContainsKey($exe) -or -not (Test-Path -LiteralPath $exe -PathType Leaf) -or
                -not (Test-OpenAIDesktopSignature $exe)) { continue }
            $seen[$exe] = $true
            [pscustomobject]@{ Executable=$exe; Launch=$exe; Aumid=$null }
        }
    }
}

function Get-DesktopInstanceToken([string]$Path,[uint32]$ProcessId,[datetime]$StartedAt) {
    # WMI exposes microseconds whereas the open process handle exposes 100 ns.
    $ticks = $StartedAt.ToUniversalTime().Ticks
    $value = '{0}|{1}|{2}' -f $Path.ToLowerInvariant(),$ProcessId,($ticks - ($ticks % 10))
    $sha = [Security.Cryptography.SHA256]::Create()
    try { [BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($value))).Replace('-','').ToLowerInvariant() }
    finally { $sha.Dispose() }
}

function Get-CodexDesktopProcesses {
    $session = [Diagnostics.Process]::GetCurrentProcess().SessionId
    Get-CimInstance Win32_Process -Filter "Name='ChatGPT.exe' OR Name='Codex.exe'" | Where-Object SessionId -eq $session
}

function Get-DesktopDebugPort([string]$Command) {
    $found = @([regex]::Matches($Command,'(?i)(?:^|\s)--remote-debugging-port(?:=|\s+)(\d{1,5})(?=\s|$)')) | Select-Object -Last 1
    if ($found -and $found.Success) {
        $port = [int]$found.Groups[1].Value
        if ($port -ge 1 -and $port -le 65535) { return $port }
    }
}

function Get-DesktopDebugAddress([string]$Command) {
    $found = @([regex]::Matches($Command,'(?i)(?:^|\s)--remote-debugging-address(?:=|\s+)(?:"([^"]+)"|''([^'']+)''|(\S+))')) | Select-Object -Last 1
    if ($found -and $found.Success) {
        return ($found.Groups[1..3] | Where-Object Success | Select-Object -First 1).Value
    }
}

function Get-DesktopDebugListeners([int]$Port,[uint32]$ProcessId) {
    Get-NetTCPConnection -State Listen -LocalPort $Port -ErrorAction SilentlyContinue |
        Where-Object OwningProcess -eq $ProcessId
}

function Get-CodexDesktopState([object[]]$Apps) {
    $currentOwner = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    $rows = @(Get-CodexDesktopProcesses)
    $roots = @()
    $hasDesktopChildren = $false
    foreach ($row in $rows) {
        if (-not $row.ExecutablePath) { return [ordered]@{ status='blocked'; reason='desktop-identity-unavailable' } }
        $exe = Resolve-DesktopPath $row.ExecutablePath
        $application = $Apps | Where-Object { $_.Executable -ieq $exe } | Select-Object -First 1
        if (-not $application) {
            # A still-running old Store package can outlive a Store update.
            # Leave it alone and never start a second desktop in that case.
            if ($exe -match '\\WindowsApps\\OpenAI\.Codex_[^\\]+_2p2nqsd0c76g0\\app\\(?:ChatGPT|Codex)\.exe$') {
                $hasDesktopChildren = $true
            }
            continue
        }
        if (-not $row.CommandLine -or $row.CommandLine -match '(?i)(?:^|\s)--type(?:=|\s)') {
            $hasDesktopChildren = $true
            continue
        }
        $owner = Invoke-CimMethod -InputObject $row -MethodName GetOwnerSid
        if ($owner.ReturnValue -ne 0 -or $owner.Sid -cne $currentOwner -or -not $row.CreationDate) {
            return [ordered]@{ status='blocked'; reason='desktop-identity-unavailable' }
        }
        $roots += [pscustomobject]@{ Row=$row; App=$application; Exe=$exe }
    }
    if ($roots.Count -gt 1) { return [ordered]@{ status='blocked'; reason='multiple-desktops' } }
    if ($roots.Count -eq 0) {
        if ($hasDesktopChildren) { return [ordered]@{ status='blocked'; reason='desktop-still-closing' } }
        if ($Apps.Count -eq 0) { return [ordered]@{ status='blocked'; reason='desktop-not-installed' } }
        return [ordered]@{ status='absent' }
    }

    $desktop = $roots[0]
    $row = $desktop.Row
    $started = ([datetime]$row.CreationDate).ToUniversalTime()
    $result = [ordered]@{
        status = 'running'
        rootPid = [uint32]$row.ProcessId
        startedAt = $started.ToString('o')
        instance = Get-DesktopInstanceToken $desktop.Exe $row.ProcessId $started
        desktop = $desktop
    }
    $address = Get-DesktopDebugAddress $row.CommandLine
    $port = Get-DesktopDebugPort $row.CommandLine
    if ($port) {
        $result.port = $port
        $listeners = @(Get-DesktopDebugListeners $port $row.ProcessId)
        $unsafe = @($listeners | Where-Object LocalAddress -notin @('127.0.0.1','::1'))
        if (($address -and $address -notin @('127.0.0.1','localhost','::1','[::1]')) -or $unsafe.Count) {
            $result.status = 'blocked'
            $result.reason = 'debugging-not-loopback'
        } elseif ($listeners.Count) { $result.status = 'ready' }
    }
    return $result
}

function Select-CodexDesktopPort {
    foreach ($candidate in @($script:CodexDebugPort, 0)) {
        $listener = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback,[int]$candidate)
        $listener.ExclusiveAddressUse = $true
        try {
            $listener.Start()
            return [int]$listener.LocalEndpoint.Port
        } catch [Net.Sockets.SocketException] {
            if ($candidate -eq 0) { throw }
        } finally { $listener.Stop() }
    }
}

function Initialize-CodexPackageInterop {
    if ('AgentRelay.CodexPackage' -as [type]) { return }
    Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;
namespace AgentRelay {
    public static class CodexPackage {
        [ComImport, Guid("2E941141-7F97-4756-BA1D-9DECDE894A3D"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        private interface IApplicationActivationManager {
            [PreserveSig]
            int ActivateApplication([MarshalAs(UnmanagedType.LPWStr)] string appUserModelId,
                [MarshalAs(UnmanagedType.LPWStr)] string arguments, uint options, out uint processId);
        }

        public static uint Activate(string appUserModelId, string arguments) {
            var id = new Guid("45BA127D-10A8-46EA-8AB7-56EA9078943C");
            var manager = (IApplicationActivationManager)Activator.CreateInstance(Type.GetTypeFromCLSID(id, true));
            try {
                const uint NoErrorUi = 2;
                uint pid;
                Marshal.ThrowExceptionForHR(manager.ActivateApplication(appUserModelId, arguments, NoErrorUi, out pid));
                return pid;
            } finally { Marshal.ReleaseComObject(manager); }
        }

        [DllImport("kernel32.dll", ExactSpelling = true, CharSet = CharSet.Unicode)]
        private static extern int GetApplicationUserModelId(IntPtr process, ref uint length, StringBuilder value);

        public static string ReadApplicationId(IntPtr process) {
            uint length = 0;
            if (GetApplicationUserModelId(process, ref length, null) != 122 || length == 0 || length > 512) return null;
            var value = new StringBuilder((int)length);
            return GetApplicationUserModelId(process, ref length, value) == 0 ? value.ToString() : null;
        }
    }
}
'@
}

function Invoke-CodexPackageActivation([string]$Aumid,[string]$Arguments) {
    Initialize-CodexPackageInterop
    [AgentRelay.CodexPackage]::Activate($Aumid,$Arguments)
}

function Get-CodexProcessApplicationId([uint32]$ProcessId) {
    Initialize-CodexPackageInterop
    $process = Get-Process -Id $ProcessId -ErrorAction SilentlyContinue
    if (-not $process) { return }
    try { [AgentRelay.CodexPackage]::ReadApplicationId($process.Handle) }
    catch [InvalidOperationException] { return }
    finally { $process.Dispose() }
}

function Test-CodexPackageLaunch($App,[uint32]$ProcessId,[int]$Port) {
    $row = Get-CodexDesktopProcesses | Where-Object ProcessId -eq $ProcessId | Select-Object -First 1
    return $row -and (Resolve-DesktopPath $row.ExecutablePath) -ieq $App.Executable -and
        (Get-DesktopDebugPort $row.CommandLine) -eq $Port -and
        (Get-DesktopDebugAddress $row.CommandLine) -ceq '127.0.0.1' -and
        (Get-CodexProcessApplicationId $ProcessId) -ieq $App.Aumid
}

function Start-CodexDesktopProcess($App,[ValidateRange(1,65535)][int]$Port) {
    $arguments = '--remote-debugging-port=' + $Port + ' --remote-debugging-address=127.0.0.1'
    if ($App.Aumid) {
        if ($App.Aumid -cne ($script:CodexDesktopFamily + '!App')) { throw 'Unrecognized Codex package application.' }
        $processId = Invoke-CodexPackageActivation $App.Aumid $arguments
        if (-not $processId) { throw 'Windows did not provide the Codex package process ID.' }
        $deadline = [datetime]::UtcNow.AddSeconds(7)
        do {
            if (Test-CodexPackageLaunch $App $processId $Port) { return }
            Start-Sleep -Milliseconds 350
        } while ([datetime]::UtcNow -lt $deadline)
        throw 'Could not verify the Codex package identity and requested debugging arguments.'
    }

    $info = [Diagnostics.ProcessStartInfo]::new($App.Launch)
    $info.WorkingDirectory = Split-Path -Parent $App.Launch
    $info.Arguments = $arguments
    $info.UseShellExecute = $false
    $info.CreateNoWindow = $true
    $child = [Diagnostics.Process]::Start($info)
    if (-not $child) { throw 'Unable to start the registered Codex Desktop.' }
    try {
        $null = $child.Handle
        $deadline = [datetime]::UtcNow.AddSeconds(10)
        do {
            if ($child.HasExited) { throw 'The launched Codex Desktop exited before binding its debug endpoint.' }
            $listeners = @(Get-DesktopDebugListeners $Port $child.Id)
            if (@($listeners | Where-Object LocalAddress -notin @('127.0.0.1','::1')).Count) {
                throw 'Codex debugging is not restricted to loopback.'
            }
            if ($listeners.Count -and (Resolve-DesktopPath $child.Path) -ieq $App.Executable) { return }
            Start-Sleep -Milliseconds 300
        } while ([datetime]::UtcNow -lt $deadline)
        throw 'The selected debug port was not bound by the launched Codex Desktop; connection was not approved.'
    } finally { $child.Dispose() }
}

function Stop-ConfirmedCodexDesktop($State) {
    $process = Get-Process -Id $State.rootPid -ErrorAction SilentlyContinue
    if (-not $process) { return $true }
    try {
        # Hold the process handle before rechecking identity, so PID reuse
        # cannot turn the user's approval into a signal to another process.
        $null = $process.Handle
        if ($process.HasExited) { return $true }
        $token = Get-DesktopInstanceToken (Resolve-DesktopPath $process.Path) $process.Id $process.StartTime
        if ($token -cne $State.instance) { return $false }
        if ($process.CloseMainWindow() -and $process.WaitForExit(7500)) { return $true }
        if ($process.HasExited) { return $true }
        if ($State.port -and @(Get-DesktopDebugListeners $State.port $process.Id).Count) { return $false }
        # This is the confirmed desktop root only. No tree kill or codex.exe
        # name matching is used. Independent codex exec processes are untouched.
        $process.Kill()
        return $process.WaitForExit(5000)
    } catch [InvalidOperationException] { return $process.HasExited }
    finally { $process.Dispose() }
}

function Invoke-CodexDesktopAction([string]$Mode,[string]$Instance) {
    $apps = @(Get-CodexDesktopApplications)
    $state = Get-CodexDesktopState $apps
    if ($Mode -eq 'Inspect') { $state.Remove('desktop'); return $state }
    if ($Mode -eq 'Restart') {
        if ($state.status -ne 'running' -or -not $Instance -or $state.instance -cne $Instance) {
            return [ordered]@{ status='changed'; reason='desktop-changed' }
        }
        $app = $state.desktop.App
        if (-not (Test-Path -LiteralPath $app.Launch -PathType Leaf)) {
            return [ordered]@{ status='blocked'; reason='desktop-not-installed' }
        }
        if (-not (Stop-ConfirmedCodexDesktop $state)) { return [ordered]@{ status='changed'; reason='desktop-changed' } }
        $deadline = [datetime]::UtcNow.AddSeconds(8)
        do {
            $state = Get-CodexDesktopState $apps
            if ($state.reason -ne 'desktop-still-closing') { break }
            Start-Sleep -Milliseconds 400
        } while ([datetime]::UtcNow -lt $deadline)
        if ($state.status -ne 'absent') { return [ordered]@{ status='changed'; reason='desktop-still-running' } }
    } else {
        if ($state.status -ne 'absent') { $state.Remove('desktop'); return $state }
        $app = $apps[0]
    }
    $port = Select-CodexDesktopPort
    # Windows Startup can race the Desktop's own startup registration.
    # Under no circumstances is an already running desktop stopped here.
    $state = Get-CodexDesktopState $apps
    if ($state.status -ne 'absent') { $state.Remove('desktop'); return $state }
    Start-CodexDesktopProcess $app $port
    return [ordered]@{ status=if ($Mode -eq 'Restart') { 'restarted' } else { 'started' }; port=$port }
}

if ($MyInvocation.InvocationName -ne '.') {
    [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
    try { Invoke-CodexDesktopAction $Action $ExpectedInstance | ConvertTo-Json -Depth 5 -Compress }
    catch { [ordered]@{ status='error'; reason='desktop-operation-failed' } | ConvertTo-Json -Compress }
}
