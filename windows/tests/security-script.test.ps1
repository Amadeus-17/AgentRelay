param([string]$Node = (Get-Command node -ErrorAction Stop).Source)
$ErrorActionPreference = 'Stop'
$repo = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '../..')).Path
. (Join-Path $repo 'tools/antigravity/windows-setup.ps1')
$temporary = Join-Path ([IO.Path]::GetTempPath()) ('agentrelay-script-security-' + [guid]::NewGuid().ToString('N'))
[void][IO.Directory]::CreateDirectory($temporary)
try {
    $quotes = [string][char]0x2018 + [char]0x2019 + [char]0x201a + [char]0x201b
    $worker = Join-Path $temporary ("worker user's " + $quotes + '.mjs')
    $config = Join-Path $temporary ("config user's " + $quotes + ' $(throw 99) & data.json')
    [IO.File]::WriteAllText($worker, 'process.stdout.write(JSON.stringify(process.argv.slice(2)))')
    foreach ($event in @('PreInvocation','PreToolUse','Stop')) {
        $encoded = Bridge-HookEncodedCommand $Node $worker $config $event
        $program = [Text.Encoding]::Unicode.GetString([Convert]::FromBase64String($encoded))
        $tokens = $null; $parseErrors = $null
        [void][Management.Automation.Language.Parser]::ParseInput($program, [ref]$tokens, [ref]$parseErrors)
        if ($parseErrors.Count) { throw 'Generated Hook program does not parse.' }
        # Execute the exact emitted EncodedCommand in a clean child. The fake
        # Node worker prints argv and never talks to a model or the network.
        $shell = [Diagnostics.Process]::GetCurrentProcess().MainModule.FileName
        $info = [Diagnostics.ProcessStartInfo]::new($shell)
        $info.Arguments = '-NoLogo -NoProfile -NonInteractive -EncodedCommand ' + $encoded
        $info.UseShellExecute = $false; $info.RedirectStandardOutput = $true; $info.RedirectStandardError = $true
        $child = [Diagnostics.Process]::Start($info)
        try {
            $output = $child.StandardOutput.ReadToEndAsync(); $errors = $child.StandardError.ReadToEndAsync()
            if (-not $child.WaitForExit(10000)) { $child.Kill(); throw 'Encoded Hook timed out.' }
            if ($child.ExitCode -ne 0) { throw ('Encoded Hook failed: ' + $errors.Result) }
            $received = $output.Result | ConvertFrom-Json
            if ($received.Count -ne 3 -or $received[0] -cne 'hook' -or $received[1] -cne $config -or $received[2] -cne $event) {
                throw 'Hook argument data was changed or interpreted as code.'
            }
        } finally { $child.Dispose() }
    }
    Write-Output 'PASS: all Hook events preserve apostrophes, four smart quotes and shell-looking path data.'

    . (Join-Path $repo 'windows/AgentRelayUpdate.ps1') -DistDirectory 'C:\SyntheticUnused'
    $script:UnexpectedExecution = 0
    function Start-Process { $script:UnexpectedExecution++; throw 'Unexpected updater execution.' }
    foreach ($mode in @('Check','Apply')) {
        $Action = $mode
        $refused = $false
        try { [void](Invoke-RelayUpdate) }
        catch { $refused = $_.Exception.Message -eq 'Only the private AgentRelay Updates directory is trusted.' }
        if (-not $refused) { throw 'An arbitrary update directory was accepted.' }
    }
    if ($script:UnexpectedExecution) { throw 'Updater executed an untrusted program.' }
    Write-Output 'PASS: Check and Apply refuse a directory outside the private inbox.'
} finally {
    [IO.Directory]::Delete($temporary, $true)
}
