import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createNetworkPolicy, phonePolicy } from './desktop-network.js';
import { allowedDeviceRequest, allowedDeviceRpc, deviceAccessStore } from './desktop-device-access.js';
import { activePaths, networkDiagnostics } from './network-diagnostics.js';
import { claudeProvider } from './providers/claude/index.js';
import { ClaudeError } from './providers/claude/state.js';

const temporary: string[] = [];
function fixture() {
  const directory = mkdtempSync(path.join(tmpdir(), 'agentrelay-network-'));
  temporary.push(directory);
  return { directory, lanConfigured: true, tailscaleConfigured: true, changed: vi.fn(), affected: vi.fn(() => 0) };
}
afterEach(() => {
  for (const directory of temporary.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe('desktop phone network policy', () => {
  it('does not start Claude, enumerate projects or fetch quota just to display connection status', async () => {
    const opts = fixture();
    const manager = { status: vi.fn(), list: vi.fn(), close: vi.fn() };
    const provider = claudeProvider({ dataDir: opts.directory, manager: manager as never });
    expect(await provider.connectionStatus()).toMatchObject({ status: 'unconfigured' });
    mkdirSync(path.join(opts.directory, 'claude'));
    writeFileSync(path.join(opts.directory, 'claude', 'config.json'), JSON.stringify({enabled:true,discoverProjects:true}));
    expect(await provider.connectionStatus()).toMatchObject({ status: 'starting' });
    expect(manager.status).not.toHaveBeenCalled();
    expect(manager.list).not.toHaveBeenCalled();
    provider.close();
  });
  it('retains verified Claude ready status past 15s for passive connectionStatus and resets immediately on disable, runtime switch, or 503', async () => {
    const opts = fixture();
    mkdirSync(path.join(opts.directory, 'claude'), { recursive: true });
    const configPath = path.join(opts.directory, 'claude', 'config.json');
    writeFileSync(configPath, JSON.stringify({ enabled: true, runtime: 'native' }));

    let nowMs = 1_700_000_000_000;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => nowMs);
    try {
      const manager = {
        status: vi.fn(async () => ({
          status: 'ready' as const,
          runtime: { kind: 'native' as const, label: '本机 CLI' },
          capabilities: { list: true, send: true },
        })),
        list: vi.fn(async () => ({ data: [], nextCursor: null })),
        close: vi.fn(),
      };
      const provider = claudeProvider({ dataDir: opts.directory, manager: manager as never });

      // 1. Cold unprobed connectionStatus stays 'starting' without probing manager.
      expect(await provider.connectionStatus()).toEqual({ status: 'starting', label: '已配置，连接待核实' });
      expect(manager.status).not.toHaveBeenCalled();
      expect(manager.list).not.toHaveBeenCalled();

      // 2. Active statusSnapshot marks ready; passive connectionStatus stays 'ready' past 15s (+60s).
      expect(await provider.statusSnapshot()).toMatchObject({ status: 'ready', label: '已就绪' });
      nowMs += 60_000;
      expect(await provider.connectionStatus()).toMatchObject({ status: 'ready', label: '已就绪' });
      expect(manager.status).toHaveBeenCalledTimes(1);

      // 3. Switching runtime in config immediately clears cache and returns 'starting'.
      writeFileSync(configPath, JSON.stringify({
        enabled: true,
        runtime: 'wsl',
        wsl: { distribution: 'Ubuntu', user: 'dev' },
        projects: [],
        defaultPermissionMode: 'default',
      }));
      expect(await provider.connectionStatus()).toEqual({ status: 'starting', label: '已配置，连接待核实' });

      // 4. Successful reads.list() refreshes cachedStatus to ready ('WSL 已就绪') and holds past 15s (+60s).
      await provider.reads.list(10);
      nowMs += 60_000;
      expect(await provider.connectionStatus()).toMatchObject({ status: 'ready', label: 'WSL 已就绪' });

      // 5. ClaudeError(503) clears cachedStatus back to 'starting'.
      manager.list.mockRejectedValueOnce(new ClaudeError(503, 'provider_unavailable', 'offline'));
      await expect(provider.reads.list(10)).rejects.toThrow('offline');
      expect(await provider.connectionStatus()).toEqual({ status: 'starting', label: '已配置，连接待核实' });

      // 6. Re-populate via reads.list(), then disable Claude -> immediately returns 'unconfigured'.
      await provider.reads.list(10);
      expect(await provider.connectionStatus()).toMatchObject({ status: 'ready', label: 'WSL 已就绪' });
      writeFileSync(configPath, JSON.stringify({ enabled: false, runtime: 'native' }));
      expect(await provider.connectionStatus()).toEqual({ status: 'unconfigured', label: '未启用' });

      provider.close();
    } finally {
      nowSpy.mockRestore();
    }
  });
  it('keeps existing ports by default, validates without saving, then persists and rejects stale apply', () => {
    const opts = fixture();
    const policy = createNetworkPolicy(opts);
    expect(policy.read()).toEqual({ revision: 1, lanEnabled: true, tailscaleEnabled: true, relayEnabled: false, preferred: 'auto', discoveryEnabled: true });
    const draft = { ...policy.read(), discoveryEnabled: false, preferred: 'tailscale' as const };
    expect(policy.change(draft, false)).toMatchObject({ ok: true, requiresConfirmation: false });
    expect(createNetworkPolicy(opts).read().discoveryEnabled).toBe(true);
    expect(opts.changed).not.toHaveBeenCalled();
    expect(policy.change(draft, true)).toMatchObject({ ok: true, network: { ...draft, revision: 2 } });
    expect(createNetworkPolicy(opts).read()).toEqual(policy.read());
    expect(policy.change(draft, true)).toMatchObject({ ok: false, code: 'revision_conflict' });
    expect(opts.changed).toHaveBeenCalledOnce();
    expect(opts.affected).not.toHaveBeenCalled();
    expect(phonePolicy(policy.read())).toEqual({ revision: 2, lanEnabled: true, tailscaleEnabled: true, relayEnabled: false, preferred: 'tailscale' });
  });
  it('supports relayEnabled and preferred relay with backward-compatible preferredV2 in phonePolicy', () => {
    const opts = fixture();
    const policy = createNetworkPolicy(opts);
    expect(policy.change({ ...policy.read(), preferred: 'relay' }, true)).toMatchObject({ ok: false, code: 'invalid_request' });
    const enabled = policy.change({ ...policy.read(), relayEnabled: true, preferred: 'relay' }, true);
    expect(enabled).toMatchObject({ ok: true, network: { revision: 2, relayEnabled: true, preferred: 'relay' } });
    expect(phonePolicy(policy.read())).toEqual({
      revision: 2,
      lanEnabled: true,
      tailscaleEnabled: true,
      relayEnabled: true,
      preferred: 'auto',
      preferredV2: 'relay',
    });
    opts.affected.mockReturnValue(1);
    expect(policy.change({ ...policy.read(), relayEnabled: false, preferred: 'auto' }, true))
      .toMatchObject({ ok: false, code: 'confirm_disconnect', affectedDevices: 1 });
    expect(opts.affected).toHaveBeenLastCalledWith(false, false, true);
    expect(policy.change({ ...policy.read(), relayEnabled: false, preferred: 'auto', confirmDisconnect: true }, true))
      .toMatchObject({ ok: true, network: { revision: 3, relayEnabled: false, preferred: 'auto' }, affectedDevices: 1 });
  });
  it('rechecks live peers on apply, only confirmed changes close an active route', () => {
    const opts = fixture();
    const policy = createNetworkPolicy(opts);
    const draft = { ...policy.read(), lanEnabled: false };
    expect(policy.change(draft, false)).toMatchObject({ ok: true, requiresConfirmation: false });
    opts.affected.mockReturnValue(2);
    expect(policy.change(draft, true)).toMatchObject({ ok: false, code: 'confirm_disconnect', affectedDevices: 2 });
    expect(policy.change(draft, false)).toMatchObject({ ok: true, requiresConfirmation: true, affectedDevices: 2 });
    expect(opts.affected).toHaveBeenCalledWith(true, false, false);
    expect(opts.changed).not.toHaveBeenCalled();
    expect(policy.change({ ...draft, confirmDisconnect: true }, true)).toMatchObject({ ok: true, affectedDevices: 2 });
    expect(opts.changed).toHaveBeenCalledOnce();
    expect(createNetworkPolicy(opts).read().lanEnabled).toBe(false);
    expect(policy.change({ ...policy.read(), tailscaleEnabled: false, confirmDisconnect: true }, true)).toMatchObject({ ok: true });
    expect(opts.affected).toHaveBeenLastCalledWith(false, true, false);
    expect(createNetworkPolicy(opts).read()).toMatchObject({ lanEnabled: false, tailscaleEnabled: false });
  });
  it('rejects ambiguous settings, disabled deployment ports, or a disabled preferred route', () => {
    const opts = { ...fixture(), tailscaleConfigured: false };
    const policy = createNetworkPolicy(opts);
    expect(policy.read().tailscaleEnabled).toBe(false);
    for (const fields of [{ tailscaleEnabled: true }, { preferred: 'tailscale' }, { preferred: 'wan' }, { revision: '1' },
      { discoveryEnabled: 'false' }, { lanEnabled: 1 }, { url: 'https://example.invalid' }, { confirmDisconnect: 'true' }]) {
      expect(policy.change({ ...policy.read(), ...fields }, true)).toMatchObject({ ok: false, code: 'invalid_request' });
    }
    expect(opts.changed).not.toHaveBeenCalled();
  });
  it('never opens a disabled listener on malformed settings or applies a failed write in memory', () => {
    const opts = fixture();
    const file = path.join(opts.directory, 'phone-network-policy.json');
    writeFileSync(file, 'not-json');
    const policy = createNetworkPolicy(opts);
    expect(policy.read()).toMatchObject({ lanEnabled: false, tailscaleEnabled: false, discoveryEnabled: false });
    opts.directory = file;
    expect(policy.change({ ...policy.read(), lanEnabled: true }, true)).toMatchObject({ ok: false, code: 'save_failed' });
    expect(policy.read().lanEnabled).toBe(false);
    expect(opts.changed).not.toHaveBeenCalled();
  });
});

describe('per-device capabilities and paths', () => {
  it('persists only restricted pseudonyms, survives renewal and never affects siblings', () => {
    const opts = fixture(), key = 'a'.repeat(64), other = 'b'.repeat(64);
    const settings = deviceAccessStore(opts.directory);
    expect(settings.get(key)).toBe('full');
    settings.set(key, 'readonly');
    settings.set(other, 'paused');
    expect(deviceAccessStore(opts.directory).get(key)).toBe('readonly');
    expect(deviceAccessStore(opts.directory).get(other)).toBe('paused');
    const contents = readFileSync(path.join(opts.directory, 'phone-device-access.json'), 'utf8');
    expect(contents).not.toContain(key);
    expect(contents).not.toContain(other);
    settings.set(key, 'full');
    expect(deviceAccessStore(opts.directory).get(key)).toBe('full');
    expect(settings.get(other)).toBe('paused');
  });
  it('prevents readonly HTTP writes, provider actions, Butler, attachments, preview and approvals', () => {
    for (const route of ['/api/providers/antigravity/conversations/1/send', '/api/providers/claude/conversations/2/respond',
      '/api/butler/ask', '/api/butler/vision', '/api/butler/watch', '/api/attachments', '/api/phone/web-preview', '/api/app/pair']) {
      expect(allowedDeviceRequest('readonly', 'POST', route)).toBe(false);
    }
    for (const method of ['turn/start', 'turn/steer', 'thread/queue/add', 'thread/archive', 'provider/claude/respond',
      'provider/antigravity/send', 'provider/antigravity/control/submit'] as const) {
      expect(allowedDeviceRpc('readonly', method)).toBe(false);
      expect(allowedDeviceRpc('full', method)).toBe(true);
    }
    expect(allowedDeviceRequest('readonly', 'GET', '/api/threads')).toBe(true);
    expect(allowedDeviceRequest('readonly', 'POST', '/api/app/renew')).toBe(true);
    expect(allowedDeviceRequest('paused', 'GET', '/api/app/routes')).toBe(false);
    expect(allowedDeviceRpc('readonly', 'thread/read')).toBe(true);
    expect(allowedDeviceRpc('paused', 'thread/read')).toBe(false);
  });
  it('only warms active Tailscale connections, coalesces reads, and distinguishes peer relay from DERP', async () => {
    const live = new Map<string, string>();
    const query = vi.fn(async () => ({ BackendState: 'Running', Peer: {
      p: { TailscaleIPs: ['100.65.0.1'], Active: true, PeerRelay: 'peer', Relay: 'xyz' },
    } }));
    const paths = networkDiagnostics(() => live, query);
    const notify = vi.fn();
    paths.warm(notify);
    expect(query).not.toHaveBeenCalled();
    live.set('phone', '100.65.0.1');
    paths.warm(notify);
    paths.warm(notify);
    await vi.waitFor(() => expect(notify).toHaveBeenCalledOnce());
    paths.warm(notify);
    expect(query).toHaveBeenCalledOnce();
    expect(paths.lookup('phone', '100.65.0.1')).toEqual({path:'peer-relay'});
  });
  it('only associates current active Tailscale peers and never infers a path from a home region alone', async () => {
    const current = new Map([['a','100.65.0.1'], ['b','100.65.0.2'], ['c','100.65.0.3']]);
    const data = { BackendState: 'Running', Peer: {
      a: { TailscaleIPs: ['100.65.0.1'], Active: true, CurAddr: '[2001:db8::1]:1111', Relay: 'xyz' },
      b: { TailscaleIPs: ['100.65.0.2'], Active: true, CurAddr: '', Relay: 'xyz' },
      c: { TailscaleIPs: ['100.65.0.3'], Active: false, Relay: 'xyz' },
      unrelated: { TailscaleIPs: ['100.65.0.4'], Active: true, Relay: 'abc' },
    } };
    expect([...activePaths(data, current).keys()]).toEqual(['a', 'b']);
    const query = vi.fn().mockResolvedValueOnce(data).mockRejectedValueOnce(new Error('process error'));
    const probe = networkDiagnostics(() => current, query);
    await Promise.all([probe.refresh(), probe.refresh()]);
    expect(query).toHaveBeenCalledOnce();
    expect(probe.lookup('a', current.get('a'))).toEqual({ path: 'direct' });
    expect(probe.lookup('b', current.get('b'))).toEqual({ path: 'relay', relayRegion: 'xyz' });
    expect(probe.lookup('a', current.get('b'))).toEqual({ path: 'unknown' });
    expect(probe.lookup('c', current.get('c'))).toEqual({ path: 'unknown' });
    await probe.refresh();
    expect(probe.lookup('a', current.get('a'))).toEqual({ path: 'unknown' });
  });
});
