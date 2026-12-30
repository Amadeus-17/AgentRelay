import { createPeerHub, type PeerClientIdentity } from './peer-hub.js';
import { butlerRouter } from './butler/router.js';
import { buildClaudeBlockerSnapshot, buildCodexBlockerSnapshot } from './butler/library.mjs';
import { threadRouter } from './thread-router.js';
import { asyncRoute } from './http-route.js';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { createPrivateKey, X509Certificate } from 'node:crypto';
import type { Duplex } from 'node:stream';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import express, { type NextFunction, type Request, type Response } from 'express';
import compression from 'compression';
import { WebSocketServer } from 'ws';
import {
  authFilePath,
  authenticatedDevices,
  clearSessionCookie,
  getActiveMobileAppKeys,
  isPasswordConfigured,
  issueSession,
  onAuthRevocation,
  readSessionCookie,
  revokeSessionCookie,
  sessionCookie,
  setPassword,
  verifyPassword
} from './auth.js';
import { createDesktopWorkbenchToken, desktopWorkbenchRouter, detectDshCapability } from './desktop-workbench.js';
import { appKeyForDevice, registeredAppKey } from './session-store.js';
import { readConversationHistoryPage, readThreadHistoryPage } from './thread-history.js';
import { codexBridge } from './codex-bridge.js';
import { config } from './config.js';
import { desktopBridge } from './desktop-bridge.js';
import { MetadataReader, readWorkspaceBootstrap } from './bootstrap.js';
import { WorkspaceSnapshots } from './workspace-snapshots.js';
import { ThreadHistoryCache } from './thread-history-cache.js';
import { readContextWindow, type ContextWindowUsage } from '../shared/context-usage.js';
import { TerminalManager } from './terminal-manager.js';
import { handleTerminalSocket } from './terminal-socket.js';
import { Automations } from './automations.js';
import { EphemeralChats } from './ephemeral-chats.js';
import { QueueDispatcher } from './queue-dispatcher.js';
import { QuestionTracker } from './question-tracker.js';
import { EventJournal } from './event-journal.js';
import { filePreviewRouter, sendOpenedFile } from './file-preview.js';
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
import { localSetupRequest, LoginBudget } from './request-security.js';
import { apiBoundary } from './api-boundary.js';
import { assertTrustedOrigin, UntrustedOriginError } from './origin-policy.js';
import { ActionLedger } from './action-ledger.js';
import { installRotatingConsole, logPhoneLink } from './logging.js';
import { desktopPairing, workbenchDeviceKey } from './desktop-pairing.js';
import { createNetworkPolicy, phonePolicy, type NetworkPreferences } from './desktop-network.js';
import { deviceAccessStore, allowedDeviceRequest } from './desktop-device-access.js';
import { networkDiagnostics } from './network-diagnostics.js';
import { tailnetListener } from './tailnet-listener.js';
import { generatePhoneLanIdentity, phoneLan } from './phone-lan.js';
import { createRelayStore } from './relay-store.js';
import { checkRelayUpgrade, createRelayConnector, createRelayPhoneGuard, type RelayConnector } from './relay-connector.js';
import { watchGatewayRestartNotice } from './gateway-restart-notice.js';
import { claudeProvider } from './providers/claude/index.js';
import { ProviderRpcError } from '../shared/provider-rpc.js';
import { NativeRpcError } from '../shared/native-error.js';
import { phoneWebPreview } from './phone-web-preview.js';
import { mobileApiAllowed, phoneApiBoundary } from './access-policy.js';
import { FileAccessError, FileAccessPolicy, fixedWindowsFileRoots } from './file-access.js';
import { projectFileRoots } from './project-file-roots.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const gatewayVersion: string = (() => {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../../package.json'), 'utf8')) as { version?: unknown };
    return typeof pkg.version === 'string' ? pkg.version : '';
  } catch {
    return '';
  }
})();
const gatewayStartedAt = new Date().toISOString();
const app = express();
installRotatingConsole(config.dataDir);
const server = http.createServer(app);
const lifetime = new AbortController();
const phoneApp = express();
phoneApp.use(phoneApiBoundary, createRelayPhoneGuard({
  getMeta: socket => relayConnector?.getMeta(socket),
  getSessionAppKey: req => {
    const session = readSessionCookie(req.headers.cookie, req.headers['user-agent']);
    if (!session) return { hasSession: false };
    const appKey = registeredAppKey(config.dataDir, session.sid);
    return { hasSession: true, ...(appKey ? { appKey } : {}) };
  },
}), (req, res, next) => {
  if (req.path === '/api/threads' || req.path === '/api/thread/history') {
    const stage = req.path === '/api/threads' ? 'threads' : 'history';
    res.once('finish', () => logPhoneLink(stage, res.statusCode));
  }
  // The HTTP/SSE fallback and WebSocket entry have the same capability boundary.
  if (readSessionCookie(req.headers.cookie, req.headers['user-agent'])?.scope === 'web') {
    res.status(403).json({ error: '此入口仅接受已配对手机的会话。' });
    return;
  }
  next();
}, app);
const phoneIdentity = await (config.lanCertificate && config.lanKey
  ? Promise.all([fs.promises.readFile(config.lanCertificate, 'utf8'), fs.promises.readFile(config.lanKey, 'utf8')])
      .then(([cert, key]) => ({ cert, key }))
  : generatePhoneLanIdentity(config.dataDir)).then(identity => {
    const cert = new X509Certificate(identity.cert);
    const now = Date.now();
    if (now < Date.parse(cert.validFrom) || now > Date.parse(cert.validTo) ||
      !cert.checkPrivateKey(createPrivateKey(identity.key))) throw new Error('Invalid phone identity');
    return { ...identity, fingerprint: cert.fingerprint256.replaceAll(':', '').toLowerCase() };
  }).catch(() => {
    console.error('[AgentRelay] 手机 HTTPS 证书不可用，已暂停手机入口。请核对本机证书，不会自动更换配对身份。');
    return null;
  });
const phoneFingerprint = phoneIdentity?.fingerprint;
server.keepAliveTimeout = 75_000;
server.headersTimeout = 80_000;
const devicePermissions = deviceAccessStore(config.dataDir);
const relayStore = createRelayStore(config.dataDir);
let phoneEntry: ReturnType<typeof tailnetListener> | undefined;
let privateLan: ReturnType<typeof phoneLan> | undefined;
let relayConnector: RelayConnector | undefined;
const lanStatus = () => ({ ...(privateLan?.status() ?? { lanUrls: [] }), ...(phoneFingerprint ? { fingerprint: phoneFingerprint } : {}) });
const wss = new WebSocketServer({
  noServer: true,
  maxPayload: 16 * 1024 * 1024,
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
const documentRoots = [path.join(config.dataDir, 'document-attachments')];
const fileAccess = new FileAccessPolicy(fileRoots, config.dataDir, documentRoots);
const phonePreview = new FileAccessPolicy(fileRoots, config.dataDir, documentRoots,
  process.platform === 'win32' && process.env.AGENTRELAY_PREVIEW_PROJECTS_ONLY !== '1' ? fixedWindowsFileRoots : undefined);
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
const actionLedger = new ActionLedger(path.join(config.dataDir, 'action-ledger'));
let antigravityRpc: ((method: string, params: unknown) => Promise<unknown>) | undefined;
let claudeRpc: ((method: string, params: unknown) => Promise<unknown>) | undefined;
let butler: ReturnType<typeof butlerRouter> | undefined;
let desktopWorkbench: ReturnType<typeof desktopWorkbenchRouter> | undefined;
let desktopWorkbenchToken: ReturnType<typeof createDesktopWorkbenchToken> | undefined;
let lastMobileReceiptAt: string | null = null;
process.once('exit', () => desktopWorkbenchToken?.cleanup());
const { clients, hasForegroundClients, getConnectionSummary, devicePresence, affectedDevices, tailnetPeers, pauseDevice,
  connectClient, disconnectClient, handleClientMessage, broadcast, sendToAppKey, sendToPeer } = createPeerHub({
  codexBridge, eventJournal, questionTracker, metadataReader, workspaceSnapshots, historyCache,
  deviceAccess: devicePermissions.get,
  ephemeralChats, pushNotifications, queueDispatcher, sessionConnections,
  authorizeMobileDirectory: directory => fileAccess.authorizeDirectory(directory),
  actionLedger,
  onMobileSyncReady: (socket, appKey) => butler?.onMobileSyncReady(socket, appKey),
  onDeviceChange: () => desktopWorkbench?.notifyDeviceChange(),
  onMobileActionReceipt: at => {
    lastMobileReceiptAt = at;
    desktopWorkbench?.notifyDeviceChange();
  },
  providerRpc: async (method, params) => {
    if (method.startsWith('provider/antigravity/')) {
      if (!antigravityRpc) {
        throw new ProviderRpcError('antigravity', 503, 'provider_unconfigured', '这台电脑还未启用 Antigravity 适配器。', true);
      }
      return antigravityRpc(method, params);
    }
    if (method.startsWith('provider/claude/')) {
      if (!claudeRpc) {
        throw new ProviderRpcError('claude', 503, 'provider_unconfigured', 'Claude 本机服务尚未就绪。', true);
      }
      return claudeRpc(method, params);
    }
    throw new NativeRpcError({ code: -32601, message: '当前网关不支持该代理操作方法。' });
  },
});
const dispatchBroadcast = (message: import('../shared/protocol.js').ServerMessage) => {
  broadcast(message);
  butler?.handleProviderEvent(message);
  desktopWorkbench?.handleBroadcast(message);
};
const restartNotices = process.platform === 'win32'
  ? watchGatewayRestartNotice(config.dataDir, broadcast)
  : undefined;
terminalWss.on('connection', (socket, req) => {
  sessionConnections.add(socket, () => Boolean(readSessionCookie(req.headers.cookie, req.headers['user-agent'])));
  socket.on('close', () => sessionConnections.delete(socket));
  handleTerminalSocket(socket, terminals, () => sessionConnections.allowed(socket, false));
});

app.set('trust proxy', config.trustProxy);
app.disable('x-powered-by');
app.use(compression({
  filter: (req, res) => /^(text\/|application\/json$|application\/javascript$|image\/svg\+xml$)/.test(
    String(res.getHeader('X-Relay-Preview-Type') ?? '')) || compression.filter(req, res),
}));
app.use('/api/desktop-workbench', (req, res, next) => {
  if (!desktopWorkbench) {
    res.status(503).json({ ok: false, error: '桌面工作台接口正在初始化。' });
    return;
  }
  desktopWorkbench(req, res, next);
});
// Enforce the per-installation policy on all HTTP paths, including HTTP fallback,
// direct providers, attachments, voice, Butler and the local port with a mobile cookie.
app.use((req, res, next) => {
  if (!req.headers.cookie) { next(); return; }
  const session = authenticatedSession(req);
  if (session?.scope === 'mobile') {
    const access = sessionAccess(session.sid);
    if (!allowedDeviceRequest(access, req.method, req.path)) {
      res.status(403).json({ code: access === 'paused' ? 'device_paused' : 'device_readonly',
        error: access === 'paused' ? '这台手机已暂停访问，请在电脑恢复。' : '这台手机仅可查看。' });
      return;
    }
  }
  next();
});
function sessionAccess(sid: string) {
  const key = registeredAppKey(config.dataDir, sid);
  return key ? devicePermissions.get(key) : 'paused';
}
app.use('/api', apiBoundary(requireAuth));
const peerIdentity = (req: http.IncomingMessage) => {
  const session = readSessionCookie(req.headers.cookie, req.headers['user-agent']);
  if (!session) return { scope: 'mobile' as const, identity: undefined };
  const appKey = session.scope === 'mobile' ? registeredAppKey(config.dataDir, session.sid) : undefined;
  const relayMeta = relayConnector?.getMeta(req.socket);
  const transport: PeerClientIdentity['transport'] = phoneEntry?.owns(req.socket) ? 'Tailscale'
    : privateLan?.owns(req.socket) ? '局域网'
    : relayMeta ? '自建中继' : undefined;
  return {
    scope: session.scope ?? ('mobile' as const),
    identity: {
      sid: session.sid,
      ...(appKey ? { appKey } : {}),
      ...(transport ? { transport } : {}),
      ...(transport === '自建中继' && relayMeta?.nodeName ? { relayNodeName: relayMeta.nodeName } : {}),
      ...(transport === 'Tailscale' && req.socket.remoteAddress ? { remoteIp: req.socket.remoteAddress.replace(/^::ffff:/, '') } : {}),
    },
  };
};
const unsubRevocationRecheck = onAuthRevocation(event => {
  if (event.kind === 'device_revoked' || event.kind === 'all_revoked') {
    sessionConnections.recheck();
  }
});
lifetime.signal.addEventListener('abort', () => unsubRevocationRecheck(), { once: true });

app.use('/api/connection', requireAuth, (req, _res, next) => {
  assertTrustedOrigin(req.get('origin'), allowedOrigins());
  next();
}, express.json({ limit: '16mb' }), httpConnections({
  session: req => readSessionCookie(req.headers.cookie)?.sid ?? null,
  connect: (peer, req) => {
    const { scope, identity } = peerIdentity(req);
    connectClient(peer, () => Boolean(readSessionCookie(req.headers.cookie, req.headers['user-agent'])), scope, identity);
  },
  disconnect: disconnectClient,
  message: handleClientMessage, messageObject: handleClientMessage
}));
const antigravity = (await import('./providers/antigravity/index.js')).antigravityRouter({
  publish: dispatchBroadcast,
  signal: lifetime.signal,
  hasClients: () => hasForegroundClients() || (desktopWorkbench?.hasActiveSubscribers() ?? false),
  hasBackgroundWatch: () => butler?.hasActiveWatchForAgent('antigravity') ?? false,
  checkWriteOrigin: origin => assertTrustedOrigin(origin, allowedOrigins()),
});
antigravityRpc = antigravity.rpc;
app.use('/api/providers/antigravity', express.json({ limit: '2mb' }), antigravity);
const claude = claudeProvider({ dataDir: config.dataDir, publish: dispatchBroadcast,
  checkWriteOrigin: origin => assertTrustedOrigin(origin, allowedOrigins()) });
claudeRpc = claude.rpc;
const ownsPhoneSocket = (req: Request) =>
  phoneEntry?.owns(req.socket) === true ||
  privateLan?.owns(req.socket) === true ||
  relayConnector?.owns(req.socket) === true;
const readCodex = (method: import('../shared/protocol.js').ClientRpcMethod, params: unknown) => codexBridge.request(method, params);
const claudeHeadReads = new Map<string, { limit: number; promise: Promise<unknown> }>();
const readClaudeHead = (id: string, limit: number): Promise<unknown> => {
  const existing = claudeHeadReads.get(id);
  if (existing && existing.limit >= limit) return existing.promise;
  const entry = {
    limit,
    promise: claude.reads.history(id, limit, undefined).finally(() => {
      if (claudeHeadReads.get(id) === entry) claudeHeadReads.delete(id);
    }),
  };
  claudeHeadReads.set(id, entry);
  return entry.promise;
};
butler = butlerRouter({
  lifetime: lifetime.signal, dataDir: config.dataDir, ownsPhoneSocket,
  session: req => readSessionCookie(req.headers.cookie, req.headers['user-agent']),
  appKey: sid => registeredAppKey(config.dataDir, sid),
  activeAppKeys: () => getActiveMobileAppKeys(),
  onAuthRevocation,
  sendToAppKey,
  sendToPeer,
  reconcileOp: async (agent, opId) => {
    if (agent === 'codex') {
      const inspected = await actionLedger.inspect(opId);
      const turnId = (inspected.result as { turn?: { id?: unknown } } | undefined)?.turn?.id;
      return {
        state: inspected.state,
        ...(typeof turnId === 'string' ? { turnId } : {}),
        ...(inspected.error?.code !== undefined ? { code: String(inspected.error.code) } : {}),
      };
    }
    if (agent === 'antigravity') {
      const op = await antigravity.reads.operation?.(opId);
      if (!op) return { state: 'unknown' };
      if (op.status === 'applied' || op.status === 'accepted') {
        return { state: 'accepted', status: op.status, conversationId: op.conversationId, mode: op.mode };
      }
      if (op.status === 'failed' || op.status === 'state_changed') {
        return { state: 'failed', status: op.status, ...(op.code ? { code: op.code } : {}) };
      }
      return { state: 'uncertain', status: op.status, ...(op.code ? { code: op.code } : {}) };
    }
    if (agent === 'claude') {
      try {
        const readOp = (claude.reads as { operation?: (id: string) => Promise<unknown> }).operation;
        const raw = readOp
          ? await readOp(opId)
          : await claude.rpc('provider/claude/operation/get', { opId });
        const op = raw as { status?: string; conversationId?: string | null; error?: { code?: string } } | null;
        if (!op || typeof op.status !== 'string') return { state: 'unknown' };
        if (op.status === 'applied' || op.status === 'accepted') {
          return { state: 'accepted', status: op.status, conversationId: op.conversationId ?? null };
        }
        if (op.status === 'failed') {
          return { state: 'failed', status: op.status, ...(op.error?.code ? { code: op.error.code } : {}) };
        }
        return { state: 'uncertain', status: op.status };
      } catch (error) {
        if (error instanceof ProviderRpcError && error.httpStatus === 404) {
          return { state: 'unknown' };
        }
        return { state: 'uncertain' };
      }
    }
    return { state: 'unknown' };
  },
  sources: {
    codex: {
      list: (_limit, cursor) => workspaceSnapshots.list(cursor ?? null, false, !cursor),
      history: (id, limit, before) => before
        ? historyCache.historyPage(readCodex, id, before, limit, true)
        : historyCache.headPage(readCodex, id, limit),
      // Cache-bypassing direct channel so cold backfill never thrashes the 16-thread ThreadHistoryCache.
      crawlerHistory: (id, limit, before) => before
        ? readConversationHistoryPage(readCodex, id, before, limit)
        : readThreadHistoryPage(readCodex, id, null, limit, 'desc'),
      blockers: async (id, hint) => buildCodexBlockerSnapshot(
        id,
        codexBridge.getPendingServerRequests(),
        questionTracker.pendingIds(id),
        hint,
      ),
    },
    claude: {
      list: claude.reads.list,
      history: (id, limit, before) => before
        ? claude.reads.history(id, limit, before)
        : readClaudeHead(id, limit),
      blockers: async (id, hint) => {
        try {
          await Promise.resolve();
          const inFlight = claudeHeadReads.get(id);
          const head = inFlight ? await inFlight.promise : await claude.reads.history(id, 1, undefined);
          return buildClaudeBlockerSnapshot(id, head, hint);
        } catch {
          return {
            blockers: [],
            detailUnavailable: true,
            ...(hint?.state === 'waiting' ? { waitingDetailStatus: 'unavailable' } : {}),
          };
        }
      },
    },
    antigravity: {
      list: antigravity.reads.list,
      history: antigravity.reads.history,
      blockers: (id, hint) => antigravity.peekBlockers(id, hint),
    },
  },
});
app.use('/api/butler', butler);
app.post('/api/phone/web-preview', express.json({ limit: '16kb' }), phoneWebPreview({
  dataDir: config.dataDir,
  blockedPorts: [config.port, config.lanPort, config.phoneHttpsPort],
  paired: req => ownsPhoneSocket(req) && readSessionCookie(req.headers.cookie, req.headers['user-agent'])?.scope === 'mobile'
}));
app.use(express.json({ limit: '1mb' }));
app.use('/api/local-usage', (await import('./local-usage.js')).localUsageRouter(config.dataDir, config.codexHome, undefined, lifetime.signal));
app.use('/api/providers/claude', claude.router);

async function readProviderStatus() {
  const codexStatus = codexBridge.getStatus();
  const codexLabel = codexStatus === 'ready'
    ? '已连接'
    : codexStatus === 'starting'
      ? '正在启动'
      : codexStatus === 'restarting'
        ? '正在重连'
        : '等待桌面连接';
  const [antigravityStatus, claudeStatus] = await Promise.all([
    antigravity.statusSnapshot(),
    claude.statusSnapshot(),
  ]);
  return {
    codex: {
      status: codexStatus,
      transport: codexBridge.getTransport(),
      label: codexLabel,
    },
    antigravity: antigravityStatus,
    claude: claudeStatus,
  };
}

function redactGatewayLogLine(input: string): string {
  const redacted = input
    .replace(/\b((?:set-)?cookie|authorization)\s*:\s*[^\r\n"']+/gi, '$1: [redacted]')
    .replace(/\b(bearer)\s+[^\s"',;&]+/gi, '$1 [redacted]')
    .replace(/((?:["'])?[a-z0-9_.-]*?(?:cookie|token|secret|password|authorization)(?:["'])?\s*[:=]\s*)(["'])[^"']*\2/gi, '$1$2[redacted]$2')
    .replace(/\b([a-z0-9_.-]*?(?:cookie|token|secret|password|authorization))(\s*[:=]\s*)(?!\[redacted\]|["']\[redacted\]["'])([^\s"',;&]+)/gi, '$1$2[redacted]');
  return redacted.length > 500 ? redacted.slice(0, 500) : redacted;
}

async function readTailLines(filePath: string, maxBytes: number): Promise<string[] | null> {
  let handle: fs.promises.FileHandle | undefined;
  try {
    handle = await fs.promises.open(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    const stat = await handle.stat();
    if (!stat.isFile()) return null;
    const length = Math.min(stat.size, maxBytes);
    if (length <= 0) return [];
    const offset = Math.max(0, stat.size - length);
    const buffer = Buffer.alloc(length);
    let totalRead = 0;
    while (totalRead < length) {
      const { bytesRead } = await handle.read(buffer, totalRead, length - totalRead, offset + totalRead);
      if (!bytesRead) break;
      totalRead += bytesRead;
    }
    let text = buffer.subarray(0, totalRead).toString('utf8');
    if (offset > 0) {
      const firstNewline = text.indexOf('\n');
      text = firstNewline < 0 ? '' : text.slice(firstNewline + 1);
    }
    return text
      .split(/\r?\n/)
      .map(line => line.trimEnd())
      .filter(line => line.trim().length > 0);
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
}

async function readRecentGatewayLogs(dataDir: string): Promise<{ lines: string[]; files: string[] }> {
  const [outTail, errTail] = await Promise.all([
    readTailLines(path.join(dataDir, 'server.out.log'), 16 * 1024),
    readTailLines(path.join(dataDir, 'server.err.log'), 16 * 1024),
  ]);
  const files: string[] = [];
  if (outTail !== null) files.push('server.out.log');
  if (errTail !== null) files.push('server.err.log');
  const outLines = outTail ?? [];
  const errLines = errTail ?? [];
  const errBudget = Math.min(errLines.length, Math.max(20, 60 - outLines.length));
  const outBudget = Math.min(outLines.length, 60 - errBudget);
  const lines = [
    ...outLines.slice(-outBudget),
    ...errLines.slice(-errBudget),
  ].map(redactGatewayLogLine);
  return { lines, files };
}

const diagnostics = networkDiagnostics(tailnetPeers);
const networkPolicy = createNetworkPolicy({
  directory: config.dataDir,
  lanConfigured: Boolean(config.phoneHttpsPort),
  tailscaleConfigured: Boolean(config.lanPort && config.lanHost === 'tailscale'),
  relayConfigured: Boolean(phoneIdentity),
  affected: affectedDevices,
  changed: (next, previous) => {
    configurePhoneNetwork(next);
    if (next.lanEnabled !== previous.lanEnabled ||
        next.tailscaleEnabled !== previous.tailscaleEnabled ||
        next.relayEnabled !== previous.relayEnabled ||
        next.preferred !== previous.preferred) pairing.workbench.routesChanged?.();
    desktopWorkbench?.notifyDeviceChange();
  },
});
const pairing = desktopPairing({
  codexStatus: () => codexBridge.getStatus(),
  recheck: () => {
    sessionConnections.recheck();
    desktopWorkbench?.notifyDeviceChange();
  },
  entry: () => {
    const tailnet = phoneEntry?.status();
    const lan = lanStatus();
    const relayStatus = relayConnector?.status();
    const relayReady = Boolean(relayStatus?.relayReady);
    return {
      urls: tailnet?.urls ?? [],
      ...lan,
      relayReady,
      routePolicy: phonePolicy(networkPolicy.read()),
      ready: Boolean(tailnet?.ready || lan.lanUrls.length || relayReady),
      label: '等待局域网、Tailscale 或自建中继连接',
    };
  },
  relay: {
    issuePairTickets: ttlMs => relayConnector ? relayConnector.issuePairTickets(ttlMs) : Promise.resolve([]),
    clearPairTickets: opts => relayConnector?.clearPairTickets(opts),
    grantDevice: appKey => relayConnector ? relayConnector.grantDevice(appKey) : Promise.resolve([]),
    getDeviceRelays: appKey => relayConnector ? relayConnector.getDeviceRelays(appKey) : Promise.resolve([]),
    getDisabledRelayIds: appKey => relayConnector ? relayConnector.getDisabledRelayIds(appKey) : [],
    isPairSocket: req => relayConnector?.getMeta(req.socket)?.kind === 'PAIR',
  },
  ownsPhoneSocket,
  version: gatewayVersion,
  startedAt: gatewayStartedAt,
  providerStatus: readProviderStatus,
  connectionSummary: getConnectionSummary,
  readRecentLogs: () => readRecentGatewayLogs(config.dataDir),
});
app.use(pairing);

desktopWorkbench = desktopWorkbenchRouter({
  pairing: pairing.workbench,
  network: {
    ...networkPolicy,
    read() {
      diagnostics.warm(() => desktopWorkbench?.notifyDeviceChange());
      return networkPolicy.read();
    },
    async probe() {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          Promise.allSettled([phoneEntry?.refresh(), privateLan?.refresh(), diagnostics.refresh()]),
          new Promise<void>(resolve => { timer = setTimeout(resolve, 3000); }),
        ]);
      } finally { clearTimeout(timer); }
      const relayStatus = relayConnector?.status();
      return {
        lanReady: Boolean(privateLan?.status().lanUrls.length),
        tailscaleReady: Boolean(phoneEntry?.status().ready),
        relayReady: Boolean(relayStatus?.relayReady),
        relayConnectedCount: relayStatus?.relayConnectedCount ?? 0,
        discoveryActive: privateLan?.discoveryActive() ?? false, checkedAt: Date.now(),
      };
    },
  },
  relay: {
    list: () => relayConnector?.listSanitizedNodes() ?? [],
    save: input => relayConnector
      ? relayConnector.saveNode(input as Parameters<RelayConnector['saveNode']>[0])
      : { ok: false, code: 'relay_unavailable', error: '自建中继服务暂不可用。' },
    toggle: (id, enabled) => relayConnector
      ? relayConnector.toggleNode(id, enabled)
      : { ok: false, code: 'relay_unavailable', error: '自建中继服务暂不可用。' },
    verify: async (id, mode) => {
      if (!relayConnector) {
        return { ok: false, code: 'relay_unavailable', error: '自建中继服务暂不可用。' };
      }
      const res = await relayConnector.verifyNode(id, mode ? { mode } : undefined);
      const relayNodes = relayConnector.listSanitizedNodes();
      const summary = {
        elapsedMs: res.elapsedMs,
        outerTlsVerified: res.outerTlsVerified,
        innerTlsVerified: res.innerTlsVerified,
        revocationVerified: res.revocationVerified,
        checkedAt: res.checkedAt,
        ...(res.verificationLevel ? { verificationLevel: res.verificationLevel } : {}),
        ...(res.connectMs !== undefined ? { connectMs: res.connectMs } : {}),
        ...(res.note ? { note: res.note } : {}),
      };
      if (!res.ok) {
        return {
          ok: false,
          ...(res.code ? { code: res.code } : {}),
          error: res.error ?? '中继节点验证失败。',
          ...(res.code !== 'not_found' ? { relayNodes, result: summary } : {}),
        };
      }
      return { ok: true, relayNodes, result: summary };
    },
    remove: id => relayConnector
      ? relayConnector.removeNode(id)
      : { ok: false, code: 'relay_unavailable', error: '自建中继服务暂不可用。' },
  },
  setDeviceAccess(id, access) {
    if (!authenticatedDevices().devices.some(device => device.id === id)) return false;
    const appKey = appKeyForDevice(config.dataDir, id);
    if (!appKey) return false;
    devicePermissions.set(appKey, access);
    if (access === 'paused') {
      pauseDevice(appKey);
      void relayConnector?.suspendAppKey(appKey);
    } else {
      void relayConnector?.resumeAppKey(appKey);
    }
    desktopWorkbench?.notifyDeviceChange();
    return true;
  },
  desktopToken: () => desktopWorkbenchToken?.record.token ?? '',
  port: () => desktopWorkbenchToken?.record.port ?? config.port,
  version: gatewayVersion,
  startedAt: gatewayStartedAt,
  lifetime: lifetime.signal,
  ownsPhoneSocket,
  readSession: req => authenticatedSession(req),
  isPasswordConfigured,
  getConnections: getConnectionSummary,
  getLastMobileReceiptAt: () => lastMobileReceiptAt,
  getNetworkStatus: () => {
    const tailnet = phoneEntry?.status();
    const lan = lanStatus();
    const relayStatus = relayConnector?.status();
    return {
      phoneLanReady: Boolean(tailnet?.ready || lan.lanUrls.length || relayStatus?.relayReady),
      lanUrls: lan.lanUrls,
      tailscaleUrls: tailnet?.urls ?? [],
      relayReady: Boolean(relayStatus?.relayReady),
      relayConnectedCount: relayStatus?.relayConnectedCount ?? 0,
    };
  },
  getDevices: () => {
    const currentPeers = tailnetPeers();
    return authenticatedDevices().devices.map(device => {
      const appKey = appKeyForDevice(config.dataDir, device.id);
      const presence = devicePresence(device.id, appKey);
      const route = appKey && presence.transport === 'Tailscale' ? diagnostics.lookup(appKey, currentPeers.get(appKey)) : {};
      return { ...device, ...presence, ...route, platform: appKey ? 'Android' : '浏览器',
        ...(appKey ? { access: devicePermissions.get(appKey) } : {}),
        deviceKey: workbenchDeviceKey(device.id, appKey) };
    });
  },
  readRecentLogs: () => readRecentGatewayLogs(config.dataDir),
  optionalCapabilities: () => ({
    ...detectDshCapability(),
    usageAvailable: true,
    butlerAvailable: Boolean(butler),
  }),
  actionLedger,
  codex: {
    getStatus: () => codexBridge.getStatus(),
    list: (cursor, fresh) => workspaceSnapshots.list(cursor, false, fresh),
    history: (threadId, limit) => historyCache.headPage(readCodex, threadId, limit),
    getPendingServerRequests: () => codexBridge.getPendingServerRequests(),
    getPendingQuestionIds: threadId => questionTracker.pendingIds(threadId),
    request: readCodex,
    onAction: (method, params) => {
      workspaceSnapshots.action(method, params);
      historyCache.action(method, params);
      if (method === 'thread/queue/add' && typeof params.threadId === 'string') {
        void queueDispatcher.track(params.threadId);
      }
    },
  },
  antigravity: {
    statusSnapshot: () => antigravity.statusSnapshot(),
    connectionStatus: () => antigravity.connectionStatus(),
    list: (limit, cursor) => antigravity.reads.list(limit, cursor),
    history: (id, limit) => antigravity.reads.history(id, limit),
    peekBlockers: (id, hint, signal) => antigravity.peekBlockers(id, hint, signal),
    rpc: antigravity.rpc,
  },
  claude: {
    statusSnapshot: () => claude.statusSnapshot(),
    connectionStatus: () => claude.connectionStatus(),
    list: (limit, cursor) => claude.reads.list(limit, cursor),
    history: (id, limit) => readClaudeHead(id, limit),
    rpc: claude.rpc,
  },
});

const requestSessions = new WeakMap<Request, { at: number; value: ReturnType<typeof readSessionCookie> }>();
function authenticatedSession(req: Request) {
  const prior = requestSessions.get(req);
  if (prior && Date.now() - prior.at < 1000) return prior.value;
  const value = readSessionCookie(req.headers.cookie, req.headers['user-agent']);
  requestSessions.set(req, { at: Date.now(), value });
  return value;
}
function isAuthenticated(req: Request): boolean {
  return Boolean(authenticatedSession(req));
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
    ...(process.env.NODE_ENV === 'development' ? ['http://127.0.0.1:5173', 'http://localhost:5173'] : [])
  ];
  return [
    ...new Set([
      ...(origin ? [origin] : []),
      ...config.allowedOrigins,
      ...lanStatus().lanUrls,
      ...(phoneEntry?.status().urls ?? []),
      ...(networkPolicy.read().relayEnabled ? ['https://agentrelay.local'] : []),
      ...defaults,
    ]),
  ];
}

function requireAuth(req: Request, res: Response, next: NextFunction): void {
  res.setHeader('Cache-Control', 'no-store');
  const session = authenticatedSession(req);
  if (!session) {
    res.status(401).json({ error: 'Authentication required.' });
    return;
  }
  if (session.scope === 'mobile' && !mobileApiAllowed(req.originalUrl.split('?')[0]!, req.method)) {
    res.status(403).json({ error: '手机会话没有主机管理权限。' }); return;
  }
  next();
}

function clientAddress(req: Request): string {
  return req.ip || req.socket.remoteAddress || 'unknown';
}

const loginBudget = new LoginBudget();
let settingUp = false;

app.get('/health', asyncRoute(async (req, res) => {
  const local = localSetupRequest(req);
  const providers = local ? await readProviderStatus() : undefined;
  res.json({
    ok: true,
    codex: codexBridge.getStatus(),
    transport: codexBridge.getTransport(),
    passwordConfigured: isPasswordConfigured(),
    ...(local
      ? {
          phoneLanReady: Boolean(lanStatus().lanUrls.length),
          version: gatewayVersion,
          startedAt: gatewayStartedAt,
          connections: getConnectionSummary(),
          providers,
        }
      : {})
  });
}));

app.get(
  '/api/auth/status',
  asyncRoute(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const configured = isPasswordConfigured();
    const authenticated = isAuthenticated(req);
    if (req.secure) logPhoneLink(authenticated ? 'auth-ok' : 'auth-rejected');
    res.json({
      configured,
      authenticated,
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
  res.json(await workspaceSnapshots.list(cursor, req.query.archived === 'true', req.query.fresh === '1'));
}));

app.use('/api/metadata', metadataRouter(requireAuth, metadataReader));
let backendUpdater: ReturnType<Parameters<typeof backendUpdateRouter>[2]> | undefined;
if (process.env.DESKDUO_NO_UPSTREAM_UPDATES !== '1') app.use('/api/remote-update', backendUpdateRouter(requireAuth, (req, res, next) => {
  // Update mutations require a browser's explicit same-origin JSON request.
  if (!isLocalRequest(req) || !req.is('application/json') || !req.get('origin') || !allowedOrigins().includes(req.get('origin')!)) {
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
    lanOrigins: lanStatus().lanUrls,
    lanWarning: config.phoneHttpsPort && !lanStatus().lanUrls.length ? '局域网 HTTPS 尚未就绪' : null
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
  isMobile: req => authenticatedSession(req)?.scope === 'mobile',
  authorizeDirectory: directory => fileAccess.authorizeDirectory(directory),
  localImages, recordQuestions, reportImageFailure, config, historyCache, latestContextUsage }));

app.use('/api/file-preview', filePreviewRouter(requireAuth, undefined, isAuthenticated, fileAccess, req => {
  const cookie = req.headers.cookie, agent = req.headers['user-agent'];
  return () => Boolean(readSessionCookie(cookie, agent));
}, { matches: req => authenticatedSession(req)?.scope === 'mobile', files: phonePreview }, req => {
  const origin = `${req.protocol}://${req.get('host')}`;
  return allowedOrigins().includes(origin) ? origin : undefined;
}));
app.use('/api/attachments', documentAttachmentRouter(requireAuth, (req, res, next) => {
  const nativePhone = !req.get('origin') && req.secure && readSessionCookie(req.headers.cookie)?.scope === 'mobile';
  if (!nativePhone && (!req.get('origin') || !allowedOrigins().includes(req.get('origin')!))) {
    res.status(403).json({ error: '不受信任的上传来源。' }); return;
  }
  next();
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
    const imagePath = requestedPath;
    const extension = path.extname(imagePath).toLowerCase();
    if (!imageExtensions.has(extension)) {
      res.status(415).json({ error: 'Only local image files are supported.' });
      return;
    }
    const files = authenticatedSession(req)?.scope === 'mobile' ? phonePreview : fileAccess;
    const retained = await localImages.open(imagePath, () => files.open(imagePath));
    if (!retained) {
      res.status(404).json({ error: 'Local image was not found.' });
      return;
    }
    await sendOpenedFile(req, res, retained);
  })
);

const handleUpgrade = (req: http.IncomingMessage, socket: Duplex, head: Buffer, phoneSocket = false) => {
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

    const rejectUpgrade = (statusLine: string) => {
      socket.end(`${statusLine}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
      setTimeout(() => { if (!socket.destroyed) socket.destroy(); }, 250).unref();
    };

    const relayMeta = phoneSocket ? relayConnector?.getMeta(req.socket) : undefined;
    if (relayMeta && relayMeta.kind !== 'DEVICE') {
      logPhoneLink('ws-rejected', 403);
      rejectUpgrade('HTTP/1.1 403 Forbidden');
      return;
    }

    const session = readSessionCookie(req.headers.cookie, req.headers['user-agent']);
    if (!session) {
      if (phoneSocket) logPhoneLink('ws-rejected', 401);
      rejectUpgrade('HTTP/1.1 401 Unauthorized');
      return;
    }
    if (relayMeta) {
      const cookieAppKey = registeredAppKey(config.dataDir, session.sid);
      if (!checkRelayUpgrade(relayMeta, cookieAppKey).allowed) {
        logPhoneLink('ws-rejected', 403);
        rejectUpgrade('HTTP/1.1 403 Forbidden');
        return;
      }
    }
    if ((phoneSocket && session.scope !== 'mobile') || (url.pathname === '/ws/terminal' && session.scope !== 'web') ||
        (session.scope === 'mobile' && sessionAccess(session.sid) === 'paused')) {
      if (phoneSocket) logPhoneLink('ws-rejected', 403);
      rejectUpgrade('HTTP/1.1 403 Forbidden');
      return;
    }
    if (url.pathname === '/ws/terminal' && req.socket.localPort !== config.port) {
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n'); socket.destroy(); return;
    }

    const target = url.pathname === '/ws/terminal' ? terminalWss : wss;
    target.handleUpgrade(req, socket, head, (ws) => {
      if (phoneSocket) {
        logPhoneLink('ws-open');
        ws.once('close', code => logPhoneLink('ws-close', code));
      }
      target.emit('connection', ws, req);
    });
  } catch {
    socket.destroy();
  }
};
server.on('upgrade', handleUpgrade);
const handlePhoneUpgrade = (req: http.IncomingMessage, socket: Duplex, head: Buffer) => handleUpgrade(req, socket, head, true);
if (phoneIdentity) {
  relayConnector = createRelayConnector({
    store: relayStore,
    phoneIdentity,
    requestListener: phoneApp,
    upgradeHandler: handlePhoneUpgrade,
    getActiveMobileAppKeys,
    isDevicePaused: appKey => devicePermissions.get(appKey) === 'paused',
    subscribeAuthRevocation: onAuthRevocation,
    onStatusChange: () => desktopWorkbench?.notifyDeviceChange(),
  });
}
function configurePhoneNetwork(settings: NetworkPreferences) {
  if (!phoneIdentity) return;
  if (!settings.lanEnabled) {
    privateLan?.close();
    privateLan = undefined;
  } else if (!privateLan && config.phoneHttpsPort) {
    privateLan = phoneLan(config.phoneHttpsPort, Promise.resolve(phoneIdentity), phoneApp, handlePhoneUpgrade, settings.discoveryEnabled);
  } else {
    privateLan?.setDiscoveryEnabled(settings.discoveryEnabled);
  }
  if (!settings.tailscaleEnabled) {
    void phoneEntry?.close();
    phoneEntry = undefined;
  } else if (!phoneEntry && config.lanPort && config.lanHost === 'tailscale') {
    const tailnetServer = https.createServer({ ...phoneIdentity, minVersion: 'TLSv1.2' }, phoneApp);
    tailnetServer.on('connection', () => logPhoneLink('tcp'));
    tailnetServer.on('secureConnection', () => logPhoneLink('tls'));
    tailnetServer.on('tlsClientError', () => logPhoneLink('tls-failed'));
    tailnetServer.on('error', error => { console.error('[Tailscale]', error.message); });
    tailnetServer.on('upgrade', handlePhoneUpgrade);
    tailnetServer.keepAliveTimeout = 75_000;
    tailnetServer.headersTimeout = 80_000;
    phoneEntry = tailnetListener(tailnetServer, config.lanPort);
  }
  relayConnector?.setEnabled(settings.relayEnabled);
}
configurePhoneNetwork(networkPolicy.read());

wss.on('connection', (socket, req) => {
  const { scope, identity } = peerIdentity(req);
  connectClient(socket, () => Boolean(readSessionCookie(req.headers.cookie, req.headers['user-agent'])), scope, identity);
  socket.on('message', (data) => {
    void handleClientMessage(socket, data.toString()).catch(() => socket.close(1011, 'Message handling failed'));
  });
  socket.on('error', () => disconnectClient(socket));
  socket.on('close', () => disconnectClient(socket));
});

function recordQuestions(threadId: string, items: unknown[], position?: import('../shared/question-continuation.js').QuestionPage): void {
  if (questionTracker.ingest(threadId, items, position)) {
    dispatchBroadcast({ type: 'questions.snapshot', counts: questionTracker.snapshot() });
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
  const questionEvent = /^(item|turn)\/(started|completed)$/.test(method);
  const questionThreadId = typeof params?.threadId === 'string' ? params.threadId : '';
  const previousQuestions = questionEvent ? questionTracker.pendingIds(questionThreadId) : new Set<string>();
  if (questionTracker.event(method, params ?? {})) {
    dispatchBroadcast({ type: 'questions.snapshot', counts: questionTracker.snapshot() });
  }
  if (questionEvent) {
    const added = [...questionTracker.pendingIds(questionThreadId)].filter(id => !previousQuestions.has(id));
    if (added.length) void pushNotifications.notifyQuestions(params ?? {}, added);
  }
  workspaceSnapshots.event(method, params ?? {});
  historyCache.event(method, params ?? {});
  if (method === 'item/started' || method === 'item/completed') {
    void localImages.remember(params?.item).catch(reportImageFailure);
  }
  if (method === 'turn/completed') {
    for (const item of params?.turn?.items ?? []) void localImages.remember(item).catch(reportImageFailure);
    void pushNotifications.notifyTurn(params ?? {});
  }
  ephemeralChats.record(method, params ?? {});
  dispatchBroadcast({ type: 'event', method, params });
  if (method === 'turn/completed' && params?.threadId) void queueDispatcher.drain(params.threadId);
});

function reportImageFailure(): void {
  console.warn('Could not retain a local image attachment.');
}
codexBridge.on('server-request', ({ requestId, method, params }) => {
  dispatchBroadcast({ type: 'server.request', requestId, method, params });
  void pushNotifications.notifyApproval(params ?? {}, method);
});
let bridgeWasReady = codexBridge.getStatus() === 'ready';
codexBridge.on('status', (status) => {
  if (status === 'ready') void queueDispatcher.recover();
  if (status !== 'ready' && bridgeWasReady) {
    eventJournal.reset();
    latestContextUsage.clear();
    metadataReader.clear();
    workspaceSnapshots.clear();
    historyCache.clear();
  }
  bridgeWasReady = status === 'ready';
  dispatchBroadcast({ type: 'bridge.status', status });
});
codexBridge.on('resolved', (requestId) => dispatchBroadcast({ type: 'server.request.resolved', requestId }));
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
  if (!(error instanceof UntrustedOriginError)) console.error('[request]', message);
  const status = error instanceof UntrustedOriginError || error instanceof FileAccessError ? error.status : 500;
  res.status(status).json({ error: status === 500 ? '服务器无法完成请求，请在电脑查看诊断日志。' : message });
});

server.listen(config.port, config.host, () => {
  const boundAddress = server.address();
  const boundPort = boundAddress && typeof boundAddress !== 'string' ? boundAddress.port : config.port;
  desktopWorkbenchToken = createDesktopWorkbenchToken({
    dataDir: config.dataDir,
    port: boundPort,
    startedAt: gatewayStartedAt,
  });
  console.log(`Codex Remote listening on http://${config.host}:${boundPort}`);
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
  desktopWorkbenchToken?.cleanup();
  pushNotifications.close();
  restartNotices?.close();
  sessionConnections.dispose();
  for (const client of terminalWss.clients) client.close();
  terminals.dispose();
  for (const client of clients) client.close();
  codexBridge.shutdown();
  const closingClaude = claude.close();
  void relayConnector?.close();
  void phoneEntry?.close();
  privateLan?.close();
  server.close(() => { void closingClaude.finally(() => process.exit(0)); });
  server.closeIdleConnections();
  setTimeout(() => process.exit(0), 15_000).unref();
}
