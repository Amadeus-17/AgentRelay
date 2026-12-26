// 调查材料（见 合并方案_v2.md 执行说明第 4 条）：只在本机确认接口形状，不进入正式代码，输出不保存。
// 会读取桌面内部令牌，并对本机自签证书跳过校验；正式适配器必须先做进程身份校验。
// Read-only probe of the local Antigravity 2.x language server.
// Prints structure (field names, counts), never message text or the token.
import https from 'node:https';
import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const devPort = Number(readFileSync(path.join(os.homedir(), 'AppData/Roaming/Antigravity/DevToolsActivePort'), 'utf8').split(/\r?\n/)[0]);
const targets = await (await fetch(`http://127.0.0.1:${devPort}/json/list`)).json();
const page = targets.find(t => t.type === 'page' && /^https:\/\/127\.0\.0\.1:\d+\//.test(t.url));
if (!page) throw new Error('hub page not found');
const lsOrigin = new URL(page.url).origin;
console.log('hub page found:', Boolean(page));

const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
let id = 0; const pending = new Map();
ws.onmessage = ev => { const m = JSON.parse(ev.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } };
const cdp = (method, params = {}) => new Promise(r => { const i = ++id; pending.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
const ev = await cdp('Runtime.evaluate', { expression: `(() => window.__APP_CONFIG__?.csrfToken || localStorage.getItem('agy_session_csrf_token') || '')()`, returnByValue: true });
const token = ev.result?.result?.value || '';
console.log('token found:', token.length > 0, '(length', token.length + ')');
ws.close();

const agent = new https.Agent({ rejectUnauthorized: false });
function rpc(method, body) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = https.request(`${lsOrigin}/exa.language_server_pb.LanguageServerService/${method}`, {
      method: 'POST', agent,
      headers: { 'Content-Type': 'application/json', 'Connect-Protocol-Version': '1', 'x-codeium-csrf-token': token, 'Content-Length': Buffer.byteLength(data) },
    }, res => { let b = ''; res.setEncoding('utf8'); res.on('data', c => b += c); res.on('end', () => resolve({ status: res.statusCode, ctype: res.headers['content-type'], body: b })); });
    req.on('error', reject); req.end(data);
  });
}
const shape = (v, depth = 0) => {
  if (Array.isArray(v)) return `[${v.length}]` + (v.length && depth < 2 ? shape(v[0], depth + 1) : '');
  if (v && typeof v === 'object') return depth > 2 ? '{…}' : '{' + Object.keys(v).slice(0, 40).map(k => k + (typeof v[k] === 'object' ? ':' + shape(v[k], depth + 1) : '')).join(',') + '}';
  return typeof v;
};

const r = await rpc('GetAllCascadeTrajectories', {});
console.log('GetAllCascadeTrajectories ->', r.status, r.ctype);
try {
  const j = JSON.parse(r.body);
  const sums = j.trajectorySummaries || {};
  const ids = Object.keys(sums);
  console.log('conversations:', ids.length);
  if (ids.length) {
    const first = sums[ids[0]];
    console.log('summary fields:', Object.keys(first).join(', '));
    const statuses = {}; for (const k of ids) { const s = sums[k].status ?? '(none)'; statuses[s] = (statuses[s] || 0) + 1; }
    console.log('status values:', JSON.stringify(statuses));
  } else console.log('top-level:', shape(j));
} catch { console.log('non-JSON body, first 200 chars:', r.body.slice(0, 200)); }
