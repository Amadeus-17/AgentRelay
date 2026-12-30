import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  discoverDesktopDebugPorts,
  discoverMacosDesktopDebugPorts,
  discoverWindowsDesktopDebugPorts,
  parseMacosDesktopDiscovery,
  parseWindowsDesktopDebugPorts,
  parseWindowsDesktopDiscovery,
  readManualCodexBinding,
  validateManualCodexExecutablePath,
} from './desktop-debug-port.js';

const tempDirs: string[] = [];
function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrelay-debugport-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const environment = {
  ProgramFiles: 'C:\\Program Files',
  LOCALAPPDATA: 'C:\\Users\\Example\\AppData\\Local',
  SystemRoot: 'C:\\Windows'
};
const executable = 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1103.4239.0_x64__2p2nqsd0c76g0\\app\\ChatGPT.exe';

describe('Windows Desktop debug-port discovery', () => {
  it('extracts only loopback debug ports from trusted top-level Desktop processes', () => {
    expect(parseWindowsDesktopDebugPorts([
      { ProcessId: 10, ExecutablePath: executable,
        CommandLine: `"${executable}" --remote-debugging-port=4952`,
        CreationDate: '2026-11-08T14:16:23.381585Z' },
      { ProcessId: 11, ExecutablePath: executable,
        CommandLine: `"${executable}" --type=renderer --remote-debugging-port=6333`,
        CreationDate: '2026-11-08T14:17:23.381585Z' }
    ], environment)).toEqual([4952]);
  });

  it('supports explicit loopback addresses and rejects non-loopback or unsafe paths', () => {
    expect(parseWindowsDesktopDebugPorts([
      { ExecutablePath: executable,
        CommandLine: `"${executable}" --remote-debugging-address=127.0.0.1 --remote-debugging-port=4952` },
      { ExecutablePath: 'C:\\Temp\\ChatGPT.exe',
        CommandLine: '"C:\\Temp\\ChatGPT.exe" --remote-debugging-port=7000' },
      { ExecutablePath: executable,
        CommandLine: `"${executable}" --remote-debugging-address=0.0.0.0 --remote-debugging-port=7001` },
      { ExecutablePath: executable,
        CommandLine: `"${executable}" --remote-debugging-port=0` }
    ], environment)).toEqual([4952]);
  });

  it('deduplicates ports and prefers the newest process version', () => {
    expect(parseWindowsDesktopDebugPorts([
      { ExecutablePath: executable, CommandLine: `"${executable}" --remote-debugging-port=4952`,
        CreationDate: '/Date(1794146400000)/' },
      { ExecutablePath: executable, CommandLine: `"${executable}" --remote-debugging-port=6333`,
        CreationDate: '2026-11-08T15:00:00Z' },
      { ExecutablePath: executable, CommandLine: `"${executable}" --remote-debugging-port=4952`,
        CreationDate: '2026-11-08T13:00:00Z' }
    ], environment)).toEqual([6333, 4952]);
  });

  it('fails closed for malformed output and only runs discovery on Windows', async () => {
    expect(parseWindowsDesktopDiscovery('{broken', environment)).toEqual([]);
    const execute = vi.fn();
    expect(await discoverWindowsDesktopDebugPorts({ platform: 'darwin', environment, execute })).toEqual([]);
    expect(execute).not.toHaveBeenCalled();
  });

  it('uses a fixed PowerShell path and parses the bounded process response', async () => {
    const output = JSON.stringify([{ ExecutablePath: executable,
      CommandLine: `"${executable}" --remote-debugging-port=4952` }]);
    const execute = vi.fn(async () => output);
    expect(await discoverWindowsDesktopDebugPorts({ platform: 'win32', environment, execute }))
      .toEqual([4952]);
    expect(execute).toHaveBeenCalledWith(
      'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
      expect.arrayContaining(['-NoProfile', '-NonInteractive', '-Command'])
    );
  });

  it('accepts and prioritizes a verified manually bound Codex Desktop in a custom directory (including spaces & Chinese chars)', async () => {
    const dataDir = makeTempDir();
    const customExe = 'D:\\自定义 目录\\Codex App\\ChatGPT.exe';
    fs.writeFileSync(path.join(dataDir, 'desktop-bindings.json'), JSON.stringify({
      version: 1,
      codex: {
        mode: 'manual',
        kind: 'exe',
        executablePath: customExe,
      },
    }), 'utf8');

    expect(readManualCodexBinding(dataDir)).toEqual({ kind: 'exe', executablePath: customExe });

    const output = JSON.stringify([
      {
        ProcessId: 10,
        ExecutablePath: executable,
        CommandLine: `"${executable}" --remote-debugging-port=4952`,
        CreationDate: '2026-12-29T11:00:00Z',
        BoundVerified: false,
      },
      {
        ProcessId: 20,
        ExecutablePath: customExe,
        CommandLine: `"${customExe}" --remote-debugging-port=5123`,
        CreationDate: '2026-12-29T10:00:00Z',
        BoundVerified: true,
        IsReparsePoint: false,
        SignatureStatus: 'Valid',
        SignerSubject: 'CN="OpenAI OpCo, LLC", O="OpenAI OpCo, LLC", L=San Francisco, S=California, C=US',
        ProductName: 'Codex',
      },
    ]);

    const execute = vi.fn(async (_file: string, args: string[]) => {
      // Ensure bound path is base64-encoded (no raw string interpolation) and checks Authenticode + ReparsePoint + ProductName
      const command = args[args.length - 1] ?? '';
      expect(command).toContain('FromBase64String');
      expect(command).toContain('Get-AuthenticodeSignature');
      expect(command).toContain('ReparsePoint');
      expect(command).toContain('ProductName');
      expect(command).not.toContain(customExe);
      return output;
    });

    // Verified bound custom process takes priority even if older than default WindowsApps process!
    expect(await discoverWindowsDesktopDebugPorts({ platform: 'win32', environment, dataDir, execute }))
      .toEqual([5123, 4952]);
  });

  it('rejects unsigned, untrusted-publisher, reparse-point, CLI-binary, and UNC custom bound paths', async () => {
    const dataDir = makeTempDir();
    const customExe = 'D:\\Apps\\Codex\\ChatGPT.exe';
    fs.writeFileSync(path.join(dataDir, 'desktop-bindings.json'), JSON.stringify({
      version: 1,
      codex: { mode: 'manual', kind: 'exe', executablePath: customExe },
    }), 'utf8');

    const boundTarget = readManualCodexBinding(dataDir)!;

    // 1. Unsigned
    expect(parseWindowsDesktopDebugPorts([{
      ExecutablePath: customExe,
      CommandLine: `"${customExe}" --remote-debugging-port=5001`,
      BoundVerified: false,
      IsReparsePoint: false,
      SignatureStatus: 'NotSigned',
      SignerSubject: '',
      ProductName: 'Codex',
    }], environment, boundTarget)).toEqual([]);

    // 2. Spoofed / untrusted publisher (even if BoundVerified were somehow true)
    expect(parseWindowsDesktopDebugPorts([{
      ExecutablePath: customExe,
      CommandLine: `"${customExe}" --remote-debugging-port=5002`,
      BoundVerified: true,
      IsReparsePoint: false,
      SignatureStatus: 'Valid',
      SignerSubject: 'CN=Evil Corp, OU=OpenAI, C=US',
      ProductName: 'Codex',
    }], environment, boundTarget)).toEqual([]);

    // 3. Reparse point / symlink
    expect(parseWindowsDesktopDebugPorts([{
      ExecutablePath: customExe,
      CommandLine: `"${customExe}" --remote-debugging-port=5003`,
      BoundVerified: true,
      IsReparsePoint: true,
      SignatureStatus: 'Valid',
      SignerSubject: 'CN="OpenAI, L.L.C.", O="OpenAI, L.L.C."',
      ProductName: 'Codex',
    }], environment, boundTarget)).toEqual([]);

    // 4. CLI binary (missing Desktop ProductName or marked CLI)
    expect(parseWindowsDesktopDebugPorts([{
      ExecutablePath: customExe,
      CommandLine: `"${customExe}" --remote-debugging-port=5004`,
      BoundVerified: true,
      IsReparsePoint: false,
      SignatureStatus: 'Valid',
      SignerSubject: 'CN="OpenAI OpCo, LLC", O="OpenAI OpCo, LLC"',
      ProductName: '',
    }, {
      ExecutablePath: customExe,
      CommandLine: `"${customExe}" --remote-debugging-port=5005`,
      BoundVerified: true,
      IsReparsePoint: false,
      SignatureStatus: 'Valid',
      SignerSubject: 'CN="OpenAI OpCo, LLC", O="OpenAI OpCo, LLC"',
      ProductName: 'Codex CLI',
    }], environment, boundTarget)).toEqual([]);

    // 5. Rejects resources\codex.exe CLI path, UNC path, relative path, and shell metacharacters upfront
    expect(validateManualCodexExecutablePath('D:\\Apps\\Codex\\resources\\codex.exe')).toBeUndefined();
    expect(validateManualCodexExecutablePath('\\\\server\\share\\ChatGPT.exe')).toBeUndefined();
    expect(validateManualCodexExecutablePath('relative\\ChatGPT.exe')).toBeUndefined();
    expect(validateManualCodexExecutablePath('D:\\Apps\\Codex\\ChatGPT.exe; calc.exe')).toBeUndefined();
    expect(validateManualCodexExecutablePath('D:\\Apps\\Codex\\NotCodex.exe')).toBeUndefined();
    expect(validateManualCodexExecutablePath('D:\\Apps\\Codex\\ChatGPT.exe')).toBe('D:\\Apps\\Codex\\ChatGPT.exe');

    // 6. Default roots also reject resources\codex.exe CLI!
    const storeCli = 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1103.4239.0_x64__2p2nqsd0c76g0\\app\\resources\\codex.exe';
    expect(parseWindowsDesktopDebugPorts([{
      ExecutablePath: storeCli,
      CommandLine: `"${storeCli}" --remote-debugging-port=5006`,
    }], environment)).toEqual([]);
  });

  it('prioritizes bound Store AppX package and leaves default roots unchanged when mode is auto', () => {
    const dataDir = makeTempDir();
    fs.writeFileSync(path.join(dataDir, 'desktop-bindings.json'), JSON.stringify({
      version: 1,
      codex: {
        mode: 'manual',
        kind: 'appx',
        packageFamilyName: 'OpenAI.Codex_2p2nqsd0c76g0',
      },
    }), 'utf8');
    const boundAppx = readManualCodexBinding(dataDir);
    expect(boundAppx).toEqual({ kind: 'appx', packageFamilyName: 'OpenAI.Codex_2p2nqsd0c76g0' });

    const standalone = 'C:\\Users\\Example\\AppData\\Local\\Programs\\Codex\\ChatGPT.exe';
    expect(parseWindowsDesktopDebugPorts([
      {
        ExecutablePath: standalone,
        CommandLine: `"${standalone}" --remote-debugging-port=6100`,
        CreationDate: '2026-12-29T12:00:00Z',
      },
      {
        ExecutablePath: executable,
        CommandLine: `"${executable}" --remote-debugging-port=4952`,
        CreationDate: '2026-12-29T11:00:00Z',
      },
    ], environment, boundAppx)).toEqual([4952, 6100]);

    // Auto mode ignores executablePath and keeps default newest-first behavior
    fs.writeFileSync(path.join(dataDir, 'desktop-bindings.json'), JSON.stringify({
      version: 1,
      codex: { mode: 'auto', kind: 'exe', executablePath: 'D:\\Apps\\Codex\\ChatGPT.exe' },
    }), 'utf8');
    expect(readManualCodexBinding(dataDir)).toBeUndefined();
  });
});

describe('macOS Desktop debug-port discovery', () => {
  const environment = { HOME: '/Users/Example' };
  const executable = '/Applications/ChatGPT.app/Contents/MacOS/ChatGPT';

  it('extracts only loopback debug ports from trusted top-level Desktop processes', () => {
    const output = [
      ` 100 05:00 ${executable} --remote-debugging-port=4952`,
      ' 101 01:00 /tmp/ChatGPT --remote-debugging-port=6333',
      ` 102 02:00 ${executable} --remote-debugging-address=0.0.0.0 --remote-debugging-port=7001`,
      ` 103 03:00 ${executable} --type=renderer --remote-debugging-port=7333`,
      ` 104 04:00 ${executable} --remote-debugging-port=4952`
    ].join('\n');
    expect(parseMacosDesktopDiscovery(output, environment)).toEqual([4952]);
  });

  it('supports home Applications paths with spaces and orders newest processes first', () => {
    const home = '/Users/Example User';
    const executable = `${home}/Applications/Codex.app/Contents/MacOS/Codex`;
    const output = [
      ` 200 01:00 ${executable} --remote-debugging-port=6333`,
      ` 201 00:30 ${executable} --remote-debugging-address=::1 --remote-debugging-port=4952`
    ].join('\n');
    expect(parseMacosDesktopDiscovery(output, { HOME: home })).toEqual([4952, 6333]);
  });

  it('fails closed for malformed lines and untrusted executable names', () => {
    expect(parseMacosDesktopDiscovery([
      'not a process line',
      ' 300 00:01 /Applications/ChatGPT.app/Contents/MacOS/Helper --remote-debugging-port=7000',
      ` 301 nope ${executable} --remote-debugging-port=7001`,
      ` 302 00:02 ${executable} --remote-debugging-port=0`
    ].join('\n'), environment)).toEqual([]);
  });

  it('uses fixed /bin/ps discovery on macOS and dispatches by platform', async () => {
    const output = ` 400 00:10 ${executable} --remote-debugging-port=4952\n`;
    const execute = vi.fn(async () => output);
    expect(await discoverMacosDesktopDebugPorts({ platform: 'darwin', environment, execute })).toEqual([4952]);
    expect(execute).toHaveBeenCalledWith('/bin/ps', ['-axo', 'pid=,etime=,command=']);
    expect(await discoverDesktopDebugPorts({ platform: 'linux', environment, execute })).toEqual([]);
    expect(execute).toHaveBeenCalledTimes(1);
  });
});
