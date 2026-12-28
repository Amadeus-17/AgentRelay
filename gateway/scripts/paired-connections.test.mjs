import { readFile } from 'node:fs/promises';
import { expect, it } from 'vitest';

const source = (name) => readFile(new URL('../' + name, import.meta.url), 'utf8');

it('uses only local service controls even with a legacy profile', async () => {
  const { scripts } = JSON.parse(await source('package.json'));
  expect(Object.keys(scripts).filter(k => k.startsWith('tunnel:'))).toEqual([]);
  for (const name of ['scripts/install-task-windows.ps1', 'scripts/remote-control-windows.ps1',
    'scripts/background-task-windows.mjs', 'desktop/manager-session.mjs',
    'desktop/repair-windows.ps1', 'desktop/stop-windows.ps1', 'desktop/renderer/main.tsx']) {
    expect(await source(name), name).not.toMatch(/cloudflared|ssh[-_]tunnel|tunnel-supervisor|CodexRemote(?:Domestic)?Tunnel/i);
  }
});

it('retains local-only administration and distinct phone HTTPS interfaces', async () => {
  const tray = await source('../windows/DeskDuoTray.cs');
  for (const [key, value] of Object.entries({
    HOST: '127.0.0.1', PORT: '4545', LAN_HOST: 'tailscale',
    LAN_PORT: '4546', PHONE_HTTPS_PORT: '4547', LAN_ALLOW_HTTP: '0'
  })) expect(tray).toContain('info.EnvironmentVariables["' + key + '"] = "' + value + '"');
});
