import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { record, utc, uuid } from '../antigravity/state.js';
import { claudeMetrics, bytes, openSession, parse, project, visible } from './history.js';
const distro = () => process.env.DESKDUO_CLAUDE_WSL_DISTRO || 'Decodo-WSL';

const dirs = async (p: string) => (await readdir(p, { withFileTypes: true }).catch(() => [])).filter(d => d.isDirectory());
const listWsl = (args: string[]) => promisify(execFile)('wsl.exe', args, { encoding: 'buffer', windowsHide: true, timeout: 6000 })
  .then(result => result.stdout);
export async function wslRoots(list = listWsl, homeDirs = dirs) {
  try {
    const stdout = await list(['--list', '--quiet']);
    const names = stdout.toString(stdout.includes(0) ? 'utf16le' : 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/);
    const roots: string[] = [];
    for (const name of names.map(n => n.trim()).filter(n => n === distro())) {
      const home = path.join('\\\\wsl.localhost', name, 'home');
      for (const d of await homeDirs(home)) roots.push(path.join(home, d.name, '.claude', 'projects'));
    }
    return roots;
  } catch { return []; }
}
let probe: Promise<string[]> | undefined, expires = 0;
async function defaultRoots() {
  if (process.env.DESKDUO_CLAUDE_PROJECTS_ROOT) return [process.env.DESKDUO_CLAUDE_PROJECTS_ROOT];
  if (process.platform !== 'win32') return [];
  if (!probe || Date.now() >= expires) { probe = wslRoots(); expires = Date.now() + 30_000; }
  return probe;
}

export function workspace(cwd: string) {
  const m = /^\/mnt\/([a-z])(?:\/(.*))?$/i.exec(cwd);
  return m ? path.win32.normalize(m[1]!.toUpperCase() + ':\\' + (m[2] ?? '')) : path.win32.join('\\\\wsl.localhost', distro(), cwd);
}
type PendingToolWait = {
  id: string;
  name: string;
  summary: string;
  alwaysWaiting: boolean;
};

const alwaysWaitingTools = new Set(['AskUserQuestion', 'ExitPlanMode']);
const permissionGatedTools = new Set(['Bash', 'Edit', 'Write', 'NotebookEdit', 'WebFetch', 'WebSearch']);

function summarizePendingTool(name: string, input: unknown): string {
  const obj = record(input);
  if (name === 'AskUserQuestion') {
    const questions = Array.isArray(obj.questions) ? obj.questions.map(record) : [];
    const first = typeof questions[0]?.question === 'string' ? questions[0].question.trim() : '';
    return first ? `需要回答问题：${first.slice(0, 140)}` : '需要回答 Claude 的提问（AskUserQuestion）';
  }
  if (name === 'ExitPlanMode') return '等待确认实施计划（ExitPlanMode）';
  if (name === 'Bash' && typeof obj.command === 'string' && obj.command.trim()) {
    return `可能等待桌面审批：Bash — ${obj.command.trim().replace(/\s+/g, ' ').slice(0, 120)}`;
  }
  if ((name === 'Edit' || name === 'Write' || name === 'NotebookEdit') && typeof obj.file_path === 'string' && obj.file_path.trim()) {
    return `可能等待桌面审批：${name} — ${obj.file_path.trim().slice(0, 120)}`;
  }
  if (name === 'WebFetch' && typeof obj.url === 'string' && obj.url.trim()) {
    return `可能等待桌面审批：WebFetch — ${obj.url.trim().slice(0, 120)}`;
  }
  return `可能等待桌面审批：${name}`;
}

type Meta = {
  turnState: 'running' | 'idle'; turnStartedAt?: string; pendingTool?: PendingToolWait;
  seenUser?: boolean; collabMuted?: boolean; permissionLocked?: boolean; permissionMode?: 'default' | 'acceptEdits' | 'plan'; start?: unknown; metrics?: ReturnType<typeof claudeMetrics>;
  cwd: string; custom: string; first: string; visible: boolean; model: string | null; usage: unknown;
};
function trackTurn(meta: Meta, row: Record<string, unknown>) {
  if (row.isSidechain) return;
  switch (row.type) {
    case 'user': {
      if (row.isMeta) return;
      const content = record(row.message).content;
      const blocks = Array.isArray(content) ? content.map(record) : [];
      const text = typeof content === 'string' ? content : blocks.find(b => b.type === 'text')?.text;
      if (typeof text === 'string') {
        if (text.trimStart().startsWith('[Request interrupted by user')) break;
        if (/^\s*(?:Stop hook feedback|<command-|<local-command|<bash-)/.test(text)) return;
      }
      if (blocks.some(b => b.type === 'tool_result')) {
        delete meta.pendingTool;
      }
      if (meta.turnState !== 'running' || !blocks.some(b => b.type === 'tool_result')) {
        const start = utc(row.timestamp);
        if (start) meta.turnStartedAt = start;
        else delete meta.turnStartedAt;
        delete meta.pendingTool;
      }
      meta.turnState = 'running';
      return;
    }
    case 'api-request': case 'progress': case 'tool':
      meta.turnState = 'running';
      return;
    case 'assistant': {
      if (!visible(row)) return;
      const { stop_reason: reason, content } = record(row.message);
      const blocks = Array.isArray(content) ? content.map(record) : [];
      const toolBlocks = blocks.filter(b => b.type === 'tool_use');
      if (toolBlocks.length) {
        const named = toolBlocks.filter(b => typeof b.name === 'string' && b.name);
        const chosen = named.find(b => alwaysWaitingTools.has(String(b.name)))
          ?? [...named].reverse().find(b => permissionGatedTools.has(String(b.name)) || String(b.name).startsWith('mcp__'));
        if (chosen) {
          const name = String(chosen.name);
          const id = typeof chosen.id === 'string' && chosen.id ? chosen.id : `${name}:${typeof row.uuid === 'string' ? row.uuid : ''}`;
          meta.pendingTool = {
            id,
            name,
            summary: summarizePendingTool(name, chosen.input),
            alwaysWaiting: alwaysWaitingTools.has(name),
          };
        } else {
          delete meta.pendingTool;
        }
        meta.turnState = 'running';
        return;
      }
      if (reason == null || reason === 'tool_use' || (blocks.length && blocks.every(b => b.type === 'thinking'))) {
        meta.turnState = 'running';
        return;
      }
      if (reason !== 'end_turn' && reason !== 'max_tokens' && reason !== 'refusal') return;
      if (typeof content !== 'string' && !blocks.some(b => b.type === 'text')) return;
      break;
    }
    case 'system':
      if (row.subtype !== 'stop_hook_summary' && row.subtype !== 'turn_duration') return;
      break;
    case 'cost-state': break;
    default: return;
  }
  meta.turnState = 'idle';
  delete meta.turnStartedAt;
  delete meta.pendingTool;
}
const cache = new Map<string, { key: string; meta: Meta; ino: number; size: number; anchor: Buffer }>();
async function metadata(file: string, key: string, size: number, ino: number) {
  const cached = cache.get(file);
  if (cached?.key === key) return cached.meta;
  let meta: Meta = { turnState: 'idle', cwd: '', custom: '', first: '', visible: false, model: null, usage: null };
  const h = await openSession(file);
  try {
    function consume(row: Record<string, unknown>, offset: number) {
      trackTurn(meta, row);
      if (row.type === 'user' && !row.isSidechain) {
        const mode = row.permissionMode;
        if (mode === 'default' || mode === 'plan' || mode === 'acceptEdits') meta.permissionMode = mode;
        else delete meta.permissionMode;
      }
      if (offset < headLimit) {
        if (row.type === 'agent-name' || row.type === 'session-owner') meta.permissionLocked = meta.collabMuted = true;
        if (!meta.seenUser && row.type === 'user' && !row.isSidechain) {
          meta.seenUser = true;
          if (row.permissionMode === 'plan') meta.collabMuted = true;
        }
      }
      if (!meta.cwd && typeof row.cwd === 'string' && !row.isSidechain) meta.cwd = row.cwd;
      if (row.type === 'custom-title' && typeof row.customTitle === 'string' && row.customTitle.trim()) meta.custom = row.customTitle.trim();
      if (!row.isSidechain && (row.type === 'user' || row.type === 'tool')) meta.start = row.timestamp;
      if (row.type === 'assistant' && visible(row)) {
        const msg = record(row.message);
        if (typeof msg.model === 'string') meta.model = msg.model;
        if (msg.usage) {
          meta.usage = msg.usage;
          meta.metrics = claudeMetrics(msg, meta.start, row.timestamp);
        }
      }
      for (const item of project(row, offset)) {
        if (item.kind === 'user' || item.kind === 'assistant') meta.visible = true;
        if (item.kind === 'user' && !meta.first) meta.first = item.text.slice(0, 160);
      }
    }
    // Only parse complete lines. Return the first unfinished byte for a contiguous extension.
    function scan(data: Buffer, offset: number) {
      let i = 0;
      while (i < data.length) {
        const lf = data.indexOf(10, i);
        if (lf < 0 && offset + data.length < size) break;
        consume(parse(data.subarray(i, lf < 0 ? data.length : lf)), offset + i);
        i = lf < 0 ? data.length : lf + 1;
      }
      return i;
    }

    const headLimit = 32 * 1024, tailLimit = 128 * 1024;
    let last: Buffer;
    if (cached && cached.size < size && cached.ino === ino && cached.anchor.at(-1) === 10 &&
        cached.anchor.equals(await bytes(h, Math.max(0, cached.size - 64), cached.size))) {
      meta = { ...cached.meta };
      const start = Math.max(cached.size, size - tailLimit);
      const delta = await bytes(h, start, size);
      if (start > cached.size) meta.start = undefined;
      scan(delta, start);
      last = delta.length >= 64 ? delta : Buffer.concat([cached.anchor, delta]);
    } else if (size <= headLimit + tailLimit) {
      last = await bytes(h, 0, size);
      scan(last, 0);
    } else {
      const head = await bytes(h, 0, headLimit);
      const consumed = scan(head, 0);
      const tailStart = size - tailLimit;
      last = await bytes(h, tailStart, size);
      let end = headLimit;
      if (!meta.cwd || !meta.first) {
        end = Math.min(tailStart, headLimit + 512 * 1024);
        const extra = await bytes(h, headLimit, end);
        const prefix = Buffer.concat([head.subarray(consumed), extra]);
        const complete = scan(prefix, consumed);
        // A single oversized assistant record can span both windows. Only
        // recover its leading envelope, never parse clipped message content.
        if (!consumed && !complete && end < tailStart) {
          const boundary = prefix.indexOf(',"message":');
          if (boundary > 0) {
            const header = parse(Buffer.concat([prefix.subarray(0, boundary), Buffer.from('}')]));
            if (header.type === 'assistant' && visible(header) && typeof header.cwd === 'string') {
              meta.cwd = header.cwd;
              meta.visible = true;
            }
          }
        }
        if (end === tailStart) scan(Buffer.concat([prefix.subarray(complete), last]), consumed + complete);
      }
      if (end < tailStart) {
        meta.start = undefined;
        // parse() ignores a clipped first line and keeps an exactly aligned one.
        scan(last, tailStart);
      }
    }
    if (cache.size >= 4096) cache.delete(cache.keys().next().value!);
    cache.set(file, { key, meta, ino, size, anchor: Buffer.from(last.subarray(-64)) });
    return meta;
  } finally { await h.close(); }
}
export interface Session {
  externalRunning?: boolean; externalWaiting?: boolean; externalWaitingId?: string; externalWaitingDetail?: string;
  externalStartedAt?: string; size?: number; mtimeMs?: number;
  collabMuted?: boolean; permissionLocked?: boolean; permissionMode?: 'default' | 'acceptEdits' | 'plan';
  id: string; file: string; title: string; updatedAt: string; distro: string; wslUser: string;
  project: { id: string; name: string; path: string; wslPath: string }; latest: Partial<ReturnType<typeof claudeMetrics>> & Pick<Meta, 'model' | 'usage'>;
}
type DiscoveryOptions = {
  id?: string | undefined; projectsRoots?: string[] | undefined; knownFile?: string | undefined; now?: number; strict?: boolean;
};
type Scan = { key: string; promise: Promise<Session[]>; expires: number; rows?: Session[] };
let fullScan: Scan | undefined;

export function invalidateClaudeDiscoveryCache() { fullScan = undefined; }

export function discoverClaude(options: DiscoveryOptions = {}) {
  if (options.id !== undefined || options.projectsRoots || options.strict) return scanClaude(options);
  const key = JSON.stringify([distro(), process.env.DESKDUO_CLAUDE_PROJECTS_ROOT, process.env.DESKDUO_CLAUDE_WSL_USER]);
  const now = options.now ?? Date.now();
  if (fullScan?.key === key && now < fullScan.expires) return fullScan.promise;
  const entry: Scan = { key, promise: scanClaude(options), expires: Infinity };
  fullScan = entry;
  entry.promise.then(rows => {
    entry.rows = rows;
    entry.expires = now + 5000;
  }, () => { entry.expires = 0; });
  return entry.promise;
}

async function readSession(id: string, file: string, now: number): Promise<Session | undefined> {
  const folder = path.dirname(file), root = path.dirname(folder);
  const info = await stat(file);
  const meta = await metadata(file, [info.ino, info.ctimeMs, info.mtimeMs, info.size].join('/'), info.size, info.ino);
  if (!meta.visible || !meta.cwd.startsWith('/')) return;
  const wslPath = path.posix.normalize(meta.cwd);
  const wslUser = /[\\/]home[\\/]([^\\/]+)/.exec(root)?.[1] ?? process.env.DESKDUO_CLAUDE_WSL_USER ?? '';
  const title = meta.custom || meta.first || 'Claude 会话';
  const externalRunning = meta.turnState === 'running' && now - info.mtimeMs <= 15 * 60_000;
  const externalWaiting = Boolean(externalRunning && meta.pendingTool && (meta.pendingTool.alwaysWaiting || now - info.mtimeMs >= 15_000));
  return { id, file, size: info.size, mtimeMs: info.mtimeMs, externalRunning,
    ...(externalWaiting && meta.pendingTool ? {
      externalWaiting: true,
      externalWaitingId: meta.pendingTool.id,
      externalWaitingDetail: meta.pendingTool.summary,
    } : {}),
    ...(externalRunning && meta.turnStartedAt && { externalStartedAt: meta.turnStartedAt }),
    // A normal user can start in plan mode. Notification muting alone is not an access policy.
    permissionLocked: !!meta.permissionLocked, ...(meta.permissionMode && { permissionMode: meta.permissionMode }),
    ...(meta.collabMuted && { collabMuted: true }), distro: distro(), wslUser,
    title: title.replace(/\s+/g, ' ').slice(0, 160), latest: { ...meta.metrics, model: meta.model, usage: meta.usage },
    updatedAt: info.mtime.toISOString(), project: {
      id: createHash('sha256').update(wslUser + ':' + wslPath).digest('hex').slice(0, 24),
      name: path.posix.basename(wslPath) || path.basename(folder), path: workspace(wslPath), wslPath } };
}

function byUpdated(a: Session, b: Session) {
  return b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id);
}

async function scanClaude(options: DiscoveryOptions) {
  const now = options.now ?? Date.now();
  if (options.id && options.knownFile && path.basename(options.knownFile).toLowerCase() === options.id + '.jsonl') {
    const session = await readSession(options.id, options.knownFile, now);
    // A list read triggered by a fast completion must not revive the cached running row.
    if (session && !options.projectsRoots && fullScan?.rows) {
      const rows = fullScan.rows;
      const old = rows.find(row => row.file === session.file);
      if (old && (old.size !== session.size || old.mtimeMs !== session.mtimeMs ||
          old.externalRunning !== session.externalRunning || old.externalWaiting !== session.externalWaiting)) {
        fullScan.rows = rows.map(row => row === old ? session : row).sort(byUpdated);
        fullScan.promise = Promise.resolve(fullScan.rows);
      }
    }
    return session ? [session] : [];
  }
  const jobs: Array<() => Promise<void>> = [];
  const result = new Map<string, Session>();
  const roots = options.projectsRoots ?? await defaultRoots();
  if (options.strict && !roots.length) {
    throw new Error('claude_roots_unavailable');
  }
  let readableRoots = 0;
  for (const root of roots) {
    let entries;
    try {
      entries = (await readdir(root, { withFileTypes: true })).filter(d => d.isDirectory());
      readableRoots++;
    } catch {
      continue;
    }
    for (const dir of entries) {
      const folder = path.join(root, dir.name);
      for (const entry of await readdir(folder, { withFileTypes: true }).catch(() => [])) {
        const id = entry.name.slice(0, -6).toLowerCase();
        if (!entry.isFile() || !entry.name.endsWith('.jsonl') || !uuid.test(id) || options.id && options.id !== id) continue;
        jobs.push(async () => {
          try {
            const session = await readSession(id, path.join(folder, entry.name), now);
            if (session && (!result.has(id) || result.get(id)!.updatedAt < session.updatedAt)) result.set(id, session);
          } catch { /* A distro can stop or a transcript can rotate during discovery. */ }
        });
      }
    }
  }
  if (options.strict && readableRoots === 0) {
    throw new Error('claude_roots_unreadable');
  }
  let cursor = 0;
  async function worker() {
    while (cursor < jobs.length) await jobs[cursor++]!();
  }
  await Promise.all(Array.from({ length: Math.min(6, jobs.length) }, worker));
  return [...result.values()].sort(byUpdated);
}
