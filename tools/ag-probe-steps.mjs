// 调查材料（见 合并方案_v2.md 执行说明第 4 条）：只在本机确认接口形状，不进入正式代码，输出不保存。
// 会读取桌面内部令牌，并对本机自签证书跳过校验；正式适配器必须先做进程身份校验。
// Read-only probe #2: step shapes and a server-streaming call. Prints field names / counts only.
import https from 'node:https';
import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const devPort = Number(readFileSync(path.join(os.homedir(), 'AppData/Roaming/Antigravity/DevToolsActivePort'), 'utf8').split(/\r?\n/)[0]);
const targets = await (await fetch(`http://127.0.0.1:${devPort}/json/list`)).json();
const page = targets.find(t => t.type === 'page' && /^https:\/\/127\.0\.0\.1:\d+\//.test(t.url));
const lsOrigin = new URL(page.url).origin;
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
const tok = await new Promise(r => { ws.onmessage = ev => r(JSON.parse(ev.data).result?.result?.value || ''); ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression: `window.__APP_CONFIG__?.csrfToken || localStorage.getItem('agy_session_csrf_token') || ''`, returnByValue: true } })); });
ws.close();
const agent = new https.Agent({ rejectUnauthorized: false });
const base = `${lsOrigin}/exa.language_server_pb.LanguageServerService/`;
const headers = (ct, len) => ({ 'Content-Type': ct, 'Connect-Protocol-Version': '1', 'x-codeium-csrf-token': tok, 'Content-Length': len });

function unary(method, body) {
  const data = JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = https.request(base + method, { method: 'POST', agent, headers: headers('application/json', Buffer.byteLength(data)) },
      res => { let b = ''; res.setEncoding('utf8'); res.on('data', c => b += c); res.on('end', () => resolve({ status: res.statusCode, body: b })); });
    req.on('error', reject); req.end(data);
  });
}
function firstStreamFrame(method, body, ms = 8000) {
  const json = Buffer.from(JSON.stringify(body));
  const env = Buffer.alloc(5 + json.length); env[0] = 0; env.writeUInt32BE(json.length, 1); json.copy(env, 5);
  return new Promise((resolve) => {
    const req = https.request(base + method, { method: 'POST', agent, headers: headers('application/connect+json', env.length) }, res => {
      let buf = Buffer.alloc(0);
      const timer = setTimeout(() => { req.destroy(); resolve({ status: res.statusCode, ctype: res.headers['content-type'], frame: null }); }, ms);
      res.on('data', c => {
        buf = Buffer.concat([buf, c]);
        if (buf.length >= 5) { const n = buf.readUInt32BE(1); if (buf.length >= 5 + n) { clearTimeout(timer); req.destroy(); resolve({ status: res.statusCode, ctype: res.headers['content-type'], flags: buf[0], frame: buf.subarray(5, 5 + n).toString('utf8') }); } }
      });
    });
    req.on('error', e => resolve({ error: e.message })); req.end(env);
  });
}

const all = JSON.parse((await unary('GetAllCascadeTrajectories', {})).body);
const ids = Object.keys(all.trajectorySummaries || {});
const id = ids.sort((a, b) => (all.trajectorySummaries[b].lastModifiedTime || '').localeCompare(all.trajectorySummaries[a].lastModifiedTime || ''))[0];
const steps = await unary('GetCascadeTrajectorySteps', { cascadeId: id, trajectoryVerbosity: 'CLIENT_TRAJECTORY_VERBOSITY_PROD_UI', stepOffset: 0 });
console.log('GetCascadeTrajectorySteps ->', steps.status);
try {
  const j = JSON.parse(steps.body); const arr = j.steps || [];
  console.log('steps returned:', arr.length, '| response keys:', Object.keys(j).join(','));
  const types = {}; for (const s of arr) types[s.type] = (types[s.type] || 0) + 1;
  console.log('step types:', JSON.stringify(types));
  const u = arr.find(s => /USER_INPUT/.test(s.type)); if (u) console.log('user step keys:', Object.keys(u).join(','), '| userInput keys:', Object.keys(u.userInput || {}).join(','));
  const p = arr.find(s => /PLANNER_RESPONSE/.test(s.type)); if (p) console.log('planner step keys:', Object.keys(p).join(','), '| plannerResponse keys:', Object.keys(p.plannerResponse || {}).join(','));
} catch { console.log('body head:', steps.body.slice(0, 200)); }

const sub = await firstStreamFrame('JetboxSubscribeToSummaries', {});
console.log('JetboxSubscribeToSummaries ->', sub.status, sub.ctype, 'flags', sub.flags, sub.error || '');
if (sub.frame) { try { const j = JSON.parse(sub.frame); const keys = Object.keys(j); console.log('first frame keys:', keys.join(',')); for (const k of keys) if (j[k] && typeof j[k] === 'object') console.log('  ', k, Array.isArray(j[k]) ? `array[${j[k].length}]` : `object{${Object.keys(j[k]).length} keys}`); } catch { console.log('frame head:', sub.frame.slice(0, 120)); } }
