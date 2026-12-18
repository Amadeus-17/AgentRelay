$ErrorActionPreference = 'Stop'
if ($env:OS -ne 'Windows_NT') { Write-Output 'SKIP: updater recovery fixtures require Windows paths and PE version metadata.'; exit 0 }
. (Join-Path $PSScriptRoot '..\AgentRelayUpdate.ps1') -DistDirectory 'C:\SyntheticUnused'
function Assert-RelayTest ($Condition, $Message) {
    if (-not $Condition) { throw $Message }
}

$fixtures = Join-Path ([IO.Path]::GetTempPath()) ('agentrelay-updater-tests-' + [guid]::NewGuid().ToString('N'))
[void][IO.Directory]::CreateDirectory($fixtures)
$originalLocalAppData = $env:LOCALAPPDATA
try {
    $receipt = Join-Path $fixtures 'status.json'
    Write-RelayJson $receipt @{ status='updated'; lastUpdatedVersion='0.6.5' }
    Write-RelayJson $receipt @{ status='updated'; lastUpdatedVersion='0.6.6' }
    Assert-RelayTest ((Read-RelayStatus $receipt).lastUpdatedVersion -eq '0.6.6') 'The existing update receipt was not replaced.'
    Assert-RelayTest (@(Get-ChildItem -LiteralPath $fixtures -File).Count -eq 1) 'Writing a receipt left temporary files behind.'

    $env:LOCALAPPDATA = Join-Path $fixtures 'local'
    $dist = Join-Path $env:LOCALAPPDATA 'AgentRelay\Updates'
    Set-RelayPrivatePath $dist -Directory
    $published = Join-Path $dist 'AgentRelay-Windows-0.6.3-x64.exe'
    # Fixed versions are deliberate fixture data. Do not silently skip checksum
    # coverage when the repository no longer contains an obsolete release EXE.
    $compiler = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
    if (-not (Test-Path -LiteralPath $compiler -PathType Leaf)) { throw 'The Windows .NET Framework compiler is required for the synthetic PE fixture.' }
    $source = Join-Path $fixtures 'SyntheticPublisherFixture.cs'
    [IO.File]::WriteAllText($source, @'
using System.Reflection;
[assembly: AssemblyProduct("AgentRelay")]
[assembly: AssemblyFileVersion("0.6.3.0")]
[assembly: AssemblyInformationalVersion("0.6.3")]
internal static class SyntheticPublisherFixture {
    private static int Main() { return 99; }
}
'@)
    & $compiler /nologo /target:exe /platform:x64 "/out:$published" $source
    if ($LASTEXITCODE -ne 0) { throw 'Synthetic PE fixture compilation failed.' }
    Set-RelayPrivatePath $published
    $sha = (Get-FileHash -LiteralPath $published -Algorithm SHA256).Hash
    $manifest = $published + '.sha256'
    Assert-RelayTest (-not (Find-RelayUpdate $dist ([version]'0.6.2') $null)) 'A build without a manifest was accepted.'
    Set-Content -LiteralPath $manifest -Encoding Ascii -Value (('0' * 64) + '  ' + (Split-Path -Leaf $published))
    Set-RelayPrivatePath $manifest
    Assert-RelayTest (-not (Find-RelayUpdate $dist ([version]'0.6.2') $null)) 'A mismatched manifest was accepted.'
    Set-Content -LiteralPath $manifest -Encoding Ascii -Value ($sha + '  incorrect.exe')
    Assert-RelayTest (-not (Find-RelayUpdate $dist ([version]'0.6.2') $null)) 'A manifest for another installer was accepted.'
    Set-Content -LiteralPath $manifest -Encoding Ascii -Value ($sha + '  ' + (Split-Path -Leaf $published))
    Assert-RelayTest ((Find-RelayUpdate $dist ([version]'0.6.2') $null).Version -eq [version]'0.6.3') 'The private unsigned fixture was not accepted.'
    $original = [IO.File]::ReadAllBytes($published)
    $changed = [byte[]]$original.Clone()
    $changed[-1] = $changed[-1] -bxor 1
    [IO.File]::WriteAllBytes($published,$changed)
    Assert-RelayTest (-not (Find-RelayUpdate $dist ([version]'0.6.2') $null)) 'An installer with one changed byte was accepted.'
    [IO.File]::WriteAllBytes($published,$original)
    Assert-RelayTest (-not (Find-RelayUpdate $dist ([version]'0.6.3') $null)) 'The same version was accepted.'
    Assert-RelayTest (-not (Find-RelayUpdate $dist ([version]'0.6.4') $null)) 'A downgrade was accepted.'
    $failed = @{ status='rolled_back'; attemptedVersion='0.6.3'; attemptedSha256=$sha.ToLowerInvariant() }
    Assert-RelayTest (-not (Find-RelayUpdate $dist ([version]'0.6.2') $failed)) 'A failed version was immediately re-applied.'

    # All process/registry mutations are synthetic. The real updater takes
    # a recovery snapshot and restores fixture directories and real SHA files.
    $env:LOCALAPPDATA = Join-Path $fixtures 'local'
    $InstallRoot = Join-Path $fixtures 'install'
    $ExpectedDataDir = Join-Path $fixtures 'gateway-data'
    $DistDirectory = $dist
    foreach ($directory in @($env:LOCALAPPDATA,$InstallRoot,$ExpectedDataDir)) {
        [void][IO.Directory]::CreateDirectory($directory)
    }
    $previous = Join-Path $InstallRoot 'DeskDuo.exe'
    Set-Content -LiteralPath $previous -Value 'old executable'
    Set-Content -LiteralPath (Join-Path $InstallRoot 'managed-gateway.mjs') -Value 'old gateway'
    Set-Content -LiteralPath (Join-Path $InstallRoot 'gateway-data.ini') -Value @('[Gateway]',('DataDir='+$ExpectedDataDir),'Existing=1')
    Set-Content -LiteralPath (Join-Path $ExpectedDataDir 'auth.json') -Value 'synthetic authentication'
    Set-Content -LiteralPath (Join-Path $ExpectedDataDir 'session-secret') -Value 'synthetic session'
    $dataHash = (Get-FileHash -LiteralPath (Join-Path $ExpectedDataDir 'auth.json')).Hash
    $update = Join-Path $dist 'AgentRelay-Windows-0.6.4-x64.exe'
    Set-Content -LiteralPath $update -Value 'candidate installer'
    $sha = (Get-FileHash -LiteralPath $update -Algorithm SHA256).Hash
    Set-Content -LiteralPath ($update + '.sha256') -Encoding Ascii -Value ($sha + '  ' + (Split-Path -Leaf $update))
    Set-RelayPrivatePath $update
    Set-RelayPrivatePath ($update + '.sha256')
    $Action = 'Apply'
    $TrayPid = 111
    $GatewayPid = 112

    function Get-ItemProperty { [pscustomobject]@{ InstallLocation = $InstallRoot; DisplayVersion = '0.6.3' } }
    function Set-ItemProperty { }
    function Remove-ItemProperty { }
    function Get-RelayVersion ([string]$Executable) {
        if ($Executable.EndsWith('AgentRelay-Windows-0.6.4-x64.exe')) { return [version]'0.6.4' }
        Assert-RelayTest ((Get-Content -LiteralPath $Executable) -eq 'old executable') 'The restored executable did not match the old version.'
        return [version]'0.6.3'
    }
    function Get-OwnedRelayProcesses {
        [pscustomobject]@{ Manager=[pscustomobject]@{ ProcessId=111; CreationDate=1 }
            Child=[pscustomobject]@{ ProcessId=112; CreationDate=2 }; PhoneListeners=@() }
    }
    function Get-RelayHealth { @{ ok=$true; codex='ready'; transport='desktop' } }
    function Get-RelayListeners { }
    function Stop-VerifiedRelayProcess { }
    function Start-Sleep { }
    function Start-RelayTray {
        $object = [pscustomobject]@{ Id=271; HasExited=$false }
        $object | Add-Member -MemberType ScriptMethod -Name Dispose -Value {}
        return $object
    }
    function Wait-RelayReady ([string]$Install) {
        Assert-RelayTest ((Get-Content -LiteralPath (Join-Path $Install 'DeskDuo.exe')) -eq 'old executable') 'Rollback did not restore original files.'
        Assert-RelayTest ((Get-RelayProfile $Install $ExpectedDataDir) -eq $ExpectedDataDir) 'Rollback changed the data directory.'
    }
    function Start-Process {
        param($FilePath,$ArgumentList,$WorkingDirectory,$WindowStyle,[switch]$PassThru)
        Assert-RelayTest ($FilePath.StartsWith($env:LOCALAPPDATA) -and
            $ArgumentList[0] -eq '/S' -and $ArgumentList[1] -eq ('/D=' + $InstallRoot)) 'Incorrect staged install invocation.'
        Set-Content -LiteralPath $previous -Value 'partial install'
        $fake = [pscustomobject]@{ ExitCode=17 }
        $fake | Add-Member -MemberType ScriptMethod -Name WaitForExit -Value { param($Wait) return $true }
        $fake | Add-Member -MemberType ScriptMethod -Name Dispose -Value {}
        return $fake
    }
    $result = Invoke-RelayUpdate
    Assert-RelayTest ($result.status -eq 'rolled_back') ("Expected rollback. " + ($result|ConvertTo-Json -Compress))
    Assert-RelayTest ((Get-Content -LiteralPath $previous) -eq 'old executable') 'Rollback did not reinstall old bytes.'
    Assert-RelayTest ((Get-FileHash -LiteralPath (Join-Path $ExpectedDataDir 'auth.json')).Hash -eq $dataHash) 'User data changed.'
    Assert-RelayTest (-not (Test-Path -LiteralPath (Join-Path $ExpectedDataDir 'gateway-restart-notice.json'))) 'Maintenance notice was not cleaned.'
    Assert-RelayTest ((Read-RelayStatus (Join-Path $env:LOCALAPPDATA 'DeskDuo\Updates\status.json')).status -eq 'rolled_back') 'Rollback result was not retained.'
    'PASS private inbox ACL, unsigned checksum selection, downgrade refusal, staged arguments and rollback.'
} finally {
    try { Remove-RelayTemporary $fixtures ([IO.Path]::GetTempPath().TrimEnd([char]'\')) '^agentrelay-updater-tests-[0-9a-f]{32}$' }
    finally { $env:LOCALAPPDATA = $originalLocalAppData }
}

