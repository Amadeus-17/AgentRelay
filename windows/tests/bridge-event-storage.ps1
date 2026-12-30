param([string]$TempRoot = $env:TEMP)
$ErrorActionPreference = 'Stop'
$env:TEMP = [IO.Path]::GetFullPath($TempRoot)
$env:TMP = $env:TEMP
$net = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319'
$out = Join-Path $env:TEMP ('StorageTests-' + [guid]::NewGuid().ToString('N') + '.exe')
$src = Join-Path (Split-Path -Parent $PSScriptRoot) 'BridgeEventStorage.cs'
$tests = Join-Path $PSScriptRoot 'bridge-event-storage.test.cs'
& "$net\csc.exe" /nologo /target:exe /platform:x64 /codepage:65001 "/out:$out" "/reference:$net\System.Web.Extensions.dll" "/reference:$net\System.Windows.Forms.dll" $src $tests
if ($LASTEXITCODE) { throw 'Event storage test compilation failed.' }
& $out
if ($LASTEXITCODE) { throw 'Event storage tests failed.' }
