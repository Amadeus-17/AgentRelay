$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot '..\CodexDesktop.ps1')

function Expect($Actual,$Expected,[string]$Case) {
    if ($Actual -cne $Expected) { throw "$Case expected [$Expected], got [$Actual]." }
}

$exe = 'C:\Program Files\WindowsApps\OpenAI.Codex_0.1_x64__2p2nqsd0c76g0\app\ChatGPT.exe'
$fixtureApp = [pscustomobject]@{ Executable=$exe; Launch=$exe; Aumid='OpenAI.Codex_2p2nqsd0c76g0!App' }
$fixtureOwner = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$time = [datetime]::Parse('2026-12-02T08:17:26.209017Z').ToUniversalTime()
$fixtureRows = @()
$fixtureListeners = @()
function Get-CodexDesktopProcesses { return $fixtureRows }
function Invoke-CimMethod { param($InputObject,$MethodName) return [pscustomobject]@{ ReturnValue=0; Sid=$fixtureOwner } }
function Get-DesktopDebugListeners { param($Port,$ProcessId) return $fixtureListeners }

$other = [pscustomobject]@{ ExecutablePath='C:\Users\qa\AppData\Local\OpenAI\Codex\bin\latest\codex.exe'; CommandLine='codex.exe exec'; ProcessId=19; CreationDate=$time }
$row = [pscustomobject]@{ ExecutablePath=$exe; CommandLine='ChatGPT.exe'; ProcessId=20; CreationDate=$time }
$renderer = [pscustomobject]@{ ExecutablePath=$exe; CommandLine='ChatGPT.exe --type=renderer'; ProcessId=21; CreationDate=$time }
$fixtureRows = @($other)
Expect (Get-CodexDesktopState @($fixtureApp)).status 'absent' 'external Codex CLI is not desktop'
$fixtureRows = @($other,$renderer)
Expect (Get-CodexDesktopState @($fixtureApp)).status 'blocked' 'renderer orphan prevents a second desktop launch'
$fixtureRows = @($other,$row,$renderer)
$running = Get-CodexDesktopState @($fixtureApp)
Expect $running.status 'running' 'trusted desktop without port'
Expect $running.rootPid 20 'top-level desktop PID'
Expect $running.instance (Get-DesktopInstanceToken $exe 20 $time.AddTicks(2)) 'WMI and process handles agree at microsecond precision'

$row.CommandLine = 'ChatGPT.exe --remote-debugging-port=19482 --remote-debugging-address=127.0.0.1'
$fixtureListeners = @([pscustomobject]@{ LocalAddress='127.0.0.1'; LocalPort=19482 })
$ready = Get-CodexDesktopState @($fixtureApp)
Expect $ready.status 'ready' 'same process owns loopback debug socket'
Expect $ready.port 19482 'arbitrary verified debug port'
$fixtureListeners += [pscustomobject]@{ LocalAddress='0.0.0.0'; LocalPort=19482 }
Expect (Get-CodexDesktopState @($fixtureApp)).reason 'debugging-not-loopback' 'wildcard listener is refused'

# Compile the actual COM binding, then use process and activation fixtures.
Initialize-CodexPackageInterop
$script:fixtureAumid = $fixtureApp.Aumid
$script:activated = $false
function Get-CodexProcessApplicationId([uint32]$ProcessId) { if ($ProcessId -eq 20) { $script:fixtureAumid } }
function Invoke-CodexPackageActivation([string]$Aumid,[string]$Arguments) {
    Expect $Aumid 'OpenAI.Codex_2p2nqsd0c76g0!App' 'activation uses the manifest application identity'
    Expect $Arguments '--remote-debugging-port=19482 --remote-debugging-address=127.0.0.1' 'arguments passed to Windows activation'
    $script:activated = $true
    return 20
}
Start-CodexDesktopProcess $fixtureApp 19482
Expect $script:activated $true 'Store app used package activation'
$script:fixtureAumid = 'Other.Package!App'
Expect (Test-CodexPackageLaunch $fixtureApp 20 19482) $false 'wrong package identity is rejected'
$script:fixtureAumid = $fixtureApp.Aumid
$row.CommandLine = 'ChatGPT.exe --remote-debugging-port=19482'
Expect (Test-CodexPackageLaunch $fixtureApp 20 19482) $false 'missing debug address is rejected'
$row.CommandLine = 'ChatGPT.exe --remote-debugging-port=19482 --remote-debugging-address=127.0.0.1'
Expect (Test-CodexPackageLaunch $fixtureApp 21 19482) $false 'renderer PID is rejected'

$occupied = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback,0)
$occupied.ExclusiveAddressUse = $true
try {
    $occupied.Start()
    $script:CodexDebugPort = $occupied.LocalEndpoint.Port
    $chosen = Select-CodexDesktopPort
    Expect ($chosen -ne $script:CodexDebugPort -and $chosen -gt 0) $true 'occupied preferred port uses ephemeral loopback port'
} finally { $occupied.Stop() }

# The handle and stop fixture below never uses a live process or TCP listener.
$script:Killed = 0
$mock = [pscustomobject]@{ Handle=1; Path=$exe; Id=20; StartTime=$time.AddTicks(2); HasExited=$false }
$mock|Add-Member ScriptMethod CloseMainWindow { return $false }
$mock|Add-Member ScriptMethod Kill { $script:Killed++ }
$mock|Add-Member ScriptMethod WaitForExit { param($Timeout) return $true }
function Get-Process { param($Id) return $mock }
$mock|Add-Member ScriptMethod Dispose { }
Expect (Stop-ConfirmedCodexDesktop $running) $true 'exact desktop handle can be closed after confirmation'
Expect $script:Killed 1 'only confirmed handle is targeted'
$mock.StartTime = $time.AddSeconds(1)
Expect (Stop-ConfirmedCodexDesktop $running) $false 'reused PID is left untouched'
Expect $script:Killed 1 'changed process does not get a kill signal'

Write-Output 'Codex desktop detection, packaged activation, port fallback and restart identity passed.'
