import { lstat, readFile, readdir, realpath } from 'node:fs/promises';
import path from 'node:path';

const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const modelId = /^[a-z0-9][a-z0-9._-]{0,95}$/;
const defaultCreateModel = 'claude-sonnet-5-5-medium';
const rejectedCodes = new Set([400, 401, 403, 404, 405, 422, 501]);
const UNGROUPED_PROJECT_ID = '00000000-0000-0000-0000-000000000000';
const projectBytes = 64 * 1024;
const responseBytes = 256 * 1024;

function loopbackEndpoint(address) {
  const match = /^(127\.0\.0\.1|\[::1\]|localhost):(\d{1,5})$/i.exec(address?.trim() ?? '');
  if (!match || Number(match[2]) < 1 || Number(match[2]) > 65535) return;
  return (match[1].toLowerCase() === 'localhost' ? '127.0.0.1' : match[1]) + ':' + match[2];
}

async function readResponse(response) {
  const reader = response.body?.getReader();
  const chunks = [];
  let size = 0;
  if (!reader) return;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return JSON.parse(Buffer.concat(chunks).toString('utf8'));
      size += value.byteLength;
      if (size > responseBytes) return;
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

async function readProject(directory, projectId) {
  if (!path.isAbsolute(directory) || !uuid.test(projectId)) return;
  try {
    const base = await realpath(directory);
    const file = path.join(base, projectId + '.json');
    const entry = await lstat(file);
    if (!entry.isFile() || entry.isSymbolicLink() || entry.nlink !== 1 || entry.size > projectBytes
      || path.relative(file, await realpath(file)) !== '') return;
    const project = JSON.parse((await readFile(file, 'utf8')).replace(/^\uFEFF/, ''));
    if (typeof project.id !== 'string' || project.id.toLowerCase() !== projectId
      || typeof project.name !== 'string' || project.sidecar) return;
    const name = project.name.replace(/[\x00-\x1f\x7f]+/g, ' ').trim().slice(0, 160).replace(/[\uD800-\uDBFF]$/, '');
    if (name) return { id: projectId, name };
  } catch { /* A project may have been deleted or may belong to another host. */ }
}

function matchingConversation(value, projectId) {
  const id = value?.id;
  const project = value?.metadata?.projectId;
  const matches = projectId === UNGROUPED_PROJECT_ID
    ? !project || project === projectId || project === 'outside-of-project'
    : typeof project === 'string' && project.toLowerCase() === projectId;
  if (matches && typeof id === 'string' && uuid.test(id)) return id.toLowerCase();
}

export function validCreateModel(model) {
  return model === undefined || typeof model === 'string' && modelId.test(model);
}

// This client runs only in the installed, opted-in Sidecar. The gateway never
// receives either of the credentials the Antigravity host injects into it.
export function createConversationService({ projectsDirectory, env = process.env, fetch = globalThis.fetch }) {
  const endpoint = loopbackEndpoint(env.ANTIGRAVITY_LS_ADDRESS);
  const token = env.ANTIGRAVITY_CSRF_TOKEN;
  if (!endpoint || typeof token !== 'string' || !token || token.length > 4096 || /[\r\n]/.test(token)) return;

  async function call(method, body, timeout) {
    try {
      const response = await fetch('http://' + endpoint + '/product.v1.ConversationService/' + method, {
        method: 'POST', body: JSON.stringify(body), redirect: 'error', signal: AbortSignal.timeout(timeout),
        headers: { 'Content-Type': 'application/json', 'Connect-Protocol-Version': '1', 'x-antigravity-csrf-token': token },
      });
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        return { httpStatus: response.status };
      }
      return { value: await readResponse(response) };
    } catch { return {}; }
  }

  return {
    async projects() {
      const files = await readdir(projectsDirectory).catch(() => []);
      const choices = [];
      for (const file of files) {
        if (!file.endsWith('.json')) continue;
        const project = await readProject(projectsDirectory, file.slice(0, -5).toLowerCase());
        if (project && project.id !== UNGROUPED_PROJECT_ID) choices.push(project);
        if (choices.length >= 256) break;
      }
      choices.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
      choices.unshift({ id: UNGROUPED_PROJECT_ID, name: '默认（不归属项目）' });
      const { value } = await call('ListConversations', { pageSize: 1 }, 2500);
      if (!value || typeof value !== 'object' || Array.isArray(value)) return [];
      const rows = value.conversations;
      return rows === undefined || Array.isArray(rows) && rows.length <= 1
        && rows.every(row => typeof row?.id === 'string' && uuid.test(row.id)) ? choices : [];
    },
    async create(request, isAllowed) {
      const { opId, text, model = defaultCreateModel } = request;
      const projectId = request.conversationId.toLowerCase();
      const scope = projectId === UNGROUPED_PROJECT_ID ? {} : { projectId };
      if (projectId !== UNGROUPED_PROJECT_ID && !await readProject(projectsDirectory, projectId)) return { status: 'failed', code: 'project_not_verified' };
      if (!validCreateModel(model)) return { status: 'failed', code: 'create_rejected' };
      if (!await isAllowed()) return { status: 'state_changed', code: 'create_unavailable' };
      const dispatchedAt = new Date().toISOString();
      const tag = 'agentrelay-' + opId;
      const { value, httpStatus } = await call('CreateConversation', {
        ...scope, model, tags: [tag], prompt: [{ text }],
      }, 15_000);
      let createdConversationId = matchingConversation(value?.conversation, projectId);
      if (rejectedCodes.has(httpStatus)) return { status: 'failed', code: 'create_rejected', dispatchedAt };
      if (!createdConversationId && await isAllowed()) {
        // A timeout can follow successful creation. Read only; never submit twice.
        const { value: listed } = await call('ListConversations', { ...scope, tags: [tag], pageSize: 2 }, 2500);
        const rows = listed?.conversations;
        if (Array.isArray(rows) && rows.length === 1 && !listed.nextPageToken && Array.isArray(rows[0]?.metadata?.tags)
          && rows[0].metadata.tags.includes(tag)) {
          createdConversationId = matchingConversation(rows[0], projectId);
        }
      }
      return createdConversationId ? { status: 'applied', createdConversationId, dispatchedAt }
        : { status: 'unknown', code: 'create_unconfirmed', dispatchedAt };
    },
  };
}
