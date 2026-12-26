# Reconnect an existing local USB lab. Does not install, restart, or reconfigure any gateway.
[CmdletBinding()]
param(
    [Parameter(Mandatory)][ValidatePattern('^/tmp/agentrelay-usb-[A-Za-z0-9_-]+$')][string] $LabDirectory,
    [Parameter(Mandatory)][string] $Distribution,
    [Parameter(Mandatory)][string] $LinuxUser,
    [string] $Serial,
    [string] $Adb = 'adb.exe',
    [switch] $Stop
)
$ErrorActionPreference = 'Stop'
$pkg = 'local.deskduo.app.desktoplab'
if (-not $Serial) {
    # The native Windows backend can omit the usb: column in 'devices -l'.
    # -d asks ADB for the single USB transport and rejects ambiguous devices.
    $Serial = (& $Adb -d get-serialno | Out-String).Trim()
    if ($LASTEXITCODE -ne 0 -or $Serial -notmatch '^[A-Za-z0-9_.-]+$' -or $Serial -eq 'unknown') {
        throw '请只连接一台 USB 调试手机，或指定 -Serial。'
    }
}
$wsl = @('-d', $Distribution, '-u', $LinuxUser, '--exec')
$read = @'
import json,os,sys,stat
from pathlib import Path
d=Path(sys.argv[1]); f=d/'connection.json'
if d.resolve()!=d or f.is_symlink() or not f.is_file() or f.stat().st_size>1024: sys.exit(2)
for p in (d,f):
    if p.stat().st_uid!=os.getuid() or p.stat().st_mode&0o077: sys.exit(2)
cfg=json.loads(f.read_bytes())
print(json.dumps({'port':cfg['port'],'secret':cfg['secret']}))
'@
$config = $read | & wsl.exe @wsl /usr/bin/python3 -B - $LabDirectory
if ($LASTEXITCODE -ne 0) { throw '实验服务不在线，需重新启动独立测试服务。' }
$session = $config | ConvertFrom-Json
$port = [int]$session.port
if ($port -lt 1 -or $port -gt 65535 -or $session.secret -cnotmatch '^[a-f0-9]{64}$') { throw '实验连接信息无效。' }
$remote = "localabstract:agentrelay.lab.$port"
$target = "tcp:$port"
$links = & $Adb -s $Serial reverse --list | Out-String
if ($Stop) {
    $shutdown = @'
import json,socket,sys
cfg=json.load(sys.stdin)
with socket.create_connection(('127.0.0.1',cfg['port']),4) as s:
    s.sendall((json.dumps(dict(secret=cfg['secret'],action='shutdown'))+'\n').encode())
    if json.loads(s.makefile('rb').readline()).get('ok')!=True: sys.exit(1)
'@
    $config | & wsl.exe @wsl /usr/bin/python3 -B -c $shutdown
    if ($LASTEXITCODE -ne 0) { throw '未确认实验服务关闭。' }
    if ($links.Contains("$remote $target")) { & $Adb -s $Serial reverse --remove $remote }
    '已结束 USB 实验服务。'
    return
}
if (-not $links.Contains("$remote $target")) {
    & $Adb -s $Serial reverse --no-rebind $remote $target
    if ($LASTEXITCODE -ne 0) { throw '未建立 USB 转发。' }
}
& $Adb -s $Serial shell run-as $pkg mkdir -p files
if ($LASTEXITCODE -ne 0) { throw '请先安装独立 Android 调试包。' }
$config | & $Adb -s $Serial shell -T run-as $pkg tee files/usb-lab.json | Out-Null
if ($LASTEXITCODE -ne 0) { throw '未能将临时连接信息写入实验版私有目录。' }
'已连接 USB 实验版。'
