import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { systemEnvironment, tailscaleExecutable } from './system-process.js';
import { isTailnetIPv4 } from './tailnet-listener.js';

type LinkDetail = { path: 'direct' | 'relay' | 'peer-relay' | 'unknown'; relayRegion?: string };
type ActiveTailnetConnection = { ip: string; detail: LinkDetail };
const exec = promisify(execFile);

async function queryPeers(): Promise<unknown> {
  const command = tailscaleExecutable();
  if (!command) return;
  const { stdout } = await exec(command, ['status', '--json'], {
    timeout: 2000, maxBuffer: 2 * 1024 * 1024, windowsHide: true, env: systemEnvironment(),
  });
  return JSON.parse(stdout);
}

// Read one bounded local snapshot when the native management view needs it. A peer's
// home relay alone does not prove the current path. Never report idle routes
// as direct or share the peer name, physical IP, public key, or status JSON.
export function activePaths(raw: unknown, peers: Map<string, string>) {
  const matches = new Map<string, ActiveTailnetConnection>();
  const data = raw as { BackendState?: string; Peer?: Record<string, {
    TailscaleIPs?: unknown; Active?: boolean; Online?: boolean;
    CurAddr?: unknown; Relay?: unknown; PeerRelay?: unknown;
  }> } | undefined;
  if (data?.BackendState !== 'Running' || !data.Peer) return matches;
  const paths = new Map<string, LinkDetail>();
  for (const peer of Object.values(data.Peer)) {
    if (!peer || !Array.isArray(peer.TailscaleIPs) || peer.Active !== true || peer.Online === false) continue;
    let detail: LinkDetail = { path: 'unknown' };
    if (peer.PeerRelay) detail = { path: 'peer-relay' };
    else if (typeof peer.CurAddr === 'string' && peer.CurAddr.trim()) detail = { path: 'direct' };
    else if (typeof peer.Relay === 'string' && /^[a-z0-9-]{2,12}$/i.test(peer.Relay)) {
      detail = { path: 'relay', relayRegion: peer.Relay };
    }
    for (const ip of peer.TailscaleIPs) if (typeof ip === 'string' && isTailnetIPv4(ip)) paths.set(ip, detail);
  }
  for (const [key, ip] of peers) {
    const detail = paths.get(ip);
    if (detail) matches.set(key, { ip, detail });
  }
  return matches;
}

export function networkDiagnostics(peers: () => Map<string, string>, query = queryPeers) {
  let cached = new Map<string, ActiveTailnetConnection>();
  let checkedAt = -Infinity;
  let running: Promise<void> | undefined;
  async function probe() {
    const current = peers();
    try { cached = current.size ? activePaths(await query(), current) : new Map(); }
    catch { cached.clear(); }
    checkedAt = current.size ? Date.now() : -Infinity;
  }
  function refresh() { return running ??= probe().finally(() => { running = undefined; }); }
  return {
    refresh,
    // No poll timer. A native read with a live phone starts at most one
    // background query per 30s. Explicit probe can force a current snapshot.
    warm(notify: () => void) {
      if (running || Date.now() - checkedAt < 30_000 || !peers().size) return;
      void refresh().then(notify).catch(() => {});
    },
    lookup(key: string, ip: string | undefined): LinkDetail {
      const row = cached.get(key);
      if (row && row.ip === ip && Date.now() - checkedAt < 30_000) return row.detail;
      return { path: 'unknown' };
    },
  };
}
