"""Rehearse the Windows handoff with a synthetic profile. No user installation or registry edits."""
import argparse
import base64
import contextlib
import hashlib
import http.client
import json
import os
from pathlib import Path
import secrets
import shutil
import socket
import subprocess
import tempfile
import time
from urllib.error import HTTPError, URLError
from urllib.request import ProxyHandler, Request, build_opener

ROOT = Path(__file__).resolve().parents[2]
FLAGS = subprocess.CREATE_NO_WINDOW
HTTP = build_opener(ProxyHandler({}))


def run(argv, **kwargs):
    return subprocess.run(argv, capture_output=True, check=True, creationflags=FLAGS, timeout=150, **kwargs)


def extract(extractor, installer, output):
    output.mkdir()
    run([extractor, 'x', '-y', '-o' + str(output), installer, 'DeskDuo.exe', 'gateway', 'runtime', 'managed-gateway.mjs'])
    run([output / 'DeskDuo.exe', '--check'])


def available_port():
    with socket.socket() as s:
        s.bind(('127.0.0.1', 0))
        return s.getsockname()[1]


def request(base, path, body=None, headers=None):
    data = json.dumps(body).encode() if body is not None else None
    req = Request(base + path, data=data, headers={**({'Content-Type': 'application/json'} if data else {}), **(headers or {})})
    try:
        with HTTP.open(req, timeout=5) as res:
            return res.status, res.headers, json.load(res)
    except HTTPError as err:
        return err.code, err.headers, {}


# Both gateway processes use loopback and no desktop transport for this auth-only rehearsal.
ISOLATION = """
import { registerHooks } from 'node:module';
registerHooks({load(url, context, next) {
  if (url.endsWith('/desktop-debug-port.js')) return {shortCircuit:true,format:'module',
    source:'export async function discoverDesktopDebugPorts(){return []}'};
  if (url.endsWith('/tailnet-listener.js')) {
    return {shortCircuit:true,format:'module',source:
      "export function isTailnetIPv4(){return false} " +
      "export function tailnetListener(){return {status:()=>({ready:true,urls:['http://fixture.example.ts.net:4546'],label:'test'}),owns:()=>false,close:async()=>{}}}"};
  }
  return next(url, context);
}});
"""


@contextlib.contextmanager
def gateway(payload, cwd, profile, isolation, base_port, phone_port):
    base = f'http://127.0.0.1:{base_port}'
    isolated_env = {k: v for k, v in os.environ.items() if k not in {'DATA_DIR', 'CODEX_REMOTE_PASSWORD'}}
    isolated_env.update(HOST='127.0.0.1', PORT=str(base_port), LAN_HOST='tailscale',
                        LAN_PORT=str(phone_port), LAN_ALLOW_HTTP='1', PUBLIC_ORIGIN='', PUBLIC_ORIGINS='',
                        CODEX_DESKTOP_DEBUG_PORT='65532', DESKDUO_NO_UPSTREAM_UPDATES='1')
    entry = payload / 'gateway/dist-server/server/index.js'
    if profile is not None:
        isolated_env['DATA_DIR'] = str(profile)
        entry = payload / 'managed-gateway.mjs'
    proc = subprocess.Popen([payload / 'runtime/node.exe', '--import', isolation.as_uri(), entry],
                            cwd=cwd, env=isolated_env, stdin=subprocess.PIPE, stdout=subprocess.DEVNULL,
                            stderr=subprocess.DEVNULL, creationflags=FLAGS)
    try:
        for _ in range(50):
            if proc.poll() is not None:
                raise RuntimeError('Isolated gateway exited before opening the QA port.')
            try:
                if request(base, '/health')[0] == 200:
                    break
            except URLError:
                pass
            time.sleep(.2)
        else:
            raise RuntimeError('Isolated gateway failed to start.')
        yield base
    finally:
        if proc.poll() is None:
            if profile is None:
                proc.terminate()
            else:
                proc.stdin.write(b'stop\n')
                proc.stdin.flush()
            proc.wait(timeout=10)
        proc.stdin.close()


def resolve_as_installed_tray(payload):
    shell = Path(os.environ['WINDIR']) / 'System32/WindowsPowerShell/v1.0/powershell.exe'
    command = """
$ErrorActionPreference='Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$program = Join-Path $env:DESKDUO_TEST_PAYLOAD 'DeskDuo.exe'
$assembly = [Reflection.Assembly]::LoadFrom($program)
$type = $assembly.GetType('TrayManager', $true)
$method = $type.GetMethod('ResolveGatewayDataDirectory', [Reflection.BindingFlags]'NonPublic,Static')
$method.Invoke($null, @($env:DESKDUO_TEST_PAYLOAD))
"""
    result = run([shell, '-NoProfile', '-NonInteractive', '-Command', command],
                 env={**os.environ, 'DESKDUO_TEST_PAYLOAD': str(payload)})
    return Path(result.stdout.decode('utf-8-sig').strip())


def check(args):
    with tempfile.TemporaryDirectory(prefix='deskduo-windows-handoff-') as temp:
        work = Path(temp)
        old = work / 'old-bin'
        payload = work / 'new-bin'
        extract(args.extractor, args.old, old)
        extract(args.extractor, args.new, payload)
        fixture = work / '原工程 with spaces'
        legacy = fixture / 'gateway'
        legacy.mkdir(parents=True)
        shutil.copyfile(ROOT / 'Start-DeskDuo.cmd', fixture / 'Start-DeskDuo.cmd')
        dist = fixture / 'dist'
        dist.mkdir()
        profile_exe = dist / 'profile-step.exe'
        run([args.makensis, '/V2', '/INPUTCHARSET', 'UTF8', '/DTEST_EXE=' + str(profile_exe),
             ROOT / 'windows/tests/profile-handoff.nsi'])
        isolation = work / 'isolated.mjs'
        isolation.write_text(ISOLATION, encoding='utf-8')
        password = secrets.token_urlsafe(30)
        install = secrets.token_urlsafe(32)
        port, lan = available_port(), available_port()
        while lan == port:
            lan = available_port()
        with gateway(old, legacy, None, isolation, port, lan) as base:
            origin = {'Origin': base}
            code, admin, _ = request(base, '/api/auth/setup', {'password': password}, origin)
            assert code == 200
            old_admin = admin['Set-Cookie'].split(';')[0]
            code, _, offer = request(base, '/deskduo/offer', {}, {**origin, 'Cookie': old_admin})
            assert code == 200
            pair_code = json.loads(offer['pairingText'])['code']
            code, pair, _ = request(base, '/api/app/pair', {'code': pair_code}, {'X-DeskDuo-Install': install})
            assert code == 200
            phone = pair['Set-Cookie'].split(';')[0]
            code, _, state = request(base, '/deskduo/state', headers={'Cookie': old_admin})
            assert code == 200
            old_devices = {item['id'] for item in state['devices']}
            assert len(old_devices) == 2
            code, _, spare = request(base, '/deskduo/offer', {}, {**origin, 'Cookie': old_admin})
            assert code == 200
            code, temporary, _ = request(base, '/api/app/pair', {'code': json.loads(spare['pairingText'])['code']},
                                         {'X-DeskDuo-Install': secrets.token_urlsafe(32)})
            assert code == 200
            revoked = temporary['Set-Cookie'].split(';')[0]
            current = request(base, '/deskduo/state', headers={'Cookie': old_admin})[2]['devices']
            spare_id, = {x['id'] for x in current} - old_devices
            assert request(base, '/deskduo/revoke', {'id': spare_id}, {**origin, 'Cookie': old_admin})[0] == 200
            assert Path(request(base, '/api/auth/status')[2]['authFile']) == legacy / 'data/auth.json'

        # Exercise the production installer profile functions without touching real shortcuts or uninstall keys.
        run([profile_exe, '/S', '/D=' + str(payload)])
        resolved = resolve_as_installed_tray(payload)
        assert resolved == legacy / 'data'
        moved = work / 'moved-installer.exe'
        shutil.copyfile(profile_exe, moved)
        run([moved, '/S', '/D=' + str(payload)])
        assert resolve_as_installed_tray(payload) == resolved

        with gateway(payload, payload / 'gateway', resolved, isolation, port, lan) as base:
            assert Path(request(base, '/api/auth/status')[2]['authFile']) == resolved / 'auth.json'
            assert request(base, '/deskduo/state')[0] == 401
            code, _, state = request(base, '/deskduo/state', headers={'Cookie': old_admin})
            assert code == 200 and {item['id'] for item in state['devices']} == old_devices
            assert request(base, '/api/auth/login', {'password': password}, {'Origin': base})[0] == 200
            assert request(base, '/api/auth/status', headers={'Cookie': phone})[2]['authenticated']
            assert not request(base, '/api/auth/status', headers={'Cookie': revoked})[2]['authenticated']
            with contextlib.closing(http.client.HTTPConnection('127.0.0.1', port, timeout=5)) as ws:
                ws.request('GET', '/ws', headers={'Upgrade': 'websocket', 'Connection': 'Upgrade',
                           'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': base64.b64encode(os.urandom(16)).decode(),
                           'Cookie': phone})
                assert ws.getresponse().status == 101
            code, renewed, _ = request(base, '/api/app/renew', {}, {'Cookie': phone})
            assert code == 200 and renewed['Set-Cookie'].split(';')[0] != phone
            assert not request(base, '/api/auth/status', headers={'Cookie': phone})[2]['authenticated']
        print('PASS: same Unicode data directory, password and admin session, device IDs, revoked device, phone WebSocket and renewal')
        with args.new.open('rb') as artifact:
            print('Installer SHA-256:', hashlib.file_digest(artifact, 'sha256').hexdigest())


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    for name in ('old', 'new', 'extractor', 'makensis'):
        parser.add_argument('--' + name, type=Path, required=True)
    check(parser.parse_args())
