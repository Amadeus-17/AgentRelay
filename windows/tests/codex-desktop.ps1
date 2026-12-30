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

# ===== Manual Codex binding consumption & negative security tests (AR-DESK-D834) =====
$tempBase = if ($env:AGENTRELAY_TEST_TEMP) {
    $env:AGENTRELAY_TEST_TEMP
} elseif (Test-Path -LiteralPath 'E:\') {
    'E:\temp\AgentRelay-Desktop-D834'
} else {
    [IO.Path]::GetTempPath()
}
$bindingRoot = Join-Path $tempBase ('codex-desktop-binding-' + [guid]::NewGuid().ToString('N'))
[void][IO.Directory]::CreateDirectory($bindingRoot)
try {
    $dataDir = Join-Path $bindingRoot '数据 目录'
    $boundDir = Join-Path $bindingRoot '测试 目录\Codex 绑定'
    $autoExeDir = Join-Path $bindingRoot 'AutoFallback'
    [void][IO.Directory]::CreateDirectory($dataDir)
    [void][IO.Directory]::CreateDirectory($boundDir)
    [void][IO.Directory]::CreateDirectory($autoExeDir)

    $boundExe = Join-Path $boundDir 'Codex.exe'
    $unsignedExe = Join-Path $bindingRoot 'unsigned\Codex.exe'
    $cliExe = Join-Path $bindingRoot 'resources\codex.exe'
    $autoStoreV1 = Join-Path $bindingRoot 'WindowsApps\OpenAI.Codex_26.1.0.0_x64__2p2nqsd0c76g0\app\ChatGPT.exe'
    $autoStoreV2 = Join-Path $bindingRoot 'WindowsApps\OpenAI.Codex_26.1218.0.0_x64__2p2nqsd0c76g0\app\ChatGPT.exe'
    foreach ($f in @($boundExe, $unsignedExe, $cliExe, $autoStoreV1, $autoStoreV2)) {
        [void][IO.Directory]::CreateDirectory((Split-Path -Parent $f))
        [IO.File]::WriteAllText($f, 'synthetic-codex-binary', [Text.UTF8Encoding]::new($false))
    }

    $bindingFile = Join-Path $dataDir 'desktop-bindings.json'
    function Write-TestBinding($CodexObj) {
        $doc = [ordered]@{ version = 1; codex = $CodexObj }
        [IO.File]::WriteAllText($bindingFile, ($doc | ConvertTo-Json -Depth 5 -Compress), [Text.UTF8Encoding]::new($false))
    }

    # Test 1: REAL signature rejection on unsigned bound exe (no silent fallback!)
    Write-TestBinding ([ordered]@{ mode = 'manual'; kind = 'exe'; executablePath = $unsignedExe })
    $unsignedRes = Invoke-CodexDesktopAction 'Inspect' '' $dataDir
    Expect $unsignedRes.status 'binding-invalid' 'unsigned bound exe returns binding-invalid'
    Expect $unsignedRes.reason 'bound-signature-invalid' 'unsigned bound exe reports signature failure without fallback'

    # Test 2: Negative path inputs (UNC, device, args, scripts, traversal, missing, NTFS junction, corrupt JSON)
    $badPaths = @(
        '\\server\share\Codex.exe',
        '\\.\C:\App\Codex.exe',
        '\\?\C:\App\Codex.exe',
        ($boundExe + ' --remote-debugging-port=9229'),
        (Join-Path $boundDir 'Codex.cmd'),
        (Join-Path $boundDir 'Codex.lnk'),
        (Join-Path $boundDir 'chrome_proxy.exe'),
        'relative\Codex.exe'
    )
    foreach ($bad in $badPaths) {
        Write-TestBinding ([ordered]@{ mode = 'manual'; kind = 'exe'; executablePath = $bad })
        $badRes = Invoke-CodexDesktopAction 'Inspect' '' $dataDir
        Expect $badRes.status 'binding-invalid' "bad bound path rejected: $bad"
        Expect $badRes.reason 'bound-path-invalid' "bad bound path reason: $bad"
    }

    # Missing bound file -> binding-invalid without silent fallback
    $missingExe = Join-Path $boundDir 'MissingCodex.exe'
    Write-TestBinding ([ordered]@{ mode = 'manual'; kind = 'exe'; executablePath = (Join-Path $bindingRoot 'missing\Codex.exe') })
    $missingRes = Invoke-CodexDesktopAction 'LaunchIfAbsent' '' $dataDir
    Expect $missingRes.status 'binding-invalid' 'missing bound exe refuses launch without fallback'
    Expect $missingRes.reason 'bound-file-missing' 'missing bound exe reports bound-file-missing'

    # Real NTFS directory junction -> bound-reparse-rejected
    $junctionDir = Join-Path $bindingRoot 'junction_codex'
    $null = New-Item -ItemType Junction -Path $junctionDir -Target $boundDir
    Write-TestBinding ([ordered]@{ mode = 'manual'; kind = 'exe'; executablePath = (Join-Path $junctionDir 'Codex.exe') })
    $reparseRes = Invoke-CodexDesktopAction 'Inspect' '' $dataDir
    Expect $reparseRes.status 'binding-invalid' 'junction parent directory rejected'
    Expect $reparseRes.reason 'bound-reparse-rejected' 'junction parent reports bound-reparse-rejected'

    # Corrupt JSON -> binding-invalid & file preserved untouched!
    $corruptRaw = '{ invalid json'
    [IO.File]::WriteAllText($bindingFile, $corruptRaw, [Text.UTF8Encoding]::new($false))
    $corruptRes = Invoke-CodexDesktopAction 'Inspect' '' $dataDir
    Expect $corruptRes.status 'binding-invalid' 'corrupt binding JSON reports binding-invalid'
    Expect $corruptRes.reason 'binding-config-corrupt' 'corrupt binding JSON reason'
    Expect ([IO.File]::ReadAllText($bindingFile, [Text.UTF8Encoding]::new($false))) $corruptRaw 'corrupt binding JSON is preserved untouched'

    # Now mock signature/metadata/store/launch seams to test valid manual exe, CLI rejection, and Store upgrade survival
    $script:mockValidExe = $boundExe
    $script:mockStoreVersion = 'v1'
    $script:launchedApps = @()
    function Test-OpenAIDesktopSignature([string]$Path) {
        return ($Path -ieq $script:mockValidExe) -or ($Path -ieq $cliExe)
    }
    function Test-CodexDesktopMetadata([string]$Path) {
        # resources\codex.exe carries OpenAI signature but lacks Desktop ProductName!
        return ($Path -ieq $script:mockValidExe)
    }
    function Get-CodexStoreApplications([string]$PackageFamilyName = $script:CodexDesktopFamily) {
        if ($script:mockStoreVersion -eq 'v1') {
            return @([pscustomobject]@{ Executable=$autoStoreV1; Launch=$autoStoreV1; Aumid='OpenAI.Codex_2p2nqsd0c76g0!App'; PackageFamilyName=$script:CodexDesktopFamily; Version='26.1.0.0' })
        }
        if ($script:mockStoreVersion -eq 'v2') {
            return @([pscustomobject]@{ Executable=$autoStoreV2; Launch=$autoStoreV2; Aumid='OpenAI.Codex_2p2nqsd0c76g0!App'; PackageFamilyName=$script:CodexDesktopFamily; Version='26.1218.0.0' })
        }
        return @()
    }
    function Start-CodexDesktopProcess($App,[int]$Port) {
        $script:launchedApps += $App
    }

    # Test 3: OpenAI-signed CLI binary (resources\codex.exe) lacking Desktop ProductName -> rejected!
    Write-TestBinding ([ordered]@{ mode = 'manual'; kind = 'exe'; executablePath = $cliExe })
    $cliRes = Invoke-CodexDesktopAction 'Inspect' '' $dataDir
    Expect $cliRes.status 'binding-invalid' 'OpenAI-signed CLI without Desktop ProductName rejected'
    Expect $cliRes.reason 'bound-cli-or-product-mismatch' 'CLI rejection reports bound-cli-or-product-mismatch'

    # Test 4: Valid manual exe with spaces & Chinese path -> Inspect & LaunchIfAbsent use THAT exact exe!
    Write-TestBinding ([ordered]@{ mode = 'manual'; kind = 'exe'; executablePath = $boundExe })
    $boundRow = [pscustomobject]@{ ExecutablePath=$boundExe; CommandLine='Codex.exe --remote-debugging-port=19555 --remote-debugging-address=127.0.0.1'; ProcessId=33; CreationDate=$time }
    $fixtureRows = @($boundRow)
    $fixtureListeners = @([pscustomobject]@{ LocalAddress='127.0.0.1'; LocalPort=19555 })
    $boundInspect = Invoke-CodexDesktopAction 'Inspect' '' $dataDir
    Expect $boundInspect.status 'ready' 'manual bound exe with spaces & Chinese path recognized as ready'
    Expect $boundInspect.port 19555 'manual bound exe debug port discovered'

    $fixtureRows = @()
    $fixtureListeners = @()
    $script:launchedApps = @()
    $boundLaunch = Invoke-CodexDesktopAction 'LaunchIfAbsent' '' $dataDir
    Expect $boundLaunch.status 'started' 'LaunchIfAbsent launches valid manual bound exe'
    Expect $script:launchedApps.Count 1 'exactly one launch occurred'
    Expect $script:launchedApps[0].Executable $boundExe 'LaunchIfAbsent launched the exact bound Chinese+spaces exe (not Store)'

    # Test 5: Manual Store AppX binding survives version upgrade (v1 -> v2) and fails without fallback when uninstalled!
    Write-TestBinding ([ordered]@{
        mode = 'manual'
        kind = 'appx'
        packageFamilyName = 'OpenAI.Codex_2p2nqsd0c76g0'
        aumid = 'OpenAI.Codex_2p2nqsd0c76g0!App'
        executablePath = $autoStoreV1
    })
    $script:mockStoreVersion = 'v2'
    $script:launchedApps = @()
    $storeLaunch = Invoke-CodexDesktopAction 'LaunchIfAbsent' '' $dataDir
    Expect $storeLaunch.status 'started' 'Store AppX binding survives version upgrade v1->v2'
    Expect $script:launchedApps[0].Executable $autoStoreV2 'Store AppX binding resolved upgraded v2 executable'
    Expect $script:launchedApps[0].Aumid 'OpenAI.Codex_2p2nqsd0c76g0!App' 'Store AppX binding kept official AUMID'

    $script:mockStoreVersion = 'none'
    $storeMissing = Invoke-CodexDesktopAction 'LaunchIfAbsent' '' $dataDir
    Expect $storeMissing.status 'binding-invalid' 'uninstalled bound Store package returns binding-invalid without fallback'
    Expect $storeMissing.reason 'bound-appx-missing' 'uninstalled bound Store package reason'

    # Test 6: Auto mode resumes normal discovery
    $script:mockStoreVersion = 'v2'
    Write-TestBinding ([ordered]@{ mode = 'auto' })
    $script:launchedApps = @()
    $autoLaunch = Invoke-CodexDesktopAction 'LaunchIfAbsent' '' $dataDir
    Expect $autoLaunch.status 'started' 'auto mode launches discovered Store package'
    Expect $script:launchedApps[0].Executable $autoStoreV2 'auto mode selects discovered Store package'
} finally {
    if (Test-Path -LiteralPath $bindingRoot) {
        Remove-Item -LiteralPath $bindingRoot -Recurse -Force -ErrorAction SilentlyContinue
    }
}

Write-Output 'Codex desktop detection, packaged activation, port fallback, restart identity and manual binding consumption passed.'
