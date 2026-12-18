import { loopbackFetch } from './loopback-fetch.mjs';
import { pathToFileURL } from 'node:url';

const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const maxResponseBytes = 256 * 1024;

async function readJSON(response) {
  const reader = response.body?.getReader();
  if (!reader) throw new Error('missing_body');
  const chunks = [];
  let length = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      length += chunk.value.byteLength;
      if (length > maxResponseBytes) throw new Error('body_too_large');
      chunks.push(chunk.value);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } finally {
    await reader.cancel().catch(() => {});
  }
}

// Run inside the temporary, officially registered Sidecar. Credential data stays
// in the host-assigned environment and never appears in the JSON report.
export async function probeCreateContext({ projectId, conversationId }, { env = process.env, fetch = loopbackFetch } = {}) {
  if (!uuid.test(projectId ?? '') || (conversationId !== undefined && !uuid.test(conversationId))) {
    return { status: 'invalid_test_scope' };
  }
  projectId = projectId.toLowerCase();
  const address = env.ANTIGRAVITY_LS_ADDRESS;
  const token = env.ANTIGRAVITY_CSRF_TOKEN;
  const addressMatch = /^(127\.0\.0\.1|\[::1\]|localhost):(\d{1,5})$/i.exec(address?.trim() ?? '');
  const hostProject = env.ANTIGRAVITY_PROJECT_ID;
  const context = { hostAddress: Boolean(address), hostAuthorization: Boolean(token),
    projectContextMatched: hostProject ? hostProject.toLowerCase() === projectId : null };
  if (!address || !token) return { status: 'host_context_unavailable', ...context };
  if (!addressMatch || Number(addressMatch[2]) < 1 || Number(addressMatch[2]) > 65535) {
    const addressFormat = /[a-z][a-z0-9+.-]*:\/\//i.test(address) ? 'url' : address.includes(':') ? 'other_host_port' : 'other';
    return { status: 'invalid_host_context', issue: 'address', addressFormat, ...context };
  }
  if (typeof token !== 'string' || token.length > 4096 || /[\r\n]/.test(token)) {
    return { status: 'invalid_host_context', issue: 'authorization_format', ...context };
  }
  const endpoint = (addressMatch[1].toLowerCase() === 'localhost' ? '127.0.0.1' : addressMatch[1]) + ':' + addressMatch[2];

  async function call(method, body) {
    const response = await fetch('http://' + endpoint + '/product.v1.ConversationService/' + method, {
      method: 'POST', body: JSON.stringify(body), redirect: 'error', signal: AbortSignal.timeout(2500),
      headers: { 'Content-Type': 'application/json', 'Connect-Protocol-Version': '1', 'x-antigravity-csrf-token': token },
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      return { httpStatus: response.status };
    }
    return { value: await readJSON(response) };
  }

  try {
    const list = await call('ListConversations', { projectId, pageSize: 1 });
    if (list.httpStatus) return { status: 'list_unavailable', httpStatus: list.httpStatus, ...context };
    const rows = list.value?.conversations ?? [];
    if (!Array.isArray(rows) || rows.length > 1 || rows.some(row => row?.metadata?.projectId?.toLowerCase() !== projectId)) {
      return { status: 'unexpected_project_result', ...context };
    }
    const expected = conversationId?.toLowerCase() ?? rows[0]?.id?.toLowerCase();
    if (!uuid.test(expected ?? '')) return { status: 'list_verified', matchedConversation: false, ...context };
    const get = await call('GetConversation', { conversationId: expected });
    if (get.httpStatus) return { status: 'get_unavailable', httpStatus: get.httpStatus, ...context };
    const result = get.value?.conversation ?? get.value;
    const matches = result?.id?.toLowerCase() === expected && result?.metadata?.projectId?.toLowerCase() === projectId;
    return { status: matches ? 'project_verified' : 'unexpected_project_result', matchedConversation: matches, ...context };
  } catch {
    return { status: 'read_failed', ...context };
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [projectId, conversationId] = process.argv.slice(2);
  console.log(JSON.stringify(await probeCreateContext({ projectId, conversationId })));
}
