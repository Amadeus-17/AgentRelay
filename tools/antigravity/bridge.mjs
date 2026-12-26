import { appendFile, link, lstat, mkdir, open, readFile, readdir, realpath, rename, rmdir, stat, unlink, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { readGlobalNativeMetadata, readNativeConversationMetadata } from './native-metadata.mjs';
import { isBridgeEntry, withBridgeLock } from './bridge-lock.mjs';
import { createCatalogueWorker } from './catalog.mjs';
import { createConversationService, validCreateModel } from './conversation-service.mjs';
import { waitingMessages, removedMarker } from './native-queue.mjs';
import { createDesktopControls, isDesktopControlMode, validDesktopControlRequest } from './desktop-controls.mjs';
import { isOrchestratorId, validateAntigravityImages } from './native-models.mjs';

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const idleClaimShape = /^idle-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const eventNames = ['PreInvocation', 'PreToolUse', 'Stop'];
const isoNow = () => new Date().toISOString();
const qaModels = new Set(['claude-sonnet-5-5-low', 'claude-sonnet-5-5-medium', 'gemini-4-hydrogen-low']);
const imageModes = new Set(['idle', 'native', 'queue', 'native_model_send']);

const windowsCommandMaxUnits = 32_767;
const requestMaxBytes = 2 * 1024 * 1024;
const hookDiagnosticsMaxBytes = 256 * 1024;

async function installedStateFor(localAppData) {
  return path.join(await realpath(localAppData), 'DeskDuo', 'AntigravityBridge');
}

async function installedOwnership(configFile, state, entry) {
  const localAppData = process.env.LOCALAPPDATA || path.join(homedir(), 'AppData', 'Local');
  if (process.platform !== 'win32' || !path.isAbsolute(localAppData)) {
    throw Error('Expected a registered Windows Antigravity bridge');
  }
  const expected = await installedStateFor(localAppData);
  const ownership = JSON.parse(await readFile(path.join(state, 'registration.json'), 'utf8'));
  if (path.relative(expected, state) !== '' ||
    path.basename(configFile) !== 'config.json' ||
    !uuid.test(entry.installationId ?? '') || !Number.isFinite(Date.parse(entry.enabledAt)) ||
    entry.qaModelGuard !== undefined || ownership.installationId !== entry.installationId) {
    throw Error('Expected a registered Windows Antigravity bridge');
  }
  return ownership;
}

function quotedWindowsUnits(value) {
  if (value && !/[\s"]/.test(value)) return value.length;
  let units = value.length + 2;
  let backslashes = 0;
  for (const char of value) {
    if (char === '\\') { backslashes++; continue; }
    if (char === '"') units += backslashes + 1;
    backslashes = 0;
  }
  return units + backslashes;
}

export function fitsWindowsArgv(program, args) {
  // Account for the quoting applied by Node and the terminating NUL.
  return [program, ...args].reduce((total, arg) => total + quotedWindowsUnits(arg) + 1, 0) <= windowsCommandMaxUnits;
}

export async function loadBridgeConfig(configPath) {
  const configFile = await realpath(configPath);
  const state = path.dirname(configFile);
  const entry = JSON.parse(await readFile(configFile, 'utf8'));
  if (entry.scope === 'global') {
    if (entry.mode !== 'installed' || entry.project !== undefined) throw Error('Invalid global Antigravity scope');
    const ownership = await installedOwnership(configFile, state, entry);
    if (ownership.scope !== 'global' || ownership.projectId !== undefined || ownership.workspace !== undefined) {
      throw Error('Expected global Antigravity enrollment ownership');
    }
    return { state, scope: 'global', installationId: entry.installationId, enabledAt: entry.enabledAt };
  }
  const project = entry?.project;
  if (!uuid.test(project?.id ?? '') || typeof project.workspace !== 'string' || !path.isAbsolute(project.workspace)) {
    throw Error('Invalid Antigravity project');
  }
  const workspace = await realpath(project.workspace);
  if (entry.mode === 'installed') {
    const ownership = await installedOwnership(configFile, state, entry);
    const between = path.relative(workspace, state);
    const reverse = path.relative(state, workspace);
    if (ownership.scope === 'global' || ownership.projectId !== project.id
        || path.relative(ownership.workspace, workspace) !== ''
        || !(between.startsWith('..' + path.sep) || path.isAbsolute(between))
        || !(reverse.startsWith('..' + path.sep) || path.isAbsolute(reverse))) {
      throw Error('Expected the registered Windows Antigravity project and separate runtime state');
    }
  } else {
    if (entry.mode !== undefined) throw Error('Unsupported Antigravity bridge mode');
    const temp = await realpath(tmpdir());
    const local = path.relative(temp, workspace).split(path.sep);
    const other = path.relative(temp, state).split(path.sep);
    if (!/^deskduo-ag-qa-[\w-]+$/i.test(local[0]) || local.length < 2 ||
        local[0] !== other[0] || other.length < 2 ||
        !path.relative(workspace, state).startsWith('..' + path.sep)) {
      throw Error('Expected separate state and project directories in the same temporary QA directory');
    }
  }
  const guard = entry.qaModelGuard;
  if (guard !== undefined && (!uuid.test(guard?.conversationId ?? '') || !qaModels.has(guard?.model))) {
    throw Error('Invalid QA model guard');
  }
  return { state, project: { ...project, workspace }, qaModelGuard: guard,
    installationId: entry.mode === 'installed' ? entry.installationId : undefined,
    enabledAt: entry.mode === 'installed' ? entry.enabledAt : undefined };
}

async function enabled({ state, project, scope, installationId, enabledAt }) {
  try {
    const permit = JSON.parse(await readFile(path.join(state, 'permit.json'), 'utf8'));
    if (scope === 'global') return permit.scope === 'global' && permit.installationId === installationId
      && permit.enabledAt === enabledAt;
    if (installationId) return permit.projectId === project.id && permit.installationId === installationId
      && permit.enabledAt === enabledAt;
    return permit.projectId === project.id && Date.parse(permit.expiresAt) > Date.now();
  } catch {
    return false;
  }
}

const locked = withBridgeLock;

async function writeHookDiagnostic(configFile, row) {
  if (process.platform !== 'win32' || typeof configFile !== 'string' || !path.isAbsolute(configFile) ||
      path.basename(configFile).toLowerCase() !== 'config.json') return;
  const state = path.dirname(configFile);
  // Resolve only the known installed location. A broken config or a hook's
  // exported LOCALAPPDATA must not hide the reason, or redirect the log.
  const bases = new Set([process.env.LOCALAPPDATA, path.join(homedir(), 'AppData', 'Local')]);
  const roots = await Promise.all([...bases].filter(base => base && path.isAbsolute(base))
    .map(base => installedStateFor(base).catch(() => undefined)));
  if (!roots.some(root => root && path.relative(root, state) === '') ||
      path.relative(state, await realpath(state)) !== '') return;
  const file = path.join(state, 'hook-diagnostics.jsonl');
  const line = JSON.stringify(row) + '\n';
  await locked(state, async () => {
    const info = await lstat(file).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (info && (!info.isFile() || info.nlink !== 1)) return;
    if (info && info.size + Buffer.byteLength(line) > hookDiagnosticsMaxBytes) {
      await publishJson(file, row, true);
    } else {
      await appendFile(file, line);
    }
  }, '.hook-diagnostics-lock');
}

const eventCache = new Map();
async function readEvents(state) {
  const file = path.join(state, 'events.jsonl');
  let info;
  try { info = await stat(file); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  if (!info.isFile() || info.size > 32 * 1024 * 1024) throw Error('Bridge event journal exceeds safe read limit');
  const cached = eventCache.get(file);
  if (cached?.size === info.size && cached.mtime === info.mtimeMs) return cached.rows;
  const data = await readFile(file, 'utf8');
  const rows = [];
  for (const line of data.split('\n')) {
    if (!line || Buffer.byteLength(line) > 64 * 1024) continue;
    try {
      const row = JSON.parse(line);
      if (uuid.test(row?.id ?? '') && uuid.test(row?.conversationId ?? '') && Number.isFinite(Date.parse(row.at)) &&
          ['started', 'stopped', 'step', 'tool', 'attached'].includes(row.kind)) {
        rows.push({ ...row, conversationId: row.conversationId.toLowerCase() });
      }
    } catch { /* Ignore a damaged/truncated row; never invent an execution boundary. */ }
  }
  if (eventCache.size >= 8 && !eventCache.has(file)) eventCache.delete(eventCache.keys().next().value);
  eventCache.set(file, { size: info.size, mtime: info.mtimeMs, rows });
  return rows;
}

async function appendEvent(state, info) {
  const filename = path.join(state, 'events.jsonl');
  const current = await stat(filename).catch(error => { if (error.code !== 'ENOENT') throw error; });
  if ((current?.size ?? 0) >= 2 * 1024 * 1024) {
    // Keep each conversation's last start, stop and execution marker. These
    // are needed by queue/steer revision checks; tool spam is not history.
    const rows = await readEvents(state);
    const retained = new Set();
    const seen = new Set();
    for (let i = rows.length - 1; i >= 0; i--) {
      const row = rows[i];
      const kinds = [row.kind === 'started' || row.kind === 'stopped' ? row.kind : 'latest'];
      if (['started', 'stopped', 'step', 'tool'].includes(row.kind)) kinds.push('execution');
      for (const kind of kinds) {
        const key = row.conversationId + ':' + kind;
        if (!seen.has(key)) { seen.add(key); retained.add(i); }
      }
    }
    const contents = rows.filter((_, i) => retained.has(i)).map(row => JSON.stringify(row) + '\n').join('');
    if (Buffer.byteLength(contents) > 3 * 1024 * 1024) throw Error('Bridge event index requires maintenance');
    const temporary = filename + '.' + randomUUID() + '.tmp';
    try { await writeFile(temporary, contents, { flag: 'wx', mode: 0o600 }); await rename(temporary, filename); }
    finally { await unlink(temporary).catch(() => {}); }
  }
  let separator = '';
  try {
    const handle = await open(filename, 'r');
    try {
      const size = (await handle.stat()).size;
      if (size) {
        const tail = Buffer.alloc(1);
        const { bytesRead } = await handle.read(tail, 0, 1, size - 1);
        if (bytesRead === 1 && tail[0] !== 10) separator = '\n';
      }
    } finally { await handle.close(); }
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  await appendFile(filename, separator + JSON.stringify(info) + '\n');
  eventCache.delete(filename);
}

async function readRequests(state, enabledAt) {
  const directory = path.join(state, 'requests');
  const files = (await readdir(directory)).filter(name => name.endsWith('.json') && uuid.test(name.slice(0, -5)));
  const claimed = await readdir(path.join(state, 'claims')).catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (!claimed) return [];
  const receipts = await readdir(path.join(state, 'receipts')).catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (!receipts) return [];
  const settled = new Set(receipts);
  const claims = new Set(claimed);
  const queued = [];
  for (const name of files) {
    const opId = name.slice(0, -5);
    if (claims.has(opId) || settled.has(name) || settled.has(opId + '.dispatch')) continue;
    try {
      const requestPath = path.join(directory, name);
      if ((await stat(requestPath)).size > requestMaxBytes) continue;
      const request = JSON.parse(await readFile(requestPath, 'utf8'));
      if (typeof request.conversationId === 'string') request.conversationId = request.conversationId.toLowerCase();
      const nativeControl = isDesktopControlMode(request.mode);
      // Legacy writes without a receipt cannot be distinguished from a dispatch
      // that lost its claim. New requests carry an independent dispatch journal.
      if (request.dispatchJournal !== 1 && !['attach', 'native_models', 'native_pending', 'native_context'].includes(request.mode)) continue;
      const hasImagesField = request.images !== undefined;
      const validImages = hasImagesField ? validateAntigravityImages(request.images) : undefined;
      if (hasImagesField && (!imageModes.has(request.mode) || !validImages)) continue;
      if (request.opId !== opId || !uuid.test(request.conversationId ?? '') || !uuid.test(request.revision ?? '') ||
          !nativeControl && !['idle', 'native', 'steer', 'queue', 'stop_next', 'attach', 'create'].includes(request.mode) || !Number.isFinite(Date.parse(request.createdAt)) ||
          !Number.isFinite(Date.parse(request.expiresAt)) || typeof request.text !== 'string' ||
          !nativeControl && !['stop_next', 'attach'].includes(request.mode) && !request.text.trim() && !(imageModes.has(request.mode) && validImages) ||
          request.text.includes('\0') || request.text.length > windowsCommandMaxUnits) continue;
      if (nativeControl && !validDesktopControlRequest(request)) continue;
      if (request.mode === 'create' && (request.revision !== opId || !validCreateModel(request.model))) continue;
      if (enabledAt && Date.parse(request.createdAt) < Date.parse(enabledAt)) continue;
      queued.push(request);
    } catch (error) {
      if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
    }
  }
  return queued.sort((a, b) => Number(b.mode === 'native_queue_update') - Number(a.mode === 'native_queue_update') ||
    a.createdAt.localeCompare(b.createdAt) || a.opId.localeCompare(b.opId));
}

async function claim(state, opId, { journal = true } = {}) {
  try {
    await writeFile(path.join(state, 'claims', opId), '', { flag: 'wx' });
    if (journal) {
      const handle = await open(path.join(state, 'receipts', opId + '.dispatch'), 'wx');
      try { await handle.writeFile('claimed\n'); await handle.sync(); }
      finally { await handle.close(); }
    }
    return true;
  } catch (error) {
    if (error.code === 'EEXIST') return false;
    throw error;
  }
}

async function releaseIdleClaim(state, key) {
  if (typeof key !== 'string' || !idleClaimShape.test(key)) return;
  await locked(state, async () => {
    await unlink(path.join(state, 'claims', key)).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    await unlink(path.join(state, 'receipts', key + '.dispatch')).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
  });
}

async function publishJson(file, data, overwrite = false) {
  const staging = file + '.' + randomUUID() + '.tmp';
  await writeFile(staging, JSON.stringify(data) + '\n', { flag: 'wx' });
  try {
    if (overwrite) await rename(staging, file);
    else await link(staging, file);
  } finally {
    await unlink(staging).catch(error => { if (error.code !== 'ENOENT') throw error; });
  }
}

function receipt(state, request, status, code, dispatchedAt, createdConversationId, result) {
  return publishJson(path.join(state, 'receipts', request.opId + '.json'),
    { opId: request.opId, status, ...(code ? { code } : {}), ...(dispatchedAt ? { dispatchedAt } : {}),
      ...(createdConversationId ? { createdConversationId } : {}), ...(result ? { result } : {}) });
}

async function rejectRequest(state, request, code, options) {
  if (await claim(state, request.opId, options)) await receipt(state, request, 'state_changed', code);
}

const recentCancels = new Map();

async function reconcileStoppedBoundary(state, enabledAt, conversationId, expectedBoundaryId, expectedLatestId, {
  requireLatestUnchanged = false,
  settleMs = 0,
  now = Date.now,
} = {}) {
  if (!expectedBoundaryId) return false;
  return await locked(state, async () => {
    const events = await readEvents(state);
    const boundary = lastBoundary(events, conversationId);
    if (boundary?.kind !== 'started' || boundary.id !== expectedBoundaryId) return false;
    const latest = lastExecutionEvent(events, conversationId);
    if (requireLatestUnchanged && latest?.id !== expectedLatestId) return false;
    const latestAt = Date.parse(latest?.at ?? boundary.at);
    if (settleMs > 0 && Number.isFinite(latestAt) && now() - latestAt < settleMs) return false;
    const info = {
      id: randomUUID(),
      conversationId,
      at: isoNow(),
      kind: 'stopped',
      fullyIdle: true,
      terminationReason: 'USER_CANCELED',
    };
    await appendEvent(state, info);
    const pending = (await readRequests(state, enabledAt)).filter(request =>
      request.conversationId === conversationId &&
      (request.mode === 'steer' || request.mode === 'stop_next' ||
        (request.mode === 'queue' && request.revision === boundary.id)));
    for (const request of pending) {
      await rejectRequest(state, request, 'execution_changed');
    }
    return true;
  });
}

function lastBoundary(events, conversationId) {
  return events.findLast(event => event.conversationId === conversationId &&
    ['started', 'stopped'].includes(event.kind));
}

function matchesRequest(events, request, latest) {
  if (latest?.id === request.revision) return true;
  if (request.mode !== 'queue' || latest?.kind !== 'stopped') return false;
  const start = events.findLast(event => event.conversationId === request.conversationId && event.kind === 'started');
  return start?.id === request.revision;
}

function expired(request) {
  return Date.parse(request.expiresAt) <= Date.now();
}

const catalogueCache = new Map();
async function globalIds(cfg) {
  try {
    const file = path.join(cfg.state, 'catalog.json');
    const info = await stat(file);
    if (path.relative(file, await realpath(file)) !== '' || info.size > 16 * 1024 * 1024) return new Set();
    const cached = catalogueCache.get(file);
    if (cached?.installationId === cfg.installationId && cached.size === info.size && cached.mtime === info.mtimeMs) return cached.ids;
    const snapshot = JSON.parse(await readFile(file, 'utf8'));
    if (snapshot.installationId === cfg.installationId && Array.isArray(snapshot.items)) {
      const ids = new Set(snapshot.items.flatMap(row => typeof row?.id === 'string' && uuid.test(row.id)
        ? [row.id.toLowerCase()] : []));
      if (catalogueCache.size >= 8 && !catalogueCache.has(file)) catalogueCache.delete(catalogueCache.keys().next().value);
      catalogueCache.set(file, { installationId: cfg.installationId, size: info.size, mtime: info.mtimeMs, ids });
      return ids;
    }
  } catch { /* No positively verified global conversations available yet. */ }
  return new Set();
}

function lastExecutionEvent(events, conversationId) {
  return events.findLast(event => event.conversationId === conversationId &&
    ['started', 'stopped', 'tool', 'step'].includes(event.kind));
}

function nativeStateUnobserved(cfg, latest) {
  return !latest || Date.parse(latest.at) < Date.parse(cfg.enabledAt);
}

function hookLocalPath(value, profile) {
  if (typeof value !== 'string' || !value || value.length > 4096 || value.includes('\0')) return;
  const filePrefix = /^file:\/\/(?:localhost)?\//i.exec(value);
  if (filePrefix) {
    if (/[?#]/.test(value)) return;
    try { value = decodeURIComponent(value.slice(filePrefix[0].length)); } catch { return; }
    if (process.platform !== 'win32') value = '/' + value;
  } else if (/^~[\\/]/.test(value)) {
    value = path.join(profile, value.slice(2));
  } else if (/^\.gemini[\\/]/i.test(value)) {
    value = path.join(profile, value);
  }
  if (process.platform === 'win32' && /^\\\\\?\\[a-z]:\\/i.test(value)) value = value.slice(4);
  if (path.isAbsolute(value)) return path.normalize(value);
}

function beneath(directory, candidate) {
  if (!candidate) return false;
  const relative = path.relative(directory, candidate);
  return relative === '' || (relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative));
}

function hookDesktopScope(payload, profile = homedir()) {
  if (typeof payload?.conversationId !== 'string' || !uuid.test(payload.conversationId)) {
    return { transcriptMatches: false, matches: false };
  }
  const brain = path.join(profile, '.gemini', 'antigravity', 'brain');
  const expected = path.join(brain, payload.conversationId);
  const transcript = hookLocalPath(payload.transcriptPath, profile);
  const artifacts = hookLocalPath(payload.artifactDirectoryPath, profile);
  const transcriptMatches = beneath(expected, transcript);
  const conflict = !transcriptMatches && (beneath(brain, transcript) || ['antigravity-cli','antigravity-ide'].some(product =>
    beneath(path.join(profile, '.gemini', product), transcript)));
  // The Desktop also identifies the same conversation by its documented
  // artifact path. A legacy transcript pathname alone must not drop the Hook.
  return { transcriptMatches, matches: !conflict && (transcriptMatches || beneath(expected, artifacts)) };
}

export function isDesktopHook(payload, profile = homedir()) {
  return hookDesktopScope(payload, profile).matches;
}

async function validateWorkspace(payload, cfg, desktopMatches) {
  if (cfg.scope === 'global') return desktopMatches ?? isDesktopHook(payload);
  if (!Array.isArray(payload?.workspacePaths) || payload.workspacePaths.length !== 1 ||
      typeof payload.workspacePaths[0] !== 'string' || !path.isAbsolute(payload.workspacePaths[0]) ||
      typeof payload.conversationId !== 'string' || !uuid.test(payload.conversationId)) return false;
  try { return path.relative(cfg.project.workspace, await realpath(payload.workspacePaths[0])) === ''; }
  catch { return false; }
}

async function qaDecision(cfg, eventName, payload) {
  const guard = cfg.qaModelGuard;
  if (!guard || guard.conversationId.toLowerCase() !== payload.conversationId.toLowerCase()) return;
  if (eventName === 'PreInvocation') {
    const model = typeof payload.modelName === 'string' && /^[a-z0-9-]{1,80}$/.test(payload.modelName)
      ? payload.modelName : null;
    const invocation = payload.invocationNum;
    const accepted = model === guard.model && (invocation === 0 || invocation === 1);
    const recorded = await appendFile(path.join(cfg.state, 'qa-model.jsonl'),
      JSON.stringify({ at: isoNow(), model, invocation, accepted }) + '\n').then(() => true, () => false);
    if (!accepted || !recorded) return { terminationBehavior: 'terminate',
      injectSteps: [{ errorMessage: { userMessage: 'DeskDuo QA stopped before invoking a model outside the approved test.' } }] };
  }
  if (eventName === 'PreToolUse') {
    const call = payload.toolCall;
    const args = call?.args ?? {};
    const target = args.AbsolutePath ?? args.TargetFile ?? args.Path ?? args.path ?? args.filePath;
    const readme = path.join(cfg.project.workspace, 'README.md');
    if (['read_file', 'view_file'].includes(call?.name) && typeof target === 'string') {
      try {
        const resolved = await realpath(path.resolve(cfg.project.workspace, target));
        if (path.relative(readme, resolved) === '' && (await stat(resolved)).size <= 512) return;
      } catch { /* The permitted QA file is missing. */ }
    }
    return { decision: 'deny', reason: 'DeskDuo QA permits only reading the small test README.' };
  }
}

function neutralHookReply(eventName) {
  return eventName === 'Stop' ? { decision: 'stop' }
    : eventName === 'PreToolUse' ? { decision: 'allow' } : {};
}

export async function handleHook(cfg, eventName, payload, sendReply, diagnostic, desktopMatches) {
  const neutral = async decision => {
    await sendReply(neutralHookReply(eventName));
    return decision;
  };
  const checkPermit = async () => {
    const result = await enabled(cfg);
    if (diagnostic) diagnostic.enabled = result;
    return result;
  };
  if (!eventNames.includes(eventName)) return neutral('unsupported_event');
  if (!await checkPermit()) return neutral('disabled');
  if (!await validateWorkspace(payload, cfg, desktopMatches)) return neutral('scope_mismatch');
  if (payload.hookEventName != null && payload.hookEventName !== eventName) return neutral('event_mismatch');
  const { state } = cfg;
  const conversationId = payload.conversationId.toLowerCase();
  if (cfg.qaModelGuard && cfg.qaModelGuard.conversationId.toLowerCase() !== conversationId) {
    return neutral('qa_conversation_mismatch');
  }
  const denied = await qaDecision(cfg, eventName, payload);
  if (denied) {
    await sendReply(denied);
    return 'qa_denied';
  }
  const invocation = payload.invocationNum;
  const kind = eventName === 'Stop' ? 'stopped' : eventName === 'PreToolUse' ? 'tool'
    : invocation === 0 ? 'started' : 'step';
  if (eventName === 'PreInvocation' && (!Number.isSafeInteger(invocation) || invocation < 0)) {
    return neutral('invalid_invocation');
  }

  let recorded = 'event_recorded';
  const steering = await locked(state, async () => {
    if (!await checkPermit()) { recorded = 'disabled'; return; }
    const events = await readEvents(state);
    const boundary = lastBoundary(events, conversationId);
    if (kind === 'step' && events.slice(events.lastIndexOf(boundary) + 1).some(event =>
      event.conversationId === conversationId && event.kind === 'step' && event.invocation >= invocation)) {
      recorded = 'duplicate_step';
      return;
    }
    const info = { id: randomUUID(), conversationId, at: isoNow(), kind };
    if (eventName === 'PreInvocation') info.invocation = invocation;
    if (kind === 'stopped') {
      if (typeof payload.fullyIdle === 'boolean') info.fullyIdle = payload.fullyIdle;
      const reason = payload.terminationReason;
      if (typeof reason === 'string' && /^[A-Z_]{1,64}$/.test(reason)) info.terminationReason = reason;
    }
    await appendEvent(state, info);

    if (kind === 'tool') return;
    const pending = (await readRequests(state, cfg.enabledAt)).filter(request =>
      (request.mode === 'steer' || request.mode === 'stop_next') && request.conversationId === conversationId)
      .sort((first, second) => Number(second.mode === 'stop_next') - Number(first.mode === 'stop_next'));
    if (kind === 'started' || kind === 'stopped') {
      for (const request of pending) {
        if (kind === 'stopped' || request.revision !== info.id) {
          await rejectRequest(state, request, 'execution_changed');
        }
      }
      return;
    }
    for (const request of pending) {
      if (expired(request) || boundary?.kind !== 'started' || boundary.id !== request.revision) {
        await rejectRequest(state, request, 'execution_changed');
      } else if (await claim(state, request.opId)) return request;
    }
  });

  if (!steering) return neutral(recorded);
  let replied = false;
  try {
  if (!await checkPermit() || expired(steering) ||
      await locked(state, async () => lastBoundary(await readEvents(state), conversationId)?.id) !== steering.revision) {
    await receipt(state, steering, 'state_changed', 'execution_changed');
    return neutral('execution_changed');
  }
  try { replied = true; await sendReply(steering.mode === 'stop_next' ? { terminationBehavior: 'terminate' }
    : { injectSteps: [{ userMessage: steering.text }] }); }
  catch {
    await receipt(state, steering, 'unknown', 'hook_output_failed');
    return 'reply_error';
  }
  await receipt(state, steering, 'applied');
  return steering.mode === 'stop_next' ? 'stop_next_applied' : 'steer_applied';
  } catch {
    await receipt(state, steering, 'unknown', 'hook_operation_unconfirmed').catch(() => {});
    return replied ? 'receipt_error' : neutral('operation_error');
  }
}

export async function findAgentapi(env = process.env, windows = process.platform === 'win32') {
  if (windows) {
    // The App's generated agentapi.bat forwards to this native subcommand.
    // Reuse the Sidecar environment and avoid invoking the batch file for writes.
    const roots = [];
    if (env.LOCALAPPDATA && path.isAbsolute(env.LOCALAPPDATA)) roots.push(path.join(env.LOCALAPPDATA, 'Programs', 'Antigravity'));
    for (const base of [env.ProgramFiles, env['ProgramFiles(x86)']]) {
      if (base && path.isAbsolute(base)) roots.push(path.join(base, 'Antigravity'));
    }
    for (const directory of roots) {
      const native = path.join(directory, 'resources', 'bin', 'language_server.exe');
      try {
        if ((await stat(path.join(directory, 'Antigravity.exe'))).isFile() && (await stat(native)).isFile()
          && path.relative(native, await realpath(native)) === '') {
          return { executable: native, idleTransport: 'native', argsPrefix: ['agentapi'] };
        }
      } catch { /* This is not an Antigravity installation. */ }
    }
    // The host credentials are needed by the official native agentapi. Never
    // pass them to an arbitrary executable discovered through Windows PATH.
    return;
  }
  let metadataOnly;
  for (const entry of (env.PATH ?? '').split(path.delimiter)) {
    const dir = entry.replace(/^"(.*)"$/, '$1');
    if (!path.isAbsolute(dir)) continue;
    const names = windows ? ['agentapi.exe', 'agentapi.cmd', 'agentapi.bat'] : ['agentapi'];
    for (const name of names) {
      const executable = path.join(dir, name);
      try {
        if (!(await stat(executable)).isFile() || path.relative(executable, await realpath(executable)) !== '') continue;
        if (!/\.(cmd|bat)$/i.test(name)) return { executable, idleTransport: 'native', argsPrefix: [] };
        metadataOnly ??= { executable, idleTransport: 'cmd' };
      } catch {}
    }
  }
  return metadataOnly;
}

export function buildAgentapiCommand(cli, request) {
  if (!uuid.test(request.conversationId) || !request.text.trim() || request.text.includes('\0') ||
      request.images !== undefined || cli.idleTransport !== 'native') return;
  if (process.platform === 'win32' && path.extname(cli.executable).toLowerCase() !== '.exe') return;
  const args = [...(cli.argsPrefix ?? []), 'send-message', request.conversationId, ...(request.text.trimStart().startsWith('-') ? ['--'] : []), request.text];
  if (process.platform === 'win32' && !fitsWindowsArgv(cli.executable, args)) return;
  return { program: cli.executable, args, opts: {} };
}

function launch(command) {
  return new Promise(resolve => {
    const p = spawn(command.program, command.args, {
      ...command.opts, shell: false, windowsHide: true, stdio: 'ignore', timeout: 30000,
    });
    p.once('error', error => resolve(['ENOENT', 'EACCES', 'EPERM', 'ENAMETOOLONG', 'EINVAL'].includes(error.code) ? 'failed' : 'unknown'));
    p.once('close', status => resolve(status === 0 ? 'accepted' : 'unknown'));
  });
}

async function attachHistory(cfg, cli, request, readMetadata) {
  const { state, project } = cfg;
  if (cfg.scope === 'global') {
    const known = !expired(request) && await enabled(cfg) && (await globalIds(cfg)).has(request.conversationId);
    await receipt(state, request, known ? 'applied' : 'failed', known ? undefined : 'history_not_verified');
    return;
  }
  let metadata;
  try {
    metadata = await readMetadata(cli, { conversationId: request.conversationId,
      projectId: project.id, workspace: project.workspace });
  } catch { /* The read-only native command is unavailable. */ }
  if (!metadata?.wasVerified || expired(request) || !await enabled(cfg)) {
    await receipt(state, request, 'failed', 'history_not_verified');
    return;
  }
  await locked(state, async () => {
    if (!await enabled(cfg)) return;
    const events = await readEvents(state);
    if (!events.some(event => event.conversationId === request.conversationId)) {
      await appendEvent(state, {
        id: randomUUID(), conversationId: request.conversationId, at: metadata.createdAt ?? isoNow(), kind: 'attached',
      });
    }
    await receipt(state, request, 'applied');
  });
}

// A queue can still belong to the bridge, or the desktop can already have
// accepted the message. Claim the former under the dispatch lock. For the
// latter require a live native marker tied to the original operation.
async function updateQueue(cfg, action, local, controls, root) {
  const { state } = cfg;
  const { conversationId, targetOpId } = action;
  const changed = { status: 'state_changed', code: 'queue_changed' };
  const allowed = async () => !expired(action) && await enabled(cfg) && (await globalIds(cfg)).has(conversationId);
  const waiting = async () => (await waitingMessages(cfg, conversationId, root))
    .find(({ request }) => request.opId === targetOpId);
  const entry = local ? undefined : await waiting();
  const original = local ?? entry?.request;
  if (!original || !controls.updateQueue) return changed;

  if (local && action.action === 'cancel') {
    await receipt(state, original, 'failed', 'queue_cancelled');
    return { status: 'applied' };
  }
  const valid = async () => {
    if (!await allowed()) return false;
    if (!local) return true;
    return !expired(local) && locked(state, async () => {
      const events = await readEvents(state);
      return matchesRequest(events, local, lastBoundary(events, conversationId));
    });
  };
  const native = entry && {
    id: entry.id,
    async claimWaiting() {
      const current = await waiting();
      if (current?.id !== entry.id || JSON.stringify(current.request) !== JSON.stringify(original)) return false;
      // Keep a fence even if the desktop loses its response. A timeout is
      // never permission to issue another delete or a duplicate send.
      return claim(state, 'delivery-' + entry.id, { journal: false });
    },
    async confirmRemoved() {
      for (let i = 0; i < 5; i++) {
        if (i) await sleep(75);
        if (await removedMarker(conversationId, entry.id, root)) return true;
      }
      return false;
    },
  };
  const outcome = await controls.updateQueue(action.action, original, valid, native);
  const cancelled = action.action === 'cancel' && outcome.status === 'applied';
  const sent = action.action === 'send_now' && outcome.status === 'accepted';
  if (local || outcome.removed || cancelled) {
    const status = cancelled ? 'failed' : outcome.status;
    const code = cancelled ? 'queue_cancelled' : outcome.code;
    if (local) await receipt(state, original, status, code, outcome.dispatchedAt, undefined, outcome.result);
    else {
      await publishJson(path.join(state, 'receipts', targetOpId + '.json'), {
        opId: targetOpId, status, code, dispatchedAt: outcome.dispatchedAt, result: outcome.result,
      }, true);
      if ((cancelled || !sent && status !== 'unknown') && original.mode === 'idle') {
        await releaseIdleClaim(state, 'idle-' + conversationId + '-' + original.revision);
      }
    }
  }
  if (sent || cancelled) return { status: 'applied', dispatchedAt: outcome.dispatchedAt };
  if (outcome.removed && outcome.status !== 'unknown') return { status: 'failed', code: 'queue_removed_send_failed' };
  return outcome;
}

export async function idleTick(cfg, cli, send = launch, readMetadata = readNativeConversationMetadata, creation, controls, options = {}) {
  const { state } = cfg;
  const dispatch = await locked(state, async () => {
    if (!await enabled(cfg)) return;
    const events = await readEvents(state);
    let verified;
    const requests = await readRequests(state, cfg.enabledAt);
    for (const item of requests) {
      const readOnly = ['native_models', 'native_pending', 'native_context', 'attach'].includes(item.mode);
      if (options.lane === 'read' && !readOnly || options.lane === 'write' && readOnly) continue;
      if (cfg.qaModelGuard && item.conversationId !== cfg.qaModelGuard.conversationId.toLowerCase()) continue;
      if (item.mode === 'create') {
        if (expired(item)) await rejectRequest(state, item, 'request_expired');
        else if (cfg.scope !== 'global' || !creation) await rejectRequest(state, item, 'create_unavailable');
        else if (await claim(state, item.opId)) return { request: item };
        continue;
      }
      if (cfg.scope === 'global') {
        verified ??= await globalIds(cfg);
        const hookObserved = ['steer', 'stop_next'].includes(item.mode) && events.some(event =>
          event.conversationId === item.conversationId && Date.parse(event.at) >= Date.parse(cfg.enabledAt));
        if (!verified.has(item.conversationId) && !hookObserved) {
          await rejectRequest(state, item, 'history_not_verified', { journal: !readOnly });
          continue;
        }
      }
      if (isDesktopControlMode(item.mode)) {
        if (expired(item)) await rejectRequest(state, item, 'request_expired', { journal: !readOnly });
        else if (cfg.scope !== 'global' || !controls) await rejectRequest(state, item, 'native_unavailable', { journal: !readOnly });
        else if (await claim(state, item.opId, { journal: !readOnly })) {
          if (item.mode === 'native_queue_update') {
            const local = requests.find(row => row.opId === item.targetOpId && row.mode === 'queue' &&
              row.conversationId === item.conversationId);
            if (local && (expired(local) || !matchesRequest(events, local, lastBoundary(events, local.conversationId)) ||
                !await claim(state, local.opId))) {
              await receipt(state, item, 'state_changed', 'queue_changed');
              return;
            }
            return { request: item, local };
          }
          const preBoundary = lastBoundary(events, item.conversationId);
          const preLatest = lastExecutionEvent(events, item.conversationId);
          return {
            request: item,
            preBoundaryId: preBoundary?.kind === 'started' ? preBoundary.id : undefined,
            preLatestId: preLatest?.id,
          };
        }
        continue;
      }
      if (item.mode === 'attach') {
        if (expired(item)) await rejectRequest(state, item, 'request_expired', { journal: false });
        else if (await claim(state, item.opId, { journal: false })) return { request: item };
        continue;
      }
      const boundary = lastBoundary(events, item.conversationId);
      const latest = lastExecutionEvent(events, item.conversationId);
      if (item.mode === 'native') {
        if (cfg.scope !== 'global' || expired(item) || item.revision !== item.conversationId ||
          !nativeStateUnobserved(cfg, latest)) {
          await rejectRequest(state, item, 'execution_changed');
        } else if (await claim(state, item.opId)) {
          return { request: item };
        }
        continue;
      }
      if (expired(item) || !matchesRequest(events, item, boundary) ||
          boundary?.kind === 'stopped' && latest?.id !== boundary.id) {
        await rejectRequest(state, item, 'execution_changed');
      } else if (cfg.scope === 'global' && item.mode === 'queue' && boundary?.kind === 'stopped' &&
          boundary.fullyIdle === false && item.revision === boundary.id && await claim(state, item.opId)) {
        // No foreground run to wait on. Let the desktop own this explicit
        // WHEN_IDLE message without reserving the ordinary input slot.
        return { request: item, idleRevision: boundary.id };
      } else if (boundary?.kind === 'stopped' &&
          (item.mode === 'idle' && typeof boundary.fullyIdle === 'boolean' || item.mode === 'queue' && boundary.fullyIdle === true) &&
          await claim(state, item.opId)) {
        const command = cfg.scope === 'global' ? undefined : buildAgentapiCommand(cli, item);
        const idleClaimKey = 'idle-' + item.conversationId + '-' + boundary.id;
        if (cfg.scope !== 'global' && !command) {
          await receipt(state, item, 'failed', cli.idleTransport === 'native' ? 'text_exceeds_native_limit' : 'native_sender_unavailable');
        } else if (await claim(state, idleClaimKey, { journal: false })) {
          // A successful submit may precede the next PreInvocation. A second
          // operation must wait for a new idle revision, even with a fresh ID.
          return { request: item, command, idleRevision: boundary.id, idleClaimKey };
        } else {
          await receipt(state, item, 'state_changed', 'execution_changed');
        }
      }
    }
  });
  if (!dispatch) return;
  const { request, command, idleRevision, idleClaimKey, preBoundaryId, preLatestId } = dispatch;
  try {
  if (request.mode === 'attach') return await attachHistory(cfg, cli, request, readMetadata);
  if (request.mode === 'create') {
    let chosen = request.model;
    if (chosen === 'follow-desktop' || isOrchestratorId(chosen)) {
      const picker = await controls?.modelMenu?.(await selectedDesktopModel(), true);
      if (chosen === 'follow-desktop') chosen = picker?.desktopId;
      if (!chosen || !picker?.models.some(entry => entry.id === chosen)) {
        await receipt(state, request, 'failed', 'create_rejected');
        return;
      }
    }
    const result = await creation.create({ ...request, model: chosen }, async () => !expired(request) && await enabled(cfg));
    await receipt(state, request, result.status, result.code, result.dispatchedAt, result.createdConversationId);
    return result.createdConversationId;
  }
  if (request.mode === 'native_queue_update') {
    const result = await updateQueue(cfg, request, dispatch.local, controls, options.brainRoot);
    await receipt(state, request, result.status, result.code, result.dispatchedAt);
    return;
  }
  if (isDesktopControlMode(request.mode)) {
    const result = await controls.handle(request, async () => !expired(request) && await enabled(cfg) &&
      (await globalIds(cfg)).has(request.conversationId));
    if (request.mode === 'native_pending' && result.status === 'applied' && result.result) {
      const items = await waitingMessages(cfg, request.conversationId, options.brainRoot);
      if (items.length) result.result.waitingDelivery = items.slice(0, 8).map(({ request: target }) => ({
        opId: target.opId, preview: target.text.slice(0, 160), hasImages: Boolean(target.images?.length),
      }));
    }
    const nowFn = options.now ?? Date.now;
    const idleSyncSettleMs = options.idleSyncSettleMs ?? 2_500;
    if (request.mode === 'native_cancel' && (result.status === 'accepted' || result.status === 'applied')) {
      const nowMs = nowFn();
      if (recentCancels.size >= 64 && !recentCancels.has(request.conversationId)) {
        recentCancels.delete(recentCancels.keys().next().value);
      }
      recentCancels.set(request.conversationId, nowMs);
      if (result.result?.runState === 'idle') {
        await reconcileStoppedBoundary(state, cfg.enabledAt, request.conversationId, preBoundaryId, preLatestId, {
          requireLatestUnchanged: false,
          settleMs: 0,
          now: nowFn,
        }).catch(() => {});
        recentCancels.delete(request.conversationId);
      }
    } else if (request.mode === 'native_pending' && result.status === 'applied' && result.result?.runState === 'idle') {
      const cancelAt = recentCancels.get(request.conversationId);
      const recentCancel = cancelAt !== undefined && nowFn() - cancelAt <= 30_000;
      if (cancelAt !== undefined && !recentCancel) recentCancels.delete(request.conversationId);
      const reconciled = await reconcileStoppedBoundary(state, cfg.enabledAt, request.conversationId, preBoundaryId, preLatestId, {
        requireLatestUnchanged: !recentCancel,
        settleMs: recentCancel ? 0 : idleSyncSettleMs,
        now: nowFn,
      }).catch(() => false);
      if (reconciled && recentCancel) recentCancels.delete(request.conversationId);
    }
    await receipt(state, request, result.status, result.code, result.dispatchedAt, undefined, result.result);
    return;
  }
  // The official send call has no compare-and-set guard, so check the observed
  // state again immediately before dispatch and never retry an ambiguous send.
  const stillAllowed = async () => {
    if (expired(request) || !await enabled(cfg)) return false;
    const latest = await locked(state, async () => lastExecutionEvent(await readEvents(state), request.conversationId));
    if (request.mode === 'native') return nativeStateUnobserved(cfg, latest) && (await globalIds(cfg)).has(request.conversationId);
    return latest?.id === idleRevision;
  };
  if (cfg.scope === 'global') {
    const result = controls ? await controls.sendCurrentModel(request, stillAllowed)
      : { status: 'failed', code: 'native_sender_unavailable' };
    await receipt(state, request, result.status, result.code, result.dispatchedAt, undefined,
      result.result);
    if (idleClaimKey && !result.dispatchedAt && (result.status === 'state_changed' || result.status === 'failed')) {
      await releaseIdleClaim(state, idleClaimKey).catch(() => {});
    }
    return;
  }
  if (!command || !await stillAllowed()) {
    await receipt(state, request, 'state_changed', 'execution_changed');
    if (idleClaimKey) await releaseIdleClaim(state, idleClaimKey).catch(() => {});
    return;
  }
  const dispatchedAt = isoNow();
  const status = await send(command);
  await receipt(state, request, status, status === 'unknown' ? 'agentapi_no_confirmation' : undefined, dispatchedAt);
  } catch {
    await receipt(state, request, 'unknown', 'bridge_operation_unconfirmed').catch(() => {});
  }
}

let cleanupCursor = 0;
let dispatchCleanupCursor = 0;
export async function pruneCompletedOperations(state) {
  const directory = path.join(state, 'requests');
  const files = (await readdir(directory)).filter(name => name.endsWith('.json') && uuid.test(name.slice(0, -5)));
  const count = Math.min(256, files.length);
  for (let i = 0; i < count; i++) {
    const name = files[(cleanupCursor + i) % files.length];
    const requestFile = path.join(directory, name);
    try {
      const info = await lstat(requestFile);
      if (!info.isFile() || info.isSymbolicLink() || info.mtimeMs > Date.now() - 7 * 86400000 || info.size > requestMaxBytes) continue;
      const request = JSON.parse(await readFile(requestFile, 'utf8'));
      if (request.opId !== name.slice(0, -5) || !Number.isFinite(Date.parse(request.expiresAt)) || Date.parse(request.expiresAt) > Date.now() - 7 * 86400000) continue;
      const receiptFile = path.join(state, 'receipts', name);
      const result = JSON.parse(await readFile(receiptFile, 'utf8'));
      if (result.opId !== request.opId || !['applied', 'failed', 'state_changed'].includes(result.status)) continue;
      // Delete the request first: after a crash an orphan receipt is harmless,
      // whereas deleting its claim while the request survived could replay it.
      await unlink(requestFile);
      await unlink(path.join(state, 'claims', request.opId)).catch(() => {});
      await unlink(receiptFile).catch(() => {});
      await unlink(path.join(state, 'receipts', request.opId + '.dispatch')).catch(() => {});
    } catch { /* Preserve unconfirmed/corrupt operations for local inspection. */ }
  }
  cleanupCursor = files.length ? (cleanupCursor + count) % files.length : 0;

  const receiptsDirectory = path.join(state, 'receipts');
  const dispatchFiles = (await readdir(receiptsDirectory).catch(error => {
    if (error.code === 'ENOENT') return [];
    throw error;
  })).filter(name => name.endsWith('.dispatch') && uuid.test(name.slice(0, -9)));
  const dispatchCount = Math.min(256, dispatchFiles.length);
  const orphanCutoff = Date.now() - 3600_000;
  for (let i = 0; i < dispatchCount; i++) {
    const name = dispatchFiles[(dispatchCleanupCursor + i) % dispatchFiles.length];
    const opId = name.slice(0, -9);
    const dispatchFile = path.join(receiptsDirectory, name);
    try {
      const info = await lstat(dispatchFile);
      if (!info.isFile() || info.isSymbolicLink() || info.mtimeMs >= orphanCutoff) continue;
      const requestMissing = await lstat(path.join(directory, opId + '.json'))
        .then(() => false, error => error.code === 'ENOENT');
      if (!requestMissing) continue;
      await unlink(dispatchFile);
    } catch { /* Preserve unreadable or in-flight dispatch journals. */ }
  }
  dispatchCleanupCursor = dispatchFiles.length ? (dispatchCleanupCursor + dispatchCount) % dispatchFiles.length : 0;
}

// Only read the selected enum from the desktop app state. The state file
// itself and the native enum never cross the sidecar boundary.
async function selectedDesktopModel() {
  const source = path.join(homedir(), '.gemini', 'antigravity', 'antigravity_state.pbtxt');
  try {
    const info = await lstat(source);
    if (!info.isFile() || info.size > 1024 * 1024) return;
    const data = await readFile(source, 'utf8');
    return /^last_selected_agent_model:\s*(MODEL_[A-Z0-9_]+)\s*$/m.exec(data)?.[1];
  } catch { return undefined; }
}

async function sidecar(cfg) {
  const cli = await findAgentapi();
  if (!cli) throw Error('Official agentapi is not available in the Sidecar environment');
  const heartbeat = path.join(cfg.state, 'heartbeat.json');
  const projectsDirectory = path.join(homedir(), '.gemini', 'config', 'projects');
  const creation = cfg.scope === 'global' ? createConversationService({ projectsDirectory }) : undefined;
  const controls = cfg.scope === 'global' ? createDesktopControls({
    async readActiveRun(id) {
      const boundary = await locked(cfg.state, async () => lastBoundary(await readEvents(cfg.state), id));
      return boundary?.kind === 'started' ? boundary : undefined;
    },
    async readBackgroundRun(id) {
      const latest = await locked(cfg.state, async () => lastExecutionEvent(await readEvents(cfg.state), id));
      return latest?.kind === 'stopped' && latest.fullyIdle === false ? latest : undefined;
    },
  }) : undefined;
  let dispatchHealthy = true;
  let createProjects = [];
  let modelMenu;
  let nextModelProbe = 0;
  let probingModels = false;
  const refreshModels = async () => {
    if (!controls || probingModels || Date.now() < nextModelProbe) return;
    probingModels = true;
    try {
      const menu = await controls.modelMenu(await selectedDesktopModel());
      modelMenu = menu.models.length ? menu : undefined;
    } catch { modelMenu = undefined; }
    finally { probingModels = false; nextModelProbe = Date.now() + 15_000; }
  };
  let nextProjectProbe = 0;
  let probingProjects = false;
  const refreshCreateProjects = async () => {
    if (!creation || probingProjects || Date.now() < nextProjectProbe) return;
    probingProjects = true;
    try { createProjects = await creation.projects(); }
    catch { createProjects = []; }
    finally { probingProjects = false; nextProjectProbe = Date.now() + 15_000; }
  };
  const catalogue = cfg.scope === 'global' ? createCatalogueWorker({
    directory: cfg.state,
    transcriptRoot: path.join(homedir(), '.gemini', 'antigravity', 'brain'),
    installationId: cfg.installationId,
    lookup: id => readGlobalNativeMetadata(cli, id, projectsDirectory),
    isAllowed: () => enabled(cfg),
  }) : undefined;
  const beat = async () => {
    if (await enabled(cfg)) {
      void refreshCreateProjects();
      void refreshModels();
      await publishJson(heartbeat, { at: isoNow(), idleTransport: cli.idleTransport,
        queue: dispatchHealthy && cli.idleTransport === 'native', stopNext: dispatchHealthy, attachHistory: dispatchHealthy,
        ...(dispatchHealthy ? { backgroundSend: 1 } : { degraded: 'bridge_dispatch_unavailable' }),
        ...(createProjects.length ? { createConversation: true, createProjects } : {}),
        ...(dispatchHealthy && modelMenu ? { modelMenu } : {}),
        ...(controls && dispatchHealthy ? { nativeControls: 1, queueActions: 1 } : {}) }, true);
    }
  };
  await refreshCreateProjects();
  await beat();
  const timer = setInterval(() => { void beat().catch(() => {}); }, 2000);
  try {
    let writing;
    let nextCleanup = 0;
    while (await enabled(cfg)) {
      // A model send can take 30 seconds. Read-only control requests have an
      // independent lane, while one writer remains globally serialized.
      if (!writing) {
        writing = idleTick(cfg, cli, undefined, undefined, createProjects.length ? creation : undefined, controls, { lane: 'write' })
          .then(created => { if (created) catalogue?.requestScan(); })
          .catch(() => {}).finally(() => { writing = undefined; });
      }
      await idleTick(cfg, cli, undefined, undefined, undefined, controls, { lane: 'read' })
        .then(() => { dispatchHealthy = true; }, () => { dispatchHealthy = false; });
      if (catalogue) void catalogue.tick().catch(() => {});
      if (Date.now() >= nextCleanup) {
        nextCleanup = Date.now() + 60_000;
        void pruneCompletedOperations(cfg.state).catch(() => {});
      }
      await sleep(400);
    }
    await writing;
  } finally {
    clearInterval(timer);
  }
}

async function readPayload(input) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of input) {
    bytes += chunk.length;
    if (bytes > 2 * 1024 * 1024) throw Error('Hook payload too large');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8').replace(/^\uFEFF/, ''));
}

async function main() {
  const [mode, configFile, event] = process.argv.slice(2);
  if (mode === 'hook') {
    const diagnostic = {
      event: eventNames.includes(event) ? event : null,
      at: isoNow(), conversationId: null, transcriptMatches: null, enabled: null,
      decision: 'payload_error',
    };
    let wrote = false;
    const send = (reply) => new Promise((resolve, reject) => {
      wrote = true;
      process.stdout.write(JSON.stringify(reply) + '\n', error => error ? reject(error) : resolve());
    });
    try {
      const payload = await readPayload(process.stdin);
      if (typeof payload?.conversationId === 'string' && uuid.test(payload.conversationId)) {
        diagnostic.conversationId = payload.conversationId.toLowerCase();
      }
      const scope = hookDesktopScope(payload);
      diagnostic.transcriptMatches = scope.transcriptMatches;
      diagnostic.decision = 'configuration_error';
      const cfg = await loadBridgeConfig(configFile);
      diagnostic.decision = 'processing_error';
      diagnostic.decision = await handleHook(cfg, event, payload, send, diagnostic, scope.matches);
    }
    catch {
      if (!wrote) await send(neutralHookReply(event)).catch(() => {});
    } finally {
      await writeHookDiagnostic(configFile, diagnostic).catch(() => {});
    }
  } else if (mode === 'sidecar') {
    try { await sidecar(await loadBridgeConfig(configFile)); }
    catch {
      process.stderr.write('DeskDuo QA sidecar unavailable.\n');
      process.exitCode = 1;
    }
  } else process.exitCode = 2;
}

if (isBridgeEntry(import.meta.url)) await main();

