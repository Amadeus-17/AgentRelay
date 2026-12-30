import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { hostname } from 'node:os';
import { Router, type Request, type Response } from 'express';
import QRCode from 'qrcode';

import { authenticatedDevices, readSessionCookie, renewAppSession, replaceAppSession, revokeDevice, sessionCookie } from './auth.js';
import { config } from './config.js';
import { managerClient, managerPage } from './desktop-pairing-ui.js';
import { asyncRoute } from './http-route.js';
import { LoginBudget, localSetupRequest } from './request-security.js';
import { registeredAppKey } from './session-store.js';
import type { PhoneEntry } from './tailnet-listener.js';
import type { PhoneRoutePolicy } from './desktop-network.js';
import type { RelayDeviceEndpoint, RelayPairEndpoint } from './relay-connector.js';

const pairLifetime = 10 * 60_000;
type ConnectionAddresses = {
  urls: string[];
  lanUrls?: string[];
  fingerprint?: string;
  routePolicy?: PhoneRoutePolicy;
  relayReady?: boolean;
};

export interface DesktopPairingRelayHooks {
  issuePairTickets(ttlMs: number): Promise<RelayPairEndpoint[]>;
  clearPairTickets(options?: { pairIds?: string[]; destroySockets?: boolean }): Promise<void> | void;
  grantDevice(appKey: string): Promise<RelayDeviceEndpoint[]>;
  getDeviceRelays(appKey: string): Promise<RelayDeviceEndpoint[]> | RelayDeviceEndpoint[];
  getDisabledRelayIds?(appKey: string): Promise<string[]> | string[];
  isPairSocket?(req: Request): boolean;
}

// For local UI labels only. Revocation always uses the current registered id.
export function workbenchDeviceKey(id: string, appKey?: string): string {
  return createHash('sha256').update('workbench-label:' + (appKey ?? id)).digest('hex');
}

type OfferState = 'active' | 'paired' | 'expired' | 'cancelled' | 'replaced';
type PairingStatus = { state: OfferState; expiresAt?: number };
type OfferResult = { ok: true; image: string; offerId: string; expiresAt: number }
  | { ok: false; code: 'phone_unavailable' | 'replaced' };
export interface WorkbenchPairing {
  routesChanged?(): void;
  offer(): Promise<OfferResult>;
  status(offerId: string): PairingStatus;
  cancel(offerId: string): PairingStatus;
  revoke(id: string): boolean;
}

function adminLocal(req: Request): boolean {
  const port = req.socket.localPort;
  return localSetupRequest(req)
    && ['127.0.0.1', '::1'].includes(req.socket.localAddress?.replace(/^::ffff:/, '') ?? '')
    && ['127.0.0.1', 'localhost', '[::1]'].some(host => req.get('host')?.toLowerCase() === `${host}:${port}`)
    && (req.get('sec-fetch-site') === undefined || ['none', 'same-origin'].includes(req.get('sec-fetch-site')!));
}

function nativeRequest(req: Request, ownsPhoneSocket: (req: Request) => boolean): boolean {
  return !req.get('origin') && Boolean(req.is('application/json')) && req.secure && ownsPhoneSocket(req);
}

function writeCookie(res: Response, token: string, secure: boolean): void {
  res.setHeader('Set-Cookie', sessionCookie(token, secure));
  res.json({ ok: true });
}

export interface DesktopPairingProviderStatus {
  codex: { status: string; transport: string; label: string; capabilities?: Record<string, boolean> };
  antigravity: {
    status: 'ready' | 'offline' | 'unconfigured';
    label: string;
    scope?: 'global' | 'project';
    indexing?: boolean;
    conversationCount?: number;
    runningCount?: number;
    capabilities?: Record<string, boolean>;
  };
  claude: {
    status: 'ready' | 'offline' | 'unconfigured';
    label: string;
    runtimeLabel?: string;
    message?: string;
    capabilities?: Record<string, boolean>;
  };
}

export interface DesktopPairingConnectionSummary {
  total: number;
  mobile: number;
  web: number;
  foreground: number;
  providerRpc: boolean;
}

export function desktopPairing({
  codexStatus, recheck, entry, ownsPhoneSocket, now = Date.now,
  version, startedAt, providerStatus, connectionSummary, readRecentLogs, relay,
}: {
  codexStatus: () => string;
  recheck: () => void;
  entry: () => PhoneEntry & ConnectionAddresses;
  ownsPhoneSocket: (req: Request) => boolean;
  now?: () => number;
  version?: string;
  startedAt?: string;
  providerStatus?: () => Promise<DesktopPairingProviderStatus>;
  connectionSummary?: () => DesktopPairingConnectionSummary;
  readRecentLogs?: () => Promise<{ lines: string[]; files: string[] }>;
  relay?: DesktopPairingRelayHooks;
}): Router & { workbench: WorkbenchPairing } {
  const router = Router();
  const attempts = new LoginBudget();
  let offer: { digest: Buffer; expiresAt: number; id: string; pairIds?: string[]; expiryTimer?: ReturnType<typeof setTimeout> } | undefined;
  let generation = 0;
  // A workbench polling handle can only observe state. Keep no QR contents, device ids or
  // credentials in the bounded list of terminal states.
  const settled = new Map<string, Exclude<OfferState, 'active'>>();
  function finish(state: Exclude<OfferState, 'active'>, clearRelayTickets = true) {
    if (!offer) return;
    const prev = offer;
    if (prev.expiryTimer) clearTimeout(prev.expiryTimer);
    settled.set(prev.id, state);
    offer = undefined;
    if (settled.size > 64) settled.delete(settled.keys().next().value!);
    if (clearRelayTickets && relay && prev.pairIds?.length) {
      void Promise.resolve(relay.clearPairTickets({
        pairIds: prev.pairIds,
        destroySockets: state !== 'paired',
      })).catch(() => {});
    }
  }
  function active() {
    if (offer && offer.expiresAt <= now()) finish('expired');
    return offer;
  }
  function status(id: string): PairingStatus {
    const current = active();
    if (current?.id === id) return { state: 'active', expiresAt: current.expiresAt };
    return { state: settled.get(id) ?? 'replaced' };
  }
  function revoke(id: string) {
    if (!/^[0-9a-f]{64}$/.test(id) || !authenticatedDevices().devices.some(device => device.id === id)) return false;
    revokeDevice(id);
    recheck();
    return true;
  }
  const digest = (input: string) => createHash('sha256').update(input).digest();
  const addresses = (mapping: ReturnType<typeof entry>): Omit<ConnectionAddresses, 'relayReady'> => ({
    ...(mapping.routePolicy ? { routePolicy: mapping.routePolicy } : {}),
    urls: mapping.urls.filter(url => url.startsWith('https://')),
    ...(mapping.fingerprint ? { lanUrls: mapping.lanUrls?.filter(url => url.startsWith('https://')) ?? [], fingerprint: mapping.fingerprint } : {}),
  });

  async function issue(): Promise<(OfferResult & { ok: true; pairingText: string }) | (OfferResult & { ok: false })> {
    const mapping = entry();
    const routes = addresses(mapping);
    if (!mapping.ready || !mapping.fingerprint || !(routes.urls.length || routes.lanUrls?.length || mapping.relayReady)) {
      return { ok: false, code: 'phone_unavailable' };
    }
    const request = ++generation;
    if (active()) finish('replaced');
    const relayTickets = relay && mapping.relayReady ? await relay.issuePairTickets(pairLifetime) : [];
    const ticketIds: string[] = [];
    let image = '';
    let pairingText = '';
    const code = randomBytes(24).toString('base64url');
    try {
      if (request !== generation) return { ok: false, code: 'replaced' };
      // The invitation contains one bootstrap ticket. Reserve UTF-8 capacity
      // for it before adding optional LAN paths (including virtual adapters).
      const budget = 1800;
      const candidates: (RelayPairEndpoint | undefined)[] = [...relayTickets];
      if (routes.urls.length || routes.lanUrls?.length) candidates.push(undefined);
      for (const ticket of candidates) {
        const lanUrls: string[] = [];
        const build = () => JSON.stringify({
          v: 1, name: Array.from(hostname()).slice(0, 63).join(''), ...routes,
          lanUrls, ...(ticket ? { relays: [ticket] } : {}), code,
        });
        if (Buffer.byteLength(build()) > budget) continue;
        for (const address of (routes.lanUrls ?? []).slice(0, 12)) {
          lanUrls.push(address);
          if (Buffer.byteLength(build()) > budget) lanUrls.pop();
        }
        if (!ticket && !routes.urls.length && !lanUrls.length) continue;
        pairingText = build();
        try {
          image = await QRCode.toDataURL(pairingText, { width: 336, margin: 3 });
        } catch {
          if (request !== generation) return { ok: false, code: 'replaced' };
          continue;
        }
        if (request !== generation) return { ok: false, code: 'replaced' };
        if (ticket) ticketIds.push(ticket.pairId);
        break;
      }
      if (!image) return { ok: false, code: 'phone_unavailable' };
    } finally {
      const unused = relayTickets.map(t => t.pairId).filter(id => !ticketIds.includes(id));
      if (relay && unused.length) {
        void Promise.resolve().then(() => relay.clearPairTickets({
          pairIds: unused, destroySockets: true,
        })).catch(() => {});
      }
    }
    const expiresAt = now() + pairLifetime;
    const offerId = randomUUID();
    const expiryTimer = ticketIds.length > 0
      ? setTimeout(() => { active(); }, pairLifetime + 50).unref()
      : undefined;
    offer = {
      id: offerId,
      digest: digest(code),
      expiresAt,
      ...(ticketIds.length ? { pairIds: ticketIds } : {}),
      ...(expiryTimer ? { expiryTimer } : {}),
    };
    return { ok: true, image, expiresAt, pairingText, offerId };
  }

  router.use('/deskduo', (req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!adminLocal(req)) { res.status(403).json({ error: '请在电脑上直接打开 AgentRelay 管理器。' }); return; }
    if (req.method === 'POST' && (req.get('origin') !== 'http://' + req.get('host') || !req.is('json'))) {
      res.status(403).json({ error: '管理操作只接受本机页面的请求。' }); return;
    }
    next();
  });
  router.get('/deskduo', (_req, res) => {
    res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'self'; img-src data:; frame-ancestors 'none'; base-uri 'none'");
    res.type('html').send(managerPage);
  });
  router.get('/deskduo/manage.js', (_req, res) => { res.type('application/javascript').send(managerClient); });
  router.use('/deskduo', (req, res, next) => {
    const session = readSessionCookie(req.headers.cookie);
    if (!session) { res.status(401).json({ error: '请在本机登录 AgentRelay 管理页，无需 Windows 管理员权限。' }); return; }
    if (session.scope !== 'web') { res.sendStatus(403); return; }
    next();
  });
  router.get('/deskduo/state', asyncRoute(async (_req, res) => {
    const codex = codexStatus();
    const providers: DesktopPairingProviderStatus = providerStatus
      ? await providerStatus()
      : {
          codex: { status: codex, transport: 'desktop', label: codex === 'ready' ? '已连接' : '等待桌面连接' },
          antigravity: { status: 'unconfigured', label: '未启用' },
          claude: { status: 'unconfigured', label: '未启用' },
        };
    res.json({
      entry: entry(),
      codex,
      devices: authenticatedDevices().devices,
      offerActive: Boolean(active()),
      hostname: hostname(),
      version: version ?? '',
      startedAt: startedAt ?? null,
      connections: connectionSummary?.() ?? { total: 0, mobile: 0, web: 0, foreground: 0, providerRpc: false },
      providers,
    });
  }));
  router.get('/deskduo/logs', asyncRoute(async (_req, res) => {
    const { lines, files } = readRecentLogs ? await readRecentLogs() : { lines: [], files: [] };
    res.json({ lines, files });
  }));
  router.post('/deskduo/offer', asyncRoute(async (_req, res) => {
    const result = await issue();
    if (!result.ok) {
      res.status(409).json({ error: result.code === 'replaced' ? '已有新的配对码，请使用最新二维码。' : entry().label });
      return;
    }
    const { image, expiresAt, pairingText } = result;
    res.json({ image, expiresAt, pairingText });
  }));
  router.post('/deskduo/revoke', (req, res) => {
    const id: unknown = req.body?.id;
    if (typeof id !== 'string' || !revoke(id)) {
      res.status(404).json({ error: '设备已移除或已过期。' }); return;
    }
    res.json({ ok: true });
  });

  router.post('/api/app/pair', asyncRoute(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!nativeRequest(req, ownsPhoneSocket)) { res.status(403).json({ error: '请使用 AgentRelay 安卓 App 扫码配对。' }); return; }
    const budget = attempts.begin(req.ip ?? req.socket.remoteAddress ?? 'unknown', now());
    if ('retryAfter' in budget) {
      res.setHeader('Retry-After', String(budget.retryAfter));
      res.status(429).json({ error: '请稍后再试。' }); return;
    }
    let paired = false;
    try {
      const code: unknown = req.body?.code;
      const install = req.get('x-deskduo-install') ?? '';
      if (typeof code !== 'string' || !/^[A-Za-z0-9_-]{32}$/.test(code) || !/^[A-Za-z0-9_-]{43}$/.test(install)
        || Object.keys(req.body).length !== 1) { res.status(400).json({ error: '配对请求格式无效。' }); return; }
      const current = active();
      if (!current) { res.status(410).json({ error: '配对码已使用或过期，请重新扫码。' }); return; }
      if (!timingSafeEqual(current.digest, digest(code))) { res.status(401).json({ error: '配对码不正确。' }); return; }
      const appKey = digest(install).toString('hex');
      const token = replaceAppSession(appKey, req.get('user-agent'));
      const pairIds = current.pairIds;
      finish('paired', false);
      paired = true;
      let relays: RelayDeviceEndpoint[] | undefined;
      if (relay) {
        if (pairIds?.length) {
          await Promise.resolve(relay.clearPairTickets({ pairIds, destroySockets: false })).catch(() => {});
        }
        relays = await relay.grantDevice(appKey).catch(() => []);
        if (relay.isPairSocket?.(req)) {
          res.setHeader('Connection', 'close');
        }
      }
      recheck();
      res.setHeader('Set-Cookie', sessionCookie(token, true));
      res.json({ ok: true, ...(relays !== undefined ? { relays } : {}) });
    } finally { budget.finish(paired); }
  }));
  router.get('/api/app/routes', asyncRoute(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (req.get('origin') || !req.secure) { res.sendStatus(403); return; }
    const session = readSessionCookie(req.headers.cookie);
    if (!session) { res.sendStatus(401); return; }
    const base = addresses(entry());
    if (relay) {
      const appKey = registeredAppKey(config.dataDir, session.sid);
      const relays = appKey ? await Promise.resolve(relay.getDeviceRelays(appKey)).catch(() => []) : [];
      const disabledRelayIds = appKey && relay.getDisabledRelayIds
        ? await Promise.resolve(relay.getDisabledRelayIds(appKey)).catch(() => [])
        : [];
      res.json({ ...base, relays, disabledRelayIds });
      return;
    }
    res.json(base);
  }));
  router.post('/api/app/renew', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!nativeRequest(req, ownsPhoneSocket)) { res.status(403).json({ error: '请连接 AgentRelay 网关后续期。' }); return; }
    const token = renewAppSession(req.headers.cookie, req.get('user-agent'));
    if (!token) { res.status(401).json({ error: '请重新配对。' }); return; }
    recheck();
    writeCookie(res, token, true);
  });
  const workbench: WorkbenchPairing = {
    routesChanged() {
      generation++;
      if (active()) finish('replaced');
    },
    async offer() {
      const result = await issue();
      if (!result.ok) return result;
      const { image, offerId, expiresAt } = result;
      return { ok: true, image, offerId, expiresAt };
    },
    status,
    cancel(id) {
      if (active()?.id === id) finish('cancelled');
      return status(id);
    },
    revoke,
  };
  return Object.assign(router, { workbench });
}
