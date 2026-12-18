import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { hostname } from 'node:os';
import { Router, type Request, type Response } from 'express';
import QRCode from 'qrcode';

import { authenticatedDevices, readSessionCookie, renewAppSession, replaceAppSession, revokeDevice, sessionCookie } from './auth.js';
import { managerClient, managerPage } from './desktop-pairing-ui.js';
import { asyncRoute } from './http-route.js';
import { LoginBudget, localSetupRequest } from './request-security.js';
import type { PhoneEntry } from './tailnet-listener.js';

const pairLifetime = 10 * 60_000;
type ConnectionAddresses = { urls: string[]; lanUrls?: string[]; fingerprint?: string };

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
  version, startedAt, providerStatus, connectionSummary, readRecentLogs,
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
}): Router {
  const router = Router();
  const attempts = new LoginBudget();
  let offer: { digest: Buffer; expiresAt: number } | undefined;
  const digest = (input: string) => createHash('sha256').update(input).digest();
  const addresses = (mapping: ReturnType<typeof entry>): ConnectionAddresses => ({
    urls: mapping.urls.filter(url => url.startsWith('https://')),
    ...(mapping.fingerprint ? { lanUrls: mapping.lanUrls?.filter(url => url.startsWith('https://')) ?? [], fingerprint: mapping.fingerprint } : {}),
  });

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
    if (!session) { res.status(401).json({ error: '需要管理员在电脑上登录。' }); return; }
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
      offerActive: Boolean(offer && offer.expiresAt > now()),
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
    const mapping = entry();
    if (!mapping.ready || !mapping.fingerprint || !(mapping.urls.length || mapping.lanUrls?.length)) { res.status(409).json({ error: mapping.label }); return; }
    const code = randomBytes(24).toString('base64url');
    const expiresAt = now() + pairLifetime;
    const pairingText = JSON.stringify({ v: 1, name: hostname(), ...addresses(mapping), code });
    const image = await QRCode.toDataURL(pairingText, { width: 336, margin: 3 });
    offer = { digest: digest(code), expiresAt };
    res.json({ image, expiresAt, pairingText });
  }));
  router.post('/deskduo/revoke', (req, res) => {
    const id: unknown = req.body?.id;
    if (typeof id !== 'string' || !/^[0-9a-f]{64}$/.test(id)
      || !authenticatedDevices().devices.some(device => device.id === id)) {
      res.status(404).json({ error: '设备已移除或已过期。' }); return;
    }
    revokeDevice(id);
    recheck();
    res.json({ ok: true });
  });

  router.post('/api/app/pair', (req, res) => {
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
      if (!offer || offer.expiresAt <= now()) { res.status(410).json({ error: '配对码已使用或过期，请重新扫码。' }); return; }
      if (!timingSafeEqual(offer.digest, digest(code))) { res.status(401).json({ error: '配对码不正确。' }); return; }
      const token = replaceAppSession(digest(install).toString('hex'));
      offer = undefined;
      paired = true;
      recheck();
      writeCookie(res, token, true);
    } finally { budget.finish(paired); }
  });
  router.get('/api/app/routes', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (req.get('origin') || !req.secure) { res.sendStatus(403); return; }
    if (!readSessionCookie(req.headers.cookie)) { res.sendStatus(401); return; }
    res.json(addresses(entry()));
  });
  router.post('/api/app/renew', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!nativeRequest(req, ownsPhoneSocket)) { res.status(403).json({ error: '请连接 AgentRelay 网关后续期。' }); return; }
    const token = renewAppSession(req.headers.cookie);
    if (!token) { res.status(401).json({ error: '请重新配对。' }); return; }
    recheck();
    writeCookie(res, token, true);
  });
  return router;
}
