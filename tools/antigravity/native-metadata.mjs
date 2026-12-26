import { execFile } from 'node:child_process';
import { lstat, open, readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const maxOutputBytes = 256 * 1024;
const unavailable = Object.freeze({ wasVerified: false, createdAt: null });
const execute = promisify(execFile);

function object(value) {
  return value && typeof value === 'object' && !Array.isArray(value);
}

function commandFor(cli, conversationId) {
  if (typeof cli?.executable !== 'string' || !path.isAbsolute(cli.executable)) return;
  if (cli.idleTransport === 'native') {
    return { program: cli.executable, args: [...(cli.argsPrefix ?? []), 'get-conversation-metadata', conversationId] };
  }
  if (cli.idleTransport !== 'cmd') return;
  const wrapper = path.basename(cli.executable).toLowerCase();
  const systemRoot = process.env.SystemRoot;
  if (!['agentapi.cmd', 'agentapi.bat'].includes(wrapper) || !systemRoot || !path.isAbsolute(systemRoot)) return;
  // The executable name and method are fixed, and the only interpolated value is a canonical UUID.
  const line = '.\\' + wrapper + ' get-conversation-metadata ' + conversationId;
  return {
    program: path.join(systemRoot, 'System32', 'cmd.exe'),
    args: ['/d', '/v:off', '/s', '/c', line],
    options: { cwd: path.dirname(cli.executable), windowsVerbatimArguments: true },
  };
}

async function invoke(command) {
  const { stdout } = await execute(command.program, command.args, {
    ...command.options, encoding: 'utf8', shell: false, windowsHide: true,
    timeout: 5_000, maxBuffer: maxOutputBytes,
  });
  return stdout;
}

function uriValues(value, fromWorkspaces) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 16) return;
  const uris = value.map(item => fromWorkspaces && object(item) ? item.workspaceFolderAbsoluteUri : item);
  if (!uris.every(uri => typeof uri === 'string' && uri.length <= 4096)) return;
  return uris;
}

async function workspaceMatches(metadata, workspace) {
  const direct = uriValues(metadata.workspaceUris, false);
  const nested = uriValues(metadata.workspaces, true);
  if (!direct || !nested) return false;
  const uris = [...direct, ...nested];
  if (!uris.length) return true;
  if (typeof workspace !== 'string' || !path.isAbsolute(workspace)) return false;
  const expected = await realpath(workspace);
  if (!(await stat(expected)).isDirectory()) return false;
  for (const uri of uris) {
    if (!uri.startsWith('file:///')
      || (process.platform === 'win32' && !/^file:\/\/\/[A-Za-z](?::|%3[aA])\//.test(uri))) return false;
    const value = new URL(uri);
    if (value.protocol !== 'file:' || value.host || value.search || value.hash) return false;
    const reported = await realpath(fileURLToPath(value));
    if (path.relative(expected, reported) !== '') return false;
  }
  return true;
}

function visibleWorkspaces(metadata) {
  const direct = uriValues(metadata.workspaceUris, false) ?? [];
  const nested = uriValues(metadata.workspaces, true) ?? [];
  const workspaces = new Set();
  for (const uri of [...direct, ...nested]) {
    try {
      const url = new URL(uri);
      if (url.protocol !== 'file:' || url.host || url.search || url.hash) continue;
      const workspace = fileURLToPath(url);
      if (path.isAbsolute(workspace) && workspace.length <= 4096) workspaces.add(workspace);
    } catch { /* A remote or invalid workspace URI is not a local folder. */ }
  }
  return [...workspaces].slice(0, 16);
}

function createdAt(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/.test(value)) return null;
  const time = Date.parse(value);
  if (!Number.isFinite(time)) return null;
  const normalized = new Date(time).toISOString();
  return normalized.slice(0, 19) === value.slice(0, 19) ? normalized : null;
}

async function nativeEnvelope(cli, conversationId, run) {
  if (typeof conversationId !== 'string' || !uuid.test(conversationId)) return;
  const canonicalConversation = conversationId.toLowerCase();
  const command = commandFor(cli, canonicalConversation);
  if (!command) return;
  try {
    const output = await run(command);
    if (typeof output !== 'string' || Buffer.byteLength(output) > maxOutputBytes) return;
    const parsed = JSON.parse(output.replace(/^\uFEFF/, ''));
    const envelope = parsed?.response?.conversationMetadata;
    const metadata = envelope?.metadata;
    if (!object(envelope) || !object(metadata)) return;
    const ids = [envelope.conversationId, metadata.conversationId].filter(id => id !== undefined);
    if (ids.some(id => typeof id !== 'string' || id.toLowerCase() !== canonicalConversation)) return;
    return { id: canonicalConversation, metadata, envelope };
  } catch { /* Only an authenticated, well-formed native response is usable. */ }
}

/** Only positively identified desktop conversation metadata leaves the native invocation. */
export async function readNativeConversationMetadata(cli, request, run = invoke) {
  const { conversationId, projectId, workspace } = request ?? {};
  if (typeof projectId !== 'string' || !uuid.test(projectId)) return unavailable;
  const found = await nativeEnvelope(cli, conversationId, run);
  if (!found || typeof found.metadata.projectId !== 'string' ||
      found.metadata.projectId.toLowerCase() !== projectId.toLowerCase()) return unavailable;
  try {
    const { metadata } = found;
    if (!await workspaceMatches(metadata, workspace)) return unavailable;
    return { wasVerified: true, createdAt: createdAt(metadata.createdAt) };
  } catch {
    return unavailable;
  }
}

function displayText(value) {
  return typeof value === 'string' && value.trim() ? value.trim().replace(/[\x00-\x1f\x7f]+/g, ' ').slice(0, 160) : undefined;
}

export function nativeConversationTitle(value) {
  if (typeof value !== 'string') return;
  const title = value.replace(/[\x00-\x1f\x7f]+/g, ' ').trim();
  // A protocol envelope or an untitled marker is not a desktop title.
  if (!title || /^\(untitled\)$/i.test(title) || /<\/?[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+(?=[\s/>]|$)/.test(title)) return;
  return title.slice(0, 160).trimEnd().replace(/[\uD800-\uDBFF]$/, '');
}

async function localRegularFile(filename) {
  try {
    const info = await lstat(filename, { bigint: true });
    if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1n || path.relative(filename, await realpath(filename))) {
      throw new Error('Untrusted Antigravity summary cache path');
    }
    return info;
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
}

/** Read only the display title for a Desktop UUID and project already verified through agentapi. */
export async function readDesktopSummaryTitle(directory, conversationId, projectId) {
  if (!path.isAbsolute(directory ?? '') || !uuid.test(conversationId ?? '') || !/^[a-z\d_-]{1,100}$/i.test(projectId ?? '')) return;
  const filename = path.join(directory, 'conversation_summaries.db');
  try {
    const initial = await localRegularFile(filename);
    if (!initial) return;
    const header = Buffer.alloc(20);
    const file = await open(filename, 'r');
    let bytesRead;
    try { ({ bytesRead } = await file.read(header)); }
    finally { await file.close(); }
    if (bytesRead !== header.length || header.toString('ascii', 0, 16) !== 'SQLite format 3\0') return;
    const { DatabaseSync } = await import('node:sqlite');
    let connectionPath = filename;
    let checkpointed = false;
    if (header[18] === 2 || header[19] === 2) {
      const wal = await localRegularFile(filename + '-wal');
      const shm = await localRegularFile(filename + '-shm');
      if (Boolean(wal) !== Boolean(shm)) return;
      // A read-only open can create missing WAL files. When Antigravity has
      // already checkpointed and closed both, read the base without locking.
      if (!wal) {
        const uri = pathToFileURL(filename);
        uri.search = 'mode=ro&immutable=1';
        connectionPath = uri.href;
        checkpointed = true;
      }
    }
    const database = new DatabaseSync(connectionPath, { readOnly: true, allowExtension: false, timeout: 100 });
    try {
      database.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF;');
      const table = database.prepare("SELECT type FROM pragma_table_list('conversation_summaries') WHERE schema = 'main'").get();
      if (table?.type !== 'table') return;
      const rows = database.prepare(`SELECT CASE
          WHEN project_id IS NULL THEN ''
          WHEN typeof(project_id) = 'text' AND length(CAST(project_id AS BLOB)) <= 100 THEN project_id END AS project_id,
          CASE WHEN typeof(title) = 'text' AND length(CAST(title AS BLOB)) <= 4096 THEN title END AS title
        FROM main.conversation_summaries WHERE conversation_id = ? LIMIT 2`).all(conversationId.toLowerCase());
      if (rows.length !== 1) return;
      const row = rows[0];
      if (typeof row.project_id !== 'string') return;
      const reportedProject = row.project_id.toLowerCase();
      if ((reportedProject || 'antigravity-unassigned') !== projectId.toLowerCase()) return;
      if (checkpointed) {
        const current = await localRegularFile(filename);
        if (!current || current.ino !== initial.ino || current.dev !== initial.dev || current.size !== initial.size
          || current.mtimeNs !== initial.mtimeNs || await localRegularFile(filename + '-wal')
          || await localRegularFile(filename + '-shm')) return;
      }
      return nativeConversationTitle(row.title);
    } finally { database.close(); }
  } catch { /* Older runtimes, a changed schema, or a busy cache leave the title to history. */ }
}

async function readProjectName(directory, id) {
  if (!path.isAbsolute(directory ?? '') || !uuid.test(id)) return;
  try {
    const base = await realpath(directory);
    const file = path.join(base, id + '.json');
    const info = await lstat(file);
    if (!info.isFile() || info.isSymbolicLink() || info.size > 64 * 1024) return;
    const project = JSON.parse((await readFile(file, 'utf8')).replace(/^\uFEFF/, ''));
    if (typeof project.id === 'string' && project.id.toLowerCase() === id) return displayText(project.name);
  } catch { /* Some older or archived chats refer to a project no longer configured. */ }
}

/** Global enrollment only. Project metadata is projected, never returned raw. */
export async function readGlobalNativeMetadata(cli, conversationId, projectsDirectory, run = invoke) {
  const found = await nativeEnvelope(cli, conversationId, run);
  if (!found) return null;
  const { id, envelope, metadata } = found;
  const projectId = typeof metadata.projectId === 'string' && /^[a-z\d_-]{1,100}$/i.test(metadata.projectId)
    ? metadata.projectId.toLowerCase() : 'antigravity-unassigned';
  const workspaces = visibleWorkspaces(metadata);
  const name = await readProjectName(projectsDirectory, projectId) ?? displayText(metadata.projectName)
    ?? (workspaces[0] ? path.basename(workspaces[0]) : '未分组');
  const title = nativeConversationTitle(envelope.title) ?? nativeConversationTitle(metadata.title);
  return { id, createdAt: createdAt(metadata.createdAt), ...(title ? { title } : {}),
    project: { id: projectId, name, ...(workspaces[0] ? { workspace: workspaces[0], workspaces } : {}) } };
}
