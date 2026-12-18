import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';

export const provider = 'antigravity' as const;
export const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
// The host applies the Windows command-line limit after quoting native argv.
export const maxPrompt = 32_767;
const maximumRunningAgeMs = 15 * 60_000;
const heartbeatLifetimeMs = 15_000;
const maxJournalBytes = 4 * 1024 * 1024;
const journalKinds = new Set(['started', 'tool', 'step', 'stopped', 'attached']);
const localReadCache = new Map<string, { stamp: string; text: string; bytes: number }>();
let cachedBytes = 0;

export interface Project { id: string; name: string; workspace?: string; workspaces?: string[] }
export interface ProviderConfig {
  project?: Project;
  scope: 'project' | 'global';
  directory: string;
  transcriptRoot: string;
  titles: Record<string, unknown>;
  installationId?: string;
  enabledAt?: string;
}

export function defaultConfigPath() {
  return process.env.DESKDUO_ANTIGRAVITY_CONFIG
    ?? (process.platform === 'win32' && process.env.LOCALAPPDATA
      ? path.join(process.env.LOCALAPPDATA, 'DeskDuo', 'AntigravityBridge', 'config.json') : undefined);
}

export interface Conversation {
  id: string;
  status: 'idle' | 'running' | 'unobserved' | 'unknown';
  revision: string | null;
  canSteer: boolean;
  updatedAt: string;
  lastEvent: string;
  lastActiveAt?: string;
  runRevision?: string;
  runStartedAt?: string;
  backgroundRunning?: boolean;
  lastHook?: { kind: 'started' | 'tool' | 'step' | 'stopped'; at: string };
  completion?: { revision: string; endedAt: string; outcome: 'finished' | 'cancelled' | 'failed' | 'unknown' };
}

export function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

export function utc(value: unknown): string | undefined {
  if (typeof value !== 'string') return;
  const time = Date.parse(value);
  if (Number.isFinite(time)) return new Date(time).toISOString();
}

export function within(directory: string, file: string): boolean {
  const relative = path.relative(directory, file);
  return Boolean(relative && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative));
}

export async function readLocal(file: string, parent: string, maxBytes: number, tail = false): Promise<string> {
  const resolved = await realpath(file);
  if (!within(await realpath(parent), resolved) || path.relative(file, resolved) !== '') {
    throw new Error('Invalid adapter file path');
  }
  const handle = await open(resolved, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.nlink > 1 || (!tail && info.size > maxBytes)) throw new Error('Invalid adapter file size');
    const cacheKey = `${resolved}\0${maxBytes}\0${tail}`;
    const stamp = `${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`;
    const cached = localReadCache.get(cacheKey);
    if (cached?.stamp === stamp) return cached.text;
    const offset = Math.max(0, info.size - maxBytes);
    const contents = Buffer.alloc(info.size - offset);
    let bytesRead = 0;
    while (bytesRead < contents.length) {
      const read = await handle.read(contents, bytesRead, contents.length - bytesRead, offset + bytesRead);
      if (!read.bytesRead) break;
      bytesRead += read.bytesRead;
    }
    let data = contents.subarray(0, bytesRead).toString('utf8');
    if (offset) { const newline = data.indexOf('\n'); data = newline < 0 ? '' : data.slice(newline + 1); }
    if (cached) { cachedBytes -= cached.bytes; localReadCache.delete(cacheKey); }
    localReadCache.set(cacheKey, { stamp, text: data, bytes: contents.length });
    cachedBytes += contents.length;
    while (cachedBytes > 24 * 1024 * 1024 || localReadCache.size > 64) {
      const oldest = localReadCache.keys().next().value!;
      cachedBytes -= localReadCache.get(oldest)!.bytes; localReadCache.delete(oldest);
    }
    return data;
  } finally {
    await handle.close();
  }
}

export async function loadConfig(file?: string): Promise<ProviderConfig | undefined> {
  if (!file || !path.isAbsolute(file)) return;
  const resolved = await realpath(file);
  const directory = path.dirname(resolved);
  const raw = record(JSON.parse(await readLocal(resolved, directory, 64 * 1024)));
  const scope = raw.scope === 'global' ? 'global' : 'project';
  const project = record(raw.project);
  const { id, name, workspace } = project;
  const bound = typeof id === 'string' && uuid.test(id) && typeof name === 'string' && name.trim()
    && typeof workspace === 'string' && path.isAbsolute(workspace)
    ? { id: id.toLowerCase(), name: name.trim().slice(0, 160), workspace } : undefined;
  if (scope === 'project' && !bound || scope === 'global' && raw.mode !== 'installed') {
    throw new Error('Invalid adapter scope');
  }
  const transcriptRoot = project.transcriptRoot ?? raw.transcriptRoot
    ?? path.join(homedir(), '.gemini', 'antigravity', 'brain');
  if (typeof transcriptRoot !== 'string' || !path.isAbsolute(transcriptRoot)) throw new Error('Invalid transcript root');
  const installationId = raw.mode === 'installed' ? raw.installationId : undefined;
  const enabledAt = raw.mode === 'installed' ? utc(raw.enabledAt) : undefined;
  if (raw.mode === 'installed' && (typeof installationId !== 'string' || !uuid.test(installationId) || !enabledAt)) {
    throw new Error('Invalid installed adapter identity');
  }
  return { scope, directory, transcriptRoot, titles: record(raw.titles), ...(scope === 'project' && bound ? { project: bound } : {}),
    ...(typeof installationId === 'string' ? { installationId } : {}), ...(enabledAt ? { enabledAt } : {}) };
}

export async function installationEnabled(config: ProviderConfig): Promise<boolean> {
  if (!config.installationId) return true;
  try {
    const permit = record(JSON.parse(await readLocal(path.join(config.directory, 'permit.json'), config.directory, 4096)));
    return config.installationId === permit.installationId && config.enabledAt === utc(permit.enabledAt)
      && (config.scope === 'global' ? permit.scope === 'global' : config.project?.id === permit.projectId);
  } catch { return false; }
}

export function projectEvents(contents: string, now: number, enabledAt?: string): Map<string, Conversation> {
  const conversations = new Map<string, Conversation>();
  const seen = new Set<string>();
  for (const line of contents.split('\n')) {
    let event: Record<string, unknown>;
    try { event = record(JSON.parse(line)); } catch { continue; }
    if (typeof event.id !== 'string' || !uuid.test(event.id) || seen.has(event.id)
      || typeof event.conversationId !== 'string' || !uuid.test(event.conversationId)
      || typeof event.kind !== 'string' || !journalKinds.has(event.kind)) continue;
    const at = utc(event.at);
    if (!at || Date.parse(at) > now + 60_000) continue;
    const id = event.conversationId.toLowerCase();
    seen.add(event.id);
    const current = conversations.get(id) ?? {
      id, status: 'unobserved', revision: null, canSteer: false, updatedAt: at, lastEvent: event.id,
    };
    conversations.set(id, current);
    current.updatedAt = at > current.updatedAt ? at : current.updatedAt;
    // Keep previously observed chats visible across enrollment, while requiring
    // evidence from the current enrollment before accepting a write revision.
    if ((enabledAt && at < enabledAt) || (current.lastHook && at < current.lastHook.at)) continue;
    current.lastEvent = event.id;
    const kind = event.kind;
    if (kind === 'attached') continue;
    if (kind === 'started' || kind === 'stopped' || kind === 'step' || kind === 'tool') current.lastHook = { kind, at };
    if (kind === 'started') {
      delete current.backgroundRunning;
      current.status = 'running';
      current.revision = event.id;
      current.canSteer = true;
      current.runRevision = event.id;
      current.runStartedAt = at;
      current.lastActiveAt = at;
      delete current.completion;
    } else if (kind === 'stopped') {
      current.backgroundRunning = event.fullyIdle === false;
      current.status = typeof event.fullyIdle === 'boolean' ? 'idle' : 'unknown';
      current.revision = current.status === 'idle' ? event.id : null;
      current.canSteer = false;
      delete current.runStartedAt;
      if (event.fullyIdle === true && current.runRevision && !current.completion) {
        const reason = event.terminationReason;
        const outcome = reason === 'USER_CANCELED' ? 'cancelled' : reason === 'ERROR' ? 'failed'
          : reason === 'NO_TOOL_CALL' || reason === 'TERMINAL_STEP_TYPE' ? 'finished' : 'unknown';
        current.completion = { revision: current.runRevision, endedAt: at, outcome };
        delete current.runRevision;
      }
    } else if (kind === 'step' || kind === 'tool') {
      if (current.status !== 'running') {
        delete current.backgroundRunning;
        current.status = 'running';
        current.revision = null;
        delete current.completion;
      }
      if (!current.lastActiveAt || at > current.lastActiveAt) current.lastActiveAt = at;
    }
  }
  for (const conversation of conversations.values()) {
    if (conversation.status === 'running' && conversation.lastActiveAt &&
      now - Date.parse(conversation.lastActiveAt) > maximumRunningAgeMs) {
      conversation.status = 'unknown';
      conversation.revision = null;
      conversation.canSteer = false;
    }
  }
  return conversations;
}

const parsedJournals = new Map<string, { text: string; now: number; rows: Map<string, Conversation> }>();
export async function readJournal(directory: string, now: number, enabledAt?: string) {
  try {
    const text = await readLocal(path.join(directory, 'events.jsonl'), directory, maxJournalBytes, true);
    const key = directory + '\0' + (enabledAt ?? '');
    const cached = parsedJournals.get(key);
    if (cached?.text === text && now >= cached.now && now - cached.now < 5000) return new Map(cached.rows);
    const rows = projectEvents(text, now, enabledAt);
    parsedJournals.set(key, { text, now, rows });
    while (parsedJournals.size > 4) parsedJournals.delete(parsedJournals.keys().next().value!);
    return new Map(rows);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return new Map<string, Conversation>();
    throw error;
  }
}

export interface HostTransport {
  kind: 'cmd' | 'native';
  queue: boolean;
  stopNext: boolean;
  attachHistory: boolean;
  nativeControls: boolean;
  backgroundSend?: boolean;
  createProjects: Map<string, Pick<Project, 'id' | 'name'>>;
}

export async function readHeartbeat(directory: string, now: number): Promise<HostTransport | undefined> {
  try {
    const heartbeat = record(JSON.parse(await readLocal(path.join(directory, 'heartbeat.json'), directory, 256 * 1024)));
    const at = utc(heartbeat.at);
    if (!at || Math.abs(now - Date.parse(at)) > heartbeatLifetimeMs) return;
    if (heartbeat.idleTransport === 'cmd' || heartbeat.idleTransport === 'native') {
      const createProjects = new Map<string, Pick<Project, 'id' | 'name'>>();
      if (heartbeat.createConversation === true && Array.isArray(heartbeat.createProjects)) {
        for (const raw of heartbeat.createProjects.slice(0, 256)) {
          const { id, name } = record(raw);
          if (typeof id !== 'string' || !uuid.test(id) || typeof name !== 'string' || !name.trim() || name.length > 160) continue;
          createProjects.set(id.toLowerCase(), { id: id.toLowerCase(), name: name.replace(/[\x00-\x1f\x7f]/g, ' ').trim() });
        }
      }
      return { kind: heartbeat.idleTransport, queue: heartbeat.queue === true,
        stopNext: heartbeat.stopNext === true, attachHistory: heartbeat.attachHistory === true,
        nativeControls: heartbeat.nativeControls === 1, backgroundSend: heartbeat.backgroundSend === 1, createProjects };
    }
  } catch { /* A heartbeat can disappear while the host stops. */ }
}

