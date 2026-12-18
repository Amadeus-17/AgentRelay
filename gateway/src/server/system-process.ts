import fs from 'node:fs';
import path from 'node:path';

export function windowsPowerShell(env = process.env): string {
  const root = env.SystemRoot || env.WINDIR || 'C:\\Windows';
  if (!/^[A-Za-z]:[\\/]/.test(root)) throw new Error('Windows system directory is invalid.');
  return path.win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

export function tailscaleExecutable(platform = process.platform, env = process.env): string | undefined {
  const candidates = platform === 'win32'
    ? [env.ProgramFiles || 'C:\\Program Files', env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)']
      .filter(root => /^[A-Za-z]:[\\/]/.test(root)).map(root => path.win32.join(root, 'Tailscale', 'tailscale.exe'))
    : ['/usr/bin/tailscale', '/usr/local/bin/tailscale', '/opt/homebrew/bin/tailscale', '/Applications/Tailscale.app/Contents/MacOS/Tailscale'];
  return candidates.find(candidate => { try { return fs.statSync(candidate).isFile(); } catch { return false; } });
}

/** Do not copy gateway dotenv secrets into an unrelated child. */
export function systemEnvironment(env = process.env): NodeJS.ProcessEnv {
  const allowed = /^(?:SystemRoot|WINDIR|ComSpec|PATH|PATHEXT|ProgramFiles|ProgramFiles\(x86\)|ProgramData|LOCALAPPDATA|APPDATA|USERPROFILE|USERNAME|USERDOMAIN|HOME|USER|LOGNAME|SHELL|TMP|TEMP|TMPDIR|LANG|LC_[A-Z_]+|TZ|TERM|COLORTERM|DISPLAY|WAYLAND_DISPLAY|XDG_RUNTIME_DIR|DBUS_SESSION_BUS_ADDRESS)$/i;
  return Object.fromEntries(Object.entries(env).filter(([key, value]) => allowed.test(key) && value !== undefined));
}
