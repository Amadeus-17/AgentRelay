import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from '../gateway/dist-server/server/config.js';

// Read exactly the same dotenv-aware DATA_DIR as the gateway. Do not replace
// the owner's configured profile with a different directory from a cmd script.
if (process.platform !== 'win32') throw new Error('This launcher requires Windows.');
const system = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows';
if (!/^[A-Za-z]:[\\/]/.test(system)) throw new Error('Windows system directory is invalid.');
const helper = fileURLToPath(new URL('./Protect-GatewayData.ps1', import.meta.url));
try {
  execFileSync(path.join(system, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', helper, '-DataDirectory', config.dataDir],
    { cwd: path.dirname(helper), stdio: 'inherit', windowsHide: true, timeout: 60_000 });
} catch { process.exitCode = 1; }
