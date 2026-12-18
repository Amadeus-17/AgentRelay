$ErrorActionPreference = 'Stop'
if ($env:OS -ne 'Windows_NT') { Write-Output 'SKIP: actual Windows NTFS ACL semantics require Windows.'; exit 0 }
. (Join-Path $PSScriptRoot '../Protect-GatewayData.ps1') -DataDirectory 'C:\UnusedFixture'
$temporary = Join-Path ([IO.Path]::GetTempPath()) ('agentrelay-acl-test-' + [guid]::NewGuid().ToString('N'))
$profile = Join-Path $temporary 'gateway-data'
[void][IO.Directory]::CreateDirectory($profile)
try {
    [IO.File]::WriteAllText((Join-Path $profile 'auth.json'), '{"fixture":true}')
    [IO.File]::WriteAllText((Join-Path $profile 'session-secret'), 'synthetic-value')
    $parentBefore = (Get-Acl -LiteralPath $temporary).Sddl
    $result = Protect-AgentRelayData $profile
    if ($result.status -cne 'protected') { throw 'ACL protection failed.' }
    if ((Get-Acl -LiteralPath $temporary).Sddl -cne $parentBefore) { throw 'Parent directory ACL was changed.' }
    if ([IO.File]::ReadAllText((Join-Path $profile 'session-secret')) -cne 'synthetic-value') { throw 'Credential contents changed.' }
    [IO.File]::WriteAllText((Join-Path $profile 'phone-lan-identity.json'), '{"fixture":true}')
    $user = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    foreach ($file in @($profile,(Join-Path $profile 'auth.json'),(Join-Path $profile 'session-secret'),(Join-Path $profile 'phone-lan-identity.json'))) {
        $rules = @((Get-Acl -LiteralPath $file).GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier]))
        if ($rules.Count -ne 2 -or @($rules | Where-Object { $_.IdentityReference.Value -notin @($user,'S-1-5-18') }).Count) {
            throw 'An unexpected identity can access the protected profile.'
        }
    }
    if ((Protect-AgentRelayData $profile).changed -ne $false) { throw 'Private profile did not use the idempotent fast path.' }

    $unrelated = Join-Path $temporary 'unrelated-project'
    [void][IO.Directory]::CreateDirectory($unrelated)
    [IO.File]::WriteAllText((Join-Path $unrelated 'README.md'), 'preserve')
    $before = (Get-Acl -LiteralPath $unrelated).Sddl
    $refused = $false
    try { Protect-AgentRelayData $unrelated } catch { $refused = $true }
    if (-not $refused -or (Get-Acl -LiteralPath $unrelated).Sddl -cne $before) { throw 'Unrelated project permissions were changed.' }
    Write-Output 'PASS: current-user/SYSTEM profile and new-file ACLs, unchanged parent/contents, idempotence and unrelated-project rejection.'
} finally { Remove-Item -LiteralPath $temporary -Recurse -Force }
