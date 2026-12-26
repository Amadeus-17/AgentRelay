#!/usr/bin/env python3
"""Build a Windows x64 installer with Mono + NSIS, without executing Windows binaries.

The source and generated gateway must already pass their tests. This does not
claim Windows GUI/service acceptance or Authenticode signing. Requires Python 3,
Node/npm, Mono compiler, NSIS and the official extracted Windows Node runtime.
"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parents[1]
SOURCES = [
    'windows/DeskDuoTray.cs', 'windows/CodexRecoveryTray.cs', 'windows/ClaudeConfig.cs',
    'windows/ClaudeTray.cs', 'tools/antigravity/AntigravityTray.cs', 'tools/antigravity/AutoUpdateTray.cs',
]
ANTIGRAVITY = ['bridge.mjs', 'catalog.mjs', 'native-metadata.mjs', 'conversation-service.mjs',
               'desktop-controls.mjs', 'native-interactions.mjs', 'native-models.mjs','native-queue.mjs','loopback-fetch.mjs','bridge-lock.mjs',
               'MULTIGRAVITY-LICENSE.txt', 'windows-setup.ps1', 'README.md']


def sha256(file):
    with Path(file).open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def copy_file(source, target):
    target.parent.mkdir(parents=True, exist_ok=True)
    shutil.copy2(source, target)


def require_pe(file):
    with Path(file).open('rb') as stream:
        if stream.read(2) != b'MZ':
            raise ValueError(f'Expected Windows PE executable: {file.name}')
        stream.seek(0x3c)
        offset = int.from_bytes(stream.read(4), 'little')
        stream.seek(offset)
        if stream.read(4) != b'PE\0\0':
            raise ValueError(f'Invalid Windows PE executable: {file.name}')
        if int.from_bytes(stream.read(2), 'little') != 0x8664:
            raise ValueError(f'Expected Windows x64 executable: {file.name}')


def require_linux_node(file):
    with Path(file).open('rb') as stream:
        header = stream.read(20)
    if len(header) != 20 or header[:6] != b'\x7fELF\x02\x01' or int.from_bytes(header[18:20], 'little') != 62:
        raise ValueError('Bundled WSL Node must be an official Linux x64 ELF executable')


def build(args):
    if not re.fullmatch(r'\d+\.\d+\.\d+', args.version):
        raise ValueError('Version must be x.y.z')
    gateway = args.gateway.resolve()
    for rel in ['package.json', 'package-lock.json', 'dist/client/index.html', 'dist-server/server/index.js',
                'dist-server/server/providers/claude/index.js', 'dist-server/server/providers/claude/wsl-worker.js',
                'dist-server/server/providers/claude/login.js']:
        if not (gateway / rel).is_file():
            raise ValueError(f'Missing current gateway build: {rel}')
    node = args.node_runtime.resolve()
    require_pe(node / 'node.exe')
    if not (node / 'LICENSE').is_file():
        raise ValueError('Windows Node LICENSE is required')
    wsl_node = args.wsl_node_runtime.resolve() if args.wsl_node_runtime else None
    if wsl_node:
        require_linux_node(wsl_node / 'bin/node')
        if not (wsl_node / 'LICENSE').is_file():
            raise ValueError('Linux Node LICENSE is required')
    output = args.output.resolve() if args.output else ROOT / 'dist' / f'AgentRelay-Windows-{args.version}-x64.exe'
    output.parent.mkdir(parents=True, exist_ok=True)
    # A fresh isolated staging root excludes the user's profile, sources and test evidence.
    with tempfile.TemporaryDirectory(prefix='agentrelay-windows-package-') as temporary:
        work = Path(temporary)
        stage = work / 'payload'
        target = stage / 'gateway'
        target.mkdir(parents=True)
        for name in ['dist', 'dist-server']:
            shutil.copytree(gateway / name, target / name)
        for name in ['package.json', 'package-lock.json', 'LICENSE', 'THIRD_PARTY_NOTICES.md']:
            copy_file(gateway / name, target / name)
        for name in ['prepare-terminal.mjs', 'rotating-log.mjs', 'terminal-job-windows.ps1']:
            copy_file(ROOT / 'gateway/scripts' / name, target / 'scripts' / name)
        # Cross-building cannot run Windows native install hooks. node-pty ships
        # the Windows x64 N-API helpers; require them explicitly before packaging.
        subprocess.run([args.npm, 'ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'], cwd=target, check=True)
        pty = target / 'node_modules/node-pty/prebuilds/win32-x64'
        for name in ['conpty.node', 'conpty_console_list.node', 'pty.node', 'winpty.dll', 'winpty-agent.exe',
                     'conpty/conpty.dll', 'conpty/OpenConsole.exe']:
            require_pe(pty / name)
        for name in ['node.exe', 'LICENSE']:
            copy_file(node / name, stage / 'runtime' / name)
        if wsl_node:
            copy_file(wsl_node / 'bin/node', stage / 'runtime/wsl/node')
            copy_file(wsl_node / 'LICENSE', stage / 'runtime/wsl/LICENSE')
        copy_file(ROOT / 'windows/managed-gateway.mjs', stage / 'managed-gateway.mjs')
        for name in ANTIGRAVITY:
            copy_file(ROOT / 'tools/antigravity' / name, stage / 'tools/antigravity' / name)
        for name in ['AgentRelayUpdate.ps1', 'CodexDesktop.ps1', 'CodexDesktopTasks.mjs', 'Protect-GatewayData.ps1']:
            copy_file(ROOT / 'windows' / name, stage / 'tools/windows' / name)
        for name in ['configure.mjs', 'check-wsl.mjs', 'README.md']:
            copy_file(ROOT / 'tools/claude' / name, stage / 'tools/claude' / name)
        version_file = work / 'WindowsVersion.cs'
        version_file.write_text('using System.Reflection;\n' +
            '[assembly: AssemblyTitle("AgentRelay")]\n[assembly: AssemblyProduct("AgentRelay")]\n' +
            f'[assembly: AssemblyVersion("{args.version}.0")]\n' +
            f'[assembly: AssemblyFileVersion("{args.version}.0")]\n' +
            f'[assembly: AssemblyInformationalVersion("{args.version}")]\n', encoding='utf8')
        compiler = [args.mcs]
        if args.mcs.lower().endswith('.exe'):
            compiler = [args.mono]
            if args.mono_config:
                compiler += ['--config', str(args.mono_config.resolve())]
            compiler += [args.mcs]
        flags = ['-target:winexe', '-platform:x64', '-optimize+', f'-out:{stage / "DeskDuo.exe"}',
                 f'-win32icon:{ROOT / "docs/brand/agentrelay.ico"}', '-r:System.Windows.Forms',
                 '-r:System.Drawing', '-r:System.Web.Extensions']
        subprocess.run(compiler + flags + [str(ROOT / rel) for rel in SOURCES] + [str(version_file)], check=True)
        require_pe(stage / 'DeskDuo.exe')
        env = {**os.environ, 'DESKDUO_WINDOWS_OUT': str(output), 'DESKDUO_WINDOWS_STAGE': str(stage)}
        if args.nsis_dir:
            env['NSISDIR'] = str(args.nsis_dir.resolve())
        subprocess.run([args.makensis, '-V2', '-INPUTCHARSET', 'UTF8', f'-DDESKDUO_VERSION={args.version}',
                        str(ROOT / 'windows/DeskDuo.nsi')], env=env, check=True)
        checksum = sha256(output)
        output.with_suffix(output.suffix + '.sha256').write_text(f'{checksum}  {output.name}\n', encoding='ascii')
        files = {p.relative_to(stage).as_posix(): sha256(p) for p in stage.rglob('*') if p.is_file()}
        manifest = {
            'version': args.version,
            'gatewayVersion': json.loads((gateway / 'package.json').read_text())['version'],
            'buildPlatform': 'linux-cross-compile',
            'nativeWindowsRuntimeTested': False,
            'authenticodeSigned': False,
            'bundledWslNode': bool(wsl_node),
            'installer': {'file': output.name, 'sha256': checksum, 'bytes': output.stat().st_size},
            'sourceHashes': {rel: sha256(ROOT / rel) for rel in SOURCES},
            'gatewayLockSha256': sha256(gateway / 'package-lock.json'),
            'payloadFiles': files,
        }
        output.with_suffix('.manifest.json').write_text(json.dumps(manifest, indent=2, ensure_ascii=False) + '\n', encoding='utf8')
        print(json.dumps({'installer': str(output), 'sha256': checksum, 'bytes': output.stat().st_size,
                          'payloadFileCount': len(files)}, ensure_ascii=False), flush=True)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--gateway', type=Path, default=ROOT / 'gateway')
    parser.add_argument('--node-runtime', type=Path, required=True)
    parser.add_argument('--wsl-node-runtime', type=Path, help='Official extracted Linux x64 Node directory to bundle for WSL')
    parser.add_argument('--version', default='0.6.44')
    parser.add_argument('--output', type=Path)
    parser.add_argument('--mcs', default='mcs')
    parser.add_argument('--mono', default='mono')
    parser.add_argument('--mono-config', type=Path)
    parser.add_argument('--makensis', default='makensis')
    parser.add_argument('--nsis-dir', type=Path)
    parser.add_argument('--npm', default='npm')
    build(parser.parse_args())
