[CmdletBinding()]
param()
$ErrorActionPreference = 'Stop'
if ($env:OS -ne 'Windows_NT') {
    Write-Output 'SKIP: desktop-bindings test requires the Windows .NET Framework compiler.'
    exit 0
}

$repo = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..\..')).Path
$net = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319'
$compiler = Join-Path $net 'csc.exe'
if (-not (Test-Path -LiteralPath $compiler -PathType Leaf)) {
    throw "Missing .NET Framework compiler: $compiler"
}

$tempBase = if ($env:AGENTRELAY_TEST_TEMP) {
    $env:AGENTRELAY_TEST_TEMP
} elseif (Test-Path -LiteralPath 'E:\') {
    'E:\temp\AgentRelay-Desktop-D834'
} else {
    [IO.Path]::GetTempPath()
}
$temporary = Join-Path $tempBase ('desktop-bindings-harness-' + [guid]::NewGuid().ToString('N'))
[void][IO.Directory]::CreateDirectory($temporary)
try {
    $program = Join-Path $temporary 'DesktopBindingsTest.exe'
    $sources = @(
        'windows\ClaudeConfig.cs',
        'windows\DesktopBindings.cs',
        'windows\tests\desktop-bindings.test.cs'
    ) | ForEach-Object { Join-Path $repo $_ }
    $arguments = @(
        '/nologo', '/codepage:65001', '/target:exe', '/platform:x64', '/warn:4',
        '/main:DesktopBindingsTestRunner',
        "/out:$program",
        "/reference:$(Join-Path $net 'System.Web.Extensions.dll')"
    ) + $sources
    & $compiler @arguments
    if ($LASTEXITCODE -ne 0) { throw 'DesktopBindings test compilation failed.' }
    & $program
    if ($LASTEXITCODE -ne 0) { throw "DesktopBindings tests failed with exit code $LASTEXITCODE." }
} finally {
    if (Test-Path -LiteralPath $temporary) {
        Remove-Item -LiteralPath $temporary -Recurse -Force -ErrorAction SilentlyContinue
    }
}
