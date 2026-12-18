$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'windows-setup.ps1')

function Test-Equal($Actual,$Expected,[string]$Label) {
    if ($Actual -cne $Expected) { throw "Verification failed for $Label." }
}

$root = Join-Path ([IO.Path]::GetTempPath()) ('deskduo-installed-test-' + [guid]::NewGuid().ToString('N'))
$local = Join-Path $root 'localappdata'
$app = Join-Path $root 'fake-app'
$fixtureWorkspace = Join-Path $root "fake user's workspace"
$state = Join-Path $local 'DeskDuo\AntigravityBridge'
$gatewayHarness = Join-Path $root 'runtime'
foreach ($dir in @((Join-Path $app 'projects'),(Join-Path $fixtureWorkspace '.agents'),$local,$gatewayHarness)) {
    [void][IO.Directory]::CreateDirectory($dir)
}
try {
    $id = [guid]::NewGuid().ToString('D')
    $otherId = [guid]::NewGuid().ToString('D')
    $config = Join-Path $app 'config.json'
    $project = Join-Path $app ("projects\$id.json")
    $hooks = Join-Path $fixtureWorkspace '.agents\hooks.json'
    $uri = 'file:///' + $fixtureWorkspace.Substring(0,1).ToLowerInvariant() + '%3A' + $fixtureWorkspace.Substring(2).Replace('\','/').Replace(' ','%20').Replace("'",'%27')
    $node = Join-Path $gatewayHarness 'node.exe'
    # The OS-lock coordinator is exercised with the real installed Node runtime.
    Copy-Item -LiteralPath (Get-Command node.exe -ErrorAction Stop).Source -Destination $node
    Bridge-Add $config ([ordered]@{ sidecars = [ordered]@{ prior = [ordered]@{ enabled = $true; projectId = $otherId } }; theme = 'preserved' })
    Bridge-Add $project ([ordered]@{ id = $id; name = 'Example'; projectResources = [ordered]@{ resources = @(@{folderUri = $uri}) } })
    Bridge-Add $hooks ([ordered]@{ original = [ordered]@{ SessionStart = @(@{type='command';command='fixture; never executed'}) } })
    $cfgBefore = [IO.File]::ReadAllText($config)
    $hooksBefore = [IO.File]::ReadAllText($hooks)

    $plan = Invoke-DeskDuoBridge Plan $app $state $id $fixtureWorkspace $node
    Test-Equal ($plan.project.workspace.ToLowerInvariant()) ([IO.Path]::GetFullPath($fixtureWorkspace).ToLowerInvariant()) 'the verified folder with spaces'
    Test-Equal (Test-Path -LiteralPath $state) $false 'Plan is read only'
    Test-Equal ([IO.File]::ReadAllText($config)) $cfgBefore 'unchanged host settings'
    Test-Equal ([IO.File]::ReadAllText($hooks)) $hooksBefore 'unchanged workspace settings'

    $blocked = $false
    try { [void](Invoke-DeskDuoBridge Plan $app $state $id $gatewayHarness $node) } catch { $blocked = $true }
    Test-Equal $blocked $true 'an unrelated workspace cannot enroll'

    $first = Invoke-DeskDuoBridge Enable $app $state $id $fixtureWorkspace $node
    Test-Equal $first.enabled $true 'the explicit Enable command'
    $owned = Bridge-Read (Join-Path $state 'registration.json')
    $stored = Bridge-Read $first.config
    $permit = Bridge-Read (Join-Path $state 'permit.json')
    Test-Equal $stored.mode 'installed' 'enrollment mode'
    Test-Equal $stored.enabledAt $permit.enabledAt 'consistent enrollment boundary'
    Test-Equal $permit.installationId $owned.installationId 'local permit ownership'
    Test-Equal (Bridge-Read $config).sidecars[$owned.sidecar].projectId $id 'Sidecar binds to the registered project'
    Test-Equal (Bridge-Read $hooks).original.SessionStart[0].command 'fixture; never executed' 'existing project hook survives'
    Test-Equal (Test-Path -LiteralPath (Join-Path $state 'runtime\bridge.mjs')) $true 'stable copied runtime'
    Bridge-Update $config Open { param($data) $data['other'] = 'new'; return $true }
    Bridge-Update $hooks Open { param($data) $data['another'] = @{}; return $true }
    [IO.File]::WriteAllText((Join-Path $state 'events.jsonl'),'prior owned history')
    $disabled = Invoke-DeskDuoBridge Disable $app $state
    Test-Equal $disabled.enabled $false 'fully disabled status'
    Test-Equal (Test-Path -LiteralPath (Join-Path $state 'permit.json')) $false 'permit revoked'
    Test-Equal (Test-Path -LiteralPath (Join-Path $state 'config.json')) $false 'default configuration removed'
    Test-Equal ((Bridge-Read $config).sidecars.Contains($owned.sidecar)) $false 'only owned Sidecar removed'
    Test-Equal (Bridge-Read $config).sidecars.prior.projectId $otherId 'prior Sidecar survives'
    Test-Equal (Bridge-Read $config).other 'new' 'concurrent host settings survive'
    Test-Equal ((Bridge-Read $hooks).Contains('another')) $true 'concurrent workspace settings survive'
    Test-Equal ((Bridge-Read $hooks).Contains('deskduo-antigravity')) $false 'only owned Hook removed'
    Test-Equal ([IO.File]::ReadAllText((Join-Path $state 'events.jsonl'))) 'prior owned history' 'durable history survives'

    $second = Invoke-DeskDuoBridge Enable $app $state $id $fixtureWorkspace $node
    $next = Bridge-Read $second.config
    if ($next.installationId -ceq $stored.installationId) { throw 'The new enrollment reused the old permit.' }
    $testRunner = (Get-Command node.exe -ErrorAction Stop).Source
    $testWorker = Join-Path $state 'runtime\bridge.mjs'
    $testChat = [guid]::NewGuid().ToString('D')
    $null = [IO.File]::WriteAllText((Join-Path $state 'events.jsonl'),'')
    $previousLocal = $env:LOCALAPPDATA
    try {
        $env:LOCALAPPDATA = $local
        $firstHook = Bridge-Json ([ordered]@{ conversationId = $testChat; invocationNum = 0
            workspacePaths = @($fixtureWorkspace); hookEventName = 'PreInvocation' })
        $null = $firstHook | & $testRunner $testWorker hook $second.config PreInvocation
        if ($LASTEXITCODE -ne 0) { throw 'The packaged bridge could not run its hook.' }
        $record = Get-Content -LiteralPath (Join-Path $state 'events.jsonl') -Tail 1 | ConvertFrom-Json
        Test-Equal $record.kind 'started' 'installed worker project detection'
        Test-Equal $record.conversationId $testChat 'installed worker conversation'

        $oldOp = [guid]::NewGuid().ToString('D')
        Bridge-Add (Join-Path $state ("requests\$oldOp.json")) ([ordered]@{
            opId = $oldOp; conversationId = $testChat; mode = 'steer'; revision = $record.id
            text = 'A pending operation from before the new enrollment.'
            createdAt = [DateTime]::UtcNow.AddMinutes(-1).ToString('o')
            expiresAt = [DateTime]::UtcNow.AddMinutes(1).ToString('o')
        })
        $secondHook = $firstHook.Replace('"invocationNum":0','"invocationNum":1')
        $steer = $secondHook | & $testRunner $testWorker hook $second.config PreInvocation
        Test-Equal (($steer | ConvertFrom-Json).injectSteps) $null 'old operations cannot be revived'
        Test-Equal (Test-Path -LiteralPath (Join-Path $state ("claims\$oldOp"))) $false 'old persisted receipt untouched'
    } finally { $env:LOCALAPPDATA = $previousLocal }
    $globalHooks = Join-Path $app 'hooks.json'
    Bridge-Add $globalHooks ([ordered]@{ priorGlobal = [ordered]@{ enabled = $true; SessionStart = @(@{type='command';command='global prior fixture'}) } })
    $globalPlan = Invoke-DeskDuoBridge Plan $app $state -GlobalScope
    Test-Equal $globalPlan.scope 'global' 'global plan'
    Test-Equal (Bridge-Status $state).scope 'project' 'planning does not migrate'
    $migration = Invoke-DeskDuoBridge Enable $app $state -Node $node -GlobalScope
    Test-Equal $migration.scope 'global' 'owned legacy project migration'
    Test-Equal $migration.enabled $true 'global permit enabled'
    Test-Equal ((Bridge-Read $hooks).Contains('deskduo-antigravity')) $false 'legacy workspace Hook removed on upgrade'
    Test-Equal ((Bridge-Read $hooks).Contains('original')) $true 'workspace Hook remains'
    $globalOwner = Bridge-Read (Join-Path $state 'registration.json')
    Test-Equal (((Bridge-Read $config).sidecars[$globalOwner.sidecar]).Contains('projectId')) $false 'global Sidecar has no project binding'
    Test-Equal ((Bridge-Read $globalHooks).Contains('deskduo-antigravity')) $true 'one global Hook'
    Test-Equal (Bridge-Read $globalHooks).priorGlobal.SessionStart[0].command 'global prior fixture' 'prior global Hook survives'
    Test-Equal (Invoke-DeskDuoBridge Enable $app $state -Node $node -GlobalScope).changed $false 'global Enable idempotent'

    $preserved = @($config,$globalHooks,$migration.config,(Join-Path $state 'permit.json'),(Join-Path $state 'events.jsonl'))
    $beforeRefresh = @($preserved | ForEach-Object { (Get-FileHash -LiteralPath $_).Hash }) -join ','
    Add-Content -LiteralPath $testWorker -Value '// synthetic earlier runtime generation'
    $workerBefore = (Get-FileHash -LiteralPath $testWorker).Hash
    $busyClaim = [guid]::NewGuid().ToString('D')
    [IO.File]::WriteAllText((Join-Path $state ('claims\' + $busyClaim)),'')
    $deferred = Invoke-DeskDuoBridge Refresh $app $state -Node $node -GlobalScope
    Test-Equal $deferred.pending $true 'refresh defers when a claimed operation may still be in flight'
    Test-Equal (Get-FileHash -LiteralPath $testWorker).Hash $workerBefore 'deferred refresh does not activate a launcher'
    [IO.File]::WriteAllText((Join-Path $state ('receipts\' + $busyClaim + '.json')),'{}')
    $refreshed = Invoke-DeskDuoBridge Refresh $app $state -Node $node -GlobalScope
    Test-Equal $refreshed.changed $true 'runtime launcher refreshed'
    Test-Equal $refreshed.enabled $true 'existing enrollment stays enabled'
    Test-Equal (@($preserved | ForEach-Object { (Get-FileHash -LiteralPath $_).Hash }) -join ',') $beforeRefresh 'refresh preserves configuration, permit and event journal bytes'
    Test-Equal (Invoke-DeskDuoBridge Refresh $app $state -Node $node -GlobalScope).changed $false 'idempotent runtime refresh'

    $legacyCommand = 'cmd.exe /d /v:off /c call "{0}" "{1}" hook "{2}" PreInvocation' -f $testRunner,$testWorker,$migration.config
    $oldHooks = Bridge-Read $globalHooks
    $oldHooks = $oldHooks['deskduo-antigravity']
    $oldHooks['PreInvocation'][0]['command'] = $legacyCommand
    Bridge-Update $globalHooks Open { param($data) $data['deskduo-antigravity'] = $oldHooks; return $true }
    Bridge-Update (Join-Path $state 'registration.json') Open { param($data) $data['hooks'] = $oldHooks; return $true }
    Test-Equal (Invoke-DeskDuoBridge Refresh $app $state -Node $node -GlobalScope).changed $true 'existing global Hook command migrated'
    $migrated = (Bridge-Read $globalHooks)['deskduo-antigravity']
    Test-Equal (Bridge-Json $migrated) (Bridge-Json (Bridge-Hooks $node $testWorker $migration.config)) 'migration installs the new command'
    Test-Equal (Bridge-Json $migrated) (Bridge-Json ((Bridge-Read (Join-Path $state 'registration.json'))['hooks'])) 'registration tracks migrated Hook'
    Test-Equal (Bridge-Read $globalHooks).priorGlobal.SessionStart[0].command 'global prior fixture' 'migration leaves unrelated Hooks intact'
    Test-Equal (Invoke-DeskDuoBridge Refresh $app $state -Node $node -GlobalScope).changed $false 'Hook command migration is idempotent'

    $previousProfile = $env:USERPROFILE
    try {
        $env:LOCALAPPDATA = $local
        $env:USERPROFILE = $root
        $chatA = [guid]::NewGuid().ToString('D')
        $chatB = [guid]::NewGuid().ToString('D')
        $chatC = [guid]::NewGuid().ToString('D')
        $otherApp = Join-Path $root ('.gemini\antigravity-cli\brain\' + $chatC + '\.system_generated\logs\transcript.jsonl')
        $secondPath = Join-Path $root ('.gemini\antigravity\brain\' + $chatB + '\.system_generated\logs\transcript.jsonl')
        $secondUri = 'file:///' + $secondPath[0] + '%3A' + $secondPath.Substring(2).Replace('\','/').Replace(' ','%20')
        $samples = @(
            @{ id = $chatA; transcript = "~/.gemini/antigravity/brain/$chatA/.system_generated/logs/transcript.jsonl"; workspaces = @($fixtureWorkspace) },
            @{ id = $chatB; transcript = $secondUri; workspaces = @($gatewayHarness,$fixtureWorkspace) },
            @{ id = $chatC; transcript = $otherApp; workspaces = @() }
        )
        foreach ($sample in $samples) {
            $msg = Bridge-Json ([ordered]@{ conversationId = $sample.id; invocationNum = 0
                workspacePaths = $sample.workspaces; transcriptPath = $sample.transcript; hookEventName = 'PreInvocation' })
            $null = $msg | & $testRunner $testWorker hook $migration.config PreInvocation
            if ($LASTEXITCODE -ne 0) { throw 'The packaged bridge could not run its global hook.' }
        }
        $shellCase = Join-Path $root 'shell-case.json'
        $shellRunner = Join-Path $root 'hook-shell.cjs'
        [IO.File]::WriteAllText($shellRunner, @'
const { spawnSync } = require('node:child_process');
const { readFileSync } = require('node:fs');
const { command, payload } = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const run = spawnSync(process.env.ComSpec, ['/d', '/c', command], { input: JSON.stringify(payload), encoding: 'utf8', timeout: 5000 });
console.log(JSON.stringify({ status: run.status, stdout: run.stdout.trim() }));
'@)
        $shellChat = [guid]::NewGuid().ToString('D')
        $payload = [ordered]@{ conversationId = $shellChat; invocationNum = 0
            transcriptPath = "~/.gemini/antigravity/brain/$shellChat/.system_generated/logs/transcript.jsonl"; lastUserInput = '中文' }
        [IO.File]::WriteAllText($shellCase,(Bridge-Json @{command=$legacyCommand;payload=$payload}),$script:Utf8)
        $failed = & $testRunner $shellRunner $shellCase | ConvertFrom-Json
        Test-Equal $failed.status 1 'old nested command fails under Win32 CMD argument quoting'
        $actualHooks = Bridge-Hooks $testRunner $testWorker $migration.config
        foreach ($eventName in @('PreInvocation','PreToolUse','Stop')) {
            $payload['hookEventName'] = $eventName
            if ($eventName -eq 'Stop') { $payload['fullyIdle'] = $true }
            $handler = if ($eventName -eq 'PreToolUse') { $actualHooks[$eventName][0].hooks[0] } else { $actualHooks[$eventName][0] }
            [IO.File]::WriteAllText($shellCase,(Bridge-Json @{command=$handler.command;payload=$payload}),$script:Utf8)
            $run = & $testRunner $shellRunner $shellCase | ConvertFrom-Json
            Test-Equal $run.status 0 ('Windows outer shell launches ' + $eventName)
            Test-Equal ($null -ne ($run.stdout | ConvertFrom-Json)) $true ('Windows hook has JSON output ' + $eventName)
        }
        $events = @(Get-Content -LiteralPath (Join-Path $state 'events.jsonl') | ForEach-Object { ConvertFrom-Json $_ })
        Test-Equal @($events | Where-Object conversationId -eq $chatA).Count 1 'global Hook accepts first workspace'
        Test-Equal @($events | Where-Object conversationId -eq $chatB).Count 1 'global Hook accepts multiple workspaces and file URI'
        Test-Equal @($events | Where-Object conversationId -eq $chatC).Count 0 'global Hook ignores CLI conversation'
        Test-Equal ((@($events | Where-Object conversationId -eq $shellChat).kind) -join ',') 'started,tool,stopped' 'configured global shell routes all three events once'
    } finally { $env:LOCALAPPDATA = $previousLocal; $env:USERPROFILE = $previousProfile }

    Bridge-Update $globalHooks Open { param($data) $data['duringGlobal'] = @{}; return $true }
    Bridge-Update $config Open {
        param($data)
        $data['sidecars'][$globalOwner.sidecar]['projectId'] = [guid]::NewGuid().ToString('D')
        $data['sidecars'][$globalOwner.sidecar]['schemaVersion'] = 1
        return $true
    }
    $end = Invoke-DeskDuoBridge Disable $app $state -GlobalScope
    Test-Equal $end.enabled $false 'global Disable revokes permit'
    Test-Equal $end.scope $null 'global scope cleared'
    Test-Equal ((Bridge-Read $config).sidecars.Contains($globalOwner.sidecar)) $false 'host-normalized Sidecar removed'
    Test-Equal ((Bridge-Read $globalHooks).Contains('deskduo-antigravity')) $false 'only owned global Hook removed'
    Test-Equal ((Bridge-Read $globalHooks).Contains('duringGlobal')) $true 'concurrent global edits survive'
    Test-Equal (Bridge-Read $globalHooks).priorGlobal.SessionStart[0].command 'global prior fixture' 'original global Hooks preserved'
    Test-Equal (Invoke-DeskDuoBridge Disable $app $state -GlobalScope).changed $false 'global Disable idempotent'
    Test-Equal (Invoke-DeskDuoBridge Refresh $app $state -Node $node -GlobalScope).enabled $false 'refresh never enables a disabled enrollment'
    Write-Output 'Windows enrollment mock passed. Read-only Plan, global migration, Desktop-only Hooks, cleanup, and replay prevention.'
} finally {
    $resolved = (Resolve-Path -LiteralPath $root).Path
    $tempParent = (Resolve-Path -LiteralPath ([IO.Path]::GetTempPath())).Path.TrimEnd([char]'\')
    if ((Split-Path -Leaf $resolved) -match '^deskduo-installed-test-[0-9a-f]{32}$' -and (Split-Path -Parent $resolved) -eq $tempParent) {
        Remove-Item -LiteralPath $resolved -Recurse -Force
    }
}

