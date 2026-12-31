import { appUpdateRouter } from './app-update-router.js';
import { createRelayTlsServer } from './relay-tls.js';
import { createPeerHub } from './peer-hub.js';
import { threadRouter } from './thread-router.js';
import { asyncRoute } from './http-route.js';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import type { Duplex } from 'node:stream';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import express, { type NextFunction, type Request, type Response } from 'express';
import compression from 'compression';
import { WebSocketServer, type WebSocket as WsSocket } from 'ws';
import {
  authFilePath,
  clearSessionCookie,
  isPasswordConfigured,
  issueSession,
  onAuthRevocation,
  readSessionCookie,
  revokeSessionCookie,
  sessionCookie,
  setPassword,
  verifyPassword
} from './auth.js';
import { codexBridge } from './codex-bridge.js';
import { config } from './config.js';
import { desktopBridge } from './desktop-bridge.js';
import { RecentNotifications } from './recent-notifications.js';
import { createPcReadWatcher } from './pc-read-watcher.js';
import { withReadDeadline, MetadataReader, readWorkspaceBootstrap } from './bootstrap.js';
import { WorkspaceSnapshots } from './workspace-snapshots.js';
import { ThreadHistoryCache } from './thread-history-cache.js';
import { extractSummaryQuestionEntries } from './thread-history.js';
import { readContextWindow, type ContextWindowUsage } from '../shared/context-usage.js';
import { TerminalManager } from './terminal-manager.js';
import { handleTerminalSocket } from './terminal-socket.js';
import { Automations } from './automations.js';
import { EphemeralChats } from './ephemeral-chats.js';
import { QueueDispatcher } from './queue-dispatcher.js';
import { QuestionTracker } from './question-tracker.js';
import { EventJournal } from './event-journal.js';
import { filePreviewRouter, sendOpenedFile } from './file-preview.js';
import { FileAccessError, FileAccessPolicy, fixedWindowsFileRoots } from './file-access.js';
import { projectFileRoots } from './project-file-roots.js';
import { phoneWebPreview } from './phone-web-preview.js';
import { DocumentAttachments, documentAttachmentRouter } from './document-attachments.js';
import { LocalImages, imageExtensions } from './local-images.js';
import { PushNotifications } from './push-notifications.js';
import { httpConnections, type RemotePeer } from './http-connections.js';
import { metadataRouter } from './metadata-router.js';
import { threadDockRouter } from './thread-dock-router.js';
import { historyItemRouter } from './history-item-router.js';
import { SessionConnections } from './session-connections.js';
import { backendUpdateRouter } from './backend-update-router.js';
import { updateClientRouter } from './update-client-router.js';
import { publicClientRouter } from './public-client-router.js';
import { localSetupRequest, LoginBudget, validLastDrop } from './request-security.js';
import { apiBoundary } from './api-boundary.js';
import { VoiceService, voiceRouter } from './voice-service.js';
import { InvalidImage, saveMobileUpload } from './mobile-uploads.js';
import { TLSSocket } from 'node:tls';
import { assertTrustedOrigin, UntrustedOriginError } from './origin-policy.js';
import { ActionLedger } from './action-ledger.js';
import { installRotatingConsole } from './logging.js';
import { desktopPairing } from './desktop-pairing.js';
import { tailnetListener } from './tailnet-listener.js';
import { watchGatewayRestartNotice } from './gateway-restart-notice.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
if (process.platform !== 'win32') installRotatingConsole(config.dataDir);
const server = http.createServer(app);
const lifetime = new AbortController();
let lanWarning: string | null = null;
const lanServer = (() => {
  if (!config.lanPort) return null;
  if (config.lanHost === 'tailscale') {
    if (config.lanAllowHttp) return http.createServer(app);
    lanWarning = 'Tailscale 手机入口未启用。设 LAN_ALLOW_HTTP=1 启用。';
    return null;
  }
  if (config.lanCertificate && config.lanKey) {
    try { return https.createServer({ cert: fs.readFileSync(config.lanCertificate), key: fs.readFileSync(config.lanKey),
      minVersion: 'TLSv1.2' }, app); }
    catch { lanWarning = '局域网证书或私钥无法读取，请在主机检查 LAN_CERT_FILE / LAN_KEY_FILE。'; return null; }
  }
  lanWarning = '局域网入口需要 HTTPS 证书。';
  return null;
})();
const phoneEntry = lanServer && config.lanHost === 'tailscale' ? tailnetListener(lanServer, config.lanPort) : null;
const wss = new WebSocketServer({
  noServer: true,
  maxPayload: 100 * 1024 * 1024,
  perMessageDeflate: {
    serverNoContextTakeover: true,
    clientNoContextTakeover: true,
    threshold: 1024,
    concurrencyLimit: 4
  }
});
const eventJournal = new EventJournal();
const questionTracker = new QuestionTracker();
const localImages = new LocalImages(path.join(config.dataDir, 'image-attachments'));
const metadataReader = new MetadataReader((method, params) => codexBridge.request(method, params));
const fileRoots = projectFileRoots(metadataReader.read, process.env.CODEX_WORKDIR?.trim());
const attachmentRoots = [
  path.join(config.dataDir, 'document-attachments'),
  path.join(config.dataDir, 'mobile-uploads'),
  path.join(config.dataDir, 'image-attachments'),
];
const widePreviewRoots = process.platform === 'win32' && process.env.AGENTRELAY_PREVIEW_PROJECTS_ONLY !== '1'
  ? fixedWindowsFileRoots
  : undefined;
const directoryRoots = widePreviewRoots
  ? async () => [...new Set([...await fileRoots(), ...await widePreviewRoots()])]
  : fileRoots;
const fileAccess = new FileAccessPolicy(directoryRoots, config.dataDir, attachmentRoots, widePreviewRoots);
const workspaceSnapshots = new WorkspaceSnapshots((method, params) => codexBridge.request(method, params));
const historyCache = new ThreadHistoryCache();
const latestContextUsage = new Map<string, ContextWindowUsage>();
const pushNotifications = new PushNotifications(
  config.dataDir,
  config.publicOrigin ?? 'https://example.com',
  threadId => codexBridge.request('thread/read', { threadId, includeTurns: false })
);
const ephemeralChats = new EphemeralChats<RemotePeer>(threadId => codexBridge.request('thread/unsubscribe', { threadId }));
const queueDispatcher = new QueueDispatcher(<T,>(method: import('../shared/protocol.js').ClientRpcMethod, params: unknown) =>
  codexBridge.request(method, params) as Promise<T>, (threadId, message) =>
    broadcast({ type: 'error', error: { message: `队列 ${threadId}：${message}` } }));
const automations = new Automations(
  async (method, params) => {
    await codexBridge.ensureStarted();
    return desktopBridge.requestAutomation(method, params);
  }
);
const terminalWss = new WebSocketServer({ noServer: true, maxPayload: 128 * 1024 });
const terminals = new TerminalManager(config.codexWorkdir);
const sessionConnections = new SessionConnections();
const unsubRevocationRecheck = onAuthRevocation(event => {
  if (event.kind === 'device_revoked' || event.kind === 'all_revoked') {
    sessionConnections.recheck();
  }
});
lifetime.signal.addEventListener('abort', () => unsubRevocationRecheck(), { once: true });
const recentNotifications = new RecentNotifications(undefined, undefined,
  item => broadcast({ type: 'notification.event', item }),
  entry => broadcast({ type: 'notification.dismiss', ...entry }));
const pcReadWatcher = process.platform === 'win32'
  ? createPcReadWatcher({
      getUnread: () => recentNotifications.unreadItems(),
      dismiss: (provider, conversationId) => { recentNotifications.dismiss(provider, conversationId); },
      getCodexActive: () => desktopBridge.getActiveDesktopConversation(),
    })
  : undefined;
server.once('close', () => pcReadWatcher?.close());
const { clients, connectClient, disconnectClient, handleClientMessage, broadcast } = createPeerHub({
  codexBridge, eventJournal, recentNotifications, questionTracker, metadataReader, workspaceSnapshots, historyCache,
  ephemeralChats, pushNotifications, queueDispatcher, sessionConnections,
  actionLedger: new ActionLedger(path.join(config.dataDir, 'action-ledger'))
});
const restartNotices = process.platform === 'win32'
  ? watchGatewayRestartNotice(config.dataDir, broadcast)
  : undefined;
terminalWss.on('connection', (socket, req) => {
  sessionConnections.add(socket, () => Boolean(readSessionCookie(req.headers.cookie, req.headers['user-agent'])));
  socket.on('close', () => sessionConnections.delete(socket));
  handleTerminalSocket(socket, terminals, () => sessionConnections.allowed(socket));
});

app.set('trust proxy', config.trustProxy);
app.disable('x-powered-by');
app.use(compression({
  filter: (req, res) => /^(text\/|application\/json$|application\/javascript$|image\/svg\+xml$)/.test(
    String(res.getHeader('X-Relay-Preview-Type') ?? '')) || compression.filter(req, res),
}));
app.use('/api', apiBoundary(requireAuth));
const voice = new VoiceService();
app.use('/api/voice', voiceRouter(voice, origin => assertTrustedOrigin(origin, allowedOrigins())));
process.once('exit', () => voice.close());
app.use('/api/app/update', requireAuth, appUpdateRouter(config));
app.post('/api/phone/web-preview', express.json({ limit: '16kb' }), phoneWebPreview({
  dataDir: config.dataDir,
  blockedPorts: [config.port, config.lanPort, config.relayTlsPort].filter((p): p is number => typeof p === 'number' && p > 0),
  paired: req => isAuthenticated(req),
}));
app.use('/api/connection', requireAuth, (req, _res, next) => {
  assertTrustedOrigin(req.get('origin'), allowedOrigins());
  next();
}, express.json({ limit: '100mb' }), httpConnections({
  session: req => readSessionCookie(req.headers.cookie)!.sid,
  connect: (peer, req) => connectClient(peer, () => isAuthenticated(req)),
  disconnect: disconnectClient,
  message: handleClientMessage
}));
app.post('/api/attachments/upload', requireAuth, (req: Request, res: Response, next: NextFunction) => {
  res.set('Cache-Control', 'no-store');
  assertTrustedOrigin(req.get('origin'), allowedOrigins());
  if (!(req.socket instanceof TLSSocket)) { res.status(403).json({ error: 'HTTPS required.' }); return; }
  next();
}, express.json({ limit: '8mb' }), async (req: Request, res: Response) => {
  res.json(await saveMobileUpload(config.dataDir, req.body?.mime, req.body?.data));
}, (error: unknown, _req: Request, res: Response, _next: NextFunction) => {
  // JSON parser errors may contain excerpts of the image. Keep them out of the global logger.
  const status = error instanceof UntrustedOriginError ? 403 : error instanceof InvalidImage ? 400
    : (error as { status?: number }).status === 413 ? 413 : error instanceof SyntaxError ? 400 : 500;
  res.status(status).json({ error: 'Image upload failed.' });
});
app.use(express.json({ limit: '1mb' }));
app.use('/api/local-usage', (await import('./local-usage.js')).localUsageRouter(config.dataDir, config.codexHome, undefined, lifetime.signal));
function publish(message: Parameters<typeof broadcast>[0]) {
  recentNotifications.observeBroadcast(message);
  broadcast(message);
}

app.get('/api/notifications/recent', requireAuth, (req, res) => {
  const raw = req.query.since;
  const since = typeof raw === 'string' && /^\d+$/.test(raw) ? Number(raw) : NaN;
  res.set('Cache-Control', 'no-store').json(recentNotifications.list(Number.isSafeInteger(since) ? since : undefined));
});

app.post('/api/notifications/read', requireAuth, (req, res) => {
  assertTrustedOrigin(req.get('origin'), allowedOrigins());
  const provider = req.body?.provider;
  const conversationId = typeof req.body?.conversationId === 'string' ? req.body.conversationId.trim() : '';
  if (!['codex', 'antigravity', 'claude', 'chatgpt'].includes(provider) || !conversationId || conversationId.length > 200) {
    res.status(400).json({ error: 'Invalid notification target.' });
    return;
  }
  recentNotifications.dismiss(provider, conversationId);
  res.set('Cache-Control', 'no-store').json({ ok: true });
});

let butlerService: import('./butler/router.js').ButlerService | undefined;
let claudeButlerHook: import('./butler/indexer.js').ClaudeButlerHook | undefined;
let chatGptButlerHook: import('./butler/indexer.js').ChatGptButlerHook | undefined;
app.use('/api/providers/antigravity', (await import('./providers/antigravity/index.js')).antigravityRouter({
  publish, checkWriteOrigin: origin => assertTrustedOrigin(origin, allowedOrigins()),
  onHidden: id => recentNotifications.forgetAntigravityConversation(id),
  onSeedActive: ids => recentNotifications.seedActive('antigravity', ids),
  onSeedRunning: ids => recentNotifications.seedRunning('antigravity', ids),
  isHidden: id => butlerService?.isHidden('antigravity', id) ?? false,
}));
app.use('/api/providers/claude', (await import('./providers/claude/index.js')).claudeRouter({
  publish, checkWriteOrigin: origin => assertTrustedOrigin(origin, allowedOrigins()),
  isHidden: id => butlerService?.isHidden('claude', id) ?? false,
  onButlerHook: hook => { claudeButlerHook = hook; },
}));
app.use('/api/providers/chatgpt', (await import('./providers/chatgpt/index.js')).chatgptRouter({
  dataDir: config.dataDir, publish, checkWriteOrigin: origin => assertTrustedOrigin(origin, allowedOrigins()),
  onButlerHook: hook => { chatGptButlerHook = hook; },
}));
const { ButlerService } = await import('./butler/router.js');
butlerService = new ButlerService({
  dataDir: config.dataDir,
  codexBridge,
  recentNotifications,
  ...(claudeButlerHook ? { claudeHook: claudeButlerHook } : {}),
  ...(chatGptButlerHook ? { chatGptHook: chatGptButlerHook } : {}),
  checkWriteOrigin: origin => assertTrustedOrigin(origin, allowedOrigins()),
});
process.once('exit', () => butlerService?.close());
app.use('/api/butler', requireAuth, butlerService.router());
app.use(desktopPairing({
  codexStatus: () => codexBridge.getStatus(),
  recheck: () => sessionConnections.recheck(),
  entry: () => config.relayOrigin ? {
    ready: true, urls: [config.relayOrigin], label: '云服务器中继入口已启用',
    ...(config.relayCertSha256 ? { certSha256: config.relayCertSha256 } : {})
  } : phoneEntry?.status() ?? { ready: false, urls: [], label: 'Tailscale 手机入口未启用' },
  ownsPhoneSocket: req => phoneEntry?.owns(req.socket) === true,
}));

function isAuthenticated(req: Request): boolean {
  return Boolean(readSessionCookie(req.headers.cookie, req.headers['user-agent']));
}

function isLocalRequest(req: Request): boolean {
  return localSetupRequest(req);
}

function isSecureRequest(req: Request): boolean {
  return req.secure;
}

function allowedOrigins(): string[] {
  const origin = config.publicOrigin;
  const defaults = [
    `http://127.0.0.1:${config.port}`,
    `http://localhost:${config.port}`,
    'http://127.0.0.1:5173',
    'http://localhost:5173'
  ];
  return [...new Set([...(origin ? [origin] : []), ...config.allowedOrigins, ...defaults])];
}

function requireAuth(req: Request, res: Response, next: NextFunction): void {
  res.setHeader('Cache-Control', 'no-store');
  if (!isAuthenticated(req)) {
    res.status(401).json({ error: 'Authentication required.' });
    return;
  }
  next();
}

function clientAddress(req: Request): string {
  return req.ip || req.socket.remoteAddress || 'unknown';
}

const loginBudget = new LoginBudget();
let settingUp = false;

app.get(['/health', '/api/health'], (_req, res) => {
  res.json({
    ok: true,
    codex: codexBridge.getStatus(),
    transport: codexBridge.getTransport(),
    passwordConfigured: isPasswordConfigured()
  });
});

app.get(
  '/api/auth/status',
  asyncRoute(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const configured = isPasswordConfigured();
    res.json({
      configured,
      authenticated: isAuthenticated(req),
      setupAllowed: !configured && isLocalRequest(req),
      authFile: isLocalRequest(req) ? authFilePath() : undefined
    });
  })
);

app.post(
  '/api/auth/setup',
  asyncRoute(async (req, res) => {
    assertTrustedOrigin(req.get('origin'), allowedOrigins());
    if (isPasswordConfigured()) {
      res.status(409).json({ error: 'Password is already configured. Use the local CLI to reset it.' });
      return;
    }
    if (!isLocalRequest(req)) {
      res.status(403).json({ error: 'Initial password setup is only allowed from this computer.' });
      return;
    }
    if (settingUp) { res.status(409).json({ error: 'Password setup is already in progress.' }); return; }
    settingUp = true;
    try {
      const password = typeof req.body?.password === 'string' ? req.body.password : '';
      await setPassword(password);
    } finally { settingUp = false; }
    const token = issueSession(req.headers['user-agent']);
    res.setHeader('Set-Cookie', sessionCookie(token, isSecureRequest(req)));
    res.json({ ok: true });
  })
);

app.post(
  '/api/auth/login',
  asyncRoute(async (req, res) => {
    assertTrustedOrigin(req.get('origin'), allowedOrigins());
    if (!isPasswordConfigured()) {
      res.status(409).json({ error: 'Password is not configured yet.' });
      return;
    }

    const key = clientAddress(req);
    const budget = loginBudget.begin(key, Date.now(), isLocalRequest(req));
    if ('retryAfter' in budget) {
      res.setHeader('Retry-After', String(budget.retryAfter));
      res.status(429).json({ error: `尝试过于频繁，请在 ${budget.retryAfter} 秒后重试。` });
      return;
    }
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    let valid = false;
    try { valid = await verifyPassword(password); }
    finally { budget.finish(valid); }
    if (!valid) {
      res.status(401).json({ error: '密码不正确，请重新输入。' });
      return;
    }

    const token = issueSession(req.headers['user-agent']);
    res.setHeader('Set-Cookie', sessionCookie(token, isSecureRequest(req)));
    res.json({ ok: true });
  })
);

app.post(
  '/api/auth/logout',
  asyncRoute(async (req, res) => {
    assertTrustedOrigin(req.get('origin'), allowedOrigins());
    revokeSessionCookie(req.headers.cookie);
    sessionConnections.recheck();
    res.setHeader('Set-Cookie', clearSessionCookie(isSecureRequest(req)));
    res.json({ ok: true });
  })
);

app.get(
  '/api/bootstrap',
  asyncRoute(async (req, res) => {
    const configured = isPasswordConfigured();
    const authenticated = isAuthenticated(req);
    const cursor = { epoch: eventJournal.epoch, sequence: eventJournal.sequence };
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      configured,
      authenticated,
      setupAllowed: !configured && isLocalRequest(req),
      workspace: authenticated
        ? { ...await readWorkspaceBootstrap((method, params) =>
          method === 'thread/list' ? workspaceSnapshots.list() : metadataReader.read(method, params)), cursor }
        : null
    });
  })
);

app.get('/api/threads', requireAuth, asyncRoute(async (req, res) => {
  const cursor = typeof req.query.cursor === 'string' ? req.query.cursor : null;
  res.setHeader('Cache-Control', 'no-store');
  const list = await workspaceSnapshots.list(cursor, req.query.archived === 'true', req.query.fresh === '1');
  if (!cursor && req.query.archived !== 'true') probeActiveThreadQuestions((list as { data?: unknown } | null)?.data);
  res.json(pushNotifications.mute.markRpcResult('thread/list', {}, list));
}));

app.use('/api/metadata', metadataRouter(requireAuth, metadataReader.read, metadataReader.clear));
let backendUpdater: ReturnType<Parameters<typeof backendUpdateRouter>[2]> | undefined;
if (process.env.DESKDUO_NO_UPSTREAM_UPDATES !== '1') app.use('/api/remote-update', backendUpdateRouter(requireAuth, (req, res, next) => {
  // Update mutations require a browser's explicit same-origin JSON request.
  if (!req.is('application/json') || !req.get('origin') || !allowedOrigins().includes(req.get('origin')!)) {
    res.status(403).json({ error: '请从可信的 Remote 网页发起更新。' }); return;
  }
  next();
}, () => backendUpdater ??= import(pathToFileURL(path.resolve(__dirname, '../../scripts/web-update.mjs')).href)
  .then(module => module.createWebUpdater(path.resolve(__dirname, '../..')))));
app.use('/api/thread/dock', threadDockRouter(requireAuth, (method, params) => codexBridge.request(method, params)));
app.use('/api/thread/item', historyItemRouter(requireAuth, (method, params) => codexBridge.request(method, params)));

app.use('/api/notifications', requireAuth, (req, _res, next) => {
  assertTrustedOrigin(req.get('origin'), allowedOrigins());
  next();
}, pushNotifications.router());

app.use('/api/automations', requireAuth, (req, _res, next) => {
  assertTrustedOrigin(req.get('origin'), allowedOrigins());
  next();
}, automations.router());

app.get('/api/connections', requireAuth, (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json({
    publicOrigin: config.publicOrigin,
    publicOrigins: config.publicOrigins,
    lanOrigins: lanServer?.listening ? config.lanOrigins : [],
    lanWarning
  });
});

app.get(
  '/api/desktop/status',
  requireAuth,
  asyncRoute(async (_req, res) => {
    res.json(await desktopBridge.getStatus());
  })
);

app.get(
  '/api/side-chat',
  requireAuth,
  asyncRoute((req, res) => {
    const snapshot = ephemeralChats.snapshot(String(req.query.threadId ?? ''));
    if (!snapshot) { res.status(404).json({ error: 'Temporary chat is no longer available.' }); return; }
    res.setHeader('Cache-Control', 'no-store');
    res.json(snapshot);
  })
);

app.use(threadRouter({ requireAuth, codexBridge, workspaceSnapshots, pushNotifications,
  authorizeDirectory: directory => fileAccess.authorizeDirectory(directory),
  localImages, recordQuestions, recordQuestionsSummary, reportImageFailure, config, historyCache, latestContextUsage }));

app.use('/api/file-preview', filePreviewRouter(
  requireAuth,
  undefined,
  isAuthenticated,
  undefined,
  fileAccess,
  req => {
    const cookie = req.headers.cookie, agent = req.headers['user-agent'];
    return () => Boolean(readSessionCookie(cookie, agent));
  },
  undefined,
  req => {
    const origin = `${req.protocol}://${req.get('host')}`;
    return allowedOrigins().includes(origin) ? origin : undefined;
  },
));
app.use('/api/attachments', documentAttachmentRouter(requireAuth, (req, res, next) => {
  try {
    assertTrustedOrigin(req.get('origin'), allowedOrigins());
    next();
  } catch {
    res.status(403).json({ error: '不受信任的上传来源。' });
  }
}, new DocumentAttachments(path.join(config.dataDir, 'document-attachments'))));

app.get(
  '/api/local-image',
  requireAuth,
  asyncRoute(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const requestedPath = typeof req.query.path === 'string' ? req.query.path.trim() : '';
    if (!requestedPath) {
      res.status(400).json({ error: 'path is required.' });
      return;
    }
    const extension = path.extname(requestedPath).toLowerCase();
    if (!imageExtensions.has(extension)) {
      res.status(415).json({ error: 'Only local image files are supported.' });
      return;
    }
    const retained = await localImages.open(requestedPath, () => fileAccess.open(requestedPath));
    if (!retained) {
      res.status(404).json({ error: 'Local image was not found.' });
      return;
    }
    await sendOpenedFile(req, res, retained);
  })
);

const handleUpgrade = (req: http.IncomingMessage, socket: Duplex, head: Buffer) => {
  try {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    if (url.pathname !== '/ws' && url.pathname !== '/ws/terminal') {
      socket.destroy();
      return;
    }

    const origin = req.headers.origin;
    if (origin && !allowedOrigins().includes(origin)) {
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      socket.destroy();
      return;
    }

    if (!readSessionCookie(req.headers.cookie, req.headers['user-agent'])) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }

    const target = url.pathname === '/ws/terminal' ? terminalWss : wss;
    target.handleUpgrade(req, socket, head, (ws) => {
      target.emit('connection', ws, req);
    });
  } catch {
    socket.destroy();
  }
};
const relayTlsServer = config.relayTlsPort && config.relayTlsCertFile && config.relayTlsKeyFile
  ? createRelayTlsServer(fs.readFileSync(config.relayTlsCertFile), fs.readFileSync(config.relayTlsKeyFile), app, handleUpgrade)
  : null;
server.on('upgrade', handleUpgrade);
lanServer?.on('upgrade', handleUpgrade);

const missedPongs = new WeakMap<WsSocket, number>();
const pingTimer = setInterval(() => {
  for (const socket of wss.clients) {
    if (socket.readyState !== socket.OPEN) continue;
    const missed = missedPongs.get(socket) ?? 0;
    if (missed >= 8) {
      console.info('[ws] terminate', { reason: 'ping_timeout', missed });
      socket.terminate();
      continue;
    }
    missedPongs.set(socket, missed + 1);
    socket.ping();
  }
}, 25_000);
pingTimer.unref();
server.once('close', () => clearInterval(pingTimer));

wss.on('connection', (socket, req) => {
  const connectedAt = Date.now();
  const prev = req.headers['x-deskduo-last-drop'];
  if (validLastDrop(prev)) console.info('[ws] reconnect', { prev });
  socket.on('pong', () => missedPongs.set(socket, 0));
  connectClient(socket, () => Boolean(readSessionCookie(req.headers.cookie, req.headers['user-agent'])));
  socket.on('message', (data) => {
    missedPongs.set(socket, 0);
    void handleClientMessage(socket, data.toString()).catch(() => socket.close(1011, 'Message handling failed'));
  });
  socket.on('error', () => disconnectClient(socket));
  socket.on('close', (code) => {
    console.info('[ws] closed', { code, durationSec: Math.max(0, Math.round((Date.now() - connectedAt) / 1000)) });
    disconnectClient(socket);
  });
});

async function resolveCodexMeta(threadId: string) {
  try {
    const result = await withReadDeadline(metadataReader.read('thread/read', { threadId, includeTurns: false }));
    const thread = (result as { thread?: unknown })?.thread;
    if (!pushNotifications.mute.check({ threadId, thread })) return thread;
  } catch (error) {
    // A different event may have classified this thread during the read.
    if (!pushNotifications.mute.check({ threadId })) throw error;
  }
}

async function resolveCodexApprovalMeta(threadId: string) {
  try {
    const result = await withReadDeadline(metadataReader.read('thread/read', { threadId, includeTurns: false }));
    const thread = (result as { thread?: unknown })?.thread;
    if (!pushNotifications.mute.checkApproval({ threadId, thread })) return thread;
  } catch (error) {
    if (!pushNotifications.mute.checkApproval({ threadId })) throw error;
  }
}

function reconcileQuestions(threadId: string, previous: Set<string>) {
  const pending = questionTracker.pendingIds(threadId);
  for (const id of previous) if (!pending.has(id)) recentNotifications.resolveCodexQuestion(threadId, id);
  return pending;
}

function recordQuestions(threadId: string, items: unknown[], position?: import('../shared/question-continuation.js').QuestionPage): void {
  const previous = questionTracker.pendingIds(threadId);
  if (questionTracker.ingest(threadId, items, position)) {
    broadcast({ type: 'questions.snapshot', counts: questionTracker.snapshot() });
  }
  // A history read can confirm an answer, but must never announce old questions.
  if (previous.size) reconcileQuestions(threadId, previous);
}

function recordQuestionsSummary(threadId: string, items: unknown[]): void {
  const previous = questionTracker.pendingIds(threadId);
  if (questionTracker.reconcileSummary(threadId, items)) {
    broadcast({ type: 'questions.snapshot', counts: questionTracker.snapshot() });
  }
  if (previous.size) reconcileQuestions(threadId, previous);
}

const activeQuestionProbes = new Map<string, number>();
function probeActiveThreadQuestions(rows: unknown): void {
  if (!Array.isArray(rows) || codexBridge.getStatus() !== 'ready') return;
  const now = Date.now();
  let launched = 0;
  for (const raw of rows) {
    if (launched >= 4) break;
    if (!raw || typeof raw !== 'object') continue;
    const row = raw as { id?: unknown; status?: { type?: unknown } };
    if (typeof row.id !== 'string' || !row.id || row.status?.type !== 'active') continue;
    const last = activeQuestionProbes.get(row.id) ?? 0;
    if (now - last < 5000) continue;
    activeQuestionProbes.set(row.id, now);
    if (activeQuestionProbes.size > 128) activeQuestionProbes.delete(activeQuestionProbes.keys().next().value!);
    const threadId = row.id;
    launched++;
    void codexBridge.request('thread/turns/list', { threadId, limit: 10, itemsView: 'summary' })
      .then(async (res) => {
        const data = (res as { data?: Array<{ id: string; items?: unknown[] }> } | null)?.data;
        if (!Array.isArray(data)) return;
        let entries = extractSummaryQuestionEntries(data as never);
        if (entries.length) {
          // Summary view can omit mid-turn steered question replies; check recent full items before publishing.
          const recent = await codexBridge.request('thread/items/list', { threadId, limit: 200, sortDirection: 'desc' })
            .catch(() => null) as { data?: Array<{ turnId: string; item: unknown }> } | null;
          if (Array.isArray(recent?.data) && recent.data.length) {
            entries = extractSummaryQuestionEntries(data as never, [...recent.data].reverse());
          }
        }
        recordQuestionsSummary(threadId, entries.map(entry => entry.item));
      })
      .catch(() => { /* Best-effort background active-question probe. */ });
  }
}

codexBridge.on('event', ({ method, params }) => {
  if (method === 'thread/tokenUsage/updated' && typeof params?.threadId === 'string') {
    const usage = readContextWindow(params.tokenUsage);
    if (usage) {
      latestContextUsage.delete(params.threadId);
      latestContextUsage.set(params.threadId, usage);
      if (latestContextUsage.size > 2000) latestContextUsage.delete(latestContextUsage.keys().next().value!);
    }
  }
  if (method === 'thread/deleted' && typeof params?.threadId === 'string') latestContextUsage.delete(params.threadId);
  if (method === 'account/updated') latestContextUsage.clear();
  if (['turn/started', 'thread/status/changed', 'thread/archived', 'thread/deleted'].includes(method)) {
    recentNotifications.observeCodexActivity(method, params, pushNotifications.mute.check(params));
  }
  const questionEvent = /^(item|turn)\/(started|completed)$/.test(method) ||
    ['thread/archived', 'thread/deleted', 'thread/reverted'].includes(method);
  const questionThreadId = typeof params?.threadId === 'string' ? params.threadId : '';
  const previousQuestions = questionEvent ? questionTracker.pendingIds(questionThreadId) : new Set<string>();
  if (questionTracker.event(method, params ?? {})) {
    broadcast({ type: 'questions.snapshot', counts: questionTracker.snapshot() });
  }
  if (questionEvent) {
    const added = [...reconcileQuestions(questionThreadId, previousQuestions)].filter(id => !previousQuestions.has(id));
    if (added.length) {
      void pushNotifications.notifyQuestions(params ?? {}, added);
      if (!pushNotifications.mute.checkApproval(params)) {
        void recentNotifications.observeCodexQuestions(params, added, resolveCodexApprovalMeta);
      }
    }
  }
  workspaceSnapshots.event(method, params ?? {});
  historyCache.event(method, params ?? {});
  if (method === 'item/started' || method === 'item/completed') {
    void localImages.remember(params?.item).catch(reportImageFailure);
  }
  if (method === 'turn/completed') {
    for (const item of params?.turn?.items ?? []) void localImages.remember(item).catch(reportImageFailure);
    if (pushNotifications.mute.check(params)) {
      recentNotifications.observeCodexActivity(method, params, true);
    } else {
      void recentNotifications.observeCodexTurnCompleted(params, resolveCodexMeta);
    }
    void pushNotifications.notifyTurn(params ?? {});
  }
  ephemeralChats.record(method, params ?? {});
  broadcast({ type: 'event', method, params });
  if (method === 'turn/completed' && params?.threadId) void queueDispatcher.drain(params.threadId);
});

function reportImageFailure(): void {
  console.warn('Could not retain a local image attachment.');
}
codexBridge.on('server-request', ({ requestId, method, params }) => {
  broadcast({ type: 'server.request', requestId, method, params });
  void pushNotifications.notifyApproval(params ?? {}, method);
  if (!pushNotifications.mute.checkApproval(params)) {
    void recentNotifications.observeCodexApproval(requestId, method, params, resolveCodexApprovalMeta);
  }
});
let bridgeWasReady = codexBridge.getStatus() === 'ready';
codexBridge.on('status', (status) => {
  if (status === 'ready') void queueDispatcher.recover();
  if (status !== 'ready' && bridgeWasReady) {
    eventJournal.reset();
    recentNotifications.resetCodexActivity();
    latestContextUsage.clear();
    metadataReader.clear();
    workspaceSnapshots.clear();
    historyCache.clear();
  }
  bridgeWasReady = status === 'ready';
  broadcast({ type: 'bridge.status', status });
});
codexBridge.on('resolved', (requestId) => {
  recentNotifications.resolveCodexApproval(requestId);
  broadcast({ type: 'server.request.resolved', requestId });
});
codexBridge.on('stderr', (message: string) => {
  console.warn('[codex app-server]', message);
});

const productionClientDir = path.resolve(__dirname, '../../dist/client');
if (fs.existsSync(productionClientDir)) {
  app.use('/remote-client', updateClientRouter(productionClientDir));
  app.use(publicClientRouter(productionClientDir));
}

app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
  const message = error instanceof Error ? error.message : String(error);
  if (error instanceof FileAccessError) {
    res.status(error.status).json({ error: error.message });
    return;
  }
  if (error instanceof UntrustedOriginError) {
    res.status(error.status).json({ error: error.message });
    return;
  }
  console.error('[request]', message);
  res.status(500).json({ error: '请求处理失败，请重试。' });
});

lanServer?.on('error', error => { console.error('[LAN]', error.message); });
if (lanWarning) console.error('[LAN]', lanWarning);
if (lanServer && !phoneEntry) lanServer.listen(config.lanPort, '0.0.0.0', () => {
  console.log(`Codex Remote LAN: ${config.lanOrigins.join(', ')}`);
});
relayTlsServer?.listen(config.relayTlsPort, config.relayTlsHost);
server.listen(config.port, config.host, () => {
  console.log(`Codex Remote listening on http://${config.host}:${config.port}`);
  console.log(`Codex binary: ${codexBridge.getBinary()}`);
  console.log(`Auth file: ${authFilePath()}`);
  void codexBridge.ensureStarted().catch((error) => {
    console.error('[codex] Failed to start app-server:', error instanceof Error ? error.message : String(error));
  });
});

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

function shutdown(): void {
  lifetime.abort();
  pushNotifications.close();
  voice.close();
  clearInterval(pingTimer);
  restartNotices?.close();
  sessionConnections.dispose();
  for (const client of terminalWss.clients) client.close();
  terminals.dispose();
  for (const client of clients) client.close();
  codexBridge.shutdown();
  if (phoneEntry) void phoneEntry.close();
  else lanServer?.close();
  relayTlsServer?.close();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}
