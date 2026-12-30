import { HistoryCache, historyLimit, jsonBytes, MiB, PageBudget, type HistoryPage } from '../../history-page.js';
import { completeEnd, parseLine, readLine, transcriptAnchor, transcriptBlock, type TranscriptLine } from '../../transcript-reader.js';
import { isClaudeModelId } from './state.js';
import { type DesktopText, desktopEcho, desktopHumanFollowUp } from './desktop-inbox.js';
import { createHash } from 'node:crypto';
import { lstat, readdir, realpath, type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import type { ClaudeMessage, ClaudeProject } from '../../../shared/claude.js';
import { assertLocalPath, openLocalFile, pathWithin, sensitiveFilePath } from '../../file-access.js';

const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const LINE_BYTES = 8 * 1024 * 1024;
const TEXT_CHARS = 128 * 1024;
const DETAIL_CHARS = 24 * 1024;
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

// A tool may change cwd inside the original project. A native directory name
// is lossy: compare it to a recorded path, never decode it into a new root.
function recordedProject(folder: string, rows: Record<string, unknown>[]): string | undefined {
  for (const { cwd } of rows) {
    if (typeof cwd === 'string' && path.isAbsolute(cwd) && cwd.replace(/[^a-zA-Z0-9]/g, '-') === folder)
      return cwd;
  }
}

async function discoveredProject(latest: string, recorded: string | undefined, home: string, privateDir: string) {
  if (recorded && !samePath(recorded, latest) && pathWithin(recorded, latest)) {
    const root = await discoveredCwd(recorded, home, privateDir);
    // A temporary child may already have gone away. Only the verified, existing
    // root can be selected in that case. A symlink out of the project cannot.
    const current = await discoveredCwd(latest, home, privateDir, true);
    if (samePath(recorded, root) && pathWithin(root, current)) return root;
  }
  // Preserve native moves and imports when the active directory really changed.
  return discoveredCwd(latest, home, privateDir);
}

function clip(text: string, length: number): string {
  return text.length > length ? text.slice(0, length) + '\n…（内容过长，已截断）' : text;
}

function timestamp(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length > 64) return null;
  const time = Date.parse(raw);
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
}

// Some Desktop versions mark their own continuation text as a user message,
// including turnOrigin=human. Keep its graph link but never present it as input.
export function internalClaudePrompt(raw: Record<string, unknown>): boolean {
  if (raw.type !== 'user') return false;
  if (raw.isCompactSummary === true || raw.isVisibleInTranscriptOnly === true) return true;
  if (raw.turnOrigin === 'task_notification' || (object(raw.origin) && raw.origin.kind === 'task-notification')) return true;
  return raw.turnOrigin === 'auto_continuation' && object(raw.message) &&
    typeof raw.message.content === 'string' && raw.message.content.trimStart().startsWith('<system-reminder>');
}

function mainRecord(raw: Record<string, unknown>): boolean {
  return !internalClaudePrompt(raw) && !raw.isSidechain && !raw.isMeta && !raw.teamName && !raw.agent_id
    && (raw.parent_tool_use_id === undefined || raw.parent_tool_use_id === null);
}

/** In-memory link between a stream echo and its final JSONL row. Symbols are not serialized. */
export const claudeResponseId = Symbol('claudeResponseId');
export type ProjectedClaudeMessage = ClaudeMessage & { [claudeResponseId]?: string; imageCount?: number };

/** Claude Desktop renders these two native tool calls as visible conversation
 * cards before ordinary assistant text is written. Keep their original step IDs
 * and deferred details. Only project text that belongs to the visible card. */
function desktopCard(block: Record<string, unknown>, id: string) {
  if (!object(block.input)) return;
  const input = block.input;
  const text = (value: unknown) => typeof value === 'string' ? value.trim() : '';
  if (block.name === 'mcp__ccd_turn__update_plan') {
    const intro = text(input.intro);
    // Advance-only events have no new prose. Do not repeat the previous intro.
    if (intro) return { id: 'desktop-plan:' + id, text: clip(intro, TEXT_CHARS) };
  } else if (block.name === 'mcp__ccd_turn__wrap_up') {
    const recap = text(input.recap), ask = text(input.ask);
    if (!recap && !ask) return;
    const actions = ask && Array.isArray(input.actions) ? input.actions.filter(object)
      .map(action => text(action.label)).filter(Boolean) : [];
    const choices = actions.length ? '（' + actions.join(' / ') + '）' : '';
    const body = [recap, ask + choices].filter(Boolean).join('\n\n');
    return { id: 'desktop-summary:' + id, text: clip(body, TEXT_CHARS) };
  }
}

/** Shared projection for native JSONL and live final frames. Never projects thinking. */
export function projectClaudeRecord(raw: Record<string, unknown>): ProjectedClaudeMessage[] {
  return projectRecord(raw, DETAIL_CHARS);
}

function projectRecord(raw: Record<string, unknown>, detailChars: number): ProjectedClaudeMessage[] {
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
  let imageCount = 0;
  for (let index = 0; index < content.length; index++) {
    const block: unknown = content[index];
    if (!object(block)) continue;
    if (raw.type === 'user' && block.type === 'image') {
      imageCount++;
      continue;
    }
    if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
      // Desktop can prepend a separate SDK reminder to a human message.
      // Do not expose it as the user's text (or as the conversation title).
      if (index === 0 && content.length > 1 && raw.type === 'user' && raw.entrypoint === 'claude-desktop'
        && raw.promptSource === 'sdk' && /^<system-reminder>[\s\S]*<\/system-reminder>$/.test(block.text.trim())) continue;
      result.push({ id: `${base}:text:${index}`, kind: raw.type,
        text: clip(block.text, TEXT_CHARS), createdAt, ...response });
    } else if (block.type === 'tool_use' && typeof block.name === 'string') {
      const id = typeof block.id === 'string' ? block.id : `${base}:${index}`;
      if (raw.entrypoint === 'claude-desktop' && raw.type === 'assistant' && message.role === 'assistant'
          && typeof raw.sessionId === 'string' && !raw.isCompactSummary && !raw.isVisibleInTranscriptOnly) {
        const card = desktopCard(block, id);
        if (card && !content.some(other => object(other) && other.type === 'text' &&
            typeof other.text === 'string' && other.text.trim() === card.text)) {
          result.push({ ...card, kind: 'assistant', createdAt });
        }
      }
      result.push({ id: 'tool:' + id, kind: 'tool', text: clip(block.name, 160),
        label: clip(block.name, 160),
        ...(detailChars ? { detailText: clip(JSON.stringify(block.input ?? {}, null, 2), detailChars) } : {}),
        createdAt });
    } else if (block.type === 'tool_result') {
      const id = typeof block.tool_use_id === 'string' ? block.tool_use_id : `${base}:${index}`;
      const text = !detailChars ? '' : typeof block.content === 'string' ? block.content
        : Array.isArray(block.content) ? block.content.filter(object)
          .filter(part => part.type === 'text' && typeof part.text === 'string').map(part => part.text).join('\n') : '';
      result.push({ id: 'tool-result:' + id, kind: 'tool', text: block.is_error ? '工具执行失败' : '工具结果',
        label: '工具结果', ...(detailChars ? { detailText: clip(text, detailChars) } : {}), createdAt,
        status: block.is_error ? 'failed' : 'completed' });
    }
  }
  // Keep only the count, never the source/data blocks; count once per message.
  if (imageCount) {
    const firstUser = result.find(part => part.kind === 'user');
    if (firstUser) firstUser.imageCount = imageCount;
    else result.push({ id: base + ':images', kind: 'user', text: '[图片]', imageCount, createdAt });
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
        const recorded = discovery ? recordedProject(folder.name, conversationRows) : undefined;
        // Two conversations can finish in the same child while belonging to
        // different projects. Do not share their discovery decisions.
        const projectKey = JSON.stringify([recorded, cwdRow.cwd]);
        let project = cwdCache.get(projectKey);
        if (project === undefined) {
          try {
            if (discovery) {
              const canonical = await discoveredProject(cwdRow.cwd, recorded, path.dirname(root), discovery.privateDirectory);
              project = { id: 'native-' + createHash('sha256').update(canonical).digest('hex').slice(0, 24),
                name: path.basename(canonical), cwd: canonical };
            } else {
              assertLocalPath(cwdRow.cwd);
              const canonical = await realpath(cwdRow.cwd);
              project = allowed.get(process.platform === 'win32' ? canonical.toLowerCase() : canonical) ?? null;
            }
          } catch { project = null; }
          cwdCache.set(projectKey, project);
        }
        if (!project) continue;
        let customTitle = '', summary = '';
        let model: string | undefined;
        for (const row of rows) {
          if (row.sessionId !== undefined && row.sessionId !== id) continue;
          const custom = row.customTitle ?? (row.type === 'custom-title' ? row.title : undefined);
          if (typeof custom === 'string' && custom.trim()) customTitle = custom;
          if (!internalClaudePrompt(row) && typeof row.summary === 'string' && row.summary.trim()) summary = row.summary;
          if (mainRecord(row) && row.type === 'assistant' && object(row.message) &&
              isClaudeModelId(row.message.model)) {
            model = row.message.model;
          }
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
  sessionBound: boolean;
  compactParent?: string;
  start: number;
  end: number;
  digest: string;
  cwd?: string;
  main: boolean;
  kind: string;
  messages: Pick<ClaudeMessage, 'id' | 'kind'>[];
  responseId?: string;
  toolIds: string[];
  resultIds: string[];
  supersedes: string[];
}

function conversationChain(nodes: Node[]) {
  const byId = new Map(nodes.map(row => [row.id, row]));
  const bridges = new Map<string, string>();
  // Only a native compaction boundary can bridge the two parts of a thread.
  // Follow the named earlier tail, never adjacent rows or an abandoned sibling.
  for (const row of nodes) {
    if (!row.compactParent) continue;
    const tail = byId.get(row.compactParent);
    if (tail?.sessionBound && tail.main && tail.start < row.start) bridges.set(row.id, tail.id);
  }
  const parentOf = (node: Node) => node.parent ?? bridges.get(node.id);
  const parents = new Set(nodes.map(parentOf));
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
      current = byId.get(parentOf(current) ?? '');
    }
    for (const id of walked) nearestMain.set(id, found ?? null);
    if (found) leaves.push(found);
  }
  const candidates = leaves.filter(row => row.main);
  const leaf = candidates.sort((a, b) => b.start - a.start)[0];
  if (!leaf) return { refs: [] as MessageRef[], complete: false };
  const chain = new Set<string>();
  let complete = false;
  let current: Node | undefined = leaf;
  while (current && !chain.has(current.id)) {
    chain.add(current.id);
    if (!current.parent && !current.compactParent) complete = true;
    current = byId.get(parentOf(current) ?? '');
  }
  // Parallel tool results fan out from separate assistant entries with the
  // same API response ID. Include these siblings only for an on-chain response.
  const responses = new Set(nodes.filter(row => chain.has(row.id) && row.main && row.responseId).map(row => row.responseId!));
  const tools = new Set<string>();
  for (const node of nodes) {
    if (node.main && node.start <= leaf.start && node.responseId && responses.has(node.responseId)) chain.add(node.id);
    if (chain.has(node.id)) for (const id of node.toolIds) tools.add(id);
  }
  for (const node of nodes) {
    if (node.main && node.start <= leaf.start && node.resultIds.length
      && node.messages.every(message => message.kind === 'tool') && node.resultIds.every(id => tools.has(id))) chain.add(node.id);
  }
  const superseded = new Set(nodes.filter(row => chain.has(row.id)).flatMap(row => row.supersedes));
  const messages = new Map<string, MessageRef>();
  for (const node of nodes) {
    if (!chain.has(node.id) || superseded.has(node.id)) continue;
    node.messages.forEach((m, part) => messages.set(m.id, { node, part, id: m.id }));
  }
  return { refs: [...messages.values()], complete };
}

interface MessageRef {
  node: Node;
  part: number;
  id: string;
}

interface Cursor { v: 2; id: string; end: number; consumed: number; hash: string }

function parseCursor(value: string, id: string): Cursor {
  try {
    if (value.length > 1000 || !/^cl2\.[A-Za-z0-9_-]+$/.test(value)) throw new Error();
    const raw: unknown = JSON.parse(Buffer.from(value.slice(4), 'base64url').toString('utf8'));
    if (!object(raw) || raw.v !== 2 || raw.id !== id || !Number.isSafeInteger(raw.end)
      || !Number.isSafeInteger(raw.consumed) || (raw.end as number) <= 0 || (raw.consumed as number) < 0
      || typeof raw.hash !== 'string' || !/^[a-f0-9]{64}$/.test(raw.hash)) throw new Error();
    return raw as unknown as Cursor;
  } catch { throw new ClaudeHistoryError('invalid_cursor'); }
}

interface Snapshot {
  start: number;
  end: number;
  anchor: string;
  nodes: Node[];
  bytes: number;
  refs: MessageRef[];
  complete: boolean;
  incompleteLine: boolean;
}

// Only offsets and graph identities need to survive scrolling. Body eviction never
// moves the cursor: a cold page re-reads the exact rows from its verified handle.
const snapshots = new HistoryCache<string, { snapshot: Snapshot; stamp: string; size: number }>(24 * MiB, 12);
const bodies = new HistoryCache<Node, ProjectedClaudeMessage[]>(10 * MiB, 4096);
const recent = new HistoryCache<string, string>(64 * 1024, 16);
type Sent = ReadonlyMap<string, DesktopText>;

function visibleRow(raw: Record<string, unknown>, session: HistorySession, sent: Sent) {
  const echo = sent.size ? desktopEcho(raw, session.id, sent) : undefined;
  const prompt = echo ? echo.caption ?? echo.text : desktopHumanFollowUp(raw, session.id);
  return prompt !== undefined ? { ...raw, type: 'user', isMeta: false, message: { role: 'user', content: prompt } } : raw;
}

function digest(bytes: Buffer) {
  return createHash('sha256').update(bytes).digest('hex');
}

function indexLine(line: TranscriptLine, session: HistorySession, sent: Sent): Node | undefined {
  const raw = parseLine(line);
  if (!raw || typeof raw.uuid !== 'string' || typeof raw.type !== 'string' || !CHAIN_TYPES.has(raw.type)
      || (raw.sessionId !== undefined && raw.sessionId !== session.id)) return;
  const projected = visibleRow(raw, session, sent);
  const main = mainRecord(projected);
  const content = object(raw.message) && Array.isArray(raw.message.content) ? raw.message.content.filter(object) : [];
  const sessionBound = raw.sessionId === session.id;
  const segment = object(raw.compactMetadata) && object(raw.compactMetadata.preservedSegment)
    ? raw.compactMetadata.preservedSegment : undefined;
  const bridge = sessionBound && main && raw.type === 'system' && raw.subtype === 'compact_boundary' &&
    raw.parentUuid === null && typeof raw.logicalParentUuid === 'string' &&
    (!segment || segment.tailUuid === raw.logicalParentUuid);
  const messages = projectRecord(projected, 0);
  const node: Node = { id: raw.uuid, parent: typeof raw.parentUuid === 'string' ? raw.parentUuid : null, sessionBound,
    ...(bridge ? { compactParent: raw.logicalParentUuid as string } : {}),
    ...(main && typeof raw.cwd === 'string' ? { cwd: raw.cwd } : {}),
    start: line.start, end: line.end, digest: digest(line.bytes), main, kind: projected !== raw ? 'user' : raw.type,
    messages: messages.map(({ id, kind }) => ({ id, kind })),
    ...(object(raw.message) && typeof raw.message.id === 'string' ? { responseId: raw.message.id } : {}),
    toolIds: content.filter(b => b.type === 'tool_use' && typeof b.id === 'string').map(b => b.id as string),
    resultIds: content.filter(b => b.type === 'tool_result' && typeof b.tool_use_id === 'string').map(b => b.tool_use_id as string),
    supersedes: !internalClaudePrompt(raw) && Array.isArray(raw.supersedes) ? raw.supersedes.filter((id): id is string => typeof id === 'string') : [],
  };
  if (messages.length) bodies.set(node, messages, jsonBytes(messages) + 512);
  return node;
}

async function readBody(handle: FileHandle, ref: MessageRef, session: HistorySession, sent: Sent, detailChars: number) {
  const { node, part } = ref;
  const needsTool = detailChars && node.messages[part]?.kind === 'tool';
  let messages = needsTool ? undefined : bodies.get(node);
  if (!messages) {
    const line = await readLine(handle, { start: node.start, end: node.end });
    const raw = parseLine(line);
    if (!raw || digest(line.bytes) !== node.digest) throw new ClaudeHistoryError('invalid_cursor');
    messages = projectRecord(visibleRow(raw, session, sent), needsTool ? detailChars : 0);
    if (!needsTool) bodies.set(node, messages, jsonBytes(messages) + 512);
  }
  const item = messages[part];
  if (!item || item.id !== ref.id) throw new ClaudeHistoryError('invalid_cursor');
  return { ...item };
}

async function extend(handle: FileHandle, session: HistorySession, sent: Sent, prior: Snapshot, appendedEnd?: number) {
  const block = await transcriptBlock(handle, appendedEnd ?? prior.start, appendedEnd ? prior.end : 0);
  const extra: Node[] = [];
  let bytes = prior.bytes;
  let incompleteLine = prior.incompleteLine;
  for (const line of block.rows) {
    const node = indexLine(line, session, sent);
    if (line.abbreviated && !node) incompleteLine = true;
    if (node) { extra.push(node); bytes += jsonBytes(node) + 224; }
  }
  extra.reverse();
  const nodes = appendedEnd ? prior.nodes.concat(extra) : extra.concat(prior.nodes);
  const view = conversationChain(nodes);
  return { ...prior, ...view, start: appendedEnd ? prior.start : block.start, nodes, bytes, incompleteLine };
}

// Count from the fixed tail, not from the oldest row currently in memory. The
// boundary stays valid as more blocks are indexed or another turn is appended.
function pageCursors(identity: string, id: string, { end, anchor, refs }: Snapshot) {
  const hash = createHash('sha256').update(JSON.stringify([identity, end, anchor]));
  let next = 0;
  // The same forward walk serves the page and all its deferred tool details.
  function mark(consumed: number) {
    if (consumed >= refs.length || consumed < next - 1) throw new ClaudeHistoryError('invalid_cursor');
    while (next <= consumed) {
      const ref = refs[refs.length - 1 - next++]!;
      hash.update(JSON.stringify([ref.id, ref.node.start, ref.node.digest]));
    }
    return hash.copy().digest('hex');
  }
  function encode(consumed: number) {
    return 'cl2.' + Buffer.from(JSON.stringify({
      v: 2, id, end, consumed, hash: mark(consumed),
    } satisfies Cursor)).toString('base64url');
  }
  return { mark, encode };
}

async function snapshotFor(handle: FileHandle, session: HistorySession, sent: Sent, cursor: Cursor | undefined, limit: number) {
  const stat = await handle.stat({ bigint: true });
  const size = Number(stat.size);
  const end = cursor?.end ?? await completeEnd(handle, size);
  if (end > size) throw new ClaudeHistoryError('invalid_cursor');
  const identity = JSON.stringify([session.file, session.id, session.project.cwd, stat.dev.toString(), stat.ino.toString()]);
  const scope = createHash('sha256').update(identity).update(JSON.stringify([...sent])).digest('hex');
  const key = scope + ':' + end;
  const stamp = [size, stat.mtimeNs, stat.ctimeNs].join(':');
  const cached = snapshots.get(key);
  // A scroll pins a completed prefix. Appends beyond its end must not force
  // a rescan of every earlier page on each live event.
  let snapshot = cached && (cached.stamp === stamp || (size > cached.size &&
    cached.snapshot.anchor === await transcriptAnchor(handle, end))) ? cached.snapshot : undefined;
  if (!snapshot) {
    const anchor = await transcriptAnchor(handle, end);
    const latest = recent.get(scope);
    const prev = latest ? snapshots.get(latest)?.snapshot : undefined;
    // The writer only appends complete lines. A changed tail or rewritten file
    // discards the index. Do not copy a deep scroll's entire graph on a head poll.
    if (!cursor && prev && end > prev.end && end - prev.end <= MiB && prev.nodes.length <= 1500 &&
        prev.anchor === await transcriptAnchor(handle, prev.end)) {
      snapshot = { ...await extend(handle, session, sent, prev, end), end, anchor };
    } else {
      snapshot = { end, start: end, anchor, bytes: 256, nodes: [],
        refs: [], complete: false, incompleteLine: false };
    }
  }
  const consumed = cursor?.consumed ?? 0;
  while (snapshot.start && !snapshot.complete && snapshot.refs.length <= consumed + limit) {
    snapshot = await extend(handle, session, sent, snapshot);
  }
  const cursors = pageCursors(identity, session.id, snapshot);
  if (cursor && cursor.hash !== cursors.mark(consumed)) {
    throw new ClaudeHistoryError('invalid_cursor');
  }
  snapshots.set(key, { snapshot, stamp, size }, snapshot.bytes);
  if (!cursor) recent.set(scope, key, 256);
  return { cursors, snapshot, consumed };
}

export async function readClaudeHistory(session: HistorySession, options: { before?: string; limit?: number; toolView?: 'summary' | 'detail' } = {},
  localSends: readonly DesktopText[] = []): Promise<HistoryPage<ProjectedClaudeMessage> & { truncated?: boolean }> {
  if (!session.transcriptRoot) throw new ClaudeHistoryError('history_unavailable');
  const cursor = options.before !== undefined ? parseCursor(options.before, session.id) : undefined;
  const limit = historyLimit(options.limit);
  const handle = await openTranscript(session.transcriptRoot, session.file, session.id);
  try {
    const sent = new Map(localSends.filter(item => item.sessionId === session.id).map(item => [item.messageId, item]));
    const { snapshot, cursors, consumed } = await snapshotFor(handle, session, sent, cursor, limit);
    const { refs } = snapshot;
    const detailChars = options.toolView === 'summary' ? 0 :
      options.toolView === 'detail' && cursor && limit === 1 ? TEXT_CHARS : DETAIL_CHARS;
    const upper = refs.length - consumed;
    // Check the actual page's provenance again even on cache hits. An arbitrary
    // number of historic working directories can occur in a single project.
    const cwds = new Set<string>();
    for (const { node } of refs.slice(Math.max(0, upper - limit), upper)) {
      if (node.cwd !== undefined) cwds.add(node.cwd);
    }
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
    const budget = new PageBudget(limit);
    const items: ProjectedClaudeMessage[] = [];
    for (let i = upper - 1; i >= 0 && items.length < limit; i--) {
      const ref = refs[i]!;
      const item = await readBody(handle, ref, session, sent, detailChars);
      if (options.toolView && item.kind === 'tool') {
        if (!detailChars) item.detailCursor = cursors.encode(consumed + items.length);
        item.detailVersion = ref.node.digest.slice(0, 24);
      }
      if (!budget.add([item])) break;
      items.push(item);
    }
    const count = consumed + items.length;
    const nextCursor = count < refs.length ? cursors.encode(count) : null;
    return { items: items.reverse(), nextCursor, ...(snapshot.incompleteLine ? { truncated: true } : {}) };
  } catch (error) {
    if (error instanceof ClaudeHistoryError) throw error;
    throw new ClaudeHistoryError('history_unavailable');
  } finally { await handle.close(); }
}
