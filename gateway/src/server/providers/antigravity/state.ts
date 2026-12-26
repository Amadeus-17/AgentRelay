import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';

export const provider = 'antigravity' as const;
export const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
// The host applies the Windows command-line limit after quoting native argv.
export const maxPrompt = 32_767;
const maximumRunningAgeMs = 45 * 60_000;
const waitingRunningAgeMs = 6 * 60 * 60_000;
const dispatchHandoffGraceMs = 15_000;
const scheduleGraceMs = 5 * 60_000;
const heartbeatLifetimeMs = 15_000;
const maxJournalBytes = 4 * 1024 * 1024;
const journalKinds = new Set(['started', 'tool', 'step', 'stopped', 'attached']);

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

type Outcome = 'finished' | 'cancelled' | 'failed' | 'unknown';

function outcomeForReason(reason: unknown): Outcome {
  if (reason === 'USER_CANCELED') return 'cancelled';
  if (reason === 'ERROR') return 'failed';
  if (reason === 'NO_TOOL_CALL' || reason === 'TERMINAL_STEP_TYPE') return 'finished';
  return 'unknown';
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
  rootRunRevision?: string;
  runStartedAt?: string;
  lastHook?: { kind: 'started' | 'tool' | 'step' | 'stopped'; at: string };
  waitingKind?: 'timer' | 'background';
  waitUntilMs?: number;
  completion?: { revision: string; rootRevision?: string; endedAt: string; outcome: Outcome };
}

function completeRun(conversation: Conversation, endedAt: string, outcome: Outcome) {
  if (!conversation.runRevision || conversation.completion) return;
  conversation.completion = { revision: conversation.runRevision,
    rootRevision: conversation.rootRunRevision ?? conversation.runRevision, endedAt, outcome };
  delete conversation.runRevision;
  delete conversation.rootRunRevision;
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
    if (!info.isFile() || (!tail && info.size > maxBytes)) throw new Error('Invalid adapter file size');
    const offset = Math.max(0, info.size - maxBytes);
    const contents = Buffer.alloc(info.size - offset);
    const { bytesRead } = await handle.read(contents, 0, contents.length, offset);
    const data = contents.subarray(0, bytesRead).toString('utf8');
    if (!offset) return data;
    const newline = data.indexOf('\n');
    return newline < 0 ? '' : data.slice(newline + 1);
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
  const dispatchedBy = new Map<string, Map<string, number>>();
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
      dispatchedBy.delete(id);
      delete current.waitingKind;
      if (current.waitUntilMs && current.waitUntilMs - scheduleGraceMs <= Date.parse(at)) delete current.waitUntilMs;
      current.status = 'running';
      current.revision = event.id;
      current.canSteer = true;
      current.rootRunRevision ??= event.id;
      current.runRevision = event.id;
      current.runStartedAt = at;
      current.lastActiveAt = at;
      delete current.completion;
    } else if (kind === 'stopped') {
      current.status = event.fullyIdle === true ? 'idle' : event.fullyIdle === false ? 'running' : 'unknown';
      current.revision = current.status === 'idle' ? event.id : null;
      current.canSteer = false;
      if (current.status === 'running') {
        current.waitingKind = current.waitingKind === 'timer' ||
          (current.waitUntilMs && current.waitUntilMs - scheduleGraceMs > Date.parse(at)) ? 'timer' : 'background';
        current.lastActiveAt = at;
      } else {
        delete current.runStartedAt;
        delete current.waitingKind;
        delete current.waitUntilMs;
        if (current.status === 'idle') completeRun(current, at, outcomeForReason(event.terminationReason));
      }
    } else if (kind === 'step' || kind === 'tool') {
      if (kind === 'tool') {
        const rawTargets = [
          ...(typeof event.dispatchedTo === 'string' ? [event.dispatchedTo] : []),
          ...(Array.isArray(event.dispatchedTargets) ? event.dispatchedTargets.filter((v): v is string => typeof v === 'string') : []),
        ];
        for (const rawTarget of rawTargets) {
          if (!uuid.test(rawTarget)) continue;
          const targetId = rawTarget.toLowerCase();
          if (targetId === id) continue;
          let targets = dispatchedBy.get(id);
          if (!targets) { targets = new Map(); dispatchedBy.set(id, targets); }
          targets.set(targetId, Date.parse(at));
        }
      }
      if (kind === 'tool' && event.tool === 'schedule') {
        current.waitingKind = 'timer';
        if (event.waitCron === true) {
          current.waitUntilMs = Math.max(current.waitUntilMs ?? 0, Date.parse(at) + 24 * 60 * 60_000);
        }
        if (typeof event.waitSeconds === 'number' && Number.isFinite(event.waitSeconds) && event.waitSeconds > 0) {
          const clampedSec = Math.min(event.waitSeconds, 7 * 24 * 3600);
          current.waitUntilMs = Math.max(current.waitUntilMs ?? 0, Date.parse(at) + clampedSec * 1000 + scheduleGraceMs);
        }
      }
      if (current.status !== 'running') {
        current.status = 'running';
        current.revision = null;
        delete current.completion;
      }
      if (!current.lastActiveAt || at > current.lastActiveAt) current.lastActiveAt = at;
    }
  }
  for (const conversation of conversations.values()) {
    if (conversation.status !== 'running' || !conversation.lastActiveAt) continue;
    const lastActive = Date.parse(conversation.lastActiveAt);
    if (conversation.lastHook?.kind === 'stopped') {
      const deadline = Math.max(lastActive + waitingRunningAgeMs, conversation.waitUntilMs ?? 0);
      if (now <= deadline) continue;
    } else if (now - lastActive <= maximumRunningAgeMs) continue;
    conversation.status = 'unknown';
    conversation.revision = null;
    conversation.canSteer = false;
    delete conversation.rootRunRevision;
    delete conversation.runRevision;
    delete conversation.runStartedAt;
    delete conversation.waitingKind;
    delete conversation.waitUntilMs;
  }
  // Keep a conversation marked as running (background wait) while another conversation
  // it dispatched work to during its last turn is still actively running (or within a short
  // handoff grace window before the target conversation starts).
  for (let hop = 0; hop < 4; hop++) {
    let changed = false;
    for (const [id, targets] of dispatchedBy) {
      const conversation = conversations.get(id);
      if (!conversation || conversation.status !== 'idle' || conversation.lastHook?.kind !== 'stopped') continue;
      let activeDispatchAt = 0;
      for (const [targetId, dispatchedAtMs] of targets) {
        if (now - dispatchedAtMs > waitingRunningAgeMs) continue;
        const target = conversations.get(targetId);
        const targetStoppedAfterDispatch = target?.status === 'idle' && target.lastHook?.kind === 'stopped'
          && Date.parse(target.lastHook.at) >= dispatchedAtMs;
        const targetAt = target ? Date.parse(target.lastActiveAt ?? target.updatedAt) : Number.NaN;
        const targetActive = target?.status === 'running'
          && Number.isFinite(targetAt) && targetAt >= dispatchedAtMs - 5_000;
        const inHandoffGrace = !targetStoppedAfterDispatch && now >= dispatchedAtMs && now - dispatchedAtMs <= dispatchHandoffGraceMs;
        if (targetActive || inHandoffGrace) {
          activeDispatchAt = Math.max(activeDispatchAt, dispatchedAtMs);
        }
      }
      if (!activeDispatchAt) continue;
      conversation.status = 'running';
      conversation.waitingKind = 'background';
      conversation.revision = null;
      conversation.canSteer = false;
      conversation.lastActiveAt = conversation.lastHook.at;
      if (conversation.completion) {
        conversation.runRevision = conversation.completion.revision;
        conversation.rootRunRevision = conversation.completion.rootRevision ?? conversation.completion.revision;
        delete conversation.completion;
      }
      changed = true;
    }
    if (!changed) break;
  }
  return conversations;
}

export async function readJournal(directory: string, now: number, enabledAt?: string) {
  try {
    return projectEvents(await readLocal(path.join(directory, 'events.jsonl'), directory, maxJournalBytes, true), now, enabledAt);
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
        for (const raw of heartbeat.createProjects.slice(0, 257)) {
          const { id, name } = record(raw);
          if (typeof id !== 'string' || !uuid.test(id) || typeof name !== 'string' || !name.trim() || name.length > 160) continue;
          createProjects.set(id.toLowerCase(), { id: id.toLowerCase(), name: name.replace(/[\x00-\x1f\x7f]/g, ' ').trim() });
        }
      }
      return { kind: heartbeat.idleTransport, queue: heartbeat.queue === true,
        stopNext: heartbeat.stopNext === true, attachHistory: heartbeat.attachHistory === true,
        nativeControls: heartbeat.nativeControls === 1, createProjects };
    }
  } catch { /* A heartbeat can disappear while the host stops. */ }
}

