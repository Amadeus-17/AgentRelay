import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { hostname } from 'node:os';
import { Router, type Request, type Response } from 'express';
import QRCode from 'qrcode';

import { authenticatedDevices, readSessionCookie, renewAppSession, replaceAppSession, revokeDevice, sessionCookie } from './auth.js';
import { asyncRoute } from './http-route.js';
import { LoginBudget, localSetupRequest } from './request-security.js';
import type { PhoneEntry } from './tailnet-listener.js';

const pairLifetime = 10 * 60_000;

function adminLocal(req: Request): boolean {
  return localSetupRequest(req)
    && req.get('host') === '127.0.0.1:' + req.socket.localPort
    && (req.get('sec-fetch-site') === undefined || ['none', 'same-origin'].includes(req.get('sec-fetch-site')!));
}

function nativeRequest(req: Request, ownsPhoneSocket: (req: Request) => boolean): boolean {
  return !req.get('origin') && Boolean(req.is('application/json')) && (req.secure || adminLocal(req) || ownsPhoneSocket(req));
}

function writeCookie(res: Response, token: string, secure: boolean): void {
  res.setHeader('Set-Cookie', sessionCookie(token, secure));
  res.json({ ok: true });
}

const managerPage = `<!doctype html><html lang="zh-CN"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>AgentRelay · 接力</title>
<style>
:root{color-scheme:light dark;font:16px system-ui}body{margin:2rem auto;padding:0 1rem;max-width:40rem}
[hidden]{display:none!important}section{border:1px solid #8886;border-radius:.75rem;padding:1rem;margin:1rem 0}
h1{margin:0}h2{font-size:1.05rem}button{font:inherit;padding:.45rem .65rem;cursor:pointer}
li{display:flex;align-items:center;justify-content:space-between;gap:1rem;padding:.45rem 0}
img{display:block;width:15rem;height:15rem;margin:1rem auto}output{display:block;margin:.6rem 0}ul{padding:0}
</style></head><body><main><h1>AgentRelay</h1>
<p id="login" hidden>登录后回到本页管理设备。<a href="/">打开登录页</a></p>
<section><h2>手机入口（云服务器中继 / Tailscale）</h2><p id="entry">正在读取状态</p>
<p id="codex"></p><p>Antigravity · 暂未接入</p><button id="pair" type="button" disabled>显示配对码</button>
<img id="qr" alt="用 AgentRelay 安卓 App 扫描此配对二维码" hidden>
<button id="copy" type="button" hidden>复制配对信息</button><output id="expires"></output></section>
<section><h2>已登录设备</h2><ul id="devices"></ul></section><output id="message" aria-live="polite"></output>
</main><script src="/deskduo/manage.js" defer></script></body></html>`;

const managerClient = `
const el = id => document.getElementById(id);
const status = el('message');
let expiration, pairingText;
function hideOffer() {
  el('qr').removeAttribute('src');
  el('qr').hidden = true;
  el('copy').hidden = true;
  pairingText = undefined;
}
async function request(suffix, body) {
  const response = await fetch('/deskduo/' + suffix, body === undefined ? {} : {
    method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify(body),
  });
  if (response.status === 401) { el('login').hidden = false; throw new Error('需要登录'); }
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || '操作失败');
  return data;
}
async function refresh() {
  try {
    const data = await request('state');
    el('entry').textContent = data.entry.urls.join(' · ') || data.entry.label;
    el('codex').textContent = 'Codex · ' + (data.codex === 'ready' ? '已连接' : '等待桌面连接');
    el('pair').disabled = !data.entry.ready;
    if (!data.offerActive && pairingText) { hideOffer(); el('expires').textContent = '扫码已完成或二维码已过期'; }
    el('devices').replaceChildren(...data.devices.map(device => {
      const item = document.createElement('li'), button = document.createElement('button');
      const label = document.createElement('span');
      label.textContent = device.name + ' · ' + new Date(device.lastSeenAt).toLocaleString();
      button.textContent = '撤销'; button.type = 'button';
      button.onclick = async () => {
        if (!confirm('撤销此设备的连接？')) return;
        button.disabled = true;
        try { await request('revoke', {id: device.id}); await refresh(); }
        catch (error) { status.textContent = error.message; button.disabled = false; }
      };
      item.append(label, button); return item;
    }));
    if (!data.devices.length) el('devices').textContent = '目前没有登录设备';
  } catch (error) { status.textContent = error.message; }
}
el('pair').onclick = async () => {
  el('pair').disabled = true;
  const qr = el('qr');
  hideOffer();
  clearTimeout(expiration);
  try {
    const data = await request('offer', {});
    qr.src = data.image; qr.hidden = false;
    pairingText = data.pairingText;
    el('copy').hidden = false;
    el('expires').textContent = '二维码将在 ' + new Date(data.expiresAt).toLocaleTimeString() + ' 过期。';
    expiration = setTimeout(() => { hideOffer(); el('expires').textContent = '二维码已过期'; }, Math.max(0, data.expiresAt - Date.now()));
  } catch (error) { status.textContent = error.message; }
  await refresh();
};
el('copy').onclick = async () => {
  if (!pairingText) return;
  try { await navigator.clipboard.writeText(pairingText); status.textContent = '已复制配对信息'; }
  catch { status.textContent = '剪贴板不可用，请扫描二维码。'; }
};
void refresh();
setInterval(refresh, 15000);
`;

export function desktopPairing({ codexStatus, recheck, entry, ownsPhoneSocket, now = Date.now }: {
  codexStatus: () => string;
  recheck: () => void;
  entry: () => PhoneEntry;
  ownsPhoneSocket: (req: Request) => boolean;
  now?: () => number;
}): Router {
  const router = Router();
  const attempts = new LoginBudget();
  let offer: { digest: Buffer; expiresAt: number } | undefined;
  const digest = (input: string) => createHash('sha256').update(input).digest();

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
    if (!readSessionCookie(req.headers.cookie)) { res.status(401).json({ error: '需要管理员在电脑上登录。' }); return; }
    next();
  });
  router.get('/deskduo/state', (_req, res) => {
    res.json({ entry: entry(), codex: codexStatus(), devices: authenticatedDevices().devices,
      offerActive: Boolean(offer && offer.expiresAt > now()) });
  });
  router.post('/deskduo/offer', asyncRoute(async (_req, res) => {
    const mapping = entry();
    if (!mapping.ready || !mapping.urls.length) { res.status(409).json({ error: mapping.label }); return; }
    const code = randomBytes(24).toString('base64url');
    const expiresAt = now() + pairLifetime;
    const pairingText = JSON.stringify({ v: 1, name: hostname(), urls: mapping.urls, code,
      ...(mapping.certSha256 ? { pin: mapping.certSha256 } : {}) });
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
    if (!nativeRequest(req, ownsPhoneSocket)) { res.status(403).json({ error: '请使用 AgentRelay 安卓 App 连接 Tailscale 配对。' }); return; }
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
      writeCookie(res, token, !ownsPhoneSocket(req) || req.secure);
    } finally { budget.finish(paired); }
  });
  router.post('/api/app/renew', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!nativeRequest(req, ownsPhoneSocket)) { res.status(403).json({ error: '请连接 Tailscale 后续期。' }); return; }
    const token = renewAppSession(req.headers.cookie);
    if (!token) { res.status(401).json({ error: '请重新配对。' }); return; }
    recheck();
    writeCookie(res, token, !ownsPhoneSocket(req) || req.secure);
  });
  return router;
}
