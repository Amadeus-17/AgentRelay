import { createHash } from 'node:crypto';
import { lstat, readdir, realpath, type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import type { ClaudeMessage, ClaudeProject } from '../../../shared/claude.js';
import { assertLocalPath, openLocalFile, pathWithin, sensitiveFilePath } from '../../file-access.js';

const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const READ_BYTES = 64 * 1024 * 1024;
const LINE_BYTES = 8 * 1024 * 1024;
const TEXT_CHARS = 128 * 1024;
const DETAIL_CHARS = 24 * 1024;
const PAGE_BYTES = 1024 * 1024;
const MAX_NODES = 100_000;
const CHAIN_TYPES = new Set(['user', 'assistant', 'progress', 'system', 'attachment']);
// Metadata only, never conversation bodies. Fresh inode/path checks still run
// on every scan, so cache hits cannot authorize a newly redirected file.
const metadataCache = new Map<string, { stamp: string; session: HistorySession | null }>();
const MAX_METADATA = 10_000;

function cacheMetadata(key: string, stamp: string, session: HistorySession | null): void {
  metadataCache.delete(key);
  metadataCache.set(key, { stamp, session });
  while (metadataCache.size > MAX_METADATA) metadataCache.delete(metadataCache.keys().next().value!);
}

export interface HistorySession {
  id: string;
  title: string;
  project: ClaudeProject;
  updatedAt: string;
  file: string;
  model?: string;
  /** Private provenance established by scanClaudeHistory; never expose over HTTP. */
  transcriptRoot?: string;
  discoveryPrivateDirectory?: string;
}

export class ClaudeHistoryError extends Error {
  constructor(readonly code: 'history_unavailable' | 'invalid_cursor') {
    super(code === 'invalid_cursor' ? 'Claude history changed; reload its latest page.' : 'Claude history is unavailable.');
  }
}

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function samePath(left: string, right: string): boolean {
  const a = path.resolve(left), b = path.resolve(right);
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

async function discoveredCwd(cwd: string, claudeHome: string, privateDirectory: string, historical = false): Promise<string> {
  const permitted = (value: string) => value !== path.parse(value).root && !sensitiveFilePath(value)
    && !(process.platform === 'linux' && /^\/mnt\/[a-z]$/i.test(value))
    && !pathWithin(claudeHome, value) && !pathWithin(privateDirectory, value);
  // Imported desktop sessions can have old Windows paths before a WSL continuation.
  if (historical && process.platform === 'linux') {
    const drivePath = /^([a-z]):[\\/]([^\x00-\x1f<>:"|?*]*)$/i.exec(cwd);
    if (drivePath?.[2]) cwd = `/mnt/${drivePath[1]!.toLowerCase()}/${drivePath[2].replaceAll('\\', '/')}`;
  }
  assertLocalPath(cwd);
  cwd = path.resolve(cwd);
  if (!permitted(cwd)) throw new ClaudeHistoryError('history_unavailable');
  let canonical: string;
  try { canonical = await realpath(cwd); }
  catch (error) {
    // A session may retain the pre-move path. It is only being checked here and never opened.
    if (historical && (error as NodeJS.ErrnoException).code === 'ENOENT') return cwd;
    throw error;
  }
  if (!permitted(canonical) || !(await lstat(canonical)).isDirectory()) throw new ClaudeHistoryError('history_unavailable');
  return canonical;
}

function clip(text: string, length: number): string {
  return text.length > length ? text.slice(0, length) + '\n…（内容过长，已截断）' : text;
}

function timestamp(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length > 64) return null;
  const time = Date.parse(raw);
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
}

function mainRecord(raw: Record<string, unknown>): boolean {
  return !raw.isSidechain && !raw.isMeta && !raw.teamName && !raw.agent_id
    && (raw.parent_tool_use_id === undefined || raw.parent_tool_use_id === null);
}

/** In-memory link between a stream echo and its final JSONL row. Symbols are not serialized. */
export const claudeResponseId = Symbol('claudeResponseId');
export type ProjectedClaudeMessage = ClaudeMessage & { [claudeResponseId]?: string };

/** Shared projection for native JSONL and live final frames. Never projects thinking. */
export function projectClaudeRecord(raw: Record<string, unknown>): ProjectedClaudeMessage[] {
  if (!mainRecord(raw) || (raw.type !== 'user' && raw.type !== 'assistant') || !object(raw.message)) return [];
  const message = raw.message;
  const content = message.content;
  const base = typeof raw.uuid === 'string' && raw.uuid ? raw.uuid
    : typeof message.id === 'string' && message.id ? message.id
      : createHash('sha256').update(JSON.stringify([raw.type, raw.timestamp, content])).digest('hex').slice(0, 24);
  const createdAt = timestamp(raw.timestamp);
  const response = raw.type === 'assistant' && typeof message.id === 'string' && message.id.length <= 160 && message.id
    ? { [claudeResponseId]: message.id } : {};
  if (typeof content === 'string') {
    return content.trim() ? [{ id: base + ':text:0', kind: raw.type, text: clip(content, TEXT_CHARS), createdAt, ...response }] : [];
  }
  if (!Array.isArray(content)) return [];
  const result: ProjectedClaudeMessage[] = [];
  for (let index = 0; index < content.length; index++) {
    const block: unknown = content[index];
    if (!object(block)) continue;
    if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
      result.push({ id: `${base}:text:${index}`, kind: raw.type,
        text: clip(block.text, TEXT_CHARS), createdAt, ...response });
    } else if (block.type === 'tool_use' && typeof block.name === 'string') {
      const id = typeof block.id === 'string' ? block.id : `${base}:${index}`;
      result.push({ id: 'tool:' + id, kind: 'tool', text: clip(block.name, 160),
        label: clip(block.name, 160), detailText: clip(JSON.stringify(block.input ?? {}, null, 2), DETAIL_CHARS),
        createdAt });
    } else if (block.type === 'tool_result') {
      const id = typeof block.tool_use_id === 'string' ? block.tool_use_id : `${base}:${index}`;
      const text = typeof block.content === 'string' ? block.content
        : Array.isArray(block.content) ? block.content.filter(object)
          .filter(part => part.type === 'text' && typeof part.text === 'string').map(part => part.text).join('\n') : '';
      result.push({ id: 'tool-result:' + id, kind: 'tool', text: block.is_error ? '工具执行失败' : '工具结果',
        label: '工具结果', detailText: clip(text, DETAIL_CHARS), createdAt,
        status: block.is_error ? 'failed' : 'completed' });
    }
  }
  return result;
}

async function readBytes(handle: FileHandle, start: number, length: number): Promise<Buffer> {
  const buffer = Buffer.alloc(length);
  let offset = 0;
  while (offset < length) {
    const { bytesRead } = await handle.read(buffer, offset, Math.min(length - offset, 1024 * 1024), start + offset);
    if (!bytesRead) break;
    offset += bytesRead;
  }
  return buffer.subarray(0, offset);
}

/** Open only a regular, singly linked UUID JSONL directly under projects/<folder>. */
async function openTranscript(root: string, file: string, id: string): Promise<FileHandle> {
  if (!UUID.test(id) || path.basename(file).toLowerCase() !== `${id.toLowerCase()}.jsonl`
    || !samePath(path.dirname(path.dirname(file)), root)) throw new ClaudeHistoryError('history_unavailable');
  let handle: FileHandle | undefined;
  try {
    const rootStat = await lstat(root, { bigint: true });
    const directory = path.dirname(file);
    const dirStat = await lstat(directory, { bigint: true });
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink() || !dirStat.isDirectory() || dirStat.isSymbolicLink()
      || !samePath(await realpath(root), root) || !samePath(await realpath(directory), directory)) {
      throw new Error('Redirected transcript directory.');
    }
    handle = (await openLocalFile(file)).handle;
    const rootNow = await lstat(root, { bigint: true });
    const dirNow = await lstat(directory, { bigint: true });
    if (rootNow.ino !== rootStat.ino || rootNow.dev !== rootStat.dev || dirNow.ino !== dirStat.ino || dirNow.dev !== dirStat.dev) {
      throw new Error('Transcript changed while opening.');
    }
    return handle;
  } catch {
    await handle?.close().catch(() => undefined);
    throw new ClaudeHistoryError('history_unavailable');
  }
}

function rowsFromBuffer(buffer: Buffer, discardFirst: boolean): Record<string, unknown>[] {
  const rows: Record<string, unknown>[] = [];
  let begin = discardFirst ? buffer.indexOf(10) + 1 : 0;
  if (discardFirst && begin === 0) return rows;
  while (begin < buffer.length) {
    const end = buffer.indexOf(10, begin);
    if (end < 0) break; // The writer may still be appending this final line.
    if (end - begin <= LINE_BYTES) {
      try {
        const raw: unknown = JSON.parse(buffer.subarray(begin, end).toString('utf8').replace(/^\uFEFF/, ''));
        if (object(raw)) rows.push(raw);
      } catch { /* Interrupted native writes do not invalidate the entire catalog. */ }
    }
    begin = end + 1;
  }
  return rows;
}

export async function scanClaudeHistory(claudeHome: string, projects: ClaudeProject[],
  discovery?: { privateDirectory: string }): Promise<HistorySession[]> {
  if (!projects.length && !discovery) return [];
  let root: string;
  try {
    const home = await realpath(claudeHome);
    root = path.join(home, 'projects');
    const stat = await lstat(root);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return [];
  } catch { return []; }
  const allowed = new Map<string, ClaudeProject>();
  for (const project of projects) {
    try {
      assertLocalPath(project.cwd);
      const cwd = await realpath(project.cwd);
      const key = process.platform === 'win32' ? cwd.toLowerCase() : cwd;
      allowed.set(key, { ...project, cwd });
    } catch { /* An offline project is not authorized through a guessed path. */ }
  }
  const cwdCache = new Map<string, ClaudeProject | null>();
  const authorizationKey = createHash('sha256').update(JSON.stringify([[...allowed.values()], discovery?.privateDirectory])).digest('hex');
  const result: HistorySession[] = [];
  const folders = await readdir(root, { withFileTypes: true });
  for (const folder of folders) {
    if (!folder.isDirectory() || folder.isSymbolicLink()) continue;
    const directory = path.join(root, folder.name);
    let files;
    try { files = await readdir(directory, { withFileTypes: true }); } catch { continue; }
    for (const file of files) {
      const id = file.name.slice(0, -6);
      if (!file.isFile() || file.isSymbolicLink() || !file.name.endsWith('.jsonl') || !UUID.test(id)) continue;
      const filename = path.join(directory, file.name);
      let handle: FileHandle | undefined;
      try {
        handle = await openTranscript(root, filename, id);
        const stat = await handle.stat();
        const cacheKey = filename + '\0' + authorizationKey;
        const stamp = [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(':');
        const cached = metadataCache.get(cacheKey);
        if (cached?.stamp === stamp) {
          cacheMetadata(cacheKey, stamp, cached.session);
          if (cached.session) result.push({ ...cached.session, project: { ...cached.session.project } });
          continue;
        }
        // Failed metadata discovery is cached too, under this exact authorization
        // set; granting a project or changing the file always invalidates it.
        cacheMetadata(cacheKey, stamp, null);
        const headSize = Math.min(stat.size, 256 * 1024);
        const head = await readBytes(handle, 0, headSize);
        const tailStart = Math.max(headSize, stat.size - 128 * 1024);
        const tail = tailStart < stat.size ? await readBytes(handle, tailStart, stat.size - tailStart) : Buffer.alloc(0);
        const rows = [...rowsFromBuffer(head, false), ...rowsFromBuffer(tail, tailStart > headSize)];
        const conversationRows = rows.filter(row => mainRecord(row)
          && (row.type === 'user' || row.type === 'assistant') && row.sessionId === id);
        const cwdRow = (discovery ? [...conversationRows].reverse() : conversationRows).find(row => typeof row.cwd === 'string');
        if (!cwdRow || typeof cwdRow.cwd !== 'string') continue;
        let project = cwdCache.get(cwdRow.cwd);
        if (project === undefined) {
          try {
            if (discovery) {
              const canonical = await discoveredCwd(cwdRow.cwd, path.dirname(root), discovery.privateDirectory);
              project = { id: 'native-' + createHash('sha256').update(canonical).digest('hex').slice(0, 24),
                name: path.basename(canonical), cwd: canonical };
            } else {
              assertLocalPath(cwdRow.cwd);
              const canonical = await realpath(cwdRow.cwd);
              project = allowed.get(process.platform === 'win32' ? canonical.toLowerCase() : canonical) ?? null;
            }
          } catch { project = null; }
          cwdCache.set(cwdRow.cwd, project);
        }
        if (!project) continue;
        let customTitle = '', summary = '';
        let model: string | undefined;
        for (const row of rows) {
          if (row.sessionId !== undefined && row.sessionId !== id) continue;
          const custom = row.customTitle ?? (row.type === 'custom-title' ? row.title : undefined);
          if (typeof custom === 'string' && custom.trim()) customTitle = custom;
          if (typeof row.summary === 'string' && row.summary.trim()) summary = row.summary;
          if (object(row.message) && typeof row.message.model === 'string') model = row.message.model;
        }
        const title = customTitle || summary || conversationRows.flatMap(projectClaudeRecord).find(row => row.kind === 'user')?.text || 'Claude 会话';
        const session: HistorySession = { id, title: title.replace(/\s+/g, ' ').trim().slice(0, 160), project,
          updatedAt: stat.mtime.toISOString(), file: filename, transcriptRoot: root, ...(model ? { model } : {}),
          ...(discovery ? { discoveryPrivateDirectory: discovery.privateDirectory } : {}) };
        cacheMetadata(cacheKey, stamp, session);
        result.push({ ...session, project: { ...project } });
      } catch { /* One unavailable or unsafe file must not expose another path. */ }
      finally { await handle?.close().catch(() => undefined); }
    }
  }
  // Duplicate copies of a session must not produce ambiguous resume targets.
  const duplicates = new Set<string>();
  const seen = new Set<string>();
  for (const row of result) { if (seen.has(row.id)) duplicates.add(row.id); seen.add(row.id); }
  return result.filter(row => !duplicates.has(row.id)).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

interface Node {
  id: string;
  parent: string | null;
  position: number;
  main: boolean;
  kind: string;
  messages: ProjectedClaudeMessage[];
  responseId?: string;
  toolIds: string[];
  resultIds: string[];
  supersedes: string[];
}

function conversationChain(nodes: Node[]): ProjectedClaudeMessage[] {
  const byId = new Map(nodes.map(row => [row.id, row]));
  const parents = new Set(nodes.flatMap(row => row.parent ? [row.parent] : []));
  const leaves: Node[] = [];
  const nearestMain = new Map<string, Node | null>();
  for (const terminal of nodes) {
    if (parents.has(terminal.id)) continue;
    let current: Node | undefined = terminal;
    const visited = new Set<string>();
    const walked: string[] = [];
    let found: Node | undefined;
    while (current && !visited.has(current.id)) {
      if (nearestMain.has(current.id)) { found = nearestMain.get(current.id) ?? undefined; break; }
      visited.add(current.id);
      walked.push(current.id);
      if (current.main && (current.kind === 'user' || current.kind === 'assistant')) { found = current; break; }
      current = current.parent ? byId.get(current.parent) : undefined;
    }
    for (const id of walked) nearestMain.set(id, found ?? null);
    if (found) leaves.push(found);
  }
  const candidates = leaves.filter(row => row.main);
  const leaf = candidates.sort((a, b) => b.position - a.position)[0];
  if (!leaf) return [];
  const chain = new Set<string>();
  let current: Node | undefined = leaf;
  while (current && !chain.has(current.id)) {
    chain.add(current.id);
    current = current.parent ? byId.get(current.parent) : undefined;
  }
  // Parallel tool results fan out from separate assistant entries with the
  // same API response ID. Include these siblings only for an on-chain response.
  const responses = new Set(nodes.filter(row => chain.has(row.id) && row.main && row.responseId).map(row => row.responseId!));
  const tools = new Set<string>();
  for (const node of nodes) {
    if (node.main && node.position <= leaf.position && node.responseId && responses.has(node.responseId)) chain.add(node.id);
    if (chain.has(node.id)) for (const id of node.toolIds) tools.add(id);
  }
  for (const node of nodes) {
    if (node.main && node.position <= leaf.position && node.resultIds.length
      && node.messages.every(message => message.kind === 'tool') && node.resultIds.every(id => tools.has(id))) chain.add(node.id);
  }
  const superseded = new Set(nodes.filter(row => chain.has(row.id)).flatMap(row => row.supersedes));
  const messages = new Map<string, ProjectedClaudeMessage>();
  for (const node of nodes) {
    if (!chain.has(node.id) || superseded.has(node.id)) continue;
    for (const message of node.messages) messages.set(message.id, message);
  }
  return [...messages.values()];
}

interface Cursor { v: 1; id: string; end: number; index: number; hash: string }

function parseCursor(value: string, id: string): Cursor {
  try {
    if (value.length > 1024 || !/^cl1\.[A-Za-z0-9_-]+$/.test(value)) throw new Error();
    const raw: unknown = JSON.parse(Buffer.from(value.slice(4), 'base64url').toString('utf8'));
    if (!object(raw) || raw.v !== 1 || raw.id !== id || !Number.isSafeInteger(raw.end)
      || !Number.isSafeInteger(raw.index) || (raw.end as number) < 0 || (raw.index as number) < 0
      || typeof raw.hash !== 'string' || !/^[a-f0-9]{64}$/.test(raw.hash)) throw new Error();
    return raw as unknown as Cursor;
  } catch { throw new ClaudeHistoryError('invalid_cursor'); }
}

type HistoryProjection = { hash: string; truncated: boolean; all: ProjectedClaudeMessage[]; cwds: Set<string> };
const projections = new Map<string, HistoryProjection>();

async function projectTranscript(handle: FileHandle, session: HistorySession, start: number, end: number): Promise<HistoryProjection> {
  const buffer = await readBytes(handle, start, end - start);
  const hash = createHash('sha256').update(buffer).digest('hex');
  let truncated = start > 0;
  const nodes: Node[] = [];
  const cwds = new Set<string>();
  let begin = start ? buffer.indexOf(10) + 1 : 0;
  let position = 0;
  if (start && !begin) return { hash, all: [], cwds, truncated: true };
  while (begin < buffer.length) {
    const boundary = buffer.indexOf(10, begin);
    if (boundary < 0) break;
    if (boundary - begin <= LINE_BYTES) {
      try {
        const raw: unknown = JSON.parse(buffer.subarray(begin, boundary).toString('utf8').replace(/^\uFEFF/, ''));
        if (object(raw) && typeof raw.uuid === 'string' && typeof raw.type === 'string' && CHAIN_TYPES.has(raw.type)
          && (raw.sessionId === undefined || raw.sessionId === session.id)) {
          if (mainRecord(raw) && typeof raw.cwd === 'string') cwds.add(raw.cwd);
          const content = object(raw.message) && Array.isArray(raw.message.content) ? raw.message.content.filter(object) : [];
          const node: Node = { id: raw.uuid, parent: typeof raw.parentUuid === 'string' ? raw.parentUuid : null,
            position: position++, main: mainRecord(raw), kind: raw.type, messages: projectClaudeRecord(raw),
            ...(object(raw.message) && typeof raw.message.id === 'string' ? { responseId: raw.message.id } : {}),
            toolIds: content.filter(block => block.type === 'tool_use' && typeof block.id === 'string').map(block => block.id as string),
            resultIds: content.filter(block => block.type === 'tool_result' && typeof block.tool_use_id === 'string').map(block => block.tool_use_id as string),
            supersedes: Array.isArray(raw.supersedes) ? raw.supersedes.filter((id): id is string => typeof id === 'string') : [],
          };
          nodes.push(node);
          if (nodes.length > MAX_NODES) { nodes.splice(0, 1000); truncated = true; }
        }
      } catch { /* Ignore malformed/truncated records, but never execute their content. */ }
    } else truncated = true;
    begin = boundary + 1;
  }
  return { hash, truncated, cwds, all: conversationChain(nodes) };
}

export async function readClaudeHistory(session: HistorySession, options: { before?: string; limit?: number } = {}): Promise<{
  items: ProjectedClaudeMessage[]; nextCursor: string | null; truncated?: boolean;
}> {
  if (!session.transcriptRoot) throw new ClaudeHistoryError('history_unavailable');
  const cursor = options.before !== undefined ? parseCursor(options.before, session.id) : undefined;
  const limit = Number.isInteger(options.limit) ? Math.max(1, Math.min(100, options.limit!)) : 40;
  const handle = await openTranscript(session.transcriptRoot, session.file, session.id);
  try {
    const precise = await handle.stat({ bigint: true });
    const size = Number(precise.size);
    const end = cursor?.end ?? size;
    if (end > size) throw new ClaudeHistoryError('invalid_cursor');
    const start = Math.max(0, end - READ_BYTES);
    const key = JSON.stringify([session.file, session.id, session.project.cwd, end,
      ...[precise.dev, precise.ino, precise.size, precise.mtimeNs, precise.ctimeNs].map(String)]);
    let projection = projections.get(key);
    if (!projection) {
      projection = await projectTranscript(handle, session, start, end);
      // Keep only small projected snapshots. Large raw buffers are never cached.
      if (projection.all.length <= 2048 &&
          projection.all.reduce((size, item) => size + Buffer.byteLength(JSON.stringify(item)), 0) <= 3 * 1024 * 1024) {
        if (projections.size >= 4) projections.delete(projections.keys().next().value!);
        projections.set(key, projection);
      }
    }
    const { hash, truncated, cwds, all } = projection;
    if (cursor && cursor.hash !== hash) throw new ClaudeHistoryError('invalid_cursor');
    if (cwds.size > 64) throw new ClaudeHistoryError('history_unavailable');
    if (session.discoveryPrivateDirectory) {
      const claudeHome = path.dirname(session.transcriptRoot);
      await discoveredCwd(session.project.cwd, claudeHome, session.discoveryPrivateDirectory);
      for (const cwd of cwds) await discoveredCwd(cwd, claudeHome, session.discoveryPrivateDirectory, true);
    } else {
      assertLocalPath(session.project.cwd);
      const projectCwd = await realpath(session.project.cwd);
      for (const cwd of cwds) {
        assertLocalPath(cwd);
        if (!samePath(await realpath(cwd), projectCwd)) throw new ClaudeHistoryError('history_unavailable');
      }
    }
    const upper = cursor?.index ?? all.length;
    if (upper > all.length) throw new ClaudeHistoryError('invalid_cursor');
    let lower = upper;
    let bytes = 0;
    while (lower > 0 && upper - lower < limit) {
      const message = all[lower - 1]!;
      const size = Buffer.byteLength(JSON.stringify(message));
      if (bytes && bytes + size > PAGE_BYTES) break;
      bytes += size;
      lower--;
    }
    const nextCursor = lower > 0 ? 'cl1.' + Buffer.from(JSON.stringify({
      v: 1, id: session.id, end, index: lower, hash,
    } satisfies Cursor)).toString('base64url') : null;
    return { items: all.slice(lower, upper), nextCursor, ...(truncated ? { truncated: true } : {}) };
  } catch (error) {
    if (error instanceof ClaudeHistoryError) throw error;
    throw new ClaudeHistoryError('history_unavailable');
  } finally { await handle.close(); }
}
